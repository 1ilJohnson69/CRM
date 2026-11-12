import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Cable, CheckCircle2, Copy, Fingerprint, KeyRound, Link2, Pencil, Plus, Search, Wifi, WifiOff } from 'lucide-react';
import { api, ApiError } from '../../lib/api';
import { useAuth } from '../../lib/auth';
import { useDebounced, useToast } from '../../lib/ui';
import { dateTime, relative } from '../../lib/format';
import { Alert, Button, Card, Dialog, Empty, Field, Person, Skeleton } from '../../components/ui';

interface Device {
  id: string; branch_id: string; branch_name: string; name: string; connection: 'push' | 'bridge'; serial_number: string | null;
  punch_mode: 'toggle' | 'device_status'; is_active: boolean; last_seen_at: string | null; last_punch_at: string | null; last_ip: string | null;
  punches_today: number; unknown_users: number; has_key: boolean;
}
interface Unmatched { branch_id: string; branch_name: string; user_pin: string; punches: number; first_at: string; last_at: string; devices: string }

const RESULT: Record<string, { label: string; tone: string }> = {
  check_in: { label: 'Entry', tone: 'success' }, check_out: { label: 'Exit', tone: 'info' }, duplicate: { label: 'Repeat · ignored', tone: 'neutral' },
  denied: { label: 'Denied', tone: 'danger' }, unknown_user: { label: 'Not linked', tone: 'warning' },
};

/** Online if the scanner called in during the last 5 minutes (they poll every few seconds). */
const online = (d: Device) => !!d.last_seen_at && Date.now() - new Date(d.last_seen_at).getTime() < 5 * 60_000;

function Copyable({ value }: { value: string }) {
  const toast = useToast();
  return (
    <span className="row" style={{ gap: 6 }}>
      <code className="code-chip" style={{ letterSpacing: 0 }}>{value}</code>
      <Button size="sm" variant="ghost" icon={<Copy />} aria-label="Copy" onClick={() => { navigator.clipboard?.writeText(value); toast('success', 'Copied'); }} />
    </span>
  );
}

function SetupSteps({ connection }: { connection: 'push' | 'bridge' }) {
  const host = window.location.hostname;
  if (connection === 'bridge') {
    return (
      <ol className="steps">
        <li>Save the device key shown after adding. It's shown only once.</li>
        <li>The bridge program on the gym PC sends each punch to <code>/api/biometric-bridge/punches</code> with the header <code>X-Device-Key</code>.</li>
        <li>Body: <code>{'{ "punches": [{ "userId": "145", "time": "2026-11-07 07:12:40" }] }'}</code></li>
      </ol>
    );
  }
  return (
    <ol className="steps">
      <li>On the scanner: <b>Menu → Comm. → Cloud Server Setting</b> (on some eSSL models: <b>ADMS</b>).</li>
      <li>Server address: <b>{host}</b> · Port: <b>{window.location.port || '80'}</b> · Proxy: off.</li>
      <li>Find the serial number under <b>Menu → System Info → Device Info</b> and enter it here.</li>
      <li>Restart the scanner. It shows as <b>Online</b> here within a minute, and punches arrive as they happen.</li>
    </ol>
  );
}

