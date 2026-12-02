import crypto from "crypto";
import razorpay from "../configs/razorpay.js";
import Billing from "../models/billing.model.js";
import { createLogger } from "../../../shared/logger.js";

const logger = createLogger("billing-service");

const PLANS = {
    starter: {
        amount: 199,
        interviewCoins: 300,
    },
};

const RAZORPAY_TIMEOUT_MS = 10_000;
const STALE_LOCK_WINDOW_MS = 30_000;

/**
 * Wraps an asynchronous call with a clean timeout that always clears its timer.
 */
async function withTimeout(promiseFactory, timeoutMs = RAZORPAY_TIMEOUT_MS, label = "Operation") {
    let timer;
    try {
        return await Promise.race([
            promiseFactory(),
            new Promise((_, reject) => {
                timer = setTimeout(() => reject(new Error(`${label} timed out after ${timeoutMs}ms`)), timeoutMs);
            }),
        ]);
    } finally {
        if (timer) clearTimeout(timer);
    }
}

/**
 * Constant-time hex signature comparison.
 */
function timingSafeEqualHex(expectedHex, providedHex) {
    if (!expectedHex || !providedHex || typeof expectedHex !== "string" || typeof providedHex !== "string") {
        return false;
    }
    const a = Buffer.from(expectedHex, "utf8");
    const b = Buffer.from(providedHex, "utf8");
    if (a.length !== b.length) return false;
    return crypto.timingSafeEqual(a, b);
}

/**
 * Validates an authoritative Razorpay payment entity against a local Billing order.
 */
export function validateCapturedPayment(payment, order) {
    if (!payment || typeof payment !== "object") {
        return { valid: false, terminalFailure: false, reason: "Missing authoritative payment details from Razorpay." };
    }

    if (payment.order_id !== order.razorpayOrderId) {
        return { valid: false, terminalFailure: false, reason: "Payment order_id mismatch." };
    }

    if (String(payment.currency || "").toUpperCase() !== "INR") {
        return { valid: false, terminalFailure: false, reason: `Unsupported payment currency: ${payment.currency}` };
    }

    const expectedAmountPaise = Math.round(Number(order.amountInr ?? order.amount) * 100);
    if (Number(payment.amount) !== expectedAmountPaise) {
        return {
            valid: false,
            terminalFailure: false,
            reason: `Payment amount mismatch (expected ${expectedAmountPaise} paise, got ${payment.amount}).`,
        };
    }

    if (payment.status === "failed") {
        return {
            valid: false,
            terminalFailure: true,
            reason: payment.error_description || payment.error_reason || "Payment failed at Razorpay.",
        };
    }

    if (payment.status !== "captured") {
        return {
            valid: false,
            terminalFailure: false,
            reason: `Payment not captured yet (status: ${payment.status}). Coins are only credited after capture.`,
        };
    }

    return { valid: true };
}

/**
 * Credits coins idempotently via the internal Auth Service endpoint.
 */
async function creditCoinsIdempotently({ userId, amount, idempotencyKey, sessionId, fetchFn = globalThis.fetch }) {
    const authServiceUrl = process.env.AUTH_SERVICE_URL || "http://localhost:8001";
    const internalSecret = process.env.INTERNAL_SERVICE_SECRET || "";

    let authRes;
    try {
        authRes = await fetchFn(`${authServiceUrl}/add-coins`, {
            method: "POST",
            headers: {
                "Content-Type": "application/json",
                "x-internal-service-key": internalSecret,
            },
            body: JSON.stringify({
                userId: String(userId),
                amount,
                idempotencyKey,
                sessionId: sessionId || undefined,
            }),
            signal: AbortSignal.timeout(RAZORPAY_TIMEOUT_MS),
        });
    } catch (err) {
        if (err?.name === "TimeoutError" || err?.name === "AbortError") {
            err.isTimeout = true;
        }
        throw err;
    }

    if (!authRes.ok) {
        const errorText = await authRes.text();
        throw new Error(`Auth service returned ${authRes.status}: ${errorText}`);
    }

    return await authRes.json();
}

