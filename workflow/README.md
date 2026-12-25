# 工作流定义参考

`dsh-xl-build` 的图式编排：拓扑是磁盘上的声明式文档，`/workflow` 命令负责 `list` / `validate` / `run` / `retry` / `export`，引擎按节点执行，每次 Run 的 journal、产物和长期记忆各自落盘。

**目录名注意**：用户目录 `workflowsDir` 默认 `workflows/`（复数，相对 `dsh` 进程工作目录）。本目录（插件包的 `workflow/`）存放这份参考文档和示例工作流 `xl-build-pipeline`（`.yml` / `.json` / `.py` 三种格式，见「示例工作流的调用命令」），并作为**内置工作流目录**随包加载：`run` / `export` / `list` 先查用户目录、再回落内置目录，用户目录中同 id 的有效文档覆盖内置文档；`.md` 不在扫描范围，所以即使用户把本目录设为 `workflowsDir` 也不会误读本文。运行期间两个目录都被监视（150 ms 防抖），并在每条 `/workflow` 命令与每次 Run 启动时刷新：编辑保存后在下一次命令或 Run 生效，已启动的 Run 固定启动时的文档与子工作流快照。

## 创建流程

1. 建目录：`<dsh 启动目录>/workflows/`。扫描器不会替你创建它，目录不存在时 `/workflow list` 只回答 `No workflows are saved.`
2. 写一个文档文件，扩展名 `.json` / `.yml` / `.yaml`，放在该目录第一层。填齐必填项：`schemaVersion`、`id`、`name`、`entry`、`nodes`、`edges`。
3. 校验：`/workflow validate workflows/<file>`。通过时回答 `Valid: <id> (n nodes, m edges)`；失败时逐条列出 `V<n>: <原因>`。
4. 试跑：`/workflow run <id> "<target>"`。位置参数填进文档里第一个未提供的必填输入（全填齐时取第一个未填的声明输入）；其余必填输入仍需 `--input k=v`，缺了会先报错并列出该补的 `--input`，不会启动 Run。命令立刻回答 `started run <runId> for <id>`，Run 以发起会话为 run-root 执行（agent 节点是它的子会话），结束时向发起会话发 follow-up。
5. 复核：`/workflow list` 看清单、`/workflow export <id> --mermaid` 核对拓扑，侧栏看板看节点状态与产物。

## 目录与文件约定

- **只扫描第一层**，不递归子目录；一个文件一个文档。
- **只认 `.json` / `.yml` / `.yaml`**。`.py` 不参与目录扫描，必须先用插件自带的 `xl_build` 编译成 JSON 放进目录（见「Python DSL」）。
- **文件和 id 无关**：`run <id>`、`export <id>` 按文档里的 `id` 匹配；`validate <file>` 才按文件路径（相对进程工作目录）。
- **坏文件只坏自己**：解析或校验失败的文件在 `list` 里显示 `invalid — <错误>`，不影响其它文件；但 `run` 只接受校验通过的文档。
- **内置目录与优先级**：包内 `workflow/`（以 `xl-build-pipeline.yml` 为标记）随包加载为内置目录，与用户目录合并：用户目录中同 id 的有效文档覆盖内置文档，内置目录内部同 id 的多个文件按文件名字序取第一个。加载时内置文件损坏是打包错误，插件加载直接失败；加载后损坏的编辑保留上一份有效内置快照并上报警告，不会静默跳过，修复保存后在下次刷新生效。`list` 输出里内置条目带 `(builtin)` 后缀。
- **热重载与运行中固定**：两个目录均被监视（150 ms 防抖）并在每条 `/workflow` 命令与每次 Run 启动时重新扫描，编辑只影响之后启动的 Run；已启动的 Run 固定其文档与子工作流快照（来自启动时的合并目录）。`/workflow retry` 重新读取当前文档并与启动时记录的 `workflowHash` 比对，不匹配则拒绝。
- **schemaVersion 门**：缺失直接拒绝并提示补 `"schemaVersion": 1`；高于本插件支持的版本拒绝并说明原因；低于则逐版迁移（当前只有版本 1）。
- **校验不查 agent**：`validate` 只验图结构与模板引用，不检查 `agent` 指向的 agent 定义是否存在；未知 id 在 run 时才报 `unknown agent "<id>"`。

## 文档级字段

- **`schemaVersion`**（整数，必填）—— 只能写 `1`。
- **`id`**（string，必填）—— 工作流标识，`^[a-z][a-z0-9-]{1,60}$`（小写字母开头，2–61 字符）。
- **`name`**（string，必填）—— 显示名，出现在 `/workflow list` 里。
- **`entry`**（节点 id，必填）—— 入口节点；入口**只能**被 `loop-back` 边指向（V2）。
- **`nodes`**（数组，必填）—— 至少 1 个，上限 200（V14）。
- **`edges`**（数组，必填）—— 可为空数组，上限 800（V14）；单节点出边上限 32。
- **`description`**（string，可选）—— 纯说明。
- **`defaults`**（对象，可选）—— 文档级默认：`nodeTimeoutMs`（默认 `600000`，未接线）、`maxAttempts`（默认 `2`，生效）、`maxOutputContinuations`（默认 `2`，`0` 关闭同会话续跑）、`maxOutputTokens`（可选，初始激活与续跑共享的累计输出 token 硬上限；缺省时使用 agent 的 `maxTokens`）、`edgeMaxBytes`（默认 `64000`，生效）。
- **`outputs`**（对象，可选）—— `{ 名字: 模板 }`，Run 结束时按最终 frame 渲染，进 Run summary，并作为 `subworkflow` 调用方的返回值。
- **`tools`**（字符串数组，可选）—— 文档声明允许 `tool` 节点调用的宿主工具名：只能收窄 `allowedTools`，不能放宽；声明后每个 `tool` 节点的 `tool` 必须在此列表内（V18）。

## 节点字段

每个节点都有的通用字段：

