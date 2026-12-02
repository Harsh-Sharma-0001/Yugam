import { describe, test, expect, vi, afterEach } from "vitest";
import { render, screen, fireEvent, cleanup } from "@testing-library/react";
import {
  acquireLocalMediaSafely,
  cleanupPeerConnection,
  stopMediaStreamTracks,
} from "../hooks/webrtcLifecycle.js";
import ErrorBoundary from "../components/ErrorBoundary.jsx";
import api from "../utils/axios.js";
import { uploadResumeApi } from "../apis/resume.api.js";
import { generateRoadmapApi } from "../apis/roadmap.api.js";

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
});
