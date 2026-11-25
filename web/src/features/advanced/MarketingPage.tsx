import { useEffect, useState, type ReactNode } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowLeft, Bell, CalendarClock, CheckCheck, Copy, Eye, FlaskConical, IndianRupee, Mail, Megaphone, MessageCircle, MousePointerClick, Plus, Send, Smartphone, Target, Ticket, UserX, Users, X } from 'lucide-react';
import { api, ApiError, type Paged } from '../../lib/api';
import { useAuth } from '../../lib/auth';
import { useDebounced, useToast } from '../../lib/ui';
import { date, dateTime, money, number } from '../../lib/format';
import { Alert, Button, Card, Dialog, Empty, Field, Pagination, Person, Skeleton, Tabs } from '../../components/ui';
import { Bars } from '../../components/charts';

export const CAMPAIGN_TYPE: Record<string, string> = {
  membership_promotion: 'Membership promotion', renewal: 'Renewal', referral: 'Referral', festival_offer: 'Festival offer', birthday: 'Birthday', reactivation: 'Reactivation', lead: 'Lead nurture',
  invitation: 'Invitation to LYFT',
};
const STATUS_TONE: Record<string, string> = { draft: 'neutral', scheduled: 'info', sending: 'warning', sent: 'success', cancelled: 'danger' };
export const CHANNEL_META: Record<string, { label: string; icon: ReactNode }> = {
  whatsapp: { label: 'WhatsApp', icon: <MessageCircle size={14} /> }, sms: { label: 'SMS', icon: <Smartphone size={14} /> },
  email: { label: 'Email', icon: <Mail size={14} /> }, push: { label: 'App push', icon: <Bell size={14} /> },
};
const PLACEHOLDERS = ['first_name', 'plan', 'expiry_date', 'gym', 'branch', 'offer_code', 'offer_valid_until', 'referral_code', 'points'];
const PASS_PLACEHOLDERS = ['pass_code', 'pass_valid_until', 'pass_link'];
// what each value looks like for one member, in previews
const SAMPLE: Record<string, string> = {
  first_name: 'Priya', full_name: 'Priya Sharma', member_code: 'LG-0388', plan: 'Quarterly', expiry_date: '12 Oct 2025', gym: 'LYFT', branch: 'Marripalem',
  referral_code: 'A1B2C3D', points: '1,240', pass_code: 'I-48213', pass_valid_until: '24 Dec 2026', pass_link: 'lyft…/i/I-48213',
};
const sample = (k: string, f: { offerCode?: string; offerValidUntil?: string }) =>
  k === 'offer_code' ? f.offerCode || 'CODE' : k === 'offer_valid_until' ? (f.offerValidUntil ? date(f.offerValidUntil) : '–') : SAMPLE[k] ?? '';
const fillBlanks = (text: string, values: string[]) => text.replace(/\{\{\s*(\d+)\s*\}\}/g, (_, n) => values[Number(n) - 1] || `{{${n}}}`);
const orNull = (v?: string | null) => (v && v.trim() ? v.trim() : null);
const errMsg = (e: unknown) => (e instanceof ApiError ? (Array.isArray(e.details) ? `${(e.details as any)[0].path ?? ''} ${(e.details as any)[0].message}`.trim() : e.message) : 'Something went wrong');
const audienceLabel = (a: any, meta?: any) =>
  a.kind === 'preset' ? meta?.presets.find((p: any) => p.key === a.key)?.label ?? a.key
    : a.kind === 'segment' ? `Segment: ${meta?.segments.find((s: any) => s.id === a.segmentId)?.name ?? '…'}`
      : `Leads · ${a.stages.map((s: string) => s.replace('_', ' ')).join(', ')}`;

