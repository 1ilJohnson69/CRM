import { Router, type Request } from 'express';
import { z } from 'zod';
import { one, pool, query, tx } from '../../db/pool.js';
import { auth, branchScope, can } from '../../lib/auth.js';
import { audit } from '../../lib/audit.js';
import { badRequest, conflict, notFound } from '../../lib/errors.js';
import { isoDate, paginationSchema, paged, uuid } from '../../lib/http.js';
import { config } from '../../config.js';
import { addToDate, today } from '../../lib/http.js';
import { compileRules, SEGMENT_FROM, segmentRules, type SegmentRules } from '../crm/segments.js';
import { sendEmail, sesConnected } from '../messaging/email.js';
import { channelStatus, enqueueMessage, PLACEHOLDERS, render, type MessagePayload } from '../messaging/service.js';
import { approvedTemplate, sendTemplate, whatsappCloud, type TemplatePayload } from '../messaging/whatsapp.js';
import { fmtDay, invitationEmailFor, issueInvitationPass, passToken, passUrl, SAMPLE_PASS_CODE, unsubscribeUrl, type InvitationPass } from './invitations.js';

export const CAMPAIGN_TYPES = ['membership_promotion', 'renewal', 'referral', 'festival_offer', 'birthday', 'reactivation', 'lead', 'invitation'] as const;
const LEAD_STAGES = ['new', 'contacted', 'interested', 'trial_booked', 'trial_completed', 'negotiation', 'lost'] as const;

/** Ready-made audiences from the spec, expressed in the same rule vocabulary as saved segments. */
export const PRESETS: Record<string, { label: string; rules: SegmentRules }> = {
  active: { label: 'All active members', rules: { statuses: ['active', 'expiring_soon'] } },
  expiring: { label: 'Expiring in 14 days', rules: { expiresWithinDays: 14 } },
  expired: { label: 'Expired in the last 90 days', rules: { expiredWithinDays: 90 } },
  inactive: { label: 'Active but no visit in 14 days', rules: { statuses: ['active', 'expiring_soon'], inactiveDays: 14 } },
  high_value: { label: 'High value · ₹50K+ lifetime', rules: { lifetimeValueMin: 50000 } },
  new: { label: 'Joined in the last 30 days', rules: { joinedWithinDays: 30 } },
  pt: { label: 'Personal training members', rules: { hasPersonalTraining: true } },
  class: { label: 'Class members', rules: { hasClassAccess: true } },
  birthday_month: { label: 'Birthdays this month', rules: { birthdayThisMonth: true } },
  referrers: { label: 'Members who referred someone', rules: { referredSomeone: true } },
  // a win-back invitation goes out in waves, most recent first
  ended_1y: { label: 'Membership ended in the last year', rules: { statuses: ['expired'], expiredWithinDays: 365 } },
  ended_1to2y: { label: 'Membership ended 1–2 years ago', rules: { statuses: ['expired'], expiredWithinDays: 730, endedMoreThanDays: 365 } },
  ended_earlier: { label: 'Ended over 2 years ago, or never had a plan', rules: { endedMoreThanDays: 730 } },
};

const audienceSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('preset'), key: z.enum(Object.keys(PRESETS) as [string, ...string[]]) }),
  z.object({ kind: z.literal('segment'), segmentId: uuid }),
  z.object({ kind: z.literal('leads'), stages: z.array(z.enum(LEAD_STAGES)).min(1), createdWithinDays: z.coerce.number().int().min(1).max(730).optional() }),
]);
type Audience = z.infer<typeof audienceSchema>;

const campaignSchema = z.object({
  name: z.string().trim().min(3).max(100),
  type: z.enum(CAMPAIGN_TYPES),
  audience: audienceSchema,
  branchIds: z.array(uuid).optional(),
  channels: z.array(z.enum(['whatsapp', 'sms', 'email', 'push'])).min(1),
  subject: z.string().trim().max(150).optional().nullable(),
  body: z.string().trim().min(5).max(1500),
  offerCode: z.string().trim().max(30).optional().nullable(),
  offerValidUntil: isoDate.optional().nullable(),
  attributionDays: z.coerce.number().int().min(1).max(90).default(14),
  // WhatsApp through Meta: an approved template, each {{n}} filled from a placeholder
  whatsappTemplate: z.object({
    name: z.string().trim().min(1).max(512),
    language: z.string().trim().min(2).max(15),
    body: z.array(z.enum(PLACEHOLDERS)).max(20),
    headerImage: z.string().url().max(500).optional().nullable(),
  }).optional().nullable(),
  emailLayout: z.enum(['plain', 'invitation']).default('plain'),
  invite: z.object({
    headline: z.string().trim().max(120).optional().nullable(),
    imageUrl: z.string().url().max(500).optional().nullable(),
    address: z.string().trim().max(300).optional().nullable(),
    hours: z.string().trim().max(120).optional().nullable(),
    mapUrl: z.string().url().max(500).optional().nullable(),
  }).optional().nullable(),
  issuePasses: z.boolean().default(false),
  passValidDays: z.coerce.number().int().min(1).max(90).default(30),
});
type CampaignInput = z.infer<typeof campaignSchema>;

