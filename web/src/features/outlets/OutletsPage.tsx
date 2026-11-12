import { useEffect, useState, type FormEvent } from 'react';
import { useSearchParams } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Ban, CheckCircle2, Coffee, IndianRupee, Pencil, Plus, Receipt, Scissors, Search, Store, TrendingUp, Users } from 'lucide-react';
import { api, ApiError, type Paged } from '../../lib/api';
import { useAuth } from '../../lib/auth';
import { useDebounced, useToast } from '../../lib/ui';
import { dateShort, dateTime, money, number } from '../../lib/format';
import { Alert, Button, Card, Dialog, Empty, Field, Pagination, Person, Segmented, Skeleton, StatusBadge, Tabs, Trend } from '../../components/ui';
import { StackedArea } from '../../components/charts';

interface Outlet { id: string; name: string; kind: 'cafe' | 'salon' | 'other'; discount_pct: number; is_active: boolean; branch_id: string; branch_name: string; bills_today: number }
interface Eligibility {
  memberId: string; name: string; memberCode: string; phone: string | null; branchName: string; status: string; planName: string | null; endDate: string | null;
  fee: number; saved: number; remaining: number; eligible: boolean; reason: string | null;
}
interface Quote { gross: number; pct: number; discount: number; net: number; capped: boolean }

const KIND_ICON = { cafe: <Coffee />, salon: <Scissors />, other: <Store /> };
const KIND_LABEL = { cafe: 'Café', salon: 'Salon', other: 'Other' };

/** How much of the member's savings allowance (= what they paid) has been used. */
function CapMeter({ saved, fee }: { saved: number; fee: number }) {
  const pct = fee > 0 ? Math.min(100, (saved / fee) * 100) : 0;
  const color = pct >= 100 ? 'var(--danger)' : pct >= 75 ? 'var(--warning)' : 'var(--gold-2)';
  return (
    <div className="stack" style={{ gap: 6 }}>
      <div style={{ height: 8, borderRadius: 99, background: 'var(--surface-3)', overflow: 'hidden' }}>
        <div style={{ width: `${pct}%`, height: '100%', background: color, borderRadius: 99, transition: 'width .3s' }} />
      </div>
      <div className="row between faint" style={{ fontSize: 12 }}>
        <span><b style={{ color: 'var(--text)' }}>{money(saved)}</b> saved of {money(fee)}</span>
        <span>{money(Math.max(0, fee - saved))} left</span>
      </div>
    </div>
  );
}

// ----------------------------------------------------------------- counter --

