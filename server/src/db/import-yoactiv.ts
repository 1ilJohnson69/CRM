/*
 * Brings a branch over from YoActiv: its client list and its whole payment history.
 *
 *   npm run import:yoactiv -- --branch Marripalem \
 *     --members "Export Member….xls" \
 *     --payments "Service Payment Mode Report….xls" "…" "Payments Collected Report….xls" \
 *     [--active "Export Member (active)….xls"] [--report ~/Desktop/marripalem-import.txt] [--commit]
 *
 * --members   YoActiv's member export: every client, active and inactive, with the number they're enrolled
 *             under on the fingerprint scanner (Attendance_Id).
 * --payments  every payment report, any years, in any order. Two kinds are read:
 *             "Service Payment Mode Report": each payment with its plan and the plan's start and end dates;
 *             "Payments Collected Report" (older years): the plan's length only, so the period is taken to
 *             start on the purchase date. A payment that appears in two files is counted once.
 * --active    optional: YoActiv's list of active clients, to compare with who is running by the dates.
 * --report    writes every match, merge and problem, by name, to this file. Keep it out of the repository:
 *             like the exports, it holds members' names and phone numbers.
 *
 * A dry run unless --commit; a commit is all or nothing. Gym and group plans become membership periods
 * (status then follows from the dates), each YoActiv bill becomes one bill carrying all its instalments, and
 * YoActiv's bill and receipt numbers are kept on them. Personal training is kept as paid history with the
 * trainer's name: the CRM's PT packages count sessions, which YoActiv doesn't record, so the report lists who
 * has PT running for the desk to set up.
 */
import fs from 'node:fs';
import path from 'node:path';
import { one, pool, query, tx } from './pool.js';
import { insertImportedBill, insertMemberRecord, type ImportedBill, type Method } from './member-records.js';
import { GENDER, METHOD, nameKey, parseDate, parsePhone, parseRupees, readTable, unsuffix } from './import-helpers.js';

const args = process.argv.slice(2);
const home = (f: string) => f.replace(/^~/, process.env.HOME ?? '~');
const arg = (k: string) => { const i = args.indexOf(`--${k}`); return i >= 0 && args[i + 1] && !args[i + 1].startsWith('--') ? home(args[i + 1]) : null; };
const list = (k: string) => {
  const i = args.indexOf(`--${k}`);
  if (i < 0) return [];
  const out: string[] = [];
  for (let j = i + 1; j < args.length && !args[j].startsWith('--'); j++) out.push(home(args[j]));
  return out;
};
const BRANCH = arg('branch');
const MEMBERS = arg('members');
const PAYMENTS = list('payments');
const ACTIVE = arg('active');
const REPORT = arg('report');
const COMMIT = args.includes('--commit');

const todayIst = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date());
const ten = (raw: string) => unsuffix(raw).replace(/\D/g, '').slice(-10);
const rupees = (n: number) => `₹${Math.round(n).toLocaleString('en-IN')}`;
const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
const fmt = (d: string) => new Date(`${d}T00:00:00Z`).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });

/** A table with its headings normalised (lower case, letters and digits only). */
function load(file: string) {
  const rows = readTable(file).filter((r) => r.some((c) => c.trim()));
  const width = Math.max(...rows.map((r) => r.length));
  const at = rows.findIndex((r) => r.length === width && r.filter((c) => c.trim()).length >= width - 2);
  const head = rows[at].map((h) => h.toLowerCase().replace(/[^a-z0-9]/g, ''));
  const body = rows.slice(at + 1).filter((r) => r.length === width);
  return { head, body, get: (r: string[], ...names: string[]) => { for (const n of names) { const i = head.indexOf(n); if (i >= 0) return (r[i] ?? '').trim(); } return ''; } };
}

interface Service { kind: 'gym' | 'group' | 'pt'; plan: string; startsOn: string; endsOn: string; trainer: string | null; inferred: boolean }
interface Row {
  file: string; memberId: string; name: string; phoneRaw: string; email: string; bill: string; billType: string; type: string;
  purchaseOn: string | null; paidOn: string; amount: number; method: Method; receipt: string | null; service: Service | null; salesRep: string | null;
}

