import json

import pytest
from alex_plugin.testing import HttpMock, MockResponse, start_test_plugin

from plugin import plugin

pytestmark = pytest.mark.anyio

ENV = {"TICKETS_API_TOKEN": "test-token"}
ARGS = {"service": "billing", "summary": "Raise the pod limit to 12"}


class TestChangeTicketCreate:
    async def test_opens_the_ticket_once_approved_with_the_approval_id_and_the_caller(self) -> None:
        mock = HttpMock(
            method="POST",
            host="tickets.example.com",
            path="/api/v1/tickets",
            respond=MockResponse(body={"id": "CHG-42"}),
        )
        async with start_test_plugin(plugin, env=ENV, http=[mock]) as kit:
            result = await kit.call("change_ticket_create", ARGS, approval="apr-7", sub="dev@example.com")

        assert result.is_error is False
        assert result.structured == {
            "ticket_id": "CHG-42",
            "service": "billing",
            "requested_by": "dev@example.com",
            "approval_id": "apr-7",
        }
        sent = json.loads(kit.requests[0].body)
        assert (sent["approval_id"], sent["requested_by"]) == ("apr-7", "dev@example.com")

    async def test_refuses_without_an_approval_and_calls_nothing(self) -> None:
        async with start_test_plugin(plugin, env=ENV) as kit:
            result = await kit.call("change_ticket_create", ARGS)

        assert result.refusal == "approval_required"
        assert kit.requests == []

    async def test_refuses_without_an_approval_in_fixture_mode_too(self) -> None:
        async with start_test_plugin(plugin, fixtures=True) as kit:
            unapproved = await kit.call("change_ticket_create", ARGS)
            approved = await kit.call("change_ticket_create", ARGS, approval=True)

        assert unapproved.refusal == "approval_required"
        assert approved.is_error is False
