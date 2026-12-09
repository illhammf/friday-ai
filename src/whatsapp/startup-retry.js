const TRANSIENT_NETWORK_ERROR =
  /net::ERR_(?:CONNECTION_RESET|CONNECTION_CLOSED|CONNECTION_TIMED_OUT|TIMED_OUT|NETWORK_CHANGED|INTERNET_DISCONNECTED|NAME_NOT_RESOLVED|CONNECTION_REFUSED|EMPTY_RESPONSE|ADDRESS_UNREACHABLE)/;

export function isTransientNetworkError(error) {
  return TRANSIENT_NETWORK_ERROR.test(String(error?.message || ''));
}

/**
 * Retries a WhatsApp Web startup that failed on a temporary network error.
 * Other errors (auth, code, browser launch) fail immediately.
 */
export async function initializeWithRetry({
  initialize,
  reset,
  attempts = 4,
  delayMs = 3000,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  shouldStop = () => false,
  onRetry = () => {},
}) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await initialize();
    } catch (error) {
      if (attempt >= attempts || shouldStop() || !isTransientNetworkError(error)) {
        throw error;
      }
      onRetry({ attempt, nextAttempt: attempt + 1, attempts });
      try { await reset(); } catch { /* the failed browser may already be closed */ }
      await sleep(delayMs * attempt);
      if (shouldStop()) throw error;
    }
  }
}
