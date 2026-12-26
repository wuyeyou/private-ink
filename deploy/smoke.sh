#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
remote=${1:?Usage: supply an explicit SSH destination such as root@sync.example.org}
unit=ink-probe-$RANDOM-$$
probe=tests/$unit.test.ts
ssh "$remote" "systemd-run --unit=$unit --property=StateDirectory=$unit --property=RuntimeMaxSec=120 --uid=private-ink --setenv=INK_DIR=/var/lib/$unit --setenv=INK_PORT=18732 /bin/sh -c '/opt/private-ink/node /opt/private-ink/ink.cjs init >/dev/null && exec /opt/private-ink/node /opt/private-ink/ink.cjs serve'"
ssh -NT -o ExitOnForwardFailure=yes -L 127.0.0.1:18732:127.0.0.1:18732 "$remote" &
tunnel=$!
trap 'kill "$tunnel" || true; rm -f "$probe"; ssh "$remote" "systemctl stop $unit; rm -rf /var/lib/$unit"' EXIT
sleep 1
SMOKE_KEY=$(ssh "$remote" "systemctl is-active -q $unit && INK_DIR=/var/lib/$unit private-ink reset-key")
test -n "$SMOKE_KEY"
cp tests/cloud-smoke.ts "$probe"
SMOKE_KEY="$SMOKE_KEY" node_modules/.bin/vitest run "$probe"
ssh "$remote" "INK_DIR=/var/lib/$unit private-ink verify"
