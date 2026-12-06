#!/usr/bin/env bash
# From the Mac: push main (or $SPEECH_BRANCH), then make the campus PC pull and restart fiber-speech now instead of
# waiting for its 5-minute timer. Needs SSH into the PC's Ubuntu (WSL).
# Usage:  SPEECH_SSH=user@campus-pc speech/deploy/deploy.sh        (FORCE=1 to reinstall even with no change)
set -euo pipefail
: "${SPEECH_SSH:?set SPEECH_SSH=user@host for the campus PC (WSL Ubuntu)}"

git push origin "${SPEECH_BRANCH:-main}"   # the branch the PC tracks
ssh "$SPEECH_SSH" "FORCE=${FORCE:-0} bash ~/fiber-speech/deploy/update.sh && curl -fsS http://127.0.0.1:8100/health; echo"
