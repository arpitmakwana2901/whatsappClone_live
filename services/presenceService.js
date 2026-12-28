const mongoose = require("mongoose");
const UserModel = require("../model/userModel");
const { checkBlockStatus } = require("./blockService");

/**
 * TAVRA Live Presence Service (Private 1-to-1 Conversations)
 *
 * Tracks active foreground, focused private chat sessions per conversation, user, and socket ID.
 * Note on scaling: Matches the existing in-memory `userSocketsMap` / `callService.js` architecture
 * for single-instance Node.js deployments. Multi-instance deployments would require a shared store
 * (e.g., Redis adapter + Redis hash/TTL keys) to synchronize presence across processes.
 */

const PROFILE_CACHE_TTL_MS = 60 * 1000;
const BLOCK_CACHE_TTL_MS = 60 * 1000;
const HEARTBEAT_TIMEOUT_MS = Math.max(
  5000,
  parseInt(process.env.PRESENCE_HEARTBEAT_TIMEOUT_MS || "40000", 10)
);
const SWEEP_INTERVAL_MS = Math.max(
  2000,
  parseInt(process.env.PRESENCE_SWEEP_INTERVAL_MS || "10000", 10)
);
const TYPING_INACTIVITY_MS = Math.max(
  1500,
  parseInt(process.env.PRESENCE_TYPING_TIMEOUT_MS || "4500", 10)
);

const RATE_WINDOW_MS = 5000;
const MAX_NAV_EVENTS_PER_WINDOW = 15;
const MAX_TYPING_EVENTS_PER_WINDOW = 20;
const MIN_HEARTBEAT_INTERVAL_MS = 2000;

// conversationId -> { users: Map<userId, Map<socketId, SocketPresenceEntry>>, seq: number, lastPairActive: boolean, peerIds: [string, string] }
const conversationMap = new Map();
// socketId -> Set<conversationId>
const socketConversationsMap = new Map();
// socketId -> { nav: number[], typing: number[], lastHeartbeat: number }
const socketRateMap = new Map();
// userId -> { fullName: string, avatarUrl: string | null, showLivePresence: boolean, exists: boolean, cachedAt: number }
const userProfileCache = new Map();
// conversationId -> { isBlocked: boolean, cachedAt: number }
const blockStatusCache = new Map();

let ioRef = null;
let sweepTimer = null;

const getPrivateConversationId = (userA, userB) => {
  const a = String(userA || "").trim();
  const b = String(userB || "").trim();
  return a < b ? `dm:${a}:${b}` : `dm:${b}:${a}`;
};

const getOtherParticipantId = (peerIds, userId) =>
  peerIds[0] === userId ? peerIds[1] : peerIds[0];

const resolvePrivateTarget = (authenticatedUserId, payload) => {
  if (!payload || typeof payload !== "object") return null;

  const currentId = String(authenticatedUserId || "").trim();
  if (!mongoose.Types.ObjectId.isValid(currentId)) return null;

  const rawPeer =
    payload.peerId ??
    payload.receiverId ??
    payload.recipientId ??
    payload.userId ??
    payload.targetUserId;
  let peerId = rawPeer ? String(rawPeer).trim() : "";
  const rawConversationId = payload.conversationId
    ? String(payload.conversationId).trim()
    : "";

  if (rawConversationId) {
    if (!rawConversationId.startsWith("dm:")) {
      return null;
    }
    const parts = rawConversationId.split(":");
    if (parts.length !== 3) return null;
    const [, id1, id2] = parts;
    if (
      !mongoose.Types.ObjectId.isValid(id1) ||
      !mongoose.Types.ObjectId.isValid(id2) ||
      id1 === id2
    ) {
      return null;
    }
    if (id1 !== currentId && id2 !== currentId) {
      return null;
    }
    const derivedPeer = id1 === currentId ? id2 : id1;
    if (peerId && peerId !== derivedPeer) {
      return null;
    }
    peerId = derivedPeer;
  }

  if (!peerId || !mongoose.Types.ObjectId.isValid(peerId) || peerId === currentId) {
    return null;
  }

  const conversationId = getPrivateConversationId(currentId, peerId);
  const peerIds = currentId < peerId ? [currentId, peerId] : [peerId, currentId];

  return {
    conversationId,
    peerId,
    peerIds,
  };
};

