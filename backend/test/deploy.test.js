import assert from 'node:assert/strict';
import test from 'node:test';
import { createApp } from '../src/app.js';
import { resolveSslConfig } from '../src/db.js';

test('resolveSslConfig enables SSL for remote cloud PostgreSQL (Neon/Supabase) and disables it for local DB', () => {
  assert.equal(resolveSslConfig(undefined, {}), undefined);
  assert.equal(resolveSslConfig('postgresql://inventory:pass@localhost:5432/binus_inventory', {}), undefined);
  assert.equal(resolveSslConfig('postgresql://inventory:pass@db:5432/binus_inventory', {}), undefined);
  assert.equal(
    resolveSslConfig('postgresql://user:pass@ep-cool-123.ap-southeast-1.aws.neon.tech/neondb?sslmode=disable', {}),
    undefined
  );

  assert.deepEqual(
    resolveSslConfig('postgresql://user:pass@ep-cool-123.ap-southeast-1.aws.neon.tech/neondb?sslmode=require', {}),
    { rejectUnauthorized: false }
  );
  assert.deepEqual(
    resolveSslConfig('postgresql://postgres.ref:pass@aws-0-ap-southeast-1.pooler.supabase.com:5432/postgres', {}),
    { rejectUnauthorized: false }
  );
  assert.deepEqual(
    resolveSslConfig('postgresql://user:pass@ep-cool-123.aws.neon.tech/neondb?sslmode=require', {
      DATABASE_SSL_REJECT_UNAUTHORIZED: 'true'
    }),
    { rejectUnauthorized: true }
  );
  assert.equal(
    resolveSslConfig('postgresql://user:pass@ep-cool-123.aws.neon.tech/neondb?sslmode=require', {
      DATABASE_SSL: 'false'
    }),
    undefined
  );
});

test('GET /health responds with HTTP 200 ok for Render & smoke tests without Nginx', async () => {
  const fakePool = { query: async () => ({ rows: [{ '?column?': 1 }] }) };
  const app = createApp(fakePool, { jwtSecret: 'test-jwt-secret-minimum-16-chars', syncEmbeddingsOnWrite: false });
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve, reject) => {
    server.once('listening', resolve);
    server.once('error', reject);
  });
  try {
    const { port } = server.address();
    const res = await fetch(`http://127.0.0.1:${port}/health`);
    assert.equal(res.status, 200);
    assert.equal(await res.text(), 'ok');
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});
