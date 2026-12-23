import json
from contextlib import contextmanager

import pytest
from fastapi.testclient import TestClient

from farida.app import create_app
from farida.backup import export_backup, restore_backup
from farida.db import encode


def mark_verified(db, source, video):
    db.save_video(source, video, [])
    db.verified_source(source["id"], {"uid": source["uid"], "name": "已核对", "method": "fixture"})
    stamp = "2026-03-04T12:00:00+00:00"
    db.execute("UPDATE sources SET last_refresh_at=?,last_complete_scan_at=?,last_discovery_at=?,last_error=? WHERE id=?",
               (stamp, stamp, stamp, encode({"category": "network", "message": "保留记录"}), source["id"]))
    checkpoint = {str(source["id"]): {"source_url": source["canonical_url"], "state": "completed", "processed": 1}}
    db.execute("INSERT INTO sync_jobs(id,source_ids,mode,state,checkpoints,started_at,heartbeat) "
               "VALUES('finished',?,'full','completed',?,?,?)", (encode([source["id"]]), encode(checkpoint), stamp, stamp))
    return db.source(source["id"])


def test_source_creation_response_survives_an_immediate_restore(settings, monkeypatch):
    with TestClient(create_app(settings, scan_on_start=False), raise_server_exceptions=False) as client:
        db = client.app.state.db
        backup = export_backup(db)
        client.headers["X-Farida-Token"] = client.get("/api/session").json()["token"]
        connect = db.connect

        @contextmanager
        def restore_after_commit():
            with connect() as con:
                yield con
            monkeypatch.setattr(db, "connect", connect)
            restore_backup(db, backup)

        monkeypatch.setattr(db, "connect", restore_after_commit)
        response = client.post("/api/sources", json={"url": "123", "display_name": "New source"})
        assert response.status_code == 201
        created = response.json()
        assert (created["uid"], created["display_name"]) == ("123", "New source")
        assert db.source(created["id"]) is None


def test_restored_source_error_survives_listing_and_renaming(settings):
    with TestClient(create_app(settings, scan_on_start=False)) as client:
        db = client.app.state.db
        backup = export_backup(db)
        source_id = 2**53 + 1
        error = {"category": "network", "details": {"_saved_at": "2026-03-04", "message": "连接失败"}}
        backup["tables"]["sources"][0].update(id=source_id, last_error=encode(error))
        restore_backup(db, backup)
        listed = next(row for row in client.get("/api/sources").json() if row["id"] == source_id)
        assert listed["id_text"] == str(source_id)
        assert listed["last_error"] == error
        client.headers["X-Farida-Token"] = client.get("/api/session").json()["token"]
        renamed = client.patch(f"/api/sources/{source_id}", json={"display_name": "新名称"})
        assert renamed.json() == {**listed, "display_name": "新名称"}


def test_restored_source_surrogates_do_not_block_overview_or_edits(settings):
    with TestClient(create_app(settings, scan_on_start=False)) as client:
        db = client.app.state.db
        backup = export_backup(db)
        source = backup["tables"]["sources"][0]
        source["required_tags"] = json.dumps(["前\ud800后", "🎵", r"\uD800"])
        source["last_error"] = json.dumps({"details": [{"message": "低\udfff", "_saved": "🎵"}]})
        restore_backup(db, backup)

        client.headers["X-Farida-Token"] = client.get("/api/session").json()["token"]
        edited = client.patch(f"/api/sources/{source['id']}", json={"display_name": "新名称"})
        assert edited.status_code == 200
        result = edited.json()
        assert result["required_tags"] == ["前�后", "🎵", r"\uD800"]
        assert result["last_error"] == {"details": [{"message": "低�", "_saved": "🎵"}]}
        assert result in client.get("/api/sources").json()
        for compact in ("true", "false"):
            rows = client.get("/api/overview", params={"compact": compact}).json()["sources"]
            listed = next(row for row in rows if row["id"] == source["id"])
            assert listed["required_tags"] == result["required_tags"]
            assert listed["last_error"] == result["last_error"]
        stored = db.one("SELECT required_tags,last_error FROM sources WHERE id=?", (source["id"],))
        assert stored == {key: source[key] for key in stored}


