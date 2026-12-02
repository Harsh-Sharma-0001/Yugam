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
});