- **`id`**（string，必填）—— 节点标识，命名规则同工作流 id，文档内唯一（V1）。
- **`kind`**（枚举，必填）—— `input` / `agent` / `script` / `tool` / `router` / `join` / `loop` / `subworkflow` / `output` / `note` / `ask`。
- **`timeoutMs`**（正整数，可选）—— 单节点墙钟预算；**当前引擎未接线**，见「当前实现状态」。
- **`maxAttempts`**（≥1 整数，可选）—— 单节点尝试上限；**当前引擎未接线**，实际用 `defaults.maxAttempts`。

### `input` —— 声明 Run 输入

- **`params`**（数组，默认 `[]`）—— 每个参数：`name`（必填）、`required`（默认 `false`）、`default`（可选，调用方没给值时使用）。
- 节点本身的 output 是 `undefined`；下游一律用 `{{input.<name>}}` 读取，不要写 `{{nodes.<inputId>}}`。
- 声明的必填参数缺失时，Run 在启动阶段失败：`missing required run inputs: <names>`。

### `agent` —— 委派一次子智能体

- **`agent`**（string，必填）—— `agents/` 里的 agent 定义 `id`。
- **`task`**（模板，必填）—— 交给子智能体的任务文本。
- **`context`**（默认 `'none'`）—— 上游内容如何进入任务：`none`（默认，**只发 task，不带任何入边载荷**）、`{ "lastMessages": n }`（带上最近 n 条入边载荷）、`{ "from": "run-input" }`（任务末尾追加 `Run inputs: <JSON>`）、`{ "from": "memory" }`（任务前加 `[workflow memory]` 段）。
- **`self`**（boolean，默认 `false`）—— 为 `true` 时该节点表示「由当前调用者参与」；所有 agent 节点的子激活都挂在发起会话（run-root）下，用户可继续对话，区别是此时 `context` 不能是 `none`（V16）。运行时也可用 `--self <nodeId>` 指定某节点按此处理。
- **`outputSchema`**（object，可选）—— 仅用于让下游 `json` 边通过 V12；运行期是否返回结构化结果取决于 **agent 定义文件**里的 `outputSchema`。
- **`artifacts`**（默认 `[]`）—— 节点预期留下的产出文件。每条是 glob 字符串，或 `{ glob, title?, summary?, role? }` 对象（对象形式是 `strictObject`，未知键在加载期即失败；`title` / `summary` 是带进交接索引的展示信息）。`glob` 相对 Run 工作目录（发起会话的 cwd）解析且是模板；pattern 支持 `*`（单段内通配，不跨 `/`）与 `**`（跨任意目录层级；末段 `**` 匹配该目录下全部文件）；`.` 开头的隐藏文件默认跳过，除非 pattern 段本身以 `.` 开头。`role` 取 `handoff`（默认，可交接）| `inplace`（就地修改，不进默认索引）| `draft`（只描述、完全不记录，不参与匹配）。同一文件被多条声明命中时归**声明顺序最靠前**的那条，后续声明不再重复认领；每条声明独立解析（去重、单节点上限 100 个），空命中不是错误。节点完成后引擎扫描命中文件：只统计节点启动后新增或改写的文件（启动前对命中文件做快照，完成后按路径与大小/修改时间比对）——Run 工作目录与往次 Run 共享，遗留文件即使命中 pattern 也不会混入本次产物；侧栏节点详情出现可点开的文件链接（完成通知不枚举产物清单，以 run 卡片为准）。目录缺失、文件没写出来或扫描出错都只是少报，不会让节点失败。`artifactHandoff` 非 `off` 时另按 `role` 分类、计算 SHA-256，并写交接 manifest 与索引（见「产物交接与运行目录」）。
- **`inputs`**（节点 id 数组，默认 `[]`）—— 本节点注入任务文本的上游节点：按 id 把对应节点的交接索引（`{{artifacts.<nodeId>}}` 的紧凑索引串，前缀 `[handoff artifacts from <id>]`）追加到任务末尾。累加字段，不替代边或 `context`；每个 id 只注入一次，无交接或未结算的 id 注入为空。
- **`summary`**（模板，可选）—— 节点级摘要，渲染后写进该节点的交接 manifest，并作为 `{{artifacts.<nodeId>.summary}}` 与紧凑索引的首行。
- **`allowUndeclaredArtifacts`**（boolean，默认 `false`）—— 置 `true` 时该 agent 节点即使有出边、未声明 artifacts 也不触发 V19 警告（仅 `artifactHandoff` 非 `off` 时相关）。
- 输出：有结构化结果时是对象，否则是文本。子激活非 `completed` 结束即节点失败（Run 被中止时归为 `timeout`）。
- **主动询问**：宿主有问答服务且 agent 定义无 `outputSchema` 时，任务文本自动附加 xl-ask 文本协议——模型在信息不足时自己输出围栏块提问、带逐题答复重跑（见「LLM 主动询问」）；有 `outputSchema` 的 agent 走其结构化 ask 字段，两条通道共用同一回路。
- **工作流智能体公约**：agent 节点激活时，引擎把 agent 定义 `prompt` 里的 `{{agent.convention}}` 占位符替换为一段固定公约（没写占位符则追加到 prompt 末尾）：最终回复是引擎交给下游节点的产物，交付内容必须完整写在最终回复里；不要用 `send_message` / `list_agents` / `wait_agent` 联系 lead 或其他节点的智能体——节点子会话挂在发起会话（run-root）下，这类消息会进入用户的会话并唤醒根智能体，让它与引擎并行接管 run。公约只进入角色提示词（user 消息首块），不进入 task；`xl_agent_run`、`@` 提及与 preset 委派路径不运行公约。正文见 `src/host/agents/convention-text.ts`。

### `script` —— 跑一段命令

