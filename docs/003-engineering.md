# 003 工程与解决思路（Engineering）

本文回答两个问题：**遇到过的硬问题是怎么解的**（解决思路，可直接复用到任何"在会话式
宿主里跑无人值守 agent"的项目）；**原型的哪些做法我们采纳、哪些裁剪、为什么**。
承接 [001 领域](001-domain.md)、[002 架构](002-architecture.md)。

## 一、硬问题与解法

### 1. 无人值守会话的"完成"如何判定

**问题**：模型说"完成了"不算完成。会话 turn 结束也不等于交付——它可能忘了写东西。

**解**：产物文件是唯一凭据。任务提示词里写死输出契约（"完整交付物用 write 写入
`<path>`，第一行一句话结论；干不完也要写，第一行以「未完成：」开头"）。turn 结束后
读文件：有 → `done`，无 → `done_no_artifact`（进"需要人"名单）。原型的对应物是 worker 的
`orchestrator_report` 六态（progress/waiting/ready/blocked/failed/dropped）+ "草稿必须标
未完成"的提示词硬规——都是**把完成定义从自然语言挪到结构化事实**。

### 2. 沙箱写权限与产物路径

**问题**：worker 会话跑在 workspace-write 沙箱里，写自己 cwd 之外被拒。产物若定在
插件数据目录，worker 写不进去，表现为"跑完了但永远没有产物"。

**解**：产物路径必须落在 run 的 cwd 内（`<cwd>/.sa-results/<runId>.md`），插件侧读取。
cwd 不可创建时回退插件目录并记录。**通用教训：给无人值守会话定产物位置时，先确认它的
写权限边界，再定契约。** 这条已写进守望 agent 的 playbook。

### 3. 崩溃/重启后的运行状态

**问题**：宿主进程重启，内存里的执行队列没了；台账里一堆 Run 永远"running"。

**解**：Run 创建即落盘（queued 先持久化再执行）。启动清扫：`running` → `interrupted`
（会话随旧进程消失，重放可能有外部副作用，不重放）；`queued` → 重新入队（从未开始，
重放安全）。原型的对应机制更完整：Effects 队列在 SQLite 里，重启后到期重跑；running 的
Assignment 被 cancel(keepInbox) 后带 RECOVERY_NOTE 恢复（"检查现场，勿重复已完成的外部
操作"）。**通用教训：区分"未发生"与"进行中"——前者可重放，后者只能标记+人工确认。**

### 4. 调度重复触发与时区漂移

**问题**：tick 周期（30s）小于 cron 粒度（1min），一次 occurrence 会被扫到多次；主机时区
（America/New_York）与用户时区（Asia/Shanghai）差 13 小时且都有 DST，用"小时换算"必然漂。

**解**：去重键 = **时区内的墙钟分钟**（`minuteKey`），命中即记 `lastFiredMinute`，同键不再
触发。时区换算用 `Intl.DateTimeFormat({timeZone})` 取墙钟 parts，DST 由 ICU 处理，
零手写偏移。`sa_schedule` 暴露 `tz` 参数（IANA 名，校验后存库）。**通用教训：永远不要
手工算时区偏移；把时区作为调度的一等属性存下来。**

### 5. 调度器错过 occurrence 的诱惑

**问题**：宕机一夜，早上重启，要不要把错过的 5 次"每小时"补发？

**解**：不补。补发的噪音远大于价值（理念：只在人能用上结果时说话）。错过的 cron/every
直接跳过，下一次正常触发。**被拒概念表里最常被要求复活的就是这条，每次都要顶住。**

### 6. 自学习不能污染主流程

**问题**：蒸馏（reflection）本身是一次模型调用，会失败、会超时、会产出垃圾。

**解**：reflection 是普通 Run，走同一队列同一超时；它的失败静默（catch 后只记日志）；
playbook 合并只收 `- ` 开头的行、按行去重、60 行上限丢最旧——垃圾行有界。蒸馏提示词
明确"不写通用常识、不复述任务、不写空泛态度"。**通用教训：自学习回路必须比主流程更
宽容失败，且其输出必须有格式闸门。**

### 7. 无人值守会话的工具面

**问题**：worker 会话带着 `ask_user_question`、`present` 这类工具，会"问人"然后永远等不到回答。

