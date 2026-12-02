import "../env.js";
import crypto from "crypto";
import EmailNotification from "../models/emailNotification.model.js";
import { renderInterviewNotificationEmail } from "../templates/interviewNotification.template.js";

const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
export const EMAIL_LEASE_DURATION_MS = 2 * 60 * 1000;

const isSlug = (val) => {
  if (!val) return true;
  const lower = String(val).toLowerCase().trim();
  return lower === "default_college" || lower === "default" || lower === "null" || lower === "undefined";
};

/**
 * Sends a transactional email directly via Brevo HTTP API.
 */
export async function sendViaBrevo({
  toEmail,
  toName = "Student",
  subject,
  htmlContent,
  textContent,
  idempotencyKey,
}) {
  const isEnabled = process.env.EMAIL_NOTIFICATIONS_ENABLED === "true";
  const apiKey = process.env.BREVO_API_KEY;

  if (!toEmail || !EMAIL_REGEX.test(String(toEmail).trim())) {
    throw new Error(`Invalid recipient email address: '${toEmail}'`);
  }

  // Gracefully skip if notifications are disabled or API key is not configured
  if (!isEnabled || !apiKey) {
    console.warn("[EmailService] Skipped: EMAIL_NOTIFICATIONS_ENABLED or BREVO_API_KEY not set");
    return {
      success: true,
      messageId: "MOCK_DISPATCH_BREVO_DISABLED",
      skipped: true,
    };
  }

  const senderEmail = process.env.EMAIL_FROM_ADDRESS || "notifications@yugam.io";
  const senderName = process.env.EMAIL_FROM_NAME || "Yugam";

  const payload = {
    sender: {
      name: senderName,
      email: senderEmail,
    },
    to: [
      {
        email: toEmail.trim(),
        name: toName.trim() || "Student",
      },
    ],
    subject,
    htmlContent,
    textContent,
  };

  const headers = {
    "api-key": apiKey,
    "Content-Type": "application/json",
    Accept: "application/json",
  };
  if (idempotencyKey) {
    headers["Idempotency-Key"] = String(idempotencyKey);
  }

  const response = await fetch("https://api.brevo.com/v3/smtp/email", {
    method: "POST",
    headers,
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(10_000),
  }).catch((networkErr) => {
    networkErr.isAmbiguousDelivery = true;
    throw networkErr;
  });

  if (!response.ok) {
    let errorDetail = "";
    try {
      const errJson = await response.json();
      errorDetail = errJson.message || JSON.stringify(errJson);
    } catch {
      errorDetail = await response.text().catch(() => "");
    }
    console.error("[EmailService] Delivery failed with HTTP", response.status);
    const apiErr = new Error(`Brevo API error (${response.status}): ${errorDetail}`);
    apiErr.statusCode = response.status;
    apiErr.isAmbiguousDelivery = response.status >= 500;
    throw apiErr;
  }

  let data;
  try {
    data = await response.json();
  } catch (parseErr) {
    parseErr.isAmbiguousDelivery = true;
    throw parseErr;
  }
  const messageId = data.messageId || "BREVO_SENT";
  return {
    success: true,
    messageId,
  };
}

/**
 * Helper to fetch authoritative students list from auth microservice.
 */
async function fetchAuthStudents(institutionId, fetchFn = globalThis.fetch) {
  try {
    const authServiceUrl = process.env.AUTH_SERVICE_URL || "http://localhost:8001";
    const internalSecret = process.env.INTERNAL_SERVICE_SECRET || "";

    const authRes = await fetchFn(
      `${authServiceUrl}/internal/institution/students?institutionId=${encodeURIComponent(
        institutionId
      )}`,
      {
        headers: { "x-internal-service-key": internalSecret },
        signal: AbortSignal.timeout(10_000),
      }
    );

    if (authRes.ok) {
      const data = await authRes.json();
      if (Array.isArray(data?.students)) {
        if (data.students.length === 0) {
          console.warn("[EmailService] Auth Service lookup returned 0 recipients");
        }
        return { ok: true, students: data.students };
      }
    } else {
      console.error("[EmailService] Auth Service verification failed with HTTP", authRes.status);
    }
  } catch {
    console.error("[EmailService] Auth Service connection error");
  }
  return { ok: false, students: [] };
}

