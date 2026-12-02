import { Server } from "socket.io";
import { createAdapter } from "@socket.io/redis-adapter";
import crypto from "crypto";
import mongoose from "mongoose";
import redis, {
  USER_SUSPENDED_KEY_PREFIX,
  isUserAccountSuspended,
} from "../../../shared/redis/redis.js";
import LiveInterview from "../models/liveInterview.model.js";
import ScheduledInterview from "../models/scheduledInterview.model.js";

const TERMINAL_ROOM_STATUSES = new Set(["completed", "cancelled", "terminated"]);

const isRedisAvailable = (client) =>
  Boolean(client && (client.status === "ready" || Object.prototype.hasOwnProperty.call(client, "get")));

const isMongoAvailable = (Model) =>
  Boolean(mongoose.connection.readyState === 1 || Object.prototype.hasOwnProperty.call(Model, "findById"));

/**
 * Handles auth:session-revoked Redis Pub/Sub events by immediately disconnecting matching sockets.
 */
export const createSessionRevocationHandler = (io) => async (messageStr) => {
  try {
    const payload = typeof messageStr === "string" ? JSON.parse(messageStr) : messageStr;
    const revokedUserId = payload?.userId ? String(payload.userId) : null;
    if (!revokedUserId) return 0;

    let disconnectedCount = 0;
    const socketsList =
      io?.sockets?.sockets instanceof Map
        ? Array.from(io.sockets.sockets.values())
        : typeof io?.fetchSockets === "function"
          ? await io.fetchSockets()
          : [];

    for (const sock of socketsList) {
      const sockUserId = String(sock?.user?.userId || sock?.user?._id || sock?.data?.userId || "");
      if (sockUserId === revokedUserId) {
        sock.emit?.("auth:revoked", {
          reason: payload?.reason || "SESSION_REVOKED",
          message: "Your session has been revoked. Disconnecting from live studio.",
        });
        sock.disconnect?.(true);
        disconnectedCount++;
      }
    }
    return disconnectedCount;
  } catch (err) {
    console.error("Session revocation handler error:", err.message);
    return 0;
  }
};

/**
 * Verifies live Redis session validity, non-suspension, and active (non-terminated) room status
 * prior to allowing state-mutating socket events.
 */
export const verifyActiveSessionAndRoom = async (
  socket,
  { redisClient = redis, LiveInterviewModel = LiveInterview, checkRoomStatus = true } = {}
) => {
  const userId = String(socket?.data?.userId || socket?.user?.userId || socket?.user?._id || "");

  if (socket?.sessionId && isRedisAvailable(redisClient)) {
    const sessionStr = await redisClient.get(`session:${socket.sessionId}`);
    const suspendedFlag = userId ? await redisClient.get(`${USER_SUSPENDED_KEY_PREFIX}${userId}`) : null;

    let parsedSession = null;
    if (sessionStr) {
      try {
        parsedSession = JSON.parse(sessionStr);
      } catch {
        parsedSession = null;
      }
    }

    if (
      !parsedSession ||
      suspendedFlag ||
      isUserAccountSuspended(parsedSession)
    ) {
      socket.emit?.("auth:revoked", {
        reason: suspendedFlag || isUserAccountSuspended(parsedSession) ? "ACCOUNT_SUSPENDED" : "SESSION_EXPIRED",
        message: "Session expired or account suspended.",
      });
      socket.disconnect?.(true);
      return { valid: false };
    }
  }

  let liveInterview = null;
  if (checkRoomStatus && socket?.data?.liveId && isMongoAvailable(LiveInterviewModel)) {
    const queryResult = LiveInterviewModel.findById(socket.data.liveId);
    liveInterview =
      queryResult && typeof queryResult.select === "function"
        ? await queryResult.select("status questions")
        : await queryResult;

    const roomStatus = String(liveInterview?.status || "").toLowerCase();
    if (roomStatus && TERMINAL_ROOM_STATUSES.has(roomStatus)) {
      socket.emit?.("workspace:error", {
        message: `Interview session is already ${roomStatus}. Further mutations are disabled.`,
      });
      return { valid: false, liveInterview };
    }
  }

  return { valid: true, liveInterview };
};