- **`runtime`**（枚举，必填）—— `shell` 或 `ptc`；必须在 `allowedScriptRuntimes` 白名单内（默认两者都列，但 `ptc` 运行时当前未接线）。
- **`command`** / **`script`**（二选一，必填）—— 字面命令行，或脚本正文；同时给或都不给都会被 schema 拒绝。
- **`args`**（字符串数组，默认 `[]`）—— 当前执行器未使用。
- **`stdin`**（`edges` | `none`，默认 `none`）—— `edges` 时把入边载荷拼成 stdin 传进去。
- **`env`**（对象，默认 `{}`）—— 传给命令的额外环境变量：键是变量名，值是模板，渲染后随命令执行进入进程环境。
- **`artifacts`**（默认 `[]`）—— 同 `agent` 节点的 `artifacts`（glob 字符串或 `{ glob, title?, summary?, role? }` 对象，`role` 取 `handoff` | `inplace` | `draft`，声明顺序优先）：声明脚本落盘的产出文件，完成后按同样的 glob、快照与交接规则处理。
- 节点输出是该命令的 stdout（上限 1 MB）。非零退出、超时（`scriptTimeoutMs`，默认 120000）都会让节点失败，stderr 尾部进错误信息。

### `tool` —— 调一个宿主工具

- **`tool`**（string，必填）—— 宿主工具名。必须在部署级 `allowedTools` 白名单内，且能被发起会话的工具作用域解析；文档级 `tools` 不会放宽这两道门。Run 启动前预检不满足的节点（`/workflow run` 与 `/workflow retry` 都直接拒绝）。
- **`args`**（对象，默认 `{}`）—— 字符串值是模板，渲染后传给工具；其它 JSON 值（数字、布尔、数组、对象、`null`）原样透传，**嵌套在对象/数组里的字符串不做模板渲染**。
- 节点输出是工具返回值；失败按 `retryableToolErrors` 归类：`UNKNOWN_TOOL` 与白名单外的错误码记为 `deterministic`（错误码附在消息里），白名单内的错误码记为 `transient`；`deterministic` 失败不重试。
- 发起会话只以 PTC 形式呈现工具（`run_code` 折叠）时，直接调用在策略之前就被判为未知工具且无法预检：Run 启动前拒绝该文档的全部 `tool` 节点。
- 提问门（ask gate）要求发起会话处于打开的 turn，而 Run 通常在命令 turn 结束后执行：需要用户确认的工具会在运行期失败且无法预检，`allowedTools` 只列不触发提问的工具。
- 无节点级模板超时：单工具耗时由工具自身的超时策略与 Run 级 `runTimeoutMs` / 取消信号约束。

### `router` —— 条件分支

- **`branches`**（数组，默认 `[]`）—— 每个分支：`when`（**字符串形式的 JSONLogic**）、`to`（目标节点 id）。按顺序求值，命中即走。
- **`else`**（节点 id，必填）—— 全部未命中时的目标。
- 出边必须全是 `kind: branch`，且恰有一条无 `condition` 的边指向 `else`（V6）。router 自身输出是它收到的输入文本，仅所选分支的边把它继续往下传。
- 运行期只执行命中的那一个分支目标；同一次路由的其它分支目标被标记 `skipped`，其独占下游随之级联跳过。

### `join` —— 汇聚

- **`strategy`**（枚举，必填）—— `all`（等全部上游）、`any`（首个到达即决定）、`quorum`（到达数达到阈值即决定）。
- **`quorum`**（≥1 整数，可选）—— `quorum` 策略的阈值，默认等于上游数量。
- **`failFast`**（boolean，默认 `false`）—— 当前引擎未读取。
- 入边必须全是 `kind: fan-in`，出边必须全是 `kind: flow`（V7）。输出是**已到达**上游载荷按文档顺序拼接的 `[from <nodeId>]` 段落，每个上游一段。
- 上游失败时的行为按策略区分：`any`/`quorum` 只要仍有足够上游可能到达就照常执行（已失败的上游不计入），`all` 遇到任一上游阻塞（失败/跳过/取消）即被跳过。

### `loop` —— 循环

- **`body`**（节点 id，必填）—— 循环体入口；不能是 loop 自己（V10）。
- **`until`**（对象，必填）—— `{ "expr": "<JSONLogic 字符串>" }`，每轮结束对 `{ input, nodes, edges }`（本轮 body 的结果）求值，为真则收敛。
- **`maxIters`**（≥1 整数，必填）—— 轮数上限。
- **`onMaxIters`**（枚举，默认 `fail`）—— `fail`（抛错）/ `continue`（照常继续下游）/ `stop`（停止该循环并继续）。
- **`carry`**（边 id 数组，可选）—— 轮间回带的 **loop-back 边 id**；默认取本循环的全部 loop-back 边。每轮结束后按这些边在本轮记录的载荷序列化作为下一轮输入，首轮用 loop 的入边文本。
- **`emit`**（边 id 数组，可选）—— 循环对外输出所取的边 id；默认取 `carry` 的序列化值（即以 `\n\n` 连接）。取不到的 id 被丢弃；`emit` 指向的边必须在本轮被记录（通常是 loop-back 边）。
- 循环体只在循环内部执行：每个调度作用域（顶层与每个循环轮）开始调度前，都会把该作用域内各 loop 的 body 闭包节点预标记为 `skipped`，所以 `loop -> body` 的 flow 边不会让 body 在同一层再跑一次；嵌套循环的内层 body 也因此不会在每一外轮额外多跑一次。
- 循环体必须闭合：只有 loop 节点自己可以跨边界连边（V15），loop-back 边必须落在某个 loop 节点上且起点在 body 内（V9）。

### `subworkflow` —— 调另一个工作流

- **`workflow`**（工作流 id，必填）—— 目录里另一个文档的 `id`（V11 校验存在性，并检查引用环）。
- **`inputs`**（对象，默认 `{}`）—— 每个值是模板，作为子工作流的输入。
- 输出是子工作流 `outputs` 渲染后的映射。**注意：命令层校验目前必然以 V11 拒绝含 `subworkflow` 的文档**，见「当前实现状态」。

### `output` —— 终结点