function CampaignEditor({ campaign, onClose }: { campaign?: any; onClose: () => void }) {
  const qc = useQueryClient();
  const navigate = useNavigate();
  const toast = useToast();
  const { me } = useAuth();
  const { data: meta } = useQuery({ queryKey: ['campaign-meta'], queryFn: () => api.get<any>('/campaigns/meta') });
  const [f, setF] = useState({
    name: campaign?.name ?? '', type: campaign?.type ?? 'membership_promotion', audience: campaign?.audience ?? { kind: 'preset', key: 'expiring' },
    branchIds: campaign?.branch_ids ?? me?.branches.map((b) => b.id) ?? [], channels: campaign?.channels ?? ['whatsapp', 'push'], subject: campaign?.subject ?? '',
    body: campaign?.body ?? 'Hi {{first_name}}, ', offerCode: campaign?.offer_code ?? '', offerValidUntil: campaign?.offer_valid_until ?? '', attributionDays: campaign?.attribution_days ?? 14,
    whatsappTemplate: (campaign?.whatsapp_template ?? null) as null | { name: string; language: string; body: string[]; headerImage?: string | null },
    emailLayout: (campaign?.email_layout ?? 'plain') as 'plain' | 'invitation',
    invite: { headline: '', imageUrl: '', address: '', hours: '', mapUrl: '', ...(campaign?.invite ?? {}) } as Record<string, string>,
    issuePasses: campaign?.issue_passes ?? false, passValidDays: campaign?.pass_valid_days ?? 30,
  });
  const { data: templates } = useQuery({ queryKey: ['wa-templates'], queryFn: () => api.get<any[]>('/messaging/whatsapp/templates') });
  const approved = (templates ?? []).filter((t) => t.status === 'APPROVED');
  const tpl = f.whatsappTemplate ? approved.find((t) => t.name === f.whatsappTemplate!.name && t.language === f.whatsappTemplate!.language) : null;
  const [emailPreview, setEmailPreview] = useState<string | null>(null);
  // an invitation: WhatsApp and the designed email, a pass for each person, the most recent lapsed members first
  const setType = (type: string) => setF(type === 'invitation' && !campaign
    ? {
      ...f, type, channels: ['whatsapp', 'email'], emailLayout: 'invitation', issuePasses: true, attributionDays: 30, audience: { kind: 'preset', key: 'ended_1y' },
      // the people to invite are the other branches' (LYFT's own members are already there)
      branchIds: (me?.branches ?? []).filter((b) => !b.app_enabled).map((b) => b.id),
      body: /^\s*(hi|hello)\b/i.test(f.body) && f.body.trim().length < 25
        ? 'We’ve opened LYFT, our new gym in Visakhapatnam, and we’d love you to see it.\n\nYour first visit is on us: show your pass at the front desk.'
        : f.body,
      subject: f.subject || 'You’re invited to the new LYFT, {{first_name}}',
    }
    : { ...f, type });
  const pickTemplate = (key: string) => {
    const t = approved.find((x) => `${x.name}|${x.language}` === key);
    setF({ ...f, whatsappTemplate: t ? { name: t.name, language: t.language, body: Array.from({ length: t.vars }, (_, i) => (i === 0 ? 'first_name' : '')), headerImage: null } : null });
  };
  const previewEmail = async () => {
    try {
      const r = await api.post<{ html: string }>('/campaigns/preview-email', payload());
      setEmailPreview(r.html);
    } catch (e) { setError(errMsg(e)); }
  };
  const payload = () => ({
    ...f, subject: f.subject || null, offerCode: f.offerCode || null, offerValidUntil: f.offerValidUntil || null,
    whatsappTemplate: f.channels.includes('whatsapp') && f.whatsappTemplate ? { ...f.whatsappTemplate, headerImage: orNull(f.whatsappTemplate.headerImage) } : null,
    invite: f.emailLayout === 'invitation' ? Object.fromEntries(Object.entries(f.invite).map(([k, v]) => [k, orNull(v)])) : null,
  });
  const [when, setWhen] = useState<'now' | 'later' | 'draft'>('draft');
  const [at, setAt] = useState('');
  const [error, setError] = useState('');
  const debounced = useDebounced(JSON.stringify({ audience: f.audience, channels: f.channels, branchIds: f.branchIds }), 300);
  const { data: reach, isFetching } = useQuery({ queryKey: ['campaign-reach', debounced], queryFn: () => api.post<any>('/campaigns/preview', JSON.parse(debounced)), enabled: f.channels.length > 0 && f.branchIds.length > 0 });
  const toggle = <T,>(arr: T[], v: T) => (arr.includes(v) ? arr.filter((x) => x !== v) : [...arr, v]);
  const save = useMutation({
    mutationFn: async () => {
      const body = payload();
      const id = campaign ? (await api.put(`/campaigns/${campaign.id}`, body), campaign.id) : (await api.post<any>('/campaigns', body)).id;
      if (when === 'now') return { id, sent: await api.post<any>(`/campaigns/${id}/send`) };
      if (when === 'later') await api.post(`/campaigns/${id}/schedule`, { at: new Date(`${at}:00+05:30`).toISOString() });
      return { id };
    },
    onSuccess: (r: any) => {
      qc.invalidateQueries({ queryKey: ['campaigns'] });
      toast('success', r.sent ? `Sent to ${r.sent.audience} people · ${r.sent.queued} messages` : when === 'later' ? 'Scheduled' : 'Draft saved');
      onClose(); navigate(`/marketing/${r.id}`);
    },
    onError: (e) => setError(errMsg(e)),
  });
  const insert = (p: string) => setF({ ...f, body: `${f.body}{{${p}}}` });
  return (
    <Dialog open variant="drawer" wide onClose={onClose} title={campaign ? `Edit ${campaign.name}` : 'New campaign'} sub="Promotional: members who opted out are skipped automatically."
      footer={<>
        <Button onClick={onClose}>Cancel</Button>
        <Button variant="primary" icon={when === 'now' ? <Send /> : when === 'later' ? <CalendarClock /> : undefined} disabled={!f.name || f.body.length < 5 || !f.channels.length || (when === 'later' && !at)} loading={save.isPending}
          onClick={() => { setError(''); if (when !== 'now' || confirm(`Send to ${reach?.audience ?? 'the audience'} people now?`)) save.mutate(); }}>
          {when === 'now' ? 'Send now' : when === 'later' ? 'Schedule' : 'Save draft'}</Button>
      </>}>
      <div className="grid g-dash-1" style={{ alignItems: 'start' }}>
        <div className="form">
          {error && <Alert>{error}</Alert>}
          <div className="form-grid">
            <Field label="Campaign name" className="full"><input className="input" value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} placeholder="Diwali offer · 20% off annual plans" /></Field>
            <Field label="Type"><select className="select" value={f.type} onChange={(e) => setType(e.target.value)}>{Object.entries(CAMPAIGN_TYPE).map(([k, l]) => <option key={k} value={k}>{l}</option>)}</select></Field>
            <Field label="Measure results for" hint="Payments within this window count as conversions"><select className="select" value={f.attributionDays} onChange={(e) => setF({ ...f, attributionDays: Number(e.target.value) })}>{[7, 14, 30].map((d) => <option key={d} value={d}>{d} days</option>)}</select></Field>
          </div>
          <div className="section-label">Audience</div>
          <div className="cust-toggle" style={{ gridTemplateColumns: 'repeat(3, 1fr)' }}>
            {[['preset', 'Ready-made'], ['segment', 'Saved segment'], ['leads', 'Leads']].map(([k, l]) => (
              <button key={k} type="button" className={f.audience.kind === k ? 'on' : ''} onClick={() => setF({ ...f, audience: k === 'preset' ? { kind: 'preset', key: 'expiring' } : k === 'segment' ? { kind: 'segment', segmentId: meta?.segments[0]?.id } : { kind: 'leads', stages: ['new', 'contacted', 'interested'] } })}>{l}</button>
            ))}
          </div>
          {f.audience.kind === 'preset' && <div className="chips">{meta?.presets.map((p: any) => <button type="button" key={p.key} className={`chip ${f.audience.key === p.key ? 'on' : ''}`} onClick={() => setF({ ...f, audience: { kind: 'preset', key: p.key } })}>{p.label}</button>)}</div>}
          {f.audience.kind === 'segment' && <select className="select" value={f.audience.segmentId} onChange={(e) => setF({ ...f, audience: { kind: 'segment', segmentId: e.target.value } })}>{meta?.segments.map((s: any) => <option key={s.id} value={s.id}>{s.name}</option>)}</select>}
          {f.audience.kind === 'leads' && <div className="chips">{meta?.stages.map((s: string) => <button type="button" key={s} className={`chip ${f.audience.stages.includes(s) ? 'on' : ''}`}
            onClick={() => setF({ ...f, audience: { ...f.audience, stages: toggle(f.audience.stages, s).length ? toggle(f.audience.stages, s) : f.audience.stages } })} style={{ textTransform: 'capitalize' }}>{s.replace('_', ' ')}</button>)}</div>}
          {(me?.branches.length ?? 0) > 1 && <div className="chips">{me!.branches.map((b) => <button type="button" key={b.id} className={`chip ${f.branchIds.includes(b.id) ? 'on' : ''}`} onClick={() => setF({ ...f, branchIds: toggle(f.branchIds, b.id) })}>{b.name}</button>)}</div>}
          <div className="section-label">Channels</div>
          <div className="chips">{Object.entries(CHANNEL_META).map(([k, m]) => <button type="button" key={k} className={`chip ${f.channels.includes(k) ? 'on' : ''}`} onClick={() => setF({ ...f, channels: toggle(f.channels, k) })}>{m.icon}{m.label}</button>)}</div>
          <div className="section-label">Message</div>
          {f.channels.includes('email') && <Field label="Email subject"><input className="input" value={f.subject} onChange={(e) => setF({ ...f, subject: e.target.value })} /></Field>}
          <Field label={f.channels.includes('whatsapp') && tpl ? 'Body (email and other channels)' : 'Body'} hint={<span>Insert: {[...PLACEHOLDERS, ...(f.issuePasses ? PASS_PLACEHOLDERS : [])].map((p) => <button key={p} type="button" className="linkish" onClick={() => insert(p)}>{p}</button>)}</span>}>
            <textarea className="textarea" rows={5} value={f.body} onChange={(e) => setF({ ...f, body: e.target.value })} />
          </Field>
          <label className="check"><input type="checkbox" checked={f.issuePasses} onChange={(e) => setF({ ...f, issuePasses: e.target.checked })} />Give each member a pass to LYFT: one free visit, scanned at the front desk</label>
          {f.issuePasses && <Field label="Pass valid for" hint="Nobody gets a second invitation pass, and anyone whose phone already had a free day pass is skipped">
            <select className="select" value={f.passValidDays} onChange={(e) => setF({ ...f, passValidDays: Number(e.target.value) })}>{[7, 14, 30, 60, 90].map((d) => <option key={d} value={d}>{d} days</option>)}</select>
          </Field>}
          {f.channels.includes('whatsapp') && <>
            <div className="section-label">WhatsApp template</div>
            <Field label="Approved template" hint={approved.length ? 'Meta only delivers messages a business starts in a template it has approved' : 'No approved templates yet: make them in Meta’s WhatsApp Manager, then sync them under Communication › Channels. Without one, WhatsApp messages wait in the outbox for staff.'}>
              <select className="select" value={f.whatsappTemplate ? `${f.whatsappTemplate.name}|${f.whatsappTemplate.language}` : ''} onChange={(e) => pickTemplate(e.target.value)}>
                <option value="">None: staff send by hand</option>
                {approved.map((t) => <option key={`${t.name}|${t.language}`} value={`${t.name}|${t.language}`}>{t.name} · {t.language}</option>)}
              </select>
            </Field>
            {tpl && f.whatsappTemplate && <div className="stack" style={{ gap: 8 }}>
              {f.whatsappTemplate.body.map((v, i) => (
                <Field key={i} label={`Fill {{${i + 1}}} with`}>
                  <select className="select" value={v} onChange={(e) => { const body = [...f.whatsappTemplate!.body]; body[i] = e.target.value; setF({ ...f, whatsappTemplate: { ...f.whatsappTemplate!, body } }); }}>
                    <option value="">Choose…</option>
                    {[...PLACEHOLDERS, 'full_name', 'member_code', ...(f.issuePasses ? PASS_PLACEHOLDERS : [])].map((p) => <option key={p} value={p}>{p}</option>)}
                  </select>
                </Field>
              ))}
              {tpl.header === 'IMAGE' && <Field label="Header picture" hint="Leave empty for the LYFT building"><input className="input" placeholder="https://…" value={f.whatsappTemplate.headerImage ?? ''} onChange={(e) => setF({ ...f, whatsappTemplate: { ...f.whatsappTemplate!, headerImage: e.target.value } })} /></Field>}
              {tpl.linkButton !== null && <div className="faint" style={{ fontSize: 12.5 }}>Its “{tpl.buttons[tpl.linkButton]?.text}” button opens each person’s own pass{f.issuePasses ? '' : ': turn on passes above'}.</div>}
            </div>}
          </>}
          {f.channels.includes('email') && <>
            <div className="section-label">Email</div>
            <div className="cust-toggle" style={{ gridTemplateColumns: 'repeat(2, 1fr)' }}>
              {[['plain', 'Plain text'], ['invitation', 'Designed invitation']].map(([k, l]) => <button key={k} type="button" className={f.emailLayout === k ? 'on' : ''} onClick={() => setF({ ...f, emailLayout: k as any })}>{l}</button>)}
            </div>
            {f.emailLayout === 'invitation' && <div className="form-grid">
              <Field label="Headline" className="full"><input className="input" value={f.invite.headline} onChange={(e) => setF({ ...f, invite: { ...f.invite, headline: e.target.value } })} placeholder="You’re invited to the new LYFT" /></Field>
              <Field label="Address" className="full"><input className="input" value={f.invite.address} onChange={(e) => setF({ ...f, invite: { ...f.invite, address: e.target.value } })} placeholder="The LYFT branch’s address if empty" /></Field>
              <Field label="Opening hours"><input className="input" value={f.invite.hours} onChange={(e) => setF({ ...f, invite: { ...f.invite, hours: e.target.value } })} placeholder="Open 5am to 11pm, every day" /></Field>
              <Field label="Map link"><input className="input" value={f.invite.mapUrl} onChange={(e) => setF({ ...f, invite: { ...f.invite, mapUrl: e.target.value } })} placeholder="https://maps.app.goo.gl/…" /></Field>
              <Field label="Picture" className="full" hint="Leave empty for the LYFT building"><input className="input" value={f.invite.imageUrl} onChange={(e) => setF({ ...f, invite: { ...f.invite, imageUrl: e.target.value } })} placeholder="https://…" /></Field>
              <div className="full"><Button icon={<Eye />} onClick={previewEmail}>Preview the email</Button></div>
            </div>}
          </>}
          <div className="form-grid">
            <Field label="Offer code (optional)"><input className="input" value={f.offerCode} onChange={(e) => setF({ ...f, offerCode: e.target.value.toUpperCase() })} placeholder="DIWALI20" /></Field>
            <Field label="Offer valid until"><input className="input" type="date" value={f.offerValidUntil ?? ''} onChange={(e) => setF({ ...f, offerValidUntil: e.target.value })} /></Field>
          </div>
          <div className="section-label">When</div>
          <div className="cust-toggle" style={{ gridTemplateColumns: 'repeat(3, 1fr)' }}>
            {[['draft', 'Save as draft'], ['later', 'Schedule'], ['now', 'Send now']].map(([k, l]) => <button key={k} type="button" className={when === k ? 'on' : ''} onClick={() => setWhen(k as any)}>{l}</button>)}
          </div>
          {when === 'later' && <Field label="Send at (IST)"><input className="input" type="datetime-local" value={at} onChange={(e) => setAt(e.target.value)} /></Field>}
        </div>
        <div className="stack" style={{ position: 'sticky', top: 0 }}>
          <Card title="Reach" icon={<Target />} sub={isFetching ? 'Counting…' : audienceLabel(f.audience, meta)}>
            {!reach ? <Skeleton h={120} /> : (
              <div className="stack" style={{ gap: 8 }}>
                <div className="row between"><span className="muted">In audience</span><b className="num" style={{ fontSize: 20 }}>{number(reach.audience)}</b></div>
                {reach.optedOut > 0 && <div className="row between faint" style={{ fontSize: 12.5 }}><span>Opted out (skipped)</span><span className="num">{reach.optedOut}</span></div>}
                {reach.byChannel.map((c: any) => (
                  <div key={c.channel} className="row between" style={{ fontSize: 13 }}>
                    <span className="row" style={{ gap: 6 }}>{CHANNEL_META[c.channel].icon}{CHANNEL_META[c.channel].label}</span>
                    <span className="num" style={{ textAlign: 'right' }}><b>{c.reachable}</b>{!c.connected && <div style={{ fontSize: 11, color: 'var(--warning)' }}>manual send</div>}</span>
                  </div>
                ))}
                {reach.byChannel.some((c: any) => !c.connected) && <div className="faint" style={{ fontSize: 12 }}>No gateway connected for some channels: those messages wait in Communication › Outbox for staff to send.</div>}
              </div>
            )}
          </Card>
          <Card title="Preview" icon={<MessageCircle />}>
            {tpl && f.whatsappTemplate && f.channels.includes('whatsapp') && <>
              <div className="faint" style={{ fontSize: 12, marginBottom: 6 }}>WhatsApp</div>
              <div className="bubble">
                {tpl.header === 'IMAGE' && <img src={f.whatsappTemplate.headerImage || '/brand/lyft-building.jpg'} alt="" style={{ width: '100%', borderRadius: 8, marginBottom: 8, display: 'block' }} />}
                {fillBlanks(tpl.text, f.whatsappTemplate.body.map((k) => sample(k, f)))}
                {tpl.footer && <div className="faint" style={{ fontSize: 12, marginTop: 6 }}>{tpl.footer}</div>}
              </div>
              {tpl.buttons.length > 0 && <div className="chips" style={{ marginTop: 6 }}>{tpl.buttons.map((b: any, i: number) => <span key={i} className="chip">{b.text}</span>)}</div>}
              <div className="faint" style={{ fontSize: 12, margin: '12px 0 6px' }}>{f.channels.includes('email') ? 'Email and other channels' : 'Other channels'}</div>
            </>}
            <div className="bubble">{f.body.replace(/\{\{\s*([a-z_]+)\s*\}\}/g, (_: string, k: string) => sample(k, f))}</div>
          </Card>
        </div>
      </div>
      {emailPreview !== null && <EmailPreview html={emailPreview} onClose={() => setEmailPreview(null)} />}
    </Dialog>
  );
}

