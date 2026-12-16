from __future__ import annotations

import time
from collections.abc import Callable
from typing import Any

import anyio
import httpx2
import pytest

from alex_plugin import HTTP_DEFAULTS, Http, NextCursor, NextLink, NextPageNumber, ToolRefusal

pytestmark = pytest.mark.anyio

HOST = "api.example.com"
URL = f"https://{HOST}/v1/items"


class Upstream:
    """Answers ctx.http through a mock transport and records every request."""

    def __init__(self, answer: Callable[[httpx2.Request], httpx2.Response]) -> None:
        self.requests: list[httpx2.Request] = []
        self._answer = answer

    def http(self, backoff_ms: int = 1) -> Http:
        def handle(request: httpx2.Request) -> httpx2.Response:
            self.requests.append(request)
            return self._answer(request)

        return Http([HOST], transport=httpx2.MockTransport(handle), backoff_ms=backoff_ms)

    @property
    def urls(self) -> list[str]:
        return [str(request.url) for request in self.requests]


def statuses(*answers: int | tuple[int, dict[str, str]]) -> Callable[[httpx2.Request], httpx2.Response]:
    """Answers the n-th request with the n-th status (and headers); the last one repeats."""
    seen = 0

    def answer(_request: httpx2.Request) -> httpx2.Response:
        nonlocal seen
        item = answers[min(seen, len(answers) - 1)]
        status, headers = (item, {}) if isinstance(item, int) else item
        seen += 1
        return httpx2.Response(status, headers=headers, json={"status": status})

    return answer


def cursor_pages(pages: dict[str | None, dict[str, Any]]) -> Callable[[httpx2.Request], httpx2.Response]:
    def answer(request: httpx2.Request) -> httpx2.Response:
        return httpx2.Response(200, json=pages[request.url.params.get("cursor")])

    return answer


def items(body: Any) -> list[int]:
    return list(body["items"])


def next_cursor(body: Any) -> str | None:
    cursor = body.get("next")
    return cursor if isinstance(cursor, str) else None


THREE_PAGES: dict[str | None, dict[str, Any]] = {
    None: {"items": [1, 2], "next": "c2"},
    "c2": {"items": [3, 4], "next": "c3"},
    "c3": {"items": [5], "next": None},
}


@pytest.fixture
def sleeps(monkeypatch: pytest.MonkeyPatch) -> list[float]:
    """Every wait between attempts, in seconds; none of them actually waits."""
    recorded: list[float] = []

    async def no_wait(delay: float) -> None:
        recorded.append(delay)

    monkeypatch.setattr(anyio, "sleep", no_wait)
    return recorded


class TestPaginate:
    async def test_follows_every_cursor_and_concatenates_the_pages(self) -> None:
        upstream = Upstream(cursor_pages(THREE_PAGES))

        paged = await upstream.http().paginate(URL, items=items, next=NextCursor(param="cursor", cursor=next_cursor))

        assert (paged.items, paged.pages, paged.complete) == ([1, 2, 3, 4, 5], 3, True)
        assert upstream.urls == [URL, f"{URL}?cursor=c2", f"{URL}?cursor=c3"]

    async def test_the_page_cap_stops_the_walk_and_says_it_is_incomplete(self) -> None:
        upstream = Upstream(cursor_pages(THREE_PAGES))

        paged = await upstream.http().paginate(
            URL, items=items, next=NextCursor(param="cursor", cursor=next_cursor), max_pages=2
        )

        assert (paged.items, paged.pages, paged.complete) == ([1, 2, 3, 4], 2, False)
        assert len(upstream.requests) == 2

    async def test_the_item_cap_cuts_the_items_and_says_it_is_incomplete(self) -> None:
        upstream = Upstream(cursor_pages(THREE_PAGES))

        paged = await upstream.http().paginate(
            URL, items=items, next=NextCursor(param="cursor", cursor=next_cursor), max_items=3
        )

        assert (paged.items, paged.pages, paged.complete) == ([1, 2, 3], 2, False)
        assert len(upstream.requests) == 2

    async def test_a_last_page_over_the_item_cap_is_cut_and_incomplete(self) -> None:
        upstream = Upstream(cursor_pages(THREE_PAGES))

        paged = await upstream.http().paginate(
            URL, items=items, next=NextCursor(param="cursor", cursor=next_cursor), max_items=4
        )

        assert (paged.items, paged.pages, paged.complete) == ([1, 2, 3, 4], 2, False)

    async def test_exactly_the_item_cap_on_the_last_page_is_complete(self) -> None:
        upstream = Upstream(cursor_pages(THREE_PAGES))

        paged = await upstream.http().paginate(
            URL, items=items, next=NextCursor(param="cursor", cursor=next_cursor), max_items=5
        )

        assert (paged.items, paged.pages, paged.complete) == ([1, 2, 3, 4, 5], 3, True)

    async def test_follows_the_link_header_until_there_is_none(self) -> None:
        def answer(request: httpx2.Request) -> httpx2.Response:
            if request.url.params.get("page") == "2":
                return httpx2.Response(200, json={"items": [3]})
            return httpx2.Response(200, headers={"link": f'<{URL}?page=2>; rel="next"'}, json={"items": [1, 2]})

        upstream = Upstream(answer)

        paged = await upstream.http().paginate(URL, items=items, next=NextLink())

        assert (paged.items, paged.pages, paged.complete) == ([1, 2, 3], 2, True)
        assert upstream.urls == [URL, f"{URL}?page=2"]

    async def test_counts_page_numbers_until_a_page_has_no_items(self) -> None:
        def answer(request: httpx2.Request) -> httpx2.Response:
            page = int(request.url.params["page"])
            return httpx2.Response(200, json={"items": [page] if page <= 2 else []})

        upstream = Upstream(answer)

        paged = await upstream.http().paginate(URL, items=items, next=NextPageNumber(param="page"))

        assert (paged.items, paged.pages, paged.complete) == ([1, 2], 3, True)
        assert upstream.urls == [f"{URL}?page=1", f"{URL}?page=2", f"{URL}?page=3"]

    async def test_a_failing_page_is_a_refusal_naming_the_host(self) -> None:
        upstream = Upstream(statuses(500))

        with pytest.raises(ToolRefusal) as refused:
            await upstream.http().paginate(URL, items=items, next=NextCursor(param="cursor", cursor=next_cursor))

        assert (refused.value.reason, refused.value.message) == ("upstream_status", f"{HOST} answered 500")


