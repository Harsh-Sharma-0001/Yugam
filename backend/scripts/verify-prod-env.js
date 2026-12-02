import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";

const PLACEHOLDER_PATTERNS = [
  /^changeme$/i,
  /^default$/i,
  /^secret$/i,
  /^password$/i,
  /^placeholder/i,
  /^your[_-]/i,
  /^example/i,
  /^test[_-]?key/i,
  /^dev[_-]/i,
  /^replace[_-]/i,
  /^todo/i,
  /^xxx+$/i,
  /^\.{3,}$/,
  /^<[^>]+>$/,
  /^gsk_\.\.\.$/i,
  /^xkeysib-\.\.\.$/i,
  /^rzp_(test|live)_\.\.\.$/i,
];

const KNOWN_DEV_DEFAULTS = new Set([
  "yugam-gateway-internal-secret-key-2026",
  "yugam-internal-service-secret-key-2026",
  "yugam_redis_dev_secret",
  "dev_secret",
  "local_dev_secret",
]);

const MONGO_SERVICE_ENV_KEYS = [
  "MONGODB_URL_AUTH",
  "MONGODB_URL_RESUME",
  "MONGODB_URL_INTERVIEW",
  "MONGODB_URL_ROADMAP",
  "MONGODB_URL_BILLING",
];

function trimStr(val) {
  return typeof val === "string" ? val.trim() : String(val ?? "").trim();
}

export function isWeakOrPlaceholderSecret(value, minLength = 12) {
  const s = trimStr(value);
  if (!s) return true;
  if (s.length < minLength) return true;
  if (KNOWN_DEV_DEFAULTS.has(s.toLowerCase())) return true;
  if (PLACEHOLDER_PATTERNS.some((re) => re.test(s))) return true;
  if (/^(.)\1+$/.test(s)) return true;
  return false;
}

export function hasEmbeddedRedisPassword(redisUrl) {
  const s = trimStr(redisUrl);
  if (!s) return false;
  return /^rediss?:\/\/[^:@\s]*:[^@\s]+@/i.test(s);
}

function isLocalHostname(hostname) {
  const host = String(hostname || "").toLowerCase();
  return (
    host === "localhost" ||
    host === "127.0.0.1" ||
    host === "::1" ||
    host === "[::1]" ||
    host === "0.0.0.0" ||
    host === "host.docker.internal"
  );
}

function parseFirebaseServiceAccount(envSource) {
  const rawJson = trimStr(envSource.FIREBASE_SERVICE_ACCOUNT_JSON);
  const rawBase64 = trimStr(envSource.FIREBASE_SERVICE_ACCOUNT_BASE64);

  if (!rawJson && !rawBase64) {
    return { valid: false, reason: "missing" };
  }

  const candidate = rawJson || rawBase64;
  let parsed = null;
  try {
    if (candidate.startsWith("{")) {
      parsed = JSON.parse(candidate);
    } else {
      const decoded = Buffer.from(candidate, "base64").toString("utf8");
      parsed = JSON.parse(decoded);
    }
  } catch {
    return { valid: false, reason: "invalid_json" };
  }

  if (
    !parsed ||
    typeof parsed !== "object" ||
    !trimStr(parsed.project_id) ||
    !trimStr(parsed.private_key)
  ) {
    return { valid: false, reason: "incomplete_fields" };
  }

  return { valid: true };
}

function validateMongoUri(uriValue, label, errors) {
  const uri = trimStr(uriValue);
  if (!uri) {
    errors.push(`${label} is missing.`);
    return;
  }
  if (!/^mongodb(\+srv)?:\/\//i.test(uri)) {
    errors.push(`${label} must start with mongodb:// or mongodb+srv://.`);
    return;
  }
  if (/<username>|<password>|<cluster>|changeme|placeholder|example\.com/i.test(uri)) {
    errors.push(`${label} contains placeholder credentials or host tokens.`);
  }
  if (/^mongodb(\+srv)?:\/\/(?:[^@]+@)?(localhost|127\.0\.0\.1|0\.0\.0\.0)(?::\d+)?/i.test(uri)) {
    errors.push(`${label} must not point to localhost/loopback in production (replica-set cluster required).`);
  }
}

