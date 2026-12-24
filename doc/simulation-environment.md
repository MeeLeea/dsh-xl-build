# 仿真环境要求、使用说明与派生目录

本文说明 Files / Sim 仿真工作台的三件事：**需要在本机安装什么**、**怎么设计和使用一次仿真**、**运行后在磁盘上产生哪些目录和文件**。配置字段的唯一真源是 `src/host/config.ts`，工程中心化的架构边界见 [sim-project-centric.md](sim-project-centric.md)，安装与命令总览见 [user-guide.md](user-guide.md) 的「仿真工程」一节。

## 1. 功能边界：完整仿真与单文件检查

仿真页提供两类操作，不要混用：

| 操作 | 实际执行 | 能否解析其他模块 |
| --- | --- | --- |
| **完整仿真**（Sim 页运行 / `/sim run`） | 把工程内**所有 included 源文件**一起编译，再运行可执行产物，依次产生 compile / simulate / report 三个阶段 | 能。多文件设计的模块引用在编译期一起解析 |
| **单文件语法检查**（Files 页检查 / `/sim check`） | Verilog 只对该文件执行 `iverilog -tnull`；C++ 只执行 `g++ -fsyntax-only` | 不能。它不链接同工程的其他模块，也不运行仿真 |

因此，单文件检查报 `Unknown module type` 时，Sim 页会提示「多文件设计请直接运行完整仿真；单文件语法检查无法解析其他模块。」这是**检查方式的固有限制**，不代表完整仿真不可用。SystemC 不支持单文件检查，只能运行完整仿真（`py/xl_sim/runner.py` 的 `check()`）。

仿真页的诊断区会同时展示所选任务的诊断与历史单文件检查的缓存诊断，判读时注意来源。

## 2. 环境要求

### 2.1 总表

插件只内置 Python 运行器 `py/xl_sim`（随包发布，只用 Python 标准库，**不需要 `pip install`，也没有 requirements.txt**）。Python 解释器和各编译/仿真工具链都必须单独安装在**运行 dsh Host 的那台机器**上；下表的命令名只是默认值，不是插件自带的程序。

| 依赖 | 用途 | 必需性 | 配置字段（默认值） |
| --- | --- | --- | --- |
| `simEnabled` | 仿真功能总开关，默认关闭 | 使用仿真前必须开启 | `simEnabled: false` |
| Python 3（建议 3.9+） | 执行 `python -m xl_sim run/check`，只用标准库 | 必需 | `simPython: 'python'`；为空时依次探测 `python`、`python3` |
| Icarus Verilog（`iverilog` + `vvp`） | Verilog/SystemVerilog 编译与运行 | Verilog 必需 | `simVerilogCommand: 'iverilog'` |
| C++ 编译器（`g++` 或 `clang++`；Windows 常用 MinGW） | C++ 编译与运行；SystemC 无 CMakeLists 时直接构建 | C++ / SystemC 必需 | `simCppCompiler: 'g++'` |
| SystemC 库 | 提供 `include/` 与 `lib/`（含 `libsystemc`） | SystemC 必需 | `simSystemcHome: ''`，也读取环境变量 `SYSTEMC_HOME` |
| CMake | 工程含 `CMakeLists.txt` 时配置与构建 SystemC | 该形态必需 | `simSystemcCommand: 'cmake'` |
| Ninja 或 MinGW Make | CMake 生成器：优先 Ninja，Windows 上次选 `mingw32-make`；都没有则用 CMake 默认生成器 | 视本机情况 | 自动探测，也可用 `settings.cmakeGenerator` 指定 |
| GTKWave | 在宿主机打开 VCD 波形 | 可选，只看波形时需要 | `simGtkWaveCommand: 'gtkwave'` |

### 2.2 命令解析规则

- 每个字段既可以填 PATH 上的命令名，也可以填**带参数的完整命令**或**可执行文件绝对路径**。找不到工具时报错形如 `未找到 iverilog (<命令>)：安装 Icarus Verilog，或设置 verilogCommand/simVerilogCommand`。
- `vvp` 先在 PATH 中查找；找不到时会回退到 `iverilog` 同目录下的 `vvp.exe`/`vvp`，所以把 `simVerilogCommand` 配成绝对路径通常连 `vvp` 也一并解决。
- 配置为绝对路径时，该工具所在目录会被加到子进程 `PATH` 最前面，避免误用 PATH 上另一套工具链的运行库（例如 MinGW/Icarus 的 DLL）。
- Windows 上 `simGtkWaveCommand` 配绝对路径时，还会补 `PATH`（其 `bin`）与 `XDG_DATA_DIRS`（其 `share`）。
- Python 端读取命令的键名兼容别名：`verilogCommand`/`simVerilogCommand`/`iverilog`、`vvpCommand`/`simVvpCommand`/`vvp`、`cppCompiler`/`simCppCompiler`/`cxx`、`systemcCommand`/`simSystemcCommand`/`cmake`。Host 写入 `settings.json` 时使用 `iverilog`、`cppCompiler`、`systemcCommand`、`systemcHome`。

