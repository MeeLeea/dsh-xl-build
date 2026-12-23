# dsh-xl-build 过度设计与死代码审查

- 审查日期：2026-12-15（HEAD `aa81486`）；2026-12-18 复核（HEAD `5a1159a`），复核确认已修复的条目已从本文删除
- 审查对象：`scratch-plugin/dsh-xl-build/`（独立 git 仓库）
- 审查范围：`src/` 全量导入图、零引用导出、测试可达性
- 证据标注：✅ 直接读代码确认；◐ 来自并行审查、尚未逐行复核

## 0. 先看对 diff

`scratch-plugin/` 在根仓库 `D:\work\deepseek-harness` 中是未跟踪目录，因此根仓库 `git diff` 为空。插件目录自身是独立 git 仓库：

```sh
git -C scratch-plugin/dsh-xl-build log -1
# 5a1159a fix:dsh api clean
git -C scratch-plugin/dsh-xl-build status --short
# 19 modified
```

审计时（`aa81486`）的未提交改动对应「wsside 右栏会话 + panel 内嵌会话列」特性，现已提交入库；A 组的重复实现随之成为已提交代码，当前工作区改动是其后续跟进。

## 1. 结论摘要

不存在孤儿模块：`src/` 下除 `css-modules.d.ts` 外所有文件都能从入口到达。真正的问题分三类：

| 分类 | 性质 | 数量 | 代表 |
| --- | --- | --- | --- |
| A 已入库的重复实现 | 复制粘贴、类型三份 | 5 组 | 会话 slot 面板两处逐行同构 |
| B 已提交代码的死代码 | schema 字段无消费、只测试可达 | 7 组 | `domain.ts` 6 个死字段 |
| C 残留与文档漂移 | 无引用文件、锁文件并存、悬空引用 | 5 项 | `doc/delegation-paths.md` 悬空引用 |

其中 **B1 是功能性问题而非整洁性问题**，已按「接线」方案修复（见 §3 B1）：`tool` 节点经宿主工具执行器执行，受 `allowedTools` 白名单与启动前预检约束。

## 2. A 组：重复实现（已入库，优先合并）

| # | 问题 | 证据 | 建议 |
| --- | --- | --- | --- |
| A1 | 会话 slot 面板整段复制 | `src/client/panel/ConversationColumn.tsx:34` 直接 `import { FixedChatConversationView } from '../wsside/chat/ChatTab.tsx'`；两处 slot 面板的 `active`/`shellPhase`/`settling`/`hero`/`phase` 逐行一致 | 抽一个 `SessionContentSlot`，两处共用；panel 不应 import wsside |
| A2 | 三套 workspace face 类型 | `src/client/mount.ts:55` 的 `XlBuildWorkspacesFace`、`ConversationColumn.tsx:101` 的 `XlBuildColumnWorkspacesFace`、`src/client/wsside/workspaces.ts:31` 的 `WsSideWorkspacesFace` 字段重叠 | 合成一份类型 + 一个 hook |
| A3 | 两个拖拽手柄近乎同构 | `src/client/panel/ResizeHandle.tsx` 与 `src/client/panel/ColumnResizeHandle.tsx` 各约 100 行，clamp/`KEY_STEP`/`PAGE_STEP` 全重复 | 单组件加 `orientation: 'x' \| 'y'` |
| A5 | `messageOf` 三份实现 | `ConversationColumn.tsx:137`、`src/client/wsside/chat/PickerTab.tsx:113`、`RunDeleteControl.tsx:55` 内联 | 提取到公共模块 |
| A6 | `artifactCountOf` 两份 | `src/client/panel/ArtifactsPage.tsx:20`、`src/client/panel/RunsPage.tsx:104` | 同上 |

A 组证据全部 ✅，已随 `5a1159a` 入库；重复仍在，建议尽早合并。原 A4（双入口打开同一会话）已随「side chat finish」提交消除，从本文删除。

## 3. B 组：已提交代码中的死代码

### B1 `tool` 节点已接通（原：生产装配下不可用）✅

- 原问题：`run.ts` 在 `services.runTool` 未提供时抛 `tool nodes need a tool executor...`，而 `index.ts` 构造 run services 时从未注入 `runTool`；`ToolExecutor` 接口、`WorkflowRunServices.runTool?` 与 `args` 模板渲染因此连带失效。
- 现行实现：`src/host/index.ts` 注入 `runTool`，经 `ctx.tools.execute({ name, arguments, agent: initiator, signal })` 调宿主工具；`ToolExecutor`（`contracts.ts:41`）、`WorkflowRunServices.runTool?`（`contracts.ts:144`）与 `tool` 节点 `args` 模板渲染（`run.ts:1033-1035`）均已生效。
- 访问控制：部署级 `config.allowedTools`（默认 `[]`，全禁）；文档级 `tools` 只能收窄不能放宽，由校验规则 V18 保证；`args` 放宽为 JSON 值（字符串=模板，其它值原样透传，嵌套字符串不渲染）；`src/host/workflow/tool-readiness.ts` 在 `startRun` / `retryRun` 启动前预检 allowlist、发起会话作用域与 PTC-only 折叠，不满足即拒绝启动。
- 残余限制：需要用户确认（ask gate）的工具在 Run 的独立 turn 中会 fail-closed 且无法预检，文档应只列不触发提问的工具；单工具超时依赖工具自身超时策略与 Run 级 `runTimeoutMs`，无节点级模板超时。
- 结论：B1 已关闭；`tool` 节点成为受白名单约束的可用节点类型。

