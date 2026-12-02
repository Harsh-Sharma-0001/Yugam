import express from "express";
import { createOrder, razorpayWebhook, verifyPayment } from "../controllers/billing.controller.js";

const billingRouter = express.Router();

billingRouter.post("/create", createOrder);
billingRouter.post("/verify", verifyPayment);
billingRouter.post("/webhook/razorpay", razorpayWebhook);

export default billingRouter;