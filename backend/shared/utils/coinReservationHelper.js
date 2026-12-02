import { createLogger } from "../logger.js";

const logger = createLogger("coin-reservation-helper");

export const REFUND_LEASE_MS = 2 * 60 * 1000;
export const BASE_REFUND_BACKOFF_MS = 60 * 1000;
export const MAX_REFUND_BACKOFF_MS = 60 * 60 * 1000;

export function computeRefundRetryAt(attempts = 1, nowMs = Date.now()) {
  const backoff = Math.min(
    MAX_REFUND_BACKOFF_MS,
    BASE_REFUND_BACKOFF_MS * Math.pow(2, Math.max(0, Number(attempts) - 1))
  );
  return new Date(nowMs + backoff);
}

/**
 * Validates that a refundCoins response represents an authoritative HTTP 200 success.
 * Rejects null, empty objects `{}`, `{ message: ... }`, `{ ok: false }`, and `{ success: false }`.
 */
export function isRefundConfirmed(refundRes) {
  return Boolean(
    refundRes &&
      typeof refundRes === "object" &&
      refundRes.ok === true &&
      refundRes.success === true
  );
}

/**
 * Executes a durable two-phase refund transition (`reserved -> refund_pending -> refunded`).
 * Leaves status as `"refund_pending"` with exponential backoff whenever Auth Service is unreachable
 * or returns an error, so background reconciliation never abandons unrefunded student coins.
 */
export async function executeTwoPhaseRefund({
  CoinReservationModel,
  reservationId,
  userId,
  action,
  sessionId,
  fencingToken = 1,
  refundCoinsFn,
}) {
  const refundLeaseExpiresAt = new Date(Date.now() + REFUND_LEASE_MS);
  const hasAtomic = typeof CoinReservationModel.findOneAndUpdate === "function";

  let attempts = 1;
  if (hasAtomic) {
    const claimed = await CoinReservationModel.findOneAndUpdate(
      { reservationId, status: "reserved", fencingToken },
      {
        $set: {
          status: "refund_pending",
          refundLeaseExpiresAt,
          nextRefundRetryAt: null,
        },
        $inc: { fencingToken: 1, refundAttempts: 1 },
      },
      { returnDocument: "after" }
    );
    if (!claimed) {
      const existing = await CoinReservationModel.findOne({ reservationId }).catch(() => null);
      if (existing && (existing.status === "completed" || existing.status === "refunded")) {
        return { status: existing.status, refundedBalance: undefined };
      }
      if (!existing) {
        return { status: "unknown", refundedBalance: undefined };
      }
      return { status: existing.status, refundedBalance: undefined };
    }
    attempts = Number(claimed.refundAttempts || 1);
  } else {
    const updateRes = await CoinReservationModel.updateOne(
      { reservationId, status: "reserved" },
      {
        $set: {
          status: "refund_pending",
          refundLeaseExpiresAt,
          nextRefundRetryAt: null,
          fencingToken: Number(fencingToken) + 1,
          refundAttempts: 1,
        },
      }
    );
    if (updateRes && updateRes.matchedCount === 0) {
      return { status: "unknown", refundedBalance: undefined };
    }
  }

  const refundRes = await refundCoinsFn({
    userId,
    action,
    reservationId,
    sessionId,
  });

  if (isRefundConfirmed(refundRes)) {
    await CoinReservationModel.updateOne(
      { reservationId, status: "refund_pending" },
      { $set: { status: "refunded", refundLeaseExpiresAt: null, nextRefundRetryAt: null } }
    ).catch(() => {});
    return { status: "refunded", refundedBalance: refundRes?.interviewCoin };
  }

  // Keep status as `"refund_pending"` and schedule exponential backoff retry
  await CoinReservationModel.updateOne(
    { reservationId, status: "refund_pending" },
    {
      $set: {
        refundLeaseExpiresAt: null,
        nextRefundRetryAt: computeRefundRetryAt(attempts),
      },
    }
  ).catch(() => {});

  return { status: "refund_pending", refundedBalance: undefined };
}

