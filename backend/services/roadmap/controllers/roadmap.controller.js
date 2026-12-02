import crypto from "crypto";
import redis from "../../../shared/redis/redis.js";
import graph from "../graph/roadmap.graph.js";
import Roadmap from "../models/roadmap.model.js";
import CoinReservation from "../models/coinReservation.model.js";
import { deductCoins, refundCoins } from "../utils/coinClient.js";

/**
 * Fetches user resume from Resume Service over internal network when Redis cache misses (Issue 14).
 */
async function fetchAuthoritativeResume(userId, fetchFn = globalThis.fetch) {
    try {
        const resumeServiceUrl = (process.env.RESUME_SERVICE_URL || "http://localhost:8002").replace(/\/+$/, "");
        const internalSecret = process.env.INTERNAL_SERVICE_SECRET || "";
        const res = await fetchFn(`${resumeServiceUrl}/internal/resume/${encodeURIComponent(userId)}`, {
            method: "GET",
            headers: {
                "x-internal-service-key": internalSecret,
            },
            signal: AbortSignal.timeout(8_000),
        });
        if (res.ok) {
            const data = await res.json();
            return data?.resume || data?.data || null;
        }
    } catch (err) {
        console.warn("Authoritative resume fallback fetch warning:", err.message);
    }
    return null;
}

