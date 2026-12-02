import { test, describe, after } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";

import redis, {
  USER_SESSIONS_KEY_PREFIX,
  LEGACY_USER_SESSIONS_KEY_PREFIX,
  USER_SUSPENDED_KEY_PREFIX,
  validateProductionRedisConfig,
} from "../shared/redis/redis.js";
import { sendSanitizedError } from "../shared/middleware/errorHandler.js";
import User, { isUserAccountSuspended } from "../services/auth/model/user.model.js";
import { revokeAllUserSessions } from "../services/auth/controllers/auth.controller.js";
import {
  createGenerateRoadmapHandler,
  createReconcileStaleRoadmapReservations,
} from "../services/roadmap/controllers/roadmap.controller.js";
import {
  createRazorpayWebhookHandler,
  createReconcileOlderPendingOrders,
} from "../services/billing/controllers/billing.controller.js";
import { createEnqueueInterviewNotifications } from "../services/interview/services/email.service.js";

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

function createAtomicReservationStore() {
  const store = [];
  const matchesFilter = (doc, filter) => {
    if (filter._id && doc._id !== filter._id) return false;
    if (filter.reservationId && doc.reservationId !== filter.reservationId) return false;
    if (filter.userId && String(doc.userId) !== String(filter.userId)) return false;
    if (filter.feature && doc.feature !== filter.feature) return false;
    if (filter.idempotencyKey && doc.idempotencyKey !== filter.idempotencyKey) return false;
    if (filter.status && doc.status !== filter.status) return false;
    if (filter.fencingToken !== undefined && doc.fencingToken !== filter.fencingToken) return false;
    if (filter.$or) {
      const ok = filter.$or.some((branch) => {
        if (branch.leaseExpiresAt?.$lte) {
          return doc.leaseExpiresAt && new Date(doc.leaseExpiresAt) <= branch.leaseExpiresAt.$lte;
        }
        if (branch.leaseExpiresAt?.$exists === false && branch.createdAt?.$lt) {
          return !doc.leaseExpiresAt && new Date(doc.createdAt) < branch.createdAt.$lt;
        }
        return false;
      });
      if (!ok) return false;
    }
    return true;
  };

  return {
    store,
    async create(doc) {
      const created = {
        ...doc,
        _id: `r-${store.length + 1}`,
        createdAt: doc.createdAt || new Date(),
        fencingToken: doc.fencingToken ?? 1,
      };
      store.push(created);
      return { ...created };
    },
    async findOne(filter) {
      const hit = store.find((d) => matchesFilter(d, filter));
      return hit ? { ...hit } : null;
    },
    async updateOne(filter, update) {
      const hit = store.find((d) => matchesFilter(d, filter));
      if (!hit) return { matchedCount: 0, modifiedCount: 0 };
      if (update.$set) Object.assign(hit, update.$set);
      if (update.$inc) {
        for (const [k, v] of Object.entries(update.$inc)) {
          hit[k] = (hit[k] || 0) + v;
        }
      }
      return { matchedCount: 1, modifiedCount: 1 };
    },
    async findOneAndUpdate(filter, update) {
      const hit = store.find((d) => matchesFilter(d, filter));
      if (!hit) return null;
      if (update.$set) Object.assign(hit, update.$set);
      if (update.$inc) {
        for (const [k, v] of Object.entries(update.$inc)) {
          hit[k] = (hit[k] || 0) + v;
        }
      }
      return { ...hit };
    },
    find(filter) {
      const matched = store.filter((d) => matchesFilter(d, filter)).map((d) => ({ ...d }));
      return {
        sort() {
          return this;
        },
        limit(n) {
          return Promise.resolve(matched.slice(0, n));
        },
      };
    },
  };
}

