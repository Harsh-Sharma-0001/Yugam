import { describe, test, expect, vi, afterEach, beforeEach } from "vitest";
import { render, screen, fireEvent, cleanup, waitFor } from "@testing-library/react";
import {
  acquireLocalMediaSafely,
  cleanupPeerConnection,
  stopMediaStreamTracks,
} from "../hooks/webrtcLifecycle.js";
import ErrorBoundary from "../components/ErrorBoundary.jsx";
import api from "../utils/axios.js";
import { uploadResumeApi } from "../apis/resume.api.js";
import { generateRoadmapApi } from "../apis/roadmap.api.js";
import Scorer from "../pages/Scorer.jsx";
import Roadmap from "../pages/Roadmap.jsx";

vi.mock("react-router-dom", () => ({
  useNavigate: () => vi.fn(),
}));

vi.mock("react-redux", () => ({
  useDispatch: () => vi.fn(),
  useSelector: (selector) => selector({ resume: { resume: null } }),
}));

vi.mock("motion/react", () => ({
  AnimatePresence: ({ children }) => <>{children}</>,
  motion: {
    div: ({ children, ...rest }) => <div {...rest}>{children}</div>,
    nav: ({ children, ...rest }) => <nav {...rest}>{children}</nav>,
  },
}));

vi.mock("recharts", () => ({
  PolarAngleAxis: () => null,
  RadialBar: () => null,
  RadialBarChart: ({ children }) => <div>{children}</div>,
}));

vi.mock("../components/roadmap/RoadmapResult", () => ({
  default: ({ roadmap }) => <div data-testid="roadmap-result">{roadmap?.title}</div>,
}));

