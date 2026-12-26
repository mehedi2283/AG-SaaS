"""Gmail sequences. A committed pending marker prevents replay after an ambiguous send."""

from __future__ import annotations

import base64
import re
from datetime import UTC, datetime, timedelta
from email.message import EmailMessage
from email.policy import SMTP
from email.utils import make_msgid, parseaddr
from typing import Any
from zoneinfo import ZoneInfo

import structlog

from app.api.v1.gmail import BASE, GOOGLE_EXCHANGE, configured
from app.core.crypto import Sealed, aad
from app.db.tenant_tx import as_worker
from app.domain.campaigns.formatting import email_body
from app.domain.integrations.secrets import sender_signature

log = structlog.get_logger()


def window(c: Any, now: datetime) -> bool:
    local = now.astimezone(ZoneInfo(c["timezone"]))
    return ("mon", "tue", "wed", "thu", "fri", "sat", "sun")[local.weekday()] in c["sending_days"] and c[
        "send_from"
    ] <= local.time() < c["send_to"]


def message(c: Any, d: Any, m: Any, signature: str | None) -> tuple[dict[str, str], str, str]:
    mail = EmailMessage(policy=SMTP)
    mail["From"] = c["gmail_email"]
    for field, address in [("To", d["recipient"]), ("Cc", c["cc_email"])]:
        if address:
            if not re.fullmatch(r"[^\s,;<>@]+@[^\s,;<>@]+", address):
                raise ValueError("Invalid recipient")
            mail[field] = address
            if len(mail[field].addresses) != 1 or mail[field].addresses[0].addr_spec.lower() != address.lower():
                raise ValueError("Invalid address")
    subject = d["subject"] or m["subject"]
    if not subject:
        raise ValueError("Missing subject")
    mail["Subject"] = subject
    mid = make_msgid(domain=c["gmail_email"].split("@")[-1])
    mail["Message-ID"] = mid
    payload = {}
    if d["thread_id"]:
        payload["threadId"] = d["thread_id"]
        mail["References"] = d["message_id"]
        mail["In-Reply-To"] = d["message_id"]
    mail.set_content(m["body"] + ("\n\n" + signature if signature else ""))
    mail.add_alternative(
        email_body(
            m["body"],
            signature,
            c["signature_image_url"],
            c["banner_url"] if d["next_step"] == 1 else None,
            c["banner_position"],
            signature_width=240,
        ),
        subtype="html",
    )
    payload["raw"] = base64.urlsafe_b64encode(mail.as_bytes()).decode()
    return payload, mid, subject


def replied(data: dict[str, Any], sender: str) -> bool:
    if not data.get("messages"):
        raise ValueError("Gmail thread unavailable")
    for item in data["messages"]:
        labels = item.get("labelIds", [])
        if "SENT" in labels or "DRAFT" in labels:
            continue
        headers = item["payload"]["headers"]
        address = next((h["value"] for h in headers if h["name"].lower() == "from"), "")
        if parseaddr(address)[1].lower() != sender.lower():
            return True
    return False


