import crypto from 'node:crypto';
import { config } from '../../config.js';
import { one, pool, query } from '../../db/pool.js';
import { systemAudit } from '../../lib/audit.js';

/*
 * WhatsApp Cloud API, straight to Meta (no reseller). A message a business starts must be a template Meta has
 * approved; its {{1}}, {{2}}… are filled per person. Meta reports each message's fate (sent, delivered, read,
 * failed) and forwards replies to our webhook: a "Stop" there opts the person out of promotions.
 *
 * Positional variables ({{1}}) only; templates are made in WhatsApp Manager and synced here.
 */

export const whatsappCloud = () => !!(config.whatsapp.token && config.whatsapp.phoneNumberId);

/** What a log row carries to send one template message. */
export interface TemplatePayload {
  name: string;
  language: string;
  /** values for {{1}}, {{2}}… in the body */
  body: string[];
  headerImage?: string | null;
  /** the per-person end of a link button's address, and that button's position */
  button?: { index: number; param: string } | null;
}

async function graph(path: string, init: RequestInit = {}) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 15_000);
  try {
    const res = await fetch(`${config.whatsapp.apiBase}/${path}`, {
      ...init,
      signal: ctl.signal,
      headers: { Authorization: `Bearer ${config.whatsapp.token}`, 'Content-Type': 'application/json', ...(init.headers ?? {}) },
    });
    const data: any = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data?.error?.message ? `WhatsApp: ${data.error.message}` : `WhatsApp responded ${res.status}`);
    return data;
  } finally {
    clearTimeout(timer);
  }
}

/** Meta wants the international number without the plus: +91 98765 43210 → 919876543210. */
export const waNumber = (phone: string) => {
  const d = phone.replace(/\D/g, '');
  return d.length === 10 ? `91${d}` : d;
};

export async function sendTemplate(to: string, t: TemplatePayload) {
  const components: unknown[] = [];
  if (t.headerImage) components.push({ type: 'header', parameters: [{ type: 'image', image: { link: t.headerImage } }] });
  // Meta refuses an empty value: a blank shows as a dash
  if (t.body.length) components.push({ type: 'body', parameters: t.body.map((text) => ({ type: 'text', text: text?.trim() || '–' })) });
  if (t.button) components.push({ type: 'button', sub_type: 'url', index: String(t.button.index), parameters: [{ type: 'text', text: t.button.param }] });
  const data = await graph(`${config.whatsapp.phoneNumberId}/messages`, {
    method: 'POST',
    body: JSON.stringify({
      messaging_product: 'whatsapp', recipient_type: 'individual', to: waNumber(to), type: 'template',
      template: { name: t.name, language: { code: t.language }, components },
    }),
  });
  return { externalId: (data?.messages?.[0]?.id as string | undefined) ?? null };
}

/** The app's sign-in code, in the approved authentication template (its body and its copy-code button take the code). */
export async function sendAuthCode(to: string, code: string) {
  return sendTemplate(to, {
    name: config.whatsapp.authTemplate!, language: config.whatsapp.authTemplateLanguage, body: [code], button: { index: 0, param: code },
  });
}

// ---------------------------------------------------------------- templates --

/** What a campaign needs to know about a template: its text, how many {{n}}, an image header, a per-person link. */
export function templateShape(components: any[]) {
  const body = components.find((c) => c.type === 'BODY');
  const header = components.find((c) => c.type === 'HEADER');
  const buttons: any[] = components.find((c) => c.type === 'BUTTONS')?.buttons ?? [];
  const text: string = body?.text ?? '';
  const vars = Math.max(0, ...[...text.matchAll(/\{\{\s*(\d+)\s*\}\}/g)].map((m) => Number(m[1])));
  const linkIndex = buttons.findIndex((b) => b.type === 'URL' && /\{\{\s*1\s*\}\}/.test(b.url ?? ''));
  return {
    text,
    vars,
    header: (header?.format as string | undefined) ?? null, // IMAGE, TEXT, VIDEO, DOCUMENT
    headerText: header?.format === 'TEXT' ? (header.text as string) : null,
    footer: (components.find((c) => c.type === 'FOOTER')?.text as string | undefined) ?? null,
    buttons: buttons.map((b) => ({ type: b.type as string, text: b.text as string, url: (b.url as string | undefined) ?? null })),
    linkButton: linkIndex >= 0 ? linkIndex : null,
  };
}

/** Pulls every template from WhatsApp Manager into whatsapp_templates (replacing what was there). */
export async function syncTemplates(orgId: string) {
  if (!whatsappCloud() || !config.whatsapp.businessAccountId) throw new Error('WhatsApp Cloud API is not connected (WHATSAPP_BUSINESS_ACCOUNT_ID)');
  const all: any[] = [];
  let after: string | null = null;
  for (let i = 0; i < 20; i++) {
    const data = await graph(`${config.whatsapp.businessAccountId}/message_templates?fields=name,language,category,status,components&limit=100${after ? `&after=${encodeURIComponent(after)}` : ''}`);
    all.push(...(data?.data ?? []));
    after = data?.paging?.next ? data?.paging?.cursors?.after ?? null : null;
    if (!after) break;
  }
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(`DELETE FROM whatsapp_templates WHERE organization_id = $1`, [orgId]);
    for (const t of all) {
      await client.query(
        `INSERT INTO whatsapp_templates (organization_id, name, language, category, status, components) VALUES ($1,$2,$3,$4,$5,$6)
         ON CONFLICT (organization_id, name, language) DO UPDATE SET category = EXCLUDED.category, status = EXCLUDED.status, components = EXCLUDED.components, synced_at = now()`,
        [orgId, t.name, t.language, t.category ?? 'UNKNOWN', t.status ?? 'UNKNOWN', JSON.stringify(t.components ?? [])],
      );
    }
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
  return all.length;
}

