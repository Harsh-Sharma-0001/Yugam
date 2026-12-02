import fs from "fs/promises";
import path from "path";
import { PDFParse } from "pdf-parse";
import { withTimeout } from "../../../shared/utils/asyncTimeout.js";

export const PDF_EXTRACTION_TIMEOUT_MS = 10_000;
export const MAX_PDF_TEXT_CHARS = 60_000;
export const STALE_TEMP_PDF_AGE_MS = 15 * 60 * 1000;

function createPdfBadRequestError(message) {
  const err = new Error(message);
  err.statusCode = 400;
  return err;
}

/**
 * Extracts bounded text from a PDF file with a strict 10s deadline and 60,000-character cap.
 * Rejects empty, corrupted, or password-protected/encrypted PDFs with 400 statusCode.
 */
const extractText = async (filePath, { PDFParseClass = PDFParse, timeoutMs = PDF_EXTRACTION_TIMEOUT_MS } = {}) => {
  return withTimeout(
    async (signal) => {
      const buffer = await fs.readFile(filePath, { signal });
      if (!buffer || buffer.length < 5 || buffer.subarray(0, 5).toString("latin1") !== "%PDF-") {
        throw createPdfBadRequestError("Corrupted or invalid PDF file.");
      }

      const pdf = new PDFParseClass({
        data: buffer,
      });
      let abortHandler = null;
      if (signal && typeof signal.addEventListener === "function") {
        abortHandler = () => {
          Promise.resolve()
            .then(() => pdf.destroy())
            .catch(() => {});
        };
        if (signal.aborted) {
          abortHandler();
        } else {
          signal.addEventListener("abort", abortHandler, { once: true });
        }
      }

      try {
        const result = await pdf.getText();
        const rawText = typeof result?.text === "string" ? result.text.trim() : "";
        if (!rawText) {
          throw createPdfBadRequestError("Could not extract text from the uploaded PDF.");
        }

        return rawText.slice(0, MAX_PDF_TEXT_CHARS);
      } catch (err) {
        if (err?.statusCode === 400 || err?.isTimeout) {
          throw err;
        }
        const msg = String(err?.message || "");
        if (/password|encrypt|invalid|corrupt|xref|trailer|syntax|damaged/i.test(msg)) {
          throw createPdfBadRequestError("PDF appears encrypted or corrupted and could not be processed.");
        }
        throw err;
      } finally {
        if (signal && abortHandler && typeof signal.removeEventListener === "function") {
          signal.removeEventListener("abort", abortHandler);
        }
        try {
          await Promise.race([
            pdf.destroy(),
            new Promise((resolve) => setTimeout(resolve, 1_000)),
          ]);
        } catch {
          // ignore pdf cleanup error
        }
      }
    },
    timeoutMs,
    "PDF text extraction",
    504
  );
};

/**
 * Sweeps stale leftover temporary PDF uploads older than 15 minutes (RES-04).
 */
export async function sweepOrphanTempPdfs({
  uploadDir = path.resolve("uploads"),
  maxAgeMs = STALE_TEMP_PDF_AGE_MS,
  nowMs = Date.now(),
} = {}) {
  let removed = 0;
  try {
    const entries = await fs.readdir(uploadDir, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.toLowerCase().endsWith(".pdf")) {
        continue;
      }
      const fullPath = path.join(uploadDir, entry.name);
      try {
        const stats = await fs.stat(fullPath);
        const ageMs = nowMs - stats.mtimeMs;
        if (ageMs >= maxAgeMs) {
          await fs.unlink(fullPath);
          removed++;
        }
      } catch {
        // ignore missing or concurrent unlink
      }
    }
  } catch (err) {
    if (err?.code !== "ENOENT") {
      console.warn("Temp PDF cleanup sweep warning:", err?.message);
    }
  }
  return removed;
}

export default extractText;
