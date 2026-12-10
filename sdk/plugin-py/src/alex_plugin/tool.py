from __future__ import annotations

import copy
import inspect
import json
from collections.abc import Awaitable, Callable, Mapping, Sequence
from dataclasses import dataclass, field
from datetime import datetime
from typing import Any

from pydantic import BaseModel, ValidationError

from .caller import Caller
from .config import Config
from .errors import DefinitionProblem, PluginDefinitionError
from .http import Http
from .log import Logger
from .manifest import ACCESSES, MAX_TIMEOUT_SECONDS, TOOL_NAME, default_access_for_tier
from .result import Envelope, envelope
from .secrets import Secrets
from .tier import TIERS, annotations_for_tier, is_tier

DEFAULT_TIMEOUT_SECONDS = 60
"""How long a call may run when the tool declares no `timeout_seconds`."""

ProgressSink = Callable[[float, str | None], Awaitable[None]]


async def _no_progress(_fraction: float, _message: str | None) -> None:
    return None


@dataclass(frozen=True)
class ToolContext:
    """What a tool handler gets besides its arguments."""

    caller: Caller
    """The person the call is made for, from the verified caller token."""
    call_id: str
    """Id of this call in Alex's call log. Also on every line of `log`."""
    secrets: Secrets
    """Declared secrets, read from the environment."""
    config: Config
    """Declared settings, typed, with their defaults."""
    http: Http
    """HTTP bound to the plugin's egress. Cancelled with the call and by the tool's timeout."""
    log: Logger
    """JSON logger bound to the plugin, the tool and the call id."""
    fixtures: bool = False
    """True when ALEX_PLUGIN_FIXTURES=1 serves fixtures instead of handlers."""
    report_progress: ProgressSink = field(default=_no_progress, repr=False, compare=False)

    async def progress(self, fraction: float, message: str | None = None) -> None:
        """Reports progress, 0 to 1, as an MCP progress notification when the client asked for one."""
        await self.report_progress(fraction, message)

    def envelope(self, subject: str, source: str, *, complete: bool, observed_at: datetime | None = None) -> Envelope:
        """Subject, source, observed_at, age_seconds and complete; the source is `fixture` in fixture mode."""
        return envelope(subject, "fixture" if self.fixtures else source, complete=complete, observed_at=observed_at)


@dataclass(frozen=True)
class ToolExample:
    """A sample call: shown to the model and the admin, and run by `alex plugin test` against the input schema."""

    arguments: Mapping[str, Any]
    description: str


Handler = Callable[[Any, ToolContext], Any | Awaitable[Any]]


@dataclass(frozen=True)
class Tool:
    """A checked tool, ready for define_plugin."""

    name: str
    description: str
    tier: str
    default_access: str
    input: type[BaseModel]
    output: type[BaseModel]
    handler: Handler
    annotations: dict[str, bool] = field(compare=False)
    input_schema: dict[str, Any] = field(compare=False)
    output_schema: dict[str, Any] = field(compare=False)
    title: str | None = None
    examples: tuple[ToolExample, ...] = ()
    timeout_seconds: int = DEFAULT_TIMEOUT_SECONDS
    """How long one call may run, in seconds."""
    declared_timeout: bool = field(default=False, compare=False)
    idempotent: bool = False

    @property
    def manifest(self) -> dict[str, Any]:
        """The tool's entry in the manifest, in the order of the file."""
        entry: dict[str, Any] = {"name": self.name}
        if self.title is not None:
            entry["title"] = self.title
        entry.update(tier=self.tier, default_access=self.default_access, description=self.description)
        if self.examples:
            entry["examples"] = [
                {"arguments": copy.deepcopy(dict(example.arguments)), "description": example.description}
                for example in self.examples
            ]
        if self.declared_timeout:
            entry["timeout_seconds"] = self.timeout_seconds
        if self.idempotent:
            entry["idempotent"] = True
        return entry


def error_paths(err: ValidationError) -> list[str]:
    """The sorted, distinct paths of a validation error, `(root)` for the object itself."""
    return sorted({".".join(str(part) for part in issue["loc"]) or "(root)" for issue in err.errors()})


