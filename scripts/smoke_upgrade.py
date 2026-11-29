"""Exercise a Windows upgrade from the published v0.0.6 ZIP or a Mac first run."""
import argparse
from contextlib import contextmanager
import hashlib
import json
import os
from pathlib import Path, PurePosixPath
import platform
import signal
import socket
import stat
import subprocess
import sys
import tempfile
import time
import urllib.request
import zipfile

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "backend"))
from farida import __version__

OLD_VERSION = "0.0.6"
OLD_ZIP_SHA256 = "cf7fa1b7c9672f1ec6de4e88191aabf1e4e10997afff04b2ff3b2378738e5bf6"


def unpack(archive, destination, version):
    folder = f"FaridaSongBrowser-{version}"
    with zipfile.ZipFile(archive) as package:
        for item in package.infolist():
            path = PurePosixPath(item.filename)
            if (not path.parts or path.parts[0] != folder or ".." in path.parts
                    or "\\" in item.filename or ":" in item.filename
                    or stat.S_IFMT(item.external_attr >> 16) not in (0, stat.S_IFDIR, stat.S_IFREG)):
                raise ValueError(f"Unexpected ZIP entry: {item.filename}")
        if sys.platform == "darwin":
            # The macOS extractor preserves the executable bit stored in the ZIP.
            subprocess.run(["/usr/bin/ditto", "-x", "-k", str(archive), str(destination)], check=True)
        else:
            package.extractall(destination)
    name = "Start Farida.cmd" if os.name == "nt" else "Start Farida.command"
    launcher = destination / folder / name
    assert launcher.is_file() and os.access(launcher, os.X_OK), f"Cannot launch {launcher}"
    return launcher


@contextmanager
def launch(path, version, data_dir, env, log):
    with socket.socket() as probe:
        probe.bind(("127.0.0.1", 0))
        port = probe.getsockname()[1]
    command = ([os.environ["COMSPEC"], "/d", "/c", "call", path.name]
               if path.suffix.lower() == ".cmd" else [str(path)])
    command += ["--no-browser", "--no-startup-scan", "--port", str(port)]
    # Both versions must find the same OS-specific default data directory.
    process = subprocess.Popen(command, cwd=path.parent, env=env, stdout=log, stderr=log,
                               stdin=subprocess.DEVNULL, start_new_session=os.name != "nt")
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    base = f"http://127.0.0.1:{port}"
    token = None

    def api(endpoint, method="GET", body=None):
        headers = {"Content-Type": "application/json", "X-Farida-Token": token} if body is not None else {}
        payload = json.dumps(body).encode() if body is not None else None
        request = urllib.request.Request(f"{base}/api/{endpoint}", method=method, headers=headers, data=payload)
        with opener.open(request, timeout=5) as response:
            return json.load(response)

    try:
        # A clean extraction installs dependencies on its first launch.
        deadline = time.monotonic() + 300
        while True:
            if process.poll() is not None:
                raise RuntimeError(f"{path.name} exited during startup ({process.returncode})")
            try:
                health = api("health")
                break
            except OSError:
                if time.monotonic() >= deadline:
                    raise RuntimeError(f"{path.name} did not start on port {port}")
                time.sleep(0.25)
        assert health["application"] == "farida-song-browser" and health["version"] == version, health
        assert int((data_dir / "ui-port.txt").read_text()) == port
        session = api("session")
        # v0.0.6 reports the version on /health.
        assert session.get("version", health["version"]) == version and session["can_shutdown"]
        token = session["token"]
        assert api("auth")["state"] == "signed_out"
        with opener.open(base, timeout=5) as response:
            assert "法里达" in response.read().decode("utf-8")
        with opener.open(base + "/assets/frida.webp", timeout=5) as response:
            assert response.read(4) == b"RIFF"
        yield api
        assert api("shutdown", "POST", {})["status"] == "stopping"
        assert process.wait(timeout=30) == 0
    except Exception:
        log.seek(0)
        print(log.read().decode("utf-8", errors="replace")[-4000:], file=sys.stderr)
        raise
    finally:
        if process.poll() is None:
            if os.name == "nt":
                subprocess.run(["taskkill", "/PID", str(process.pid), "/T", "/F"],
                               stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, check=False)
            else:
                os.killpg(process.pid, signal.SIGKILL)
            process.wait(timeout=15)