/**
 * Acquires an atomic processing lock and completes coin crediting + order finalization.
 */
async function lockAndCreditOrder({
    BillingModel,
    order,
    paymentId,
    signature,
    sessionId,
    webhookEventId,
    allowExpired = false,
    fetchFn = globalThis.fetch,
}) {
    const staleThreshold = new Date(Date.now() - STALE_LOCK_WINDOW_MS);
    const setFields = {
        status: "processing",
        processingStartedAt: new Date(),
    };
    if (paymentId) setFields.razorpayPaymentId = paymentId;
    if (signature) setFields.razorpaySignature = signature;
    if (allowExpired && order?.status === "expired") {
        setFields.reopenedFromExpired = true;
    }

    const claimableFilter = allowExpired
        ? [
              { status: "created" },
              { status: "expired" },
              { status: "processing", processingStartedAt: { $lt: staleThreshold } },
          ]
        : [
              { status: "created" },
              { status: "processing", processingStartedAt: { $lt: staleThreshold } },
          ];

    const lockedOrder = await BillingModel.findOneAndUpdate(
        {
            _id: order._id,
            $or: claimableFilter,
        },
        { $set: setFields },
        { returnDocument: "after" }
    );

    if (!lockedOrder) {
        const latest = await BillingModel.findById(order._id);
        return { locked: false, latestOrder: latest };
    }

    return { locked: true, lockedOrder };
}

export const createOrder = async (req, res) => {
    try {
        const { planId } = req.body;
        const userId = req.headers["x-user-id"];
        const plan = PLANS[planId];

        if (!plan) {
            return res.status(400).json({
                success: false,
                message: "Invalid plan",
            });
        }

        const order = await withTimeout(
            () =>
                razorpay.orders.create({
                    amount: plan.amount * 100,
                    currency: "INR",
                    receipt: `receipt_${Date.now()}`,
                }),
            RAZORPAY_TIMEOUT_MS,
            "Razorpay order creation"
        );

        await Billing.create({
            userId,
            amount: plan.amount,
            interviewCoins: plan.interviewCoins,
            razorpayOrderId: order.id,
            status: "created",
        });

        return res.status(201).json({
            success: true,
            order,
        });
    } catch (error) {
        console.error("createOrder error:", error.message);
        return res.status(500).json({
            success: false,
            message: "Failed to create order",
        });
    }
};

