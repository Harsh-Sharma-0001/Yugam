import mongoose from "mongoose";

const coinReservationSchema = new mongoose.Schema(
  {
    userId: {
      type: String,
      required: true,
      index: true,
    },
    feature: {
      type: String,
      required: true,
      default: "INTERVIEW_START",
    },
    idempotencyKey: {
      type: String,
    },
    payloadHash: {
      type: String,
      default: "",
    },
    reservationId: {
      type: String,
      required: true,
      unique: true,
    },
    amount: {
      type: Number,
      required: true,
      default: 50,
    },
    status: {
      type: String,
      enum: ["reserved", "refund_pending", "completed", "refunded", "failed"],
      default: "reserved",
      index: true,
    },
    refundAttempts: {
      type: Number,
      default: 0,
    },
    refundLeaseExpiresAt: {
      type: Date,
      index: true,
    },
    nextRefundRetryAt: {
      type: Date,
      default: null,
      index: true,
    },
    resourceId: {
      type: String,
      default: null,
    },
    responseSnapshot: {
      type: mongoose.Schema.Types.Mixed,
      default: null,
    },
    expiresAt: {
      type: Date,
      default: () => new Date(Date.now() + 24 * 60 * 60 * 1000),
    },
    leaseExpiresAt: {
      type: Date,
      default: () => new Date(Date.now() + 5 * 60 * 1000),
      index: true,
    },
    fencingToken: {
      type: Number,
      default: 1,
    },
    reclaimCompleted: {
      type: Boolean,
      default: false,
    },
    reclaimReservationId: {
      type: String,
      default: null,
    },
    reclaimedAt: {
      type: Date,
      default: null,
    },
  },
  { timestamps: true }
);

coinReservationSchema.index(
  { userId: 1, feature: 1, idempotencyKey: 1 },
  {
    unique: true,
    partialFilterExpression: { idempotencyKey: { $type: "string", $gt: "" } },
  }
);
coinReservationSchema.index({ status: 1, leaseExpiresAt: 1 });
coinReservationSchema.index({ status: 1, refundLeaseExpiresAt: 1 });
coinReservationSchema.index({ status: 1, nextRefundRetryAt: 1 });
coinReservationSchema.index({ status: 1, createdAt: 1 });

const CoinReservation = mongoose.model("InterviewCoinReservation", coinReservationSchema);

export default CoinReservation;
