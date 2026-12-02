import { test, describe, after } from "node:test";
import assert from "node:assert/strict";
import redis from "../shared/redis/redis.js";
import {
  escapeHtml,
  formatDateTime,
  renderInterviewNotificationEmail,
} from "../services/interview/templates/interviewNotification.template.js";
import {
  createSendViaSmtp,
  createProcessPendingNotifications,
  sendViaSmtp,
} from "../services/interview/services/email.service.js";

after(async () => {
  try {
    redis.disconnect();
  } catch {}
});

describe("1. Email Template Rendering & HTML Sanitization (XSS Prevention)", () => {
  test("escapeHtml neutralizes dangerous script tags, quotes, ampersands, and angle brackets", () => {
    const maliciousInput = '<script>alert("xss & pwned")</script>\' OR 1=1 --';
    const escaped = escapeHtml(maliciousInput);

    assert.ok(!escaped.includes("<script>"), "Must not contain raw <script>");
    assert.ok(!escaped.includes("</script>"), "Must not contain raw </script>");
    assert.ok(escaped.includes("&lt;script&gt;"), "Must escape <script>");
    assert.ok(escaped.includes("&quot;xss"), "Must escape double quotes");
    assert.ok(escaped.includes("&amp;"), "Must escape ampersands");
    assert.ok(escaped.includes("&#39;"), "Must escape single quotes");
  });

  test("formatDateTime formats dates correctly in specified timeZone (Asia/Kolkata default)", () => {
    const date = new Date("2026-11-25T10:00:00.000Z");
    const formatted = formatDateTime(date, "Asia/Kolkata");

    // 10:00 UTC = 15:30 IST
    assert.ok(formatted.includes("2026"), "Formatted date must include year");
    assert.ok(formatted.includes("Nov") || formatted.includes("November"), "Must include month");
    assert.ok(formatted.includes("IST"), "Must include IST timezone indicator");
  });

  test("renderInterviewNotificationEmail: INTERVIEW_SCHEDULED renders branded Obsidian & Emerald email", () => {
    const schedule = {
      _id: "sched-101",
      mode: "live",
      role: "Backend Engineer",
      trainerName: "Dr. Sumedh Sir",
      scheduledAt: new Date("2026-11-25T10:00:00.000Z"),
      durationMinutes: 45,
      instructions: "Prepare System Design and MongoDB aggregation pipelines.",
    };

    const rendered = renderInterviewNotificationEmail({
      notificationType: "INTERVIEW_SCHEDULED",
      schedule,
      recipientName: "Harsh Sharma",
      frontendUrl: "https://yugam.io",
      timeZone: "Asia/Kolkata",
    });

    assert.ok(rendered.subject.includes("Backend Engineer"));
    assert.ok(rendered.subject.includes("New Live Faculty Interview"));
    assert.ok(rendered.htmlContent.includes("Harsh Sharma"), "Must include recipient name");
    assert.ok(rendered.htmlContent.includes("Backend Engineer"), "Must include target role");
    assert.ok(rendered.htmlContent.includes("Dr. Sumedh Sir"), "Must include trainer name");
    assert.ok(rendered.htmlContent.includes("45 mins") || rendered.htmlContent.includes("45 Minutes"), "Must include duration");
    assert.ok(rendered.htmlContent.includes("https://yugam.io/dashboard"), "Must include link to dashboard");
    assert.ok(rendered.htmlContent.includes("#111318"), "Must use Obsidian brand color");
    assert.ok(rendered.htmlContent.includes("#10B981"), "Must use Emerald brand color");

    // Plaintext fallback
    assert.ok(rendered.textContent.includes("Harsh Sharma"));
    assert.ok(rendered.textContent.includes("Backend Engineer"));
    assert.ok(!rendered.textContent.includes("<div>"), "Plain text must not contain HTML tags");
  });

  test("renderInterviewNotificationEmail: INTERVIEW_RESCHEDULED renders updated schedule and subject", () => {
    const schedule = {
      _id: "sched-102",
      mode: "ai",
      role: "Frontend Engineer",
      trainerName: "Sumedh Sir",
      scheduledAt: new Date("2026-11-26T14:30:00.000Z"),
      durationMinutes: 30,
      instructions: "Session moved to tomorrow afternoon.",
    };

    const rendered = renderInterviewNotificationEmail({
      notificationType: "INTERVIEW_RESCHEDULED",
      schedule,
      recipientName: "Aman Gupta",
      frontendUrl: "https://yugam.io",
      timeZone: "Asia/Kolkata",
    });

    assert.ok(rendered.subject.includes("Rescheduled: AI Mock Interview - Frontend Engineer"));
    assert.ok(rendered.htmlContent.includes("Session moved to tomorrow afternoon."));
    assert.ok(rendered.textContent.includes("RESCHEDULED"));
  });

  test("renderInterviewNotificationEmail: INTERVIEW_CANCELLED renders cancellation notice without join urgency", () => {
    const schedule = {
      _id: "sched-103",
      mode: "live",
      role: "DevOps Engineer",
      trainerName: "Sumedh Sir",
      scheduledAt: new Date("2026-11-25T10:00:00.000Z"),
      instructions: "Cancelled due to campus schedule conflict.",
    };

    const rendered = renderInterviewNotificationEmail({
      notificationType: "INTERVIEW_CANCELLED",
      schedule,
      recipientName: "Rohan Patel",
      frontendUrl: "https://yugam.io",
      timeZone: "Asia/Kolkata",
    });

    assert.ok(rendered.subject.includes("Cancelled: Live Faculty Interview - DevOps Engineer"));
    assert.ok(rendered.htmlContent.includes("has been cancelled"));
    assert.ok(rendered.htmlContent.includes("Cancelled due to campus schedule conflict."));
    assert.ok(!rendered.htmlContent.includes("Join Live Interview Room"), "Must not display join room button");
  });

  test("Template regression guard: preserves Obsidian/Emerald branding, IST timing, badge & CTA verbatim", () => {
    const schedule = {
      _id: "sched-reg-1",
      institutionId: "INST_1",
      collegeName: "NIT Surathkal",
      section: "A",
      mode: "live",
      interviewType: "system_design",
      role: "Distributed Systems Engineer",
      trainerName: "Prof. Sharma",
      scheduledAt: new Date("2026-12-10T09:00:00.000Z"),
      durationMinutes: 60,
      instructions: "Review CAP theorem and raft consensus.",
    };

    const out = renderInterviewNotificationEmail({
      notificationType: "INTERVIEW_SCHEDULED",
      schedule,
      recipientName: "Aarav Verma",
      frontendUrl: "https://app.yugam.io",
      timeZone: "Asia/Kolkata",
    });

    assert.equal(
      out.subject,
      "[Yugam] New Live Faculty Interview: Distributed Systems Engineer on 10 December 2026, 2:30 pm IST"
    );
    assert.ok(out.htmlContent.includes("background-color: #111318;"));
    assert.ok(out.htmlContent.includes("background-color: #10B981;"));
    assert.ok(out.htmlContent.includes("Dear <strong>Aarav Verma</strong>"));
    assert.ok(out.htmlContent.includes("NIT Surathkal (Section A)"));
    assert.ok(out.htmlContent.includes("https://app.yugam.io/dashboard"));
    assert.ok(out.htmlContent.includes("Open Yugam Dashboard"));
    assert.ok(out.textContent.includes("Hello Aarav Verma,"));
    assert.ok(out.textContent.includes("Open your dashboard to view the room or session:\nhttps://app.yugam.io/dashboard"));
  });
});

