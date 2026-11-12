import { Router } from 'express';
import type { PoolClient } from 'pg';
import { z } from 'zod';
import { one, pool, query, tx, type Db } from '../../db/pool.js';
import { assertBranch, auth, branchScope, can } from '../../lib/auth.js';
import { audit } from '../../lib/audit.js';
import { badRequest, conflict, notFound } from '../../lib/errors.js';
import { isoDate, paginationSchema, paged, round2, uuid } from '../../lib/http.js';
import { documentNumber } from '../billing/service.js';

/*
 * Café & salon member savings.
 *
 * A member with an active membership shows their pass at a partner outlet and
 * gets the outlet's discount (20% by default). Their total savings on one
 * membership are capped at what they paid for it: an annual member who paid
 * ₹20,000 saves at most ₹20,000, so the membership pays for itself and no more.
 * The server works out every discount; the counter never does.
 */

export const outletsRouter = Router();

const OK_STATUSES = ['active', 'expiring_soon'];

export interface Eligibility {
  memberId: string;
  name: string;
  memberCode: string;
  phone: string | null;
  avatarUrl: string | null;
  branchId: string;
  branchName: string;
  status: string;
  planName: string | null;
  endDate: string | null;
  membershipId: string | null;
  /** What the member paid for the current membership: the savings cap. */
  fee: number;
  saved: number;
  remaining: number;
  eligible: boolean;
  reason: string | null;
}

/** Works out whether a member can get the discount at an outlet, and how much is left under the cap. */
export async function eligibility(db: Db, orgId: string, memberId: string, outletBranchId: string | null, lock = false): Promise<Eligibility> {
  const m = await one(
    `SELECT m.id, m.member_code, m.branch_id, b.name AS branch_name, u.full_name, u.phone, u.avatar_url,
            cm.status, cm.plan_name, cm.end_date, cm.membership_id
       FROM members m JOIN users u ON u.id = m.user_id JOIN branches b ON b.id = m.branch_id
       JOIN member_current_membership cm ON cm.member_id = m.id
      WHERE m.id = $1 AND m.organization_id = $2`,
    [memberId, orgId],
    db,
  );
  if (!m) throw notFound('Member');
  let fee = 0, saved = 0, membershipBranch: string | null = null;
  if (m.membership_id) {
    // Lock the membership while recording so two counters can't both spend the last of the cap.
    const ms = await one(`SELECT branch_id, price - discount AS fee FROM memberships WHERE id = $1 ${lock ? 'FOR UPDATE' : ''}`, [m.membership_id], db);
    fee = Number(ms!.fee);
    membershipBranch = ms!.branch_id;
    const s = await one(`SELECT COALESCE(sum(discount), 0) AS saved FROM outlet_bills WHERE membership_id = $1 AND status = 'recorded'`, [m.membership_id], db);
    saved = Number(s!.saved);
  }
  const remaining = round2(Math.max(0, fee - saved));
  let reason: string | null = null;
  if (!m.membership_id || m.status === 'none') reason = 'No membership';
  else if (m.status === 'frozen') reason = 'Membership is frozen';
  else if (m.status === 'pending') reason = 'Membership payment is pending';
  else if (!OK_STATUSES.includes(m.status)) reason = m.status === 'expired' ? 'Membership has expired' : 'Membership is not active';
  else if (outletBranchId && membershipBranch !== outletBranchId) reason = 'Membership is for another branch';
  else if (fee <= 0) reason = 'Complimentary membership — no savings allowance';
  else if (remaining <= 0) reason = 'Savings cap reached for this membership';
  return {
    memberId: m.id, name: m.full_name, memberCode: m.member_code, phone: m.phone, avatarUrl: m.avatar_url,
    branchId: m.branch_id, branchName: m.branch_name, status: m.status, planName: m.plan_name, endDate: m.end_date,
    membershipId: m.membership_id, fee, saved, remaining, eligible: !reason, reason,
  };
}

