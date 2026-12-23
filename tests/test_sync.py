import asyncio
import json
import sqlite3
from contextlib import contextmanager
from copy import deepcopy

import httpx
import pytest

from farida.adapter import BilibiliAdapter, Page, UpstreamError
from farida.backup import export_backup, restore_backup
from farida.classifier import VERSION, classify
from farida.db import Database, encode, now
from farida.sync import Collector


class FakeAdapter:
    def __init__(self,video,pages=None,fail_at=None):
        self.video=video
        self.pages=pages or {1:Page([video["bvid"]],False,1)}
        self.fail_at=fail_at
        self.calls=[]
        self.video_calls=[]

    async def close(self):pass

    async def resolve_source(self,source):
        return {"uid":source["uid"],"name":source["display_name"],"method":"test_fixture"}

    async def list_entries(self,source,page):
        self.calls.append(page)
        if page==self.fail_at:raise UpstreamError("network","fixture connection failed")
        return self.pages[page]

    async def get_video_details(self,bvid):
        self.video_calls.append(bvid)
        data=deepcopy(self.video);data["bvid"]=bvid
        return data

    async def get_video_tags(self,bvid):return ["法里达","直播切片","翻唱"]


async def test_full_scan_and_repeat_are_idempotent(db,settings,video):
    adapter=FakeAdapter(video)
    worker=Collector(db,settings,lambda _:adapter)
    job=worker.start([1],"full");await worker.task
    assert db.job(job["id"])["state"]=="completed"
    assert db.source(1)["last_complete_scan_at"]
    worker.start([1],"full");await worker.task
    assert db.overview()["entries"]==2 and db.overview()["submissions"]==1


async def test_scan_start_validates_all_sources_and_keeps_requested_order(db, settings, video):
    db.update_source(2, {"enabled": False})
    worker = Collector(db, settings, lambda _: FakeAdapter(video))
    for invalid_id in (2, 999):
        with pytest.raises(ValueError, match="所选来源不存在或已停用"):
            worker.start([1, invalid_id], "incremental")
    assert db.jobs() == []

    job = worker.start([3, 1, 3], "incremental")
    assert job["source_ids"] == [3, 1]
    assert {key: cp["source_url"] for key, cp in job["checkpoints"].items()} == {
        str(sid): db.source(sid)["canonical_url"] for sid in (3, 1)
    }
    worker.cancel(job["id"])
    await worker.task


@pytest.mark.parametrize("malformed", [
    {"owner": "unknown"}, {"pages": [None]}, {"pages": [{"cid": 100, "page": 1, "part": ["caption"]}]},
    {"title": ["title"]}, {"owner": {"mid": 210887872, "name": ["uploader"]}}, {"desc": ["description"]},
    {"owner": {"mid": "²", "name": "UP 主"}, "staff": [{"mid": 210887872}]},
    {"pubdate": True}, {"pubdate": -62_135_596_801}, {"pubdate": 253_402_300_800},
    {"pages": [{"cid": 100, "page": 1_000_000_000}]}, {"pages": [{"cid": 100, "page": 2**63}]},
])
async def test_malformed_video_metadata_fails_only_its_source(db, settings, video, malformed):
    bad_bvid = "BV0000000001"

    class Adapter(FakeAdapter):
        get_video_details = BilibiliAdapter.get_video_details

        async def list_entries(self, source, page):
            return Page([bad_bvid if source["id"] == 2 else video["bvid"]], False, 1)

        async def request(self, path, params):
            if params["bvid"] == bad_bvid:
                return {**video, "bvid": bad_bvid, "owner": {"mid": 210887872, "name": "CLANNADOR"}, **malformed}
            return video

    worker = Collector(db, settings, lambda _: Adapter(video))
    job_id = worker.start([2, 1], "full")["id"]
    await worker.task
    job = db.job(job_id)
    assert [(e.get("source_id"), e["category"]) for e in job["errors"]] == [(2, "schema")]
    assert job["checkpoints"]["2"]["state"] == "failed"
    assert job["checkpoints"]["1"]["state"] == "completed" and db.source(1)["entries"] == 2


@pytest.mark.parametrize("bad_url", [42, "https://[", "https://test.invalid/short.png"])
async def test_malformed_navigation_data_does_not_block_next_uploader(db, settings, bad_url):
    calls = []

    def handler(request):
        path = request.url.path
        calls.append(path)
        if path == "/x/web-interface/nav":
            url = bad_url if len(calls) == 1 else "https://test.invalid/" + "a" * 32 + ".png"
            data = {"wbi_img": {"img_url": url, "sub_url": "https://test.invalid/" + "b" * 32 + ".png"}}
        elif path == "/x/space/wbi/acc/info":
            data = {"mid": 394803911, "name": "测试 UP 主"}
        elif path == "/x/space/wbi/arc/search":
            data = {"list": {"vlist": []}, "page": {"count": 0}}
        else:
            raise AssertionError(path)
        return httpx.Response(200, json={"code": 0, "data": data})

    worker = Collector(db, settings, lambda cfg: BilibiliAdapter(cfg, transport=httpx.MockTransport(handler)))
    job_id = worker.start([2, 1], "full")["id"]
    await worker.task
    job = db.job(job_id)
    assert [(e.get("source_id"), e["category"]) for e in job["errors"]] == [(2, "schema")]
    assert job["checkpoints"]["1"]["state"] == "completed" and db.source(1)["last_complete_scan_at"]
    assert calls == ["/x/web-interface/nav"] * 2 + ["/x/space/wbi/acc/info", "/x/space/wbi/arc/search"]


@pytest.mark.parametrize("kind, response", [
    ("uploader", []), ("uploader", {"mid": 210887872, "name": ["CLANNADOR"]}),
    ("uploader", {"mid": 210887872, "name": 42}),
    ("series", []), ("series", {"meta": None}),
])
async def test_malformed_source_verification_does_not_stop_next_uploader(db, settings, video, kind, response):
    bad = db.source(2) if kind == "uploader" else db.add_source(
        "系列", "https://space.bilibili.com/123/channel/seriesdetail?sid=456")
    db.verified_source(bad["id"], {"uid": bad["uid"], "name": "原名称", "method": "profile_metadata"})

    class Adapter(FakeAdapter):
        resolve_source = BilibiliAdapter.resolve_source

        async def signed(self, path, params):
            if kind == "uploader" and params["mid"] == bad["uid"]:
                return response
            return {"mid": params["mid"], "name": "测试 UP 主"}

        async def request(self, path, params):
            return response

    worker = Collector(db, settings, lambda _: Adapter(video))
    job_id = worker.start([bad["id"], 1], "full")["id"]
    await worker.task
    job = db.job(job_id)
    assert [(e.get("source_id"), e["category"]) for e in job["errors"]] == [(bad["id"], "schema")]
    assert job["checkpoints"][str(bad["id"])]["state"] == "failed"
    assert db.source(bad["id"])["resolved_name"] == "原名称"
    assert job["checkpoints"]["1"]["state"] == "completed" and db.source(1)["entries"] == 2


