/*
 * End-to-end check of invitations, against stand-ins for Meta's WhatsApp Cloud API and Amazon SES (no message
 * leaves this machine), on the development database (the demo seed):
 *   1. templates sync from "Meta"; a campaign must fill every blank, and a pass link needs passes on;
 *   2. the email preview and a test send to the owner;
 *   3. an invitation to Simhachalam's lapsed members: one pass each, opted-out and bounced people skipped;
 *   4. the outbox sends template messages and signed SES emails with one-click unsubscribe;
 *   5. Meta's and Amazon's signed reports: delivered, read, failed, "Stop", bounce, complaint (unsigned ones refused);
 *   6. the pass page, its QR code, unsubscribe, and the front desk accepting the pass;
 *   7. daily caps hold, current LYFT members get no pass, and nobody is invited twice.
 *
 *   npm run check:invitations     (starts its own API on :4998 with JOBS=off; the dev server can keep running)
 *
 * It restores what it changes and removes what it creates.
 */
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';

const API_PORT = 4998;
const PUBLIC = `http://localhost:${API_PORT}`;
const TOPIC = 'arn:aws:sns:ap-south-1:000000000000:lyft-ses-events';
const APP_SECRET = 'check-app-secret';
const VERIFY = 'check-verify-token';

// ------------------------------------------------------------------ stand-ins --
const sent = { templates: [] as any[], emails: [] as { auth: string; body: any; mime: string }[] };
const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const TEMPLATES = [
  {
    name: 'lyft_invite_test', language: 'en', category: 'MARKETING', status: 'APPROVED',
    components: [
      { type: 'HEADER', format: 'IMAGE' },
      { type: 'BODY', text: 'Hi {{1}}, you’re invited to the new LYFT. Your free pass {{2}} is valid until {{3}}.' },
      { type: 'FOOTER', text: 'Reply STOP to opt out' },
      { type: 'BUTTONS', buttons: [{ type: 'QUICK_REPLY', text: 'Stop messages' }, { type: 'URL', text: 'View my pass', url: `${PUBLIC}/i/{{1}}` }] },
    ],
  },
  { name: 'lyft_pending_test', language: 'en', category: 'MARKETING', status: 'PENDING', components: [{ type: 'BODY', text: 'Hello {{1}}' }] },
];
const mock = http.createServer((req, res) => {
  let data = '';
  req.on('data', (c) => (data += c));
  req.on('end', () => {
    const url = new URL(req.url ?? '/', 'http://x');
    const json = (o: unknown) => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(o)); };
    if (req.method === 'POST' && url.pathname === '/v23.0/123456/messages') {
      const body = JSON.parse(data);
      sent.templates.push({ auth: req.headers.authorization, body });
      return json({ messaging_product: 'whatsapp', messages: [{ id: `wamid.check${sent.templates.length}` }] });
    }
    if (req.method === 'GET' && url.pathname === '/v23.0/999999/message_templates') return json({ data: TEMPLATES, paging: {} });
    if (req.method === 'POST' && url.pathname === '/v2/email/outbound-emails') {
      const body = JSON.parse(data);
      sent.emails.push({ auth: String(req.headers.authorization ?? ''), body, mime: Buffer.from(body.Content.Raw.Data, 'base64').toString('utf8') });
      return json({ MessageId: `ses-check-${sent.emails.length}` });
    }
    if (req.method === 'GET' && url.pathname === '/cert/key.pem') {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      return res.end(publicKey.export({ type: 'spki', format: 'pem' }));
    }
    res.writeHead(404);
    res.end();
  });
});
await new Promise<void>((r) => mock.listen(0, r));
const MOCK = `http://localhost:${(mock.address() as AddressInfo).port}`;