export function createVerifyPaymentHandler({
    razorpayClient = razorpay,
    BillingModel = Billing,
    fetchFn = globalThis.fetch,
} = {}) {
    return async (req, res) => {
        try {
            const userId = req.headers["x-user-id"];
            if (!userId) {
                return res.status(401).json({
                    success: false,
                    message: "Unauthorized: Missing user authentication",
                });
            }

            const {
                razorpay_order_id,
                razorpay_payment_id,
                razorpay_signature,
            } = req.body || {};

            if (!razorpay_order_id || !razorpay_payment_id || !razorpay_signature) {
                return res.status(400).json({
                    success: false,
                    message: "Missing payment verification parameters",
                });
            }

            // Query stored order record using both razorpayOrderId and authenticated userId
            const existingOrder = await BillingModel.findOne({
                razorpayOrderId: razorpay_order_id,
                userId,
            });

            if (!existingOrder) {
                return res.status(404).json({
                    success: false,
                    message: "Order not found or does not belong to the authenticated user.",
                });
            }

            // Step A — Signature Check WITHOUT mutating order status to "failed" on bad signature (Issue 04)
            const genSign = crypto
                .createHmac("sha256", process.env.RAZORPAY_KEY_SECRET || "")
                .update(`${existingOrder.razorpayOrderId}|${razorpay_payment_id}`)
                .digest("hex");

            if (!timingSafeEqualHex(genSign, razorpay_signature)) {
                return res.status(400).json({
                    success: false,
                    message: "Payment verification failed",
                });
            }

            // Step B — Check current terminal states
            if (existingOrder.status === "paid") {
                return res.status(200).json({
                    success: true,
                    message: "Payment already verified and credited.",
                });
            }
            if (existingOrder.status === "failed") {
                return res.status(400).json({
                    success: false,
                    message: "Payment failed and cannot be credited.",
                });
            }
            if (existingOrder.status === "expired") {
                return res.status(410).json({
                    success: false,
                    message: "Order has expired. Please initiate a new payment.",
                });
            }

            // Step C — Atomic Lock (created / stale processing -> processing, 30s stale recovery)
            const lockResult = await lockAndCreditOrder({
                BillingModel,
                order: existingOrder,
                paymentId: razorpay_payment_id,
                signature: razorpay_signature,
                fetchFn,
            });

            if (!lockResult.locked) {
                // Issue 05 & P2-01: Re-fetch latest state and respond explicitly per status
                const latest = lockResult.latestOrder;
                if (latest?.status === "paid") {
                    return res.status(200).json({
                        success: true,
                        message: "Payment already verified and credited.",
                    });
                }
                if (latest?.status === "failed") {
                    return res.status(400).json({
                        success: false,
                        message: latest.failureReason || "Payment has failed.",
                    });
                }
                if (latest?.status === "expired") {
                    return res.status(410).json({
                        success: false,
                        message: "Order has expired. Please initiate a new payment.",
                    });
                }
                return res.status(202).json({
                    success: false,
                    message: "Payment verification is currently in progress. Please retry shortly.",
                });
            }

            const paymentOrder = lockResult.lockedOrder;

            // Step D — Server-Side Authoritative Capture Verification via Razorpay API (Issue 01)
            let rzpPayment;
            try {
                rzpPayment = await withTimeout(
                    () => razorpayClient.payments.fetch(razorpay_payment_id),
                    RAZORPAY_TIMEOUT_MS,
                    "Razorpay payment fetch"
                );
            } catch (fetchErr) {
                console.error("Razorpay payment fetch failed:", fetchErr.message);
                // Release lock back to "created" so user can safely retry when Razorpay responds
                await BillingModel.findOneAndUpdate(
                    { _id: paymentOrder._id, userId, status: "processing" },
                    {
                        $set: { status: "created" },
                        $unset: { processingStartedAt: 1, razorpayPaymentId: 1, razorpaySignature: 1 },
                    }
                );
                return res.status(502).json({
                    success: false,
                    message: "Unable to verify payment status with payment gateway. Please retry shortly.",
                });
            }

            const validation = validateCapturedPayment(rzpPayment, paymentOrder);
            if (!validation.valid) {
                const updateDoc = {
                    $set: { status: "created" },
                    $unset: { processingStartedAt: 1, razorpayPaymentId: 1, razorpaySignature: 1 },
                };
                if (validation.terminalFailure) {
                    updateDoc.$set.lastPaymentError = validation.reason;
                    if (razorpay_payment_id) {
                        updateDoc.$addToSet = { failedPaymentIds: String(razorpay_payment_id) };
                    }
                }
                // Never permanently lock out a retryable Razorpay order on a single failed payment attempt (Concern 3)
                await BillingModel.findOneAndUpdate(
                    { _id: paymentOrder._id, userId, status: "processing" },
                    updateDoc
                );
                return res.status(400).json({
                    success: false,
                    message: validation.reason,
                });
            }

            // Step E — Idempotent Credit Call to Auth Service
            const sessionId = req.headers["x-session-id"] || req.cookies?.session;
            let authData;
            try {
                authData = await creditCoinsIdempotently({
                    userId: paymentOrder.userId,
                    amount: paymentOrder.interviewCoins,
                    idempotencyKey: existingOrder.razorpayOrderId,
                    sessionId,
                    fetchFn,
                });
            } catch (authError) {
                console.error("Failed to credit coins in Auth Service:", authError.message);
                // Leave in "processing" for safe retry or background reconciliation
                const status = authError?.isTimeout ? 504 : 502;
                return res.status(status).json({
                    success: false,
                    message: authError?.isTimeout
                        ? "Coin crediting service timed out. Please retry shortly."
                        : "Payment processing error with coin credit. Please retry shortly or contact support.",
                });
            }

            // Step F — Finalize to "paid"
            await BillingModel.findOneAndUpdate(
                { _id: paymentOrder._id, userId },
                {
                    $set: {
                        status: "paid",
                        paidAt: new Date(),
                        razorpayPaymentId: razorpay_payment_id,
                    },
                }
            );

            return res.status(200).json({
                success: true,
                message: "Payment verified and coins credited successfully",
                interviewCoin: authData?.interviewCoin,
            });
        } catch (error) {
            logger.error("verifyPayment failed", {
                message: error?.message,
                code: error?.code,
            });
            return res.status(500).json({
                success: false,
                message: "Payment verification failed",
            });
        }
    };
}

