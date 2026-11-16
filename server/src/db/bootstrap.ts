// First-time setup of a real (production) database: one organisation, the three branches, the staff roles and the
// CRM's own defaults (lead sources, message templates, segments, automation rules, expense categories, the café and
// salon), then an owner login. No demo data. Safe to re-run: it only adds what's missing and never touches an
// existing login's password.
//
//   npm run bootstrap -- --owner-email you@example.com --owner-name "Your Name" --password-file <path> [--keep-password]
//
// The generated password goes only to --password-file (mode 600), never to the terminal. Without --keep-password the
// owner must choose a new one at first sign-in.
import { randomInt } from 'node:crypto';
import { chmodSync, writeFileSync } from 'node:fs';
import { pool, tx } from './pool.js';
import { migrate } from './migrate.js';
import { hashPassword } from '../lib/auth.js';
import { today } from '../lib/http.js';
import { DEFAULT_ROLES } from '../lib/permissions.js';
import { ensureDefaultRules } from '../modules/automation/engine.js';
import { SEGMENTS, TEMPLATES as CRM_TEMPLATES } from './seed-crm.js';
import { TEMPLATES as MORE_TEMPLATES } from './seed-advanced.js';

const BRANCHES = [
  ['LYFT', 'LYF', 'Visakhapatnam, Andhra Pradesh', true],
  ['Marripalem', 'MRP', 'Marripalem, Visakhapatnam, Andhra Pradesh', false],
  ['Simhachalam', 'SMH', 'Simhachalam, Visakhapatnam, Andhra Pradesh', false],
] as const;
const LEAD_SOURCES = ['LYFT GO app', 'Walk-in', 'Instagram', 'Website', 'Google', 'Referral', 'WhatsApp', 'Phone',
  'Facebook', 'Campaign', 'Existing member', 'Other'];
const EXPENSE_CATEGORIES = [['rent', 'Rent'], ['utilities', 'Utilities'], ['salaries', 'Salaries'],
  ['maintenance', 'Maintenance'], ['marketing', 'Marketing'], ['equipment', 'Equipment'], ['inventory', 'Inventory'],
  ['other', 'Other']] as const;
// LYFT's café and salon (the members' discount is a starting figure the owner can change).
const OUTLETS = [['LYFT Café', 'cafe'], ['Toni & Guy', 'salon']] as const;

const arg = (name: string) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : undefined;
};

// A password that reads out cleanly: no 0/O, 1/l/I.
function newPassword() {
  const A = 'abcdefghjkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  return Array.from({ length: 16 }, () => A[randomInt(A.length)]).join('');
}

