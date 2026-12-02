import fs from "fs";
import crypto from "crypto";
import mongoose from "mongoose";

import redis from "../../../shared/redis/redis.js";

import { resumeAgent } from "../agents/resume.agent.js";
import extractText from "../config/pdf.js";
import Resume from "../models/resume.model.js";
import CoinReservation from "../models/coinReservation.model.js";
import { deductCoins, refundCoins } from "../utils/coinClient.js";

import {
  analyzeRoleSkills,
  getAvailableRoles,
  resolveTargetRoleKey,
} from "../utils/skillMatcher.js";
import { validatePdfBuffer } from "../utils/pdfValidator.js";
import { sendSanitizedError } from "../../../shared/middleware/errorHandler.js";
import { withTimeout } from "../../../shared/utils/asyncTimeout.js";
export { validatePdfBuffer };

export const RESUME_CACHE_TTL_SECONDS = 3600;
export const RESERVATION_LEASE_MS = 5 * 60 * 1000;
export const RESUME_LLM_TIMEOUT_MS = 20_000;
export const MAX_EXTRACTED_PDF_CHARS = 60_000;

export function sanitizeResumeAiOutput(rawData) {
  if (!rawData || typeof rawData !== "object" || Array.isArray(rawData)) {
    return null;
  }
  const capStr = (v, max = 300) => (typeof v === "string" ? v.trim().slice(0, max) : "");
  const capList = (arr, limit = 12, itemMax = 300) =>
    Array.isArray(arr)
      ? arr
          .map((item) => capStr(String(item || ""), itemMax))
          .filter(Boolean)
          .slice(0, limit)
      : [];

  const parsedScore = Number(rawData.score);
  const clampedScore = Number.isFinite(parsedScore)
    ? Math.min(100, Math.max(0, Math.round(parsedScore)))
    : 0;

  return {
    ...rawData,
    name: capStr(rawData.name, 150),
    email: capStr(rawData.email, 200),
    phone: capStr(rawData.phone, 50),
    summary: capStr(rawData.summary, 4000),
    suggestedRole: capStr(rawData.suggestedRole, 150),
    score: clampedScore,
    skills: capList(rawData.skills, 40, 120),
    missingSkills: capList(rawData.missingSkills, 30, 120),
    strengths: capList(rawData.strengths, 8, 300),
    weaknesses: capList(rawData.weaknesses, 8, 300),
    recommendations: capList(rawData.recommendations, 8, 300),
  };
}

/**
 * Extracts only the lightweight structured fields needed for scoring/roadmaps,
 * avoiding storing bulky raw PDF extractedText in Redis.
 */
export function buildResumeCachePayload(resumeDoc) {
  if (!resumeDoc) return null;
  const r = typeof resumeDoc.toObject === "function" ? resumeDoc.toObject() : resumeDoc;
  return {
    _id: r._id,
    userId: r.userId,
    name: r.name || "",
    email: r.email || "",
    targetRole: r.targetRole || "",
    suggestedRole: r.suggestedRole || "",
    score: r.score ?? 0,
    summary: r.summary || "",
    skills: Array.isArray(r.skills) ? r.skills : [],
    missingSkills: Array.isArray(r.missingSkills) ? r.missingSkills : [],
    roleSkillAnalysis: r.roleSkillAnalysis || null,
    experience: Array.isArray(r.experience) ? r.experience : [],
    projects: Array.isArray(r.projects) ? r.projects : [],
    education: Array.isArray(r.education) ? r.education : [],
    strengths: Array.isArray(r.strengths) ? r.strengths : [],
    weaknesses: Array.isArray(r.weaknesses) ? r.weaknesses : [],
    updatedAt: r.updatedAt,
    createdAt: r.createdAt,
  };
}

// --------------------------------------------------
// UPLOAD AND ANALYZE RESUME
// --------------------------------------------------

