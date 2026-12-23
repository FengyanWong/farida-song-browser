import csv
import json
import sqlite3
from pathlib import Path

import pytest

from farida.backup import export_backup, restore_backup
from farida.catalog_snapshot import public_snapshot, seed_new_catalog, write_public_catalog
from farida.db import Database
from farida.resources import resource_root


def test_public_export_preserves_previous_catalog_if_encoding_fails(db, tmp_path):
    output = tmp_path / "public"
    write_public_catalog(db.path, output)
    catalog = output / "catalog.json"
    previous = catalog.read_bytes()
    db.execute("UPDATE sources SET resolved_name=? WHERE id=1", (b"invalid text field",))
    with pytest.raises(TypeError):
        write_public_catalog(db.path, output)
    assert catalog.read_bytes() == previous


def test_public_export_omits_personal_state_and_authenticated_response_fields(db, source, video, tmp_path):
    video["videos"] = "2"
    video["private_response_field"] = "do-not-publish"
    video["owner"]["private_field"] = "do-not-publish"
    video["pages"][0]["private_field"] = "do-not-publish"
    video["pages"][0]["duration"] = {"private_field": "do-not-publish"}
    video["staff"] = [
        {"mid": 123, "name": "Public coauthor", "private_field": "do-not-publish"},
        {"mid": "456", "name": {"private_field": "do-not-publish"}},
        {"mid": {"id": 789}, "name": "Invalid nested ID"},
        {"mid": "unknown", "name": "Invalid text ID"},
        None,
        "Invalid entry",
    ]
    db.save_video(source, video, ["法里达", "直播切片", "翻唱"])
    clip_id = f"{video['bvid']}:100"
    db.bookmark(clip_id, True)
    db.annotate([clip_id], {"notes": "do-not-publish", "song_group": "do-not-publish"})
    db.execute("UPDATE sources SET last_error=? WHERE id=1", ('{"message":"do-not-publish"}',))
    snapshot = public_snapshot(db.path)
    serialized = json.dumps(snapshot)
    assert "do-not-publish" not in serialized
    assert "user_state" not in snapshot["tables"]
    assert "sync_jobs" not in snapshot["tables"]
    metadata = json.loads(snapshot["tables"]["videos"][0]["raw_metadata"])
    assert "videos" not in metadata and len(metadata["pages"]) == 2
    assert metadata["staff"] == [{"mid": 123, "name": "Public coauthor"}, {"mid": "456", "name": ""}]
    assert db.clip(clip_id)["notes"] == "do-not-publish"
    assert db.clip(clip_id)["bookmarked"] == 1


def test_public_export_ignores_scalar_staff(db, source, video, tmp_path):
    db.save_video(source, {**video, "staff": 1}, [])
    write_public_catalog(db.path, tmp_path)
    snapshot = json.loads((tmp_path / "catalog.json").read_text(encoding="utf-8"))
    metadata = json.loads(snapshot["tables"]["videos"][0]["raw_metadata"])
    assert metadata["bvid"] == video["bvid"]
    assert metadata["staff"] == []


def test_standalone_public_export_keeps_only_text_tags(db, source, video):
    db.save_video(source, video, [])
    mixed = json.dumps(["翻唱", {"note": "internal"}, None, "翻唱", "曲\ud800名", "🎵"])
    db.execute("UPDATE videos SET tags=?", (mixed,))
    snapshot = public_snapshot(db.path)
    assert json.loads(snapshot["tables"]["videos"][0]["tags"]) == ["翻唱", "翻唱", "曲�名", "🎵"]
    assert db.one("SELECT tags FROM videos")["tags"] == mixed


def test_public_export_repairs_lone_surrogates_in_cached_captions(db, source, video, tmp_path):
    db.save_video(source, video, [])
    video["pages"][0]["part"] = "现场\udfff🎵"
    raw = json.dumps(video)
    db.execute("UPDATE videos SET raw_metadata=?", (raw,))
    write_public_catalog(db.path, tmp_path)
    snapshot = json.loads((tmp_path / "catalog.json").read_text(encoding="utf-8"))
    cached = json.loads(snapshot["tables"]["videos"][0]["raw_metadata"])
    assert cached["pages"][0]["part"] == "现场�🎵"
    assert db.one("SELECT raw_metadata FROM videos")["raw_metadata"] == raw


