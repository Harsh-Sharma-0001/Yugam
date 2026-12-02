import { test, describe, after } from "node:test";
import assert from "node:assert/strict";
import redis from "../shared/redis/redis.js";
import {
  createGenerateRoadmapHandler,
  createReconcileStaleRoadmapReservations,
} from "../services/roadmap/controllers/roadmap.controller.js";
import {
  createUploadResumeHandler,
  createGetResumeHandler,
  createDeleteResumeHandler,
  RESUME_CACHE_TTL_SECONDS,
} from "../services/resume/controllers/resume.controller.js";
import {
  CODE_RATE_LIMIT_LUA,
  checkCodeExecutionRateLimit,
  createRunCodeHandler,
} from "../services/interview/controllers/code.controller.js";
import {
  createEnqueueInterviewNotifications,
  createProcessPendingNotifications,
  EMAIL_LEASE_DURATION_MS,
} from "../services/interview/services/email.service.js";
import {
  liveHealthHandler,
  createReadyHealthHandler,
} from "../gateway/controllers/health.controller.js";
import { createRateLimiter } from "../gateway/middleware/rateLimiter.js";
import { createSanitizedErrorHandler } from "../shared/middleware/errorHandler.js";

after(async () => {
  try {
    redis.disconnect();
  } catch {}
});

function createMockRes() {
  const headers = {};
  const result = { statusCode: 200, body: null, headers };
  const res = {
    headersSent: false,
    setHeader(k, v) {
      headers[k.toLowerCase()] = v;
    },
    status(code) {
      result.statusCode = code;
      return this;
    },
    json(payload) {
      result.body = payload;
      return this;
    },
  };
  return { res, result };
}

function createInMemoryReservationModel() {
  const store = [];
  return {
    store,
    async findOne(query) {
      return (
        store.find((r) => {
          if (query.userId && String(r.userId) !== String(query.userId)) return false;
          if (query.feature && r.feature !== query.feature) return false;
          if (query.idempotencyKey && r.idempotencyKey !== query.idempotencyKey) return false;
          if (query.reservationId && r.reservationId !== query.reservationId) return false;
          return true;
        }) || null
      );
    },
    async create(doc) {
      if (doc.idempotencyKey) {
        const dup = store.find(
          (r) =>
            String(r.userId) === String(doc.userId) &&
            r.feature === doc.feature &&
            r.idempotencyKey === doc.idempotencyKey
        );
        if (dup) {
          const err = new Error("Duplicate idempotencyKey");
          err.code = 11000;
          throw err;
        }
      }
      const created = { ...doc, _id: `resv-${store.length + 1}`, createdAt: new Date() };
      store.push(created);
      return created;
    },
    async updateOne(filter, update) {
      const target = store.find((r) => {
        if (filter.reservationId && r.reservationId !== filter.reservationId) return false;
        if (filter._id && r._id !== filter._id) return false;
        if (filter.status && r.status !== filter.status) return false;
        return true;
      });
      if (!target) return { matchedCount: 0, modifiedCount: 0 };
      if (update.$set) Object.assign(target, update.$set);
      return { matchedCount: 1, modifiedCount: 1 };
    },
    find(query) {
      const results = store.filter((r) => {
        if (query.feature && r.feature !== query.feature) return false;
        if (query.status && r.status !== query.status) return false;
        if (query.createdAt?.$lt && !(r.createdAt < query.createdAt.$lt)) return false;
        return true;
      });
      return {
        sort() {
          return this;
        },
        limit(n) {
          return Promise.resolve(results.slice(0, n));
        },
      };
    },
  };
}

