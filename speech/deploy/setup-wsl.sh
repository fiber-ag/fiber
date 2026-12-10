#!/usr/bin/env bash
# One-shot setup of fiber-speech inside WSL2 Ubuntu on a Windows + NVIDIA PC. Safe to re-run: every step
# skips what is already done. Usage:  bash deploy/setup-wsl.sh            (with speaker labels)
#                                     NO_DIARIZE=1 bash deploy/setup-wsl.sh (without; no Hugging Face token)
set -euo pipefail

SPEECH_DIR=$(cd "$(dirname "$0")/.." && pwd)
VENV=$HOME/.venvs/fiber-speech
ENV_FILE=$HOME/.config/fiber-speech.env
UNIT_DIR=$HOME/.config/systemd/user
export HF_HUB_DISABLE_XET=1   # hf-xet stalls on some networks; plain HTTPS resumes

step() { printf '\n\033[1;36m==> %s\033[0m\n' "$*"; }
die() { printf '\n\033[1;31mERROR: %s\033[0m\n' "$*" >&2; exit 1; }

step "Checking GPU and systemd"
nvidia-smi -L || die "nvidia-smi cannot see a GPU. Install/update the NVIDIA driver on Windows (not inside Ubuntu)."
if [ "$(ps -p 1 -o comm=)" != systemd ]; then
  printf '[boot]\nsystemd=true\n' | sudo tee /etc/wsl.conf >/dev/null
  die "systemd was off; turned it on. Run 'wsl --shutdown' in PowerShell, reopen Ubuntu, and run this script again."
fi

step "Installing system packages"
if command -v ffmpeg unzip git curl >/dev/null && dpkg -s python3.12-venv >/dev/null 2>&1; then
  echo "already installed"
else
  sudo apt-get update
  sudo apt-get -o DPkg::Lock::Timeout=900 install -y ffmpeg unzip git curl software-properties-common
  if ! command -v python3.12 >/dev/null; then
    sudo add-apt-repository -y ppa:deadsnakes/ppa
    sudo apt-get update
  fi
  sudo apt-get -o DPkg::Lock::Timeout=900 install -y python3.12 python3.12-venv
fi
[ -x "$HOME/.deno/bin/deno" ] || curl -fsSL https://deno.land/install.sh | sh -s -- -y

step "Linking ~/fiber-speech -> $SPEECH_DIR"
ln -sfn "$SPEECH_DIR" "$HOME/fiber-speech"

step "Installing Python packages into $VENV"
[ -x "$VENV/bin/python" ] || python3.12 -m venv "$VENV"
# /tmp is a small RAM disk in WSL; the 888 MB torch wheel does not fit there.
mkdir -p "$HOME/.cache/pip-tmp"
TMPDIR=$HOME/.cache/pip-tmp "$VENV/bin/pip" install -q -r "$SPEECH_DIR/requirements.txt"
"$VENV/bin/pip" install -q --no-deps --force-reinstall "$SPEECH_DIR"
rm -rf "$HOME/.cache/pip-tmp"
"$VENV/bin/python" -c "import torch, sys; ok = torch.cuda.is_available(); print('torch', torch.__version__, 'cuda', ok); sys.exit(0 if ok else 1)" \
  || die "torch cannot see the GPU from WSL."

step "Writing $ENV_FILE"
mkdir -p "$(dirname "$ENV_FILE")" "$HOME/.local/share/fiber-speech"
touch "$ENV_FILE" && chmod 600 "$ENV_FILE"
set_var() {  # set_var NAME VALUE: replace or append one line, never echoing the value
  grep -v "^$1=" "$ENV_FILE" > "$ENV_FILE.tmp" || true
  printf '%s=%s\n' "$1" "$2" >> "$ENV_FILE.tmp"
  mv "$ENV_FILE.tmp" "$ENV_FILE" && chmod 600 "$ENV_FILE"
}
grep -q '^SPEECH_TOKEN=.' "$ENV_FILE" || set_var SPEECH_TOKEN "$(openssl rand -hex 32)"
grep -q '^FIBER_URL=.' "$ENV_FILE" || set_var FIBER_URL "${FIBER_URL:-https://fiber.ag}"
set_var SPEECH_DB "$HOME/.local/share/fiber-speech/speech.sqlite"
if [ "${NO_DIARIZE:-0}" = 1 ]; then
  set_var SPEECH_ARGS --no-diarize
