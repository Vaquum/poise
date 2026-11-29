import json
import os
import sqlite3
from datetime import UTC, datetime, timedelta
from unittest.mock import patch

from agent_interface import review_input_hint


def mirror(path):
    with sqlite3.connect(path) as conn:
        conn.executescript("""
          create table items(item_id integer,repo_id integer,repo_full_name text,number integer,item_type text,
                             title text,body text,author_login text,state text,raw_json text);
          create table comments(comment_id integer,item_id integer,author_login text,body text,created_at text,updated_at text);
          create table reviews(review_id integer,item_id integer,author_login text,state text,body text,commit_id text,submitted_at text);
          create table review_comments(comment_id integer,item_id integer,author_login text,body text,path text,position integer,
                                       created_at text,updated_at text,thread_node_id text,thread_resolved integer,thread_outdated integer);
        """)
        conn.execute("insert into items values (1,1,'o/r',12,'pr','title','body','author','open',?)",
                     (json.dumps({"head": {"sha": "a" * 40}, "base": {"sha": "b" * 40}}),))
        conn.execute("insert into items values (2,1,'o/r',20,'issue','linked',?,'author','open',?)",
                     ("https://github.com/o/r/pull/12", json.dumps({"body": "old"})))
        conn.execute("insert into items values (3,1,'o/r',21,'issue','unrelated','different','author','open','{}')")
        conn.execute("insert into comments values (1,1,'author','comment','t1','t1')")
        conn.execute("insert into reviews values (1,1,'reviewer','CHANGES_REQUESTED','finding',?,'t1')", ("a" * 40,))
        conn.execute("insert into review_comments values (1,1,'reviewer','finding','file',1,'t1','t1','thread',0,0)")