def seed(api, note):
    overview = api("overview")
    assert overview["bookmarked"] == 0 and not api("playlists")["items"]
    clips = api("clips?page_size=3")["items"]
    order = [clips[i]["id"] for i in (2, 0, 1)]
    clip_url = f"clips/{order[0]}"
    api(clip_url + "/bookmark", "PATCH", {"bookmarked": True})
    api(clip_url + "/annotation", "PATCH", {
        "display_song_title": "升级测试 · 歌名", "song_group": "升级测试 · 分组",
        "inclusion_status": "needs_review", "notes": note,
    })
    playlist = api("playlists", "POST", {"name": "升级测试 · 歌单", "clip_ids": order})
    source_id = api("sources")[0]["id"]
    api(f"sources/{source_id}", "PATCH", {"display_name": "升级测试 · 来源", "enabled": False})
    return playlist["id"], order, source_id, overview["entries"]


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
    parser.add_argument("archive", type=Path, help="release ZIP to extract and launch")
    parser.add_argument("--old-zip", type=Path, help="published v0.0.6 ZIP (required on Windows)")
    parser.add_argument("--report", type=Path, help="write the passing JSON report here")
    args = parser.parse_args()
    if not __debug__ or sys.platform not in ("darwin", "win32"):
        parser.error("Run on macOS or Windows without -O")
    if bool(args.old_zip) != (os.name == "nt"):
        parser.error("Pass --old-zip with the published v0.0.6 ZIP only on Windows")
    archive = args.archive.resolve(strict=True)
    report = {"platform": platform.system(), "architecture": platform.machine(),
              "candidate_version": __version__, "zip_sha256": hashlib.sha256(archive.read_bytes()).hexdigest()}
    old = args.old_zip.resolve(strict=True) if args.old_zip else None
    if old:
        digest = hashlib.sha256(old.read_bytes()).hexdigest()
        if digest != OLD_ZIP_SHA256:
            parser.error("The old ZIP does not match the published v0.0.6 download")
        report.update(old_version=OLD_VERSION, old_zip_sha256=digest)

    with tempfile.TemporaryDirectory(prefix="Farida 升级 ") as workspace:
        root = Path(workspace)
        destination = root / "歌曲 app"
        launcher = unpack(archive, destination, __version__)
        old_launcher = unpack(old, destination, OLD_VERSION) if old else None
        env = os.environ.copy()
        for key in ("PYTHONPATH", "PYTHONHOME", "FARIDA_COOKIE_FILE", "FARIDA_DATA_DIR"):
            env.pop(key, None)
        data_root = root / "测试用户"
        if os.name == "nt":
            env["LOCALAPPDATA"] = str(data_root)
            data_dir = data_root / "FaridaSongBrowser"
        else:
            env["XDG_DATA_HOME"] = str(data_root)
            data_dir = data_root / "farida-song-browser"
        old_note, new_note = "初次启动的备注", "再次启动后保留的备注"
        with (root / "launcher.log").open("w+b") as log:
            with launch(old_launcher or launcher, OLD_VERSION if old else __version__, data_dir, env, log) as api:
                expected = seed(api, old_note)
                verify(api, *expected, old_note)
            with launch(launcher, __version__, data_dir, env, log) as api:
                verify(api, *expected, old_note)
                api(f"clips/{expected[1][0]}/annotation", "PATCH", {"notes": new_note})
            with launch(launcher, __version__, data_dir, env, log) as api:
                verify(api, *expected, new_note)
        report.update(mode="windows-zip-upgrade" if old else "macos-zip",
                      launcher=launcher.name, catalog_entries=expected[3], checks=[
                          "native launcher in extracted Unicode path", "default data directory",
                          "catalog, UI and artwork", "bookmark, title, group, status and Unicode note",
                          "playlist name and order", "source name and disabled state",
                          "note edit survived restart", "three clean exits",
                      ])
    evidence = json.dumps(report, indent=2, ensure_ascii=False) + "\n"
    if args.report:
        args.report.write_text(evidence, encoding="utf-8")
    print(evidence, end="")


if __name__ == "__main__":
    main()
