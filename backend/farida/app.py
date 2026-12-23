import asyncio
import codecs
from collections import OrderedDict
from threading import Lock
import csv
import io
import json
import secrets
import sqlite3
import tempfile
import time
import webbrowser
from contextlib import ExitStack, asynccontextmanager
from datetime import date
from typing import Annotated, Literal
from urllib.parse import urlsplit
from uuid import UUID

from fastapi import FastAPI, HTTPException, Request, WebSocket, WebSocketDisconnect
from fastapi.responses import JSONResponse, Response, StreamingResponse
from fastapi.staticfiles import StaticFiles
from pydantic import AwareDatetime, BaseModel, ConfigDict, Field, TypeAdapter
from starlette.middleware.trustedhost import TrustedHostMiddleware
from starlette.background import BackgroundTask

from .config import Settings
from . import __version__
from .resources import resource_root
from .auth import BilibiliLogin
from .db import Database, PLAYER_STATE_SQL, PlaylistConflict, SourceConflict, SourceInUse
from .sync import Collector
from .lifetime import WindowLifetime
from .playback import Playback
from .player_state import PlayerState
from .backup import BackupTooLarge, LIMIT, open_latest_recovery, restore_validated_backup, validate_backup, write_backup


CatalogDate = AwareDatetime | date
CatalogSort = Literal["newest", "oldest", "title", "title_desc", "uploader", "uploader_desc", "discovered"]


class PydanticJSONResponse(JSONResponse):
    """Encode large JSON objects directly to UTF-8 without a second copy as text."""

    _encoder = TypeAdapter(dict[str, object] | list[dict[str, object]])

    def render(self, content):
        return self._encoder.dump_json(content)


def with_exact_id(record):
    # Restored SQLite IDs can exceed the range of exact JavaScript integers.
    if abs(record["id"]) >= 2**53:
        record["id_text"] = str(record["id"])
    return record


def with_exact_source_ids(result):
    for source in result["sources"]:
        with_exact_id(source)
    return result


def csv_cell(value):
    if not value:
        return value
    # Detect spreadsheet formulas after whitespace, preserving the original spacing.
    text = str(value)
    stripped = text.lstrip()
    return "'" + text if stripped and stripped[0] in "=+-@" else value


class DownloadResponse(StreamingResponse):
    """Own the completed spool until the HTTP download finishes or disconnects."""

    chunk_size = 32 * 1024
    # Batch small row writes to disk for both catalog exports and manual backups.
    buffer_size = max(io.DEFAULT_BUFFER_SIZE, chunk_size)

    def __init__(self, stream, media_type, filename):
        self.stream = stream
        size = stream.seek(0, 2)
        stream.seek(0)
        super().__init__(self.chunks(), media_type=media_type, headers={
            "Content-Disposition": f"attachment; filename={filename}", "Content-Length": str(size),
        })

    def chunks(self):
        while chunk := self.stream.read(self.chunk_size):
            yield chunk

    async def __call__(self, scope, receive, send):
        try:
            await super().__call__(scope, receive, send)
        finally:
            self.stream.close()


class Model(BaseModel):
    model_config = ConfigDict(extra="forbid")


class SourceCreate(Model):
    display_name: str = Field(default="", max_length=120)
    url: str = Field(min_length=1,max_length=1000)
    singing_collection: bool = False


class SourceExpected(Model):
    # Compare restored values verbatim, even when they exceed today's input limits.
    canonical_url: str
    display_name: str | None = None
    enabled: bool | None = None
    singing_collection: bool | None = None


class SourceUpdate(Model):
    expected: SourceExpected | None = None
    display_name: str | None = Field(default=None,min_length=1,max_length=120)
    url: str | None = Field(default=None,min_length=1,max_length=1000)
    enabled: bool | None = None
    singing_collection: bool | None = None


class Annotation(Model):
    inclusion_status: Literal["included","excluded","needs_review"] | None = None
    display_song_title: str | None = Field(default=None,min_length=1,max_length=500)
    song_group: str | None = Field(default=None,max_length=200)
    notes: str | None = Field(default=None,max_length=5000)


class BulkAnnotation(Model):
    ids: list[str] = Field(min_length=1,max_length=100)
    inclusion_status: Literal["included","excluded","needs_review"]
    expected_statuses: dict[str, Literal["included","excluded","needs_review"]] | None = Field(default=None,max_length=100)