/** A WhatsApp template must be approved and synced, with one placeholder per {{n}}; a pass link needs passes on. */
async function checkTemplate(orgId: string, b: CampaignInput) {
  if (!b.whatsappTemplate || !b.channels.includes('whatsapp')) return null;
  const t = await approvedTemplate(orgId, b.whatsappTemplate.name, b.whatsappTemplate.language);
  if (!t) throw badRequest('Pick an approved WhatsApp template (sync them under Communication › Channels)');
  if (b.whatsappTemplate.body.length !== t.shape.vars) throw badRequest(`This template has ${t.shape.vars} blanks to fill: choose a value for each`);
  if (t.shape.linkButton !== null && !b.issuePasses) throw badRequest('This template’s button opens each person’s pass: turn on passes');
  return { ...b.whatsappTemplate, headerImage: t.shape.header === 'IMAGE' ? b.whatsappTemplate.headerImage || `${config.publicUrl}/brand/lyft-building.jpg` : null };
}

/** Members or leads in the audience, within the campaign's branches. */
export async function resolveAudience(orgId: string, audience: Audience, branchIds: string[]) {
  if (audience.kind === 'leads') {
    const params: unknown[] = [orgId, branchIds, audience.stages];
    let extra = '';
    if (audience.createdWithinDays) { params.push(audience.createdWithinDays); extra = `AND l.created_at >= now() - make_interval(days => $4::int)`; }
    return query<{ member_id: null; lead_id: string; phone: string | null; email: string | null; opt_out: boolean }>(
      `SELECT NULL AS member_id, l.id AS lead_id, l.phone, l.email, l.marketing_opt_out AS opt_out FROM leads l
        WHERE l.organization_id = $1 AND l.branch_id = ANY($2) AND l.stage = ANY($3) ${extra}`, params);
  }
  let rules: SegmentRules;
  if (audience.kind === 'preset') rules = PRESETS[audience.key].rules;
  else {
    const seg = await one(`SELECT rules FROM segments WHERE id = $1 AND organization_id = $2`, [audience.segmentId, orgId]);
    if (!seg) throw badRequest('That segment no longer exists');
    rules = segmentRules.parse(seg.rules);
  }
  const params: unknown[] = [orgId, branchIds];
  const where = [`m.organization_id = $1`, `m.branch_id = ANY($2)`, ...compileRules(rules, params)];
  return query<{ member_id: string; lead_id: null; phone: string | null; email: string | null; opt_out: boolean }>(
    `SELECT m.id AS member_id, NULL AS lead_id, u.phone, u.email, m.marketing_opt_out AS opt_out ${SEGMENT_FROM} WHERE ${where.join(' AND ')}`, params);
}

/** How many would actually receive it on each channel, and why the rest won't. */
function reach(rows: { member_id: string | null; phone: string | null; email: string | null; opt_out: boolean }[], channels: string[]) {
  const optedOut = rows.filter((r) => r.opt_out).length;
  const eligible = rows.filter((r) => !r.opt_out);
  return {
    audience: rows.length,
    optedOut,
    byChannel: channels.map((ch) => ({
      ...channelStatus(ch as any),
      reachable: eligible.filter((r) => (ch === 'email' ? r.email : ch === 'push' ? r.member_id : r.phone)).length,
    })),
  };
}

function scopeBranches(req: Request, requested?: string[]) {
  const scope = branchScope(req);
  const ids = requested?.length ? requested.filter((b) => scope.includes(b)) : scope;
  if (!ids.length) throw badRequest('Pick at least one of your branches');
  return ids;
}

