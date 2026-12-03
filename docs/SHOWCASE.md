# Yugam — Complete Product Showcase

[← Back to Main README](../README.md) • [API Reference](./API.md)

Visual walkthrough of all **20 screens** across Yugam's Landing, Authentication, Candidate Student Portal, Technical Faculty Trainer Cockpit, Real-Time Live Video Studio, Placement Admin Directory, Billing, and Transactional Email Infrastructure. Click any screenshot to open the full-resolution original PNG.

---

## Table of Contents

- [Section 1 — Landing & Authentication](#section-1--landing--authentication)
- [Section 2 — Student Portal](#section-2--student-portal)
- [Section 3 — Technical Faculty Trainer Portal & Live Studio](#section-3--technical-faculty-trainer-portal--live-studio)
- [Section 4 — College Placement Admin Portal](#section-4--college-placement-admin-portal)
- [Section 5 — Billing & Professional Email Infrastructure](#section-5--billing--professional-email-infrastructure)

---

## Section 1 — Landing & Authentication

### 01. Landing Page

<a href="./screenshots/01-landing-page.png">
  <img src="./screenshots/01-landing-page.png" alt="Yugam Landing Page showing multi-agent interview platform hero, call-to-action, and dashboard preview" width="100%" />
</a>

- **Purpose**: Public entry point introducing Yugam's AI-assisted and institutional interview preparation ecosystem.
- **Visible Capabilities**: Hero headline, primary CTA (`Get Started For Free`), top navigation login entry, and preview of the Obsidian-and-White analytics dashboard.

### 02. Login / Role Selection

<a href="./screenshots/02-role-selection.png">
  <img src="./screenshots/02-role-selection.png" alt="Yugam Login and Role Selection screen with Student, Technical Trainer, and College Admin portal switcher and Firebase Google SSO" width="100%" />
</a>

- **Purpose**: Role-scoped institutional sign-in entry point backed by Firebase Authentication.
- **Visible Capabilities**: Role selector (`Student`, `Technical Trainer`, `College Admin`), role-specific workspace summary, and Google SSO trigger (`Continue with Google as Student`). Server-side login enforces `ALLOW_SELF_ROLE_SIGNUP` and bootstraps elevated accounts via environment allowlists.

---

## Section 2 — Student Portal

### 03. Student Dashboard

<a href="./screenshots/03-student-dashboard.png">
  <img src="./screenshots/03-student-dashboard.png" alt="Student Dashboard displaying total interviews, questions solved, completion count, average score, radar charts, recent sessions, and coin balance" width="100%" />
</a>

- **Purpose**: Unified student workspace summarizing mock interview metrics, skills radar analytics, and wallet balance.
- **Visible Capabilities**: KPI cards (`Total Interviews`, `Questions Solved`, `Completed`, `Average Score`), Technical & HR benchmark radar charts, recent interview cards, sidebar navigation (`Assigned Tasks`, `Resume Builder`, `Resume Scorer`, `Roadmap Builder`), and active `Interview Coins` balance.

### 04. AI Mock Interview Setup

<a href="./screenshots/04-ai-interview-setup.png">
  <img src="./screenshots/04-ai-interview-setup.png" alt="AI Mock Interview Setup screen with target role input, Technical/HR selector, resume toggle, PDF upload card, and Start Interview action" width="880" />
</a>

- **Purpose**: Configures a personalized 6-question AI mock interview session (`INTERVIEW_START`, `50` coins).
- **Visible Capabilities**: Target role input, interview type toggle (`Technical` / `Hr`), `Use Resume` switch reading stored resume context, inline PDF upload card, and `Start Interview` submission.

### 05. AI Mock Interview Active Session

<a href="./screenshots/05-ai-interview-session.png">
  <img src="./screenshots/05-ai-interview-session.png" alt="AI Mock Interview Active Session with AI interviewer video avatar, 68s countdown ring, question 1 of 6, mic/camera/code buttons, and answer box" width="100%" />
</a>

- **Purpose**: Interactive proctored AI interview room running a multi-turn LangGraph session (`openai/gpt-oss-120b`).
- **Visible Capabilities**: AI interviewer stage, per-question countdown timer, progress bar (`1/6`), microphone/camera/code-editor toggles, speech/text answer canvas, and `Ctrl+Enter` / `Submit Answer` evaluation trigger backed by optimistic locking (`evaluationToken`).

### 06. AI Interview Performance Report

<a href="./screenshots/06-ai-interview-report.png">
  <img src="./screenshots/06-ai-interview-report.png" alt="AI Interview Performance Report displaying overall 38/100 score, 6 questions summary, Strengths, Areas to Improve, and Download PDF button" width="760" />
</a>

- **Purpose**: Post-interview evaluation breakdown generated deterministically from question averages and schema-validated feedback.
- **Visible Capabilities**: `Download PDF` action, overall score (`38/100`), question count, narrative `Interview Summary`, `Strengths`, and `Areas to Improve` panels.

### 07. Resume Builder Studio

<a href="./screenshots/07-resume-builder.png">
  <img src="./screenshots/07-resume-builder.png" alt="Resume Builder Studio showing 6-step navigation bar, completeness meter, personal info form, accent switcher, and live A4 ATS resume preview" width="100%" />
</a>

- **Purpose**: Split-screen interactive resume authoring studio with real-time A4 layout preview.
- **Visible Capabilities**: 6-step section stepper (`Personal`, `Summary`, `Skills`, `Experience`, `Projects`, `Education`), `Resume Completeness Meter`, accent color selector, live A4 ATS canvas, and `Download PDF` export (`RESUME_PDF_DOWNLOAD`).

### 08. ATS Resume Scorer Studio

<a href="./screenshots/08-ats-resume-scorer.png">
  <img src="./screenshots/08-ats-resume-scorer.png" alt="ATS Resume Scorer Studio displaying 85/100 ATS score, role benchmark match, coverage bars, and missing vs. matched skill pills" width="100%" />
</a>

- **Purpose**: Evaluates uploaded `%PDF-` resumes against target engineering role benchmarks (`openai/gpt-oss-20b`).
- **Visible Capabilities**: Target role benchmark badge (`Data Analyst`), `85/100` ATS score gauge, `Overall Coverage` / `Required Skills` / `Preferred Skills` bars, filterable skill tags (`All`, `Missing Required`, `Missing Preferred`, `Matched`), and direct `Build Learning Roadmap` link.

### 09. AI Career Roadmap Studio

<a href="./screenshots/09-ai-career-roadmap.png">
  <img src="./screenshots/09-ai-career-roadmap.png" alt="AI Career Roadmap Studio displaying target career role input, compensation tier selector, Link Resume toggle, saved roadmaps badge, and engineering pathways" width="100%" />
</a>

- **Purpose**: Generates structured multi-week career roadmaps calibrated to target roles and compensation tiers (`openai/gpt-oss-20b`).
- **Visible Capabilities**: Target role field, package tier buttons (`10 LPA`–`40 LPA`), `Link Resume` toggle (with authoritative Resume Service fallback), `Saved Roadmaps` counter, and quick-fill engineering specialization pathways.

### 10. Student Tasks & Assignments

<a href="./screenshots/10-student-assignments.png">
  <img src="./screenshots/10-student-assignments.png" alt="Student Tasks and Assignments view showing institutional tasks tab and active assignments empty state" width="100%" />
</a>

- **Purpose**: Displays institutional assignments scoped to the student's college and section.
- **Visible Capabilities**: `Overview` / `Tasks & Deadlines` tab switcher, institutional tenant header, coin wallet, and assignment submission workspace (`No Active Tasks` when none are assigned).

---

## Section 3 — Technical Faculty Trainer Portal & Live Studio

### 11. Technical Faculty Trainer Dashboard

<a href="./screenshots/11-trainer-dashboard.png">
  <img src="./screenshots/11-trainer-dashboard.png" alt="Technical Faculty Trainer Dashboard displaying interviews conducted, questions evaluated, average score given, skill radar, and Schedule Interview button" width="100%" />
</a>

- **Purpose**: Faculty cockpit summarizing conducted live interviews, candidate evaluations, and institutional directory access.
- **Visible Capabilities**: Trainer KPI cards (`Interviews Conducted`, `Questions Evaluated`, `Completed`, `Average Score`), `Schedule Interview` trigger, `Students Directory` tab, and recent mock/live session cards.

### 12. Interview Scheduling Modal

<a href="./screenshots/12-interview-scheduling.png">
  <img src="./screenshots/12-interview-scheduling.png" alt="Schedule Student Interview modal showing AI vs. Live mode selector, audience type, student lookup, category, date/time, duration, and instructions" width="660" />
</a>

- **Purpose**: Schedules individual or batch-section AI/Live interviews while atomically enqueueing transactional SMTP notifications.
- **Visible Capabilities**: Format selector (`AI Mock Interview` vs. `Live Trainer Session`), audience type (`Individual Student` / section), roll/email/name lookup, target role, category, scheduled IST date/time, duration, and instructions.

### 13. Live Interview Studio — Trainer View

<a href="./screenshots/13-live-interview-trainer.png">
  <img src="./screenshots/13-live-interview-trainer.png" alt="Live Interview Studio Trainer View showing WebRTC peer feed, live question push box, quick starter prompts, and candidate live streamed response" width="100%" />
</a>

- **Purpose**: Faculty-side real-time interview studio for conducting 1-on-1 live video and coding rounds.
- **Visible Capabilities**: P2P WebRTC video stage (`Mic On`, `Camera On`, `Reconnect`), Socket.IO `Peer Connected` indicator, custom & 1-click starter prompt push (`System Design`, `DSA / Complexity`, `Core Concepts`, `Debugging Scenario`), `Voice Dictate`, and tabbed `Live Answer & Voice`, `Shared Monaco Code`, and `Rubric & Notes` workspace.

### 14. Live Interview Studio — Candidate View

<a href="./screenshots/14-live-interview-candidate.png">
  <img src="./screenshots/14-live-interview-candidate.png" alt="Live Interview Studio Candidate View showing student WebRTC video, trainer presence, pushed questions, speech-to-text dictation, and Monaco code tab" width="100%" />
</a>

- **Purpose**: Student-side real-time live interview workspace synchronized with the faculty interviewer.
- **Visible Capabilities**: WebRTC video stage with trainer presence badge, incoming difficulty-tagged question feed, `Voice Dictate` speech-to-text answer box (`Live Synced with Trainer Room`), and `Shared Monaco Code` tab for sandboxed execution.

### 15. Live Interview Evaluation & Report

<a href="./screenshots/15-live-interview-evaluation.png">
  <img src="./screenshots/15-live-interview-evaluation.png" alt="Live Interview Evaluation workspace showing 6-criteria weighted rubric sliders, strengths/improvement tags, summary feedback, and confidential faculty private notes" width="100%" />
</a>

- **Purpose**: Structured post-round assessment tab used by faculty to score candidates and finalize live sessions.
- **Visible Capabilities**: 6-criteria weighted rubric sliders (`Correctness`, `Problem Solving`, `Efficiency & Complexity`, `Clarity & Structure`, `Technical Relevance`, `Communication`), `Candidate Strengths` & `Areas for Improvement` tag builders, candidate-facing `Summary Feedback`, and `Faculty Private Notes` (redacted from student views).

---

## Section 4 — College Placement Admin Portal

### 16. College Placement Admin Dashboard

<a href="./screenshots/16-admin-dashboard.png">
  <img src="./screenshots/16-admin-dashboard.png" alt="College Placement Admin Dashboard displaying institutional overview, trainers count, students directory, and permissions tabs" width="100%" />
</a>

- **Purpose**: Institutional command view for placement coordinators managing campus cohorts, faculty, and verification queues.
- **Visible Capabilities**: Institution-scoped tabs (`Overview`, `Tasks & Deadlines`, `Students Directory`, `Trainers Directory`, `Permissions & Academic Verification`), `Schedule Interview` trigger, and institutional analytics overview.

### 17. Student Performance & Placement Directory

<a href="./screenshots/17-student-performance-directory.png">
  <img src="./screenshots/17-student-performance-directory.png" alt="Student Performance and Placement Directory displaying cohort search, section/score/CGPA filters, Top-N input, 7-metric sorting, domain breakdown, and Excel/CSV exports" width="100%" />
</a>

- **Purpose**: Cross-service cohort analytics directory combining verified academics with AI and Live interview metrics.
- **Visible Capabilities**: Search, section/score/CGPA filters, `Top N` cohort slicing, 7-vector sorting (`Avg. Interview Score`, `DSA`, `Technical`, `Communication`, `Current CGPA`, `Name`, `Roll Number`), expandable 3-tier academic cards, and CWE-1236 protected `.xlsx` / `.csv` exports.

### 18. Institutional Governance & Academic Verification

<a href="./screenshots/18-institutional-governance.png">
  <img src="./screenshots/18-institutional-governance.png" alt="Institutional Governance screen showing Pending Academic Verification Queue, Bulk Provision Users button, and Role Assignment table" width="100%" />
</a>

- **Purpose**: Enforces role-based access control, academic data verification, and bulk onboarding within the institution.
- **Visible Capabilities**: `Pending Academic Verification Queue`, `Bulk Provision Users` modal trigger, and `Role Assignment & Security Scoping` table guarded by the Last Admin Guard and session revocation Pub/Sub.

---

## Section 5 — Billing & Professional Email Infrastructure

### 19. Billing & Coin Purchase

<a href="./screenshots/19-billing-coin-system.png">
  <img src="./screenshots/19-billing-coin-system.png" alt="Interview Coins billing screen showing Free 150-coin tier and Starter 199 INR 300-coin top-up plan" width="100%" />
</a>

- **Purpose**: Coin top-up storefront backed by Razorpay Orders, server-side capture verification, and idempotent wallet crediting.
- **Visible Capabilities**: `Free` (`150` welcome coins) and `Starter` (`₹199` / `300 Interview Coins`) plans integrated with Razorpay Checkout and webhook settlement.

### 20. Professional Email Notification

<a href="./screenshots/20-email-notification.png">
  <img src="./screenshots/20-email-notification.png" alt="Rendered Yugam interview scheduling email notification showing Obsidian header, SCHEDULED pill, IST timing, preparation guidance, and dashboard CTA" width="760" />
</a>

- **Purpose**: Transactional student notification rendered by `interviewNotification.template.js` and delivered via the interview service outbox (`sendViaSmtp`).
- **Visible Capabilities**: Obsidian-and-Emerald branded layout, status badge (`SCHEDULED`), target role, interview format, `Asia/Kolkata` (`IST`) timing, faculty trainer, preparation guidance, and `Open Yugam Dashboard` link.

---

<p align="center">
  <b><a href="../README.md">← Return to Main README</a></b> • <b><a href="./API.md">View Full API Reference</a></b>
</p>
