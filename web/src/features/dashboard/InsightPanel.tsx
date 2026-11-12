import { useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { createPortal } from 'react-dom';
import { useQuery } from '@tanstack/react-query';
import { ArrowRight, ArrowDownRight, ArrowUpRight, Contact, IndianRupee, RefreshCw, ScanLine, Users, X } from 'lucide-react';
import { api } from '../../lib/api';
import { date, money, moneyShort, number } from '../../lib/format';
import { Skeleton } from '../../components/ui';

export type InsightKind = 'active' | 'revenue' | 'leads' | 'renewals' | 'checkins';
type Format = 'number' | 'money' | 'percent' | 'minutes';
interface Point { key: string; value: number; compare?: number }
interface Insight {
  kind: InsightKind; title: string; value: number; format?: Format; change?: number; changeLabel?: string;
  stats: { label: string; value: number; format?: Format; sub?: string; tone?: 'down' }[];
  trend: { title: string; format: Format; type?: 'bars' | 'compare'; points: Point[] };
  trend2?: { title: string; format: Format; points: Point[] };
  breakdowns: { title: string; format: Format; funnel?: boolean; items: { label: string; value: number; sub?: string }[] }[];
  table?: { title: string; rows: { id: string; name: string; sub: string; date: string; days: number; amount: number | null }[] };
  note?: string;
  link: { to: string; label: string };
}

const ICON: Record<InsightKind, ReactNode> = { active: <Users />, revenue: <IndianRupee />, leads: <Contact />, renewals: <RefreshCw />, checkins: <ScanLine /> };

const fmt = (v: number, f: Format = 'number', short = false) =>
  f === 'money' ? (short ? moneyShort(v) : money(v)) : f === 'percent' ? `${v}%` : f === 'minutes' ? (v >= 60 ? `${Math.floor(v / 60)}h ${v % 60}m` : `${v} min`) : number(v);

/** Whole part first, the rest set back: "₹12" + ".52L". */
function Big({ text }: { text: string }) {
  const m = text.match(/^(.*?\d)([.,]\d+)(.*)$/);
  return m ? <>{m[1]}<span className="num-dim">{m[2]}</span>{m[3]}</> : <>{text}</>;
}

function useWidth() {
  const ref = useRef<HTMLDivElement>(null);
  const [w, setW] = useState(560);
  useLayoutEffect(() => {
    if (!ref.current) return;
    const ro = new ResizeObserver(([e]) => setW(Math.max(200, Math.floor(e.contentRect.width))));
    ro.observe(ref.current);
    return () => ro.disconnect();
  }, []);
  return [ref, w] as const;
}

const keyLabel = (k: string) => (/^\d{4}-\d{2}-\d{2}/.test(k) ? date(k, { day: 'numeric', month: 'short' }) : k);

// ----------------------------------------------------------------- charts --

/** Smooth area with a soft gradient, an end marker and a hover readout. */
function AreaTrend({ points, format, height = 200 }: { points: Point[]; format: Format; height?: number }) {
  const [ref, width] = useWidth();
  const id = useId().replace(/:/g, '');
  const [hover, setHover] = useState<number | null>(null);
  const pad = { t: 16, r: 14, b: 26, l: 8 };
  const w = width - pad.l - pad.r, h = height - pad.t - pad.b;
  const vals = points.map((p) => p.value);
  const max = Math.max(...vals, 1), min = Math.min(...vals, 0);
  const lo = min - (max - min) * 0.15 < 0 ? 0 : min - (max - min) * 0.15;
  const x = (i: number) => pad.l + (points.length < 2 ? w / 2 : (i / (points.length - 1)) * w);
  const y = (v: number) => pad.t + h - ((v - lo) / Math.max(1, max - lo)) * h;
  // Catmull-Rom through the points, as cubic Béziers, for a smooth line.
  const xy = points.map((p, i) => [x(i), y(p.value)] as const);
  const d = xy.map(([px, py], i) => {
    if (i === 0) return `M${px},${py}`;
    const p0 = xy[i - 2] ?? xy[i - 1], p1 = xy[i - 1], p2 = xy[i], p3 = xy[i + 1] ?? xy[i];
    return `C${p1[0] + (p2[0] - p0[0]) / 6},${p1[1] + (p2[1] - p0[1]) / 6} ${p2[0] - (p3[0] - p1[0]) / 6},${p2[1] - (p3[1] - p1[1]) / 6} ${p2[0]},${p2[1]}`;
  }).join(' ');
  const every = Math.max(1, Math.ceil(points.length / 6));
  const last = points.length - 1;
  return (
    <div className="chart" ref={ref} onMouseLeave={() => setHover(null)}
      onMouseMove={(e) => { const r = e.currentTarget.getBoundingClientRect(); setHover(Math.max(0, Math.min(last, Math.round(((e.clientX - r.left - pad.l) / w) * last)))); }}>
      <svg width={width} height={height} role="img" aria-label="Trend">
        <defs>
          <linearGradient id={`a-${id}`} x1="0" y1="0" x2="0" y2="1"><stop offset="0" stopColor="var(--accent)" stopOpacity="0.38" /><stop offset="1" stopColor="var(--accent)" stopOpacity="0" /></linearGradient>
        </defs>
        {[0.25, 0.5, 0.75].map((t) => <line key={t} className="grid-line" x1={pad.l} x2={width - pad.r} y1={pad.t + h * t} y2={pad.t + h * t} />)}
        <path d={`${d} L${x(last)},${pad.t + h} L${x(0)},${pad.t + h} Z`} fill={`url(#a-${id})`} />
        <path d={d} fill="none" stroke="var(--accent)" strokeWidth={2.4} strokeLinecap="round" />
        <circle cx={x(last)} cy={y(points[last]?.value ?? 0)} r={9} fill="var(--accent)" opacity={0.18} />
        <circle cx={x(last)} cy={y(points[last]?.value ?? 0)} r={4.5} fill="var(--accent)" stroke="var(--surface-solid)" strokeWidth={2} />
        {hover !== null && <><line x1={x(hover)} x2={x(hover)} y1={pad.t} y2={pad.t + h} stroke="var(--border-strong)" strokeDasharray="3 4" /><circle cx={x(hover)} cy={y(points[hover].value)} r={4} fill="var(--text)" /></>}
        <g className="axis">{points.map((p, i) => (i % every === 0 || i === last ? <text key={p.key} x={x(i)} y={height - 6} textAnchor={i === 0 ? 'start' : i === last ? 'end' : 'middle'}>{keyLabel(p.key)}</text> : null))}</g>
      </svg>
      {hover !== null && (
        <div className="tooltip" style={{ left: Math.min(Math.max(x(hover), 80), width - 80), top: Math.max(0, y(points[hover].value) - 58) }}>
          <div className="tt-title">{keyLabel(points[hover].key)}</div>
          <div className="tt-row"><b>{fmt(points[hover].value, format)}</b></div>
        </div>
      )}
    </div>
  );
}

/** Rounded bars in graded brass; "compare" draws a ghost bar for the usual value behind each one. */
function BarTrend({ points, format, compare, height = 200 }: { points: Point[]; format: Format; compare?: boolean; height?: number }) {
  const [ref, width] = useWidth();
  const id = useId().replace(/:/g, '');
  const [hover, setHover] = useState<number | null>(null);
  const pad = { t: 14, r: 6, b: 26, l: 6 };
  const w = width - pad.l - pad.r, h = height - pad.t - pad.b;
  const max = Math.max(1, ...points.map((p) => Math.max(p.value, p.compare ?? 0))) * 1.08;
  const slot = w / points.length;
  const bw = Math.max(4, Math.min(34, slot * 0.62));
  const every = Math.max(1, Math.ceil(points.length / Math.floor(w / 46)));
  const peak = points.reduce((m, p, i) => (p.value > points[m].value ? i : m), 0);
  return (
    <div className="chart" ref={ref}>
      <svg width={width} height={height} role="img" aria-label="Bars">
        <defs>
          <linearGradient id={`b-${id}`} x1="0" y1="0" x2="0" y2="1"><stop offset="0" stopColor="var(--mono-1)" /><stop offset="1" stopColor="var(--mono-4)" /></linearGradient>
        </defs>
        {[0.25, 0.5, 0.75].map((t) => <line key={t} className="grid-line" x1={pad.l} x2={width - pad.r} y1={pad.t + h * t} y2={pad.t + h * t} />)}
        {points.map((p, i) => {
          const cx = pad.l + slot * i + slot / 2;
          const bh = Math.max(p.value ? bw / 2 : 0, (p.value / max) * h);
          const gh = compare && p.compare ? Math.max(bw / 2, (p.compare / max) * h) : 0;
          const dim = hover !== null && hover !== i;
          return (
            <g key={p.key} onMouseEnter={() => setHover(i)} onMouseLeave={() => setHover(null)}>
              <rect x={cx - slot / 2} y={pad.t} width={slot} height={h} fill="transparent" />
              {gh > 0 && <rect x={cx - bw / 2} y={pad.t + h - gh} width={bw} height={gh} rx={bw / 2} fill="none" stroke="var(--border-strong)" strokeDasharray="3 3" />}
              {bh > 0 && <rect x={cx - bw / 2} y={pad.t + h - bh} width={bw} height={bh} rx={bw / 2} fill={`url(#b-${id})`} opacity={dim ? 0.35 : i === peak ? 1 : 0.82} />}
            </g>
          );
        })}
        <g className="axis">{points.map((p, i) => (i % every === 0 ? <text key={p.key} x={pad.l + slot * i + slot / 2} y={height - 6} textAnchor="middle">{keyLabel(p.key)}</text> : null))}</g>
      </svg>
      {hover !== null && (
        <div className="tooltip" style={{ left: Math.min(Math.max(pad.l + slot * hover + slot / 2, 80), width - 80), top: Math.max(0, pad.t + h - (points[hover].value / max) * h - 64) }}>
          <div className="tt-title">{keyLabel(points[hover].key)}</div>
          <div className="tt-row"><b>{fmt(points[hover].value, format)}</b></div>
          {compare && points[hover].compare !== undefined && <div className="tt-row faint">Usually {points[hover].compare}</div>}
        </div>
      )}
    </div>
  );
}

/** Ranked horizontal bars; the leader gets the strongest tone. */
function RankBars({ items, format, funnel }: { items: { label: string; value: number; sub?: string }[]; format: Format; funnel?: boolean }) {
  const total = items.reduce((s, i) => s + i.value, 0) || 1;
  const max = Math.max(1, ...items.map((i) => i.value));
  if (!items.length) return <div className="faint" style={{ fontSize: 13 }}>Nothing yet.</div>;
  return (
    <div className="rank">
      {items.map((it, i) => (
        <div key={it.label} className="rank-row">
          <div className="rank-head">
            <span>{it.label}{it.sub && <small> · {it.sub}</small>}</span>
            <b className="num">{fmt(it.value, format, true)}<small>{funnel ? '' : ` ${Math.round((it.value / total) * 100)}%`}</small></b>
          </div>
          <div className="rank-track"><i style={{ width: `${Math.max(2, (it.value / max) * 100)}%`, background: `var(--mono-${Math.min(6, i + 1)})`, marginLeft: funnel ? `${(1 - it.value / max) * 50}%` : 0 }} /></div>
        </div>
      ))}
    </div>
  );
}

// ------------------------------------------------------------------ panel --

export function InsightPanel({ kind, onClose }: { kind: InsightKind; onClose: () => void }) {
  const { data } = useQuery({ queryKey: ['insight', kind], queryFn: () => api.get<Insight>(`/dashboard/insights/${kind}`) });
  useLayoutEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);
  const up = (data?.change ?? 0) >= 0;
  return createPortal(
    <>
      <div className="overlay" onClick={onClose} />
      <aside className="insight" role="dialog" aria-modal="true" aria-label={data?.title ?? 'Details'}>
        <header className="insight-head">
          <span className="insight-eyebrow"><span className="ic">{ICON[kind]}</span>{data?.title ?? ' '}</span>
          <button className="icon-btn" onClick={onClose} aria-label="Close"><X /></button>
        </header>
        {!data ? <div className="insight-body"><Skeleton h={90} /><Skeleton h={70} /><Skeleton h={220} /><Skeleton h={160} /></div> : (
          <div className="insight-body">
            <section className="insight-hero">
              <div className="insight-value"><Big text={fmt(data.value, data.format, data.format === 'money')} /></div>
              {data.change !== undefined && (
                <div className={`insight-change ${up ? 'up' : 'down'}`}>{up ? <ArrowUpRight /> : <ArrowDownRight />}{Math.abs(data.change)}%<span>{data.changeLabel}</span></div>
              )}
            </section>

            <section className="insight-stats">
              {data.stats.map((s) => (
                <div key={s.label}>
                  <div className="k">{s.label}</div>
                  <div className={`v ${s.tone === 'down' && s.value ? 'warn' : ''}`}><Big text={fmt(s.value, s.format, true)} /></div>
                  {s.sub && <div className="s">{s.sub}</div>}
                </div>
              ))}
            </section>

            <section className="insight-card">
              <h4>{data.trend.title}</h4>
              {data.trend.type === 'bars' || data.trend.type === 'compare'
                ? <BarTrend points={data.trend.points} format={data.trend.format} compare={data.trend.type === 'compare'} />
                : <AreaTrend points={data.trend.points} format={data.trend.format} />}
              {data.note && <div className="insight-note">{data.note}</div>}
            </section>

            {data.trend2 && (
              <section className="insight-card">
                <h4>{data.trend2.title}</h4>
                <AreaTrend points={data.trend2.points} format={data.trend2.format} height={150} />
              </section>
            )}

            <div className={`insight-grid ${data.breakdowns.length === 1 ? 'one' : ''}`}>
              {data.breakdowns.map((b) => (
                <section key={b.title} className="insight-card">
                  <h4>{b.title}</h4>
                  <RankBars items={b.items} format={b.format} funnel={b.funnel} />
                </section>
              ))}
            </div>

            {data.table && (
              <section className="insight-card">
                <h4>{data.table.title}</h4>
                {!data.table.rows.length ? <div className="faint">Nobody due in the next 30 days.</div> : (
                  <div className="insight-list">
                    {data.table.rows.map((r) => (
                      <Link key={r.id} to={`/members/${r.id}`} className="insight-row" onClick={onClose}>
                        <span className={`days ${r.days <= 1 ? 'hot' : r.days <= 7 ? 'warm' : ''}`}>{r.days === 0 ? 'Today' : r.days === 1 ? '1 day' : `${r.days} days`}</span>
                        <span className="who"><b>{r.name}</b><small>{r.sub}</small></span>
                        <span className="when">{date(r.date, { day: 'numeric', month: 'short' })}{r.amount !== null && <small>{money(r.amount)}</small>}</span>
                      </Link>
                    ))}
                  </div>
                )}
              </section>
            )}

            <Link to={data.link.to} className="btn primary lg insight-link" onClick={onClose}>{data.link.label}<ArrowRight /></Link>
          </div>
        )}
      </aside>
    </>,
    document.body,
  );
}
