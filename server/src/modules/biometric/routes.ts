import express, { Router, type Request } from 'express';
import { z } from 'zod';
import { one, pool, query, tx } from '../../db/pool.js';
import { assertBranch, auth, branchScope, can } from '../../lib/auth.js';
import { audit } from '../../lib/audit.js';
import { badRequest, conflict, notFound, unauthorized } from '../../lib/errors.js';
import { uuid } from '../../lib/http.js';
import { deviceByKey, hashKey, ingest, newDeviceKey, parseDeviceTime, replayUnknown, type Device, type PunchInput } from './service.js';

// ============================================================================
// 1. ZKTeco / eSSL "ADMS" push protocol (the scanner calls us).
//
// On the scanner: Menu → Comm → Cloud Server Setting → Server address = the
// CRM's address, Port = 80 (or the port the CRM is served on). The scanner
// then polls /iclock/cdata and /iclock/getrequest and uploads punches as
// tab-separated ATTLOG lines. It identifies itself only by serial number,
// so a scanner must be added under Attendance → Fingerprint devices first.
// ============================================================================

export const iclockRouter = Router();
iclockRouter.use(express.text({ type: () => true, limit: '2mb' }));

/** Scanners that called in but haven't been added yet, so staff can see them. */
const waiting = new Map<string, { serial: string; ip: string; lastSeen: string }>();

async function deviceBySerial(req: Request): Promise<Device & { att_stamp: string } | null> {
  const sn = String(req.query.SN ?? '').trim();
  if (!sn) return null;
  const d = await one(`SELECT * FROM biometric_devices WHERE upper(serial_number) = upper($1) AND connection = 'push'`, [sn]);
  if (!d || !d.is_active) {
    if (!d) waiting.set(sn.toUpperCase(), { serial: sn, ip: req.ip ?? '', lastSeen: new Date().toISOString() });
    return null;
  }
  await pool.query(`UPDATE biometric_devices SET last_seen_at = now(), last_ip = $2 WHERE id = $1`, [d.id, req.ip ?? null]);
  return d;
}

const text = (res: express.Response, body: string) => res.type('text/plain').send(body);

// Handshake: the scanner asks for its settings.
iclockRouter.get('/cdata', async (req, res) => {
  const d = await deviceBySerial(req);
  if (!d) return text(res, 'OK');
  text(res, [
    `GET OPTION FROM: ${req.query.SN}`,
    `ATTLOGStamp=${d.att_stamp}`,
    'OPERLOGStamp=9999',
    'ATTPHOTOStamp=None',
    'ErrorDelay=30',
    'Delay=10',
    'TransTimes=00:00;14:05',
    'TransInterval=1',
    'TransFlag=TransData AttLog',
    'Realtime=1',
    'Encrypt=None',
  ].join('\n'));
});

