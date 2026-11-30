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
mkdir -p /srv/lyftgo-crm/server /srv/lyftgo-crm/web /srv/lyftgo-crm/uploads /srv/lyftgo-crm/public /etc/lyftgo
chown lyftgo:lyftgo /srv/lyftgo-crm
chown -R lyftgo:lyftgo /srv/lyftgo-crm/uploads
# the code and public pages belong to the login that deploys them (deploy.sh, as ubuntu) and are read by the service's
# group; owned by lyftgo, a re-run of this script made every later deploy fail ("failed to set times")
chown -R ubuntu:lyftgo /srv/lyftgo-crm/server /srv/lyftgo-crm/web /srv/lyftgo-crm/public
chmod 750 /srv/lyftgo-crm/uploads
[ -f /etc/lyftgo/crm.env ] || { echo "Create /etc/lyftgo/crm.env (see deploy/crm.env.example) before starting the CRM."; }
chown root:lyftgo /etc/lyftgo; chmod 750 /etc/lyftgo
# Supabase's root certificate (public): the CRM checks the database's identity against it (DATABASE_CA)
install -m 644 -o root -g lyftgo /tmp/supabase-ca.crt /etc/lyftgo/supabase-ca.crt

# where deploy.sh lands the build (the ubuntu login uploads; the service runs as lyftgo)
usermod -aG lyftgo ubuntu || true
chmod -R g+w /srv/lyftgo-crm/server /srv/lyftgo-crm/web /srv/lyftgo-crm/public
# Caddy (its own user) serves the public pages: it may pass through the CRM's folder and read only that one
chmod o+x /srv/lyftgo-crm; chmod 775 /srv/lyftgo-crm/public

sed -e "s/__DOMAIN__/${DOMAIN}/g" -e "s/__ACME_EMAIL__/${EMAIL}/g" /tmp/Caddyfile.template > /etc/caddy/Caddyfile
cp /tmp/lyftgo-crm.service /etc/systemd/system/lyftgo-crm.service
systemctl daemon-reload
systemctl enable lyftgo-crm caddy

# Nightly database backup (backup.sh): pg_dump 17 (Supabase runs PostgreSQL 17) and the AWS tool for the copy to the
# Lightsail bucket named by BACKUP_BUCKET in crm.env (the bucket reaches the server through its resource access)
if ! command -v pg_dump >/dev/null || ! pg_dump --version | grep -q ' 17\.'; then
  apt-get install -y postgresql-common && /usr/share/postgresql-common/pgdg/apt.postgresql.org.sh -y && apt-get install -y postgresql-client-17
fi
command -v aws >/dev/null || [ -x /snap/bin/aws ] || snap install aws-cli --classic
install -m 750 /tmp/backup.sh /usr/local/bin/lyftgo-backup
install -m 644 /tmp/lyftgo-backup.service /tmp/lyftgo-backup.timer /etc/systemd/system/
systemctl daemon-reload
systemctl enable --now lyftgo-backup.timer
systemctl reload caddy || systemctl restart caddy

ufw allow OpenSSH && ufw allow 80/tcp && ufw allow 443/tcp && ufw --force enable
dpkg-reconfigure -f noninteractive unattended-upgrades
echo "Server ready for ${DOMAIN}."
