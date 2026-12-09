import { getSafeProviderErrorMetadata } from '../application/conversation-observability.js';

export const DEFAULT_PROVIDER_TIMEOUT_MS = 20_000;
const MIN_PROVIDER_TIMEOUT_MS = 3_000;

export function getProviderTimeoutMs(value = process.env.GEMINI_TIMEOUT_MS) {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= MIN_PROVIDER_TIMEOUT_MS
    ? Math.floor(parsed)
    : DEFAULT_PROVIDER_TIMEOUT_MS;
}

export function createProviderTimeoutError(timeoutMs) {
  const error = new Error(`Gemini tidak menjawab dalam ${timeoutMs} ms.`);
  error.name = 'TimeoutError';
  error.code = 'GEMINI_TIMEOUT';
  return error;
}

export function isProviderTimeout(error) {
  return error?.code === 'GEMINI_TIMEOUT' ||
    ['TimeoutError', 'AbortError', 'APIConnectionTimeoutError'].includes(error?.name);
}

export function isTemporaryGeminiError(error) {
  const status = Number(error?.status || error?.code);
  const message = String(error?.message || error);

  return (
    isProviderTimeout(error) ||
    [429, 500, 502, 503, 504].includes(status) ||
    /\b429\b|\b503\b|UNAVAILABLE|high demand|rate.?limit|quota exceeded|overloaded|temporarily unavailable/i.test(message)
  );
}

export function isGeminiQuotaError(error) {
  const status = Number(error?.status || error?.code);
  const message = String(error?.message || error);

  return (
    status === 429 ||
    /RESOURCE_EXHAUSTED|quota exceeded|exceeded your current quota|rate.?limit/i.test(message)
  );
}

async function callWithTimeout(generate, params, timeoutMs) {
  const controller = new AbortController();
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      reject(createProviderTimeoutError(timeoutMs));
      controller.abort();
    }, timeoutMs);
  });
  try {
    return await Promise.race([
      generate({ ...params, config: { ...params.config, abortSignal: controller.signal } }),
      timeout,
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * One model, bounded in time. When another model can take over, a temporary
 * failure is raised immediately instead of waiting and retrying the same one.
 */
export async function generateWithRetry({
  generate,
  model,
  contents,
  config,
  logStage,
  canFallback = false,
  timeoutMs = getProviderTimeoutMs(),
  maxAttempts = 2,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
}) {
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const attemptStartedAt = Date.now();
    const providerContext = {
      providerId: 'google-gemini',
      modelId: model,
      attempt,
      handlerExecutionStarted: false,
    };
    try {
      logStage?.('ai_provider_attempt', 'started', undefined, providerContext);
      const response = await callWithTimeout(
        generate,
        { model, contents, config },
        timeoutMs,
      );
      logStage?.('ai_provider_attempt', 'completed', undefined, {
        ...providerContext,
        durationMs: Date.now() - attemptStartedAt,
      });
      return response;
    } catch (error) {
      const metadata = getSafeProviderErrorMetadata(error, {
        providerId: 'google-gemini',
        modelId: model,
        handlerExecutionStarted: false,
      });
      logStage?.('ai_provider_attempt', 'failed', error, {
        ...metadata,
        ...(isProviderTimeout(error) ? { errorName: 'TimeoutError' } : {}),
        attempt,
        durationMs: Date.now() - attemptStartedAt,
      });
      if (
        !isTemporaryGeminiError(error) ||
        isGeminiQuotaError(error) ||
        canFallback ||
        attempt === maxAttempts
      ) {
        throw error;
      }

      logStage?.('ai_retry_scheduled', 'continued', error, { ...metadata, attempt });
      await sleep(1500 * attempt);
    }
  }

  throw new Error('Semua percobaan Gemini gagal.');
}
