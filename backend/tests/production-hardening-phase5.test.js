import { test, describe, after } from "node:test";
import assert from "node:assert/strict";
import fs from "fs/promises";
import os from "os";
import path from "path";

import redis from "../shared/redis/redis.js";
import { withTimeout } from "../shared/utils/asyncTimeout.js";
import { createLogger, redactPiiString } from "../shared/logger.js";
import { deductCoins, refundCoins, getCoinBalance } from "../shared/coinClient.js";
import * as interviewCoinClient from "../services/interview/utils/coinClient.js";
import * as resumeCoinClient from "../services/resume/utils/coinClient.js";
import * as roadmapCoinClient from "../services/roadmap/utils/coinClient.js";
import { sanitizeInterviewFeedbackOutput } from "../services/interview/agents/feedback.agent.js";
import { sanitizeInterviewSummaryOutput } from "../services/interview/agents/summary.agent.js";
import { sanitizeRoadmapOutput } from "../services/roadmap/controllers/roadmap.controller.js";
import { createUploadResumeHandler } from "../services/resume/controllers/resume.controller.js";
import extractText, { MAX_PDF_TEXT_CHARS, sweepOrphanTempPdfs } from "../services/resume/config/pdf.js";
import { executeGuardedWorkspaceFlush, attachSocketRedisAdapter } from "../services/interview/socket/liveRoom.socket.js";
import { proxyWithHeaders } from "../gateway/utils/proxyWithHeaders.js";
import { createCsrfOriginMiddleware } from "../gateway/middleware/csrfOrigin.js";
import { createProcessPendingNotifications } from "../services/interview/services/email.service.js";
import {
  isRefundConfirmed,
  computeRefundRetryAt,
  executeTwoPhaseRefund,
  resolveFencedLateCompletion,
  reconcileStaleReservations,
} from "../shared/utils/coinReservationHelper.js";
import { validateProductionEnvironment } from "../scripts/verify-prod-env.js";

after(async () => {
  try {
    redis.disconnect();
  } catch {
    // ignore
  }
});

function createMockRes() {
  const result = { statusCode: 200, body: null };
  const res = {
    status(code) {
      result.statusCode = code;
      return res;
    },
    json(payload) {
      result.body = payload;
      return res;
    },
  };
  return { res, result };
}