else
  # A rerun keeps the profile chosen for this machine.
  grep -q '^SPEECH_ARGS=' "$ENV_FILE" || set_var SPEECH_ARGS ""
  if ! grep -q '^HF_TOKEN=hf_' "$ENV_FILE"; then
    read -rsp "Hugging Face read token (hf_..., input hidden): " hf; echo
    hf=$(printf '%s' "$hf" | tr -d '[:space:]')
    echo "got a token of ${#hf} characters starting ${hf:0:3}"
    set_var HF_TOKEN "$hf"
  fi
fi

step "Downloading models (~3 GB the first time)"
set -a; . "$ENV_FILE"; set +a
"$VENV/bin/python" -c "from huggingface_hub import snapshot_download; snapshot_download('Systran/faster-whisper-large-v3')"
if [ "${NO_DIARIZE:-0}" != 1 ]; then
  "$VENV/bin/python" - <<'EOF' || die "Fix the Hugging Face access above, then re-run (or run with NO_DIARIZE=1)."
import os, sys
from huggingface_hub import whoami, hf_hub_download
t = os.environ["HF_TOKEN"]
try:
    print("Hugging Face user:", whoami(token=t)["name"])
except Exception as e:
    print("whoami failed:", type(e).__name__, str(e).splitlines()[0] if str(e) else "")
    sys.exit("HF_TOKEN is invalid. Make a Read token at https://huggingface.co/settings/tokens, "
             "delete the HF_TOKEN line from ~/.config/fiber-speech.env, and re-run.")
bad = []
for repo in ["pyannote/speaker-diarization-3.1", "pyannote/segmentation-3.0"]:
    try:
        hf_hub_download(repo, "config.yaml", token=t); print("OK  ", repo)
    except Exception as e:
        print("FAIL", repo, type(e).__name__); bad.append(repo)
if bad:
    sys.exit("Accept the terms on " + " and ".join(f"https://huggingface.co/{r}" for r in bad)
             + " with that user. A fine-grained token also needs 'access to public gated repos'.")
EOF
fi

step "Installing and starting the systemd service"
mkdir -p "$UNIT_DIR"
cp "$SPEECH_DIR"/deploy/fiber-speech{,-update}.service "$SPEECH_DIR/deploy/fiber-speech-update.timer" "$UNIT_DIR/"
systemctl --user daemon-reload
systemctl --user enable fiber-speech >/dev/null
systemctl --user enable --now fiber-speech-update.timer >/dev/null   # auto-pull every 5 min
started=$(date "+%Y-%m-%d %H:%M:%S")
systemctl --user restart fiber-speech
sudo loginctl enable-linger "$USER"

step "Waiting for the models to load (up to 3 min)"
for _ in $(seq 90); do
  journalctl --user -u fiber-speech --since "$started" --no-pager | grep -q 'fiber-speech pushing to' && break
  sleep 2
done
journalctl --user -u fiber-speech --since "$started" --no-pager | grep -q 'fiber-speech pushing to' \
  || { journalctl --user -u fiber-speech -n 40 --no-pager; die "service did not come up; log above."; }
cat <<EOF

$(printf '\033[1;32mfiber-speech is running.\033[0m')

It pushes to $(grep '^FIBER_URL=' "$ENV_FILE" | cut -d= -f2-)/speech/sync. On that Fiber host, add to fiber/.env:
  SPEECH_TOKEN=<run: grep SPEECH_TOKEN ~/.config/fiber-speech.env>
Until it has the same token, every push is refused (journalctl shows "sync failed: HTTP Error 401").

Still to do once on Windows, if not done yet (keep-alive task, no sleep), in an admin PowerShell:
  powershell -ExecutionPolicy Bypass -File "\\\\wsl\$\\$WSL_DISTRO_NAME$(printf '%s' "$SPEECH_DIR" | tr / '\\\\')\\deploy\\setup-windows.ps1" -Distro $WSL_DISTRO_NAME

Logs:    journalctl --user -u fiber-speech -f
Updates: pulled every 5 min (journalctl --user -u fiber-speech-update); now: bash $SPEECH_DIR/deploy/update.sh
EOF