// Debounce + multi-replica lock/sequence guard for MongoDB workspace flushes (Issue 28)
const debouncedUpdates = new Map();
const localFlushSeq = new Map();

export const executeGuardedWorkspaceFlush = async ({
  lockKey,
  seqKey,
  queuedSeq,
  updateFn,
  redisClient = redis,
}) => {
  if (queuedSeq !== undefined) {
    const localLatest = localFlushSeq.get(seqKey || lockKey) || 0;
    if (localLatest > queuedSeq) {
      return { skipped: true, reason: "superseded_by_newer_local_mutation" };
    }
    if (seqKey && isRedisAvailable(redisClient) && typeof redisClient.get === "function") {
      try {
        const remoteLatest = Number(await redisClient.get(seqKey));
        if (Number.isFinite(remoteLatest) && remoteLatest > queuedSeq) {
          return { skipped: true, reason: "superseded_by_newer_mutation" };
        }
      } catch {
        // Fall through to lock guard
      }
    }
  }

  const flushToken = crypto.randomUUID();
  let lockAcquired = false;
  const canLockWithRedis =
    lockKey && isRedisAvailable(redisClient) && typeof redisClient.set === "function";

  if (canLockWithRedis) {
    try {
      const lockRes = await redisClient.set(lockKey, flushToken, "PX", 2500, "NX");
      if (lockRes !== "OK" && lockRes !== true) {
        return { skipped: true, reason: "flush_lock_held" };
      }
      lockAcquired = true;
    } catch {
      // Proceed cleanly when Redis is unavailable
    }
  }

  try {
    await updateFn();
    return { skipped: false, flushed: true };
  } finally {
    if (lockAcquired && typeof redisClient.get === "function" && typeof redisClient.del === "function") {
      try {
        const owner = await redisClient.get(lockKey);
        if (owner === flushToken) {
          await redisClient.del(lockKey);
        }
      } catch {
        // ignore unlock cleanup error
      }
    }
  }
};

export const queueDbUpdate = (key, updateFn, delayMs = 500, liveId = null) => {
  if (debouncedUpdates.has(key)) {
    clearTimeout(debouncedUpdates.get(key));
  }
  const targetLiveId = liveId || String(key).split(":")[1] || String(key);
  const seqKey = `workspace:flush:seq:${key}`;
  const lockKey = `workspace:flush:${targetLiveId}`;
  const nextLocalSeq = (localFlushSeq.get(seqKey) || 0) + 1;
  localFlushSeq.set(seqKey, nextLocalSeq);

  let seqPromise = null;
  if (isRedisAvailable(redis) && typeof redis.incr === "function") {
    seqPromise = redis
      .incr(seqKey)
      .then((val) => {
        redis.expire?.(seqKey, 3600)?.catch?.(() => {});
        return Number(val);
      })
      .catch(() => nextLocalSeq);
  }

  const timer = setTimeout(async () => {
    debouncedUpdates.delete(key);
    try {
      const queuedSeq = seqPromise ? await seqPromise : nextLocalSeq;
      await executeGuardedWorkspaceFlush({
        lockKey,
        seqKey,
        queuedSeq,
        updateFn,
        redisClient: redis,
      });
    } catch (err) {
      console.error(`Debounced DB update failed for ${key}:`, err);
    }
  }, delayMs);
  debouncedUpdates.set(key, timer);
};

/**
 * Factory for student answer update socket handler.
 * Validates role, bounded input, and stored question index bounds.
 */
