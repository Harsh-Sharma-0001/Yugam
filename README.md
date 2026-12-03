<div align="center">

  <img src="./frontend/public/Logo_2.png" alt="Yugam Logo" width="145" style="border-radius: 24px;" />

# YUGAM (युगम्)

### _Institutional Placement, Assessment & Real-Time Live + AI Interview Platform_

[![CI Pipeline](https://github.com/Harsh-Sharma-0001/Yugam/actions/workflows/ci.yml/badge.svg)](https://github.com/Harsh-Sharma-0001/Yugam/actions/workflows/ci.yml)
[![Node.js 24 LTS](https://img.shields.io/badge/Node.js-24%20LTS-339933.svg)](./.nvmrc)
[![Frontend](https://img.shields.io/badge/Frontend-React%2019%20%7C%20Vite%208%20%7C%20Tailwind%20v4-2563EB.svg)](./frontend/README.md)
[![Backend](https://img.shields.io/badge/Backend-Express%205%20Microservices-111827.svg)](#-system-architecture--external-dependencies)
[![Real-Time](https://img.shields.io/badge/Real--Time-WebRTC%20%7C%20Socket.IO-D97706.svg)](#-authentication-session-lifecycle--real-time-authorization)
[![Notifications](https://img.shields.io/badge/Notifications-Authenticated%20Domain%20SMTP-059669.svg)](#-authenticated-smtp-transactional-notification-outbox)
[![Testing](https://img.shields.io/badge/Tests-194%20Backend%20%7C%205%20Frontend%20Passing-16A34A.svg)](#-testing-verification--ci-gates)
[![Operations](https://img.shields.io/badge/Runbook-OPERATIONS.md-1F2937.svg)](./OPERATIONS.md)
[![API Reference](https://img.shields.io/badge/API-docs%2FAPI.md-4F46E5.svg)](./docs/API.md)
[![License: ISC](https://img.shields.io/badge/License-ISC-0284C7.svg)](./LICENSE)

<p align="center">
  <b>Yugam</b> is a production-oriented, multi-tenant B2B college placement and technical assessment ecosystem connecting <b>Placement Administrators</b>, <b>Faculty Trainers</b>, and <b>Students</b> under strict institutional isolation. It combines verified 3-tier academic records, conversational AI mock interviews, scheduled peer-to-peer WebRTC live coding interviews, ATS resume scoring, LPA-calibrated career roadmaps, transaction-backed coin billing, and an authenticated SMTP notification outbox.
</p>

</div>

---

## About Yugam

University placement cells require reliable coordination between academic governance, faculty evaluations, and autonomous student readiness tools. Yugam separates concerns across an ingress API Gateway and five domain microservices:

- **Multi-Tenant Institutional Isolation**: Users, schedules, interviews, tasks, notifications, and audit events are scoped by `institutionId`.
- **Tri-Role Institutional Governance**: Dedicated workflows for **Students** (`student`), **Technical Faculty Trainers** (`trainer`), and **College Placement Admins** (`admin`).
- **Deterministic Integrity Over Best-Effort Glue**: Critical financial, billing, session, and scheduling mutations are backed by MongoDB ACID transactions, Redis leases/Pub/Sub, monotonic fencing tokens, and background reconciliation workers rather than unguarded asynchronous callbacks.

---

## Product Showcase

### 1. Landing Page

<div align="center">
  <a href="./docs/screenshots/01-landing-page.png">
    <img src="./docs/screenshots/01-landing-page.png" alt="Yugam Landing Page — Institutional Placement and Multi-Agent Interview Platform" width="100%" />
  </a>
  <p><sub><b>Landing Page</b> — Yugam's multi-agent institutional placement and interview readiness portal linking students, faculty trainers, and placement admins.</sub></p>
</div>

### 2. Student Experience & AI Interviews

<table>
  <tr>
    <td width="50%" valign="top">
      <a href="./docs/screenshots/03-student-dashboard.png">
        <img src="./docs/screenshots/03-student-dashboard.png" alt="Student Dashboard with interview KPIs, skill benchmark radar charts, recent mock interviews, and coin balance" width="100%" />
      </a>
      <p><sub><b>Student Dashboard</b> — Tracks completed interviews, questions solved, average score, technical/HR skill radar analytics, recent transcripts, and coin balance.</sub></p>
    </td>
    <td width="50%" valign="top">
      <a href="./docs/screenshots/05-ai-interview-session.png">
        <img src="./docs/screenshots/05-ai-interview-session.png" alt="AI Mock Interview Active Session with AI interviewer avatar, countdown timer, question prompt, mic controls, and response workspace" width="100%" />
      </a>
      <p><sub><b>AI Mock Interview Active Session</b> — Multi-turn 6-question LangGraph session with countdown timer, mic/code toggles, and bounded answer submission.</sub></p>
    </td>
  </tr>
</table>

### 3. Real-Time Live Interview Studio

<table>
  <tr>
    <td width="50%" valign="top">
      <a href="./docs/screenshots/13-live-interview-trainer.png">
        <img src="./docs/screenshots/13-live-interview-trainer.png" alt="Live Interview Studio Trainer View showing WebRTC peer feed, live question push controls, starter prompts, and synchronized response canvas" width="100%" />
      </a>
      <p><sub><b>Live Interview Studio — Trainer View</b> — Faculty cockpit with WebRTC video, Socket.IO peer presence, live question push, voice dictation, starter prompts, and synchronized answer/code/rubric tabs.</sub></p>
    </td>
    <td width="50%" valign="top">
      <a href="./docs/screenshots/14-live-interview-candidate.png">
        <img src="./docs/screenshots/14-live-interview-candidate.png" alt="Live Interview Studio Candidate View showing WebRTC feed, live room status, pushed questions, speech-to-text dictation, and Monaco code tab" width="100%" />
      </a>
      <p><sub><b>Live Interview Studio — Candidate View</b> — Real-time student workspace with P2P WebRTC video, pushed difficulty-tagged prompts, speech-to-text dictation, and shared Monaco Editor.</sub></p>
    </td>
  </tr>
</table>

### 4. AI-Powered Career Studios & Placement Analytics

<table>
  <tr>
    <td width="50%" valign="top">
      <a href="./docs/screenshots/07-resume-builder.png">
        <img src="./docs/screenshots/07-resume-builder.png" alt="Resume Builder Studio featuring 6-step form stepper, completeness meter, and live A4 ATS resume preview" width="100%" />
      </a>
      <p><sub><b>Resume Builder Studio</b> — 6-step interactive builder with completeness meter, accent selector, live A4 ATS preview, and PDF export.</sub></p>
    </td>
    <td width="50%" valign="top">
      <a href="./docs/screenshots/08-ats-resume-scorer.png">
        <img src="./docs/screenshots/08-ats-resume-scorer.png" alt="ATS Resume Scorer Studio displaying target role benchmark score, skill coverage percentages, and missing vs. matched skills" width="100%" />
      </a>
      <p><sub><b>ATS Resume Scorer Studio</b> — Validates uploaded PDFs, computes role-calibrated ATS scores, and breaks down required vs. preferred skill coverage.</sub></p>
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <a href="./docs/screenshots/09-ai-career-roadmap.png">
        <img src="./docs/screenshots/09-ai-career-roadmap.png" alt="AI Career Roadmap Studio with target role input, LPA compensation tier selector, resume linking toggle, and pathway cards" width="100%" />
      </a>
      <p><sub><b>AI Career Roadmap Studio</b> — Synthesizes LPA-calibrated engineering curriculums with resume context linking, saved roadmaps, and curated resources.</sub></p>
    </td>
    <td width="50%" valign="top">
      <a href="./docs/screenshots/17-student-performance-directory.png">
        <img src="./docs/screenshots/17-student-performance-directory.png" alt="Student Performance and Placement Directory showing cohort filtering, 7-metric sorting, 3-tier academics, domain scores, and Excel/CSV exports" width="100%" />
      </a>
      <p><sub><b>Student Performance &amp; Placement Directory</b> — Multi-metric sorting, Top-N slicing, 3-tier academics, DSA/Technical/Communication breakdown, and CWE-1236 protected exports.</sub></p>
    </td>
  </tr>
</table>

### 5. Professional Email Notifications

<div align="center">
  <a href="./docs/screenshots/20-email-notification.png">
    <img src="./docs/screenshots/20-email-notification.png" alt="Branded Yugam interview scheduling email notification with Obsidian header, status pill, IST timing, preparation guidance, and dashboard CTA" width="760" />
  </a>
  <p><sub><b>Professional Email Notification</b> — Branded transactional interview alert rendered by <code>interviewNotification.template.js</code> and dispatched via authenticated Nodemailer SMTP over TLS.</sub></p>
</div>

<p align="center">
  <b><a href="./docs/SHOWCASE.md">Explore the Complete Product Showcase — All 20 Screenshots</a></b>
</p>

---

## Key Features

### 1. Candidate Student Portal (`/dashboard`, `/interview`, `/live-interview/:scheduleId`, `/resume`, `/scorer`, `/roadmap`)
- **Proctored AI Mock Interviews**: 6-question LangGraph workflow (`openai/gpt-oss-120b`, `temperature: 0.2`) with deterministic pre-LLM anti-gibberish checks (`answerValidator.js`), bounded score aggregation tied to individual question scores, suppression of positive feedback for invalid or low-scoring responses, and downloadable PDF performance reports.
- **Yugam Live Studio (Candidate View)**: Peer-to-peer WebRTC video/audio stage using ephemeral Coturn TURN/STUN credentials, authoritative Socket.IO room presence (`Peer Connected` vs. `Waiting for Peer...`), Web Speech API response transcription, real-time synchronized workspace, and embedded Monaco Editor with external CodeBox execution.
- **Resume Builder & ATS Scorer**: 6-step resume builder with live A4 preview alongside a PDF ATS scorer (`openai/gpt-oss-20b`, `temperature: 0.1`) that validates `%PDF-` signatures and enforces extraction limits (`60,000` chars, `10s` PDF parse deadline).
- **AI Career Roadmaps**: LPA-calibrated learning modules (`openai/gpt-oss-20b`, `temperature: 0.2`) with verified HTTPS documentation links, YouTube Data API v3 tutorials, and interactive progress tracking.
- **3-Tier Verified Academics & Tasks**: Keeps 10th %, 12th %, and B.Tech CGPA on independent scales, routing student mark edits to `pendingAcademicUpdate` for trainer/admin approval.

### 2. Technical Faculty Trainer Portal (`/trainer`, `/schedule`)
- **Interviewer Live Studio Cockpit**: Candidate video stage, 1-click starter prompts, difficulty-tagged live question push, faculty voice dictation, synchronized code execution, and confidential `trainerPrivateNotes` stripped from student report views.
- **6-Criteria Evaluation Rubric**: Weighted scoring across `Problem Solving & Approach` (`20%`), `Code Quality & Clean Architecture` (`20%`), `Technical Knowledge & Fundamentals` (`20%`), `Communication & Articulation` (`15%`), `System Architecture & Scalability` (`15%`), and `Debugging & Edge-Case Handling` (`10%`).
- **Individual & Section Scheduling**: Create, reschedule, or cancel sessions; SMTP delivery is decoupled from scheduling requests via a transactional outbox inside the MongoDB write session.

### 3. Placement Admin & Performance Directory (`/admin`)

```text
+--------------------------------------------------------------------------------------------------------+
| Student Performance & Placement Directory               [ 1 Enrolled ]     [ Export (.xlsx) ] [ Export (.csv) ]|
+--------------------------------------------------------------------------------------------------------+
| Demo Student  [Verified]              ROLL: DEMO-2026-001   SEC: A   INTERVIEW AVG: 74.5/100   CGPA: 8.20 |
| student@example.com • B.Tech CSE                                                                           |
| +------------------------------------------------------------------------------------------------------+ |
| | VERIFIED ACADEMIC BACKGROUND:  10th: 91.0%  •  12th: 86.5%  •  B.Tech: 8.20 / 10                    | |
| | INTERVIEW PERFORMANCE:         Overall: 74.5/100  •  AI Mock: 68.0/100  •  Live Trainer: 81.0/100    | |
| | AI DOMAIN COMPETENCIES:                                                                              | |
| |    DSA Score: 75/100               Technical Score: 80/100             Communication Score: 84/100   | |
| |    [############......]            [##############....]                [################..]          | |
| +------------------------------------------------------------------------------------------------------+ |
+--------------------------------------------------------------------------------------------------------+
```

- **Domain Competency Analytics (`domainClassifier.js`)**: Breaks performance into **DSA**, **Technical**, and **Communication** scores with 7-vector sorting and `Top N` cohort slicing.
- **Spreadsheet Formula-Injection Protection (CWE-1236)**: `.xlsx` (`directory.controller.js`) and UTF-8 BOM `.csv` exports prefix dangerous leading characters (`=`, `+`, `-`, `@`, `\t`, `\r`) before serialization. Note: `.xlsx` generation uses `xlsx` purely for outbound server-generated downloads (never parsing uploaded workbooks).
- **Institutional Governance**: Bulk onboarding, academic verification queue, **Last Admin Guard** (prevents removing the sole institution admin), and a persistent institutional audit trail (`AuditLog`).

---

## Technology Stack

| Layer | Technologies & Libraries |
| :--- | :--- |
| **Frontend** | React `19.2`, Vite `8.1`, Tailwind CSS `v4`, Redux Toolkit `2.12`, React Router `7.18`, `@monaco-editor/react`, Recharts, Motion, Axios, `react-to-print` |
| **Backend** | Node.js `24 LTS` (ESM), Express `5.2`, API Gateway (`http-proxy-middleware`, `express-http-proxy`), custom structured JSON logger with PII/secret redaction |
| **AI & LLM** | LangChain (`@langchain/core`, `@langchain/groq`), LangGraph (`@langchain/langgraph`), Groq Cloud (`openai/gpt-oss-120b` temp `0.2` in Interview; `openai/gpt-oss-20b` temp `0.1` in Resume & temp `0.2` in Roadmap), deterministic `answerValidator.js` & `pdf-parse` |
| **Real-Time Communication** | WebRTC P2P media (`useWebRTC.js`), Coturn ephemeral HMAC-SHA1 TURN/STUN credentials, Socket.IO `4.8` + `@socket.io/redis-adapter`, Web Speech API |
| **Database & Cache** | MongoDB Atlas Replica Set (`mongoose` `9.x`, multi-document ACID transactions via `REQUIRE_MONGO_TRANSACTIONS=true`), Redis `7` (`ioredis`, AOF persistence, `--requirepass`) |
| **Authentication** | Firebase Auth ID tokens (`firebase` client + `firebase-admin` server verification), `HttpOnly` cookie sessions (`session:<id>`, `user_sessions:<uid>`), Redis Pub/Sub revocation (`auth:session-revoked`) |
| **Payments** | Razorpay Checkout & Orders SDK (`razorpay`), constant-time HMAC-SHA256 verification, server-side `payments.fetch()`, signed raw-body webhooks, 2-tier reconciliation workers |
| **Email Infrastructure** | Nodemailer `10.6` authenticated SMTP over TLS (`port 465`) / STARTTLS (`port 587`), transactional MongoDB `EmailNotification` outbox, SPF/DKIM/DMARC verified sender & `replyTo` |
| **DevOps** | Docker multi-service containers (`node:24-alpine`, `redis:7-alpine`), `docker-compose.yml`, GitHub Actions CI, pre-flight CLI scripts (`verify:prod`, `verify:docker`, `verify:smtp`) |
| **Testing & Quality** | `node:test` + `node:assert/strict` (`194` backend tests / `66` suites), Vitest `5.1` + `@testing-library/react` + JSDOM (`5` frontend tests), ESLint `10.6`, `npm audit` |

---

## System Architecture & External Dependencies

### Deployment Boundary
The Compose stack builds and runs **7 containers** on the internal Docker bridge network, while stateful and third-party capabilities connect over authenticated outbound endpoints:

```text
+------------------------------- Docker Compose (7 Containers) -------------------------------+
|                                                                                             |
|  [yugam-gateway :8000] ---> /api/* & /socket.io                                             |
|     ├──> [yugam-auth :8001]       (Identity, RBAC, AuditLog, Transaction-Backed Coin Ledger)|
|     ├──> [yugam-resume :8002]     (PDF Validation, ATS Scoring, /internal/resume fallback)  |
|     ├──> [yugam-interview :8003]  (AI Mock, Live Studio, Socket.IO, Directory, SMTP Outbox) |
|     ├──> [yugam-roadmap :8004]    (LangGraph Curriculum, YouTube Discovery)                 |
|     ├──> [yugam-billing :8005]    (Razorpay Orders, Capture Verification, Signed Webhooks)  |
|     └──> [yugam-redis :6379]      (Sessions, Rate Limits, Cache, Pub/Sub, Socket Adapter)   |
+---------------------------------------------------------------------------------------------+
                                          |
                     Authenticated External Dependencies
        +------------------+------------------+------------------+------------------+
        |                  |                  |                  |                  |
  MongoDB Atlas       Firebase Admin      Groq Cloud         Razorpay API     Northwest SMTP
  (5 DB URIs,         (ID Token Auth)   (gpt-oss-120b/20b)  (Orders/Webhook)  (TLS 465 / 587)
  ACID Replica Set)
                                          |
                 +------------------------+------------------------+
                 |                                                 |
         YouTube Data API v3                          External Execution & Media
         (Roadmap Tutorials)                  CodeBox (`CODEBOX_URL`) + Coturn (`TURN_URLS`)
```

---

## Core Engineering Workflows

### 1. Persistent Coin Reservations & Razorpay Payment Integrity
- **Fenced Reservation Lifecycle (`backend/shared/utils/coinReservationHelper.js`)**:
  1. Paid AI operations (`RESUME_SCORE`: `-10`, `ROADMAP_GENERATE`: `-20`, `INTERVIEW_START`: `-50`) persist a `CoinReservation` (`status: "reserved"`, `leaseExpiresAt`: `5` minutes, monotonic `fencingToken: 1`) **before** calling Auth Service `/internal/coins/deduct`.
  2. Resume and Roadmap requests support client `Idempotency-Key` headers paired with SHA-256 `payloadHash` checks—replays return the stored `responseSnapshot` cleanly, while mismatched payloads return `409 Conflict`.
  3. In-flight AI calls refresh the reservation lease; timeouts or upstream failures execute two-phase refunds (`reserved` → `refund_pending` → `refunded`). Unconfirmed refunds remain in `refund_pending` with unbounded exponential backoff (`nextRefundRetryAt`, `60s` to `1h` cap) so background reconcilers never abandon unrefunded coins.
  4. If a handler completes after losing its `reserved` fence (`resolveFencedLateCompletion`), it never reverts `refund_pending` back to `completed` (preventing races with in-flight HTTP refunds); instead it re-debits via a distinct `:reclaim-<token>` reservation key and persists a status-agnostic `reclaimCompleted: true` + `reclaimReservationId` + `reclaimedAt` marker with retry & structured error logging.
- **Razorpay Settlement Integrity (`billing.controller.js`)**:
  - `POST /api/billing/verify` uses constant-time hex HMAC-SHA256 verification (`timingSafeEqual`), an atomic `"processing"` claim lock (`30s` stale lock recovery), an authoritative `razorpay.payments.fetch()` lookup (`10s` timeout) verifying captured amount/currency/order match, and idempotent wallet crediting in Auth Service keyed by `razorpayOrderId`.
  - Failed payment attempts release `"processing"` back to `"created"` while recording `failedPaymentIds` so retryable orders stay recoverable.
  - `POST /api/billing/webhook/razorpay` is mounted **before** `express.json()` on raw bytes (`parseReqBody: false`), verifies `X-Razorpay-Signature`, and can reopen `"expired"` orders (`allowExpired: true`) for delayed `payment.captured` webhooks. Background reconcilers scan orders `< 24h` every `60s` and `24h–7d` every `1h` (expiring unsettled orders after `7` days).

### 2. Authentication, Session Lifecycle & Real-Time Authorization
1. Client signs in with Firebase and submits its ID token to `POST /api/auth/login`; Auth verifies the token, writes `session:<sessionId>` (7-day TTL) + tracks active session IDs in canonical `user_sessions:<uid>` sets (alongside legacy key cleanup), and issues an `HttpOnly` cookie.
2. On every proxied request, the gateway strips client identity headers, checks `session:<id>` + Redis suspension flag `user:suspended:<uid>`, enforces CSRF origin rules via `FRONTEND_URL`, applies Redis rate limits, and injects verified identity headers + `x-gateway-secret`.
3. `Socket.IO` handshakes authenticate Redis sessions/suspensions, attach `@socket.io/redis-adapter` for horizontal multi-replica rooms, serialize workspace flushes cleanly, and subscribe to Redis Pub/Sub `auth:session-revoked` to immediately disconnect live sockets on account suspension, role change, or `POST /api/auth/logout-all`.

### 3. Bounded AI & Resume/Roadmap Processing
- **Resume Service**: Validates `%PDF-` signatures before parsing, aborts underlying PDFium/PDF.js cleanup (`pdf.destroy()`) immediately on `10s` timeout signals, caps extracted text at `60,000` characters, enforces a `20s` LLM timeout (`withTimeout`), validates structured AI output, and caches summaries in Redis (`RESUME_CACHE_TTL_SECONDS = 3600`).
- **Roadmap Service**: Persists generated curriculums in MongoDB; when `useResume=true` and Redis cache misses, falls back authoritatively to Resume Service over `GET /internal/resume/:userId` (`INTERNAL_SERVICE_SECRET`), enforces `20s` LLM deadlines, and restricts tutorial/doc links to allowlisted HTTPS origins.

### 4. Authenticated SMTP Transactional Notification Outbox
- **Scheduling Decoupling**: `schedule.controller.js` writes `ScheduledInterview` and `EmailNotification` records in one MongoDB transaction; SMTP delivery is decoupled from scheduling requests via this transactional outbox.
- **Outbox Worker (`email.service.js`)**: Deduplicates outbox jobs via deterministic `idempotencyKey` (`<scheduleId>:<type>:<version>`) and reduces duplicate-delivery risk using atomic `claimToken` + `leaseExpiresAt` (`2`-minute leases), authoritative Auth Service recipient email checks, institutional college-name resolution, and `Asia/Kolkata` (`IST`) template formatting (`interviewNotification.template.js`).
- **Authenticated Nodemailer SMTP Transport**: Sends via TLS (`port 465`, `secure: true`) or STARTTLS (`port 587`, `secure: false`, `requireTLS: true`) with `rejectUnauthorized: true`, explicit socket timeouts, and verified SPF/DKIM/DMARC sender + `replyTo` headers. Recipient rejections (`EAUTH` / `rejected[]`) retry with bounded backoff (`1m`, `5m`, `15m`, max `3` attempts); ambiguous post-`DATA` drops/timeouts or expired final-attempt leases move cleanly to `"delivery_uncertain"` without blind resends.

---

## Security & Reliability Summary

- **Gateway Defense-in-Depth**: Sets `Content-Security-Policy`, `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy`, `Permissions-Policy`, and production `Strict-Transport-Security`, while blocking external requests to `/api/auth/add-coins` and `/api/auth/internal/*` (`403 Forbidden`).
- **Credential & PII Hygiene**: Custom logger redacts emails, passwords, tokens, session IDs, resume bodies, and interview transcripts; HTTP access logs strip query strings; `.gitignore` and `backend/.dockerignore` exclude `.env*`, `*serviceAccountKey*.json`, `*.pem`, and `*.key`.
- **Mandatory Production Invariants (`verify:prod`)**: Enforces `NODE_ENV=production`, `REQUIRE_MONGO_TRANSACTIONS=true`, strong internal secrets, all 5 MongoDB URIs, `REDIS_PASSWORD`, non-test Razorpay live keys, bare HTTPS `FRONTEND_URL`, remote `CODEBOX_URL` + token, and complete TLS SMTP config (unless `EMAIL_NOTIFICATIONS_ENABLED=false`).

---

## Repository Structure

```text
Yugam/
├── .github/workflows/ci.yml      # Enforced test/lint/build/Compose gates & advisory audit jobs
├── .nvmrc                        # Pinned Node.js 24 LTS runtime
├── docs/
│   ├── API.md                    # Complete endpoint, auth, idempotency & status code reference
│   ├── SHOWCASE.md               # Complete 20-screenshot visual walkthrough across all portals
│   └── screenshots/              # Verified application UI screenshots (01–20 PNGs)
├── backend/
│   ├── docker-compose.yml        # 7-container production topology (gateway, 5 services, redis)
│   ├── .dockerignore             # Excludes .env*, serviceAccountKey*.json, keys, logs, uploads
│   ├── .env.example              # Unified Compose/root environment template
│   ├── gateway/                  # API Gateway (:8000) — auth, CSRF, rate limits, WS/HTTP proxy
│   ├── services/
│   │   ├── auth/                 # Auth, Governance & Coin Ledger (:8001)
│   │   ├── resume/               # PDF Extraction & ATS Scorer (:8002)
│   │   ├── interview/            # AI Mock, Live Studio, Socket.IO, Directory & SMTP Outbox (:8003)
│   │   ├── roadmap/              # LangGraph Career Roadmaps & YouTube Discovery (:8004)
│   │   └── billing/              # Razorpay Orders, Capture Verification & Webhooks (:8005)
│   ├── shared/                   # Logger, CoinClient, Redis client, AsyncTimeout, CoinReservationHelper
│   ├── scripts/
│   │   ├── verify-prod-env.js    # Production env validator CLI (`npm run verify:prod --prefix backend`)
│   │   ├── verify-docker-stack.js# Live Compose stack verifier (`npm run verify:docker --prefix backend`)
│   │   └── verify-smtp.js        # Opt-in SMTP connectivity/TLS check (`npm run verify:smtp --prefix backend`)
│   └── tests/                    # 194 automated tests across 66 suites (`node:test`)
├── frontend/
│   ├── README.md                 # Frontend architecture, scripts & Vite env docs
│   └── src/                      # React 19 SPA (`api`, `apis`, `components`, `hooks`, `pages`, `redux`, `tests`, `utils`)
├── OPERATIONS.md                 # Production release checklist & incident recovery runbooks
├── LICENSE
└── README.md
```

---

## Getting Started

### Prerequisites
- **Node.js `24 LTS`** (matches `.nvmrc` and CI; required for Vitest `5.1` + backend ESM test runners)
- **Docker Desktop** (for containerized stack or local Redis)
- External service accounts/keys: **MongoDB Atlas** (Replica Set), **Firebase Admin**, **Groq Cloud**, **Razorpay**, **YouTube Data API v3**, external **CodeBox** runner (`CODEBOX_URL`), and an **authenticated SMTP mailbox** (e.g., Northwest Registered Agent).

### Option A — Full Docker Compose Stack (Recommended Backend Setup)
Docker Compose binds port `8000` (`gateway`) and runs all `6` Node microservices + `redis`. Pass `backend/.env` explicitly when invoking Compose:

```bash
cp backend/.env.example backend/.env
# Fill secrets in backend/.env before starting
docker compose --env-file backend/.env -f backend/docker-compose.yml up -d --build
```

Verify readiness (`http://localhost:8000/health/ready`):
```bash
docker compose --env-file backend/.env -f backend/docker-compose.yml ps
```

Then run the Vite frontend client against the Dockerized gateway:
```bash
cp frontend/.env.example frontend/.env
npm install --prefix frontend
npm run dev --prefix frontend
```

> **Port Conflict Note (`EADDRINUSE`)**: Do **not** run local `npm run dev` terminals for services that are already running inside Docker Compose, as both bind ports `8000–8005`. Use either full Compose (Option A) or Redis-only + local terminals (Option B).

### Option B — Local Multi-Terminal Development Mode
Start only Redis in Docker, configure `backend/.env` (or per-service `.env` files), and launch the services separately:

```bash
docker compose --env-file backend/.env -f backend/docker-compose.yml up -d redis

# Run each in a separate terminal (install deps first with npm install):
npm run dev --prefix backend/gateway
npm run dev --prefix backend/services/auth
npm run dev --prefix backend/services/resume
npm run dev --prefix backend/services/interview
npm run dev --prefix backend/services/roadmap
npm run dev --prefix backend/services/billing
npm run dev --prefix frontend
```

---

## Environment Configuration

Configure `backend/.env` for unified Compose execution (never commit real secrets):

| Variable(s) | Purpose | Notes |
| :--- | :--- | :--- |
| `NODE_ENV`, `REQUIRE_MONGO_TRANSACTIONS` | Runtime & ACID enforcement | Must be `"production"` and `"true"` in production |
| `GATEWAY_INTERNAL_SECRET`, `INTERNAL_SERVICE_SECRET` | Service-to-service trust | Cryptographic random strings (`>= 16` / `>= 24` chars) |
| `MONGODB_URL_AUTH`, `_RESUME`, `_INTERVIEW`, `_ROADMAP`, `_BILLING` | Per-service MongoDB Atlas URIs | Replica-set URIs (`mongodb+srv://...`); all 5 required |
| `REDIS_PASSWORD` | Redis authentication | Required in production; injected into `REDIS_URL` by Compose |
| `FIREBASE_SERVICE_ACCOUNT_JSON` / `_BASE64` | Firebase Admin credentials | Single-line JSON or base64-encoded JSON (`project_id` + `private_key`); local `serviceAccountKey.json` fallback in dev only |
| `BOOTSTRAP_ADMIN_EMAILS`, `BOOTSTRAP_TRAINER_EMAILS` | Initial elevated accounts | Comma-separated emails allowed elevated role on first login when `ALLOW_SELF_ROLE_SIGNUP=false` |
| `GROQ_API_KEY`, `YOUTUBE_API_KEY` | AI & Roadmap enrichment | Groq API required (`>= 16` chars); YouTube falls back to search links if omitted |
| `RAZORPAY_KEY_ID`, `RAZORPAY_KEY_SECRET`, `RAZORPAY_WEBHOOK_SECRET` | Coin checkout & webhooks | Production requires `rzp_live_*` key ID |
| `CODEBOX_URL`, `CODEBOX_AUTH_TOKEN` | External code execution | Must point to a non-localhost sandbox host with auth token |
| `TURN_URLS`, `TURN_STATIC_SECRET` | Ephemeral WebRTC TURN | Optional in local STUN-only dev; HMAC secret (`>= 16` chars) required if `TURN_URLS` is set |
| `FRONTEND_URL` | CORS & CSRF origin | Single bare HTTPS origin in production (`https://app.yourdomain.com`, no trailing slash) |
| `EMAIL_NOTIFICATIONS_ENABLED`, `EMAIL_FROM_NAME`, `EMAIL_FROM_ADDRESS`, `EMAIL_REPLY_TO`, `EMAIL_TIMEZONE` | Notification identity | Defaults to `Yugam` / configured sender & reply-to address / `Asia/Kolkata` |
| `SMTP_HOST`, `SMTP_PORT`, `SMTP_SECURE`, `SMTP_USER`, `SMTP_PASS`, `SMTP_REQUIRE_TLS` | Authenticated Domain SMTP | Obtain host, port (`465` TLS or `587` STARTTLS), and mailbox password from your domain email provider; keep out of Git |

Frontend variables live in `frontend/.env` (`VITE_FIREBASE_APIKEY`, `VITE_RAZORPAY_KEY_ID`, `VITE_BACKEND_URL`); permanent secrets such as `TURN_STATIC_SECRET` or `SMTP_PASS` are never placed in `frontend/`.

---

## Testing, Verification & CI Gates

### Automated Verification Summary
| Suite / Gate | Scope Covered | Latest Verified Count / Status |
| :--- | :--- | :--- |
| `npm test --prefix backend` | `node:test` suites covering RBAC, tenant isolation, CWE-1236 exports, coin reservations & in-flight refund fencing, Razorpay webhooks & capture recovery, mocked SMTP outbox, PDF bounds, TURN TTL, `verify:prod`, E2E smoke | **`194` passed / `66` suites (`0` failed)** |
| `npm test --prefix frontend` | Vitest + Testing Library covering `ErrorBoundary` recovery & stable `Idempotency-Key` retry persistence in Scorer/Roadmap | **`5` passed (`0` failed)** |
| `npm run lint --prefix frontend` | ESLint across all frontend source and React Hooks rules | **`0` errors, `0` warnings** |
| `npm run build --prefix frontend` | Production bundle compilation via Vite 8 | **`0` errors** (`1176` modules) |

### Local Verification Commands
```bash
# 1. Automated tests
npm test --prefix backend
npm test --prefix frontend

# 2. Frontend static analysis & bundle build
npm run lint --prefix frontend
npm run build --prefix frontend

# 3. Backend syntax & pre-flight checks
find backend -name "*.js" -not -path "*/node_modules/*" -exec node --check {} +
npm run verify:prod --prefix backend
docker compose --env-file backend/.env -f backend/docker-compose.yml config -q

# 4. Opt-in live Docker stack verification (boots Compose, checks 7 healthy containers, Redis auth, /health/ready, CSRF 403, then tears down)
npm run verify:docker --prefix backend

# 5. Opt-in SMTP connectivity & TLS verification (never runs in CI)
npm run verify:smtp --prefix backend
# Optional: send one explicit verification email to an authorized recipient
node backend/scripts/verify-smtp.js --send-to you@yourdomain.com
```

### Continuous Integration & Release Verification
GitHub Actions ([`.github/workflows/ci.yml`](./.github/workflows/ci.yml)) runs two jobs on every push and pull request targeting `main`/`master` on `ubuntu-latest` with **Node.js 24**:
- **Enforced CI Gates**: Backend dependency installation (`npm ci`), repository-wide JavaScript syntax check (`node --check`), `docker compose config -q`, `npm test --prefix backend`, `npm run lint --prefix frontend`, `npm test --prefix frontend`, and `npm run build --prefix frontend`.
- **Advisory Checks (`continue-on-error: true`)**: `npm audit --omit=dev --audit-level=high` across `backend/gateway`, `backend/services/*`, and `frontend`.
- **Manual Release Tasks**: Staging/production container deployment, secrets injection, Coturn/CodeBox provisioning, and live SMTP opt-in delivery (`verify:smtp`) remain manual release operations governed by [OPERATIONS.md](./OPERATIONS.md).

---

## API Overview

See [**docs/API.md**](./docs/API.md) for full request/response contracts, required headers, gateway rate limits, internal endpoints, and HTTP status codes:

- **Gateway & Health**: `/health/live`, `/health/ready`, `/api/me`
- **Auth & Governance (`/api/auth`)**: `/login`, `/signup`, `/logout`, `/logout-all`, `/profile`, `/users`, `/students/pending-verifications`, `/students/:studentId/verify-academics`, `/users/:targetUserId/role`, `/admin/provision-users`, `/audit-logs`
- **Interview, Scheduling, Live Studio & Directory (`/api/interview`)**: `/start`, `/answer`, `/submit`, `/all`, `/:id`, `/schedule`, `/schedule/:id/status`, `/live/join/:scheduleId`, `/live/schedule/:scheduleId`, `/live/:liveId/ice-servers`, `/live/:liveId/complete`, `/live/:liveId/leave`, `/live/:liveId`, `/students-directory`, `/students-directory/export`, `/tasks`, `/code/run`, `/code/execute`, `/code/status/:token`
- **Resume (`/api/resume`)**: `/roles`, `/upload`, `/score`, `/get-resume`, `/delete`
- **Roadmap (`/api/roadmap`)**: `/generate`, `/all`, `/:id`
- **Billing (`/api/billing`)**: `/create`, `/verify`, `/webhook/razorpay`

---

## Troubleshooting Guide

| Symptom | Likely Cause | Fix |
| :--- | :--- | :--- |
| **`EADDRINUSE` on `8000–8005`** | Running local `npm run dev` while Docker Compose containers are up | Stop Compose (`docker compose --env-file backend/.env -f backend/docker-compose.yml down`) or run only `redis` in Docker |
| **`GET /health/ready` returns `503`** | Missing `REDIS_PASSWORD`, MongoDB Atlas network allowlist block, or stopped microservice | Inspect `/health/ready` JSON (`checks.redis` / `checks.downstream`) and container logs (`docker compose ... logs`) |
| **`[EmailService] Skipped`** | `EMAIL_NOTIFICATIONS_ENABLED !== "true"` or incomplete `SMTP_*` env vars | Populate `SMTP_HOST`, `SMTP_PORT`, `SMTP_SECURE`, `SMTP_USER`, `SMTP_PASS`, then run `npm run verify:smtp --prefix backend` |
| **`verify:prod` rejects `FRONTEND_URL`** | Trailing slash, path, `http://` scheme, or comma-separated origins | Set a single bare origin such as `https://app.yourdomain.com` |
| **CSRF `403` on POST/PUT/DELETE** | Browser `Origin` header differs from `FRONTEND_URL` | Align `FRONTEND_URL` with the exact frontend origin (`http://localhost:5173` in local dev) |
| **`409 Conflict` on Resume/Roadmap retry** | Client reused `Idempotency-Key` with a modified payload | Use a new `Idempotency-Key` when switching role/package or uploading a different PDF |

---

## Known Limitations & Scope
- **External CodeBox & Coturn Infrastructure**: Containerized `CODEBOX_URL` code execution sandboxes and Coturn TURN relay servers must be provisioned externally to enable multi-language code execution and symmetric-NAT WebRTC relay fallback.
- **Advisorily Tracked Upstream Dependencies**:
  - `xlsx` in `backend/services/interview` carries an unpatched upstream SheetJS advisory (no fix available on npm); its usage is strictly limited to server-generated outbound `.xlsx` report exports in `directory.controller.js`.
  - Remaining High advisories in `frontend` trace to breaking major updates inside `firebase`/`@firebase/firestore` and `socket.io-client` transitive packages (`0` Critical advisories remain).
- **Single-Region Wallet Plan**: Billing currently exposes the `starter` package (`₹199` / `300` coins) defined server-side in `billing.controller.js`.

---

## Planned Improvements
- Multi-tier institutional billing plans and invoice PDF receipts.
- Automated Playwright browser E2E suite alongside GitHub Actions preview environments.
- Replace SheetJS `xlsx` export writer with a maintained zero-advisory OOXML generator.

---

## Author & License

- **Harsh Sharma** — Creator, System Architecture & Full-Stack Engineering
- Licensed under the [ISC License](./LICENSE).
