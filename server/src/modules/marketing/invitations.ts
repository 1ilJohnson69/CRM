import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express, { Router } from 'express';
import type { PoolClient } from 'pg';
import { config } from '../../config.js';
import { one, pool, type Db } from '../../db/pool.js';
import { systemAudit } from '../../lib/audit.js';
import { addToDate, today } from '../../lib/http.js';
import { qrPng } from '../../lib/qr-png.js';
import { appBranch, passPayload, passSignature, sameText } from '../app/signin.js';
import { esc, invitationEmail } from './invitation-email.js';

/*
 * Invitations: a personal pass to LYFT for each person a campaign invites, the public pages its links open (the pass
 * with its QR code, and unsubscribe), and the designed email. The pass is a free day pass (day_passes, source
 * 'invitation'), so the front desk scans or types it exactly like one claimed in the app: LYFT|trial|I-12345|…|s=….
 */

export const fmtDay = (d: string) => new Date(`${d}T00:00:00Z`).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });

export interface InvitationPass { id: string; code: string; valid_until: string }

/** Previews and test sends show this pass: its page says it's a sample, and the desk can't accept it. */
export const SAMPLE_PASS_CODE = 'I-00000';

/** The pass's address: its code and signature, so nobody can guess another person's page. */
export const passToken = (p: { code: string; valid_until: string }) =>
  p.code === SAMPLE_PASS_CODE ? 'sample' : `${p.code}.${passSignature(`LYFT|trial|${p.code}|${p.valid_until}`)}`;
export const passUrl = (p: { code: string; valid_until: string }) => `${config.publicUrl}/i/${passToken(p)}`;
export const passQrUrl = (p: { code: string; valid_until: string }) => `${config.publicUrl}/i/${passToken(p)}/qr.png`;

/**
 * The pass a campaign gives one member: theirs if a campaign already invited them, a new one otherwise (valid
 * `days` days, at the app branch). Someone whose phone already had a free day pass from the app doesn't get a second.
 */
export async function issueInvitationPass(c: PoolClient, orgId: string, member: { id: string; phone: string | null }, campaignId: string, days: number):
  Promise<{ pass: InvitationPass } | { skip: string }> {
  const mine = await one(`SELECT id, code, valid_until, used_at, (valid_until < current_date) AS ran_out FROM day_passes WHERE member_id = $1 AND source = 'invitation'`, [member.id], c);
  if (mine) return { skip: mine.used_at ? 'Already used an invitation pass' : 'Already invited' };
  const ten = member.phone?.replace(/\D/g, '').slice(-10) ?? '';
  const phone = ten.length === 10 ? `+91${ten}` : null;
  if (phone && (await one(`SELECT 1 FROM day_passes WHERE organization_id = $1 AND phone = $2`, [orgId, phone], c))) return { skip: 'Already had a free day pass' };
  const branch = await appBranch(orgId, c);
  if (!branch) return { skip: 'No app branch to invite them to' };
  // someone who already trains at LYFT (this record, or another record of theirs with the same phone) needs no pass
  const lyft = await one(
    `SELECT 1 FROM members m JOIN users u ON u.id = m.user_id JOIN member_current_membership cm ON cm.member_id = m.id
      WHERE m.branch_id = $1 AND cm.status IN ('active', 'expiring_soon', 'frozen')
        AND (m.id = $2 OR ($3::text IS NOT NULL AND right(regexp_replace(coalesce(u.phone, ''), '\\D', '', 'g'), 10) = $3))`,
    [branch.id, member.id, ten.length === 10 ? ten : null], c);
  if (lyft) return { skip: 'Already a LYFT member' };
  const from = today();
  const until = addToDate(from, 'day', days - 1);
  for (let i = 0; i < 30; i++) {
    const code = `I-${crypto.randomInt(10000, 100000)}`;
    const pass = await one<InvitationPass>(
      `INSERT INTO day_passes (organization_id, branch_id, code, phone, member_id, campaign_id, source, claimed_on, valid_until)
       VALUES ($1,$2,$3,$4,$5,$6,'invitation',$7,$8) ON CONFLICT (organization_id, code) DO NOTHING RETURNING id, code, valid_until`,
      [orgId, branch.id, code, phone, member.id, campaignId, from, until],
      c,
    );
    if (pass) return { pass };
  }
  return { skip: 'Couldn’t make a pass code' };
}

