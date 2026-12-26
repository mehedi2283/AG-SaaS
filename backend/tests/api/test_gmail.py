import base64
import json
from email import message_from_bytes
from email.policy import default
from pathlib import Path
from typing import Any
from unittest.mock import AsyncMock

import httpx
import psycopg
import pytest
from pydantic import SecretStr

from app.api.v1.gmail import SCOPES
from app.workers.gmail import gmail_tick
from tests.api.conftest import Harness
from tests.api.test_briefs import _brief, _hubspot, _workspace, bapi  # noqa: F401
from tests.rls.conftest import Seed


@pytest.mark.anyio
async def test_gmail_sequence(
    bapi: Harness, seed: Seed, superuser: psycopg.Connection, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    state = bapi.app.state  # type: ignore[attr-defined]
    state.settings.gmail_client_id = "example"
    state.settings.gmail_client_secret = SecretStr("fake")
    state.settings.imports_dir = str(tmp_path)
    headers = await _workspace(bapi, seed, hubspot=True)
    state.redis = AsyncMock()
    state.redis.getdel.side_effect = [b"verifier", None]
    sent: list[Any] = []

    def handler(r: httpx.Request) -> httpx.Response:
        if r.url.host == "oauth2.googleapis.com":
            return httpx.Response(
                200, json={"access_token": "short", "refresh_token": "long", "scope": " ".join(SCOPES)}
            )
        if r.url.path.endswith("/profile"):
            return httpx.Response(200, json={"emailAddress": "owner@example.com"})
        if r.url.path.endswith("/messages/send"):
            sent.append(json.loads(r.content))
            return httpx.Response(200, json={"threadId": "thread"})
        if r.url.path.endswith("/threads/thread"):
            messages: list[Any] = [{"labelIds": ["SENT"]}]
            if len(sent) == 2:
                messages.append({"payload": {"headers": [{"name": "From", "value": "buyer@example.org"}]}})
            return httpx.Response(200, json={"messages": messages})
        return _hubspot(r)

    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as http:
        state.http = http
        client = bapi.client
        start = await client.post("/v1/gmail/connect", headers=headers)
        body = {"state": start.json()["state"], "code": "fake"}
        complete = await client.post("/v1/gmail/complete", headers=headers, json=body)
        assert complete.status_code == 200, complete.text
        assert (await client.post("/v1/gmail/complete", headers=headers, json=body)).status_code == 422
        token = (await client.post("/v1/brief-links/in-app", headers=headers)).json()["url_path"]
        contacts = (await client.post("/v1/brief-links/buyer-contacts", headers=headers, json={"buyers": ["1"]})).json()
        brief = _brief(
            sender="personal",
            sender_emails=["owner@example.com"],
            lead_list=None,
            signature="Sales",
            recipient_keys=[contacts[0]["key"]],
        )
        sub = await client.post("/public" + token, json=brief)
        result = await client.post(
            f"/v1/brief-submissions/{sub.json()['id']}/campaign",
            headers=headers,
            json={"name": "Gmail", "channel": "email", "sequence_count": 3},
        )
        assert result.status_code == 201, result.text
        c = result.json()
        assert c["gmail_email"] == "owner@example.com"
        cid = c["id"]
        tid_row = superuser.execute("select tenant_id from campaigns where id=%s", [cid]).fetchone()
        assert tid_row
        tid = tid_row[0]
        lid_row = superuser.execute(
            """insert into leads(tenant_id,campaign_id,email,status)
    values(%s,%s,'buyer@example.org','ready') returning id""",
            [tid, cid],
        ).fetchone()
        assert lid_row
        lid = lid_row[0]
        template_row = superuser.execute(
            """insert into prompt_templates(tenant_id,kind,name,version,system_prompt,
        user_template,model,is_active) values(%s,'email_step','test',1,'Write a cold email. You must NOT add a sign-off.',
        'Introduce a supplier','fake',false) returning id""",
            [tid],
        ).fetchone()
        assert template_row
        template = template_row[0]
        superuser.execute(
            """insert into lead_messages(tenant_id,lead_id,campaign_id,step,channel,subject,body,status,
    prompt_template_id,prompt_version,model)
    select %s,%s,%s,step,'email','Subject','Personal message','ok',%s,1,'fake'
    from campaign_steps where campaign_id=%s""",
            [tid, lid, cid, template, cid],
        )
        launch = await client.post(f"/v1/campaigns/{cid}/launch", headers=headers)
        assert launch.status_code == 202, launch.text
        ctx = {"settings": state.settings, "pool": state.pool, "crypto": bapi.crypto, "http": http}
        monkeypatch.setattr("app.workers.gmail.window", lambda *_: True)
        for _ in range(3):
            superuser.execute("update app.gmail_delivery set due=now() where campaign_id=%s", [cid])
            await gmail_tick(ctx)
        assert len(sent) == 2
        assert sent[1]["threadId"] == "thread"
        msg = message_from_bytes(base64.urlsafe_b64decode(sent[0]["raw"]), policy=default)
        part = msg.get_body()
        assert part and "Sales" in part.get_content()
        assert superuser.execute("select status from leads where id=%s", [lid]).fetchone() == ("replied",)
        assert (await client.delete("/v1/gmail?email=owner@example.com", headers=headers)).status_code == 200