const ENV = {
  JOBS: 'off', PORT: String(API_PORT), PUBLIC_URL: PUBLIC,
  WHATSAPP_TOKEN: 'check-token', WHATSAPP_PHONE_NUMBER_ID: '123456', WHATSAPP_BUSINESS_ACCOUNT_ID: '999999',
  WHATSAPP_APP_SECRET: APP_SECRET, WHATSAPP_VERIFY_TOKEN: VERIFY, WHATSAPP_API_BASE: `${MOCK}/v23.0`,
  SES_ACCESS_KEY_ID: 'AKIACHECK', SES_SECRET_ACCESS_KEY: 'check-secret', EMAIL_FROM: 'LYFT <hello@lyft.test>', SES_ENDPOINT: MOCK,
  SES_SNS_TOPIC_ARNS: TOPIC, SES_SNS_CERT_BASE: `${MOCK}/cert/`,
};
Object.assign(process.env, ENV);
const { one, pool, query } = await import('../db/pool.js');
const { dispatchOutbox } = await import('../modules/messaging/service.js');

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
  const ok = await fetch(`${PUBLIC}/api/health`).then((r) => r.ok).catch(() => false);
  if (ok) break;
  await new Promise((r) => setTimeout(r, 1000));
}

type Res = { status: number; body: any; text: string; headers: Headers };
async function call(method: string, path: string, token?: string | null, body?: unknown, headers: Record<string, string> = {}, raw?: string): Promise<Res> {
  const r = await fetch(path.startsWith('http') ? path : `${PUBLIC}/api${path}`, {
    method,
    headers: { ...(raw === undefined ? { 'Content-Type': 'application/json' } : {}), ...(token ? { Authorization: `Bearer ${token}` } : {}), ...headers },
    body: raw ?? (body === undefined ? undefined : JSON.stringify(body)),
  });
  const text = await r.text();
  let parsed: any = text;
  try { parsed = JSON.parse(text); } catch { /* not JSON */ }
  return { status: r.status, body: parsed, text, headers: r.headers };
}
const signIn = async (email: string) => {
  const r = await call('POST', '/auth/login', null, { identifier: email, password: 'Lyft@2026', client: 'crm' });
  if (r.status !== 200) throw new Error(`sign-in ${email}: ${r.status} ${r.text}`);
  return r.body.accessToken as string;
};
// dates as the gym sees them (India), like the server's today()
const plusDays = (n: number) => new Date(Date.now() + n * 86_400_000).toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
/** The decoded text of a raw email's parts (they travel base64-encoded). */
const decoded = (mime: string) => mime.split(/\r\n\r\n/).slice(1).map((part) => {
  const b64 = part.split('\r\n--')[0].replace(/\r\n/g, '');
  return /^[A-Za-z0-9+/=]+$/.test(b64) ? Buffer.from(b64, 'base64').toString('utf8') : part;
}).join('\n');

const created: string[] = [];
const restore: (() => Promise<unknown>)[] = [];
const started = new Date();
let org = '';

