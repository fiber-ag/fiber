# fiber-stream on the box

This is the runbook for the box, the GPU machine reached from the dev machine with the owner's own
access script (`../vps/monash.sh '<command>'`, kept out of git). Its firewall blocks every inbound
connection. So the worker's API is published through an outbound ngrok tunnel, and deploys are pulled by cron.

fiber-stream lives beside the yt-stream stack until the cutover. Every name, path and port differs
from yt-stream's. Nothing here touches yt-stream, yt-engine, yt-list, conf-tracker or Ollama.

## What runs where

| Piece | How | Listens on |
| --- | --- | --- |
| Postgres 17 (`fiber_stream`) | compose service, private network | nothing published |
| worker | compose service, built on the box from the clone | `127.0.0.1:8095`, and the tunnel |
| llm-proxy | compose service, built from the clone | nothing published; the worker reaches it as `llm-proxy:4000` |
| speech | host process, `diarize` conda env, GPU (`run-speech.sh`) | `172.17.0.1:8101`, the docker bridge only |
| ngrok | `run-ngrok.sh`, `~/bin/ngrok`, own config | outbound only; inspection page on `127.0.0.1:4045` |

There is no web frontend. The worker has a small API: `GET /health` needs no key. Everything else,
including `GET /box`, needs `Authorization: Bearer <API_SHARED_SECRET>`.

| | yt-stream | fiber-stream |
| --- | --- | --- |
| clone | `~/projects/yt-stream` | `~/projects/fiber` |
| stack directory | `~/yt-stream` | `~/fiber-stream` |
| compose project | yt-stream | fiber-stream |
| api port | 8092 | 8095 |
| speech port | 8100 | 8101 |
| ngrok inspection | 4042 | 4045 |
| database | `yt_stream` | `fiber_stream` |

