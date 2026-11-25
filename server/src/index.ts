import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import cors from 'cors';
import helmet from 'helmet';
import rateLimit from 'express-rate-limit';
import { config } from './config.js';
import { limiter } from './lib/limits.js';
import { migrate } from './db/migrate.js';
import { authenticate, requireStaff } from './lib/auth.js';
import { errorHandler } from './lib/errors.js';
import { scheduleJobs } from './jobs/renewals.js';
import { authRouter } from './modules/auth/routes.js';
import { membersRouter } from './modules/members/routes.js';
import { membershipsRouter, plansRouter } from './modules/memberships/routes.js';
import { invoicesRouter, paymentsRouter } from './modules/billing/routes.js';
import { dashboardRouter } from './modules/dashboard/routes.js';
import { insightsRouter } from './modules/dashboard/insights.js';
import { adminRouter } from './modules/admin/routes.js';
import { commonRouter } from './modules/common/routes.js';
import { appRouter } from './modules/app/routes.js';
import { appAccountRouter, appSignInRouter, dayPassesRouter } from './modules/app/signin.js';
import { leadsRouter } from './modules/crm/leads.js';
import { communicationsRouter, followUpsRouter, templatesRouter } from './modules/crm/engagement.js';
import { segmentsRouter } from './modules/crm/segments.js';
import { attendanceRouter } from './modules/ops/attendance.js';
import { classesRouter } from './modules/ops/classes.js';
import { appointmentsRouter, ptRouter } from './modules/ops/appointments.js';
import { fitnessRouter } from './modules/fitness/routes.js';
import { outletsRouter } from './modules/outlets/routes.js';
import { announcementsRouter } from './modules/announcements/routes.js';
import { biometricRouter, bridgeRouter, iclockRouter } from './modules/biometric/routes.js';
import { expensesRouter } from './modules/business/expenses.js';
import { employeesRouter } from './modules/business/employees.js';
import { loyaltyRouter, referralsRouter } from './modules/engagement/routes.js';
import { eventsRouter } from './modules/events/routes.js';
import { campaignsRouter } from './modules/marketing/campaigns.js';
import { messagingRouter } from './modules/messaging/routes.js';
import { webhooksRouter } from './modules/messaging/webhooks.js';
import { invitationsPublicRouter } from './modules/marketing/invitations.js';
import { automationsRouter } from './modules/automation/routes.js';
import { reportsRouter } from './modules/reports/routes.js';

const app = express();
app.set('trust proxy', 1);
app.use(helmet({
  contentSecurityPolicy: { directives: { 'img-src': ["'self'", 'data:', 'blob:'] } },
}));
app.use(cors({ origin: config.corsOrigin }));
// Fingerprint scanners (ZKTeco / eSSL push protocol) talk plain text at /iclock, outside /api.
app.use('/iclock', rateLimit({ windowMs: 60_000, limit: 300, standardHeaders: true, legacyHeaders: false }), iclockRouter);
// Meta's and Amazon's delivery reports read the raw, signed body: before the JSON parser.
app.use('/api/webhooks', rateLimit({ windowMs: 60_000, limit: 1200, standardHeaders: true, legacyHeaders: false }), webhooksRouter);
app.use(express.json({ limit: '1mb' }));
app.use('/api', limiter(60_000, 600, 'Too many requests. Try again in {wait}.'));

app.get('/api/health', (_req, res) => {
  res.json({ ok: true });
});

app.use('/api/auth', authRouter);
app.use('/api/me', authenticate, appRouter);
// LYFT GO app sign-in by phone code (members and guests), the app account and the free day pass.
app.use('/api/app', appSignInRouter);
app.use('/api/app', authenticate, appAccountRouter);
// Gym-PC bridge programs forward fingerprint punches with a per-device key.
app.use('/api/biometric-bridge', bridgeRouter);

const staff = express.Router();
staff.use(authenticate, requireStaff);
staff.use('/members', membersRouter);
staff.use('/plans', plansRouter);
staff.use('/memberships', membershipsRouter);
staff.use('/payments', paymentsRouter);
staff.use('/invoices', invoicesRouter);
staff.use('/dashboard/insights', insightsRouter);
staff.use('/dashboard', dashboardRouter);
staff.use('/admin', adminRouter);
staff.use('/leads', leadsRouter);
staff.use('/follow-ups', followUpsRouter);
staff.use('/communications', communicationsRouter);
staff.use('/templates', templatesRouter);
staff.use('/segments', segmentsRouter);
staff.use('/attendance', attendanceRouter);
staff.use('/classes', classesRouter);
staff.use('/appointments', appointmentsRouter);
staff.use('/pt', ptRouter);
staff.use('/fitness', fitnessRouter);
staff.use('/outlets', outletsRouter);
staff.use('/announcements', announcementsRouter);
staff.use('/day-passes', dayPassesRouter);
staff.use('/biometric', biometricRouter);
staff.use('/expenses', expensesRouter);
staff.use('/employees', employeesRouter);
staff.use('/loyalty', loyaltyRouter);
staff.use('/referrals', referralsRouter);
staff.use('/events', eventsRouter);
staff.use('/campaigns', campaignsRouter);
staff.use('/messaging', messagingRouter);
staff.use('/automations', automationsRouter);
staff.use('/reports', reportsRouter);
staff.use('/', commonRouter);
app.use('/api', staff);

app.use('/api', (_req, res) => {
  res.status(404).json({ error: { code: 'not_found', message: 'Endpoint not found' } });
});

// Invitation links (a person's pass at /i/…, unsubscribe at /u/…) and the pictures emails load (/brand/…).
app.use(rateLimit({ windowMs: 60_000, limit: 300, standardHeaders: true, legacyHeaders: false, skip: (req) => !/^\/(i|u|brand)\//.test(req.path) }), invitationsPublicRouter);

// In production the server also serves the built web app, so the CRM is one address (web/dist from `npm run build`).
const webDist = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../web/dist');
if (fs.existsSync(path.join(webDist, 'index.html'))) {
  app.use(express.static(webDist, { index: false, maxAge: '7d', immutable: true, setHeaders: (res, file) => {
    if (file.endsWith('index.html')) res.setHeader('Cache-Control', 'no-cache');
  } }));
  app.get(/^\/(?!api\/|iclock\/).*/, (_req, res) => { res.setHeader('Cache-Control', 'no-cache'); res.sendFile(path.join(webDist, 'index.html')); });
}
app.use(errorHandler);

await migrate();
// JOBS=off: no reminders, automations or outgoing messages (a practice or staging copy holding real members' numbers)
if (process.env.JOBS !== 'off') scheduleJobs();
app.listen(config.port, () => console.log(`LYFT GO API listening on :${config.port}`));
