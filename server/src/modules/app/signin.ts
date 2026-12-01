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
  else if (!linked && ten) {
    const found = await appMemberFor(u.organization_id, ten, db);
    if (found && found.id !== p?.declined_member_id) {
      const fm = await membershipOf(found.id, db);
      if (fm) match = matchJson(fm);
    }
  }
  const pass = ten ? await one(`SELECT ${PASS_COLS} FROM day_passes WHERE organization_id = $1 AND phone = $2`, [u.organization_id, e164(ten)], db) : null;
  return {
    session: { provider: 'phone' as const, phone: ten },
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
  const found = await one(`SELECT id, is_active FROM users WHERE organization_id = $1 AND kind = 'guest' AND phone = $2`, [org, phone]);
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

/** A guest's enquiry in the app branch's pipeline: created once, then kept up to date. */
async function upsertLead(c: PoolClient, req: Request, org: string, ten: string, profile: any, about: { name?: string; goal?: string; time?: string }) {
  const branch = await appBranch(org, c);
  if (!branch) return null;
  const name = about.name?.trim() || 'LYFT GO app visitor';
  const goal = about.goal ? GOAL_WORDS[about.goal] ?? null : null;
  const note = `Signed up in the LYFT GO app.${about.time ? ` Usually trains in the ${TIME_WORDS[about.time] ?? about.time}.` : ''}`;
  let lead = profile.lead_id ? await one(`SELECT id, stage FROM leads WHERE id = $1`, [profile.lead_id], c) : null;
  if (!lead) {
    lead = await one(
      `SELECT id, stage FROM leads WHERE organization_id = $1 AND branch_id = $2 AND stage NOT IN ('won', 'lost') AND ${TEN('phone')} = $3
        ORDER BY created_at DESC LIMIT 1`,
      [org, branch.id, ten], c);
  }
  if (lead) {
    await c.query(`UPDATE leads SET full_name = $2, goal = COALESCE($3, goal), updated_at = now() WHERE id = $1`, [lead.id, name, goal]);
  } else {
    const source = await one(`SELECT id FROM lead_sources WHERE organization_id = $1 AND name = 'LYFT GO app'`, [org], c);
    const top = await one(`SELECT COALESCE(min(position), 0) - 1 AS p FROM leads WHERE branch_id = $1 AND stage = 'new'`, [branch.id], c);
    lead = await one(
      `INSERT INTO leads (organization_id, branch_id, full_name, phone, source_id, goal, notes, position, marketing_opt_out)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id, stage`,
      [org, branch.id, name, e164(ten), source?.id ?? null, goal, note, top!.p, profile.consent_offers === false], c);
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

appSignInRouter.post('/send-code', sendLimiter, async (req, res) => {
  const ten = tenDigits(phoneBody.parse(req.body).phone);
  if (!ten) throw badRequest('Enter a 10-digit mobile number');
  const org = await orgId();
  const row = await one(
    `SELECT EXTRACT(EPOCH FROM (locked_until - now()))::int AS lock_left,
            ARRAY(SELECT EXTRACT(EPOCH FROM (now() - t))::int FROM unnest(sent_at) t WHERE t > now() - interval '10 minutes') AS ago
       FROM app_sign_in_codes WHERE organization_id = $1 AND phone = $2`,
    [org, e164(ten)]);
  if (row?.lock_left > 0) return res.json({ ok: false, reason: 'rate-limited', retryIn: row.lock_left });
  const ago: number[] = row?.ago ?? [];
  if (ago.length && Math.min(...ago) < 30) return res.json({ ok: false, reason: 'rate-limited', retryIn: 30 - Math.min(...ago) });
  if (ago.length >= 3) return res.json({ ok: false, reason: 'rate-limited', retryIn: 600 - Math.max(...ago) });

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
  res.json({ ok: true, resendIn: 30 });
});

appSignInRouter.post('/verify', verifyLimiter, async (req, res) => {
  const b = phoneBody.extend({ code: z.string().trim().regex(/^\d{6}$/, 'Enter the 6-digit code') }).parse(req.body);
  const ten = tenDigits(b.phone);
  if (!ten) throw badRequest('Enter a 10-digit mobile number');
  const org = await orgId();
  const phone = e164(ten);
  // The app's demo input: a test number with 000000 behaves like an expired code.
  if (config.app.testPhones.includes(ten) && b.code === '000000') return res.json({ ok: false, reason: 'expired' });
  const row = await one(
    `SELECT code_hash, tries_left, (expires_at < now()) AS expired, EXTRACT(EPOCH FROM (locked_until - now()))::int AS lock_left
       FROM app_sign_in_codes WHERE organization_id = $1 AND phone = $2`,
    [org, phone]);
  if (row?.lock_left > 0) return res.json({ ok: false, reason: 'locked', retryIn: row.lock_left });
  if (!row?.code_hash || row.expired) return res.json({ ok: false, reason: 'expired' });
  if (!sameText(codeHash(ten, b.code), row.code_hash)) {
    const left = row.tries_left - 1;
    if (left <= 0) {
      await pool.query(`UPDATE app_sign_in_codes SET code_hash = NULL, tries_left = 3, locked_until = now() + interval '10 minutes' WHERE organization_id = $1 AND phone = $2`, [org, phone]);
      return res.json({ ok: false, reason: 'locked', retryIn: 600 });
    }
    await pool.query(`UPDATE app_sign_in_codes SET tries_left = $3 WHERE organization_id = $1 AND phone = $2`, [org, phone, left]);
    return res.json({ ok: false, reason: 'wrong', triesLeft: left });
  }
  await pool.query(`UPDATE app_sign_in_codes SET code_hash = NULL, tries_left = 3 WHERE organization_id = $1 AND phone = $2`, [org, phone]);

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
      const ten = tenDigits(u!.phone);
      if (ten) await upsertLead(c, req, ctx.orgId, ten, p, saved);
    } else if (ctx.memberId && about.birthday) {
      await c.query(`UPDATE members SET date_of_birth = COALESCE(date_of_birth, $2), updated_at = now() WHERE id = $1`, [ctx.memberId, about.birthday]);
    }
  });
  res.json(await accountFor(ctx.userId));
});

