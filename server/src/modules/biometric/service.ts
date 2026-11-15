import crypto from 'node:crypto';
import type { PoolClient } from 'pg';
import { one, query } from '../../db/pool.js';
import { sha256 } from '../../lib/auth.js';
import { onCheckIn } from '../engagement/loyalty.js';
import { entryDecision, memberCard } from '../ops/attendance.js';

/*
 * Turning fingerprint punches into visits.
 *
 * A scanner only knows "user 1042 put a finger down at 07:12:40". We map the
 * user number to a member (members.biometric_id, per branch) and decide:
 *
 *   toggle mode (default): no open visit → check-in; open visit → check-out.
 *   device_status mode: the scanner's own in/out key decides (status 1/5 = out).
 *
 * A repeat punch within a few minutes is ignored (people press twice). A visit
 * left open for more than 12 hours is not closed by the next morning's punch;
 * that punch starts a new visit and the old one stays without an exit time.
 */

export const REPEAT_MINUTES = 3;
const VISIT_WINDOW_HOURS = 12;
/** A punch older than this on arrival is history from the scanner's memory, not someone at the door now. */
const LATE_HOURS = 6;

export interface Device {
  id: string;
  organization_id: string;
  branch_id: string;
  name: string;
  punch_mode: 'toggle' | 'device_status';
}

export interface PunchInput { pin: string; at: Date; status?: number | null; verify?: number | null }

/** A scanner's local time ("2026-11-07 07:12:40") read as India time. */
export function parseDeviceTime(s: string): Date | null {
  const m = s.trim().match(/^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}(?::\d{2})?)$/);
  if (!m) {
    const d = new Date(s);
    return Number.isNaN(d.getTime()) ? null : d;
  }
  const d = new Date(`${m[1]}T${m[2].length === 5 ? `${m[2]}:00` : m[2]}+05:30`);
  return Number.isNaN(d.getTime()) ? null : d;
}

export const newDeviceKey = () => `lyft_dev_${crypto.randomBytes(24).toString('base64url')}`;
export const hashKey = (k: string) => sha256(k);

export async function deviceByKey(key: string): Promise<Device | null> {
  return (await one<Device>(`SELECT * FROM biometric_devices WHERE api_key_hash = $1 AND is_active AND connection = 'bridge'`, [hashKey(key)])) ?? null;
}

/** Stores a punch once; returns the stored row, or null if this exact punch was already received. */
export async function storePunch(c: PoolClient, d: Device, p: PunchInput) {
  return one(
    `INSERT INTO biometric_punches (organization_id, device_id, branch_id, user_pin, punched_at, device_status, verify_mode, result)
     VALUES ($1,$2,$3,$4,$5,$6,$7,'unknown_user') ON CONFLICT (device_id, user_pin, punched_at) DO NOTHING RETURNING *`,
    [d.organization_id, d.id, d.branch_id, p.pin.trim(), p.at, p.status ?? null, p.verify ?? null],
    c,
  );
}

