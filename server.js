const express = require("express");
const cors = require("cors");
const http = require("http");
const { Server } = require("socket.io");
const jwt = require("jsonwebtoken");
const mongoose = require("mongoose");
const path = require("path");
require("dotenv").config({ path: path.join(__dirname, ".env") });
require("dotenv").config();
console.log("[BREVO CONFIG]", {
  apiKeyConfigured: Boolean(process.env.BREVO_API_KEY),
  senderEmailConfigured: Boolean(process.env.BREVO_SENDER_EMAIL),
  senderNameConfigured: Boolean(process.env.BREVO_SENDER_NAME),
});
const connection = require("./config/db");
const authRoute = require("./routes/authRoute");
const mobileAuthRoute = require("./routes/mobileAuthRoute");
const userRoute = require("./routes/userRoute");
const productRouter = require("./routes/productRoute");
const messageRoute = require("./routes/messageRoute");
const callRoute = require("./routes/callRoute");
const statusRoute = require("./routes/statusRoute");
const aiRoute = require("./routes/aiRoute");
const groupRoute = require("./routes/groupRoute");
const blockRoute = require("./routes/blockRoute");
const wallpaperRoute = require("./routes/wallpaperRoute");
const CallModel = require("./model/callModel");
const GroupModel = require("./model/groupModel");
const MessageModel = require("./model/messageModel");
const UserModel = require("./model/userModel");
const {
  ChatSettingModel,
  getConversationKey,
} = require("./model/chatSettingModel");
const { getGroupRoomName } = require("./controllers/groupController");
const {
  formatLocation,
  formatMessagePayload,
} = require("./utils/messageFormatter");
const {
  deleteMessageAction,
  editMessageAction,
  openViewOnceMessageAction,
  pinMessageAction,
  reactMessageAction,
} = require("./services/messageActions");
const {
  checkBlockStatus,
  getBlockedPeerIdsSet,
} = require("./services/blockService");
const {
  sendMessagePushNotification,
  sendGroupMessagePushNotification,
} = require("./services/pushService");
const {
  getCachedUserProfile,
  registerPresenceHandlers,
  handlePresenceDisconnect,
} = require("./services/presenceService");
const {
  initiateCall,
  acceptCall,
  rejectCall,
  endCall,
  handleUserDisconnectCallCleanup,
  syncPendingIncomingCallOnConnect,
} = require("./services/callService");

const app = express();
const server = http.createServer(app);
const PORT = process.env.PORT || 3690;

// In-memory tracking of active socket connections per user ID
// Key: userId (string) -> Value: Set of active socket IDs (Set<string>)
const userSocketsMap = new Map();

// Helper to determine if a user currently has any active socket connection
const isUserOnline = (userId) => {
  const sockets = userSocketsMap.get(userId);
  return Boolean(sockets && sockets.size > 0);
};

// Make isUserOnline accessible to Express routes and controllers
app.set("isUserOnline", isUserOnline);

// Socket.IO server with CORS enabled and responsive ping timeouts for killed clients
const io = new Server(server, {
  pingInterval: 10000,
  pingTimeout: 5000,
  cors: {
    origin: "*",
    methods: ["GET", "POST"],
  },
});

// Expose Socket.IO instance to Express routes & controllers
app.set("io", io);

// Middlewares
app.use(cors());
app.use(express.json({ limit: "10mb" }));
app.use(
  "/uploads",
  (req, res, next) => {
    const mediaPath = req.originalUrl;
    res.on("finish", () => {
      console.log(
        `[MEDIA DOWNLOAD] ${res.statusCode} ${mediaPath} (${res.getHeader("content-length") || 0} bytes)`,
      );
    });
    next();
  },
  express.static(path.join(__dirname, "uploads")),
);

// Health check endpoints
app.get("/", (req, res) => {
  res.status(200).json({
    message: "TAVRA Backend API is running",
    status: "active",
  });
});

app.get("/health", (req, res) => {
  res.status(200).json({
    status: "ok",
    message: "Server is healthy",
    timestamp: new Date().toISOString(),
  });
});

// Authentication and Application Routes
app.use("/auth", authRoute);
app.use("/mobile-auth", mobileAuthRoute);
app.use("/user", userRoute);
app.use("/messages", messageRoute);
app.use("/message", messageRoute);
app.use("/calls", callRoute);
app.use("/call", callRoute);
app.use("/statuses", statusRoute);
app.use("/status", statusRoute);
app.use("/ai", aiRoute);
app.use("/groups", groupRoute);
app.use("/group", groupRoute);
app.use("/api/blocks", blockRoute);
app.use("/api/wallpapers", wallpaperRoute);
app.use("/wallpapers", wallpaperRoute);
app.use("/product", productRouter);

// JSON error handler (e.g. Multer upload errors)
app.use((err, _req, res, _next) => {
  console.error("[EXPRESS ERROR]", err?.message || err);
  return res.status(err?.status || 400).json({
    success: false,
    message: err?.message || "Unexpected server error",
  });
});

// -------------------------------------------------------------
// Socket.IO JWT Authentication Middleware
// -------------------------------------------------------------
// Verifies the user's JWT token during the Socket.IO handshake.
// We do not blindly trust any sender ID sent by the client.
io.use((socket, next) => {
  const token =
    socket.handshake.auth?.token || socket.handshake.headers?.authorization;

  if (!token) {
    console.warn(
      `[SOCKET AUTH] ⚠️ Connection rejected: No JWT token provided (Socket ID: ${socket.id})`,
    );
    return next(new Error("Authentication error: No token provided"));
  }

  try {
    const tokenPart = token.includes(" ") ? token.split(" ")[1] : token;
    const secret = process.env.JWT_SECRET || "arpit123";
    const decoded = jwt.verify(tokenPart, secret);

    if (!decoded || !decoded.userId) {
      console.warn(
        `[SOCKET AUTH] ⚠️ Connection rejected: Missing userId in token payload (Socket ID: ${socket.id})`,
      );
      return next(new Error("Authentication error: Invalid user token"));
    }

    // Attach verified user information to the socket
    socket.user = decoded;
    socket.userId = decoded.userId.toString();
    next();
  } catch (error) {
    console.warn(
      `[SOCKET AUTH] ⚠️ Connection rejected: ${error.message} (Socket ID: ${socket.id})`,
    );
    return next(new Error("Authentication error: Invalid or expired token"));
  }
});

