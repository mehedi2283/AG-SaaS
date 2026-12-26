"""Turning written messages into what the sending layer gets: HTML paragraphs plus the signature (added by code;
the model never writes a sign-off). The signature <img> is the only URL allowed in follow-ups (rule 6)."""

from __future__ import annotations

import html
import re

_HAS_TAGS = re.compile(r"<(p|br|div|ul|ol|li|strong|em|b|i)\b", re.I)


def to_html(text: str) -> str:
    """Plain text -> <p> paragraphs with <br> for single line breaks. Text that is already HTML is kept."""
    if _HAS_TAGS.search(text):
        return text
    paragraphs = [p.strip() for p in re.split(r"\n\s*\n", text.strip()) if p.strip()]
    return "".join(f"<p>{html.escape(p).replace(chr(10), '<br>')}</p>" for p in paragraphs)


def signature_block(signature: str | None, image_url: str | None, *, html_mode: bool = True, width: int = 600) -> str:
    if not html_mode:
        return f"\n\n{signature.strip()}" if signature else ""
    parts = []
    if signature:
        parts.append(to_html(signature) if not _HAS_TAGS.search(signature) else signature)
    if image_url and image_url.startswith("https://"):
        parts.append(
            f'<img src="{html.escape(image_url, quote=True)}" alt="Signature" '
            f'style="display:block;max-width:100%;height:auto" width="{width}" />'
        )
    return "".join(parts)


def banner_block(banner_url: str | None) -> str:
    """A banner image above the text (first email only). Added by code, never by the model."""
    if not banner_url or not banner_url.startswith("https://"):
        return ""
    src = html.escape(banner_url, quote=True)
    return f'<p><img src="{src}" alt="" width="600" style="max-width:100%;height:auto;" /></p>'


def email_body(
    text: str,
    signature: str | None,
    image_url: str | None,
    banner_url: str | None = None,
    banner_position: str = "middle",
    *,
    signature_width: int = 600,
) -> str:
    """The email's HTML. A banner goes at the top, after the first paragraph ("middle", the default: a cold email
    that opens with an image reads as marketing), or at the bottom just above the signature."""
    body, banner = to_html(text), banner_block(banner_url)
    if banner and banner_position == "middle" and "</p>" in body:
        first_end = body.index("</p>") + len("</p>")
        body = body[:first_end] + banner + body[first_end:]
    elif banner and banner_position == "bottom":
        body = body + banner
    else:
        body = banner + body
    return body + signature_block(signature, image_url, width=signature_width)


def linkedin_body(text: str) -> str:
    """LinkedIn messages are plain text; no signature (the profile is the signature)."""
    return text.strip()
