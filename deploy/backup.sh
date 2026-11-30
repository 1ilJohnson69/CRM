#!/usr/bin/env bash
# Nightly copy of the CRM's database (the CRM's own schema, `public`), run by lyftgo-backup.timer as root.
# Supabase's free plan keeps no backups, so this is the safety net: 14 nights kept on the server, and each night's
# copy also goes to the Lightsail bucket in BACKUP_BUCKET (in /etc/lyftgo/crm.env) once one is attached.
# Restore: pg_restore --clean --if-exists --no-owner -d "$DATABASE_URL" <file>
set -euo pipefail
set -a; . /etc/lyftgo/crm.env; set +a
export PGSSLMODE=verify-full PGSSLROOTCERT="${DATABASE_CA:-/etc/lyftgo/supabase-ca.crt}"
# the AWS tool comes as a snap (not on systemd's PATH); the bucket reaches it through the instance's resource access
export PATH="$PATH:/snap/bin" AWS_DEFAULT_REGION="${BACKUP_REGION:-ap-south-1}"
DIR=/var/backups/lyftgo
mkdir -p "$DIR"; chmod 700 "$DIR"
FILE="$DIR/crm-$(TZ=Asia/Kolkata date +%Y-%m-%d).dump"
pg_dump --format=custom --schema=public --no-owner --no-privileges --file="$FILE.part" "$DATABASE_URL"
mv "$FILE.part" "$FILE"; chmod 600 "$FILE"
find "$DIR" -name 'crm-*.dump' -mtime +14 -delete
if [ -n "${BACKUP_BUCKET:-}" ]; then
  aws s3 cp --only-show-errors "$FILE" "s3://$BACKUP_BUCKET/crm/$(basename "$FILE")"
  echo "copied to s3://$BACKUP_BUCKET/crm/"
fi
echo "backup ok: $FILE ($(du -h "$FILE" | cut -f1))"
