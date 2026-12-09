#!/usr/bin/env bash
# Deploys origin/$BRANCH when it has moved: pull, install, migrate, build, restart. No-op when already current.
# Run by fiber-deploy.timer every few minutes; safe to run by hand: ops/omarchy/deploy.sh
set -euo pipefail
BRANCH=${FIBER_DEPLOY_BRANCH:-main}
cd "$(dirname "$0")/../.."
export CI=true DATABASE_URL=postgres:///fiber?host=/run/postgresql
# The last commit that finished a deploy, not HEAD: a failed build leaves HEAD moved, and the next pass must retry it.
DEPLOYED=.git/fiber-deployed
git fetch -q origin "$BRANCH"
TARGET=$(git rev-parse "origin/$BRANCH")
[ "$(cat "$DEPLOYED" 2>/dev/null)" = "$TARGET" ] && exit 0
# Refuses a dirty tree or a history that is not a fast-forward, rather than discarding anything on this machine.
git merge --ff-only -q "origin/$BRANCH"
echo "deploying $(git log --oneline -1)"
pnpm install --frozen-lockfile
pnpm --dir web install --frozen-lockfile
pnpm fiber migrate
# ponytail: builds in place, so the running site can error for the build's minute; build to a second distDir and swap if that matters.
NODE_ENV=production pnpm --dir web build
systemctl --user restart fiber.service
git rev-parse HEAD > "$DEPLOYED"
echo "deployed $(git rev-parse --short HEAD)"
