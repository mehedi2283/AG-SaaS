"""Connectivity-only deployment. No workspace tools, tokens or database connections."""

import os

from mcp.server.fastmcp import FastMCP
from mcp.server.transport_security import TransportSecuritySettings
from starlette.applications import Starlette
from starlette.requests import Request
from starlette.responses import JSONResponse


def create_app() -> Starlette:
    host = os.environ["GAZI_DOMAIN"]
    server = FastMCP(
        "GaziAI",
        stateless_http=True,
        json_response=True,
        instructions="Workspace access is disabled pending authorization setup. No tools are available.",
        transport_security=TransportSecuritySettings(
            enable_dns_rebinding_protection=True, allowed_hosts=[host], allowed_origins=[f"https://{host}"]
        ),
    )

    async def health(_: Request) -> JSONResponse:
        return JSONResponse({"workspace_access": "disabled"})

    app = server.streamable_http_app()
    app.add_route("/healthz", health, methods=["GET"])
    return app
