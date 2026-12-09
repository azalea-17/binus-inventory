import { createApp } from './app.js';
import { createPool, initializeDatabase } from './db.js';
import { seedDatabase } from './seed.js';

const pool = createPool();
const port = Number(process.env.PORT || 3000);
let server;

// Retry connection with backoff to handle cold database startup
async function connectWithRetry(pool, maxRetries = 10, delayMs = 2000) {
  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    try {
      await initializeDatabase(pool);
      console.log('[Database] Berhasil terhubung dan skema terinisialisasi.');
      return;
    } catch (error) {
      if (attempt === maxRetries) throw error;
      console.log(`[Database] Percobaan ${attempt}/${maxRetries} menunggu PostgreSQL siap (${error.message}). Coba lagi dalam ${delayMs / 1000}s...`);
      await new Promise(resolve => setTimeout(resolve, delayMs));
    }
  }
}

try {
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('PORT harus berupa angka 1–65535.');
  await connectWithRetry(pool);
  if (process.env.AUTO_SEED_ON_BOOT === 'true') {
    try {
      await seedDatabase(pool, { skipInit: true });
      console.log('[Seed] Data demo, akun uji RLS, dan embedding pgvector siap.');
    } catch (seedError) {
      console.error('[Seed] Auto-seed gagal saat startup (server tetap berjalan):', seedError);
    }
  }
  server = createApp(pool).listen(port, '0.0.0.0', () => {
    console.log(`BINUS Inventory berjalan di http://localhost:${port}`);
  });
  server.on('error', async error => {
    console.error('Server gagal dijalankan:', error);
    await pool.end();
    process.exitCode = 1;
  });
} catch (error) {
  console.error('Backend gagal dijalankan:', error);
  await pool.end();
  process.exitCode = 1;
}

function shutdown() {
  if (!server?.listening) return;
  console.log('Menghentikan backend...');
  const timeout = setTimeout(() => process.exit(1), 10000);
  timeout.unref();
  server.close(async () => {
    await pool.end();
    clearTimeout(timeout);
  });
  server.closeIdleConnections();
}

process.once('SIGTERM', shutdown);
process.once('SIGINT', shutdown);
