import json

from fastapi.testclient import TestClient

from farida.app import create_app
from farida.backup import export_backup, restore_backup


def test_restored_tags_with_unpaired_surrogates_render_in_detail_and_export(settings, video):
    app = create_app(settings, scan_on_start=False)
    with TestClient(app) as client:
        db = app.state.db
        db.save_video(db.source(1), video, [])
        backup = export_backup(db)
        backup["tables"]["videos"][0]["tags"] = json.dumps([
            "前\ud800後", "低\udfff", "🎵", r"\uD800", "a\x00z", "🎵",
        ])
        restore_backup(db, backup)
        expected = ["前�後", "低�", "🎵", r"\uD800", "a\x00z", "🎵"]
        detail = client.get("/api/clips/" + video["bvid"] + ":100")
        assert detail.status_code == 200 and detail.json()["tags"] == expected
        exported = client.get("/api/export", params={"format": "json", "q": "前�後"})
        assert exported.status_code == 200
        assert [row["tags"] for row in exported.json()] == [expected, expected]


def test_restored_clip_metadata_with_lone_surrogates_allows_export_and_editing(settings, video):
    with TestClient(create_app(settings, scan_on_start=False)) as client:
        db = client.app.state.db
        db.save_video(db.source(1), video, [])
        backup = export_backup(db)
        stored = backup["tables"]["videos"][0]
        stored["statistics"] = json.dumps({"view": 42, "legacy": ["低\udfff"]})
        stored["provenance"] = json.dumps({"details": "前\ud800后🎵", "text": r"\uD800"})
        annotation = backup["tables"]["annotations"][0]
        annotation["manual_fields"] = json.dumps(["display_song_title", "旧\ud800"])
        restore_backup(db, backup)

        path = "/api/clips/" + annotation["clip_id"]
        detail = client.get(path)
        assert detail.status_code == 200
        assert detail.json()["statistics"] == {"view": 42, "legacy": ["低�"]}
        assert detail.json()["provenance"] == {"details": "前�后🎵", "text": r"\uD800"}
        exported = client.get("/api/export", params={"format": "json"}).json()
        clip = next(row for row in exported if row["id"] == annotation["clip_id"])
        assert clip["manual_fields"] == ["display_song_title", "旧�"]
        assert export_backup(db)["tables"] == backup["tables"]

        authorize(client)
        edited = client.patch(path + "/annotation", json={"song_group": "Live"})
        assert edited.status_code == 200
        assert edited.json()["manual_fields"] == ["display_song_title", "song_group", "旧�"]


def client_app(settings,video=None):
    opened=[]
    app=create_app(settings,browser_opener=lambda url:opened.append(url) or True,scan_on_start=False)
    return app,opened


def authorize(client):
    client.headers['X-Farida-Token']=client.get('/api/session').json()['token']


def test_local_ui_defaults_and_csrf(settings):
    app,_=client_app(settings)
    with TestClient(app) as client:
        assert client.get('/').status_code==200
        assert 'color-scheme' in client.get('/').text
        assert client.get('/api/overview').json()['entries']==0
        assert client.get('/api/session').json()['preview_mode'] is False
        assert client.post('/api/sync',json={}).status_code==403
        authorize(client)
        assert client.post('/api/sources',json={'url':'123'},headers={'Origin':'https://evil.example'}).status_code==403
        assert client.get('/api/overview',headers={'Host':'evil.example'}).status_code==400
        assert client.get('/api/clips?page_size=10000').status_code==400
        assert client.get('/api/clips?after=2024-02-01&before=2024-01-01').status_code==400