@pytest.mark.parametrize("kind, response", [
    ("uploader", {"list": {"vlist": [None]}, "page": {"count": 1}}),
    ("uploader", {"list": {"vlist": []}, "page": {"count": False}}),
    ("uploader", {"list": {"vlist": []}, "page": {"count": 0.75}}),
    ("uploader", {"list": {"vlist": []}, "page": {"count": float("inf")}}),
    ("season", {"meta": None}),
    ("season", {"meta": {"mid": 123, "season_id": 456}, "archives": [], "page": {"total": -1}}),
    ("favorites", {"info": {"upper": {"mid": 123}, "id": 456, "media_count": 0}, "medias": [], "has_more": None}),
    ("search", []),
    ("search", {"result": {}, "numResults": 0, "numPages": 0}),
    ("search", {"result": [], "numResults": -1, "numPages": 0}),
    ("search", {"result": [], "numResults": 0, "numPages": 0.5}),
])
async def test_invalid_source_listing_does_not_stop_other_sources(db, settings, video, kind, response):
    if kind == "season":
        bad = db.add_source("合集", "https://space.bilibili.com/123/lists/456?type=season")
    elif kind == "favorites":
        bad = db.add_source("收藏夹", "https://space.bilibili.com/123/favlist?fid=456")
    elif kind == "search":
        bad = next(source for source in db.sources() if source["source_type"] == "search")
    else:
        bad = db.source(2)

    class Adapter(FakeAdapter):
        list_entries = BilibiliAdapter.list_entries

        async def signed(self, path, params):
            if params.get("mid") == "394803911":
                return {"list": {"vlist": [{"bvid": video["bvid"]}]}, "page": {"count": "1"}}
            return response

        async def request(self, path, params):
            return response

    worker = Collector(db, settings, lambda _: Adapter(video))
    job_id = worker.start([bad["id"], 1], "full")["id"]
    await worker.task
    job = db.job(job_id)
    assert [(e.get("source_id"), e["category"]) for e in job["errors"]] == [(bad["id"], "schema")]
    assert job["checkpoints"][str(bad["id"])]["state"] == "failed"
    failed = db.source(bad["id"])
    assert not failed["last_complete_scan_at"] and not failed["last_discovery_at"]
    assert job["checkpoints"]["1"]["state"] == "completed" and db.source(1)["entries"] == 2


@pytest.mark.parametrize("seconds, expected", [
    (-62_135_596_800, "0001-01-01T00:00:00+00:00"),
    (0, "1970-01-01T00:00:00+00:00"),
    (253_402_300_799, "9999-12-31T23:59:59+00:00"),
])
async def test_scan_preserves_representable_upload_times(db, settings, video, seconds, expected):
    adapter = FakeAdapter({**video, "pubdate": seconds})
    worker = Collector(db, settings, lambda _: adapter)
    job = worker.start([1], "full")
    await worker.task
    assert db.job(job["id"])["state"] == "completed"
    assert db.clip(video["bvid"] + ":100")["published_at"] == expected


async def test_coauthor_scan_resumes_and_reuses_verified_details(db, settings, video):
    adapter = FakeAdapter(video)
    worker = Collector(db, settings, lambda _: adapter)
    job = worker.start([2], 'full')
    await worker.task
    failed = db.job(job['id'])
    assert failed['state'] == 'failed' and failed['errors'][0]['category'] == 'video_identity'
    assert not db.source(2)['last_complete_scan_at']
    adapter.video['staff'] = [{'mid': 210887872, 'name': 'CLANNADOR', 'title': '导演'}]
    worker.resume(job['id'])
    await worker.task
    assert db.job(job['id'])['state'] == 'completed'
    assert db.source(2)['last_complete_scan_at'] and db.source(2)['last_error'] is None
    assert db.clip(video['bvid'] + ':100')['uploader_uid'] == '394803911'
    calls = len(adapter.video_calls)
    job = worker.start([2], 'incremental')
    await worker.task
    assert db.job(job['id'])['state'] == 'completed'
    assert len(adapter.video_calls) == calls


async def test_full_scan_reuses_only_videos_seen_by_another_source(db, settings, source, video, monkeypatch):
    video["staff"] = [{"mid": 210887872, "name": "CLANNADOR"}]
    shared = video["bvid"]
    second_only = "BV0000000001"
    db.save_video(source, {**video, "bvid": second_only}, [])
    db.execute("UPDATE videos SET fetched_at='2099-01-01T00:00:00+00:00' WHERE bvid=?", (second_only,))

    class Adapter(FakeAdapter):
        async def list_entries(self, source, page):
            bvids = [shared] if source["id"] == 1 else [shared, second_only]
            return Page(bvids, False, len(bvids))

    cache_reads = []
    one = db.one

    def track_reads(sql, args=()):
        if "raw_metadata" in sql:
            cache_reads.append(args[0])
        return one(sql, args)

    monkeypatch.setattr(db, "one", track_reads)
    adapter = Adapter(video)
    worker = Collector(db, settings, lambda _: adapter)
    job_id = worker.start([1, 2], "full")["id"]
    await worker.task
    assert db.job(job_id)["state"] == "completed"
    assert adapter.video_calls == [shared, second_only]
    assert cache_reads == [shared]


async def test_full_scan_marks_only_existing_missing_videos_unavailable(db, settings, source, video):
    db.save_video(source, video, [])
    bvids = [video["bvid"], "BV0000000002"]

    class MissingAdapter(FakeAdapter):
        async def get_video_details(self, bvid):
            raise UpstreamError("unavailable", "fixture video removed", code=-404)

    adapter = MissingAdapter(video, {1: Page(bvids, False, 2)})
    worker = Collector(db, settings, lambda _: adapter)
    job_id = worker.start([1], "full")["id"]
    await worker.task
    job = db.job(job_id)
    assert job["state"] == "completed"
    assert [row["bvid"] for row in job["checkpoints"]["1"]["unavailable"]] == bvids
    assert db.clip(video["bvid"] + ":100")["availability_status"] == "unavailable"
    assert db.one("SELECT bvid FROM videos WHERE bvid=?", (bvids[1],)) is None


