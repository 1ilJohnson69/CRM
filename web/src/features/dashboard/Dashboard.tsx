import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import {
  AlertCircle, Ban, CalendarClock, CalendarPlus, CheckCircle2, Clock, Contact, CreditCard, Hourglass, IndianRupee, LineChart, Phone,
  PieChart, PhoneCall, RefreshCw, ArrowUpRight, ScanLine, Snowflake, TrendingUp, UserPlus, Users, Wallet, XCircle, Activity as ActivityIcon, Receipt, Award, MessageCircle,
} from 'lucide-react';
import { api, type Paged } from '../../lib/api';
import { useAuth } from '../../lib/auth';
import { useCountUp } from '../../lib/ui';
import { date, dateShort, daysLabel, money, moneyShort, number, relative, SERVICE_LABEL } from '../../lib/format';
import { Avatar, Button, Card, Empty, Method, Person, Segmented, Skeleton, StatusBadge, Trend } from '../../components/ui';
import { Donut, Sparkline, StackedArea } from '../../components/charts';
import { CompleteFollowUpDialog, STAGE_COLOR, STAGE_LABEL } from '../crm/common';
import { FollowUpRow } from '../crm/FollowUpsPage';
import { AttendanceAnalytics } from '../ops/AttendancePage';
import { AppointmentDialog, APPT_LABEL, timeLabel } from '../ops/common';
import { useActions } from '../actions';
import { InsightPanel, type InsightKind } from './InsightPanel';

interface Summary {
  /** Whether this person sees revenue and money owed (owner). */
  finance: boolean;
  activeMembers: { value: number; frozen: number; change: number; series: number[] };
  revenue: { value: number; change: number; today: number; todayCount: number; series: number[] } | null;
  newMembers: { value: number; change: number; series: number[] };
  newLeads: { value: number; change: number; conversionRate: number; series: number[] };
  todayAttendance: { value: number; change: number; series: number[] };
  renewalsDue: { value: number; today: number; atStake: number | null };
  outstanding: { value: number; invoices: number } | null;
}

function CountUp({ value, format }: { value: number; format: (n: number) => string }) {
  const v = useCountUp(value);
  return <DimDecimals text={format(v)} />;
}

/** "₹12.61L" → "₹12" with ".61L" set back, so the whole part reads first. */
export function DimDecimals({ text }: { text: string }) {
  const m = text.match(/^(.*?\d)([.,]\d+)(.*)$/);
  if (!m) return <>{text}</>;
  return <>{m[1]}<span className="num-dim">{m[2]}</span>{m[3]}</>;
}

function Kpi({ label, icon, value, format, trend, compare, spark, hero, to, onOpen }: {
  label: string; icon: ReactNode; value: number; format: (n: number) => string; trend?: ReactNode; compare: ReactNode; spark?: ReactNode; hero?: boolean; to?: string;
  /** Opens the detail panel for this figure. */
  onOpen?: () => void;
}) {
  const inner = (
    <>
      <div className="label">{icon}{label}</div>
      <div className="value"><CountUp value={value} format={format} /></div>
      <div className="meta">
        <div className="stack" style={{ gap: 4 }}>
          {trend}
          <span className="compare">{compare}</span>
        </div>
        {spark}
      </div>
    </>
  );
  if (onOpen) return <button type="button" onClick={onOpen} className={`card kpi ${hero ? 'hero' : ''}`} aria-haspopup="dialog">{inner}<span className="kpi-more">Details<ArrowUpRight /></span></button>;
  return to ? <Link to={to} className={`card kpi ${hero ? 'hero' : ''}`}>{inner}</Link> : <div className={`card kpi ${hero ? 'hero' : ''}`}>{inner}</div>;
}