export function createGenerateRoadmapHandler({
    CoinReservationModel = CoinReservation,
    RoadmapModel = Roadmap,
    graphInvokeFn = (input) => graph.invoke(input),
    deductCoinsFn = deductCoins,
    refundCoinsFn = refundCoins,
    redisClient = redis,
    fetchFn = globalThis.fetch,
} = {}) {
    return async (req, res) => {
        let reservationId;
        let reservationRecord = null;
        let deductedCoins = false;
        const userId = req.headers["x-user-id"];
        const sessionId = req.headers["x-session-id"];

        try {
            const {
                role,
                targetPackage,
                useResume = false,
                resume,
            } = req.body || {};

            if (!role || !targetPackage) {
                return res.status(400).json({
                    success: false,
                    message: "Role and Target Package are required.",
                });
            }

            if (!userId) {
                return res.status(401).json({
                    success: false,
                    message: "Unauthorized: Missing user ID.",
                });
            }

            const rawIdempotencyKey = req.headers["idempotency-key"] || req.body?.idempotencyKey;
            const idempotencyKey =
                typeof rawIdempotencyKey === "string" && rawIdempotencyKey.trim()
                    ? rawIdempotencyKey.trim()
                    : null;

            const payloadHash = crypto
                .createHash("sha256")
                .update(JSON.stringify({ role: String(role).trim(), targetPackage: String(targetPackage).trim(), useResume: Boolean(useResume) }))
                .digest("hex");

            // 1. Request-level Idempotency Check (Issue 11)
            if (idempotencyKey) {
                const existingOp = await CoinReservationModel.findOne({
                    userId: String(userId),
                    feature: "ROADMAP_GENERATE",
                    idempotencyKey,
                });

                if (existingOp) {
                    if (existingOp.payloadHash && existingOp.payloadHash !== payloadHash) {
                        return res.status(409).json({
                            success: false,
                            message: "Conflict: Idempotency-Key reused with a different payload.",
                        });
                    }
                    if (existingOp.status === "completed" && existingOp.responseSnapshot) {
                        return res.status(200).json(existingOp.responseSnapshot);
                    }
                    if (existingOp.status === "reserved") {
                        return res.status(409).json({
                            success: false,
                            message: "Roadmap generation for this Idempotency-Key is currently in progress.",
                        });
                    }
                }
            }

            // 2. Resolve Resume: request payload -> Redis -> authoritative Resume Service fallback (Issue 14)
            let activeResume = resume;
            if (useResume && (!activeResume || !activeResume.skills || activeResume.skills.length === 0)) {
                try {
                    const cached = await redisClient.get(`resume:${userId}`);
                    if (cached) {
                        activeResume = JSON.parse(cached);
                    }
                } catch (cacheErr) {
                    console.warn("Roadmap redis resume fetch warning:", cacheErr.message);
                }

                if (!activeResume || !activeResume.skills || activeResume.skills.length === 0) {
                    const remoteResume = await fetchAuthoritativeResume(userId, fetchFn);
                    if (remoteResume) {
                        activeResume = remoteResume;
                    }
                }
            }

            if (useResume && (!activeResume || !activeResume.skills)) {
                return res.status(400).json({
                    success: false,
                    message: "No analyzed resume found for your account. Please upload your resume first or disable the resume option.",
                });
            }

            // 3. Persist CoinReservation BEFORE coin deduction & LLM invocation (Issue 12)
            reservationId = crypto.randomUUID();
            try {
                reservationRecord = await CoinReservationModel.create({
                    userId: String(userId),
                    feature: "ROADMAP_GENERATE",
                    idempotencyKey: idempotencyKey || undefined,
                    payloadHash,
                    reservationId,
                    amount: 20,
                    status: "reserved",
                });
            } catch (createErr) {
                if (createErr.code === 11000 && idempotencyKey) {
                    const dupOp = await CoinReservationModel.findOne({
                        userId: String(userId),
                        feature: "ROADMAP_GENERATE",
                        idempotencyKey,
                    });
                    if (dupOp?.payloadHash && dupOp.payloadHash !== payloadHash) {
                        return res.status(409).json({
                            success: false,
                            message: "Conflict: Idempotency-Key reused with a different payload.",
                        });
                    }
                    if (dupOp?.status === "completed" && dupOp.responseSnapshot) {
                        return res.status(200).json(dupOp.responseSnapshot);
                    }
                    return res.status(409).json({
                        success: false,
                        message: "Roadmap generation for this Idempotency-Key is currently in progress.",
                    });
                }
                throw createErr;
            }

            let coinRes;
            try {
                coinRes = await deductCoinsFn({
                    userId,
                    action: "ROADMAP_GENERATE",
                    reservationId,
                    sessionId,
                });
                deductedCoins = true;
            } catch (coinErr) {
                await CoinReservationModel.updateOne(
                    { reservationId },
                    { $set: { status: "failed" } }
                ).catch(() => {});

                if (coinErr.status === 402) {
                    return res.status(402).json({
                        success: false,
                        message: "Insufficient interview coins.",
                        interviewCoin: coinErr.data?.interviewCoin,
                        required: coinErr.data?.required || 20,
                    });
                }
                throw coinErr;
            }

            // 4. Generate Roadmap & persist durably in MongoDB
            const result = await graphInvokeFn({
                role,
                targetPackage,
                useResume: Boolean(useResume && activeResume),
                resume: activeResume || null,
            });

            const roadmap = await RoadmapModel.create({
                userId,
                ...result.roadmap,
            });

            const responseSnapshot = {
                success: true,
                message: "Roadmap generated successfully.",
                data: roadmap,
                interviewCoin: coinRes?.interviewCoin,
            };

            // Mark reservation "completed" BEFORE touching best-effort Redis cache (Issue 13)
            if (reservationRecord) {
                await CoinReservationModel.updateOne(
                    { reservationId },
                    {
                        $set: {
                            status: "completed",
                            resourceId: String(roadmap?._id || ""),
                            responseSnapshot,
                        },
                    }
                );
            }

            // 5. Best-effort Redis cache updates — failures here are NON-FATAL and never trigger refunds (Issue 13)
            try {
                await redisClient.set(`roadmap:${userId}:${roadmap._id}`, JSON.stringify(roadmap), "EX", 60 * 60);
                await redisClient.del(`userRoadmaps:${userId}`);
            } catch (cacheErr) {
                console.warn("Roadmap Redis cache update warning (non-fatal):", cacheErr.message);
            }

            return res.status(201).json(responseSnapshot);
        } catch (error) {
            console.error("generateRoadmap error:", error);

            // Automatic refund only if coins were deducted AND Roadmap DB persistence did not complete
            let refundedBalance;
            if (deductedCoins && reservationId) {
                const refundRes = await refundCoinsFn({
                    userId,
                    action: "ROADMAP_GENERATE",
                    reservationId,
                    sessionId,
                });
                refundedBalance = refundRes?.interviewCoin;

                await CoinReservationModel.updateOne(
                    { reservationId },
                    { $set: { status: refundRes ? "refunded" : "failed" } }
                ).catch(() => {});
            } else if (reservationId) {
                await CoinReservationModel.updateOne(
                    { reservationId },
                    { $set: { status: "failed" } }
                ).catch(() => {});
            }

            return res.status(500).json({
                success: false,
                message:
                    process.env.NODE_ENV === "production"
                        ? "Failed to generate roadmap"
                        : error.message || "Failed to generate roadmap",
                interviewCoin: refundedBalance,
            });
        }
    };
}

export const generateRoadmap = createGenerateRoadmapHandler();

