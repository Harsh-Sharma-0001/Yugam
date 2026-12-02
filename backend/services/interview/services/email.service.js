import "../env.js";
import crypto from "crypto";
import nodemailer from "nodemailer";
import { createLogger, redactPiiString } from "../../../shared/logger.js";
import EmailNotification from "../models/emailNotification.model.js";
import { renderInterviewNotificationEmail } from "../templates/interviewNotification.template.js";

const logger = createLogger("interview-email-service");
const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
export const EMAIL_LEASE_DURATION_MS = 2 * 60 * 1000;

let cachedSmtpTransport = null;

function parseBooleanEnv(value, defaultValue) {
  if (value === undefined || value === null || String(value).trim() === "") {
    return defaultValue;
  }
  return String(value).trim().toLowerCase() === "true";
}

function parsePositiveIntEnv(value, fallback = null) {
  const num = Number.parseInt(String(value ?? "").trim(), 10);
  return Number.isInteger(num) && num > 0 ? num : fallback;
}

export function getSmtpRuntimeConfig(env = process.env) {
  const host = String(env.SMTP_HOST || "").trim();
  const port = parsePositiveIntEnv(env.SMTP_PORT, null);
  const secure = parseBooleanEnv(env.SMTP_SECURE, port === 465);
  const requireTLS = parseBooleanEnv(env.SMTP_REQUIRE_TLS, true);
  const user = String(env.SMTP_USER || "").trim();
  const pass = String(env.SMTP_PASS || "");
  const connectionTimeout = parsePositiveIntEnv(env.SMTP_CONNECTION_TIMEOUT_MS, 10_000);
  const greetingTimeout = parsePositiveIntEnv(env.SMTP_GREETING_TIMEOUT_MS, 10_000);
  const socketTimeout = parsePositiveIntEnv(env.SMTP_SOCKET_TIMEOUT_MS, 30_000);
  const fromName = String(env.EMAIL_FROM_NAME || "Yugam").trim() || "Yugam";
  const fromAddress = String(env.EMAIL_FROM_ADDRESS || "harsh@harshsharma.org").trim();
  const replyTo = String(env.EMAIL_REPLY_TO || "harsh@harshsharma.org").trim();
  const enabled = String(env.EMAIL_NOTIFICATIONS_ENABLED || "").trim() === "true";

  const isComplete = Boolean(
    enabled &&
      host &&
      port &&
      port >= 1 &&
      port <= 65535 &&
      user &&
      pass &&
      EMAIL_REGEX.test(fromAddress) &&
      EMAIL_REGEX.test(replyTo)
  );

  return {
    enabled,
    isComplete,
    host,
    port,
    secure,
    requireTLS,
    user,
    pass,
    connectionTimeout,
    greetingTimeout,
    socketTimeout,
    fromName,
    fromAddress,
    replyTo,
  };
}

function getReusableSmtpTransporter(cfg, createTransportFn) {
  const passDigest = crypto.createHash("sha256").update(cfg.pass).digest("hex");
  const configKey = [
    cfg.host,
    cfg.port,
    cfg.secure,
    cfg.requireTLS,
    cfg.user,
    passDigest,
    cfg.connectionTimeout,
    cfg.greetingTimeout,
    cfg.socketTimeout,
  ].join("|");

  if (createTransportFn === nodemailer.createTransport) {
    if (cachedSmtpTransport && cachedSmtpTransport.key === configKey) {
      return { transporter: cachedSmtpTransport.transporter, shouldCloseAfterSend: false };
    }
    if (cachedSmtpTransport?.transporter?.close) {
      try {
        cachedSmtpTransport.transporter.close();
      } catch {
        // ignore transport close error
      }
    }
  }

  const transporter = createTransportFn({
    host: cfg.host,
    port: cfg.port,
    secure: cfg.secure,
    requireTLS: cfg.requireTLS,
    auth: {
      user: cfg.user,
      pass: cfg.pass,
    },
    connectionTimeout: cfg.connectionTimeout,
    greetingTimeout: cfg.greetingTimeout,
    socketTimeout: cfg.socketTimeout,
    tls: {
      rejectUnauthorized: true,
      minVersion: "TLSv1.2",
    },
  });

  if (createTransportFn === nodemailer.createTransport) {
    cachedSmtpTransport = { key: configKey, transporter };
    return { transporter, shouldCloseAfterSend: false };
  }

  return { transporter, shouldCloseAfterSend: true };
}