function Counter({ outlets }: { outlets: Outlet[] }) {
  const toast = useToast();
  const qc = useQueryClient();
  const active = outlets.filter((o) => o.is_active);
  const [outletId, setOutletId] = useState(() => {
    try { return localStorage.getItem('lyft.counter.outlet') ?? ''; } catch { return ''; }
  });
  const outlet = active.find((o) => o.id === outletId) ?? active[0];
  useEffect(() => { try { if (outlet) localStorage.setItem('lyft.counter.outlet', outlet.id); } catch { /* ignore */ } }, [outlet]);

  const [q, setQ] = useState('');
  const term = useDebounced(q.trim());
  const [member, setMember] = useState<Eligibility | null>(null);
  const [gross, setGross] = useState<number | ''>('');
  const [reference, setReference] = useState('');
  const [error, setError] = useState('');

  const { data: matches, isFetching } = useQuery({
    queryKey: ['outlet-lookup', term, outlet?.id],
    queryFn: () => api.get<Eligibility[]>('/outlets/lookup', { q: term, outletId: outlet?.id }),
    enabled: term.length >= 2 && !member && !!outlet,
  });
  const amount = Number(gross) || 0;
  const { data: preview } = useQuery({
    queryKey: ['outlet-quote', outlet?.id, member?.memberId, amount],
    queryFn: () => api.post<{ eligibility: Eligibility; quote: Quote | null }>(`/outlets/${outlet!.id}/quote`, { memberId: member!.memberId, gross: amount }),
    enabled: !!outlet && !!member && amount > 0,
  });

  const reset = () => { setMember(null); setQ(''); setGross(''); setReference(''); setError(''); };
  const record = useMutation({
    mutationFn: () => api.post<any>(`/outlets/${outlet!.id}/bills`, { memberId: member!.memberId, gross: amount, reference: reference || null }),
    onSuccess: (b) => {
      toast('success', `${b.member_name} saved ${money(b.discount)} · collect ${money(b.net)}`);
      qc.invalidateQueries({ queryKey: ['outlets'] });
      qc.invalidateQueries({ queryKey: ['outlet-bills'] });
      qc.invalidateQueries({ queryKey: ['outlet-summary'] });
      reset();
    },
    onError: (e) => setError(e instanceof ApiError ? e.message : 'Could not record the bill'),
  });

  if (!active.length) return <Card><Empty icon={<Store />} title="No café or salon set up">Ask the owner to add the café and salon under Outlets.</Empty></Card>;

  const quote = preview?.quote;
  const elig = preview?.eligibility ?? member;
  const submit = (e: FormEvent) => { e.preventDefault(); if (quote) record.mutate(); };

  return (
    <div className="grid g-dash-2">
      <Card title="Member bill" icon={<Receipt />} sub="Find the member, enter the bill, collect what's shown. The discount is worked out for you.">
        <form className="form" onSubmit={submit}>
          {active.length > 1 && (
            <Field label="Counter">
              <Segmented value={outlet!.id} onChange={(v) => { setOutletId(v); reset(); }} options={active.map((o) => ({ value: o.id, label: `${o.name} · ${o.discount_pct}%` }))} />
            </Field>
          )}
          {error && <Alert>{error}</Alert>}
          {!member ? (
            <Field label="Member" hint="Member ID from their pass, phone number or name">
              <div className="search-box"><Search /><input autoFocus value={q} onChange={(e) => setQ(e.target.value)} placeholder="M10234, 98xxxxxx21 or name" /></div>
            </Field>
          ) : (
            <div className="card" style={{ padding: 14, background: 'var(--surface-2)' }}>
              <div className="row between">
                <Person name={member.name} detail={`${member.memberCode} · ${member.planName ?? 'No plan'}`} />
                <Button type="button" size="sm" variant="ghost" onClick={reset}>Change</Button>
              </div>
              <div style={{ marginTop: 12 }}>
                {elig!.eligible ? <CapMeter saved={elig!.saved} fee={elig!.fee} /> : <Alert tone="warning">No member discount: {elig!.reason}</Alert>}
              </div>
            </div>
          )}
          {!member && term.length >= 2 && (
            <div className="stack" style={{ gap: 6 }}>
              {isFetching && !matches ? <Skeleton h={48} /> : !matches?.length ? <div className="faint">No member found.</div> : matches.map((m) => (
                <button type="button" key={m.memberId} className="health-row" style={{ justifyContent: 'space-between' }} onClick={() => { setMember(m); setError(''); }}>
                  <Person name={m.name} detail={`${m.memberCode} · ${m.branchName}${m.phone ? ` · ${m.phone}` : ''}`} size="sm" />
                  {m.eligible ? <span className="badge success"><CheckCircle2 />{money(m.remaining)} left</span> : <span className="badge neutral">{m.reason}</span>}
                </button>
              ))}
            </div>
          )}
          {member && elig?.eligible && (
            <>
              <div className="grid g-2">
                <Field label="Bill amount (₹)"><input className="input num" type="number" inputMode="decimal" min={1} step="0.01" autoFocus value={gross} onChange={(e) => setGross(e.target.value === '' ? '' : Number(e.target.value))} /></Field>
                <Field label="Bill no." hint="Optional · from your till"><input className="input" value={reference} onChange={(e) => setReference(e.target.value)} /></Field>
              </div>
              {quote && (
                <div className="stat-strip">
                  <div><div className="k">Bill</div><div className="v">{money(quote.gross, true)}</div></div>
                  <div><div className="k">Member saves</div><div className="v" style={{ color: 'var(--success)' }}>− {money(quote.discount, true)}</div></div>
                  <div><div className="k">Collect</div><div className="v gold-text">{money(quote.net, true)}</div></div>
                </div>
              )}
              {quote?.capped && <Alert tone="warning">Savings cap reached on this bill — only {money(quote.discount, true)} off instead of {quote.pct}%.</Alert>}
              <Button variant="primary" size="lg" className="block" type="submit" disabled={!quote} loading={record.isPending}>Record bill{quote ? ` · collect ${money(quote.net, true)}` : ''}</Button>
            </>
          )}
        </form>
      </Card>
      <Card title="How it works" icon={<IndianRupee />}>
        <div className="stack" style={{ gap: 10, fontSize: 13.5 }}>
          <div>Members with an <b>active membership</b> at {outlet!.branch_name} get <b>{outlet!.discount_pct}% off</b> at {outlet!.name}.</div>
          <div>Their total savings are capped at <b>what they paid for their membership</b> — an annual member who paid ₹20,000 can save up to ₹20,000. When a bill would cross the cap, only the remainder comes off.</div>
          <div className="faint">Expired, frozen or unpaid memberships get no discount. Bills can only be voided by the owner.</div>
          <div className="stat-strip" style={{ marginTop: 6, gridTemplateColumns: `repeat(${active.length}, minmax(0, 1fr))` }}>{active.map((o) => <div key={o.id}><div className="k">{o.name}</div><div className="v">{number(o.bills_today)}</div><div className="faint" style={{ fontSize: 12 }}>bills today</div></div>)}</div>
        </div>
      </Card>
    </div>
  );
}

