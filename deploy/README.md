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

## Invitations by WhatsApp and email

Campaigns (Marketing) send WhatsApp **template** messages straight to Meta's Cloud API and email through **Amazon
SES**. Each invited member gets a personal pass to LYFT (`/i/<code>.<signature>`, scanned or typed at the front desk).
Both providers report back to `/api/webhooks/*` over HTTPS. All settings go in `/etc/lyftgo/crm.env` (see
`crm.env.example`), then restart the service. Never put a token in chat or git.

**Before connecting either provider, empty the manual outbox** (Communication › Outbox). Once a channel has a
provider, every message still queued on it goes out, including old automation reminders.

**WhatsApp (Meta):**
1. Meta business portfolio for LYFT, business verification, then a WhatsApp Business account with the new SIM's number
   (display name "LYFT").
2. In the Meta app: a system user with a permanent token (`WHATSAPP_TOKEN`); the phone number id and the WhatsApp
   Business account id; the app secret (`WHATSAPP_APP_SECRET`); any random `WHATSAPP_VERIFY_TOKEN`.
3. Webhook: callback `https://crm.<domain>/api/webhooks/whatsapp`, the same verify token, subscribed to `messages`.
4. Templates in WhatsApp Manager. An invitation is a **Marketing** template: an image header; a body with positional
   blanks such as `{{1}}` first name, `{{2}}` pass code, `{{3}}` valid until; a footer "Reply STOP to opt out"; a
   quick reply "Stop messages"; and a URL button "View my pass" to `https://crm.<domain>/i/{{1}}`. The CRM fills the
   button with each person's pass. The app's sign-in codes need an **Authentication** template with a copy-code button
   (`WHATSAPP_AUTH_TEMPLATE`).
5. In the CRM: Integrations › Sync templates, then pick the template in the campaign.
6. Set a daily limit (Integrations › Daily limits) at the number's current Meta limit; raise it as Meta does.

**Email (Amazon SES, ap-south-1):**
1. Verify the domain in SES and add its 3 DKIM CNAMEs, SPF (`v=spf1 include:amazonses.com ~all` on a custom MAIL FROM)
   and DMARC (`_dmarc` TXT, `v=DMARC1; p=none; rua=mailto:…`) to DNS.
2. Request production access (out of the sandbox).
3. An IAM user allowed only `ses:SendRawEmail` and `ses:SendEmail` gives `SES_ACCESS_KEY_ID` and
   `SES_SECRET_ACCESS_KEY`.
4. A configuration set (`SES_CONFIGURATION_SET`) with an SNS event destination for Bounce, Complaint and Delivery.
   Put the topic's ARN in `SES_SNS_TOPIC_ARNS`, restart, then subscribe `https://crm.<domain>/api/webhooks/ses` (HTTPS)
   to the topic. The CRM confirms the subscription itself.
5. Warm the domain up with the daily limit: 200 a day, then 500, then 1,000.

Check it all before real sends: `cd server && npm run check:invitations` (stand-ins for both providers), then
"Send a test to me" on the campaign.

## Sign in with Apple and Google (the app)

In `/etc/lyftgo/crm.env`, then `sudo systemctl restart lyftgo-crm`:
- `GOOGLE_CLIENT_IDS`: the app's Google OAuth client ids, comma-separated (web, iOS and Android; not secrets). Without
  them Google sign-in answers "not set up yet".
- `APPLE_AUDIENCES` defaults to `com.lyftcommunity.go`.
- For revoking Apple sign-ins when an account is deleted (Apple requires it): `APPLE_TEAM_ID` (PS9XB52JX5),
  `APPLE_KEY_ID`, and the Sign in with Apple key as `APPLE_PRIVATE_KEY_FILE=/etc/lyftgo/apple-signin.p8` (mode 600,
  owned by the service user). The key is the user's to download from the Apple Developer account and copy over.

## Backups

Supabase's free plan keeps no backups, so the server takes its own: `lyftgo-backup.timer` runs `backup.sh` nightly at
02:30 India time, a `pg_dump` of the CRM's schema (`public`) to `/var/backups/lyftgo/` (14 nights kept) and, with
`BACKUP_BUCKET` set in `crm.env`, a copy to that Lightsail bucket (`lyftgo-crm-backups`, Mumbai, the $1 plan; the
instance is attached under the bucket's Permissions, Resource access, so no keys are stored). `setup-server.sh`
installs it all. Run one now: `sudo systemctl start lyftgo-backup`. Restore a night:
`pg_restore --clean --if-exists --no-owner -d "$DATABASE_URL" crm-YYYY-MM-DD.dump` (with `PGSSLMODE=verify-full`
and `PGSSLROOTCERT` set as in `backup.sh`).

## Public pages

`deploy/public/` (the app's privacy policy and its account-deletion steps, linked from the app and its store
listings) is served by Caddy at `https://<domain>/privacy` and `/delete-account`; `deploy.sh` ships it with the rest.
A new page needs its path in the Caddyfile's `@pages` matcher (`Caddyfile.template`, then `/etc/caddy/Caddyfile` on
the server and `sudo systemctl reload caddy`).

## Every change after

`deploy/deploy.sh ubuntu@<ip>`

## Switching a scanner over

Attendance → Fingerprint devices → add it as **push** with its serial number (Menu → System Info → Device Info).
On the scanner: Menu → Comm. → Cloud Server Setting → Server Address `http://crm.<domain>` (domain name on, proxy
off). Its punches start arriving within a minute; the first connection uploads its whole memory, which the CRM files
as history (judged by that day's membership).
