from __future__ import annotations

import json
from pathlib import Path

import pytest

from conftest import write_settings
from xl_sim.runner import cancel


def test_inspect_prints_plan_without_executing(invoke_cli, verilog_project: Path, tmp_path: Path) -> None:
    settings = write_settings(
        tmp_path / "settings.json",
        {
            "tool": "verilog",
            "project": str(verilog_project),
            "iverilog": "iverilog-not-run",
            "durationNs": 25,
        },
    )
    out = tmp_path / "planned-out"
    process, result = invoke_cli("inspect", "--settings", str(settings), "--out", str(out))
    assert process.returncode == 0
    assert result["top"] == "adder_tb"
    assert result["durationNs"] == "25"
    assert result["commands"]["compile"][0] == "iverilog-not-run"
    assert "-g2012" in result["commands"]["compile"]
    assert result["commands"]["vcd"] == "wave.vcd"
    assert not out.exists()


def test_discover_is_read_only(invoke_cli, verilog_project: Path) -> None:
    before = {path.name: path.read_bytes() for path in verilog_project.iterdir()}
    process, result = invoke_cli("discover", "--project", str(verilog_project))
    assert process.returncode == 0
    assert result["tools"] == ["verilog"]
    assert result["top"]["verilog"] == "adder_tb"
    assert before == {path.name: path.read_bytes() for path in verilog_project.iterdir()}


def test_missing_tool_is_actionable_json(invoke_cli, verilog_project: Path, tmp_path: Path) -> None:
    settings = write_settings(
        tmp_path / "settings.json",
        {
            "tool": "verilog",
            "project": str(verilog_project),
            "iverilog": str(tmp_path / "definitely-missing-iverilog.exe"),
        },
    )
    process, result = invoke_cli("run", "--settings", str(settings), "--out", str(tmp_path / "out"))
    assert process.returncode == 2
    assert len(process.stdout.strip().splitlines()) == 1
    assert result["status"] == "error"
    assert "未找到" in result["error"]
    assert result["phases"][-1]["name"] == "report"
    assert (tmp_path / "out" / "result.json").is_file()


def test_check_override_flag_and_missing_tool(invoke_cli, verilog_project: Path, tmp_path: Path) -> None:
    process, result = invoke_cli(
        "check",
        "--tool",
        "verilog",
        "--project",
        str(verilog_project),
        "--file",
        str(verilog_project / "adder.sv"),
        "--out",
        str(tmp_path / "check"),
        "--iverilog",
        str(tmp_path / "missing.exe"),
    )
    assert process.returncode == 2
    assert result["status"] == "error"
    assert "未找到" in result["error"]


def test_invalid_settings_still_return_result_json(invoke_cli, tmp_path: Path) -> None:
    settings = write_settings(tmp_path / "settings.json", {"tool": "cpp", "project": str(tmp_path)})
    process, result = invoke_cli("run", "--settings", str(settings), "--out", str(tmp_path / "out"))
    assert process.returncode == 2
    assert result["status"] == "error"
    assert "没有可编译源文件" in result["error"]
    assert json.loads((tmp_path / "out" / "result.json").read_text(encoding="utf-8")) == result


def test_cancel_before_first_state_writes_marker(tmp_path: Path) -> None:
    out = tmp_path / "job"
    out.mkdir()
    result = cancel(out)
    assert result["status"] == "cancelling"
    assert result["pid"] is None
    assert (out / "cancel.requested").is_file()


@pytest.mark.parametrize("status", ["queued", "compiling", "simulating", "running"])
def test_cancel_marks_every_active_state(tmp_path: Path, status: str) -> None:
    out = tmp_path / "job"
    out.mkdir()
    (out / "run_state.json").write_text(
        json.dumps({"status": status, "pid": 123}), encoding="utf-8"
    )
    result = cancel(out)
    assert result["status"] == "cancelling"
    assert result["pid"] == 123
    assert (out / "cancel.requested").is_file()


def test_cancel_terminal_state_does_not_create_marker(tmp_path: Path) -> None:
    out = tmp_path / "job"
    out.mkdir()
    (out / "run_state.json").write_text(json.dumps({"status": "passed"}), encoding="utf-8")
    assert cancel(out)["status"] == "passed"
    assert not (out / "cancel.requested").exists()


def test_run_manual_overrides_do_not_require_tool_for_inspect(
    invoke_cli, verilog_project: Path, tmp_path: Path
) -> None:
    settings = write_settings(
        tmp_path / "settings.json",
        {"tool": "verilog", "project": str(verilog_project), "iverilog": "unused"},
    )
    process, result = invoke_cli(
        "run_plan",
        "--settings",
        str(settings),
        "--out",
        str(tmp_path / "out"),
        "--top",
        "adder_tb",
        "--files",
        "adder.sv,adder_tb.sv",
        "--duration",
        "15",
    )
    assert process.returncode == 0
    assert result["top"] == "adder_tb"
    assert result["durationNs"] == "15"
    assert result["files"] == ["adder.sv", "adder_tb.sv"]