class Bookmark(Model):
    bookmarked: bool


class PlaylistLinks(Model):
    links: list[Annotated[str, Field(min_length=1, max_length=2048)]] = Field(min_length=1, max_length=20000)
    break_before: set[Annotated[int, Field(ge=1, lt=20000)]] = Field(default_factory=set, max_length=19999)


class PlaylistClipIds(Model):
    clip_ids: list[Annotated[str, Field(min_length=1, max_length=100)]] = Field(max_length=20000)


class PlaylistCreate(Model):
    name: str = Field(min_length=1, max_length=80)
    clip_ids: list[str] = Field(default_factory=list, max_length=20000)


class PlaylistUpdate(Model):
    name: str | None = Field(default=None, min_length=1, max_length=80)
    clip_ids: list[str] | None = Field(default=None, max_length=20000)


class PlayerProgress(Model):
    queue_key: str = Field(min_length=1, max_length=64)
    sequence: int = Field(gt=0, le=2**53-1)
    current_id: str = Field(min_length=1, max_length=100)
    position: float = Field(ge=0, le=86400, allow_inf_nan=False)
    segment: int = Field(ge=0, le=99)
    shuffle: bool
    repeat: Literal["off", "all", "one"]
    skip_unavailable: bool


class PlayerPreferences(Model):
    volume: float = Field(ge=0, le=1, allow_inf_nan=False)
    muted: bool
    compact: bool


class ListeningEvent(Model):
    clip_id: str = Field(min_length=1, max_length=100)
    history_generation: int | None = Field(default=None, ge=0, le=2**53-1)
    played_at_ms: int | None = Field(default=None, ge=0, le=2**53-1)


class SyncRequest(Model):
    source_ids: list[int] = Field(default_factory=list,max_length=100)
    mode: Literal["full","incremental"] = "incremental"


