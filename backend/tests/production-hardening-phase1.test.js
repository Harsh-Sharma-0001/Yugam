import { test, describe, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import crypto from "crypto";
import redis from "../shared/redis/redis.js";
import Billing from "../services/billing/models/billing.model.js";
import {
  createVerifyPaymentHandler,
  createRazorpayWebhookHandler,
  createReconcilePendingOrders,
} from "../services/billing/controllers/billing.controller.js";
import { withTransaction, revokeAllUserSessions } from "../services/auth/controllers/auth.controller.js";
import { verifyMongoTransactionSupport } from "../services/auth/configs/db.js";
import { requireRole as requireAuthRole } from "../services/auth/middleware/roleAuth.js";
import { isAuth, optionalAuth } from "../gateway/middleware/isAuth.js";
import {
  createSessionRevocationHandler,
  verifyActiveSessionAndRoom,
} from "../services/interview/socket/liveRoom.socket.js";
import User from "../services/auth/model/user.model.js";

after(async () => {
  try {
    redis.disconnect();
  } catch {}
});

function createMockRes() {
  const result = { statusCode: 200, body: null };
  const res = {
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

function createInMemoryBillingModel(initialOrders = []) {
  const store = initialOrders.map((o) => ({ ...o }));

  return {
    store,
    async findOne(query) {
      return (
        store.find((doc) => {
          if (query.razorpayOrderId && doc.razorpayOrderId !== query.razorpayOrderId) return false;
          if (query.userId && String(doc.userId) !== String(query.userId)) return false;
          if (query._id && String(doc._id) !== String(query._id)) return false;
          return true;
        }) || null
      );
    },
    async findById(id) {
      return store.find((doc) => String(doc._id) === String(id)) || null;
    },
    async findOneAndUpdate(filter, update, options = {}) {
      const idx = store.findIndex((doc) => {
        if (filter._id && String(doc._id) !== String(filter._id)) return false;
        if (filter.userId && String(doc.userId) !== String(filter.userId)) return false;
        if (filter.status) {
          if (typeof filter.status === "string" && doc.status !== filter.status) return false;
          if (filter.status.$in && !filter.status.$in.includes(doc.status)) return false;
        }
        if (filter.$or) {
          const matchesOr = filter.$or.some((branch) => {
            if (branch.status && doc.status !== branch.status) return false;
            if (branch.processingStartedAt?.$lt) {
              if (!doc.processingStartedAt || doc.processingStartedAt >= branch.processingStartedAt.$lt) {
                return false;
              }
            }
            return true;
          });
          if (!matchesOr) return false;
        }
        return true;
      });
      if (idx === -1) return null;

      if (update.$set) Object.assign(store[idx], update.$set);
      if (update.$unset) {
        for (const k of Object.keys(update.$unset)) delete store[idx][k];
      }
      if (update.$addToSet) {
        for (const [k, v] of Object.entries(update.$addToSet)) {
          if (!Array.isArray(store[idx][k])) store[idx][k] = [];
          if (!store[idx][k].includes(v)) store[idx][k].push(v);
        }
      }
      return { ...store[idx] };
    },
    async updateOne(filter, update) {
      const doc = store.find((d) => String(d._id) === String(filter._id));
      if (!doc) return { matchedCount: 0, modifiedCount: 0 };
      if (update.$set) Object.assign(doc, update.$set);
      if (update.$inc) {
        for (const [k, v] of Object.entries(update.$inc)) {
          doc[k] = (doc[k] || 0) + v;
        }
      }
      if (update.$addToSet) {
        for (const [k, v] of Object.entries(update.$addToSet)) {
          if (!Array.isArray(doc[k])) doc[k] = [];
          if (!doc[k].includes(v)) doc[k].push(v);
        }
      }
      return { matchedCount: 1, modifiedCount: 1 };
    },
    find(query) {
      const results = store.filter((doc) => {
        if (query.status?.$in && !query.status.$in.includes(doc.status)) return false;
        if (query.createdAt) {
          const t = new Date(doc.createdAt).getTime();
          if (query.createdAt.$lt && !(t < query.createdAt.$lt.getTime())) return false;
          if (query.createdAt.$gt && !(t > query.createdAt.$gt.getTime())) return false;
        }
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

describe("1. Billing Schema Uniqueness & Indexes (Issue 06)", () => {
  test("Enforces unique razorpayOrderId and partial unique index on razorpayPaymentId", () => {
    const orderPath = Billing.schema.path("razorpayOrderId");
    assert.equal(orderPath.isRequired, true, "razorpayOrderId must be required");
    assert.equal(orderPath.options.unique, true, "razorpayOrderId must be unique");

    const indexes = Billing.schema.indexes();
    const paymentIdx = indexes.find(([fields]) => fields.razorpayPaymentId === 1);
    assert.ok(paymentIdx, "Partial unique index on razorpayPaymentId must exist");
    assert.equal(paymentIdx[1].unique, true);
    assert.deepEqual(paymentIdx[1].partialFilterExpression, {
      razorpayPaymentId: { $type: "string", $gt: "" },
    });
  });
});

describe("2. Razorpay Capture Verification, Signature & Lock Contention (Issues 01, 04, 05)", () => {
  const secret = "rzp-test-secret-phase1";
  const signPayment = (orderId, paymentId) =>
    crypto.createHmac("sha256", secret).update(`${orderId}|${paymentId}`).digest("hex");

  beforeEach(() => {
    process.env.RAZORPAY_KEY_SECRET = secret;
    process.env.AUTH_SERVICE_URL = "http://localhost:8001";
    process.env.INTERNAL_SERVICE_SECRET = "internal-sec";
  });

  test("Rejects payment with status 'authorized' or mismatched amount/currency without crediting coins", async () => {
    const BillingModel = createInMemoryBillingModel([
      {
        _id: "ord-doc-1",
        userId: "user-1",
        amount: 199,
        interviewCoins: 300,
        razorpayOrderId: "order_auth_only",
        status: "created",
      },
    ]);

    let authCreditCalls = 0;
    const mockFetch = async () => {
      authCreditCalls++;
      return { ok: true, json: async () => ({ interviewCoin: 450 }) };
    };

    // Case A: status === "authorized" (not yet captured)
    const handlerAuthorized = createVerifyPaymentHandler({
      BillingModel,
      fetchFn: mockFetch,
      razorpayClient: {
        payments: {
          fetch: async () => ({
            id: "pay_auth_1",
            order_id: "order_auth_only",
            status: "authorized",
            amount: 19900,
            currency: "INR",
          }),
        },
      },
    });

    const { res: res1, result: r1 } = createMockRes();
    await handlerAuthorized(
      {
        headers: { "x-user-id": "user-1" },
        body: {
          razorpay_order_id: "order_auth_only",
          razorpay_payment_id: "pay_auth_1",
          razorpay_signature: signPayment("order_auth_only", "pay_auth_1"),
        },
      },
      res1
    );

    assert.equal(r1.statusCode, 400);
    assert.equal(r1.body.success, false);
    assert.equal(authCreditCalls, 0, "Authorized (uncaptured) payment must NOT credit coins");
    assert.equal(BillingModel.store[0].status, "created", "Order reverts cleanly to created until captured");

    // Case B: mismatched amount
    const handlerBadAmount = createVerifyPaymentHandler({
      BillingModel,
      fetchFn: mockFetch,
      razorpayClient: {
        payments: {
          fetch: async () => ({
            id: "pay_mismatch_amt",
            order_id: "order_auth_only",
            status: "captured",
            amount: 100, // Wrong amount (1 INR instead of 199 INR)
            currency: "INR",
          }),
        },
      },
    });

    const { res: res2, result: r2 } = createMockRes();
    await handlerBadAmount(
      {
        headers: { "x-user-id": "user-1" },
        body: {
          razorpay_order_id: "order_auth_only",
          razorpay_payment_id: "pay_mismatch_amt",
          razorpay_signature: signPayment("order_auth_only", "pay_mismatch_amt"),
        },
      },
      res2
    );

    assert.equal(r2.statusCode, 400);
    assert.equal(authCreditCalls, 0, "Mismatched amount must NOT credit coins");

    // Case C: mismatched currency
    const handlerBadCurrency = createVerifyPaymentHandler({
      BillingModel,
      fetchFn: mockFetch,
      razorpayClient: {
        payments: {
          fetch: async () => ({
            id: "pay_mismatch_curr",
            order_id: "order_auth_only",
            status: "captured",
            amount: 19900,
            currency: "USD",
          }),
        },
      },
    });

    const { res: res3, result: r3 } = createMockRes();
    await handlerBadCurrency(
      {
        headers: { "x-user-id": "user-1" },
        body: {
          razorpay_order_id: "order_auth_only",
          razorpay_payment_id: "pay_mismatch_curr",
          razorpay_signature: signPayment("order_auth_only", "pay_mismatch_curr"),
        },
      },
      res3
    );

    assert.equal(r3.statusCode, 400);
    assert.equal(authCreditCalls, 0, "Mismatched currency must NOT credit coins");
  });

  test("Failed HMAC signature returns 400 without failing 'created' order, allowing subsequent valid verification", async () => {
    const BillingModel = createInMemoryBillingModel([
      {
        _id: "ord-doc-2",
        userId: "user-2",
        amount: 199,
        interviewCoins: 300,
        razorpayOrderId: "order_retry_sig",
        status: "created",
      },
    ]);

    let creditCount = 0;
    const handler = createVerifyPaymentHandler({
      BillingModel,
      fetchFn: async () => {
        creditCount++;
        return { ok: true, json: async () => ({ interviewCoin: 450 }) };
      },
      razorpayClient: {
        payments: {
          fetch: async () => ({
            id: "pay_good_1",
            order_id: "order_retry_sig",
            status: "captured",
            amount: 19900,
            currency: "INR",
          }),
        },
      },
    });

    // 1. Bad signature
    const { res: badRes, result: badResult } = createMockRes();
    await handler(
      {
        headers: { "x-user-id": "user-2" },
        body: {
          razorpay_order_id: "order_retry_sig",
          razorpay_payment_id: "pay_good_1",
          razorpay_signature: "deadbeef0000",
        },
      },
      badRes
    );

    assert.equal(badResult.statusCode, 400);
    assert.equal(BillingModel.store[0].status, "created", "Invalid signature must keep status as 'created'");
    assert.equal(creditCount, 0);

    // 2. Subsequent valid signature succeeds
    const { res: goodRes, result: goodResult } = createMockRes();
    await handler(
      {
        headers: { "x-user-id": "user-2" },
        body: {
          razorpay_order_id: "order_retry_sig",
          razorpay_payment_id: "pay_good_1",
          razorpay_signature: signPayment("order_retry_sig", "pay_good_1"),
        },
      },
      goodRes
    );

    assert.equal(goodResult.statusCode, 200);
    assert.equal(goodResult.body.success, true);
    assert.equal(goodResult.body.interviewCoin, 450);
    assert.equal(BillingModel.store[0].status, "paid");
    assert.equal(creditCount, 1);
  });

  test("Lock contention returns 200 for paid, 400 for failed, and 202 for active processing", async () => {
    // 1. Active processing lock held within 30s
    const processingModel = createInMemoryBillingModel([
      {
        _id: "ord-proc",
        userId: "user-3",
        amount: 199,
        interviewCoins: 300,
        razorpayOrderId: "order_proc",
        status: "processing",
        processingStartedAt: new Date(),
      },
    ]);
    const procHandler = createVerifyPaymentHandler({ BillingModel: processingModel });
    const { res: procRes, result: procOut } = createMockRes();
    await procHandler(
      {
        headers: { "x-user-id": "user-3" },
        body: {
          razorpay_order_id: "order_proc",
          razorpay_payment_id: "pay_proc",
          razorpay_signature: signPayment("order_proc", "pay_proc"),
        },
      },
      procRes
    );
    assert.equal(procOut.statusCode, 202);
    assert.match(procOut.body.message, /in progress/i);

    // 2. Lock missed because order transitioned to paid between findOne and lock update
    const racePaidModel = createInMemoryBillingModel([
      {
        _id: "ord-race-paid",
        userId: "user-3",
        amount: 199,
        interviewCoins: 300,
        razorpayOrderId: "order_race_paid",
        status: "created",
      },
    ]);
    const origFindOneAndUpdate = racePaidModel.findOneAndUpdate.bind(racePaidModel);
    racePaidModel.findOneAndUpdate = async (filter, update, opts) => {
      // Simulate concurrent request completing payment right before lock acquisition
      racePaidModel.store[0].status = "paid";
      return null;
    };
    const racePaidHandler = createVerifyPaymentHandler({ BillingModel: racePaidModel });
    const { res: rPaidRes, result: rPaidOut } = createMockRes();
    await racePaidHandler(
      {
        headers: { "x-user-id": "user-3" },
        body: {
          razorpay_order_id: "order_race_paid",
          razorpay_payment_id: "pay_rp",
          razorpay_signature: signPayment("order_race_paid", "pay_rp"),
        },
      },
      rPaidRes
    );
    assert.equal(rPaidOut.statusCode, 200);
    assert.equal(rPaidOut.body.success, true);

    // 3. Lock missed because order transitioned to failed
    const raceFailModel = createInMemoryBillingModel([
      {
        _id: "ord-race-fail",
        userId: "user-3",
        amount: 199,
        interviewCoins: 300,
        razorpayOrderId: "order_race_fail",
        status: "created",
      },
    ]);
    raceFailModel.findOneAndUpdate = async () => {
      raceFailModel.store[0].status = "failed";
      raceFailModel.store[0].failureReason = "Terminal bank failure";
      return null;
    };
    const raceFailHandler = createVerifyPaymentHandler({ BillingModel: raceFailModel });
    const { res: rFailRes, result: rFailOut } = createMockRes();
    await raceFailHandler(
      {
        headers: { "x-user-id": "user-3" },
        body: {
          razorpay_order_id: "order_race_fail",
          razorpay_payment_id: "pay_rf",
          razorpay_signature: signPayment("order_race_fail", "pay_rf"),
        },
      },
      rFailRes
    );
    assert.equal(rFailOut.statusCode, 400);
    assert.equal(rFailOut.body.success, false);
    assert.ok(origFindOneAndUpdate);
  });
});

describe("3. Signed Razorpay Webhook & Reconciliation Worker (Issue 02)", () => {
  const webhookSecret = "whsec_test_phase1_987654";

  beforeEach(() => {
    process.env.RAZORPAY_WEBHOOK_SECRET = webhookSecret;
    process.env.AUTH_SERVICE_URL = "http://localhost:8001";
    process.env.INTERNAL_SERVICE_SECRET = "internal-sec";
  });

  test("Signed webhook payment.captured credits coins once and ignores duplicate webhook deliveries", async () => {
    const BillingModel = createInMemoryBillingModel([
      {
        _id: "ord-wh-1",
        userId: "user-wh",
        amount: 199,
        interviewCoins: 300,
        razorpayOrderId: "order_wh_1",
        status: "created",
        webhookEventsProcessed: [],
      },
    ]);

    let creditCalls = 0;
    const webhookHandler = createRazorpayWebhookHandler({
      BillingModel,
      fetchFn: async (_url, opts) => {
        creditCalls++;
        const sent = JSON.parse(opts.body);
        assert.equal(sent.idempotencyKey, "order_wh_1");
        assert.equal(sent.amount, 300);
        return { ok: true, json: async () => ({ interviewCoin: 450 }) };
      },
    });

    const eventPayload = {
      id: "evt_razorpay_001",
      event: "payment.captured",
      payload: {
        payment: {
          entity: {
            id: "pay_wh_001",
            order_id: "order_wh_1",
            status: "captured",
            amount: 19900,
            currency: "INR",
          },
        },
      },
    };
    const rawBuffer = Buffer.from(JSON.stringify(eventPayload), "utf8");
    const validSig = crypto.createHmac("sha256", webhookSecret).update(rawBuffer).digest("hex");

    // 1. Invalid signature rejected
    const { res: badRes, result: badOut } = createMockRes();
    await webhookHandler(
      {
        headers: { "x-razorpay-signature": "wrong_sig" },
        rawBody: rawBuffer,
        body: eventPayload,
      },
      badRes
    );
    assert.equal(badOut.statusCode, 400);
    assert.equal(creditCalls, 0);

    // 2. Valid webhook credits coins
    const { res: okRes, result: okOut } = createMockRes();
    await webhookHandler(
      {
        headers: {
          "x-razorpay-signature": validSig,
          "x-razorpay-event-id": "evt_razorpay_001",
        },
        rawBody: rawBuffer,
        body: eventPayload,
      },
      okRes
    );
    assert.equal(okOut.statusCode, 200);
    assert.equal(okOut.body.credited, true);
    assert.equal(creditCalls, 1);
    assert.equal(BillingModel.store[0].status, "paid");

    // 3. Duplicate delivery does NOT double-credit
    const { res: dupRes, result: dupOut } = createMockRes();
    await webhookHandler(
      {
        headers: {
          "x-razorpay-signature": validSig,
          "x-razorpay-event-id": "evt_razorpay_001",
        },
        rawBody: rawBuffer,
        body: eventPayload,
      },
      dupRes
    );
    assert.equal(dupOut.statusCode, 200);
    assert.equal(dupOut.body.duplicate, true);
    assert.equal(creditCalls, 1, "Duplicate webhook must not double-credit");
  });

  test("Background reconciliation credits unresolved captured orders older than 2 minutes", async () => {
    const BillingModel = createInMemoryBillingModel([
      {
        _id: "ord-rec-1",
        userId: "user-rec",
        amount: 199,
        interviewCoins: 300,
        razorpayOrderId: "order_rec_1",
        status: "created",
        createdAt: new Date(Date.now() - 5 * 60 * 1000), // 5 mins old
      },
    ]);

    let creditCalls = 0;
    const reconcile = createReconcilePendingOrders({
      BillingModel,
      fetchFn: async () => {
        creditCalls++;
        return { ok: true, json: async () => ({ interviewCoin: 450 }) };
      },
      razorpayClient: {
        orders: {
          fetchPayments: async () => ({
            items: [
              {
                id: "pay_rec_1",
                order_id: "order_rec_1",
                status: "captured",
                amount: 19900,
                currency: "INR",
              },
            ],
          }),
        },
      },
    });

    const summary = await reconcile();
    assert.equal(summary.checked, 1);
    assert.equal(summary.credited, 1);
    assert.equal(creditCalls, 1);
    assert.equal(BillingModel.store[0].status, "paid");
  });
});

describe("4. Strict MongoDB Replica-Set Transactions & Rollback (Issue 20)", () => {
  const originalEnv = { ...process.env };

  after(() => {
    process.env = originalEnv;
  });

  test("withTransaction refuses non-transactional fallback when REQUIRE_MONGO_TRANSACTIONS=true or NODE_ENV=production", async () => {
    const standaloneErr = new Error("Transaction numbers are only allowed on a replica set member or mongos");
    standaloneErr.code = 20;

    const mockMongoose = {
      startSession: async () => ({
        startTransaction: () => {
          throw standaloneErr;
        },
        abortTransaction: async () => {},
        endSession: async () => {},
      }),
    };

    process.env.NODE_ENV = "test";
    process.env.ALLOW_STANDALONE_MONGO = "true";
    process.env.REQUIRE_MONGO_TRANSACTIONS = "true";

    await assert.rejects(
      async () => {
        await withTransaction(async () => "should_not_run", mockMongoose);
      },
      (err) => err.code === 20,
      "Must fail fast when REQUIRE_MONGO_TRANSACTIONS=true"
    );

    process.env.NODE_ENV = "production";
    process.env.REQUIRE_MONGO_TRANSACTIONS = "false";

    await assert.rejects(
      async () => {
        await withTransaction(async () => "should_not_run", mockMongoose);
      },
      (err) => err.code === 20,
      "Must fail fast when NODE_ENV=production"
    );
  });

  test("withTransaction aborts and rolls back balance mutations when ledger insert fails", async () => {
    process.env.NODE_ENV = "production";
    let balance = 150;
    let committed = false;
    let aborted = false;

    const transactionalMongoose = {
      startSession: async () => ({
        startTransaction: () => {},
        commitTransaction: async () => {
          committed = true;
        },
        abortTransaction: async () => {
          // Simulate MongoDB rolling back uncommitted writes
          balance = 150;
          aborted = true;
        },
        endSession: async () => {},
      }),
    };

    await assert.rejects(
      async () => {
        await withTransaction(async () => {
          balance += 300;
          throw new Error("Simulated CoinTransaction ledger write failure");
        }, transactionalMongoose);
      },
      /ledger write failure/
    );

    assert.equal(committed, false, "Failed transaction must not commit");
    assert.equal(aborted, true, "Failed transaction must abort");
    assert.equal(balance, 150, "Balance mutation must be rolled back");
  });

  test("verifyMongoTransactionSupport fails startup in production on standalone MongoDB", async () => {
    process.env.NODE_ENV = "production";
    const fakeStandaloneConn = {
      db: {
        admin: () => ({
          command: async () => ({ isWritablePrimary: true }), // no setName / isdbgrid
        }),
      },
    };

    await assert.rejects(
      async () => {
        await verifyMongoTransactionSupport(fakeStandaloneConn);
      },
      /require a replica set/i
    );

    const fakeReplicaConn = {
      db: {
        admin: () => ({
          command: async () => ({ setName: "atlas-rs-0", isWritablePrimary: true }),
        }),
      },
    };

    const res = await verifyMongoTransactionSupport(fakeReplicaConn);
    assert.equal(res.supported, true);
    assert.equal(res.setName, "atlas-rs-0");
  });
});

describe("5. Suspended-Account Enforcement, Session Purging & Socket Revocation (Issues 03 & 21)", () => {
  const origGet = redis.get;
  const origSmembers = redis.smembers;
  const origDel = redis.del;
  const origSet = redis.set;
  const origPublish = redis.publish;
  const origUserFindById = User.findById;

  after(() => {
    redis.get = origGet;
    redis.smembers = origSmembers;
    redis.del = origDel;
    redis.set = origSet;
    redis.publish = origPublish;
    User.findById = origUserFindById;
  });

  test("Gateway optionalAuth blocks suspended users on /api/auth routes except public login/health endpoints", async () => {
    const kv = new Map();
    kv.set(
      "session:sess-susp-1",
      JSON.stringify({
        userId: "u-susp-1",
        role: "student",
        isSuspended: true,
        status: "suspended",
      })
    );

    redis.get = async (k) => kv.get(k) || null;

    // Protected /api/auth/profile -> blocked with 403
    const { res: res1, result: r1 } = createMockRes();
    let next1 = false;
    await optionalAuth(
      { path: "/profile", cookies: { session: "sess-susp-1" } },
      res1,
      () => {
        next1 = true;
      }
    );
    assert.equal(r1.statusCode, 403);
    assert.equal(next1, false);
    assert.match(r1.body.message, /Account suspended/);

    // Public /login -> allowed through optionalAuth even with old cookie
    const { res: res2 } = createMockRes();
    let next2 = false;
    await optionalAuth(
      { path: "/login", cookies: { session: "sess-susp-1" } },
      res2,
      () => {
        next2 = true;
      }
    );
    assert.equal(next2, true);

    // Gateway isAuth also rejects live user:suspended:${userId} flag even if session cached old status
    kv.set(
      "session:sess-live-flag",
      JSON.stringify({ userId: "u-flag-1", role: "student", status: "active" })
    );
    kv.set("user:suspended:u-flag-1", "1");

    const { res: res3, result: r3 } = createMockRes();
    let next3 = false;
    await isAuth({ cookies: { session: "sess-live-flag" } }, res3, () => {
      next3 = true;
    });
    assert.equal(r3.statusCode, 403);
    assert.equal(next3, false);
  });

  test("requireRole blocks suspended users via session, Redis flag, and DB record", async () => {
    process.env.GATEWAY_INTERNAL_SECRET = "gw-secret-test";
    redis.get = async (k) => (k === "user:suspended:507f1f77bcf86cd799439011" ? "1" : null);

    const middleware = requireAuthRole("student");
    const { res: res1, result: r1 } = createMockRes();
    let next1 = false;

    await middleware(
      {
        headers: {
          "x-gateway-secret": "gw-secret-test",
          "x-user-id": "507f1f77bcf86cd799439011",
          "x-user-role": "student",
        },
        cookies: {},
      },
      res1,
      () => {
        next1 = true;
      }
    );

    assert.equal(r1.statusCode, 403);
    assert.equal(next1, false);

    // DB check fallback when Redis flag not set
    redis.get = async () => null;
    User.findById = () => ({
      select: () => ({
        lean: async () => ({ status: "suspended", isSuspended: true }),
      }),
    });

    const { res: res2, result: r2 } = createMockRes();
    let next2 = false;
    await middleware(
      {
        headers: {
          "x-gateway-secret": "gw-secret-test",
          "x-user-id": "507f1f77bcf86cd799439012",
          "x-user-role": "student",
        },
        cookies: {},
      },
      res2,
      () => {
        next2 = true;
      }
    );
    assert.equal(r2.statusCode, 403);
    assert.equal(next2, false);
  });

  test("revokeAllUserSessions purges Redis sessions and publishes auth:session-revoked event disconnecting sockets", async () => {
    const sets = new Map([
      ["user_sessions:user-rev-1", new Set(["sid-a", "sid-b"])],
      ["userSessions:user-rev-1", new Set(["sid-b"])],
    ]);
    const deletedKeys = [];
    const setCalls = [];
    const published = [];

    const mockRedis = {
      smembers: async (key) => Array.from(sets.get(key) || []),
      del: async (...keys) => {
        deletedKeys.push(...keys);
        return keys.length;
      },
      set: async (k, v, ex, ttl) => {
        setCalls.push({ k, v, ex, ttl });
      },
      publish: async (channel, msg) => {
        published.push({ channel, msg });
      },
    };

    const purgedCount = await revokeAllUserSessions("user-rev-1", "ACCOUNT_SUSPENDED", mockRedis);
    assert.equal(purgedCount, 2);
    assert.ok(deletedKeys.includes("session:sid-a"));
    assert.ok(deletedKeys.includes("session:sid-b"));
    assert.ok(deletedKeys.includes("user_sessions:user-rev-1"));
    assert.ok(setCalls.some((c) => c.k === "user:suspended:user-rev-1" && c.v === "1"));
    assert.equal(published.length, 1);
    assert.equal(published[0].channel, "auth:session-revoked");

    // Socket.IO revocation disconnects matching connected sockets immediately
    const emittedEvents = [];
    let disconnectedA = false;
    let disconnectedB = false;

    const sockMatching = {
      id: "sock-1",
      user: { userId: "user-rev-1" },
      emit: (ev, data) => emittedEvents.push({ id: "sock-1", ev, data }),
      disconnect: (close) => {
        if (close) disconnectedA = true;
      },
    };
    const sockOtherUser = {
      id: "sock-2",
      user: { userId: "user-other" },
      emit: (ev, data) => emittedEvents.push({ id: "sock-2", ev, data }),
      disconnect: () => {
        disconnectedB = true;
      },
    };

    const mockIo = {
      sockets: {
        sockets: new Map([
          ["sock-1", sockMatching],
          ["sock-2", sockOtherUser],
        ]),
      },
    };

    const revocationHandler = createSessionRevocationHandler(mockIo);
    const disconnectedCount = await revocationHandler(published[0].msg);

    assert.equal(disconnectedCount, 1);
    assert.equal(disconnectedA, true, "Matching user socket must be forcibly disconnected");
    assert.equal(disconnectedB, false, "Unrelated user socket must stay connected");
    assert.equal(emittedEvents.length, 1);
    assert.equal(emittedEvents[0].ev, "auth:revoked");
  });

  test("verifyActiveSessionAndRoom disconnects revoked session and blocks mutations on completed rooms", async () => {
    redis.get = async (k) => (k === "session:valid-sid" ? JSON.stringify({ userId: "u-1", status: "active" }) : null);

    let revokedEmitted = false;
    let disconnected = false;

    // 1. Deleted / expired Redis session triggers auth:revoked + disconnect
    const expiredSocket = {
      sessionId: "deleted-sid",
      data: { verified: true, userId: "u-1", liveId: "room-1" },
      emit: (ev) => {
        if (ev === "auth:revoked") revokedEmitted = true;
      },
      disconnect: (close) => {
        if (close) disconnected = true;
      },
    };
    const resExpired = await verifyActiveSessionAndRoom(expiredSocket, {
      redisClient: redis,
      checkRoomStatus: false,
    });
    assert.equal(resExpired.valid, false);
    assert.equal(revokedEmitted, true);
    assert.equal(disconnected, true);

    // 2. Completed LiveInterview rejects workspace mutations
    let workspaceError = null;
    const activeSocket = {
      sessionId: "valid-sid",
      data: { verified: true, userId: "u-1", liveId: "room-done" },
      emit: (ev, data) => {
        if (ev === "workspace:error") workspaceError = data;
      },
    };
    const mockLiveModel = {
      findById: () => ({
        select: async () => ({ status: "completed", questions: [] }),
      }),
    };
    const resCompleted = await verifyActiveSessionAndRoom(activeSocket, {
      redisClient: redis,
      LiveInterviewModel: mockLiveModel,
      checkRoomStatus: true,
    });
    assert.equal(resCompleted.valid, false);
    assert.match(workspaceError?.message || "", /already completed/i);
  });
});
