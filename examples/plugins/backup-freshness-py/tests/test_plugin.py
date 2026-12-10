import json
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any

import httpx2
import pytest
from alex_plugin import VerdictItem
from alex_plugin.testing import HttpMock, MockResponse, start_test_plugin

from plugin import freshness_verdict, plugin

pytestmark = pytest.mark.anyio

FIXTURES = Path(__file__).resolve().parents[1] / "fixtures"
URL = "https://backups.example.com"
NOW = datetime(2026, 12, 10, 12, 0, tzinfo=UTC)


def _ago(hours: float) -> str:
    return (datetime.now(UTC) - timedelta(hours=hours)).isoformat()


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
        return MockResponse(body={"items": [{"id": "media-bucket", "last_success_at": None}], "next_cursor": None})
    return MockResponse(
        body={
            "items": [
                {"id": "orders-db", "last_success_at": _ago(3)},
                {"id": "billing-db", "last_success_at": _ago(49)},
            ],
            "next_cursor": "page-2",
        }
    )


def _list_mock(respond: Any = _pages) -> HttpMock:
    return HttpMock(method="GET", host="backups.example.com", path="/api/v1/backups", respond=respond)


class TestFreshnessVerdict:
    def test_partitions_fresh_stale_never_succeeded_and_unlisted(self) -> None:
        last_success = {"a": NOW - timedelta(hours=1), "b": NOW - timedelta(hours=30), "c": None}

        result = freshness_verdict(["d", "c", "b", "a", "a"], last_success, 26, NOW)

        assert result.ok is False
        assert result.passed == ["a"]
        assert result.failed == [
            VerdictItem(id="b", reason="last success 30 hours ago, over 26"),
            VerdictItem(id="c", reason="no successful run is recorded"),
        ]
        assert result.unknown == [VerdictItem(id="d", reason="the backup API does not list this backup")]
        assert result.counts.total == 4

    def test_a_backup_exactly_at_the_limit_is_fresh(self) -> None:
        result = freshness_verdict(["a"], {"a": NOW - timedelta(hours=26)}, 26, NOW)

        assert result.ok is True


class TestBackupFreshnessCheck:
    async def test_reads_every_page_and_answers_with_the_verdict_and_its_source(self) -> None:
        AUTHORIZATION_SEEN.clear()
        env = {"BACKUP_API_URL": URL}
        async with start_test_plugin(plugin, env=env, http=[_list_mock()]) as kit:
            result = await kit.call(
                "backup_freshness_check",
                {"backups": ["orders-db", "billing-db", "media-bucket", "search-index"]},
                progress=True,
            )

        assert result.is_error is False
        assert result.structured is not None
        assert (result.structured["source"], result.structured["complete"]) == ("backups.example.com", True)
        verdict = result.structured["verdict"]
        assert (verdict["ok"], verdict["passed"]) == (False, ["orders-db"])
        assert [item["id"] for item in verdict["failed"]] == ["billing-db", "media-bucket"]
        assert [item["id"] for item in verdict["unknown"]] == ["search-index"]
        assert [request.url for request in kit.requests] == [
            f"{URL}/api/v1/backups",
            f"{URL}/api/v1/backups?cursor=page-2",
        ]
        assert AUTHORIZATION_SEEN == [None, None]
        assert [update.message for update in result.progress] == ["listing backups"]

    async def test_sends_the_optional_token_when_it_is_set(self) -> None:
        AUTHORIZATION_SEEN.clear()
        env = {"BACKUP_API_URL": URL, "BACKUP_API_TOKEN": "test-token"}
        async with start_test_plugin(plugin, env=env, http=[_list_mock()]) as kit:
            result = await kit.call("backup_freshness_check", {"backups": ["orders-db"]})

        assert result.is_error is False
        assert AUTHORIZATION_SEEN == ["Bearer test-token", "Bearer test-token"]

    async def test_max_age_hours_comes_from_config(self) -> None:
        env = {"BACKUP_API_URL": URL, "MAX_AGE_HOURS": "72"}
        async with start_test_plugin(plugin, env=env, http=[_list_mock()]) as kit:
            result = await kit.call("backup_freshness_check", {"backups": ["billing-db"]})

        assert result.structured is not None
        assert (result.structured["max_age_hours"], result.structured["verdict"]["ok"]) == (72, True)

    async def test_refuses_with_the_upstream_status_when_the_api_fails(self) -> None:
        async with start_test_plugin(
            plugin, env={"BACKUP_API_URL": URL}, http=[_list_mock(MockResponse(status=500))]
        ) as kit:
            result = await kit.call("backup_freshness_check", {"backups": ["orders-db"]})

        assert (result.is_error, result.refusal) == (True, "upstream_status")

    async def test_refuses_a_url_outside_egress_before_any_request(self) -> None:
        async with start_test_plugin(plugin, env={"BACKUP_API_URL": "https://elsewhere.example.com"}) as kit:
            result = await kit.call("backup_freshness_check", {"backups": ["orders-db"]})

        assert result.refusal == "egress_denied"
        assert kit.requests == []

    async def test_is_not_ready_without_the_api_url_and_refuses_calls(self) -> None:
        async with start_test_plugin(plugin) as kit:
            answer = await kit.readiness()
            result = await kit.call("backup_freshness_check", {"backups": ["orders-db"]})

        assert (answer.ready, answer.reasons) == (False, ["config_unset:BACKUP_API_URL"])
        assert result.refusal == "not_ready"

    async def test_is_ready_without_the_optional_token(self) -> None:
        async with start_test_plugin(plugin, env={"BACKUP_API_URL": URL}) as kit:
            answer = await kit.readiness()

        assert answer.ready is True


class TestFixtures:
    async def test_every_committed_fixture_answers_as_it_expects_in_fixture_mode(self) -> None:
        paths = sorted(FIXTURES.glob("*.json"))
        assert paths != []
        async with start_test_plugin(plugin, fixtures=True) as kit:
            for path in paths:
                case = json.loads(path.read_text(encoding="utf-8"))
                result = await kit.call(path.name.split(".")[0], case["arguments"])
                expect = case["expect"]

                assert result.is_error is expect.get("is_error", False), path.name
                assert result.refusal == expect.get("refusal", result.refusal), path.name
                want = expect.get("structured_content") or {}
                assert _subset_mismatch("structured_content", want, result.structured or {}) is None, path.name
            assert kit.requests == []

    def test_the_committed_plugin_yaml_is_the_one_the_code_generates(self) -> None:
        committed = (FIXTURES.parent / "plugin.yaml").read_text(encoding="utf-8")
        assert committed == plugin.manifest_yaml()