export const campaignsRouter = Router();

campaignsRouter.get('/meta', can('marketing.read'), async (req, res) => {
  const segments = await query(`SELECT id, name, description FROM segments WHERE organization_id = $1 ORDER BY is_system DESC, name`, [auth(req).orgId]);
  res.json({ presets: Object.entries(PRESETS).map(([key, p]) => ({ key, label: p.label })), segments, stages: LEAD_STAGES });
});

/** Stand-in values for previews and test sends: what one member would see. */
const sampleVars = (o: { offerCode?: string | null; offerValidUntil?: string | null; passValidDays?: number }) => ({
  first_name: 'Priya', full_name: 'Priya Sharma', member_code: 'LG-0388', plan: 'Quarterly', expiry_date: '12 Oct 2025', days_left: '', amount_due: '',
  gym: 'LYFT', branch: 'Marripalem', branch_phone: '', referral_code: '', points: '',
  offer_code: o.offerCode ?? '', offer_valid_until: o.offerValidUntil ? fmtDay(o.offerValidUntil) : '',
  pass_code: SAMPLE_PASS_CODE, pass_valid_until: fmtDay(addToDate(today(), 'day', (o.passValidDays ?? 30) - 1)), pass_link: `${config.publicUrl}/i/sample`,
} as Record<string, string>);
const samplePass = (days = 30): InvitationPass => ({ id: 'sample', code: SAMPLE_PASS_CODE, valid_until: addToDate(today(), 'day', days - 1) });
const NOBODY = '00000000-0000-0000-0000-000000000000';

/** The designed invitation email as one member would get it (a sample pass, sample name). */
campaignsRouter.post('/preview-email', can('marketing.read'), async (req, res) => {
  const b = campaignSchema.pick({ subject: true, body: true, offerCode: true, offerValidUntil: true, invite: true, issuePasses: true, passValidDays: true }).parse(req.body);
  const vars = sampleVars(b);
  const e = await invitationEmailFor(pool, {
    orgId: auth(req).orgId, subject: b.subject ? render(b.subject, vars) : null, body: render(b.body, vars), invite: b.invite ?? null, vars,
    offerCode: b.offerCode, offerValidUntil: b.offerValidUntil, pass: b.issuePasses ? samplePass(b.passValidDays) : null, who: { memberId: NOBODY },
  });
  res.json({ html: e.html });
});

campaignsRouter.post('/preview', can('marketing.read'), async (req, res) => {
  const b = z.object({ audience: audienceSchema, channels: z.array(z.enum(['whatsapp', 'sms', 'email', 'push'])).min(1), branchIds: z.array(uuid).optional() }).parse(req.body);
  const rows = await resolveAudience(auth(req).orgId, b.audience, scopeBranches(req, b.branchIds));
  res.json(reach(rows, b.channels));
});

// Results are measured, not claimed: a member "converts" if they pay within
// the attribution window after the send; a lead if they become a member.
const STATS = `
  (SELECT count(DISTINCT COALESCE(cr.member_id, cr.lead_id)) FROM campaign_recipients cr WHERE cr.campaign_id = c.id AND cr.status <> 'skipped')::int AS reached,
  (SELECT count(*) FROM campaign_recipients cr WHERE cr.campaign_id = c.id AND cr.status IN ('sent','delivered'))::int AS sent,
  (SELECT count(*) FROM campaign_recipients cr WHERE cr.campaign_id = c.id AND cr.status = 'queued')::int AS queued,
  (SELECT count(*) FROM campaign_recipients cr WHERE cr.campaign_id = c.id AND cr.status = 'failed')::int AS failed,
  (SELECT count(*) FROM campaign_recipients cr WHERE cr.campaign_id = c.id AND cr.status = 'skipped')::int AS skipped,
  (SELECT count(DISTINCT x.id) FROM (
     SELECT cr.member_id AS id FROM campaign_recipients cr JOIN payments p ON p.member_id = cr.member_id AND p.status = 'recorded'
      WHERE cr.campaign_id = c.id AND cr.status <> 'skipped' AND p.paid_at >= c.sent_at AND p.paid_at < c.sent_at + make_interval(days => c.attribution_days)
     UNION
     SELECT cr.lead_id FROM campaign_recipients cr JOIN leads l ON l.id = cr.lead_id
      WHERE cr.campaign_id = c.id AND cr.status <> 'skipped' AND l.converted_at >= c.sent_at AND l.converted_at < c.sent_at + make_interval(days => c.attribution_days)) x)::int AS conversions,
  (SELECT COALESCE(sum(p.amount), 0) FROM payments p WHERE p.status = 'recorded' AND p.paid_at >= c.sent_at AND p.paid_at < c.sent_at + make_interval(days => c.attribution_days)
      AND p.member_id IN (SELECT cr.member_id FROM campaign_recipients cr WHERE cr.campaign_id = c.id AND cr.status <> 'skipped')) AS revenue`;

