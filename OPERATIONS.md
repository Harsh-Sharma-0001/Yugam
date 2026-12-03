# Yugam Production Operations & Incident Recovery Runbook

This runbook documents Yugam's production deployment topology, release verification checklist, and step-by-step incident recovery procedures for billing, transactional notifications, AI coin reservations, Redis, and MongoDB Atlas.

---

## 1. Production Deployment Topology

| Component | Port / Exposure | Responsibility & Scaling Notes |
| --- | --- | --- |
| **API Gateway** (`backend/gateway`) | `8000` (External HTTP / WebSocket upgrade) | Auth session check (`session:*`, `user:suspended:*`), security headers, atomic Redis rate limiting, request ID correlation (`X-Request-Id`), HTTP proxy to services, `/live-socket` WebSocket proxy, `/health/live` & `/health/ready` |
| **Auth Service** (`backend/services/auth`) | `8001` (Internal Docker network) | Firebase ID token verification, institutional RBAC & suspension enforcement, transaction-backed coin ledger (`CoinTransaction`) with MongoDB transactions, session revocation Pub/Sub (`auth:session-revoked`) |
| **Resume Service** (`backend/services/resume`) | `8002` (Internal) | PDF magic-byte & size validation, structured AI resume analysis (Groq + timeout), fenced `CoinReservation` + `Idempotency-Key` support, stale reservation reconciler |
| **Interview Service** (`backend/services/interview`) | `8003` (Internal + WebSocket behind Gateway) | AI & Live interviews, Socket.IO rooms with `@socket.io/redis-adapter` for horizontal multi-replica scaling, ephemeral HMAC TURN credentials (`/api/interview/live/:liveId/ice-servers`), Codebox execution proxy, CWE-1236 export sanitizer, authenticated Domain SMTP `EmailNotification` outbox worker |
| **Roadmap Service** (`backend/services/roadmap`) | `8004` (Internal) | LangGraph roadmap synthesis, YouTube Data API enrichment, fenced `CoinReservation` + `Idempotency-Key` support, stale reservation reconciler |
| **Billing Service** (`backend/services/billing`) | `8005` (Internal) | Razorpay order creation, constant-time HMAC signature + server-side `payments.fetch()` capture verification, raw-body signed webhooks (`/api/billing/webhook/razorpay`), idempotent Auth coin crediting, `< 24h` & `24h–7d` pending order reconcilers |
| **Redis 7** (`redis:7-alpine`) | `6379` (Internal, `--requirepass`, AOF persistence) | Session store, rate limiter, Socket.IO Redis adapter pub/sub, workspace flush sequence & lock keys (`workspace:flush:*`), suspension & revocation propagation |
| **MongoDB Atlas (Replica Set)** | Managed (`mongodb+srv://`) | Required for multi-document ACID transactions (`REQUIRE_MONGO_TRANSACTIONS=true`) across `CoinTransaction`, `Billing`, `ScheduledInterview` + `EmailNotification` transactional outbox |
| **External Dependencies** | Outbound HTTPS / SMTPS / TURN | Groq API, Northwest Registered Agent Domain SMTP (`SMTP_HOST` / `465` or `587`), Razorpay API, YouTube Data API v3, remote Codebox Sandbox (`CODEBOX_URL`), Coturn (`TURN_URLS`) |

---

## 2. Pre-Flight & Release Checklist

Run all checks from the repository root before promoting a build to production:

1. **Validate production environment variables (zero-secret-leak CLI)**:
   ```bash
   npm run verify:prod --prefix backend
   ```
   Ensures `NODE_ENV=production`, `REQUIRE_MONGO_TRANSACTIONS=true`, non-placeholder cryptographic secrets, `rzp_live_` Razorpay keys, authenticated Redis, HTTPS `FRONTEND_URL`, non-localhost `CODEBOX_URL`, and valid MongoDB replica-set URIs. Must exit `0`.

2. **Run automated test, lint, build & Compose config gates**:
   ```bash
   npm test --prefix backend
   npm test --prefix frontend
   npm run lint --prefix frontend
   npm run build --prefix frontend
   docker compose --env-file backend/.env -f backend/docker-compose.yml config -q
   ```

3. **Build and start containers**:
   ```bash
   docker compose --env-file backend/.env -f backend/docker-compose.yml up -d --build
   ```

   *(Optional live Compose integration verifier — boots all 7 containers, checks Redis auth, `GET /health/ready`, and CSRF origin protection, then tears down cleanly)*:
   ```bash
   npm run verify:docker --prefix backend
   ```

4. **Verify SMTP configuration (opt-in without sending unsolicited email)**:
   ```bash
   npm run verify:smtp --prefix backend
   ```

5. **Verify liveness & readiness probes**:
   - **Liveness** (process responsive):
     ```bash
     curl -fsS https://<api-host>/health/live
     ```
     Expected: `HTTP 200` with `{ "status": "ok", "probe": "liveness" }`.
   - **Readiness** (Redis `PONG` + all 5 downstream `/health` checks):
     ```bash
     curl -fsS https://<api-host>/health/ready
     ```
     Expected: `HTTP 200` with `{ "status": "ready", "checks": { "redis": { "status": "ok" }, "downstream": ... } }`. If `HTTP 503` (`"not_ready"`) is returned, inspect `checks.redis` and `checks.downstream` before switching load-balancer traffic.

