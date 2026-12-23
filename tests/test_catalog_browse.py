import json
from contextlib import contextmanager
from copy import deepcopy
from datetime import datetime, timezone

import pytest
from fastapi.testclient import TestClient

from farida.app import create_app
from farida.backup import export_backup, restore_backup
from farida.classifier import normalize
from farida.db import catalog_matches, normalized_tags


BROWSE_FIELDS = set("""
    id part_number raw_part_title part_count uploader_uid uploader_name raw_title thumbnail_url
    published_at display_song_title song_group inclusion_status bookmarked has_curated_credit playback_url
""".split())


def test_existing_catalog_indexes_only_bookmarked_clips_and_keeps_notes(db, source, video):
    db.save_video(source, video, [])
    first, second = video["bvid"] + ":100", video["bvid"] + ":200"
    db.execute("DROP INDEX IF EXISTS bookmarked_clips")
    db.bookmark(first, True)
    db.annotate([second], {"notes": "保留备注"})
    db.initialize()
    indexes = db.all("PRAGMA index_list(user_state)")
    assert any(row["name"] == "bookmarked_clips" and row["partial"] for row in indexes)
    assert [row["id"] for row in db.clips(status="all", bookmarked=True)["items"]] == [first]
    db.bookmark(first, False)
    db.bookmark(second, True)
    items = db.clips(status="all", bookmarked=True)["items"]
    assert [(row["id"], row["notes"]) for row in items] == [(second, "保留备注")]


def test_overview_counts_only_active_stars_and_distinct_nonempty_groups(db, source, video):
    uploads = ("BV0000000001", "BV0000000002")
    for bvid in uploads:
        db.save_video(source, {**video, "bvid": bvid}, [])
    first, second, third, archived = [f"{bvid}:{cid}" for bvid in uploads for cid in (100, 200)]
    db.annotate([first, second], {"song_group": "Live"})
    db.annotate([second], {"inclusion_status": "needs_review", "notes": "Keep"})
    db.annotate([third], {"inclusion_status": "excluded"})
    db.annotate([archived], {"song_group": "Old"})
    db.bookmark(first, True)
    db.bookmark(archived, True)
    db.execute("UPDATE parts SET active=0 WHERE id=?", (archived,))

    expected = dict(entries=3, submissions=2, included=1, needs_review=1, excluded=1, song_groups=1, bookmarked=1)
    counts = db.overview(compact=True)
    assert {key: counts[key] for key in expected} == expected
    db.execute("UPDATE parts SET active=0")
    empty = db.overview()
    assert all(empty[key] == 0 for key in expected)


def test_whole_video_search_counts_active_parts_outside_the_page_and_filter(db, source, video):
    video["pages"].append({"cid": 300, "page": 3, "part": "旧版", "duration": 60})
    db.save_video(source, video, [])
    bvid = video["bvid"]
    db.execute("UPDATE parts SET active=0 WHERE id=?", (bvid + ":300",))
    db.bookmark(bvid + ":200", True)
    filters = dict(q=f"https://www.bilibili.com/video/{bvid}/", bookmarked=True, source_id=source["id"])
    for grouped, browse in ((False, db.clips), (True, db.grouped_clips)):
        page = browse(q=bvid, page=2, page_size=1, compact=True)
        assert page["total"] == 2 and page["items"][0]["part_count"] == 2
        saved = browse(**filters)
        assert [(row["id"], row["part_count"]) for row in saved["items"]] == [(bvid + ":200", 2)]
        with db.export_rows("json", grouped=grouped, **filters) as rows:
            assert list(rows) == saved["items"]


