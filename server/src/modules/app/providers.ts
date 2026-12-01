import crypto, { type KeyObject } from 'node:crypto';
import jwt from 'jsonwebtoken';
import { config } from '../../config.js';
import { HttpError } from '../../lib/errors.js';

/*
 * Sign in with Apple and Google: checking the ID tokens the app gets from them, and Apple's token exchange and
 * revocation. No SDKs: each provider publishes its signing keys (JWKS), and a token is accepted only when its
 * signature, issuer, audience (the app's own ids) and expiry check out. Apple's tokens also carry a nonce the CRM
 * issued (single use, 10 minutes). Google's free sign-in library can't pass a nonce, so a Google token rests on its
 * audience and its one-hour life.
 */

export type Provider = 'apple' | 'google';
export type ProviderIdentity = { subject: string; email: string | null; emailVerified: boolean; privateEmail: boolean; audience: string };

const ISSUERS: Record<Provider, [string, ...string[]]> = {
  apple: ['https://appleid.apple.com'],
  google: ['https://accounts.google.com', 'accounts.google.com'],
};

// ----------------------------------------------------------------- signing keys --

type KeySet = { at: number; keys: Map<string, KeyObject> };
const keySets = new Map<string, KeySet>();

async function fetchKeys(url: string): Promise<KeySet> {
  const r = await fetch(url, { signal: AbortSignal.timeout(8000) });
  if (!r.ok) throw new HttpError(502, 'provider_unreachable', 'Couldn’t check the sign-in. Try again in a minute.');
  const body = (await r.json()) as { keys: (JsonWebKey & { kid: string })[] };
  const keys = new Map(body.keys.map((k) => [k.kid, crypto.createPublicKey({ key: k, format: 'jwk' })]));
  const set = { at: Date.now(), keys };
  keySets.set(url, set);
  return set;
}

/** The provider's key with this id: cached for an hour, fetched again (at most once a minute) for a key not seen yet. */
async function keyFor(url: string, kid: string) {
  let set = keySets.get(url);
  if (!set || Date.now() - set.at > 3600_000 || (!set.keys.has(kid) && Date.now() - set.at > 60_000)) set = await fetchKeys(url);
  const key = set.keys.get(kid);
  if (!key) throw new HttpError(401, 'invalid_token', 'That sign-in couldn’t be checked. Try again.');
  return key;
}

// ----------------------------------------------------------------------- nonces --

const NONCE_MINUTES = 10;
const nonceKey = () => crypto.createHmac('sha256', config.jwtSecret).update('lyft-go/sign-in-nonce').digest();
const usedNonces = new Map<string, number>();

/** A nonce for Sign in with Apple: `<time>.<random>.<mac>`, so the CRM can tell it issued it without storing it. */
export function issueNonce() {
  const body = `${Date.now()}.${crypto.randomBytes(12).toString('base64url')}`;
  return `${body}.${crypto.createHmac('sha256', nonceKey()).update(body).digest('base64url').slice(0, 22)}`;
}

function takeNonce(nonce: string) {
  const [ts, rand, mac] = nonce.split('.');
  const body = `${ts}.${rand}`;
  const expected = crypto.createHmac('sha256', nonceKey()).update(body).digest('base64url').slice(0, 22);
  const age = Date.now() - Number(ts);
  if (!mac || mac.length !== expected.length || !crypto.timingSafeEqual(Buffer.from(mac), Buffer.from(expected)) || !(age >= 0 && age < NONCE_MINUTES * 60_000)) return false;
  if (usedNonces.has(nonce)) return false;
  for (const [n, at] of usedNonces) if (Date.now() - at > NONCE_MINUTES * 60_000) usedNonces.delete(n);
  usedNonces.set(nonce, Date.now());
  return true;
}

// ------------------------------------------------------------------ ID tokens --

const truthy = (v: unknown) => v === true || v === 'true';

