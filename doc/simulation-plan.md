# dsh-xl-build 仿真模块设计计划（Verilog / C++ / SystemC）

- 日期：2026-12-21
- 状态：已按两轮 Oracle 可行性评审修订；并合入 Vivado 功能对照补充（第二轮）
- 目标读者：实现者 / 评审者
- 交付形态：在 `scratch-plugin/dsh-xl-build/` 内增量实现，不改 `packages/`

---

## 0. 修订摘要

### 第一轮（Oracle 可行性评审）

1. **数据通道改道（阻塞项修复）**：`binding.session.command()` 只返回 `{ matched }`，丢弃 `CommandResult`（`packages/api/session-controller/src/client/sessions/session.ts:412-416`），命令文本持久进会话日志并渲染为会话命令卡片。因此命令只保留动作触发；**所有数据返回改走** `ctx.get('remote')` 结构注入（`remote.workspaceFiles.read/readBytes/list`）或投影记录。原 `/sim read`、`/sim list`、`/sim status` 取消，`reader.ts` 模块取消。
2. **投影机制补齐**：`stateVersion` 3→4；`emptyXlBuildProjection` 播种 `sim`；`applyRunRecord` 增加显式 sim case；客户端 `wireFor` 合并扩展 sim；client `wire.ts` sim 解析可选默认空。
3. **Shell 约束写明**：`simTimeoutMs` 受 shell 执行器 `maxTimeoutMs`（默认 600s）钳制；`simDir` 数据须位于会话沙箱工作区根之下；工作区外**读取**不受限。
4. **Python 探测**：runner 启动前按候选序列探测并缓存。
5. **客户端修正**：`renderFactorySlot` 是组件 prop（非可 import 值），需向下传递；目录选择对话框 `listDirectory` 由 `ctx.get('uiWorkspace').listDirectory` 提供，v1 以路径输入框兜底；type-only import 的包补 devDependencies。
6. **目标会话明确**：所有 `/sim` 动作寻址到面板绑定会话（`retainConversation` 保留的会话）。

### 第二轮（Vivado 功能对照补充）

7. **消息窗口 + 跳转源码**：`xl_sim` 输出结构化诊断，报告区新增消息列表，点击定位到文件行。
8. **仿真顶层/Testbench 选择**：工程记录含仿真设置（top、参与文件集、时长）。
9. **波形查看器（M5 二期）**：优先调用本机 GTKWave 打开 VCD；本期先保证 VCD 作为产物识别与交付。GTKWave 是宿主机外部窗口，不在 Web 面板内嵌渲染。
10. **Relaunch**：`/sim rerun <jobId>` 按上次工程/工具/设置重跑；任务保留策略 `simRecentJobs`。
11. **工程文件最小管理**：新建文件、设为仿真顶层、从仿真排除/恢复。
12. **单文件语法检查**：`/sim check` 触发 `xl_sim check`，诊断经记录回投影。

### 第三轮（Oracle 二轮评审）

13. **命令串引号**（should-fix）：`--files f1,f2` 未加引号会被 pwsh 解析为数组展开成多个 argv；内联 JSON 脆弱。改为 settings 落盘传文件路径 + `psQuote` 辅助；python 探测判据为 exit 0 且输出匹配 `Python \d`。
14. **产物路径字段**（should-fix）：`ArtifactRef.path` 是 `dsh-resource://` 地址，`remote.workspaceFiles.read` 不解析地址——sim 产物载荷与视图增加文件系统路径字段，地址仅供 `openResource`。
15. **视图侧上限**（should-fix）：上限只放在 wire 视图（`buildXlBuildView`），不进 fold（投影契约 `projection.ts:5-8`）；`simDiagnosticsMax` 同时约束 jobs 与 checks 的诊断，`checks` 路径数与 projects 数量定上限。
16. **id 全局唯一**（should-fix）：jobId/projectId 用时间戳+随机生成，避免跨会话合并按 id 键冲突。
17. **诊断路径规范化**（should-fix）：定义规范键（工程根相对、`/` 分隔、Windows 大小写折叠）；单条 message 截断加 `messageTruncated` 标记（与 hover 全文承诺一致）。
18. **check 补齐**（should-fix）：`-I` 包含路径策略、`.sv` 加 `-g2012`、"自包含"局限扩展到 C++、多文件误报（unknown module type）单独归类、新增 `simCheckStart` pending 标记。
19. **`/sim` 命令引号**（should-fix）：复用 `tokenize()`（`workflow.ts:60-87`），路径含空格必须引号包裹，含 `'` 的路径用双引号。
20. **VCD 查看方式**（第四轮调整）：M5 改用 GTKWave 查看产物，不再以自研 Canvas 查看器为前提；若后续增加面板内嵌波形，仍须使用 `readBytes` 字节窗口增量拉取，避免行分页每页从头计数的 O(N²)。
21. **note 落实**：`-tnull` 拼写固定并在 M1 对装机验证；simDir 沙箱措辞修正（写边界是会话工作区根而非 cwd；`index.ts:353-358` 是 warn 先例；read-only 会话 fail loud）；会话生命周期（bind 时幂等重扫工程目录、rerun 归属校验、工作目录移动的失效行为）；树徽标与操作渲染路径定案（name 内嵌标记 + 工具栏操作）；`WorkflowPanelProps` 补 `PropsRenderFactories`；job 状态闭联合集与默认值写明。

## 1. 目标与范围

为插件增加"仿真"能力：后端提供脚本驱动的编译 / 仿真 / 报告 API（SystemC、Verilog、C++ 三套实现），前端提供 Vivado 风格的工程视图（文件树 + 文件内容窗口）与仿真视图（3 个仿真按钮 + 消息窗口 + 结果报告），并覆盖最小工程管理（新建文件、设顶层、排除文件）、单文件语法检查、按上次配置重跑；M5 二期通过 GTKWave 提供 VCD 波形查看。