const checkRateLimit = (socketId, bucketKey, maxCount) => {
  const now = Date.now();
  let state = socketRateMap.get(socketId);
  if (!state) {
    state = { nav: [], typing: [], lastHeartbeat: 0 };
    socketRateMap.set(socketId, state);
  }

  if (bucketKey === "heartbeat") {
    if (now - state.lastHeartbeat < MIN_HEARTBEAT_INTERVAL_MS) {
      return false;
    }
    state.lastHeartbeat = now;
    return true;
  }

  const arr = state[bucketKey];
  const cutoff = now - RATE_WINDOW_MS;
  while (arr.length > 0 && arr[0] < cutoff) {
    arr.shift();
  }
  if (arr.length >= maxCount) {
    return false;
  }
  arr.push(now);
  return true;
};

const getCachedUserProfile = async (userId) => {
  const key = String(userId);
  const cached = userProfileCache.get(key);
  const now = Date.now();
  if (cached && now - cached.cachedAt < PROFILE_CACHE_TTL_MS) {
    return cached;
  }

  const doc = await UserModel.findById(
    key,
    "fullName name avatarUrl showLivePresence"
  ).lean();

  const entry = doc
    ? {
        exists: true,
        fullName: doc.fullName || doc.name || "User",
        avatarUrl: doc.avatarUrl || null,
        showLivePresence: doc.showLivePresence !== false,
        cachedAt: now,
      }
    : {
        exists: false,
        fullName: "User",
        avatarUrl: null,
        showLivePresence: false,
        cachedAt: now,
      };

  userProfileCache.set(key, entry);
  return entry;
};

const getCachedBlockPair = async (conversationId, userA, userB) => {
  const cached = blockStatusCache.get(conversationId);
  const now = Date.now();
  if (cached && now - cached.cachedAt < BLOCK_CACHE_TTL_MS) {
    return cached.isBlocked;
  }

  const status = await checkBlockStatus(userA, userB);
  const isBlocked = Boolean(status?.isBlocked);
  blockStatusCache.set(conversationId, { isBlocked, cachedAt: now });
  return isBlocked;
};

const isUserCurrentlyTyping = (conv, userId) => {
  const sockets = conv.users.get(userId);
  if (!sockets) return false;
  for (const entry of sockets.values()) {
    if (entry.isTyping) return true;
  }
  return false;
};

const nextConversationSeq = (conv) => {
  conv.seq += 1;
  return conv.seq;
};

const emitPresenceToSocketList = (io, socketIds, payload) => {
  for (const sid of socketIds) {
    io.to(sid).emit("chat:presence", payload);
  }
};

const syncConversationPresence = async (
  conversationId,
  io,
  options = {}
) => {
  const conv = conversationMap.get(conversationId);
  if (!conv) return;

  const [userA, userB] = conv.peerIds;
  let socketsA = conv.users.get(userA);
  let socketsB = conv.users.get(userB);
  let hasA = Boolean(socketsA && socketsA.size > 0);
  let hasB = Boolean(socketsB && socketsB.size > 0);

  let isMutualActive = false;
  let profileA = null;
  let profileB = null;

  if (hasA && hasB) {
    const [pA, pB, isBlocked] = await Promise.all([
      getCachedUserProfile(userA),
      getCachedUserProfile(userB),
      getCachedBlockPair(conversationId, userA, userB),
    ]);
    profileA = pA;
    profileB = pB;

    // Re-read live socket sets after async I/O so concurrent enter/leave cannot write stale presence
    socketsA = conv.users.get(userA);
    socketsB = conv.users.get(userB);
    hasA = Boolean(socketsA && socketsA.size > 0);
    hasB = Boolean(socketsB && socketsB.size > 0);

    isMutualActive = Boolean(
      hasA &&
        hasB &&
        !isBlocked &&
        pA?.exists &&
        pB?.exists &&
        pA.showLivePresence !== false &&
        pB.showLivePresence !== false
    );
  }

  const prevActive = conv.lastPairActive;
  conv.lastPairActive = isMutualActive;

  const seq = nextConversationSeq(conv);
  const updatedAt = Date.now();

  let payloadForA = null;
  let payloadForB = null;

  if (isMutualActive) {
    const isATyping = isUserCurrentlyTyping(conv, userA);
    const isBTyping = isUserCurrentlyTyping(conv, userB);

    payloadForA = {
      conversationId,
      peerId: userB,
      active: true,
      peer: {
        id: userB,
        fullName: profileB.fullName,
        avatarUrl: profileB.avatarUrl || null,
        hasAvatar: Boolean(profileB.avatarUrl),
      },
      isTyping: isBTyping,
      seq,
      updatedAt,
    };

    payloadForB = {
      conversationId,
      peerId: userA,
      active: true,
      peer: {
        id: userA,
        fullName: profileA.fullName,
        avatarUrl: profileA.avatarUrl || null,
        hasAvatar: Boolean(profileA.avatarUrl),
      },
      isTyping: isATyping,
      seq,
      updatedAt,
    };

    const targetSocketsA = options.forceBroadcast || !prevActive
      ? Array.from(socketsA.keys())
      : options.onlySocketId && socketsA.has(options.onlySocketId)
        ? [options.onlySocketId]
        : [];

    const targetSocketsB = options.forceBroadcast || !prevActive
      ? Array.from(socketsB.keys())
      : options.onlySocketId && socketsB.has(options.onlySocketId)
        ? [options.onlySocketId]
        : [];

    if (targetSocketsA.length > 0) {
      emitPresenceToSocketList(io, targetSocketsA, payloadForA);
    }
    if (targetSocketsB.length > 0) {
      emitPresenceToSocketList(io, targetSocketsB, payloadForB);
    }
  } else {
    // Inactive: notify any sockets currently in the conversation if it was previously active
    // or if specifically requested (e.g. privacy/block/enter validation failure)
    if (prevActive || options.forceInactiveNotify) {
      if (socketsA && socketsA.size > 0) {
        emitPresenceToSocketList(io, Array.from(socketsA.keys()), {
          conversationId,
          peerId: userB,
          active: false,
          peer: null,
          isTyping: false,
          seq,
          updatedAt,
        });
      }
      if (socketsB && socketsB.size > 0) {
        emitPresenceToSocketList(io, Array.from(socketsB.keys()), {
          conversationId,
          peerId: userA,
          active: false,
          peer: null,
          isTyping: false,
          seq,
          updatedAt,
        });
      }
    }
  }

  // Cleanup empty conversation entries
  if (!hasA && !hasB) {
    conversationMap.delete(conversationId);
  }

  return {
    active: isMutualActive,
    payloads: {
      [userA]: payloadForA,
      [userB]: payloadForB,
    },
  };
};