### 2.3 最小可用组合

- **只跑 Verilog**：`simEnabled: true` + Python + Icarus Verilog；要波形再装 GTKWave。
- **只跑 C++**：`simEnabled: true` + Python + `g++`（或把 `simCppCompiler` 指向 `clang++`）。
- **跑 SystemC**：在上面基础上加 SystemC 库并设置 `simSystemcHome`；工程有 `CMakeLists.txt` 时再装 CMake（及可用的生成器）。

示例（写在 `cordis.yml` 的本插件 `config` 下）：

```yaml
simEnabled: true
simPython: python
simVerilogCommand: iverilog
simCppCompiler: g++
simGtkWaveCommand: gtkwave
# SystemC 才需要：
# simSystemcHome: D:\SystemC
# simSystemcCommand: cmake
# 工具不在 PATH 时可写绝对路径：
# simVerilogCommand: C:\iverilog\bin\iverilog.exe
# simGtkWaveCommand: C:\gtkwave\bin\gtkwave.exe
```

### 2.4 文件系统权限

仿真输出目录 `simDir` 必须位于 **Host 进程工作目录**之内，否则插件直接报错 `Config.simDir must stay inside the Host workspace`。沙箱会话里若无法创建任务目录，会提示 `use a workspace-write session and keep Config.simDir inside the workspace`。工程源码本身可以在其他目录，导入是只读扫描；只有新建文件、包含/排除和顶层设置会写工程清单。

## 3. 设计与使用说明

### 3.1 架构与生命周期

- Files / Sim 是**工程中心化**工作台：`SimulationService` 是 Host 单例，工程用 `projectId` 标识，任务和进程用 `jobId` 标识，不依赖聊天会话。切换或停止会话不会取消任务；Host 退出会统一清理未结束进程。
- Host 端负责工程清单、任务登记、状态持久化和进程取消；真正的编译/仿真由 Host 调用 `python -m xl_sim run --settings <jobDir>/settings.json --out <jobDir>` 完成，Python 端通过最后一个 JSON 状态行回报结果。
- 运行分三阶段：`compile`（编译）、`simulate`（运行）、`report`（汇总）。任务终态为 `passed` / `failed` / `error` / `aborted`；`simTimeoutMs`（默认 600000 ms）是总预算，超时按 `error` 记录。
- 重跑（`/sim rerun <jobId>`）沿用原任务的工程、工具与设置，但要求工程根目录未变；变了需重新导入。

### 3.2 导入工程

在 Files 或 Sim 页点「打开工程文件夹」，或执行 `/sim import <dir>`。导入只扫描，不改写源码：

| 类型 | 扩展名 |
| --- | --- |
| Verilog/SystemVerilog 源文件 | `.v`、`.sv` |
| Verilog 头文件 | `.vh`、`.svh` |
| C++ 源文件 | `.cpp`、`.cc`、`.cxx`、`.c++`、`.C` |
| C++ 头文件 | `.h`、`.hh`、`.hpp`、`.hxx` |
| SystemC 工程标记 | `CMakeLists.txt` |

扫描跳过 `.git`、`.dsh`、`node_modules`、`__pycache__`、`.pytest_cache`（Host 侧还跳过 `build`、`dist`），并跳过 `simDir` 自身，避免把仿真产物再次当作源码导入；单工程最多登记 2000 个文件。

### 3.3 选择顶层与参与文件

- **参与文件**：默认编译清单里所有 `included` 的源文件，可在 Files 页排除/恢复，或用 `/sim include|exclude <projectId> <files...>`。只有 `.v`/`.sv`（Verilog）或 C++ 源文件扩展名会进入编译命令；头文件所在目录自动加入 `-I` 搜索路径。
- **顶层**：可用 `/sim top <projectId> [module]` 显式设置。未设置时 Verilog 自动推断：优先 `tb_*`、`*_tb`、`tb`；否则取唯一没有被其他模块实例化的模块；无法唯一确定就不传 `-s`，由编译器自行选择。多 testbench 工程建议显式指定顶层。

### 3.4 运行完整仿真

Sim 页按 `verilog` / `cpp` / `systemc` 三个工具分别提供运行/取消按钮。点击运行会先打开「仿真任务」弹窗，确认后才创建任务；取消或按 Esc 不会启动仿真。弹窗可设置：