@pytest.mark.parametrize("nontext_tag", [2025, None])
async def test_restored_nontext_tag_keeps_discovered_clips_in_review(db, settings, video, nontext_tag):
    backup = export_backup(db)
    discovery = next(row for row in backup["tables"]["sources"] if row["source_type"] == "search")
    required_tags = ["法里达", "直播切片", nontext_tag]
    discovery["required_tags"] = encode(required_tags)
    restore_backup(db, backup)
    discovered = "BV0000000001"

    class Adapter(FakeAdapter):
        async def list_entries(self, source, page):
            return Page([discovered if source["source_type"] == "search" else video["bvid"]], False, 1)

        async def get_video_tags(self, bvid):
            return ["法里达", "直播切片", "2025", ""]

    worker = Collector(db, settings, lambda _: Adapter(video))
    job_id = worker.start([discovery["id"], 1], "full")["id"]
    await worker.task
    assert db.job(job_id)["state"] == "completed"
    assert db.clip(discovered + ":100")["inclusion_status"] == "needs_review"
    assert db.clip(video["bvid"] + ":100")["inclusion_status"] == "included"
    assert db.source(discovery["id"])["required_tags"] == required_tags


async def test_cached_unrelated_video_reports_membership_mismatch(db, settings, source, video):
    db.save_video(source, video, ['法里达'])
    worker = Collector(db, settings, lambda _: FakeAdapter(video))
    job = worker.start([2], 'incremental')
    await worker.task
    failed = db.job(job['id'])
    assert failed['state'] == 'failed' and failed['errors'][0]['category'] == 'video_identity'
    assert db.source(2)['submissions'] == 0
    assert db.source(2)['last_refresh_at'] is None


async def test_incremental_does_not_claim_full_coverage(db,settings,video):
    adapter=FakeAdapter(video,{1:Page([video["bvid"]],True,99)})
    worker=Collector(db,settings,lambda _:adapter)
    job=worker.start([1],"incremental");await worker.task
    assert db.job(job["id"])["state"]=="completed"
    assert db.source(1)["last_refresh_at"] and db.source(1)["last_complete_scan_at"] is None


async def test_search_limit_never_claims_account_or_site_coverage(db,settings,video):
    source=next(s for s in db.sources() if s['source_type'] == 'search')
    adapter=FakeAdapter(video,{1:Page([video["bvid"]],True,999),2:Page(["BV0000000002"],True,999)})
    worker=Collector(db,settings,lambda _:adapter)
    job=worker.start([source["id"]],"full");await worker.task
    assert db.job(job["id"])["state"]=="completed"
    assert db.source(source["id"])["last_discovery_at"] and db.source(source["id"])["last_complete_scan_at"] is None


async def test_failed_scan_resumes_with_overlap_and_keeps_data(db,settings,video):
    adapter=FakeAdapter(video,{1:Page([video["bvid"]],True,2),2:Page(["BV0000000002"],False,2)},fail_at=2)
    worker=Collector(db,settings,lambda _:adapter)
    job=worker.start([1],"full");await worker.task
    assert db.job(job["id"])["state"]=="failed" and not db.source(1)["last_complete_scan_at"]
    assert db.overview()["submissions"]==1
    db.bookmark(video["bvid"]+":100",True)
    adapter.fail_at=None
    worker.resume(job["id"]);await worker.task
    assert db.job(job["id"])["state"]=="completed"
    assert db.overview()["submissions"]==2 and db.overview()["bookmarked"]==1
    assert adapter.calls==[1,2,1,2]
    assert len(adapter.video_calls)==2


@pytest.mark.parametrize("replace", [False, True])
async def test_full_uploader_resume_finds_new_head_even_if_count_is_unchanged(db, settings, video, replace):
    class PagedUploader(FakeAdapter):
        list_entries = BilibiliAdapter.list_entries

        async def signed(self, path, params):
            assert path == "/x/space/wbi/arc/search" and params["ps"] == 30
            page = params["pn"]
            self.calls.append(page)
            if page == 4 and not interrupted.is_set():
                interrupted.set()
                await asyncio.Event().wait()
            offset = (page - 1) * params["ps"]
            return {"list": {"vlist": [{"bvid": bvid} for bvid in upstream[offset:offset + params["ps"]]]},
                    "page": {"count": len(upstream)}}

        async def get_video_tags(self, bvid):
            tag_calls.append(bvid)
            return []

    interrupted = asyncio.Event()
    upstream = [f"BV{i:010d}" for i in range(100, 0, -1)]
    tag_calls = []
    video["pages"] = video["pages"][:1]
    adapter = PagedUploader(video)
    collector = Collector(db, settings, lambda _: adapter)
    job_id = collector.start([1], "full")["id"]
    await asyncio.wait_for(interrupted.wait(), timeout=15)
    await collector.close()
    assert db.job(job_id)["state"] == "interrupted" and db.job(job_id)["processed"] == 90
    original_head = upstream[0]
    db.bookmark(original_head + ":100", True)

    # The source changes while the app is closed. Replacing its first upload even
    # leaves the resumed boundary page and the advertised number of videos unchanged.
    if replace:
        upstream.pop(0)
    newest = "BV0000000101"
    upstream.insert(0, newest)
    restarted = Collector(db, settings, lambda _: adapter)
    restarted.resume(job_id)
    await restarted.task
    saved = db.job(job_id)
    assert saved["state"] == "completed" and db.source(1)["last_complete_scan_at"]
    assert saved["checkpoints"]["1"]["total"] == len(upstream)
    assert adapter.calls == [1, 2, 3, 4, 1, 2, 3, 4]
    assert len(tag_calls) == len(adapter.video_calls) == len(set(adapter.video_calls)) == 101
    assert db.clip(newest + ":100") and db.clip(original_head + ":100")["bookmarked"]
    assert saved["processed"] == 101


