"""Shared paths, settings, and JSON helpers."""

from __future__ import annotations

import json
import os
import shutil
import time
from pathlib import Path
from typing import Any, Dict, Iterable, Optional

DEFAULT_OUTPUT_MAX_BYTES = 1024 * 1024
DEFAULT_TIMEOUT_MS = 600_000
MAX_DIAGNOSTICS = 100
MAX_MESSAGE_CHARS = 500


class SimError(Exception):
    """An expected, actionable simulation error."""


class ToolNotFound(SimError):
    """An external tool could not be resolved."""


def monotonic_ms() -> int:
    return int(time.monotonic() * 1000)


def write_json(path: Path, value: Any) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = path.with_name(path.name + ".tmp")
    temporary.write_text(
        json.dumps(value, ensure_ascii=False, indent=2) + "\n", encoding="utf-8"
    )
    os.replace(str(temporary), str(path))


def read_settings(path: Path) -> Dict[str, Any]:
    try:
        value = json.loads(path.read_text(encoding="utf-8-sig"))
    except FileNotFoundError:
        raise SimError("settings 文件不存在: %s" % path)
    except (OSError, json.JSONDecodeError) as exc:
        raise SimError("无法读取 settings JSON %s: %s" % (path, exc))
    if not isinstance(value, dict):
        raise SimError("settings 顶层必须是 JSON 对象: %s" % path)
    return value


def json_line(value: Any) -> str:
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"))


def canonical_key(path: Path, root: Optional[Path] = None) -> str:
    """Return the manifest/diagnostic key defined by the simulation plan."""
    try:
        resolved = path.resolve()
        base = root.resolve() if root is not None else None
    except OSError:
        resolved = path.absolute()
        base = root.absolute() if root is not None else None
    if base is not None:
        try:
            text = resolved.relative_to(base).as_posix()
        except ValueError:
            text = resolved.as_posix()
    else:
        text = resolved.as_posix()
    if os.name == "nt":
        text = text.casefold()
    return text


def portable_path(path: Path, root: Path) -> str:
    return path.resolve().relative_to(root.resolve()).as_posix()


def positive_int(value: Any, default: int, name: str) -> int:
    if value is None:
        return default
    try:
        result = int(value)
    except (TypeError, ValueError):
        raise SimError("%s 必须是正整数" % name)
    if result <= 0:
        raise SimError("%s 必须是正整数" % name)
    return result


def setting_command(settings: Dict[str, Any], name: str, default: str) -> str:
    """Read a tool override, accepting host/config spellings as aliases."""
    aliases = {
        "verilogCommand": ("verilogCommand", "simVerilogCommand", "iverilog"),
        "vvpCommand": ("vvpCommand", "simVvpCommand", "vvp"),
        "cppCompiler": ("cppCompiler", "simCppCompiler", "cxx"),
        "systemcCommand": ("systemcCommand", "simSystemcCommand", "cmake"),
    }
    for key in aliases.get(name, (name,)):
        value = settings.get(key)
        if isinstance(value, str) and value.strip():
            return value.strip()
    commands = settings.get("commands")
    if isinstance(commands, dict):
        value = commands.get(name)
        if isinstance(value, str) and value.strip():
            return value.strip()
    return default


def resolve_tool(command: str, purpose: str) -> str:
    resolved = shutil.which(command)
    if resolved:
        return resolved
    hints = {
        "iverilog": "安装 Icarus Verilog，或设置 verilogCommand/simVerilogCommand",
        "vvp": "安装 Icarus Verilog，或设置 vvpCommand；通常它与 iverilog 同目录",
        "cpp": "安装 g++/clang++，或设置 cppCompiler/simCppCompiler",
        "cmake": "安装 CMake，或设置 systemcCommand/simSystemcCommand",
    }
    hint = hints.get(purpose, "请安装工具或配置绝对路径")
    raise ToolNotFound("未找到 %s (%s)：%s" % (purpose, command, hint))


def capped_text(parts: Iterable[str], limit: int) -> Any:
    text = "".join(parts)
    encoded = text.encode("utf-8")
    if len(encoded) <= limit:
        return text, False
    clipped = encoded[:limit].decode("utf-8", errors="ignore")
    return clipped, True


def artifact(path: Path, out: Path, kind: str) -> Dict[str, Any]:
    return {
        "path": portable_path(path, out),
        "kind": kind,
        "bytes": path.stat().st_size,
    }
