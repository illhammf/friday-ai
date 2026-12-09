import test from 'node:test';
import assert from 'node:assert/strict';
import { createMessageService } from '../src/application/message-service.js';
import {
  classifyUnsupportedAction,
  isVoiceResponseRequest,
} from '../src/ai/action-intent.js';
import {
  getConversationIntentInstruction,
  selectConversationContext,
} from '../src/ai/conversation-context-policy.js';
import { dropStaleUnanswered } from '../src/ai/conversation-context.js';
import { analyzeList, getListFactsInstruction } from '../src/ai/list-analysis.js';
import { MAX_SPEECH_CHARACTERS, toSpeechText } from '../src/ai/voice-answer.js';
import { systemInstruction } from '../src/config/system-instruction.js';

const entry = (role, text) => ({ role, parts: [{ text }] });
const history = [
  entry('user', 'Jelaskan stack.'),
  entry('model', 'Stack itu LIFO.'),
];

function harness({ ask, generate, sendVoice } = {}) {
  const calls = [];
  const none = () => false;
  const service = createMessageService({
    botName: 'Friday',
    getReadyAt: () => 100,
    sessions: { privateSessionId: (id) => `private:${id}`, groupSessionId: (id) => `group:${id}` },
    memory: { parseCommand: () => null, handleCommand: () => null },
    video: { getUrls: () => [], isDownloadRequest: none },
    sticker: { isRequest: none },
    image: { isGenerationRequest: none },
    assistant: { ask: ask || (async () => 'Git clone menyalin repository.'), getFailureMessage: () => 'AI gagal.' },
    audio: {
      transcribe: async () => '',
      generate: generate || (async (text) => ({ path: `/tmp/${text}` })),
      getFailureMessage: (_error, answer) => `VN gagal.\n\n${answer}`,
    },
    history: {
      save: (...args) => calls.push(['save', ...args]),
      saveConversationTurn: (...args) => calls.push(['turn', ...args]),
    },
    formatMessage: (text) => text,
    deliver: {
      sendVoice: sendVoice || (async (chatId, path) => { calls.push(['voice', chatId, path]); return {}; }),
    },
    logger: { stage: (stage, fields) => calls.push(['stage', stage, fields.outcome, fields.correlationId]) },
  });
  const send = (text, { user = 'a', correlationId } = {}) => service.handle({
    chatId: `${user}@c.us`, senderId: `${user}@c.us`, chatType: 'private',
    messageType: 'chat', text, timestamp: 101, correlationId,
  }, { reply: async (reply) => { calls.push(['reply', reply]); return {}; } });
  const of = (type) => calls.filter(([kind]) => kind === type);
  return { send, of };
}

test('speaks the final explanation without leading processing narration', async () => {
  const spoken = [];
  const { send } = harness({
    ask: async () => 'Siap! Aku akan buatkan VN-nya. **Git clone** menyalin repository.',
    generate: async (text) => { spoken.push(text); return { path: '/tmp/a.ogg' }; },
  });
  await send('jelaskan git clone pakai VN');
  assert.deepEqual(spoken, ['Git clone menyalin repository.']);
});

test('keeps words like "tunggu" when they belong to the explanation', () => {
  const text = 'Git clone menyalin repo. Tunggu sampai selesai.';
  assert.equal(toSpeechText(text), text);
});

test('narration-only and oversized answers never reach TTS', async () => {
  for (const answer of ['Oke, tunggu sebentar ya.', 'a'.repeat(MAX_SPEECH_CHARACTERS + 1)]) {
    const { send, of } = harness({ ask: async () => answer, generate: async () => assert.fail('TTS') });
    await send('balas pakai vn');
    assert.equal(of('voice').length, 0);
    assert.equal(of('reply').length, 1);
  }
});

test('TTS failure falls back to text, uncertain submission is never resent', async () => {
  const failed = harness({ generate: async () => { throw new Error('tts'); } });
  await failed.send('pakai vn dong');
  assert.match(failed.of('reply')[0][1], /Git clone/);

  const uncertain = harness({ sendVoice: async () => { throw new Error('socket'); } });
  await uncertain.send('pakai vn dong');
  assert.equal(uncertain.of('reply').length, 0);
  assert.equal(uncertain.of('turn').length, 0);
});

test('concurrent voice requests keep audio and correlation id with their chat', async () => {
  const { send, of } = harness({
    ask: async ({ question }) => {
      const name = question.split(' ')[1];
      await new Promise((resolve) => setTimeout(resolve, name === 'alpha' ? 15 : 1));
      return `jawaban ${name}`;
    },
  });
  await Promise.all([
    send('bahas alpha pakai vn', { user: 'a', correlationId: 'id-a' }),
    send('bahas beta pakai vn', { user: 'b', correlationId: 'id-b' }),
  ]);
  assert.deepEqual(of('voice').map(([, chat, path]) => [chat, path]).sort(), [
    ['a@c.us', '/tmp/jawaban alpha'], ['b@c.us', '/tmp/jawaban beta'],
  ]);
  assert.deepEqual([...new Set(of('stage').map((call) => call[3]))].sort(), ['id-a', 'id-b']);
});