def test_single_video_search_keeps_part_order_except_when_sorting_titles(db, source, video):
    db.save_video(source, video, [])
    bvid = video["bvid"]
    db.annotate([bvid + ":100"], {"display_song_title": "Z"})
    db.annotate([bvid + ":200"], {"display_song_title": "A"})
    for sort in ("newest", "oldest", "uploader", "uploader_desc", "discovered", "title", "title_desc"):
        query = dict(q=f"https://www.bilibili.com/video/{bvid}/", sort=sort)
        expected = [2, 1] if sort == "title" else [1, 2]
        assert db.clips(**query, page_size=1, page=2)["items"][0]["part_number"] == expected[1]
        assert [row["part_number"] for row in db.grouped_clips(**query)["items"]] == expected
        assert [row["part_number"] for row in db.playback_queue(**query)] == expected
        with db.export_rows("json", **query) as rows:
            assert [row["part_number"] for row in rows] == expected


@pytest.mark.parametrize("grouped", [False, True])
def test_page_counts_include_unmatched_active_siblings_per_upload(db, source, video, grouped):
    bvid = video["bvid"]
    other = "BV0000000001"
    db.save_video(source, {**video, "bvid": other}, [])
    db.execute("UPDATE parts SET active=0 WHERE id=?", (other + ":200",))
    video["pages"].append({"cid": 300, "page": 3, "part": "旧版", "duration": 60})
    db.save_video(source, video, [])
    ids = [bvid + ":100", bvid + ":200", other + ":100"]
    db.annotate(ids, {"song_group": "Shared"})
    db.bookmark(ids[0], True)
    expected = {ids[0]: 3}
    for clip_id, count in ((ids[1], 3), (ids[2], 1)):
        db.bookmark(clip_id, True)
        expected[clip_id] = count
        for compact in (False, True):
            if grouped:
                result = db.grouped_clips(bookmarked=True, page_size=1, compact=compact)
                assert result["total"] == 1
            else:
                result = db.clips(q="Shared", bookmarked=True, compact=compact)
                assert result["total"] == len(expected)
            assert {row["id"]: row["part_count"] for row in result["items"]} == expected


def test_multipart_pages_keep_order_and_count_active_siblings_after_overview(db, source, video):
    first, second = "BV0000000001", video["bvid"]
    video["pages"].extend({**video["pages"][0], "page": i, "cid": i * 100} for i in (3, 4))
    for bvid in (second, first):
        db.save_video(source, {**video, "bvid": bvid}, [])
    assert db.overview()["entries"] == 8

    # Change the live counts after the planner has seen two four-part uploads.
    db.execute("UPDATE parts SET active=0 WHERE id=?", (second + ":400",))
    expected = [(first + ":400", 4), (second + ":100", 3), (second + ":200", 3)]
    shared = [first + ":400", second + ":200"]
    db.annotate(shared, {"song_group": "Shared"})
    for (clip_id, _), title in zip(expected, ("Match B", "Match A", "Match C")):
        db.annotate([clip_id], {"display_song_title": title})
        db.bookmark(clip_id, True)
    for compact in (False, True):
        for filters, total in (({"page": 2}, 7), ({"bookmarked": True}, 3)):
            result = db.clips(page_size=3, compact=compact, **filters)
            assert result["total"] == total
            assert [(row["id"], row["part_count"]) for row in result["items"]] == expected
        search = db.clips(q="Match", sort="title", page_size=3, compact=compact)
        assert search["total"] == 3
        assert [(row["id"], row["part_count"]) for row in search["items"]] == [expected[1], expected[0], expected[2]]
        grouped = db.grouped_clips(page_size=2, bookmarked=True, compact=compact)
        assert [group["clip_ids"] for group in grouped["groups"]] == [shared, [second + ":100"]]
        assert [(row["id"], row["part_count"]) for row in grouped["items"]] == [expected[0], expected[2], expected[1]]


def test_source_page_totals_only_filter_by_bookmarks_when_requested(db, source, video):
    db.save_video(source, video, [])
    db.bookmark(video["bvid"] + ":200", True)
    for bookmarked, total in ((False, 2), (True, 1)):
        filters = dict(source_id=source["id"], bookmarked=bookmarked, page_size=1)
        first = db.clips(**filters)
        assert first["total"] == total
        assert first["items"][0]["bookmarked"] == bookmarked
        assert db.clips(**filters, page=3)["total"] == total