- **`value`**（模板，必填）—— Run 输出值。
- 不允许有出边（V4）；文本非空时同时写成 `artifacts/<nodeId>/output.md`。

### `note` —— 注释

- **`text`**（string，必填）—— 纯说明文字。
- 既不允许入边也不允许出边（V4），只为可读性存在。

### `ask` —— 暂停并向用户提问

- **`questions`**（数组，必填，≥1）—— 每个问题：`question`（**模板**，必填，可引用 `{{input.*}}` / `{{nodes.*}}`）、`id`（可选，缺省 `q1`…`qN`，是答复映射的键）、`header`（可选，弹窗标题）、`options`（可选，≥1 项，每项 `label` 必填 + `description` 可选，给出即渲染成可点选项，缺省为自由文本输入）。
- 运行到该节点时，问题经宿主用户问答服务以 QuestionCards **弹窗**呈现给发起人，Run 挂起等待答复（interrupt 语义：等待期间不再启动新节点；`cordis.yml` 设 `pauseWhileAsking: false` 可让无关兄弟节点继续跑）。
- 节点输出是对象：`{ answers, selected, text }`；`selected` 为 `{ <问题id>: <选中 label 以「；」连接> }`。模板里用 `{{nodes.<id>.text}}` 读答复全文；router 用 `{"var": "nodes.<id>.selected.<qid>"}` 按答复分流。
- 等待与答复期间各发一条 node-delta 快照，面板节点预览实时显示「等待用户答复: …」与答复块。
- 宿主未装配用户问答服务时该节点确定性失败（`ask node "<id>" has no ask channel`）。

### LLM 主动询问 —— agent 节点的 xl-ask 文本协议

`ask` 节点是显式编排的提问位；不想预留提问位时，任何 `agent` 节点也能让**模型自己**在信息不足时发起询问，不需要额外节点：

- **触发条件**：宿主装配了用户问答服务，且 agent 定义没有 `outputSchema`（有结构化输出的 agent 走自己的结构化 ask 字段，如 `agents/cmodel-designer.yml`）。满足时任务文本末尾自动附加 `[ask 通道]` 协议说明，教模型缺信息时不要猜、只输出一个 xl-ask 围栏块。
- **块格式**：`xl-ask` 围栏内是一段 JSON——问题数组 `[{...}]`、`{ "questions": [...] }` 或旧式 `{ "prompt": ..., "choices": [...] }`；问题字段同 ask 节点的 `questions`（`question` 必填，`id` / `header` / `options` 可选，缺省 id 为 `q1`…`qN`）。块外的正文照常输出，但不会被下游看到。
- **中继与重跑**：块解析后同样经 QuestionCards 弹窗给发起 Run 的人，interrupt 语义与 `pauseWhileAsking` 同 ask 节点；答复逐题追加回任务文本，同一节点重跑，上限 `maxAskRounds`（默认 3 轮）。
- **结算**：轮次耗尽时围栏块从结算输出里剥离，下游模板/router 拿到的是去块后的正文；等待期间面板节点预览显示「等待用户答复: …」。
- **无问答服务的宿主**：不附加协议、不中继，输出原样透传。

## 边字段

- **`id`**（string，必填）—— 文档内唯一，命名规则同节点 id。
- **`from`** / **`to`**（节点 id，必填）—— 端点必须存在（V3）；不允许自环。
- **`kind`**（枚举，必填）—— `flow`（普通）、`branch`（router 出边）、`fan-out`、`fan-in`（join 入边）、`loop-back`（必须回到 loop 节点）、`error`（失败兜底：最多一条，且不能指向 `join`/`loop`，V17）。
- **`error` 边的激活语义** —— 只在来源节点失败时激活：来源成功、或其所有来源都已结算且无一失败时，其目标被标记 `skipped`。error 边只选择一个报告/恢复节点，**不改变 Run 结果**——来源失败时 Run 仍以 `failed` 结算。
- **`format`**（枚举，默认 `text`）—— `str`（压成单行）/ `text` / `md`（加 markdown 提示头）/ `json`（要求上游是声明了 `outputSchema` 的 agent 节点，V12）。
- **`label`**（string，可选）—— 仅用于展示与 mermaid。
- **`select`**（string，可选）—— schema 接受但引擎未实现；要改载荷请用 `template`。
- **`template`**（模板，可选）—— 覆盖默认载荷（默认载荷 = 上游节点的 output）。
- **`condition`**（JSONLogic 字符串，可选）—— 只被 router 的 `branch` 边消费；无 `condition` 的 branch 边就是 router 的 else 分支。
- **`maxBytes`**（正整数，可选）—— 单边载荷字节预算，默认 `defaults.edgeMaxBytes`（64000）；超限截断并显式标记 `[truncated: ...]`。

边载荷在 journal 的 `node-input` 记录里以 `[edge a -> b | format=md | 1.2KB]` … `[/edge]` 的形式出现；agent 节点只有在 `context` 允许时才把这段载荷并入任务文本。

## 模板

写在 `task`、`agent.summary`、`output.value`、`tool.args` 的值、`script.env` 的值、`subworkflow.inputs` 的值、`artifacts` 的 `glob`/`title`/`summary`、边 `template`、文档 `outputs` 里，语法 `{{ 引用 }}`：