export const getAllRoadmap = async (req, res) => {
    try {
        const userId = req.headers["x-user-id"];
        if (!userId) {
            return res.status(401).json({ success: false, message: "Unauthorized: Missing user ID" });
        }

        try {
            const cache = await redis.get(`userRoadmaps:${userId}`);
            if (cache) {
                return res.status(200).json({
                    success: true,
                    data: JSON.parse(cache),
                });
            }
        } catch (cacheErr) {
            console.warn("getAllRoadmap Redis read warning:", cacheErr.message);
        }

        const roadmaps = await Roadmap.find({ userId }).sort({ createdAt: -1 });

        try {
            await redis.set(`userRoadmaps:${userId}`, JSON.stringify(roadmaps), "EX", 60 * 60);
        } catch (cacheErr) {
            console.warn("getAllRoadmap Redis write warning:", cacheErr.message);
        }

        return res.json({
            success: true,
            data: roadmaps,
        });
    } catch (error) {
        console.error("getAllRoadmap error:", error);
        return res.status(500).json({
            success: false,
            message: process.env.NODE_ENV === "production" ? "Internal server error" : error.message,
        });
    }
};

export const getRoadmapbyId = async (req, res) => {
    try {
        const { id } = req.params;
        const userId = req.headers["x-user-id"];

        if (!userId) {
            return res.status(401).json({
                success: false,
                message: "Unauthorized: Missing user ID",
            });
        }

        // Check user-scoped Redis cache (non-fatal)
        try {
            const cache = await redis.get(`roadmap:${userId}:${id}`);
            if (cache) {
                const cachedRoadmap = JSON.parse(cache);
                if (String(cachedRoadmap.userId) !== String(userId)) {
                    return res.status(403).json({
                        success: false,
                        message: "Forbidden: You do not have permission to access this roadmap.",
                    });
                }
                return res.json({
                    success: true,
                    fromCache: true,
                    data: cachedRoadmap,
                });
            }
        } catch (cacheErr) {
            console.warn("getRoadmapbyId Redis read warning:", cacheErr.message);
        }

        const roadmap = await Roadmap.findById(id);

        if (!roadmap) {
            return res.status(404).json({
                success: false,
                message: "Roadmap not found",
            });
        }

        if (String(roadmap.userId) !== String(userId)) {
            return res.status(403).json({
                success: false,
                message: "Forbidden: You do not have permission to access this roadmap.",
            });
        }

        try {
            await redis.set(`roadmap:${userId}:${id}`, JSON.stringify(roadmap), "EX", 60 * 60);
        } catch (cacheErr) {
            console.warn("getRoadmapbyId Redis write warning:", cacheErr.message);
        }

        return res.json({
            success: true,
            fromCache: false,
            data: roadmap,
        });
    } catch (error) {
        console.error("getRoadmapbyId error:", error);

        return res.status(500).json({
            success: false,
            message: process.env.NODE_ENV === "production" ? "Internal server error" : error.message,
        });
    }
};

/**
 * Background reconciliation worker for stale ROADMAP_GENERATE coin reservations (> 5 minutes old).
 */
export function createReconcileStaleRoadmapReservations({
    CoinReservationModel = CoinReservation,
    RoadmapModel = Roadmap,
    refundCoinsFn = refundCoins,
} = {}) {
    return async () => {
        const fiveMinutesAgo = new Date(Date.now() - 5 * 60 * 1000);
        const stale = await CoinReservationModel.find({
            feature: "ROADMAP_GENERATE",
            status: "reserved",
            createdAt: { $lt: fiveMinutesAgo },
        })
            .sort({ createdAt: 1 })
            .limit(50);

        if (!stale || stale.length === 0) {
            return { checked: 0, completed: 0, refunded: 0 };
        }

        let completed = 0;
        let refunded = 0;

        for (const resv of stale) {
            try {
                const recentRoadmap = await RoadmapModel.findOne({
                    userId: resv.userId,
                    createdAt: { $gte: resv.createdAt },
                });

                if (recentRoadmap) {
                    await CoinReservationModel.updateOne(
                        { _id: resv._id, status: "reserved" },
                        { $set: { status: "completed", resourceId: String(recentRoadmap._id) } }
                    );
                    completed++;
                } else {
                    const refundRes = await refundCoinsFn({
                        userId: resv.userId,
                        action: "ROADMAP_GENERATE",
                        reservationId: resv.reservationId,
                    });
                    await CoinReservationModel.updateOne(
                        { _id: resv._id, status: "reserved" },
                        { $set: { status: refundRes ? "refunded" : "failed" } }
                    );
                    if (refundRes) refunded++;
                }
            } catch (err) {
                console.warn(`Roadmap reservation reconciliation warning (${resv.reservationId}):`, err.message);
            }
        }

        return { checked: stale.length, completed, refunded };
    };
}

export const reconcileStaleRoadmapReservations = createReconcileStaleRoadmapReservations();
