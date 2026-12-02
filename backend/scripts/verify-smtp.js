#!/usr/bin/env node
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import {
  getSmtpRuntimeConfig,
  verifySmtpTransport,
  sendViaSmtp,
} from "../services/interview/services/email.service.js";
import { renderInterviewNotificationEmail } from "../services/interview/templates/interviewNotification.template.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

function loadDotEnvNonOverriding(filePath) {
  if (!fs.existsSync(filePath)) return;
  const raw = fs.readFileSync(filePath, "utf8");
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eqIndex = trimmed.indexOf("=");
    if (eqIndex <= 0) continue;
    const key = trimmed.slice(0, eqIndex).trim();
    let val = trimmed.slice(eqIndex + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1);
    }
    if (!Object.prototype.hasOwnProperty.call(process.env, key)) {
      process.env[key] = val;
    }
  }
}

function getArgValue(flagName) {
  const idx = process.argv.indexOf(flagName);
  if (idx >= 0 && process.argv[idx + 1]) {
    return process.argv[idx + 1].trim();
  }
  return null;
}

async function main() {
  if (process.env.NODE_ENV !== "production") {
    loadDotEnvNonOverriding(path.resolve(__dirname, "../.env"));
    loadDotEnvNonOverriding(path.resolve(__dirname, "../services/interview/.env"));
  }

  const cfg = getSmtpRuntimeConfig(process.env);
  if (!cfg.isComplete) {
    console.log(
      "[verify:smtp] Live SMTP verification PENDING: missing or disabled SMTP configuration " +
        `(enabled=${cfg.enabled}, host=${cfg.host || "<unset>"}, port=${cfg.port || "<unset>"}, user=${cfg.user || "<unset>"}, passConfigured=${Boolean(cfg.pass)}).`
    );
    process.exit(0);
  }

  console.log(
    `[verify:smtp] Verifying TLS & authentication with ${cfg.host}:${cfg.port} (secure=${cfg.secure}, requireTLS=${cfg.requireTLS}, user=${cfg.user})...`
  );

  const check = await verifySmtpTransport();
  if (!check.ok) {
    console.error(
      `[verify:smtp] FAILED (${check.code || "ERROR"}): ${check.message || "Unable to verify SMTP transport"}`
    );
    process.exit(1);
  }

  console.log(
    `[verify:smtp] PASS: SMTP transport authenticated (${check.fromAddress}, replyTo=${check.replyTo}).`
  );

  const testRecipient = getArgValue("--send-to");
  if (testRecipient) {
    console.log("[verify:smtp] Sending opt-in verification email to authorized test recipient...");
    const rendered = renderInterviewNotificationEmail({
      notificationType: "INTERVIEW_SCHEDULED",
      schedule: {
        role: "SMTP Verification Check",
        mode: "live",
        interviewType: "technical",
        scheduledAt: new Date(Date.now() + 3_600_000),
        durationMinutes: 15,
        collegeName: "Yugam Platform",
      },
      recipientName: "Authorized Tester",
    });

    const sent = await sendViaSmtp({
      toEmail: testRecipient,
      toName: "Authorized Tester",
      subject: rendered.subject,
      htmlContent: rendered.htmlContent,
      textContent: rendered.textContent,
      idempotencyKey: `smtp-verify-${Date.now()}`,
    });
    console.log(`[verify:smtp] PASS: SMTP accepted message (messageId=${sent.messageId}).`);
  }
}

main().catch((err) => {
  console.error("[verify:smtp] ERROR:", err?.code || err?.message || "Verification failed");
  process.exit(1);
});
