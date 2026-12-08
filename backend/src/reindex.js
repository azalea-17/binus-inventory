import { reindexAllItems } from './ai.js';
import { createPool, initializeDatabase } from './db.js';

const onlyStale = process.argv.includes('--stale');
const pool = createPool();

try {
  await initializeDatabase(pool);
  const summary = await reindexAllItems(pool, { onlyStale });
  console.log(
    `[AI Reindex] ${summary.indexed}/${summary.total} item embeddings updated ` +
    `(model=${summary.embeddingModel}, mode=${summary.mode}).`
  );
} catch (error) {
  console.error('[AI Reindex] Gagal memperbarui embedding inventaris:', error);
  process.exitCode = 1;
} finally {
  await pool.end();
}