async def test_full_resume_does_not_count_removed_bvs_toward_short_current_listing(db, settings, video):
    a, b, c = (f"BV{i:010d}" for i in range(1, 4))
    adapter = FakeAdapter(video, {1: Page([a], True, 3), 2: Page([b], True, 3)}, fail_at=3)
    worker = Collector(db, settings, lambda _: adapter)
    job_id = worker.start([1], "full")["id"]
    await worker.task
    assert db.job(job_id)["processed"] == 2
    db.bookmark(a + ":100", True)

    # The source now advertises only two videos. Seeing just B cannot certify
    # the pass even though the interrupted task checked both A and B in the past.
    adapter.fail_at = None
    adapter.pages = {1: Page([b], False, 2)}
    worker.resume(job_id)
    await worker.task
    saved = db.job(job_id)
    assert saved["state"] == "failed" and saved["errors"][0]["category"] == "pagination"
    assert not db.source(1)["last_complete_scan_at"] and db.clip(a + ":100")["bookmarked"]
    assert adapter.video_calls == [a, b] and adapter.calls == [1, 2, 3, 1]

    adapter.pages = {1: Page([b, c], False, 2)}
    worker.resume(job_id)
    await worker.task
    assert db.job(job_id)["state"] == "completed" and db.source(1)["last_complete_scan_at"]
    assert adapter.video_calls == [a, b, c] and db.job(job_id)["processed"] == 3


async def test_full_scan_rejects_mid_pass_total_change_until_explicit_resume(db, settings, video):
    a, b = (f"BV{i:010d}" for i in range(1, 3))
    adapter = FakeAdapter(video, {1: Page([a], True, 3), 2: Page([b], False, 2)})
    worker = Collector(db, settings, lambda _: adapter)
    job_id = worker.start([1], "full")["id"]
    await worker.task
    assert db.job(job_id)["errors"][0]["category"] == "pagination"
    assert not db.source(1)["last_complete_scan_at"] and adapter.calls == [1, 2]
    adapter.pages[1] = Page([a], True, 2)
    worker.resume(job_id)
    await worker.task
    assert db.job(job_id)["state"] == "completed" and adapter.video_calls == [a, b]


async def test_repeated_page_cannot_complete(db,settings,video):
    adapter=FakeAdapter(video,{1:Page([video["bvid"]],True,2),2:Page([video["bvid"]],True,2)})
    worker=Collector(db,settings,lambda _:adapter)
    job=worker.start([1],"full");await worker.task
    assert db.job(job["id"])["errors"][0]["category"]=="pagination"
    assert not db.source(1)["last_complete_scan_at"]


async def test_reordered_repeated_page_still_cannot_complete(db, settings, video):
    a, b, c = 'BV0000000001', 'BV0000000002', 'BV0000000003'
    adapter = FakeAdapter(video, {1: Page([a, b, c], True, 9), 2: Page([b, a], True, 9)})
    worker = Collector(db, settings, lambda _: adapter)
    job = worker.start([1], 'full')
    await worker.task
    assert db.job(job['id'])['errors'][0]['category'] == 'pagination'
    assert not db.source(1)['last_complete_scan_at']


async def test_short_enumeration_remains_incomplete(db,settings,video):
    adapter=FakeAdapter(video,{1:Page([video["bvid"]],False,4)})
    worker=Collector(db,settings,lambda _:adapter)
    job=worker.start([1],"full");await worker.task
    assert db.job(job["id"])["state"]=="failed"
    assert db.job(job["id"])["errors"][0]["category"]=="pagination"


async def test_restriction_pauses_entire_job(db,settings,video):
    adapter=FakeAdapter(video)
    async def restricted(source):raise UpstreamError("restricted","test restriction",code=-352)
    adapter.resolve_source=restricted
    worker=Collector(db,settings,lambda _:adapter)
    job=worker.start([1,2,3,4],"full");await worker.task
    saved=db.job(job["id"])
    assert saved["state"]=="paused"
    assert saved["checkpoints"]["1"]["state"]=="failed"
    assert all(saved["checkpoints"][str(sid)]["state"]=="pending" and saved["checkpoints"][str(sid)]["attempted_at"] is None for sid in (2,3,4))
    assert db.source(1)["last_error"]["upstream_code"]==-352
    assert db.source(1)["verification_status"]=="pending"


async def test_cancel_then_resume_without_losing_progress(db,settings,video):
    adapter=FakeAdapter(video)
    worker=Collector(db,settings,lambda _:adapter)
    job=worker.start([1],"full");worker.cancel(job["id"]);await worker.task
    assert db.job(job["id"])["state"]=="cancelled"
    worker.resume(job["id"]);await worker.task
    assert db.job(job["id"])["state"]=="completed"


async def test_one_job_at_a_time(db,settings,video):
    worker=Collector(db,settings,lambda _:FakeAdapter(video))
    worker.start([1],"full")
    with pytest.raises(ValueError):worker.start([2],"full")
    await worker.task


def test_resume_keeps_validated_sources_locked_until_the_job_is_queued(db, settings, monkeypatch):
    worker = Collector(db, settings)
    monkeypatch.setattr(worker, "_schedule", db.job)
    job_id = worker.start([1], "full")["id"]
    db.execute("UPDATE sync_jobs SET state='cancelled',cancel_requested=1 WHERE id=?", (job_id,))
    connect = db.connect
    attempts = []
    with connect() as editor:
        editor.execute("PRAGMA busy_timeout=0")

        def try_disable_source(statement):
            if attempts or not statement.startswith("UPDATE sync_jobs"):
                return
            try:
                editor.execute("UPDATE sources SET enabled=0 WHERE id=1")
                editor.commit()
                attempts.append("edited")
            except sqlite3.OperationalError as error:
                attempts.append(str(error))

        @contextmanager
        def observed_connection():
            with connect() as con:
                con.set_trace_callback(try_disable_source)
                yield con

        monkeypatch.setattr(db, "connect", observed_connection)
        resumed = worker.resume(job_id)
    assert attempts == ["database is locked"]
    assert resumed["state"] == "queued" and resumed["cancel_requested"] == 0
    assert db.source(1)["enabled"]


@pytest.mark.parametrize("edit", [{"enabled": False}, {"url": "123456"}])
def test_source_edit_before_resume_preserves_the_stopped_job(db, settings, monkeypatch, edit):
    worker = Collector(db, settings)
    monkeypatch.setattr(worker, "_schedule", db.job)
    job_id = worker.start([1], "full")["id"]
    db.execute("UPDATE sync_jobs SET state='cancelled',cancel_requested=1 WHERE id=?", (job_id,))
    before = db.job(job_id)
    db.update_source(1, edit)
    with pytest.raises(ValueError):
        worker.resume(job_id)
    assert db.job(job_id) == before


