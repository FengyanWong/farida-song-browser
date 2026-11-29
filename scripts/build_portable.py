"""Build a source ZIP for macOS and Windows with standard-library Python."""
import hashlib
import stat
import sys
import tempfile
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "backend"))
from farida import __version__


# List only the files distributed to users, including when building a modified checkout.
FILES = (
    "LICENSE",
    "THIRD_PARTY_NOTICES.md",
    "Start Here.txt",
    "使用说明.txt",
    "Start Farida.cmd",
    "Start Farida.command",
    "start_farida.py",
    "run.py",
    "requirements-lock.txt",
    "backend/farida/__init__.py",
    "backend/farida/adapter.py",
    "backend/farida/app.py",
    "backend/farida/auth.py",
    "backend/farida/backup.py",
    "backend/farida/catalog_snapshot.py",
    "backend/farida/classifier.py",
    "backend/farida/config.py",
    "backend/farida/db.py",
    "backend/farida/lifetime.py",
    "backend/farida/playback.py",
    "backend/farida/player_state.py",
    "backend/farida/resources.py",
    "backend/farida/session.py",
    "backend/farida/songlist.py",
    "backend/farida/sync.py",
    "data/catalog.json",
    "frontend/index.html",
    "frontend/style.css",
    "frontend/account.js",
    "frontend/app.js",
    "frontend/lifetime.js",
    "frontend/media-controls.js",
    "frontend/mini-player.js",
    "frontend/pet.js",
    "frontend/player.js",
    "frontend/playlist-drag.js",
    "frontend/ui.js",
    "frontend/assets/demo-cover.svg",
    "frontend/assets/favicon.svg",
    "frontend/assets/frida.json",
    "frontend/assets/frida.webp",
)


def main():
    release = ROOT / "release"
    release.mkdir(exist_ok=True)
    folder = f"FaridaSongBrowser-{__version__}"
    with tempfile.TemporaryDirectory(dir=release) as staging:
        archive = Path(staging) / f"{folder}.zip"
        with zipfile.ZipFile(archive, "w") as bundle:
            for name in sorted(FILES):
                source = ROOT / name
                if source.is_symlink() or not source.is_file():
                    raise ValueError(f"Expected a regular distribution file: {name}")
                content = source.read_bytes()
                if source.suffix != ".webp":
                    content = content.replace(b"\r\n", b"\n")
                    if source.suffix == ".cmd":
                        content = content.replace(b"\n", b"\r\n")
                # ZipInfo's fixed 1980-01-01 timestamp keeps checkout times out of the ZIP.
                entry = zipfile.ZipInfo(f"{folder}/{name}")
                entry.create_system = 3  # Unix permissions are needed by Finder.
                mode = 0o755 if name == "Start Farida.command" else 0o644
                entry.external_attr = (stat.S_IFREG | mode) << 16
                bundle.writestr(entry, content, compress_type=zipfile.ZIP_DEFLATED, compresslevel=9)

        digest = hashlib.sha256(archive.read_bytes()).hexdigest()
        manifest = Path(staging) / "SHA256SUMS.txt"
        manifest.write_bytes(f"{digest}  {archive.name}\n".encode("ascii"))
        archive.replace(release / archive.name)
        manifest.replace(release / manifest.name)
    print(f"{digest}  {archive.name}")


if __name__ == "__main__":
    main()