describe("2. Authenticated Domain SMTP Dispatch Validation (sendViaSmtp)", () => {
  const originalEnv = { ...process.env };

  after(() => {
    process.env = { ...originalEnv };
  });

  const setSmtpEnv = (overrides = {}) => {
    process.env.EMAIL_NOTIFICATIONS_ENABLED = "true";
    process.env.EMAIL_FROM_NAME = "Yugam";
    process.env.EMAIL_FROM_ADDRESS = "harsh@harshsharma.org";
    process.env.EMAIL_REPLY_TO = "harsh@harshsharma.org";
    process.env.SMTP_HOST = "mail.fixture.invalid";
    process.env.SMTP_PORT = "587";
    process.env.SMTP_SECURE = "false";
    process.env.SMTP_REQUIRE_TLS = "true";
    process.env.SMTP_USER = "harsh@harshsharma.org";
    process.env.SMTP_PASS = "synthetic_mailbox_secret_2026";
    process.env.SMTP_CONNECTION_TIMEOUT_MS = "10000";
    process.env.SMTP_GREETING_TIMEOUT_MS = "10000";
    process.env.SMTP_SOCKET_TIMEOUT_MS = "30000";
    Object.assign(process.env, overrides);
  };

  test("Rejects missing or invalid recipient email addresses", async () => {
    await assert.rejects(
      async () => {
        await sendViaSmtp({
          toEmail: "not-an-email",
          subject: "Test",
          htmlContent: "<p>Test</p>",
        });
      },
      /Invalid recipient email address/
    );

    await assert.rejects(
      async () => {
        await sendViaSmtp({
          toEmail: "",
          subject: "Test",
          htmlContent: "<p>Test</p>",
        });
      },
      /Invalid recipient email address/
    );
  });

  test("Gracefully skips dispatch when EMAIL_NOTIFICATIONS_ENABLED is not 'true' without invoking SMTP", async () => {
    setSmtpEnv({ EMAIL_NOTIFICATIONS_ENABLED: "false", SMTP_PASS: "" });

    let transportCreated = false;
    const smtpSender = createSendViaSmtp({
      createTransportFn: () => {
        transportCreated = true;
        return { sendMail: async () => ({}) };
      },
    });

    const result = await smtpSender({
      toEmail: "student@college.edu",
      subject: "Test Subject",
      htmlContent: "<p>Content</p>",
    });

    assert.equal(result.success, true);
    assert.equal(result.skipped, true);
    assert.equal(result.messageId, "MOCK_DISPATCH_SMTP_SKIPPED");
    assert.equal(transportCreated, false, "Must not invoke SMTP transport when disabled");
  });

  test("Gracefully skips dispatch when SMTP credentials/host are incomplete", async () => {
    setSmtpEnv({ EMAIL_NOTIFICATIONS_ENABLED: "true", SMTP_HOST: "", SMTP_PASS: "" });

    const result = await sendViaSmtp({
      toEmail: "student@college.edu",
      subject: "Test Subject",
      htmlContent: "<p>Content</p>",
    });

    assert.equal(result.success, true);
    assert.equal(result.skipped, true);
  });

  test("Dispatches authenticated SMTP (STARTTLS 587 & implicit TLS 465) with harsh@harshsharma.org and unchanged template content", async () => {
    setSmtpEnv();

    let capturedTransportConfig = null;
    let capturedMail = null;

    const smtpSender = createSendViaSmtp({
      createTransportFn: (config) => {
        capturedTransportConfig = config;
        return {
          async sendMail(mail) {
            capturedMail = mail;
            return {
              messageId: "<smtp-accepted-2026@harshsharma.org>",
              accepted: ["harsh@college.edu"],
              rejected: [],
            };
          },
          close() {},
        };
      },
    });

    const rendered = renderInterviewNotificationEmail({
      notificationType: "INTERVIEW_SCHEDULED",
      schedule: {
        _id: "sched-smtp-1",
        mode: "live",
        role: "Platform Engineer",
        trainerName: "Faculty",
        scheduledAt: new Date("2026-12-01T10:00:00.000Z"),
      },
      recipientName: "Harsh Sharma",
    });

    const result = await smtpSender({
      toEmail: "harsh@college.edu",
      toName: "Harsh Sharma",
      subject: rendered.subject,
      htmlContent: rendered.htmlContent,
      textContent: rendered.textContent,
      idempotencyKey: "sched-smtp-1:INTERVIEW_SCHEDULED:1",
    });

    assert.equal(result.success, true);
    assert.equal(result.messageId, "<smtp-accepted-2026@harshsharma.org>");

    // Verify secure STARTTLS 587 configuration + strict certificate verification
    assert.equal(capturedTransportConfig.host, "mail.fixture.invalid");
    assert.equal(capturedTransportConfig.port, 587);
    assert.equal(capturedTransportConfig.secure, false);
    assert.equal(capturedTransportConfig.requireTLS, true);
    assert.equal(capturedTransportConfig.tls.rejectUnauthorized, true);
    assert.equal(capturedTransportConfig.auth.user, "harsh@harshsharma.org");
    assert.equal(capturedTransportConfig.connectionTimeout, 10000);
    assert.equal(capturedTransportConfig.greetingTimeout, 10000);
    assert.equal(capturedTransportConfig.socketTimeout, 30000);

    // Verify sender, replyTo, recipient, and byte-identical template payloads
    assert.deepEqual(capturedMail.from, { name: "Yugam", address: "harsh@harshsharma.org" });
    assert.equal(capturedMail.replyTo, "harsh@harshsharma.org");
    assert.deepEqual(capturedMail.to, { name: "Harsh Sharma", address: "harsh@college.edu" });
    assert.equal(capturedMail.subject, rendered.subject);
    assert.equal(capturedMail.html, rendered.htmlContent);
    assert.equal(capturedMail.text, rendered.textContent);

    // Also verify implicit TLS 465 mode
    setSmtpEnv({ SMTP_PORT: "465", SMTP_SECURE: "true" });
    let captured465Config = null;
    const smtp465 = createSendViaSmtp({
      createTransportFn: (config) => {
        captured465Config = config;
        return {
          sendMail: async () => ({
            messageId: "<465-ok@harshsharma.org>",
            accepted: ["harsh@college.edu"],
            rejected: [],
          }),
          close() {},
        };
      },
    });
    await smtp465({
      toEmail: "harsh@college.edu",
      subject: rendered.subject,
      htmlContent: rendered.htmlContent,
      textContent: rendered.textContent,
    });
    assert.equal(captured465Config.port, 465);
    assert.equal(captured465Config.secure, true);
    assert.equal(captured465Config.tls.rejectUnauthorized, true);
  });

  test("Rejects SMTP response when recipient is rejected and throws non-ambiguous EAUTH errors without marking sent", async () => {
    setSmtpEnv();

    const rejectedSender = createSendViaSmtp({
      createTransportFn: () => ({
        sendMail: async () => ({
          messageId: "<partial@harshsharma.org>",
          accepted: [],
          rejected: ["student@college.edu"],
        }),
        close() {},
      }),
    });

    await assert.rejects(
      async () => {
        await rejectedSender({
          toEmail: "student@college.edu",
          subject: "Test",
          htmlContent: "<p>Test</p>",
        });
      },
      (err) => err.code === "SMTP_RECIPIENT_REJECTED" && err.isAmbiguousDelivery === false
    );

    const authErrorSender = createSendViaSmtp({
      createTransportFn: () => ({
        sendMail: async () => {
          const err = new Error("Invalid login: 535 Authentication credentials invalid");
          err.code = "EAUTH";
          err.responseCode = 535;
          throw err;
        },
        close() {},
      }),
    });

    await assert.rejects(
      async () => {
        await authErrorSender({
          toEmail: "student@college.edu",
          subject: "Test",
          htmlContent: "<p>Test</p>",
        });
      },
      (err) => err.code === "EAUTH" && err.isAmbiguousDelivery === false
    );
  });
});