export const verifyPayment = createVerifyPaymentHandler();

/**
 * Signed Razorpay Webhook Handler (POST /webhook/razorpay) (Issue 02).
 * Uses exact raw request body bytes for HMAC-SHA256 verification against RAZORPAY_WEBHOOK_SECRET.
 */
export function createRazorpayWebhookHandler({
    razorpayClient = razorpay,
    BillingModel = Billing,
    fetchFn = globalThis.fetch,
} = {}) {
    return async (req, res) => {
        try {
            const webhookSecret = process.env.RAZORPAY_WEBHOOK_SECRET;
            if (!webhookSecret) {
                console.error("RAZORPAY_WEBHOOK_SECRET is not configured.");
                return res.status(500).json({
                    success: false,
                    message: "Webhook secret is not configured.",
                });
            }

            const signature = req.headers["x-razorpay-signature"];
            if (!signature) {
                return res.status(400).json({
                    success: false,
                    message: "Missing X-Razorpay-Signature header.",
                });
            }

            const rawBodyBuffer = Buffer.isBuffer(req.rawBody)
                ? req.rawBody
                : Buffer.isBuffer(req.body)
                    ? req.body
                    : Buffer.from(typeof req.body === "string" ? req.body : JSON.stringify(req.body || {}), "utf8");

            const expectedSignature = crypto
                .createHmac("sha256", webhookSecret)
                .update(rawBodyBuffer)
                .digest("hex");

            if (!timingSafeEqualHex(expectedSignature, String(signature))) {
                return res.status(400).json({
                    success: false,
                    message: "Invalid webhook signature.",
                });
            }

            let payload;
            try {
                payload = Buffer.isBuffer(req.body)
                    ? JSON.parse(req.body.toString("utf8"))
                    : typeof req.body === "string"
                        ? JSON.parse(req.body)
                        : req.body;
            } catch {
                return res.status(400).json({
                    success: false,
                    message: "Malformed webhook JSON payload.",
                });
            }

            const event = payload?.event;
            const eventId =
                req.headers["x-razorpay-event-id"] ||
                payload?.id ||
                `${event || "unknown"}:${payload?.payload?.payment?.entity?.id || payload?.payload?.order?.entity?.id || payload?.created_at || Date.now()}`;

            const paymentEntity = payload?.payload?.payment?.entity;
            const orderEntity = payload?.payload?.order?.entity;
            const orderId = paymentEntity?.order_id || orderEntity?.id;

            if (!orderId) {
                return res.status(200).json({ success: true, ignored: true, reason: "No order ID in webhook event" });
            }

            const existingOrder = await BillingModel.findOne({ razorpayOrderId: orderId });
            if (!existingOrder) {
                return res.status(200).json({ success: true, ignored: true, reason: "Order not registered" });
            }

            if (Array.isArray(existingOrder.webhookEventsProcessed) && existingOrder.webhookEventsProcessed.includes(eventId)) {
                return res.status(200).json({ success: true, duplicate: true });
            }

            if (event === "payment.captured" || event === "order.paid") {
                if (existingOrder.status === "paid") {
                    await BillingModel.updateOne(
                        { _id: existingOrder._id },
                        { $addToSet: { webhookEventsProcessed: String(eventId) } }
                    );
                    return res.status(200).json({ success: true, duplicate: true });
                }

                // Resolve authoritative payment entity if order.paid arrived without paymentEntity
                let authoritativePayment = paymentEntity;
                if (!authoritativePayment && orderEntity) {
                    const expectedPaise = Math.round(Number(existingOrder.amountInr ?? existingOrder.amount) * 100);
                    if (
                        orderEntity.id !== existingOrder.razorpayOrderId ||
                        orderEntity.status !== "paid" ||
                        Number(orderEntity.amount_paid) !== expectedPaise ||
                        String(orderEntity.currency || "").toUpperCase() !== "INR"
                    ) {
                        return res.status(400).json({ success: false, message: "Invalid order.paid payload." });
                    }
                    // Try fetching payments for paymentId tracking if client is available
                    try {
                        const orderPayments = await withTimeout(
                            () => razorpayClient.orders.fetchPayments(existingOrder.razorpayOrderId),
                            RAZORPAY_TIMEOUT_MS,
                            "Razorpay order payments fetch"
                        );
                        authoritativePayment = orderPayments?.items?.find((p) => p.status === "captured");
                    } catch {
                        // Proceed with validated orderEntity if fetch fails
                    }
                }

                if (authoritativePayment) {
                    const validation = validateCapturedPayment(authoritativePayment, existingOrder);
                    if (!validation.valid) {
                        return res.status(400).json({ success: false, message: validation.reason });
                    }
                }

                const paymentId = authoritativePayment?.id || paymentEntity?.id;
                const lockResult = await lockAndCreditOrder({
                    BillingModel,
                    order: existingOrder,
                    paymentId,
                    allowExpired: true,
                    fetchFn,
                });

                if (!lockResult.locked) {
                    const latest = lockResult.latestOrder;
                    if (latest?.status === "paid") {
                        await BillingModel.updateOne(
                            { _id: existingOrder._id },
                            { $addToSet: { webhookEventsProcessed: String(eventId) } }
                        );
                        return res.status(200).json({ success: true, duplicate: true });
                    }
                    return res.status(202).json({
                        success: false,
                        message: "Order verification currently in progress.",
                    });
                }

                try {
                    await creditCoinsIdempotently({
                        userId: lockResult.lockedOrder.userId,
                        amount: lockResult.lockedOrder.interviewCoins,
                        idempotencyKey: existingOrder.razorpayOrderId,
                        fetchFn,
                    });
                } catch (authErr) {
                    console.error("Webhook failed to credit coins in Auth Service:", authErr.message);
                    return res.status(502).json({
                        success: false,
                        message: "Auth service credit failed; webhook should be retried.",
                    });
                }

                const finalizeSet = {
                    status: "paid",
                    paidAt: new Date(),
                };
                if (paymentId) finalizeSet.razorpayPaymentId = paymentId;

                await BillingModel.findOneAndUpdate(
                    { _id: lockResult.lockedOrder._id },
                    {
                        $set: finalizeSet,
                        $addToSet: { webhookEventsProcessed: String(eventId) },
                    }
                );

                return res.status(200).json({
                    success: true,
                    credited: true,
                });
            }

            if (event === "payment.failed") {
                // Record the failed attempt without permanently failing the order so user retries can still succeed (Concern 3)
                const failedPaymentId = paymentEntity?.id ? String(paymentEntity.id) : null;
                const failReason =
                    paymentEntity?.error_description ||
                    paymentEntity?.error_reason ||
                    "Payment failed via Razorpay webhook.";

                if (existingOrder.status === "created" || existingOrder.status === "processing") {
                    const addToSetFields = { webhookEventsProcessed: String(eventId) };
                    if (failedPaymentId) {
                        addToSetFields.failedPaymentIds = failedPaymentId;
                    }
                    await BillingModel.findOneAndUpdate(
                        { _id: existingOrder._id, status: { $in: ["created", "processing"] } },
                        {
                            $set: {
                                status: "created",
                                lastPaymentError: failReason,
                            },
                            $unset: { processingStartedAt: 1, razorpayPaymentId: 1, razorpaySignature: 1 },
                            $addToSet: addToSetFields,
                        }
                    );
                } else {
                    await BillingModel.updateOne(
                        { _id: existingOrder._id },
                        { $addToSet: { webhookEventsProcessed: String(eventId) } }
                    );
                }
                return res.status(200).json({ success: true });
            }

            return res.status(200).json({ success: true, ignored: true });
        } catch (error) {
            logger.error("razorpayWebhook failed", {
                message: error?.message,
                code: error?.code,
            });
            return res.status(500).json({
                success: false,
                message: "Webhook processing failed",
            });
        }
    };
}

