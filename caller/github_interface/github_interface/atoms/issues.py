import asyncio
import re
from collections.abc import Collection
from datetime import UTC, datetime, timedelta
from typing import Any

from github_interface.client import GitHubClient


_ISSUE_PAGE = 100
_INVENTORY_PAGES = 20
_RECENT_ISSUE_SECONDS = 180
_ISSUE_CONNECTION = """
    issues(first:100, after:$cursor, states:[OPEN,CLOSED], filterBy:{since:$since}, orderBy:{field:CREATED_AT,direction:ASC}) {
      totalCount pageInfo{hasNextPage endCursor}
      nodes{number title body state updatedAt}
    }
"""


class _IssueInventoryChanged(RuntimeError):
    """The repository changed while its issue connection was being read."""


def _issue_link(owner: str, repo: str, pull_number: int) -> re.Pattern:
    return re.compile(re.escape(f"https://github.com/{owner}/{repo}/pull/{pull_number}") + r"(?![0-9])", re.IGNORECASE)


def issue_scan_start() -> str:
    return (datetime.now(UTC) - timedelta(seconds=_RECENT_ISSUE_SECONDS)).isoformat(timespec="seconds")


def _issue_version(node: dict) -> dict:
    if (not isinstance(node, dict) or type(node.get("number")) is not int or node["number"] < 1
            or any(not isinstance(node.get(name), str) for name in ("title", "body", "state", "updatedAt"))
            or node["state"] not in {"OPEN", "CLOSED"} or not node["updatedAt"]):
        raise ValueError("GitHub returned an invalid repository issue")
    return {"number": node["number"], "title": node["title"], "body": node["body"] or None,
            "state": node["state"].lower(), "updated_at": node["updatedAt"]}


def _matches_version(issue: dict, version: dict) -> bool:
    return (issue.get("body") or None) == version["body"] and all(
        issue.get(key) == version[key] for key in ("number", "title", "state", "updated_at"))


async def _repository_links(client: GitHubClient, owner: str, repo: str, link: re.Pattern, *,
                            since: str | None = None, first: dict | None = None,
                            known: Collection[int] = ()) -> tuple[dict[int, dict], int]:
    """Discover through the repository connection, which is independent of Search."""
    cursor, total, seen, cursors, matches = None, None, set(), set(), {}
    for page in range(1, _INVENTORY_PAGES + 1):
        if first is not None and page == 1:
            conn = first
        else:
            data = await client.graphql(
                "query($owner:String!,$repo:String!,$cursor:String,$since:DateTime){"
                "repository(owner:$owner,name:$repo){" + _ISSUE_CONNECTION + "}}",
                {"owner": owner, "repo": repo, "cursor": cursor, "since": since},
            )
            conn = (data.get("repository") or {}).get("issues")
        if not isinstance(conn, dict):
            raise ValueError("GitHub repository issue inventory is unavailable")
        observed, nodes, info = conn.get("totalCount"), conn.get("nodes"), conn.get("pageInfo")
        if (type(observed) is not int or observed < 0 or not isinstance(nodes, list) or len(nodes) > _ISSUE_PAGE
                or not isinstance(info, dict) or type(info.get("hasNextPage")) is not bool):
            raise ValueError("GitHub repository issue inventory is incomplete")
        if observed > _ISSUE_PAGE * _INVENTORY_PAGES:
            raise ValueError("GitHub repository issue inventory exceeds the review read limit")
        if total is not None and observed != total:
            raise _IssueInventoryChanged("GitHub repository issue count changed during discovery")
        total = observed
        for node in nodes:
            version = _issue_version(node)
            number = version["number"]
            if number in seen:
                raise _IssueInventoryChanged("GitHub repository issue repeated during discovery")
            seen.add(number)
            if number in known or link.search(version["body"] or ""):
                matches[number] = version
        if not info["hasNextPage"]:
            if len(seen) != total:
                raise _IssueInventoryChanged("GitHub repository issue inventory changed during discovery")
            return matches, page
        cursor = info.get("endCursor")
        if not nodes or not isinstance(cursor, str) or not cursor or cursor in cursors or len(seen) >= total:
            raise ValueError("GitHub repository issue inventory returned an invalid cursor")
        cursors.add(cursor)
    raise ValueError("GitHub repository issue inventory did not finish within the review read limit")