describe("1. Request-Level Idempotency, Persistent Reservations & Cache Separation (Issues 11-15)", () => {
  test("Duplicate Idempotency-Key returns cached roadmap without double-charging; different payload returns 409", async () => {
    const CoinReservationModel = createInMemoryReservationModel();
    const RoadmapModel = {
      async create(doc) {
        return { _id: "rm-101", ...doc, createdAt: new Date() };
      },
    };

    let deductCount = 0;
    const handler = createGenerateRoadmapHandler({
      CoinReservationModel,
      RoadmapModel,
      graphInvokeFn: async ({ role }) => ({
        roadmap: {
          title: `${role} Roadmap`,
          targetPackage: "12 LPA",
          duration: "12 Weeks",
          level: "Intermediate",
          modules: [],
        },
      }),
      deductCoinsFn: async () => {
        deductCount++;
        return { success: true, interviewCoin: 130 };
      },
      refundCoinsFn: async () => ({ ok: true, success: true, interviewCoin: 150 }),
      redisClient: {
        get: async () => null,
        set: async () => "OK",
        del: async () => 1,
      },
    });

    // 1. First request succeeds & deducts once
    const { res: res1, result: r1 } = createMockRes();
    await handler(
      {
        headers: { "x-user-id": "user-idemp-1", "idempotency-key": "idem-key-001" },
        body: { role: "Backend Engineer", targetPackage: "12 LPA", useResume: false },
      },
      res1
    );

    assert.equal(r1.statusCode, 201);
    assert.equal(r1.body.success, true);
    assert.equal(deductCount, 1);
    assert.equal(CoinReservationModel.store[0].status, "completed");

    // 2. Duplicate retry with identical payload returns cached snapshot without calling deductCoins
    const { res: res2, result: r2 } = createMockRes();
    await handler(
      {
        headers: { "x-user-id": "user-idemp-1", "idempotency-key": "idem-key-001" },
        body: { role: "Backend Engineer", targetPackage: "12 LPA", useResume: false },
      },
      res2
    );

    assert.equal(r2.statusCode, 200);
    assert.equal(r2.body.data._id, "rm-101");
    assert.equal(deductCount, 1, "Must NOT double-charge coins on identical Idempotency-Key retry");

    // 3. Reuse of same key with different payload returns 409 Conflict
    const { res: res3, result: r3 } = createMockRes();
    await handler(
      {
        headers: { "x-user-id": "user-idemp-1", "idempotency-key": "idem-key-001" },
        body: { role: "Frontend Engineer", targetPackage: "18 LPA", useResume: false },
      },
      res3
    );

    assert.equal(r3.statusCode, 409);
    assert.equal(r3.body.success, false);
    assert.equal(deductCount, 1);
  });

  test("Redis set/del failure after Roadmap.create does NOT refund coins or fail request, and falls back to Resume Service", async () => {
    const CoinReservationModel = createInMemoryReservationModel();
    const RoadmapModel = {
      async create(doc) {
        return { _id: "rm-durable-1", ...doc };
      },
    };

    let deductCount = 0;
    let refundCount = 0;
    let resumeFetchCalled = false;

    const handler = createGenerateRoadmapHandler({
      CoinReservationModel,
      RoadmapModel,
      graphInvokeFn: async ({ useResume, resume }) => {
        assert.equal(useResume, true);
        assert.deepEqual(resume.skills, ["Node.js", "MongoDB"]);
        return {
          roadmap: {
            title: "Backend Mastery",
            targetPackage: "18 LPA",
            duration: "16 Weeks",
            level: "Advanced",
            modules: [],
          },
        };
      },
      deductCoinsFn: async () => {
        deductCount++;
        return { success: true, interviewCoin: 130 };
      },
      refundCoinsFn: async () => {
        refundCount++;
        return { ok: true, success: true, interviewCoin: 150 };
      },
      redisClient: {
        get: async () => null, // Cold cache miss
        set: async () => {
          throw new Error("Redis write timeout");
        },
        del: async () => {
          throw new Error("Redis del failed");
        },
      },
      fetchFn: async (url) => {
        if (String(url).includes("/internal/resume/")) {
          resumeFetchCalled = true;
          return {
            ok: true,
            json: async () => ({ resume: { skills: ["Node.js", "MongoDB"] } }),
          };
        }
        return { ok: false };
      },
    });

    const { res, result } = createMockRes();
    await handler(
      {
        headers: { "x-user-id": "user-roadmap-fallback" },
        body: { role: "Backend Engineer", targetPackage: "18 LPA", useResume: true },
      },
      res
    );

    assert.equal(resumeFetchCalled, true, "Must fall back to authoritative Resume Service on cold Redis cache");
    assert.equal(result.statusCode, 201, "Redis failure after MongoDB save must still return 201 Created");
    assert.equal(result.body.success, true);
    assert.equal(deductCount, 1);
    assert.equal(refundCount, 0, "Must NOT refund coins when Roadmap was already saved in MongoDB");
    assert.equal(CoinReservationModel.store[0].status, "completed");
  });

  test("Stale coin reservation reconciliation completes saved artifacts or refunds orphaned deductions", async () => {
    const oldTime = new Date(Date.now() - 10 * 60 * 1000);
    const CoinReservationModel = createInMemoryReservationModel();
    CoinReservationModel.store.push(
      { _id: "r1", reservationId: "resv-saved", userId: "u1", feature: "ROADMAP_GENERATE", status: "reserved", createdAt: oldTime },
      { _id: "r2", reservationId: "resv-orphan", userId: "u2", feature: "ROADMAP_GENERATE", status: "reserved", createdAt: oldTime }
    );

    const refundedIds = [];
    const reconcile = createReconcileStaleRoadmapReservations({
      CoinReservationModel,
      RoadmapModel: {
        async findOne({ userId }) {
          return userId === "u1" ? { _id: "rm-recovered" } : null;
        },
      },
      refundCoinsFn: async ({ reservationId }) => {
        refundedIds.push(reservationId);
        return { ok: true, success: true, interviewCoin: 150 };
      },
    });

    const summary = await reconcile();
    assert.equal(summary.checked, 2);
    assert.equal(summary.completed, 1);
    assert.equal(summary.refunded, 1);
    assert.equal(CoinReservationModel.store[0].status, "completed");
    assert.equal(CoinReservationModel.store[1].status, "refunded");
    assert.deepEqual(refundedIds, ["resv-orphan"]);
  });

  test("Resume cache sets positive TTL, omits extractedText, and deletes on deleteResume", async () => {
    const cacheStore = new Map();
    const setCalls = [];
    const delCalls = [];
    const mockRedis = {
      get: async (k) => cacheStore.get(k) || null,
      set: async (k, v, exFlag, ttl) => {
        setCalls.push({ k, v, exFlag, ttl });
        cacheStore.set(k, v);
        return "OK";
      },
      del: async (k) => {
        delCalls.push(k);
        cacheStore.delete(k);
        return 1;
      },
    };

    const userId = "507f1f77bcf86cd799439011";
    const ResumeModel = {
      async findOneAndUpdate() {
        return {
          _id: "res-doc-1",
          userId,
          name: "Harsh",
          extractedText: "VERY LONG RAW PDF TEXT THAT SHOULD NOT BE CACHED IN REDIS",
          skills: ["React", "Node.js"],
          targetRole: "Full Stack",
          score: 88,
        };
      },
      async findOne() {
        return {
          _id: "res-doc-1",
          userId,
          name: "Harsh",
          extractedText: "RAW TEXT",
          skills: ["React"],
        };
      },
      async deleteOne() {
        return { deletedCount: 1 };
      },
    };

    const uploadHandler = createUploadResumeHandler({
      CoinReservationModel: createInMemoryReservationModel(),
      ResumeModel,
      deductCoinsFn: async () => ({ interviewCoin: 140 }),
      refundCoinsFn: async () => ({ ok: true, success: true, interviewCoin: 150 }),
      extractTextFn: async () => "Extracted resume text",
      resumeAgentFn: async () => ({ name: "Harsh", skills: ["React", "Node.js"], suggestedRole: "Full Stack" }),
      redisClient: mockRedis,
    });

    const { res: upRes, result: upOut } = createMockRes();
    await uploadHandler(
      {
        headers: { "x-user-id": userId },
        file: { buffer: Buffer.from("%PDF-1.7 mock content"), path: "" },
        body: { targetRole: "Full Stack" },
      },
      upRes
    );

    assert.equal(upOut.statusCode, 200);
    assert.equal(setCalls.length, 1);
    assert.equal(setCalls[0].exFlag, "EX");
    assert.equal(setCalls[0].ttl, RESUME_CACHE_TTL_SECONDS);
    assert.ok(setCalls[0].ttl > 0);
    const cachedObj = JSON.parse(setCalls[0].v);
    assert.equal(cachedObj.extractedText, undefined, "Redis cache must omit bulky extractedText");

    // Get handler also enforces positive TTL on cache miss repopulation
    cacheStore.clear();
    const getHandler = createGetResumeHandler({ ResumeModel, redisClient: mockRedis });
    const { res: getRes } = createMockRes();
    await getHandler({ headers: { "x-user-id": userId } }, getRes);
    assert.equal(setCalls[1].exFlag, "EX");
    assert.equal(setCalls[1].ttl, RESUME_CACHE_TTL_SECONDS);

    // Delete handler evicts Redis key
    const deleteHandler = createDeleteResumeHandler({ ResumeModel, redisClient: mockRedis });
    const { res: delRes, result: delOut } = createMockRes();
    await deleteHandler({ headers: { "x-user-id": userId } }, delRes);
    assert.equal(delOut.statusCode, 200);
    assert.ok(delCalls.includes(`resume:${userId}`));
  });
});

