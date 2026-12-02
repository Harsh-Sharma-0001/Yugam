import "./env.js";
import path from "path";
import { fileURLToPath } from "url";
import dotenv from "dotenv";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Load local dev .env files only outside production and never override container/process env vars
if (process.env.NODE_ENV !== "production") {
  dotenv.config({ path: path.resolve(__dirname, "../../.env"), quiet: true });
  dotenv.config({ path: path.resolve(__dirname, ".env"), quiet: true });
}

import express from "express";
import http from "http";
import mongoose from "mongoose";
import { connectDB } from "./config/db.js";
import interviewRouter from "./routes/interview.route.js";
import { verifyGatewayOrigin } from "./middleware/gatewayAuth.js";
import redis from "../../shared/redis/redis.js";
import { initLiveRoomSocket } from "./socket/liveRoom.socket.js";
import { processPendingNotifications } from "./services/email.service.js";
import { reconcileStaleInterviewReservations } from "./controllers/interview.controller.js";
import { createSanitizedErrorHandler } from "../../shared/middleware/errorHandler.js";

const app = express();
const server = http.createServer(app);

// Initialize real-time Socket.IO signaling & live workspace sync
initLiveRoomSocket(server);

app.use(express.json());

const PORT = process.env.PORT || 6003;

app.get("/", (req, res) => {
    res.send("Hello from Interview-service");
});

app.get("/health", (req, res) => {
    const isDbReady = mongoose.connection.readyState === 1;
    const status = isDbReady ? 200 : 503;
    return res.status(status).json({
        status: isDbReady ? "ok" : "degraded",
        service: "interview-service",
        timestamp: new Date().toISOString(),
        dbState: mongoose.connection.readyState,
    });
});

app.use(verifyGatewayOrigin);
app.use("/", interviewRouter);
app.use(createSanitizedErrorHandler("interview-service"));

const startServer = async () => {
    try {
        await connectDB();
        try {
            await redis.ping();
            console.log("Interview Redis Ping OK");
        } catch (redisErr) {
            console.warn("Interview Redis ping warning on startup:", redisErr.message);
            if (process.env.NODE_ENV === "production") {
                throw redisErr;
            }
        }

        server.listen(PORT, () => {
            console.log(`Interview-service (HTTP + Socket.IO) Started on ${PORT}`);

            const isEmailConfigured =
                process.env.EMAIL_NOTIFICATIONS_ENABLED === "true" &&
                Boolean(process.env.BREVO_API_KEY);
            if (!isEmailConfigured) {
                console.warn("[EmailService] Skipped: EMAIL_NOTIFICATIONS_ENABLED or BREVO_API_KEY not set");
            } else {
                console.log("[EmailService] Configured with Brevo transactional email delivery");
            }

            // Start background worker for pending & retry email notifications
            if (process.env.NODE_ENV !== "test") {
                processPendingNotifications().catch((err) => {
                    console.warn("Startup email worker pass warning:", err.message);
                });
                const emailWorkerInterval = setInterval(async () => {
                    try {
                        await processPendingNotifications();
                    } catch (err) {
                        console.warn("Background email notification worker warning:", err.message);
                    }
                    try {
                        await reconcileStaleInterviewReservations();
                    } catch (err) {
                        console.warn("Interview reservation reconciliation worker warning:", err.message);
                    }
                }, 60_000);
                emailWorkerInterval.unref();
            }
        });
    } catch (error) {
        console.error("Interview service startup failed:", error);
        process.exit(1);
    }
};

startServer();