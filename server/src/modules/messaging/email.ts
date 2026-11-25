import crypto from 'node:crypto';
import { config } from '../../config.js';
import { pool, query } from '../../db/pool.js';
import { systemAudit } from '../../lib/audit.js';

/*
 * Email through Amazon SES (API v2), with no AWS SDK: requests are signed with Signature V4 here. Messages go as raw
 * MIME, so they carry a plain-text and an HTML part plus one-click unsubscribe headers (List-Unsubscribe and
 * List-Unsubscribe-Post), which Gmail and Yahoo expect from bulk senders.
 *
 * SES reports back through SNS (a configuration set's event destination): bounces put the address on
 * email_suppressions (never emailed again), complaints do that and opt the person out, deliveries are recorded.
 */

export const sesConnected = () => !!(config.ses.accessKeyId && config.ses.secretAccessKey && config.ses.from);

const sha256hex = (s: string | Buffer) => crypto.createHash('sha256').update(s).digest('hex');
const hmac = (key: crypto.BinaryLike, msg: string) => crypto.createHmac('sha256', key).update(msg).digest();

async function sesPost(path: string, body: unknown) {
  const region = config.ses.region;
  const url = new URL((config.ses.endpoint ?? `https://email.${region}.amazonaws.com`) + path);
  const payload = JSON.stringify(body);
  const amzDate = new Date().toISOString().replace(/[:-]|\.\d{3}/g, ''); // 20261125T101530Z
  const day = amzDate.slice(0, 8);
  const signedHeaders = 'content-type;host;x-amz-date';
  const canonical = ['POST', url.pathname, '', `content-type:application/json\nhost:${url.host}\nx-amz-date:${amzDate}\n`, signedHeaders, sha256hex(payload)].join('\n');
  const scope = `${day}/${region}/ses/aws4_request`;
  const toSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256hex(canonical)].join('\n');
  const key = hmac(hmac(hmac(hmac(`AWS4${config.ses.secretAccessKey}`, day), region), 'ses'), 'aws4_request');
  const signature = crypto.createHmac('sha256', key).update(toSign).digest('hex');
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 15_000);
  try {
    const res = await fetch(url, {
      method: 'POST',
      signal: ctl.signal,
      headers: {
        'Content-Type': 'application/json',
        'X-Amz-Date': amzDate,
        Authorization: `AWS4-HMAC-SHA256 Credential=${config.ses.accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
      },
      body: payload,
    });
    const data: any = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(`Email (SES): ${data?.message ?? data?.Message ?? `responded ${res.status}`}`);
    return data;
  } finally {
    clearTimeout(timer);
  }
}

/** RFC 2047 for a header that isn't plain ASCII. */
const encodeHeader = (s: string) => (/^[\x20-\x7e]*$/.test(s) ? s : `=?UTF-8?B?${Buffer.from(s, 'utf8').toString('base64')}?=`);
const b64lines = (s: string) => Buffer.from(s, 'utf8').toString('base64').replace(/.{1,76}/g, '$&\r\n');

export interface Email {
  to: string;
  subject: string;
  text: string;
  html?: string | null;
  /** one-click unsubscribe address (List-Unsubscribe) */
  unsubscribeUrl?: string | null;
  /** our log id, so SES events can be matched even without the message id */
  reference?: string | null;
}

/** The raw message: headers, then a text part and (when there is one) an HTML part. */
export function mime(e: Email) {
  const boundary = `lyft-${crypto.randomUUID()}`;
  const headers = [
    `From: ${config.ses.from}`,
    `To: ${e.to}`,
    ...(config.ses.replyTo ? [`Reply-To: ${config.ses.replyTo}`] : []),
    `Subject: ${encodeHeader(e.subject)}`,
    `Date: ${new Date().toUTCString()}`,
    'MIME-Version: 1.0',
    ...(e.unsubscribeUrl ? [`List-Unsubscribe: <${e.unsubscribeUrl}>`, 'List-Unsubscribe-Post: List-Unsubscribe=One-Click'] : []),
  ];
  if (!e.html) {
    return [...headers, 'Content-Type: text/plain; charset=UTF-8', 'Content-Transfer-Encoding: base64', '', b64lines(e.text)].join('\r\n');
  }
  return [
    ...headers,
    `Content-Type: multipart/alternative; boundary="${boundary}"`,
    '',
    `--${boundary}`, 'Content-Type: text/plain; charset=UTF-8', 'Content-Transfer-Encoding: base64', '', b64lines(e.text),
    `--${boundary}`, 'Content-Type: text/html; charset=UTF-8', 'Content-Transfer-Encoding: base64', '', b64lines(e.html),
    `--${boundary}--`, '',
  ].join('\r\n');
}

export async function sendEmail(e: Email) {
  const data = await sesPost('/v2/email/outbound-emails', {
    Content: { Raw: { Data: Buffer.from(mime(e), 'utf8').toString('base64') } },
    ...(config.ses.configurationSet ? { ConfigurationSetName: config.ses.configurationSet } : {}),
    ...(e.reference ? { EmailTags: [{ Name: 'log', Value: e.reference.replace(/[^A-Za-z0-9_-]/g, '') }] } : {}),
  });
  return { externalId: (data?.MessageId as string | undefined) ?? null };
}

// ------------------------------------------------------------- SNS webhook --

const certs = new Map<string, string>();

/** An SNS message is genuine when its signature verifies against Amazon's certificate (fetched from an SNS host only). */
export async function verifySns(msg: any): Promise<boolean> {
  if (!msg?.Signature || !msg?.SigningCertURL || !msg?.Type) return false;
  if (!config.ses.snsTopicArns.includes(msg.TopicArn)) return false;
  let certUrl: URL;
  try {
    certUrl = new URL(msg.SigningCertURL);
  } catch {
    return false;
  }
  const testBase = process.env.SES_SNS_CERT_BASE; // the checks serve a stand-in key; never set in production
  const amazon = certUrl.protocol === 'https:' && /^sns\.[a-z0-9-]+\.amazonaws\.com$/.test(certUrl.hostname) && certUrl.pathname.endsWith('.pem');
  if (!amazon && !(testBase && !config.isProd && msg.SigningCertURL.startsWith(testBase))) return false;
  const fields = msg.Type === 'Notification'
    ? ['Message', 'MessageId', 'Subject', 'Timestamp', 'TopicArn', 'Type']
    : ['Message', 'MessageId', 'SubscribeURL', 'Timestamp', 'Token', 'TopicArn', 'Type'];
  const toSign = fields.filter((k) => msg[k] !== undefined && msg[k] !== null).map((k) => `${k}\n${msg[k]}\n`).join('');
  let pem = certs.get(msg.SigningCertURL);
  if (!pem) {
    const res = await fetch(msg.SigningCertURL);
    if (!res.ok) return false;
    pem = await res.text();
    certs.set(msg.SigningCertURL, pem);
  }
  try {
    return crypto.verify(msg.SignatureVersion === '2' ? 'sha256' : 'sha1', Buffer.from(toSign, 'utf8'), pem, Buffer.from(msg.Signature, 'base64'));
  } catch {
    return false;
  }
}

export async function handleSnsMessage(msg: any) {
  if (msg.Type === 'SubscriptionConfirmation') {
    const u = new URL(msg.SubscribeURL);
    if (u.protocol === 'https:' && /^sns\.[a-z0-9-]+\.amazonaws\.com$/.test(u.hostname)) await fetch(u);
    return;
  }
  if (msg.Type !== 'Notification') return;
  let event: any;
  try {
    event = JSON.parse(msg.Message);
  } catch {
    return;
  }
  const kind: string = event.eventType ?? event.notificationType ?? '';
  const messageId: string | undefined = event.mail?.messageId;
  if (kind === 'Delivery' && messageId) {
    const rows = await query(
      `UPDATE communication_logs SET status = CASE WHEN status IN ('queued','sent') THEN 'delivered' ELSE status END, delivered_at = COALESCE(delivered_at, now())
        WHERE external_id = $1 AND channel = 'email' RETURNING id`, [messageId]);
    await pool.query(`UPDATE campaign_recipients SET status = 'delivered' WHERE communication_log_id = ANY($1) AND status IN ('queued','sent')`, [rows.map((r) => r.id)]);
  } else if (kind === 'Bounce') {
    // a soft (transient) bounce is retried by SES; only a permanent one means the address is dead
    if (event.bounce?.bounceType !== 'Permanent') return;
    for (const r of event.bounce?.bouncedRecipients ?? []) await suppress(String(r.emailAddress ?? ''), 'bounce', r.diagnosticCode ?? event.bounce?.bounceSubType ?? null, messageId);
  } else if (kind === 'Complaint') {
    for (const r of event.complaint?.complainedRecipients ?? []) await suppress(String(r.emailAddress ?? ''), 'complaint', event.complaint?.complaintFeedbackType ?? null, messageId);
  } else if (kind === 'Click' && messageId) {
    await pool.query(`UPDATE communication_logs SET clicked_at = COALESCE(clicked_at, now()) WHERE external_id = $1 AND channel = 'email'`, [messageId]);
  }
}

async function suppress(address: string, reason: 'bounce' | 'complaint', detail: string | null, messageId?: string) {
  const email = address.trim().toLowerCase().replace(/^.*<([^>]+)>.*$/, '$1');
  if (!email.includes('@')) return;
  // every organisation that has this address on file (one, in practice)
  const orgs = await query(
    `SELECT DISTINCT organization_id FROM users WHERE lower(email) = $1 UNION SELECT DISTINCT organization_id FROM leads WHERE lower(email) = $1`, [email]);
  for (const { organization_id: orgId } of orgs) {
    await pool.query(
      `INSERT INTO email_suppressions (organization_id, email, reason, detail) VALUES ($1,$2,$3,$4)
       ON CONFLICT (organization_id, email) DO UPDATE SET reason = CASE WHEN EXCLUDED.reason = 'complaint' THEN 'complaint' ELSE email_suppressions.reason END, detail = EXCLUDED.detail`,
      [orgId, email, reason, detail ? String(detail).slice(0, 300) : null],
    );
    if (reason === 'complaint') {
      const ms = await query(
        `UPDATE members m SET marketing_opt_out = true FROM users u WHERE u.id = m.user_id AND m.organization_id = $1 AND lower(u.email) = $2 AND NOT m.marketing_opt_out RETURNING m.id, m.branch_id`,
        [orgId, email]);
      for (const m of ms) {
        await systemAudit(pool, orgId, { action: 'consent.updated', entityType: 'member', entityId: m.id, branchId: m.branch_id, summary: 'Opted out of promotional messages (marked an email as spam)' });
      }
      await pool.query(`UPDATE leads SET marketing_opt_out = true WHERE organization_id = $1 AND lower(email) = $2`, [orgId, email]);
    }
  }
  if (messageId) {
    const rows = await query(
      `UPDATE communication_logs SET status = 'failed', error = $2 WHERE external_id = $1 AND channel = 'email' RETURNING id`,
      [messageId, reason === 'bounce' ? 'Bounced: the address doesn’t exist' : 'Marked as spam'],
    );
    if (reason === 'bounce') await pool.query(`UPDATE campaign_recipients SET status = 'failed' WHERE communication_log_id = ANY($1)`, [rows.map((r) => r.id)]);
  }
}