### B2 schema 字段引擎从不消费 ✅

| 字段 | 位置 | 谁读 |
| --- | --- | --- |
| `edge.label` | `src/host/workflow/domain.ts:43` | 无人（mermaid 用 `edge.condition`） |
| `edge.select` | `src/host/workflow/domain.ts:45` | 无人 |
| `node.timeoutMs` | `src/host/workflow/domain.ts:89` | 无人（超时只走 `runTimeoutMs` / `scriptTimeoutMs`） |
| script `args` | `src/host/workflow/domain.ts:143` | 无人（tool 的 `args` 在 `domain.ts:171`，有消费） |
| `join.failFast` | `src/host/workflow/domain.ts:187` | 无人（合并按 `node.onFail`） |
| `defaults.nodeTimeoutMs` | `src/host/workflow/domain.ts:267` | 无人 |

`workflow/README.md:44-45`、`:317-327` 自己承认 `node.timeoutMs` / `defaults.nodeTimeoutMs`「引擎未接线」。这 6 个字段各自带着 schema、校验与文档，维护成本全额支付，行为为零。

### B3 死方法与重复实现

- ✅ `src/host/workflow/artifact-store.ts:450` 的 `readNodeOutput` 只被测试调用，接口在 `contracts.ts:137`；而 `src/host/workflow/retry-loader.ts:73` 又自己实现了一份 `readNodeOutputFile`。
- ✅ `src/host/workflow/memory.ts:120-121` 的 `INVARIANT_BEGIN` / `INVARIANT_END` 导出零引用：`INVARIANT_SPAN` 正则与 `agents/memory-curator.yml` 提示词都直接用字面量，测试也是手写字面量。

### B4 算了但没人读

- ✅ mention 事件：`events.ts:422-423` 定义事件键、`index.ts:852-853` 写入，但 projection 无对应 case、client 不读取——生产路径无消费者，只有测试读。
- ✅ `MentionUnresolvedReasonSchema` 的 `'stale-definition'`（`events.ts:51`）没有任何生产者。
- ✅ `src/host/workflow/loaders.ts:34` 的 `SCHEMA_MIGRATIONS` 是空对象，迁移循环不可达，两个 throw 分支永远不会执行。

原 RetryRefusal 接线与工具错误码白名单下沉（`classifyToolFailure`）两项已确认完成，从本文删除。

### B5 只测试可达的配置与参数

生产路径永不传入、仅测试构造的参数 ✅：

- `progressIntervalMs` / `maxAskRounds`（`contracts.ts:318,322`，`index.ts` 不设置）
- `PythonLoadOptions`（`loaders.ts:187`）
- `runtime?` 相关的 4 处死分支（loaders 与 commands）
- `ActivationGate.activeCount()`、`PresetReconciler.flush()`

原 mermaid `view` 参数与 `WorkflowCommandOptions.cwd` 两项已确认有消费方/删除，从本文删除。

### B6 客户端 wire / locale / CSS 死件 ✅

`src/client/wire.ts` 中在 `src/client` 内零读取方的字段：

| 字段 | 行 |
| --- | --- |
| `workflowHash` | 110 |
| `selfNodeId` | 111 |
| `artifact.nodeId` | 23 |
| `error.attempt` | 34 |
| `workflow.description` | 134 |

- 零引用导出：`XlBuildAskOptionView`、`XlBuildAskQuestionView`、`XlBuildAskWaitingView`、`XlBuildEdgeView`（均只在 `wire.ts` 定义）。
- locale 死键 8 个 × 2 语言：`cardStatus.running/completed/failed/skipped/cancelled`、`runSummaryHeading`、`artifactsByNode`、`picker.retry`（`status.ts` 只用到 `cardStatus.interrupted`）。
- `src/client/run-card/run-card.module.css:24` 的 `.runLeading` 零引用。
- `src/client/status.ts` 的 `RUN_STATUS_KEYS` 与 `NODE_STATUS_KEYS` 内容完全相同，一个 map 即可。

### B7 重复抽象

- ✅ 两个模型委派工具并存：`index.ts:814` 注册 `xl_subagent`，同一装配处注册 `xl_agent_run`。
- ✅ `EdgeFormatSchema` 定义两份且成员已漂移：`events.ts:32`（`json/md/text`）与 `domain.ts:34`（`str/text/md/json`）。
- ✅ `validate.ts:39-83` 与 `validate-graph.ts:165-171` 各自建一份边索引。
- ✅ `graph.ts:19` 的 `upstreamIds` 是单调用包装（唯一调用点 `run.ts:590`）。

