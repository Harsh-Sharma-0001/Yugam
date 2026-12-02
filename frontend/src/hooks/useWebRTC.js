import { useState, useEffect, useRef, useCallback } from "react";
import { getLiveIceServersApi } from "../apis/interview.api";
import {
  DEFAULT_STUN_SERVERS,
  acquireLocalMediaSafely,
  cleanupPeerConnection,
  stopMediaStreamTracks,
} from "./webrtcLifecycle";

/**
 * Returns default STUN ICE configuration (short-lived TURN credentials are fetched
 * dynamically from the authenticated backend endpoint per live session).
 */
export const getIceServers = () => ({
  iceServers: DEFAULT_STUN_SERVERS,
});

export function useWebRTC(roomId) {
  const [localStream, setLocalStream] = useState(null);
  const [remoteStream, setRemoteStream] = useState(null);
  const [isCameraOn, setIsCameraOn] = useState(true);
  const [isMicOn, setIsMicOn] = useState(true);
  const [peerConnected, setPeerConnected] = useState(false);

  const localVideoRef = useRef(null);
  const remoteVideoRef = useRef(null);
  const pcRef = useRef(null);
  const streamRef = useRef(null);
  const remoteStreamRef = useRef(null);
  const iceConfigRef = useRef(getIceServers());

  // Fetch ephemeral server-signed TURN credentials for the live room
  useEffect(() => {
    if (!roomId) return;
    let cancelled = false;

    const loadIceServers = async () => {
      try {
        const res = await getLiveIceServersApi(roomId);
        if (cancelled) return;
        if (res?.success && Array.isArray(res.iceServers) && res.iceServers.length > 0) {
          const nextConfig = { iceServers: res.iceServers };
          iceConfigRef.current = nextConfig;
          if (pcRef.current && typeof pcRef.current.setConfiguration === "function") {
            try {
              pcRef.current.setConfiguration(nextConfig);
            } catch {
              // Ignore if connection already closed
            }
          }
        }
      } catch (err) {
        console.warn("Failed to load live ICE servers, using default STUN:", err?.message);
      }
    };

    loadIceServers();
    return () => {
      cancelled = true;
    };
  }, [roomId]);

  // Setup local media stream with cancellation guard against early unmount (Issue 08)
  useEffect(() => {
    let cancelled = false;
    let acquiredStream = null;

    acquireLocalMediaSafely({
      mediaDevices: typeof navigator !== "undefined" ? navigator.mediaDevices : null,
      isCancelled: () => cancelled,
      onStreamReady: (stream, hasVideo) => {
        acquiredStream = stream;
        streamRef.current = stream;
        setLocalStream(stream);
        if (!hasVideo) {
          setIsCameraOn(false);
        }
        if (localVideoRef.current) {
          localVideoRef.current.srcObject = stream;
        }
      },
      onCameraUnavailable: (err) => {
        console.warn("Could not access camera/mic:", err?.message);
      },
      onAllFailed: (audioErr) => {
        console.warn("Microphone access also failed:", audioErr?.message);
        setIsMicOn(false);
        setIsCameraOn(false);
      },
    });

    return () => {
      cancelled = true;
      stopMediaStreamTracks(acquiredStream);
      stopMediaStreamTracks(streamRef.current);
      stopMediaStreamTracks(remoteStreamRef.current);
      streamRef.current = null;
      remoteStreamRef.current = null;
      cleanupPeerConnection(pcRef.current);
      pcRef.current = null;
    };
  }, []);

  // Sync video elements when stream states update
  useEffect(() => {
    if (localVideoRef.current && localStream) {
      localVideoRef.current.srcObject = localStream;
    }
  }, [localStream]);

  useEffect(() => {
    remoteStreamRef.current = remoteStream;
    if (remoteVideoRef.current && remoteStream) {
      remoteVideoRef.current.srcObject = remoteStream;
    }
  }, [remoteStream]);

  // Toggle Camera
  const toggleCamera = useCallback(() => {
    if (streamRef.current) {
      const videoTrack = streamRef.current.getVideoTracks()[0];
      if (videoTrack) {
        videoTrack.enabled = !videoTrack.enabled;
        setIsCameraOn(videoTrack.enabled);
      }
    }
  }, []);

  // Toggle Microphone
  const toggleMic = useCallback(() => {
    if (streamRef.current) {
      const audioTrack = streamRef.current.getAudioTracks()[0];
      if (audioTrack) {
        audioTrack.enabled = !audioTrack.enabled;
        setIsMicOn(audioTrack.enabled);
      }
    }
  }, []);

  // Stop all local/remote tracks, detach handlers, and close peer connection
  const cleanupMedia = useCallback(() => {
    stopMediaStreamTracks(streamRef.current);
    stopMediaStreamTracks(remoteStreamRef.current);
    streamRef.current = null;
    remoteStreamRef.current = null;

    if (localVideoRef.current) {
      localVideoRef.current.srcObject = null;
    }
    if (remoteVideoRef.current) {
      remoteVideoRef.current.srcObject = null;
    }

    cleanupPeerConnection(pcRef.current);
    pcRef.current = null;

    setLocalStream(null);
    setRemoteStream(null);
    setPeerConnected(false);
  }, []);

  return {
    localStream,
    remoteStream,
    setRemoteStream,
    isCameraOn,
    setIsCameraOn,
    isMicOn,
    setIsMicOn,
    peerConnected,
    setPeerConnected,
    localVideoRef,
    remoteVideoRef,
    pcRef,
    streamRef,
    iceConfigRef,
    toggleCamera,
    toggleMic,
    cleanupMedia,
  };
}