export const razorpayWebhook = createRazorpayWebhookHandler();

/**
 * Background reconciliation worker for unresolved orders older than 2 minutes (< 24h old).
 */
export function createReconcilePendingOrders({
    razorpayClient = razorpay,
    BillingModel = Billing,
    fetchFn = globalThis.fetch,
} = {}) {
    return async () => {
        const now = Date.now();
        const twoMinutesAgo = new Date(now - 2 * 60 * 1000);
        const twentyFourHoursAgo = new Date(now - 24 * 60 * 60 * 1000);

        const unresolvedOrders = await BillingModel.find({
            status: { $in: ["created", "processing"] },
            createdAt: { $lt: twoMinutesAgo, $gt: twentyFourHoursAgo },
        })
            .sort({ lastReconciledAt: 1, createdAt: 1 })
            .limit(50);

        if (!unresolvedOrders || unresolvedOrders.length === 0) {
            return { checked: 0, credited: 0, failed: 0 };
        }

        let credited = 0;
        let failed = 0;

        for (const order of unresolvedOrders) {
            try {
                await BillingModel.updateOne(
                    { _id: order._id },
                    {
                        $inc: { reconciliationAttempts: 1 },
                        $set: { lastReconciledAt: new Date() },
                    }
                );

                const orderPayments = await withTimeout(
                    () => razorpayClient.orders.fetchPayments(order.razorpayOrderId),
                    RAZORPAY_TIMEOUT_MS,
                    "Razorpay reconciliation fetchPayments"
                );

                const items = Array.isArray(orderPayments?.items) ? orderPayments.items : [];
                const capturedPayment = items.find((p) => validateCapturedPayment(p, order).valid);

                if (capturedPayment) {
                    const lockResult = await lockAndCreditOrder({
                        BillingModel,
                        order,
                        paymentId: capturedPayment.id,
                        fetchFn,
                    });

                    if (lockResult.locked) {
                        await creditCoinsIdempotently({
                            userId: lockResult.lockedOrder.userId,
                            amount: lockResult.lockedOrder.interviewCoins,
                            idempotencyKey: order.razorpayOrderId,
                            fetchFn,
                        });

                        await BillingModel.findOneAndUpdate(
                            { _id: lockResult.lockedOrder._id },
                            {
                                $set: {
                                    status: "paid",
                                    paidAt: new Date(),
                                    razorpayPaymentId: capturedPayment.id,
                                },
                            }
                        );
                        credited++;
                    }
                } else if (items.length > 0) {
                    const failedPayment = items.find((p) => p.status === "failed");
                    if (failedPayment) {
                        const addToSetFields = failedPayment.id
                            ? { failedPaymentIds: String(failedPayment.id) }
                            : undefined;
                        await BillingModel.updateOne(
                            { _id: order._id, status: { $in: ["created", "processing"] } },
                            {
                                $set: {
                                    lastPaymentError: failedPayment.error_description || failedPayment.error_reason || "Payment attempt failed.",
                                },
                                ...(addToSetFields ? { $addToSet: addToSetFields } : {}),
                            }
                        );
                    }
                }
            } catch (err) {
                console.warn(`Billing reconciliation warning for order ${order.razorpayOrderId}:`, err.message);
            }
        }

        return { checked: unresolvedOrders.length, credited, failed };
    };
}

