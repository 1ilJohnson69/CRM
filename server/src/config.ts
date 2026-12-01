import 'dotenv/config';
import { readFileSync } from 'node:fs';

function required(name: string, fallback?: string): string {
  const value = process.env[name] ?? fallback;
  if (!value) throw new Error(`Missing required environment variable ${name}`);
  return value;
}

const isProd = process.env.NODE_ENV === 'production';

const list = (v: string) => v.split(',').map((s) => s.trim()).filter(Boolean);
const readIfSet = (file?: string) => (file ? readFileSync(file, 'utf8') : null);

export const config = {
  isProd,
  port: Number(process.env.PORT ?? 4000),
  databaseUrl: required('DATABASE_URL', 'postgres://lyftgo:lyftgo@localhost:5432/lyftgo_crm'),
  jwtSecret: required('JWT_SECRET', isProd ? undefined : 'dev-only-secret-do-not-use-in-production'),
  accessTokenTtl: process.env.ACCESS_TOKEN_TTL ?? '15m',
  refreshTokenDays: Number(process.env.REFRESH_TOKEN_DAYS ?? 30),
  uploadDir: process.env.UPLOAD_DIR ?? new URL('../uploads/', import.meta.url).pathname,
  corsOrigin: (process.env.CORS_ORIGIN ?? 'http://localhost:5173').split(','),
  // LYFT GO app sign-in. Test numbers (ten digits) sign in with a fixed code and are sent nothing:
  // in development the app's demo numbers; in production only the App Review account's.
  app: {
    testPhones: (process.env.APP_TEST_PHONES ?? (isProd ? '' : '7032028429,9000000001,9000000002,9000000003,9000000004,9000000005,9000000006,9000000007,9000000008,9000000009'))
      .split(',').map((s) => s.replace(/\D/g, '')).filter((s) => s.length === 10),
    testCode: process.env.APP_TEST_CODE ?? '123456',
    // Bump when the privacy policy or terms change: people signing in again accept them again.
    policyVersion: process.env.APP_POLICY_VERSION ?? '2026-10',
    minAge: 18,
    dayPassDays: 7,
  },
  // Sign in with Apple and Google in the app. A token is accepted only if it was issued for one of the app's own ids
  // (the audiences); with no Google client ids set, Google sign-in answers "not set up yet". The Apple key (a .p8 from
  // the Apple Developer account, its id and the team id) lets the CRM revoke an Apple sign-in when the account is
  // deleted, as Apple requires; without it sign-in still works and there is nothing stored to revoke.
  signIn: {
    appleAudiences: list(process.env.APPLE_AUDIENCES ?? 'com.lyftcommunity.go'),
    googleAudiences: list(process.env.GOOGLE_CLIENT_IDS ?? ''),
    appleClientId: process.env.APPLE_CLIENT_ID ?? 'com.lyftcommunity.go',
    appleTeamId: process.env.APPLE_TEAM_ID || null,
    appleKeyId: process.env.APPLE_KEY_ID || null,
    applePrivateKey: (process.env.APPLE_PRIVATE_KEY ?? '').replace(/\\n/g, '\n') || readIfSet(process.env.APPLE_PRIVATE_KEY_FILE),
    // the checks point these at stand-ins
    appleJwksUrl: process.env.APPLE_JWKS_URL ?? 'https://appleid.apple.com/auth/keys',
    appleAuthBase: (process.env.APPLE_AUTH_BASE ?? 'https://appleid.apple.com').replace(/\/$/, ''),
    googleJwksUrl: process.env.GOOGLE_JWKS_URL ?? 'https://www.googleapis.com/oauth2/v3/certs',
  },
  // Messaging gateways are plain HTTPS webhooks so any WhatsApp/SMS/email
  // provider (or an adapter in front of one) can be plugged in. Secrets stay
  // server-side; the CRM only ever reports whether a channel is connected.
  messaging: Object.fromEntries(
    (['whatsapp', 'sms', 'email'] as const).map((ch) => {
      const prefix = `MESSAGING_${ch.toUpperCase()}`;
      return [ch, { url: process.env[`${prefix}_URL`] || null, token: process.env[`${prefix}_TOKEN`] || null, name: process.env[`${prefix}_PROVIDER`] || null }];
    }),
  ) as Record<'whatsapp' | 'sms' | 'email', { url: string | null; token: string | null; name: string | null }>,
  // The CRM's public address, for links in invitations (pass pages, unsubscribe). Production: https://crm.<domain>.
  publicUrl: (process.env.PUBLIC_URL ?? `http://localhost:${process.env.PORT ?? 4000}`).replace(/\/$/, ''),
  // WhatsApp Cloud API, straight to Meta: template messages, delivery reports and "Stop" replies. When set, WhatsApp
  // messages that carry a template go here; anything else keeps the gateway above or the manual queue.
  whatsapp: {
    token: process.env.WHATSAPP_TOKEN || null,
    phoneNumberId: process.env.WHATSAPP_PHONE_NUMBER_ID || null,
    businessAccountId: process.env.WHATSAPP_BUSINESS_ACCOUNT_ID || null,
    // signs Meta's webhook calls (X-Hub-Signature-256), and the token Meta echoes when the webhook is registered
    appSecret: process.env.WHATSAPP_APP_SECRET || null,
    verifyToken: process.env.WHATSAPP_VERIFY_TOKEN || null,
    // the approved authentication template the app's sign-in codes go out in (e.g. "lyft_signin_code")
    authTemplate: process.env.WHATSAPP_AUTH_TEMPLATE || null,
    authTemplateLanguage: process.env.WHATSAPP_AUTH_TEMPLATE_LANGUAGE ?? 'en',
    apiBase: (process.env.WHATSAPP_API_BASE ?? 'https://graph.facebook.com/v23.0').replace(/\/$/, ''),
  },
  // Email through Amazon SES (API v2, signed requests; no SDK). Bounces and complaints come back through SNS.
  ses: {
    region: process.env.SES_REGION ?? 'ap-south-1',
    accessKeyId: process.env.SES_ACCESS_KEY_ID || null,
    secretAccessKey: process.env.SES_SECRET_ACCESS_KEY || null,
    from: process.env.EMAIL_FROM || null, // e.g. "LYFT <hello@lyftgo.in>"
    replyTo: process.env.EMAIL_REPLY_TO || null,
    configurationSet: process.env.SES_CONFIGURATION_SET || null,
    // only notifications from these SNS topics are accepted
    snsTopicArns: (process.env.SES_SNS_TOPIC_ARNS ?? '').split(',').map((s) => s.trim()).filter(Boolean),
    endpoint: (process.env.SES_ENDPOINT || '').replace(/\/$/, '') || null, // the checks point this at a stand-in
  },
};
