import { useState, useEffect, useRef, useCallback } from "react";
import Editor, { loader } from "@monaco-editor/react";
import { FiAlertTriangle, FiRefreshCw } from "react-icons/fi";
import { ensureMonacoSetup } from "../../utils/monacoSetup";

const DEFAULT_INIT_TIMEOUT_MS = 10000;

export default function SharedMonacoEditor({
  language = "javascript",
  value = "",
  onChange,
  theme = "vs-dark",
  options = {},
  height = "100%",
  initTimeoutMs = DEFAULT_INIT_TIMEOUT_MS,
  onStatusChange,
  onMount,
  fallbackClassName = "",
}) {
  // Ensure local Monaco namespace + workers are configured before <Editor /> mounts
  ensureMonacoSetup();

  const [status, setStatus] = useState("loading"); // "loading" | "ready" | "failed"
  const [retryCount, setRetryCount] = useState(0);
  const containerRef = useRef(null);
  const editorRef = useRef(null);

  const updateStatus = useCallback(
    (nextStatus) => {
      setStatus(nextStatus);
      onStatusChange?.(nextStatus);
    },
    [onStatusChange]
  );

  useEffect(() => {
    if (status !== "loading") return;

    let cancelled = false;

    const timerId = setTimeout(() => {
      if (!cancelled) {
        if (import.meta.env.DEV) {
          console.error("Monaco initialization timed out after", initTimeoutMs, "ms");
        }
        updateStatus("failed");
      }
    }, initTimeoutMs);

    Promise.resolve(loader.init()).catch((err) => {
      if (!cancelled) {
        if (import.meta.env.DEV) {
          console.error("Monaco initialization error:", err);
        }
        clearTimeout(timerId);
        updateStatus("failed");
      }
    });

    return () => {
      cancelled = true;
      clearTimeout(timerId);
    };
  }, [status, retryCount, initTimeoutMs, updateStatus]);

  useEffect(() => {
    const container = containerRef.current;
    if (!container || typeof ResizeObserver === "undefined") return;

    const observer = new ResizeObserver(() => {
      if (editorRef.current && typeof editorRef.current.layout === "function") {
        editorRef.current.layout();
      }
    });

    observer.observe(container);
    return () => {
      observer.disconnect();
    };
  }, []);

  useEffect(() => {
    return () => {
      editorRef.current = null;
    };
  }, []);

  const handleEditorMount = useCallback(
    (editor, monacoInstance) => {
      editorRef.current = editor;
      updateStatus("ready");
      if (typeof editor?.layout === "function") {
        editor.layout();
      }
      onMount?.(editor, monacoInstance);
    },
    [onMount, updateStatus]
  );

  const handleRetry = useCallback(() => {
    ensureMonacoSetup();
    updateStatus("loading");
    setRetryCount((c) => c + 1);
  }, [updateStatus]);

  if (status === "failed") {
    return (
      <div
        ref={containerRef}
        className="w-full h-full flex flex-col bg-[#0E1016] text-zinc-200"
        data-testid="monaco-fallback-container"
      >
        <div className="flex items-center justify-between gap-3 px-4 py-2.5 bg-amber-500/10 border-b border-amber-500/25 text-xs">
          <div className="flex items-center gap-2 text-amber-300">
            <FiAlertTriangle size={14} className="shrink-0" />
            <span>
              Unable to initialize the code editor. Please retry or reload the interview workspace.
            </span>
          </div>
          <button
            type="button"
            onClick={handleRetry}
            className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md bg-white/10 hover:bg-white/20 text-white font-semibold transition cursor-pointer shrink-0"
          >
            <FiRefreshCw size={12} />
            <span>Retry</span>
          </button>
        </div>

        <textarea
          aria-label="Fallback code editor"
          value={value}
          onChange={(e) => onChange?.(e.target.value)}
          spellCheck={false}
          className={`flex-1 w-full p-4 bg-[#0E1016] text-zinc-100 font-mono text-[13px] leading-relaxed outline-none resize-none ${fallbackClassName}`}
        />
      </div>
    );
  }

  return (
    <div ref={containerRef} className="w-full h-full relative">
      <Editor
        key={`monaco-instance-${retryCount}`}
        height={height}
        language={language}
        value={value}
        onChange={(v) => onChange?.(v ?? "")}
        theme={theme}
        onMount={handleEditorMount}
        loading={
          <div className="w-full h-full flex items-center justify-center text-xs text-zinc-400 bg-[#0E1016]">
            Initializing code editor...
          </div>
        }
        options={{
          automaticLayout: true,
          ...options,
        }}
      />
    </div>
  );
}