def test_seed_round_trip_preserves_parts_memberships_and_attribution(db, source, video, tmp_path):
    del video["pages"][1]["part"]
    video["pages"].reverse()  # Upstream can list P2 before P1.
    curated_source = next(row for row in db.sources() if row["source_type"] == "songlist")
    missing = {"id": 2, "song_title": "未取得视频", "original_artist": "",
               "language": "中文", "style": "", "bvid": "BV0000000000"}
    db.save_songlist(curated_source, [
        {"id": 1, "song_title": "月亮代表我的心", "original_artist": "邓丽君",
         "language": "中文", "style": "流行", "bvid": video["bvid"]},
        missing, {**missing, "id": 3, "song_title": "别名"}, {**missing, "id": 4},
        {**missing, "id": 5, "song_title": "旧歌单曲目", "bvid": "missing-id"},
    ])
    db.save_video(source, video, ["法里达", "直播切片", "翻唱"])
    db.save_video(curated_source, video, ["法里达", "直播切片", "翻唱"])
    output = tmp_path / "public"
    counts = write_public_catalog(db.path, output)
    assert counts["active_clips"] == 2
    assert counts["unique_bilibili_videos"] == 2
    assert counts["linked_videos_without_metadata"] == 1
    with (output / "bilibili-clips.csv").open(encoding="utf-8-sig", newline="") as stream:
        rows = list(csv.DictReader(stream))
    missing_rows = [row for row in rows if row["status"] == "not_loaded"]
    assert [(row["bvid"], row["song_title"]) for row in missing_rows] == [(missing["bvid"], "别名 / 未取得视频")]
    second_part = next(row for row in rows if row["cid"] == "200")
    clip = db.clip(f"{video['bvid']}:200")
    assert second_part["song_title"] == clip["display_song_title"] == f"{video['title']} · P2"
    assert second_part["url"] == clip["playback_url"]
    assert (output / "bilibili-links.txt").read_text().splitlines() == [
        f"https://www.bilibili.com/video/{bvid}/" for bvid in sorted((video["bvid"], missing["bvid"]))
    ]
    target = tmp_path / "new-computer" / "catalog.sqlite3"
    assert seed_new_catalog(target, output / "catalog.json")
    restored = Database(target)
    restored.initialize()
    song_query = "SELECT song_title,bvid FROM curated_songs WHERE source_id=? AND id=5"
    assert restored.one(song_query, (curated_source["id"],)) == {"song_title": "旧歌单曲目", "bvid": None}
    assert db.one(song_query, (curated_source["id"],))["bvid"] == "missing-id"
    clip = restored.clip(f"{video['bvid']}:200")
    assert clip["playback_url"].endswith("?p=2")
    assert clip["songlist_attribution"] == "CLANNADOR"
    assert len(clip["sources"]) == 2
    assert restored.overview()["entries"] == 2
    assert restored.overview()["bookmarked"] == 0
    assert restored.jobs() == []
    # The sanitized cache still works with the normal recent-update path.
    restored.reuse_video(restored.source(1), restored.one("SELECT * FROM videos WHERE bvid=?", (video["bvid"],)))
    assert restored.clip(f"{video['bvid']}:200")["raw_part_title"] == ""
    assert restored.overview()["entries"] == 2


