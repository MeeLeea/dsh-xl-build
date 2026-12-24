from __future__ import annotations

import json
import os
import subprocess
import sys
from pathlib import Path
from typing import Any, Dict, Optional

import pytest

ROOT = Path(__file__).resolve().parents[3]
PY = ROOT / "py"
if str(PY) not in sys.path:
    sys.path.insert(0, str(PY))


@pytest.fixture
def verilog_project(tmp_path: Path) -> Path:
    project = tmp_path / "project"
    project.mkdir()
    (project / "adder.sv").write_text(
        "module adder(input logic [7:0] a, b, output logic [8:0] y);\n"
        "  always_comb y = a + b;\n"
        "endmodule\n",
        encoding="utf-8",
    )
    (project / "adder_tb.sv").write_text(
        "module adder_tb;\n"
        "  logic [7:0] a, b; logic [8:0] y;\n"
        "  adder dut(.a(a), .b(b), .y(y));\n"
        "  initial begin\n"
        '    $dumpfile("wave.vcd"); $dumpvars(0, adder_tb);\n'
        "    a = 12; b = 30; #10;\n"
        '    if (y !== 42) $fatal(1, "unexpected sum");\n'
        '    $display("1 passed"); $finish;\n'
        "  end\n"
        "endmodule\n",
        encoding="utf-8",
    )
    return project


@pytest.fixture
def invoke_cli():
    def invoke(*arguments: str, env: Optional[Dict[str, str]] = None, timeout: int = 90):
        child_env = os.environ.copy()
        child_env["PYTHONPATH"] = str(PY) + os.pathsep + child_env.get("PYTHONPATH", "")
        if env:
            child_env.update(env)
        process = subprocess.run(
            [sys.executable, "-m", "xl_sim", *arguments],
            cwd=str(ROOT),
            env=child_env,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=timeout,
            check=False,
        )
        lines = process.stdout.strip().splitlines()
        assert lines, "CLI stdout must contain a JSON result; stderr=" + process.stderr
        result: Dict[str, Any] = json.loads(lines[-1])
        return process, result

    return invoke


def write_settings(path: Path, settings: Dict[str, Any]) -> Path:
    path.write_text(json.dumps(settings), encoding="utf-8")
    return path