def test_sync_responses_keep_full_checkpoints_and_status_codes(settings, monkeypatch):
    app = create_app(settings, scan_on_start=False, preview_mode=True)
    with TestClient(app) as client:
        authorize(client)
        db = app.state.db
        # Keep jobs queued so the collector cannot change the response while we check it.
        monkeypatch.setattr(app.state.collector, "_schedule", db.job)
        assert client.get("/api/sync").json() == []
        started = client.post("/api/sync", json={"source_ids": [1]})
        assert started.status_code == 202
        job = started.json()
        path = "/api/sync/" + job["id"]
        job["state"] = "paused"
        job["checkpoints"]["1"].update(seen=["BV0000000001"], page_hashes={"first": 1})
        job["errors"] = [{"source_id": 1, "message": "暂停采集 🎵"}]
        db.save_job(job)
        saved = db.job(job["id"])
        assert client.get("/api/sync").json() == [saved]
        assert client.get(path).json() == saved
        resumed = client.post(path + "/resume")
        assert resumed.status_code == 202 and resumed.json() == db.job(job["id"])
        assert client.post(path + "/cancel").json() == db.job(job["id"])


def test_real_target_opening_and_export(settings,video):
    app,opened=client_app(settings)
    with TestClient(app) as client:
        authorize(client)
        db=app.state.db;source=db.source(1);db.save_video(source,video,[])
        rows=client.get('/api/clips').json()['items']
        target=next(row for row in rows if row['part_number']==2)
        assert target['thumbnail_url']==video['pic']
        result=client.post('/api/clips/'+target['id']+'/open')
        assert result.json()['opened']
        assert opened==['https://www.bilibili.com/video/BV1br4y1R7BP/?p=2']
        assert client.post('/api/clips/https%3A%2F%2Fevil.example/open').status_code in {404,405}
        assert len(opened)==1
        client.patch('/api/clips/'+target['id']+'/bookmark',json={'bookmarked':True})
        assert len(client.get('/api/export?format=json&bookmarked=true').json())==1
        assert '夜に駆ける' in client.get('/api/export').text
        assert client.get('/api/clips/'+target['id']).json()['statistics']['favorite'] is None


def test_long_share_reference_selects_the_requested_part_everywhere(settings, video):
    import csv
    import io

    app, _ = client_app(settings)
    with TestClient(app) as client:
        db = app.state.db
        db.save_video(db.source(1), video, [])
        prefix = f'https://www.bilibili.com/video/{video["bvid"]}/?share='
        long_url = prefix + "x" * 580 + "&p=2"
        suffix = "】 " + long_url
        at_limit = "【" + "🎵" * (2047 - len(suffix)) + suffix
        assert len(at_limit) == 2048

        for endpoint, params in (("/api/clips", {}), ("/api/clips", {"grouped": True}),
                                 ("/api/play-queue", {}), ("/api/export", {"format": "json"}),
                                 ("/api/export", {"format": "csv"})):
            for query in (long_url, "【歌曲】 " + long_url, at_limit):
                reply = client.get(endpoint, params={**params, "q": query})
                assert reply.status_code == 200, reply.text
                if params.get("format") == "csv":
                    rows = list(csv.DictReader(io.StringIO(reply.content.decode("utf-8-sig"))))
                else:
                    payload = reply.json()
                    rows = payload if isinstance(payload, list) else payload["items"]
                assert [int(row["part_number"]) for row in rows] == [2]

            for query, message in ((at_limit.replace("【", "【a", 1), "2,048"), ("字"*501, "500"),
                                   (long_url + "&p=1", "有效"), (long_url.replace("bilibili.com", "example.com"), "有效")):
                reply = client.get(endpoint, params={**params, "q": query})
                assert reply.status_code == 400 and message in reply.json()["detail"]
            assert client.get(endpoint, params={**params, "q": "字"*500}).status_code == 200


