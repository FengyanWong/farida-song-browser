import asyncio
import hashlib
import json
import sqlite3
import uuid
from datetime import datetime, timezone

from .adapter import BilibiliAdapter, UpstreamError, cached_video_matches_parts, video_has_uploader
from .db import SCAN_PAUSE_CATEGORIES, decode_metadata, encode, now, updated_seen_ids


class Cancelled(Exception):
    pass


def _aware_timestamp(value):
    try:
        stamp = datetime.fromisoformat(value)
    except (ValueError, TypeError):
        return None
    return stamp if stamp.tzinfo is not None else None


class Collector:
    """One worker globally. Every verified video and checkpoint is committed separately."""
    def __init__(self, db, settings, adapter_factory=BilibiliAdapter):
        self.db, self.settings, self.adapter_factory = db, settings, adapter_factory
        self.task = None
        self._interruptible_job = None

    def start(self, source_ids, mode):
        if self.task and not self.task.done():
            raise ValueError("已有采集任务正在运行")
        job_id = uuid.uuid4().hex
        with self.db.connect() as con:
            # Keep source edits from changing the selected URLs before the job is queued.
            con.execute("BEGIN IMMEDIATE")
            select = "SELECT id,canonical_url FROM sources WHERE enabled=1"
            if source_ids:
                source_ids = list(dict.fromkeys(source_ids))
                urls = dict(con.execute(select + " AND id IN (SELECT value FROM json_each(?))",
                                        (encode(source_ids),)))
                if len(urls) != len(source_ids):
                    raise ValueError("所选来源不存在或已停用")
            else:
                urls = dict(con.execute(select + " ORDER BY id"))
                source_ids = list(urls)
                if not source_ids:
                    raise ValueError("请先启用至少一个来源")
            checkpoints = {str(sid): {"page":1,"seen":[],"page_hashes":{},"state":"pending",
                           "processed":0,"unavailable":[],"source_url":urls[sid],
                           "added_clips":0,"added_included":0,"attempted_at":None} for sid in source_ids}
            try:
                con.execute("INSERT INTO sync_jobs(id,source_ids,mode,state,checkpoints,started_at,heartbeat) "
                            "VALUES(?,?,?,'queued',?,?,?)", (job_id,encode(source_ids),mode,encode(checkpoints),now(),now()))
            except sqlite3.IntegrityError:
                raise ValueError("已有采集任务正在运行") from None
        return self._schedule(job_id)

    def resume(self, job_id):
        if self.task and not self.task.done():
            raise ValueError("已有采集任务正在运行")
        with self.db.connect() as con:
            con.execute("BEGIN IMMEDIATE")
            job = con.execute("SELECT state,mode,source_ids,checkpoints FROM sync_jobs WHERE id=?", (job_id,)).fetchone()
            if not job or job["state"] not in {"failed","paused","interrupted","cancelled"}:
                raise ValueError("此任务不能继续")
            sources = {row["id"]: row for row in con.execute(
                "SELECT id,canonical_url,source_type FROM sources WHERE enabled=1 "
                "AND id IN (SELECT value FROM json_each(?))", (job["source_ids"],))}
            if any(sid not in sources for sid in json.loads(job["source_ids"])):
                raise ValueError("请先重新启用任务中的来源")
            checkpoints = json.loads(job["checkpoints"])
            for key, cp in checkpoints.items():
                source = sources[int(key)]
                if cp.get("source_url") and cp["source_url"] != source["canonical_url"]:
                    raise ValueError("来源地址已更改，请新建扫描任务")
                if cp.get("state") != "completed":
                    cp["state"] = "pending"
                    cp.pop("index_fetched_at", None)
                    if job["mode"] == "full" and source["source_type"] in {"uploader", "season", "series", "favorites"}:
                        # Recheck earlier pages for reordering, retaining the BV details already committed.
                        cp.update(page=1, page_hashes={}, enumeration_finished=False)
                        cp.pop("current_page", None)
                        cp.pop("total", None)
            try:
                con.execute("UPDATE sync_jobs SET state='queued',checkpoints=?,errors='[]',finished_at=NULL,"
                            "cancel_requested=0,heartbeat=? WHERE id=?",
                            (encode(checkpoints), datetime.now(timezone.utc).isoformat(timespec="microseconds"), job_id))
            except sqlite3.IntegrityError:
                raise ValueError("已有采集任务正在运行") from None
        return self._schedule(job_id)

    def _schedule(self, job_id):
        self._interruptible_job = job_id
        self.task = asyncio.create_task(self.run(job_id))
        return self.db.job(job_id)

    def _interrupt(self, job_id):
        if self._interruptible_job == job_id:
            self._interruptible_job = None
            self.task.cancel()

    def cancel(self, job_id):
        self.db.execute("""UPDATE sync_jobs SET cancel_requested=1 WHERE id=?
            AND state IN ('queued','running')""", (job_id,))
        job = self.db.job(job_id)
        if not job:
            raise KeyError(job_id)
        # A queued task observes the flag before its first upstream request.
        if job["state"] == "running":
            self._interrupt(job_id)
        return job

    def check_cancel(self, job):
        if self.db.one("SELECT cancel_requested FROM sync_jobs WHERE id=?", (job["id"],))["cancel_requested"]:
            raise Cancelled()

    def _cached_video_unless_cancelled(self, job, bvid):
        # Read both in one connection. The left join keeps a cache miss distinct from cancellation.
        row = self.db.one(
            "SELECT videos.bvid,availability_status,fetched_at,raw_metadata,tags,stats_fetched_at,provenance, "
            "(SELECT json_group_object(cid,part_number) FROM parts "
            "WHERE video_bvid=videos.bvid AND active=1) AS active_parts "
            "FROM sync_jobs LEFT JOIN videos ON videos.bvid=? "
            "WHERE sync_jobs.id=? AND cancel_requested=0", (bvid, job["id"]),
        )
        if row is None:
            raise Cancelled()
        return row if row["bvid"] is not None else None

    async def close(self):
        if self.task and not self.task.done():
            job_id = self._interruptible_job
            if job_id is not None:
                self._interrupt(job_id)
            try:
                await self.task
            except asyncio.CancelledError:
                # A task cancelled before its coroutine starts has no finally block.
                if job_id is not None:
                    self.db.execute("""UPDATE sync_jobs SET state=CASE WHEN cancel_requested=1
                        THEN 'cancelled' ELSE 'interrupted' END,finished_at=?,heartbeat=?
                        WHERE id=? AND state='queued'""", (now(), now(), job_id))

    async def stop(self):
        """Finish active work before replacing or forgetting login credentials."""
        active = self.db.all("SELECT id FROM sync_jobs WHERE state IN ('queued','running')")
        for job in active:
            self.cancel(job['id'])
        await self.close()

    async def heartbeat(self, job_id):
        while True:
            await asyncio.sleep(10)
            self.db.execute("UPDATE sync_jobs SET heartbeat=? WHERE id=? AND state='running'", (now(),job_id))

    def _selected_source(self, source_id, expected_url):
        source = self.db.source(source_id, include_counts=False)
        if not source or not source["enabled"]:
            raise UpstreamError("source_changed", "采集来源已停用或不存在。")
        if expected_url and source["canonical_url"] != expected_url:
            raise UpstreamError("source_changed", "采集来源地址已更改，请重新更新。")
        return source

    def _save_public_index(self, source, songs, job, cp):
        seen = set(cp["seen"])
        retitled = set()
        if seen:
            # A curator can correct a title without changing the video link.
            # Reclassify only those videos, ignoring row order and duplicate credits.
            matched = {(row["bvid"], row["song_title"]): False for row in songs if row["bvid"] in seen}
            seen.clear()
            seen.update(bvid for bvid, _ in matched)
            with self.db.connect() as con:
                rows = con.execute("SELECT bvid,song_title FROM curated_songs WHERE source_id=?", (source["id"],))
                # Mark matches as we read them instead of retaining the old index too.
                rows.row_factory = None
                for credit in rows:
                    if credit in matched:
                        matched[credit] = True
                    elif credit[0] in seen:
                        retitled.add(credit[0])
            retitled.update(bvid for (bvid, _), found in matched.items() if not found)
            retitled.difference_update(item["bvid"] for item in cp.get("unavailable", []))
            seen.difference_update(retitled)
        self.db.save_songlist(source, songs)
        # A replaced link no longer counts as skipped on the refreshed list.
        cp["unavailable"] = [item for item in cp.get("unavailable", []) if item["bvid"] in seen]
        cp.update(page=1, page_hashes={}, seen=sorted(seen), processed=len(seen), state="pending", index_fetched_at=now())
        job["processed"] = sum(checkpoint.get("processed", 0) for checkpoint in job["checkpoints"].values())
        return retitled

    async def run(self, job_id):
        job = self.db.job(job_id)
        job["state"] = "running"
        self.db.save_job(job)
        adapter = None
        pulse = asyncio.create_task(self.heartbeat(job_id))
        try:
            adapter = self.adapter_factory(self.settings)
            # The independently hosted song index can update even if an uploader
            # later hits a Bilibili limit. Keep all BV lookups in the chosen order.
            public_ids = {row["id"] for row in self.db.all("SELECT id FROM sources WHERE source_type='songlist'")}
            retitled_bvids = set()
            stages = [(sid, True) for sid in job["source_ids"] if sid in public_ids]
            stages.extend((sid, False) for sid in job["source_ids"])
            for source_id, index_only in stages:
                self.check_cancel(job)
                cp = job["checkpoints"].setdefault(str(source_id), {"page":1,"seen":[],"page_hashes":{},"state":"pending","processed":0,"unavailable":[],"added_clips":0,"added_included":0})
                if cp["state"] in {"completed", "failed"}:
                    continue
                cp["state"] = "running"
                cp["attempted_at"] = now()
                cp.pop("finished_at", None)
                self.db.save_job(job)
                try:
                    source = self._selected_source(source_id, cp.get("source_url"))
                    cp.setdefault("source_url", source["canonical_url"])
                    if (source["source_type"] == "songlist") != (source_id in public_ids):
                        raise UpstreamError("source_changed", "采集来源类型已更改，请重新更新。")
                    if index_only or source_id not in public_ids:
                        identity = await adapter.resolve_source(source)
                        self.check_cancel(job)
                        if not self.db.one("SELECT id FROM sources WHERE id=? AND canonical_url=? AND enabled=1",
                                           (source_id, cp["source_url"])):
                            raise UpstreamError("source_changed", "采集来源已更改或停用，请重新更新。")
                        if index_only:
                            retitled_bvids.update(self._save_public_index(source, identity["songs"], job, cp))
                        self.db.verified_source(source_id, identity)
                        del identity  # Release the saved song rows before scanning videos.
                        if not index_only:
                            # Classification uses the freshly verified collection identity.
                            source = self._selected_source(source_id, cp["source_url"])
                    if not index_only:
                        await self.scan_source(adapter, source, job, cp, retitled_bvids)
                except UpstreamError as exc:
                    cp["state"] = "failed"
                    cp["finished_at"] = now()
                    error = {"source_id":source_id, **exc.as_dict()}
                    self.db.execute("UPDATE sources SET last_error=? WHERE id=? AND canonical_url=? AND enabled=1",
                                    (encode(error), source_id, cp.get("source_url")))
                    if not index_only and exc.category in SCAN_PAUSE_CATEGORIES:
                        job["errors"].insert(0, error)
                        job["state"] = "paused"
                        break
                    job["errors"].append(error)
                self.db.save_job(job)
            if job["state"] == "running":
                job["state"] = "failed" if job["errors"] else "completed"
        except Cancelled:
            job["state"] = "cancelled"
        except asyncio.CancelledError:
            job["state"] = "cancelled" if self.db.job(job_id)['cancel_requested'] else "interrupted"
        except Exception as exc:
            job["state"] = "failed"
            # Exception details may contain local paths/credentials; retain only a category.
            job["errors"].append({"category":"internal", "message":f"Local collector error ({type(exc).__name__}); committed data is preserved"})
        finally:
            # Repeated cancel, shutdown or logout must allow cleanup to finish.
            self._interruptible_job = None
            pulse.cancel()
            try:
                await pulse
            except asyncio.CancelledError:
                pass
            if adapter:
                await adapter.close()
            job["finished_at"] = now()
            self.db.save_job(job)

    async def scan_source(self, adapter, source, job, cp, retitled_bvids):
        # Bounded updates can resume with one overlapping page. Mutable full lists restart at the head.
        page_number = max(1, cp["page"] - 1)
        seen = set(cp["seen"])
        other_sources_seen = None

        def seen_in_job(bvid):
            nonlocal other_sources_seen
            if other_sources_seen is None:
                # Other checkpoints stay fixed while this source is being scanned.
                other_sources_seen = {
                    seen_id
                    for key, checkpoint in job["checkpoints"].items() if key != str(source["id"])
                    for seen_id in checkpoint.get("seen", ())
                }
            return bvid in other_sources_seen or bvid in retitled_bvids

        incremental = job["mode"] == "incremental"
        started_at = _aware_timestamp(job["started_at"])
        enumerated = set()
        kind = source["source_type"]
        check_total = kind == "songlist" or (job["mode"] == "full" and kind in {"uploader", "season", "series", "favorites"})
        first_total = None
        limit = self.settings.discovery_pages if kind == "search" else 10000 if kind == 'songlist' else self.settings.incremental_pages if incremental else 10000
        while page_number <= limit:
            self.check_cancel(job)
            page = await adapter.list_entries(source, page_number)
            self.check_cancel(job)
            cp["total"] = page.total
            cp["current_page"] = page_number
            cp["scope"] = "discovery" if kind == "search" else job["mode"]
            if check_total and page.total is not None:
                if first_total is not None and page.total != first_total:
                    raise UpstreamError("pagination", "来源条目数在扫描期间发生变化，请继续任务以重新核对列表。")
                first_total = page.total
            resource_ids = page.resource_ids if page.resource_ids is not None else page.bvids
            fingerprint = hashlib.sha256(encode(resource_ids).encode()).hexdigest()
            previous_page = cp["page_hashes"].get(fingerprint)
            if resource_ids and previous_page is not None and previous_page != page_number:
                raise UpstreamError("pagination", "Repeated page detected; source coverage remains incomplete")
            # Seen clips from an earlier attempt are valid resume overlap.
            # Only pages that repeat within this pass indicate no progress.
            if resource_ids and page.has_more and previous_page != page_number and all(key in enumerated for key in resource_ids):
                raise UpstreamError("pagination", "Pagination made no progress; source coverage remains incomplete")
            if not resource_ids and page.has_more:
                raise UpstreamError("pagination", "Empty page with more results; source coverage remains incomplete")
            cp["page_hashes"][fingerprint] = page_number
            enumerated.update(resource_ids)
            self.db.save_job(job)
            for bvid in page.bvids:
                if bvid in seen:
                    continue
                # A corrected title can reuse details verified earlier in this same job.
                check_cache = incremental or (started_at is not None and seen_in_job(bvid))
                if check_cache:
                    existing = self._cached_video_unless_cancelled(job, bvid)
                else:
                    self.check_cancel(job)
                    existing = None
                try:
                    available = existing is not None and existing["availability_status"] == "available"
                    fetched_at = _aware_timestamp(existing["fetched_at"]) if available else None
                    checked_at = datetime.now(timezone.utc)
                    if fetched_at is not None and fetched_at > checked_at:
                        fetched_at = None
                    fresh = fetched_at is not None and (
                        checked_at - fetched_at
                    ).total_seconds() < self.settings.stale_hours * 3600
                    # Song index updates can reuse verified part metadata regardless of age.
                    use_cached = incremental and available and (kind == "songlist" or fresh)
                    if not use_cached and fetched_at is not None and started_at is not None and fetched_at >= started_at:
                        use_cached = seen_in_job(bvid)
                    if use_cached:
                        data = decode_metadata(existing["raw_metadata"])
                        use_cached = cached_video_matches_parts(data, bvid, json.loads(existing["active_parts"]))
                    if not use_cached:
                        data = await adapter.get_video_details(bvid)
                    if kind == "uploader" and not video_has_uploader(data, source["uid"]):
                        raise UpstreamError("video_identity", f"Video {bvid} has no owner or coauthor matching source UID {source['uid']}")
                    if use_cached:
                        self.db.reuse_video(source, existing, collection_job=(job, cp), metadata=data)
                    else:
                        try:
                            tags = await adapter.get_video_tags(bvid)
                        except UpstreamError as exc:
                            if exc.category == "unavailable":
                                raise UpstreamError("schema", "Video is available, but its tag metadata is unavailable; scan remains incomplete", status=exc.status, code=exc.code) from None
                            raise
                        self.check_cancel(job)
                        self.db.save_video(source, data, tags, collection_job=(job, cp))
                except UpstreamError as exc:
                    if exc.category != "unavailable":
                        raise
                    cp["unavailable"].append({"bvid":bvid,**exc.as_dict()})
                    # A skipped lookup may still have a catalog row. UPDATE ignores missing IDs.
                    if existing or not check_cache:
                        self.db.execute("UPDATE videos SET availability_status='unavailable' WHERE bvid=?", (bvid,))
                    cp["seen"] = updated_seen_ids(cp["seen"], bvid)
                    cp["processed"] = len(cp["seen"])
                    job["processed"] = sum(c.get("processed", 0) for c in job["checkpoints"].values())
                    self.db.save_job(job)
                seen.add(bvid)
                await asyncio.sleep(0)
            # A resumed page may end with videos we skipped.
            self.check_cancel(job)
            cp["page"] = page_number + 1
            self.db.save_job(job)
            if not page.has_more:
                # Older saved BVs may have disappeared. Only this pass can establish current coverage.
                if check_total and first_total is not None and len(enumerated) != first_total:
                    raise UpstreamError("pagination", "本次列表中的不同条目数与来源公布的总数不一致。")
                cp["enumeration_finished"] = True
                break
            page_number += 1
        else:
            cp["enumeration_finished"] = False
            if kind != "search" and job["mode"] == "full":
                raise UpstreamError("pagination", "Full scan reached the safety page limit")
        self.check_cancel(job)
        cp["state"] = "completed"
        cp["finished_at"] = now()
        if kind == "search":
            # Search is always bounded discovery, even if its visible result pages terminate.
            self.db.execute("UPDATE sources SET last_discovery_at=?,last_error=NULL WHERE id=?", (now(),source["id"]))
        elif job["mode"] == "full":
            self.db.execute("UPDATE sources SET last_complete_scan_at=?,last_refresh_at=?,last_error=NULL WHERE id=?", (now(),now(),source["id"]))
        else:
            self.db.execute("UPDATE sources SET last_refresh_at=?,last_error=NULL WHERE id=?", (now(),source["id"]))