/** The discount for a bill: the outlet's percentage, never more than what's left under the cap. */
export function quote(gross: number, pct: number, remaining: number) {
  const full = round2((gross * pct) / 100);
  const discount = round2(Math.min(full, Math.max(0, remaining)));
  return { gross: round2(gross), pct, discount, net: round2(gross - discount), capped: discount < full };
}

async function loadOutlet(db: Db, orgId: string, id: string) {
  const o = await one(`SELECT * FROM outlets WHERE id = $1 AND organization_id = $2`, [id, orgId], db);
  if (!o) throw notFound('Outlet');
  return o;
}

// -------------------------------------------------------------- outlets --

outletsRouter.get('/', can('outlets.bill'), async (req, res) => {
  res.json(
    await query(
      `SELECT o.*, b.name AS branch_name,
              (SELECT count(*) FROM outlet_bills ob WHERE ob.outlet_id = o.id AND ob.status = 'recorded' AND ob.created_at >= current_date)::int AS bills_today
         FROM outlets o JOIN branches b ON b.id = o.branch_id
        WHERE o.organization_id = $1 AND o.branch_id = ANY($2)
        ORDER BY o.is_active DESC, o.name`,
      [auth(req).orgId, branchScope(req)],
    ),
  );
});

const outletSchema = z.object({
  branchId: uuid,
  name: z.string().trim().min(2).max(60),
  kind: z.enum(['cafe', 'salon', 'other']),
  discountPct: z.coerce.number().min(0).max(100),
  isActive: z.boolean().default(true),
});

outletsRouter.post('/', can('outlets.manage'), async (req, res) => {
  const body = outletSchema.parse(req.body);
  assertBranch(req, body.branchId);
  const row = await tx(async (c) => {
    const o = await one(
      `INSERT INTO outlets (organization_id, branch_id, name, kind, discount_pct, is_active) VALUES ($1,$2,$3,$4,$5,$6) RETURNING *`,
      [auth(req).orgId, body.branchId, body.name, body.kind, body.discountPct, body.isActive],
      c,
    );
    await audit(c, req, { action: 'outlet.created', entityType: 'outlet', entityId: o.id, branchId: body.branchId, summary: `Added ${body.name} (${body.discountPct}% member discount)` });
    return o;
  });
  res.status(201).json(row);
});

outletsRouter.put('/:id', can('outlets.manage'), async (req, res) => {
  const id = uuid.parse(req.params.id);
  const body = outletSchema.parse(req.body);
  assertBranch(req, body.branchId);
  const row = await tx(async (c) => {
    const before = await loadOutlet(c, auth(req).orgId, id);
    const o = await one(
      `UPDATE outlets SET branch_id = $2, name = $3, kind = $4, discount_pct = $5, is_active = $6, updated_at = now() WHERE id = $1 RETURNING *`,
      [id, body.branchId, body.name, body.kind, body.discountPct, body.isActive],
      c,
    );
    await audit(c, req, {
      action: 'outlet.updated', entityType: 'outlet', entityId: id, branchId: body.branchId, summary: `Updated ${body.name}`,
      before: { discount_pct: Number(before.discount_pct), is_active: before.is_active, name: before.name },
      after: { discount_pct: body.discountPct, is_active: body.isActive, name: body.name },
    });
    return o;
  });
  res.json(row);
});

// --------------------------------------------------------------- counter --

/** Find a member at the counter by member ID, phone or name, with their savings status. */
outletsRouter.get('/lookup', can('outlets.bill'), async (req, res) => {
  const { q, outletId } = z.object({ q: z.string().trim().min(2), outletId: uuid.optional() }).parse(req.query);
  const orgId = auth(req).orgId;
  const outlet = outletId ? await loadOutlet(pool, orgId, outletId) : null;
  const digits = q.replace(/\D/g, '');
  const rows = await query(
    `SELECT m.id FROM members m JOIN users u ON u.id = m.user_id
      WHERE m.organization_id = $1
        AND (upper(m.member_code) = upper($2) OR ($3 <> '' AND length($3) >= 4 AND u.phone LIKE '%' || $3) OR u.full_name ILIKE '%' || $2 || '%')
      ORDER BY (upper(m.member_code) = upper($2)) DESC, u.full_name LIMIT 8`,
    [orgId, q, digits],
  );
  res.json(await Promise.all(rows.map((r) => eligibility(pool, orgId, r.id, outlet?.branch_id ?? null))));
});

