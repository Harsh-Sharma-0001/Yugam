import { test, describe, after } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import redis from "../shared/redis/redis.js";
import {
  buildIceServers,
  createGetLiveIceServersHandler,
} from "../services/interview/controllers/liveInterview.controller.js";
import {
  DEFAULT_STUN_SERVERS,
  stopMediaStreamTracks,
  cleanupPeerConnection,
  acquireLocalMediaSafely,
} from "../../frontend/src/hooks/webrtcLifecycle.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, "../..");

after(async () => {
  try {
    redis.disconnect();
  } catch {
    // ignore
  }
});

function createMockRes() {
  const result = { statusCode: 200, body: null };
  const res = {
    status(code) {
      result.statusCode = code;
      return res;
    },
    json(payload) {
      result.body = payload;
      return res;
    },
  };
  return { res, result };
}

describe("Production Hardening Phase 3 — Ephemeral TURN Credentials (Issue 10)", () => {
  test("buildIceServers returns default STUN servers when TURN env is unset", () => {
    const prevUrls = process.env.TURN_URLS;
    const prevSecret = process.env.TURN_STATIC_SECRET;
    delete process.env.TURN_URLS;
    delete process.env.TURN_STATIC_SECRET;

    try {
      const servers = buildIceServers({ userId: "user_1" });
      assert.deepEqual(servers, DEFAULT_STUN_SERVERS);
    } finally {
      if (prevUrls !== undefined) process.env.TURN_URLS = prevUrls;
      if (prevSecret !== undefined) process.env.TURN_STATIC_SECRET = prevSecret;
    }
  });

  test("buildIceServers generates valid HMAC-SHA1 ephemeral TURN credentials and never leaks static secret", () => {
    const prevUrls = process.env.TURN_URLS;
    const prevSecret = process.env.TURN_STATIC_SECRET;
    process.env.TURN_URLS = "turn:turn.example.com:3478?transport=udp,turns:turn.example.com:5349?transport=tcp";
    process.env.TURN_STATIC_SECRET = "super-secret-turn-hmac-key";

    try {
      const nowSec = Math.floor(Date.now() / 1000);
      const servers = buildIceServers({ userId: "student_42", ttlSeconds: 3600 });
      assert.equal(servers.length, 3);

      const turnEntry = servers[2];
      assert.deepEqual(turnEntry.urls, [
        "turn:turn.example.com:3478?transport=udp",
        "turns:turn.example.com:5349?transport=tcp",
      ]);

      const [expiryStr, uid] = turnEntry.username.split(":");
      assert.equal(uid, "student_42");
      const expiryNum = Number(expiryStr);
      assert.ok(expiryNum >= nowSec + 3595 && expiryNum <= nowSec + 3605);

      const expectedCredential = crypto
        .createHmac("sha1", "super-secret-turn-hmac-key")
        .update(turnEntry.username)
        .digest("base64");
      assert.equal(turnEntry.credential, expectedCredential);
      assert.ok(!JSON.stringify(servers).includes("super-secret-turn-hmac-key"));
    } finally {
      if (prevUrls !== undefined) process.env.TURN_URLS = prevUrls;
      else delete process.env.TURN_URLS;
      if (prevSecret !== undefined) process.env.TURN_STATIC_SECRET = prevSecret;
      else delete process.env.TURN_STATIC_SECRET;
    }
  });

  test("getLiveIceServers allows authorized student/trainer and rejects unauthorized or cross-institution callers", async () => {
    const prevUrls = process.env.TURN_URLS;
    const prevSecret = process.env.TURN_STATIC_SECRET;
    process.env.TURN_URLS = '["turn:turn.yugam.local:3478"]';
    process.env.TURN_STATIC_SECRET = "unit-test-turn-secret";

    const mockRoom = {
      _id: "live_room_1",
      studentId: "student_1",
      trainerId: "trainer_1",
      institutionId: "INST_A",
    };

    const handler = createGetLiveIceServersHandler({
      LiveInterviewModel: {
        findById: async (id) => (id === "live_room_1" ? mockRoom : null),
        findOne: async () => null,
      },
      ScheduledInterviewModel: {
        findById: async () => null,
      },
    });

    try {
      // Unauthenticated -> 401
      const unauth = createMockRes();
      await handler({ params: { liveId: "live_room_1" }, headers: {} }, unauth.res);
      assert.equal(unauth.result.statusCode, 401);

      // Other student in same institution -> 403
      const otherStudent = createMockRes();
      await handler(
        {
          params: { liveId: "live_room_1" },
          headers: {
            "x-user-id": "student_other",
            "x-user-role": "student",
            "x-institution-id": "INST_A",
          },
        },
        otherStudent.res
      );
      assert.equal(otherStudent.result.statusCode, 403);

      // Cross-institution trainer -> 403
      const crossInst = createMockRes();
      await handler(
        {
          params: { liveId: "live_room_1" },
          headers: {
            "x-user-id": "trainer_1",
            "x-user-role": "trainer",
            "x-institution-id": "INST_B",
          },
        },
        crossInst.res
      );
      assert.equal(crossInst.result.statusCode, 403);

      // Missing room -> 404
      const notFound = createMockRes();
      await handler(
        {
          params: { liveId: "unknown_room" },
          headers: {
            "x-user-id": "student_1",
            "x-user-role": "student",
            "x-institution-id": "INST_A",
          },
        },
        notFound.res
      );
      assert.equal(notFound.result.statusCode, 404);

      // Assigned student -> 200 with STUN + TURN
      const okStudent = createMockRes();
      await handler(
        {
          params: { liveId: "live_room_1" },
          headers: {
            "x-user-id": "student_1",
            "x-user-role": "student",
            "x-institution-id": "INST_A",
          },
        },
        okStudent.res
      );
      assert.equal(okStudent.result.statusCode, 200);
      assert.equal(okStudent.result.body.success, true);
      assert.equal(okStudent.result.body.ttlSeconds, 3600);
      assert.equal(okStudent.result.body.iceServers.length, 3);
      assert.equal(okStudent.result.body.iceServers[2].urls, "turn:turn.yugam.local:3478");
      assert.ok(okStudent.result.body.iceServers[2].username.endsWith(":student_1"));
    } finally {
      if (prevUrls !== undefined) process.env.TURN_URLS = prevUrls;
      else delete process.env.TURN_URLS;
      if (prevSecret !== undefined) process.env.TURN_STATIC_SECRET = prevSecret;
      else delete process.env.TURN_STATIC_SECRET;
    }
  });
});