/** The designed email as one member would get it, in a frame (its styles stay inside). */
function EmailPreview({ html, onClose }: { html: string; onClose: () => void }) {
  const [width, setWidth] = useState(390);
  return (
    <Dialog open wide onClose={onClose} title="Email preview" sub="A sample member, with a sample pass the front desk won’t accept"
      footer={<><div className="cust-toggle" style={{ gridTemplateColumns: 'repeat(2, 1fr)', marginRight: 'auto' }}>
        {[[390, 'Phone'], [680, 'Desktop']].map(([w, l]) => <button key={w} type="button" className={width === w ? 'on' : ''} onClick={() => setWidth(Number(w))}>{l}</button>)}
      </div><Button onClick={onClose}>Close</Button></>}>
      <div style={{ display: 'flex', justifyContent: 'center' }}>
        <iframe title="Email preview" srcDoc={html} sandbox="allow-same-origin" style={{ width, maxWidth: '100%', height: '70vh', border: '1px solid var(--line)', borderRadius: 12, background: '#1B1714' }} />
      </div>
    </Dialog>
  );
}

export function CampaignDetail() {
  const { id } = useParams();
  const { can } = useAuth();
  const qc = useQueryClient();
  const toast = useToast();
  const navigate = useNavigate();
  const [filter, setFilter] = useState('all');
  const [page, setPage] = useState(1);
  const [editing, setEditing] = useState(false);
  const { data: meta } = useQuery({ queryKey: ['campaign-meta'], queryFn: () => api.get<any>('/campaigns/meta') });
  const { data: c, error } = useQuery({ queryKey: ['campaign', id, filter, page], queryFn: () => api.get<any>(`/campaigns/${id}`, { filter, page, pageSize: 25 }) });
  const act = useMutation({
    mutationFn: ({ path }: { path: string }) => api.post<any>(path),
    onSuccess: (r, v) => {
      qc.invalidateQueries({ queryKey: ['campaign'] }); qc.invalidateQueries({ queryKey: ['campaigns'] });
      if (v.path.endsWith('/duplicate')) navigate(`/marketing/${r.id}`);
      else toast('success', v.path.endsWith('/send') ? `Sent · ${r.queued} messages` : r?.stopped ? `${r.stopped} unsent messages stopped` : 'Done');
    },
    onError: (e) => toast('error', errMsg(e)),
  });
  const test = useMutation({
    mutationFn: () => api.post<{ results: { channel: string; ok: boolean; to?: string; error?: string }[] }>(`/campaigns/${id}/test`),
    onSuccess: (r) => {
      for (const x of r.results) toast(x.ok ? 'success' : 'error', `${CHANNEL_META[x.channel]?.label ?? x.channel}: ${x.ok ? `test sent to ${x.to}` : x.error}`);
    },
    onError: (e) => toast('error', errMsg(e)),
  });
  const [emailPreview, setEmailPreview] = useState<string | null>(null);
  useEffect(() => setPage(1), [filter]);
  if (error) return <div className="page"><Empty title="Campaign not found" /></div>;
  if (!c) return <div className="page"><Skeleton h={160} /><Skeleton h={360} /></div>;
  const manage = can('marketing.manage');
  const convRate = c.reached ? Math.round((c.conversions / c.reached) * 1000) / 10 : 0;
  const chan = Object.keys(CHANNEL_META).map((ch) => {
    const rows = c.byChannel.filter((x: any) => x.channel === ch);
    const n = (st: string) => rows.filter((x: any) => x.status === st).reduce((s: number, x: any) => s + x.n, 0);
    return { ch, total: rows.reduce((s: number, x: any) => s + x.n, 0), sent: n('sent') + n('delivered'), queued: n('queued'), failed: n('failed'), skipped: n('skipped') };
  }).filter((x) => x.total);
  return (
    <div className="page">
      <Link to="/marketing" className="btn ghost sm" style={{ alignSelf: 'flex-start' }}><ArrowLeft />Marketing</Link>
      <div className="page-head">
        <div>
          <div className="row wrap"><h1>{c.name}</h1><span className={`badge ${STATUS_TONE[c.status]}`} style={{ textTransform: 'capitalize' }}>{c.status}</span></div>
          <div className="sub">{CAMPAIGN_TYPE[c.type]} · {audienceLabel(c.audience, meta)} · {c.channels.map((ch: string) => CHANNEL_META[ch].label).join(', ')} · {c.branches.map((b: any) => b.name).join(', ')}
            {c.sent_at ? ` · sent ${dateTime(c.sent_at)}` : c.scheduled_at ? ` · scheduled ${dateTime(c.scheduled_at)}` : ''}</div>
        </div>
        {manage && <div className="actions">
          {['draft', 'scheduled'].includes(c.status) && <><Button icon={<Send />} variant="primary" onClick={() => confirm('Send this campaign now?') && act.mutate({ path: `/campaigns/${c.id}/send` })}>Send now</Button><Button onClick={() => setEditing(true)}>Edit</Button></>}
          {(['draft', 'scheduled'].includes(c.status) || (c.status === 'sent' && c.queued > 0)) && <Button variant="ghost" icon={<X />} onClick={() => confirm(c.status === 'sent' ? 'Stop messages that haven’t gone out yet?' : 'Cancel this campaign?') && act.mutate({ path: `/campaigns/${c.id}/cancel` })}>{c.status === 'sent' ? 'Stop unsent' : 'Cancel'}</Button>}
          {(c.channels.includes('whatsapp') || c.channels.includes('email')) && <Button variant="ghost" icon={<FlaskConical />} loading={test.isPending} onClick={() => test.mutate()}>Send a test to me</Button>}
          <Button variant="ghost" icon={<Copy />} onClick={() => act.mutate({ path: `/campaigns/${c.id}/duplicate` })}>Duplicate</Button>
        </div>}
      </div>
      {c.status === 'sent' ? (
        <>
          <div className="grid g-4">
            <section className="card kpi"><div className="label"><Users />Reached</div><div className="value">{number(c.reached)}</div><div className="compare">{c.skipped} skipped · {c.failed} failed</div></section>
            <section className="card kpi"><div className="label"><Send />Sent</div><div className="value">{number(c.sent)}</div><div className="compare">{c.queued ? `${c.queued} waiting in the outbox` : 'all messages out'}</div></section>
            <section className="card kpi"><div className="label"><Target />Converted</div><div className="value">{number(c.conversions)}</div><div className="compare">{convRate}% paid or joined within {c.attribution_days} days</div></section>
            <section className="card kpi hero"><div className="label"><IndianRupee />Influenced revenue</div><div className="value">{money(c.revenue)}</div><div className="compare">payments by recipients in the window</div></section>
          </div>
          {c.engagement && (c.engagement.delivered > 0 || c.engagement.passes_issued > 0) && <div className="grid g-4">
            <section className="card kpi"><div className="label"><CheckCheck />Delivered</div><div className="value">{number(c.engagement.delivered)}</div><div className="compare">{number(c.engagement.read)} read on WhatsApp</div></section>
            <section className="card kpi"><div className="label"><MousePointerClick />Opened their pass</div><div className="value">{number(c.engagement.clicked)}</div><div className="compare">from the WhatsApp button or the email</div></section>
            {c.issue_passes && <section className="card kpi hero"><div className="label"><Ticket />Came in with the pass</div><div className="value">{number(c.engagement.passes_used)}</div><div className="compare">of {number(c.engagement.passes_issued)} passes given</div></section>}
            <section className="card kpi"><div className="label"><UserX />Opted out since</div><div className="value">{number(c.engagement.opted_out)}</div><div className="compare">said “Stop”, unsubscribed or marked spam</div></section>
          </div>}
          <div className="grid g-dash-1">
            <Card title="Revenue from recipients after sending" icon={<IndianRupee />} sub={`Daily, over the ${c.attribution_days}-day window`}>
              {c.daily.length ? <Bars data={c.daily.map((d: any) => ({ key: d.date, value: Number(d.value) }))} height={180} highlightLast={false} label={(k) => new Date(k).toLocaleDateString('en-IN', { day: 'numeric', month: 'short' })} valueLabel={(v) => money(v)} /> : <Empty title="No data yet" />}
            </Card>
            <Card title="By channel" icon={<Megaphone />}>
              <div className="stack" style={{ gap: 12 }}>{chan.map((x) => (
                <div key={x.ch}>
                  <div className="row between" style={{ fontSize: 13 }}><span className="row" style={{ gap: 6 }}>{CHANNEL_META[x.ch].icon}<b>{CHANNEL_META[x.ch].label}</b></span><span className="faint num">{x.total}</span></div>
                  <div className="stack-bar" title={`${x.sent} sent · ${x.queued} queued · ${x.failed} failed · ${x.skipped} skipped`}>
                    <i style={{ width: `${(x.sent / x.total) * 100}%`, background: 'var(--series-2)' }} /><i style={{ width: `${(x.queued / x.total) * 100}%`, background: 'var(--series-1)' }} />
                    <i style={{ width: `${(x.failed / x.total) * 100}%`, background: 'var(--series-3)' }} /><i style={{ width: `${(x.skipped / x.total) * 100}%`, background: 'var(--surface-3)' }} />
                  </div>
                  <div className="faint num" style={{ fontSize: 12 }}>{x.sent} sent · {x.queued} queued · {x.failed} failed · {x.skipped} skipped</div>
                </div>
              ))}</div>
            </Card>
          </div>
        </>
      ) : <Alert tone="info">{c.status === 'scheduled' ? `Goes out ${dateTime(c.scheduled_at)}.` : c.status === 'cancelled' ? 'This campaign was cancelled.' : 'Draft: nothing has been sent.'} Results appear here once it’s sent.</Alert>}
      <Card title="Message" icon={<MessageCircle />} actions={c.channels.includes('email') && c.email_layout === 'invitation' ? <Button size="sm" variant="ghost" icon={<Eye />} onClick={async () => {
        try {
          const r = await api.post<{ html: string }>('/campaigns/preview-email', { subject: c.subject, body: c.body, offerCode: c.offer_code, offerValidUntil: c.offer_valid_until, invite: c.invite, issuePasses: c.issue_passes, passValidDays: c.pass_valid_days });
          setEmailPreview(r.html);
        } catch (e) { toast('error', errMsg(e)); }
      }}>Email preview</Button> : undefined}>
        {c.subject && <div className="faint" style={{ marginBottom: 6 }}>Subject: {c.subject}</div>}
        <div className="bubble">{c.body}</div>
        {c.offer_code && <div className="faint" style={{ marginTop: 8, fontSize: 13 }}>Offer <span className="code-chip">{c.offer_code}</span>{c.offer_valid_until ? ` · valid till ${date(c.offer_valid_until)}` : ''}</div>}
        {(c.whatsapp_template || c.issue_passes || c.email_layout === 'invitation') && <div className="faint" style={{ marginTop: 8, fontSize: 13 }}>
          {[c.whatsapp_template && `WhatsApp template ${c.whatsapp_template.name}`, c.email_layout === 'invitation' && 'designed invitation email', c.issue_passes && `a pass to LYFT for each member, valid ${c.pass_valid_days} days`].filter(Boolean).join(' · ')}
        </div>}
      </Card>
      {emailPreview !== null && <EmailPreview html={emailPreview} onClose={() => setEmailPreview(null)} />}
      {c.status === 'sent' && (
        <section className="card">
          <div className="toolbar"><b style={{ marginRight: 8 }}>Recipients</b>
            <div className="chips">{[['all', 'All'], ['converted', 'Converted'], ['skipped', 'Skipped'], ['failed', 'Failed']].map(([k, l]) => <button key={k} className={`chip ${filter === k ? 'on' : ''}`} onClick={() => setFilter(k)}>{l}</button>)}</div>
          </div>
          <div className="table-wrap">
            {!c.recipients.data.length ? <Empty title="Nobody here" /> : (
              <table className="tbl"><thead><tr><th>Recipient</th><th>Channel</th><th>Status</th><th className="r">Paid after</th></tr></thead>
                <tbody>{c.recipients.data.map((r: any) => (
                  <tr key={r.id}>
                    <td>{r.member_id ? <Link to={`/members/${r.member_id}`}><Person name={r.name} detail={r.member_code} size="sm" /></Link> : <Person name={r.name} detail={`Lead · ${r.lead_stage?.replace('_', ' ')}`} size="sm" />}</td>
                    <td className="muted"><span className="row" style={{ gap: 6 }}>{CHANNEL_META[r.channel].icon}{CHANNEL_META[r.channel].label}</span></td>
                    <td><span className={`badge ${r.status === 'skipped' ? 'neutral' : r.status === 'failed' ? 'danger' : r.status === 'queued' ? 'warning' : 'success'}`}>{r.status}</span>{r.skip_reason && <span className="faint" style={{ fontSize: 12 }}> · {r.skip_reason}</span>}</td>
                    <td className="r amount">{Number(r.paid) > 0 ? money(r.paid) : r.lead_converted ? <span className="badge success">Joined</span> : <span className="faint">–</span>}</td>
                  </tr>
                ))}</tbody></table>
            )}
          </div>
          <Pagination page={c.recipients.pagination.page} totalPages={c.recipients.pagination.totalPages} total={c.recipients.pagination.total} onPage={setPage} />
        </section>
      )}
      {editing && <CampaignEditor campaign={c} onClose={() => setEditing(false)} />}
    </div>
  );
}

