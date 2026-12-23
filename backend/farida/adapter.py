"""Isolated, read-only Bilibili web metadata adapter.

These web routes are not a promise of unrestricted public API access. A risk
control or login response stops collection; no alternative-host or proxy retry.
"""
import asyncio
import hashlib
import re
import time
import unicodedata
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from email.utils import parsedate_to_datetime
from pathlib import PurePosixPath
from urllib.parse import parse_qs, quote, urlencode, urlsplit

import httpx

from .config import Settings
from .metadata import decode_metadata, valid_bvid
from .session import SessionStore
from .songlist import URL as SONGLIST_URL, ENDPOINT as SONGLIST_ENDPOINT, parse_songlist

# Catalog search and playlist import accept up to nine digits in a part link.
MAX_PART_NUMBER = 999_999_999
HTML_AMPERSAND = re.compile(r"&(?:amp|AMP|#0*38|#[xX]0*26);")
LIST_BUSINESS_TYPES = {"space_series": "series", "space_collection": "season"}
MIXIN_ORDER = (46,47,18,2,53,8,23,32,15,50,10,31,58,3,45,35,27,43,5,49,33,9,42,19,29,28,14,39,12,38,41,13)


class UpstreamError(Exception):
    def __init__(self, category: str, message: str, *, status=None, code=None, retry_at=None):
        super().__init__(message)
        self.category, self.status, self.code = category, status, code
        self.retry_at = retry_at

    def as_dict(self):
        info = {"category": self.category, "message": str(self), "http_status": self.status, "upstream_code": self.code}
        if self.retry_at is not None:
            info["retry_at"] = self.retry_at
        return info


def retry_after(header, received):
    """Return the requested delay and a UTC timestamp suitable for a saved job."""
    if not header:
        return None, None
    value = header.strip()
    if re.fullmatch(r"[0-9]+(?:\.[0-9]+)?", value):
        delay = float(value)
        try:
            deadline = received + timedelta(seconds=delay)
        except OverflowError:
            return delay, None
    else:
        try:
            deadline = parsedate_to_datetime(value)
            if deadline.tzinfo is None:
                return None, None
            deadline = deadline.astimezone(timezone.utc)
            delay = (deadline - received).total_seconds()
        except (ValueError, TypeError, OverflowError):
            return None, None
    return max(0, delay), deadline.isoformat()


@dataclass
class Page:
    bvids: list[str]
    has_more: bool
    total: int | None = None
    resource_ids: list[str] | None = None


def pagination_count(value) -> int:
    # Accept quoted totals without treating false or a fraction as an empty list.
    if type(value) is int and value >= 0:
        return value
    if isinstance(value, str) and value.strip().isdecimal():
        return int(value)
    raise UpstreamError("schema", "Invalid pagination count")


def valid_numeric_id(value) -> bool:
    return type(value) in (int, str) and re.fullmatch(r"[1-9][0-9]{0,19}", str(value)) is not None


def numeric_id(value) -> str:
    if not valid_numeric_id(value):
        raise ValueError("请输入有效的数字 UID 或合集 ID")
    return str(value)


def decode_link_ampersands(value: str) -> str:
    # Clipboard links copied from HTML can escape query separators as &amp; or &#38;.
    return HTML_AMPERSAND.sub("&", value) if "&" in value else value


