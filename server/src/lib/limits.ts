import rateLimit, { type Options } from 'express-rate-limit';

/**
 * A rate limit whose refusal is an ordinary API error ({ error: { code, message } }), so the CRM and
 * the app show the reason ("Too many sign-in attempts. Try again in 12 minutes.") instead of a
 * generic failure. `{wait}` in the message becomes the time left.
 */
export function limiter(windowMs: number, limit: number, message: string, extra: Partial<Options> = {}) {
  return rateLimit({
    windowMs,
    limit,
    standardHeaders: true,
    legacyHeaders: false,
    ...extra,
    handler: (req, res) => {
      const reset = (req as { rateLimit?: { resetTime?: Date } }).rateLimit?.resetTime;
      const seconds = Math.max(1, Math.ceil(((reset?.getTime() ?? Date.now() + windowMs) - Date.now()) / 1000));
      const wait = seconds < 90 ? `${seconds} seconds` : `${Math.ceil(seconds / 60)} minutes`;
      res.setHeader('Retry-After', String(seconds));
      res.status(429).json({ error: { code: 'rate_limited', message: message.replace('{wait}', wait) } });
    },
  });
}
