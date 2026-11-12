import crypto from 'node:crypto';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import type { RequestHandler, Request } from 'express';
import { config } from '../config.js';
import { one, query } from '../db/pool.js';
import { forbidden, unauthorized } from './errors.js';
import { PERMISSIONS, type Permission } from './permissions.js';

export interface AuthContext {
  userId: string;
  orgId: string;
  kind: 'staff' | 'member' | 'guest';
  fullName: string;
  roleKey: string | null;
  permissions: Set<string>;
  allBranches: boolean;
  branchIds: string[];
  memberId: string | null;
}

declare global {
  namespace Express {
    interface Request {
      auth?: AuthContext;
    }
  }
}

export const hashPassword = (plain: string) => bcrypt.hash(plain, 12);
export const verifyPassword = (plain: string, hash: string) => bcrypt.compare(plain, hash);

export function signAccessToken(userId: string, orgId: string) {
  return jwt.sign({ sub: userId, org: orgId }, config.jwtSecret, {
    expiresIn: config.accessTokenTtl as jwt.SignOptions['expiresIn'],
  });
}

export function newRefreshToken() {
  const token = crypto.randomBytes(48).toString('base64url');
  return { token, hash: sha256(token) };
}

export const sha256 = (value: string) => crypto.createHash('sha256').update(value).digest('hex');

// Human-friendly temporary password handed to a member at the desk.
export function temporaryPassword() {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghjkmnpqrstuvwxyz23456789';
  const bytes = crypto.randomBytes(10);
  return Array.from(bytes, (b) => alphabet[b % alphabet.length]).join('');
}

export async function loadAuthContext(userId: string): Promise<AuthContext | null> {
  const user = await one(
    `SELECT u.id, u.organization_id, u.kind, u.full_name, u.is_active,
            r.key AS role_key, COALESCE(r.all_branches, false) AS all_branches,
            m.id AS member_id, m.branch_id AS member_branch_id
       FROM users u
       LEFT JOIN roles r ON r.id = u.role_id
       LEFT JOIN members m ON m.user_id = u.id
      WHERE u.id = $1`,
    [userId],
  );
  if (!user || !user.is_active) return null;

  let permissions: string[] = [];
  let branchIds: string[] = [];
  if (user.kind === 'staff') {
    permissions = (
      await query(
        `SELECT rp.permission_key FROM role_permissions rp JOIN users u ON u.role_id = rp.role_id WHERE u.id = $1`,
        [userId],
      )
    ).map((r) => r.permission_key);
    // The owner always has every permission, including ones added in later versions.
    if (user.role_key === 'super_admin') permissions = PERMISSIONS.map((p) => p.key);
    branchIds = user.all_branches
      ? (await query(`SELECT id FROM branches WHERE organization_id = $1`, [user.organization_id])).map((r) => r.id)
      : (await query(`SELECT branch_id FROM staff_branches WHERE user_id = $1`, [userId])).map((r) => r.branch_id);
  } else if (user.member_branch_id) {
    branchIds = [user.member_branch_id];
  }

  return {
    userId: user.id,
    orgId: user.organization_id,
    kind: user.kind,
    fullName: user.full_name,
    roleKey: user.role_key,
    permissions: new Set(permissions),
    allBranches: user.all_branches,
    branchIds,
    memberId: user.member_id,
  };
}

export const authenticate: RequestHandler = async (req, _res, next) => {
  const header = req.headers.authorization;
  if (!header?.startsWith('Bearer ')) throw unauthorized();
  let payload: jwt.JwtPayload;
  try {
    payload = jwt.verify(header.slice(7), config.jwtSecret) as jwt.JwtPayload;
  } catch {
    throw unauthorized('Session expired');
  }
  const ctx = await loadAuthContext(String(payload.sub));
  if (!ctx) throw unauthorized('Account is inactive');
  req.auth = ctx;
  next();
};

export function auth(req: Request): AuthContext {
  if (!req.auth) throw unauthorized();
  return req.auth;
}

export const requireStaff: RequestHandler = (req, _res, next) => {
  if (auth(req).kind !== 'staff') throw forbidden();
  next();
};

export const requireMember: RequestHandler = (req, _res, next) => {
  if (!auth(req).memberId) throw forbidden('This endpoint is only available to members');
  next();
};

export function can(...perms: Permission[]): RequestHandler {
  return (req, _res, next) => {
    const ctx = auth(req);
    if (ctx.kind !== 'staff' || !perms.every((p) => ctx.permissions.has(p))) throw forbidden();
    next();
  };
}

/**
 * Branches the current request may touch. Honors the optional X-Branch-Id
 * header (the branch selector in the CRM) but never widens beyond the
 * staff member's assigned branches.
 */
export function branchScope(req: Request): string[] {
  const ctx = auth(req);
  const selected = req.header('x-branch-id');
  if (selected && selected !== 'all') {
    if (!ctx.branchIds.includes(selected)) throw forbidden('You do not have access to that branch');
    return [selected];
  }
  return ctx.branchIds;
}

export function assertBranch(req: Request, branchId: string) {
  if (!auth(req).branchIds.includes(branchId)) throw forbidden('You do not have access to that branch');
}

/**
 * For things that apply to every branch at once (plan prices, PT package prices, loyalty rules,
 * message templates): only staff who see every branch (the owner) may change them, whatever
 * permissions a role has been given.
 */
export function requireAllBranches(req: Request, what = 'this') {
  if (!auth(req).allBranches) throw forbidden(`Only the owner can change ${what}: it applies to every branch`);
}

/**
 * Whether the caller may edit or reset the password of another staff member. They must be
 * reachable (every branch they work at is one of the caller's), and hold no more access than
 * the caller: a branch login can never touch the owner, an all-branch role, or anyone with a
 * permission the caller lacks.
 */
export async function assertCanManageStaff(req: Request, targetId: string) {
  const ctx = auth(req);
  const t = await one(
    `SELECT u.id, r.key AS role_key, COALESCE(r.all_branches, false) AS all_branches,
            COALESCE((SELECT array_agg(sb.branch_id) FROM staff_branches sb WHERE sb.user_id = u.id), '{}') AS branch_ids,
            COALESCE((SELECT array_agg(rp.permission_key) FROM role_permissions rp WHERE rp.role_id = u.role_id), '{}') AS perms
       FROM users u LEFT JOIN roles r ON r.id = u.role_id
      WHERE u.id = $1 AND u.organization_id = $2 AND u.kind = 'staff'`,
    [targetId, ctx.orgId],
  );
  if (!t) return null;
  if (ctx.roleKey === 'super_admin') return t;
  const outOfReach =
    t.role_key === 'super_admin' ||
    (t.all_branches && !ctx.allBranches) ||
    (t.branch_ids as string[]).some((b) => !ctx.branchIds.includes(b)) ||
    (t.perms as string[]).some((p) => !ctx.permissions.has(p));
  if (outOfReach) throw forbidden('You cannot change an employee with more access than your own');
  return t;
}
