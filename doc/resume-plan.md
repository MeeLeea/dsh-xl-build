# /workflow retry — 断点重试实现计划

> 目标：网络故障/超时/宿主重启导致 run 落账 failed 或 cancelled 之后，
> `/workflow retry <runId>`（或卡片「重试」按钮）让它继续跑：已完成的节点不重跑（复用落盘输出与产物），
> 已回答的 ask 轮自动回放（不重新提问），未完成节点重新执行，超时预算重新起算。

## 命名约定（对外一律「重试」）

- 用户可见面：按钮「重试」、命令 `/workflow retry`、journal 事件 `run-retried`、文案全部用"重试"。
- 引擎内部种子字段用 `resume`（状态灌种），与节点级自动重试（retry.ts 的 attempt 重试）区分——两者是不同层的概念：
  节点级重试是引擎自动的（transient 错误，maxAttempts 内）；run 级「重试」是用户手动的断点继续。
- 重试 ≠ 全新重跑：`/workflow run` 是全新 run（重新问 ask、从第 0 个节点开始）；
  「重试」复用已完成节点与已答问题，从断点继续——"断点"是系统内部优化，用户感知就是"失败→点重试→跑完"。

## 0. 现状关键事实（源码已核实）

| 事实 | 位置 |
| --- | --- |
| 引擎状态全内存（statuses/outputs/edgePayloads/inbound/active），进程死即丢 | run.ts:123-127 |
| node-end 只存 \`outputDigest\`（FNV-1a），输出正文不落盘 | journal.ts:160, events.ts:275-286 |
| runId 可由调用方预指定（`options.runId ?? randomUUID()`） | contracts.ts:192, run.ts:141 |
| journal.jsonl 由 artifact-store 追加写；run 目录 init 幂等（mkdir recursive + 覆盖 workflow.json） | artifact-store.ts:47-55 |
| run-start 记录带 inputs / sessionId / initiatorSessionId / workflowHash | journal.ts:48-78 |
| ask-settled 记录带完整 answers（含 selected/custom） | journal.ts:215-238, events.ts:341-349 |
| 恢复扫描把"出现过 run-end"当作已结算 → 重试后二次崩溃会漏判 | recovery.ts:110-123 |
| 命令层现有 cases: run / answer / export / stop；runtime 接口在 contracts.ts | commands/workflow.ts:344-453, contracts.ts:216+ |
| run-root 会话每次 run 新建（dormant），liveRuns 以 runId 索引 | host/index.ts:126, 208 |
| 节点级 maxAttempts 不生效（引擎写死传 undefined） | run.ts:437 |
| 卡片交互按钮已有成熟模式（ask 提交按钮 → 命令通道纯 admission） | run-card/XlBuildRunCard.tsx:197-202, ask-submit.ts |
| 测试：vitest，`test/*.spec.ts` + `test/e2e/*.e2e.spec.ts` | package.json scripts |

## 1. 语义定义

```
/workflow retry <runId | 唯一前缀>
```

- **可重试**：journal 落账为 failed / cancelled 的 run（含宿主重启被 recovery 结算的孤儿）。
- **拒绝**：正在运行（live）；outcome=completed；当前 workflow 文档 hash 与 run-start.workflowHash 不匹配（yml 改过）；journal 不可读。
- **复用**：最后一个 run-start 段内 node-end=completed 的节点 —— 输出从 `runs/<runId>/outputs/<nodeId>.json` 恢复（digest 校验），artifacts 引用从 journal 恢复；`ask-settled(outcome=answered)` 的答案按 `(nodeId, round)` 回放。
- **重跑**：其余节点；attempt 计数、maxSteps、runTimeoutMs 全部重新起算。
- 旧 run（实现之前落账的）没有 outputs 文件：对应节点**降级为重执行**，但 ask 回放仍然有效 —— 对 4b19e6af 这种案例，designer 重跑而 7 问不重问。

## 2. 阶段划分

### 阶段 1 — 引擎：输出落盘 + 状态种子（纯内核，外部行为不变）

1. **新事件** `plugin:xl-build/run-retried`（events.ts 增 schema + XL_EVENTS + PluginRecordMap 声明）：
   ```ts
   { version: 1, runId, workflowId, workflowHash,
     sessionId?, initiatorSessionId?,      // 新 run-root / 原发起会话
     reusedNodeIds: string[], retriedAt: number }
   ```
2. **artifact-store** 增两个方法：`saveNodeOutput(nodeId, output)` 写 `outputs/<nodeId>.json`；`readNodeOutput(nodeId)` 读取。persistRuns=false 时为 no-op（与现有约定一致）。
3. **run.ts** `executeNode` 成功路径（447-465 行）在 node-end 落账后调 `saveNodeOutput`。
4. **WorkflowRunOptions** 增：
   ```ts
   resume?: {
     completed: ReadonlyMap<nodeId, { output: unknown, artifacts: ArtifactRef[] }>
     askAnswers: ReadonlyMap<\`${nodeId}:\${round}\`, readonly AgentAskAnswer[]>
   }
   ```
   `start()` 行为分支：有 resume 种子 → 跳过 run-start 记录、写 run-retried；把 completed 灌入 statuses/outputs/artifacts；对每个复用节点**重放 transferOut**（重记 edge-transfer，使新 run-root 的折叠完整；journal 追加属正常 append）；scheduler（ready.ts/step.ts）依据已 completed 的 statuses 自然跳过它们。
5. **ask 回放**：包一层 askUser —— 先查 `(nodeId, round)`，命中直接返回已存答案，不写新 ask-waiting/ask-settled（journal 已有原始记录）；未命中走正常提问通道（`/workflow answer`、GUI 卡片、聊天回复照旧可用）。
6. **完整性校验**：恢复时 `digestOf(JSON.stringify(output))` 必须 === node-end.outputDigest；不匹配 → 该节点降级重执行 + warn 日志。
7. 顺手修复 run.ts:437：`attemptCap(node.maxAttempts, document.defaults.maxAttempts)`（让节点级 maxAttempts 生效，属于既有 bug）。

### 阶段 2 — 宿主 runtime + 命令面

1. **新模块** `src/host/workflow/retry-loader.ts`：读 `runs/<runId>/journal.jsonl` + `outputs/` → `RetryPlan`。行解析复用 recovery.ts 的容错模式（torn 尾行跳过）；只取**最后一个 run-start 之后**的记录段；workflowHash、inputs（XlJson → 字符串化，供 input 节点复用）、completed 节点、askAnswers 全部从该段抽取。
2. **runtime 接口**（contracts.ts `WorkflowRunRuntime` 增方法；host/index.ts 实现）：
   ```ts
   retryRun(input: { runId: string }, initiator: Agent): Promise<{ runId: string }>
   ```
   - runId 前缀解析（对齐 stop/answer：liveRuns + runs 目录候选）。
   - 前置校验：live → 报错；outcome=completed → 报错；hash 不匹配 → 报错并提示重跑。
   - 把 host/index.ts:173-330 的 run-root 创建 + services 装配抽成共享函数，`startRun` 与 `retryRun` 共用；retry 传入 `runId`（同 id 复用 run 目录）+ resume 种子；liveRuns 以同 runId 重新登记；完成通知 / 归档 / memory curator 走现有路径不动。
3. **命令层** commands/workflow.ts：parser 增 `retry <runId>` 子命令（对齐 stop 的 token 形态）；case 'retry' + help 文案；`list` 对每个 run 附 retryable 标注（读 journal 尾部 outcome + outputs/ 是否存在）。

### 阶段 3 — 恢复扫描修正 + GUI 重试按钮

1. **recovery.ts** digestJournal 改为位置感知：结算条件从"出现过 run-end"改为"**最后一个 run-start（或 run-retried）之后**没有 run-end"；settlement 只取消该段的 open nodes。不做此修正，重试后宿主再次重启会留下永久 running 幽灵。
2. **projection.ts** xlBuild 折叠：收到 run-retried → 该 run 从 settled 态回到 running，标注 reusedNodeIds（卡片显示"已重试，复用 N 个节点"）。
3. **client 重试按钮**（用户不需要手输命令，点卡片即可重试）：
   - `run-card/definition.ts` 折叠：run 状态为 failed/cancelled 且未在等待中时置 `retryable: true`（run-retried 记录到达后清除并回到 running 态）；
   - `run-card/XlBuildRunCard.tsx` 在卡片状态行渲染「重试」按钮，样式/禁用/提交 phase 生命周期对齐现有 ask 提交按钮（XlBuildRunCard.tsx:197-202）；
   - 提交通道完全复用 ask-submit.ts 已验证的模式：mount 注册 submitter 闭包 → 会话命令通道**纯 admission**（不产生 LLM 轮）→ 发送 `/workflow retry <runId>`；传输失败时卡片降级为可复制的命令提示（与 ask 卡片同款兜底，ask-submit.ts:22-24）；
   - `locales.ts` 补「重试」文案（中英）。

### 阶段 4 — 测试 + 文档

- `journal.spec.ts` / `artifact-store.spec.ts`：saveNodeOutput/readNodeOutput、digest 一致性。
- `workflow-run.spec.ts`（引擎级，fake parent）：注入 transient 失败耗尽 → failed → retry → 断言：completed 节点**无新 node-start**；ask 回放命中不写新 ask 记录；run-retried 记录正确；超时/步数预算重置；hash 不匹配拒绝；缺 outputs 文件降级重执行。
- 新 `retry-loader.spec.ts`：段解析、torn line、completed 拒绝、ask 答案抽取。
- `recovery.spec.ts`：run-end 早于最后 run-start（run-retried 段）的场景正确结算。
- `command-parse.spec.ts`：retry 解析、前缀歧义/缺失报错。
- e2e：沿 run-mirror.e2e.spec.ts 结构加重试冒烟（start → 失败 → retry → 完成 → 镜像折叠正确）。
- 文档：workflow/README.md 命令表补 retry；events 清单（plan.md §5.5）补 run-retried。

## 3. v1 已知限制（明说，不做过度承诺）

- loop 中途崩溃：整个 loop 节点从第 0 轮重跑（loop 已完整结束的可复用）——逐轮 scope 恢复留给 v2。
- subworkflow 节点按原子处理：completed 复用，否则整体重跑。
- workflow yml 修改过（hash 变）→ 拒绝重试，需重新 run。
- inputs 复用 journal 记录值；v1 不支持 retry 时 `--input` 覆盖。
- 已 abort（非 answered）的 ask 轮会重新问。
- persistRuns=false → 无 journal，本来就无恢复语义。
- 旧 run（本功能上线前）无 outputs 文件 → completed 节点降级重执行，ask 回放仍有效。

## 4. 工作量与交付节奏

| 阶段 | 估时 |
| --- | --- |
| 1 引擎内核 | ~1 天 |
| 2 runtime + 命令 | 0.5–1 天 |
| 3 recovery 修正 + GUI 按钮 | ~0.5 天 |
| 4 测试 + 文档 | ~0.5 天 |

合计 2.5–3 个专注工作日。可拆两批交付：阶段 1+2（命令可用、CLI 可重试）先上，阶段 3+4 跟上。

## 5. 验收（对着你的真实故障场景）

1. `cmodel-chip-pipeline` + 临时调小 runTimeoutMs 制造"超时取消" → 点卡片「重试」（或 `/workflow retry`）→ designer 重跑但 7 问自动回放（不重新弹问）→ 后续节点继续 → 产出工程目录与 doc/ 报告。
2. 模拟网络故障（子代理激活 transient 失败、重试耗尽 → failed）→ 重试不丢已完成节点（journal 无重复 node-start）。
3. 重试过程中再 kill 宿主 → 重启后 recovery 把该 run 正确结算为 cancelled（无 running 幽灵）→ 再次重试仍可用。
