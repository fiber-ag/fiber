# fiber-speech

fiber-speech turns YouTube live streams, and the uploads of YouTube channels switched on in fiber, into transcript segments with speaker labels and pushes them to fiber over HTTPS. The GPU host sits behind campus NAT, so fiber cannot reach it: every few seconds the host dials out to `$FIBER_URL/speech/sync`, sends what fiber has not acked yet, and gets back which stream sources and uploads to transcribe and which sessions to stop.

```
GPU host:  yt-dlp -> ffmpeg 16 kHz mono -> faster-whisper large-v3 (word timestamps)
           -> pyannote speaker-diarization-3.1 on the last 60 s -> session speaker ids S1, S2, ...
           -> SQLite, one gapless seq per session
           -> every --sync-s: POST $FIBER_URL/speech/sync (segments past the acked seq) -> Postgres stream_segments
```

SQLite is the outbox, so a dropped connection or a fiber restart loses nothing: the next push resends everything past the last ack.

## Assumptions

- The host runs Linux on x86_64 with an NVIDIA GPU and a driver for CUDA 12 (535 or newer). A Windows PC runs it inside WSL2; see [Windows host](#windows-host-wsl2).
- This code has run on macOS with `--device cpu` only. The GPU path, the Docker image, the systemd unit and the WSL2 setup have not run on a GPU host yet.

## Windows host (WSL2)

Windows shortcut: after `setup-wsl.sh`, `deploy/setup-windows.ps1` in an admin PowerShell does the Windows steps below (the keep-alive task, never sleep). It asks for your Windows password once, so the task runs with nobody logged on. Safe to re-run.

```powershell
powershell -ExecutionPolicy Bypass -File \\wsl$\Ubuntu-24.04\home\<you>\fiber\speech\deploy\setup-windows.ps1
```

Shortcut: after cloning the repo inside Ubuntu, `bash speech/deploy/setup-wsl.sh` runs every Ubuntu step below (packages, Python 3.12 venv, env file, model download, Hugging Face access check, systemd) and prints the Windows steps left. `NO_DIARIZE=1` skips speaker labels and the Hugging Face token. It is safe to re-run.

Run the service in WSL2 Ubuntu, not native Windows. Every step below this section then applies unchanged inside Ubuntu, and the GPU comes from the Windows driver. Native Windows would need a CUDA torch index and cuDNN DLLs on `PATH`, because PyPI's Windows torch wheels are CPU-only.

In an admin PowerShell on the Windows PC:

```powershell
wsl --install -d Ubuntu-24.04      # reboot if asked, then create the Ubuntu user
```

Install or update the normal NVIDIA Windows driver. Do not install a Linux driver inside Ubuntu. Inside Ubuntu, `nvidia-smi` must list the GPU.

Turn on systemd so the unit below works. Inside Ubuntu:

```sh
printf '[boot]\nsystemd=true\n' | sudo tee /etc/wsl.conf
```

Then run `wsl --shutdown` in PowerShell and open Ubuntu again.

WSL stops its VM when no Windows process uses it, which also stops systemd services. To keep it up, create a Task Scheduler task on the PC:

- Trigger: at startup.
- Run whether the user is logged on or not.
- Action: `wsl.exe`, arguments `-d Ubuntu-24.04 --exec sleep infinity`.

Also set Windows power settings so the PC never sleeps.

## Hugging Face token

Diarization uses gated pyannote models.

1. Create a read token at https://huggingface.co/settings/tokens.
2. With the same account, accept the terms on https://huggingface.co/pyannote/speaker-diarization-3.1 and https://huggingface.co/pyannote/segmentation-3.0.

Without the token, run with `--no-diarize`. Segments then have `speaker: null`.

## Install

Clone the repo on the GPU host:

```sh
git clone https://github.com/talax0n/fiber ~/fiber && ln -s ~/fiber/speech ~/fiber-speech
```

On the GPU host:

```sh
sudo apt install ffmpeg python3-venv unzip
curl -fsSL https://deno.land/install.sh | sh     # yt-dlp needs a JavaScript runtime; node 20+ also works
python3.12 -m venv ~/.venvs/fiber-speech         # 3.11 or 3.12 only: torch 2.8 and pyannote 3 have no 3.13+ wheels
~/.venvs/fiber-speech/bin/pip install -r ~/fiber-speech/requirements.txt
~/.venvs/fiber-speech/bin/pip install --no-deps ~/fiber-speech
```

`requirements.txt` pins every package to the versions in `uv.lock`. Regenerate it after a lock change with `uv export --frozen --no-dev --no-hashes --no-emit-project --no-header -o requirements.txt`.

Put the secrets in an env file that only you can read:

```sh
umask 077
printf 'FIBER_URL=https://fiber.ag\nSPEECH_TOKEN=%s\nHF_TOKEN=%s\n' "$(openssl rand -hex 32)" "hf_..." > ~/.config/fiber-speech.env
```

Use the same `SPEECH_TOKEN` in fiber's `.env` on the fiber host, where `fiber speech serve` checks it.

## Run

```sh
set -a; . ~/.config/fiber-speech.env; set +a
deploy/run.sh
```

`deploy/run.sh` uses the venv at `$FIBER_SPEECH_VENV` (default `~/.venvs/fiber-speech`), puts the cuBLAS and cuDNN libraries from the venv on `LD_LIBRARY_PATH` for faster-whisper, then starts `fiber-speech`. The first start downloads the models (about 3 GB).

Pick a profile for the hardware, then set it in `SPEECH_ARGS`, for example `SPEECH_ARGS=--profile balanced`:

| Profile | ASR model | Compute type | Diarization | For |
|---|---|---|---|---|
| `max` (default) | `large-v3` | `float16` | 60 s window | GPU with 24 GB or more |
| `balanced` | `large-v3-turbo` | `int8_float16` | 60 s window | GPU with 8 to 12 GB |
| `light` | `large-v3-turbo` | `int8_float16` | 30 s window | GPU that falls behind on `balanced` |
| `cpu` | `small` | `int8` | off | no GPU |

A flag given with `--profile` overrides that one setting. For example, `--profile light --no-diarize` keeps the `light` model and turns diarization off.

| Flag | Default | |
|---|---|---|
| `--profile` | `max` | sets the five flags below |
| `--device` | from profile | `cuda` or `cpu` |
| `--asr-model` | from profile | any faster-whisper model name |
| `--compute-type` | from profile | `float16`, `int8_float16`, or `int8` |
| `--diarize`, `--no-diarize` | from profile | `--no-diarize` skips pyannote; no `HF_TOKEN` needed |
| `--diarize-window-s` | from profile | audio each diarization run sees |
| `--speaker-threshold` | `0.7` | cosine similarity that keeps a speaker id across windows |
| `--chunk-s` | `30` | audio per ASR call |
| `--db` | `$SPEECH_DB` or `speech.sqlite` | sessions and segments; keep it on the Linux filesystem, SQLite WAL fails on `/mnt/` drives |
| `--sync-s` | `5` | seconds between pushes to fiber |
| `--max-videos` | `1` | uploads transcribed at once |

The service refuses to start without `FIBER_URL` and `SPEECH_TOKEN`. It listens on no port.

## Keep it running with systemd

```sh
mkdir -p ~/.config/systemd/user
cp deploy/fiber-speech.service ~/.config/systemd/user/
systemctl --user daemon-reload
systemctl --user enable --now fiber-speech
loginctl enable-linger "$USER"     # keep it running after you log out
journalctl --user -u fiber-speech -f
```

A restart resumes every session that was live, on the same clock and the same seq.

## Auto-update

`setup-wsl.sh` also enables `fiber-speech-update.timer`. Every 5 minutes it runs `deploy/update.sh`: fetch, fast-forward the checked-out branch to its upstream, and when anything under `speech/` changed, reinstall (requirements too, if `requirements.txt` changed), refresh the systemd units and restart the service. Changes outside `speech/` are pulled without a restart. Local edits on the PC block the fast-forward, so the script fails instead of overwriting them.

```sh
journalctl --user -u fiber-speech-update      # what each check did
bash ~/fiber-speech/deploy/update.sh          # update now; FORCE=1 reinstalls and restarts anyway
```

To deploy from the Mac without waiting for the timer, push and trigger it over SSH into the PC's Ubuntu:

```sh
SPEECH_SSH=user@campus-pc speech/deploy/deploy.sh   # pushes main; SPEECH_BRANCH=... for another branch
```

## Docker

```sh
docker build -t fiber-speech .
docker run -d --name fiber-speech --gpus all --restart unless-stopped \
  --env-file ~/.config/fiber-speech.env -v fiber-speech:/data fiber-speech
```

The image needs the NVIDIA Container Toolkit. Models and the SQLite file live in the `fiber-speech` volume.

## Point it at fiber

On the fiber host, `fiber speech serve` (one of the `pnpm start` tasks) listens on `127.0.0.1:3200`, and Caddy routes `https://fiber.ag/speech/*` to it (`ops/omarchy/Caddyfile`). It needs the same `SPEECH_TOKEN` in fiber's `.env`.

## Verify

```sh
journalctl --user -u fiber-speech -f
```

`fiber-speech pushing to https://fiber.ag every 5 s: ...` means the models loaded. `sync failed: HTTP Error 401` means the two `SPEECH_TOKEN`s differ. On the fiber host, `pnpm fiber stream status` prints how many seconds ago the host last synced, its profile, `rtf` and capacity, and why any live source is not being transcribed.

## Capacity

All sessions share one GPU. Each chunk logs `RTF`: the GPU seconds the chunk took per second of audio. Time spent waiting for other sessions is not counted. Each push reports the mean over the last 20 chunks as `rtf`, and `capacity` as `0.8 / rtf` rounded down.

A new session is admitted only while the running sessions plus the new one, times `rtf`, stay at or under 0.8. Otherwise the source is refused as `full`, and lower tiers are not tried that round. Until a chunk has been measured, only one session runs. `pnpm fiber stream status` prints these numbers. If `lag` in the log keeps growing with one session, the profile is too heavy for the GPU. Move one step down the profile table.

Live streams come first. Uploads take what the streams leave: at most `--max-videos` at once, and none while a wanted stream's last try was refused `full`. An upload is read with yt-dlp and ffmpeg as fast as the GPU transcribes it, so it counts toward `rtf` like a stream. A running upload is not stopped when a stream later needs the GPU: the stream waits for the upload to end.

## Push protocol

`POST $FIBER_URL/speech/sync` with `Authorization: Bearer $SPEECH_TOKEN`. The types are in `src/speech.ts` (`SyncRequest`, `SyncResponse`).

- The request carries the host's health, every session fiber has not stored in full (its segments past the acked seq, at most 500, and its voices), and the sources refused since: `not_live`, `full` or `error`.
- The response acks the highest seq stored per session, lists the stream sources in tier order, and names the sessions an operator stopped with `pnpm fiber stream stop`.
- A session reports `stopped` or `error` only in the request that carries its last segment; until then it reports `live`.
- A source without a running session is probed with yt-dlp at most once a minute.
- The response also lists up to 5 uploads to transcribe, newest first (`videos`: `video_id`, `source_id`, `url`, `published_at`): uploads from 2026 on of the YouTube channels switched on with `pnpm fiber speech on SOURCE` or the `/status` page. Each session in the request says its `kind`: `live` or `video`. A video session's `started_at` is the upload time yt-dlp reports (fiber's `published_at` when it has none), so its segments are timed like the upload's captions; it is sent once the session is `live`. The end of the file stops it. A box restart resumes it at its last segment's end with ffmpeg `-ss`. An operator stop before the end reports it as `error`, and fiber offers the upload again, up to 3 failures.

## Test

```sh
uv sync && uv run pytest
```

The tests need no GPU and no network.