**解**：原型用 agent preset 物理裁剪（worker preset 去掉问人/present/plan/调度/goals 工具，
shell 5 秒转后台）；我们目前靠提示词约束（产物契约里"最终回复三句以内"）。**采纳项**：
后续给 run 会话传 preset 或工具白名单（见重构路线 R4）。**通用教训：能力裁剪放在工具层，
提示词层只能兜底。**

### 8. 宿主服务缺失的降级

**问题**：`sessionController` 只在 web profile 有；CLI profile 装了这个插件会怎样？

**解**：插件照常启动（工具、调度、台账都可用），Run 执行时才检查端口，缺失即
`failed: session_controller_unavailable`。**通用教训：可选依赖在调用点失败并给出可行动的
错误码，不在装配点崩溃整个插件。**

### 9. 瞬时错误自动续跑（对齐上游 0.2.2）

**问题**：模型网关的 429/5xx、连接被重置、读超时都是**迟早会好**的错误，但当前表现为
Run 直接 `failed`；定时任务因此白跑一轮，下一轮要等到下一个 occurrence。

**解**：把"可重试"收敛成一个纯函数 `isTransientError`（429/5xx、rate limit、overloaded、
timeout、`ECONNRESET`/`EPIPE`/`socket hang up`），只对**瞬时**错误重放**同一个 Run 行**：
`attempts` 持久化、指数退避（base × 2ⁿ，封顶 60s）、上限 `retryMaxAttempts`（默认 2，
即首试 + 1 次重试）。确定性错误（agent 不存在、宿主服务缺失、4xx）立即失败，不浪费重试。
重放复用同一 Run id 与产物路径，因此重启后启动清扫看到 `queued` 行仍会接着跑，且
`attempts` 已落盘、不会因重启突破上限。失败行统一带 `errorCode`
（`ERR_RUN_SESSION_CONTROLLER` / `ERR_RUN_AGENT_MISSING` / `ERR_RUN_AGENT_DISABLED` /
`ERR_RUN_PROMPT` / `ERR_RUN_TRANSIENT` / `ERR_RUN_TIMEOUT`），与上游 0.2.2"工具失败提供更明确错误类型与代码"同向。
**通用教训：重试只应重放"同一份工作"，且尝试次数必须是持久化事实而不是内存计数。**

## 二、对原型的采纳与裁剪

