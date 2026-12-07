import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  buildClearSessionCookie,
  buildSessionCookie,
  extractToken,
  hashPassword,
  parseCookies,
  signToken,
  validateLogin,
  validateRegister,
  verifyPassword,
  verifyToken
} from '../src/auth.js';
import { validateNote } from '../src/notes.js';

const TEST_SECRET = 'unit-test-jwt-secret-at-least-32-chars';

test('hashes passwords with unique per-user salts and verifies accurately', async () => {
  const hash1 = await hashPassword('PasswordA123!');
  const hash2 = await hashPassword('PasswordA123!');
  assert.notEqual(hash1, hash2);
  assert.equal(await verifyPassword('PasswordA123!', hash1), true);
  assert.equal(await verifyPassword('WrongPass123!', hash1), false);
  assert.equal(await verifyPassword('PasswordA123!', 'malformed'), false);
});

test('signs and verifies HS256 JWT tokens and rejects tampered or expired tokens', () => {
  const token = signToken({ sub: '1', email: 'andi@binus.ac.id' }, { secret: TEST_SECRET, expiresInSeconds: 60 });
  const payload = verifyToken(token, { secret: TEST_SECRET });
  assert.equal(payload.sub, '1');
  assert.equal(payload.email, 'andi@binus.ac.id');

  const [header, body, sig] = token.split('.');
  const tamperedBody = Buffer.from(JSON.stringify({ sub: '999', exp: payload.exp })).toString('base64url');
  assert.equal(verifyToken(`${header}.${tamperedBody}.${sig}`, { secret: TEST_SECRET }), null);
  assert.equal(verifyToken(token, { secret: 'different-secret-key-for-verification' }), null);

  const expired = signToken({ sub: '1' }, { secret: TEST_SECRET, expiresInSeconds: -10 });
  assert.equal(verifyToken(expired, { secret: TEST_SECRET }), null);
});

test('parses cookies and prefers Bearer token over session cookie', () => {
  const parsed = parseCookies('foo=bar; binus_session=abc%2Edef%2Eghi');
  assert.equal(parsed.foo, 'bar');
  assert.equal(parsed.binus_session, 'abc.def.ghi');

  const withBearer = extractToken({
    get: name => (name.toLowerCase() === 'authorization' ? 'Bearer bearer-tok' : 'binus_session=cookie-tok')
  });
  assert.equal(withBearer, 'bearer-tok');

  const withCookieOnly = extractToken({
    get: name => (name.toLowerCase() === 'cookie' ? 'binus_session=cookie-tok' : '')
  });
  assert.equal(withCookieOnly, 'cookie-tok');

  assert.match(buildSessionCookie('tok'), /HttpOnly/);
  assert.match(buildClearSessionCookie(), /Max-Age=0/);
});

test('validates registration, login, and personal note payloads', () => {
  const badReg = validateRegister({ name: 'A', email: 'not-email', password: '123' });
  assert.ok(badReg.errors.name);
  assert.ok(badReg.errors.email);
  assert.ok(badReg.errors.password);

  const okReg = validateRegister({ name: '  Andi  ', email: ' ANDI@BINUS.AC.ID ', password: 'PasswordA123!' });
  assert.deepEqual(okReg.errors, {});
  assert.equal(okReg.data.email, 'andi@binus.ac.id');
  assert.equal(okReg.data.department, 'Campus Operations');

  assert.ok(validateLogin({ email: 'bad', password: '' }).errors.email);
  assert.ok(validateLogin({ email: 'bad', password: '' }).errors.password);

  assert.ok(validateNote({ title: 'A', content: '' }).errors.title);
  assert.ok(validateNote({ title: 'A', content: '' }).errors.content);
  assert.deepEqual(validateNote({ title: '  Catatan  ', content: '  Isi catatan  ' }), {
    note: { title: 'Catatan', content: 'Isi catatan' },
    errors: {}
  });
});
