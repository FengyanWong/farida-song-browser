import sqlite3
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from copy import deepcopy
from threading import Barrier
from unittest.mock import patch

import pytest
from fastapi.testclient import TestClient

from farida import classifier
from farida.app import create_app
from farida.backup import export_backup, restore_backup
from farida.classifier import classify
from farida.db import Database, utc_timestamp
from farida.metadata import decode_metadata


def test_utc_timestamp_validates_and_preserves_fractional_precision():
    clock = "2024-02-29T12:34:56"
    assert utc_timestamp(clock + ".123400+00:00") == clock + ".123400+00:00"
    assert utc_timestamp(clock + ".000000+00:00") == clock + "+00:00"
    assert utc_timestamp(clock + ",123400+00:00") == clock + ".123400+00:00"
    assert utc_timestamp("2024-02-29T24:00:00.123400+00:00") is None
    assert utc_timestamp("2024-02-29 12:34:56,123456700Z") == "2024-02-29T12:34:56.1234567+00:00"
    assert utc_timestamp("2024-02-29T12:34:56.1-00:00") == "2024-02-29T12:34:56.100000+00:00"
    assert utc_timestamp("2023-02-29T12:34:56+00:00") is None


def test_default_sources_and_pending_identity(db):
    assert {s["uid"] for s in db.sources() if s["source_type"]=="uploader"} == {"394803911","210887872","290566607","475349220"}
    assert all(s["verification_status"]=="pending" for s in db.sources())
    discovery=next(s for s in db.sources() if s['source_type'] == 'search')
    assert discovery["required_tags"] == ["法里达","直播切片"]


def test_repeat_scan_and_cross_source_dedup(db,source,video):
    db.save_video(source,video,["法里达","翻唱"])
    db.save_video(source,video,["法里达","翻唱"])
    collection=db.add_source("歌单","https://space.bilibili.com/290566607/favlist?fid=123")
    db.save_video(collection,video,["法里达","翻唱"])
    assert db.overview()["submissions"]==1
    assert db.overview()["entries"]==2
    assert len(db.clip("BV1br4y1R7BP:100")["sources"])==2
    assert db.clip("BV1br4y1R7BP:100")["uploader_uid"]=="394803911"


def test_detail_reads_all_source_and_curated_credit_from_one_snapshot(db, source, video, monkeypatch):
    db.save_video(source, video, [])
    collection = db.add_source("旧收藏夹", "https://space.bilibili.com/123/favlist?fid=456")
    db.save_video(collection, video, [])
    curated = next(s for s in db.sources() if s["source_type"] == "songlist")
    song = {"id": 1, "bvid": video["bvid"], "song_title": "原始整理曲名", "original_artist": "演唱者", "language": "国语", "style": ""}
    db.save_songlist(curated, [song])
    clip_id = video["bvid"] + ":100"
    old = db.clip(clip_id)
    assert {row["id"] for row in old["sources"]} == {source["id"], collection["id"]}
    assert old["has_curated_credit"] and old["songlist_credits"][0]["song_title"] == song["song_title"]

    snapshot = export_backup(db)
    tables = snapshot["tables"]
    next(row for row in tables["annotations"] if row["clip_id"] == clip_id)["display_song_title"] = "恢复的曲名"
    tables["memberships"] = [row for row in tables["memberships"] if row["source_id"] != collection["id"]]
    tables["curated_songs"] = []
    other = Database(db.path)
    connect = db.connect
    restored, failures, reads = [], [], []

    @contextmanager
    def restore_between_detail_queries():
        reads.append(True)
        with connect() as con:
            def trace(sql):
                if sql.startswith("SELECT s.id,s.display_name") and not restored:
                    try:
                        restored.append(restore_backup(other, snapshot))
                    except Exception as exc:
                        failures.append(exc)
            con.set_trace_callback(trace)
            yield con
    with monkeypatch.context() as patch:
        patch.setattr(db, "connect", restore_between_detail_queries)
        result = db.clip(clip_id)
    assert restored and not failures and len(reads) == 1
    assert result == old
    current = db.clip(clip_id)
    assert current["display_song_title"] == "恢复的曲名" and not current["has_curated_credit"]
    assert [row["id"] for row in current["sources"]] == [source["id"]] and current["songlist_credits"] == []


