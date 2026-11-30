import { useState, type FormEvent } from 'react';
import { useLocation } from 'react-router-dom';
import { useMutation, useQuery } from '@tanstack/react-query';
import { Construction, KeyRound } from 'lucide-react';
import { api, ApiError } from '../../lib/api';
import { useAuth } from '../../lib/auth';
import { useToast } from '../../lib/ui';
import { Alert, Button, Card, Empty, Field } from '../../components/ui';
import { Backdrop, LyftLockup, LyftMark } from '../../components/brand';
import { NAV, PHASE_LABEL } from '../../components/layout/nav';

const DEMO = [
  ['murali@lyftgo.in', 'Owner'],
  ['meera@lyftgo.in', 'Branch Manager · LYFT'],
  ['sneha@lyftgo.in', 'Front Desk · LYFT'],
  ['counter@lyftgo.in', 'Café & salon counter'],
];

export function LoginPage() {
  const { login } = useAuth();
  const [identifier, setIdentifier] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  // only offer the demo staff where this server has them (a practice copy of real members has its own login)
  const { data: demo } = useQuery({ queryKey: ['auth-demo'], queryFn: () => api.get<{ demo: boolean }>('/auth/demo'), enabled: import.meta.env.DEV, retry: false });
  const submit = async (e?: FormEvent, id = identifier, pw = password) => {
    e?.preventDefault();
    setBusy(true);
    setError('');
    try {
      // close the phone's keyboard before the dashboard draws (it would otherwise cover half of it)
      (document.activeElement as HTMLElement | null)?.blur();
      await login(id, pw);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not sign in');
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="login">
      <Backdrop variant="login" />
      <header className="login-top">
        <LyftLockup sub="GO · Gym CRM" />
        <span className="branches">LYFT · Marripalem · Simhachalam</span>
      </header>
      <main className="login-center">
        <form className="login-glass" onSubmit={submit}>
          <span className="lyft-tile"><LyftMark size={30} /></span>
          <h1>Welcome back</h1>
          <p className="lede">Sign in to run your branches: members, payments and the front desk.</p>
          {error && <Alert>{error}</Alert>}
          <Field label="Email or phone"><input className="input" autoFocus autoComplete="username" placeholder="you@lyftgo.in" value={identifier} onChange={(e) => setIdentifier(e.target.value)} /></Field>
          <Field label="Password"><input className="input" type="password" autoComplete="current-password" placeholder="••••••••" value={password} onChange={(e) => setPassword(e.target.value)} /></Field>
          <Button variant="primary" size="lg" className="block" loading={busy} type="submit">Sign in</Button>
          {import.meta.env.DEV && demo?.demo && (
            <div className="stack" style={{ gap: 8 }}>
              <div className="section-label">Demo accounts · password Lyft@2026</div>
              <div className="demo-accounts">
                {DEMO.map(([email, role]) => (
                  <button type="button" key={email} onClick={() => { setIdentifier(email); setPassword('Lyft@2026'); submit(undefined, email, 'Lyft@2026'); }}>
                    <span>{email}</span><span>{role}</span>
                  </button>
                ))}
              </div>
            </div>
          )}
        </form>
      </main>
      <footer className="login-foot">
        <span>Staff access only · every sign-in is recorded</span>
        <span>Members use the <b>LYFT GO</b> app</span>
      </footer>
    </div>
  );
}

export function AccountPage() {
  const toast = useToast();
  const { me, refreshMe } = useAuth();
  const [currentPassword, setCurrent] = useState('');
  const [newPassword, setNew] = useState('');
  const [confirm, setConfirm] = useState('');
  const [error, setError] = useState('');
  const m = useMutation({
    mutationFn: () => api.post('/auth/change-password', { currentPassword, newPassword }),
    onSuccess: () => { toast('success', 'Password changed'); setCurrent(''); setNew(''); setConfirm(''); refreshMe(); },
    onError: (e) => setError(e instanceof ApiError ? (e.details?.[0]?.message ?? e.message) : 'Failed'),
  });
  return (
    <div className="page" style={{ maxWidth: 560 }}>
      <div className="page-head"><div><h1>Your account</h1><div className="sub">{me?.full_name} · {me?.email}</div></div></div>
      {me?.must_change_password && <Alert tone="warning">You're using a temporary password. Please set your own.</Alert>}
      <Card title="Change password" icon={<KeyRound />}>
        <form className="form" onSubmit={(e) => { e.preventDefault(); setError(''); if (newPassword !== confirm) { setError('Passwords do not match'); return; } m.mutate(); }}>
          {error && <Alert>{error}</Alert>}
          <Field label="Current password"><input className="input" type="password" value={currentPassword} onChange={(e) => setCurrent(e.target.value)} /></Field>
          <Field label="New password" hint="At least 8 characters"><input className="input" type="password" value={newPassword} onChange={(e) => setNew(e.target.value)} /></Field>
          <Field label="Confirm new password"><input className="input" type="password" value={confirm} onChange={(e) => setConfirm(e.target.value)} /></Field>
          <div><Button variant="primary" type="submit" loading={m.isPending}>Update password</Button></div>
        </form>
      </Card>
    </div>
  );
}

export function PlannedPage() {
  const { pathname } = useLocation();
  const item = NAV.flatMap((g) => g.items).find((i) => i.to === pathname);
  return (
    <div className="page">
      <Card>
        <Empty icon={<Construction size={20} />} title={`${item?.label ?? 'This module'} is planned`}>
          It ships in {item?.phase ? PHASE_LABEL[item.phase] : 'a later phase'} and will plug into the same members, branches and billing records you're using now, with no data migration needed.
        </Empty>
      </Card>
    </div>
  );
}

export function NotFoundPage() {
  return <div className="page"><Card><Empty title="Page not found" /></Card></div>;
}
