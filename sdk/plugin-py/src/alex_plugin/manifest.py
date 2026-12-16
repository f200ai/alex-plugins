from __future__ import annotations

import json
import math
import re
from collections.abc import Mapping, Sequence
from importlib import resources
from typing import Any, Literal, get_args

import yaml

from .errors import DefinitionProblem
from .tier import TIERS, is_tier

MANIFEST_URI = "alex-plugin://manifest"
"""URI of the MCP resource that serves the manifest."""
MANIFEST_MIME_TYPE = "application/yaml"
MANIFEST_FILE = "plugin.yaml"
MANIFEST_SCHEMA_URL = "https://f200.tech/schemas/plugin-manifest/v1/plugin.schema.json"
"""Where the published manifest v1 schema lives; the first line of plugin.yaml points an editor at it."""
MANIFEST_SCHEMA_LINE = f"# yaml-language-server: $schema={MANIFEST_SCHEMA_URL}\n"

MANIFEST_SDK = "1.1"
"""The plugin SDK contract this package writes into the manifest field `sdk`. Manifest v1 is major 1."""

MANIFEST_SCHEMA_SHA256 = "2f116789f9be41f66c1da06d39fd3ff59b71b6e231fd54b631e00ec03c05c7b6"
"""SHA-256 of schema/plugin.schema.json: the F200 plugin manifest v1 schema, a byte-for-byte copy of
pkg/pluginsdk/manifest/plugin.schema.json, which is generated from the Go types."""

Access = Literal["allow", "ask", "deny"]
"""What happens to a call before an admin sets a policy for the tool."""
ACCESSES: tuple[str, ...] = get_args(Access)

ArgumentAudit = Literal["hash", "redacted"]
"""How call arguments are kept in the audit log: their SHA-256, or the arguments with secret-looking values removed."""
ARGUMENT_AUDITS: tuple[str, ...] = get_args(ArgumentAudit)

Manifest = dict[str, Any]
"""The F200 plugin manifest v1, as written to plugin.yaml. Key order is the order in the file."""

_DEFAULT_ACCESS = {"read": "allow", "change": "ask", "destructive": "deny"}


def default_access_for_tier(tier: str) -> str:
    """The default access of a tier: a read is allowed, a change asks, a destructive call is denied."""
    return _DEFAULT_ACCESS[tier]


# The patterns and limits of the Go validator (manifest/validate.go), which stays the authority.
_NAME = re.compile(r"[a-z][a-z0-9-]{0,62}[a-z0-9]")
_SEMVER = re.compile(
    r"(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)"
    r"(?:-((?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*))?"
    r"(?:\+([0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*))?",
    re.ASCII,
)
_SDK = re.compile(r"1(\.(0|[1-9][0-9]*))?")
TOOL_NAME = re.compile(r"[A-Za-z0-9_.-]{1,128}")
_SECRET_NAME = re.compile(r"[A-Z][A-Z0-9_]{0,63}")
_HOST = re.compile(r"(\*\.)?([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?")
_NUMERIC_LAST_LABEL = re.compile(r"(^|\.)[0-9]+$")
_IPV4 = re.compile(r"(25[0-5]|2[0-4][0-9]|1[0-9]{2}|[1-9]?[0-9])(\.(25[0-5]|2[0-4][0-9]|1[0-9]{2}|[1-9]?[0-9])){3}")

_MAX_TOOLS = 256
_MAX_SECRETS = 64
_MAX_EGRESS = 64
_MAX_DESCRIPTION = 1024
_MAX_HOST_LENGTH = 253
_MAX_CONFIG = 64
_MAX_EXAMPLES = 5
_MAX_ENUM = 64
_MAX_TITLE = 128
_MAX_ENUM_VALUE = 128

MAX_TIMEOUT_SECONDS = 900
"""The longest `timeout_seconds` a tool may declare."""
RESERVED_ENV_PREFIX = "ALEX_"
"""Environment variables with this prefix belong to the runtime, never to a plugin's config."""

ConfigType = Literal["string", "number", "boolean", "enum"]
"""The types of a non-secret setting."""
CONFIG_TYPES: tuple[str, ...] = get_args(ConfigType)


def _quoted(value: object) -> str:
    return json.dumps(value, ensure_ascii=False, default=str)


def _matches(pattern: re.Pattern[str], value: object) -> bool:
    return isinstance(value, str) and pattern.fullmatch(value) is not None


