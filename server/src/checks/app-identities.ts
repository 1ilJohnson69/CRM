/*
 * End-to-end check of Sign in with Apple and Google in the app, against stand-ins for Apple's and Google's signing
 * keys and Apple's token service (nothing leaves this machine), on the development database (the demo seed):
 *   1. someone new with Google: a visitor with no phone; consent, answers, the day pass asks for a phone first;
 *   2. tokens that mustn't pass: another app's, expired, forged, an Apple token without the CRM's nonce or reusing it;
 *   3. Apple: the nonce, the one-time code traded for a refresh token (kept sealed);
 *   4. "We found you" by a verified email (and not by an unverified one), then straight in next time;
 *   5. linking at the front desk with the app's code, and the app claiming the member's session;
 *   6. a phone number already on another visitor account folds that account in;
 *   7. ways to sign in: add, refuse someone else's, remove (never the last way in);
 *   8. unlinking at the desk revokes Apple; deleting an account revokes Apple and removes its sign-ins.
 *
 *   npm run check:identities     (starts its own API on :4997 with JOBS=off; the dev server can keep running)
 *
 * It resets what it touches first and removes what it creates.
 */
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import jwt from 'jsonwebtoken';

const API_PORT = 4997;
const API = `http://localhost:${API_PORT}/api`;
const GOOGLE_AUD = 'check-google-client.apps.googleusercontent.com';
const APPLE_AUD = 'com.lyftcommunity.go';
const TEAM = 'CHECKTEAM1';
const KEY_ID = 'CHECKKEY01';
const PHONES = ['9000000007', '9000000008'];

// ------------------------------------------------------------------ stand-ins --
const idp = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const stranger = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const appleKey = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
const KID = 'check-kid';
const jwk = { ...idp.publicKey.export({ format: 'jwk' }), kid: KID, alg: 'RS256', use: 'sig' };
const apple = { token: [] as URLSearchParams[], revoke: [] as URLSearchParams[] };

const mock = http.createServer((req, res) => {
  let data = '';
  req.on('data', (c) => (data += c));
  req.on('end', () => {
    const json = (o: unknown, status = 200) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(o)); };
    if (req.method === 'GET' && (req.url === '/apple/keys' || req.url === '/google/keys')) return json({ keys: [jwk] });
    if (req.method === 'POST' && (req.url === '/auth/token' || req.url === '/auth/revoke')) {
      const form = new URLSearchParams(data);
      // Apple's client secret: ES256, signed with the app's key, from the team, for this app
      try {
        jwt.verify(form.get('client_secret') ?? '', appleKey.publicKey, { algorithms: ['ES256'], issuer: TEAM, audience: 'https://appleid.apple.com', subject: APPLE_AUD });
      } catch {
        return json({ error: 'invalid_client' }, 400);
      }
      if (req.url === '/auth/token') {
        apple.token.push(form);
        return json({ access_token: 'a', token_type: 'Bearer', expires_in: 3600, refresh_token: `apple-refresh-${form.get('code')}`, id_token: 'x' });
      }
      apple.revoke.push(form);
      res.writeHead(200);
      return res.end();
    }
    res.writeHead(404);
    res.end();
  });
});
await new Promise<void>((r) => mock.listen(0, r));
const MOCK = `http://localhost:${(mock.address() as AddressInfo).port}`;

const ENV = {
  JOBS: 'off', PORT: String(API_PORT),
  GOOGLE_CLIENT_IDS: GOOGLE_AUD, APPLE_AUDIENCES: APPLE_AUD,
  APPLE_JWKS_URL: `${MOCK}/apple/keys`, GOOGLE_JWKS_URL: `${MOCK}/google/keys`, APPLE_AUTH_BASE: MOCK,
  APPLE_TEAM_ID: TEAM, APPLE_KEY_ID: KEY_ID, APPLE_PRIVATE_KEY: appleKey.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
};
Object.assign(process.env, ENV);
const { one, pool, query } = await import('../db/pool.js');

