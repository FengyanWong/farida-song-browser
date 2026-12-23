from contextlib import contextmanager

from farida.db import encode


def add_job(db, number, ids, checkpoints=None):
    stamp = f"2026-01-01T00:00:{number:02d}+00:00"
    db.execute(
        "INSERT INTO sync_jobs(id,source_ids,mode,state,checkpoints,started_at,heartbeat) "
        "VALUES(?,?,'incremental','completed',?,?,?)",
        (str(number), encode(ids), encode(checkpoints or {}), stamp, stamp),
    )


def trace_connections(db, monkeypatch, trace):
    connect = db.connect
    readers = []

    @contextmanager
    def traced():
        with connect() as con:
            readers.append(con)
            con.set_trace_callback(trace)
            yield con

    monkeypatch.setattr(db, "connect", traced)
    return readers


def test_overview_uses_already_loaded_jobs_for_each_source(db, monkeypatch):
    add_job(db, 1, [1, 2], {"1": {"state": "completed", "processed": 12}})
    queries = []
    trace_connections(db, monkeypatch, queries.append)
    sources = db.overview(compact=True)["sources"]
    statuses = {s["id"]: s["collection_status"] for s in sources}
    assert statuses[1]["processed"] == 12
    assert statuses[2]["state"] == "not_started"
    assert statuses[3]["state"] == "idle"
    assert sum("FROM sync_jobs" in query for query in queries) == 1


def test_older_jobs_match_only_selected_sources_even_without_checkpoint_urls(db):
    skipped = [{"bvid": "BV0000000001", "message": "当前不可用"}]
    add_job(db, 1, [1, 2, 3], {
        "1": {"state": "completed", "processed": 12, "unavailable": skipped,
              "seen": ["BV0000000001"], "page_hashes": {"first": 1}},
        "2": {"state": "completed", "source_url": None},
    })
    original = db.job("1")
    for number in range(2, 12):
        add_job(db, number, [4])
    sources = db.overview(compact=True)["sources"]
    statuses = {s["id"]: s["collection_status"] for s in sources}
    assert statuses[1]["processed"] == 12
    assert statuses[1]["unavailable"] == skipped and statuses[1]["skipped"] == 1
    assert db.job("1") == original
    assert statuses[2]["state"] == "completed"
    assert statuses[3]["state"] == "not_started"
    assert statuses[5]["state"] == "idle"


def test_recent_job_index_preserves_active_priority_and_breaks_ties_by_insertion(db):
    db.execute("DROP INDEX sync_jobs_recent")
    for number in (1, 3, 2):
        add_job(db, number, [1])
    db.execute("UPDATE sync_jobs SET heartbeat='2026-01-01T00:00:04+00:00' WHERE id IN ('2','3')")
    db.initialize()
    assert db.one("PRAGMA index_info(sync_jobs_recent)")
    assert [job["id"] for job in db.jobs(limit=2)] == ["2", "3"]
    db.execute("UPDATE sync_jobs SET state='queued' WHERE id='1'")
    assert [job["id"] for job in db.overview(compact=True)["jobs"]] == ["1", "2", "3"]


def test_uploader_filter_uses_the_latest_fetched_name_for_the_same_uid(db, source, video):
    for index, (name, fetched_at) in enumerate([
        ("旧名称", "2026-01-03T00:10:00+14:00"),
        ("新名称", "2026-01-02T23:50:00-10:00"),
        ("未知时间的名称", "unknown"),
    ]):
        bvid = f"BV{index:010d}"
        db.save_video(source, {**video, "bvid": bvid, "owner": {**video["owner"], "name": name}}, [])
        db.execute("UPDATE videos SET fetched_at=? WHERE bvid=?", (fetched_at, bvid))

    uid = source["uid"]
    assert db.overview(compact=True)["uploaders"] == [{"uid": uid, "name": "新名称", "submissions": 3}]
    assert db.clips(uploader=uid)["total"] == 6
    # When two names were observed at the same instant, the lower BV ID wins.
    db.execute("UPDATE videos SET fetched_at='2026-01-03T09:50:00Z' WHERE bvid='BV0000000002'")
    assert db.overview()["uploaders"][0]["name"] == "新名称"


def test_overview_finds_an_older_job_in_the_same_snapshot_as_catalog_counts(db, source, video, monkeypatch):
    db.save_video(source, video, [])
    add_job(db, 1, [1], {"1": {"state": "completed", "source_url": source["canonical_url"]}})
    # Ten newer jobs either miss this source or refer to its prior URL.
    for number in range(2, 11):
        add_job(db, number, [2])
    add_job(db, 11, [1], {"1": {"source_url": "https://space.bilibili.com/999999"}})

    before = db.overview(compact=True)
    connect = db.connect
    selects = 0

    def change_catalog_during_read(query):
        nonlocal selects
        if query.lstrip().upper().startswith("SELECT"):
            selects += 1
            if selects == 2:
                with connect() as writer:
                    writer.execute("UPDATE parts SET active=0")
                    writer.execute("UPDATE sources SET display_name='新名称' WHERE id=1")
                    writer.execute("UPDATE sync_jobs SET checkpoints=? WHERE id='1'",
                                   (encode({"1": {"state": "completed", "processed": 72}}),))
                    writer.execute("UPDATE sync_jobs SET processed=73 WHERE id='11'")

    readers = trace_connections(db, monkeypatch, change_catalog_during_read)
    overview = db.overview(compact=True)
    assert overview == before
    assert len(readers) == 1
    assert "1" not in [job["id"] for job in overview["jobs"]]
    latest = {s["id"]: s["collection_status"]["job_id"] for s in overview["sources"]}
    assert latest[1] == "1"
    assert latest[2] == "10"
    assert latest[3] is None
    after = db.overview(compact=True)
    assert before["entries"] == 2 and after["entries"] == 0
    assert after["jobs"][0]["id"] == "11" and after["jobs"][0]["processed"] == 73
    changed_source = next(s for s in after["sources"] if s["id"] == 1)
    assert changed_source["display_name"] == "新名称"
    assert changed_source["collection_status"]["processed"] == 72