async def _complete_repository_links(client: GitHubClient, owner: str, repo: str,
                                     link: re.Pattern, cached: list[dict], *, since: str | None = None,
                                     verify_cached: bool = False) -> list[dict]:
    # A repository cursor does not move an issue across pages when its link
    # changes. For a multi-page result, confirm the linked versions again
    # before using the inventory. Retry drift here, without another Search.
    previous = None
    by_number = {issue["number"]: issue for issue in cached}
    for _ in range(3):
        try:
            versions, pages = await _repository_links(client, owner, repo, link, since=since, known=by_number)
            if pages > 1 and versions != previous:
                previous = versions
                continue
            async def read(number: int, version: dict | None) -> dict:
                old = by_number.get(number)
                if old is not None and version is not None and not verify_cached and _matches_version(old, version):
                    return old
                current = await read_issue(client, owner, repo, number)
                if (not isinstance(current, dict) or current.get("number") != number
                        or not isinstance(current.get("updated_at"), str)
                        or current.get("body") is not None and not isinstance(current["body"], str)):
                    raise ValueError("cannot verify linked issue record")
                if version is None:
                    updated = datetime.fromisoformat(current["updated_at"].replace("Z", "+00:00"))
                    if updated.tzinfo is None or since is None or updated >= datetime.fromisoformat(since.replace("Z", "+00:00")):
                        raise _IssueInventoryChanged("linked issue entered the discovery interval after its scan")
                elif not _matches_version(current, version):
                    raise _IssueInventoryChanged("linked issue changed during repository verification")
                current = {key: value for key, value in current.items() if key != "closed_by"}
                if old is not None and "score" in old:
                    current["score"] = old["score"]
                return current
            order = list(dict.fromkeys([*(number for number in by_number if number in versions or since is not None), *versions]))
            result = []
            for start in range(0, len(order), 6):
                # Collect the whole batch before retrying so a failed attempt
                # cannot leave concurrent GitHub reads running into the next.
                batch = await asyncio.gather(*(read(number, versions.get(number)) for number in order[start:start + 6]),
                                             return_exceptions=True)
                for issue in batch:
                    if isinstance(issue, BaseException) and not isinstance(issue, _IssueInventoryChanged):
                        raise issue
                for issue in batch:
                    if isinstance(issue, BaseException):
                        raise issue
                    if link.search(issue.get("body") or ""):
                        result.append(issue)
            return result
        except _IssueInventoryChanged:
            previous = None
    raise _IssueInventoryChanged("linked issues changed throughout bounded repository verification")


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


async def linked_issues(client: GitHubClient, owner: str, repo: str, pull_number: int, *,
                        previous: list[dict] | None = None, since: str | None = None) -> list[dict[str, Any]]:
    if previous is not None:
        # A publication check cannot rely on Search indexing or a short
        # lookback after a review has stopped polling live inputs.
        if since is None:
            return await _complete_repository_links(client, owner, repo, _issue_link(owner, repo, pull_number), previous, verify_cached=True)
        started = datetime.fromisoformat(since.replace("Z", "+00:00"))
        if started.tzinfo is None or started > datetime.now(UTC):
            raise ValueError("invalid linked issue discovery start")
        # The review pins the discovery window before its initial read. It
        # stays fixed through analysis and does not grow with the PR's age.
        # Search and prior links outside this interval are verified directly.
        indexed, total, incomplete = await _linked_issue_search(client, owner, repo, pull_number)
        known = {issue["number"]: issue for issue in [*indexed, *previous]}
        if incomplete or total != len(indexed):
            # A partial index cannot establish which older links exist. Keep
            # the original complete-inventory bound instead of certifying a prefix.
            return await _complete_repository_links(client, owner, repo, _issue_link(owner, repo, pull_number),
                                                     list(known.values()), verify_cached=True)
        return await _complete_repository_links(client, owner, repo, _issue_link(owner, repo, pull_number),
                                                 list(known.values()), since=since, verify_cached=True)
    items, total, incomplete = await _linked_issue_search(client, owner, repo, pull_number)
    if not incomplete and total == len(items):
        return items
    return await _complete_repository_links(client, owner, repo, _issue_link(owner, repo, pull_number), items)