/** Checks an Apple or Google ID token and returns who it is. Throws 401 for anything that doesn't check out. */
export async function verifyIdToken(provider: Provider, token: string, nonce?: string): Promise<ProviderIdentity> {
  const audiences = provider === 'apple' ? config.signIn.appleAudiences : config.signIn.googleAudiences;
  if (!audiences.length) throw new HttpError(503, 'provider_off', `${provider === 'apple' ? 'Apple' : 'Google'} sign-in isn’t set up yet. Use your phone number.`);
  const decoded = jwt.decode(token, { complete: true });
  const kid = decoded && typeof decoded === 'object' ? decoded.header.kid : undefined;
  if (!kid) throw new HttpError(401, 'invalid_token', 'That sign-in couldn’t be checked. Try again.');
  const key = await keyFor(provider === 'apple' ? config.signIn.appleJwksUrl : config.signIn.googleJwksUrl, kid);
  let claims: jwt.JwtPayload;
  try {
    claims = jwt.verify(token, key, { algorithms: ['RS256'], issuer: ISSUERS[provider], audience: audiences as [string, ...string[]] }) as jwt.JwtPayload;
  } catch {
    throw new HttpError(401, 'invalid_token', 'That sign-in has run out or couldn’t be checked. Try again.');
  }
  if (provider === 'apple') {
    // the app passed the CRM's nonce to Apple; Apple returns it as given (or hashed, on some paths)
    const sent = nonce ?? '';
    const hashed = crypto.createHash('sha256').update(sent).digest('hex');
    if (!sent || !(claims.nonce === sent || claims.nonce === hashed) || !takeNonce(sent)) {
      throw new HttpError(401, 'invalid_token', 'That sign-in couldn’t be checked. Try again.');
    }
  }
  if (!claims.sub) throw new HttpError(401, 'invalid_token', 'That sign-in couldn’t be checked. Try again.');
  const email = typeof claims.email === 'string' ? claims.email.toLowerCase() : null;
  return {
    subject: String(claims.sub),
    email,
    emailVerified: !!email && truthy(claims.email_verified),
    privateEmail: truthy(claims.is_private_email) || !!email?.endsWith('@privaterelay.appleid.com'),
    audience: Array.isArray(claims.aud) ? claims.aud[0] : String(claims.aud),
  };
}

// ------------------------------------------------------- Apple: exchange, revoke --

export const appleKeyReady = () => !!(config.signIn.appleTeamId && config.signIn.appleKeyId && config.signIn.applePrivateKey);

function appleClientSecret() {
  return jwt.sign({}, config.signIn.applePrivateKey!, {
    algorithm: 'ES256', keyid: config.signIn.appleKeyId!, issuer: config.signIn.appleTeamId!,
    audience: 'https://appleid.apple.com', subject: config.signIn.appleClientId, expiresIn: '5m',
  });
}

async function applePost(path: string, form: Record<string, string>) {
  const r = await fetch(`${config.signIn.appleAuthBase}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: config.signIn.appleClientId, client_secret: appleClientSecret(), ...form }),
    signal: AbortSignal.timeout(10_000),
  });
  if (!r.ok) throw new Error(`Apple ${path}: ${r.status} ${(await r.text()).slice(0, 200)}`);
  return r.status === 200 ? r.json().catch(() => ({})) : {};
}

/** Trades the one-time authorization code for a refresh token (kept sealed, only to revoke it later). */
export async function appleRefreshToken(authorizationCode: string): Promise<string | null> {
  if (!appleKeyReady()) return null;
  const body = (await applePost('/auth/token', { code: authorizationCode, grant_type: 'authorization_code' })) as { refresh_token?: string };
  return body.refresh_token ? seal(body.refresh_token) : null;
}

/** Revokes a stored Apple sign-in (account deleted or Apple removed from it). Never throws: deletion goes ahead. */
export async function revokeApple(sealed: string | null | undefined) {
  if (!sealed || !appleKeyReady()) return false;
  try {
    await applePost('/auth/revoke', { token: unseal(sealed), token_type_hint: 'refresh_token' });
    return true;
  } catch (e) {
    console.error('Apple revoke failed:', (e as Error).message);
    return false;
  }
}

// ----------------------------------------------------- sealing stored secrets --

const sealKey = () => crypto.createHmac('sha256', config.jwtSecret).update('lyft-go/seal').digest();

export function seal(text: string) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', sealKey(), iv);
  const out = Buffer.concat([c.update(text, 'utf8'), c.final()]);
  return `v1.${iv.toString('base64url')}.${out.toString('base64url')}.${c.getAuthTag().toString('base64url')}`;
}

export function unseal(sealed: string) {
  const [, iv, data, tag] = sealed.split('.');
  const d = crypto.createDecipheriv('aes-256-gcm', sealKey(), Buffer.from(iv, 'base64url'));
  d.setAuthTag(Buffer.from(tag, 'base64url'));
  return Buffer.concat([d.update(Buffer.from(data, 'base64url')), d.final()]).toString('utf8');
}