function buildStudentIndex(institutionStudents, instId) {
  const studentMap = new Map();
  for (const stud of institutionStudents) {
    // Guard against cross-institution student record leak
    if (stud.institutionId && String(stud.institutionId) !== String(instId)) {
      continue;
    }
    studentMap.set(String(stud._id), stud);
    if (stud.email) {
      studentMap.set(String(stud.email).toLowerCase(), stud);
    }
    if (stud.profile?.rollNumber) {
      studentMap.set(String(stud.profile.rollNumber).toLowerCase(), stud);
    }
  }
  return studentMap;
}

/**
 * Enqueues email notifications for newly scheduled, rescheduled, or cancelled interviews.
 * Guarantees idempotency, strict Auth Service recipient verification, and durable outbox throws.
 */
export function createEnqueueInterviewNotifications({
  EmailNotificationModel = EmailNotification,
  fetchAuthStudentsFn = fetchAuthStudents,
  processPendingFn = processPendingNotifications,
} = {}) {
  return async ({
    schedules = [],
    type = "INTERVIEW_SCHEDULED",
    version = 1,
    session = null,
  } = {}) => {
    const scheduleList = Array.isArray(schedules) ? schedules : [schedules];
    if (scheduleList.length === 0) return [];

    const institutionMap = new Map();
    for (const s of scheduleList) {
      const instId = s.institutionId || "DEFAULT_COLLEGE";
      if (!institutionMap.has(instId)) {
        institutionMap.set(instId, []);
      }
      institutionMap.get(instId).push(s);
    }

    const enqueuedDocs = [];

    for (const [instId, instSchedules] of institutionMap.entries()) {
      const authLookup = await fetchAuthStudentsFn(instId);
      const studentMap = authLookup.ok
        ? buildStudentIndex(authLookup.students, instId)
        : new Map();

      for (const schedule of instSchedules) {
        const studentIdStr = String(schedule.studentId || "");
        const resolvedStudent = authLookup.ok ? studentMap.get(studentIdStr) : null;

        // Cross-institution security guard
        if (
          resolvedStudent &&
          resolvedStudent.institutionId &&
          String(resolvedStudent.institutionId) !== String(instId)
        ) {
          console.warn("[EmailService] Cross-institution student mismatch rejected");
          continue;
        }

        // Strict Authoritative Verification (Issue 19): never fall back to unverified schedule.studentEmail
        const verifiedEmail =
          authLookup.ok && resolvedStudent?.email && EMAIL_REGEX.test(String(resolvedStudent.email).trim())
            ? String(resolvedStudent.email).trim()
            : "";

        const studentName = (resolvedStudent?.name || schedule.studentName || "Student").trim();
        const studentCollege =
          resolvedStudent?.profile?.collegeName ||
          resolvedStudent?.profile?.institutionName ||
          resolvedStudent?.collegeName ||
          resolvedStudent?.institutionName ||
          resolvedStudent?.college ||
          resolvedStudent?.university ||
          schedule.collegeName ||
          schedule.institutionName ||
          "";

        const finalCollege = !isSlug(studentCollege) ? studentCollege.trim() : "";
        const idempotencyKey = `${schedule._id}:${type}:${version}`;
        const rawPayload = schedule.toObject ? schedule.toObject() : schedule;
        const payload = {
          ...rawPayload,
          collegeName: finalCollege || (!isSlug(rawPayload.collegeName) ? rawPayload.collegeName : ""),
        };

        const isVerified = Boolean(verifiedEmail);
        if (!isVerified) {
          console.warn(
            "[EmailService] Deferring notification: recipient pending Auth Service verification"
          );
        }

        const notificationDoc = {
          idempotencyKey,
          scheduledInterviewId: schedule._id,
          institutionId: instId,
          recipientStudentId: studentIdStr,
          recipientName: studentName,
          recipientEmail: verifiedEmail,
          recipientVerified: isVerified,
          notificationType: type,
          payload,
          status: "pending",
          attemptCount: 0,
          maxAttempts: 3,
          nextRetryAt: isVerified ? new Date() : new Date(Date.now() + 60_000),
        };

        // Durable outbox persistence (Issue 18 & Concern 6): attach session when running inside MongoDB transaction
        const updateOptions = session ? { upsert: true, session } : { upsert: true };
        const result = await EmailNotificationModel.updateOne(
          { idempotencyKey },
          { $setOnInsert: notificationDoc },
          updateOptions
        );

        if (result.upsertedCount > 0 || result.upsertedId) {
          enqueuedDocs.push(notificationDoc);
        }
      }

      console.log("[EmailService] Enqueued", enqueuedDocs.length, "notification(s)");
    }

    // Only auto-dispatch immediately when NOT bound to an uncommitted MongoDB transaction (Concern 6)
    if (!session) {
      (async () => {
        try {
          await processPendingFn();
        } catch (procErr) {
          console.warn("processPendingNotifications background pass warning:", procErr.message);
        }
      })();
    }

    return enqueuedDocs;
  };
}

