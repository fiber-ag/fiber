#!/usr/bin/env bash
# Installs every package set in the repo from its lockfile: the pipeline (root), the web app, and the speech service.
# Usage, from anywhere:  scripts/install.sh          NO_SPEECH=1 scripts/install.sh skips speech (torch is ~2 GB).
# Safe to re-run. System tools (Postgres, ffmpeg, the claude CLI) are not installed here; see README.md.
set -euo pipefail
cd "$(dirname "$0")/.."

need() { command -v "$1" >/dev/null || { echo "missing $1: $2"; exit 1; }; }
need node "install Node 26"
need pnpm "corepack enable, or brew install pnpm"

echo "== pipeline"
pnpm install --frozen-lockfile
echo "== web"
pnpm --dir web install --frozen-lockfile

if [ -n "${NO_SPEECH:-}" ]; then
  echo "== speech: skipped (NO_SPEECH)"
else
  need uv "curl -LsSf https://astral.sh/uv/install.sh | sh, or NO_SPEECH=1 to skip"
  echo "== speech"
  (cd speech && uv sync --frozen)
fi
echo "done"
