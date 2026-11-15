# Hosting the CRM

One small server in Mumbai runs the CRM (Node, behind Caddy); the database is Supabase (Mumbai). Chosen in Nov 2026
because the branches' eSSL fingerprint scanners push punches over plain `http://` (ADMS): Render and Railway force
HTTPS on everything, so the scanners couldn't reach the CRM there. Caddy serves HTTPS for the CRM and the member
app, and plain HTTP only for `/iclock`.

## Pieces

| | |
|---|---|
| Server | AWS Lightsail, Mumbai, Ubuntu 24.04, 2 GB, static IP; ports 22, 80, 443 open |
| Domain | `crm.<domain>`: an A record to the static IP (AAAA for its IPv6 too) |
| Database | Supabase project in Mumbai (Pro: daily backups, never pauses) |
| Files | `/srv/lyftgo-crm/{server,web,uploads}`, settings in `/etc/lyftgo/crm.env` (see `crm.env.example`) |

## First time

1. **Supabase**: an empty database (no other app's tables in `public`). In its SQL editor, once:
   `ALTER DATABASE postgres SET timezone TO 'Asia/Kolkata';` (its connection pooler can ignore the server's
   startup time zone). Download its CA certificate (Project Settings → Database → SSL configuration).
2. **Server**: `deploy/provision.sh ubuntu@<ip> crm.<domain> <email>` (Node 22, Caddy, the `lyftgo` user, firewall,
   automatic security updates).
3. **Settings**: copy the CA certificate to `/etc/lyftgo/supabase-ca.crt` and write `/etc/lyftgo/crm.env` from
   `crm.env.example` (root:lyftgo, mode 640). `JWT_SECRET`: `openssl rand -base64 48`.
4. **Deploy**: `deploy/deploy.sh ubuntu@<ip>` (builds here, ships `server/dist` + `web/dist`, installs the server's
   packages, restarts; the server applies migrations itself on start).
5. **Owner login**: create it on the server (no demo seed in production).
6. **Data**: `npm run import:yoactiv` per branch against the production `DATABASE_URL` (see `../CLAUDE.md`).

## Every change after

`deploy/deploy.sh ubuntu@<ip>`

## Switching a scanner over

Attendance → Fingerprint devices → add it as **push** with its serial number (Menu → System Info → Device Info).
On the scanner: Menu → Comm. → Cloud Server Setting → Server Address `http://crm.<domain>` (domain name on, proxy
off). Its punches start arriving within a minute; the first connection uploads its whole memory, which the CRM files
as history (judged by that day's membership).
