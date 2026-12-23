import hashlib
import json
import re
import secrets
import sqlite3
from bisect import bisect_left
from contextlib import contextmanager, nullcontext
from datetime import datetime, timedelta, timezone
from functools import lru_cache, partial
from pathlib import Path
from urllib.parse import unquote_plus

from .adapter import MAX_PART_NUMBER, decode_link_ampersands, parse_source, validated_video, video_has_uploader
from .classifier import (SINGING_COLLECTION_TYPES, classify, curated_song_matcher, is_singing_collection,
                         matches_required_tags, mentions_performer, normalize, normalize_performer,
                         singing_in_title_or_tags, song_title_and_quote)
from .metadata import decode_metadata, encode, valid_bvid
from .player_state import PlayerState
from .songlist import CURATOR, URL as SONGLIST_URL


VIDEO_LINK = re.compile(
    r"(?ai:(?:https?://)?(?:www\.|m\.)?bilibili\.com)/video/(BV[0-9A-Za-z]{10})/?"
    r"(?:\?([^#\s]*))?(?:#[^\s]*)?"
)
PART_NUMBER = re.compile(r"[0-9]{1,9}")

# Rich-text clipboards can use any Unicode space separator between the caption and URL.
SHARE_SPACING = r"[\t \u00a0\u1680\u2000-\u200a\u202f\u205f\u3000]*"
SHARE_TEXT = re.compile(rf"【([^\r\n]+)】{SHARE_SPACING}(?:\r?\n{SHARE_SPACING})?((?ai:https?)://\S+)")
LINK_IN_TITLE = re.compile(r"://|(?:bilibili\.com|b23\.tv)/", re.IGNORECASE)
# Preserve tracking values such as from=https://b23.tv/abc.
JOINED_SHORT_LINK = re.compile(r"(?:(?<!=)https?://|[,，、;；|#?])b23\.tv/[a-z0-9]", re.ASCII | re.IGNORECASE)


def video_reference(query, *, caption=""):
    """Recognize a BV ID, a Bilibili video URL, or a titled clipboard share."""
    # Playlist imports limit each line separately, before joining a caption to its URL.
    if len(query) > 2048 or len(caption) > 2048:
        return None
    if caption:
        query = caption + "\n" + query
    query = query.strip()
    if valid_bvid(query):
        return query, None
    if query.startswith("【"):
        # Only unwrap the bounded share format; ordinary text remains a catalog search.
        wrapped = SHARE_TEXT.fullmatch(query)
        if not wrapped:
            return None
        title, query = wrapped.groups()
        if not title.strip() or LINK_IN_TITLE.search(title) or query.count("://") != 1:
            return None
    match = VIDEO_LINK.fullmatch(decode_link_ampersands(query))
    if not match:
        return None
    bvid, query_string = match.groups()
    # A second pasted URL can be swallowed by the first link's query or fragment.
    if query.count("/video/BV") > 1 and VIDEO_LINK.search(query, match.end(1)):
        return bvid, 0
    if "23." in query and JOINED_SHORT_LINK.search(query, match.end(1)):
        return bvid, 0
    if not query_string:
        return bvid, None
    # Links copied by Song Browser have just one plain part number.
    if query_string.startswith("p=") and PART_NUMBER.fullmatch(query_string, 2):
        return bvid, int(query_string[2:])
    part = None
    # Shared links can have many tracking fields. Only decode part numbers,
    # splitting first so encoded separators stay inside their original field.
    for field in query_string.split("&"):
        name, _, value = field.partition("=")
        if "%" in name:
            name = unquote_plus(name)
        if name != "p":
            continue
        if "%" in value:
            value = unquote_plus(value)
        if not PART_NUMBER.fullmatch(value):
            return bvid, 0
        number = int(value)
        if part is not None and number != part:
            return bvid, 0
        part = number
    return bvid, part


def pasted_video_references(links, break_before=()):
    index = 0
    while index < len(links):
        line = links[index].strip()
        index += 1
        # The playlist textarea sends one item per line, including a separate share caption.
        if line.startswith("【") and line.endswith("】") and index < len(links) and index not in break_before:
            next_line = links[index].strip()
            # A complete share can also end in 】 when its URL has a fragment.
            if next_line.lower().startswith(("https://", "http://")) and not SHARE_TEXT.fullmatch(line):
                index += 1
                yield video_reference(next_line, caption=line)
                continue
        yield video_reference(line)


def now():
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


UTC_EPOCH = datetime(1970, 1, 1, tzinfo=timezone.utc)
MICROSECOND = timedelta(microseconds=1)
ZONED_TIMESTAMP = re.compile(r"(\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2})(?:[.,]([0-9]+))?(Z|[+-]\d{2}:[0-5][0-9])")


def history_microseconds(value):
    # Restored timestamps can carry different UTC offsets. Keep their full precision.
    return (datetime.fromisoformat(value) - UTC_EPOCH) // MICROSECOND


def duration_seconds(value):
    """Keep whole, nonnegative seconds that fit SQLite's INTEGER column."""
    return value if type(value) is int and 0 <= value < 2**63 else None


def video_aid(value):
    """Keep the optional numeric video ID exact, including older decimal strings."""
    if isinstance(value, str):
        digits = value.strip().removeprefix("+").lstrip("0")
        if not re.fullmatch(r"[0-9]{1,19}", digits):
            return None
        value = int(digits)
    return value if type(value) is int and 0 < value < 2**63 else None


def normalized_tags(tags_json):
    return normalize_performer(" ".join(json.loads(tags_json)))


HAN_QUERY = re.compile(r"[\u4e00-\u9fff]+")


def catalog_matches(text, tags_json, query, *, tag_text=normalized_tags):
    # Literal Han text survives normalization except for 達 in 法里達.
    # It can only occur inside tag strings, never in JSON syntax or escape sequences.
    if not query.isascii() and isinstance(tags_json, str) and (query in text or query in tags_json):
        if "達" not in query and HAN_QUERY.fullmatch(query):
            return True
    if query in normalize_performer(text):
        return True
    return tags_json != "[]" and query in tag_text(tags_json)


def dict_rows(cursor):
    """Stream rows from a query with distinct column names, reading the names once."""
    cursor.row_factory = None
    columns = [column[0] for column in cursor.description]
    return (dict(zip(columns, row)) for row in cursor)


class _SortedSeenIds(list):
    """Sorted, unique IDs in a live checkpoint. JSON restores them as a plain list."""


def updated_seen_ids(previous, bvid):
    if not isinstance(previous, _SortedSeenIds):
        previous = sorted(dict.fromkeys(previous))
    # A failed database commit must leave the live checkpoint untouched.
    seen = _SortedSeenIds(previous)
    position = bisect_left(seen, bvid)
    if position == len(seen) or seen[position] != bvid:
        seen.insert(position, bvid)
    return seen


SCHEMA = """
CREATE TABLE IF NOT EXISTS sources (
 id INTEGER PRIMARY KEY, source_type TEXT NOT NULL,
 display_name TEXT NOT NULL, resolved_name TEXT, uid TEXT, verified_uid TEXT,
 collection_id TEXT, canonical_url TEXT NOT NULL UNIQUE, query TEXT,
 required_tags TEXT NOT NULL DEFAULT '[]', enabled INTEGER NOT NULL DEFAULT 1,
 singing_collection INTEGER NOT NULL DEFAULT 0,
 verification_status TEXT NOT NULL DEFAULT 'pending', verification_method TEXT,
 last_complete_scan_at TEXT, last_refresh_at TEXT, last_discovery_at TEXT,
 last_error TEXT, created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS videos (
 bvid TEXT PRIMARY KEY, aid INTEGER, uploader_uid TEXT NOT NULL, uploader_name TEXT NOT NULL,
 raw_title TEXT NOT NULL, description TEXT NOT NULL, tags TEXT NOT NULL,
 thumbnail_url TEXT, published_at TEXT NOT NULL, duration_seconds INTEGER,
 verification_status TEXT NOT NULL DEFAULT 'verified', availability_status TEXT NOT NULL DEFAULT 'available',
 statistics TEXT NOT NULL, stats_fetched_at TEXT NOT NULL, stats_scope TEXT NOT NULL DEFAULT 'submission',
 fetched_at TEXT NOT NULL, provenance TEXT NOT NULL, raw_metadata TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS parts (
 id TEXT PRIMARY KEY, video_bvid TEXT NOT NULL REFERENCES videos(bvid), cid TEXT NOT NULL,
 part_number INTEGER NOT NULL, raw_part_title TEXT NOT NULL, duration_seconds INTEGER,
 active INTEGER NOT NULL DEFAULT 1, UNIQUE(video_bvid,cid)
);
CREATE TABLE IF NOT EXISTS memberships (
 source_id INTEGER NOT NULL REFERENCES sources(id), video_bvid TEXT NOT NULL REFERENCES videos(bvid),
 first_seen_at TEXT NOT NULL, last_seen_at TEXT NOT NULL, PRIMARY KEY(source_id,video_bvid)
);
CREATE TABLE IF NOT EXISTS annotations (
 clip_id TEXT PRIMARY KEY REFERENCES parts(id), display_song_title TEXT NOT NULL,
 song_group TEXT NOT NULL DEFAULT '', inclusion_status TEXT NOT NULL,
 classification_reason TEXT NOT NULL, classification_version TEXT NOT NULL,
 manual_fields TEXT NOT NULL DEFAULT '[]'
);
CREATE TABLE IF NOT EXISTS user_state (
 clip_id TEXT PRIMARY KEY REFERENCES parts(id), bookmarked INTEGER NOT NULL DEFAULT 0,
 notes TEXT NOT NULL DEFAULT ''
);
CREATE TABLE IF NOT EXISTS playlists (
 id INTEGER PRIMARY KEY, name TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS playlist_items (
 playlist_id INTEGER NOT NULL REFERENCES playlists(id) ON DELETE CASCADE,
 clip_id TEXT NOT NULL REFERENCES parts(id), position INTEGER NOT NULL,
 PRIMARY KEY(playlist_id,clip_id)
);
CREATE TABLE IF NOT EXISTS playback_state (
 id INTEGER PRIMARY KEY CHECK(id=1), value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS playback_progress (
 id INTEGER PRIMARY KEY REFERENCES playback_state(id) ON DELETE CASCADE,
 queue_key TEXT NOT NULL, sequence INTEGER NOT NULL, value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS listening_history (
 clip_id TEXT PRIMARY KEY REFERENCES parts(id), last_played_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS listening_recent ON listening_history(last_played_at DESC);
CREATE TABLE IF NOT EXISTS sync_jobs (
 id TEXT PRIMARY KEY, source_ids TEXT NOT NULL, mode TEXT NOT NULL,
 state TEXT NOT NULL, checkpoints TEXT NOT NULL DEFAULT '{}', processed INTEGER NOT NULL DEFAULT 0,
 errors TEXT NOT NULL DEFAULT '[]', started_at TEXT NOT NULL, finished_at TEXT,
 heartbeat TEXT NOT NULL, cancel_requested INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS curated_songs (
 source_id INTEGER NOT NULL REFERENCES sources(id), id INTEGER NOT NULL,
 song_title TEXT NOT NULL, original_artist TEXT NOT NULL, language TEXT NOT NULL,
 style TEXT NOT NULL, bvid TEXT, fetched_at TEXT NOT NULL,
 PRIMARY KEY(source_id,id)
);
CREATE INDEX IF NOT EXISTS curated_song_video ON curated_songs(bvid);
CREATE INDEX IF NOT EXISTS parts_video_part_active ON parts(video_bvid,part_number,active);
DROP INDEX IF EXISTS parts_video_part;
DROP INDEX IF EXISTS parts_video;
CREATE INDEX IF NOT EXISTS videos_pubdate ON videos(published_at);
CREATE INDEX IF NOT EXISTS videos_uploader_name ON videos(uploader_uid,uploader_name);
DROP INDEX IF EXISTS videos_uploader;
CREATE INDEX IF NOT EXISTS annotation_status ON annotations(inclusion_status);
CREATE INDEX IF NOT EXISTS bookmarked_clips ON user_state(clip_id) WHERE bookmarked=1;
CREATE INDEX IF NOT EXISTS membership_video ON memberships(video_bvid);
CREATE UNIQUE INDEX IF NOT EXISTS single_active_job ON sync_jobs((1)) WHERE state IN ('queued','running');
CREATE INDEX IF NOT EXISTS sync_jobs_recent ON sync_jobs((state IN ('queued','running')),heartbeat);
"""