async def dispatch(ctx: dict[str, Any], tid: Any, cid: Any) -> None:
    pool, crypto, http, s = ctx["pool"], ctx["crypto"], ctx["http"], ctx["settings"]
    async with as_worker(pool, tid) as db:
        c = await db.fetchrow(
            """select c.*,a.nonce,a.ciphertext,t.wrapped_dek from public.campaigns c
    join app.gmail_accounts a on a.email=c.gmail_email and a.owner_id=c.gmail_owner and a.tenant_id=c.tenant_id
    join public.tenants t on t.id=c.tenant_id where c.id=$1 and c.status='active'""",
            cid,
        )
        if not c or not s.gmail_client_secret:
            return
        if await db.fetchval(
            "select 1 from app.gmail_delivery where campaign_id=$1 and pending_since is not null limit 1", cid
        ):
            raise RuntimeError("Ambiguous send")
        now = datetime.now(UTC)
        can_send = window(c, now)
        rows = await db.fetch(
            """select d.* from app.gmail_delivery d join public.leads l on l.id=d.lead_id
    where d.campaign_id=$1 and l.status='pushed' and not d.stopped and
    (($2 and due<=now()) or (last_sent>now()-interval '30 days' and
       (checked is null or checked<now()-interval '5 minutes')))
    order by checked nulls first,due limit 12""",
            cid,
            can_send,
        )
        if not rows:
            return
        sig = await sender_signature(db, crypto, tid, c["sender_identity_id"])
    refresh = crypto.decrypt(
        c["wrapped_dek"], Sealed(c["ciphertext"], c["nonce"]), aad(tid, f"gmail:{c['gmail_owner']}:{c['gmail_email']}")
    ).decode()
    token = await http.post(
        GOOGLE_EXCHANGE,
        data=dict(
            client_id=s.gmail_client_id,
            client_secret=s.gmail_client_secret.get_secret_value(),
            refresh_token=refresh,
            grant_type="refresh_token",
        ),
    )
    token.raise_for_status()
    headers = {"Authorization": "Bearer " + token.json()["access_token"]}
    sent = False
    for d in rows:
        lid = d["lead_id"]
        answered = False
        if d["thread_id"]:
            r = await http.get(
                BASE + "/threads/" + d["thread_id"],
                headers=headers,
                params={"format": "metadata", "metadataHeaders": "From"},
            )
            r.raise_for_status()
            answered = replied(r.json(), c["gmail_email"])
        async with as_worker(pool, tid) as db:
            if answered:
                await db.execute("update app.gmail_delivery set stopped=true where lead_id=$1", lid)
                await db.execute("update public.leads set status='replied' where id=$1 and status='pushed'", lid)
                continue
            await db.execute("update app.gmail_delivery set checked=now() where lead_id=$1", lid)
            if sent or not d["due"] or d["due"] > now or not window(c, datetime.now(UTC)):
                continue
            active = await db.fetchval(
                """select 1 from public.campaigns where id=$1 and status='active'
    and launch_status='launched' and gmail_email=$2 for update""",
                cid,
                c["gmail_email"],
            )
            if not active:
                return
            count = await db.fetchval(
                """select count(*) from app.gmail_delivery where campaign_id=$1
     and (last_sent at time zone $2)::date=(now() at time zone $2)::date""",
                cid,
                c["timezone"],
            )
            if count >= c["daily_limit"]:
                continue
            m = await db.fetchrow(
                """select m.body,m.subject,(select delay_days from public.campaign_steps
      where campaign_id=$1 and step=m.step+1) as delay
    from public.lead_messages m join public.leads l on l.id=m.lead_id where m.campaign_id=$1 and m.lead_id=$2
    and m.step=$3 and m.status='pushed' and l.status='pushed' and l.email=$4""",
                cid,
                lid,
                d["next_step"],
                d["recipient"],
            )
            if not m:
                raise ValueError("Recipient or message changed")
            payload, mid, subject = message(c, d, m, sig)
            if not await db.fetchval(
                """update app.gmail_delivery set pending_since=now() where lead_id=$1 and next_step=$2
     and pending_since is null and not stopped and due<=now() returning true""",
                lid,
                d["next_step"],
            ):
                continue
        response = await http.post(BASE + "/messages/send", headers=headers, json=payload)
        response.raise_for_status()
        thread = response.json()["threadId"]
        due = datetime.now(UTC) + timedelta(days=max(1, m["delay"])) if m["delay"] is not None else None
        async with as_worker(pool, tid) as db:
            await db.execute(
                """update app.gmail_delivery set pending_since=null,thread_id=$2,message_id=$3,subject=$4,
    last_sent=now(),due=$5,next_step=next_step+1 where lead_id=$1""",
                lid,
                thread,
                mid,
                subject,
                due,
            )
        sent = True


async def gmail_tick(ctx: dict[str, Any]) -> None:
    if not configured(ctx["settings"]):
        return
    async with as_worker(ctx["pool"], None) as db:
        jobs = await db.fetch("select * from app.gmail_jobs()")
    for tid, cid in jobs:
        try:
            await dispatch(ctx, tid, cid)
        except Exception as exc:
            log.warning("gmail.paused", campaign_id=str(cid), reason=type(exc).__name__)
            async with as_worker(ctx["pool"], tid) as db:
                await db.execute(
                    """update public.campaigns set status='paused',launch_error=case when exists(
      select from app.gmail_delivery where campaign_id=$1 and pending_since is not null)
      then 'Delivery uncertain. Check Gmail Sent and contact support before retrying.'
      else 'Gmail paused. Check your connection and recipients before resuming.' end where id=$1 and status='active'""",
                    cid,
                )
