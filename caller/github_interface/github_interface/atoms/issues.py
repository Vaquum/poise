import re
from typing import Any

from github_interface.client import GitHubClient


async def create_issue(client: GitHubClient, owner: str, repo: str, title: str, body: str) -> dict[str, Any]:
    return await client.post(f"/repos/{owner}/{repo}/issues", json={"title": title, "body": body})


async def read_issue(client: GitHubClient, owner: str, repo: str, issue_number: int) -> dict[str, Any]:
    return await client.get(f"/repos/{owner}/{repo}/issues/{issue_number}")


async def assign_issue(
    client: GitHubClient,
    owner: str,
    repo: str,
    issue_number: int,
    assignees: list[str],
) -> dict[str, Any]:
    return await client.post(
        f"/repos/{owner}/{repo}/issues/{issue_number}/assignees",
        json={"assignees": assignees},
    )


async def comment_issue(client: GitHubClient, owner: str, repo: str, issue_number: int, body: str) -> dict[str, Any]:
    return await client.post(f"/repos/{owner}/{repo}/issues/{issue_number}/comments", json={"body": body})


async def issue_comments(client: GitHubClient, owner: str, repo: str, issue_number: int) -> list[dict[str, Any]]:
    return await client.paginate(f"/repos/{owner}/{repo}/issues/{issue_number}/comments")


async def sub_issues(client: GitHubClient, owner: str, repo: str, issue_number: int) -> list[dict[str, Any]]:
    return await client.paginate(f"/repos/{owner}/{repo}/issues/{issue_number}/sub_issues")


async def edit_issue_body(client: GitHubClient, owner: str, repo: str, issue_number: int, body: str) -> dict[str, Any]:
    return await client.patch(f"/repos/{owner}/{repo}/issues/{issue_number}", json={"body": body})


async def edit_issue_comment(client: GitHubClient, owner: str, repo: str, comment_id: int, body: str) -> dict[str, Any]:
    return await client.patch(f"/repos/{owner}/{repo}/issues/comments/{comment_id}", json={"body": body})


async def linked_issues(client: GitHubClient, owner: str, repo: str, pull_number: int) -> list[dict[str, Any]]:
    url = f"https://github.com/{owner}/{repo}/pull/{pull_number}"
    data = await client.get("/search/issues", params={"q": f'repo:{owner}/{repo} type:issue in:body "{url}"'})
    return data["items"]


