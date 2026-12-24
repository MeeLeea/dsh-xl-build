from __future__ import annotations

import os
import stat
from pathlib import Path
from types import SimpleNamespace

import pytest

from xl_sim import systemc
from xl_sim.common import SimError
from xl_sim.context import load_context
from xl_sim.process import ProcessResult


def _executable(path: Path) -> Path:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text("test executable\n", encoding="utf-8")
    path.chmod(path.stat().st_mode | stat.S_IXUSR)
    return path


def test_cmake_executable_requires_a_unique_target(tmp_path: Path) -> None:
    extension = ".exe" if os.name == "nt" else ""
    sim = _executable(tmp_path / "build" / ("sim" + extension))
    helper = _executable(tmp_path / "build" / ("helper" + extension))
    os.utime(str(helper), (2_000_000_000, 2_000_000_000))
    ctx = SimpleNamespace(out=tmp_path, settings={})

    with pytest.raises(SimError, match="无法唯一确定.*cmakeTarget"):
        systemc._find_executable(ctx)

    ctx.settings["cmakeTarget"] = "sim"
    assert systemc._find_executable(ctx) == sim

    ctx.settings["cmakeTarget"] = "custom-output-name"
    with pytest.raises(SimError, match="OUTPUT_NAME.*settings.executable"):
        systemc._find_executable(ctx)

    ctx.settings["executable"] = str(helper)
    assert systemc._find_executable(ctx) == helper


def test_cmake_compile_does_not_resolve_direct_cpp_compiler(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    project = tmp_path / "project"
    project.mkdir()
    (project / "main.cpp").write_text("int sc_main() { return 0; }\n", encoding="utf-8")
    (project / "CMakeLists.txt").write_text("project(test LANGUAGES CXX)\n", encoding="utf-8")
    home = tmp_path / "systemc-home"
    home.mkdir()
    out = tmp_path / "out"
    executable = _executable(out / "build" / ("sim.exe" if os.name == "nt" else "sim"))
    ctx = load_context(
        {
            "tool": "systemc",
            "project": str(project),
            "systemcHome": str(home),
            "cppCompiler": str(tmp_path / "must-not-resolve-g++"),
            "executable": str(executable),
        },
        out,
    )
    resolved_purposes = []

    def resolve(command: str, purpose: str) -> str:
        resolved_purposes.append(purpose)
        assert purpose != "cpp"
        return command

    def run(command, **kwargs) -> ProcessResult:
        return ProcessResult(exit_code=0, duration_ms=1, output="", output_truncated=False)

    monkeypatch.setattr(systemc, "resolve_tool", resolve)
    monkeypatch.setattr(systemc, "run_command", run)
    _, data = systemc.compile(ctx)

    assert resolved_purposes == ["cmake"]
    assert data["executable"] == str(executable)
