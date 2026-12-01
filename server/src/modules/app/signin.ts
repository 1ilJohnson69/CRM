import crypto from 'node:crypto';
import { Router, type Request } from 'express';
import type { PoolClient } from 'pg';
import { z } from 'zod';
import { config } from '../../config.js';
import { limiter } from '../../lib/limits.js';
import { one, pool, query, tx, type Db } from '../../db/pool.js';
import { auth, can, branchScope } from '../../lib/auth.js';
import { audit, notify, systemAudit } from '../../lib/audit.js';
import { badRequest, conflict, forbidden, HttpError, notFound } from '../../lib/errors.js';
import { addToDate, isoDate, today, uuid } from '../../lib/http.js';
import { issueSession } from '../auth/routes.js';
import { sendDirect } from '../messaging/service.js';
import { APP_BRANCH_ONLY, memberAppAllowed } from './access.js';
import { appleRefreshToken, issueNonce, revokeApple, verifyIdToken, type Provider } from './providers.js';

/*
 * LYFT GO app sign-in, for everyone.
 *
 * Anyone signs in with a 6-digit code sent on WhatsApp (an approved authentication template). WhatsApp only, the
 * user's call (1 Dec 2026): no SMS fallback.
 * - A member of an app branch (LYFT) is offered the desk's record ("We found you"). Once they
 *   confirm it, they sign in as that member from then on and the existing /api/me routes serve them.
 * - Everyone else signs in as a guest: a user of kind 'guest', with no member record. That includes
 *   members of branches without the app (Marripalem, Simhachalam): the app treats them exactly as it
 *   treats someone new. A guest's "About you" answers become an enquiry in LYFT's pipeline, and a
 *   guest can claim one free day pass, which the front desk scans.
 *
 * Responses keep the shapes of the app's stand-ins (mobile/src/lib/auth.ts and trial.ts), so the app
 * switches over by replacing the stand-ins' bodies.
 */

// ------------------------------------------------------------------ helpers --

/** The ten digits of an Indian mobile number, or null. Accepts +91, 91, spaces and dashes. */
export function tenDigits(value: string | null | undefined) {
  const d = (value ?? '').replace(/\D/g, '');
  const ten = d.length === 12 && d.startsWith('91') ? d.slice(2) : d.length === 11 && d.startsWith('0') ? d.slice(1) : d;
  return /^[6-9]\d{9}$/.test(ten) ? ten : null;
}
const e164 = (ten: string) => `+91${ten}`;
/** SQL for the last ten digits of a stored phone, however the desk typed it. */
const TEN = (col: string) => `right(regexp_replace(COALESCE(${col}, ''), '\\D', '', 'g'), 10)`;

const codeHash = (ten: string, code: string) => crypto.createHmac('sha256', config.jwtSecret).update(`signin:${ten}:${code}`).digest('hex');
const passKey = () => crypto.createHmac('sha256', config.jwtSecret).update('lyft-go/day-pass').digest();
export const passSignature = (body: string) => crypto.createHmac('sha256', passKey()).update(body).digest('hex').slice(0, 16);
export const sameText = (a: string, b: string) => a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));

/** The single organisation this deployment serves. */
async function orgId(db: Db = pool): Promise<string> {
  const o = await one(`SELECT id FROM organizations ORDER BY created_at LIMIT 1`, [], db);
  if (!o) throw new HttpError(503, 'not_ready', 'The gym is not set up yet');
  return o.id;
}

/** The branch the app is about (LYFT): where app enquiries and day passes belong. */
export async function appBranch(org: string, db: Db = pool) {
  return one<{ id: string; name: string }>(
    `SELECT id, name FROM branches WHERE organization_id = $1 AND app_enabled AND is_active ORDER BY created_at LIMIT 1`, [org], db);
}

/** The member of an app branch with this phone, if the desk has one and their app access is on. */
async function appMemberFor(org: string, ten: string, db: Db = pool) {
  return one(
    `SELECT m.id, m.member_code, m.user_id, m.branch_id, u.full_name
       FROM members m JOIN users u ON u.id = m.user_id JOIN branches b ON b.id = m.branch_id
      WHERE m.organization_id = $1 AND b.app_enabled AND u.kind = 'member' AND u.is_active AND ${TEN('u.phone')} = $2
      ORDER BY m.created_at DESC LIMIT 1`,
    [org, ten], db);
}

/** The member of an app branch whose desk record carries one of these (verified) emails. */
async function appMemberForEmail(org: string, emails: string[], db: Db = pool) {
  if (!emails.length) return null;
  return one(
    `SELECT m.id, m.member_code, m.user_id, m.branch_id, u.full_name
       FROM members m JOIN users u ON u.id = m.user_id JOIN branches b ON b.id = m.branch_id
      WHERE m.organization_id = $1 AND b.app_enabled AND u.kind = 'member' AND u.is_active AND lower(u.email) = ANY($2)
      ORDER BY m.created_at DESC LIMIT 1`,
    [org, emails], db);
}

/**
 * The desk's record an account is offered ("We found you"): the LYFT member with its phone number, else one whose
 * email matches an email Apple or Google verified for it. Never one the person said "Not me" to.
 */
async function matchFor(userId: string, db: Db = pool) {
  const u = await one(
    `SELECT u.organization_id, u.phone, p.declined_member_id FROM users u LEFT JOIN app_profiles p ON p.user_id = u.id WHERE u.id = $1`,
    [userId], db);
  if (!u) return null;
  const ten = tenDigits(u.phone);
  const byPhone = ten ? await appMemberFor(u.organization_id, ten, db) : null;
  if (byPhone && byPhone.id !== u.declined_member_id) return byPhone;
  const emails = (await query(
    `SELECT DISTINCT lower(email) AS e FROM app_identities WHERE user_id = $1 AND email_verified AND email IS NOT NULL`, [userId], db)).map((r) => r.e);
  const byEmail = await appMemberForEmail(u.organization_id, emails, db);
  return byEmail && byEmail.id !== u.declined_member_id ? byEmail : null;
}

async function membershipOf(memberId: string, db: Db = pool) {
  return one(
    `SELECT m.member_code, u.full_name, m.join_date, cm.plan_name, cm.start_date, cm.end_date, cm.status,
            (ms.price - ms.discount) AS fee
       FROM members m JOIN users u ON u.id = m.user_id JOIN member_current_membership cm ON cm.member_id = m.id
       LEFT JOIN memberships ms ON ms.id = cm.membership_id
      WHERE m.id = $1`,
    [memberId], db);
}

type MembershipRow = NonNullable<Awaited<ReturnType<typeof membershipOf>>>;
const membershipJson = (m: MembershipRow) => ({
  memberCode: m.member_code, name: m.full_name, plan: m.plan_name ?? null,
  startsOn: m.start_date ?? null, endsOn: m.end_date ?? null, fee: m.fee == null ? undefined : Number(m.fee),
});
const matchJson = (m: MembershipRow) => ({ ...membershipJson(m), status: ['active', 'expiring_soon', 'frozen'].includes(m.status) ? 'active' : 'expired' });
/** The app's account states (lib/account.ts statusOf). */
const appStatus = (s: string) =>
  s === 'active' || s === 'frozen' ? 'member' : s === 'expiring_soon' ? 'expiring' : s === 'expired' || s === 'cancelled' ? 'expired' : 'signed-in';