function KpiRow() {
  const { can } = useAuth();
  const [params, setParams] = useSearchParams();
  const open = params.get('insight') as InsightKind | null;
  const show = (k: InsightKind) => () => setParams((p) => { p.set('insight', k); return p; });
  const close = () => setParams((p) => { p.delete('insight'); return p; });
  const { data } = useQuery({ queryKey: ['dash', 'summary'], queryFn: () => api.get<Summary>('/dashboard/summary') });
  if (!data) return <div className="kpi-row">{Array.from({ length: 5 }, (_, i) => <div key={i} className="card kpi"><Skeleton h={12} w={110} /><Skeleton h={30} w={130} /><Skeleton h={28} /></div>)}</div>;
  return (
    <div className="kpi-row">
      {open && ['active', 'revenue', 'leads', 'renewals', 'checkins'].includes(open) && <InsightPanel kind={open} onClose={close} />}
      <Kpi hero label="Active members" icon={<Users />} value={data.activeMembers.value} format={(n) => number(Math.round(n))}
        trend={<Trend value={data.activeMembers.change} />} compare="vs 4 weeks ago" onOpen={show('active')}
        spark={<Sparkline values={data.activeMembers.series} color="var(--gold-2)" />} />
      {data.revenue ? (
        <Kpi label="Revenue · 30 days" icon={<IndianRupee />} value={data.revenue.value} format={moneyShort}
          trend={<Trend value={data.revenue.change} />} compare={`${moneyShort(data.revenue.today)} today`} onOpen={show('revenue')}
          spark={<Sparkline values={data.revenue.series} variant="bars" width={92} />} />
      ) : (
        <Kpi label="New members" icon={<UserPlus />} value={data.newMembers.value} format={(n) => number(Math.round(n))}
          trend={<Trend value={data.newMembers.change} />} compare="this month vs last" to="/members?sort=joined"
          spark={<Sparkline values={data.newMembers.series} />} />
      )}
      {can('leads.read') ? (
        <Kpi label="New leads" icon={<Contact />} value={data.newLeads.value} format={(n) => number(Math.round(n))}
          trend={<Trend value={data.newLeads.change} />} compare={`${data.newLeads.conversionRate}% conversion · 90d`} onOpen={show('leads')}
          spark={<Sparkline values={data.newLeads.series} />} />
      ) : (
        <Kpi label="New members" icon={<UserPlus />} value={data.newMembers.value} format={(n) => number(Math.round(n))}
          trend={<Trend value={data.newMembers.change} />} compare="this month vs last" to="/members?sort=joined"
          spark={<Sparkline values={data.newMembers.series} />} />
      )}
      <Kpi label="Renewals due" icon={<RefreshCw />} value={data.renewalsDue.value} format={(n) => number(Math.round(n))}
        trend={data.renewalsDue.today ? <span className="badge warning"><Hourglass />{data.renewalsDue.today} today</span> : <span className="badge neutral">None today</span>}
        compare={data.renewalsDue.atStake == null ? 'next 7 days' : `next 7 days · ${moneyShort(data.renewalsDue.atStake)} at stake`} onOpen={show('renewals')} />
      {can('attendance.read') ? (
        <Kpi label="Today’s check-ins" icon={<ScanLine />} value={data.todayAttendance.value} format={(n) => number(Math.round(n))}
          trend={<Trend value={data.todayAttendance.change} />} compare={data.outstanding ? `vs this time last week · ${moneyShort(data.outstanding.value)} dues open` : 'vs this time last week'} onOpen={show('checkins')}
          spark={<Sparkline values={data.todayAttendance.series} variant="bars" width={92} />} />
      ) : data.outstanding ? (
        <Kpi label="Outstanding" icon={<Wallet />} value={data.outstanding.value} format={moneyShort}
          trend={<span className="badge warning"><Receipt />{data.outstanding.invoices} invoices</span>} compare="pending collection" to="/invoices?status=outstanding" />
      ) : null}
    </div>
  );
}

function QuickActions() {
  const actions = useActions();
  const { can } = useAuth();
  const navigate = useNavigate();
  const [booking, setBooking] = useState(false);
  const items: { label: string; icon: ReactNode; onClick?: () => void; hint?: string }[] = [
    { label: 'Add member', icon: <UserPlus />, onClick: can('members.write') ? actions.addMember : undefined },
    { label: 'Record payment', icon: <CreditCard />, onClick: can('payments.create') ? () => actions.recordPayment() : undefined },
    { label: 'Renew membership', icon: <RefreshCw />, onClick: can('memberships.manage') ? () => actions.sellMembership() : undefined },
    { label: 'Add lead', icon: <Contact />, onClick: can('leads.write') ? actions.addLead : undefined },
    { label: 'Book appointment', icon: <CalendarPlus />, onClick: can('appointments.manage') ? () => setBooking(true) : undefined },
    { label: 'Check-in member', icon: <ScanLine />, onClick: can('attendance.checkin') ? () => navigate('/front-desk') : undefined },
  ];
  return (
    <div className="quick-actions">
      {items.map((i) => (
        <button key={i.label} className="qa" disabled={!i.onClick} onClick={i.onClick} title={i.hint}>
          <span className="ic">{i.icon}</span>{i.label}
        </button>
      ))}
      {booking && <AppointmentDialog onClose={() => setBooking(false)} />}
    </div>
  );
}

