/*
 * BINUS Inventory frontend
 * API contract:
 * POST   /api/auth/register         -> { user, token }
 * POST   /api/auth/login            -> { user, token }
 * POST   /api/auth/logout           -> { message }
 * GET    /api/auth/me               -> { user }
 * GET    /api/notes                 -> [{ id, user_id, title, content, created_at, updated_at }] (RLS)
 * GET    /api/notes/:id             -> note JSON or 404 (RLS)
 * POST   /api/notes                 -> created note JSON (RLS)
 * PUT    /api/notes/:id             -> updated note JSON or 404 (RLS)
 * DELETE /api/notes/:id             -> 204 or 404 (RLS)
 * GET    /api/items                 -> [{ id, name, code, category, location, quantity, status, description }]
 * POST   /api/items                 -> created item JSON
 * PUT    /api/items/:id             -> updated item JSON
 * DELETE /api/items/:id             -> 204
 * GET    /api/health                -> { status, database }
 */
const API_BASE = '/api';
const DEMO_MODE = false;
const STORAGE_KEY = 'binus-inventory-demo-v1';
const STATUS = {
  available: { label: 'Tersedia', className: 'available' },
  borrowed: { label: 'Dipinjam', className: 'borrowed' },
  maintenance: { label: 'Perlu pemeriksaan', className: 'maintenance' }
};
const TEST_ACCOUNTS = {
  a: { email: 'andi@binus.ac.id', password: 'PasswordA123!' },
  b: { email: 'budi@binus.ac.id', password: 'PasswordB123!' }
};

let currentUser = null;
let items = [];
let notes = [];
let editingItemId = null;
let editingNoteId = null;
let pendingDelete = null; // { kind: 'item' | 'note', id }
let loadError = '';
let currentView = 'dashboard';
let accountTrigger = null;
let accountDialogTrigger = null;
let searchTerm = '';
let categoryValue = '';
let statusValue = '';
const $ = id => document.getElementById(id);

function readDemoItems() {
  try {
    const saved = localStorage.getItem(STORAGE_KEY);
    if (saved) return JSON.parse(saved);
  } catch (error) { console.warn('Demo storage unavailable:', error); }
  return [];
}

function escapeHTML(value) {
  return String(value).replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]));
}

function renderProfile() {
  const name = currentUser?.name || 'Pengguna';
  const department = currentUser?.department || 'Campus Operations';
  const email = currentUser?.email || '';
  const initials = name.split(/\s+/).slice(0, 2).map(word => Array.from(word)[0]).join('').toUpperCase() || 'U';
  document.querySelectorAll('[data-profile-initials]').forEach(node => { node.textContent = initials; });
  document.querySelectorAll('[data-profile-name]').forEach(node => { node.textContent = name; });
  document.querySelectorAll('[data-profile-department]').forEach(node => { node.textContent = department; });
  $('topbarUserEmail').textContent = email;
  $('sessionUserId').textContent = currentUser?.id ? `#${currentUser.id}` : '—';
  $('sessionUserEmail').textContent = email || '—';
}

function showAuthView(mode = 'login') {
  $('authShell').hidden = false;
  $('appShell').hidden = true;
  const isLogin = mode === 'login';
  $('tabLoginBtn').classList.toggle('active', isLogin);
  $('tabLoginBtn').setAttribute('aria-selected', String(isLogin));
  $('tabRegisterBtn').classList.toggle('active', !isLogin);
  $('tabRegisterBtn').setAttribute('aria-selected', String(!isLogin));
  $('loginForm').hidden = !isLogin;
  $('registerForm').hidden = isLogin;
  $('loginError').hidden = true;
  $('registerError').hidden = true;
}

function showAppShell() {
  $('authShell').hidden = true;
  $('appShell').hidden = false;
  renderProfile();
  showView();
}

function closeAccountMenu({ restoreFocus = false } = {}) {
  $('accountMenu').hidden = true;
  document.querySelectorAll('[data-account-trigger]').forEach(button => button.setAttribute('aria-expanded', 'false'));
  if (restoreFocus) accountTrigger?.focus();
}

