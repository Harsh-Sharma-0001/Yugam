import "dotenv/config";
import express from "express";
import mongoose from "mongoose";
import { connectDB } from "./config/db.js";
import resumeRouter from "./routes/resume.route.js";
import { verifyGatewayOrigin } from "./middleware/gatewayAuth.js";
import { isInternalService } from "./middleware/internalAuth.js";
import {
  getInternalUserResume,
  reconcileStaleResumeReservations,
} from "./controllers/resume.controller.js";
import { sweepOrphanTempPdfs } from "./config/pdf.js";
import { createSanitizedErrorHandler } from "../../shared/middleware/errorHandler.js";
import redis from "../../shared/redis/redis.js";

const app = express();

app.use(express.json());

const PORT = process.env.PORT || 6002;

app.get("/", (req, res) => {
  res.send("Hello from Resume-service");
});

app.get("/health", (req, res) => {
  const isDbReady = mongoose.connection.readyState === 1;
  const status = isDbReady ? 200 : 503;
  return res.status(status).json({
    status: isDbReady ? "ok" : "degraded",
    service: "resume-service",
    timestamp: new Date().toISOString(),
    dbState: mongoose.connection.readyState,
  });
});

// Internal endpoint for sibling services (e.g., Roadmap resume fallback)
app.get("/internal/resume/:userId", isInternalService, getInternalUserResume);

app.use(verifyGatewayOrigin);
app.use("/", resumeRouter);
app.use(createSanitizedErrorHandler("resume-service"));

const startServer = async () => {
  try {
    await connectDB();
    try {
      await redis.ping();
      console.log("Resume Redis Ping OK");
    } catch (redisErr) {
      console.warn("Resume Redis ping warning on startup:", redisErr.message);
      if (process.env.NODE_ENV === "production") {
        throw redisErr;
      }
    }

    app.listen(PORT, () => {
      console.log(`Resume-service Started on ${PORT}`);

      if (process.env.NODE_ENV !== "test") {
        sweepOrphanTempPdfs().catch(() => {});
        const interval = setInterval(async () => {
          try {
            await reconcileStaleResumeReservations();
          } catch (err) {
            console.warn("Resume reservation reconciliation worker warning:", err.message);
          }
        }, 60_000);
        interval.unref();
      }
    });
  } catch (error) {
    console.error("Resume service startup failed:", error);
    process.exit(1);
  }
};

startServer();
