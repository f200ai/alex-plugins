from __future__ import annotations

import importlib.util
import json
import os
import re
import sys
from collections.abc import AsyncIterator
from pathlib import Path
from types import ModuleType
from typing import Any

import httpx2
import pytest

from alex_plugin.testing import HttpMock, MockResponse, TestPlugin, start_test_plugin

from .conftest import Logs

EXAMPLE = Path(__file__).resolve().parents[1] / "examples" / "cmdb"
CMDB_TOKEN = "cmdb-test-token"  # noqa: S105 - a test value, not a credential


def _load() -> ModuleType:
    spec = importlib.util.spec_from_file_location("cmdb_example_plugin", EXAMPLE / "plugin.py")
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = module
    spec.loader.exec_module(module)
    return module


example = _load()


class Cmdb:
    """Mocked answers of the CMDB at cmdb.example.com, and the tickets it was asked to create."""

    def __init__(self) -> None:
        self.tickets: list[dict[str, Any]] = []

    def _create(self, request: httpx2.Request) -> MockResponse:
        ticket = json.loads(request.content)
        if ticket["service"] != "checkout":
            return MockResponse(status=404, body={"error": "no such service"})
        self.tickets.append(ticket)
        return MockResponse(status=201, body={"id": f"CHG-{len(self.tickets)}", "status": "new"})

    def mocks(self) -> list[HttpMock]:
        owner = {
            "owner_team": "payments",
            "owner_email": "payments@example.com",
            "on_call": "olena@example.com",
            "tier": "tier-1",
        }
        return [
            HttpMock(
                method="GET",
                host="cmdb.example.com",
                path="/api/v1/services/checkout",
                respond=MockResponse(body=owner),
            ),
            HttpMock(
                method="GET",
                host="cmdb.example.com",
                path=re.compile(r"^/api/v1/services/"),
                respond=MockResponse(status=404, body={}),
            ),
            HttpMock(method="POST", host="cmdb.example.com", path="/api/v1/change-tickets", respond=self._create),
        ]


@pytest.fixture
def cmdb() -> Cmdb:
    return Cmdb()


@pytest.fixture
async def kit(cmdb: Cmdb, logs: Logs) -> AsyncIterator[TestPlugin]:
    plugin = example.create_cmdb_plugin()
    async with start_test_plugin(plugin, env={"CMDB_TOKEN": CMDB_TOKEN}, http=cmdb.mocks(), log_sink=logs.sink) as kit:
        yield kit


class TestManifest:
    def test_the_committed_plugin_yaml_matches_the_definition(self) -> None:
        committed = (EXAMPLE / "plugin.yaml").read_text(encoding="utf-8")
        if os.environ.get("UPDATE_FIXTURES") == "1":
            example.plugin.write_manifest(EXAMPLE / "plugin.yaml")
            committed = example.plugin.manifest_yaml()
        assert committed == example.plugin.manifest_yaml()

    def test_it_declares_a_read_a_change_one_secret_one_setting_and_the_cmdb_host(self) -> None:
        manifest = example.plugin.manifest()
        assert manifest["name"] == "acme-cmdb"
        assert manifest["version"] == "0.2.0"
        assert [(tool["name"], tool["tier"]) for tool in manifest["tools"]] == [
            ("service_owner_find", "read"),
            ("change_ticket_create", "change"),
        ]
        assert manifest["secrets"] == [{"name": "CMDB_TOKEN", "description": "Bearer token of the CMDB API."}]
        assert [setting["name"] for setting in manifest["config"]] == ["CMDB_URL"]
        assert manifest["egress"] == ["cmdb.example.com"]

    def test_the_committed_fixtures_name_only_declared_tools(self) -> None:
        tools = {tool["name"] for tool in example.plugin.manifest()["tools"]}
        names = {path.name.split(".")[0] for path in (EXAMPLE / "fixtures").glob("*.json")}
        assert names == tools


