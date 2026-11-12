import 'dotenv/config';

function required(name: string, fallback?: string): string {
  const value = process.env[name] ?? fallback;
  if (!value) throw new Error(`Missing required environment variable ${name}`);
  return value;
}

const isProd = process.env.NODE_ENV === 'production';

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
  // Messaging gateways are plain HTTPS webhooks so any WhatsApp/SMS/email
  // provider (or an adapter in front of one) can be plugged in. Secrets stay
  // server-side; the CRM only ever reports whether a channel is connected.
  messaging: Object.fromEntries(
    (['whatsapp', 'sms', 'email'] as const).map((ch) => {
      const prefix = `MESSAGING_${ch.toUpperCase()}`;
      return [ch, { url: process.env[`${prefix}_URL`] || null, token: process.env[`${prefix}_TOKEN`] || null, name: process.env[`${prefix}_PROVIDER`] || null }];
    }),
  ) as Record<'whatsapp' | 'sms' | 'email', { url: string | null; token: string | null; name: string | null }>,
};