async function main() {
  const email = arg('owner-email')?.trim().toLowerCase();
  const name = arg('owner-name')?.trim();
  const file = arg('password-file');
  if (!email || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email) || !name || !file) {
    console.error('Usage: npm run bootstrap -- --owner-email <email> --owner-name "<name>" --password-file <path> [--keep-password]');
    process.exit(1);
  }
  await migrate();

  const result = await tx(async (c) => {
    const q = (text: string, params: unknown[] = []) => c.query(text, params).then((r) => r.rows);
    const added: string[] = [];

    let [org] = await q(`SELECT id FROM organizations ORDER BY created_at LIMIT 1`);
    if (!org) {
      [org] = await q(`INSERT INTO organizations (name, legal_name, invoice_prefix) VALUES ('LYFT GO', 'LYFT GO', 'LYFT') RETURNING id`);
      added.push('organisation');
    }
    for (const [branch, code, address, app] of BRANCHES) {
      const rows = await q(
        `INSERT INTO branches (organization_id, name, code, address, app_enabled)
         SELECT $1, $2, $3, $4, $5 WHERE NOT EXISTS (SELECT 1 FROM branches WHERE organization_id = $1 AND code = $3)
         RETURNING id`,
        [org.id, branch, code, address, app],
      );
      if (rows.length) added.push(`branch ${branch}`);
    }
    for (const r of DEFAULT_ROLES) {
      // Permissions only for a role created now: a role the owner has since edited stays as they left it.
      const rows = await q(
        `INSERT INTO roles (organization_id, key, name, description, all_branches, is_system) VALUES ($1,$2,$3,$4,$5,true)
         ON CONFLICT (organization_id, key) DO NOTHING RETURNING id`,
        [org.id, r.key, r.name, r.description, r.allBranches],
      );
      if (!rows.length) continue;
      for (const p of r.permissions) await q(`INSERT INTO role_permissions VALUES ($1,$2) ON CONFLICT DO NOTHING`, [rows[0].id, p]);
      added.push(`role ${r.name}`);
    }
    let n = 0;
    for (const [i, source] of LEAD_SOURCES.entries()) {
      n += (await q(`INSERT INTO lead_sources (organization_id, name, sort) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING RETURNING id`, [org.id, source, i])).length;
    }
    for (const [key, tname, channel, audience, subject, body] of [...CRM_TEMPLATES, ...MORE_TEMPLATES]) {
      n += (await q(
        `INSERT INTO message_templates (organization_id, key, name, channel, audience, subject, body) VALUES ($1,$2,$3,$4,$5,$6,$7)
         ON CONFLICT DO NOTHING RETURNING id`,
        [org.id, key, tname, channel, audience, subject, body],
      )).length;
    }
    for (const [sname, description, rules] of SEGMENTS) {
      n += (await q(
        `INSERT INTO segments (organization_id, name, description, rules, is_system) VALUES ($1,$2,$3,$4,true) ON CONFLICT DO NOTHING RETURNING id`,
        [org.id, sname, description, JSON.stringify(rules)],
      )).length;
    }
    for (const [i, [key, cname]] of EXPENSE_CATEGORIES.entries()) {
      n += (await q(
        `INSERT INTO expense_categories (organization_id, key, name, is_system, sort) VALUES ($1,$2,$3,true,$4) ON CONFLICT DO NOTHING RETURNING id`,
        [org.id, key, cname, i + 1],
      )).length;
    }
    await ensureDefaultRules(c, org.id);
    const [lyft] = await q(`SELECT id FROM branches WHERE organization_id = $1 AND code = 'LYF'`, [org.id]);
    for (const [oname, kind] of OUTLETS) {
      n += (await q(
        `INSERT INTO outlets (organization_id, branch_id, name, kind, discount_pct) SELECT $1, $2, $3, $4, 20
         WHERE NOT EXISTS (SELECT 1 FROM outlets WHERE organization_id = $1 AND kind = $4) RETURNING id`,
        [org.id, lyft.id, oname, kind],
      )).length;
    }
    if (n) added.push(`${n} defaults`);

    const [owner] = await q(`SELECT id FROM users WHERE organization_id = $1 AND lower(email) = $2`, [org.id, email]);
    if (owner) return { added, password: null as string | null };
    const [role] = await q(`SELECT id FROM roles WHERE organization_id = $1 AND key = 'super_admin'`, [org.id]);
    const password = newPassword();
    const [u] = await q(
      `INSERT INTO users (organization_id, kind, role_id, full_name, email, password_hash, must_change_password)
       VALUES ($1,'staff',$2,$3,$4,$5,$6) RETURNING id`,
      [org.id, role.id, name, email, await hashPassword(password), !process.argv.includes('--keep-password')],
    );
    await q(`INSERT INTO employees (user_id, designation, joining_date) VALUES ($1,'Owner',$2)`, [u.id, today()]);
    added.push('owner login');
    return { added, password };
  });

  if (result.password) {
    writeFileSync(file, `LYFT GO CRM · owner login\nEmail: ${email}\nPassword: ${result.password}\n`, { mode: 0o600 });
    chmodSync(file, 0o600);
  }
  console.log(result.added.length ? `Added: ${result.added.join(', ')}.` : 'Nothing to add.');
  console.log(result.password ? `Owner login created; its password is in ${file}.` : 'That owner login already exists; its password is unchanged.');
}

main()
  .then(() => pool.end())
  .catch((err) => {
    console.error(err);
    process.exit(1);
  });
