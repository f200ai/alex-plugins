from __future__ import annotations

from collections.abc import Mapping, Sequence
from dataclasses import dataclass

from .errors import SecretError


@dataclass(frozen=True)
class SecretDeclaration:
    name: str
    """Environment variable name: `^[A-Z][A-Z0-9_]{0,63}$`."""
    description: str
    """What the secret is and where an admin gets it."""
    optional: bool = False
    """True when the plugin works without the secret: the plugin is ready while it is unset, the manifest
    carries `optional: true`, and `secrets.get` still raises for it."""


class Secrets:
    """Read access to the secrets a plugin declared. Values come from the environment, by declared name only."""

    def __init__(self, declared: Sequence[SecretDeclaration], env: Mapping[str, str]) -> None:
        self._names = sorted(d.name for d in declared)
        self._env = env

    def get(self, name: str) -> str:
        """The value of a declared secret. Raises SecretError when the name is undeclared or the variable is unset."""
        if name not in self._names:
            raise SecretError(name, f"secret {name} is not declared in define_plugin(secrets=...)")
        value = self._env.get(name)
        if not value:
            raise SecretError(name, f"secret {name} is declared but the environment variable is not set")
        return value

    def names(self) -> list[str]:
        """Declared names, sorted."""
        return list(self._names)

    def has(self, name: str) -> bool:
        """Whether a declared secret has a value now. False for an undeclared name. Use it for optional secrets."""
        return name in self._names and bool(self._env.get(name))


def missing_secrets(declared: Sequence[SecretDeclaration], env: Mapping[str, str]) -> list[str]:
    """Declared required secrets with no value in the environment, sorted. Optional ones are skipped."""
    return sorted(d.name for d in declared if not d.optional and not env.get(d.name))
