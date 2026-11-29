#!/bin/sh
cd "$(dirname "$0")" || exit 1
for python in python3 /usr/local/bin/python3 /opt/homebrew/bin/python3 /Library/Frameworks/Python.framework/Versions/Current/bin/python3; do
    if "$python" -c 'import sys; sys.exit(sys.version_info < (3, 11))' 2>/dev/null; then
        exec "$python" -X utf8 start_farida.py "$@"
    fi
done
echo "Install Python 3.11 or newer (3.12 recommended) from https://www.python.org/downloads/macos/ and try again." >&2
exit 1