const PASS_COLS = `id, branch_id, code, phone, user_id, lead_id, claimed_on, valid_until, used_at, used_at::date AS used_on, (valid_until < current_date) AS ran_out`;
export function passPayload(p: { code: string; valid_until: string }) {
  const body = `LYFT|trial|${p.code}|${p.valid_until}`;
  return `${body}|s=${passSignature(body)}`;
}
const passJson = (p: any) => ({
  id: p.code, claimedOn: p.claimed_on, validUntil: p.valid_until, ...(p.used_on ? { usedOn: p.used_on } : {}), pass: passPayload(p),
});

/** Everything the app keeps about the signed-in person (the app's Account, plus status). */
export async function accountFor(userId: string, db: Db = pool) {
  const u = await one(
    `SELECT u.id, u.kind, u.phone, u.organization_id, m.id AS member_id, m.member_code, COALESCE(b.app_enabled, false) AS app_enabled
       FROM users u LEFT JOIN members m ON m.user_id = u.id LEFT JOIN branches b ON b.id = m.branch_id
      WHERE u.id = $1`,
    [userId], db);
  if (!u) throw notFound('Account');
  const p = await one(`SELECT * FROM app_profiles WHERE user_id = $1`, [userId], db);
  const ten = tenDigits(u.phone);
  const linked = u.kind === 'member' && u.app_enabled;
  const ms = linked ? await membershipOf(u.member_id, db) : null;
  let match = null;
  if (ms) match = matchJson(ms);
  else if (!linked) {
    const found = await matchFor(userId, db);
    const fm = found ? await membershipOf(found.id, db) : null;
    if (fm) match = matchJson(fm);
  }
  const pass = ten ? await one(`SELECT ${PASS_COLS} FROM day_passes WHERE organization_id = $1 AND phone = $2`, [u.organization_id, e164(ten)], db) : null;
  const identities = await query(`SELECT id, provider, email FROM app_identities WHERE user_id = $1 ORDER BY created_at`, [userId], db);
  return {
    session: { provider: 'phone' as const, phone: ten },
    // every way into this account: its phone number (a member's is the desk's) and the Apple IDs and Google accounts added
    signIns: { phone: ten, identities: identities.map((i) => ({ id: i.id, provider: i.provider as Provider, email: i.email ?? null })) },
    consent: p?.consent_version ? { policyVersion: p.consent_version, offers: !!p.consent_offers, at: p.consented_at } : null,
    needsConsent: p?.consent_version !== config.app.policyVersion,
    about: p?.about ?? null,
    linked,
    memberCode: linked ? u.member_code : null,
    membership: ms?.plan_name ? membershipJson(ms) : null,
    memberSince: ms?.join_date ?? null,
    match,
    trial: pass ? passJson(pass) : null,
    status: linked ? appStatus(ms?.status ?? 'none') : 'signed-in',
  };
}

async function guestFor(org: string, phone: string) {
  const found = await one(
    `SELECT u.id, u.is_active, p.merged_into FROM users u LEFT JOIN app_profiles p ON p.user_id = u.id
      WHERE u.organization_id = $1 AND u.kind = 'guest' AND u.phone = $2`,
    [org, phone]);
  // a visitor account already folded into a member's (linked by email or at the desk): sign in as the member
  if (found?.merged_into) {
    const into = await one(`SELECT id FROM users WHERE id = $1 AND is_active`, [found.merged_into]);
    if (into) return into.id as string;
  }
  if (found) {
    if (!found.is_active) await pool.query(`UPDATE users SET is_active = true, updated_at = now() WHERE id = $1`, [found.id]);
    return found.id as string;
  }
  const made = await one(
    `INSERT INTO users (organization_id, kind, full_name, phone, must_change_password) VALUES ($1, 'guest', 'LYFT GO guest', $2, false)
     ON CONFLICT (organization_id, phone) WHERE kind = 'guest' DO NOTHING RETURNING id`,
    [org, phone]);
  return (made ?? (await one(`SELECT id FROM users WHERE organization_id = $1 AND kind = 'guest' AND phone = $2`, [org, phone])))!.id as string;
}

async function profileOf(c: Db, userId: string, org: string) {
  await c.query(`INSERT INTO app_profiles (user_id, organization_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`, [userId, org]);
  return (await one(`SELECT * FROM app_profiles WHERE user_id = $1 FOR UPDATE`, [userId], c))!;
}

const GOAL_WORDS: Record<string, string> = {
  'lose-fat': 'Lose fat', 'build-muscle': 'Build muscle', 'get-stronger': 'Get stronger', 'more-energy': 'More energy',
  'train-for-something': 'Train for something', recover: 'Recover and move better',
};
const TIME_WORDS: Record<string, string> = { early: 'early morning', morning: 'morning', afternoon: 'afternoon', evening: 'evening', late: 'late evening' };

/** The email Apple or Google verified for an account (not an Apple relay address), for its enquiry. */
async function contactEmail(userId: string, db: Db = pool) {
  const r = await one(
    `SELECT email FROM app_identities WHERE user_id = $1 AND email_verified AND email IS NOT NULL AND email NOT LIKE '%@privaterelay.appleid.com'
      ORDER BY created_at LIMIT 1`,
    [userId], db);
  return (r?.email as string | undefined) ?? null;
}

/**
 * A guest's enquiry in the app branch's pipeline: created once, then kept up to date. It carries their phone number,
 * or, for someone signed in with Apple or Google who hasn't added one, the email the provider verified.
 */
