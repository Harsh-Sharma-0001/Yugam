import { loader } from "@monaco-editor/react";
import * as monaco from "monaco-editor";
import EditorWorker from "monaco-editor/editor/editor.worker.js?worker";
import TypeScriptWorker from "monaco-editor/language/typescript/ts.worker.js?worker";

let monacoConfigured = false;

/**
 * Configures @monaco-editor/react to use locally bundled monaco-editor assets
 * and Vite-bundled module web workers (no external CDN / AMD loader).
 * Safe to call repeatedly across HMR and multiple editor mounts.
 */
export function ensureMonacoSetup() {
  if (typeof window !== "undefined") {
    const existing = window.MonacoEnvironment;
    if (!existing || typeof existing.getWorker !== "function") {
      window.MonacoEnvironment = {
        getWorker(_workerId, label) {
          if (label === "typescript" || label === "javascript") {
            return new TypeScriptWorker();
          }
          return new EditorWorker();
        },
      };
    }
  }

  if (!monacoConfigured) {
    loader.config({ monaco });
    monacoConfigured = true;
  }

  return monaco;
}

export default ensureMonacoSetup;
