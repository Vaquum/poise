import asyncio
import json
import shutil
from pathlib import Path

from github_interface.atoms.review_checkout import checkout
from github_interface.atoms.pulls import get_pull
from github_interface.context import expected_head, pull_number, repository, since_head

REQUIRE_TOKEN_USER = True


async def run(client, payload):
    owner, repo = repository(payload)
    number = pull_number(payload)
    head = expected_head(payload)
    base = expected_head({"expected_head": payload.get("base_sha")})
    merge_base = expected_head({"expected_head": payload.get("merge_base_sha")})
    since = since_head(payload)
    if since is not None and (since != merge_base or payload.get("diff_files_json") is not None):
        raise ValueError("incremental checkout differs from the pinned review diff")
    path = Path(str(payload.get("path") or ""))
    result = {"action": "checkout_review", "repository": f"{owner}/{repo}", "path": str(path)}
    pull = await get_pull(client, owner, repo, number)
    if pull["head"]["sha"] != head or pull["base"]["sha"] != base:
        return {**result, "outcome": "superseded", "head_sha": expected_head({"expected_head": pull["head"]["sha"]})}
    comparison = await client.get(f"/repos/{owner}/{repo}/compare/{base}...{head}", params={"page": 2, "per_page": 1})
    actual_base = expected_head({"expected_head": comparison["merge_base_commit"]["sha"]})
    if since is not None:
        previous = await client.get(f"/repos/{owner}/{repo}/compare/{base}...{since}", params={"page": 2, "per_page": 1})
        if previous["merge_base_commit"]["sha"] != actual_base:
            raise RuntimeError("review checkout base moved since the previous review")
    elif actual_base != merge_base:
        raise RuntimeError("review checkout merge base differs from the PR packet")
    trees = await asyncio.gather(*(client.get(f"/repos/{owner}/{repo}/git/trees/{sha}", params={"recursive": 1})
                                   for sha in (head, actual_base)))
    options = {"diff_files": json.loads(payload["diff_files_json"])} if payload.get("diff_files_json") is not None else {}
    info = await asyncio.to_thread(checkout, owner, repo, head, actual_base, client.token, path, *trees, **options)
    try:
        latest = await get_pull(client, owner, repo, number)
        if latest["head"]["sha"] != head or latest["base"]["sha"] != base:
            observed_head = expected_head({"expected_head": latest["head"]["sha"]})
            shutil.rmtree(path)
            return {**result, "outcome": "superseded", "head_sha": observed_head}
    except BaseException:
        shutil.rmtree(path, ignore_errors=True)
        raise
    return {**result, **info, **({"diff_base_sha": since} if since is not None else {})}
