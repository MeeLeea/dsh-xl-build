from __future__ import annotations

from pathlib import Path

from xl_sim.diagnostics import parse_diagnostics


def test_iverilog_unknown_module_is_actionable_and_normalizes_column(tmp_path: Path) -> None:
    project = tmp_path / "project"
    project.mkdir()
    output = str(project / "tb.v") + ":3: error: Unknown module type: missing\n"
    diagnostics, truncated = parse_diagnostics(output, project)
    assert not truncated
    assert len(diagnostics) == 1
    item = diagnostics[0]
    assert item["file"].endswith("tb.v")
    assert item["line"] == 3
    assert item["column"] == 0
    assert item["severity"] == "error"
    assert item["code"] == "unknown-module-type"
    assert "多文件设计请直接运行完整仿真" in item["message"]


def test_gcc_severity_location_and_note_mapping(tmp_path: Path) -> None:
    project = tmp_path / "project"
    project.mkdir()
    output = (
        "main.cpp:7:4: error: expected ';'\n"
        "main.cpp:6:1: note: to match this '{'\n"
        "main.cpp:9: fatal error: missing.h: No such file\n"
        "random build output\n"
    )
    diagnostics, _ = parse_diagnostics(output, project)
    assert [item["severity"] for item in diagnostics] == ["error", "info", "error"]
    assert diagnostics[0]["column"] == 4
    assert diagnostics[1]["column"] == 0
    assert all(item["file"].endswith("main.cpp") for item in diagnostics)


def test_diagnostic_count_and_message_limits(tmp_path: Path) -> None:
    output = "".join("bad.v:%d: error: %s\n" % (index, "x" * 600) for index in range(105))
    diagnostics, truncated = parse_diagnostics(output, tmp_path)
    assert len(diagnostics) == 100
    assert truncated
    assert all(len(item["message"]) == 500 for item in diagnostics)
    assert all(item["messageTruncated"] for item in diagnostics)


def test_plain_simulation_output_is_not_a_compiler_diagnostic(tmp_path: Path) -> None:
    diagnostics, truncated = parse_diagnostics("adder passed\n1 tests completed\n", tmp_path)
    assert diagnostics == []
    assert not truncated
