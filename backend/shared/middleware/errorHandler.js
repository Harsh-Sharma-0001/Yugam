import { createLogger } from "../logger.js";

/**
 * Centralized sanitized Express error handling middleware & controller helper (Issue 30 & Concern 8).
 * Strips stack traces, internal DB details, secrets, and PII in production responses.
 */
export function sanitizeErrorMessage(err, statusCode = 500, fallbackMessage = "Internal server error") {
  if (process.env.NODE_ENV === "production" && statusCode >= 500) {
    return fallbackMessage;
  }
  const msg = err?.message ? String(err.message) : fallbackMessage;
  if (
    statusCode >= 500 &&
    /mongodb|mongoose|econnrefused|enotfound|etimedout|api[_-]?key|secret|password/i.test(msg)
  ) {
    return fallbackMessage;
  }
  return msg;
}

export function sendSanitizedError(
  res,
  error,
  fallbackMessage = "Internal server error",
  statusCode = 500,
  extra = {}
) {
  const effectiveStatus =
    Number(statusCode) >= 400 && Number(statusCode) < 600 ? Number(statusCode) : 500;
  const safeMessage =
    effectiveStatus < 500
      ? error?.message || fallbackMessage
      : sanitizeErrorMessage(error, effectiveStatus, fallbackMessage);

  return res.status(effectiveStatus).json({
    success: false,
    message: safeMessage,
    ...extra,
  });
}

export function createSanitizedErrorHandler(serviceName = "service") {
  const logger = createLogger(serviceName);
  return (err, req, res, next) => {
    if (res.headersSent) {
      return next(err);
    }

    const statusCode =
      Number(err?.statusCode || err?.status) >= 400 && Number(err?.statusCode || err?.status) < 600
        ? Number(err.statusCode || err.status)
        : 500;

    const cleanPath = String(req?.originalUrl || req?.url || "").split("?")[0];
    logger.error(`Error handling ${req?.method || "REQ"} ${cleanPath}`, {
      requestId: req?.requestId || req?.headers?.["x-request-id"],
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
