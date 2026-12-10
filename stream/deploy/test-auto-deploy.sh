#!/usr/bin/env bash
# Exercises auto-deploy.sh against a throwaway origin, clone and stack, with a fake curl, pkill and docker. A fake pip and conda fail the run if they are ever called.
# Nothing leaves the temporary directory: the origin is a local bare repository and no real docker runs.
#   bash deploy/test-auto-deploy.sh
set -u
HERE="$(cd "$(dirname "$0")" && pwd)"
TMP="$(mktemp -d)"
# Everything below writes under $TMP; with it empty the fakes would land in /bin.
[ -n "$TMP" ] && [ -d "$TMP" ] || { echo "no temporary directory"; exit 1; }
trap 'rm -rf "$TMP"' EXIT
failures=0
check() { if eval "$2"; then echo "ok   $1"; else echo "FAIL $1"; failures=$((failures + 1)); fi; }

mkdir -p "$TMP/bin" "$TMP/home/miniforge3/bin"
# Fakes that only log: docker and pkill.
for tool in docker pkill; do
  printf '#!/usr/bin/env bash\necho "%s $* GIT_SHA=${GIT_SHA:-}" >> "$CALLS"\n[ "$1 $2" = "compose build" ] && [ -e "$FAILBUILD" ] && exit 1\nexit 0\n' "$tool" > "$TMP/bin/$tool"
done
# A fake curl, which auto-deploy.sh asks only for speech's /healthz: refuses while $DOWN exists, lists a session while $BUSY does.
cat > "$TMP/bin/curl" <<'FAKE'
#!/usr/bin/env bash
[ -e "$DOWN" ] && exit 7
if [ -e "$BUSY" ]; then echo '{"status":"ok","model_loaded":true,"diarizer_loaded":true,"sessions":["abc"]}'
else echo '{"status":"ok","model_loaded":true,"diarizer_loaded":true,"sessions":[]}'; fi
FAKE
chmod +x "$TMP/bin/"*
# Nothing may install into the shared diarize environment: any pip or conda call is recorded.
for tool in pip pip3 conda mamba; do
  printf '#!/usr/bin/env bash\necho "%s $*" >> "$INSTALLS"\nexit 1\n' "$tool" > "$TMP/bin/$tool"; chmod +x "$TMP/bin/$tool"
done
export PATH="$TMP/bin:$PATH" HOME="$TMP/home" CALLS="$TMP/calls.log" DOWN="$TMP/down" BUSY="$TMP/busy" FAILBUILD="$TMP/failbuild" PROC_DIR="$TMP/proc" INSTALLS="$TMP/installs.log"
: > "$INSTALLS"

git init -q -b main "$TMP/work"
cd "$TMP/work"
git config user.email t@t && git config user.name t
mkdir -p stream/deploy stream/speech stream/worker stream/proxy docs
cp "$HERE/auto-deploy.sh" "$HERE/compose.yaml" "$HERE/run-ngrok.sh" "$HERE/run-speech.sh" stream/deploy/
echo 1 > stream/speech/x && echo 1 > stream/worker/x && echo 1 > stream/proxy/x && echo 1 > docs/x
git add -A && git commit -q -m one
git clone -q --bare "$TMP/work" "$TMP/origin.git"
git remote add origin "$TMP/origin.git"
git clone -q "$TMP/origin.git" "$TMP/clone"
mkdir -p "$TMP/stack"
export CLONE="$TMP/clone" STACK="$TMP/stack" SPEECH_PIDFILE="$TMP/stack/speech.pid"
# A fake /proc with one process that is this clone's speech, and one that is not.
mkdir -p "$PROC_DIR/4242" "$PROC_DIR/5555" "$CLONE/stream/speech"
printf 'python\0-m\0speech.server\0' > "$PROC_DIR/4242/cmdline"; ln -s "$CLONE/stream/speech" "$PROC_DIR/4242/cwd"
printf 'python\0-m\0speech.server\0' > "$PROC_DIR/5555/cmdline"; ln -s "$TMP" "$PROC_DIR/5555/cwd"
echo 4242 > "$SPEECH_PIDFILE"
run() { bash "$HERE/auto-deploy.sh"; }
push_change() { cd "$TMP/work" && echo "$2" > "$1/x" && git commit -qam "$3" && git push -q origin main; }
head_of_origin() { git --git-dir="$TMP/origin.git" rev-parse main; }
docker_called() { grep -q "^docker" "$CALLS"; }
merged() { [ "$(git -C "$CLONE" rev-parse HEAD)" = "$(head_of_origin)" ]; }