def test_annotation_response_describes_its_own_save(settings, video, monkeypatch):
    with TestClient(create_app(settings, scan_on_start=False)) as client:
        db = client.app.state.db
        db.save_video(db.source(1), video, [])
        clip_id = video["bvid"] + ":100"
        url = "/api/clips/" + clip_id
        client.headers["X-Farida-Token"] = client.get("/api/session").json()["token"]
        connect = db.connect
        second = Database(db.path)
        writes = []

        @contextmanager
        def edit_after_first_commit():
            with connect() as con:
                yield con
            if not writes:
                second.annotate([clip_id], {"notes": "second edit"})
                writes.append(clip_id)

        with monkeypatch.context() as patch:
            patch.setattr(db, "connect", edit_after_first_commit)
            response = client.patch(url + "/annotation", json={"notes": "first edit"})
        assert response.status_code == 200 and response.json()["notes"] == "first edit"
        assert writes == [clip_id] and client.get(url).json()["notes"] == "second edit"


def test_bookmarks_update_archived_annotated_parts_and_return_404_for_unknown_parts(settings, video, monkeypatch):
    with TestClient(create_app(settings, scan_on_start=False)) as client:
        db = client.app.state.db
        db.save_video(db.source(1), video, [])
        clip_id = video["bvid"] + ":100"
        db.annotate([clip_id], {"notes": "个人备注"})
        db.execute("UPDATE parts SET active=0 WHERE id=?", (clip_id,))
        client.headers["X-Farida-Token"] = client.get("/api/session").json()["token"]
        url = "/api/clips/" + clip_id + "/bookmark"
        monkeypatch.setattr(db, "clip", lambda *args: pytest.fail("Bookmark must not load clip metadata"))
        for value in (True, True, False):
            response = client.patch(url, json={"bookmarked": value})
            assert response.status_code == 200 and response.json() == {"bookmarked": value}
            assert db.one("SELECT bookmarked,notes FROM user_state WHERE clip_id=?", (clip_id,)) == {
                "bookmarked": int(value), "notes": "个人备注"}
        assert client.patch("/api/clips/missing/bookmark", json={"bookmarked": True}).status_code == 404
        db.execute("DELETE FROM annotations WHERE clip_id=?", (clip_id,))
        assert client.patch(url, json={"bookmarked": True}).status_code == 404
        assert db.one("SELECT bookmarked,notes FROM user_state WHERE clip_id=?", (clip_id,)) == {
            "bookmarked": 0, "notes": "个人备注"}


def test_bookmark_and_note_writes_commute_and_failed_update_rolls_back(db, source, video):
    db.save_video(source, video, [])
    clip_id = video["bvid"] + ":100"
    barrier = Barrier(2)

    def save(bookmark):
        writer = Database(db.path)
        barrier.wait(timeout=5)
        if bookmark:
            writer.bookmark(clip_id, True)
        else:
            writer.annotate([clip_id], {"notes": "同时保存的备注"})

    with ThreadPoolExecutor(max_workers=2) as pool:
        list(pool.map(save, (True, False)))
    db.execute("CREATE TRIGGER reject_bookmark BEFORE UPDATE OF bookmarked ON user_state "
               "BEGIN SELECT RAISE(ABORT,'fixture rollback'); END")
    with pytest.raises(sqlite3.IntegrityError, match="fixture rollback"):
        db.bookmark(clip_id, False)
    assert db.one("SELECT bookmarked,notes FROM user_state WHERE clip_id=?", (clip_id,)) == {
        "bookmarked": 1, "notes": "同时保存的备注"}


def test_cid_mapping_and_manual_overrides_survive(db,source,video):
    db.save_video(source,video,["法里达","翻唱"])
    identity=video["bvid"]+":100"
    db.annotate([identity],{"display_song_title":"My custom title","inclusion_status":"excluded","song_group":"Group","notes":"keep me"})
    db.bookmark(identity,True)
    video["pages"].reverse()
    for number,part in enumerate(video["pages"],1):part["page"]=number
    db.save_video(source,video,["法里达","翻唱"])
    row=db.clip(identity)
    assert row["playback_url"].endswith("?p=2")
    assert row["display_song_title"]=="My custom title"
    assert row["inclusion_status"]=="excluded"
    assert row["song_group"]=="Group" and row["notes"]=="keep me" and row["bookmarked"]==1
    assert db.clip(video["bvid"]+":200")["playback_url"].endswith("?p=1")


