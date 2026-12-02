const SENSITIVE_KEY_PATTERN = /^(email|studentemail|password|token|secret|authorization|cookie|set-cookie|apikey|api_key|razorpay_signature|phone|mobile|contactnumber)$/i;
const EMAIL_PATTERN = /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g;
const SECRET_KV_PATTERN = /(api[_-]?key|secret|password|token)\s*[:=]\s*([^\s,;]+)/gi;

export function redactPiiString(value) {
  if (typeof value !== "string") return value;
  return value
    .replace(EMAIL_PATTERN, "[REDACTED_EMAIL]")
    .replace(SECRET_KV_PATTERN, "$1=[REDACTED]");
}

export function sanitizeLogMeta(input, depth = 0) {
  if (input === null || input === undefined) return input;
  if (depth > 4) return "[TRUNCATED]";
  if (typeof input === "string") return redactPiiString(input);
  if (typeof input === "number" || typeof input === "boolean") return input;
  if (input instanceof Error) {
    return {
      name: input.name,
      message: redactPiiString(input.message || ""),
    };
  }
  if (Array.isArray(input)) {
    return input.slice(0, 20).map((item) => sanitizeLogMeta(item, depth + 1));
  }
  if (typeof input === "object") {
    const out = {};
    for (const [key, val] of Object.entries(input)) {
      if (SENSITIVE_KEY_PATTERN.test(key.trim())) {
        out[key] = "[REDACTED]";
      } else {
        out[key] = sanitizeLogMeta(val, depth + 1);
      }
    }
    return out;
  }
  return String(input);
}

export function createLogger(serviceName = "yugam-service") {
  const emit = (level, message, meta = {}) => {
    const sanitizedMeta = sanitizeLogMeta(meta);
    const entry = {
      timestamp: new Date().toISOString(),
      level,
      service: serviceName,
      message: redactPiiString(String(message || "")),
      ...(sanitizedMeta && typeof sanitizedMeta === "object" ? sanitizedMeta : { meta: sanitizedMeta }),
    };
    const serialized = JSON.stringify(entry);
    if (level === "error") {
      console.error(serialized);
    } else if (level === "warn") {
      console.warn(serialized);
    } else {
      console.log(serialized);
    }
    return entry;
  };

  return {
    info: (message, meta) => emit("info", message, meta),
    warn: (message, meta) => emit("warn", message, meta),
    error: (message, meta) => emit("error", message, meta),
  };
}
