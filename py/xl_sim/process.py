"""Real subprocess execution with streaming logs, limits, timeout and cancel."""

from __future__ import annotations

import os
import signal
import subprocess
import threading
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Dict, List, Optional

from .common import DEFAULT_OUTPUT_MAX_BYTES, SimError, monotonic_ms


@dataclass
class ProcessResult:
    exit_code: int
    duration_ms: int
    output: str
    output_truncated: bool
    timed_out: bool = False
    cancelled: bool = False


def _terminate_tree(process: subprocess.Popen) -> None:
    if os.name == "nt":
        if process.poll() is not None:
            return
        subprocess.run(
            ["taskkill", "/PID", str(process.pid), "/T", "/F"],
            stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            check=False,
        )
    else:
        try:
            os.killpg(process.pid, signal.SIGTERM)
        except (OSError, AttributeError):
            try:
                process.terminate()
            except OSError:
                pass
        try:
            process.wait(timeout=2)
        except subprocess.TimeoutExpired:
            pass
        # The leader may exit on TERM while a descendant ignores it. Always
        # escalate the whole session/group, not just the leader process.
        try:
            os.killpg(process.pid, signal.SIGKILL)
        except (OSError, AttributeError):
            pass
        if process.poll() is None:
            try:
                process.kill()
            except OSError:
                pass
        try:
            process.wait(timeout=2)
        except subprocess.TimeoutExpired:
            pass
        return
    try:
        process.wait(timeout=2)
    except subprocess.TimeoutExpired:
        process.kill()


def run_command(
    command: List[str],
    *,
    log_path: Path,
    cwd: Path,
    timeout_ms: int,
    env: Optional[Dict[str, str]] = None,
    cancel_file: Optional[Path] = None,
    output_max_bytes: int = DEFAULT_OUTPUT_MAX_BYTES,
    append: bool = False,
) -> ProcessResult:
    """Run without a shell, drain all output, and retain only a capped preview."""
    started = monotonic_ms()
    deadline = time.monotonic() + timeout_ms / 1000.0
    log_path.parent.mkdir(parents=True, exist_ok=True)
    captured = bytearray()
    capture_truncated = False
    timed_out = False
    cancelled = False
    creationflags = subprocess.CREATE_NEW_PROCESS_GROUP if os.name == "nt" else 0
    with log_path.open("ab" if append else "wb") as log:
        header = "$ " + " ".join(command) + "\n"
        log.write(header.encode("utf-8", errors="replace"))
        log.flush()
        try:
            process = subprocess.Popen(
                command,
                cwd=str(cwd),
                env=env,
                stdin=subprocess.DEVNULL,
                stdout=subprocess.PIPE,
                stderr=subprocess.STDOUT,
                bufsize=0,
                creationflags=creationflags,
                start_new_session=os.name != "nt",
            )
        except FileNotFoundError:
            raise SimError("无法启动工具 %s；请检查命令路径" % command[0])
        except OSError as exc:
            raise SimError("无法启动工具 %s: %s" % (command[0], exc))

        def drain() -> None:
            nonlocal capture_truncated
            stream = process.stdout
            if stream is None:
                return
            while True:
                chunk = stream.read(4096)
                if not chunk:
                    break
                log.write(chunk)
                remaining = output_max_bytes - len(captured)
                if remaining > 0:
                    captured.extend(chunk[:remaining])
                if len(chunk) > max(remaining, 0):
                    capture_truncated = True
            log.flush()

        reader = threading.Thread(target=drain, name="xl-sim-output", daemon=True)
        reader.start()
        while process.poll() is None:
            if cancel_file is not None and cancel_file.exists():
                cancelled = True
                _terminate_tree(process)
                break
            if time.monotonic() >= deadline:
                timed_out = True
                _terminate_tree(process)
                break
            time.sleep(0.05)
        try:
            process.wait(timeout=5)
        except subprocess.TimeoutExpired:
            process.kill()
            process.wait()
        reader.join(timeout=5)
    output = captured.decode("utf-8", errors="replace")
    return ProcessResult(
        exit_code=int(process.returncode if process.returncode is not None else 1),
        duration_ms=monotonic_ms() - started,
        output=output,
        output_truncated=capture_truncated,
        timed_out=timed_out,
        cancelled=cancelled,
    )