@pytest.mark.parametrize("legacy_detail", [
    {}, {"pages": None}, {"pages": "unavailable"}, {"pages": [{"cid": 100, "page": 1}, None]},
    {"pages": [{"cid": 100, "page": 1}]},
    {"pages": [{"cid": 100, "page": 2}, {"cid": 200, "page": 1}]},
    {"videos": "3", "pages": [{"cid": 100, "page": 1}, {"cid": 200, "page": 2}]},
    {"bvid": "BV0000000002", "staff": [{"mid": 123, "name": "Other video"}],
     "pages": [{"cid": 100, "page": 1, "part": "Wrong title"}, {"cid": 200, "page": 2}]},
])
def test_public_export_preserves_parts_when_restored_page_cache_is_unusable(db, source, video, tmp_path, legacy_detail):
    db.save_video(source, video, [])
    backup = export_backup(db)
    backup["version"] = 1
    del backup["tables"]["listening_history"]
    backup["tables"]["videos"][0]["raw_metadata"] = json.dumps(legacy_detail)
    restore_backup(db, backup)

    write_public_catalog(db.path, tmp_path)
    target = tmp_path / "seeded.sqlite3"
    assert seed_new_catalog(target, tmp_path / "catalog.json")
    seeded = Database(target)
    bvid = video["bvid"]
    cached = json.loads(seeded.one("SELECT raw_metadata FROM videos WHERE bvid=?", (bvid,))["raw_metadata"])
    assert cached["bvid"] == bvid and cached["pages"] == [] and cached["staff"] == []
    for part in video["pages"]:
        clip = seeded.clip(f"{bvid}:{part['cid']}")
        assert clip["raw_part_title"] == part["part"]
        assert clip["part_number"] == part["page"]


def test_public_export_keeps_a_restored_part_without_an_annotation(db, source, video, tmp_path):
    db.save_video(source, video, [])
    backup = export_backup(db)
    bvid = video["bvid"]
    backup["tables"]["annotations"] = [
        row for row in backup["tables"]["annotations"] if row["clip_id"] != f"{bvid}:200"
    ]
    restore_backup(db, backup)

    counts = write_public_catalog(db.path, tmp_path)
    assert counts["active_clips"] == 2
    with (tmp_path / "bilibili-clips.csv").open(encoding="utf-8-sig", newline="") as stream:
        rows = {row["cid"]: row for row in csv.DictReader(stream)}
    assert set(rows) == {"100", "200"}
    assert rows["100"]["status"] == db.clip(f"{bvid}:100")["inclusion_status"]
    assert rows["200"]["status"] == ""
    assert rows["200"]["song_title"] == f"{video['title']} · P2"
    assert rows["200"]["url"] == f"https://www.bilibili.com/video/{bvid}/?p=2"
    assert (tmp_path / "bilibili-links.txt").read_text().splitlines() == [f"https://www.bilibili.com/video/{bvid}/"]
    assert seed_new_catalog(tmp_path / "seeded.sqlite3", tmp_path / "catalog.json")


@pytest.mark.parametrize("stamp,expected", [
    ("unknown", None), ("2026-02-29T09:00:00Z", None), ("2026-03-01T12:00:00", None),
    ("1970-01-01T08:00:01.123456789+08:00", 1),
    ("1969-12-31T23:59:59.999999Z", -1),
    ("9999-12-31T23:59:59.999999+00:00", 253_402_300_799),
])
def test_public_export_preserves_upload_text_and_caches_only_known_instants(db, source, video, stamp, expected):
    db.save_video(source, video, [])
    db.execute("UPDATE videos SET published_at=?", (stamp,))
    snapshot = public_snapshot(db.path)
    row = snapshot["tables"]["videos"][0]
    cached = json.loads(row["raw_metadata"])
    assert row["published_at"] == stamp and snapshot["counts"]["active_clips"] == 2
    assert cached["pubdate"] == expected
    assert len(cached["pages"]) == (0 if expected is None else 2)


@pytest.mark.parametrize("uid", ["²", "0394803911", "0", "9" * 21])
def test_restored_invalid_uploader_id_keeps_clips_without_reusing_owner(db, source, video, tmp_path, uid):
    db.save_video(source, video, [])
    backup = export_backup(db)
    backup["tables"]["videos"][0]["uploader_uid"] = uid
    restore_backup(db, backup)

    write_public_catalog(db.path, tmp_path)
    target = tmp_path / "seeded.sqlite3"
    assert seed_new_catalog(target, tmp_path / "catalog.json")
    seeded = Database(target)
    cached = json.loads(seeded.one("SELECT raw_metadata FROM videos")["raw_metadata"])
    assert cached["owner"]["mid"] is None and cached["pages"] == []
    clip = seeded.clip(video["bvid"] + ":200")
    assert clip["uploader_uid"] == uid and clip["playback_url"].endswith("?p=2")


