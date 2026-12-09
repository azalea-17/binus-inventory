import express from 'express';
import { fileURLToPath } from 'node:url';
import {
  getAiStatus,
  recommendInventoryForAgenda,
  reindexAllItems,
  syncItemEmbedding,
  validateRecommendRequest
} from './ai.js';
import {
  buildClearSessionCookie,
  buildSessionCookie,
  createRequireAuth,
  getJwtSecret,
  hashPassword,
  signToken,
  validateLogin,
  validateRegister,
  verifyPassword
} from './auth.js';
import { withUserRls } from './db.js';
import { validateItem } from './items.js';
import { createMetricsRegistry } from './metrics.js';
import { validateNote } from './notes.js';

function createPerUserRateLimiter({ maxRequests = 10, windowMs = 60_000, onLimit } = {}) {
  const buckets = new Map();

  return function rateLimitMiddleware(req, res, next) {
    const userKey = String(req.user?.id || req.ip || 'anonymous');
    const now = Date.now();
    const cutoff = now - windowMs;

    const timestamps = (buckets.get(userKey) || []).filter(ts => ts > cutoff);
    if (timestamps.length >= maxRequests) {
      const oldestInWindow = timestamps[0];
      const retryAfterSec = Math.max(1, Math.ceil((oldestInWindow + windowMs - now) / 1000));
      buckets.set(userKey, timestamps);
      if (typeof onLimit === 'function') onLimit(req);
      res.set('Retry-After', String(retryAfterSec));
      return res.status(429).json({
        message: `Terlalu banyak permintaan AI. Coba lagi dalam ${retryAfterSec} detik.`,
        retryAfterSeconds: retryAfterSec
      });
    }

    timestamps.push(now);
    buckets.set(userKey, timestamps);

    // Opportunistic cleanup to keep memory bounded
    if (buckets.size > 500) {
      for (const [k, list] of buckets.entries()) {
        const fresh = list.filter(ts => ts > cutoff);
        if (fresh.length === 0) buckets.delete(k);
        else buckets.set(k, fresh);
      }
    }

    next();
  };
}