def test_refresh_writes_only_changed_annotations(db, source, video):
    db.save_video(source, video, [])
    manual, automatic = [f"{video['bvid']}:{part['cid']}" for part in video["pages"]]
    db.annotate([manual], {"display_song_title": "My title"})
    version = db.clip(automatic)["classification_version"]
    db.execute("UPDATE annotations SET classification_version='rules-1' WHERE clip_id=?", (automatic,))
    db.execute("CREATE TABLE annotation_updates (clip_id TEXT)")
    db.execute("""CREATE TRIGGER track_annotations AFTER UPDATE ON annotations BEGIN
                  INSERT INTO annotation_updates VALUES (NEW.clip_id); END""")

    video["pages"][0]["part"] = "《New caption for my title》"
    db.save_video(source, video, [])
    assert db.clip(manual)["display_song_title"] == "My title"
    assert db.clip(automatic)["classification_version"] == version
    video["pages"][1]["part"] = "《Encore》"
    db.save_video(source, video, [])
    db.save_video(source, video, [])
    assert db.clip(automatic)["display_song_title"] == "Encore"
    assert db.all("SELECT clip_id FROM annotation_updates") == [{"clip_id": automatic}] * 2


def test_refresh_updates_only_changed_or_returning_parts(db, source, video):
    video["pages"][0]["duration"] = None
    db.save_video(source, video, [])
    db.execute("CREATE TABLE part_changes (cid TEXT, active INTEGER)")
    db.execute("""CREATE TRIGGER track_parts AFTER UPDATE ON parts BEGIN
                  INSERT INTO part_changes VALUES (NEW.cid, NEW.active); END""")
    shortened = {**video, "pages": video["pages"][:1]}
    clip_id = video["bvid"] + ":200"
    db.save_video(source, shortened, [])
    assert db.clip(clip_id)["playback_url"] is None
    assert db.overview()["entries"] == 1
    db.save_video(source, shortened, [])
    db.save_video(source, video, [])
    assert db.clip(clip_id)["playback_url"].endswith("?p=2")
    for duration in (0, None):
        video["pages"][0]["duration"] = duration
        db.save_video(source, video, [])
        assert db.clip(video["bvid"] + ":100")["duration_seconds"] == duration
    assert db.all("SELECT cid,active FROM part_changes ORDER BY rowid") == [
        {"cid": "200", "active": 0}, {"cid": "200", "active": 1},
        {"cid": "100", "active": 1}, {"cid": "100", "active": 1}]


@pytest.mark.parametrize("query,expected",[("月亮",1),("夜に",1),("ＦＡＲＩＤＡ",2),("离落",2),("' OR 1=1 --",0),("%",0),("_",0)])
def test_unicode_parameterized_substring_search(db,source,video,query,expected):
    db.save_video(source,video,["法里达","直播切片"])
    assert db.clips(q=query)["total"]==expected


@pytest.mark.parametrize("performer", ["Fareeda", "法里達", "法里达", "Farida"])
def test_performer_aliases_find_original_spelling(db, source, video, performer):
    video["title"] = f"{performer} 直播翻唱"
    db.save_video(source, video, [])
    for query in ("ＦＡＲＥＥＤＡ", "Farida", "法里达", "法里達"):
        assert db.clips(q=query, status="all")["total"] == 2


@pytest.mark.parametrize("performer", ["Ｆａｒｅｅｄａ", "法里達", "Farida", "法里达"])
def test_performer_spellings_identify_singing_but_discovery_still_requires_both_tags(video, source, performer):
    video.update(title=f"{performer} 翻唱《团圆》", desc="", pages=video["pages"][:1])
    assert classify(video, video["pages"][0], [], source)[1] == "included"
    discovery = {**source, "source_type": "search", "required_tags": ["法里达", "直播切片"]}
    assert classify(video, video["pages"][0], ["直播切片"], discovery)[1] == "needs_review"
    assert classify(video, video["pages"][0], ["法里达", "直播切片"], discovery)[1] == "included"
    video["title"] = f"{performer} 聊天"
    assert classify(video, video["pages"][0], [], source)[1] == "excluded"


def test_latin_spaces_punctuation_and_sort_entire_set(db,source,video):
    for index,title in enumerate(["Zulu","Ain't No Sunshine","Abba"],1):
        sample=deepcopy(video);sample["bvid"]=f"BV{index:010d}";sample["pages"]=sample["pages"][:1]
        sample["title"]=f"法里达翻唱《{title}》";sample["pubdate"]+=index*86400
        db.save_video(source,sample,[])
    assert db.clips(q="ain't no")["total"]==1
    assert db.clips(sort="title",page_size=1)["items"][0]["display_song_title"]=="Abba"
    assert db.clips(sort="title_desc",page_size=1)["items"][0]["display_song_title"]=="Zulu"
    assert db.clips(sort="oldest",page=2,page_size=1)["items"][0]["video_bvid"]=="BV0000000002"
    assert db.clips(after="2023-11-17")["total"]==1