// ---------------------------------------------------------------- unsubscribe --

const unsubKey = () => crypto.createHmac('sha256', config.jwtSecret).update('lyft-go/unsubscribe').digest();
const unsubSig = (who: string) => crypto.createHmac('sha256', unsubKey()).update(who).digest('hex').slice(0, 20);
/** `m<member id>` or `l<lead id>`, signed: the unsubscribe link and List-Unsubscribe header carry it. */
export function unsubscribeUrl(who: { memberId?: string | null; leadId?: string | null }) {
  const id = who.memberId ? `m${who.memberId}` : `l${who.leadId}`;
  return `${config.publicUrl}/u/${id}.${unsubSig(id)}`;
}
function readUnsubscribe(token: string) {
  const [id, sig] = token.split('.');
  if (!id || !sig || !/^[ml][0-9a-f-]{36}$/.test(id) || !sameText(sig, unsubSig(id))) return null;
  return { table: id[0] === 'm' ? ('members' as const) : ('leads' as const), id: id.slice(1) };
}

// ------------------------------------------------------------ the designed email --

export interface InviteDetails { headline?: string | null; imageUrl?: string | null; address?: string | null; hours?: string | null; mapUrl?: string | null }

/** The invitation email for one person, from the campaign's text and details (the app branch fills any gaps). */
export async function invitationEmailFor(db: Db, o: {
  orgId: string; subject: string | null; body: string; invite: InviteDetails | null; vars: Record<string, string>;
  offerCode?: string | null; offerValidUntil?: string | null; pass?: InvitationPass | null; who: { memberId?: string | null; leadId?: string | null };
}) {
  const branch = await one(`SELECT name, address, phone FROM branches WHERE organization_id = $1 AND app_enabled ORDER BY created_at LIMIT 1`, [o.orgId], db);
  const inv = o.invite ?? {};
  return invitationEmail({
    preheader: o.pass ? `Your pass to ${branch?.name ?? 'LYFT'} is inside.` : o.subject ?? '',
    eyebrow: 'You’re invited',
    headline: inv.headline || o.subject || `You’re invited to ${branch?.name ?? 'LYFT'}`,
    firstName: o.vars.first_name || 'there',
    body: o.body,
    offer: o.offerCode ? { code: o.offerCode, validUntil: o.offerValidUntil ? fmtDay(o.offerValidUntil) : '' } : null,
    pass: o.pass ? { code: o.pass.code, validUntil: fmtDay(o.pass.valid_until), qrUrl: passQrUrl(o.pass), pageUrl: passUrl(o.pass) } : null,
    details: { address: inv.address || branch?.address || null, hours: inv.hours || null, mapUrl: inv.mapUrl || null, phone: branch?.phone ?? null },
    imageUrl: inv.imageUrl || `${config.publicUrl}/brand/lyft-building.jpg`,
    logoUrl: `${config.publicUrl}/brand/lyft-logo.jpg`,
    unsubscribeUrl: unsubscribeUrl(o.who),
    reason: o.vars.branch ? `You’re getting this because you’ve been a member of LYFT ${o.vars.branch}.` : 'You’re getting this because you’ve been in touch with LYFT.',
    gym: branch?.name ?? 'LYFT',
  });
}

// ------------------------------------------------------------------ public pages --

export const invitationsPublicRouter = Router();