campaignsRouter.get('/', can('marketing.read'), async (req, res) => {
  const q = paginationSchema.extend({ status: z.enum(['draft', 'scheduled', 'sending', 'sent', 'cancelled']).optional() }).parse(req.query);
  const params: unknown[] = [auth(req).orgId, branchScope(req)];
  let extra = '';
  if (q.status) { params.push(q.status); extra = `AND c.status = $${params.length}`; }
  params.push(q.pageSize, (q.page - 1) * q.pageSize);
  const rows = await query(
    `SELECT c.*, u.full_name AS created_by_name, ${STATS}, count(*) OVER() AS total_count
       FROM campaigns c LEFT JOIN users u ON u.id = c.created_by
      WHERE c.organization_id = $1 AND c.branch_ids && $2 ${extra}
      ORDER BY COALESCE(c.sent_at, c.scheduled_at, c.created_at) DESC
      LIMIT $${params.length - 1} OFFSET $${params.length}`,
    params,
  );
  res.json(paged(rows, q.page, q.pageSize));
});

campaignsRouter.get('/summary', can('marketing.read'), async (req, res) => {
  const row = await one(
    `SELECT count(*) FILTER (WHERE c.status = 'sent' AND c.sent_at >= now() - interval '90 days')::int AS sent_90d,
            count(*) FILTER (WHERE c.status = 'scheduled')::int AS scheduled, count(*) FILTER (WHERE c.status = 'draft')::int AS drafts,
            COALESCE(sum(s.conversions), 0)::int AS conversions, COALESCE(sum(s.reached), 0)::int AS reached, COALESCE(sum(s.revenue), 0) AS revenue
       FROM campaigns c LEFT JOIN LATERAL (SELECT ${STATS}) s ON c.status = 'sent' AND c.sent_at >= now() - interval '90 days'
      WHERE c.organization_id = $1 AND c.branch_ids && $2`,
    [auth(req).orgId, branchScope(req)],
  );
  res.json(row);
});

async function loadCampaign(req: Request, id: string) {
  const c = await one(`SELECT c.*, ${STATS} FROM campaigns c WHERE c.id = $1 AND c.organization_id = $2 AND c.branch_ids && $3`, [id, auth(req).orgId, branchScope(req)]);
  if (!c) throw notFound('Campaign');
  return c;
}