**非目标（本期不做）**：交互式仿真调试（force 信号、断点、`run <time>` 单步——依赖交互式仿真器会话，与批处理 `xl_sim` 契约冲突）、模型自动发起仿真的 agent 工具、zip 上传导入、插件自有 Remote 方法（能力集构建期固定）、综合/实现/比特流（需 yosys/nextpnr 等 FPGA 工具链）、IP Catalog / Block Design、Hardware Manager、Elaborated 原理图、完整 IDE 编辑器（补全/实时检查）。M5 不在 Web 面板内自研波形渲染；游标测量、缩放与模拟量显示直接使用 GTKWave 自身能力。文件树不做行内操作与行内徽标组件（渲染路径见 §5.2）。

## 2. 现状结论（可直接复用的缝，含评审修正）

| 缝 | 现有实现 | 复用方式 |
|---|---|---|
| 脚本执行 | `src/host/workflow/script-exec.ts:45` `createShellScriptExecutor`（走 `ctx.shell`，带 sandboxPolicy、timeout、`stdoutMaxBytes` 1MiB 显式设置） | 仿真宿主执行器照此模式直调 `ctx.shell`，继承沙箱策略；**参数引号见 §4.3** |
| 客户端→宿主**动作**通道 | 命令通道 `binding.session.command(text)`（`src/client/mount.ts:482-491`）+ `/workflow` 命令模板（`src/host/commands/workflow.ts:534`，`startRun` 异步启动先例 `:417-427`；**`tokenize()` 引号解析 `:60-87`**） | 仅用于动作触发：`/sim import/run/rerun/cancel/top/include/exclude/newfile/check/wave`；返回值只有 `{matched}`，不承载数据；路径参数按 tokenize 约定加引号 |
| 宿主→客户端**数据**通道 | Session 投影 `xlBuild`（`projection.ts:518`）+ `XL_EVENTS` 持久记录（`events.ts:421/442/467`） | 任务状态/工程清单/诊断/错误原因经记录折叠进投影 `sim` 节；**上限只在 wire 视图应用（`projection.ts:5-8` 契约）** |
| **文件内容读取**（评审新增） | `remote.workspaceFiles.read`：行分页文本（5000 行 / 2MiB 每页），**每页从头计数（O(N²)），仅用于 ≤500 行日志预览**；`readBytes`：字节窗口（O(N)、二进制安全），可供后续内嵌 VCD 查看器拉取；工作区外文件也可读（`packages/api/workspace-files`） | 面板内文件窗口与日志正文用行分页 `read`；M5 的 VCD 交给宿主机 GTKWave，不经浏览器加载；完整文本查看器走 `dsh-resource://` 地址 + `ctx.sidebarRight.openResource`（已实现的 `openArtifact` 路径）。客户端注入 `remote` 服务名即可（结构注入，无 value-import） |
| 目录列举（评审新增） | `ctx.get('uiWorkspace').listDirectory` 或 `remote.workspaceFiles.list` | 目录选择对话框的 `listDirectory` 回调 |

**文件显示引擎约束**（已核实）：插件 client 构建纯净门（`tools/build.mjs` `CLIENT_EXTERNALS`）禁止 value-import `@deepseek-ai/dsh-client-ui-sidebar-documentpreview`，但**允许** `@deepseek-ai/dsh-client-ui-primitives` 与 `@deepseek-ai/dsh-client-ui-slots`。面板内文件窗口用 `CodeBlock` + `languageForPath` / `useCodeHighlighter`（与 dsh 代码预览同一 Shiki 高亮内核）；完整查看器体验用 `openResource`。`renderFactorySlot` 不是可 import 的值，而是框架投给每个注册组件的 prop（`PropsRenderFactories`，`packages/client/ui-slots/src/client/index.ts:522-534`，`:647` 确认渲染器向所有注册组件供应），需在 `WorkflowPanelProps` 类型中显式加入并向下传递。

## 3. 总体设计

```
┌─ 前端 (client) ────────────────────────────────────────────────┐
│ WorkflowPanel 新增两个 tab：文件 │ 仿真                          │
│  （WorkflowPanelProps 增 PropsRenderFactories 类型）             │
│  文件 tab：[导入工程](路径引号约定) + [新建文件] + 文件树         │
│           (renderFactorySlot prop；顶层标记=调用方 name 内嵌)    │
│           → 点文件 → workspaceFiles.read 行分页 → CodeBlock     │
│           （定位行：按目标行取所在分页 + 锚点滚动）；工具栏        │
│           [设顶层|排除|恢复|检查]（作用于选中文件）               │
│  仿真 tab：3 个仿真按钮 + [重跑]；任务列表(simRecentJobs) →      │
│           报告区 = 消息窗口(诊断,点击跳转,截断标记) + summary +  │
│           日志预览(行分页≤500行) + 产物(路径字段 read / 地址      │
│           openResource, VCD 识别 + [在 GTKWave 中打开])；         │
│           工程设置卡片(top/文件数/时长)                          │
│  inject 增 'remote'（结构注入）；命令寻址到面板绑定会话           │
└──────────────┬─────────────────────────────────────────────────┘
               │ /sim 动作命令（上行，tokenize 引号约定）
               │ xlBuild 投影 sim 节（状态/清单/设置/诊断/错误，下行）
               │ remote.workspaceFiles.read / readBytes（客户端直连）
┌─ 宿主 (host) ─▼─────────────────────────────────────────────────┐
│ src/host/sim/：project.ts(工程记录=manifest+仿真设置+文件管理,   │
│  全局唯一 id) · runner.ts(ctx.shell 执行,settings.json 落盘+     │
│  psQuote,超时/取消/沙箱/python 探测/rerun 归属校验) · wave.ts    │
│  (GTKWave 探测与启动) · command.ts                               │
│ 数据落盘 .dsh/xl-build/sim/（须在工作区根内）：                  │
│   projects/<projectId>.json · <jobId>/{job.json,settings.json,  │
│   result.json,logs/,wavefile/,wave.vcd}                         │
│ XL_EVENTS 新增 7 条 sim* 记录；投影 stateVersion 3→4，           │
│ wire.view 增 sim（视图侧上限在此应用）                           │
└──────────────┬─────────────────────────────────────────────────┘
               │ ctx.shell: <python> -m xl_sim run --settings '<jobDir>/settings.json'
┌─ 脚本 (py/xl_sim) ──────────────────────────────────────────────┐
│ run：compile / simulate / report 三阶段（settings 文件含         │
│      tool/project/top/files/duration）；check：单文件语法检查    │
│ 三个工具模块（verilog.cpp.systemc）；stdout 只出 JSON 契约       │
│ （diagnostics 含规范路径+messageTruncated；产物含文件路径 path） │
│ 日志/产物/VCD 写入 --out 目录                                    │
└─────────────────────────────────────────────────────────────────┘
```