| 原型机制 | 我们的处置 | 理由 |
| --- | --- | --- |
| 确定性幂等 id（key=sha256） | ✅ 采纳（调度触发的 Run id 派生） | 一行代码换全链重放安全 |
| 单一写者 + 健康条目认领 | ✅ 采纳（health 模块） | 面板可信的前提 |
| 判定表（stage 表首行命中） | ✅ 采纳（Run 状态判定表） | 状态可解释、可测试 |
| 被拒概念表 | ✅ 采纳（001 文档） | 防止每个聪明人重新发明一遍 |
| 文档按序构建 + 文档即测试 | ✅ 采纳（编号文档；测试校验文档存在） | 文档漂移比没文档更糟 |
| 提示词版本化 + 覆盖记 base | ⏸ 简化（playbook 有去重上限，无版本快照） | 个人场景改动少；升级 diff 机制留给多团队场景 |
| Policy/Mandate/gate/强度 | ⏸ 简化（单宿主单操作者，无准入问题） | 001 被拒概念；接口预留见 002 |
| Effects 持久队列 | ⏸ 简化（内存队列 + 启动清扫） | 低频小写入；换存储时一并升级（R3） |
| SQLite + 生成列工作集 | ⏸ 简化（原子 JSON） | 同上 |
| Source 插件协议 | ⏸ 预留最小接口（TriggerSource 思路） | 当前只有两条触发路 |
| worker preset 工具裁剪 | ⏸ 计划（R4） | 宿主 preset 服务可用后接入 |
| 事件驱动完成（agent/status 订阅） | ✅ 采纳（`makeIdleWatcher` 订阅 `api-session/status`；`pollIntervalMs` 降为兜底 tick） | 宿主 0.2.2 的 Session Remote owner 会 emit；丢事件/旧宿主仍由轮询兜住，run 不会被吊死 |
| 瞬时错误自动续跑 | ✅ 采纳（`retryMaxAttempts`/`retryBaseDelayMs`，同 Run 行重放） | 上游 0.2.2 把模型请求重试做成可配置；失败重放是持久化事实 |
| 取消运行中的子代理 | ✅ 采纳（`/run-cancel` + 内存 in-flight 表；LobeHub #22496） | queued 立即落终态；running 先通知会话再由 runner 落 `cancelled`，保持单一写者 |
| 运行控制不能只有 UI 面（LobeHub #23253「agent runs API」：cancel/steer/status 同时挂在程序化 API 上，403/404/409 语义分明，而不是只做在界面上） | ✅ 采纳（`sa_run_cancel` 复用同一个 `runner.cancelRun`；找不到/已终结如实报错，不返回 `ok:true`） | 取消逻辑早在 `/run-cancel` 就有，但只在面板里：会话里派活的调用方能 `sa_run` 起、`sa_say` 纠偏，却没法停——唯一的停法要求人离开对话去点面板。控制能力只挂在 UI 面，等于把"谁有权操作"写成"谁有浏览器"。工具面接同一个写者，不新增结算路径；拒绝语义对齐路由的 404/409，避免调用方以为停掉了一个早已结束的 run |
| 被拒派工必须落痕（LobeHub #23033「close a goal whose planning dispatch was refused」） | ✅ 采纳（调度行 `skippedCount`/`lastSkipReason` + `scheduleDispatch` 健康条目；一次性 `at` 被拒即消费并留痕） | 目标 agent 停用时旧实现只推进 occurrence 标记，调度看起来"健康"实则永远不派工；cron 只告警不自动停用——恢复 agent 不该逼人重建调度 |
| 孤儿 `queued` Run 必须收口（同 #23033 家族，LobeHub #23114「stop re-dispatching a permanently rejected topic」佐证"永久拒绝不该无限挂起"） | ✅ 采纳（启动清扫把 agent 已删/已停用的 `queued` 行落 `failed` + `ERR_RUN_AGENT_MISSING`/`ERR_RUN_AGENT_DISABLED`） | 旧实现在 `requeuePersisted` 里 `continue` 掉这类行：它们既不入队也不落终态，永远停在 `queued`，面板显示"排队中"、实际没有第二次派工时机 |
| 查找能力不得被自己的 schema 挡住（同 #23033 家族：被拒/被忽略的状态要能查得到，不能静默漏报） | ✅ 采纳（`RUN_STATUSES` 单一数据源 + `listRuns` 共享过滤器；`interrupted`/`cancelled` 补入 `sa_runs` 的 enum 与描述，面板补标签色） | README 早已承诺 `sa_runs` 可过滤 `interrupted/cancelled`，工具 enum 却只有 6 个状态。enum 由宿主按 schema 校验：查取消/中断的 Run 不是"空结果"而是**非法参数**，最需要人的两类终态恰好查不到。数据源化后 enum/描述/测试同源，不会再漂 |
| 硬编码上限不得静默丢活（LobeHub #23421「drop the hard-coded 32-step cap on Channel runs」：固定上限把仍在推进的长任务截断且不留痕） | ✅ 采纳（`trimRuns` 只裁已终结行；`RUN_HISTORY_LIMIT` 默认 300 且由 `maxRunRows` 配置、50..5000 夹取） | 原实现 `rows.slice(-300)` 按"新近度"无差别裁剪：一个排队很久或跑得很久的 Run，可能被 300 条更新的行挤出 index，之后 `patchRun` 静默 no-op——它真的跑了（花掉模型调用、可能写了产物），但台账没有这一行、`sa_runs` 查不到、也没有 `failed`/`timeout` 这类终态信号。"无限历史"仍是拒绝的，被裁的只是历史（已终结行）；在飞行是状态而不是历史，永远保留 |
| observe 模式渐进放权 | ✅ 精神采纳（调度先手动验证再挂 cron） | 理念"start narrow" |
| 破坏性删除必须回传影响面（LobeHub #22313「let agent authors delete agents carrying teammates' topics, with an impact-aware confirm」：删 agent 要告诉调用方有多少他人内容一起进回收站） | ✅ 采纳（`sa_agent delete` 与 `/agent-delete` 回传 `impact: {schedules, queuedRuns, runningRuns, endedRuns}`；纯函数 `agentDeleteImpact` 只数不写） | 删卡连带删掉该 agent 的全部调度行，旧实现只回 `{ok:true}`：调用方（人或模型）以为"只是删了张卡"，实际 N 个 cron 一起消失，之后表现为"这个 agent 再也不自己干活了"，且回头查不到是谁删的。上游的教训是*先算影响再删*，等价物就是把连带销毁的计数回传；不改成"要求二次确认"（工具调用无 UI 握手，模板会退化成永远不删） |
| 列表要回答"它正在做什么"，而不只是"它配置成什么"（LobeHub #23661「show scheduled tasks as a schedule table grouped by health」/#23622：定时任务页按"需要处理 / 运行中 / 已排期"分区，健康状态由 `resolveScheduleState` 在读取时算出） | ✅ 采纳（`sa_schedule list` 与 `state` 路由共用纯函数 `scheduleState`/`scheduleOverview`：每行附 `state {health, group, nextFireAt, liveRuns, reason}` 与分组 `summary`；判定顺序 done→disabled→blocked→running→skipped→unknown→scheduled；Run 行新增 `scheduleId` 归因在飞任务） | 调度行只记配置，旧 `list` 原样回传各行：目标 agent 被停用/删除后行看上去完全健康，实际每一 tick 都被拒；一次性已经消费的行仍显示为"已排期"；本调度派出的 Run 还在飞时也看不出来。使用者唯一要问的"下次会不会触发/不会为什么"在输出里根本没有位置，只能自己去翻 `sa_health` 的聚合 warn 或日志。上游的教训是"把状态读出来分区"，等价物就是把判定做成读时纯函数：不落盘（配置是事实、状态是判定结果，落盘即过期），工具与面板共用一套规则，不允许两处各算一遍 |
| 单条定时任务的暂停要有程序化面，且不能靠删除代替（LobeHub #24154「let a stop succeed once the device run is gone, and pause the task on an in-chat stop」：会话里停任务即同时暂停该任务，不再让它在后台继续触发） | ✅ 采纳（`sa_schedule action=pause` / `resume`：只翻该行 `enabled`，保留 id/指令/历史；读时状态立即变 `disabled`/inactive/`nextFireAt:null`；暂停期间也拒绝观测；在飞 run 不取消） | `enabled:false` 早已是真实状态——tick 跳过它、`scheduleState` 报 `disabled`、`observationRefusal` 拒绝投递——但**没有任何入口能产生它**，只有手改 `schedules.json`。于是"这条每周任务太吵"的唯一工具动作是 `delete`，代价是丢掉行 id、保存的指令和与历史 run 的归因链接，重建后又是一条新调度。上游把它做成任务面的显式暂停；这里不照抄"停 run 顺带暂停调度"（隐式副作用会让一次误取消悄悄关掉整条 cron），改为显式单行开关，与 `sa_health` 的全局暂停互补：控制能力不能只有面板和手改文件 |
| 找不到运行背后的操作时不许猜结果（LobeHub #23431「settle a leftover running run instead of refusing runTask」：按行指向的 operation 实况判定，`no operation found` 就拒绝而不是猜） | ✅ 采纳（`execute()` 的兜底轮询把"会话不在宿主列表里"与"会话空闲"分成两个事实：前者落 `interrupted` + `ERR_RUN_SESSION_LOST`，后者才落 `done`/`done_no_artifact`） | 旧实现 `running = row ? row.running : false` 把"没查到"折成"没在跑"：会话被删/被清扫的 Run 会凭一个部分写入的产物文件被标成 `done`——没人观察到的完成比超时更糟，`sa_runs`、面板、自学习 hook 都会把它当事实（还会因此把该 Run 的反思蒸馏进 playbook）。上游的教训就是"找不到 operation 不猜结果"；这里把"查不到"落成 `interrupted`（会话没了，结果无法核验），而 `list` 抛错属于"没读到"不是"不存在"，继续等，不误判 |
| 结算必须能写下去，且不许把写失败变成崩溃（LobeHub #23065「let stop confirm runs the connect daemon lost track of」：重启后的 daemon 不再记得自己派过的 run，于是每次 stop 都答 "No task found" 而 run 永远活着；该提交同时规定"registry 的写失败一律不抛，先留在内存里，别让磁盘满杀掉 daemon"） | ✅ 采纳（`patchRun` 捕获 Run 索引写失败：记 run 日志 + `console.warn`，返回 `{ok:false,error}` 而不是抛出；`sa_run_cancel` 的排队分支在写失败时把行放回队列并回 `ok:false`；启动清扫的写失败也不阻断插件加载。同时 `running` 行在启动清扫时带 `ERR_RUN_HOST_RESTART`，和 `ERR_RUN_SESSION_LOST` 区分开） | 旧 `patchRun` 让 `saveRuns` 的异常直接抛出去：在 `execute()` 里它中止一个已经决定好的终态（行留在 `running`，没人再收口），在 `pump()` 的 `.catch()` 里同一异常又被抛一次——也就是未捕获拒绝，磁盘满能把宿主插件带走，而这恰恰是最需要把失败记下来的时刻。同一提交的上游教训还有一半是"确认不了就别报成功"：`cancelRun` 原先先从队列里删掉行再写盘，写失败就出现"内存里没了、台账里还在等"的假取消；现在先写后删，写不下去就回 `ok:false` 并保留队列位置。`interrupted` 的两个成因各有代码，也是同一件事：结算是事实，事实要能被机器读 |

