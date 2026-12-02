import crypto from "crypto";
import redis from "../../../shared/redis/redis.js";
import graph from "../graph/roadmap.graph.js";
import Roadmap from "../models/roadmap.model.js";
import CoinReservation from "../models/coinReservation.model.js";
import { deductCoins, refundCoins } from "../utils/coinClient.js";
import { sendSanitizedError } from "../../../shared/middleware/errorHandler.js";
import { withTimeout } from "../../../shared/utils/asyncTimeout.js";
import { validateResourceUrl } from "../utils/urlValidator.js";

export const RESERVATION_LEASE_MS = 5 * 60 * 1000;
export const ROADMAP_LLM_TIMEOUT_MS = 20_000;

function isValidHttpsUrl(rawUrl) {
    if (!rawUrl || typeof rawUrl !== "string") return "";
    const trimmed = rawUrl.trim();
    try {
        const parsed = new URL(trimmed);
        if (parsed.protocol !== "https:") return "";
        // Prefer validateResourceUrl allowlist when domain matches; reject any non-https URLs unconditionally
        return validateResourceUrl(trimmed, null) || parsed.toString();
    } catch {
        return "";
    }
}

export function sanitizeRoadmapOutput(rawRoadmap, { requestedRole = "", requestedPackage = "" } = {}) {
    if (!rawRoadmap || typeof rawRoadmap !== "object" || Array.isArray(rawRoadmap)) {
        throw new Error("Invalid structured response from Roadmap AI");
    }

    const capStr = (v, maxLen = 200) => (typeof v === "string" ? v.trim().slice(0, maxLen) : String(v || "").trim().slice(0, maxLen));
    const allowedLevels = new Set(["Beginner", "Intermediate", "Advanced"]);
    const allowedDifficulties = new Set(["Easy", "Medium", "Hard"]);

    const rawLevel = capStr(rawRoadmap.level || "Intermediate", 40);
    const normalizedLevel = allowedLevels.has(rawLevel) ? rawLevel : "Intermediate";

    const sourceList = Array.isArray(rawRoadmap.modules)
        ? rawRoadmap.modules
        : Array.isArray(rawRoadmap.phases)
            ? rawRoadmap.phases
            : [];

    const sanitizedModules = sourceList.slice(0, 10).map((mod, idx) => {
        const rawDiff = capStr(mod?.difficulty || "Medium", 20);
        const difficulty = allowedDifficulties.has(rawDiff) ? rawDiff : "Medium";

        const rawTopics = Array.isArray(mod?.topics)
            ? mod.topics.map((t) => capStr(t, 200)).filter(Boolean).slice(0, 12)
            : undefined;

        const cleanYoutube = isValidHttpsUrl(mod?.youtube);
        const cleanArticle = isValidHttpsUrl(mod?.article);
        const cleanResources = Array.isArray(mod?.resources)
            ? mod.resources
                  .map((r) => (typeof r === "string" ? isValidHttpsUrl(r) : { ...r, url: isValidHttpsUrl(r?.url) }))
                  .filter((r) => (typeof r === "string" ? Boolean(r) : Boolean(r?.url)))
                  .slice(0, 10)
            : undefined;

        return {
            ...(mod && typeof mod === "object" ? mod : {}),
            title: capStr(mod?.title || `Module ${idx + 1}`, 200) || `Module ${idx + 1}`,
            duration: capStr(mod?.duration || "1 Week", 60) || "1 Week",
            difficulty,
            description: capStr(mod?.description || "Core engineering milestones.", 2000) || "Core engineering milestones.",
            youtube: cleanYoutube,
            article: cleanArticle,
            ...(rawTopics ? { topics: rawTopics } : {}),
            ...(cleanResources ? { resources: cleanResources } : {}),
        };
    });

    return {
        ...rawRoadmap,
        title: capStr(rawRoadmap.title || requestedRole || "Engineering Roadmap", 200) || "Engineering Roadmap",
        ...(rawRoadmap.role !== undefined ? { role: capStr(rawRoadmap.role || requestedRole, 150) } : {}),
        targetPackage: capStr(rawRoadmap.targetPackage || rawRoadmap.targetLpa || requestedPackage || "20 LPA", 80),
        ...(rawRoadmap.targetLpa !== undefined ? { targetLpa: capStr(rawRoadmap.targetLpa || requestedPackage, 80) } : {}),
        duration: capStr(rawRoadmap.duration || "12 Weeks", 80) || "12 Weeks",
        level: normalizedLevel,
        modules: sanitizedModules,
    };
}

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
            const initialLease = new Date(Date.now() + RESERVATION_LEASE_MS);
            try {
                reservationRecord = await CoinReservationModel.create({
                    userId: String(userId),
                    feature: "ROADMAP_GENERATE",
                    idempotencyKey: idempotencyKey || undefined,
                    payloadHash,
                    reservationId,
                    amount: 20,
                    status: "reserved",
                    leaseExpiresAt: initialLease,
                    fencingToken: 1,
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

            // 4. Generate Roadmap & persist durably in MongoDB with active lease refresh (Concern 2)
            const fencingToken = Number(reservationRecord?.fencingToken ?? 1);
            const refreshLease = () =>
                CoinReservationModel.updateOne(
                    { reservationId, status: "reserved", fencingToken },
                    { $set: { leaseExpiresAt: new Date(Date.now() + RESERVATION_LEASE_MS) } }
                ).catch(() => {});

            const leaseTimer = setInterval(refreshLease, Math.floor(RESERVATION_LEASE_MS / 2));
            leaseTimer.unref?.();

            let result;
            try {
                result = await withTimeout(
                    () =>
                        graphInvokeFn({
                            role: String(role).trim().slice(0, 150),
                            targetPackage: String(targetPackage).trim().slice(0, 80),
                            useResume: Boolean(useResume && activeResume),
                            resume: activeResume || null,
                        }),
                    ROADMAP_LLM_TIMEOUT_MS,
                    "Roadmap AI generation",
                    504
                );
                await refreshLease();
            } finally {
                clearInterval(leaseTimer);
            }

            const sanitizedRoadmap = sanitizeRoadmapOutput(result?.roadmap, {
                requestedRole: role,
                requestedPackage: targetPackage,
            });

            const roadmap = await RoadmapModel.create({
                userId,
                ...sanitizedRoadmap,
            });

            const responseSnapshot = {
                success: true,
                message: "Roadmap generated successfully.",
                data: roadmap,
                interviewCoin: coinRes?.interviewCoin,
            };

            // Mark reservation "completed" using atomic fencing check BEFORE touching Redis cache (Issues 13 & Concern 2)
            if (reservationRecord) {
                if (typeof CoinReservationModel.findOneAndUpdate === "function") {
                    const completedDoc = await CoinReservationModel.findOneAndUpdate(
                        { reservationId, status: "reserved", fencingToken },
                        {
                            $set: {
                                status: "completed",
                                resourceId: String(roadmap?._id || ""),
                                responseSnapshot,
                            },
                            $inc: { fencingToken: 1 },
                        },
                        { returnDocument: "after" }
                    );

                    if (!completedDoc) {
                        const latestResv = await CoinReservationModel.findOne({ reservationId }).catch(() => null);
                        console.error("[ReconciliationAlert] Roadmap late completion blocked by fencing token:", {
                            reservationId,
                            userId: String(userId),
                            expectedFencingToken: fencingToken,
                            currentStatus: latestResv?.status,
                            currentFencingToken: latestResv?.fencingToken,
                        });
                        // Prevent catch block from issuing a second refund
                        deductedCoins = false;
                        try {
                            coinRes = await deductCoinsFn({
                                userId,
                                action: "ROADMAP_GENERATE",
                                reservationId: `${reservationId}:reclaim-${latestResv?.fencingToken ?? fencingToken + 1}`,
                                sessionId,
                            });
                            responseSnapshot.interviewCoin = coinRes?.interviewCoin;
                            await CoinReservationModel.updateOne(
                                { reservationId },
                                {
                                    $set: {
                                        status: "completed",
                                        resourceId: String(roadmap?._id || ""),
                                        responseSnapshot,
                                        fencingToken: Number(latestResv?.fencingToken ?? fencingToken) + 1,
                                    },
                                }
                            ).catch(() => {});
                        } catch (reclaimErr) {
                            if (reclaimErr?.status === 402) {
                                return res.status(402).json({
                                    success: false,
                                    message: "Reservation lease expired and was refunded; insufficient coins to finalize.",
                                    interviewCoin: reclaimErr.data?.interviewCoin,
                                    required: reclaimErr.data?.required || 20,
                                });
                            }
                            return res.status(409).json({
                                success: false,
                                message: "Reservation lease expired and was already refunded. Please retry.",
                            });
                        }
                    }
                } else {
                    await CoinReservationModel.updateOne(
                        { reservationId, status: "reserved" },
                        {
                            $set: {
                                status: "completed",
                                resourceId: String(roadmap?._id || ""),
                                responseSnapshot,
                            },
                        }
                    );
                }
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

            return sendSanitizedError(res, error, "Failed to generate roadmap", 500, {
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
        return sendSanitizedError(res, error, "Failed to fetch roadmaps.");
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
        return sendSanitizedError(res, error, "Failed to fetch roadmap.");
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
        const now = new Date();
        const fiveMinutesAgo = new Date(now.getTime() - RESERVATION_LEASE_MS);
        const hasAtomicFindAndUpdate = typeof CoinReservationModel.findOneAndUpdate === "function";

        const query = hasAtomicFindAndUpdate
            ? {
                  feature: "ROADMAP_GENERATE",
                  status: "reserved",
                  $or: [
                      { leaseExpiresAt: { $lte: now } },
                      { leaseExpiresAt: { $exists: false }, createdAt: { $lt: fiveMinutesAgo } },
                  ],
              }
            : {
                  feature: "ROADMAP_GENERATE",
                  status: "reserved",
                  createdAt: { $lt: fiveMinutesAgo },
              };

        const stale = await CoinReservationModel.find(query)
            .sort({ createdAt: 1 })
            .limit(50);

        if (!stale || stale.length === 0) {
            return { checked: 0, completed: 0, refunded: 0 };
        }

        let completed = 0;
        let refunded = 0;

        for (const resv of stale) {
            try {
                if (resv.leaseExpiresAt && new Date(resv.leaseExpiresAt) > now) {
                    continue;
                }

                const expectedToken = Number(resv.fencingToken ?? 1);
                const recentRoadmap = await RoadmapModel.findOne({
                    userId: resv.userId,
                    createdAt: { $gte: resv.createdAt },
                });

                if (recentRoadmap) {
                    if (hasAtomicFindAndUpdate) {
                        const done = await CoinReservationModel.findOneAndUpdate(
                            { _id: resv._id, status: "reserved", fencingToken: expectedToken },
                            {
                                $set: { status: "completed", resourceId: String(recentRoadmap._id) },
                                $inc: { fencingToken: 1 },
                            },
                            { returnDocument: "after" }
                        );
                        if (done) completed++;
                    } else {
                        await CoinReservationModel.updateOne(
                            { _id: resv._id, status: "reserved" },
                            { $set: { status: "completed", resourceId: String(recentRoadmap._id) } }
                        );
                        completed++;
                    }
                } else {
                    if (hasAtomicFindAndUpdate) {
                        const claimedForRefund = await CoinReservationModel.findOneAndUpdate(
                            { _id: resv._id, status: "reserved", fencingToken: expectedToken },
                            {
                                $set: { status: "refunded" },
                                $inc: { fencingToken: 1 },
                            },
                            { returnDocument: "after" }
                        );
                        if (!claimedForRefund) continue;

                        const refundRes = await refundCoinsFn({
                            userId: resv.userId,
                            action: "ROADMAP_GENERATE",
                            reservationId: resv.reservationId,
                        });
                        if (refundRes) {
                            refunded++;
                        } else {
                            await CoinReservationModel.updateOne(
                                { _id: resv._id },
                                { $set: { status: "failed" } }
                            );
                        }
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
                }
            } catch (err) {
                console.warn(`Roadmap reservation reconciliation warning (${resv.reservationId}):`, err.message);
            }
        }

        return { checked: stale.length, completed, refunded };
    };
}

export const reconcileStaleRoadmapReservations = createReconcileStaleRoadmapReservations();
