import pytest
from starlette.testclient import TestClient

from app.dot_locked import create_app


def test_transport_only(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("GAZI_DOMAIN", "app.example.org")
    with TestClient(create_app(), base_url="https://app.example.org") as client:
        assert client.get("/healthz").json() == {"workspace_access": "disabled"}
        for method, params in [
            ("tools/list", {}),
            ("tools/call", {"name": "list_activity", "arguments": {}}),
        ]:
            response = client.post(
                "/mcp",
                headers={"Accept": "application/json, text/event-stream"},
                json={"jsonrpc": "2.0", "id": 1, "method": method, "params": params},
            ).json()
            if method == "tools/list":
                assert response["result"]["tools"] == []
            else:
                assert "error" in response or response["result"]["isError"]


def test_only_dashboard_origin(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("GAZI_DOMAIN", "app.example.org")
    with TestClient(create_app(), base_url="https://app.example.org") as client:
        for origin, status in [("https://app.example.org", 200), ("https://other.example.org", 403)]:
            result = client.post(
                "/mcp",
                headers={"Origin": origin, "Accept": "application/json, text/event-stream"},
                json={"jsonrpc": "2.0", "id": 1, "method": "tools/list", "params": {}},
            )
            assert result.status_code == status
