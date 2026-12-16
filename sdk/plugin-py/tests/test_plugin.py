from __future__ import annotations

import json
import threading
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

import anyio
import pytest
import yaml
from mcp import Client
from pydantic import BaseModel

from alex_plugin import (
    CALLER_META_KEY,
    MANIFEST_SCHEMA_URL,
    CallerVerification,
    Logger,
    PluginDefinitionError,
    SecretDeclaration,
    SecretError,
    Secrets,
    ToolContext,
    caller_verification_from_env,
    define_plugin,
    define_tool,
)
from alex_plugin.caller import jwks_url_for

from .conftest import REPO, Logs, Tokens

AUDIENCE = "plugin:conn-erp"
VALID = {"kind": "signed", "key": "trusted", "expires_in": 60, "claims": {}}


class EchoIn(BaseModel):
    text: str
    times: int = 1


class EchoOut(BaseModel):
    text: str
    token_seen: str


def echo_tool() -> Any:
    def echo(args: EchoIn, ctx: ToolContext) -> EchoOut:
        ctx.log.info("echo", text=args.text)
        return EchoOut(text=args.text * args.times, token_seen=ctx.secrets.get("ERP_API_TOKEN"))

    return define_tool(
        name="echo_get", description="Echoes the text.", tier="read", input=EchoIn, output=EchoOut, handler=echo
    )


SECRET = SecretDeclaration(name="ERP_API_TOKEN", description="Service token.")


class TestDefinition:
    def test_every_problem_is_named(self) -> None:
        with pytest.raises(PluginDefinitionError) as refused:
            define_plugin(name="Bad_Name", version="v1", tools=[], egress=["https://x.example"], audit_arguments="raw")
        assert sorted(problem.field for problem in refused.value.problems) == [
            "audit.arguments",
            "egress[0]",
            "name",
            "tools",
            "version",
        ]

    def test_a_tool_needs_pydantic_models(self) -> None:
        with pytest.raises(PluginDefinitionError) as refused:
            define_tool(
                name="t_get",
                description="A tool.",
                tier="read",
                input=dict,  # type: ignore[type-var]
                output=EchoOut,
                handler=lambda _a, _c: {},
            )
        assert [problem.field for problem in refused.value.problems] == ["tool 't_get'.input"]

    def test_write_manifest(self, tmp_path: Path) -> None:
        plugin = define_plugin(name="erp", version="1.0.0", tools=[echo_tool()], secrets=[SECRET], env={})
        written = plugin.write_manifest(tmp_path / "plugin.yaml")
        assert yaml.safe_load(written.read_text(encoding="utf-8")) == plugin.manifest()
        assert "ERP_API_TOKEN" in written.read_text(encoding="utf-8")

    def test_the_first_line_points_an_editor_at_the_schema(self) -> None:
        plugin = define_plugin(name="erp", version="1.0.0", tools=[echo_tool()], env={})
        first, rest = plugin.manifest_yaml().split("\n", 1)
        assert first == f"# yaml-language-server: $schema={MANIFEST_SCHEMA_URL}"
        assert MANIFEST_SCHEMA_URL == "https://f200.tech/schemas/plugin-manifest/v1/plugin.schema.json"
        assert rest.startswith("name: erp\n")

    def test_run_manifest_needs_no_caller_settings(self, tmp_path: Path, logs: Logs) -> None:
        plugin = define_plugin(name="erp", version="1.0.0", tools=[echo_tool()], env={}, log_sink=logs.sink)
        plugin.run(["manifest", str(tmp_path / "out.yaml")])
        assert yaml.safe_load((tmp_path / "out.yaml").read_text(encoding="utf-8"))["name"] == "erp"

    def test_the_schema_is_the_contract_copy(self) -> None:
        shipped = (REPO / "sdk/plugin-py/src/alex_plugin/schema/plugin.schema.json").read_bytes()
        assert shipped == (REPO / "sdk/plugin-ts/schema/plugin.schema.json").read_bytes()
        assert shipped == (REPO / "docs/plugins/plugin.schema.json").read_bytes()


class TestSecrets:
    def test_only_declared_names_are_readable(self) -> None:
        secrets = Secrets([SECRET], {"ERP_API_TOKEN": "s3cret", "OTHER": "x"})
        assert secrets.get("ERP_API_TOKEN") == "s3cret"
        assert secrets.names() == ["ERP_API_TOKEN"]
        with pytest.raises(SecretError) as refused:
            secrets.get("OTHER")
        assert refused.value.secret == "OTHER"  # noqa: S105

    def test_a_declared_secret_that_is_unset(self) -> None:
        with pytest.raises(SecretError):
            Secrets([SECRET], {}).get("ERP_API_TOKEN")


class TestLogger:
    def test_one_json_object_per_line(self, logs: Logs) -> None:
        log = Logger(logs.sink, {"plugin": "erp"}, lambda: datetime(2026, 1, 2, 3, 4, 5, 678000, tzinfo=UTC))
        log.bind(tool="t_get", plugin="other").warn("slow", ms=12, skipped=None, error=ValueError("bad"), ts="x")
        assert logs.records() == [
            {
                "ts": "2026-01-02T03:04:05.678Z",
                "level": "warn",
                "msg": "slow",
                "ms": 12,
                "error": {"name": "ValueError", "message": "bad"},
                "tool": "t_get",
                "plugin": "erp",
            }
        ]