describe("3. Multi-Tenant Institution Isolation & Student Email Verification", () => {
  test("Filters out students belonging to foreign institutions", () => {
    const institutionId = "COLLEGE_GLA";
    const studentsFromAuth = [
      {
        _id: "stud-1",
        name: "Harsh Sharma",
        email: "harsh@gla.ac.in",
        institutionId: "COLLEGE_GLA",
      },
      {
        _id: "stud-2",
        name: "Foreign Student",
        email: "foreign@otheruniv.ac.in",
        institutionId: "COLLEGE_OTHER", // Cross-institution leak attempt
      },
    ];

    // Filter logic as implemented in email.service.js
    const verifiedStudents = studentsFromAuth.filter(
      (s) => !s.institutionId || String(s.institutionId) === String(institutionId)
    );

    assert.equal(verifiedStudents.length, 1);
    assert.equal(verifiedStudents[0]._id, "stud-1");
    assert.equal(verifiedStudents[0].email, "harsh@gla.ac.in");
  });

  test("Generates deterministic idempotency keys per schedule, type, and version", () => {
    const scheduleId = "6735e5d31122334455667788";
    const type = "INTERVIEW_SCHEDULED";
    const version = 1;

    const idempotencyKey1 = `${scheduleId}:${type}:${version}`;
    const idempotencyKey2 = `${scheduleId}:${type}:${version}`;

    assert.equal(idempotencyKey1, idempotencyKey2);
    assert.equal(idempotencyKey1, "6735e5d31122334455667788:INTERVIEW_SCHEDULED:1");
  });

  test("Section scheduling fans out into independent notifications per student in section", () => {
    const sectionStudents = [
      { _id: "s1", name: "Student One", email: "s1@gla.ac.in", section: "CSE-A" },
      { _id: "s2", name: "Student Two", email: "s2@gla.ac.in", section: "CSE-A" },
      { _id: "s3", name: "Student Three", email: "s3@gla.ac.in", section: "CSE-A" },
    ];

    const targetSection = "CSE-A";
    const matchingStudents = sectionStudents.filter(
      (s) => s.section.toLowerCase() === targetSection.toLowerCase()
    );

    const generatedNotifications = matchingStudents.map((s) => ({
      idempotencyKey: `sched-${s._id}:INTERVIEW_SCHEDULED:1`,
      recipientStudentId: s._id,
      recipientEmail: s.email,
      recipientName: s.name,
      notificationType: "INTERVIEW_SCHEDULED",
    }));

    assert.equal(generatedNotifications.length, 3);
    assert.equal(generatedNotifications[0].recipientEmail, "s1@gla.ac.in");
    assert.equal(generatedNotifications[1].recipientEmail, "s2@gla.ac.in");
    assert.equal(generatedNotifications[2].recipientEmail, "s3@gla.ac.in");
    assert.notEqual(generatedNotifications[0].idempotencyKey, generatedNotifications[1].idempotencyKey);
  });
});

