import test from 'node:test';
import assert from 'node:assert/strict';
import { initializeWithRetry, isTransientNetworkError } from '../src/whatsapp/startup-retry.js';

const reset = () => {};
const resetError = () => Object.assign(new Error('net::ERR_CONNECTION_RESET at https://web.whatsapp.com/'));

test('recognizes temporary network failures only', () => {
  assert.equal(isTransientNetworkError(resetError()), true);
  assert.equal(isTransientNetworkError(new Error('net::ERR_NAME_NOT_RESOLVED')), true);
  assert.equal(isTransientNetworkError(new Error('Authentication failure')), false);
  assert.equal(isTransientNetworkError(undefined), false);
});

test('retries a temporary failure, resets between attempts, then succeeds', async () => {
  const events = [];
  let calls = 0;
  const result = await initializeWithRetry({
    initialize: async () => { if (++calls < 3) throw resetError(); return 'ready'; },
    reset: () => events.push('reset'),
    sleep: async (ms) => events.push(`sleep ${ms}`),
    delayMs: 100,
  });
  assert.equal(result, 'ready');
  assert.deepEqual(events, ['reset', 'sleep 100', 'reset', 'sleep 200']);
});

test('gives up after the last attempt with the original error', async () => {
  let calls = 0;
  await assert.rejects(initializeWithRetry({
    initialize: async () => { calls++; throw resetError(); },
    reset, sleep: async () => {}, attempts: 3,
  }), /ERR_CONNECTION_RESET/);
  assert.equal(calls, 3);
});

test('does not retry other errors or after shutdown began', async () => {
  let calls = 0;
  await assert.rejects(initializeWithRetry({
    initialize: async () => { calls++; throw new Error('boom'); }, reset, sleep: async () => {},
  }), /boom/);
  assert.equal(calls, 1);
  await assert.rejects(initializeWithRetry({
    initialize: async () => { calls++; throw resetError(); }, reset, sleep: async () => {}, shouldStop: () => true,
  }), /ERR_CONNECTION_RESET/);
  assert.equal(calls, 2);
});