def test_equivalent_uploader_edits_preserve_memberships_and_history(settings, video):
    with TestClient(create_app(settings, scan_on_start=False)) as client:
        db = client.app.state.db
        original = mark_verified(db, db.source(1), video)
        client.headers["X-Farida-Token"] = client.get("/api/session").json()["token"]
        assert original["entries"] == 2 and original["submissions"] == 1
        before_memberships = db.all("SELECT * FROM memberships WHERE source_id=1")
        for url in (original["uid"], original["canonical_url"], original["canonical_url"] + "/",
                    original["canonical_url"] + "/upload?type=video&business=share",
                    original["canonical_url"] + "/video?spm_id_from=333"):
            response = client.patch("/api/sources/1", json={
                "display_name": "新名称", "url": url, "enabled": False, "singing_collection": True,
            })
            assert response.status_code == 200
            expected = {**original, "display_name": "新名称", "enabled": 0, "singing_collection": 0}
            assert response.json() == expected
            assert db.all("SELECT * FROM memberships WHERE source_id=1") == before_memberships
            assert db.collection_status(response.json())["job_id"] == "finished"


@pytest.mark.parametrize("url,kind", [
    ("https://space.bilibili.com/123/lists/456?type=season", "season"),
    ("https://space.bilibili.com/123/lists/456?type=series", "series"),
    ("https://space.bilibili.com/123/favlist?fid=456", "favorites"),
])
def test_only_collection_sources_can_enable_singing_evidence(db, url, kind):
    source = db.add_source("测试", "123", singing_collection=True)
    assert source["singing_collection"] == 0
    collection = db.update_source(source["id"], {"url": url, "singing_collection": True})
    assert collection["source_type"] == kind and collection["singing_collection"] == 1
    assert db.update_source(source["id"], {"url": "123"})["singing_collection"] == 0
    assert db.update_source(source["id"], {"singing_collection": True})["singing_collection"] == 0
    assert db.add_source("合集", url, singing_collection=True)["singing_collection"] == 1


def test_public_songlist_and_discovery_never_take_collection_flag(db):
    for source in db.sources():
        if source["source_type"] in {"songlist", "search"}:
            assert db.update_source(source["id"], {"singing_collection": True})["singing_collection"] == 0