function DeviceDialog({ device, onClose, prefillSerial }: { device: Device | null; onClose: () => void; prefillSerial?: string }) {
  const { me } = useAuth();
  const qc = useQueryClient();
  const [f, setF] = useState({
    name: device?.name ?? '', branchId: device?.branch_id ?? me?.branches[0]?.id ?? '', connection: device?.connection ?? 'push' as 'push' | 'bridge',
    serialNumber: device?.serial_number ?? prefillSerial ?? '', punchMode: device?.punch_mode ?? 'toggle' as 'toggle' | 'device_status', isActive: device?.is_active ?? true,
  });
  const [error, setError] = useState('');
  const [key, setKey] = useState<string | null>(null);
  const m = useMutation({
    mutationFn: () => (device ? api.put(`/biometric/devices/${device.id}`, f) : api.post<{ apiKey: string | null }>('/biometric/devices', f)),
    onSuccess: (r: any) => { qc.invalidateQueries({ queryKey: ['bio-devices'] }); if (r?.apiKey) setKey(r.apiKey); else onClose(); },
    onError: (e) => setError(e instanceof ApiError ? e.message : 'Failed'),
  });
  if (key) {
    return (
      <Dialog open onClose={onClose} title="Device key" sub="Copy this into the bridge program now. For safety it won't be shown again."
        footer={<Button variant="primary" onClick={onClose}>Done</Button>}>
        <div className="credential-box"><div className="pw" style={{ fontSize: 14, wordBreak: 'break-all' }}>{key}</div></div>
        <div style={{ marginTop: 12 }}><Copyable value={key} /></div>
      </Dialog>
    );
  }
  return (
    <Dialog open onClose={onClose} title={device ? `Edit ${device.name}` : 'Add a fingerprint scanner'} wide
      footer={<><Button onClick={onClose}>Cancel</Button><Button variant="primary" loading={m.isPending} disabled={f.name.trim().length < 2 || (f.connection === 'push' && !f.serialNumber.trim())} onClick={() => m.mutate()}>Save</Button></>}>
      <div className="form">
        {error && <Alert>{error}</Alert>}
        <div className="grid g-2">
          <Field label="Name"><input className="input" value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} placeholder="Marripalem entrance" /></Field>
          <Field label="Branch"><select className="select" value={f.branchId} onChange={(e) => setF({ ...f, branchId: e.target.value })}>{me?.branches.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}</select></Field>
        </div>
        {!device && (
          <Field label="How it connects">
            <div className="method-picker" style={{ gridTemplateColumns: '1fr 1fr' }}>
              <button type="button" className={f.connection === 'push' ? 'on' : ''} onClick={() => setF({ ...f, connection: 'push' })}><Wifi />Scanner sends directly<span className="faint" style={{ fontSize: 11 }}>ZKTeco · eSSL · Realtime (ADMS)</span></button>
              <button type="button" className={f.connection === 'bridge' ? 'on' : ''} onClick={() => setF({ ...f, connection: 'bridge' })}><Cable />Through the gym PC<span className="faint" style={{ fontSize: 11 }}>Bridge program with a key</span></button>
            </div>
          </Field>
        )}
        {f.connection === 'push' && <Field label="Serial number"><input className="input" value={f.serialNumber} onChange={(e) => setF({ ...f, serialNumber: e.target.value.toUpperCase() })} placeholder="CQZ7232460321" /></Field>}
        <Field label="Entry and exit">
          <select className="select" value={f.punchMode} onChange={(e) => setF({ ...f, punchMode: e.target.value as 'toggle' | 'device_status' })}>
            <option value="toggle">First punch is entry, the next is exit (recommended)</option>
            <option value="device_status">Use the in / out key members press on the scanner</option>
          </select>
        </Field>
        {device && <label className="check"><input type="checkbox" checked={f.isActive} onChange={(e) => setF({ ...f, isActive: e.target.checked })} /> Accept punches from this scanner</label>}
        <div className="summary-box"><b style={{ fontSize: 13 }}>Setting it up</b><SetupSteps connection={f.connection} /></div>
      </div>
    </Dialog>
  );
}

