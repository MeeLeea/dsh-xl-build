# 节点产物交接（提案）

> **状态：提案，未实现。** 当前行为见 [workflow/README.md](../workflow/README.md)；成本背景见 [token-cost.md](token-cost.md)。

## 1. 问题

- 所有节点共用发起会话 cwd（`runRootCwd`），节点产出的文件没有角色区分：哪些是交接物、哪些只是就地修改、哪些是草稿，全靠事后扫描推断。
- `artifacts` 只在完成后扫描工作区原文件，不复制、无 digest；文件后续被改写，下游读到的就不再是上游产出的内容。
- 模板只有 `input` / `nodes` / `edges` / `memory`，下游拿不到上游产物路径。
- 没有"必须声明产物"或"引用必须来自上游"的校验。

结果：每个下游 agent 各扫一遍工作区，同一批内容按消费节点数重复计费，且无法确认读到的是上游当时那一版。

## 2. 目标与非目标

目标：按文件角色交接——声明产物记录路径、字节数与 SHA-256（默认不复制），未声明文件不参与交接，草稿集中到 Run 临时区；下游经模板拿到路径与 digest；保持 `model-visible ⟺ logged`；默认不改变现有行为。

非目标：agent 读路径硬隔离（宿主无 tool-filter 通道）；切换 agent 工作目录；边 / join / loop / ask 语义；分布式执行。

## 3. 现状

| 项 | 现状 |
|---|---|
| Run 目录 | `<runsDir>/<runId>/`，含 `workflow.json`、`journal.jsonl`、`artifacts/<nodeId>/`、`outputs/<nodeId>.json`；相对 `runsDir` 按 `process.cwd()` 解析 |
| 工作目录 | 全部节点用 `runRootCwd` = 发起会话 cwd（origin），不做切换 |
| 产物扫描 | 执行前基线 + 完成后只取新增 / 改写，最多 100 个，缺失不失败 |
| 产物引用 | `dsh-resource://`，带 bytes / title；不复制、无 digest |
| 模板与校验 | `input` / `nodes` / `edges` / `memory`；V1–V18；`schemaVersion: 1` |

## 4. 设计

### 4.1 文件分类

所有节点保持 cwd = origin，不切换工作目录。引擎按文件角色分类：

| 角色 | 声明方式 | 引擎行为 |
|---|---|---|
| 交接产物 | 节点 `artifacts` glob | 节点结束时计算 SHA-256，记录路径 + bytes + digest；默认不复制，下游直接读 origin 里的文件 |
| 就地修改 | 未声明 | 留在项目里，不参与交接；需要交接就补声明 |
| 草稿 | 未声明 | 不参与交接；`{{run.scratchDir}}` 指向 `<runsDir>/<runId>/scratch/`，Run 结束默认删除，`keepScratch: true` 保留 |

- `artifacts` 的 glob 相对 origin 解析；节点开始时按 glob 建基线，结束后只记录新增或改写的命中文件。
- digest 能发现文件被改写，但不能恢复被覆盖的内容；需要恢复时用 `copy`。
- 未声明但被修改的项目文件不记录（本期）；需要交接就补声明。
- `runsDir` 必须落在 origin 内：`{{run.scratchDir}}` 是 agent 的写入目标，超出 origin 会被沙箱拒绝。
- 并发 Run 仍可能写同一项目树；reference 下下游读的是路径当时的最新内容，digest 只能提示不一致。
- 不提供 `workdirMode`、per-node cwd 或 `work/<nodeId>`。

### 4.2 交接记录与可选副本

Config 新增 `artifactHandoff`（默认 `reference`）、`artifactMaxBytes`（建议 8 MiB）、`artifactMaxTotalBytes`（建议 64 MiB）；节点的 `artifacts` glob 仍在文档里声明。

`reference`：节点结束时按声明的 glob 匹配文件，计算 SHA-256，把 `path` / `bytes` / `digest` 写入 `node-end.artifacts`；文件留在 origin，下游直接读路径。文件之后被改写时 digest 不一致，只能检测、不能恢复。

