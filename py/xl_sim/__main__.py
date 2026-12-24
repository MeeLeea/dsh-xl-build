"""Command line entry for ``python -m xl_sim`` and ``python py/xl_sim``."""

from __future__ import annotations

import argparse
import sys
from pathlib import Path
from typing import Any, Dict, Optional, Sequence

if __package__ in {None, ""}:  # Direct debug execution from a source checkout.
    sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from xl_sim.common import SimError, json_line, read_settings
from xl_sim.discovery import discover, project_root
from xl_sim.runner import cancel, check, execute, inspect


def _parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(prog="xl_sim", description="XL simulation batch runner")
    subparsers = parser.add_subparsers(dest="command", required=True)

    run = subparsers.add_parser("run", help="compile, simulate, and report")
    run.add_argument("--settings", required=True, help="JSON settings file")
    run.add_argument("--out", required=True, help="job output directory")
    _overrides(run)

    inspection = subparsers.add_parser(
        "inspect", aliases=["run-plan", "run_plan"], help="print the resolved run plan without executing"
    )
    inspection.add_argument("--settings", required=True)
    inspection.add_argument("--out", help="planned output directory; defaults to settings directory")
    _overrides(inspection)

    discovery = subparsers.add_parser("discover", help="scan one project without modifying it")
    discovery.add_argument("--project", required=True)

    checking = subparsers.add_parser("check", help="single-file Verilog/C++ syntax check")
    checking.add_argument("--tool", required=True, choices=["verilog", "cpp"])
    checking.add_argument("--project", required=True)
    checking.add_argument("--file", required=True)
    checking.add_argument("--out", help="optional check log directory")
    checking.add_argument("--iverilog", help="Verilog compiler command/absolute path")
    checking.add_argument("--cpp-compiler", help="C++ compiler command/absolute path")
    checking.add_argument("--timeout-ms", type=int, default=600_000)
    checking.add_argument("--output-max-bytes", type=int, default=1024 * 1024)

    cancelling = subparsers.add_parser("cancel", help="request cancellation of an active run")
    cancelling.add_argument("--out", required=True, help="job output directory")
    return parser


def _overrides(parser: argparse.ArgumentParser) -> None:
    parser.add_argument("--top", help="manual debug override for settings.top")
    parser.add_argument("--files", help="manual debug comma-separated source override")
    parser.add_argument("--duration", "--duration-ns", dest="durationNs", help="duration in ns")


def _settings(arguments: argparse.Namespace) -> Dict[str, Any]:
    path = Path(arguments.settings).expanduser().resolve()
    settings = read_settings(path)
    if arguments.top is not None:
        settings["top"] = arguments.top
    if arguments.files is not None:
        settings["files"] = arguments.files.split(",")
    if arguments.durationNs is not None:
        settings["durationNs"] = arguments.durationNs
    return settings


def _exit_code(result: Dict[str, Any]) -> int:
    status = result.get("status")
    if status in {None, "passed", "cancelling"}:
        return 0
    if status == "failed":
        return 1
    if status == "aborted":
        return 130
    return 2


def main(argv: Optional[Sequence[str]] = None) -> int:
    # Node and the test harness consume UTF-8 JSON even on a localized Windows
    # console; never let the process code page corrupt diagnostic messages.
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    if hasattr(sys.stderr, "reconfigure"):
        sys.stderr.reconfigure(encoding="utf-8", errors="replace")
    arguments = _parser().parse_args(argv)
    try:
        if arguments.command == "run":
            result = execute(_settings(arguments), Path(arguments.out))
        elif arguments.command in {"inspect", "run-plan", "run_plan"}:
            settings_path = Path(arguments.settings).resolve()
            out = Path(arguments.out) if arguments.out else settings_path.parent
            result = inspect(_settings(arguments), out)
        elif arguments.command == "discover":
            result = discover(project_root(arguments.project))
        elif arguments.command == "check":
            overrides: Dict[str, Any] = {}
            if arguments.iverilog:
                overrides["iverilog"] = arguments.iverilog
            if arguments.cpp_compiler:
                overrides["cppCompiler"] = arguments.cpp_compiler
            result = check(
                arguments.tool,
                arguments.project,
                arguments.file,
                out=Path(arguments.out) if arguments.out else None,
                timeout_ms=arguments.timeout_ms,
                output_max_bytes=arguments.output_max_bytes,
                settings=overrides,
            )
        elif arguments.command == "cancel":
            result = cancel(Path(arguments.out))
        else:  # pragma: no cover - argparse enforces the command set.
            raise SimError("未知子命令: %s" % arguments.command)
    except SimError as exc:
        result = {"status": "error", "error": str(exc)}
    except Exception as exc:  # Preserve the machine-readable CLI boundary.
        result = {"status": "error", "error": "内部错误: %s" % exc}
    print(json_line(result), flush=True)
    return _exit_code(result)


if __name__ == "__main__":
    sys.exit(main())
