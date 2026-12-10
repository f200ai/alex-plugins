from __future__ import annotations

from dataclasses import dataclass
from typing import Literal


@dataclass(frozen=True)
class DefinitionProblem:
    """One problem in a plugin definition, named by the manifest field it concerns."""

    field: str
    message: str


class PluginDefinitionError(Exception):
    """Raised by define_plugin and define_tool. Lists every problem found, not only the first."""

    def __init__(self, problems: list[DefinitionProblem]) -> None:
        super().__init__("invalid plugin definition: " + "; ".join(f"{p.field}: {p.message}" for p in problems))
        self.problems = tuple(problems)


CallerRejection = Literal[
    "missing", "malformed", "expired", "audience", "issuer", "signature", "claims", "jwks_unavailable"
]


class CallerTokenError(Exception):
    """Raised when the caller token of a tool call is absent or does not verify. Never carries the token."""

    def __init__(self, reason: CallerRejection, detail: str) -> None:
        super().__init__(f"caller token rejected ({reason}): {detail}")
        self.reason: CallerRejection = reason


class SecretError(Exception):
    """Raised when a handler asks for a secret that is not declared or not set. Never carries a value."""

    def __init__(self, secret: str, message: str) -> None:
        super().__init__(message)
        self.secret = secret


class ConfigError(Exception):
    """Raised when a handler reads a setting that is not declared, has no value, or has a value of the wrong type."""

    def __init__(self, setting: str, message: str) -> None:
        super().__init__(message)
        self.setting = setting
