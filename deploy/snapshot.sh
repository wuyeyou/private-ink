#!/bin/sh
# Same-disk rollback points. Immutable objects are hard-linked, not recopied.
set -eu
umask 077
cd /var/backups/private-ink
day=$(date -u +%F)
test ! -d "daily-$day" || exit 0
test "$(df -Pk . | awk 'END {print $4}')" -gt 1048576
/opt/private-ink/node /opt/private-ink/ink.cjs snapshot ".creating-$$"
mv ".creating-$$" "daily-$day"
find . -maxdepth 1 -type d -name 'daily-????-??-??' -mtime +13 -exec rm -rf -- {} +