campaignsRouter.get('/:id', can('marketing.read'), async (req, res) => {
  const c = await loadCampaign(req, uuid.parse(req.params.id));
  const q = paginationSchema.extend({ filter: z.enum(['all', 'converted', 'skipped', 'failed']).default('all') }).parse(req.query);
  const [byChannel, recipients, daily] = await Promise.all([
    query(`SELECT channel, status, count(*)::int AS n FROM campaign_recipients WHERE campaign_id = $1 GROUP BY channel, status`, [c.id]),
    query(
      `WITH r AS (
         SELECT cr.*, COALESCE(mu.full_name, l.full_name) AS name, m.member_code, l.stage AS lead_stage,
                (SELECT sum(p.amount) FROM payments p WHERE p.member_id = cr.member_id AND p.status = 'recorded' AND p.paid_at >= $2 AND p.paid_at < $2::timestamptz + make_interval(days => $3)) AS paid,
                (l.converted_at >= $2 AND l.converted_at < $2::timestamptz + make_interval(days => $3)) AS lead_converted
           FROM campaign_recipients cr LEFT JOIN members m ON m.id = cr.member_id LEFT JOIN users mu ON mu.id = m.user_id LEFT JOIN leads l ON l.id = cr.lead_id
          WHERE cr.campaign_id = $1)
       SELECT r.*, count(*) OVER() AS total_count FROM r
        WHERE ($4 = 'all' OR ($4 = 'converted' AND (r.paid > 0 OR r.lead_converted)) OR ($4 = 'skipped' AND r.status = 'skipped') OR ($4 = 'failed' AND r.status = 'failed'))
        ORDER BY r.paid DESC NULLS LAST, r.name LIMIT $5 OFFSET $6`,
      [c.id, c.sent_at ?? new Date(), c.attribution_days, q.filter, q.pageSize, (q.page - 1) * q.pageSize],
    ),
    c.sent_at
      ? query(
        `SELECT d::date AS date, COALESCE((SELECT sum(p.amount) FROM payments p WHERE p.status = 'recorded' AND p.paid_at >= d AND p.paid_at < d + interval '1 day'
                  AND p.paid_at >= $2 AND p.member_id IN (SELECT member_id FROM campaign_recipients WHERE campaign_id = $1 AND status <> 'skipped')), 0) AS value
           FROM generate_series(date_trunc('day', $2::timestamptz), date_trunc('day', $2::timestamptz) + make_interval(days => $3 - 1), interval '1 day') d
          WHERE d <= now() ORDER BY d`,
        [c.id, c.sent_at, c.attribution_days])
      : Promise.resolve([]),
  ]);
  const branches = await query(`SELECT id, name FROM branches WHERE id = ANY($1)`, [c.branch_ids]);
  // what the providers reported back, the invitation passes, and who has opted out since
  const engagement = await one(
    `SELECT count(*) FILTER (WHERE l.delivered_at IS NOT NULL OR l.status = 'delivered')::int AS delivered,
            count(*) FILTER (WHERE l.read_at IS NOT NULL)::int AS read,
            count(*) FILTER (WHERE l.clicked_at IS NOT NULL)::int AS clicked,
            (SELECT count(*) FROM day_passes dp WHERE dp.campaign_id = $1)::int AS passes_issued,
            (SELECT count(*) FROM day_passes dp WHERE dp.campaign_id = $1 AND dp.used_at IS NOT NULL)::int AS passes_used,
            (SELECT count(DISTINCT COALESCE(cr2.member_id, cr2.lead_id)) FROM campaign_recipients cr2
               LEFT JOIN members m2 ON m2.id = cr2.member_id LEFT JOIN leads l2 ON l2.id = cr2.lead_id
              WHERE cr2.campaign_id = $1 AND cr2.status <> 'skipped' AND COALESCE(m2.marketing_opt_out, l2.marketing_opt_out))::int AS opted_out
       FROM campaign_recipients cr JOIN communication_logs l ON l.id = cr.communication_log_id WHERE cr.campaign_id = $1`,
    [c.id],
  );
  res.json({ ...c, branches, byChannel, recipients: paged(recipients, q.page, q.pageSize), daily, engagement });
});

campaignsRouter.post('/', can('marketing.manage'), async (req, res) => {
  const b = campaignSchema.parse(req.body);
  const branchIds = scopeBranches(req, b.branchIds);
  const template = await checkTemplate(auth(req).orgId, b);
  const row = await tx(async (c) => {
    const r = await one(
      `INSERT INTO campaigns (organization_id, name, type, audience, branch_ids, channels, subject, body, offer_code, offer_valid_until, attribution_days, created_by,
                              whatsapp_template, email_layout, invite, issue_passes, pass_valid_days)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17) RETURNING *`,
      [auth(req).orgId, b.name, b.type, JSON.stringify(b.audience), branchIds, b.channels, b.subject ?? null, b.body, b.offerCode ?? null, b.offerValidUntil ?? null, b.attributionDays, auth(req).userId,
        template ? JSON.stringify(template) : null, b.emailLayout, b.invite ? JSON.stringify(b.invite) : null, b.issuePasses, b.passValidDays], c);
    await audit(c, req, { action: 'campaign.created', entityType: 'campaign', entityId: r.id, summary: `Campaign “${b.name}” drafted` });
    return r;
  });
  res.status(201).json(row);
});

