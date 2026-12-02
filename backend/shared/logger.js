const SENSITIVE_KEY_PATTERN = /(token|secret|auth|cookie|session|password|key|signature|email|phone|mobile|contactnumber|resume|extractedtext|answer|transcript|private_key)/i;
const EMAIL_PATTERN = /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g;
const SECRET_KV_PATTERN = /(api[_-]?key|secret|password|token|authorization|session)\s*[:=]\s*([^\s,;]+)/gi;

export function redactPiiString(value) {
  if (typeof value !== "string") return value;
  return value
    .replace(EMAIL_PATTERN, "[REDACTED_EMAIL]")
    .replace(SECRET_KV_PATTERN, "$1=[REDACTED]");
}

export function sanitizeLogMeta(input, depth = 0, seen = new WeakSet()) {
  if (input === null || input === undefined) return input;
  if (depth > 4) return "[TRUNCATED]";
  if (typeof input === "string") return redactPiiString(input);
  if (typeof input === "number" || typeof input === "boolean") return input;
  if (Buffer.isBuffer(input)) return "[BUFFER]";
  if (input instanceof Error) {
    return {
      name: input.name,
      message: redactPiiString(input.message || ""),
      ...(input.code ? { code: input.code } : {}),
    };
  }
  if (typeof input === "object") {
    if (seen.has(input)) return "[CIRCULAR]";
    seen.add(input);
    if (Array.isArray(input)) {
      return input.slice(0, 20).map((item) => sanitizeLogMeta(item, depth + 1, seen));
    }
    const out = {};
    for (const [key, val] of Object.entries(input)) {
      if (SENSITIVE_KEY_PATTERN.test(key.trim())) {
        out[key] = "[REDACTED]";
      } else {
        out[key] = sanitizeLogMeta(val, depth + 1, seen);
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
      ...(sanitizedMeta && typeof sanitizedMeta === "object" && !Array.isArray(sanitizedMeta)
        ? sanitizedMeta
        : { meta: sanitizedMeta }),
    };
    let serialized;
    try {
      serialized = JSON.stringify(entry);
    } catch {
      serialized = JSON.stringify({
        timestamp: entry.timestamp,
        level,
        service: serviceName,
        message: entry.message,
        meta: "[UNSERIALIZABLE]",
      });
    }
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
