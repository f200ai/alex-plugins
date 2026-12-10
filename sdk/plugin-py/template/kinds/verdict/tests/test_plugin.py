import pytest
from alex_plugin import VerdictItem
from alex_plugin.testing import start_test_plugin

from plugin import SecretItem, plugin, rotation_verdict


class TestRotationVerdict:
    def test_is_ok_only_when_every_secret_passed(self) -> None:
        assert rotation_verdict([SecretItem(name="a", rotated_days_ago=1)], 90).ok is True

    def test_counts_an_unknown_age_as_not_ok_and_names_it(self) -> None:
        answer = rotation_verdict([SecretItem(name="a", rotated_days_ago=1), SecretItem(name="b")], 90)

        assert answer.ok is False
        assert answer.unknown == [VerdictItem(id="b", reason="the last rotation is not known")]


@pytest.mark.anyio
class TestSecretRotationCheck:
    async def test_returns_the_verdict_with_every_partition_sorted(self) -> None:
        secrets = [
            {"name": "z-key", "rotated_days_ago": 1},
            {"name": "a-key", "rotated_days_ago": 1},
            {"name": "old", "rotated_days_ago": 91},
        ]
        async with start_test_plugin(plugin) as kit:
            result = await kit.call("secret_rotation_check", {"secrets": secrets})

        assert result.structured is not None
        assert result.structured["ok"] is False
        assert result.structured["counts"] == {"passed": 2, "failed": 1, "unknown": 0, "total": 3}
        assert result.structured["passed"] == ["a-key", "z-key"]
        assert result.structured["failed"] == [{"id": "old", "reason": "rotated 91 days ago, over 90"}]

    async def test_refuses_an_empty_list(self) -> None:
        async with start_test_plugin(plugin) as kit:
            result = await kit.call("secret_rotation_check", {"secrets": []})

        assert result.is_error is True