function LinkDialog({ row, onClose }: { row: Unmatched; onClose: () => void }) {
  const qc = useQueryClient();
  const toast = useToast();
  const [q, setQ] = useState('');
  const term = useDebounced(q.trim());
  const [error, setError] = useState('');
  const { data } = useQuery({
    queryKey: ['bio-link-search', term, row.branch_id],
    queryFn: () => api.get<{ data: any[] }>('/members', { search: term, branchId: row.branch_id, pageSize: 8 }),
    enabled: term.length >= 2,
  });
  const m = useMutation({
    mutationFn: (memberId: string) => api.post<{ replayed: number }>('/biometric/link', { branchId: row.branch_id, pin: row.user_pin, memberId }),
    onSuccess: (r) => {
      toast('success', r.replayed ? `Linked: ${r.replayed} earlier punches added to attendance` : 'Linked');
      ['bio-unmatched', 'bio-devices', 'bio-punches', 'attendance'].forEach((k) => qc.invalidateQueries({ queryKey: [k] }));
      onClose();
    },
    onError: (e) => setError(e instanceof ApiError ? e.message : 'Failed'),
  });
  return (
    <Dialog open onClose={onClose} title={`Who is fingerprint no. ${row.user_pin}?`} sub={`${row.branch_name} · ${row.punches} punches since ${dateTime(row.first_at)}. Their past punches are added to attendance once linked.`}>
      <div className="form">
        {error && <Alert>{error}</Alert>}
        <div className="search-box"><Search /><input autoFocus value={q} onChange={(e) => setQ(e.target.value)} placeholder={`Search ${row.branch_name} members by name, phone or ID`} /></div>
        <div className="stack" style={{ gap: 4 }}>
          {data?.data.filter((x) => x.branch_id === row.branch_id).map((x) => (
            <button key={x.id} type="button" className="health-row" style={{ justifyContent: 'space-between' }} disabled={m.isPending} onClick={() => m.mutate(x.id)}>
              <Person size="sm" name={x.full_name} detail={`${x.member_code}${x.biometric_id ? ` · already fingerprint no. ${x.biometric_id}` : ''}`} />
              <span className="badge accent"><Link2 />Link</span>
            </button>
          ))}
          {term.length >= 2 && data && !data.data.some((x) => x.branch_id === row.branch_id) && <div className="faint">No {row.branch_name} member found.</div>}
        </div>
      </div>
    </Dialog>
  );
}

