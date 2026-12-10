from __future__ import annotations

import json
import threading
import time
import urllib.request
from collections.abc import Awaitable, Callable, Mapping
from dataclasses import dataclass
from datetime import UTC, datetime
from typing import Any
from urllib.parse import urlsplit

import anyio.to_thread
import jwt
from jwt import PyJWK

from .errors import CallerTokenError

CALLER_META_KEY = "ai.f200.alex/caller"
"""Key of the per-call caller token in the `_meta` of a tools/call request."""

JWKS_PATH = "/.well-known/jwks.json"
"""Path of the JWKS under the issuer URL of an Alex install: the Ed25519 keys caller tokens are signed with.
Not /v1/oauth/jwks, which an install serves empty."""

ENV_ISSUER = "ALEX_ISSUER"
ENV_AUDIENCE = "ALEX_PLUGIN_AUDIENCE"
ENV_JWKS_URL = "ALEX_JWKS_URL"

_ALGORITHMS = ["EdDSA"]
_JWKS_TIMEOUT_SECONDS = 5.0
_JWKS_COOLDOWN_SECONDS = 30.0
_JWKS_MAX_BYTES = 1 << 20


@dataclass(frozen=True)
class Caller:
    """The person on whose behalf Alex makes a tool call, taken from a verified caller token."""

    sub: str
    """Stable id of the principal of the turn."""
    groups: tuple[str, ...]
    call_id: str
    """Id of this tool call in Alex's call log."""
    issuer: str
    audience: str
    expires_at: datetime
    verified: bool
    """False only in insecure dev mode, where no token is checked."""
    email: str | None = None
    approval_id: str | None = None
    """Set when the call ran through an approval."""


@dataclass(frozen=True)
class CallerVerification:
    issuer: str
    """The `iss` Alex signs with: the base URL of the install."""
    audience: str
    """The `aud` of tokens for this plugin: `plugin:<connection id>`. A token for another plugin fails."""
    jwks_url: str | None = None
    """Defaults to `<issuer>/.well-known/jwks.json`."""
    clock_tolerance_seconds: float = 5
    jwks_cache_seconds: float = 600
    """How long fetched keys are reused. An unknown `kid` refetches at most every 30 s."""


CallerVerifier = Callable[[object], Awaitable[Caller]]
KeyFetcher = Callable[[], Mapping[str, Any]]


def caller_verification_from_env(env: Mapping[str, str]) -> CallerVerification:
    """Verification settings from ALEX_ISSUER, ALEX_PLUGIN_AUDIENCE and the optional ALEX_JWKS_URL."""
    issuer, audience = env.get(ENV_ISSUER), env.get(ENV_AUDIENCE)
    missing = [name for name, value in ((ENV_ISSUER, issuer), (ENV_AUDIENCE, audience)) if not value]
    if not issuer or not audience:
        raise ValueError(
            f"caller verification is not configured: set {' and '.join(missing)}, or pass define_plugin(caller=...). "
            'For local development only, pass caller="insecure-dev".'
        )
    return CallerVerification(issuer=issuer, audience=audience, jwks_url=env.get(ENV_JWKS_URL) or None)


def jwks_url_for(config: CallerVerification) -> str:
    return config.jwks_url or config.issuer.rstrip("/") + JWKS_PATH


def _http_fetcher(url: str) -> KeyFetcher:
    if urlsplit(url).scheme not in ("http", "https"):
        raise ValueError("the JWKS URL must be http or https")

    def fetch() -> Mapping[str, Any]:
        request = urllib.request.Request(url, headers={"Accept": "application/json"})  # noqa: S310
        with urllib.request.urlopen(request, timeout=_JWKS_TIMEOUT_SECONDS) as response:  # noqa: S310
            document = json.loads(response.read(_JWKS_MAX_BYTES))
        if not isinstance(document, Mapping):
            raise ValueError("the JWKS is not a JSON object")
        return document

    return fetch


class _KeySet:
    """The install's signing keys by `kid`, fetched on first use and reused for `cache_seconds`."""

    def __init__(self, fetch: KeyFetcher, cache_seconds: float) -> None:
        self._fetch = fetch
        self._cache_seconds = cache_seconds
        self._keys: dict[str | None, PyJWK] = {}
        self._fetched_at: float | None = None
        self._lock = threading.Lock()

    def _refresh(self) -> None:
        try:
            document = self._fetch()
            entries = document["keys"]
            keys: dict[str | None, PyJWK] = {}
            for entry in entries:
                if entry.get("kty") == "OKP" and entry.get("use", "sig") == "sig":
                    keys[entry.get("kid")] = PyJWK.from_dict(entry, algorithm="EdDSA")
        except Exception as err:
            raise CallerTokenError("jwks_unavailable", "the install JWKS could not be read") from err
        self._keys = keys
        self._fetched_at = time.monotonic()

    def _find(self, kid: str | None) -> PyJWK | None:
        if kid is not None:
            return self._keys.get(kid)
        return next(iter(self._keys.values())) if len(self._keys) == 1 else None

    def key(self, kid: str | None) -> PyJWK:
        with self._lock:
            age = None if self._fetched_at is None else time.monotonic() - self._fetched_at
            if age is None or age > self._cache_seconds:
                self._refresh()
                age = 0.0
            found = self._find(kid)
            if found is None and age > _JWKS_COOLDOWN_SECONDS:
                self._refresh()
                found = self._find(kid)
            if found is None:
                raise CallerTokenError("signature", "the signature does not verify against the install JWKS")
            return found


