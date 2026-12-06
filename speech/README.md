# fiber-speech

fiber-speech turns a YouTube live stream into transcript segments with speaker labels and serves them over HTTP. fiber, on the Mac, pulls new segments each poll cycle and feeds them to its triage and extraction pipeline.

```
GPU host:  yt-dlp -> ffmpeg 16 kHz mono -> faster-whisper large-v3 (word timestamps)
           -> pyannote speaker-diarization-3.1 on the last 60 s -> session speaker ids S1, S2, ...
           -> SQLite, one gapless seq per session
Mac:       fiber poll -> GET /sessions/{id}/segments?after=<last seq> -> Postgres stream_segments
```

The Mac pulls, so a dropped connection or a sleeping Mac loses nothing: the next poll resumes from its cursor.

## Assumptions

- The host runs Linux on x86_64 with an NVIDIA GPU and a driver for CUDA 12 (535 or newer). A Windows PC runs it inside WSL2; see [Windows host](#windows-host-wsl2).
- This code has run on macOS with `--device cpu` only. The GPU path, the Docker image, the systemd unit and the WSL2 setup have not run on a GPU host yet.

## Windows host (WSL2)

Windows shortcut: after `setup-wsl.sh`, `deploy/setup-windows.ps1` in an admin PowerShell does the Windows steps below (mirrored networking, firewall, the keep-alive task, never sleep) and checks `/health`. It asks for your Windows password once, so the task runs with nobody logged on. Safe to re-run.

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

For the Mac to reach the service on the campus network, WSL must share the PC's network address. Windows 11 22H2 or newer. Create `%UserProfile%\.wslconfig` on Windows:

```ini
[wsl2]
networkingMode=mirrored
```

Then open port 8100 in both Windows firewalls, in an admin PowerShell, and run `wsl --shutdown`:

```powershell
New-NetFirewallRule -DisplayName fiber-speech -Direction Inbound -Protocol TCP -LocalPort 8100 -Action Allow
New-NetFirewallHyperVRule -Name fiber-speech -DisplayName fiber-speech -Direction Inbound -VMCreatorId '{40E0AC32-46A5-438A-A0B2-2B479E8F2E90}' -Protocol TCP -LocalPorts 8100
```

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
printf 'SPEECH_TOKEN=%s\nHF_TOKEN=%s\n' "$(openssl rand -hex 32)" "hf_..." > ~/.config/fiber-speech.env
```

Use the same `SPEECH_TOKEN` in fiber's `.env` on the Mac.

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
| `--host` | `$SPEECH_HOST` or `127.0.0.1` | `0.0.0.0` to serve the campus network |
| `--port` | `8100` | |

The service refuses to start without `SPEECH_TOKEN`. Every endpoint except `GET /health` needs `Authorization: Bearer $SPEECH_TOKEN`.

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
  --env-file ~/.config/fiber-speech.env -v fiber-speech:/data -p 127.0.0.1:8100:8100 fiber-speech
```

The image needs the NVIDIA Container Toolkit. Models and the SQLite file live in the `fiber-speech` volume.

## Reach it from the Mac

The Mac and the PC are on the same campus network. Add `SPEECH_HOST=0.0.0.0` to `~/.config/fiber-speech.env` so the service listens on the network, not only on localhost. Find the PC's address with `ipconfig` in PowerShell (IPv4 Address of the active adapter), and set it in fiber's `.env` on the Mac:

```
SPEECH_URL=http://<pc ip>:8100
```

Campus DHCP can change that address; update `SPEECH_URL` when it does. The connection is plain HTTP, so the bearer token crosses the campus network unencrypted, and anyone on that network can reach `/health`. Every other endpoint needs the token.

## Verify

```sh
curl http://127.0.0.1:8100/health
```

```json
{"device":"cuda","cuda":true,"models":{"asr":"faster-whisper large-v3 float16","diarization":"pyannote/speaker-diarization-3.1"},"active_sessions":0}
```

`"cuda": false` on the GPU host means faster-whisper cannot see the GPU. Check `nvidia-smi` and the driver version.

## Capacity

All sessions share one GPU. Each chunk logs `RTF`: the GPU seconds the chunk took per second of audio. Time spent waiting for other sessions is not counted. `/health` reports the mean over the last 20 chunks as `rtf`, and `capacity` as `0.8 / rtf` rounded down.

A new session is admitted only while the running sessions plus the new one, times `rtf`, stay at or under 0.8. Otherwise `POST /sessions` returns `503`. Until a chunk has been measured, only one session runs. `pnpm fiber stream status` prints these numbers. If `lag` in the log keeps growing with one session, the profile is too heavy for the GPU. Move one step down the profile table.

## API

| Request | Response |
|---|---|
| `POST /sessions {"url": "...", "start": "live_edge"}` | `{"id"}`. `url` is a watch URL or a channel's `/live` page. A second POST for a broadcast with a live session returns that session. `400` if nothing is live there. `503` if the GPU is full. |
| `GET /sessions/{id}` | `{id, url, video_id, status, error, started_at, last_seq, model, diarization}`. `status` is `starting`, `live`, `stopped` or `error`. |
| `GET /sessions/{id}/segments?after=<seq>&limit=500` | `[{seq, t0, t1, text, speaker}]`, oldest first. `t0` and `t1` are seconds since `started_at`. |
| `POST /sessions/{id}/stop` | the session. It reads `stopped` once the last chunk is written. |
| `GET /health` | `{device, cuda, models, profile, active_sessions, rtf, capacity}`. No token needed. |

## Test

```sh
uv sync && uv run pytest
```

The tests need no GPU and no network.