def test_source_filter_uses_current_memberships_between_overviews(db, source, video):
    other = db.source(2)
    db.save_video(source, video, [])
    video["staff"] = [{"mid": int(other["uid"]), "name": other["display_name"]}]
    shared = {**video, "bvid": "BV0000000001"}
    db.save_video(other, shared, [])
    db.save_video(other, {**video, "bvid": "BV0000000002"}, [])
    filters = {"source_id": source["id"]}
    assert db.overview(compact=True)["submissions"] == 3
    assert db.clips(**filters)["total"] == 2

    db.save_video(source, shared, [])
    expected = [f"{bvid}:{cid}" for bvid in (shared["bvid"], video["bvid"]) for cid in (100, 200)]
    assert [row["id"] for row in db.clips(**filters)["items"]] == expected
    assert [row["id"] for row in db.playback_queue(**filters)] == expected
    with db.export_rows("json", status="all", **filters) as rows:
        assert [(row["id"], row["part_count"]) for row in rows] == [(clip_id, 2) for clip_id in expected]

    # Only one song from each upload matches, including the newly shared upload.
    query = dict(**filters, uploader=source["uid"], q="月亮")
    for grouped, browse in ((False, db.clips), (True, db.grouped_clips)):
        with db.export_rows("json", grouped=grouped, **query) as rows:
            exported = list(rows)
        assert exported == browse(**query)["items"]
        assert [row["part_count"] for row in exported] == [2, 2]


def test_detailed_clip_responses_preserve_restored_metadata(settings, video):
    with TestClient(create_app(settings, scan_on_start=False)) as client:
        db = client.app.state.db
        db.save_video(db.source(1), video, ["翻唱"])
        backup = export_backup(db)
        metadata = {"details": "来源 🎵", "history": [{"_saved_at": "2026-01-01", "id": 2**53 + 1}]}
        backup["tables"]["videos"][0]["provenance"] = json.dumps(metadata)
        restore_backup(db, backup)
        for grouped in (False, True):
            page = client.get("/api/clips", params={"grouped": grouped}).json()
            assert [item["provenance"] for item in page["items"]] == [metadata, metadata]
        clip_id = video["bvid"] + ":100"
        path = "/api/clips/" + clip_id
        client.headers["X-Farida-Token"] = client.get("/api/session").json()["token"]
        assert client.get(path).json()["provenance"] == metadata
        renamed = client.patch(path + "/annotation", json={"display_song_title": "新歌名"})
        assert renamed.json()["provenance"] == metadata
        assert client.post(path + "/automatic-title").json()["provenance"] == metadata
        assert client.put("/api/player-state", json={"clip_ids": [clip_id]}).status_code == 200
        assert client.get("/api/player-state").json()["items"][0]["provenance"] == metadata