`copy`：在 reference 基础上复制到 `artifacts/<nodeId>/files/<相对 origin 路径>`，写 `manifest.json`，`node-end.artifacts` 指向副本；目录先写 `.tmp` 再 rename。上限 `artifactMaxBytes`（建议 8 MiB）与 `artifactMaxTotalBytes`（建议 64 MiB）；超限文件降级为 reference（无副本），不失败节点。

### 4.3 模板

新增独立根，避免改动 `nodes` 结构：

```
{{artifacts.<nodeId>}}       // 清单：路径 + bytes + digest
{{artifacts.<nodeId>.list}}  // 纯路径列表
{{run.scratchDir}}           // 本 Run 的草稿目录
```

`artifacts.<id>` 同时暴露 `list`（`string[]`）与 `files`（`{name, path, bytes, digest}[]`）；`files` 整体 JSON 化，适合 `format: json` 的边或脚本 `stdin`。渲染结果进入 task，随 `node-input` 落 journal。

### 4.4 校验

| 规则 | 检查 | 级别 |
|---|---|---|
| V18 | 有出边的 `agent` 必须声明 `artifacts`，或设 `allowUndeclaredArtifacts: true` | warning |
| V19 | `{{artifacts.<id>}}` 只能引用可达上游的 `agent` / `script` | error |
| V20 | 节点自身 `artifacts` glob 不得引用自身产物 | error |

产物清单按 frame 隔离：loop 每轮独立，`carry` 不携带文件；subworkflow 的清单不出子 Run。

### 4.5 Agent 约定

`agent` 节点可选 `inputs`（上游节点 id，自动注入其产物清单）与 `allowUndeclaredArtifacts`；配 `readOnly` 与不含写工具的 preset。只做声明与提示，不做强制。

## 5. 成本

读文件仍是 tool result token，跨节点无 KV cache；哈希（以及可选的复制）不产生模型 token。收益来自蒸馏：

```
净收益 ≈ Σ(消费者数 × (源 token − draft token)) − 磁盘开销
```

原文拷贝净收益为负；小结论走边（≤ 64 KB），大内容留在工作区、由 artifact 清单引用，边里只传路径 + digest。

## 6. 兼容与迁移

- 新增字段全部可选，默认保持 v1 行为。
- 默认 `reference` + digest，`schemaVersion` 保持 1；`copy` 为可选开关，`digest` 是新增可选字段。
- 旧 Run 缺 `digest` 时按无 digest 读取（仍可消费，只是无法校验版本）。
- `runsDir` 相对路径的解析基准从 `process.cwd()` 改为会话 origin；`retry` 先按 origin 基准查找，未命中再回退旧 `process.cwd()` 基准。

## 7. 风险

并发 Run 仍会改同一项目文件；reference 下被改写只能靠 digest 发现、无法回滚；`artifacts` glob 过宽会把无关文件纳入交接；草稿清理策略缺失会堆积；读路径无法强制；Windows 路径长度与归一化；敏感产物保留。

## 8. 实施

- **P0**：文件分类、`reference` + digest、`runsDir` 按 origin 解析、`{{artifacts.*}}` 模板根；验收下游按 path + digest 完成交接。
- **P1**：`copy` 模式 + manifest + 上限 + 原子写；验收 `node-end` 与副本一致。
- **P2**：V18–V20、README；验收引用越界被拒。
- **P3**：`inputs` 注入、`{{run.scratchDir}}` + 默认清理 + `keepScratch`；验收草稿写到 `.dsh` 下、Run 结束可回收。
- **P4**：保留策略、Windows 路径；验收多次 Run 后磁盘不无限增长。

每阶段跑 `npm run build`、`npm test`，并同步 `workflow/README.md` / `user-guide.md` / `README.md`。

## 9. 相关文档

[token-cost.md](token-cost.md)、[workflow/README.md](../workflow/README.md)、[plan.md](plan.md)、[user-guide.md](user-guide.md)。
