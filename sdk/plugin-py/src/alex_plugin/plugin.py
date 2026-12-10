from __future__ import annotations

import asyncio
import copy
import inspect
import json
import os
import socket
import sys
import time
import uuid
from collections.abc import AsyncIterator, Callable, Generator, Mapping, Sequence
from contextlib import asynccontextmanager, contextmanager
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any, Literal

import anyio
import anyio.to_thread
import httpx2
import mcp_types as types
import uvicorn
from mcp.server.context import ServerRequestContext
from mcp.server.lowlevel import Server
from pydantic import ValidationError
from starlette.applications import Starlette
from starlette.requests import Request
from starlette.responses import JSONResponse
from starlette.routing import Route

from .caller import (
    CALLER_META_KEY,
    Caller,
    CallerVerification,
    CallerVerifier,
    caller_verification_from_env,
    create_caller_verifier,
    jwks_url_for,
)
from .config import Config, ConfigDeclaration, invalid_config, missing_config
from .errors import CallerTokenError, DefinitionProblem, PluginDefinitionError
from .http import Http
from .log import Logger, LogSink, stdout_sink
from .manifest import (
    MANIFEST_FILE,
    MANIFEST_MIME_TYPE,
    MANIFEST_SDK,
    MANIFEST_URI,
    Manifest,
    manifest_problems,
    manifest_yaml,
)
from .refusal import REFUSAL_META_KEY, ToolRefusal
from .secrets import SecretDeclaration, Secrets, missing_secrets
from .tool import Tool, ToolContext, error_paths

MCP_PATH = "/mcp"
"""Path of the MCP endpoint (streamable HTTP)."""
HEALTH_PATH = "/healthz"
"""Liveness: 200 while the process serves HTTP."""
READY_PATH = "/readyz"
"""Readiness: 200 only when every required secret and setting is set and valid and the JWKS was read once."""
ENV_FIXTURES = "ALEX_PLUGIN_FIXTURES"
"""Set to 1 to serve each tool's fixture instead of its handler."""
FIXTURE_SECRET_PLACEHOLDER = "fixture-placeholder"  # noqa: S105 - a marker value, not a credential
"""The value a required secret gets in fixture mode when it is unset."""

_ANY_HOST = "0.0.0.0"  # noqa: S104
_LOOPBACK = "127.0.0.1"
_JWKS_PREFETCH_SECONDS = 5.0
_JWKS_NEVER_FETCHED = "jwks_never_fetched"

Fixture = Mapping[str, Any] | Callable[[Any, ToolContext], Any]
"""A canned result of a tool for fixture mode: the result itself, or a function of the arguments and the
context (sync or async). It is checked against the tool's output schema like a handler's result."""

CallerSetting = CallerVerification | Literal["insecure-dev"]


@dataclass(frozen=True)
class RunningPlugin:
    url: str
    """URL of the MCP endpoint."""
    port: int


@dataclass(frozen=True)
class Readiness:
    ready: bool
    reasons: list[str]
    """Why not, sorted: `secret_unset:NAME`, `config_unset:NAME`, `config_invalid:NAME` and `jwks_never_fetched`."""


@dataclass(frozen=True)
class RuntimeOverrides:
    """What a test or a host may replace when it serves a plugin. Anything left out comes from the definition."""

    env: Mapping[str, str] | None = None
    caller: CallerSetting | None = None
    transport: httpx2.AsyncBaseTransport | None = None
    """The transport behind ctx.http."""
    log_sink: LogSink | None = None
    http_backoff_ms: int | None = None
    """Base of the retry backoff of ctx.http, in ms."""


class _EmbeddedServer(uvicorn.Server):
    """A uvicorn server that leaves SIGINT and SIGTERM to the program serving the plugin.

    uvicorn replaces both handlers while it serves and raises the signal again once it stops; a plugin
    served from a test or by `Plugin.serve` owns its own shutdown instead.
    """

    @contextmanager
    def capture_signals(self) -> Generator[None]:
        yield


def _error_result(text: str, meta: dict[str, Any] | None = None) -> types.CallToolResult:
    return types.CallToolResult(is_error=True, content=[types.TextContent(type="text", text=text)], _meta=meta)


