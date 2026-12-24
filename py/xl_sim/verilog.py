"""Icarus Verilog compile and vvp simulation backend."""

from __future__ import annotations

from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

from .common import SimError, resolve_tool
from .context import RunContext
from .process import ProcessResult, run_command


def _driver_source(ctx: RunContext) -> Optional[str]:
    # VCD creation belongs to the testbench ($dumpfile/$dumpvars).  This
    # optional root only enforces an explicit simulation-time duration.
    if ctx.duration_ns is None:
        return None
    lines = ["`timescale 1ns/1ps", "module xl_sim_driver;"]
    lines.extend(
        [
            "  initial begin",
            "    #%s;" % ctx.duration_ns,
            '    $display("xl_sim: durationNs=%s reached");' % ctx.duration_ns,
            "    $finish;",
            "  end",
        ]
    )
    lines.extend(["endmodule", ""])
    return "\n".join(lines)


def _compile_command(ctx: RunContext, driver: Optional[Path]) -> List[str]:
    command = [ctx.command("verilogCommand", "iverilog"), "-o", str(ctx.out / "sim.vvp")]
    if any(path.suffix.lower() == ".sv" for path in ctx.files):
        command.append("-g2012")
    if ctx.top:
        command.extend(["-s", ctx.top])
    if driver is not None and ctx.top:
        command.extend(["-s", "xl_sim_driver"])
    for directory in ctx.includes:
        command.extend(["-I", str(directory)])
    command.extend(str(path) for path in ctx.files)
    if driver is not None:
        command.append(str(driver))
    return command


def _vvp_command(ctx: RunContext) -> str:
    configured = ctx.command("vvpCommand", "vvp")
    try:
        return resolve_tool(configured, "vvp")
    except SimError:
        if configured != "vvp":
            raise
        compiler = Path(resolve_tool(ctx.command("verilogCommand", "iverilog"), "iverilog"))
        for name in ("vvp.exe", "vvp") if compiler.suffix.lower() == ".exe" else ("vvp", "vvp.exe"):
            candidate = compiler.parent / name
            if candidate.is_file():
                return str(candidate)
        raise


def plan(ctx: RunContext) -> Dict[str, Any]:
    source = _driver_source(ctx)
    driver = ctx.out / "xl_sim_driver.v" if source is not None else None
    return {
        "compile": _compile_command(ctx, driver),
        "simulate": [ctx.command("vvpCommand", "vvp"), str(ctx.out / "sim.vvp")],
        "workingDirectory": str(ctx.out),
        "vcd": "wave.vcd",
    }


def compile(ctx: RunContext) -> Tuple[ProcessResult, Dict[str, Any]]:
    source = _driver_source(ctx)
    driver: Optional[Path] = None
    if source is not None:
        driver = ctx.out / "xl_sim_driver.v"
        driver.write_text(source, encoding="utf-8")
    compiler = resolve_tool(ctx.command("verilogCommand", "iverilog"), "iverilog")
    command = _compile_command(ctx, driver)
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
    return result, {"vvp": str(ctx.out / "sim.vvp")}


def simulate(ctx: RunContext, data: Dict[str, Any]) -> ProcessResult:
    vvp = _vvp_command(ctx)
    return run_command(
        [vvp, str(data["vvp"])],
        log_path=ctx.out / "logs" / "simulate.log",
        cwd=ctx.out,
        timeout_ms=ctx.remaining_ms(),
        env=ctx.environment(vvp),
        cancel_file=ctx.cancel_file,
        output_max_bytes=ctx.output_max_bytes,
    )


def check_command(project: Path, file: Path, includes: List[Path], command: str) -> List[str]:
    arguments = [command, "-tnull"]
    if file.suffix.lower() == ".sv":
        arguments.append("-g2012")
    for directory in includes:
        arguments.extend(["-I", str(directory)])
    arguments.append(str(file))
    return arguments