@pytest.mark.parametrize("grouped", [False, True])
def test_compact_catalog_matches_full_page_for_sort_filter_and_group(settings, video, grouped):
    with TestClient(create_app(settings, scan_on_start=False)) as client:
        db = client.app.state.db
        source = db.source(1)
        db.save_video(source, video, ["翻唱"])
        newer = deepcopy(video)
        newer["bvid"] = "BV0000000001"
        newer["pubdate"] += 10
        db.save_video(source, newer, ["翻唱"])
        credited = video["bvid"] + ":100"
        ids = [credited, newer["bvid"] + ":100"]
        db.annotate(ids, {"song_group": "同一首歌", "notes": "detail only"})
        for clip_id in ids:
            db.bookmark(clip_id, True)
        db.execute("UPDATE videos SET availability_status='unavailable' WHERE bvid=?", (newer["bvid"],))
        db.execute("INSERT INTO curated_songs VALUES(6,1,'曲名','歌手','中','翻唱',?,'2026-01-01')",
                   (video["bvid"],))

        for sort in ("newest", "oldest", "uploader", "uploader_desc", "title", "title_desc", "discovered"):
            for extra in ({}, {"bookmarked": True, "q": "同一首歌", "source_id": 1},
                          {"q": f'https://www.bilibili.com/video/{video["bvid"]}/?p=2'},
                          {"page": 2, "page_size": 1}):
                query = {"grouped": grouped, "sort": sort, **extra}
                full = client.get("/api/clips", params=query).json()
                compact = client.get("/api/clips", params={**query, "compact": True}).json()
                assert compact["items"] == [{k: row[k] for k in BROWSE_FIELDS} for row in full["items"]]
                assert {k: v for k, v in compact.items() if k != "items"} == {
                    k: v for k, v in full.items() if k != "items"
                }
        compact = client.get("/api/clips", params={"grouped": grouped, "compact": True}).json()
        by_id = {row["id"]: row for row in compact["items"]}
        assert by_id[credited]["has_curated_credit"] == 1 and by_id[credited]["part_count"] == 2
        assert by_id[ids[1]]["playback_url"] is None
        detail = client.get("/api/clips/" + credited).json()
        assert detail["notes"] == "detail only" and detail["tags"] == ["翻唱"]
        exported = client.get("/api/export", params={"format": "json", "compact": True}).json()
        assert next(row for row in exported if row["id"] == credited)["notes"] == "detail only"


def test_flat_search_counts_full_partial_empty_and_out_of_range_pages(db, source, video, monkeypatch):
    db.save_video(source, video, [])
    second_bvid = "BV0000000001"
    db.save_video(source, {**video, "bvid": second_bvid}, ["翻唱"])
    archived_bvid = "BV0000000002"
    db.save_video(source, {**video, "bvid": archived_bvid}, ["已归档"])
    db.execute("UPDATE parts SET active=0 WHERE video_bvid=?", (archived_bvid,))
    clip_ids = [f"{bvid}:{cid}" for bvid in (second_bvid, video["bvid"]) for cid in (100, 200)]
    connect = db.connect
    statements, search_inputs = [], []

    @contextmanager
    def trace_reads():
        with connect() as con:
            def counted_search(text, tags, query):
                search_inputs.append((text, tags))
                return catalog_matches(text, tags, query)

            con.create_function("catalog_matches", 3, counted_search, deterministic=True)
            con.set_trace_callback(statements.append)
            yield con

    monkeypatch.setattr(db, "connect", trace_reads)
    for query, page, size, matches, calls in [
        ("法里達", 1, 3, clip_ids, 4),  # Full page with more results
        ("法里達", 2, 2, clip_ids, 4),  # Exactly full final page
        ("法里達", 2, 3, clip_ids, 4),  # Partial final page
        ("法里達", 3, 3, clip_ids, 4),  # Empty page beyond matching results
        ("月亮", 2, 1, clip_ids[::2], 4),  # Nonmatches also need just one normalization
        ("not found", 1, 3, [], 4),
        ("not found", 3, 3, [], 4),
        ("", 1, 5, clip_ids, 0),
        ("  ", 2, 3, clip_ids, 0),
        (second_bvid, 1, 3, clip_ids[:2], 0),
    ]:
        statements.clear()
        search_inputs.clear()
        result = db.clips(q=query, page=page, page_size=size, compact=True)
        assert [item["id"] for item in result["items"]] == matches[(page - 1) * size:page * size]
        assert result["total"] == len(matches)
        assert len(search_inputs) == len(set(search_inputs)) == calls, (query, page, size)
        if calls == 0:
            # Each non-text example fits on a partial page and needs no separate count.
            assert sum(sql.lstrip().upper().startswith(("SELECT", "WITH")) for sql in statements) == 1