async function upsertLead(c: PoolClient, req: Request, org: string, ten: string | null, profile: any, about: { name?: string; goal?: string; time?: string }) {
  const branch = await appBranch(org, c);
  if (!branch) return null;
  const email = await contactEmail(profile.user_id, c);
  if (!ten && !email) return null;
  const name = about.name?.trim() || 'LYFT GO app visitor';
  const goal = about.goal ? GOAL_WORDS[about.goal] ?? null : null;
  const note = `Signed up in the LYFT GO app.${about.time ? ` Usually trains in the ${TIME_WORDS[about.time] ?? about.time}.` : ''}`;
  let lead = profile.lead_id ? await one(`SELECT id, stage FROM leads WHERE id = $1`, [profile.lead_id], c) : null;
  if (!lead && ten) {
    lead = await one(
      `SELECT id, stage FROM leads WHERE organization_id = $1 AND branch_id = $2 AND stage NOT IN ('won', 'lost') AND ${TEN('phone')} = $3
        ORDER BY created_at DESC LIMIT 1`,
      [org, branch.id, ten], c);
  }
  if (lead) {
    await c.query(
      `UPDATE leads SET full_name = $2, goal = COALESCE($3, goal), phone = COALESCE(phone, $4), email = COALESCE(email, $5), updated_at = now() WHERE id = $1`,
      [lead.id, name, goal, ten ? e164(ten) : null, email]);
  } else {
    const source = await one(`SELECT id FROM lead_sources WHERE organization_id = $1 AND name = 'LYFT GO app'`, [org], c);
    const top = await one(`SELECT COALESCE(min(position), 0) - 1 AS p FROM leads WHERE branch_id = $1 AND stage = 'new'`, [branch.id], c);
    lead = await one(
      `INSERT INTO leads (organization_id, branch_id, full_name, phone, email, source_id, goal, notes, position, marketing_opt_out)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id, stage`,
      [org, branch.id, name, ten ? e164(ten) : null, email, source?.id ?? null, goal, note, top!.p, profile.consent_offers === false], c);
    await c.query(`INSERT INTO lead_stage_history (lead_id, from_stage, to_stage, changed_by) VALUES ($1, NULL, 'new', NULL)`, [lead!.id]);
    await c.query(
      `INSERT INTO follow_ups (organization_id, branch_id, lead_id, type, purpose, due_at, notes, auto_generated)
       VALUES ($1,$2,$3,'call','sales', now() + interval '1 hour', 'First contact · signed up in the app', true)`,
      [org, branch.id, lead!.id]);
    await audit(c, req, { action: 'lead.created', entityType: 'lead', entityId: lead!.id, branchId: branch.id, summary: `New lead ${name} from the LYFT GO app` });
    await notify(c, { orgId: org, branchId: branch.id, type: 'lead.created', title: `New lead from the app: ${name}`, body: 'First call due within the hour', entityType: 'lead', entityId: lead!.id });
  }
  await c.query(`UPDATE app_profiles SET lead_id = $2, updated_at = now() WHERE user_id = $1`, [profile.user_id, lead!.id]);
  return lead!;
}

async function moveLead(c: PoolClient, leadId: string | null, to: 'trial_booked' | 'trial_completed', from: string[]) {
  if (!leadId) return;
  const lead = await one(`SELECT stage FROM leads WHERE id = $1 FOR UPDATE`, [leadId], c);
  if (!lead || !from.includes(lead.stage)) return;
  await c.query(`UPDATE leads SET stage = $2, stage_changed_at = now(), updated_at = now() WHERE id = $1`, [leadId, to]);
  await c.query(`INSERT INTO lead_stage_history (lead_id, from_stage, to_stage, changed_by) VALUES ($1,$2,$3,NULL)`, [leadId, lead.stage, to]);
}

// ---------------------------------------------------------------- sign-in --

export const appSignInRouter = Router();

// Per address, on top of the per-number limits below (stops code-pumping from one source). Generous,
// because many phones on Indian mobile networks share one public address.
const sendLimiter = limiter(10 * 60_000, 60, 'Too many codes requested from this network. Try again in {wait}.');
const verifyLimiter = limiter(10 * 60_000, 120, 'Too many attempts from this network. Try again in {wait}.');
const phoneBody = z.object({ phone: z.string().trim().min(10).max(16) });

/** Sends a sign-in code to +91 `ten` on WhatsApp, within the per-number limits. The app's SendResult shape. */
async function sendCodeTo(org: string, ten: string) {
  const row = await one(
    `SELECT EXTRACT(EPOCH FROM (locked_until - now()))::int AS lock_left,
            ARRAY(SELECT EXTRACT(EPOCH FROM (now() - t))::int FROM unnest(sent_at) t WHERE t > now() - interval '10 minutes') AS ago
       FROM app_sign_in_codes WHERE organization_id = $1 AND phone = $2`,
    [org, e164(ten)]);
  if (row?.lock_left > 0) return { ok: false, reason: 'rate-limited', retryIn: row.lock_left };
  const ago: number[] = row?.ago ?? [];
  if (ago.length && Math.min(...ago) < 30) return { ok: false, reason: 'rate-limited', retryIn: 30 - Math.min(...ago) };
  if (ago.length >= 3) return { ok: false, reason: 'rate-limited', retryIn: 600 - Math.max(...ago) };

  const test = config.app.testPhones.includes(ten);
  const code = test ? config.app.testCode : String(crypto.randomInt(0, 1_000_000)).padStart(6, '0');
  if (!test) {
    const text = `${code} is your LYFT GO sign-in code. It expires in 10 minutes. Never share it with anyone.`;
    const ref = `signin-${crypto.randomUUID()}`;
    let sent = false;
    try {
      sent = await sendDirect('whatsapp', e164(ten), text, ref, { code });
    } catch {
      throw new HttpError(502, 'send_failed', "We couldn't send the code. Try again in a minute.");
    }
    if (!sent) throw new HttpError(503, 'codes_unavailable', "Sign-in codes aren't switched on yet. Ask at the front desk.");
  }
  await pool.query(
    `INSERT INTO app_sign_in_codes (organization_id, phone, code_hash, expires_at, tries_left, sent_at)
     VALUES ($1, $2, $3, now() + interval '10 minutes', 3, ARRAY[now()])
     ON CONFLICT (organization_id, phone) DO UPDATE SET code_hash = EXCLUDED.code_hash, expires_at = EXCLUDED.expires_at, tries_left = 3,
       locked_until = NULL,
       sent_at = ARRAY(SELECT t FROM unnest(app_sign_in_codes.sent_at) t WHERE t > now() - interval '10 minutes') || now()`,
    [org, e164(ten), codeHash(ten, code)]);
  return { ok: true, resendIn: 30 };
}

/** Checks a code sent to +91 `ten`: 3 tries, then a 10-minute lock. `{ ok: true }` or the app's failure shape. */
async function checkCode(org: string, ten: string, code: string): Promise<{ ok: true } | { ok: false; reason: string; [k: string]: unknown }> {
  const phone = e164(ten);
  // The app's demo input: a test number with 000000 behaves like an expired code.
  if (config.app.testPhones.includes(ten) && code === '000000') return { ok: false, reason: 'expired' };
  const row = await one(
    `SELECT code_hash, tries_left, (expires_at < now()) AS expired, EXTRACT(EPOCH FROM (locked_until - now()))::int AS lock_left
       FROM app_sign_in_codes WHERE organization_id = $1 AND phone = $2`,
    [org, phone]);
  if (row?.lock_left > 0) return { ok: false, reason: 'locked', retryIn: row.lock_left };
  if (!row?.code_hash || row.expired) return { ok: false, reason: 'expired' };
  if (!sameText(codeHash(ten, code), row.code_hash)) {
    const left = row.tries_left - 1;
    if (left <= 0) {
      await pool.query(`UPDATE app_sign_in_codes SET code_hash = NULL, tries_left = 3, locked_until = now() + interval '10 minutes' WHERE organization_id = $1 AND phone = $2`, [org, phone]);
      return { ok: false, reason: 'locked', retryIn: 600 };
    }
    await pool.query(`UPDATE app_sign_in_codes SET tries_left = $3 WHERE organization_id = $1 AND phone = $2`, [org, phone, left]);
    return { ok: false, reason: 'wrong', triesLeft: left };
  }
  await pool.query(`UPDATE app_sign_in_codes SET code_hash = NULL, tries_left = 3 WHERE organization_id = $1 AND phone = $2`, [org, phone]);
  return { ok: true };
}