let passed = 0;
const failures: string[] = [];
function check(label: string, ok: unknown, detail?: unknown) {
  if (ok) passed++;
  else failures.push(`${label}${detail === undefined ? '' : `  → ${typeof detail === 'string' ? detail : JSON.stringify(detail).slice(0, 400)}`}`);
  console.log(`${ok ? '  ✓' : '  ✗'} ${label}`);
}

const api = spawn('npx', ['tsx', 'src/index.ts'], { env: { ...process.env, ...ENV }, stdio: ['ignore', 'pipe', 'pipe'] });
let apiLog = '';
api.stdout.on('data', (d) => (apiLog += d));
api.stderr.on('data', (d) => (apiLog += d));
for (let i = 0; i < 60; i++) {
  if (await fetch(`${API}/health`).then((r) => r.ok).catch(() => false)) break;
  await new Promise((r) => setTimeout(r, 1000));
}

type Res = { status: number; body: any };
async function call(method: string, path: string, token?: string | null, body?: unknown): Promise<Res> {
  const r = await fetch(`${API}${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await r.text();
  let parsed: any = text;
  try { parsed = JSON.parse(text); } catch { /* not JSON */ }
  return { status: r.status, body: parsed };
}
const get = (p: string, t?: string | null) => call('GET', p, t);
const post = (p: string, t: string | null, b?: unknown) => call('POST', p, t, b ?? {});
const staff = async (email: string) => (await post('/auth/login', null, { identifier: email, password: 'Lyft@2026', client: 'crm' })).body.accessToken as string;

/** An ID token as Apple or Google would sign it (by default with the stand-in's key, for the app's audience). */
function idToken(provider: 'apple' | 'google', claims: Record<string, unknown>, opts: { key?: crypto.KeyObject; aud?: string; expiresIn?: number } = {}) {
  return jwt.sign(
    { email_verified: true, ...claims },
    opts.key ?? idp.privateKey,
    {
      algorithm: 'RS256', keyid: KID, expiresIn: opts.expiresIn ?? 600,
      issuer: provider === 'apple' ? 'https://appleid.apple.com' : 'https://accounts.google.com',
      audience: opts.aud ?? (provider === 'apple' ? APPLE_AUD : GOOGLE_AUD),
    });
}
const nonce = async () => (await get('/app/sign-in/nonce')).body.nonce as string;
async function appleSignIn(sub: string, extra: Record<string, unknown> = {}, body: Record<string, unknown> = {}) {
  const n = await nonce();
  return post('/app/sign-in/apple', null, { idToken: idToken('apple', { sub, nonce: n, ...extra }), nonce: n, ...body });
}
const googleSignIn = (sub: string, email: string, verified = true) =>
  post('/app/sign-in/google', null, { idToken: idToken('google', { sub, email, email_verified: verified, name: 'Check' }) });
async function phoneSignIn(ten: string) {
  await pool.query(`DELETE FROM app_sign_in_codes WHERE phone = $1`, [`+91${ten}`]);
  await post('/app/send-code', null, { phone: ten });
  return (await post('/app/verify', null, { phone: ten, code: '123456' })).body;
}

let asha = '';
let priya = '';
async function reset() {
  const phones = PHONES.map((t) => `+91${t}`);
  const guests = (await query(
    `SELECT DISTINCT u.id FROM users u LEFT JOIN app_identities i ON i.user_id = u.id
      WHERE u.kind = 'guest' AND (u.phone = ANY($1) OR i.subject LIKE 'check-%' OR u.full_name LIKE 'Check %')`, [phones])).map((r) => r.id);
  const leads = (await query(`SELECT lead_id FROM app_profiles WHERE user_id = ANY($1) AND lead_id IS NOT NULL`, [guests])).map((r) => r.lead_id);
  await pool.query(`DELETE FROM leads WHERE id = ANY($1) OR (phone = ANY($2) AND source_id = (SELECT id FROM lead_sources WHERE name = 'LYFT GO app' LIMIT 1))`, [leads, phones]);
  await pool.query(`DELETE FROM day_passes WHERE phone = ANY($1) OR user_id = ANY($2)`, [phones, guests]);
  await pool.query(`DELETE FROM app_sign_in_codes WHERE phone = ANY($1)`, [phones]);
  await pool.query(`UPDATE audit_logs SET actor_id = NULL WHERE actor_id = ANY($1)`, [guests]);
  await pool.query(`DELETE FROM app_identities WHERE subject LIKE 'check-%'`);
  await pool.query(`DELETE FROM users WHERE id = ANY($1)`, [guests]);
  if (asha) await pool.query(`UPDATE users SET email = NULL WHERE id = $1`, [asha]);
  for (const id of [asha, priya].filter(Boolean)) {
    await pool.query(`DELETE FROM app_profiles WHERE user_id = $1`, [id]);
    await pool.query(`UPDATE sessions SET revoked_at = now() WHERE user_id = $1 AND client = 'app' AND revoked_at IS NULL`, [id]);
    await pool.query(`UPDATE members SET marketing_opt_out = false WHERE user_id = $1`, [id]);
  }
}

try {
  asha = (await one(`SELECT user_id FROM members WHERE member_code = 'LG-0501'`))!.user_id;
  priya = (await one(`SELECT user_id FROM members WHERE member_code = 'LG-0388'`))!.user_id;
  const priyaMember = (await one(`SELECT id FROM members WHERE member_code = 'LG-0388'`))!.id;
  await reset();

  console.log('\n1. Someone new with Google');
  let r = await googleSignIn('check-g1', 'check.newperson@gmail.com');
  const g1 = r.body;
  check('signs in as a visitor: consent needed, no match, not linked', r.status === 200 && g1.ok && g1.needsConsent && g1.match === null && g1.linked === false && g1.account.status === 'signed-in', r.body);
  check('…with their Google account as the way in, and no phone yet', g1.account?.signIns?.identities?.[0]?.provider === 'google' && g1.account.signIns.phone === null, g1.account?.signIns);
  check('…and the email is handed back for the app', g1.email === 'check.newperson@gmail.com', g1.email);
  await post('/app/consent', g1.accessToken, { offers: false });
  r = await post('/app/about', g1.accessToken, { name: 'Check Google' });
  const enquiry = await one(`SELECT l.email, l.phone FROM app_profiles p JOIN leads l ON l.id = p.lead_id WHERE p.user_id = (SELECT user_id FROM app_identities WHERE subject = 'check-g1')`);
  check('"About you" saved: an enquiry for the desk with their Google email', r.status === 200 && enquiry?.email === 'check.newperson@gmail.com' && enquiry.phone === null, enquiry);
  r = await post('/app/day-pass', g1.accessToken);
  check('the day pass asks for a phone number first (one per number)', r.body.ok === false && r.body.reason === 'needs-phone', r.body);
  await post('/app/phone/send-code', g1.accessToken, { phone: PHONES[0] });
  r = await post('/app/phone/verify', g1.accessToken, { phone: PHONES[0], code: '111111' });
  check('a wrong code is counted', r.body.ok === false && r.body.reason === 'wrong', r.body);
  r = await post('/app/phone/verify', g1.accessToken, { phone: PHONES[0], code: '123456' });
  check('the phone is added to the Google account', r.body.ok && r.body.account.signIns.phone === PHONES[0], r.body);
  check('…and to their enquiry', (await one(`SELECT l.phone FROM app_profiles p JOIN leads l ON l.id = p.lead_id WHERE p.user_id = (SELECT user_id FROM app_identities WHERE subject = 'check-g1')`))?.phone === `+91${PHONES[0]}`);
  r = await post('/app/day-pass', g1.accessToken);
  check('…and now the day pass comes', r.body.ok === true && /^T-\d+$/.test(r.body.trial?.id), r.body);
  r = await googleSignIn('check-g1', 'check.newperson@gmail.com');
  check('signing in with Google again: the same account, nothing to accept again', r.body.ok && r.body.needsConsent === false && r.body.about?.name === 'Check Google' && r.body.account.trial?.id, r.body);

  console.log('\n2. Tokens that must not pass');
  r = await post('/app/sign-in/google', null, { idToken: idToken('google', { sub: 'check-x', email: 'x@gmail.com' }, { aud: 'someone-elses-app' }) });
  check('a token for another app is refused', r.status === 401, r);
  r = await post('/app/sign-in/google', null, { idToken: idToken('google', { sub: 'check-x', email: 'x@gmail.com' }, { expiresIn: -60 }) });
  check('an expired token is refused', r.status === 401, r);
  r = await post('/app/sign-in/google', null, { idToken: idToken('google', { sub: 'check-x', email: 'x@gmail.com' }, { key: stranger.privateKey }) });
  check('a forged token (wrong key) is refused', r.status === 401, r);
  r = await post('/app/sign-in/apple', null, { idToken: idToken('apple', { sub: 'check-x', nonce: 'made-up' }), nonce: 'made-up' });
  check('an Apple token without the CRM\'s nonce is refused', r.status === 401, r);
  const n1 = await nonce();
  const t1 = idToken('apple', { sub: 'check-a0', nonce: n1 });
  const once = await post('/app/sign-in/apple', null, { idToken: t1, nonce: n1 });
  r = await post('/app/sign-in/apple', null, { idToken: t1, nonce: n1 });
  check('…and a nonce works once', once.status === 200 && r.status === 401, [once.status, r.status]);
  check('nothing was created for the refused tokens', !(await one(`SELECT 1 FROM app_identities WHERE subject = 'check-x'`)));

  console.log('\n3. Sign in with Apple');
  r = await appleSignIn('check-a1', { email: 'abc123@privaterelay.appleid.com', is_private_email: 'true' }, { name: 'Check Apple', authorizationCode: 'code-a1' });
  const a1 = r.body;
  check('someone new with Apple: a visitor named from Apple', r.status === 200 && a1.ok && a1.needsConsent && (await one(`SELECT full_name FROM users WHERE id = (SELECT user_id FROM app_identities WHERE subject = 'check-a1')`))?.full_name === 'Check Apple', r.body);
  check('…a hidden (relay) email isn\'t shown as theirs', a1.email === null, a1.email);
  const stored = await one(`SELECT apple_refresh FROM app_identities WHERE subject = 'check-a1'`);
  check('Apple\'s one-time code traded for a refresh token, signed as the app', apple.token.some((f) => f.get('code') === 'code-a1' && f.get('grant_type') === 'authorization_code' && f.get('client_id') === APPLE_AUD), apple.token.map((f) => f.get('code')));
  check('…and kept sealed, never as plain text', !!stored?.apple_refresh && !stored.apple_refresh.includes('apple-refresh'), stored);
  await post('/app/consent', a1.accessToken, { offers: true });

  console.log('\n4. "We found you" by a verified email');
  await pool.query(`UPDATE users SET email = 'check.asha@gmail.com' WHERE id = $1`, [asha]);
  r = await googleSignIn('check-g9', 'check.asha@gmail.com', false);
  check('an unverified email finds nothing', r.body.ok && r.body.match === null, r.body.match);
  r = await googleSignIn('check-g2', 'Check.Asha@gmail.com');
  const g2 = r.body;
  check('a verified email matching the desk\'s record offers it', g2.ok && g2.match?.memberCode === 'LG-0501' && g2.linked === false, g2.match);
  await post('/app/consent', g2.accessToken, { offers: true });
  r = await post('/app/link', g2.accessToken, { memberCode: 'LG-0388' });
  check('someone else\'s member code is refused', r.status === 404, r);
  r = await post('/app/link', g2.accessToken, { memberCode: 'LG-0501' });
  check('"Yes, that\'s me": the app is Asha\'s membership', r.status === 200 && r.body.account.linked && r.body.account.memberCode === 'LG-0501', r.body);
  check('…and her Google account now opens the member account', (await one(`SELECT user_id FROM app_identities WHERE subject = 'check-g2'`))?.user_id === asha);
  r = await googleSignIn('check-g2', 'check.asha@gmail.com');
  check('next time with Google: straight in as the member', r.body.linked === true && r.body.account.memberCode === 'LG-0501', r.body);
  const ashaApp = r.body.accessToken as string;

  console.log('\n5. Linking at the front desk');
  const sneha = await staff('sneha@lyftgo.in');
  const rahul = await staff('rahul@lyftgo.in');
  r = await post('/app/link-code', a1.accessToken);
  const link = r.body;
  check('the app gets a 6-digit code and a claim token', /^\d{6}$/.test(link.code) && link.claimToken?.length > 20 && link.expiresIn === 600, link);
  r = await post('/app/link-code/claim', null, { claimToken: link.claimToken });
  check('claiming before the desk has linked it: not yet', r.body.linked === false && r.body.expired === false, r.body);
  r = await post(`/members/${priyaMember}/app-link`, rahul, { code: link.code });
  check('Marripalem\'s desk can\'t link a LYFT member', r.status === 404, r);
  r = await post(`/members/${priyaMember}/app-link`, sneha, { code: '000000' === link.code ? '111111' : '000000' });
  check('a wrong code is refused', r.status === 404, r);
  r = await post(`/members/${priyaMember}/app-link`, sneha, { code: `${link.code.slice(0, 3)} ${link.code.slice(3)}` });
  check('LYFT\'s desk types the code (with a space): linked, and the member page shows Apple', r.status === 200 && !!r.body.linked_at && r.body.identities.some((i: any) => i.provider === 'apple'), r.body);
  r = await post(`/members/${priyaMember}/app-link`, sneha, { code: link.code });
  check('the same code can\'t be used twice', r.status === 404, r);
  check('the visitor session ends at once', (await get('/app/account', a1.accessToken)).status === 401);
  r = await post('/app/link-code/claim', null, { claimToken: link.claimToken });
  check('the app claims the member\'s session', r.body.linked === true && !!r.body.accessToken && r.body.account.memberCode === 'LG-0388', r.body);
  r = await post('/app/link-code/claim', null, { claimToken: link.claimToken });
  check('…once', r.body.linked === false, r.body);
  r = await appleSignIn('check-a1');
  check('next time with Apple: straight in as Priya', r.body.linked === true && r.body.account.memberCode === 'LG-0388', r.body);
  const member = (await get(`/members/${priyaMember}`, sneha)).body;
  check('the member page lists the app sign-in', !!member.app_sign_in?.linked_at && member.app_sign_in.identities.length === 1, member.app_sign_in);
  const priyaApp = r.body.accessToken as string;
  const priyaRefresh = r.body.refreshToken as string;

  console.log('\n6. A phone number already on another visitor account');
  const p8 = await phoneSignIn(PHONES[1]);
  await post('/app/consent', p8.accessToken, { offers: false });
  await post('/app/about', p8.accessToken, { name: 'Check Phone' });
  const g3 = (await googleSignIn('check-g3', 'check.three@gmail.com')).body;
  // (the number just had a code: the 30-second limit would hold the next one back)
  await pool.query(`DELETE FROM app_sign_in_codes WHERE phone = $1`, [`+91${PHONES[1]}`]);
  await post('/app/phone/send-code', g3.accessToken, { phone: PHONES[1] });
  r = await post('/app/phone/verify', g3.accessToken, { phone: PHONES[1], code: '123456' });
  check('proving the number folds the phone account in: its answers come along', r.body.ok && r.body.account.signIns.phone === PHONES[1] && r.body.account.about?.name === 'Check Phone', r.body.account);
  check('…and the old phone session ends', (await get('/app/account', p8.accessToken)).status === 401);
  const again = await phoneSignIn(PHONES[1]);
  check('signing in by phone now opens the same account as Google', again.account.signIns.identities.some((i: any) => i.provider === 'google' && i.email === 'check.three@gmail.com'), again.account.signIns);

  console.log('\n7. Ways to sign in');
  r = await post('/app/identities/google', priyaApp, { idToken: idToken('google', { sub: 'check-g1', email: 'check.newperson@gmail.com' }) });
  check('someone else\'s Google account can\'t be added', r.status === 409, r);
  r = await post('/app/identities/google', priyaApp, { idToken: idToken('google', { sub: 'check-g4', email: 'check.priya@gmail.com' }) });
  check('Priya adds her Google account', r.status === 200 && r.body.signIns.identities.length === 2, r.body);
  const g4 = r.body.signIns.identities.find((i: any) => i.provider === 'google');
  r = await post('/app/identities/remove', priyaApp, { id: g4.id });
  check('…and removes it again', r.status === 200 && r.body.signIns.identities.length === 1, r.body);
  const solo = (await googleSignIn('check-g5', 'check.solo@gmail.com')).body;
  r = await post('/app/identities/remove', solo.accessToken, { id: solo.account.signIns.identities[0].id });
  check('the last way into an account can\'t be removed', r.status === 409, r);

  console.log('\n8. Unlinking and deleting');
  const revokesBefore = apple.revoke.length;
  r = await post(`/members/${priyaMember}/app-unlink`, sneha);
  check('the desk unlinks Priya\'s app: no sign-ins left, not linked', r.status === 200 && r.body.linked_at === null && r.body.identities.length === 0, r.body);
  check('…her Apple sign-in is revoked with Apple', apple.revoke.length === revokesBefore + 1 && apple.revoke.at(-1)?.get('token_type_hint') === 'refresh_token', apple.revoke.length);
  check('…and her app session can\'t be renewed', (await post('/auth/refresh', null, { refreshToken: priyaRefresh })).status === 401);
  r = await appleSignIn('check-a1');
  check('Apple now signs in as a visitor again', r.body.ok && r.body.linked === false, r.body);
  const withCode = await appleSignIn('check-a1', {}, { authorizationCode: 'code-a1b' });
  r = await post('/app/delete-account', withCode.body.accessToken);
  check('a visitor signed in with Apple deletes their account: its Apple sign-in is revoked', r.status === 204 && apple.revoke.length === revokesBefore + 2, [r.status, apple.revoke.length]);
  check('…and the Apple ID is forgotten', !(await one(`SELECT 1 FROM app_identities WHERE subject = 'check-a1'`)));
  r = await post('/app/delete-account', ashaApp);
  check('a member deletes their app account: their Google sign-in goes, the membership stays',
    r.status === 204 && !(await one(`SELECT 1 FROM app_identities WHERE subject = 'check-g2'`)) && !!(await one(`SELECT 1 FROM members WHERE member_code = 'LG-0501'`)), r);
  r = await googleSignIn('check-g2', 'check.asha@gmail.com');
  check('…signing in with that Google account again starts over at "We found you"', r.body.ok && r.body.linked === false && r.body.match?.memberCode === 'LG-0501', r.body);
} catch (err) {
  failures.push(`crashed: ${(err as Error).stack ?? err}`);
  console.error(err);
} finally {
  await reset().catch((e) => console.error('reset failed', e));
  api.kill();
  mock.close();
  await pool.end();
  console.log(`\n${passed} passed, ${failures.length} failed`);
  if (failures.length) {
    console.log(failures.map((f) => `  ✗ ${f}`).join('\n'));
    if (/Error|error/.test(apiLog)) console.log('\nAPI log:\n' + apiLog.slice(-2000));
    process.exit(1);
  }
}
