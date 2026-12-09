import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { reindexAllItems } from './ai.js';
import { hashPassword } from './auth.js';
import { createPool, initializeDatabase, withUserRls } from './db.js';

const items = [
  [
    'Proyektor Epson EB-X51',
    'BIN-ELE-001',
    'Elektronik',
    'Ruang Kelas 402',
    8,
    'available',
    'Alat proyeksi visual resolusi tinggi untuk presentasi kelompok, seminar, rapat, dan kegiatan mengajar di kelas.'
  ],
  [
    'Remote Proyektor Epson',
    'BIN-ELE-009',
    'Elektronik',
    'Ruang AV',
    4,
    'borrowed',
    'Pengendali jarak jauh untuk menyalakan, mengatur input HDMI, dan membekukan tampilan proyektor saat presentasi atau mengajar.'
  ],
  [
    'Pointer Presentasi Logitech',
    'BIN-PRL-022',
    'Perlengkapan',
    'Ruang AV',
    6,
    'available',
    'Wireless presenter laser pointer untuk berpindah slide presentasi dan sidang dari jarak jauh.'
  ],
  [
    'Laptop Lenovo ThinkPad',
    'BIN-ELE-014',
    'Elektronik',
    'Lab Komputer 1',
    24,
    'borrowed',
    'Komputer portabel untuk pemrograman, presentasi materi, rapat, dan praktikum mahasiswa.'
  ],
  [
    'Kursi Kuliah',
    'BIN-FUR-032',
    'Furnitur',
    'Binus Paskal',
    60,
    'available',
    'Kursi lipat ruang kelas untuk kegiatan perkuliahan, seminar, dan diskusi kelompok.'
  ],
  [
    'Arduino Starter Kit',
    'BIN-LAB-008',
    'Laboratorium',
    'Lab IoT',
    12,
    'maintenance',
    'Paket mikrokontroler dan sensor elektronika untuk praktikum IoT, eksperimen lab, dan proyek hardware.'
  ],
  [
    'Monitor Dell 24 inch',
    'BIN-ELE-021',
    'Elektronik',
    'Lab Komputer 2',
    18,
    'available',
    'Layar eksternal Full HD untuk praktikum lab komputer, editing, dan tampilan layar tambahan.'
  ],
  [
    'Whiteboard Portable',
    'BIN-FUR-041',
    'Furnitur',
    'Ruang Meeting 3',
    5,
    'borrowed',
    'Papan tulis beroda untuk mengajar, diskusi kelompok, brainstorming rapat, dan presentasi kecil.'
  ],
  [
    'Kabel HDMI 5 meter',
    'BIN-PRL-017',
    'Perlengkapan',
    'Ruang AV',
    15,
    'available',
    'Kabel penghubung video dan audio dari laptop ke proyektor atau monitor saat presentasi dan mengajar.'
  ],
  [
    'Kabel Roll 10 Meter',
    'BIN-PRL-025',
    'Perlengkapan',
    'Ruang AV',
    10,
    'available',
    'Sambungan stop kontak listrik panjang pendukung acara presentasi, rapat, seminar, dan praktikum.'
  ],
  [
    'Speaker Portable Meeting',
    'BIN-ELE-030',
    'Elektronik',
    'Ruang Seminar',
    3,
    'maintenance',
    'Pengeras suara portabel dengan mikrofon nirkabel untuk acara seminar, rapat besar, dan kegiatan organisasi.'
  ]
];

const testAccounts = [
  {
    name: 'Andi Pratama (Akun A)',
    email: 'andi@binus.ac.id',
    department: 'Lab Komputer',
    password: 'PasswordA123!',
    note: {
      title: 'Catatan Pribadi Andi - Cek Proyektor Presentasi',
      content: 'Proyektor Epson EB-X51 di Ruang Kelas 402 sudah dicek dan siap dipakai presentasi kelompok besok jam 09.00. Catatan pribadi ini hanya boleh dibaca dan diubah oleh Akun A.'
    }
  },
  {
    name: 'Budi Santoso (Akun B)',
    email: 'budi@binus.ac.id',
    department: 'Himpunan Mahasiswa',
    password: 'PasswordB123!',
    note: {
      title: 'Catatan Pribadi Budi - Rapat Divisi',
      content: 'Perlu siapkan Kabel HDMI 5 meter dan Pointer Presentasi Logitech dari Ruang AV untuk rapat divisi hari Jumat. Catatan pribadi ini hanya milik Akun B.'
    }
  }
];

export async function seedDatabase(pool, { skipInit = false, logger = console } = {}) {
  if (!skipInit) {
    await initializeDatabase(pool);
  }

  const client = await pool.connect();
  let insertedItems = 0;
  let insertedUsers = 0;
  const accountIds = [];

  try {
    await client.query('BEGIN');
    for (const item of items) {
      const result = await client.query(
        `INSERT INTO items (name, code, category, location, quantity, status, description)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         ON CONFLICT (code) DO UPDATE
           SET description = CASE WHEN items.description = '' THEN EXCLUDED.description ELSE items.description END`,
        item
      );
      insertedItems += result.rowCount;
    }

    for (const account of testAccounts) {
      const passwordHash = await hashPassword(account.password);
      const inserted = await client.query(
        `INSERT INTO users (name, email, department, password_hash)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (email) DO NOTHING
         RETURNING id`,
        [account.name, account.email, account.department, passwordHash]
      );
      if (inserted.rowCount) {
        insertedUsers += 1;
        accountIds.push({ id: inserted.rows[0].id, note: account.note });
      } else {
        const existing = await client.query('SELECT id FROM users WHERE email = $1', [account.email]);
        accountIds.push({ id: existing.rows[0].id, note: account.note });
      }
    }
    await client.query('COMMIT');
    logger.log(`${insertedItems} item diproses, ${insertedUsers} akun uji baru ditambahkan.`);
  } catch (error) {
    try {
      await client.query('ROLLBACK');
    } catch (_) {}
    throw error;
  } finally {
    client.release();
  }

  let insertedNotes = 0;
  for (const entry of accountIds) {
    const created = await withUserRls(pool, entry.id, async rlsClient => {
      const existingNotes = await rlsClient.query('SELECT id FROM notes LIMIT 1');
      if (existingNotes.rowCount > 0) return 0;
      await rlsClient.query(
        'INSERT INTO notes (user_id, title, content) VALUES ($1, $2, $3)',
        [entry.id, entry.note.title, entry.note.content]
      );
      return 1;
    });
    insertedNotes += created;
  }
  logger.log(`${insertedNotes} catatan pribadi uji (RLS) ditambahkan.`);

  const reindexSummary = await reindexAllItems(pool, { onlyStale: true });
  logger.log(`${reindexSummary.indexed}/${reindexSummary.total} embedding pgvector (${reindexSummary.embeddingModel}) disinkronkan.`);

  return { insertedItems, insertedUsers, insertedNotes, reindexSummary };
}

const isDirectRun = process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1]);

if (isDirectRun) {
  const pool = createPool();
  try {
    await seedDatabase(pool);
  } catch (error) {
    console.error('Gagal melakukan seed data:', error);
    process.exitCode = 1;
  } finally {
    await pool.end();
  }
}