async def _linked_issue_search(client: GitHubClient, owner: str, repo: str, pull_number: int) -> tuple[list[dict], int, bool]:
    url = f"https://github.com/{owner}/{repo}/pull/{pull_number}"
    data = await client.get("/search/issues", params={"q": f'repo:{owner}/{repo} type:issue in:body "{url}"',
                                                      "per_page": _ISSUE_PAGE})
    if not isinstance(data, dict):
        raise ValueError("GitHub linked issue Search returned invalid results")
    total, items, incomplete = data.get("total_count"), data.get("items"), data.get("incomplete_results")
    if (not isinstance(items, list) or len(items) > _ISSUE_PAGE or type(total) is not int
            or total < len(items) or type(incomplete) is not bool
            or any(not isinstance(issue, dict) or type(issue.get("number")) is not int
                   or issue["number"] < 1 or "pull_request" in issue for issue in items)
            or len({issue["number"] for issue in items}) != len(items)):
        raise ValueError("GitHub linked issue Search returned invalid results")
    return items, total, incomplete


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
    link = _issue_link(owner, repo, pull_number)
    since = issue_scan_start()
    result = await client.graphql(
        "query($q:String!,$owner:String!,$repo:String!,$since:DateTime,$cursor:String){"
        "search(query:$q,type:ISSUE,first:100){issueCount nodes{__typename ... on Issue{number updatedAt}}}"
        "repository(owner:$owner,name:$repo){" + _ISSUE_CONNECTION + "}}",
        {"q": f'repo:{owner}/{repo} type:issue in:body "{url}"', "owner": owner, "repo": repo,
         "since": since, "cursor": None},
    )
    try:
        nodes, count = result["search"]["nodes"], result["search"]["issueCount"]
        recent = result["repository"]["issues"]
    except (KeyError, TypeError) as error:
        raise ValueError("linked issue probe is incomplete") from error
    if not isinstance(nodes, list) or len(nodes) > _ISSUE_PAGE or type(count) is not int or count < len(nodes):
        raise ValueError("linked issue probe is incomplete")
    indexed = {}
    for node in nodes:
        if not isinstance(node, dict) or node.get("__typename") != "Issue":
            raise ValueError("linked issue probe returned a non-issue")
        number, updated = node.get("number"), node.get("updatedAt")
        if type(number) is not int or number < 1 or number in indexed or not isinstance(updated, str) or not updated:
            raise ValueError("linked issue probe returned an invalid identity")
        indexed[number] = updated
    if count > len(nodes):
        versions, _ = await _repository_links(client, owner, repo, link, known=set(old))
        indexed = {}
    else:
        versions, _ = await _repository_links(client, owner, repo, link, since=since, first=recent, known=set(old))
    items, seen, verified = {}, indexed.keys() | versions.keys(), set()
    for number in dict.fromkeys([*indexed, *versions]):
        version = versions.get(number)
        updated = version["updated_at"] if version is not None else indexed[number]
        cached = old.get(number)
        if (cached is not None and cached.get("updated_at") == updated and number not in forced
                and (version is None or _matches_version(cached, version))):
            items[number] = cached
            continue
        current = await read_issue(client, owner, repo, number)
        if (not isinstance(current, dict) or current.get("number") != number
                or not isinstance(current.get("updated_at"), str)
                or (current.get("body") is not None and not isinstance(current.get("body"), str))
                or (number not in forced and version is None and current.get("updated_at") != updated)):
            raise ValueError("linked issue changed during the probe")
        verified.add(number)
        # REST issue Search supplies a score and omits closed_by. Neither is
        # review content; retain a known score for representation stability.
        current = {key: value for key, value in current.items() if key != "closed_by"}
        if cached is not None and "score" in cached:
            current["score"] = cached["score"]
        if link.search(current.get("body") or ""):
            items[number] = current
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
    order = dict.fromkeys([*(item["number"] for item in previous), *(item["number"] for item in current)])
    return [seen[number] for number in order if number in seen]