def test_catalog_search_matches_the_entire_title_literally(db, source, video):
    db.save_video(source, video, [])
    clip_id = video["bvid"] + ":100"
    db.annotate([clip_id], {"display_song_title": "Intro\x00Encore 100%_mix"})

    for query, expected in [
        ("ENCORE", [clip_id]), ("\x00", [clip_id]), ("Intro\x00unrelated", []),
        ("１００％＿", [clip_id]), ("100xxmix", []),
    ]:
        assert [row["id"] for row in db.clips(q=query)["items"]] == expected
        assert [row["id"] for row in db.playback_queue(q=query)] == expected


def track_normalization(monkeypatch):
    calls = []

    def counted(value):
        calls.append(value)
        return normalize(value)

    monkeypatch.setattr("farida.db.normalize", counted)
    return calls


def test_uploader_sort_reuses_names_across_recordings(db, source, video, monkeypatch):
    names = ["Ｂ组", "a组", "Ｂ组"]
    for index, name in enumerate(names):
        owner = {**video["owner"], "name": name}
        db.save_video(source, {**video, "bvid": f"BV{index:010d}", "owner": owner}, [])
    db.overview(compact=True)
    calls = track_normalization(monkeypatch)
    for sort, order in (("uploader", [1, 0, 2]), ("uploader_desc", [0, 2, 1])):
        calls.clear()
        queue = db.playback_queue(sort=sort)
        assert [row["id"] for row in queue] == [f"BV{i:010d}:{cid}" for i in order for cid in (100, 200)]
        assert sorted(calls) == sorted(set(names))


def test_grouped_title_sort_normalizes_each_recording_once(db, source, video, monkeypatch):
    db.save_video(source, video, [])
    first, second = video["bvid"] + ":100", video["bvid"] + ":200"
    db.annotate([first], {"display_song_title": "Ｂ曲"})
    db.annotate([second], {"display_song_title": "a曲"})
    calls = track_normalization(monkeypatch)
    for sort, order in (("title", [second, first]), ("title_desc", [first, second])):
        calls.clear()
        page = db.grouped_clips(sort=sort, compact=True)
        assert [row["id"] for row in page["items"]] == order
        assert sorted(calls) == ["a曲", "Ｂ曲"]
        calls.clear()
        assert [row["id"] for row in db.playback_queue(sort=sort, grouped=True)] == order
        assert sorted(calls) == ["a曲", "Ｂ曲"]


def test_literal_han_matches_skip_normalization(monkeypatch):
    def unexpected(value):
        pytest.fail(f"Normalized a literal match: {value}")

    monkeypatch.setattr("farida.db.normalize_performer", unexpected)
    assert catalog_matches("《月亮》", '["翻唱"]', "月亮")
    assert catalog_matches("《月亮》", '["直播翻唱"]', "翻唱")


def test_catalog_search_checks_normalized_aliases_and_decoded_tags():
    assert not catalog_matches("法里達", "[]", "里達")
    assert not catalog_matches("", '["法里達"]', "達")
    assert catalog_matches("", json.dumps(["法里達"]), "法里达")
    assert not catalog_matches("", '["月","亮"]', '月","亮')


def test_catalog_search_reuses_only_the_last_tag_list_per_connection(db, monkeypatch):
    decoded = []

    def count_tags(raw):
        decoded.append(raw)
        return normalized_tags(raw)

    monkeypatch.setattr("farida.db.normalized_tags", count_tags)
    # Escaped characters require decoding even for exact matches.
    first, second = json.dumps(["Ｆａｒｉｄａ", "月亮"]), json.dumps(["太阳"])
    sql = "SELECT catalog_matches(?, ?, ?)"
    with db.connect() as con:
        assert con.execute(sql, ("月亮", first, "月亮")).fetchone()[0]
        assert not con.execute(sql, ("", "[]", "月亮")).fetchone()[0]
        assert not decoded
        assert con.execute(sql, ("第一首", first, "法里达")).fetchone()[0]
        assert not con.execute(sql, ("第二首", first, "太阳")).fetchone()[0]
        assert con.execute(sql, ("第三首", second, "太阳")).fetchone()[0]
        assert not con.execute(sql, ("第四首", first, "太阳")).fetchone()[0]
        assert decoded == [first, second, first]
    with db.connect() as con:
        assert con.execute(sql, ("", first, "月亮")).fetchone()[0]
    assert decoded == [first, second, first, first]


