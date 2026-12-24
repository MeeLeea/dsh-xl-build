"""Validated run settings shared by the three backends."""

from __future__ import annotations

import os
import re
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Dict, List, Optional

from .common import (
    DEFAULT_OUTPUT_MAX_BYTES,
    DEFAULT_TIMEOUT_MS,
    SimError,
    positive_int,
    setting_command,
)
from .discovery import detect_verilog_top, include_directories, project_root, source_files


@dataclass
class RunContext:
    settings: Dict[str, Any]
    out: Path
    project: Path
    tool: str
    files: List[Path]
    top: Optional[str]
    duration_ns: Optional[str]
    includes: List[Path]
    timeout_ms: int
    output_max_bytes: int
    cancel_file: Path
    deadline: float

    def command(self, name: str, default: str) -> str:
        return setting_command(self.settings, name, default)

    def environment(self, tool: Optional[str] = None) -> Dict[str, str]:
        env = os.environ.copy()
        if tool and Path(tool).is_absolute():
            # A configured absolute MinGW/Icarus tool must also select its own
            # runtime DLLs, not an unrelated toolchain earlier on PATH.
            env["PATH"] = str(Path(tool).resolve().parent) + os.pathsep + env.get("PATH", "")
        if self.duration_ns is not None:
            env["XL_SIM_DURATION_NS"] = self.duration_ns
        home = systemc_home(self.settings)
        if home:
            env["SYSTEMC_HOME"] = str(home)
        return env

    def remaining_ms(self) -> int:
        return max(1, int((self.deadline - time.monotonic()) * 1000))


def systemc_home(settings: Dict[str, Any]) -> Optional[Path]:
    value = settings.get("systemcHome", settings.get("SYSTEMC_HOME"))
    if value is None:
        value = os.environ.get("SYSTEMC_HOME")
    if not value:
        return None
    return Path(str(value)).expanduser().resolve()


def load_context(settings: Dict[str, Any], out: Path) -> RunContext:
    tool_value = str(settings.get("tool", "")).strip().lower()
    aliases = {"c++": "cpp", "cxx": "cpp", "system-c": "systemc"}
    tool = aliases.get(tool_value, tool_value)
    if tool not in {"verilog", "cpp", "systemc"}:
        raise SimError("settings.tool 必须是 verilog、cpp 或 systemc")
    project = project_root(settings.get("project"))
    files = source_files(project, tool, settings.get("files"))
    top_value = settings.get("top")
    if top_value is not None and not isinstance(top_value, str):
        raise SimError("settings.top 必须是字符串")
    top = top_value.strip() if isinstance(top_value, str) and top_value.strip() else None
    if tool == "verilog" and top is None:
        top = detect_verilog_top(files)
    if top is not None and not re.match(r"^[A-Za-z_][A-Za-z0-9_$]*$", top):
        raise SimError("无效顶层标识符: %s" % top)
    duration = settings.get("durationNs")
    duration_ns: Optional[str] = None
    if duration is not None and str(duration).strip():
        duration_ns = str(duration).strip()
        if not re.match(r"^\d+(?:\.\d+)?$", duration_ns) or float(duration_ns) <= 0:
            raise SimError("durationNs 必须是正数（纳秒）")
    timeout_ms = positive_int(settings.get("timeoutMs"), DEFAULT_TIMEOUT_MS, "timeoutMs")
    return RunContext(
        settings=settings,
        out=out.resolve(),
        project=project,
        tool=tool,
        files=files,
        top=top,
        duration_ns=duration_ns,
        includes=include_directories(project, settings.get("files")),
        timeout_ms=timeout_ms,
        output_max_bytes=positive_int(
            settings.get("outputMaxBytes"), DEFAULT_OUTPUT_MAX_BYTES, "outputMaxBytes"
        ),
        cancel_file=out.resolve() / "cancel.requested",
        deadline=time.monotonic() + timeout_ms / 1000.0,
    )
