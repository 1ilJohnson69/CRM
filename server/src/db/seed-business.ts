import { one, tx } from './pool.js';
import { addToDate, round2, today } from '../lib/http.js';
import { ensureExpenseCategories } from '../modules/business/expenses.js';

// Deterministic PRNG so every seed produces the same demo data.
let s = 20265005;
const rand = () => ((s = (s * 1664525 + 1013904223) % 4294967296) / 4294967296);
const pick = <T,>(xs: readonly T[]) => xs[Math.floor(rand() * xs.length)];
const int = (a: number, b: number) => a + Math.floor(rand() * (b - a + 1));

const SALARY: Record<string, [number, string, number | null]> = {
  branch_manager: [45000, 'monthly', null], front_desk: [18000, 'monthly', null], sales: [20000, 'monthly', 2],
  trainer: [26000, 'monthly', 10], nutritionist: [30000, 'monthly', null], accountant: [35000, 'monthly', null],
};
const RENT: Record<string, number> = { LYF: 85000, MDH: 55000, PDT: 45000 };

export async function seedBusiness() {
  const has = await one(`SELECT count(*)::int AS n FROM expenses`);
  if (has!.n > 0) return;
  const org = await one(`SELECT id, loyalty_settings FROM organizations ORDER BY created_at LIMIT 1`);
  if (!org) return;

  await tx(async (c) => {
    const q = (text: string, params: unknown[] = []) => c.query(text, params).then((r) => r.rows);
    const now = today();
    const cats = await ensureExpenseCategories(c, org.id);
    const branches = await q(`SELECT id, code, name FROM branches WHERE organization_id = $1 ORDER BY name`, [org.id]);
    const admin = (await q(`SELECT u.id FROM users u JOIN roles r ON r.id = u.role_id WHERE r.key = 'super_admin' AND u.organization_id = $1 LIMIT 1`, [org.id]))[0];
    const counters: Record<string, number> = Object.fromEntries((await q(`SELECT key, value FROM counters WHERE organization_id = $1`, [org.id])).map((r: any) => [r.key, Number(r.value)]));
    const docNo = (prefix: string, key: string, date: string) => {
      const year = date.slice(0, 4);
      const k = `${key}:${year}`;
      counters[k] = (counters[k] ?? 0) + 1;
      return `${prefix}-${year}-${String(counters[k]).padStart(5, '0')}`;
    };
    const ts = (date: string, hour: number, min = int(0, 59)) => `${date} ${String(hour).padStart(2, '0')}:${String(min).padStart(2, '0')}:00+05:30`;

    // ---------------------------------------------------------- employees --
    const staff = await q(
      `SELECT u.id, u.full_name, r.key, (SELECT min(sb.branch_id::text) FROM staff_branches sb WHERE sb.user_id = u.id) AS branch_id
         FROM users u JOIN roles r ON r.id = u.role_id WHERE u.organization_id = $1 AND u.kind = 'staff'`,
      [org.id],
    );
    for (const st of staff) {
      const sal = SALARY[st.key];
      if (!sal) continue;
      const amount = sal[0] + int(-3, 6) * 1000;
      st.salary = amount;
      await q(
        `INSERT INTO employees (user_id, salary, salary_type, commission_pct, emergency_contact) VALUES ($1,$2,$3,$4,$5)
         ON CONFLICT (user_id) DO UPDATE SET salary = EXCLUDED.salary, salary_type = EXCLUDED.salary_type, commission_pct = EXCLUDED.commission_pct,
                                             emergency_contact = COALESCE(employees.emergency_contact, EXCLUDED.emergency_contact)`,
        [st.id, amount, sal[1], sal[2], `Family · +9198${int(10000000, 99999999)}`],
      );
    }


    const expense = async (b: string, cat: string, amount: number, date: string, e: Record<string, unknown> = {}) => {
      const [r] = await q(
        `INSERT INTO expenses (organization_id, branch_id, category_id, expense_number, amount, expense_date, vendor, supplier_id, employee_id, salary_month, method, reference, description, recorded_by, created_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15) RETURNING id`,
        [org.id, b, cats[cat], docNo('EXP', 'expense', date), round2(amount), date, e.vendor ?? null, e.supplierId ?? null, e.employeeId ?? null, e.salaryMonth ?? null,
          e.method ?? 'bank_transfer', (e.method ?? 'bank_transfer') === 'cash' ? null : `UTR${int(100000000, 999999999)}`, e.description ?? null, admin.id, ts(date, 11)],
      );
      return r.id;
    };

    // Members who shop, per branch, with an in-memory points balance for redemptions.
    const members = await q(
      `SELECT m.id, m.branch_id, u.full_name FROM members m JOIN users u ON u.id = m.user_id JOIN member_current_membership cm ON cm.member_id = m.id
        WHERE m.organization_id = $1 AND cm.status IN ('active','expiring_soon','frozen')`,
      [org.id],
    );
    const settings = org.loyalty_settings;

    // ------------------------------------------------ loyalty backfill (history) --
    await q(
      `INSERT INTO loyalty_transactions (organization_id, member_id, branch_id, reason, points, source_key, description, invoice_id, created_at)
       SELECT p.organization_id, p.member_id, p.branch_id, 'purchase', floor(p.amount / 100 * $2)::int, 'payment:' || p.id,
              'Payment ' || p.receipt_number || ' (' || i.invoice_number || ')', i.id, p.paid_at
         FROM payments p JOIN invoices i ON i.id = p.invoice_id
        WHERE p.organization_id = $1 AND p.status = 'recorded' AND p.member_id IS NOT NULL AND floor(p.amount / 100 * $2) > 0`,
      [org.id, settings.pointsPer100],
    );
    await q(
      `INSERT INTO loyalty_transactions (organization_id, member_id, branch_id, reason, points, source_key, description, invoice_id, created_at)
       SELECT DISTINCT ON (ms.id) ms.organization_id, ms.member_id, ms.branch_id, 'renewal', $2, 'membership:' || ms.id, 'Renewal bonus — thanks for staying with us', i.id,
              (SELECT max(p.paid_at) FROM payments p WHERE p.invoice_id = i.id AND p.status = 'recorded')
         FROM memberships ms JOIN invoice_items ii ON ii.membership_id = ms.id JOIN invoices i ON i.id = ii.invoice_id
        WHERE ms.organization_id = $1 AND ms.kind = 'renewal' AND i.status = 'paid'`,
      [org.id, settings.renewalPoints],
    );
    for (const m of settings.milestones) {
      await q(
        `INSERT INTO loyalty_transactions (organization_id, member_id, branch_id, reason, points, source_key, description, created_at)
         SELECT $1, x.member_id, x.branch_id, 'attendance_milestone', $3, $4, $5, x.checked_in_at
           FROM (SELECT a.member_id, a.branch_id, a.checked_in_at, row_number() OVER (PARTITION BY a.member_id ORDER BY a.checked_in_at) AS n
                   FROM attendance a WHERE a.organization_id = $1 AND a.status <> 'denied') x
          WHERE x.n = $2`,
        [org.id, m.visits, m.points, `visits:${m.visits}`, `${m.visits} visits milestone`],
      );
    }
    // Community events and challenges.
    const challengers = [...members].sort(() => rand() - 0.5).slice(0, 36);
    for (const [i, m] of challengers.entries()) {
      const isEvent = i % 3 === 0;
      await q(
        `INSERT INTO loyalty_transactions (organization_id, member_id, branch_id, reason, points, description, created_by, created_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
        [org.id, m.id, m.branch_id, isEvent ? 'event' : 'challenge', isEvent ? 150 : 300,
          isEvent ? 'LYFT GO Anniversary 5K — finisher' : '30-day Summer Shred Challenge — completed', admin.id, ts(addToDate(now, 'day', isEvent ? -40 : -62), 19)],
      );
    }

    // ------------------------------------------------------------ expenses --
    for (let mo = 6; mo >= 0; mo--) {
      const first = addToDate(`${now.slice(0, 8)}01`, 'month', -mo);
      const at = (day: number) => {
        const d = addToDate(first, 'day', day - 1);
        return d <= now ? d : null;
      };
      for (const b of branches) {
        const code = String(b.code).slice(0, 3).toUpperCase();
        const rentOn = at(3);
        if (rentOn) await expense(b.id, 'rent', RENT[code] ?? 75000, rentOn, { vendor: `${b.name} property owner`, description: `Rent — ${b.name}` });
        const power = at(9);
        if (power) await expense(b.id, 'utilities', int(22, 34) * 1000 + int(0, 999), power, { vendor: 'APEPDCL', description: 'Electricity' });
        const water = at(12);
        if (water) await expense(b.id, 'utilities', int(3, 5) * 1000 + 499, water, { vendor: 'ACT Fibernet & GVMC', description: 'Internet and water', method: 'upi' });
        for (let k = 0; k < int(0, 2); k++) {
          const on = at(int(4, 27));
          if (on) await expense(b.id, 'maintenance', int(3, 22) * 1000, on, {
            vendor: pick(['CoolAir Services', 'ProFit Equipment Care', 'Sparkle Housekeeping', 'Sharma Electricals']),
            description: pick(['AC servicing', 'Treadmill belt replacement', 'Deep cleaning', 'Cable machine repair', 'Plumbing repair']), method: pick(['upi', 'cash', 'bank_transfer']),
          });
        }
        if (rand() < 0.7) {
          const on = at(int(5, 20));
          if (on) await expense(b.id, 'marketing', int(6, 22) * 1000, on, { vendor: pick(['Meta Ads', 'Google Ads', 'Print Hub', 'Society event sponsorship']), description: pick(['Instagram lead campaign', 'Flyers and standees', 'Search ads', 'Apartment fitness camp']), method: 'card' });
        }
        if (rand() < 0.12) {
          const on = at(int(5, 25));
          if (on) await expense(b.id, 'equipment', int(25, 90) * 1000, on, { vendor: 'FitGear Wholesale', description: pick(['Dumbbell set 2.5–25 kg', 'Commercial spin bike', 'Plate-loaded hack squat', 'Rubber flooring tiles']) });
        }
        const misc = at(int(10, 25));
        if (misc) await expense(b.id, 'other', int(2, 6) * 1000, misc, { vendor: 'Local vendors', description: pick(['Pantry and cleaning supplies', 'Printer cartridges', 'First-aid restock']), method: 'cash' });
      }
      // Salaries for the previous month, paid on the 1st.
      if (mo > 0) {
        const month = addToDate(first, 'month', -0);
        const payDay = addToDate(month, 'month', 1);
        if (payDay <= now) {
          for (const st of staff.filter((x: any) => x.salary)) {
            await expense(st.branch_id ?? branches[0].id, 'salaries', st.salary, payDay, {
              vendor: st.full_name, employeeId: st.id, salaryMonth: month,
              description: `Salary for ${new Date(`${month}T00:00:00Z`).toLocaleDateString('en-IN', { month: 'long', year: 'numeric', timeZone: 'UTC' })}`,
            });
          }
        }
      }
    }

    // ------------------------------------------------------------ referrals --
    // Members who came in through a referral get linked to a member who joined earlier.
    const referred = await q(
      `SELECT m.id, m.branch_id, m.join_date, u.full_name, u.phone FROM members m JOIN users u ON u.id = m.user_id
        WHERE m.organization_id = $1 AND m.source = 'Referral' AND NOT EXISTS (SELECT 1 FROM referrals r WHERE r.referred_member_id = m.id)
        ORDER BY m.join_date`,
      [org.id],
    );
    const pool_ = await q(`SELECT id, branch_id, join_date FROM members WHERE organization_id = $1`, [org.id]);
    // A handful of loyal members bring in most referrals.
    const champions = new Map<string, string[]>();
    for (const b of branches) champions.set(b.id, pool_.filter((m: any) => m.branch_id === b.id).sort(() => rand() - 0.5).slice(0, 6).map((m: any) => m.id));
    for (const m of referred) {
      const candidates = pool_.filter((x: any) => x.branch_id === m.branch_id && x.join_date < m.join_date && x.id !== m.id);
      if (!candidates.length) continue;
      const champs = (champions.get(m.branch_id) ?? []).filter((id) => candidates.some((x: any) => x.id === id));
      const referrer = champs.length && rand() < 0.6 ? pick(champs) : pick(candidates).id;
      const paid = await one(
        `SELECT min(p.paid_at) AS at FROM invoices i JOIN invoice_items ii ON ii.invoice_id = i.id JOIN payments p ON p.invoice_id = i.id
          WHERE i.member_id = $1 AND i.status = 'paid' AND ii.membership_id IS NOT NULL`,
        [m.id],
        c,
      );
      const status = !paid?.at ? 'joined' : rand() < 0.9 ? 'rewarded' : 'verified';
      const [r] = await q(
        `INSERT INTO referrals (organization_id, branch_id, referrer_member_id, referred_name, referred_phone, referred_member_id, status, source, joined_at, verified_at, rewarded_at,
                                reward_points, referee_points, created_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,'member',$8::date,$9,$10,$11,$12,$8::date - 3) RETURNING id`,
        [org.id, m.branch_id, referrer, m.full_name, m.phone, m.id, status, m.join_date, paid?.at ?? null, status === 'rewarded' ? paid!.at : null,
          status === 'rewarded' ? settings.referralPoints : null, status === 'rewarded' ? settings.refereePoints : null],
      );
      await q(`UPDATE members SET referred_by_member_id = $2 WHERE id = $1`, [m.id, referrer]);
      if (status === 'rewarded') {
        await q(
          `INSERT INTO loyalty_transactions (organization_id, member_id, branch_id, reason, points, source_key, description, created_at) VALUES
             ($1,$2,$3,'referral',$4,$5,$6,$7), ($1,$8,$3,'referral_welcome',$9,$5,'Welcome bonus for joining through a referral',$7)`,
          [org.id, referrer, m.branch_id, settings.referralPoints, `referral:${r.id}`, `Referral reward — ${m.full_name} joined`, paid!.at, m.id, settings.refereePoints],
        );
      }
    }
    // On a fresh database the migration ran before any leads existed.
    await q(
      `INSERT INTO referrals (organization_id, branch_id, referrer_member_id, referred_name, referred_phone, lead_id, referred_member_id, status, source, joined_at, created_at)
       SELECT l.organization_id, l.branch_id, l.referred_by_member_id, l.full_name, l.phone, l.id,
              CASE WHEN l.converted_member_id <> l.referred_by_member_id THEN l.converted_member_id END,
              CASE WHEN l.converted_member_id IS NOT NULL AND l.converted_member_id <> l.referred_by_member_id THEN 'joined'
                   WHEN l.stage = 'lost' THEN 'rejected' ELSE 'pending' END,
              'lead', l.converted_at, l.created_at
         FROM leads l
        WHERE l.organization_id = $1 AND l.referred_by_member_id IS NOT NULL
          AND NOT EXISTS (SELECT 1 FROM referrals r WHERE r.referred_member_id = l.converted_member_id)
       ON CONFLICT DO NOTHING`,
      [org.id],
    );
    await q(`UPDATE referrals SET rejected_reason = 'Lead lost' WHERE organization_id = $1 AND status = 'rejected' AND rejected_reason IS NULL`, [org.id]);
    await q(`UPDATE members m SET referred_by_member_id = r.referrer_member_id FROM referrals r WHERE r.referred_member_id = m.id AND m.referred_by_member_id IS NULL`);
    // Lead referrals that converted and paid are verified and rewarded.
    const fromLeads = await q(
      `SELECT r.id, r.referrer_member_id, r.referred_member_id, r.referred_name, r.branch_id,
              (SELECT min(p.paid_at) FROM invoices i JOIN invoice_items ii ON ii.invoice_id = i.id JOIN payments p ON p.invoice_id = i.id
                WHERE i.member_id = r.referred_member_id AND i.status = 'paid' AND ii.membership_id IS NOT NULL) AS paid_at
         FROM referrals r WHERE r.organization_id = $1 AND r.status = 'joined' AND r.source = 'lead'`,
      [org.id],
    );
    for (const [i, r] of fromLeads.entries()) {
      if (!r.paid_at || i % 4 === 0) continue; // a few left for staff to verify
      await q(`UPDATE referrals SET status = 'rewarded', verified_at = $2, rewarded_at = $2, reward_points = $3, referee_points = $4 WHERE id = $1`, [r.id, r.paid_at, settings.referralPoints, settings.refereePoints]);
      await q(
        `INSERT INTO loyalty_transactions (organization_id, member_id, branch_id, reason, points, source_key, description, created_at) VALUES
           ($1,$2,$3,'referral',$4,$5,$6,$7), ($1,$8,$3,'referral_welcome',$9,$5,'Welcome bonus for joining through a referral',$7)`,
        [org.id, r.referrer_member_id, r.branch_id, settings.referralPoints, `referral:${r.id}`, `Referral reward — ${r.referred_name} joined`, r.paid_at, r.referred_member_id, settings.refereePoints],
      );
    }

    for (const [k, v] of Object.entries(counters)) {
      await q(`INSERT INTO counters (organization_id, key, value) VALUES ($1,$2,$3) ON CONFLICT (organization_id, key) DO UPDATE SET value = EXCLUDED.value`, [org.id, k, v]);
    }
    console.log('Business data: employees, expenses, loyalty and referrals seeded.');
  });
}
