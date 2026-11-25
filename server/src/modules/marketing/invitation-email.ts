/*
 * The invitation email: LYFT's look (the logo's warm black, gold, cream) built the way mail apps render reliably:
 * one 600px table, inline styles, web-safe fonts (Georgia stands in for the serif), images by absolute URL. Every
 * value that came from a person or a campaign is escaped. A plain-text twin goes with it.
 */

export interface InvitationContent {
  preheader: string;
  eyebrow: string;
  headline: string;
  firstName: string;
  /** the campaign's text, rendered for this person; blank lines separate paragraphs */
  body: string;
  offer?: { code: string; validUntil: string } | null;
  pass?: { code: string; validUntil: string; qrUrl: string; pageUrl: string } | null;
  details: { address?: string | null; hours?: string | null; mapUrl?: string | null; phone?: string | null };
  imageUrl: string;
  logoUrl: string;
  unsubscribeUrl: string;
  /** why they're getting it: "You're getting this because you've been a member of LYFT Marripalem." */
  reason: string;
  gym: string;
}

const C = { page: '#1B1714', card: '#231E1A', gold: '#E2AE65', goldLight: '#F0C787', cream: '#F5EDE1', muted: '#B9AD9E', faint: '#8A7F72', line: '#3A322B', navy: '#0E2030' };
const SANS = "-apple-system, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif";
const SERIF = "Georgia, 'Times New Roman', serif";

export const esc = (s: string) => s.replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]!);
const paragraphs = (text: string) => text.split(/\n\s*\n/).map((p) => p.trim()).filter(Boolean);
/** The campaign's text already opens with a greeting: don't add a second. */
const greets = (text: string) => /^\s*(hi|hello|hey|dear|namaste)\b/i.test(text);

