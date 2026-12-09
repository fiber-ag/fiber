#!/usr/bin/env bash
# Runs Fiber 24/7 on an Arch (Omarchy) machine and serves it at a public domain through a Cloudflare Tunnel.
# fiber-deploy.timer then deploys every push to origin/main (deploy.sh).
# Usage, from the repo root on that machine:  ops/omarchy/setup.sh fiber.example.com
# Needs: .env at the repo root (copied as is; its DATABASE_URL is overridden with the local DB),
# and the domain's zone on your Cloudflare account. Safe to re-run: every step skips what is already done.
set -euo pipefail
DOMAIN=${1:?usage: ops/omarchy/setup.sh <domain, e.g. fiber.example.com>}
ROOT=$(cd "$(dirname "$0")/../.." && pwd)
cd "$ROOT"
# The local DB below; set here (and in fiber.service) so it wins over whatever DATABASE_URL .env carries.
export DATABASE_URL=postgres:///fiber?host=/run/postgresql
[ -f .env ] || { echo "no .env in $ROOT: copy it from your Mac first"; exit 1; }

echo "== packages"
# Omarchy ships mise as mise-bin, which conflicts with the mise package: install it only if missing.
sudo pacman -S --needed --noconfirm postgresql cloudflared $(command -v mise >/dev/null || echo mise)
eval "$(mise activate bash)"
mise use -g node@26 pnpm@latest
command -v claude >/dev/null || echo "note: no claude CLI; the pipeline needs ANTHROPIC_API_KEY in .env or a logged-in claude"

echo "== postgres"
if [ ! -f /var/lib/postgres/data/PG_VERSION ]; then
  sudo -u postgres initdb -D /var/lib/postgres/data --locale=C.UTF-8 --encoding=UTF8
fi
sudo systemctl enable --now postgresql
sudo -u postgres psql -tAc "select 1 from pg_roles where rolname='$USER'" | grep -q 1 || sudo -u postgres createuser --superuser "$USER"
psql -lqt | cut -d'|' -f1 | grep -qw fiber || createdb fiber

echo "== app"
pnpm install --frozen-lockfile
pnpm --dir web install --frozen-lockfile
pnpm fiber migrate
# A fresh database has no entities; seed once.
[ "$(psql -tAc 'select count(*) from entities' fiber)" != "0" ] || pnpm fiber seed
NODE_ENV=production pnpm --dir web build

echo "== services"
UNITS=~/.config/systemd/user
mkdir -p "$UNITS"
for u in fiber.service fiber-deploy.service; do sed "s|@ROOT@|$ROOT|g; s|@PATH@|$PATH|g" "ops/omarchy/$u" > "$UNITS/$u"; done
cp ops/omarchy/fiber-deploy.timer "$UNITS/"

if [ ! -f ~/.cloudflared/cert.pem ]; then
  echo "A browser opens: log in to Cloudflare and pick the zone for $DOMAIN."
  cloudflared tunnel login
fi
cloudflared tunnel list -o json | grep -q '"name":"fiber"' || cloudflared tunnel create fiber
ID=$(cloudflared tunnel list -o json | python -c 'import json,sys; print(next(t["id"] for t in json.load(sys.stdin) if t["name"]=="fiber"))')
cat > ~/.cloudflared/config.yml <<EOF
tunnel: $ID
credentials-file: $HOME/.cloudflared/$ID.json
ingress:
  - hostname: $DOMAIN
    service: http://localhost:3100
  - service: http_status:404
EOF
cloudflared tunnel route dns --overwrite-dns fiber "$DOMAIN"
cp ops/omarchy/fiber-tunnel.service "$UNITS/"

# Linger: user services start at boot and keep running after logout.
sudo loginctl enable-linger "$USER"
systemctl --user daemon-reload
systemctl --user enable --now fiber.service fiber-tunnel.service fiber-deploy.timer
systemctl --user restart fiber.service fiber-tunnel.service

echo "== check"
for i in $(seq 1 60); do curl -fsS -o /dev/null http://localhost:3100 && break; sleep 2; done
curl -fsS -o /dev/null http://localhost:3100 && echo "local ok" || echo "web not up yet: journalctl --user -u fiber -f"
echo "public: https://$DOMAIN  (DNS can take a minute)"
