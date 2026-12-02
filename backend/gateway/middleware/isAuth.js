import redis, {
  USER_SUSPENDED_KEY_PREFIX,
  isUserAccountSuspended,
} from "../../shared/redis/redis.js";
import { sendSanitizedError } from "../../shared/middleware/errorHandler.js";

const PUBLIC_AUTH_PATHS = new Set(["/login", "/signup", "/health"]);

const isRedisAvailable = (client) =>
  Boolean(client && (client.status === "ready" || Object.prototype.hasOwnProperty.call(client, "get")));

/**
 * Checks whether a session user object or live Redis suspension flag marks the account suspended.
 */
export async function checkUserSuspended(user, redisClient = redis) {
  if (!user) return false;
  if (isUserAccountSuspended(user)) {
    return true;
  }
  const userId = user.userId || user._id;
  if (userId && isRedisAvailable(redisClient)) {
    const flag = await redisClient.get(`${USER_SUSPENDED_KEY_PREFIX}${userId}`);
    if (flag) return true;
  }
  return false;
}

export const isAuth = async (req, res, next) => {
  try {
    const sessionId = req.cookies?.session;

    if (!sessionId) {
      return res.status(401).json({ message: "Unauthorized" });
    }

    const session = await redis.get(`session:${sessionId}`);

    if (!session) {
      return res.status(401).json({ message: "Session Expired" });
    }

    req.user = JSON.parse(session);

    // Gateway Account Status Enforcement (Issues 03 & P1-06)
    if (await checkUserSuspended(req.user)) {
      return res.status(403).json({
        success: false,
        message: "Account suspended: Access denied.",
      });
    }

    next();
  } catch (error) {
    console.error("isAuth middleware error:", error);
    return sendSanitizedError(res, error, "Authentication check failed.");
  }
};

/**
 * Optional auth middleware for /api/auth proxy.
 * Allows unauthenticated requests on public endpoints, but rejects suspended accounts
 * on all /api/auth routes except public login/signup/health endpoints.
 */
export const optionalAuth = async (req, res, next) => {
  try {
    const reqPath = req.path || "/";
    const sessionId = req.cookies?.session;

    if (sessionId) {
      const session = await redis.get(`session:${sessionId}`);
      if (session) {
        req.user = JSON.parse(session);

        if (!PUBLIC_AUTH_PATHS.has(reqPath) && (await checkUserSuspended(req.user))) {
          return res.status(403).json({
            success: false,
            message: "Account suspended: Access denied.",
          });
        }
      }
    }
  } catch (e) {
    // Fail open only for unauthenticated callers when no session is established
  }
  next();
};
