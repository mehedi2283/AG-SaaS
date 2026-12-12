"""Structured LLM outputs (rule 5). The model is asked for exactly this JSON (strict json_schema) and the reply is
validated here with extra="forbid". Length and range limits are checked by Pydantic after the call, so the schema
sent to OpenAI stays within what strict mode supports."""

from __future__ import annotations

from typing import Any, Literal

from pydantic import BaseModel, ConfigDict, Field

Intent = Literal[
    "interested", "not_interested", "question", "referral", "out_of_office", "unsubscribe", "bounce", "other"
]


class _Out(BaseModel):
    model_config = ConfigDict(extra="forbid")


class EmailStep(_Out):
    subject: str = Field(min_length=1, max_length=150)
    body: str = Field(min_length=1, max_length=4000)


class LinkedInStep(_Out):
    body: str = Field(min_length=1, max_length=1900)


class ReplyClassification(_Out):
    intent: Intent
    confidence: float = Field(ge=0, le=1)
    rationale: str = Field(max_length=500)


class ReplyDraft(_Out):
    body: str = Field(min_length=1, max_length=4000)


class LeadScore(_Out):
    buyer_score: int = Field(ge=1, le=10)
    confidence: int = Field(ge=1, le=100)
    is_decision_maker: bool
    reason: str = Field(max_length=500)


class Finding(_Out):
    fact: str = Field(min_length=1, max_length=400)
    source: str = Field(min_length=1, max_length=400)  # a web address, "HubSpot", or an attached file's name


class BriefExample(_Out):
    """The client page's example email plus what it was based on (shown to the client, never sent)."""

    subject: str = Field(min_length=1, max_length=150)
    body: str = Field(min_length=1, max_length=4000)
    findings: list[Finding]  # no length limit in the schema (strict mode); trimmed in code


class BuyerProspect(_Out):
    """One buyer found by research. Empty string when a field isn't known; never guessed."""

    company: str
    city: str
    region: str  # state or province
    country: str
    website: str
    why: str  # why it fits, with the evidence (import records, product lines, news)
    offer_first: str  # which of the supplier's products to lead with
    priority: Literal["high", "medium", "low"]
    contact: str  # the public contact route as published: name and role, business email or phone
    sources: list[str]  # web addresses the facts came from


class BuyerResearch(_Out):
    summary: str
    buyers: list[BuyerProspect]  # no length limit in the schema (strict mode); capped in code


class WeeklySummary(_Out):
    summary: str = Field(min_length=1, max_length=3000)


_DROP = {"minLength", "maxLength", "minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum", "title", "default"}


def strict_schema(model: type[BaseModel]) -> dict[str, Any]:
    """The model's JSON schema in OpenAI strict form: every property required, no extras, no unsupported keywords."""

    def clean(node: Any) -> Any:
        if isinstance(node, dict):
            out = {k: clean(v) for k, v in node.items() if k not in _DROP}
            if out.get("type") == "object" and "properties" in out:
                out["required"] = list(out["properties"])
                out["additionalProperties"] = False
            return out
        if isinstance(node, list):
            return [clean(v) for v in node]
        return node

    cleaned: dict[str, Any] = clean(model.model_json_schema())
    return cleaned
