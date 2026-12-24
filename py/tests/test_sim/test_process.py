from __future__ import annotations

import os
import signal
import sys
import threading
import time
from pathlib import Path

import pytest

from xl_sim.process import run_command


def test_full_log_and_capped_preview(tmp_path: Path) -> None:
    result = run_command(
        [sys.executable, "-c", "print('x' * 5000)"],
        log_path=tmp_path / "output.log",
        cwd=tmp_path,
        timeout_ms=10_000,
        output_max_bytes=100,
    )
    assert result.exit_code == 0
    assert result.output == "x" * 100
    assert result.output_truncated
    assert len((tmp_path / "output.log").read_text(encoding="utf-8")) > 5000


def test_timeout_terminates_process(tmp_path: Path) -> None:
    result = run_command(
        [sys.executable, "-c", "import time; time.sleep(30)"],
        log_path=tmp_path / "timeout.log",
        cwd=tmp_path,
        timeout_ms=150,
    )
    assert result.timed_out
    assert result.exit_code != 0
    assert result.duration_ms < 10_000


def test_cancel_marker_terminates_process(tmp_path: Path) -> None:
    marker = tmp_path / "cancel.requested"
    marker.write_text("stop\n", encoding="utf-8")
    result = run_command(
        [sys.executable, "-c", "import time; time.sleep(30)"],
        log_path=tmp_path / "cancel.log",
        cwd=tmp_path,
        timeout_ms=10_000,
        cancel_file=marker,
    )
    assert result.cancelled
    assert not result.timed_out
    assert result.duration_ms < 10_000


def _process_is_running(pid: int) -> bool:
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    # An already-reparented zombie cannot execute or hold a pipe anymore.
    stat_path = Path("/proc") / str(pid) / "stat"
    try:
        if stat_path.read_text(encoding="utf-8").rsplit(")", 1)[1].strip().startswith("Z"):
            return False
    except OSError:
        pass
    return True


@pytest.mark.skipif(os.name == "nt", reason="POSIX process-group regression")
@pytest.mark.parametrize("mode", ["timeout", "cancel"])
def test_posix_escalates_sigterm_to_sigkill_for_descendants(
    tmp_path: Path, mode: str
) -> None:
    pid_file = tmp_path / "pids.txt"
    marker = tmp_path / "cancel.requested"
    log_path = tmp_path / (mode + ".log")
    script = (
        "import os, signal, subprocess, sys, time\n"
        "child = subprocess.Popen([sys.executable, '-c', "
        '"import signal,time;signal.signal(signal.SIGTERM,signal.SIG_IGN);time.sleep(60)"])\n'
        "with open(sys.argv[1], 'w') as stream:\n"
        "    stream.write('%d %d' % (os.getpid(), child.pid))\n"
        "time.sleep(60)\n"
    )
    watcher = None
    if mode == "cancel":
        def cancel_after_descendant_starts() -> None:
            deadline = time.monotonic() + 5
            while time.monotonic() < deadline:
                try:
                    if len(pid_file.read_text(encoding="utf-8").split()) == 2:
                        break
                except OSError:
                    pass
                time.sleep(0.02)
            marker.write_text("stop\n", encoding="utf-8")

        watcher = threading.Thread(target=cancel_after_descendant_starts, daemon=True)
        watcher.start()

    result = run_command(
        [sys.executable, "-c", script, str(pid_file)],
        log_path=log_path,
        cwd=tmp_path,
        timeout_ms=2_000 if mode == "timeout" else 10_000,
        cancel_file=marker if mode == "cancel" else None,
    )
    if watcher is not None:
        watcher.join(timeout=1)
    parent_pid, child_pid = [int(value) for value in pid_file.read_text(encoding="utf-8").split()]
    pids = [parent_pid, child_pid]
    try:
        deadline = time.monotonic() + 3
        while any(_process_is_running(pid) for pid in pids) and time.monotonic() < deadline:
            time.sleep(0.05)
        assert not any(_process_is_running(pid) for pid in pids)
    finally:
        for pid in pids:
            if _process_is_running(pid):
                os.kill(pid, signal.SIGKILL)
    assert result.timed_out == (mode == "timeout")
    assert result.cancelled == (mode == "cancel")