const billSchema = z.object({ memberId: uuid, gross: z.coerce.number().positive().max(1_000_000), reference: z.string().trim().max(60).optional().nullable() });

/** Preview the discount without recording anything. */
outletsRouter.post('/:id/quote', can('outlets.bill'), async (req, res) => {
  const id = uuid.parse(req.params.id);
  const body = billSchema.parse(req.body);
  const orgId = auth(req).orgId;
  const outlet = await loadOutlet(pool, orgId, id);
  const e = await eligibility(pool, orgId, body.memberId, outlet.branch_id);
  res.json({ eligibility: e, quote: e.eligible ? quote(body.gross, Number(outlet.discount_pct), e.remaining) : null });
});

outletsRouter.post('/:id/bills', can('outlets.bill'), async (req, res) => {
  const id = uuid.parse(req.params.id);
  const body = billSchema.parse(req.body);
  const orgId = auth(req).orgId;
  const bill = await tx(async (c: PoolClient) => {
    const outlet = await loadOutlet(c, orgId, id);
    if (!outlet.is_active) throw conflict(`${outlet.name} is switched off`);
    assertBranch(req, outlet.branch_id);
    const e = await eligibility(c, orgId, body.memberId, outlet.branch_id, true);
    if (!e.eligible) throw badRequest(`No member discount: ${e.reason?.toLowerCase()}`);
    const qt = quote(body.gross, Number(outlet.discount_pct), e.remaining);
    const number = await documentNumber(c, orgId, outlet.kind === 'salon' ? 'SLN' : 'CAF', `outlet:${outlet.kind}`);
    const row = await one(
      `INSERT INTO outlet_bills (organization_id, outlet_id, branch_id, member_id, membership_id, bill_number, reference, gross, discount_pct, discount, net, capped, recorded_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) RETURNING *`,
      [orgId, id, outlet.branch_id, e.memberId, e.membershipId, number, body.reference || null, qt.gross, qt.pct, qt.discount, qt.net, qt.capped, auth(req).userId],
      c,
    );
    await audit(c, req, {
      action: 'outlet.bill_recorded', entityType: 'outlet_bill', entityId: row.id, branchId: outlet.branch_id,
      summary: `${outlet.name}: ${e.name} saved ₹${qt.discount.toLocaleString('en-IN')} on ₹${qt.gross.toLocaleString('en-IN')} (${number})`,
      after: { gross: qt.gross, discount: qt.discount, capped: qt.capped },
    });
    return { ...row, outlet_name: outlet.name, member_name: e.name, remaining_after: round2(e.remaining - qt.discount) };
  });
  res.status(201).json(bill);
});

outletsRouter.post('/bills/:id/void', can('outlets.manage'), async (req, res) => {
  const id = uuid.parse(req.params.id);
  const { reason } = z.object({ reason: z.string().trim().min(3).max(200) }).parse(req.body);
  await tx(async (c) => {
    const b = await one(
      `SELECT ob.*, o.name AS outlet_name FROM outlet_bills ob JOIN outlets o ON o.id = ob.outlet_id WHERE ob.id = $1 AND ob.organization_id = $2 FOR UPDATE OF ob`,
      [id, auth(req).orgId],
      c,
    );
    if (!b) throw notFound('Bill');
    assertBranch(req, b.branch_id);
    if (b.status === 'void') throw conflict('This bill is already void');
    await c.query(`UPDATE outlet_bills SET status = 'void', void_reason = $2, voided_by = $3, voided_at = now() WHERE id = $1`, [id, reason, auth(req).userId]);
    await audit(c, req, {
      action: 'outlet.bill_voided', entityType: 'outlet_bill', entityId: id, branchId: b.branch_id,
      summary: `Voided ${b.bill_number} at ${b.outlet_name}: ${reason}`, before: { status: 'recorded', discount: Number(b.discount) }, after: { status: 'void' },
    });
  });
  res.json({ ok: true });
});