- **任务名**：可选，显示在任务列表和详情中，并随任务持久化；重新运行时沿用。留空则显示任务 ID。
- **仿真时间**：单位为 ms，支持小数，Host 按 `1 ms = 1,000,000 ns` 转为 `durationNs`；留空则不限制仿真时长。
- **顶层模块**：仅 Verilog 弹窗显示；留空时沿用自动推断规则。

弹窗同时显示当前工具和默认源文件数量；参与文件仍在 Files 页统一调整。命令行等价于 `/sim run <projectId> [verilog|cpp|systemc] [--name <任务名>] [--duration-ns <n>] [--top <module>]`。不指定工具时按工程内容选择：含 SystemC 条目用 `systemc`，否则含 C++ 条目用 `cpp`，否则 `verilog`。

**Verilog**（`py/xl_sim/verilog.py`）：

1. 编译：`iverilog -o <jobDir>/sim.vvp [-g2012] [-s <top>] [-I ...] <所有 included 源文件>`；清单里有 `.sv` 文件时自动加 `-g2012`。
2. 运行：`vvp <jobDir>/sim.vvp`，工作目录是 `jobDir`。
3. 设置 `durationNs` 时额外生成 `<jobDir>/xl_sim_driver.v`（到延时后 `$finish`）并作为第二顶层一起编译，同时向子进程注入环境变量 `XL_SIM_DURATION_NS`。它只限制仿真时长，**不产生波形**。
4. 要得到 VCD，testbench 必须自己调用 `$dumpfile`/`$dumpvars`（例如 `$dumpfile("wave.vcd");`）。未生成任何 VCD 时会给出 `vcd-missing` 警告。

**C++**（`py/xl_sim/cpp.py`）：`g++ [-I ...] <源文件> -o <jobDir>/sim.exe`（非 Windows 为 `sim`），然后运行该可执行文件。

**SystemC**（`py/xl_sim/systemc.py`）：

- 工程有 `CMakeLists.txt`：`cmake -S <工程> -B <jobDir>/build -DCMAKE_BUILD_TYPE=Release -DSYSTEMC_HOME=<home>`，再 `cmake --build <jobDir>/build --config Release`，随后在 `build/` 下发现可执行文件。找不到或候选不唯一时，在工程设置里指定 `cmakeTarget` 或 `executable`。
- 没有 `CMakeLists.txt`：直接用 `g++ -std=c++17 -I <home>/include ... -L <home>/lib -lsystemc` 构建并运行。
- 两条路径都要求 `simSystemcHome`/`SYSTEMC_HOME` 指向含 `include` 与 `lib` 的有效目录。

### 3.5 查看结果与波形

- Sim 页展示任务列表、阶段状态、诊断、摘要（tests/failed/console 等）和产物清单；日志可在页内预览，预览行数由 `simLogPreviewLines` 控制。
- 产物中出现 `.vcd` 时可点「波形」，或执行 `/sim wave <jobId> [path]`，在宿主机 GTKWave 中打开。不传路径时优先取任务产物里的波形文件，最后回退到约定的 `wave.vcd`；路径必须位于该任务目录内。
- 打开 GTKWave 是独立的后台动作，不改变任务状态。

### 3.6 命令速查

```text
/sim import <dir>
/sim run <projectId> [verilog|cpp|systemc] [--name <任务名>] [--duration-ns <n>] [--top <module>]
/sim rerun <jobId>
/sim cancel <jobId>                       # 支持不歧义的 jobId 前缀
/sim top <projectId> [module]
/sim include|exclude <projectId> <files...>
/sim newfile <projectId> <path>
/sim check <projectId> <path>
/sim wave <jobId> [path]
/sim prune                                # 立即按 simRecentJobs 清理已结束任务
```

### 3.7 其余配置项

| 字段 | 默认值 | 含义 |
| --- | --- | --- |
| `simDir` | `.dsh/xl-build/sim` | 仿真派生数据根目录，相对 Host 进程工作目录解析，且必须留在其中 |
| `simTimeoutMs` | `600000` | 单次运行/检查的墙钟预算 |
| `simRecentJobs` | `5` | 自动保留的最近已结束任务数，超出即删除整个任务目录 |
| `simMaxProjects` | `20` | 状态快照中保留的工程数上限 |
| `simMaxChecks` | `200` | 缓存的单文件检查结果上限 |
| `simDiagnosticsMax` | `100` | 诊断条数上限，超出标记为截断 |
| `simLogPreviewLines` | `500`（1–5000） | 页内日志预览行数 |

## 4. 派生目录与文件

所有仿真派生数据都写在 **`<Host 进程工作目录>/<simDir>`**，默认即 `<Host 进程工作目录>/.dsh/xl-build/sim/`，**不会写进你的 RTL/C++ 工程目录**（新建源码文件除外）。整体结构：

