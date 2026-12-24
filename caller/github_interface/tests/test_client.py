from typing import Any, Self
from unittest import IsolatedAsyncioTestCase
from unittest.mock import AsyncMock, patch

import httpx
from github_interface.client import GitHubClient
from github_interface.atoms.pulls import read_job_log

from github_interface import client as client_module


def _response(status_code: int, payload: dict[str, Any] | None = None, text: str | None = None) -> httpx.Response:
    request = httpx.Request("GET", "https://api.github.com/test")
    if text is not None:
        return httpx.Response(status_code, text=text, request=request)
    return httpx.Response(status_code, json=payload if payload is not None else {}, request=request)


class FakeAsyncClient:
    def __init__(self, script: list[Any], calls: list[Any], **kwargs: Any):
        self._script = script
        self._calls = calls

    async def __aenter__(self) -> Self:
        return self

    async def __aexit__(self, *exc: object) -> bool:
        return False

    async def request(self, method: str, path: str, **kwargs: Any) -> httpx.Response:
        self._calls.append((method, path, kwargs))
        step = self._script.pop(0)
        if isinstance(step, Exception):
            raise step
        return step


class TestClientRetrySemantics(IsolatedAsyncioTestCase):
    def setUp(self) -> None:
        self.calls: list[Any] = []
        self.script: list[Any] = []
        self.enterContext(patch.object(client_module, "get_token", return_value="test-token"))
        self.enterContext(patch.object(client_module, "_RETRY_DELAY_SECONDS", 0))
        self.enterContext(
            patch.object(
                client_module.httpx,
                "AsyncClient",
                lambda **kwargs: FakeAsyncClient(self.script, self.calls, **kwargs),
            )
        )
        self.client = GitHubClient("test-account")

    async def test_conditional_read_reuses_etag_and_handles_not_modified(self):
        first = _response(200, {"value": 1})
        first.headers["ETag"] = '"version"'
        with patch.object(self.client, "_request", AsyncMock(side_effect=[first, _response(304)])) as request:
            value, etag = await self.client.get_versioned("/repos/o/r/pulls/1")
            self.assertEqual((value, etag), ({"value": 1}, '"version"'))
            self.assertEqual(await self.client.get_versioned("/repos/o/r/pulls/1", etag), (None, etag))
            self.assertNotIn("If-None-Match", request.await_args_list[0].args[2])
            self.assertEqual(request.await_args_list[1].args[2]["If-None-Match"], etag)

    async def test_conditional_read_rejects_unrequested_304_and_invalid_etag(self):
        with patch.object(self.client, "_request", AsyncMock(return_value=_response(304))):
            with self.assertRaisesRegex(RuntimeError, "unrequested 304"):
                await self.client.get_versioned("/repos/o/r/pulls/1")
        for value in ("", "a\nb", "a\rb", "x" * 513):
            with self.subTest(value=value), self.assertRaises(ValueError):
                await self.client.get_versioned("/repos/o/r/pulls/1", value)

    async def test_counts_only_successful_core_responses_that_consume_quota(self):
        self.client.report_core_usage = True
        initial, unchanged, graph = _response(200), _response(304), _response(200, {"data": {}})
        initial.headers.update({"etag": '"version"', "x-ratelimit-resource": "core"})
        unchanged.headers["x-ratelimit-resource"] = "core"
        graph.headers["x-ratelimit-resource"] = "graphql"
        self.script.extend([initial, unchanged, graph])
        _, etag = await self.client.get_versioned("/repos/o/r/pulls/1")
        await self.client.get_versioned("/repos/o/r/pulls/1", etag)
        await self.client.graphql("query {}", {})
        self.assertEqual(self.client.successful_core_requests, 1)

    async def test_keeps_the_fewest_points_left_in_each_graphql_window(self):
        self.client.report_core_usage = True
        for remaining, reset in (("40", "2000000000"), ("4900", "2000001800"), ("38", "2000000000"), ("39", "2000000000")):
            reply = _response(200, {"data": {}})
            reply.headers.update({"x-ratelimit-resource": "graphql", "x-ratelimit-limit": "5000",
                                  "x-ratelimit-remaining": remaining, "x-ratelimit-reset": reset})
            self.script.append(reply)
        core = _response(200, {})
        core.headers.update({"x-ratelimit-resource": "core", "x-ratelimit-limit": "5000",
                             "x-ratelimit-remaining": "1", "x-ratelimit-reset": "2000000000"})
        self.script.append(core)
        for _ in range(4):
            await self.client.graphql("query {}", {})
        await self.client.get("/repos/o/r/pulls/1")
        self.assertEqual(self.client.graphql_windows, {"2000000000": (5000, 38), "2000001800": (5000, 4900)})

    async def test_conditional_polling_leaves_modeled_quota_for_unrelated_traffic(self):
        # Twenty active reviews, a one-minute window, 54 changes and 300
        # unrelated REST calls. The 304 control consumes secondary points but
        # not the modeled authenticated primary quota.
        tags = [None] * 20
        changes = initial = unchanged = 0
        for tick in range(12):
            for index in range(20):
                changed = tick > 0 and changes < 54
                if tags[index] is None or changed:
                    if changed:
                        changes += 1
                    else:
                        initial += 1
                    response = _response(200, {"version": tick})
                    response.headers["ETag"] = f'"{index}-{tick}"'
                else:
                    response = _response(304)
                    unchanged += 1
                self.script.append(response)
                _, tags[index] = await self.client.get_versioned(f"/repos/o/r/pulls/{index + 1}", tags[index])
        self.assertEqual((initial, changes, unchanged), (20, 54, 166))
        self.assertLess(initial + changes + 300, 5000)
        self.assertLess(initial + changes + unchanged + 300, 900)

    async def test_get_retries_once_after_transport_error(self) -> None:
        self.script.extend([httpx.ConnectError("boom"), _response(200, {"ok": True})])

        self.assertEqual(await self.client.get("/repos/o/r/pulls/1"), {"ok": True})
        self.assertEqual(len(self.calls), 2)
        self.assertEqual(self.calls[0][:2], self.calls[1][:2])

    async def test_get_retries_once_after_transient_status(self) -> None:
        self.script.extend([_response(500), _response(200, {"ok": True})])

        self.assertEqual(await self.client.get("/repos/o/r/pulls/1"), {"ok": True})
        self.assertEqual(len(self.calls), 2)

    async def test_get_transport_retry_is_bounded_to_two_attempts(self) -> None:
        self.script.extend([httpx.ConnectError("one"), httpx.ConnectError("two"), _response(200)])

        with self.assertRaises(httpx.TransportError):
            await self.client.get("/repos/o/r/pulls/1")
        self.assertEqual(len(self.calls), 2)

    async def test_get_transient_status_retry_is_bounded_to_two_attempts(self) -> None:
        self.script.extend([_response(500), _response(500), _response(200)])

        with self.assertRaises(RuntimeError) as raised:
            await self.client.get("/repos/o/r/pulls/1")
        self.assertIn("500", str(raised.exception))
        self.assertEqual(len(self.calls), 2)

    async def test_http_failure_preserves_request_identity_and_read_only_flag(self) -> None:
        for method, path, read_only in (("GET", "/repos/o/r/pulls/1", True),
                                        ("POST", "/repos/o/r/pulls/1/reviews", False)):
            with self.subTest(method=method):
                self.script[:] = [_response(500), _response(500)]
                with self.assertRaises(client_module.GitHubRequestError) as raised:
                    await self.client.request(method, path, retry_transient=read_only)
                error = raised.exception
                self.assertEqual((error.method, error.path, error.status, error.read_only), (method, path, 500, read_only))

    async def test_transport_failure_preserves_request_identity_without_retrying_post(self) -> None:
        self.script[:] = [httpx.ReadTimeout("lost response")]
        with self.assertRaises(httpx.ReadTimeout) as raised:
            await self.client.post("/repos/o/r/pulls/1/reviews", json={})
        self.assertEqual(raised.exception.poise_request, ("POST", "/repos/o/r/pulls/1/reviews", False))
        self.assertEqual(len(self.calls), 1)

    async def test_get_does_not_retry_non_transient_status(self) -> None:
        self.script.extend([_response(404), _response(200)])

        with self.assertRaises(RuntimeError):
            await self.client.get("/repos/o/r/pulls/1")
        self.assertEqual(len(self.calls), 1)

    async def test_get_text_retries_once_after_transient_status(self) -> None:
        self.script.extend([_response(504), _response(200, text="log line")])

        text = await self.client.get_text("/repos/o/r/actions/jobs/1/logs", "text/plain")
        self.assertEqual(text, "log line")
        self.assertEqual(len(self.calls), 2)

    async def test_artifact_download_retains_binary_bytes_and_retries_only_the_read(self) -> None:
        content = b"PK\x03\x04\xff\x00"
        response = httpx.Response(200, content=content, request=httpx.Request("GET", "https://api.github.com/artifact"))
        self.script.extend([_response(503), response])
        self.assertEqual(await self.client.download("/repos/o/r/actions/artifacts/1/zip"), content)
        self.assertEqual(len(self.calls), 2)

    async def test_artifact_download_refuses_oversized_evidence(self) -> None:
        self.script.append(httpx.Response(200, content=b"x" * (8 * 1024 * 1024 + 1),
                                         request=httpx.Request("GET", "https://api.github.com/artifact")))
        with self.assertRaisesRegex(ValueError, "exceeds 8 MiB"):
            await self.client.download("/repos/o/r/actions/artifacts/1/zip")

    async def test_post_is_single_attempt_on_transport_error(self) -> None:
        self.script.extend([httpx.ConnectError("boom"), _response(200)])

        with self.assertRaises(httpx.TransportError):
            await self.client.post("/repos/o/r/pulls/1/reviews", json={"event": "APPROVE"})
        self.assertEqual(len(self.calls), 1)

    async def test_post_is_single_attempt_on_read_timeout(self) -> None:
        self.script.extend([httpx.ReadTimeout("slow"), _response(200)])

        with self.assertRaises(httpx.ReadTimeout):
            await self.client.post("/repos/o/r/pulls/1/reviews", json={"event": "APPROVE"})
        self.assertEqual(len(self.calls), 1)

    async def test_post_is_single_attempt_on_transient_status(self) -> None:
        for status in (500, 502, 503):
            with self.subTest(status=status):
                self.calls.clear()
                self.script[:] = [_response(status), _response(200)]
                with self.assertRaisesRegex(RuntimeError, f"GitHub {status}"):
                    await self.client.post("/repos/o/r/pulls/1/reviews", json={"event": "APPROVE"})
                self.assertEqual([call[:2] for call in self.calls], [("POST", "/repos/o/r/pulls/1/reviews")])

    async def test_patch_is_single_attempt_on_transient_status(self) -> None:
        self.script.extend([_response(502), _response(200)])

        with self.assertRaises(RuntimeError):
            await self.client.patch("/repos/o/r/pulls/1", json={"state": "closed"})
        self.assertEqual(len(self.calls), 1)

    async def test_graphql_query_retries_with_identical_body(self) -> None:
        self.script.extend([httpx.ConnectError("boom"), _response(200, {"data": {"ok": 1}})])

        data = await self.client.graphql("query($n: Int!) { x }", {"n": 1})
        self.assertEqual(data, {"ok": 1})
        self.assertEqual(len(self.calls), 2)
        self.assertEqual(self.calls[0][2]["json"], self.calls[1][2]["json"])

    async def test_graphql_primary_limit_preserves_reset_only_for_an_exhausted_query(self) -> None:
        rate_error = {"type": "RATE_LIMIT", "extensions": {"code": "graphql_rate_limit"}}
        cases = [
            ("query", [rate_error], "0", "GitHub GraphQL rate-limit:.*1796480000"),
            ("query", [rate_error, {"type": "NOT_FOUND"}], "0", "NOT_FOUND"),
            ("query", [rate_error], "1", "^\\["),
            ("mutation", [rate_error], "0", "^\\["),
        ]
        for kind, errors, remaining, detail in cases:
            with self.subTest(kind=kind, errors=errors, remaining=remaining):
                self.calls.clear()
                response = _response(200, {"errors": errors})
                response.headers.update({"x-ratelimit-resource": "graphql", "x-ratelimit-remaining": remaining,
                                         "x-ratelimit-reset": "1796480000"})
                self.script[:] = [response]
                with self.assertRaisesRegex(RuntimeError, detail):
                    await self.client.graphql(f"{kind} {{ x }}", {})
                self.assertEqual(len(self.calls), 1)

    async def test_graphql_mutation_is_single_attempt(self) -> None:
        self.script.extend([httpx.ConnectError("boom"), _response(200, {"data": {}})])

        with self.assertRaises(httpx.TransportError):
            await self.client.graphql("mutation($id: ID!) { x }", {"id": "1"})
        self.assertEqual(len(self.calls), 1)


class TestJobLogRedirect(IsolatedAsyncioTestCase):
    async def test_job_logs_follow_github_redirects_without_forwarding_credentials(self) -> None:
        requests = []

        def respond(request):
            requests.append(request)
            if request.url.host == "api.github.com":
                return httpx.Response(302, headers={"Location": "https://logs.example.test/job.txt"})
            return httpx.Response(200, text="specific failing assertion")

        real_client = httpx.AsyncClient
        with patch.object(client_module, "get_token", return_value="test-token"), \
                patch.object(client_module.httpx, "AsyncClient", lambda **kwargs: real_client(transport=httpx.MockTransport(respond), **kwargs)):
            self.assertEqual(await read_job_log(GitHubClient("account"), "o", "r", 1), "specific failing assertion")
        self.assertEqual(len(requests), 2)
        self.assertIn("authorization", requests[0].headers)
        self.assertNotIn("authorization", requests[1].headers)