const codeBody = phoneBody.extend({ code: z.string().trim().regex(/^\d{6}$/, 'Enter the 6-digit code') });

appSignInRouter.post('/send-code', sendLimiter, async (req, res) => {
  const ten = tenDigits(phoneBody.parse(req.body).phone);
  if (!ten) throw badRequest('Enter a 10-digit mobile number');
  res.json(await sendCodeTo(await orgId(), ten));
});

appSignInRouter.post('/verify', verifyLimiter, async (req, res) => {
  const b = codeBody.parse(req.body);
  const ten = tenDigits(b.phone);
  if (!ten) throw badRequest('Enter a 10-digit mobile number');
  const org = await orgId();
  const phone = e164(ten);
  const checked = await checkCode(org, ten, b.code);
  if (!checked.ok) return res.json(checked);

  // A member who already confirmed the desk's record signs in as that member; anyone else as a guest.
  const member = await appMemberFor(org, ten);
  let userId: string | null = null;
  if (member) {
    const p = await one(`SELECT linked_at FROM app_profiles WHERE user_id = $1`, [member.user_id]);
    if (p?.linked_at) userId = member.user_id;
  }
  userId ??= await guestFor(org, phone);
  await pool.query(`UPDATE users SET last_login_at = now() WHERE id = $1`, [userId]);
  const tokens = await issueSession(userId, org, 'app', req.get('user-agent'), req.ip);
  const account = await accountFor(userId);
  res.json({ ok: true, ...tokens, needsConsent: account.needsConsent, match: account.match, about: account.about, linked: account.linked, photo: null, account });
});

// ----------------------------------------------------- Apple and Google --

const PROVIDER_NAME: Record<Provider, string> = { apple: 'Apple ID', google: 'Google account' };
const providerParam = z.enum(['apple', 'google']);
const providerBody = z.object({
  idToken: z.string().min(20).max(8000),
  // Apple: the nonce the CRM issued (GET /sign-in/nonce), passed to Apple and sent back here
  nonce: z.string().max(200).optional(),
  // Apple gives the name only the first time, to the app, not in the token
  name: z.string().trim().max(60).optional(),
  // Apple: a one-time code, traded for a refresh token so the sign-in can be revoked if the account is deleted
  authorizationCode: z.string().max(2000).optional(),
});

/** Keeps the Apple refresh token for revoking later. Best effort: sign-in never fails over it. */
async function keepAppleToken(identityId: string, code?: string) {
  if (!code) return;
  try {
    const sealed = await appleRefreshToken(code);
    if (sealed) await pool.query(`UPDATE app_identities SET apple_refresh = $2 WHERE id = $1`, [identityId, sealed]);
  } catch (e) {
    console.error('Apple token exchange failed:', (e as Error).message);
  }
}

appSignInRouter.get('/sign-in/nonce', verifyLimiter, (_req, res) => {
  res.json({ nonce: issueNonce() });
});

/**
 * Sign in with Apple or Google. Someone new becomes a visitor (a guest with no phone number yet); an Apple ID or
 * Google account seen before signs straight into its account, a member's once it has been linked. The answer has the
 * shape of /verify's, so the app's flow is the same after it: consent, then "We found you" (an email the provider
 * verified matching the desk's record) or the "About you" questions.
 */
appSignInRouter.post('/sign-in/:provider', verifyLimiter, async (req, res) => {
  const provider = providerParam.parse(req.params.provider);
  const b = providerBody.parse(req.body);
  const who = await verifyIdToken(provider, b.idToken, b.nonce);
  const org = await orgId();
  const found = await one(
    `SELECT i.id, i.user_id, u.kind, u.is_active, u.full_name FROM app_identities i JOIN users u ON u.id = i.user_id
      WHERE i.organization_id = $1 AND i.provider = $2 AND i.subject = $3`,
    [org, provider, who.subject]);
  let userId: string;
  let identityId: string;
  if (found) {
    if (!found.is_active) throw forbidden('Your app access is paused. Ask at the front desk.');
    if (found.kind === 'member' && !(await memberAppAllowed(found.user_id))) throw forbidden(APP_BRANCH_ONLY);
    userId = found.user_id;
    identityId = found.id;
    await pool.query(
      `UPDATE app_identities SET email = COALESCE($2, email), email_verified = CASE WHEN $2::text IS NULL THEN email_verified ELSE $3 END, last_used_at = now() WHERE id = $1`,
      [identityId, who.email, who.emailVerified]);
    if (b.name && found.kind === 'guest' && found.full_name === 'LYFT GO guest') {
      await pool.query(`UPDATE users SET full_name = $2, updated_at = now() WHERE id = $1`, [userId, b.name]);
    }
  } else {
    const made = await tx(async (c) => {
      const u = await one(
        `INSERT INTO users (organization_id, kind, full_name, phone, must_change_password) VALUES ($1, 'guest', $2, NULL, false) RETURNING id`,
        [org, b.name || 'LYFT GO guest'], c);
      const i = await one(
        `INSERT INTO app_identities (organization_id, user_id, provider, subject, email, email_verified) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`,
        [org, u!.id, provider, who.subject, who.email, who.emailVerified], c);
      return { userId: u!.id as string, identityId: i!.id as string };
    });
    ({ userId, identityId } = made);
  }
  if (provider === 'apple') await keepAppleToken(identityId, b.authorizationCode);
  await pool.query(`UPDATE users SET last_login_at = now() WHERE id = $1`, [userId]);
  const tokens = await issueSession(userId, org, 'app', req.get('user-agent'), req.ip);
  const account = await accountFor(userId);
  res.json({
    ok: true, ...tokens, needsConsent: account.needsConsent, match: account.match, about: account.about, linked: account.linked, photo: null,
    email: who.privateEmail ? null : who.email, account,
  });
});

// --------------------------------------------- linking at the front desk --

const linkHash = (s: string) => crypto.createHmac('sha256', config.jwtSecret).update(`app-link:${s}`).digest('hex');

/**
 * The app's side of "Link my membership" at the front desk: while its code is on screen the app asks here, with the
 * claim token it was given, whether the desk has linked it yet. Once it has, the app gets the member's session.
 */
appSignInRouter.post('/link-code/claim', verifyLimiter, async (req, res) => {
  const { claimToken } = z.object({ claimToken: z.string().min(20).max(100) }).parse(req.body);
  const row = await one(
    `SELECT user_id, organization_id, member_user_id, (linked_at IS NOT NULL AND linked_at > now() - interval '1 day') AS linked, (expires_at < now()) AS expired
       FROM app_link_codes WHERE claim_hash = $1`,
    [linkHash(claimToken)]);
  if (!row) return res.json({ linked: false, expired: true });
  if (!row.linked) return res.json({ linked: false, expired: row.expired });
  await pool.query(`DELETE FROM app_link_codes WHERE user_id = $1`, [row.user_id]);
  const tokens = await issueSession(row.member_user_id, row.organization_id, 'app', req.get('user-agent'), req.ip);
  res.json({ linked: true, ...tokens, account: await accountFor(row.member_user_id) });
});

