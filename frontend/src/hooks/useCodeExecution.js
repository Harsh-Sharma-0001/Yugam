import { useState, useRef, useEffect, useCallback } from "react";
import { executeCode, pollCodeStatus } from "../apis/interview.api";

export const LANG_OPTIONS = ["javascript", "python", "java", "cpp"];

export const DEFAULT_CODE_BY_LANG = {
  javascript: `// JavaScript (Node.js 18)
function solution() {
  console.log("Hello from JavaScript!");
}

solution();`,
  python: `# Python (3.8)
def solution():
    print("Hello from Python!")

if __name__ == "__main__":
    solution()`,
  java: `// Java (OpenJDK 17) - Class must be named Main
public class Main {
    public static void main(String[] args) {
        System.out.println("Hello from Java!");
    }
}`,
  cpp: `// C++ (GCC 9)
#include <iostream>
using namespace std;

int main() {
    cout << "Hello from C++!" << endl;
    return 0;
}`,
};

export function useCodeExecution({ initialCode, initialLanguage, onCodeBroadcast } = {}) {
  const [language, setLanguage] = useState(initialLanguage || "javascript");
  const [code, setCode] = useState(initialCode || DEFAULT_CODE_BY_LANG.javascript);
  const [stdin, setStdin] = useState("");
  const [codeTab, setCodeTab] = useState("output"); // "output" | "stdin"
  const [isRunningCode, setIsRunningCode] = useState(false);
  const [codeOutput, setCodeOutput] = useState(null);

  const codePollingTimerRef = useRef(null);
  const executionIdRef = useRef(0);
  const isMountedRef = useRef(true);
  const lastRemoteCodeRef = useRef(null);

  // Cleanup active sequential polling on unmount
  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      executionIdRef.current += 1;
      if (codePollingTimerRef.current) {
        clearTimeout(codePollingTimerRef.current);
        codePollingTimerRef.current = null;
      }
    };
  }, []);

  const applyRemoteCode = useCallback((remoteCode, remoteLang) => {
    const normalized = remoteCode ?? "";
    lastRemoteCodeRef.current = normalized;
    setCode(normalized);
    if (remoteLang) setLanguage(remoteLang);
  }, []);

  const handleCodeChange = useCallback(
    (newVal) => {
      const updated = newVal || "";
      if (lastRemoteCodeRef.current !== null && updated === lastRemoteCodeRef.current) {
        lastRemoteCodeRef.current = null;
        return;
      }
      lastRemoteCodeRef.current = null;
      setCode(updated);
      if (onCodeBroadcast) {
        onCodeBroadcast(updated, language);
      }
    },
    [language, onCodeBroadcast]
  );

  const handleLanguageChange = useCallback(
    (newLang) => {
      lastRemoteCodeRef.current = null;
      setLanguage(newLang);
      const newCode = DEFAULT_CODE_BY_LANG[newLang] || "";
      setCode(newCode);
      setCodeOutput(null);
      if (onCodeBroadcast) {
        onCodeBroadcast(newCode, newLang);
      }
    },
    [onCodeBroadcast]
  );

  const handleRunCode = useCallback(
    async ({ socket, roomId } = {}) => {
      if (isRunningCode) return;

      if (codePollingTimerRef.current) {
        clearTimeout(codePollingTimerRef.current);
        codePollingTimerRef.current = null;
      }

      const currentExecId = ++executionIdRef.current;
      const activeRoomId = roomId;

      setIsRunningCode(true);
      setCodeTab("output");
      setCodeOutput({
        status: { description: "Running on sandbox worker..." },
        stdout: "",
      });

      try {
        const res = await executeCode({
          language,
          source_code: code,
          stdin,
        });

        if (!isMountedRef.current || executionIdRef.current !== currentExecId) return;

        if (!res?.success || !res?.token) {
          const errMsg = res?.message || "Execution submission failed.";
          setCodeOutput({ error: errMsg, status: { description: "Submission Error" } });
          setIsRunningCode(false);
          return;
        }

        const token = res.token;
        const startTime = Date.now();

        const pollOnce = async () => {
          if (!isMountedRef.current || executionIdRef.current !== currentExecId) return;

          if (Date.now() - startTime > 20000) {
            codePollingTimerRef.current = null;
            setIsRunningCode(false);
            setCodeOutput({
              error: "Execution timed out (20s).",
              status: { description: "Timeout" },
            });
            return;
          }

          try {
            const statusRes = await pollCodeStatus(token);
            if (!isMountedRef.current || executionIdRef.current !== currentExecId) return;

            if (!statusRes?.success) {
              codePollingTimerRef.current = null;
              setIsRunningCode(false);
              setCodeOutput({
                error: statusRes?.message || "Error polling status.",
                status: { description: "Error" },
              });
              return;
            }

            const statusId = statusRes?.status?.id || 0;
            if (statusId >= 3) {
              codePollingTimerRef.current = null;
              setIsRunningCode(false);

              const result = {
                stdout: statusRes.stdout || "",
                stderr: statusRes.stderr || "",
                compile_output: statusRes.compile_output || "",
                time: statusRes.time,
                memory: statusRes.memory,
                status: statusRes.status || { description: "Finished" },
              };
              setCodeOutput(result);

              // Broadcast output to room peer
              if (socket && activeRoomId) {
                socket.emit("workspace:code-output", {
                  liveId: activeRoomId,
                  output:
                    result.stdout ||
                    result.stderr ||
                    result.compile_output ||
                    "No output returned.",
                  status: result.status,
                });
              }
              return;
            }

            codePollingTimerRef.current = setTimeout(pollOnce, 1000);
          } catch (pollErr) {
            if (!isMountedRef.current || executionIdRef.current !== currentExecId) return;
            codePollingTimerRef.current = null;
            setIsRunningCode(false);
            setCodeOutput({ error: pollErr.message, status: { description: "Polling Failed" } });
          }
        };

        codePollingTimerRef.current = setTimeout(pollOnce, 1000);
      } catch (e) {
        if (!isMountedRef.current || executionIdRef.current !== currentExecId) return;
        setIsRunningCode(false);
        setCodeOutput({ error: e.message, status: { description: "Execution Failed" } });
      }
    },
    [code, isRunningCode, language, stdin]
  );

  return {
    language,
    setLanguage,
    code,
    setCode,
    applyRemoteCode,
    stdin,
    setStdin,
    codeTab,
    setCodeTab,
    isRunningCode,
    codeOutput,
    setCodeOutput,
    handleCodeChange,
    handleLanguageChange,
    handleRunCode,
  };
}