def _check_description(field: str, value: object, problems: list[DefinitionProblem]) -> None:
    if not isinstance(value, str) or value.strip() == "":
        problems.append(DefinitionProblem(field, "a description is required"))
        return
    if len(value) > _MAX_DESCRIPTION:
        problems.append(DefinitionProblem(field, f"{len(value)} characters, at most {_MAX_DESCRIPTION}"))


def _check_name(
    list_name: str,
    index: int,
    name: object,
    pattern: re.Pattern[str],
    accepted: str,
    seen: dict[str, int],
    problems: list[DefinitionProblem],
) -> None:
    """Checks `name` against `pattern` and against the names seen so far, as the Go validator does."""
    field = f"{list_name}[{index}].name"
    if not _matches(pattern, name):
        problems.append(DefinitionProblem(field, f"{_quoted(name)} is not {accepted}"))
    elif name in seen:
        problems.append(DefinitionProblem(field, f"{_quoted(name)} is already declared at {list_name}[{seen[name]}]"))
    else:
        seen[name] = index  # type: ignore[index]


def _entries(value: object) -> list[Mapping[str, Any]]:
    if not isinstance(value, Sequence) or isinstance(value, str):
        return []
    return [item if isinstance(item, Mapping) else {} for item in value]


def _check_tools(tools: list[Mapping[str, Any]], problems: list[DefinitionProblem]) -> None:
    if len(tools) == 0:
        problems.append(DefinitionProblem("tools", "a plugin declares at least one tool"))
    if len(tools) > _MAX_TOOLS:
        problems.append(DefinitionProblem("tools", f"{len(tools)} tools, at most {_MAX_TOOLS}"))
    seen: dict[str, int] = {}
    for index, tool in enumerate(tools):
        at = f"tools[{index}]"
        accepted = "a tool name: 1 to 128 of A-Z, a-z, 0-9, _, . and -"
        _check_name("tools", index, tool.get("name"), TOOL_NAME, accepted, seen, problems)
        if not is_tier(tool.get("tier")):
            problems.append(DefinitionProblem(f"{at}.tier", f"must be one of {', '.join(TIERS)}"))
        if tool.get("default_access") not in ACCESSES:
            problems.append(DefinitionProblem(f"{at}.default_access", f"must be one of {', '.join(ACCESSES)}"))
        _check_description(f"{at}.description", tool.get("description"), problems)
        _check_tool_extras(at, tool, problems)


def _check_tool_extras(at: str, tool: Mapping[str, Any], problems: list[DefinitionProblem]) -> None:
    title = tool.get("title")
    if "title" in tool and (not isinstance(title, str) or title.strip() == "" or len(title) > _MAX_TITLE):
        problems.append(DefinitionProblem(f"{at}.title", f"a title is 1 to {_MAX_TITLE} characters and not blank"))
    timeout = tool.get("timeout_seconds")
    if "timeout_seconds" in tool and not _is_timeout(timeout):
        problems.append(
            DefinitionProblem(
                f"{at}.timeout_seconds",
                f"{_js(timeout)} is out of range: 1 to {MAX_TIMEOUT_SECONDS} seconds, or left out for the SDK default",
            )
        )
    examples = _entries(tool.get("examples"))
    if len(examples) > _MAX_EXAMPLES:
        problems.append(DefinitionProblem(f"{at}.examples", f"{len(examples)} examples, at most {_MAX_EXAMPLES}"))
    for index, example in enumerate(examples):
        ex = f"{at}.examples[{index}]"
        if not isinstance(example.get("arguments"), Mapping):
            problems.append(
                DefinitionProblem(f"{ex}.arguments", "arguments are an object; write {} for a call without arguments")
            )
        _check_description(f"{ex}.description", example.get("description"), problems)


def _is_timeout(value: object) -> bool:
    integral = isinstance(value, int) or (isinstance(value, float) and value.is_integer())
    return integral and not isinstance(value, bool) and 1 <= value <= MAX_TIMEOUT_SECONDS  # type: ignore[operator]


def _js(value: object) -> str:
    """`value` as JavaScript prints it in a template string, so messages match the TypeScript SDK."""
    if isinstance(value, bool):
        return "true" if value else "false"
    if isinstance(value, float) and value.is_integer():
        return str(int(value))
    if value is None:
        return "null"
    return str(value)


def _default_matches(setting: Mapping[str, Any]) -> bool:
    value, kind = setting.get("default"), setting.get("type")
    if isinstance(value, bool):
        return kind == "boolean"
    if isinstance(value, str):
        values = setting.get("enum")
        return kind == "string" or (kind == "enum" and isinstance(values, list) and value in values)
    if isinstance(value, int | float):
        return kind == "number" and math.isfinite(value)
    return False


