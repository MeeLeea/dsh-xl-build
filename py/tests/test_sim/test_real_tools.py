from __future__ import annotations

import os
import shutil
from pathlib import Path

import pytest

from conftest import write_settings

IVERILOG = shutil.which("iverilog")
VVP = shutil.which("vvp")
GPP = shutil.which("g++")
CMAKE = shutil.which("cmake")
SYSTEMC_HOME = os.environ.get("SYSTEMC_HOME")

requires_icarus = pytest.mark.skipif(
    not IVERILOG or not VVP, reason="Icarus Verilog (iverilog + vvp) is not installed on PATH"
)
requires_gpp = pytest.mark.skipif(not GPP, reason="g++ is not installed on PATH")
requires_systemc = pytest.mark.skipif(
    not GPP or not SYSTEMC_HOME or not Path(SYSTEMC_HOME or "").is_dir(),
    reason="g++ and a valid SYSTEMC_HOME are required",
)
requires_systemc_cmake = pytest.mark.skipif(
    not GPP or not CMAKE or not SYSTEMC_HOME or not Path(SYSTEMC_HOME or "").is_dir(),
    reason="g++, CMake, and a valid SYSTEMC_HOME are required",
)

SYSTEMC_SOURCE = r"""#include <systemc>
#include <iostream>
int sc_main(int, char**) {
  sc_core::sc_signal<int> value;
  sc_core::sc_trace_file* trace = sc_core::sc_create_vcd_trace_file("wave");
  sc_core::sc_trace(trace, value, "value");
  value = 42;
  sc_core::sc_start(1, sc_core::SC_NS);
  if (value.read() != 42) SC_REPORT_ERROR("tb", "unexpected value");
  sc_core::sc_close_vcd_trace_file(trace);
  std::cout << "1 passed\n";
  return 0;
}
"""


def _run(invoke_cli, tool: str, project: Path, out: Path, settings=None, **extra):
    configuration = {"tool": tool, "project": str(project)}
    configuration.update(extra)
    settings_path = write_settings(settings or project.parent / (tool + "-settings.json"), configuration)
    return invoke_cli("run", "--settings", str(settings_path), "--out", str(out))


@requires_icarus
def test_real_verilog_three_phases_and_vcd(invoke_cli, verilog_project: Path, tmp_path: Path) -> None:
    out = tmp_path / "verilog-out"
    process, result = _run(
        invoke_cli,
        "verilog",
        verilog_project,
        out,
        settings=tmp_path / "verilog-settings.json",
        iverilog=IVERILOG,
    )
    assert process.returncode == 0, process.stdout + process.stderr
    assert result["status"] == "passed"
    assert [phase["name"] for phase in result["phases"]] == ["compile", "simulate", "report"]
    assert all(phase["exitCode"] == 0 for phase in result["phases"])
    assert (out / "sim.vvp").stat().st_size > 0
    assert "$var" in (out / "wave.vcd").read_text(encoding="utf-8", errors="ignore")
    assert any(item["path"] == "wave.vcd" and item["bytes"] > 0 for item in result["artifacts"])
    assert result["summary"]["failed"] == 0
    assert len(process.stdout.strip().splitlines()) == 1
    compile_log = (out / "logs" / "compile.log").read_text(encoding="utf-8")
    assert "iverilog" in compile_log.lower()
    assert " -vcd" not in compile_log


@requires_icarus
def test_real_verilog_compile_failure_returns_diagnostics(invoke_cli, tmp_path: Path) -> None:
    project = tmp_path / "bad-verilog"
    project.mkdir()
    (project / "bad.v").write_text("module bad; this is not verilog; endmodule\n", encoding="utf-8")
    process, result = _run(
        invoke_cli,
        "verilog",
        project,
        tmp_path / "bad-out",
        settings=tmp_path / "bad-settings.json",
        iverilog=IVERILOG,
    )
    assert process.returncode == 1
    assert result["status"] == "failed"
    assert result["phases"][0]["name"] == "compile"
    assert result["phases"][0]["exitCode"] != 0
    assert result["diagnostics"]
    assert any(item["severity"] == "error" for item in result["diagnostics"])
    assert (tmp_path / "bad-out" / "logs" / "compile.log").is_file()


@requires_icarus
def test_real_check_unknown_module_guidance(invoke_cli, tmp_path: Path) -> None:
    project = tmp_path / "check-verilog"
    project.mkdir()
    (project / "tb.v").write_text(
        "module tb; missing_module dut(); endmodule\n", encoding="utf-8"
    )
    process, result = invoke_cli(
        "check",
        "--tool",
        "verilog",
        "--project",
        str(project),
        "--file",
        str(project / "tb.v"),
        "--out",
        str(tmp_path / "check-out"),
        "--iverilog",
        str(IVERILOG),
    )
    assert process.returncode == 1
    assert result["status"] == "failed"
    assert not result["ok"]
    assert any(item.get("code") == "unknown-module-type" for item in result["diagnostics"])
    assert "多文件设计请直接运行完整仿真" in result["diagnostics"][0]["message"]
    assert (tmp_path / "check-out" / "logs" / "check.log").is_file()


