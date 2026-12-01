/*
 * End-to-end checks through the running API (npm run dev:server) on the development database:
 *   1. branch boundaries: a Marripalem manager and desk can run their own branch and reach nothing
 *      else (LYFT, Simhachalam, prices, staff logins, the owner);
 *   2. the LYFT GO app's phone sign-in: codes, limits, consent, "About you", the free day pass, and
 *      "We found you" for a LYFT member;
 *   3. members of Marripalem and Simhachalam get the new-visitor experience in the app;
 *   4. the front desk scans day passes (forged codes and other branches' passes refused).
 *
 *   npm run check            (API at http://localhost:4000, or API_URL)
 *
 * Uses the seed's staff (password Lyft@2026) and the app's demo numbers (code 123456). It resets the
 * test numbers' app state first and removes what it creates.
 */
import { one, pool, query } from '../db/pool.js';

const API = (process.env.API_URL ?? 'http://localhost:4000') + '/api';
let passed = 0;
const failures: string[] = [];
function check(label: string, ok: unknown, detail?: unknown) {
  if (ok) passed++;
  else failures.push(`${label}${detail === undefined ? '' : `  → ${typeof detail === 'string' ? detail : JSON.stringify(detail).slice(0, 300)}`}`);
  console.log(`${ok ? '  ✓' : '  ✗'} ${label}`);
}

type Res = { status: number; body: any };
async function call(method: string, path: string, token?: string | null, body?: unknown, headers: Record<string, string> = {}): Promise<Res> {
  const r = await fetch(API + path, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}), ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await r.text();
  let parsed: any = text;
  try { parsed = JSON.parse(text); } catch { /* not JSON */ }
  return { status: r.status, body: parsed };
}
const get = (p: string, t?: string | null, h?: Record<string, string>) => call('GET', p, t, undefined, h);
const post = (p: string, t: string | null, b?: unknown) => call('POST', p, t, b ?? {});

async function staff(email: string) {
  const r = await post('/auth/login', null, { identifier: email, password: 'Lyft@2026', client: 'crm' });
  if (r.status !== 200) throw new Error(`Couldn't sign in as ${email}: ${r.status} ${JSON.stringify(r.body)}`);
  return r.body.accessToken as string;
}