// Uploads: ATTLOG lines are "PIN\tYYYY-MM-DD HH:MM:SS\tSTATUS\tVERIFY\t...". Everything else is acknowledged and ignored.
iclockRouter.post('/cdata', async (req, res) => {
  const d = await deviceBySerial(req);
  if (!d) return text(res, 'OK');
  const table = String(req.query.table ?? '').toUpperCase();
  const lines = String(req.body ?? '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (table !== 'ATTLOG') return text(res, `OK: ${lines.length}`);
  const punches: PunchInput[] = [];
  for (const line of lines) {
    const [pin, time, status, verify] = line.split('\t');
    const at = time ? parseDeviceTime(time) : null;
    if (pin && at) punches.push({ pin, at, status: status ? Number(status) : null, verify: verify ? Number(verify) : null });
  }
  await tx(async (c) => {
    await ingest(c, d, punches);
    const stamp = Number(req.query.Stamp);
    if (Number.isFinite(stamp) && stamp > 0) await c.query(`UPDATE biometric_devices SET att_stamp = GREATEST(att_stamp, $2) WHERE id = $1`, [d.id, stamp]);
  });
  text(res, `OK: ${lines.length}`);
});

// Command polling: we never send commands to the scanner.
iclockRouter.get('/getrequest', async (req, res) => { await deviceBySerial(req); text(res, 'OK'); });
iclockRouter.post('/devicecmd', (_req, res) => text(res, 'OK'));
iclockRouter.all('/{*rest}', (_req, res) => text(res, 'OK'));

// ============================================================================
// 2. Bridge API (a program on the gym PC calls us with the device's key).
//    For scanners that can't push, or punches read from eTimeTrackLite etc.
// ============================================================================

export const bridgeRouter = Router();
const bridgeSchema = z.object({
  punches: z.array(z.object({
    userId: z.union([z.string(), z.number()]).transform(String),
    time: z.string().min(10),
    status: z.coerce.number().int().optional().nullable(),
  })).max(1000),
});

bridgeRouter.post('/punches', async (req, res) => {
  const key = req.get('x-device-key');
  const d = key ? await deviceByKey(key) : null;
  if (!d) throw unauthorized('Unknown or disabled device key');
  const body = bridgeSchema.parse(req.body);
  const punches: PunchInput[] = [];
  const rejected: string[] = [];
  for (const p of body.punches) {
    const at = parseDeviceTime(p.time);
    if (at) punches.push({ pin: p.userId, at, status: p.status ?? null });
    else rejected.push(p.time);
  }
  await pool.query(`UPDATE biometric_devices SET last_seen_at = now(), last_ip = $2 WHERE id = $1`, [d.id, req.ip ?? null]);
  const counts = await tx((c) => ingest(c, d, punches));
  res.json({ ok: true, ...counts, rejected: rejected.length });
});

// ============================================================================
// 3. Staff screens: devices, unmatched fingerprints, linking.
// ============================================================================

export const biometricRouter = Router();

biometricRouter.get('/devices', can('attendance.read'), async (req, res) => {
  const devices = await query(
    `SELECT d.id, d.branch_id, b.name AS branch_name, d.name, d.connection, d.serial_number, d.punch_mode, d.is_active,
            d.last_seen_at, d.last_punch_at, d.last_ip, d.created_at, (d.api_key_hash IS NOT NULL) AS has_key,
            (SELECT count(*) FROM biometric_punches p WHERE p.device_id = d.id AND p.punched_at >= current_date)::int AS punches_today,
            (SELECT count(DISTINCT p.user_pin) FROM biometric_punches p WHERE p.device_id = d.id AND p.result = 'unknown_user')::int AS unknown_users
       FROM biometric_devices d JOIN branches b ON b.id = d.branch_id
      WHERE d.organization_id = $1 AND d.branch_id = ANY($2) ORDER BY b.name, d.name`,
    [auth(req).orgId, branchScope(req)],
  );
  const known = new Set(devices.map((d) => String(d.serial_number ?? '').toUpperCase()));
  // Scanners knocking before anyone added them could be any branch's: only the owner sees them, so a
  // branch can't claim another branch's new scanner (its punches would land in the wrong branch).
  res.json({ devices, waiting: auth(req).allBranches ? [...waiting.values()].filter((w) => !known.has(w.serial.toUpperCase())) : [] });
});

const deviceSchema = z.object({
  branchId: uuid,
  name: z.string().trim().min(2).max(60),
  connection: z.enum(['push', 'bridge']),
  serialNumber: z.string().trim().max(40).optional().nullable(),
  punchMode: z.enum(['toggle', 'device_status']).default('toggle'),
  isActive: z.boolean().default(true),
});

biometricRouter.post('/devices', can('devices.manage'), async (req, res) => {
  const b = deviceSchema.parse(req.body);
  assertBranch(req, b.branchId);
  if (b.connection === 'push' && !b.serialNumber) throw badRequest('Enter the scanner’s serial number (Menu → System info → Device info)');
  if (b.serialNumber && (await one(`SELECT 1 FROM biometric_devices WHERE upper(serial_number) = upper($1)`, [b.serialNumber]))) {
    throw conflict('A scanner with this serial number is already added');
  }
  const key = b.connection === 'bridge' ? newDeviceKey() : null;
  const row = await tx(async (c) => {
    const d = await one(
      `INSERT INTO biometric_devices (organization_id, branch_id, name, connection, serial_number, api_key_hash, punch_mode, is_active)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id, name`,
      [auth(req).orgId, b.branchId, b.name, b.connection, b.serialNumber || null, key ? hashKey(key) : null, b.punchMode, b.isActive],
      c,
    );
    await audit(c, req, { action: 'device.added', entityType: 'biometric_device', entityId: d.id, branchId: b.branchId, summary: `Fingerprint scanner “${b.name}” added` });
    return d;
  });
  if (b.serialNumber) waiting.delete(b.serialNumber.toUpperCase());
  res.status(201).json({ ...row, apiKey: key });
});

biometricRouter.put('/devices/:id', can('devices.manage'), async (req, res) => {
  const id = uuid.parse(req.params.id);
  const b = deviceSchema.omit({ connection: true }).parse(req.body);
  assertBranch(req, b.branchId);
  const d = await one(`SELECT * FROM biometric_devices WHERE id = $1 AND organization_id = $2`, [id, auth(req).orgId]);
  if (!d) throw notFound('Device');
  await tx(async (c) => {
    await c.query(`UPDATE biometric_devices SET branch_id = $2, name = $3, serial_number = $4, punch_mode = $5, is_active = $6 WHERE id = $1`,
      [id, b.branchId, b.name, b.serialNumber || d.serial_number, b.punchMode, b.isActive]);
    await audit(c, req, { action: 'device.updated', entityType: 'biometric_device', entityId: id, branchId: b.branchId, summary: `Fingerprint scanner “${b.name}” updated`,
      before: { punch_mode: d.punch_mode, is_active: d.is_active }, after: { punch_mode: b.punchMode, is_active: b.isActive } });
  });
  res.json({ ok: true });
});

biometricRouter.post('/devices/:id/rotate-key', can('devices.manage'), async (req, res) => {
  const id = uuid.parse(req.params.id);
  const key = newDeviceKey();
  const row = await one(`UPDATE biometric_devices SET api_key_hash = $3 WHERE id = $1 AND organization_id = $2 AND connection = 'bridge' RETURNING id, branch_id, name`,
    [id, auth(req).orgId, hashKey(key)]);
  if (!row) throw notFound('Bridge device');
  assertBranch(req, row.branch_id);
  res.json({ apiKey: key });
});

/** Fingerprint numbers the scanner knows but the CRM doesn't: staff link each to a member once. */
biometricRouter.get('/unmatched', can('attendance.read'), async (req, res) => {
  res.json(await query(
    `SELECT p.branch_id, b.name AS branch_name, p.user_pin, count(*)::int AS punches, min(p.punched_at) AS first_at, max(p.punched_at) AS last_at,
            string_agg(DISTINCT d.name, ', ') AS devices
       FROM biometric_punches p JOIN branches b ON b.id = p.branch_id JOIN biometric_devices d ON d.id = p.device_id
      WHERE p.organization_id = $1 AND p.branch_id = ANY($2) AND p.result = 'unknown_user'
      GROUP BY p.branch_id, b.name, p.user_pin ORDER BY max(p.punched_at) DESC LIMIT 200`,
    [auth(req).orgId, branchScope(req)],
  ));
});

biometricRouter.post('/link', can('members.write'), async (req, res) => {
  const b = z.object({ branchId: uuid, pin: z.string().trim().min(1).max(20), memberId: uuid }).parse(req.body);
  assertBranch(req, b.branchId);
  const result = await tx(async (c) => {
    const m = await one(`SELECT m.id, m.branch_id, m.biometric_id, u.full_name FROM members m JOIN users u ON u.id = m.user_id WHERE m.id = $1 AND m.organization_id = $2`,
      [b.memberId, auth(req).orgId], c);
    if (!m) throw notFound('Member');
    if (m.branch_id !== b.branchId) throw badRequest(`${m.full_name} is a member of another branch`);
    const taken = await one(`SELECT u.full_name FROM members x JOIN users u ON u.id = x.user_id WHERE x.branch_id = $1 AND x.biometric_id = $2 AND x.id <> $3`, [b.branchId, b.pin, m.id], c);
    if (taken) throw conflict(`Fingerprint no. ${b.pin} already belongs to ${taken.full_name}`);
    await c.query(`UPDATE members SET biometric_id = $2, updated_at = now() WHERE id = $1`, [m.id, b.pin]);
    const replayed = await replayUnknown(c, b.branchId, b.pin);
    await audit(c, req, { action: 'member.biometric_linked', entityType: 'member', entityId: m.id, branchId: b.branchId,
      summary: `Fingerprint no. ${b.pin} linked to ${m.full_name}${replayed ? ` (${replayed} earlier punches added)` : ''}`, before: { biometric_id: m.biometric_id }, after: { biometric_id: b.pin } });
    return { replayed };
  });
  res.json(result);
});

biometricRouter.get('/punches', can('attendance.read'), async (req, res) => {
  const { deviceId } = z.object({ deviceId: uuid.optional() }).parse(req.query);
  res.json(await query(
    `SELECT p.id, p.user_pin, p.punched_at, p.result, p.device_status, d.name AS device_name, u.full_name AS member_name, m.member_code
       FROM biometric_punches p JOIN biometric_devices d ON d.id = p.device_id
       LEFT JOIN members m ON m.id = p.member_id LEFT JOIN users u ON u.id = m.user_id
      WHERE p.organization_id = $1 AND p.branch_id = ANY($2) AND ($3::uuid IS NULL OR p.device_id = $3)
      ORDER BY p.punched_at DESC LIMIT 50`,
    [auth(req).orgId, branchScope(req), deviceId ?? null],
  ));
});
