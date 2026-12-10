#!/usr/bin/env bash
# Deploys one commit of origin/main: pull, install, migrate, build, restart.
# Run by .github/workflows/deploy.yml over SSH, as the forced command of the CI key in
# ~/.ssh/authorized_keys, which passes the commit as SSH_ORIGINAL_COMMAND.
# By hand, from the repo root:  ops/omarchy/deploy.sh <full commit sha>
set -euo pipefail
SHA=${1:-${SSH_ORIGINAL_COMMAND:-}}
# Only a full sha: the CI key can trigger a deploy, never run anything else.
[[ $SHA =~ ^[0-9a-f]{40}$ ]] || { echo "usage: deploy.sh <full commit sha>" >&2; exit 2; }
cd "$(dirname "$0")/../.."
export CI=true DATABASE_URL=postgres:///fiber?host=/run/postgresql
export XDG_RUNTIME_DIR=${XDG_RUNTIME_DIR:-/run/user/$(id -u)}
git fetch -q origin main
git merge-base --is-ancestor "$SHA" origin/main || { echo "$SHA is not on origin/main" >&2; exit 1; }
# Refuses a dirty tree or a history that is not a fast-forward, rather than discarding anything on this machine.
# An older sha than HEAD is a no-op merge, so a late run never rolls production back.
git merge --ff-only -q "$SHA"
echo "deploying $(git log --oneline -1)"
pnpm install --frozen-lockfile
pnpm --dir web install --frozen-lockfile
pnpm fiber migrate
# One-shot for the photos cutover: copies web/public/profiles into Postgres before the new route goes live.
pnpm fiber photos import
# ponytail: builds in place, so the running site can error for the build's minute; build to a second distDir and swap if that matters.
NODE_ENV=production pnpm --dir web build
systemctl --user restart fiber.service
# Again, for any photo the old avatar process wrote during the build.
pnpm fiber photos import
echo "deployed $(git rev-parse --short HEAD)"