function toggleAccountMenu(button) {
  const menu = $('accountMenu');
  if (!menu.hidden && accountTrigger === button) {
    closeAccountMenu({ restoreFocus: true });
    return;
  }
  closeAccountMenu();
  accountTrigger = button;
  button.setAttribute('aria-expanded', 'true');
  menu.hidden = false;
  const rect = button.getBoundingClientRect();
  const left = Math.max(12, Math.min(rect.right - menu.offsetWidth, window.innerWidth - menu.offsetWidth - 12));
  const top = rect.bottom + menu.offsetHeight + 10 <= window.innerHeight - 12 ? rect.bottom + 10 : rect.top - menu.offsetHeight - 10;
  menu.style.left = `${left}px`;
  menu.style.top = `${Math.max(12, top)}px`;
  $('editProfileBtn').focus();
}

function openAccountDialog(id) {
  accountDialogTrigger = $('accountMenu').hidden ? document.activeElement : accountTrigger;
  closeAccountMenu();
  $(id).hidden = false;
  document.body.style.overflow = 'hidden';
  $(id).querySelector('input, button').focus();
}

function closeAccountDialog() {
  $('profileModal').hidden = true;
  $('helpModal').hidden = true;
  document.body.style.overflow = '';
  accountDialogTrigger?.focus();
}

function resolveView() {
  if (location.hash === '#inventory') return 'inventory';
  if (location.hash === '#notes') return 'notes';
  return 'dashboard';
}

function showView({ focus = false } = {}) {
  currentView = resolveView();
  const isDashboard = currentView === 'dashboard';
  const isInventory = currentView === 'inventory';
  const isNotes = currentView === 'notes';

  $('currentPage').textContent = isNotes ? 'Catatan Pribadi' : isInventory ? 'Data Inventaris' : 'Dashboard';
  $('pageEyebrow').textContent = isNotes ? 'ROW LEVEL SECURITY (RLS)' : 'CAMPUS OPERATIONS';
  $('pageTitle').innerHTML = isNotes
    ? 'Catatan pribadi<span>.</span>'
    : isInventory
      ? 'Data inventaris<span>.</span>'
      : 'Inventory overview<span>.</span>';
  $('pageDescription').textContent = isNotes
    ? 'Setiap akun hanya dapat membaca dan mengubah catatannya sendiri di PostgreSQL.'
    : isInventory
      ? 'Cari, filter, dan kelola seluruh aset kampus.'
      : 'Kelola dan pantau aset kampus dalam satu tempat.';

  $('addItemBtn').hidden = isNotes;
  $('addNoteBtn').hidden = !isNotes;
  $('dashboardStats').hidden = !isDashboard;
  $('inventoryPanel').hidden = isNotes;
  $('inventoryToolbar').hidden = !isInventory;
  $('viewAllLink').hidden = !isDashboard;
  $('notesPanel').hidden = !isNotes;

  if (!isNotes) {
    $('inventoryTitle').textContent = isDashboard ? 'Inventaris terbaru' : 'Daftar inventaris';
    $('inventoryDescription').textContent = isDashboard ? 'Lima barang terakhir yang ditambahkan.' : 'Seluruh data aset dan perlengkapan kampus.';
  }

  document.querySelectorAll('[data-view]').forEach(link => {
    const active = link.dataset.view === currentView;
    link.classList.toggle('active', active);
    if (active) link.setAttribute('aria-current', 'page');
    else link.removeAttribute('aria-current');
  });

  closeAccountMenu();
  $('sidebar').classList.remove('open');
  if (isNotes) renderNotes();
  else renderItems();

  if (focus) {
    window.scrollTo(0, 0);
    $('pageTitle').focus({ preventScroll: true });
  }
}

async function apiRequest(path, options = {}) {
  const response = await fetch(`${API_BASE}${path}`, {
    credentials: 'same-origin',
    ...options,
    headers: { ...(options.body ? { 'Content-Type': 'application/json' } : {}), ...(options.headers || {}) }
  });
  if (response.status === 401 && !path.startsWith('/auth/login') && !path.startsWith('/auth/register')) {
    currentUser = null;
    items = [];
    notes = [];
    showAuthView('login');
  }
  if (!response.ok) {
    let message = `Permintaan gagal (${response.status})`;
    try {
      const body = await response.json();
      message = body.message || body.error || message;
    } catch (_) {}
    const err = new Error(message);
    err.status = response.status;
    throw err;
  }
  if (response.status === 204) return null;
  const type = response.headers.get('content-type') || '';
  return type.includes('application/json') ? response.json() : null;
}