- **`{{input.<name>}}`** —— Run 输入。
- **`{{nodes.<nodeId>}}`** —— 某节点的输出值。
- **`{{edges.<edgeId>}}`** —— 某条边的载荷值。
- **`{{artifacts.<nodeId>}}`** —— 该节点交接索引的紧凑文本串（节点 `summary` 首行 + 每个 `handoff` 文件一行 `path — bytes — title — summary`；`inplace` 不进默认索引）；V20 要求 `<nodeId>` 是本文档中该引用节点的祖先 `agent` / `script` 节点。
- **`{{artifacts.<nodeId>.files}}`** —— `{ files, truncated }` 对象：该节点的索引条目（`path` / `storedPath?` / `title?` / `bytes` / `sha256` / `role` / `summary?`），按 `artifactIndexMaxBytes`（默认 64000）逐条裁到字节预算，`truncated` 标记是否被裁。
- **`{{artifacts.<nodeId>.list}}`** —— 该节点 `handoff` 文件的路径数组。
- **`{{artifacts.<nodeId>.summary}}`** —— 该节点的节点级摘要串。
- **`{{run.scratchDir}}`** —— 本次 Run 的 `scratch/` 目录绝对路径；交接开启且 `runsDir` 位于 Run 工作目录内时可用，否则渲染为空（见「产物交接与运行目录」）。
- **`{{memory}}`** —— 该工作流的长期记忆全文；记忆关闭或不存在时为空串。

求值只是字符串替换加点路径读取，不执行任何表达式；引用不存在会在校验期被 V13 拒绝（V13 认可的根为 `input` / `nodes` / `edges` / `artifacts` / `run`，`run` 只接受 `scratchDir`），运行期解析为空才渲染成空串。

## 条件表达式

`router` 的 `when`、`loop.until.expr` 使用 JSONLogic 子集，以**字符串**形式书写，解析后再静态校验：

```yaml
branches:
  - when: '{"==": [{"var": "input.mode"}, "fast"]}'
    to: fast
else: slow
```

- 可用算子：`var`、`!`、`==`、`!=`、`>`、`<`、`in`、`and`、`or`。
- `var` 读取 `input.*` / `nodes.*` / `edges.*` 点路径。
- 未知算子、算子参数个数不符、`var` 非字符串路径都会被拒绝。

## 校验规则

`validate` 与 `run` 前都会跑完整集合。`validate` 报告全部 error 与 warning；只要没有 error 就回答成功（warning 附在 `Warnings:` 块里），只有 error 才拒绝整个文档；`/workflow run` 同样只在存在 error 时拒绝，warning 不阻断启动。

| 规则 | 严重度 | 内容 |
| --- | --- | --- |
| V1 | error | 节点/边 id 全局唯一且符合 `^[a-z][a-z0-9-]{1,60}$` |
| V2 | error | `entry` 是存在的节点，且只允许 `loop-back` 边指向它 |
| V3 | error | 每条边两端都存在，且不是自环 |
| V4 | error | `output`/`note` 无出边；其它节点必须有出边；`note` 无入边 |
| V5 | error | 每个节点都能从 `entry` 到达 |
| V6 | error | router 出边全是 `branch`，且恰有一条无条件的边指向 `else` |
| V7 | error | join 入边全是 `fan-in`，出边全是 `flow` |
| V8 | error | 去掉全部 `loop-back` 边后图无环 |
| V9 | error | `loop-back` 边必须落在 `loop` 节点上，且起点在该 loop 的 body 内 |
| V10 | error | loop 的 `body` 是存在的节点，且不是 loop 自己 |
| V11 | error | `subworkflow.workflow` 可解析，且引用图无环（无 catalog 时直接报错） |
| V12 | error | `format: json` 的边要求上游是带 `outputSchema` 的 agent 节点 |
| V13 | error | 所有模板引用指向存在的 `input` 参数、节点、边或 artifact 索引（`memory` 恒放行，`run` 根只接受 `scratchDir`） |
| V14 | error | 规模上限：200 节点 / 800 边 / 单节点 32 条出边 |
| V15 | error | loop body 闭合：只有 loop 节点允许跨边界连边 |
| V16 | error | `from: run-input` 需要文档有 input 节点；`lastMessages` 为正整数；`self` 节点的 `context` 不能是 `none` |
| V17 | error | `error` 边最多一条，且不能指向 `join`/`loop` |
| V18 | error | `tools` 中每个名字都在宿主 `allowedTools` 内（未传入 `allowedTools` 时跳过）；文档声明了 `tools` 时，每个 `tool` 节点的 `tool` 必须在其列表内 |
| V19 | warning | `artifactHandoff` 非 `off` 时，有出边但未声明 artifacts 的 agent 节点告警，除非设 `allowUndeclaredArtifacts: true`；`off` 时不触发 |
| V20 | error | `{{artifacts.<id>}}` 引用必须指向本文档中该引用节点的祖先 `agent` / `script` 节点 |
| V21 | error | 节点自身的 `artifacts` 声明不得引用自己的交接索引（`{{artifacts.<自身 id>}}`） |
| V22 | error | `artifacts` 声明的 `glob` 不得逃出 origin（`..` 段、前导 `/` 或盘符路径） |

## 完整示例

```yaml
schemaVersion: 1
id: parallel-review
name: Parallel review
description: 两路并行调研后汇总。
entry: start
nodes:
  - id: start
    kind: input
    params: [{ name: topic, required: true }]
  - id: facts
    kind: agent
    agent: researcher
    task: "研究：{{input.topic}}"
  - id: risks
    kind: agent
    agent: reviewer
    task: "找出风险：{{input.topic}}"
  - id: merge
    kind: join
    strategy: all
  - id: done
    kind: output
    value: "{{nodes.merge}}"
edges:
  - { id: start-to-facts, from: start, to: facts, kind: fan-out }
  - { id: start-to-risks, from: start, to: risks, kind: fan-out }
  - { id: facts-to-merge, from: facts, to: merge, kind: fan-in }
  - { id: risks-to-merge, from: risks, to: merge, kind: fan-in }
  - { id: merge-to-done, from: merge, to: done, kind: flow }
outputs:
  report: "{{nodes.done}}"
```

保存为 `workflows/parallel-review.yml` 后：

```text
/workflow validate workflows/parallel-review.yml
/workflow run parallel-review --input topic="deepseek harness"
```

JSON 与 YAML 等价，同一文档两种写法都会被接受。

## 运行时行为与产物