## 4. 后端设计

### 4.1 仿真脚本（`py/xl_sim/`，仿 `py/xl_build` 的包形态）

- 入口两个子命令（第三轮修正：**设置经文件传递，命令行不传文件列表与内联 JSON**）：
  - `python -m xl_sim run --settings '<jobDir>/settings.json' --out '<jobDir>'`。settings 文件由宿主 runner 写入（内容：`tool`、`project`、`top?`、`files?`、`durationNs?`、工具链覆盖），`--settings` 值经 `psQuote` 包裹（见 §4.3）。`--top/--files/--duration` 仅作手动调试覆盖保留，默认一律从 settings 读。
  - `python -m xl_sim check --tool verilog|cpp --project <dir> --file <f>`：单文件语法检查模式，只产出诊断，不仿真。参数细则（第三轮修正）：
    - C++：`g++ -fsyntax-only`，**必须传 `-I`**——工程根 + manifest 条目所在目录；含项目头文件的 C++ 文件**不属于自包含**，局限文案须说明；
    - Verilog：`iverilog -tnull`（固定此拼写），**传 `-I`** 包含目录；`.sv` 文件加 `-g2012`；对自包含文件有效——多文件设计会报 "unknown module type"，诊断归类须把该错误单独标注（"多文件设计请直接运行完整仿真"），避免与真实语法错误混淆；`-tnull` 行为在 M1 对装机版本验证（§8）；
    - SystemC 不支持 check（需要 SYSTEMC_HOME 头文件路径，文件级检查无意义）。
- `run` 三阶段契约：**编译 → 仿真 → 报告**，stdout 仅输出一行 JSON 结果（大内容全部落盘）：

```json
{ "tool": "verilog", "status": "passed|failed|error",
  "phases": [{ "name": "compile", "exitCode": 0, "durationMs": 4200, "log": "logs/compile.log" }],
  "diagnostics": [
    { "file": "src/top.v", "line": 42, "column": 9, "severity": "error",
      "message": "...", "messageTruncated": false } ],
  "summary": { "tests": 12, "failed": 0, "durationNs": "...", "power": "..." },
  "artifacts": [{ "path": "logs/compile.log", "kind": "log", "bytes": 1204 },
                { "path": "wave.vcd", "kind": "vcd", "bytes": 524000 }] }
```

  - **diagnostics（第二/三轮修正）**：各阶段解析编译器/仿真器输出中的 `file:line:col: severity: message` 行，按出现顺序排列；上限 100 条（超出截断并附列表级 `truncated: true`），单条 message 截 500 字符并附 **`messageTruncated: true`**（UI 的"hover 全文"即 500 字符内全文）。**路径规范化**：`file` 归一为**工程根相对、`/` 分隔、Windows 大小写折叠**的规范键（与 manifest 条目和 `sim.checks` 键同一规范），`column` 缺失或为 1 时容忍并置 0。
  - **产物条目（第三轮修正）**：`path` 是 `--out` 目录下的**文件系统相对路径**；宿主换算为可被 `remote.workspaceFiles.read/readBytes` 使用的绝对路径放进记录/视图（`ArtifactRef.path` 的 `dsh-resource://` 地址仅供 `openResource`，两者并存）。`kind:'vcd'` 供前端识别波形产物（Verilog 默认 `iverilog -vcd` 产出 `wave.vcd`；SystemC VPI 出 VCD 为 M5 增强项）。
  - **默认值（第三轮补齐）**：`files` 缺省 = 工程记录中全部 `included: true` 的 manifest 条目（"从仿真排除"即过滤此集合）；`durationNs` 缺省不传——Verilog 批处理运行至测试平台自终止，SystemC 按 Simulator 内 `sc_start` 时长。
- 工具链默认值（均为 Config 可换）：
  - **Verilog**：Icarus（`iverilog -o sim.vvp ...` + `vvp`），报告解析 vvp 输出的 pass/fail 计数；
  - **C++**：`g++/clang++` 单目标编译 + 运行测试可执行文件；
  - **SystemC**：按 systemc-cmodel 规范——探测 `SYSTEMC_HOME`，CMake 构建（Ninja/MinGW 回退），运行后解析 `dynamic_power:` 行与 `wavefile/` 产物。
- 每阶段独立日志文件，控制台输出截断进 `summary`。

### 4.2 Config 新字段（`src/host/config.ts:15-105, 107-141`，遵循"无硬编码可调项"）