/** The desk's side: the live code typed on a member's page. Returns the visitor account it belongs to, or null. */
export async function guestForLinkCode(org: string, code: string, db: Db = pool) {
  return one(
    `SELECT l.user_id, u.full_name FROM app_link_codes l JOIN users u ON u.id = l.user_id
      WHERE l.organization_id = $1 AND l.code_hash = $2 AND l.expires_at > now() AND l.linked_at IS NULL AND u.kind = 'guest' AND u.is_active`,
    [org, linkHash(code)], db);
}

// ---------------------------------------------------------------- account --

export const appAccountRouter = Router();

// Guests and members of app branches. Staff use the Console; members of other branches are guests.
appAccountRouter.use(async (req, _res, next) => {
  try {
    const ctx = auth(req);
    if (ctx.kind === 'staff') throw forbidden('Staff sign in to the Console');
    if (ctx.kind === 'member' && !(await memberAppAllowed(ctx.userId))) throw forbidden(APP_BRANCH_ONLY);
    next();
  } catch (err) {
    next(err);
  }
});

appAccountRouter.get('/account', async (req, res) => {
  res.json(await accountFor(auth(req).userId));
});

appAccountRouter.post('/consent', async (req, res) => {
  const { offers } = z.object({ offers: z.boolean() }).parse(req.body);
  const ctx = auth(req);
  await tx(async (c) => {
    const p = await profileOf(c, ctx.userId, ctx.orgId);
    await c.query(
      `UPDATE app_profiles SET consent_version = $2, consent_offers = $3, consented_at = now(), updated_at = now() WHERE user_id = $1`,
      [ctx.userId, config.app.policyVersion, offers]);
    if (ctx.memberId) await c.query(`UPDATE members SET marketing_opt_out = $2, updated_at = now() WHERE id = $1`, [ctx.memberId, !offers]);
    if (p.lead_id) await c.query(`UPDATE leads SET marketing_opt_out = $2, updated_at = now() WHERE id = $1`, [p.lead_id, !offers]);
  });
  res.json(await accountFor(ctx.userId));
});

const aboutSchema = z.object({
  name: z.string().trim().min(1).max(60).optional(),
  birthday: isoDate.optional(),
  occupation: z.array(z.enum(['student', 'working', 'business', 'parent', 'retired'])).max(5).optional(),
  goal: z.enum(['lose-fat', 'build-muscle', 'get-stronger', 'more-energy', 'train-for-something', 'recover']).optional(),
  time: z.enum(['early', 'morning', 'afternoon', 'evening', 'late']).optional(),
  heightCm: z.number().min(100).max(250).optional(),
  weightKg: z.number().min(25).max(350).optional(),
}).strict();

appAccountRouter.post('/about', async (req, res) => {
  const about = aboutSchema.parse(req.body);
  const ctx = auth(req);
  if (about.birthday) {
    const t = today();
    if (about.birthday > t) throw badRequest('Check the birthday');
    const age = Number(t.slice(0, 4)) - Number(about.birthday.slice(0, 4)) - (t.slice(5) < about.birthday.slice(5) ? 1 : 0);
    if (age < config.app.minAge) throw new HttpError(400, 'under_age', 'Members under 18 join at the front desk with a parent.');
  }
  await tx(async (c) => {
    const p = await profileOf(c, ctx.userId, ctx.orgId);
    if (p.consent_version !== config.app.policyVersion) throw new HttpError(409, 'consent_required', 'Accept the privacy policy first');
    const u = await one(`SELECT full_name, phone FROM users WHERE id = $1`, [ctx.userId], c);
    if (ctx.kind === 'guest' && !about.name) throw badRequest('Add your name');
    // The desk's record names a member; the app never renames them.
    const saved = { ...about, name: ctx.kind === 'member' ? u!.full_name : about.name };
    await c.query(`UPDATE app_profiles SET about = $2, updated_at = now() WHERE user_id = $1`, [ctx.userId, JSON.stringify(saved)]);
    if (ctx.kind === 'guest') {
      await c.query(`UPDATE users SET full_name = $2, updated_at = now() WHERE id = $1`, [ctx.userId, about.name]);
      await upsertLead(c, req, ctx.orgId, tenDigits(u!.phone), p, saved);
    } else if (ctx.memberId && about.birthday) {
      await c.query(`UPDATE members SET date_of_birth = COALESCE(date_of_birth, $2), updated_at = now() WHERE id = $1`, [ctx.memberId, about.birthday]);
    }
  });
  res.json(await accountFor(ctx.userId));
});

type MemberRow = { id: string; member_code: string; user_id: string; branch_id: string; full_name: string };

/**
 * A visitor account becomes a member's: what they told the app comes with them (unless the member's record already
 * has it), their Apple IDs and Google accounts now open the member's account, their enquiry is won, and the visitor
 * account closes (its sessions end). `via` says how, for the audit trail.
 */
export async function linkGuestToMember(c: PoolClient, req: Request, org: string, guestId: string, member: MemberRow, via: 'app' | 'desk') {
  const g = await profileOf(c, guestId, org);
  await profileOf(c, member.user_id, org);
  await c.query(
    `UPDATE app_profiles SET linked_at = now(), declined_member_id = NULL,
            consent_version = COALESCE(consent_version, $2), consent_offers = COALESCE(consent_offers, $3), consented_at = COALESCE(consented_at, $4),
            about = COALESCE(about, $5), updated_at = now()
      WHERE user_id = $1`,
    [member.user_id, g.consent_version, g.consent_offers, g.consented_at, g.about]);
  if (g.consent_offers != null) await c.query(`UPDATE members SET marketing_opt_out = $2 WHERE id = $1`, [member.id, !g.consent_offers]);
  await c.query(`UPDATE app_identities SET user_id = $2 WHERE user_id = $1`, [guestId, member.user_id]);
  await c.query(`UPDATE app_profiles SET merged_into = $2, updated_at = now() WHERE user_id = $1`, [guestId, member.user_id]);
  await c.query(`UPDATE users SET is_active = false, updated_at = now() WHERE id = $1`, [guestId]);
  await c.query(`UPDATE sessions SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL`, [guestId]);
  if (g.lead_id) {
    await c.query(
      `UPDATE leads SET stage = 'won', converted_member_id = $2, converted_at = now(), stage_changed_at = now(), updated_at = now()
        WHERE id = $1 AND stage NOT IN ('won', 'lost')`,
      [g.lead_id, member.id]);
  }
  await audit(c, req, {
    action: 'member.app_linked', entityType: 'member', entityId: member.id, branchId: member.branch_id,
    summary: via === 'desk'
      ? `${member.full_name} (${member.member_code})'s LYFT GO app was linked at the front desk`
      : `${member.full_name} (${member.member_code}) signed in to the LYFT GO app`,
  });
}

