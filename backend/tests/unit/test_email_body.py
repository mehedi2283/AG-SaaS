"""Where the campaign banner goes in the first email."""

from __future__ import annotations

from app.domain.campaigns.formatting import email_body

TEXT = "Hi Ana,\n\nWe export organic chana.\n\nWorth a tasting?"
BANNER = "https://app.example.com/api/public/files/t"


def _order(html: str) -> list[str]:
    marks = {"hi": "Hi Ana", "banner": BANNER, "end": "Worth a tasting?", "sig": "Rahim"}
    return sorted(marks, key=lambda k: html.index(marks[k]))


def test_banner_positions() -> None:
    assert _order(email_body(TEXT, "Rahim", None, BANNER, "top")) == ["banner", "hi", "end", "sig"]
    assert _order(email_body(TEXT, "Rahim", None, BANNER, "middle")) == ["hi", "banner", "end", "sig"]
    assert _order(email_body(TEXT, "Rahim", None, BANNER, "bottom")) == ["hi", "end", "banner", "sig"]
    assert BANNER not in email_body(TEXT, "Rahim", None, None)  # no banner: unchanged
    assert BANNER not in email_body(TEXT, "Rahim", None, "http://insecure.example/b.png")  # https only
