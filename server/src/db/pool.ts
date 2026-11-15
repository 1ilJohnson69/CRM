import fs from 'node:fs';
import pg from 'pg';
import { config } from '../config.js';

// Return numerics as JS numbers and dates as plain YYYY-MM-DD strings.
pg.types.setTypeParser(pg.types.builtins.NUMERIC, (v) => (v === null ? null : Number(v)));
pg.types.setTypeParser(pg.types.builtins.INT8, (v) => (v === null ? null : Number(v)));
pg.types.setTypeParser(pg.types.builtins.DATE, (v) => v);

// A hosted database (Supabase) is reached over TLS, checked against the provider's CA certificate (DATABASE_CA =
// its path). Its connection pooler may ignore startup options, so the hosted database also gets the time zone as its
// own default once, at setup: ALTER DATABASE postgres SET timezone TO 'Asia/Kolkata' (deploy/README.md).
const ca = process.env.DATABASE_CA ? fs.readFileSync(process.env.DATABASE_CA, 'utf8') : null;
export const pool = new pg.Pool({
  connectionString: config.databaseUrl,
  max: Number(process.env.DATABASE_POOL ?? 20),
  options: `-c timezone=${process.env.TZ_ORG ?? 'Asia/Kolkata'}`,
  ...(ca ? { ssl: { ca } } : {}),
});

export type Db = pg.Pool | pg.PoolClient;

export async function query<T extends pg.QueryResultRow = any>(
  text: string,
  params: unknown[] = [],
  db: Db = pool,
): Promise<T[]> {
  const res = await db.query<T>(text, params);
  return res.rows;
}

export async function one<T extends pg.QueryResultRow = any>(
  text: string,
  params: unknown[] = [],
  db: Db = pool,
): Promise<T | undefined> {
  const rows = await query<T>(text, params, db);
  return rows[0];
}

export async function tx<T>(fn: (client: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}