@pytest.mark.parametrize("bad_id", ["BV1br4y1R7BP?p=2#", "BV1br4y1R7B!", "BV1br4y1R7BP\x00suffix"])
def test_restored_invalid_video_id_keeps_clips_without_publishing_links(db, source, video, tmp_path, bad_id):
    db.save_video(source, video, [])
    clip = video["bvid"] + ":100"
    db.annotate([clip], {"notes": "keep me"})
    backup = export_backup(db)
    tables = backup["tables"]
    tables["videos"][0]["bvid"] = bad_id
    for row in tables["parts"] + tables["memberships"]:
        row["video_bvid"] = bad_id
    restore_backup(db, backup)

    assert db.clip(clip)["notes"] == "keep me"
    assert db.clip(clip)["playback_url"] is None
    assert db.saved_queue([clip], compact=True) == []
    assert db.playlist_copy_links([clip]) == {"links": [], "skipped": 1}
    counts = write_public_catalog(db.path, tmp_path)
    assert counts["videos"] == 1 and counts["unique_bilibili_videos"] == 0
    assert (tmp_path / "bilibili-links.txt").read_text() == ""
    with (tmp_path / "bilibili-clips.csv").open(encoding="utf-8-sig", newline="") as stream:
        assert [row["url"] for row in csv.DictReader(stream)] == ["", ""]


@pytest.mark.parametrize("flag", ["false", 2, 0.5])
def test_restored_invalid_active_flags_keep_parts_archived_across_reviews_and_exports(db, source, video, flag):
    db.save_video(source, video, [])
    archived = video["bvid"] + ":200"
    db.annotate([archived], {"display_song_title": "手动歌名", "notes": "保留备注"})
    backup = export_backup(db)
    next(part for part in backup["tables"]["parts"] if part["id"] == archived)["active"] = flag
    restore_backup(db, backup)

    snapshot = public_snapshot(db.path)
    assert snapshot["counts"]["active_clips"] == db.overview()["entries"] == 1
    assert snapshot["counts"]["included_clips"] == 1
    assert {part["cid"]: part["active"] for part in snapshot["tables"]["parts"]} == {"100": 1, "200": 0}
    assert json.loads(snapshot["tables"]["videos"][0]["raw_metadata"])["pages"] == []
    conflicts = db.annotate([archived], {"inclusion_status": "excluded"}, expected_statuses={archived: "included"})
    assert conflicts == [archived]
    reset = db.reset_song_title(archived)
    assert reset["active"] == 0 and reset["playback_url"] is None
    assert reset["display_song_title"] == video["pages"][1]["part"]
    assert reset["inclusion_status"] == "included" and reset["notes"] == "保留备注"


def test_public_csv_keeps_archived_parts_without_linking_to_another_recording(db, source, video, tmp_path):
    db.save_video(source, video, [])
    video["pages"][1]["cid"] = 300
    db.save_video(source, video, [])

    write_public_catalog(db.path, tmp_path)
    with (tmp_path / "bilibili-clips.csv").open(encoding="utf-8-sig", newline="") as stream:
        links = {row["cid"]: row["url"] for row in csv.DictReader(stream)}
    video_url = f"https://www.bilibili.com/video/{video['bvid']}/"
    assert links == {"100": video_url + "?p=1", "200": "", "300": video_url + "?p=2"}


