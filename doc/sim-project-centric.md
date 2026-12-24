# Files / Sim 工程中心化改造

## 目标

Files 与 Sim 不再依赖聊天会话。用户直接选择文件夹，工程、源码、任务、日志与产物均由 `projectId` / `jobId` 管理。Runs、Catalog、Conversation 等既有会话功能保持不变。

## 架构

- 新增 `xlBuildSimulation` Typert Remote，由 Host 单例 `SimulationService` 提供。Host/Client 各自声明同形 TypeScript 接口（沿用现有 wire contract 镜像方式），不跨 face import 源码。
- Client 不再从 Session projection 读取当前仿真状态，也不再向 Session 发送 `/sim`。
- Remote 接口：
  - `snapshot(signal): Promise<XlBuildSimView>`：返回全局 projects/jobs/checks。
  - `execute(input, signal): Promise<{ ok: boolean; text: string }>`：复用 `/sim` 命令解析，执行 import/run/rerun/cancel/top/include/exclude/newfile/check/wave/prune。
  - `readSource(projectId, path, { offset, limit }, signal): Promise<string>`：按工程 manifest 读取源码，Host 校验路径必须属于工程并限制读取大小。
- Client 复用 `ctx.remote.directoryPicker` 选择目录；选中后执行 `import <目录>`。
- 工程数据存于 Host 全局 `simDir`。项目 manifest、job 目录沿用现有格式；新增全局 check 状态持久化，不能依赖 Session event 才能显示。
- 新 job 不写 Session owner；读取旧 job.json 时允许旧 `sessionId` 字段，但不能用它过滤全局任务。
- 进程由全局 SimulationService 按 jobId 管理；取消、超时、prune、Host dispose 保留。会话停止或切换不得取消工程任务。
- `/sim` 可作为兼容命令保留，但不再要求 initiating agent/session；Remote 与命令共用同一全局服务。
- 旧 Session record/projection schema 保留用于读取历史与迁移；不得再把它们当作 Files/Sim 的运行时数据源。允许一次性从旧 Session cwd/simDir 迁移项目与任务索引，但迁移后没有 Session 生命周期绑定。

## UI

- Files 与 Sim 删除 SessionBinding、owner effect、sessionId props 和“未绑定会话”提示。
- 两页共享 Remote snapshot 与明确选择的 `projectId`，无工程时显示“打开工程文件夹”。
- 文件内容通过 `readSource(projectId, manifestPath)` 获取，不使用 `workspaceFiles(sessionId)`。
- 工程状态刷新：mount 后立即 snapshot；命令完成后立即刷新；运行中低频轮询，终态停止轮询；切换聊天会话不刷新或清空工程。
- 保留既有 Runs / Files / Sim / Catalog 标签顺序与既有样式，不重写页面视觉结构。

## 验收

1. 不创建/选择会话也能打开任意文件夹、查看源码、设置顶层并运行。
2. 切换或停止聊天会话不影响工程选择和运行中的任务。
3. 两个不同工程可含同名文件；任务、日志、诊断按 projectId/jobId 隔离。
4. 旧带 sessionId 的 job.json 可在全局任务列表显示、查看日志与重跑；旧工程可迁移。
5. 源码读取拒绝工程外路径与不在 manifest 的文件；运行/检查仍保留命令行参数与路径安全约束。
6. 前端测试不 mock `XlBuildSimulation` Remote；通过 Browser GUI 做真实目录导入、Verilog 运行与 GTKWave 验证。
7. 全量 build、Python 测试、文档与使用说明同步更新。