function normalizeItems(payload) {
  const list = Array.isArray(payload) ? payload : payload?.items;
  if (!Array.isArray(list)) throw new Error('Format data API tidak sesuai.');
  return list.map(item => ({
    ...item,
    id: item.id,
    name: String(item.name ?? ''),
    code: String(item.code ?? ''),
    category: String(item.category ?? 'Perlengkapan'),
    location: String(item.location ?? '-'),
    quantity: Number(item.quantity ?? 0),
    status: STATUS[item.status] ? item.status : 'available',
    description: String(item.description ?? '')
  }));
}

async function loadItems({ quiet = false } = {}) {
  if (DEMO_MODE) {
    items = readDemoItems();
    loadError = '';
    renderItems();
    return;
  }
  try {
    const payload = await apiRequest('/items');
    items = normalizeItems(payload);
    loadError = '';
    renderItems();
  } catch (error) {
    if (error.status === 401) return;
    loadError = error.message;
    renderErrorState(error.message);
    if (!quiet) toast('Koneksi gagal', `${error.message}. Periksa backend dan konfigurasi Nginx.`, 'error');
  }
}

async function loadNotes({ quiet = false } = {}) {
  try {
    const payload = await apiRequest('/notes');
    notes = Array.isArray(payload) ? payload : [];
    renderNotes();
  } catch (error) {
    if (error.status === 401) return;
    if (!quiet) toast('Gagal memuat catatan', error.message, 'error');
  }
}

function renderErrorState(message) {
  $('inventoryBody').innerHTML = `<tr><td colspan="7" class="empty-cell"><div class="empty-state"><strong>Data belum dapat dimuat</strong><span>${escapeHTML(message)}</span></div></td></tr>`;
  $('statTotal').textContent = '—';
  $('statAvailable').textContent = '—';
  $('statBorrowed').textContent = '—';
  $('statMaintenance').textContent = '—';
  $('recordCount').textContent = '— item';
  $('tableSummary').textContent = 'Tidak dapat mengambil data';
}

function filteredItems() {
  return items.filter(item => {
    const query = searchTerm.toLowerCase();
    const matchesText = !query
      || item.name.toLowerCase().includes(query)
      || item.code.toLowerCase().includes(query)
      || item.location.toLowerCase().includes(query)
      || item.description.toLowerCase().includes(query);
    return matchesText && (!categoryValue || item.category === categoryValue) && (!statusValue || item.status === statusValue);
  });
}

function renderItems() {
  if (loadError) { renderErrorState(loadError); return; }
  const available = items.filter(item => item.status === 'available').length;
  const borrowed = items.filter(item => item.status === 'borrowed').length;
  const maintenance = items.filter(item => item.status === 'maintenance').length;
  $('statTotal').textContent = items.length.toLocaleString('id-ID');
  $('statAvailable').textContent = available.toLocaleString('id-ID');
  $('statBorrowed').textContent = borrowed.toLocaleString('id-ID');
  $('statMaintenance').textContent = maintenance.toLocaleString('id-ID');

  const visible = currentView === 'dashboard' ? items.slice(0, 5) : filteredItems();
  $('recordCount').textContent = `${visible.length} item`;
  $('tableSummary').textContent = `Menampilkan ${visible.length} dari ${items.length} jenis barang`;

  if (!visible.length) {
    const title = items.length ? 'Barang tidak ditemukan' : 'Belum ada barang';
    const message = items.length ? 'Coba ubah kata kunci atau filter pencarian.' : 'Klik Tambah barang untuk mencatat aset pertama.';
    $('inventoryBody').innerHTML = `<tr><td colspan="7" class="empty-cell"><div class="empty-state"><strong>${title}</strong><span>${message}</span></div></td></tr>`;
    return;
  }

  $('inventoryBody').innerHTML = visible.map(item => {
    const status = STATUS[item.status] || STATUS.available;
    const subtitle = item.description ? escapeHTML(item.description.slice(0, 72)) : 'Campus asset';
    return `<tr>
      <td><div class="item-cell"><div><div class="item-name">${escapeHTML(item.name)}</div><div class="item-subtitle">${subtitle}</div></div></div></td>
      <td><span class="code-text">${escapeHTML(item.code)}</span></td>
      <td><span class="category-pill">${escapeHTML(item.category)}</span></td>
      <td>${escapeHTML(item.location)}</td><td><strong>${Number(item.quantity).toLocaleString('id-ID')}</strong></td>
      <td><span class="status-pill ${status.className}">${status.label}</span></td>
      <td><div class="row-actions"><button class="small-action" data-action="edit" data-id="${escapeHTML(item.id)}" aria-label="Edit ${escapeHTML(item.name)}" title="Edit">✎</button><button class="small-action delete" data-action="delete" data-id="${escapeHTML(item.id)}" aria-label="Hapus ${escapeHTML(item.name)}" title="Hapus">⌫</button></div></td>
    </tr>`;
  }).join('');
}