def parse_source(value: str) -> dict:
    value = value.strip()
    if value in {SONGLIST_URL, SONGLIST_URL.rstrip('/')}:
        return {'source_type': 'songlist', 'uid': None, 'collection_id': None, 'canonical_url': SONGLIST_URL}
    labelled_uid = re.fullmatch(r"(?:(?:uid|ｕｉｄ)[ \t　]*[:：]?[ \t　]*)?([0-9０-９]+)", value, re.IGNORECASE)
    if labelled_uid:
        uid = numeric_id(unicodedata.normalize("NFKC", labelled_uid[1]))
        return {"source_type": "uploader", "uid": uid, "collection_id": None, "canonical_url": f"https://space.bilibili.com/{uid}"}
    # A single-line field can turn pasted rows into spaces. Check before urlsplit
    # removes tabs and newlines or we discard a second UID in a query or fragment.
    if re.search(r"\s", value):
        raise ValueError("来源链接中含有空白字符，请只粘贴一个完整链接")
    parsed = urlsplit(decode_link_ampersands(value))
    if parsed.scheme != "https" or parsed.username or parsed.password or parsed.port or parsed.hostname not in {"space.bilibili.com", "www.bilibili.com"}:
        raise ValueError("仅接受 HTTPS 哔哩哔哩个人空间、合集、列表或收藏夹链接")
    # Reject joined links, but keep video referrers such as from=https://b23.tv/abc.
    rest = value.partition("://")[2].lower()
    if ("://space.bilibili.com/" in rest or "://www.bilibili.com/medialist/play/" in rest
            or SONGLIST_URL.rstrip("/") in rest
            or re.search(r"(?:(?<!=)https?://|[,，、;；|#?])(?:b23\.tv/|(?:www\.|m\.)?bilibili\.com/video/)", rest)):
        raise ValueError("一次只能填写一个来源链接，请检查粘贴的内容")
    parts = parsed.path.strip("/").split("/")
    query = parse_qs(parsed.query, keep_blank_values=True)

    def source_parameter(name, default=""):
        values = query.get(name, [default])
        if len(set(values)) > 1:
            raise ValueError("链接中的列表 ID 或类型不一致，请重新复制列表链接")
        return values[0]

    uid = numeric_id(parts[0]) if parsed.hostname == "space.bilibili.com" and parts else None
    kind, collection = "uploader", None
    if uid:
        # Legacy list pages end at the route name. Only the query supplies their ID.
        if (any(part in {"favlist", "seriesdetail", "collectiondetail"} for part in parts[1:-1])
                or (parts[-1] == "favlist" and "fid" not in query)
                or (parts[-1] in ("seriesdetail", "collectiondetail") and "sid" not in query)):
            raise ValueError("列表链接路径有误，请重新复制完整的列表链接")
        if len(parts) >= 3 and "lists" in parts:
            # Only /<uid>/lists/<id> identifies a list. A leftover /video prefix would select all uploads.
            if len(parts) != 3 or parts[1] != "lists":
                raise ValueError("列表链接路径有误，请重新复制完整的列表链接")
            kind = source_parameter("type", "series" if "sid" in query else "season")
            collection = numeric_id(parts[2])
            if kind not in LIST_BUSINESS_TYPES.values():
                raise ValueError("不支持此列表类型")
        elif query.get("fid"):
            if "sid" in query:
                raise ValueError("链接中同时包含收藏夹和列表 ID，请重新复制链接")
            kind, collection = "favorites", numeric_id(source_parameter("fid"))
        elif query.get("sid"):
            kind = "season" if "collectiondetail" in parsed.path else "series"
            collection = numeric_id(source_parameter("sid"))
        elif len(parts) > 1 and parts[1] not in {"video", "upload", ""}:
            raise ValueError("请使用带有合集或收藏夹 ID 的完整链接")
    elif len(parts) == 3 and parts[:2] == ["medialist", "play"]:
        uid = numeric_id(parts[2])
        kind = LIST_BUSINESS_TYPES.get(source_parameter("business"))
        collection = numeric_id(source_parameter("business_id"))
        if not kind:
            raise ValueError("不支持此播放列表类型")
    else:
        raise ValueError("无法识别来源；请粘贴个人空间、合集或收藏夹链接")
    # Check list IDs and types on uploader paths too. Dropping them would select every upload.
    if (
        ("fid" in query and kind != "favorites")
        or source_parameter("sid", collection) != collection
        or source_parameter("business_id", collection) != collection
        or any(value != kind for value in query.get("type", ()) if value in LIST_BUSINESS_TYPES.values())
        or any(LIST_BUSINESS_TYPES.get(value, kind) != kind for value in query.get("business", ()))
    ):
        raise ValueError("链接中的列表 ID 或类型不一致，请重新复制列表链接")
    if kind == "uploader":
        url = f"https://space.bilibili.com/{uid}"
    elif kind == "favorites":
        url = f"https://space.bilibili.com/{uid}/favlist?fid={collection}"
    else:
        url = f"https://space.bilibili.com/{uid}/lists/{collection}?type={kind}"
    return {"source_type": kind, "uid": uid, "collection_id": collection, "canonical_url": url}


