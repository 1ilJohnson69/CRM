#!/usr/bin/env bash
# Builds the CRM on this Mac and ships it to the server, then restarts it (migrations apply on start).
#   deploy/deploy.sh ubuntu@<server>
set -euo pipefail
HOST="${1:?ssh target, e.g. ubuntu@13.233.x.x}"
KEY="${DEPLOY_KEY:-$HOME/.ssh/lyftgo_crm}"
SSH="ssh -i $KEY -o StrictHostKeyChecking=accept-new"
cd "$(dirname "$0")/.."
npm run build
rsync -az --delete -e "$SSH" server/dist server/package.json server/package-lock.json "$HOST:/srv/lyftgo-crm/server/"
rsync -az --delete -e "$SSH" web/dist "$HOST:/srv/lyftgo-crm/web/"
# the app's public pages (privacy policy, account deletion), served by Caddy straight from disk
rsync -az --delete -e "$SSH" deploy/public/ "$HOST:/srv/lyftgo-crm/public/"
$SSH "$HOST" 'cd /srv/lyftgo-crm/server && npm ci --omit=dev --no-audit --no-fund && sudo systemctl restart lyftgo-crm && sleep 3 && systemctl is-active lyftgo-crm && curl -fsS http://127.0.0.1:4000/api/health'
echo "Deployed."