// ---------------------------------------------------------- bills & report --

const listSchema = paginationSchema.extend({
  outletId: uuid.optional(),
  memberId: uuid.optional(),
  status: z.enum(['recorded', 'void']).optional(),
  from: isoDate.optional(),
  to: isoDate.optional(),
});

outletsRouter.get('/bills', can('outlets.read'), async (req, res) => {
  const f = listSchema.parse(req.query);
  const rows = await query(
    `SELECT ob.*, o.name AS outlet_name, o.kind AS outlet_kind, u.full_name AS member_name, m.member_code, ru.full_name AS recorded_by_name,
            count(*) OVER() AS total_count
       FROM outlet_bills ob JOIN outlets o ON o.id = ob.outlet_id JOIN members m ON m.id = ob.member_id JOIN users u ON u.id = m.user_id
       LEFT JOIN users ru ON ru.id = ob.recorded_by
      WHERE ob.organization_id = $1 AND ob.branch_id = ANY($2)
        AND ($3::uuid IS NULL OR ob.outlet_id = $3) AND ($4::uuid IS NULL OR ob.member_id = $4) AND ($5::text IS NULL OR ob.status = $5)
        AND ($6::date IS NULL OR ob.created_at >= $6::date) AND ($7::date IS NULL OR ob.created_at < $7::date + 1)
      ORDER BY ob.created_at DESC LIMIT $8 OFFSET $9`,
    [auth(req).orgId, branchScope(req), f.outletId ?? null, f.memberId ?? null, f.status ?? null, f.from ?? null, f.to ?? null, f.pageSize, (f.page - 1) * f.pageSize],
  );
  res.json(paged(rows, f.page, f.pageSize));
});