async def test_account_change_cancels_unstarted_job_and_allows_next(db,settings,video):
    worker=Collector(db,settings,lambda _:FakeAdapter(video))
    job=worker.start([1], 'incremental')
    await worker.stop()
    assert db.job(job['id'])['state']=='cancelled'
    assert not db.overview()['entries']
    next_job=worker.start([1], 'incremental')
    await worker.task
    assert db.job(next_job['id'])['state']=='completed'


async def test_account_logout_stops_inflight_requests_and_keeps_bookmarks(db,settings,video):
    from farida.auth import BilibiliLogin
    from farida.session import SessionStore
    started,closed=asyncio.Event(),asyncio.Event()
    adapter=FakeAdapter(video)
    async def blocking(source):
        started.set()
        await asyncio.Event().wait()
    async def close():closed.set()
    adapter.resolve_source=blocking;adapter.close=close
    db.save_video(db.source(1),video,[])
    db.bookmark(video['bvid']+':100',True)
    SessionStore(settings).save('SESSDATA=synthetic',{'uid':'123','name':'测试'})
    worker=Collector(db,settings,lambda _:adapter)
    login=BilibiliLogin(settings,before_change=worker.stop)
    job=worker.start([1],'incremental')
    await asyncio.wait_for(started.wait(),2)
    await login.logout()
    assert closed.is_set() and worker.task.done()
    assert db.job(job['id'])['state']=='cancelled'
    assert db.overview()['bookmarked']==1
    assert SessionStore(settings).cookie_header()==''
    await login.close()


def test_restart_marks_jobs_interrupted(db,settings):
    db.execute("INSERT INTO sync_jobs(id,source_ids,mode,state,started_at,heartbeat) VALUES('restart','[1]','full','running',?,?)",(now(),now()))
    fresh=Database(settings.db_path);fresh.initialize()
    assert fresh.job("restart")["state"]=="interrupted"


async def test_cancel_before_advancing_page_with_previously_seen_videos(db, settings, video):
    first, second = video["bvid"], "BV0000000002"
    adapter = FakeAdapter(video, {1: Page([first], True, 2), 2: Page([second, first], False, 2)})
    worker = Collector(db, settings, lambda _: adapter)
    # Request cancellation when the new video commits, just before the overlapping entry.
    db.execute("""CREATE TRIGGER cancel_after_second AFTER UPDATE OF processed ON sync_jobs
        WHEN OLD.processed=1 AND NEW.processed=2 BEGIN
        UPDATE sync_jobs SET cancel_requested=1 WHERE id=NEW.id; END""")
    job_id = worker.start([1], "full")["id"]
    await worker.task
    saved = db.job(job_id)
    assert saved["state"] == "cancelled" and saved["checkpoints"]["1"]["page"] == 2
    worker.resume(job_id)
    await worker.task
    assert db.job(job_id)["state"] == "completed"
    assert adapter.video_calls == [first, second]


@pytest.mark.parametrize("second_cached", [True, False])
async def test_incremental_cancel_before_next_cache_lookup(db, settings, source, video, second_cached):
    first, second = video["bvid"], "BV0000000002"
    db.save_video(source, video, [])
    if second_cached:
        db.save_video(source, {**video, "bvid": second}, [])
    adapter = FakeAdapter(video, {1: Page([first, second], False, 2)})
    worker = Collector(db, settings, lambda _: adapter)
    db.execute("""CREATE TRIGGER cancel_after_first AFTER UPDATE OF processed ON sync_jobs
        WHEN OLD.processed=0 AND NEW.processed=1 BEGIN
        UPDATE sync_jobs SET cancel_requested=1 WHERE id=NEW.id; END""")
    job_id = worker.start([1], "incremental")["id"]
    await worker.task
    saved = db.job(job_id)
    assert saved["state"] == "cancelled" and saved["checkpoints"]["1"]["seen"] == [first]
    assert adapter.video_calls == []

    worker.resume(job_id)
    await worker.task
    saved = db.job(job_id)
    assert saved["state"] == "completed" and saved["processed"] == 2
    assert adapter.video_calls == ([] if second_cached else [second])


async def test_refresh_reuses_fresh_metadata_without_fake_timestamp(db,settings,video,source):
    db.save_video(source,video,["法里达","翻唱"])
    db.execute("UPDATE videos SET stats_fetched_at=? WHERE bvid=?", ("2020-01-02T00:00:00+00:00", video["bvid"]))
    clip_id = video["bvid"] + ":100"
    before = db.clip(clip_id)
    adapter=FakeAdapter(video);worker=Collector(db,settings,lambda _:adapter)
    job = worker.start([1], "incremental")
    await worker.task
    assert db.job(job["id"])["state"] == "completed"
    assert not adapter.video_calls
    after = db.clip(clip_id)
    for field in ("tags", "fetched_at", "stats_fetched_at", "provenance"):
        assert after[field] == before[field]


@pytest.mark.parametrize("repair_on", ["restore", "reopen"])
async def test_repaired_tag_arrays_keep_cached_clips_usable(db, settings, video, source, repair_on):
    bvid = video["bvid"]
    untagged = "BV0000000001"
    db.save_video(source, {**video, "bvid": untagged}, [])
    db.save_video(source, video, [])
    clip_id = bvid + ":200"
    db.bookmark(clip_id, True)
    tags = ["翻唱", "", "法里达", "翻唱"]
    mixed = encode([tags[0], None, *tags[1:], {"label": "broken-tag-marker"}])
    if repair_on == "restore":
        backup = export_backup(db)
        next(row for row in backup["tables"]["videos"] if row["bvid"] == bvid)["tags"] = mixed
        restore_backup(db, backup)
    else:
        db.execute("UPDATE videos SET tags=? WHERE bvid=?", (mixed, bvid))
        db.initialize()
    assert db.clip(untagged + ":100")["tags"] == []
    assert db.clip(clip_id)["tags"] == tags
    adapter = FakeAdapter(video)
    worker = Collector(db, settings, lambda _: adapter)
    job = worker.start([source["id"]], "incremental")
    await worker.task
    assert db.job(job["id"])["state"] == "completed" and adapter.video_calls == []
    clip = db.clip(clip_id)
    assert clip["tags"] == tags and clip["bookmarked"]