export function createUploadResumeHandler({
  CoinReservationModel = CoinReservation,
  ResumeModel = Resume,
  deductCoinsFn = deductCoins,
  refundCoinsFn = refundCoins,
  extractTextFn = extractText,
  resumeAgentFn = resumeAgent,
  redisClient = redis,
} = {}) {
  return async (req, res) => {
    const file = req.file;
    let reservationId;
    let reservationRecord = null;
    let deductedCoins = false;
    const userId = req.headers["x-user-id"];
    const sessionId = req.headers["x-session-id"];
    const rawIdempotencyKey = req.headers["idempotency-key"] || req.body?.idempotencyKey;
    const idempotencyKey =
      typeof rawIdempotencyKey === "string" && rawIdempotencyKey.trim()
        ? rawIdempotencyKey.trim()
        : null;

    try {
      // 1. Validate uploaded file
      if (!file) {
        return res.status(400).json({
          success: false,
          message: "Resume PDF is required",
        });
      }

      // Read file header / bytes for %PDF- validation and deterministic payload hashing
      let fileBuffer = null;
      if (Buffer.isBuffer(file.buffer)) {
        fileBuffer = file.buffer;
      } else if (file.path) {
        fileBuffer = await fs.promises.readFile(file.path);
      }

      const fileHeader = fileBuffer ? fileBuffer.subarray(0, 5) : Buffer.alloc(0);
      if (!validatePdfBuffer(fileHeader)) {
        return res.status(400).json({
          success: false,
          message: "Invalid PDF file signature.",
        });
      }

      // 2. Validate user
      if (!userId || !mongoose.Types.ObjectId.isValid(userId)) {
        return res.status(400).json({
          success: false,
          message: "A valid UserId is required",
        });
      }

      const rawRole = (req.body?.targetRole || "").trim();
      const payloadHash = crypto
        .createHash("sha256")
        .update(fileBuffer || Buffer.alloc(0))
        .update(`|role:${rawRole}`)
        .digest("hex");

      // 3. Request-level idempotency check (Issue 11)
      if (idempotencyKey) {
        const existingOp = await CoinReservationModel.findOne({
          userId: String(userId),
          feature: "RESUME_SCORE",
          idempotencyKey,
        });

        if (existingOp) {
          if (existingOp.payloadHash && existingOp.payloadHash !== payloadHash) {
            return res.status(409).json({
              success: false,
              message: "Conflict: Idempotency-Key reused with a different request payload.",
            });
          }
          if (existingOp.status === "completed" && existingOp.responseSnapshot) {
            return res.status(200).json(existingOp.responseSnapshot);
          }
          if (existingOp.status === "reserved") {
            return res.status(409).json({
              success: false,
              message: "Resume scoring for this Idempotency-Key is currently in progress.",
            });
          }
        }
      }

      // 3b. Extract & validate PDF text BEFORE creating reservation or charging coins (RES-02/03/04)
      let extractedRaw;
      try {
        extractedRaw = await extractTextFn(file.path);
      } catch (pdfErr) {
        if (pdfErr?.statusCode === 400) {
          return res.status(400).json({
            success: false,
            message: pdfErr.message || "Invalid, encrypted, or unreadable PDF file.",
          });
        }
        throw pdfErr;
      }

      const resumeText = typeof extractedRaw === "string" ? extractedRaw.trim().slice(0, MAX_EXTRACTED_PDF_CHARS) : "";
      if (!resumeText) {
        return res.status(400).json({
          success: false,
          message: "Could not extract readable text from the uploaded PDF.",
        });
      }

      // 4. Persist CoinReservation BEFORE coin deduction & expensive AI processing (Issue 12)
      reservationId = crypto.randomUUID();
      const initialLease = new Date(Date.now() + RESERVATION_LEASE_MS);
      try {
        reservationRecord = await CoinReservationModel.create({
          userId: String(userId),
          feature: "RESUME_SCORE",
          idempotencyKey: idempotencyKey || undefined,
          payloadHash,
          reservationId,
          amount: 10,
          status: "reserved",
          leaseExpiresAt: initialLease,
          fencingToken: 1,
        });
      } catch (createErr) {
        if (createErr.code === 11000 && idempotencyKey) {
          const dupOp = await CoinReservationModel.findOne({
            userId: String(userId),
            feature: "RESUME_SCORE",
            idempotencyKey,
          });
          if (dupOp?.payloadHash && dupOp.payloadHash !== payloadHash) {
            return res.status(409).json({
              success: false,
              message: "Conflict: Idempotency-Key reused with a different request payload.",
            });
          }
          if (dupOp?.status === "completed" && dupOp.responseSnapshot) {
            return res.status(200).json(dupOp.responseSnapshot);
          }
          return res.status(409).json({
            success: false,
            message: "Resume scoring for this Idempotency-Key is currently in progress.",
          });
        }
        throw createErr;
      }

      let coinRes;
      try {
        coinRes = await deductCoinsFn({
          userId,
          action: "RESUME_SCORE",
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
            required: coinErr.data?.required || 10,
          });
        }
        throw coinErr;
      }

      const fencingToken = Number(reservationRecord?.fencingToken ?? 1);
      const refreshLease = () =>
        CoinReservationModel.updateOne(
          { reservationId, status: "reserved", fencingToken },
          { $set: { leaseExpiresAt: new Date(Date.now() + RESERVATION_LEASE_MS) } }
        ).catch(() => {});

      const leaseTimer = setInterval(refreshLease, Math.floor(RESERVATION_LEASE_MS / 2));
      leaseTimer.unref?.();

      let rawResumeData;
      try {
        await refreshLease();

        // 6. Extract structured resume information using AI with explicit 20s deadline
        rawResumeData = await withTimeout(
          () => resumeAgentFn(resumeText),
          RESUME_LLM_TIMEOUT_MS,
          "Resume AI analysis",
          504
        );
      } finally {
        clearInterval(leaseTimer);
      }

      const resumeData = sanitizeResumeAiOutput(rawResumeData);
      if (!resumeData) {
        throw new Error("Invalid structured response from Resume AI");
      }

      // 7. Resolve target role & domain
      const effectiveRoleName = rawRole || resumeData?.suggestedRole || "Full-Stack Software Engineer";
      const targetRoleKey = resolveTargetRoleKey(effectiveRoleName) || "custom-track";

      // 8. Perform deterministic role-based skill matching
      const roleSkillAnalysis = analyzeRoleSkills({
        targetRole: targetRoleKey,
        customRoleLabel: effectiveRoleName,
        resumeData,
        extractedText: resumeText,
      });

      // 9. Save or update MongoDB
      const resume = await ResumeModel.findOneAndUpdate(
        { userId },
        {
          $set: {
            ...resumeData,
            userId,
            extractedText: resumeText,
            targetRole: effectiveRoleName,
            suggestedRole: resumeData.suggestedRole || effectiveRoleName,
            missingSkills: roleSkillAnalysis.missingSkills,
            roleSkillAnalysis,
          },
        },
        {
          returnDocument: "after",
          upsert: true,
          runValidators: true,
          setDefaultsOnInsert: true,
        }
      );

      const responseSnapshot = {
        success: true,
        message: "Resume analyzed successfully",
        data: resume,
        interviewCoin: coinRes?.interviewCoin,
      };

      // Mark CoinReservation "completed" using atomic fencing check BEFORE best-effort Redis caching (Issues 12, 13 & Concern 2)
      if (reservationRecord) {
        if (typeof CoinReservationModel.findOneAndUpdate === "function") {
          const completedDoc = await CoinReservationModel.findOneAndUpdate(
            { reservationId, status: "reserved", fencingToken },
            {
              $set: {
                status: "completed",
                resourceId: String(resume?._id || ""),
                responseSnapshot,
              },
              $inc: { fencingToken: 1 },
            },
            { returnDocument: "after" }
          );

          if (!completedDoc) {
            const latestResv = await CoinReservationModel.findOne({ reservationId }).catch(() => null);
            console.error("[ReconciliationAlert] Resume late completion blocked by fencing token:", {
              reservationId,
              userId: String(userId),
              expectedFencingToken: fencingToken,
              currentStatus: latestResv?.status,
              currentFencingToken: latestResv?.fencingToken,
            });
            // Reconciler already refunded original deduction — prevent double refund in catch
            deductedCoins = false;
            try {
              coinRes = await deductCoinsFn({
                userId,
                action: "RESUME_SCORE",
                reservationId: `${reservationId}:reclaim-${latestResv?.fencingToken ?? fencingToken + 1}`,
                sessionId,
              });
              responseSnapshot.interviewCoin = coinRes?.interviewCoin;
              await CoinReservationModel.updateOne(
                { reservationId },
                {
                  $set: {
                    status: "completed",
                    resourceId: String(resume?._id || ""),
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
                  required: reclaimErr.data?.required || 10,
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
                resourceId: String(resume?._id || ""),
                responseSnapshot,
              },
            }
          );
        }
      }

      // 10. Update Redis cache with bounded TTL & slim payload (Issue 15)
      try {
        await redisClient.set(
          `resume:${userId}`,
          JSON.stringify(buildResumeCachePayload(resume)),
          "EX",
          RESUME_CACHE_TTL_SECONDS
        );
      } catch (cacheError) {
        console.error(
          "Resume Redis Cache Update Error:",
          cacheError.message
        );
      }

      return res.status(200).json(responseSnapshot);
    } catch (error) {
      console.error("Resume Upload Error:", error);

      // Automatic refund if coins were deducted
      let refundedBalance;
      if (deductedCoins && reservationId) {
        const refundRes = await refundCoinsFn({
          userId,
          action: "RESUME_SCORE",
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

      return sendSanitizedError(res, error, "Resume processing failed", 500, {
        interviewCoin: refundedBalance,
      });
    } finally {
      // 11. Always delete temporary uploaded PDF
      if (file?.path) {
        try {
          await fs.promises.unlink(file.path);
        } catch (cleanupError) {
          if (cleanupError.code !== "ENOENT") {
            console.error("PDF Cleanup Error:", cleanupError);
          }
        }
      }
    }
  };
}

export const uploadResume = createUploadResumeHandler();

// --------------------------------------------------
// GET USER RESUME
// --------------------------------------------------

export function createGetResumeHandler({
  ResumeModel = Resume,
  redisClient = redis,
} = {}) {
  return async (req, res) => {
    try {
      const userId = req.headers["x-user-id"];

      if (!userId || !mongoose.Types.ObjectId.isValid(userId)) {
        return res.status(400).json({
          success: false,
          message: "A valid UserId is required",
        });
      }

      const cacheKey = `resume:${userId}`;

      // Try Redis first
      try {
        const cache = await redisClient.get(cacheKey);
        if (cache) {
          try {
            const cachedResume = JSON.parse(cache);
            if (cachedResume && typeof cachedResume === "object") {
              return res.status(200).json({
                success: true,
                source: "redis",
                data: cachedResume,
                resume: cachedResume,
              });
            }
          } catch (parseError) {
            console.error("Invalid Resume Redis Cache:", parseError.message);
          }
        }
      } catch (cacheError) {
        console.error("Resume Redis Cache Read Error:", cacheError.message);
      }

      // Fallback to MongoDB
      const resume = await ResumeModel.findOne({ userId });

      if (!resume) {
        return res.status(200).json({
          success: true,
          data: null,
          resume: null,
          message: "No resume found for this user.",
        });
      }

      // Repopulate Redis with bounded TTL (Issue 15)
      try {
        await redisClient.set(
          cacheKey,
          JSON.stringify(buildResumeCachePayload(resume)),
          "EX",
          RESUME_CACHE_TTL_SECONDS
        );
      } catch (cacheError) {
        console.error("Resume Redis Cache Populate Error:", cacheError.message);
      }

      return res.status(200).json({
        success: true,
        source: "mongoDb",
        data: resume,
        resume,
      });
    } catch (error) {
      console.error("Get Resume Error:", error);

      return res.status(500).json({
        success: false,
        message: "Unable to retrieve resume",
      });
    }
  };
}

export const getResume = createGetResumeHandler();

// --------------------------------------------------
// DELETE USER RESUME & INVALIDATE CACHE (Issue 15)
// --------------------------------------------------

export function createDeleteResumeHandler({
  ResumeModel = Resume,
  redisClient = redis,
} = {}) {
  return async (req, res) => {
    try {
      const userId = req.headers["x-user-id"];
      if (!userId || !mongoose.Types.ObjectId.isValid(userId)) {
        return res.status(400).json({
          success: false,
          message: "A valid UserId is required",
        });
      }

      await ResumeModel.deleteOne({ userId });
      try {
        await redisClient.del(`resume:${userId}`);
      } catch (cacheErr) {
        console.error("Resume Redis Cache Eviction Error:", cacheErr.message);
      }

      return res.status(200).json({
        success: true,
        message: "Resume deleted successfully.",
      });
    } catch (error) {
      console.error("Delete Resume Error:", error);
      return res.status(500).json({
        success: false,
        message: "Unable to delete resume",
      });
    }
  };
}

export const deleteResume = createDeleteResumeHandler();

// --------------------------------------------------
// INTERNAL: FETCH USER RESUME BY ID (For Roadmap Fallback)
// --------------------------------------------------

export const getInternalUserResume = async (req, res) => {
  try {
    const { userId } = req.params;
    if (!userId || !mongoose.Types.ObjectId.isValid(userId)) {
      return res.status(400).json({
        success: false,
        message: "Valid userId is required.",
      });
    }

    const resume = await Resume.findOne({ userId });
    if (!resume) {
      return res.status(404).json({
        success: false,
        message: "Resume not found.",
      });
    }

    const slim = buildResumeCachePayload(resume);
    try {
      await redis.set(
        `resume:${userId}`,
        JSON.stringify(slim),
        "EX",
        RESUME_CACHE_TTL_SECONDS
      );
    } catch {}

    return res.status(200).json({
      success: true,
      resume: slim,
    });
  } catch (error) {
    console.error("getInternalUserResume error:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to fetch internal resume",
    });
  }
};

// --------------------------------------------------
// BACKGROUND RECONCILIATION FOR STALE RESERVATIONS
// --------------------------------------------------

export function createReconcileStaleResumeReservations({
  CoinReservationModel = CoinReservation,
  ResumeModel = Resume,
  refundCoinsFn = refundCoins,
} = {}) {
  return async () => {
    const now = new Date();
    const fiveMinutesAgo = new Date(now.getTime() - RESERVATION_LEASE_MS);
    const hasAtomicFindAndUpdate = typeof CoinReservationModel.findOneAndUpdate === "function";

    const query = hasAtomicFindAndUpdate
      ? {
          feature: "RESUME_SCORE",
          status: "reserved",
          $or: [
            { leaseExpiresAt: { $lte: now } },
            { leaseExpiresAt: { $exists: false }, createdAt: { $lt: fiveMinutesAgo } },
          ],
        }
      : {
          feature: "RESUME_SCORE",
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
        const recentResume = await ResumeModel.findOne({
          userId: resv.userId,
          updatedAt: { $gte: resv.createdAt },
        });

        if (recentResume) {
          if (hasAtomicFindAndUpdate) {
            const done = await CoinReservationModel.findOneAndUpdate(
              { _id: resv._id, status: "reserved", fencingToken: expectedToken },
              {
                $set: { status: "completed", resourceId: String(recentResume._id) },
                $inc: { fencingToken: 1 },
              },
              { returnDocument: "after" }
            );
            if (done) completed++;
          } else {
            await CoinReservationModel.updateOne(
              { _id: resv._id, status: "reserved" },
              { $set: { status: "completed", resourceId: String(recentResume._id) } }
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
              action: "RESUME_SCORE",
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
              action: "RESUME_SCORE",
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
        console.warn(`Resume reservation reconciliation warning (${resv.reservationId}):`, err.message);
      }
    }

    return { checked: stale.length, completed, refunded };
  };
}

export const reconcileStaleResumeReservations = createReconcileStaleResumeReservations();

// --------------------------------------------------
// GET AVAILABLE RESUME ROLES
// --------------------------------------------------

export const getResumeRoles = (req, res) => {
  try {
    return res.status(200).json({
      success: true,
      data: getAvailableRoles(),
    });
  } catch (error) {
    console.error("Get Resume Roles Error:", error);

    return res.status(500).json({
      success: false,
      message: "Unable to retrieve available roles",
    });
  }
};