const clearEntryTypingTimer = (entry) => {
  if (entry?.typingTimer) {
    clearTimeout(entry.typingTimer);
    entry.typingTimer = null;
  }
};

const emitTypingUpdateToPeer = async (
  conv,
  conversationId,
  senderUserId,
  isTyping,
  io
) => {
  if (!conv || !conv.lastPairActive || !io) return;

  const peerId = getOtherParticipantId(conv.peerIds, senderUserId);
  const peerSockets = conv.users.get(peerId);
  if (!peerSockets || peerSockets.size === 0) return;

  let senderProfile = userProfileCache.get(String(senderUserId));
  if (!senderProfile) {
    try {
      senderProfile = await getCachedUserProfile(senderUserId);
    } catch {
      senderProfile = null;
    }
  }

  if (!conv.lastPairActive) return;
  const activePeerSockets = conv.users.get(peerId);
  if (!activePeerSockets || activePeerSockets.size === 0) return;

  const seq = nextConversationSeq(conv);
  const avatarUrl = senderProfile?.avatarUrl || null;
  const fullName = senderProfile?.fullName || undefined;
  const payload = {
    conversationId,
    senderId: senderUserId,
    peerId: senderUserId,
    fullName,
    senderName: fullName,
    avatarUrl,
    avatar: avatarUrl,
    senderAvatar: avatarUrl,
    isTyping: Boolean(isTyping),
    seq,
    updatedAt: Date.now(),
  };

  for (const sid of activePeerSockets.keys()) {
    io.to(sid).emit("typing:update", payload);
  }
};

