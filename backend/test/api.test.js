import assert from 'node:assert/strict';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { after, before, beforeEach, describe, test } from 'node:test';
import pg from 'pg';
import { createApp } from '../src/app.js';
import { initializeDatabase, withUserRls } from '../src/db.js';

const connectionString = process.env.TEST_DATABASE_URL;
const item = {
  name: 'Proyektor Epson',
  code: 'BIN-ELE-001',
  category: 'Elektronik',
  location: 'Ruang 402',
  quantity: 8,
  status: 'available',
  description: 'Untuk presentasi kelas'
};

describe('API with PostgreSQL & RLS', { skip: !connectionString }, () => {
  const schema = `inventory_test_${randomUUID().replaceAll('-', '')}`;
  let admin;
  let pool;
  let server;
  let base;

  async function request(path, method = 'GET', body, token) {
    const headers = {};
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    if (token) headers.Authorization = `Bearer ${token}`;
    return fetch(`${base}${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body)
    });
  }

  async function registerAndLogin(name, email, password = 'Password123!') {
    const res = await request('/api/auth/register', 'POST', { name, email, department: 'Lab', password });
    assert.equal(res.status, 201);
    return res.json();
  }

  before(async () => {
    admin = new pg.Pool({ connectionString, connectionTimeoutMillis: 5000 });
    await admin.query(`CREATE SCHEMA ${schema}`);
    pool = new pg.Pool({ connectionString, options: `-c search_path=${schema}`, connectionTimeoutMillis: 5000 });
    await initializeDatabase(pool);
    server = createApp(pool, { jwtSecret: 'integration-test-secret-key-123456' }).listen(0, '127.0.0.1');
    await once(server, 'listening');
    base = `http://127.0.0.1:${server.address().port}`;
  });

  beforeEach(async () => {
    await pool.query('TRUNCATE notes, users, items RESTART IDENTITY CASCADE');
  });

  after(async () => {
    if (server) {
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
    }
    if (pool) await pool.end();
    if (admin) {
      await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
      await admin.end();
    }
  });

  test('serves the frontend, reports health, and requires auth on protected APIs', async () => {
    const health = await request('/api/health');
    assert.equal(health.status, 200);
    assert.deepEqual(await health.json(), { status: 'ok', database: 'connected' });
    const page = await request('/');
    assert.equal(page.status, 200);
    assert.match(await page.text(), /BINUS Inventory/);
    const script = await request('/script.js');
    assert.match(await script.text(), /const DEMO_MODE = false;/);
    assert.equal((await request('/Dockerfile')).status, 404);
    assert.equal((await request('/api/unknown')).status, 404);
    assert.equal((await request('/api/items')).status, 401);
    assert.equal((await request('/api/notes')).status, 401);

    const metricsRes = await request('/metrics');
    assert.equal(metricsRes.status, 200);
    const metricsText = await metricsRes.text();
    assert.match(metricsText, /http_requests_total/);
    assert.match(metricsText, /process_resident_memory_bytes/);
  });

  test('persists items across logout and login cycles', async () => {
    const { token } = await registerAndLogin('Akun A', 'andi@binus.ac.id');
    assert.deepEqual(await (await request('/api/items', 'GET', undefined, token)).json(), []);

    const created = await request('/api/items', 'POST', item, token);
    assert.equal(created.status, 201);
    const saved = await created.json();
    assert.deepEqual(saved, { id: 1, ...item });

    const logout = await request('/api/auth/logout', 'POST');
    assert.equal(logout.status, 200);

    const loginAgain = await request('/api/auth/login', 'POST', {
      email: 'andi@binus.ac.id',
      password: 'Password123!'
    });
    assert.equal(loginAgain.status, 200);
    const { token: freshToken } = await loginAgain.json();
    const listAfterRelogin = await (await request('/api/items', 'GET', undefined, freshToken)).json();
    assert.deepEqual(listAfterRelogin, [saved]);

    const deleted = await request('/api/items/1', 'DELETE', undefined, freshToken);
    assert.equal(deleted.status, 204);
  });

  test('enforces Row Level Security (RLS) between Account A and Account B', async () => {
    const accountA = await registerAndLogin('Akun A', 'a@binus.ac.id');
    const accountB = await registerAndLogin('Akun B', 'b@binus.ac.id');

    // A creates a personal note
    const createA = await request('/api/notes', 'POST', {
      title: 'Catatan Rahasia A',
      content: 'PIN lemari proyektor A adalah 1234'
    }, accountA.token);
    assert.equal(createA.status, 201);
    const noteA = await createA.json();
    assert.equal(noteA.user_id, accountA.user.id);

    // A can read and update A's own note
    const readA = await request(`/api/notes/${noteA.id}`, 'GET', undefined, accountA.token);
    assert.equal(readA.status, 200);
    const updateA = await request(`/api/notes/${noteA.id}`, 'PUT', {
      title: 'Catatan Rahasia A (Diubah)',
      content: 'PIN lemari proyektor A diperbarui'
    }, accountA.token);
    assert.equal(updateA.status, 200);
    assert.equal((await updateA.json()).title, 'Catatan Rahasia A (Diubah)');

    // B creates B's own note and lists only B's note
    const createB = await request('/api/notes', 'POST', {
      title: 'Catatan B',
      content: 'Jadwal rapat B'
    }, accountB.token);
    assert.equal(createB.status, 201);
    const listB = await (await request('/api/notes', 'GET', undefined, accountB.token)).json();
    assert.equal(listB.length, 1);
    assert.equal(listB[0].user_id, accountB.user.id);

    // B CANNOT read, update, or delete A's note via API
    assert.equal((await request(`/api/notes/${noteA.id}`, 'GET', undefined, accountB.token)).status, 404);
    assert.equal(
      (await request(`/api/notes/${noteA.id}`, 'PUT', { title: 'Retas', content: 'Ubah paksa' }, accountB.token)).status,
      404
    );
    assert.equal((await request(`/api/notes/${noteA.id}`, 'DELETE', undefined, accountB.token)).status, 404);

    // Direct PostgreSQL RLS verification without WHERE user_id clause
    const rowsSeenByB = await withUserRls(pool, accountB.user.id, async client => {
      const res = await client.query('SELECT id, user_id FROM notes ORDER BY id');
      return res.rows;
    });
    assert.deepEqual(rowsSeenByB.map(r => r.user_id), [accountB.user.id]);

    // Direct INSERT spoofing A's user_id while RLS context is B must fail with SQLSTATE 42501
    await assert.rejects(
      withUserRls(pool, accountB.user.id, client =>
        client.query('INSERT INTO notes (user_id, title, content) VALUES ($1, $2, $3)', [
          accountA.user.id,
          'Spoof',
          'Coba sisipkan atas nama A'
        ])
      ),
      { code: '42501' }
    );
  });

  test('keeps data across database connections and repeated initialization', async () => {
    const { token } = await registerAndLogin('Akun A', 'persist@binus.ac.id');
    await request('/api/items', 'POST', item, token);
    const secondPool = new pg.Pool({ connectionString, options: `-c search_path=${schema}` });
    try {
      await initializeDatabase(secondPool);
      const result = await secondPool.query('SELECT code FROM items');
      assert.deepEqual(result.rows, [{ code: item.code }]);
    } finally {
      await secondPool.end();
    }
  });

  test('AI recommendation respects pgvector grounding and PostgreSQL RLS isolation on notes', async () => {
    const accountA = await registerAndLogin('Akun A', 'ai-a@binus.ac.id');
    const accountB = await registerAndLogin('Akun B', 'ai-b@binus.ac.id');

    await request('/api/items', 'POST', item, accountA.token);
    await request('/api/notes', 'POST', {
      title: 'Agenda Presentasi A',
      content: 'Presentasi kelompok di Ruang 402 butuh Proyektor Epson.'
    }, accountA.token);
    await request('/api/notes', 'POST', {
      title: 'Agenda Rahasia B',
      content: 'Catatan rahasia milik Akun B.'
    }, accountB.token);

    const statusRes = await request('/api/ai/status', 'GET', undefined, accountA.token);
    assert.equal(statusRes.status, 200);
    const statusJson = await statusRes.json();
    assert.equal(statusJson.totalItems, 1);

    const recA = await request('/api/ai/recommend', 'POST', {
      agenda: 'Presentasi kelompok pagi di ruang 402',
      includeNotes: true
    }, accountA.token);
    assert.equal(recA.status, 200);
    const bodyA = await recA.json();
    assert.equal(bodyA.usedNotesCount, 1);
    assert.deepEqual(bodyA.usedNotesTitles, ['Agenda Presentasi A']);
    assert.equal(bodyA.recommendations[0].item.code, item.code);

    const recB = await request('/api/ai/recommend', 'POST', {
      agenda: 'Presentasi kelompok pagi di ruang 402',
      includeNotes: true
    }, accountB.token);
    assert.equal(recB.status, 200);
    const bodyB = await recB.json();
    assert.equal(bodyB.usedNotesCount, 1);
    assert.deepEqual(bodyB.usedNotesTitles, ['Agenda Rahasia B']);
  });
});
