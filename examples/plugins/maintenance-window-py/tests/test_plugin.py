import json
from pathlib import Path
from typing import Any

import httpx2
import pytest
from alex_plugin.testing import HttpMock, MockResponse, start_test_plugin

from plugin import plugin

pytestmark = pytest.mark.anyio

FIXTURES = Path(__file__).resolve().parents[1] / "fixtures"
HOST = "maintenance.example.com"
URL = f"https://{HOST}"
ENV = {"MAINTENANCE_API_TOKEN": "test-token"}
CREATE = {
    "service": "billing",
    "starts_at": "2027-01-05T03:00:00+01:00",
    "duration_minutes": 90,
    "reason": "Database minor version upgrade",
}


def _subset_mismatch(path: str, want: Any, got: Any) -> str | None:
    """The fixture rule of `alex plugin test`: every field written in `want` is in `got` with the same value."""
    if not isinstance(want, dict):
        return None if want == got else f"{path} is {got!r}, want {want!r}"
    if not isinstance(got, dict):
        return f"{path} is {got!r}, want an object"
    for key in sorted(want):
        if key not in got:
            return f"{path}.{key} is missing"
        problem = _subset_mismatch(f"{path}.{key}", want[key], got[key])
        if problem is not None:
            return problem
    return None


AUTHORIZATION_SEEN: list[str | None] = []


def _pages(request: httpx2.Request) -> MockResponse:
    AUTHORIZATION_SEEN.append(request.headers.get("authorization"))
    if request.url.params.get("cursor") == "page-2":
        return MockResponse(
            body={
                "items": [
                    {
                        "id": "mw-7",
                        "service": "billing",
                        "starts_at": "2027-01-02T01:00:00Z",
                        "ends_at": "2027-01-02T02:00:00Z",
                        "reason": "Certificate rotation",
                    },
                    {"id": "mw-broken", "service": "billing"},
                ],
                "next_cursor": None,
            }
        )
    return MockResponse(
        body={
            "items": [
                {
                    "id": "mw-9",
                    "service": "billing",
                    "starts_at": "2027-01-05T02:00:00Z",
                    "ends_at": "2027-01-05T03:30:00Z",
                    "reason": "Database minor version upgrade",
                }
            ],
            "next_cursor": "page-2",
        }
    )


def _list_mock() -> HttpMock:
    return HttpMock(method="GET", host=HOST, path="/api/v1/windows", respond=_pages)


def _create_mock(respond: MockResponse | None = None) -> HttpMock:
    return HttpMock(
        method="POST", host=HOST, path="/api/v1/windows", respond=respond or MockResponse(body={"id": "mw-42"})
    )


class TestMaintenanceWindowList:
    async def test_reads_every_page_sorted_by_start_with_the_count_and_its_source(self) -> None:
        AUTHORIZATION_SEEN.clear()
        async with start_test_plugin(plugin, env=ENV, http=[_list_mock()]) as kit:
            result = await kit.call("maintenance_window_list", {"service": "billing"})

        assert result.is_error is False
        assert result.structured is not None
        assert (result.structured["source"], result.structured["complete"]) == (HOST, True)
        assert result.structured["subject"] == "maintenance windows of billing"
        assert result.structured["count"] == 2
        assert [window["id"] for window in result.structured["windows"]] == ["mw-7", "mw-9"]
        assert [request.url for request in kit.requests] == [
            f"{URL}/api/v1/windows?service=billing",
            f"{URL}/api/v1/windows?cursor=page-2&service=billing",
        ]
        assert AUTHORIZATION_SEEN == ["Bearer test-token", "Bearer test-token"]

    async def test_without_a_service_it_asks_for_every_service(self) -> None:
        async with start_test_plugin(plugin, env=ENV, http=[_list_mock()]) as kit:
            result = await kit.call("maintenance_window_list", {})

        assert result.structured is not None
        assert result.structured["subject"] == "maintenance windows of every service"
        assert kit.requests[0].url == f"{URL}/api/v1/windows"

    async def test_is_not_ready_without_the_token_and_refuses_calls(self) -> None:
        async with start_test_plugin(plugin) as kit:
            answer = await kit.readiness()
            result = await kit.call("maintenance_window_list", {})

        assert (answer.ready, answer.reasons) == (False, ["secret_unset:MAINTENANCE_API_TOKEN"])
        assert result.refusal == "not_ready"
        assert kit.requests == []


