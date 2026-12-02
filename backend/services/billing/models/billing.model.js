import mongoose from "mongoose";

const billingSchema = new mongoose.Schema({
    userId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
      index: true,
    },
    amount: {
      type: Number,
      required: true,
    },

    interviewCoins: {
      type: Number,
      required: true,
    },

    razorpayOrderId: {
      type: String,
      required: true,
      unique: true,
    },
    razorpayPaymentId: {
      type: String,
    },
    razorpaySignature: String,

    status: {
      type: String,
      enum: ["created", "processing", "paid", "failed", "expired"],
      default: "created",
      index: true,
    },
    failedPaymentIds: {
      type: [String],
      default: [],
    },
    lastPaymentError: {
      type: String,
      default: null,
    },
    processingStartedAt: Date,
    paidAt: Date,
    failedAt: Date,
    failureReason: String,
    reopenedFromExpired: {
      type: Boolean,
      default: false,
    },
    webhookEventsProcessed: {
      type: [String],
      default: [],
    },
    reconciliationAttempts: {
      type: Number,
      default: 0,
    },
    lastReconciledAt: Date,
},{timestamps:true});

billingSchema.index(
  { razorpayPaymentId: 1 },
  {
    unique: true,
    partialFilterExpression: { razorpayPaymentId: { $type: "string", $gt: "" } },
  }
);
billingSchema.index({ status: 1, createdAt: 1 });


const Billing = mongoose.model("Billing",billingSchema)


export default Billing