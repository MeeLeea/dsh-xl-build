# 节点产物交接（提案）

> **状态：已实施。** P0–P4 全部落地，行为以 [workflow/README.md](../workflow/README.md)「产物交接与运行目录」为准；P5 的 attempts 保留与 Windows 路径归一化已实现。与本文的两处有意取舍：`run.json` 结算摘要未落盘（结算摘要只在 journal `run-end` 与命令层返回值中，plan.md 未收录该文件）；retry 复用节点按原 `handoff` 重写清单（见 §4.2）已实现。

## 1. 问题

- 所有节点共用发起会话 cwd（`runRootCwd`），节点产出的文件没有角色区分：哪些是交接物、哪些只是就地修改、哪些是草稿，全靠事后扫描推断。
- `artifacts` 只在完成后扫描工作区原文件，不复制、无 digest；文件后续被改写，下游读到的就不再是上游产出的内容。
- 下游只拿到路径列表，没有摘要和阅读顺序，只能整读文件或重新探索。
- 模板只有 `input` / `nodes` / `edges` / `memory`，下游拿不到上游产物路径。
- 没有"必须声明产物"或"引用必须来自上游"的校验；校验结果只有"拒绝"一种表达。

结果：每个下游 agent 各扫一遍工作区、整读文件，同一批内容按消费节点数重复计费，且无法确认读到的是上游当时那一版。

## 2. 目标与非目标

目标：按文件角色交接——声明产物可带 `title` / `summary` / `role` 标签，记录路径、字节数、SHA-256 与建议阅读顺序（默认不复制），未声明文件不参与交接，草稿集中到 Run 临时区；下游经模板拿到索引，按需读取；保持 `model-visible ⟺ logged`；默认关闭，开启后不改变现有文档语义。

非目标：agent 读路径硬隔离（宿主无 tool-filter 通道）；切换 agent 工作目录；边 / join / loop / ask 语义；分布式执行；按 session 建目录。

## 3. 现状

| 项 | 现状 |
|---|---|
| Run 目录 | `<runsDir>/<runId>/`，含 `workflow.json`、`journal.jsonl`、`artifacts/<nodeId>/`、`outputs/<nodeId>.json` |
| 目录解析 | `runsDir` 在 `apply()` 时按 `process.cwd()` 解析一次，全进程共用；`retry` 复用同一 `runId` 并向同一 journal 追加 `run-retried` 段 |
| 会话 | 发起会话即 run-root（`cwd` = 发起会话 cwd），launch / retry 不再新建 session；每个 agent 节点每次 attempt 新建 child session；sessionId 只进记录 |
| 工作目录 | 全部节点用 `runRootCwd` = 发起会话 cwd（origin），不做切换 |
| 子工作流 | 与父 Run 共用产物存储与 journal：`init` 覆盖父 `workflow.json`，`outputs/` 冲突，子 `run-start` 让恢复把段 `runId` 改写成子 id |
| 产物扫描 | 执行前基线 + 完成后只取新增 / 改写，最多 100 个，缺失不失败 |
| 产物声明 | `artifacts: string[]`（glob），无 title / summary / role |
| 产物引用 | `dsh-resource://`，带 bytes / title；无 manifest、无摘要、无 digest |
| 校验 | `ValidationIssue { rule, message, nodeId?, edgeId? }`，V1–V18，无 severity；`tool-readiness` 另返回 `string[]`；两者都是"非空即拒绝" |
| 模板 | `input` / `nodes` / `edges` / `memory`；`schemaVersion: 1` |

## 4. 设计

### 4.1 文件分类与 Run 目录

所有节点保持 cwd = origin，不切换工作目录。文档身份是 `(runId, nodeId, attempt)`，**不按 session 建目录**：session 是执行载体，随时销毁；产物必须跨 session 存活。