// -------------------------------------------------------------
// Socket.IO Private Messaging Connection Event
// -------------------------------------------------------------
io.on("connection", (socket) => {
  const userId = socket.userId;
  const userName = socket.user?.name || "User";
  console.log(
    `[SOCKET] 👤 Connected: ${userName} (${userId}) [Socket ID: ${socket.id}]`,
  );

  // Each user joins their own private room immediately
  socket.join(userId);
  console.log(`[SOCKET] 🔒 User "${userId}" joined private room "${userId}"`);
  registerPresenceHandlers(io, socket);

  // Join all group rooms the user belongs to
  (async () => {
    try {
      const userGroups = await GroupModel.find(
        { "members.userId": userId },
        "_id",
      ).lean();
      for (const g of userGroups) {
        socket.join(getGroupRoomName(g._id));
      }
      if (userGroups.length > 0) {
        console.log(
          `[SOCKET] 👥 User "${userId}" joined ${userGroups.length} group room(s)`,
        );
      }
    } catch (err) {
      console.error(
        `[SOCKET] ❌ Failed to join group rooms for ${userId}:`,
        err.message,
      );
    }
  })();

  // Multi-connection tracking per authenticated user ID
  if (!userSocketsMap.has(userId)) {
    userSocketsMap.set(userId, new Set());
  }
  const userSockets = userSocketsMap.get(userId);
  const wasOffline = userSockets.size === 0;
  userSockets.add(socket.id);

  // Background updates for user online status and auto-delivering pending messages
  (async () => {
    if (wasOffline) {
      try {
        const updatedUser = await UserModel.findByIdAndUpdate(
          userId,
          { isOnline: true },
          { new: true, select: "showLastSeen" },
        );
        console.log(
          `[SOCKET STATUS] 🟢 User "${userName}" (${userId}) is now ONLINE`,
        );

        // Notify other connected users about online status change only if showLastSeen is enabled
        if (updatedUser?.showLastSeen !== false) {
          const blockedPeers = await getBlockedPeerIdsSet(userId);
          if (blockedPeers.size === 0) {
            io.emit("user_status_change", {
              userId: userId,
              isOnline: true,
              lastSeen: null,
            });
          } else {
            for (const [peerId] of userSocketsMap.entries()) {
              if (!blockedPeers.has(peerId)) {
                io.to(peerId).emit("user_status_change", {
                  userId: userId,
                  isOnline: true,
                  lastSeen: null,
                });
              }
            }
          }
        }
      } catch (err) {
        console.error(
          `[SOCKET STATUS] ❌ Failed to update online status for ${userId}:`,
          err.message,
        );
      }
    } else {
      console.log(
        `[SOCKET STATUS] ℹ️ User "${userName}" (${userId}) connected additional socket (Active count: ${userSockets.size})`,
      );
    }

    // Auto-deliver any pending direct messages sent to this user while offline (Requirement 4 & 6)
    try {
      const pendingUndelivered = await MessageModel.find({
        groupId: null,
        receiverId: userId,
        status: "sent",
      });

      if (pendingUndelivered.length > 0) {
        await MessageModel.updateMany(
          { receiverId: userId, status: "sent" },
          { $set: { status: "delivered" } },
        );
        console.log(
          `[SOCKET DB] 📦 Automatically marked ${pendingUndelivered.length} message(s) as "delivered" for newly connected user ${userId}`,
        );

        // Group by sender to notify each in their private room
        const senderGroup = new Map();
        for (const m of pendingUndelivered) {
          const sId = m.senderId.toString();
          if (!senderGroup.has(sId)) senderGroup.set(sId, []);
          senderGroup.get(sId).push(m._id.toString());
        }

        for (const [sId, msgIds] of senderGroup.entries()) {
          const senderSockets = io.sockets.adapter.rooms.get(sId)?.size || 0;
          io.to(sId).emit("messages_delivered", {
            senderId: sId,
            receiverId: userId,
            messageIds: msgIds,
            status: "delivered",
          });
          console.log(
            `[TICK] ✓✓ Emitted "messages_delivered" on reconnect: sender=${sId} (sockets=${senderSockets}), receiver=${userId}, count=${msgIds.length}`,
          );
        }
      }
    } catch (err) {
      console.error(
        "[SOCKET DB] ❌ Failed to update pending undelivered messages on connection:",
        err.message,
      );
    }

    // Re-emit any pending ringing incoming call to newly connected receiver socket
    try {
      await syncPendingIncomingCallOnConnect({ userId, socket, io });
    } catch (err) {
      console.error(
        "[CALL] ❌ Failed to sync pending incoming call on connection:",
        err.message,
      );
    }
  })();

  // Handle client request for a contact's current online/offline & last seen status
  socket.on("get_user_status", async (data) => {
    const targetUserId = data?.userId;
    if (!targetUserId || !mongoose.Types.ObjectId.isValid(targetUserId)) {
      return;
    }

    try {
      const user = await UserModel.findById(
        targetUserId,
        "isOnline lastSeen fullName userId avatarUrl about showLastSeen",
      );
      if (!user) return;

      const blockStatus = await checkBlockStatus(socket.userId, targetUserId);
      const showLastSeen =
        !blockStatus.isBlocked && user.showLastSeen !== false;
      const online = showLastSeen ? isUserOnline(targetUserId) : false;
      socket.emit("user_status", {
        userId: targetUserId,
        fullName: user.fullName || user.name,
        name: user.fullName || user.name,
        isOnline: online,
        lastSeen:
          showLastSeen && user.lastSeen ? user.lastSeen.toISOString() : null,
        avatarUrl: user.avatarUrl || null,
        about: user.about || "Hey there! I am using TAVRA.",
      });
    } catch (err) {
      console.error(
        `[SOCKET] ❌ Failed to fetch user status for ${targetUserId}:`,
        err.message,
      );
    }
  });

  const ALLOWED_LIVE_DURATIONS = new Set([15, 60, 480]);

  const validateCoordinateFields = (raw) => {
    const {
      latitude,
      longitude,
      address,
      accuracy,
      capturedAt,
      heading,
      speed,
    } = raw;
    if (
      typeof latitude !== "number" ||
      !Number.isFinite(latitude) ||
      latitude < -90 ||
      latitude > 90
    ) {
      return {
        valid: false,
        message: "Latitude must be a finite number between -90 and 90",
      };
    }

    if (
      typeof longitude !== "number" ||
      !Number.isFinite(longitude) ||
      longitude < -180 ||
      longitude > 180
    ) {
      return {
        valid: false,
        message: "Longitude must be a finite number between -180 and 180",
      };
    }

    let cleanAddress = null;
    if (address !== undefined && address !== null) {
      if (typeof address !== "string") {
        return { valid: false, message: "Location address must be a string" };
      }
      const trimmed = address.trim();
      cleanAddress = trimmed ? trimmed.slice(0, 500) : null;
    }

    let cleanAccuracy = null;
    if (accuracy !== undefined && accuracy !== null) {
      if (
        typeof accuracy !== "number" ||
        !Number.isFinite(accuracy) ||
        accuracy < 0
      ) {
        return {
          valid: false,
          message: "Location accuracy must be a non-negative finite number",
        };
      }
      cleanAccuracy = accuracy;
    }

    let cleanHeading = null;
    if (heading !== undefined && heading !== null) {
      if (
        typeof heading !== "number" ||
        !Number.isFinite(heading) ||
        heading < 0 ||
        heading > 360
      ) {
        return {
          valid: false,
          message: "Location heading must be between 0 and 360",
        };
      }
      cleanHeading = heading;
    }

    let cleanSpeed = null;
    if (speed !== undefined && speed !== null) {
      if (typeof speed !== "number" || !Number.isFinite(speed) || speed < 0) {
        return {
          valid: false,
          message: "Location speed must be a non-negative finite number",
        };
      }
      cleanSpeed = speed;
    }

    let cleanCapturedAt = new Date();
    if (capturedAt !== undefined && capturedAt !== null && capturedAt !== "") {
      const parsedDate = new Date(capturedAt);
      if (Number.isNaN(parsedDate.getTime())) {
        return { valid: false, message: "Invalid location capture timestamp" };
      }
      cleanCapturedAt = parsedDate;
    }

    return {
      valid: true,
      value: {
        latitude,
        longitude,
        address: cleanAddress,
        accuracy: cleanAccuracy,
        heading: cleanHeading,
        speed: cleanSpeed,
        capturedAt: cleanCapturedAt,
      },
    };
  };

  const validateLocationPayload = (rawLocation) => {
    if (!rawLocation || typeof rawLocation !== "object") {
      return { valid: false, message: "Location coordinates are required" };
    }

    const coordsRes = validateCoordinateFields(rawLocation);
    if (!coordsRes.valid) return coordsRes;

    const isLive = Boolean(rawLocation.isLive);
    let durationMinutes = null;
    let expiresAt = null;
    let cleanComment = null;

    if (rawLocation.comment !== undefined && rawLocation.comment !== null) {
      if (typeof rawLocation.comment !== "string") {
        return { valid: false, message: "Location comment must be a string" };
      }
      const trimmedComment = rawLocation.comment.trim();
      cleanComment = trimmedComment ? trimmedComment.slice(0, 140) : null;
    }

    if (isLive) {
      const parsedDuration = Number(rawLocation.durationMinutes);
      if (!ALLOWED_LIVE_DURATIONS.has(parsedDuration)) {
        return {
          valid: false,
          message: "Live location durationMinutes must be 15, 60, or 480",
        };
      }
      durationMinutes = parsedDuration;
      expiresAt = new Date(Date.now() + durationMinutes * 60 * 1000);
    }

    return {
      valid: true,
      value: {
        ...coordsRes.value,
        isLive,
        durationMinutes,
        expiresAt,
        stoppedAt: null,
        isStopped: false,
        lastUpdatedAt: isLive ? coordsRes.value.capturedAt : null,
        comment: isLive ? cleanComment : null,
      },
    };
  };

  // Handle incoming private message with MongoDB persistence
  socket.on("send_message", async (messageData) => {
    console.log(`[SOCKET] 📨 Incoming message from ${userId}:`, {
      messageType: messageData?.messageType || "text",
      receiverId: messageData?.receiverId || messageData?.recipientId,
      mediaUrl: messageData?.mediaUrl || null,
      fileName: messageData?.fileName || null,
      fileSize: messageData?.fileSize ?? null,
      mimeType: messageData?.mimeType || null,
      hasLocation: Boolean(messageData?.location),
      clientTempId:
        messageData?.clientTempId || messageData?.id || messageData?._id,
    });

    const allowedTypes = new Set([
      "text",
      "image",
      "file",
      "audio",
      "video_note",
      "location",
    ]);
    const mediaRequiredTypes = new Set([
      "image",
      "file",
      "audio",
      "video_note",
    ]);
    const messageType = allowedTypes.has(messageData?.messageType)
      ? messageData.messageType
      : "text";
    const text = messageData?.text ? String(messageData.text).trim() : "";
    const mediaUrl = messageData?.mediaUrl
      ? String(messageData.mediaUrl).trim()
      : null;
    const isVideoPayload =
      messageType === "file" &&
      ((typeof messageData?.mimeType === "string" &&
        messageData.mimeType.toLowerCase().startsWith("video/")) ||
        (typeof messageData?.fileName === "string" &&
          /\.(mp4|mov|m4v|webm|mkv|avi)$/i.test(messageData.fileName)));
    const isViewOnce =
      Boolean(messageData?.isViewOnce) &&
      (messageType === "image" || isVideoPayload);
    const groupId = messageData?.groupId
      ? String(messageData.groupId).trim()
      : null;
    const receiverId = messageData?.receiverId || messageData?.recipientId;
    const rawClientTempId =
      messageData?.clientTempId || messageData?.id || messageData?._id;
    const clientTempId =
      typeof rawClientTempId === "string" && rawClientTempId.trim()
        ? rawClientTempId.trim().slice(0, 120)
        : rawClientTempId
          ? String(rawClientTempId).slice(0, 120)
          : null;

    // 1. Validate required fields
    if (messageType === "text" && !text) {
      console.warn(
        `[SOCKET] ⚠️ Message rejected from ${userId}: text is empty`,
      );
      socket.emit("message_error", {
        message: "Message text cannot be empty",
        clientTempId,
      });
      return;
    }

    if (mediaRequiredTypes.has(messageType) && !mediaUrl) {
      console.warn(
        `[SOCKET] ⚠️ Media message rejected from ${userId}: mediaUrl is missing`,
      );
      socket.emit("message_error", {
        message: "Media URL is required for media messages",
        clientTempId,
      });
      return;
    }

    let validatedLocation = null;
    if (messageType === "location") {
      const locationValidation = validateLocationPayload(messageData?.location);
      if (!locationValidation.valid) {
        console.warn(
          `[SOCKET] ⚠️ Location message rejected from ${userId}: ${locationValidation.message}`,
        );
        socket.emit("message_error", {
          message: locationValidation.message,
          clientTempId,
        });
        return;
      }
      validatedLocation = locationValidation.value;
    }

    if (!groupId && !receiverId) {
      console.warn(
        `[SOCKET] ⚠️ Message rejected from ${userId}: Missing receiverId or groupId`,
      );
      socket.emit("message_error", {
        message: "receiverId or groupId is required",
        clientTempId,
      });
      return;
    }

    // Validate ID format
    if (!mongoose.Types.ObjectId.isValid(socket.userId)) {
      socket.emit("message_error", {
        message: "Invalid sender ID format",
        clientTempId,
      });
      return;
    }
    if (groupId && !mongoose.Types.ObjectId.isValid(groupId)) {
      socket.emit("message_error", {
        message: "Invalid group ID format",
        clientTempId,
      });
      return;
    }
    if (!groupId && !mongoose.Types.ObjectId.isValid(receiverId)) {
      console.warn(
        `[SOCKET] ⚠️ Message rejected: Invalid ObjectId format (sender: ${socket.userId}, receiver: ${receiverId})`,
      );
      socket.emit("message_error", {
        message: "Invalid user ID format",
        clientTempId,
      });
      return;
    }

    let replyToPayload = null;
    if (
      messageData?.replyTo?.messageId &&
      mongoose.Types.ObjectId.isValid(messageData.replyTo.messageId)
    ) {
      replyToPayload = {
        messageId: messageData.replyTo.messageId,
        senderId: mongoose.Types.ObjectId.isValid(messageData.replyTo.senderId)
          ? messageData.replyTo.senderId
          : undefined,
        senderName: messageData.replyTo.senderName
          ? String(messageData.replyTo.senderName).slice(0, 120)
          : "",
        text: messageData.replyTo.text
          ? String(messageData.replyTo.text).slice(0, 500)
          : "",
        messageType: allowedTypes.has(messageData.replyTo.messageType)
          ? messageData.replyTo.messageType
          : "text",
      };
    }

    const cleanWaveform = Array.isArray(messageData?.waveform)
      ? messageData.waveform
          .slice(0, 60)
          .map((v) => Math.max(0.05, Math.min(1, Number(v) || 0.1)))
      : undefined;

    try {
      // Idempotency check: avoid duplicate DB writes when the same clientTempId is retried
      if (clientTempId) {
        const existingMessage = await MessageModel.findOne({
          senderId: socket.userId,
          clientTempId,
        }).lean();
        if (existingMessage) {
          const existingPayload = formatMessagePayload(existingMessage, {
            clientTempId,
          });
          socket.emit("message_sent", existingPayload);
          return;
        }
      }

      // Group message branch
      if (groupId) {
        const group = await GroupModel.findById(groupId).lean();
        if (!group) {
          socket.emit("message_error", {
            message: "Group not found",
            clientTempId,
          });
          return;
        }
        const memberEntry = (group.members || []).find(
          (m) => String(m.userId) === String(socket.userId),
        );
        if (!memberEntry) {
          socket.emit("message_error", {
            message: "You are not a member of this group",
            clientTempId,
          });
          return;
        }
        if (group.onlyAdminsCanSend && memberEntry.role !== "admin") {
          socket.emit("message_error", {
            message: "Only group admins can send messages in this group",
            clientTempId,
          });
          return;
        }

        const now = messageData?.createdAt
          ? new Date(messageData.createdAt)
          : new Date();
        const groupDisappearingDuration =
          Number(group.disappearingDuration) || 0;
        const groupExpiresAt =
          groupDisappearingDuration > 0
            ? new Date(now.getTime() + groupDisappearingDuration * 1000)
            : null;
        const newGroupMsg = new MessageModel({
          senderId: socket.userId,
          receiverId: null,
          groupId,
          text: isViewOnce ? "" : text,
          messageType,
          clientTempId,
          mediaUrl,
          fileName: messageData?.fileName
            ? String(messageData.fileName).slice(0, 255)
            : null,
          fileSize:
            typeof messageData?.fileSize === "number"
              ? messageData.fileSize
              : null,
          mimeType: messageData?.mimeType
            ? String(messageData.mimeType).slice(0, 120)
            : null,
          audioDuration:
            typeof messageData?.audioDuration === "number"
              ? messageData.audioDuration
              : null,
          videoDuration:
            typeof messageData?.videoDuration === "number"
              ? messageData.videoDuration
              : null,
          waveform: cleanWaveform,
          location: validatedLocation,
          replyTo: replyToPayload,
          isForwarded: isViewOnce ? false : Boolean(messageData?.isForwarded),
          isViewOnce,
          disappearingDuration: groupDisappearingDuration,
          expiresAt: groupExpiresAt,
          status: "sent",
          seenBy: [{ userId: socket.userId, at: now }],
          createdAt: now,
        });

        const savedGroupMsg = await newGroupMsg.save();
        await GroupModel.updateOne(
          { _id: groupId },
          { $set: { lastMessageAt: savedGroupMsg.createdAt } },
        );

        const senderProfile = await UserModel.findById(
          socket.userId,
          "fullName name userId email avatarUrl about",
        ).lean();

        const senderGroupPayload = formatMessagePayload(savedGroupMsg, {
          clientTempId: clientTempId ? String(clientTempId) : undefined,
          viewerUserId: socket.userId,
          senderName:
            senderProfile?.fullName || senderProfile?.name || "Member",
          senderAvatar: senderProfile?.avatarUrl || null,
          senderHandle: senderProfile?.userId || "",
          groupName: group.name,
          groupAvatar: group.avatarUrl || null,
        });

        const groupPayload = formatMessagePayload(savedGroupMsg, {
          clientTempId: clientTempId ? String(clientTempId) : undefined,
          senderName:
            senderProfile?.fullName || senderProfile?.name || "Member",
          senderAvatar: senderProfile?.avatarUrl || null,
          senderHandle: senderProfile?.userId || "",
          groupName: group.name,
          groupAvatar: group.avatarUrl || null,
        });

        socket.emit("message_sent", senderGroupPayload);
        socket
          .to(getGroupRoomName(groupId))
          .emit("receive_message", groupPayload);

        // Push notifications for offline or stale-socket group members
        const recipientIds = (group.members || [])
          .map((m) => String(m.userId))
          .filter((uid) => uid !== String(socket.userId));

        for (const memberUid of recipientIds) {
          const memberRoomSize =
            io.sockets.adapter.rooms.get(memberUid)?.size || 0;
          if (memberRoomSize === 0) {
            sendGroupMessagePushNotification({
              senderId: socket.userId,
              receiverId: memberUid,
              group,
              messagePayload: groupPayload,
              savedMessage: savedGroupMsg,
              sender: senderProfile,
            }).catch(() => {});
          } else {
            const fallbackTimer = setTimeout(async () => {
              try {
                const latest = await MessageModel.findById(
                  savedGroupMsg._id,
                  "deliveredTo",
                ).lean();
                const hasDelivered = Boolean(
                  latest?.deliveredTo?.some(
                    (d) => String(d.userId) === memberUid,
                  ),
                );
                if (!hasDelivered) {
                  await sendGroupMessagePushNotification({
                    senderId: socket.userId,
                    receiverId: memberUid,
                    group,
                    messagePayload: groupPayload,
                    savedMessage: savedGroupMsg,
                    sender: senderProfile,
                  });
                }
              } catch {
                // Ignore push fallback errors
              }
            }, 2500);
            if (typeof fallbackTimer.unref === "function") {
              fallbackTimer.unref();
            }
          }
        }
        return;
      }

      // Verify direct chat receiver exists before persisting
      const receiverExists = await UserModel.exists({ _id: receiverId });
      if (!receiverExists) {
        socket.emit("message_error", {
          message: "Receiver not found",
          clientTempId,
        });
        return;
      }

      // Enforce Block Check in both directions (prevents text, image, video, file, audio, location)
      const blockStatus = await checkBlockStatus(socket.userId, receiverId);
      if (blockStatus.isBlocked) {
        console.warn(
          `[SOCKET BLOCK] 🚫 Blocked message from ${socket.userId} to ${receiverId} (type=${messageType}, blockedByMe=${blockStatus.blockedByMe})`,
        );
        socket.emit("message_error", {
          message: blockStatus.blockedByMe
            ? "You have blocked this contact. Unblock to send messages."
            : "You cannot send messages to this contact.",
          code: "USER_BLOCKED",
          reason: "blocked",
          receiverId: String(receiverId),
          clientTempId,
        });
        return;
      }

      // 2. Save direct message to MongoDB with status "sent"
      const createdAt = messageData?.createdAt
        ? new Date(messageData.createdAt)
        : new Date();
      const conversationKey = getConversationKey(socket.userId, receiverId);
      const chatSetting = conversationKey
        ? await ChatSettingModel.findOne(
            { conversationKey },
            "disappearingDuration",
          ).lean()
        : null;
      const directDisappearingDuration =
        Number(chatSetting?.disappearingDuration) || 0;
      const directExpiresAt =
        directDisappearingDuration > 0
          ? new Date(createdAt.getTime() + directDisappearingDuration * 1000)
          : null;

      const newMessage = new MessageModel({
        senderId: socket.userId,
        receiverId: receiverId,
        text: isViewOnce ? "" : text,
        messageType,
        clientTempId,
        mediaUrl,
        fileName: messageData?.fileName
          ? String(messageData.fileName).slice(0, 255)
          : null,
        fileSize:
          typeof messageData?.fileSize === "number"
            ? messageData.fileSize
            : null,
        mimeType: messageData?.mimeType
          ? String(messageData.mimeType).slice(0, 120)
          : null,
        audioDuration:
          typeof messageData?.audioDuration === "number"
            ? messageData.audioDuration
            : null,
        videoDuration:
          typeof messageData?.videoDuration === "number"
            ? messageData.videoDuration
            : null,
        waveform: cleanWaveform,
        location: validatedLocation,
        replyTo: replyToPayload,
        isForwarded: isViewOnce ? false : Boolean(messageData?.isForwarded),
        isViewOnce,
        disappearingDuration: directDisappearingDuration,
        expiresAt: directExpiresAt,
        status: "sent",
        createdAt,
      });

      const savedMessage = await newMessage.save();
      console.log(
        `[TICK] ✓ Message saved status="sent": id=${savedMessage._id}, clientTempId=${clientTempId || "none"}, sender=${socket.userId}, receiver=${receiverId}`,
      );

      // 3. Prepare payload for real-time delivery
      const senderMessagePayload = formatMessagePayload(savedMessage, {
        clientTempId: clientTempId ? String(clientTempId) : undefined,
        viewerUserId: socket.userId,
      });
      const messagePayload = formatMessagePayload(savedMessage, {
        clientTempId: clientTempId ? String(clientTempId) : undefined,
      });

      // Confirm to sender that message is saved with DB ID and status "sent"
      socket.emit("message_sent", senderMessagePayload);

      // 4. Deliver ONLY to receiver's private room after successful save (also sync other sender devices)
      let senderProfile = null;
      if (messagePayload.receiverId !== socket.userId) {
        senderProfile = await UserModel.findById(
          socket.userId,
          "fullName userId email avatarUrl about",
        ).lean();

        if (senderProfile) {
          messagePayload.senderName = senderProfile.fullName || "New Message";
          messagePayload.senderEmail = senderProfile.email || "";
          messagePayload.senderAvatar = senderProfile.avatarUrl || "";
          messagePayload.senderAbout = senderProfile.about || "";
          messagePayload.senderHandle = senderProfile.userId || "";
        }

        const receiverSocketCount =
          io.sockets.adapter.rooms.get(messagePayload.receiverId)?.size || 0;
        io.to(messagePayload.receiverId).emit(
          "receive_message",
          messagePayload,
        );
        console.log(
          `[MEDIA DELIVERY] Emitted message=${messagePayload._id} type=${messagePayload.messageType} receiver=${messagePayload.receiverId} receiverSockets=${receiverSocketCount} mediaUrl=${messagePayload.mediaUrl || "none"} fileName=${messagePayload.fileName || "none"} mimeType=${messagePayload.mimeType || "none"}`,
        );
      }

      // Log delivery status & send push notification if receiver is offline/backgrounded
      const receiverRoom = io.sockets.adapter.rooms.get(
        messagePayload.receiverId,
      );
      const activeCount = receiverRoom ? receiverRoom.size : 0;
      if (activeCount > 0) {
        console.log(
          `[SOCKET] ✉️ Delivered to room "${messagePayload.receiverId}" (${activeCount} active socket(s))`,
        );
        // Fallback for killed/backgrounded apps whose TCP socket has not yet timed out:
        // if receiver does not acknowledge delivery within 2.5s, dispatch remote push.
        if (messagePayload.receiverId !== socket.userId) {
          const fallbackTimer = setTimeout(async () => {
            try {
              const latest = await MessageModel.findById(savedMessage._id)
                .select("status")
                .lean();
              if (latest && latest.status === "sent") {
                console.log(
                  `[PUSH] ⏱️ Message ${savedMessage._id} still "sent" after 2500ms (stale/killed socket suspected for receiver=${messagePayload.receiverId}); dispatching push fallback`,
                );
                await sendMessagePushNotification({
                  senderId: socket.userId,
                  receiverId: messagePayload.receiverId,
                  messagePayload,
                  savedMessage,
                  sender: senderProfile,
                });
              }
            } catch (fallbackErr) {
              console.error(
                `[PUSH] ❌ Undelivered fallback check failed for message ${savedMessage._id}:`,
                fallbackErr.message,
              );
            }
          }, 2500);
          if (typeof fallbackTimer.unref === "function") {
            fallbackTimer.unref();
          }
        }
      } else {
        console.log(
          `[SOCKET] ℹ️ Receiver "${messagePayload.receiverId}" is offline; message saved safely in MongoDB as "sent"`,
        );
        if (messagePayload.receiverId !== socket.userId) {
          sendMessagePushNotification({
            senderId: socket.userId,
            receiverId: messagePayload.receiverId,
            messagePayload,
            savedMessage,
            sender: senderProfile,
          }).catch((pushErr) => {
            console.error(
              "[PUSH] ❌ Offline message push failed:",
              pushErr?.message || pushErr,
            );
          });
        }
      }
    } catch (dbError) {
      // 5. Handle database errors properly: do NOT deliver message if MongoDB saving fails
      console.error(
        `[SOCKET DB] ❌ Failed to save message to MongoDB:`,
        dbError.message,
      );
      socket.emit("message_error", {
        message: "Failed to save message to database",
        error: dbError.message,
        clientTempId,
      });
    }
  });

  // Helper to broadcast a live location event to all conversation participants
  const emitLiveLocationEvent = (eventName, msgDoc) => {
    const senderStr = msgDoc.senderId ? msgDoc.senderId.toString() : "";
    const receiverStr = msgDoc.receiverId ? msgDoc.receiverId.toString() : "";
    const groupStr = msgDoc.groupId ? msgDoc.groupId.toString() : null;
    const payload = {
      messageId: msgDoc._id.toString(),
      senderId: senderStr,
      receiverId: receiverStr,
      groupId: groupStr,
      location: formatLocation(msgDoc.location),
    };

    if (groupStr) {
      io.to(getGroupRoomName(groupStr)).emit(eventName, payload);
      io.to(senderStr).emit(eventName, payload);
    } else {
      io.to(senderStr).emit(eventName, payload);
      if (receiverStr && receiverStr !== senderStr) {
        io.to(receiverStr).emit(eventName, payload);
      }
    }
  };

  // Handle real-time coordinate updates for an active live location message
  socket.on("live_location:update", async (data) => {
    const messageId = data?.messageId;
    if (!messageId || !mongoose.Types.ObjectId.isValid(messageId)) {
      return;
    }

    const coordsRes = validateCoordinateFields(data || {});
    if (!coordsRes.valid) {
      socket.emit("message_error", { message: coordsRes.message });
      return;
    }

    try {
      const msg = await MessageModel.findById(messageId);
      if (
        !msg ||
        msg.isDeletedForEveryone ||
        msg.messageType !== "location" ||
        !msg.location?.isLive
      ) {
        return;
      }

      if (String(msg.senderId) !== String(socket.userId)) {
        socket.emit("message_error", {
          message: "Not authorized to update this live location",
        });
        return;
      }

      if (!msg.groupId && msg.receiverId) {
        const locBlock = await checkBlockStatus(socket.userId, msg.receiverId);
        if (locBlock.isBlocked) {
          return;
        }
      }

      if (msg.location.isStopped) {
        emitLiveLocationEvent("live_location:stopped", msg);
        return;
      }

      const now = new Date();
      if (
        msg.location.expiresAt &&
        new Date(msg.location.expiresAt).getTime() <= now.getTime()
      ) {
        msg.location.isStopped = true;
        msg.location.stoppedAt = msg.location.expiresAt;
        await msg.save();
        emitLiveLocationEvent("live_location:stopped", msg);
        return;
      }

      msg.location.latitude = coordsRes.value.latitude;
      msg.location.longitude = coordsRes.value.longitude;
      msg.location.accuracy = coordsRes.value.accuracy;
      msg.location.heading = coordsRes.value.heading;
      msg.location.speed = coordsRes.value.speed;
      if (coordsRes.value.address) {
        msg.location.address = coordsRes.value.address;
      }
      msg.location.capturedAt = coordsRes.value.capturedAt;
      msg.location.lastUpdatedAt = now;

      await msg.save();
      emitLiveLocationEvent("live_location:updated", msg);
    } catch (err) {
      console.error(
        "[SOCKET DB] ❌ Error updating live location:",
        err.message,
      );
    }
  });

  // Handle manual stop of an active live location message
  socket.on("live_location:stop", async (data) => {
    const messageId = data?.messageId;
    if (!messageId || !mongoose.Types.ObjectId.isValid(messageId)) {
      return;
    }

    try {
      const msg = await MessageModel.findById(messageId);
      if (
        !msg ||
        msg.isDeletedForEveryone ||
        msg.messageType !== "location" ||
        !msg.location?.isLive
      ) {
        return;
      }

      if (String(msg.senderId) !== String(socket.userId)) {
        socket.emit("message_error", {
          message: "Not authorized to stop this live location",
        });
        return;
      }

      if (!msg.location.isStopped) {
        msg.location.isStopped = true;
        msg.location.stoppedAt = new Date();
        await msg.save();
      }

      emitLiveLocationEvent("live_location:stopped", msg);
    } catch (err) {
      console.error(
        "[SOCKET DB] ❌ Error stopping live location:",
        err.message,
      );
      socket.emit("message_error", { message: "Failed to stop live location" });
    }
  });

  // Handle message deletion ("for_me" or "for_everyone")
  socket.on("delete_message", async (data) => {
    try {
      const result = await deleteMessageAction({
        messageId: data?.messageId,
        userId: socket.userId,
        deleteType: data?.deleteType || "for_me",
        io,
      });

      if (!result.success) {
        socket.emit("message_error", { message: result.message });
      }
    } catch (err) {
      console.error("[SOCKET DB] ❌ Error deleting message:", err.message);
      socket.emit("message_error", {
        message: "Failed to delete message",
        error: err.message,
      });
    }
  });

  // Handle text message editing within 15 minutes
  socket.on("edit_message", async (data) => {
    try {
      const result = await editMessageAction({
        messageId: data?.messageId,
        userId: socket.userId,
        text: data?.text,
        io,
      });

      if (!result.success) {
        socket.emit("message_error", { message: result.message });
      }
    } catch (err) {
      console.error("[SOCKET DB] ❌ Error editing message:", err.message);
      socket.emit("message_error", {
        message: "Failed to edit message",
        error: err.message,
      });
    }
  });

  // Handle view-once media opening (expires after 1 view)
  socket.on("view_once_open", async (data, ack) => {
    try {
      const result = await openViewOnceMessageAction({
        messageId: data?.messageId,
        userId: socket.userId,
        io,
      });

      if (!result.success) {
        socket.emit("message_error", { message: result.message });
      }
      if (typeof ack === "function") {
        ack(result);
      }
    } catch (err) {
      console.error(
        "[SOCKET DB] ❌ Error opening view-once media:",
        err.message,
      );
      const errPayload = {
        success: false,
        message: "Failed to open view-once media",
        error: err.message,
      };
      socket.emit("message_error", errPayload);
      if (typeof ack === "function") {
        ack(errPayload);
      }
    }
  });

  // Handle emoji reaction toggle/update on a message
  socket.on("react_message", async (data) => {
    try {
      const result = await reactMessageAction({
        messageId: data?.messageId,
        userId: socket.userId,
        emoji: data?.emoji,
        io,
      });

      if (!result.success) {
        socket.emit("message_error", { message: result.message });
      }
    } catch (err) {
      console.error("[SOCKET DB] ❌ Error reacting to message:", err.message);
      socket.emit("message_error", {
        message: "Failed to update reaction",
        error: err.message,
      });
    }
  });

  // Handle pinning or unpinning a message inside a chat or group
  socket.on("pin_message", async (data, ack) => {
    try {
      const result = await pinMessageAction({
        messageId: data?.messageId,
        userId: socket.userId,
        pin: typeof data?.pin === "boolean" ? data.pin : undefined,
        io,
      });

      if (!result.success) {
        socket.emit("message_error", { message: result.message });
      }
      if (typeof ack === "function") {
        ack(result);
      }
    } catch (err) {
      console.error("[SOCKET DB] ❌ Error pinning message:", err.message);
      const errPayload = {
        success: false,
        message: "Failed to update pinned message",
        error: err.message,
      };
      socket.emit("message_error", errPayload);
      if (typeof ack === "function") {
        ack(errPayload);
      }
    }
  });

  // Handle message delivery acknowledgement from receiver (Requirement 4 & 6)
  socket.on("message_delivered", async (data) => {
    const messageId = data?.messageId;
    if (!messageId || !mongoose.Types.ObjectId.isValid(messageId)) return;

    try {
      const message = await MessageModel.findById(messageId);
      if (!message) return;

      if (message.groupId) {
        const isMember = await GroupModel.exists({
          _id: message.groupId,
          "members.userId": socket.userId,
        });
        if (!isMember) return;

        const alreadyDelivered = (message.deliveredTo || []).some(
          (d) => String(d.userId) === String(socket.userId),
        );
        if (!alreadyDelivered) {
          await MessageModel.updateOne(
            { _id: message._id, "deliveredTo.userId": { $ne: socket.userId } },
            {
              $push: { deliveredTo: { userId: socket.userId, at: new Date() } },
            },
          );
        }

        if (
          message.status === "sent" &&
          String(message.senderId) !== String(socket.userId)
        ) {
          await MessageModel.updateOne(
            { _id: message._id, status: "sent" },
            { $set: { status: "delivered" } },
          );
          io.to(message.senderId.toString()).emit("message_status_update", {
            messageId: message._id.toString(),
            status: "delivered",
            senderId: message.senderId.toString(),
            groupId: message.groupId.toString(),
          });
        }
        return;
      }

      // Security Check (Requirement 10 & 11): Only genuine receiver can acknowledge delivery
      if (String(message.receiverId) !== String(socket.userId)) return;

      // Only transition forward from "sent" to "delivered"
      if (message.status === "sent") {
        message.status = "delivered";
        await message.save();
        const senderIdStr = message.senderId.toString();
        const senderSockets =
          io.sockets.adapter.rooms.get(senderIdStr)?.size || 0;
        console.log(
          `[TICK] ✓✓ Message ${messageId} marked "delivered" (sender=${senderIdStr}, receiver=${socket.userId}, senderSockets=${senderSockets})`,
        );

        // Notify sender in their private room (Requirement 7)
        io.to(senderIdStr).emit("message_status_update", {
          messageId: message._id.toString(),
          status: "delivered",
          senderId: senderIdStr,
          receiverId: message.receiverId.toString(),
        });
      } else {
        console.log(
          `[TICK] ℹ️ Ignored "message_delivered" for ${messageId}: already status="${message.status}"`,
        );
      }
    } catch (err) {
      console.error(
        "[SOCKET DB] ❌ Error marking message delivered:",
        err.message,
      );
    }
  });

  // Handle group messages marked as seen by a group member
  socket.on("mark_group_messages_seen", async (data) => {
    const groupId = data?.groupId;
    const specificMessageId = data?.messageId;
    if (!groupId || !mongoose.Types.ObjectId.isValid(groupId)) return;

    try {
      const group = await GroupModel.findById(groupId, "members").lean();
      if (
        !group ||
        !group.members.some((m) => String(m.userId) === String(socket.userId))
      ) {
        return;
      }

      const currentObjId = new mongoose.Types.ObjectId(socket.userId);
      const query = {
        groupId,
        senderId: { $ne: currentObjId },
        "seenBy.userId": { $ne: currentObjId },
      };
      if (
        specificMessageId &&
        mongoose.Types.ObjectId.isValid(specificMessageId)
      ) {
        query._id = specificMessageId;
      }

      const unreadDocs = await MessageModel.find(
        query,
        "_id senderId seenBy",
      ).lean();
      if (unreadDocs.length === 0) return;

      const now = new Date();
      const unreadIds = unreadDocs.map((d) => d._id);
      await Promise.all([
        MessageModel.updateMany(
          { _id: { $in: unreadIds }, "seenBy.userId": { $ne: currentObjId } },
          { $push: { seenBy: { userId: currentObjId, at: now } } },
        ),
        MessageModel.updateMany(
          {
            _id: { $in: unreadIds },
            "deliveredTo.userId": { $ne: currentObjId },
          },
          { $push: { deliveredTo: { userId: currentObjId, at: now } } },
        ),
      ]);

      const totalMembers = group.members.length;
      const fullySeenDocs = unreadDocs.filter((doc) => {
        const seenSet = new Set(
          (doc.seenBy || []).map((s) => String(s.userId)),
        );
        seenSet.add(String(socket.userId));
        return seenSet.size >= Math.max(1, totalMembers - 1);
      });

      if (fullySeenDocs.length > 0) {
        await MessageModel.updateMany(
          { _id: { $in: fullySeenDocs.map((d) => d._id) } },
          { $set: { status: "seen" } },
        );

        const bySender = new Map();
        for (const doc of fullySeenDocs) {
          const sId = doc.senderId.toString();
          if (!bySender.has(sId)) bySender.set(sId, []);
          bySender.get(sId).push(doc._id.toString());
        }
        for (const [sId, msgIds] of bySender.entries()) {
          io.to(sId).emit("messages_seen", {
            byUserId: socket.userId,
            senderId: sId,
            groupId: String(groupId),
            messageIds: msgIds,
            status: "seen",
          });
        }
      }

      io.to(getGroupRoomName(groupId)).emit("group_messages_seen", {
        groupId: String(groupId),
        byUserId: socket.userId,
        messageIds: unreadIds.map((id) => id.toString()),
        fullySeenIds: fullySeenDocs.map((d) => d._id.toString()),
      });
    } catch (err) {
      console.error(
        "[SOCKET DB] ❌ Error marking group messages seen:",
        err.message,
      );
    }
  });

  // Handle messages marked as seen when receiver views conversation (Requirement 5, 6 & 7)
  socket.on("mark_messages_seen", async (data) => {
    const contactId = data?.contactId;
    const specificMessageId = data?.messageId;

    try {
      // Security Check (Requirement 10 & 11): Authenticated user is the receiver
      const query = {
        receiverId: socket.userId,
        status: { $ne: "seen" },
      };

      if (
        specificMessageId &&
        mongoose.Types.ObjectId.isValid(specificMessageId)
      ) {
        query._id = specificMessageId;
      } else if (contactId && mongoose.Types.ObjectId.isValid(contactId)) {
        query.senderId = contactId;
      } else {
        return;
      }

      const unreadMessages = await MessageModel.find(query);
      if (unreadMessages.length === 0) {
        console.log(
          `[TICK] ℹ️ mark_messages_seen: no unread messages for receiver=${socket.userId}, contact=${contactId || "n/a"}`,
        );
        return;
      }

      const messageIds = unreadMessages.map((m) => m._id.toString());
      const senderIds = [
        ...new Set(unreadMessages.map((m) => m.senderId.toString())),
      ];

      // Respect receiver's read receipts privacy setting before updating & notifying senders
      const reader = await UserModel.findById(
        socket.userId,
        "showReadReceipts",
      ).lean();
      const showReadReceipts = reader?.showReadReceipts !== false;

      await MessageModel.updateMany(
        { _id: { $in: unreadMessages.map((m) => m._id) } },
        {
          $set: {
            status: "seen",
            readReceiptSuppressed: !showReadReceipts,
          },
        },
      );
      console.log(
        `[TICK] 👁️ Marked ${messageIds.length} message(s) as "seen" (receiver=${socket.userId}, showReadReceipts=${showReadReceipts}, senders=${senderIds.join(",")})`,
      );

      if (showReadReceipts) {
        for (const sId of senderIds) {
          const senderSockets = io.sockets.adapter.rooms.get(sId)?.size || 0;
          io.to(sId).emit("messages_seen", {
            byUserId: socket.userId,
            senderId: sId,
            receiverId: socket.userId,
            messageIds: messageIds,
            status: "seen",
          });
          console.log(
            `[TICK] 🔵 Emitted "messages_seen" to sender=${sId} (sockets=${senderSockets}, count=${messageIds.length})`,
          );
        }
      }
    } catch (err) {
      console.error("[SOCKET DB] ❌ Error marking messages seen:", err.message);
    }
  });

  // Handle typing indicator start/stop (supports both typing_start/typing_stop and typing)
  const relayLegacyTyping = async (data, isTyping) => {
    const senderProfile = await getCachedUserProfile(socket.userId).catch(
      () => null,
    );
    const senderName = senderProfile?.fullName || userName;
    const avatarUrl = senderProfile?.avatarUrl || null;

    const groupId = data?.groupId;
    if (groupId && mongoose.Types.ObjectId.isValid(groupId)) {
      socket.to(getGroupRoomName(groupId)).emit("user_typing", {
        senderId: socket.userId,
        senderName,
        avatarUrl,
        senderAvatar: avatarUrl,
        groupId: String(groupId),
        isTyping: Boolean(isTyping),
      });
      return;
    }

    const receiverId = data?.receiverId || data?.recipientId || data?.peerId;
    if (!receiverId || !mongoose.Types.ObjectId.isValid(receiverId)) return;

    const blockStatus = await checkBlockStatus(socket.userId, receiverId);
    if (blockStatus.isBlocked) return;

    // Securely deliver typing status to recipient's private room using verified socket.userId
    io.to(receiverId.toString()).emit("user_typing", {
      senderId: socket.userId,
      senderName,
      avatarUrl,
      senderAvatar: avatarUrl,
      isTyping: Boolean(isTyping),
    });
  };

  socket.on("typing_start", (data) => relayLegacyTyping(data, true));
  socket.on("typing_stop", (data) => relayLegacyTyping(data, false));
  socket.on("typing", (data) => {
    const nextTyping =
      data?.isTyping !== undefined ? Boolean(data.isTyping) : true;
    return relayLegacyTyping(data, nextTyping);
  });

  // -------------------------------------------------------------
  // Voice & Video Call Signaling Events (Socket.IO)
  // -------------------------------------------------------------
  const runCallAction = async (actionFn, payload, ack, errorEventMessage) => {
    try {
      const result = await actionFn();
      if (!result.success) {
        console.warn(
          `[CALL SOCKET] ⚠️ Action failed for user=${socket.userId} (socket=${socket.id}): status=${result.statusCode || 400}, reason=${result.reason || "none"}, callId=${result.callId || payload?.callId || "none"}, message=${result.message || errorEventMessage}`,
        );
        socket.emit("call:error", {
          message: result.message || errorEventMessage,
          reason: result.reason,
          callId: result.callId || payload?.callId,
        });
      }
      if (typeof ack === "function") ack(result);
    } catch (err) {
      console.error(`[CALL SOCKET] ❌ ${errorEventMessage}:`, err.message);
      const errRes = {
        success: false,
        message: errorEventMessage,
        error: err.message,
      };
      socket.emit("call:error", errRes);
      if (typeof ack === "function") ack(errRes);
    }
  };

  socket.on("call:initiate", (data, ack) => {
    const targetId = data?.receiverId || data?.toUserId;
    const groupId = data?.groupId;
    console.log(
      `[CALL SOCKET] 📞 Received "call:initiate" from ${socket.userId} (socket=${socket.id}) -> ${groupId ? `group=${groupId}` : `receiver=${targetId}`}, type=${data?.callType}`,
    );
    runCallAction(
      () =>
        initiateCall({
          callerId: socket.userId,
          receiverId: targetId,
          groupId,
          callType: data?.callType,
          io,
        }),
      data,
      ack,
      "Failed to initiate call",
    );
  });

  socket.on("call:accept", (data, ack) => {
    console.log(
      `[CALL SOCKET] 🤝 Received "call:accept" from ${socket.userId} (socket=${socket.id}) for callId=${data?.callId}`,
    );
    runCallAction(
      () => acceptCall({ callId: data?.callId, userId: socket.userId, io }),
      data,
      ack,
      "Failed to accept call",
    );
  });

  socket.on("call:reject", (data, ack) => {
    console.log(
      `[CALL SOCKET] ❌ Received "call:reject" from ${socket.userId} (socket=${socket.id}) for callId=${data?.callId}`,
    );
    runCallAction(
      () => rejectCall({ callId: data?.callId, userId: socket.userId, io }),
      data,
      ack,
      "Failed to reject call",
    );
  });

  socket.on("call:end", (data, ack) => {
    console.log(
      `[CALL SOCKET] 📴 Received "call:end" from ${socket.userId} (socket=${socket.id}) for callId=${data?.callId}`,
    );
    runCallAction(
      () => endCall({ callId: data?.callId, userId: socket.userId, io }),
      data,
      ack,
      "Failed to end call",
    );
  });

  socket.on("disconnect", async (reason) => {
    console.log(
      `[SOCKET] 🚪 Disconnected: ${userName} (${userId}) [Socket ID: ${socket.id}] [Reason: ${reason}]`,
    );

    try {
      await handlePresenceDisconnect(socket, io);
    } catch (err) {
      console.error("[PRESENCE] Disconnect cleanup error:", err.message);
    }

    const activeSockets = userSocketsMap.get(userId);
    if (activeSockets) {
      activeSockets.delete(socket.id);

      // Requirement 8: Only mark offline if NO OTHER active connection still exists for this user!
      if (activeSockets.size === 0) {
        userSocketsMap.delete(userId);
        const lastSeenDate = new Date();

        try {
          await handleUserDisconnectCallCleanup({ userId, io });

          // Store the lastSeen timestamp and isOnline=false in MongoDB
          const updatedUser = await UserModel.findByIdAndUpdate(
            userId,
            {
              isOnline: false,
              lastSeen: lastSeenDate,
            },
            { new: true, select: "showLastSeen" },
          );

          console.log(
            `[SOCKET STATUS] 🔴 User "${userName}" (${userId}) has no remaining active sockets. Marked OFFLINE (lastSeen: ${lastSeenDate.toISOString()})`,
          );

          // Broadcast offline status change to non-blocked connected clients
          const blockedPeers = await getBlockedPeerIdsSet(userId);
          const offlinePayload = {
            userId: userId,
            isOnline: false,
            lastSeen:
              updatedUser?.showLastSeen !== false
                ? lastSeenDate.toISOString()
                : null,
          };
          if (blockedPeers.size === 0) {
            io.emit("user_status_change", offlinePayload);
          } else {
            for (const [peerId] of userSocketsMap.entries()) {
              if (!blockedPeers.has(peerId)) {
                io.to(peerId).emit("user_status_change", offlinePayload);
              }
            }
          }
        } catch (err) {
          console.error(
            `[SOCKET STATUS] ❌ Failed to update offline status for ${userId}:`,
            err.message,
          );
        }
      } else {
        console.log(
          `[SOCKET STATUS] 🟡 User "${userName}" (${userId}) closed socket ${socket.id}, but still has ${activeSockets.size} active connection(s). Remains ONLINE.`,
        );
      }
    }
  });
});

