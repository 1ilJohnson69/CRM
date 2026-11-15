import type { PoolClient } from 'pg';
import { one } from './pool.js';
import { documentNumber, nextSequence } from '../modules/billing/service.js';

/*
 * Writes a member together with their past membership periods and what they paid, outside the
 * desk's normal flow (no notifications, loyalty points or follow-ups fire): for members brought
 * over from a branch's previous software, and for demo data.
 */

export type Method = 'cash' | 'upi' | 'card' | 'bank_transfer' | 'other';

export interface PeriodInput {
  plan: string;
  startsOn: string;
  endsOn: string;
  /** Rupees actually paid for this period (0 when the old software didn't say). */
  amount: number;
  paidOn?: string | null;
  method?: Method | null;
  reference?: string | null;
}

export interface MemberInput {
  branchId: string;
  fullName: string;
  /** +91XXXXXXXXXX, or null when there's no usable mobile number. */
  phone: string | null;
  email?: string | null;
  gender?: 'male' | 'female' | 'other' | null;
  dob?: string | null;
  address?: string | null;
  notes?: string | null;
  joinDate?: string | null;
  source?: string | null;
  legacyId?: string | null;
  biometricId?: string | null;
  /** Normally the next M1xxxx code; demo data uses the app's sample codes. */
  memberCode?: string;
}

const dayCount = (a: string, b: string) => Math.round((Date.parse(b) - Date.parse(a)) / 86_400_000) + 1;

/** A plan with this name that the branch can sell, or an archived one made for these records. */
export async function planFor(c: PoolClient, orgId: string, branchId: string, name: string, period: Pick<PeriodInput, 'startsOn' | 'endsOn' | 'amount'>) {
  const found = await one(
    `SELECT p.id FROM membership_plans p
      WHERE p.organization_id = $1 AND lower(p.name) = lower($2)
        AND (p.all_branches OR EXISTS (SELECT 1 FROM plan_branches pb WHERE pb.plan_id = p.id AND pb.branch_id = $3))
      ORDER BY (p.status = 'active') DESC, p.all_branches LIMIT 1`,
    [orgId, name, branchId], c);
  if (found) return found.id as string;
  const days = dayCount(period.startsOn, period.endsOn);
  const [unit, value] = days < 25 ? ['day', days] : ['month', Math.max(1, Math.round(days / 30.44))];
  const made = await one(
    `INSERT INTO membership_plans (organization_id, name, description, duration_unit, duration_value, price, tax_rate, all_branches, status)
     VALUES ($1, $2, 'Plan from the previous software', $3, $4, $5, 0, false, 'archived') RETURNING id`,
    [orgId, name, unit, value, period.amount], c);
  await c.query(`INSERT INTO plan_branches (plan_id, branch_id) VALUES ($1, $2)`, [made!.id, branchId]);
  return made!.id as string;
}

export async function insertMemberRecord(
  c: PoolClient,
  orgId: string,
  m: MemberInput,
  periods: PeriodInput[],
  series: { invoice: string; receipt: string; key: string } = { invoice: 'IMP', receipt: 'RCT-IMP', key: 'import' },
) {
  const user = await one(
    `INSERT INTO users (organization_id, kind, full_name, email, phone, must_change_password) VALUES ($1, 'member', $2, $3, $4, true) RETURNING id`,
    [orgId, m.fullName, m.email ?? null, m.phone], c);
  const code = m.memberCode ?? `M${10000 + (await nextSequence(c, orgId, 'member'))}`;
  const sorted = [...periods].sort((a, b) => a.startsOn.localeCompare(b.startsOn));
  const member = await one(
    `INSERT INTO members (user_id, organization_id, branch_id, member_code, date_of_birth, gender, address, join_date, source, notes, legacy_id, biometric_id)
     VALUES ($1,$2,$3,$4,$5,$6,$7,COALESCE($8::date, current_date),$9,$10,$11,$12) RETURNING id`,
    [user!.id, orgId, m.branchId, code, m.dob ?? null, m.gender ?? null, m.address ?? null, m.joinDate ?? sorted[0]?.startsOn ?? null,
      m.source ?? null, m.notes ?? null, m.legacyId ?? null, m.biometricId ?? null], c);

  const org = await one(`SELECT invoice_prefix FROM organizations WHERE id = $1`, [orgId], c);
  let previous: string | null = null;
  let payments = 0;
  for (const [i, p] of sorted.entries()) {
    const planId = await planFor(c, orgId, m.branchId, p.plan, p);
    const ms: { id: string } | undefined = await one(
      `INSERT INTO memberships (organization_id, member_id, plan_id, branch_id, kind, status, start_date, end_date, price, previous_membership_id)
       VALUES ($1,$2,$3,$4,$5,'active',$6,$7,$8,$9) RETURNING id`,
      [orgId, member!.id, planId, m.branchId, i === 0 ? 'new' : 'renewal', p.startsOn, p.endsOn, p.amount, previous], c);
    previous = ms!.id;
    if (p.amount > 0) {
      const paidOn = p.paidOn ?? p.startsOn;
      const number = await documentNumber(c, orgId, `${org!.invoice_prefix}-${series.invoice}`, `${series.key}-invoice`);
      const inv = await one(
        `INSERT INTO invoices (organization_id, branch_id, member_id, invoice_number, issue_date, subtotal, total, amount_paid, status, notes)
         VALUES ($1,$2,$3,$4,$5,$6,$6,$6,'paid',$7) RETURNING id`,
        [orgId, m.branchId, member!.id, number, paidOn, p.amount, series.key === 'import' ? 'From the previous software' : null], c);
      await c.query(
        `INSERT INTO invoice_items (invoice_id, item_type, description, membership_id, quantity, unit_price, amount)
         VALUES ($1, 'membership', $2, $3, 1, $4, $4)`,
        [inv!.id, `${p.plan} membership`, ms!.id, p.amount]);
      const method = p.method ?? 'other';
      // UPI and bank payments need a reference; the old software's receipt number, or a marker.
      const reference = p.reference ?? (method === 'upi' || method === 'bank_transfer' ? (series.key === 'import' ? 'Previous software' : 'UPI') : null);
      const receipt = await documentNumber(c, orgId, series.receipt, `${series.key}-receipt`);
      await c.query(
        `INSERT INTO payments (organization_id, branch_id, member_id, invoice_id, receipt_number, amount, method, reference, paid_at, notes)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8, ($9::date + time '10:00') AT TIME ZONE 'Asia/Kolkata', $10)`,
        [orgId, m.branchId, member!.id, inv!.id, receipt, p.amount, method, reference, paidOn, series.key === 'import' ? 'From the previous software' : null]);
      payments++;
    }
  }
  return { memberId: member!.id as string, userId: user!.id as string, memberCode: code, periods: sorted.length, payments };
}