campaignsRouter.put('/:id', can('marketing.manage'), async (req, res) => {
  const id = uuid.parse(req.params.id);
  const b = campaignSchema.parse(req.body);
  const c0 = await loadCampaign(req, id);
  if (!['draft', 'scheduled'].includes(c0.status)) throw conflict('Sent campaigns can’t be edited. Duplicate it instead');
  const branchIds = scopeBranches(req, b.branchIds);
  const template = await checkTemplate(auth(req).orgId, b);
  await pool.query(
    `UPDATE campaigns SET name=$2, type=$3, audience=$4, branch_ids=$5, channels=$6, subject=$7, body=$8, offer_code=$9, offer_valid_until=$10, attribution_days=$11,
            whatsapp_template=$12, email_layout=$13, invite=$14, issue_passes=$15, pass_valid_days=$16, updated_at=now() WHERE id=$1`,
    [id, b.name, b.type, JSON.stringify(b.audience), branchIds, b.channels, b.subject ?? null, b.body, b.offerCode ?? null, b.offerValidUntil ?? null, b.attributionDays,
      template ? JSON.stringify(template) : null, b.emailLayout, b.invite ? JSON.stringify(b.invite) : null, b.issuePasses, b.passValidDays],
  );
  res.status(204).end();
});

/** A template's wording with its blanks filled, for the log and the staff screens. */
const fillTemplate = (text: string, values: string[]) => text.replace(/\{\{\s*(\d+)\s*\}\}/g, (_, n) => values[Number(n) - 1]?.trim() || '–');

/** The WhatsApp template message for one person (the pass, when there is one, fills the link button). */
function templateFor(t: NonNullable<Awaited<ReturnType<typeof approvedTemplate>>>, cfg: any, vars: Record<string, string>, pass: { code: string; valid_until: string } | null) {
  const values: string[] = (cfg.body as string[]).map((k) => vars[k] ?? '');
  const template: TemplatePayload = {
    name: t.name, language: t.language, body: values,
    headerImage: t.shape.header === 'IMAGE' ? cfg.headerImage || `${config.publicUrl}/brand/lyft-building.jpg` : null,
    button: t.shape.linkButton !== null && pass ? { index: t.shape.linkButton, param: passToken(pass) } : null,
  };
  return { template, body: fillTemplate(t.shape.text, values) };
}

/** The email for one person: the designed invitation, or the plain text; both carry an unsubscribe link. */
async function emailFor(db: any, c: any, vars: Record<string, string>, who: { memberId?: string | null; leadId?: string | null }, pass: InvitationPass | null): Promise<MessagePayload> {
  const unsub = unsubscribeUrl(who);
  const text = render(c.body, vars);
  if (c.email_layout === 'invitation') {
    const e = await invitationEmailFor(db, {
      orgId: c.organization_id, subject: c.subject ? render(c.subject, vars) : null, body: text, invite: c.invite, vars,
      offerCode: c.offer_code, offerValidUntil: c.offer_valid_until, pass, who,
    });
    return { html: e.html, text: e.text, unsubscribeUrl: unsub };
  }
  return { text: `${text}\n\n—\nUnsubscribe from offers: ${unsub}`, unsubscribeUrl: unsub };
}

/**
 * Queues the campaign to everyone in the audience on each channel. Push
 * lands in the Member App straight away; WhatsApp/SMS/email go through the
 * outbox (a provider, or the manual queue when none is connected). An invitation
 * first gives each member their own pass to LYFT; anyone who can't have one is skipped.
 */
