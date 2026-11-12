import { one, tx } from './pool.js';
import { hashPassword } from '../lib/auth.js';
import { round2 } from '../lib/http.js';

// Deterministic PRNG so every seed produces the same demo data.
let s = 20261107;
const rand = () => ((s = (s * 1664525 + 1013904223) % 4294967296) / 4294967296);
const int = (a: number, b: number) => a + Math.floor(rand() * (b - a + 1));
const pick = <T,>(xs: readonly T[]) => xs[Math.floor(rand() * xs.length)];

/**
 * LYFT GO specifics: the member app is switched on for the LYFT branch only,
 * the café and the salon in the LYFT building, a counter login, and ~60 days
 * of member bills through them.
 */
export async function seedLyft() {
  const has = await one(`SELECT count(*)::int AS n FROM outlets`);
  if (has!.n > 0) return;
  const org = await one(`SELECT id FROM organizations ORDER BY created_at LIMIT 1`);
  if (!org) return;

  await tx(async (c) => {
    const q = (text: string, params: unknown[] = []) => c.query(text, params).then((r) => r.rows);
    const lyft = (await q(`SELECT id FROM branches WHERE organization_id = $1 AND code = 'LYF'`, [org.id]))[0];
    if (!lyft) return;

    // The app is for LYFT members only; members elsewhere lose app logins.
    await q(`UPDATE branches SET app_enabled = (id = $2) WHERE organization_id = $1`, [org.id, lyft.id]);
    await q(
      `UPDATE users u SET password_hash = NULL FROM members m JOIN branches b ON b.id = m.branch_id
        WHERE m.user_id = u.id AND NOT b.app_enabled AND u.organization_id = $1`,
      [org.id],
    );

    const [cafe] = await q(`INSERT INTO outlets (organization_id, branch_id, name, kind, discount_pct) VALUES ($1,$2,'LYFT Café','cafe',20) RETURNING id`, [org.id, lyft.id]);
    const [salon] = await q(`INSERT INTO outlets (organization_id, branch_id, name, kind, discount_pct) VALUES ($1,$2,'Toni & Guy','salon',20) RETURNING id`, [org.id, lyft.id]);

    // A counter login for the café/salon tablet.
    const role = (await q(`SELECT id FROM roles WHERE organization_id = $1 AND key = 'counter'`, [org.id]))[0];
    let counterId: string | null = null;
    if (role) {
      const [u] = await q(
        `INSERT INTO users (organization_id, kind, role_id, full_name, email, phone, password_hash, must_change_password)
         VALUES ($1,'staff',$2,'Café & Salon Counter','counter@lyftgo.in','+919845000199',$3,false)
         ON CONFLICT DO NOTHING RETURNING id`,
        [org.id, role.id, await hashPassword('Lyft@2026')],
      );
      if (u) {
        counterId = u.id;
        await q(`INSERT INTO staff_branches VALUES ($1,$2)`, [u.id, lyft.id]);
        await q(`INSERT INTO employees (user_id, designation, joining_date) VALUES ($1,'Counter staff', current_date - 120) ON CONFLICT DO NOTHING`, [u.id]);
      }
    }

    // Members of LYFT on a paid, current membership; a few regulars do most of the visits.
    const members = await q(
      `SELECT m.id, cm.membership_id, ms.price - ms.discount AS fee, GREATEST(ms.start_date, current_date - 60) AS since
         FROM members m JOIN member_current_membership cm ON cm.member_id = m.id JOIN memberships ms ON ms.id = cm.membership_id
        WHERE m.branch_id = $1 AND cm.status IN ('active','expiring_soon') AND ms.price - ms.discount > 0`,
      [lyft.id],
    );
    if (!members.length) return;
    const regulars = members.filter(() => rand() < 0.35);
    const saved: Record<string, number> = {};
    let n = 0;
    for (let d = 60; d >= 0; d--) {
      for (const [outlet, kind, perDay] of [[cafe.id, 'cafe', int(4, 11)], [salon.id, 'salon', int(0, 3)]] as const) {
        for (let k = 0; k < perDay; k++) {
          const m = regulars.length && rand() < 0.7 ? pick(regulars) : pick(members);
          const day = new Date(Date.now() - d * 86400000).toISOString().slice(0, 10);
          if (day < String(m.since instanceof Date ? m.since.toISOString().slice(0, 10) : m.since)) continue;
          const gross = kind === 'cafe' ? int(3, 19) * 20 : pick([499, 699, 899, 1299, 1800, 2499, 3500]);
          const remaining = Math.max(0, Number(m.fee) - (saved[m.membership_id] ?? 0));
          if (remaining <= 0) continue;
          const full = round2(gross * 0.2);
          const discount = Math.min(full, remaining);
          saved[m.membership_id] = (saved[m.membership_id] ?? 0) + discount;
          n++;
          const hour = kind === 'cafe' ? pick([7, 8, 9, 10, 17, 18, 19, 20]) : pick([11, 12, 14, 16, 18, 19]);
          await q(
            `INSERT INTO outlet_bills (organization_id, outlet_id, branch_id, member_id, membership_id, bill_number, reference, gross, discount_pct, discount, net, capped, recorded_by, created_at)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,20,$9,$10,$11,$12,$13)`,
            [org.id, outlet, lyft.id, m.id, m.membership_id, `${kind === 'cafe' ? 'CAF' : 'SLN'}-2026-${String(n).padStart(5, '0')}`,
              rand() < 0.6 ? `#${int(1000, 9999)}` : null, gross, discount, round2(gross - discount), discount < full, counterId,
              `${day} ${String(hour).padStart(2, '0')}:${String(int(0, 59)).padStart(2, '0')}:00+05:30`],
          );
        }
      }
    }
    // Continue numbering from the seeded bills.
    for (const kind of ['cafe', 'salon']) {
      await q(`INSERT INTO counters (organization_id, key, value) VALUES ($1,$2,$3) ON CONFLICT (organization_id, key) DO UPDATE SET value = EXCLUDED.value`,
        [org.id, `outlet:${kind}:2026`, n]);
    }
    console.log(`LYFT GO: app on for LYFT, café & salon with ${n} member bills.`);
  });
}