def sign_wbi(params: dict, keys: tuple[str, str], timestamp: int | None = None) -> dict:
    material = "".join(keys)
    if len(material) != 64:
        raise UpstreamError("schema", "Bilibili WBI key format changed")
    salt = "".join(material[i] for i in MIXIN_ORDER)
    clean = {k: re.sub(r"[!'()*]", "", str(v)) for k, v in {**params, "wts": timestamp or int(time.time())}.items()}
    encoded = urlencode(sorted(clean.items()), quote_via=quote)
    return {**clean, "w_rid": hashlib.md5((encoded + salt).encode()).hexdigest()}


def valid_part_number(number) -> bool:
    return type(number) is int and 1 <= number <= MAX_PART_NUMBER


def validated_video(data: dict, bvid: str) -> dict:
    if not isinstance(data, dict) or data.get("bvid") != bvid or not valid_bvid(bvid):
        raise UpstreamError("schema", "Video identity missing or mismatched")
    owner = data.get("owner")
    pages = data.get("pages")
    if (not isinstance(owner, dict) or not valid_numeric_id(owner.get("mid"))
            or not isinstance(owner.get("name"), str) or not owner["name"]
            or not isinstance(pages, list) or not pages):
        raise UpstreamError("schema", "Video uploader or part metadata missing")
    if not isinstance(data.get("title"), str) or not data["title"]:
        raise UpstreamError("schema", "Video title missing")
    pubdate = data.get("pubdate")
    # Whole UTC epoch seconds from 0001-01-01 through 9999-12-31.
    if type(pubdate) is not int or not -62_135_596_800 <= pubdate < 253_402_300_800:
        raise UpstreamError("schema", "Invalid video upload time")
    if data.get("desc") is not None and not isinstance(data["desc"], str):
        raise UpstreamError("schema", "Invalid video description")
    # A truncated list would archive existing songs. Check quoted counts too.
    count = data.get("videos")
    if count is not None and (type(count) not in (int, str) or str(count) != str(len(pages))):
        raise UpstreamError("schema", "Video metadata contains an incomplete part list")
    cids, numbers = set(), set()
    for part in pages:
        if (not isinstance(part, dict) or type(part.get("cid")) is not int or part["cid"] <= 0
                or not valid_part_number(part.get("page"))):
            raise UpstreamError("schema", "Invalid video part identity")
        if part["cid"] in cids or part["page"] in numbers:
            raise UpstreamError("schema", "Duplicate video part identity")
        if part.get("part") is not None and not isinstance(part["part"], str):
            raise UpstreamError("schema", "Invalid video part caption")
        cids.add(part["cid"])
        numbers.add(part["page"])
    return data


def cached_video_matches_parts(data, bvid, active_parts):
    """A restored cache can be reused only for the same video and active playback links."""
    try:
        validated_video(data, bvid)
    except UpstreamError:
        return False
    # Validation guarantees unique CIDs, so compare directly without building a second mapping.
    pages = data["pages"]
    if not isinstance(active_parts, dict) or len(pages) != len(active_parts):
        return False
    for part in pages:
        if active_parts.get(str(part["cid"])) != part["page"]:
            return False
    return True