def _schema(at: str, model: object, mode: str, problems: list[DefinitionProblem]) -> dict[str, Any] | None:
    """The MCP server lists each schema as JSON Schema, so a model that cannot be written as such is refused here."""
    if not (inspect.isclass(model) and issubclass(model, BaseModel)):
        problems.append(DefinitionProblem(at, "must be a pydantic BaseModel subclass"))
        return None
    try:
        schema = model.model_json_schema(mode=mode)  # type: ignore[arg-type]
    except Exception as err:
        problems.append(DefinitionProblem(at, f"cannot be written as JSON Schema: {err}"))
        return None
    if schema.get("type") != "object":
        problems.append(DefinitionProblem(at, "must be a model whose JSON Schema root is an object"))
    return schema


def _check_examples(
    at: str, examples: Sequence[ToolExample], model: type[BaseModel], problems: list[DefinitionProblem]
) -> None:
    for index, example in enumerate(examples):
        try:
            model.model_validate_json(json.dumps(example.arguments, default=str), strict=True)
        except ValidationError as err:
            problems.append(
                DefinitionProblem(
                    f"{at}.examples[{index}].arguments",
                    f"do not match the input schema at {', '.join(error_paths(err))}",
                )
            )
        except TypeError:
            problems.append(DefinitionProblem(f"{at}.examples[{index}].arguments", "do not match the input schema"))


def define_tool[InputT: BaseModel, OutputT: BaseModel](
    *,
    name: str,
    description: str,
    tier: str,
    input: type[InputT],
    output: type[OutputT],
    handler: Callable[[InputT, ToolContext], OutputT | dict[str, Any] | Awaitable[OutputT | dict[str, Any]]],
    default_access: str | None = None,
    title: str | None = None,
    examples: Sequence[ToolExample] = (),
    timeout_seconds: int | None = None,
    idempotent: bool = False,
) -> Tool:
    """Checks a tool definition and derives what Alex needs from it.

    The MCP annotations come from the tier, and so does `default_access` when it is not given: read is
    `allow`, change is `ask`, destructive is `deny`. `title` is a short human name. `examples` are up to 5
    sample calls whose arguments must match `input`. `timeout_seconds` is how long one call may run, 1 to
    900, default 60. `idempotent` is True when calling twice with the same arguments has the effect of
    calling once. Raises PluginDefinitionError naming every problem.
    """
    problems: list[DefinitionProblem] = []
    at = f"tool {name!r}"
    if not isinstance(name, str) or TOOL_NAME.fullmatch(name) is None:
        problems.append(DefinitionProblem(f"{at}.name", "must be 1 to 128 of A-Z, a-z, 0-9, _, . and -"))
    if not isinstance(description, str) or description.strip() == "":
        problems.append(DefinitionProblem(f"{at}.description", "a description is required"))
    if not is_tier(tier):
        problems.append(DefinitionProblem(f"{at}.tier", f"must be one of {', '.join(TIERS)}"))
    if default_access is not None and default_access not in ACCESSES:
        problems.append(DefinitionProblem(f"{at}.default_access", f"must be one of {', '.join(ACCESSES)}"))
    if not callable(handler):
        problems.append(DefinitionProblem(f"{at}.handler", "must be a function"))
    if timeout_seconds is not None and (
        not isinstance(timeout_seconds, int)
        or isinstance(timeout_seconds, bool)
        or not 1 <= timeout_seconds <= MAX_TIMEOUT_SECONDS
    ):
        problems.append(
            DefinitionProblem(f"{at}.timeout_seconds", f"must be an integer from 1 to {MAX_TIMEOUT_SECONDS}")
        )
    input_schema = _schema(f"{at}.input", input, "validation", problems)
    if input_schema is not None:
        _check_examples(at, examples, input, problems)
    output_schema = _schema(f"{at}.output", output, "serialization", problems)
    if problems or input_schema is None or output_schema is None:
        raise PluginDefinitionError(problems)
    annotations = annotations_for_tier(tier)
    if idempotent:
        annotations = {**annotations, "idempotentHint": True}
    return Tool(
        name=name,
        description=description,
        tier=tier,
        default_access=default_access or default_access_for_tier(tier),
        input=input,
        output=output,
        handler=handler,
        annotations=annotations,
        input_schema=input_schema,
        output_schema=output_schema,
        title=title,
        examples=tuple(examples),
        timeout_seconds=DEFAULT_TIMEOUT_SECONDS if timeout_seconds is None else timeout_seconds,
        declared_timeout=timeout_seconds is not None,
        idempotent=idempotent,
    )