/**
 * Bounded worker with 2-minute lease recovery for abandoned "sending" jobs,
 * authoritative recipient re-verification, and accurate skipped/sent statuses.
 */
export function createProcessPendingNotifications({
  EmailNotificationModel = EmailNotification,
  fetchAuthStudentsFn = fetchAuthStudents,
  sendViaBrevoFn = sendViaBrevo,
} = {}) {
  return async () => {
    const now = new Date();

    // P1-13: Recover expired final-attempt "sending" jobs cleanly into "delivery_uncertain"
    if (typeof EmailNotificationModel.updateMany === "function") {
      await EmailNotificationModel.updateMany(
        {
          status: "sending",
          leaseExpiresAt: { $lte: now },
          $expr: { $gte: ["$attemptCount", "$maxAttempts"] },
        },
        {
          $set: {
            status: "delivery_uncertain",
            claimToken: null,
            claimedAt: null,
            leaseExpiresAt: null,
            lastError: "Worker lease expired on final attempt",
          },
        }
      ).catch(() => {});
    }

    // Claim due pending/failed jobs OR abandoned sending jobs with expired leases (Issue 16)
    const candidates = await EmailNotificationModel.find({
      attemptCount: { $lt: 3 },
      $or: [
        { status: { $in: ["pending", "failed"] }, nextRetryAt: { $lte: now } },
        { status: "sending", leaseExpiresAt: { $lte: now } },
      ],
    })
      .sort({ nextRetryAt: 1, leaseExpiresAt: 1 })
      .limit(50);

    if (!candidates || candidates.length === 0) {
      return { processed: 0, succeeded: 0, skipped: 0, failed: 0 };
    }

    let succeeded = 0;
    let skipped = 0;
    let failed = 0;

    for (const job of candidates) {
      const leaseExpiry = new Date(Date.now() + EMAIL_LEASE_DURATION_MS);
      const claimToken = crypto.randomUUID();

      // P1-13 safety: if a mock or caller returned a final-attempt expired sending job, mark delivery_uncertain
      if (
        job.status === "sending" &&
        job.leaseExpiresAt &&
        new Date(job.leaseExpiresAt) <= now &&
        Number(job.attemptCount || 0) >= Number(job.maxAttempts || 3)
      ) {
        await EmailNotificationModel.findOneAndUpdate(
          { _id: job._id, status: "sending" },
          {
            $set: {
              status: "delivery_uncertain",
              claimToken: null,
              claimedAt: null,
              leaseExpiresAt: null,
              providerIdempotencyKey: job.providerIdempotencyKey || job.idempotencyKey,
              lastError: "Worker lease expired on final attempt",
            },
          },
          { returnDocument: "after" }
        );
        continue;
      }

      // Atomically claim the job with lease + unique claimToken fence (P1-11)
      const claimed = await EmailNotificationModel.findOneAndUpdate(
        {
          _id: job._id,
          attemptCount: job.attemptCount,
          $or: [
            { status: { $in: ["pending", "failed"] } },
            { status: "sending", leaseExpiresAt: { $lte: now } },
          ],
        },
        {
          $set: {
            status: "sending",
            claimToken,
            claimedAt: new Date(),
            leaseExpiresAt: leaseExpiry,
          },
          $inc: { attemptCount: 1 },
        },
        { returnDocument: "after" }
      );

      if (!claimed) continue;

      const finalizeClaimedJob = async (fields) =>
        EmailNotificationModel.findOneAndUpdate(
          { _id: claimed._id, status: "sending", claimToken },
          {
            $set: {
              claimToken: null,
              claimedAt: null,
              leaseExpiresAt: null,
              ...fields,
            },
          },
          { returnDocument: "after" }
        );

      try {
        // Re-verify recipient email via Auth Service if not yet verified (Issue 19)
        let verifiedEmail = claimed.recipientEmail;
        let verifiedName = claimed.recipientName;
        let recipientVerified = claimed.recipientVerified;

        if (!recipientVerified || !verifiedEmail) {
          const authLookup = await fetchAuthStudentsFn(claimed.institutionId);
          const studentMap = authLookup.ok
            ? buildStudentIndex(authLookup.students, claimed.institutionId)
            : new Map();
          const resolvedStudent = authLookup.ok
            ? studentMap.get(String(claimed.recipientStudentId))
            : null;

          if (
            !authLookup.ok ||
            !resolvedStudent?.email ||
            !EMAIL_REGEX.test(String(resolvedStudent.email).trim())
          ) {
            const backoffMinutes = claimed.attemptCount === 1 ? 1 : claimed.attemptCount === 2 ? 5 : 15;
            const finalized = await finalizeClaimedJob({
              status: "pending",
              nextRetryAt: new Date(Date.now() + backoffMinutes * 60_000),
              lastError: "Recipient awaiting Auth Service verification",
            });
            if (finalized) failed++;
            continue;
          }

          verifiedEmail = String(resolvedStudent.email).trim();
          verifiedName = resolvedStudent.name || verifiedName;
          recipientVerified = true;
        }

        const emailContent = renderInterviewNotificationEmail({
          notificationType: claimed.notificationType,
          schedule: claimed.payload,
          recipientName: verifiedName,
          frontendUrl: process.env.FRONTEND_URL || "http://localhost:5173",
          timeZone: process.env.EMAIL_TIMEZONE || "Asia/Kolkata",
        });

        const providerIdempotencyKey =
          claimed.providerIdempotencyKey || claimed.idempotencyKey;
        const sendResult = await sendViaBrevoFn({
          toEmail: verifiedEmail,
          toName: verifiedName,
          subject: emailContent.subject,
          htmlContent: emailContent.htmlContent,
          textContent: emailContent.textContent,
          idempotencyKey: providerIdempotencyKey,
        });

        if (sendResult?.skipped) {
          // Issue 17: accurately mark disabled/skipped deliveries as "skipped" (never "sent")
          const finalized = await finalizeClaimedJob({
            status: "skipped",
            recipientEmail: verifiedEmail,
            recipientName: verifiedName,
            recipientVerified,
            providerMessageId: sendResult.messageId || "MOCK_DISPATCH_BREVO_DISABLED",
            lastError: null,
          });
          if (finalized) skipped++;
        } else {
          const finalized = await finalizeClaimedJob({
            status: "sent",
            recipientEmail: verifiedEmail,
            recipientName: verifiedName,
            recipientVerified,
            providerMessageId: sendResult.messageId || "BREVO_SENT",
            providerIdempotencyKey,
            sentAt: new Date(),
            lastError: null,
          });
          if (finalized) succeeded++;
        }
      } catch (sendErr) {
        const providerIdempotencyKey =
          claimed.providerIdempotencyKey || claimed.idempotencyKey;
        const isAmbiguous = Boolean(
          sendErr?.isAmbiguousDelivery ||
            sendErr?.name === "AbortError" ||
            sendErr?.name === "TimeoutError" ||
            Number(sendErr?.statusCode) >= 500 ||
            Number(sendErr?.status) >= 500
        );

        if (isAmbiguous) {
          // P1-11: Ambiguous POST outcome (network/timeout/5xx) must NOT blindly switch
          // back to plain "failed" or lose its idempotency key.
          const finalized = await finalizeClaimedJob({
            status: "delivery_uncertain",
            providerIdempotencyKey,
            nextRetryAt: null,
            lastError: sendErr.message || "Brevo delivery outcome uncertain",
          });
          if (finalized) failed++;
        } else {
          const nextAttempt = claimed.attemptCount;
          const backoffMinutes = nextAttempt === 1 ? 1 : nextAttempt === 2 ? 5 : 15;

          const finalized = await finalizeClaimedJob({
            status: "failed",
            nextRetryAt: new Date(Date.now() + backoffMinutes * 60_000),
            lastError: sendErr.message || "Failed to dispatch email via Brevo",
          });
          if (finalized) failed++;
        }
      }

      // Small pacing delay to respect Brevo free-tier rate limits during batches
      await new Promise((resolve) => setTimeout(resolve, 150));
    }

    if (succeeded > 0 || skipped > 0 || failed > 0) {
      console.log(
        `[EmailService] Batch dispatch completed: ${succeeded} sent, ${skipped} skipped${failed > 0 ? `, ${failed} failed` : ""}`
      );
    }

    return { processed: candidates.length, succeeded, skipped, failed };
  };
}

export const processPendingNotifications = createProcessPendingNotifications();
export const enqueueInterviewNotifications = createEnqueueInterviewNotifications({
  processPendingFn: processPendingNotifications,
});

export function triggerPendingNotificationsDispatch() {
  processPendingNotifications().catch((procErr) => {
    console.warn("processPendingNotifications background pass warning:", procErr.message);
  });
}
