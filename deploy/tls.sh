#!/usr/bin/env bash
# Run on a dedicated Debian 13 host as root, after install.sh.
set -euo pipefail
cd "$(dirname "$0")"
ip=${1:?supply public IPv4}
[[ $ip =~ ^[0-9]+(\.[0-9]+){3}$ ]]
if ! command -v nginx >/dev/null; then
 apt-get install -y --no-install-recommends nginx
 unlink /etc/nginx/sites-enabled/default
fi
install -d /var/www/ink/.well-known/acme-challenge
echo 'server { listen 80 default_server; access_log off; location ^~ /.well-known/acme-challenge/ {root /var/www/ink;} location / {return 404;} }' >/etc/nginx/sites-enabled/private-ink-acme
nginx -t
systemctl enable --now nginx
systemctl reload nginx
venv=/opt/private-ink/certbot
if [ ! -x "$venv/bin/certbot" ]; then
 apt-get install -y --no-install-recommends python3-venv
 python3 -m venv "$venv"
 "$venv/bin/pip" install --only-binary=:all: certbot==5.12.1
fi
"$venv/bin/certbot" certonly --non-interactive --agree-tos --register-unsafely-without-email --webroot -w /var/www/ink --preferred-profile shortlived --ip-address "$ip" --keep-until-expiring
sed "s/@IP@/$ip/g" nginx.conf >/etc/nginx/sites-enabled/private-ink
nginx -t
echo "INK_URL=https://$ip/api" >/etc/private-ink.env
install -m644 ink-renew.{service,timer} /etc/systemd/system/
systemctl daemon-reload
systemctl enable --now ink-renew.timer
systemctl restart private-ink
systemctl reload nginx
