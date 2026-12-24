"""Native C++ single-target compile and executable test backend."""

from __future__ import annotations

import os
from pathlib import Path
from typing import Any, Dict, List, Tuple

from .common import resolve_tool
from .context import RunContext
from .process import ProcessResult, run_command


def executable_path(ctx: RunContext) -> Path:
    return ctx.out / ("sim.exe" if os.name == "nt" else "sim")


def _compile_command(ctx: RunContext) -> List[str]:
    command = [ctx.command("cppCompiler", "g++")]
    for directory in ctx.includes:
        command.extend(["-I", str(directory)])
    command.extend(str(path) for path in ctx.files)
    command.extend(["-o", str(executable_path(ctx))])
    return command


def plan(ctx: RunContext) -> Dict[str, Any]:
    return {
        "compile": _compile_command(ctx),
        "simulate": [str(executable_path(ctx))],
        "workingDirectory": str(ctx.out),
    }


def compile(ctx: RunContext) -> Tuple[ProcessResult, Dict[str, Any]]:
    command = _compile_command(ctx)
    command[0] = resolve_tool(command[0], "cpp")
    compiler = command[0]
    result = run_command(
        command,
        log_path=ctx.out / "logs" / "compile.log",
        cwd=ctx.out,
        timeout_ms=ctx.remaining_ms(),
        env=ctx.environment(compiler),
        cancel_file=ctx.cancel_file,
        output_max_bytes=ctx.output_max_bytes,
    )
    return result, {"executable": str(executable_path(ctx)), "compiler": compiler}


def simulate(ctx: RunContext, data: Dict[str, Any]) -> ProcessResult:
    return run_command(
        [str(data["executable"])],
        log_path=ctx.out / "logs" / "simulate.log",
        cwd=ctx.out,
        timeout_ms=ctx.remaining_ms(),
        env=ctx.environment(data.get("compiler")),
        cancel_file=ctx.cancel_file,
        output_max_bytes=ctx.output_max_bytes,
    )


def check_command(project: Path, file: Path, includes: List[Path], command: str) -> List[str]:
    arguments = [command, "-fsyntax-only"]
    for directory in includes:
        arguments.extend(["-I", str(directory)])
    arguments.append(str(file))
    return arguments
