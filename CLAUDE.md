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
  - Sent by `sendDirect` through the WhatsApp gateway (SMS as fallback). With no gateway, only test numbers work.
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
- The app itself is **not switched over yet**: the user wants the Oppo/Realme bugs fixed first.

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

## Verify

- `npm run typecheck` (both halves).
- `cd server && npm run check`: 74 end-to-end assertions through the running API. They cover branch boundaries, the
  app sign-in, other-branch members as new, and day passes at the desk. The check resets and cleans up after itself.
- `npm run seed` only fills what's missing on an existing database.
- Look at UI changes in the browser (the user is usually signed in as the owner at :5173).
