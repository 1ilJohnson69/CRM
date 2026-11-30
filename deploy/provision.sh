#!/usr/bin/env bash
# First-time setup of the server from this Mac: uploads the Caddy and systemd files, then runs setup-server.sh.
#   deploy/provision.sh ubuntu@<server> crm.example.in you@example.com
set -euo pipefail
HOST="${1:?ssh target, e.g. ubuntu@13.233.x.x}"; DOMAIN="${2:?domain}"; EMAIL="${3:?email}"
KEY="${DEPLOY_KEY:-$HOME/.ssh/lyftgo_crm}"
cd "$(dirname "$0")"
scp -i "$KEY" -o StrictHostKeyChecking=accept-new Caddyfile.template lyftgo-crm.service supabase-ca.crt backup.sh lyftgo-backup.service lyftgo-backup.timer "$HOST:/tmp/"
ssh -i "$KEY" "$HOST" "sudo bash -s -- '$DOMAIN' '$EMAIL'" < setup-server.sh
