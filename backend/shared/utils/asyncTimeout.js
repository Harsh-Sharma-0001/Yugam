/**
 * Shared timeout utility for LLM calls and PDF extraction (Phase 5).
 */
export async function withTimeout(promiseOrFactory, timeoutMs = 20_000, label = "Operation", statusCode = 504) {
  let timer;
  const promise = typeof promiseOrFactory === "function" ? promiseOrFactory() : promiseOrFactory;

  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => {
          const err = new Error(`${label} timed out after ${timeoutMs}ms`);
          err.statusCode = statusCode;
          err.isTimeout = true;
          reject(err);
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}
