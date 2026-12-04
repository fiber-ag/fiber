# fiber-speech

fiber-speech turns a YouTube live stream into transcript segments with speaker labels and serves them over HTTP. fiber, on the Mac, pulls new segments each poll cycle and feeds them to its triage and extraction pipeline.

```
GPU host:  yt-dlp -> ffmpeg 16 kHz mono -> faster-whisper large-v3 (word timestamps)
           -> pyannote speaker-diarization-3.1 on the last 60 s -> session speaker ids S1, S2, ...
           -> SQLite, one gapless seq per session
Mac:       fiber poll -> GET /sessions/{id}/segments?after=<last seq> -> Postgres stream_segments
```

The Mac pulls, so a dropped tunnel or a sleeping Mac loses nothing: the next poll resumes from its cursor.

## Assumptions

- The host runs Linux on x86_64 with an NVIDIA GPU and a driver for CUDA 12 (535 or newer). A Windows PC runs it inside WSL2; see [Windows host](#windows-host-wsl2).
- This code has run on macOS with `--device cpu` only. The GPU path, the Docker image, the systemd unit and the WSL2 setup have not run on a GPU host yet.

## Windows host (WSL2)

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

Put Ubuntu on Tailscale. That reaches it through campus NAT, and Tailscale SSH replaces sshd and keys:

```sh
curl -fsSL https://tailscale.com/install.sh | sh
sudo tailscale up --ssh --hostname fiber-speech
```

The Mac (also on Tailscale) then uses `fiber-speech` as the host name in the `rsync` and `ssh` commands below.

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

## Install with uv

Copy this directory from the Mac:

```sh
rsync -a --exclude .venv --exclude 'speech.sqlite*' speech/ user@campus-pc:fiber-speech/
```

On the GPU host:

```sh
sudo apt install ffmpeg
curl -LsSf https://astral.sh/uv/install.sh | sh
curl -fsSL https://deno.land/install.sh | sh     # yt-dlp needs a JavaScript runtime; node 20+ also works
cd ~/fiber-speech && uv sync --frozen --no-dev
```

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

`deploy/run.sh` puts the cuBLAS and cuDNN libraries from the venv on `LD_LIBRARY_PATH` for faster-whisper, then starts `fiber-speech`. The first start downloads the models (about 3 GB).

| Flag | Default | |
|---|---|---|
| `--device` | `cuda` | `cpu` for a machine without a GPU |
| `--asr-model` | `large-v3` | any faster-whisper model name |
| `--compute-type` | `float16` | `int8` on CPU |
| `--no-diarize` | off | skip pyannote; no `HF_TOKEN` needed |
| `--speaker-threshold` | `0.7` | cosine similarity that keeps a speaker id across windows |
| `--diarize-window-s` | `60` | audio each diarization run sees |
| `--chunk-s` | `30` | audio per ASR call |
| `--db` | `speech.sqlite` | sessions and segments |
| `--host` | `127.0.0.1` | a Tailscale address to skip the SSH tunnel |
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

## Docker

```sh
docker build -t fiber-speech .
docker run -d --name fiber-speech --gpus all --restart unless-stopped \
  --env-file ~/.config/fiber-speech.env -v fiber-speech:/data -p 127.0.0.1:8100:8100 fiber-speech
```

The image needs the NVIDIA Container Toolkit. Models and the SQLite file live in the `fiber-speech` volume.

## Reach it from the Mac

Open an SSH tunnel and leave it running:

```sh
ssh -N -L 8100:127.0.0.1:8100 user@campus-pc
```

fiber then uses the default `SPEECH_URL=http://127.0.0.1:8100`. With Tailscale, start the service with `--host <tailscale ip>` and set `SPEECH_URL=http://<tailscale ip>:8100` instead.

## Verify

```sh
curl http://127.0.0.1:8100/health
```

```json
{"device":"cuda","cuda":true,"models":{"asr":"faster-whisper large-v3 float16","diarization":"pyannote/speaker-diarization-3.1"},"active_sessions":0}
```

`"cuda": false` on the GPU host means faster-whisper cannot see the GPU. Check `nvidia-smi` and the driver version.

## API

| Request | Response |
|---|---|
| `POST /sessions {"url": "...", "start": "live_edge"}` | `{"id"}`. A second POST for a URL with a live session returns that session. |
| `GET /sessions/{id}` | `{id, url, video_id, status, error, started_at, last_seq, model, diarization}`. `status` is `starting`, `live`, `stopped` or `error`. |
| `GET /sessions/{id}/segments?after=<seq>&limit=500` | `[{seq, t0, t1, text, speaker}]`, oldest first. `t0` and `t1` are seconds since `started_at`. |
| `POST /sessions/{id}/stop` | the session. It reads `stopped` once the last chunk is written. |
| `GET /health` | device, CUDA, loaded models, active sessions. No token needed. |

## Test

```sh
uv sync && uv run pytest
```

The tests need no GPU and no network.