def test_local_upload_day_matches_catalog_groups_queue_and_exports(settings, video):
    from datetime import datetime

    app, _ = client_app(settings)
    with TestClient(app) as client:
        db = app.state.db
        source = db.source(1)
        # In Shanghai these uploads straddle midnight between March 1 and 2.
        timestamps = ("2026-03-01T15:59:59Z", "2026-03-01T16:00:00Z",
                      "2026-03-02T15:59:59Z", "2026-03-02T16:00:00Z")
        ids = [f"BV{n:010d}" for n in range(4)]
        for bvid, stamp in zip(ids, timestamps):
            db.save_video(source, {**video, "bvid": bvid,
                                   "pubdate": int(datetime.fromisoformat(stamp).timestamp())}, [])
        day = {"after": "2026-03-02T00:00:00+08:00", "before": "2026-03-02T23:59:59+08:00"}
        for path, options in (("/api/clips", {}), ("/api/clips", {"grouped": True}),
                              ("/api/play-queue", {}), ("/api/export", {"format": "json"})):
            reply = client.get(path, params={**day, **options})
            assert reply.status_code == 200, reply.text
            result = reply.json()
            items = result if isinstance(result, list) else result["items"]
            assert {item["id"].split(":")[0] for item in items} == set(ids[1:3])
        exported = client.get("/api/export", params=day).text
        assert all((bvid in exported) == (bvid in ids[1:3]) for bvid in ids)
        legacy = client.get("/api/clips", params={"after": "2026-03-02", "before": "2026-03-02"}).json()
        assert {item["video_bvid"] for item in legacy["items"]} == set(ids[2:])
        assert client.get("/api/clips", params={"after":"2026-03-03", "before":day["before"]}).status_code == 400


def test_existing_catalog_normalizes_offset_upload_without_losing_fraction(db, source, video):
    db.save_video(source, video, [])
    db.execute("UPDATE videos SET published_at=?", ("2026-03-02T00:15:00.000000123+08:00",))
    db.initialize()
    assert db.clip(video["bvid"] + ":100")["published_at"] == "2026-03-01T16:15:00.000000123+00:00"


def test_restored_upload_offsets_sort_and_filter_by_instant(settings, video):
    from farida.backup import export_backup, restore_backup

    app, _ = client_app(settings)
    with TestClient(app) as client:
        db = app.state.db
        # The last two uploads on March 1 fall within one microsecond of UTC midnight.
        timestamps = {
            "BV0000000001": "2026-03-01T15:59:59+00:00",
            "BV0000000002": "2026-03-02T00:15:00+08:00",
            "BV0000000003": "2026-03-01T18:59:59.999999-05:00",
            "BV0000000004": "2026-03-01T18:59:59.999999999-05:00",
            "BV0000000005": "2026-03-02T00:00:00+00:00",
        }
        source = db.source(1)
        for bvid in timestamps:
            db.save_video(source, {**video, "bvid": bvid, "pages": video["pages"][:1]}, [])
        backup = export_backup(db)
        for row in backup["tables"]["videos"]:
            row["published_at"] = timestamps[row["bvid"]]
        restore_backup(db, backup)

        ids = [f"{bvid}:100" for bvid in timestamps]
        utc_day = {"after": "2026-03-01", "before": "2026-03-01"}
        local_day = {"after": "2026-03-02T00:00:00+08:00", "before": "2026-03-02T23:59:59.999999+08:00"}
        midnight = "2026-03-02T00:00:00Z"
        last_microsecond = "2026-03-01T23:59:59.999999Z"
        picker_day = {"after": "2026-03-01T00:00:00Z", "before": midnight, "before_exclusive": True}
        for path, options, expected in (
            ("/api/clips", {"sort": "newest"}, ids[::-1]),
            ("/api/clips", {"sort": "oldest", "grouped": True}, ids),
            ("/api/play-queue", {"sort": "oldest", **utc_day}, ids[:-1]),
            ("/api/export", {"format": "json", "sort": "oldest", **local_day}, ids[1:]),
            ("/api/clips", {"after": last_microsecond, "before": last_microsecond}, ids[2:3]),
            ("/api/clips", {"sort": "oldest", "before": "9999-12-31"}, ids),
            ("/api/clips", {"sort": "oldest", "grouped": True, **picker_day}, ids[:-1]),
            ("/api/play-queue", {"sort": "oldest", **picker_day}, ids[:-1]),
            ("/api/export", {"format": "json", "sort": "oldest", **picker_day}, ids[:-1]),
        ):
            reply = client.get(path, params=options)
            assert reply.status_code == 200, reply.text
            data = reply.json()
            rows = data if isinstance(data, list) else data["items"]
            assert [row["id"] for row in rows] == expected
        for after in (midnight, "2026-03-02T00:00:01Z"):
            assert client.get("/api/clips", params={**picker_day, "after": after}).status_code == 400