// ------------------------------------------------------------------ report --

interface Summary {
  days: number;
  totals: { bills: number; members: number; capped: number; gross: number; discount: number; net: number; grossChange: number; discountChange: number };
  byOutlet: { id: string; name: string; kind: 'cafe' | 'salon' | 'other'; discount_pct: number; bills: number; members: number; gross: number; discount: number; net: number }[];
  series: { date: string; kind: string; gross: number; discount: number }[];
  nearCap: { member_id: string; full_name: string; member_code: string; plan_name: string; end_date: string; fee: number; saved: number }[];
  topSavers: { member_id: string; full_name: string; member_code: string; bills: number; gross: number; discount: number }[];
}

function Report() {
  const [days, setDays] = useState(30);
  const { data } = useQuery({ queryKey: ['outlet-summary', days], queryFn: () => api.get<Summary>('/outlets/summary', { days }) });
  const chart = (() => {
    if (!data) return [];
    const byDate = new Map<string, Record<string, number | string>>();
    for (const s of data.series) {
      const row = byDate.get(s.date) ?? { date: s.date, cafe: 0, salon: 0, other: 0 };
      row[s.kind] = s.gross;
      byDate.set(s.date, row);
    }
    return [...byDate.values()];
  })();
  return (
    <div className="stack">
      <div className="row between wrap">
        <div className="faint">Sales through the café and salon by members, and what they saved.</div>
        <Segmented value={days} onChange={setDays} options={[{ value: 7, label: '7 days' }, { value: 30, label: '30 days' }, { value: 90, label: '90 days' }, { value: 365, label: '1 year' }]} />
      </div>
      {!data ? <Skeleton h={120} /> : (
        <div className="kpi-row" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))' }}>
          <div className="card kpi hero"><div className="label"><TrendingUp />Member sales</div><div className="value">{money(data.totals.gross)}</div><div className="meta"><div className="stack" style={{ gap: 4 }}><Trend value={data.totals.grossChange} /><span className="compare">vs previous {days} days</span></div></div></div>
          <div className="card kpi"><div className="label"><IndianRupee />Members saved</div><div className="value">{money(data.totals.discount)}</div><div className="meta"><div className="stack" style={{ gap: 4 }}><Trend value={data.totals.discountChange} /><span className="compare">{data.totals.gross ? Math.round((data.totals.discount / data.totals.gross) * 100) : 0}% of sales</span></div></div></div>
          <div className="card kpi"><div className="label"><Receipt />Collected</div><div className="value">{money(data.totals.net)}</div><div className="meta"><span className="compare">{number(data.totals.bills)} bills{data.totals.capped ? ` · ${data.totals.capped} hit the cap` : ''}</span></div></div>
          <div className="card kpi"><div className="label"><Users />Members using it</div><div className="value">{number(data.totals.members)}</div><div className="meta"><span className="compare">{data.totals.members ? money(data.totals.gross / data.totals.members) : '—'} spent each</span></div></div>
        </div>
      )}
      <div className="grid g-dash-1">
        <Card title="Daily member sales" icon={<TrendingUp />}>
          {!data ? <Skeleton h={260} /> : (
            <StackedArea data={chart} series={[{ key: 'cafe', label: 'Café', color: 'var(--gold-2)' }, { key: 'salon', label: 'Salon', color: 'var(--series-4)' }]}
              xLabel={(r) => dateShort(String(r.date))} yFormat={(n) => money(n)} valueFormat={(n) => money(n)} tooltipTitle={(r) => dateShort(String(r.date))} />
          )}
        </Card>
        <Card title="By outlet" icon={<Store />}>
          {!data ? <Skeleton h={260} /> : (
            <div className="stack" style={{ gap: 14 }}>
              {data.byOutlet.map((o) => (
                <div key={o.id} className="stack" style={{ gap: 6 }}>
                  <div className="row between"><b className="row" style={{ gap: 8 }}>{KIND_ICON[o.kind]}{o.name}</b><span className="faint">{o.discount_pct}% off</span></div>
                  <div className="stat-strip">
                    <div><div className="k">Sales</div><div className="v" style={{ fontSize: 15 }}>{money(o.gross)}</div></div>
                    <div><div className="k">Saved</div><div className="v" style={{ fontSize: 15, color: 'var(--success)' }}>{money(o.discount)}</div></div>
                    <div><div className="k">Bills</div><div className="v" style={{ fontSize: 15 }}>{number(o.bills)}</div></div>
                  </div>
                </div>
              ))}
            </div>
          )}
        </Card>
      </div>
      <div className="grid g-2">
        <Card title="Close to their cap" icon={<IndianRupee />} sub="Active members who have used 75% or more of their savings allowance">
          {!data ? <Skeleton h={200} /> : !data.nearCap.length ? <Empty title="Nobody is close yet" /> : (
            <div className="stack" style={{ gap: 14 }}>{data.nearCap.map((m) => (
              <div key={m.member_id} className="stack" style={{ gap: 6 }}>
                <Person name={m.full_name} detail={`${m.member_code} · ${m.plan_name} · ends ${dateShort(m.end_date)}`} size="sm" />
                <CapMeter saved={m.saved} fee={m.fee} />
              </div>
            ))}</div>
          )}
        </Card>
        <Card title="Top savers" icon={<Users />} sub={`Last ${days} days`}>
          {!data ? <Skeleton h={200} /> : !data.topSavers.length ? <Empty title="No bills yet" /> : (
            <table className="tbl"><thead><tr><th>Member</th><th className="r">Bills</th><th className="r">Spent</th><th className="r">Saved</th></tr></thead>
              <tbody>{data.topSavers.map((m) => (
                <tr key={m.member_id}><td><Person name={m.full_name} detail={m.member_code} size="sm" /></td><td className="r num">{m.bills}</td><td className="r amount">{money(m.gross)}</td><td className="r amount" style={{ color: 'var(--success)' }}>{money(m.discount)}</td></tr>
              ))}</tbody></table>
          )}
        </Card>
      </div>
      <Bills />
    </div>
  );
}

