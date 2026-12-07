"""Retain ordinary-review inputs and native evidence across changed bases."""
from __future__ import annotations

import json
import re
import sys
from hashlib import sha256
from pathlib import Path
from time import time
from uuid import uuid4

from . import caller_store, progress, resource_ownership, review_evidence, review_receipt


def select_finalization_resume() -> None:
    from . import review_continuation
    requested = review_continuation._request.get()
    bound = review_receipt._call.get()
    if not requested or not requested[1] or bound is None:
        return
    root = requested[1].split(":")[0]
    with caller_store.connect(bound[0]) as conn:
        row = conn.execute("select json_extract(artifact,'$.ordinary_finalization') from calls where id=?", (root,)).fetchone()
    if row and row[0] is not None:
        review_continuation.ordinary_review()


def _retained_verdict(path: str, call: str) -> bytes:
    from . import RESPONSES
    if path != caller_store.response_name(RESPONSES / f"{call}.txt"):
        raise RuntimeError("retained verdict differs from its original Call")
    with caller_store.response(Path(path), RESPONSES).open("rb") as stream:
        data = stream.read(3_000_001)
    if not 0 < len(data) <= 3_000_000:
        raise RuntimeError("retained verdict is empty or oversized")
    return data


def claim_finalization(packet: str, policy: str, scope: str, model: str, behavior: str,
                       round_number: int | None, cap: int | None) -> tuple[dict, bool] | None:
    """Claim the earlier verdict in the same transaction that checks its original no-write receipt."""
    from . import review_budget, review_continuation
    requested = review_continuation._ordinary.get()
    if not requested or not requested[1]:
        return None
    root, generation = requested[1].split(":")
    database, call = review_receipt._call.get()
    with caller_store.connect(database) as conn:
        conn.execute("begin immediate")
        previous = conn.execute("select artifact,status,error_code,action,outcome,resources_settled_at,resource_ownership,"
                                "response_path,review_id,receipts,review_comments,head_sha,actor,behavior,repo,pr_id,"
                                "expected_head,source,model from calls where id=?", (root,)).fetchone()
        current = conn.execute("select actor,behavior,repo,pr_id,expected_head,source,model,status,error_code,artifact "
                               "from calls where id=?", (call,)).fetchone()
        prior = json.loads(previous[0] or "{}") if previous else {}
        saved = prior.get("ordinary_finalization") or {}
        link = prior.get("review_resume") or {}
        if (not previous or not current or previous[1:5] != ("failed", "review_continuation_required", "not_started", "incomplete")
                or generation != "1" or (link.get("root_call"), link.get("generation"), link.get("slot")) != (root, 1, requested[0])
                or saved.get("claimed_by") not in (None, call) or type(saved.get("retry_at")) is not int
                or saved["retry_at"] > time() * 1000 or saved.get("round") != round_number or saved.get("cap") != cap
                or previous[12:] != current[:7] or current[1] != behavior or current[6] != model
                or current[7:9] != ("running", None) or prior.get("phase") != "reviewing"
                or json.loads(current[9] or "{}").get("phase") != "reviewing"
                or any(value is not None for value in previous[8:12])
                or not resource_ownership.publication_released(previous[5], previous[6], prior)):
            raise review_budget.ReviewLimitError("Retained review lacks its settled, unsubmitted original Call",
                                                "review_contract_violation")
        value = _retained_verdict(previous[7], root)
        if saved.get("verdict_sha") != sha256(value).hexdigest():
            raise review_budget.ReviewLimitError("The original review verdict has changed", "review_contract_violation")
        saved["claimed_by"] = call
        conn.execute("update calls set artifact=? where id=?", (json.dumps(prior), root))
        conn.execute("update calls set artifact=json_set(artifact,'$.finalization_origin',?) where id=?", (root, call))
        if saved.get("basis") != review_continuation.analysis_basis(json.loads(packet), policy + "\n" + scope):
            return None
        checkpoint = prior["review_checkpoint"]
        review_budget.limit_remaining((checkpoint["allowance_ms"] - checkpoint["spent_ms"]) / 1000)
        return json.loads(value), saved["inspection_finished"]