def test_source_settings_and_unknown_fields(settings):
    app,_=client_app(settings)
    with TestClient(app) as client:
        authorize(client)
        source=client.post('/api/sources',json={'display_name':'new','url':'123'}).json()
        assert source['verification_status']=='pending'
        assert client.patch('/api/sources/'+str(source['id']),json={'enabled':False}).json()['enabled']==0
        assert client.patch('/api/sources/'+str(source['id']),json={'verified_uid':'1'}).status_code==422
        assert client.post('/api/sources',json={'url':'123'}).status_code==409
        assert client.post('/api/sources',json={'url':'http://127.0.0.1/secret'}).status_code==400


def test_restored_zero_source_filters_catalog_queue_and_export(settings, video):
    from farida.backup import export_backup, restore_backup

    app, _ = client_app(settings)
    with TestClient(app) as client:
        db = app.state.db
        video = {**video, "pages": video["pages"][:1]}
        db.save_video(db.source(1), video, [])
        other = db.source(2)
        db.save_video(other, {**video, "bvid": "BV0000000002",
                              "owner": {"mid": int(other["uid"]), "name": other["display_name"]}}, [])
        backup = export_backup(db)
        next(row for row in backup["tables"]["sources"] if row["id"] == 1)["id"] = 0
        next(row for row in backup["tables"]["memberships"] if row["source_id"] == 1)["source_id"] = 0
        restore_backup(db, backup)

        expected = f"{video['bvid']}:{video['pages'][0]['cid']}"
        assert client.get("/api/clips").json()["total"] == 2
        for path, options in (("/api/clips", {}), ("/api/clips", {"grouped": True}),
                              ("/api/play-queue", {}), ("/api/export", {"format": "json"})):
            response = client.get(path, params={"source_id": 0, **options})
            assert response.status_code == 200, response.text
            data = response.json()
            rows = data if isinstance(data, list) else data["items"]
            assert [row["id"] for row in rows] == [expected], path


def test_csv_formula_safety_and_raw_data_preserved(settings,video):
    app,_=client_app(settings)
    with TestClient(app) as client:
        authorize(client);db=app.state.db;db.save_video(db.source(1),video,[])
        identity=video['bvid']+':100'
        client.patch('/api/clips/'+identity+'/annotation',json={'display_song_title':'=1+1'})
        assert "'=1+1" in client.get('/api/export').text
        assert client.get('/api/clips/'+identity).json()['display_song_title']=='=1+1'


def test_whitespace_only_rename_preserves_saved_song_and_notes(settings, video):
    app, _ = client_app(settings)
    with TestClient(app) as client:
        authorize(client)
        db = app.state.db
        db.save_video(db.source(1), video, [])
        url = f"/api/clips/{video['bvid']}:100"
        before = client.get(url).json()
        draft = {"display_song_title": "　 ", "notes": "待保存的备注"}
        rejected = client.patch(url + "/annotation", json=draft)
        assert rejected.status_code == 400
        assert client.get(url).json() == before

        draft["display_song_title"] = "　新 歌名 "
        saved = client.patch(url + "/annotation", json=draft)
        assert saved.status_code == 200
        assert saved.json()["display_song_title"] == draft["display_song_title"]
        assert saved.json()["notes"] == draft["notes"]


