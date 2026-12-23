"""Publishable metadata snapshots; never copy a user's database or credentials."""
import csv
import json
import os
import shutil
import sqlite3
import tempfile
from collections import Counter
from datetime import datetime
from operator import itemgetter
from pathlib import Path

from .adapter import cached_video_matches_parts, valid_numeric_id, valid_part_number
from .db import Database, dict_rows, duration_seconds, now, repaired_video_tags, utc_timestamp
from .metadata import decode_metadata, encode, valid_bvid
from .songlist import URL as SONGLIST_URL


# Explicit columns keep new private database fields out of future releases.
PUBLIC_COLUMNS = {
    "sources": ("id", "source_type", "display_name", "resolved_name", "uid", "verified_uid",
                "collection_id", "canonical_url", "query", "required_tags", "enabled",
                "singing_collection", "verification_status", "verification_method",
                "last_complete_scan_at", "last_refresh_at", "last_discovery_at", "created_at"),
    "videos": ("bvid", "aid", "uploader_uid", "uploader_name", "raw_title", "description", "tags",
               "thumbnail_url", "published_at", "duration_seconds", "verification_status",
               "availability_status", "statistics", "stats_fetched_at", "stats_scope", "fetched_at",
               "provenance", "raw_metadata"),
    "parts": ("id", "video_bvid", "cid", "part_number", "raw_part_title", "duration_seconds", "active"),
    "memberships": ("source_id", "video_bvid", "first_seen_at", "last_seen_at"),
    "annotations": ("clip_id", "display_song_title", "song_group", "inclusion_status",
                    "classification_reason", "classification_version", "manual_fields"),
    "curated_songs": ("source_id", "id", "song_title", "original_artist", "language", "style",
                      "bvid", "fetched_at"),
}


def _public_staff(staff):
    credits = []
    if not isinstance(staff, list):
        return credits
    for member in staff:
        if not isinstance(member, dict) or not valid_numeric_id(member.get("mid")):
            continue
        name = member.get("name")
        credits.append({"mid": member["mid"], "name": name if isinstance(name, str) else ""})
    return credits


def _public_pubdate(published_at):
    utc = utc_timestamp(published_at)
    if utc is None:
        return None
    # Use whole UTC seconds before conversion so fractions cannot round into the next day.
    return int(datetime.fromisoformat(utc[:19] + "+00:00").timestamp())


def _public_pages(metadata, active_parts):
    if not cached_video_matches_parts(metadata, metadata["bvid"], active_parts):
        return []
    return [{"cid": page["cid"], "page": page["page"], "part": page.get("part"),
             "duration": duration_seconds(page.get("duration"))} for page in metadata["pages"]]