| 提示词里的工具清单必须与运行时一致（LobeHub #24233「correct tool prompts that contradict their runtimes」：批量修正 tool systemRole/说明中与运行时实际能力矛盾的描述） | ✅ 采纳（`TOOL_SURFACE` 单一数据源 + `renderToolSurface()` 渲染每轮注入的 roster hint；smoke 断言 hint 覆盖全部已注册工具且不出现未注册名，unit 断言无重复/无非 `sa_*` 项/重复渲染稳定） | 工具定义由宿主注入，但每轮真正"告诉模型能做什么"的还有这段 roster hint；它此前是手写字符串，`sa_run_cancel` 已经注册、README/SKILL/采纳表全都写了、测试也覆盖了，hint 却仍停在 `sa_run`——于是模型知道怎么起 run、怎么 `sa_say` 纠偏，**不知道可以从对话里停**，唯一的停法还是离开对话去点面板（正是 #23253 想消灭的形态）。手写枚举与注册表是两个事实源，必然漂；改成渲染 + 断言后，加工具而忘了加 surface 会直接红 |

## 三、重构路线（按基准对齐的顺序）

- **R1（本次）**：文档系列落地；index.js 内部按 storage/domain/runner/scheduler/health/tools/routes
  分区重排；新增 `key()` 幂等 id 并接入调度触发；新增 health 模块与 `/api/.../health`；
  启动清扫区分 queued/running；测试补齐（key 幂等、health 单一写者、queued 重放）。
