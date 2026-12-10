import pytest
from alex_plugin.testing import start_test_plugin

from plugin import plugin

pytestmark = pytest.mark.anyio


class TestStatusGet:
    async def test_returns_the_status_of_the_service_and_names_the_caller(self) -> None:
        async with start_test_plugin(plugin) as kit:
            result = await kit.call("status_get", {"service": "billing"}, sub="dev@example.com")

        assert result.is_error is False
        assert result.structured == {"service": "billing", "healthy": True, "checked_by": "dev@example.com"}

    async def test_refuses_an_empty_service_name(self) -> None:
        async with start_test_plugin(plugin) as kit:
            result = await kit.call("status_get", {"service": ""})

        assert result.is_error is True

    async def test_is_ready_with_nothing_to_configure(self) -> None:
        async with start_test_plugin(plugin) as kit:
            answer = await kit.readiness()

        assert (answer.status, answer.ready, answer.reasons) == (200, True, [])