class TestRetry:
    @pytest.mark.parametrize("status", [429, 502, 503, 504])
    async def test_a_get_retries_a_retryable_status_until_it_succeeds(self, status: int, sleeps: list[float]) -> None:
        upstream = Upstream(statuses(status, status, 200))

        body = await upstream.http().get_json(URL)

        assert body == {"status": 200}
        assert len(upstream.requests) == 3
        assert len(sleeps) == 2

    async def test_a_status_that_is_not_retryable_is_answered_at_once(self, sleeps: list[float]) -> None:
        upstream = Upstream(statuses(500, 200))

        response = await upstream.http().request(URL)

        assert (response.status, response.ok) == (500, False)
        assert (len(upstream.requests), sleeps) == (1, [])

    async def test_without_retry_after_the_backoff_doubles(self, sleeps: list[float]) -> None:
        upstream = Upstream(statuses(503, 503, 200))

        await upstream.http(backoff_ms=100).get_json(URL)

        assert sleeps == [0.1, 0.2]

    async def test_honours_retry_after_in_seconds(self, sleeps: list[float]) -> None:
        upstream = Upstream(statuses((429, {"retry-after": "2"}), 200))

        await upstream.http(backoff_ms=100).get_json(URL)

        assert sleeps == [2.0]

    async def test_a_retry_after_over_the_cap_is_cut_to_max_retry_after_ms(self, sleeps: list[float]) -> None:
        upstream = Upstream(statuses((503, {"retry-after": "3600"}), 200))

        await upstream.http().get_json(URL)

        assert sleeps == [HTTP_DEFAULTS.max_retry_after_ms / 1000]
        assert HTTP_DEFAULTS.max_retry_after_ms == 30_000

    async def test_a_post_never_retries(self, sleeps: list[float]) -> None:
        upstream = Upstream(statuses(503, 200))

        response = await upstream.http().request(URL, method="POST", json={"a": 1}, retries=5)

        assert response.status == 503
        assert (len(upstream.requests), sleeps) == (1, [])
        assert upstream.requests[0].method == "POST"

    async def test_retries_exhausted_answer_the_last_status(self, sleeps: list[float]) -> None:
        upstream = Upstream(statuses(503))

        response = await upstream.http().request(URL, retries=2)

        assert (response.status, response.ok) == (503, False)
        assert (len(upstream.requests), len(sleeps)) == (3, 2)

    async def test_retries_exhausted_on_get_json_are_an_upstream_status_refusal(self, sleeps: list[float]) -> None:
        upstream = Upstream(statuses(429))

        with pytest.raises(ToolRefusal) as refused:
            await upstream.http().get_json(URL)

        assert (refused.value.reason, refused.value.message) == ("upstream_status", f"{HOST} answered 429")
        assert len(upstream.requests) == 1 + HTTP_DEFAULTS.retries
        assert len(sleeps) == HTTP_DEFAULTS.retries

    async def test_cancellation_stops_the_wait_for_retry_after(self) -> None:
        upstream = Upstream(statuses((503, {"retry-after": "20"}), 200))
        started = time.monotonic()

        with anyio.move_on_after(0.2) as scope:
            await upstream.http().get_json(URL)

        assert scope.cancelled_caught is True
        assert time.monotonic() - started < 5
        assert len(upstream.requests) == 1
