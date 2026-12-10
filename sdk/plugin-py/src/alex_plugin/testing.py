"""The in-process test kit: `alex_plugin.testing`.

It plays Alex for a plugin under test: a signing key with a JWKS on loopback, caller tokens minted per call,
an MCP client, and mocks for ctx.http.
"""

from __future__ import annotations

import base64
import inspect
import json
import re
import threading
import time
from collections.abc import AsyncIterator, Awaitable, Callable, Mapping, Sequence
from contextlib import asynccontextmanager
from dataclasses import dataclass, field
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any, cast

import httpx2
import jwt
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from cryptography.hazmat.primitives.serialization import Encoding, PublicFormat
from mcp import Client
from mcp_types import RequestParamsMeta

from .caller import CALLER_META_KEY, JWKS_PATH, CallerVerification
from .log import LogSink
from .plugin import ENV_FIXTURES, READY_PATH, Plugin, RunningPlugin, RuntimeOverrides
from .refusal import REFUSAL_META_KEY

TEST_AUDIENCE = "plugin:conn-test"
"""The audience the kit mints tokens for."""

_KID = "test-key"


@dataclass(frozen=True)
class MockResponse:
    status: int = 200
    headers: Mapping[str, str] = field(default_factory=dict)
    body: Any = None
    """Sent as JSON unless it is a string."""


MockAnswer = MockResponse | Callable[[httpx2.Request], MockResponse | Awaitable[MockResponse]]


@dataclass(frozen=True)
class HttpMock:
    host: str
    path: str | re.Pattern[str]
    """Exact path, or a pattern searched in the path."""
    respond: MockAnswer
    method: str | None = None
    """Upper-case method; any method when left out."""


@dataclass(frozen=True)
class RecordedRequest:
    method: str
    url: str
    body: str


@dataclass(frozen=True)
class ProgressUpdate:
    progress: float
    message: str | None = None


@dataclass(frozen=True)
class CallResult:
    is_error: bool
    structured: dict[str, Any] | None
    """The structured result; None for an error."""
    text: str
    refusal: str | None
    """The refusal reason when the error is a refusal."""
    progress: list[ProgressUpdate]


@dataclass(frozen=True)
class ReadinessAnswer:
    status: int
    ready: bool
    reasons: list[str]


def _matches(mock: HttpMock, request: httpx2.Request) -> bool:
    path = request.url.path
    return (
        (mock.method is None or mock.method.upper() == request.method)
        and mock.host == request.url.host
        and (mock.path == path if isinstance(mock.path, str) else mock.path.search(path) is not None)
    )


def _mock_transport(mocks: Sequence[HttpMock], requests: list[RecordedRequest]) -> httpx2.MockTransport:
    async def handle(request: httpx2.Request) -> httpx2.Response:
        requests.append(
            RecordedRequest(method=request.method, url=str(request.url), body=request.content.decode("utf-8"))
        )
        mock = next((m for m in mocks if _matches(m, request)), None)
        if mock is None:
            return httpx2.Response(599, text=f"no mock for {request.method} {request.url.host}{request.url.path}")
        answer = mock.respond(request) if callable(mock.respond) else mock.respond
        if inspect.isawaitable(answer):
            answer = await answer
        text = answer.body if isinstance(answer.body, str) else json.dumps(answer.body)
        headers = {"content-type": "application/json", **answer.headers}
        return httpx2.Response(answer.status, headers=headers, text=text)

    return httpx2.MockTransport(handle)


class _Jwks:
    """The JWKS of a fresh Ed25519 key, served on loopback at JWKS_PATH."""

    def __init__(self) -> None:
        self.key = Ed25519PrivateKey.generate()
        raw = self.key.public_key().public_bytes(Encoding.Raw, PublicFormat.Raw)
        jwk = {
            "kty": "OKP",
            "crv": "Ed25519",
            "x": base64.urlsafe_b64encode(raw).rstrip(b"=").decode(),
            "kid": _KID,
            "alg": "EdDSA",
            "use": "sig",
        }
        document = json.dumps({"keys": [jwk]}).encode()

        class Handler(BaseHTTPRequestHandler):
            def do_GET(self) -> None:
                found = self.path == JWKS_PATH
                body = document if found else b"{}"
                self.send_response(200 if found else 404)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def log_message(self, *_args: Any) -> None:
                pass

        self._server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.issuer = f"http://127.0.0.1:{self._server.server_address[1]}"
        self._thread = threading.Thread(target=self._server.serve_forever, daemon=True)
        self._thread.start()

    def close(self) -> None:
        self._server.shutdown()
        self._server.server_close()