const leaveConversationForSocket = async (
  socket,
  conversationId,
  io,
  notifyLeavingSocket = true
) => {
  const conv = conversationMap.get(conversationId);
  const socketId = socket.id;
  const userId = socket.userId;

  const socketConvs = socketConversationsMap.get(socketId);
  if (socketConvs) {
    socketConvs.delete(conversationId);
    if (socketConvs.size === 0) {
      socketConversationsMap.delete(socketId);
    }
  }

  if (!conv) {
    if (notifyLeavingSocket && socket.connected) {
      const target = resolvePrivateTarget(userId, { conversationId });
      if (target) {
        socket.emit("chat:presence", {
          conversationId,
          peerId: target.peerId,
          active: false,
          peer: null,
          isTyping: false,
          seq: Date.now(),
          updatedAt: Date.now(),
        });
      }
    }
    return;
  }

  const userSockets = conv.users.get(userId);
  let wasTypingBeforeLeave = false;
  if (userSockets) {
    const existingEntry = userSockets.get(socketId);
    if (existingEntry) {
      wasTypingBeforeLeave = Boolean(existingEntry.isTyping);
      clearEntryTypingTimer(existingEntry);
      userSockets.delete(socketId);
    }
    if (userSockets.size === 0) {
      conv.users.delete(userId);
    }
  }

  // Tell the leaving socket directly that its chat presence is cleared
  if (notifyLeavingSocket && socket.connected) {
    const peerId = getOtherParticipantId(conv.peerIds, userId);
    socket.emit("chat:presence", {
      conversationId,
      peerId,
      active: false,
      peer: null,
      isTyping: false,
      seq: nextConversationSeq(conv),
      updatedAt: Date.now(),
    });
  }

  // If this user still has another device in this chat, update typing if needed;
  // otherwise mutual presence ends for the remote peer.
  const remainingUserSockets = conv.users.get(userId);
  if (remainingUserSockets && remainingUserSockets.size > 0) {
    if (wasTypingBeforeLeave && !isUserCurrentlyTyping(conv, userId)) {
      emitTypingUpdateToPeer(conv, conversationId, userId, false, io);
    }
    return;
  }

  await syncConversationPresence(conversationId, io);
};

const leaveAllConversationsForSocket = async (
  socket,
  io,
  exceptConversationId = null,
  notifyLeavingSocket = true
) => {
  const convSet = socketConversationsMap.get(socket.id);
  if (!convSet || convSet.size === 0) return;

  const targets = Array.from(convSet).filter(
    (cid) => cid !== exceptConversationId
  );
  for (const cid of targets) {
    await leaveConversationForSocket(socket, cid, io, notifyLeavingSocket);
  }
};

const setSocketTypingState = (
  socket,
  conversationId,
  isTyping,
  io
) => {
  const conv = conversationMap.get(conversationId);
  if (!conv) return;

  const userId = socket.userId;
  const userSockets = conv.users.get(userId);
  if (!userSockets) return;

  const entry = userSockets.get(socket.id);
  if (!entry) return;

  const prevAggregatedTyping = isUserCurrentlyTyping(conv, userId);

  clearEntryTypingTimer(entry);
  entry.isTyping = Boolean(isTyping);
  entry.lastHeartbeatAt = Date.now();

  if (entry.isTyping) {
    entry.typingTimer = setTimeout(() => {
      entry.typingTimer = null;
      if (!entry.isTyping) return;
      const before = isUserCurrentlyTyping(conv, userId);
      entry.isTyping = false;
      const after = isUserCurrentlyTyping(conv, userId);
      if (before && !after) {
        emitTypingUpdateToPeer(conv, conversationId, userId, false, io);
      }
    }, TYPING_INACTIVITY_MS);
    if (typeof entry.typingTimer.unref === "function") {
      entry.typingTimer.unref();
    }
  }

  const nextAggregatedTyping = isUserCurrentlyTyping(conv, userId);
  if (prevAggregatedTyping !== nextAggregatedTyping) {
    emitTypingUpdateToPeer(conv, conversationId, userId, nextAggregatedTyping, io);
  }
};

const ensureSweepTimer = () => {
  if (sweepTimer) return;
  sweepTimer = setInterval(async () => {
    if (!ioRef) return;
    const now = Date.now();
    const expiredEntries = [];

    for (const [conversationId, conv] of conversationMap.entries()) {
      for (const [userId, sockets] of conv.users.entries()) {
        for (const [socketId, entry] of sockets.entries()) {
          if (now - entry.lastHeartbeatAt > HEARTBEAT_TIMEOUT_MS) {
            expiredEntries.push({ conversationId, userId, socketId, entry });
          }
        }
      }
    }

    if (expiredEntries.length === 0) return;

    const touchedConversations = new Set();
    for (const item of expiredEntries) {
      const conv = conversationMap.get(item.conversationId);
      if (!conv) continue;
      const sockets = conv.users.get(item.userId);
      if (sockets) {
        clearEntryTypingTimer(item.entry);
        sockets.delete(item.socketId);
        if (sockets.size === 0) {
          conv.users.delete(item.userId);
        }
      }
      const sConvs = socketConversationsMap.get(item.socketId);
      if (sConvs) {
        sConvs.delete(item.conversationId);
        if (sConvs.size === 0) socketConversationsMap.delete(item.socketId);
      }
      touchedConversations.add(item.conversationId);
    }

    for (const cid of touchedConversations) {
      try {
        await syncConversationPresence(cid, ioRef);
      } catch (err) {
        console.error("[PRESENCE] Sweep sync failed:", err.message);
      }
    }
  }, SWEEP_INTERVAL_MS);

  if (typeof sweepTimer.unref === "function") {
    sweepTimer.unref();
  }
};