function VoidBill({ bill, onClose }: { bill: any; onClose: () => void }) {
  const qc = useQueryClient();
  const [reason, setReason] = useState('');
  const [error, setError] = useState('');
  const m = useMutation({
    mutationFn: () => api.post(`/outlets/bills/${bill.id}/void`, { reason }),
    onSuccess: () => { qc.invalidateQueries({ queryKey: ['outlet-bills'] }); qc.invalidateQueries({ queryKey: ['outlet-summary'] }); onClose(); },
    onError: (e) => setError(e instanceof ApiError ? e.message : 'Failed'),
  });
  return (
    <Dialog open onClose={onClose} title={`Void ${bill.bill_number}?`} sub={`${bill.member_name} · ${money(bill.gross, true)} bill, ${money(bill.discount, true)} saved. The saving goes back to their allowance; the record stays in the audit trail.`}
      footer={<><Button onClick={onClose}>Cancel</Button><Button variant="danger" disabled={reason.trim().length < 3} loading={m.isPending} onClick={() => m.mutate()}>Void bill</Button></>}>
      <div className="form">{error && <Alert>{error}</Alert>}<Field label="Reason"><input className="input" autoFocus value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Entered twice, wrong member…" /></Field></div>
    </Dialog>
  );
}

function Bills() {
  const { can } = useAuth();
  const [page, setPage] = useState(1);
  const [status, setStatus] = useState<'recorded' | 'void' | ''>('recorded');
  const [voiding, setVoiding] = useState<any>(null);
  const { data } = useQuery({
    queryKey: ['outlet-bills', page, status],
    queryFn: () => api.get<Paged<any>>('/outlets/bills', { page, pageSize: 20, status: status || undefined }),
  });
  return (
    <section className="card">
      <div className="toolbar">
        <h3 style={{ margin: 0 }}>Bills</h3>
        <div className="chips">{([['recorded', 'Recorded'], ['void', 'Voided'], ['', 'All']] as const).map(([k, l]) => <button key={k} className={`chip ${status === k ? 'on' : ''}`} onClick={() => { setStatus(k); setPage(1); }}>{l}</button>)}</div>
      </div>
      <div className="table-wrap">
        {!data ? <div style={{ padding: 20 }}><Skeleton h={240} /></div> : !data.data.length ? <Empty title="No bills" /> : (
          <table className="tbl">
            <thead><tr><th>When</th><th>Member</th><th>Outlet</th><th className="r">Bill</th><th className="r">Saved</th><th className="r">Collected</th><th /></tr></thead>
            <tbody>{data.data.map((b) => (
              <tr key={b.id} className={b.status === 'void' ? 'void' : ''}>
                <td className="muted" style={{ whiteSpace: 'nowrap' }}>{dateTime(b.created_at)}<div className="faint" style={{ fontSize: 12 }}>{b.bill_number}{b.reference ? ` · ${b.reference}` : ''}</div></td>
                <td><b>{b.member_name}</b><div className="faint" style={{ fontSize: 12 }}>{b.member_code}</div></td>
                <td className="muted">{b.outlet_name}</td>
                <td className="r amount">{money(b.gross, true)}</td>
                <td className="r amount" style={{ color: 'var(--success)' }}>{money(b.discount, true)}{b.capped && <div className="faint" style={{ fontSize: 11 }}>capped</div>}</td>
                <td className="r amount">{money(b.net, true)}</td>
                <td>{b.status === 'void' ? <StatusBadge status="void" /> : can('outlets.manage') && <Button size="sm" variant="ghost" icon={<Ban />} aria-label="Void bill" onClick={() => setVoiding(b)} />}</td>
              </tr>
            ))}</tbody>
          </table>
        )}
      </div>
      {data && <Pagination page={page} totalPages={data.pagination.totalPages} total={data.pagination.total} onPage={setPage} />}
      {voiding && <VoidBill bill={voiding} onClose={() => setVoiding(null)} />}
    </section>
  );
}