class TestPlugin:
    """A plugin served on loopback as Alex would reach it. Get one from start_test_plugin."""

    __test__ = False

    def __init__(self, running: RunningPlugin, client: Client, jwks: _Jwks, requests: list[RecordedRequest]) -> None:
        self.running = running
        self.requests = requests
        """Every request ctx.http made, in order."""
        self._client = client
        self._jwks = jwks
        self._calls = 0

    def mint_token(
        self,
        *,
        approval: bool | str = False,
        groups: Sequence[str] = (),
        sub: str = "test-user",
        email: str = "test-user@example.com",
        call_id: str | None = None,
    ) -> str:
        """A caller token as Alex mints it. `approval=True` adds a generated approval id, a string sets it."""
        self._calls += 1
        now = int(time.time())
        claims: dict[str, Any] = {
            "iss": self._jwks.issuer,
            "aud": TEST_AUDIENCE,
            "sub": sub,
            "email": email,
            "groups": list(groups),
            "call_id": call_id or f"call-{self._calls}",
            "iat": now,
            "exp": now + 60,
        }
        approval_id = f"appr-{self._calls}" if approval is True else approval or None
        if approval_id:
            claims["approval_id"] = approval_id
        return jwt.encode(claims, self._jwks.key, algorithm="EdDSA", headers={"kid": _KID, "typ": "JWT"})

    async def call(
        self,
        tool: str,
        arguments: Mapping[str, Any] | None = None,
        *,
        approval: bool | str = False,
        groups: Sequence[str] = (),
        sub: str = "test-user",
        email: str = "test-user@example.com",
        progress: bool = False,
    ) -> CallResult:
        """Calls `tool` with a freshly minted token. `progress=True` asks for progress notifications."""
        updates: list[ProgressUpdate] = []

        async def on_progress(progress: float, total: float | None, message: str | None) -> None:
            updates.append(ProgressUpdate(progress=progress, message=message or None))

        token = self.mint_token(approval=approval, groups=groups, sub=sub, email=email)
        result = await self._client.call_tool(
            tool,
            dict(arguments or {}),
            progress_callback=on_progress if progress else None,
            meta=cast("RequestParamsMeta", {CALLER_META_KEY: token}),
        )
        text = "".join(block.text for block in result.content if block.type == "text")
        refusal = (result.meta or {}).get(REFUSAL_META_KEY)
        return CallResult(
            is_error=result.is_error is True,
            structured=None if result.is_error else result.structured_content,
            text=text,
            refusal=refusal.get("reason") if isinstance(refusal, Mapping) else None,
            progress=updates,
        )

    async def readiness(self) -> ReadinessAnswer:
        """GET /readyz."""
        async with httpx2.AsyncClient() as client:
            response = await client.get(httpx2.URL(self.running.url).join(READY_PATH))
        body = response.json()
        return ReadinessAnswer(status=response.status_code, ready=body["ready"], reasons=body["reasons"])


@asynccontextmanager
async def start_test_plugin(
    plugin: Plugin,
    *,
    env: Mapping[str, str] | None = None,
    fixtures: bool = False,
    http: Sequence[HttpMock] = (),
    log_sink: LogSink | None = None,
) -> AsyncIterator[TestPlugin]:
    """Serves `plugin` on loopback with a fresh signing key, until the block ends.

    `env` is the environment the plugin reads secrets and settings from (nothing else of the process).
    `fixtures` serves fixtures instead of handlers. `http` answers ctx.http; a request no mock matches gets
    status 599, so the test sees it.
    """
    jwks = _Jwks()
    requests: list[RecordedRequest] = []
    served_env = {**(env or {}), **({ENV_FIXTURES: "1"} if fixtures else {})}
    overrides = RuntimeOverrides(
        env=served_env,
        caller=CallerVerification(issuer=jwks.issuer, audience=TEST_AUDIENCE),
        transport=_mock_transport(http, requests),
        log_sink=log_sink or (lambda _line: None),
        http_backoff_ms=1,
    )
    try:
        async with (
            plugin.serving(port=0, host="127.0.0.1", overrides=overrides) as running,
            Client(running.url) as client,
        ):
            yield TestPlugin(running, client, jwks, requests)
    finally:
        jwks.close()