def _refusal_result(tool: str, refusal: ToolRefusal) -> types.CallToolResult:
    return _error_result(
        f"{tool}: refused ({refusal.reason}): {refusal.message}", {REFUSAL_META_KEY: {"reason": refusal.reason}}
    )


def _dev_caller() -> Caller:
    return Caller(
        sub="dev",
        groups=(),
        call_id=str(uuid.uuid4()),
        issuer="insecure-dev",
        audience="insecure-dev",
        expires_at=datetime.now(UTC) + timedelta(seconds=60),
        verified=False,
    )


async def _insecure_verifier(_token: object) -> Caller:
    return _dev_caller()


def _port_from_env(env: Mapping[str, str]) -> int:
    raw = env.get("PORT")
    if not raw:
        return 8080
    if not raw.isascii() or not raw.isdigit() or int(raw) > 65535:
        raise ValueError("PORT must be an integer from 0 to 65535")
    return int(raw)


def _fixture_env(
    env: Mapping[str, str], secrets: Sequence[SecretDeclaration], config: Sequence[ConfigDeclaration]
) -> dict[str, str]:
    """Fixture mode gives required secrets and settings a placeholder, so a plugin runs with no real values."""
    filled = dict(env)
    for secret in secrets:
        if not secret.optional and not filled.get(secret.name):
            filled[secret.name] = FIXTURE_SECRET_PLACEHOLDER
    for setting in config:
        if setting.required and not filled.get(setting.name):
            placeholder = {"string": "fixture", "number": "0", "boolean": "false"}
            filled[setting.name] = placeholder.get(setting.type, setting.enum[0] if setting.enum else "")
    return filled


class _Runtime:
    """What one serving of a plugin reads: environment, caller verification, ctx.http transport and log sink."""

    def __init__(self, plugin: Plugin, overrides: RuntimeOverrides) -> None:
        base_env = overrides.env if overrides.env is not None else plugin._env
        self.fixtures = base_env.get(ENV_FIXTURES) == "1"
        self.env: Mapping[str, str] = (
            _fixture_env(base_env, plugin._secrets, plugin._config) if self.fixtures else base_env
        )
        self.caller = overrides.caller if overrides.caller is not None else plugin._caller
        self.insecure = self.caller == "insecure-dev"
        self.transport = overrides.transport
        self.http_backoff_ms = overrides.http_backoff_ms
        self.log = Logger(
            overrides.log_sink or plugin._log_sink, {"plugin": plugin.name, "plugin_version": plugin.version}
        )
        self.secrets = Secrets(plugin._secrets, self.env)
        self.config = Config(plugin._config, self.env)
        self._plugin = plugin
        self._verifier: CallerVerifier | None = None
        self._verification: CallerVerification | None = None
        self._jwks_fetched = self.insecure

    def verifier(self) -> CallerVerifier:
        """Created on the first call or at serve, so writing the manifest needs no caller settings."""
        if self._verifier is not None:
            return self._verifier
        if self.caller == "insecure-dev":
            self._verifier = _insecure_verifier
            return self._verifier
        self._verification = self.caller or caller_verification_from_env(self.env)
        verify = create_caller_verifier(self._verification)

        async def verified(token: object) -> Caller:
            caller = await verify(token)
            self._jwks_fetched = True
            return caller

        self._verifier = verified
        return verified

    def readiness(self) -> Readiness:
        plugin = self._plugin
        reasons = sorted(
            [
                *(f"secret_unset:{name}" for name in missing_secrets(plugin._secrets, self.env)),
                *(f"config_unset:{name}" for name in missing_config(plugin._config, self.env)),
                *(f"config_invalid:{problem.split(':')[0]}" for problem in invalid_config(plugin._config, self.env)),
                *([] if self._jwks_fetched else [_JWKS_NEVER_FETCHED]),
            ]
        )
        return Readiness(ready=not reasons, reasons=reasons)

    async def prefetch_jwks(self) -> None:
        """Reads the JWKS once so readiness can say the install is reachable."""
        self.verifier()
        if self._jwks_fetched or self._verification is None:
            return
        try:
            async with httpx2.AsyncClient(timeout=_JWKS_PREFETCH_SECONDS) as client:
                response = await client.get(jwks_url_for(self._verification))
            self._jwks_fetched = response.is_success
        except httpx2.HTTPError:
            self._jwks_fetched = False