describe("2. Atomic Code Execution Lua Rate Limiter & Timeouts (Issues 07 & 09)", () => {
  test("checkCodeExecutionRateLimit executes atomic Lua script setting TTL on first increment", async () => {
    let count = 0;
    const evalCalls = [];
    const mockRedis = {
      eval: async (script, numKeys, key, windowSec) => {
        evalCalls.push({ script, numKeys, key, windowSec });
        count++;
        return count;
      },
      ttl: async () => 55,
    };

    const first = await checkCodeExecutionRateLimit("user-code-1", mockRedis, 15, 60);
    assert.equal(first.allowed, true);
    assert.equal(first.currentCount, 1);
    assert.equal(evalCalls[0].script, CODE_RATE_LIMIT_LUA);
    assert.equal(evalCalls[0].numKeys, 1);
    assert.equal(evalCalls[0].key, "ratelimit:code:user-code-1");
    assert.equal(evalCalls[0].windowSec, 60);

    // Exhaust 15 limit
    for (let i = 2; i <= 15; i++) {
      const r = await checkCodeExecutionRateLimit("user-code-1", mockRedis, 15, 60);
      assert.equal(r.allowed, true);
    }

    const blocked = await checkCodeExecutionRateLimit("user-code-1", mockRedis, 15, 60);
    assert.equal(blocked.allowed, false);
    assert.equal(blocked.currentCount, 16);
  });

  test("runCode passes AbortSignal timeout and returns 504 on CodeBox timeout", async () => {
    process.env.CODEBOX_AUTH_TOKEN = "cb-token-test";
    let receivedSignal = null;

    const handler = createRunCodeHandler({
      redisClient: {
        eval: async () => 1,
        ttl: async () => 60,
        set: async () => "OK",
      },
      fetchFn: async (_url, opts) => {
        receivedSignal = opts.signal;
        const err = new Error("The operation was aborted due to timeout");
        err.name = "TimeoutError";
        throw err;
      },
    });

    const { res, result } = createMockRes();
    await handler(
      {
        headers: { "x-user-id": "user-cb-1" },
        body: { language: "javascript", source_code: "console.log(1)" },
      },
      res
    );

    assert.ok(receivedSignal, "fetch must include AbortSignal.timeout");
    assert.equal(result.statusCode, 504);
    assert.match(result.body.message, /timed out/i);
  });
});

