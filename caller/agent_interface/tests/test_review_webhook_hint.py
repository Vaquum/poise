import os
import sqlite3
import sys
import pytest
from time import time
from unittest.mock import patch

from agent_interface import review_watch
from agent_interface.review_watch import ReviewWatch
from agent_interface.review_watch import ReviewSuperseded
from agent_interface.review_webhook_hint import ReviewHints


def journal(path):
    with sqlite3.connect(path) as conn:
        conn.executescript("""
          create table github_webhooks(repository text,enabled integer,hook_id integer,verified_at integer,reconciled_at integer);
          create table github_webhook_hints(seq integer,repository text,pull_number integer,issue_number integer);
        """)
        conn.execute("insert into github_webhooks values ('o/r',1,11,?,?)", (time() * 1000, time() * 1000))


def event(path, sequence, issue=None, *, repository="o/r", pull=12):
    with sqlite3.connect(path) as conn:
        conn.execute("insert into github_webhook_hints values (?,?,?,?)", (sequence, repository, pull, issue))


def test_events_are_local_invalidations_with_independent_repository_and_target_cursors(tmp_path):
    path = tmp_path / "cache.db"
    journal(path)
    hint = ReviewHints(path, "o/r", 12)
    event(path, 1, 7)
    event(path, 2, 8, repository="other/repo")
    event(path, 3, 9, pull=13)
    assert hint.changed()
    assert hint.changed_issue_numbers() == [7]
    hint.probe_started()
    # A delivery arriving during a GitHub read must survive that read's acknowledgment.
    event(path, 4, 10)
    assert hint.changed()
    hint.verified()
    assert hint.changed()
    assert hint.changed_issue_numbers() == [10]
    hint.probe_started()
    hint.verified()
    assert not hint.changed()
    assert hint.webhook_active
    assert not hint.unavailable


def test_restart_takes_a_baseline_before_the_new_initial_packet_and_retains_later_deliveries(tmp_path):
    path = tmp_path / "cache.db"
    journal(path)
    event(path, 1, 7)
    hint = ReviewHints(path, "o/r", 12)
    assert not hint.changed()
    event(path, 2, 8)
    assert hint.changed()
    hint.probe_started()
    # A failed check does not consume its invalidation.
    assert hint.changed()
    assert hint.changed_issue_numbers() == [8]


def test_missing_disabled_unverified_or_unreconciled_registration_restores_head_checks(tmp_path):
    path = tmp_path / "cache.db"
    journal(path)
    hint = ReviewHints(path, "o/r", 12)
    for sql in ["update github_webhooks set enabled=0", "update github_webhooks set enabled=1,verified_at=null",
                "update github_webhooks set verified_at=1,reconciled_at=0"]:
        with sqlite3.connect(path) as conn:
            conn.execute(sql)
        hint.changed()
        assert not hint.webhook_active
        assert hint.unavailable
    path.unlink()
    assert not hint.changed()
    assert not hint.webhook_active


def test_packet_read_does_not_consume_delivery_when_its_issue_scope_could_not_be_read(tmp_path):
    path = tmp_path / "cache.db"
    journal(path)
    hint = ReviewHints(path, "o/r", 12)
    event(path, 1, 7)
    assert hint.changed()
    with patch.object(sqlite3, "connect", side_effect=sqlite3.OperationalError("locked")):
        hint.probe_started()
    hint.verified()
    assert hint.changed()
    assert hint.changed_issue_numbers() == [7]


def test_idle_webhook_review_makes_no_remote_head_checks_or_packet_reads(tmp_path):
    path = tmp_path / "cache.db"
    journal(path)
    hint = ReviewHints(path, "o/r", 12)
    with ReviewWatch(str(tmp_path), "https://github.com/o/r/pull/12", "reviewer", "a" * 40) as watch, \
            patch.object(review_watch, "POLL_SECONDS", .02), \
            patch.object(review_watch, "REVIEW_CONTEXT_POLL_SECONDS", .02), \
            patch.object(review_watch, "SIGNAL_POLL_SECONDS", .01), \
            patch.object(watch, "changed_head") as head, \
            patch.object(watch, "input_probe") as probe:
        watch.context_sha = "b" * 64
        watch.set_input_hint(hint)
        result = watch.run([sys.executable, "-c", "import time; time.sleep(.15)"], input="", cwd=str(tmp_path), timeout=2, env=os.environ.copy())
        assert result.returncode == 0
        head.assert_not_called()
        probe.assert_not_called()


def test_one_delivery_checks_target_once_and_coalesces_its_input_read(tmp_path):
    path = tmp_path / "cache.db"
    journal(path)
    hint = ReviewHints(path, "o/r", 12)
    event(path, 1, 7)
    probes = []
    def probe(_timeout, _runner):
        probes.append(hint.changed_issue_numbers())
        hint.verified()
        return None
    with ReviewWatch(str(tmp_path), "https://github.com/o/r/pull/12", "reviewer", "a" * 40) as watch, \
            patch.object(review_watch, "POLL_SECONDS", .02), \
            patch.object(review_watch, "REVIEW_CONTEXT_POLL_SECONDS", .02), \
            patch.object(review_watch, "SIGNAL_POLL_SECONDS", .01), \
            patch.object(watch, "changed_head", return_value=None) as head:
        watch.set_input_probe(probe, context_sha="b" * 64)
        watch.set_input_hint(hint)
        result = watch.run([sys.executable, "-c", "import time; time.sleep(.15)"], input="", cwd=str(tmp_path), timeout=2, env=os.environ.copy())
        assert result.returncode == 0
        head.assert_called_once()
        assert probes == [[7]]


def test_closure_delivery_stops_the_correct_active_review(tmp_path):
    path = tmp_path / "cache.db"
    journal(path)
    hint = ReviewHints(path, "o/r", 12)
    event(path, 1)
    with ReviewWatch(str(tmp_path), "https://github.com/o/r/pull/12", "reviewer", "a" * 40) as watch, \
            patch.object(review_watch, "POLL_SECONDS", .02), \
            patch.object(review_watch, "SIGNAL_POLL_SECONDS", .01), \
            patch.object(review_watch, "STOP_GRACE_SECONDS", .01):
        def closed(_timeout):
            watch.closed_target = {"state": "CLOSED", "head_sha": "a" * 40}
            return "a" * 40
        watch.changed_head = closed
        watch.set_input_hint(hint)
        with pytest.raises(ReviewSuperseded) as outcome:
            watch.run([sys.executable, "-c", "import time; time.sleep(20)"], input="", cwd=str(tmp_path), timeout=2, env=os.environ.copy())
        assert outcome.value.closed_target == {"state": "CLOSED", "head_sha": "a" * 40}
