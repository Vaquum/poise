"""Read a non-authoritative change hint from an existing GitHub mirror."""
from __future__ import annotations

import hashlib
import json
import re
import sqlite3
from datetime import UTC, datetime
from pathlib import Path
from time import monotonic

MAX_SYNC_AGE_SECONDS = 180


def snapshot(path: Path, repository: str, number: int, *, components: bool = False):
    """Return an opaque local version, or None when the mirror cannot answer."""
    if not re.fullmatch(r"[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+", repository) or type(number) is not int or number < 1:
        raise ValueError("invalid review hint target")
    try:
        uri = Path(path).resolve(strict=True).as_uri() + "?mode=ro"
        with sqlite3.connect(uri, uri=True, timeout=0.1) as conn:
            deadline = monotonic() + 0.25
            conn.set_progress_handler(lambda: int(monotonic() >= deadline), 1000)
            conn.execute("pragma query_only=on")
            conn.execute("begin")
            row = conn.execute("select item_id,repo_id,title,body,author_login,state "
                               "from items where lower(repo_full_name)=lower(?) and number=? and item_type='pr'",
                               (repository, number)).fetchone()
            if row is None:
                return None
            item, repo_id, title, body, author, state = row
            if not isinstance(author, str) or not author:
                return None
            comments = conn.execute("select comment_id,author_login,body,created_at,updated_at from comments "
                                    "where item_id=? and lower(author_login)=lower(?) order by comment_id", (item, author)).fetchall()
            reviews = conn.execute("select review_id,author_login,state,body,commit_id,submitted_at from reviews "
                                   "where item_id=? order by review_id", (item,)).fetchall()
            threads = conn.execute("select comment_id,author_login,body,path,position,created_at,updated_at,thread_node_id, "
                                   "thread_resolved,thread_outdated from review_comments where item_id=? order by comment_id",
                                   (item,)).fetchall()
            url = f"https://github.com/{repository}/pull/{number}".lower()
            candidates = conn.execute("select item_id,number,body,raw_json from items where repo_id=? and item_type='issue' "
                                      "and instr(lower(coalesce(body,'')),?)>0 order by item_id", (repo_id, url)).fetchall()
            link = re.compile(re.escape(url) + r"(?![0-9])")
            issues = [(item_id, issue_number, raw) for item_id, issue_number, text, raw in candidates
                      if isinstance(text, str) and link.search(text.lower())]
            data = {"pull": [title, body, author, state], "comments": comments,
                    "reviews": reviews, "threads": threads, "issues": issues}
            def digest(value):
                return hashlib.sha256(json.dumps(value, ensure_ascii=False, separators=(",", ":")).encode()).hexdigest()
            if not components:
                return digest(list(data.values()))
            result = {key: digest(value) for key, value in data.items() if key != "issues"}
            # A section can contain several simultaneous edits.  A changed
            # packet alone does not prove that it includes the version seen
            # by the mirror (for example, a new title but a stale body).
            result["pull"] = {"version": result["pull"], "title": title, "body": body,
                              "author": author, "state": state}
            result["comments"] = {"version": result["comments"], "proof": [
                {"id": comment_id, "user": login, "body": text, "created_at": created}
                for comment_id, login, text, created, _updated in comments
            ]}
            issue_versions = {}
            for item_id, issue_number, raw in issues:
                if type(issue_number) is not int or str(issue_number) in issue_versions:
                    return None
                try:
                    parsed = json.loads(raw)
                    proof = {key: parsed[key] for key in ("number", "title", "body", "state", "created_at", "updated_at", "closed_at")
                             if isinstance(parsed, dict) and key in parsed}
                except (ValueError, TypeError):
                    proof = None
                issue_versions[str(issue_number)] = {"version": digest([item_id, raw]), "proof": proof}
            result["issues"] = issue_versions
            return result
    except (OSError, sqlite3.Error, ValueError):
        return None


def fresh(path: Path, repository: str, *, now: datetime | None = None) -> bool:
    """Report whether both the organization and repository were recently synced."""
    try:
        uri = Path(path).resolve(strict=True).as_uri() + "?mode=ro"
        with sqlite3.connect(uri, uri=True, timeout=0.1) as conn:
            conn.execute("pragma query_only=on")
            repo = conn.execute("select synced_at from repos where lower(full_name)=lower(?)", (repository,)).fetchone()
            org = conn.execute("select value from sync_state where scope='org' and key='last_sync_at'").fetchone()
        if not repo or not org:
            return False
        current = now or datetime.now(UTC)
        ages = [(current - datetime.fromisoformat(row[0].replace("Z", "+00:00"))).total_seconds() for row in (repo, org)]
        return all(0 <= age <= MAX_SYNC_AGE_SECONDS for age in ages)
    except (OSError, sqlite3.Error, ValueError, TypeError, AttributeError):
        return False