def test_guarded_bulk_skips_changed_and_missing_clips_without_losing_other_updates(settings, video):
    app, _ = client_app(settings)
    with TestClient(app) as client:
        authorize(client)
        db = app.state.db
        db.save_video(db.source(1), video, [])
        a, b = (video["bvid"] + suffix for suffix in (":100", ":200"))
        db.annotate([a, b], {"inclusion_status": "included"})
        db.annotate([a], {"inclusion_status": "excluded"})
        url = "/api/review/bulk"
        body = {"ids": [a, b, "gone"], "inclusion_status": "needs_review",
                "expected_statuses": {a: "included", b: "included", "gone": "included"}}
        partial = client.patch(url, json={**body, "expected_statuses": {b: "included"}})
        assert partial.status_code == 400 and db.clip(b)["inclusion_status"] == "included"
        assert client.patch(url, json=body).json() == {"updated": 1, "conflicts": [a, "gone"]}
        assert db.clip(a)["inclusion_status"] == "excluded"
        assert db.clip(b)["inclusion_status"] == "needs_review"
        # An explicit legacy write still works and returns its original response shape.
        assert client.patch(url, json={"ids": [a, b], "inclusion_status": "included"}).json() == {"updated": 2}
        assert db.clip(a)["inclusion_status"] == db.clip(b)["inclusion_status"] == "included"


def test_guarded_bulk_skips_a_part_archived_since_selection(settings, video):
    app, _ = client_app(settings)
    with TestClient(app) as client:
        authorize(client)
        db = app.state.db
        source = db.source(1)
        db.save_video(source, video, [])
        selected = {clip["id"]: clip["inclusion_status"] for clip in client.get("/api/clips").json()["items"]}
        active, archived = (video["bvid"] + suffix for suffix in (":100", ":200"))
        db.save_video(source, {**video, "pages": video["pages"][:1]}, [])

        response = client.patch("/api/review/bulk", json={
            "ids": list(selected), "inclusion_status": "excluded", "expected_statuses": selected,
        })
        assert response.json() == {"updated": 1, "conflicts": [archived]}
        assert db.clip(active)["inclusion_status"] == "excluded"
        assert "inclusion_status" not in db.clip(archived)["manual_fields"]
        # A deliberate edit to the archived part is still allowed.
        edited = client.patch(f"/api/clips/{archived}/annotation", json={"notes": "保留备注"})
        assert edited.status_code == 200
        db.save_video(source, video, [])
        restored = db.clip(archived)
        assert restored["inclusion_status"] == selected[archived]
        assert restored["notes"] == "保留备注"


def test_bulk_validation_is_atomic(settings,video):
    app,_=client_app(settings)
    with TestClient(app) as client:
        authorize(client);db=app.state.db;db.save_video(db.source(1),video,[])
        result=client.patch('/api/review/bulk',json={'ids':[video['bvid']+':100','missing'],'inclusion_status':'excluded'})
        assert result.status_code==404
        assert db.clips()['total']==2


def test_shutdown_requires_local_token_but_not_bilibili_login(settings):
    stopped = []
    app = create_app(settings, scan_on_start=False, shutdown_callback=lambda: stopped.append(True))
    with TestClient(app) as client:
        assert client.get('/api/session').json()['can_shutdown'] is True
        assert client.get('/api/auth').json()['state'] == 'signed_out'
        assert client.post('/api/shutdown').status_code == 403
        authorize(client)
        assert client.post('/api/shutdown', headers={'Origin': 'https://evil.example'}).status_code == 403
        assert stopped == []
        response = client.post('/api/shutdown')
        assert response.status_code == 200 and response.json() == {'status': 'stopping'}
        assert stopped == [True]


def test_shutdown_unavailable_in_preview_or_without_launcher(settings):
    stopped = []
    for options in ({}, {'preview_mode': True, 'shutdown_callback': lambda: stopped.append(True)}):
        with TestClient(create_app(settings, scan_on_start=False, **options)) as client:
            assert client.get('/api/session').json()['can_shutdown'] is False
            authorize(client)
            assert client.post('/api/shutdown').status_code == 409
    assert stopped == []
