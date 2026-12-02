"""HubSpot API client (per-workspace private app token). Reads CRM data; writes nothing yet."""

from __future__ import annotations

import httpx

from app.providers.http import request

BASE = "https://api.hubapi.com"


class HubSpotClient:
    def __init__(self, http: httpx.AsyncClient, api_key: str) -> None:
        self._http = http
        self._headers = {"Authorization": f"Bearer {api_key}", "Content-Type": "application/json"}

    async def check_key(self) -> None:
        await request(self._http, "hubspot", "GET", f"{BASE}/account-info/v3/details", headers=self._headers)