export const reconcilePendingOrders = createReconcilePendingOrders();

/**
 * Slow hourly reconciliation worker for unresolved orders >= 24h old (Concern 4):
 * - Reconciles orders 24h..7d old against Razorpay and credits any late capture.
 * - Marks orders > 7 days old with no captured payments as "expired" for admin review.
 */
export function createReconcileOlderPendingOrders({
    razorpayClient = razorpay,
    BillingModel = Billing,
    fetchFn = globalThis.fetch,
} = {}) {
    return async () => {
        const now = Date.now();
        const twentyFourHoursAgo = new Date(now - 24 * 60 * 60 * 1000);
        const sevenDaysAgo = new Date(now - 7 * 24 * 60 * 60 * 1000);

        const olderOrders = await BillingModel.find({
            status: { $in: ["created", "processing"] },
            createdAt: { $lte: twentyFourHoursAgo },
        })
            .sort({ lastReconciledAt: 1, createdAt: 1 })
            .limit(50);

        if (!olderOrders || olderOrders.length === 0) {
            return { checked: 0, credited: 0, expired: 0 };
        }

        let credited = 0;
        let expired = 0;

        for (const order of olderOrders) {
            try {
                await BillingModel.updateOne(
                    { _id: order._id },
                    {
                        $inc: { reconciliationAttempts: 1 },
                        $set: { lastReconciledAt: new Date() },
                    }
                );

                const orderPayments = await withTimeout(
                    () => razorpayClient.orders.fetchPayments(order.razorpayOrderId),
                    RAZORPAY_TIMEOUT_MS,
                    "Razorpay slow reconciliation fetchPayments"
                );

                const items = Array.isArray(orderPayments?.items) ? orderPayments.items : [];
                const capturedPayment = items.find((p) => validateCapturedPayment(p, order).valid);

                if (capturedPayment) {
                    const lockResult = await lockAndCreditOrder({
                        BillingModel,
                        order,
                        paymentId: capturedPayment.id,
                        fetchFn,
                    });

                    if (lockResult.locked) {
                        await creditCoinsIdempotently({
                            userId: lockResult.lockedOrder.userId,
                            amount: lockResult.lockedOrder.interviewCoins,
                            idempotencyKey: order.razorpayOrderId,
                            fetchFn,
                        });

                        await BillingModel.findOneAndUpdate(
                            { _id: lockResult.lockedOrder._id },
                            {
                                $set: {
                                    status: "paid",
                                    paidAt: new Date(),
                                    razorpayPaymentId: capturedPayment.id,
                                },
                            }
                        );
                        credited++;
                    }
                } else if (new Date(order.createdAt).getTime() <= sevenDaysAgo.getTime()) {
                    await BillingModel.findOneAndUpdate(
                        { _id: order._id, status: { $in: ["created", "processing"] } },
                        {
                            $set: {
                                status: "expired",
                                failedAt: new Date(),
                                failureReason: "Order expired after 7 days without a captured payment.",
                            },
                            $unset: { processingStartedAt: 1, razorpayPaymentId: 1, razorpaySignature: 1 },
                        }
                    );
                    expired++;
                }
            } catch (err) {
                console.warn(`Billing slow reconciliation warning for order ${order.razorpayOrderId}:`, err.message);
            }
        }

        return { checked: olderOrders.length, credited, expired };
    };
}

export const reconcileOlderPendingOrders = createReconcileOlderPendingOrders();