def test_search_matches_readable_tag_names_after_restore(db, source, video):
    db.save_video(source, video, [])
    backup = export_backup(db)
    backup["tables"]["videos"][0]["tags"] = json.dumps(['声楽🎵', 'A"B', r"C\D", "前\x00後", "尾\ud800音"])
    restore_backup(db, backup)
    ids = {video["bvid"] + suffix for suffix in (":100", ":200")}
    for query in ('声楽🎵', 'a"b', r"c\d", "前\x00後", "尾", "音", r"\u58f0"):
        expected = set() if query == r"\u58f0" else ids
        assert {row["id"] for row in db.clips(q=query, compact=True)["items"]} == expected
        assert {row["id"] for row in db.grouped_clips(q=query, compact=True)["items"]} == expected
        assert {row["id"] for row in db.playback_queue(q=query)} == expected


def test_flat_catalog_returns_filtered_total_when_page_offset_exceeds_sqlite_integer(settings, video):
    # The page number fits in a signed 64-bit integer, but its two-song offset does not.
    page = 2**62 + 1
    with TestClient(create_app(settings, scan_on_start=False)) as client:
        db = client.app.state.db
        db.save_video(db.source(1), video, [])
        db.bookmark(video["bvid"] + ":100", True)
        for filters, total in [({}, 2), ({"compact": True, "q": video["bvid"], "bookmarked": True}, 1)]:
            response = client.get("/api/clips", params={"page": page, "page_size": 2, **filters})
            assert response.status_code == 200
            assert response.json() == {"items": [], "page": page, "page_size": 2, "total": total}


@pytest.mark.parametrize(("sort", "order"), [("newest", [4, 1, 2, 3]), ("oldest", [1, 2, 3, 4])])
def test_date_pages_keep_multipart_uploads_in_order_across_tied_dates(db, source, video, sort, order):
    for index in (2, 3, 1, 4):
        upload = {**video, "bvid": f"BV{index:010d}", "pubdate": video["pubdate"] + (10 if index == 4 else 0)}
        db.save_video(source, upload, [])

    expected = [f"BV{index:010d}:{cid}" for index in order for cid in (100, 200)]
    for page in range(1, 5):
        result = db.clips(status="all", sort=sort, page=page, page_size=3, compact=True)
        assert result["total"] == len(expected)
        assert [row["id"] for row in result["items"]] == expected[(page - 1) * 3:page * 3]


@pytest.mark.parametrize("sort", ["newest", "oldest"])
def test_date_window_pages_keep_tied_uploads_and_respect_extra_filters(db, source, video, sort):
    for index, seconds in enumerate((-1, 0, 0, 1)):
        db.save_video(source, {**video, "bvid": f"BV{index:010d}", "pubdate": video["pubdate"] + seconds}, [])
    ids = [f"BV{index:010d}:{cid}" for index in (1, 2) for cid in (100, 200)]
    db.bookmark(ids[-1], True)
    assert db.overview()["included"] == 8
    window = dict(after=datetime.fromtimestamp(video["pubdate"], timezone.utc),
                  before=datetime.fromtimestamp(video["pubdate"] + 1, timezone.utc),
                  before_exclusive=True, sort=sort, page_size=3, compact=True)
    first = db.clips(**window)
    second = db.clips(**window, page=2)
    assert first["total"] == second["total"] == 4
    assert [row["id"] for row in first["items"] + second["items"]] == ids
    assert [row["id"] for row in db.clips(**window, bookmarked=True)["items"]] == [ids[-1]]
    assert db.clips(**window, source_id=0)["total"] == 0


