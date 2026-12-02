import test, { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import crypto from "crypto";

import { validateProductionEnvironment } from "../scripts/verify-prod-env.js";
import {
  createVerifyPaymentHandler,
  createRazorpayWebhookHandler,
} from "../services/billing/controllers/billing.controller.js";
import { refundCoins } from "../shared/coinClient.js";
import {
  createStartInterviewHandler,
  createReconcileStaleInterviewReservations,
} from "../services/interview/controllers/interview.controller.js";
import {
  createGenerateRoadmapHandler,
  createReconcileStaleRoadmapReservations,
} from "../services/roadmap/controllers/roadmap.controller.js";
import { revokeAllUserSessions } from "../services/auth/controllers/auth.controller.js";
import { checkUserSuspended } from "../gateway/middleware/isAuth.js";
import redis, {
  USER_SESSIONS_KEY_PREFIX,
  LEGACY_USER_SESSIONS_KEY_PREFIX,
  USER_SUSPENDED_KEY_PREFIX,
} from "../shared/redis/redis.js";

after(() => {
  try {
    redis.disconnect();
  } catch {
    // ignore
  }
});
import {
  buildIceServers,
  createGetLiveIceServersHandler,
} from "../services/interview/controllers/liveInterview.controller.js";
import { createEnqueueInterviewNotifications } from "../services/interview/services/email.service.js";
import {
  createSessionRevocationHandler,
  verifyActiveSessionAndRoom,
  executeGuardedWorkspaceFlush,
} from "../services/interview/socket/liveRoom.socket.js";
import { evaluateDomainScores } from "../services/interview/utils/domainClassifier.js";
import { generateCsvString, sanitizeFormula } from "../services/interview/utils/exportSanitizer.js";

function createMockRes() {
  const res = {
    statusCode: 200,
    body: null,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(payload) {
      this.body = payload;
      return this;
    },
  };
  return res;
}

const buildSyntheticMongoUri = (dbName) =>
  [
    "mongodb+srv://",
    "synthetic_fixture_user",
    ":",
    "synthetic_fixture_pass",
    "@",
    `cluster0.${dbName}.fixture.invalid`,
    `/${dbName}?retryWrites=true`,
  ].join("");

function buildValidProdEnv(overrides = {}) {
  return {
    NODE_ENV: "production",
    REQUIRE_MONGO_TRANSACTIONS: "true",
    INTERNAL_SERVICE_SECRET: "synthetic_internal_secret_9f8e7d6c5b4a3210",
    GATEWAY_INTERNAL_SECRET: "synthetic_gateway_secret_1a2b3c4d5e6f",
    FIREBASE_SERVICE_ACCOUNT_JSON: JSON.stringify({
      type: "service_account",
      project_id: "yugam-fixture-invalid",
      private_key: "synthetic-pem-fixture-key-material-only-for-json-shape",
    }),
    MONGODB_URL_AUTH: buildSyntheticMongoUri("yugam_auth"),
    MONGODB_URL_RESUME: buildSyntheticMongoUri("yugam_resume"),
    MONGODB_URL_INTERVIEW: buildSyntheticMongoUri("yugam_interview"),
    MONGODB_URL_ROADMAP: buildSyntheticMongoUri("yugam_roadmap"),
    MONGODB_URL_BILLING: buildSyntheticMongoUri("yugam_billing"),
    REDIS_URL: "rediss://default:SyntheticRedisPass123!@redis.fixture.invalid:6379",
    REDIS_PASSWORD: "SyntheticRedisPass123!",
    GROQ_API_KEY: "synthetic_groq_fixture_token_998877665544",
    YOUTUBE_API_KEY: "synthetic_youtube_fixture_token_123456",
    RAZORPAY_KEY_ID: ["rzp", "live", "synthetic_fixture_123"].join("_"),
    RAZORPAY_KEY_SECRET: "synthetic_rzp_secret_fixture_99887766",
    RAZORPAY_WEBHOOK_SECRET: "synthetic_webhook_secret_fixture_554433",
    EMAIL_NOTIFICATIONS_ENABLED: "true",
    EMAIL_FROM_NAME: "Yugam",
    EMAIL_FROM_ADDRESS: "harsh@harshsharma.org",
    EMAIL_REPLY_TO: "harsh@harshsharma.org",
    EMAIL_TIMEZONE: "Asia/Kolkata",
    SMTP_HOST: "mail.fixture.invalid",
    SMTP_PORT: "587",
    SMTP_SECURE: "false",
    SMTP_USER: "harsh@harshsharma.org",
    SMTP_PASS: "synthetic_smtp_mailbox_pass_1234",
    SMTP_REQUIRE_TLS: "true",
    FRONTEND_URL: "https://app.yugam.io",
    CODEBOX_URL: "https://codebox.yugam.io",
    CODEBOX_AUTH_TOKEN: "synthetic_codebox_token_123456",
    TURN_URLS: "turn:turn.fixture.invalid:3478,turns:turn.fixture.invalid:5349",
    TURN_STATIC_SECRET: "synthetic_turn_hmac_secret_987654",
    ...overrides,
  };
}

describe("Production Smoke & Concurrency E2E Suite", () => {
  describe("1. Pre-Flight Environment Validator (verify-prod-env)", () => {
    it("accepts complete valid Yugam Compose production config without mutating input", () => {
      const env = buildValidProdEnv();
      const snapshot = { ...env };
      const result = validateProductionEnvironment(env);

      assert.equal(result.ok, true, `Unexpected errors: ${result.errors.join("; ")}`);
      assert.deepEqual(result.errors, []);
      assert.deepEqual(env, snapshot);
    });

    it("accepts implicit TLS port 465 and disabled EMAIL_NOTIFICATIONS_ENABLED=false with warning", () => {
      const tls465Env = buildValidProdEnv({
        SMTP_PORT: "465",
        SMTP_SECURE: "true",
      });
      const tls465Result = validateProductionEnvironment(tls465Env);
      assert.equal(tls465Result.ok, true, `Unexpected errors: ${tls465Result.errors.join("; ")}`);

      const disabledEmailEnv = buildValidProdEnv({
        EMAIL_NOTIFICATIONS_ENABLED: "false",
        SMTP_HOST: "",
        SMTP_PORT: "",
        SMTP_SECURE: "",
        SMTP_USER: "",
        SMTP_PASS: "",
      });
      const disabledResult = validateProductionEnvironment(disabledEmailEnv);
      assert.equal(disabledResult.ok, true, `Unexpected errors: ${disabledResult.errors.join("; ")}`);
      assert.ok(disabledResult.warnings.some((w) => /EMAIL_NOTIFICATIONS_ENABLED/i.test(w)));
    });

    it("accepts base64 FIREBASE_SERVICE_ACCOUNT_BASE64 and rejects Compose mismatches (MONGO_URI-only, JWT-only, missing REDIS_PASSWORD, multi-origin FRONTEND_URL, missing CODEBOX_AUTH_TOKEN)", () => {
      const encodedFirebase = Buffer.from(
        JSON.stringify({
          type: "service_account",
          project_id: "yugam-fixture-invalid",
          private_key: "synthetic-pem-fixture-key-material-only-for-json-shape",
        }),
        "utf8"
      ).toString("base64");

      const validBase64Env = buildValidProdEnv({
        FIREBASE_SERVICE_ACCOUNT_JSON: "",
        FIREBASE_SERVICE_ACCOUNT_BASE64: encodedFirebase,
      });
      assert.equal(validateProductionEnvironment(validBase64Env).ok, true);

      const mismatchEnv = buildValidProdEnv({
        MONGO_URI: buildSyntheticMongoUri("yugam_single"),
        MONGODB_URL_AUTH: "",
        MONGODB_URL_RESUME: "",
        MONGODB_URL_INTERVIEW: "",
        MONGODB_URL_ROADMAP: "",
        MONGODB_URL_BILLING: "",
        JWT_SECRET: "synthetic_jwt_signing_key_32chars_min",
        FIREBASE_SERVICE_ACCOUNT_JSON: "",
        FIREBASE_SERVICE_ACCOUNT_BASE64: "",
        REDIS_PASSWORD: "",
        FRONTEND_URL: "https://app.yugam.io,https://admin.yugam.io",
        CODEBOX_AUTH_TOKEN: "",
      });

      const res = validateProductionEnvironment(mismatchEnv);
      assert.equal(res.ok, false);
      const joined = res.errors.join("\n");
      assert.match(joined, /MONGODB_URL_AUTH/);
      assert.match(joined, /MONGODB_URL_BILLING/);
      assert.match(joined, /Firebase Admin/i);
      assert.match(joined, /REDIS_PASSWORD/);
      assert.match(joined, /FRONTEND_URL/);
      assert.match(joined, /CODEBOX_AUTH_TOKEN/);
    });

    it("rejects test keys, defaults, http FRONTEND_URL, localhost Codebox, invalid Firebase JSON, missing transactions & insecure SMTP config", () => {
      const secretToken = "yugam-internal-service-secret-key-2026";
      const smtpSecret = "weak1";
      const result = validateProductionEnvironment({
        NODE_ENV: "development",
        REQUIRE_MONGO_TRANSACTIONS: "false",
        INTERNAL_SERVICE_SECRET: secretToken,
        GATEWAY_INTERNAL_SECRET: "changeme",
        FIREBASE_SERVICE_ACCOUNT_JSON: '{"project_id":"only-id"}',
        MONGODB_URL_AUTH: "mongodb://localhost:27017/yugam_auth",
        REDIS_URL: "redis://redis:6379",
        REDIS_PASSWORD: "",
        GROQ_API_KEY: "placeholder",
        RAZORPAY_KEY_ID: "rzp_test_1234567890",
        RAZORPAY_KEY_SECRET: "placeholder",
        RAZORPAY_WEBHOOK_SECRET: "",
        EMAIL_NOTIFICATIONS_ENABLED: "true",
        EMAIL_FROM_NAME: "WrongSender",
        EMAIL_FROM_ADDRESS: "spoofed@example.com",
        EMAIL_REPLY_TO: "reply@example.com",
        SMTP_HOST: "localhost",
        SMTP_PORT: "25",
        SMTP_SECURE: "maybe",
        SMTP_REQUIRE_TLS: "false",
        SMTP_USER: "placeholder",
        SMTP_PASS: smtpSecret,
        FRONTEND_URL: "http://app.yugam.io",
        CODEBOX_URL: "http://host.docker.internal:3000",
        CODEBOX_AUTH_TOKEN: "",
        TURN_URLS: "turn:turn.fixture.invalid:3478",
        TURN_STATIC_SECRET: "short",
      });

      assert.equal(result.ok, false);
      const joined = result.errors.join("\n");
      assert.match(joined, /NODE_ENV/);
      assert.match(joined, /REQUIRE_MONGO_TRANSACTIONS/);
      assert.match(joined, /INTERNAL_SERVICE_SECRET/);
      assert.match(joined, /GATEWAY_INTERNAL_SECRET/);
      assert.match(joined, /Firebase Admin/i);
      assert.match(joined, /MONGODB_URL_AUTH/);
      assert.match(joined, /MONGODB_URL_RESUME/);
      assert.match(joined, /REDIS_PASSWORD/);
      assert.match(joined, /GROQ_API_KEY/);
      assert.match(joined, /RAZORPAY_KEY_ID/);
      assert.match(joined, /RAZORPAY_KEY_SECRET/);
      assert.match(joined, /RAZORPAY_WEBHOOK_SECRET/);
      assert.match(joined, /SMTP_HOST/);
      assert.match(joined, /SMTP_PORT/);
      assert.match(joined, /SMTP_SECURE/);
      assert.match(joined, /SMTP_REQUIRE_TLS/);
      assert.match(joined, /SMTP_USER/);
      assert.match(joined, /SMTP_PASS/);
      assert.match(joined, /EMAIL_FROM_ADDRESS/);
      assert.match(joined, /EMAIL_REPLY_TO/);
      assert.match(joined, /EMAIL_FROM_NAME/);
      assert.match(joined, /FRONTEND_URL/);
      assert.match(joined, /CODEBOX_URL/);
      assert.match(joined, /CODEBOX_AUTH_TOKEN/);
      assert.match(joined, /TURN_STATIC_SECRET/);

      // Security check: never echo raw secret values in error output
      assert.equal(joined.includes(secretToken), false);
      assert.equal(joined.includes(smtpSecret), false);
    });
  });

  describe("2. Multi-Tenant Institutional Isolation Across Services", () => {
    it("isolates live ICE server access and email notification enrollment strictly per institutionId", async () => {
      const liveDoc = {
        _id: "live-inst-a-1",
        institutionId: "INST_ALPHA",
        studentId: "stu-a1",
        trainerId: "trn-a1",
      };

      const getIceHandler = createGetLiveIceServersHandler({
        LiveInterviewModel: {
          findById: async (id) => (id === liveDoc._id ? liveDoc : null),
          findOne: async () => null,
        },
        ScheduledInterviewModel: { findById: async () => null },
      });

      // Same institution student succeeds
      const okReq = {
        params: { liveId: liveDoc._id },
        headers: {
          "x-user-id": "stu-a1",
          "x-user-role": "student",
          "x-institution-id": "INST_ALPHA",
        },
      };
      const okRes = createMockRes();
      await getIceHandler(okReq, okRes);
      assert.equal(okRes.statusCode, 200);
      assert.equal(okRes.body.success, true);
      assert.ok(Array.isArray(okRes.body.iceServers) && okRes.body.iceServers.length >= 1);

      // Foreign institution admin/trainer denied with 403
      const crossReq = {
        params: { liveId: liveDoc._id },
        headers: {
          "x-user-id": "admin-b1",
          "x-user-role": "admin",
          "x-institution-id": "INST_BETA",
        },
      };
      const crossRes = createMockRes();
      await getIceHandler(crossReq, crossRes);
      assert.equal(crossRes.statusCode, 403);
      assert.match(crossRes.body.message, /Cross-institution access denied/i);

      // Email outbox enqueue refuses student belonging to INST_BETA under INST_ALPHA schedule
      const insertedDocs = [];
      const enqueueFn = createEnqueueInterviewNotifications({
        EmailNotificationModel: {
          updateOne: async (_filter, update) => {
            insertedDocs.push(update.$setOnInsert);
            return { upsertedCount: 1 };
          },
        },
        fetchAuthStudentsFn: async () => ({
          ok: true,
          students: [
            {
              _id: "stu-a1",
              institutionId: "INST_ALPHA",
              email: "alice@alpha.edu",
              name: "Alice",
            },
            {
              _id: "stu-rogue",
              institutionId: "INST_BETA",
              email: "rogue@beta.edu",
              name: "Rogue",
            },
          ],
        }),
        processPendingFn: async () => ({ processed: 0 }),
      });

      await enqueueFn({
        type: "INTERVIEW_SCHEDULED",
        schedules: [
          {
            _id: "sched-a1",
            institutionId: "INST_ALPHA",
            studentId: "stu-a1",
            scheduledAt: new Date().toISOString(),
          },
          {
            _id: "sched-cross",
            institutionId: "INST_ALPHA",
            studentId: "stu-rogue",
            scheduledAt: new Date().toISOString(),
          },
        ],
      });

      assert.equal(insertedDocs.length, 2);
      const alphaNotice = insertedDocs.find((d) => d.recipientStudentId === "stu-a1");
      const crossNotice = insertedDocs.find((d) => d.recipientStudentId === "stu-rogue");
      assert.equal(alphaNotice.recipientVerified, true);
      assert.equal(alphaNotice.recipientEmail, "alice@alpha.edu");
      assert.equal(alphaNotice.institutionId, "INST_ALPHA");
      assert.equal(crossNotice.recipientVerified, false);
      assert.equal(crossNotice.recipientEmail, "");
    });
  });

  describe("3. Financial Integrity & Fenced Reservation Concurrency Lifecycle", () => {
    it("verifies Razorpay payment capture and prevents double coin credit on replay", async () => {
      const prevSecret = process.env.RAZORPAY_KEY_SECRET;
      process.env.RAZORPAY_KEY_SECRET = "rzp_test_smoke_secret_123456";

      try {
        const orderStore = {
          _id: "bill-1",
          userId: "user-fin-1",
          amount: 199,
          interviewCoins: 100,
          razorpayOrderId: "order_smoke_001",
          status: "created",
        };
        const creditCalls = [];
        const signature = crypto
          .createHmac("sha256", process.env.RAZORPAY_KEY_SECRET)
          .update(`${orderStore.razorpayOrderId}|pay_smoke_001`)
          .digest("hex");

        const MockBillingModel = {
          findOne: async ({ razorpayOrderId, userId }) =>
            razorpayOrderId === orderStore.razorpayOrderId && userId === orderStore.userId
              ? { ...orderStore }
              : null,
          findById: async (id) => (id === orderStore._id ? { ...orderStore } : null),
          findOneAndUpdate: async (filter, update) => {
            if (filter._id !== orderStore._id) return null;
            if (filter.status && orderStore.status !== filter.status) {
              if (!filter.$or) return null;
            }
            if (filter.$or) {
              const matched = filter.$or.some((cond) => cond.status === orderStore.status);
              if (!matched) return null;
            }
            if (update.$set) Object.assign(orderStore, update.$set);
            if (update.$unset) {
              for (const k of Object.keys(update.$unset)) delete orderStore[k];
            }
            return { ...orderStore };
          },
        };

        const verifyHandler = createVerifyPaymentHandler({
          BillingModel: MockBillingModel,
          razorpayClient: {
            payments: {
              fetch: async (pid) => ({
                id: pid,
                order_id: orderStore.razorpayOrderId,
                amount: 19900,
                currency: "INR",
                status: "captured",
              }),
            },
          },
          fetchFn: async (_url, opts) => {
            creditCalls.push(JSON.parse(opts.body));
            return {
              ok: true,
              status: 200,
              json: async () => ({ success: true, interviewCoin: 100 }),
            };
          },
        });

        const req = {
          headers: { "x-user-id": "user-fin-1", "x-session-id": "sess-1" },
          body: {
            razorpay_order_id: orderStore.razorpayOrderId,
            razorpay_payment_id: "pay_smoke_001",
            razorpay_signature: signature,
          },
        };

        const res1 = createMockRes();
        await verifyHandler(req, res1);
        assert.equal(res1.statusCode, 200);
        assert.equal(res1.body.success, true);
        assert.equal(orderStore.status, "paid");
        assert.equal(creditCalls.length, 1);

        // Concurrent/duplicate verify replay must remain idempotent and NOT credit twice
        const res2 = createMockRes();
        await verifyHandler(req, res2);
        assert.equal(res2.statusCode, 200);
        assert.equal(res2.body.success, true);
        assert.equal(creditCalls.length, 1);
      } finally {
        if (prevSecret === undefined) delete process.env.RAZORPAY_KEY_SECRET;
        else process.env.RAZORPAY_KEY_SECRET = prevSecret;
      }
    });

    it("refunds coins safely on AI failure and enforces fencing token against double refund after reconciliation", async () => {
      const reservations = new Map();
      const refundCalls = [];

      const makeMockReservationModel = () => ({
        create: async (doc) => {
          const rec = {
            ...doc,
            _id: `resv-${reservations.size + 1}`,
            createdAt: new Date(Date.now() - 10 * 60_000),
          };
          reservations.set(rec.reservationId, rec);
          return rec;
        },
        findOne: async (query) => {
          if (query.reservationId) return reservations.get(query.reservationId) || null;
          for (const rec of reservations.values()) {
            if (
              rec.userId === query.userId &&
              rec.feature === query.feature &&
              rec.idempotencyKey === query.idempotencyKey
            ) {
              return rec;
            }
          }
          return null;
        },
        find: (query) => {
          const matched = Array.from(reservations.values()).filter(
            (r) => r.feature === query.feature && r.status === query.status
          );
          return {
            sort: () => ({
              limit: async () => matched,
            }),
          };
        },
        updateOne: async (filter, update) => {
          const rec =
            (filter.reservationId && reservations.get(filter.reservationId)) ||
            Array.from(reservations.values()).find((r) => r._id === filter._id);
          if (!rec) return { modifiedCount: 0 };
          if (filter.status && rec.status !== filter.status) return { modifiedCount: 0 };
          if (update.$set) Object.assign(rec, update.$set);
          return { modifiedCount: 1 };
        },
        findOneAndUpdate: async (filter, update) => {
          const rec =
            (filter.reservationId && reservations.get(filter.reservationId)) ||
            Array.from(reservations.values()).find((r) => r._id === filter._id);
          if (!rec) return null;
          if (filter.status && rec.status !== filter.status) return null;
          if (
            filter.fencingToken !== undefined &&
            Number(rec.fencingToken) !== Number(filter.fencingToken)
          ) {
            return null;
          }
          if (update.$set) Object.assign(rec, update.$set);
          if (update.$inc?.fencingToken) rec.fencingToken += update.$inc.fencingToken;
          return { ...rec };
        },
      });

      const MockResvModel = makeMockReservationModel();
      const MockRoadmapModel = {
        findOne: async () => null,
        create: async (doc) => ({ _id: "rm-1", ...doc }),
      };

      // Case A: LLM crashes -> reservation fails/refunds cleanly once
      const failingHandler = createGenerateRoadmapHandler({
        CoinReservationModel: MockResvModel,
        RoadmapModel: MockRoadmapModel,
        deductCoinsFn: async () => ({ interviewCoin: 80 }),
        refundCoinsFn: async (args) => {
          refundCalls.push(args);
          return { ok: true, success: true, interviewCoin: 100 };
        },
        graphInvokeFn: async () => {
          throw new Error("Groq upstream unavailable");
        },
        redisClient: { get: async () => null, set: async () => "OK" },
      });

      const errRes = createMockRes();
      await failingHandler(
        {
          headers: { "x-user-id": "user-rm-1", "idempotency-key": "idem-fail-1" },
          body: { role: "Backend Engineer", targetPackage: "20 LPA", useResume: false },
        },
        errRes
      );
      assert.equal(errRes.statusCode, 500);
      assert.equal(refundCalls.length, 1);

      // Case B: Orphaned expired reservation reconciled -> fencing token increments, blocking stale completion
      const expiredResv = await MockResvModel.create({
        userId: "user-rm-2",
        feature: "ROADMAP_GENERATE",
        reservationId: "resv-expired-1",
        amount: 20,
        status: "reserved",
        fencingToken: 1,
        leaseExpiresAt: new Date(Date.now() - 60_000),
      });

      const reconcileFn = createReconcileStaleRoadmapReservations({
        CoinReservationModel: MockResvModel,
        RoadmapModel: MockRoadmapModel,
        refundCoinsFn: async (args) => {
          refundCalls.push(args);
          return { ok: true, success: true, interviewCoin: 100 };
        },
      });

      const summary = await reconcileFn();
      assert.equal(summary.refunded, 1);
      assert.equal(expiredResv.status, "refunded");
      assert.equal(expiredResv.fencingToken, 2);

      // Attempting a stale completion using fencingToken=1 MUST fail atomically
      const staleComplete = await MockResvModel.findOneAndUpdate(
        { reservationId: "resv-expired-1", status: "reserved", fencingToken: 1 },
        { $set: { status: "completed" }, $inc: { fencingToken: 1 } }
      );
      assert.equal(staleComplete, null);
    });
  });

  describe("4. Live Studio E2E: Ephemeral TURN, Flush Guard, Domain Scores, Room Lock & Export", () => {
    it("enforces TURN TTL credentials, guarded Redis flush, domain scoring, terminal room lock & CWE-1236 export", async () => {
      const prevTurnUrls = process.env.TURN_URLS;
      const prevTurnSecret = process.env.TURN_STATIC_SECRET;
      process.env.TURN_URLS = "turn:turn.yugam.io:3478";
      process.env.TURN_STATIC_SECRET = "prod_turn_hmac_secret_abc";

      try {
        // 1. Ephemeral TURN credential format
        const servers = buildIceServers({ userId: "stu-live-1", ttlSeconds: 3600 });
        const turnServer = servers.find((s) => String(s.urls).startsWith("turn:"));
        assert.ok(turnServer);
        assert.match(turnServer.username, /^\d+:stu-live-1$/);
        assert.ok(turnServer.credential && turnServer.credential.length > 10);

        // 2. Multi-replica guarded workspace flush skips superseded sequence numbers
        const kv = new Map([["workspace:flush:seq:room-1:q0", "5"]]);
        const mockRedis = {
          status: "ready",
          get: async (k) => kv.get(k) ?? null,
          set: async (k, v, _px, _ms, mode) => {
            if (mode === "NX" && kv.has(k)) return null;
            kv.set(k, v);
            return "OK";
          },
          del: async (k) => {
            kv.delete(k);
            return 1;
          },
        };

        let flushed = false;
        const skippedResult = await executeGuardedWorkspaceFlush({
          lockKey: "workspace:flush:room-1",
          seqKey: "workspace:flush:seq:room-1:q0",
          queuedSeq: 4,
          redisClient: mockRedis,
          updateFn: async () => {
            flushed = true;
          },
        });
        assert.equal(skippedResult.skipped, true);
        assert.equal(skippedResult.reason, "superseded_by_newer_mutation");
        assert.equal(flushed, false);

        const activeResult = await executeGuardedWorkspaceFlush({
          lockKey: "workspace:flush:room-1",
          seqKey: "workspace:flush:seq:room-1:q0",
          queuedSeq: 5,
          redisClient: mockRedis,
          updateFn: async () => {
            flushed = true;
          },
        });
        assert.equal(activeResult.skipped, false);
        assert.equal(flushed, true);
        assert.equal(kv.has("workspace:flush:room-1"), false);

        // 3. Domain scoring classification
        const domainScores = evaluateDomainScores({
          type: "technical",
          overallScore: 84,
          questions: [
            { questionText: "Solve dynamic programming knapsack algorithm", score: 90 },
            { questionText: "Design distributed Redis caching microservice architecture", score: 85 },
            { questionText: "Tell me about a time you handled conflict with STAR method", score: 78 },
          ],
          evaluation: {
            criteria: { correctness: 88, efficiency: 86, clarity: 80, communication: 78, problemSolving: 90 },
          },
        });
        assert.ok(domainScores.dsa >= 80);
        assert.ok(domainScores.technical >= 80);
        assert.ok(domainScores.communication >= 75);

        // 4. Room termination lock blocks socket mutations once completed
        const emitted = [];
        const socket = {
          sessionId: "sess-live-1",
          data: { userId: "stu-live-1", liveId: "live-room-1" },
          emit: (evt, data) => emitted.push({ evt, data }),
          disconnect: () => {},
        };

        const check = await verifyActiveSessionAndRoom(socket, {
          redisClient: {
            status: "ready",
            get: async (k) =>
              k === "session:sess-live-1"
                ? JSON.stringify({ userId: "stu-live-1", accountStatus: "active" })
                : null,
          },
          LiveInterviewModel: {
            findById: () => ({
              select: async () => ({ status: "completed", questions: [] }),
            }),
          },
        });

        assert.equal(check.valid, false);
        assert.equal(emitted[0].evt, "workspace:error");
        assert.match(emitted[0].data.message, /already completed/i);

        // 5. CWE-1236 formula-safe CSV export
        assert.equal(sanitizeFormula("=CMD|' /C calc'!A0"), "'=CMD|' /C calc'!A0");
        assert.equal(sanitizeFormula("\t=1+1"), "'\t=1+1");
        const csv = generateCsvString([
          ["Name", "FormulaTest"],
          ["Alice", "=SUM(A1:A2)"],
        ]);
        assert.ok(csv.startsWith("\uFEFF"));
        assert.ok(csv.includes("'=SUM(A1:A2)"));
      } finally {
        if (prevTurnUrls === undefined) delete process.env.TURN_URLS;
        else process.env.TURN_URLS = prevTurnUrls;
        if (prevTurnSecret === undefined) delete process.env.TURN_STATIC_SECRET;
        else process.env.TURN_STATIC_SECRET = prevTurnSecret;
      }
    });
  });

  describe("5. User Suspension & Session Revocation Propagation", () => {
    it("propagates suspension from Auth revocation through Gateway isAuth and active Socket.IO rooms", async () => {
      const uid = "user-susp-42";
      const store = new Map();
      const sets = new Map([
        [`${USER_SESSIONS_KEY_PREFIX}${uid}`, new Set(["sid-canon-1"])],
        [`${LEGACY_USER_SESSIONS_KEY_PREFIX}${uid}`, new Set(["sid-legacy-2"])],
      ]);
      store.set("session:sid-canon-1", JSON.stringify({ userId: uid, role: "student" }));
      store.set("session:sid-legacy-2", JSON.stringify({ userId: uid, role: "student" }));
      store.set(`resume:${uid}`, '{"cached":true}');
      const published = [];

      const mockRedis = {
        status: "ready",
        smembers: async (key) => Array.from(sets.get(key) || []),
        get: async (key) => store.get(key) ?? null,
        set: async (key, val) => {
          store.set(key, val);
          return "OK";
        },
        del: async (...keys) => {
          let count = 0;
          for (const k of keys) {
            if (store.delete(k)) count++;
            if (sets.delete(k)) count++;
          }
          return count;
        },
        publish: async (channel, payload) => {
          published.push({ channel, payload: JSON.parse(payload) });
          return 1;
        },
      };

      // 1. Mark user suspended & revoke all canonical + legacy sessions
      await mockRedis.set(`${USER_SUSPENDED_KEY_PREFIX}${uid}`, "1");
      const revokedCount = await revokeAllUserSessions(uid, "ACCOUNT_SUSPENDED", mockRedis);
      assert.equal(revokedCount, 2);
      assert.equal(store.has("session:sid-canon-1"), false);
      assert.equal(store.has("session:sid-legacy-2"), false);
      assert.equal(sets.has(`${USER_SESSIONS_KEY_PREFIX}${uid}`), false);
      assert.equal(sets.has(`${LEGACY_USER_SESSIONS_KEY_PREFIX}${uid}`), false);
      assert.equal(published.length, 1);
      assert.equal(published[0].channel, "auth:session-revoked");

      // 2. Gateway checkUserSuspended catches live suspension flag even for stale/cached user payload
      const isSuspended = await checkUserSuspended({ userId: uid, accountStatus: "active" }, mockRedis);
      assert.equal(isSuspended, true);

      // 3. Socket.IO revocation pub/sub handler disconnects active user sockets immediately
      const socketEvents = [];
      let disconnected = false;
      const targetSock = {
        user: { userId: uid },
        emit: (evt, data) => socketEvents.push({ evt, data }),
        disconnect: () => {
          disconnected = true;
        },
      };
      const otherSock = {
        user: { userId: "other-active-user" },
        emit: () => {},
        disconnect: () => {
          throw new Error("Should not disconnect unrelated user");
        },
      };

      const handler = createSessionRevocationHandler({
        sockets: {
          sockets: new Map([
            ["s1", targetSock],
            ["s2", otherSock],
          ]),
        },
      });

      const count = await handler(JSON.stringify(published[0].payload));
      assert.equal(count, 1);
      assert.equal(disconnected, true);
      assert.equal(socketEvents[0].evt, "auth:revoked");
      assert.equal(socketEvents[0].data.reason, "ACCOUNT_SUSPENDED");
    });
  });

  describe("6. Batch A Hardening: Durable refund_pending & Expired Webhook Recovery", () => {
    it("refundCoins returns null on non-2xx/failed Auth responses and reconciler retries refund_pending until Auth returns 200", async () => {
      // 1. Direct coinClient HTTP check
      const failed500 = await refundCoins({
        userId: "u-refund-1",
        action: "ROADMAP_GENERATE",
        reservationId: "resv-http-500",
        fetchFn: async () => ({
          ok: false,
          status: 500,
          json: async () => ({ message: "Auth DB timeout" }),
        }),
      });
      assert.equal(failed500, null);

      const failedLogical = await refundCoins({
        userId: "u-refund-1",
        action: "ROADMAP_GENERATE",
        reservationId: "resv-logical-fail",
        fetchFn: async () => ({
          ok: true,
          status: 200,
          json: async () => ({ success: false, message: "Idempotency mismatch" }),
        }),
      });
      assert.equal(failedLogical, null);

      // 2. Controller keeps status = "refund_pending" when refund fails; reconciler retries it later
      const records = new Map();
      const makeAtomicModel = () => ({
        async create(doc) {
          const r = { ...doc, _id: `r-${records.size + 1}`, createdAt: new Date() };
          records.set(r.reservationId, r);
          return r;
        },
        async findOne(q) {
          if (q.reservationId) return records.get(q.reservationId) || null;
          return null;
        },
        async updateOne(filter, update) {
          const rec =
            (filter.reservationId && records.get(filter.reservationId)) ||
            Array.from(records.values()).find((r) => r._id === filter._id);
          if (!rec) return { matchedCount: 0, modifiedCount: 0 };
          if (filter.status && rec.status !== filter.status) return { matchedCount: 0, modifiedCount: 0 };
          if (update.$set) Object.assign(rec, update.$set);
          if (update.$inc) {
            for (const [k, v] of Object.entries(update.$inc)) rec[k] = (rec[k] || 0) + v;
          }
          return { matchedCount: 1, modifiedCount: 1 };
        },
        async findOneAndUpdate(filter, update) {
          const rec =
            (filter.reservationId && records.get(filter.reservationId)) ||
            Array.from(records.values()).find((r) => r._id === filter._id);
          if (!rec) return null;
          if (filter.status && rec.status !== filter.status) return null;
          if (filter.fencingToken !== undefined && Number(rec.fencingToken) !== Number(filter.fencingToken)) {
            return null;
          }
          if (update.$set) Object.assign(rec, update.$set);
          if (update.$inc) {
            for (const [k, v] of Object.entries(update.$inc)) rec[k] = (rec[k] || 0) + v;
          }
          return { ...rec };
        },
        find(query) {
          const matched = Array.from(records.values()).filter(
            (r) => r.feature === query.feature && r.status === query.status
          );
          return {
            sort() {
              return this;
            },
            limit: async () => matched,
          };
        },
      });

      const MockModel = makeAtomicModel();
      let authUp = false;
      const flakyRefundFn = async (args) =>
        refundCoins({
          ...args,
          fetchFn: async () =>
            authUp
              ? { ok: true, status: 200, json: async () => ({ success: true, interviewCoin: 120 }) }
              : { ok: false, status: 503, json: async () => ({ message: "Auth unavailable" }) },
        });

      const startHandler = createStartInterviewHandler({
        CoinReservationModel: MockModel,
        InterviewModel: { findOne: async () => null, create: async (d) => d },
        deductCoinsFn: async () => ({ interviewCoin: 70 }),
        refundCoinsFn: flakyRefundFn,
        graphInvokeFn: async () => {
          throw new Error("Groq 504 timeout");
        },
      });

      const failRes = createMockRes();
      await startHandler(
        {
          headers: { "x-user-id": "user-iv-1", "x-institution-id": "INST_1" },
          body: { type: "technical", role: "Backend" },
        },
        failRes
      );
      assert.equal(failRes.statusCode, 500);
      assert.equal(failRes.body.interviewCoin, undefined);

      const saved = Array.from(records.values())[0];
      assert.equal(saved.status, "refund_pending", "Must stay refund_pending instead of false refunded/failed");
      assert.equal(saved.refundAttempts, 1);

      // Reconcile once while refundLease and retry backoff are expired and Auth comes back online
      saved.refundLeaseExpiresAt = new Date(Date.now() - 10_000);
      saved.nextRefundRetryAt = new Date(Date.now() - 10_000);
      authUp = true;
      const reconcileInterview = createReconcileStaleInterviewReservations({
        CoinReservationModel: MockModel,
        InterviewModel: { findOne: async () => null },
        refundCoinsFn: flakyRefundFn,
      });

      const summary = await reconcileInterview();
      assert.equal(summary.refunded, 1);
      assert.equal(saved.status, "refunded");
      assert.equal(saved.refundLeaseExpiresAt, null);
    });

    it("reopens expired billing order on delayed signed payment.captured webhook and returns 410 on verifyPayment for expired order", async () => {
      const prevWebhookSecret = process.env.RAZORPAY_WEBHOOK_SECRET;
      const prevKeySecret = process.env.RAZORPAY_KEY_SECRET;
      process.env.RAZORPAY_WEBHOOK_SECRET = "wh_secret_batch_a";
      process.env.RAZORPAY_KEY_SECRET = "rzp_key_secret_batch_a";

      try {
        const orderDoc = {
          _id: "bill-exp-1",
          userId: "user-exp-1",
          amount: 499,
          interviewCoins: 500,
          razorpayOrderId: "order_expired_777",
          status: "expired",
          webhookEventsProcessed: [],
        };

        const MockBillingModel = {
          findOne: async ({ razorpayOrderId, userId }) => {
            if (razorpayOrderId !== orderDoc.razorpayOrderId) return null;
            if (userId && userId !== orderDoc.userId) return null;
            return { ...orderDoc };
          },
          findById: async (id) => (id === orderDoc._id ? { ...orderDoc } : null),
          findOneAndUpdate: async (filter, update) => {
            if (filter._id !== orderDoc._id) return null;
            if (filter.$or) {
              const matched = filter.$or.some((branch) => {
                if (typeof branch.status === "string") return orderDoc.status === branch.status;
                if (branch.status?.$in) return branch.status.$in.includes(orderDoc.status);
                return false;
              });
              if (!matched) return null;
            }
            if (update.$set) Object.assign(orderDoc, update.$set);
            if (update.$addToSet) {
              for (const [k, v] of Object.entries(update.$addToSet)) {
                if (!Array.isArray(orderDoc[k])) orderDoc[k] = [];
                if (!orderDoc[k].includes(v)) orderDoc[k].push(v);
              }
            }
            return { ...orderDoc };
          },
          updateOne: async () => ({ matchedCount: 1 }),
        };

        // 1. Client verifyPayment against expired order returns explicit 410 (never 202)
        const verifyHandler = createVerifyPaymentHandler({ BillingModel: MockBillingModel });
        const clientSig = crypto
          .createHmac("sha256", process.env.RAZORPAY_KEY_SECRET)
          .update(`${orderDoc.razorpayOrderId}|pay_exp_001`)
          .digest("hex");

        const verifyRes = createMockRes();
        await verifyHandler(
          {
            headers: { "x-user-id": "user-exp-1" },
            body: {
              razorpay_order_id: orderDoc.razorpayOrderId,
              razorpay_payment_id: "pay_exp_001",
              razorpay_signature: clientSig,
            },
          },
          verifyRes
        );
        assert.equal(verifyRes.statusCode, 410);
        assert.equal(verifyRes.body.success, false);
        assert.match(verifyRes.body.message, /expired/i);

        // 2. Authoritative delayed payment.captured webhook reopens expired order & credits once
        const webhookCredits = [];
        const webhookHandler = createRazorpayWebhookHandler({
          BillingModel: MockBillingModel,
          fetchFn: async (_url, opts) => {
            webhookCredits.push(JSON.parse(opts.body));
            return { ok: true, status: 200, json: async () => ({ success: true, interviewCoin: 500 }) };
          },
        });

        const payload = {
          id: "evt_exp_recover_1",
          event: "payment.captured",
          payload: {
            payment: {
              entity: {
                id: "pay_exp_late_999",
                order_id: orderDoc.razorpayOrderId,
                amount: 49900,
                currency: "INR",
                status: "captured",
              },
            },
          },
        };
        const rawBody = Buffer.from(JSON.stringify(payload), "utf8");
        const whSig = crypto
          .createHmac("sha256", process.env.RAZORPAY_WEBHOOK_SECRET)
          .update(rawBody)
          .digest("hex");

        const whRes = createMockRes();
        await webhookHandler(
          {
            headers: { "x-razorpay-signature": whSig, "x-razorpay-event-id": "evt_exp_recover_1" },
            rawBody,
            body: payload,
          },
          whRes
        );

        assert.equal(whRes.statusCode, 200);
        assert.equal(whRes.body.credited, true);
        assert.equal(orderDoc.status, "paid");
        assert.equal(orderDoc.reopenedFromExpired, true);
        assert.equal(webhookCredits.length, 1);
        assert.equal(webhookCredits[0].idempotencyKey, orderDoc.razorpayOrderId);
      } finally {
        if (prevWebhookSecret === undefined) delete process.env.RAZORPAY_WEBHOOK_SECRET;
        else process.env.RAZORPAY_WEBHOOK_SECRET = prevWebhookSecret;
        if (prevKeySecret === undefined) delete process.env.RAZORPAY_KEY_SECRET;
        else process.env.RAZORPAY_KEY_SECRET = prevKeySecret;
      }
    });
  });
});