export function createApp(pool, options = {}) {
  const app = express();
  const jwtSecret = options.jwtSecret || getJwtSecret();
  const requireAuth = createRequireAuth({ secret: jwtSecret });
  const metrics = createMetricsRegistry();
  const aiEnv = options.aiEnv || process.env;
  const aiFetch = options.aiFetch || fetch;
  const syncEmbeddingsOnWrite = options.syncEmbeddingsOnWrite !== false;

  const rawAiMaxRequests = Number(options.aiRateLimit?.maxRequests ?? aiEnv.AI_RATE_LIMIT_MAX ?? 10);
  const rawAiWindowMs = Number(options.aiRateLimit?.windowMs ?? aiEnv.AI_RATE_LIMIT_WINDOW_MS ?? 60_000);
  const aiMaxRequests = Number.isInteger(rawAiMaxRequests) && rawAiMaxRequests > 0 ? rawAiMaxRequests : 10;
  const aiWindowMs = Number.isInteger(rawAiWindowMs) && rawAiWindowMs > 0 ? rawAiWindowMs : 60_000;
  const aiRecommendRateLimiter = createPerUserRateLimiter({
    maxRequests: aiMaxRequests,
    windowMs: aiWindowMs,
    onLimit: () => {
      metrics.observeAiError('recommend', 'rate_limited');
      metrics.observeAiRequest('recommend', 'rate_limited', 'rate_limited', 0);
    }
  });
  const aiReindexRateLimiter = createPerUserRateLimiter({
    maxRequests: 3,
    windowMs: aiWindowMs,
    onLimit: () => {
      metrics.observeAiError('reindex', 'rate_limited');
      metrics.observeAiRequest('reindex', 'rate_limited', 'rate_limited', 0);
    }
  });

  app.disable('x-powered-by');
  app.set('trust proxy', 1);
  app.use((req, res, next) => {
    res.set('X-Content-Type-Options', 'nosniff');
    if (req.path.startsWith('/api/')) res.set('Cache-Control', 'no-store');
    next();
  });
  app.use(metrics.middleware);
  app.use('/api', express.json({ limit: '32kb' }));

  app.get('/metrics', (req, res) => {
    const metricsToken = process.env.METRICS_TOKEN?.trim();
    if (metricsToken) {
      const auth = req.get('authorization') || '';
      if (auth !== `Bearer ${metricsToken}`) {
        return res.status(401).json({ message: 'Token metrik tidak valid.' });
      }
    }
    res.set('Content-Type', 'text/plain; version=0.0.4; charset=utf-8');
    res.send(metrics.renderPrometheusMetrics());
  });

  app.get('/health', (req, res) => {
    res.type('text/plain').send('ok');
  });

  app.get('/api/health', async (req, res) => {
    try {
      await pool.query('SELECT 1');
      res.json({ status: 'ok', database: 'connected' });
    } catch (error) {
      console.error('Pemeriksaan database gagal:', error);
      res.status(503).json({ status: 'error', message: 'Database tidak tersedia.' });
    }
  });

  app.param('id', (req, res, next, id) => {
    if (!/^[1-9]\d*$/.test(id) || Number(id) > 2147483647) {
      return res.status(400).json({ message: 'ID tidak valid.' });
    }
    next();
  });

  function requireJson(req, res, next) {
    if (!req.is('application/json')) {
      return res.status(415).json({ message: 'Gunakan Content-Type application/json.' });
    }
    next();
  }

  // ---------------------------------------------------------------------------
  // AUTHENTICATION ENDPOINTS (Server-side JWT + HttpOnly Cookie)
  // ---------------------------------------------------------------------------
  app.post('/api/auth/register', requireJson, async (req, res) => {
    const { data, errors } = validateRegister(req.body);
    if (Object.keys(errors).length) {
      return res.status(400).json({ message: Object.values(errors)[0], errors });
    }

    const passwordHash = await hashPassword(data.password);
    const result = await pool.query(
      `INSERT INTO users (name, email, department, password_hash)
       VALUES ($1, $2, $3, $4)
       RETURNING id, name, email, department, created_at`,
      [data.name, data.email, data.department, passwordHash]
    );
    const user = result.rows[0];
    const token = signToken(
      { sub: String(user.id), email: user.email, name: user.name, department: user.department },
      { secret: jwtSecret }
    );
    res.set('Set-Cookie', buildSessionCookie(token));
    res.status(201).json({ user, token });
  });

  app.post('/api/auth/login', requireJson, async (req, res) => {
    const { data, errors } = validateLogin(req.body);
    if (Object.keys(errors).length) {
      return res.status(400).json({ message: Object.values(errors)[0], errors });
    }

    const result = await pool.query(
      'SELECT id, name, email, department, password_hash FROM users WHERE email = $1',
      [data.email]
    );
    const row = result.rows[0];
    if (!row || !(await verifyPassword(data.password, row.password_hash))) {
      return res.status(401).json({ message: 'Email atau kata sandi salah.' });
    }

    const user = {
      id: row.id,
      name: row.name,
      email: row.email,
      department: row.department
    };
    const token = signToken(
      { sub: String(user.id), email: user.email, name: user.name, department: user.department },
      { secret: jwtSecret }
    );
    res.set('Set-Cookie', buildSessionCookie(token));
    res.json({ user, token });
  });

  app.post('/api/auth/logout', (req, res) => {
    res.set('Set-Cookie', buildClearSessionCookie());
    res.json({ message: 'Berhasil keluar dari akun.' });
  });

  app.get('/api/auth/me', requireAuth, async (req, res) => {
    const result = await pool.query(
      'SELECT id, name, email, department, created_at FROM users WHERE id = $1',
      [req.user.id]
    );
    if (!result.rowCount) {
      res.set('Set-Cookie', buildClearSessionCookie());
      return res.status(401).json({ message: 'Akun tidak ditemukan. Silakan login kembali.' });
    }
    res.json({ user: result.rows[0] });
  });

  // ---------------------------------------------------------------------------
  // PERSONAL NOTES ENDPOINTS (Protected by PostgreSQL Row Level Security)
  // ---------------------------------------------------------------------------
  function checkNote(req, res, next) {
    if (!req.is('application/json')) {
      return res.status(415).json({ message: 'Gunakan Content-Type application/json.' });
    }
    const { note, errors } = validateNote(req.body);
    if (Object.keys(errors).length) {
      return res.status(400).json({ message: Object.values(errors)[0], errors });
    }
    res.locals.note = note;
    next();
  }

  app.get('/api/notes', requireAuth, async (req, res) => {
    const rows = await withUserRls(pool, req.user.id, async client => {
      const result = await client.query(
        'SELECT id, user_id, title, content, created_at, updated_at FROM notes ORDER BY updated_at DESC, id DESC'
      );
      return result.rows;
    });
    res.json(rows);
  });

  app.get('/api/notes/:id', requireAuth, async (req, res) => {
    const row = await withUserRls(pool, req.user.id, async client => {
      const result = await client.query(
        'SELECT id, user_id, title, content, created_at, updated_at FROM notes WHERE id = $1',
        [req.params.id]
      );
      return result.rows[0] || null;
    });
    if (!row) {
      return res.status(404).json({ message: 'Catatan tidak ditemukan atau akses ditolak oleh kebijakan RLS.' });
    }
    res.json(row);
  });

  app.post('/api/notes', requireAuth, checkNote, async (req, res) => {
    const { title, content } = res.locals.note;
    const row = await withUserRls(pool, req.user.id, async client => {
      const result = await client.query(
        `INSERT INTO notes (user_id, title, content)
         VALUES ($1, $2, $3)
         RETURNING id, user_id, title, content, created_at, updated_at`,
        [req.user.id, title, content]
      );
      return result.rows[0];
    });
    res.status(201).location(`/api/notes/${row.id}`).json(row);
  });

  app.put('/api/notes/:id', requireAuth, checkNote, async (req, res) => {
    const { title, content } = res.locals.note;
    const row = await withUserRls(pool, req.user.id, async client => {
      const result = await client.query(
        `UPDATE notes
         SET title = $1, content = $2, updated_at = now()
         WHERE id = $3
         RETURNING id, user_id, title, content, created_at, updated_at`,
        [title, content, req.params.id]
      );
      return result.rows[0] || null;
    });
    if (!row) {
      return res.status(404).json({ message: 'Catatan tidak ditemukan atau akses ditolak oleh kebijakan RLS.' });
    }
    res.json(row);
  });

  app.delete('/api/notes/:id', requireAuth, async (req, res) => {
    const deletedCount = await withUserRls(pool, req.user.id, async client => {
      const result = await client.query('DELETE FROM notes WHERE id = $1', [req.params.id]);
      return result.rowCount;
    });
    if (!deletedCount) {
      return res.status(404).json({ message: 'Catatan tidak ditemukan atau akses ditolak oleh kebijakan RLS.' });
    }
    res.status(204).end();
  });

  // ---------------------------------------------------------------------------
  // INVENTORY ITEMS ENDPOINTS (Authenticated CRUD)
  // ---------------------------------------------------------------------------
  function checkItem(req, res, next) {
    if (!req.is('application/json')) {
      return res.status(415).json({ message: 'Gunakan Content-Type application/json.' });
    }
    const { item, errors } = validateItem(req.body);
    if (Object.keys(errors).length) {
      return res.status(400).json({ message: Object.values(errors)[0], errors });
    }
    res.locals.item = item;
    next();
  }

  app.get('/api/items', requireAuth, async (req, res) => {
    const result = await pool.query(
      'SELECT id, name, code, category, location, quantity, status, description FROM items ORDER BY id DESC'
    );
    res.json(result.rows);
  });

  app.post('/api/items', requireAuth, checkItem, async (req, res) => {
    const { name, code, category, location, quantity, status, description = '' } = res.locals.item;
    const result = await pool.query(
      `INSERT INTO items (name, code, category, location, quantity, status, description)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       RETURNING id, name, code, category, location, quantity, status, description`,
      [name, code, category, location, quantity, status, description]
    );
    const created = result.rows[0];
    if (syncEmbeddingsOnWrite) {
      await syncItemEmbedding(pool, created, { env: aiEnv, fetchImpl: aiFetch });
    }
    res.status(201).location(`/api/items/${created.id}`).json(created);
  });

  app.put('/api/items/:id', requireAuth, checkItem, async (req, res) => {
    const { name, code, category, location, quantity, status, description = '' } = res.locals.item;
    const result = await pool.query(
      `UPDATE items
       SET name = $1, code = $2, category = $3, location = $4, quantity = $5, status = $6, description = $7
       WHERE id = $8
       RETURNING id, name, code, category, location, quantity, status, description`,
      [name, code, category, location, quantity, status, description, req.params.id]
    );
    if (!result.rowCount) return res.status(404).json({ message: 'Barang tidak ditemukan.' });
    const updated = result.rows[0];
    if (syncEmbeddingsOnWrite) {
      await syncItemEmbedding(pool, updated, { env: aiEnv, fetchImpl: aiFetch });
    }
    res.json(updated);
  });

  app.delete('/api/items/:id', requireAuth, async (req, res) => {
    const result = await pool.query('DELETE FROM items WHERE id = $1', [req.params.id]);
    if (!result.rowCount) return res.status(404).json({ message: 'Barang tidak ditemukan.' });
    res.status(204).end();
  });

  // AI recommendation routes (JWT + per-user rate limit + RLS notes)
  app.get('/api/ai/status', requireAuth, async (req, res) => {
    const status = await getAiStatus(pool, { env: aiEnv });
    res.json({
      ...status,
      rateLimit: { maxRequests: aiMaxRequests, windowMs: aiWindowMs }
    });
  });

  app.post('/api/ai/recommend', requireAuth, aiRecommendRateLimiter, requireJson, async (req, res) => {
    const startNs = process.hrtime.bigint();
    const { data, errors } = validateRecommendRequest(req.body);
    if (Object.keys(errors).length) {
      const durationSec = Number(process.hrtime.bigint() - startNs) / 1e9;
      metrics.observeAiError('recommend', 'validation_error');
      metrics.observeAiRequest('recommend', 'invalid', 'error', durationSec);
      return res.status(400).json({ message: Object.values(errors)[0], errors });
    }

    try {
      const result = await recommendInventoryForAgenda(pool, data, {
        env: aiEnv,
        fetchImpl: aiFetch,
        userId: req.user.id
      });
      const durationSec = Number(process.hrtime.bigint() - startNs) / 1e9;
      const isErrorFallback = result.fallbackCode === 'gemini_error' || result.fallbackCode === 'rate_limited';
      if (isErrorFallback) {
        metrics.observeAiError('recommend', result.fallbackCode);
      }
      metrics.observeAiRequest('recommend', result.mode, isErrorFallback ? 'fallback' : 'success', durationSec);
      res.json(result);
    } catch (error) {
      const durationSec = Number(process.hrtime.bigint() - startNs) / 1e9;
      metrics.observeAiError('recommend', 'internal_error');
      metrics.observeAiRequest('recommend', 'error', 'error', durationSec);
      throw error;
    }
  });

  app.post('/api/ai/reindex', requireAuth, aiReindexRateLimiter, async (req, res) => {
    const startNs = process.hrtime.bigint();
    const onlyStale = req.body?.onlyStale === true;
    try {
      const summary = await reindexAllItems(pool, { env: aiEnv, fetchImpl: aiFetch, onlyStale });
      const durationSec = Number(process.hrtime.bigint() - startNs) / 1e9;
      metrics.observeAiRequest('reindex', summary.mode, 'success', durationSec);
      res.json(summary);
    } catch (error) {
      const durationSec = Number(process.hrtime.bigint() - startNs) / 1e9;
      metrics.observeAiError('reindex', 'internal_error');
      metrics.observeAiRequest('reindex', 'error', 'error', durationSec);
      throw error;
    }
  });

  // Expose middleware helper reference for teammate integration if needed via app.locals
  app.locals.requireAuth = requireAuth;

  // Jalur ini juga memungkinkan frontend dipakai lewat npm start tanpa Nginx.
  for (const file of ['index.html', 'style.css', 'script.js']) {
    const path = fileURLToPath(new URL(`../../frontend/${file}`, import.meta.url));
    app.get(file === 'index.html' ? ['/', '/index.html'] : `/${file}`, (req, res) => res.sendFile(path));
  }

  app.use((req, res) => res.status(404).json({ message: 'Endpoint tidak ditemukan.' }));
  app.use((error, req, res, next) => {
    if (res.headersSent) return next(error);
    if (error.type === 'entity.parse.failed') return res.status(400).json({ message: 'Format JSON tidak valid.' });
    if (error.type === 'entity.too.large') return res.status(413).json({ message: 'Data permintaan terlalu besar.' });
    if (error.code === '42501') {
      return res.status(403).json({ message: 'Akses ditolak oleh kebijakan keamanan database (RLS).' });
    }
    if (error.code === '23505') {
      if (String(error.constraint || '').includes('email')) {
        return res.status(409).json({ message: 'Email sudah terdaftar.', errors: { email: 'Email sudah terdaftar.' } });
      }
      return res.status(409).json({ message: 'Kode aset sudah digunakan.', errors: { code: 'Kode aset sudah digunakan.' } });
    }
    console.error('Permintaan API gagal:', error);
    res.status(500).json({ message: 'Terjadi kesalahan pada server.' });
  });
  return app;
}
