import json
import os
from pathlib import Path
from subprocess import CompletedProcess

from agent_interface import atoms


def test_only_provisional_probe_receives_private_prior_inputs(tmp_path, monkeypatch):
    head = "a" * 40
    pr = "https://github.com/o/r/pull/1"
    original = {"repository": "o/r", "pull_number": 1, "head_sha": head,
                "linked_issues": [{"number": 7, "body": "retained"}]}
    seen = []
    monkeypatch.setattr(atoms.review_budget, "timeout", lambda *args, **kwargs: 30)

    def runner(args, **kwargs):
        for flag in ("--provisional-packet", "--verified-issues"):
            if flag not in args:
                continue
            path = Path(args[args.index(flag) + 1])
            assert os.stat(path).st_mode & 0o777 == 0o600
            expected = {"packet": original, "force_issues": [7]} if flag == "--provisional-packet" else original["linked_issues"]
            assert json.loads(path.read_text()) == expected
            seen.append((flag, path))
        return CompletedProcess(args, 0, json.dumps(original), "")

    packet = json.dumps(original)
    assert json.loads(atoms.fresh_review_packet(str(tmp_path), pr, "reviewer", head, packet,
                                                 command_runner=runner, provisional=True, force_issues=[7])) == original
    assert len(seen) == 1 and seen[0][0] == "--provisional-packet" and not seen[0][1].exists()
    atoms.fresh_review_packet(str(tmp_path), pr, "reviewer", head, packet, command_runner=runner)
    assert len(seen) == 2 and seen[1][0] == "--verified-issues" and not seen[1][1].exists()
