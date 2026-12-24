import asyncio
import os
from typing import Any, NoReturn

import httpx

from .token import get_token


# Headers GitHub returns on 403/429 that tell you *why* the request was
# rejected. Without them in the surfaced error the failure looks like
# generic "API rate limit exceeded" prose and you can't tell:
#   - primary quota hit (X-RateLimit-Remaining: 0, X-RateLimit-Used near limit)
#   - secondary / burst-detection throttle (Retry-After present)
#   - which bucket fired (X-RateLimit-Resource = core | graphql | search | …)
# Surfacing them lets the caller diagnose the cause from the error
# message alone — no inference, no log-tailing.
_RATE_LIMIT_HEADERS = (
    "x-ratelimit-resource",
    "x-ratelimit-limit",
    "x-ratelimit-remaining",
    "x-ratelimit-used",
    "x-ratelimit-reset",
    "retry-after",
)
_TRANSIENT_STATUS_CODES = {500, 502, 503, 504}
_READ_ATTEMPTS = 2
_RETRY_DELAY_SECONDS = 0.25
_TIMEOUT_SECONDS = 10.0


class GitHubRequestError(RuntimeError):
    def __init__(self, message: str, method: str, path: str, status: int, read_only: bool) -> None:
        super().__init__(message)
        self.method, self.path, self.status, self.read_only = method, path, status, read_only


def _raise_for_response(response: httpx.Response, error: httpx.HTTPStatusError,
                        method: str, path: str, read_only: bool) -> NoReturn:
    """Re-raise as RuntimeError, attaching rate-limit headers on 403/429.

    Non-rate-limit errors fall through to the existing minimal format so
    the change is invisible to callers that already match on body text.
    """
    if response.status_code in (403, 429):
        rl = {h: response.headers.get(h) for h in _RATE_LIMIT_HEADERS if response.headers.get(h) is not None}
        if rl:
            raise GitHubRequestError(
                f"GitHub {response.status_code} rate-limit: {rl} body={response.text}",
                method, path, response.status_code, read_only,
            ) from error
    raise GitHubRequestError(f"GitHub {response.status_code}: {response.text}",
                             method, path, response.status_code, read_only) from error


def _graphql_primary_limit(error: object) -> bool:
    if not isinstance(error, dict) or error.get("type") != "RATE_LIMIT":
        return False
    extensions = error.get("extensions")
    code = error.get("code") if "code" in error else (
        extensions.get("code") if isinstance(extensions, dict) else None)
    return code == "graphql_rate_limit"


