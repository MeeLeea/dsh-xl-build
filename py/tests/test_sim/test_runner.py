from __future__ import annotations

import json
import sys
from pathlib import Path

import pytest

from xl_sim import cpp, runner
from xl_sim.process import ProcessResult


def test_check_reads_late_diagnostic_from_full_log_not_preview(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    project = tmp_path / "project"
    project.mkdir()
    source = project / "main.cpp"
    source.write_text("int main() { return 0; }\n", encoding="utf-8")
    real_run_command = runner.run_command
    captured = {}

    def late_error(command, **kwargs):
        code = (
            "import sys; "
            "sys.stdout.write('x' * 8192 + '\\n'); "
            "sys.stdout.write('main.cpp:17:3: error: late failure\\n'); "
            "sys.exit(1)"
        )
        result = real_run_command([sys.executable, "-c", code], **kwargs)
        captured["process"] = result
        return result

    monkeypatch.setattr(runner, "run_command", late_error)
    result = runner.check(
        "cpp",
        str(project),
        str(source),
        out=tmp_path / "check",
        output_max_bytes=64,
        settings={"cppCompiler": sys.executable},
    )

    process = captured["process"]
    assert process.output_truncated
    assert "late failure" not in process.output
    assert result["status"] == "failed"
    assert len(result["diagnostics"]) == 1
    assert result["diagnostics"][0]["line"] == 17
    assert result["diagnostics"][0]["message"] == "late failure"
    assert "late failure" in (tmp_path / "check" / "logs" / "check.log").read_text(encoding="utf-8")


def test_run_state_tracks_all_phases(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    project = tmp_path / "project"
    project.mkdir()
    (project / "main.cpp").write_text("int main() { return 0; }\n", encoding="utf-8")
    settings = {"tool": "cpp", "project": str(project)}
    states = []
    real_write_json = runner.write_json

    def record_state(path: Path, value) -> None:
        if path.name == "run_state.json":
            states.append(value["status"])
        real_write_json(path, value)

    def compile(ctx):
        log = ctx.out / "logs" / "compile.log"
        log.parent.mkdir(parents=True, exist_ok=True)
        log.write_text("", encoding="utf-8")
        return ProcessResult(0, 1, "", False), {}

    def simulate(ctx, data):
        log = ctx.out / "logs" / "simulate.log"
        log.write_text("1 passed\n", encoding="utf-8")
        return ProcessResult(0, 1, "1 passed\n", False)

    monkeypatch.setattr(runner, "write_json", record_state)
    monkeypatch.setattr(cpp, "compile", compile)
    monkeypatch.setattr(cpp, "simulate", simulate)
    result = runner.execute(settings, tmp_path / "out")

    assert result["status"] == "passed"
    assert states == ["queued", "compiling", "simulating", "passed"]


def test_cancel_marker_before_first_state_aborts_startup(tmp_path: Path) -> None:
    project = tmp_path / "project"
    project.mkdir()
    (project / "main.cpp").write_text("int main() { return 0; }\n", encoding="utf-8")
    out = tmp_path / "out"
    out.mkdir()
    (out / "cancel.requested").write_text("stop\n", encoding="utf-8")

    result = runner.execute({"tool": "cpp", "project": str(project)}, out)

    assert result["status"] == "aborted"
    state = json.loads((out / "run_state.json").read_text(encoding="utf-8"))
    assert state["status"] == "aborted"