def test_collection_alias_and_real_replacement_are_distinguished(settings, video):
    with TestClient(create_app(settings, scan_on_start=False)) as client:
        db = client.app.state.db
        url = "https://space.bilibili.com/394803911/lists/678?type=season"
        old = mark_verified(db, db.add_source("合集", url, singing_collection=True), video)
        db.save_video(db.source(1), video, [])
        clip = video["bvid"] + ":100"
        db.bookmark(clip, True)
        path = "/api/sources/" + str(old["id"])
        client.headers["X-Farida-Token"] = client.get("/api/session").json()["token"]
        for extra in ("&sid=679", "&sid=678&sid=679", "&fid=678", "&type=series"):
            assert client.patch(path, json={"url": url + extra}).status_code == 400
            assert db.source(old["id"]) == old
        consistent = client.patch(path, json={"url": url + "&sid=678&spm_id_from=333&from="})
        assert consistent.status_code == 200 and consistent.json() == old
        alias = "https://www.bilibili.com/medialist/play/394803911?business=space_collection&business_id=678"
        other = alias.replace("business_id=678", "business_id=701")
        space = "https://space.bilibili.com/394803911"
        legacy = client.patch(path, json={"url": space + "/channel/collectiondetail?sid=678"})
        assert legacy.status_code == 200 and legacy.json() == old
        trailing = client.patch(path, json={"url": space + "/lists/678/?type=season&page=2"})
        assert trailing.status_code == 200 and trailing.json() == old
        tracking = "&from=https://www.bilibili.com/video/BV1br4y1R7BP&ref=https%3A%2F%2Fspace.bilibili.com%2F123&tag=a%20b+c"
        assert client.patch(path, json={"url": url + tracking}).json() == old
        assert client.patch(path, json={"url": url + "&from=https://b23.tv/abc"}).json() == old
        for ambiguous in ("https://space.bilibili.com/123?sid=", "https://space.bilibili.com/123?fid=",
                          "https://space.bilibili.com/123/video?business=space_series&business_id=701",
                          "https://space.bilibili.com/123?business=space_collection&amp;business_id=678",
                          "https://space.bilibili.com/123/upload?type=season",
                          "https://space.bilibili.com/123?business_id=701",
                          space + "/lists/701?type=season&from=copy，" + url,
                          space + "/favlist?fid=789#details," + alias.replace("www.", "WWW."),
                          space + "/video?from=share，https://b23.tv/abc",
                          space + "/upload?from=copyHTTPS://B23.TV/abc",
                          space + "/lists/701?type=season#details,https://www.bilibili.com/video/BV1br4y1R7BP",
                          space + "/favlist?fid=789#details;m.bilibili.com/video/BV1br4y1R7BP/?p=2",
                          space + "/lists/701/" + url,
                          "https://space.bilibili.com/123/video/lists/678",
                          "https://space.bilibili.com/123//lists/678",
                          space + "/upload/lists/678?sid=701",
                          space + "/lists/701/678?type=season",
                          space + "/lists/701/%36%37%38",
                          space + "/lists/701/..",
                          space + "/lists/701/lists/678?type=series",
                          space + "/lists/701/../678/",
                          space + "/lists/701?type=season&from=copy UID: 98765",
                          space + "/favlist?fid=789#details 456",
                          space + "?from=share\u3000８７６５４",
                          other + "&from=share\nhttps://fareeda.songlist.cc/",
                          space + "/lists/678?type=", space + "/favlist?fid=700&fid=",
                          space + "/favlist?sid=700",
                          space + "/favlist/678?sid=701",
                          space + "/channel/seriesdetail/678?fid=701",
                          space + "/channel/collectiondetail/678?sid=701",
                          space + "/channel/collectiondetail/seriesdetail?sid=701",
                          "https://space.bilibili.com/123/video/seriesdetail?from=share",
                          "https://space.bilibili.com/123/upload/collectiondetail",
                          space + "/channel/seriesdetail?fid=700",
                          space + "/channel/collectiondetail/?from=share&amp;fid=700",
                          space + "/favlist?fid=700&fid=701",
                          space + "/favlist?fid=700&business_id=701",
                          space + "/channel/seriesdetail?sid=700&sid=701",
                          space + "/channel/seriesdetail?sid=700&fid=701",
                          space + "/lists/701?type=season&business_id=678",
                          space + "/lists/678?type=series&business=space_collection&business_id=678",
                          space + "/channel/seriesdetail?sid=678&type=season",
                          space + "/favlist?fid=678&business=space_series",
                          other + "&type=series", other + "&type=season&amp;type=series",
                          other + "&sid=678", other + "&sid=701&amp;sid=678", other + "&sid=", other + "&fid=701",
                          alias + "&business=space_series", alias + "&business_id=701"):
            assert client.post("/api/sources", json={"url": ambiguous}).status_code == 400
            assert client.patch(path, json={"url": ambiguous}).status_code == 400
            assert db.source(old["id"]) == old
        matching = alias + "&business_id=678&sid=678&type=season&spm_id_from=333"
        result = client.patch(path, json={"url": matching, "singing_collection": False})
        assert result.status_code == 200 and result.json() == {**old, "singing_collection": 0}

        # A conflicting new identity must roll back both the new settings and the removed memberships.
        conflict = client.patch(path, json={"url": old["uid"], "display_name": "已冲突"})
        assert conflict.status_code == 409 and db.source(old["id"]) == result.json()

        replacement = client.patch(path, json={"url": url.replace("/678?", "/679?"), "display_name": "新合集"})
        assert replacement.status_code == 200
        new = replacement.json()
        assert new["collection_id"] == "679" and new["uid"] == old["uid"] and new["display_name"] == "新合集"
        assert new["submissions"] == new["entries"] == 0 and new["verification_status"] == "pending"
        for field in ("last_refresh_at", "last_complete_scan_at", "last_discovery_at", "last_error",
                      "verified_uid", "resolved_name", "verification_method"):
            assert new[field] is None
        assert db.collection_status(new)["job_id"] is None
        assert db.source(1)["submissions"] == 1 and db.clip(clip)["bookmarked"] == 1


def test_retargeted_default_source_and_restored_source_list_survive_restart(settings):
    app = create_app(settings, scan_on_start=False)
    with TestClient(app) as client:
        db = app.state.db
        old = next(row for row in db.sources() if row["uid"] == "394803911")
        token = client.get("/api/session").json()["token"]
        response = client.patch(f"/api/sources/{old['id']}", headers={"X-Farida-Token": token},
                                json={"url": "UID: 123456790", "display_name": "新来源"})
        assert response.status_code == 200
        modified = {row["canonical_url"] for row in db.sources()}
        assert len(modified) == 6 and old["canonical_url"] not in modified

    with TestClient(create_app(settings, scan_on_start=False)) as reopened:
        db = reopened.app.state.db
        assert {row["canonical_url"] for row in db.sources()} == modified
        assert db.source(old["id"])["display_name"] == "新来源"
        supplied = export_backup(db)
        supplied["tables"]["sources"] = []
        restore_backup(db, supplied)

    with TestClient(create_app(settings, scan_on_start=False)) as restored:
        assert restored.get("/api/sources").json() == []