| 字段 | 默认 | 说明 |
|---|---|---|
| `simEnabled` | `false` | 仿真总开关（关时 `/sim` 命令报未启用） |
| `simPython` | `'python'` | 调起 `xl_sim` 的解释器；runner 按候选序列探测并缓存首个**同时满足 exit 0 且输出匹配 `Python \d`** 者（裸 exit-code 探测会被 Windows Store 的 `python.exe` 别名欺骗） |
| `simVerilogCommand` | `'iverilog'` | Verilog 编译器命令 |
| `simCppCompiler` | `'g++'` | C++ 编译器命令 |
| `simSystemcCommand` | `'cmake'` | SystemC 构建入口 |
| `simSystemcHome` | `''` | SystemC 安装根目录（含 `include` 与 `lib`）；空时由 runner 探测进程 `SYSTEMC_HOME`，GUI 宿主未继承该环境变量时用此项显式配置 |
| `simGtkWaveCommand` | `'gtkwave'` | M5 波形查看器命令；从 PATH 探测，也可用绝对路径覆盖；启动失败时给出安装或配置指引 |
| `simTimeoutMs` | `600_000` | 单次仿真总超时；**受 shell 执行器 `maxTimeoutMs`（默认 600_000）钳制**，配置更大值无效，文档需注明 |
| `simDir` | `'.dsh/xl-build/sim'` | 任务数据目录（会话工作区根相对解析）。**校验时机（第三轮修正）**：工作区根是按会话解析的（`sandboxPolicy.resolve({session})`），故校验发生在**绑定会话后的 run 启动时** fail loud（绝对路径落在工作区外时），而非配置加载期；`index.ts:353-358` 的 runsDir 检查是 **warn 先例**（禁用 scratch 并告警），本插件选择更严格的 run 启动 fail loud |
| `simLogPreviewLines` | `500` | 报告区日志正文渲染行数上限（行分页 `read`，单页足够；超出部分用完整查看器打开） |
| `simRecentJobs` | `5` | 投影 `sim.jobs` 与磁盘任务目录的保留条数（镜像 `recentRuns` 语义，超出淘汰最旧已完结任务并追加 `simJobsPruned`） |
| `simMaxChecks` | `200` | `sim.checks` 路径数上限（第三轮新增；超出淘汰最旧，视图侧同步应用） |
| `simMaxProjects` | `20` | 投影保留的工程记录数上限（第三轮新增；超出淘汰最旧，视图侧同步应用） |
| `simDiagnosticsMax` | `100` | 单次 run/check 折叠进投影的诊断条数上限；**在 `buildXlBuildView` 应用（jobs 与 checks 都约束），不在 fold 应用**（第三轮修正，见 §4.4） |

（初版的 `simMaxReportBytes` / `simReadMaxBytes` 取消：分页与字节上限由 `workspaceFiles.read` 自身的 5000 行 / 2MiB 页上限承担，插件不再自建读端点。）

### 4.3 宿主模块（新建 `src/host/sim/`）

| 模块 | 职责 |
|---|---|
| `project.ts` | 工程记录管理：`importProject(sessionId, rootPath)` 校验路径存在、扫描文件清单（按扩展名分类 `.v/.sv/.vh`、`.cpp/.h`、SystemC 标记、`CMakeLists.txt`），落盘 `simDir/projects/<projectId>.json`（manifest + 仿真设置 `{top?, files?, durationNs?}`，**不写用户工程目录**）+ 追加 `simProjectUpdated` 记录；**id 生成（第三轮）**：projectId = 时间戳+随机（全局唯一），杜绝跨会话合并键冲突；文件管理动作：`createFile`（在用户工程内新建空文件并更新 manifest；用户命令/按钮触发，非模型可达；可选加固：拒绝位于会话工作区外的工程根）、`setTop`、`setIncluded`（排除/恢复，改记录不改文件；排除即从默认 files 集合过滤）；所有变更回写工程记录并追加 `simProjectUpdated`；manifest 条目 ≤ 2000；拒绝不存在路径（fail loud，报错含路径与修复建议，用 `HarnessError`） |
| `runner.ts` | `runSimulation(sessionId, projectId, tool)`：创建 jobId（时间戳+随机，全局唯一）→ 落盘任务目录 **`<jobId>/job.json`（task 元数据：projectId/tool/工程快照设置）与 `<jobId>/settings.json`（xl_sim 输入）** → 解析沙箱策略（自发起会话，`index.ts:300-303` 模式）与 Python 探测 → **组装命令串（第三轮）**：`<python> -m xl_sim run --settings '<abs path>' --out '<abs path>'`，路径经 `psQuote(text) = "'" + text.replace(/'/g, "''") + "'"` 包裹（单测覆盖空格/中文/撇号）→ `ctx.shell` 执行（cwd=任务目录、`env.PYTHONPATH`、`timeoutMs`、AbortSignal、`stdoutMaxBytes` 1MiB 显式设置）→ 解析结果 JSON（含 diagnostics 与产物 `path`）→ 换算产物绝对路径 → 追加 `simJobStart/simPhase/simJobEnd` 记录。**沙箱与校验（第三轮修正）**：`simDir` 位于会话工作区根内的校验在 run 启动时 fail loud；会话沙箱为 read-only 时仿真输出无法落盘——同样 fail loud 并给"切换会话为 workspace-write"指引（可透出 `ShellSandboxInfo.denied` 事实）。`rerun(jobId)`（第三轮修正）：**归属校验**——job 目录必须位于绑定会话的 simDir 之下，否则 fail loud；通过后按 `job.json` 快照（原工程/工具/设置）以新 jobId 重新入队，工程记录已删除则 fail loud；任务目录已被 `simJobsPruned` 淘汰时同样 fail loud。`check(sessionId, projectId, file)`：先追加 `simCheckStart`（pending 标记，第三轮），完成/失败都追加 `simCheckDone` 终态（检查半途崩溃时 UI 可见 pending 未决）。**失败（含工具链缺失）必须写 `simJobEnd` 记录**（`status:'error'` + 可操作错误文案），面板才能显示失败原因——命令错误只渲染在会话时间线。fire-and-forget：`run` 与 `check` 的命令处理器均立即返回（先例 `workflow.ts:417-427`），不 await 完成 |
| `wave.ts` | `openWave(sessionId, jobId, path?)`：从指定任务的产物中定位 VCD，校验任务归属与文件存在性，经 `ctx.shell` 启动 `simGtkWaveCommand` 并传入 VCD 绝对路径。启动动作不等待 GTKWave 关闭、不改变仿真 job 状态；找不到 GTKWave 或 VCD 时 fail loud，提示安装/配置或先运行带波形的仿真 |
| `command.ts` | `createSimCommand`（模板照 `commands/workflow.ts:534`）：动作子命令 `import <path>` / `run <projectId> <tool>` / `rerun <jobId>` / `cancel <jobId>` / `top <projectId> <file>` / `include\|exclude <projectId> <file>` / `newfile <projectId> <relPath>` / `check <projectId> <file>` / `wave <jobId> [path]` / `--help`；`index.ts:881` 处注册。**参数解析（第三轮）**：复用插件既有 `tokenize()`（`commands/workflow.ts:60-87`，支持单/双引号）并在 `--help` 文案写明约定——路径含空格必须引号包裹；该 tokenizer 不支持引号内转义，含 `'` 的路径用双引号包裹。**不设** `read`/`list`/`status` 数据子命令（数据走投影与 `remote.workspaceFiles`）。所有动作寻址到面板绑定会话（见 §5.0） |