/**
 * Pure validator for Yugam production environment configuration.
 * Never mutates the passed env object and never echoes raw secret values in messages.
 */
export function validateProductionEnvironment(env = process.env) {
  const source = env || {};
  const errors = [];
  const warnings = [];

  // 1. Runtime & MongoDB ACID transaction enforcement
  if (trimStr(source.NODE_ENV) !== "production") {
    errors.push('NODE_ENV must be set to "production".');
  }

  if (trimStr(source.REQUIRE_MONGO_TRANSACTIONS).toLowerCase() !== "true") {
    errors.push('REQUIRE_MONGO_TRANSACTIONS must be explicitly set to "true" in production.');
  }

  // 2. Cryptographic & internal service-to-service secrets
  if (isWeakOrPlaceholderSecret(source.INTERNAL_SERVICE_SECRET, 24)) {
    errors.push(
      "INTERNAL_SERVICE_SECRET is missing, uses a known default/placeholder, or is shorter than 24 characters."
    );
  }

  if (isWeakOrPlaceholderSecret(source.GATEWAY_INTERNAL_SECRET, 16)) {
    errors.push(
      "GATEWAY_INTERNAL_SECRET is missing, uses a known default/placeholder, or is shorter than 16 characters."
    );
  }

  const firebaseCheck = parseFirebaseServiceAccount(source);
  if (!firebaseCheck.valid) {
    errors.push(
      "Firebase Admin credentials invalid or missing: set FIREBASE_SERVICE_ACCOUNT_JSON or FIREBASE_SERVICE_ACCOUNT_BASE64 with valid JSON containing project_id and private_key."
    );
  }

  // 3. Per-service MongoDB URIs (exact 1:1 parity with backend/docker-compose.yml)
  for (const key of MONGO_SERVICE_ENV_KEYS) {
    if (!trimStr(source[key])) {
      errors.push(`${key} is missing (docker-compose requires all 5 per-service MongoDB URLs).`);
    } else {
      validateMongoUri(source[key], key, errors);
    }
  }

  // 4. Redis authentication & connectivity (docker-compose constructs REDIS_URL from REDIS_PASSWORD)
  const redisPassword = trimStr(source.REDIS_PASSWORD);
  const redisUrl = trimStr(source.REDIS_URL);

  if (!redisPassword) {
    errors.push(
      "REDIS_PASSWORD is required in production to match docker-compose Redis authentication."
    );
  } else if (isWeakOrPlaceholderSecret(redisPassword, 8)) {
    errors.push(
      "REDIS_PASSWORD uses a weak/placeholder value or is shorter than 8 characters."
    );
  }

  if (redisUrl && /^rediss?:\/\/(?:[^@]*@)?(localhost|127\.0\.0\.1)(?::\d+)?/i.test(redisUrl)) {
    warnings.push("REDIS_URL targets localhost/127.0.0.1; verify multi-replica containers share external Redis.");
  }

  // 5. External AI, Razorpay, YouTube & Domain SMTP configuration
  if (isWeakOrPlaceholderSecret(source.GROQ_API_KEY, 16)) {
    errors.push("GROQ_API_KEY is missing or uses a placeholder value.");
  }

  if (isWeakOrPlaceholderSecret(source.YOUTUBE_API_KEY, 16)) {
    warnings.push("YOUTUBE_API_KEY is missing or uses a placeholder; roadmap video enrichment will fall back to search links.");
  }

  const rzpKeyId = trimStr(source.RAZORPAY_KEY_ID);
  if (isWeakOrPlaceholderSecret(rzpKeyId, 12)) {
    errors.push("RAZORPAY_KEY_ID is missing or uses a placeholder value.");
  } else if (/^rzp_test_/i.test(rzpKeyId)) {
    errors.push("RAZORPAY_KEY_ID uses a test-mode key (rzp_test_*); production requires rzp_live_*.");
  }

  if (isWeakOrPlaceholderSecret(source.RAZORPAY_KEY_SECRET, 12)) {
    errors.push("RAZORPAY_KEY_SECRET is missing or uses a placeholder value.");
  }

  if (isWeakOrPlaceholderSecret(source.RAZORPAY_WEBHOOK_SECRET, 12)) {
    errors.push("RAZORPAY_WEBHOOK_SECRET is missing or uses a placeholder value.");
  }

  const emailEnabledRaw = trimStr(source.EMAIL_NOTIFICATIONS_ENABLED).toLowerCase();
  if (emailEnabledRaw === "false") {
    warnings.push("EMAIL_NOTIFICATIONS_ENABLED is set to false; scheduling emails will be skipped/disabled.");
  } else {
    if (emailEnabledRaw !== "true") {
      errors.push('EMAIL_NOTIFICATIONS_ENABLED must be set to "true" (or "false" to disable) in production.');
    }

    const smtpHost = trimStr(source.SMTP_HOST);
    if (
      !smtpHost ||
      isWeakOrPlaceholderSecret(smtpHost, 4) ||
      isLocalHostname(smtpHost) ||
      !/^[a-z0-9.-]+\.[a-z]{2,}$/i.test(smtpHost) ||
      /brevo\.com/i.test(smtpHost)
    ) {
      errors.push("SMTP_HOST is missing, uses a placeholder/local host, or is not a valid production SMTP hostname.");
    }

    const smtpPortRaw = trimStr(source.SMTP_PORT);
    const smtpPort = Number.parseInt(smtpPortRaw, 10);
    if (!/^\d+$/.test(smtpPortRaw) || smtpPort < 1 || smtpPort > 65535) {
      errors.push("SMTP_PORT must be a valid TCP port (e.g. 465 or 587).");
    } else if (smtpPort === 25) {
      errors.push("SMTP_PORT=25 is insecure in production; use 465 (implicit TLS) or 587 (STARTTLS).");
    }

    const smtpSecureRaw = trimStr(source.SMTP_SECURE).toLowerCase();
    if (smtpSecureRaw !== "true" && smtpSecureRaw !== "false") {
      errors.push('SMTP_SECURE must be explicitly "true" (port 465) or "false" (port 587 STARTTLS).');
    }

    const requireTlsRaw = trimStr(source.SMTP_REQUIRE_TLS).toLowerCase();
    if (requireTlsRaw === "false") {
      errors.push("SMTP_REQUIRE_TLS must not be disabled (false) in production.");
    }

    if (smtpPort === 465 && smtpSecureRaw !== "true") {
      errors.push("SMTP_PORT=465 requires SMTP_SECURE=true (implicit TLS).");
    } else if (smtpPort === 587 && smtpSecureRaw !== "false") {
      errors.push("SMTP_PORT=587 requires SMTP_SECURE=false (STARTTLS upgrade with SMTP_REQUIRE_TLS=true).");
    }

    const smtpUser = trimStr(source.SMTP_USER);
    if (!smtpUser || isWeakOrPlaceholderSecret(smtpUser, 5) || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(smtpUser)) {
      errors.push("SMTP_USER must be configured with the authenticated SMTP mailbox address.");
    }

    if (isWeakOrPlaceholderSecret(source.SMTP_PASS, 8)) {
      errors.push("SMTP_PASS is missing, too weak, or uses a placeholder value.");
    }

    if (trimStr(source.EMAIL_FROM_ADDRESS).toLowerCase() !== "harsh@harshsharma.org") {
      errors.push("EMAIL_FROM_ADDRESS must be set to harsh@harshsharma.org in production.");
    }

    if (trimStr(source.EMAIL_REPLY_TO).toLowerCase() !== "harsh@harshsharma.org") {
      errors.push("EMAIL_REPLY_TO must be set to harsh@harshsharma.org in production.");
    }

    if (trimStr(source.EMAIL_FROM_NAME) !== "Yugam") {
      errors.push('EMAIL_FROM_NAME must be set to "Yugam" in production.');
    }
  }

  // 6. CORS / Single Frontend origin & Codebox sandbox URL + token
  const frontendUrlRaw = trimStr(source.FRONTEND_URL);
  if (!frontendUrlRaw) {
    errors.push("FRONTEND_URL must be configured as a single HTTPS origin in production.");
  } else if (frontendUrlRaw.includes(",") || /\s/.test(frontendUrlRaw)) {
    errors.push("FRONTEND_URL must be a single origin (comma-separated lists are unsupported by gateway CORS).");
  } else if (frontendUrlRaw === "*") {
    errors.push('FRONTEND_URL must not contain wildcard "*".');
  } else {
    let parsedUrl = null;
    try {
      parsedUrl = new URL(frontendUrlRaw);
    } catch {
      errors.push("FRONTEND_URL contains an invalid URL format.");
    }
    if (parsedUrl) {
      if (parsedUrl.protocol !== "https:") {
        errors.push("FRONTEND_URL must use https:// in production.");
      }
      if (isLocalHostname(parsedUrl.hostname)) {
        errors.push("FRONTEND_URL must not reference localhost/loopback in production.");
      }
      if (frontendUrlRaw !== parsedUrl.origin) {
        errors.push("FRONTEND_URL must be a bare origin (no path, query string, or trailing slash) to match browser Origin headers.");
      }
    }
  }

  const codeboxUrl = trimStr(source.CODEBOX_URL);
  if (!codeboxUrl) {
    errors.push("CODEBOX_URL is missing in production.");
  } else {
    let parsedCodebox = null;
    try {
      parsedCodebox = new URL(codeboxUrl);
    } catch {
      errors.push("CODEBOX_URL is not a valid URL.");
    }
    if (parsedCodebox) {
      if (parsedCodebox.protocol !== "https:" && parsedCodebox.protocol !== "http:") {
        errors.push("CODEBOX_URL must use https:// or http://.");
      }
      if (isLocalHostname(parsedCodebox.hostname)) {
        errors.push("CODEBOX_URL must not reference localhost, loopback, or host.docker.internal in production.");
      }
    }
    if (isWeakOrPlaceholderSecret(source.CODEBOX_AUTH_TOKEN, 12)) {
      errors.push("CODEBOX_AUTH_TOKEN is missing or uses a placeholder for configured CODEBOX_URL.");
    }
  }

  // 7. WebRTC TURN credentials check
  const turnUrls = trimStr(source.TURN_URLS);
  if (!turnUrls) {
    warnings.push("TURN_URLS is unset; symmetric NAT clients will fall back to STUN-only ICE.");
  } else if (isWeakOrPlaceholderSecret(source.TURN_STATIC_SECRET, 16)) {
    errors.push("TURN_STATIC_SECRET is missing or too weak for configured TURN_URLS.");
  }

  return {
    ok: errors.length === 0,
    errors,
    warnings,
  };
}

