"""JSON shared by live catalog updates and stored metadata."""
import json
import re


def encode(value):
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"))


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