/** Owner's view: sales through the outlets, what members saved, and who is close to their cap. */
outletsRouter.get('/summary', can('outlets.read'), async (req, res) => {
  const { days } = z.object({ days: z.coerce.number().int().min(1).max(365).default(30) }).parse(req.query);
  const scope = [auth(req).orgId, branchScope(req), days];
  const [totals, prev, byOutlet, series, nearCap, topSavers] = await Promise.all([
    one(
      `SELECT count(*)::int AS bills, count(DISTINCT member_id)::int AS members,
              COALESCE(sum(gross), 0) AS gross, COALESCE(sum(discount), 0) AS discount, COALESCE(sum(net), 0) AS net,
              count(*) FILTER (WHERE capped)::int AS capped
         FROM outlet_bills WHERE organization_id = $1 AND branch_id = ANY($2) AND status = 'recorded' AND created_at >= current_date - ($3::int - 1)`,
      scope,
    ),
    one(
      `SELECT COALESCE(sum(gross), 0) AS gross, COALESCE(sum(discount), 0) AS discount
         FROM outlet_bills WHERE organization_id = $1 AND branch_id = ANY($2) AND status = 'recorded'
          AND created_at >= current_date - (2 * $3::int - 1) AND created_at < current_date - ($3::int - 1)`,
      scope,
    ),
    query(
      `SELECT o.id, o.name, o.kind, o.discount_pct, o.is_active, b.name AS branch_name,
              count(ob.id)::int AS bills, count(DISTINCT ob.member_id)::int AS members,
              COALESCE(sum(ob.gross), 0) AS gross, COALESCE(sum(ob.discount), 0) AS discount, COALESCE(sum(ob.net), 0) AS net
         FROM outlets o JOIN branches b ON b.id = o.branch_id
         LEFT JOIN outlet_bills ob ON ob.outlet_id = o.id AND ob.status = 'recorded' AND ob.created_at >= current_date - ($3::int - 1)
        WHERE o.organization_id = $1 AND o.branch_id = ANY($2)
        GROUP BY o.id, b.name ORDER BY o.name`,
      scope,
    ),
    query(
      `SELECT d::date AS date, o.kind, COALESCE(sum(ob.gross), 0) AS gross, COALESCE(sum(ob.discount), 0) AS discount
         FROM generate_series(current_date - ($3::int - 1), current_date, interval '1 day') d
         CROSS JOIN (SELECT DISTINCT kind FROM outlets WHERE organization_id = $1) o
         LEFT JOIN outlet_bills ob ON ob.created_at::date = d::date AND ob.status = 'recorded' AND ob.organization_id = $1 AND ob.branch_id = ANY($2)
              AND ob.outlet_id IN (SELECT id FROM outlets WHERE kind = o.kind AND organization_id = $1)
        GROUP BY d, o.kind ORDER BY d, o.kind`,
      scope,
    ),
    // Members on an active membership who have used most of their savings allowance.
    query(
      `SELECT m.id AS member_id, u.full_name, m.member_code, cm.plan_name, cm.end_date, ms.price - ms.discount AS fee, s.saved
         FROM member_current_membership cm JOIN members m ON m.id = cm.member_id JOIN users u ON u.id = m.user_id
         JOIN memberships ms ON ms.id = cm.membership_id
         JOIN LATERAL (SELECT COALESCE(sum(discount), 0) AS saved FROM outlet_bills ob WHERE ob.membership_id = ms.id AND ob.status = 'recorded') s ON true
        WHERE m.organization_id = $1 AND m.branch_id = ANY($2) AND cm.status IN ('active','expiring_soon')
          AND ms.price - ms.discount > 0 AND s.saved >= 0.75 * (ms.price - ms.discount)
        ORDER BY s.saved / (ms.price - ms.discount) DESC LIMIT 10`,
      scope.slice(0, 2),
    ),
    query(
      `SELECT ob.member_id, u.full_name, m.member_code, count(*)::int AS bills, sum(ob.gross) AS gross, sum(ob.discount) AS discount
         FROM outlet_bills ob JOIN members m ON m.id = ob.member_id JOIN users u ON u.id = m.user_id
        WHERE ob.organization_id = $1 AND ob.branch_id = ANY($2) AND ob.status = 'recorded' AND ob.created_at >= current_date - ($3::int - 1)
        GROUP BY ob.member_id, u.full_name, m.member_code ORDER BY sum(ob.discount) DESC LIMIT 8`,
      scope,
    ),
  ]);
  const pct = (a: number, b: number) => (b ? Math.round(((a - b) / b) * 1000) / 10 : 0);
  res.json({
    days,
    totals: {
      bills: totals!.bills, members: totals!.members, capped: totals!.capped,
      gross: Number(totals!.gross), discount: Number(totals!.discount), net: Number(totals!.net),
      grossChange: pct(Number(totals!.gross), Number(prev!.gross)),
      discountChange: pct(Number(totals!.discount), Number(prev!.discount)),
    },
    byOutlet: byOutlet.map((o) => ({ ...o, discount_pct: Number(o.discount_pct), gross: Number(o.gross), discount: Number(o.discount), net: Number(o.net) })),
    series: series.map((s) => ({ date: s.date, kind: s.kind, gross: Number(s.gross), discount: Number(s.discount) })),
    nearCap: nearCap.map((r) => ({ ...r, fee: Number(r.fee), saved: Number(r.saved) })),
    topSavers: topSavers.map((r) => ({ ...r, gross: Number(r.gross), discount: Number(r.discount) })),
  });
});

/** One member's savings: used on the member profile. */
outletsRouter.get('/members/:id', can('members.read'), async (req, res) => {
  const id = uuid.parse(req.params.id);
  const e = await eligibility(pool, auth(req).orgId, id, null);
  const recent = await query(
    `SELECT ob.id, ob.bill_number, ob.created_at, ob.gross, ob.discount, ob.net, ob.capped, ob.status, o.name AS outlet_name
       FROM outlet_bills ob JOIN outlets o ON o.id = ob.outlet_id WHERE ob.member_id = $1 ORDER BY ob.created_at DESC LIMIT 10`,
    [id],
  );
  res.json({ ...e, recent });
});

