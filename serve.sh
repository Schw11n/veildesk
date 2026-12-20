#!/usr/bin/env bash
# VeilDesk frontend — static server for local demo / screenshots.
# No build step, no dependencies: plain HTML/CSS/JS.
set -euo pipefail
cd "$(dirname "$0")"
PORT="${PORT:-8080}"
echo "VeilDesk frontend → http://localhost:${PORT}"
exec python3 -m http.server "${PORT}"