def public_snapshot(database_path):
    """Read one consistent, read-only snapshot; omit user state and job logs."""
    uri = Path(database_path).resolve().as_uri() + "?mode=ro"
    con = sqlite3.connect(uri, uri=True, timeout=15)
    try:
        con.execute("BEGIN")
        tables = {}
        for table, columns in PUBLIC_COLUMNS.items():
            rows = con.execute(f"SELECT {','.join(columns)} FROM {table} ORDER BY {columns[0]}, {columns[1]}")
            tables[table] = list(dict_rows(rows))
        repaired_tags = repaired_video_tags(con)
    finally:
        con.close()

    active_parts = {}
    for part in tables["parts"]:
        part["active"] = int(part["active"] == 1)
        if part["active"]:
            active_parts.setdefault(part["video_bvid"], {})[part["cid"]] = part["part_number"]
    for video in tables["videos"]:
        video["tags"] = repaired_tags.get(video["bvid"], video["tags"])
        original = decode_metadata(video["raw_metadata"])
        # Older caches can omit the ID. Never copy another video's parts or credits.
        if original.get("bvid", video["bvid"]) != video["bvid"]:
            original = {}
        statistics = decode_metadata(video["statistics"])
        uid = video["uploader_uid"]
        # Reconstruct the small public response needed by cache reuse. Do not
        # publish arbitrary fields returned to an authenticated Bilibili client.
        metadata = {
            "bvid": video["bvid"], "aid": video["aid"], "title": video["raw_title"],
            "desc": video["description"], "pic": video["thumbnail_url"],
            "pubdate": _public_pubdate(video["published_at"]),
            "duration": video["duration_seconds"],
            "owner": {"mid": int(uid) if valid_numeric_id(uid) else None, "name": video["uploader_name"]},
            "pages": original.get("pages"),
            "staff": _public_staff(original.get("staff")),
            "stat": {key: statistics.get(key)
                     for key in ("view", "like", "coin", "favorite", "share", "reply", "danmaku")},
        }
        # Check the reported part count for truncation without publishing it.
        candidate = {**metadata, "videos": original.get("videos")}
        metadata["pages"] = _public_pages(candidate, active_parts.get(video["bvid"]))
        video["raw_metadata"] = encode(metadata)
        video["provenance"] = encode({
            "details": "https://api.bilibili.com/x/web-interface/view",
            "tags": "https://api.bilibili.com/x/tag/archive/tags",
            "retrieved_at": video["fetched_at"],
        })
    for annotation in tables["annotations"]:
        annotation["song_group"] = ""
        annotation["manual_fields"] = "[]"

    active_ids = {part["id"] for part in tables["parts"] if part["active"]}
    videos = {video["bvid"] for video in tables["videos"]}
    references = {bvid for bvid in videos if valid_bvid(bvid)}
    for song in tables["curated_songs"]:
        bvid = song["bvid"]
        if valid_bvid(bvid):
            references.add(bvid)
        else:
            song["bvid"] = None
    return {
        "format": "farida-public-catalog", "format_version": 1, "exported_at": now(),
        "attribution": {"songlist_author": "CLANNADOR", "songlist_url": SONGLIST_URL},
        "counts": {
            "videos": len(videos), "active_clips": len(active_ids),
            "included_clips": sum(a["clip_id"] in active_ids and a["inclusion_status"] == "included"
                                  for a in tables["annotations"]),
            "curated_songs": len(tables["curated_songs"]), "unique_bilibili_videos": len(references),
            "linked_videos_without_metadata": len(references - videos),
        },
        "tables": tables,
    }