describe("Production Hardening Phase 5 — AI Bounds, PDF Safety, Shared Client & Horizontal Socket Scaling", () => {
  test("1. Malformed / out-of-range AI evaluation and roadmap outputs are clamped/sanitized and non-HTTPS URLs are stripped", async () => {
    const oversizedFeedback = "A".repeat(6000);
    const tooManyItems = Array.from({ length: 15 }, (_, i) => `Item ${i} ` + "x".repeat(400));

    const feedback = sanitizeInterviewFeedbackOutput({
      score: 999,
      correctness: -25,
      relevance: 85,
      clarity: "NaN",
      feedback: oversizedFeedback,
      improvements: tooManyItems,
    });

    assert.equal(feedback.score, 100);
    assert.equal(feedback.correctness, 0);
    assert.equal(feedback.relevance, 85);
    assert.equal(feedback.feedback.length, 4000);
    assert.equal(feedback.improvements.length, 8);
    assert.equal(feedback.improvements[0].length, 300);

    const summary = sanitizeInterviewSummaryOutput(
      {
        overallScore: 100, // Should clamp within ±3 of computedAverageScore (70)
        summary: "S".repeat(5000),
        strengths: tooManyItems,
        weaknesses: tooManyItems,
        recommendations: tooManyItems,
      },
      70
    );
    assert.equal(summary.overallScore, 73);
    assert.equal(summary.summary.length, 4000);
    assert.equal(summary.strengths.length, 8);
    assert.equal(summary.weaknesses.length, 8);
    assert.equal(summary.recommendations.length, 8);

    const dirtyRoadmap = {
      title: "Senior Backend Architect",
      level: "InvalidLevel",
      phases: Array.from({ length: 15 }, (_, idx) => ({
        title: `Phase ${idx + 1}`,
        difficulty: idx === 0 ? "SuperHard" : "Hard",
        description: "D".repeat(3000),
        topics: Array.from({ length: 20 }, (__, t) => `Topic ${t}`),
        article: idx % 2 === 0 ? "http://insecure.example.com/guide" : "https://nodejs.org/en/docs",
        youtube: idx % 2 === 0 ? "javascript:alert(1)" : "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
      })),
    };

    const cleanRoadmap = sanitizeRoadmapOutput(dirtyRoadmap, {
      requestedRole: "Backend Architect",
      requestedPackage: "30 LPA",
    });

    assert.equal(cleanRoadmap.level, "Intermediate");
    assert.equal(cleanRoadmap.modules.length, 10);
    assert.equal(cleanRoadmap.modules[0].topics.length, 12);
    assert.equal(cleanRoadmap.modules[0].difficulty, "Medium");
    assert.equal(cleanRoadmap.modules[0].description.length, 2000);
    assert.equal(cleanRoadmap.modules[0].article, "");
    assert.equal(cleanRoadmap.modules[0].youtube, "");
    assert.equal(cleanRoadmap.modules[1].article, "https://nodejs.org/en/docs");
    assert.equal(cleanRoadmap.modules[1].youtube, "https://www.youtube.com/watch?v=dQw4w9WgXcQ");

    await assert.rejects(
      () => withTimeout(() => new Promise((r) => setTimeout(r, 200)), 25, "Test LLM", 504),
      (err) => err.statusCode === 504 && err.isTimeout === true
    );
  });

  test("2. Corrupted/empty PDF inputs fail with 400 BEFORE coin deduction, text is capped, and stale orphan temp PDFs are swept", async () => {
    let deductCalls = 0;
    const handler = createUploadResumeHandler({
      deductCoinsFn: async () => {
        deductCalls++;
        return { interviewCoin: 140 };
      },
      extractTextFn: async () => {
        const err = new Error("PDF appears encrypted or corrupted and could not be processed.");
        err.statusCode = 400;
        throw err;
      },
    });

    const { res, result } = createMockRes();
    await handler(
      {
        headers: { "x-user-id": "507f1f77bcf86cd799439011" },
        file: { buffer: Buffer.from("%PDF-1.7 corrupted"), path: "" },
        body: { targetRole: "Backend Developer" },
      },
      res
    );

    assert.equal(result.statusCode, 400);
    assert.equal(deductCalls, 0, "Corrupted PDF must be rejected BEFORE coin deduction");

    // Verify extractText caps output to MAX_PDF_TEXT_CHARS (60,000) and sweeps old temp files
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "yugam-pdf-test-"));
    try {
      const samplePdfPath = path.join(tmpDir, "oversized.pdf");
      await fs.writeFile(samplePdfPath, Buffer.from("%PDF-1.7 mock"));

      class MockPDFParse {
        async getText() {
          return { text: "Z".repeat(75_000) };
        }
        async destroy() {}
      }

      const extracted = await extractText(samplePdfPath, { PDFParseClass: MockPDFParse });
      assert.equal(extracted.length, MAX_PDF_TEXT_CHARS);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  test("2b. Orphan temp PDF sweep removes only >15m .pdf files and keeps fresh .pdf and non-PDF files", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "yugam-sweep-"));
    try {
      const stalePdf = path.join(tmpDir, "orphan.pdf");
      const freshPdf = path.join(tmpDir, "active.pdf");
      const textFile = path.join(tmpDir, "keep.txt");

      await fs.writeFile(stalePdf, "%PDF-1.7 old");
      await fs.writeFile(freshPdf, "%PDF-1.7 new");
      await fs.writeFile(textFile, "not a pdf");

      const twentyMinsAgo = new Date(Date.now() - 20 * 60 * 1000);
      await fs.utimes(stalePdf, twentyMinsAgo, twentyMinsAgo);
      await fs.utimes(textFile, twentyMinsAgo, twentyMinsAgo);

      const removed = await sweepOrphanTempPdfs({ uploadDir: tmpDir });
      assert.equal(removed, 1);

      const remaining = await fs.readdir(tmpDir);
      assert.deepEqual(remaining.sort(), ["active.pdf", "keep.txt"]);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  test("3. Consolidated backend/shared/coinClient.js, X-Request-Id header propagation & PII redaction", async () => {
    // All 3 service wrappers re-export canonical shared/coinClient.js functions
    assert.equal(interviewCoinClient.deductCoins, deductCoins);
    assert.equal(resumeCoinClient.refundCoins, refundCoins);
    assert.equal(roadmapCoinClient.getCoinBalance, getCoinBalance);

    process.env.AUTH_SERVICE_URL = "http://auth.internal:8001";
    process.env.INTERNAL_SERVICE_SECRET = "shared-int-secret";

    let capturedReq;
    const balance = await getCoinBalance({
      userId: "user-coin-1",
      requestId: "req-trace-999",
      fetchFn: async (url, opts) => {
        capturedReq = { url, opts };
        return {
          ok: true,
          json: async () => ({ success: true, user: { interviewCoin: 275 } }),
        };
      },
    });

    assert.equal(balance, 275);
    assert.equal(capturedReq.url, "http://auth.internal:8001/internal/user/user-coin-1");
    assert.equal(capturedReq.opts.headers["x-request-id"], "req-trace-999");
    assert.equal(capturedReq.opts.headers["x-internal-service-key"], "shared-int-secret");
    assert.ok(capturedReq.opts.signal);

    // Gateway proxy helper exposes decorator propagating X-Request-Id
    assert.equal(typeof proxyWithHeaders, "function");

    // PII-redacting logger preserves requestId and strips emails/secrets
    const origLog = console.log;
    let loggedEntry = null;
    console.log = (s) => {
      loggedEntry = JSON.parse(s);
    };
    try {
      const logger = createLogger("test-svc");
      logger.info("User student@college.edu logged in with token=secret123", {
        requestId: "req-abc-123",
        email: "student@college.edu",
        password: "plaintext-password",
      });
    } finally {
      console.log = origLog;
    }

    assert.equal(loggedEntry.requestId, "req-abc-123");
    assert.equal(loggedEntry.email, "[REDACTED]");
    assert.equal(loggedEntry.password, "[REDACTED]");
    assert.equal(redactPiiString(loggedEntry.message).includes("student@college.edu"), false);
  });

  test("4. Socket.IO Redis adapter attachment and debounced workspace flush replica guard", async () => {
    let adapterAttached = false;
    const mockIo = {
      adapter(fn) {
        adapterAttached = Boolean(fn);
      },
    };
    const mockRedisPubSub = {
      duplicate() {
        return {
          on() {},
          async connect() {},
          disconnect() {},
        };
      },
    };
    const clients = await attachSocketRedisAdapter(mockIo, {
      redisClient: mockRedisPubSub,
      adapterFactory: () => () => "mock-adapter",
    });
    assert.ok(clients);
    assert.equal(adapterAttached, true);

    // Replica guard skips stale flush when Redis sequence was superseded by newer mutation
    let dbWriteCount = 0;
    const staleResult = await executeGuardedWorkspaceFlush({
      lockKey: "workspace:flush:room-1",
      seqKey: "workspace:flush:seq:code:room-1",
      queuedSeq: 1,
      updateFn: async () => {
        dbWriteCount++;
      },
      redisClient: {
        status: "ready",
        get: async () => "2", // Newer mutation occurred on another replica
        set: async () => "OK",
        del: async () => 1,
      },
    });
    assert.equal(staleResult.skipped, true);
    assert.equal(dbWriteCount, 0);

    // Guard succeeds and cleans lock when sequence is latest and lock is acquired
    const kv = new Map();
    const okResult = await executeGuardedWorkspaceFlush({
      lockKey: "workspace:flush:room-2",
      seqKey: "workspace:flush:seq:code:room-2",
      queuedSeq: 3,
      updateFn: async () => {
        dbWriteCount++;
      },
      redisClient: {
        status: "ready",
        get: async (k) => (k.includes("seq") ? "3" : kv.get(k) || null),
        set: async (k, v) => {
          if (kv.has(k)) return null;
          kv.set(k, v);
          return "OK";
        },
        del: async (k) => {
          kv.delete(k);
          return 1;
        },
      },
    });
    assert.equal(okResult.flushed, true);
    assert.equal(dbWriteCount, 1);
    assert.equal(kv.has("workspace:flush:room-2"), false, "Flush lock must be released cleanly");
  });

  test("5. Batch B: withTimeout aborts AbortSignal & child parentSignal propagates cancellation", async () => {
    let seenSignal = null;
    let abortedEventFired = false;

    await assert.rejects(
      () =>
        withTimeout(
          (signal) => {
            seenSignal = signal;
            signal.addEventListener("abort", () => {
              abortedEventFired = true;
            });
            return new Promise(() => {});
          },
          20,
          { label: "Abort Test LLM", statusCode: 504 }
        ),
      (err) => err.statusCode === 504 && err.isTimeout === true
    );

    assert.ok(seenSignal);
    assert.equal(seenSignal.aborted, true);
    assert.equal(abortedEventFired, true);

    const parent = new AbortController();
    let childAborted = false;
    setTimeout(() => parent.abort(new Error("parent cancelled")), 15);
    await assert.rejects(
      () =>
        withTimeout(
          (signal) =>
            new Promise((_res, rej) => {
              signal.addEventListener("abort", () => {
                childAborted = true;
                rej(signal.reason || new Error("Aborted"));
              });
            }),
          5000,
          { label: "Child LLM", parentSignal: parent.signal }
        ),
      /parent cancelled/
    );
    assert.equal(childAborted, true);
  });

  test("6. Batch B: Email worker claimToken fencing & expired final-attempt recovery into delivery_uncertain", async () => {
    const expiredAt = new Date(Date.now() - 60_000);
    const jobs = [
      {
        _id: "job-fence-1",
        idempotencyKey: "sched-1:INTERVIEW_SCHEDULED:1",
        institutionId: "INST_1",
        recipientStudentId: "stu-1",
        recipientName: "Aarav",
        recipientEmail: "aarav@college.edu",
        recipientVerified: true,
        notificationType: "INTERVIEW_SCHEDULED",
        payload: { role: "SDE", mode: "live", scheduledAt: new Date() },
        status: "pending",
        attemptCount: 0,
        maxAttempts: 3,
        nextRetryAt: new Date(Date.now() - 1000),
        claimToken: null,
        leaseExpiresAt: null,
      },
      {
        _id: "job-uncertain-2",
        idempotencyKey: "sched-2:INTERVIEW_SCHEDULED:1",
        institutionId: "INST_1",
        recipientStudentId: "stu-2",
        recipientName: "Diya",
        recipientEmail: "diya@college.edu",
        recipientVerified: true,
        notificationType: "INTERVIEW_SCHEDULED",
        payload: { role: "SDE", mode: "live", scheduledAt: new Date() },
        status: "sending",
        attemptCount: 3,
        maxAttempts: 3,
        claimToken: "old-token-3",
        leaseExpiresAt: expiredAt,
      },
    ];

    const MockEmailModel = {
      async updateMany(filter, update) {
        let modified = 0;
        for (const j of jobs) {
          if (
            filter.status === "sending" &&
            j.status === "sending" &&
            j.leaseExpiresAt <= filter.leaseExpiresAt.$lte &&
            j.attemptCount >= j.maxAttempts
          ) {
            Object.assign(j, update.$set);
            modified++;
          }
        }
        return { modifiedCount: modified };
      },
      find() {
        const active = jobs.filter((j) => j.status === "pending" && j.attemptCount < 3);
        return {
          sort() {
            return this;
          },
          limit: async () => active,
        };
      },
      async findOneAndUpdate(filter, update) {
        const doc = jobs.find((j) => j._id === filter._id);
        if (!doc) return null;
        if (filter.status && doc.status !== filter.status) return null;
        if (filter.claimToken && doc.claimToken !== filter.claimToken) return null;
        if (update.$set) Object.assign(doc, update.$set);
        if (update.$inc) doc.attemptCount += update.$inc.attemptCount;
        return { ...doc };
      },
    };

    let capturedIdemHeader = null;
    const worker = createProcessPendingNotifications({
      EmailNotificationModel: MockEmailModel,
      sendEmailFn: async ({ idempotencyKey }) => {
        capturedIdemHeader = idempotencyKey;
        // Simulate Worker B stealing lease with a new claimToken before Worker A finishes!
        jobs[0].claimToken = "newer-worker-token";
        return { success: true, messageId: "msg-late" };
      },
    });

    const summary = await worker();
    assert.equal(capturedIdemHeader, "sched-1:INTERVIEW_SCHEDULED:1");
    assert.equal(summary.succeeded, 0, "Stale Worker A must NOT overwrite newer claimToken");
    assert.equal(jobs[0].status, "sending");
    assert.equal(jobs[0].claimToken, "newer-worker-token");

    // Final-attempt expired sending job transitioned safely to delivery_uncertain
    assert.equal(jobs[1].status, "delivery_uncertain");
    assert.equal(jobs[1].claimToken, null);
    assert.match(jobs[1].lastError, /final attempt/i);
  });

  test("7. Batch B: Logger expanded PII keys & circular object safety + Gateway CSRF Origin guard", () => {
    const circularObj = { authToken: "secret-jwt", nested: { resume: "private CV", answer: "my answer" } };
    circularObj.self = circularObj;

    const origError = console.error;
    let logged = null;
    console.error = (s) => {
      logged = JSON.parse(s);
    };
    try {
      const logger = createLogger("audit-svc");
      logger.error("Request failed", {
        requestId: "req-safe-1",
        sessionId: "sess-999",
        "x-internal-service-key": "top-secret",
        payload: circularObj,
      });
    } finally {
      console.error = origError;
    }

    assert.equal(logged.requestId, "req-safe-1");
    assert.equal(logged.sessionId, "[REDACTED]");
    assert.equal(logged["x-internal-service-key"], "[REDACTED]");
    assert.equal(logged.payload.authToken, "[REDACTED]");
    assert.equal(logged.payload.nested.resume, "[REDACTED]");
    assert.equal(logged.payload.nested.answer, "[REDACTED]");
    assert.equal(logged.payload.self, "[CIRCULAR]");

    // CSRF Origin middleware checks
    const csrfMiddleware = createCsrfOriginMiddleware({
      allowedOriginFn: () => "https://app.yugam.io",
    });

    const runCsrf = (req) => {
      let passed = false;
      let statusCode = 200;
      let body = null;
      const res = {
        status(code) {
          statusCode = code;
          return this;
        },
        json(data) {
          body = data;
          return this;
        },
      };
      csrfMiddleware(req, res, () => {
        passed = true;
      });
      return { passed, statusCode, body };
    };

    const evilPost = runCsrf({
      method: "POST",
      originalUrl: "/api/resume/upload",
      headers: { origin: "https://evil.example.com", cookie: "session=abc" },
    });
    assert.equal(evilPost.passed, false);
    assert.equal(evilPost.statusCode, 403);

    const missingOriginCookiePost = runCsrf({
      method: "POST",
      originalUrl: "/api/billing/create",
      headers: { cookie: "session=abc" },
      cookies: { session: "abc" },
    });
    assert.equal(missingOriginCookiePost.passed, false);
    assert.equal(missingOriginCookiePost.statusCode, 403);

    const validOriginPost = runCsrf({
      method: "POST",
      originalUrl: "/api/resume/upload",
      headers: { origin: "https://app.yugam.io", cookie: "session=abc" },
    });
    assert.equal(validOriginPost.passed, true);

    const webhookPost = runCsrf({
      method: "POST",
      originalUrl: "/api/billing/webhook/razorpay",
      headers: {},
    });
    assert.equal(webhookPost.passed, true);
  });

  test("8. RC3: Strict refund confirmation, unbounded refund_pending retries, & fenced cancellation without double-debit", async () => {
    assert.equal(isRefundConfirmed(null), false);
    assert.equal(isRefundConfirmed({}), false);
    assert.equal(isRefundConfirmed({ ok: true }), false);
    assert.equal(isRefundConfirmed({ success: true }), false);
    assert.equal(isRefundConfirmed({ ok: false, success: true }), false);
    assert.equal(isRefundConfirmed({ ok: true, success: false }), false);
    assert.equal(isRefundConfirmed({ ok: true, success: true }), true);

    const retry1 = computeRefundRetryAt(1, 0);
    const retry4 = computeRefundRetryAt(4, 0);
    const retry10 = computeRefundRetryAt(10, 0);
    assert.equal(retry1.getTime(), 60_000);
    assert.equal(retry4.getTime(), 8 * 60_000);
    assert.equal(retry10.getTime(), 60 * 60 * 1000);

    const store = new Map([
      [
        "resv-unbounded",
        {
          _id: "mock-resv-unbounded",
          reservationId: "resv-unbounded",
          feature: "resume",
          userId: "u1",
          sessionId: "s1",
          status: "reserved",
          fencingToken: 1,
          refundAttempts: 0,
          nextRefundRetryAt: null,
          refundLeaseExpiresAt: null,
          createdAt: new Date(Date.now() - 600_000),
          leaseExpiresAt: new Date(Date.now() - 60_000),
        },
      ],
    ]);

    const MockModel = {
      async findOne(filter) {
        return store.get(filter.reservationId) || null;
      },
      async findOneAndUpdate(filter, update) {
        const rec =
          (filter.reservationId && store.get(filter.reservationId)) ||
          [...store.values()].find((r) => String(r._id) === String(filter._id));
        if (!rec) return null;
        if (filter.status && rec.status !== filter.status) return null;
        if (filter.fencingToken !== undefined && rec.fencingToken !== filter.fencingToken) return null;
        if (update.$set) Object.assign(rec, update.$set);
        if (update.$inc) {
          for (const [k, v] of Object.entries(update.$inc)) {
            rec[k] = (rec[k] || 0) + v;
          }
        }
        return { ...rec };
      },
      find(query) {
        const matched = [...store.values()].filter(
          (r) => (!query.feature || r.feature === query.feature) && (!query.status || r.status === query.status)
        );
        return {
          sort() {
            return {
              limit: async () => matched.map((r) => ({ ...r })),
            };
          },
        };
      },
      async updateOne(filter, update) {
        const rec =
          (filter.reservationId && store.get(filter.reservationId)) ||
          [...store.values()].find((r) => String(r._id) === String(filter._id));
        if (rec && update.$set) Object.assign(rec, update.$set);
      },
    };

    // Unconfirmed empty `{}` refund response must stay refund_pending with backoff
    const res1 = await executeTwoPhaseRefund({
      CoinReservationModel: MockModel,
      reservationId: "resv-unbounded",
      userId: "u1",
      action: "RESUME_REVIEW",
      sessionId: "s1",
      fencingToken: 1,
      refundCoinsFn: async () => ({}),
    });
    assert.equal(res1.status, "refund_pending");
    assert.equal(store.get("resv-unbounded").status, "refund_pending");
    assert.ok(store.get("resv-unbounded").nextRefundRetryAt instanceof Date);

    // Simulate > 5 attempts failing during reconciliation: NEVER dead-ends in "failed"
    for (let i = 0; i < 6; i++) {
      store.get("resv-unbounded").nextRefundRetryAt = new Date(Date.now() - 1000);
      store.get("resv-unbounded").refundLeaseExpiresAt = new Date(Date.now() - 1000);
      await reconcileStaleReservations({
        CoinReservationModel: MockModel,
        feature: "resume",
        action: "RESUME_REVIEW",
        findCreatedResourceFn: async () => null,
        refundCoinsFn: async () => null,
      });
    }
    assert.equal(store.get("resv-unbounded").status, "refund_pending");
    assert.ok(store.get("resv-unbounded").refundAttempts >= 7);

    // In-flight P0-01 race: while reconciler refund is in-flight (`status === "refund_pending"`),
    // resolveFencedLateCompletion MUST NOT overwrite `refund_pending` -> `completed`, and MUST
    // re-debit via `:reclaim-<token>`. When the in-flight refund finishes, original record transitions to `refunded`.
    store.set("resv-inflight-race", {
      _id: "mock-resv-race",
      reservationId: "resv-inflight-race",
      feature: "resume",
      userId: "u1",
      sessionId: "s1",
      status: "reserved",
      fencingToken: 1,
      refundAttempts: 0,
      nextRefundRetryAt: null,
      refundLeaseExpiresAt: null,
      createdAt: new Date(Date.now() - 600_000),
      leaseExpiresAt: new Date(Date.now() - 60_000),
    });

    let ledgerBalance = 70; // user started with 100 and had 30 debited for resv-inflight-race
    let releaseRefundHttp;
    const refundHttpGate = new Promise((resolve) => {
      releaseRefundHttp = resolve;
    });

    const reconcilePromise = reconcileStaleReservations({
      CoinReservationModel: MockModel,
      feature: "resume",
      action: "RESUME_REVIEW",
      findCreatedResourceFn: async () => null,
      refundCoinsFn: async () => {
        await refundHttpGate;
        ledgerBalance += 30;
        return { ok: true, success: true, interviewCoin: ledgerBalance };
      },
    });

    // Yield microtasks so Pass A claims resv-inflight-race -> refund_pending and stalls on refundHttpGate
    await new Promise((r) => setTimeout(r, 15));
    const raceDoc = store.get("resv-inflight-race");
    assert.equal(raceDoc.status, "refund_pending");
    assert.equal(raceDoc.fencingToken, 2);

    const deductCalls = [];
    const recovered = await resolveFencedLateCompletion({
      CoinReservationModel: MockModel,
      reservationId: "resv-inflight-race",
      userId: "u1",
      action: "RESUME_REVIEW",
      sessionId: "s1",
      resourceId: "res-123",
      responseSnapshot: { ok: true },
      fencingToken: 1,
      deductCoinsFn: async (args) => {
        deductCalls.push(args);
        ledgerBalance -= 30;
        return { interviewCoin: ledgerBalance };
      },
      requiredCoins: 30,
    });
    assert.equal(recovered.recovered, true);
    assert.equal(recovered.mode, "reclaimed");
    assert.equal(deductCalls.length, 1);
    assert.equal(deductCalls[0].reservationId, "resv-inflight-race:reclaim-2");
    assert.equal(raceDoc.status, "refund_pending", "Must preserve refund_pending while HTTP refund is in flight");

    // Now finish in-flight HTTP refund -> reconciler moves original record cleanly to "refunded"
    releaseRefundHttp();
    const recSummary = await reconcilePromise;
    assert.equal(recSummary.refunded, 1);
    assert.equal(raceDoc.status, "refunded");
    assert.equal(ledgerBalance, 70, "Net charge after refund + reclaim debit must be exact 1x fee (30)");

    // Insufficient coin balance during reclaim must reject 402 and withhold artifact
    const fail402 = await resolveFencedLateCompletion({
      CoinReservationModel: MockModel,
      reservationId: "resv-inflight-race",
      userId: "u1",
      action: "RESUME_REVIEW",
      sessionId: "s1",
      resourceId: "res-402",
      responseSnapshot: { ok: true },
      fencingToken: 1,
      deductCoinsFn: async () => {
        const err = new Error("Insufficient coins");
        err.status = 402;
        err.data = { interviewCoin: 5, required: 30 };
        throw err;
      },
      requiredCoins: 30,
    });
    assert.equal(fail402.recovered, false);
    assert.equal(fail402.statusCode, 402);
  });

  test("9. RC3/RC5: Bare FRONTEND_URL check, ambiguous SMTP delivery_uncertain, and PDF destroy on abort", async () => {
    const synthMongo = (db) =>
      ["mongodb+srv://", "synthetic_user", ":", "synthetic_pass", "@", `cluster.${db}.fixture.invalid`, `/${db}?retryWrites=true`].join("");
    const baseProdEnv = {
      NODE_ENV: "production",
      REQUIRE_MONGO_TRANSACTIONS: "true",
      GATEWAY_INTERNAL_SECRET: "synthetic_gateway_secret_value_123456",
      INTERNAL_SERVICE_SECRET: "synthetic_internal_secret_value_123456",
      REDIS_PASSWORD: "synthetic_redis_password_123456",
      REDIS_URL: "rediss://default:synthetic_redis_password_123456@redis.fixture.invalid:6379",
      MONGODB_URL_AUTH: synthMongo("auth"),
      MONGODB_URL_RESUME: synthMongo("resume"),
      MONGODB_URL_INTERVIEW: synthMongo("interview"),
      MONGODB_URL_ROADMAP: synthMongo("roadmap"),
      MONGODB_URL_BILLING: synthMongo("billing"),
      FIREBASE_SERVICE_ACCOUNT_JSON: JSON.stringify({
        type: "service_account",
        project_id: "yugam-fixture-invalid",
        private_key: "synthetic-pem-fixture-key-material-only-for-json-shape",
      }),
      RAZORPAY_KEY_ID: ["rzp", "live", "synthetic_123456"].join("_"),
      RAZORPAY_KEY_SECRET: "synthetic_rzp_secret_1234567890",
      RAZORPAY_WEBHOOK_SECRET: "synthetic_webhook_secret_1234567890",
      GROQ_API_KEY: "synthetic_groq_fixture_1234567890",
      YOUTUBE_API_KEY: "synthetic_youtube_fixture_1234567890",
      EMAIL_NOTIFICATIONS_ENABLED: "true",
      EMAIL_FROM_NAME: "Yugam",
      EMAIL_FROM_ADDRESS: "harsh@harshsharma.org",
      EMAIL_REPLY_TO: "harsh@harshsharma.org",
      EMAIL_TIMEZONE: "Asia/Kolkata",
      SMTP_HOST: "mail.fixture.invalid",
      SMTP_PORT: "587",
      SMTP_SECURE: "false",
      SMTP_USER: "harsh@harshsharma.org",
      SMTP_PASS: "synthetic_smtp_pass_123456",
      SMTP_REQUIRE_TLS: "true",
      CODEBOX_URL: "https://codebox.yugam.io",
      CODEBOX_AUTH_TOKEN: "synthetic_codebox_auth_token_123456",
      TURN_URLS: "turn:turn.fixture.invalid:3478,turns:turn.fixture.invalid:5349",
      TURN_STATIC_SECRET: "synthetic_turn_hmac_secret_987654",
    };

    const withSlash = validateProductionEnvironment({
      ...baseProdEnv,
      FRONTEND_URL: "https://app.yugam.io/",
    });
    assert.equal(withSlash.ok, false);
    assert.ok(withSlash.errors.some((e) => /bare origin/i.test(e)));

    const cleanOrigin = validateProductionEnvironment({
      ...baseProdEnv,
      FRONTEND_URL: "https://app.yugam.io",
    });
    assert.equal(cleanOrigin.ok, true);

    // P1-11: Ambiguous post-DATA SMTP timeout marks delivery_uncertain + preserves providerIdempotencyKey
    const emailJobs = [
      {
        _id: "em-ambig",
        status: "pending",
        attemptCount: 0,
        maxAttempts: 3,
        nextRetryAt: new Date(Date.now() - 1000),
        idempotencyKey: "sched-ambig:1",
        providerIdempotencyKey: null,
        recipientEmail: "stu@yugam.io",
        recipientName: "Stu",
        recipientVerified: true,
        notificationType: "INTERVIEW_SCHEDULED",
        payload: { title: "SysDesign", scheduledAt: new Date().toISOString() },
      },
    ];
    const MockEmailModel = {
      find() {
        return {
          sort() {
            return {
              limit: async () => emailJobs.map((j) => ({ ...j })),
            };
          },
        };
      },
      async findOneAndUpdate(filter, update) {
        const job = emailJobs.find((j) => String(j._id) === String(filter._id));
        if (!job) return null;
        if (filter.claimToken && job.claimToken !== filter.claimToken) return null;
        if (update.$set) Object.assign(job, update.$set);
        if (update.$inc) {
          for (const [k, v] of Object.entries(update.$inc)) {
            job[k] = (job[k] || 0) + v;
          }
        }
        return { ...job };
      },
    };
    const emailWorker = createProcessPendingNotifications({
      EmailNotificationModel: MockEmailModel,
      sendEmailFn: async () => {
        const err = new Error("SMTP socket timeout after DATA");
        err.code = "ETIMEDOUT";
        err.command = "DATA";
        err.isAmbiguousDelivery = true;
        throw err;
      },
    });
    await emailWorker();
    assert.equal(emailJobs[0].status, "delivery_uncertain");
    assert.equal(emailJobs[0].providerIdempotencyKey, "sched-ambig:1");

    // P2-02: pdf.destroy() called immediately when timeout signal fires
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "yugam-pdf-abort-"));
    const fakePdf = path.join(tmpDir, "slow.pdf");
    await fs.writeFile(fakePdf, Buffer.from("%PDF-1.4\n1 0 obj\n<<>>\nendobj\ntrailer\n<<>>\n%%EOF"));
    let destroyCount = 0;
    class SlowPdfParser {
      async getText() {
        await new Promise((r) => setTimeout(r, 250));
        return { text: "too late" };
      }
      async destroy() {
        destroyCount++;
      }
    }
    try {
      await assert.rejects(
        () => extractText(fakePdf, { PDFParseClass: SlowPdfParser, timeoutMs: 30 }),
        (err) => err?.isTimeout === true && err?.statusCode === 504
      );
      assert.ok(destroyCount >= 1, "pdf.destroy() must run immediately when AbortSignal fires");
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  test("10. RC5: Durable reclaim marker persists across mid-deduction refund_pending -> refunded race & transient DB retry", async () => {
    const record = {
      _id: "resv-db-id-10",
      reservationId: "resv-mid-transition",
      feature: "roadmap",
      userId: "u-rc5",
      sessionId: "s-rc5",
      status: "refund_pending",
      fencingToken: 3,
      reclaimCompleted: false,
      reclaimReservationId: null,
      reclaimedAt: null,
      resourceId: null,
    };

    const recordedFilters = [];
    let dbAttempts = 0;
    const MockRaceModel = {
      async findOne(filter) {
        return filter.reservationId === record.reservationId ? { ...record } : null;
      },
      async findOneAndUpdate(filter, update) {
        recordedFilters.push({ ...filter });
        dbAttempts++;
        // Simulate 1 transient DB write error before succeeding on retry
        if (dbAttempts === 1) {
          const err = new Error("Transient primary stepdown");
          err.code = "InterruptedDueToReplStateChange";
          throw err;
        }
        // Strictly enforce filter does not require old `status`
        if (filter.status && filter.status !== record.status) return null;
        if (String(filter._id) !== String(record._id)) return null;
        if (update.$set) Object.assign(record, update.$set);
        return { ...record };
      },
    };

    const result = await resolveFencedLateCompletion({
      CoinReservationModel: MockRaceModel,
      reservationId: "resv-mid-transition",
      userId: "u-rc5",
      action: "ROADMAP_GENERATE",
      sessionId: "s-rc5",
      resourceId: "res-race-mid",
      responseSnapshot: { ok: true, id: "res-race-mid" },
      fencingToken: 1,
      deductCoinsFn: async ({ reservationId: reclaimKey }) => {
        // Race: background refund worker completes refund_pending -> refunded while deductCoinsFn runs
        record.status = "refunded";
        assert.equal(reclaimKey, "resv-mid-transition:reclaim-3");
        return { interviewCoin: 80 };
      },
      requiredCoins: 20,
    });

    assert.equal(result.recovered, true);
    assert.equal(result.mode, "reclaimed");
    assert.equal(dbAttempts, 2, "Must retry once after transient DB persistence error");
    assert.equal(recordedFilters[0].status, undefined, "Reclaim persistence filter must be status-agnostic");
    assert.equal(recordedFilters[0]._id, "resv-db-id-10");
    assert.equal(record.status, "refunded");
    assert.equal(record.reclaimCompleted, true);
    assert.equal(record.reclaimReservationId, "resv-mid-transition:reclaim-3");
    assert.ok(record.reclaimedAt instanceof Date);
    assert.equal(record.resourceId, "res-race-mid");
  });
});