export function BiometricPanel() {
  const { can } = useAuth();
  const [editing, setEditing] = useState<Device | 'new' | null>(null);
  const [prefill, setPrefill] = useState<string | undefined>();
  const [linking, setLinking] = useState<Unmatched | null>(null);
  const { data } = useQuery({ queryKey: ['bio-devices'], queryFn: () => api.get<{ devices: Device[]; waiting: { serial: string; ip: string; lastSeen: string }[] }>('/biometric/devices'), refetchInterval: 15_000 });
  const { data: unmatched } = useQuery({ queryKey: ['bio-unmatched'], queryFn: () => api.get<Unmatched[]>('/biometric/unmatched') });
  const { data: punches } = useQuery({ queryKey: ['bio-punches'], queryFn: () => api.get<any[]>('/biometric/punches'), refetchInterval: 15_000 });
  const manage = can('devices.manage');

  return (
    <div className="stack">
      {data?.waiting.length ? (
        <Alert tone="warning">
          {data.waiting.map((w) => (
            <span key={w.serial} className="row wrap" style={{ gap: 8 }}>
              A scanner with serial <b>{w.serial}</b> is trying to connect ({relative(w.lastSeen)}).
              {manage && <Button size="sm" onClick={() => { setPrefill(w.serial); setEditing('new'); }}>Add it</Button>}
            </span>
          ))}
        </Alert>
      ) : null}

      <Card title="Fingerprint scanners" icon={<Fingerprint />} sub="Members put a finger on the scanner at the door; entry and exit times land in Attendance automatically."
        actions={manage && <Button size="sm" icon={<Plus />} onClick={() => { setPrefill(undefined); setEditing('new'); }}>Add scanner</Button>}>
        {!data ? <Skeleton h={120} /> : !data.devices.length ? <Empty icon={<Fingerprint />} title="No scanners yet">Add the scanner at each branch entrance.</Empty> : (
          <div className="grid g-2">
            {data.devices.map((d) => (
              <div key={d.id} className="device-card">
                <div className="row between">
                  <div className="row" style={{ gap: 10 }}>
                    <span className={`device-dot ${!d.is_active ? 'off' : online(d) ? 'on' : 'idle'}`} />
                    <div><b>{d.name}</b><div className="faint" style={{ fontSize: 12 }}>{d.branch_name} · {d.connection === 'push' ? `Direct · SN ${d.serial_number}` : 'Through gym PC'}</div></div>
                  </div>
                  {manage && <Button size="sm" variant="ghost" icon={<Pencil />} aria-label={`Edit ${d.name}`} onClick={() => setEditing(d)} />}
                </div>
                <div className="stat-strip">
                  <div><div className="k">Status</div><div className="v" style={{ fontSize: 14 }}>{!d.is_active ? 'Switched off' : online(d) ? <span className="row" style={{ gap: 5, color: 'var(--success)' }}><Wifi size={14} />Online</span> : <span className="row" style={{ gap: 5, color: 'var(--warning)' }}><WifiOff size={14} />{d.last_seen_at ? `Seen ${relative(d.last_seen_at)}` : 'Never connected'}</span>}</div></div>
                  <div><div className="k">Punches today</div><div className="v" style={{ fontSize: 14 }}>{d.punches_today}</div></div>
                  <div><div className="k">Last punch</div><div className="v" style={{ fontSize: 14 }}>{d.last_punch_at ? relative(d.last_punch_at) : '–'}</div></div>
                </div>
                {d.connection === 'bridge' && manage && <RotateKey device={d} />}
              </div>
            ))}
          </div>
        )}
      </Card>

      <div className="grid g-2">
        <Card title="Fingerprints not linked yet" icon={<Link2 />} sub="Numbers enrolled on a scanner that aren't matched to a member. Link each once; their punches then count.">
          {!unmatched ? <Skeleton h={160} /> : !unmatched.length ? <Empty icon={<CheckCircle2 />} title="Every fingerprint is linked" /> : (
            <table className="tbl"><thead><tr><th>No.</th><th>Branch</th><th className="r">Punches</th><th>Last seen</th><th /></tr></thead>
              <tbody>{unmatched.map((u) => (
                <tr key={`${u.branch_id}:${u.user_pin}`}>
                  <td><b className="num">#{u.user_pin}</b></td><td className="muted">{u.branch_name}</td><td className="r num">{u.punches}</td><td className="muted">{relative(u.last_at)}</td>
                  <td>{can('members.write') && <Button size="sm" icon={<Link2 />} onClick={() => setLinking(u)}>Link member</Button>}</td>
                </tr>
              ))}</tbody></table>
          )}
        </Card>
        <Card title="Latest punches" icon={<Fingerprint />} sub="Straight from the scanners, newest first">
          {!punches ? <Skeleton h={160} /> : !punches.length ? <Empty title="No punches yet" /> : (
            <table className="tbl"><tbody>{punches.slice(0, 12).map((p) => (
              <tr key={p.id}>
                <td className="num muted" style={{ whiteSpace: 'nowrap' }}>{dateTime(p.punched_at)}</td>
                <td>{p.member_name ? <b>{p.member_name}</b> : <span className="faint">No. {p.user_pin}</span>}<div className="faint" style={{ fontSize: 12 }}>{p.device_name}</div></td>
                <td className="r"><span className={`badge ${RESULT[p.result]?.tone ?? 'neutral'}`}>{RESULT[p.result]?.label ?? p.result}</span></td>
              </tr>
            ))}</tbody></table>
          )}
        </Card>
      </div>

      {editing && <DeviceDialog device={editing === 'new' ? null : editing} prefillSerial={prefill} onClose={() => setEditing(null)} />}
      {linking && <LinkDialog row={linking} onClose={() => setLinking(null)} />}
    </div>
  );
}

function RotateKey({ device }: { device: Device }) {
  const [key, setKey] = useState<string | null>(null);
  const m = useMutation({ mutationFn: () => api.post<{ apiKey: string }>(`/biometric/devices/${device.id}/rotate-key`), onSuccess: (r) => setKey(r.apiKey) });
  return (
    <>
      <Button size="sm" icon={<KeyRound />} loading={m.isPending} onClick={() => m.mutate()}>{device.has_key ? 'Issue a new key' : 'Issue key'}</Button>
      {key && (
        <Dialog open onClose={() => setKey(null)} title="New device key" sub="The old key stops working now. Put this one into the bridge program." footer={<Button variant="primary" onClick={() => setKey(null)}>Done</Button>}>
          <Copyable value={key} />
        </Dialog>
      )}
    </>
  );
}
