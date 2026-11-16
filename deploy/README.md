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
   **Done for `lyft-go-vizag` (ref `croxadcwlvccddptqxnw`) on 15 Nov 2026**: the old Next.js Console's schema and
   test logins were cleared (the user's go-ahead), the time zone set, and every migration applied through the
   session pooler (it accepts the pool's startup time zone too). Supabase also serves `public` through its web API
   to anyone with the project's public key, as the roles `anon` and `authenticated`: migration `014` gives them
   nothing, now and for tables added later (checked: every table answers 401, the API lists nothing). On 16 Nov
   that Console's `staff-admin` Edge Function was deleted and Supabase's phone sign-in and its Send SMS hook were
   switched off (the user's go-ahead): the CRM handles the app's sign-in itself and doesn't use Supabase Auth.
2. **Server**: `deploy/provision.sh ubuntu@<ip> crm.<domain> <email>` (Node 22, Caddy, the `lyftgo` user, firewall,
   automatic security updates).
3. **Settings**: write `/etc/lyftgo/crm.env` from
   `crm.env.example` (root:lyftgo, mode 640). `JWT_SECRET`: `openssl rand -base64 48`.
4. **Deploy**: `deploy/deploy.sh ubuntu@<ip>` (builds here, ships `server/dist` + `web/dist`, installs the server's
   packages, restarts; the server applies migrations itself on start).
5. **Owner login**: `npm run bootstrap -- --owner-email <email> --owner-name "<name>" --password-file <path>` against
   the production `DATABASE_URL` (+ `DATABASE_CA`): the organisation, the three branches, roles, the CRM's defaults
   and the owner (no demo seed in production; safe to re-run). **Done 16 Nov 2026** with the user's own email as a
   test owner (`--keep-password`; the password is in `~/Downloads/LYFT GO import/crm-login.txt`); the real owner's
   email is still to come. That day the production build ran on this Mac against Supabase (certificate verified):
   sign-in, 17 pages without a console error, a member with a paid plan, a push scanner's handshake and punch
   (allowed). The test data was then wiped and the setup rebuilt clean.
6. **Data**: `npm run import:yoactiv` per branch against the production `DATABASE_URL` (see `../CLAUDE.md`).

## Every change after

`deploy/deploy.sh ubuntu@<ip>`

## Switching a scanner over

Attendance → Fingerprint devices → add it as **push** with its serial number (Menu → System Info → Device Info).
On the scanner: Menu → Comm. → Cloud Server Setting → Server Address `http://crm.<domain>` (domain name on, proxy
off). Its punches start arriving within a minute; the first connection uploads its whole memory, which the CRM files
as history (judged by that day's membership).