test('only real voice requests switch the reply format', () => {
  for (const text of ['jelaskan pakai VN yaa', 'balas pakai suara', 'vn dong', 'kirim voice note', 'bacakan ini']) {
    assert.equal(isVoiceResponseRequest(text), true, text);
  }
  for (const text of ['tadi dosen ngomong apa ya', 'apa singkatan VN?', 'jangan pakai vn']) {
    assert.equal(isVoiceResponseRequest(text), false, text);
  }
});

test('technical or hypothetical mentions are not action requests', () => {
  for (const text of [
    'buatkan kode python untuk kirim pesan otomatis',
    'buatkan fungsi untuk delete file di node',
    'kalau aku keluar dari grup apakah histori hilang?',
  ]) {
    assert.equal(classifyUnsupportedAction(text), null, text);
  }
  assert.equal(classifyUnsupportedAction('tolong hapus folder itu'), 'delete_file');
});

test('leave-group joke gets an honest reply without calling the model', async () => {
  const { send, of } = harness({ ask: async () => assert.fail('model') });
  await send('Friday leave aja dari Grup');
  assert.match(of('reply')[0][1], /nggak bisa leave grup/i);
  assert.doesNotMatch(of('reply')[0][1], /sudah/i);
});

test('classifies casual reactions and keeps technical follow-ups in context', () => {
  const intent = (text) => selectConversationContext(history, text).intent;
  assert.equal(intent('Tess'), 'short');
  assert.equal(intent('WKWKWK'), 'laughter');
  assert.equal(intent('Friday apaa sih ga jelas'), 'clarification');
  assert.equal(intent('Aman saja Friday, kamu jangan minta maaf terus'), 'correction');
  for (const text of ['sebutkan salah satu contoh stack', 'terus sekarang kompleksitas stack gimana']) {
    assert.equal(selectConversationContext(history, text).history.length, 2, text);
  }
  assert.doesNotMatch(getConversationIntentInstruction('correction'), /minta maaf bila sesuai/);
});

test('drops a backlog of unanswered messages but keeps the latest one', () => {
  const backlog = [
    entry('user', 'lama 1'), entry('user', 'lama 2'),
    ...history,
    entry('user', 'gagal 1'), entry('user', 'gagal 2'),
  ];
  assert.deepEqual(dropStaleUnanswered(backlog), [...history, entry('user', 'gagal 2')]);
});

const link = (n) => `https://github.com/contoh${n}/repo`;
const list = (count, tail = '') => Array.from({ length: count }, (_, i) =>
  `${i + 1}. Peserta ${i + 1} ${link(i + 1)}`).join('\n') + tail;

test('counts complete, incomplete, duplicate, and unnumbered entries', () => {
  const cut = analyzeList(list(9, '\n10. Peserta 10 (2025…'));
  assert.deepEqual([cut.entries, cut.completeUrls, cut.incompleteEntries, cut.truncated], [10, 9, 1, true]);
  const whole = analyzeList(list(23));
  assert.deepEqual([whole.entries, whole.completeUrls, whole.truncated], [23, 23, false]);
  assert.equal(analyzeList(`${link(1)}\n${link(1)}/`).uniqueUrls, 1);
  assert.equal(analyzeList(`cek ${link(1)} dan ${link(2)}, ya.`).completeUrls, 2);
  assert.equal(analyzeList(`1. ${link(1)}\n2.\n3. ${link(3)}`).emptyEntries, 1);
  assert.equal(analyzeList(list(150)).entries, 150);
});

test('adds list facts only for counting questions and admits a missing list', () => {
  const source = [entry('user', list(9, '\n10. Peserta 10…'))];
  assert.match(getListFactsInstruction('ada berapa total link itu?', source), /entri terlihat=10; URL lengkap=9/);
  assert.match(getListFactsInstruction('ada berapa total link itu?', source), /belum bisa dipastikan/);
  assert.match(getListFactsInstruction('berapa jumlah link tadi?', []), /Jangan menyebut angka/);
  assert.equal(getListFactsInstruction('kirim link peserta 6', source), '');
});

test('system instruction separates ownership, reading, saving, and deleting', () => {
  assert.match(systemInstruction, /bukan milikmu/);
  assert.match(systemInstruction, /Membaca bukan menyimpan/);
  assert.match(systemInstruction, /bukan menghapus/);
});
