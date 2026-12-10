from __future__ import annotations

import importlib.util
import json
import sys
import tomllib
from pathlib import Path
from types import ModuleType

import pytest

from alex_plugin.testing import start_test_plugin

TEMPLATE = Path(__file__).resolve().parents[1] / "template"
SDK_PROJECT = Path(__file__).resolve().parents[1] / "pyproject.toml"
TS_KINDS = Path(__file__).resolve().parents[2] / "plugin-ts" / "template" / "kinds"
KINDS = sorted(path.name for path in (TEMPLATE / "kinds").iterdir() if path.is_dir())


def _load(kind: str) -> ModuleType:
    spec = importlib.util.spec_from_file_location(f"plugin_template_{kind}", TEMPLATE / "kinds" / kind / "plugin.py")
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = module
    spec.loader.exec_module(module)
    return module


class TestTemplate:
    def test_offers_the_kinds_of_the_typescript_template(self) -> None:
        assert KINDS == sorted(path.name for path in TS_KINDS.iterdir() if path.is_dir())
        assert KINDS == ["change", "http", "read", "verdict"]

    @pytest.mark.parametrize("kind", KINDS)
    def test_the_committed_plugin_yaml_is_the_one_the_code_generates(self, kind: str) -> None:
        template = _load(kind)
        committed = (TEMPLATE / "kinds" / kind / "plugin.yaml").read_text(encoding="utf-8")
        assert committed == template.plugin.manifest_yaml()

    @pytest.mark.parametrize("kind", KINDS)
    def test_every_kind_has_a_fixture_and_a_test_for_each_tool(self, kind: str) -> None:
        template = _load(kind)
        tools = {tool["name"] for tool in template.plugin.manifest()["tools"]}
        fixtures = {path.name.split(".")[0] for path in (TEMPLATE / "kinds" / kind / "fixtures").glob("*.json")}

        assert fixtures == tools
        assert (TEMPLATE / "kinds" / kind / "tests" / "test_plugin.py").is_file()

    def test_the_sdk_comes_from_the_release_tag_of_this_version(self) -> None:
        version = tomllib.loads(SDK_PROJECT.read_text(encoding="utf-8"))["project"]["version"]
        project = tomllib.loads((TEMPLATE / "pyproject.toml").read_text(encoding="utf-8"))
        major, minor, _ = version.split(".")

        assert project["tool"]["uv"]["sources"]["alex-plugin"] == {
            "git": "https://github.com/f200ai/alex-plugins",
            "subdirectory": "sdk/plugin-py",
            "tag": f"alex-plugin-py-v{version}",
        }
        assert f"alex-plugin>={major}.{minor},<{major}.{int(minor) + 1}" in project["project"]["dependencies"]
        assert project["project"]["requires-python"] == ">=3.12"


@pytest.mark.anyio
class TestTemplateFixtures:
    @pytest.mark.parametrize("kind", KINDS)
    async def test_every_committed_fixture_answers_as_it_expects_in_fixture_mode(self, kind: str) -> None:
        template = _load(kind)
        async with start_test_plugin(template.plugin, fixtures=True) as kit:
            for path in sorted((TEMPLATE / "kinds" / kind / "fixtures").glob("*.json")):
                case = json.loads(path.read_text(encoding="utf-8"))
                approval = (case.get("caller") or {}).get("approval_id") or False
                result = await kit.call(path.name.split(".")[0], case["arguments"], approval=approval)
                expect = case["expect"]

                assert result.is_error is expect.get("is_error", False), path.name
                assert result.refusal == expect.get("refusal", result.refusal), path.name
                want = expect.get("structured_content") or {}
                assert {key: (result.structured or {}).get(key) for key in want} == want, path.name
            assert kit.requests == []
