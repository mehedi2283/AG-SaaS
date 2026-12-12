from __future__ import annotations

from datetime import datetime
from typing import Any
from uuid import UUID

from pydantic import BaseModel, ConfigDict, Field

from app.domain.briefs.schemas import Choice

MAX_FILES = 3  # catalogues per search
MAX_FILE_BYTES = 10 * 1024 * 1024


class SearchIn(BaseModel):
    model_config = ConfigDict(extra="forbid")
    supplier: Choice  # a HubSpot company (from the supplier lists)
    region: str = Field(min_length=1, max_length=200)  # e.g. "Illinois and nearby Midwest"
    instructions: str = Field(default="", max_length=5000)
    max_results: int = Field(default=30, ge=5, le=50)
    model: str | None = Field(default=None, max_length=60)  # None = the workspace's writing model


class SearchFileOut(BaseModel):
    id: UUID
    name: str
    content_type: str
    size_bytes: int


class SearchSummary(BaseModel):
    id: UUID
    supplier: dict[str, Any]
    region: str
    status: str
    buyers: int
    error_code: str | None
    created_at: datetime


class SearchOut(SearchSummary):
    instructions: str
    max_results: int
    model: str
    summary: str | None
    results: list[dict[str, Any]]
    files: list[SearchFileOut]
    hubspot_list_id: str | None


class FindOptions(BaseModel):
    hubspot_connected: bool
    suppliers: list[Choice]
    models: list[str]
    default_model: str


class AddToHubSpotIn(BaseModel):
    model_config = ConfigDict(extra="forbid")
    indexes: list[int] = Field(min_length=1, max_length=50)  # positions in results
    list_name: str = Field(min_length=1, max_length=200)


class AddToHubSpotOut(BaseModel):
    list_id: str
    created: int
    existing: int