def _optional_string(claims: Mapping[str, Any], name: str) -> str | None:
    value = claims.get(name)
    if value is None or value == "":
        return None
    if not isinstance(value, str):
        raise CallerTokenError("claims", "email, groups or approval_id has the wrong type")
    return value


def _caller_from_claims(claims: Mapping[str, Any], audience: str) -> Caller:
    sub, iss, exp = claims.get("sub"), claims.get("iss"), claims.get("exp")
    if not sub or not iss or exp is None:
        raise CallerTokenError("claims", "sub, iss and exp are required")
    call_id = claims.get("call_id")
    if not isinstance(call_id, str) or call_id == "":
        raise CallerTokenError("claims", "call_id must be a non-empty string")
    groups = claims.get("groups", [])
    if not isinstance(groups, list) or not all(isinstance(group, str) for group in groups):
        raise CallerTokenError("claims", "email, groups or approval_id has the wrong type")
    return Caller(
        sub=sub,
        groups=tuple(groups),
        call_id=call_id,
        issuer=iss,
        audience=audience,
        expires_at=datetime.fromtimestamp(exp, UTC),
        verified=True,
        email=_optional_string(claims, "email"),
        approval_id=_optional_string(claims, "approval_id"),
    )


def _rejection(err: jwt.PyJWTError) -> CallerTokenError:
    if isinstance(err, jwt.ExpiredSignatureError):
        return CallerTokenError("expired", "the token is past its exp")
    if isinstance(err, jwt.InvalidAudienceError):
        return CallerTokenError("audience", "the token was issued for another audience")
    if isinstance(err, jwt.InvalidIssuerError):
        return CallerTokenError("issuer", "the token was issued by another issuer")
    if isinstance(err, jwt.MissingRequiredClaimError):
        if err.claim == "aud":
            return CallerTokenError("audience", "the token was issued for another audience")
        if err.claim == "iss":
            return CallerTokenError("issuer", "the token was issued by another issuer")
        return CallerTokenError("claims", f"claim {err.claim} is missing or invalid")
    if isinstance(err, jwt.InvalidSignatureError | jwt.InvalidAlgorithmError | jwt.InvalidKeyError):
        return CallerTokenError("signature", "the signature does not verify against the install JWKS")
    if isinstance(err, jwt.DecodeError):
        return CallerTokenError("malformed", "not a compact JWT")
    return CallerTokenError("claims", "a claim is missing or invalid")


def verify_caller_token(token: object, config: CallerVerification, keys: _KeySet) -> Caller:
    """Verifies one caller token. Raises CallerTokenError with the reason; the token is never in the message."""
    if token is None or token == "":
        raise CallerTokenError("missing", f'the request has no _meta["{CALLER_META_KEY}"]')
    if not isinstance(token, str):
        raise CallerTokenError("malformed", "the token is not a string")
    try:
        header = jwt.get_unverified_header(token)
    except jwt.PyJWTError as err:
        raise CallerTokenError("malformed", "not a compact JWT") from err
    if header.get("alg") not in _ALGORITHMS:
        raise CallerTokenError("signature", "the signature does not verify against the install JWKS")
    kid = header.get("kid")
    key = keys.key(kid if isinstance(kid, str) else None)
    try:
        claims = jwt.decode(
            token,
            key,
            algorithms=_ALGORITHMS,
            audience=config.audience,
            issuer=config.issuer,
            leeway=config.clock_tolerance_seconds,
            options={"require": ["sub", "iss", "aud", "exp"]},
        )
    except jwt.PyJWTError as err:
        raise _rejection(err) from err
    return _caller_from_claims(claims, config.audience)


def create_caller_verifier(config: CallerVerification, fetch_keys: KeyFetcher | None = None) -> CallerVerifier:
    """A verifier of caller tokens for one plugin.

    The key set is fetched on first use and cached, so a verifier is created once per process, not per call.
    """
    keys = _KeySet(fetch_keys or _http_fetcher(jwks_url_for(config)), config.jwks_cache_seconds)

    async def verify(token: object) -> Caller:
        return await anyio.to_thread.run_sync(verify_caller_token, token, config, keys)

    return verify