CLIP_METADATA_JOINS = """ JOIN videos v ON v.bvid=p.video_bvid
 JOIN annotations a ON a.clip_id=p.id"""
CLIP_JOINS = CLIP_METADATA_JOINS + " LEFT JOIN user_state u ON u.clip_id=p.id "
CLIP_FROM = " FROM parts p" + CLIP_JOINS
REQUESTED_PARTS_FROM = " FROM json_each(?) requested CROSS JOIN parts p ON p.id=requested.value"
# Walk uploads in date order and look up their parts until the requested page is full.
DATE_PAGE_FROM = """ FROM videos v INDEXED BY videos_pubdate
 CROSS JOIN parts p INDEXED BY parts_video_part_active ON p.video_bvid=v.bvid
 CROSS JOIN annotations a ON a.clip_id=p.id"""
ACTIVE_CLIPS = " WHERE p.active=1"
CLIPS_BY_STATUS = ACTIVE_CLIPS + " AND a.inclusion_status=?"
# A restored bookmark may contain an arbitrary value. Count and display only Favorites matches.
BOOKMARK_FILTER = "u.bookmarked=1"
SOURCE_VIDEOS = "SELECT video_bvid FROM memberships WHERE source_id=?"

SOURCE_SELECT = """SELECT s.*, (SELECT COUNT(*) FROM memberships m WHERE m.source_id=s.id) AS submissions,
            (SELECT COUNT(*) FROM memberships m JOIN parts p ON p.video_bvid=m.video_bvid WHERE m.source_id=s.id AND p.active=1) AS entries,
            COUNT(cs.id) AS listed_songs, COUNT(DISTINCT cs.bvid) AS linked_songs,
            MAX(cs.fetched_at) AS list_fetched_at
            FROM sources s LEFT JOIN curated_songs cs ON cs.source_id=s.id"""

OVERVIEW_JOB_LIMIT = 10
SCAN_PAUSE_CATEGORIES = frozenset({"restricted", "retry_later", "authentication"})

# Restored rows can contain text or fractions even in an INTEGER column.
# A part URL cannot distinguish two active CIDs, even if a restored annotation is missing.
PLAYABLE = f"""p.active=1 AND v.verification_status='verified' AND v.availability_status='available'
    AND typeof(p.part_number)='integer' AND p.part_number BETWEEN 1 AND {MAX_PART_NUMBER}
    AND valid_bvid(p.video_bvid) AND NOT EXISTS(
        SELECT 1 FROM parts sibling WHERE sibling.video_bvid=p.video_bvid
        AND sibling.part_number=p.part_number AND sibling.active=1 AND sibling.rowid<>p.rowid
)"""
PART_URL = "'https://www.bilibili.com/video/' || p.video_bvid || '/?p=' || p.part_number"
PLAYBACK_URL = f"CASE WHEN {PLAYABLE} THEN {PART_URL} END AS playback_url"
KNOWN_PLAYABLE_URL = PART_URL + " AS playback_url"

# A missing caption still needs a visible label. Keep grouping based on actual song titles.
DISPLAY_TITLE = "COALESCE(NULLIF(a.display_song_title,''), v.raw_title || ' · P' || p.part_number)"

# The catalog includes details and annotations; a queue needs only the player fields.
QUEUE_FIELDS = (f"p.id,p.video_bvid,p.cid,p.part_number,{DISPLAY_TITLE} AS display_song_title,v.uploader_name,"
                "p.duration_seconds,v.raw_title,p.raw_part_title")
QUEUE_COLUMNS = QUEUE_FIELDS + "," + PLAYBACK_URL
PLAYABLE_QUEUE_COLUMNS = QUEUE_FIELDS + "," + KNOWN_PLAYABLE_URL
QUEUE_SELECT = "SELECT " + QUEUE_COLUMNS + CLIP_FROM

# A new queue starts with an empty checkpoint. Avoid rewriting all its IDs until progress changes.
PLAYER_STATE_VALUE = """CASE WHEN p.value IS NULL OR p.value='{}' THEN s.value
 ELSE json_patch(s.value,p.value) END"""
PLAYER_STATE_SQL = f"""SELECT s.id, {PLAYER_STATE_VALUE} AS value FROM playback_state s
 LEFT JOIN playback_progress p ON s.id=p.id WHERE s.id=1"""

CURATED_CREDIT = "EXISTS(SELECT 1 FROM curated_songs cs WHERE cs.bvid=v.bvid) AS has_curated_credit"


def songlist_credit(present):
    return (CURATOR, SONGLIST_URL) if present else ("", "")


# Both catalog views display the original upload, membership credit, and bookmark.
PART_COUNT = "(SELECT COUNT(*) FROM parts siblings WHERE siblings.video_bvid={video} AND siblings.active=1)"
ROW_PART_COUNT = PART_COUNT.format(video="p.video_bvid")
CATALOG_COLUMNS = f"""{{part_count}} AS part_count,
 v.uploader_uid,v.uploader_name,v.raw_title,v.thumbnail_url,v.published_at,
 {DISPLAY_TITLE} AS display_song_title,a.song_group,a.inclusion_status,COALESCE({BOOKMARK_FILTER},0) AS bookmarked,
 """ + CURATED_CREDIT
BROWSE_COLUMNS_TEMPLATE = "p.id,p.part_number,p.raw_part_title," + CATALOG_COLUMNS
DETAIL_COLUMNS_TEMPLATE = """p.*,v.description,v.tags,v.availability_status,v.verification_status,v.statistics,
 v.stats_fetched_at,v.stats_scope,v.fetched_at,v.provenance,
 a.classification_reason,a.classification_version,a.manual_fields,COALESCE(u.notes,'') AS notes,""" + CATALOG_COLUMNS


def catalog_columns(compact, part_count=ROW_PART_COUNT, *, playable_only=False):
    template = BROWSE_COLUMNS_TEMPLATE if compact else DETAIL_COLUMNS_TEMPLATE
    return template.format(part_count=part_count) + "," + (KNOWN_PLAYABLE_URL if playable_only else PLAYBACK_URL)


CLIP_SELECT = "SELECT " + catalog_columns(False) + CLIP_FROM
GROUP_KEY = """COALESCE(
    CASE WHEN a.song_group != '' THEN NULLIF(fold(a.song_group),'') END,
    NULLIF(fold(a.display_song_title),''), p.id)"""

# Use collected UTC seconds directly. Preserve fractional digits from restored
# timestamps before falling back to SQLite for legacy values such as bare dates.
DISCOVERY_TIME = """CASE
    WHEN m.first_seen_at GLOB '????-??-??T??:??:??+00:00' AND julianday(m.first_seen_at) IS NOT NULL
    THEN m.first_seen_at
    ELSE COALESCE(utc_timestamp(m.first_seen_at), utc_timestamp(strftime('%Y-%m-%dT%H:%M:%fZ', m.first_seen_at)))
END"""


def upload_boundary(value, *, end):
    # The GUI sends precise local-day boundaries. Date-only API clients use UTC days.
    if isinstance(value, datetime):
        try:
            return value.astimezone(timezone.utc).isoformat()
        except OverflowError as exc:
            raise ValueError("上传日期超出支持范围") from exc
    if value is not None:
        # Stored UTC hours are 00–23. The 24:00 fence includes every fractional
        # second on this date, even on 9999-12-31 where the next date overflows.
        return str(value) + ("T24:00:00+00:00" if end else "T00:00:00+00:00")


def upload_filters(uploader=None, after=None, before=None, before_exclusive=False, **_):
    """Filters shared by every part of an upload, including hidden siblings."""
    if not uploader and after is None and before is None:
        return "", ()
    clauses, args = [], []
    if uploader:
        clauses.append("v.uploader_uid=?")
        args.append(uploader)
    start = upload_boundary(after, end=False)
    end = upload_boundary(before, end=not before_exclusive)
    if start and end and (start > end or (before_exclusive and start == end)):
        raise ValueError("起始上传日期不能晚于结束日期")
    if start:
        clauses.append("v.published_at>=?")
        args.append(start)
    if end:
        clauses.append("v.published_at<?" if before_exclusive else "v.published_at<=?")
        args.append(end)
    return " AND ".join(clauses), args


def utc_timestamp(value):
    stamp = ZONED_TIMESTAMP.fullmatch(value) if isinstance(value, str) else None
    if not stamp:
        return None
    clock, fraction, offset = stamp.groups()
    try:
        # Validate the app's UTC timestamps without rebuilding them. Zero fractions
        # still need stripping so they sort equally with whole seconds from backups.
        if offset == "+00:00" and "T" in clock and (
            not fraction or (len(fraction) == 6 and fraction != "000000" and "." in value)
        ):
            datetime.fromisoformat(clock)
            return value
        parsed = datetime.fromisoformat(clock + ("+00:00" if offset == "Z" else offset))
        # Reuse the validated clock for other UTC spellings such as Z and -00:00.
        if parsed.tzinfo is timezone.utc:
            utc = clock.replace(" ", "T")
        else:
            utc = parsed.astimezone(timezone.utc).replace(tzinfo=None).isoformat()
    except (ValueError, OverflowError):
        return None
    # Keep sub-microsecond digits from backups while matching datetime's usual six places.
    digits = (fraction or "").rstrip("0")
    return utc + ("." + digits.ljust(6, "0") if digits else "") + "+00:00"


