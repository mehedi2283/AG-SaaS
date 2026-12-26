from __future__ import annotations

from datetime import datetime
from typing import Annotated, Any, Literal
from uuid import UUID

from pydantic import BaseModel, ConfigDict, Field

_EMAIL = r"^[^@\s]+@[^@\s]+\.[^@\s]+$"
MAX_FILES = 5  # per answer
MAX_FILE_BYTES = 25 * 1024 * 1024
MAX_AI_BYTES = 30 * 1024 * 1024  # all files sent to the model in one request (OpenAI caps a request near 32 MB)


class BriefLinkIn(BaseModel):
    model_config = ConfigDict(extra="forbid")
    name: str = Field(min_length=1, max_length=200)


class BriefLinkOut(BaseModel):
    id: UUID
    name: str
    token_prefix: str
    revoked_at: datetime | None
    created_at: datetime
    submissions: int


class BriefLinkCreated(BriefLinkOut):
    """Returned once. Gazi stores only a hash of the token."""

    url_path: str


class Choice(BaseModel):
    id: str
    name: str


class BuyerChoice(Choice):
    supplier_ids: list[str] = []  # the suppliers this buyer is associated with in HubSpot (labels on the page)


class BriefOptions(BaseModel):
    workspace: str
    hubspot_connected: bool
    companies: list[Choice]
    suppliers: list[Choice]  # companies in a HubSpot company list named "...supplier..." (else all companies)
    buyers: list[BuyerChoice]  # companies in a HubSpot company list named "...buyer..." (else all companies)
    lead_lists: list[Choice]
    instantly_accounts: list[str]  # active sending mailboxes; empty when Instantly isn't connected
    gmail_accounts: list[str]  # none until Gmail sign-in exists
    models: list[str]  # models the example may be written with
    default_model: str  # the workspace's writing model


class BuyerLookup(BaseModel):
    buyers: list[Annotated[str, Field(pattern=r"^[0-9]{1,40}$")]] = Field(min_length=1, max_length=250)


class BriefIn(BaseModel):
    model_config = ConfigDict(extra="forbid")
    sender: Literal["instantly", "personal"]
    sender_emails: list[Annotated[str, Field(pattern=_EMAIL, max_length=320)]] = Field(min_length=1, max_length=20)
    cc: str | None = Field(default=None, pattern=_EMAIL, max_length=320)
    supplier: Choice
    buyers: list[Choice] = Field(min_length=1, max_length=250)  # the campaign applies the same setup to each
    example_for: Choice | None = None  # the buyer the example was written for (one of buyers)
    lead_list: Choice | None = None
    recipient_keys: list[Annotated[str, Field(pattern=r"^[a-f0-9]{64}$")]] = Field(
        default_factory=list, max_length=5000
    )
    prompt: str = Field(min_length=1, max_length=5000)
    example: str = Field(min_length=1, max_length=10000)  # the final email: chosen from the versions, maybe edited
    versions: list[Annotated[str, Field(max_length=10000)]] = Field(default_factory=list, max_length=30)  # AI drafts
    banner_position: Literal["top", "middle", "bottom"] = "middle"  # top / after the first paragraph / above signature
    signature_file_id: UUID | None = None
    signature: str | None = Field(default=None, max_length=2000)  # stored encrypted, never in the payload (rule 2)
    file_ids: list[UUID] = Field(default_factory=list, max_length=MAX_FILES)
    model: str | None = Field(default=None, max_length=60)  # the model the example was written with
    revisions: list[Annotated[str, Field(max_length=2000)]] = Field(default_factory=list, max_length=30)


class InstantlyAccountIn(BaseModel):
    model_config = ConfigDict(extra="forbid")
    email: str = Field(pattern=_EMAIL, max_length=320)


class InstantlyAccountOut(BaseModel):
    email: str
    active: bool


class ExampleIn(BaseModel):
    model_config = ConfigDict(extra="forbid")
    supplier_id: str = Field(min_length=1, max_length=40)
    buyer_id: str = Field(min_length=1, max_length=40)
    prompt: str = Field(min_length=1, max_length=5000)
    research: bool = False  # let the model search the web as well as use HubSpot
    model: str | None = Field(default=None, max_length=60)  # one of BriefOptions.models; None = workspace default
    file_ids: list[UUID] = Field(default_factory=list, max_length=MAX_FILES)
    previous: str | None = Field(default=None, max_length=10000)  # the example to revise...
    changes: str | None = Field(default=None, max_length=2000)  # ...with these requested changes


class FindingOut(BaseModel):
    fact: str
    source: str


class ExampleOut(BaseModel):
    subject: str
    body: str
    findings: list[FindingOut]  # what the example is based on: web research, HubSpot, attachments
    prompt_version: int


class BriefFileOut(BaseModel):
    id: UUID
    name: str
    content_type: str
    size_bytes: int
    purpose: Literal["reference", "banner", "signature"] = "reference"
    url: str | None = None  # banners only: the public image address used in the email


class BriefSubmissionOut(BaseModel):
    id: UUID
    link_id: UUID
    payload: dict[str, Any]
    files: list[BriefFileOut]
    created_at: datetime


class SignatureToSender(BaseModel):
    model_config = ConfigDict(extra="forbid")
    sender_id: UUID