@pytest.mark.parametrize("mode", ["full", "incremental"])
@pytest.mark.parametrize("timestamp", ["unknown", "2026-01-01T12:00:00", "9999-01-01T00:00:00+00:00"])
async def test_scan_refreshes_a_restored_video_with_an_unusable_cache_time(db, settings, video, source, mode, timestamp):
    db.save_video(source, video, [])
    clip_id = video["bvid"] + ":100"
    db.bookmark(clip_id, True)
    backup = export_backup(db)
    backup["tables"]["videos"][0]["fetched_at"] = timestamp
    restore_backup(db, backup)

    adapter = FakeAdapter(video)
    worker = Collector(db, settings, lambda _: adapter)
    job = worker.start([source["id"]], mode)
    await worker.task
    assert db.job(job["id"])["state"] == "completed"
    assert adapter.video_calls == [video["bvid"]]
    clip = db.clip(clip_id)
    assert clip["fetched_at"] != timestamp and clip["bookmarked"]


@pytest.mark.parametrize("optional_text", [{}, {"desc": None}])
async def test_scan_accepts_an_absent_description(db, settings, video, source, optional_text):
    del video["desc"]
    video.update(optional_text)
    adapter = FakeAdapter(video)
    worker = Collector(db, settings, lambda _: adapter)
    for mode in ("full", "incremental"):
        job = worker.start([source["id"]], mode)
        await worker.task
        assert db.job(job["id"])["state"] == "completed"
    assert adapter.video_calls == [video["bvid"]]
    assert db.clip(video["bvid"] + ":100")["description"] == ""


@pytest.mark.parametrize("stats", [None, []])
async def test_scan_keeps_clips_when_video_statistics_are_unavailable(db, settings, video, stats):
    first, second = video["bvid"], "BV0000000002"

    class Adapter(FakeAdapter):
        async def get_video_details(self, bvid):
            data = await super().get_video_details(bvid)
            if bvid == first:
                data["stat"] = stats
            return data

    adapter = Adapter(video, {1: Page([first, second], False, 2)})
    worker = Collector(db, settings, lambda _: adapter)
    for mode in ("full", "incremental"):
        job = worker.start([1], mode)
        await worker.task
        assert db.job(job["id"])["state"] == "completed"
        assert set(db.clip(first + ":100")["statistics"].values()) == {None}
        assert db.clip(second + ":100")["statistics"]["view"] == 42
    assert adapter.video_calls == [first, second]


@pytest.mark.parametrize("duration,part_duration,expected_video,expected_part", [
    ({"seconds": 300}, 0, None, 0),
    (300, 2**63, 300, None),
    (0, 150, 0, 150),
    (False, -1, None, None),
])
async def test_optional_durations_during_scan_and_cache_reuse(
        db, settings, video, duration, part_duration, expected_video, expected_part):
    bvid = video["bvid"]
    video["duration"] = duration
    video["pages"][0]["duration"] = part_duration
    adapter = FakeAdapter(video)
    worker = Collector(db, settings, lambda _: adapter)
    for mode in ("full", "incremental"):
        job = worker.start([1], mode)
        await worker.task
        assert db.job(job["id"])["state"] == "completed"
        stored = db.one("SELECT duration_seconds FROM videos WHERE bvid=?", (bvid,))
        assert stored["duration_seconds"] == expected_video
        assert db.clip(bvid + ":100")["duration_seconds"] == expected_part
        assert db.clip(bvid + ":200")["duration_seconds"] == 150
    assert adapter.video_calls == [bvid]


@pytest.mark.parametrize("picture,expected", [
    ({"url": "unknown format"}, None), ([], None),
    ("http://i0.hdslb.com/test.jpg", "https://i0.hdslb.com/test.jpg"),
])
async def test_thumbnail_metadata_during_scan_and_cache_reuse(db, settings, video, picture, expected):
    video["pic"] = picture
    adapter = FakeAdapter(video)
    worker = Collector(db, settings, lambda _: adapter)
    for mode in ("full", "incremental"):
        job = worker.start([1], mode)
        await worker.task
        assert db.job(job["id"])["state"] == "completed"
        clip = db.clip(video["bvid"] + ":100")
        assert clip["thumbnail_url"] == expected
        assert clip["playback_url"].endswith("/?p=1")
    assert adapter.video_calls == [video["bvid"]]


async def test_incomplete_refresh_keeps_the_previous_parts_until_retry(db, settings, source, video):
    db.save_video(source, video, [])
    second = video["bvid"] + ":200"
    db.bookmark(second, True)
    adapter = FakeAdapter({**video, "videos": "2", "pages": video["pages"][:1]})
    worker = Collector(db, settings, lambda _: adapter)
    job_id = worker.start([source["id"]], "full")["id"]
    await worker.task
    assert db.job(job_id)["state"] == "failed"
    assert not db.source(source["id"])["last_complete_scan_at"]
    assert db.overview()["bookmarked"] == 1 and db.clip(second)["playback_url"].endswith("/?p=2")

    adapter.video["pages"] = video["pages"]
    worker.resume(job_id)
    await worker.task
    assert db.job(job_id)["state"] == "completed"
    assert db.source(source["id"])["last_complete_scan_at"]


@pytest.mark.parametrize("overrides", [
    None, {"pages": []}, {"pages": [None]}, {"bvid": "BV0000000002"},
    {"pages": [{"cid": 100, "page": 1}]},
    {"pages": [{"cid": 100, "page": 2}, {"cid": 200, "page": 1}]},
    {"videos": "3"},
], ids=["empty-detail", "no-parts", "invalid-part", "wrong-video", "missing-part", "swapped-parts", "wrong-count"])
async def test_refresh_repairs_inconsistent_restored_video(db, settings, video, source, overrides):
    db.save_video(source, video, [])
    bvid = video["bvid"]
    clip_id = bvid + ":200"
    db.annotate([clip_id], {"display_song_title": "我的歌名"})
    db.bookmark(clip_id, True)
    backup = export_backup(db)
    backup["tables"]["videos"][0]["raw_metadata"] = encode({**video, **overrides} if overrides else {})
    restore_backup(db, backup)
    adapter = FakeAdapter(video)
    worker = Collector(db, settings, lambda _: adapter)

    for _ in range(2):
        job = worker.start([source["id"]], "incremental")
        await worker.task
        saved = db.job(job["id"])
        assert saved["state"] == "completed"
        assert saved["checkpoints"][str(source["id"])]["seen"] == [bvid]
        assert adapter.video_calls == [bvid]
    assert db.source(source["id"])["submissions"] == 1
    clip = db.clip(clip_id)
    assert clip["bookmarked"] and clip["active"] and clip["playback_url"].endswith("/?p=2")
    assert clip["display_song_title"] == "我的歌名" and "翻唱" in clip["tags"]