```
<runsDir>/<runId>/
  workflow.json                    # 文档快照，run 开始时写一次
  journal.jsonl                    # append-only：run-start / run-retried / node-* / run-end
  manifest.json                    # Run 级索引：合并各节点 handoff 条目
  outputs/<nodeId>.json            # 节点输出值，retry 复用
  scratch/                         # 草稿目录，settle 时默认删除
  nodes/<nodeId>/
    manifest.json                  # 该节点最后一轮交接清单
    attempts/<round>-<attempt>/manifest.json   # 历史结算，可配置保留数
  subworkflows/<nodeId>/<childRunId>/   # 子 Run 独立根，结构同上
```

结算摘要不单独落盘（实施时的取舍）：journal `run-end` 与命令层返回值承载同一内容。

| 角色 | 声明方式 | 引擎行为 |
|---|---|---|
| 交接产物 | `artifacts` 中 `role: handoff`（默认） | 节点结束时计算 SHA-256，记录路径 + bytes + digest；默认不复制，下游直接读 origin 里的文件 |
| 就地修改 | `role: inplace` | 留在项目里，记录进节点清单但不进入下游默认索引 |
| 草稿 | 未声明，或写进 `{{run.scratchDir}}` | 不记录、不交接；`scratch/` 在 settle 时默认删除，`keepScratch: true` 保留 |

- `artifacts` 的 glob 相对 origin 解析；节点开始时按 glob 建基线，结束后只记录新增或改写的命中文件。
- 字符串项等价于 `{ glob }`；对象项可带 `title` / `summary` / `role`，同一节点内按声明顺序首个命中生效。
- 同一路径被多个节点声明时，节点清单各自保留，Run 级索引按节点完成顺序取最后一条并记 `supersededBy`。
- 清单写入时逐项 `stat`；文件已删除则记 `missing: true` 并从索引剔除，不让整个节点失败。
- digest 能发现文件被改写，但不能恢复被覆盖的内容；需要恢复时用 `copy`。
- 未声明但被修改的项目文件不记录（本期）；需要交接就补声明。
- `runsDir` 保持全局解析，不做 per-origin 迁移；因此当 `runsDir` 落在 origin 之外时，agent 写 `{{run.scratchDir}}` 会被沙箱拒绝——run 启动时检测并禁用该模板根，同时报一条 warning。
- 并发 Run 仍可能写同一项目树；`reference` 下下游读的是路径当时的最新内容，digest 只能提示不一致。
- 子 Run 使用独立的产物存储与记录汇聚点，绑定 `subworkflows/<nodeId>/<childRunId>/`；父 `journal.jsonl` 不再收子记录（现状会把子 `run-start` 写进父 journal，恢复时把段 `runId` 改写成子 id）。
- 孤儿恢复同时扫描顶层与嵌套 `subworkflows/*/*/journal.jsonl`，否则父 Run 结算后子 Run 会在投影里一直停在 running。
- 不提供 `workdirMode`、per-node cwd 或 `work/<nodeId>`。

### 4.2 文档期标签与交接清单

`artifacts` 接受两种形式，字符串等价于 `{ glob }`：

```yaml
artifacts:
  - docs/design.md                    # 等价 { glob: docs/design.md }
  - glob: docs/api.md
    title: 接口约定
    summary: 下游实现前必读
    role: handoff
```

| 字段 | 默认 | 含义 |
|---|---|---|
| `glob` | 必填 | 相对 origin 的匹配式 |
| `title` | 空 | 展示名，进入索引 |
| `summary` | 空 | 一句话说明，进入索引 |
| `role` | `handoff` | `handoff` 交接 / `inplace` 就地修改；`draft` 只表示"不记录"，不写清单 |

同一节点内按声明顺序匹配，首个命中生效；未匹配任何对象声明的文件按字符串声明处理（`role: handoff`，无 title/summary）。节点可选 `summary`（模板），渲染后作为节点清单的节点级摘要。

节点结束时写 `nodes/<nodeId>/manifest.json`；键是 `(nodeId, round, attempt)`，该文件始终是最后一次结算，历史写 `attempts/<round>-<attempt>/`。loop 轮次来自 frame iteration，重试次数来自 `node-error` 的 attempt，`node-end` 新增可选 `round` / `attempt` 字段承载它们：

