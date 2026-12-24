# PyInstaller spec for the standalone xl_sim executable.

from PyInstaller.utils.hooks import collect_submodules
from pathlib import Path

root = Path(SPECPATH).resolve().parent

hiddenimports = [
    "xl_sim.context",
    "xl_sim.discovery",
    "xl_sim.diagnostics",
    "xl_sim.process",
    "xl_sim.runner",
    "xl_sim.verilog",
    "xl_sim.cpp",
    "xl_sim.systemc",
]
hiddenimports += collect_submodules("xl_build")

a = Analysis(
    [str(root / "py" / "xl_sim" / "__main__.py")],
    pathex=[str(root / "py")],
    binaries=[],
    datas=[],
    hiddenimports=hiddenimports,
    hookspath=[],
    hooksconfig={},
    runtime_hooks=[],
    excludes=[],
    noarchive=False,
)
pyz = PYZ(a.pure)

exe = EXE(
    pyz,
    a.scripts,
    a.binaries,
    a.datas,
    [],
    name="xl-sim",
    debug=False,
    bootloader_ignore_signals=False,
    strip=False,
    upx=False,
    console=True,
    disable_windowed_traceback=False,
    argv_emulation=False,
    target_arch=None,
    codesign_identity=None,
    entitlements_file=None,
)
