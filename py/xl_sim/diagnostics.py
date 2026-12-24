"""Compiler/simulator diagnostic parsing and normalization."""

from __future__ import annotations

import re
from pathlib import Path
from typing import Any, Dict, Iterable, List, Optional, TextIO, Tuple

from .common import MAX_DIAGNOSTICS, MAX_MESSAGE_CHARS, SimError, canonical_key

_DIAGNOSTIC = re.compile(
    r"^(?P<file>.+?):(?P<line>\d+)(?::(?P<column>\d+))?:\s*"
    r"(?:(?P<severity>fatal error|error|warning|note|info):\s*)?"
    r"(?P<message>.+)$",
    re.IGNORECASE,
)
_UNKNOWN_MODULE = "多文件设计请直接运行完整仿真 / multi-file design: run full simulation"


def _message(text: str) -> Tuple[str, bool]:
    if len(text) <= MAX_MESSAGE_CHARS:
        return text, False
    return text[:MAX_MESSAGE_CHARS], True


def _diagnostic_path(text: str, project: Path) -> str:
    cleaned = text.strip().strip('"').strip("'")
    path = Path(cleaned)
    if not path.is_absolute():
        path = project / path
    return canonical_key(path, project)


def _parse_line(raw_line: str, project: Path) -> Optional[Dict[str, Any]]:
    line_text = raw_line.strip()
    if line_text.startswith("$ "):
        return None
    match = _DIAGNOSTIC.match(line_text)
    if not match:
        return None
    severity_text = (match.group("severity") or "").lower()
    message = match.group("message").strip()
    lower_message = message.lower()
    if not severity_text and not (
        "syntax error" in lower_message
        or "unknown module type" in lower_message
        or "$fatal" in lower_message
    ):
        return None
    severity = {
        "fatal error": "error",
        "error": "error",
        "warning": "warning",
        "note": "info",
        "info": "info",
    }.get(severity_text, "error")
    code = None
    if "unknown module type" in lower_message:
        code = "unknown-module-type"
        if _UNKNOWN_MODULE not in message:
            message += "；" + _UNKNOWN_MODULE
    clipped, message_truncated = _message(message)
    try:
        line = int(match.group("line"))
    except (TypeError, ValueError):
        line = 0
    try:
        column = int(match.group("column") or 0)
    except (TypeError, ValueError):
        column = 0
    if column == 1:
        column = 0
    item: Dict[str, Any] = {
        "file": _diagnostic_path(match.group("file"), project),
        "line": line,
        "column": column,
        "severity": severity,
        "message": clipped,
        "messageTruncated": message_truncated,
    }
    if code:
        item["code"] = code
    return item


def parse_diagnostics_lines(
    lines: Iterable[str], project: Path, limit: int = MAX_DIAGNOSTICS
) -> Tuple[List[Dict[str, Any]], bool]:
    diagnostics: List[Dict[str, Any]] = []
    truncated = False
    for raw_line in lines:
        item = _parse_line(raw_line, project)
        if item is None:
            continue
        if len(diagnostics) >= limit:
            truncated = True
            continue
        diagnostics.append(item)
    return diagnostics, truncated


def parse_diagnostics(
    output: str, project: Path, limit: int = MAX_DIAGNOSTICS
) -> Tuple[List[Dict[str, Any]], bool]:
    return parse_diagnostics_lines(output.splitlines(), project, limit)


def _stream_lines(stream: TextIO, chunk_chars: int = 65536) -> Iterable[str]:
    """Read bounded chunks and cap a single physical line without reading the whole log."""
    buffer = ""
    discarding_remainder = False
    while True:
        chunk = stream.read(chunk_chars)
        if not chunk:
            break
        if discarding_remainder:
            newline = chunk.find("\n")
            if newline < 0:
                continue
            chunk = chunk[newline + 1 :]
            discarding_remainder = False
        buffer += chunk
        while "\n" in buffer:
            line, buffer = buffer.split("\n", 1)
            yield line
        if len(buffer) > chunk_chars:
            # A diagnostic needs at most 500 message characters. Parsing this
            # bounded prefix retains it without allowing one line to exhaust RAM.
            yield buffer[:chunk_chars]
            buffer = ""
            discarding_remainder = True
    if buffer and not discarding_remainder:
        yield buffer


def parse_diagnostics_file(
    path: Path, project: Path, limit: int = MAX_DIAGNOSTICS
) -> Tuple[List[Dict[str, Any]], bool]:
    try:
        with path.open("r", encoding="utf-8", errors="replace") as stream:
            return parse_diagnostics_lines(_stream_lines(stream), project, limit)
    except OSError as exc:
        raise SimError("无法读取完整诊断日志 %s: %s" % (path, exc))


def truncate_diagnostics(
    diagnostics: List[Dict[str, Any]], already_truncated: bool = False
) -> Tuple[List[Dict[str, Any]], bool]:
    return diagnostics[:MAX_DIAGNOSTICS], already_truncated or len(diagnostics) > MAX_DIAGNOSTICS
