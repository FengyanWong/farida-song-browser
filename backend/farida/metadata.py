"""Shared helpers for live catalog updates and stored metadata."""
import json
import re

# Each video stores several JSON fields with the same formatting.
_ENCODER = json.JSONEncoder(ensure_ascii=False, separators=(",", ":"))


def valid_bvid(value) -> bool:
    # BV followed by ten ASCII letters or digits.
    return (isinstance(value, str) and len(value) == 12 and value.startswith("BV")
            and value.isascii() and value.isalnum())


def encode(value):
    return _ENCODER.encode(value)


def decode_metadata(raw: str | bytes):
    # Most clips have no manual overrides.
    if raw == "[]":
        return []
    value = json.loads(raw)
    if isinstance(raw, bytes):
        # HTTP JSON can also contain raw surrogate bytes or use UTF-16/32.
        check = b"\\ud" in raw or b"\\uD" in raw or b"\xed" in raw or b"\x00" in raw
    else:
        check = "\\" in raw and ("\\ud" in raw or "\\uD" in raw)
    if check:
        # Decode first to preserve emoji pairs and literal escapes. Lone
        # surrogates cannot be written to SQLite or exported as UTF-8.
        cleaned, changed = re.subn(r"[\ud800-\udfff]", "\ufffd", encode(value))
        if changed:
            return json.loads(cleaned)
    return value
