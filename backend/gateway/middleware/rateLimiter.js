import redis from "../../shared/redis/redis.js";

export const GATEWAY_RATE_LIMIT_LUA = `
local c = redis.call('INCR', KEYS[1])
if c == 1 then
  redis.call('EXPIRE', KEYS[1], tonumber(ARGV[1]))
end
return c
`;

const isRedisAvailable = (client) =>
  Boolean(client && (client.status === "ready" || Object.prototype.hasOwnProperty.call(client, "eval")));

const extractClientKey = (req) => {
  if (req.user?.userId || req.user?._id) {
    return `user:${req.user.userId || req.user._id}`;
  }
  const forwarded = req.headers?.["x-forwarded-for"];
  const ip =
    (typeof forwarded === "string" && forwarded.split(",")[0].trim()) ||
    req.ip ||
    req.socket?.remoteAddress ||
    "unknown";
  return `ip:${ip}`;
};

/**
 * Redis-backed atomic fixed-window rate limiter middleware (Issue 23).
 */
export function createRateLimiter({
  prefix = "global",
  windowSeconds = 60,
  maxRequests = 120,
  keyFn = extractClientKey,
  redisClient = redis,
  skipFn = null,
} = {}) {
  return async (req, res, next) => {
    try {
      if (typeof skipFn === "function" && skipFn(req)) {
        return next();
      }

      if (!isRedisAvailable(redisClient)) {
        return next();
      }

      const subject = keyFn(req);
      const rateKey = `ratelimit:gw:${prefix}:${subject}`;
      const count = Number(await redisClient.eval(GATEWAY_RATE_LIMIT_LUA, 1, rateKey, windowSeconds));

      const remaining = Math.max(0, maxRequests - count);
      res.setHeader?.("X-RateLimit-Limit", String(maxRequests));
      res.setHeader?.("X-RateLimit-Remaining", String(remaining));

      if (count > maxRequests) {
        let ttl = windowSeconds;
        try {
          const currentTtl = await redisClient.ttl(rateKey);
          if (currentTtl > 0) ttl = currentTtl;
        } catch {}

        res.setHeader?.("Retry-After", String(ttl));
        return res.status(429).json({
          success: false,
          message: `Too many requests. Please try again in ${ttl} seconds.`,
        });
      }

      next();
    } catch (err) {
      // Fail open on transient Redis error so rate limiter never causes total outage
      console.warn(`Rate limiter (${prefix}) warning:`, err.message);
      next();
    }
  };
}
