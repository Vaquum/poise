"""Replay a replacement blocked by two earlier-epoch Caller records."""

import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest


DEPLOY = Path(__file__).resolve().parents[1]
OLD = "057f713c83759bdfd2d423ffcd32478adedb5b37"
TARGET = "8f44d27571999cd97225e0100b9ed82962b2d7a7"
BRIDGE = "a" * 40
TARGET_IMAGE = "sha256:" + "b" * 64
BRIDGE_IMAGE = "sha256:" + "c" * 64
ROLLOUT = TARGET + ".a1B2c3"
HOLD = "03887aeff5d849d1bb1cf70f6f5d2b64"
SECOND_HOLD = "e2cba415488f4cf29e66e2f590ff7dc2"
OLD_BASE = "90601495fdeca69b"
TARGET_BASE = "59056e51e2dbad06"

FAKE_DOCKER = r'''#!/usr/bin/env python3
import json, os, subprocess, sys
from pathlib import Path

file = Path(os.environ["BOOTSTRAP_TEST_STATE"])
s = json.loads(file.read_text())
args = sys.argv[1:]
cmd = args[0]
action = cmd
if args[:2] == ["image", "inspect"]:
    action = "bridge-image" if args[-1] == s["bridge_image"] else "target-image"
elif cmd == "exec":
    if args[2] == "node":
        action = "health" if "/api/service/health" in args[5] else "node-deps"
    elif args[2].endswith("/venv/bin/python"):
        action = "python-deps"
    else:
        assert args[2] == "curl" and args[-1].endswith("/api/service/switch")
        action = "switch"
s["calls"].append(action)
file.write_text(json.dumps(s))
if cmd == "version":
    print("24.0.0")
elif cmd == "compose":
    assert args == ["compose", "version"]
elif action == "target-image":
    print(s["target_image"], s["target"], s["target_base"])
elif action == "bridge-image":
    print(s["bridge_image"], "runtime", s["bridge"], s["bridge_base"])
elif cmd == "inspect":
    print(s["container"], "true true alice", s["base"], "runsc", s["mount"])
elif action == "health":
    assert args[1] in (s["container"], s.get("original_container"))
    script = "globalThis.fetch = async () => ({ok:true,json:async () => (" + json.dumps(s["health"]) + ")});\n" + args[5]
    sys.exit(subprocess.run(["node", *args[3:5], script, *args[6:]]).returncode)
elif cmd == "run":
    assert args[-1] == s["bridge_image"] and "--activate" not in args
    assert args[args.index("--network") + 1] == "none"
    assert args[args.index("--runtime") + 1] == "runsc"
    assert args[args.index("--pull=never") + 1] == "--runtime"
    assert args[args.index("--mount") + 1] == "type=volume,source=poise-home-alice,target=/home/poise"
    if s.get("during_install") == "superseded":
        Path(s["pointer"]).write_text("8" * 40 + ".a1B2c3\n")
    elif s.get("during_install") == "container":
        # The old ID still answers after the workspace name moves.
        s["original_container"] = s["container"]
        s["container"] = "5" * 64
    elif s.get("during_install") == "hold":
        s["health"]["nativeCleanupHold"]["callId"] = "5" * 32
    elif s.get("during_install") == "transition":
        s["health"]["desiredRelease"] = "6" * 40
    elif s.get("during_install") == "error":
        sys.exit(1)
    file.write_text(json.dumps(s))
elif action in ("node-deps", "python-deps"):
    assert args[1] in (s["container"], s.get("original_container"))
    if s.get("incompatible") == action:
        sys.exit(1)
elif action == "switch":
    assert args[1] in (s["container"], s.get("original_container"))
    submitted = json.loads(args[args.index("--data-binary") + 1])
    assert submitted == {"release": s["bridge"]}
    if s.get("switch_refused"):
        sys.exit(1)
    s["health"]["desiredRelease"] = s["bridge"]
    file.write_text(json.dumps(s))
    print(json.dumps({"release": s["bridge"], "switching": True}))
else:
    raise AssertionError(args)
'''