beforeEach(() => {
  vi.spyOn(api, "get").mockImplementation(async (url) => {
    if (String(url).includes("/api/resume/roles")) {
      return {
        data: {
          success: true,
          data: [
            { id: "mern-stack-developer", label: "MERN Stack Developer" },
            { id: "java-backend-developer", label: "Java Backend Developer" },
          ],
        },
      };
    }
    return { data: { success: true, data: [] } };
  });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("Frontend Phase 5 Hardening Tests", () => {
  test("webrtcLifecycle: stops tracks immediately if unmounted before getUserMedia resolves and cleans up PC", async () => {
    let cancelled = false;
    let resolveGUM;
    const stopVideo = vi.fn();
    const stopAudio = vi.fn();

    const mediaDevices = {
      getUserMedia: () =>
        new Promise((resolve) => {
          resolveGUM = resolve;
        }),
    };

    const onStreamReady = vi.fn();
    const pending = acquireLocalMediaSafely({
      mediaDevices,
      isCancelled: () => cancelled,
      onStreamReady,
    });

    // Unmount before user approves permissions
    cancelled = true;
    resolveGUM({
      getTracks: () => [{ stop: stopVideo }, { stop: stopAudio }],
    });

    const result = await pending;
    expect(result.cancelled).toBe(true);
    expect(result.stream).toBeNull();
    expect(onStreamReady).not.toHaveBeenCalled();
    expect(stopVideo).toHaveBeenCalledTimes(1);
    expect(stopAudio).toHaveBeenCalledTimes(1);

    const pc = {
      onicecandidate: vi.fn(),
      ontrack: vi.fn(),
      onconnectionstatechange: vi.fn(),
      oniceconnectionstatechange: vi.fn(),
      ondatachannel: vi.fn(),
      close: vi.fn(),
    };
    cleanupPeerConnection(pc);
    expect(pc.onicecandidate).toBeNull();
    expect(pc.ontrack).toBeNull();
    expect(pc.close).toHaveBeenCalledTimes(1);
    expect(stopMediaStreamTracks(null)).toBe(0);
  });

  test("ErrorBoundary: catches child crash and renders Obsidian/White Reload Studio recovery UI", () => {
    const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const onReload = vi.fn();

    function BrokenStudioChild() {
      throw new Error("Simulated WebRTC state crash");
    }

    render(
      <ErrorBoundary studioTitle="Yugam Live Studio" onReload={onReload}>
        <BrokenStudioChild />
      </ErrorBoundary>
    );

    expect(screen.getByText("Yugam Live Studio")).toBeTruthy();
    expect(screen.getByText("Studio Recovery Mode")).toBeTruthy();
    expect(screen.getByText("Simulated WebRTC state crash")).toBeTruthy();

    const reloadBtn = screen.getByRole("button", { name: /Reload Studio/i });
    fireEvent.click(reloadBtn);
    expect(onReload).toHaveBeenCalledTimes(1);
    consoleSpy.mockRestore();
  });

  test("Idempotency-Key propagation preserves key across retries for resume upload and roadmap generation", async () => {
    const postSpy = vi
      .spyOn(api, "post")
      .mockRejectedValueOnce(new Error("Network Timeout"))
      .mockResolvedValueOnce({ data: { success: true, data: { _id: "res-1" } } })
      .mockRejectedValueOnce(new Error("Gateway Timeout"))
      .mockResolvedValueOnce({ data: { success: true, data: { _id: "rm-1" } } });

    const stableResumeKey = "550e8400-e29b-41d4-a716-446655440001";
    const fd = new FormData();
    await expect(uploadResumeApi(fd, { idempotencyKey: stableResumeKey })).rejects.toThrow("Network Timeout");
    const resumeRetryRes = await uploadResumeApi(fd, { idempotencyKey: stableResumeKey });
    expect(resumeRetryRes.success).toBe(true);

    expect(postSpy).toHaveBeenNthCalledWith(1, "/api/resume/upload", fd, {
      headers: { "Idempotency-Key": stableResumeKey },
    });
    expect(postSpy).toHaveBeenNthCalledWith(2, "/api/resume/upload", fd, {
      headers: { "Idempotency-Key": stableResumeKey },
    });

    const stableRoadmapKey = "550e8400-e29b-41d4-a716-446655440002";
    const payload = { role: "Backend Engineer", targetPackage: "20 LPA" };
    await expect(generateRoadmapApi(payload, { idempotencyKey: stableRoadmapKey })).rejects.toThrow("Gateway Timeout");
    const roadmapRetryRes = await generateRoadmapApi(payload, { idempotencyKey: stableRoadmapKey });
    expect(roadmapRetryRes.success).toBe(true);

    expect(postSpy).toHaveBeenNthCalledWith(3, "/api/roadmap/generate", payload, {
      headers: { "Idempotency-Key": stableRoadmapKey },
    });
    expect(postSpy).toHaveBeenNthCalledWith(4, "/api/roadmap/generate", payload, {
      headers: { "Idempotency-Key": stableRoadmapKey },
    });
  });

  test("Scorer component reuses exact Idempotency-Key on retry after failure and rotates key when role changes", async () => {
    const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const seenKeys = [];
    const postSpy = vi.spyOn(api, "post").mockImplementation(async (_url, _body, config) => {
      seenKeys.push(config?.headers?.["Idempotency-Key"]);
      if (seenKeys.length <= 2) {
        await Promise.resolve();
        throw new Error("Transient gateway 504");
      }
      return {
        data: {
          success: true,
          interviewCoin: 90,
          data: {
            _id: "res-1",
            score: 88,
            roleSkillAnalysis: { targetRoleLabel: "Java Backend Developer", matchedSkills: [], missingSkills: [] },
          },
        },
      };
    });

    const { container } = render(<Scorer setUser={vi.fn()} />);

    // Wait for role catalog request to resolve and select control to become enabled with populated options
    await waitFor(() => {
      const roleSelect = screen.getByLabelText(/Select Target Job Role/i);
      expect(roleSelect.disabled).toBe(false);
      expect(screen.getByRole("option", { name: "Java Backend Developer" })).toBeTruthy();
    });

    const fileInput = container.querySelector("#resumeFile");
    const pdfFile = new File(["%PDF-1.7 test content"], "resume.pdf", {
      type: "application/pdf",
      lastModified: 1700000000000,
    });
    fireEvent.change(fileInput, { target: { files: [pdfFile] } });

    const getSubmitBtn = () =>
      screen.getByRole("button", { name: /Analyze Resume & Calculate ATS Match/i });

    await waitFor(() => expect(getSubmitBtn().disabled).toBe(false));

    // Attempt 1 fails -> wait until error UI renders AND loading resets before retrying
    fireEvent.click(getSubmitBtn());
    expect(await screen.findByText(/Transient gateway 504/i)).toBeTruthy();
    await waitFor(() => {
      expect(postSpy).toHaveBeenCalledTimes(1);
      expect(getSubmitBtn().disabled).toBe(false);
    });

    // Retry Attempt 2 with identical file + role reuses exact same Idempotency-Key
    fireEvent.click(getSubmitBtn());
    await waitFor(() => {
      expect(postSpy).toHaveBeenCalledTimes(2);
      expect(getSubmitBtn().disabled).toBe(false);
    });
    expect(seenKeys[0]).toBeTruthy();
    expect(seenKeys[1]).toBe(seenKeys[0]);

    // Change target role inside the same mounted component -> rotates Idempotency-Key
    fireEvent.click(screen.getByRole("button", { name: "Java Backend" }));
    await waitFor(() => expect(getSubmitBtn().disabled).toBe(false));
    fireEvent.click(getSubmitBtn());

    await waitFor(() => {
      expect(postSpy).toHaveBeenCalledTimes(3);
      expect(screen.queryByText("resume.pdf")).toBeNull();
    });

    expect(seenKeys[2]).toBeTruthy();
    expect(seenKeys[2]).not.toBe(seenKeys[0]);
    consoleSpy.mockRestore();
  });

  test("Roadmap component reuses exact Idempotency-Key on retry after failure and rotates key when package changes", async () => {
    const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const seenKeys = [];
    const postSpy = vi.spyOn(api, "post").mockImplementation(async (_url, _body, config) => {
      seenKeys.push(config?.headers?.["Idempotency-Key"]);
      if (seenKeys.length <= 2) {
        await Promise.resolve();
        throw new Error("Simulated LLM timeout");
      }
      return {
        data: {
          success: true,
          interviewCoin: 80,
          data: { _id: "rm-3", title: "Generated Roadmap" },
        },
      };
    });

    render(<Roadmap setUser={vi.fn()} />);
    await waitFor(() => expect(api.get).toHaveBeenCalledWith("/api/roadmap/all"));

    const roleInput = screen.getByPlaceholderText(/Type or select a target role/i);
    fireEvent.change(roleInput, { target: { value: "Backend Developer" } });

    const getGenerateBtn = () =>
      screen.getByRole("button", { name: /Generate Roadmap/i });

    await waitFor(() => expect(getGenerateBtn().disabled).toBe(false));

    // Attempt 1 fails -> wait for error banner AND button re-enable before retrying
    fireEvent.click(getGenerateBtn());
    expect(
      await screen.findByText(/Something went wrong while generating your roadmap\. Please try again\./i)
    ).toBeTruthy();
    await waitFor(() => {
      expect(postSpy).toHaveBeenCalledTimes(1);
      expect(getGenerateBtn().disabled).toBe(false);
    });

    // Retry Attempt 2 with identical role + package reuses exact same Idempotency-Key
    fireEvent.click(getGenerateBtn());
    await waitFor(() => {
      expect(postSpy).toHaveBeenCalledTimes(2);
      expect(getGenerateBtn().disabled).toBe(false);
    });
    expect(seenKeys[0]).toBeTruthy();
    expect(seenKeys[1]).toBe(seenKeys[0]);

    // Change package tier inside the same mounted component -> rotates Idempotency-Key
    fireEvent.click(screen.getByRole("button", { name: "30 LPA" }));
    await waitFor(() => expect(getGenerateBtn().disabled).toBe(false));
    fireEvent.click(getGenerateBtn());

    expect(await screen.findByTestId("roadmap-result")).toBeTruthy();
    expect(postSpy).toHaveBeenCalledTimes(3);
    expect(seenKeys[2]).toBeTruthy();
    expect(seenKeys[2]).not.toBe(seenKeys[0]);
    consoleSpy.mockRestore();
  });
});