def video_has_uploader(data: dict, uid: str) -> bool:
    """Match the primary owner or an explicit coauthor in video-detail metadata."""
    if not valid_numeric_id(uid):
        return False
    uid = str(uid)
    owner = data.get("owner")
    if isinstance(owner, dict) and str(owner.get("mid")) == uid:
        return True
    staff = data.get("staff")
    return isinstance(staff, list) and any(
        isinstance(member, dict) and str(member.get("mid")) == uid
        for member in staff
    )


class BilibiliAdapter:
    def __init__(self, settings: Settings, transport=None):
        self.settings = settings
        self.transport, self.songlist = transport, None
        self.songlist_bvids = None
        headers = {"User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36", "Referer": "https://www.bilibili.com/"}
        cookie = SessionStore(settings).cookie_header()
        if cookie:
            headers["Cookie"] = cookie
        self.client = httpx.AsyncClient(base_url="https://api.bilibili.com", headers=headers, timeout=settings.request_timeout, follow_redirects=False, transport=transport)
        self.last_request = 0.0
        self.keys = None

    async def close(self):
        await self.client.aclose()

    async def request(self, path: str, params=None, *, allow_nav=False):
        for attempt in range(3):
            await asyncio.sleep(max(0, self.settings.request_interval - (time.monotonic() - self.last_request)))
            self.last_request = time.monotonic()
            try:
                response = await self.client.get(path, params=params)
            except httpx.RequestError as exc:
                if attempt < 2:
                    await asyncio.sleep(2 ** attempt)
                    continue
                raise UpstreamError("network", f"Network request failed ({type(exc).__name__})") from None
            if response.status_code in {401,403,412,429} or response.status_code >= 500:
                delay, retry_at = retry_after(response.headers.get("Retry-After"), datetime.now(timezone.utc))
                if response.status_code < 500:
                    category = "authentication" if response.status_code == 401 else "restricted"
                    raise UpstreamError(category, f"Bilibili restricted access (HTTP {response.status_code})",
                                        status=response.status_code, retry_at=retry_at)
                if delay is not None and delay > 30:
                    raise UpstreamError("retry_later", "Bilibili requested a later retry; collection stopped",
                                        status=response.status_code, retry_at=retry_at)
                if attempt < 2:
                    await asyncio.sleep(2 ** attempt if delay is None else delay)
                    continue
                raise UpstreamError("server", "Bilibili server unavailable after 3 attempts",
                                    status=response.status_code, retry_at=retry_at)
            if response.status_code != 200:
                raise UpstreamError("http", f"Unexpected Bilibili HTTP {response.status_code}", status=response.status_code)
            try:
                payload = decode_metadata(response.content)
            except (ValueError, RecursionError):
                raise UpstreamError("schema", "Could not read Bilibili JSON metadata", status=response.status_code) from None
            if not isinstance(payload, dict) or type(payload.get("code")) is not int:
                raise UpstreamError("schema", "Bilibili response envelope changed")
            code = payload["code"]
            if allow_nav and code == -101 and isinstance(payload.get("data"), dict) and payload["data"].get("wbi_img"):
                return payload["data"]
            if code != 0:
                # This is a per-video visibility status, not a request-rate or
                # login failure. Do not generalize the code to other endpoints.
                if code == 62012 and path == '/x/web-interface/view':
                    raise UpstreamError('unavailable', '视频仅 UP 主自己可见', code=code)
                category = "authentication" if code == -101 else "unavailable" if code in {-404,62002,62004} else "restricted" if code in {-111,-352,-401,-403,-412,-509,86038} else "upstream"
                raise UpstreamError(category, f"Bilibili response code {code}; collection stopped", code=code)
            if payload.get("data") is None:
                raise UpstreamError("schema", "Bilibili response has no metadata")
            return payload["data"]
        raise AssertionError("Retry loop exhausted")

    async def signed(self, path, params):
        keys = self.keys
        if keys is None:
            nav = await self.request("/x/web-interface/nav", allow_nav=True)
            try:
                images = nav["wbi_img"]
                urls = (images["img_url"], images["sub_url"])
                if not all(isinstance(url, str) and url.strip() for url in urls):
                    raise ValueError
                keys = tuple(PurePosixPath(urlsplit(url).path).stem for url in urls)
            except (KeyError, TypeError, ValueError):
                raise UpstreamError("schema", "WBI signing keys unavailable") from None
        # Cache only after validation so one malformed response cannot block later sources.
        signed_params = sign_wbi(params, keys)
        self.keys = keys
        return await self.request(path, signed_params)

    async def resolve_source(self, source):
        if source['source_type'] == 'songlist':
            return {'name': 'CLANNADOR 歌单', 'uid': None, 'method': 'public_curated_songlist', 'songs': await self.get_songlist()}
        if source["source_type"] == "search":
            return {"name": source["display_name"], "uid": None, "method": "configured_tag_search"}
        uid = str(source["uid"])
        data = await self.signed("/x/space/wbi/acc/info", {"mid": uid})
        name = data.get("name") if isinstance(data, dict) else None
        if not isinstance(name, str) or not name.strip():
            raise UpstreamError("schema", "Uploader profile name missing or invalid")
        if str(data.get("mid")) != uid:
            raise UpstreamError("identity", "Profile UID does not match configured source")
        if source["source_type"] == "series":
            series = await self.request("/x/series/series", {"series_id": source["collection_id"]})
            meta = series.get("meta") if isinstance(series, dict) else None
            if not isinstance(meta, dict):
                raise UpstreamError("schema", "Series metadata missing or invalid")
            if str(meta.get("mid")) != uid or str(meta.get("series_id")) != str(source["collection_id"]):
                raise UpstreamError("identity", "Series owner or ID mismatch")
        return {"name": name, "uid": uid, "method": "profile_metadata"}

    async def get_songlist(self):
        if self.songlist is None:
            # Separate client: never forward Bilibili cookies to the song site.
            try:
                async with httpx.AsyncClient(timeout=self.settings.request_timeout, follow_redirects=False, transport=self.transport) as client:
                    response = await client.post(SONGLIST_ENDPOINT, json={'url': 'fareeda.songlist.cc', 'uid': 0},
                                                 headers={'Origin': SONGLIST_URL.rstrip('/'), 'Referer': SONGLIST_URL})
                response.raise_for_status()
                self.songlist = parse_songlist(decode_metadata(response.content))
            except httpx.HTTPError:
                raise UpstreamError('songlist', '歌单网站暂时无法连接，已保留本机资料，请稍后更新。') from None
            except (ValueError, RecursionError) as exc:
                message = str(exc) if type(exc) is ValueError else '歌单响应格式有变化，已保留本机资料。'
                raise UpstreamError('songlist', message) from None
        return self.songlist

    async def get_video_details(self, bvid):
        if not valid_bvid(bvid):
            raise ValueError("Invalid BVID")
        return validated_video(await self.request("/x/web-interface/view", {"bvid": bvid}), bvid)

    async def get_video_tags(self, bvid):
        tags = await self.request("/x/tag/archive/tags", {"bvid": bvid})
        if not isinstance(tags, list) or any(not isinstance(t, dict) or not isinstance(t.get("tag_name"), str) for t in tags):
            raise UpstreamError("schema", "Video tag response format changed")
        return [t["tag_name"] for t in tags]

    async def list_entries(self, source, page):
        kind = source["source_type"]
        uid, collection = source.get("uid"), source.get("collection_id")
        size = 30
        resource_ids = None
        try:
            if kind == 'songlist':
                if self.songlist_bvids is None:
                    songs = await self.get_songlist()
                    self.songlist_bvids = list(dict.fromkeys(row['bvid'] for row in songs if row['bvid']))
                bvids = self.songlist_bvids
                return Page(bvids[(page-1)*size:page*size], page*size < len(bvids), len(bvids))
            elif kind == "uploader":
                data = await self.signed("/x/space/wbi/arc/search", {"mid": uid, "pn": page, "ps": size, "order": "pubdate"})
                rows, total = data["list"]["vlist"], pagination_count(data["page"]["count"])
                more = page * size < total
            elif kind == "season":
                data = await self.request("/x/polymer/web-space/seasons_archives_list", {"mid": uid, "season_id": collection, "page_num": page, "page_size": size, "sort_reverse": "false"})
                meta = data["meta"]
                if not isinstance(meta, dict):
                    raise UpstreamError("schema", "Collection metadata missing or invalid")
                if str(meta.get("mid")) != str(uid) or str(meta.get("season_id")) != str(collection):
                    raise UpstreamError("identity", "Collection owner or season ID mismatch")
                rows, total = data["archives"], pagination_count(data["page"]["total"])
                more = page * size < total
            elif kind == "series":
                data = await self.request("/x/series/archives", {"mid": uid, "series_id": collection, "pn": page, "ps": size, "only_normal": "true", "sort": "desc"})
                rows, total = data["archives"], pagination_count(data["page"]["total"])
                more = page * size < total
            elif kind == "favorites":
                data = await self.request("/x/v3/fav/resource/list", {"media_id": collection, "pn": page, "ps": 20, "order": "mtime", "platform": "web"})
                info = data["info"]
                if str(info["upper"]["mid"]) != str(uid) or str(info["id"]) != str(collection):
                    raise UpstreamError("identity", "Favorites owner or ID mismatch")
                # A page of articles or audio advances the folder cursor too.
                # Keep its resource IDs for loop detection; only collect videos.
                entries = data.get("medias")
                if entries is None:
                    entries = []
                if not isinstance(entries, list):
                    raise UpstreamError("schema", "Favorites media list format changed")
                rows, resource_ids = [], []
                for entry in entries:
                    if not isinstance(entry, dict) or type(entry.get("type")) is not int:
                        raise UpstreamError("schema", "Favorites media type missing")
                    if entry["type"] == 2:
                        rows.append(entry)
                        resource_ids.append(entry["bvid"])
                    else:
                        resource_ids.append(f"{entry['type']}:{numeric_id(entry.get('id'))}")
                resource_ids = list(dict.fromkeys(resource_ids))
                total = pagination_count(info["media_count"])
                # A quoted "false" or "0" still marks the last page.
                flag = data["has_more"]
                if isinstance(flag, str):
                    flag = {"true": True, "false": False, "1": True, "0": False}.get(flag.strip().lower())
                if type(flag) not in (bool, int) or flag not in (0, 1):
                    raise UpstreamError("schema", "Invalid favorites pagination flag")
                more = bool(flag)
            elif kind == "search":
                data = await self.signed("/x/web-interface/wbi/search/type", {"search_type": "video", "keyword": source["query"], "page": page, "page_size": 20, "order": "pubdate"})
                if not isinstance(data, dict):
                    raise UpstreamError("schema", "Search response format changed")
                if data.get("v_voucher"):
                    raise UpstreamError("restricted", "Search requires Bilibili access verification")
                rows, total = data.get("result"), pagination_count(data["numResults"])
                if rows is None:
                    rows = []
                more = page < pagination_count(data["numPages"])
            else:
                raise ValueError("Unsupported source type")
            if not isinstance(rows, list) or any(
                not isinstance(row, dict) or not valid_bvid(row.get("bvid")) for row in rows
            ):
                raise UpstreamError("schema", "Enumeration returned invalid video identities")
            return Page(list(dict.fromkeys(r["bvid"] for r in rows)), more, total, resource_ids)
        except (KeyError, TypeError, ValueError) as exc:
            raise UpstreamError("schema", f"{kind} pagination format changed ({type(exc).__name__})") from None
