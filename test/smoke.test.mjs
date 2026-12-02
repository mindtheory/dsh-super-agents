/**
 * Host-simulation smoke test: fake ctx -> apply() -> tools registered,
 * ledger writes, scheduler tick fires, routes registered, skill provider ok.
 * Run: node test/smoke.test.mjs
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { apply } from "../index.js";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sa-smoke-"));

const registered = { tools: [], toolDefs: [], routes: [], sections: [], sectionObjs: [], skills: [], effects: [] };
const fakeWebServer = { register: (r) => { registered.routes.push(r); return () => {}; } };

const ctx = {
  tools: { register: (t) => { registered.toolDefs.push(t); registered.tools.push(t.name); } },
  systemPrompt: { section: (s) => { registered.sections.push(s.name); registered.sectionObjs.push(s); } },
  skills: { registerProvider: (f) => registered.skills.push(typeof f === "function" ? f() : f) },
  effect: (fn, label) => registered.effects.push(label),
  inject: (deps, cb) => {
    if (deps.includes("webServer")) cb({ webServer: fakeWebServer });
    if (deps.includes("skills")) cb({ skills: ctx.skills });
  },
  get: (name) => (name === "webServer" ? fakeWebServer : undefined),
};

// a run the previous process left `running`: the boot sweep must settle it as
// `interrupted` with a machine-readable cause. `interrupted` has two causes
// (restart vs a session that left the host list), so the code is what lets a
// monitor tell them apart without parsing the message.
fs.writeFileSync(path.join(dir, "runs.json"), JSON.stringify([{
  id: "r-stale-running", agentId: "a-1", agentName: "T", taskText: "was in flight",
  kind: "task", status: "running", createdAt: new Date(Date.now() - 3600000).toISOString(),
  startedAt: new Date(Date.now() - 3600000).toISOString(), endedAt: "", sessionId: "s-old",
  attempts: 1, error: "", errorCode: "", scheduleId: "",
}]));

apply(ctx, { dataDir: dir, defaultModel: "local-qwen/test", tickSeconds: 10 });

// boot sweep: the stale row is settled, and its task text + session id survive
const swept = JSON.parse(fs.readFileSync(path.join(dir, "runs.json"), "utf8")).find((r) => r.id === "r-stale-running");
assert.equal(swept.status, "interrupted");
assert.equal(swept.errorCode, "ERR_RUN_HOST_RESTART");
assert.ok(swept.endedAt, "the sweep dates the settlement");
assert.equal(swept.taskText, "was in flight");
assert.equal(swept.sessionId, "s-old");

// tools registered
assert.deepEqual(registered.tools.sort(), ["sa_agent", "sa_health", "sa_learn", "sa_run", "sa_run_cancel", "sa_run_result", "sa_runs", "sa_say", "sa_schedule"].sort());
// routes registered (state, run, run-cancel, agent-save, agent-delete, run-detail, health, pause)
assert.equal(registered.routes.length, 8);
assert.ok(registered.routes.map((r) => r.path).includes("/api/dsh-super-agents/state"));
assert.ok(registered.routes.map((r) => r.path).includes("/api/dsh-super-agents/health"));
assert.ok(registered.routes.map((r) => r.path).includes("/api/dsh-super-agents/run-cancel"));
// system prompt section + skill
assert.ok(registered.sections.includes("super-agents"));
// The roster hint is the only tool list the model reads on every turn, so it
// must be driven by the same set the plugin registers. It used to stop at
// sa_run: sa_run_cancel existed, was documented, and was tested — but the model
// was never told it could stop a run (LobeHub #24233).
const hintSection = registered.sectionObjs.find((s) => s.name === "super-agents");
assert.ok(hintSection && typeof hintSection.text === "function", "system prompt section is registered");
// the hint is dropped while the roster is empty, so create one through the real
// tool surface (also exercises sa_agent create end-to-end in the host fake)
const hintAgent = registered.toolDefs.find((t) => t.name === "sa_agent");
await hintAgent.execute({ action: "create", name: "hint-check" });
const hint = hintSection.text();
assert.ok(hint.includes("hint-check"), "an enabled agent makes the hint list the roster");
for (const tool of registered.tools) {
  assert.ok(new RegExp(`\\b${tool}\\b`).test(hint), `system-prompt hint must name registered tool ${tool}`);
}
// and it must not advertise a tool that is not registered
for (const named of hint.match(/\bsa_[a-z_]+\b/g) || []) {
  assert.ok(registered.tools.includes(named), `system-prompt hint names ${named}, which is not registered`);
}
assert.equal(registered.skills.length, 1);
const provider = registered.skills[0];
const listed = await provider.list();
assert.equal(listed[0].name, "super-agents");
const got = await provider.get();
assert.ok(got && got.content && got.content.includes("sa_agent"), "skill body loads");
assert.equal(got.source, "custom");

// extract handlers via re-register capture: call the tool execute through registry is not exposed;
// instead exercise the ledger paths the tools use directly through a second apply is overkill.
// Simulate: create agent row via same code path the tool uses (ledger file format).
const agentsFile = path.join(dir, "agents.json");
fs.writeFileSync(agentsFile, JSON.stringify([{ id: "a-1", name: "T", systemRole: "r", model: "", cwd: dir, learn: true, enabled: true }]));

// scheduler tick with a due 'at' schedule should enqueue a run (sessionController absent -> run fails gracefully)
const schedFile = path.join(dir, "schedules.json");
fs.writeFileSync(schedFile, JSON.stringify([{
  id: "s-1", agentId: "a-1", agentName: "T", prompt: "hello", kind: "at",
  at: new Date(Date.now() - 1000).toISOString(), enabled: true, createdAt: new Date().toISOString(),
  lastFiredAt: "", lastFiredMinute: "", firedAt: "",
}]));

await new Promise((r) => setTimeout(r, 12000)); // wait for boot tick (3s) + margin

const runs = JSON.parse(fs.readFileSync(path.join(dir, "runs.json"), "utf8"));
const fired = runs.filter((r) => r.id !== "r-stale-running");
assert.equal(fired.length, 1, "schedule fired one run");
assert.equal(fired[0].status, "failed"); // sessionController absent in fake ctx -> graceful failure
assert.ok(fired[0].error.includes("sessionController"));
const firedRunId = fired[0].id;
const sched = JSON.parse(fs.readFileSync(schedFile, "utf8"));
assert.ok(sched[0].firedAt, "one-shot marked fired (no refire)");

// source observation: `sa_schedule submit` dispatches a run built from the saved
// instruction plus the observation, without consuming the schedule's occurrence
// (upstream dsh-schedule 0.2.3-alpha.3 `ctx.schedule.submit`).
sched.push({
  id: "s-2", agentId: "a-1", agentName: "T", prompt: "standing instruction", kind: "every",
  everySeconds: 3600, enabled: true, createdAt: new Date().toISOString(),
  lastFiredAt: "", lastFiredMinute: "", firedAt: "",
});
fs.writeFileSync(schedFile, JSON.stringify(sched));
const scheduleTool = registered.toolDefs.find((t) => t.name === "sa_schedule");
const receipt = JSON.parse(await scheduleTool.execute({ action: "submit", scheduleId: "s-2", text: "observed: build failed" }));
assert.equal(receipt.ok, true);
assert.equal(receipt.scheduleId, "s-2");
const afterSubmit = JSON.parse(fs.readFileSync(path.join(dir, "runs.json"), "utf8"));
const submitted = afterSubmit.find((r) => r.id === receipt.runId);
assert.ok(submitted, "submission run recorded");
assert.equal(submitted.scheduleId, "s-2");
assert.ok(submitted.taskText.startsWith("standing instruction"), "saved instruction stays first");
assert.ok(submitted.taskText.includes("source_input_json"), "observation is framed as data");
const untouched = JSON.parse(fs.readFileSync(schedFile, "utf8")).find((s) => s.id === "s-2");
assert.equal(untouched.lastFiredAt || "", "", "submission consumed no occurrence");

// per-row pause/resume from the tool surface: `enabled:false` was already
// honored by the tick, by `scheduleState` and by `observationRefusal`, but only
// hand-editing schedules.json could produce it. Upstream pauses a scheduled task
// from the task surface; here it is an explicit per-row switch (LobeHub #24154).
const paused = JSON.parse(await scheduleTool.execute({ action: "pause", scheduleId: "s-2" }));
assert.equal(paused.ok, true);
assert.equal(paused.changed, true);
assert.equal(paused.schedule.enabled, false);
const pausedRow = JSON.parse(fs.readFileSync(schedFile, "utf8")).find((s) => s.id === "s-2");
assert.equal(pausedRow.enabled, false, "pause persists on the row");
assert.ok(pausedRow.prompt, "pause keeps the saved instruction");
// a paused row takes no observation instead of queueing one
await assert.rejects(scheduleTool.execute({ action: "submit", scheduleId: "s-2", text: "x" }), /不接受观测/);
const againPaused = JSON.parse(await scheduleTool.execute({ action: "pause", scheduleId: "s-2" }));
assert.equal(againPaused.changed, false, "pause is idempotent and says so");
const resumed = JSON.parse(await scheduleTool.execute({ action: "resume", scheduleId: "s-2" }));
assert.equal(resumed.schedule.enabled, true);
assert.equal(resumed.changed, true);
assert.equal(JSON.parse(fs.readFileSync(schedFile, "utf8")).find((s) => s.id === "s-2").enabled, true);
await assert.rejects(scheduleTool.execute({ action: "pause", scheduleId: "s-nope" }), /schedule 不存在/);

// run control from the tool surface, not only the panel: `sa_run_cancel` wraps
// the same runner.cancelRun the /run-cancel route uses (LobeHub #23253 parks
// cancel on the programmatic runs API, with not-found vs already-settled split).
const cancelTool = registered.toolDefs.find((t) => t.name === "sa_run_cancel");
const liveRows = JSON.parse(fs.readFileSync(path.join(dir, "runs.json"), "utf8"));
const settled = liveRows.find((r) => r.id === firedRunId);
const settledId = settled.id;
liveRows.push({ ...settled, id: "r-queued-manual", status: "queued", taskText: "waiting", endedAt: "", error: "", errorCode: "" });
fs.writeFileSync(path.join(dir, "runs.json"), JSON.stringify(liveRows));
const cancelled = JSON.parse(await cancelTool.execute({ runId: "r-queued-manual" }));
assert.equal(cancelled.ok, true);
assert.equal(cancelled.status, "cancelled", "queued run settles immediately");
const cancelledRow = JSON.parse(fs.readFileSync(path.join(dir, "runs.json"), "utf8")).find((r) => r.id === "r-queued-manual");
assert.equal(cancelledRow.status, "cancelled");
assert.match(cancelledRow.error, /cancelled before the session started/);
// refusal semantics: an already-settled run and an unknown run must not answer ok:true
await assert.rejects(cancelTool.execute({ runId: settledId }), /无法取消/);
await assert.rejects(cancelTool.execute({ runId: "r-does-not-exist" }), /run 不存在/);

console.log("SMOKE OK:", registered.tools.length, "tools,", registered.routes.length, "routes, scheduler fired & failed gracefully");
process.exit(0);