/**
 * Resolves a fenced late completion (`reserved` lease superseded before handler finished).
 * - Never transitions `"refund_pending"` back to `"completed"`, because the reconciler's HTTP
 *   refund call may already be in flight to Auth Service.
 * - For both `"refund_pending"` and `"refunded"`, re-debits cleanly under the distinct
 *   `:reclaim-<fencingToken>` idempotency key so the user is charged at most once.
 */
export async function resolveFencedLateCompletion({
  CoinReservationModel,
  reservationId,
  userId,
  action,
  sessionId,
  resourceId,
  responseSnapshot,
  fencingToken,
  deductCoinsFn,
  requiredCoins = 10,
}) {
  const latestResv = await CoinReservationModel.findOne({ reservationId }).catch(() => null);
  console.error("[ReconciliationAlert] Late completion blocked by fencing token:", {
    action,
    expectedFencingToken: fencingToken,
    currentStatus: latestResv?.status,
    currentFencingToken: latestResv?.fencingToken,
  });

  if (latestResv?.status === "completed") {
    return {
      recovered: false,
      statusCode: 409,
      body: {
        success: false,
        message: "Reservation was already finalized.",
      },
    };
  }

  if (latestResv?.status !== "refund_pending" && latestResv?.status !== "refunded") {
    return {
      recovered: false,
      statusCode: 409,
      body: {
        success: false,
        message: "Reservation lease expired or is no longer active. Please retry.",
      },
    };
  }

  const reclaimToken = Number(latestResv.fencingToken ?? Number(fencingToken) + 1);
  const reclaimReservationId = `${reservationId}:reclaim-${reclaimToken}`;
  try {
    const coinRes = await deductCoinsFn({
      userId,
      action,
      reservationId: reclaimReservationId,
      sessionId,
    });
    const finalSnapshot = { ...responseSnapshot, interviewCoin: coinRes?.interviewCoin };

    // Persist durable reclaim marker using a status-agnostic filter so concurrent
    // refund_pending -> refunded transitions mid-deduction cannot cause 0-match loss.
    const reclaimFilter = latestResv._id != null ? { _id: latestResv._id } : { reservationId };
    const reclaimPatch = {
      reclaimCompleted: true,
      reclaimReservationId,
      reclaimedAt: new Date(),
      responseSnapshot: finalSnapshot,
      ...(resourceId ? { resourceId: String(resourceId) } : {}),
    };

    let persistedDoc = null;
    let lastPersistErr = null;
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        if (typeof CoinReservationModel.findOneAndUpdate === "function") {
          persistedDoc = await CoinReservationModel.findOneAndUpdate(
            reclaimFilter,
            { $set: reclaimPatch },
            { returnDocument: "after" }
          );
        } else {
          await CoinReservationModel.updateOne(reclaimFilter, { $set: reclaimPatch });
          persistedDoc = { ...latestResv, ...reclaimPatch };
        }
        lastPersistErr = null;
        break;
      } catch (persistErr) {
        lastPersistErr = persistErr;
      }
    }

    if (lastPersistErr || !persistedDoc) {
      logger.error("Failed to persist late-completion reclaim marker", {
        action,
        reservationId,
        reclaimReservationId,
        reservationRecordId: latestResv._id != null ? String(latestResv._id) : null,
        currentStatus: latestResv.status,
        message: lastPersistErr?.message || "Reservation document not matched",
        code: lastPersistErr?.code,
      });
    }

    return { recovered: true, mode: "reclaimed", coinRes };
  } catch (reclaimErr) {
    if (reclaimErr?.status === 402) {
      return {
        recovered: false,
        statusCode: 402,
        body: {
          success: false,
          message: "Reservation lease expired and was refunded; insufficient coins to finalize.",
          interviewCoin: reclaimErr.data?.interviewCoin,
          required: reclaimErr.data?.required || requiredCoins,
        },
      };
    }
    return {
      recovered: false,
      statusCode: 409,
      body: {
        success: false,
        message: "Reservation lease expired and refund is in progress. Please retry.",
      },
    };
  }
}

