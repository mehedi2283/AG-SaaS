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

    async def companies(self, limit: int = 100) -> list[dict[str, str]]:
        """Companies as {id, name}. shortcut: first `limit` only, add paging or search once accounts are bigger."""
        data = await request(
            self._http,
            "hubspot",
            "GET",
            f"{BASE}/crm/v3/objects/companies",
            headers=self._headers,
            params={"limit": limit, "properties": "name"},
        )
        rows = [r for r in (data or {}).get("results") or [] if isinstance(r, dict)]
        named = [{"id": str(r["id"]), "name": str((r.get("properties") or {}).get("name") or "")} for r in rows]
        return sorted((c for c in named if c["name"]), key=lambda c: c["name"].lower())

    async def contact_lists(self, limit: int = 100) -> list[dict[str, str]]:
        """Contact lists and segments as {id, name}."""
        data = await request(
            self._http,
            "hubspot",
            "POST",
            f"{BASE}/crm/v3/lists/search",
            headers=self._headers,
            json={"count": limit, "offset": 0},
        )
        rows = [r for r in (data or {}).get("lists") or [] if isinstance(r, dict)]
        lists = [
            {"id": str(r["listId"]), "name": str(r.get("name") or "")} for r in rows if r.get("objectTypeId") == "0-1"
        ]
        return sorted((x for x in lists if x["name"]), key=lambda x: x["name"].lower())
