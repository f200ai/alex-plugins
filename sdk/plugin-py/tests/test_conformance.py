"""The conformance suite of sdk/conformance, run against this SDK.

The TypeScript SDK runs the same files in sdk/plugin-ts/test/conformance.test.ts. A case is changed in
the fixture, never in one harness only.
"""

from __future__ import annotations

import asyncio
import hashlib
import json
import urllib.request
from typing import Any

import jsonschema
import pytest
import yaml
from mcp import Client
from pydantic import BaseModel

import alex_plugin
from alex_plugin import (
    CALLER_META_KEY,
    REFUSAL_META_KEY,
    CallerTokenError,
    CallerVerification,
    ConfigDeclaration,
    PluginDefinitionError,
    ToolContext,
    ToolExample,
    ToolRefusal,
    create_caller_verifier,
    define_plugin,
    define_tool,
    manifest_problems,
)

from .conftest import Logs, Tokens, conformance

TIERS = conformance("tiers.json")
MANIFEST = conformance("manifest.json")
CALLER = conformance("caller.json")
SERVED = conformance("served.json")


class Empty(BaseModel):
    pass


def fetch_json(url: str) -> Any:
    with urllib.request.urlopen(url, timeout=5) as response:  # noqa: S310
        return json.loads(response.read())


def ids(cases: list[dict[str, Any]]) -> list[str]:
    return [case["name"] for case in cases]


def tool_from(spec: dict[str, Any]) -> alex_plugin.Tool:
    return define_tool(
        name=spec["name"],
        description=spec["description"],
        tier=spec["tier"],
        default_access=spec.get("default_access"),
        title=spec.get("title"),
        examples=[ToolExample(**example) for example in spec.get("examples", [])],
        timeout_seconds=spec.get("timeout_seconds"),
        idempotent=spec.get("idempotent", False),
        input=Empty,
        output=Empty,
        handler=lambda _args, _ctx: Empty(),
    )


def setting_from(spec: dict[str, Any]) -> ConfigDeclaration:
    return ConfigDeclaration(**{**spec, **({"enum": tuple(spec["enum"])} if "enum" in spec else {})})


class TestTiers:
    @pytest.mark.parametrize("case", TIERS["tiers"], ids=[c["tier"] for c in TIERS["tiers"]])
    def test_annotations_and_default_access(self, case: dict[str, Any]) -> None:
        assert alex_plugin.annotations_for_tier(case["tier"]) == case["annotations"]
        assert alex_plugin.default_access_for_tier(case["tier"]) == case["default_access"]

        tool = tool_from({"name": "t_get", "description": "A tool.", "tier": case["tier"]})
        assert tool.annotations == case["annotations"]
        assert tool.default_access == case["default_access"]

    def test_the_tier_list(self) -> None:
        assert list(alex_plugin.TIERS) == [case["tier"] for case in TIERS["tiers"]]

    @pytest.mark.parametrize("tier", TIERS["refused"])
    def test_refused(self, tier: str) -> None:
        with pytest.raises(TypeError):
            alex_plugin.annotations_for_tier(tier)
        with pytest.raises(PluginDefinitionError):
            tool_from({"name": "t_get", "description": "A tool.", "tier": tier})


