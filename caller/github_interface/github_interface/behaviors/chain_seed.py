"""One-process seed read for a single behavior chain observation.

Runs the three existing initial reads — issue, comments and publication
inspection — concurrently on one shared client, so one observation pays one
interpreter startup and one auth lookup instead of three. Each facet reuses
its existing behavior projection unchanged; any facet failure fails the
whole read, exactly like the previous three separate calls failing their
joint observation. Closed seeds without an owned PR, or with one confirmed closed
without merge, also resolve merged closing references separately from publication
ownership. There is no partial envelope:
a failed facet is an unavailable read, never an empty value.
"""
import asyncio
import json
from typing import Any

from github_interface.behaviors import issue_comments, issue_work, read_issue
from github_interface.client import GitHubClient
from github_interface.context import issue_number, repository, token_user
from github_interface import full_suite_repair, test_dependency
from github_interface.atoms.pulls import get_pull

REQUIRE_TOKEN_USER = True


async def run(client: GitHubClient, payload: dict[str, Any]) -> dict[str, Any]:
    owner, repo = repository(payload)
    number = issue_number(payload)
    actor = token_user(payload)
    branch = str(payload.get("branch") or "")
    if not issue_work.BRANCH.fullmatch(branch) or ".." in branch or "//" in branch:
        raise ValueError("chain-seed requires a poise/ branch")
    target = f"{owner}/{repo}"
    async def read_publication() -> tuple[dict[str, Any], dict[str, Any]]:
        read = await read_issue.run(client, payload)
        publication = await issue_work.run(client, {**payload, "mode": "inspect"},
                                           closed_seed=read["issue"].get("state") == "closed")
        return read, publication

    (read, publication), comments = await asyncio.gather(read_publication(), issue_comments.run(client, payload))
    result = {
        "action": "chain_seed",
        "repository": target,
        "issue_number": number,
        "actor": actor,
        "branch": branch,
        "issue": read["issue"],
        "comments": comments["comments"],
        "publication": publication,
    }
    if payload.get("test_dependency_json") is not None:
        result["test_dependency"] = await test_dependency.inspect(client, target, json.loads(payload["test_dependency_json"]), publication["base_sha"])
    if "external_merge" in publication:
        result["external_merge"] = publication.pop("external_merge")
    if read["issue"].get("state") == "closed" and read["issue"].get("title") == full_suite_repair.TITLE:
        pull = await get_pull(client, owner, repo, publication["pull_number"]) if publication["pull_number"] else None
        result["full_suite"] = await full_suite_repair.inspect(client, target, read["issue"], comments["comments"], pull)
    if publication["pull_number"] and publication["merged"] is False and issue_work.pre_pr_remediation(read["issue"], target):
        pull = await get_pull(client, owner, repo, publication["pull_number"])
        result["remediation"] = await issue_work.remediation_coverage(client, target, read["issue"], pull, publication["base_sha"])
    return result
