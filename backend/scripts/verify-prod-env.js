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

function parseOriginsList(rawOrigin) {
  return trimStr(rawOrigin)
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);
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

  const hasJwtSecret = trimStr(source.JWT_SECRET).length > 0;
  const hasFirebaseCreds =
    !isWeakOrPlaceholderSecret(source.FIREBASE_SERVICE_ACCOUNT_JSON, 20) ||
    !isWeakOrPlaceholderSecret(source.FIREBASE_SERVICE_ACCOUNT_BASE64, 20);

  if (hasJwtSecret && isWeakOrPlaceholderSecret(source.JWT_SECRET, 24)) {
    errors.push(
      "JWT_SECRET uses a weak/placeholder value or is shorter than 24 characters."
    );
  }
  if (!hasJwtSecret && !hasFirebaseCreds) {
    errors.push(
      "Authentication configuration missing: provide JWT_SECRET or valid FIREBASE_SERVICE_ACCOUNT_JSON / FIREBASE_SERVICE_ACCOUNT_BASE64."
    );
  }

  // 3. MongoDB URIs (supports unified MONGO_URI or Yugam per-service MONGODB_URL_* configuration)
  const hasGenericMongo = trimStr(source.MONGO_URI).length > 0;
  const presentPerServiceMongo = MONGO_SERVICE_ENV_KEYS.filter(
    (k) => trimStr(source[k]).length > 0
  );

  if (hasGenericMongo) {
    validateMongoUri(source.MONGO_URI, "MONGO_URI", errors);
  } else if (presentPerServiceMongo.length > 0) {
    for (const key of MONGO_SERVICE_ENV_KEYS) {
      if (!trimStr(source[key])) {
        errors.push(`${key} is missing (all per-service MongoDB URLs are required when MONGO_URI is unset).`);
      } else {
        validateMongoUri(source[key], key, errors);
      }
    }
  } else {
    errors.push(
      "Database URI missing: configure MONGO_URI or all per-service MONGODB_URL_* variables."
    );
  }

  // 4. Redis authentication & connectivity
  const redisPassword = trimStr(source.REDIS_PASSWORD);
  const redisUrl = trimStr(source.REDIS_URL);
  const hasEmbeddedPass = hasEmbeddedRedisPassword(redisUrl);

  if (!redisPassword && !hasEmbeddedPass) {
    errors.push(
      "Production Redis authentication missing: set REDIS_PASSWORD or embed credentials in REDIS_URL."
    );
  } else if (redisPassword && isWeakOrPlaceholderSecret(redisPassword, 8)) {
    errors.push(
      "REDIS_PASSWORD uses a weak/placeholder value or is shorter than 8 characters."
    );
  }

  if (redisUrl && /^rediss?:\/\/(?:[^@]*@)?(localhost|127\.0\.0\.1)(?::\d+)?/i.test(redisUrl)) {
    warnings.push("REDIS_URL targets localhost/127.0.0.1; verify multi-replica containers share external Redis.");
  }

  // 5. External AI, Razorpay & Brevo transactional keys
  if (isWeakOrPlaceholderSecret(source.GROQ_API_KEY, 16)) {
    errors.push("GROQ_API_KEY is missing or uses a placeholder value.");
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

  if (isWeakOrPlaceholderSecret(source.BREVO_API_KEY, 16)) {
    errors.push("BREVO_API_KEY is missing or uses a placeholder value.");
  }
  if (trimStr(source.EMAIL_NOTIFICATIONS_ENABLED).toLowerCase() === "false") {
    warnings.push("EMAIL_NOTIFICATIONS_ENABLED is set to false; scheduling emails will not dispatch.");
  }

  // 6. CORS / Frontend origins & Codebox sandbox URL
  const originsRaw = trimStr(source.FRONTEND_URL) || trimStr(source.CORS_ORIGIN);
  const originLabel = trimStr(source.FRONTEND_URL) ? "FRONTEND_URL" : "CORS_ORIGIN";
  if (!originsRaw) {
    errors.push("FRONTEND_URL (or CORS_ORIGIN) must be configured with HTTPS origin(s) in production.");
  } else {
    const origins = parseOriginsList(originsRaw);
    for (const origin of origins) {
      if (origin === "*") {
        errors.push(`${originLabel} must not contain wildcard "*".`);
        continue;
      }
      let parsedUrl = null;
      try {
        parsedUrl = new URL(origin);
      } catch {
        errors.push(`${originLabel} contains an invalid URL format.`);
        continue;
      }
      if (parsedUrl.protocol !== "https:") {
        errors.push(`${originLabel} entries must use https:// in production.`);
      }
      if (isLocalHostname(parsedUrl.hostname)) {
        errors.push(`${originLabel} must not reference localhost/loopback in production.`);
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
  }

  if (codeboxUrl && !trimStr(source.CODEBOX_AUTH_TOKEN)) {
    warnings.push("CODEBOX_AUTH_TOKEN is unset; verify internal sandbox authentication is enforced.");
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