describe("Production Hardening Phase 3 — WebRTC Media Cancellation & Cleanup (Issue 08)", () => {
  test("acquireLocalMediaSafely immediately stops tracks if component unmounts before getUserMedia resolves", async () => {
    let cancelled = false;
    let resolveGUM;
    const videoStopCalls = { count: 0 };
    const audioStopCalls = { count: 0 };

    const mockStream = {
      getTracks: () => [
        { stop: () => { videoStopCalls.count++; } },
        { stop: () => { audioStopCalls.count++; } },
      ],
    };

    const mediaDevices = {
      getUserMedia: () =>
        new Promise((resolve) => {
          resolveGUM = resolve;
        }),
    };

    let streamReadyCalled = false;
    const pending = acquireLocalMediaSafely({
      mediaDevices,
      isCancelled: () => cancelled,
      onStreamReady: () => {
        streamReadyCalled = true;
      },
    });

    // Simulate unmount while getUserMedia prompt is still pending
    cancelled = true;
    resolveGUM(mockStream);

    const outcome = await pending;
    assert.equal(outcome.cancelled, true);
    assert.equal(outcome.stream, null);
    assert.equal(streamReadyCalled, false);
    assert.equal(videoStopCalls.count, 1);
    assert.equal(audioStopCalls.count, 1);
  });

  test("acquireLocalMediaSafely stops fallback audio-only tracks if unmounted during fallback", async () => {
    let cancelled = false;
    let audioStopped = 0;

    const mediaDevices = {
      getUserMedia: async (constraints) => {
        if (constraints.video) {
          throw new Error("NotFoundError");
        }
        cancelled = true;
        return {
          getTracks: () => [{ stop: () => { audioStopped++; } }],
        };
      },
    };

    let streamReadyCalled = false;
    const outcome = await acquireLocalMediaSafely({
      mediaDevices,
      isCancelled: () => cancelled,
      onStreamReady: () => {
        streamReadyCalled = true;
      },
    });

    assert.equal(outcome.cancelled, true);
    assert.equal(audioStopped, 1);
    assert.equal(streamReadyCalled, false);
  });

  test("cleanupPeerConnection detaches all event handlers and closes connection", () => {
    let closed = false;
    const mockPc = {
      onicecandidate: () => {},
      ontrack: () => {},
      onconnectionstatechange: () => {},
      oniceconnectionstatechange: () => {},
      ondatachannel: () => {},
      close: () => {
        closed = true;
      },
    };

    cleanupPeerConnection(mockPc);
    assert.equal(mockPc.onicecandidate, null);
    assert.equal(mockPc.ontrack, null);
    assert.equal(mockPc.onconnectionstatechange, null);
    assert.equal(mockPc.oniceconnectionstatechange, null);
    assert.equal(mockPc.ondatachannel, null);
    assert.equal(closed, true);

    assert.equal(stopMediaStreamTracks(null), 0);
  });
});

describe("Production Hardening Phase 3 — Docker Readiness, Redis Auth, Portable CodeBox & CI Gates", () => {
  test("docker-compose.yml configures Redis auth, service healthchecks, and portable CODEBOX_URL", () => {
    const composePath = path.join(REPO_ROOT, "backend", "docker-compose.yml");
    const content = fs.readFileSync(composePath, "utf8");

    assert.match(content, /--requirepass/);
    assert.match(content, /REDIS_URL=redis:\/\/:\$\{REDIS_PASSWORD:-\}@redis:6379/);
    assert.match(content, /CODEBOX_URL=\$\{CODEBOX_URL:-\}/);
    assert.doesNotMatch(content, /host\.docker\.internal:3000/);

    for (const svc of ["gateway", "auth", "resume", "interview", "roadmap", "billing"]) {
      const idx = content.indexOf(`  ${svc}:`);
      assert.ok(idx !== -1, `Expected service ${svc} in docker-compose.yml`);
    }

    const healthcheckMatches = content.match(/healthcheck:/g) || [];
    assert.ok(healthcheckMatches.length >= 7, "Expected healthchecks on redis and all 6 Node services");
    assert.ok((content.match(/condition:\s*service_healthy/g) || []).length >= 7);
  });

  test("frontend .env.example does not embed permanent TURN secrets", () => {
    const frontendEnvPath = path.join(REPO_ROOT, "frontend", ".env.example");
    const content = fs.readFileSync(frontendEnvPath, "utf8");
    assert.doesNotMatch(content, /TURN_STATIC_SECRET=/);
    assert.doesNotMatch(content, /VITE_ICE_SERVERS_JSON=/);
  });

  test("CI workflow runs frontend ESLint gate", () => {
    const ciPath = path.join(REPO_ROOT, ".github", "workflows", "ci.yml");
    const content = fs.readFileSync(ciPath, "utf8");
    assert.match(content, /npm run lint --prefix frontend/);
    assert.match(content, /docker compose -f backend\/docker-compose\.yml config -q/);
  });
});