def test_restored_duplicate_part_numbers_keep_both_recordings_without_guessing_links(db, source, video, tmp_path):
    video["pages"].append({"cid": 300, "page": 3, "part": "第三首", "duration": 60})
    db.save_video(source, video, [])
    backup = export_backup(db)
    next(part for part in backup["tables"]["parts"] if part["cid"] == "300")["part_number"] = 2
    restore_backup(db, backup)
    bvid = video["bvid"]
    url = f"https://www.bilibili.com/video/{bvid}/?p="
    expected = {"100": url + "1", "200": None, "300": None}
    write_public_catalog(db.path, tmp_path)
    with (tmp_path / "bilibili-clips.csv").open(encoding="utf-8-sig", newline="") as stream:
        assert {row["cid"]: row["url"] or None for row in csv.DictReader(stream)} == expected
    with db.export_rows("json", status="all") as rows:
        assert {row["cid"]: row["playback_url"] for row in rows} == expected
    assert db.playback_target(bvid + ":200")["playback_url"] is None
    ids = [bvid + ":" + cid for cid in expected]
    for compact in (False, True):
        assert [row["id"] for row in db.saved_queue(ids, compact=compact)] == ids[:1]
        assert db.saved_queue([ids[1]], compact=compact) == []
    db.save_video(source, video, [])
    for compact in (False, True):
        assert [row["playback_url"] for row in db.saved_queue(ids, compact=compact)] == [url + str(n) for n in (1, 2, 3)]


def test_public_csv_keeps_invalid_parts_without_linking_to_a_different_part(db, source, video, tmp_path):
    db.save_video(source, video, [])
    db.execute("UPDATE parts SET part_number='2#other' WHERE cid='100'")
    write_public_catalog(db.path, tmp_path)
    with (tmp_path / "bilibili-clips.csv").open(encoding="utf-8-sig", newline="") as stream:
        links = {row["cid"]: row["url"] for row in csv.DictReader(stream)}
    assert links == {"100": "", "200": f"https://www.bilibili.com/video/{video['bvid']}/?p=2"}


@pytest.mark.parametrize("verification,availability", [("verified", "unavailable"), ("pending", "available")])
def test_public_csv_omits_part_links_when_video_is_unplayable(db, source, video, tmp_path, verification, availability):
    db.save_video(source, video, [])
    bvid = video["bvid"]
    db.execute("UPDATE videos SET verification_status=?, availability_status=? WHERE bvid=?",
               (verification, availability, bvid))
    write_public_catalog(db.path, tmp_path)
    with (tmp_path / "bilibili-clips.csv").open(encoding="utf-8-sig", newline="") as stream:
        rows = list(csv.DictReader(stream))
    assert [(row["cid"], row["availability"], row["url"]) for row in rows] == [
        ("100", availability, ""), ("200", availability, "")]
    assert (tmp_path / "bilibili-links.txt").read_text().splitlines() == [f"https://www.bilibili.com/video/{bvid}/"]


def test_seed_never_changes_an_existing_catalog(db, source, video, tmp_path):
    db.save_video(source, video, ["法里达", "翻唱"])
    db.bookmark(f"{video['bvid']}:100", True)
    assert not seed_new_catalog(db.path, tmp_path / "missing.json")
    assert db.clip(f"{video['bvid']}:100")["bookmarked"] == 1
    assert db.overview()["entries"] == 2


@pytest.mark.parametrize("field,error,message", [
    ("video_bvid", sqlite3.IntegrityError, "FOREIGN KEY"),
    ("unexpected_field", ValueError, "Unexpected bundled parts fields"),
])
def test_failed_seed_does_not_leave_a_partial_catalog(db, source, video, tmp_path, field, error, message):
    db.save_video(source, video, ["法里达", "翻唱"])
    snapshot = public_snapshot(db.path)
    snapshot["tables"]["parts"][0][field] = "BVbadreference"
    source_path = tmp_path / "bad.json"
    source_path.write_text(json.dumps(snapshot), encoding="utf-8")
    target = tmp_path / "fresh" / "catalog.sqlite3"
    with pytest.raises(error, match=message):
        seed_new_catalog(target, source_path)
    assert not target.exists()
    assert not list(target.parent.glob("seed-*"))


def test_resources_resolve_in_source_and_frozen_bundle(monkeypatch, tmp_path):
    assert (resource_root() / "frontend" / "index.html").is_file()
    monkeypatch.setattr("sys.frozen", True, raising=False)
    monkeypatch.setattr("sys._MEIPASS", str(tmp_path), raising=False)
    assert resource_root() == Path(tmp_path)
