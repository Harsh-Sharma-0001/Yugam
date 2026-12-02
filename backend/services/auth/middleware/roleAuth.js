import mongoose from "mongoose";
import redis from "../../../shared/redis/redis.js";
import User from "../model/user.model.js";

const isRedisAvailable = (client) =>
  Boolean(client && (client.status === "ready" || Object.prototype.hasOwnProperty.call(client, "get")));

const isMongoAvailable = (Model) =>
  Boolean(mongoose.connection.readyState === 1 || Object.prototype.hasOwnProperty.call(Model, "findById"));

/**
 * Middleware factory enforcing role-based access control (RBAC).
 * Supports identity passed via Gateway trusted headers (x-gateway-secret + x-user-role)
 * or resolved directly from the Redis session, while enforcing suspended-account blocks.
 *
 * @param  {...string} allowedRoles Roles permitted to access the route ("student", "trainer", "admin")
 */
export const requireRole = (...allowedRoles) => {
  return async (req, res, next) => {
    try {
      let userId = req.headers["x-user-id"];
      let role = req.headers["x-user-role"];
      let institutionId = req.headers["x-institution-id"];
      let isSuspended =
        req.headers["x-user-suspended"] === "true" ||
        req.user?.isSuspended === true ||
        req.user?.status === "suspended";
      const gatewaySecret = req.headers["x-gateway-secret"];

      const isGatewayTrusted =
        Boolean(process.env.GATEWAY_INTERNAL_SECRET) &&
        gatewaySecret === process.env.GATEWAY_INTERNAL_SECRET;

      // If gateway headers are missing or gateway secret is not trusted, attempt session lookup via Redis
      if (!isGatewayTrusted || !userId || !role) {
        const sessionId = req.cookies?.session || req.headers["x-session-id"];
        if (!sessionId) {
          return res.status(401).json({
            success: false,
            message: "Unauthorized: Active session required.",
          });
        }

        const rawSession = await redis.get(`session:${sessionId}`);
        if (!rawSession) {
          return res.status(401).json({
            success: false,
            message: "Unauthorized: Session expired or invalid.",
          });
        }

        const sessionData = JSON.parse(rawSession);
        userId = sessionData.userId;
        role = sessionData.role || "student";
        institutionId = sessionData.institutionId || "DEFAULT_COLLEGE";
        isSuspended =
          isSuspended ||
          sessionData.isSuspended === true ||
          sessionData.status === "suspended";
        req.user = sessionData;
      }

      if (!userId) {
        return res.status(401).json({
          success: false,
          message: "Unauthorized: Invalid identity.",
        });
      }

      if (isSuspended) {
        return res.status(403).json({
          success: false,
          message: "Account suspended: Access denied.",
        });
      }

      // Live Redis suspension check
      if (isRedisAvailable(redis)) {
        const suspendedFlag = await redis.get(`user:suspended:${userId}`);
        if (suspendedFlag) {
          return res.status(403).json({
            success: false,
            message: "Account suspended: Access denied.",
          });
        }
      }

      // Live DB suspension check when MongoDB is connected (or stubbed in tests)
      if (isMongoAvailable(User) && mongoose.Types.ObjectId.isValid(String(userId))) {
        const dbUser = await User.findById(userId).select("status isSuspended").lean();
        if (dbUser && (dbUser.status === "suspended" || dbUser.isSuspended === true)) {
          return res.status(403).json({
            success: false,
            message: "Account suspended: Access denied.",
          });
        }
      }

      req.userId = String(userId);
      req.userRole = role || "student";
      req.institutionId = institutionId || "DEFAULT_COLLEGE";

      if (allowedRoles.length > 0 && !allowedRoles.includes(req.userRole)) {
        return res.status(403).json({
          success: false,
          message: `Forbidden: Role '${req.userRole}' does not have access to this resource.`,
        });
      }

      next();
    } catch (error) {
      console.error("requireRole middleware error:", error);
      return res.status(500).json({
        success: false,
        message: "Internal server error during authorization.",
      });
    }
  };
};

export const requireAuth = requireRole();