class TestManifest:
    def test_constants(self) -> None:
        constants = MANIFEST["constants"]
        assert alex_plugin.MANIFEST_URI == constants["uri"]
        assert alex_plugin.MANIFEST_MIME_TYPE == constants["mime_type"]
        assert alex_plugin.MANIFEST_FILE == constants["file"]
        assert alex_plugin.MANIFEST_SDK == constants["sdk"]
        assert alex_plugin.MANIFEST_SCHEMA_SHA256 == constants["schema_sha256"]
        shipped = alex_plugin.manifest_schema_text().encode()
        assert hashlib.sha256(shipped).hexdigest() == constants["schema_sha256"]

    @pytest.mark.parametrize("case", MANIFEST["definitions"], ids=ids(MANIFEST["definitions"]))
    def test_generated_manifest(self, case: dict[str, Any]) -> None:
        options = case["plugin"]
        plugin = define_plugin(
            name=options["name"],
            version=options["version"],
            tools=[tool_from(spec) for spec in case["tools"]],
            secrets=[alex_plugin.SecretDeclaration(**secret) for secret in options.get("secrets", [])],
            config=[setting_from(setting) for setting in options.get("config", [])],
            egress=options.get("egress", []),
            audit_arguments=options.get("audit_arguments", "hash"),
        )

        assert plugin.manifest() == case["manifest"]
        assert yaml.safe_load(plugin.manifest_yaml()) == case["manifest"]
        assert list(plugin.manifest()) == list(case["manifest"])
        jsonschema.validate(plugin.manifest(), json.loads(alex_plugin.manifest_schema_text()))

    @pytest.mark.parametrize("case", MANIFEST["problems"], ids=ids(MANIFEST["problems"]))
    def test_problems(self, case: dict[str, Any]) -> None:
        assert sorted(problem.field for problem in manifest_problems(case["manifest"])) == case["fields"]


class TestCaller:
    def test_constants(self) -> None:
        assert alex_plugin.CALLER_META_KEY == CALLER["meta_key"]
        assert alex_plugin.JWKS_PATH == CALLER["jwks_path"]
        assert alex_plugin.ENV_ISSUER == CALLER["env"]["issuer"]
        assert alex_plugin.ENV_AUDIENCE == CALLER["env"]["audience"]
        assert alex_plugin.ENV_JWKS_URL == CALLER["env"]["jwks_url"]

    @pytest.mark.anyio
    @pytest.mark.parametrize("case", CALLER["cases"], ids=ids(CALLER["cases"]))
    async def test_case(self, case: dict[str, Any], tokens: Tokens) -> None:
        verify = create_caller_verifier(CallerVerification(issuer=tokens.install.issuer, audience=CALLER["audience"]))
        token = tokens.build(case["token"])

        if "rejected" in case["expect"]:
            with pytest.raises(CallerTokenError) as rejected:
                await verify(token)
            assert rejected.value.reason == case["expect"]["rejected"]
            if isinstance(token, str) and token:
                assert token not in str(rejected.value)
            return

        caller = await verify(token)
        assert {
            "sub": caller.sub,
            "email": caller.email,
            "groups": list(caller.groups),
            "call_id": caller.call_id,
            "approval_id": caller.approval_id,
            "audience": caller.audience,
            "verified": caller.verified,
        } == case["expect"]["caller"]
        assert caller.issuer == tokens.install.issuer


class NoteIn(BaseModel):
    note: str


class NoteGetOut(BaseModel):
    note: str
    read_by: str
    call_id: str


class NoteSetOut(BaseModel):
    saved: bool
    note: str


def served_plugin(tokens: Tokens, logs: Logs, handled: list[str]) -> alex_plugin.Plugin:
    def note_get(args: NoteIn, ctx: ToolContext) -> NoteGetOut:
        handled.append("note_get")
        return NoteGetOut(note=args.note, read_by=ctx.caller.sub, call_id=ctx.call_id)

    async def note_set(args: NoteIn, _ctx: ToolContext) -> dict[str, Any]:
        handled.append("note_set")
        if args.note == "boom":
            raise RuntimeError("storage is down")
        if args.note == "missing":
            raise ToolRefusal("not_found", "no note named missing")
        return {"saved": "yes"} if args.note == "broken" else {"saved": True, "note": args.note}

    handlers = {"note_get": (note_get, NoteGetOut), "note_set": (note_set, NoteSetOut)}
    return define_plugin(
        name=SERVED["plugin"]["name"],
        version=SERVED["plugin"]["version"],
        tools=[
            define_tool(
                name=spec["name"],
                description=spec["description"],
                tier=spec["tier"],
                input=NoteIn,
                output=handlers[spec["name"]][1],
                handler=handlers[spec["name"]][0],
            )
            for spec in SERVED["tools"]
        ],
        caller=CallerVerification(issuer=tokens.install.issuer, audience=CALLER["audience"]),
        env={},
        log_sink=logs.sink,
    )