@pytest.mark.parametrize("aid,expected", [
    ({"id": 123}, None), (2**63, None), (str(2**63), None),
    (True, None), (123, 123), ("000123", 123), (str(2**63 - 1), 2**63 - 1),
])
def test_optional_numeric_video_id_preserves_bv_playback(db, source, video, aid, expected):
    video["aid"] = aid
    db.save_video(source, video, [])
    bvid = video["bvid"]
    assert db.one("SELECT aid FROM videos WHERE bvid=?", (bvid,)) == {"aid": expected}
    assert db.clip(bvid + ":100")["playback_url"] == f"https://www.bilibili.com/video/{bvid}/?p=1"


def test_missing_stats_and_scope(db,source,video):
    db.save_video(source,video,[])
    row=db.clip(video["bvid"]+":100")
    assert row["statistics"]["coin"] is None and row["statistics"]["favorite"] is None
    assert row["statistics"]["view"]==42 and row["stats_scope"]=="submission"
    assert row["stats_fetched_at"] and "details" in row["provenance"]


def test_identity_and_persistence(db,source,video,settings):
    db.save_video(source,video,[])
    db.bookmark(video["bvid"]+":100",True)
    restarted=Database(settings.db_path);restarted.initialize()
    assert restarted.clips(bookmarked=True)["total"]==1
    bad=deepcopy(video);bad["owner"]["mid"]=1
    with pytest.raises(ValueError):restarted.save_video(source,bad,[])
    assert restarted.overview()["entries"]==2


def test_coauthor_membership_preserves_primary_uploader_and_user_data(db, source, video):
    coauthor = db.source(2)
    video['staff'] = [{'mid': int(coauthor['uid']), 'name': 'CLANNADOR', 'title': '导演'}]
    db.save_video(source, video, ['法里达', '翻唱'])
    clip_id = video['bvid'] + ':100'
    db.bookmark(clip_id, True)
    db.annotate([clip_id], {'display_song_title': '我的曲名'})
    original = db.one('SELECT * FROM videos WHERE bvid=?', (video['bvid'],))
    db.reuse_video(coauthor, original)
    clip = db.clip(clip_id)
    assert clip['uploader_uid'] == source['uid']
    assert clip['uploader_name'] == video['owner']['name']
    assert len(clip['sources']) == 2 and db.overview()['submissions'] == 1
    assert clip['bookmarked'] and clip['display_song_title'] == '我的曲名'
    assert clip['fetched_at'] == original['fetched_at']


@pytest.mark.parametrize('staff', [None, {'mid': 394803911}, ['394803911'], [{'name': '离落'}], [{'mid': 1}], [{'mid': True}]])
def test_union_flag_or_name_alone_cannot_verify_uploader(db, source, video, staff):
    video['owner'] = {'mid': 123, 'name': '另一位 UP 主'}
    video.update(staff=staff, is_union_video=1)
    with pytest.raises(ValueError):
        db.save_video(source, video, ['法里达'])
    assert db.overview()['submissions'] == 0


@pytest.mark.parametrize("change", ["unmark", "retarget", "remove_membership", "unverify"])
def test_reclassification_uses_current_collection_and_curated_evidence(db, video, change):
    collection = db.add_source("歌唱合集", "https://space.bilibili.com/123/lists/456", singing_collection=True)
    db.verified_source(collection["id"], {"uid": "123", "name": "歌唱合集", "method": "fixture"})
    marked = db.source(collection["id"])
    uploader = db.source(1)
    db.verified_source(1, {"uid": uploader["uid"], "name": uploader["display_name"], "method": "fixture"})
    songlist = next(s for s in db.sources() if s["source_type"] == "songlist")
    db.save_songlist(songlist, [{"id": 1, "bvid": video["bvid"], "song_title": "田间", "original_artist": "", "language": "", "style": ""}])
    video.update(title="工作室日常", desc="")
    video["pages"][0]["part"] = "现场记录"
    video["pages"][1]["part"] = "田间"
    plain, curated = [f"{video['bvid']}:{part['cid']}" for part in video["pages"]]
    db.save_video(marked, video, [])
    db.save_video(uploader, video, [])
    assert db.clip(plain)["inclusion_status"] == "included"
    if change == "unmark":
        db.update_source(marked["id"], {"singing_collection": False})
        # A caller can still hold a source dictionary from before the edit.
        db.save_video(marked, video, [])
        assert db.clip(plain)["inclusion_status"] == "needs_review"
    elif change == "retarget":
        db.update_source(marked["id"], {"url": "https://space.bilibili.com/123/lists/999"})
        db.verified_source(marked["id"], {"uid": "123", "name": "另一合集", "method": "fixture"})
    elif change == "remove_membership":
        db.execute("DELETE FROM memberships WHERE source_id=? AND video_bvid=?", (marked["id"], video["bvid"]))
    else:
        db.execute("UPDATE sources SET verification_status='pending' WHERE id=?", (marked["id"],))
    discovery = next(s for s in db.sources() if s["source_type"] == "search")
    db.save_video(discovery, video, [])
    assert db.clip(plain)["inclusion_status"] == "needs_review"
    assert db.clip(curated)["inclusion_status"] == "included" and "CLANNADOR" in db.clip(curated)["classification_reason"]