（初版的 `reader.ts` 取消：文件内容读取由客户端直连 `remote.workspaceFiles.read` 完成，宿主自有服务，无需插件自建读端点——读取目标为宿主扫描产出的规范路径或产物 `path` 字段。）

**会话生命周期（第三轮新增）**：工程记录与任务目录落盘于工作区相对的 `simDir`，会话关闭（仍存储）后仍可解析（`workspace-files/src/index.ts:84-93` 回退到存储会话 cwd）；会话**归档**后客户端合并丢弃该会话贡献（`mount.ts:327`），面板失去 sim 节——处理：绑定会话时**幂等重扫** `simDir/projects/*.json`（projectId 已在该会话投影则跳过，否则追加 `simProjectUpdated`），同工作区的新会话自动恢复工程可见性；绑定会话的工作目录移动会迁移沙箱工作区根（`sandbox-policy/README.md:51`），`simDir` 随之解析到新根、旧任务目录滞留旧根——行为定案：旧记录视为失效，面板提示"工作目录已变更，请重新导入工程"。

### 4.4 事件与投影（含第三轮扩展）

- `events.ts:421` `XL_EVENTS` 增 **7 条**记录：`simProjectUpdated`（工程记录变更：导入/新建文件/设顶层/排除/bind 重扫，载荷含 manifest + 仿真设置）、`simJobStart`、`simPhase`、`simJobEnd`（`status`、`error?`、`summary?`、`diagnostics?`、`artifacts`——每条含 `ref: ArtifactRef`（地址，供 openResource）**与 `path`（文件系统绝对路径，供 `workspaceFiles.read/readBytes`）**）、`simCheckStart`（pending 标记，第三轮新增）、`simCheckDone`（`projectId`、`path`（规范键）、`tool`、`ok`、`diagnostics`）、`simJobsPruned`（超出 `simRecentJobs` 淘汰，载荷含被淘汰 jobId 列表）。zod schema 带 `version: z.literal(1)`，`PluginRecordMap` 合并声明 + 版本守卫同步更新。
- **job 状态闭联合集（第三轮补齐）**：`running | passed | failed | error | aborted`（宿主侧；`passed|failed|error` 来自 xl_sim JSON，`aborted` 为取消分类）。switch 全覆盖 + `assertNever`（仓库惯例）。
- `projection.ts` 五处必改：
  1. **`stateVersion` 3 → 4**（`:529`；投影契约：state 字段或折叠语义变更必须 bump，schema 接受不够——`packages/session/session-projection/README.md`）；
  2. `emptyXlBuildProjection`（`:215-217`）播种 `sim: { projects: [], jobs: [], checks: {} }`；
  3. `applyRunRecord`（`:262-437`）增加显式 `sim*` case（现 `default` 分支 `:434-436` 会静默吞掉未知类型）：`simProjectUpdated` 按 id 替换 projects 条目、`simJobEnd` 合并 diagnostics/artifacts、`simCheckStart` 写 `checks[path]` 为 pending、`simCheckDone` 覆写终态、`simJobsPruned` 淘汰 jobs——**fold 不做任何上限截断**（投影契约：fold 保留完整记录，上限只属于 wire 视图）；
  4. `buildXlBuildView`（`:464-511`）输出 `sim` 节并在**视图侧应用全部上限（第三轮）**：`jobs[].diagnostics` 与 `checks[].diagnostics` 按 `simDiagnosticsMax` 截断（附 `truncated` 标记）、`checks` 按 `simMaxChecks` 淘汰、`projects` 按 `simMaxProjects` 淘汰、`jobs` 按 `simRecentJobs` 保留；产物条目输出 `{ ref: ArtifactRef, path: string }` 双字段；
  5. wire schema 中 `sim` 以可选 + 默认空表达，保证旧缓存视图可解析。
- 客户端三处必改：
  1. `mount.ts` `wireFor`（`:291-344`）**合并逻辑扩展 sim**：projects 按 id 合并、jobs 按 jobId 合并（淘汰同步）、checks 按 path 合并——id 全局唯一（第三轮），故按 id 键合并安全；
  2. `wire.ts:164-218` sim 节 schema 为可选默认空，`parseXlBuildView` 按部就班容忍缺失（镜像 `runs` 的解析方式，旧缓存视图不弃整面板）；
  3. `SessionProjectionMap` 已声明 `xlBuild` 键，视图类型扩展即可，无需新键（复用现有跨会话合并机制，比第二个投影简单）。

## 5. 前端设计

### 5.0 客户端接入面（含第三轮补充）

- `mount.ts:144` `inject` 增 `'remote'`（结构注入调用 `remote.workspaceFiles.read/readBytes`；无 value-import，纯净门不受影响；type-only import 需要的包补 devDependencies）。
- **`WorkflowPanelProps` 增 `PropsRenderFactories`**（第三轮：渲染器已向所有注册组件供应，`ui-slots:647`，但现类型未声明——`WorkflowPanel.tsx:98-102`；镜像 `XlBuildConversationSlotPanelProps` 的写法）。
- `renderFactorySlot` 是组件 prop：从注册组件 `WorkflowPanel` 向下传递给 `FilesPage`/`SimPage`（先例 `ConversationColumn.tsx:63,84`），**不可 import**。
- **目标会话**：面板是多会话的、命令按会话寻址——所有 `/sim` 动作发往面板绑定的会话（`retainConversation` 保留的会话）；未绑定时按钮禁用并提示"先打开一个会话"。归档/迁移行为见 §4.3 会话生命周期。

### 5.1 Tab 接入（`panel/WorkflowPanel.tsx:104/114/283-334`）

`TAB_ORDER` 前插 `'files' | 'sim'`，`TABS` 增两个描述符（`labelKey: 'tab.files' / 'tab.sim'`），页面条件分支新增两块。跨页跳转（消息窗口点击 → 文件行定位）经面板级共享状态（当前打开文件 + 目标行，`useState` 提升）。

