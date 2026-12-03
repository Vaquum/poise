"""Read workspace webhook invalidations locally; they never authorize publication."""
import sqlite3
from pathlib import Path
from time import time

from .review_input_hint import MirrorHint


class ReviewHints:
    def __init__(self, path: Path, repository: str, number: int, mirror: Path | None = None):
        self.path, self.repository, self.number = path, repository, number
        self.mirror = MirrorHint(mirror, repository, number) if mirror else None
        self.sequence, self.acknowledged, self.probing = 0, 0, 0
        self.probe_issues = []
        self.webhook_active = False
        self._read()
        # prime_input_hint runs before the initial GitHub packet read. Events
        # arriving during that read remain pending, including after a restart.
        self.acknowledged = self.sequence

    def _read(self) -> None:
        try:
            uri = self.path.resolve(strict=True).as_uri() + "?mode=ro"
            with sqlite3.connect(uri, uri=True, timeout=0.1) as conn:
                conn.execute("pragma query_only=on")
                conn.execute("begin")
                registered = conn.execute("select enabled,hook_id,verified_at,reconciled_at from github_webhooks "
                                          "where repository=? collate nocase", (self.repository,)).fetchone()
                self.webhook_active = bool(registered and registered[0] == 1 and registered[1] and registered[2]
                                           and registered[3] >= time() * 1000 - 20 * 60_000)
                row = conn.execute("select max(seq) from github_webhook_hints where repository=? collate nocase "
                                   "and pull_number=?", (self.repository, self.number)).fetchone()
                self.sequence = row[0] or 0
        except (OSError, sqlite3.Error, ValueError):
            self.webhook_active = False

    @property
    def unavailable(self) -> bool:
        return not self.webhook_active and (self.mirror is None or self.mirror.unavailable)

    @property
    def stale(self) -> bool:
        return not self.webhook_active and (self.mirror is None or self.mirror.stale)

    @property
    def observed(self):
        return {"webhooks": self.sequence, "mirror": self.mirror.observed if self.mirror else None}

    def changed(self) -> bool:
        self._read()
        mirrored = self.mirror.changed() if self.mirror else False
        return self.sequence > self.acknowledged or mirrored

    def probe_started(self) -> None:
        sequence = self.sequence
        issues = self._issues(self.acknowledged, sequence)
        self.probing = sequence if issues is not None else self.acknowledged
        self.probe_issues = issues or []

    def verified(self) -> None:
        # This consumes an invalidation, not a claim that the payload is the
        # latest GitHub version. Strict publication reads still discover all
        # linked issues independently, including a delayed or missing event.
        self.acknowledged = max(self.acknowledged, self.probing)
        self.probe_issues = []

    def _issues(self, after: int, through: int) -> list[int] | None:
        try:
            uri = self.path.resolve(strict=True).as_uri() + "?mode=ro"
            with sqlite3.connect(uri, uri=True, timeout=0.1) as conn:
                conn.execute("pragma query_only=on")
                rows = conn.execute("select distinct issue_number from github_webhook_hints where repository=? collate nocase "
                                    "and pull_number=? and seq>? and seq<=? and issue_number is not null limit 101",
                                    (self.repository, self.number, after, through)).fetchall()
            return [row[0] for row in rows]
        except (OSError, sqlite3.Error, ValueError):
            self.webhook_active = False
            return None

    def changed_issue_numbers(self) -> list[int]:
        mirrored = self.mirror.changed_issue_numbers() if self.mirror else []
        return sorted(set(mirrored) | set(self.probe_issues) | set(self._issues(self.acknowledged, self.sequence) or []))

    def acknowledge_reflected(self, previous: dict, fresh: dict) -> bool:
        return self.mirror.acknowledge_reflected(previous, fresh) if self.mirror else True

    def close(self) -> None:
        if self.mirror:
            self.mirror.close()
