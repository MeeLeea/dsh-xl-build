"""Three-phase run orchestration and single-file checks."""

from __future__ import annotations

import json
import os
import re
import tempfile
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

from . import cpp, systemc, verilog
from .common import (
    SimError,
    artifact,
    capped_text,
    canonical_key,
    resolve_tool,
    setting_command,
    write_json,
)
from .context import RunContext, load_context
from .diagnostics import parse_diagnostics_file, truncate_diagnostics
from .discovery import discover, include_directories, project_root, resolve_check_file
from .process import ProcessResult, run_command

_BACKENDS = {"verilog": verilog, "cpp": cpp, "systemc": systemc}
_ACTIVE_STATES = {"queued", "compiling", "simulating", "running"}


def _utc_now() -> str:
    return datetime.now(timezone.utc).isoformat()


def _write_run_state(out: Path, status: str, **fields: Any) -> None:
    state_path = out / "run_state.json"
    try:
        state = json.loads(state_path.read_text(encoding="utf-8"))
        if not isinstance(state, dict):
            state = {}
    except (OSError, json.JSONDecodeError):
        state = {}
    state.update(fields)
    state.update({"status": status, "pid": os.getpid(), "updatedAt": _utc_now()})
    write_json(state_path, state)


def _early_result(settings: Dict[str, Any], out: Path, status: str, error: str) -> Dict[str, Any]:
    result = _base_result(str(settings.get("tool", "unknown")))
    result["status"] = status
    result["error"] = error
    write_json(out / "result.json", result)
    _write_run_state(out, status, error=error, finishedAt=_utc_now())
    return result


def _phase(name: str, result: ProcessResult) -> Dict[str, Any]:
    return {
        "name": name,
        "exitCode": result.exit_code,
        "durationMs": result.duration_ms,
        "log": "logs/%s.log" % name,
    }


def _base_result(tool: str) -> Dict[str, Any]:
    return {
        "tool": tool,
        "status": "error",
        "phases": [],
        "diagnostics": [],
        "truncated": False,
        "summary": {},
        "artifacts": [],
    }


def _process_status(result: ProcessResult) -> Optional[str]:
    if result.cancelled:
        return "aborted"
    if result.timed_out:
        return "error"
    if result.exit_code != 0:
        return "failed"
    return None


def _process_error(result: ProcessResult) -> Optional[str]:
    if result.cancelled:
        return "仿真已取消"
    if result.timed_out:
        return "仿真超时；请缩短 durationNs 或增大 timeoutMs（宿主仍受 maxTimeoutMs 限制）"
    return None


def _report_summary(
    ctx: RunContext, output: str, exit_code: int, console_truncated: bool = False
) -> Dict[str, Any]:
    passed = 0
    failed = 0
    saw_pass_count = False
    for match in re.finditer(r"\b(\d+)\s+(?:tests?\s+)?passed\b", output, re.IGNORECASE):
        saw_pass_count = True
        passed += int(match.group(1))
    for match in re.finditer(r"\b(\d+)\s+(?:tests?\s+)?failed\b", output, re.IGNORECASE):
        failed += int(match.group(1))
    for match in re.finditer(r"\[\s*PASSED\s*\]\s*(\d+)\s+tests?", output, re.IGNORECASE):
        passed += int(match.group(1))
    for match in re.finditer(r"\[\s*FAILED\s*\]\s*(\d+)\s+tests?", output, re.IGNORECASE):
        failed += int(match.group(1))
    if passed == 0 and not saw_pass_count and re.search(r"\bpass(?:ed)?\b", output, re.IGNORECASE):
        passed = 1
    if failed == 0 and exit_code != 0:
        failed = 1
    preview, truncated = capped_text([output], ctx.output_max_bytes)
    summary: Dict[str, Any] = {
        "tests": passed + failed,
        "failed": failed,
        "console": preview,
        "consoleTruncated": console_truncated or truncated,
    }
    if ctx.duration_ns is not None:
        summary["durationNs"] = ctx.duration_ns
    power = re.search(r"dynamic_power:\s*([^\r\n]+)", output, re.IGNORECASE)
    if power:
        summary["power"] = power.group(1).strip()
    return summary