function renderNotes() {
  $('notesCount').textContent = `${notes.length} catatan`;
  if (!notes.length) {
    $('notesGrid').innerHTML = '<div class="notes-empty">Belum ada catatan pribadi untuk akun ini. Klik <strong>+ Tambah catatan</strong> untuk membuat catatan yang dilindungi RLS.</div>';
    return;
  }
  $('notesGrid').innerHTML = notes.map(note => {
    const updated = note.updated_at ? new Date(note.updated_at).toLocaleString('id-ID') : '';
    return `<article class="note-card">
      <div class="note-card-head">
        <span class="note-badge">Note #${escapeHTML(note.id)} · Owner #${escapeHTML(note.user_id)}</span>
        <div class="row-actions">
          <button class="small-action" data-note-action="edit" data-id="${escapeHTML(note.id)}" aria-label="Edit catatan ${escapeHTML(note.title)}" title="Edit">✎</button>
          <button class="small-action delete" data-note-action="delete" data-id="${escapeHTML(note.id)}" aria-label="Hapus catatan ${escapeHTML(note.title)}" title="Hapus">⌫</button>
        </div>
      </div>
      <h3>${escapeHTML(note.title)}</h3>
      <p>${escapeHTML(note.content)}</p>
      <div class="note-card-foot"><span>Dilindungi RLS PostgreSQL</span><span>${escapeHTML(updated)}</span></div>
    </article>`;
  }).join('');
}

function clearItemErrors() {
  ['name', 'code', 'category', 'location', 'quantity', 'status', 'description'].forEach(key => {
    const field = $(`item${key[0].toUpperCase()}${key.slice(1)}`);
    const error = $(`${key}Error`);
    if (field) field.removeAttribute('aria-invalid');
    if (error) error.textContent = '';
  });
}

function setItemFieldError(key, message) {
  const field = $(`item${key[0].toUpperCase()}${key.slice(1)}`);
  const error = $(`${key}Error`);
  if (field) field.setAttribute('aria-invalid', 'true');
  if (error) error.textContent = message;
}

function validateItemForm() {
  clearItemErrors();
  const values = {
    name: $('itemName').value.trim(),
    code: $('itemCode').value.trim().toUpperCase(),
    category: $('itemCategory').value,
    location: $('itemLocation').value.trim(),
    quantity: $('itemQuantity').value,
    status: $('itemStatus').value,
    description: $('itemDescription').value.trim()
  };
  let valid = true;
  if (values.name.length < 2) { setItemFieldError('name', 'Nama barang minimal 2 karakter.'); valid = false; }
  if (!values.code || !/^[A-Z0-9][A-Z0-9-]{1,29}$/.test(values.code)) { setItemFieldError('code', 'Gunakan 2–30 karakter: huruf, angka, atau tanda hubung.'); valid = false; }
  if (!['Elektronik', 'Furnitur', 'Laboratorium', 'Perlengkapan'].includes(values.category)) { setItemFieldError('category', 'Pilih kategori yang tersedia.'); valid = false; }
  if (values.location.length < 2) { setItemFieldError('location', 'Lokasi minimal 2 karakter.'); valid = false; }
  const quantity = Number(values.quantity);
  if (values.quantity === '' || !Number.isInteger(quantity) || quantity < 0 || quantity > 100000) { setItemFieldError('quantity', 'Jumlah harus bilangan bulat 0–100.000.'); valid = false; }
  if (!Object.hasOwn(STATUS, values.status)) { setItemFieldError('status', 'Pilih status yang valid.'); valid = false; }
  if (values.description.length > 1000) { setItemFieldError('description', 'Deskripsi maksimal 1000 karakter.'); valid = false; }
  const duplicate = items.some(item => String(item.code).toUpperCase() === values.code && String(item.id) !== String(editingItemId));
  if (duplicate) { setItemFieldError('code', 'Kode aset sudah digunakan.'); valid = false; }
  if (valid) values.quantity = quantity;
  return valid ? values : null;
}

