#!/usr/bin/env bash
# Keeps the speech service up on the host. It is not a container because it needs the
# GPU and the diarize conda env. It binds to the docker bridge address, so the worker
# container reaches it as host.docker.internal and nothing off the box can; from a dev
# machine, tunnel it with: ../vps/monash.sh -N -L 8101:172.17.0.1:8101
# Port 8101, so it can sit beside yt-stream's speech (8100) until the cutover.
#
# Writes its pid to $STACK/speech.pid so auto-deploy.sh stops this one and no other.
# Install: see deploy/README.md (the cron lines are added by hand at cutover, never by a script).
set -u
CLONE="${CLONE:-$HOME/projects/fiber}"
STACK="${STACK:-$HOME/fiber-stream}"
LOG="${LOG:-$STACK/speech.log}"
PIDFILE="${SPEECH_PIDFILE:-$STACK/speech.pid}"
export SPEECH_HOST="${SPEECH_HOST:-172.17.0.1}"
export SPEECH_PORT="${SPEECH_PORT:-8101}"
export SPEECH_DATA="${SPEECH_DATA:-$STACK/data}"
# large-v2, not large-v3: on 52 one-minute samples of three Bloomberg videos v3 wrote 22-50% of words in capitals,
# shortened and invented sentences, and matched YouTube's captions 4-9 points worse (yt-list test, 2026-12-22).
export SPEECH_MODEL="${SPEECH_MODEL:-large-v2}"
export SPEECH_DIAR_MODEL="${SPEECH_DIAR_MODEL:-pyannote/speaker-diarization-community-1}"
# The pyannote model is gated; it is in this user's Hugging Face cache, so load it offline and need no token.
export HF_HUB_OFFLINE="${HF_HUB_OFFLINE:-1}"
# Runs straight from the clone. The diarize env only supplies the interpreter and the libraries: nothing is installed into it.
PYTHON="${DIARIZE_PYTHON:-$HOME/miniforge3/envs/diarize/bin/python}"
# The env is not activated, so its tools (yt-dlp, ffmpeg) are put on the PATH by hand; speech calls them by name.
export PATH="$(dirname "$PYTHON"):$PATH"
mkdir -p "$SPEECH_DATA"

while true; do
  echo "[$(date -Is)] starting speech on $SPEECH_HOST:$SPEECH_PORT from $CLONE" >> "$LOG"
  # $BASHPID is the subshell's own pid, which exec keeps for python.
  (cd "$CLONE/stream/speech" && echo "$BASHPID" > "$PIDFILE" && PYTHONPATH="$CLONE/stream/speech/src" exec "$PYTHON" -m speech.server) >> "$LOG" 2>&1
  echo "[$(date -Is)] speech exited ($?); restarting in 5s" >> "$LOG"
  sleep 5
done
