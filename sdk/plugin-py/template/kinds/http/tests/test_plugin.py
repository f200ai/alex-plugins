import re

import httpx2
import pytest
from alex_plugin.testing import HttpMock, MockResponse, start_test_plugin

from plugin import plugin

pytestmark = pytest.mark.anyio

ENV = {"STATUS_API_TOKEN": "test-token"}


def status_answer(request: httpx2.Request) -> MockResponse:
    authorized = request.headers.get("authorization") == "Bearer test-token"
    return MockResponse(status=200 if authorized else 401, body={"status": "ok"})


class TestServiceStatusGet:
    async def test_reads_the_status_over_https_with_the_bearer_token_and_names_the_source(self) -> None:
        mock = HttpMock(
            method="GET", host="status.example.com", path="/api/v1/services/billing/status", respond=status_answer
        )
        async with start_test_plugin(plugin, env=ENV, http=[mock]) as kit:
            result = await kit.call("service_status_get", {"service": "billing"})

        assert result.is_error is False
        assert result.structured is not None
        assert {key: result.structured[key] for key in ("subject", "source", "complete", "service", "healthy")} == {
            "subject": "service billing",
            "source": "status.example.com",
            "complete": True,
            "service": "billing",
            "healthy": True,
        }
        assert [request.url for request in kit.requests] == [
            "https://status.example.com/api/v1/services/billing/status"
        ]

    async def test_refuses_with_not_found_when_the_api_has_no_such_service(self) -> None:
        mock = HttpMock(host="status.example.com", path=re.compile(r"/services/"), respond=MockResponse(status=404))
        async with start_test_plugin(plugin, env=ENV, http=[mock]) as kit:
            result = await kit.call("service_status_get", {"service": "nope"})

        assert result.refusal == "not_found"

    async def test_is_not_ready_without_the_token(self) -> None:
        async with start_test_plugin(plugin) as kit:
            answer = await kit.readiness()

        assert (answer.ready, answer.reasons) == (False, ["secret_unset:STATUS_API_TOKEN"])

    async def test_serves_the_fixture_in_fixture_mode_marked_as_such(self) -> None:
        async with start_test_plugin(plugin, fixtures=True) as kit:
            result = await kit.call("service_status_get", {"service": "billing"})

        assert result.structured is not None
        assert (result.structured["service"], result.structured["source"]) == ("billing", "fixture")
        assert kit.requests == []