The worker's environment (all set by `compose.yaml` from `.env`): `FIBER_URL`, `BOX_INGEST_TOKEN`,
`BOX_ID`, `MAX_SLOTS`, `GIT_SHA`, `SPEECH_URL` (`ws://host.docker.internal:8101/sessions`),
`LLM_PROXY_URL`, the database settings (`PG_HOST`, `PG_PORT`, `PG_DATABASE`, `PG_USER`, `PG_PASSWORD`),
`API_SHARED_SECRET` (the API's bearer token) and `PORT`.

## First-time setup on the box

1. Make a read-only deploy key for the Fiber repository and add it under the repository's Deploy keys
   (no write access). Use an SSH alias over port 443, because the firewall blocks 22:
   ```
   Host github.com-fiber
       Hostname ssh.github.com
       Port 443
       User git
       IdentityFile ~/.ssh/fiber-deploy
       IdentitiesOnly yes
   ```
   Then clone: `git clone git@github.com-fiber:<owner>/fiber.git ~/projects/fiber`.
   `auto-deploy.sh` fetches through this remote and never pushes.
2. Create the stack directory and copy the files in:
   ```bash
   mkdir -p ~/fiber-stream
   cp ~/projects/fiber/stream/deploy/{compose.yaml,auto-deploy.sh,run-speech.sh,run-ngrok.sh} ~/fiber-stream/
   chmod +x ~/fiber-stream/*.sh
   ```
3. Write `~/fiber-stream/.env` from `stream/deploy/.env.example` and set the mode:
   `chmod 600 ~/fiber-stream/.env`. Who provides what:
   - `PG_PASSWORD`, `API_SHARED_SECRET`: you, with `openssl rand -hex 32`.
   - `FIBER_URL`: from the Fiber side (the address of the Fiber web app, for example `https://fiber.ag`).
   - `BOX_INGEST_TOKEN`: from the Fiber side. It must equal `BOX_INGEST_TOKEN` in Fiber's production `.env`.
   - `BOX_ID` (`monash`) and `MAX_SLOTS` (`5`): the defaults are fine.
   - `ANTHROPIC_API_KEY`: an Anthropic API key. Every model call runs on it first and is billed to its Console account.
   - `CLAUDE_CODE_OAUTH_TOKEN`: from `claude setup-token` on a logged-in machine. The fallback: a call runs on it when the key is
     empty, refused, out of credit or rate limited. With neither set, model calls fail and are stored as failed.
   - `NGROK_DOMAIN`: the static domain of this stack's ngrok account.
4. The speech environment: the `diarize` conda environment already has what speech needs, because it runs yt-stream's identical speech code today. `run-speech.sh` runs the code straight from the clone (`PYTHONPATH=$CLONE/stream/speech/src`) with that environment's python, and installs nothing. The scripts never run pip or conda. If a later commit adds a dependency, `auto-deploy.sh` logs `speech dependencies changed: install by hand, see README`. The owner then installs it by hand, with care, because other services share that environment.
5. ngrok: the standalone binary is in `~/bin/ngrok` (not the snap). Then
   `~/bin/ngrok config add-authtoken <token> --config ~/fiber-stream/ngrok.yml`, and add
   `web_addr: 127.0.0.1:4045` under `agent:` in that file.
6. Build once, without starting: `cd ~/fiber-stream && docker compose build worker llm-proxy`.
   Do this only after the cutover has freed the GPU and ports (see the cutover checklist).

## Check before you start

Run these first. Stop if any one fails.

- GPU memory is free enough: `nvidia-smi --query-gpu=memory.used,memory.total --format=csv`.
  This stack needs about 14 GB of the 24 GB. yt-stream's speech and Ollama use the same GPU.
- Ports 8095, 8101 and 4045 are free: `ss -ltn | grep -E ':(8095|8101|4045)\b'` prints nothing.
- The speech environment exists: `ls ~/miniforge3/envs/diarize`, and the model cache has `large-v2` and the pyannote model.
- `~/fiber-stream/.env` exists with mode 600, and, for an attached start, `FIBER_URL` and `BOX_INGEST_TOKEN` are filled in (they may be empty, see Start by hand).

## Start by hand

`GIT_SHA` is the commit the stack was built from. `auto-deploy.sh` sets it itself. A manual start sets it first:

```bash
cd ~/projects/fiber && export GIT_SHA=$(git rev-parse --short HEAD)
cd ~/fiber-stream && docker compose up -d
setsid nohup ~/fiber-stream/run-speech.sh >/dev/null 2>&1 </dev/null &
setsid nohup ~/fiber-stream/run-ngrok.sh >/dev/null 2>&1 </dev/null &
```

Without `GIT_SHA` the worker reports `dev`.

The stack can start before the Fiber side exists: with `FIBER_URL` and `BOX_INGEST_TOKEN` empty, the worker runs
unattached. It serves only hand-started sessions and pushes nothing, and `GET /box` shows `attached: false`.
Fill both in and run `docker compose up -d` again to attach it. Then check:

```bash
curl -s 127.0.0.1:8095/health
curl -s -H "Authorization: Bearer $API_SHARED_SECRET" 127.0.0.1:8095/box
```

Restart speech by hand. The runner starts it again within five seconds. Use its pid file, never a process name,
because yt-stream's speech runs the same module until the cutover:

```bash
pkill -F ~/fiber-stream/speech.pid
```

Reach speech from a dev machine: `../vps/monash.sh -N -L 8101:172.17.0.1:8101`.

## Auto-deploy

`auto-deploy.sh` fetches `origin/$DEPLOY_BRANCH` (default `main`). It does nothing unless a watched path
changed: `stream/worker`, `stream/proxy`, `stream/speech`, `stream/deploy/compose.yaml` or one of the three scripts.
It compares the commit it last deployed (`~/fiber-stream/.deployed-sha`, written only at the end of a fully successful
pass) with the fetched head. If that file is missing, it records the clone's HEAD and deploys nothing. A failed pass logs
`deploy failed at <step>`, leaves the file alone, and the same commit is skipped for 15 minutes (`backing off` in the log)
before the next try. A failed fetch logs `fetch failed` and changes nothing.
It holds the whole deploy while speech lists a running session (logged as `holding: speech has running
sessions`; recreating the worker or the proxy ends a session too, so any deploy that would rebuild or restart anything is held), unless the newest commit message says `[deploy-now]`. It never writes `.env`, never touches
Postgres data, and never pushes. It installs nothing: a speech change only restarts speech. A changed `run-speech.sh` or `run-ngrok.sh` is copied into the stack directory, but the loop already running keeps the old
copy until you restart it by hand. Speech is stopped only when the pid in `speech.pid` is a `speech.server` process running in
this clone; otherwise the pid file is removed and `stale pid file, not killing` is logged. Test it with `bash stream/deploy/test-auto-deploy.sh`; the test uses fake
repositories and a fake docker and contacts nothing.

## Troubleshooting auto-deploy

Read `~/fiber-stream/deploy.log`. The cron line runs every minute, so a line can repeat; a failed commit is retried every 15 minutes.

- `deploy failed at <step>`: that step failed. The file `.deployed-sha` is untouched, so the same commit is tried again after 15 minutes. Fix the cause (for example the build error just above the line).
- `deploy failed at merge`, repeating every 15 minutes: the branch was rewritten (a force-push), so the clone cannot fast-forward. The script never resets the clone for you. By hand: inspect the clone (`git status`, `git log --oneline origin/main -5`), then re-clone or reset the clone deliberately, then write the new commit into `.deployed-sha` (`git -C ~/projects/fiber rev-parse HEAD > ~/fiber-stream/.deployed-sha`) once the running stack matches it.
- `baseline '<value>' not in clone: fix .deployed-sha by hand`: the file is empty, garbage, or names a commit the clone does not have. Nothing is deployed until you write a good commit into it.
- `clone is dirty, refusing to deploy`: someone edited files in `~/projects/fiber`. Undo or commit them. This is logged once per 15 minutes.
- `fetch failed`: the remote or the deploy key does not answer. Nothing changes; the next pass tries again.

## Cutover checklist

The scripts never install cron lines. You add them by hand, in this order.

1. Confirm the Fiber side is deployed (the `/api/box` routes and `BOX_INGEST_TOKEN`).
2. Stop yt-stream's compose stack: `cd ~/yt-stream && docker compose stop`. Do not run `down -v`: its volume stays.
3. `crontab -e` and remove yt-stream's three lines (the `run-speech.sh` and `run-ngrok.sh` `@reboot` lines and the
   `*/3` `auto-deploy.sh` line, all under `~/yt-stream/`). Stop its speech and ngrok runners too.
