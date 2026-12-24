"""SystemC CMake build with a direct-compiler fallback for small projects."""

from __future__ import annotations

import os
import shutil
from pathlib import Path
from typing import Any, Dict, List, Tuple

from .common import SimError, capped_text, resolve_tool
from .context import RunContext, systemc_home
from .process import ProcessResult, run_command


def _home(ctx: RunContext) -> Path:
    home = systemc_home(ctx.settings)
    if home is None or not home.is_dir():
        raise SimError("未找到有效 SYSTEMC_HOME；请指向含 include 与 lib 的 SystemC 安装目录")
    return home


def _cmake(ctx: RunContext) -> str:
    return resolve_tool(ctx.command("systemcCommand", "cmake"), "cmake")


def _configure_command(ctx: RunContext, home: Path) -> List[str]:
    command = [
        ctx.command("systemcCommand", "cmake"),
        "-S",
        str(ctx.project),
        "-B",
        str(ctx.out / "build"),
        "-DCMAKE_BUILD_TYPE=Release",
        "-DSYSTEMC_HOME=" + str(home),
    ]
    generator = ctx.settings.get("cmakeGenerator")
    if not generator:
        if shutil.which("ninja"):
            generator = "Ninja"
        elif os.name == "nt" and shutil.which("mingw32-make"):
            generator = "MinGW Makefiles"
    if generator:
        command.extend(["-G", str(generator)])
    return command


def _build_command(ctx: RunContext) -> List[str]:
    command = [
        ctx.command("systemcCommand", "cmake"),
        "--build",
        str(ctx.out / "build"),
        "--config",
        "Release",
    ]
    target = ctx.settings.get("cmakeTarget")
    if target:
        command.extend(["--target", str(target)])
    return command


def _direct_command(ctx: RunContext, home: Path) -> List[str]:
    command = [ctx.command("cppCompiler", "g++"), "-std=c++17"]
    command.extend(["-I", str(home / "include")])
    for directory in ctx.includes:
        command.extend(["-I", str(directory)])
    command.extend(str(path) for path in ctx.files)
    library = home / "lib"
    command.extend(["-L" + str(library), "-lsystemc"])
    command.extend(["-o", str(ctx.out / ("sim.exe" if os.name == "nt" else "sim"))])
    return command


def plan(ctx: RunContext) -> Dict[str, Any]:
    home = systemc_home(ctx.settings) or Path("<SYSTEMC_HOME>")
    if (ctx.project / "CMakeLists.txt").is_file():
        return {
            "compile": [_configure_command(ctx, home), _build_command(ctx)],
            "simulate": [str(ctx.settings.get("executable", "<discovered-after-build>"))],
            "workingDirectory": str(ctx.out),
        }
    executable = ctx.out / ("sim.exe" if os.name == "nt" else "sim")
    return {
        "compile": _direct_command(ctx, home),
        "simulate": [str(executable)],
        "workingDirectory": str(ctx.out),
        "note": "无 CMakeLists.txt，使用 g++ + SYSTEMC_HOME 直接构建",
    }


def _combined(first: ProcessResult, second: ProcessResult, limit: int) -> ProcessResult:
    text, truncated = capped_text([first.output, second.output], limit)
    return ProcessResult(
        exit_code=second.exit_code,
        duration_ms=first.duration_ms + second.duration_ms,
        output=text,
        output_truncated=first.output_truncated or second.output_truncated or truncated,
        timed_out=first.timed_out or second.timed_out,
        cancelled=first.cancelled or second.cancelled,
    )


