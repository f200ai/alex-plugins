from __future__ import annotations

import json as jsonlib
import re
import time
from collections.abc import Callable, Mapping, Sequence
from dataclasses import dataclass, field
from email.utils import parsedate_to_datetime
from typing import Any, Final

import anyio
import httpx2

from .refusal import RefusalReason, ToolRefusal


@dataclass(frozen=True)
class HttpDefaults:
    timeout_ms: int = 30_000
    retries: int = 3
    """Retries after the first attempt, for idempotent methods only."""
    backoff_ms: int = 250
    max_retry_after_ms: int = 30_000
    """The longest Retry-After honoured; a longer one is cut to this."""
    max_response_bytes: int = 10 * 1024 * 1024


HTTP_DEFAULTS: Final = HttpDefaults()
"""Defaults of ctx.http. Every one can be lowered or raised per request."""

_IDEMPOTENT = frozenset({"GET", "HEAD", "PUT", "DELETE", "OPTIONS"})
_RETRY_STATUS = frozenset({429, 502, 503, 504})
_LINK_NEXT = re.compile(r'<([^>]+)>\s*;\s*rel="?next"?')

QueryValue = str | int | float | bool | None
Query = Mapping[str, QueryValue]


@dataclass(frozen=True)
class HttpResponse:
    status: int
    ok: bool
    """True for a 2xx status."""
    url: str
    headers: httpx2.Headers
    text: str

    def json(self) -> Any:
        """The body parsed as JSON. Refuses with `upstream_status` when it is not JSON."""
        return _parse_json(self.text, httpx2.URL(self.url).host)


@dataclass(frozen=True)
class NextCursor:
    """A cursor from the body goes into the query parameter `param` of the first URL."""

    param: str
    cursor: Callable[[Any], str | None]


@dataclass(frozen=True)
class NextLink:
    """The `Link: <url>; rel="next"` header, or a URL the body names."""

    link: Callable[[Any], str | None] | None = None


@dataclass(frozen=True)
class NextPageNumber:
    """A page number in the query parameter `param`, from `start`, until a page has no items."""

    param: str
    start: int = 1


NextPage = NextCursor | NextLink | NextPageNumber
"""How the next page is found."""


@dataclass(frozen=True)
class HttpRequest:
    """Per-request settings of paginate; request() takes the same as keyword arguments."""

    headers: Mapping[str, str] = field(default_factory=dict)
    query: Query = field(default_factory=dict)
    timeout_ms: int | None = None
    retries: int | None = None
    max_response_bytes: int | None = None


@dataclass(frozen=True)
class Paged[T]:
    items: list[T]
    pages: int
    complete: bool
    """False when a page or item cap stopped the walk before the upstream ran out of pages."""


_NO_JSON: Final = object()


def egress_allows(egress: Sequence[str], host: str) -> bool:
    """Whether `host` is listed in `egress`: exactly, or under a `*.` entry (a subdomain, never the bare domain)."""
    name = host.lower().removesuffix(".")
    return any(name.endswith(entry[1:]) if entry.startswith("*.") else entry == name for entry in egress)


def _query_text(value: str | int | float | bool) -> str:
    if isinstance(value, bool):
        return "true" if value else "false"
    return str(value)


def _target(url: str | httpx2.URL, query: Query, egress: Sequence[str]) -> httpx2.URL:
    parsed = httpx2.URL(url)
    if parsed.scheme != "https":
        netloc = parsed.host if parsed.port is None else f"{parsed.host}:{parsed.port}"
        raise ToolRefusal("egress_denied", f"{netloc}: only https is allowed, not {parsed.scheme}:")
    if not egress_allows(egress, parsed.host):
        raise ToolRefusal("egress_denied", f"{parsed.host} is not in the plugin's egress list")
    for key, value in query.items():
        if value is not None:
            parsed = parsed.copy_set_param(key, _query_text(value))
    return parsed


def _retry_after_ms(header: str | None) -> float | None:
    if header is None:
        return None
    try:
        return max(0.0, float(header) * 1000)
    except ValueError:
        pass
    try:
        at = parsedate_to_datetime(header)
    except (TypeError, ValueError):
        return None
    return max(0.0, at.timestamp() * 1000 - time.time() * 1000)


def _parse_json(text: str, host: str) -> Any:
    try:
        return jsonlib.loads(text)
    except ValueError:
        raise ToolRefusal("upstream_status", f"{host} answered a body that is not JSON") from None


def _status_refusal(response: HttpResponse, host: str) -> ToolRefusal:
    reason: RefusalReason = "not_found" if response.status == 404 else "upstream_status"
    return ToolRefusal(reason, f"{host} answered {response.status}")


def _next_link_header(header: str | None) -> str | None:
    for part in (header or "").split(","):
        match = _LINK_NEXT.search(part)
        if match is not None:
            return match.group(1)
    return None


async def _read_capped(response: httpx2.Response, limit: int, host: str) -> str:
    declared = response.headers.get("content-length")
    if declared is not None and declared.isdigit() and int(declared) > limit:
        raise ToolRefusal("response_too_large", f"{host} answered {declared} bytes, more than the cap of {limit}")
    chunks: list[bytes] = []
    size = 0
    async for chunk in response.aiter_bytes():
        size += len(chunk)
        if size > limit:
            raise ToolRefusal("response_too_large", f"{host} answered more than the cap of {limit} bytes")
        chunks.append(chunk)
    return b"".join(chunks).decode(response.encoding or "utf-8", errors="replace")