- `run` 以发起会话为 run-root 执行，agent 节点是它的子会话（路由默认跟随发起会话当前的 provider/model，`runRootProvider` / `runRootModel` 可固定），完成或失败后向发起会话发一条精简 follow-up：runId 与结果、首个 run 产物路径（仅 completed 且存在时）与每节点失败原因，末尾附「向用户转述即可、勿调查」的行为指令；产物完整清单以侧栏 run 卡片与 `/workflow list` 为准。
- 每次 Run 一个目录：`<runsDir>/<runId>/` 下 `workflow.json`（启动时快照）、`journal.jsonl`（全部事件，journal 是唯一真源）、`artifacts/<nodeId>/`（`output` 节点产物文件）、`outputs/<nodeId>.json`（节点输出，供断点重试复用）。`artifactHandoff` 非 `off` 时另写派生的 manifest 视图：`manifest.json`（Run 根索引，按 `path` 合并全部节点的交接条目，后结算者胜并记录 `supersededBy`）、`nodes/<nodeId>/manifest.json`（节点最新 manifest）、`nodes/<nodeId>/attempts/<round>-<attempt>/manifest.json`（按 `artifactAttemptHistory` 保留最新 N 份）、`copy` 模式下 `nodes/<nodeId>/files/…`（复制进 Run 的交接文件）、`scratch/`（草稿区）、`subworkflows/<nodeId>/<childRunId>/`（子 Run 的独立目录）。`persistRuns: false` 时只留内存态 journal 与内存态 manifest 视图（不落盘）。
- 侧栏看板展示活跃 Run 与最近 `recentRuns`（默认 5）个已结束 Run：节点状态、耗时、输出预览（`wirePreviewBytes`，默认 2048）、错误详情、入边载荷；工具栏可复制/下载 mermaid。
- Run 级预算：`runTimeoutMs`（默认 3600000 ms）与 `maxSteps`（默认 200，跨帧累计）。
- `agent` / `script` 节点可声明 `artifacts`（见「节点字段」）：节点完成后在 Run 工作目录扫描命中文件（仅统计该节点新增或改写的文件，往次 Run 的遗留不混入），作为节点产物进入 journal 与 Run summary；侧栏节点详情给出可点开的 `dsh-resource://` 文件链接（完成通知不枚举产物清单，以 run 卡片为准）。`artifactHandoff` 非 `off` 时同步写交接 manifest 与索引，且 `node-end` 携带 `handoff` / `round` / `attempt` 字段（见「产物交接与运行目录」）。
- 重试：仅 `transient`/`timeout` 类失败可重试，上限 `defaults.maxAttempts`；`deterministic` 与 `auth` 永不重试；工具失败的分类已在执行器边界按 `retryableToolErrors` 落定（白名单外的错误码记为 `deterministic`，默认空即全部不重试）。节点以 failed 收尾时，`node-error` 带 `refusal`（该类别不重试 / 次数用尽），侧栏节点详情显示「未重试」原因。
- 输出截断续跑：非结构化 agent 节点以 `max-tokens` 结束时，优先在同一个子会话里续跑，保留已有上下文与工作区修改；单节点最多自动续跑 `defaults.maxOutputContinuations` 次。累计预算取 `defaults.maxOutputTokens`，缺省取 agent `maxTokens`；两者都未配置时不做无法核算额度的自动续跑。初始请求也会被总预算 capped，之后每轮实际 `maxTokens = min(agent 单轮上限, 累计预算剩余额度)`；预算耗尽或无法读取累计用量时按 `deterministic` 失败，不转入新会话重试。续跑仍受 agent `timeoutMs` 与 Run 预算约束；没有可观察进展或续跑次数耗尽也同样确定性失败。设为 `0`、宿主不支持续跑或节点声明 `outputSchema` 时沿用原来的 transient 新会话重试。若希望允许多轮续跑，应把 `maxOutputTokens` 显式设为大于单轮 `maxTokens` 的总预算。
- 断点重试（Run 级）：`/workflow retry <runId>`（run id 可用唯一前缀）。仅 `failed` / `cancelled` 且没有 ask 轮在等答复的已结算 Run 可重试。引擎从该 Run 的 journal 播种：已完成且 `outputs/<nodeId>.json` 摘要匹配的节点直接复用（`run-retried` 记录带 `reusedNodeIds`，复用节点不重跑；时间线卡片对可重试的失败 Run 显示「重试」按钮与「· 可重试」角标，重试后显示「已重试 · 复用 N 个已完成节点」）；已答复的 ask 轮直接回放不再提问；其余节点重执行，`inputs` 复用 journal 记录值（v1 不支持 `--input` 覆盖）。重试沿用同一 runId，journal 在原段之后追加新段（`run-retried` 为段边界，孤儿恢复按最后一段判活）。workflow 定义变更（hash 不匹配）拒绝重试；旧 Run 缺 outputs 文件时对应节点降级重执行；`persistRuns: false` 无 journal，本来就无恢复语义。
- 长期记忆：Run 启动时读入 `<memoryDir>/<workflowId>.md`（默认 `.dsh/xl-build/memory/`），只经 `{{memory}}` 与 `context: { "from": "memory" }` 进入模型；Run 结算后由 `memoryCurator`（默认内置 `memory-curator`）策展一次并写回。`memoryEnabled: false` 时整条链路跳过。

## 产物交接与运行目录

`artifactHandoff`（默认 `off`）决定节点声明的产出文件如何在下游可用：

- **`off`（默认）**：只做只读扫描——命中文件作为 `dsh-resource://` 链接出现在 journal 与 Run summary，无角色、无摘要、无 manifest，`{{artifacts.*}}` 渲染为空，V19 不触发，`{{run.scratchDir}}` 渲染为空且结算不清理 `scratch/`。
- **`reference`**（首个开启的模式）：每个命中文件记录 origin 相对 `path`、字节大小与 SHA-256 写进节点 manifest；下游仍读取 origin 文件本身，摘要用于**检测**文件是否被改写，不提供恢复——并发 Run 改写同一文件时只能发现、不能回滚。
- **`copy`**：在 `reference` 基础上把文件复制进 Run 目录，条目带 `storedPath`（相对 Run 根，`nodes/<nodeId>/files/…`）且 `copied: true`；读取规则是 `storedPath ?? path`（有副本读副本，否则读 origin 路径）。只有 `role: handoff` 且路径可安全复制的条目才复制；`inplace` 留在项目内不复制。

