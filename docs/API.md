# Yugam API Reference

All external client HTTP and WebSocket requests enter through the **API Gateway** (`http://localhost:8000` in default local/Docker setups). Downstream microservices (`auth :8001`, `resume :8002`, `interview :8003`, `roadmap :8004`, `billing :8005`) verify the gateway origin secret (`x-gateway-secret`) or internal service-to-service secret (`x-internal-service-key`).

---

## 1. Request Authentication, Headers & Rate Limiting

### Session & Header Propagation
1. Client sends an authenticated request with the `HttpOnly` `session` cookie (`credentials: "include"`).
2. Gateway unconditionally strips client-supplied `x-user-id`, `x-user-role`, `x-institution-id`, `x-user-name`, `x-user-section`, `x-user-suspended`, and `x-gateway-secret`.
3. Gateway resolves `session:<sessionId>` from Redis, enforces account suspension (`user:suspended:<uid>` and session flags), and injects trusted identity headers downstream alongside `X-Request-Id`.
4. State-changing browser requests carrying cookies are validated by `createCsrfOriginMiddleware` against `FRONTEND_URL` (exempting signed webhooks at `/api/billing/webhook/razorpay`).

### Idempotency Headers
- **AI Feature Calls (`POST /api/resume/upload`, `POST /api/resume/score`, `POST /api/roadmap/generate`)**: Accept an `Idempotency-Key` header (UUID generated client-side per logical attempt) paired with a SHA-256 `payloadHash`. Replays with the same key and payload return cached results without re-charging coins; reusing an `Idempotency-Key` with a different payload returns `409 Conflict`.

### Gateway Rate Limits (`60s` sliding/fixed Redis window)
| Route Prefix | Max Requests / 60s |
| :--- | :---: |
| `/api/*` (general; skips `/api/billing/webhook`) | `120` |
| `/api/auth/login`, `/api/auth/signup` | `15` |
| `/api/resume/upload`, `/api/resume/score` | `15` |
| `/api/roadmap/generate` | `15` |
| `/api/billing/create` | `20` |
| `/api/interview/code/run`, `/api/interview/code/execute` | `20` |

### Blocked Public Paths
The gateway immediately rejects (`403 Forbidden`) direct external calls to:
- `/api/auth/add-coins`
- `/api/auth/internal/*`

---

## 2. Gateway & Health Endpoints

| Method | Path | Auth | Description | Status Codes |
| :--- | :--- | :--- | :--- | :--- |
| `GET` | `/` | Public | Gateway root greeting | `200` |
| `GET` | `/health` | Public | Basic gateway health check | `200` |
| `GET` | `/health/live` | Public | Liveness probe (`{ status: "ok", probe: "liveness" }`) | `200` |
| `GET` | `/health/ready` | Public | Readiness probe verifying Redis `PING` and all 5 downstream `/health` checks | `200`, `503` |
| `GET` | `/api/me` | Authenticated | Return current session user profile | `200`, `401`, `403` |
| `GET` | `/api/auth/me` | Authenticated | Alias for `/api/me` | `200`, `401`, `403` |

---

## 3. Authentication & Governance (`/api/auth`)

Gateway applies `optionalAuth` and proxies to Auth Service (`:8001`).

| Method | Path | Allowed Roles | Description | Key Status Codes |
| :--- | :--- | :--- | :--- | :--- |
| `POST` | `/api/auth/login` | Public | Verify Firebase ID token, sync user/institution in MongoDB, issue 7-day Redis session cookie & track in `user_sessions:<uid>` | `200`, `400`, `401`, `403`, `429` |
| `POST` | `/api/auth/signup` | Public | Alias for `/api/auth/login` (`ALLOW_SELF_ROLE_SIGNUP=false` forces default role except bootstrapped emails) | `200`, `400`, `401`, `403`, `429` |
| `GET` / `POST` | `/api/auth/logout` | Public / Auth | Delete current Redis session, clean session set entry, clear cookie | `200` |
| `POST` | `/api/auth/logout-all` | `student`, `trainer`, `admin` | Revoke all active Redis sessions for caller, publish `auth:session-revoked` Pub/Sub event, disconnect active sockets | `200`, `401`, `403` |
| `PUT` | `/api/auth/profile` | `student`, `trainer`, `admin` | Update caller profile; academic score changes queue into `pendingAcademicUpdate` for verification | `200`, `400`, `401`, `403` |
| `GET` | `/api/auth/users` | `trainer`, `admin` | List users scoped strictly by caller's `institutionId` | `200`, `401`, `403` |
| `GET` | `/api/auth/students/pending-verifications` | `trainer`, `admin` | Fetch pending academic update submissions within caller's institution | `200`, `401`, `403` |
| `PATCH` | `/api/auth/students/:studentId/verify-academics` | `trainer`, `admin` | Approve or reject a student's `pendingAcademicUpdate` and record an `AuditLog` entry | `200`, `400`, `401`, `403`, `404` |
| `PATCH` | `/api/auth/users/:targetUserId/role` | `admin` | Update role or status within institution (enforces Last Admin Guard & broadcasts revocation on demotion/suspension) | `200`, `400`, `401`, `403`, `404`, `409` |
| `POST` | `/api/auth/admin/provision-users` | `admin` | Bulk provision institution accounts via structured payload | `200`, `201`, `400`, `401`, `403` |
| `GET` | `/api/auth/audit-logs` | `admin` | Query institutional `AuditLog` entries | `200`, `401`, `403` |
| `POST` | `/api/auth/use-coins` | Gateway-authenticated | Legacy coin deduction endpoint (enforces server-side `FEATURE_COIN_COSTS`) | `200`, `400`, `401`, `402` |
| `POST` | `/api/auth/refund-coins` | Gateway-authenticated | Legacy coin refund endpoint | `200`, `400`, `401` |