### B8 未使用导出（自建脚本扫描） ✅

`src/host/workflow` 中除测试外零引用的导出：

- `wire.ts`：`XlBuildAskOptionView`、`XlBuildAskQuestionView`、`XlBuildAskWaitingView`
- `events.ts`：`CatalogWorkflowNode`、`CatalogWorkflowEdge`、`AskOption`、`AskQuestion`、`AskAnswer`
- `projection.ts`：`RunStatus`、`XlBuildEdgeState`、`XlBuildCatalog`
- `domain.ts`：`EdgeKind`、`AskOptionSpec`、`AskQuestionSpec`、`WorkflowNodeKind`
- `memory.ts`：`INVARIANT_BEGIN`、`INVARIANT_END`

## 4. C 组：残留文件与文档漂移

| # | 问题 | 证据 | 证据强度 |
| --- | --- | --- | --- |
| C3 | 已提交但无人调用 | `tools/build-scratch.mjs`，`package.json` scripts 未引用，是 `build.mjs` 的硬编码副本 | ✅ |
| C4 | 三套包管理器文件并存 | `package-lock.json` + `pnpm-lock.yaml`（有未提交改动）+ `pnpm-workspace.yaml`（koffi），而 README 使用 npm | ✅ |
| C6 | 配置表漏项 | `pauseWhileAsking`（`config.ts:124`，默认 `true`）未进 README / user-guide 配置表（`doc/项目.md:305` 已补） | ✅ |
| C7 | 悬空引用 | `doc/plan.md:215`、`doc/request-template.md:3`、`doc/user-guide.md:32` 引用不存在的 `doc/delegation-paths.md`；`doc/项目.md:247` 引用不存在的 `doc/cmodel-agents.md` | ✅ |
| C8 | 统计数字过期 | `doc/项目.md:57` 称 59 个测试文件；实际 58 个 spec 文件（53 vitest + 5 e2e，其中 3 个 e2e 按 `DEEPSEEK_API_KEY` 自跳过） | ✅ |

原 C1（`tmp-panel-bundle.css`）、C2（`acl-recovery/`）、C5（`runTimeoutMs` 默认值写错）三项已确认消除，从本文删除。`doc/项目.md` 已转为 UTF-8，原编码混用问题不再存在。

## 5. 待复核项（来自并行审查，标 ✅ 者已逐行确认）

- `workflow/xl-build-pipeline.yml` 与同名 `.json` 同 id 重复（✅ 复核确认两文件都在）；加载顺序上 `.json` 实际胜出，`.yml` 只剩 marker 作用。
- `workflow/mirror-gui-probe.json` 未文档化，是第 4 个 builtin（✅ 复核确认文件存在、文档无提及）。
- 无未引用 fixture（备份脚本结论）。

原 `rtl/fifo.v` 残留已确认删除，从本文移除。

## 6. 建议清理顺序

1. **B1 已修复**：`tool` 节点已接线（`allowedTools` 白名单 + 启动前预检 + V18 校验），无需删除。
2. **删 B2 的 6 个字段**：schema、校验、文档同批删除，一次减少约 100 行维护面。
3. **合并 A 组重复组件**：已入库，重复仍在，越早合并越便宜。
4. **逐条清 B3–B6**：有测试兜底，删完跑一次测试即可。
5. **C 组文档与残留**合并为一个小 PR。

单次改动建议只覆盖一个包，避免把行为变更与整洁性变更混在一个提交里。

## 附录 A：验证命令

```sh
# diff 与仓库边界
git -C scratch-plugin/dsh-xl-build log -1 --oneline
git -C scratch-plugin/dsh-xl-build status --short

# B1：runTool 是否接线
rg -n "runTool" scratch-plugin/dsh-xl-build/src scratch-plugin/dsh-xl-build/test

# B2：死字段引用计数
rg -n "node\.timeoutMs|edge\.label|edge\.select|failFast|nodeTimeoutMs" \
  scratch-plugin/dsh-xl-build/src/host/workflow

# B4：retry reason 是否被读取
rg -n "decision\.reason|RetryRefusal" scratch-plugin/dsh-xl-build/src

# B8：零引用导出（可重跑）
node C:/Users/123/AppData/Local/Temp/opencode/xlbuild-audit/analyze.mjs
```

## 附录 B：当前测试状态

- 58 个 spec 文件：53 vitest + 5 e2e。
- 3 个 e2e（m1/m2/m5）按 `DEEPSEEK_API_KEY` 自跳过；`retry.e2e.spec.ts`、`run-mirror.e2e.spec.ts` 不依赖 key。
- 全绿，因此上述死代码不产生失败信号——只能靠静态审查发现。