def create_app(settings=None, adapter_factory=None, browser_opener=None, *, scan_on_start=True, preview_mode=False, auth_transport=None, playback_transport=None, shutdown_callback=None, window_grace_seconds=5.0, browser_start_timeout=None):
    settings = settings or Settings.from_env()
    db = Database(settings.db_path)
    collector = Collector(db,settings,adapter_factory) if adapter_factory else Collector(db,settings)
    playback = Playback(settings, transport=playback_transport)
    async def before_account_change():
        await playback.clear()
        await collector.stop()
    login = BilibiliLogin(settings, transport=auth_transport, before_change=before_account_change)
    token = secrets.token_urlsafe(32)
    # Active page IDs bound reordered unload writes and are revoked on restore.
    preference_writers = OrderedDict()
    preference_lock = Lock()
    history_lock = Lock()
    history_generation = restored_history_generation = 0
    history_cleared_ms = -1
    startup_pending = scan_on_start
    restore_tasks = set()
    shutting_down = False
    lifetime = WindowLifetime(shutdown_callback, grace_seconds=window_grace_seconds,
                              startup_timeout=browser_start_timeout) if shutdown_callback and not preview_mode else None

    def start_update_locked():
        # Called under login.lock. A successful login releases exactly one
        # startup update, even when multiple tabs confirm or check together.
        nonlocal startup_pending
        if not startup_pending or (not preview_mode and login.status()['state'] != 'connected'):
            return
        startup_pending = False
        if db.one("SELECT 1 FROM sources WHERE enabled=1 LIMIT 1"):
            collector.start([], 'incremental')

    async def initialize_account():
        async with login.lock:
            if not preview_mode:
                await login.check_locked()
            start_update_locked()

    async def release_startup_update():
        async with login.lock:
            start_update_locked()

    async def require_login_locked():
        if not preview_mode and (await login.check_locked())['state'] != 'connected':
            raise HTTPException(401, '请先登录哔哩哔哩并验证登录状态，再开始采集。')

    @asynccontextmanager
    async def lifespan(app):
        nonlocal shutting_down
        shutting_down = False
        db.initialize()
        # Keep the UI available while validating a saved session. No source
        # request is made until login has been verified.
        startup = app.state.startup_task = asyncio.create_task(initialize_account())
        if lifetime:
            lifetime.start()
        try:
            yield
        finally:
            shutting_down = True
            if lifetime:
                await lifetime.close()
            startup.cancel()
            try:
                await startup
            except asyncio.CancelledError:
                pass
            if restore_tasks:
                await asyncio.gather(*restore_tasks, return_exceptions=True)
            await playback.clear()
            await collector.close()
            await login.close()

    app = FastAPI(title="法里达 · 歌切收藏", version=__version__, lifespan=lifespan)
    app.state.db,app.state.collector = db,collector
    app.state.login = login
    app.state.playback = playback
    app.state.window_lifetime = lifetime
    app.add_middleware(TrustedHostMiddleware,allowed_hosts=["127.0.0.1","localhost","[::1]","testserver"])

    @app.middleware("http")
    async def local_access(request: Request, call_next):
        if request.method in {"POST","PATCH","PUT","DELETE"}:
            origin = request.headers.get("origin")
            if origin and urlsplit(origin).netloc != request.headers.get("host"):
                return JSONResponse({"detail":"不允许其他网站修改本地数据"},status_code=403)
            if request.headers.get("x-farida-token") != token:
                return JSONResponse({"detail":"本地服务已重启，请刷新页面后再操作"},status_code=403)
        response = await call_next(request)
        response.headers["X-Content-Type-Options"] = "nosniff"
        response.headers["Referrer-Policy"] = "no-referrer"
        socket_origin = f"{'wss' if request.url.scheme == 'https' else 'ws'}://{request.url.netloc}"
        response.headers["Content-Security-Policy"] = f"default-src 'self'; img-src 'self' data: blob: https://*.hdslb.com; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self' {socket_origin}; object-src 'none'; frame-ancestors 'none'; base-uri 'self'"
        if request.url.path.startswith("/api/"):
            response.headers["Cache-Control"] = "no-store"
        return response

    @app.exception_handler(ValueError)
    async def value_error(request,exc):
        return JSONResponse({"detail":str(exc)},status_code=400)

    @app.exception_handler(KeyError)
    async def missing(request,exc):
        return JSONResponse({"detail":"未找到此记录"},status_code=404)

    @app.exception_handler(PlaylistConflict)
    async def playlist_conflict(request, exc):
        return JSONResponse({"detail": "歌单已修改或删除，请重新载入后再操作。"}, status_code=409,
                            headers={"X-Farida-Error": "playlist_conflict"})

    @app.exception_handler(sqlite3.IntegrityError)
    async def conflict(request,exc):
        return JSONResponse({"detail":"此来源已存在，或另一个采集任务正在运行"},status_code=409)

    @app.get("/api/health")
    def health():
        return {"status":"stopping" if lifetime and lifetime.stopped else "ok","application":"farida-song-browser","version":__version__}

    @app.get("/api/session")
    def session():
        return {"token":token,"version":__version__,"request_interval":settings.request_interval,"discovery_pages":settings.discovery_pages,"incremental_pages":settings.incremental_pages,"preview_mode":preview_mode,"can_shutdown":lifetime is not None,"close_with_page":lifetime is not None,"close_grace_seconds":window_grace_seconds}

    @app.websocket('/api/window')
    async def app_window(websocket: WebSocket):
        origin = urlsplit(websocket.headers.get('origin', ''))
        expected_scheme = 'https' if websocket.url.scheme == 'wss' else 'http'
        if not lifetime or origin.scheme != expected_scheme or origin.netloc != websocket.headers.get('host'):
            await websocket.close(code=1008)
            return
        await websocket.accept()
        window = None
        try:
            # Keep the local token out of URLs and accept only same-origin
            # app documents. This endpoint also works on the login screen.
            hello = await asyncio.wait_for(websocket.receive_json(), timeout=5)
            supplied = hello.get('token') if isinstance(hello, dict) else None
            if not isinstance(supplied, str) or not secrets.compare_digest(supplied.encode(), token.encode()):
                await websocket.close(code=1008)
                return
            # Serialize the initial handshake with an explicit quit in another tab.
            send_lock = asyncio.Lock()

            async def send_state(state):
                async with send_lock:
                    await websocket.send_json({'state': state})
                    if state == 'stopping':
                        await websocket.close(code=1001)

            if not lifetime.connect(send_state):
                await lifetime.notify_stopping((send_state,))
                return
            window = send_state
            await send_state('connected')
            while (await websocket.receive())['type'] != 'websocket.disconnect':
                pass
        except WebSocketDisconnect:
            pass
        except asyncio.TimeoutError:
            await websocket.close(code=1008)
        except (ValueError, KeyError, TypeError):
            await websocket.close(code=1008)
        finally:
            if window is not None:
                lifetime.disconnect(window)

    @app.post("/api/shutdown")
    async def shutdown():
        if lifetime is None:
            raise HTTPException(409, "当前启动方式不支持从页面退出应用。")
        # Send the response before stopping the server. Its lifespan cleanup
        # closes the collector and login clients, keeping committed progress.
        return JSONResponse({"status": "stopping"}, background=BackgroundTask(lifetime.shutdown))

    @app.get("/api/overview")
    def overview(compact: bool=False):
        return PydanticJSONResponse(with_exact_source_ids(db.overview(compact=compact)))

    def real_login_only():
        if preview_mode:
            raise HTTPException(409, '当前为演示预览，请用 Start Farida.cmd 打开正式应用后登录。')

    @app.get('/api/auth')
    async def auth_status():
        if preview_mode:
            return {'state': 'preview', 'stored': False, 'account': None, 'message': '演示预览不连接账号，请在正式应用中扫码登录。'}
        return login.status()

    @app.post('/api/auth/qr')
    async def auth_start(observer: UUID | None=None):
        real_login_only()
        return await login.start(observer)

    @app.post('/api/auth/qr/{attempt_id}/poll')
    async def auth_poll(attempt_id: str):
        real_login_only()
        result = await login.poll(attempt_id)
        await release_startup_update()
        return result

    @app.post('/api/auth/qr/{attempt_id}/cancel')
    async def auth_cancel(attempt_id: str):
        real_login_only()
        return await login.cancel(attempt_id)

    @app.post('/api/auth/check')
    async def auth_check():
        real_login_only()
        result = await login.check()
        await release_startup_update()
        return result

    @app.post('/api/auth/logout')
    async def auth_logout():
        real_login_only()
        return await login.logout()

    @app.get("/api/clips")
    def clips(q: str="", status: Literal["included","excluded","needs_review","all"]="included",
              source_id: int | None=None, uploader: str | None=None, after: CatalogDate | None=None,
              before: CatalogDate | None=None, bookmarked: bool=False, sort: CatalogSort="newest",
              page: int=1, page_size: int=40, grouped: bool=False, compact: bool=False, before_exclusive: bool=False):
        if page < 1 or not 1 <= page_size <= 100:
            raise ValueError("分页参数无效")
        query = db.grouped_clips if grouped else db.clips
        result = query(q=q, status=status, source_id=source_id, uploader=uploader, after=after, before=before,
                       before_exclusive=before_exclusive, bookmarked=bookmarked, sort=sort, page=page,
                       page_size=page_size, compact=compact)
        # Detailed clips already contain JSON values. FastAPI's recursive conversion
        # copies every recording and drops restored metadata keys starting with "_sa".
        return PydanticJSONResponse(result) if compact else JSONResponse(result)

    @app.get('/api/play-queue')
    def play_queue(q: str='', status: Literal['included','excluded','needs_review','all']='included', source_id: int | None=None,
                   uploader: str | None=None, after: CatalogDate | None=None, before: CatalogDate | None=None, bookmarked: bool=False,
                   sort: CatalogSort='newest', grouped: bool=False, before_exclusive: bool=False):
        items = db.playback_queue(q=q, status=status, source_id=source_id, uploader=uploader,
                                  after=after, before=before, before_exclusive=before_exclusive,
                                  bookmarked=bookmarked, sort=sort, grouped=grouped)
        return PydanticJSONResponse({"items": items})

    @app.get('/api/listening-history')
    def listening_history():
        return PydanticJSONResponse({'items': db.listening_history()})

    @app.post('/api/listening-history')
    def record_listening(body: ListeningEvent):
        with history_lock:
            prepared = body.history_generation
            if prepared is not None:
                if not restored_history_generation <= prepared <= history_generation:
                    return {'saved': False}
                if prepared != history_generation and (body.played_at_ms is None or body.played_at_ms <= history_cleared_ms):
                    return {'saved': False}
            elif body.played_at_ms is not None and body.played_at_ms <= history_cleared_ms:
                return {'saved': False}
            return db.record_listening(body.clip_id, body.played_at_ms)

    @app.delete('/api/listening-history')
    def clear_listening_history():
        nonlocal history_generation, history_cleared_ms
        with history_lock:
            db.execute('DELETE FROM listening_history')
            history_cleared_ms = time.time_ns() // 1_000_000
            history_generation += 1
        return {'cleared': True}

    @app.get('/api/playlists')
    def playlists():
        return PydanticJSONResponse({'items': [with_exact_id(row) for row in db.playlists()]})

    @app.post('/api/playlists', status_code=201)
    def create_playlist(body: PlaylistCreate, summary: bool=False):
        saved = db.save_playlist(body.name, body.clip_ids, summary=summary)
        return PydanticJSONResponse(with_exact_id(saved), status_code=201)

    @app.post('/api/playlists/copy-links')
    def copy_playlist_links(body: PlaylistClipIds):
        return Response(db.playlist_copy_links(body.clip_ids, as_json=True), media_type='application/json')

    @app.post('/api/playlists/resolve-links')
    def resolve_playlist_links(body: PlaylistLinks):
        return PydanticJSONResponse(db.resolve_playlist_links(body.links, break_before=body.break_before))

    @app.get('/api/playlists/{playlist_id}')
    def get_playlist(playlist_id: int):
        return PydanticJSONResponse(with_exact_id(db.playlist(playlist_id)))

    @app.patch('/api/playlists/{playlist_id}')
    def edit_playlist(playlist_id: int, body: PlaylistUpdate, request: Request, summary: bool=False):
        saved = db.save_playlist(body.name, body.clip_ids, playlist_id, summary=summary,
                                 expected_revision=request.headers.get('X-Farida-Playlist-Revision'))
        return PydanticJSONResponse(with_exact_id(saved))

    @app.delete('/api/playlists/{playlist_id}')
    def remove_playlist(playlist_id: int, request: Request):
        db.delete_playlist(playlist_id, expected_revision=request.headers.get('X-Farida-Playlist-Revision'))
        return {'deleted': True}

    @app.post('/api/clips/{clip_id}/play')
    async def play_clip(clip_id: str, request: Request):
        if preview_mode:
            raise HTTPException(409, '预览数据仅作演示，请打开正式应用播放已采集的视频。')
        async with login.lock:
            if await request.is_disconnected():
                return Response(status_code=499)
            if login.status()['state'] != 'connected':
                raise HTTPException(401, '请先验证哔哩哔哩登录后播放。', headers={'X-Farida-Error': 'authentication'})
            clip = db.playback_target(clip_id)
            if not clip:
                raise KeyError(clip_id)
            result = await playback.prepare(clip)
            return {**result, 'history_generation': history_generation}

    @app.get('/api/playback/status/{key}')
    def playback_failure_status(key: str):
        return playback.failure_status(key)

    @app.get('/api/playback/media/{key}')
    async def play_media(key: str, request: Request):
        origin = request.headers.get('origin')
        if request.headers.get('sec-fetch-site') == 'cross-site' or (origin and origin != str(request.base_url).rstrip('/')):
            raise HTTPException(403, '请在应用页面内播放。')
        return await playback.stream(key, request.headers.get('range'))

    @app.get("/api/clips/{clip_id}")
    def clip(clip_id: str):
        result = db.clip(clip_id)
        if not result:
            raise KeyError(clip_id)
        return JSONResponse(with_exact_source_ids(result))

    @app.patch("/api/clips/{clip_id}/annotation")
    def annotation(clip_id: str, body: Annotation):
        result = db.annotate_clip(clip_id, body.model_dump(exclude_none=True))
        return JSONResponse(with_exact_source_ids(result))

    @app.post("/api/clips/{clip_id}/automatic-title")
    def automatic_title(clip_id: str):
        return JSONResponse(with_exact_source_ids(db.reset_song_title(clip_id)))

    @app.patch("/api/review/bulk")
    def bulk_annotation(body: BulkAnnotation):
        expected = body.expected_statuses
        if expected is not None and (expected.keys() != set(body.ids) or len(expected) != len(body.ids)):
            raise ValueError("每个所选片段都必须有一个对应的原始状态。")
        conflicts = db.annotate(body.ids, {"inclusion_status": body.inclusion_status}, expected_statuses=expected)
        if expected is None:
            return {"updated": len(body.ids)}
        return {"updated": len(body.ids) - len(conflicts), "conflicts": conflicts}

    @app.patch("/api/clips/{clip_id}/bookmark")
    def bookmark(clip_id: str, body: Bookmark):
        db.bookmark(clip_id,body.bookmarked)
        return {"bookmarked":body.bookmarked}

    @app.post("/api/clips/{clip_id}/open")
    async def open_clip(clip_id: str):
        entry = db.playback_target(clip_id)
        if not entry:
            raise KeyError(clip_id)
        if not entry["playback_url"]:
            raise HTTPException(409,"此视频或分 P 当前不可用，请刷新来源")
        opener = browser_opener or webbrowser.open_new_tab
        try:
            opened = await asyncio.to_thread(opener,entry["playback_url"])
        except Exception:
            opened = False
        return {"opened":bool(opened),"url":entry["playback_url"]}

    @app.get("/api/sources")
    def sources():
        # Keep restored error details intact, including nested keys starting with "_sa".
        return JSONResponse([with_exact_id(source) for source in db.sources()])

    @app.get("/api/sources/{source_id}/missing-links")
    def missing_links(source_id: int, after_id: int | None=None, limit: int=40):
        page = db.missing_songlist_links(source_id, after_id, limit)
        cursor = page["next_after_id"]
        if cursor is not None and abs(cursor) >= 2**53:
            # Browsers round large JSON integers. Keep the numeric cursor for existing clients.
            page["next_after_id_text"] = str(cursor)
        return JSONResponse(page)

    @app.post("/api/sources",status_code=201)
    def add_source(body: SourceCreate):
        return with_exact_id(db.add_source(body.display_name,body.url,body.singing_collection))

    @app.patch("/api/sources/{source_id}")
    def update_source(source_id: int,body: SourceUpdate):
        try:
            saved = db.update_source(source_id, body.model_dump(exclude_none=True))
            return JSONResponse(with_exact_id(saved))
        except SourceInUse as error:
            raise HTTPException(409, "请先取消此来源的采集任务，再修改设置") from error
        except SourceConflict as error:
            raise HTTPException(409, "此来源已在其他页面更改，请重新打开并核对最新设置。",
                                headers={"X-Farida-Error": "source_conflict"}) from error

    @app.post("/api/sync",status_code=202)
    async def sync(body: SyncRequest):
        nonlocal startup_pending
        async with login.lock:
            await require_login_locked()
            job = collector.start(body.source_ids,body.mode)
            startup_pending = False
            return PydanticJSONResponse(job, status_code=202)

    @app.get("/api/sync")
    def jobs():
        return PydanticJSONResponse(db.jobs())

    @app.get("/api/sync/{job_id}")
    def job(job_id: str):
        result = db.job(job_id)
        if not result:
            raise KeyError(job_id)
        return PydanticJSONResponse(result)

    @app.post("/api/sync/{job_id}/cancel")
    async def cancel(job_id: str):
        return PydanticJSONResponse(collector.cancel(job_id))

    @app.post("/api/sync/{job_id}/resume",status_code=202)
    async def resume(job_id: str):
        nonlocal startup_pending
        async with login.lock:
            await require_login_locked()
            job = collector.resume(job_id)
            startup_pending = False
            return PydanticJSONResponse(job, status_code=202)

    @app.get("/api/export")
    def export(format: Literal["json","csv"]="csv", q: str="", status: Literal["included","excluded","needs_review","all"]="included",
               source_id: int | None=None, uploader: str | None=None, after: CatalogDate | None=None,
               before: CatalogDate | None=None, bookmarked: bool=False, sort: CatalogSort="newest",
               grouped: bool=False, before_exclusive: bool=False):
        filters = dict(q=q, status=status, source_id=source_id, uploader=uploader,
                       after=after, before=before, before_exclusive=before_exclusive,
                       bookmarked=bookmarked, sort=sort, grouped=grouped)
        stream = tempfile.SpooledTemporaryFile(max_size=256 * 1024, buffering=DownloadResponse.buffer_size)
        try:
            with db.export_rows(format, **filters) as rows:
                if format == "json":
                    encoder = json.JSONEncoder(ensure_ascii=False, allow_nan=False, separators=(",", ":"))
                    stream.write(b"[")
                    for index, entry in enumerate(rows):
                        if index:
                            stream.write(b",")
                        stream.write(encoder.encode(entry).encode("utf-8"))
                    stream.write(b"]")
                    return DownloadResponse(stream, "application/json", "farida-clips.json")
                writer = csv.writer(codecs.getwriter("utf-8-sig")(stream))
                writer.writerow(("display_song_title", "raw_title", "uploader_name", "published_at", "video_bvid",
                                 "cid", "part_number", "playback_url", "inclusion_status", "songlist_attribution",
                                 "songlist_url"))
                writer.writerows(map(csv_cell, row) for row in rows)
            return DownloadResponse(stream, "text/csv; charset=utf-8", "farida-clips.csv")
        except BaseException:
            stream.close()
            raise

    @app.get("/api/player-state")
    def player_state(compact: bool = False, summary: bool = False, resume: bool = False):
        if resume and not summary:
            return PydanticJSONResponse(db.resume_state(summary=False))
        with ExitStack() as stack:
            with preference_lock:
                if summary:
                    result = db.resume_state(summary=True)
                else:
                    con = stack.enter_context(db.connect())
                    con.execute("BEGIN")
                    row = con.execute(PLAYER_STATE_SQL).fetchone()
                writer = None
                if compact or summary:
                    writer = secrets.token_urlsafe(16)
                    preference_writers[writer] = {}
                    if len(preference_writers) > 512:
                        preference_writers.popitem(last=False)
            if not summary:
                # Keep the queue and songs in one snapshot across a restore, without blocking preference writes.
                saved = PlayerState.model_validate_json(row["value"]) if row else PlayerState()
                items = db.saved_queue(saved.clip_ids, compact=compact, connection=con)
                result = {**saved.model_dump(), "items": items}
        if writer:
            result["preference_writer"] = writer
        # Summaries and compact queues contain only fixed player fields and JSON-native values.
        return PydanticJSONResponse(result) if compact or summary else JSONResponse(result)

    @app.put("/api/player-state")
    def save_player_state(body: PlayerState, request: Request, preserve_preferences: bool = False):
        queue_key = secrets.token_urlsafe(16)
        writer = request.headers.get("X-Farida-Preference-Writer")
        with preference_lock, db.connect() as con:
            if writer is not None and writer not in preference_writers:
                raise HTTPException(409, "本机数据已恢复或页面已过期，请刷新页面。")
            if writer is not None or preserve_preferences:
                # This page sends preferences separately. A delayed initial queue
                # write must preserve a newer compact/volume change, even across tabs.
                con.execute("BEGIN IMMEDIATE")
                row = con.execute(
                    "SELECT json_remove(value,'$.clip_ids') AS value FROM playback_state WHERE id=1"
                ).fetchone()
                latest = PlayerState.model_validate_json(row['value']) if row else PlayerState()
                body = body.model_copy(update=latest.model_dump(include={'volume','muted','compact'}))
            con.execute("INSERT INTO playback_state(id,value) VALUES(1,?) "
                        "ON CONFLICT(id) DO UPDATE SET value=excluded.value", (body.model_dump_json(),))
            con.execute("INSERT OR REPLACE INTO playback_progress(id,queue_key,sequence,value) "
                        "VALUES(1,?,0,'{}')", (queue_key,))
        return {"saved": True, "queue_key": queue_key}

    @app.patch('/api/player-state')
    def save_player_progress(body: PlayerProgress):
        checkpoint = body.model_dump_json(exclude={'queue_key', 'sequence'})
        # A delayed page-close request must not replace a newer checkpoint or another queue.
        with db.connect() as con:
            result = con.execute("UPDATE playback_progress SET sequence=?,value=? "
                                 "WHERE id=1 AND queue_key=? AND sequence<?",
                                 (body.sequence, checkpoint, body.queue_key, body.sequence))
            return {'saved': result.rowcount == 1}

    @app.patch('/api/player-preferences')
    def save_player_preferences(body: PlayerPreferences, request: Request):
        writer = request.headers.get('X-Farida-Preference-Writer')
        sequence = request.headers.get('X-Farida-Preference-Sequence', '')
        if writer is not None and not (sequence.isascii() and sequence.isdigit() and 1 <= len(sequence) <= 16):
            raise HTTPException(422, '无效的播放器设置序号。')
        values = body.model_dump()
        if writer is not None:
            fields = set(request.headers.get('X-Farida-Preference-Fields', 'volume,muted,compact').split(','))
            if not fields.issubset(values):
                raise HTTPException(422, '无效的播放器设置字段。')
        with preference_lock:
            if writer is not None:
                revisions = preference_writers.get(writer)
                if revisions is None:
                    return {'saved': False}
                values = {key: values[key] for key in fields if int(sequence) > revisions.get(key, 0)}
                if not values:
                    return {'saved': False}
            with db.connect() as con:
                # Patch only accepted preferences without loading saved queue IDs into Python.
                con.execute('INSERT INTO playback_state(id,value) VALUES(1,?) '
                            'ON CONFLICT(id) DO UPDATE SET value=json_patch(playback_state.value,?)',
                            (PlayerState(**values).model_dump_json(), json.dumps(values)))
            if writer is not None:
                revisions.update(dict.fromkeys(values, int(sequence)))
                preference_writers.move_to_end(writer)
        return {'saved': True}

    @app.get("/api/backup")
    def backup():
        with ExitStack() as cleanup:
            try:
                stream = cleanup.enter_context(tempfile.TemporaryFile(buffering=DownloadResponse.buffer_size))
                write_backup(db, stream)
                response = DownloadResponse(stream, "application/json", "farida-backup.json")
            except OSError as error:
                raise HTTPException(507, "无法写入备份临时文件，请检查磁盘空间和写入权限。") from error
            cleanup.pop_all()  # The response now owns the file through download or disconnect.
            return response

    @app.get("/api/backup/recovery")
    def recovery_backup(check: bool = False):
        recovery = open_latest_recovery(db.path.parent / "backups")
        if recovery is None:
            if check:
                return {"available": False}
            raise HTTPException(404, "本机没有可下载的恢复前备份。")
        name, stream = recovery
        with ExitStack() as cleanup:
            cleanup.enter_context(stream)
            if check:
                return {"available": True}
            response = DownloadResponse(stream, "application/json", name)
            cleanup.pop_all()
            return response

    def replace_and_revoke_writers(data):
        nonlocal history_generation, restored_history_generation, history_cleared_ms
        with preference_lock, history_lock:
            safety = restore_validated_backup(db, data)
            preference_writers.clear()
            history_generation += 1
            restored_history_generation = history_generation
            history_cleared_ms = time.time_ns() // 1_000_000
            return safety

    async def install_backup(data):
        nonlocal startup_pending
        async with login.lock:
            await collector.stop()
            safety = await asyncio.to_thread(replace_and_revoke_writers, data)
            startup_pending = False
            await playback.clear()
            return safety

    def restore_finished(task):
        restore_tasks.discard(task)
        if not task.cancelled():
            # A disconnected requester may no longer be waiting to retrieve the exception.
            task.exception()

    @app.post("/api/restore")
    async def restore(request: Request):
        raw = bytearray()
        async for chunk in request.stream():
            if len(raw) + len(chunk) > LIMIT:
                raise HTTPException(413, "可恢复的 JSON 备份上限为 64 MiB。")
            raw.extend(chunk)
        try:
            data = await asyncio.to_thread(json.loads, raw)
            del raw
            data = await asyncio.to_thread(validate_backup, data)
            if shutting_down:
                raise HTTPException(503, "本机服务正在退出，未开始恢复。")
            # Installation belongs to the app. Cancelling the HTTP request can stop
            # waiting for its response, but lifespan must drain the disk work and cleanup.
            install = asyncio.create_task(install_backup(data))
            restore_tasks.add(install)
            install.add_done_callback(restore_finished)
            safety = await asyncio.shield(install)
            return {"restored": True, "safety_backup": safety}
        except OSError as error:
            raise HTTPException(507, "无法写入本机备份或数据库，请检查磁盘空间和写入权限。") from error
        except BackupTooLarge as error:
            raise HTTPException(409, "本机数据超过 64 MiB，无法保存恢复前备份，未替换本机数据。") from error
        except (ValueError, TypeError, KeyError, AttributeError, OverflowError, sqlite3.DatabaseError) as error:
            raise HTTPException(400, "备份无效，未恢复数据。请检查文件格式。") from error

    frontend = resource_root() / "frontend"
    app.mount("/",StaticFiles(directory=frontend,html=True),name="frontend")
    return app