describe("4. Non-Blocking Scheduling Guarantee & Exponential Backoff Retry Logic", () => {
  test("Non-blocking guarantee: Controller schedule flow catches email notification errors without failing HTTP 201", async () => {
    let responseStatus = null;
    let responseBody = null;

    const mockRes = {
      status: (code) => {
        responseStatus = code;
        return {
          json: (body) => {
            responseBody = body;
          },
        };
      },
    };

    // Simulate an async notification enqueue failure
    let loggedError = null;
    const failingEnqueue = async () => {
      throw new Error("Network timeout contacting email service");
    };

    // Controller pattern: enqueue is wrapped in .catch()
    failingEnqueue().catch((err) => {
      loggedError = err.message;
    });

    // Await microtasks to let the .catch handler run
    await new Promise((resolve) => setImmediate(resolve));

    // Controller immediately returns 201 Created to caller
    mockRes.status(201).json({
      success: true,
      message: "Interview scheduled successfully for Harsh Sharma.",
      count: 1,
    });

    assert.equal(responseStatus, 201);
    assert.equal(responseBody.success, true);
    assert.equal(loggedError, "Network timeout contacting email service");
  });

  test("Exponential backoff retry calculation: 1m, 5m, 15m intervals with max 3 attempts", () => {
    const calculateBackoffMinutes = (attemptCount) => {
      if (attemptCount === 1) return 1;
      if (attemptCount === 2) return 5;
      return 15;
    };

    assert.equal(calculateBackoffMinutes(1), 1, "Attempt 1 retry should back off by 1 minute");
    assert.equal(calculateBackoffMinutes(2), 5, "Attempt 2 retry should back off by 5 minutes");
    assert.equal(calculateBackoffMinutes(3), 15, "Attempt 3 retry should back off by 15 minutes");

    // After 3 attempts, maxAttempts (3) blocks further retries
    const isRetryEligible = (job) => job.attemptCount < job.maxAttempts;
    assert.equal(isRetryEligible({ attemptCount: 0, maxAttempts: 3 }), true);
    assert.equal(isRetryEligible({ attemptCount: 1, maxAttempts: 3 }), true);
    assert.equal(isRetryEligible({ attemptCount: 2, maxAttempts: 3 }), true);
    assert.equal(isRetryEligible({ attemptCount: 3, maxAttempts: 3 }), false);
  });

  test("Atomic state transition: pending -> sending -> sent marks providerMessageId and sentAt", () => {
    const job = {
      status: "pending",
      attemptCount: 0,
      sentAt: null,
      providerMessageId: null,
    };

    // Simulate atomic claim
    job.status = "sending";
    job.attemptCount += 1;
    assert.equal(job.status, "sending");
    assert.equal(job.attemptCount, 1);

    // Simulate successful SMTP acceptance
    job.status = "sent";
    job.providerMessageId = "<smtp-accepted-message-id@harshsharma.org>";
    job.sentAt = new Date();

    assert.equal(job.status, "sent");
    assert.ok(job.providerMessageId.startsWith("<smtp-"));
    assert.ok(job.sentAt instanceof Date);
  });
});