@unittest.skipUnless(shutil.which("node"), "health validation uses the runtime's Node")
class BootstrapWorkspaceReleaseTest(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        self.deploy = self.root / "deploy"
        self.deploy.mkdir()
        tools = self.root / "bin"
        tools.mkdir()
        for filename in ("bootstrap-workspace-release.sh", "lib.sh"):
            shutil.copy2(DEPLOY / filename, self.deploy / filename)
        for filename, script in {"docker": FAKE_DOCKER, "uname": "#!/bin/sh\necho Linux\n",
                                 "stat": "#!/bin/sh\necho 600\n", "flock": "#!/bin/sh\nexit \"${BOOTSTRAP_TEST_LOCK:-0}\"\n"}.items():
            executable = tools / filename
            executable.write_text(script)
            executable.chmod(0o700)
        (self.deploy / ".env").write_text("POISE_DOMAIN=poise.test\nPOISE_GITHUB_CLIENT_ID=test\n"
                                         "POISE_GITHUB_CLIENT_SECRET=test\nPOISE_ADMINS=alice\nPOISE_ACME_EMAIL=test@poise.test\n")
        store = self.deploy / ".env.workspace-proof.rollouts"
        store.mkdir()
        pointer = store / "current"
        pointer.write_text(ROLLOUT + "\n")
        self.receipt = store / ROLLOUT
        self.initial_receipt = f"{TARGET}\n{TARGET_IMAGE}\npoise-runtime:latest\nalice \npending\n2026-11-28T18:55:00Z\n"
        self.receipt.write_text(self.initial_receipt)
        (store / (ROLLOUT + ".applied")).touch()
        self.state_path = self.root / "state.json"
        self.env = {**os.environ, "PATH": f"{tools}:{os.environ['PATH']}", "BOOTSTRAP_TEST_STATE": str(self.state_path)}
        self.state = {
            "calls": [], "pointer": str(pointer), "container": "d" * 64, "mount": "volume:poise-home-alice",
            "base": OLD_BASE, "bridge": BRIDGE, "bridge_base": OLD_BASE, "bridge_image": BRIDGE_IMAGE,
            "target": TARGET, "target_base": TARGET_BASE, "target_image": TARGET_IMAGE,
            "retained": [HOLD, SECOND_HOLD],
            "health": {"ok": True, "mode": "service", "release": OLD, "version": OLD, "desiredRelease": OLD,
                       "draining": False, "switching": None, "unsettledNativeCalls": 2, "runningCallerCalls": 0,
                       "activeChatTurns": 0, "nativeCleanupHold": {"callId": HOLD, "reason": "original witness unavailable"}},
        }

    def run_bootstrap(self):
        self.state_path.write_text(json.dumps(self.state))
        result = subprocess.run(["bash", str(self.deploy / "bootstrap-workspace-release.sh"), ROLLOUT, "alice", BRIDGE_IMAGE],
                                env=self.env, capture_output=True, text=True, timeout=15)
        self.state = json.loads(self.state_path.read_text())
        self.assertEqual(self.receipt.read_text(), self.initial_receipt)
        self.assertEqual(self.state["retained"], [HOLD, SECOND_HOLD])
        return result

    def test_stages_matching_bridge_with_live_calls_and_chat_then_leaves_rollout_pending(self):
        self.state["health"].update(runningCallerCalls=1, activeChatTurns=1, unsettledNativeCalls=3)
        result = self.run_bootstrap()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.state["calls"][-8:],
                         ["health", "run", "node-deps", "python-deps", "target-image", "inspect", "health", "switch"])
        self.assertIn("Verify the normal drain and target release", result.stdout)
        self.assertEqual(self.state["health"]["release"], OLD)
        self.assertEqual(self.state["health"]["desiredRelease"], BRIDGE)
        self.assertEqual(self.state["health"]["activeChatTurns"], 1)

    def test_refuses_on_conflicting_base_hold_metadata_or_existing_transition(self):
        for mutation, message in (
                ({"base": TARGET_BASE}, "already matches"),
                ({"bridge_base": TARGET_BASE}, "distinct Poise release"),
                ({"mount": "volume:foreign"}, "no verified running container"),
                ({"health": {**self.state["health"], "nativeCleanupHold": None}}, "unclassified cleanup hold"),
                ({"health": {**self.state["health"], "desiredRelease": TARGET}}, "pending transition"),
        ):
            with self.subTest(mutation=mutation):
                previous = self.state
                self.state = {**previous, **mutation, "calls": []}
                result = self.run_bootstrap()
                self.assertNotEqual(result.returncode, 0)
                self.assertIn(message, result.stderr)
                self.assertNotIn("run", self.state["calls"])
                self.state = previous

    def test_failed_install_and_compatibility_check_never_request_a_switch(self):
        for error, value in (("during_install", "error"), ("incompatible", "node-deps"), ("incompatible", "python-deps")):
            with self.subTest(check=value):
                self.state.update({error: value, "calls": []})
                result = self.run_bootstrap()
                self.assertNotEqual(result.returncode, 0)
                self.assertNotIn("switch", self.state["calls"])
                self.assertEqual(self.state["health"]["release"], OLD)
                del self.state[error]

    def test_refused_switch_returns_failure_and_running_bridge_is_not_completion(self):
        self.state["switch_refused"] = True
        result = self.run_bootstrap()
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("switch was not confirmed", result.stderr)
        self.state["calls"] = []
        self.state["health"].update(release=BRIDGE, desiredRelease=BRIDGE, version=BRIDGE)
        self.state["health"]["nativeCleanupHold"]["retainedCalls"] = 2
        result = self.run_bootstrap()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("still needs verification", result.stdout)
        self.assertNotIn("run", self.state["calls"])

    def test_replaced_container_new_hold_and_superseded_rollout_fence_switch(self):
        for change, reason in (
                ("container", "workspace alice changed during bridge installation"),
                ("hold", "workspace alice changed its cleanup or release state during installation"),
                ("transition", "workspace alice changed its cleanup or release state during installation"),
                ("superseded", "is no longer current"),
        ):
            with self.subTest(change=change):
                previous = self.state
                self.state = {**previous, "calls": [], "during_install": change}
                result = self.run_bootstrap()
                self.assertNotEqual(result.returncode, 0)
                self.assertIn(reason, result.stderr)
                self.assertIn("run", self.state["calls"])
                self.assertNotIn("switch", self.state["calls"])
                self.state = previous

    def test_lock_conflict_is_reported_without_inspecting_or_writing_a_workspace(self):
        self.env["BOOTSTRAP_TEST_LOCK"] = "1"
        result = self.run_bootstrap()
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("owns the deployment lock", result.stderr)
        self.assertEqual(self.state["calls"], ["version", "compose"])
