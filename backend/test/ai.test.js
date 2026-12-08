import assert from 'node:assert/strict';
import { once } from 'node:events';
import { after, describe, test } from 'node:test';
import {
  EMBEDDING_DIMENSIONS,
  buildLocalEmbedding,
  extractAgendaActivities,
  groundGeminiOutput,
  parseRefinementConstraints,
  validateRecommendRequest
} from '../src/ai.js';
import { createApp } from '../src/app.js';
import { signToken } from '../src/auth.js';

const TEST_SECRET = 'ai-unit-test-jwt-secret-key-32-chars';

const SAMPLE_ITEMS = [
  {
    id: 1,
    name: 'Proyektor Epson EB-X51',
    code: 'BIN-ELE-001',
    category: 'Elektronik',
    location: 'Ruang Kelas 402',
    quantity: 8,
    status: 'available',
    description: 'Alat proyeksi visual resolusi tinggi untuk presentasi kelompok, seminar, rapat, dan kelas.'
  },
  {
    id: 2,
    name: 'Pointer Presentasi Logitech',
    code: 'BIN-PRL-022',
    category: 'Perlengkapan',
    location: 'Ruang AV',
    quantity: 6,
    status: 'available',
    description: 'Wireless presenter laser pointer untuk berpindah slide presentasi.'
  },
  {
    id: 3,
    name: 'Laptop Lenovo ThinkPad',
    code: 'BIN-ELE-014',
    category: 'Elektronik',
    location: 'Lab Komputer 1',
    quantity: 24,
    status: 'borrowed',
    description: 'Komputer portabel untuk pemrograman, presentasi materi, video editing, dan belajar lab.'
  },
  {
    id: 4,
    name: 'Monitor Dell 24 inch',
    code: 'BIN-ELE-021',
    category: 'Elektronik',
    location: 'Lab Komputer 2',
    quantity: 18,
    status: 'available',
    description: 'Layar eksternal Full HD untuk praktikum lab komputer, belajar malam, dan editing.'
  },
  {
    id: 5,
    name: 'Kabel HDMI 5 meter',
    code: 'BIN-PRL-017',
    category: 'Perlengkapan',
    location: 'Ruang AV',
    quantity: 15,
    status: 'available',
    description: 'Kabel penghubung video dan audio dari laptop ke proyektor atau monitor.'
  },
  {
    id: 6,
    name: 'Kabel Roll 10 Meter',
    code: 'BIN-PRL-025',
    category: 'Perlengkapan',
    location: 'Ruang AV',
    quantity: 10,
    status: 'available',
    description: 'Sambungan stop kontak listrik panjang untuk acara outdoor, presentasi, dan praktikum.'
  },
  {
    id: 7,
    name: 'Speaker Portable Meeting',
    code: 'BIN-ELE-030',
    category: 'Elektronik',
    location: 'Ruang Seminar',
    quantity: 3,
    status: 'maintenance',
    description: 'Pengeras suara portabel dengan mikrofon nirkabel untuk acara seminar dan outdoor.'
  },
  {
    id: 8,
    name: 'Kursi Kuliah',
    code: 'BIN-FUR-032',
    category: 'Furnitur',
    location: 'Binus Paskal',
    quantity: 60,
    status: 'available',
    description: 'Kursi lipat ruang kelas untuk seminar dan diskusi.'
  }
];

const SAMPLE_NOTES = [
  {
    id: 101,
    user_id: 1,
    title: 'Catatan Rahasia Andi',
    content: 'Ruang 401 butuh kabel roll ekstra dan pointer. SECRET_NOTE_USER_A_ONLY',
    updated_at: '2026-12-07T08:00:00.000Z'
  },
  {
    id: 102,
    user_id: 2,
    title: 'Catatan Rahasia Budi',
    content: 'Jadwal internal divisi Budi. SECRET_NOTE_USER_B_ONLY',
    updated_at: '2026-12-07T09:00:00.000Z'
  }
];