function openItemForm(item = null) {
  editingItemId = item ? item.id : null;
  $('modalTitle').textContent = item ? 'Edit barang' : 'Tambah barang';
  $('saveItemBtn').textContent = item ? 'Simpan perubahan' : 'Simpan barang';
  $('itemName').value = item?.name ?? '';
  $('itemCode').value = item?.code ?? '';
  $('itemCategory').value = item?.category ?? '';
  $('itemLocation').value = item?.location ?? '';
  $('itemQuantity').value = item?.quantity ?? 1;
  $('itemStatus').value = item?.status ?? 'available';
  $('itemDescription').value = item?.description ?? '';
  clearItemErrors();
  $('itemModal').hidden = false;
  document.body.style.overflow = 'hidden';
  setTimeout(() => $('itemName').focus(), 0);
}

function closeItemForm() {
  $('itemModal').hidden = true;
  document.body.style.overflow = '';
  editingItemId = null;
}

function clearNoteErrors() {
  ['noteTitleInput', 'noteContentInput'].forEach(id => $(id).removeAttribute('aria-invalid'));
  $('noteTitleError').textContent = '';
  $('noteContentError').textContent = '';
}

function validateNoteForm() {
  clearNoteErrors();
  const title = $('noteTitleInput').value.trim();
  const content = $('noteContentInput').value.trim();
  let valid = true;
  if (title.length < 2 || title.length > 120) {
    $('noteTitleInput').setAttribute('aria-invalid', 'true');
    $('noteTitleError').textContent = 'Judul catatan harus 2–120 karakter.';
    valid = false;
  }
  if (content.length < 1 || content.length > 4000) {
    $('noteContentInput').setAttribute('aria-invalid', 'true');
    $('noteContentError').textContent = 'Isi catatan harus 1–4000 karakter.';
    valid = false;
  }
  return valid ? { title, content } : null;
}

function openNoteForm(note = null) {
  editingNoteId = note ? note.id : null;
  $('noteModalTitle').textContent = note ? 'Edit catatan pribadi' : 'Tambah catatan pribadi';
  $('saveNoteBtn').textContent = note ? 'Simpan perubahan' : 'Simpan catatan';
  $('noteTitleInput').value = note?.title ?? '';
  $('noteContentInput').value = note?.content ?? '';
  clearNoteErrors();
  $('noteModal').hidden = false;
  document.body.style.overflow = 'hidden';
  setTimeout(() => $('noteTitleInput').focus(), 0);
}

function closeNoteForm() {
  $('noteModal').hidden = true;
  document.body.style.overflow = '';
  editingNoteId = null;
}

function toast(title, message, type = 'success') {
  const node = document.createElement('div');
  node.className = `toast ${type}`;
  node.innerHTML = `<span class="toast-mark">${type === 'success' ? '✓' : '!'}</span><div><strong>${escapeHTML(title)}</strong><p>${escapeHTML(message)}</p></div>`;
  $('toastRegion').appendChild(node);
  setTimeout(() => node.remove(), 4200);
}