const TEST = ['7032028429', '9000000001', '9000000003', '9000000004', '9000000005', '9000000006'];
const e164 = (t: string) => `+91${t}`;
const todayIst = () => new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
const plusDays = (d: string, n: number) => new Date(Date.parse(`${d}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);

async function resetAppState() {
  const phones = TEST.map(e164);
  await pool.query(`DELETE FROM app_sign_in_codes WHERE phone = ANY($1)`, [phones]);
  await pool.query(`DELETE FROM day_passes WHERE phone = ANY($1)`, [phones]);
  const leads = await query(`SELECT id FROM leads WHERE phone = ANY($1) AND source_id = (SELECT id FROM lead_sources WHERE name = 'LYFT GO app' LIMIT 1)`, [phones]);
  const ids = leads.map((l) => l.id);
  await pool.query(`DELETE FROM follow_ups WHERE lead_id = ANY($1)`, [ids]);
  await pool.query(`DELETE FROM lead_stage_history WHERE lead_id = ANY($1)`, [ids]);
  await pool.query(`UPDATE app_profiles SET lead_id = NULL WHERE lead_id = ANY($1)`, [ids]);
  await pool.query(`DELETE FROM notifications WHERE entity_id = ANY($1)`, [ids]);
  await pool.query(`DELETE FROM leads WHERE id = ANY($1)`, [ids]);
  await pool.query(`DELETE FROM audit_logs WHERE actor_id IN (SELECT id FROM users WHERE kind = 'guest' AND phone = ANY($1))`, [phones]);
  await pool.query(`DELETE FROM users WHERE kind = 'guest' AND phone = ANY($1)`, [phones]);
  await pool.query(`DELETE FROM app_profiles WHERE user_id IN (SELECT id FROM users WHERE phone = ANY($1))`, [phones]);
  await pool.query(`UPDATE users SET is_active = true WHERE kind = 'member' AND phone = ANY($1)`, [phones]);
  // deleting a member's app account turns their offers off
  await pool.query(`UPDATE members SET marketing_opt_out = false WHERE user_id IN (SELECT id FROM users WHERE kind = 'member' AND phone = ANY($1))`, [phones]);
}

/** Signs in to the app with a test number; returns the verify response. */
async function appSignIn(ten: string) {
  await pool.query(`DELETE FROM app_sign_in_codes WHERE phone = $1`, [e164(ten)]);
  const s = await post('/app/send-code', null, { phone: ten });
  if (!s.body?.ok) throw new Error(`send-code for ${ten}: ${JSON.stringify(s.body)}`);
  const v = await post('/app/verify', null, { phone: ten, code: '123456' });
  if (!v.body?.ok) throw new Error(`verify for ${ten}: ${JSON.stringify(v.body)}`);
  return v.body;
}

async function main() {
  const health = await get('/health').catch(() => null);
  if (health?.status !== 200) throw new Error(`The API isn't running at ${API} (npm run dev:server).`);
  await resetAppState();
  const created: string[] = [];
  const ids = {
    lyft: (await one(`SELECT id FROM branches WHERE code = 'LYF'`))!.id,
    mrp: (await one(`SELECT id FROM branches WHERE code = 'MRP'`))!.id,
    smh: (await one(`SELECT id FROM branches WHERE code = 'SMH'`))!.id,
    johnson: (await one(`SELECT id FROM members WHERE member_code = 'LG-0412'`))!.id,
    ravi: (await one(`SELECT m.id FROM members m JOIN users u ON u.id = m.user_id WHERE u.phone = '+919000000004'`))!.id,
    lakshmi: (await one(`SELECT m.id FROM members m JOIN users u ON u.id = m.user_id WHERE u.phone = '+919000000005'`))!.id,
    owner: (await one(`SELECT id FROM users WHERE email = 'murali@lyftgo.in'`))!.id,
    lyftDesk: (await one(`SELECT id FROM users WHERE email = 'sneha@lyftgo.in'`))!.id,
    annual: (await one(`SELECT id FROM membership_plans WHERE name = 'Annual' AND all_branches`))!.id,
    monthly: (await one(`SELECT id FROM membership_plans WHERE name = 'Monthly' AND all_branches`))!.id,
    smhInvoice: (await one(`SELECT id FROM invoices WHERE branch_id = (SELECT id FROM branches WHERE code = 'SMH') AND status IN ('pending', 'partially_paid') LIMIT 1`))?.id,
    lyftOutlet: (await one(`SELECT id FROM outlets WHERE branch_id = (SELECT id FROM branches WHERE code = 'LYF') LIMIT 1`))?.id,
  };

  // ------------------------------------------------------------------ boundaries
  console.log('\nMarripalem manager (Arjun) and desk (Rahul) stay inside Marripalem');
  const arjun = await staff('arjun@lyftgo.in');
  const rahul = await staff('rahul@lyftgo.in');
  const owner = await staff('murali@lyftgo.in');

  let r = await get('/members?pageSize=100', arjun);
  check('members list holds only Marripalem members', r.status === 200 && r.body.data.length > 0 && r.body.data.every((m: any) => m.branch_id === ids.mrp), r.body.data?.map((m: any) => m.branch_name));
  r = await get('/members?search=Johnson', arjun);
  check('searching for a LYFT member finds nothing', r.status === 200 && r.body.data.length === 0, r.body);
  check('a LYFT member\'s page is not found', (await get(`/members/${ids.johnson}`, arjun)).status === 404);
  check('a Simhachalam member\'s page is not found', (await get(`/members/${ids.lakshmi}`, arjun)).status === 404);
  r = await post('/members', arjun, { fullName: 'Should Not Exist', phone: '9811100001', branchId: ids.lyft });
  check('adding a member to LYFT is refused', r.status === 403, r);
  r = await call('PATCH', `/members/${ids.lakshmi}`, arjun, { notes: 'overstep' });
  check('editing a Simhachalam member is refused', r.status === 404, r);
  r = await post('/memberships', arjun, { memberId: ids.lakshmi, planId: ids.monthly });
  check('renewing a Simhachalam member is refused', r.status === 404, r);
  if (ids.smhInvoice) {
    r = await post('/payments', rahul, { invoiceId: ids.smhInvoice, amount: 100, method: 'cash' });
    check('recording a payment on a Simhachalam invoice is refused', r.status === 404, r);
  }
  r = await get('/members?pageSize=5', arjun, { 'X-Branch-Id': ids.lyft });
  check('switching the branch selector to LYFT is refused', r.status === 403, r);
  r = await get('/admin/branches', arjun);
  check('branches list shows Marripalem only', r.status === 200 && r.body.length === 1 && r.body[0].id === ids.mrp, r.body);
  r = await get('/search?q=Johnson', arjun);
  check('global search finds no LYFT member', r.status === 200 && r.body.members.length === 0, r.body);
  r = await call('PUT', `/plans/${ids.annual}`, arjun, { name: 'Annual', durationUnit: 'month', durationValue: 12, price: 1 });
  check('changing a plan\'s price is refused', r.status === 403, r);
  r = await post('/templates', arjun, { name: 'x', channel: 'whatsapp', audience: 'member', body: 'x' });
  check('changing message templates is refused', r.status === 403, r);
  r = await call('PUT', '/loyalty/settings', arjun, {});
  check('changing the loyalty rules is refused', r.status === 403, r);
  r = await post('/pt/packages', arjun, { name: 'Cheap PT', sessions: 10, validityDays: 30, price: 1 });
  check('changing PT package prices is refused', r.status === 403, r);
  r = await post(`/admin/staff/${ids.owner}/reset-password`, arjun);
  check('resetting the owner\'s password is refused', r.status === 403, r);
  r = await post('/admin/staff', arjun, { fullName: 'Ghost', email: 'ghost@lyftgo.in', phone: '9811100002', roleId: ids.owner, branchIds: [ids.mrp] });
  check('creating staff logins is refused', r.status === 403, r);
  check('the audit log is refused', (await get('/admin/audit-logs', arjun)).status === 403);
  check('revenue reports are refused', (await get('/reports/revenue', arjun)).status === 403);
  if (ids.lyftOutlet) {
    r = await post(`/outlets/${ids.lyftOutlet}/bills`, arjun, { memberId: ids.ravi, gross: 100 });
    check('billing at the LYFT café is refused', r.status === 403 || r.status === 404, r);
  }
  r = await get('/biometric/devices', arjun);
  check('fingerprint scanners: Marripalem\'s only, and no unclaimed scanners', r.status === 200 && r.body.devices.every((d: any) => d.branch_id === ids.mrp) && r.body.waiting.length === 0, r.body);

  // Even if the owner later hands branch managers these permissions, the routes still refuse.
  const mgrRole = (await one(`SELECT id FROM roles WHERE key = 'branch_manager'`))!.id;
  await pool.query(`INSERT INTO role_permissions VALUES ($1, 'plans.manage'), ($1, 'staff.manage') ON CONFLICT DO NOTHING`, [mgrRole]);
  try {
    r = await call('PUT', `/plans/${ids.annual}`, arjun, { name: 'Annual', durationUnit: 'month', durationValue: 12, price: 1 });
    check('…with the permission granted, a plan price is still refused', r.status === 403, r);
    r = await post(`/admin/staff/${ids.owner}/reset-password`, arjun);
    check('…with the permission granted, the owner\'s password still can\'t be reset', r.status === 403, r);
    r = await post(`/admin/staff/${ids.lyftDesk}/reset-password`, arjun);
    check('…nor a LYFT desk login\'s', r.status === 403, r);
  } finally {
    await pool.query(`DELETE FROM role_permissions WHERE role_id = $1 AND permission_key IN ('plans.manage', 'staff.manage')`, [mgrRole]);
  }

  console.log('\n…and run Marripalem fully');
  const phone = `98${String(Date.now()).slice(-8)}`;
  r = await post('/members', rahul, {
    fullName: 'Check Member', phone, branchId: ids.mrp,
    membership: { planId: ids.monthly, payment: { amount: 2499, method: 'cash' } },
  });
  check('the desk adds a Marripalem member with a first payment', r.status === 201 && r.body.sale, r.body);
  if (r.body?.member?.id) created.push(r.body.member.id);
  const memberId = r.body?.member?.id;
  if (memberId) {
    r = await post('/memberships', rahul, { memberId, planId: ids.monthly, kind: 'renewal', payment: { amount: 2499, method: 'upi', reference: 'UPI CHECK 1' } });
    check('the desk renews them, starting after the current period', r.status === 201, r.body);
    r = await get(`/members/${memberId}/memberships`, arjun);
    check('the manager sees both periods back to back', r.status === 200 && r.body.length === 2 && r.body[0].start_date > r.body[1].end_date, r.body);
  }
  r = await get('/members?status=expired&pageSize=5', arjun);
  check('inactive members stay on record and can be listed', r.status === 200 && r.body.data.every((m: any) => m.status === 'expired'), r.body);

  // ------------------------------------------------------------------ app sign-in
  console.log('\nLYFT GO app: phone codes');
  r = await post('/app/send-code', null, { phone: '12345' });
  check('a malformed number is refused', r.status === 400 || r.status === 422, r);
  await pool.query(`DELETE FROM app_sign_in_codes WHERE phone = '+919000000006'`);
  r = await post('/app/send-code', null, { phone: '90000 00006' });
  check('a code is sent', r.body.ok === true && r.body.resendIn === 30, r.body);
  r = await post('/app/send-code', null, { phone: '9000000006' });
  check('a second code within 30 s waits', r.body.ok === false && r.body.reason === 'rate-limited' && r.body.retryIn <= 30, r.body);
  r = await post('/app/verify', null, { phone: '9000000006', code: '111111' });
  check('a wrong code leaves 2 tries', r.body.reason === 'wrong' && r.body.triesLeft === 2, r.body);
  await post('/app/verify', null, { phone: '9000000006', code: '111111' });
  r = await post('/app/verify', null, { phone: '9000000006', code: '111111' });
  check('the third wrong code locks the number for 10 minutes', r.body.reason === 'locked' && r.body.retryIn === 600, r.body);
  r = await post('/app/verify', null, { phone: '9000000006', code: '123456' });
  check('even the right code waits out the lock', r.body.reason === 'locked', r.body);
  r = await post('/app/verify', null, { phone: '9000000006', code: '000000' });
  check('000000 on a test number reads as an expired code', r.body.reason === 'expired', r.body);

  console.log('\nSomeone new');
  let v = await appSignIn('9000000006');
  let app = v.accessToken as string;
  check('signs in as a visitor: consent needed, no match, not linked', v.needsConsent && v.match === null && v.linked === false && v.account.status === 'signed-in', v);
  r = await post('/app/about', app, { name: 'Check Visitor' });
  check('nothing is kept before consent', r.status === 409, r);
  r = await post('/app/consent', app, { offers: false });
  check('consent is recorded', r.status === 200 && r.body.needsConsent === false && r.body.consent.offers === false, r.body);
  r = await post('/app/about', app, { name: 'Check Visitor', birthday: plusDays(todayIst(), -16 * 365) });
  check('under 18 is sent to the desk', r.status === 400 && r.body.error?.code === 'under_age', r);
  r = await post('/app/about', app, { name: 'Check Visitor', goal: 'build-muscle', time: 'evening', heightCm: 178, weightKg: 74 });
  check('"About you" is saved', r.status === 200 && r.body.about.name === 'Check Visitor', r.body);
  let lead = await one(`SELECT l.stage, l.branch_id, s.name AS source FROM leads l LEFT JOIN lead_sources s ON s.id = l.source_id WHERE l.phone = '+919000000006'`);
  check('…and becomes an enquiry in LYFT\'s pipeline', lead?.branch_id === ids.lyft && lead?.source === 'LYFT GO app' && lead?.stage === 'new', lead);
  r = await post('/app/day-pass', app);
  const pass = r.body.trial;
  check('claims the free day pass: valid 7 days', r.body.ok && /^T-\d{4,5}$/.test(pass?.id) && pass.validUntil === plusDays(todayIst(), 6) && pass.pass.startsWith(`LYFT|trial|${pass.id}|`), r.body);
  r = await post('/app/day-pass', app);
  check('claiming again returns the same pass', r.body.ok && r.body.trial.id === pass?.id, r.body);
  lead = await one(`SELECT stage FROM leads WHERE phone = '+919000000006'`);
  check('…and the enquiry moves to Trial booked', lead?.stage === 'trial_booked', lead);
  check('a visitor can\'t use member routes', (await get('/me', app)).status === 403);
  check('a visitor can\'t reach the Console\'s API', (await get('/members', app)).status === 403);
  r = await post('/auth/login', null, { identifier: '+919000000006', password: 'anything', client: 'app' });
  check('a visitor has no password login', r.status === 401, r);

  console.log('\nMarripalem and Simhachalam members in the app: treated as new');
  for (const [ten, who, memberId2] of [['9000000004', 'Ravi (Marripalem)', ids.ravi], ['9000000005', 'Lakshmi (Simhachalam)', ids.lakshmi]] as const) {
    v = await appSignIn(ten);
    check(`${who}: no "We found you", not linked, a visitor`, v.match === null && v.linked === false && v.needsConsent && v.account.status === 'signed-in' && v.account.membership === null, v);
    await post('/app/consent', v.accessToken, { offers: true });
    await post('/app/about', v.accessToken, { name: who.split(' ')[0] });
    r = await post('/app/day-pass', v.accessToken);
    check(`${who}: can claim LYFT's free day pass`, r.body.ok === true, r.body);
    const still = await one(`SELECT m.branch_id, u.kind FROM members m JOIN users u ON u.id = m.user_id WHERE m.id = $1`, [memberId2]);
    check(`${who}: their branch record is untouched`, still?.kind === 'member' && still.branch_id !== ids.lyft, still);
    check(`${who}: can't use member routes`, (await get('/me', v.accessToken)).status === 403);
  }
  v = await appSignIn('9000000002');
  r = await post('/app/day-pass', v.accessToken);
  check('Kiran\'s pass was used in May: one per phone, ever', r.body.ok === false && r.body.reason === 'already-used' && /-05-18$/.test(r.body.usedOn), r.body);

  console.log('\nA LYFT member: "We found you"');
  v = await appSignIn('7032028429');
  app = v.accessToken;
  check('Johnson is offered LG-0412, active, not yet linked', v.match?.memberCode === 'LG-0412' && v.match.status === 'active' && v.linked === false, v);
  r = await post('/app/day-pass', app);
  check('a member can\'t claim a day pass', r.body.ok === false && r.body.reason === 'member', r.body);
  r = await post('/app/not-me', app);
  check('"Not me" stops offering the record', r.status === 200 && r.body.match === null, r.body);
  await pool.query(`UPDATE app_profiles SET declined_member_id = NULL WHERE user_id = (SELECT id FROM users WHERE kind = 'guest' AND phone = '+917032028429')`);
  await post('/app/consent', app, { offers: true });
  r = await post('/app/link', app, { memberCode: 'LG-0501' });
  check('someone else\'s member code is refused', r.status === 404, r);
  r = await post('/app/link', app, { memberCode: 'LG-0412' });
  const member = r.body.accessToken as string;
  check('confirming LG-0412 makes the app his membership', r.status === 200 && r.body.account.linked && r.body.account.status === 'member' && r.body.account.membership?.plan === 'Annual', r.body);
  r = await get('/me', member);
  check('the member routes now serve him', r.status === 200 && r.body.profile.member_code === 'LG-0412', r.status);
  check('the visitor session he started with is closed', (await get('/app/account', app)).status === 401);
  v = await appSignIn('7032028429');
  check('next time he signs in straight in as the member', v.linked === true && v.needsConsent === false && v.account.memberCode === 'LG-0412', v);
  v = await appSignIn('9000000001');
  check('Priya (ended Quarterly) is offered her record as ended', v.match?.memberCode === 'LG-0388' && v.match.status === 'expired', v.match);

  // ------------------------------------------------------------------ front desk
  console.log('\nFront desk: day passes');
  const sneha = await staff('sneha@lyftgo.in');
  r = await post('/day-passes/check', sneha, { code: pass.pass });
  check('LYFT desk scans the pass: genuine, valid', r.body.genuine && r.body.pass?.state === 'valid' && r.body.pass.name === 'Check Visitor', r.body);
  const forged = pass.pass.replace(pass.validUntil, plusDays(pass.validUntil, 30));
  r = await post('/day-passes/check', sneha, { code: forged });
  check('a pass with its date changed is not genuine', r.body.genuine === false, r.body);
  r = await post('/day-passes/check', rahul, { code: pass.id });
  check('Marripalem\'s desk can\'t see a LYFT pass', r.status === 404, r);
  r = await post('/day-passes/check', rahul, { code: pass.pass });
  check('…even scanned', r.body.genuine === false, r.body);
  r = await get('/day-passes', rahul);
  check('Marripalem\'s day-pass list is empty', r.status === 200 && r.body.length === 0, r.body);
  const passRow = await one(`SELECT id FROM day_passes WHERE code = $1`, [pass.id]);
  r = await post(`/day-passes/${passRow!.id}/use`, sneha);
  check('LYFT desk lets them in: the pass is used', r.status === 200 && r.body.state === 'used', r.body);
  r = await post(`/day-passes/${passRow!.id}/use`, sneha);
  check('a used pass can\'t be used twice', r.status === 409, r);
  lead = await one(`SELECT stage FROM leads WHERE phone = '+919000000006'`);
  check('…and the enquiry moves to Trial completed', lead?.stage === 'trial_completed', lead);
  r = await get('/app/account', (await appSignIn('9000000006')).accessToken);
  check('the app shows the pass as used today', r.body.trial?.usedOn === todayIst(), r.body.trial);

  // ------------------------------------------------------------------ delete my account
  console.log('\nDelete my account');
  let del = await appSignIn('9000000006');
  const guestId = (await one(`SELECT id FROM users WHERE kind = 'guest' AND phone = '+919000000006'`))!.id;
  const leadId = (await one(`SELECT id FROM leads WHERE phone = '+919000000006'`))?.id;
  r = await post('/app/delete-account', del.accessToken);
  check('a visitor deletes their account', r.status === 204, r);
  check('…their login, consent and answers are gone', !(await one(`SELECT 1 FROM users WHERE id = $1`, [guestId])) && !(await one(`SELECT 1 FROM app_profiles WHERE user_id = $1`, [guestId])));
  check('…and the enquiry the app made, with its follow-ups', !!leadId && !(await one(`SELECT 1 FROM leads WHERE id = $1`, [leadId])) && !(await one(`SELECT 1 FROM follow_ups WHERE lead_id = $1`, [leadId])));
  check('…the staff\'s notifications and the audit trail no longer name them',
    !(await one(`SELECT 1 FROM notifications WHERE title ILIKE '%Check Visitor%'`)) &&
    !(await one(`SELECT 1 FROM audit_logs WHERE entity_id = ANY($1) AND summary ILIKE '%Check Visitor%'`, [[leadId, passRow!.id]])));
  check('…their session stops working', (await get('/app/account', del.accessToken)).status === 401 && (await post('/auth/refresh', null, { refreshToken: del.refreshToken })).status === 401);
  const keptPass = await one(`SELECT user_id, lead_id, used_at FROM day_passes WHERE id = $1`, [passRow!.id]);
  check('the used day pass stays, unlinked, so the free visit stays one per phone', keptPass?.user_id === null && keptPass.lead_id === null && !!keptPass.used_at, keptPass);
  del = await appSignIn('9000000006');
  check('signing in again starts over: consent needed, no answers', del.needsConsent === true && del.about === null, del);
  await post('/app/consent', del.accessToken, { offers: true });
  r = await post('/app/day-pass', del.accessToken);
  check('…and the free visit can\'t be claimed again', r.body.ok === false && r.body.reason === 'already-used', r.body);

  del = await appSignIn('7032028429');
  r = await post('/app/delete-account', del.accessToken);
  check('a member deletes their app account', r.status === 204, r);
  const jm = await one(
    `SELECT m.marketing_opt_out, u.is_active, (SELECT count(*) FROM memberships ms WHERE ms.member_id = m.id)::int AS periods,
            (SELECT count(*) FROM app_profiles p WHERE p.user_id = u.id)::int AS profiles
       FROM members m JOIN users u ON u.id = m.user_id WHERE m.member_code = 'LG-0412'`);
  check('…the desk\'s record stays (membership, login for the desk), offers turn off, app details go', jm?.periods > 0 && jm.is_active && jm.marketing_opt_out && jm.profiles === 0, jm);
  check('…the visitor account he started with goes too', !(await one(`SELECT 1 FROM users WHERE kind = 'guest' AND phone = '+917032028429'`)));
  // access tokens are stateless (15 minutes, as after signing out): the session ends with its refresh token
  check('…his app session can\'t be renewed', (await post('/auth/refresh', null, { refreshToken: del.refreshToken })).status === 401);
  del = await appSignIn('7032028429');
  check('signing in again: "We found you" once more', del.linked === false && del.match?.memberCode === 'LG-0412' && del.needsConsent === true, del);
  void owner;

  // ------------------------------------------------------------------ clean up
  for (const id of created) {
    await pool.query(`DELETE FROM payments WHERE member_id = $1`, [id]);
    await pool.query(`DELETE FROM invoice_items WHERE invoice_id IN (SELECT id FROM invoices WHERE member_id = $1)`, [id]);
    await pool.query(`DELETE FROM loyalty_transactions WHERE member_id = $1`, [id]);
    await pool.query(`DELETE FROM invoices WHERE member_id = $1`, [id]);
    await pool.query(`DELETE FROM users WHERE id = (SELECT user_id FROM members WHERE id = $1)`, [id]);
  }
  await resetAppState();

  console.log(`\n${passed} passed, ${failures.length} failed`);
  if (failures.length) {
    console.log('\nFailed:');
    for (const f of failures) console.log(`  ✗ ${f}`);
    process.exitCode = 1;
  }
}

main()
  .catch((e) => { console.error(e instanceof Error ? e.message : e); process.exitCode = 1; })
  .finally(() => pool.end());
