import redis from "../../shared/redis/redis.js";

/**
 * Liveness probe: returns 200 OK as long as the gateway process is responsive.
 */
export const liveHealthHandler = (_req, res) => {
  return res.status(200).json({
    status: "ok",
    service: "gateway",
    probe: "liveness",
    timestamp: new Date().toISOString(),
  });
};

/**
 * Readiness probe: verifies Redis ping and configured downstream service /health endpoints.
 */
export function createReadyHealthHandler({
  redisClient = redis,
  fetchFn = globalThis.fetch,
} = {}) {
  return async (_req, res) => {
    const checks = {
      redis: { status: "unknown" },
      downstream: {},
    };
    let allHealthy = true;

    // 1. Check Redis connectivity with bounded timeout
    try {
      let timer;
      try {
        const pong = await Promise.race([
          redisClient.ping(),
          new Promise((_, reject) => {
            timer = setTimeout(() => reject(new Error("Redis ping timeout")), 2_000);
          }),
        ]);
        checks.redis = { status: pong === "PONG" ? "ok" : "degraded" };
        if (pong !== "PONG") allHealthy = false;
      } finally {
        if (timer) clearTimeout(timer);
      }
    } catch (redisErr) {
      checks.redis = { status: "down", error: redisErr.message };
      allHealthy = false;
    }

    // 2. Check configured downstream services
    const downstreamTargets = {
      auth: process.env.AUTH_SERVICE_URL,
      resume: process.env.RESUME_SERVICE_URL,
      interview: process.env.INTERVIEW_SERVICE_URL,
      roadmap: process.env.ROADMAP_SERVICE_URL,
      billing: process.env.BILLING_SERVICE_URL,
    };

    const entries = Object.entries(downstreamTargets).filter(([, url]) => Boolean(url));
    await Promise.all(
      entries.map(async ([name, baseUrl]) => {
        try {
          const cleanUrl = String(baseUrl).replace(/\/+$/, "");
          const response = await fetchFn(`${cleanUrl}/health`, {
            method: "GET",
            signal: AbortSignal.timeout(2_000),
          });
          if (response.ok) {
            checks.downstream[name] = { status: "ok", httpStatus: response.status };
          } else {
            checks.downstream[name] = { status: "degraded", httpStatus: response.status };
            allHealthy = false;
          }
        } catch (err) {
          checks.downstream[name] = { status: "down", error: err.message };
          allHealthy = false;
        }
      })
    );

    const statusCode = allHealthy ? 200 : 503;
    return res.status(statusCode).json({
      status: allHealthy ? "ready" : "not_ready",
      service: "gateway",
      probe: "readiness",
      timestamp: new Date().toISOString(),
      checks,
    });
  };
}

export const readyHealthHandler = createReadyHealthHandler();
