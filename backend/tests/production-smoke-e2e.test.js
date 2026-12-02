import test, { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import crypto from "crypto";

import { validateProductionEnvironment } from "../scripts/verify-prod-env.js";
import { createVerifyPaymentHandler } from "../services/billing/controllers/billing.controller.js";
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

function buildValidProdEnv(overrides = {}) {
  return {
    NODE_ENV: "production",
    REQUIRE_MONGO_TRANSACTIONS: "true",
    INTERNAL_SERVICE_SECRET: "prod_internal_secret_9f8e7d6c5b4a3210",
    GATEWAY_INTERNAL_SECRET: "prod_gateway_secret_1a2b3c4d5e6f",
    FIREBASE_SERVICE_ACCOUNT_JSON: '{"type":"service_account","project_id":"yugam-prod"}',
    MONGODB_URL_AUTH: "mongodb+srv://app:strongpass@cluster0.mongodb.net/yugam_auth",
    MONGODB_URL_RESUME: "mongodb+srv://app:strongpass@cluster0.mongodb.net/yugam_resume",
    MONGODB_URL_INTERVIEW: "mongodb+srv://app:strongpass@cluster0.mongodb.net/yugam_interview",
    MONGODB_URL_ROADMAP: "mongodb+srv://app:strongpass@cluster0.mongodb.net/yugam_roadmap",
    MONGODB_URL_BILLING: "mongodb+srv://app:strongpass@cluster0.mongodb.net/yugam_billing",
    REDIS_URL: "rediss://default:StrongRedisPass123!@redis.prod.internal:6379",
    REDIS_PASSWORD: "StrongRedisPass123!",
    GROQ_API_KEY: "gsk_prod_valid_998877665544332211",
    RAZORPAY_KEY_ID: "rzp_live_ABC123XYZ789",
    RAZORPAY_KEY_SECRET: "rzp_live_secret_key_99887766",
    RAZORPAY_WEBHOOK_SECRET: "rzp_webhook_secret_55443322",
    BREVO_API_KEY: "xkeysib-prod-99887766554433221100",
    FRONTEND_URL: "https://app.yugam.io",
    CODEBOX_URL: "https://codebox.yugam.io",
    CODEBOX_AUTH_TOKEN: "codebox_prod_token_123456",
    TURN_URLS: "turn:turn.yugam.io:3478,turns:turn.yugam.io:5349",
    TURN_STATIC_SECRET: "turn_hmac_static_secret_987654",
    ...overrides,
  };
}

describe("Production Smoke & Concurrency E2E Suite", () => {
  describe("1. Pre-Flight Environment Validator (verify-prod-env)", () => {
    it("accepts complete valid Yugam production config without mutating input", () => {
      const env = buildValidProdEnv();
      const snapshot = { ...env };
      const result = validateProductionEnvironment(env);

      assert.equal(result.ok, true);
      assert.deepEqual(result.errors, []);
      assert.deepEqual(env, snapshot);
    });

    it("accepts unified MONGO_URI + JWT_SECRET deployment config", () => {
      const env = buildValidProdEnv({
        MONGO_URI: "mongodb+srv://user:pass@atlas.mongodb.net/yugam",
        MONGODB_URL_AUTH: "",
        MONGODB_URL_RESUME: "",
        MONGODB_URL_INTERVIEW: "",
        MONGODB_URL_ROADMAP: "",
        MONGODB_URL_BILLING: "",
        JWT_SECRET: "prod_jwt_signing_key_32chars_minimum!",
      });
      const result = validateProductionEnvironment(env);
      assert.equal(result.ok, true, `Unexpected errors: ${result.errors.join("; ")}`);
    });

    it("rejects test keys, defaults, http CORS, localhost Codebox, missing Redis password & missing transactions", () => {
      const secretToken = "yugam-internal-service-secret-key-2026";
      const result = validateProductionEnvironment({
        NODE_ENV: "development",
        REQUIRE_MONGO_TRANSACTIONS: "false",
        INTERNAL_SERVICE_SECRET: secretToken,
        GATEWAY_INTERNAL_SECRET: "changeme",
        JWT_SECRET: "secret",
        MONGO_URI: "mongodb://localhost:27017/yugam",
        REDIS_URL: "redis://redis:6379",
        REDIS_PASSWORD: "",
        GROQ_API_KEY: "gsk_...",
        RAZORPAY_KEY_ID: "rzp_test_1234567890",
        RAZORPAY_KEY_SECRET: "placeholder",
        RAZORPAY_WEBHOOK_SECRET: "",
        BREVO_API_KEY: "xkeysib-...",
        FRONTEND_URL: "http://app.yugam.io",
        CODEBOX_URL: "http://host.docker.internal:3000",
        TURN_URLS: "turn:turn.yugam.io:3478",
        TURN_STATIC_SECRET: "short",
      });

      assert.equal(result.ok, false);
      const joined = result.errors.join("\n");
      assert.match(joined, /NODE_ENV/);
      assert.match(joined, /REQUIRE_MONGO_TRANSACTIONS/);
      assert.match(joined, /INTERNAL_SERVICE_SECRET/);
      assert.match(joined, /GATEWAY_INTERNAL_SECRET/);
      assert.match(joined, /JWT_SECRET/);
      assert.match(joined, /MONGO_URI/);
      assert.match(joined, /REDIS_PASSWORD|Redis/i);
      assert.match(joined, /GROQ_API_KEY/);
      assert.match(joined, /RAZORPAY_KEY_ID/);
      assert.match(joined, /RAZORPAY_KEY_SECRET/);
      assert.match(joined, /RAZORPAY_WEBHOOK_SECRET/);
      assert.match(joined, /BREVO_API_KEY/);
      assert.match(joined, /FRONTEND_URL/);
      assert.match(joined, /CODEBOX_URL/);
      assert.match(joined, /TURN_STATIC_SECRET/);

      // Security check: never echo raw secret value in error output
      assert.equal(joined.includes(secretToken), false);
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
          return { interviewCoin: 100 };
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
          return { interviewCoin: 100 };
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
});
