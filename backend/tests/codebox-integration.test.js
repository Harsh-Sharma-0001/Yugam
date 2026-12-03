import { describe, test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import redis from "../shared/redis/redis.js";
import {
  createRunCodeHandler,
  createGetExecutionStatusHandler,
} from "../services/interview/controllers/code.controller.js";
import { validateCodeboxPayload } from "../services/interview/utils/codebox.js";

after(() => {
  try {
    redis.disconnect();
  } catch {
    // ignore disconnect errors in unit tests
  }
});

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const createMockRes = () => {
  const result = { statusCode: 200, body: null };
  const res = {
    status(code) {
      result.statusCode = code;
      return this;
    },
    json(payload) {
      result.body = payload;
      return this;
    },
  };
  return { res, result };
};

describe("CodeBox Integration & Gateway CSP Regression Tests", () => {
  test("validateCodeboxPayload maps all 4 supported languages and rejects unsupported languages", () => {
    assert.equal(validateCodeboxPayload({ language: "javascript", source_code: "console.log(42)" }).language_id, 63);
    assert.equal(validateCodeboxPayload({ language: "python", source_code: "print(42)" }).language_id, 71);
    assert.equal(validateCodeboxPayload({ language: "java", source_code: "class Main {}" }).language_id, 62);
    assert.equal(validateCodeboxPayload({ language: "cpp", source_code: "int main(){}" }).language_id, 54);

    const invalid = validateCodeboxPayload({ language: "rust", source_code: "fn main(){}" });
    assert.equal(invalid.valid, false);
    assert.match(invalid.error, /Unsupported language/i);
  });

  test("runCode propagates X-Auth-Token, stores Redis ownership, and getExecutionStatus enforces ownership", async () => {
    process.env.CODEBOX_URL = "http://host.docker.internal:3000";
    process.env.CODEBOX_AUTH_TOKEN = "super-secret-codebox-token-xyz";

    const redisStore = new Map();
    const mockRedis = {
      eval: async () => 1,
      ttl: async () => 60,
      set: async (k, v) => {
        redisStore.set(k, v);
        return "OK";
      },
      get: async (k) => redisStore.get(k) || null,
    };

    let capturedHeaders = null;
    const mockFetch = async (url, opts) => {
      capturedHeaders = opts?.headers;
      if (url.endsWith("/submissions")) {
        return {
          ok: true,
          status: 201,
          json: async () => ({ token: "cb-tok-123" }),
        };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          status: { id: 3, description: "Accepted" },
          stdout: "42\n",
          stderr: "",
          compile_output: "",
          time: "0.012",
          memory: 4096,
          exit_code: 0,
        }),
      };
    };

    const runHandler = createRunCodeHandler({ redisClient: mockRedis, fetchFn: mockFetch });
    const statusHandler = createGetExecutionStatusHandler({ redisClient: mockRedis, fetchFn: mockFetch });

    const runCall = createMockRes();
    await runHandler(
      {
        headers: { "x-user-id": "user-1" },
        body: { language: "javascript", source_code: "console.log(6 * 7);", stdin: "" },
      },
      runCall.res
    );

    assert.equal(runCall.result.statusCode, 200);
    assert.equal(runCall.result.body.success, true);
    assert.equal(runCall.result.body.token, "cb-tok-123");
    assert.equal(capturedHeaders["X-Auth-Token"], "super-secret-codebox-token-xyz");

    // Different user must be rejected with 403
    const forbiddenCall = createMockRes();
    await statusHandler(
      { headers: { "x-user-id": "user-2" }, params: { token: "cb-tok-123" } },
      forbiddenCall.res
    );
    assert.equal(forbiddenCall.result.statusCode, 403);

    // Owner retrieves stdout cleanly
    const ownerCall = createMockRes();
    await statusHandler(
      { headers: { "x-user-id": "user-1" }, params: { token: "cb-tok-123" } },
      ownerCall.res
    );
    assert.equal(ownerCall.result.statusCode, 200);
    assert.equal(ownerCall.result.body.stdout, "42\n");
    assert.equal(ownerCall.result.body.status.id, 3);
  });

  test("runCode returns sanitized 503 when CodeBox is unreachable without leaking credentials", async () => {
    process.env.CODEBOX_URL = "http://host.docker.internal:3000";
    process.env.CODEBOX_AUTH_TOKEN = "super-secret-codebox-token-xyz";

    const handler = createRunCodeHandler({
      redisClient: { eval: async () => 1, ttl: async () => 60 },
      fetchFn: async () => {
        const err = new Error("fetch failed");
        err.cause = { code: "ECONNREFUSED" };
        throw err;
      },
    });

    const { res, result } = createMockRes();
    await handler(
      {
        headers: { "x-user-id": "user-1" },
        body: { language: "python", source_code: "print(42)" },
      },
      res
    );

    assert.equal(result.statusCode, 503);
    assert.equal(result.body.success, false);
    assert.doesNotMatch(JSON.stringify(result.body), /super-secret-codebox-token-xyz/);
  });

  test("GATEWAY_CSP_POLICY permits self-hosted workers without jsDelivr or unsafe script directives", () => {
    const gatewaySrc = fs.readFileSync(path.resolve(__dirname, "../gateway/index.js"), "utf8");
    const match = gatewaySrc.match(/export const GATEWAY_CSP_POLICY\s*=\s*([\s\S]*?);\r?\n/);
    assert.ok(match, "GATEWAY_CSP_POLICY must be defined in gateway/index.js");
    const policy = match[1];
    assert.match(policy, /worker-src 'self'/);
    assert.doesNotMatch(policy, /cdn\.jsdelivr\.net/);
    assert.doesNotMatch(policy, /unsafe-eval/);
    assert.doesNotMatch(policy, /script-src[^;]*unsafe-inline/);
    assert.doesNotMatch(policy, /script-src[^;]*\*/);
  });
});
