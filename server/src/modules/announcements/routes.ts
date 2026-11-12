import { Router, type Request } from 'express';
import { z } from 'zod';
import { one, query, tx, type Db } from '../../db/pool.js';
import { assertBranch, auth, branchScope, can } from '../../lib/auth.js';
import { audit } from '../../lib/audit.js';
import { badRequest } from '../../lib/errors.js';
import { uuid } from '../../lib/http.js';

/*
 * Owner announcements to members of the LYFT GO app.
 *
 * Only members whose home branch has the app switched on (Branches → Member app)
 * receive them. Each send writes one member notification per recipient — the
 * app's inbox reads these through /api/me/notifications — and keeps a record of
 * the announcement itself. Urgent ones are sent at high priority so the app can
 * show them prominently (and push them, once push delivery is connected).
 */

export const announcementsRouter = Router();

const audienceSchema = z.object({
  branchId: uuid.nullable().optional(),
  audience: z.enum(['active', 'all']).default('active'),
});

function recipientsSql(req: Request, a: z.infer<typeof audienceSchema>) {
  if (a.branchId) assertBranch(req, a.branchId);
  const branches = a.branchId ? [a.branchId] : branchScope(req);
  return {
    sql: `SELECT m.id AS member_id, m.user_id, m.branch_id
            FROM members m JOIN users u ON u.id = m.user_id JOIN branches b ON b.id = m.branch_id
            JOIN member_current_membership cm ON cm.member_id = m.id
           WHERE m.organization_id = $1 AND m.branch_id = ANY($2) AND b.app_enabled AND u.is_active
             AND ($3 = 'all' OR cm.status IN ('active', 'expiring_soon', 'frozen'))`,
    params: [auth(req).orgId, branches, a.audience],
  };
}

async function countRecipients(db: Db | undefined, req: Request, a: z.infer<typeof audienceSchema>) {
  const r = recipientsSql(req, a);
  const row = await one(`SELECT count(*)::int AS n FROM (${r.sql}) x`, r.params, db);
  return row!.n as number;
}

announcementsRouter.get('/', can('announcements.send'), async (req, res) => {
  res.json(
    await query(
      `SELECT a.*, u.full_name AS sent_by_name, b.name AS branch_name,
              (SELECT count(*) FROM notifications n WHERE n.entity_type = 'announcement' AND n.entity_id = a.id AND n.read_at IS NOT NULL)::int AS read_count
         FROM announcements a LEFT JOIN users u ON u.id = a.sent_by LEFT JOIN branches b ON b.id = a.branch_id
        WHERE a.organization_id = $1 AND (a.branch_id IS NULL OR a.branch_id = ANY($2))
        ORDER BY a.created_at DESC LIMIT 100`,
      [auth(req).orgId, branchScope(req)],
    ),
  );
});

announcementsRouter.get('/audience', can('announcements.send'), async (req, res) => {
  const a = audienceSchema.parse({ branchId: req.query.branchId || null, audience: req.query.audience });
  const branches = await query(
    `SELECT id, name FROM branches WHERE organization_id = $1 AND id = ANY($2) AND app_enabled ORDER BY name`,
    [auth(req).orgId, branchScope(req)],
  );
  res.json({ recipients: await countRecipients(undefined, req, a), appBranches: branches });
});

const sendSchema = audienceSchema.extend({
  title: z.string().trim().min(3).max(80),
  body: z.string().trim().min(3).max(1000),
  urgency: z.enum(['normal', 'urgent']).default('normal'),
});

announcementsRouter.post('/', can('announcements.send'), async (req, res) => {
  const body = sendSchema.parse(req.body);
  const result = await tx(async (c) => {
    const r = recipientsSql(req, body);
    const n = await countRecipients(c, req, body);
    if (!n) throw badRequest('No app members match this audience yet');
    const a = await one(
      `INSERT INTO announcements (organization_id, branch_id, title, body, urgency, audience, recipients, sent_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *`,
      [auth(req).orgId, body.branchId ?? null, body.title, body.body, body.urgency, body.audience, n, auth(req).userId],
      c,
    );
    await c.query(
      `INSERT INTO notifications (organization_id, branch_id, recipient_id, audience, type, priority, title, body, entity_type, entity_id)
       SELECT $4, x.branch_id, x.user_id, 'member', 'announcement', $5, $6, $7, 'announcement', $8 FROM (${r.sql}) x`,
      [...r.params, auth(req).orgId, body.urgency === 'urgent' ? 'high' : 'normal', body.title, body.body, a.id],
    );
    await audit(c, req, {
      action: 'announcement.sent', entityType: 'announcement', entityId: a.id, branchId: body.branchId ?? null,
      summary: `${body.urgency === 'urgent' ? 'Urgent announcement' : 'Announcement'} “${body.title}” sent to ${n} member${n === 1 ? '' : 's'}`,
    });
    return a;
  });
  res.status(201).json(result);
});