字节上限：单文件 `artifactMaxBytes`（默认 8 MiB），单节点复制总量 `artifactMaxTotalBytes`（默认 64 MiB）。超限的文件**优雅降级为引用**（`copied: false`、无 `storedPath`），不失败、不截断内容。索引渲染另有 `artifactIndexMaxBytes`（默认 64000）限额。节点结算时若某文件已消失，条目记为 `missing: true`（保留在 manifest，但不进索引、不进 Run 根索引）。

节点 manifest 与 Run 根 `manifest.json` 都是 journal 中 `node-end` 记录的派生视图，journal 才是唯一真源。`node-end` 新增可选字段：`handoff`（`HandoffFile[]`，仅在交接开启时携带，每项含 `path` / `storedPath?` / `title?` / `summary?` / `bytes` / `sha256` / `role` / `copied` / `missing?`）、`round`（loop 轮次，循环外为 1）、`attempt`（结算该节点的尝试序号）；`ArtifactRef` 也新增可选 `role`（`handoff` | `inplace`）。

**子 Run（`subworkflow`）**：交接开启时子 Run 在 `subworkflows/<nodeId>/<childRunId>/` 建自己的目录、journal、manifest 与复制文件，父 Run 的 journal **不接收**子 Run 记录；父 manifest 只收集子 Run 索引中 `role: handoff` 的条目，`storedPath` 前缀为 `subworkflows/<nodeId>/<childRunId>/` 且 `copied: false`（父 Run 不重复复制字节）。孤儿恢复会扫描这些嵌套 journal，按顶层 Run 判活。`off` 时保留旧的共享 store 行为，不建子目录。

**scratch**：`scratch/` 是交接开启时给节点的草稿区，模板经 `{{run.scratchDir}}` 寻址。Run 结算时默认删除它，`keepScratch: true` 保留。`{{run.scratchDir}}` 只在 `runsDir` 位于 Run 工作目录之内时启用——否则沙箱拒绝写入，启动时打一条警告并把该根禁用（渲染为空）。

## Python DSL

`.py` 定义由插件自带的 `xl_build` 包编译，插件只读编译产物：

```sh
python py/xl_build build my-flow.py -o workflows/my-flow.json
# 等价：把 py/ 加入 PYTHONPATH 后
python -m xl_build build my-flow.py -o workflows/my-flow.json
```

```python
from xl_build import Workflow

workflow = Workflow(id="py-chain", name="Python chain")
workflow.input("start", params=[{"name": "topic", "required": True}])
workflow.agent("research", agent="researcher", task="Research: {{input.topic}}", artifacts=["doc/research.md"])
workflow.output("done", value="{{nodes.research}}")
workflow.edge("start", "research")
```

编译产物必须是合法的 schemaVersion 1 文档，否则加载时报同样的校验错误。

## 当前实现状态

schema 接受、但引擎当前不消费或直接失败的字段/路径，写工作流时请绕开：

| 项目 | 实际情况 |
| --- | --- |
| `tool` 节点 | 已接通：经宿主工具注册表执行（发起会话作用域 + `allowedTools` 白名单，文档级 `tools` 只能收窄），Run 启动前预检；见「节点字段」与 V18 |
| `script` 的 `runtime: ptc` | PTC 运行时未接，运行即失败；只有 `shell` 可用 |
| `script` 的 `args` | schema 接受，执行器未使用 | 通过 `env`（模板值经环境变量传入）或 `stdin: edges` 传参 |
| `script` 的 `command`/`script` 模板 | `{{...}}` 只影响日志里的 node-input 文本；真正执行的命令是原文，动态内容请走 `env` 或 `stdin: edges` |
| `subworkflow` 节点 | 命令层校验未传 workflow catalog，V11 必然报 `cannot verify subworkflow ...`，`validate`/`run` 都会被拒 |
| 节点 `timeoutMs`、`defaults.nodeTimeoutMs` | 引擎未计时；节点耗时只受 Run 级 `runTimeoutMs` 与 agent 定义里的 `timeoutMs` 约束 |
| 节点 `maxAttempts` | 引擎只用 `defaults.maxAttempts`（每节点覆盖未接线） |
| `join.failFast` | 未读取 |
| 边 `select` | 未实现；要改载荷用边 `template` |
| agent 节点 `outputSchema` | 仅参与 V12 校验；结构化输出取 agent 定义里的 `outputSchema` |
| `/workflow validate` 与 agent 存在性 | 不检查 `agent` id 是否存在，run 时才报 `unknown agent "<id>"` |
| `artifacts`（`agent` / `script`） | 已接通：`artifactHandoff` 非 `off` 时按声明解析、按 `role` 分类、计算摘要并写 manifest/index；`off`（默认）时按旧的只读扫描上报链接 |
| `inputs`（`agent`） | 已接通：按 node id 把上游节点的交接索引注入任务文本（每个 id 一次，无索引则为空） |

## 目录与配置覆盖

`workflowsDir` 默认 `workflows`，相对 `dsh` 进程工作目录；可在 profile 的 `cordis.yml` 覆盖（入口 id 见 `cordis.patch.yml`）：

```yaml
- id: xl-build
  config:
    workflowsDir: D:\work\my-workflows
    runsDir: D:\work\my-workflows\.runs
```

相关配置项：`workflowsDir`、`runsDir`、`maxConcurrentNodes`、`maxSteps`、`runTimeoutMs`、`scriptTimeoutMs`、`allowedScriptRuntimes`、`allowedTools`、`retryableToolErrors`、`persistRuns`、`recentRuns`、`wirePreviewBytes`、`memoryEnabled`、`memoryDir`、`memoryMaxBytes`、`memoryCurator`、`runRootProvider`、`runRootModel`、`artifactHandoff`、`artifactMaxBytes`、`artifactMaxTotalBytes`、`artifactIndexMaxBytes`、`keepScratch`、`artifactAttemptHistory`。