/**
 * Registers Socket.IO handlers for TAVRA Live Presence on a newly connected authenticated socket.
 */
const registerPresenceHandlers = (io, socket) => {
  ioRef = io;
  ensureSweepTimer();

  socket.on("chat:enter", async (data, ack) => {
    try {
      if (!checkRateLimit(socket.id, "nav", MAX_NAV_EVENTS_PER_WINDOW)) {
        if (typeof ack === "function") ack({ success: false, reason: "rate_limited" });
        return;
      }

      const target = resolvePrivateTarget(socket.userId, data);
      if (!target) {
        if (typeof ack === "function") ack({ success: false, reason: "invalid_conversation" });
        return;
      }

      const { conversationId, peerId, peerIds } = target;

      // Single active focused chat per device socket: leave any previously active chat first
      await leaveAllConversationsForSocket(socket, io, conversationId, true);

      // Verify peer exists & block status (uses TTL cache)
      const [myProfile, peerProfile, isBlocked] = await Promise.all([
        getCachedUserProfile(socket.userId),
        getCachedUserProfile(peerId),
        getCachedBlockPair(conversationId, socket.userId, peerId),
      ]);

      if (!peerProfile.exists || !myProfile.exists) {
        if (typeof ack === "function") ack({ success: false, reason: "user_not_found" });
        return;
      }

      let conv = conversationMap.get(conversationId);
      if (!conv) {
        conv = {
          users: new Map(),
          seq: 0,
          lastPairActive: false,
          peerIds,
        };
        conversationMap.set(conversationId, conv);
      }

      let userSockets = conv.users.get(socket.userId);
      if (!userSockets) {
        userSockets = new Map();
        conv.users.set(socket.userId, userSockets);
      }

      const existing = userSockets.get(socket.id);
      if (existing) {
        existing.lastHeartbeatAt = Date.now();
      } else {
        userSockets.set(socket.id, {
          lastHeartbeatAt: Date.now(),
          isTyping: false,
          typingTimer: null,
        });
      }

      let sConvs = socketConversationsMap.get(socket.id);
      if (!sConvs) {
        sConvs = new Set();
        socketConversationsMap.set(socket.id, sConvs);
      }
      sConvs.add(conversationId);

      if (isBlocked || myProfile.showLivePresence === false || peerProfile.showLivePresence === false) {
        await syncConversationPresence(conversationId, io, { forceInactiveNotify: true });
        if (typeof ack === "function") ack({ success: true, conversationId, active: false });
        return;
      }

      const syncResult = await syncConversationPresence(conversationId, io, {
        onlySocketId: socket.id,
      });
      if (typeof ack === "function") {
        ack({
          success: true,
          conversationId,
          active: Boolean(conv.lastPairActive),
          presence: syncResult?.payloads?.[socket.userId] || null,
        });
      }
    } catch (err) {
      console.error("[PRESENCE] chat:enter error:", err.message);
      if (typeof ack === "function") ack({ success: false, message: err.message });
    }
  });

  socket.on("chat:leave", async (data, ack) => {
    try {
      if (!checkRateLimit(socket.id, "nav", MAX_NAV_EVENTS_PER_WINDOW)) {
        if (typeof ack === "function") ack({ success: false, reason: "rate_limited" });
        return;
      }

      const target = resolvePrivateTarget(socket.userId, data);
      if (!target) {
        await leaveAllConversationsForSocket(socket, io, null, true);
        if (typeof ack === "function") ack({ success: true });
        return;
      }

      await leaveConversationForSocket(socket, target.conversationId, io, true);
      if (typeof ack === "function") ack({ success: true, conversationId: target.conversationId });
    } catch (err) {
      console.error("[PRESENCE] chat:leave error:", err.message);
      if (typeof ack === "function") ack({ success: false, message: err.message });
    }
  });

  socket.on("chat:heartbeat", (data, ack) => {
    if (!checkRateLimit(socket.id, "heartbeat")) {
      if (typeof ack === "function") ack({ ok: true, rateLimited: true });
      return;
    }

    const target = resolvePrivateTarget(socket.userId, data);
    if (!target) {
      if (typeof ack === "function") ack({ ok: false, reason: "invalid_conversation" });
      return;
    }

    const conv = conversationMap.get(target.conversationId);
    const entry = conv?.users.get(socket.userId)?.get(socket.id);
    if (!conv || !entry) {
      if (typeof ack === "function") ack({ ok: false, needsReenter: true, active: false });
      return;
    }

    entry.lastHeartbeatAt = Date.now();
    if (typeof ack === "function") {
      ack({ ok: true, active: Boolean(conv.lastPairActive) });
    }
  });

  socket.on("typing:start", (data) => {
    if (!checkRateLimit(socket.id, "typing", MAX_TYPING_EVENTS_PER_WINDOW)) return;
    const target = resolvePrivateTarget(socket.userId, data);
    if (!target) return;

    setSocketTypingState(socket, target.conversationId, true, io);
  });

  socket.on("typing:stop", (data) => {
    if (!checkRateLimit(socket.id, "typing", MAX_TYPING_EVENTS_PER_WINDOW)) return;
    const target = resolvePrivateTarget(socket.userId, data);
    if (!target) return;

    setSocketTypingState(socket, target.conversationId, false, io);
  });

  socket.on("chat:logout", async () => {
    try {
      await handleUserLogoutPresence(socket.userId, io);
    } catch (err) {
      console.error("[PRESENCE] chat:logout error:", err.message);
    }
  });
};