def _artifacts(ctx: RunContext, executable: Optional[str]) -> List[Dict[str, Any]]:
    candidates: List[Tuple[Path, str]] = []
    for name in ("compile", "simulate", "report"):
        path = ctx.out / "logs" / (name + ".log")
        if path.is_file():
            candidates.append((path, "log"))
    for name, kind in (("run_plan.json", "plan"), ("summary.json", "report")):
        path = ctx.out / name
        if path.is_file():
            candidates.append((path, kind))
    for path in (ctx.out / "sim.vvp", ctx.out / "sim", ctx.out / "sim.exe"):
        if path.is_file():
            candidates.append((path, "executable"))
    if executable:
        path = Path(executable)
        if path.is_file():
            try:
                path.resolve().relative_to(ctx.out)
                candidates.append((path, "executable"))
            except ValueError:
                pass
    wavefile = ctx.out / "wavefile"
    for wave in sorted(ctx.out.rglob("*.vcd")):
        if wave.is_file() and wavefile not in wave.parents:
            candidates.append((wave, "vcd"))
    if wavefile.is_dir():
        for path in sorted(wavefile.rglob("*")):
            if path.is_file():
                candidates.append((path, "vcd" if path.suffix.lower() == ".vcd" else "artifact"))
    result: List[Dict[str, Any]] = []
    seen = set()
    for path, kind in candidates:
        try:
            item = artifact(path, ctx.out, kind)
        except (OSError, ValueError):
            continue
        if item["path"] not in seen:
            result.append(item)
            seen.add(item["path"])
    return result


def _finish(
    ctx: RunContext,
    result: Dict[str, Any],
    status: str,
    diagnostics: List[Dict[str, Any]],
    truncated: bool,
    output: str,
    exit_code: int,
    executable: Optional[str],
    error: Optional[str] = None,
    console_truncated: bool = False,
) -> Dict[str, Any]:
    started = time.monotonic()
    summary = _report_summary(ctx, output, exit_code, console_truncated)
    if status == "passed" and summary.get("failed", 0) > 0:
        status = "failed"
    result["status"] = status
    if error:
        result["error"] = error
    result["summary"] = summary
    diagnostics, more = truncate_diagnostics(diagnostics, truncated)
    result["diagnostics"] = diagnostics
    result["truncated"] = more
    report_lines = [
        "tool: " + ctx.tool,
        "status: " + status,
        "tests: " + str(result["summary"].get("tests", 0)),
        "failed: " + str(result["summary"].get("failed", 0)),
    ]
    if error:
        report_lines.append("error: " + error)
    report_log = ctx.out / "logs" / "report.log"
    report_log.parent.mkdir(parents=True, exist_ok=True)
    report_log.write_text("\n".join(report_lines) + "\n", encoding="utf-8")
    result["phases"].append(
        {
            "name": "report",
            "exitCode": 0,
            "durationMs": max(0, int((time.monotonic() - started) * 1000)),
            "log": "logs/report.log",
        }
    )
    write_json(ctx.out / "summary.json", result["summary"])
    result["artifacts"] = _artifacts(ctx, executable)
    write_json(ctx.out / "result.json", result)
    _write_run_state(ctx.out, status, finishedAt=_utc_now())
    return result