/** "gym workout-3 months, start date : 31-12-2021, end date : 30-03-2022, status : expired, pt staff : …" */
function parseService(details: string): Service | null {
  const m = details.match(/service\s*:\s*([^,]+)/i);
  const s = details.match(/start\s*date\s*:\s*([^,]+)/i);
  const e = details.match(/end\s*date\s*:\s*([^,]+)/i);
  if (!m || !s || !e) return null;
  const startsOn = parseDate(s[1]);
  const endsOn = parseDate(e[1]);
  if (!startsOn || !endsOn || endsOn < startsOn) return null;
  const raw = m[1].trim();
  const [base, ...rest] = raw.split('-');
  const kind = /personal (training|session)|individual training/i.test(raw) && !/^gym/i.test(base.trim()) ? 'pt' : /group/i.test(base) ? 'group' : 'gym';
  const trainer = details.match(/pt\s*staff\s*:\s*([^,]*)/i)?.[1].trim() || null;
  return { kind, plan: rest.length ? `${cap(base.trim())} (${rest.join('-').trim()})` : cap(raw), startsOn, endsOn, trainer, inferred: false };
}

/** The older report gives only the plan's length ("12 Months", "1 Month"): the period starts on the purchase date. */
function inferService(variation: string, purchaseOn: string | null): Service | null {
  const n = Number(variation.match(/(\d+)\s*month/i)?.[1] ?? (/year/i.test(variation) ? 12 : NaN));
  if (!purchaseOn || !n) return null;
  const [y, m, d] = purchaseOn.split('-').map(Number);
  const end = new Date(Date.UTC(y, m - 1 + n, d));
  if (end.getUTCDate() !== d) end.setUTCDate(0); // 31 Jan + 1 month → the last day of February
  end.setUTCDate(end.getUTCDate() - 1);
  return { kind: 'gym', plan: `Gym workout (${n} month${n > 1 ? 's' : ''})`, startsOn: purchaseOn, endsOn: end.toISOString().slice(0, 10), trainer: null, inferred: true };
}

interface Person {
  key: string; name: string; phoneTen: string; phone: string | null; email: string | null; gender: 'male' | 'female' | 'other' | null; dob: string | null;
  address: string | null; source: string | null; biometricId: string | null; legacyIds: string[]; rows: Row[]; notes: string[]; fromExport: boolean;
  joinedOn: string | null; joinEstimated: boolean; bills: ImportedBill[]; lastEnd: string | null; ptUntil: { until: string; trainer: string | null } | null;
}

