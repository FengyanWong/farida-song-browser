"""Test the upgrade from the public v0.0.5 EXE, or preflight two source run.py files."""
import argparse
from contextlib import contextmanager
import hashlib
import json
import os
from pathlib import Path
import socket
import subprocess
import sys
import tempfile
import time
import urllib.request

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "backend"))
from farida import __version__

OLD_VERSION = "0.0.5"
OLD_EXE_SHA256 = "a20af25446e9883d87c47bd016bc87b954ca1cdcc2d65c5d8bcaa0e03f997d8a"


@contextmanager
def launch(path, version, data_dir):
    # Run one process at a time, each on its own loopback port, with the same catalog.
    with socket.socket() as probe:
        probe.bind(("127.0.0.1", 0))
        port = probe.getsockname()[1]
    command = [sys.executable, "-X", "utf8", str(path)] if path.name == "run.py" else [str(path)]
    command += ["--no-browser", "--no-startup-scan", "--port", str(port), "--data-dir", str(data_dir)]
    env = os.environ.copy()
    for key in ("PYTHONPATH", "PYTHONHOME", "FARIDA_COOKIE_FILE", "FARIDA_DATA_DIR"):
        env.pop(key, None)
    process = subprocess.Popen(command, cwd=path.parent, env=env)
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    token = None

    def api(endpoint, method="GET", body=None):
        headers = {"Content-Type": "application/json", "X-Farida-Token": token} if body is not None else {}
        payload = json.dumps(body).encode() if body is not None else None
        request = urllib.request.Request(f"http://127.0.0.1:{port}/api/{endpoint}",
                                         method=method, headers=headers, data=payload)
        with opener.open(request, timeout=5) as response:
            return json.load(response)

    try:
        deadline = time.monotonic() + 60
        while True:
            if process.poll() is not None:
                raise RuntimeError(f"{path.name} exited during startup ({process.returncode})")
            try:
                health = api("health")
                break
            except OSError:
                if time.monotonic() >= deadline:
                    raise RuntimeError(f"{path.name} did not start on port {port}")
                time.sleep(0.2)
        assert health["application"] == "farida-song-browser" and health["version"] == version, health
        assert int((data_dir / "ui-port.txt").read_text()) == port
        session = api("session")
        # v0.0.5 supplies its version only on /health.
        assert session.get("version", health["version"]) == version and session["can_shutdown"]
        token = session["token"]
        assert api("auth")["state"] == "signed_out"
        yield api
        assert api("shutdown", "POST", {})["status"] == "stopping"
        assert process.wait(timeout=30) == 0, f"{path.name} exited abnormally"
    finally:
        if process.poll() is None:
            if os.name == "nt":
                # The one-file launcher has a child process serving HTTP.
                subprocess.run(["taskkill", "/PID", str(process.pid), "/T", "/F"],
                               stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, check=False)
            else:
                process.kill()
            process.wait(timeout=15)


def verify(api, playlist_id, order, source_id, entries, note):
    overview = api("overview")
    assert overview["entries"] == entries and overview["bookmarked"] == 1
    clip = api(f"clips/{order[0]}")
    assert clip["bookmarked"] and clip["notes"] == note
    assert clip["display_song_title"] == "升级测试 · 歌名" and clip["song_group"] == "升级测试 · 分组"
    assert clip["inclusion_status"] == "needs_review"
    playlist = api(f"playlists/{playlist_id}")
    assert playlist["name"] == "升级测试 · 歌单"
    assert [item["id"] for item in playlist["items"]] == order
    source = next(source for source in api("sources") if source["id"] == source_id)
    assert not source["enabled"] and source["display_name"] == "升级测试 · 来源"


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("old", type=Path, help="official v0.0.5 Windows EXE, or its source run.py")
    parser.add_argument("candidate", type=Path, help="candidate Windows EXE, or its source run.py")
    args = parser.parse_args()
    old, candidate = args.old.resolve(strict=True), args.candidate.resolve(strict=True)
    if not __debug__ or __version__ == OLD_VERSION:
        parser.error("Run without -O from the candidate release checkout")
    source_mode = old.name == candidate.name == "run.py"
    hashes = {}
    if not source_mode:
        if os.name != "nt" or old.suffix.lower() != ".exe" or candidate.suffix.lower() != ".exe":
            parser.error("Supply two Windows EXEs on Windows, or two source run.py files")
        hashes = {"old_sha256": hashlib.sha256(old.read_bytes()).hexdigest(),
                  "candidate_sha256": hashlib.sha256(candidate.read_bytes()).hexdigest()}
        if hashes["old_sha256"] != OLD_EXE_SHA256:
            parser.error("The old EXE does not match the published v0.0.5 Windows download")

    old_note, new_note = "来自旧版的备注", "新版重启后保留的备注"
    with tempfile.TemporaryDirectory(prefix="farida-upgrade-") as workspace:
        data_dir = Path(workspace) / "升级测试"
        with launch(old, OLD_VERSION, data_dir) as api:
            overview = api("overview")
            entries = overview["entries"]
            assert overview["bookmarked"] == 0 and not api("playlists")["items"]
            clips = api("clips?page_size=3")["items"]
            order = [clips[i]["id"] for i in (2, 0, 1)]
            clip_url = f"clips/{order[0]}"
            api(clip_url + "/bookmark", "PATCH", {"bookmarked": True})
            api(clip_url + "/annotation", "PATCH", {
                "display_song_title": "升级测试 · 歌名", "song_group": "升级测试 · 分组",
                "inclusion_status": "needs_review", "notes": old_note,
            })
            playlist = api("playlists", "POST", {"name": "升级测试 · 歌单", "clip_ids": order})
            source_id = api("sources")[0]["id"]
            api(f"sources/{source_id}", "PATCH", {"display_name": "升级测试 · 来源", "enabled": False})
            expected = (playlist["id"], order, source_id, entries)
            verify(api, *expected, old_note)
        with launch(candidate, __version__, data_dir) as api:
            verify(api, *expected, old_note)
            api(clip_url + "/annotation", "PATCH", {"notes": new_note})
        with launch(candidate, __version__, data_dir) as api:
            verify(api, *expected, new_note)

    print(json.dumps({
        "mode": "source-preflight" if source_mode else "windows-exe-upgrade",
        "old_version": OLD_VERSION, "candidate_version": __version__, **hashes,
        "catalog_entries": entries,
        "checks": ["signed-out isolated catalog", "bookmark", "manual title, group, status and note",
                   "playlist name and order", "source name and disabled state",
                   "candidate note edit survived restart", "three clean exits"],
    }))


if __name__ == "__main__":
    main()