// Periodic cleanup for expired disappearing messages
const sweepExpiredDisappearingMessages = async () => {
  try {
    const now = new Date();
    const expiredDocs = await MessageModel.find(
      { expiresAt: { $ne: null, $lte: now } },
      "_id senderId receiverId groupId",
    )
      .limit(500)
      .lean();

    if (expiredDocs.length === 0) return;

    const expiredIds = expiredDocs.map((d) => d._id);
    await MessageModel.deleteMany({ _id: { $in: expiredIds } });

    const groupBuckets = new Map();
    const directBuckets = new Map();

    for (const doc of expiredDocs) {
      const idStr = doc._id.toString();
      if (doc.groupId) {
        const gId = doc.groupId.toString();
        if (!groupBuckets.has(gId)) groupBuckets.set(gId, []);
        groupBuckets.get(gId).push(idStr);
      } else {
        const sId = doc.senderId ? doc.senderId.toString() : "";
        const rId = doc.receiverId ? doc.receiverId.toString() : "";
        const key = sId < rId ? `${sId}:${rId}` : `${rId}:${sId}`;
        if (!directBuckets.has(key)) {
          directBuckets.set(key, {
            senderId: sId,
            receiverId: rId,
            messageIds: [],
          });
        }
        directBuckets.get(key).messageIds.push(idStr);
      }
    }

    for (const [gId, messageIds] of groupBuckets.entries()) {
      io.to(getGroupRoomName(gId)).emit("messages_expired", {
        groupId: gId,
        messageIds,
      });
    }

    for (const bucket of directBuckets.values()) {
      if (bucket.senderId) {
        io.to(bucket.senderId).emit("messages_expired", bucket);
      }
      if (bucket.receiverId && bucket.receiverId !== bucket.senderId) {
        io.to(bucket.receiverId).emit("messages_expired", bucket);
      }
    }

    console.log(
      `[DISAPPEARING] ⏱️ Swept ${expiredDocs.length} expired message(s)`,
    );
  } catch (err) {
    console.error("[DISAPPEARING] ❌ Sweep error:", err.message);
  }
};

// Start Server and connect to Database
server.listen(PORT, async () => {
  console.log(`Server is running on port ${PORT}`);

  try {
    await connection();

    // Reset any stale isOnline statuses from previous server run to ensure clean state
    await UserModel.updateMany(
      { isOnline: true },
      { isOnline: false, lastSeen: new Date() },
    );
    await CallModel.updateMany(
      { status: { $in: ["ringing", "ongoing"] } },
      { $set: { status: "ended", endedAt: new Date() } },
    );
    await sweepExpiredDisappearingMessages();
    const sweepInterval = setInterval(
      sweepExpiredDisappearingMessages,
      30 * 1000,
    );
    if (typeof sweepInterval.unref === "function") {
      sweepInterval.unref();
    }
    console.log(
      "[SERVER] ✅ Initialized: Stale online statuses reset to offline in MongoDB",
    );
  } catch (error) {
    console.error("MongoDB connection error on startup:", error.message);
  }
});
