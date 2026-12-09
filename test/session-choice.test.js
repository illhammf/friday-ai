import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, existsSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { archiveSession, chooseWhatsAppSession, inspectSession } from '../src/whatsapp/session-choice.js';

const target = { dataPath: '/unused', clientId: 'friday' };
const saved = { directory: '/unused/session-friday', exists: true, hasLoginData: true, lastUsed: new Date('2026-12-09T13:25:00Z') };
const quiet = { write() {} };

function run(options) {
  const archived = [];
  const answers = [...(options.answers || [])];
  return chooseWhatsAppSession({
    ...target, output: quiet, env: {}, isInteractive: true,
    inspect: () => options.session || saved,
    archive: () => { archived.push('archived'); return '/unused/archive/x'; },
    ask: async () => (answers.length ? answers.shift() : null),
    ...options,
  }).then((result) => ({ result, archived }));
}

test('skips the menu when there is no saved login', async () => {
  const { result } = await run({ session: { ...saved, hasLoginData: false } });
  assert.equal(result.action, 'fresh');
});

test('Enter and 1 keep the saved WhatsApp without touching files', async () => {
  for (const answer of ['', '1']) {
    const { result, archived } = await run({ answers: [answer] });
    assert.equal(result.action, 'resume');
    assert.deepEqual(archived, []);
  }
});

test('option 2 archives only after explicit confirmation', async () => {
  const declined = await run({ answers: ['2', 'n', '1'] });
  assert.equal(declined.result.action, 'resume');
  assert.deepEqual(declined.archived, []);
  const confirmed = await run({ answers: ['2', 'y'] });
  assert.equal(confirmed.result.action, 'new');
  assert.deepEqual(confirmed.archived, ['archived']);
});

test('exit, Ctrl+C, and invalid input behave safely', async () => {
  assert.equal((await run({ answers: ['3'] })).result.action, 'cancel');
  assert.equal((await run({ answers: [] })).result.action, 'cancel');
  assert.equal((await run({ answers: ['x', '1'] })).result.action, 'resume');
});

test('non-interactive runs and FRIDAY_WA_SESSION never prompt', async () => {
  const ask = async () => assert.fail('prompted');
  assert.equal((await run({ isInteractive: false, ask })).result.action, 'resume');
  assert.equal((await run({ env: { FRIDAY_WA_SESSION: 'resume' }, ask })).result.action, 'resume');
  const forced = await run({ env: { FRIDAY_WA_SESSION: 'new' }, ask });
  assert.equal(forced.result.action, 'new');
  assert.deepEqual(forced.archived, ['archived']);
});

test('archiveSession moves the folder instead of deleting it', () => {
  const root = mkdtempSync(join(tmpdir(), 'friday-session-'));
  const session = join(root, 'session-friday', 'Default', 'IndexedDB', 'db');
  mkdirSync(session, { recursive: true });
  writeFileSync(join(session, 'data'), 'x');
  assert.equal(inspectSession({ dataPath: root, clientId: 'friday' }).hasLoginData, true);
  const moved = archiveSession({ dataPath: root, clientId: 'friday' }, { now: () => new Date('2026-12-09T00:00:00Z') });
  assert.equal(existsSync(join(root, 'session-friday')), false);
  assert.equal(existsSync(join(moved, 'Default', 'IndexedDB', 'db', 'data')), true);
  assert.match(moved, /archive[\\/]session-friday-2026-12-09/);
});
