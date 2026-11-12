import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { AlertTriangle, BellRing, Megaphone, Send, Smartphone } from 'lucide-react';
import { api, ApiError } from '../../lib/api';
import { useToast } from '../../lib/ui';
import { dateTime, number } from '../../lib/format';
import { Alert, Button, Card, Dialog, Empty, Field, Segmented, Skeleton } from '../../components/ui';

interface Announcement {
  id: string; title: string; body: string; urgency: 'normal' | 'urgent'; audience: 'active' | 'all'; recipients: number; read_count: number;
  branch_name: string | null; sent_by_name: string | null; created_at: string;
}

const TEMPLATES: { label: string; urgency: 'normal' | 'urgent'; title: string; body: string }[] = [
  { label: 'Gym closed', urgency: 'urgent', title: 'Gym closed today', body: 'The gym is closed today due to an unforeseen issue. We are sorry for the trouble — memberships will be extended by a day.' },
  { label: 'Power cut', urgency: 'urgent', title: 'Power outage at the gym', body: 'There is a power outage at the gym right now. Cardio machines and AC are off until power is back. We will update you here.' },
  { label: 'Timing change', urgency: 'normal', title: 'Change in gym timings', body: 'From tomorrow the gym will be open from 5:00 AM to 10:00 PM.' },
  { label: 'Holiday hours', urgency: 'normal', title: 'Holiday hours', body: 'On the holiday the gym will be open from 6:00 AM to 12:00 PM only.' },
];

function Composer() {
  const toast = useToast();
  const qc = useQueryClient();
  const [f, setF] = useState({ title: '', body: '', urgency: 'normal' as 'normal' | 'urgent', audience: 'active' as 'active' | 'all', branchId: '' });
  const [confirm, setConfirm] = useState(false);
  const [error, setError] = useState('');
  const { data: aud } = useQuery({
    queryKey: ['announce-audience', f.audience, f.branchId],
    queryFn: () => api.get<{ recipients: number; appBranches: { id: string; name: string }[] }>('/announcements/audience', { audience: f.audience, branchId: f.branchId || undefined }),
  });
  const send = useMutation({
    mutationFn: () => api.post<Announcement>('/announcements', { ...f, branchId: f.branchId || null }),
    onSuccess: (a) => {
      toast('success', `Sent to ${number(a.recipients)} members`);
      qc.invalidateQueries({ queryKey: ['announcements'] });
      setF({ ...f, title: '', body: '', urgency: 'normal' });
      setConfirm(false);
    },
    onError: (e) => { setError(e instanceof ApiError ? e.message : 'Could not send'); setConfirm(false); },
  });
  const ready = f.title.trim().length >= 3 && f.body.trim().length >= 3 && (aud?.recipients ?? 0) > 0;
  return (
    <Card title="New announcement" icon={<Megaphone />} sub="Goes to the inbox of every matching member in the LYFT GO app">
      <div className="form">
        {error && <Alert>{error}</Alert>}
        <div className="row wrap" style={{ gap: 6 }}>
          <span className="faint" style={{ fontSize: 12.5 }}>Start from:</span>
          {TEMPLATES.map((t) => <button key={t.label} type="button" className="chip" onClick={() => setF({ ...f, title: t.title, body: t.body, urgency: t.urgency })}>{t.label}</button>)}
        </div>
        <Field label="Type">
          <Segmented value={f.urgency} onChange={(v) => setF({ ...f, urgency: v })} options={[{ value: 'normal', label: 'Announcement' }, { value: 'urgent', label: 'Urgent alert' }]} />
        </Field>
        {f.urgency === 'urgent' && <Alert tone="warning">Urgent alerts are shown at the top of the app with high priority. Keep them for real emergencies — closures, outages, safety.</Alert>}
        <Field label="Title"><input className="input" maxLength={80} value={f.title} onChange={(e) => setF({ ...f, title: e.target.value })} placeholder="Gym closed today" /></Field>
        <Field label="Message" hint={`${f.body.length}/1000`}><textarea className="textarea" maxLength={1000} rows={5} value={f.body} onChange={(e) => setF({ ...f, body: e.target.value })} /></Field>
        <div className="grid g-2">
          <Field label="Who">
            <select className="select" value={f.audience} onChange={(e) => setF({ ...f, audience: e.target.value as 'active' | 'all' })}>
              <option value="active">Members with a current membership</option>
              <option value="all">Everyone with the app, incl. expired</option>
            </select>
          </Field>
          <Field label="Branch">
            <select className="select" value={f.branchId} onChange={(e) => setF({ ...f, branchId: e.target.value })}>
              <option value="">All app branches</option>
              {aud?.appBranches.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}
            </select>
          </Field>
        </div>
        <div className="row between wrap">
          <span className="faint"><Smartphone style={{ width: 14, height: 14, verticalAlign: -2 }} /> {aud ? <><b style={{ color: 'var(--text)' }}>{number(aud.recipients)}</b> members will get this</> : '…'}</span>
          <Button variant={f.urgency === 'urgent' ? 'danger' : 'primary'} icon={<Send />} disabled={!ready} onClick={() => { setError(''); setConfirm(true); }}>Send</Button>
        </div>
      </div>
      {confirm && (
        <Dialog open onClose={() => setConfirm(false)} title={`Send to ${number(aud?.recipients ?? 0)} members?`} sub="Announcements can't be recalled once sent."
          footer={<><Button onClick={() => setConfirm(false)}>Cancel</Button><Button variant={f.urgency === 'urgent' ? 'danger' : 'primary'} loading={send.isPending} onClick={() => send.mutate()}>Send now</Button></>}>
          <div className="card" style={{ padding: 14, background: 'var(--surface-2)' }}>
            <b className="row" style={{ gap: 8 }}>{f.urgency === 'urgent' ? <AlertTriangle style={{ color: 'var(--danger)' }} /> : <BellRing />}{f.title}</b>
            <div className="muted" style={{ marginTop: 6, whiteSpace: 'pre-wrap' }}>{f.body}</div>
          </div>
        </Dialog>
      )}
    </Card>
  );
}