def test_date_pages_use_current_status_between_overviews(db, source, video):
    db.save_video(source, video, [])
    first, second = [f'{video["bvid"]}:{part["cid"]}' for part in video["pages"]]
    assert db.overview(compact=True)["included"] == 2
    db.annotate([first], {"inclusion_status": "excluded"})
    for sort in ("newest", "oldest"):
        page = db.clips(sort=sort, page_size=1)
        assert page["total"] == 1 and page["items"][0]["id"] == second
        assert db.clips(sort=sort, page_size=1, page=2)["items"] == []
    db.annotate([second], {"inclusion_status": "excluded"})
    assert db.overview()["excluded"] == 2
    db.annotate([first], {"inclusion_status": "included"})
    assert [row["id"] for row in db.clips(status="excluded")["items"]] == [second]


@pytest.mark.parametrize("bookmarked", [False, True])
def test_restored_clips_with_tied_part_numbers_keep_the_same_page_order(db, source, video, bookmarked):
    pages = [*video["pages"], {**video["pages"][0], "cid": 300, "page": 3}]
    db.save_video(source, {**video, "pages": pages}, [])
    ids = [f'{video["bvid"]}:{part["cid"]}' for part in pages]
    for clip_id in ids:
        db.bookmark(clip_id, True)
    backup = export_backup(db)
    parts = backup["tables"]["parts"]
    parts.reverse()
    for part in parts:
        part["part_number"] = 1
    backup["tables"]["annotations"] = [a for a in backup["tables"]["annotations"] if a["clip_id"] != ids[2]]
    restore_backup(db, backup)

    # A full page needs a separate count, which must also exclude the unannotated part.
    for status in ("all", "included"):
        assert db.clips(status=status, page_size=1)["total"] == 2

    filters = {"status": "all", "bookmarked": bookmarked}
    for compact in (False, True):
        whole = db.clips(**filters, compact=compact)
        whole_ids = [row["id"] for row in whole["items"]]
        assert whole_ids == ids[:2]
        for page_number, clip_id in enumerate(whole_ids, 1):
            page = db.clips(**filters, compact=compact, page=page_number, page_size=1)
            assert page["total"] == 2
            assert [row["id"] for row in page["items"]] == [clip_id]


@pytest.mark.parametrize(("query", "page_number", "cid"), [("", 1, 100), ("", 2, 200), ("法里達", 1, 100)])
def test_flat_count_and_page_share_a_snapshot_during_a_collection_write(db, source, video, monkeypatch,
                                                                       query, page_number, cid):
    db.save_video(source, video, [])
    connect = db.connect
    writes = []

    @contextmanager
    def update_between_reads():
        with connect() as reader:
            reads = 0

            def archive_parts():
                with connect() as writer:
                    writes.append(writer.execute("UPDATE parts SET active=0").rowcount)

            def archive_during_search(text, tags, query):
                if not writes:
                    archive_parts()
                return catalog_matches(text, tags, query)

            def track(sql):
                nonlocal reads
                if not sql.lstrip().upper().startswith("SELECT"):
                    return
                reads += 1
                if reads == 2:
                    archive_parts()

            if query:
                reader.create_function("catalog_matches", 3, archive_during_search, deterministic=True)
            else:
                reader.set_trace_callback(track)
            yield reader

    monkeypatch.setattr(db, "connect", update_between_reads)
    page = db.clips(q=query, page=page_number, page_size=1)
    assert [(item["id"], item["active"]) for item in page["items"]] == [(f'{video["bvid"]}:{cid}', 1)]
    assert page["total"] == 2
    assert writes == [2]
    with connect() as con:
        assert con.execute("SELECT SUM(active) FROM parts").fetchone()[0] == 0
