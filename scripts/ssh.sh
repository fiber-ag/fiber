#!/usr/bin/env bash
# Shell on the AWS prod box (ssh alias fiber-aws in ~/.ssh/config), in the repo dir.
# Usage: pnpm ssh            interactive shell
#        pnpm ssh <command>  run one command there, e.g. pnpm ssh journalctl --user -u fiber -n 50
set -euo pipefail
[ $# -eq 0 ] && exec ssh -t fiber-aws 'cd ~/fiber 2>/dev/null; exec bash -l'
exec ssh fiber-aws "cd ~/fiber 2>/dev/null; $*"
