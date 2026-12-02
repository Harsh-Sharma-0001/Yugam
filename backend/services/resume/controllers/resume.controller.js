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
export { validatePdfBuffer };

export const RESUME_CACHE_TTL_SECONDS = 3600;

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

      // 4. Persist CoinReservation BEFORE coin deduction & expensive AI processing (Issue 12)
      reservationId = crypto.randomUUID();
      try {
        reservationRecord = await CoinReservationModel.create({
          userId: String(userId),
          feature: "RESUME_SCORE",
          idempotencyKey: idempotencyKey || undefined,
          payloadHash,
          reservationId,
          amount: 10,
          status: "reserved",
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

      // 5. Extract text from PDF
      const resumeText = await extractTextFn(file.path);

      if (!resumeText || !resumeText.trim()) {
        throw new Error("Could not extract text from the uploaded PDF");
      }

      // 6. Extract structured resume information using AI
      const resumeData = await resumeAgentFn(resumeText);

      if (
        !resumeData ||
        typeof resumeData !== "object" ||
        Array.isArray(resumeData)
      ) {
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

      // Mark CoinReservation "completed" BEFORE best-effort Redis caching (Issues 12 & 13)
      if (reservationRecord) {
        await CoinReservationModel.updateOne(
          { reservationId },
          {
            $set: {
              status: "completed",
              resourceId: String(resume?._id || ""),
              responseSnapshot,
            },
          }
        );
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

      return res.status(500).json({
        success: false,
        message:
          process.env.NODE_ENV === "production"
            ? "Resume processing failed"
            : error.message || "Resume processing failed",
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
    const fiveMinutesAgo = new Date(Date.now() - 5 * 60 * 1000);
    const stale = await CoinReservationModel.find({
      feature: "RESUME_SCORE",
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
        const recentResume = await ResumeModel.findOne({
          userId: resv.userId,
          updatedAt: { $gte: resv.createdAt },
        });

        if (recentResume) {
          await CoinReservationModel.updateOne(
            { _id: resv._id, status: "reserved" },
            { $set: { status: "completed", resourceId: String(recentResume._id) } }
          );
          completed++;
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