async def provisional_linked_issues(
    client: GitHubClient, owner: str, repo: str, pull_number: int, previous: list[dict[str, object]],
    *, force: list[int] | None = None,
) -> list[dict[str, object]]:
    """Cheap change detection only; never use as publication authority.

    GraphQL and REST search can disagree or lag. The caller must obtain an
    independent authoritative packet before publishing any side effect.
    """
    if not isinstance(previous, list) or any(not isinstance(item, dict) for item in previous):
        raise ValueError("invalid prior linked issues")
    if force is None:
        force = []
    if (not isinstance(force, list) or len(force) > 100
            or any(type(number) is not int or number < 1 for number in force) or len(set(force)) != len(force)):
        raise ValueError("invalid linked issue change hints")
    forced = set(force)
    old: dict[int, dict[str, object]] = {}
    for item in previous:
        number = item.get("number")
        if type(number) is not int or number < 1 or number in old:
            raise ValueError("invalid prior linked issue identity")
        old[number] = item
    url = f"https://github.com/{owner}/{repo}/pull/{pull_number}"
    link = re.compile(re.escape(url) + r"(?![0-9])", re.IGNORECASE)
    result = await client.graphql(
        """query($q:String!){search(query:$q,type:ISSUE,first:30){issueCount nodes{
          __typename ... on Issue{number updatedAt}
        }}}""",
        {"q": f'repo:{owner}/{repo} type:issue in:body "{url}"'},
    )
    try:
        nodes, count = result["search"]["nodes"], result["search"]["issueCount"]
    except (KeyError, TypeError) as error:
        raise ValueError("linked issue probe is incomplete") from error
    if not isinstance(nodes, list) or len(nodes) > 30 or type(count) is not int or count < len(nodes):
        raise ValueError("linked issue probe is incomplete")
    items, seen, verified = {}, set(), set()
    for node in nodes:
        if not isinstance(node, dict) or node.get("__typename") != "Issue":
            raise ValueError("linked issue probe returned a non-issue")
        number, updated = node.get("number"), node.get("updatedAt")
        if type(number) is not int or number < 1 or number in seen or not isinstance(updated, str) or not updated:
            raise ValueError("linked issue probe returned an invalid identity")
        seen.add(number)
        cached = old.get(number)
        if cached is not None and cached.get("updated_at") == updated and number not in forced:
            items[number] = cached
            continue
        current = await read_issue(client, owner, repo, number)
        if (not isinstance(current, dict) or current.get("number") != number
                or not isinstance(current.get("updated_at"), str)
                or (current.get("body") is not None and not isinstance(current.get("body"), str))
                or (number not in forced and current.get("updated_at") != updated)):
            raise ValueError("linked issue changed during the probe")
        verified.add(number)
        # REST issue Search supplies a score and omits closed_by. Neither is
        # review content; retain a known score for representation stability.
        current = {key: value for key, value in current.items() if key != "closed_by"}
        if cached is not None and "score" in cached:
            current["score"] = cached["score"]
        if link.search(current.get("body") or ""):
            items[number] = current
    if count > len(nodes) and set(old) != seen:
        # The two search APIs can rank a truncated result differently. Never
        # manufacture a change by swapping one partial page for another.
        raise ValueError("linked issue probe cannot reconcile a truncated search")
    # A mirror can observe a new link before Search indexes it. Verify that
    # exact issue directly instead of waiting for either search interface.
    for number in sorted(forced - seen):
        current = await read_issue(client, owner, repo, number)
        if (not isinstance(current, dict) or current.get("number") != number
                or not isinstance(current.get("updated_at"), str)
                or (current.get("body") is not None and not isinstance(current.get("body"), str))):
            raise ValueError("cannot verify changed linked issue")
        if link.search(current.get("body") or ""):
            current = {key: value for key, value in current.items() if key != "closed_by"}
            if number in old and "score" in old[number]:
                current["score"] = old[number]["score"]
            items[number] = current
            verified.add(number)
    result = [items[number] for number in [*old, *(number for number in items if number not in old)] if number in items]
    return await reconcile_linked_issues(client, owner, repo, pull_number, previous, result, verified=verified)


async def reconcile_linked_issues(client: GitHubClient, owner: str, repo: str, pull_number: int,
                                  previous: list[dict[str, object]], current: list[dict[str, object]], *,
                                  verified: set[int] | None = None) -> list[dict[str, object]]:
    """Verify previously observed links when a search index appears behind.

    Search results remain the discovery source; a direct issue read prevents
    either index from making a known, still-linked issue disappear or revert.
    """
    url = f"https://github.com/{owner}/{repo}/pull/{pull_number}"
    link = re.compile(re.escape(url) + r"(?![0-9])", re.IGNORECASE)
    seen: dict[int, dict[str, object]] = {}
    for issue in current:
        if not isinstance(issue, dict) or type(issue.get("number")) is not int or issue["number"] in seen:
            raise ValueError("invalid linked issue search result")
        seen[issue["number"]] = issue
    for prior in previous:
        if not isinstance(prior, dict) or type(prior.get("number")) is not int:
            raise ValueError("invalid previously reviewed issue")
        number = prior["number"]
        found = seen.get(number)
        if found is None and number in (verified or set()):
            continue  # The direct probe already proved that the link is gone.
        if found is not None and (found == prior or number in (verified or set())):
            continue
        direct = await read_issue(client, owner, repo, number)
        if (not isinstance(direct, dict) or direct.get("number") != number
                or (direct.get("body") is not None and not isinstance(direct["body"], str))):
            raise ValueError("cannot verify previously reviewed issue")
        if not link.search(direct.get("body") or ""):
            seen.pop(number, None)
            continue
        direct = {key: value for key, value in direct.items() if key != "closed_by"}
        if "score" in prior:
            direct["score"] = prior["score"]
        seen[number] = direct
    order = dict.fromkeys([*(item["number"] for item in current), *(item["number"] for item in previous)])
    return [seen[number] for number in order if number in seen]
