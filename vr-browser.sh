#!/bin/sh
# VR ブラウザの起動（Ctrl+C で停止。Chromium も一緒に止まる）
# オプションはそのまま server.py に渡す（例: --port 8090 --host 0.0.0.0）
exec python3 "$(cd "$(dirname "$0")" && pwd)/server.py" "$@"