/**
 * Reconciles stale `"reserved"` reservations and retries ALL unfinished `"refund_pending"` refunds
 * indefinitely with exponential backoff (never abandoning unrefunded student coins).
 */
export async function reconcileStaleReservations({
  CoinReservationModel,
  feature,
  action,
  leaseMs = 5 * 60 * 1000,
  findCreatedResourceFn,
  refundCoinsFn,
  logPrefix = feature,
}) {
  const now = new Date();
  const staleCutoff = new Date(now.getTime() - leaseMs);
  const hasAtomic = typeof CoinReservationModel.findOneAndUpdate === "function";

  const reservedQuery = hasAtomic
    ? {
        feature,
        status: "reserved",
        $or: [
          { leaseExpiresAt: { $lte: now } },
          { leaseExpiresAt: { $exists: false }, createdAt: { $lt: staleCutoff } },
        ],
      }
    : {
        feature,
        status: "reserved",
        createdAt: { $lt: staleCutoff },
      };

  const pendingRefundQuery = hasAtomic
    ? {
        feature,
        status: "refund_pending",
        $and: [
          {
            $or: [
              { refundLeaseExpiresAt: { $lte: now } },
              { refundLeaseExpiresAt: null },
              { refundLeaseExpiresAt: { $exists: false } },
            ],
          },
          {
            $or: [
              { nextRefundRetryAt: { $lte: now } },
              { nextRefundRetryAt: null },
              { nextRefundRetryAt: { $exists: false } },
            ],
          },
        ],
      }
    : {
        feature,
        status: "refund_pending",
      };

  const [staleReserved, staleRefundPending] = await Promise.all([
    CoinReservationModel.find(reservedQuery).sort({ createdAt: 1 }).limit(50),
    CoinReservationModel.find(pendingRefundQuery).sort({ createdAt: 1 }).limit(50),
  ]);

  let completed = 0;
  let refunded = 0;
  const checked = (staleReserved?.length || 0) + (staleRefundPending?.length || 0);

  if (checked === 0) {
    return { checked: 0, completed: 0, refunded: 0 };
  }

  // Pass A: Reconcile expired `"reserved"` records
  for (const resv of staleReserved || []) {
    try {
      if (resv.leaseExpiresAt && new Date(resv.leaseExpiresAt) > now) {
        continue;
      }

      const expectedToken = Number(resv.fencingToken ?? 1);
      const existingResource = findCreatedResourceFn ? await findCreatedResourceFn(resv) : null;

      if (existingResource) {
        if (hasAtomic) {
          const done = await CoinReservationModel.findOneAndUpdate(
            { _id: resv._id, status: "reserved", fencingToken: expectedToken },
            {
              $set: { status: "completed", resourceId: String(existingResource._id) },
              $inc: { fencingToken: 1 },
            },
            { returnDocument: "after" }
          );
          if (done) completed++;
        } else {
          await CoinReservationModel.updateOne(
            { _id: resv._id, status: "reserved" },
            { $set: { status: "completed", resourceId: String(existingResource._id) } }
          );
          completed++;
        }
        continue;
      }

      const refundLeaseExpiresAt = new Date(Date.now() + REFUND_LEASE_MS);
      if (hasAtomic) {
        const claimed = await CoinReservationModel.findOneAndUpdate(
          { _id: resv._id, status: "reserved", fencingToken: expectedToken },
          {
            $set: { status: "refund_pending", refundLeaseExpiresAt, nextRefundRetryAt: null },
            $inc: { fencingToken: 1, refundAttempts: 1 },
          },
          { returnDocument: "after" }
        );
        if (!claimed) continue;

        const attempts = Number(claimed.refundAttempts || 1);
        const refundRes = await refundCoinsFn({
          userId: resv.userId,
          action,
          reservationId: resv.reservationId,
        });
        if (isRefundConfirmed(refundRes)) {
          await CoinReservationModel.updateOne(
            { _id: resv._id, status: "refund_pending" },
            { $set: { status: "refunded", refundLeaseExpiresAt: null, nextRefundRetryAt: null } }
          );
          refunded++;
        } else {
          await CoinReservationModel.updateOne(
            { _id: resv._id, status: "refund_pending" },
            {
              $set: {
                refundLeaseExpiresAt: null,
                nextRefundRetryAt: computeRefundRetryAt(attempts),
              },
            }
          );
        }
      } else {
        await CoinReservationModel.updateOne(
          { _id: resv._id, status: "reserved" },
          {
            $set: {
              status: "refund_pending",
              refundLeaseExpiresAt,
              nextRefundRetryAt: null,
              fencingToken: expectedToken + 1,
              refundAttempts: 1,
            },
          }
        );
        const refundRes = await refundCoinsFn({
          userId: resv.userId,
          action,
          reservationId: resv.reservationId,
        });
        if (isRefundConfirmed(refundRes)) {
          await CoinReservationModel.updateOne(
            { _id: resv._id, status: "refund_pending" },
            { $set: { status: "refunded", refundLeaseExpiresAt: null, nextRefundRetryAt: null } }
          );
          refunded++;
        } else {
          await CoinReservationModel.updateOne(
            { _id: resv._id, status: "refund_pending" },
            {
              $set: {
                refundLeaseExpiresAt: null,
                nextRefundRetryAt: computeRefundRetryAt(1),
              },
            }
          );
        }
      }
    } catch (err) {
      console.warn(`${logPrefix} reservation reconciliation warning:`, err.message);
    }
  }

  // Pass B: Unbounded retry for unfinished `"refund_pending"` records with exponential backoff
  for (const resv of staleRefundPending || []) {
    try {
      if (resv.refundLeaseExpiresAt && new Date(resv.refundLeaseExpiresAt) > now) {
        continue;
      }
      if (resv.nextRefundRetryAt && new Date(resv.nextRefundRetryAt) > now) {
        continue;
      }

      const attempts = Number(resv.refundAttempts || 0);
      const expectedToken = Number(resv.fencingToken ?? 1);
      const nextLease = new Date(Date.now() + REFUND_LEASE_MS);
      let nextAttemptCount = attempts + 1;

      if (hasAtomic) {
        const claimed = await CoinReservationModel.findOneAndUpdate(
          {
            _id: resv._id,
            status: "refund_pending",
            fencingToken: expectedToken,
          },
          {
            $set: { refundLeaseExpiresAt: nextLease, nextRefundRetryAt: null },
            $inc: { refundAttempts: 1 },
          },
          { returnDocument: "after" }
        );
        if (!claimed) continue;
        nextAttemptCount = Number(claimed.refundAttempts ?? nextAttemptCount);
      } else {
        const resUpd = await CoinReservationModel.updateOne(
          { _id: resv._id, status: "refund_pending" },
          { $set: { refundLeaseExpiresAt: nextLease, nextRefundRetryAt: null, refundAttempts: nextAttemptCount } }
        );
        if (resUpd && resUpd.matchedCount === 0) continue;
      }

      const refundRes = await refundCoinsFn({
        userId: resv.userId,
        action,
        reservationId: resv.reservationId,
      });

      if (isRefundConfirmed(refundRes)) {
        await CoinReservationModel.updateOne(
          { _id: resv._id, status: "refund_pending" },
          { $set: { status: "refunded", refundLeaseExpiresAt: null, nextRefundRetryAt: null } }
        );
        refunded++;
      } else {
        await CoinReservationModel.updateOne(
          { _id: resv._id, status: "refund_pending" },
          {
            $set: {
              refundLeaseExpiresAt: null,
              nextRefundRetryAt: computeRefundRetryAt(nextAttemptCount),
            },
          }
        );
      }
    } catch (err) {
      console.warn(`${logPrefix} pending-refund retry warning:`, err.message);
    }
  }

  return { checked, completed, refunded };
}
