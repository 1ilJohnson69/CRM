# LYFT GO CRM

The staff CRM for the LYFT GO gyms, and the backend the LYFT GO member app will use. It began as the "Forge" gym
CRM (phases 1–6 in README.md) and was reworked for LYFT GO in November 2026. **This is the CRM: never build a second
one.** The member app lives in `~/Projects/lyft-go` (Expo, `mobile/`). Its `docs/HANDOFF.md` describes a "Console";
that Console is this CRM. A parallel Next.js + Supabase Console built there in Nov 2026 was dropped for this one.

Stack: Express + TypeScript + PostgreSQL (`server/`, migrations in `server/src/db/migrations`, applied on boot) and
React + Vite (`web/`). Local Postgres is Postgres.app (`/Applications/Postgres.app/Contents/Versions/latest/bin/psql
-d lyftgo_crm`). `npm run dev:server` (:4000, `tsx watch`) and `npm run dev:web` (:5173, proxies `/api`).

## The design the user chose (Nov 2026)

Frosted glass over a sky photo (light mode) or a still aurora (dark mode), navy, cream and brass, pill controls, the
LYFT bars logo, thin large numbers with dimmed decimals. From the user's four references (Finlo, Dynamics, Influo,
Ebolt). Keep it; new screens use the same components (`web/src/components/ui`) and styles (`styles/lyft.css`).

## Branches

**LYFT** (code LYF, the only branch with the app: `branches.app_enabled`), **Marripalem** (MRP, formerly
Madhavadhara) and **Simhachalam** (SMH, formerly Pendurthi). The old names appear nowhere.
- Marripalem and Simhachalam run fully in the CRM: members, renewals, payments, and active and inactive records.
- Their staff are branch-scoped. Every query filters by the caller's branches (`branchScope`, `assertBranch`), and
  the `X-Branch-Id` selector can narrow but never widen.
- **Owner-only** (the user: managers must not overstep):
  - plan and PT package prices, the loyalty rules and message templates (`requireAllBranches`, enforced in the
    routes even if a role is later granted the permission);
  - staff logins (`staff.manage` is off for branch managers);
  - editing or resetting a staff member with more access than the caller (`assertCanManageStaff`). Before this, a
    branch manager could reset the owner's password.
  - Unclaimed fingerprint scanners are shown to the owner only.
- Revenue, collections and reports stay owner-only, as decided in the redesign session.

## The member app's sign-in (`server/src/modules/app/signin.ts`)

Phone code sign-in for everyone, at `/api/app/*`. Response shapes match the app's stand-ins
(`mobile/src/lib/auth.ts`, `trial.ts`), so the app switches over by replacing their bodies.
- A LYFT member is offered the desk's record ("We found you", `/link`; "Not me", `/not-me`). Once linked they sign in
  as that member, and the older `/api/me` routes serve them.