def test_discovery_only_rechecks_required_tags_once_per_video_refresh(db, video, monkeypatch):
    discovery = next(s for s in db.sources() if s["source_type"] == "search")
    normalize = classifier.normalize
    observed = []

    def count_tag(value):
        if value == "现场录音":
            observed.append(value)
        return normalize(value)

    monkeypatch.setattr(classifier, "normalize", count_tag)
    for tags, status in [(["法里达"], "needs_review"), (["法里达", "直播切片"], "included"), (["直播切片"], "needs_review")]:
        observed.clear()
        db.save_video(discovery, video, [*tags, "现场录音"])
        assert observed == ["现场录音"]
        for part in video["pages"]:
            assert db.clip(f"{video['bvid']}:{part['cid']}")["inclusion_status"] == status


def test_multipart_singing_signals_share_tags_but_keep_caption_evidence_local(db, source, video, monkeypatch):
    video.update(title="法里达 现场记录", desc="")
    video["pages"][0]["part"] = "钢琴弹唱"
    video["pages"][1]["part"] = "聊天"
    video["pages"].append({"cid": 300, "page": 3, "part": "夜に駆ける"})
    normalize = classifier.normalize
    scanned = []

    def record(value):
        if "现场录音" in value:
            scanned.append(value)
        return normalize(value)

    monkeypatch.setattr(classifier, "normalize", record)
    for tags, expected in [(["现场录音"], ["included", "excluded", "needs_review"]),
                           (["现场录音", "ＣＯＶＥＲ"], ["included", "needs_review", "included"])]:
        scanned.clear()
        db.save_video(source, video, tags)
        # The title already credits the performer. Only the shared singing keywords need the tags.
        assert scanned == [" ".join([video["title"], *tags])]
        assert [db.clip(f"{video['bvid']}:{part['cid']}")["inclusion_status"] for part in video["pages"]] == expected


def test_classifier_ambiguity_and_search_tags(video,source):
    talking=deepcopy(video);talking["title"]="法里达 聊天《月亮代表我的心》";talking["pages"]=talking["pages"][:1]
    assert classify(talking,talking["pages"][0],[],source)[1]=="needs_review"
    assert classify(video,video["pages"][1],[],source)[1]=="included"
    other=deepcopy(video);other["title"]="另一个人翻唱";other["desc"]=""
    assert classify(other,other["pages"][1],[],source)[1]=="needs_review"
    discovery={**source,"source_type":"search","required_tags":["法里达","直播切片"]}
    assert classify(video,video["pages"][0],["法里达"],discovery)[1]=="needs_review"
    assert classify(video,video["pages"][0],["法里达","直播切片"],discovery)[1]=="included"


@pytest.mark.parametrize("caption, expected", [
    ("法里达翻唱《Reaction》", "included"),
    ("法里达清唱《反应》", "included"),
    ("法里达翻唱《Reaction》 聊天", "needs_review"),
    ("法里达试玩《打游戏模拟器》", "needs_review"),
    ("法里达《翻唱反应》", "needs_review"),
])
@pytest.mark.parametrize("multipart", [False, True])
def test_quoted_song_titles_in_credited_performances(video, source, caption, expected, multipart):
    if multipart:
        video["title"] = "法里达翻唱与游戏实况合集"
        video["pages"][0]["part"] = caption
    else:
        video["title"] = caption
        video["pages"] = video["pages"][:1]
    assert classify(video, video["pages"][0], [], source)[1] == expected


