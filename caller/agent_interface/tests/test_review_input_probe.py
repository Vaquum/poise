import os
import json
import subprocess
import sys
import tempfile
from pathlib import Path
from time import monotonic, sleep
from types import SimpleNamespace
from unittest.mock import patch

import pytest

from agent_interface.review_input_probe import Cancelled, InputProbe


def test_check_runs_asynchronously_and_cancellation_reaps_its_process():
    with tempfile.TemporaryDirectory() as directory:
        marker = Path(directory) / "pid"

        def check(timeout, run):
            command = [sys.executable, "-c", f"import os,time;open({str(marker)!r},'w').write(str(os.getpid()));time.sleep(30)"]
            return run(command, cwd=directory, text=True, capture_output=True, timeout=timeout)

        pending = InputProbe(check, 20)
        deadline = monotonic() + 3
        while (not marker.exists() or not marker.stat().st_size) and monotonic() < deadline:
            sleep(.01)
        assert marker.exists() and marker.stat().st_size
        pid = int(marker.read_text())
        assert not pending.finished.is_set()
        pending.cancel()
        assert pending.finished.is_set()
        with pytest.raises(Cancelled):
            pending.result()
        with pytest.raises(ProcessLookupError):
            os.kill(pid, 0)


def test_completed_check_returns_output_and_timeout_remains_typed():
    def check(timeout, run):
        return run([sys.executable, "-c", "print('latest')"], cwd="/tmp", text=True, capture_output=True, timeout=timeout)

    pending = InputProbe(check, 2)
    assert pending.finished.wait(3)
    assert pending.result().stdout == "latest\n"

    def stalled(timeout, run):
        return run([sys.executable, "-c", "import time;time.sleep(30)"], cwd="/tmp", text=True, capture_output=True, timeout=timeout)

    pending = InputProbe(stalled, .1)
    assert pending.finished.wait(3)
    with pytest.raises(subprocess.TimeoutExpired):
        pending.result()


def test_permission_error_is_tolerated_only_after_a_successful_kill():
    pending = object.__new__(InputProbe)
    pending.kill_sent = False
    process = SimpleNamespace(pid=123)
    with patch("agent_interface.review_input_probe.os.killpg", side_effect=PermissionError):
        with pytest.raises(PermissionError):
            pending._kill_locked(process)
    with patch("agent_interface.review_input_probe.os.killpg", side_effect=[None, PermissionError]):
        pending._kill_locked(process)
        pending._kill_locked(process)


def test_cancelling_a_probe_stops_git_and_its_helper(tmp_path, monkeypatch):
    marker = tmp_path / "git-pids.json"
    fake_git = tmp_path / "git"
    fake_git.write_text(f"#!{sys.executable}\n" +
        "import json,os,subprocess,sys,time\n"
        "child=subprocess.Popen([sys.executable,'-c','import time; time.sleep(60)'])\n"
        f"open({str(marker)!r},'w').write(json.dumps([os.getpid(),child.pid,os.getpgrp()]))\n"
        "time.sleep(60)\n")
    fake_git.chmod(0o700)
    monkeypatch.setenv("PATH", str(tmp_path) + os.pathsep + os.environ["PATH"])

    def check(timeout, run):
        code = "import os; from github_interface.atoms.review_diff import _git; _git('.',os.environ.copy(),'fetch',timeout=60)"
        return run([sys.executable, "-c", code], cwd=str(tmp_path), text=True, capture_output=True, timeout=timeout)

    pending = InputProbe(check, 30)
    deadline = monotonic() + 5
    while (not marker.exists() or not marker.stat().st_size) and monotonic() < deadline:
        sleep(.01)
    assert marker.exists() and marker.stat().st_size
    git_pid, helper_pid, group = json.loads(marker.read_text())
    assert pending.process is not None and group == pending.process.pid
    pending.cancel()
    with pytest.raises(Cancelled):
        pending.result()
    for pid in (git_pid, helper_pid):
        deadline = monotonic() + 3
        while monotonic() < deadline:
            state = subprocess.run(["ps", "-o", "stat=", "-p", str(pid)], capture_output=True, text=True)
            if state.returncode != 0 or state.stdout.strip().startswith("Z"):
                break
            sleep(.02)
        else:
            if os.getpgid(pid) == group:
                os.kill(pid, 9)
            pytest.fail(f"probe left process {pid} running")


def test_probe_diff_overflow_keeps_controller_alive(tmp_path, monkeypatch):
    fake_git = tmp_path / "git"
    fake_git.write_text(f"#!{sys.executable}\nprint('x' * 10000)\n")
    fake_git.chmod(0o700)
    monkeypatch.setenv("PATH", str(tmp_path) + os.pathsep + os.environ["PATH"])
    code = ("import os\nfrom github_interface.atoms.review_diff import _git, ReviewPacketTooLarge\n"
            "try: _git('.',os.environ.copy(),'diff',limit=10,timeout=10)\n"
            "except ReviewPacketTooLarge: print('bounded')\n")
    pending = InputProbe(lambda timeout, run: run([sys.executable, "-c", code], cwd=str(tmp_path),
                                                   text=True, capture_output=True, timeout=timeout), 10)
    assert pending.finished.wait(12)
    result = pending.result()
    assert result.returncode == 0 and result.stdout == "bounded\n"