function History() {
  const { data } = useQuery({ queryKey: ['announcements'], queryFn: () => api.get<Announcement[]>('/announcements') });
  return (
    <Card title="Sent" icon={<BellRing />}>
      {!data ? <Skeleton h={240} /> : !data.length ? <Empty icon={<Megaphone />} title="Nothing sent yet" /> : (
        <div className="stack" style={{ gap: 12 }}>
          {data.map((a) => (
            <div key={a.id} className="card" style={{ padding: 14, background: 'var(--surface-2)' }}>
              <div className="row between" style={{ alignItems: 'flex-start' }}>
                <b className="row" style={{ gap: 8 }}>{a.urgency === 'urgent' ? <AlertTriangle style={{ color: 'var(--danger)', width: 16, height: 16 }} /> : null}{a.title}</b>
                {a.urgency === 'urgent' ? <span className="badge danger">Urgent</span> : <span className="badge neutral">Announcement</span>}
              </div>
              <div className="muted" style={{ marginTop: 6, fontSize: 13.5, whiteSpace: 'pre-wrap' }}>{a.body}</div>
              <div className="faint" style={{ marginTop: 8, fontSize: 12 }}>
                {dateTime(a.created_at)} · {a.sent_by_name ?? '—'} · {number(a.recipients)} members{a.branch_name ? ` at ${a.branch_name}` : ''} · {number(a.read_count)} read
              </div>
            </div>
          ))}
        </div>
      )}
    </Card>
  );
}

export function AnnouncementsPage() {
  return (
    <div className="page">
      <div className="page-head">
        <div><h1>Announcements</h1><div className="sub">Send notices and urgent alerts straight to members in the LYFT GO app.</div></div>
      </div>
      <Alert tone="info">Messages land in each member's in-app inbox. Phone push notifications switch on once the app is connected to the CRM.</Alert>
      <div className="grid g-dash-2"><Composer /><History /></div>
    </div>
  );
}
