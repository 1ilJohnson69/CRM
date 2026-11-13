/*
 * Brings a branch's members (active and inactive) over from its previous software's export.
 *
 *   npm run import -- --branch Marripalem --file ~/Downloads/marripalem.csv            dry run: a report, nothing saved
 *   npm run import -- --branch Marripalem --file ~/Downloads/marripalem.csv --commit   saves, all or nothing
 *
 * Options: --fingerprint-from-id  the old member ID is also the number they're enrolled under on the
 * fingerprint scanner (common in gym software), so fingerprint punches match them straight away.
 *
 * Export from the old software as CSV (Excel: File → Save As → CSV UTF-8). One row per member, or one
 * row per membership period: rows of the same person (same phone and name, or the same old ID) are
 * merged into one member with several periods. Columns are recognised by their headings; the dry run
 * prints what it recognised, and ALIASES below takes more headings if needed. Keep exports out of the
 * repository: they hold members' phone numbers.
 */
import fs from 'node:fs';
import path from 'node:path';
import { one, pool, query, tx } from './pool.js';
import { insertMemberRecord, type Method, type PeriodInput } from './member-records.js';

const args = process.argv.slice(2);
const arg = (k: string) => { const i = args.indexOf(`--${k}`); return i >= 0 ? args[i + 1] : null; };
const BRANCH = arg('branch');
const FILE = arg('file')?.replace(/^~/, process.env.HOME ?? '~');
const COMMIT = args.includes('--commit');
const PIN_FROM_ID = args.includes('--fingerprint-from-id');

// heading (lower case, letters and digits only) → field
const ALIASES: Record<string, string[]> = {
  name: ['name', 'membername', 'fullname', 'customername', 'clientname', 'firstname'],
  last_name: ['lastname', 'surname'],
  phone: ['mobile', 'phone', 'mobileno', 'mobilenumber', 'phoneno', 'phonenumber', 'contact', 'contactno', 'contactnumber', 'whatsapp', 'whatsappno', 'cell'],
  legacy_id: ['memberid', 'id', 'membercode', 'membershipno', 'membershipnumber', 'clientid', 'customerid', 'regno', 'registrationno', 'code', 'memberno'],
  biometric_id: ['fingerprintno', 'fingerprintid', 'fingerprint', 'biometricid', 'biometricno', 'enrollno', 'enrollid', 'enrollmentno', 'enrolmentno', 'machineid', 'punchid', 'attendanceid', 'deviceuserid'],
  email: ['email', 'emailid', 'emailaddress', 'mail'],
  gender: ['gender', 'sex'],
  dob: ['dob', 'dateofbirth', 'birthday', 'birthdate'],
  joined_on: ['joiningdate', 'joindate', 'dateofjoining', 'doj', 'membersince', 'registrationdate', 'regdate', 'admissiondate', 'createdon', 'createddate'],
  plan: ['plan', 'package', 'membership', 'membershiptype', 'planname', 'packagename', 'scheme', 'service', 'subscription'],
  starts_on: ['startdate', 'planstart', 'planstartdate', 'packagestart', 'packagestartdate', 'membershipstart', 'from', 'fromdate', 'validfrom', 'activationdate'],
  ends_on: ['enddate', 'expiry', 'expirydate', 'expiredate', 'expireson', 'validtill', 'validuntil', 'validupto', 'planend', 'planenddate', 'packageend', 'packageenddate', 'to', 'todate', 'duedate', 'renewaldate'],
  amount: ['amount', 'amountpaid', 'paid', 'paidamount', 'fee', 'fees', 'price', 'totalpaid', 'netamount', 'received', 'amountreceived'],
  paid_on: ['paymentdate', 'paiddate', 'paidon', 'receiptdate', 'billdate', 'invoicedate'],
  method: ['paymentmode', 'mode', 'paymentmethod', 'paymenttype', 'paidby'],
  receipt: ['receiptno', 'receiptnumber', 'invoiceno', 'invoicenumber', 'billno'],
  address: ['address', 'residentialaddress', 'area'],
  source: ['lsourname', 'source', 'leadsource', 'sourcename', 'howdidyouhear'],
  notes: ['remarks', 'notes', 'note', 'comments', 'comment'],
};