class GitHubClient:
    report_core_usage = False

    def __init__(self, user: str, base_url: str = "https://api.github.com") -> None:
        self.token = get_token(user)
        self.base_url = base_url.rstrip("/")
        self.user = user
        self.successful_core_requests = 0
        self.graphql_windows: dict[str, tuple[int, int]] = {}
        self.report_core_usage = os.environ.get("POISE_REPORT_GITHUB_USAGE") == "1"

    async def _request(
        self,
        method: str,
        path: str,
        headers: dict[str, str],
        retry_transient: bool,
        follow_redirects: bool,
        **kwargs: Any,
    ) -> httpx.Response:
        attempts = _READ_ATTEMPTS if retry_transient else 1
        async with httpx.AsyncClient(
            base_url=self.base_url,
            headers=headers,
            follow_redirects=follow_redirects,
            timeout=_TIMEOUT_SECONDS,
        ) as client:
            for attempt in range(attempts):
                try:
                    response = await client.request(method, path, **kwargs)
                    if self.report_core_usage:
                        self.successful_core_requests += sum(
                            reply.headers.get("x-ratelimit-resource") == "core"
                            and 200 <= reply.status_code < 400 and reply.status_code != 304
                            for reply in (*response.history, response)
                        )
                        self._note_graphql_window(response.headers)
                    if response.status_code not in _TRANSIENT_STATUS_CODES:
                        return response
                except httpx.TransportError as error:
                    if attempt + 1 == attempts:
                        error.poise_request = (method, path, retry_transient)
                        raise
                if attempt + 1 < attempts:
                    await asyncio.sleep(_RETRY_DELAY_SECONDS)
            return response

    def _note_graphql_window(self, headers: httpx.Headers) -> None:
        """Keep the fewest points left in each window GitHub charged, by its reset."""
        limit, remaining, reset = (headers.get(f"x-ratelimit-{name}", "") for name in ("limit", "remaining", "reset"))
        if headers.get("x-ratelimit-resource") == "graphql" and limit.isdecimal() and remaining.isdecimal() and reset.isdecimal():
            _, fewest = self.graphql_windows.get(reset, (0, int(remaining)))
            self.graphql_windows[reset] = (int(limit), min(fewest, int(remaining)))

    async def request(
        self,
        method: str,
        path: str,
        *,
        retry_transient: bool = False,
        **kwargs: Any,
    ) -> Any:
        headers = kwargs.pop("headers", {})
        headers["Authorization"] = f"Bearer {self.token}"
        headers["Accept"] = "application/vnd.github+json"
        headers["X-GitHub-Api-Version"] = "2022-11-28"

        response = await self._request(
            method,
            path,
            headers,
            retry_transient,
            True,
            **kwargs,
        )
        try:
            response.raise_for_status()
        except httpx.HTTPStatusError as error:
            _raise_for_response(response, error, method, path, retry_transient)
        if not response.content:
            return None
        payload = response.json()
        if path == "/graphql" and retry_transient and isinstance(payload, dict):
            errors = payload.get("errors")
            quota = {
                name: response.headers[name] for name in _RATE_LIMIT_HEADERS if name in response.headers
            }
            if (quota.get("x-ratelimit-resource") == "graphql"
                    and quota.get("x-ratelimit-remaining") == "0"
                    and isinstance(errors, list) and errors
                    and all(_graphql_primary_limit(item) for item in errors)):
                raise RuntimeError(f"GitHub GraphQL rate-limit: {quota}")
        return payload

    async def request_text(self, method: str, path: str, accept: str, *, follow_redirects: bool = False, **kwargs: Any) -> str:
        headers = kwargs.pop("headers", {})
        headers["Authorization"] = f"Bearer {self.token}"
        headers["Accept"] = accept
        headers["X-GitHub-Api-Version"] = "2022-11-28"

        response = await self._request(
            method,
            path,
            headers,
            method.upper() == "GET",
            follow_redirects,
            **kwargs,
        )
        try:
            response.raise_for_status()
        except httpx.HTTPStatusError as error:
            _raise_for_response(response, error, method, path, method.upper() == "GET")
        return response.text

    async def get(self, path: str, **kwargs: Any) -> Any:
        return await self.request("GET", path, retry_transient=True, **kwargs)

    async def get_versioned(self, path: str, etag: str | None = None) -> tuple[dict[str, object] | None, str | None]:
        """Read one resource conditionally; a 304 preserves the prior value."""
        if etag is not None and (not isinstance(etag, str) or not etag or len(etag) > 512
                                 or "\r" in etag or "\n" in etag):
            raise ValueError("invalid GitHub ETag")
        headers = {"Authorization": f"Bearer {self.token}", "Accept": "application/vnd.github+json",
                   "X-GitHub-Api-Version": "2022-11-28"}
        if etag:
            headers["If-None-Match"] = etag
        response = await self._request("GET", path, headers, True, True)
        if response.status_code == 304:
            if etag is None:
                raise RuntimeError("GitHub returned an unrequested 304")
            return None, etag
        try:
            response.raise_for_status()
        except httpx.HTTPStatusError as error:
            _raise_for_response(response, error, "GET", path, True)
        value = response.json()
        if not isinstance(value, dict):
            raise ValueError("GitHub conditional read returned a non-object")
        return value, response.headers.get("ETag")

    async def get_text(self, path: str, accept: str, **kwargs: Any) -> str:
        return await self.request_text("GET", path, accept, **kwargs)

    async def download(self, path: str) -> bytes:
        response = await self._request("GET", path, {
            "Authorization": f"Bearer {self.token}", "Accept": "application/vnd.github+json",
            "X-GitHub-Api-Version": "2022-11-28",
        }, True, True)
        try:
            response.raise_for_status()
        except httpx.HTTPStatusError as error:
            _raise_for_response(response, error, "GET", path, True)
        if len(response.content) > 8 * 1024 * 1024:
            raise ValueError("GitHub evidence download exceeds 8 MiB")
        return response.content

    async def post(self, path: str, **kwargs: Any) -> Any:
        return await self.request("POST", path, **kwargs)

    async def patch(self, path: str, **kwargs: Any) -> Any:
        return await self.request("PATCH", path, **kwargs)

    async def graphql(self, query: str, variables: dict[str, Any]) -> Any:
        response = await self.request(
            "POST",
            "/graphql",
            retry_transient=query.lstrip().startswith("query"),
            json={"query": query, "variables": variables},
        )
        if response.get("errors"):
            raise RuntimeError(response["errors"])
        return response["data"]

    async def paginate(self, path: str, params: dict[str, Any] | None = None) -> list[Any]:
        items = []
        page = 1
        params = dict(params or {})

        while True:
            page_params = {**params, "per_page": 100, "page": page}
            batch = await self.get(path, params=page_params)
            if not batch:
                return items
            items.extend(batch)
            if len(batch) < 100:
                return items
            page += 1
