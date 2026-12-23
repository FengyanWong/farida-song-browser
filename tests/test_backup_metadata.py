import json

import pytest

from farida.backup import export_backup, restore_backup, validate_backup
from farida.player_state import PlayerState


@pytest.mark.parametrize(("table", "field", "invalid"), [
    ("videos", "raw_metadata", "{truncated"),
    ("videos", "raw_metadata", "{unquoted: true}"),
    ("videos", "raw_metadata", "[]"),
    ("videos", "tags", "{}"),
    ("videos", "provenance", "false"),
    ("videos", "statistics", "null"),
    ("annotations", "manual_fields", "[unfinished"),
    ("sources", "required_tags", "{}"),
    ("sources", "last_error", "[1]"),
])
def test_metadata_is_checked_even_for_archived_parts(db, source, video, table, field, invalid):
    db.save_video(source, video, [])
    db.execute("UPDATE parts SET active=0")
    original = export_backup(db)
    damaged = export_backup(db)
    damaged["tables"][table][0][field] = invalid
    with pytest.raises(ValueError):
        restore_backup(db, damaged)
    assert export_backup(db)["tables"] == original["tables"]
    assert not (db.path.parent / "backups").exists()


@pytest.mark.parametrize("invalid", ["{broken", "[]", '{"position":-1}', '{"volume":2}'])
def test_direct_restore_applies_the_player_schema(db, invalid):
    damaged = export_backup(db)
    damaged["tables"]["playback_state"] = [{"id": 1, "value": invalid}]
    with pytest.raises(ValueError):
        validate_backup(damaged)


def test_editing_restored_annotations_preserves_named_overrides(db, source, video):
    db.save_video(source, video, [])
    first, second = [video["bvid"] + suffix for suffix in (":100", ":200")]
    db.annotate([first, second], {"display_song_title": "Saved title", "notes": "Saved note"})
    backup = export_backup(db)
    for row in backup["tables"]["annotations"]:
        row["manual_fields"] = json.dumps(["display_song_title", "legacy_flag", None, {"old": 1}])
    restore_backup(db, backup)

    edited = db.annotate_clip(first, {"song_group": "Live"})
    assert edited["manual_fields"] == ["display_song_title", "legacy_flag", "song_group"]
    db.annotate([first, second], {"inclusion_status": "excluded"})
    db.save_video(source, video, [])
    for clip_id in (first, second):
        clip = db.clip(clip_id)
        assert clip["display_song_title"] == "Saved title"
        assert clip["inclusion_status"] == "excluded" and clip["notes"] == "Saved note"
        assert "legacy_flag" in clip["manual_fields"]


@pytest.mark.parametrize("flag", ["false", 2, 0.5, 2**63 - 1])
def test_restored_bookmark_flags_match_the_favorites_filter(db, source, video, flag):
    db.save_video(source, video, [])
    first, second = video["bvid"] + ":100", video["bvid"] + ":200"
    backup = export_backup(db)
    backup["tables"]["user_state"] = [
        {"clip_id": first, "bookmarked": flag, "notes": "旧备注"},
        {"clip_id": second, "bookmarked": 1, "notes": ""},
    ]
    restore_backup(db, backup)

    assert db.overview()["bookmarked"] == db.clips(bookmarked=True)["total"] == 1
    for compact in (False, True):
        rows = db.clips(compact=compact)["items"]
        assert {row["id"]: row["bookmarked"] for row in rows} == {first: 0, second: 1}
    assert db.clip(first)["bookmarked"] == 0
    db.bookmark(first, True)
    assert db.overview()["bookmarked"] == 2
    assert db.clip(first)["notes"] == "旧备注"


@pytest.mark.parametrize("entry", ["restore", "restart"])
def test_invalid_source_flags_stay_off_and_can_be_enabled_again(db, entry):
    source = db.add_source("合集", "https://space.bilibili.com/123/lists/456")
    sid = source["id"]
    db.execute("UPDATE sources SET enabled='false', singing_collection=2 WHERE id=?", (sid,))
    if entry == "restore":
        restore_backup(db, export_backup(db))
    else:
        db.initialize()

    shown = next(row for row in db.overview()["sources"] if row["id"] == sid)
    assert shown["enabled"] == shown["singing_collection"] == 0
    for key in ("enabled", "singing_collection"):
        saved = db.update_source(sid, {key: True, "expected": {"canonical_url": shown["canonical_url"], key: False}})
        assert saved[key] == 1
    db.initialize()
    saved = db.source(sid)
    assert saved["enabled"] == saved["singing_collection"] == 1


def test_playlist_item_must_remain_visible_after_restore(db, source, video):
    db.save_video(source, video, [])
    clip_id = video["bvid"] + ":100"
    playlist = db.save_playlist("My playlist", [clip_id])
    damaged = export_backup(db)
    damaged["tables"]["annotations"] = [
        annotation for annotation in damaged["tables"]["annotations"] if annotation["clip_id"] != clip_id
    ]
    with pytest.raises(ValueError):
        restore_backup(db, damaged)
    assert db.playlist(playlist["id"])["items"][0]["id"] == clip_id


def test_legacy_playlist_and_settings_remain_readable(db, source, video):
    db.save_video(source, video, ["翻唱"])
    first, second = (video["bvid"] + suffix for suffix in (":100", ":200"))
    playlist = db.save_playlist("保留顺序", [second, first])
    supplied = export_backup(db)
    supplied["version"] = 1
    del supplied["tables"]["listening_history"]
    values = [None, "", "null", '{"category":"network","message":"重试"}']
    for row, value in zip(supplied["tables"]["sources"], values):
        row["last_error"] = value
    legacy_state = {"clip_ids": [second, first], "current_id": second, "position": 12.5}
    supplied["tables"]["playback_state"] = [{"id": 1, "value": json.dumps(legacy_state)}]

    restore_backup(db, supplied)
    result = db.playlist(playlist["id"])
    assert result["name"] == "保留顺序"
    assert [(clip["id"], clip["raw_part_title"]) for clip in result["items"]] == [
        (second, video["pages"][1]["part"]), (first, video["pages"][0]["part"]),
    ]
    saved = PlayerState.model_validate_json(db.one("SELECT value FROM playback_state")["value"])
    assert saved.current_id == second and saved.position == 12.5
    assert saved.volume == 1 and not saved.compact
    assert db.sources()[0]["last_error"] is None
