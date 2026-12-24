import io
import os
from contextlib import redirect_stderr
from importlib import import_module
from unittest import IsolatedAsyncioTestCase
from unittest.mock import AsyncMock, patch

from github_interface import interface


class ReportingClient:
    def __init__(self, user: str) -> None:
        self.user = user
        self.successful_core_requests = 2
        self.graphql_windows = {"2000000000": (5000, 0), "2000001800": (5000, 4734)}


class TestUsageReport(IsolatedAsyncioTestCase):
    async def report(self, asked: str, **behavior: object) -> str:
        module = import_module("github_interface.behaviors.view_repos")
        errors = io.StringIO()
        with patch.dict(os.environ, {"POISE_REPORT_GITHUB_USAGE": asked}), patch.object(interface, "GitHubClient", ReportingClient), \
                patch.object(module, "run", AsyncMock(**behavior)), redirect_stderr(errors):
            try:
                await interface.run_behavior("view_repos", {"token_user": "octocat"})
            except RuntimeError as error:
                self.assertEqual(str(error), "refused")
        return errors.getvalue()

    async def test_names_every_graphql_window_even_when_the_command_fails(self) -> None:
        expected = ("POISE_REST_CORE octocat 2\nPOISE_GRAPHQL_QUOTA octocat 5000 0 2000000000\n"
                    "POISE_GRAPHQL_QUOTA octocat 5000 4734 2000001800\n")
        self.assertEqual(await self.report("1", return_value={}), expected)
        self.assertEqual(await self.report("1", side_effect=RuntimeError("refused")), expected)

    async def test_stays_silent_for_anyone_who_did_not_ask(self) -> None:
        self.assertEqual(await self.report("", return_value={}), "")