// ------------------------------------------------------------------ webhook --

/** Meta signs each webhook call with the app secret (X-Hub-Signature-256: sha256=<hex>). */
export function verifyMetaSignature(raw: Buffer, header: string | undefined) {
  if (!config.whatsapp.appSecret || !header?.startsWith('sha256=')) return false;
  const expected = crypto.createHmac('sha256', config.whatsapp.appSecret).update(raw).digest('hex');
  const got = header.slice(7);
  return got.length === expected.length && crypto.timingSafeEqual(Buffer.from(got), Buffer.from(expected));
}

const STOP = /^\s*(stop|stop messages|stop promotions|unsubscribe|opt out)\s*[.!]?\s*$/i;

export async function handleWhatsappWebhook(body: any) {
  for (const entry of body?.entry ?? []) {
    for (const change of entry?.changes ?? []) {
      const value = change?.value ?? {};
      for (const s of value.statuses ?? []) await applyStatus(s);
      for (const m of value.messages ?? []) await applyInbound(m);
    }
  }
}

async function applyStatus(s: any) {
  if (!s?.id) return;
  const at = s.timestamp ? new Date(Number(s.timestamp) * 1000) : new Date();
  if (s.status === 'failed') {
    const err = s.errors?.[0];
    const rows = await query(
      `UPDATE communication_logs SET status = 'failed', error = $2 WHERE external_id = $1 AND channel = 'whatsapp' RETURNING id`,
      [s.id, String(err?.error_data?.details ?? err?.message ?? err?.title ?? 'Failed at WhatsApp').slice(0, 300)],
    );
    await pool.query(`UPDATE campaign_recipients SET status = 'failed' WHERE communication_log_id = ANY($1)`, [rows.map((r) => r.id)]);
    return;
  }
  if (s.status !== 'delivered' && s.status !== 'read' && s.status !== 'sent') return;
  const read = s.status === 'read';
  const delivered = s.status !== 'sent';
  const rows = await query(
    `UPDATE communication_logs
        SET status = CASE WHEN $3 AND status IN ('queued', 'sent') THEN 'delivered' ELSE status END,
            sent_at = COALESCE(sent_at, $2),
            delivered_at = CASE WHEN $3 THEN COALESCE(delivered_at, $2) ELSE delivered_at END,
            read_at = CASE WHEN $4 THEN COALESCE(read_at, $2) ELSE read_at END
      WHERE external_id = $1 AND channel = 'whatsapp' RETURNING id`,
    [s.id, at, delivered, read],
  );
  if (delivered) await pool.query(`UPDATE campaign_recipients SET status = 'delivered' WHERE communication_log_id = ANY($1) AND status IN ('queued', 'sent')`, [rows.map((r) => r.id)]);
}

/** A reply. Only "Stop" (typed, or the template's quick-reply button) is acted on: promotions stop for that number. */
async function applyInbound(m: any) {
  const text: string =
    m?.type === 'text' ? m.text?.body ?? ''
      : m?.type === 'button' ? m.button?.text ?? m.button?.payload ?? ''
        : m?.type === 'interactive' ? m.interactive?.button_reply?.title ?? '' : '';
  if (!STOP.test(text)) return;
  const ten = String(m.from ?? '').replace(/\D/g, '').slice(-10);
  if (ten.length !== 10) return;
  const members = await query(
    `UPDATE members m SET marketing_opt_out = true FROM users u
      WHERE u.id = m.user_id AND right(regexp_replace(coalesce(u.phone, ''), '\\D', '', 'g'), 10) = $1 AND NOT m.marketing_opt_out
      RETURNING m.id, m.organization_id, m.branch_id`,
    [ten],
  );
  const leads = await query(
    `UPDATE leads SET marketing_opt_out = true
      WHERE right(regexp_replace(coalesce(phone, ''), '\\D', '', 'g'), 10) = $1 AND NOT marketing_opt_out
      RETURNING id, organization_id, branch_id`,
    [ten],
  );
  for (const r of members) {
    await logInbound(r.organization_id, r.branch_id, { memberId: r.id }, text);
    await systemAudit(pool, r.organization_id, { action: 'consent.updated', entityType: 'member', entityId: r.id, branchId: r.branch_id, summary: 'Opted out of promotional messages (replied "Stop" on WhatsApp)' });
  }
  for (const r of leads) {
    await logInbound(r.organization_id, r.branch_id, { leadId: r.id }, text);
    await systemAudit(pool, r.organization_id, { action: 'consent.updated', entityType: 'lead', entityId: r.id, branchId: r.branch_id, summary: 'Opted out of promotional messages (replied "Stop" on WhatsApp)' });
  }
}

async function logInbound(orgId: string, branchId: string, who: { memberId?: string; leadId?: string }, text: string) {
  await pool.query(
    `INSERT INTO communication_logs (organization_id, branch_id, member_id, lead_id, channel, direction, body, outcome, status, provider)
     VALUES ($1,$2,$3,$4,'whatsapp','inbound',$5,'Opted out of promotions','logged','WhatsApp Cloud API')`,
    [orgId, branchId, who.memberId ?? null, who.leadId ?? null, text.slice(0, 500)],
  );
}

/** The template a campaign picked, as synced (null if it's gone or not approved). */
export async function approvedTemplate(orgId: string, name: string, language: string) {
  const t = await one(`SELECT name, language, status, components FROM whatsapp_templates WHERE organization_id = $1 AND name = $2 AND language = $3`, [orgId, name, language]);
  return t && t.status === 'APPROVED' ? { ...t, shape: templateShape(t.components) } : null;
}