def source_time_key(stamp):
    # Keep the old text ordering only when none of the restored times have a known instant.
    instant = utc_timestamp(stamp)
    return instant is not None, instant or stamp


def repaired_video_tags(con):
    candidates = con.execute("""
        SELECT bvid,tags,EXISTS (SELECT 1 FROM json_each(tags) WHERE type!='text') AS mixed
        FROM videos WHERE tags!='[]' AND CASE WHEN json_valid(tags) THEN
            json_type(tags)='array' AND (mixed OR tags GLOB ?)
        END
    """, (r"*\u[dD][89a-fA-F]???*",))
    repaired = {}
    for bvid, raw, mixed in candidates:
        if mixed:
            # Extract strings without decoding potentially large, nested non-tag values.
            raw = con.execute("""
                SELECT CAST(json_group_array(value) AS BLOB) FROM
                    (SELECT value FROM json_each(?) WHERE type='text' ORDER BY key)
            """, (raw,)).fetchone()[0].decode("utf-8", "surrogatepass")
        tags = json.loads(raw)
        # Decode first so valid emoji pairs and literal backslash escapes retain their meaning.
        cleaned = [re.sub(r"[\ud800-\udfff]", "\ufffd", tag) for tag in tags]
        if mixed or cleaned != tags:
            repaired[bvid] = encode(cleaned)
    return repaired


def normalize_catalog_metadata(con):
    # Source edits compare the displayed switches with the stored values. Only 1 opts in.
    con.execute("UPDATE sources SET enabled=0 WHERE enabled NOT IN (0,1)")
    con.execute("UPDATE sources SET singing_collection=0 WHERE singing_collection NOT IN (0,1)")
    # Compare and sort the stored UTC strings using the ordinary published_at index.
    # Freshly collected videos already use whole seconds in this format.
    dates = con.execute("SELECT DISTINCT published_at FROM videos "
                        "WHERE published_at NOT GLOB '????-??-??T??:??:??+00:00'").fetchall()
    for (value,) in dates:
        normalized = utc_timestamp(value)
        if normalized is not None and normalized != value:
            con.execute("UPDATE videos SET published_at=? WHERE published_at=?", (normalized, value))
    for bvid, tags in repaired_video_tags(con).items():
        con.execute("UPDATE videos SET tags=? WHERE bvid=?", (tags, bvid))


def clip_order(sort, reference, broad_multipart):
    # All parts of a referenced video share its uploader, upload time and discovery time.
    if reference and sort in ("newest", "oldest", "uploader", "uploader_desc", "discovered"):
        return "p.part_number, p.id"
    columns = {
        "newest": "v.published_at DESC",
        "oldest": "v.published_at ASC",
        "title": f"fold({DISPLAY_TITLE}) ASC",
        "title_desc": f"fold({DISPLAY_TITLE}) DESC",
        "uploader": "fold_uploader(v.uploader_name) ASC",
        "uploader_desc": "fold_uploader(v.uploader_name) DESC",
    }
    if sort == "discovered":
        # All parts share the earliest discovery across sources. Group once for
        # broad multipart sorts and keep indexed lookups for narrow filters.
        if broad_multipart:
            first = (f"(SELECT first_seen FROM (SELECT m.video_bvid, MIN({DISCOVERY_TIME}) AS first_seen "
                     "FROM memberships m GROUP BY m.video_bvid) WHERE video_bvid=p.video_bvid)")
        else:
            first = f"(SELECT MIN({DISCOVERY_TIME}) FROM memberships m WHERE m.video_bvid=p.video_bvid)"
        columns[sort] = first + " DESC NULLS LAST, v.published_at DESC"
    # Restored active parts can share a part number. Keep page boundaries stable across query plans.
    return columns[sort] + ", p.video_bvid, p.part_number, p.id"


def reuse_grouped_title(con, sort):
    # Grouping and sorting usually normalize the same title back to back.
    if sort in ("title", "title_desc"):
        con.create_function("fold", 1, lru_cache(maxsize=1)(normalize), deterministic=True)


def ordered_catalog_sql(columns, where, order, grouped, extra_join=""):
    query = "SELECT " + columns + CLIP_FROM + extra_join
    if not grouped:
        return query + where + " ORDER BY " + order
    # Groups follow their first matching clip; each group's clips keep their individual order.
    ranked = (f"SELECT p.id,{GROUP_KEY} AS group_key,ROW_NUMBER() OVER (ORDER BY {order}) AS ordinal"
              + CLIP_FROM + where)
    return ("WITH ranked AS (" + ranked + "), ordered AS ("
            "SELECT id,ordinal,MIN(ordinal) OVER (PARTITION BY group_key) AS first_ordinal FROM ranked) "
            + query + " JOIN ordered ON ordered.id=p.id ORDER BY ordered.first_ordinal,ordered.ordinal")


def page_columns(compact, reference):
    if reference and reference[1] is None:
        # Rows from one upload share the count of all its active parts.
        return catalog_columns(compact, PART_COUNT.format(video="?")), (reference[0],)
    return catalog_columns(compact), ()


def selected_page_columns(con, compact, ids, reference=None):
    encoded_ids = encode(ids)
    if not reference and len(ids) > 1:
        # Stop at the first different upload. Single-upload pages can share one part count.
        videos = con.execute("SELECT DISTINCT p.video_bvid" + REQUESTED_PARTS_FROM + " LIMIT 2", (encoded_ids,)).fetchall()
        if len(videos) == 1:
            reference = (videos[0][0], None)
    columns, args = page_columns(compact, reference)
    return columns, (*args, encoded_ids)


def page_rows_sql(columns, ids_json):
    return (f"SELECT {columns} FROM json_each({ids_json}) requested CROSS JOIN parts p ON p.id=requested.value"
            + CLIP_JOINS + " ORDER BY requested.key")


def multipart_rows_sql(compact, page_sql=None, *, playable_only=False):
    # Count active siblings once per upload. Grouped pages and saved queues restore their own order.
    if page_sql is None:
        page = "SELECT p.id, p.video_bvid" + REQUESTED_PARTS_FROM
        order = ""
    else:
        page = ("SELECT id, video_bvid, ROW_NUMBER() OVER () AS ordinal "
                f"FROM (SELECT p.id, p.video_bvid{page_sql})")
        order = " ORDER BY page.ordinal"
    columns = catalog_columns(compact, "counts.total", playable_only=playable_only)
    count = PART_COUNT.format(video="page.video_bvid")
    return f"""WITH page AS ({page}), counts AS (
        SELECT video_bvid, {count} AS total FROM page GROUP BY video_bvid
    )
    SELECT {columns} FROM page CROSS JOIN parts p ON p.id=page.id
    {CLIP_JOINS} JOIN counts ON counts.video_bvid=p.video_bvid{order}"""


def text_search_page(con, compact, where, args, order, offset, size, multipart):
    # Count matches in display order, keeping only the IDs needed for this page.
    ordered = "SELECT p.id" + CLIP_FROM + where + " ORDER BY " + order
    page_ids = []
    total = 0
    end = offset + size
    matches = con.execute(ordered, args)
    matches.row_factory = None
    for total, (clip_id,) in enumerate(matches, start=1):
        if offset < total <= end:
            page_ids.append(clip_id)
    if not page_ids:
        return [], total
    if multipart and len(page_ids) > 1:
        query = multipart_rows_sql(compact, REQUESTED_PARTS_FROM + " ORDER BY requested.key")
        params = (encode(page_ids),)
    else:
        columns, params = selected_page_columns(con, compact, page_ids)
        query = page_rows_sql(columns, "?")
    return list(dict_rows(con.execute(query, params))), total


class SourceConflict(Exception):
    """An editor's source or one of its changed settings has been replaced."""


class SourceInUse(Exception):
    """A queued or running scan includes the source being edited."""


class PlaylistConflict(Exception):
    """The saved playlist changed or was deleted after an editor opened it."""


def playlist_revision(playlist, clip_ids):
    fields = [playlist["id"], playlist["created_at"], playlist["updated_at"], playlist["name"], clip_ids]
    return hashlib.sha256(encode(fields).encode("utf-8")).hexdigest()


