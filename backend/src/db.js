import { readFile } from 'node:fs/promises';
import pg from 'pg';

export function resolveSslConfig(connectionString = process.env.DATABASE_URL, env = process.env) {
  const explicit = String(env.DATABASE_SSL || '').trim().toLowerCase();
  const rejectUnauthorized = String(env.DATABASE_SSL_REJECT_UNAUTHORIZED || '').trim().toLowerCase() === 'true';

  if (['false', '0', 'disable', 'off'].includes(explicit)) {
    return undefined;
  }
  if (['true', '1', 'require', 'no-verify', 'on'].includes(explicit)) {
    return { rejectUnauthorized };
  }
  if (!connectionString) {
    return undefined;
  }

  try {
    const parsed = new URL(connectionString);
    const sslMode = (parsed.searchParams.get('sslmode') || '').trim().toLowerCase();
    if (sslMode === 'disable') return undefined;

    const host = parsed.hostname.toLowerCase();
    const isLocalHost = host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === 'db';
    if (sslMode || !isLocalHost) {
      return { rejectUnauthorized };
    }
  } catch {
    // Fallback to pg default parsing if connectionString is non-standard
  }
  return undefined;
}

export function createPool() {
  const connectionString = process.env.DATABASE_URL;
  const ssl = resolveSslConfig(connectionString, process.env);
  const connectionTimeoutMillis = Number(process.env.PG_CONNECT_TIMEOUT_MS || 15000);
  const statementTimeout = Number(process.env.PG_STATEMENT_TIMEOUT_MS || 30000);

  const pool = new pg.Pool({
    connectionString,
    ...(ssl ? { ssl } : {}),
    max: Number(process.env.PG_POOL_MAX || 10),
    connectionTimeoutMillis: Number.isFinite(connectionTimeoutMillis) ? connectionTimeoutMillis : 15000,
    idleTimeoutMillis: 30000,
    statement_timeout: Number.isFinite(statementTimeout) ? statementTimeout : 30000
  });
  pool.on('error', error => console.error('Koneksi PostgreSQL terputus:', error));
  return pool;
}

export async function initializeDatabase(pool) {
  const schema = await readFile(new URL('../sql/schema.sql', import.meta.url), 'utf8');
  await pool.query(schema);
}

/**
 * Jalankan query dalam transaksi PostgreSQL dengan role non-superuser (`app_user`)
 * dan konteks user lokal (`app.current_user_id`) agar policy RLS berlaku penuh.
 */
export async function withUserRls(pool, userId, callback) {
  const numericUserId = Number(userId);
  if (!Number.isInteger(numericUserId) || numericUserId <= 0) {
    throw new Error('User ID untuk konteks RLS tidak valid.');
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SET LOCAL ROLE app_user');
    await client.query("SELECT set_config('app.current_user_id', $1, true)", [String(numericUserId)]);
    const result = await callback(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    try {
      await client.query('ROLLBACK');
    } catch (_) {}
    throw error;
  } finally {
    client.release();
  }
}
