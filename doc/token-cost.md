# Token 成本模型与预算边界

本文说明一次 Run 在哪些环节产生模型 token、现有预算实际约束什么、哪些成本没有上限。字段定义见 [workflow/README.md](../workflow/README.md)，设计意图见 [plan.md](plan.md)。

## 1. 计费单位是模型面

| 节点 | 产生 token | 说明 |
|---|---|---|
| `agent` | 是 | 每次激活一次调用；ask 轮与重试各算一次 |
| `ask` | 否 | 节点不发请求；答复触发上游 `agent` 重跑 |
| `script` | 否 | 输出进入 `agent` 时才计费 |
| `router` / `join` / `input` / `output` / `note` / `tool` | 否 | 纯计算或未接线 |
| `subworkflow` | 继承 | 等于子图 `agent` 之和 |
| 记忆策展、完成通知唤醒 | 是 | 各每 Run 一次（开始时的会话占位不调用模型） |

纯脚本流水线接近零；成本集中在 `agent` 节点和把内容送进 `agent` 的边。

## 2. 一次激活的输入

固定部分：preset 的 system prompt 与工具定义、角色 prompt、task 模板。可变部分：`context`（`none` 默认、`lastMessages`、`run-input`、`memory`）、入边信封（单边 ≤ `defaults.edgeMaxBytes`，默认 64000 字节）、模板中的 `{{memory}}` / `{{nodes.*}}` / `{{edges.*}}`。运行期还有子 agent 自己的工具结果。

`context: none` 不等于零输入；拆成 N 个 `agent` 节点就付 N 次固定开销。

## 3. 不继承会话的代价

1. 输入有界，不随父会话膨胀。
2. 每次重建工作集，上游读过的内容不可见，可能重复读取。
3. 大头常在子 agent 内部的工具循环，`edgeMaxBytes` 管不到。

文件通道的设计见 [artifact-handoff-proposal.md](artifact-handoff-proposal.md)。

## 4. 重复与放大

- **join**：`all` 拼接 N 条入边，合计可达 N × `edgeMaxBytes`，整体进入一个 `agent` 时一次计费。
- **ask 重跑**：与普通多轮一样重发完整输入，前缀按缓存价计费；真正的差异是上一轮工具结果不进新会话、人类等待易跨缓存 TTL、按会话隔离缓存时完全不命中。缓存命中仍计费（`cacheReadTokens`，约为未命中价的 10%–50%），不是零。轮数上限 3，是 `run.ts` 常量。
- **重试**：`maxAttempts` 默认 2（最坏一次重跑）；`deterministic` / `auth` 永不重试，工具错误默认不重试。
- **记忆**：文件读一次并截断到 16000 字节，但每个请求 `memory` 的节点都会注入一次；策展每 Run 固定一次，`memoryEnabled` 是全局开关。
- **通知**：Run 完成时唤醒发起会话一个 turn，文本刻意极简以减少探索；Run 开始时只在发起会话仍为空白时放入一条会话占位，该回合在 `agent/pre-step` 即被拒绝，不产生模型请求。
- **截断**：超过 `maxBytes` 的边被截断，可能让下游重新探索。

## 5. 现有预算

| 设置 | 默认 | 约束 | 直接约束 token |
|---|---|---|---|
| `maxSteps` | 200 | 引擎步数 | 否，间接限激活次数 |
| `runTimeoutMs` | 3600000 | Run 墙钟 | 否 |
| `edgeMaxBytes` | 64000 | 单次边交接 | 是 |
| `memoryMaxBytes` | 16000 | 记忆文件与注入 | 是 |
| `maxAskRounds` | 3（常量） | ask 重跑次数 | 是 |
| `maxAttempts` | 2 | 节点重试 | 是 |
| `retryableToolErrors` | `[]` | 工具错误重试 | 是 |
| `wirePreviewBytes` | 2048 | 仅客户端预览 | 否 |
| `maxConcurrentNodes` / `maxConcurrentAgentTools` | 4 / 4 | 并发 | 否 |
| `MAX_FAN_OUT` | 32（常量） | 单节点出边 | 否 |

只有 `maxSteps` 与 `runTimeoutMs` 限制总量，单位是步数和时间，不是 token。

## 6. 缺口

1. **无 Run 级 token 熔断。** `node-end.usage` 记录四个桶并按节点累计全部激活，但只记录，不调度、不中止。
2. **子 agent 内部工具循环无上限**，边预算只覆盖交接。
3. **join 合计载荷无二级上限。**
4. **`node.timeoutMs` 与 `defaults.nodeTimeoutMs` 未被消费**，只有 `runTimeoutMs` 与 `scriptTimeoutMs` 生效。
5. **PTC 未接线**；usage 依赖宿主上报；缓存桶须按单价加权，命中不是免费。

## 7. 设计清单

- 能脚本化的不开 `agent` 节点；小结论走边，大内容走 artifact 路径。
- 边 `format` 用 `json` / `str`，只传必要字段。
- `context` 默认 `none`；确需上游输出时用少量 `lastMessages`。
- 减少小 agent 节点数量，合并相邻的"读取—判断"。
- 收窄子 agent 工具范围；`ask` 一次问全；`loop` 设迭代上限。
- 用 `runTimeoutMs` + `maxSteps` 限制总量；超支只能观察 usage 后 `/workflow stop`。

## 8. 源码

`config.ts`（Config 与默认值）、`agents/run.ts`（每次激活只发 role + task）、`run.ts`（ask 重跑、usage 汇总、边组装）、`retry.ts`、`script-exec.ts`、`join.ts`、`memory.ts`、`node-input.ts`、`events.ts`（四桶）、`index.ts`（`readNodeUsage`）、`projection.ts`（预览截断）。