export async function sendCampaign(campaignId: string, actorId: string | null) {
  const c = await one(`UPDATE campaigns SET status = 'sending', updated_at = now() WHERE id = $1 AND status IN ('draft','scheduled') RETURNING *`, [campaignId]);
  if (!c) return null;
  const rows = await resolveAudience(c.organization_id, c.audience, c.branch_ids);
  const extraVars = {
    offer_code: c.offer_code ?? '',
    offer_valid_until: c.offer_valid_until ? new Date(`${c.offer_valid_until}T00:00:00Z`).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', timeZone: 'UTC' }) : '',
  };
  const t = c.whatsapp_template && c.channels.includes('whatsapp') ? await approvedTemplate(c.organization_id, c.whatsapp_template.name, c.whatsapp_template.language) : null;
  let queued = 0;
  for (const r of rows) {
    await tx(async (tc) => {
      const skipAll = async (reason: string) => {
        for (const ch of c.channels) {
          await tc.query(`INSERT INTO campaign_recipients (campaign_id, member_id, lead_id, channel, status, skip_reason) VALUES ($1,$2,$3,$4,'skipped',$5)`,
            [c.id, r.member_id, r.lead_id, ch, reason]);
        }
      };
      let pass: InvitationPass | null = null;
      if (c.issue_passes && r.member_id) {
        if (r.opt_out) return skipAll('Opted out of promotions');
        if (!r.phone && !r.email) return skipAll('No phone or email');
        const got = await issueInvitationPass(tc, c.organization_id, { id: r.member_id, phone: r.phone }, c.id, c.pass_valid_days);
        if ('skip' in got) return skipAll(got.skip);
        pass = got.pass;
      }
      const vars = { ...extraVars, ...(pass ? { pass_code: pass.code, pass_valid_until: fmtDay(pass.valid_until), pass_link: passUrl(pass) } : {}) };
      const who = { memberId: r.member_id, leadId: r.lead_id };
      for (const ch of c.channels) {
        if (ch === 'whatsapp' && t && t.shape.linkButton !== null && !pass) {
          await tc.query(`INSERT INTO campaign_recipients (campaign_id, member_id, lead_id, channel, status, skip_reason) VALUES ($1,$2,$3,$4,'skipped',$5)`,
            [c.id, r.member_id, r.lead_id, ch, 'No pass for the template’s link']);
          continue;
        }
        const build = ch === 'whatsapp' && t ? (v: Record<string, string>) => templateFor(t, c.whatsapp_template, v, pass)
          : ch === 'email' ? (v: Record<string, string>) => emailFor(tc, c, v, who, pass) : undefined;
        const res = await enqueueMessage(tc, {
          orgId: c.organization_id, memberId: r.member_id, leadId: r.lead_id, channel: ch, subject: c.subject, body: c.body,
          campaignId: c.id, promotional: true, loggedBy: actorId, extraVars: vars, build,
        });
        await tc.query(
          `INSERT INTO campaign_recipients (campaign_id, member_id, lead_id, channel, status, skip_reason, communication_log_id, pass_id) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
          [c.id, r.member_id, r.lead_id, ch, res.status, res.reason ?? null, res.logId ?? null, pass?.id ?? null],
        );
        if (res.status !== 'skipped') queued++;
      }
    });
  }
  await pool.query(`UPDATE campaigns SET status = 'sent', sent_at = now(), updated_at = now() WHERE id = $1`, [c.id]);
  return { audience: rows.length, queued };
}

campaignsRouter.post('/:id/send', can('marketing.manage'), async (req, res) => {
  const c = await loadCampaign(req, uuid.parse(req.params.id));
  if (!['draft', 'scheduled'].includes(c.status)) throw conflict(`This campaign is ${c.status}`);
  const result = await sendCampaign(c.id, auth(req).userId);
  if (!result) throw conflict('This campaign is already being sent');
  await audit(pool, req, { action: 'campaign.sent', entityType: 'campaign', entityId: c.id, summary: `Campaign “${c.name}” sent to ${result.audience} recipients (${result.queued} messages)` });
  res.json(result);
});

/** Sends the campaign's WhatsApp and email to the staff member themselves, with sample values, straight away. */
campaignsRouter.post('/:id/test', can('marketing.manage'), async (req, res) => {
  const c = await loadCampaign(req, uuid.parse(req.params.id));
  const me = await one(`SELECT full_name, phone, email FROM users WHERE id = $1`, [auth(req).userId]);
  const branch = await one(`SELECT name FROM branches WHERE id = ANY($1) ORDER BY name LIMIT 1`, [c.branch_ids]);
  const vars = { ...sampleVars({ offerCode: c.offer_code, offerValidUntil: c.offer_valid_until, passValidDays: c.pass_valid_days }),
    first_name: String(me?.full_name ?? 'there').split(' ')[0], full_name: me?.full_name ?? '', branch: branch?.name ?? 'LYFT' };
  const pass = c.issue_passes ? samplePass(c.pass_valid_days) : null;
  const results: { channel: string; ok: boolean; to?: string; error?: string }[] = [];
  for (const ch of c.channels as string[]) {
    try {
      if (ch === 'whatsapp') {
        if (!whatsappCloud()) throw new Error('WhatsApp isn’t connected yet');
        if (!me?.phone) throw new Error('Your staff profile has no phone number');
        const t = c.whatsapp_template ? await approvedTemplate(c.organization_id, c.whatsapp_template.name, c.whatsapp_template.language) : null;
        if (!t) throw new Error('Pick an approved WhatsApp template first');
        await sendTemplate(me.phone, templateFor(t, c.whatsapp_template, vars, pass).template);
        results.push({ channel: ch, ok: true, to: me.phone });
      } else if (ch === 'email') {
        if (!sesConnected()) throw new Error('Email isn’t connected yet');
        if (!me?.email) throw new Error('Your staff profile has no email address');
        const e = await emailFor(pool, c, vars, { memberId: NOBODY }, pass);
        await sendEmail({ to: me.email, subject: `[Test] ${render(c.subject ?? c.name, vars)}`, text: e.text ?? render(c.body, vars), html: e.html ?? null, unsubscribeUrl: e.unsubscribeUrl ?? null });
        results.push({ channel: ch, ok: true, to: me.email });
      } else {
        results.push({ channel: ch, ok: false, error: 'Only WhatsApp and email are sent as tests' });
      }
    } catch (err: any) {
      results.push({ channel: ch, ok: false, error: String(err?.message ?? err) });
    }
  }
  await audit(pool, req, { action: 'campaign.tested', entityType: 'campaign', entityId: c.id, summary: `Test of “${c.name}” sent to ${auth(req).fullName}` });
  res.json({ results });
});

campaignsRouter.post('/:id/schedule', can('marketing.manage'), async (req, res) => {
  const { at } = z.object({ at: z.string().datetime({ offset: true }) }).parse(req.body);
  if (Date.parse(at) < Date.now() + 60_000) throw badRequest('Pick a time in the future');
  const c = await loadCampaign(req, uuid.parse(req.params.id));
  if (!['draft', 'scheduled'].includes(c.status)) throw conflict(`This campaign is ${c.status}`);
  await pool.query(`UPDATE campaigns SET status = 'scheduled', scheduled_at = $2, updated_at = now() WHERE id = $1`, [c.id, at]);
  await audit(pool, req, { action: 'campaign.scheduled', entityType: 'campaign', entityId: c.id, summary: `Campaign “${c.name}” scheduled for ${new Date(at).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' })}` });
  res.status(204).end();
});

campaignsRouter.post('/:id/cancel', can('marketing.manage'), async (req, res) => {
  const c = await loadCampaign(req, uuid.parse(req.params.id));
  if (c.status === 'sent') {
    // Stop whatever hasn't gone out yet.
    const stopped = await query(`UPDATE communication_logs SET status = 'failed', error = 'Campaign cancelled' WHERE campaign_id = $1 AND status = 'queued' RETURNING id`, [c.id]);
    await pool.query(`UPDATE campaign_recipients SET status = 'failed', skip_reason = 'Campaign cancelled' WHERE communication_log_id = ANY($1)`, [stopped.map((s) => s.id)]);
    await audit(pool, req, { action: 'campaign.stopped', entityType: 'campaign', entityId: c.id, summary: `Campaign “${c.name}”: ${stopped.length} unsent messages stopped` });
    return res.json({ stopped: stopped.length });
  }
  if (!['draft', 'scheduled'].includes(c.status)) throw conflict(`This campaign is ${c.status}`);
  await pool.query(`UPDATE campaigns SET status = 'cancelled', updated_at = now() WHERE id = $1`, [c.id]);
  await audit(pool, req, { action: 'campaign.cancelled', entityType: 'campaign', entityId: c.id, summary: `Campaign “${c.name}” cancelled` });
  res.json({ stopped: 0 });
});

campaignsRouter.post('/:id/duplicate', can('marketing.manage'), async (req, res) => {
  const c = await loadCampaign(req, uuid.parse(req.params.id));
  const row = await one(
    `INSERT INTO campaigns (organization_id, name, type, audience, branch_ids, channels, subject, body, offer_code, offer_valid_until, attribution_days, created_by,
                            whatsapp_template, email_layout, invite, issue_passes, pass_valid_days)
     SELECT organization_id, name || ' (copy)', type, audience, branch_ids, channels, subject, body, offer_code, offer_valid_until, attribution_days, $2,
            whatsapp_template, email_layout, invite, issue_passes, pass_valid_days FROM campaigns WHERE id = $1 RETURNING id`,
    [c.id, auth(req).userId],
  );
  res.status(201).json(row);
});

export async function runScheduledCampaigns() {
  const due = await query(`SELECT id, created_by FROM campaigns WHERE status = 'scheduled' AND scheduled_at <= now()`);
  for (const c of due) {
    try {
      await sendCampaign(c.id, c.created_by);
    } catch (err) {
      console.error('scheduled campaign failed', err);
    }
  }
}