const handlePresenceDisconnect = async (socket, io) => {
  socketRateMap.delete(socket.id);
  await leaveAllConversationsForSocket(socket, io, null, false);
};

const handleUserLogoutPresence = async (userId, io) => {
  const uid = String(userId || "").trim();
  if (!uid) return;

  const affectedConversations = [];
  for (const [conversationId, conv] of conversationMap.entries()) {
    const sockets = conv.users.get(uid);
    if (sockets && sockets.size > 0) {
      for (const [sid, entry] of sockets.entries()) {
        clearEntryTypingTimer(entry);
        const sConvs = socketConversationsMap.get(sid);
        if (sConvs) {
          sConvs.delete(conversationId);
          if (sConvs.size === 0) socketConversationsMap.delete(sid);
        }
      }
      conv.users.delete(uid);
      affectedConversations.push(conversationId);
    }
  }

  for (const cid of affectedConversations) {
    await syncConversationPresence(cid, io, { forceInactiveNotify: true });
  }
};

const refreshUserPresenceProfile = async (userId, partialProfile, io) => {
  const uid = String(userId || "").trim();
  if (!uid) return;

  const prev = userProfileCache.get(uid);
  userProfileCache.set(uid, {
    exists: true,
    fullName: partialProfile?.fullName ?? prev?.fullName ?? "User",
    avatarUrl:
      partialProfile?.avatarUrl !== undefined
        ? partialProfile.avatarUrl
        : (prev?.avatarUrl ?? null),
    showLivePresence:
      partialProfile?.showLivePresence !== undefined
        ? Boolean(partialProfile.showLivePresence)
        : (prev?.showLivePresence ?? true),
    cachedAt: Date.now(),
  });

  if (!io) return;

  for (const [conversationId, conv] of conversationMap.entries()) {
    if (conv.peerIds[0] === uid || conv.peerIds[1] === uid) {
      await syncConversationPresence(conversationId, io, {
        forceBroadcast: true,
        forceInactiveNotify: true,
      });
    }
  }
};

const handleBlockRelationshipChanged = async (userA, userB, io) => {
  if (!userA || !userB) return;
  const conversationId = getPrivateConversationId(userA, userB);
  blockStatusCache.delete(conversationId);

  if (io && conversationMap.has(conversationId)) {
    await syncConversationPresence(conversationId, io, {
      forceBroadcast: true,
      forceInactiveNotify: true,
    });
  }
};

const __resetPresenceForTests = () => {
  for (const conv of conversationMap.values()) {
    for (const sockets of conv.users.values()) {
      for (const entry of sockets.values()) {
        clearEntryTypingTimer(entry);
      }
    }
  }
  conversationMap.clear();
  socketConversationsMap.clear();
  socketRateMap.clear();
  userProfileCache.clear();
  blockStatusCache.clear();
};

module.exports = {
  getPrivateConversationId,
  getCachedUserProfile,
  registerPresenceHandlers,
  handlePresenceDisconnect,
  handleUserLogoutPresence,
  refreshUserPresenceProfile,
  handleBlockRelationshipChanged,
  __resetPresenceForTests,
};
