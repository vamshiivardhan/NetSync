#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")/.."
repo_root=$(pwd -P)
venv="$repo_root/.venv"

if [[ ${1:-} != --serve ]]; then
  # Use Debian's Python so the worker can import Debian's libtorrent package.
  packages=()
  for package in python3-libtorrent python3-venv; do
    if [[ $(dpkg-query -W -f='${db:Status-Status}' "$package" 2>/dev/null) != installed ]]; then
      packages+=("$package")
    fi
  done
  for tool in ffmpeg rclone; do
    if ! command -v "$tool" >/dev/null; then
      packages+=("$tool")
    fi
  done
  if ! command -v ngrok >/dev/null; then
    curl -fsSL https://ngrok-agent.s3.amazonaws.com/ngrok.asc |
      sudo tee /usr/share/keyrings/netsync-ngrok.asc >/dev/null
    echo 'deb [signed-by=/usr/share/keyrings/netsync-ngrok.asc] https://ngrok-agent.s3.amazonaws.com bookworm main' |
      sudo tee /etc/apt/sources.list.d/ngrok.list >/dev/null
    packages+=(ngrok)
  fi
  if (( ${#packages[@]} )); then
    sudo apt-get update
    sudo apt-get install -y --no-install-recommends "${packages[@]}"
  fi

  /usr/bin/python3 -m venv --system-site-packages "$venv"
  "$venv/bin/python" -m pip install fastapi uvicorn requests python-multipart 'python-dotenv[cli]' yt-dlp

  # Parse .env as data. Existing Codespace secrets take priority.
  if [[ -f .env ]]; then
    exec "$venv/bin/dotenv" -f .env run --no-override -- bash "$repo_root/cloud/start_service.sh" --serve
  fi
fi

: "${NGROK_AUTHTOKEN:?Set NGROK_AUTHTOKEN in .env or Codespace secrets}"
: "${NGROK_DOMAIN:?Set NGROK_DOMAIN in .env or Codespace secrets}"

: "${NETSYNC_API_TOKEN:?Set a shared worker access token on the Mac and Codespace}"
export NETSYNC_AUTO_SLEEP=1
export NETSYNC_MODE=cloud

server_pid=
tunnel_pid=
cleanup() {
  for pid in "$tunnel_pid" "$server_pid"; do
    if [[ -n "$pid" ]]; then
      kill "$pid" 2>/dev/null || true
    fi
  done
  wait || true
}
trap cleanup EXIT
trap 'exit 143' TERM
trap 'exit 130' INT
trap 'exit 129' HUP

"$venv/bin/python" -m uvicorn cloud.server:app --host 0.0.0.0 --port 5000 &
server_pid=$!
# ngrok reads NGROK_AUTHTOKEN directly from its environment.
ngrok http --url="$NGROK_DOMAIN" 5000 &
tunnel_pid=$!

while kill -0 "$server_pid" 2>/dev/null; do
  if ! kill -0 "$tunnel_pid" 2>/dev/null; then
    echo "The ngrok tunnel stopped." >&2
    exit 1
  fi
  sleep 1
done
if wait "$server_pid"; then
  rc=0
else
  rc=$?
fi
# 143 = SIGTERM from the 5-minute idle auto-sleep timer.
if [[ $rc -eq 0 || $rc -eq 143 ]]; then
  exit 0
fi
exit "$rc"
