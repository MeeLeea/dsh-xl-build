from __future__ import annotations

import ast
from pathlib import Path


def test_sim_spec_declares_all_dynamic_backends() -> None:
    root = Path(__file__).resolve().parents[2]
    spec = root / "tools" / "xl-build.spec"
    tree = ast.parse(spec.read_text(encoding="utf-8"), filename=str(spec))
    source = spec.read_text(encoding="utf-8")
    for module in ("xl_sim.verilog", "xl_sim.cpp", "xl_sim.systemc", "xl_sim.runner"):
        assert '"%s"' % module in source
    assert "Analysis(" in source
    assert "collect_submodules(\"xl_build\")" in source
    assert isinstance(tree, ast.Module)


def test_sim_sources_remain_python_39_syntax_compatible() -> None:
    root = Path(__file__).resolve().parents[2]
    for path in (root / "py" / "xl_sim").glob("*.py"):
        ast.parse(path.read_text(encoding="utf-8"), filename=str(path), feature_version=(3, 9))
