# speech

Audio in, transcript events out. One WebSocket per session; see `src/speech/events.py`
for every message. Runs on the Monash box in the `diarize` conda env (GPU).

```bash
# on the box
conda activate diarize
cd ~/yt-stream/speech && pip install -e ".[dev]"
python -m speech.server                      # 127.0.0.1:8100, data under ./data
curl -s 127.0.0.1:8100/healthz
pytest -q                                    # no GPU needed

# on your machine: tunnel it, then the backend's SPEECH_URL=ws://127.0.0.1:8100/sessions works
../vps/monash.sh -N -L 8100:127.0.0.1:8100
```

## Start and stop from your machine

Run these from the repo root. On the box, `source ~/miniforge3/bin/activate diarize` is what
works in a non-interactive shell; `conda activate` needs the shell hook that only an
interactive login sets up.

Sync the package, then run `pip install -e ".[dev]"` inside the env on the box:

```bash
tar cz --exclude=.venv --exclude=data --exclude='*.egg-info' --exclude=.pytest_cache --exclude=__pycache__ speech | ../vps/monash.sh 'mkdir -p ~/yt-stream && tar xz -C ~/yt-stream'
```

```bash
# stop (the [p] keeps the pattern from matching this shell)
../vps/monash.sh 'pkill -f "[p]ython -m speech.server"'
# start (the ssh channel may stay open; timeout cuts it, the server survives)
timeout 10 ../vps/monash.sh 'cd ~/yt-stream/speech && nohup bash -c "source ~/miniforge3/bin/activate diarize && exec python -m speech.server" > server.log 2>&1 < /dev/null & disown; exit 0'
# verify, in a second call
../vps/monash.sh 'pgrep -af "[p]ython -m speech.server"; curl -s 127.0.0.1:8100/healthz; echo'
```

- Stop: a plain `pkill -f "speech.server"` also matches the `bash -c` wrapper ssh runs it in,
  so it kills its own shell; the `[p]` bracket matches the server but not the literal pattern text.
- Start: a backgrounded process keeps the ssh channel open through its inherited descriptors,
  so the output is redirected, stdin closed, the job disowned, and `timeout` cuts any wait that remains.
- Verify: run it as a separate call because the start call may be cut before the server binds.

The server imports torch before faster-whisper so ctranslate2 can find the pip-installed cuBLAS;
the `diarize` env has torch, and an env without it needs `LD_LIBRARY_PATH` pointing at
`site-packages/nvidia/cublas/lib` and `site-packages/nvidia/cudnn/lib`.

Env: `SPEECH_HOST`, `SPEECH_PORT`, `SPEECH_DATA`, `SPEECH_MODEL` (default `large-v2`, which keeps more of what is said than `large-v3` and does not drift into capitals;
`small` is handy for a quick check), `SPEECH_DIAR_MODEL` (default
`pyannote/speaker-diarization-community-1`), `HF_HUB_OFFLINE=1`. The gated diarization
model is already in `~/.cache/huggingface` on the box, so no token is needed there. A
fresh box needs one `HF_TOKEN` download first. Every session leaves `data/<session_id>/audio.raw`
(16 kHz mono s16le) and `events.jsonl`. Replay one later with `{"file": ".../audio.raw"}`
once phase 5 teaches `FileSource` about raw input; until then point it at any file ffmpeg reads.

GPU test on the box (opt in, needs recorded audio and the `diarize` env; Task 4 Step 5):

```bash
HF_HUB_OFFLINE=1 SPEECH_GPU_AUDIO=.../audio.raw PYTHONPATH=src python -m pytest -q --durations=3 \
  tests/test_pyannote_gpu.py tests/test_diarization.py tests/test_registry.py
```

On the box this took 29.5 s for 3 minutes of audio: 18 windows, 3 speakers, a median of
1.6 s per window.