class OrdinaryEvidence:
    def __init__(self, packet: str, system: str, prompt: str, model: str, command: list[str] | None):
        from .review_continuation import analysis_basis
        bound = review_receipt._call.get()
        if bound is None:
            raise RuntimeError("ordinary evidence requires its native Call")
        self.database, self.call = bound
        self.root = uuid4().hex
        self.basis = analysis_basis(json.loads(packet), "")
        with caller_store.connect(self.database) as conn:
            conn.execute("begin immediate")
            row = conn.execute("select status,error_code,artifact from calls where id=?", (self.call,)).fetchone()
            if not row or row[0] != "running" or row[1] is not None:
                raise RuntimeError("ordinary evidence lost its running Call")
            artifact = json.loads(row[2] or "{}")
            prior = artifact.get("ordinary_evidence") or {}
            if artifact.get("phase") != "reviewing" or prior.get("state") == "active":
                raise RuntimeError("ordinary evidence already has an active review")
            review_evidence.initialize(conn)
            conn.execute("create table if not exists ordinary_review_links "
                         "(root text primary key,call_id text not null,state text not null,generation integer)")
            conn.execute("create index if not exists ordinary_review_links_call on ordinary_review_links(call_id)")
            conn.execute("create unique index if not exists ordinary_review_one_active on ordinary_review_links(call_id) where state='active'")
            conn.execute("create unique index if not exists ordinary_review_generation on ordinary_review_links(call_id,generation) where generation is not null")
            if prior:
                root = prior.get("root")
                if prior.get("state") != "superseded" or not isinstance(root, str) \
                        or not re.fullmatch(r"[0-9a-f]{32}", root) \
                        or conn.execute("select 1 from ordinary_review_links where root=? and call_id=? and state='superseded'",
                                        (root, self.call)).fetchone() is None:
                    raise RuntimeError("ordinary evidence lacks its original supersession")
            if conn.execute("select 1 from review_evidence_epochs where root=?", (self.root,)).fetchone():
                raise RuntimeError("ordinary evidence identity is already in use")
            conn.execute("insert into ordinary_review_links values (?,?,?,?)", (self.root, self.call, "active", None))
            values = [{"type": "basis", "packet": json.loads(packet)}]
            if command is not None:
                values.extend([{"type": "request", "model": model, "system": system, "prompt": prompt},
                               {"type": "native_request", "provider": "claude", "command": command, "input": prompt}])
            for sequence, value in enumerate(values):
                self._record(conn, sequence, value)
            artifact["ordinary_evidence"] = {"root": self.root, "basis": self.basis, "state": "active", "sequence": len(values) - 1}
            conn.execute("update calls set artifact=? where id=?", (json.dumps(artifact), self.call))

    def _record(self, conn, sequence, value):
        packed = review_evidence.prepare(value)
        review_evidence.admit_storage(caller_store.directory(self.database.parent), len(packed[0]))
        review_evidence.record(conn, self.root, 0, sequence, basis=self.basis, value=value, packed=packed)

    def wait_for_quota(self, error, packet: str, policy: str, scope: str, actor: str, head: str, behavior: str,
                       round_number: int | None, cap: int | None, inspection_finished: bool) -> None:
        from . import review_budget, review_continuation
        requested = review_continuation._ordinary.get()
        value = json.loads(packet)
        if not requested or requested[1] or review_receipt.get() is not None or not review_continuation.ordinary_restart_allowed(
                value["repository"], str(value["pull_number"]), actor, head, behavior):
            return
        usage = review_budget.usage()
        basis = review_continuation.analysis_basis(value, policy + "\n" + scope)
        with caller_store.connect(self.database) as conn:
            conn.execute("begin immediate")
            row = conn.execute("select response_path,artifact,model from calls where id=? and status='running' and error_code is null "
                               "and review_id is null and receipts is null and head_sha is null "
                               "and json_extract(artifact,'$.phase')='reviewing'", (self.call,)).fetchone()
            if not row:
                return
            artifact = json.loads(row[1])
            if artifact.get("review_response", {}).get("model") != row[2] or artifact.get("ordinary_finalization"):
                return
            verdict = _retained_verdict(row[0], self.call)
            link = {"root_call": self.call, "generation": 1, "basis": basis, "slot": requested[0]}
            spent = int(usage["used_seconds"] * 1000)
            allowance = int(usage["total_seconds"] * 1000)
            artifact.update(review_resume=link,
                            review_checkpoint={**{key: link[key] for key in ("root_call", "generation", "basis")},
                                "unit": 1, "required_units": 1, "attempts": 1, "spent_ms": spent,
                                "allowance_ms": allowance, "last_progress_at": int(time() * 1000), "progress_call": self.call},
                            review_finalization_quota_reset_at=error.reset_at_ms,
                            ordinary_finalization={"basis": basis, "verdict_sha": sha256(verdict).hexdigest(),
                                "retry_at": error.reset_at_ms, "round": round_number, "cap": cap,
                                "inspection_finished": inspection_finished})
            conn.execute("update calls set artifact=? where id=?", (json.dumps(artifact), self.call))
        raise review_continuation.Continuation(str(error), {"outcome": "continuation_required", "root_call": self.call,
            "generation": 1, "unit": 1, "remaining_ms": max(0, allowance - spent), "attempts": 1,
            "publication_started": False})

    @classmethod
    def active(cls, packet: str):
        """Continue the original evidence when Caller changes recovery provider."""
        from .review_continuation import analysis_basis
        bound = review_receipt._call.get()
        if bound is None:
            return None
        database, call = bound
        basis = analysis_basis(json.loads(packet), "")
        with caller_store.connect(database) as conn:
            row = conn.execute("select status,error_code,artifact from calls where id=?", (call,)).fetchone()
            if not row or row[0] != "running" or row[1] is not None:
                raise RuntimeError("ordinary evidence lost its running Call")
            artifact = json.loads(row[2] or "{}")
            link = artifact.get("ordinary_evidence") or {}
            if link.get("state") != "active":
                return None
            root = link.get("root")
            if not isinstance(root, str) or not re.fullmatch(r"[0-9a-f]{32}", root) \
                    or link.get("basis") != basis or artifact.get("phase") != "reviewing" \
                    or conn.execute("select 1 from ordinary_review_links where root=? and call_id=? and state='active'",
                                    (root, call)).fetchone() is None \
                    or review_evidence.basis_packet(conn, root, 0) != json.loads(packet):
                raise RuntimeError("recovery evidence differs from its original review")
        result = cls.__new__(cls)
        result.database, result.call, result.root, result.basis = database, call, root, basis
        return result

    def event(self, value):
        with caller_store.connect(self.database) as conn:
            conn.execute("begin immediate")
            row = conn.execute("select artifact from calls where id=?", (self.call,)).fetchone()
            artifact = json.loads(row[0] or "{}") if row else {}
            link = artifact.get("ordinary_evidence") or {}
            if link.get("root") != self.root or link.get("basis") != self.basis or link.get("state") != "active":
                raise RuntimeError("ordinary evidence lost its original review")
            link["sequence"] += 1
            self._record(conn, link["sequence"], value)
            conn.execute("update calls set artifact=? where id=?", (json.dumps(artifact), self.call))

    def flag_incomplete(self):
        """Preserve a publication receipt even when native evidence cannot be stored."""
        from .review_continuation import record_evidence_gap
        try:
            with caller_store.connect(self.database) as conn:
                conn.execute("begin immediate")
                row = conn.execute("select artifact from calls where id=?", (self.call,)).fetchone()
                if row is None:
                    raise RuntimeError("ordinary evidence lost its Call")
                artifact = json.loads(row[0] or "{}")
                record_evidence_gap(conn, self.call, artifact, self.root, 0, "incomplete",
                                    message="Review replay evidence could not be retained.")
                conn.execute("update calls set artifact=? where id=?", (json.dumps(artifact), self.call))
        except Exception as error:
            print(f"[agent-interface] Review evidence gap could not be recorded ({type(error).__name__}).",
                  file=sys.stderr)
        progress.review_evidence_warning()

    def finish(self, *, output: str | None = None, stderr: str | None = None,
               returncode: int | None = None, cause: str | None = None):
        from .review_continuation import record_evidence_gap
        with caller_store.connect(self.database) as conn:
            conn.execute("begin immediate")
            row = conn.execute("select artifact from calls where id=?", (self.call,)).fetchone()
            artifact = json.loads(row[0] or "{}") if row else {}
            link = artifact.get("ordinary_evidence") or {}
            if link.get("root") != self.root or link.get("basis") != self.basis or link.get("state") != "active":
                raise RuntimeError("ordinary evidence lost its original review")
            sequence = link["sequence"]
            if cause is not None:
                for stream, content in (("stdout", output or ""), ("stderr", stderr or "")):
                    for index in range(0, len(content), 4_000_000):
                        sequence += 1
                        self._record(conn, sequence, {"type": "native_chunk", "stream": stream,
                                                     "index": index // 4_000_000, "text": content[index:index + 4_000_000]})
                sequence += 1
                self._record(conn, sequence, {"type": "native_incomplete", "cause": cause})
            else:
                chunks = [output[index:index + 4_000_000] for index in range(0, len(output or ""), 4_000_000)] or [""]
                if len(chunks) == 1:
                    sequence += 1
                    self._record(conn, sequence, {"type": "native_result", "returncode": returncode, "stdout": chunks[0]})
                else:
                    for index, chunk in enumerate(chunks):
                        sequence += 1
                        self._record(conn, sequence, {"type": "native_chunk", "index": index, "text": chunk})
                    sequence += 1
                    self._record(conn, sequence, {"type": "native_result", "returncode": returncode, "chunks": len(chunks)})
                sequence += 1
                self._record(conn, sequence, {"type": "response", "stdout_sha256": sha256((output or "").encode()).hexdigest()})
            link["sequence"] = sequence
            coverage = review_evidence.coverage(conn, self.root, 0)
            if cause is not None and coverage != "native_stream_recorded":
                record_evidence_gap(conn, self.call, artifact, self.root, 0, coverage,
                                    message="Ordinary review replay evidence is incomplete or unverified.")
            conn.execute("update calls set artifact=? where id=?", (json.dumps(artifact), self.call))

    def supersede(self, fresh: str, *, repository: str, number: str, actor: str, head: str, behavior: str):
        from .review_continuation import analysis_basis, changed_fields, record_evidence_gap
        new_packet = json.loads(fresh)
        if (new_packet.get("repository"), str(new_packet.get("pull_number")), new_packet.get("head_sha")) != \
                (repository, str(number), head):
            raise RuntimeError("ordinary review inputs differ from their original target")
        with caller_store.connect(self.database) as conn:
            conn.execute("begin immediate")
            row = conn.execute("select status,error_code,actor,repo,pr_id,expected_head,behavior,review_id,receipts,"
                               "review_comments,head_sha,artifact from calls where id=?", (self.call,)).fetchone()
            if not row:
                raise RuntimeError("ordinary review lost its Call")
            status, code, owner, repo, pull, expected, kind, review_id, receipts, comments, observed, raw = row
            artifact = json.loads(raw or "{}")
            link, context, failure = artifact.get("ordinary_evidence") or {}, artifact.get("review_context") or {}, artifact.get("github_failure") or {}
            if not (status == "running" and code is None and str(owner).lower() == actor.lower()
                    and str(repo).lower() == repository.lower() and str(pull) == str(number) and expected == head
                    and kind == behavior and all(value is None for value in (review_id, receipts, comments, observed))
                    and artifact.get("phase") == "reviewing" and context.get("head_sha") == head
                    and str(context.get("repository", "")).lower() == repository.lower()
                    and str(context.get("pull_number")) == str(number) and failure.get("submission") in (None, "none")
                    and link.get("root") == self.root and link.get("basis") == self.basis and link.get("state") == "active"):
                raise RuntimeError("ordinary review publication or ownership must be reconciled")
            previous = review_evidence.basis_packet(conn, self.root, 0)
            if previous is None:
                raise RuntimeError("ordinary review is missing its original packet")
            new_basis = analysis_basis(new_packet, "")
            if self.basis == new_basis:
                raise RuntimeError("ordinary review inputs did not change")
            response = json.dumps(artifact.get("review_response"), ensure_ascii=False, separators=(",", ":")).encode()
            reference = {"id": uuid4().hex, "sha256": sha256(response).hexdigest(), "bytes": len(response)}
            review_evidence.admit_storage(caller_store.directory(self.database.parent), len(response))
            review_evidence.put_artifact(conn, self.root, 0, reference, response)
            coverage = review_evidence.supersede(conn, self.root, 0, basis=self.basis, next_basis=new_basis,
                                                 changed_fields=changed_fields(previous, new_packet), now=time())
            link.update(state="superseded", coverage=coverage, response=reference)
            previous_budget = artifact.get("ordinary_budget") or {"generation": 0}
            generation = previous_budget.get("generation")
            if type(generation) is not int or generation < 0:
                raise RuntimeError("ordinary review budget generation is invalid")
            artifact["ordinary_budget"] = {"generation": generation + 1, "root": self.root,
                                           "from": self.basis, "to": new_basis}
            artifact.pop("review_response", None)
            if coverage != "native_stream_recorded":
                record_evidence_gap(conn, self.call, artifact, self.root, 0, coverage)
            changed = conn.execute("update ordinary_review_links set state='superseded',generation=? "
                                   "where root=? and call_id=? and state='active' and generation is null",
                                   (generation + 1, self.root, self.call)).rowcount
            if changed != 1:
                raise RuntimeError("ordinary review evidence index differs from its original Call")
            conn.execute("update calls set artifact=? where id=?", (json.dumps(artifact), self.call))
        if coverage != "native_stream_recorded":
            progress.review_evidence_warning()


def capture_ask(ask, evidence: OrdinaryEvidence):
    """Retain each native request before it reaches a structured provider."""
    from .review_continuation import InputsChanged, native_file_inputs

    def captured(work, model, system, prompt, schema, observer, timeout):
        evidence.event({"type": "request", "model": model.identity, "system": system, "prompt": prompt, "schema": schema})

        class EvidenceWatch:
            def __getattr__(self, name):
                return getattr(observer, name)

            def run(self, command, *, input, cwd, timeout, env, provider=None):
                files = native_file_inputs(command, work)
                evidence.event({"type": "native_request", "provider": provider, "command": command, "input": input, "files": files})
                try:
                    done = observer.run(command, input=input, cwd=cwd, timeout=timeout, env=env, provider=provider)
                except BaseException as error:
                    if isinstance(error, InputsChanged):
                        for stream, content in (("stdout", error.stdout), ("stderr", error.stderr)):
                            for index in range(0, len(content), 4_000_000):
                                evidence.event({"type": "native_chunk", "stream": stream, "index": index // 4_000_000,
                                                "text": content[index:index + 4_000_000]})
                    evidence.event({"type": "native_incomplete", "cause": type(error).__name__})
                    raise
                chunks = [done.stdout[index:index + 4_000_000] for index in range(0, len(done.stdout), 4_000_000)]
                if len(chunks) <= 1:
                    evidence.event({"type": "native_result", "returncode": done.returncode, "stdout": done.stdout})
                else:
                    for index, chunk in enumerate(chunks):
                        evidence.event({"type": "native_chunk", "index": index, "text": chunk})
                    evidence.event({"type": "native_result", "returncode": done.returncode, "chunks": len(chunks)})
                return done

        response = ask(work, model, system, prompt, schema, EvidenceWatch(), timeout)
        evidence.event({"type": "response", "output": response})
        return response

    return captured


class DeadlineRenewal:
    """Consume each committed changed-basis proof at most once."""
    def __init__(self, database, call_id):
        self.database, self.call_id, self.generation, self.identity = database, call_id, 0, None

    def consume(self) -> bool:
        with caller_store.connect(self.database, timeout=1) as conn:
            conn.execute("begin")
            row = conn.execute("select status,error_code,behavior,expected_head,artifact from calls where id=? "
                               f"and {resource_ownership.MANAGED_CALLS}",
                               (self.call_id,)).fetchone()
            if not row or row[0] != "running" or row[1] is not None or row[2] not in {"pr_review", "pr_approve"}:
                return False
            artifact = json.loads(row[4] or "{}")
            budget, context = artifact.get("ordinary_budget") or {}, artifact.get("review_context") or {}
            generation, root, old, fresh = budget.get("generation"), budget.get("root"), budget.get("from"), budget.get("to")
            epoch = budget.get("epoch", 0)
            if budget.get("kind", "ordinary") != "ordinary" or type(epoch) is not int or epoch != 0 \
                    or type(generation) is not int or generation <= self.generation or root == self.identity or not isinstance(root, str) \
                    or not re.fullmatch(r"[0-9a-f]{32}", root) or not isinstance(old, str) or not isinstance(fresh, str) \
                    or not re.fullmatch(r"[0-9a-f]{64}", old) or not re.fullmatch(r"[0-9a-f]{64}", fresh) or old == fresh \
                    or context.get("head_sha") != row[3] or artifact.get("phase") not in {"reviewing", "submitting_review", "review_submitted"}:
                return False
            proof = conn.execute("select e.basis,e.next_basis,e.superseded_at,l.state,l.generation from review_evidence_epochs e "
                                 "join ordinary_review_links l on l.root=e.root where e.root=? and e.epoch=0 and l.call_id=?",
                                 (root, self.call_id)).fetchone()
            if not proof or proof[0] != old or proof[1] != fresh or proof[2] is None \
                    or proof[3] != "superseded" or proof[4] != generation:
                return False
            self.generation, self.identity = generation, root
            return True
