import "dotenv/config";
import http from "http";
import crypto from "crypto";
import express from "express";
import proxy from "express-http-proxy";
import cors from "cors";
import cookieParser from "cookie-parser";
import { createProxyMiddleware } from "http-proxy-middleware";
import { getCurrentUser } from "./controllers/user.controller.js";
import { liveHealthHandler, readyHealthHandler } from "./controllers/health.controller.js";
import { isAuth, optionalAuth } from "./middleware/isAuth.js";
import { createCsrfOriginMiddleware } from "./middleware/csrfOrigin.js";
import { createRateLimiter } from "./middleware/rateLimiter.js";
import { proxyWithHeaders } from "./utils/proxyWithHeaders.js";
import { createSanitizedErrorHandler } from "../shared/middleware/errorHandler.js";
import { createLogger } from "../shared/logger.js";

const app = express();
const logger = createLogger("gateway");

export const GATEWAY_CSP_POLICY =
    "default-src 'self'; " +
    "script-src 'self' https://checkout.razorpay.com https://apis.google.com; " +
    "worker-src 'self'; " +
    "frame-src 'self' https://checkout.razorpay.com https://api.razorpay.com https://*.firebaseapp.com; " +
    "connect-src 'self' https://api.razorpay.com https://*.googleapis.com https://*.firebaseio.com https://apis.google.com ws: wss: http: https:; " +
    "img-src 'self' data: blob: https:; " +
    "style-src 'self' 'unsafe-inline' https:; " +
    "font-src 'self' data: https:; " +
    "media-src 'self' blob: data:; " +
    "object-src 'none'; " +
    "base-uri 'self'; " +
    "frame-ancestors 'none'";

// Request-ID correlation & PII-redacted structured logging (Phase 5 & P1-09)
app.use((req, res, next) => {
    const requestId =
        (typeof req.headers["x-request-id"] === "string" && req.headers["x-request-id"].trim()) ||
        crypto.randomUUID();
    req.requestId = requestId;
    req.headers["x-request-id"] = requestId;
    res.setHeader("X-Request-Id", requestId);

    const startedAt = Date.now();
    res.on("finish", () => {
        if (process.env.NODE_ENV !== "test") {
            const rawUrl = String(req.originalUrl || req.url || "");
            const cleanPath = rawUrl.split("?")[0];
            logger.info("HTTP request", {
                requestId,
                method: req.method,
                path: cleanPath,
                statusCode: res.statusCode,
                durationMs: Date.now() - startedAt,
            });
        }
    });
    next();
});

