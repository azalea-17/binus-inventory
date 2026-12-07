import { readFile } from 'node:fs/promises';
import pg from 'pg';

export function createPool() {
  const pool = new pg.Pool({
    connectionString: process.env.DATABASE_URL,
    max: 10,
    connectionTimeoutMillis: 5000,
    idleTimeoutMillis: 30000,
    statement_timeout: 10000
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