@pytest.mark.parametrize("incremental", [True, False])
async def test_restored_cache_with_broken_text_can_be_reused(db, settings, source, video, incremental):
    db.save_video(source, video, ["翻唱"])
    clip_id = video["bvid"] + ":100"
    db.annotate([clip_id], {"display_song_title": "我的歌名"})
    backup = export_backup(db)
    stored = backup["tables"]["videos"][0]
    stored["raw_metadata"] = json.dumps({**video, "desc": "前\ud800后🎵"})
    restore_backup(db, backup)

    if incremental:
        adapter = FakeAdapter(video)
        worker = Collector(db, settings, lambda _: adapter)
        job = worker.start([source["id"]], "incremental")
        await worker.task
        assert db.job(job["id"])["state"] == "completed"
        assert adapter.video_calls == []
    else:
        db.reuse_video(source, stored)
    clip = db.clip(clip_id)
    assert clip["description"] == "前�后🎵"
    assert clip["display_song_title"] == "我的歌名" and clip["fetched_at"] == stored["fetched_at"]


async def test_tag_failure_does_not_mark_available_video_deleted(db,settings,video,source):
    db.save_video(source,video,['法里达','翻唱'])
    adapter=FakeAdapter(video)
    async def missing_tags(bvid):raise UpstreamError('unavailable','fixture tag endpoint failure',code=-404)
    adapter.get_video_tags=missing_tags
    worker=Collector(db,settings,lambda _:adapter)
    job=worker.start([1],'full');await worker.task
    assert db.job(job['id'])['state']=='failed'
    assert db.clip(video['bvid']+':100')['availability_status']=='available'
    assert db.source(1)['last_complete_scan_at'] is None


async def test_cancel_interrupts_inflight_request_and_resume_keeps_saved_clips(db, settings, video):
    first, second = video['bvid'], 'BV0000000002'
    adapter = FakeAdapter(video, {1: Page([first, second], False, 2)})
    started = asyncio.Event()
    closing = asyncio.Event()
    release = asyncio.Event()
    interrupted = asyncio.Event()
    original_details = adapter.get_video_details

    async def delayed_details(bvid):
        if bvid == second:
            started.set()
            try:
                await asyncio.Event().wait()
            finally:
                interrupted.set()
        return await original_details(bvid)

    async def close():
        closing.set()
        await release.wait()

    adapter.get_video_details = delayed_details
    adapter.close = close
    collector = Collector(db, settings, lambda _: adapter)
    job_id = collector.start([1], 'incremental')['id']
    await asyncio.wait_for(started.wait(), 2)
    collector.cancel(job_id)
    try:
        await asyncio.wait_for(closing.wait(), 2)
        assert interrupted.is_set()
        collector.cancel(job_id)
        shutdown = asyncio.create_task(collector.close())
        await asyncio.sleep(0)
        assert not shutdown.done()
    finally:
        release.set()
    await asyncio.wait_for(shutdown, 2)
    saved = db.job(job_id)
    assert saved['state'] == 'cancelled'
    assert saved['checkpoints']['1']['seen'] == [first]
    adapter.get_video_details = original_details
    collector.resume(job_id)
    await collector.task
    assert db.job(job_id)['state'] == 'completed'
    assert adapter.video_calls == [first, second]
    assert db.source(1)['submissions'] == 2


async def test_shutdown_before_worker_starts_leaves_resumable_job(db, settings, video):
    adapter = FakeAdapter(video)
    collector = Collector(db, settings, lambda _: adapter)
    job_id = collector.start([1], 'incremental')['id']
    await collector.close()
    assert db.job(job_id)['state'] == 'interrupted'
    assert adapter.calls == []
    collector.resume(job_id)
    await collector.task
    assert db.job(job_id)['state'] == 'completed'


@pytest.mark.parametrize("pages, expected_state", [
    ([[{"type": 12, "id": 11}], [{"type": 24, "id": 11}], [{"type": 2, "bvid": "BV1br4y1R7BP"}]], "completed"),
    ([[{"type": 12, "id": 11}], [{"type": 12, "id": 11}]], "failed"),
    ([[{"type": 12, "id": 11}, {"type": 24, "id": 11}], [{"type": 24, "id": 11}, {"type": 12, "id": 11}], []], "failed"),
    ([[], [{"type": 2, "bvid": "BV1br4y1R7BP"}]], "failed"),
], ids=["articles-and-audio-before-video", "repeated-page", "reordered-repeated-page", "empty-page-with-more"])
async def test_favorites_cursor_uses_all_resources_but_only_collects_videos(db, settings, video, pages, expected_state):
    source = db.add_source("收藏夹", "https://space.bilibili.com/123/favlist?fid=456")
    calls = []
    def response(request):
        path = request.url.path
        calls.append(path)
        if path == "/x/web-interface/nav":
            data = {"wbi_img": {"img_url": "https://test.invalid/" + "a"*32 + ".png",
                                "sub_url": "https://test.invalid/" + "b"*32 + ".png"}}
        elif path == "/x/space/wbi/acc/info":
            data = {"mid": 123, "name": "收藏者"}
        elif path == "/x/v3/fav/resource/list":
            page = int(request.url.params["pn"])
            data = {"info": {"upper": {"mid": 123}, "id": 456, "media_count": sum(map(len, pages))},
                    "medias": pages[page-1], "has_more": page < len(pages)}
        elif path == "/x/web-interface/view":
            assert request.url.params["bvid"] == video["bvid"]
            data = video
        elif path == "/x/tag/archive/tags":
            data = [{"tag_name": "法里达"}]
        else:
            raise AssertionError(path)
        return httpx.Response(200, json={"code": 0, "data": data})

    settings.incremental_pages = 3
    collector = Collector(db, settings, lambda cfg: BilibiliAdapter(cfg, transport=httpx.MockTransport(response)))
    job_id = collector.start([source["id"]], "incremental")["id"]
    await collector.task
    job = db.job(job_id)
    assert job["state"] == expected_state
    if expected_state == "completed":
        assert calls.count("/x/v3/fav/resource/list") == 3
        assert calls.count("/x/web-interface/view") == calls.count("/x/tag/archive/tags") == 1
        assert job["checkpoints"][str(source["id"])]["seen"] == [video["bvid"]]
        assert db.source(source["id"])["submissions"] == 1
    else:
        assert job["errors"][0]["category"] == "pagination"
        assert "/x/web-interface/view" not in calls
        assert db.source(source["id"])["last_refresh_at"] is None