describe("3. Email Worker Lease Recovery, Skipped Status & Recipient Verification (Issues 16-19)", () => {
  test("Abandoned 'sending' jobs with expired leaseExpiresAt are reclaimed; disabled Brevo marks 'skipped'", async () => {
    const expiredLease = new Date(Date.now() - 60_000);
    const job = {
      _id: "email-job-1",
      institutionId: "INST_1",
      recipientStudentId: "stud-1",
      recipientName: "Harsh",
      recipientEmail: "harsh@gla.ac.in",
      recipientVerified: true,
      notificationType: "INTERVIEW_SCHEDULED",
      payload: { role: "SDE", mode: "live", scheduledAt: new Date() },
      status: "sending",
      attemptCount: 1,
      maxAttempts: 3,
      leaseExpiresAt: expiredLease,
      async save() {
        return this;
      },
    };

    let findQuery = null;
    const MockEmailModel = {
      find(q) {
        findQuery = q;
        return {
          sort() {
            return this;
          },
          limit() {
            return Promise.resolve([job]);
          },
        };
      },
      async findOneAndUpdate(_filter, update) {
        if (update.$set) Object.assign(job, update.$set);
        if (update.$inc) job.attemptCount += update.$inc.attemptCount;
        if (update.$set?.status === "sending") {
          assert.ok(job.leaseExpiresAt instanceof Date);
          assert.ok(job.leaseExpiresAt.getTime() > Date.now());
        }
        return job;
      },
    };

    const worker = createProcessPendingNotifications({
      EmailNotificationModel: MockEmailModel,
      sendViaBrevoFn: async () => ({
        success: true,
        messageId: "MOCK_DISPATCH_BREVO_DISABLED",
        skipped: true,
      }),
    });

    const summary = await worker();
    assert.ok(
      findQuery.$or.some((clause) => clause.status === "sending" && clause.leaseExpiresAt?.$lte),
      "Worker query must target abandoned 'sending' jobs with expired leaseExpiresAt"
    );
    assert.equal(summary.processed, 1);
    assert.equal(summary.skipped, 1);
    assert.equal(summary.succeeded, 0);
    assert.equal(job.status, "skipped", "Disabled/skipped delivery must be marked 'skipped', never 'sent'");
    assert.equal(job.leaseExpiresAt, null, "Lease must be cleared after processing");
    assert.equal(job.attemptCount, 2);
  });

  test("Unverified recipients are not emailed when Auth Service lookup fails, and DB enqueue errors propagate", async () => {
    const storedJobs = [];
    const MockEmailModel = {
      async updateOne(_filter, update) {
        storedJobs.push(update.$setOnInsert);
        return { upsertedCount: 1 };
      },
    };

    let brevoCalled = false;
    const enqueue = createEnqueueInterviewNotifications({
      EmailNotificationModel: MockEmailModel,
      fetchAuthStudentsFn: async () => ({ ok: false, students: [] }), // Auth service unavailable
      processPendingFn: async () => ({ processed: 0 }),
    });

    await enqueue({
      schedules: [
        {
          _id: "sched-unverified-1",
          institutionId: "INST_1",
          studentId: "stud-99",
          studentEmail: "unverified-client-input@evil.com", // MUST NOT BE TRUSTED
          studentName: "Candidate",
          role: "Backend Engineer",
          scheduledAt: new Date(),
        },
      ],
      type: "INTERVIEW_SCHEDULED",
      version: 1,
    });

    assert.equal(storedJobs.length, 1);
    assert.equal(storedJobs[0].recipientVerified, false);
    assert.equal(storedJobs[0].recipientEmail, "", "Must NOT store or trust unverified schedule.studentEmail");
    assert.equal(brevoCalled, false);

    // Outbox DB write error must throw rather than being silently swallowed (Issue 18)
    const failingEnqueue = createEnqueueInterviewNotifications({
      EmailNotificationModel: {
        async updateOne() {
          throw new Error("MongoDB write concern failed");
        },
      },
      fetchAuthStudentsFn: async () => ({
        ok: true,
        students: [{ _id: "stud-1", email: "verified@college.edu", institutionId: "INST_1" }],
      }),
      processPendingFn: async () => {},
    });

    await assert.rejects(
      async () => {
        await failingEnqueue({
          schedules: [{ _id: "sched-err", institutionId: "INST_1", studentId: "stud-1" }],
        });
      },
      /MongoDB write concern failed/
    );
  });
});

