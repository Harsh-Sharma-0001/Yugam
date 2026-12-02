/**
 * Shared timeout utility with AbortSignal cancellation propagation for LLM, HTTP, and PDF calls (P1-01).
 */
export async function withTimeout(
  promiseOrFactory,
  timeoutMs = 20_000,
  labelOrOptions = "Operation",
  statusCode = 504
) {
  const opts =
    labelOrOptions && typeof labelOrOptions === "object"
      ? labelOrOptions
      : { label: labelOrOptions, statusCode };

  const label = opts.label || "Operation";
  const effectiveStatusCode = opts.statusCode ?? statusCode ?? 504;
  const parentSignal = opts.parentSignal;

  const controller = new AbortController();
  let timer;
  let onParentAbort = null;

  if (parentSignal) {
    if (parentSignal.aborted) {
      controller.abort(parentSignal.reason);
    } else {
      onParentAbort = () => controller.abort(parentSignal.reason);
      parentSignal.addEventListener("abort", onParentAbort, { once: true });
    }
  }

  const promise =
    typeof promiseOrFactory === "function"
      ? promiseOrFactory(controller.signal)
      : promiseOrFactory;

  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => {
          const err = new Error(`${label} timed out after ${timeoutMs}ms`);
          err.statusCode = effectiveStatusCode;
          err.isTimeout = true;
          controller.abort(err);
          reject(err);
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
    if (parentSignal && onParentAbort) {
      parentSignal.removeEventListener("abort", onParentAbort);
    }
  }
}
