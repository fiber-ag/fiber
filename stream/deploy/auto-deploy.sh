#!/usr/bin/env bash
# Pull-based deploy. GitHub cannot reach the box, so cron runs this every minute.
# It compares the commit it last deployed ($STACK/.deployed-sha) with the head of origin/$DEPLOY_BRANCH
# and does nothing unless a watched path changed between them (stream/worker, stream/proxy, stream/speech,
# stream/deploy/compose.yaml and the three scripts). Then it copies the stack files, rebuilds the worker image
# when stream/worker or the compose file changed, the proxy image when stream/proxy changed, and restarts
# speech when stream/speech changed. It never installs anything, never writes ~/fiber-stream/.env, never
# touches Postgres data and never pushes.
#
# A pass that fails logs 'deploy failed at <step>', leaves .deployed-sha alone, and records the commit in
# .deploy-failed. That commit is skipped for BACKOFF_S seconds (default 900); then the next pass retries.
# When .deployed-sha is missing, the clone's HEAD is taken as deployed and nothing is deployed: the first
# start is by hand (deploy/README.md). When it is empty or names a commit the clone does not have, the script
# logs 'baseline ... not in clone' and deploys nothing until it is fixed by hand.
#
# The fetch uses whatever remote the clone has; the clone's remote is the SSH alias that holds the
# repository's read-only deploy key. GIT_SHA is exported before docker compose up, so the worker reports
# the commit it was built from.
#
# Install: the cron line is added by hand at cutover (deploy/README.md); this script does not install it.
set -Eeuo pipefail
CLONE="${CLONE:-$HOME/projects/fiber}"
STACK="${STACK:-$HOME/fiber-stream}"
DEPLOY_BRANCH="${DEPLOY_BRANCH:-main}"
BACKOFF_S="${BACKOFF_S:-900}"
PROC_DIR="${PROC_DIR:-/proc}"
LOG="$STACK/deploy.log"
SPEECH_PIDFILE="${SPEECH_PIDFILE:-$STACK/speech.pid}"
DEPLOYED="$STACK/.deployed-sha"
FAILED="$STACK/.deploy-failed"
WATCHED=(stream/worker stream/proxy stream/speech stream/deploy/compose.yaml stream/deploy/auto-deploy.sh stream/deploy/run-ngrok.sh stream/deploy/run-speech.sh)
# Paths whose change rebuilds or restarts something (the scripts alone only get copied).
RESTARTS=(stream/worker stream/proxy stream/speech stream/deploy/compose.yaml)
log() { echo "[$(date -Is)] $*" >> "$LOG"; }

exec 9>"$STACK/.deploy.lock"
flock -n 9 || exit 0

step="start"
before=""
after=""
record_failure=0
on_fail() {
  log "deploy failed at $step${after:+ (commit $after)}"
  if [ "$record_failure" = 1 ]; then echo "$after $(date +%s)" > "$FAILED"; fi
}
trap on_fail ERR

# Path check: 0 when the paths differ between the baseline and the fetched head, 1 when they do not. Any other
# exit of git diff (bad commit, bad path) is a failure, never "changed".
changed() {
  local rc=0
  git diff --quiet "$before" "$after" -- "$@" || rc=$?
  case $rc in
    0) return 1 ;;
    1) return 0 ;;
    *) step="diff"; on_fail; exit 1 ;;
  esac
}

step="enter the clone"
cd "$CLONE"
if [ ! -f "$DEPLOYED" ]; then
  step="record the first baseline"
  head_sha=$(git rev-parse HEAD)
  echo "$head_sha" > "$DEPLOYED.new"
  mv -f "$DEPLOYED.new" "$DEPLOYED"
  log "no .deployed-sha: recorded $head_sha as deployed, deploying nothing"
  exit 0
fi
step="read the baseline"
before=$(tr -d '[:space:]' < "$DEPLOYED")
if ! [[ "$before" =~ ^[0-9a-f]{7,40}$ ]] || ! git cat-file -e "$before^{commit}" 2>/dev/null; then
  log "baseline '$before' not in clone: fix .deployed-sha by hand, see README"
  exit 0
fi
step="fetch"
if ! git fetch -q origin "$DEPLOY_BRANCH" >> "$LOG" 2>&1; then
  log "fetch failed"
  exit 0
fi
step="resolve origin/$DEPLOY_BRANCH"
after=$(git rev-parse "origin/$DEPLOY_BRANCH")
if [ "$before" = "$after" ]; then exit 0; fi
# A change that touches none of the watched paths changes nothing on the box.
step="diff"
if ! changed "${WATCHED[@]}"; then exit 0; fi