```json
{
  "runId": "8f3c…",
  "nodeId": "designer",
  "round": 1,
  "attempt": 2,
  "generatedAt": "2026-12-16T00:00:00.000Z",
  "summary": "本节点产出总体说明，供下游判断是否需要深入阅读",
  "files": [
    {
      "path": "docs/design.md",
      "title": "设计说明",
      "bytes": 12345,
      "sha256": "…",
      "summary": "架构决策与接口约定，实现前必读",
      "role": "handoff",
      "copied": false
    }
  ]
}
```

- `files` 的顺序就是建议阅读顺序；缺 `summary` 时下游按 `bytes` 升序试读。
- `path` 一律相对 origin；副本与子 Run 条目额外写 `storedPath`（相对 Run 根），读取规则是 `storedPath ?? path`，不引入第二套路径基准。
- `reference`（默认）：只有 `path`，`sha256` 是节点结束时的版本；文件被改写后 digest 失配，只能检测、不能恢复。
- `copy`：复制到 `nodes/<nodeId>/files/<相对 origin 路径>`，写 `storedPath`，`copied: true`，digest 永久有效。
- 子工作流节点写 `subworkflows/<nodeId>/<childRunId>/`，父清单只收子 Run 的 `role: handoff` 条目，`storedPath` 相对父 Run 根，`copied: false`；子 Run 自己的清单留在子目录。
- Config 新增 `artifactHandoff: 'off' | 'reference' | 'copy'`（默认 `off`）、`artifactMaxBytes`（建议 8 MiB）、`artifactMaxTotalBytes`（建议 64 MiB）、`artifactIndexMaxBytes`（默认同 `edgeMaxBytes`）、`keepScratch`（默认 false）、`artifactAttemptHistory`（默认 1）。
- `artifactHandoff: 'off'` 时保持现有扫描行为，不写清单、不注入模板。
- `persistRuns: false` 时清单只在内存中供下游读取，不落盘、不复制。
- glob 命中为空不失败、不告警，清单写 `files: []`；`artifacts` 对象使用 `strictObject`，未知字段在加载期报错。
- 复制前对源与目标做 `realpath` + 相对路径包含检查，拒绝 `..` 逃逸；`sha256` 与 `manifestPath` 只进 journal 与清单，不进客户端投影。
- 超限文件降级为 `reference`（`copied: false`），不失败节点；目录先写 `.tmp` 再 rename。
- `node-end` 新增可选 `handoff` 数组（path / bytes / sha256 / role / storedPath / title / summary），只进 journal；`artifacts` 保持 `dsh-resource://` 语义并新增 `role` 供客户端展示，不再往 `artifacts` 里塞 digest。
- 清单是 `handoff` 的派生视图，journal 是事实来源；`/workflow retry` 复用节点时不重新扫描，只按原 `handoff` 重写，内容相同则跳过。

### 4.3 模板

新增独立根，避免改动 `nodes` 结构：

```
{{artifacts.<nodeId>}}          // 紧凑索引：每行 path — bytes — title/summary（仅 handoff）
{{artifacts.<nodeId>.list}}     // 纯路径数组
{{artifacts.<nodeId>.files}}    // JSON：{ files: [path/storedPath/title/bytes/sha256/summary/role], truncated }
{{artifacts.<nodeId>.summary}}  // 节点总体摘要
{{run.scratchDir}}              // 本 Run 的草稿目录
```

`artifacts.<id>` 只渲染索引，不渲染文件内容；索引只列 `role: handoff`，`inplace` 不出现。`files` 渲染为 `{ files, truncated }` 对象（含 role），适合 `format: json` 的边或脚本 `stdin`；超过 `edgeMaxBytes` 时截断数组并置 `truncated: true`，不静默丢条目。渲染结果进入 task，随 `node-input` 落 journal。