class Plugin:
    """A checked plugin: an MCP server with a manifest v1. Create it with define_plugin."""

    def __init__(
        self,
        *,
        name: str,
        version: str,
        description: str | None,
        tools: Sequence[Tool],
        secrets: Sequence[SecretDeclaration],
        config: Sequence[ConfigDeclaration],
        egress: Sequence[str],
        fixtures: Mapping[str, Fixture],
        manifest: Manifest,
        caller: CallerSetting | None,
        env: Mapping[str, str],
        log_sink: LogSink,
    ) -> None:
        self.name = name
        self.version = version
        self.description = description
        self._tools = {tool.name: tool for tool in tools}
        self._secrets = tuple(secrets)
        self._config = tuple(config)
        self._egress = tuple(egress)
        self._fixtures = dict(fixtures)
        self._manifest = manifest
        self._manifest_text = manifest_yaml(manifest)
        self._caller = caller
        self._env = env
        self._log_sink = log_sink

    @property
    def tools(self) -> list[Tool]:
        """The tools, in the order of the definition."""
        return list(self._tools.values())

    @property
    def fixtures(self) -> dict[str, Fixture]:
        """The fixtures by tool name."""
        return dict(self._fixtures)

    def manifest(self) -> Manifest:
        """The manifest v1 of this plugin."""
        return copy.deepcopy(self._manifest)

    def manifest_yaml(self) -> str:
        """The text of plugin.yaml."""
        return self._manifest_text

    def write_manifest(self, file: str | os.PathLike[str] = MANIFEST_FILE) -> Path:
        """Writes plugin.yaml (or `file`) and returns the path written."""
        path = Path(file)
        path.write_text(self._manifest_text, encoding="utf-8")
        return path

    async def _run(self, tool: Tool, arguments: Any, ctx: ToolContext, rt: _Runtime) -> Any:
        if rt.fixtures:
            fixture = self._fixtures.get(tool.name)
            if fixture is None:
                raise ToolRefusal("no_fixture", f"fixture mode is on and {tool.name} has no fixture")
            result = copy.deepcopy(dict(fixture)) if isinstance(fixture, Mapping) else fixture(arguments, ctx)
        elif inspect.iscoroutinefunction(tool.handler):
            result = await tool.handler(arguments, ctx)
        else:
            # A plain function may block on I/O, so it runs in a worker thread and never stalls other calls.
            # On timeout the thread is abandoned: Python cannot stop it, only stop waiting for it.
            result = await anyio.to_thread.run_sync(tool.handler, arguments, ctx, abandon_on_cancel=True)
        if inspect.isawaitable(result):
            result = await result
        return result

    async def _call_tool(
        self, rt: _Runtime, ctx: ServerRequestContext[Any], params: types.CallToolRequestParams
    ) -> types.CallToolResult:
        tool = self._tools.get(params.name)
        if tool is None:
            return _error_result(f"{params.name}: this plugin has no such tool")

        try:
            caller = await rt.verifier()((ctx.meta or {}).get(CALLER_META_KEY))
        except CallerTokenError as err:
            rt.log.warn("caller rejected", tool=tool.name, reason=err.reason)
            return _error_result(str(err))
        except Exception as err:
            rt.log.warn("caller rejected", tool=tool.name, reason="jwks_unavailable", error=err)
            return _error_result("caller token rejected")

        log = rt.log.bind(tool=tool.name, call_id=caller.call_id)
        started = time.perf_counter()

        def elapsed() -> int:
            return round((time.perf_counter() - started) * 1000)

        log.info("tool call started", sub=caller.sub, approval_id=caller.approval_id, tier=tool.tier)

        not_ready = [reason for reason in rt.readiness().reasons if reason != _JWKS_NEVER_FETCHED]
        if not_ready:
            log.warn("tool call", outcome="refused", reason="not_ready", not_ready=not_ready)
            return _refusal_result(
                tool.name, ToolRefusal("not_ready", f"the plugin is not ready: {', '.join(not_ready)}")
            )

        try:
            arguments = tool.input.model_validate_json(json.dumps(params.arguments or {}), strict=True)
        except ValidationError as err:
            paths = error_paths(err)
            log.warn("tool call", outcome="invalid_input", duration_ms=elapsed(), paths=paths)
            return _error_result(f"{tool.name}: the arguments do not match the input schema at {', '.join(paths)}")

        async def progress(fraction: float, message: str | None) -> None:
            await ctx.session.report_progress(min(1.0, max(0.0, fraction)), 1, message or None)

        context = ToolContext(
            caller=caller,
            call_id=caller.call_id,
            secrets=rt.secrets,
            config=rt.config,
            http=Http(self._egress, transport=rt.transport, backoff_ms=rt.http_backoff_ms),
            log=log,
            fixtures=rt.fixtures,
            report_progress=progress,
        )
        finished = False
        result: Any = None
        try:
            with anyio.move_on_after(tool.timeout_seconds):
                result = await self._run(tool, arguments, context, rt)
                finished = True
        except ToolRefusal as refusal:
            log.info("tool call", outcome="refused", reason=refusal.reason, duration_ms=elapsed())
            return _refusal_result(tool.name, refusal)
        except Exception as err:
            log.error("tool call", outcome="crash", duration_ms=elapsed(), error=err)
            return _error_result(f"{tool.name}: internal error (call {caller.call_id})")
        if not finished:
            log.warn("tool call", outcome="timeout", duration_ms=elapsed())
            return _refusal_result(
                tool.name,
                ToolRefusal("timeout", f"the call ran past its timeout of {tool.timeout_seconds} seconds"),
            )

        try:
            checked = result if isinstance(result, tool.output) else tool.output.model_validate(result, strict=True)
            structured = checked.model_dump(mode="json")
        except ValidationError as err:
            paths = error_paths(err)
            log.error("tool call", outcome="invalid_output", duration_ms=elapsed(), paths=paths)
            return _error_result(
                f"{tool.name}: the result does not match the declared output schema at {', '.join(paths)}"
            )

        log.info("tool call", outcome="ok", duration_ms=elapsed(), fixture=True if rt.fixtures else None)
        text = json.dumps(structured, ensure_ascii=False, separators=(",", ":"))
        return types.CallToolResult(structured_content=structured, content=[types.TextContent(type="text", text=text)])

    def _manifest_resource(self) -> types.Resource:
        return types.Resource(
            name="manifest",
            uri=MANIFEST_URI,
            description="F200 plugin manifest v1 of this plugin.",
            mime_type=MANIFEST_MIME_TYPE,
        )

    def _server(self, rt: _Runtime) -> Server[Any]:
        async def list_tools(
            _ctx: ServerRequestContext[Any], _params: types.PaginatedRequestParams | None
        ) -> types.ListToolsResult:
            return types.ListToolsResult(
                tools=[
                    types.Tool(
                        name=tool.name,
                        title=tool.title,
                        description=tool.description,
                        input_schema=tool.input_schema,
                        output_schema=tool.output_schema,
                        annotations=types.ToolAnnotations.model_validate(tool.annotations),
                    )
                    for tool in self._tools.values()
                ]
            )

        async def call_tool(
            ctx: ServerRequestContext[Any], params: types.CallToolRequestParams
        ) -> types.CallToolResult:
            return await self._call_tool(rt, ctx, params)

        async def list_resources(
            _ctx: ServerRequestContext[Any], _params: types.PaginatedRequestParams | None
        ) -> types.ListResourcesResult:
            return types.ListResourcesResult(resources=[self._manifest_resource()])

        async def read_resource(
            _ctx: ServerRequestContext[Any], params: types.ReadResourceRequestParams
        ) -> types.ReadResourceResult:
            if str(params.uri) != MANIFEST_URI:
                raise ValueError(f"unknown resource {params.uri}: this plugin serves only {MANIFEST_URI}")
            return types.ReadResourceResult(
                contents=[
                    types.TextResourceContents(uri=MANIFEST_URI, mime_type=MANIFEST_MIME_TYPE, text=self._manifest_text)
                ]
            )

        return Server(
            self.name,
            version=self.version,
            description=self.description,
            get_tool_input_schema=lambda name: self._tools[name].input_schema if name in self._tools else None,
            on_list_tools=list_tools,
            on_call_tool=call_tool,
            on_list_resources=list_resources,
            on_read_resource=read_resource,
        )

    def server(self, overrides: RuntimeOverrides | None = None) -> Server[Any]:
        """The MCP server of this plugin, for a transport other than the built-in streamable HTTP."""
        return self._server(_Runtime(self, overrides or RuntimeOverrides()))

    def _app(self, rt: _Runtime, host: str) -> Starlette:
        rt.verifier()

        async def health(_request: Request) -> JSONResponse:
            return JSONResponse({"status": "ok", "plugin": self.name, "version": self.version})

        async def ready(_request: Request) -> JSONResponse:
            await rt.prefetch_jwks()
            readiness = rt.readiness()
            return JSONResponse(
                {
                    "ready": readiness.ready,
                    "reasons": readiness.reasons,
                    "plugin": self.name,
                    "version": self.version,
                    "fixtures": rt.fixtures,
                },
                status_code=200 if readiness.ready else 503,
            )

        async def not_found(_request: Request) -> JSONResponse:
            return JSONResponse({"error": "not found"}, status_code=404)

        # Notifications such as progress go out on an SSE response; a call that emits none is answered as JSON.
        return self._server(rt).streamable_http_app(
            streamable_http_path=MCP_PATH,
            stateless_http=True,
            json_response=False,
            host=host,
            custom_starlette_routes=[
                Route(HEALTH_PATH, health, methods=["GET"]),
                Route(READY_PATH, ready, methods=["GET"]),
                Route("/{path:path}", not_found),
            ],
        )

    def app(self, host: str = _ANY_HOST, overrides: RuntimeOverrides | None = None) -> Starlette:
        """The ASGI app: MCP over streamable HTTP at /mcp, liveness at /healthz and readiness at /readyz.

        It starts while a required secret or setting is unset: /readyz then answers 503 naming it and every
        call is refused as `not_ready`. Raises when the caller verification settings are missing.
        """
        return self._app(_Runtime(self, overrides or RuntimeOverrides()), host)

    @asynccontextmanager
    async def serving(
        self, *, port: int | None = None, host: str | None = None, overrides: RuntimeOverrides | None = None
    ) -> AsyncIterator[RunningPlugin]:
        """Serves the plugin until the block ends.

        `port` defaults to PORT from the environment, then 8080; 0 picks a free port. `host` defaults to
        0.0.0.0, and is always 127.0.0.1 in insecure dev mode.
        """
        settings = overrides or RuntimeOverrides()
        rt = _Runtime(self, settings)
        if rt.insecure:
            rt.log.warn("insecure dev mode: caller tokens are not verified, listening on loopback only")
        if rt.fixtures:
            rt.log.warn("fixture mode: tools answer with fixtures, results are marked source fixture")
        bind_host = _LOOPBACK if rt.insecure else (host or _ANY_HOST)
        app = self._app(rt, bind_host)
        await rt.prefetch_jwks()
        start = rt.readiness()
        if not start.ready:
            rt.log.error("plugin not ready", reasons=start.reasons)

        env = settings.env if settings.env is not None else self._env
        sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        sock.bind((bind_host, _port_from_env(env) if port is None else port))
        bound_port = sock.getsockname()[1]

        server = _EmbeddedServer(uvicorn.Config(app, log_config=None, access_log=False, lifespan="on"))
        task = asyncio.create_task(server.serve(sockets=[sock]))
        try:
            while not server.started:
                if task.done():
                    task.result()
                    raise RuntimeError("the plugin server stopped before it started")
                await asyncio.sleep(0.01)
            url_host = _LOOPBACK if bind_host == _ANY_HOST else bind_host
            rt.log.info("plugin listening", host=bind_host, port=bound_port, tools=len(self._tools), ready=start.ready)
            yield RunningPlugin(url=f"http://{url_host}:{bound_port}{MCP_PATH}", port=bound_port)
        finally:
            server.should_exit = True
            await task
            sock.close()

    async def serve(self, *, port: int | None = None, host: str | None = None) -> None:
        """Serves the plugin until the process gets SIGINT or SIGTERM."""
        import signal

        stop = asyncio.Event()
        loop = asyncio.get_running_loop()
        for signum in (signal.SIGINT, signal.SIGTERM):
            loop.add_signal_handler(signum, stop.set)
        async with self.serving(port=port, host=host):
            await stop.wait()

    def run(self, argv: Sequence[str] | None = None) -> None:
        """The entry point of a plugin program: `manifest [file]` writes plugin.yaml, anything else serves."""
        args = list(sys.argv[1:] if argv is None else argv)
        if args and args[0] == "manifest":
            file = self.write_manifest(args[1] if len(args) > 1 else MANIFEST_FILE)
            Logger(self._log_sink, {"plugin": self.name, "plugin_version": self.version}).info(
                "manifest written", file=str(file), tools=len(self._tools)
            )
            return
        asyncio.run(self.serve())