- **R2** ✅：完成判定改为订阅宿主事件。`dsh-api-session-controller` 在 cordis 上下文 emit
  `api-session/status(sessionId, running)`（运行状态变化）与 `api-session/added|removed`；
  runner 用 `makeIdleWatcher` 收事件，`pollIntervalMs` 仅作兜底（丢事件、旧宿主、Remote owner
  重启），取消经 `AbortSignal` 立即结算。瞬时错误续跑已于 R2 早期落地（同 Run 行 + 指数退避 + 持久化 attempts）。
- **R3**：ledger 端口化（同名方法集），提供 SQLite 实现（node:sqlite），JSON 实现保留为默认。
- **R4**：run 会话接入工具裁剪 preset（宿主 `permissionPresets`/preset 服务）。
- **R5**：TriggerSource 接口（webhook / 文件监听等），复用 runner 与幂等 id。

## 四、测试策略

对齐原型"测试与模块一一对应 + 文档即测试"：

| 测试 | 覆盖 |
| --- | --- |
| `test/unit.test.js` | 纯函数：cron 解析/匹配、IANA 时区、`key()` 幂等、playbook 合并去重、提示词组装、判定表、瞬时错误重试（fake sessionController：成功续跑/重试耗尽/确定性失败/服务缺失）、调度拒绝留痕（停用 agent 只记 skip 不派工 / 重启用后清零并派工 / 一次性 at 被拒即消费） |
| `test/smoke.test.mjs` | 假 ctx 装配全插件：工具注册数、路由注册、调度 tick 触发、健康板 |
| （R1 新增） | queued 重放/running 清扫、health 单一写者、文档存在性 |

约定：测试在 /tmp 副本跑（防 node_modules 符号链接污染插件仓库）；`node --test` 零依赖。