// ----------------------------------------------------------------- outlets --

function OutletDialog({ outlet, onClose }: { outlet: Outlet | null; onClose: () => void }) {
  const { me } = useAuth();
  const qc = useQueryClient();
  const [f, setF] = useState({
    name: outlet?.name ?? '', kind: outlet?.kind ?? 'cafe', discountPct: outlet?.discount_pct ?? 20,
    branchId: outlet?.branch_id ?? me?.branches[0]?.id ?? '', isActive: outlet?.is_active ?? true,
  });
  const [error, setError] = useState('');
  const m = useMutation({
    mutationFn: () => (outlet ? api.put(`/outlets/${outlet.id}`, f) : api.post('/outlets', f)),
    onSuccess: () => { qc.invalidateQueries({ queryKey: ['outlets'] }); qc.invalidateQueries({ queryKey: ['outlet-summary'] }); onClose(); },
    onError: (e) => setError(e instanceof ApiError ? e.message : 'Failed'),
  });
  return (
    <Dialog open onClose={onClose} title={outlet ? `Edit ${outlet.name}` : 'Add an outlet'}
      footer={<><Button onClick={onClose}>Cancel</Button><Button variant="primary" loading={m.isPending} disabled={f.name.trim().length < 2 || !f.branchId} onClick={() => m.mutate()}>Save</Button></>}>
      <div className="form">
        {error && <Alert>{error}</Alert>}
        <Field label="Name"><input className="input" value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} placeholder="LYFT Café" /></Field>
        <div className="grid g-2">
          <Field label="Type"><select className="select" value={f.kind} onChange={(e) => setF({ ...f, kind: e.target.value as Outlet['kind'] })}><option value="cafe">Café</option><option value="salon">Salon</option><option value="other">Other</option></select></Field>
          <Field label="Member discount (%)" hint="Changes apply to new bills only"><input className="input num" type="number" min={0} max={100} step="0.5" value={f.discountPct} onChange={(e) => setF({ ...f, discountPct: Number(e.target.value) })} /></Field>
        </div>
        <Field label="Branch" hint="Members of this branch get the discount"><select className="select" value={f.branchId} onChange={(e) => setF({ ...f, branchId: e.target.value })}>{me?.branches.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}</select></Field>
        <label className="check"><input type="checkbox" checked={f.isActive} onChange={(e) => setF({ ...f, isActive: e.target.checked })} /> Taking member bills</label>
      </div>
    </Dialog>
  );
}

