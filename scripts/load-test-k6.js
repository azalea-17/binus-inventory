import http from 'k6/http';
import { check, sleep } from 'k6';

const BASE_URL = __ENV.BASE_URL || 'http://localhost:8080';

export const options = {
  stages: [
    { duration: '10s', target: 5 },
    { duration: '30s', target: 15 },
    { duration: '10s', target: 0 }
  ],
  thresholds: {
    http_req_failed: ['rate<0.05'],
    http_req_duration: ['p(95)<1000']
  }
};

export function setup() {
  const loginRes = http.post(
    `${BASE_URL}/api/auth/login`,
    JSON.stringify({ email: 'andi@binus.ac.id', password: 'PasswordA123!' }),
    { headers: { 'Content-Type': 'application/json' } }
  );
  check(loginRes, { 'login setup berhasil (200)': r => r.status === 200 });
  return { token: loginRes.json('token') };
}

export default function (data) {
  const headers = data.token ? { Authorization: `Bearer ${data.token}` } : {};

  const health = http.get(`${BASE_URL}/api/health`);
  check(health, { 'GET /api/health 200': r => r.status === 200 });

  const items = http.get(`${BASE_URL}/api/items`, { headers });
  check(items, { 'GET /api/items 200': r => r.status === 200 });

  const notes = http.get(`${BASE_URL}/api/notes`, { headers });
  check(notes, { 'GET /api/notes 200': r => r.status === 200 });

  sleep(0.4);
}