class TestMaintenanceWindowCreate:
    async def test_sends_the_post_once_approved_with_the_window_the_caller_and_the_approval(self) -> None:
        async with start_test_plugin(plugin, env=ENV, http=[_create_mock()]) as kit:
            result = await kit.call("maintenance_window_create", CREATE, approval="apr-7", sub="dev@example.com")

        assert result.is_error is False
        assert result.structured == {
            "window_id": "mw-42",
            "service": "billing",
            "starts_at": "2027-01-05T02:00:00Z",
            "ends_at": "2027-01-05T03:30:00Z",
            "requested_by": "dev@example.com",
            "approval_id": "apr-7",
        }
        assert [(request.method, request.url) for request in kit.requests] == [("POST", f"{URL}/api/v1/windows")]
        assert json.loads(kit.requests[0].body) == {
            "service": "billing",
            "starts_at": "2027-01-05T02:00:00Z",
            "ends_at": "2027-01-05T03:30:00Z",
            "reason": "Database minor version upgrade",
            "requested_by": "dev@example.com",
            "approval_id": "apr-7",
        }

    async def test_refuses_without_an_approval_and_calls_nothing(self) -> None:
        async with start_test_plugin(plugin, env=ENV, http=[_create_mock()]) as kit:
            result = await kit.call("maintenance_window_create", CREATE)

        assert (result.is_error, result.refusal) == (True, "approval_required")
        assert kit.requests == []

    async def test_refuses_an_invalid_input_and_calls_nothing(self) -> None:
        async with start_test_plugin(plugin, env=ENV, http=[_create_mock()]) as kit:
            zero = await kit.call("maintenance_window_create", {**CREATE, "duration_minutes": 0}, approval=True)
            naive = await kit.call(
                "maintenance_window_create", {**CREATE, "starts_at": "2027-01-05T02:00:00"}, approval=True
            )

        assert (zero.is_error, naive.is_error) == (True, True)
        assert "input schema" in zero.text
        assert kit.requests == []

    async def test_refuses_when_the_api_answers_without_a_window_id(self) -> None:
        async with start_test_plugin(plugin, env=ENV, http=[_create_mock(MockResponse(body={}))]) as kit:
            result = await kit.call("maintenance_window_create", CREATE, approval=True)

        assert result.refusal == "upstream_status"


class TestManifest:
    def test_the_create_tool_is_a_change_that_waits_for_a_person(self) -> None:
        manifest = plugin.manifest()
        assert [(tool["name"], tool["tier"], tool["default_access"]) for tool in manifest["tools"]] == [
            ("maintenance_window_list", "read", "allow"),
            ("maintenance_window_create", "change", "ask"),
        ]
        assert [secret["name"] for secret in manifest["secrets"]] == ["MAINTENANCE_API_TOKEN"]
        assert [setting["name"] for setting in manifest["config"]] == ["MAINTENANCE_API_URL"]
        assert manifest["egress"] == [HOST]

    def test_the_committed_plugin_yaml_is_the_one_the_code_generates(self) -> None:
        committed = (FIXTURES.parent / "plugin.yaml").read_text(encoding="utf-8")
        assert committed == plugin.manifest_yaml()


class TestFixtures:
    async def test_every_committed_fixture_answers_as_it_expects_in_fixture_mode(self) -> None:
        paths = sorted(FIXTURES.glob("*.json"))
        assert {path.name.split(".")[0] for path in paths} == {tool["name"] for tool in plugin.manifest()["tools"]}
        async with start_test_plugin(plugin, fixtures=True) as kit:
            for path in paths:
                case = json.loads(path.read_text(encoding="utf-8"))
                approval = case.get("caller", {}).get("approval_id", False)
                result = await kit.call(path.name.split(".")[0], case["arguments"], approval=approval)
                expect = case["expect"]

                assert result.is_error is expect.get("is_error", False), path.name
                assert result.refusal == expect.get("refusal", result.refusal), path.name
                want = expect.get("structured_content") or {}
                assert _subset_mismatch("structured_content", want, result.structured or {}) is None, path.name
            assert kit.requests == []
