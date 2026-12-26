#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
remote=${1:?Usage: supply an explicit SSH destination such as root@sync.example.org}
npm run build:server
runtime=dist/runtime/node_modules/node-linux-x64
if [[ $(node -p "try { require('./dist/runtime/node_modules/node-linux-x64/package.json').version } catch {}") != 24.24.0 ]]; then
 npm install --prefix dist/runtime --os=linux --cpu=x64 --ignore-scripts --no-fund --no-audit node-linux-x64@24.24.0
fi
ssh "$remote" 'install -d -m755 /opt/private-ink; install -d -m700 /opt/private-ink/stage'
if ! ssh "$remote" "test \"\$(/opt/private-ink/node -v 2>/dev/null)\" = v24.24.0"; then
 tar -czC "$runtime" bin/node LICENSE | ssh "$remote" 'tar --no-same-owner -xzC /opt/private-ink/stage'
fi
scp dist/ink.cjs deploy/private-ink.service deploy/ink-snapshot.* deploy/snapshot.sh "$remote:/opt/private-ink/stage/"
ssh "$remote" 'bash -se' <<'REMOTE'
cd /opt/private-ink
if ! id private-ink >/dev/null 2>&1; then
 useradd --system --user-group --home-dir /var/lib/private-ink --shell /usr/sbin/nologin private-ink
fi
install -d -o private-ink -g private-ink -m700 /var/lib/private-ink
if test -f stage/bin/node; then
 mv stage/bin/node node
 mv stage/LICENSE NODE-LICENSE
fi
chown root:root node NODE-LICENSE
./node --check stage/ink.cjs
mv stage/ink.cjs ink.cjs
chmod 644 ink.cjs
install -m644 stage/private-ink.service /etc/systemd/system/
install -d -m700 -o private-ink -g private-ink /var/backups/private-ink
install -m644 stage/ink-snapshot.* /etc/systemd/system/
install -m644 stage/snapshot.sh /opt/private-ink/
cat >/usr/local/bin/private-ink <<'ADMIN'
#!/bin/sh
exec runuser -u private-ink -- /opt/private-ink/node /opt/private-ink/ink.cjs "$@"
ADMIN
chmod 755 /usr/local/bin/private-ink
umask 077
if ! test -e /var/lib/private-ink/ink.db; then
 private-ink init > /root/private-ink.key
fi
systemctl daemon-reload
systemctl enable private-ink
systemctl restart private-ink
systemctl enable --now ink-snapshot.timer
sleep 1
systemctl is-active private-ink
private-ink verify
REMOTE
