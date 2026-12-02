import Redis from "ioredis";
export {
  USER_SESSIONS_KEY_PREFIX,
  LEGACY_USER_SESSIONS_KEY_PREFIX,
  USER_SUSPENDED_KEY_PREFIX,
  isUserAccountSuspended,
} from "../utils/sessionConstants.js";

/**
 * Checks whether a Redis connection URL explicitly provides a non-empty password.
 */
export function hasRedisUrlPassword(redisUrl) {
  if (!redisUrl || typeof redisUrl !== "string") return false;
  return /^rediss?:\/\/[^:@\s]*:[^@\s]+@/i.test(redisUrl.trim());
}

/**
 * Enforces mandatory Redis authentication in production (Concern 7).
 */
export function validateProductionRedisConfig(env = process.env) {
  if (env?.NODE_ENV !== "production") {
    return true;
  }

  const hasPasswordEnv = Boolean(
    env?.REDIS_PASSWORD && String(env.REDIS_PASSWORD).trim().length > 0
  );
  const hasUrlCredentials = hasRedisUrlPassword(env?.REDIS_URL);

  if (!hasPasswordEnv && !hasUrlCredentials) {
    throw new Error(
      "Security Error: Production Redis requires REDIS_PASSWORD or credentials embedded in REDIS_URL."
    );
  }
  return true;
}

validateProductionRedisConfig(process.env);

let redisUrl = process.env.REDIS_URL || "redis://localhost:6379";

// Strip empty auth credentials (e.g. redis://:@redis:6379) when REDIS_PASSWORD is unset
if (redisUrl.includes(":@") && !process.env.REDIS_PASSWORD) {
  redisUrl = redisUrl.replace("://@", "://").replace(":@", "");
}

const redisOptions = {};
if (process.env.REDIS_PASSWORD && !redisUrl.includes("@")) {
  redisOptions.password = process.env.REDIS_PASSWORD;
}

const redis = new Redis(redisUrl, redisOptions);

redis.on("connect", () => {
  console.log("Redis connected");
});

redis.on("error", (err) => {
  console.warn("Redis connection warning:", err.message);
});

export default redis;