@pytest.mark.anyio
class TestCalls:
    async def test_is_ready_with_the_token_set_and_the_default_cmdb_url(self, kit: TestPlugin) -> None:
        answer = await kit.readiness()

        assert (answer.status, answer.ready, answer.reasons) == (200, True, [])

    async def test_finds_the_owner_of_a_service_for_the_caller_sending_the_token(self, kit: TestPlugin) -> None:
        result = await kit.call("service_owner_find", {"service": "checkout"}, sub="user-42")

        assert result.is_error is False
        assert result.structured == {
            "service": "checkout",
            "found": True,
            "owner": {
                "team": "payments",
                "email": "payments@example.com",
                "on_call": "olena@example.com",
                "tier": "tier-1",
            },
            "source": "https://cmdb.example.com",
            "asked_by": "user-42",
        }
        assert [request.url for request in kit.requests] == ["https://cmdb.example.com/api/v1/services/checkout"]

    async def test_says_a_service_is_not_found_instead_of_failing(self, kit: TestPlugin) -> None:
        result = await kit.call("service_owner_find", {"service": "nonexistent"})

        assert result.is_error is False
        assert result.structured is not None
        assert result.structured["found"] is False
        assert result.structured["owner"] is None

    async def test_refuses_a_change_without_an_approval_before_any_request(self, kit: TestPlugin, cmdb: Cmdb) -> None:
        result = await kit.call("change_ticket_create", {"service": "checkout", "summary": "Raise the pod limit"})

        assert result.refusal == "approval_required"
        assert "needs an approval in Alex" in result.text
        assert kit.requests == []
        assert cmdb.tickets == []

    async def test_creates_the_ticket_for_the_caller_once_the_call_is_approved(
        self, kit: TestPlugin, cmdb: Cmdb
    ) -> None:
        result = await kit.call(
            "change_ticket_create",
            {"service": "checkout", "summary": "Raise the pod limit"},
            approval="apr_7",
            sub="user-42",
        )

        assert result.is_error is False
        assert result.structured == {
            "ticket_id": "CHG-1",
            "status": "new",
            "service": "checkout",
            "requested_by": "user-42",
            "approval_id": "apr_7",
        }
        assert cmdb.tickets == [
            {"service": "checkout", "summary": "Raise the pod limit", "requested_by": "user-42", "approval_id": "apr_7"}
        ]

    async def test_reports_a_cmdb_404_on_a_change_as_a_not_found_refusal(self, kit: TestPlugin) -> None:
        result = await kit.call(
            "change_ticket_create", {"service": "nonexistent", "summary": "Raise the pod limit"}, approval=True
        )

        assert result.refusal == "not_found"

    async def test_logs_each_call_with_the_plugin_version_never_the_cmdb_token(
        self, kit: TestPlugin, logs: Logs
    ) -> None:
        await kit.call("change_ticket_create", {"service": "checkout", "summary": "Raise the pod limit"}, approval=True)

        assert any(
            record["msg"] == "tool call"
            and record.get("outcome") == "ok"
            and record["plugin"] == "acme-cmdb"
            and record["plugin_version"] == "0.2.0"
            and record["tool"] == "change_ticket_create"
            for record in logs.records()
        )
        assert CMDB_TOKEN not in "\n".join(logs.lines)
        assert all(request.url.startswith("https://cmdb.example.com/") for request in kit.requests)


@pytest.mark.anyio
class TestFixtureMode:
    async def test_answers_from_fixtures_without_the_token_and_still_refuses_an_unapproved_change(self) -> None:
        async with start_test_plugin(example.create_cmdb_plugin(), fixtures=True) as kit:
            read = await kit.call("service_owner_find", {"service": "checkout"})
            change = await kit.call("change_ticket_create", {"service": "checkout", "summary": "Raise the pod limit"})
            approved = await kit.call(
                "change_ticket_create", {"service": "checkout", "summary": "Raise the pod limit"}, approval="appr-1"
            )
            readiness = await kit.readiness()

        assert read.structured is not None
        assert (read.structured["found"], read.structured["source"]) == (True, "fixture")
        assert change.refusal == "approval_required"
        assert approved.structured is not None
        assert (approved.structured["ticket_id"], approved.structured["approval_id"]) == ("CHG-0001", "appr-1")
        assert readiness.ready is True
        assert kit.requests == []

    async def test_every_committed_fixture_file_answers_as_it_expects(self) -> None:
        async with start_test_plugin(example.create_cmdb_plugin(), fixtures=True) as kit:
            for path in sorted((EXAMPLE / "fixtures").glob("*.json")):
                case = json.loads(path.read_text(encoding="utf-8"))
                approval = (case.get("caller") or {}).get("approval_id") or False
                result = await kit.call(path.name.split(".")[0], case["arguments"], approval=approval)

                assert result.is_error is case["expect"]["is_error"], path.name
                want = case["expect"].get("structured_content") or {}
                assert result.structured is not None or not want, path.name
                assert {key: (result.structured or {}).get(key) for key in want} == want, path.name