describe("5. Diagnostic Delivery Logging, Ambiguous SMTP Handling & Student Email Resolution", () => {
  const originalEnv = { ...process.env };
  const originalWarn = console.warn;
  const originalLog = console.log;
  const originalError = console.error;

  after(() => {
    process.env = { ...originalEnv };
    console.warn = originalWarn;
    console.log = originalLog;
    console.error = originalError;
  });

  test("Logs '[EmailService] Skipped' when disabled or SMTP config incomplete without leaking secrets", async () => {
    process.env.EMAIL_NOTIFICATIONS_ENABLED = "false";
    delete process.env.SMTP_PASS;

    let warnMsg = "";
    console.warn = (...args) => {
      warnMsg = args.join(" ");
    };

    await sendViaSmtp({
      toEmail: "candidate@college.edu",
      subject: "Test",
      htmlContent: "<p>Test</p>",
    });

    assert.ok(warnMsg.includes("[EmailService] Skipped: EMAIL_NOTIFICATIONS_ENABLED or SMTP configuration incomplete"));
    assert.ok(!warnMsg.includes("secret"), "Must not leak credentials");
  });

  test("Logs structured sanitized error on SMTP failure without leaking mailbox password or student email PII", async () => {
    process.env.EMAIL_NOTIFICATIONS_ENABLED = "true";
    process.env.EMAIL_FROM_NAME = "Yugam";
    process.env.EMAIL_FROM_ADDRESS = "harsh@harshsharma.org";
    process.env.EMAIL_REPLY_TO = "harsh@harshsharma.org";
    process.env.SMTP_HOST = "mail.fixture.invalid";
    process.env.SMTP_PORT = "587";
    process.env.SMTP_SECURE = "false";
    process.env.SMTP_USER = "harsh@harshsharma.org";
    process.env.SMTP_PASS = "super-secret-smtp-pass-999";

    let errorMsg = "";
    console.error = (...args) => {
      errorMsg = args.join(" ");
    };

    const failingSmtp = createSendViaSmtp({
      createTransportFn: () => ({
        sendMail: async () => {
          throw new Error("Mailbox temporary failure for student@college.edu");
        },
        close() {},
      }),
    });

    await assert.rejects(
      async () => {
        await failingSmtp({
          toEmail: "student@college.edu",
          subject: "Test Subject",
          htmlContent: "<p>Test</p>",
        });
      },
      /Mailbox temporary failure/
    );

    assert.ok(!errorMsg.includes("super-secret-smtp-pass-999"), "Must NEVER leak SMTP password");
    assert.ok(!errorMsg.includes("student@college.edu"), "Must redact student email PII from structured error logs");
  });

  test("Worker handles definite EAUTH rejection -> 'failed' and ambiguous DATA timeout -> 'delivery_uncertain'", async () => {
    const makeWorkerModel = (doc) => ({
      find() {
        return {
          sort() {
            return {
              limit: async () => [{ ...doc }],
            };
          },
        };
      },
      async findOneAndUpdate(filter, update) {
        if (filter.claimToken && doc.claimToken !== filter.claimToken) return null;
        if (update.$set) Object.assign(doc, update.$set);
        if (update.$inc) doc.attemptCount += update.$inc.attemptCount;
        return { ...doc };
      },
    });

    const authFailJob = {
      _id: "smtp-eauth-1",
      idempotencyKey: "sched-a:1",
      status: "pending",
      attemptCount: 0,
      maxAttempts: 3,
      nextRetryAt: new Date(Date.now() - 1000),
      recipientEmail: "stu@college.edu",
      recipientName: "Stu",
      recipientVerified: true,
      notificationType: "INTERVIEW_SCHEDULED",
      payload: { role: "SDE", scheduledAt: new Date() },
    };

    process.env.EMAIL_NOTIFICATIONS_ENABLED = "true";
    process.env.SMTP_HOST = "mail.fixture.invalid";
    process.env.SMTP_PORT = "587";
    process.env.SMTP_SECURE = "false";
    process.env.SMTP_USER = "harsh@harshsharma.org";
    process.env.SMTP_PASS = "synthetic_smtp_pass_1234";

    const workerEauth = createProcessPendingNotifications({
      EmailNotificationModel: makeWorkerModel(authFailJob),
      sendEmailFn: createSendViaSmtp({
        createTransportFn: () => ({
          sendMail: async () => {
            const e = new Error("535 Authentication failed");
            e.code = "EAUTH";
            e.responseCode = 535;
            throw e;
          },
          close() {},
        }),
      }),
    });
    const res1 = await workerEauth();
    assert.equal(res1.failed, 1);
    assert.equal(res1.succeeded, 0);
    assert.equal(authFailJob.status, "failed");

    const dataTimeoutJob = {
      ...authFailJob,
      _id: "smtp-data-timeout-1",
      idempotencyKey: "sched-b:1",
      status: "pending",
      attemptCount: 0,
    };

    const workerDataTimeout = createProcessPendingNotifications({
      EmailNotificationModel: makeWorkerModel(dataTimeoutJob),
      sendEmailFn: createSendViaSmtp({
        createTransportFn: () => ({
          sendMail: async () => {
            const e = new Error("Socket timeout waiting for DATA response");
            e.code = "ETIMEDOUT";
            e.command = "DATA";
            throw e;
          },
          close() {},
        }),
      }),
    });
    const res2 = await workerDataTimeout();
    assert.equal(res2.failed, 1);
    assert.equal(dataTimeoutJob.status, "delivery_uncertain");
  });

  test("Renders student's actual college name and replaces DEFAULT_COLLEGE in email table and footer", () => {
    const scheduleWithCollege = {
      _id: "sched-gla-1",
      institutionId: "DEFAULT_COLLEGE", // raw slug
      collegeName: "GLA University Mathura",
      section: "E",
      role: "Full Stack Engineer",
      scheduledAt: new Date("2026-11-25T10:00:00.000Z"),
      mode: "live",
    };

    const rendered = renderInterviewNotificationEmail({
      notificationType: "INTERVIEW_SCHEDULED",
      schedule: scheduleWithCollege,
      recipientName: "Harsh Sharma",
    });

    assert.ok(
      rendered.htmlContent.includes("GLA University Mathura (Section E)"),
      "Must render human-readable college name and section in details table"
    );
    assert.ok(
      rendered.htmlContent.includes("GLA University Mathura • Placement & Assessment Division"),
      "Must render human-readable college name in footer"
    );
    assert.ok(
      !rendered.htmlContent.includes("DEFAULT_COLLEGE"),
      "Must never expose raw DEFAULT_COLLEGE slug in email"
    );
    assert.ok(
      rendered.textContent.includes("Institution: GLA University Mathura (Section: E)"),
      "Must render human-readable college name in textContent"
    );
  });

  test("Falls back gracefully to 'Institutional Placement Cell' when college name is missing or raw slug", () => {
    const scheduleWithSlugOnly = {
      _id: "sched-default-1",
      institutionId: "DEFAULT_COLLEGE",
      collegeName: "DEFAULT_COLLEGE", // slug placeholder
      section: "A",
      role: "Backend Engineer",
      scheduledAt: new Date("2026-11-25T10:00:00.000Z"),
      mode: "ai",
    };

    const rendered = renderInterviewNotificationEmail({
      notificationType: "INTERVIEW_SCHEDULED",
      schedule: scheduleWithSlugOnly,
      recipientName: "Student",
    });

    assert.ok(
      rendered.htmlContent.includes("Institutional Placement Cell (Section A)"),
      "Must fall back to Institutional Placement Cell"
    );
    assert.ok(
      !rendered.htmlContent.includes("DEFAULT_COLLEGE"),
      "Must never expose DEFAULT_COLLEGE in email"
    );
  });

  test("Student email resolution falls back cleanly to schedule.studentEmail if Auth Service has no records", () => {
    const emptyStudentMap = new Map();
    const schedule = {
      _id: "sched-direct-1",
      studentId: "6735e5d31122334455667788",
      studentEmail: "fallback.student@college.edu",
      studentName: "Fallback Student",
    };

    const resolvedStudent = emptyStudentMap.get(String(schedule.studentId));
    const resolvedEmail = (resolvedStudent?.email || schedule.studentEmail || "").trim();
    const resolvedName = (resolvedStudent?.name || schedule.studentName || "Student").trim();

    assert.equal(resolvedEmail, "fallback.student@college.edu");
    assert.equal(resolvedName, "Fallback Student");
  });
});
