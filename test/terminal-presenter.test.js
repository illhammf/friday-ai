import test from 'node:test';
import assert from 'node:assert/strict';
import { createTerminalPresenter } from '../src/application/terminal-presenter.js';

function sink({ tty = false } = {}) {
  let value = '';
  return {
    isTTY: tty,
    write(chunk) { value += chunk; },
    text() { return value; },
  };
}

test('renders readable human output without ANSI when color is disabled', () => {
  const stream = sink({ tty: true });
  const presenter = createTerminalPresenter({
    stream,
    errorStream: stream,
    color: false,
    now: () => new Date('2026-11-19T01:54:21.000Z'),
    timezone: 'Asia/Jakarta',
    previews: true,
  });
  presenter.startup({ name: 'FRIDAY AI', version: '1.0.0', model: 'gemini-test' });
  presenter.incoming({ conversationType: 'private', messageType: 'chat', preview: 'Halo\n\u001b[31mrahasia\u001b[0m' });
  assert.match(stream.text(), /FRIDAY AI/);
  assert.match(stream.text(), /PRIVATE MESSAGE/);
  assert.doesNotMatch(stream.text(), /\u001b\[/);
  assert.match(stream.text(), /rahasia/);
});

test('falls back safely for invalid timezone and supports NO_COLOR-like non-TTY output', () => {
  const stream = sink();
  const presenter = createTerminalPresenter({
    stream,
    errorStream: stream,
    color: true,
    now: () => new Date('2026-11-19T01:54:21.000Z'),
    timezone: 'not/a-real-zone',
  });
  presenter.status('WAITING', 'yellow');
  assert.match(stream.text(), /\[08:54:21\]/);
  assert.doesNotMatch(stream.text(), /\u001b\[/);
});

test('json mode keeps safe operational fields and does not include previews', () => {
  const stream = sink();
  const presenter = createTerminalPresenter({ mode: 'json', stream, errorStream: stream });
  presenter.incoming({ conversationType: 'group', messageType: 'chat', preview: 'private content' });
  const event = JSON.parse(stream.text());
  assert.equal(event.conversationType, 'group');
  assert.equal(event.hasPreview, true);
  assert.equal('preview' in event, false);
  assert.doesNotMatch(stream.text(), /private content/);
});

test('json startup is machine-readable and quiet mode still reports critical failures', () => {
  const jsonStream = sink();
  const jsonPresenter = createTerminalPresenter({ mode: 'json', stream: jsonStream, errorStream: jsonStream });
  jsonPresenter.startup({ name: 'FRIDAY AI', version: '1.0.0', model: 'gemini-test' });
  const startup = JSON.parse(jsonStream.text());
  assert.equal(startup.event, 'startup');
  assert.equal(startup.status, 'starting');

  const quietStream = sink();
  const quietPresenter = createTerminalPresenter({ mode: 'quiet', stream: quietStream, errorStream: quietStream });
  quietPresenter.stage('ai_provider_response', { outcome: 'completed' });
  quietPresenter.stage('reply_submission', { outcome: 'uncertain', category: 'transport_uncertain' });
  quietPresenter.event('error', 'RUNTIME ERROR', 'safe diagnostic');
  assert.match(quietStream.text(), /pengiriman tidak terkonfirmasi/);
  assert.match(quietStream.text(), /RUNTIME ERROR/);
  assert.doesNotMatch(quietStream.text(), /token/);
});

test('terminal write failures are isolated from the caller', () => {
  const stream = { isTTY: false, write() { throw new Error('closed'); } };
  const presenter = createTerminalPresenter({ stream, errorStream: stream });
  assert.doesNotThrow(() => presenter.stage('application_error', { outcome: 'failed' }));
});

test('human metrics label input, output, total tokens, and rejection reasons explicitly', () => {
  const stream = sink({ tty: false });
  const presenter = createTerminalPresenter({ stream, errorStream: stream, color: false });
  presenter.stage('ai_provider_response', {
    outcome: 'completed',
    durationMs: 1200,
    inputTokens: 4200,
    outputTokens: 180,
    totalTokens: 4380,
  });
  presenter.stage('message_received', {
    outcome: 'rejected',
    category: 'validation_error',
    rejectReason: 'group_prefix_required',
  });
  assert.match(stream.text(), /input=4200/);
  assert.match(stream.text(), /output=180/);
  assert.match(stream.text(), /total=4380/);
  assert.match(stream.text(), /pesan diabaikan.*group_prefix_required/);
  assert.doesNotMatch(stream.text(), /4380 tokens/);
});

test('groups one message into a tagged trace with fallback, timing, and a summary', () => {
  const stream = sink();
  let clock = Date.parse('2026-12-09T13:20:22Z');
  const presenter = createTerminalPresenter({ stream, errorStream: stream, color: false, now: () => new Date(clock) });
  const id = 'a1b2c3d4-0000-4000-8000-000000000000';
  presenter.stage('message_received', { correlationId: id, outcome: 'accepted' });
  presenter.incoming({ conversationType: 'private', messageType: 'chat' });
  presenter.stage('message_processing', { correlationId: id, outcome: 'started' });
  presenter.stage('identity_resolution', { correlationId: id, outcome: 'unavailable' });
  presenter.stage('ai_provider_attempt', { correlationId: id, outcome: 'started', modelId: 'm-1', attempt: 1 });
  clock += 10_000;
  presenter.stage('ai_provider_attempt', { correlationId: id, outcome: 'failed', modelId: 'm-1', httpStatus: 503, durationMs: 10_049 });
  presenter.stage('ai_model_fallback', { correlationId: id, outcome: 'continued', modelId: 'm-1', nextModelId: 'm-2' });
  clock += 2_000;
  presenter.stage('ai_provider_attempt', { correlationId: id, outcome: 'completed', modelId: 'm-2', durationMs: 1797 });
  presenter.stage('ai_provider_response', { correlationId: id, outcome: 'completed', inputTokens: 6431, outputTokens: 12, totalTokens: 6443 });
  presenter.stage('reply_submission', { correlationId: id, outcome: 'uncertain', category: 'transport_uncertain' });
  presenter.stage('history_persistence', { correlationId: id, outcome: 'succeeded' });
  const text = stream.text();
  assert.match(text, /┌ #a1b2 PRIVATE MESSAGE/);
  assert.match(text, /#a1b2 › menghubungi m-1/);
  assert.match(text, /#a1b2 ✖ m-1 gagal 10\.0s · HTTP 503 \(server sibuk\)/);
  assert.match(text, /#a1b2 ⇄ beralih ke m-2/);
  assert.match(text, /#a1b2 ✔ m-2 menjawab 1\.8s/);
  assert.match(text, /pengiriman tidak terkonfirmasi/);
  assert.match(text, /└ #a1b2 selesai 12\.0s · model m-2 · token 6431→12/);
  assert.doesNotMatch(text, /identity|PROCESSING|RUNTIME/);
});

test('labels a timeout plainly and hides the duplicate delivery event', () => {
  const stream = sink();
  const presenter = createTerminalPresenter({ stream, errorStream: stream, color: false });
  presenter.stage('ai_provider_attempt', { correlationId: 'zzzz9999', outcome: 'failed', modelId: 'm-1', errorName: 'TimeoutError', durationMs: 20_000 });
  presenter.event('success', 'Jawaban teks diserahkan ke WhatsApp', 'WhatsApp');
  assert.match(stream.text(), /m-1 gagal 20\.0s · timeout, tidak menjawab/);
  assert.doesNotMatch(stream.text(), /diserahkan ke WhatsApp/);
});
