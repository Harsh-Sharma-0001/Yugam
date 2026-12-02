/**
 * Centralized sanitized Express error handling middleware (Issue 30).
 * Strips stack traces, internal DB details, secrets, and PII in production responses.
 */
export function sanitizeErrorMessage(err, statusCode = 500) {
  if (process.env.NODE_ENV === "production" && statusCode >= 500) {
    return "Internal server error";
  }
  const msg = err?.message ? String(err.message) : "Internal server error";
  if (statusCode >= 500 && /mongodb|mongoose|econnrefused|api[_-]?key|secret|password/i.test(msg)) {
    return "Internal server error";
  }
  return msg;
}

export function createSanitizedErrorHandler(serviceName = "service") {
  return (err, req, res, next) => {
    if (res.headersSent) {
      return next(err);
    }

    const statusCode =
      Number(err?.statusCode || err?.status) >= 400 && Number(err?.statusCode || err?.status) < 600
        ? Number(err.statusCode || err.status)
        : 500;

    console.error(`[${serviceName}] Error handling ${req?.method || "REQ"} ${req?.originalUrl || req?.url || ""}:`, {
      statusCode,
      code: err?.code || err?.name || "INTERNAL_ERROR",
      message: err?.message || "Unknown error",
    });

    return res.status(statusCode).json({
      success: false,
      message: sanitizeErrorMessage(err, statusCode),
    });
  };
}
