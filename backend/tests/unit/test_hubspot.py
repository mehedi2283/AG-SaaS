from __future__ import annotations

import httpx
import pytest

from app.providers.http import ProviderError
from app.providers.hubspot import HubSpotClient

pytestmark = pytest.mark.anyio


@pytest.fixture
def anyio_backend() -> str:
    return "asyncio"


def _client(status: int, seen: list[httpx.Request]) -> httpx.AsyncClient:
    def handler(request: httpx.Request) -> httpx.Response:
        seen.append(request)
        return httpx.Response(status, json={"portalId": 123} if status == 200 else {"message": "bad token"})

    return httpx.AsyncClient(transport=httpx.MockTransport(handler))


async def test_check_key_calls_account_info_with_the_token() -> None:
    seen: list[httpx.Request] = []
    async with _client(200, seen) as http:
        await HubSpotClient(http, "pat-na1-secret").check_key()
    assert str(seen[0].url) == "https://api.hubapi.com/account-info/v3/details"
    assert seen[0].headers["authorization"] == "Bearer pat-na1-secret"


async def test_a_rejected_token_is_a_permanent_error() -> None:
    async with _client(401, []) as http:
        with pytest.raises(ProviderError) as info:
            await HubSpotClient(http, "pat-na1-wrong").check_key()
    assert info.value.retryable is False
