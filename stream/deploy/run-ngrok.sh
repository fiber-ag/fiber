#!/usr/bin/env bash
# Keeps the tunnel up. The university firewall blocks inbound connections, so the worker's
# small API is published through an OUTBOUND ngrok tunnel to a static domain, which is how the
# owner reaches it from outside. This tunnel has its own config file and inspection port
# (4045), so it can run beside yt-stream's (4042).
#
# NGROK_DOMAIN comes from the environment, or else from NGROK_DOMAIN= in $STACK/.env. Without
# one the script stops with a message instead of guessing.
#
# Uses the official standalone binary at ~/bin/ngrok, NOT the snap: AppArmor denies the snap's
# DNS lookups on this box, so snap tunnels drop and never reconnect.
#
# Install: curl -fsSL https://bin.equinox.io/c/bNyj1mQVY4c/ngrok-v3-stable-linux-amd64.tgz | tar xz -C ~/bin ngrok
#          ~/bin/ngrok config add-authtoken <token> --config ~/fiber-stream/ngrok.yml
#          (then add "web_addr: 127.0.0.1:4045" under agent: in that file)
#          The cron line is added by hand at cutover (deploy/README.md).
set -u
STACK="${STACK:-$HOME/fiber-stream}"
if [ -z "${NGROK_DOMAIN:-}" ] && [ -f "$STACK/.env" ]; then
  NGROK_DOMAIN="$(grep -m1 '^NGROK_DOMAIN=' "$STACK/.env" | cut -d= -f2- | tr -d '"' || true)"
fi
if [ -z "${NGROK_DOMAIN:-}" ]; then
  echo "NGROK_DOMAIN is empty: set it in $STACK/.env" >&2
  exit 1
fi
PORT="${PORT:-8095}"
CONFIG="${CONFIG:-$STACK/ngrok.yml}"
LOG="${LOG:-$STACK/ngrok.log}"

while true; do
  echo "[$(date -Is)] starting ngrok: $NGROK_DOMAIN -> 127.0.0.1:$PORT" >> "$LOG"
  "$HOME/bin/ngrok" http --config "$CONFIG" --domain="$NGROK_DOMAIN" "$PORT" --log=stdout >> "$LOG" 2>&1
  echo "[$(date -Is)] ngrok exited ($?); restarting in 5s" >> "$LOG"
  sleep 5
done