describe("Production Hardening Phase 4 — Behavioral Regression Tests", () => {
  test("1. Reservation lease fencing prevents overwriting refunded status when reconciler evicts expired lease", async () => {
    const CoinReservationModel = createAtomicReservationStore();
    const RoadmapModel = {
      async findOne() {
        return null;
      },
      async create(doc) {
        return { _id: "rm-fenced-1", ...doc, createdAt: new Date() };
      },
    };

    let deductCount = 0;
    let refundCount = 0;

    const reconcile = createReconcileStaleRoadmapReservations({
      CoinReservationModel,
      RoadmapModel,
      refundCoinsFn: async () => {
        refundCount++;
        return { ok: true, success: true, interviewCoin: 150 };
      },
    });

    // Case A: Active unexpired lease is NOT touched by reconciler
    await CoinReservationModel.create({
      userId: "u-active",
      feature: "ROADMAP_GENERATE",
      reservationId: "resv-active-lease",
      status: "reserved",
      leaseExpiresAt: new Date(Date.now() + 120_000),
      createdAt: new Date(Date.now() - 10 * 60_000),
    });
    const activePass = await reconcile();
    assert.equal(activePass.refunded, 0);
    assert.equal(CoinReservationModel.store[0].status, "reserved");

    // Clear store for Case B: Reconciler runs WHILE slow AI execution is in flight & lease expired
    CoinReservationModel.store.length = 0;

    const generateHandler = createGenerateRoadmapHandler({
      CoinReservationModel,
      RoadmapModel,
      graphInvokeFn: async () => {
        // Simulate lease expiring during slow AI work & reconciler preempting it
        CoinReservationModel.store[0].leaseExpiresAt = new Date(Date.now() - 1_000);
        const recResult = await reconcile();
        assert.equal(recResult.refunded, 1, "Reconciler must refund expired reservation atomically");
        assert.equal(CoinReservationModel.store[0].status, "refunded");
        assert.equal(CoinReservationModel.store[0].fencingToken, 2);

        return {
          roadmap: {
            title: "Recovered Roadmap",
            targetPackage: "20 LPA",
            duration: "12 Weeks",
            level: "Intermediate",
            modules: [],
          },
        };
      },
      deductCoinsFn: async () => {
        deductCount++;
        if (deductCount === 2) {
          // Simulate insufficient coins when trying to re-debit reclaimed reservation
          const err = new Error("Insufficient funds");
          err.status = 402;
          err.data = { interviewCoin: 5, required: 20 };
          throw err;
        }
        return { success: true, interviewCoin: 130 };
      },
      refundCoinsFn: async () => {
        refundCount++;
        return { ok: true, success: true, interviewCoin: 150 };
      },
      redisClient: { get: async () => null, set: async () => "OK", del: async () => 1 },
    });

    const { res, result } = createMockRes();
    await generateHandler(
      {
        headers: { "x-user-id": "user-fenced-1" },
        body: { role: "Backend Engineer", targetPackage: "20 LPA", useResume: false },
      },
      res
    );

    // Late completion MUST NOT return 201 unbilled or trigger a second refund
    assert.equal(result.statusCode, 402);
    assert.equal(refundCount, 1, "Must NEVER double-refund already reclaimed reservation");
    assert.equal(CoinReservationModel.store[0].status, "refunded");
  });

  test("2. Razorpay payment.failed records failed attempt while keeping order created so subsequent capture succeeds", async () => {
    const webhookSecret = "whsec_phase4_test";
    process.env.RAZORPAY_WEBHOOK_SECRET = webhookSecret;

    const orders = [
      {
        _id: "ord-retry-1",
        userId: "user-pay-1",
        amount: 199,
        interviewCoins: 300,
        razorpayOrderId: "order_retry_allowed",
        status: "created",
        failedPaymentIds: [],
        webhookEventsProcessed: [],
      },
    ];

    const BillingModel = {
      orders,
      async findOne(q) {
        return orders.find((o) => o.razorpayOrderId === q.razorpayOrderId) || null;
      },
      async findOneAndUpdate(filter, update) {
        const order = orders.find((o) => {
          if (filter._id && o._id !== filter._id) return false;
          if (filter.status?.$in && !filter.status.$in.includes(o.status)) return false;
          if (filter.$or) {
            const ok = filter.$or.some((b) => b.status === o.status);
            if (!ok) return false;
          }
          return true;
        });
        if (!order) return null;
        if (update.$set) Object.assign(order, update.$set);
        if (update.$unset) {
          for (const k of Object.keys(update.$unset)) delete order[k];
        }
        if (update.$addToSet) {
          for (const [k, v] of Object.entries(update.$addToSet)) {
            if (!Array.isArray(order[k])) order[k] = [];
            if (!order[k].includes(v)) order[k].push(v);
          }
        }
        return { ...order };
      },
      async updateOne(filter, update) {
        const order = orders.find((o) => o._id === filter._id);
        if (!order) return { matchedCount: 0 };
        if (update.$addToSet) {
          for (const [k, v] of Object.entries(update.$addToSet)) {
            if (!Array.isArray(order[k])) order[k] = [];
            if (!order[k].includes(v)) order[k].push(v);
          }
        }
        return { matchedCount: 1 };
      },
    };

    let creditCount = 0;
    const handler = createRazorpayWebhookHandler({
      BillingModel,
      fetchFn: async () => {
        creditCount++;
        return { ok: true, json: async () => ({ interviewCoin: 450 }) };
      },
    });

    const sendSignedWebhook = async (payload, eventId) => {
      const raw = Buffer.from(JSON.stringify(payload), "utf8");
      const sig = crypto.createHmac("sha256", webhookSecret).update(raw).digest("hex");
      const { res, result } = createMockRes();
      await handler(
        {
          headers: { "x-razorpay-signature": sig, "x-razorpay-event-id": eventId },
          rawBody: raw,
          body: payload,
        },
        res
      );
      return result;
    };

    // 1. First payment attempt fails (UPI timeout)
    const failRes = await sendSignedWebhook(
      {
        event: "payment.failed",
        payload: {
          payment: {
            entity: {
              id: "pay_fail_001",
              order_id: "order_retry_allowed",
              status: "failed",
              error_description: "UPI request timed out",
            },
          },
        },
      },
      "evt_fail_001"
    );

    assert.equal(failRes.statusCode, 200);
    assert.equal(orders[0].status, "created", "Order must remain 'created' after a single failed attempt");
    assert.deepEqual(orders[0].failedPaymentIds, ["pay_fail_001"]);
    assert.equal(orders[0].lastPaymentError, "UPI request timed out");
    assert.equal(creditCount, 0);

    // 2. Retry payment on SAME Razorpay order captures successfully
    const capRes = await sendSignedWebhook(
      {
        event: "payment.captured",
        payload: {
          payment: {
            entity: {
              id: "pay_ok_002",
              order_id: "order_retry_allowed",
              status: "captured",
              amount: 19900,
              currency: "INR",
            },
          },
        },
      },
      "evt_cap_002"
    );

    assert.equal(capRes.statusCode, 200);
    assert.equal(capRes.body.credited, true);
    assert.equal(orders[0].status, "paid");
    assert.equal(orders[0].razorpayPaymentId, "pay_ok_002");
    assert.equal(creditCount, 1);
  });

  test("2b. Slow reconciliation credits 24h-7d captured orders and expires >7d uncaptured orders", async () => {
    const now = Date.now();
    const orders = [
      {
        _id: "ord-30h",
        userId: "u-30h",
        amount: 199,
        interviewCoins: 300,
        razorpayOrderId: "order_30h",
        status: "created",
        createdAt: new Date(now - 30 * 60 * 60 * 1000),
      },
      {
        _id: "ord-8d",
        userId: "u-8d",
        amount: 199,
        interviewCoins: 300,
        razorpayOrderId: "order_8d",
        status: "created",
        createdAt: new Date(now - 8 * 24 * 60 * 60 * 1000),
      },
    ];

    const BillingModel = {
      find(q) {
        return {
          sort() {
            return this;
          },
          limit() {
            return Promise.resolve(
              orders.filter(
                (o) =>
                  q.status.$in.includes(o.status) &&
                  new Date(o.createdAt) <= q.createdAt.$lte
              )
            );
          },
        };
      },
      async updateOne() {
        return { matchedCount: 1 };
      },
      async findOneAndUpdate(filter, update) {
        const doc = orders.find((o) => o._id === filter._id);
        if (!doc) return null;
        if (update.$set) Object.assign(doc, update.$set);
        return { ...doc };
      },
    };

    let creditedCount = 0;
    const slowReconcile = createReconcileOlderPendingOrders({
      BillingModel,
      fetchFn: async () => {
        creditedCount++;
        return { ok: true, json: async () => ({ interviewCoin: 450 }) };
      },
      razorpayClient: {
        orders: {
          fetchPayments: async (orderId) =>
            orderId === "order_30h"
              ? {
                  items: [
                    { id: "pay_late_cap", order_id: "order_30h", status: "captured", amount: 19900, currency: "INR" },
                  ],
                }
              : { items: [] },
        },
      },
    });

    const summary = await slowReconcile();
    assert.equal(summary.checked, 2);
    assert.equal(summary.credited, 1);
    assert.equal(summary.expired, 1);
    assert.equal(creditedCount, 1);
    assert.equal(orders[0].status, "paid");
    assert.equal(orders[1].status, "expired");
  });

  test("3. Canonical isUserAccountSuspended, schema synchronization & dual session key revocation", async () => {
    assert.equal(isUserAccountSuspended({ status: "suspended", isSuspended: false }), true);
    assert.equal(isUserAccountSuspended({ status: "active", isSuspended: true }), true);
    assert.equal(isUserAccountSuspended({ status: "active", isSuspended: false }), false);

    // Verify Mongoose User schema with status="suspended" validates and triggers suspension helper
    const userDoc = new User({
      name: "Test",
      email: "sync@example.com",
      firebaseUid: "fb-sync-1",
      status: "suspended",
    });
    await userDoc.validate();
    assert.equal(isUserAccountSuspended(userDoc), true);

    // Dual session key revocation tests both user_sessions:<uid> and userSessions:<uid>
    const kv = new Map([
      ["session:sid-snake", JSON.stringify({ userId: "u-dual-1" })],
      ["session:sid-camel", JSON.stringify({ userId: "u-dual-1" })],
    ]);
    const sets = new Map([
      [`${USER_SESSIONS_KEY_PREFIX}u-dual-1`, new Set(["sid-snake"])],
      [`${LEGACY_USER_SESSIONS_KEY_PREFIX}u-dual-1`, new Set(["sid-camel"])],
    ]);
    const published = [];

    const mockRedis = {
      async smembers(key) {
        return Array.from(sets.get(key) || []);
      },
      async del(...keys) {
        for (const k of keys) {
          kv.delete(k);
          sets.delete(k);
        }
        return keys.length;
      },
      async set(key, val) {
        kv.set(key, val);
        return "OK";
      },
      async publish(channel, msg) {
        published.push({ channel, msg: JSON.parse(msg) });
        return 1;
      },
    };

    const revoked = await revokeAllUserSessions("u-dual-1", "ACCOUNT_SUSPENDED", mockRedis);
    assert.equal(revoked, 2);
    assert.equal(kv.has("session:sid-snake"), false);
    assert.equal(kv.has("session:sid-camel"), false);
    assert.equal(sets.has(`${USER_SESSIONS_KEY_PREFIX}u-dual-1`), false);
    assert.equal(sets.has(`${LEGACY_USER_SESSIONS_KEY_PREFIX}u-dual-1`), false);
    assert.equal(kv.get(`${USER_SUSPENDED_KEY_PREFIX}u-dual-1`), "1");
    assert.equal(published[0].channel, "auth:session-revoked");
    assert.equal(published[0].msg.reason, "ACCOUNT_SUSPENDED");
  });

  test("4. sendSanitizedError hides internal 500 error details in production while preserving 4xx validation errors", () => {
    const prevNodeEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = "production";

    try {
      const { res: res500, result: out500 } = createMockRes();
      sendSanitizedError(
        res500,
        new Error("ECONNREFUSED 10.0.0.5:27017 with secret_key=xyz"),
        "Unable to save record.",
        500
      );
      assert.equal(out500.statusCode, 500);
      assert.equal(out500.body.success, false);
      assert.equal(out500.body.message, "Unable to save record.");

      const { res: res400, result: out400 } = createMockRes();
      sendSanitizedError(
        res400,
        new Error("Target section is required."),
        "Fallback message",
        400
      );
      assert.equal(out400.statusCode, 400);
      assert.equal(out400.body.message, "Target section is required.");
    } finally {
      process.env.NODE_ENV = prevNodeEnv;
    }
  });

  test("5. validateProductionRedisConfig rejects unauthenticated Redis in production and allows authenticated configs", () => {
    assert.throws(
      () =>
        validateProductionRedisConfig({
          NODE_ENV: "production",
          REDIS_URL: "redis://redis:6379",
        }),
      /Production Redis requires REDIS_PASSWORD/i
    );

    assert.throws(
      () =>
        validateProductionRedisConfig({
          NODE_ENV: "production",
          REDIS_URL: "redis://:@redis:6379",
          REDIS_PASSWORD: "",
        }),
      /Production Redis requires REDIS_PASSWORD/i
    );

    assert.equal(
      validateProductionRedisConfig({
        NODE_ENV: "production",
        REDIS_URL: "redis://redis:6379",
        REDIS_PASSWORD: "strong-redis-password",
      }),
      true
    );

    assert.equal(
      validateProductionRedisConfig({
        NODE_ENV: "production",
        REDIS_URL: "redis://:embedded-secret@redis:6379",
      }),
      true
    );
  });

  test("6. Transactional outbox threads Mongoose session and defers background dispatch until commit", async () => {
    let seenOptions = null;
    let processPendingCalled = 0;

    const enqueue = createEnqueueInterviewNotifications({
      EmailNotificationModel: {
        async updateOne(_filter, _update, opts) {
          seenOptions = opts;
          return { upsertedCount: 1 };
        },
      },
      fetchAuthStudentsFn: async () => ({
        ok: true,
        students: [
          {
            _id: "stud-tx-1",
            name: "Ananya",
            email: "ananya@college.edu",
            institutionId: "INST_1",
          },
        ],
      }),
      processPendingFn: async () => {
        processPendingCalled++;
        return { processed: 0 };
      },
    });

    const fakeSession = { id: "mongo-tx-session-1" };
    const docs = await enqueue({
      schedules: [
        {
          _id: "sched-tx-1",
          institutionId: "INST_1",
          studentId: "stud-tx-1",
          studentName: "Ananya",
          role: "SDE",
          mode: "live",
          scheduledAt: new Date(Date.now() + 3600_000),
        },
      ],
      type: "INTERVIEW_SCHEDULED",
      version: 1,
      session: fakeSession,
    });

    assert.equal(docs.length, 1);
    assert.deepEqual(seenOptions, { upsert: true, session: fakeSession });
    assert.equal(
      processPendingCalled,
      0,
      "Background worker must NOT race ahead before transaction commits"
    );
  });
});
