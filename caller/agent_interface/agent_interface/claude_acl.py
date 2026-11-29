from __future__ import annotations

import json
import os
from pathlib import Path


def tools_arg(rules: list[str]) -> str:
    return ",".join(sorted({rule.split("(", 1)[0] for rule in rules}))


def settings(rules: list[str], review_gate: str | None = None, output_tokens: int | None = None, review_receipt: str | None = None, review_root: str | None = None, review_input_guard: bool = False) -> str:
    config = {"permissions": {"allow": rules}, "defaultMode": "dontAsk"}
    if review_gate:
        config["env"] = {"AGENT_INTERFACE_REVIEW_GATE": review_gate}
    if review_receipt:
        config.setdefault("env", {})["AGENT_INTERFACE_REVIEW_RECEIPT"] = review_receipt
        for key in ("AGENT_INTERFACE_RECEIPT_DB", "AGENT_INTERFACE_RECEIPT_CALL", "AGENT_INTERFACE_DATA_DIR", "POISE_NATIVE_CONTROL"):
            if key in os.environ:
                config["env"][key] = os.environ[key]
    if review_root:
        config.setdefault("env", {})["GITHUB_INTERFACE_REVIEW_ROOT"] = review_root
    if review_input_guard:
        config.setdefault("env", {})["AGENT_INTERFACE_REVIEW_INPUT_GUARD"] = "1"
    if output_tokens is not None:
        config.setdefault("env", {})["CLAUDE_CODE_MAX_OUTPUT_TOKENS"] = str(output_tokens)
    return json.dumps(config)


def bash_patterns(rules: list[str]) -> list[str]:
    return [rule[5:-1] for rule in rules if rule.startswith("Bash(") and rule.endswith(")")]


def env(rules: list[str]) -> dict[str, str]:
    e = os.environ.copy()
    patterns = bash_patterns(rules)
    if patterns:
        guard = Path(__file__).with_name("bash_guard.py")
        # Installed read-only, as in Poise's workspace image, the guard is
        # executable already and only its owner, root, may chmod it.
        if not os.access(guard, os.X_OK):
            guard.chmod(guard.stat().st_mode | 0o111)
        e["AGENT_INTERFACE_BASH_ALLOW"] = json.dumps(patterns)
        e["CLAUDE_CODE_SHELL_PREFIX"] = str(guard)
    return e
