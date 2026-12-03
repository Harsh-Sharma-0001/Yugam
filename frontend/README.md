# Yugam Frontend Client

Single-page application for **Yugam** built with **React 19**, **Vite 8**, **Tailwind CSS v4**, **Redux Toolkit**, and **Node.js 24 LTS**.

## Architecture & Directory Layout

```text
frontend/
├── .env.example          # Required public Vite configuration variables
├── package.json          # Scripts & dependencies (React 19, Vite 8, Vitest 5, ESLint 10)
└── src/
    ├── api/              # Feature API clients (Idempotency-Key reuse for Scorer & Roadmap)
    ├── apis/             # Gateway HTTP helpers & Axios setup (withCredentials enabled)
    ├── assets/           # Static media assets
    ├── components/       # UI components, route guards & global ErrorBoundary recovery UI
    ├── hooks/            # Custom React hooks (useWebRTC camera/mic cleanup & ICE setup)
    ├── pages/            # Student, Trainer, Admin, Live Studio, Resume, Scorer & Billing views
    ├── redux/            # Client store & slices (user, resume, interview, roadmap)
    ├── tests/            # Vitest + @testing-library/react regression tests (5 tests)
    └── utils/            # Client formatting & helper utilities
```

### Key Client Safeguards
- **Cookie + CSRF Alignment**: Requests target `VITE_BACKEND_URL` with credentials included; gateway validates `Origin` against `FRONTEND_URL`.
- **Stable Client Idempotency Keys**: Paid AI flows (`Scorer`, `Roadmap`) generate a `crypto.randomUUID()` `Idempotency-Key` per logical submission and reuse it across failed retries until inputs change.
- **Bounded WebRTC Lifecycle (`useWebRTC.js`)**: Fetches ephemeral Coturn `TURN`/`STUN` credentials from `/api/interview/live/:liveId/ice-servers` (never storing `TURN_STATIC_SECRET` in `VITE_*` variables) and stops acquired media tracks on early unmount.
- **ErrorBoundary Protection**: Captures runtime UI exceptions cleanly with recovery controls.

---

## Requirements & Setup

- **Node.js `24 LTS`** (`>= 22.12.0` required by Vitest 5 and Vite 8)

```bash
cp frontend/.env.example frontend/.env
npm install --prefix frontend
```

### Environment Variables (`frontend/.env`)
| Variable | Description | Example |
| :--- | :--- | :--- |
| `VITE_BACKEND_URL` | API Gateway base URL | `http://localhost:8000` |
| `VITE_FIREBASE_APIKEY` | Public Firebase Web API Key for client authentication | `your_firebase_web_api_key` |
| `VITE_RAZORPAY_KEY_ID` | Public Razorpay Checkout Key ID | `your_razorpay_key_id` |

> Never add backend secrets (`SMTP_PASS`, `TURN_STATIC_SECRET`, `INTERNAL_SERVICE_SECRET`, Razorpay key secrets) to `frontend/.env`.

---

## Scripts

```bash
npm run dev --prefix frontend      # Start Vite dev server (http://localhost:5173)
npm run build --prefix frontend    # Compile production bundle into dist/
npm run lint --prefix frontend     # Run ESLint across all frontend source files
npm test --prefix frontend         # Execute Vitest unit & component regression tests
npm run preview --prefix frontend  # Preview compiled dist/ bundle locally
```