export const createAnswerUpdateHandler = (socket, io) => async (payload = {}) => {
  try {
    if (!socket.data?.verified || socket.data.role !== "student") {
      socket.emit("workspace:error", { message: "Forbidden: Only candidate students can update answers." });
      return;
    }

    const liveId = socket.data.liveId;
    const rawIndex = payload.questionIndex !== undefined ? payload.questionIndex : 0;
    const questionIndex = Number(rawIndex);

    if (!Number.isInteger(questionIndex) || questionIndex < 0) {
      socket.emit("workspace:error", { message: "Invalid question index." });
      return;
    }

    const sessionCheck = await verifyActiveSessionAndRoom(socket, { checkRoomStatus: true });
    if (!sessionCheck.valid) return;

    // Validate against actual stored questions length in room
    const liveInterview = sessionCheck.liveInterview || (await LiveInterview.findById(liveId).select("questions status"));
    const roomStatus = String(liveInterview?.status || "").toLowerCase();
    if (roomStatus && TERMINAL_ROOM_STATUSES.has(roomStatus)) {
      socket.emit("workspace:error", {
        message: `Interview session is already ${roomStatus}. Further mutations are disabled.`,
      });
      return;
    }

    const roomQuestionsCount = Array.isArray(liveInterview?.questions) ? liveInterview.questions.length : 0;

    if (roomQuestionsCount === 0 || questionIndex >= roomQuestionsCount) {
      socket.emit("workspace:error", {
        message: `Question index out of bounds (requested ${questionIndex}, available ${roomQuestionsCount}).`,
      });
      return;
    }

    const answerText = String(payload.answerText || payload.answer || "");

    // Enforce max bounds (15 KB)
    if (answerText.length > 15360) {
      return;
    }

    const roomKey = `live:${liveId}`;

    // Broadcast immediately to trainer so they see live typing/speech
    if (typeof socket.to === "function") {
      socket.to(roomKey).emit("workspace:answer-updated", {
        questionIndex,
        answerText,
      });
    }

    // Debounced persistence to MongoDB (P2-07 & Issue 28)
    queueDbUpdate(`answer:${liveId}:${questionIndex}`, async () => {
      await LiveInterview.updateOne(
        { _id: liveId },
        { $set: { [`questions.${questionIndex}.studentAnswer`]: answerText } }
      );
    }, 500, liveId);
  } catch (err) {
    console.error("workspace:answer-update error:", err);
  }
};

/**
 * Attaches the Redis pub/sub adapter to Socket.IO for multi-replica horizontal scaling (Issue 28).
 */
export const attachSocketRedisAdapter = async (
  io,
  { redisClient = redis, adapterFactory = createAdapter } = {}
) => {
  if (!io || typeof redisClient?.duplicate !== "function") {
    return null;
  }

  const pubClient = redisClient.duplicate({ lazyConnect: true });
  const subClient = redisClient.duplicate({ lazyConnect: true });
  pubClient.on?.("error", () => {});
  subClient.on?.("error", () => {});

  try {
    await Promise.all([
      typeof pubClient.connect === "function" ? pubClient.connect() : Promise.resolve(),
      typeof subClient.connect === "function" ? subClient.connect() : Promise.resolve(),
    ]);
    io.adapter(adapterFactory(pubClient, subClient));
    return { pubClient, subClient };
  } catch (err) {
    console.warn("Socket.IO Redis adapter warning:", err.message);
    try {
      pubClient.disconnect?.();
      subClient.disconnect?.();
    } catch {}
    return null;
  }
};

/**
 * Initializes and configures the Socket.IO server for real-time live interview rooms.
 * Enforces strict session verification, room-level authorization, and event-level RBAC.
 */
