export function validateNote(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { errors: { body: 'Data catatan harus berupa objek JSON.' } };
  }

  const note = {
    title: typeof body.title === 'string' ? body.title.trim() : '',
    content: typeof body.content === 'string' ? body.content.trim() : ''
  };
  const errors = {};
  if (note.title.length < 2 || note.title.length > 120) {
    errors.title = 'Judul catatan harus 2–120 karakter.';
  }
  if (note.content.length < 1 || note.content.length > 4000) {
    errors.content = 'Isi catatan harus 1–4000 karakter.';
  }
  return { note, errors };
}