async function saveItem(values) {
  const wasEditing = editingItemId !== null;
  $('saveItemBtn').disabled = true;
  $('saveItemBtn').textContent = 'Menyimpan...';
  try {
    if (wasEditing) {
      await apiRequest(`/items/${encodeURIComponent(editingItemId)}`, { method: 'PUT', body: JSON.stringify(values) });
    } else {
      await apiRequest('/items', { method: 'POST', body: JSON.stringify(values) });
    }
    closeItemForm();
    await loadItems({ quiet: true });
    toast(wasEditing ? 'Perubahan disimpan' : 'Barang ditambahkan', 'Data berhasil disimpan ke PostgreSQL.');
  } catch (error) {
    toast('Gagal menyimpan', error.message, 'error');
  } finally {
    $('saveItemBtn').disabled = false;
    $('saveItemBtn').textContent = wasEditing ? 'Simpan perubahan' : 'Simpan barang';
  }
}

async function saveNote(values) {
  const wasEditing = editingNoteId !== null;
  $('saveNoteBtn').disabled = true;
  $('saveNoteBtn').textContent = 'Menyimpan...';
  try {
    if (wasEditing) {
      await apiRequest(`/notes/${encodeURIComponent(editingNoteId)}`, { method: 'PUT', body: JSON.stringify(values) });
    } else {
      await apiRequest('/notes', { method: 'POST', body: JSON.stringify(values) });
    }
    closeNoteForm();
    await loadNotes({ quiet: true });
    toast(wasEditing ? 'Catatan diperbarui' : 'Catatan ditambahkan', 'Disimpan dengan proteksi RLS PostgreSQL.');
  } catch (error) {
    toast('Gagal menyimpan catatan', error.message, 'error');
  } finally {
    $('saveNoteBtn').disabled = false;
    $('saveNoteBtn').textContent = wasEditing ? 'Simpan perubahan' : 'Simpan catatan';
  }
}

function askDelete(kind, id) {
  if (kind === 'item') {
    const item = items.find(entry => String(entry.id) === String(id));
    if (!item) return;
    $('confirmTitle').textContent = 'Hapus barang?';
    $('confirmText').textContent = `Barang “${item.name}” (${item.code}) akan dihapus dari inventaris.`;
  } else {
    const note = notes.find(entry => String(entry.id) === String(id));
    if (!note) return;
    $('confirmTitle').textContent = 'Hapus catatan pribadi?';
    $('confirmText').textContent = `Catatan “${note.title}” akan dihapus permanen.`;
  }
  pendingDelete = { kind, id };
  $('confirmModal').hidden = false;
  document.body.style.overflow = 'hidden';
}

function closeDelete() {
  $('confirmModal').hidden = true;
  pendingDelete = null;
  document.body.style.overflow = '';
}

async function confirmDeleteAction() {
  if (!pendingDelete) return;
  const { kind, id } = pendingDelete;
  $('confirmDelete').disabled = true;
  try {
    if (kind === 'item') {
      await apiRequest(`/items/${encodeURIComponent(id)}`, { method: 'DELETE' });
      closeDelete();
      await loadItems({ quiet: true });
      toast('Barang dihapus', 'Data berhasil dihapus dari PostgreSQL.');
    } else {
      await apiRequest(`/notes/${encodeURIComponent(id)}`, { method: 'DELETE' });
      closeDelete();
      await loadNotes({ quiet: true });
      toast('Catatan dihapus', 'Catatan pribadi berhasil dihapus.');
    }
  } catch (error) {
    toast('Gagal menghapus', error.message, 'error');
  } finally {
    $('confirmDelete').disabled = false;
  }
}

async function runRlsProbe(mode) {
  const id = Number($('probeNoteId').value);
  const output = $('probeResult');
  output.hidden = false;
  if (!Number.isInteger(id) || id <= 0) {
    output.textContent = 'Masukkan ID catatan bilangan bulat positif (misal: 1).';
    return;
  }
  const path = `${API_BASE}/notes/${id}`;
  const init = mode === 'read'
    ? { method: 'GET', credentials: 'same-origin' }
    : {
        method: 'PUT',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: 'Uji Ubah Lintas Akun', content: `Percobaan ubah oleh ${currentUser?.email}` })
      };

  try {
    const response = await fetch(path, init);
    const text = await response.text();
    let parsed = text;
    try { parsed = JSON.stringify(JSON.parse(text), null, 2); } catch (_) {}
    output.textContent = `Akun aktif : ${currentUser?.email} (user_id=${currentUser?.id})\nRequest    : ${init.method} ${path}\nHTTP Status: ${response.status} ${response.statusText}\nResponse   :\n${parsed}`;
  } catch (error) {
    output.textContent = `Request gagal: ${error.message}`;
  }
}