def test_old_source_editor_cannot_undo_a_new_uid_or_clear_its_memberships(settings, video):
    with TestClient(create_app(settings, scan_on_start=False)) as client:
        db = client.app.state.db
        client.headers["X-Farida-Token"] = client.get("/api/session").json()["token"]
        old = db.source(1)
        target = "/api/sources/1"
        new = client.patch(target, json={"url": "UID: 123456789",
                                          "expected": {"canonical_url": old["canonical_url"]}}).json()
        video["owner"]["mid"] = int(new["uid"])
        mark_verified(db, new, video)
        current = db.source(1)
        for changes in ({"display_name": "上一位 UP 主"}, {"url": "987654321"}, {"enabled": False}):
            rejected = client.patch(target, json={**changes, "expected": {"canonical_url": old["canonical_url"]}})
            assert rejected.status_code == 409 and rejected.headers["X-Farida-Error"] == "source_conflict"
            assert db.source(1) == current
        assert current["submissions"] == 1 and current["verified_uid"] == "123456789"


def test_independent_source_edits_merge_while_competing_names_keep_the_first_save(settings):
    with TestClient(create_app(settings, scan_on_start=False)) as client:
        db = client.app.state.db
        client.headers["X-Farida-Token"] = client.get("/api/session").json()["token"]
        source = db.add_source("原名", "https://space.bilibili.com/123/lists/456?type=season")
        target = "/api/sources/" + str(source["id"])
        identity = {"canonical_url": source["canonical_url"]}
        original_name = {**identity, "display_name": "原名"}
        assert client.patch(target, json={"display_name": "新名", "expected": original_name}).status_code == 200
        merged = client.patch(target, json={"singing_collection": True, "expected": {**identity, "singing_collection": False}})
        assert merged.json()["display_name"] == "新名" and merged.json()["singing_collection"] == 1
        assert client.patch(target, json={"display_name": "过时", "expected": original_name}).status_code == 409
        assert db.source(source["id"])["display_name"] == "新名"
        # Older clients do not send an editing baseline.
        assert client.patch(target, json={"display_name": "传统客户端"}).json()["display_name"] == "传统客户端"


def test_restored_source_can_be_repaired_using_its_full_original_values(settings, video):
    with TestClient(create_app(settings, scan_on_start=False)) as client:
        db = client.app.state.db
        original = mark_verified(db, db.source(1), video)
        client.headers["X-Farida-Token"] = client.get("/api/session").json()["token"]
        backup = client.get("/api/backup").json()
        source = next(row for row in backup["tables"]["sources"] if row["id"] == 1)
        url = source["canonical_url"]
        expected = {"display_name": "旧" * 121, "canonical_url": url + "?tracking=" + "x" * 1000}
        source.update(expected)
        assert client.post("/api/restore", json=backup).status_code == 200

        target = "/api/sources/1"
        for change in ({"display_name": expected["display_name"]}, {"url": expected["canonical_url"]}):
            assert client.patch(target, json=change).status_code == 422
        repair = {"display_name": "修复后的名称", "url": url, "expected": expected}
        response = client.patch(target, json=repair)
        assert response.status_code == 200
        assert response.json() == {**original, "display_name": repair["display_name"]}
        stale = client.patch(target, json=repair)
        assert stale.status_code == 409 and stale.headers["X-Farida-Error"] == "source_conflict"


@pytest.mark.parametrize("state", ["queued", "running"])
def test_source_edit_checks_for_a_scan_inside_its_write_transaction(settings, monkeypatch, state):
    with TestClient(create_app(settings, scan_on_start=False)) as client:
        db = client.app.state.db
        client.headers["X-Farida-Token"] = client.get("/api/session").json()["token"]
        original = db.source(1)
        update_source = db.update_source

        # A scan can start after the request arrives, before the source edit gets the write lock.
        def enqueue_then_edit(source_id, patch):
            db.execute("INSERT INTO sync_jobs(id,source_ids,mode,state,started_at,heartbeat) "
                       "VALUES('race','[1]','full',?,'2026-01-01','2026-01-01')", (state,))
            return update_source(source_id, patch)

        with monkeypatch.context() as context:
            context.setattr(db, "update_source", enqueue_then_edit)
            response = client.patch("/api/sources/1", json={"url": "UID: 987654321"})
        assert response.status_code == 409
        assert db.source(1) == original
        assert client.patch("/api/sources/2", json={"enabled": False}).status_code == 200
        db.execute("UPDATE sync_jobs SET state='completed' WHERE id='race'")
        assert client.patch("/api/sources/1", json={"url": "UID: 987654321"}).status_code == 200