describe("4. Gateway Probes, Atomic Rate Limiting & Sanitized Error Handler (Issues 22-24, 30)", () => {
  test("/health/live returns 200 and /health/ready returns 200 when healthy or 503 when Redis/downstream fail", async () => {
    const { res: liveRes, result: liveOut } = createMockRes();
    liveHealthHandler({}, liveRes);
    assert.equal(liveOut.statusCode, 200);
    assert.equal(liveOut.body.probe, "liveness");

    process.env.AUTH_SERVICE_URL = "http://auth:8001";
    delete process.env.RESUME_SERVICE_URL;
    delete process.env.INTERVIEW_SERVICE_URL;
    delete process.env.ROADMAP_SERVICE_URL;
    delete process.env.BILLING_SERVICE_URL;

    // Healthy readiness
    const readyOkHandler = createReadyHealthHandler({
      redisClient: { ping: async () => "PONG" },
      fetchFn: async () => ({ ok: true, status: 200 }),
    });
    const { res: rOkRes, result: rOkOut } = createMockRes();
    await readyOkHandler({}, rOkRes);
    assert.equal(rOkOut.statusCode, 200);
    assert.equal(rOkOut.body.status, "ready");

    // Degraded readiness (Redis fails)
    const readyDownHandler = createReadyHealthHandler({
      redisClient: { ping: async () => { throw new Error("ECONNREFUSED"); } },
      fetchFn: async () => ({ ok: true, status: 200 }),
    });
    const { res: rDownRes, result: rDownOut } = createMockRes();
    await readyDownHandler({}, rDownRes);
    assert.equal(rDownOut.statusCode, 503);
    assert.equal(rDownOut.body.status, "not_ready");
  });

  test("Gateway rate limiter enforces 429 Too Many Requests when limit exceeded", async () => {
    let calls = 0;
    const limiter = createRateLimiter({
      prefix: "login",
      windowSeconds: 60,
      maxRequests: 2,
      redisClient: {
        eval: async () => ++calls,
        ttl: async () => 45,
      },
    });

    const req = { ip: "203.0.113.10", headers: {} };
    let nextCount = 0;

    // Request 1 & 2 allowed
    const { res: res1 } = createMockRes();
    await limiter(req, res1, () => { nextCount++; });
    const { res: res2 } = createMockRes();
    await limiter(req, res2, () => { nextCount++; });
    assert.equal(nextCount, 2);

    // Request 3 blocked with 429
    const { res: res3, result: r3 } = createMockRes();
    await limiter(req, res3, () => { nextCount++; });
    assert.equal(nextCount, 2);
    assert.equal(r3.statusCode, 429);
    assert.equal(r3.headers["retry-after"], "45");
  });

  test("Sanitized error handler hides internal stack/DB errors in production", () => {
    const prevEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = "production";
    try {
      const handler = createSanitizedErrorHandler("test-service");
      const { res, result } = createMockRes();
      handler(
        new Error("MongoServerError: E11000 duplicate key on mongodb+srv://secret:pass@cluster"),
        { method: "POST", originalUrl: "/test" },
        res,
        () => {}
      );
      assert.equal(result.statusCode, 500);
      assert.equal(result.body.message, "Internal server error");
      assert.ok(!JSON.stringify(result.body).includes("mongodb+srv"));
    } finally {
      process.env.NODE_ENV = prevEnv;
    }
  });
});