async function handleLogin(event) {
  event.preventDefault();
  $('loginError').hidden = true;
  $('loginSubmitBtn').disabled = true;
  try {
    const result = await apiRequest('/auth/login', {
      method: 'POST',
      body: JSON.stringify({
        email: $('loginEmail').value.trim(),
        password: $('loginPassword').value
      })
    });
    currentUser = result.user;
    $('loginForm').reset();
    showAppShell();
    await Promise.all([loadItems({ quiet: true }), loadNotes({ quiet: true })]);
    toast('Berhasil masuk', `Selamat datang, ${currentUser.name}.`);
  } catch (error) {
    $('loginError').textContent = error.message;
    $('loginError').hidden = false;
  } finally {
    $('loginSubmitBtn').disabled = false;
  }
}

async function handleRegister(event) {
  event.preventDefault();
  $('registerError').hidden = true;
  $('registerSubmitBtn').disabled = true;
  try {
    const result = await apiRequest('/auth/register', {
      method: 'POST',
      body: JSON.stringify({
        name: $('registerName').value.trim(),
        email: $('registerEmail').value.trim(),
        department: $('registerDepartment').value.trim(),
        password: $('registerPassword').value
      })
    });
    currentUser = result.user;
    $('registerForm').reset();
    showAppShell();
    await Promise.all([loadItems({ quiet: true }), loadNotes({ quiet: true })]);
    toast('Akun dibuat', `Selamat datang, ${currentUser.name}.`);
  } catch (error) {
    $('registerError').textContent = error.message;
    $('registerError').hidden = false;
  } finally {
    $('registerSubmitBtn').disabled = false;
  }
}

async function handleLogout() {
  closeAccountMenu();
  closeAccountDialog();
  try {
    await apiRequest('/auth/logout', { method: 'POST' });
  } catch (_) {}
  currentUser = null;
  items = [];
  notes = [];
  $('probeResult').hidden = true;
  showAuthView('login');
  toast('Berhasil keluar', 'Sesi ditutup. Masuk kembali untuk melihat data yang tersimpan.');
}

async function bootstrap() {
  try {
    const session = await apiRequest('/auth/me');
    currentUser = session.user;
    showAppShell();
    await Promise.all([loadItems({ quiet: true }), loadNotes({ quiet: true })]);
  } catch {
    showAuthView('login');
  }
}

// Auth listeners
$('tabLoginBtn').addEventListener('click', () => showAuthView('login'));
$('tabRegisterBtn').addEventListener('click', () => showAuthView('register'));
$('loginForm').addEventListener('submit', handleLogin);
$('registerForm').addEventListener('submit', handleRegister);
document.querySelectorAll('[data-fill-account]').forEach(btn => {
  btn.addEventListener('click', () => {
    const preset = TEST_ACCOUNTS[btn.dataset.fillAccount];
    if (!preset) return;
    $('loginEmail').value = preset.email;
    $('loginPassword').value = preset.password;
    $('loginError').hidden = true;
  });
});

// Logout listeners
$('topbarLogoutBtn').addEventListener('click', handleLogout);
$('menuLogoutBtn').addEventListener('click', handleLogout);
$('modalLogoutBtn').addEventListener('click', handleLogout);

// Item & Note modal listeners
$('addItemBtn').addEventListener('click', () => openItemForm());
$('closeModal').addEventListener('click', closeItemForm);
$('cancelModal').addEventListener('click', closeItemForm);
$('itemModal').addEventListener('click', event => { if (event.target === $('itemModal')) closeItemForm(); });
$('itemForm').addEventListener('submit', event => { event.preventDefault(); const values = validateItemForm(); if (values) saveItem(values); });

