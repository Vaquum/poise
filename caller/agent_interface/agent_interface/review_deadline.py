"""Authorize native review time only for a committed changed basis."""
from __future__ import annotations

import json
import re

from . import caller_store, resource_ownership


class DeadlineRenewal:
    def __init__(self, database, call_id: str):
        self.database = database
        self.call_id = call_id
        self.generation = 0
        self.identity = None

    def consume(self) -> bool:
        with caller_store.connect(self.database, timeout=1) as conn:
            conn.execute("begin")
            row = conn.execute("select status,error_code,behavior,expected_head,artifact,actor,repo,pr_id from calls "
                               f"where id=? and {resource_ownership.MANAGED_CALLS}", (self.call_id,)).fetchone()
            if not row or row[0] != "running" or row[1] is not None or row[2] not in {"pr_review", "pr_approve"}:
                return False
            artifact = json.loads(row[4] or "{}")
            grant, context, link = (artifact.get("review_deadline") or {}, artifact.get("review_context") or {},
                                    artifact.get("review_resume") or {})
            generation, root, epoch = grant.get("generation"), grant.get("root"), grant.get("epoch")
            through = grant.get("through")
            old, fresh = grant.get("from"), grant.get("to")
            identity = (root, epoch)
            if (type(generation) is not int or generation <= self.generation or identity == self.identity
                    or type(epoch) is not int or epoch < 0 or not isinstance(root, str)
                    or type(through) is not int or through < epoch
                    or re.fullmatch(r"[0-9a-f]{32}", root) is None
                    or not isinstance(old, str) or re.fullmatch(r"[0-9a-f]{64}", old) is None
                    or not isinstance(fresh, str) or re.fullmatch(r"[0-9a-f]{64}", fresh) is None or old == fresh
                    or not isinstance(row[5], str) or not isinstance(row[6], str) or row[7] is None
                    or context.get("head_sha") != row[3] or str(context.get("repository", "")).lower() != row[6].lower()
                    or str(context.get("pull_number")) != str(row[7])
                    or not isinstance(context.get("analysis_sha"), str)
                    or re.fullmatch(r"[0-9a-f]{64}", context["analysis_sha"]) is None
                    or link.get("analysis_sha") != context["analysis_sha"]
                    or grant.get("analysis_sha") != context["analysis_sha"]
                    or artifact.get("phase") not in {"reviewing", "submitting_review", "review_submitted"}):
                return False
            original = conn.execute("select artifact,actor,repo,pr_id,behavior,expected_head from calls where id=?",
                                    (root,)).fetchone()
            if (not original or not isinstance(original[1], str) or not isinstance(original[2], str)
                    or original[1].lower() != row[5].lower() or original[2].lower() != row[6].lower()
                    or str(original[3]) != str(row[7]) or original[4] != row[2] or original[5] != row[3]):
                return False
            saved = json.loads(original[0] or "{}").get("review_progress") or {}
            proof = conn.execute("select basis,next_basis,superseded_at from review_evidence_epochs where root=? and epoch=?",
                                 (root, epoch)).fetchone()
            if (not proof or proof[0] != old or proof[1] != fresh or proof[2] is None
                    or link.get("root_call") != root or saved.get("owner") != self.call_id
                    or saved.get("last_call") != self.call_id or type(saved.get("supersessions")) is not int
                    or saved["supersessions"] != through + 1 or saved.get("basis") != grant.get("current_basis")
                    or link.get("basis") != grant.get("current_basis")
                    or type(saved.get("generation")) is not int or saved["generation"] < 1
                    or saved["generation"] != link.get("generation")):
                return False
            current, expected = fresh, epoch + 1
            rows = conn.execute("select epoch,basis,next_basis,superseded_at from review_evidence_epochs "
                                "where root=? and epoch>? and epoch<=? order by epoch", (root, epoch, through))
            for position, previous, next_basis, superseded_at in rows:
                if position != expected or previous != current or not isinstance(next_basis, str) \
                        or re.fullmatch(r"[0-9a-f]{64}", next_basis) is None or superseded_at is None:
                    return False
                current, expected = next_basis, expected + 1
            if expected != through + 1 or current != grant.get("current_basis"):
                return False
            self.generation, self.identity = generation, identity
            return True
