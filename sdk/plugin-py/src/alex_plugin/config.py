from __future__ import annotations

from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from typing import Any

from .errors import ConfigError
from .manifest import ConfigType, config_value_problem

ConfigValue = str | int | float | bool


@dataclass(frozen=True)
class ConfigDeclaration:
    """A non-secret setting the install admin sets per plugin connection.

    It reaches the plugin as an environment variable of the same name.
    """

    name: str
    """Environment variable name: `^[A-Z][A-Z0-9_]{0,63}$`, not starting with ALEX_."""
    description: str
    type: ConfigType
    enum: tuple[str, ...] | None = None
    """The allowed values of an enum setting."""
    default: ConfigValue | None = None
    """The value when the admin sets none. Not allowed on a required setting."""
    required: bool = False
    """True when the plugin cannot run until the admin sets it."""

    @property
    def manifest(self) -> dict[str, Any]:
        """The setting as written to plugin.yaml, in the order of the file."""
        entry: dict[str, Any] = {"name": self.name, "description": self.description, "type": self.type}
        if self.enum is not None:
            entry["enum"] = list(self.enum)
        if self.default is not None:
            entry["default"] = self.default
        if self.required:
            entry["required"] = True
        return entry


def _raw(env: Mapping[str, str], name: str) -> str | None:
    value = env.get(name)
    return value if value else None


def _parse(setting: ConfigDeclaration, text: str) -> ConfigValue:
    if setting.type == "number":
        number = float(text)
        return int(number) if number.is_integer() and "." not in text and "e" not in text.lower() else number
    if setting.type == "boolean":
        return text == "true"
    return text


class Config:
    """Read access to the settings a plugin declared, from the environment variables of the same names."""

    def __init__(self, declared: Sequence[ConfigDeclaration], env: Mapping[str, str]) -> None:
        self._by_name = {setting.name: setting for setting in declared}
        self._env = env

    def _setting(self, name: str) -> ConfigDeclaration:
        found = self._by_name.get(name)
        if found is None:
            raise ConfigError(name, f"setting {name} is not declared in define_plugin(config=...)")
        return found

    def get(self, name: str) -> ConfigValue | None:
        """The value of a declared setting, typed by its declaration (an enum is its string).

        The default when unset, None when unset without a default. Raises ConfigError for a name that is
        not declared or a value that is not of the declared type.
        """
        declaration = self._setting(name)
        text = _raw(self._env, name)
        if text is None:
            return declaration.default
        problem = config_value_problem(declaration.manifest, text)
        if problem is not None:
            raise ConfigError(name, problem)
        return _parse(declaration, text)

    def _typed(self, name: str, kinds: tuple[str, ...], what: str) -> ConfigValue:
        declaration = self._setting(name)
        if declaration.type not in kinds:
            raise ConfigError(name, f"setting {name} is {declaration.type}, not {what}")
        value = self.get(name)
        if value is None:
            raise ConfigError(name, f"setting {name} is not set and has no default")
        return value

    def string(self, name: str) -> str:
        """As get, for a string or enum setting that is required or has a default. Raises when it has no value."""
        return str(self._typed(name, ("string", "enum"), "a string"))

    def number(self, name: str) -> int | float:
        """As get, for a number setting that is required or has a default. Raises when it has no value."""
        value = self._typed(name, ("number",), "a number")
        assert isinstance(value, int | float)
        return value

    def boolean(self, name: str) -> bool:
        """As get, for a boolean setting that is required or has a default. Raises when it has no value."""
        return bool(self._typed(name, ("boolean",), "a boolean"))

    def has(self, name: str) -> bool:
        """Whether a declared setting has a value now, set or by default."""
        setting = self._by_name.get(name)
        return setting is not None and (_raw(self._env, name) is not None or setting.default is not None)

    def names(self) -> list[str]:
        """Declared names, sorted."""
        return sorted(self._by_name)


def missing_config(declared: Sequence[ConfigDeclaration], env: Mapping[str, str]) -> list[str]:
    """Required settings with no value, sorted."""
    return sorted(setting.name for setting in declared if setting.required and _raw(env, setting.name) is None)


def invalid_config(declared: Sequence[ConfigDeclaration], env: Mapping[str, str]) -> list[str]:
    """Why each set value is not of its declared type, sorted by name."""
    problems: list[str] = []
    for setting in sorted(declared, key=lambda item: item.name):
        text = _raw(env, setting.name)
        problem = None if text is None else config_value_problem(setting.manifest, text)
        if problem is not None:
            problems.append(problem)
    return problems