/** Works out what a stored punch means and records the check-in / check-out. */
export async function applyPunch(c: PoolClient, d: Device, punch: { id: string; user_pin: string; punched_at: Date; device_status: number | null }) {
  const at = new Date(punch.punched_at);
  const member = await one(`SELECT id FROM members WHERE branch_id = $1 AND biometric_id = $2`, [d.branch_id, punch.user_pin], c);
  const set = async (result: string, memberId: string | null, attendanceId: string | null) => {
    await c.query(`UPDATE biometric_punches SET result = $2, member_id = $3, attendance_id = $4 WHERE id = $1`, [punch.id, result, memberId, attendanceId]);
    return result;
  };
  if (!member) return set('unknown_user', null, null);

  // Serialise punches for one member so two arriving together can't both check in.
  await c.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [`punch:${member.id}`]);

  const last = await one(
    `SELECT * FROM attendance WHERE member_id = $1 AND branch_id = $2 AND checked_in_at <= $3
       AND checked_in_at > $3::timestamptz - make_interval(hours => $4)
     ORDER BY checked_in_at DESC LIMIT 1`,
    [member.id, d.branch_id, at, VISIT_WINDOW_HOURS],
    c,
  );
  const minutesSince = (t: Date | string | null) => (t ? (at.getTime() - new Date(t).getTime()) / 60000 : Infinity);
  // Pressed twice in a row: ignore.
  if (last && Math.min(minutesSince(last.checked_in_at), minutesSince(last.checked_out_at)) < REPEAT_MINUTES) return set('duplicate', member.id, last.id);

  const open = last && last.status !== 'denied' && !last.checked_out_at ? last : null;
  const wantsOut = d.punch_mode === 'device_status' ? [1, 5].includes(Number(punch.device_status)) : !!open;

  if (wantsOut) {
    if (!open) return set('duplicate', member.id, null);
    await c.query(`UPDATE attendance SET checked_out_at = $2, checkout_method = 'biometric' WHERE id = $1`, [open.id, at]);
    return set('check_out', member.id, open.id);
  }

  // From the scanner's memory: it uploads everything it holds the first time it reaches the CRM (months of punches
  // from the previous software's days) and whatever it stored while offline. Judged by the membership on that day,
  // not today's, and it earns no loyalty points: those start with live check-ins.
  if (Date.now() - at.getTime() > LATE_HOURS * 3_600_000) {
    const covered = await one(
      `SELECT 1 FROM memberships WHERE member_id = $1 AND status <> 'cancelled'
          AND $2::timestamptz::date BETWEEN start_date AND end_date LIMIT 1`, [member.id, at], c);
    const old = await one(
      `INSERT INTO attendance (organization_id, branch_id, member_id, checked_in_at, method, status, reason, device, device_id)
       VALUES ($1,$2,$3,$4,'biometric',$5,$6,$7,$8) RETURNING id`,
      [d.organization_id, d.branch_id, member.id, at, covered ? 'allowed' : 'denied', covered ? null : 'No membership that day (from the scanner\'s memory)', d.name, d.id],
      c,
    );
    return set(covered ? 'check_in' : 'denied', member.id, old!.id);
  }

  const card = await memberCard(d.organization_id, member.id);
  const decision = entryDecision(card!, d.branch_id);
  const status = decision.allowed ? 'allowed' : 'denied';
  // An unclosed earlier visit is left as-is (no exit punch); this punch starts a new one.
  const row = await one(
    `INSERT INTO attendance (organization_id, branch_id, member_id, checked_in_at, method, status, reason, device, device_id)
     VALUES ($1,$2,$3,$4,'biometric',$5,$6,$7,$8) RETURNING id`,
    [d.organization_id, d.branch_id, member.id, at, status, decision.allowed ? null : decision.reason, d.name, d.id],
    c,
  );
  if (decision.allowed) await onCheckIn(c, d.organization_id, member.id, d.branch_id);
  return set(decision.allowed ? 'check_in' : 'denied', member.id, row!.id);
}

/** Stores and applies a batch of punches in time order. Returns counts by result. */
export async function ingest(c: PoolClient, d: Device, punches: PunchInput[]) {
  const counts: Record<string, number> = { received: punches.length, resent: 0 };
  for (const p of [...punches].sort((a, b) => a.at.getTime() - b.at.getTime())) {
    const row = await storePunch(c, d, p);
    if (!row) { counts.resent++; continue; }
    const r = await applyPunch(c, d, row);
    counts[r] = (counts[r] ?? 0) + 1;
  }
  if (punches.length) {
    await c.query(`UPDATE biometric_devices SET last_punch_at = GREATEST(COALESCE(last_punch_at, 'epoch'), $2) WHERE id = $1`,
      [d.id, new Date(Math.max(...punches.map((p) => p.at.getTime())))]);
  }
  return counts;
}

/** After staff link a fingerprint number to a member, replay that number's unmatched punches. */
export async function replayUnknown(c: PoolClient, branchId: string, pin: string) {
  const rows = await query(
    `SELECT p.*, d.organization_id AS d_org, d.name AS d_name, d.punch_mode AS d_mode
       FROM biometric_punches p JOIN biometric_devices d ON d.id = p.device_id
      WHERE p.branch_id = $1 AND p.user_pin = $2 AND p.result = 'unknown_user' ORDER BY p.punched_at`,
    [branchId, pin],
    c,
  );
  let applied = 0;
  for (const r of rows) {
    await applyPunch(c, { id: r.device_id, organization_id: r.d_org, branch_id: r.branch_id, name: r.d_name, punch_mode: r.d_mode }, r);
    applied++;
  }
  return applied;
}