配套改动：V13 的模板根白名单加入 `artifacts` 与 `run`；`templateStrings` 需要收集 `artifacts` 对象里的 `glob` / `title` / `summary`，否则对象形式里的模板引用不会被校验。
渲染层要一起改：`readVar` 的根分发与 `frameOf` 目前只认识 `input` / `nodes` / `edges`，只改 V13 白名单不会让 `{{artifacts.*}}` / `{{run.*}}` 渲染出内容。
`{{artifacts.<id>}}` 是对象，裸形式由 `renderTemplate` 特判成紧凑索引；`.files` / `.list` / `.summary` 走普通点路径，避免 `stringify` 把裸形式 JSON 化。
`.files` 在构造 frame 时按 `artifactIndexMaxBytes`（默认取 `edgeMaxBytes`）截断；模板层没有字节预算，边信封的截断不能替代。

### 4.4 下游读取

- 先读索引与 `summary`，再决定打开哪些文件；不要默认整读。索引只列交接产物，`inplace` 不默认出现。
- 节点清单取最后一次结算；需要历史时读 `attempts/<round>-<attempt>/`，默认只保留 1 份。
- 需要细节时用 `read` 的 offset/limit 或 `grep` 定位；超过 64 KB 的文件交给 `script` 节点预处理。
- 边只传索引（≤ `edgeMaxBytes`），不传全文。
- 下游输出引用 `path` + `sha256` 作为依据；读取用 `storedPath ?? path`，`copy` 读副本、`reference` 读 origin 当前版本，digest 不一致即视为上游已变更。
- 子工作流对父图只暴露 handoff 条目，父节点不需要知道子 Run 的内部结构。

### 4.5 校验

`ValidationIssue` 增加 `severity: 'error' | 'warning'`；V1–V18 一律 `error`，新规则按下表。`/workflow validate` 与 `/workflow run` 只在存在 `error` 时拒绝，`warning` 原样输出。`tool-readiness` 的 `string[]` 同步改为带 severity 的记录，现有三条仍为 `error`。

| 规则 | 检查 | 级别 |
|---|---|---|
| V19 | 有出边的 `agent` 必须声明 `artifacts`，或设 `allowUndeclaredArtifacts: true`；仅在 `artifactHandoff` 开启时生效 | warning |
| V20 | `{{artifacts.<id>}}` 只能引用可达上游的 `agent` / `script` | error |
| V21 | 节点自身 `artifacts` glob 不得引用自身产物 | error |
| V22 | `artifacts` glob 不得逃出 origin（`..` 或绝对路径） | error |

V13 同步放宽：`artifacts` / `run` 进入合法根，`run` 只接受 `scratchDir`；`{{run.scratchDir}}` 在 `runsDir` 不在 origin 内时降级为 warning 并由运行时禁用。V19 需要把 `artifactHandoff` 穿透到 `validateWorkflow` 的选项，当前命令层只透传 `allowedTools`。

### 4.6 Agent 约定

`agent` 节点可选 `inputs`（上游节点 id，自动注入其 handoff 产物索引与摘要）与 `allowUndeclaredArtifacts`；`inputs` 是叠加，不替换边或 `context`，同一节点在两处出现只注入一次。索引在 `agentOwnText` 阶段拼进 task，早于 `node-input` 记录；不要在 `runAgentNode` 里追加，否则会重演 ask 协议“模型可见但未记录”的问题。配 `readOnly` 与不含写工具的 preset。只做声明与提示，不做强制。

## 5. 成本

读文件仍是 tool result token，跨节点无 KV cache；哈希（以及可选的复制）不产生模型 token。收益来自蒸馏：

```
净收益 ≈ Σ(消费者数 × (源 token − draft token)) − 磁盘开销
```

原文拷贝净收益为负；小结论走边（≤ 64 KB），大内容留在工作区、由 artifact 清单引用，边里只传索引。清单与摘要本身很小，收益来自下游少整读、少探索；Run 级索引随节点数增长，注入前按 `artifactIndexMaxBytes` 截断。

