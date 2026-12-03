import json
import io
from contextlib import redirect_stdout
from pathlib import Path
from unittest import IsolatedAsyncioTestCase
from unittest.mock import AsyncMock, patch

import httpx

from github_interface import cli
from github_interface.behaviors.repository_webhook import EVENTS, run

URL = "https://alice.poise.example.test/api/github-webhooks/12345678-1234-1234-1234-123456789abc"
HOOK = {"id": 11, "active": True, "events": sorted(EVENTS), "config": {"url": URL, "content_type": "json", "insecure_ssl": "0"}}


class TestRepositoryWebhook(IsolatedAsyncioTestCase):
    async def test_inspection_is_exact_and_secret_free(self):
        client = AsyncMock()
        client.get.side_effect = [{"id": 7, "full_name": "o/r"}, [HOOK, {**HOOK, "id": 12, "config": {"url": "https://other.invalid"}}]]
        result = await run(client, {"repository": "o/r", "mode": "inspect", "url": URL})
        self.assertEqual(result, {"repository_id": 7, "hook_id": 11, "deliveries": [], "truncated": False})
        client.post.assert_not_awaited()

    async def test_creation_uses_only_the_named_account_and_does_not_retry_writes(self):
        client = AsyncMock()
        client.get.side_effect = [{"id": 7, "full_name": "o/r"}, []]
        client.post.side_effect = httpx.ReadTimeout("outcome uncertain")
        with patch.object(Path, "read_text", return_value=json.dumps({"secret": "a" * 64})):
            with self.assertRaises(httpx.ReadTimeout):
                await run(client, {"repository": "o/r", "mode": "create", "url": URL, "config_file": "/private/config"})
        self.assertEqual(client.post.await_count, 1)
        self.assertEqual(client.post.call_args.args, ("/repos/o/r/hooks",))
        self.assertEqual(set(client.post.call_args.kwargs["json"]["events"]), EVENTS)
        self.assertEqual(set(client.post.call_args.kwargs["json"]["events"]), {
            "pull_request", "issues", "issue_comment", "pull_request_review", "pull_request_review_comment", "pull_request_review_thread"})
        self.assertEqual(client.post.call_args.kwargs["json"]["config"]["secret"], "a" * 64)

    async def test_existing_hook_reconciliation_never_creates_a_second_hook(self):
        client = AsyncMock()
        client.get.side_effect = [{"id": 7, "full_name": "o/r"}, [HOOK]]
        self.assertEqual(await run(client, {"repository": "o/r", "mode": "create", "url": URL}), {"repository_id": 7, "hook_id": 11})
        client.post.assert_not_awaited()

    async def test_missing_duplicate_foreign_and_changed_hook_proofs_fail_closed(self):
        for hooks, repo, extra in [([HOOK, HOOK], "o/r", {}), ([{**HOOK, "active": False}], "o/r", {}),
                                   ([HOOK], "another/repo", {}), ([HOOK], "o/r", {"hook_id": 99})]:
            client = AsyncMock()
            client.get.side_effect = [{"id": 7, "full_name": repo}, hooks]
            with self.subTest(hooks=hooks, repo=repo, extra=extra), self.assertRaises(ValueError):
                await run(client, {"repository": "o/r", "mode": "inspect", "url": URL, **extra})
            client.post.assert_not_awaited()

    async def test_recovery_returns_only_delivery_metadata_and_marks_an_incomplete_page(self):
        client = AsyncMock()
        client.get.side_effect = [{"id": 7, "full_name": "o/r"}, [HOOK], [
            {"id": n + 1, "guid": "delivery", "status_code": 503, "request": {"payload": "untrusted text"}}
            for n in range(100)]]
        result = await run(client, {"repository": "o/r", "mode": "recover", "url": URL, "hook_id": 11})
        self.assertTrue(result["truncated"])
        self.assertNotIn("untrusted text", json.dumps(result))

    def test_cli_requires_explicit_account_and_routes_the_repository(self):
        with self.assertRaises(SystemExit):
            cli._parser("--repository-webhook").parse_args(["--mode", "inspect", "--url", URL])
        arguments = cli._parser("--repository-webhook").parse_args(["--mode", "inspect", "--url", URL, "--token-user", "alice"])
        self.assertEqual(arguments.token_user, "alice")
        behavior = AsyncMock(return_value={"repository_id": 7, "hook_id": 11})
        with patch.object(cli, "repository_webhook", behavior), \
                patch("sys.argv", ["github-interface", "--repository-webhook", "o/r", "--mode", "inspect", "--url", URL, "--token-user", "alice"]), \
                redirect_stdout(io.StringIO()) as output:
            cli.main()
        self.assertEqual(behavior.await_args.args[0]["repository"], "o/r")
        self.assertEqual(behavior.await_args.args[0]["token_user"], "alice")
        self.assertEqual(json.loads(output.getvalue()), {"repository_id": 7, "hook_id": 11})