@pytest.mark.parametrize(("title", "tags", "status"), [
    ("法里达翻唱《Memento》", [], "included"),
    ("Farida: Discovery diary", [], "needs_review"),
    ("法里达", ["现场ＣＯＶＥＲ版"], "included"),
    ("Covered by Farida", [], "included"),
    ("Guitar cover live in Faridabad", [], "needs_review"),
    ("Guitar cover", ["Alfareeda"], "needs_review"),
    ("现场Ｆａｒｉｄａ翻唱", [], "included"),
    ("Acoustic set", ["#Fareeda"], "included"),
    ("Farida acoustic session", [], "included"),
    ("Farida", ["#AcousticCover"], "included"),
    ("Farida", ["#guitarcovers"], "included"),
    ("法里达ＭＥＭＥ剪辑", [], "excluded"),
    ("Farida reactions", [], "excluded"),
])
def test_english_classification_signals_in_titles_and_tags(source, video, title, tags, status):
    part = {**video["pages"][0], "part": ""}
    single = {**video, "title": title, "desc": "", "pages": [part]}
    assert classify(single, part, tags, source)[1] == status


def test_title_override_does_not_freeze_classifier(db,source,video):
    db.save_video(source,video,[])
    db.annotate([video["bvid"]+":100"],{"display_song_title":"Personal"})
    video["title"]="another performer";video["desc"]=""
    db.save_video(source,video,[])
    assert db.clip(video["bvid"]+":100")["inclusion_status"]=="needs_review"


def test_bulk_is_atomic(db,source,video):
    db.save_video(source,video,[])
    with pytest.raises(KeyError):db.annotate([video["bvid"]+":100","missing"],{"inclusion_status":"excluded"})
    assert db.clip(video["bvid"]+":100")["inclusion_status"]=="included"


def test_bulk_review_reads_once_and_returns_conflicts_in_selection_order(db, source, video):
    db.save_video(source, video, [])
    first, second = (video["bvid"] + suffix for suffix in (":100", ":200"))
    ids = ["missing-z", second, first, "missing-a"]
    expected = dict.fromkeys(ids, "included")
    expected[second] = "excluded"
    statements = []
    with db.connect() as con:
        con.set_trace_callback(statements.append)
        conflicts = db._write_annotations(con, ids, {"inclusion_status": "needs_review"}, expected_statuses=expected)
    assert sum(sql.lstrip().upper().startswith("SELECT") for sql in statements) == 1
    assert conflicts == ["missing-z", second, "missing-a"]
    assert db.clip(first)["inclusion_status"] == "needs_review"
    assert db.clip(second)["inclusion_status"] == "included"


def test_bulk_review_preserves_each_clips_manual_fields(db, source, video):
    video["pages"].append({"cid": 300, "page": 3, "part": "第三首", "duration": 60})
    db.save_video(source, video, [])
    ids = [f"{video['bvid']}:{part['cid']}" for part in video["pages"]]
    db.annotate([ids[1]], {"display_song_title": "手动歌名"})
    db.annotate(ids, {"inclusion_status": "excluded"})
    clips = [db.clip(clip_id) for clip_id in ids]
    assert [clip["manual_fields"] for clip in clips] == [
        ["inclusion_status"], ["display_song_title", "inclusion_status"], ["inclusion_status"]]
    assert all(clip["classification_reason"] == "用户手动确认" for clip in clips)
    assert clips[1]["display_song_title"] == "手动歌名"


def test_multipart_refresh_reuses_manual_fields_but_keeps_each_decision(db, source, video):
    db.save_video(source, video, [])
    first, second = (video["bvid"] + suffix for suffix in (":100", ":200"))
    db.annotate([first, second], {"inclusion_status": "excluded"})
    db.annotate([second], {"inclusion_status": "needs_review"})
    video["pages"][0]["part"] = "新歌名"
    with patch("farida.db.decode_metadata", wraps=decode_metadata) as decode:
        db.save_video(source, video, [])
        decode.assert_called_once_with('["inclusion_status"]')
    assert db.clip(first)["display_song_title"] == "新歌名"
    assert db.clip(first)["inclusion_status"] == "excluded"
    assert db.clip(second)["inclusion_status"] == "needs_review"


def test_multipart_parent_song_does_not_replace_other_parts(db,source,video):
    video['title']='法里达《月亮代表我的心》'
    db.save_video(source,video,[])
    clip=db.clip(video['bvid']+':200')
    assert clip['inclusion_status']=='included'
    assert clip['display_song_title']=='夜に駆ける'


@pytest.mark.parametrize("name", ["Ｆａｒｅｅｄａ", "法里达", "法里達"])
def test_song_named_after_performer_needs_a_separate_credit(db, source, video, name):
    video.update(title=f"现场翻唱《{name}》", pages=video["pages"][:1])
    for desc, tags, status in [("", [], "needs_review"), ("演唱：法里達", [], "included"),
                               ("", ["Farida"], "included")]:
        video["desc"] = desc
        db.save_video(source, video, tags)
        clip = db.clip(video["bvid"] + ":100")
        assert (clip["display_song_title"], clip["inclusion_status"]) == (name, status)