class MirrorHint:
    """Changes are hints only; the caller must confirm them with GitHub."""
    def __init__(self, path: Path, repository: str, number: int):
        self.path, self.repository, self.number = path, repository, number
        self.connection = None
        self.version = None
        self.identity = None
        try:
            uri = Path(path).resolve(strict=True).as_uri() + "?mode=ro"
            self.connection = sqlite3.connect(uri, uri=True, timeout=0.1)
            self.connection.execute("pragma query_only=on")
            info = Path(path).stat()
            self.identity = (info.st_dev, info.st_ino)
            before = self.connection.execute("pragma data_version").fetchone()[0]
        except (OSError, sqlite3.Error):
            before = None
        self.acknowledged = snapshot(path, repository, number, components=True)
        self.observed = self.acknowledged
        self.unavailable = self.acknowledged is None
        self.stale = not fresh(path, repository)
        self.next_fresh_check = monotonic() + 10
        if self.connection is not None:
            try:
                after = self.connection.execute("pragma data_version").fetchone()[0]
                self.version = after if before == after else None
            except sqlite3.Error:
                self.close()

    def close(self) -> None:
        if self.connection is not None:
            try:
                self.connection.close()
            except sqlite3.Error:
                pass
            self.connection = None
        self.identity = None

    def changed(self) -> bool:
        if monotonic() >= self.next_fresh_check:
            self.stale = not fresh(self.path, self.repository)
            self.next_fresh_check = monotonic() + 10
        version = None
        try:
            info = Path(self.path).stat()
            identity = (info.st_dev, info.st_ino)
        except OSError:
            self.close()
            self.unavailable = True
            return False
        if self.connection is not None and identity != self.identity:
            self.close()
        if self.connection is None:
            try:
                uri = Path(self.path).resolve(strict=True).as_uri() + "?mode=ro"
                self.connection = sqlite3.connect(uri, uri=True, timeout=0.1)
                self.connection.execute("pragma query_only=on")
                self.identity = identity
                self.version = None
            except (OSError, sqlite3.Error):
                self.close()
        if self.connection is not None:
            try:
                version = self.connection.execute("pragma data_version").fetchone()[0]
                if version == self.version:
                    return self.observed != self.acknowledged
            except sqlite3.Error:
                self.close()
        current = snapshot(self.path, self.repository, self.number, components=True)
        if current is None:
            self.unavailable = True
            return False
        self.unavailable = False
        self.version = version
        self.observed = current
        return self.acknowledged is None or current != self.acknowledged

    def acknowledge(self) -> None:
        self.acknowledged = self.observed

    def changed_issue_numbers(self) -> list[int]:
        """Request direct reads for each issue the mirror observed moving."""
        if not isinstance(self.acknowledged, dict) or not isinstance(self.observed, dict):
            return []
        before, after = self.acknowledged.get("issues"), self.observed.get("issues")
        if not isinstance(before, dict) or not isinstance(after, dict):
            return []
        return sorted(int(number) for number in before.keys() | after.keys()
                      if isinstance(number, str) and number.isdigit() and int(number) > 0
                      and before.get(number) != after.get(number))

    def acknowledge_reflected(self, previous: dict, fresh: dict) -> bool:
        """Keep a mixed signal pending if any changed section is still stale."""
        if self.acknowledged is None or self.observed is None:
            return False
        old_pull, new_pull = previous.get("pull"), fresh.get("pull")
        observed_pull = self.observed["pull"]
        if (self.acknowledged["pull"] != observed_pull and isinstance(old_pull, dict)
                and isinstance(new_pull, dict) and old_pull != new_pull
                and new_pull.get("title") == observed_pull["title"]
                and new_pull.get("body") == observed_pull["body"]
                and isinstance(new_pull.get("user"), dict)
                and str(new_pull["user"].get("login", "")).lower() == observed_pull["author"].lower()
                and str(new_pull.get("state", "")).lower() == str(observed_pull["state"]).lower()):
            self.acknowledged["pull"] = observed_pull
        old_comments, new_comments = previous.get("author_pr_comments"), fresh.get("author_pr_comments")
        observed_comments = self.observed["comments"]
        if (self.acknowledged["comments"] != observed_comments and isinstance(old_comments, list)
                and isinstance(new_comments, list) and old_comments != new_comments
                and all(isinstance(comment, dict) for comment in new_comments)):
            fields = ("id", "user", "body", "created_at")
            projected = [{key: comment.get(key) for key in fields} for comment in new_comments]
            if (all(type(comment["id"]) is int for comment in projected)
                    and sorted(projected, key=lambda comment: comment["id"]) == observed_comments["proof"]):
                self.acknowledged["comments"] = observed_comments
        # These sections contain multiple independent records.  Seeing one
        # changed record does not establish that all the mirrored edits made
        # it into the fresh packet, so keep them pending until there is a
        # complete per-record proof.
        old_issues = {str(issue.get("number")): issue for issue in previous.get("linked_issues", []) if isinstance(issue, dict)}
        new_issues = {str(issue.get("number")): issue for issue in fresh.get("linked_issues", []) if isinstance(issue, dict)}
        acknowledged, observed = self.acknowledged["issues"], self.observed["issues"]
        for number in acknowledged.keys() | observed.keys():
            if acknowledged.get(number) == observed.get(number) or old_issues.get(number) == new_issues.get(number):
                continue
            entry = observed.get(number)
            if entry is None and number not in new_issues:
                acknowledged.pop(number, None)
            elif entry is not None and isinstance(entry["proof"], dict) and entry["proof"] \
                    and number in new_issues and all(new_issues[number].get(key) == value
                                                     for key, value in entry["proof"].items()):
                acknowledged[number] = entry
        return self.acknowledged == self.observed