4. Confirm the GPU memory is released: `nvidia-smi`. Run the check-before-start list again.
5. Start this stack (Start by hand, above).
6. Set `NGROK_DOMAIN` in `.env`. It can be the domain yt-stream used, once yt-stream's tunnel is stopped (a static domain serves one tunnel at a time), or a separate one.
7. Add this stack's three cron lines with `crontab -e`:
   ```
   @reboot setsid nohup $HOME/fiber-stream/run-speech.sh >/dev/null 2>&1 </dev/null &
   @reboot setsid nohup $HOME/fiber-stream/run-ngrok.sh >/dev/null 2>&1 </dev/null &
   * * * * * $HOME/fiber-stream/auto-deploy.sh
   ```
   To follow another branch than `main`, put `DEPLOY_BRANCH=<branch>` before the command in the cron line:
   `* * * * * DEPLOY_BRANCH=<branch> $HOME/fiber-stream/auto-deploy.sh`.
   They differ from yt-stream's: other paths, other logs (`~/fiber-stream/*.log`), another lock file
   (`~/fiber-stream/.deploy.lock`).
8. Verify: `GET /box` with the bearer, from the box and through the tunnel, shows `attached: true`.
   Then confirm the heartbeat reaches Fiber: the box page on Fiber shows the box as seen a moment ago,
   and `last_push_ok_at` in `GET /box` is recent.

## Rollback (the reverse)

1. Remove this stack's three cron lines.
2. Stop the stack: `cd ~/fiber-stream && docker compose stop`, `pkill -F ~/fiber-stream/speech.pid`, and stop its ngrok runner.
   The volume and `~/fiber-stream/data` stay on disk.
3. Confirm the GPU memory is released.
4. Start yt-stream: `cd ~/yt-stream && docker compose up -d`, start its `run-speech.sh` and `run-ngrok.sh`.
5. Put its three cron lines back, and verify its `/health`.

## Video runs

The box also runs recorded YouTube videos that Fiber queues (`fiber videos add URL`, or the Status page). Nothing is
configured on the box for this: queued videos arrive in the plan and take the slots live streams leave free
(`MAX_SLOTS`, default 5, and Fiber's `box_settings.slots`; the lower of the two is what runs).

Deploy order matters once, when this first ships. Fiber first: its migration `046_video_links.sql` and the web app, so
`/api/box/plan` offers `videos` and `/api/box/ingest` accepts a session with `kind: 'video'`. Then the box: the worker
(its migrations `012_video_runs.sql` and `013_description_names.sql` run when it starts) and the speech service, which must
be restarted to pick up whole-file diarization. An old worker ignores `videos` in the plan, and an old Fiber rejects a
video session, so the other order fails loudly instead of quietly.

To check: add one short video, watch `GET /box` list it under `running` with `kind: "video"`, and see it reach
`done` on Fiber's Status page. A whole-file speaker pass holds the audio in memory and runs one recording at a time;
recordings over 4 hours are refused.

## Video runs for other callers (yt-list)

Another stack on the box can ask for a video run without going through Fiber: `POST /sessions` with the bearer and
`{"url": "<YouTube URL>", "kind": "video", "config": {"captions": true}}`. The run gets the plan's video settings
(one speaker pass over the whole file, named once at the end with the title, description, chapters and thumbnail).
`captions` is the caller's choice and defaults to off. It is never pushed to Fiber, because it has no `source_id`.
A `kind: "video"` body with a `source_id` is refused: those runs come from the plan.

Such a run holds a slot like any session. While the box is attached it is refused with `409` and `Retry-After: 60` when no
slot is free, so Fiber's live streams and queued videos go first. The caller then reads `GET /sessions/:id` until the
status is `stopped` or `degraded` and `finishing` is false (naming, captions and settling run after the end). `complete: true` means the speaker pass landed and the snapshot's segments, words
and speakers are the transcript. Otherwise `error` and `error_kind` (`failed`, `blocked` for a YouTube refusal,
`stopped`) say why.

yt-list's diarize worker reaches the worker as `http://fiber-stream-worker-1:8095` by joining the
`fiber-stream_default` network, with `API_SHARED_SECRET` from `~/fiber-stream/.env` as its token. Renaming this
compose project or its worker service breaks that address.

## Where things are

- Code: `~/projects/fiber` (the clone). Stack: `~/fiber-stream` (compose file, `.env`, `ngrok.yml`, scripts).
- Data: `~/fiber-stream/data` (speech), and the `pgdata` volume of the `fiber-stream` compose project (Postgres).
- Logs: `~/fiber-stream/deploy.log` (auto-deploy), `speech.log`, `ngrok.log`; containers with
  `cd ~/fiber-stream && docker compose logs worker`.
