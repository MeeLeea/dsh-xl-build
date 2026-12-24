"""Read-only project discovery and source selection."""

from __future__ import annotations

import os
import re
from pathlib import Path
from typing import Any, Dict, List, Optional, Sequence, Tuple

from .common import SimError, canonical_key

MAX_PROJECT_FILES = 2000
VERILOG_SOURCES = {".v", ".sv"}
VERILOG_HEADERS = {".vh", ".svh"}
CPP_SOURCES = {".cpp", ".cc", ".cxx", ".c++", ".C"}
CPP_HEADERS = {".h", ".hh", ".hpp", ".hxx"}
SKIPPED_DIRECTORIES = {".git", ".dsh", "node_modules", "__pycache__", ".pytest_cache"}
_MODULE = re.compile(r"\bmodule\s+([A-Za-z_][A-Za-z0-9_$]*)", re.MULTILINE)
_INSTANCE = re.compile(r"\b([A-Za-z_][A-Za-z0-9_$]*)\s+(?:#\s*\([^;]*?\)\s*)?([A-Za-z_][A-Za-z0-9_$]*)\s*\(", re.DOTALL)


def project_root(value: Any) -> Path:
    if not isinstance(value, str) or not value.strip():
        raise SimError("settings.project 必须是工程目录")
    root = Path(value).expanduser().resolve()
    if not root.is_dir():
        raise SimError("工程目录不存在: %s；请重新导入有效目录" % root)
    return root


def _entry(path: Path, root: Path) -> Dict[str, Any]:
    suffix = path.suffix
    if suffix in VERILOG_SOURCES or suffix in VERILOG_HEADERS:
        kind = "verilog"
    elif suffix in CPP_SOURCES or suffix in CPP_HEADERS:
        kind = "cpp"
    elif path.name == "CMakeLists.txt":
        kind = "cmake"
    else:
        kind = "other"
    return {
        "path": canonical_key(path, root),
        "kind": kind,
        "included": True,
        "size": path.stat().st_size,
    }


def _inside_project(path: Path, root: Path, raw: Any) -> Path:
    resolved = path.resolve()
    try:
        resolved.relative_to(root)
    except ValueError:
        raise SimError("工程文件或符号链接必须位于工程根内: %s" % raw)
    return resolved


def scan_project(root: Path) -> List[Dict[str, Any]]:
    entries: List[Dict[str, Any]] = []
    for current, directories, files in os.walk(str(root)):
        kept_directories = []
        for name in sorted(directories):
            if name in SKIPPED_DIRECTORIES or name.startswith("."):
                continue
            _inside_project(Path(current) / name, root, name)
            kept_directories.append(name)
        directories[:] = kept_directories
        for name in sorted(files):
            path = Path(current) / name
            path = _inside_project(path, root, name)
            if path.suffix not in VERILOG_SOURCES | VERILOG_HEADERS | CPP_SOURCES | CPP_HEADERS and name != "CMakeLists.txt":
                continue
            entries.append(_entry(path, root))
            if len(entries) > MAX_PROJECT_FILES:
                raise SimError("工程文件超过 %d 条上限；请缩小工程目录" % MAX_PROJECT_FILES)
    return entries


def _absolute_entry(root: Path, entry: Dict[str, Any]) -> Path:
    return _inside_project(root / entry["path"], root, entry["path"])


def discover(root: Path) -> Dict[str, Any]:
    entries = scan_project(root)
    verilog: List[Path] = []
    cpp: List[Path] = []
    has_cmake = False
    systemc = False
    for entry in entries:
        path = _absolute_entry(root, entry)
        if path.suffix in VERILOG_SOURCES:
            verilog.append(path)
        if path.suffix in CPP_SOURCES:
            cpp.append(path)
        if path.name == "CMakeLists.txt":
            has_cmake = True
        if path.suffix in CPP_SOURCES | CPP_HEADERS or path.name == "CMakeLists.txt":
            try:
                sample = path.read_text(encoding="utf-8", errors="ignore")
            except OSError:
                sample = ""
            if re.search(r"\bsc_main\b|\bSC_MODULE\b|#\s*include\s*[<\"]systemc", sample):
                systemc = True
    tools: List[str] = []
    if verilog:
        tools.append("verilog")
    if cpp:
        tools.append("cpp")
    if systemc or (has_cmake and os.environ.get("SYSTEMC_HOME")):
        tools.append("systemc")
    return {
        "project": str(root),
        "entries": entries,
        "tools": tools,
        "top": {"verilog": detect_verilog_top(verilog)},
        "limits": {"entries": MAX_PROJECT_FILES},
    }


def _entry_path(root: Path, value: Any) -> Tuple[Path, bool]:
    included = True
    raw = value
    if isinstance(value, dict):
        raw = value.get("path", value.get("file"))
        included = value.get("included", True) is not False
    if not isinstance(raw, str) or not raw:
        raise SimError("files 条目必须是路径字符串或含 path 的对象")
    path = Path(raw)
    if not path.is_absolute():
        path = root / path
    path = path.resolve()
    try:
        path.relative_to(root)
    except ValueError:
        raise SimError("仿真文件必须位于工程根内: %s" % raw)
    if not path.is_file():
        raise SimError("仿真文件不存在: %s" % path)
    return path, included


def selected_entries(root: Path, files: Any = None) -> List[Dict[str, Any]]:
    if files is None:
        return scan_project(root)
    if not isinstance(files, (list, tuple)):
        raise SimError("settings.files 必须是数组")
    result: List[Dict[str, Any]] = []
    for value in files:
        path, included = _entry_path(root, value)
        if included:
            result.append(_entry(path, root))
    return result


def source_files(root: Path, tool: str, files: Any = None) -> List[Path]:
    entries = selected_entries(root, files)
    extensions = VERILOG_SOURCES if tool == "verilog" else CPP_SOURCES
    paths: List[Path] = []
    seen = set()
    for entry in entries:
        path = _absolute_entry(root, entry)
        if path.suffix not in extensions:
            continue
        key = canonical_key(path)
        if key not in seen:
            paths.append(path)
            seen.add(key)
    if not paths:
        raise SimError("%s 没有可编译源文件；请检查 files/included 设置" % tool)
    return paths


def include_directories(root: Path, files: Any = None) -> List[Path]:
    directories = {root.resolve()}
    # Include paths come from the complete manifest, not only compilation units.
    for entry in scan_project(root):
        directories.add(_absolute_entry(root, entry).parent)
    return sorted(directories, key=lambda item: item.as_posix())


def detect_verilog_top(files: Sequence[Path]) -> Optional[str]:
    modules: List[Tuple[str, str]] = []
    instantiated = set()
    for path in files:
        try:
            text = path.read_text(encoding="utf-8", errors="ignore")
        except OSError:
            continue
        for match in _MODULE.finditer(text):
            modules.append((match.group(1), str(path)))
        for match in _INSTANCE.finditer(text):
            if match.group(1) not in {"module", "if", "for", "while", "always", "initial"}:
                instantiated.add(match.group(1))
    preferred = [
        name
        for name, _ in modules
        if name.startswith("tb_") or name.endswith("_tb") or name == "tb"
    ]
    if preferred:
        return preferred[0]
    roots = [name for name, _ in modules if name not in instantiated]
    if len(roots) == 1:
        return roots[0]
    return None


def resolve_check_file(root: Path, value: str) -> Path:
    path, _ = _entry_path(root, value)
    return path