/** "We found you": a visitor confirms the desk's record offered to them (by phone or a verified email) and becomes that member. */
appAccountRouter.post('/link', async (req, res) => {
  const { memberCode } = z.object({ memberCode: z.string().trim().min(2).max(20) }).parse(req.body);
  const ctx = auth(req);
  if (ctx.kind === 'member') return res.json({ account: await accountFor(ctx.userId) });
  const member = await matchFor(ctx.userId);
  if (!member || member.member_code.toLowerCase() !== memberCode.toLowerCase()) throw notFound('Membership for this account');
  await tx((c) => linkGuestToMember(c, req, ctx.orgId, ctx.userId, member as MemberRow, 'app'));
  const tokens = await issueSession(member.user_id, ctx.orgId, 'app', req.get('user-agent'), req.ip);
  res.json({ ...tokens, account: await accountFor(member.user_id) });
});

/** "Not me": the desk's record offered to this account isn't this person. Stop offering it. */
appAccountRouter.post('/not-me', async (req, res) => {
  const ctx = auth(req);
  if (ctx.kind !== 'guest') throw badRequest('Already signed in as a member');
  const member = await matchFor(ctx.userId);
  await tx(async (c) => {
    await profileOf(c, ctx.userId, ctx.orgId);
    await c.query(`UPDATE app_profiles SET declined_member_id = $2, updated_at = now() WHERE user_id = $1`, [ctx.userId, member?.id ?? null]);
  });
  res.json(await accountFor(ctx.userId));
});

// ------------------------------------------- adding a phone, Apple or Google --

/**
 * Folds one visitor account into another, for when someone proves a phone number another visitor account already had
 * (they signed in by phone before, then with Google): its answers, enquiry, day pass and sign-ins move over and it
 * closes.
 */
async function foldGuest(c: PoolClient, org: string, fromId: string, intoId: string) {
  const from = await profileOf(c, fromId, org);
  await profileOf(c, intoId, org);
  await c.query(
    `UPDATE app_profiles SET consent_version = COALESCE(consent_version, $2), consent_offers = COALESCE(consent_offers, $3),
            consented_at = COALESCE(consented_at, $4), about = COALESCE(about, $5), lead_id = COALESCE(lead_id, $6),
            declined_member_id = COALESCE(declined_member_id, $7), updated_at = now()
      WHERE user_id = $1`,
    [intoId, from.consent_version, from.consent_offers, from.consented_at, from.about, from.lead_id, from.declined_member_id]);
  await c.query(`UPDATE app_identities SET user_id = $2 WHERE user_id = $1`, [fromId, intoId]);
  await c.query(`UPDATE day_passes SET user_id = $2 WHERE user_id = $1`, [fromId, intoId]);
  await c.query(`UPDATE app_profiles SET merged_into = $2, lead_id = NULL, updated_at = now() WHERE user_id = $1`, [fromId, intoId]);
  await c.query(`UPDATE users SET is_active = false, phone = NULL, updated_at = now() WHERE id = $1`, [fromId]);
  await c.query(`UPDATE sessions SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL`, [fromId]);
}

/** A visitor signed in with Apple or Google adds their phone number (for the day pass, or to find their membership). */
appAccountRouter.post('/phone/send-code', sendLimiter, async (req, res) => {
  const ctx = auth(req);
  if (ctx.kind !== 'guest') throw badRequest('Your number is the one the front desk has');
  const ten = tenDigits(phoneBody.parse(req.body).phone);
  if (!ten) throw badRequest('Enter a 10-digit mobile number');
  res.json(await sendCodeTo(ctx.orgId, ten));
});

appAccountRouter.post('/phone/verify', verifyLimiter, async (req, res) => {
  const ctx = auth(req);
  if (ctx.kind !== 'guest') throw badRequest('Your number is the one the front desk has');
  const b = codeBody.parse(req.body);
  const ten = tenDigits(b.phone);
  if (!ten) throw badRequest('Enter a 10-digit mobile number');
  const checked = await checkCode(ctx.orgId, ten, b.code);
  if (!checked.ok) return res.json(checked);
  await tx(async (c) => {
    const other = await one(`SELECT id FROM users WHERE organization_id = $1 AND kind = 'guest' AND phone = $2 AND id <> $3 FOR UPDATE`, [ctx.orgId, e164(ten), ctx.userId], c);
    if (other) await foldGuest(c, ctx.orgId, other.id, ctx.userId);
    await c.query(`UPDATE users SET phone = $2, updated_at = now() WHERE id = $1`, [ctx.userId, e164(ten)]);
    // their enquiry (made with their email) gets the number too
    await c.query(`UPDATE leads SET phone = COALESCE(phone, $2), updated_at = now() WHERE id = (SELECT lead_id FROM app_profiles WHERE user_id = $1)`, [ctx.userId, e164(ten)]);
  });
  res.json({ ok: true, account: await accountFor(ctx.userId) });
});

/** Ways to sign in: remove one, as long as another way in remains. Removing an Apple ID revokes it with Apple. */
appAccountRouter.post('/identities/remove', async (req, res) => {
  const { id } = z.object({ id: uuid }).parse(req.body);
  const ctx = auth(req);
  const row = await one(`SELECT id, apple_refresh FROM app_identities WHERE id = $1 AND user_id = $2`, [id, ctx.userId]);
  if (!row) throw notFound('Sign-in');
  const left = await one(
    `SELECT (SELECT count(*) FROM app_identities WHERE user_id = $1 AND id <> $2)::int AS others, (SELECT phone IS NOT NULL FROM users WHERE id = $1) AS phone`,
    [ctx.userId, id]);
  if (!left!.others && !left!.phone) throw conflict('Add another way to sign in first, or delete your account.');
  await pool.query(`DELETE FROM app_identities WHERE id = $1`, [id]);
  await revokeApple(row.apple_refresh);
  res.json(await accountFor(ctx.userId));
});

/** Ways to sign in: add an Apple ID or Google account to the signed-in account. */
appAccountRouter.post('/identities/:provider', verifyLimiter, async (req, res) => {
  const provider = providerParam.parse(req.params.provider);
  const b = providerBody.parse(req.body);
  const ctx = auth(req);
  const who = await verifyIdToken(provider, b.idToken, b.nonce);
  const existing = await one(`SELECT id, user_id FROM app_identities WHERE organization_id = $1 AND provider = $2 AND subject = $3`, [ctx.orgId, provider, who.subject]);
  if (existing && existing.user_id !== ctx.userId) {
    throw conflict(`This ${PROVIDER_NAME[provider]} is already used by another LYFT GO account. Sign in with it instead, or delete that account first.`);
  }
  const id = existing?.id ?? (await one(
    `INSERT INTO app_identities (organization_id, user_id, provider, subject, email, email_verified) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`,
    [ctx.orgId, ctx.userId, provider, who.subject, who.email, who.emailVerified]))!.id;
  if (provider === 'apple') await keepAppleToken(id, b.authorizationCode);
  res.json(await accountFor(ctx.userId));
});