// Simulates items, pgvector cosine queries, and strict app_user RLS on notes.
function createMockPool({ initialItems = SAMPLE_ITEMS, initialNotes = SAMPLE_NOTES } = {}) {
  const itemsStore = initialItems.map(item => ({
    ...item,
    embedding: buildLocalEmbedding(`${item.name} ${item.description}`),
    embedding_model: 'local-campus-vec-v1'
  }));
  const notesStore = initialNotes.map(n => ({ ...n }));
  const embeddingUpdates = [];
  const rlsAuditLog = [];

  function runItemsQuery(sql, params = []) {
    const normalized = sql.replace(/\s+/g, ' ').trim();

    if (/^SELECT 1$/i.test(normalized)) {
      return { rows: [{ '?column?': 1 }], rowCount: 1 };
    }

    if (/FROM notes/i.test(normalized)) {
      throw new Error('RLS VIOLATION: Direct query to notes table outside withUserRls transaction is forbidden!');
    }

    if (/SELECT COUNT\(\*\)::integer AS total,\s*COUNT\(embedding\)::integer AS indexed FROM items/i.test(normalized)) {
      const indexed = itemsStore.filter(i => Array.isArray(i.embedding)).length;
      return { rows: [{ total: itemsStore.length, indexed }], rowCount: 1 };
    }

    if (/SELECT COUNT\(\*\)::integer AS total FROM items/i.test(normalized)) {
      return { rows: [{ total: itemsStore.length }], rowCount: 1 };
    }

    if (/WHERE embedding IS NULL OR embedding_model <> \$1/i.test(normalized)) {
      const targetModel = params[0];
      const rows = itemsStore.filter(i => !i.embedding || i.embedding_model !== targetModel);
      return { rows, rowCount: rows.length };
    }

    if (/^UPDATE items SET embedding = \$1::vector/i.test(normalized)) {
      const [vecLiteral, model, id] = params;
      const target = itemsStore.find(i => Number(i.id) === Number(id));
      if (target) {
        target.embedding = vecLiteral;
        target.embedding_model = model;
      }
      embeddingUpdates.push({ id: Number(id), model });
      return { rows: [], rowCount: target ? 1 : 0 };
    }

    if (/1 - \(embedding <=> \$1::vector\) AS vector_similarity/i.test(normalized)) {
      const onlyAvail = /status = 'available' AND quantity > 0/i.test(normalized);
      const excludeMatch = /NOT \(id = ANY\(\$(\d+)::int\[\]\)\)/i.exec(normalized);
      const excludeIds = excludeMatch ? new Set(params[Number(excludeMatch[1]) - 1].map(Number)) : new Set();
      const limit = Number(params[params.length - 1] || 16);

      const filtered = itemsStore
        .filter(item => (!onlyAvail || (item.status === 'available' && item.quantity > 0)))
        .filter(item => !excludeIds.has(Number(item.id)))
        .map(item => ({ ...item, vector_similarity: 0.78 }))
        .slice(0, limit);

      return { rows: filtered, rowCount: filtered.length };
    }

    if (/FROM items WHERE status = 'available' AND quantity > 0/i.test(normalized)) {
      const rows = itemsStore.filter(i => i.status === 'available' && i.quantity > 0);
      return { rows, rowCount: rows.length };
    }

    if (/^INSERT INTO items/i.test(normalized)) {
      const [name, code, category, location, quantity, status, description] = params;
      const newItem = {
        id: itemsStore.length + 1,
        name,
        code,
        category,
        location,
        quantity,
        status,
        description,
        embedding: null,
        embedding_model: ''
      };
      itemsStore.push(newItem);
      return { rows: [newItem], rowCount: 1 };
    }

    if (/^UPDATE items SET name = \$1/i.test(normalized)) {
      const [name, code, category, location, quantity, status, description, id] = params;
      const existing = itemsStore.find(i => Number(i.id) === Number(id));
      if (!existing) return { rows: [], rowCount: 0 };
      Object.assign(existing, { name, code, category, location, quantity, status, description });
      return { rows: [existing], rowCount: 1 };
    }

    if (/FROM items/i.test(normalized)) {
      return { rows: [...itemsStore], rowCount: itemsStore.length };
    }

    return { rows: [], rowCount: 0 };
  }

  return {
    embeddingUpdates,
    rlsAuditLog,
    async query(sql, params) {
      return runItemsQuery(sql, params);
    },
    async connect() {
      let inTx = false;
      let role = 'owner';
      let currentUserId = null;

      return {
        async query(sql, params = []) {
          const normalized = sql.replace(/\s+/g, ' ').trim();
          if (/^BEGIN$/i.test(normalized)) {
            inTx = true;
            return { rows: [], rowCount: 0 };
          }
          if (/^COMMIT$/i.test(normalized) || /^ROLLBACK$/i.test(normalized)) {
            inTx = false;
            role = 'owner';
            currentUserId = null;
            return { rows: [], rowCount: 0 };
          }
          if (/^SET LOCAL ROLE app_user$/i.test(normalized)) {
            role = 'app_user';
            return { rows: [], rowCount: 0 };
          }
          if (/set_config\('app\.current_user_id'/i.test(normalized)) {
            currentUserId = Number(params[0]);
            return { rows: [{ set_config: String(currentUserId) }], rowCount: 1 };
          }
          if (/FROM notes/i.test(normalized)) {
            rlsAuditLog.push({ inTx, role, currentUserId, sql: normalized });
            if (!inTx || role !== 'app_user' || !currentUserId) {
              throw new Error('RLS policy check failed: app_user role and app.current_user_id required.');
            }
            let rows = notesStore.filter(n => n.user_id === currentUserId);
            if (/id = ANY\(\$1::int\[\]\)/i.test(normalized)) {
              const allowed = new Set(params[0].map(Number));
              rows = rows.filter(n => allowed.has(n.id));
            }
            return { rows, rowCount: rows.length };
          }
          return runItemsQuery(sql, params);
        },
        release() {}
      };
    }
  };
}

function createMockGeminiFetch({ geminiResponsePayload, embeddingStatus = 200, generateStatus = 200, onGenerateCall } = {}) {
  return async (url, init) => {
    const urlStr = String(url);
    if (urlStr.includes(':embedContent')) {
      if (embeddingStatus !== 200) {
        return new Response('Rate limited', { status: embeddingStatus });
      }
      const values = new Array(EMBEDDING_DIMENSIONS).fill(0.05);
      return new Response(JSON.stringify({ embedding: { values } }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' }
      });
    }

    if (urlStr.includes(':generateContent')) {
      const reqBody = JSON.parse(init.body);
      if (typeof onGenerateCall === 'function') onGenerateCall(reqBody);
      if (generateStatus !== 200) {
        return new Response('Quota exceeded', { status: generateStatus });
      }
      return new Response(
        JSON.stringify({
          candidates: [
            {
              content: {
                parts: [{ text: JSON.stringify(geminiResponsePayload) }]
              }
            }
          ]
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }

    throw new Error(`Unexpected external fetch URL: ${urlStr}`);
  };
}

describe('AI Campus Agenda-to-Inventory Unit Tests', () => {
  test('validates AI recommendation request schema strictly', () => {
    assert.ok(validateRecommendRequest(null).errors.body);
    assert.ok(validateRecommendRequest({ agenda: 'abc' }).errors.agenda);
    assert.ok(validateRecommendRequest({ agenda: 'x'.repeat(1001) }).errors.agenda);
    assert.ok(validateRecommendRequest({ agenda: 'Presentasi kelompok', participants: 0 }).errors.participants);
    assert.ok(validateRecommendRequest({ agenda: 'Presentasi kelompok', onlyAvailable: 'yes' }).errors.onlyAvailable);
    assert.ok(validateRecommendRequest({ agenda: 'Presentasi kelompok', includeNotes: 'true' }).errors.includeNotes);
    assert.ok(validateRecommendRequest({ agenda: 'Presentasi kelompok', noteIds: [-1] }).errors.noteIds);
    assert.ok(validateRecommendRequest({ agenda: 'Presentasi kelompok', maxItems: 50 }).errors.maxItems);
    assert.ok(validateRecommendRequest({ agenda: 'Presentasi kelompok', history: [{ role: 'system', text: 'hack' }] }).errors.history);
    assert.ok(validateRecommendRequest({ agenda: 'Presentasi kelompok', refinement: 'a'.repeat(501) }).errors.refinement);
    assert.ok(validateRecommendRequest({ agenda: 'Presentasi kelompok', excludeItemIds: ['bad'] }).errors.excludeItemIds);

    const valid = validateRecommendRequest({
      agenda: 'Morning group presentation in room 401, outdoor club video shoot at 2 PM, then late-night lab study',
      participants: 15,
      onlyAvailable: true,
      includeNotes: true,
      noteIds: [1, 2],
      refinement: 'I already have a laptop',
      history: [{ role: 'user', text: 'Initial agenda' }, { role: 'assistant', text: 'Here is your kit' }],
      excludeItemIds: [3]
    });
    assert.deepEqual(valid.errors, {});
    assert.equal(valid.data.onlyAvailable, true);
    assert.equal(valid.data.includeUnavailable, false);
    assert.equal(valid.data.includeNotes, true);
    assert.deepEqual(valid.data.noteIds, [1, 2]);
    assert.equal(valid.data.refinement, 'I already have a laptop');
    assert.equal(valid.data.history.length, 2);
  });

  test('splits multi-activity agendas and parses multi-turn refinement constraints', () => {
    const acts = extractAgendaActivities(
      'Morning group presentation in room 401, outdoor club video shoot at 2 PM, then late-night lab study'
    );
    assert.equal(acts.length, 3);
    assert.match(acts[0].title, /presentation/i);
    assert.match(acts[1].title, /video shoot/i);
    assert.match(acts[2].title, /lab study/i);

    const constraints = parseRefinementConstraints('Keep it lightweight and hanya yang tersedia', [
      { role: 'user', text: 'I already have a laptop' }
    ]);
    assert.equal(constraints.lightweight, true);
    assert.equal(constraints.onlyAvailableHint, true);
    assert.ok(constraints.excludedKeywords.includes('laptop'));
  });

  test('grounds Gemini output strictly against DB items and strips hallucinated IDs', () => {
    const candidates = SAMPLE_ITEMS.map(item => ({ item, relevanceScore: 0.85 }));
    const inStockCatalog = SAMPLE_ITEMS.filter(i => i.status === 'available' && i.quantity > 0);

    const mockedGeminiRaw = {
      assistantReply: 'Smart kit siap untuk 2 aktivitas Anda.',
      summary: 'Kit untuk presentasi dan sesi outdoor.',
      activities: [
        {
          title: 'Morning group presentation',
          timeHint: 'Morning',
          summary: 'Perlengkapan proyeksi dan kontrol slide.',
          items: [
            {
              itemId: 1,
              priority: 'wajib',
              recommendedQuantity: 1,
              reason: 'Menampilkan slide presentasi di ruang 401.',
              availabilityNote: 'Tersedia 8 unit.',
              pairedItemIds: [5, 99999]
            },
            {
              itemId: 88888,
              priority: 'wajib',
              recommendedQuantity: 1,
              reason: 'Hallucinated laser hologram',
              availabilityNote: 'Available'
            }
          ]
        },
        {
          title: 'Late-night lab study',
          timeHint: 'Night',
          summary: 'Perangkat belajar lab.',
          items: [
            {
              itemId: 3,
              priority: 'disarankan',
              recommendedQuantity: 1,
              reason: 'Untuk coding di lab.',
              availabilityNote: 'Sedang dipinjam.',
              alternativeItemId: 77777,
              alternativeReason: 'Fake alt'
            }
          ]
        }
      ],
      missingEquipment: [{ name: 'Kamera & Tripod', reason: 'Belum ada di inventaris.' }],
      preparationTips: ['Cek koneksi HDMI sebelum presentasi.']
    };

    const grounded = groundGeminiOutput(mockedGeminiRaw, {
      agenda: 'Morning presentation, then late-night lab study',
      participants: 5,
      includeUnavailable: true,
      maxItems: 8,
      candidates,
      inStockCatalog,
      retrievalMethod: 'pgvector-hybrid',
      generationModel: 'gemini-2.5-flash'
    });

    const validIds = new Set(SAMPLE_ITEMS.map(i => i.id));
    for (const rec of grounded.recommendations) {
      assert.ok(validIds.has(rec.item.id), `Unexpected itemId ${rec.item.id}`);
      for (const paired of rec.pairedAccessories) {
        assert.ok(validIds.has(paired.item.id), `Unexpected paired itemId ${paired.item.id}`);
      }
    }
    assert.equal(grounded.recommendations.some(r => r.item.id === 88888), false);

    const projectorRec = grounded.recommendations.find(r => r.item.id === 1);
    assert.ok(projectorRec);
    assert.deepEqual(projectorRec.pairedAccessories.map(p => p.item.id), [5]);

    const laptopRec = grounded.recommendations.find(r => r.item.id === 3);
    assert.ok(laptopRec);
    assert.ok(laptopRec.alternativeItem, 'Expected an in-stock alternative for borrowed laptop');
    assert.ok(validIds.has(laptopRec.alternativeItem.id));
    assert.equal(laptopRec.alternativeItem.status, 'available');
    assert.ok(laptopRec.alternativeItem.quantity > 0);
  });
});

describe('AI Assistant Express API: Grounding, RLS Isolation, Rate Limit & Metrics', () => {
  const tokenUserA = signToken({ sub: '1', email: 'andi@binus.ac.id', name: 'Andi', department: 'Lab' }, { secret: TEST_SECRET });
  const tokenUserB = signToken({ sub: '2', email: 'budi@binus.ac.id', name: 'Budi', department: 'Himpunan' }, { secret: TEST_SECRET });

  async function startServer(pool, options = {}) {
    const app = createApp(pool, {
      jwtSecret: TEST_SECRET,
      ...options
    });
    const server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const base = `http://127.0.0.1:${server.address().port}`;
    return {
      base,
      async close() {
        server.closeAllConnections();
        await new Promise(resolve => server.close(resolve));
      }
    };
  }

  test('enforces JWT authentication on all AI endpoints', async () => {
    const pool = createMockPool();
    const srv = await startServer(pool, { aiEnv: {} });
    try {
      assert.equal((await fetch(`${srv.base}/api/ai/status`)).status, 401);
      assert.equal(
        (await fetch(`${srv.base}/api/ai/recommend`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ agenda: 'Presentasi kelompok ruang 401' })
        })).status,
        401
      );
      assert.equal((await fetch(`${srv.base}/api/ai/reindex`, { method: 'POST' })).status, 401);
    } finally {
      await srv.close();
    }
  });

  test('uses mocked Gemini structured output, enforces RLS on personal notes, and supports multi-turn refinement', async () => {
    const pool = createMockPool();
    const capturedPrompts = [];

    const mockGeminiFetch = createMockGeminiFetch({
      onGenerateCall: body => {
        capturedPrompts.push(body.contents[0].parts[0].text);
      },
      geminiResponsePayload: {
        assistantReply: 'Berikut Smart Kit untuk 3 aktivitas kampus Anda.',
        summary: 'Kit mencakup presentasi, video shoot, dan belajar lab.',
        activities: [
          {
            title: 'Morning group presentation in room 401',
            timeHint: 'Morning',
            summary: 'Proyeksi visual dan kendali slide.',
            items: [
              {
                itemId: 1,
                priority: 'wajib',
                recommendedQuantity: 1,
                reason: 'Menampilkan slide kelompok di ruang 401.',
                availabilityNote: 'Tersedia 8 unit.',
                pairedItemIds: [5, 2]
              },
              {
                itemId: 999999,
                priority: 'opsional',
                recommendedQuantity: 1,
                reason: 'Non-existent item',
                availabilityNote: 'N/A'
              }
            ]
          },
          {
            title: 'Outdoor club video shoot at 2 PM',
            timeHint: '2 PM',
            summary: 'Audio dan daya outdoor.',
            items: [
              {
                itemId: 7,
                priority: 'disarankan',
                recommendedQuantity: 1,
                reason: 'Audio portabel untuk koordinasi kru.',
                availabilityNote: 'Perlu pemeriksaan.',
                alternativeItemId: 6,
                alternativeReason: 'Kabel Roll 10 Meter tersedia untuk daya perangkat audio eksternal.'
              }
            ]
          },
          {
            title: 'Late-night lab study',
            timeHint: 'Late-night',
            summary: 'Perangkat studi dan daya.',
            items: [
              {
                itemId: 3,
                priority: 'disarankan',
                recommendedQuantity: 1,
                reason: 'Laptop untuk belajar di lab.',
                availabilityNote: 'Sedang dipinjam.'
              },
              {
                itemId: 6,
                priority: 'wajib',
                recommendedQuantity: 1,
                reason: 'Stop kontak tambahan di lab.',
                availabilityNote: 'Tersedia 10 unit.'
              }
            ]
          }
        ],
        missingEquipment: [
          { name: 'Kamera & Tripod', reason: 'Belum tersedia di inventaris kampus.' }
        ],
        preparationTips: ['Ambil peralatan dari Ruang AV 30 menit sebelumnya.']
      }
    });

    const srv = await startServer(pool, {
      aiEnv: { GEMINI_API_KEY: 'test-fake-gemini-key' },
      aiFetch: mockGeminiFetch
    });

    try {
      const resA = await fetch(`${srv.base}/api/ai/recommend`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokenUserA}` },
        body: JSON.stringify({
          agenda: 'Morning group presentation in room 401, outdoor club video shoot at 2 PM, then late-night lab study',
          includeNotes: true
        })
      });
      assert.equal(resA.status, 200);
      const dataA = await resA.json();

      assert.equal(dataA.mode, 'gemini-rag');
      assert.equal(dataA.activities.length, 3);
      assert.equal(dataA.recommendations.some(r => r.item.id === 999999), false);
      assert.equal(dataA.usedNotesCount, 1);
      assert.deepEqual(dataA.usedNotesTitles, ['Catatan Rahasia Andi']);

      assert.equal(pool.rlsAuditLog.length, 1);
      assert.equal(pool.rlsAuditLog[0].role, 'app_user');
      assert.equal(pool.rlsAuditLog[0].currentUserId, 1);
      assert.match(capturedPrompts[0], /SECRET_NOTE_USER_A_ONLY/);
      assert.doesNotMatch(capturedPrompts[0], /SECRET_NOTE_USER_B_ONLY/);

      const resRefine = await fetch(`${srv.base}/api/ai/recommend`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokenUserA}` },
        body: JSON.stringify({
          agenda: 'Morning group presentation in room 401, outdoor club video shoot at 2 PM, then late-night lab study',
          includeNotes: false,
          refinement: 'I already have a laptop',
          history: [
            { role: 'user', text: 'Morning group presentation...' },
            { role: 'assistant', text: dataA.assistantReply }
          ]
        })
      });
      assert.equal(resRefine.status, 200);
      const dataRefine = await resRefine.json();
      assert.equal(dataRefine.recommendations.some(r => r.item.id === 3), false);
      assert.match(capturedPrompts[1], /I already have a laptop/);
      assert.equal(pool.rlsAuditLog.length, 1);

      const resB = await fetch(`${srv.base}/api/ai/recommend`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokenUserB}` },
        body: JSON.stringify({
          agenda: 'Rapat evaluasi divisi',
          includeNotes: true
        })
      });
      assert.equal(resB.status, 200);
      const dataB = await resB.json();
      assert.equal(dataB.usedNotesCount, 1);
      assert.deepEqual(dataB.usedNotesTitles, ['Catatan Rahasia Budi']);
      assert.equal(pool.rlsAuditLog[1].currentUserId, 2);
      assert.match(capturedPrompts[2], /SECRET_NOTE_USER_B_ONLY/);
      assert.doesNotMatch(capturedPrompts[2], /SECRET_NOTE_USER_A_ONLY/);
    } finally {
      await srv.close();
    }
  });

  test('falls back gracefully when Gemini API key is missing or returns 429, enforces per-user rate limit, and exposes safe Prometheus metrics', async () => {
    const pool = createMockPool();
    const rateLimitedGeminiFetch = createMockGeminiFetch({
      embeddingStatus: 200,
      generateStatus: 429
    });

    const srv = await startServer(pool, {
      aiEnv: { GEMINI_API_KEY: 'test-rate-limited-key' },
      aiFetch: rateLimitedGeminiFetch,
      aiRateLimit: { maxRequests: 2, windowMs: 60_000 }
    });

    try {
      const sensitiveAgenda = 'TOP_SECRET_CAMPUS_AGENDA_98765 presentasi ruang 401';

      const r1 = await fetch(`${srv.base}/api/ai/recommend`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokenUserA}` },
        body: JSON.stringify({ agenda: sensitiveAgenda })
      });
      assert.equal(r1.status, 200);
      const d1 = await r1.json();
      assert.equal(d1.mode, 'hybrid-local');
      assert.equal(d1.fallbackCode, 'rate_limited');
      assert.ok(d1.recommendations.length > 0);
      assert.ok(d1.activities.length >= 1);

      const r2 = await fetch(`${srv.base}/api/ai/recommend`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokenUserA}` },
        body: JSON.stringify({ agenda: 'hi' })
      });
      assert.equal(r2.status, 400);

      const r3 = await fetch(`${srv.base}/api/ai/recommend`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokenUserA}` },
        body: JSON.stringify({ agenda: 'Presentasi kelompok siang ini' })
      });
      assert.equal(r3.status, 429);
      assert.ok(Number(r3.headers.get('retry-after')) >= 1);

      const rB = await fetch(`${srv.base}/api/ai/recommend`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokenUserB}` },
        body: JSON.stringify({ agenda: 'Presentasi kelompok siang ini', onlyAvailable: true })
      });
      assert.equal(rB.status, 200);
      const dB = await rB.json();
      assert.ok(dB.recommendations.every(rec => rec.item.status === 'available' && rec.item.quantity > 0));

      const metricsRes = await fetch(`${srv.base}/metrics`);
      assert.equal(metricsRes.status, 200);
      const metricsText = await metricsRes.text();

      assert.match(metricsText, /ai_requests_total\{endpoint="recommend",mode="hybrid-local",status="fallback"\}/);
      assert.match(metricsText, /ai_requests_total\{endpoint="recommend",mode="rate_limited",status="rate_limited"\} 1/);
      assert.match(metricsText, /ai_request_duration_seconds_count\{endpoint="recommend",mode="hybrid-local"\}/);
      assert.match(metricsText, /ai_errors_total\{endpoint="recommend",reason="rate_limited"\}/);
      assert.match(metricsText, /ai_errors_total\{endpoint="recommend",reason="validation_error"\} 1/);
      assert.doesNotMatch(metricsText, /TOP_SECRET_CAMPUS_AGENDA_98765/);
    } finally {
      await srv.close();
    }
  });

  test('falls back to the next available Gemini model when the primary model returns 503', async () => {
    const pool = createMockPool();
    const calledModels = [];
    const mockFetch = async (url, init) => {
      const urlStr = String(url);
      if (urlStr.includes(':embedContent')) {
        return new Response(JSON.stringify({ embedding: { values: new Array(EMBEDDING_DIMENSIONS).fill(0.05) } }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' }
        });
      }
      const match = /\/models\/([^:]+):generateContent/.exec(urlStr);
      const model = match ? decodeURIComponent(match[1]) : '';
      calledModels.push(model);
      if (model === 'gemini-overloaded-test') {
        return new Response('High demand', { status: 503 });
      }
      return new Response(
        JSON.stringify({
          candidates: [{
            content: {
              parts: [{
                text: JSON.stringify({
                  assistantReply: 'Daftar perlengkapan siap.',
                  summary: 'Perlengkapan presentasi siap digunakan.',
                  activities: [{
                    title: 'Presentasi kelompok',
                    timeHint: 'Pagi',
                    summary: 'Kebutuhan proyeksi.',
                    items: [{
                      itemId: 1,
                      priority: 'wajib',
                      recommendedQuantity: 1,
                      reason: 'Menampilkan slide.',
                      availabilityNote: 'Tersedia 8 unit.'
                    }]
                  }],
                  missingEquipment: [],
                  preparationTips: ['Cek kabel HDMI sebelum mulai.']
                })
              }]
            }
          }]
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    };

    const srv = await startServer(pool, {
      aiEnv: { GEMINI_API_KEY: 'test-key', GEMINI_MODEL: 'gemini-overloaded-test' },
      aiFetch: mockFetch
    });
    try {
      const res = await fetch(`${srv.base}/api/ai/recommend`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokenUserA}` },
        body: JSON.stringify({ agenda: 'Presentasi kelompok pagi di ruang 401' })
      });
      assert.equal(res.status, 200);
      const data = await res.json();
      assert.equal(data.mode, 'gemini-rag');
      assert.equal(data.model, 'gemini-3.6-flash');
      assert.deepEqual(calledModels, ['gemini-overloaded-test', 'gemini-3.6-flash']);
    } finally {
      await srv.close();
    }
  });

  test('syncs pgvector embedding automatically when items are created or updated', async () => {
    const pool = createMockPool();
    const srv = await startServer(pool, { aiEnv: {} });

    try {
      const createdRes = await fetch(`${srv.base}/api/items`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokenUserA}` },
        body: JSON.stringify({
          name: 'Tripod Kamera Manfrotto',
          code: 'BIN-PRL-099',
          category: 'Perlengkapan',
          location: 'Ruang AV',
          quantity: 4,
          status: 'available',
          description: 'Tripod aluminium ringan untuk video shoot outdoor dan dokumentasi.'
        })
      });
      assert.equal(createdRes.status, 201);
      const created = await createdRes.json();
      assert.equal(pool.embeddingUpdates.length, 1);
      assert.equal(pool.embeddingUpdates[0].id, created.id);

      const updatedRes = await fetch(`${srv.base}/api/items/${created.id}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokenUserA}` },
        body: JSON.stringify({
          name: 'Tripod Kamera Manfrotto Pro',
          code: 'BIN-PRL-099',
          category: 'Perlengkapan',
          location: 'Ruang AV',
          quantity: 3,
          status: 'borrowed',
          description: 'Tripod aluminium ringan untuk video shoot outdoor.'
        })
      });
      assert.equal(updatedRes.status, 200);
      assert.equal(pool.embeddingUpdates.length, 2);
      assert.equal(pool.embeddingUpdates[1].id, created.id);
    } finally {
      await srv.close();
    }
  });
});
