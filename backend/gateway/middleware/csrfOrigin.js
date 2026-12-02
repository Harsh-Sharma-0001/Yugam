const MUTATING_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

function normalizeOrigin(rawUrl) {
  if (!rawUrl || typeof rawUrl !== "string") return "";
  try {
    return new URL(rawUrl.trim()).origin;
  } catch {
    return "";
  }
}

function extractRequestOrigin(headers = {}) {
  if (typeof headers.origin === "string" && headers.origin.trim()) {
    return normalizeOrigin(headers.origin);
  }
  if (typeof headers.referer === "string" && headers.referer.trim()) {
    return normalizeOrigin(headers.referer);
  }
  return "";
}

function hasSessionAuthCookie(req) {
  if (req?.cookies?.session) return true;
  const rawCookie = req?.headers?.cookie;
  return typeof rawCookie === "string" && /(?:^|;\s*)session=/.test(rawCookie);
}

/**
 * Enforces trusted Origin / Referer matching FRONTEND_URL on state-changing
 * HTTP requests, protecting cookie-authenticated routes from CSRF (P1-14).
 * Explicitly exempts external Razorpay webhooks.
 */
export function createCsrfOriginMiddleware({
  allowedOriginFn = () => process.env.FRONTEND_URL || "",
} = {}) {
  return (req, res, next) => {
    const method = String(req?.method || "GET").toUpperCase();
    if (!MUTATING_METHODS.has(method)) {
      return next();
    }

    const reqUrl = String(req?.originalUrl || req?.url || "").split("?")[0];
    if (reqUrl === "/api/billing/webhook/razorpay" || reqUrl.startsWith("/api/billing/webhook")) {
      return next();
    }

    const expectedOrigin = normalizeOrigin(allowedOriginFn());
    if (!expectedOrigin) {
      return next();
    }

    const requestOrigin = extractRequestOrigin(req?.headers);
    if (requestOrigin) {
      if (requestOrigin !== expectedOrigin) {
        return res.status(403).json({
          success: false,
          message: "Forbidden: Cross-site request origin rejected.",
        });
      }
      return next();
    }

    // Require trusted Origin/Referer whenever session cookie authentication is present
    if (hasSessionAuthCookie(req)) {
      return res.status(403).json({
        success: false,
        message: "Forbidden: Missing trusted Origin or Referer header.",
      });
    }

    return next();
  };
}