const SERIES = [
  { key: 'membership', label: SERVICE_LABEL.membership, color: 'var(--series-1)' },
  { key: 'pt', label: SERVICE_LABEL.pt, color: 'var(--series-2)' },
  { key: 'class', label: SERVICE_LABEL.class, color: 'var(--series-3)' },
  { key: 'other', label: SERVICE_LABEL.other, color: 'var(--series-5)' },
];

function RevenueOverview() {
  const [days, setDays] = useState(30);
  const [hidden, setHidden] = useState<string[]>([]);
  const { data } = useQuery({ queryKey: ['dash', 'revenue', days], queryFn: () => api.get<any>('/dashboard/revenue', { days }) });
  // Only series that carry money in this window; color stays bound to the series, never its rank.
  const present = SERIES.filter((s) => data?.byService.find((b: any) => b.key === s.key)?.value > 0);
  const shown = present.filter((s) => !hidden.includes(s.key));
  const monthly = data?.bucket === 'month';
  return (
    <Card title="Revenue overview" icon={<LineChart />} glow="soft" sub="Collected payments, split by service"
      actions={<Segmented value={days} onChange={setDays} options={[{ value: 7, label: '7D' }, { value: 30, label: '30D' }, { value: 90, label: '90D' }, { value: 365, label: '12M' }]} />}>
      <div className="stat-strip" style={{ marginBottom: 14 }}>
        <div><div className="k">Total revenue</div><div className="v">{data ? money(data.total) : '–'}</div></div>
        <div><div className="k">Avg / day</div><div className="v">{data ? money(data.averageDaily) : '–'}</div></div>
        <div><div className="k">Growth</div><div className="v">{data ? <Trend value={data.growth} /> : '–'}<span className="faint" style={{ fontSize: 11, fontWeight: 600, marginLeft: 6 }}>vs prior {days === 365 ? '12M' : `${days}D`}</span></div></div>
      </div>
      {!data ? <Skeleton h={260} /> : (
        <>
          <StackedArea
            data={data.series} series={shown} height={250}
            xLabel={(r) => monthly ? date(String(r.date), { month: 'short' }) : dateShort(String(r.date))}
            tooltipTitle={(r) => monthly ? date(String(r.date), { month: 'long', year: 'numeric' }) : date(String(r.date), { weekday: 'short', day: 'numeric', month: 'short' })}
            yFormat={moneyShort} valueFormat={(n) => money(n)}
          />
          <div className="legend" style={{ marginTop: 10 }}>
            {present.map((s) => {
              const v = data.byService.find((b: any) => b.key === s.key).value;
              return (
                <button key={s.key} className={hidden.includes(s.key) ? 'off' : ''} aria-pressed={!hidden.includes(s.key)}
                  onClick={() => setHidden((h) => (h.includes(s.key) ? h.filter((x) => x !== s.key) : [...h, s.key]))}>
                  <i style={{ background: s.color }} />{s.label} <b className="num" style={{ color: 'var(--text)' }}>{moneyShort(v)}</b>
                </button>
              );
            })}
          </div>
        </>
      )}
    </Card>
  );
}