def _find_executable(ctx: RunContext) -> Path:
    configured = ctx.settings.get("executable")
    if configured:
        path = Path(str(configured))
        if not path.is_absolute():
            direct = ctx.out / "build" / path
            path = direct if direct.exists() else ctx.project / path
        path = path.resolve()
        if path.is_file():
            return path
        raise SimError("SystemC 可执行文件不存在: %s" % path)
    candidates: List[Path] = []
    for path in (ctx.out / "build").rglob("*"):
        if not path.is_file() or "CMakeFiles" in path.parts:
            continue
        if os.name == "nt":
            if path.suffix.lower() == ".exe":
                candidates.append(path)
        elif path.suffix == "" and os.access(str(path), os.X_OK):
            candidates.append(path)
    if not candidates:
        raise SimError(
            "CMake 构建后未找到 SystemC 可执行文件；请设置 settings.cmakeTarget "
            "或 settings.executable"
        )
    target = ctx.settings.get("cmakeTarget")
    if target:
        target_name = str(target)
        candidates = [
            path
            for path in candidates
            if path.name == target_name or path.stem == target_name
        ]
        if not candidates:
            raise SimError(
                "CMake 构建后未找到目标 %s 对应的可执行文件；若目标设置了 OUTPUT_NAME，"
                "请显式设置 settings.executable" % target_name
            )
    if len(candidates) == 1:
        return candidates[0]
    names = ", ".join(str(path) for path in candidates[:8])
    raise SimError(
        "CMake 构建后无法唯一确定 SystemC 可执行文件（候选: %s）；"
        "请设置 settings.cmakeTarget 或 settings.executable" % names
    )


def compile(ctx: RunContext) -> Tuple[ProcessResult, Dict[str, Any]]:
    home = _home(ctx)
    if not (ctx.project / "CMakeLists.txt").is_file():
        compiler = resolve_tool(ctx.command("cppCompiler", "g++"), "cpp")
        command = _direct_command(ctx, home)
        command[0] = compiler
        result = run_command(
            command,
            log_path=ctx.out / "logs" / "compile.log",
            cwd=ctx.out,
            timeout_ms=ctx.remaining_ms(),
            env=ctx.environment(compiler),
            cancel_file=ctx.cancel_file,
            output_max_bytes=ctx.output_max_bytes,
        )
        executable = ctx.out / ("sim.exe" if os.name == "nt" else "sim")
        return result, {"executable": str(executable), "compiler": compiler}

    configure = _configure_command(ctx, home)
    configure[0] = _cmake(ctx)
    runtime_tool = ctx.command("cppCompiler", "")
    first = run_command(
        configure,
        log_path=ctx.out / "logs" / "compile.log",
        cwd=ctx.out,
        timeout_ms=ctx.remaining_ms(),
        env=ctx.environment(runtime_tool),
        cancel_file=ctx.cancel_file,
        output_max_bytes=ctx.output_max_bytes,
    )
    if first.exit_code != 0 or first.timed_out or first.cancelled:
        return first, {"executable": None}
    build = _build_command(ctx)
    build[0] = configure[0]
    second = run_command(
        build,
        log_path=ctx.out / "logs" / "compile.log",
        cwd=ctx.out,
        timeout_ms=ctx.remaining_ms(),
        env=ctx.environment(runtime_tool),
        cancel_file=ctx.cancel_file,
        output_max_bytes=ctx.output_max_bytes,
        append=True,
    )
    executable = _find_executable(ctx) if second.exit_code == 0 else None
    return _combined(first, second, ctx.output_max_bytes), {
        "executable": str(executable) if executable else None,
        "runtimeTool": runtime_tool,
    }


def simulate(ctx: RunContext, data: Dict[str, Any]) -> ProcessResult:
    executable = data.get("executable")
    if not executable:
        raise SimError("SystemC 构建未生成可执行文件")
    return run_command(
        [str(executable)],
        log_path=ctx.out / "logs" / "simulate.log",
        cwd=ctx.out,
        timeout_ms=ctx.remaining_ms(),
        env=ctx.environment(data.get("compiler") or data.get("runtimeTool")),
        cancel_file=ctx.cancel_file,
        output_max_bytes=ctx.output_max_bytes,
    )