def execute(settings: Dict[str, Any], out: Path) -> Dict[str, Any]:
    out = out.resolve()
    out.mkdir(parents=True, exist_ok=True)
    cancel_file = out / "cancel.requested"
    if cancel_file.exists():
        return _early_result(settings, out, "aborted", "仿真已取消")
    _write_run_state(out, "queued", startedAt=_utc_now())
    if cancel_file.exists():
        return _early_result(settings, out, "aborted", "仿真已取消")
    ctx: Optional[RunContext] = None
    diagnostics: List[Dict[str, Any]] = []
    truncated = False
    outputs: List[str] = []
    executable: Optional[str] = None
    try:
        ctx = load_context(settings, out)
        result = _base_result(ctx.tool)
        if ctx.cancel_file.exists():
            return _finish(ctx, result, "aborted", [], False, "", 130, None, "仿真已取消")
        backend = _BACKENDS[ctx.tool]
        run_plan = {
            "version": 1,
            "tool": ctx.tool,
            "project": str(ctx.project),
            "top": ctx.top,
            "files": [canonical_key(path, ctx.project) for path in ctx.files],
            "durationNs": ctx.duration_ns,
            "includeDirectories": [str(path) for path in ctx.includes],
            "commands": backend.plan(ctx),
        }
        write_json(out / "run_plan.json", run_plan)

        _write_run_state(out, "compiling", tool=ctx.tool, project=str(ctx.project))
        compiled, data = backend.compile(ctx)
        result["phases"].append(_phase("compile", compiled))
        outputs.append(compiled.output)
        found, more = parse_diagnostics_file(ctx.out / "logs" / "compile.log", ctx.project)
        diagnostics.extend(found)
        truncated = truncated or more
        failed_status = _process_status(compiled)
        if failed_status:
            return _finish(
                ctx,
                result,
                failed_status,
                diagnostics,
                truncated,
                compiled.output,
                compiled.exit_code,
                None,
                _process_error(compiled),
                compiled.output_truncated,
            )

        _write_run_state(out, "simulating", tool=ctx.tool, project=str(ctx.project))
        simulated = backend.simulate(ctx, data)
        executable = data.get("executable")
        result["phases"].append(_phase("simulate", simulated))
        outputs.append(simulated.output)
        found, more = parse_diagnostics_file(ctx.out / "logs" / "simulate.log", ctx.project)
        diagnostics.extend(found)
        truncated = truncated or more
        combined, combined_truncated = capped_text(outputs, ctx.output_max_bytes)
        failed_status = _process_status(simulated)
        console_truncated = compiled.output_truncated or simulated.output_truncated or combined_truncated
        if failed_status:
            return _finish(
                ctx,
                result,
                failed_status,
                diagnostics,
                truncated,
                combined,
                simulated.exit_code,
                executable,
                _process_error(simulated),
                console_truncated,
            )
        if ctx.tool == "verilog" and not any(out.rglob("*.vcd")):
            diagnostics.append(
                {
                    "file": "",
                    "line": 0,
                    "column": 0,
                    "severity": "warning",
                    "message": "未生成 VCD；测试平台需调用 $dumpfile/$dumpvars 才能交付 wave.vcd",
                    "messageTruncated": False,
                    "code": "vcd-missing",
                }
            )
        return _finish(
            ctx,
            result,
            "passed",
            diagnostics,
            truncated,
            combined,
            0,
            executable,
            console_truncated=console_truncated,
        )
    except SimError as exc:
        if cancel_file.exists():
            if ctx is None:
                return _early_result(settings, out, "aborted", "仿真已取消")
            return _finish(ctx, result, "aborted", diagnostics, truncated, "".join(outputs), 130, executable, "仿真已取消")
        if ctx is None:
            return _early_result(settings, out, "error", str(exc))
        return _finish(
            ctx,
            result,
            "error",
            diagnostics,
            truncated,
            "".join(outputs),
            1,
            executable,
            str(exc),
        )
    except Exception as exc:  # Keep the stdout JSON contract at the process boundary.
        if cancel_file.exists():
            if ctx is None:
                return _early_result(settings, out, "aborted", "仿真已取消")
            return _finish(ctx, result, "aborted", diagnostics, truncated, "".join(outputs), 130, executable, "仿真已取消")
        if ctx is None:
            return _early_result(settings, out, "error", "内部错误: %s" % exc)
        return _finish(
            ctx,
            result,
            "error",
            diagnostics,
            truncated,
            "".join(outputs),
            1,
            executable,
            "内部错误: %s" % exc,
        )


