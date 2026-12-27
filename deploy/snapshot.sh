#!/bin/sh
# Same-disk rollback points. Immutable objects are hard-linked, not recopied.
set -eu
umask 077
stage=setup
trap 'rc=$?; if [ "$rc" -ne 0 ]; then echo "Snapshot failed stage=$stage" >&2; fi' EXIT
cd /var/backups/private-ink
day=$(date +%F)
if test -d "daily-$day"; then
 echo "Snapshot already exists for $day; skipping"
 exit 0
fi
stage=capacity
available=$(df -Pk . | awk 'END {print $4}')
echo "Available KiB=$available"
test "$available" -gt 1048576
stage=copy-and-verify
/opt/private-ink/node /opt/private-ink/ink.cjs snapshot ".creating-$$"
stage=publish
mv -T ".creating-$$" "daily-$day"
echo "Snapshot created for $day"
stage=rotation
find . -maxdepth 1 -type d -name 'daily-????-??-??' -mtime +13 -exec rm -rf -- {} +