class Http:
    """HTTP for a handler, bound to the plugin's `egress`.

    A host outside it, or plain http, is refused before any I/O, naming the host. Timeouts, retries of
    idempotent methods on 429/502/503/504 (with Retry-After), cancellation of the call and a response size
    cap are built in. Redirects are not followed.
    """

    def __init__(
        self,
        egress: Sequence[str],
        *,
        transport: httpx2.AsyncBaseTransport | None = None,
        backoff_ms: int | None = None,
    ) -> None:
        self._egress = tuple(egress)
        self._transport = transport
        self._backoff_ms = HTTP_DEFAULTS.backoff_ms if backoff_ms is None else backoff_ms

    async def request(
        self,
        url: str | httpx2.URL,
        *,
        method: str = "GET",
        headers: Mapping[str, str] | None = None,
        query: Query | None = None,
        json: Any = _NO_JSON,
        body: str | bytes | None = None,
        timeout_ms: int | None = None,
        retries: int | None = None,
        max_response_bytes: int | None = None,
    ) -> HttpResponse:
        """One request. `json` is sent as JSON with content-type application/json; `body` is a raw body.

        `retries` counts retries after the first attempt; only idempotent methods retry, whatever it says.
        """
        verb = method.upper()
        to = _target(url, query or {}, self._egress)
        host = to.host
        sent_headers = {"accept": "application/json", **(headers or {})}
        content = body
        if json is not _NO_JSON:
            content = jsonlib.dumps(json)
            sent_headers["content-type"] = "application/json"
        attempts = 1 + (max(0, HTTP_DEFAULTS.retries if retries is None else retries) if verb in _IDEMPOTENT else 0)
        limit = HTTP_DEFAULTS.max_response_bytes if max_response_bytes is None else max_response_bytes
        timeout = HTTP_DEFAULTS.timeout_ms if timeout_ms is None else timeout_ms
        try:
            with anyio.fail_after(timeout / 1000):
                async with httpx2.AsyncClient(transport=self._transport, timeout=None) as client:
                    return await self._attempts(client, verb, to, sent_headers, content, attempts, limit)
        except TimeoutError:
            raise ToolRefusal("timeout", f"{host} did not answer in {timeout} ms") from None

    async def _attempts(
        self,
        client: httpx2.AsyncClient,
        method: str,
        to: httpx2.URL,
        headers: dict[str, str],
        content: str | bytes | None,
        attempts: int,
        limit: int,
    ) -> HttpResponse:
        host = to.host
        for attempt in range(attempts):
            last = attempt == attempts - 1
            try:
                async with client.stream(method, to, headers=headers, content=content) as response:
                    if response.status_code in _RETRY_STATUS and not last:
                        wait = _retry_after_ms(response.headers.get("retry-after"))
                        if wait is None:
                            wait = self._backoff_ms * 2**attempt
                        await response.aclose()
                        await anyio.sleep(min(wait, HTTP_DEFAULTS.max_retry_after_ms) / 1000)
                        continue
                    text = await _read_capped(response, limit, host)
                    return HttpResponse(
                        status=response.status_code,
                        ok=200 <= response.status_code < 300,
                        url=str(to),
                        headers=response.headers,
                        text=text,
                    )
            except httpx2.TransportError:
                if last:
                    raise ToolRefusal("upstream_unreachable", f"{host} could not be reached") from None
                await anyio.sleep(self._backoff_ms * 2**attempt / 1000)
        raise AssertionError("unreachable: the last attempt returns or raises")

    async def get_json(self, url: str | httpx2.URL, **request: Any) -> Any:
        """GET, then the body as JSON. A status that is not 2xx is a refusal: `not_found` for 404, else
        `upstream_status`."""
        return await self.send_json("GET", url, _NO_JSON, **request)

    async def send_json(self, method: str, url: str | httpx2.URL, json: Any, **request: Any) -> Any:
        """Sends `json` with `method`, then the body as JSON (None for an empty body). Statuses as get_json."""
        response = await self.request(url, method=method, json=json, **request)
        if not response.ok:
            raise _status_refusal(response, httpx2.URL(response.url).host)
        return None if response.text == "" else response.json()

    async def paginate[T](
        self,
        url: str | httpx2.URL,
        *,
        items: Callable[[Any], Sequence[T]],
        next: NextPage,
        max_pages: int = 20,
        max_items: int = 1000,
        request: HttpRequest | None = None,
    ) -> Paged[T]:
        """Walks pages with caps; `complete` says whether the walk reached the end."""
        settings = request or HttpRequest()
        collected: list[T] = []
        first = httpx2.URL(url)
        page_number = next.start if isinstance(next, NextPageNumber) else 0
        current: httpx2.URL | None = first
        pages = 0
        while current is not None:
            if pages >= max_pages or len(collected) >= max_items:
                return Paged(items=collected[:max_items], pages=pages, complete=False)
            query: dict[str, QueryValue] = dict(settings.query)
            if isinstance(next, NextPageNumber):
                query[next.param] = page_number
            response = await self.request(
                current,
                headers=settings.headers,
                query=query,
                timeout_ms=settings.timeout_ms,
                retries=settings.retries,
                max_response_bytes=settings.max_response_bytes,
            )
            if not response.ok:
                raise _status_refusal(response, current.host)
            body = response.json()
            page_items = items(body)
            pages += 1
            collected.extend(page_items)
            current = None
            if isinstance(next, NextCursor):
                cursor = next.cursor(body)
                if cursor:
                    current = first.copy_set_param(next.param, cursor)
            elif isinstance(next, NextLink):
                link = (next.link(body) if next.link is not None else None) or _next_link_header(
                    response.headers.get("link")
                )
                current = httpx2.URL(response.url).join(link) if link else None
            elif len(page_items) > 0:
                page_number += 1
                current = first
        return Paged(items=collected[:max_items], pages=pages, complete=len(collected) <= max_items)