def inspect(settings: Dict[str, Any], out: Path) -> Dict[str, Any]:
    ctx = load_context(settings, out)
    backend = _BACKENDS[ctx.tool]
    return {
        "tool": ctx.tool,
        "project": str(ctx.project),
        "top": ctx.top,
        "files": [canonical_key(path, ctx.project) for path in ctx.files],
        "durationNs": ctx.duration_ns,
        "includeDirectories": [str(path) for path in ctx.includes],
        "commands": backend.plan(ctx),
        "discovery": discover(ctx.project),
    }


def check(
    tool: str,
    project_value: str,
    file_value: str,
    *,
    out: Optional[Path] = None,
    timeout_ms: int = 600_000,
    output_max_bytes: int = 1024 * 1024,
    settings: Optional[Dict[str, Any]] = None,
) -> Dict[str, Any]:
    settings = settings or {}
    project = project_root(project_value)
    file = resolve_check_file(project, file_value)
    includes = include_directories(project)
    if tool == "verilog":
        command = verilog.check_command(
            project, file, includes, setting_command(settings, "verilogCommand", "iverilog")
        )
        command[0] = resolve_tool(command[0], "iverilog")
    elif tool == "cpp":
        command = cpp.check_command(
            project, file, includes, setting_command(settings, "cppCompiler", "g++")
        )
        command[0] = resolve_tool(command[0], "cpp")
    else:
        raise SimError("SystemC 不支持单文件 check；请运行完整 SystemC 仿真")
    temporary: Optional[tempfile.TemporaryDirectory] = None
    if out is None:
        temporary = tempfile.TemporaryDirectory(prefix="xl-sim-check-")
        actual_out = Path(temporary.name)
    else:
        actual_out = out.resolve()
        actual_out.mkdir(parents=True, exist_ok=True)
    try:
        process = run_command(
            command,
            log_path=actual_out / "logs" / "check.log",
            cwd=actual_out,
            timeout_ms=timeout_ms,
            output_max_bytes=output_max_bytes,
        )
        diagnostics, truncated = parse_diagnostics_file(actual_out / "logs" / "check.log", project)
        status = _process_status(process) or "passed"
        result: Dict[str, Any] = {
            "tool": tool,
            "status": status,
            "ok": status == "passed",
            "path": canonical_key(file, project),
            "phases": [_phase("check", process)],
            "diagnostics": diagnostics,
            "truncated": truncated,
            "artifacts": [],
        }
        if out is not None:
            result["artifacts"] = [artifact(actual_out / "logs" / "check.log", actual_out, "log")]
        if process.timed_out:
            result["error"] = "语法检查超时"
        elif process.exit_code != 0 and not diagnostics:
            result["error"] = "检查工具退出码 %d；详情见检查日志" % process.exit_code
        return result
    finally:
        if temporary is not None:
            temporary.cleanup()


def cancel(out: Path) -> Dict[str, Any]:
    out = out.resolve()
    state_path = out / "run_state.json"
    marker = out / "cancel.requested"
    try:
        state = json.loads(state_path.read_text(encoding="utf-8"))
        if not isinstance(state, dict):
            state = {}
    except (OSError, json.JSONDecodeError):
        state = {}
    if state and state.get("status") not in _ACTIVE_STATES:
        return {"status": state.get("status", "not-running"), "out": str(out)}
    out.mkdir(parents=True, exist_ok=True)
    marker.write_text("cancel requested at " + _utc_now() + "\n", encoding="utf-8")
    return {"status": "cancelling", "out": str(out), "pid": state.get("pid")}