### 5.2 文件 tab（`panel/FilesPage.tsx` 新建，模板参照 `ArtifactsPage`）

- **导入按钮**：v1 = 路径输入框 + 校验（`/sim import` 触发；含空格路径按 tokenize 约定引号包裹；成功/失败反馈由会话命令卡片承载，工程清单经投影出现）。增强项（v1.5）：`directory.browser.dialog` Factory（先例 `ExecHostOption.tsx:273`）+ `listDirectory` 回调取自 `ctx.get('uiWorkspace').listDirectory`。
- **左侧文件树**：`props.renderFactorySlot('sidebar.files.tree', …)`（type-import `@deepseek-ai/dsh-client-ui-sidebar-files/client`，root scope、任意插件可渲染），数据来自投影 `sim.projects[].entries`；行图标用 ui-primitives `FileTypeIcon` / `PathLabel`。**顶层标记与行操作渲染路径（第三轮定案）**：`FileTreeInput` 无行操作钩子、`meta` 仅 `{kind,hidden,size}`、accessory 组件拿不到调用方 store、`rowTriggerProps` 仅右键菜单——因此：(a) **顶层标记经调用方提供的 `name` 字段内嵌**（如 `▲ ` 前缀，最终样式实现期定）；(b) **行内操作不实现**——"设为仿真顶层 / 从仿真排除 / 恢复"放内容窗口工具栏，作用于当前选中文件。
- **文件管理最小集（第二轮，渲染路径第三轮修正）**：内容窗口工具栏 `[设为顶层]`（`/sim top`）、`[排除/恢复]`（`/sim include|exclude`，排除项在树中灰显）；工具栏 `[新建文件]`（`/sim newfile`，文件名输入，仅 manifest 已识别扩展名）。不做删除/重命名（二期再议）。
- **单文件语法检查（第二轮）**：内容窗口工具栏 `[检查]` 按钮 → `/sim check <projectId> <file>` → 投影 `sim.checks[path]` 状态机（pending → 终态），诊断并入消息列表（见 5.3）。
- **主区内容窗口**：点击文件 → 按规范键定位 manifest 绝对路径 → `remote.workspaceFiles.read(sessionId, path, {offset, limit})` 行分页读取 → `CodeBlock`（`languageForPath` 推断语言）；**定位行（第三轮细化）**：CodeBlock 无行锚点 API（仅 `lineNumbers`/`contentRef`，`CodeBlock.tsx:17-54`），薄封装经 `contentRef` 数 `.line` 元素滚动至目标行并以宿主类高亮（不改 ui-primitives）；目标行不在已取分页时先按行号换算所在分页取数；消息跳转/诊断点击的目标行均走此路径；超页显示截断提示 + "在查看器中打开"按钮走 `ctx.sidebarRight.openResource`。布局：树 240px 可拖宽（复用 `ResizeHandle`），Vivado Sources 风格。

### 5.3 仿真 tab（`panel/SimPage.tsx` 新建）

- **左列仿真导航**（Vivado Flow Navigator 风格）：三个竖排按钮 `运行 Verilog 仿真 / 运行 C++ 仿真 / 运行 SystemC 仿真`，下方当前工程卡片（**仿真设置摘要：top 模块、参与文件数、时长**，来源为工程记录）+ 工具链探测状态点（来自最近一次 `simJobEnd`）。
- **右侧任务区**：任务列表（tool、状态（§4.4 闭联合集）、耗时、phase 进度，数据来自投影 `sim.jobs`，按 `simRecentJobs` 保留），每行 `[重跑]`（`/sim rerun`），选中任务下方报告区四个块：
  1. **消息窗口（第二轮）**：诊断列表（severity 图标 error/warning/info、`file:line`、message），数据源 = 当前任务的 `simJobEnd.diagnostics` + `sim.checks`（语法检查，含 pending 态）；点击一条 → 切到文件 tab、按规范键取绝对路径打开、定位到行（§5.1 共享状态）；hover 展示 message 全文——**已截断消息带 `messageTruncated` 标记**（第三轮修正，全文即 500 字符内内容）；多文件 "unknown module type" 类诊断按 §4.1 归类显示指引文案。
  2. **Summary 表**：来自 `simJobEnd.summary`（tests/failed/duration/power）。
  3. **日志正文**：取产物条目的 `path` 字段（第三轮：地址字段不可用于读取）→ `remote.workspaceFiles.read` 行分页（`simLogPreviewLines` 行上限，ui-primitives `TerminalBlock`）。
  4. **产物行**：波形日志/VCD/报告——文本与报告"打开"走 `openResource`（地址字段）；`kind:'vcd'` 条目 M5 前以文本打开，M5 后提供 `[在 GTKWave 中打开]`（`/sim wave <jobId> [path]`），同时保留文本打开入口。
- **失败显示**：`simJobEnd.error` 直接渲染在报告区（工具链缺失给安装指引文案；read-only 沙箱拒绝给"切换会话为 workspace-write"指引）；命令卡片在会话时间线同步提示，两处一致。
- 运行中按钮变"取消"（`/sim cancel`，AbortSignal 中止，结果按 `aborted` 分类）。
- 文案全部进 `locales.ts` 中英字典（`XlBuildKey` 同步）；`wire.ts` 补 sim 节 schema（client 侧 zod 复述，宿主/客户端 face 隔离惯例）。

### 5.4 波形查看器（M5 二期，第四轮改为 GTKWave）

- 输入：`kind:'vcd'` 产物条目（iverilog `-vcd` 产出；SystemC VCD 产出为同阶段增强项；C++ 仿真无波形，维持日志）。
- 打开方式：产物行提供 `[在 GTKWave 中打开]`，通过 `/sim wave` 让宿主启动 `simGtkWaveCommand`，默认执行 `gtkwave '<VCD 绝对路径>'`。GTKWave 自己负责大文件加载、信号树、缩放、游标、进制与模拟量显示，插件不重复实现。
- 运行位置：GTKWave 窗口打开在 **DSH 宿主所在机器**，不是浏览器内嵌窗口；远程浏览器访问、宿主机无桌面环境或未安装 GTKWave 时，按钮仍保留文本产物入口，并显示可操作错误。
- 进程与状态：启动查看器不属于 compile/simulate/report 阶段，不等待 GTKWave 退出，不把查看器关闭误判为仿真取消或失败；仿真 job 保持原状态。
- 后续可选：只有在明确需要 Web 面板内嵌波形时，才另行设计 `WaveViewer.tsx` + `readBytes` 字节窗口增量解析；不属于 M5 交付前提。