function loadDotEnvNonOverriding(filePath) {
  if (!fs.existsSync(filePath)) return false;
  const loaded = {};
  const raw = fs.readFileSync(filePath, "utf8");
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eqIndex = trimmed.indexOf("=");
    if (eqIndex <= 0) continue;
    const key = trimmed.slice(0, eqIndex).trim();
    let val = trimmed.slice(eqIndex + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1);
    }
    if (!Object.prototype.hasOwnProperty.call(process.env, key)) {
      loaded[key] = val;
    }
  }
  return loaded;
}

function runCli() {
  const __filename = fileURLToPath(import.meta.url);
  const __dirname = path.dirname(__filename);
  const defaultEnvPath = path.resolve(__dirname, "../.env");

  const fileEnv = loadDotEnvNonOverriding(defaultEnvPath) || {};
  const effectiveEnv = { ...fileEnv, ...process.env };

  const result = validateProductionEnvironment(effectiveEnv);

  if (result.warnings.length > 0) {
    console.warn(`[verify:prod] Warnings (${result.warnings.length}):`);
    for (const warning of result.warnings) {
      console.warn(`  - ${warning}`);
    }
  }

  if (!result.ok) {
    console.error(`[verify:prod] FAILED with ${result.errors.length} error(s):`);
    for (const err of result.errors) {
      console.error(`  - ${err}`);
    }
    process.exit(1);
  }

  console.log("[verify:prod] OK: Production environment configuration passed all pre-flight checks.");
  process.exit(0);
}

const isDirectExecution =
  typeof process !== "undefined" &&
  Array.isArray(process.argv) &&
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isDirectExecution) {
  runCli();
}
