import React from "react";
import { describe, test, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, cleanup, act, waitFor } from "@testing-library/react";

const { loaderConfigSpy } = vi.hoisted(() => ({
  loaderConfigSpy: vi.fn(),
}));
let loaderInitImpl = () => Promise.resolve({});

vi.mock("monaco-editor", () => ({
  editor: { create: vi.fn() },
  languages: {},
}));

vi.mock("monaco-editor/editor/editor.worker.js?worker", () => ({
  default: class MockEditorWorker {
    terminate() {}
  },
}));

vi.mock("monaco-editor/language/typescript/ts.worker.js?worker", () => ({
  default: class MockTypeScriptWorker {
    terminate() {}
  },
}));

let simulateEditorMount = true;

vi.mock("@monaco-editor/react", () => {
  const MockEditor = ({ value, language, onChange, onMount, loading }) => {
    React.useEffect(() => {
      if (simulateEditorMount) {
        onMount?.({ layout: vi.fn() }, {});
      }
    }, [onMount]);

    if (!simulateEditorMount) {
      return <div data-testid="monaco-loading-placeholder">{loading}</div>;
    }

    return (
      <textarea
        data-testid="mock-monaco-editor"
        data-language={language}
        value={value}
        onChange={(e) => onChange?.(e.target.value)}
      />
    );
  };
  return {
    default: MockEditor,
    loader: {
      config: loaderConfigSpy,
      init: () => loaderInitImpl(),
    },
  };
});

vi.mock("motion/react", () => ({
  AnimatePresence: ({ children }) => <>{children}</>,
  motion: {
    div: ({ children, ...rest }) => {
      const { initial, animate, exit, transition, whileHover, ...domProps } = rest;
      void initial;
      void animate;
      void exit;
      void transition;
      void whileHover;
      return <div {...domProps}>{children}</div>;
    },
  },
}));

import * as interviewApi from "../apis/interview.api";
import { ensureMonacoSetup } from "../utils/monacoSetup";
import SharedMonacoEditor from "../components/interview/SharedMonacoEditor";
import CodeEditor from "../components/interview/CodeEditor";
import QuestionWorkspace from "../components/live/QuestionWorkspace";
import { useCodeExecution } from "../hooks/useCodeExecution";

function HookHarness({ onCodeBroadcast, onState }) {
  const state = useCodeExecution({ onCodeBroadcast });
  onState(state);
  return null;
}