class Database:
    def __init__(self, path):
        self.path = Path(path)
        self._majority_status = None
        self._date_page_max_offset = 100
        self._average_parts_per_upload = 0
        self._bookmarks_per_upload = 0
        self._cache_uploader_names = False
        self._small_sources = set()

    @contextmanager
    def connect(self):
        con = sqlite3.connect(self.path, timeout=15)
        con.row_factory = sqlite3.Row
        con.execute("PRAGMA foreign_keys=ON")
        con.create_function("fold", 1, normalize, deterministic=True)
        con.create_function("valid_bvid", 1, valid_bvid, deterministic=True)
        # Keep repeated uploader names separate from the many unique titles in a grouped sort.
        fold_uploader = lru_cache(maxsize=32)(normalize) if self._cache_uploader_names else normalize
        con.create_function("fold_uploader", 1, fold_uploader, deterministic=True)
        # Consecutive parts often share tags. Keep just the last set for this connection.
        match = partial(catalog_matches, tag_text=lru_cache(maxsize=1)(normalized_tags))
        con.create_function("catalog_matches", 3, match, deterministic=True)
        con.create_function("utc_timestamp", 1, utc_timestamp, deterministic=True)
        con.create_function("history_microseconds", 1, history_microseconds, deterministic=True)
        try:
            with con:
                yield con
        finally:
            con.close()

    def initialize(self):
        self.path.parent.mkdir(parents=True, exist_ok=True)
        with self.connect() as con:
            version = con.execute("PRAGMA user_version").fetchone()[0]
            if version > 1:
                raise RuntimeError("This catalog was created by a newer version of Farida Song Browser")
            con.execute("PRAGMA journal_mode=WAL")
            con.executescript(SCHEMA)
            con.execute("BEGIN IMMEDIATE")
            normalize_catalog_metadata(con)
            con.execute("UPDATE sync_jobs SET state='interrupted',finished_at=?,heartbeat=? WHERE state IN ('queued','running')", (now(),now()))
            if version:
                return
            # Seed the six defaults only when creating the catalog. Later starts
            # must respect retargeted uploaders and the source list in a backup.
            for name, uid in [("离落", "394803911"), ("CLANNADOR", "210887872"), ("阿见", "290566607"), ("稻草仁尔", "475349220")]:
                con.execute("INSERT OR IGNORE INTO sources(source_type,display_name,uid,canonical_url,created_at) VALUES('uploader',?,?,?,?)", (name,uid,f"https://space.bilibili.com/{uid}",now()))
            con.execute("INSERT OR IGNORE INTO sources(source_type,display_name,canonical_url,query,required_tags,created_at) VALUES('search',?,?,?,?,?)", ("标签发现", "https://search.bilibili.com/all?keyword=%E6%B3%95%E9%87%8C%E8%BE%BE%20%E7%9B%B4%E6%92%AD%E5%88%87%E7%89%87", "法里达 直播切片", encode(["法里达", "直播切片"]),now()))
            con.execute("INSERT OR IGNORE INTO sources(source_type,display_name,canonical_url,created_at) VALUES('songlist',?,?,?)", ('CLANNADOR 歌单', SONGLIST_URL, now()))
            con.execute("PRAGMA user_version=1")

    def one(self, sql, args=()):
        with self.connect() as con:
            row = con.execute(sql, args).fetchone()
            return dict(row) if row else None

    def all(self, sql, args=()):
        with self.connect() as con:
            return [dict(row) for row in con.execute(sql, args)]

    def execute(self, sql, args=()):
        with self.connect() as con:
            return con.execute(sql, args).lastrowid

    def sources(self, include_status=False, *, recent_jobs=None):
        with self.connect() as con:
            if include_status:
                con.execute("BEGIN")
            return self._read_sources(con, include_status, recent_jobs)

    def _read_sources(self, con, include_status, recent_jobs):
        cursor = con.execute(SOURCE_SELECT + " GROUP BY s.id ORDER BY s.id")
        rows = [self._source_row(row) for row in dict_rows(cursor)]
        if include_status:
            if recent_jobs is None:
                recent_jobs = self._read_jobs(con, OVERVIEW_JOB_LIMIT, compact=True)
            for row in rows:
                row["collection_status"] = self._read_collection_status(con, row, recent_jobs)
        return rows

    def _latest_source_job(self, con, source, recent_jobs):
        if recent_jobs is not None:
            for job in recent_jobs:
                if source["id"] in job["source_ids"]:
                    checkpoint = job["checkpoints"].get(str(source["id"]), {})
                    if checkpoint.get("source_url") in (None, source["canonical_url"]):
                        return job
            if len(recent_jobs) < OVERVIEW_JOB_LIMIT:
                return None
        # CASE keeps SQLite from parsing large checkpoints for unrelated jobs.
        # A legacy checkpoint without a source URL still matches.
        # For an older scan, load just this source's status without its resume history.
        key = str(source["id"])
        path = f'$."{key}"'
        row = con.execute("""SELECT id,source_ids,mode,state,started_at,finished_at,errors,
                   json_object(?,json_remove(COALESCE(json_extract(checkpoints, ?),'{}'),
                                             '$.seen','$.page_hashes')) AS checkpoints
            FROM sync_jobs j WHERE CASE
            WHEN EXISTS (SELECT 1 FROM json_each(j.source_ids) WHERE value=?)
            THEN COALESCE(json_extract(j.checkpoints, ?)=?, 1) END
            ORDER BY (state IN ('queued','running')) DESC,heartbeat DESC,rowid DESC LIMIT 1""",
            (key, path, source["id"], path + ".source_url", source["canonical_url"])).fetchone()
        return self.decode_job(dict(row)) if row else None

    def collection_status(self, source, recent_jobs=None):
        """Describe the latest selected task even when its source never ran."""
        with self.connect() as con:
            return self._read_collection_status(con, source, recent_jobs)

    def _read_collection_status(self, con, source, recent_jobs):
        job = self._latest_source_job(con, source, recent_jobs)
        successful = [source.get(key) for key in ('last_refresh_at','last_complete_scan_at','last_discovery_at') if source.get(key)]
        last_success = max(successful, key=source_time_key, default=None)
        result = {'state': 'idle', 'last_success_at': last_success,
                  'last_attempt_at': None, 'finished_at': None, 'processed': 0, 'added_clips': None,
                  'added_included': None, 'skipped': 0, 'error': None, 'job_id': None, 'mode': None,
                  'current_page': None, 'scope': None, 'can_resume': False, 'unavailable': []}
        if not job:
            return result
        cp = job['checkpoints'].get(str(source['id']), {})
        if cp.get('index_fetched_at'):
            result['index_fetched_at'] = cp['index_fetched_at']
        phase = cp.get('state')
        error = next((item for item in reversed(job['errors']) if item.get('source_id') == source['id']), None)
        active = job['state'] in {'queued', 'running'}
        if phase == 'completed':
            state = 'completed'
        elif phase == 'running':
            state = 'running' if active else job['state']
        elif phase == 'failed':
            # Earlier sources can fail independently before another one pauses the scan.
            paused = job['state'] == 'paused' and (error is None or error.get('category') in SCAN_PAUSE_CATEGORIES)
            state = 'paused' if paused else 'failed'
        else:
            state = 'queued' if active else 'not_started'
        if not error and phase == 'running' and job['state'] == 'failed':
            error = next((item for item in reversed(job['errors']) if item.get('category') == 'internal'), None)
        result.update(state=state, last_attempt_at=cp.get('attempted_at', job['started_at'] if cp and phase != 'pending' else None),
                      finished_at=cp.get('finished_at') or (job.get('finished_at') if not active else None),
                      processed=cp.get('processed', 0), added_clips=cp.get('added_clips'),
                      added_included=cp.get('added_included'), skipped=len(cp.get('unavailable', [])),
                      error=error, job_id=job['id'], mode=job['mode'], current_page=cp.get('current_page'),
                      scope=cp.get('scope'), unavailable=cp.get('unavailable', []), can_resume=state != 'completed' and job['state'] in {'failed','paused','interrupted','cancelled'})
        return result

    @staticmethod
    def _source_row(row):
        if row["source_type"] not in SINGING_COLLECTION_TYPES:
            row["singing_collection"] = 0
        row["required_tags"] = decode_metadata(row["required_tags"])
        row["last_error"] = decode_metadata(row["last_error"]) if row["last_error"] else None
        return row

    def _read_source(self, con, source_id, *, include_counts=True):
        query = (SOURCE_SELECT + " WHERE s.id=? GROUP BY s.id" if include_counts
                 else "SELECT * FROM sources WHERE id=?")
        row = con.execute(query, (source_id,)).fetchone()
        return self._source_row(dict(row)) if row is not None else None

    def source(self, source_id, *, include_counts=True):
        with self.connect() as con:
            return self._read_source(con, source_id, include_counts=include_counts)

    def add_source(self, name, url, singing_collection=False):
        fields = parse_source(url)
        if fields["source_type"] not in SINGING_COLLECTION_TYPES:
            singing_collection = False
        with self.connect() as con:
            inserted = con.execute(
                "INSERT INTO sources(source_type,display_name,uid,collection_id,canonical_url,singing_collection,created_at) "
                "VALUES(?,?,?,?,?,?,?)",
                (fields["source_type"], name or fields["uid"], fields["uid"], fields["collection_id"],
                 fields["canonical_url"], int(singing_collection), now()),
            )
            return self._read_source(con, inserted.lastrowid)

    def update_source(self, source_id, patch):
        changes = dict(patch)
        url = changes.pop("url", None)
        expected = changes.pop("expected", {})
        with self.connect() as con:
            con.execute("BEGIN IMMEDIATE")
            in_use = con.execute("""SELECT 1 FROM sync_jobs AS j WHERE state IN ('queued','running')
                AND EXISTS (SELECT 1 FROM json_each(j.source_ids) WHERE value=?) LIMIT 1""",
                (source_id,),
            ).fetchone()
            if in_use:
                raise SourceInUse()
            current = con.execute("SELECT canonical_url,source_type,uid,collection_id,display_name,enabled,singing_collection "
                                  "FROM sources WHERE id=?",
                                  (source_id,)).fetchone()
            if current is None:
                raise KeyError(source_id)
            if any(current[key] != value for key, value in expected.items()):
                raise SourceConflict()
            if url is not None and url.strip() != current["canonical_url"]:
                identity = parse_source(url)
                if identity["canonical_url"] != current["canonical_url"]:
                    changes.update(identity)
                    # Normalizing a restored URL can leave the uploader or collection unchanged.
                    if any(identity[key] != current[key] for key in ("source_type", "uid", "collection_id")):
                        changes.update(verification_status="pending", verified_uid=None, resolved_name=None,
                                       verification_method=None, last_complete_scan_at=None, last_refresh_at=None,
                                       last_discovery_at=None, last_error=None)
                        con.execute("DELETE FROM memberships WHERE source_id=?", (source_id,))
            kind = changes.get("source_type", current["source_type"])
            if kind not in SINGING_COLLECTION_TYPES and changes.get("singing_collection", current["singing_collection"]):
                changes["singing_collection"] = 0
            if changes:
                assignments = ",".join(key + "=?" for key in changes)
                con.execute("UPDATE sources SET " + assignments + " WHERE id=?", [*changes.values(), source_id])
            return self._read_source(con, source_id)

    def verified_source(self, source_id, identity):
        self.execute("UPDATE sources SET resolved_name=?,verified_uid=?,verification_status='verified',verification_method=?,last_error=NULL WHERE id=?", (identity["name"],identity["uid"],identity["method"],source_id))

    def missing_songlist_links(self, source_id, after_id=None, limit=40):
        if not 1 <= limit <= 100 or (after_id is not None and not -(2**63) <= after_id < 2**63):
            raise ValueError("歌单链接的分页参数无效。")
        if not -(2**63) <= source_id < 2**63:
            raise KeyError(source_id)
        items = []
        next_after_id = None
        with self.connect() as con:
            con.execute("BEGIN")
            source = con.execute("SELECT source_type FROM sources WHERE id=?", (source_id,)).fetchone()
            if source is None:
                raise KeyError(source_id)
            if source["source_type"] != "songlist":
                raise ValueError("此来源不是整理歌单。")
            cursor_clause = "AND c.id>?" if after_id is not None else ""
            # Restored composite keys may contain text or fractions that cannot be integer cursors.
            rows = con.execute(
                "SELECT c.id,c.song_title,c.original_artist,c.bvid FROM curated_songs c "
                f"WHERE c.source_id=? {cursor_clause} AND typeof(c.id)='integer' AND c.bvid IS NOT NULL "
                "AND NOT EXISTS(SELECT 1 FROM videos v WHERE v.bvid=c.bvid) ORDER BY c.id",
                (source_id, after_id) if after_id is not None else (source_id,),
            )
            for row in rows:
                bvid = row["bvid"]
                # A restored legacy row must still be a real BV identifier before becoming a link.
                if not valid_bvid(bvid):
                    continue
                if len(items) == limit:
                    next_after_id = items[-1]["id"]
                    break
                items.append({**dict(row), "url": f"https://www.bilibili.com/video/{bvid}/"})
        return {"items": items, "next_after_id": next_after_id, "attribution": CURATOR, "source_url": SONGLIST_URL}

    def save_songlist(self, source, rows):
        stamp = now()
        with self.connect() as con:
            con.execute('DELETE FROM curated_songs WHERE source_id=?', (source['id'],))
            con.executemany('INSERT INTO curated_songs(source_id,id,song_title,original_artist,language,style,bvid,fetched_at) VALUES(?,?,?,?,?,?,?,?)',
                            ((source['id'], row['id'], row['song_title'], row['original_artist'], row['language'], row['style'], row['bvid'], stamp)
                             for row in rows))

    def save_video(self, source, data, tags, cached=None, collection_job=None):
        validated_video(data, data["bvid"])
        stamp = now()
        bvid = data["bvid"]
        if source["source_type"] == "uploader" and not video_has_uploader(data, source["uid"]):
            raise ValueError("Video owner and coauthors do not match configured UID")
        raw_stats = data.get("stat")
        if not isinstance(raw_stats, dict):
            raw_stats = {}
        stats = {}
        for key in ("view", "like", "coin", "favorite", "share", "reply", "danmaku"):
            value = raw_stats.get(key)
            stats[key] = value if isinstance(value, int) and not isinstance(value, bool) and value >= 0 else None
        thumbnail = data.get("pic")
        if not isinstance(thumbnail, str):
            thumbnail = None
        elif thumbnail.startswith("http://"):
            thumbnail = "https://" + thumbnail[7:]
        provenance = {"details": "https://api.bilibili.com/x/web-interface/view", "tags": "https://api.bilibili.com/x/tag/archive/tags", "retrieved_at": stamp}
        published_at = UTC_EPOCH + timedelta(seconds=data["pubdate"])
        fields = dict(bvid=bvid, aid=video_aid(data.get("aid")), uploader_uid=str(data["owner"]["mid"]), uploader_name=data["owner"]["name"],raw_title=data["title"], description=data.get("desc") or "", tags=encode(tags), thumbnail_url=thumbnail,
                      published_at=published_at.isoformat(timespec="seconds"), duration_seconds=duration_seconds(data.get("duration")), verification_status="verified",availability_status="available", statistics=encode(stats), stats_fetched_at=stamp, stats_scope="submission", fetched_at=stamp, provenance=encode(provenance),raw_metadata=encode(data))
        if cached:
            for field in ("fetched_at", "stats_fetched_at", "provenance"):
                fields[field] = cached[field]
        performer_mentioned = mentions_performer(data, tags)
        with self.connect() as con:
            added_clips = added_included = 0
            curated_titles = {row[0] for row in con.execute('SELECT song_title FROM curated_songs WHERE bvid=?', (bvid,))}
            match_curated = curated_song_matcher(curated_titles, len(data["pages"]) > 1)
            con.execute("INSERT INTO videos(" + ",".join(fields) + ") VALUES(" + ",".join("?" for _ in fields) + ") ON CONFLICT(bvid) DO UPDATE SET " + ",".join(f"{k}=excluded.{k}" for k in fields if k != "bvid"), list(fields.values()))
            con.execute("INSERT INTO memberships VALUES(?,?,?,?) ON CONFLICT(source_id,video_bvid) DO UPDATE SET last_seen_at=excluded.last_seen_at", (source["id"],bvid,stamp,stamp))
            # Prefer verified singing evidence from any source that still lists this BV.
            # A video found only by tag discovery must still pass that source's tag rules.
            classification_source = source
            for membership in con.execute("""
                SELECT s.source_type,s.singing_collection,s.verification_status
                FROM memberships m JOIN sources s ON s.id=m.source_id
                WHERE m.video_bvid=? AND s.source_type!='search' AND (s.id=? OR s.verification_status='verified')
            """, (bvid, source["id"])):
                classification_source = dict(membership)
                if is_singing_collection(classification_source):
                    break
            required_tags_match = matches_required_tags(classification_source, tags)
            shared_singing = None
            if len(data["pages"]) > 1 and required_tags_match and not is_singing_collection(classification_source):
                shared_singing = singing_in_title_or_tags(data, tags)
            # Old CIDs stay stored so annotations/bookmarks can survive a later reappearance.
            unseen_parts = {row["id"]: row for row in con.execute("""
                SELECT p.id,a.manual_fields,a.display_song_title,a.inclusion_status,a.classification_reason,a.classification_version
                FROM parts p LEFT JOIN annotations a ON a.clip_id=p.id WHERE p.video_bvid=?
            """, (bvid,))}
            # Bulk reviews repeat the same field names. Cache the eight combinations of title, group and status.
            decode_fields = lru_cache(maxsize=8)(decode_metadata) if len(unseen_parts) > 1 else decode_metadata
            for part in data["pages"]:
                # Public snapshots can represent an omitted caption as JSON null.
                if part.get("part") is None:
                    part = {**part, "part": ""}
                clip_id = f"{bvid}:{part['cid']}"
                con.execute("""
                    INSERT INTO parts(id,video_bvid,cid,part_number,raw_part_title,duration_seconds,active)
                    VALUES(?,?,?,?,?,?,1) ON CONFLICT(id) DO UPDATE SET
                        part_number=excluded.part_number, raw_part_title=excluded.raw_part_title,
                        duration_seconds=excluded.duration_seconds, active=1
                    WHERE (parts.part_number, parts.raw_part_title, parts.duration_seconds, parts.active)
                       IS NOT (excluded.part_number, excluded.raw_part_title, excluded.duration_seconds, 1)
                """, (clip_id, bvid, str(part["cid"]), part["page"], part["part"], duration_seconds(part.get("duration"))))
                curated = match_curated(part.get("part", ""))
                title,status,reason,version = classify(data,part,tags,classification_source,
                                                      curated_song=curated, performer_mentioned=performer_mentioned,
                                                      required_tags_match=required_tags_match, shared_singing=shared_singing)
                previous = unseen_parts.pop(clip_id, None)
                if previous is None:
                    added_clips += 1
                    added_included += int(status == "included")
                if previous is not None and previous["manual_fields"] is not None:
                    manual = decode_fields(previous["manual_fields"])
                    if "display_song_title" in manual:
                        title = previous["display_song_title"]
                    if "inclusion_status" in manual:
                        status,reason = previous["inclusion_status"],previous["classification_reason"]
                    saved = (previous["display_song_title"], previous["inclusion_status"],
                             previous["classification_reason"], previous["classification_version"])
                    classification = (title, status, reason, version)
                    if classification != saved:
                        con.execute("UPDATE annotations SET display_song_title=?,inclusion_status=?,"
                                    "classification_reason=?,classification_version=? WHERE clip_id=?",
                                    (*classification, clip_id))
                else:
                    con.execute("INSERT INTO annotations(clip_id,display_song_title,inclusion_status,classification_reason,classification_version) VALUES(?,?,?,?,?)", (clip_id,title,status,reason,version))
            if unseen_parts:
                con.execute("UPDATE parts SET active=0 WHERE active=1 AND id IN (SELECT value FROM json_each(?))",
                            (encode(list(unseen_parts)),))
            if collection_job:
                job, cp = collection_job
                next_cp, processed = self._write_video_checkpoint(con, source["id"], bvid, job, cp, added_clips, added_included)
        if collection_job:
            # The surrounding transaction has committed. A failed commit must
            # leave the live checkpoint intact for the failure handler and resume.
            cp.update(next_cp)
            job["processed"] = processed
        return len(data["pages"])

    @staticmethod
    def _write_video_checkpoint(con, source_id, bvid, job, cp, added_clips, added_included):
        seen = updated_seen_ids(cp.get("seen", ()), bvid)
        next_cp = {**cp, "seen": seen, "processed": len(seen)}
        if "added_clips" in cp:
            next_cp["added_clips"] += added_clips
            next_cp["added_included"] = cp.get("added_included", 0) + added_included
        checkpoints = {**job["checkpoints"], str(source_id): next_cp}
        processed = sum(checkpoint.get("processed", 0) for checkpoint in checkpoints.values())
        heartbeat = datetime.now(timezone.utc).isoformat(timespec="microseconds")
        update = con.execute("UPDATE sync_jobs SET checkpoints=?,processed=?,heartbeat=? WHERE id=?",
                             (encode(checkpoints), processed, heartbeat, job["id"]))
        if update.rowcount != 1:
            raise ValueError("找不到此采集任务。")
        return next_cp, processed

    def reuse_video(self, source, video, collection_job=None, *, metadata=None):
        # Reclassification and a new membership are not a fresh upstream retrieval.
        if metadata is None:
            metadata = decode_metadata(video["raw_metadata"])
        self.save_video(source, metadata, decode_metadata(video["tags"]), cached=video, collection_job=collection_job)

    def catalog_query(self, sort, q="", status="included", source_id=None, uploader=None, after=None, before=None,
                      bookmarked=False, before_exclusive=False, **_):
        clauses, args = ([ACTIVE_CLIPS], []) if status == "all" else ([CLIPS_BY_STATUS], [status])
        if len(q) > 2048:
            raise ValueError("搜索内容最多 2,048 个字符。请缩短分享文字或删除链接中的跟踪参数，并保留分 P 参数。")
        reference = video_reference(q) if q else None
        if len(q) > 500 and (not reference or reference[1] == 0):
            raise ValueError("普通搜索最多 500 个字符。较长的输入须为有效的哔哩哔哩视频链接或分享文本。")
        text_search = not reference and bool(q.strip())
        if reference:
            bvid, part = reference
            clauses.append("v.bvid=?")
            args.append(bvid)
            if part == 0:
                # Invalid or conflicting p values must never match a restored part numbered zero.
                clauses.append("0")
            elif part is not None:
                clauses.append("p.part_number=?")
                args.append(part)
        if source_id is not None:
            # Start with a smaller source when the status filter would scan most of the catalog.
            broad = status in ("all", self._majority_status) and source_id in self._small_sources
            if (text_search or broad) and not any((reference, bookmarked, uploader, after, before)):
                clauses.append(f"p.video_bvid IN ({SOURCE_VIDEOS})")
            else:
                clauses.append("EXISTS(SELECT 1 FROM memberships m WHERE m.video_bvid=v.bvid AND m.source_id=?)")
            args.append(source_id)
        upload_where, upload_args = upload_filters(uploader, after, before, before_exclusive)
        if upload_where:
            clauses.append(upload_where)
            args.extend(upload_args)
        if bookmarked:
            clauses.append(BOOKMARK_FILTER)
        # Let SQLite discard rows before calling the Python text normalizer.
        if text_search:
            clauses.append(
                f"catalog_matches({DISPLAY_TITLE} || ' ' || a.song_group || ' ' || v.raw_title || ' ' || "
                "p.raw_part_title || ' ' || v.uploader_name, v.tags, ?)"
            )
            args.append(normalize_performer(q))
        # With four parts per upload, even a bare majority spans two parts per upload on average.
        broad_multipart = (len(clauses) == 1 and status in ("all", self._majority_status)
                           and self._average_parts_per_upload >= 4)
        return " AND ".join(clauses), args, reference, clip_order(sort, reference, broad_multipart)

    @staticmethod
    def clip_row(row):
        for key in ("tags", "statistics", "provenance", "manual_fields"):
            row[key] = decode_metadata(row[key])
        row['songlist_attribution'], row['songlist_url'] = songlist_credit(row['has_curated_credit'])
        return row

    def clips(self, page=1, page_size=40, sort="newest", *, compact=False, q="", **filters):
        where, args, reference, order = self.catalog_query(sort, q=q, **filters)
        offset = (page - 1) * page_size
        with self.connect() as con:
            con.execute("BEGIN")
            # Group counts only when the average upload can fill a page.
            multipart = not reference and 1 < page_size <= self._average_parts_per_upload
            if q.strip() and reference is None:
                items, total = text_search_page(con, compact, where, args, order, offset, page_size, multipart)
            else:
                # SQLite already uses the date range efficiently for All with both bounds.
                status = filters.get("status", "included")
                bounded = filters.get("after") is not None and filters.get("before") is not None
                broad = status == self._majority_status or (status == "all" and not bounded)
                # Other filters can use more selective indexes.
                date_page = (offset <= self._date_page_max_offset and broad and sort in ("newest", "oldest")
                             and reference is None and filters.get("source_id") is None
                             and not filters.get("uploader") and not filters.get("bookmarked"))
                page_from = DATE_PAGE_FROM if date_page else CLIP_FROM
                page_sql = page_from + where + f" ORDER BY {order} LIMIT ? OFFSET ?"
                if multipart:
                    query = multipart_rows_sql(compact, page_sql)
                    column_args = ()
                else:
                    columns, column_args = page_columns(compact, reference)
                    if offset or date_page:
                        # Resolve page IDs before reading metadata or counting siblings, including tied uploads.
                        ids_json = "(SELECT json_group_array(id) FROM (SELECT p.id" + page_sql + "))"
                        query = page_rows_sql(columns, ids_json)
                    else:
                        query = "SELECT " + columns + page_sql
                # Any offset beyond SQLite's signed integer range is already past the last row.
                sql_offset = min(offset, 2**63 - 1)
                items = list(dict_rows(con.execute(query, [*column_args, *args, page_size, sql_offset])))
                # An empty later page may be anywhere beyond the last match.
                if len(items) < page_size and (page == 1 or items):
                    total = offset + len(items)
                else:
                    # Every part references a video, but a restored part can lack an annotation.
                    count_from = CLIP_FROM
                    if where in (ACTIVE_CLIPS, CLIPS_BY_STATUS):
                        count_from = " FROM parts p JOIN annotations a ON a.clip_id=p.id"
                    elif date_page:
                        count_from = DATE_PAGE_FROM
                    elif not filters.get("bookmarked"):
                        count_from = " FROM parts p" + CLIP_METADATA_JOINS
                    total = con.execute("SELECT COUNT(*)" + count_from + where, args).fetchone()[0]
        if not compact:
            for item in items:
                self.clip_row(item)
        return {"items": items, "total": total, "page": page, "page_size": page_size}

    @contextmanager
    def export_rows(self, format, *, sort="newest", grouped=False, **filters):
        where, args, reference, order = self.catalog_query(sort, **filters)
        extra_join = ""
        count_args = ()
        if filters.get("bookmarked"):
            # Source, uploader and date filters keep whole uploads together, but grouping
            # a subset only paid off reliably for longer videos in export benchmarks.
            threshold = 4 if where == f"{ACTIVE_CLIPS} AND {BOOKMARK_FILTER}" else 32
            broad_multipart = (self._bookmarks_per_upload >= threshold and filters.get("status") == "all"
                               and not filters.get("q", "").strip())
        else:
            # Even a source with a single upload can match thousands of parts.
            broad_multipart = self._average_parts_per_upload >= 2 and not reference
        if format == "json" and (where in (ACTIVE_CLIPS, CLIPS_BY_STATUS) or broad_multipart):
            # Count all active siblings once per upload, including those outside the filter.
            columns = catalog_columns(False, "COALESCE(counts.total,1)")
            upload_where, count_args = upload_filters(**filters)
            count_filter = ""
            if upload_where:
                count_filter = f" AND video_bvid IN (SELECT v.bvid FROM videos v WHERE {upload_where})"
            source_id = filters.get("source_id")
            if source_id in self._small_sources:
                count_filter += f" AND video_bvid IN ({SOURCE_VIDEOS})"
                count_args = (*count_args, source_id)
            extra_join = f""" LEFT JOIN (
                SELECT video_bvid,COUNT(*) AS total FROM parts WHERE active=1{count_filter}
                GROUP BY video_bvid HAVING COUNT(*)>1
            ) counts ON counts.video_bvid=p.video_bvid"""
        elif format == "json":
            columns, count_args = page_columns(False, reference)
        else:
            columns = (f"{DISPLAY_TITLE},v.raw_title,v.uploader_name,v.published_at,"
                       "p.video_bvid,p.cid,p.part_number," + PLAYBACK_URL + ",a.inclusion_status," + CURATED_CREDIT)
        if count_args:
            # Grouped exports bind the ranking filters before the part counts.
            args = (*args, *count_args) if grouped else (*count_args, *args)
        query = ordered_catalog_sql(columns, where, order, grouped, extra_join)
        with self.connect() as con:
            # The cursor holds one read snapshot until the export is completely spooled.
            rows = con.execute(query, args)
            if format == "json":
                yield (self.clip_row(row) for row in dict_rows(rows))
            else:
                rows.row_factory = None
                yield (row[:-1] + songlist_credit(row[-1]) for row in rows)

    def grouped_clips(self, page=1, page_size=40, sort="newest", *, compact=False, **filters):
        """Page complete song groups, retaining every matching recording."""
        where, args, reference, order = self.catalog_query(sort, **filters)
        start = (page - 1) * page_size
        stop = start + page_size
        seen_groups, selected = set(), {}
        total_clips = 0
        with self.connect() as con:
            reuse_grouped_title(con, sort)
            con.execute("BEGIN")
            # A group's first recording determines its position. Count and select in
            # the same pass to avoid repeating expensive text filters and sorting.
            ordered = "SELECT p.id," + GROUP_KEY + CLIP_FROM + where + " ORDER BY " + order
            con.row_factory = None
            for clip_id, key in con.execute(ordered, args):
                total_clips += 1
                if key not in seen_groups:
                    if start <= len(seen_groups) < stop:
                        selected[key] = []
                    seen_groups.add(key)
                if key in selected:
                    selected[key].append(clip_id)
            total_groups = len(seen_groups)
            del seen_groups
            rows_by_id = {}
            if selected:
                ids = [clip_id for group in selected.values() for clip_id in group]
                if not reference and len(ids) > 1 and self._average_parts_per_upload >= max(2, page_size):
                    rows = con.execute(multipart_rows_sql(compact), (encode(ids),))
                else:
                    columns, params = selected_page_columns(con, compact, ids, reference)
                    query = "SELECT " + columns + CLIP_FROM + " WHERE p.id IN (SELECT value FROM json_each(?))"
                    rows = con.execute(query, params)
                rows_by_id = {row["id"]: row for row in dict_rows(rows)}
        groups, items = [], []
        for key, ids in selected.items():
            first = rows_by_id[ids[0]]
            groups.append({"key": key, "title": first["song_group"].strip() or first["display_song_title"],
                           "count": len(ids), "clip_ids": ids})
            items.extend(rows_by_id[clip_id] for clip_id in ids)
        if not compact:
            for item in items:
                self.clip_row(item)
        return {"groups": groups, "items": items, "total": total_groups, "total_clips": total_clips,
                "page": page, "page_size": page_size}

    def listening_history(self):
        # Restored plays must stay visible and clearable even if a missing annotation blocks playback.
        sql = f"""SELECT h.last_played_at,history_microseconds(h.last_played_at) AS played_us,{QUEUE_FIELDS},
                  CASE WHEN a.clip_id IS NOT NULL AND {PLAYABLE} THEN {PART_URL} END AS playback_url
                  FROM listening_history h CROSS JOIN parts p ON p.id=h.clip_id
                  JOIN videos v ON v.bvid=p.video_bvid LEFT JOIN annotations a ON a.clip_id=p.id
                  ORDER BY played_us DESC,p.id LIMIT 100"""
        with self.connect() as con:
            rows = list(dict_rows(con.execute(sql)))
        for row in rows:
            row["last_played_at_ms"] = row.pop("played_us") // 1000
        return rows

    def record_listening(self, clip_id, played_at_ms=None):
        played_at = datetime.now(timezone.utc)
        if played_at_ms is not None and played_at_ms / 1000 < played_at.timestamp():
            played_at = datetime.fromtimestamp(played_at_ms / 1000, timezone.utc)
        with self.connect() as con:
            con.execute('BEGIN IMMEDIATE')
            row = con.execute("SELECT h.last_played_at," + PLAYBACK_URL + CLIP_FROM +
                              " LEFT JOIN listening_history h ON h.clip_id=p.id WHERE p.id=?", (clip_id,)).fetchone()
            if row is None:
                raise KeyError(clip_id)
            if not row['playback_url']:
                raise ValueError('此片段当前不可播放。')
            if row['last_played_at']:
                previous = datetime.fromisoformat(row['last_played_at'])
                # A restored timestamp from a clock that ran ahead must allow the next play.
                if played_at < previous <= datetime.now(timezone.utc):
                    return {'saved': False}
            con.execute('INSERT INTO listening_history(clip_id,last_played_at) VALUES(?,?) '
                        'ON CONFLICT(clip_id) DO UPDATE SET last_played_at=excluded.last_played_at',
                        (clip_id, played_at.isoformat(timespec='microseconds')))
            excess = con.execute('SELECT COUNT(*) FROM listening_history').fetchone()[0] - 100
            if excess > 0:
                # Evict from the end of the displayed history, including its clip ID tie-break.
                con.execute('DELETE FROM listening_history WHERE clip_id IN '
                            '(SELECT clip_id FROM listening_history ORDER BY history_microseconds(last_played_at),clip_id DESC LIMIT ?)',
                            (excess,))
        return {'saved': True}

    def _read_clip(self, con, clip_id):
        record = con.execute(CLIP_SELECT + " WHERE p.id=?", (clip_id,)).fetchone()
        if record is None:
            return None
        row = dict(record)
        # Match the catalog's active=1 rule even for malformed flags in older backups.
        row["active"] = int(row["active"] == 1)
        row["sources"] = [dict(source) for source in con.execute(
            "SELECT s.id,s.display_name,s.source_type,s.canonical_url FROM sources s "
            "JOIN memberships m ON m.source_id=s.id WHERE m.video_bvid=?", (row["video_bvid"],))]
        row["songlist_credits"] = []
        if row["has_curated_credit"]:
            row["songlist_credits"] = [dict(credit) for credit in con.execute(
                "SELECT cs.song_title,cs.original_artist,cs.language,cs.style,cs.fetched_at,s.canonical_url "
                "FROM curated_songs cs JOIN sources s ON s.id=cs.source_id WHERE cs.bvid=?", (row["video_bvid"],))]
        return self.clip_row(row)

    def clip(self, clip_id):
        with self.connect() as con:
            con.execute("BEGIN")
            return self._read_clip(con, clip_id)

    def playback_target(self, clip_id):
        return self.one("SELECT p.video_bvid,p.cid," + PLAYBACK_URL + CLIP_FROM + " WHERE p.id=?", (clip_id,))

    def resume_state(self, *, summary):
        # Removing clip_ids before applying the small checkpoint avoids sending the whole
        # array through Python just to show the current song and preferences at startup.
        value = ("json_patch(json_remove(s.value,'$.clip_ids'),COALESCE(p.value,'{}'))"
                 if summary else PLAYER_STATE_VALUE)
        with self.connect() as con:
            con.execute("BEGIN")
            row = con.execute(f"""
                SELECT {value} AS value,
                       CASE WHEN json_type(s.value,'$.clip_ids[0]') IS NOT NULL THEN
                         COALESCE(p.queue_key,json_array(json_extract(s.value,'$.name'),json_extract(s.value,'$.clip_ids')))
                       END AS queue_identity
                FROM playback_state s LEFT JOIN playback_progress p ON p.id=s.id WHERE s.id=1
            """).fetchone()
            saved = PlayerState.model_validate_json(row["value"]) if row else PlayerState()
            identity = row["queue_identity"] if row else None
            result = saved.model_dump(exclude={"clip_ids"} if summary else set())
            # Restored/legacy queues have no progress key. Their ordered IDs and name
            # identify the queue without creating or exposing a progress write token.
            result["resume_queue_key"] = hashlib.sha256(identity.encode("utf-8")).hexdigest() if identity else None
            if summary:
                current = None
                if identity is not None and saved.current_id is not None:
                    # Bind the same ID in both checks so the queue scan is independent of the clip row.
                    current = con.execute(f"SELECT p.id,{DISPLAY_TITLE} AS display_song_title" + CLIP_FROM + f"""
                        WHERE p.id=?1 AND {PLAYABLE} AND EXISTS(
                            SELECT 1 FROM playback_state s,json_each(s.value,'$.clip_ids') i
                            WHERE s.id=1 AND i.value=?1)
                    """, (saved.current_id,)).fetchone()
                result["current_item"] = dict(current) if current else None
            else:
                result["items"] = self.saved_queue(saved.clip_ids, compact=True, connection=con)
            return result

    def saved_queue(self, clip_ids, *, compact=False, connection=None):
        if not clip_ids:
            return []
        # Look up unique IDs in index order, then restore the saved order and repeats below.
        by_id = dict.fromkeys(clip_ids)
        ids = sorted(by_id)
        with self.connect() if connection is None else nullcontext(connection) as con:
            # The WHERE clause checks availability and part uniqueness for both queue formats.
            # Skip grouping if the last overview contained only single-part uploads.
            if not compact and len(ids) > 1 and self._average_parts_per_upload != 1:
                sql = multipart_rows_sql(compact=False, playable_only=True)
            else:
                columns = PLAYABLE_QUEUE_COLUMNS if compact else catalog_columns(False, playable_only=True)
                joins = CLIP_METADATA_JOINS if compact else CLIP_JOINS
                sql = "SELECT " + columns + REQUESTED_PARTS_FROM + joins
            for row in dict_rows(con.execute(sql + " WHERE " + PLAYABLE, (encode(ids),))):
                by_id[row['id']] = row if compact else self.clip_row(row)
        return [item for clip_id in clip_ids if (item := by_id[clip_id]) is not None]

    def playback_queue(self, sort="newest", *, grouped=False, **filters):
        where, args, _, order = self.catalog_query(sort, **filters)
        columns = QUEUE_COLUMNS + ("," + GROUP_KEY + " AS group_key" if grouped else "")
        sql = ordered_catalog_sql(columns, where, order, grouped=False)
        with self.connect() as con:
            if grouped:
                reuse_grouped_title(con, sort)
            rows = con.execute(sql, args)
            if not grouped:
                return list(dict_rows(rows))
            # Build groups in first-seen order as the queue loads. Exclude the final
            # grouping key from each playback item by zipping only the queue fields.
            rows.row_factory = None
            fields = [column[0] for column in rows.description[:-1]]
            groups = {}
            for row in rows:
                groups.setdefault(row[-1], []).append(dict(zip(fields, row)))
        return [item for group in groups.values() for item in group]

    def playlist_copy_links(self, clip_ids, *, as_json=False):
        # A saved CID stays the same when a multipart video is reordered.
        # Assemble the ordered response in SQLite so copying a large draft needs
        # no intermediate Python list of URL strings.
        sql = f"""
            SELECT json_object('links', json_group_array(link), 'skipped', ? - count(*))
            FROM (
                SELECT {PART_URL} AS link {REQUESTED_PARTS_FROM}{CLIP_METADATA_JOINS}
                WHERE {PLAYABLE} ORDER BY requested.key
            )"""
        with self.connect() as con:
            con.text_factory = bytes
            payload = con.execute(sql, (len(clip_ids), encode(clip_ids))).fetchone()[0]
        return payload if as_json else json.loads(payload)

    def resolve_playlist_links(self, links, *, break_before=()):
        targets = {}
        invalid = duplicates = 0
        for reference in pasted_video_references(links, break_before):
            if reference is None or reference[1] == 0:
                invalid += 1
                continue
            bvid, part = reference
            target = (bvid, part or 1)
            if target in targets:
                duplicates += 1
            else:
                targets[target] = None

        # json_each assigns a dense, zero-based ordinal to each distinct target.
        target_count = len(targets)
        found = bytearray(target_count)
        playable = []
        if targets:
            # Look up each requested (video, part number) pair directly.
            # A previously archived CID can share a part number with its replacement.
            sql = f"""
                SELECT {QUEUE_COLUMNS}, requested.key AS ordinal
                FROM json_each(?) requested CROSS JOIN parts p
                ON p.video_bvid=json_extract(requested.value,'$[0]')
                AND p.part_number=json_extract(requested.value,'$[1]'){CLIP_METADATA_JOINS}"""
            with self.connect() as con:
                rows = con.execute(sql, (encode(list(targets)),))
                del targets  # Release the lookup keys before accumulating queue items.
                playable = [None] * target_count
                # Keep the ordinal last so zip skips it without slicing every row.
                rows.row_factory = None
                columns = [column[0] for column in rows.description[:-1]]
                url_index = columns.index("playback_url")
                for row in rows:
                    ordinal = row[-1]
                    found[ordinal] = 1
                    if row[url_index]:
                        playable[ordinal] = dict(zip(columns, row))
        # A fully matched paste is already in input order. Only copy rows to close gaps.
        if None in playable:
            playable = [item for item in playable if item is not None]
        matched = found.count(1)
        return {"items": playable, "invalid": invalid, "duplicates": duplicates,
                "missing": target_count - matched, "unavailable": matched - len(playable)}

    def playlists(self):
        sql = """SELECT l.id,l.name,l.created_at,l.updated_at,
                        (SELECT COUNT(*) FROM playlist_items i WHERE i.playlist_id=l.id)
                 FROM playlists l ORDER BY l.id DESC"""
        with self.connect() as con:
            con.row_factory = None
            rows = [{'id': pid, 'name': name, 'created_at': created, 'updated_at': updated, 'count': count}
                    for pid, name, created, updated, count in con.execute(sql)]
        # Stable sorting keeps descending ID order for tied instants and leaves revision timestamps untouched.
        rows.sort(key=lambda row: utc_timestamp(row['updated_at']) or '', reverse=True)
        return rows

    @staticmethod
    def _read_playlist(con, playlist_id):
        row = con.execute('SELECT * FROM playlists WHERE id=?', (playlist_id,)).fetchone()
        if row is None:
            raise KeyError(playlist_id)
        result = dict(row)
        items = con.execute(
            QUEUE_SELECT + ' JOIN playlist_items pi ON pi.clip_id=p.id WHERE pi.playlist_id=? ORDER BY pi.position,pi.clip_id',
            (playlist_id,),
        )
        result['items'] = list(dict_rows(items))
        result['revision'] = playlist_revision(row, [item['id'] for item in result['items']])
        return result

    def playlist(self, playlist_id):
        with self.connect() as con:
            con.execute('BEGIN')
            return self._read_playlist(con, playlist_id)

    @staticmethod
    def _playlist_clip_ids(con, playlist_id):
        # Read the revision's ordered IDs in one value, including the same tie-break as _read_playlist.
        row = con.execute("""
            SELECT json_group_array(clip_id) FROM (
                SELECT clip_id FROM playlist_items WHERE playlist_id=? ORDER BY position,clip_id
            )""", (playlist_id,)).fetchone()
        return json.loads(row[0])

    @staticmethod
    def _check_playlist_revision(con, playlist_id, expected_revision):
        """Return the ordered clip IDs used for a guarded write, or None for an unguarded write."""
        if expected_revision is None:
            return
        row = con.execute('SELECT * FROM playlists WHERE id=?', (playlist_id,)).fetchone()
        if row is None:
            raise PlaylistConflict()
        ids = Database._playlist_clip_ids(con, playlist_id)
        if playlist_revision(row, ids) != expected_revision:
            raise PlaylistConflict()
        return ids

    def save_playlist(self, name=None, clip_ids=None, playlist_id=None, *, expected_revision=None, summary=False):
        empty_update = playlist_id is not None and name is None and clip_ids is None
        with self.connect() as con:
            con.execute('BEGIN' if empty_update else 'BEGIN IMMEDIATE')
            ids = None
            if playlist_id is not None:
                ids = self._check_playlist_revision(con, playlist_id, expected_revision)
                if empty_update and summary and expected_revision is not None:
                    # The ordered contents and saved metadata already matched this revision.
                    return {'id': playlist_id, 'revision': expected_revision}
            if name is not None:
                name = name.strip()
                if not 1 <= len(name) <= 80:
                    raise ValueError('歌单名称需要 1–80 个字符。')
            stamp = datetime.now(timezone.utc).isoformat(timespec='microseconds')
            if playlist_id is None:
                if not name:
                    raise ValueError('请输入歌单名称。')
                # SQLite can reuse a deleted rowid while the Windows clock is still on the same tick.
                # Keep IDs exact in JavaScript when creating an independent playlist.
                for _ in range(8):
                    playlist_id = 1 + secrets.randbelow(2**53 - 1)
                    inserted = con.execute('INSERT INTO playlists(id,name,created_at,updated_at) VALUES(?,?,?,?) '
                                           'ON CONFLICT(id) DO NOTHING', (playlist_id, name, stamp, stamp))
                    if inserted.rowcount:
                        break
                else:
                    raise ValueError('暂时无法创建歌单，请重试。')
            elif not empty_update:
                updated = con.execute('UPDATE playlists SET name=COALESCE(?,name),updated_at=? WHERE id=?',
                                      (name, stamp, playlist_id))
                if not updated.rowcount:
                    raise KeyError(playlist_id)
            if clip_ids is not None:
                ids = list(dict.fromkeys(clip_ids))
                con.execute('DELETE FROM playlist_items WHERE playlist_id=?', (playlist_id,))
                # A draft can outlive a restore. Both the editor and backups require a title record.
                inserted = con.execute('INSERT INTO playlist_items(playlist_id,clip_id,position) '
                                       'SELECT ?,i.value,i.key FROM json_each(?) i '
                                       'JOIN annotations a ON a.clip_id=i.value', (playlist_id, encode(ids)))
                if inserted.rowcount != len(ids):
                    raise ValueError('歌单包含不存在或资料不完整的片段，请更新来源后重试。')
            if summary:
                row = con.execute('SELECT * FROM playlists WHERE id=?', (playlist_id,)).fetchone()
                if row is None:
                    raise KeyError(playlist_id)
                if ids is None:
                    ids = self._playlist_clip_ids(con, playlist_id)
                return {'id': playlist_id, 'revision': playlist_revision(row, ids)}
            return self._read_playlist(con, playlist_id)

    def delete_playlist(self, playlist_id, *, expected_revision=None):
        with self.connect() as con:
            con.execute('BEGIN IMMEDIATE')
            self._check_playlist_revision(con, playlist_id, expected_revision)
            if not con.execute('DELETE FROM playlists WHERE id=?', (playlist_id,)).rowcount:
                raise KeyError(playlist_id)

    def reset_song_title(self, clip_id):
        with self.connect() as con:
            con.execute("BEGIN IMMEDIATE")
            clip = self._read_clip(con, clip_id)
            if clip is None:
                raise KeyError(clip_id)
            if "display_song_title" not in clip["manual_fields"]:
                return clip
            # A removed CID may share its BV with a replacement single-part video.
            # Its own last-known caption is the only part-specific evidence still stored.
            multipart = not clip["active"] or clip["part_count"] > 1
            part_title = clip["raw_part_title"] or ""
            titles = {entry["song_title"] for entry in clip["songlist_credits"]}
            match_curated = curated_song_matcher(titles, multipart)
            title, _ = song_title_and_quote(clip["raw_title"], part_title, multipart, match_curated(part_title))
            if not title.strip():
                raise ValueError("本机没有可用的原始歌名，已保留手动歌名。")
            fields = [field for field in clip["manual_fields"] if field != "display_song_title"]
            con.execute("UPDATE annotations SET display_song_title=?,manual_fields=? WHERE clip_id=?",
                        (title, encode(fields), clip_id))
            clip.update(display_song_title=title, manual_fields=fields)
            return clip

    def annotate_clip(self, clip_id, patch):
        with self.connect() as con:
            self._write_annotations(con, [clip_id], patch)
            return self._read_clip(con, clip_id)

    def annotate(self, ids, patch, *, expected_statuses=None):
        with self.connect() as con:
            return self._write_annotations(con, ids, patch, expected_statuses=expected_statuses)

    @staticmethod
    def _write_annotations(con, ids, patch, *, expected_statuses=None):
        if "display_song_title" in patch and not patch["display_song_title"].strip():
            raise ValueError("歌名不能只包含空白字符。")
        conflicts = []
        values = {k: v for k, v in patch.items() if k in {"display_song_title", "inclusion_status", "song_group"}}
        if values:
            manual_keys = tuple(values)
            if "inclusion_status" in values:
                values["classification_reason"] = "用户手动确认"
            assignments = ",".join(key + "=?" for key in values)
            update = f"UPDATE annotations SET {assignments},manual_fields=? WHERE clip_id=?"
            merged_fields = {}
            updates = []
        # Reset and edit must read the same manual fields they are about to update.
        con.execute("BEGIN IMMEDIATE")
        # Read the batch before any writes. Report conflicts in the caller's original order.
        ids = tuple(ids)
        rows = con.execute("SELECT p.id,a.manual_fields,a.inclusion_status,p.active" + REQUESTED_PARTS_FROM +
                           " JOIN annotations a ON a.clip_id=p.id", (encode(ids),))
        rows.row_factory = None
        existing = {key: (raw, status, active) for key, raw, status, active in rows}
        for clip_id in ids:
            raw, status, active = existing.get(clip_id, (None, None, None))
            if expected_statuses is not None and (active != 1 or status != expected_statuses[clip_id]):
                conflicts.append(clip_id)
                continue
            if raw is None:
                raise KeyError(clip_id)
            if values:
                # All clips in this edit get the same patch, often on the same set of overrides.
                if raw not in merged_fields:
                    fields = {field for field in decode_metadata(raw) if isinstance(field, str)}
                    fields.update(manual_keys)
                    merged_fields[raw] = encode(sorted(fields))
                updates.append((*values.values(), merged_fields[raw], clip_id))
            if "notes" in patch:
                con.execute("INSERT INTO user_state(clip_id,notes) VALUES(?,?) ON CONFLICT(clip_id) DO UPDATE SET notes=excluded.notes", (clip_id,patch["notes"]))
        if values:
            con.executemany(update, updates)
        return conflicts

    def bookmark(self, clip_id, value):
        with self.connect() as con:
            updated = con.execute("INSERT INTO user_state(clip_id,bookmarked) "
                                  "SELECT clip_id,? FROM annotations WHERE clip_id=? "
                                  "ON CONFLICT(clip_id) DO UPDATE SET bookmarked=excluded.bookmarked",
                                  (int(value), clip_id))
            if updated.rowcount == 0:
                raise KeyError(clip_id)

    def overview(self, compact=False):
        with self.connect() as con:
            con.execute("BEGIN")
            jobs = self._read_jobs(con, OVERVIEW_JOB_LIMIT, compact=compact)
            # Probe only starred clips, skipping user_state rows that just contain notes.
            counts = dict(con.execute(f"""
                SELECT COUNT(*) AS entries, COUNT(DISTINCT p.video_bvid) AS submissions,
                       COUNT(*) FILTER (WHERE a.inclusion_status='included') AS included,
                       COUNT(*) FILTER (WHERE a.inclusion_status='needs_review') AS needs_review,
                       COUNT(*) FILTER (WHERE a.inclusion_status='excluded') AS excluded,
                       COUNT(DISTINCT a.song_group) FILTER (WHERE a.song_group!='') AS song_groups,
                       COUNT(u.clip_id) AS bookmarked
                FROM parts p JOIN annotations a ON p.id=a.clip_id
                LEFT JOIN user_state u INDEXED BY bookmarked_clips ON p.id=u.clip_id AND {BOOKMARK_FILTER}
                WHERE p.active=1
            """).fetchone())
            # Query plan hints only. Even if stale, the page query checks every filter and count.
            self._average_parts_per_upload = counts["entries"] / max(1, counts["submissions"])
            self._bookmarks_per_upload = counts["bookmarked"] / max(1, counts["submissions"])
            self._majority_status = next((status for status in ("included", "needs_review", "excluded")
                                          if counts[status] * 2 > counts["entries"]), None)
            # Extend indexed paging to the first quarter of the majority status (or All).
            # If all uploads share one timestamp, even the first page must sort every match.
            offset = counts.get(self._majority_status, counts["entries"]) // 4
            if offset > 100 and con.execute(
                "SELECT (SELECT MIN(published_at) FROM videos) < (SELECT MAX(published_at) FROM videos)"
            ).fetchone()[0]:
                self._date_page_max_offset = offset
            else:
                self._date_page_max_offset = 100
            # Only compare fetch times for accounts with more than one observed name.
            uploaders = list(dict_rows(con.execute("""
                SELECT v.uploader_uid AS uid,
                       CASE WHEN MIN(v.uploader_name)=MAX(v.uploader_name) THEN MIN(v.uploader_name)
                            ELSE (SELECT n.uploader_name FROM videos n WHERE n.uploader_uid=v.uploader_uid
                                  ORDER BY utc_timestamp(n.fetched_at) DESC, n.bvid LIMIT 1)
                       END AS name, COUNT(*) AS submissions
                FROM videos v GROUP BY v.uploader_uid ORDER BY name, uid
            """)))
            self._cache_uploader_names = 0 < len(uploaders) * 2 <= counts["entries"]
            sources = self._read_sources(con, include_status=True, recent_jobs=jobs)
            self._small_sources = {source["id"] for source in sources
                                   if source["submissions"] * 2 < counts["submissions"]}
        return {**counts, "uploaders": uploaders, "sources": sources, "jobs": jobs}

    def job(self, job_id):
        row = self.one("SELECT * FROM sync_jobs WHERE id=?", (job_id,))
        return self.decode_job(row) if row else None

    @staticmethod
    def decode_job(row):
        for key in ("source_ids", "checkpoints", "errors"):
            row[key] = json.loads(row[key])
        return row

    def jobs(self, limit=20):
        with self.connect() as con:
            return self._read_jobs(con, limit)

    def _read_jobs(self, con, limit, *, compact=False):
        columns = "*"
        if compact:
            # Overview polls need progress but can skip decoding thousands of resume IDs per job.
            columns = """id,source_ids,mode,state,
                (SELECT json_group_object(key,json_remove(value,'$.seen','$.page_hashes'))
                 FROM json_each(sync_jobs.checkpoints)) AS checkpoints,
                processed,errors,started_at,finished_at,heartbeat,cancel_requested"""
        rows = con.execute(f"""SELECT {columns} FROM sync_jobs
            ORDER BY (state IN ('queued','running')) DESC,heartbeat DESC,rowid DESC LIMIT ?""", (limit,))
        return [self.decode_job(row) for row in dict_rows(rows)]

    def save_job(self, job):
        self.execute("UPDATE sync_jobs SET state=?,checkpoints=?,processed=?,errors=?,finished_at=?,heartbeat=? WHERE id=?", (job["state"],encode(job["checkpoints"]),job["processed"],encode(job["errors"]),job.get("finished_at"),datetime.now(timezone.utc).isoformat(timespec="microseconds"),job["id"]))