@pytest.mark.parametrize("credit", ["法里達", "Ｆａｒｅｅｄａ"])
def test_multipart_performer_credit_applies_only_to_the_named_part(db, source, video, credit):
    video.update(title="嘉宾音乐会实录：《法里达》等曲目", desc="")
    video["pages"][0]["part"] = f"{credit} 翻唱《月亮》"
    video["pages"][1]["part"] = "另一位歌手 翻唱《法里达》"
    db.save_video(source, video, [])

    first = db.clip(f"{video['bvid']}:100")
    other = db.clip(f"{video['bvid']}:200")
    assert (first["display_song_title"], first["inclusion_status"]) == ("月亮", "included")
    assert (other["display_song_title"], other["inclusion_status"]) == ("法里达", "needs_review")


def test_english_performer_alias_matches_both_scripts(db,source,video):
    video['title']='Farida acoustic cover';video['desc']=''
    db.save_video(source,video,[])
    assert db.clips(q='法里达')['total']==2
    assert db.clips(q='farida')['total']==2


@pytest.mark.parametrize("query,expected_parts", [
    ("BV1br4y1R7BP", [1, 2]),
    (" https://www.bilibili.com/video/BV1br4y1R7BP/?p=2&from=share ", [2]),
    ("HtTpS://WWW.BiLiBiLi.COM/video/BV1br4y1R7BP/?p=2", [2]),
    ("https://www.bilibili.com/video/BV1br4y1R7BP/?from=copy&amp;p=2", [2]),
    ("【分享】 https://m.bilibili.com/video/BV1br4y1R7BP/?from=copy&#38;p=2#details", [2]),
    ("https://www.bilibili.com/video/BV1br4y1R7BP/?p=1&#x26;p=2", []),
    ("https://www.bilibili.com/video/BV1br4y1R7BP/?tracking=copy%26amp%3Bp=2", [1, 2]),
    ("https://www.bilibili.com/video/BV1br4y1R7BP/?from=share，HTTPS://M.BILIBILI.COM/video/BV1br4y1R7BP?p=2", []),
    ("https://www.bilibili.com/video/BV1br4y1R7BP?p=1#details,bilibili.com/video/BV1br4y1R7BP?p=2", []),
    ("https://www.bilibili.com/video/BV1br4y1R7BP?from=copy，HTTPS://B23.TV/abc", []),
    ("https://www.bilibili.com/video/BV1br4y1R7BP?from=copyhttps://b23.tv/abc", []),
    ("https://www.bilibili.com/video/BV1br4y1R7BP?p=1#b23.tv/abc", []),
    ("https://www.bilibili.com/video/BV1br4y1R7BP?p=2#details,b23.tv/abc", []),
    ("https://www.bilibili.com/video/BV1br4y1R7BP?p=2&from=https%3A%2F%2Fb23.tv%2Fabc", [2]),
    ("https://www.bilibili.com/video/BV1br4y1R7BP?p=2&from=https://b23.tv/abc", [2]),
    ("https://www.bilibili.com/video/BV1br4y1R7BP?p=2&from=https%3A%2F%2Fbilibili.com%2Fvideo%2FBV1br4y1R7BP", [2]),
    ("https://www.bilibili.com/video/BV1br4y1R7BP?p=2&from=/video/BV1br4y1R7BP", [2]),
    ("https://WWW.BILIBILI.COM/VIDEO/BV1br4y1R7BP/?p=2", []),
    ("https://m.bilibili.com/video/BV1br4y1R7BP?share_source=copy#details", [1, 2]),
    ("【【法里达】歌曲分享-哔哩哔哩】 https://www.bilibili.com/video/BV1br4y1R7BP/?p=2&from=share", [2]),
    ("【歌曲分享】\r\nhttps://m.bilibili.com/video/BV1br4y1R7BP/?p=2#details", [2]),
    ("【歌曲分享】\u00a0https://m.bilibili.com/video/BV1br4y1R7BP/?p=2", [2]),
    ("【歌曲分享】\u2009\r\n\u202fhttps://m.bilibili.com/video/BV1br4y1R7BP/?p=2", [2]),
    ("【歌曲分享】\u2029https://m.bilibili.com/video/BV1br4y1R7BP/?p=2", []),
    ("【歌曲分享】https://www.bilibili.com/video/BV1br4y1R7BP", [1, 2]),
    ("【歌曲分享】 https://m.bilibili.com.evil.example/video/BV1br4y1R7BP/?p=2", []),
    ("【歌曲分享】 https://www.bilibili.com@evil.example/video/BV1br4y1R7BP/?p=2", []),
    ("【歌曲分享】 https://b23.tv/short", []),
    ("【歌曲分享】 https://www.bilibili.com/video/BV1br4y1R7BP?p=1&p=2", []),
    ("【歌曲分享】 https://www.bilibili.com/video/BV1br4y1R7BP https://m.bilibili.com/video/BV1br4y1R7BP?p=2", []),
    ("【https://example.com/歌曲】 https://www.bilibili.com/video/BV1br4y1R7BP?p=2", []),
    ("未加括号的标题 https://www.bilibili.com/video/BV1br4y1R7BP?p=2", []),
    ("https://www.bilibili.com/video/BV1br4y1R7BP?p=0", []),
    ("https://www.bilibili.com/video/BV1br4y1R7BP?p=1&p=2", []),
    ("https://www.bilibili.com/video/BV1br4y1R7BP?p=2&p=2", [2]),
    ("https://www.bilibili.com/video/BV1br4y1R7BP?from=copy&%70=%30%32&p=2", [2]),
    ("https://www.bilibili.com/video/BV1br4y1R7BP?p=2&%70=%31", []),
    ("https://www.bilibili.com/video/BV1br4y1R7BP?p=2&from=copy&p", []),
    ("https://www.bilibili.com/video/BV1br4y1R7BP?p=2%26p%3D2", []),
    ("https://www.bilibili.com/video/BV1br4y1R7BP?p=02&p=2&p=1", []),
    ("https://www.bilibili.com/video/BV1br4y1R7BP?p=2&p=", []),
    ("https://www.bilibili.com/video/BV1br4y1R7BP?p=2&p=0000000002", []),
    ("https://example.com/video/BV1br4y1R7BP", []),
    ("BV1BR4Y1R7BP", []),
])
def test_search_bv_and_shared_part_links(db, source, video, query, expected_parts):
    db.save_video(source, video, [])
    plain = db.clips(q=query)["items"]
    grouped = db.grouped_clips(q=query)["items"]
    queue = db.playback_queue(q=query)
    for items in (plain, grouped, queue):
        assert sorted(item["part_number"] for item in items) == expected_parts
    assert db.clips(q=query, bookmarked=True)["total"] == 0