def test_mirror_hint_detects_54_mixed_changes_without_exposing_content(tmp_path):
    path = tmp_path / "mirror.sqlite"
    mirror(path)
    prior = review_input_hint.snapshot(path, "o/r", 12)
    assert isinstance(prior, str) and len(prior) == 64
    for value in range(54):
        with sqlite3.connect(path) as conn:
            operation = value % 6
            if operation == 0:
                conn.execute("update items set title=? where item_id=1", (f"title {value}",))
            elif operation == 1:
                conn.execute("update items set body=? where item_id=1", (f"body {value}",))
            elif operation == 2:
                conn.execute("update items set raw_json=? where item_id=2", (json.dumps({"body": f"issue {value}"}),))
            elif operation == 3:
                conn.execute("update comments set body=? where comment_id=1", (f"comment {value}",))
            elif operation == 4:
                conn.execute("update reviews set body=? where review_id=1", (f"review {value}",))
            else:
                conn.execute("update review_comments set thread_resolved=? where comment_id=1", (1 - (value // 6) % 2,))
        current = review_input_hint.snapshot(path, "o/r", 12)
        assert current != prior
        prior = current
    with sqlite3.connect(path) as conn:
        conn.execute("update items set raw_json='changed' where item_id=3")
        conn.execute("update items set body='https://github.com/o/r/pull/123' where item_id=3")
        conn.execute("insert into comments values (2,1,'other','unrelated comment','t1','t1')")
    assert review_input_hint.snapshot(path, "o/r", 12) == prior


def test_missing_or_invalid_mirror_never_proves_a_change(tmp_path):
    assert review_input_hint.snapshot(tmp_path / "missing.sqlite", "o/r", 12) is None
    path = tmp_path / "wrong.sqlite"
    with sqlite3.connect(path):
        pass
    assert review_input_hint.snapshot(path, "o/r", 12) is None


def test_issue_change_signal_identifies_each_changed_issue(tmp_path):
    path = tmp_path / "mirror.sqlite"
    mirror(path)
    hint = review_input_hint.MirrorHint(path, "o/r", 12)
    assert hint.changed_issue_numbers() == []
    with sqlite3.connect(path) as conn:
        conn.execute("update items set raw_json=? where item_id=2", (json.dumps({"body": "changed"}),))
        conn.execute("update items set body='https://github.com/o/r/pull/12' where item_id=3")
    assert hint.changed()
    assert hint.changed_issue_numbers() == [20, 21]
    hint.acknowledge()
    assert hint.changed_issue_numbers() == []


def test_publication_hints_find_same_timestamp_and_unindexed_links(tmp_path):
    from agent_interface import atoms
    path = tmp_path / "mirror.sqlite"
    mirror(path)
    packet = {"repository": "o/r", "pull_number": 12,
              "linked_issues": [{"number": 20, "body": "old"}]}
    with sqlite3.connect(path) as conn:
        conn.execute("update items set raw_json=? where item_id=2", (json.dumps({"body": "changed"}),))
        conn.execute("update items set body='https://github.com/o/r/pull/12', raw_json=? where item_id=3",
                     (json.dumps({"number": 21, "body": "new"}),))
    with patch.dict(os.environ, {"AGENT_INTERFACE_REVIEW_HINT_DB": str(path)}):
        assert atoms.publication_issue_hints(packet) == [20, 21]


def test_publication_hints_refresh_the_in_process_mirror_before_comparison(tmp_path):
    from agent_interface import atoms, review_continuation
    path = tmp_path / "mirror.sqlite"
    mirror(path)
    hint = review_input_hint.MirrorHint(path, "o/r", 12)
    token = review_continuation._input_hint.set(hint)
    try:
        with sqlite3.connect(path) as conn:
            conn.execute("update items set body='https://github.com/o/r/pull/12', raw_json=? where item_id=3",
                         (json.dumps({"number": 21, "body": "new"}),))
        assert atoms.publication_issue_hints({"repository": "o/r", "pull_number": 12,
                                              "linked_issues": [{"number": 20, "body": "old"}]}) == [20, 21]
    finally:
        review_continuation._input_hint.reset(token)
        hint.close()


def test_hint_stays_pending_until_an_authoritative_check_succeeds(tmp_path):
    path = tmp_path / "mirror.sqlite"
    mirror(path)
    hint = review_input_hint.MirrorHint(path, "o/r", 12)
    assert not hint.changed()
    with sqlite3.connect(path) as conn:
        conn.execute("update comments set body='new author evidence' where comment_id=1")
    assert hint.changed()
    assert hint.changed()
    hint.acknowledge()
    assert not hint.changed()


def test_mixed_signal_stays_pending_when_the_issue_index_lags(tmp_path):
    path = tmp_path / "mirror.sqlite"
    mirror(path)
    hint = review_input_hint.MirrorHint(path, "o/r", 12)
    with sqlite3.connect(path) as conn:
        conn.execute("update items set title='new title' where item_id=1")
        conn.execute("update items set raw_json=? where item_id=2", (json.dumps({"body": "new context"}),))
    assert hint.changed()
    previous = {"pull": {"title": "old title", "body": "body", "user": {"login": "author"}, "state": "open"},
                "linked_issues": [{"number": 20, "body": "old context"}]}
    partial = {**previous, "pull": {**previous["pull"], "title": "new title"}}
    assert not hint.acknowledge_reflected(previous, partial)
    assert hint.changed()
    complete = {**partial, "linked_issues": [{"number": 20, "body": "new context"}]}
    assert hint.acknowledge_reflected(partial, complete)
    assert not hint.changed()


def test_partial_update_within_pull_section_stays_pending(tmp_path):
    path = tmp_path / "mirror.sqlite"
    mirror(path)
    hint = review_input_hint.MirrorHint(path, "o/r", 12)
    try:
        with sqlite3.connect(path) as conn:
            conn.execute("update items set title='new title',body='new body' where item_id=1")
        assert hint.changed()
        old = {"pull": {"title": "title", "body": "body", "user": {"login": "author"}, "state": "open"}}
        partial = {"pull": {**old["pull"], "title": "new title"}}
        assert not hint.acknowledge_reflected(old, partial)
        assert hint.changed()
        complete = {"pull": {**partial["pull"], "body": "new body"}}
        assert hint.acknowledge_reflected(partial, complete)
        assert not hint.changed()
    finally:
        hint.close()


def test_partial_comment_changes_do_not_acknowledge_the_whole_section(tmp_path):
    path = tmp_path / "mirror.sqlite"
    mirror(path)
    hint = review_input_hint.MirrorHint(path, "o/r", 12)
    try:
        with sqlite3.connect(path) as conn:
            conn.execute("update comments set body='new comment' where comment_id=1")
            conn.execute("insert into comments values (2,1,'author','another new comment','t2','t2')")
        assert hint.changed()
        old = {"author_pr_comments": [{"id": 1, "body": "comment", "user": "author", "created_at": "t1"}]}
        partial = {"author_pr_comments": [{"id": 1, "body": "new comment", "user": "author", "created_at": "t1"}]}
        assert not hint.acknowledge_reflected(old, partial)
        assert hint.changed()
        complete = {"author_pr_comments": [*partial["author_pr_comments"],
                    {"id": 2, "body": "another new comment", "user": "author", "created_at": "t2"}]}
        assert hint.acknowledge_reflected(partial, complete)
        assert not hint.changed()
    finally:
        hint.close()


def test_signal_stays_pending_until_each_changed_linked_issue_is_observed(tmp_path):
    path = tmp_path / "mirror.sqlite"
    mirror(path)
    with sqlite3.connect(path) as conn:
        conn.execute("update items set body='https://github.com/o/r/pull/12', raw_json=? where item_id=3",
                     (json.dumps({"body": "old 21"}),))
    hint = review_input_hint.MirrorHint(path, "o/r", 12)
    with sqlite3.connect(path) as conn:
        conn.execute("update items set raw_json=? where item_id=2", (json.dumps({"body": "new 20"}),))
        conn.execute("update items set raw_json=? where item_id=3", (json.dumps({"body": "new 21"}),))
    assert hint.changed()
    old = {"linked_issues": [{"number": 20, "body": "old 20"}, {"number": 21, "body": "old 21"}]}
    partial = {"linked_issues": [{"number": 20, "body": "new 20"}, {"number": 21, "body": "old 21"}]}
    assert not hint.acknowledge_reflected(old, partial)
    assert hint.changed()
    complete = {"linked_issues": [{"number": 20, "body": "new 20"}, {"number": 21, "body": "new 21"}]}
    assert hint.acknowledge_reflected(partial, complete)
    assert not hint.changed()


def test_slow_local_hint_never_blocks_the_review(tmp_path):
    path = tmp_path / "mirror.sqlite"
    mirror(path)
    with sqlite3.connect(path) as conn:
        conn.executemany("insert into items values (?,1,'o/r',?,'issue','title','unrelated','author','open','{}')",
                         [(index + 10, index + 100) for index in range(2000)])
    with patch.object(review_input_hint, "monotonic", side_effect=[0, 1] * 100):
        assert review_input_hint.snapshot(path, "o/r", 12) is None


def test_unchanged_mirror_avoids_rescanning_and_a_replacement_is_detected(tmp_path):
    path, replacement = tmp_path / "mirror.sqlite", tmp_path / "replacement.sqlite"
    mirror(path)
    hint = review_input_hint.MirrorHint(path, "o/r", 12)
    try:
        with patch.object(review_input_hint, "snapshot", wraps=review_input_hint.snapshot) as read:
            assert not hint.changed()
            assert not hint.changed()
            read.assert_not_called()
            mirror(replacement)
            with sqlite3.connect(replacement) as conn:
                conn.execute("update items set title='replacement title' where item_id=1")
            os.replace(replacement, path)
            assert hint.changed()
            read.assert_called_once()
    finally:
        hint.close()


def test_mirror_freshness_requires_both_recent_syncs(tmp_path):
    path = tmp_path / "mirror.sqlite"
    mirror(path)
    now = datetime(2026, 11, 29, tzinfo=UTC)
    with sqlite3.connect(path) as conn:
        conn.execute("create table repos(full_name text,synced_at text)")
        conn.execute("create table sync_state(scope text,key text,value text)")
        conn.execute("insert into repos values ('o/r',?)", ((now - timedelta(seconds=20)).isoformat(),))
        conn.execute("insert into sync_state values ('org','last_sync_at',?)", ((now - timedelta(seconds=60)).isoformat(),))
    assert review_input_hint.fresh(path, "o/r", now=now)
    assert not review_input_hint.fresh(path, "o/r", now=now + timedelta(seconds=121))
    assert not review_input_hint.fresh(path, "other/r", now=now)