# A key is skipped for BACKOFF_S seconds after it failed: the commit itself, or "dirty:<commit>" for a dirty clone.
step="read .deploy-failed"
failed_key=""; failed_at=""
if [ -f "$FAILED" ]; then
  read -r failed_key failed_at < "$FAILED" || true
  if ! [[ "${failed_at:-}" =~ ^[0-9]+$ ]]; then rm -f "$FAILED"; failed_key=""; failed_at=""; fi
fi
within_backoff() { [ "$failed_key" = "$1" ] && [ $(( $(date +%s) - failed_at )) -lt "$BACKOFF_S" ]; }
if within_backoff "$after"; then
  log "backing off: $after failed recently"
  exit 0
fi
step="check the clone"
if [ -n "$(git status --porcelain)" ]; then
  # Logged once per back-off window.
  if ! within_backoff "dirty:$after"; then
    log "clone is dirty, refusing to deploy"
    echo "dirty:$after $(date +%s)" > "$FAILED"
  fi
  exit 0
fi

# Recreating the worker or restarting speech ends every running session. Hold the whole deploy (the next pass
# tries again) while speech lists a session, unless the newest commit says [deploy-now]. An unreachable speech holds nothing.
step="hold check"
if changed "${RESTARTS[@]}"; then
  message=$(git log -1 --format=%B "$after")
  if [[ "$message" != *'[deploy-now]'* ]]; then
    health=$(curl -fs -m 5 "${SPEECH_HEALTH:-http://172.17.0.1:8101/healthz}" || true)
    running='"sessions": *\[ *"'
    if [[ "$health" =~ $running ]]; then
      log "holding: speech has running sessions"
      exit 0
    fi
  fi
fi

record_failure=1
step="merge"
git merge -q --ff-only "origin/$DEPLOY_BRANCH"
GIT_SHA=$(git rev-parse --short HEAD)
export GIT_SHA
log "deploying $before -> $after"

# Written to a temporary name and renamed: this script is one of the files, and bash reads a
# script as it runs, so overwriting it in place hands the running copy the new bytes mid-line.
# A rename replaces the directory entry and the running copy keeps its old inode.
# A changed run-speech.sh or run-ngrok.sh is copied, but the loop already running keeps the old one until restarted by hand.
step="copy stack files"
for f in compose.yaml run-ngrok.sh run-speech.sh auto-deploy.sh; do
  cp "stream/deploy/$f" "$STACK/$f.new"
  [ "$f" = compose.yaml ] || chmod +x "$STACK/$f.new"
  mv -f "$STACK/$f.new" "$STACK/$f"
done

services=""
step="diff"
if changed stream/worker stream/deploy/compose.yaml; then services="$services worker"; fi
if changed stream/proxy; then services="$services llm-proxy"; fi
if [ -n "$services" ]; then
  step="docker compose build/up ($services )"
  # shellcheck disable=SC2086
  (cd "$STACK" && docker compose build $services && docker compose up -d) >> "$LOG" 2>&1
  log "rebuilt and restarted:$services (GIT_SHA $GIT_SHA)"
fi

step="diff"
if changed stream/speech; then
  step="speech restart"
  # Nothing is ever installed here: the diarize environment is shared with other services on this box.
  # New dependencies are installed by hand by the owner.
  if changed stream/speech/pyproject.toml; then
    log "speech dependencies changed: install by hand, see README"
  fi
  # run-speech.sh starts it again on the new code (it runs from the clone with PYTHONPATH, no install).
  # Stopped by the pid it wrote, never by name: yt-stream's speech runs the same module on this box until the
  # cutover. The pid is trusted only when that process is python -m speech.server running in this clone's
  # stream/speech; anything else is a stale pid file (the pid was reused), which is removed, not killed.
  if [ -f "$SPEECH_PIDFILE" ]; then
    pid=$(tr -d '[:space:]' < "$SPEECH_PIDFILE")
    cmd=""; cwd=""
    if [[ "$pid" =~ ^[0-9]+$ ]]; then
      cmd=$(tr '\0' ' ' 2>/dev/null < "$PROC_DIR/$pid/cmdline" || true)
      cwd=$(readlink -f "$PROC_DIR/$pid/cwd" 2>/dev/null || true)
    fi
    if [[ "$cmd" == *speech.server* ]] && [ "$cwd" = "$(readlink -f "$CLONE/stream/speech")" ]; then
      if pkill -F "$SPEECH_PIDFILE"; then log "speech restarted"; else log "speech kill failed"; fi
    else
      rm -f "$SPEECH_PIDFILE"
      log "stale pid file, not killing"
    fi
  fi
fi

step="record"
echo "$after" > "$DEPLOYED.new"
mv -f "$DEPLOYED.new" "$DEPLOYED"
rm -f "$FAILED"