## 6. 兼容与迁移

- 新增字段全部可选，`artifactHandoff` 默认 `off`，默认保持 v1 行为。
- `severity` 是新增字段，旧规则默认 `error`；旧调用方按 `issues.length` 判断仍然等价。
- 开启后默认 `reference` + digest，`schemaVersion` 保持 1；`copy` 为可选开关，`digest` 是新增可选字段。
- 旧文档的字符串 `artifacts` 等价于 `{ glob, role: 'handoff' }`，无 title/summary；对象形式是新增可选写法。
- 旧 Run 缺 `manifest.json` 时从 `node-end.artifacts` 合成清单，`summary` 为空、`files` 按原字段排序；缺 `digest` 时按无 digest 读取。
- 旧的 `artifacts/<nodeId>/` 扫描产物继续可读；新清单写 `nodes/<nodeId>/`，两者不互相覆盖。
- `runsDir` 解析方式不变（`process.cwd()` 一次），不做迁移；`retry` 继续复用同一 `runId` 与同一目录。
- 子工作流的新目录只影响新 Run；旧 Run 的共享存储保持可读。
- 会话与目录解耦：sessionId 只出现在 journal 与清单的 attempt 记录中，不作为路径。
- `node-end.handoff` 与 `node-end.round` / `attempt` 都是可选新增字段；旧 Run 缺 `handoff` 时从 `artifacts` 合成，缺 `round` 时按 1 处理。
- 子 Run 的独立 journal 只影响新 Run；恢复扫描扩展到 `subworkflows/*/*/journal.jsonl`。
- `plan.md`（设计权威）与 `workflow/README.md` 的 V1–V18 表、`test/validate.spec.ts` / `test/tool-readiness.spec.ts` 的精确断言需同步为 V1–V22 与带 severity 的记录。

## 7. 风险

并发 Run 仍会改同一项目文件；`reference` 下被改写只能靠 digest 发现、无法回滚；`summary` 质量依赖上游，可能失真；`artifacts` glob 过宽会把无关文件纳入交接；`warning` 可能被忽略，V19 的实际约束力有限；`attempts/` 历史与子 Run 目录会放大磁盘占用；`scratch` 在 `runsDir` 出界时不可用；读路径无法强制；Windows 路径长度与归一化；敏感产物保留。

## 8. 实施

- **P0**：`severity` 字段与命令层分流、文件分类、`artifacts` 对象标签、`node-end.handoff`（含 round/attempt）、节点清单（含 summary/role）、`reference` + digest、Run 级索引、`{{artifacts.*}}` 渲染（V13 白名单 + `readVar` / `frameOf` + 裸形式特判 + `artifactIndexMaxBytes`）、V22；验收下游只读索引即可决定读哪些文件，warning 不阻断运行。
- **P1**：子 Run 独立存储与记录汇聚点 + 嵌套 journal 恢复；验收父 journal 不含子记录、崩溃后子 Run 能结算为 cancelled。
- **P2**：`copy` 模式 + `copied` 标记 + 上限 + 原子写；验收 `node-end` 与副本一致。
- **P3**：V19–V21、`tool-readiness` 级别化、V19 的 `artifactHandoff` 穿透、README / plan.md / 测试同步；验收引用越界被拒、未声明只告警。
- **P4**：`inputs` 注入索引与摘要、`{{run.scratchDir}}` + 默认清理 + `keepScratch` + 出界检测；验收下游不打开文件也能选对产物、草稿 Run 结束可回收。
- **P5**：`attempts/` 保留策略、子 Run 清理、Windows 路径；验收多次 Run 后磁盘不无限增长。

每阶段跑 `npm run build`、`npm test`，并同步 `workflow/README.md` / `user-guide.md` / `README.md`。

## 9. 相关文档

[token-cost.md](token-cost.md)、[workflow/README.md](../workflow/README.md)、[plan.md](plan.md)、[user-guide.md](user-guide.md)。
