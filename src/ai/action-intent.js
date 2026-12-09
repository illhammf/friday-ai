/**
 * Small deterministic intent helpers for application-owned response routing.
 * These helpers never execute an action; they only identify requests that
 * require an honest capability response before the model is asked to answer.
 */

const VOICE_NOUN = '(?:vn|voice[\\s-]?note|voice message|pesan suara)';
const VOICE_REQUESTS = [
  `\\b(?:pakai|pake|via|lewat|melalui|menggunakan|dengan|dalam bentuk)\\s+(?:${VOICE_NOUN}|suara|audio)(?![\\p{L}])`,
  `\\b(?:kirim|buat|bikin|ubah|jadikan|balas|bales|jawab)(?:in|kan|lah)?\\b.{0,60}\\b${VOICE_NOUN}\\b`,
  `\\b${VOICE_NOUN}(?:in\\b|\\s+(?:aja|dong|ya+)\\b)`,
  `^(?:friday[\\s,:-]+)?(?:(?:coba|tolong|bisa)\\s+)?(?:bacakan|bacain|ucapkan|ngomong)\\b`,
].map((source) => new RegExp(source, 'iu'));

export function isVoiceResponseRequest(text) {
  const value = String(text || '').trim();
  if (/\b(?:jangan|gak usah|nggak usah|ga usah|tidak usah|tanpa)\b.{0,20}\b(?:vn|voice|suara|audio)\b/i.test(value)) {
    return false;
  }
  return VOICE_REQUESTS.some((pattern) => pattern.test(value));
}

// Only a command addressed to Friday counts; mentioning an action does not.
const COMMAND_START = '^(?:(?:friday|fri|tolong|coba|bisa|boleh|kamu|please|mohon|ayo|yuk)[\\s,:-]+)*';
const UNSUPPORTED_ACTIONS = [
  ['leave_group', '(?:leave|keluar)\\b.{0,30}\\b(?:grup|group)\\b'],
  ['delete_file', '(?:hapus(?:in|kan)?|delete)\\b.{0,30}\\b(?:file|berkas|folder)\\b'],
  ['send_message', '(?:kirim(?:in|kan)?|send)\\b.{0,30}\\b(?:pesan|message|chat)\\b.{0,20}\\b(?:ke|to|buat)\\b'],
].map(([kind, source]) => [kind, new RegExp(COMMAND_START + source, 'i')]);

export function classifyUnsupportedAction(text) {
  const value = String(text || '').trim();
  if (!value || /\b(?:cara|bagaimana|gimana|apa itu|jelaskan|tutorial)\b/i.test(value)) {
    return null;
  }
  return UNSUPPORTED_ACTIONS.find(([, pattern]) => pattern.test(value))?.[0] ?? null;
}

export function getUnsupportedActionResponse(kind, { playful = false } = {}) {
  if (kind === 'leave_group') {
    return playful
      ? 'WKWKWK 😭 Aku nggak bisa leave grup sendiri dongg. Kalau memang mau keluar, kamu yang perlu melakukannya.'
      : 'Aku belum bisa keluar dari grup secara otomatis. Kalau mau keluar, kamu perlu melakukannya dari WhatsApp.';
  }
  if (kind === 'delete_file') {
    return 'Aku belum punya akses penghapusan file yang aman di chat ini, jadi aku tidak akan mengklaim file sudah dihapus.';
  }
  if (kind === 'send_message') {
    return 'Aku belum bisa mengirim pesan ke orang lain secara mandiri, jadi pesan itu belum dikirim.';
  }
  return 'Aku belum bisa melakukan tindakan itu secara langsung.';
}
