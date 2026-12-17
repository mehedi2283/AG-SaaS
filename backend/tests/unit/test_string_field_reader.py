"""The streamed-JSON field decoder must give exactly what json.loads gives, however the chunks are split."""

from __future__ import annotations

import json

from app.llm.client import StringFieldReader

TEXT = 'Hi Ana,\n\nThanks: "quote", back\\slash, tab\t, café, emoji 😀 and </p>.'
RAW = json.dumps({"body": TEXT})  # ensure_ascii escapes é and 😀 as \\u... (a surrogate pair for the emoji)


def test_every_split_point_decodes_the_same() -> None:
    for i in range(len(RAW)):
        for j in range(i, len(RAW)):
            reader = StringFieldReader("body")
            out = reader.feed(RAW[:i]) + reader.feed(RAW[i:j]) + reader.feed(RAW[j:])
            assert out == TEXT, (i, j)


def test_one_character_at_a_time_and_nothing_after_the_closing_quote() -> None:
    reader = StringFieldReader("body")
    assert "".join(reader.feed(c) for c in ' {"body" : "a\\nb"}  ') == "a\nb"
    assert StringFieldReader("body").feed('{"other": "x"}') == ""


def test_a_field_after_another_one_and_no_false_match_inside_a_string() -> None:
    raw = json.dumps({"subject": 'Re: "body": "not this"', "body": "the real body", "findings": []})
    for i in range(len(raw)):
        reader = StringFieldReader("body")
        assert reader.feed(raw[:i]) + reader.feed(raw[i:]) == "the real body", i
    subject = StringFieldReader("subject")
    assert subject.feed(raw) == 'Re: "body": "not this"'