class TestCallerSettings:
    def test_from_env(self) -> None:
        config = caller_verification_from_env(
            {"ALEX_ISSUER": "https://alex.example/", "ALEX_PLUGIN_AUDIENCE": AUDIENCE}
        )
        assert config.audience == AUDIENCE
        assert jwks_url_for(config) == "https://alex.example/.well-known/jwks.json"

    def test_a_jwks_url_override(self) -> None:
        config = caller_verification_from_env(
            {"ALEX_ISSUER": "https://alex.example", "ALEX_PLUGIN_AUDIENCE": AUDIENCE, "ALEX_JWKS_URL": "http://k/jwks"}
        )
        assert jwks_url_for(config) == "http://k/jwks"

    def test_missing_settings_are_named(self) -> None:
        with pytest.raises(ValueError, match=r"ALEX_ISSUER.*ALEX_PLUGIN_AUDIENCE"):
            caller_verification_from_env({})


@pytest.mark.anyio
class TestServing:
    async def test_verified_calls_reuse_the_jwks_and_never_log_the_token(self, tokens: Tokens, logs: Logs) -> None:
        plugin = define_plugin(
            name="erp",
            version="1.0.0",
            tools=[echo_tool()],
            secrets=[SECRET],
            caller=CallerVerification(issuer=tokens.install.issuer, audience=AUDIENCE),
            env={"ERP_API_TOKEN": "s3cret-value"},
            log_sink=logs.sink,
        )
        sent = []
        async with plugin.serving(port=0, host="127.0.0.1") as running, Client(running.url) as client:
            for _ in range(3):
                sent.append(tokens.build(VALID))
                result = await client.call_tool(
                    "echo_get", {"text": "ab", "times": 2}, meta={CALLER_META_KEY: sent[-1]}
                )
                assert result.is_error is False
                assert result.structured_content == {"text": "abab", "token_seen": "s3cret-value"}

            invalid = await client.call_tool("echo_get", {"text": "ab", "times": "2"}, meta={CALLER_META_KEY: sent[0]})
            assert invalid.is_error is True
            assert "input schema at times" in invalid.content[0].text

            unknown = await client.call_tool("nope", {}, meta={CALLER_META_KEY: sent[0]})
            assert unknown.is_error is True

        # One read at start for readiness, one by the verifier; the three calls share the second.
        assert tokens.install.jwks_requests == 2
        for token in sent:
            assert all(token not in line for line in logs.lines)
        handler_lines = [record for record in logs.records() if record["msg"] == "echo"]
        assert len(handler_lines) == 3
        assert all(record["tool"] == "echo_get" and record["call_id"] == "call-0001" for record in handler_lines)
        assert json.dumps(logs.records()).count("s3cret-value") == 0

    async def test_insecure_dev_serves_on_loopback_without_a_token(self, logs: Logs) -> None:
        plugin = define_plugin(
            name="erp",
            version="1.0.0",
            tools=[echo_tool()],
            secrets=[SECRET],
            caller="insecure-dev",
            env={"ERP_API_TOKEN": "s3cret-value"},
            log_sink=logs.sink,
        )
        async with plugin.serving(port=0, host="0.0.0.0") as running, Client(running.url) as client:  # noqa: S104
            assert running.url.startswith("http://127.0.0.1:")
            result = await client.call_tool("echo_get", {"text": "ab"})
            assert result.is_error is False
        assert any("insecure dev mode" in record["msg"] for record in logs.records())

    async def test_the_description_is_the_server_description_not_a_manifest_field(self, logs: Logs) -> None:
        description = "Reads and changes ERP invoices."
        plugin = define_plugin(
            name="erp",
            version="1.0.0",
            description=description,
            tools=[echo_tool()],
            secrets=[SECRET],
            caller="insecure-dev",
            env={"ERP_API_TOKEN": "s3cret-value"},
            log_sink=logs.sink,
        )
        async with plugin.serving(port=0, host="127.0.0.1") as running, Client(running.url) as client:
            info = client.server_info
            assert info is not None
            assert (info.name, info.version, info.description) == ("erp", "1.0.0", description)
        assert plugin.description == description
        assert description not in plugin.manifest_yaml()

    async def test_a_blocking_handler_does_not_stall_other_calls(self, logs: Logs) -> None:
        released = threading.Event()

        class Empty(BaseModel):
            pass

        class Done(BaseModel):
            done: bool

        def wait(_args: Empty, _ctx: ToolContext) -> Done:
            return Done(done=released.wait(timeout=10))

        async def release(_args: Empty, _ctx: ToolContext) -> Done:
            released.set()
            return Done(done=True)

        plugin = define_plugin(
            name="erp",
            version="1.0.0",
            tools=[
                define_tool(
                    name="wait_get", description="Blocks.", tier="read", input=Empty, output=Done, handler=wait
                ),
                define_tool(
                    name="release_get", description="Unblocks.", tier="read", input=Empty, output=Done, handler=release
                ),
            ],
            caller="insecure-dev",
            env={},
            log_sink=logs.sink,
        )
        results: dict[str, Any] = {}
        async with plugin.serving(port=0) as running, Client(running.url) as client:

            async def call(name: str) -> None:
                results[name] = await client.call_tool(name, {})

            with anyio.fail_after(5):
                async with anyio.create_task_group() as group:
                    group.start_soon(call, "wait_get")
                    await anyio.sleep(0.2)
                    group.start_soon(call, "release_get")

        assert results["wait_get"].structured_content == {"done": True}
        assert results["release_get"].structured_content == {"done": True}