---

## 4. Interview, Live Studio, Directory & Code Runner (`/api/interview`)

All `/api/interview/*` endpoints require `isAuth` at the gateway.

### AI Mock Interviews
| Method | Path | Allowed Roles | Description | Key Status Codes |
| :--- | :--- | :--- | :--- | :--- |
| `POST` | `/api/interview/start` | Authenticated | Reserve/deduct `50` coins (`INTERVIEW_START`) with fenced `CoinReservation` and generate initial AI interview questions (`openai/gpt-oss-120b`) | `200`, `201`, `400`, `401`, `402`, `409`, `504` |
| `POST` | `/api/interview/answer` | Authenticated | Submit answer with anti-gibberish validation, 90s `evaluationToken` fence, and bounded LLM feedback | `200`, `400`, `401`, `404`, `409`, `504` |
| `POST` | `/api/interview/submit` | Authenticated | Alias for `/api/interview/answer` | `200`, `400`, `401`, `404`, `409`, `504` |
| `GET` | `/api/interview/all` | Authenticated | List caller's AI mock interviews | `200`, `401` |
| `GET` | `/api/interview/:id` | Authenticated | Fetch single interview session and scores | `200`, `401`, `403`, `404` |

### Interview Scheduling & Transactional SMTP Notifications
| Method | Path | Allowed Roles | Description | Key Status Codes |
| :--- | :--- | :--- | :--- | :--- |
| `POST` | `/api/interview/schedule` | `trainer`, `admin` | Create `ScheduledInterview` + transactional `EmailNotification` outbox row (`INDIVIDUAL` or `SECTION` fan-out) inside MongoDB session | `201`, `400`, `401`, `403`, `404` |
| `GET` | `/api/interview/schedule` | `student`, `trainer`, `admin` | List scheduled interviews scoped by role and `institutionId` | `200`, `401`, `403` |
| `GET` | `/api/interview/schedule/:id` | `student`, `trainer`, `admin` | Fetch single scheduled session | `200`, `401`, `403`, `404` |
| `PATCH` | `/api/interview/schedule/:id/status` | `trainer`, `admin` | Update status/timing and enqueue `INTERVIEW_RESCHEDULED` / `INTERVIEW_CANCELLED` outbox job | `200`, `400`, `401`, `403`, `404` |
| `DELETE` | `/api/interview/schedule/:id` | `trainer`, `admin` | Cancel/delete schedule (authorized trainer/admin within institution) and enqueue cancellation notification | `200`, `401`, `403`, `404` |

### Live Video Studio & Ephemeral WebRTC TURN (`/live/*` & `/socket.io`)
| Method | Path | Allowed Roles | Description | Key Status Codes |
| :--- | :--- | :--- | :--- | :--- |
| `POST` | `/api/interview/live/join/:scheduleId` | `student`, `trainer` | Authorize tenant/participant match and initialize or join `LiveInterview` room | `200`, `401`, `403`, `404`, `409` |
| `POST` | `/api/interview/live/:liveId/complete` | `trainer` | Persist 6-criteria evaluation rubric, flush debounced Socket.IO code/answer state cleanly via Redis lock, mark room completed | `200`, `400`, `401`, `403`, `404`, `409` |
| `POST` | `/api/interview/live/:liveId/leave` | `student`, `trainer`, `admin` | Record participant leave | `200`, `401`, `403`, `404` |
| `GET` | `/api/interview/live/by-schedule/:scheduleId` | `student`, `trainer`, `admin` | Resolve `LiveInterview` session state by schedule ID | `200`, `401`, `403`, `404` |
| `GET` | `/api/interview/live/schedule/:scheduleId` | `student`, `trainer`, `admin` | Canonical route alias for resolving `LiveInterview` by schedule ID | `200`, `401`, `403`, `404` |
| `GET` | `/api/interview/live/:liveId/ice-servers` | `student`, `trainer`, `admin` | Mint short-lived HMAC-SHA1 Coturn `TURN` + `STUN` ICE configuration for authorized room participants | `200`, `401`, `403`, `404` |
| `GET` | `/api/interview/live/:liveId` | `student`, `trainer`, `admin` | Fetch live interview report (redacts `trainerPrivateNotes` when caller role is `student`) | `200`, `401`, `403`, `404` |

