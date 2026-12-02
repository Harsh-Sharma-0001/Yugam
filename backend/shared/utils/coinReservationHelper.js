export const REFUND_LEASE_MS = 2 * 60 * 1000;
export const MAX_REFUND_ATTEMPTS = 10;

/**
 * Validates that a refundCoins response represents an authoritative success.
 * Treats null, non-objects, `{ ok: false }`, and `{ success: false }` as failures.
 */
export function isRefundConfirmed(refundRes) {
  return Boolean(
    refundRes &&
      typeof refundRes === "object" &&
      refundRes.ok !== false &&
      refundRes.success !== false
  );
}

/**
 * Executes a durable two-phase refund transition (`reserved -> refund_pending -> refunded`).
 * Leaves status as `"refund_pending"` whenever Auth Service is unreachable or returns an error
 * so background reconciliation retries safely until Auth confirms the idempotent refund.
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

  let claimed = null;
  if (hasAtomic) {
    claimed = await CoinReservationModel.findOneAndUpdate(
      { reservationId, status: "reserved", fencingToken },
      {
        $set: { status: "refund_pending", refundLeaseExpiresAt },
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
      // Existing refund_pending already queued for reconciler retry
      return { status: existing.status, refundedBalance: undefined };
    }
  } else {
    const updateRes = await CoinReservationModel.updateOne(
      { reservationId, status: "reserved" },
      {
        $set: {
          status: "refund_pending",
          refundLeaseExpiresAt,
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
      { $set: { status: "refunded", refundLeaseExpiresAt: null } }
    ).catch(() => {});
    return { status: "refunded", refundedBalance: refundRes?.interviewCoin };
  }

  return { status: "refund_pending", refundedBalance: undefined };
}

/**
 * Reconciles stale `"reserved"` reservations and retries unfinished `"refund_pending"` refunds.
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
        refundAttempts: { $lt: MAX_REFUND_ATTEMPTS },
        $or: [
          { refundLeaseExpiresAt: { $lte: now } },
          { refundLeaseExpiresAt: null },
          { refundLeaseExpiresAt: { $exists: false } },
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
            $set: { status: "refund_pending", refundLeaseExpiresAt },
            $inc: { fencingToken: 1, refundAttempts: 1 },
          },
          { returnDocument: "after" }
        );
        if (!claimed) continue;

        const refundRes = await refundCoinsFn({
          userId: resv.userId,
          action,
          reservationId: resv.reservationId,
        });
        if (isRefundConfirmed(refundRes)) {
          await CoinReservationModel.updateOne(
            { _id: resv._id, status: "refund_pending" },
            { $set: { status: "refunded", refundLeaseExpiresAt: null } }
          );
          refunded++;
        }
      } else {
        await CoinReservationModel.updateOne(
          { _id: resv._id, status: "reserved" },
          {
            $set: {
              status: "refund_pending",
              refundLeaseExpiresAt,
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
            { $set: { status: "refunded", refundLeaseExpiresAt: null } }
          );
          refunded++;
        }
      }
    } catch (err) {
      console.warn(`${logPrefix} reservation reconciliation warning:`, err.message);
    }
  }

  // Pass B: Retry unfinished `"refund_pending"` records once their refund lease expires
  for (const resv of staleRefundPending || []) {
    try {
      if (resv.refundLeaseExpiresAt && new Date(resv.refundLeaseExpiresAt) > now) {
        continue;
      }
      const attempts = Number(resv.refundAttempts || 0);
      if (attempts >= MAX_REFUND_ATTEMPTS) {
        continue;
      }

      const expectedToken = Number(resv.fencingToken ?? 1);
      const nextLease = new Date(Date.now() + REFUND_LEASE_MS);
      let nextAttemptCount = attempts + 1;

      if (hasAtomic) {
        const claimed = await CoinReservationModel.findOneAndUpdate(
          {
            _id: resv._id,
            status: "refund_pending",
            fencingToken: expectedToken,
            refundAttempts: { $lt: MAX_REFUND_ATTEMPTS },
          },
          {
            $set: { refundLeaseExpiresAt: nextLease },
            $inc: { refundAttempts: 1 },
          },
          { returnDocument: "after" }
        );
        if (!claimed) continue;
        nextAttemptCount = Number(claimed.refundAttempts ?? nextAttemptCount);
      } else {
        const resUpd = await CoinReservationModel.updateOne(
          { _id: resv._id, status: "refund_pending" },
          { $set: { refundLeaseExpiresAt: nextLease, refundAttempts: nextAttemptCount } }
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
          { $set: { status: "refunded", refundLeaseExpiresAt: null } }
        );
        refunded++;
      } else if (nextAttemptCount >= MAX_REFUND_ATTEMPTS) {
        await CoinReservationModel.updateOne(
          { _id: resv._id, status: "refund_pending" },
          { $set: { status: "failed" } }
        );
      }
    } catch (err) {
      console.warn(`${logPrefix} pending-refund retry warning:`, err.message);
    }
  }

  return { checked, completed, refunded };
}