// Security headers & Content Security Policy applied to all gateway responses (Issue 22 & P2-03)
app.use((req, res, next) => {
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("X-Frame-Options", "DENY");
    res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
    res.setHeader("Permissions-Policy", "camera=(self), microphone=(self)");
    res.setHeader("Content-Security-Policy", GATEWAY_CSP_POLICY);
    if (process.env.NODE_ENV === "production") {
        res.setHeader("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
    }
    next();
});

// Sanitize client-supplied role/identity headers to prevent header injection
app.use((req, res, next) => {
    delete req.headers["x-user-id"];
    delete req.headers["x-user-role"];
    delete req.headers["x-institution-id"];
    delete req.headers["x-user-name"];
    delete req.headers["x-user-section"];
    delete req.headers["x-user-suspended"];
    delete req.headers["x-gateway-secret"];
    next();
});

// Mount Razorpay webhook BEFORE express.json() and WITHOUT isAuth so exact raw bytes are preserved for HMAC verification
app.post(
    "/api/billing/webhook/razorpay",
    proxy(process.env.BILLING_SERVICE_URL || "http://localhost:8005", {
        parseReqBody: false,
        proxyReqPathResolver: () => "/webhook/razorpay",
        proxyReqOptDecorator: (proxyReqOpts, srcReq) => {
            delete proxyReqOpts.headers["x-user-id"];
            delete proxyReqOpts.headers["x-user-role"];
            delete proxyReqOpts.headers["x-institution-id"];
            delete proxyReqOpts.headers["x-user-name"];
            delete proxyReqOpts.headers["x-user-section"];
            delete proxyReqOpts.headers["x-user-suspended"];
            proxyReqOpts.headers["x-gateway-secret"] = process.env.GATEWAY_INTERNAL_SECRET || "";
            if (srcReq?.requestId || srcReq?.headers?.["x-request-id"]) {
                proxyReqOpts.headers["x-request-id"] = String(
                    srcReq.requestId || srcReq.headers["x-request-id"]
                );
            }
            return proxyReqOpts;
        },
    })
);

app.use(express.json());

const normalizeAllowedOrigin = (rawOrigin) => {
    if (!rawOrigin) return undefined;
    try {
        return new URL(String(rawOrigin).trim()).origin;
    } catch {
        return String(rawOrigin).trim();
    }
};

const allowedFrontendOrigin = normalizeAllowedOrigin(process.env.FRONTEND_URL);

app.use(cors({
    origin: allowedFrontendOrigin,
    credentials: true,
}));

// Never log raw query strings (?token=..., ?code=..., etc.) in HTTP access logs
app.use((req, res, next) => {
    const startMs = Date.now();
    res.on("finish", () => {
        const durationMs = Date.now() - startMs;
        if (process.env.NODE_ENV !== "test") {
            logger.info("http_request", {
                method: req.method,
                path: req.path,
                statusCode: res.statusCode,
                durationMs,
            });
        }
    });
    next();
});
app.use(cookieParser());
app.use(createCsrfOriginMiddleware());

const PORT = process.env.PORT || 6000;

app.get("/", (req, res) => {
    res.send("Hello from Gateway");
});

app.get("/health", (req, res) => {
    return res.status(200).json({
        status: "ok",
        service: "gateway",
        timestamp: new Date().toISOString(),
    });
});

// Kubernetes/Load-Balancer Liveness & Readiness Probes (Issue 24)
app.get("/health/live", liveHealthHandler);
app.get("/health/ready", readyHealthHandler);

// Block public access to internal endpoints
app.use("/api/auth/add-coins", (req, res) => {
    return res.status(403).json({
        success: false,
        message: "Forbidden: Direct coin crediting is not permitted.",
    });
});

app.use("/api/auth/internal", (req, res) => {
    return res.status(403).json({
        success: false,
        message: "Forbidden: Direct access to internal endpoints is not permitted.",
    });
});

// Rate Limiters on sensitive endpoints & general API (Issue 23)
const authBurstLimiter = createRateLimiter({ prefix: "auth", windowSeconds: 60, maxRequests: 15 });
const billingCreateLimiter = createRateLimiter({ prefix: "billing-create", windowSeconds: 60, maxRequests: 20 });
const resumeScoreLimiter = createRateLimiter({ prefix: "resume-score", windowSeconds: 60, maxRequests: 15 });
const roadmapGenLimiter = createRateLimiter({ prefix: "roadmap-gen", windowSeconds: 60, maxRequests: 15 });
const codeRunLimiter = createRateLimiter({ prefix: "code-run", windowSeconds: 60, maxRequests: 20 });
const generalApiLimiter = createRateLimiter({
    prefix: "api-general",
    windowSeconds: 60,
    maxRequests: 120,
    skipFn: (req) => req.originalUrl?.startsWith("/api/billing/webhook"),
});

app.use("/api", generalApiLimiter);
app.use("/api/auth/login", authBurstLimiter);
app.use("/api/auth/signup", authBurstLimiter);
app.use("/api/billing/create", billingCreateLimiter);
app.use("/api/resume/upload", resumeScoreLimiter);
app.use("/api/resume/score", resumeScoreLimiter);
app.use("/api/roadmap/generate", roadmapGenLimiter);
app.use("/api/interview/code/run", codeRunLimiter);
app.use("/api/interview/code/execute", codeRunLimiter);

// Socket.IO WebSocket and polling proxy to Interview Service
const socketProxy = createProxyMiddleware({
    target: process.env.INTERVIEW_SERVICE_URL || "http://localhost:6003",
    ws: true,
    changeOrigin: true,
});

app.use("/socket.io", socketProxy);

app.use("/api/auth", optionalAuth, proxyWithHeaders(process.env.AUTH_SERVICE_URL));
app.use("/api/resume", isAuth, proxyWithHeaders(process.env.RESUME_SERVICE_URL));
app.use("/api/interview", isAuth, proxyWithHeaders(process.env.INTERVIEW_SERVICE_URL));
app.use("/api/roadmap", isAuth, proxyWithHeaders(process.env.ROADMAP_SERVICE_URL));
app.use("/api/billing", isAuth, proxyWithHeaders(process.env.BILLING_SERVICE_URL));

app.get("/api/me", isAuth, getCurrentUser);
app.get("/api/auth/me", isAuth, getCurrentUser);

app.use(createSanitizedErrorHandler("gateway"));

const server = http.createServer(app);
server.on("upgrade", (req, socket, head) => {
    if (req.url && req.url.startsWith("/socket.io")) {
        socketProxy.upgrade(req, socket, head);
    }
});

server.listen(PORT, () => {
    console.log(`Gateway (HTTP + WebSocket Proxy) Started on ${PORT}`);
});