/** "We found you": a guest confirms the desk's record on their phone number and becomes that member. */
appAccountRouter.post('/link', async (req, res) => {
  const { memberCode } = z.object({ memberCode: z.string().trim().min(2).max(20) }).parse(req.body);
  const ctx = auth(req);
  if (ctx.kind === 'member') return res.json({ account: await accountFor(ctx.userId) });
  const guest = await one(`SELECT phone FROM users WHERE id = $1`, [ctx.userId]);
  const ten = tenDigits(guest?.phone);
  const member = ten ? await appMemberFor(ctx.orgId, ten) : null;
  if (!member || member.member_code.toLowerCase() !== memberCode.toLowerCase()) throw notFound('Membership on this phone number');
  await tx(async (c) => {
    const g = await profileOf(c, ctx.userId, ctx.orgId);
    await profileOf(c, member.user_id, ctx.orgId);
    // What they told the app as a guest comes with them, unless the member record already has it.
    await c.query(
      `UPDATE app_profiles SET linked_at = now(), declined_member_id = NULL,
              consent_version = COALESCE(consent_version, $2), consent_offers = COALESCE(consent_offers, $3), consented_at = COALESCE(consented_at, $4),
              about = COALESCE(about, $5), updated_at = now()
        WHERE user_id = $1`,
      [member.user_id, g.consent_version, g.consent_offers, g.consented_at, g.about]);
    if (g.consent_offers != null) await c.query(`UPDATE members SET marketing_opt_out = $2 WHERE id = $1`, [member.id, !g.consent_offers]);
    await c.query(`UPDATE app_profiles SET merged_into = $2, updated_at = now() WHERE user_id = $1`, [ctx.userId, member.user_id]);
    await c.query(`UPDATE users SET is_active = false, updated_at = now() WHERE id = $1`, [ctx.userId]);
    await c.query(`UPDATE sessions SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL`, [ctx.userId]);
    if (g.lead_id) {
      await c.query(
        `UPDATE leads SET stage = 'won', converted_member_id = $2, converted_at = now(), stage_changed_at = now(), updated_at = now()
          WHERE id = $1 AND stage NOT IN ('won', 'lost')`,
        [g.lead_id, member.id]);
    }
    await audit(c, req, {
      action: 'member.app_linked', entityType: 'member', entityId: member.id, branchId: member.branch_id,
      summary: `${member.full_name} (${member.member_code}) signed in to the LYFT GO app`,
    });
  });
  const tokens = await issueSession(member.user_id, ctx.orgId, 'app', req.get('user-agent'), req.ip);
  res.json({ ...tokens, account: await accountFor(member.user_id) });
});

/** "Not me": the desk's record on this phone number isn't this person. Stop offering it. */
appAccountRouter.post('/not-me', async (req, res) => {
  const ctx = auth(req);
  if (ctx.kind !== 'guest') throw badRequest('Already signed in as a member');
  const guest = await one(`SELECT phone FROM users WHERE id = $1`, [ctx.userId]);
  const ten = tenDigits(guest?.phone);
  const member = ten ? await appMemberFor(ctx.orgId, ten) : null;
  await tx(async (c) => {
    await profileOf(c, ctx.userId, ctx.orgId);
    await c.query(`UPDATE app_profiles SET declined_member_id = $2, updated_at = now() WHERE user_id = $1`, [ctx.userId, member?.id ?? null]);
  });
  res.json(await accountFor(ctx.userId));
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
  await tx(async (c) => {
    const u = await one(`SELECT id, kind, full_name FROM users WHERE id = $1 FOR UPDATE`, [ctx.userId], c);
    if (!u) throw notFound('Account');
    const merged = await query(`SELECT user_id FROM app_profiles WHERE merged_into = $1`, [u.id], c);
    for (const g of merged) await removeGuest(c, g.user_id);
    if (u.kind === 'member') {
      const m = await one(`SELECT id, member_code, branch_id FROM members WHERE user_id = $1`, [u.id], c);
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
  res.status(204).end();
});

/** Claim the free day pass: one visit, valid 7 days, one per phone number ever. Not for members. */
appAccountRouter.post('/day-pass', async (req, res) => {
  const ctx = auth(req);
  const u = await one(`SELECT phone, full_name FROM users WHERE id = $1`, [ctx.userId]);
  const ten = tenDigits(u?.phone);
  if (!ten) throw badRequest('Sign in with a phone number to claim a day pass');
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
