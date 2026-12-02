import redis, {
    USER_SESSIONS_KEY_PREFIX,
    isUserAccountSuspended,
} from "../../shared/redis/redis.js";
import { sendSanitizedError } from "../../shared/middleware/errorHandler.js";

export const getCurrentUser = async (req, res) => {
    try {
        const sessionId = req.cookies?.session;
        const userId = req.user?.userId;

        let currentUser = req.user;

        if (userId) {
            const authServiceUrl = process.env.AUTH_SERVICE_URL || "http://localhost:8001";
            const internalSecret = process.env.INTERNAL_SERVICE_SECRET;

            try {
                const response = await fetch(`${authServiceUrl}/internal/user/${userId}`, {
                    method: "GET",
                    headers: {
                        "x-internal-service-key": internalSecret || "",
                    },
                });

                if (response.ok) {
                    const data = await response.json();
                    if (data?.success && data?.user) {
                        if (isUserAccountSuspended(data.user)) {
                            if (sessionId) {
                                await redis.del(`session:${sessionId}`).catch(() => {});
                            }
                            return res.status(403).json({
                                success: false,
                                message: "Account suspended: Access denied.",
                            });
                        }
                        currentUser = {
                            ...currentUser,
                            name: data.user.name || currentUser?.name,
                            email: data.user.email || currentUser?.email,
                            interviewCoin: data.user.interviewCoin,
                            role: data.user.role || currentUser?.role || "student",
                            institutionId: data.user.institutionId || currentUser?.institutionId || "DEFAULT_COLLEGE",
                            status: data.user.status || currentUser?.status || "active",
                            isSuspended: isUserAccountSuspended(data.user),
                            permissions: data.user.permissions || currentUser?.permissions || [],
                            profile: data.user.profile || currentUser?.profile || {},
                        };

                        // Synchronize Redis session cache so all subsequent reads are consistent
                        if (sessionId) {
                            const ttl = await redis.ttl(`session:${sessionId}`);
                            await redis.set(
                                `session:${sessionId}`,
                                JSON.stringify(currentUser),
                                "EX",
                                ttl > 0 ? ttl : 60 * 60 * 24 * 7
                            );

                            // Track sessionId in canonical user_sessions set
                            await redis.sadd(`${USER_SESSIONS_KEY_PREFIX}${userId}`, sessionId);
                            await redis.expire(`${USER_SESSIONS_KEY_PREFIX}${userId}`, 60 * 60 * 24 * 7);
                        }
                    }
                }
            } catch (authErr) {
                console.error("getCurrentUser failed to fetch authoritative user from auth service:", authErr.message);
                // Fall back gracefully to req.user from Redis session
            }
        }

        return res.status(200).json({ success: true, user: currentUser });
    } catch (error) {
        console.error("getCurrentUser error:", error);
        return sendSanitizedError(res, error, "Failed to retrieve user profile.");
    }
};