// The pictures invitations show (logo, building), served by the API itself so links work wherever it runs.
const brandDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../web/public/brand');
// Mail apps and Meta load them from elsewhere, so they're the one thing allowed cross-origin (helmet's default is
// same-origin, which blocked every picture in the emails).
invitationsPublicRouter.use('/brand', express.static(brandDir, { maxAge: '7d', fallthrough: false, setHeaders: (res) => res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin') }));

const page = (title: string, inner: string) => `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex">
<title>${esc(title)}</title>
<style>
  body{margin:0;background:#1B1714;color:#F5EDE1;font:16px/1.55 -apple-system,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;}
  main{max-width:420px;margin:0 auto;padding:28px 20px 40px;text-align:center;}
  .logo{width:84px;height:auto;margin:4px auto 18px;display:block;}
  .eyebrow{font-weight:700;font-size:12px;letter-spacing:3px;text-transform:uppercase;color:#E2AE65;}
  h1{font:400 30px/1.15 Georgia,'Times New Roman',serif;margin:10px 0 6px;}
  .card{background:#fff;color:#0E2030;border-radius:18px;padding:22px 18px 20px;margin:20px 0;}
  .card img{width:220px;height:220px;display:block;margin:4px auto 10px;image-rendering:pixelated;}
  .code{font-weight:700;font-size:24px;letter-spacing:2px;}
  .muted{color:#B9AD9E;font-size:14px;}
  .card .muted{color:#5B6670;}
  .state{display:inline-block;margin-top:10px;padding:6px 12px;border-radius:999px;font-size:13px;font-weight:600;}
  .bad{background:#F6E3DF;color:#8A2D1E;}
  dl{text-align:left;margin:18px 0 0;border-top:1px solid #3A322B;}
  dt{font-weight:700;font-size:11px;letter-spacing:2px;text-transform:uppercase;color:#8A7F72;margin-top:12px;}
  dd{margin:4px 0 12px;}
  a{color:#F0C787;}
  button{background:#E2AE65;color:#0E2030;border:0;border-radius:999px;padding:14px 26px;font:600 15px/1 inherit;cursor:pointer;}
</style></head>
<body><main><img class="logo" src="/brand/lyft-logo.jpg" alt="LYFT">${inner}</main></body></html>`;

async function passByToken(token: string) {
  if (token === 'sample') {
    const b = await one(`SELECT name, address, phone FROM branches WHERE app_enabled ORDER BY created_at LIMIT 1`);
    return { id: null, code: SAMPLE_PASS_CODE, valid_until: addToDate(today(), 'day', 29), used_at: null, used_on: null, ran_out: false,
      first_name: 'Priya', gym: b?.name ?? 'LYFT', address: b?.address ?? null, phone: b?.phone ?? null, invite: null, sample: true };
  }
  const [code, sig] = token.split('.');
  if (!code || !sig || !/^I-\d{5}$/.test(code)) return null;
  const p = await one(
    `SELECT dp.id, dp.code, dp.valid_until, dp.used_at, dp.used_at::date AS used_on, (dp.valid_until < current_date) AS ran_out,
            split_part(COALESCE(u.full_name, ''), ' ', 1) AS first_name, b.name AS gym, b.address, b.phone, cp.invite
       FROM day_passes dp JOIN branches b ON b.id = dp.branch_id
       LEFT JOIN members m ON m.id = dp.member_id LEFT JOIN users u ON u.id = m.user_id LEFT JOIN campaigns cp ON cp.id = dp.campaign_id
      WHERE dp.code = $1 AND dp.source = 'invitation'`,
    [code],
  );
  if (!p || !sameText(sig, passSignature(`LYFT|trial|${p.code}|${p.valid_until}`))) return null;
  return p;
}

invitationsPublicRouter.get('/i/:token/qr.png', async (req, res) => {
  const p = await passByToken(req.params.token);
  if (!p) return res.status(404).end();
  // a sample pass's code is unsigned, so the front desk turns it away
  res.type('png').set('Cache-Control', 'private, max-age=86400').set('Cross-Origin-Resource-Policy', 'cross-origin').send(qrPng((p as any).sample ? `LYFT|trial|${p.code}|sample` : passPayload(p), 8));
});

invitationsPublicRouter.get('/i/:token', async (req, res) => {
  const p = await passByToken(req.params.token);
  if (!p) return res.status(404).type('html').send(page('Pass not found', `<h1>That pass wasn’t found</h1><p class="muted">Check the link in your invitation, or ask at the front desk.</p>`));
  // opening the pass counts as the invitation's link being clicked
  if (p.id) await pool.query(
    `UPDATE communication_logs SET clicked_at = COALESCE(clicked_at, now())
      WHERE id IN (SELECT communication_log_id FROM campaign_recipients WHERE pass_id = $1 AND communication_log_id IS NOT NULL)`, [p.id]);
  const inv = p.invite ?? {};
  const state = p.used_at ? `<div class="state bad">Used on ${esc(fmtDay(p.used_on))}</div>` : p.ran_out ? `<div class="state bad">Ran out on ${esc(fmtDay(p.valid_until))}</div>` : '';
  const address = inv.address || p.address;
  res.type('html').set('Cache-Control', 'no-store').send(page(`Your pass to ${p.gym}`, `
    <div class="eyebrow">Your invitation</div>
    <h1>${p.first_name ? `${esc(p.first_name)}, you’re in.` : 'You’re in.'}</h1>
    <p class="muted">Show this at the ${esc(p.gym)} front desk.</p>
    <div class="card">
      <img src="/i/${esc(req.params.token)}/qr.png" alt="Pass ${esc(p.code)}">
      <div class="code">${esc(p.code)}</div>
      <div class="muted">One visit · valid until ${esc(fmtDay(p.valid_until))}</div>
      ${state}${(p as any).sample ? `<div class="state bad">Sample: the desk won’t accept it</div>` : ''}
    </div>
    <dl>
      ${address ? `<dt>Where</dt><dd>${esc(address)}${inv.mapUrl ? `<br><a href="${esc(inv.mapUrl)}">Get directions →</a>` : ''}</dd>` : ''}
      ${inv.hours ? `<dt>Open</dt><dd>${esc(inv.hours)}</dd>` : ''}
      ${p.phone ? `<dt>Call</dt><dd><a href="tel:${esc(String(p.phone).replace(/[^\d+]/g, ''))}">${esc(p.phone)}</a></dd>` : ''}
    </dl>`));
});

// Unsubscribe: the link shows a button (so a mail scanner opening the link doesn't unsubscribe anyone); the
// button, and mail apps' one-click unsubscribe (List-Unsubscribe-Post), POST here.
invitationsPublicRouter.get('/u/:token', async (req, res) => {
  const who = readUnsubscribe(req.params.token);
  if (!who) return res.status(404).type('html').send(page('Link not found', `<h1>That link wasn’t found</h1>`));
  res.type('html').send(page('Unsubscribe', `
    <div class="eyebrow">Offers and invitations</div>
    <h1>Unsubscribe?</h1>
    <p class="muted">You won’t get offers or invitations from LYFT any more. Messages about your own membership still come.</p>
    <form method="post"><button type="submit">Unsubscribe</button></form>`));
});

invitationsPublicRouter.post('/u/:token', async (req, res) => {
  const who = readUnsubscribe(req.params.token);
  if (!who) return res.status(404).type('html').send(page('Link not found', `<h1>That link wasn’t found</h1>`));
  const row = await one(`UPDATE ${who.table} SET marketing_opt_out = true WHERE id = $1 RETURNING organization_id, branch_id`, [who.id]);
  if (row) {
    await systemAudit(pool, row.organization_id, {
      action: 'consent.updated', entityType: who.table === 'members' ? 'member' : 'lead', entityId: who.id, branchId: row.branch_id,
      summary: 'Opted out of promotional messages (unsubscribe link)',
    });
  }
  res.type('html').send(page('Unsubscribed', `
    <div class="eyebrow">Done</div>
    <h1>You’re unsubscribed</h1>
    <p class="muted">No more offers or invitations from LYFT. Changed your mind? Tell us at the front desk.</p>`));
});