export function MarketingPage() {
  const { can } = useAuth();
  const navigate = useNavigate();
  const [params, setParams] = useSearchParams();
  const status = params.get('status') ?? '';
  const [page, setPage] = useState(1);
  const [creating, setCreating] = useState(false);
  const { data: meta } = useQuery({ queryKey: ['campaign-meta'], queryFn: () => api.get<any>('/campaigns/meta') });
  const { data: sum } = useQuery({ queryKey: ['campaigns', 'summary'], queryFn: () => api.get<any>('/campaigns/summary') });
  const { data } = useQuery({ queryKey: ['campaigns', status, page], queryFn: () => api.get<Paged<any>>('/campaigns', { status: status || undefined, page, pageSize: 20 }) });
  return (
    <div className="page">
      <div className="page-head">
        <div><h1>Marketing</h1><div className="sub">Campaigns to segments and leads on WhatsApp, SMS, email and app push, with results measured in payments, not opens.</div></div>
        <div className="actions">{can('marketing.manage') && <Button variant="primary" icon={<Plus />} onClick={() => setCreating(true)}>New campaign</Button>}</div>
      </div>
      <div className="grid g-4">
        <section className="card kpi hero"><div className="label"><IndianRupee />Influenced revenue</div><div className="value">{money(sum?.revenue ?? 0)}</div><div className="compare">campaigns sent in the last 90 days</div></section>
        <section className="card kpi"><div className="label"><Send />Campaigns sent</div><div className="value">{sum?.sent_90d ?? '–'}</div><div className="compare">{sum?.scheduled ?? 0} scheduled · {sum?.drafts ?? 0} drafts</div></section>
        <section className="card kpi"><div className="label"><Users />People reached</div><div className="value">{number(sum?.reached ?? 0)}</div><div className="compare">last 90 days</div></section>
        <section className="card kpi"><div className="label"><Target />Conversions</div><div className="value">{number(sum?.conversions ?? 0)}</div><div className="compare">{sum?.reached ? `${Math.round((sum.conversions / sum.reached) * 100)}% of reached` : '–'}</div></section>
      </div>
      <Tabs value={status || 'all'} onChange={(t) => { setParams(t === 'all' ? {} : { status: t }); setPage(1); }}
        tabs={[{ key: 'all', label: 'All' }, { key: 'sent', label: 'Sent' }, { key: 'scheduled', label: 'Scheduled' }, { key: 'draft', label: 'Drafts' }]} />
      <section className="card">
        <div className="table-wrap">
          {!data ? <div style={{ padding: 20 }}><Skeleton h={300} /></div> : !data.data.length ? <Empty icon={<Megaphone />} title="No campaigns here" /> : (
            <table className="tbl">
              <thead><tr><th>Campaign</th><th className="hide-sm">Audience</th><th>Channels</th><th>Status</th><th className="r">Reached</th><th className="r">Converted</th><th className="r">Revenue</th></tr></thead>
              <tbody>{data.data.map((c) => (
                <tr key={c.id} className="clickable" onClick={() => navigate(`/marketing/${c.id}`)}>
                  <td><b>{c.name}</b><div className="faint" style={{ fontSize: 12 }}>{CAMPAIGN_TYPE[c.type]} · {c.sent_at ? `sent ${date(c.sent_at)}` : c.scheduled_at ? `scheduled ${dateTime(c.scheduled_at)}` : `created ${date(c.created_at)}`}</div></td>
                  <td className="muted hide-sm">{audienceLabel(c.audience, meta)}</td>
                  <td><span className="row" style={{ gap: 6 }}>{c.channels.map((ch: string) => <span key={ch} title={CHANNEL_META[ch].label} className="faint">{CHANNEL_META[ch].icon}</span>)}</span></td>
                  <td><span className={`badge ${STATUS_TONE[c.status]}`} style={{ textTransform: 'capitalize' }}>{c.status}</span></td>
                  <td className="r num">{c.status === 'sent' ? number(c.reached) : '–'}</td>
                  <td className="r num">{c.status === 'sent' ? <>{c.conversions} <span className="faint">{c.reached ? `${Math.round((c.conversions / c.reached) * 100)}%` : ''}</span></> : '–'}</td>
                  <td className="r amount">{c.status === 'sent' ? money(c.revenue) : '–'}</td>
                </tr>
              ))}</tbody>
            </table>
          )}
        </div>
        {data && <Pagination page={data.pagination.page} totalPages={data.pagination.totalPages} total={data.pagination.total} onPage={setPage} />}
      </section>
      {creating && <CampaignEditor onClose={() => setCreating(false)} />}
    </div>
  );
}