@requires_icarus
def test_real_verilog_does_not_fabricate_vcd(invoke_cli, tmp_path: Path) -> None:
    project = tmp_path / "no-vcd"
    project.mkdir()
    (project / "tb.v").write_text(
        "module tb; initial begin $display(\"1 passed\"); $finish; end endmodule\n",
        encoding="utf-8",
    )
    process, result = _run(
        invoke_cli,
        "verilog",
        project,
        tmp_path / "no-vcd-out",
        settings=tmp_path / "no-vcd-settings.json",
        iverilog=IVERILOG,
    )
    assert process.returncode == 0
    assert result["status"] == "passed"
    assert not list((tmp_path / "no-vcd-out").rglob("*.vcd"))
    assert any(item.get("code") == "vcd-missing" for item in result["diagnostics"])


@requires_gpp
def test_real_cpp_compile_execute_and_check(invoke_cli, tmp_path: Path) -> None:
    project = tmp_path / "cpp-project"
    (project / "include").mkdir(parents=True)
    (project / "include" / "answer.hpp").write_text(
        "#pragma once\ninline int answer() { return 42; }\n", encoding="utf-8"
    )
    (project / "main.cpp").write_text(
        '#include "answer.hpp"\n#include <iostream>\n'
        'int main() { if (answer() != 42) return 1; std::cout << "1 passed\\n"; return 0; }\n',
        encoding="utf-8",
    )
    out = tmp_path / "cpp-out"
    process, result = _run(
        invoke_cli,
        "cpp",
        project,
        out,
        settings=tmp_path / "cpp-settings.json",
        cppCompiler=GPP,
    )
    assert process.returncode == 0, process.stdout + process.stderr
    assert result["status"] == "passed"
    assert result["summary"]["tests"] == 1
    assert result["summary"]["failed"] == 0
    assert any(item["kind"] == "executable" for item in result["artifacts"])

    check, checked = invoke_cli(
        "check",
        "--tool",
        "cpp",
        "--project",
        str(project),
        "--file",
        str(project / "main.cpp"),
        "--out",
        str(tmp_path / "cpp-check"),
        "--cpp-compiler",
        str(GPP),
    )
    assert check.returncode == 0, check.stdout + check.stderr
    assert checked["ok"]
    assert checked["status"] == "passed"


@requires_gpp
def test_real_zero_exit_with_failed_report_is_not_passed(invoke_cli, tmp_path: Path) -> None:
    project = tmp_path / "failed-report"
    project.mkdir()
    (project / "main.cpp").write_text(
        '#include <iostream>\nint main() { std::cout << "0 passed, 1 failed\\n"; return 0; }\n',
        encoding="utf-8",
    )
    process, result = _run(
        invoke_cli,
        "cpp",
        project,
        tmp_path / "failed-report-out",
        settings=tmp_path / "failed-report-settings.json",
        cppCompiler=GPP,
    )
    assert process.returncode == 1
    assert result["status"] == "failed"
    assert result["summary"]["tests"] == 1
    assert result["summary"]["failed"] == 1


@requires_systemc
def test_real_systemc_direct_fallback(invoke_cli, tmp_path: Path) -> None:
    project = tmp_path / "systemc-direct"
    project.mkdir()
    (project / "main.cpp").write_text(SYSTEMC_SOURCE, encoding="utf-8")
    out = tmp_path / "systemc-direct-out"
    process, result = _run(
        invoke_cli,
        "systemc",
        project,
        out,
        settings=tmp_path / "systemc-direct-settings.json",
        cppCompiler=GPP,
        systemcHome=SYSTEMC_HOME,
    )
    assert process.returncode == 0, process.stdout + process.stderr
    assert result["status"] == "passed"
    assert (out / "wave.vcd").is_file()
    assert "无 CMakeLists.txt" in (out / "run_plan.json").read_text(encoding="utf-8")


@requires_systemc_cmake
def test_real_systemc_cmake_primary_path(invoke_cli, tmp_path: Path) -> None:
    project = tmp_path / "systemc-cmake"
    project.mkdir()
    (project / "main.cpp").write_text(SYSTEMC_SOURCE, encoding="utf-8")
    (project / "CMakeLists.txt").write_text(
        "cmake_minimum_required(VERSION 3.16)\n"
        "project(xl_sim_systemc_test LANGUAGES CXX)\n"
        "find_package(SystemCLanguage CONFIG REQUIRED PATHS "
        '"${SYSTEMC_HOME}/lib/cmake/SystemCLanguage" NO_DEFAULT_PATH)\n'
        "add_executable(sim main.cpp)\n"
        "target_link_libraries(sim PRIVATE SystemC::systemc)\n"
        "target_compile_features(sim PRIVATE cxx_std_17)\n",
        encoding="utf-8",
    )
    out = tmp_path / "systemc-cmake-out"
    process, result = _run(
        invoke_cli,
        "systemc",
        project,
        out,
        settings=tmp_path / "systemc-cmake-settings.json",
        cppCompiler=str(tmp_path / "cmake-must-not-resolve-this-g++.exe"),
        systemcCommand=CMAKE,
        systemcHome=SYSTEMC_HOME,
    )
    assert process.returncode == 0, process.stdout + process.stderr
    assert result["status"] == "passed"
    assert (out / "build").is_dir()
    assert (out / "wave.vcd").is_file()
    plan = (out / "run_plan.json").read_text(encoding="utf-8")
    assert '"--build"' in plan
    assert "g++ + SYSTEMC_HOME 直接构建" not in plan