deployed_ok() { [ "$(cat "$STACK/.deployed-sha")" = "$(head_of_origin)" ]; }
log_has() { grep -q "$1" "$STACK/deploy.log"; }

# No .deployed-sha: the clone's HEAD is recorded as deployed and nothing is deployed, even with a new commit waiting.
: > "$CALLS"; initial=$(git -C "$CLONE" rev-parse HEAD)
push_change stream/worker w "worker change"
run; rc=$?
check "missing .deployed-sha exits 0" '[ "$rc" -eq 0 ]'
check "missing .deployed-sha records the clone HEAD" '[ "$(cat "$STACK/.deployed-sha")" = "$initial" ]'
check "missing .deployed-sha deploys nothing" '[ ! -s "$CALLS" ] && ! merged'

# Speech changed and a session runs: held, not merged, and the next pass tries again.
touch "$BUSY"; : > "$CALLS"
push_change stream/speech a "speech change"
run; rc=$?
check "speech change + busy exits 0" '[ "$rc" -eq 0 ]'
check "speech change + busy is not merged" '! merged'
check "speech change + busy logs the hold" 'log_has "holding: speech has running sessions"'
check "speech change + busy does not restart speech" '! grep -q pkill "$CALLS"'
check "speech change + busy leaves .deployed-sha" '[ "$(cat "$STACK/.deployed-sha")" = "$initial" ]'

# Speech unreachable: no hold.
touch "$DOWN"; run
check "speech change + unreachable is merged" 'merged'
check "speech change + unreachable restarts speech" 'grep -q pkill "$CALLS"'
check "speech change + unreachable records .deployed-sha" 'deployed_ok'
rm -f "$DOWN"

# A worker change while a session runs is held too: recreating the worker ends the session.
: > "$CALLS"
push_change stream/worker d "worker change"
run
check "worker change + busy is held" 'log_has "holding" && ! docker_called'
check "worker change + busy is not deployed" '! deployed_ok'
# [deploy-now] goes through while busy.
push_change stream/worker d2 "urgent [deploy-now]"
run
check "worker change + busy + [deploy-now] is deployed" 'deployed_ok'
check "worker change rebuilds the worker" 'grep -q "^docker compose build worker" "$CALLS"'
check "worker change exports GIT_SHA to docker" 'grep -q "^docker .*up.* GIT_SHA=[0-9a-f]\{4,\}" "$CALLS"'
check "worker change does not restart speech" '! grep -q pkill "$CALLS"'

# A scripts-only change is not held (nothing restarts) and is copied.
: > "$CALLS"
cd "$TMP/work" && echo '# tweak' >> stream/deploy/run-ngrok.sh && git commit -qam "ngrok script" && git push -q origin main
run
check "scripts-only change + busy is deployed" 'deployed_ok'
check "scripts-only change calls neither docker nor pkill" '[ ! -s "$CALLS" ]'
check "scripts-only change copies the script" 'cmp -s "$STACK/run-ngrok.sh" "$CLONE/stream/deploy/run-ngrok.sh"'

# Idle speech change.
rm -f "$BUSY"; : > "$CALLS"
push_change stream/speech c "idle change"
run
check "speech change + idle is deployed" 'deployed_ok'
check "speech change + idle restarts speech" 'grep -q pkill "$CALLS"'

# Dependencies: logged for the owner, nothing installed, speech still restarted.
: > "$CALLS"
cd "$TMP/work" && echo 'dependencies = []' > stream/speech/pyproject.toml && git add -A && git commit -qm "speech deps" && git push -q origin main
run
check "speech dependency change logs the install-by-hand line" 'log_has "speech dependencies changed: install by hand, see README"'
check "speech dependency change still restarts speech" 'grep -q pkill "$CALLS"'

# The pid guard: a pid that is not this clone's speech is not killed, and its file is removed.
echo 5555 > "$SPEECH_PIDFILE"; : > "$CALLS"
push_change stream/speech e "speech change"
run
check "stale pid file is not killed" '! grep -q pkill "$CALLS" && log_has "stale pid file, not killing"'
check "stale pid file is removed" '[ ! -e "$SPEECH_PIDFILE" ]'
check "stale pid does not stop the deploy" 'deployed_ok'
echo 4242 > "$SPEECH_PIDFILE"

