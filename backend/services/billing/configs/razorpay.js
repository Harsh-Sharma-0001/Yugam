import dotenv from "dotenv";
dotenv.config({ quiet: true });
import Razorpay from "razorpay";

let cachedInstance = null;

export function getRazorpayClient() {
  if (cachedInstance) return cachedInstance;
  if (!process.env.RAZORPAY_KEY_ID || !process.env.RAZORPAY_KEY_SECRET) {
    throw new Error("RAZORPAY_KEY_ID and RAZORPAY_KEY_SECRET must be configured.");
  }
  cachedInstance = new Razorpay({
    key_id: process.env.RAZORPAY_KEY_ID,
    key_secret: process.env.RAZORPAY_KEY_SECRET,
  });
  return cachedInstance;
}

const razorpayProxy = {
  orders: {
    create: (...args) => getRazorpayClient().orders.create(...args),
    fetchPayments: (...args) => getRazorpayClient().orders.fetchPayments(...args),
  },
  payments: {
    fetch: (...args) => getRazorpayClient().payments.fetch(...args),
    capture: (...args) => getRazorpayClient().payments.capture(...args),
  },
};

export default razorpayProxy;