## 示例工作流的调用命令

本目录随附示例工作流 `xl-build-pipeline`：`input(goal)` → `manager` 出执行计划 → `worker` 与 `scripting-engineer` 并行实现 → `join` 汇总 → `reviewer` 只读复核 → `output`。`xl-build-pipeline.yml` 与 `xl-build-pipeline.json` 内容逐字段一致，`xl-build-pipeline.py` 是 Python DSL 源码（目录扫描不识别 `.py`，须先编译）。四个 `agent` 引用（`manager` / `worker` / `reviewer` / `scripting-engineer`）都是包内置定义，无需额外配置。

本目录还随附内置工作流 `cmodel-chip-pipeline`：`input(requirement)` → `cmodel-designer` 设计（实现细节经引擎 ask 回路向发起会话的用户提问，答复编回节点重跑并落入 facts；无 ask 通道或多轮未获答复时不单独中止，后续节点按现有 facts 继续，可能失败或产出不完整工程）→ `scaffold` 脚本节点把 `resourcesRoot/demo/` 脚手架拷贝为工作目录下的工程目录（芯粒名目录，chiplet 为空时 `demo/`），并清理 `inc/*`、删除 `build/` → `cmodel-implementer → cmodel-builder` 修正循环（构建未通过回带反馈重跑，3 轮）→ `cmodel-reviewer` QA 终局核验（未通过走报告输出）→ `input.pack=yes` 时 `cmodel-packer` 打包 → 输出（含仿真 stdout）。产出目录约定：报告类文件（设计文档、构建/运行报告、评审结论、打包清单）一律写 `<工作目录>/doc/`；工程文件写 `<工作目录>/<芯粒名>/`。五个 `agent` 引用均为包内置定义；`resourcesRoot` 指向含 `templates/` 与 `demo/` 的 Skill-sc_model 目录绝对路径（必填）；`cmodel-orchestrator` 不入图，派发由本图拓扑承担。唯一输入是 `requirement`；`chiplet`、`need_driver`、`pack` 等实现细节由 designer 在无法推断时经 `ask.questions` 向发起会话提问，用户答复后落入 facts，不存在绕过 ask 的命令输入。`scaffold` 的脚本是 PowerShell（win32 的 `ctx.shell` 即 `pwsh -Command`）；脚本节点命令原文不做模板渲染，resourcesRoot 与芯粒名经入边模板走 `stdin: edges` 传入。

| 命令 | 作用 |
| --- | --- |
| `/workflow validate <插件目录>/workflow/cmodel-chip-pipeline.yml` | 校验该文档；通过回答 `Valid: cmodel-chip-pipeline (13 nodes, 15 edges)` |
| `/workflow run cmodel-chip-pipeline "<芯粒与需求>"` | 运行流水线；唯一必填输入是 `requirement`（位置参数即它）。resourcesRoot、chiplet、need_driver、pack 等实现细节都由 designer 在无法推断时经 ask.questions 向发起会话提问，用户作答后引擎把答复编回该节点重跑；无 ask 通道或多轮未获答复时不再单独中止，后续节点按现有 facts 继续。 |
| `/workflow export cmodel-chip-pipeline --mermaid` | 输出该工作流的 mermaid 拓扑 |

运行前提：无需配置——本目录作为内置工作流目录随包加载，`run` / `list` / `export` 在用户目录之外自动回落到这里（用户目录同 id 的文档覆盖内置版本，见「目录与文件约定」）。`validate` 按文件路径校验，路径相对 `dsh` 进程工作目录解析，示例路径按实际安装位置调整前缀。

| 命令 | 作用 |
| --- | --- |
| `/workflow validate <插件目录>/workflow/xl-build-pipeline.yml` | 校验一个文档文件；通过回答 `Valid: xl-build-pipeline (7 nodes, 7 edges)`，失败逐条列出 `V<n>: <原因>`。`.json` 产物同理 |
| `/workflow run xl-build-pipeline "<目标>"` | 按文档 `id` 运行；位置参数填进第一个未提供的必填输入（这里等价 `--input goal=<目标>`），其余输入用 `--input k=v`。命令立即返回 `started run <runId> for <id>`，结束时向发起会话发 follow-up |
| `/workflow run xl-build-pipeline "<目标>" --self plan` | 加 `--self <nodeId>` 后该节点挂在发起会话执行，用户可继续对话 |
| `/workflow retry <runId>` | 断点重试一个已失败的 Run（run id 可用唯一前缀）：从 journal 播种已完成节点与已答复的 ask 轮，其余节点重执行，完成后仍向发起会话发 follow-up。回答 `retried run <runId>; reusing N completed node(s), the rest re-execute`（无可复用节点时 `no completed nodes could be restored, every node re-executes`）；Run 仍在运行、已成功完成、定义已变更或前缀歧义时拒绝并说明原因 |
| `/workflow list` | 列出 `workflowsDir` 下全部文档（`- <id>: <name> (n nodes, m edges)`）；坏文件显示 `invalid — <错误>`，不影响其它文件 |
| `/workflow export xl-build-pipeline --mermaid` | 输出该工作流的 mermaid 拓扑 |
| `python py/xl_build build workflow/xl-build-pipeline.py -o workflow/xl-build-pipeline.py.json` | 把 `.py` DSL 源码编译成插件可读的 JSON；改过源码后重跑，再对产物执行 `validate` |
| `python -m xl_build build <script>.py -o <out>.json` | 上一行的等价形式，需先把 `py/` 加入 `PYTHONPATH` |

`yml` 与 `json` 同 id 共存时：用户目录里 `run` 取扫描顺序的第一个有效文档；内置目录里同 id 按文件名字序去重。两者内容一致，行为无差别。
