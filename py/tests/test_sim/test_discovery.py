from __future__ import annotations

import os
import subprocess
from pathlib import Path

import pytest

from xl_sim.common import SimError, canonical_key
from xl_sim.discovery import (
    detect_verilog_top,
    discover,
    include_directories,
    project_root,
    source_files,
)


def test_discovery_skips_generated_directories_and_detects_top(tmp_path: Path) -> None:
    project = tmp_path / "project"
    (project / "src").mkdir(parents=True)
    (project / "include").mkdir()
    (project / ".git").mkdir()
    (project / "node_modules").mkdir()
    (project / "src" / "dut.v").write_text("module dut; endmodule\n", encoding="utf-8")
    (project / "src" / "tb.v").write_text(
        "module tb; dut u_dut(); endmodule\n", encoding="utf-8"
    )
    (project / "include" / "defs.vh").write_text("`define VALUE 1\n", encoding="utf-8")
    (project / "main.cpp").write_text("int main() { return 0; }\n", encoding="utf-8")
    (project / ".git" / "ignored.v").write_text("module ignored; endmodule\n", encoding="utf-8")
    (project / "node_modules" / "ignored.cpp").write_text("bad\n", encoding="utf-8")

    result = discover(project)

    assert result["tools"] == ["verilog", "cpp"]
    assert result["top"]["verilog"] == "tb"
    assert {entry["path"] for entry in result["entries"]} == {
        "include/defs.vh",
        "main.cpp",
        "src/dut.v",
        "src/tb.v",
    }
    assert all(entry["included"] for entry in result["entries"])
    assert include_directories(project) == sorted(
        [project, project / "include", project / "src"], key=lambda path: path.as_posix()
    )


def test_manifest_selection_supports_included_and_rejects_escape(tmp_path: Path) -> None:
    project = tmp_path / "project"
    project.mkdir()
    (project / "a.v").write_text("module a; endmodule\n", encoding="utf-8")
    (project / "b.v").write_text("module b; endmodule\n", encoding="utf-8")
    outside = tmp_path / "outside.v"
    outside.write_text("module outside; endmodule\n", encoding="utf-8")

    selected = source_files(
        project,
        "verilog",
        [{"path": "a.v", "included": True}, {"path": "b.v", "included": False}],
    )
    assert selected == [(project / "a.v").resolve()]
    with pytest.raises(SimError, match="工程根内"):
        source_files(project, "verilog", [str(outside)])
    with pytest.raises(SimError, match="不存在"):
        project_root(str(tmp_path / "missing"))


def test_discovery_entry_limit_has_actionable_error(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    project = tmp_path / "project"
    project.mkdir()
    for index in range(3):
        (project / ("%d.v" % index)).write_text("module m%d; endmodule\n" % index, encoding="utf-8")
    monkeypatch.setattr("xl_sim.discovery.MAX_PROJECT_FILES", 2)
    with pytest.raises(SimError, match="2000|2"):
        discover(project)


def test_ambiguous_top_is_explicit_null(tmp_path: Path) -> None:
    first = tmp_path / "first.v"
    second = tmp_path / "second.v"
    first.write_text("module first; endmodule\n", encoding="utf-8")
    second.write_text("module second; endmodule\n", encoding="utf-8")
    assert detect_verilog_top([first, second]) is None


def test_manifest_paths_use_slashes_and_windows_casefold(tmp_path: Path) -> None:
    project = tmp_path / "Project"
    (project / "Sub").mkdir(parents=True)
    source = project / "Sub" / "Top.V"
    source.write_text("module Top; endmodule\n", encoding="utf-8")
    key = canonical_key(source, project)
    assert "\\" not in key
    assert key == ("sub/top.v" if os.name == "nt" else "Sub/Top.V")


def test_discovery_rejects_file_symlink_escaping_project(tmp_path: Path) -> None:
    project = tmp_path / "project"
    project.mkdir()
    outside = tmp_path / "outside.v"
    outside.write_text("module outside; endmodule\n", encoding="utf-8")
    link = project / "escape.v"
    try:
        link.symlink_to(outside)
    except (OSError, NotImplementedError) as exc:
        pytest.skip("file symlinks are unavailable: %s" % exc)

    with pytest.raises(SimError, match="工程根内"):
        source_files(project, "verilog", ["escape.v"])
    with pytest.raises(SimError, match="工程根内"):
        discover(project)


def test_discovery_rejects_directory_link_escaping_project(tmp_path: Path) -> None:
    project = tmp_path / "project"
    project.mkdir()
    outside = tmp_path / "outside"
    outside.mkdir()
    (outside / "escape.v").write_text("module outside; endmodule\n", encoding="utf-8")
    try:
        (project / "linked").symlink_to(outside, target_is_directory=True)
    except (OSError, NotImplementedError) as exc:
        if os.name != "nt":
            pytest.skip("directory symlinks are unavailable: %s" % exc)
        # Windows directory junctions need no special privilege and exercise
        # the same resolved-path escape guard.
        linked = subprocess.run(
            ["cmd", "/c", "mklink", "/J", str(project / "linked"), str(outside)],
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            text=True,
            check=False,
        )
        if linked.returncode != 0:
            pytest.skip("directory links are unavailable: %s" % linked.stdout)

    with pytest.raises(SimError, match="工程根内"):
        discover(project)