/**
 * "Link my membership" at the front desk: a 6-digit code for 10 minutes, and a claim token only this app knows. Staff
 * type the code on the member's page (POST /api/members/:id/app-link); the app then claims the member's session.
 */
appAccountRouter.post('/link-code', async (req, res) => {
  const ctx = auth(req);
  if (ctx.kind !== 'guest') throw badRequest('Your membership is already linked');
  const claim = crypto.randomBytes(24).toString('base64url');
  let code = '';
  for (let i = 0; i < 20; i++) {
    code = String(crypto.randomInt(0, 1_000_000)).padStart(6, '0');
    const taken = await one(`SELECT 1 FROM app_link_codes WHERE organization_id = $1 AND code_hash = $2 AND expires_at > now() AND user_id <> $3`, [ctx.orgId, linkHash(code), ctx.userId]);
    if (!taken) break;
  }
  await pool.query(
    `INSERT INTO app_link_codes (user_id, organization_id, code_hash, claim_hash, expires_at) VALUES ($1,$2,$3,$4, now() + interval '10 minutes')
     ON CONFLICT (user_id) DO UPDATE SET code_hash = EXCLUDED.code_hash, claim_hash = EXCLUDED.claim_hash, expires_at = EXCLUDED.expires_at,
       member_user_id = NULL, linked_at = NULL, created_at = now()`,
    [ctx.userId, ctx.orgId, linkHash(code), linkHash(claim)]);
  res.json({ code, claimToken: claim, expiresIn: 600 });
});

const REMOVED = 'Details removed: the person deleted their LYFT GO account';

/**
 * A visitor's app account, gone: the login and its sessions (cascade), consent and "About you" (app_profiles,
 * cascade), and the enquiry the app made for them with everything hanging off it (calls, follow-ups, notes). A
 * desk's own enquiry the app attached to stays, and so does the day pass, unlinked: its code and number keep the
 * free visit to one per phone. Names in the staff's notifications and the audit trail about them are removed.
 */
async function removeGuest(c: PoolClient, userId: string) {
  const g = await one(
    `SELECT u.phone, p.lead_id FROM users u LEFT JOIN app_profiles p ON p.user_id = u.id WHERE u.id = $1 AND u.kind = 'guest' FOR UPDATE OF u`,
    [userId], c);
  if (!g) return;
  if (g.lead_id) {
    const lead = await one(
      `SELECT l.id FROM leads l JOIN lead_sources s ON s.id = l.source_id WHERE l.id = $1 AND s.name = 'LYFT GO app' AND l.stage <> 'won'`,
      [g.lead_id], c);
    if (lead) {
      await c.query(`DELETE FROM notifications WHERE entity_type = 'lead' AND entity_id = $1`, [lead.id]);
      await c.query(`UPDATE audit_logs SET summary = $2, before = NULL, after = NULL WHERE entity_id = $1`, [lead.id, REMOVED]);
      await c.query(`DELETE FROM leads WHERE id = $1`, [lead.id]);
    }
  }
  const passes = await query(`UPDATE day_passes SET user_id = NULL WHERE user_id = $1 RETURNING id`, [userId], c);
  if (passes.length) await c.query(`UPDATE audit_logs SET summary = $2, before = NULL, after = NULL WHERE entity_id = ANY($1)`, [passes.map((p) => p.id), REMOVED]);
  if (g.phone) await c.query(`DELETE FROM app_sign_in_codes WHERE phone = $1`, [g.phone]);
  await c.query(`UPDATE audit_logs SET actor_id = NULL WHERE actor_id = $1`, [userId]);
  await c.query(`DELETE FROM users WHERE id = $1`, [userId]);
}

/**
 * "Delete my account" (both stores require it inside the app). A visitor's account goes entirely (removeGuest). A
 * member's app account goes (login, sessions, consent, "About you", app notifications, and the visitor account they
 * started with), and they're opted out of offers; their membership, payments and visits stay, as the desk's record
 * (invoices are kept by law). Signing in again later starts over, at "We found you" for a member.
 */
appAccountRouter.post('/delete-account', async (req, res) => {
  const ctx = auth(req);
  // Apple sign-ins to revoke once the deletion has gone through (Apple requires it)
  let apple: string[] = [];
  await tx(async (c) => {
    const u = await one(`SELECT id, kind, full_name FROM users WHERE id = $1 FOR UPDATE`, [ctx.userId], c);
    if (!u) throw notFound('Account');
    const merged = await query(`SELECT user_id FROM app_profiles WHERE merged_into = $1`, [u.id], c);
    apple = (await query(
      `SELECT apple_refresh FROM app_identities WHERE (user_id = $1 OR user_id = ANY($2)) AND apple_refresh IS NOT NULL`,
      [u.id, merged.map((g) => g.user_id)], c)).map((r) => r.apple_refresh);
    for (const g of merged) await removeGuest(c, g.user_id);
    if (u.kind === 'member') {
      const m = await one(`SELECT id, member_code, branch_id FROM members WHERE user_id = $1`, [u.id], c);
      await c.query(`DELETE FROM app_identities WHERE user_id = $1`, [u.id]);
      await c.query(`DELETE FROM app_link_codes WHERE member_user_id = $1`, [u.id]);
      await c.query(`DELETE FROM app_profiles WHERE user_id = $1`, [u.id]);
      await c.query(`DELETE FROM sessions WHERE user_id = $1 AND client = 'app'`, [u.id]);
      await c.query(`DELETE FROM notifications WHERE recipient_id = $1 AND audience = 'member'`, [u.id]);
      if (m) await c.query(`UPDATE members SET marketing_opt_out = true, updated_at = now() WHERE id = $1`, [m.id]);
      await audit(c, req, {
        action: 'member.app_deleted', entityType: 'member', entityId: m?.id, branchId: m?.branch_id,
        summary: `${u.full_name}${m ? ` (${m.member_code})` : ''} deleted their LYFT GO app account`,
      });
    } else {
      await removeGuest(c, u.id);
      await systemAudit(c, ctx.orgId, { action: 'app.account_deleted', entityType: 'app_account', summary: 'A LYFT GO app visitor deleted their account' });
    }
  });
  for (const t of apple) await revokeApple(t);
  res.status(204).end();
});