- **Socket.IO Transport**: Proxied through gateway `/socket.io` (WebSocket + polling), scaled horizontally with `@socket.io/redis-adapter`, gated on active Redis session/suspension verification, and subscribed to `auth:session-revoked` for live disconnect enforcement.

### Student Performance Directory & Assignments
| Method | Path | Allowed Roles | Description | Key Status Codes |
| :--- | :--- | :--- | :--- | :--- |
| `GET` | `/api/interview/students-directory` | `trainer`, `admin` | Filterable, sortable cohort metrics (overall, AI, Live, 3-tier academics, DSA/Technical/Communication competencies, `Top N`) | `200`, `401`, `403` |
| `GET` | `/api/interview/students-directory/export` | `trainer`, `admin` | Stream `.csv` or `.xlsx` cohort export with CWE-1236 formula-prefix neutralization and UTF-8 BOM | `200`, `400`, `401`, `403` |
| `POST` | `/api/interview/tasks` | `trainer`, `admin` | Create institutional assignment | `201`, `400`, `401`, `403` |
| `GET` | `/api/interview/tasks` | `student`, `trainer`, `admin` | List institutional assignments | `200`, `401`, `403` |
| `POST` | `/api/interview/tasks/:taskId/submit` | `student` | Submit assignment response | `200`, `201`, `400`, `401`, `403`, `404` |
| `GET` | `/api/interview/tasks/:taskId/submissions` | `trainer`, `admin` | View assignment submissions | `200`, `401`, `403`, `404` |
| `PATCH` | `/api/interview/tasks/:taskId/submissions/:submissionId` | `trainer`, `admin` | Review and score student submission | `200`, `400`, `401`, `403`, `404` |

### Code Execution Proxy
| Method | Path | Allowed Roles | Description | Key Status Codes |
| :--- | :--- | :--- | :--- | :--- |
| `POST` | `/api/interview/code/run` | Authenticated | Submit source code and stdin to external CodeBox sandbox (`CODEBOX_URL`, rate-limited `20/min`) | `200`, `201`, `400`, `401`, `429`, `502`, `503` |
| `POST` | `/api/interview/code/execute` | Authenticated | Alias for `/api/interview/code/run` | `200`, `201`, `400`, `401`, `429`, `502`, `503` |
| `GET` | `/api/interview/code/status/:token` | Authenticated | Poll CodeBox execution status/output | `200`, `400`, `401`, `404`, `502` |

---

## 5. Resume Intelligence (`/api/resume`)

All `/api/resume/*` endpoints require `isAuth` at the gateway.

| Method | Path | Headers / Payload | Description | Key Status Codes |
| :--- | :--- | :--- | :--- | :--- |
| `GET` | `/api/resume/roles` | — | Return supported ATS benchmark target role taxonomy | `200`, `401` |
| `POST` | `/api/resume/upload` | `multipart/form-data` (`resume` PDF), optional `Idempotency-Key`, optional `role` | Validate `%PDF-` signature, extract up to `60,000` chars (`10s` PDF deadline), reserve/deduct `10` coins (`RESUME_SCORE`), run schema-validated Groq analysis (`openai/gpt-oss-20b`, `20s` timeout), cache (`3600s` TTL) | `200`, `400`, `401`, `402`, `409`, `429`, `504` |
| `POST` | `/api/resume/score` | Same as `/upload` | Canonical route alias for ATS scoring | `200`, `400`, `401`, `402`, `409`, `429`, `504` |
| `GET` | `/api/resume/get-resume` | — | Fetch stored resume analysis (returns `200` empty/null payload when none exists yet) | `200`, `401` |
| `DELETE` | `/api/resume/delete` | — | Delete stored resume and evict Redis cache entry | `200`, `401`, `404` |
| `DELETE` | `/` (on `/api/resume`) | — | Alias for `/api/resume/delete` | `200`, `401`, `404` |

---

## 6. Career Roadmaps (`/api/roadmap`)

All `/api/roadmap/*` endpoints require `isAuth` at the gateway.