$('addNoteBtn').addEventListener('click', () => openNoteForm());
$('closeNoteModal').addEventListener('click', closeNoteForm);
$('cancelNoteModal').addEventListener('click', closeNoteForm);
$('noteModal').addEventListener('click', event => { if (event.target === $('noteModal')) closeNoteForm(); });
$('noteForm').addEventListener('submit', event => { event.preventDefault(); const values = validateNoteForm(); if (values) saveNote(values); });

$('inventoryBody').addEventListener('click', event => {
  const button = event.target.closest('button[data-action]');
  if (!button) return;
  const item = items.find(entry => String(entry.id) === button.dataset.id);
  if (button.dataset.action === 'edit' && item) openItemForm(item);
  if (button.dataset.action === 'delete') askDelete('item', button.dataset.id);
});

$('notesGrid').addEventListener('click', event => {
  const button = event.target.closest('button[data-note-action]');
  if (!button) return;
  const note = notes.find(entry => String(entry.id) === button.dataset.id);
  if (button.dataset.noteAction === 'edit' && note) openNoteForm(note);
  if (button.dataset.noteAction === 'delete') askDelete('note', button.dataset.id);
});

$('probeReadBtn').addEventListener('click', () => runRlsProbe('read'));
$('probeUpdateBtn').addEventListener('click', () => runRlsProbe('update'));

$('searchInput').addEventListener('input', event => { searchTerm = event.target.value.trim(); renderItems(); });
$('categoryFilter').addEventListener('change', event => { categoryValue = event.target.value; renderItems(); });
$('statusFilter').addEventListener('change', event => { statusValue = event.target.value; renderItems(); });
$('cancelDelete').addEventListener('click', closeDelete);
$('confirmDelete').addEventListener('click', confirmDeleteAction);
$('confirmModal').addEventListener('click', event => { if (event.target === $('confirmModal')) closeDelete(); });
$('mobileMenu').addEventListener('click', () => $('sidebar').classList.toggle('open'));
$('refreshItemsBtn').addEventListener('click', async () => {
  $('refreshItemsBtn').disabled = true;
  $('refreshItemsBtn').textContent = 'Memuat...';
  try { await loadItems(); }
  finally { $('refreshItemsBtn').disabled = false; $('refreshItemsBtn').textContent = 'Muat ulang'; }
});

document.querySelectorAll('[data-account-trigger]').forEach(button => {
  button.addEventListener('click', () => toggleAccountMenu(button));
});
$('editProfileBtn').addEventListener('click', () => openAccountDialog('profileModal'));
$('accountHelpBtn').addEventListener('click', () => openAccountDialog('helpModal'));
$('sidebarHelpBtn').addEventListener('click', () => openAccountDialog('helpModal'));
document.querySelectorAll('[data-close-account-dialog]').forEach(button => button.addEventListener('click', closeAccountDialog));
['profileModal', 'helpModal'].forEach(id => {
  $(id).addEventListener('click', event => { if (event.target === $(id)) closeAccountDialog(); });
});
$('helpInventoryBtn').addEventListener('click', () => {
  closeAccountDialog();
  location.hash = 'notes';
  showView({ focus: true });
});

document.addEventListener('click', event => {
  if (!event.target.closest('[data-account-trigger], #accountMenu')) closeAccountMenu();
});
document.addEventListener('focusin', event => {
  if (!$('accountMenu').hidden && !event.target.closest('[data-account-trigger], #accountMenu')) closeAccountMenu();
});
window.addEventListener('resize', () => closeAccountMenu());
window.addEventListener('hashchange', () => { if (currentUser) showView({ focus: true }); });
document.querySelectorAll('[data-view], .brand').forEach(link => {
  link.addEventListener('click', () => $('sidebar').classList.remove('open'));
});
document.addEventListener('keydown', event => {
  if (event.key === 'Escape') {
    if (!$('itemModal').hidden) closeItemForm();
    if (!$('noteModal').hidden) closeNoteForm();
    if (!$('confirmModal').hidden) closeDelete();
    if (!$('profileModal').hidden || !$('helpModal').hidden) closeAccountDialog();
    if (!$('accountMenu').hidden) closeAccountMenu({ restoreFocus: true });
    $('sidebar').classList.remove('open');
  }
});

bootstrap();