---

## 3. Incident Recovery Runbooks

### 3.1 Pending or Stuck Razorpay Orders (`> 24h`)
**Symptoms:** Student reports successful bank/UPI debit on Razorpay checkout, but wallet balance did not increase or order remains in `created` / `processing` state.

**Root Cause & Guardrails:**
- Billing separates gateway order confirmation from Auth coin crediting (`created` -> `processing` -> `paid`) using `processingStartedAt` 30-second lock recovery and idempotent Auth crediting keyed by `razorpayOrderId`.
- Automatic background reconcilers run two windows:
  - Fast window (`reconcilePendingOrders`, runs every `60s`): polls orders created in the last 24 hours.
  - Slow window (`reconcileOlderPendingOrders`, runs every `1h`): reconciles unsettled orders between `24h` and `7` days old, marking older unsettled orders `"expired"` (still reopenable on delayed signed `payment.captured` webhooks).

**Recovery Steps:**
1. Inspect gateway/billing logs for `[ReconciliationAlert]` or `creditCoinsIdempotently` failures (`AUTH_SERVICE_URL` or `INTERNAL_SERVICE_SECRET` errors).
2. Verify order and payment status on the **Razorpay Dashboard** using `razorpayOrderId`.
3. If Razorpay shows `captured` while MongoDB `billings` shows `created` or stale `processing`, wait for the next reconciliation cycle (or trigger verification from the billing service container) — crediting uses `razorpayOrderId` as the Auth `Idempotency-Key`, so duplicate retries cannot double-credit coins.
4. If Auth Service was unreachable during webhook/verify, restore Auth Service health first; pending webhooks or the slow reconciler will automatically complete coin crediting.

---

### 3.2 Failed or Deferred `EmailNotification` Queue
**Symptoms:** Scheduled/rescheduled/cancelled interview notification emails did not arrive.

**Root Cause & Guardrails:**
- `schedule.controller.js` writes `ScheduledInterview` + `EmailNotification` outbox rows inside a single MongoDB ACID transaction, protected by deterministic `idempotencyKey` (`<scheduleId>:<type>:<version>`).
- The outbox worker claims jobs using atomic `lockedUntil` leases (`EMAIL_LEASE_DURATION_MS = 2 minutes`) and exponential backoff (`1m`, `5m`, `15m`, max `3` attempts).
- Unverified students (`recipientVerified: false`) are deferred safely until Auth Service verification succeeds.

**Recovery Steps:**
1. Check `backend` interview service logs for `[EmailService] Skipped` (`EMAIL_NOTIFICATIONS_ENABLED !== "true"` or incomplete `SMTP_*` env) or `SMTP delivery failed` (`EAUTH`, `ETIMEDOUT`, `SMTP_RECIPIENT_REJECTED`).
2. Run opt-in SMTP connectivity/TLS verification without dispatching unsolicited mail (`npm run verify:smtp --prefix backend`), or send one authorized check (`npm run verify:smtp --prefix backend -- --send-to <authorized-test-email>`). Confirm `EMAIL_FROM_ADDRESS=harsh@harshsharma.org`, `EMAIL_REPLY_TO=harsh@harshsharma.org`, `SMTP_USER=harsh@harshsharma.org`, and manually verify SPF/DKIM/DMARC records plus inbound replies in your Northwest Registered Agent mailbox.
3. Inspect stuck records in MongoDB (`emailnotifications` collection):
   - `status: "delivery_uncertain"`: SMTP connection dropped or timed out after `DATA` submission; verify in your Sent folder / provider logs before re-queueing so duplicate emails are not sent.
   - `status: "failed"` (`attemptCount >= 3`): once the root cause (e.g., expired SMTP password or domain SPF/DKIM issue) is fixed, re-queue cleanly in `mongosh`:
     ```js
     db.emailnotifications.updateMany(
       { status: "failed", recipientVerified: true },
       { $set: { status: "pending", attemptCount: 0, nextRetryAt: new Date() }, $unset: { lockedUntil: "", claimToken: "", lastError: "" } }
     );
     ```
   - `status: "sending"` with stale `leaseExpiresAt`: automatically recovered by the lease worker on its next sweep (or moved to `delivery_uncertain` on final attempt).

---

### 3.3 Orphaned or Timed-Out `CoinReservation` Recovery
**Symptoms:** AI Resume analysis or Roadmap synthesis timed out (`504`) or crashed mid-generation; user asks whether coins were refunded.

**Root Cause & Guardrails:**
- Both `resume` and `roadmap` services create a `CoinReservation` (`status: "reserved"`, `leaseExpiresAt`, monotonic `fencingToken`) **before** calling `deductCoins`.
- In-flight LLM calls heartbeat `leaseExpiresAt` every `2.5` minutes; immediate errors refund coins atomically (`reserved -> refunded`).
- Orphaned reservations whose container crashed have their expired leases picked up by `reconcileStaleResumeReservations` / `reconcileStaleRoadmapReservations`, which atomically bump `fencingToken` (`$inc: { fencingToken: 1 }`) before calling `refundCoinsFn`. Any late-finishing worker holding the old `fencingToken` fails the conditional update (`findOneAndUpdate`) and cannot double-refund.