function classifySmtpError(err) {
  if (typeof err?.isAmbiguousDelivery === "boolean") {
    return err.isAmbiguousDelivery;
  }
  if (err?.name === "AbortError" || err?.name === "TimeoutError") {
    return true;
  }
  const code = String(err?.code || "").toUpperCase();
  const command = String(err?.command || "").toUpperCase();
  const responseCode = Number(err?.responseCode || err?.statusCode || 0);

  // Definite auth, TLS certificate, or pre-acceptance SMTP rejections are never ambiguous
  if (
    code === "EAUTH" ||
    code.startsWith("ERR_TLS") ||
    code.includes("CERT") ||
    code === "SMTP_RECIPIENT_REJECTED" ||
    responseCode >= 500 ||
    command === "CONN" ||
    command === "AUTH"
  ) {
    return false;
  }

  // Socket drops, connection resets, or timeouts after DATA submission may have reached the MTA
  if (
    command === "DATA" ||
    code === "ETIMEDOUT" ||
    code === "ESOCKET" ||
    code === "ECONNRESET" ||
    code === "EPIPE"
  ) {
    return true;
  }

  return false;
}

const isSlug = (val) => {
  if (!val) return true;
  const lower = String(val).toLowerCase().trim();
  return lower === "default_college" || lower === "default" || lower === "null" || lower === "undefined";
};

/**
 * Sends a transactional email directly via authenticated Nodemailer SMTP.
 */
export function createSendViaSmtp({ createTransportFn = nodemailer.createTransport } = {}) {
  return async ({
    toEmail,
    toName = "Student",
    subject,
    htmlContent,
    textContent,
    idempotencyKey,
  }) => {
    const trimmedRecipient = String(toEmail || "").trim();
    if (!trimmedRecipient || !EMAIL_REGEX.test(trimmedRecipient)) {
      throw new Error(`Invalid recipient email address: '${toEmail}'`);
    }

    const cfg = getSmtpRuntimeConfig(process.env);

    // Gracefully skip if notifications are disabled or SMTP configuration is incomplete
    if (!cfg.isComplete) {
      console.warn("[EmailService] Skipped: EMAIL_NOTIFICATIONS_ENABLED or SMTP configuration incomplete");
      return {
        success: true,
        messageId: "MOCK_DISPATCH_SMTP_SKIPPED",
        skipped: true,
      };
    }

    const senderDomain = cfg.fromAddress.split("@")[1] || "harshsharma.org";
    const derivedMessageId = idempotencyKey
      ? `<yugam-${crypto
          .createHash("sha256")
          .update(String(idempotencyKey))
          .digest("hex")
          .slice(0, 24)}@${senderDomain}>`
      : undefined;

    const { transporter, shouldCloseAfterSend } = getReusableSmtpTransporter(
      cfg,
      createTransportFn
    );

    const recipientNameClean = String(toName || "Student").trim() || "Student";
    const mailOptions = {
      from: {
        name: cfg.fromName,
        address: cfg.fromAddress,
      },
      replyTo: cfg.replyTo,
      to: {
        name: recipientNameClean,
        address: trimmedRecipient,
      },
      envelope: {
        from: cfg.fromAddress,
        to: trimmedRecipient,
      },
      subject,
      html: htmlContent,
      ...(textContent !== undefined ? { text: textContent } : {}),
      ...(derivedMessageId ? { messageId: derivedMessageId } : {}),
    };

    try {
      const info = await transporter.sendMail(mailOptions);
      const rejected = Array.isArray(info?.rejected)
        ? info.rejected.map((entry) => String(entry).trim().toLowerCase())
        : [];
      const accepted = Array.isArray(info?.accepted)
        ? info.accepted.map((entry) => String(entry).trim().toLowerCase())
        : null;

      if (
        rejected.includes(trimmedRecipient.toLowerCase()) ||
        rejected.length > 0 ||
        (accepted !== null && !accepted.includes(trimmedRecipient.toLowerCase()))
      ) {
        const rejectionErr = new Error("SMTP server did not accept recipient address");
        rejectionErr.code = "SMTP_RECIPIENT_REJECTED";
        rejectionErr.isAmbiguousDelivery = false;
        throw rejectionErr;
      }

      return {
        success: true,
        messageId: info?.messageId || derivedMessageId || "SMTP_SENT",
        accepted: info?.accepted || [trimmedRecipient],
      };
    } catch (smtpErr) {
      const isAmbiguous = classifySmtpError(smtpErr);
      smtpErr.isAmbiguousDelivery = isAmbiguous;
      logger.error("SMTP delivery failed", {
        code: smtpErr?.code || "SMTP_ERROR",
        command: smtpErr?.command || null,
        responseCode: smtpErr?.responseCode || null,
        ambiguous: isAmbiguous,
        detail: redactPiiString(smtpErr?.message || "SMTP send error"),
      });
      throw smtpErr;
    } finally {
      if (shouldCloseAfterSend && typeof transporter?.close === "function") {
        try {
          transporter.close();
        } catch {
          // ignore close error
        }
      }
    }
  };
}