@pytest.mark.anyio
class TestServed:
    async def test_listing_and_manifest(self, tokens: Tokens, logs: Logs) -> None:
        expect = SERVED["expect"]
        async with served_plugin(tokens, logs, []).serving(port=0, host="127.0.0.1") as running:
            assert running.url.endswith(expect["mcp_path"])
            health_url = running.url.removesuffix(expect["mcp_path"]) + expect["health"]["path"]
            assert await asyncio.to_thread(fetch_json, health_url) == expect["health"]["body"]

            async with Client(running.url) as client:
                listed = (await client.list_tools()).tools
                assert [
                    {
                        "name": tool.name,
                        "description": tool.description,
                        "annotations": tool.annotations.model_dump(by_alias=True, exclude_none=True),
                        "input_required": sorted(tool.input_schema["required"]),
                        "output_required": sorted(tool.output_schema["required"]),
                    }
                    for tool in listed
                ] == expect["tools"]
                for tool in listed:
                    assert tool.input_schema["type"] == "object"
                    assert tool.output_schema["type"] == "object"

                resources = (await client.list_resources()).resources
                assert [str(resource.uri) for resource in resources] == [expect["manifest_resource"]["uri"]]
                assert resources[0].mime_type == expect["manifest_resource"]["mime_type"]

                contents = (await client.read_resource(expect["manifest_resource"]["uri"])).contents
                assert len(contents) == 1
                assert contents[0].mime_type == expect["manifest_resource"]["mime_type"]
                manifest = yaml.safe_load(contents[0].text)
                assert manifest == expect["manifest"]
                jsonschema.validate(manifest, json.loads(alex_plugin.manifest_schema_text()))
                assert sorted(tool["name"] for tool in manifest["tools"]) == sorted(tool.name for tool in listed)

    async def test_calls_and_logs(self, tokens: Tokens, logs: Logs) -> None:
        handled: list[str] = []
        sent: list[str] = []
        async with served_plugin(tokens, logs, handled).serving(port=0, host="127.0.0.1") as running:
            async with Client(running.url) as client:
                for call in SERVED["calls"]:
                    handled.clear()
                    token = tokens.build(call["token"])
                    if isinstance(token, str):
                        sent.append(token)
                    result = await client.call_tool(
                        call["tool"], call["arguments"], meta=None if token is None else {CALLER_META_KEY: token}
                    )

                    expect = call["expect"]
                    text = "\n".join(block.text for block in result.content if block.type == "text")
                    assert result.is_error == expect["is_error"], call["name"]
                    if "structured_content" in expect:
                        assert result.structured_content == expect["structured_content"], call["name"]
                    if expect["is_error"]:
                        assert result.structured_content is None, call["name"]
                    if expect.get("text_is_json_of_structured_content"):
                        assert json.loads(text) == expect["structured_content"], call["name"]
                    if "text_contains" in expect:
                        assert expect["text_contains"] in text, call["name"]
                    if "text_excludes" in expect:
                        assert expect["text_excludes"] not in text, call["name"]
                    refusal = (result.meta or {}).get(REFUSAL_META_KEY)
                    assert (refusal or {}).get("reason") == expect.get("refusal_reason"), call["name"]
                    if "handler_called" in expect:
                        assert (call["tool"] in handled) == expect["handler_called"], call["name"]

        records = logs.records()
        assert records
        for record in records:
            for field in SERVED["logs"]["required_fields"]:
                assert field in record
        started = [record for record in records if record["msg"] == "tool call started"]
        assert len(started) == sum(1 for call in SERVED["calls"] if call["expect"].get("handler_called", True))
        for record in started:
            for field in SERVED["logs"]["call_fields"]:
                assert record[field]
        for token in sent:
            assert all(token not in line for line in logs.lines)