def _fixture_problems(tools: Sequence[Tool], fixtures: Mapping[str, Fixture]) -> list[DefinitionProblem]:
    names = {tool.name for tool in tools}
    return [
        DefinitionProblem(f"fixtures.{name}", f"{json.dumps(name)} is not a tool of this plugin")
        for name in sorted(fixtures)
        if name not in names
    ]


def define_plugin(
    *,
    name: str,
    version: str,
    tools: Sequence[Tool],
    description: str | None = None,
    secrets: Sequence[SecretDeclaration] = (),
    config: Sequence[ConfigDeclaration] = (),
    egress: Sequence[str] = (),
    audit_arguments: str = "hash",
    fixtures: Mapping[str, Fixture] | None = None,
    caller: CallerSetting | None = None,
    env: Mapping[str, str] | None = None,
    log_sink: LogSink = stdout_sink,
) -> Plugin:
    """Checks a plugin definition against the manifest v1 rules and returns the plugin.

    name: the manifest `name`, unique in an install: 2 to 64 of a-z, 0-9 and `-`, starting with a letter.
    version: Semantic Versioning 2.0.0.
    description: one line on what the plugin does, sent to clients as the MCP server description. It is
        not part of the manifest: Alex shows the tool descriptions of plugin.yaml.
    secrets: what the handlers may read, by environment variable name. Values never appear in the manifest.
        Mark a secret `optional=True` when the plugin works without it; a handler checks `ctx.secrets.has`.
    config: non-secret settings the install admin sets per plugin connection, read with `ctx.config`. A
        required setting that is unset keeps the plugin not ready, naming it.
    egress: hosts the plugin calls, without scheme, port or path. ctx.http refuses anything else; the
        runtime blocks it too.
    audit_arguments: how Alex keeps call arguments in its audit log, `hash` (the default) or `redacted`.
    fixtures: canned results by tool name, served instead of the handlers when ALEX_PLUGIN_FIXTURES=1.
    caller: how the caller token of each call is verified. Defaults to ALEX_ISSUER, ALEX_PLUGIN_AUDIENCE
        and ALEX_JWKS_URL from the environment. `"insecure-dev"` checks nothing and listens on loopback only.

    Raises PluginDefinitionError naming every problem, so an invalid plugin fails at import, not at
    registration.
    """
    declared = [SecretDeclaration(name=s.name, description=s.description, optional=s.optional) for s in secrets]
    settings = list(config)
    manifest: Manifest = {
        "name": name,
        "version": version,
        "sdk": MANIFEST_SDK,
        "tools": [tool.manifest for tool in tools],
    }
    if declared:
        manifest["secrets"] = [
            {"name": s.name, "description": s.description, **({"optional": True} if s.optional else {})}
            for s in declared
        ]
    if settings:
        manifest["config"] = [setting.manifest for setting in settings]
    if egress:
        manifest["egress"] = list(egress)
    manifest["audit"] = {"arguments": audit_arguments}

    problems = [*manifest_problems(manifest), *_fixture_problems(tools, fixtures or {})]
    if problems:
        raise PluginDefinitionError(problems)

    return Plugin(
        name=name,
        version=version,
        description=description,
        tools=tools,
        secrets=declared,
        config=settings,
        egress=egress,
        fixtures=fixtures or {},
        manifest=manifest,
        caller=caller,
        env=os.environ if env is None else env,
        log_sink=log_sink,
    )
