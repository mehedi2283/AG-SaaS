"""HubSpot API client (per-workspace private app token). Reads CRM data; writes nothing yet."""

from __future__ import annotations

from urllib.parse import quote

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
        return await self._lists("0-1", limit)

    async def company_lists(self, limit: int = 100) -> list[dict[str, str]]:
        """Company lists as {id, name}: how this account marks suppliers and buyers."""
        return await self._lists("0-2", limit)

    async def list_member_ids(self, list_id: str, limit: int = 250) -> set[str]:
        """Record ids in a list. shortcut: first `limit` members only; page via `paging.next.after` if lists grow."""
        data = await request(
            self._http,
            "hubspot",
            "GET",
            f"{BASE}/crm/v3/lists/{quote(list_id, safe='')}/memberships",
            headers=self._headers,
            params={"limit": limit},
        )
        rows = (data or {}).get("results") or []
        return {str(r.get("recordId") if isinstance(r, dict) else r) for r in rows}

    async def list_contacts(self, list_id: str) -> list[dict[str, str]]:
        """The people in a contact list with their CRM details (for importing them as a campaign's buyers)."""
        ids = sorted(await self.list_member_ids(list_id))
        props = ["email", "firstname", "lastname", "jobtitle", "company", "city", "country", "website", "phone"]
        people: list[dict[str, str]] = []
        for start in range(0, len(ids), 100):  # HubSpot's batch limit
            data = await request(
                self._http,
                "hubspot",
                "POST",
                f"{BASE}/crm/v3/objects/contacts/batch/read",
                headers=self._headers,
                json={"properties": props, "inputs": [{"id": i} for i in ids[start : start + 100]]},
            )
            for row in (data or {}).get("results") or []:
                p = (row.get("properties") or {}) if isinstance(row, dict) else {}
                people.append({k: str(p.get(k) or "") for k in props})
        return people

    async def associated_companies(self, company_ids: list[str]) -> dict[str, set[str]]:
        """Company -> the companies it is associated with (how this account links a buyer to its supplier)."""
        if not company_ids:
            return {}
        data = await request(
            self._http,
            "hubspot",
            "POST",
            f"{BASE}/crm/v4/associations/companies/companies/batch/read",
            headers=self._headers,
            json={"inputs": [{"id": cid} for cid in company_ids[:1000]]},
        )
        links: dict[str, set[str]] = {}
        for row in (data or {}).get("results") or []:
            if isinstance(row, dict):
                to = {str(t.get("toObjectId")) for t in row.get("to") or [] if isinstance(t, dict)}
                links[str((row.get("from") or {}).get("id"))] = to
        return links

    async def _lists(self, object_type_id: str, limit: int) -> list[dict[str, str]]:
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
            {"id": str(r["listId"]), "name": str(r.get("name") or "")}
            for r in rows
            if r.get("objectTypeId") == object_type_id
        ]
        return sorted((x for x in lists if x["name"]), key=lambda x: x["name"].lower())

    # The company fields an email can use. shortcut: a fixed list of HubSpot's standard fields; custom properties are
    # skipped until someone needs them.
    COMPANY_FIELDS = (
        "name",
        "domain",
        "website",
        "industry",
        "description",
        "about_us",
        "city",
        "state",
        "country",
        "numberofemployees",
        "annualrevenue",
        "type",
        "founded_year",
        "phone",
    )

    async def company(self, company_id: str) -> dict[str, str]:
        """One company's filled-in fields (empty ones left out)."""
        data = await request(
            self._http,
            "hubspot",
            "GET",
            f"{BASE}/crm/v3/objects/companies/{quote(company_id, safe='')}",
            headers=self._headers,
            params={"properties": ",".join(self.COMPANY_FIELDS)},
        )
        props = (data or {}).get("properties") or {}
        return {k: str(v).strip() for k, v in props.items() if k in self.COMPANY_FIELDS and v not in (None, "")}

    # ---- writes (Find buyers -> Add to HubSpot). Needs crm.objects.companies.write and crm.lists.write scopes.

    async def companies_by_domain(self, domains: list[str]) -> dict[str, str]:
        """Existing companies for these domains, domain -> id, so adding buyers doesn't create duplicates."""
        if not domains:
            return {}
        body = {
            "filterGroups": [{"filters": [{"propertyName": "domain", "operator": "IN", "values": domains[:100]}]}],
            "properties": ["domain"],
            "limit": 100,
        }
        data = await request(
            self._http, "hubspot", "POST", f"{BASE}/crm/v3/objects/companies/search", headers=self._headers, json=body
        )
        rows = (data or {}).get("results") or []
        return {
            str((r.get("properties") or {}).get("domain") or "").lower(): str(r["id"])
            for r in rows
            if isinstance(r, dict) and (r.get("properties") or {}).get("domain")
        }

    async def create_companies(self, companies: list[dict[str, str]]) -> list[str]:
        """Creates companies (up to 100) from property dicts and returns their ids in the same order."""
        if not companies:
            return []
        body = {"inputs": [{"properties": c} for c in companies[:100]]}
        data = await request(
            self._http,
            "hubspot",
            "POST",
            f"{BASE}/crm/v3/objects/companies/batch/create",
            headers=self._headers,
            json=body,
        )
        rows = (data or {}).get("results") or []
        by_name = {str((r.get("properties") or {}).get("name") or ""): str(r["id"]) for r in rows}
        # The batch answer isn't guaranteed to keep the input order, so match on name.
        return [by_name.get(c["name"], "") for c in companies[:100]]

    async def create_company_list(self, name: str) -> str:
        """A new static (manual) company list; returns its id."""
        body = {"name": name, "objectTypeId": "0-2", "processingType": "MANUAL"}
        data = await request(self._http, "hubspot", "POST", f"{BASE}/crm/v3/lists", headers=self._headers, json=body)
        return str(((data or {}).get("list") or {}).get("listId") or "")

    async def add_to_list(self, list_id: str, record_ids: list[str]) -> None:
        await request(
            self._http,
            "hubspot",
            "PUT",
            f"{BASE}/crm/v3/lists/{quote(list_id, safe='')}/memberships/add",
            headers=self._headers,
            json=[r for r in record_ids if r],
        )