# A change that touches no watched path: nothing happens, not even a merge.
: > "$CALLS"; before_head=$(git -C "$CLONE" rev-parse HEAD); before_sha=$(cat "$STACK/.deployed-sha")
push_change docs e "docs change"
run; rc=$?
check "unwatched change exits 0" '[ "$rc" -eq 0 ]'
check "unwatched change is not merged" '[ "$(git -C "$CLONE" rev-parse HEAD)" = "$before_head" ]'
check "unwatched change calls nothing" '[ ! -s "$CALLS" ]'
check "unwatched change leaves .deployed-sha" '[ "$(cat "$STACK/.deployed-sha")" = "$before_sha" ]'

# A failing build: logged, .deployed-sha untouched, skipped during the back-off, retried after it.
: > "$CALLS"; touch "$FAILBUILD"
push_change stream/worker f "worker change"
run
check "failed build logs deploy failed" 'log_has "deploy failed at docker compose build"'
check "failed build leaves .deployed-sha" '! deployed_ok'
check "failed build records .deploy-failed" '[ -s "$STACK/.deploy-failed" ]'
rm -f "$FAILBUILD"; : > "$CALLS"
run
check "within the back-off nothing is rebuilt" '[ ! -s "$CALLS" ] && log_has "backing off"'
BACKOFF_S=0 run
check "after the back-off the deploy is retried and succeeds" 'deployed_ok && grep -q "^docker compose build worker" "$CALLS"'
check "a successful retry clears .deploy-failed" '[ ! -e "$STACK/.deploy-failed" ]'

# A failing fetch: logged, exit 0, nothing changes.
: > "$CALLS"; before_sha=$(cat "$STACK/.deployed-sha"); before_head=$(git -C "$CLONE" rev-parse HEAD)
git -C "$CLONE" remote set-url origin "$TMP/does-not-exist.git"
push_change stream/worker g "worker change"
run; rc=$?
git -C "$CLONE" remote set-url origin "$TMP/origin.git"
check "failed fetch exits 0" '[ "$rc" -eq 0 ]'
check "failed fetch logs fetch failed" 'log_has "fetch failed"'
check "failed fetch changes nothing" '[ ! -s "$CALLS" ] && [ "$(cat "$STACK/.deployed-sha")" = "$before_sha" ] && [ "$(git -C "$CLONE" rev-parse HEAD)" = "$before_head" ]'

# [deploy-now] anywhere in a multi-line message overrides the hold.
touch "$BUSY"; : > "$CALLS"
push_change stream/worker h $'urgent fix\n\nbody line one\n[deploy-now]\nclosing line'
run
check "multi-line [deploy-now] overrides the hold" 'deployed_ok && grep -q "^docker compose build worker" "$CALLS"'
rm -f "$BUSY"

# A bad baseline deploys nothing, calls no docker and logs the baseline line (one pending change makes it matter).
good=$(cat "$STACK/.deployed-sha")
push_change stream/worker i "worker change"
for bad in "" "xyzzy" "$(printf 'a%.0s' $(seq 1 40))"; do
  : > "$CALLS"; printf '%s' "$bad" > "$STACK/.deployed-sha"; : > "$STACK/deploy.log"
  run; rc=$?
  check "baseline '$bad' exits 0" '[ "$rc" -eq 0 ]'
  check "baseline '$bad' deploys nothing" '[ ! -s "$CALLS" ] && ! merged'
  check "baseline '$bad' is logged" 'log_has "not in clone: fix .deployed-sha by hand"'
done
printf '%s\n' "$good" > "$STACK/.deployed-sha"

# A dirty clone logs once across two passes, exits 0, deploys nothing; clean again, it deploys.
echo dirty >> "$CLONE/stream/worker/x"; : > "$CALLS"; : > "$STACK/deploy.log"
run; rc1=$?; run; rc2=$?
check "dirty clone exits 0" '[ "$rc1" -eq 0 ] && [ "$rc2" -eq 0 ]'
check "dirty clone logs once across two passes" '[ "$(grep -c "clone is dirty" "$STACK/deploy.log")" = 1 ]'
check "dirty clone deploys nothing" '[ ! -s "$CALLS" ] && ! deployed_ok'
git -C "$CLONE" checkout -q -- .
run
check "clean again, the deploy goes through" 'deployed_ok'

check "no pip or conda command was ever invoked" '[ ! -s "$INSTALLS" ]'

[ "$failures" = 0 ] && echo "all passed" || { echo "$failures failed"; exit 1; }