/** One colour in graded tones, strongest for the healthiest status. */
const HEALTH: Record<string, { label: string; color: string; icon: ReactNode; order: number }> = {
  active: { label: 'Active', color: 'var(--mono-1)', icon: <CheckCircle2 />, order: 1 },
  expiring_soon: { label: 'Expiring soon', color: 'var(--mono-2)', icon: <Hourglass />, order: 2 },
  pending: { label: 'Payment pending', color: 'var(--mono-3)', icon: <Clock />, order: 3 },
  frozen: { label: 'Frozen', color: 'var(--mono-4)', icon: <Snowflake />, order: 4 },
  expired: { label: 'Expired', color: 'var(--mono-5)', icon: <XCircle />, order: 5 },
  cancelled: { label: 'Cancelled', color: 'var(--mono-6)', icon: <Ban />, order: 6 },
};

function MembershipHealth() {
  const navigate = useNavigate();
  const { data: raw } = useQuery({ queryKey: ['dash', 'health'], queryFn: () => api.get<{ status: string; count: number }[]>('/dashboard/membership-health') });
  const data = raw?.filter((r) => HEALTH[r.status]).sort((a, b) => HEALTH[a.status].order - HEALTH[b.status].order);
  const total = data?.reduce((s, r) => s + r.count, 0) ?? 0;
  const active = data ? data.filter((r) => r.status === 'active' || r.status === 'expiring_soon').reduce((s, r) => s + r.count, 0) : 0;
  return (
    <Card title="Membership health" icon={<PieChart />} sub="Click a status to open those members">
      {!data ? <Skeleton h={300} /> : (
        <div className="stack" style={{ alignItems: 'center' }}>
          <Donut rounded size={184} thickness={18}
            segments={data.filter((r) => HEALTH[r.status]).map((r) => ({ key: r.status, value: r.count, color: HEALTH[r.status].color, label: HEALTH[r.status].label }))}
            center={<div><div className="num" style={{ fontFamily: 'var(--font-display)', fontSize: 36, fontWeight: 500, lineHeight: 1 }}>{number(active)}</div><div className="faint" style={{ fontSize: 12, fontWeight: 600, marginTop: 2 }}>members in<br />good standing</div></div>}
          />
          <div className="health-list" style={{ width: '100%' }}>
            {data.filter((r) => HEALTH[r.status]).map((r) => (
              <button key={r.status} className="health-row" onClick={() => navigate(`/members?status=${r.status}`)}>
                <span className="lbl" style={{ color: 'var(--text)' }}><i className="tone-dot" style={{ background: HEALTH[r.status].color }} /><span style={{ color: 'var(--text-2)', display: 'flex' }}>{HEALTH[r.status].icon}</span>{HEALTH[r.status].label}</span>
                <span className="cnt">{number(r.count)}</span>
                <span className="pc">{total ? Math.round((r.count / total) * 100) : 0}%</span>
              </button>
            ))}
          </div>
        </div>
      )}
    </Card>
  );
}

const BUCKETS = [
  { key: 'today', label: 'Expires today', color: 'var(--danger)' },
  { key: 'in3', label: 'In 3 days', color: 'var(--warning)' },
  { key: 'in7', label: 'In 7 days', color: 'var(--accent)' },
  { key: 'expired', label: 'Expired (30d)', color: 'var(--text-3)' },
];