try {
  const owner = await signIn('murali@lyftgo.in');
  const desk = await signIn('sneha@lyftgo.in');
  org = (await one(`SELECT organization_id FROM users WHERE email = 'murali@lyftgo.in'`))!.organization_id;
  const smh = (await one(`SELECT id FROM branches WHERE organization_id = $1 AND code = 'SMH'`, [org]))!.id;
  const settings0 = (await one(`SELECT messaging_settings FROM organizations WHERE id = $1`, [org]))!.messaging_settings;
  restore.push(() => pool.query(`UPDATE organizations SET messaging_settings = $2 WHERE id = $1`, [org, JSON.stringify(settings0)]));
  // never quiet during the check
  await call('PUT', '/messaging/settings', owner, { quietStart: 0, quietEnd: 0, senderName: null });

  console.log('\n1. Templates and campaign rules');
  const sync = await call('POST', '/messaging/whatsapp/templates/sync', owner);
  check('templates sync from Meta', sync.status === 200 && sync.body.count === 2, sync.body);
  const list = await call('GET', '/messaging/whatsapp/templates', owner);
  const tpl = list.body.find?.((t: any) => t.name === 'lyft_invite_test');
  check('the approved template: 3 blanks, an image header, its pass link second', tpl?.vars === 3 && tpl?.header === 'IMAGE' && tpl?.linkButton === 1, tpl);
  const integrations = await call('GET', '/messaging/integrations', owner);
  check('WhatsApp and email show as connected', integrations.body.channels.find((c: any) => c.channel === 'whatsapp')?.provider === 'WhatsApp Cloud API'
    && integrations.body.channels.find((c: any) => c.channel === 'email')?.provider === 'Amazon SES', integrations.body.channels);

  const base = {
    name: 'Check · come back to LYFT', type: 'invitation', audience: { kind: 'preset', key: 'ended_1y' }, branchIds: [smh], channels: ['whatsapp', 'email'],
    subject: 'You’re invited to the new LYFT, {{first_name}}', body: 'We’ve opened LYFT, our new gym in Visakhapatnam, and we’d love to see you there.\n\nYour pass is below.',
    offerCode: 'COMEBACK20', offerValidUntil: plusDays(30), attributionDays: 30, emailLayout: 'invitation',
    invite: { headline: 'You’re invited to the new LYFT', address: 'LYFT, Visakhapatnam', hours: 'Open 5am to 11pm, every day', mapUrl: 'https://maps.example/lyft' },
    whatsappTemplate: { name: 'lyft_invite_test', language: 'en', body: ['first_name', 'pass_code', 'pass_valid_until'] }, issuePasses: true, passValidDays: 30,
  };
  const short = await call('POST', '/campaigns', owner, { ...base, whatsappTemplate: { ...base.whatsappTemplate, body: ['first_name'] } });
  check('a template with a blank left unfilled is refused', short.status === 400, short.body);
  const nopass = await call('POST', '/campaigns', owner, { ...base, issuePasses: false });
  check('a pass link without passes is refused', nopass.status === 400, nopass.body);
  const pending = await call('POST', '/campaigns', owner, { ...base, whatsappTemplate: { name: 'lyft_pending_test', language: 'en', body: ['first_name'] } });
  check('a template Meta hasn’t approved is refused', pending.status === 400, pending.body);

  // the audience, and three people who won't get everything
  const people = await query(
    `SELECT m.id, u.phone, lower(u.email) AS email, m.marketing_opt_out FROM members m JOIN users u ON u.id = m.user_id JOIN member_current_membership cm ON cm.member_id = m.id
      WHERE m.branch_id = $1 AND cm.status = 'expired' AND cm.end_date >= current_date - 365 AND u.phone IS NOT NULL AND u.email IS NOT NULL AND NOT m.marketing_opt_out
      ORDER BY m.id`, [smh]);
  const [optedOut, bounced, stopper, emailBounce, complainer] = people;
  check('enough lapsed Simhachalam members with a phone and email to test', people.length >= 6, people.length);
  const optOutsBefore = await query(`SELECT id, marketing_opt_out FROM members WHERE branch_id = $1`, [smh]);
  restore.push(async () => {
    for (const m of optOutsBefore) await pool.query(`UPDATE members SET marketing_opt_out = $2 WHERE id = $1`, [m.id, m.marketing_opt_out]);
  });
  await pool.query(`UPDATE members SET marketing_opt_out = true WHERE id = $1`, [optedOut.id]);
  await pool.query(`INSERT INTO email_suppressions (organization_id, email, reason) VALUES ($1,$2,'bounce') ON CONFLICT DO NOTHING`, [org, bounced.email]);
  restore.push(() => pool.query(`DELETE FROM email_suppressions WHERE organization_id = $1 AND email = ANY($2)`, [org, [bounced.email, emailBounce.email, complainer.email]]));

  // the demo outbox holds queued sample messages: set them aside so only this check's messages go out
  const held = (await query(`UPDATE communication_logs SET status = 'logged' WHERE organization_id = $1 AND status = 'queued' RETURNING id`, [org])).map((r) => r.id);
  restore.push(() => pool.query(`UPDATE communication_logs SET status = 'queued' WHERE id = ANY($1)`, [held]));

  console.log('\n2. Preview and test send');
  const preview = await call('POST', '/campaigns/preview-email', owner, base);
  check('the email preview shows the offer, a sample pass and unsubscribe', preview.status === 200 && preview.body.html.includes('COMEBACK20') && preview.body.html.includes('I-00000') && preview.body.html.includes('Unsubscribe'),
    preview.status);
  const c1 = await call('POST', '/campaigns', owner, base);
  check('the invitation campaign saves', c1.status === 201, c1.body);
  created.push(c1.body.id);
  check('its template keeps the gym picture for the header', c1.body.whatsapp_template?.headerImage === `${PUBLIC}/brand/lyft-building.jpg`, c1.body.whatsapp_template);
  const test = await call('POST', `/campaigns/${c1.body.id}/test`, owner);
  check('a test goes to the owner on WhatsApp and email', test.body.results?.every((r: any) => r.ok) && sent.templates.length === 1 && sent.emails.length === 1, test.body);
  const subject = /^Subject: (.*)$/m.exec(sent.emails[0]?.mime ?? '')?.[1] ?? '';
  const subjectText = subject.replace(/=\?UTF-8\?B\?([^?]+)\?=/g, (_, b) => Buffer.from(b, 'base64').toString('utf8'));
  check('the test email is marked as a test, its subject encoded for the apostrophe', subjectText.startsWith('[Test] You’re invited') && subject.startsWith('=?UTF-8?B?'), subjectText);

  console.log('\n3. Sending the invitation');
  const audience = await query(
    `SELECT m.id, m.marketing_opt_out, u.email FROM members m JOIN users u ON u.id = m.user_id JOIN member_current_membership cm ON cm.member_id = m.id
      WHERE m.branch_id = $1 AND cm.status = 'expired' AND cm.end_date >= current_date - 365`, [smh]);
  const send = await call('POST', `/campaigns/${c1.body.id}/send`, owner);
  check('the campaign is sent to its whole audience', send.status === 200 && send.body.audience === audience.length, { sent: send.body, audience: audience.length });
  const passes = await query(`SELECT id, code, valid_until, member_id FROM day_passes WHERE campaign_id = $1`, [c1.body.id]);
  const invitable = audience.filter((m) => !m.marketing_opt_out);
  check('one pass for everyone not opted out', passes.length === invitable.length && !passes.some((p) => p.member_id === optedOut.id), { passes: passes.length, invitable: invitable.length });
  check('passes are LYFT invitation codes valid 30 days', passes.every((p) => /^I-\d{5}$/.test(p.code) && p.valid_until === plusDays(29)), passes[0]);
  const skipped = await query(`SELECT member_id, channel, skip_reason FROM campaign_recipients WHERE campaign_id = $1 AND status = 'skipped'`, [c1.body.id]);
  check('the opted-out member is skipped on both channels', skipped.filter((s) => s.member_id === optedOut.id).length === 2, skipped);
  check('the bounced address is skipped for email only', skipped.some((s) => s.member_id === bounced.id && s.channel === 'email' && /bounced/i.test(s.skip_reason)) && !skipped.some((s) => s.member_id === bounced.id && s.channel === 'whatsapp'), skipped);

  console.log('\n4. The outbox');
  for (let i = 0; i < 10 && (await dispatchOutbox()) > 0; i++) { /* until empty */ }
  const waSent = sent.templates.slice(1);
  const emSent = sent.emails.slice(1);
  check('a WhatsApp template message for each pass', waSent.length === passes.length, { wa: waSent.length, passes: passes.length });
  const withEmail = invitable.filter((m) => m.email && m.id !== bounced.id).length;
  check('an email for each pass with an address, but the bounced one', emSent.length === withEmail, { em: emSent.length, expected: withEmail });
  const w = waSent[0]?.body;
  const wPass = passes.find((p) => w?.template?.components?.find((c: any) => c.type === 'body')?.parameters?.[1]?.text === p.code);
  const button = w?.template?.components?.find((c: any) => c.type === 'button');
  check('the template carries the header picture, name, pass code and date', w?.template?.name === 'lyft_invite_test' && w.template.components[0].parameters[0].image.link.endsWith('/brand/lyft-building.jpg') && !!wPass, w);
  check('its link button (the second) opens that person’s pass', button?.index === '1' && new RegExp(`^${wPass?.code}\\.[0-9a-f]{16}$`).test(button.parameters[0].text), button);
  check('numbers go to Meta as 91… without the plus', /^91\d{10}$/.test(w?.to ?? ''), w?.to);
  const e = emSent[0];
  check('emails are signed with AWS Signature V4', /^AWS4-HMAC-SHA256 Credential=AKIACHECK\/\d{8}\/ap-south-1\/ses\/aws4_request, SignedHeaders=content-type;host;x-amz-date, Signature=[0-9a-f]{64}$/.test(e?.auth ?? ''), e?.auth);
  check('emails offer one-click unsubscribe', /List-Unsubscribe: <http:\/\/localhost:4998\/u\/m[0-9a-f-]{36}\.[0-9a-f]{20}>/.test(e?.mime ?? '') && /List-Unsubscribe-Post: List-Unsubscribe=One-Click/.test(e?.mime ?? ''), e?.mime.slice(0, 600));
  const html = Buffer.from((e?.mime ?? '').split('Content-Type: text/html; charset=UTF-8\r\nContent-Transfer-Encoding: base64\r\n\r\n')[1]?.split('\r\n--')[0] ?? '', 'base64').toString('utf8');
  check('the email has the pass QR code, its code and the offer', /\/i\/I-\d{5}\.[0-9a-f]{16}\/qr\.png/.test(html) && /I-\d{5}/.test(html) && html.includes('COMEBACK20'), html.slice(0, 200));
  const logged = await one(`SELECT body, status, provider, external_id FROM communication_logs WHERE campaign_id = $1 AND channel = 'whatsapp' AND status = 'sent' LIMIT 1`, [c1.body.id]);
  check('the log shows the template’s words filled in', /^Hi .+, you’re invited to the new LYFT\. Your free pass I-\d{5} is valid until .+\.$/.test(logged?.body ?? '') && logged?.provider === 'WhatsApp Cloud API', logged);

  console.log('\n5. Reports from Meta and Amazon');
  const metaPost = (payload: unknown, secret = APP_SECRET) => {
    const raw = JSON.stringify(payload);
    return call('POST', '/webhooks/whatsapp', null, undefined, { 'Content-Type': 'application/json', 'X-Hub-Signature-256': `sha256=${crypto.createHmac('sha256', secret).update(raw).digest('hex')}` }, raw);
  };
  const statuses = (id: string, status: string, extra = {}) => ({ entry: [{ changes: [{ value: { statuses: [{ id, status, timestamp: String(Math.floor(Date.now() / 1000)), ...extra }] } }] }] });
  const verifyGet = await call('GET', `/webhooks/whatsapp?hub.mode=subscribe&hub.verify_token=${VERIFY}&hub.challenge=4242`);
  check('Meta’s webhook check gets its challenge back', verifyGet.status === 200 && verifyGet.text === '4242', verifyGet.text);
  const wamids = await query(`SELECT l.id, l.external_id, cr.member_id FROM communication_logs l JOIN campaign_recipients cr ON cr.communication_log_id = l.id WHERE l.campaign_id = $1 AND l.channel = 'whatsapp' ORDER BY l.created_at`, [c1.body.id]);
  const forged = await metaPost(statuses(wamids[0].external_id, 'read'), 'wrong-secret');
  check('a report with a wrong signature is refused', forged.status === 401, forged.status);
  await metaPost(statuses(wamids[0].external_id, 'delivered'));
  await metaPost(statuses(wamids[0].external_id, 'read'));
  const r0 = await one(`SELECT status, delivered_at, read_at FROM communication_logs WHERE id = $1`, [wamids[0].id]);
  check('delivered, then read, is recorded', r0?.status === 'delivered' && !!r0.delivered_at && !!r0.read_at, r0);
  await metaPost(statuses(wamids[1].external_id, 'failed', { errors: [{ code: 131026, title: 'Message undeliverable' }] }));
  const r1 = await one(`SELECT status, error FROM communication_logs WHERE id = $1`, [wamids[1].id]);
  check('a failed message is marked with Meta’s reason', r1?.status === 'failed' && /undeliverable/.test(r1.error), r1);
  const stopPhone = String(stopper.phone).replace(/\D/g, '').slice(-10);
  await metaPost({ entry: [{ changes: [{ value: { messages: [{ from: `91${stopPhone}`, type: 'button', button: { text: 'Stop messages', payload: 'Stop messages' } }] } }] }] });
  check('a “Stop” reply opts them out', (await one(`SELECT marketing_opt_out FROM members WHERE id = $1`, [stopper.id]))?.marketing_opt_out === true);
  check('and their profile shows the reply', !!(await one(`SELECT 1 FROM communication_logs WHERE member_id = $1 AND direction = 'inbound' AND created_at >= $2`, [stopper.id, started])));

  const snsPost = (msg: Record<string, string>, sign = true) => {
    const fields = ['Message', 'MessageId', 'Subject', 'Timestamp', 'TopicArn', 'Type'];
    const full: Record<string, string> = { Type: 'Notification', MessageId: crypto.randomUUID(), TopicArn: TOPIC, Timestamp: new Date().toISOString(), SignatureVersion: '2', SigningCertURL: `${MOCK}/cert/key.pem`, ...msg };
    const toSign = fields.filter((k) => full[k] !== undefined).map((k) => `${k}\n${full[k]}\n`).join('');
    full.Signature = sign ? crypto.sign('sha256', Buffer.from(toSign), privateKey).toString('base64') : 'bm90IGEgc2lnbmF0dXJl';
    return call('POST', '/webhooks/ses', null, undefined, { 'Content-Type': 'text/plain' }, JSON.stringify(full));
  };
  const emailLogs = await query(`SELECT l.id, l.external_id, lower(l.recipient) AS email FROM communication_logs l WHERE l.campaign_id = $1 AND l.channel = 'email' AND l.external_id IS NOT NULL`, [c1.body.id]);
  const delivered = emailLogs.find((l) => l.email !== emailBounce.email && l.email !== complainer.email)!;
  await snsPost({ Message: JSON.stringify({ eventType: 'Delivery', mail: { messageId: delivered.external_id } }) });
  check('an SES delivery is recorded', !!(await one(`SELECT delivered_at FROM communication_logs WHERE id = $1`, [delivered.id]))?.delivered_at);
  const bLog = emailLogs.find((l) => l.email === emailBounce.email)!;
  await snsPost({ Message: JSON.stringify({ eventType: 'Bounce', mail: { messageId: bLog.external_id }, bounce: { bounceType: 'Permanent', bouncedRecipients: [{ emailAddress: emailBounce.email }] } }) });
  check('a hard bounce puts the address on the never-email list', (await one(`SELECT reason FROM email_suppressions WHERE organization_id = $1 AND email = $2`, [org, emailBounce.email]))?.reason === 'bounce');
  check('and marks that email failed', (await one(`SELECT status FROM communication_logs WHERE id = $1`, [bLog.id]))?.status === 'failed');
  const cLog = emailLogs.find((l) => l.email === complainer.email)!;
  await snsPost({ Message: JSON.stringify({ eventType: 'Complaint', mail: { messageId: cLog.external_id }, complaint: { complainedRecipients: [{ emailAddress: complainer.email }] } }) });
  check('a spam complaint suppresses the address and opts them out',
    (await one(`SELECT reason FROM email_suppressions WHERE organization_id = $1 AND email = $2`, [org, complainer.email]))?.reason === 'complaint'
    && (await one(`SELECT marketing_opt_out FROM members WHERE id = $1`, [complainer.id]))?.marketing_opt_out === true);
  const badSns = await snsPost({ Message: JSON.stringify({ eventType: 'Bounce', mail: { messageId: 'x' }, bounce: { bounceType: 'Permanent', bouncedRecipients: [{ emailAddress: people[5].email }] } }) }, false);
  check('an unsigned SNS message is refused', badSns.status === 403, badSns.status);
  const otherTopic = await snsPost({ TopicArn: 'arn:aws:sns:ap-south-1:1:someone-else', Message: '{}' });
  check('a message from another topic is refused', otherTopic.status === 403, otherTopic.status);

  console.log('\n6. Pass page, unsubscribe and the front desk');
  const myPass = passes.find((p) => p.member_id === people[5].id)!;
  const token = `${myPass.code}.${(await import('../modules/app/signin.js')).passSignature(`LYFT|trial|${myPass.code}|${myPass.valid_until}`)}`;
  const pg = await call('GET', `${PUBLIC}/i/${token}`);
  check('the pass page shows their code', pg.status === 200 && pg.text.includes(myPass.code) && pg.text.includes('front desk'), pg.status);
  check('opening it counts as a click', !!(await one(`SELECT 1 FROM communication_logs l JOIN campaign_recipients cr ON cr.communication_log_id = l.id WHERE cr.pass_id = $1 AND l.clicked_at IS NOT NULL`, [myPass.id])));
  const qr = await fetch(`${PUBLIC}/i/${token}/qr.png`);
  const png = Buffer.from(await qr.arrayBuffer());
  check('its QR code is a PNG', qr.status === 200 && png.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])), qr.status);
  check('a tampered pass link is not found', (await call('GET', `${PUBLIC}/i/${myPass.code}.0000000000000000`)).status === 404);
  check('the sample pass page works', (await call('GET', `${PUBLIC}/i/sample`)).text.includes('Sample'));
  check('the gym pictures are served', (await fetch(`${PUBLIC}/brand/lyft-logo.jpg`)).status === 200);
  const unsubLink = /List-Unsubscribe: <([^>]+)>/.exec(emSent.find((m) => decoded(m.mime).includes(myPass.code))?.mime ?? '')?.[1] ?? '';
  check('the unsubscribe link asks first', (await call('GET', unsubLink)).text.includes('Unsubscribe?'));
  await call('POST', unsubLink, null, undefined, { 'Content-Type': 'application/x-www-form-urlencoded' }, 'List-Unsubscribe=One-Click');
  check('one-click unsubscribe opts them out', (await one(`SELECT marketing_opt_out FROM members WHERE id = $1`, [people[5].id]))?.marketing_opt_out === true);

  const typed = await call('POST', '/day-passes/check', desk, { code: myPass.code.replace('-', '') });
  check('the LYFT desk finds a typed invitation code', typed.status === 200 && typed.body.pass?.code === myPass.code, typed.body);
  check('and sees it’s an invitation, from which campaign, with the offer', typed.body.pass?.source === 'invitation' && typed.body.pass?.campaign_name === base.name && typed.body.pass?.offer_code === 'COMEBACK20' && typed.body.pass?.member_branch === 'Simhachalam', typed.body.pass);
  const { passPayload } = await import('../modules/app/signin.js');
  const scanned = await call('POST', '/day-passes/check', desk, { code: passPayload(myPass) });
  check('the scanned QR code is genuine', scanned.body.genuine === true && scanned.body.pass?.state === 'valid', scanned.body);
  const used = await call('POST', `/day-passes/${myPass.id}/use`, desk);
  check('the desk lets them in once', used.status === 200 && used.body.state === 'used' && (await call('POST', `/day-passes/${myPass.id}/use`, desk)).status === 409, used.body);
  const detail = await call('GET', `/campaigns/${c1.body.id}`, owner);
  const eng = detail.body.engagement;
  check('the campaign counts passes issued and used, reads, clicks and opt-outs',
    eng?.passes_issued === passes.length && eng?.passes_used === 1 && eng?.read >= 1 && eng?.clicked >= 1 && eng?.delivered >= 2 && eng?.opted_out >= 3, eng);

  console.log('\n7. Daily caps and no second invitation');
  const today = await one(`SELECT count(*)::int AS n FROM communication_logs WHERE organization_id = $1 AND channel = 'whatsapp' AND promotional AND status IN ('sent','delivered')
    AND sent_at >= (date_trunc('day', now() AT TIME ZONE 'Asia/Kolkata') AT TIME ZONE 'Asia/Kolkata')`, [org]);
  await call('PUT', '/messaging/settings', owner, { quietStart: 0, quietEnd: 0, senderName: null, dailyCaps: { whatsapp: today!.n + 1 } });
  const c2 = await call('POST', '/campaigns', owner, { ...base, name: 'Check · active members', audience: { kind: 'preset', key: 'active' }, channels: ['whatsapp'] });
  created.push(c2.body.id);
  await call('POST', `/campaigns/${c2.body.id}/send`, owner);
  const before = sent.templates.length;
  for (let i = 0; i < 5 && (await dispatchOutbox()) > 0; i++) { /* until the cap */ }
  const waiting = await one(`SELECT count(*)::int AS n FROM communication_logs WHERE campaign_id = $1 AND status = 'queued'`, [c2.body.id]);
  check('the daily cap lets exactly one more WhatsApp out today', sent.templates.length - before === 1 && waiting!.n > 0, { sentNow: sent.templates.length - before, waiting: waiting!.n });
  const lyf = (await one(`SELECT id FROM branches WHERE organization_id = $1 AND code = 'LYF'`, [org]))!.id;
  const c3 = await call('POST', '/campaigns', owner, { ...base, name: 'Check · LYFT members', audience: { kind: 'preset', key: 'active' }, branchIds: [lyf], channels: ['email'], whatsappTemplate: null });
  created.push(c3.body.id);
  await call('POST', `/campaigns/${c3.body.id}/send`, owner);
  const lyftRecipients = await query(`SELECT status, skip_reason FROM campaign_recipients WHERE campaign_id = $1`, [c3.body.id]);
  check('current LYFT members never get an invitation pass', lyftRecipients.length > 0 && lyftRecipients.every((r) => r.status === 'skipped' && r.skip_reason === 'Already a LYFT member')
    && (await one(`SELECT count(*)::int AS n FROM day_passes WHERE campaign_id = $1`, [c3.body.id]))!.n === 0, lyftRecipients.slice(0, 3));
  const dup = await call('POST', `/campaigns/${c1.body.id}/duplicate`, owner);
  created.push(dup.body.id);
  const again = await call('POST', `/campaigns/${dup.body.id}/send`, owner);
  const second = await query(`SELECT status, skip_reason FROM campaign_recipients WHERE campaign_id = $1`, [dup.body.id]);
  check('sending the same invitation again invites nobody twice', again.status === 200 && second.length > 0 && second.every((s) => s.status === 'skipped')
    && (await one(`SELECT count(*)::int AS n FROM day_passes WHERE campaign_id = $1`, [dup.body.id]))!.n === 0, second.slice(0, 3));
} catch (err) {
  failures.push(`crashed: ${(err as Error).stack ?? err}`);
  console.error(err);
} finally {
  // clean up: what the campaigns made, then the settings, opt-outs and suppressions changed
  if (created.length) {
    await pool.query(`DELETE FROM communication_logs WHERE campaign_id = ANY($1)`, [created]);
    await pool.query(`DELETE FROM campaign_recipients WHERE campaign_id = ANY($1)`, [created]);
    await pool.query(`DELETE FROM day_passes WHERE campaign_id = ANY($1)`, [created]);
    await pool.query(`DELETE FROM campaigns WHERE id = ANY($1)`, [created]);
  }
  if (org) {
    await pool.query(`DELETE FROM communication_logs WHERE organization_id = $1 AND direction = 'inbound' AND provider = 'WhatsApp Cloud API' AND created_at >= $2`, [org, started]);
    await pool.query(`DELETE FROM whatsapp_templates WHERE organization_id = $1 AND name LIKE 'lyft_%_test'`, [org]);
  }
  for (const r of restore.reverse()) await r().catch((e) => console.error('restore failed', e));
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