## 6. 数据流（验收主链路）

1. 导入：`[导入工程]` 输入路径（含空格按 tokenize 约定引号）→ `/sim import <path>`（寻址面板绑定会话）→ 校验/扫描 → 投影 `sim.projects` → 文件树渲染；路径无效时会话卡片显示可操作错误。
2. 查看文件：点 `demo/src/top.v` → 规范键取绝对路径 → `remote.workspaceFiles.read` 行分页 → CodeBlock 高亮显示；"在查看器中打开" → `openResource`。
3. 设顶层：选中 `tb_top.v` → 工具栏 `[设为顶层]` → `/sim top` → `simProjectUpdated` → 树内 name 标记 + 仿真设置卡片更新。
4. 仿真：`[运行 Verilog 仿真]` → runner 写 `settings.json` → `/sim run`（命令串仅含 `--settings`/`--out` 两个 psQuote 路径）→ `simJobStart` → `simPhase` 进度 → `simJobEnd`（含 summary/**diagnostics（规范路径+截断标记）**/artifacts（双字段）含 `wave.vcd`）→ 报告区渲染；点诊断条目 → 文件 tab 定位 `file:line`。
5. 重跑：任务行 `[重跑]` → `/sim rerun <jobId>`（归属校验通过）→ 新任务按 `job.json` 快照执行。
6. 检查：内容窗口 `[检查]` → `/sim check` → `simCheckStart`（pending）→ `simCheckDone` → 消息列表更新（含 `-I`/`-g2012` 后的真实诊断）。
7. 失败链路：未装 iverilog → runner 探测失败 → `simJobEnd(status:'error', error:'未找到 iverilog，安装后或配置 simVerilogCommand')` → 面板报告区显示指引；read-only 沙箱 → 指引切换 workspace-write；命令卡片同步提示。

## 7. 风险与约束（第三轮修正后）

- **沙箱**：仿真执行的是用户工程代码，必须走 `ctx.shell` 继承会话 sandboxPolicy；不可绕行直调 `child_process`。**写边界是会话沙箱工作区根**（workspace-write 模式下根内任意路径可写，与 shell cwd 无关——`sandbox-policy/README.md`；初版"cwd ≠ 工作区根时写入被拒"的表述有误已修正）。`simDir` 须解析到工作区根内：绑定会话后的 run 启动时校验 fail loud（`index.ts:353-358` 的 runsDir 检查是 warn 先例，本插件更严格）。**read-only 会话**是沙箱的失败安全默认——仿真输出无法落盘，run 启动时 fail loud 并给切换指引。**读取**不受限（沙箱只圈写不圈读）：导入任意盘上位置的工程可读。文件管理动作（新建文件）由宿主直接 fs 写入用户工程——与 artifact-store 同级机制（`artifact-store.ts:12-15` 直写 `node:fs`）、仅用户命令/按钮可达（非模型工具），按文档化处理；可选加固：拒绝位于会话工作区外的工程根。
- **参数引号**（第三轮新增）：宿主组装的命令串由 PowerShell 自行解析——文件列表/JSON 一律不上命令行（settings 走文件 + `psQuote`）；`/sim` 命令文本路径参数按 tokenize 约定引号。CJK 路径在命令行经 UTF-16 CreateProcess 传递可存活（pwsh 5.1 的编码告警只涉 stdin，不涉参数）。
- **超时上限**：`simTimeoutMs` 受 shell 执行器 `maxTimeoutMs`（默认 600_000）钳制，超配无效；超长仿真需拆阶段或后续放宽执行器配置。
- **Windows Python**：探测判据必须 exit 0 且输出匹配 `Python \d`（Store 别名欺骗裸 exit-code）；无候选可用时 fail loud 给安装指引。
- **会话日志体量**：命令文本与 sim 记录都持久进会话日志；文件内容**绝不**经命令/记录承载；每条 `simJobEnd` 诊断 ≤ 100 条（每条 ≤ 500 字符 ≈ 单条记录 ≤ 60KB），**日志按 run 累积不清除**——`simDiagnosticsMax` 是唯一杠杆，必要时下调；wire 侧另有视图级截断（§4.4）。
- **产物地址**：`dsh-resource://` 地址仅当目标位于会话工作区内可达；`simDir` 在工作区内已保证；**面板读取一律走产物 `path` 字段（文件系统路径），地址仅供 `openResource`**（第三轮）。
- **GTKWave**（M5）：启动外部进程仍走 `ctx.shell`，VCD 路径使用绝对路径并正确引号包裹；GTKWave 运行在宿主桌面，不能承诺远程浏览器或无桌面宿主可用。大文件加载由 GTKWave 承担，插件不把 VCD 内容读入 projection 或命令记录。
- **会话生命周期**：归档丢弃投影贡献、bind 时幂等重扫恢复（§4.3）；工作目录移动迁移 `simDir` 边界，旧记录失效并提示重导入。

## 8. 实施顺序

