#!/bin/sh
# VR ブラウザのインストール: chromium / python3-websockets / 日本語フォントを apt で入れる（入っていれば何もしない）
set -eu
need=""
command -v chromium >/dev/null 2>&1 || need="$need chromium"
python3 -c 'import websockets.asyncio.server' 2>/dev/null || need="$need python3-websockets"
dpkg -s fonts-noto-cjk >/dev/null 2>&1 || need="$need fonts-noto-cjk"
if [ -n "$need" ]; then
  SUDO=""; [ "$(id -u)" -eq 0 ] || SUDO="sudo"
  $SUDO apt-get update
  $SUDO apt-get install -y $need
else
  echo "すべてインストール済み"
fi
echo "起動: sh $(cd "$(dirname "$0")" && pwd)/vr-browser.sh → ブラウザで http://127.0.0.1:8090/"