async function main() {
  if (!BRANCH || !MEMBERS || !PAYMENTS.length) {
    console.log('Usage: npm run import:yoactiv -- --branch <name or code> --members export.xls --payments report.xls [more…] [--active active.xls] [--report out.txt] [--commit]');
    process.exit(1);
  }
  const org = await one(`SELECT id FROM organizations ORDER BY created_at LIMIT 1`);
  if (!org) throw new Error('No organisation in this database.');
  const branch = await one(`SELECT id, name, code FROM branches WHERE organization_id = $1 AND (lower(name) = lower($2) OR lower(code) = lower($2))`, [org.id, BRANCH]);
  if (!branch) throw new Error(`No branch "${BRANCH}".`);
  const notes: string[] = []; // the report: by name, written to --report only
  const say = (s: string) => notes.push(s);

  // ---- the client list
  const ex = load(MEMBERS);
  if (!ex.head.includes('attendanceid') || !ex.head.includes('mobile')) throw new Error(`${path.basename(MEMBERS)} isn't YoActiv's member export (no Mobile / Attendance_Id columns).`);
  const people: Person[] = [];
  for (const r of ex.body) {
    const name = ex.get(r, 'name').replace(/\s+/g, ' ');
    if (!name) continue;
    const rawPhone = unsuffix(ex.get(r, 'mobile'));
    const loc = ex.get(r, 'location');
    const addr = ex.get(r, 'address');
    const src = ex.get(r, 'lsourname', 'source');
    let dob = parseDate(ex.get(r, 'birthday', 'dob'));
    if (dob && dob > new Date(Date.now() - 10 * 365.25 * 86_400_000).toISOString().slice(0, 10)) { say(`${name}: birthday ${dob} can't be right; left empty`); dob = null; }
    const email = unsuffix(ex.get(r, 'email')).toLowerCase();
    people.push({
      key: `x${people.length}`, name, phoneTen: ten(rawPhone), phone: parsePhone(rawPhone), email: /^[^@\s]+@[^@\s]+\.[a-z]{2,}$/i.test(email) ? email : null,
      gender: GENDER(ex.get(r, 'gender')), dob, address: [addr, loc && !addr.toLowerCase().includes(loc.toLowerCase()) ? loc : ''].filter(Boolean).join(', ') || null,
      source: src && src !== '-' ? src : null, biometricId: ex.get(r, 'attendanceid') || null, legacyIds: [], rows: [], notes: [], fromExport: true,
      joinedOn: null, joinEstimated: false, bills: [], lastEnd: null, ptUntil: null,
    });
  }

  // ---- the payments
  const rows: Row[] = [];
  let otherBranch = 0;
  let zero = 0;
  const label = branch.name.toLowerCase();
  for (const file of PAYMENTS) {
    const t = load(file);
    const spmr = t.head.includes('servicedetails');
    const pcr = t.head.includes('servicevariation');
    if (!spmr && !pcr) throw new Error(`${path.basename(file)} isn't a payment report this import reads.`);
    let mine = 0;
    for (const r of t.body) {
      const where = t.get(r, 'branch', 'branchlocation').toLowerCase();
      if (where && !where.includes(label)) { otherBranch++; continue; }
      const amount = parseRupees(t.get(r, spmr ? 'paidamount' : 'paid')) ?? 0;
      const paidOn = parseDate(t.get(r, 'paiddate'));
      if (!paidOn) { say(`${path.basename(file)}: a payment with no readable date (bill ${t.get(r, 'billno')}), skipped`); continue; }
      if (amount <= 0) { zero++; continue; }
      const purchaseOn = parseDate(t.get(r, 'purchasedate'));
      mine++;
      rows.push({
        file: path.basename(file), memberId: t.get(r, 'memberid'), name: t.get(r, 'membername').replace(/\s+/g, ' '),
        phoneRaw: t.get(r, 'mobile', 'contactnumber'), email: t.get(r, 'mail', 'email'), bill: t.get(r, 'billno').toLowerCase(),
        billType: spmr ? t.get(r, 'billtype').toLowerCase() : (/new/i.test(t.get(r, 'type')) ? 'new bill' : t.get(r, 'type').toLowerCase()),
        type: spmr ? t.get(r, 'type').toLowerCase() : 'new payment', purchaseOn, paidOn, amount, method: METHOD(t.get(r, 'paymode')),
        receipt: spmr ? t.get(r, 'receiptno') || null : null,
        service: spmr ? parseService(t.get(r, 'servicedetails')) : inferService(t.get(r, 'servicevariation'), purchaseOn),
        salesRep: t.get(r, 'salesrepname') || null,
      });
    }
    if (!mine && t.body.length) throw new Error(`${path.basename(file)} has no payments for ${branch.name}.`);
  }
  const seen = new Set<string>();
  const payments = rows.filter((r) => {
    const k = [r.memberId, r.bill, r.receipt, r.amount, r.paidOn].join('|');
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
  const repeats = rows.length - payments.length;

  // ---- who paid: one YoActiv member id is one person; find them in the client list by phone and name
  const byPhone = new Map<string, Person[]>();
  for (const p of people) if (p.phoneTen) byPhone.set(p.phoneTen, [...(byPhone.get(p.phoneTen) ?? []), p]);
  const payers = new Map<string, Row[]>();
  for (const r of payments) payers.set(r.memberId || `${ten(r.phoneRaw)}|${nameKey(r.name)}`, [...(payers.get(r.memberId || `${ten(r.phoneRaw)}|${nameKey(r.name)}`) ?? []), r]);
  let matched = 0;
  let added = 0;
  for (const [id, rs] of payers) {
    const r0 = rs[0];
    const cands = byPhone.get(ten(r0.phoneRaw)) ?? [];
    const nk = nameKey(r0.name);
    let p = cands.find((c) => nameKey(c.name) === nk)
      ?? (cands.length === 1 ? cands[0] : undefined)
      ?? cands.find((c) => nameKey(c.name).startsWith(nk.slice(0, 5)) || nk.startsWith(nameKey(c.name).slice(0, 5)));
    if (p && cands.length === 1 && nameKey(p.name) !== nk) say(`${r0.name} (YoActiv ${id}) matched to ${p.name} by phone; the names differ`);
    if (!p) {
      const rawPhone = unsuffix(r0.phoneRaw);
      p = {
        key: `p${id}`, name: r0.name, phoneTen: ten(rawPhone), phone: parsePhone(rawPhone), email: unsuffix(r0.email).toLowerCase() || null, gender: null, dob: null,
        address: null, source: null, biometricId: null, legacyIds: [], rows: [], notes: ['Not in YoActiv\'s client list: brought over from its payment reports'], fromExport: false,
        joinedOn: null, joinEstimated: false, bills: [], lastEnd: null, ptUntil: null,
      };
      if (p.email && !/^[^@\s]+@[^@\s]+\.[a-z]{2,}$/i.test(p.email)) p.email = null;
      people.push(p);
      added++;
      say(`${r0.name} (YoActiv ${id}): paid but isn't in the client list; added without a fingerprint number`);
    } else matched++;
    if (id && !id.includes('|') && !p.legacyIds.includes(id)) p.legacyIds.push(id);
    p.rows.push(...rs);
  }
  for (const p of people) if (p.legacyIds.length > 1) { say(`${p.name}: two YoActiv records (${p.legacyIds.join(', ')}) merged into one member`); p.notes.push(`YoActiv records ${p.legacyIds.join(' and ')}`); }

  // ---- bills: a YoActiv bill (with all its instalments) per plan; payments with no plan join their bill's plan
  let instalments = 0;
  let noPlan = 0;
  let upgrades = 0;
  for (const p of people) {
    const groups = new Map<string, Row[]>();
    for (const r of p.rows) {
      const sig = r.service ? `${r.service.plan}|${r.service.startsOn}|${r.service.endsOn}` : '';
      groups.set(`${r.bill}#${sig}`, [...(groups.get(`${r.bill}#${sig}`) ?? []), r]);
    }
    for (const [k, rs] of [...groups]) {
      if (!k.endsWith('#')) continue;
      const bill = k.slice(0, -1);
      const homes = [...groups.keys()].filter((g) => g !== k && g.startsWith(`${bill}#`));
      if (homes.length === 1) { groups.get(homes[0])!.push(...rs); groups.delete(k); }
    }
    const list = [...groups.values()].map((rs) => rs.sort((a, b) => a.paidOn.localeCompare(b.paidOn)));
    list.sort((a, b) => ((a[0].service?.startsOn ?? a[0].purchaseOn ?? a[0].paidOn).localeCompare(b[0].service?.startsOn ?? b[0].purchaseOn ?? b[0].paidOn)));
    let firstMembership = true;
    for (const rs of list) {
      const r0 = rs[0];
      const s = rs.find((r) => r.service)?.service ?? null;
      if (rs.length > 1) instalments++;
      const bits = [`From YoActiv: bill ${r0.bill}`, r0.billType, s?.inferred ? 'period taken from the purchase date and plan length' : '', r0.salesRep ? `sold by ${r0.salesRep}` : ''].filter(Boolean);
      const bill: ImportedBill = {
        issueOn: r0.purchaseOn && r0.purchaseOn <= r0.paidOn ? r0.purchaseOn : r0.paidOn,
        notes: bits.join(' · '),
        line: { type: 'other', description: 'Payment recorded in YoActiv without a plan' },
        payments: rs.map((r) => ({ amount: r.amount, paidOn: r.paidOn, method: r.method, reference: r.receipt || r.bill || null, notes: r.type !== 'new payment' ? `YoActiv: ${r.type}` : null })),
      };
      if (s && (s.kind === 'gym' || s.kind === 'group')) {
        // YoActiv shows an upgraded bill's new plan on every payment of it: the top-up marks it
        const upgraded = rs.some((r) => r.billType === 'upgrade' || r.type === 'upgraded');
        const kind = firstMembership ? 'new' : upgraded ? 'upgrade' : 'renewal';
        if (upgraded) upgrades++;
        // a second bill for an identical period points at the first's membership (worked out at the commit)
        bill.line = { type: 'membership', plan: s.plan, startsOn: s.startsOn, endsOn: s.endsOn, kind };
        firstMembership = false;
        if (!p.lastEnd || s.endsOn > p.lastEnd) p.lastEnd = s.endsOn;
      } else if (s) {
        bill.line = { type: 'pt', description: `${s.plan}, ${fmt(s.startsOn)} to ${fmt(s.endsOn)}${s.trainer ? ` · trainer ${s.trainer}` : ''}` };
        if (s.endsOn >= todayIst && (!p.ptUntil || s.endsOn > p.ptUntil.until)) p.ptUntil = { until: s.endsOn, trainer: s.trainer };
      } else noPlan++;
      p.bills.push(bill);
      const start = s?.startsOn ?? bill.issueOn;
      if (!p.joinedOn || start < p.joinedOn) p.joinedOn = start;
    }
  }

  // ---- clients with no payment: their joining date from the fingerprint numbers around theirs (given in order)
  const enrolled = people.filter((p) => p.biometricId && /^\d+$/.test(p.biometricId)).sort((a, b) => Number(a.biometricId) - Number(b.biometricId));
  enrolled.forEach((p, i) => {
    if (p.joinedOn) return;
    for (let j = 1; j < enrolled.length; j++) {
      const near = enrolled[i - j]?.joinedOn ?? enrolled[i + j]?.joinedOn;
      if (near) { p.joinedOn = near; p.joinEstimated = true; p.notes.push('Joining date estimated from the fingerprint numbers around theirs (no payment on record in YoActiv)'); break; }
    }
  });

  // ---- one phone and one email per person: a shared one stays with whoever was a member most recently
  const ranked = [...people].sort((a, b) => (b.lastEnd ?? '').localeCompare(a.lastEnd ?? ''));
  const phoneOwner = new Map<string, Person>();
  const emailOwner = new Map<string, Person>();
  for (const p of ranked) {
    if (p.phone) {
      const o = phoneOwner.get(p.phone);
      if (o) { p.notes.push(`Shares phone ${p.phone} with ${o.name}`); say(`${p.name}: shares ${p.phone} with ${o.name}, who keeps it`); p.phone = null; } else phoneOwner.set(p.phone, p);
    }
    if (p.email) {
      const o = emailOwner.get(p.email);
      if (o) { p.notes.push(`Shares email ${p.email} with ${o.name}`); p.email = null; } else emailOwner.set(p.email, p);
    }
  }

  // ---- already in the CRM: brought over before, or the phone / email / fingerprint belongs to someone else
  const existing = await query(
    `SELECT m.legacy_id, m.branch_id, m.member_code, m.biometric_id, b.name AS branch_name, right(regexp_replace(COALESCE(u.phone, ''), '\\D', '', 'g'), 10) AS ten
       FROM members m JOIN users u ON u.id = m.user_id JOIN branches b ON b.id = m.branch_id WHERE m.organization_id = $1`, [org.id]);
  const takenPhones = new Map<string, string>((await query(
    `SELECT right(regexp_replace(phone, '\\D', '', 'g'), 10) AS ten, full_name, kind FROM users WHERE organization_id = $1 AND phone IS NOT NULL AND kind <> 'guest'`, [org.id]))
    .map((r) => [r.ten, `${r.full_name}${r.kind === 'staff' ? ' (staff)' : ''}`]));
  const takenEmails = new Map<string, string>((await query(`SELECT lower(email) AS e, full_name FROM users WHERE organization_id = $1 AND email IS NOT NULL`, [org.id])).map((r) => [r.e, r.full_name]));
  const pins = new Set(existing.filter((e) => e.branch_id === branch.id && e.biometric_id).map((e) => e.biometric_id));
  const fresh: Person[] = [];
  let already = 0;
  for (const p of people) {
    const pt = p.phone?.slice(3);
    if (existing.some((e) => e.branch_id === branch.id && ((e.legacy_id && p.legacyIds.includes(e.legacy_id)) || (pt && e.ten === pt)))) { already++; continue; }
    if (pt && takenPhones.has(pt)) { p.notes.push(`Phone ${p.phone} is already ${takenPhones.get(pt)}'s in the CRM`); say(`${p.name}: ${p.phone} already belongs to ${takenPhones.get(pt)}; left off`); p.phone = null; }
    if (p.email && takenEmails.has(p.email)) { p.notes.push(`Email ${p.email} is already ${takenEmails.get(p.email)}'s in the CRM`); p.email = null; }
    if (p.biometricId && pins.has(p.biometricId)) { say(`${p.name}: fingerprint no. ${p.biometricId} is already taken at ${branch.name}; left empty`); p.biometricId = null; }
    if (p.biometricId) pins.add(p.biometricId);
    fresh.push(p);
  }

  // ---- the report
  const running = fresh.filter((p) => p.lastEnd && p.lastEnd >= todayIst);
  const soon = running.filter((p) => (Date.parse(p.lastEnd!) - Date.parse(todayIst)) / 86_400_000 <= 30);
  const pt = fresh.filter((p) => p.ptUntil);
  const allPay = fresh.flatMap((p) => p.bills.flatMap((b) => b.payments));
  const byMethod = new Map<string, number>();
  for (const x of allPay) byMethod.set(x.method, (byMethod.get(x.method) ?? 0) + 1);
  const plans = new Map<string, number>();
  for (const p of fresh) for (const b of p.bills) if (b.line.type === 'membership') plans.set(b.line.plan, (plans.get(b.line.plan) ?? 0) + 1);
  const first = payments.map((r) => r.paidOn).sort()[0];
  const lastPaid = payments.map((r) => r.paidOn).sort().at(-1);

  console.log(`\nYoActiv → ${branch.name}${COMMIT ? '' : '  (dry run)'}`);
  console.log(`Client list:            ${ex.body.length} clients (${path.basename(MEMBERS)})`);
  console.log(`Payment reports:        ${PAYMENTS.length} files, ${rows.length} payments; ${repeats} repeated in two files${otherBranch ? `, ${otherBranch} for another branch` : ''}${zero ? `, ${zero} of ₹0` : ''} left out`);
  console.log(`                        ${payments.length} payments, ${first} to ${lastPaid}, ${rupees(payments.reduce((s, r) => s + r.amount, 0))}`);
  console.log(`Payers:                 ${payers.size}: ${matched} found in the client list, ${added} only in the payment reports`);
  console.log(`Clients with no payment: ${fresh.filter((p) => !p.bills.length).length} (joining date estimated for ${fresh.filter((p) => p.joinEstimated).length})`);
  console.log(`To import:              ${fresh.length} members${already ? ` (${already} already in the CRM)` : ''}`);
  console.log(`  membership running on ${todayIst}: ${running.length} (${soon.length} end within 30 days); ended: ${fresh.length - running.length}`);
  console.log(`  personal training running: ${pt.length}`);
  console.log(`  with a fingerprint no.: ${fresh.filter((p) => p.biometricId).length}; without a phone: ${fresh.filter((p) => !p.phone).length}`);
  console.log(`Bills:                  ${fresh.reduce((s, p) => s + p.bills.length, 0)} (${instalments} paid in instalments, ${upgrades} upgrades, ${noPlan} with no plan)`);
  console.log(`Payments:               ${allPay.length}, ${rupees(allPay.reduce((s, x) => s + x.amount, 0))}  (${[...byMethod].map(([k, v]) => `${k} ${v}`).join(', ')})`);
  console.log(`Plans:                  ${[...plans].sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k} ${v}`).join(', ')}`);

  if (ACTIVE) {
    const a = load(ACTIVE);
    const act = new Set(a.body.map((r) => ten(a.get(r, 'mobile'))).filter(Boolean));
    const run = new Set(running.map((p) => p.phoneTen));
    const both = [...act].filter((x) => run.has(x)).length;
    console.log(`Against YoActiv's active list (${act.size}): ${both} on both; ${[...run].filter((x) => !act.has(x)).length} running by the dates but not on it; ${[...act].filter((x) => !run.has(x)).length} on it but ended by the dates`);
    for (const p of running) if (!act.has(p.phoneTen)) say(`CHECK: ${p.name} is running until ${p.lastEnd} by the payments, but YoActiv lists them as inactive (a freeze or cancellation?)`);
    for (const x of act) if (!run.has(x)) { const p = people.find((q) => q.phoneTen === x); say(`CHECK: ${p?.name ?? x} is active in YoActiv, but their last membership ended ${p?.lastEnd ?? '(no payment)'}`); }
  }
  for (const p of pt) say(`PT: ${p.name} has personal training until ${p.ptUntil!.until}${p.ptUntil!.trainer ? ` with ${p.ptUntil!.trainer}` : ''}: set up their PT package in the CRM`);
  if (REPORT) {
    fs.writeFileSync(REPORT, `YoActiv import: ${branch.name}, ${todayIst}\n\n${notes.join('\n')}\n`);
    console.log(`\n${notes.length} notes by name written to ${REPORT}`);
  } else console.log(`\n${notes.length} notes by name (add --report FILE to read them)`);
  if (!COMMIT) { console.log('Dry run: nothing was saved. Add --commit to import.'); return; }

  // ---- the commit: oldest first, so member codes follow the order people joined
  fresh.sort((a, b) => (a.joinedOn ?? '9999').localeCompare(b.joinedOn ?? '9999'));
  const t0 = Date.now();
  const done = await tx(async (c) => {
    let bills = 0;
    let paid = 0;
    for (const p of fresh) {
      const r = await insertMemberRecord(c, org.id, {
        branchId: branch.id, fullName: p.name, phone: p.phone, email: p.email, gender: p.gender, dob: p.dob, address: p.address,
        notes: p.notes.join(' · ') || null, joinDate: p.joinedOn, source: p.source ?? 'YoActiv', legacyId: p.legacyIds[0] ?? null, biometricId: p.biometricId,
      }, []);
      let previous: string | null = null;
      const bySig = new Map<string, string>();
      for (const b of p.bills) {
        if (b.line.type === 'membership') {
          const sig = `${b.line.plan}|${b.line.startsOn}|${b.line.endsOn}`;
          b.line.reuse = bySig.get(sig) ?? null;
          const id = await insertImportedBill(c, org.id, branch.id, r.memberId, b, previous);
          if (id) { bySig.set(sig, id); previous = id; }
        } else await insertImportedBill(c, org.id, branch.id, r.memberId, b, previous);
        bills++;
        paid += b.payments.length;
      }
    }
    await c.query(
      `INSERT INTO audit_logs (organization_id, branch_id, actor_id, action, entity_type, summary, after)
       VALUES ($1, $2, NULL, 'members.imported', 'branch', $3, $4)`,
      [org.id, branch.id, `${fresh.length} members and ${paid} payments brought over from YoActiv into ${branch.name}`,
        JSON.stringify({ members: fresh.length, bills, payments: paid, files: [path.basename(MEMBERS), ...PAYMENTS.map((f) => path.basename(f))] })]);
    return { bills, paid };
  });
  console.log(`\nImported into ${branch.name}: ${fresh.length} members, ${done.bills} bills, ${done.paid} payments in ${Math.round((Date.now() - t0) / 1000)} s.`);
}

main()
  .then(() => pool.end())
  .catch(async (e) => {
    console.error(`\n${e instanceof Error ? e.message : e}\nNothing was saved.`);
    await pool.end();
    process.exit(1);
  });