| Method | Path | Headers / Payload | Description | Key Status Codes |
| :--- | :--- | :--- | :--- | :--- |
| `POST` | `/api/roadmap/generate` | JSON `{ role, targetPackage, useResume }`, optional `Idempotency-Key` | Optionally fetch resume from Redis or Resume Service fallback (`/internal/resume/:userId`), reserve/deduct `20` coins (`ROADMAP_GENERATE`), synthesize curriculum (`openai/gpt-oss-20b`, `20s` timeout), validate resource HTTPS URLs, persist in MongoDB | `200`, `201`, `400`, `401`, `402`, `409`, `429`, `504` |
| `GET` | `/api/roadmap/all` | — | List all roadmaps generated by the authenticated user | `200`, `401` |
| `GET` | `/api/roadmap/:id` | — | Retrieve a specific roadmap belonging to the user | `200`, `401`, `403`, `404` |

---

## 7. Billing & Razorpay Webhooks (`/api/billing`)

| Method | Path | Auth | Description | Key Status Codes |
| :--- | :--- | :--- | :--- | :--- |
| `POST` | `/api/billing/create` | `isAuth` (`20/min` limit) | Create server-side Razorpay order (`starter`: ₹199 / `300` coins) persisted with `status: "created"` | `200`, `201`, `400`, `401`, `429`, `502` |
| `POST` | `/api/billing/verify` | `isAuth` | Constant-time HMAC-SHA256 verification, atomic `processing` claim lock (`30s` stale recovery), authoritative `payments.fetch()` validation, idempotent coin credit keyed by `razorpayOrderId` | `200`, `202`, `400`, `401`, `404`, `410`, `502`, `504` |
| `POST` | `/api/billing/webhook/razorpay` | `X-Razorpay-Signature` HMAC on raw body (no `isAuth`) | Server-to-server signed webhook settlement (`payment.captured`), supports reopening `"expired"` orders (`allowExpired: true`) for delayed captures | `200`, `400`, `401`, `500`, `502` |

---

## 8. Internal Service-to-Service & Health Endpoints

Protected by `x-internal-service-key` (`INTERNAL_SERVICE_SECRET`) on internal Docker network; not exposed via gateway:

| Service | Method | Path | Description |
| :--- | :--- | :--- | :--- |
| All 5 Services | `GET` | `/health` | Service health + MongoDB connection state check (`200` ok / `503` degraded) |
| Auth (`:8001`) | `POST` | `/add-coins` | Idempotent wallet credit called by Billing Service (`idempotencyKey`) |
| Auth (`:8001`) | `POST` | `/internal/coins/deduct` | Authoritative server-priced deduction keyed by `reservationId` |
| Auth (`:8001`) | `POST` | `/internal/coins/refund` | Idempotent coin refund keyed by `reservationId` |
| Auth (`:8001`) | `GET` | `/internal/user/:id` | Internal user lookup |
| Auth (`:8001`) | `GET` | `/internal/institution/students` | Authoritative student directory emails for Interview Service email outbox verification |
| Auth (`:8001`) | `POST` | `/internal/audit-logs` | Append institutional `AuditLog` event from sibling services |
| Resume (`:8002`) | `GET` | `/internal/resume/:userId` | Authoritative MongoDB resume fallback for Roadmap Service on Redis cache miss |

---

## 9. HTTP Status Code Reference

| Code | Meaning in Yugam |
| :--- | :--- |
| `200 OK` | Request succeeded, idempotent cached replay returned, or empty resume baseline returned |
| `201 Created` | Resource (`ScheduledInterview`, `Billing` order, `Roadmap`, `Task`) created |
| `202 Accepted` | Order payment verification is currently locked in `"processing"` state; safe to retry |
| `400 Bad Request` | Invalid input, corrupt/encrypted PDF (`%PDF-` failure), failed payment capture, or invalid signature |
| `401 Unauthorized` | Missing, expired, or invalid `session` cookie or webhook signature |
| `402 Payment Required` | Insufficient interview coin balance (`deductCoins` / late-completion reclaim rejection) |
| `403 Forbidden` | Role mismatch, tenant isolation denial, suspended account, CSRF origin mismatch, or blocked internal path |
| `404 Not Found` | Requested interview, schedule, task, resume, roadmap, or user not found |
| `409 Conflict` | `Idempotency-Key` payload mismatch, active concurrent AI reservation/evaluation lock, or Last Admin violation |
| `410 Gone` | Payment order expired (`> 7` days unsettled) during client `verifyPayment` check |
| `429 Too Many Requests` | Redis-backed gateway rate limit exceeded |
| `502` / `504` | Upstream Razorpay, CodeBox, Auth Service, or bounded (`20s`) LLM deadline exceeded |
| `503 Service Unavailable` | Readiness check degraded (Redis or downstream microservice unhealthy) |
