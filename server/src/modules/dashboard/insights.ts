import { Router } from 'express';
import { z } from 'zod';
import { one, query } from '../../db/pool.js';
import { auth, branchScope, can } from '../../lib/auth.js';
import { forbidden } from '../../lib/errors.js';

/*
 * The detail behind each dashboard figure (opened by clicking a KPI tile).
 * Every response has the same outline — headline stats, a main trend and
 * one or two breakdowns — so the panel can draw them all the same way.
 */

export const insightsRouter = Router();

const n = (v: unknown) => Number(v ?? 0);
const pct = (a: number, b: number) => (b ? Math.round(((a - b) / b) * 1000) / 10 : 0);

insightsRouter.get('/:kind', can('dashboard.view'), async (req, res) => {
  const kind = z.enum(['active', 'revenue', 'leads', 'renewals', 'checkins']).parse(req.params.kind);
  const ctx = auth(req);
  const scope = [ctx.orgId, branchScope(req)];
  const finance = ctx.permissions.has('finance.insights');

  if (kind === 'active') {
    const [trend, byBranch, byPlan, flow, stats] = await Promise.all([
      query(
        `SELECT d::date AS date,
                (SELECT count(DISTINCT ms.member_id) FROM memberships ms
                  WHERE ms.organization_id = $1 AND ms.branch_id = ANY($2) AND ms.status IN ('active','frozen') AND ms.start_date <= d AND ms.end_date >= d) AS value
           FROM generate_series(current_date - 7 * 11, current_date, interval '7 days') d ORDER BY d`,
        scope,
      ),
      query(
        `SELECT b.name AS label, count(*) AS value FROM members m JOIN member_current_membership cm ON cm.member_id = m.id JOIN branches b ON b.id = m.branch_id
          WHERE m.organization_id = $1 AND m.branch_id = ANY($2) AND cm.status IN ('active','expiring_soon') GROUP BY b.name ORDER BY 2 DESC`,
        scope,
      ),
      query(
        `SELECT cm.plan_name AS label, count(*) AS value FROM members m JOIN member_current_membership cm ON cm.member_id = m.id
          WHERE m.organization_id = $1 AND m.branch_id = ANY($2) AND cm.status IN ('active','expiring_soon') GROUP BY cm.plan_name ORDER BY 2 DESC LIMIT 6`,
        scope,
      ),
      one(
        `SELECT count(*) FILTER (WHERE kind = 'new' AND start_date >= current_date - 29) AS joined,
                count(*) FILTER (WHERE kind = 'renewal' AND start_date >= current_date - 29) AS renewed,
                (SELECT count(*) FROM members m JOIN member_current_membership cm ON cm.member_id = m.id
                  WHERE m.organization_id = $1 AND m.branch_id = ANY($2) AND cm.status = 'expired' AND cm.end_date >= current_date - 29) AS lapsed
           FROM memberships WHERE organization_id = $1 AND branch_id = ANY($2) AND status <> 'cancelled'`,
        scope,
      ),
      one(
        `SELECT count(*) FILTER (WHERE cm.status IN ('active','expiring_soon')) AS active,
                count(*) FILTER (WHERE cm.status = 'frozen') AS frozen,
                count(*) FILTER (WHERE cm.status = 'expiring_soon') AS expiring,
                round(avg(vs.visits_30d) FILTER (WHERE cm.status IN ('active','expiring_soon')), 1) AS visits
           FROM members m JOIN member_current_membership cm ON cm.member_id = m.id JOIN member_visit_stats vs ON vs.member_id = m.id
          WHERE m.organization_id = $1 AND m.branch_id = ANY($2)`,
        scope,
      ),
    ]);
    const values = trend.map((r) => n(r.value));
    return res.json({
      kind, title: 'Active members', value: n(stats!.active), change: pct(values.at(-1)!, values.at(-5) ?? 0), changeLabel: 'vs 4 weeks ago',
      stats: [
        { label: 'Joined · 30 days', value: n(flow!.joined) },
        { label: 'Renewed · 30 days', value: n(flow!.renewed) },
        { label: 'Lapsed · 30 days', value: n(flow!.lapsed), tone: 'down' },
        { label: 'Visits each · 30 days', value: n(stats!.visits) },
      ],
      trend: { title: 'Active members, last 12 weeks', format: 'number', points: trend.map((r) => ({ key: r.date, value: n(r.value) })) },
      breakdowns: [
        { title: 'By branch', format: 'number', items: byBranch.map((r) => ({ label: r.label, value: n(r.value) })) },
        { title: 'By plan', format: 'number', items: byPlan.map((r) => ({ label: r.label, value: n(r.value) })) },
      ],
      note: `${n(stats!.frozen)} frozen · ${n(stats!.expiring)} expiring within the week`,
      link: { to: '/members?status=active', label: 'Open active members' },
    });
  }

  if (kind === 'revenue') {
    if (!finance) throw forbidden('Revenue is visible to the owner only');
    const [daily, byMethod, byBranch, byService, totals] = await Promise.all([
      query(
        `SELECT d::date AS date, COALESCE(sum(p.amount), 0) AS value
           FROM generate_series(current_date - 29, current_date, interval '1 day') d
           LEFT JOIN payments p ON p.paid_at::date = d::date AND p.organization_id = $1 AND p.branch_id = ANY($2) AND p.status = 'recorded'
          GROUP BY d ORDER BY d`,
        scope,
      ),
      query(
        `SELECT method AS label, sum(amount) AS value FROM payments
          WHERE organization_id = $1 AND branch_id = ANY($2) AND status = 'recorded' AND paid_at >= current_date - 29 GROUP BY method ORDER BY 2 DESC`,
        scope,
      ),
      query(
        `SELECT b.name AS label, sum(p.amount) AS value FROM payments p JOIN branches b ON b.id = p.branch_id
          WHERE p.organization_id = $1 AND p.branch_id = ANY($2) AND p.status = 'recorded' AND p.paid_at >= current_date - 29 GROUP BY b.name ORDER BY 2 DESC`,
        scope,
      ),
      query(
        `SELECT ii.item_type AS label, sum(p.amount * ii.amount / NULLIF((SELECT sum(x.amount) FROM invoice_items x WHERE x.invoice_id = i.id), 0)) AS value
           FROM payments p JOIN invoices i ON i.id = p.invoice_id JOIN invoice_items ii ON ii.invoice_id = i.id
          WHERE p.organization_id = $1 AND p.branch_id = ANY($2) AND p.status = 'recorded' AND p.paid_at >= current_date - 29
          GROUP BY ii.item_type ORDER BY 2 DESC`,
        scope,
      ),
      one(
        `SELECT COALESCE(sum(amount) FILTER (WHERE paid_at >= current_date - 29), 0) AS last30,
                COALESCE(sum(amount) FILTER (WHERE paid_at >= current_date - 59 AND paid_at < current_date - 29), 0) AS prior30,
                count(*) FILTER (WHERE paid_at >= current_date - 29) AS collections,
                (SELECT COALESCE(sum(i.total - i.amount_paid), 0) FROM invoices i WHERE i.organization_id = $1 AND i.branch_id = ANY($2) AND i.status IN ('pending','partially_paid')) AS outstanding
           FROM payments WHERE organization_id = $1 AND branch_id = ANY($2) AND status = 'recorded'`,
        scope,
      ),
    ]);
    const best = daily.reduce((m, r) => (n(r.value) > n(m.value) ? r : m), daily[0]);
    const SERVICE: Record<string, string> = { membership: 'Memberships', pt: 'Personal training', class: 'Classes', event: 'Events', product: 'Products', other: 'Other' };
    const METHOD: Record<string, string> = { cash: 'Cash', upi: 'UPI', card: 'Card', bank_transfer: 'Bank transfer', other: 'Other' };
    return res.json({
      kind, title: 'Revenue · 30 days', value: n(totals!.last30), format: 'money', change: pct(n(totals!.last30), n(totals!.prior30)), changeLabel: 'vs previous 30 days',
      stats: [
        { label: 'Average a day', value: Math.round(n(totals!.last30) / 30), format: 'money' },
        { label: 'Best day', value: n(best?.value), format: 'money', sub: best ? new Date(best.date).toLocaleDateString('en-IN', { day: 'numeric', month: 'short' }) : '' },
        { label: 'Collections', value: n(totals!.collections) },
        { label: 'Still owed', value: n(totals!.outstanding), format: 'money', tone: 'down' },
      ],
      trend: { title: 'Collected each day', format: 'money', type: 'bars', points: daily.map((r) => ({ key: r.date, value: Math.round(n(r.value)) })) },
      breakdowns: [
        { title: 'By service', format: 'money', items: byService.map((r) => ({ label: SERVICE[r.label] ?? r.label, value: Math.round(n(r.value)) })) },
        { title: 'By payment method', format: 'money', items: byMethod.map((r) => ({ label: METHOD[r.label] ?? r.label, value: Math.round(n(r.value)) })) },
        { title: 'By branch', format: 'money', items: byBranch.map((r) => ({ label: r.label, value: Math.round(n(r.value)) })) },
      ],
      link: { to: '/payments', label: 'Open payments' },
    });
  }

  if (kind === 'leads') {
    if (!ctx.permissions.has('leads.read')) throw forbidden();
    const [weekly, bySource, funnel, stats] = await Promise.all([
      query(
        `SELECT d::date AS date, (SELECT count(*) FROM leads l WHERE l.organization_id = $1 AND l.branch_id = ANY($2) AND l.created_at >= d AND l.created_at < d + interval '7 days') AS value
           FROM generate_series(date_trunc('week', current_date) - interval '11 weeks', date_trunc('week', current_date), interval '7 days') d ORDER BY d`,
        scope,
      ),
      query(
        `SELECT COALESCE(s.name, 'Other') AS label, count(*) AS value, count(*) FILTER (WHERE l.stage = 'won') AS won
           FROM leads l LEFT JOIN lead_sources s ON s.id = l.source_id
          WHERE l.organization_id = $1 AND l.branch_id = ANY($2) AND l.created_at >= current_date - 89 GROUP BY 1 ORDER BY 2 DESC LIMIT 6`,
        scope,
      ),
      query(
        `SELECT stage AS label, count(*) AS value FROM leads WHERE organization_id = $1 AND branch_id = ANY($2) AND stage NOT IN ('won','lost') GROUP BY stage`,
        scope,
      ),
      one(
        `SELECT count(*) FILTER (WHERE created_at >= date_trunc('month', current_date)) AS this_month,
                count(*) FILTER (WHERE created_at >= date_trunc('month', current_date) - interval '1 month' AND created_at < current_date - interval '1 month') AS last_month_to_date,
                count(*) FILTER (WHERE stage = 'won' AND converted_at >= current_date - 89) AS won,
                count(*) FILTER (WHERE stage = 'lost' AND stage_changed_at >= current_date - 89) AS lost,
                round(avg(extract(epoch FROM converted_at - created_at) / 86400) FILTER (WHERE stage = 'won' AND converted_at >= current_date - 89)::numeric, 1) AS days,
                count(*) FILTER (WHERE stage NOT IN ('won','lost')) AS open
           FROM leads WHERE organization_id = $1 AND branch_id = ANY($2)`,
        scope,
      ),
    ]);
    const STAGES: [string, string][] = [['new', 'New'], ['contacted', 'Contacted'], ['interested', 'Interested'], ['trial_booked', 'Trial booked'], ['trial_completed', 'Trial done'], ['negotiation', 'Negotiation']];
    const won = n(stats!.won), lost = n(stats!.lost);
    return res.json({
      kind, title: 'New leads this month', value: n(stats!.this_month), change: pct(n(stats!.this_month), n(stats!.last_month_to_date)), changeLabel: 'vs last month so far',
      stats: [
        { label: 'Open in pipeline', value: n(stats!.open) },
        { label: 'Won · 90 days', value: won },
        { label: 'Conversion · 90 days', value: won + lost ? Math.round((won / (won + lost)) * 1000) / 10 : 0, format: 'percent' },
        { label: 'Days to convert', value: n(stats!.days) },
      ],
      trend: { title: 'New leads each week', format: 'number', type: 'bars', points: weekly.map((r) => ({ key: r.date, value: n(r.value) })) },
      breakdowns: [
        { title: 'Pipeline now', format: 'number', funnel: true, items: STAGES.map(([k, label]) => ({ label, value: n(funnel.find((f) => f.label === k)?.value) })) },
        { title: 'Where they come from · 90 days', format: 'number', items: bySource.map((r) => ({ label: r.label, value: n(r.value), sub: `${n(r.won)} won` })) },
      ],
      link: { to: '/leads', label: 'Open the pipeline' },
    });
  }

  if (kind === 'renewals') {
    const [weeks, soonest, rate, byPlan] = await Promise.all([
      query(
        `SELECT w.i, count(cm.member_id) AS value, COALESCE(sum(cm.price), 0) AS amount
           FROM generate_series(0, 4) AS w(i)
           LEFT JOIN (SELECT cm.* FROM member_current_membership cm JOIN members m ON m.id = cm.member_id
                       WHERE m.organization_id = $1 AND m.branch_id = ANY($2) AND cm.status IN ('active','expiring_soon') AND NOT cm.has_upcoming AND NOT cm.is_pass
                         AND cm.end_date BETWEEN current_date AND current_date + 34) cm
             ON cm.end_date >= current_date + w.i * 7 AND cm.end_date < current_date + (w.i + 1) * 7
          GROUP BY w.i ORDER BY w.i`,
        scope,
      ),
      query(
        `SELECT m.id, u.full_name, m.member_code, cm.plan_name, cm.end_date, cm.days_remaining, cm.price, b.name AS branch_name, u.phone
           FROM member_current_membership cm JOIN members m ON m.id = cm.member_id JOIN users u ON u.id = m.user_id JOIN branches b ON b.id = m.branch_id
          WHERE m.organization_id = $1 AND m.branch_id = ANY($2) AND cm.status IN ('active','expiring_soon') AND NOT cm.has_upcoming AND NOT cm.is_pass
            AND cm.end_date BETWEEN current_date AND current_date + 30
          ORDER BY cm.end_date, u.full_name LIMIT 8`,
        scope,
      ),
      one(
        `SELECT count(*) AS ended,
                count(*) FILTER (WHERE EXISTS (SELECT 1 FROM memberships nx WHERE nx.member_id = ms.member_id AND nx.id <> ms.id AND nx.status <> 'cancelled'
                                                AND nx.start_date >= ms.end_date - 30 AND nx.start_date <= ms.end_date + 30)) AS renewed
           FROM memberships ms JOIN membership_plans p ON p.id = ms.plan_id
          WHERE ms.organization_id = $1 AND ms.branch_id = ANY($2) AND ms.status <> 'cancelled' AND p.duration_unit = 'month'
            AND ms.end_date BETWEEN current_date - 90 AND current_date - 1`,
        scope,
      ),
      query(
        `SELECT cm.plan_name AS label, count(*) AS value FROM member_current_membership cm JOIN members m ON m.id = cm.member_id
          WHERE m.organization_id = $1 AND m.branch_id = ANY($2) AND cm.status IN ('active','expiring_soon') AND NOT cm.has_upcoming AND NOT cm.is_pass
            AND cm.end_date BETWEEN current_date AND current_date + 30 GROUP BY 1 ORDER BY 2 DESC`,
        scope,
      ),
    ]);
    const week = n(weeks[0]?.value);
    const due30 = byPlan.reduce((s, r) => s + n(r.value), 0);
    const rateValue = n(rate!.ended) ? Math.round((n(rate!.renewed) / n(rate!.ended)) * 1000) / 10 : 0;
    const label = (i: number) => (i === 0 ? 'This week' : i === 1 ? 'Next week' : `In ${i} weeks`);
    return res.json({
      kind, title: 'Renewals due this week', value: week,
      stats: [
        { label: 'Due in 30 days', value: due30 },
        { label: 'Renewal rate · 90 days', value: rateValue, format: 'percent' },
        ...(finance ? [{ label: 'At stake · 30 days', value: weeks.slice(0, 4).reduce((s, r) => s + n(r.amount), 0), format: 'money' }] : []),
        { label: 'Today', value: soonest.filter((r) => n(r.days_remaining) === 0).length },
      ],
      trend: { title: 'Coming up, week by week', format: 'number', type: 'bars', points: weeks.map((r) => ({ key: label(n(r.i)), value: n(r.value) })) },
      breakdowns: [{ title: 'Due by plan · 30 days', format: 'number', items: byPlan.map((r) => ({ label: r.label, value: n(r.value) })) }],
      table: {
        title: 'Next up',
        rows: soonest.map((r) => ({ id: r.id, name: r.full_name, sub: `${r.member_code} · ${r.plan_name} · ${r.branch_name}`, date: r.end_date, days: n(r.days_remaining), amount: finance ? n(r.price) : null })),
      },
      link: { to: '/members?status=expiring_soon', label: 'Open expiring members' },
    });
  }

  // checkins
  const [hourly, daily, byMethod, byBranch, stats] = await Promise.all([
    query(
      `SELECT h AS hour,
              (SELECT count(*) FROM attendance a WHERE a.organization_id = $1 AND a.branch_id = ANY($2) AND a.status <> 'denied'
                AND a.checked_in_at >= current_date AND extract(hour FROM a.checked_in_at AT TIME ZONE 'Asia/Kolkata') = h) AS today,
              (SELECT count(*) / 4.0 FROM attendance a WHERE a.organization_id = $1 AND a.branch_id = ANY($2) AND a.status <> 'denied'
                AND a.checked_in_at >= current_date - 28 AND a.checked_in_at < current_date
                AND extract(dow FROM a.checked_in_at AT TIME ZONE 'Asia/Kolkata') = extract(dow FROM current_date)
                AND extract(hour FROM a.checked_in_at AT TIME ZONE 'Asia/Kolkata') = h) AS usual
         FROM generate_series(5, 22) h ORDER BY h`,
      scope,
    ),
    query(
      `SELECT d::date AS date, count(a.id) AS value FROM generate_series(current_date - 13, current_date, interval '1 day') d
         LEFT JOIN attendance a ON a.checked_in_at::date = d::date AND a.organization_id = $1 AND a.branch_id = ANY($2) AND a.status <> 'denied'
        GROUP BY d ORDER BY d`,
      scope,
    ),
    query(
      `SELECT method AS label, count(*) AS value FROM attendance WHERE organization_id = $1 AND branch_id = ANY($2) AND status <> 'denied' AND checked_in_at >= current_date
        GROUP BY method ORDER BY 2 DESC`,
      scope,
    ),
    query(
      `SELECT b.name AS label, count(*) AS value FROM attendance a JOIN branches b ON b.id = a.branch_id
        WHERE a.organization_id = $1 AND a.branch_id = ANY($2) AND a.status <> 'denied' AND a.checked_in_at >= current_date GROUP BY b.name ORDER BY 2 DESC`,
      scope,
    ),
    one(
      `SELECT count(*) FILTER (WHERE status <> 'denied') AS today, count(DISTINCT member_id) FILTER (WHERE status <> 'denied') AS people,
              count(*) FILTER (WHERE status <> 'denied' AND checked_out_at IS NULL) AS inside,
              count(*) FILTER (WHERE status = 'denied') AS denied,
              round(avg(extract(epoch FROM checked_out_at - checked_in_at) / 60) FILTER (WHERE checked_out_at IS NOT NULL)) AS minutes,
              (SELECT count(*) FROM attendance p WHERE p.organization_id = $1 AND p.branch_id = ANY($2) AND p.status <> 'denied'
                  AND p.checked_in_at >= current_date - 7 AND p.checked_in_at < now() - interval '7 days') AS last_week
         FROM attendance WHERE organization_id = $1 AND branch_id = ANY($2) AND checked_in_at >= current_date`,
      scope,
    ),
  ]);
  const METHOD: Record<string, string> = { biometric: 'Fingerprint', front_desk: 'Front desk', qr: 'QR pass', member_id: 'Member ID', app: 'App', access_control: 'Gate' };
  const hourLabel = (h: number) => `${h === 12 ? 12 : h % 12}${h < 12 ? 'a' : 'p'}`;
  return res.json({
    kind, title: 'Check-ins today', value: n(stats!.today), change: pct(n(stats!.today), n(stats!.last_week)), changeLabel: 'vs this time last week',
    stats: [
      { label: 'In the gym now', value: n(stats!.inside) },
      { label: 'Different members', value: n(stats!.people) },
      { label: 'Average stay', value: n(stats!.minutes), format: 'minutes' },
      { label: 'Denied at the door', value: n(stats!.denied), tone: 'down' },
    ],
    trend: {
      title: 'Today hour by hour, against a usual ' + new Date().toLocaleDateString('en-IN', { weekday: 'long', timeZone: 'Asia/Kolkata' }),
      format: 'number', type: 'compare',
      points: hourly.map((r) => ({ key: hourLabel(n(r.hour)), value: n(r.today), compare: Math.round(n(r.usual) * 10) / 10 })),
    },
    trend2: { title: 'Last 14 days', format: 'number', points: daily.map((r) => ({ key: r.date, value: n(r.value) })) },
    breakdowns: [
      { title: 'How they came in', format: 'number', items: byMethod.map((r) => ({ label: METHOD[r.label] ?? r.label, value: n(r.value) })) },
      { title: 'By branch', format: 'number', items: byBranch.map((r) => ({ label: r.label, value: n(r.value) })) },
    ],
    link: { to: '/attendance?tab=log', label: 'Open the entry & exit log' },
  });
});