beforeEach(() => {
  simulateEditorMount = true;
  loaderInitImpl = () => Promise.resolve({});
  vi.clearAllMocks();
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("Monaco Self-Hosted Integration & CodeBox Execution Regression Suite", () => {
  test("1. ensureMonacoSetup configures local Monaco namespace and local workers without CDN", () => {
    delete window.MonacoEnvironment;
    const monacoNs = ensureMonacoSetup();

    expect(monacoNs).toBeDefined();
    expect(loaderConfigSpy).toHaveBeenCalledTimes(1);
    expect(loaderConfigSpy.mock.calls[0][0].monaco).toBe(monacoNs);
    expect(loaderConfigSpy.mock.calls[0][0]?.paths?.vs || "").not.toContain("cdn.jsdelivr.net");

    expect(window.MonacoEnvironment).toBeDefined();
    expect(typeof window.MonacoEnvironment.getWorker).toBe("function");
    const tsWorker = window.MonacoEnvironment.getWorker("1", "javascript");
    const genericWorker = window.MonacoEnvironment.getWorker("2", "python");
    expect(tsWorker.constructor.name).toBe("MockTypeScriptWorker");
    expect(genericWorker.constructor.name).toBe("MockEditorWorker");
  });

  test("2. AI Interview CodeEditor initializes locally, switches languages, and emits no duplicate React key warnings", () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    render(<CodeEditor onClose={vi.fn()} onSubmitCode={vi.fn()} />);

    const editor = screen.getByTestId("mock-monaco-editor");
    expect(editor).toBeDefined();
    expect(editor.getAttribute("data-language")).toBe("javascript");

    fireEvent.click(screen.getByRole("button", { name: /^python$/i }));
    expect(screen.getByTestId("mock-monaco-editor").getAttribute("data-language")).toBe("python");
    expect(screen.getByTestId("mock-monaco-editor").value).toContain("Hello from Python!");

    const dupKeyWarnings = errorSpy.mock.calls.filter((args) =>
      args.some((a) => String(a).includes("Encountered two children with the same key"))
    );
    expect(dupKeyWarnings).toHaveLength(0);
  });

  test("3. Live Interview QuestionWorkspace renders SharedMonacoEditor and handles empty question _id keys safely", () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    render(
      <QuestionWorkspace
        participantRole="student"
        videoPanel={<div data-testid="video-panel" />}
        questions={[
          { _id: "", questionText: "Explain event loop", difficulty: "medium" },
          { _id: "", questionText: "Implement LRU cache", difficulty: "hard" },
        ]}
        activeQuestionIndex={0}
        switchQuestion={vi.fn()}
        studentAnswer=""
        handleStudentAnswerChange={vi.fn()}
        activeTab="code"
        setActiveTab={vi.fn()}
        language="javascript"
        handleLanguageChange={vi.fn()}
        code="console.log(42);"
        handleCodeChange={vi.fn()}
        handleRunCode={vi.fn()}
        isRunningCode={false}
        codeTab="output"
        setCodeTab={vi.fn()}
        codeOutput={null}
        stdin=""
        setStdin={vi.fn()}
      />
    );

    const editor = screen.getByTestId("mock-monaco-editor");
    expect(editor).toBeDefined();
    expect(editor.value).toBe("console.log(42);");

    const dupKeyWarnings = errorSpy.mock.calls.filter((args) =>
      args.some((a) => String(a).includes("Encountered two children with the same key"))
    );
    expect(dupKeyWarnings).toHaveLength(0);
  });

  test("4. SharedMonacoEditor enters recoverable error fallback on initialization failure or timeout without losing code", async () => {
    simulateEditorMount = false;
    loaderInitImpl = () => Promise.reject(new Error("Worker blocked"));

    const onChange = vi.fn();
    render(
      <SharedMonacoEditor
        language="python"
        value="print(6 * 7)"
        onChange={onChange}
        initTimeoutMs={500}
      />
    );

    await waitFor(() => {
      expect(
        screen.getByText(/Unable to initialize the code editor/i)
      ).toBeDefined();
    });

    const fallback = screen.getByLabelText("Fallback code editor");
    expect(fallback.value).toBe("print(6 * 7)");
    fireEvent.change(fallback, { target: { value: "print(42)" } });
    expect(onChange).toHaveBeenCalledWith("print(42)");
    expect(screen.getByRole("button", { name: /Retry/i })).toBeDefined();
  });

  test("5. Unmounting CodeEditor cleans up active execution polling", async () => {
    vi.useFakeTimers();
    vi.spyOn(interviewApi, "executeCode").mockResolvedValue({
      success: true,
      token: "tok-cleanup-1",
    });
    const pollSpy = vi.spyOn(interviewApi, "pollCodeStatus").mockResolvedValue({
      success: true,
      status: { id: 2, description: "Processing" },
    });

    const { unmount } = render(<CodeEditor onClose={vi.fn()} onSubmitCode={vi.fn()} />);

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /Run Code/i }));
    });

    unmount();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(5000);
    });

    expect(pollSpy).not.toHaveBeenCalled();
  });

  test("6. Sequential polling prevents overlapping status requests and stale results cannot overwrite newer executions", async () => {
    vi.useFakeTimers();

    let latestState = null;
    const onBroadcast = vi.fn();
    render(<HookHarness onCodeBroadcast={onBroadcast} onState={(s) => (latestState = s)} />);

    let resolveFirstPoll;
    const pollDeferred = new Promise((res) => {
      resolveFirstPoll = res;
    });

    vi.spyOn(interviewApi, "executeCode").mockResolvedValue({
      success: true,
      token: "tok-seq-1",
    });
    const pollSpy = vi.spyOn(interviewApi, "pollCodeStatus").mockImplementation(() => pollDeferred);

    await act(async () => {
      await latestState.handleRunCode();
    });

    // Advance 3 seconds while first poll has NOT resolved yet -> must still be only 1 in-flight request
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });
    expect(pollSpy).toHaveBeenCalledTimes(1);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(3000);
    });
    expect(pollSpy).toHaveBeenCalledTimes(1);

    // Resolve poll cleanly
    await act(async () => {
      resolveFirstPoll({
        success: true,
        status: { id: 3, description: "Accepted" },
        stdout: "42\n",
      });
    });

    expect(latestState.codeOutput?.stdout).toBe("42\n");
    expect(latestState.isRunningCode).toBe(false);
  });

  test("7. Remote code updates via applyRemoteCode do not trigger outbound Socket.IO feedback loop", () => {
    let latestState = null;
    const onBroadcast = vi.fn();
    render(<HookHarness onCodeBroadcast={onBroadcast} onState={(s) => (latestState = s)} />);

    act(() => {
      latestState.applyRemoteCode("print('remote')", "python");
    });

    expect(latestState.code).toBe("print('remote')");
    expect(latestState.language).toBe("python");

    // Simulated Monaco onChange echoing the remotely applied value must NOT broadcast back
    act(() => {
      latestState.handleCodeChange("print('remote')");
    });
    expect(onBroadcast).not.toHaveBeenCalled();

    // Subsequent local user edit DOES broadcast
    act(() => {
      latestState.handleCodeChange("print('local edit')");
    });
    expect(onBroadcast).toHaveBeenCalledTimes(1);
    expect(onBroadcast).toHaveBeenCalledWith("print('local edit')", "python");
  });
});
