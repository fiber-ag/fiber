#!/usr/bin/env bash
# Pull the latest fiber from the tracked branch and, when speech/ changed, reinstall and restart fiber-speech.
# Runs every 5 min from fiber-speech-update.timer; also safe by hand:  bash ~/fiber-speech/deploy/update.sh
# FORCE=1 reinstalls and restarts even when nothing new was pulled.
set -euo pipefail

SPEECH_DIR=$(cd "$(dirname "$(readlink -f "$0")")/.." && pwd)
REPO=$(git -C "$SPEECH_DIR" rev-parse --show-toplevel)
VENV=${FIBER_SPEECH_VENV:-$HOME/.venvs/fiber-speech}
UNIT_DIR=$HOME/.config/systemd/user

# One run at a time: a slow pip install must not overlap the next timer tick.
exec 9>"${XDG_RUNTIME_DIR:-/tmp}/fiber-speech-update.lock"
flock -n 9 || { echo "another update is running"; exit 0; }

git -C "$REPO" fetch --quiet
old=$(git -C "$REPO" rev-parse HEAD)
new=$(git -C "$REPO" rev-parse '@{u}')
if [ "$old" = "$new" ] && [ "${FORCE:-0}" != 1 ]; then
  exit 0
fi

if [ "$old" != "$new" ]; then
  # --ff-only: never merge or overwrite local edits on the PC; fail loudly instead.
  git -C "$REPO" merge --ff-only --quiet '@{u}' || { echo "cannot fast-forward $REPO (local changes?)"; exit 1; }
  echo "pulled ${old:0:7} -> ${new:0:7}"
  changed=$(git -C "$REPO" diff --name-only "$old" "$new" -- speech/)
  if [ -z "$changed" ] && [ "${FORCE:-0}" != 1 ]; then
    echo "no changes under speech/, service left running"
    exit 0
  fi
else
  changed=""
fi

if [ "${FORCE:-0}" = 1 ] || grep -q '^speech/requirements.txt$' <<<"$changed"; then
  echo "installing requirements"
  mkdir -p "$HOME/.cache/pip-tmp"   # WSL /tmp is too small for the torch wheel
  TMPDIR=$HOME/.cache/pip-tmp "$VENV/bin/pip" install -q -r "$SPEECH_DIR/requirements.txt"
  rm -rf "$HOME/.cache/pip-tmp"
fi
"$VENV/bin/pip" install -q --no-deps --force-reinstall "$SPEECH_DIR"

for unit in fiber-speech.service fiber-speech-update.service fiber-speech-update.timer; do
  cmp -s "$SPEECH_DIR/deploy/$unit" "$UNIT_DIR/$unit" || cp "$SPEECH_DIR/deploy/$unit" "$UNIT_DIR/"
done
systemctl --user daemon-reload

# Live sessions resume after a restart on the same clock and seq.
started=$(date "+%Y-%m-%d %H:%M:%S")
systemctl --user restart fiber-speech
for _ in $(seq 90); do
  if journalctl --user -u fiber-speech --since "$started" --no-pager | grep -q 'fiber-speech pushing to'; then
    echo "fiber-speech up at $(git -C "$REPO" rev-parse --short HEAD)"
    exit 0
  fi
  sleep 2
done
journalctl --user -u fiber-speech -n 40 --no-pager
echo "fiber-speech did not come up after the update"
exit 1
