#!/usr/bin/env node
import { spawnSync } from "child_process";
import crypto from "crypto";
import path from "path";
import { fileURLToPath } from "url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const backendDir = path.resolve(__dirname, "..");
const composeFile = path.join(backendDir, "docker-compose.yml");

const EXPECTED_SERVICES = [
  "redis",
  "auth",
  "resume",
  "interview",
  "roadmap",
  "billing",
  "gateway",
];

function runCompose(args, env, { allowFailure = false } = {}) {
  const result = spawnSync("docker", ["compose", "-f", composeFile, ...args], {
    cwd: backendDir,
    env,
    encoding: "utf8",
  });
  if (!allowFailure && result.status !== 0) {
    const errText = (result.stderr || result.stdout || "").trim();
    throw new Error(`docker compose ${args.join(" ")} failed (${result.status}): ${errText}`);
  }
  return result;
}

function parseComposePsJson(stdout) {
  const raw = String(stdout || "").trim();
  if (!raw) return [];
  if (raw.startsWith("[")) {
    return JSON.parse(raw);
  }
  return raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

async function waitForAllHealthy(env, timeoutMs = 120_000) {
  const deadline = Date.now() + timeoutMs;
  let lastSnapshot = [];

  while (Date.now() < deadline) {
    const psRes = runCompose(["ps", "--format", "json"], env, { allowFailure: true });
    if (psRes.status === 0) {
      lastSnapshot = parseComposePsJson(psRes.stdout);
      const statusByService = new Map(
        lastSnapshot.map((entry) => [
          entry.Service || entry.Name,
          {
            state: String(entry.State || "").toLowerCase(),
            health: String(entry.Health || "").toLowerCase(),
          },
        ])
      );

      const allHealthy = EXPECTED_SERVICES.every((svc) => {
        const info = statusByService.get(svc);
        return info && info.state === "running" && info.health === "healthy";
      });

      if (allHealthy) {
        return lastSnapshot;
      }

      const exited = lastSnapshot.find((entry) =>
        ["exited", "dead"].includes(String(entry.State || "").toLowerCase())
      );
      if (exited) {
        const svcName = exited.Service || exited.Name || "unknown";
        const logs = runCompose(["logs", "--tail", "40", svcName], env, {
          allowFailure: true,
        });
        throw new Error(
          `Service "${svcName}" exited unexpectedly.\n${logs.stdout || logs.stderr || ""}`
        );
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 2_000));
  }

  throw new Error(
    `Timed out after ${timeoutMs}ms waiting for all 7 containers to become healthy. Last status: ${JSON.stringify(
      lastSnapshot.map((s) => ({
        service: s.Service,
        state: s.State,
        health: s.Health,
      }))
    )}`
  );
}

async function main() {
  const keepRunning = process.argv.includes("--keep");
  const ephemeralRedisPassword =
    process.env.REDIS_PASSWORD || `yugam_verify_${crypto.randomBytes(12).toString("hex")}`;

  const composeEnv = {
    ...process.env,
    REDIS_PASSWORD: ephemeralRedisPassword,
  };

  console.log("[verify:docker] Checking docker compose configuration...");
  runCompose(["config", "-q"], composeEnv);

  let tornDown = false;
  try {
    console.log("[verify:docker] Starting Compose stack (7 services)...");
    runCompose(["up", "-d"], composeEnv);

    console.log("[verify:docker] Waiting for all 7 containers to report healthy...");
    const snapshot = await waitForAllHealthy(composeEnv);
    for (const entry of snapshot) {
      console.log(`  - ${entry.Service}: ${entry.State} (${entry.Health})`);
    }

    // 1. Verify Redis enforces authentication (unauthenticated PING must return NOAUTH)
    const unauthPing = runCompose(
      ["exec", "-T", "redis", "redis-cli", "PING"],
      composeEnv,
      { allowFailure: true }
    );
    const unauthOut = `${unauthPing.stdout || ""}${unauthPing.stderr || ""}`;
    if (!/NOAUTH/i.test(unauthOut)) {
      throw new Error(`Expected unauthenticated Redis PING to fail with NOAUTH, got: ${unauthOut.trim()}`);
    }
    console.log("[verify:docker] PASS: Unauthenticated Redis PING rejected with NOAUTH.");

    // 2. Verify authenticated Redis PING succeeds
    const authPing = runCompose(
      ["exec", "-T", "-e", `REDISCLI_AUTH=${ephemeralRedisPassword}`, "redis", "redis-cli", "PING"],
      composeEnv
    );
    if (!/PONG/i.test(authPing.stdout || "")) {
      throw new Error(`Expected authenticated Redis PING to return PONG, got: ${authPing.stdout}`);
    }
    console.log("[verify:docker] PASS: Authenticated Redis PING returned PONG.");

    // 3. Verify gateway readiness endpoint returns HTTP 200
    const readyRes = await fetch("http://127.0.0.1:8000/health/ready");
    if (readyRes.status !== 200) {
      const bodyText = await readyRes.text().catch(() => "");
      throw new Error(`Expected GET /health/ready to return 200, got ${readyRes.status}: ${bodyText}`);
    }
    console.log("[verify:docker] PASS: GET http://127.0.0.1:8000/health/ready -> HTTP 200.");

    // 4. Verify CSRF origin protection blocks untrusted cross-origin mutating requests (HTTP 403)
    const csrfRes = await fetch("http://127.0.0.1:8000/api/auth/login", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: "https://evil.example",
      },
      body: JSON.stringify({ email: "probe@example.com", password: "probe" }),
    });
    if (csrfRes.status !== 403) {
      throw new Error(`Expected cross-origin POST to return HTTP 403, got ${csrfRes.status}`);
    }
    console.log("[verify:docker] PASS: Untrusted cross-origin POST blocked with HTTP 403.");

    console.log("[verify:docker] ALL LIVE DOCKER STACK CHECKS PASSED.");
  } finally {
    if (!keepRunning && !tornDown) {
      tornDown = true;
      console.log("[verify:docker] Tearing down Compose stack...");
      runCompose(["down"], composeEnv, { allowFailure: true });
    }
  }
}

main().catch((err) => {
  console.error("[verify:docker] FAILED:", err.message);
  process.exit(1);
});