@pytest.mark.parametrize("more, done", [(True, False), ("true", "false"), ("1", "0")])
@pytest.mark.parametrize("total, expected_state", [(0, "completed"), (3, "completed"), (4, "failed")])
async def test_full_favorites_counts_distinct_resources_before_marking_complete(
        db, settings, video, total, expected_state, more, done):
    source = db.add_source("收藏夹", "https://space.bilibili.com/123/favlist?fid=456")
    previous = "2020-01-01T00:00:00+00:00"
    db.execute("UPDATE sources SET last_complete_scan_at=? WHERE id=?", (previous, source["id"]))
    article = {"type": 12, "id": 11}
    pages = [[article, {"type": 2, "bvid": video["bvid"]}], [article, {"type": 24, "id": 11}]] if total else [[]]

    class Adapter(FakeAdapter):
        list_entries = BilibiliAdapter.list_entries

        async def request(self, path, params):
            page = params["pn"]
            self.calls.append(page)
            return {"info": {"upper": {"mid": 123}, "id": 456, "media_count": total},
                    "medias": pages[page - 1], "has_more": more if page < len(pages) else done}

    adapter = Adapter(video)
    collector = Collector(db, settings, lambda _: adapter)
    job_id = collector.start([source["id"]], "full")["id"]
    await collector.task
    job = db.job(job_id)
    assert adapter.calls == list(range(1, len(pages) + 1))
    assert job["state"] == expected_state
    assert adapter.video_calls == ([video["bvid"]] if total else [])
    completion = db.source(source["id"])["last_complete_scan_at"]
    if expected_state == "failed":
        assert job["errors"][0]["category"] == "pagination" and completion == previous
    else:
        assert completion and completion != previous


async def test_incremental_refresh_repairs_legacy_uploader_evidence_and_preserves_manual_changes(db, settings, video):
    source = db.source(1)
    db.verified_source(1, {"uid": source["uid"], "name": source["display_name"], "method": "fixture"})
    db.execute("UPDATE sources SET singing_collection=1 WHERE id=1")
    video.update(title="工作室日常记录", desc="")
    for part in video["pages"]:
        part["part"] = "现场记录"
    source = db.source(1)
    assert not source["singing_collection"] and not db.sources()[0]["singing_collection"]
    assert classify(video, video["pages"][0], [], {**source, "singing_collection": 1})[1] == "needs_review"
    db.save_video(source, video, [])
    auto, manual = [f"{video['bvid']}:{part['cid']}" for part in video["pages"]]
    db.execute("UPDATE annotations SET inclusion_status='included',classification_version='rules-1' WHERE clip_id IN (?,?)",
               (auto, manual))
    db.annotate([manual], {"inclusion_status": "included", "display_song_title": "我的曲名", "notes": "保留"})
    db.bookmark(manual, True)
    assert db.clip(auto)["inclusion_status"] == "included"

    adapter = FakeAdapter(video)
    collector = Collector(db, settings, lambda _: adapter)
    job = collector.start([1], "incremental")
    await collector.task
    assert db.job(job["id"])["state"] == "completed" and not adapter.video_calls
    automatic = db.clip(auto)
    assert automatic["inclusion_status"] == "needs_review" and automatic["classification_version"] == VERSION
    kept = db.clip(manual)
    assert (kept["inclusion_status"], kept["display_song_title"], kept["notes"], kept["bookmarked"]) == (
        "included", "我的曲名", "保留", 1)
    assert kept["classification_reason"] == "用户手动确认"
    assert db.update_source(1, {"display_name": "离落"})["singing_collection"] == 0
    assert db.one("SELECT singing_collection FROM sources WHERE id=1")["singing_collection"] == 0


@pytest.mark.parametrize("collection_first", [False, True])
async def test_shared_collection_evidence_survives_refresh_order(db, settings, video, collection_first):
    collection = db.add_source("歌唱合集", "https://space.bilibili.com/123/lists/456", singing_collection=True)
    discovery = next(s for s in db.sources() if s["source_type"] == "search")
    video.update(title="工作室现场", desc="")
    video["pages"][0]["part"] = "现场录制"
    video["pages"][1]["part"] = "闲聊"
    video["pages"].append({"cid": 300, "page": 3, "part": "个人选择", "duration": 10})
    first, mixed, manual = [f"{video['bvid']}:{part['cid']}" for part in video["pages"]]
    adapter = FakeAdapter(video)
    tag_calls = []
    async def no_tags(bvid):
        tag_calls.append(bvid)
        return []
    adapter.get_video_tags = no_tags
    worker = Collector(db, settings, lambda _: adapter)
    ids = [collection["id"], 1] if collection_first else [1, collection["id"]]
    for index, source_id in enumerate([*ids, discovery["id"]]):
        job = worker.start([source_id], "incremental")
        await worker.task
        assert db.job(job["id"])["state"] == "completed"
        if index == 0:
            assert db.clip(first)["inclusion_status"] == ("included" if collection_first else "needs_review")
            db.annotate([manual], {"display_song_title": "我的曲名", "inclusion_status": "excluded"})
        else:
            included = db.clip(first)
            assert included["inclusion_status"] == "included" and "歌唱合集" in included["classification_reason"]
            assert db.clip(mixed)["inclusion_status"] == "needs_review"
            saved = db.clip(manual)
            assert (saved["display_song_title"], saved["inclusion_status"]) == ("我的曲名", "excluded")
    assert adapter.calls == [1, 1, 1] and adapter.video_calls == tag_calls == [video["bvid"]]


async def test_first_scan_of_verified_singing_collection_classifies_with_fresh_identity(db, settings, video):
    source = db.add_source("歌唱合集", "https://space.bilibili.com/123/lists/456?type=season", singing_collection=True)
    assert source["verification_status"] == "pending"
    video.update(title="午夜录制", desc="", pages=video["pages"][:1])
    adapter = FakeAdapter(video)
    async def no_tags(bvid):
        return []
    adapter.get_video_tags = no_tags
    collector = Collector(db, settings, lambda _: adapter)
    job_id = collector.start([source["id"]], "incremental")["id"]
    await collector.task
    assert db.job(job_id)["state"] == "completed"
    assert db.source(source["id"])["verification_status"] == "verified"
    assert db.clip(video["bvid"] + ":100")["inclusion_status"] == "included"