- Everyone else signs in as a **guest** (`users.kind = 'guest'`, no member record). That includes members of
  Marripalem and Simhachalam: the app treats them as someone new (the user's rule).
  - A guest's "About you" becomes a LYFT enquiry, with source "LYFT GO app".
  - A guest can claim one free day pass: valid 7 days, one per phone ever, signed
    `LYFT|trial|T-####|validUntil|s=<hmac>`.
  - The front desk scans or types the pass (`/api/day-passes`, Front desk page). That moves the enquiry to Trial
    booked, then Trial completed.
- Codes:
  - Sent by `sendDirect` on WhatsApp only (the user's call, 1 Dec 2026: no SMS fallback), in the approved authentication
    template (`WHATSAPP_AUTH_TEMPLATE`). With WhatsApp not connected, only test numbers work.
  - Test numbers: `APP_TEST_PHONES` / `APP_TEST_CODE`. In development these are the app's demo numbers with
    `123456`.
  - Limits: 3 tries, then a 10-minute lock; one send per 30 s and 3 per 10 minutes per number.
- Demo people (`seedAppDemo`):
  - 70320 28429 Johnson LG-0412 (LYFT Annual)
  - 90000 00003 Asha LG-0501 (joined today)
  - 90000 00001 Priya LG-0388 (ended)
  - 90000 00004 Ravi (Marripalem)
  - 90000 00005 Lakshmi (Simhachalam)
  - 90000 00002 Kiran (day pass used)
- **The app is switched over** (1 Dec 2026) for sign-in, the account and the day pass; members' data still comes
  from the app's stand-ins.
- **Delete my account** (`POST /app/delete-account`, both stores require it in the app): a visitor's login, consent,
  "About you" and the enquiry the app made (with its follow-ups and notes) are deleted, and their name is taken out of
  the staff's notifications and the audit trail about it. A member's app account goes (consent, answers, app sessions,
  the visitor account they started with) and their offers turn off; the membership, payments and visits stay as the
  desk's record. A day pass stays, unlinked, so the free visit stays one per phone. Access tokens are stateless
  (15 min); the session ends with its refresh token. The public steps are `deploy/public/delete-account.html`
  (`/delete-account`, the Play Console's deletion link).
- **Sign in with Apple and Google** (Dec 2026, the user's design: Apple and Google on the iPhone, Google on Android,
  phone everywhere). `modules/app/providers.ts` checks ID tokens against Apple's and Google's published keys (no
  SDKs): issuer, the app's audiences (`APPLE_AUDIENCES`, `GOOGLE_CLIENT_IDS`), expiry, and for Apple a nonce the CRM
  issued (`GET /app/sign-in/nonce`, single use, 10 min). `app_identities` (migration 016) holds each Apple ID / Google
  account against an app account; several per account ("Ways to sign in": `/app/identities/:provider`, `/remove`, never
  the last way in).
  - `POST /app/sign-in/:provider`: someone new becomes a guest **with no phone**; an identity seen before signs into its
    account. Same answer shape as `/verify`.
  - **A membership is found three ways** (`matchFor`): the account's phone; a **verified** email (never Apple relay)
    matching the desk's `users.email`; or **at the desk**: the app's 6-digit code (`/app/link-code`, 10 min, plus a
    claim token only the app has) typed on the member's page (`POST /members/:id/app-link`, `members.credentials`,
    branch-scoped); the app then claims the member's session (`/app/link-code/claim`). `linkGuestToMember` does every
    link (identities move to the member). `/members/:id/app-unlink` undoes it (identities deleted, Apple revoked).
  - A guest adds a phone with a WhatsApp code (`/app/phone/*`); a phone already on another guest folds that guest in
    (`foldGuest`). The day pass answers `needs-phone` without one (one per number). A no-phone guest's enquiry carries
    the verified email.
  - Apple: with `APPLE_TEAM_ID`, `APPLE_KEY_ID` and the .p8 (`APPLE_PRIVATE_KEY`/`_FILE`), the one-time code is traded
    for a refresh token (sealed with the server's key) so deleting the account or unlinking **revokes it with Apple**
    (Apple's rule). Without the key, sign-in still works.
  - `npm run check:identities` (52) runs its own API on :4997 against stand-ins for both providers' keys and Apple's
    token service. The member page's App tab has the "LYFT GO app sign-in" card (link by code, unlink).

## Bringing members over from the previous software

`cd server && npm run import -- --branch Marripalem --file ~/Downloads/x.csv [--fingerprint-from-id] [--commit]`
- A dry run by default: it reports the recognised columns, active and ended counts, and every row to look at.
- `--commit` writes everything or nothing.
- Same old ID, or same phone and name: one person with several periods. A different name on a phone already used
  (families share numbers) is imported without the phone, noted.
- A phone already on record at another branch is dropped, noted (one phone per person in the whole organisation).
- `members.legacy_id` keeps the old ID; re-runs skip people already brought over.
- Unknown plan names become archived, branch-only plans.
- Keep exports out of the repo.

**From YoActiv (both branches' previous software), with the whole payment history** (`import-yoactiv.ts`):

```
cd server && npm run import:yoactiv -- --branch Marripalem --members "Export Member….xls" \
  --payments "Service Payment Mode Report….xls" … "Payments Collected Report….xls" \
  [--active "Export Member (active)….xls"] [--report ~/Downloads/marripalem-notes.txt] [--commit]
```
- **Members** come from YoActiv's member export (everyone, active and inactive; `Attendance_Id` is the fingerprint
  number). **History** comes from its payment reports, one per year: "Service Payment Mode Report" carries each
  payment's plan with start and end dates; the older "Payments Collected Report" only the plan's length, so the
  period starts on the purchase date. Payments repeated across files count once. YoActiv's files are web-page
  tables saved as `.xls`; `import-helpers.ts` reads them (shared with `import-members.ts`).
- Payers are matched to the member export by phone, then name (families share phones); a payer missing from it is
  added without a fingerprint number. Clients with no payment get a joining date estimated from the fingerprint
  numbers around theirs (YoActiv hands them out in order).
- Gym and group plans become membership periods (new, renewal, upgrade): status follows from the dates. **Each YoActiv
  bill becomes one invoice with all its instalments** (`insertImportedBill` in `member-records.ts`); YoActiv's
  receipt or bill number is the payment's `reference`. YoActiv shows an upgraded bill's new plan on every payment of
  it, so the "upgraded" top-up marks the upgrade. Personal training (incl. "personal session") is an invoice line
  with the trainer's name: PT packages need session counts YoActiv doesn't keep, so `--report` lists who has PT
  running for the desk to set up. Payments with no plan are an "other" line. "Phone pay" is UPI.
- A phone shared inside the import stays with whoever was a member most recently. **One person can be a client at
  both branches** (32 are): the second branch's record goes in without the phone, noted.
- `--active` compares with YoActiv's active list (Simhachalam, Nov 2026: 181 of 182 agree); `--report` writes every
  match, merge and difference by name. Keep it out of the repo.
- **Practice run (15 Nov 2026)** in a separate database `lyftgo_crm_practice` (migrations, then one organisation and
  the three branches): Marripalem 1,577 members, 124 running, 3,235 payments (₹1.51 cr, Aug 2020 to Nov 2026);
  Simhachalam 2,053 members, 185 running, 4,397 payments (₹1.95 cr, Jan 2021 to Nov 2026). Viewed with a second
  copy: `JOBS=off` (no reminders, automations or outgoing messages: it holds real numbers), the server on `PORT=4100`
  with `DATABASE_URL` pointing at it, and `API_URL=http://localhost:4100 npx vite --port 5174` for the web app.
- Before the real import: the real database still holds the demo seed; decide what to clear first.

## The branches' fingerprint scanners

Seen on 15 Nov 2026: **Marripalem's** is an **eSSL X2008** (serial **CUB7251900946**, platform ZMM200_TFT, Finger
VX10.0) on a network cable, **Cloud Server Setting: Server Mode ADMS, domain name on, server
`http://biometric.yoactiv.c…`, no proxy**. Simhachalam's photos are still to come. It pushes every punch
straight to YoActiv, so it switches to the CRM by adding it as a `push` scanner (its serial number) and changing that
address to the CRM's `/iclock`. The address is plain `http://`: the hosted CRM must answer `/iclock` over HTTP (or
the firmware must take HTTPS); test before switch-over day. Its Wiegand and serial (RS485) settings are for door
hardware and stay as they are. Fingerprints stay on the device: user IDs are the `Attendance_Id`s the import stores
as `biometric_id`. The practice copy took its punches end to end (registered by serial, handshake, ATTLOG: a running
member checked in, an ended one denied, an unknown number held for linking).
- **The first time a scanner reaches the CRM it uploads its whole memory** (`ATTLOGStamp=0`): months of punches from
  YoActiv's days. A punch more than `LATE_HOURS` (6) old on arrival is judged by the membership **on that day** and earns
  no loyalty points (`applyPunch`); judged by today's status, a lapsed member's old visits came out "denied" and
  every old visit fired the loyalty milestones. Punches stored while the scanner was offline take the same path.

## Invitations by WhatsApp and email (Nov 2026)

The user's plan: invite Marripalem's and Simhachalam's clients to the new LYFT gym. Active clients get one version;
inactive clients get another, with a come-back offer, sent in waves (presets `ended_1y`, `ended_1to2y`,
`ended_earlier`; the segment rule `endedMoreThanDays`).
- **WhatsApp** goes straight to Meta's Cloud API (`modules/messaging/whatsapp.ts`): template messages only.
  - Templates are synced into `whatsapp_templates`. A campaign maps each `{{n}}` to a placeholder; a template's URL
    button opens the person's pass.
  - Meta's webhook (HMAC-checked) records delivered, read and failed. A "Stop" reply sets `marketing_opt_out`.
  - A WhatsApp message without a template still needs a gateway or staff (the manual outbox).
  - Sign-in codes go in `WHATSAPP_AUTH_TEMPLATE` when it's set.
- **Email** goes through Amazon SES (`modules/messaging/email.ts`): raw MIME signed with SigV4 (no SDK), with a text
  part, an HTML part and one-click unsubscribe headers.
  - SNS reports (signature-checked, topic allow-list) record deliveries.
  - A hard bounce puts the address on `email_suppressions` (never emailed again). A complaint does that and opts the
    person out.
- **Invitation passes** (`modules/marketing/invitations.ts`): `day_passes` with `source = 'invitation'`, `I-#####`,
  one per member ever.
  - Someone whose phone already had an app day pass is skipped.
  - The pass page `/i/<code>.<sig>` (opening it counts as a click), its QR (`/i/…/qr.png`, `lib/qr-png.ts` on the
    vendored `lib/vendor/qrcode.ts`), and unsubscribe `/u/<m|l><id>.<sig>` are public, mounted before the SPA.
  - The front desk reads `I-` codes like `T-` codes and sees the campaign, its offer and the member's branch.
  - Pictures for emails live in `web/public/brand`, served at `/brand` by the API too.
- **The designed email** (`marketing/invitation-email.ts`): tables, inline styles, escaped values.
  - Campaigns: "Preview the email", and "Send a test to me" (owner's own phone and email, a sample pass `I-00000`).
  - Results: delivered, read, opened their pass, came in with the pass, opted out.
- **Daily caps** (`messaging_settings.dailyCaps`, Integrations › Daily limits): the outbox sends at most that many
  promotional messages a day per channel; the rest wait for the next day.
- `npm run check:invitations` (54 checks) runs its own API on :4998 against stand-ins for Meta and SES, on the dev
  database. It sets the demo outbox's queued sample messages aside, and cleans up after itself.
- Before connecting a provider in production, empty the manual outbox: every queued message on that channel would go
  out. Setup steps: `deploy/README.md`.

## Verify

- `npm run typecheck` (both halves).
- `cd server && npm run check`: 87 end-to-end assertions through the running API. `npm run check:invitations`: 54 more for invitations, `npm run check:identities`: 52 for Apple and Google sign-in (each starts its own API). They cover branch boundaries, the
  app sign-in, other-branch members as new, and day passes at the desk. The check resets and cleans up after itself.
- `npm run seed` only fills what's missing on an existing database.
- Look at UI changes in the browser (the user is usually signed in as the owner at :5173).
