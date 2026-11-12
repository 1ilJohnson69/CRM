import type { RequestHandler } from 'express';
import { one } from '../../db/pool.js';
import { auth } from '../../lib/auth.js';
import { forbidden } from '../../lib/errors.js';

export const APP_BRANCH_ONLY = 'The LYFT GO app is for members of app-enabled branches. Please contact the front desk.';

/** Whether a member's home branch has the member app switched on (Branches → Member app). */
export async function memberAppAllowed(userId: string): Promise<boolean> {
  const r = await one(`SELECT b.app_enabled FROM members m JOIN branches b ON b.id = m.branch_id WHERE m.user_id = $1`, [userId]);
  return !!r?.app_enabled;
}

/** Blocks every Member App call from members outside app-enabled branches. */
export const requireAppBranch: RequestHandler = async (req, _res, next) => {
  try {
    if (!(await memberAppAllowed(auth(req).userId))) throw forbidden(APP_BRANCH_ONLY);
    next();
  } catch (err) {
    next(err);
  }
};
