import express from 'express';
import { fileURLToPath } from 'node:url';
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

export function createApp(pool, options = {}) {
  const app = express();
  const jwtSecret = options.jwtSecret || getJwtSecret();
  const requireAuth = createRequireAuth({ secret: jwtSecret });
  const metrics = createMetricsRegistry();

  app.disable('x-powered-by');
  app.use((req, res, next) => {
    res.set('X-Content-Type-Options', 'nosniff');
    if (req.path.startsWith('/api/')) res.set('Cache-Control', 'no-store');
    next();
  });
  app.use(metrics.middleware);
  app.use('/api', express.json({ limit: '16kb' }));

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
    res.status(201).location(`/api/items/${result.rows[0].id}`).json(result.rows[0]);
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
    res.json(result.rows[0]);
  });

  app.delete('/api/items/:id', requireAuth, async (req, res) => {
    const result = await pool.query('DELETE FROM items WHERE id = $1', [req.params.id]);
    if (!result.rowCount) return res.status(404).json({ message: 'Barang tidak ditemukan.' });
    res.status(204).end();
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