/** Claim the free day pass: one visit, valid 7 days, one per phone number ever. Not for members. */
appAccountRouter.post('/day-pass', async (req, res) => {
  const ctx = auth(req);
  const u = await one(`SELECT phone, full_name FROM users WHERE id = $1`, [ctx.userId]);
  const ten = tenDigits(u?.phone);
  // one free visit per phone number: someone signed in with Apple or Google adds theirs first
  if (!ten) return res.json({ ok: false, reason: 'needs-phone' });
  if (ctx.kind === 'member' || (await appMemberFor(ctx.orgId, ten))) return res.json({ ok: false, reason: 'member' });
  const result = await tx(async (c) => {
    const existing = await one(`SELECT ${PASS_COLS} FROM day_passes WHERE organization_id = $1 AND phone = $2 FOR UPDATE`, [ctx.orgId, e164(ten)], c);
    if (existing) {
      if (existing.used_at || existing.ran_out) return { ok: false, reason: 'already-used', usedOn: existing.used_on ?? null, validUntil: existing.valid_until };
      return { ok: true, trial: passJson(existing) };
    }
    const branch = await appBranch(ctx.orgId, c);
    if (!branch) throw new HttpError(503, 'not_ready', 'Day passes are not available yet');
    const p = await profileOf(c, ctx.userId, ctx.orgId);
    if (p.consent_version !== config.app.policyVersion) throw new HttpError(409, 'consent_required', 'Accept the privacy policy first');
    const lead = await upsertLead(c, req, ctx.orgId, ten, p, p.about ?? { name: u!.full_name === 'LYFT GO guest' ? undefined : u!.full_name });
    await moveLead(c, lead?.id ?? null, 'trial_booked', ['new', 'contacted', 'interested']);
    const claimed = today();
    const until = addToDate(claimed, 'day', config.app.dayPassDays - 1);
    let pass = null;
    for (let i = 0; i < 25 && !pass; i++) {
      const code = `T-${i < 20 ? crypto.randomInt(1000, 10000) : crypto.randomInt(10000, 100000)}`;
      pass = await one(
        `INSERT INTO day_passes (organization_id, branch_id, code, phone, user_id, lead_id, claimed_on, valid_until)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT (organization_id, code) DO NOTHING RETURNING ${PASS_COLS}`,
        [ctx.orgId, branch.id, code, e164(ten), ctx.userId, lead?.id ?? null, claimed, until], c);
    }
    if (!pass) throw new HttpError(503, 'busy', 'Try again in a moment');
    await notify(c, {
      orgId: ctx.orgId, branchId: branch.id, type: 'day_pass.claimed', title: `Day pass claimed: ${(p.about?.name as string) ?? 'app visitor'}`,
      body: `${pass.code} · valid until ${pass.valid_until}`, entityType: 'lead', entityId: lead?.id,
    });
    return { ok: true, trial: passJson(pass) };
  });
  res.json(result);
});

// -------------------------------------------------- the front desk's side --

export const dayPassesRouter = Router();

const passState = (p: any) => (p.used_at ? 'used' : p.ran_out ? 'expired' : p.claimed_on > today() ? 'not-yet' : 'valid');
// An invitation pass (source 'invitation') belongs to a member of another branch or a former member, and carries the
// campaign that sent it and its offer, so the desk can greet them and honour it.
const DESK_PASS = `SELECT dp.id, dp.branch_id, dp.code, dp.phone, dp.claimed_on, dp.valid_until, dp.used_at, dp.used_at::date AS used_on,
         (dp.valid_until < current_date) AS ran_out, dp.lead_id, COALESCE(l.full_name, u.full_name, iu.full_name) AS name, b.name AS branch_name,
         ub.full_name AS used_by_name, dp.source, cp.name AS campaign_name, cp.offer_code, cp.offer_valid_until,
         im.member_code, ib.name AS member_branch
    FROM day_passes dp JOIN branches b ON b.id = dp.branch_id
    LEFT JOIN leads l ON l.id = dp.lead_id LEFT JOIN users u ON u.id = dp.user_id LEFT JOIN users ub ON ub.id = dp.used_by
    LEFT JOIN members im ON im.id = dp.member_id LEFT JOIN users iu ON iu.id = im.user_id LEFT JOIN branches ib ON ib.id = im.branch_id
    LEFT JOIN campaigns cp ON cp.id = dp.campaign_id`;
const deskJson = (p: any) => ({ ...p, state: passState(p) });

dayPassesRouter.get('/', can('attendance.read'), async (req, res) => {
  const q = z.object({ state: z.enum(['valid', 'used', 'expired', 'all']).default('all') }).parse(req.query);
  const rows = await query(`${DESK_PASS} WHERE dp.organization_id = $1 AND dp.branch_id = ANY($2) ORDER BY dp.claimed_on DESC, dp.created_at DESC LIMIT 200`,
    [auth(req).orgId, branchScope(req)]);
  const all = rows.map(deskJson);
  res.json(q.state === 'all' ? all : all.filter((p) => p.state === q.state));
});

/** Read a scanned or typed pass: `LYFT|trial|T-4821|2026-11-18|s=…`, or just `T-4821` (an invitation's: `I-48213`). */
dayPassesRouter.post('/check', can('attendance.checkin'), async (req, res) => {
  const raw = z.object({ code: z.string().trim().min(3).max(200) }).parse(req.body).code;
  let code: string;
  let genuine = true;
  if (raw.startsWith('LYFT|trial|')) {
    const parts = raw.split('|');
    const body = parts.slice(0, 4).join('|');
    const sig = parts[4]?.startsWith('s=') ? parts[4].slice(2) : '';
    code = parts[2] ?? '';
    genuine = parts.length === 5 && sig.length === 16 && sameText(sig, passSignature(body));
    if (!genuine) return res.json({ genuine: false, pass: null });
    const p = await one(`${DESK_PASS} WHERE dp.organization_id = $1 AND dp.code = $2`, [auth(req).orgId, code]);
    if (!p || p.valid_until !== parts[3] || !auth(req).branchIds.includes(p.branch_id)) return res.json({ genuine: false, pass: null });
    return res.json({ genuine: true, pass: deskJson(p) });
  }
  const m = raw.toUpperCase().replace(/\s/g, '').match(/^([TI])-?(\d{4,5})$/);
  if (!m) throw badRequest('That isn’t a day pass code');
  code = `${m[1]}-${m[2]}`;
  const p = await one(`${DESK_PASS} WHERE dp.organization_id = $1 AND dp.code = $2`, [auth(req).orgId, code]);
  // A pass from another branch is invisible here, the same as a pass that doesn't exist.
  if (!p || !auth(req).branchIds.includes(p.branch_id)) throw notFound('Day pass');
  res.json({ genuine: true, pass: deskJson(p) });
});

dayPassesRouter.post('/:id/use', can('attendance.checkin'), async (req, res) => {
  const id = uuid.parse(req.params.id);
  const pass = await tx(async (c) => {
    const p = await one(`${DESK_PASS} WHERE dp.id = $1 AND dp.organization_id = $2 FOR UPDATE OF dp`, [id, auth(req).orgId], c);
    if (!p || !auth(req).branchIds.includes(p.branch_id)) throw notFound('Day pass');
    if (p.used_at) throw conflict(`This pass was used on ${p.used_on}`);
    if (p.ran_out) throw conflict(`This pass ran out on ${p.valid_until}`);
    await c.query(`UPDATE day_passes SET used_at = now(), used_by = $2 WHERE id = $1`, [id, auth(req).userId]);
    await moveLead(c, p.lead_id, 'trial_completed', ['new', 'contacted', 'interested', 'trial_booked']);
    await audit(c, req, { action: 'day_pass.used', entityType: 'day_pass', entityId: id, branchId: p.branch_id, summary: `Day pass ${p.code} used by ${p.name}` });
    return one(`${DESK_PASS} WHERE dp.id = $1`, [id], c);
  });
  res.json(deskJson(pass));
});
