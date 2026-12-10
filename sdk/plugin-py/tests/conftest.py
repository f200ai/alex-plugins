from __future__ import annotations

import base64
import json
import threading
import time
from collections.abc import Iterator
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any

import jwt
import pytest
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from cryptography.hazmat.primitives.serialization import Encoding, PublicFormat

from alex_plugin import JWKS_PATH

CONFORMANCE = Path(__file__).resolve().parents[2] / "conformance"
REPO = Path(__file__).resolve().parents[3]


def conformance(name: str) -> dict[str, Any]:
    return json.loads((CONFORMANCE / name).read_text(encoding="utf-8"))


class Signer:
    """An Ed25519 key that signs caller tokens the way an Alex install does."""

    def __init__(self, kid: str) -> None:
        self.kid = kid
        self._key = Ed25519PrivateKey.generate()
        raw = self._key.public_key().public_bytes(Encoding.Raw, PublicFormat.Raw)
        self.jwk = {
            "kty": "OKP",
            "crv": "Ed25519",
            "alg": "EdDSA",
            "use": "sig",
            "kid": kid,
            "x": base64.urlsafe_b64encode(raw).rstrip(b"=").decode(),
        }

    def sign(self, claims: dict[str, Any]) -> str:
        return jwt.encode(claims, self._key, algorithm="EdDSA", headers={"kid": self.kid})


class Install:
    """A stand-in for an Alex install: serves the JWKS at JWKS_PATH and counts the requests."""

    def __init__(self, keys: list[dict[str, Any]]) -> None:
        self.keys = keys
        self.jwks_requests = 0
        install = self

        class Handler(BaseHTTPRequestHandler):
            def do_GET(self) -> None:
                if self.path != JWKS_PATH:
                    self.send_error(404)
                    return
                install.jwks_requests += 1
                body = json.dumps({"keys": install.keys}).encode()
                self.send_response(200)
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


class Tokens:
    """Builds the token of a conformance case: see the description of sdk/conformance/caller.json."""

    def __init__(self, install: Install, trusted: Signer, untrusted: Signer, base_claims: dict[str, Any]) -> None:
        self.install = install
        self._signers = {"trusted": trusted, "untrusted": untrusted}
        self._base = base_claims

    def build(self, spec: dict[str, Any]) -> Any:
        if spec["kind"] == "none":
            return None
        if spec["kind"] == "raw":
            return spec["value"]
        now = int(time.time())
        claims = {**self._base, "iss": self.install.issuer, "iat": now, "exp": now + spec["expires_in"]}
        for name, value in spec["claims"].items():
            if value is None:
                claims.pop(name, None)
            else:
                claims[name] = self.install.issuer if value == "$ISSUER" else value
        return self._signers[spec["key"]].sign(claims)


class Logs:
    def __init__(self) -> None:
        self.lines: list[str] = []

    def sink(self, line: str) -> None:
        self.lines.append(line)

    def records(self) -> list[dict[str, Any]]:
        return [json.loads(line) for line in self.lines]


@pytest.fixture
def anyio_backend() -> str:
    return "asyncio"


@pytest.fixture
def tokens() -> Iterator[Tokens]:
    trusted, untrusted = Signer("key-1"), Signer("key-2")
    install = Install([trusted.jwk])
    try:
        yield Tokens(install, trusted, untrusted, conformance("caller.json")["base_claims"])
    finally:
        install.close()


@pytest.fixture
def logs() -> Logs:
    return Logs()