| 阶段 | 内容 | 交付判据 |
|---|---|---|
| M1 后端骨架 | config 字段（含 `simMaxChecks`/`simMaxProjects`/`simDiagnosticsMax`）、`py/xl_sim` `run`（`--settings` 文件契约 + JSON 含 diagnostics 规范路径/messageTruncated/产物双路径 + VCD 产物约定）与 `check` 模式（`-tnull`/`-I`/`-g2012`/unknown-module 归类）、`sim/project.ts`（工程记录 + 全局唯一 id + 文件管理动作）、`sim/runner.ts`（`settings.json` 落盘、`psQuote` 及其单测【空格/中文/撇号】、python 探测判据、沙箱 run 启动校验与 read-only fail loud、诊断路径归一化单测、rerun 归属校验、`simCheckStart/Done`）、`/sim` 动作命令族（复用 `tokenize()`）；宿主单测（runner 超时/失败/工具缺失/python 缺失、诊断归一、文件管理回写、rerun） | **M1 手动验收以"中文+空格工程路径、双文件 Verilog 设计"为关卡**，记录实际组装的命令串与 `-tnull` 对装机版本的验证结果；`test/sim-runner.spec.ts`、`test/sim-project.spec.ts` 过 |
| M2 状态通道 | XL_EVENTS 七条 sim 记录、投影五处必改（stateVersion bump、播种、fold case 含 checks pending/淘汰且 fold 无上限、**视图侧全部上限**、可选 schema）、产物双字段（ref+path）、客户端 `wireFor` 合并扩展 + `wire.ts` 解析；`test/sim-projection.spec.ts`、旧缓存视图回归 | 投影 wire 含任务状态机、诊断（带截断标记）、工程设置；旧 checkpoint + 增量重放 == 全量重放 |
| M3 文件 tab | `WorkflowPanelProps` 增 `PropsRenderFactories`；`FilesPage`（`remote` 注入、路径输入导入、`renderFactorySlot` 文件树含 name 内嵌顶层标记、新建文件、工具栏设顶层/排除/恢复/检查、`workspaceFiles.read` 行分页 + CodeBlock 定位行【分页换算 + `.line` 锚点】、`openResource`）；`test/files-page.spec.tsx` | 导入→树→查看→设顶层→检查→消息跳转链路可用；截断与完整查看器按钮工作 |
| M4 仿真 tab | `SimPage` 三按钮 + 重跑（归属校验）+ 任务列表（保留策略）+ 报告区四块（消息窗口含 pending/截断标记/unknown-module 指引/summary/日志预览行分页/产物双字段）+ cancel + 失败指引（含 read-only 沙箱）+ 工程设置卡片；locales、`wire.ts`；`test/sim-page.spec.tsx` | §6 全链路验收 + 中英文案齐全 |
| M5（二期）波形查看器 | `simGtkWaveCommand` 配置、`sim/wave.ts`（任务/产物归属与存在性校验、GTKWave 探测、经 `ctx.shell` 启动）、`/sim wave <jobId> [path]`、VCD 产物行 `[在 GTKWave 中打开]`；SystemC VCD 产出增强；`test/sim-wave.spec.ts` | Verilog 仿真后可从产物行在本机 GTKWave 打开 `wave.vcd`；含空格/中文路径可启动；未安装、无桌面、无 VCD 时均有明确提示，且不影响原仿真任务状态 |

## 9. 已定默认项（四轮评审后更新，可改）

1. **两个 tab 加进现有 WorkflowPanel**（而非新建面板）——最低摩擦且符合"标签页"描述；若想要独立面板可在 M3 前改道 `ctx.slots.inject('main', …)` 注册第二面板。
2. **Verilog 默认 Icarus**，Config 可切 Verilator。
3. **导入 v1 = 路径输入框**（tokenize 引号约定）；目录选择对话框（`directory.browser.dialog` + `uiWorkspace.listDirectory`）作为 v1.5 增强项，zip 后续再说。
4. **脚本一个包三个模块**（`xl_sim run`），统一 spawn/超时/JSON 契约，按钮仍映射三条工具路径。
5. **数据通道分工**（评审确定）：动作 = `/sim` 命令（tokenize 引号）；状态/清单/设置/诊断/错误 = 投影记录；文件内容/目录列举/字节拉取 = `remote.workspaceFiles`（行分页 read / readBytes 字节窗口）；完整查看 = `openResource`。不新增插件自有 Remote 方法。
6. **文件管理最小集 = 新建 / 设顶层 / 排除恢复**（写工程记录，新建文件写用户工程）；删除/重命名二期再议。
7. **波形分期**：本期只做 VCD 产物识别与交付；M5 通过 GTKWave 外部窗口查看（`simGtkWaveCommand` + `/sim wave`），游标测量、缩放与模拟量显示使用 GTKWave 自身能力。面板内嵌 Canvas 波形不再是默认路线，仅保留为未来可选项。
8. **top 探测约定**：显式设置优先，缺省按 `tb_*`/`*_tb`/含 `sc_main` 命名约定自动探测，探测规则写进 `xl_sim` 文档。
9. **命令串安全**（第三轮定案）：文件列表与 JSON 不上命令行——settings 经 `<jobDir>/settings.json` 文件传递；内联参数一律 `psQuote`；`/sim` 命令路径参数按 tokenize 约定引号。
10. **顶层标记 = 调用方 name 内嵌**（如 `▲ ` 前缀）；**行操作不做**——设顶层/排除/恢复在内容窗口工具栏作用于选中文件。
11. **id 全局唯一**（时间戳+随机）；**会话生命周期** = bind 幂等重扫工程目录 + rerun 归属校验 + 工作目录移动后旧记录失效提示。
12. **上限全部在 wire 视图应用**（`buildXlBuildView`），fold 保留完整记录——与投影契约一致。

## 10. 工程中心化修订（取代运行时 Session 归属）

初版上述 `/sim` 会话命令、Session projection 状态通道与 `workspaceFiles(sessionId)` 文件读取已经完成并验证。后续产品决策改为：Files/Sim 与聊天会话完全解耦，直接打开工程文件夹。

现行方案以 [sim-project-centric.md](sim-project-centric.md) 为准：新增 `xlBuildSimulation` Remote，工程与任务按 `projectId`/`jobId` 全局管理，文件通过工程 manifest 白名单读取；Session record/projection 仅保留旧数据兼容和一次性迁移，不再作为界面运行时数据源。会话切换或停止不得影响工程选择与仿真进程，Host dispose 仍统一清理任务。本文 §6、§7、§9 中与之冲突的“绑定会话、会话归属、会话停止取消、只使用 projection/workspaceFiles”均由此节取代；沙箱、命令行安全、诊断上限和 GTKWave 约束继续有效。
