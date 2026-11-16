#!/usr/bin/env bash
# One-time setup of a fresh Ubuntu 24.04 server for the CRM (re-running it is safe).
#   ssh ubuntu@<server> 'sudo bash -s' -- <domain> <acme-email> < deploy/setup-server.sh
set -euo pipefail
DOMAIN="${1:?domain, e.g. crm.example.in}"
EMAIL="${2:?email for the HTTPS certificate notices}"
export DEBIAN_FRONTEND=noninteractive

apt-get update -y
apt-get install -y curl ca-certificates gnupg debian-keyring debian-archive-keyring apt-transport-https rsync ufw unattended-upgrades
# Node.js 22 LTS
if ! command -v node >/dev/null || ! node -v | grep -q '^v22'; then
  curl -fsSL https://deb.nodesource.com/setup_22.x | bash -
  apt-get install -y nodejs
fi
# Caddy (HTTPS certificates, and plain http only for the scanners)
if ! command -v caddy >/dev/null; then
  curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' | gpg --dearmor -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
  curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt' > /etc/apt/sources.list.d/caddy-stable.list
  apt-get update -y && apt-get install -y caddy
fi

id lyftgo >/dev/null 2>&1 || useradd --system --create-home --home-dir /srv/lyftgo-crm --shell /usr/sbin/nologin lyftgo
mkdir -p /srv/lyftgo-crm/server /srv/lyftgo-crm/web /srv/lyftgo-crm/uploads /etc/lyftgo
chown -R lyftgo:lyftgo /srv/lyftgo-crm
chmod 750 /srv/lyftgo-crm/uploads
[ -f /etc/lyftgo/crm.env ] || { echo "Create /etc/lyftgo/crm.env (see deploy/crm.env.example) before starting the CRM."; }
chown root:lyftgo /etc/lyftgo; chmod 750 /etc/lyftgo
# Supabase's root certificate (public): the CRM checks the database's identity against it (DATABASE_CA)
install -m 644 -o root -g lyftgo /tmp/supabase-ca.crt /etc/lyftgo/supabase-ca.crt

# where deploy.sh lands the build (the ubuntu login uploads; the service runs as lyftgo)
usermod -aG lyftgo ubuntu || true
chmod -R g+w /srv/lyftgo-crm/server /srv/lyftgo-crm/web

sed -e "s/__DOMAIN__/${DOMAIN}/g" -e "s/__ACME_EMAIL__/${EMAIL}/g" /tmp/Caddyfile.template > /etc/caddy/Caddyfile
cp /tmp/lyftgo-crm.service /etc/systemd/system/lyftgo-crm.service
systemctl daemon-reload
systemctl enable lyftgo-crm caddy
systemctl reload caddy || systemctl restart caddy

ufw allow OpenSSH && ufw allow 80/tcp && ufw allow 443/tcp && ufw --force enable
dpkg-reconfigure -f noninteractive unattended-upgrades
echo "Server ready for ${DOMAIN}."
