export const DEFAULT_STUN_SERVERS = [
  { urls: "stun:stun.l.google.com:19302" },
  { urls: "stun:stun1.l.google.com:19302" },
];

/**
 * Safely stops every track on a MediaStream.
 */
export function stopMediaStreamTracks(stream) {
  if (!stream || typeof stream.getTracks !== "function") return 0;
  let stopped = 0;
  for (const track of stream.getTracks()) {
    try {
      track.stop();
      stopped++;
    } catch {
      // Ignore already-stopped track errors
    }
  }
  return stopped;
}

/**
 * Detaches all RTCPeerConnection event handlers and closes the peer connection.
 */
export function cleanupPeerConnection(pc) {
  if (!pc) return;
  try {
    pc.onicecandidate = null;
    pc.ontrack = null;
    pc.onconnectionstatechange = null;
    pc.oniceconnectionstatechange = null;
    pc.ondatachannel = null;
    if (typeof pc.close === "function") {
      pc.close();
    }
  } catch {
    // Ignore close errors
  }
}

/**
 * Acquires camera/microphone media with cancellation checks immediately after
 * getUserMedia() resolves to prevent orphaned hardware tracks on early unmount.
 */
export async function acquireLocalMediaSafely({
  mediaDevices,
  isCancelled,
  onStreamReady,
  onCameraUnavailable,
  onAllFailed,
}) {
  if (!mediaDevices || typeof mediaDevices.getUserMedia !== "function") {
    onAllFailed?.(new Error("MediaDevices API is unavailable."));
    return { cancelled: false, stream: null, hasVideo: false };
  }

  try {
    const stream = await mediaDevices.getUserMedia({
      video: true,
      audio: true,
    });

    if (isCancelled?.()) {
      stopMediaStreamTracks(stream);
      return { cancelled: true, stream: null, hasVideo: false };
    }

    onStreamReady?.(stream, true);
    return { cancelled: false, stream, hasVideo: true };
  } catch (err) {
    if (isCancelled?.()) {
      return { cancelled: true, stream: null, hasVideo: false };
    }
    onCameraUnavailable?.(err);

    try {
      const audioOnly = await mediaDevices.getUserMedia({ audio: true });

      if (isCancelled?.()) {
        stopMediaStreamTracks(audioOnly);
        return { cancelled: true, stream: null, hasVideo: false };
      }

      onStreamReady?.(audioOnly, false);
      return { cancelled: false, stream: audioOnly, hasVideo: false };
    } catch (audioErr) {
      if (!isCancelled?.()) {
        onAllFailed?.(audioErr);
      }
      return { cancelled: Boolean(isCancelled?.()), stream: null, hasVideo: false };
    }
  }
}