**Recovery Steps:**
1. Search service logs for `[ReconciliationAlert]` and `Reservation refund`.
2. Query `coinreservations` in `yugam_resume` / `yugam_roadmap` for `{ status: "reserved", leaseExpiresAt: { $lt: new Date() } }`.
3. Verify Auth Service `/internal/coins/refund` is reachable (`INTERNAL_SERVICE_SECRET` valid). Once Auth connectivity is restored, the next reconciler pass settles stale leases automatically without manual wallet edits.

---

### 3.4 Redis Outage or Failover
**Symptoms:** Gateway `/health/ready` returns `503` (`checks.redis.status: "down"`), users experience `401`/`500` on authenticated routes, or multi-replica Live Studio broadcasts stall.

**Guardrails:**
- In `NODE_ENV=production`, all services fail fast at startup if `REDIS_PASSWORD` / embedded `REDIS_URL` credentials are missing.
- User suspension checks Redis `user:suspended:<uid>` first, revokes both canonical (`user_sessions:<uid>`) and legacy (`userSessions:<uid>`) session sets, and broadcasts `auth:session-revoked` over Redis Pub/Sub.
- Socket.IO uses `@socket.io/redis-adapter` and `workspace:flush:*` Redis keys for sequence-guarded debounced writes.

**Recovery Steps:**
1. Verify Redis container/cluster health and password match (`REDIS_PASSWORD` across `docker-compose.yml` / cluster secrets).
2. If Redis restarted without persistent disk or failed over cleanly, monitor `/health/ready` until `checks.redis.status === "ok"`.
3. Users logged in prior to a volatile Redis wipe must sign in again; any suspended accounts remain protected because `/api/auth` re-syncs suspension state from MongoDB (`accountStatus: "suspended"`) on token validation and login.

---

### 3.5 MongoDB Atlas Outage & Point-in-Time Recovery (PITR)
**Symptoms:** Services log transaction or connection errors and fail write mutations cleanly.

**Guardrails:**
- Production enforces `REQUIRE_MONGO_TRANSACTIONS=true` (`withTransaction` refuses non-transactional standalone fallback in `auth`), preventing partial/torn writes across `User.interviewCoin`, `CoinTransaction`, `Billing`, and `EmailNotification`.

**Recovery Steps:**
1. Confirm MongoDB Atlas cluster primary election / IP access list / SRV URI (`MONGODB_URL_*`) status in Atlas Console.
2. **Do not** disable `REQUIRE_MONGO_TRANSACTIONS` in production as a workaround.
3. For data-corruption recovery requiring **Atlas PITR**:
   - Place API Gateway in maintenance mode (or scale write services down) before snapshot restore.
   - Restore all 5 databases (`yugam_auth`, `yugam_resume`, `yugam_interview`, `yugam_roadmap`, `yugam_billing`) to the same consistent UTC timestamp to keep `Billing`, `CoinTransaction`, and `CoinReservation` cross-service references aligned.
   - Run `npm run verify:prod --prefix backend` if URIs changed, restart services, and run the billing & reservation reconciliation checks described in **3.1** and **3.3**.

---

### 3.6 Monaco Editor & CodeBox Execution Troubleshooting
**Architecture:**
- Frontend Monaco Editor (`monaco-editor@0.58.0`, configured via `frontend/src/utils/monacoSetup.js` and `SharedMonacoEditor.jsx`) is **bundled locally** through npm and Vite with module web workers (`editor.worker.js?worker`, `ts.worker.js?worker`) — there is **no runtime CDN dependency** (`cdn.jsdelivr.net` is not used).
- Both `frontend/index.html` and `backend/gateway/index.js` (`GATEWAY_CSP_POLICY`) enforce `worker-src 'self'` alongside `script-src 'self' https://checkout.razorpay.com https://apis.google.com`.
- Code execution remains proxied through the API Gateway (`:8000`) -> Interview Service (`:8003`) -> authenticated external CodeBox runner (`CODEBOX_URL`, `X-Auth-Token`).

**Troubleshooting:**
1. **Editor shows fallback or fails to initialize:** Confirm Vite assets and worker chunks (`editor.worker-*.js`, `ts.worker-*.js`) load from `'self'` with HTTP `200` and no CSP `worker-src` errors; users can still edit and run code using the built-in accessible fallback editor and **Retry** control.
2. **CodeBox execution returns `503` or times out:** Verify `codebox-api-1` and `codebox-worker-1` are running, and confirm `CODEBOX_URL` inside `yugam-interview` resolves to the reachable runner (e.g. `http://host.docker.internal:3000` on local Docker Desktop, never `localhost` inside the container) with a matching `CODEBOX_AUTH_TOKEN`.
3. **Regression suite coverage:** `npm test --prefix frontend` (`12` tests across `2` suites) and `npm test --prefix backend` (`198` tests across `67` suites).