export interface ImportedPayment {
  amount: number;
  paidOn: string;
  method: Method;
  /** The previous software's receipt or bill number: staff can find the payment by it. */
  reference: string | null;
  notes?: string | null;
}

/** One bill from the previous software: what it was for, and every instalment paid against it. */
export interface ImportedBill {
  issueOn: string;
  notes: string;
  line:
    | { type: 'membership'; plan: string; startsOn: string; endsOn: string; kind: 'new' | 'renewal' | 'upgrade'; reuse?: string | null }
    | { type: 'pt' | 'other'; description: string };
  payments: ImportedPayment[];
}

/**
 * Writes a bill brought over from the previous software for a member already on record: the membership
 * period (or the PT or other line), the invoice, and each payment against it. Returns the membership it
 * made or reused, so the next period can point back to it.
 */
export async function insertImportedBill(
  c: PoolClient, orgId: string, branchId: string, memberId: string, bill: ImportedBill, previous: string | null,
): Promise<string | null> {
  const total = bill.payments.reduce((s, p) => s + p.amount, 0);
  let membershipId: string | null = null;
  if (bill.line.type === 'membership') {
    const l = bill.line;
    if (l.reuse) membershipId = l.reuse;
    else {
      const planId = await planFor(c, orgId, branchId, l.plan, { startsOn: l.startsOn, endsOn: l.endsOn, amount: total });
      const ms = await one(
        `INSERT INTO memberships (organization_id, member_id, plan_id, branch_id, kind, status, start_date, end_date, price, previous_membership_id)
         VALUES ($1,$2,$3,$4,$5,'active',$6,$7,$8,$9) RETURNING id`,
        [orgId, memberId, planId, branchId, l.kind, l.startsOn, l.endsOn, total, previous], c);
      membershipId = ms!.id as string;
    }
  }
  if (total <= 0) return membershipId;
  const org = await one(`SELECT invoice_prefix FROM organizations WHERE id = $1`, [orgId], c);
  const number = await documentNumber(c, orgId, `${org!.invoice_prefix}-IMP`, 'import-invoice');
  const inv = await one(
    `INSERT INTO invoices (organization_id, branch_id, member_id, invoice_number, issue_date, subtotal, total, amount_paid, status, notes)
     VALUES ($1,$2,$3,$4,$5,$6,$6,$6,'paid',$7) RETURNING id`,
    [orgId, branchId, memberId, number, bill.issueOn, total, bill.notes], c);
  const l = bill.line;
  await c.query(
    `INSERT INTO invoice_items (invoice_id, item_type, description, membership_id, quantity, unit_price, amount)
     VALUES ($1, $2, $3, $4, 1, $5, $5)`,
    [inv!.id, l.type, l.type === 'membership' ? `${l.plan} membership` : l.description, membershipId, total]);
  for (const p of bill.payments) {
    const receipt = await documentNumber(c, orgId, 'RCT-IMP', 'import-receipt');
    await c.query(
      `INSERT INTO payments (organization_id, branch_id, member_id, invoice_id, receipt_number, amount, method, reference, paid_at, notes)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8, ($9::date + time '10:00') AT TIME ZONE 'Asia/Kolkata', $10)`,
      [orgId, branchId, memberId, inv!.id, receipt, p.amount, p.method,
        p.reference ?? (p.method === 'upi' || p.method === 'bank_transfer' ? 'Previous software' : null), p.paidOn, p.notes ?? null]);
  }
  return membershipId;
}
