"""Prepare the private runtime and launch Farida with its normal command-line options."""
from contextlib import closing
import hashlib
import os
from pathlib import Path
import sqlite3
import subprocess
import sys
import venv


ROOT = Path(__file__).resolve().parent
ENV = ROOT / ".venv"
LOCKFILE = ROOT / "requirements-lock.txt"


def runtime_python():
    python = ENV / ("Scripts/python.exe" if os.name == "nt" else "bin/python")
    signature = (sys.implementation.cache_tag, sys.base_prefix, hashlib.sha256(LOCKFILE.read_bytes()).hexdigest())
    ENV.mkdir(exist_ok=True)
    # Concurrent first launches must not install into the same environment simultaneously.
    with closing(sqlite3.connect(ENV / "farida-setup.sqlite3", timeout=600)) as setup:
        setup.execute("BEGIN IMMEDIATE")
        setup.execute("CREATE TABLE IF NOT EXISTS runtime (python_tag TEXT, base TEXT, requirements TEXT)")
        if not python.is_file() or setup.execute("SELECT * FROM runtime").fetchone() != signature:
            print("Preparing Farida's Python dependencies. Internet access is needed for setup.", flush=True)
            venv.EnvBuilder(with_pip=True).create(ENV)
            subprocess.run([str(python), "-m", "pip", "--disable-pip-version-check", "install",
                            "--no-input", "-r", str(LOCKFILE)], check=True)
            setup.execute("DELETE FROM runtime")
            setup.execute("INSERT INTO runtime VALUES (?, ?, ?)", signature)
        setup.commit()
    return python


def main():
    if sys.version_info < (3, 11):
        sys.exit("Farida needs Python 3.11 or newer. Python 3.12 is recommended.")
    try:
        python = runtime_python()
    except (OSError, sqlite3.Error, subprocess.CalledProcessError) as error:
        sys.exit(f"Farida setup failed: {error}")
    return subprocess.call([str(python), "-X", "utf8", str(ROOT / "run.py"), *sys.argv[1:]])


if __name__ == "__main__":
    sys.exit(main())