def _check_config_type(at: str, setting: Mapping[str, Any], problems: list[DefinitionProblem]) -> None:
    kind = setting.get("type")
    if kind not in CONFIG_TYPES:
        problems.append(DefinitionProblem(f"{at}.type", f"{_quoted(kind)} is not one of {', '.join(CONFIG_TYPES)}"))
        return
    values = setting.get("enum")
    listed: list[object] = list(values) if isinstance(values, Sequence) and not isinstance(values, str) else []
    if kind == "enum" and len(listed) == 0:
        problems.append(DefinitionProblem(f"{at}.enum", "an enum setting lists its values"))
    elif kind != "enum" and values is not None:
        problems.append(DefinitionProblem(f"{at}.enum", f"only an enum setting lists values; this one is {kind}"))
    elif len(listed) > _MAX_ENUM:
        problems.append(DefinitionProblem(f"{at}.enum", f"{len(listed)} values, at most {_MAX_ENUM}"))
    seen: dict[str, int] = {}
    for index, value in enumerate(listed):
        field = f"{at}.enum[{index}]"
        if not isinstance(value, str) or value.strip() == "" or len(value) > _MAX_ENUM_VALUE:
            problems.append(DefinitionProblem(field, f"a value is 1 to {_MAX_ENUM_VALUE} characters and not blank"))
        elif value in seen:
            problems.append(DefinitionProblem(field, f"{_quoted(value)} is already listed at enum[{seen[value]}]"))
        else:
            seen[value] = index
    if "default" not in setting or setting["default"] is None:
        return
    if setting.get("required"):
        problems.append(
            DefinitionProblem(f"{at}.default", "a required setting has no default: drop the default or required")
        )
    if not _default_matches(setting):
        hint = f": one of {', '.join(str(value) for value in listed)}" if kind == "enum" else ""
        problems.append(
            DefinitionProblem(f"{at}.default", f"{_quoted(setting['default'])} is not a valid {kind} value{hint}")
        )


def _check_config(
    config: list[Mapping[str, Any]], secrets: list[Mapping[str, Any]], problems: list[DefinitionProblem]
) -> None:
    if len(config) > _MAX_CONFIG:
        problems.append(DefinitionProblem("config", f"{len(config)} settings, at most {_MAX_CONFIG}"))
    secret_at: dict[object, int] = {}
    for index, secret in enumerate(secrets):
        name = secret.get("name")
        if isinstance(name, str) and name not in secret_at:
            secret_at[name] = index
    seen: dict[str, int] = {}
    for index, setting in enumerate(config):
        at = f"config[{index}]"
        name = setting.get("name")
        quoted = _quoted(name)
        if not isinstance(name, str) or not _matches(_SECRET_NAME, name):
            problems.append(
                DefinitionProblem(
                    f"{at}.name", f"{quoted} is not a setting name: 1 to 64 of A-Z, 0-9 and _, starting with a letter"
                )
            )
        elif name.startswith(RESERVED_ENV_PREFIX):
            problems.append(
                DefinitionProblem(
                    f"{at}.name", f"{quoted} starts with {RESERVED_ENV_PREFIX}, which the runtime reserves"
                )
            )
        elif name in seen:
            problems.append(DefinitionProblem(f"{at}.name", f"{quoted} is already declared at config[{seen[name]}]"))
        elif name in secret_at:
            problems.append(
                DefinitionProblem(
                    f"{at}.name",
                    f"{quoted} is already declared as secrets[{secret_at[name]}]; "
                    "a name is a secret or a setting, not both",
                )
            )
        else:
            seen[name] = index
        _check_description(f"{at}.description", setting.get("description"), problems)
        _check_config_type(at, setting, problems)


_NUMBER = re.compile(r"-?(0|[1-9][0-9]*)(\.[0-9]+)?([eE][+-]?[0-9]+)?")


def config_value_problem(setting: Mapping[str, Any], raw: str) -> str | None:
    """Why `raw`, the text of an environment variable, is not a value of `setting`; None when it is.

    The rules of ConfigValueProblem in pkg/pluginsdk/manifest.
    """
    name, kind, quoted = setting.get("name"), setting.get("type"), _quoted(raw)
    if kind == "number":
        return None if _NUMBER.fullmatch(raw) else f"{name}: {quoted} is not a number"
    if kind == "boolean":
        return None if raw in ("true", "false") else f"{name}: {quoted} is not true or false"
    if kind == "enum":
        values = [str(value) for value in setting.get("enum") or []]
        return None if raw in values else f"{name}: {quoted} is not one of {', '.join(values)}"
    return None