/**
 * Fingerprint scanners at the two existing branches: members get the user
 * numbers they're enrolled under, their recent visits come from the scanner,
 * and a few unknown fingers wait to be linked.
 */
export async function seedBiometric() {
  const has = await one(`SELECT count(*)::int AS n FROM biometric_devices`);
  if (has!.n > 0) return;
  const org = await one(`SELECT id FROM organizations ORDER BY created_at LIMIT 1`);
  if (!org) return;
  await tx(async (c) => {
    const q = (text: string, params: unknown[] = []) => c.query(text, params).then((r) => r.rows);
    const branches = await q(`SELECT id, code, name FROM branches WHERE organization_id = $1 AND code IN ('MDH','PDT') ORDER BY code`, [org.id]);
    for (const b of branches) {
      const [d] = await q(
        `INSERT INTO biometric_devices (organization_id, branch_id, name, connection, serial_number, punch_mode, last_seen_at, last_ip)
         VALUES ($1,$2,$3,'push',$4,'toggle', now() - interval '40 seconds', '192.168.1.201') RETURNING id, name`,
        [org.id, b.id, `${b.name} entrance`, b.code === 'MDH' ? 'CQZ7232460321' : 'CQZ7232460877'],
      );
      // Enrolment numbers: 1, 2, 3… in the order members joined, as gyms usually enrol.
      await q(
        `UPDATE members m SET biometric_id = x.n::text FROM (
           SELECT id, row_number() OVER (ORDER BY join_date, member_code) AS n FROM members WHERE branch_id = $1) x
          WHERE m.id = x.id`,
        [b.id],
      );
      // The last 60 days of visits at this branch came through the scanner, with an exit punch for most.
      await q(
        `UPDATE attendance SET method = 'biometric', device = $2, device_id = $3, recorded_by = NULL,
                checked_out_at = COALESCE(checked_out_at, CASE WHEN status <> 'denied' AND checked_in_at < now() - interval '3 hours' AND random() < 0.9
                                                               THEN checked_in_at + make_interval(mins => 45 + floor(random() * 50)::int) END),
                checkout_method = 'biometric'
          WHERE branch_id = $1 AND checked_in_at >= current_date - 60`,
        [b.id, d.name, d.id],
      );
      await q(
        `INSERT INTO biometric_punches (organization_id, device_id, branch_id, user_pin, punched_at, member_id, attendance_id, result)
         SELECT a.organization_id, $1, a.branch_id, m.biometric_id, a.checked_in_at, a.member_id, a.id, CASE WHEN a.status = 'denied' THEN 'denied' ELSE 'check_in' END
           FROM attendance a JOIN members m ON m.id = a.member_id WHERE a.device_id = $1
         UNION ALL
         SELECT a.organization_id, $1, a.branch_id, m.biometric_id, a.checked_out_at, a.member_id, a.id, 'check_out'
           FROM attendance a JOIN members m ON m.id = a.member_id WHERE a.device_id = $1 AND a.checked_out_at IS NOT NULL
         ON CONFLICT DO NOTHING`,
        [d.id],
      );
      // Fingers enrolled on the scanner that nobody has linked in the CRM yet.
      for (const pin of b.code === 'MDH' ? ['612', '618'] : ['455']) {
        for (let k = 0; k < int(2, 5); k++) {
          await q(
            `INSERT INTO biometric_punches (organization_id, device_id, branch_id, user_pin, punched_at, result)
             VALUES ($1,$2,$3,$4, now() - make_interval(days => $5, hours => $6), 'unknown_user') ON CONFLICT DO NOTHING`,
            [org.id, d.id, b.id, pin, k * 2, int(1, 10)],
          );
        }
      }
      await q(`UPDATE biometric_devices SET last_punch_at = (SELECT max(punched_at) FROM biometric_punches WHERE device_id = $1) WHERE id = $1`, [d.id]);
    }
    console.log('Fingerprint scanners at Madhavadhara and Pendurthi with punch history.');
  });
}