export const sendViaSmtp = createSendViaSmtp();

/**
 * Verifies live SMTP connectivity, TLS negotiation, and mailbox authentication without sending mail.
 */
export async function verifySmtpTransport({ createTransportFn = nodemailer.createTransport } = {}) {
  const cfg = getSmtpRuntimeConfig(process.env);
  if (!cfg.isComplete) {
    return {
      ok: false,
      skipped: true,
      reason: "EMAIL_NOTIFICATIONS_ENABLED or SMTP configuration incomplete",
    };
  }

  const transporter = createTransportFn({
    host: cfg.host,
    port: cfg.port,
    secure: cfg.secure,
    requireTLS: cfg.requireTLS,
    auth: {
      user: cfg.user,
      pass: cfg.pass,
    },
    connectionTimeout: cfg.connectionTimeout,
    greetingTimeout: cfg.greetingTimeout,
    socketTimeout: cfg.socketTimeout,
    tls: {
      rejectUnauthorized: true,
      minVersion: "TLSv1.2",
    },
  });

  try {
    await transporter.verify();
    return {
      ok: true,
      host: cfg.host,
      port: cfg.port,
      secure: cfg.secure,
      requireTLS: cfg.requireTLS,
      user: cfg.user,
      fromAddress: cfg.fromAddress,
      replyTo: cfg.replyTo,
    };
  } catch (err) {
    return {
      ok: false,
      skipped: false,
      code: err?.code || "SMTP_VERIFY_FAILED",
      responseCode: err?.responseCode || null,
      message: redactPiiString(err?.message || "SMTP verification failed"),
    };
  } finally {
    if (typeof transporter?.close === "function") {
      try {
        transporter.close();
      } catch {
        // ignore close error
      }
    }
  }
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
  sendEmailFn = sendViaSmtp,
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
        const sendResult = await sendEmailFn({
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
            providerMessageId: sendResult.messageId || "MOCK_DISPATCH_SMTP_SKIPPED",
            lastError: null,
          });
          if (finalized) skipped++;
        } else {
          const finalized = await finalizeClaimedJob({
            status: "sent",
            recipientEmail: verifiedEmail,
            recipientName: verifiedName,
            recipientVerified,
            providerMessageId: sendResult.messageId || "SMTP_SENT",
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
          // P1-11: Ambiguous SMTP delivery outcome must NOT blindly switch
          // back to plain "failed" or trigger unsafe duplicate retransmission.
          const finalized = await finalizeClaimedJob({
            status: "delivery_uncertain",
            providerIdempotencyKey,
            nextRetryAt: null,
            lastError: sendErr.message || "SMTP delivery outcome uncertain",
          });
          if (finalized) failed++;
        } else {
          const nextAttempt = claimed.attemptCount;
          const backoffMinutes = nextAttempt === 1 ? 1 : nextAttempt === 2 ? 5 : 15;

          const finalized = await finalizeClaimedJob({
            status: "failed",
            nextRetryAt: new Date(Date.now() + backoffMinutes * 60_000),
            lastError: sendErr.message || "Failed to dispatch email via SMTP",
          });
          if (finalized) failed++;
        }
      }

      // Small pacing delay between recipients during batches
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