function parseCsv(text: string) {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) {
      if (c === '"' && text[i + 1] === '"') { cell += '"'; i++; } else if (c === '"') q = false; else cell += c;
    } else if (c === '"') q = true;
    else if (c === ',') { row.push(cell); cell = ''; } else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      row.push(cell); rows.push(row); row = []; cell = '';
    } else cell += c;
  }
  if (cell || row.length) { row.push(cell); rows.push(row); }
  return rows; // blank rows kept, so row numbers in the report match the spreadsheet's
}

const MON: Record<string, number> = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, sept: 9, oct: 10, nov: 11, dec: 12 };
function iso(y: number, m: number, d: number) {
  if (y < 100) y += y > 50 ? 1900 : 2000;
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d
    ? `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}` : null;
}
/** Indian exports write the day first: 05/03/2026 is 5 March. */
function parseDate(raw: string) {
  const s = raw.trim();
  if (!s) return null;
  let m: RegExpMatchArray | null;
  if ((m = s.match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})/))) return iso(+m[1], +m[2], +m[3]);
  if ((m = s.match(/^(\d{1,2})[-/.](\d{1,2})[-/.](\d{2,4})/))) return iso(+m[3], +m[2], +m[1]) ?? iso(+m[3], +m[1], +m[2]);
  if ((m = s.match(/^(\d{1,2})[-\s/]?([A-Za-z]{3,4})[A-Za-z]*[-\s/,]*(\d{2,4})/))) return MON[m[2].toLowerCase()] ? iso(+m[3], MON[m[2].toLowerCase()], +m[1]) : null;
  if ((m = s.match(/^([A-Za-z]{3,4})[A-Za-z]*\s+(\d{1,2}),?\s+(\d{4})/))) return MON[m[1].toLowerCase()] ? iso(+m[3], MON[m[1].toLowerCase()], +m[2]) : null;
  if (/^\d{5}(\.\d+)?$/.test(s)) return new Date(Date.UTC(1899, 11, 30) + Math.floor(Number(s)) * 86_400_000).toISOString().slice(0, 10); // an Excel day number
  return null;
}
/** Reads the export: CSV, or the web-page table YoActiv saves with an .xls name. */
function readTable(file: string): string[][] {
  const text = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
  if (!/^\s*</.test(text) && !/<table/i.test(text.slice(0, 2000))) return parseCsv(text);
  const decode = (h: string) => h.replace(/<br\s*\/?>/gi, ' ').replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n))).replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim();
  return [...text.matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/gi)].map((m) => [...m[1].matchAll(/<t[dh][^>]*>([\s\S]*?)<\/t[dh]>/gi)].map((c) => decode(c[1])));
}

/** YoActiv marks a second profile on the same phone or email with "~1", "~2"…: the value without it. */
const unsuffix = (v: string) => v.replace(/~\d+\s*$/, '').trim();

function parsePhone(raw: string) {
  const d = raw.replace(/\D/g, '');
  if (d.length === 10 && /^[6-9]/.test(d)) return `+91${d}`;
  if (d.length === 11 && /^0[6-9]/.test(d)) return `+91${d.slice(1)}`;
  if (d.length === 12 && /^91[6-9]/.test(d)) return `+${d}`;
  return null;
}
function parseRupees(raw: string) {
  const t = raw.replace(/[₹,\s]|rs\.?|inr|\/-/gi, '');
  return /^\d+(\.\d{1,2})?$/.test(t) ? Number(t) : null;
}
const METHOD = (s: string): Method => {
  const t = s.toLowerCase();
  return /upi|gpay|google ?pay|phonepe|paytm|bhim/.test(t) ? 'upi' : /card|pos|swipe/.test(t) ? 'card' : /cash/.test(t) ? 'cash'
    : /bank|neft|imps|rtgs|transfer|cheque|check/.test(t) ? 'bank_transfer' : 'other';
};
const GENDER = (s: string) => { const t = s.trim().toLowerCase(); return t.startsWith('m') ? 'male' : t.startsWith('f') ? 'female' : t ? 'other' : null; };
const nameKey = (s: string) => s.toLowerCase().replace(/[^a-z]/g, '');

interface Person {
  row: number; legacyId: string | null; biometricId: string | null; name: string; phone: string | null; email: string | null;
  gender: 'male' | 'female' | 'other' | null; dob: string | null; address: string | null; joinedOn: string | null; notes: string[]; source: string | null;
  periods: PeriodInput[];
}

