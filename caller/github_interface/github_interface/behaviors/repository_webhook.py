"""Manage only the webhook whose exact callback URL the workspace owns."""
import json
import re
from pathlib import Path
from urllib.parse import urlparse

from github_interface.client import GitHubClient

REQUIRE_TOKEN_USER = True
EVENTS = {"pull_request", "issues", "issue_comment", "pull_request_review", "pull_request_review_comment", "pull_request_review_thread"}


def _hook(value: dict, url: str) -> dict:
    config = value.get("config") or {}
    if (type(value.get("id")) is not int or value["id"] < 1 or config.get("url") != url
            or config.get("content_type") != "json" or str(config.get("insecure_ssl", "0")) != "0"
            or value.get("active") is not True or not EVENTS.issubset(set(value.get("events") or []))):
        raise ValueError("repository webhook configuration differs from the registered delivery contract")
    return {"hook_id": value["id"]}


async def run(client: GitHubClient, payload: dict) -> dict:
    repository, mode, url = payload["repository"], payload["mode"], payload["url"]
    if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9-]{0,38}/[A-Za-z0-9_.-]+", repository):
        raise ValueError("invalid webhook repository")
    target = urlparse(url)
    if (target.scheme != "https" or not target.netloc or target.username or target.password or target.query or target.fragment
            or not re.fullmatch(r"/api/github-webhooks/[a-f0-9-]{36}", target.path)):
        raise ValueError("webhook URL must be an HTTPS workspace delivery endpoint")
    root = f"/repos/{repository}"
    repo = await client.get(root)
    if type(repo.get("id")) is not int or repo["id"] < 1 or str(repo.get("full_name", "")).lower() != repository.lower():
        raise ValueError("GitHub returned a different webhook repository")
    if payload.get("repository_id") is not None and payload["repository_id"] != repo["id"]:
        raise ValueError("repository webhook immutable identity changed")
    hooks = await client.get(f"{root}/hooks", params={"per_page": 100})
    if not isinstance(hooks, list) or len(hooks) >= 100:
        raise ValueError("repository webhook inventory is unavailable or exceeds its read bound")
    matches = [hook for hook in hooks if isinstance(hook, dict) and (hook.get("config") or {}).get("url") == url]
    if len(matches) > 1:
        raise ValueError("multiple repository webhooks have this workspace delivery endpoint")
    if mode == "create":
        if matches:
            return {"repository_id": repo["id"], **_hook(matches[0], url)}
        secret = json.loads(Path(payload["config_file"]).read_text())["secret"]
        if not isinstance(secret, str) or not re.fullmatch(r"[a-f0-9]{64}", secret):
            raise ValueError("invalid repository webhook secret")
        value = await client.post(f"{root}/hooks", json={"name": "web", "active": True, "events": sorted(EVENTS),
                                  "config": {"url": url, "content_type": "json", "insecure_ssl": "0", "secret": secret}})
        return {"repository_id": repo["id"], **_hook(value, url)}
    if not matches:
        return {"repository_id": repo["id"], "hook_id": None, "deliveries": []}
    hook = _hook(matches[0], url)
    if payload.get("hook_id") is not None and payload["hook_id"] != hook["hook_id"]:
        raise ValueError("repository webhook identity changed")
    if mode == "delete":
        await client.request("DELETE", f"{root}/hooks/{hook['hook_id']}")
        return {"repository_id": repo["id"], "hook_id": None}
    if mode == "redeliver":
        delivery = payload.get("delivery_id")
        if type(delivery) is not int or delivery < 1:
            raise ValueError("invalid webhook delivery identity")
        await client.post(f"{root}/hooks/{hook['hook_id']}/deliveries/{delivery}/attempts")
        return {"repository_id": repo["id"], **hook}
    deliveries = []
    if mode == "recover":
        values = await client.get(f"{root}/hooks/{hook['hook_id']}/deliveries", params={"per_page": 100})
        if not isinstance(values, list):
            raise ValueError("GitHub webhook delivery history is unavailable")
        for value in values:
            if (not isinstance(value, dict) or type(value.get("id")) is not int
                    or not isinstance(value.get("guid"), str) or type(value.get("status_code")) not in (int, type(None))):
                raise ValueError("GitHub webhook delivery history is malformed")
            deliveries.append({key: value.get(key) for key in ("id", "guid", "delivered_at", "status_code", "redelivery")})
    return {"repository_id": repo["id"], **hook, "deliveries": deliveries, "truncated": len(deliveries) == 100}