def write_public_catalog(database_path, output_dir):
    """Write the seed plus a spreadsheet-friendly list and unique video URLs."""
    snapshot = public_snapshot(database_path)
    output_dir = Path(output_dir)
    output_dir.mkdir(parents=True, exist_ok=True)
    # Finish encoding before opening an existing catalog for replacement.
    with tempfile.TemporaryFile(mode="w+", encoding="utf-8") as staged:
        json.dump(snapshot, staged, ensure_ascii=False, indent=2)
        staged.write("\n")
        staged.seek(0)
        with (output_dir / "catalog.json").open("wb") as output:
            shutil.copyfileobj(staged.buffer, output)
    tables = snapshot["tables"]
    videos = {row["bvid"]: row for row in tables["videos"]}
    linked = {bvid for bvid in videos if valid_bvid(bvid)}
    active_numbers = Counter((p["video_bvid"], p["part_number"]) for p in tables["parts"] if p["active"] == 1)
    annotations = {row["clip_id"]: row for row in tables["annotations"]}
    credited = set()
    missing_titles = {}
    for song in tables["curated_songs"]:
        bvid = song["bvid"]
        if bvid:
            credited.add(bvid)
            if bvid not in videos:
                missing_titles.setdefault(bvid, set()).add(song["song_title"])
    fields = ["song_title", "original_title", "uploader", "uploaded_at", "bvid", "cid", "part",
              "url", "status", "active", "availability", "songlist_attribution", "songlist_url"]
    with (output_dir / "bilibili-clips.csv").open("w", encoding="utf-8-sig", newline="") as stream:
        writer = csv.DictWriter(stream, fieldnames=fields)
        writer.writeheader()

        def write(row):
            # A video title is untrusted text when opened in a spreadsheet.
            writer.writerow({key: "'" + value if isinstance(value, str) and value.lstrip().startswith(("=", "+", "-", "@")) else value
                             for key, value in row.items()})

        for part in tables["parts"]:
            video = videos[part["video_bvid"]]
            annotation = annotations.get(part["id"], {})
            bvid = video["bvid"]
            playable = (bvid in linked and part["active"] == 1 and video["verification_status"] == "verified"
                        and video["availability_status"] == "available" and valid_part_number(part["part_number"])
                        and active_numbers[bvid, part["part_number"]] == 1)
            write({
                "song_title": annotation.get("display_song_title") or f"{video['raw_title']} · P{part['part_number']}",
                "original_title": video["raw_title"],
                "uploader": video["uploader_name"], "uploaded_at": video["published_at"],
                "bvid": bvid, "cid": part["cid"], "part": part["part_number"],
                "url": f"https://www.bilibili.com/video/{bvid}/?p={part['part_number']}" if playable else "",
                "status": annotation.get("inclusion_status"), "active": part["active"],
                "availability": video["availability_status"],
                "songlist_attribution": "CLANNADOR" if bvid in credited else "",
                "songlist_url": SONGLIST_URL if bvid in credited else "",
            })
        for bvid in sorted(missing_titles):
            write({"song_title": " / ".join(sorted(missing_titles[bvid])), "bvid": bvid,
                   "url": f"https://www.bilibili.com/video/{bvid}/", "status": "not_loaded",
                   "availability": "unknown", "songlist_attribution": "CLANNADOR", "songlist_url": SONGLIST_URL})
    (output_dir / "bilibili-links.txt").write_text(
        "".join(f"https://www.bilibili.com/video/{bvid}/\n" for bvid in sorted(linked | credited)), encoding="utf-8")
    return snapshot["counts"]


def seed_new_catalog(database_path, snapshot_path):
    """Install bundled metadata once, atomically. Never replace an existing catalog."""
    destination, snapshot_path = Path(database_path), Path(snapshot_path)
    if destination.exists() or not snapshot_path.is_file():
        return False
    snapshot = json.loads(snapshot_path.read_text(encoding="utf-8"))
    if snapshot.get("format") != "farida-public-catalog" or snapshot.get("format_version") != 1:
        raise ValueError("Unsupported bundled catalog format")
    if set(snapshot["tables"]) != set(PUBLIC_COLUMNS):
        raise ValueError("Unexpected bundled catalog tables")
    destination.parent.mkdir(parents=True, exist_ok=True)
    handle, temporary = tempfile.mkstemp(prefix="seed-", suffix=".sqlite3", dir=destination.parent)
    os.close(handle)
    temporary = Path(temporary)
    try:
        db = Database(temporary)
        db.initialize()
        with db.connect() as con:
            con.execute("DELETE FROM sources")
            for table, columns in PUBLIC_COLUMNS.items():
                rows = snapshot["tables"][table]
                expected_fields = set(columns)
                if any(not isinstance(row, dict) or row.keys() != expected_fields for row in rows):
                    raise ValueError(f"Unexpected bundled {table} fields")
                con.executemany(f"INSERT INTO {table}({','.join(columns)}) VALUES({','.join('?' for _ in columns)})",
                                map(itemgetter(*columns), rows))
            if con.execute("PRAGMA foreign_key_check").fetchone():
                raise ValueError("Bundled catalog has broken references")
        with db.connect() as con:
            con.execute("PRAGMA wal_checkpoint(TRUNCATE)")
            con.execute("PRAGMA journal_mode=DELETE")
            if con.execute("PRAGMA integrity_check").fetchone()[0] != "ok":
                raise ValueError("Bundled catalog is damaged")
        os.replace(temporary, destination)
    finally:
        for suffix in ("", "-wal", "-shm"):
            Path(str(temporary) + suffix).unlink(missing_ok=True)
    return True