function Attention() {
  const actions = useActions();
  const { can } = useAuth();
  const [params] = useSearchParams();
  const ref = useRef<HTMLDivElement>(null);
  const { data } = useQuery({ queryKey: ['dash', 'attention'], queryFn: () => api.get<any[]>('/dashboard/attention') });
  const counts = useMemo(() => Object.fromEntries(BUCKETS.map((b) => [b.key, data?.filter((r) => r.bucket === b.key).length ?? 0])), [data]);
  const [bucket, setBucket] = useState<string | null>(null);
  const active = bucket ?? BUCKETS.find((b) => counts[b.key] > 0)?.key ?? 'today';
  const rows = (data ?? []).filter((r) => r.bucket === active);
  useEffect(() => {
    if (params.get('focus') === 'renewals') ref.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }, [params]);

  return (
    <div ref={ref} style={{ scrollMarginTop: 80, minWidth: 0 }}>
      <Card title="Memberships requiring attention" icon={<AlertCircle />} bodyClass="" sub="Members to contact and renew before they lapse">
        <div style={{ padding: '14px 20px 10px' }} className="bucket-tabs">
          {BUCKETS.map((b) => (
            <button key={b.key} className={`bucket ${active === b.key ? 'on' : ''}`} onClick={() => setBucket(b.key)}>
              <span className="pip" style={{ background: b.color }} />{b.label}<b>{counts[b.key]}</b>
            </button>
          ))}
        </div>
        <div className="table-wrap" style={{ maxHeight: 360, overflowY: 'auto' }}>
          {!data ? <div style={{ padding: 20 }}><Skeleton h={180} /></div> : rows.length === 0 ? (
            <Empty icon={<CheckCircle2 size={20} />} title="Nothing here">No memberships in this window. Nice work.</Empty>
          ) : (
            <table className="tbl">
              <thead><tr><th>Member</th><th>Membership</th><th>Expiry</th><th className="r">Renewal</th><th className="hide-sm">Assigned</th><th className="r">Action</th></tr></thead>
              <tbody>
                {rows.map((r) => (
                  <tr key={r.member_id}>
                    <td><Link to={`/members/${r.member_id}`}><Person name={r.full_name} detail={r.member_code} /></Link></td>
                    <td>{r.plan_name}</td>
                    <td><div style={{ fontWeight: 700 }}>{daysLabel(r.days_remaining)}</div><div className="faint" style={{ fontSize: 12 }}>{date(r.end_date)}</div></td>
                    <td className="r amount">{money(r.renewal_amount)}</td>
                    <td className="hide-sm muted">{r.assigned_staff ?? '–'}</td>
                    <td className="r">
                      <div className="row" style={{ justifyContent: 'flex-end', gap: 4 }}>
                        <a className="btn ghost sm" href={`tel:${r.phone}`} title={`Call ${r.phone}`} aria-label={`Call ${r.full_name}`}><Phone /></a>
                        {can('communications.log') && <button className="btn ghost sm" title="Message (logged)" aria-label={`Message ${r.full_name}`}
                          onClick={() => actions.contact({ memberId: r.member_id, name: r.full_name, purpose: 'renewal', defaultTemplate: r.days_remaining < 0 ? 'membership_expired' : 'renewal_reminder' })}><MessageCircle /></button>}
                        {can('memberships.manage') && (
                          <Button size="sm" variant="primary" onClick={() => actions.sellMembership({ memberId: r.member_id, memberName: r.full_name, planId: r.plan_id })}>Renew</Button>
                        )}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      </Card>
    </div>
  );
}

const ACTIVITY_ICON: Record<string, { icon: ReactNode; cls: string }> = {
  payment: { icon: <IndianRupee />, cls: 'pay' },
  membership: { icon: <RefreshCw />, cls: 'ms' },
  member: { icon: <UserPlus />, cls: '' },
};

function ActivityFeed() {
  const { data } = useQuery({ queryKey: ['dash', 'activity'], queryFn: () => api.get<any[]>('/dashboard/activity'), refetchInterval: 30_000 });
  return (
    <Card title="Live activity" icon={<ActivityIcon />} actions={<Link className="btn ghost sm" to="/admin/audit">View all</Link>}>
      {!data ? <Skeleton h={300} /> : (
        <div className="feed" style={{ maxHeight: 420, overflowY: 'auto' }}>
          {data.map((a) => {
            const meta = a.action.includes('frozen') ? { icon: <Snowflake />, cls: 'warn' } : a.action.includes('voided') || a.action.includes('cancelled') ? { icon: <Ban />, cls: 'warn' } : ACTIVITY_ICON[a.entity_type] ?? { icon: <ActivityIcon />, cls: '' };
            return (
              <div className="feed-item" key={a.id}>
                <div className={`ic ${meta.cls}`}>{meta.icon}</div>
                <div><div className="txt">{a.summary}</div><div className="when">{relative(a.created_at)}{a.actor ? ` · ${a.actor}` : ''}</div></div>
              </div>
            );
          })}
        </div>
      )}
    </Card>
  );
}

function RecentPayments() {
  const navigate = useNavigate();
  const { data } = useQuery({ queryKey: ['dash', 'payments'], queryFn: () => api.get<Paged<any>>('/payments', { pageSize: 8 }) });
  return (
    <Card title="Recent payments" icon={<CreditCard />} bodyClass="" actions={<Link className="btn ghost sm" to="/payments">All payments</Link>}>
      <div className="table-wrap" style={{ marginTop: 8 }}>
        {!data ? <div style={{ padding: 20 }}><Skeleton h={240} /></div> : (
          <table className="tbl">
            <thead><tr><th>Member</th><th className="hide-sm">Invoice</th><th className="r">Amount</th><th>Method</th><th className="hide-sm">Collected by</th><th>When</th><th>Status</th></tr></thead>
            <tbody>
              {data.data.map((p) => (
                <tr key={p.id} className="clickable" onClick={() => navigate(`/invoices/${p.invoice_id}`)}>
                  <td><Person name={p.member_name} detail={SERVICE_LABEL[p.services?.split(',')[0]] ?? 'Service'} size="sm" /></td>
                  <td className="hide-sm muted num" style={{ whiteSpace: 'nowrap' }}>{p.invoice_number}</td>
                  <td className="r amount">{money(p.amount)}</td>
                  <td><Method method={p.method} /></td>
                  <td className="hide-sm muted">{p.collected_by_name}</td>
                  <td className="muted" style={{ whiteSpace: 'nowrap' }}>{relative(p.paid_at)}</td>
                  <td><StatusBadge status={p.invoice_status} /></td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </Card>
  );
}

function StaffPerformance() {
  const { data } = useQuery({ queryKey: ['dash', 'staff'], queryFn: () => api.get<any[]>('/dashboard/staff') });
  const max = Math.max(1, ...(data ?? []).map((s) => s.collected));
  return (
    <Card title="Team this month" icon={<Award />} sub="Collections and memberships sold">
      {!data ? <Skeleton h={240} /> : data.length === 0 ? <Empty title="No sales yet this month" /> : (
        <div className="stack" style={{ gap: 14 }}>
          {data.map((s) => (
            <div key={s.id} className="stack" style={{ gap: 6 }}>
              <div className="row between">
                <span className="person"><Avatar name={s.full_name} size="sm" /><span><span className="n">{s.full_name}</span> <span className="faint" style={{ fontSize: 12 }}>· {s.role_name}</span></span></span>
                <b className="num">{money(s.collected)}</b>
              </div>
              <div className="bar-track"><div style={{ width: `${(s.collected / max) * 100}%` }} /></div>
              <div className="row faint" style={{ fontSize: 12, gap: 14 }}>
                <span>{s.collections} collections</span><span>{s.new_sales} new</span><span>{s.renewals} renewals</span>
              </div>
            </div>
          ))}
        </div>
      )}
    </Card>
  );
}

function TodayCard() {
  const { data } = useQuery({ queryKey: ['dash', 'today'], queryFn: () => api.get<any>('/dashboard/today'), refetchInterval: 60_000 });
  const upcomingClasses = (data?.classes ?? []).filter((c: any) => c.status === 'scheduled' && Date.parse(c.ends_at) > Date.now());
  const upcomingAppts = (data?.appointments ?? []).filter((a: any) => a.status === 'scheduled');
  return (
    <Card title="Today at the gym" icon={<CalendarClock />} sub={data ? `${data.classes.length} classes · ${data.appointments.length} appointments` : undefined}
      actions={<Link className="btn ghost sm" to="/front-desk">Front desk</Link>}>
      {!data ? <Skeleton h={260} /> : (
        <div className="stack" style={{ gap: 6, maxHeight: 420, overflowY: 'auto' }}>
          {!upcomingClasses.length && !upcomingAppts.length && <Empty title="Nothing else scheduled today" />}
          {[...upcomingClasses.map((c: any) => ({ at: c.starts_at, kind: 'class', c })), ...upcomingAppts.map((a: any) => ({ at: a.starts_at, kind: 'appt', a }))]
            .sort((x, y) => x.at.localeCompare(y.at)).slice(0, 10).map((x: any) => x.kind === 'class' ? (
              <Link key={x.c.id} to={`/classes?session=${x.c.id}`} className="fu-row">
                <span className="num" style={{ width: 62, fontWeight: 800 }}>{timeLabel(x.c.starts_at)}</span>
                <div style={{ flex: 1, minWidth: 0 }}><b>{x.c.class_name}</b><div className="faint" style={{ fontSize: 12 }}>{x.c.trainer_name ?? '–'} · {x.c.booked}/{x.c.capacity} booked{x.c.waitlisted ? ` · ${x.c.waitlisted} waitlisted` : ''}</div></div>
                <span className="badge neutral">Class</span>
              </Link>
            ) : (
              <Link key={x.a.id} to="/appointments" className="fu-row">
                <span className="num" style={{ width: 62, fontWeight: 800 }}>{timeLabel(x.a.starts_at)}</span>
                <div style={{ flex: 1, minWidth: 0 }}><b>{x.a.client_name}</b><div className="faint" style={{ fontSize: 12 }}>{APPT_LABEL[x.a.type]}{x.a.staff_name ? ` · ${x.a.staff_name}` : ''}</div></div>
                <span className="badge accent">{x.a.type === 'pt' ? 'PT' : 'Appt'}</span>
              </Link>
            ))}
        </div>
      )}
    </Card>
  );
}

function SalesPipeline() {
  const navigate = useNavigate();
  const { data } = useQuery({ queryKey: ['dash', 'pipeline'], queryFn: () => api.get<any>('/dashboard/pipeline') });
  const open = data?.stages.filter((s: any) => !['won', 'lost'].includes(s.stage)) ?? [];
  const won = data?.stages.find((s: any) => s.stage === 'won');
  const lost = data?.stages.find((s: any) => s.stage === 'lost');
  const maxCount = Math.max(1, ...open.map((s: any) => s.count));
  const top = data?.funnel[0]?.reached || 1;
  return (
    <Card title="Sales pipeline" icon={<Contact />} sub="Open leads by stage · won and lost over the last 30 days"
      actions={<Link className="btn ghost sm" to="/leads">Open board</Link>}>
      {!data ? <Skeleton h={260} /> : (
        <div className="stack" style={{ gap: 16 }}>
          <div className="pipeline">
            {open.map((s: any) => (
              <button key={s.stage} className="pipe-stage" onClick={() => navigate('/leads')}>
                <div className="k">{STAGE_LABEL[s.stage]}</div>
                <div className="v">{s.count}</div>
                <div className="m">{s.value ? moneyShort(s.value) : '–'}</div>
                <div className="bar" style={{ background: STAGE_COLOR[s.stage], opacity: 0.35 + (s.count / maxCount) * 0.65 }} />
              </button>
            ))}
          </div>
          <div className="grid g-2" style={{ gap: 18 }}>
            <div className="stack" style={{ gap: 8 }}>
              <div className="section-label" style={{ marginTop: 0 }}>Conversion · leads from last 90 days</div>
              {data.funnel.map((f: any) => (
                <div key={f.stage} className="funnel-row">
                  <span className="muted">{f.label}</span>
                  <div className="track"><div style={{ width: `${(f.reached / top) * 100}%` }} /></div>
                  <span className="num" style={{ textAlign: 'right' }}><b>{number(f.reached)}</b> <span className="faint">{Math.round((f.reached / top) * 100)}%</span></span>
                </div>
              ))}
              <div className="faint" style={{ fontSize: 12 }}>{data.trials.booked} trials booked · {data.trials.booked ? Math.round((data.trials.won / data.trials.booked) * 100) : 0}% of trials converted</div>
            </div>
            <div className="stack" style={{ gap: 8 }}>
              <div className="section-label" style={{ marginTop: 0 }}>Top sources · 90 days</div>
              {data.sources.map((s: any) => (
                <div key={s.source} className="row between" style={{ fontSize: 13 }}>
                  <span>{s.source}</span>
                  <span className="num"><b>{s.leads}</b> <span className="faint">leads · {s.leads ? Math.round((s.won / s.leads) * 100) : 0}% won</span></span>
                </div>
              ))}
              <div className="row" style={{ gap: 8, marginTop: 4 }}>
                <span className="badge success"><CheckCircle2 />{won?.count ?? 0} won · {moneyShort(won?.value ?? 0)}</span>
                <span className="badge neutral"><XCircle />{lost?.count ?? 0} lost</span>
              </div>
            </div>
          </div>
        </div>
      )}
    </Card>
  );
}

function MyFollowUps() {
  const { can } = useAuth();
  const [completing, setCompleting] = useState<any>(null);
  const actions = useActions();
  const { data: summary } = useQuery({ queryKey: ['fu-summary', 'me'], queryFn: () => api.get<any>('/follow-ups/summary', { assignedTo: 'me' }) });
  const { data: overdue } = useQuery({ queryKey: ['follow-ups', 'overdue', 'me', 1], queryFn: () => api.get<Paged<any>>('/follow-ups', { bucket: 'overdue', assignedTo: 'me', pageSize: 5 }) });
  const { data: today } = useQuery({ queryKey: ['follow-ups', 'today', 'me', 1], queryFn: () => api.get<Paged<any>>('/follow-ups', { bucket: 'today', assignedTo: 'me', pageSize: 6 }) });
  const rows = [...(overdue?.data ?? []), ...(today?.data ?? [])].slice(0, 7);
  return (
    <Card title="My follow-ups" icon={<PhoneCall />} actions={<Link className="btn ghost sm" to="/follow-ups">All</Link>}>
      <div className="stat-strip" style={{ marginBottom: 12 }}>
        <div><div className="k">Overdue</div><div className="v" style={{ color: summary?.overdue ? 'var(--danger)' : undefined }}>{summary?.overdue ?? '–'}</div></div>
        <div><div className="k">Today</div><div className="v">{summary?.today ?? '–'}</div></div>
        <div><div className="k">Done today</div><div className="v">{summary?.done_today ?? '–'}</div></div>
      </div>
      {!overdue || !today ? <Skeleton h={200} /> : !rows.length ? <Empty icon={<CheckCircle2 size={20} />} title="All clear">Nothing due today.</Empty> : (
        <div className="stack" style={{ gap: 6, maxHeight: 330, overflowY: 'auto' }}>
          {rows.map((f) => (
            <FollowUpRow key={f.id} f={f} compact
              onComplete={can('followups.manage') ? () => setCompleting(f) : undefined}
              onContact={can('communications.log') ? () => actions.contact({ leadId: f.lead_id ?? undefined, memberId: f.member_id ?? undefined, name: f.subject_name, purpose: f.purpose, defaultTemplate: f.purpose === 'renewal' ? 'renewal_reminder' : f.lead_id ? 'lead_follow_up' : undefined }) : undefined} />
          ))}
        </div>
      )}
      {completing && <CompleteFollowUpDialog followUp={completing} onClose={() => setCompleting(null)} />}
    </Card>
  );
}

export function Dashboard() {
  const { me, can } = useAuth();
  // Revenue, collections and team performance are for the owner only.
  const finance = can('finance.insights');
  const hour = new Date().getHours();
  const greet = hour < 12 ? 'Good morning' : hour < 17 ? 'Good afternoon' : 'Good evening';
  return (
    <div className="page">
      <div className="page-head">
        <div>
          <h1>{greet}, {me?.full_name.split(' ')[0]}</h1>
          <div className="sub">{date(new Date().toISOString(), { weekday: 'long', day: 'numeric', month: 'long' })} · Here’s what’s happening and what needs you today.</div>
        </div>
        <div className="actions"><Link to="/members?status=expiring_soon" className="btn"><CalendarClock />Expiring soon</Link>{finance && <Link to="/invoices?status=outstanding" className="btn"><TrendingUp />Collections</Link>}</div>
      </div>
      <KpiRow />
      <QuickActions />
      {finance ? <div className="grid g-dash-1"><RevenueOverview /><MembershipHealth /></div> : <div className="grid g-dash-2"><MembershipHealth /><Attention /></div>}
      {can('attendance.read') && <div className="grid g-dash-1"><AttendanceAnalytics compact /><TodayCard /></div>}
      {(can('leads.read') || can('followups.manage')) && (
        <div className="grid g-dash-1">{can('leads.read') ? <SalesPipeline /> : <div />}{can('followups.manage') && <MyFollowUps />}</div>
      )}
      {finance ? (
        <>
          <div className="grid g-dash-3"><Attention /><ActivityFeed /></div>
          <div className="grid g-dash-2"><RecentPayments /><StaffPerformance /></div>
        </>
      ) : <ActivityFeed />}
    </div>
  );
}
