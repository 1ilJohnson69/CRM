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
    const branches = await q(`SELECT id, code, name FROM branches WHERE organization_id = $1 AND code IN ('MRP','SMH') ORDER BY code`, [org.id]);
    for (const b of branches) {
      const [d] = await q(
        `INSERT INTO biometric_devices (organization_id, branch_id, name, connection, serial_number, punch_mode, last_seen_at, last_ip)
         VALUES ($1,$2,$3,'push',$4,'toggle', now() - interval '40 seconds', '192.168.1.201') RETURNING id, name`,
        [org.id, b.id, `${b.name} entrance`, b.code === 'MRP' ? 'CQZ7232460321' : 'CQZ7232460877'],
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
      for (const pin of b.code === 'MRP' ? ['612', '618'] : ['455']) {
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
    console.log('Fingerprint scanners at Marripalem and Simhachalam with punch history.');
  });
}

/**
 * The LYFT GO app's demo people, on the app's test numbers (sign-in code 123456 in development):
 * - 70320 28429 Johnson LG-0412, a LYFT member on an Annual plan (the app's demo history is his)
 * - 90000 00003 Asha LG-0501, joined LYFT today
 * - 90000 00001 Priya LG-0388, a LYFT Quarterly that ended in June
 * - 90000 00004 Ravi at Marripalem and 90000 00005 Lakshmi at Simhachalam: members of branches
 *   without the app, who sign in as new visitors
 * - 90000 00002 Kiran, who used the free day pass in May
 */
export async function seedAppDemo() {
  const org = await one(`SELECT id FROM organizations ORDER BY created_at LIMIT 1`);
  if (!org) return;
  const taken = await one(`SELECT 1 FROM users WHERE organization_id = $1 AND right(regexp_replace(COALESCE(phone, ''), '\\D', '', 'g'), 10) = '7032028429'`, [org.id]);
  if (taken) return;
  const { insertMemberRecord } = await import('./member-records.js');
  const branch = async (code: string) => (await one(`SELECT id FROM branches WHERE organization_id = $1 AND code = $2`, [org.id, code]))?.id as string | undefined;
  const lyft = await branch('LYF');
  const mrp = await branch('MRP');
  const smh = await branch('SMH');
  if (!lyft || !mrp || !smh) return;
  const t = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
  const year = Number(t.slice(0, 4));
  const shift = (d: string, days: number) => new Date(Date.parse(`${d}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
  const yearOn = (d: string) => shift(`${Number(d.slice(0, 4)) + 1}${d.slice(4)}`, -1);
  const demo = { invoice: 'DEMO', receipt: 'RCT-DEMO', key: 'demo' };
  await tx(async (c) => {
    const people = [
      { b: lyft, code: 'LG-0412', name: 'Johnson', phone: '+917032028429', join: `${year}-01-12`, gender: 'male' as const,
        periods: [{ plan: 'Annual', startsOn: `${year}-01-12`, endsOn: yearOn(`${year}-01-12`), amount: 20000, method: 'upi' as const, reference: 'UPI 4417 2210 0412' }] },
      { b: lyft, code: 'LG-0501', name: 'Asha', phone: '+919000000003', join: t, gender: 'female' as const,
        periods: [{ plan: 'Annual', startsOn: t, endsOn: yearOn(t), amount: 20000, method: 'cash' as const }] },
      { b: lyft, code: 'LG-0388', name: 'Priya', phone: '+919000000001', join: `${year}-03-02`, gender: 'female' as const,
        periods: [{ plan: 'Quarterly', startsOn: `${year}-03-02`, endsOn: `${year}-06-01`, amount: 6000, method: 'card' as const }] },
      { b: mrp, code: undefined, name: 'Ravi Teja', phone: '+919000000004', join: shift(t, -200), gender: 'male' as const,
        periods: [{ plan: 'Monthly', startsOn: shift(t, -12), endsOn: shift(t, 18), amount: 1500, method: 'cash' as const }] },
      { b: smh, code: undefined, name: 'Lakshmi Devi', phone: '+919000000005', join: shift(t, -400), gender: 'female' as const,
        periods: [{ plan: 'Quarterly', startsOn: shift(t, -40), endsOn: shift(t, 50), amount: 4000, method: 'upi' as const }] },
    ];
    for (const p of people) {
      await insertMemberRecord(c, org.id, { branchId: p.b, fullName: p.name, phone: p.phone, gender: p.gender, joinDate: p.join, source: 'Walk-in', memberCode: p.code }, p.periods, demo);
    }
    // Kiran: an app visitor whose free day pass was used in May.
    const [g] = (await c.query(`INSERT INTO users (organization_id, kind, full_name, phone, must_change_password) VALUES ($1, 'guest', 'Kiran', '+919000000002', false) RETURNING id`, [org.id])).rows;
    const src = (await c.query(`SELECT id FROM lead_sources WHERE organization_id = $1 AND name = 'LYFT GO app'`, [org.id])).rows[0];
    const [lead] = (await c.query(
      `INSERT INTO leads (organization_id, branch_id, full_name, phone, source_id, goal, stage, notes, created_at)
       VALUES ($1, $2, 'Kiran', '+919000000002', $3, 'Get stronger', 'trial_completed', 'Signed up in the LYFT GO app.', $4::date) RETURNING id`,
      [org.id, lyft, src?.id ?? null, `${year}-05-12`])).rows;
    await c.query(
      `INSERT INTO app_profiles (user_id, organization_id, consent_version, consent_offers, consented_at, about, lead_id)
       VALUES ($1, $2, '2026-10', false, $3::date, '{"name":"Kiran","goal":"get-stronger"}', $4)`,
      [g.id, org.id, `${year}-05-12`, lead.id]);
    await c.query(
      `INSERT INTO day_passes (organization_id, branch_id, code, phone, user_id, lead_id, claimed_on, valid_until, used_at)
       VALUES ($1, $2, 'T-0518', '+919000000002', $3, $4, $5::date, $5::date + 6, ($6::date + time '07:40') AT TIME ZONE 'Asia/Kolkata')`,
      [org.id, lyft, g.id, lead.id, `${year}-05-12`, `${year}-05-18`]);
  });
  console.log('LYFT GO app demo people on the test numbers.');
}