export const initLiveRoomSocket = (httpServer, { redisSub, enableRedisAdapter } = {}) => {
  const io = new Server(httpServer, {
    cors: {
      origin: process.env.FRONTEND_URL || "http://localhost:5173",
      credentials: true,
      methods: ["GET", "POST"],
    },
    transports: ["websocket", "polling"],
  });

  // Attach @socket.io/redis-adapter in non-test environments (or when explicitly enabled) for horizontal scaling
  let adapterClientsPromise = null;
  if (
    (process.env.NODE_ENV !== "test" || enableRedisAdapter === true) &&
    typeof redis.duplicate === "function"
  ) {
    adapterClientsPromise = attachSocketRedisAdapter(io, { redisClient: redis });
  }

  // Subscribe to Redis auth:session-revoked Pub/Sub for immediate live socket disconnection
  const revocationHandler = createSessionRevocationHandler(io);
  let subscriberClient = redisSub || null;
  if (!subscriberClient && typeof redis.duplicate === "function") {
    try {
      subscriberClient = redis.duplicate({ lazyConnect: true });
      subscriberClient.on("error", () => {});
      if (process.env.NODE_ENV !== "test") {
        subscriberClient
          .connect()
          .then(() => subscriberClient.subscribe("auth:session-revoked"))
          .catch(() => {});
      }
    } catch {
      subscriberClient = null;
    }
  } else if (subscriberClient && typeof subscriberClient.subscribe === "function") {
    subscriberClient.subscribe("auth:session-revoked").catch?.(() => {});
  }

  if (subscriberClient && typeof subscriberClient.on === "function") {
    subscriberClient.on("message", (channel, message) => {
      if (channel === "auth:session-revoked") {
        revocationHandler(message);
      }
    });
  }

  io.on("close", async () => {
    try {
      subscriberClient?.disconnect?.();
    } catch {}
    if (adapterClientsPromise) {
      try {
        const clients = await adapterClientsPromise;
        clients?.pubClient?.disconnect?.();
        clients?.subClient?.disconnect?.();
      } catch {}
    }
  });

  // Strict session verification middleware (P0-01, P1-06, Issues 03 & 21)
  io.use(async (socket, next) => {
    try {
      const cookieHeader = socket.handshake.headers?.cookie || "";
      const match = cookieHeader.match(/(?:^|;\s*)session=([^;]+)/);
      const sessionId = match
        ? decodeURIComponent(match[1])
        : socket.handshake.auth?.session ||
          socket.handshake.auth?.sessionId ||
          socket.handshake.headers?.["x-session-id"];

      if (!sessionId) {
        return next(new Error("Unauthorized"));
      }

      let sessionStr = null;
      try {
        sessionStr = await redis.get(`session:${sessionId}`);
      } catch (redisErr) {
        console.error("Socket Redis session lookup failure:", redisErr.message);
        return next(new Error("Unauthorized"));
      }

      if (!sessionStr) {
        return next(new Error("Unauthorized"));
      }

      const sessionData = JSON.parse(sessionStr);
      if (!sessionData || (!sessionData.userId && !sessionData._id)) {
        return next(new Error("Unauthorized"));
      }

      const userId = String(sessionData.userId || sessionData._id);

      // Reject suspended accounts immediately (session field or live Redis suspension flag)
      let isSuspendedFlag = false;
      if (isRedisAvailable(redis)) {
        try {
          isSuspendedFlag = Boolean(await redis.get(`${USER_SUSPENDED_KEY_PREFIX}${userId}`));
        } catch {}
      }
      if (isUserAccountSuspended(sessionData) || isSuspendedFlag) {
        return next(new Error("Unauthorized: Account suspended."));
      }

      // Secure authenticated user & sessionId from server-side Redis session ONLY
      socket.sessionId = sessionId;
      socket.user = sessionData;
      next();
    } catch (err) {
      console.error("Socket authentication error:", err);
      return next(new Error("Unauthorized"));
    }
  });

  io.on("connection", (socket) => {
    // Verified Room Join Handler (P0-02)
    const handleRoomJoin = async (payload = {}) => {
      const { liveId, scheduleId, userName } = payload;
      const targetId = liveId || scheduleId;

      if (!targetId || !socket.user) {
        socket.emit("room:error", { message: "Invalid room identifier or missing authentication." });
        return;
      }

      const userId = String(socket.user.userId || socket.user._id);
      const userRole = socket.user.role || "student";
      const userInstitutionId = String(socket.user.institutionId || "DEFAULT_COLLEGE");

      // Strictly block admins from joining live rooms
      if (userRole === "admin") {
        socket.emit("room:error", { message: "Forbidden: Admins are not permitted in live interview rooms." });
        return;
      }

      try {
        let scheduled = null;
        let liveInterview = null;

        // Query ScheduledInterview and/or LiveInterview
        if (String(targetId).match(/^[0-9a-fA-F]{24}$/)) {
          liveInterview = await LiveInterview.findById(targetId);
          if (!liveInterview) {
            liveInterview = await LiveInterview.findOne({ scheduledInterviewId: targetId });
          }
        }

        if (liveInterview?.scheduledInterviewId) {
          scheduled = await ScheduledInterview.findById(liveInterview.scheduledInterviewId);
        } else if (String(targetId).match(/^[0-9a-fA-F]{24}$/)) {
          scheduled = await ScheduledInterview.findById(targetId);
        }

        // Require a valid, existing interview session (P0-02)
        if (!liveInterview && !scheduled) {
          socket.emit("room:error", { message: "Interview session not found." });
          return;
        }

        // Reject joins if session is already completed or cancelled
        const sessionStatus = String(liveInterview?.status || scheduled?.status || "").toLowerCase();
        if (sessionStatus === "completed" || sessionStatus === "cancelled") {
          socket.emit("room:error", { message: `Interview session is already ${sessionStatus}.` });
          return;
        }

        const roomInstitutionId = String(
          liveInterview?.institutionId || scheduled?.institutionId || "DEFAULT_COLLEGE"
        );

        // Verify same institution
        if (roomInstitutionId !== userInstitutionId) {
          socket.emit("room:error", { message: "Forbidden: Cross-institution live room access denied." });
          return;
        }

        // Determine authorization
        const studentId = String(liveInterview?.studentId || scheduled?.studentId || "");
        const assignedTrainerId = String(liveInterview?.trainerId || scheduled?.trainerId || "");

        const isStudent = studentId === userId;
        const isAssignedTrainer = assignedTrainerId === userId;
        const isInstitutionTrainer =
          userRole === "trainer" && roomInstitutionId === userInstitutionId;

        if (!isStudent && !isAssignedTrainer && !isInstitutionTrainer) {
          socket.emit("room:error", { message: "Forbidden: You are not authorized to enter this live room." });
          return;
        }

        const actualLiveId = String(liveInterview?._id || targetId);
        const participantRole = isAssignedTrainer || isInstitutionTrainer ? "trainer" : "student";
        const displayName =
          socket.user.name ||
          userName ||
          (participantRole === "trainer" ? "Faculty Trainer" : "Candidate Student");

        // Store verified metadata in socket.data (never trust client on subsequent events)
        socket.data = {
          verified: true,
          liveId: actualLiveId,
          scheduleId: String(scheduled?._id || liveInterview?.scheduledInterviewId || ""),
          role: participantRole,
          userId,
          institutionId: userInstitutionId,
          userName: displayName,
        };

        const roomKey = `live:${actualLiveId}`;
        socket.join(roomKey);

        // Notify other participants in the room
        socket.to(roomKey).emit("user:joined", {
          socketId: socket.id,
          role: participantRole,
          userName: displayName,
        });

        // Send acknowledgment and list of existing peers in the room
        const roomSockets = await io.in(roomKey).fetchSockets();
        const existingPeers = roomSockets
          .filter((s) => s.id !== socket.id)
          .map((s) => ({
            socketId: s.id,
            role: s.data?.role || "peer",
            userName: s.data?.userName || "Participant",
          }));

        socket.emit("room:joined", {
          liveId: actualLiveId,
          yourSocketId: socket.id,
          peers: existingPeers,
        });

        // Authoritative real-time room presence snapshot broadcast (Part 1)
        await broadcastRoomPresence(actualLiveId);
      } catch (joinErr) {
        console.error("Room join authorization error:", joinErr);
        socket.emit("room:error", { message: "Failed to authorize room access." });
      }
    };

    // Broadcast authoritative room presence to all connected sockets in live room
    const broadcastRoomPresence = async (liveId) => {
      try {
        const roomKey = `live:${liveId}`;
        const roomSockets = await io.in(roomKey).fetchSockets();
        const participants = roomSockets
          .filter((s) => s.data?.verified && String(s.data?.liveId) === String(liveId))
          .map((s) => ({
            userId: s.data.userId,
            name: s.data.userName,
            userName: s.data.userName,
            role: s.data.role,
            socketId: s.id,
          }));

        const peerCount = participants.length;
        const presencePayload = {
          liveId,
          peerCount,
          participants,
        };

        io.to(roomKey).emit("room:presence", presencePayload);
        io.to(roomKey).emit("room:participants", presencePayload);
        return presencePayload;
      } catch (presenceErr) {
        console.error("Error broadcasting room presence:", presenceErr);
      }
    };

    socket.on("room:join", handleRoomJoin);
    socket.on("live-room:join", handleRoomJoin);
    socket.on("join-room", handleRoomJoin);

    // Helper to verify target socket belongs to the exact same room
    const verifySignalingTarget = async (targetSocketId) => {
      if (!targetSocketId || !socket.data?.verified) return false;
      const targetSocket = io.sockets.sockets.get(targetSocketId);
      if (!targetSocket || !targetSocket.data?.verified) return false;
      return String(targetSocket.data.liveId) === String(socket.data.liveId);
    };

    // WebRTC Signaling: Offer
    socket.on("webrtc:offer", async ({ targetSocketId, sdp }) => {
      if (!socket.data?.verified || (typeof sdp === "string" && sdp.length > 65536)) return;
      if (targetSocketId) {
        const isAllowed = await verifySignalingTarget(targetSocketId);
        if (isAllowed) {
          io.to(targetSocketId).emit("webrtc:offer", {
            senderSocketId: socket.id,
            sdp,
          });
        }
      } else {
        socket.to(`live:${socket.data.liveId}`).emit("webrtc:offer", {
          senderSocketId: socket.id,
          sdp,
        });
      }
    });

    // WebRTC Signaling: Answer
    socket.on("webrtc:answer", async ({ targetSocketId, sdp }) => {
      if (!socket.data?.verified || (typeof sdp === "string" && sdp.length > 65536)) return;
      if (targetSocketId) {
        const isAllowed = await verifySignalingTarget(targetSocketId);
        if (isAllowed) {
          io.to(targetSocketId).emit("webrtc:answer", {
            senderSocketId: socket.id,
            sdp,
          });
        }
      } else {
        socket.to(`live:${socket.data.liveId}`).emit("webrtc:answer", {
          senderSocketId: socket.id,
          sdp,
        });
      }
    });

    // WebRTC Signaling: ICE Candidate
    socket.on("webrtc:ice-candidate", async ({ targetSocketId, candidate }) => {
      if (!socket.data?.verified) return;
      if (candidate && typeof candidate === "string" && candidate.length > 8192) return;
      if (targetSocketId) {
        const isAllowed = await verifySignalingTarget(targetSocketId);
        if (isAllowed) {
          io.to(targetSocketId).emit("webrtc:ice-candidate", {
            senderSocketId: socket.id,
            candidate,
          });
        }
      } else {
        socket.to(`live:${socket.data.liveId}`).emit("webrtc:ice-candidate", {
          senderSocketId: socket.id,
          candidate,
        });
      }
    });

    // Generic WebRTC signal route
    socket.on("live-room:signal", async (payload = {}) => {
      if (!socket.data?.verified) return;
      const { targetSocketId, data, sdp, candidate, type } = payload;
      const signalData = data || sdp || candidate || payload;
      if (typeof signalData === "string" && signalData.length > 65536) return;
      const safeType = typeof type === "string" ? type.slice(0, 50) : undefined;
      if (targetSocketId) {
        const isAllowed = await verifySignalingTarget(targetSocketId);
        if (isAllowed) {
          io.to(targetSocketId).emit("live-room:signal", {
            senderSocketId: socket.id,
            data: signalData,
            type: safeType,
          });
        }
      } else {
        socket.to(`live:${socket.data.liveId}`).emit("live-room:signal", {
          senderSocketId: socket.id,
          data: signalData,
          type: safeType,
        });
      }
    });

    // Workspace: Trainer pushes a question to the room (P0-02 RBAC strictly trainer)
    const handleQuestionPush = async (payload = {}) => {
      try {
        if (!socket.data?.verified || socket.data.role !== "trainer") {
          socket.emit("workspace:error", { message: "Forbidden: Only faculty trainers can push questions." });
          return;
        }

        const sessionCheck = await verifyActiveSessionAndRoom(socket, { checkRoomStatus: true });
        if (!sessionCheck.valid) return;

        const liveId = socket.data.liveId;
        const rawText = String(payload.questionText || payload.text || "").trim();

        // Enforce max bounds (5 KB)
        if (rawText.length > 5120) {
          socket.emit("workspace:error", { message: "Question text exceeds maximum allowed size (5 KB)." });
          return;
        }

        const text = rawText || "Live Interview Question";
        const difficulty = ["easy", "medium", "hard"].includes(payload.difficulty)
          ? payload.difficulty
          : "medium";

        const liveInterview = await LiveInterview.findById(liveId);
        if (!liveInterview) return;
        if (TERMINAL_ROOM_STATUSES.has(String(liveInterview.status || "").toLowerCase())) {
          socket.emit("workspace:error", { message: `Interview session is already ${liveInterview.status}.` });
          return;
        }

        // Ensure all existing questions have valid questionText
        if (Array.isArray(liveInterview.questions)) {
          liveInterview.questions.forEach((q) => {
            if (!q.questionText || !String(q.questionText).trim()) {
              q.questionText = (q.question || "Live Interview Discussion").trim();
            }
          });
        }

        const newQuestion = {
          questionText: text,
          difficulty,
          studentAnswer: "",
          submittedCode: "",
          codeLanguage: "javascript",
        };

        liveInterview.questions.push(newQuestion);
        await liveInterview.save();

        const activeIndex = liveInterview.questions.length - 1;
        io.to(`live:${liveId}`).emit("workspace:question-pushed", {
          questions: liveInterview.questions,
          activeQuestionIndex: activeIndex,
          latestQuestion: liveInterview.questions[activeIndex],
        });
      } catch (err) {
        console.error("workspace:question-push error:", err);
      }
    };

    socket.on("workspace:question-push", handleQuestionPush);
    socket.on("question:push", handleQuestionPush);

    // Workspace: Switch active question (strictly trainer and bounded by stored questions)
    socket.on("workspace:active-question", async ({ questionIndex } = {}) => {
      try {
        if (!socket.data?.verified) return;
        if (socket.data.role !== "trainer") {
          socket.emit("workspace:error", { message: "Forbidden: Only faculty trainers can switch active questions." });
          return;
        }
        const idx = Number(questionIndex);
        if (!Number.isInteger(idx) || idx < 0) {
          socket.emit("workspace:error", { message: "Invalid question index." });
          return;
        }

        const sessionCheck = await verifyActiveSessionAndRoom(socket, { checkRoomStatus: true });
        if (!sessionCheck.valid) return;

        // Validate index against actual loaded room's stored questions
        const liveInterview = sessionCheck.liveInterview || (await LiveInterview.findById(socket.data.liveId).select("questions"));
        const roomQuestionsCount = Array.isArray(liveInterview?.questions) ? liveInterview.questions.length : 0;

        if (roomQuestionsCount === 0 || idx >= roomQuestionsCount) {
          socket.emit("workspace:error", {
            message: `Question index out of bounds (requested ${idx}, available ${roomQuestionsCount}).`,
          });
          return;
        }

        io.to(`live:${socket.data.liveId}`).emit("workspace:active-question-switched", {
          questionIndex: idx,
        });
      } catch (err) {
        console.error("workspace:active-question error:", err);
      }
    });

    // Workspace: Real-time student answer update (P0-02 RBAC strictly student)
    const handleAnswerUpdate = createAnswerUpdateHandler(socket, io);

    socket.on("workspace:answer-update", handleAnswerUpdate);
    socket.on("workspace:answer-change", handleAnswerUpdate);
    socket.on("answer:update", handleAnswerUpdate);

    // Workspace: Synced Monaco Code Editor
    const handleCodeUpdate = async (payload = {}) => {
      try {
        if (!socket.data?.verified) return;

        const sessionCheck = await verifyActiveSessionAndRoom(socket, { checkRoomStatus: true });
        if (!sessionCheck.valid) return;

        const liveId = socket.data.liveId;
        const code = String(payload.code || "");

        // Enforce max bounds (50 KB)
        if (code.length > 51200) {
          socket.emit("workspace:error", { message: "Code buffer exceeds maximum allowed size (50 KB)." });
          return;
        }

        const language = String(payload.language || "javascript").trim().slice(0, 50);
        const roomKey = `live:${liveId}`;

        // Broadcast to other participant(s)
        socket.to(roomKey).emit("workspace:code-updated", {
          code,
          language,
        });

        // Debounced persistence to MongoDB (P2-07 & Issue 28)
        queueDbUpdate(`code:${liveId}`, async () => {
          await LiveInterview.updateOne(
            { _id: liveId },
            {
              $set: {
                "sharedCode.content": code,
                "sharedCode.language": language,
              },
            }
          );
        }, 600, liveId);
      } catch (err) {
        console.error("workspace:code-update error:", err);
      }
    };

    socket.on("workspace:code-update", handleCodeUpdate);
    socket.on("workspace:code-change", handleCodeUpdate);
    socket.on("code:change", handleCodeUpdate);

    // Workspace: Synced language change
    const handleLanguageChange = async (payload = {}) => {
      try {
        if (!socket.data?.verified) return;
        const sessionCheck = await verifyActiveSessionAndRoom(socket, { checkRoomStatus: true });
        if (!sessionCheck.valid) return;

        const liveId = socket.data.liveId;
        const language = String(payload.language || "javascript").trim().slice(0, 50);
        socket.to(`live:${liveId}`).emit("workspace:language-changed", { language });
        queueDbUpdate(`lang:${liveId}`, async () => {
          await LiveInterview.updateOne(
            { _id: liveId },
            { $set: { "sharedCode.language": language } }
          );
        }, 500, liveId);
      } catch (err) {
        console.error("workspace:language-change error:", err);
      }
    };

    socket.on("workspace:language-change", handleLanguageChange);

    // Workspace: Code execution output sharing
    socket.on("workspace:code-output", async ({ output, status } = {}) => {
      if (!socket.data?.verified) return;
      const sessionCheck = await verifyActiveSessionAndRoom(socket, { checkRoomStatus: true });
      if (!sessionCheck.valid) return;

      const liveId = socket.data.liveId;
      const safeOutput = typeof output === "string" ? output.slice(0, 51200) : JSON.stringify(output || {}).slice(0, 51200);
      const safeStatus = typeof status === "string" ? status.slice(0, 50) : undefined;

      io.to(`live:${liveId}`).emit("workspace:code-output", {
        output: safeOutput,
        status: safeStatus,
      });

      queueDbUpdate(`output:${liveId}`, async () => {
        await LiveInterview.updateOne(
          { _id: liveId },
          { $set: { "sharedCode.lastOutput": safeOutput } }
        );
      }, 500, liveId);
    });

    // Workspace: Session ended by trainer
    const handleSessionEnded = async ({ report } = {}) => {
      if (!socket.data?.verified || socket.data.role !== "trainer") return;
      const sessionCheck = await verifyActiveSessionAndRoom(socket, { checkRoomStatus: false });
      if (!sessionCheck.valid) return;

      io.to(`live:${socket.data.liveId}`).emit("workspace:session-ended", {
        liveId: socket.data.liveId,
        report,
      });
    };

    socket.on("workspace:session-ended", handleSessionEnded);
    socket.on("interview:complete", handleSessionEnded);

    // Workspace: Participant left the room / concluded session
    socket.on("workspace:peer-left", async ({ reason } = {}) => {
      if (!socket.data?.verified) return;
      const liveId = socket.data.liveId;
      const safeReason = String(reason || "ended").slice(0, 100);
      io.to(`live:${liveId}`).emit("workspace:peer-left", {
        liveId,
        leftByRole: socket.data.role,
        leftByName: socket.data.userName,
        reason: safeReason,
      });

      // Socket leaves the live room channel & presence updates
      socket.leave(`live:${liveId}`);
      await broadcastRoomPresence(liveId);
    });

    // Room leave event
    socket.on("room:leave", async () => {
      if (socket.data?.liveId) {
        const liveId = socket.data.liveId;
        socket.leave(`live:${liveId}`);
        await broadcastRoomPresence(liveId);
      }
    });

    // Disconnect handling
    socket.on("disconnect", async () => {
      if (socket.data?.liveId) {
        const liveId = socket.data.liveId;
        const roomKey = `live:${liveId}`;
        socket.to(roomKey).emit("user:left", {
          socketId: socket.id,
          role: socket.data.role,
          userName: socket.data.userName,
        });

        // Recalculate room presence for remaining active sockets
        try {
          const remainingSockets = await io.in(roomKey).fetchSockets();
          const participants = remainingSockets
            .filter((s) => s.id !== socket.id && s.data?.verified && String(s.data?.liveId) === String(liveId))
            .map((s) => ({
              userId: s.data.userId,
              name: s.data.userName,
              userName: s.data.userName,
              role: s.data.role,
              socketId: s.id,
            }));

          const presencePayload = {
            liveId,
            peerCount: participants.length,
            participants,
          };

          io.to(roomKey).emit("room:presence", presencePayload);
          io.to(roomKey).emit("room:participants", presencePayload);
        } catch (discErr) {
          console.error("Error broadcasting presence on disconnect:", discErr);
        }
      }
    });
  });

  return io;
};

export default initLiveRoomSocket;
