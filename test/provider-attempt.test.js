import test from 'node:test';
import assert from 'node:assert/strict';
import { createModelHealth, generateWithModelFallback, isModelFallbackError } from '../src/ai/model-fallback.js';
import { generateWithRetry, getProviderTimeoutMs, isProviderTimeout } from '../src/ai/provider-attempt.js';
import { getAiFailureMessage } from '../src/ai/ai-failure-message.js';

const unavailable = () => Object.assign(new Error('The model is overloaded. UNAVAILABLE'), { status: 503 });
const base = { model: 'm-1', contents: [], config: {}, sleep: async () => {} };

test('a hanging provider call is cut off at the timeout and aborted', async () => {
  let aborted = false;
  const started = Date.now();
  await assert.rejects(generateWithRetry({
    ...base, timeoutMs: 30, maxAttempts: 1,
    generate: ({ config }) => new Promise((_, reject) => {
      config.abortSignal.addEventListener('abort', () => { aborted = true; reject(new Error('aborted')); });
    }),
  }), (error) => isProviderTimeout(error) && isModelFallbackError(error));
  assert.equal(aborted, true);
  assert.ok(Date.now() - started < 1000);
  assert.match(getAiFailureMessage(Object.assign(new Error('x'), { code: 'GEMINI_TIMEOUT' })), /sibuk/);
});

test('overload fails fast when a fallback model exists, and retries when it does not', async () => {
  let calls = 0;
  const failing = { ...base, generate: async () => { calls++; throw unavailable(); } };
  await assert.rejects(generateWithRetry({ ...failing, canFallback: true }), /overloaded/);
  assert.equal(calls, 1);
  calls = 0;
  await assert.rejects(generateWithRetry({ ...failing, canFallback: false }), /overloaded/);
  assert.equal(calls, 2);
});

test('a later model answers right after an overloaded one without waiting', async () => {
  const health = createModelHealth();
  const chain = health.order(['m-1', 'm-2']);
  const tried = [];
  const result = await generateWithModelFallback(chain, (model) => generateWithRetry({
    ...base, model, canFallback: chain.indexOf(model) < chain.length - 1,
    generate: async ({ model: used }) => { tried.push(used); if (used === 'm-1') throw unavailable(); return 'ok'; },
  }), { onFallback: ({ model }) => health.markFailed(model) });
  assert.equal(result, 'ok');
  assert.deepEqual(tried, ['m-1', 'm-2']);
});

test('model health skips a failed model until its cooldown ends', () => {
  let clock = 0;
  const health = createModelHealth({ cooldownMs: 100, now: () => clock });
  assert.deepEqual(health.order(['a', 'b']), ['a', 'b']);
  health.markFailed('a');
  assert.deepEqual(health.order(['a', 'b']), ['b', 'a']);
  clock = 101;
  assert.deepEqual(health.order(['a', 'b']), ['a', 'b']);
  health.markFailed('a'); health.markFailed('b');
  assert.deepEqual(health.order(['a', 'b']), ['a', 'b']);
  health.markHealthy('a');
  assert.equal(health.isCoolingDown('a'), false);
});

test('timeout setting is bounded and falls back to a safe default', () => {
  assert.equal(getProviderTimeoutMs('15000'), 15000);
  for (const bad of ['abc', '10', '', undefined]) assert.equal(getProviderTimeoutMs(bad), 20000);
});