export function invitationEmail(o: InvitationContent) {
  const para = (p: string) => `<p style="margin:0 0 16px;font:16px/1.6 ${SANS};color:${C.cream};">${esc(p).replace(/\n/g, '<br>')}</p>`;
  const offer = o.offer
    ? `<tr><td style="padding:8px 40px 8px;">
        <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border:1px solid ${C.gold};border-radius:12px;">
          <tr><td style="padding:18px 20px;">
            <div style="font:700 11px/1 ${SANS};letter-spacing:2.5px;color:${C.gold};text-transform:uppercase;">Your offer</div>
            <div style="font:400 26px/1.25 ${SERIF};color:${C.goldLight};margin-top:10px;">${esc(o.offer.code)}</div>
            ${o.offer.validUntil ? `<div style="font:14px/1.5 ${SANS};color:${C.muted};margin-top:6px;">Valid until ${esc(o.offer.validUntil)}. Mention it at the front desk.</div>` : ''}
          </td></tr>
        </table>
      </td></tr>`
    : '';
  const pass = o.pass
    ? `<tr><td style="padding:16px 40px 8px;">
        <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#FFFFFF;border-radius:14px;">
          <tr><td align="center" style="padding:24px 20px 8px;">
            <div style="font:700 11px/1 ${SANS};letter-spacing:2.5px;color:#8C6A33;text-transform:uppercase;">Your pass to ${esc(o.gym)}</div>
            <img src="${esc(o.pass.qrUrl)}" width="180" height="180" alt="Your pass code ${esc(o.pass.code)}" style="display:block;margin:16px auto 8px;width:180px;height:180px;border:0;">
            <div style="font:700 22px/1.2 ${SANS};letter-spacing:2px;color:${C.navy};">${esc(o.pass.code)}</div>
            <div style="font:14px/1.5 ${SANS};color:#5B6670;margin:8px 0 4px;">Show this at the front desk. Valid until ${esc(o.pass.validUntil)}.</div>
          </td></tr>
          <tr><td align="center" style="padding:12px 20px 24px;">
            <a href="${esc(o.pass.pageUrl)}" style="display:inline-block;background:${C.navy};color:#FFFFFF;font:600 15px/1 ${SANS};text-decoration:none;padding:14px 26px;border-radius:999px;">Open my pass</a>
          </td></tr>
        </table>
      </td></tr>`
    : '';
  const row = (label: string, value: string) =>
    `<tr><td style="padding:10px 0;border-top:1px solid ${C.line};font:700 11px/1.4 ${SANS};letter-spacing:2px;color:${C.faint};text-transform:uppercase;width:90px;vertical-align:top;">${label}</td>
         <td style="padding:10px 0;border-top:1px solid ${C.line};font:15px/1.5 ${SANS};color:${C.cream};">${value}</td></tr>`;
  const d = o.details;
  const details = [
    d.address ? row('Where', esc(d.address).replace(/\n/g, '<br>') + (d.mapUrl ? `<br><a href="${esc(d.mapUrl)}" style="color:${C.goldLight};text-decoration:none;">Get directions →</a>` : '')) : '',
    d.hours ? row('Open', esc(d.hours)) : '',
    d.phone ? row('Call', `<a href="tel:${esc(d.phone.replace(/[^\d+]/g, ''))}" style="color:${C.cream};text-decoration:none;">${esc(d.phone)}</a>`) : '',
  ].join('');

  const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="dark light"><meta name="supported-color-schemes" content="dark light"><title>${esc(o.headline)}</title></head>
<body style="margin:0;padding:0;background:${C.page};">
<div style="display:none;max-height:0;overflow:hidden;opacity:0;color:${C.page};">${esc(o.preheader)}</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:${C.page};">
  <tr><td align="center" style="padding:24px 12px;">
    <table role="presentation" width="600" cellpadding="0" cellspacing="0" style="width:100%;max-width:600px;background:${C.page};">
      <tr><td align="center" style="padding:8px 0 20px;"><img src="${esc(o.logoUrl)}" width="96" alt="${esc(o.gym)}" style="display:block;width:96px;height:auto;border:0;"></td></tr>
      <tr><td style="padding:0 12px;"><img src="${esc(o.imageUrl)}" width="576" alt="The new ${esc(o.gym)} building" style="display:block;width:100%;max-width:576px;height:auto;border:0;border-radius:16px;"></td></tr>
      <tr><td style="padding:32px 40px 8px;">
        <div style="font:700 12px/1 ${SANS};letter-spacing:3px;color:${C.gold};text-transform:uppercase;">${esc(o.eyebrow)}</div>
        <h1 style="margin:14px 0 20px;font:400 34px/1.15 ${SERIF};color:${C.cream};">${esc(o.headline)}</h1>
        ${greets(o.body) ? '' : para(`Hi ${o.firstName},`)}
        ${paragraphs(o.body).map(para).join('')}
      </td></tr>
      ${offer}
      ${pass}
      ${details ? `<tr><td style="padding:24px 40px 8px;"><table role="presentation" width="100%" cellpadding="0" cellspacing="0">${details}</table></td></tr>` : ''}
      <tr><td style="padding:28px 40px 8px;font:13px/1.6 ${SANS};color:${C.faint};">
        ${esc(o.reason)} <a href="${esc(o.unsubscribeUrl)}" style="color:${C.muted};">Unsubscribe</a> from offers and invitations.
      </td></tr>
      <tr><td style="padding:4px 40px 24px;font:13px/1.6 ${SANS};color:${C.faint};">${esc(o.gym)} · Visakhapatnam</td></tr>
    </table>
  </td></tr>
</table>
</body></html>`;

  const text = [
    o.headline,
    '',
    ...(greets(o.body) ? [] : [`Hi ${o.firstName},`, '']),
    ...paragraphs(o.body).flatMap((p) => [p, '']),
    ...(o.offer ? [`Your offer: ${o.offer.code}${o.offer.validUntil ? ` (valid until ${o.offer.validUntil})` : ''}`, ''] : []),
    ...(o.pass ? [`Your pass to ${o.gym}: ${o.pass.code}, valid until ${o.pass.validUntil}. Show it at the front desk:`, o.pass.pageUrl, ''] : []),
    ...(d.address ? [`Where: ${d.address}${d.mapUrl ? ` (${d.mapUrl})` : ''}`] : []),
    ...(d.hours ? [`Open: ${d.hours}`] : []),
    ...(d.phone ? [`Call: ${d.phone}`] : []),
    '',
    `${o.reason} Unsubscribe: ${o.unsubscribeUrl}`,
  ].join('\n');

  return { html, text };
}