def _check_secrets(secrets: list[Mapping[str, Any]], problems: list[DefinitionProblem]) -> None:
    if len(secrets) > _MAX_SECRETS:
        problems.append(DefinitionProblem("secrets", f"{len(secrets)} secrets, at most {_MAX_SECRETS}"))
    seen: dict[str, int] = {}
    for index, secret in enumerate(secrets):
        accepted = "a secret name: 1 to 64 of A-Z, 0-9 and _, starting with a letter"
        _check_name("secrets", index, secret.get("name"), _SECRET_NAME, accepted, seen, problems)
        _check_description(f"secrets[{index}].description", secret.get("description"), problems)


def _check_egress(hosts: Sequence[object], problems: list[DefinitionProblem]) -> None:
    if len(hosts) > _MAX_EGRESS:
        problems.append(DefinitionProblem("egress", f"{len(hosts)} hosts, at most {_MAX_EGRESS}"))
    seen: dict[str, int] = {}
    for index, host in enumerate(hosts):
        field = f"egress[{index}]"
        quoted = _quoted(host)
        if not isinstance(host, str) or len(host) > _MAX_HOST_LENGTH or not _matches(_HOST, host):
            problems.append(
                DefinitionProblem(
                    field,
                    f"{quoted} is not a host: a lower-case DNS name or IPv4 address without scheme, port or path; "
                    "a DNS name may start with *.",
                )
            )
            continue
        wildcard = host.startswith("*.")
        base = host[2:] if wildcard else host
        if _NUMERIC_LAST_LABEL.search(base) and (wildcard or not _matches(_IPV4, base)):
            problems.append(
                DefinitionProblem(field, f"{quoted} is not an IPv4 address: four numbers from 0 to 255, no wildcard")
            )
        elif wildcard and "." not in base:
            problems.append(
                DefinitionProblem(field, f"{quoted} is too broad: a wildcard needs at least two labels after *.")
            )
        elif host in seen:
            problems.append(DefinitionProblem(field, f"{quoted} is already listed at egress[{seen[host]}]"))
        else:
            seen[host] = index


def manifest_problems(manifest: Mapping[str, Any]) -> list[DefinitionProblem]:
    """Problems of a manifest against the v1 spec, in the order of the manifest fields.

    The rules are those of the Go validator, which stays the authority.
    """
    problems: list[DefinitionProblem] = []
    name, version, sdk = manifest.get("name"), manifest.get("version"), manifest.get("sdk")
    if not _matches(_NAME, name):
        problems.append(
            DefinitionProblem(
                "name",
                f"{_quoted(name)} is not a plugin name: 2 to 64 of a-z, 0-9 and -, "
                "starting with a letter and not ending with -",
            )
        )
    if not _matches(_SEMVER, version):
        problems.append(
            DefinitionProblem("version", f"{_quoted(version)} is not a semantic version (MAJOR.MINOR.PATCH)")
        )
    if not _matches(_SDK, sdk):
        problems.append(
            DefinitionProblem(
                "sdk", f"{_quoted(sdk)} is not a supported SDK contract: manifest v1 accepts 1 or 1.MINOR"
            )
        )
    secrets = _entries(manifest.get("secrets"))
    _check_tools(_entries(manifest.get("tools")), problems)
    _check_secrets(secrets, problems)
    _check_config(_entries(manifest.get("config")), secrets, problems)
    egress = manifest.get("egress")
    _check_egress(egress if isinstance(egress, Sequence) and not isinstance(egress, str) else [], problems)
    audit = manifest.get("audit")
    if not isinstance(audit, Mapping) or audit.get("arguments") not in ARGUMENT_AUDITS:
        problems.append(DefinitionProblem("audit.arguments", f"must be one of {', '.join(ARGUMENT_AUDITS)}"))
    return problems


def manifest_yaml(manifest: Mapping[str, Any]) -> str:
    """The manifest as the text of plugin.yaml, after the yaml-language-server schema line. The same input
    always gives the same bytes."""
    text: str = yaml.safe_dump(
        json.loads(json.dumps(manifest)),
        sort_keys=False,
        allow_unicode=True,
        default_flow_style=False,
        width=2**31 - 1,
    )
    return MANIFEST_SCHEMA_LINE + text


def manifest_schema_text() -> str:
    """The text of the manifest v1 JSON Schema shipped with this package."""
    return resources.files("alex_plugin").joinpath("schema/plugin.schema.json").read_text(encoding="utf-8")
