"""Run a fresh-input check without blocking the supervised provider."""
from contextvars import copy_context
import os
import signal
import subprocess
import tempfile
from threading import Event, Lock, Thread
from time import monotonic


class Cancelled(BaseException):
    pass


class InputProbe:
    def __init__(self, check, timeout):
        self.lock, self.finished = Lock(), Event()
        self.cancelled, self.process = False, None
        self.kill_sent = False
        self.value, self.error = None, None
        context = copy_context()

        def work():
            try:
                self.value = context.run(check, timeout, self.run_command)
            except BaseException as error:
                self.error = error
            finally:
                self.finished.set()

        self.thread = Thread(target=work, name="review-input-check", daemon=True)
        self.thread.start()

    def run_command(self, args, *, cwd, text, capture_output, timeout):
        if not text or not capture_output:
            raise ValueError("input check requires captured text output")
        with tempfile.TemporaryFile(mode="w+t") as out, tempfile.TemporaryFile(mode="w+t") as err:
            with self.lock:
                if self.cancelled:
                    raise Cancelled()
                env = {**os.environ, "POISE_REVIEW_PROBE_GROUP": "1"}
                process = subprocess.Popen(args, cwd=cwd, stdout=out, stderr=err, text=True,
                                           start_new_session=True, env=env)
                self.process = process
                self.kill_sent = False
            deadline = monotonic() + timeout
            timed_out = False
            try:
                while True:
                    with self.lock:
                        result = process.poll()
                        if result is not None:
                            self.process = None
                            break
                        if self.cancelled or monotonic() >= deadline:
                            timed_out = not self.cancelled
                            self._kill_locked(process)
                    self.finished.wait(.02)
                out.seek(0)
                err.seek(0)
                if self.cancelled:
                    raise Cancelled()
                if timed_out:
                    raise subprocess.TimeoutExpired(args, timeout)
                return subprocess.CompletedProcess(args, result, out.read(), err.read())
            finally:
                with self.lock:
                    self.process = None

    def result(self):
        if self.error is not None:
            raise self.error
        return self.value

    def _kill_locked(self, process):
        try:
            os.killpg(process.pid, signal.SIGKILL)
            self.kill_sent = True
        except ProcessLookupError:
            pass
        except PermissionError:
            # macOS may report EPERM for a group containing only the
            # unreaped members we already killed. Never treat a first,
            # unconfirmed permission failure as successful cancellation.
            if not self.kill_sent:
                raise

    def cancel(self):
        with self.lock:
            self.cancelled = True
            if self.process is not None and self.process.poll() is None:
                self._kill_locked(self.process)
        self.thread.join(timeout=5)
        if self.thread.is_alive():
            raise RuntimeError("review input check did not settle after cancellation")