function OutletSettings({ outlets }: { outlets: Outlet[] }) {
  const [editing, setEditing] = useState<Outlet | null | 'new'>(null);
  return (
    <Card title="Outlets" icon={<Store />} sub="The partner counters where members get their discount" actions={<Button size="sm" icon={<Plus />} onClick={() => setEditing('new')}>Add outlet</Button>}>
      {!outlets.length ? <Empty title="No outlets yet" /> : (
        <table className="tbl"><thead><tr><th>Outlet</th><th>Type</th><th>Branch</th><th className="r">Discount</th><th>Status</th><th /></tr></thead>
          <tbody>{outlets.map((o) => (
            <tr key={o.id}>
              <td><b className="row" style={{ gap: 8 }}>{KIND_ICON[o.kind]}{o.name}</b></td><td className="muted">{KIND_LABEL[o.kind]}</td><td className="muted">{o.branch_name}</td>
              <td className="r num">{o.discount_pct}%</td><td>{o.is_active ? <span className="badge success">On</span> : <span className="badge neutral">Off</span>}</td>
              <td><Button size="sm" variant="ghost" icon={<Pencil />} aria-label={`Edit ${o.name}`} onClick={() => setEditing(o)} /></td>
            </tr>
          ))}</tbody></table>
      )}
      {editing && <OutletDialog outlet={editing === 'new' ? null : editing} onClose={() => setEditing(null)} />}
    </Card>
  );
}

export function OutletsPage() {
  const { can } = useAuth();
  const [params, setParams] = useSearchParams();
  const tabs = [
    { key: 'counter' as const, label: 'Counter' },
    ...(can('outlets.read') ? [{ key: 'report' as const, label: 'Sales & savings' }] : []),
    ...(can('outlets.manage') ? [{ key: 'outlets' as const, label: 'Outlets' }] : []),
  ];
  const requested = params.get('tab');
  const tab = tabs.find((t) => t.key === requested)?.key ?? 'counter';
  const { data: outlets } = useQuery({ queryKey: ['outlets'], queryFn: () => api.get<Outlet[]>('/outlets') });
  return (
    <div className="page">
      <div className="page-head">
        <div><h1>Café &amp; Salon</h1><div className="sub">Member discounts at LYFT Café and Toni &amp; Guy — bills, savings and each member's allowance.</div></div>
      </div>
      {tabs.length > 1 && <Tabs value={tab} onChange={(t) => setParams(t === 'counter' ? {} : { tab: t })} tabs={tabs} />}
      {!outlets ? <Skeleton h={320} /> : (
        <>
          {tab === 'counter' && <Counter outlets={outlets} />}
          {tab === 'report' && <Report />}
          {tab === 'outlets' && <OutletSettings outlets={outlets} />}
        </>
      )}
    </div>
  );
}