async function main() {
  if (!BRANCH || !FILE) {
    console.log('Usage: npm run import -- --branch <name or code> --file export.csv [--fingerprint-from-id] [--commit]');
    process.exit(1);
  }
  const org = await one(`SELECT id FROM organizations ORDER BY created_at LIMIT 1`);
  if (!org) throw new Error('No organisation in this database.');
  const branch = await one(`SELECT id, name, code FROM branches WHERE organization_id = $1 AND (lower(name) = lower($2) OR lower(code) = lower($2))`, [org.id, BRANCH]);
  if (!branch) {
    const all = await query(`SELECT name, code FROM branches WHERE organization_id = $1 ORDER BY name`, [org.id]);
    throw new Error(`No branch "${BRANCH}". Branches: ${all.map((b) => `${b.name} (${b.code})`).join(', ')}`);
  }

  const table = readTable(FILE);
  const headings = table[0].map((h) => h.toLowerCase().replace(/[^a-z0-9]/g, ''));
  const col: Record<string, number> = {};
  for (const [field, names] of Object.entries(ALIASES)) {
    for (const name of names) {
      const i = headings.findIndex((h, j) => h === name && !Object.values(col).includes(j));
      if (i >= 0) { col[field] = i; break; }
    }
  }
  const dataRows = table.slice(1).filter((r) => r.some((c) => c.trim()));
  console.log(`\n${path.basename(FILE)} → ${branch.name}  (${dataRows.length} rows)`);
  console.log('Columns recognised:');
  for (const [f, i] of Object.entries(col)) console.log(`  ${f.padEnd(14)} ← "${table[0][i]}"`);
  const unused = table[0].filter((_, i) => !Object.values(col).includes(i) && table[0][i].trim());
  if (unused.length) console.log(`  not used: ${unused.map((u) => `"${u}"`).join(', ')}`);
  if (col.name === undefined) throw new Error('No name column recognised: add its heading to ALIASES.name.');

  const problems: string[] = [];
  const people: Person[] = [];
  const byPhoneName = new Map<string, Person>();
  const byId = new Map<string, Person>();
  const phoneOwner = new Map<string, Person>();
  let rowNo = 1;
  for (const r of table.slice(1)) {
    rowNo++;
    if (r.every((c) => c.trim() === '')) continue;
    const get = (f: string) => (col[f] === undefined ? '' : String(r[col[f]] ?? '').trim());
    const name = [get('name'), get('last_name')].filter(Boolean).join(' ').replace(/\s+/g, ' ');
    if (!name) { problems.push(`row ${rowNo}: no name, skipped`); continue; }
    const rawPhone = unsuffix(get('phone'));
    let phone = parsePhone(rawPhone);
    if (rawPhone && !phone) problems.push(`row ${rowNo} (${name}): "${rawPhone}" isn't a mobile number; imported without it (kept in notes)`);
    const legacyId = get('legacy_id') || (col.legacy_id === undefined ? get('biometric_id') || null : null);

    // The same person again: same old ID, or same phone and name. A different name on a phone
    // already used (family members often share one) is a different person, imported without it.
    let p = (legacyId && byId.get(legacyId)) || (phone && byPhoneName.get(`${phone}|${nameKey(name)}`)) || null;
    if (p && get('biometric_id') && p.biometricId && get('biometric_id') !== p.biometricId) {
      problems.push(`row ${rowNo} (${name}): same name and phone as row ${p.row}, merged into one member; their second fingerprint no. ${get('biometric_id')} is kept in notes`);
      p.notes.push(`Also enrolled as fingerprint no. ${get('biometric_id')}`);
    }
    if (!p) {
      const notes = [get('notes')];
      if (rawPhone && !phone) notes.push(`Phone in the previous software: ${rawPhone}`);
      if (phone && phoneOwner.has(phone)) {
        problems.push(`row ${rowNo} (${name}): shares ${rawPhone} with ${phoneOwner.get(phone)!.name} (row ${phoneOwner.get(phone)!.row}); imported without a phone (kept in notes)`);
        notes.push(`Shares phone ${rawPhone} with ${phoneOwner.get(phone)!.name}`);
        phone = null;
      }
      const pin = get('biometric_id') || (PIN_FROM_ID ? legacyId?.replace(/^\D+/, '') || null : null);
      p = {
        row: rowNo, legacyId, biometricId: pin, name, phone, email: unsuffix(get('email')).toLowerCase() || null, source: get('source') || null, gender: GENDER(get('gender')), dob: parseDate(get('dob')),
        address: get('address') || null, joinedOn: parseDate(get('joined_on')), notes: notes.filter(Boolean), periods: [],
      };
      if (get('dob') && !p.dob) problems.push(`row ${rowNo} (${name}): birthday "${get('dob')}" not understood; left empty`);
      if (p.dob && p.dob > new Date(Date.now() - 5 * 365.25 * 86_400_000).toISOString().slice(0, 10)) { problems.push(`row ${rowNo} (${name}): birthday ${p.dob} can't be right (under 5 years old); left empty`); p.dob = null; }
      if (p.email && !/^[^@\s]+@[^@\s]+\.[a-z]{2,}$/i.test(p.email)) { problems.push(`row ${rowNo} (${name}): "${p.email}" isn't an email address; left empty`); p.email = null; }
      people.push(p);
      if (legacyId) byId.set(legacyId, p);
      if (phone) { byPhoneName.set(`${phone}|${nameKey(name)}`, p); phoneOwner.set(phone, p); }
    }

    const ends = parseDate(get('ends_on'));
    const starts = parseDate(get('starts_on'));
    if (ends || starts) {
      if (!ends) problems.push(`row ${rowNo} (${name}): a start date but no end date; period skipped`);
      else if (starts && starts > ends) problems.push(`row ${rowNo} (${name}): starts after it ends (${starts} > ${ends}); period skipped`);
      else {
        const amount = parseRupees(get('amount'));
        if (get('amount') && amount === null) problems.push(`row ${rowNo} (${name}): amount "${get('amount')}" isn't a number; recorded as 0`);
        const period: PeriodInput = {
          plan: get('plan') || 'Membership', startsOn: starts ?? ends, endsOn: ends, amount: amount ?? 0,
          paidOn: parseDate(get('paid_on')), method: get('method') ? METHOD(get('method')) : null, reference: get('receipt') || null,
        };
        if (!p.periods.some((x) => x.startsOn === period.startsOn && x.endsOn === period.endsOn)) p.periods.push(period);
      }
    } else if (get('ends_on') || get('starts_on')) {
      problems.push(`row ${rowNo} (${name}): dates "${get('starts_on')}" / "${get('ends_on')}" not understood; period skipped`);
    }
  }

  // Already on record: brought over before (same old ID or phone at this branch), or on record at another branch.
  const existing = await query(
    `SELECT m.legacy_id, m.branch_id, m.member_code, m.biometric_id, b.name AS branch_name, right(regexp_replace(COALESCE(u.phone, ''), '\\D', '', 'g'), 10) AS ten
       FROM members m JOIN users u ON u.id = m.user_id JOIN branches b ON b.id = m.branch_id WHERE m.organization_id = $1`,
    [org.id]);
  const staffPhones = new Set((await query(`SELECT right(regexp_replace(phone, '\\D', '', 'g'), 10) AS ten FROM users WHERE organization_id = $1 AND kind = 'staff' AND phone IS NOT NULL`, [org.id])).map((r) => r.ten));
  const pins = new Set(existing.filter((e) => e.branch_id === branch.id && e.biometric_id).map((e) => e.biometric_id));
  const emails = new Map<string, string>((await query(`SELECT lower(email) AS e, full_name FROM users WHERE organization_id = $1 AND email IS NOT NULL`, [org.id])).map((r) => [r.e, r.full_name]));
  const fresh: Person[] = [];
  let here = 0;
  for (const p of people) {
    const ten = p.phone?.slice(3);
    const sameBranch = existing.find((e) => e.branch_id === branch.id && ((p.legacyId && e.legacy_id === p.legacyId) || (ten && e.ten === ten)));
    if (sameBranch) { here++; continue; }
    const elsewhere = ten ? existing.find((e) => e.ten === ten) : null;
    if (elsewhere) {
      problems.push(`row ${p.row} (${p.name}): ${p.phone} is already ${elsewhere.member_code} at ${elsewhere.branch_name}; imported without the phone (kept in notes)`);
      p.notes.push(`Phone ${p.phone} belongs to ${elsewhere.member_code} at ${elsewhere.branch_name}`);
      p.phone = null;
    } else if (ten && staffPhones.has(ten)) {
      problems.push(`row ${p.row} (${p.name}): ${p.phone} is a staff login's phone; imported without it (kept in notes)`);
      p.notes.push(`Phone ${p.phone} (also a staff phone)`);
      p.phone = null;
    }
    if (p.biometricId && pins.has(p.biometricId)) {
      problems.push(`row ${p.row} (${p.name}): fingerprint no. ${p.biometricId} is already taken at ${branch.name}; left empty`);
      p.biometricId = null;
    }
    if (p.biometricId) pins.add(p.biometricId);
    if (p.email && emails.has(p.email)) {
      problems.push(`row ${p.row} (${p.name}): ${p.email} is already ${emails.get(p.email)}'s email; imported without it (kept in notes)`);
      p.notes.push(`Email ${p.email} (shared with ${emails.get(p.email)})`);
      p.email = null;
    }
    if (p.email) emails.set(p.email, p.name);
    fresh.push(p);
  }

  const todayIst = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date());
  const last = (p: Person) => p.periods.reduce((a, x) => (x.endsOn > a ? x.endsOn : a), '');
  const active = fresh.filter((p) => last(p) >= todayIst).length;
  const ended = fresh.filter((p) => last(p) && last(p) < todayIst).length;
  const plans = new Map<string, number>();
  for (const p of fresh) for (const x of p.periods) plans.set(x.plan, (plans.get(x.plan) ?? 0) + 1);
  const total = fresh.reduce((s, p) => s + p.periods.reduce((t, x) => t + x.amount, 0), 0);
  const known = new Set((await query(
    `SELECT lower(name) AS n FROM membership_plans p WHERE organization_id = $1
        AND (all_branches OR EXISTS (SELECT 1 FROM plan_branches pb WHERE pb.plan_id = p.id AND pb.branch_id = $2))`,
    [org.id, branch.id])).map((r) => r.n));

  console.log(`\nPeople found:           ${people.length}`);
  console.log(`Already at ${branch.name}: ${here}`);
  console.log(`To import:              ${fresh.length}  (${active} active, ${ended} ended, ${fresh.length - active - ended} with no dates)`);
  console.log(`Without a phone:        ${fresh.filter((p) => !p.phone).length}`);
  console.log(`With a fingerprint no.: ${fresh.filter((p) => p.biometricId).length}`);
  console.log(`Periods:                ${fresh.reduce((s, p) => s + p.periods.length, 0)}   paid in total ₹${total.toLocaleString('en-IN')}`);
  console.log(`Plans named:            ${[...plans].map(([k, v]) => `${k} (${v})${known.has(k.toLowerCase()) ? '' : ' new'}`).join(', ') || '–'}`);
  if ([...plans.keys()].some((k) => !known.has(k.toLowerCase()))) console.log('                        (a "new" plan is added as archived, for these records only)');
  if (problems.length) {
    console.log(`\n${problems.length} things to look at:`);
    for (const p of problems.slice(0, 60)) console.log(`  · ${p}`);
    if (problems.length > 60) console.log(`  … and ${problems.length - 60} more`);
  }
  if (!COMMIT) {
    console.log('\nDry run: nothing was saved. Add --commit to import.');
    return;
  }

  // Oldest first, so member codes follow the order people joined.
  const first = (p: Person) => p.joinedOn ?? p.periods.map((x) => x.startsOn).sort()[0] ?? '9999';
  fresh.sort((a, b) => first(a).localeCompare(first(b)));
  const done = await tx(async (c) => {
    let periods = 0;
    let payments = 0;
    for (const p of fresh) {
      const r = await insertMemberRecord(c, org.id, {
        branchId: branch.id, fullName: p.name, phone: p.phone, email: p.email, gender: p.gender, dob: p.dob, address: p.address,
        notes: p.notes.join(' · ') || null, joinDate: p.joinedOn, source: p.source ?? 'Previous software', legacyId: p.legacyId, biometricId: p.biometricId,
      }, p.periods);
      periods += r.periods;
      payments += r.payments;
    }
    await c.query(
      `INSERT INTO audit_logs (organization_id, branch_id, actor_id, action, entity_type, summary, after)
       VALUES ($1, $2, NULL, 'members.imported', 'branch', $3, $4)`,
      [org.id, branch.id, `${fresh.length} members brought over from the previous software into ${branch.name}`,
        JSON.stringify({ file: path.basename(FILE), members: fresh.length, periods, payments })]);
    return { periods, payments };
  });
  console.log(`\nImported into ${branch.name}: ${fresh.length} members, ${done.periods} periods, ${done.payments} payments (${here} already there).`);
}

main()
  .then(() => pool.end())
  .catch(async (e) => {
    console.error(`\n${e instanceof Error ? e.message : e}\nNothing was saved.`);
    await pool.end();
    process.exit(1);
  });