def test_invalid_part_links_never_select_a_restored_part_zero(db, source, video):
    db.save_video(source, video, [])
    backup = export_backup(db)
    first = next(part for part in backup["tables"]["parts"] if part["part_number"] == 1)
    first["part_number"] = 0
    restore_backup(db, backup)
    link = f'https://www.bilibili.com/video/{video["bvid"]}/?p='
    for suffix in ("0", "", "invalid", "1&p=2"):
        query = link + suffix
        assert db.clips(q=query)["total"] == 0
        assert db.grouped_clips(q=query)["total"] == 0
        assert db.playback_queue(q=query) == []
        with db.export_rows("json", q=query) as rows:
            assert list(rows) == []
    assert [row["part_number"] for row in db.playback_queue(q=link + "2")] == [2]
    assert db.clip(first["id"])["part_number"] == 0


@pytest.mark.parametrize("number", [0, -1, 1.5, 1_000_000_000, "2#other"])
def test_restored_invalid_part_keeps_its_notes_but_has_no_playback_link(db, source, video, number):
    db.save_video(source, video, [])
    first, second = (f"{video['bvid']}:{cid}" for cid in (100, 200))
    db.annotate([first], {"notes": "keep me"})
    backup = export_backup(db)
    part = next(row for row in backup["tables"]["parts"] if row["id"] == first)
    part["part_number"] = number
    restore_backup(db, backup)

    link = f"https://www.bilibili.com/video/{video['bvid']}/?p="
    assert db.playlist_copy_links([first, second]) == {"links": [link + "2"], "skipped": 1}
    assert db.clip(first)["playback_url"] is None
    assert [row["id"] for row in db.saved_queue([first, second], compact=True)] == [second]
    with db.export_rows("json") as rows:
        assert {row["id"]: row["playback_url"] for row in rows} == {first: None, second: link + "2"}

    db.save_video(source, video, [])
    repaired = db.clip(first)
    assert repaired["playback_url"] == link + "1" and repaired["notes"] == "keep me"