```text
.dsh/xl-build/sim/
├── projects/
│   └── <projectId>.json        # 工程清单：根目录、文件条目、included、顶层等设置
├── checks/
│   └── <24位哈希>/
│       └── logs/check.log      # 单文件语法检查日志（哈希=sha256(projectId+'\0'+文件路径) 前24位）
├── job-<id>/                   # 每次完整仿真一个独立任务目录
│   ├── settings.json           # Host 生成的运行参数（tool/project/top/files/工具命令等）
│   ├── job.json                # 任务元数据与状态：jobId、可选 name、projectId、tool、settings、startedAt、status、endedAt
│   ├── run_plan.json           # Python 端解析后的实际命令计划，排障时先看它
│   ├── run_state.json          # queued/compiling/simulating 等进度、pid、updatedAt
│   ├── result.json             # 任务终态：status、phases、diagnostics、summary、artifacts
│   ├── summary.json            # tests/failed/console 等摘要
│   ├── cancel.requested        # 取消标记（仅取消流程中出现）
│   ├── logs/
│   │   ├── compile.log         # 编译输出（SystemC 的 configure 与 build 追加在同一文件）
│   │   ├── simulate.log        # 仿真运行输出
│   │   └── report.log          # 汇总报告
│   ├── sim.vvp                 # Verilog 编译产物
│   ├── xl_sim_driver.v         # 仅设置 durationNs 时生成的限时顶层
│   ├── sim.exe / sim           # C++、SystemC 直接构建的可执行文件
│   ├── build/                  # SystemC CMake 工程的构建目录与可执行文件
│   ├── wave.vcd                # testbench $dumpfile 写出的波形（名字由 testbench 决定）
│   └── wavefile/               # 若存在，其中的文件也作为波形/产物交付
├── snapshot.json               # 全局状态快照（工程、任务、设置的投影）
├── checks.json                 # 单文件检查结果缓存，重启后仍可显示历史诊断
└── migrations.json             # 旧会话目录迁移记录
```

补充规则：

- **保留与清理**：每次任务结束自动按 `simRecentJobs`（默认 5）清理较旧的已结束任务，运行中的任务不会被清理；`/sim prune` 可手动触发。被清理的是整个 `job-<id>/` 目录，其中的日志、可执行文件和波形一并删除，需要长期保存的波形请提前复制出去。
- **恢复语义**：`snapshot.json` 损坏或缺失时，会根据 `projects/`、`job-*/job.json`、`job-*/result.json` 重建索引；上次 Host 退出时仍为 `running` 的任务会被标记为 `aborted`。
- **路径约束**：上报的产物必须经 realpath 校验后仍位于本任务目录内，否则被忽略；读取源码则必须属于工程清单。
- **旧数据**：含 `sessionId` 的旧任务只做读取/迁移兼容，不再形成会话绑定；从旧会话目录迁移来的工程与任务索引记录在同名全局目录中。

## 5. 排障索引

| 现象 | 优先检查 |
| --- | --- |
| `simulation is disabled` | `simEnabled` 是否开启 |
| `no usable Python interpreter found` | 安装 Python，或把 `simPython` 指向解释器绝对路径 |
| `未找到 iverilog / vvp / cpp / cmake` | 工具是否安装并在 PATH；或用对应 `sim*` 字段配置绝对路径 |
| `Unknown module type` | 是否误用了单文件检查；改用完整仿真，并确认相关文件为 included |
| 编译成功但没有 VCD | testbench 是否调用 `$dumpfile`/`$dumpvars`；是否需要显式设置顶层 |
| `cannot create simulation job directory` | `simDir` 是否在 Host 工作目录内、会话是否有写权限 |
| `未找到有效 SYSTEMC_HOME` | `simSystemcHome` 是否指向含 `include`/`lib` 的目录 |
| CMake 后找不到可执行文件 | 在工程设置中指定 `cmakeTarget` 或 `executable` |
| 仿真超时 | 缩短 `durationNs` 或增大 `simTimeoutMs` |

实现位置速查：Host 侧 `src/host/sim/service.ts`（工程与任务生命周期）、`runner.ts`（任务目录与终态）、`check.ts`（单文件检查）、`project.ts`（清单与扫描）、`store.ts`（快照持久化）、`wave.ts`（GTKWave）、`src/host/config.ts`（配置默认值）；Python 侧 `py/xl_sim/runner.py`（三阶段编排）、`verilog.py` / `cpp.py` / `systemc.py`（三种后端）、`discovery.py`（文件发现与顶层推断）、`common.py`（命令解析）。
