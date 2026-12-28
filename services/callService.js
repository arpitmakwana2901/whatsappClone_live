const crypto = require("crypto");
const mongoose = require("mongoose");
const CallModel = require("../model/callModel");
const GroupModel = require("../model/groupModel");
const UserModel = require("../model/userModel");
const { createCallParticipantToken } = require("./livekitService");
const {
  sendCallPushNotification,
  sendMissedCallPushNotification,
} = require("./pushService");
const { checkBlockStatus } = require("./blockService");

const DEFAULT_RING_TIMEOUT_MS = 45 * 1000;
const ALLOWED_CALL_TYPES = new Set(["voice", "video"]);
const ACTIVE_CALL_STATUSES = new Set(["ringing", "ongoing"]);

// In-memory active call tracking: userId (string) -> callId (string)
const activeUserCallMap = new Map();
// In-memory ring timeout timers: callId (string) -> NodeJS.Timeout
const ringTimeoutsMap = new Map();

const formatPeerSummary = (userDoc) => {
  if (!userDoc) return null;
  const idStr = userDoc._id ? userDoc._id.toString() : String(userDoc.id || "");
  const fullName = userDoc.fullName || userDoc.name || "User";
  return {
    id: idStr,
    _id: idStr,
    fullName,
    name: fullName,
    userId: userDoc.userId || "",
    mobileNumber: userDoc.mobileNumber || null,
    avatarUrl: userDoc.avatarUrl || null,
    isGroup: false,
  };
};

const formatGroupSummary = (groupDoc) => {
  if (!groupDoc) return null;
  const idStr = groupDoc._id ? groupDoc._id.toString() : String(groupDoc.id || "");
  const memberCount = Array.isArray(groupDoc.members)
    ? groupDoc.members.length
    : groupDoc.memberCount || 0;
  return {
    id: idStr,
    _id: idStr,
    fullName: groupDoc.name || "Group Call",
    name: groupDoc.name || "Group Call",
    avatarUrl: groupDoc.avatarUrl || null,
    isGroup: true,
    memberCount,
  };
};

const clearRingTimeout = (callId) => {
  const key = String(callId);
  const timer = ringTimeoutsMap.get(key);
  if (timer) {
    clearTimeout(timer);
    ringTimeoutsMap.delete(key);
  }
};

const clearUserFromCallMap = (userId, callIdStr) => {
  const key = userId?._id ? userId._id.toString() : userId ? String(userId) : "";
  if (key && activeUserCallMap.get(key) === callIdStr) {
    activeUserCallMap.delete(key);
  }
};

const clearActiveUsersForCall = (call) => {
  if (!call) return;
  const callIdStr = call._id.toString();
  clearUserFromCallMap(call.callerId, callIdStr);
  clearUserFromCallMap(call.receiverId, callIdStr);
  if (Array.isArray(call.participantIds)) {
    for (const pid of call.participantIds) {
      clearUserFromCallMap(pid, callIdStr);
    }
  }
  if (Array.isArray(call.participants)) {
    for (const p of call.participants) {
      clearUserFromCallMap(p?.userId, callIdStr);
    }
  }
};

const formatCallLog = (callDoc, viewerUserId) => {
  const viewerStr = String(viewerUserId);
  const callerObj =
    callDoc.callerId && typeof callDoc.callerId === "object" && callDoc.callerId._id
      ? callDoc.callerId
      : null;
  const callerIdStr = callerObj ? callerObj._id.toString() : String(callDoc.callerId);
  const isOutgoing = callerIdStr === viewerStr;

  if (callDoc.isGroup) {
    const groupObj =
      callDoc.groupId && typeof callDoc.groupId === "object" && callDoc.groupId._id
        ? callDoc.groupId
        : null;
    const myParticipant = Array.isArray(callDoc.participants)
      ? callDoc.participants.find(
          (p) => String(p.userId?._id || p.userId) === viewerStr
        )
      : null;
    const myMissed =
      !isOutgoing &&
      (myParticipant?.status === "missed" ||
        callDoc.status === "missed" ||
        callDoc.status === "cancelled");

    return {
      id: callDoc._id.toString(),
      _id: callDoc._id.toString(),
      callType: callDoc.callType,
      status: myMissed ? "missed" : callDoc.status,
      direction: isOutgoing ? "outgoing" : "incoming",
      isMissed: myMissed,
      isGroup: true,
      groupId: groupObj ? groupObj._id.toString() : callDoc.groupId ? String(callDoc.groupId) : null,
      roomName: callDoc.roomName,
      durationSec: callDoc.durationSec || 0,
      initiatedAt: callDoc.initiatedAt || callDoc.createdAt,
      answeredAt: callDoc.answeredAt || null,
      endedAt: callDoc.endedAt || null,
      peer: groupObj
        ? formatGroupSummary(groupObj)
        : {
            id: callDoc.groupId ? String(callDoc.groupId) : callDoc._id.toString(),
            fullName: "Group Call",
            name: "Group Call",
            avatarUrl: null,
            isGroup: true,
          },
    };
  }

  const receiverObj =
    callDoc.receiverId && typeof callDoc.receiverId === "object" && callDoc.receiverId._id
      ? callDoc.receiverId
      : null;
  const peerDoc = isOutgoing ? receiverObj : callerObj;

  return {
    id: callDoc._id.toString(),
    _id: callDoc._id.toString(),
    callType: callDoc.callType,
    status: callDoc.status,
    direction: isOutgoing ? "outgoing" : "incoming",
    isMissed:
      !isOutgoing &&
      (callDoc.status === "missed" || callDoc.status === "cancelled"),
    isGroup: false,
    roomName: callDoc.roomName,
    durationSec: callDoc.durationSec || 0,
    initiatedAt: callDoc.initiatedAt || callDoc.createdAt,
    answeredAt: callDoc.answeredAt || null,
    endedAt: callDoc.endedAt || null,
    peer: formatPeerSummary(peerDoc),
  };
};

const buildRoomName = () => {
  return `tavra_${Date.now()}_${crypto.randomBytes(4).toString("hex")}`;
};

const isUserBusyInCall = async (userId) => {
  const userKey = String(userId);
  const trackedCallId = activeUserCallMap.get(userKey);
  if (!trackedCallId) return false;

  const existing = await CallModel.findById(trackedCallId, "status isGroup participants").lean();
  if (existing && ACTIVE_CALL_STATUSES.has(existing.status)) {
    if (existing.isGroup && Array.isArray(existing.participants)) {
      const p = existing.participants.find((item) => String(item.userId) === userKey);
      if (p && (p.status === "ringing" || p.status === "joined")) {
        return true;
      }
      activeUserCallMap.delete(userKey);
      return false;
    }
    return true;
  }

  activeUserCallMap.delete(userKey);
  return false;
};

/**
 * Start or join a WhatsApp-style Group Voice or Video call.
 */
const initiateGroupCall = async ({
  callerId,
  groupId,
  callType,
  io,
  ringTimeoutMs = DEFAULT_RING_TIMEOUT_MS,
}) => {
  const callerIdStr = String(callerId || "").trim();
  const groupIdStr = String(groupId || "").trim();
  const normalizedCallType = String(callType || "").trim().toLowerCase();

  if (!ALLOWED_CALL_TYPES.has(normalizedCallType)) {
    return {
      success: false,
      statusCode: 400,
      message: "Invalid callType. Must be 'voice' or 'video'.",
    };
  }

  if (
    !mongoose.Types.ObjectId.isValid(callerIdStr) ||
    !mongoose.Types.ObjectId.isValid(groupIdStr)
  ) {
    return {
      success: false,
      statusCode: 400,
      message: "Invalid callerId or groupId format.",
    };
  }

  const [group, caller] = await Promise.all([
    GroupModel.findById(groupIdStr).lean(),
    UserModel.findById(callerIdStr, "fullName name userId mobileNumber avatarUrl").lean(),
  ]);

  if (!group || !caller) {
    return {
      success: false,
      statusCode: 404,
      message: "Group or caller user not found.",
    };
  }

  const memberIds = (group.members || []).map((m) => String(m.userId));
  if (!memberIds.includes(callerIdStr)) {
    return {
      success: false,
      statusCode: 403,
      message: "You are not a member of this group.",
    };
  }

  const otherMemberIds = memberIds.filter((id) => id !== callerIdStr);
  if (otherMemberIds.length === 0) {
    return {
      success: false,
      statusCode: 400,
      message: "Add at least one other member to start a group call.",
    };
  }

  if (await isUserBusyInCall(callerIdStr)) {
    return {
      success: false,
      statusCode: 409,
      message: "You are already in an active call.",
    };
  }

  const callerSummary = formatPeerSummary(caller);
  const groupSummary = formatGroupSummary(group);

  // If this group already has an active ringing/ongoing call, let this member join it seamlessly!
  const existingGroupCall = await CallModel.findOne({
    isGroup: true,
    groupId: groupIdStr,
    status: { $in: ["ringing", "ongoing"] },
  });

  if (existingGroupCall) {
    const existingCallId = existingGroupCall._id.toString();
    const now = new Date();
    const entry = existingGroupCall.participants.find(
      (p) => String(p.userId) === callerIdStr
    );
    if (entry) {
      entry.status = "joined";
      entry.joinedAt = now;
      entry.leftAt = null;
    } else {
      existingGroupCall.participantIds.push(callerIdStr);
      existingGroupCall.participants.push({
        userId: callerIdStr,
        status: "joined",
        joinedAt: now,
      });
    }

    if (existingGroupCall.status === "ringing") {
      existingGroupCall.status = "ongoing";
      existingGroupCall.answeredAt = existingGroupCall.answeredAt || now;
    }
    await existingGroupCall.save();

    activeUserCallMap.set(callerIdStr, existingCallId);

    const joinLiveKit = await createCallParticipantToken({
      roomName: existingGroupCall.roomName,
      identity: callerIdStr,
      name: callerSummary.fullName,
      metadata: {
        userId: callerSummary.userId,
        callType: existingGroupCall.callType,
        isGroup: true,
        groupId: groupIdStr,
      },
    });

    const callPayload = {
      id: existingCallId,
      callId: existingCallId,
      roomName: existingGroupCall.roomName,
      callType: existingGroupCall.callType,
      status: existingGroupCall.status,
      initiatedAt: existingGroupCall.initiatedAt,
      answeredAt: existingGroupCall.answeredAt,
      isGroup: true,
      group: groupSummary,
      peer: groupSummary,
      livekit: joinLiveKit,
    };

    if (io) {
      io.to(callerIdStr).emit("call:outgoing", callPayload);
      for (const p of existingGroupCall.participants) {
        const pid = String(p.userId);
        if (pid !== callerIdStr && p.status === "joined") {
          io.to(pid).emit("call:accepted", {
            callId: existingCallId,
            roomName: existingGroupCall.roomName,
            callType: existingGroupCall.callType,
            status: "ongoing",
            answeredAt: existingGroupCall.answeredAt,
            acceptedBy: callerIdStr,
            isGroup: true,
          });
        }
      }
    }

    return {
      success: true,
      statusCode: 200,
      call: callPayload,
      livekit: joinLiveKit,
    };
  }

  const now = new Date();
  const roomName = buildRoomName();

  // Check which members are free to ring vs already on another call
  const availabilityChecks = await Promise.all(
    otherMemberIds.map(async (uid) => ({
      uid,
      busy: await isUserBusyInCall(uid),
    }))
  );
  const availableMemberIds = availabilityChecks.filter((x) => !x.busy).map((x) => x.uid);

  const participantEntries = [
    { userId: callerIdStr, status: "joined", joinedAt: now },
    ...availabilityChecks.map(({ uid, busy }) => ({
      userId: uid,
      status: busy ? "declined" : "ringing",
      joinedAt: null,
      leftAt: busy ? now : null,
    })),
  ];

  const callDoc = await CallModel.create({
    callerId: callerIdStr,
    receiverId: null,
    isGroup: true,
    groupId: groupIdStr,
    participantIds: otherMemberIds,
    participants: participantEntries,
    callType: normalizedCallType,
    status: "ringing",
    roomName,
    initiatedAt: now,
  });

  const callIdStr = callDoc._id.toString();
  activeUserCallMap.set(callerIdStr, callIdStr);
  for (const uid of availableMemberIds) {
    activeUserCallMap.set(uid, callIdStr);
  }

  const callerLiveKit = await createCallParticipantToken({
    roomName,
    identity: callerIdStr,
    name: callerSummary.fullName,
    metadata: {
      userId: callerSummary.userId,
      callType: normalizedCallType,
      isGroup: true,
      groupId: groupIdStr,
    },
  });

  let groupAnyOnline = false;
  if (io) {
    for (const memberUid of availableMemberIds) {
      const memberRoom = io.sockets.adapter.rooms.get(memberUid);
      if (memberRoom && memberRoom.size > 0) {
        groupAnyOnline = true;
        break;
      }
    }
    const groupRingingState = groupAnyOnline ? "ringing" : "calling";

    io.to(callerIdStr).emit("call:outgoing", {
      callId: callIdStr,
      roomName,
      callType: normalizedCallType,
      status: "ringing",
      ringingState: groupRingingState,
      isReceiverOnline: groupAnyOnline,
      initiatedAt: callDoc.initiatedAt,
      isGroup: true,
      group: groupSummary,
      peer: groupSummary,
      livekit: callerLiveKit,
    });

    const incomingPeer = {
      ...groupSummary,
      subtitle: `${callerSummary.fullName} started a group ${normalizedCallType} call`,
    };

    for (const memberUid of availableMemberIds) {
      const memberRoom = io.sockets.adapter.rooms.get(memberUid);
      const memberSockets = memberRoom ? memberRoom.size : 0;

      io.to(memberUid).emit("call:incoming", {
        callId: callIdStr,
        roomName,
        callType: normalizedCallType,
        status: "ringing",
        initiatedAt: callDoc.initiatedAt,
        isGroup: true,
        group: groupSummary,
        caller: incomingPeer,
        startedBy: callerSummary,
      });

      if (memberSockets === 0) {
        sendCallPushNotification({
          callerId: callerIdStr,
          receiverId: memberUid,
          callId: callIdStr,
          roomName,
          callType: normalizedCallType,
          caller,
          isGroup: true,
          group,
        }).catch(() => {});
      }
    }
  }

  // Ring timeout: mark unanswered members as missed; end entire call only if nobody else joined
  const timeoutHandle = setTimeout(async () => {
    try {
      ringTimeoutsMap.delete(callIdStr);
      const latestCall = await CallModel.findById(callIdStr);
      if (!latestCall || !ACTIVE_CALL_STATUSES.has(latestCall.status)) return;

      const timedOutIds = [];
      let joinedCount = 0;
      for (const p of latestCall.participants) {
        if (p.status === "ringing") {
          p.status = "missed";
          p.leftAt = new Date();
          timedOutIds.push(String(p.userId));
          clearUserFromCallMap(p.userId, callIdStr);
        } else if (p.status === "joined") {
          joinedCount += 1;
        }
      }

      // If no invitee joined (only caller is joined, or 0 joined), mark call as missed
      if (latestCall.status === "ringing" || joinedCount <= 1) {
        latestCall.status = "missed";
        latestCall.endedAt = new Date();
        latestCall.durationSec = 0;
        await latestCall.save();
        clearActiveUsersForCall(latestCall);

        if (io) {
          const missedPayload = {
            callId: callIdStr,
            roomName,
            callType: normalizedCallType,
            status: "missed",
            isGroup: true,
            endedAt: latestCall.endedAt,
          };
          io.to(callerIdStr).emit("call:missed", missedPayload);
          for (const uid of timedOutIds) {
            io.to(uid).emit("call:missed", missedPayload);
          }
        }
      } else {
        await latestCall.save();
        if (io && timedOutIds.length > 0) {
          const missedPayload = {
            callId: callIdStr,
            roomName,
            callType: normalizedCallType,
            status: "missed",
            isGroup: true,
            endedAt: new Date(),
          };
          for (const uid of timedOutIds) {
            io.to(uid).emit("call:missed", missedPayload);
          }
        }
      }

      if (timedOutIds.length > 0) {
        for (const uid of timedOutIds) {
          const hasSocket = (io?.sockets?.adapter?.rooms?.get(uid)?.size || 0) > 0;
          if (!hasSocket) {
            sendMissedCallPushNotification({
              callerId: callerIdStr,
              receiverId: uid,
              callId: callIdStr,
              callType: normalizedCallType,
              caller,
              isGroup: true,
              group,
            }).catch(() => {});
          }
        }
      }
    } catch (err) {
      console.error(`[CALL] ❌ Group ring timeout error for ${callIdStr}:`, err.message);
    }
  }, ringTimeoutMs);

  if (typeof timeoutHandle.unref === "function") {
    timeoutHandle.unref();
  }
  ringTimeoutsMap.set(callIdStr, timeoutHandle);

  return {
    success: true,
    statusCode: 201,
    call: {
      id: callIdStr,
      roomName,
      callType: normalizedCallType,
      status: "ringing",
      ringingState: groupAnyOnline ? "ringing" : "calling",
      isReceiverOnline: groupAnyOnline,
      initiatedAt: callDoc.initiatedAt,
      isGroup: true,
      group: groupSummary,
      peer: groupSummary,
    },
    livekit: callerLiveKit,
  };
};

/**
 * Initiate a 1-to-1 or group voice/video call.
 */
const initiateCall = async ({
  callerId,
  receiverId,
  groupId,
  callType,
  io,
  ringTimeoutMs = DEFAULT_RING_TIMEOUT_MS,
}) => {
  if (groupId) {
    return initiateGroupCall({ callerId, groupId, callType, io, ringTimeoutMs });
  }

  const callerIdStr = String(callerId || "").trim();
  const receiverIdStr = String(receiverId || "").trim();
  const normalizedCallType = String(callType || "").trim().toLowerCase();
  console.log(
    `[CALL] 📞 initiateCall requested: caller=${callerIdStr}, receiver=${receiverIdStr}, callType=${normalizedCallType}`
  );

  if (!ALLOWED_CALL_TYPES.has(normalizedCallType)) {
    console.warn(`[CALL] ⚠️ Rejected initiateCall: invalid callType "${normalizedCallType}"`);
    return {
      success: false,
      statusCode: 400,
      message: "Invalid callType. Must be 'voice' or 'video'.",
    };
  }

  if (
    !mongoose.Types.ObjectId.isValid(callerIdStr) ||
    !mongoose.Types.ObjectId.isValid(receiverIdStr)
  ) {
    console.warn(`[CALL] ⚠️ Rejected initiateCall: invalid ObjectId(s)`);
    return {
      success: false,
      statusCode: 400,
      message: "Invalid callerId or receiverId format.",
    };
  }

  if (callerIdStr === receiverIdStr) {
    console.warn(`[CALL] ⚠️ Rejected initiateCall: self-call attempt by ${callerIdStr}`);
    return {
      success: false,
      statusCode: 400,
      message: "You cannot start a call with yourself.",
    };
  }

  const [caller, receiver] = await Promise.all([
    UserModel.findById(callerIdStr, "fullName userId mobileNumber avatarUrl").lean(),
    UserModel.findById(receiverIdStr, "fullName userId mobileNumber avatarUrl").lean(),
  ]);

  if (!caller || !receiver) {
    console.warn(`[CALL] ⚠️ Rejected initiateCall: callerFound=${Boolean(caller)}, receiverFound=${Boolean(receiver)}`);
    return {
      success: false,
      statusCode: 404,
      message: "Caller or receiver user not found.",
    };
  }

  const blockStatus = await checkBlockStatus(callerIdStr, receiverIdStr);
  if (blockStatus.isBlocked) {
    console.warn(
      `[CALL] 🚫 Rejected initiateCall: blocked relationship between caller=${callerIdStr} and receiver=${receiverIdStr} (blockedByMe=${blockStatus.blockedByMe})`
    );
    return {
      success: false,
      statusCode: 403,
      reason: "blocked",
      message: blockStatus.blockedByMe
        ? "You have blocked this contact. Unblock them to start a call."
        : "Unable to place call to this contact.",
    };
  }

  if (await isUserBusyInCall(callerIdStr)) {
    console.warn(`[CALL] ⚠️ Caller ${callerIdStr} is already in active call ${activeUserCallMap.get(callerIdStr)}`);
    return {
      success: false,
      statusCode: 409,
      message: "You are already in an active call.",
    };
  }

  if (await isUserBusyInCall(receiverIdStr)) {
    console.log(`[CALL] 📵 Receiver ${receiverIdStr} is busy in active call ${activeUserCallMap.get(receiverIdStr)}`);
    const busyCall = await CallModel.create({
      callerId: callerIdStr,
      receiverId: receiverIdStr,
      callType: normalizedCallType,
      status: "busy",
      roomName: buildRoomName(),
      initiatedAt: new Date(),
      endedAt: new Date(),
      durationSec: 0,
    });

    if (io) {
      io.to(callerIdStr).emit("call:busy", {
        callId: busyCall._id.toString(),
        receiverId: receiverIdStr,
        callType: normalizedCallType,
        message: `${receiver.fullName || "User"} is currently on another call.`,
      });
    }

    return {
      success: false,
      statusCode: 409,
      reason: "busy",
      message: `${receiver.fullName || "User"} is currently on another call.`,
      callId: busyCall._id.toString(),
    };
  }

  const roomName = buildRoomName();
  const callDoc = await CallModel.create({
    callerId: callerIdStr,
    receiverId: receiverIdStr,
    callType: normalizedCallType,
    status: "ringing",
    roomName,
    initiatedAt: new Date(),
  });

  const callIdStr = callDoc._id.toString();
  activeUserCallMap.set(callerIdStr, callIdStr);
  activeUserCallMap.set(receiverIdStr, callIdStr);

  const callerSummary = formatPeerSummary(caller);
  const receiverSummary = formatPeerSummary(receiver);

  const callerLiveKit = await createCallParticipantToken({
    roomName,
    identity: callerIdStr,
    name: callerSummary.fullName,
    metadata: { userId: callerSummary.userId, callType: normalizedCallType },
  });
  console.log(
    `[CALL] ✅ Created call=${callIdStr} room=${roomName} livekitConfigured=${callerLiveKit.configured} livekitUrl=${callerLiveKit.url || "none"} hasCallerToken=${Boolean(callerLiveKit.token)}`
  );

  let isReceiverOnline = false;
  if (io) {
    const callerRoom = io.sockets.adapter.rooms.get(callerIdStr);
    const receiverRoom = io.sockets.adapter.rooms.get(receiverIdStr);
    const callerActiveSockets = callerRoom ? callerRoom.size : 0;
    const receiverActiveSockets = receiverRoom ? receiverRoom.size : 0;
    isReceiverOnline = receiverActiveSockets > 0;
    const ringingState = isReceiverOnline ? "ringing" : "calling";
    console.log(
      `[CALL] 📡 Socket presence: callerSockets=${callerActiveSockets}, receiverSockets=${receiverActiveSockets}, ringingState=${ringingState}`
    );

    io.to(callerIdStr).emit("call:outgoing", {
      callId: callIdStr,
      roomName,
      callType: normalizedCallType,
      status: "ringing",
      ringingState,
      isReceiverOnline,
      initiatedAt: callDoc.initiatedAt,
      livekit: callerLiveKit,
      peer: receiverSummary,
    });
    console.log(`[CALL] 📤 Emitted call:outgoing to caller=${callerIdStr} (roomSize=${callerActiveSockets}, ringingState=${ringingState})`);

    io.to(receiverIdStr).emit("call:incoming", {
      callId: callIdStr,
      roomName,
      callType: normalizedCallType,
      status: "ringing",
      initiatedAt: callDoc.initiatedAt,
      caller: callerSummary,
    });
    console.log(`[CALL] 📥 Emitted call:incoming to receiver=${receiverIdStr} (roomSize=${receiverActiveSockets})`);

    if (receiverActiveSockets === 0) {
      console.log(
        `[CALL] 🔔 Receiver ${receiverIdStr} has 0 active sockets; triggering incoming_call push notification`
      );
      sendCallPushNotification({
        callerId: callerIdStr,
        receiverId: receiverIdStr,
        callId: callIdStr,
        roomName,
        callType: normalizedCallType,
        caller,
      }).catch((pushErr) => {
        console.error(
          `[CALL] ❌ Incoming call push failed for call=${callIdStr}, receiver=${receiverIdStr}:`,
          pushErr?.message || pushErr
        );
      });
    } else {
      console.log(
        `[CALL] ⚡ Receiver ${receiverIdStr} is online (${receiverActiveSockets} socket(s)); emitted call:incoming via Socket.IO (push skipped)`
      );
    }
  } else {
    console.warn(`[CALL] ⚠️ io instance not provided to initiateCall for call=${callIdStr}`);
  }

  // Automatically mark unanswered calls as "missed" after ringTimeoutMs
  const timeoutHandle = setTimeout(async () => {
    try {
      ringTimeoutsMap.delete(callIdStr);
      const updated = await CallModel.findOneAndUpdate(
        { _id: callIdStr, status: "ringing" },
        { $set: { status: "missed", endedAt: new Date(), durationSec: 0 } },
        { new: true }
      );
      if (!updated) return;

      clearActiveUsersForCall(updated);
      console.log(`[CALL] ⏱️ Ring timeout expired -> marked call=${callIdStr} as missed`);
      if (io) {
        const missedPayload = {
          callId: callIdStr,
          roomName,
          callType: normalizedCallType,
          status: "missed",
          endedAt: updated.endedAt,
        };
        io.to(callerIdStr).emit("call:missed", missedPayload);
        io.to(receiverIdStr).emit("call:missed", missedPayload);
      }
      const receiverOnlineNow =
        (io?.sockets?.adapter?.rooms?.get(receiverIdStr)?.size || 0) > 0;
      if (!receiverOnlineNow) {
        sendMissedCallPushNotification({
          callerId: callerIdStr,
          receiverId: receiverIdStr,
          callId: callIdStr,
          callType: normalizedCallType,
          caller,
        }).catch(() => {});
      }
    } catch (err) {
      console.error(`[CALL] ❌ Ring timeout error for ${callIdStr}:`, err.message);
    }
  }, ringTimeoutMs);

  if (typeof timeoutHandle.unref === "function") {
    timeoutHandle.unref();
  }
  ringTimeoutsMap.set(callIdStr, timeoutHandle);

  return {
    success: true,
    statusCode: 201,
    call: {
      id: callIdStr,
      roomName,
      callType: normalizedCallType,
      status: "ringing",
      ringingState: isReceiverOnline ? "ringing" : "calling",
      isReceiverOnline,
      initiatedAt: callDoc.initiatedAt,
      peer: receiverSummary,
    },
    livekit: callerLiveKit,
  };
};

/**
 * Accept an incoming ringing call (or join an ongoing group call).
 */
const acceptCall = async ({ callId, userId, io }) => {
  const userIdStr = String(userId || "").trim();
  console.log(`[CALL] 🤝 acceptCall requested: callId=${callId}, by=${userIdStr}`);
  if (!callId || !mongoose.Types.ObjectId.isValid(callId)) {
    return { success: false, statusCode: 400, message: "Invalid callId." };
  }

  const call = await CallModel.findById(callId);
  if (!call) {
    return { success: false, statusCode: 404, message: "Call not found." };
  }

  if (call.isGroup) {
    const entry = (call.participants || []).find(
      (p) => String(p.userId) === userIdStr
    );
    if (!entry) {
      return {
        success: false,
        statusCode: 403,
        message: "You are not invited to this group call.",
      };
    }
    if (!ACTIVE_CALL_STATUSES.has(call.status)) {
      return {
        success: false,
        statusCode: 409,
        message: `Cannot join group call in '${call.status}' state.`,
      };
    }

    const now = new Date();
    entry.status = "joined";
    entry.joinedAt = now;
    entry.leftAt = null;
    if (call.status === "ringing") {
      call.status = "ongoing";
      call.answeredAt = now;
    }
    await call.save();

    const callIdStr = call._id.toString();
    activeUserCallMap.set(userIdStr, callIdStr);

    const participantUser = await UserModel.findById(userIdStr, "fullName userId").lean();
    const joinLiveKit = await createCallParticipantToken({
      roomName: call.roomName,
      identity: userIdStr,
      name: participantUser?.fullName || "User",
      metadata: {
        userId: participantUser?.userId || "",
        callType: call.callType,
        isGroup: true,
        groupId: call.groupId ? call.groupId.toString() : "",
      },
    });

    if (io) {
      const basePayload = {
        callId: callIdStr,
        roomName: call.roomName,
        callType: call.callType,
        status: "ongoing",
        answeredAt: call.answeredAt,
        acceptedBy: userIdStr,
        isGroup: true,
      };
      for (const p of call.participants) {
        const pid = String(p.userId);
        if (pid === userIdStr) {
          io.to(pid).emit("call:accepted", { ...basePayload, livekit: joinLiveKit });
        } else if (p.status === "joined") {
          io.to(pid).emit("call:accepted", basePayload);
        }
      }
    }

    return {
      success: true,
      statusCode: 200,
      callId: callIdStr,
      roomName: call.roomName,
      status: "ongoing",
      answeredAt: call.answeredAt,
      isGroup: true,
      livekit: joinLiveKit,
    };
  }

  if (call.receiverId.toString() !== userIdStr) {
    return { success: false, statusCode: 403, message: "Only the receiver can accept this call." };
  }

  const acceptBlockStatus = await checkBlockStatus(call.callerId, call.receiverId);
  if (acceptBlockStatus.isBlocked) {
    return {
      success: false,
      statusCode: 403,
      reason: "blocked",
      message: "Cannot accept call because one of the users is blocked.",
    };
  }

  if (call.status !== "ringing") {
    return {
      success: false,
      statusCode: 409,
      message: `Cannot accept call in '${call.status}' state.`,
    };
  }

  clearRingTimeout(call._id);
  call.status = "ongoing";
  call.answeredAt = new Date();
  await call.save();

  const receiver = await UserModel.findById(userIdStr, "fullName userId").lean();
  const receiverLiveKit = await createCallParticipantToken({
    roomName: call.roomName,
    identity: userIdStr,
    name: receiver?.fullName || "User",
    metadata: { userId: receiver?.userId || "", callType: call.callType },
  });

  const callIdStr = call._id.toString();
  const callerIdStr = call.callerId.toString();
  const receiverIdStr = call.receiverId.toString();

  if (io) {
    const basePayload = {
      callId: callIdStr,
      roomName: call.roomName,
      callType: call.callType,
      status: "ongoing",
      answeredAt: call.answeredAt,
      acceptedBy: receiverIdStr,
    };
    io.to(callerIdStr).emit("call:accepted", basePayload);
    io.to(receiverIdStr).emit("call:accepted", {
      ...basePayload,
      livekit: receiverLiveKit,
    });
  }

  return {
    success: true,
    statusCode: 200,
    callId: callIdStr,
    roomName: call.roomName,
    status: "ongoing",
    answeredAt: call.answeredAt,
    livekit: receiverLiveKit,
  };
};

/**
 * Reject an incoming ringing call.
 */
const rejectCall = async ({ callId, userId, io }) => {
  const userIdStr = String(userId || "").trim();
  console.log(`[CALL] ❌ rejectCall requested: callId=${callId}, by=${userIdStr}`);
  if (!callId || !mongoose.Types.ObjectId.isValid(callId)) {
    return { success: false, statusCode: 400, message: "Invalid callId." };
  }

  const call = await CallModel.findById(callId);
  if (!call) {
    return { success: false, statusCode: 404, message: "Call not found." };
  }

  if (call.isGroup) {
    const callIdStr = call._id.toString();
    const entry = (call.participants || []).find(
      (p) => String(p.userId) === userIdStr
    );
    if (!entry) {
      return { success: false, statusCode: 403, message: "Not part of this group call." };
    }

    entry.status = "declined";
    entry.leftAt = new Date();
    clearUserFromCallMap(userIdStr, callIdStr);

    const remainingRinging = call.participants.filter((p) => p.status === "ringing").length;
    const remainingJoined = call.participants.filter((p) => p.status === "joined").length;

    // If call was still ringing and everyone declined (only caller left)
    if (call.status === "ringing" && remainingRinging === 0 && remainingJoined <= 1) {
      clearRingTimeout(call._id);
      clearActiveUsersForCall(call);
      call.status = "rejected";
      call.endedAt = new Date();
      call.endedBy = userIdStr;
      call.durationSec = 0;
      await call.save();

      const payload = {
        callId: callIdStr,
        roomName: call.roomName,
        callType: call.callType,
        status: "rejected",
        rejectedBy: userIdStr,
        endedAt: call.endedAt,
        isGroup: true,
      };
      if (io) {
        io.to(call.callerId.toString()).emit("call:rejected", payload);
      }
      return { success: true, statusCode: 200, ...payload };
    }

    await call.save();
    return {
      success: true,
      statusCode: 200,
      callId: callIdStr,
      status: "declined",
      isGroup: true,
    };
  }

  if (call.receiverId.toString() !== userIdStr) {
    return { success: false, statusCode: 403, message: "Only the receiver can reject this call." };
  }

  if (call.status !== "ringing") {
    return {
      success: false,
      statusCode: 409,
      message: `Cannot reject call in '${call.status}' state.`,
    };
  }

  clearRingTimeout(call._id);
  clearActiveUsersForCall(call);

  call.status = "rejected";
  call.endedAt = new Date();
  call.endedBy = userIdStr;
  call.durationSec = 0;
  await call.save();

  const payload = {
    callId: call._id.toString(),
    roomName: call.roomName,
    callType: call.callType,
    status: "rejected",
    rejectedBy: userIdStr,
    endedAt: call.endedAt,
  };

  if (io) {
    io.to(call.callerId.toString()).emit("call:rejected", payload);
    io.to(call.receiverId.toString()).emit("call:rejected", payload);
  }

  return { success: true, statusCode: 200, ...payload };
};

/**
 * End/leave an ongoing call or cancel an outgoing ringing call.
 */
const endCall = async ({ callId, userId, io }) => {
  const userIdStr = String(userId || "").trim();
  console.log(`[CALL] 📴 endCall requested: callId=${callId}, by=${userIdStr}`);
  if (!callId || !mongoose.Types.ObjectId.isValid(callId)) {
    return { success: false, statusCode: 400, message: "Invalid callId." };
  }

  const call = await CallModel.findById(callId);
  if (!call) {
    return { success: false, statusCode: 404, message: "Call not found." };
  }

  if (call.isGroup) {
    const callIdStr = call._id.toString();
    const callerIdStr = call.callerId.toString();
    const entry = (call.participants || []).find(
      (p) => String(p.userId) === userIdStr
    );
    if (!entry && callerIdStr !== userIdStr) {
      return { success: false, statusCode: 403, message: "Not authorized for this call." };
    }

    if (!ACTIVE_CALL_STATUSES.has(call.status)) {
      clearUserFromCallMap(userIdStr, callIdStr);
      return {
        success: false,
        statusCode: 409,
        message: `Call already finished with status '${call.status}'.`,
      };
    }

    const now = new Date();
    // If caller cancels before anyone joined
    if (call.status === "ringing" && userIdStr === callerIdStr) {
      clearRingTimeout(call._id);
      clearActiveUsersForCall(call);
      call.status = "cancelled";
      call.endedAt = now;
      call.endedBy = userIdStr;
      call.durationSec = 0;
      for (const p of call.participants) {
        if (p.status === "ringing" || p.status === "joined") {
          p.status = String(p.userId) === callerIdStr ? "left" : "missed";
          p.leftAt = now;
        }
      }
      await call.save();

      const payload = {
        callId: callIdStr,
        roomName: call.roomName,
        callType: call.callType,
        status: "cancelled",
        durationSec: 0,
        endedBy: userIdStr,
        endedAt: now,
        isGroup: true,
      };
      if (io) {
        io.to(callerIdStr).emit("call:ended", payload);
        for (const p of call.participants) {
          const pid = String(p.userId);
          if (pid !== callerIdStr) {
            io.to(pid).emit("call:ended", payload);
          }
        }
      }
      return { success: true, statusCode: 200, ...payload };
    }

    // Ongoing group call: mark this user as left
    if (entry) {
      entry.status = "left";
      entry.leftAt = now;
    }
    clearUserFromCallMap(userIdStr, callIdStr);

    const remainingJoined = call.participants.filter((p) => p.status === "joined");
    const remainingRinging = call.participants.filter((p) => p.status === "ringing");

    // Keep group call alive as long as >=2 people remain joined (or 1 joined + >=1 still ringing)
    if (remainingJoined.length >= 2 || (remainingJoined.length === 1 && remainingRinging.length >= 1)) {
      await call.save();
      if (io) {
        for (const p of remainingJoined) {
          io.to(String(p.userId)).emit("call:participant_left", {
            callId: callIdStr,
            userId: userIdStr,
            remainingCount: remainingJoined.length,
          });
        }
      }
      return {
        success: true,
        statusCode: 200,
        callId: callIdStr,
        status: "left",
        isGroup: true,
      };
    }

    // Otherwise end the whole group call cleanly
    clearRingTimeout(call._id);
    clearActiveUsersForCall(call);
    const durationSec = call.answeredAt
      ? Math.max(0, Math.round((now.getTime() - new Date(call.answeredAt).getTime()) / 1000))
      : 0;
    call.status = "ended";
    call.endedAt = now;
    call.endedBy = userIdStr;
    call.durationSec = durationSec;
    for (const p of call.participants) {
      if (p.status === "joined" || p.status === "ringing") {
        p.status = p.status === "joined" ? "left" : "missed";
        p.leftAt = now;
      }
    }
    await call.save();

    const endPayload = {
      callId: callIdStr,
      roomName: call.roomName,
      callType: call.callType,
      status: "ended",
      durationSec,
      endedBy: userIdStr,
      endedAt: now,
      isGroup: true,
    };
    if (io) {
      for (const p of call.participants) {
        io.to(String(p.userId)).emit("call:ended", endPayload);
      }
    }
    return { success: true, statusCode: 200, ...endPayload };
  }

  const callerIdStr = call.callerId.toString();
  const receiverIdStr = call.receiverId.toString();
  if (callerIdStr !== userIdStr && receiverIdStr !== userIdStr) {
    return { success: false, statusCode: 403, message: "Not authorized for this call." };
  }

  if (!ACTIVE_CALL_STATUSES.has(call.status)) {
    clearActiveUsersForCall(call);
    return {
      success: false,
      statusCode: 409,
      message: `Call already finished with status '${call.status}'.`,
    };
  }

  const previousStatus = call.status;
  clearRingTimeout(call._id);
  clearActiveUsersForCall(call);

  const now = new Date();
  const wasRinging = previousStatus === "ringing";
  const durationSec =
    !wasRinging && call.answeredAt
      ? Math.max(0, Math.round((now.getTime() - new Date(call.answeredAt).getTime()) / 1000))
      : 0;

  call.status = wasRinging ? "cancelled" : "ended";
  call.endedAt = now;
  call.endedBy = userIdStr;
  call.durationSec = durationSec;
  await call.save();

  const payload = {
    callId: call._id.toString(),
    roomName: call.roomName,
    callType: call.callType,
    status: call.status,
    durationSec,
    endedBy: userIdStr,
    endedAt: call.endedAt,
  };

  if (io) {
    io.to(callerIdStr).emit("call:ended", payload);
    io.to(receiverIdStr).emit("call:ended", payload);
  }

  if (wasRinging && userIdStr === callerIdStr) {
    const receiverOnlineNow =
      (io?.sockets?.adapter?.rooms?.get(receiverIdStr)?.size || 0) > 0;
    if (!receiverOnlineNow) {
      sendMissedCallPushNotification({
        callerId: callerIdStr,
        receiverId: receiverIdStr,
        callId: call._id.toString(),
        callType: call.callType,
      }).catch(() => {});
    }
  }

  return { success: true, statusCode: 200, ...payload };
};

/**
 * Clean up any active call if a user's last active socket disconnects unexpectedly.
 */
const handleUserDisconnectCallCleanup = async ({ userId, io }) => {
  const userIdStr = String(userId || "").trim();
  const activeCallId = activeUserCallMap.get(userIdStr);
  if (!activeCallId) {
    return;
  }

  const call = await CallModel.findById(activeCallId)
    .select("callerId receiverId isGroup groupId participants status callType roomName")
    .lean();

  if (call?.isGroup) {
    const entry = (call.participants || []).find((p) => String(p.userId) === userIdStr);
    if (entry && entry.status === "ringing") {
      // Keep ringing & send push fallback while disconnected
      const [caller, group] = await Promise.all([
        UserModel.findById(call.callerId, "fullName userId mobileNumber avatarUrl").lean(),
        call.groupId ? GroupModel.findById(call.groupId, "name avatarUrl").lean() : Promise.resolve(null),
      ]);
      if (caller) {
        sendCallPushNotification({
          callerId: call.callerId.toString(),
          receiverId: userIdStr,
          callId: activeCallId,
          roomName: call.roomName,
          callType: call.callType,
          caller,
          isGroup: true,
          group,
        }).catch(() => {});
      }
      return;
    }
    await endCall({ callId: activeCallId, userId: userIdStr, io });
    return;
  }

  if (
    call &&
    call.status === "ringing" &&
    call.receiverId &&
    call.receiverId.toString() === userIdStr
  ) {
    try {
      const caller = await UserModel.findById(
        call.callerId,
        "fullName userId mobileNumber avatarUrl"
      ).lean();
      if (caller) {
        sendCallPushNotification({
          callerId: call.callerId.toString(),
          receiverId: userIdStr,
          callId: activeCallId,
          roomName: call.roomName,
          callType: call.callType,
          caller,
        }).catch(() => {});
      }
    } catch {
      // Ignore fallback push failure
    }
    return;
  }

  await endCall({ callId: activeCallId, userId: userIdStr, io });
};

/**
 * Re-emit any active ringing incoming call when the receiver connects/reconnects a socket.
 */
const syncPendingIncomingCallOnConnect = async ({ userId, socket, io }) => {
  const userIdStr = String(userId || "").trim();
  if (!userIdStr || !socket || !mongoose.Types.ObjectId.isValid(userIdStr)) {
    return;
  }

  const pendingCall = await CallModel.findOne({
    status: { $in: ["ringing", "ongoing"] },
    $or: [
      { isGroup: { $ne: true }, receiverId: userIdStr, status: "ringing" },
      {
        isGroup: true,
        participants: { $elemMatch: { userId: userIdStr, status: "ringing" } },
      },
    ],
  })
    .sort({ initiatedAt: -1 })
    .populate("callerId", "fullName userId mobileNumber avatarUrl")
    .populate("groupId", "name avatarUrl members")
    .lean();

  if (!pendingCall || !pendingCall.callerId) {
    return;
  }

  const callerIdStr = pendingCall.callerId._id
    ? pendingCall.callerId._id.toString()
    : String(pendingCall.callerId);

  if (pendingCall.isGroup && pendingCall.groupId) {
    const groupSummary = formatGroupSummary(pendingCall.groupId);
    const callerSummary = formatPeerSummary(pendingCall.callerId);
    socket.emit("call:incoming", {
      callId: pendingCall._id.toString(),
      roomName: pendingCall.roomName,
      callType: pendingCall.callType,
      status: "ringing",
      initiatedAt: pendingCall.initiatedAt,
      isGroup: true,
      group: groupSummary,
      caller: {
        ...groupSummary,
        subtitle: `${callerSummary.fullName} started a group ${pendingCall.callType} call`,
      },
      startedBy: callerSummary,
    });
    if (io && pendingCall.status === "ringing") {
      io.to(callerIdStr).emit("call:ringing", {
        callId: pendingCall._id.toString(),
        receiverId: userIdStr,
        ringingState: "ringing",
        isReceiverOnline: true,
      });
    }
    return;
  }

  const payload = {
    callId: pendingCall._id.toString(),
    roomName: pendingCall.roomName,
    callType: pendingCall.callType,
    status: "ringing",
    initiatedAt: pendingCall.initiatedAt,
    caller: formatPeerSummary(pendingCall.callerId),
  };

  socket.emit("call:incoming", payload);

  if (io && callerIdStr) {
    io.to(callerIdStr).emit("call:ringing", {
      callId: pendingCall._id.toString(),
      receiverId: userIdStr,
      ringingState: "ringing",
      isReceiverOnline: true,
    });
  }
};

/**
 * Issue or refresh a LiveKit token for an active call participant.
 */
const getCallTokenForParticipant = async ({ callId, userId }) => {
  const userIdStr = String(userId || "").trim();
  if (!callId || !mongoose.Types.ObjectId.isValid(callId)) {
    return { success: false, statusCode: 400, message: "Invalid callId." };
  }

  const call = await CallModel.findById(callId).lean();
  if (!call) {
    return { success: false, statusCode: 404, message: "Call not found." };
  }

  const callerIdStr = call.callerId.toString();
  const receiverIdStr = call.receiverId ? call.receiverId.toString() : "";
  const isGroupParticipant =
    call.isGroup &&
    Array.isArray(call.participants) &&
    call.participants.some((p) => String(p.userId) === userIdStr);

  if (callerIdStr !== userIdStr && receiverIdStr !== userIdStr && !isGroupParticipant) {
    return { success: false, statusCode: 403, message: "Not authorized for this call." };
  }

  if (!call.isGroup && callerIdStr && receiverIdStr) {
    const tokenBlockStatus = await checkBlockStatus(callerIdStr, receiverIdStr);
    if (tokenBlockStatus.isBlocked) {
      return {
        success: false,
        statusCode: 403,
        reason: "blocked",
        message: "Cannot issue call token because one of the users is blocked.",
      };
    }
  }

  if (!ACTIVE_CALL_STATUSES.has(call.status)) {
    return {
      success: false,
      statusCode: 409,
      message: `Cannot issue token for call with status '${call.status}'.`,
    };
  }

  const user = await UserModel.findById(userIdStr, "fullName userId").lean();
  const livekit = await createCallParticipantToken({
    roomName: call.roomName,
    identity: userIdStr,
    name: user?.fullName || "User",
    metadata: {
      userId: user?.userId || "",
      callType: call.callType,
      isGroup: Boolean(call.isGroup),
      groupId: call.groupId ? call.groupId.toString() : "",
    },
  });

  return {
    success: true,
    statusCode: 200,
    callId: call._id.toString(),
    roomName: call.roomName,
    callType: call.callType,
    status: call.status,
    isGroup: Boolean(call.isGroup),
    livekit,
  };
};

/**
 * Terminate any active ringing/ongoing 1-to-1 call between two users when a block occurs.
 */
const terminateActiveCallBetweenUsers = async (userAId, userBId, endedBy, io) => {
  const userA = String(userAId || "").trim();
  const userB = String(userBId || "").trim();
  if (
    !mongoose.Types.ObjectId.isValid(userA) ||
    !mongoose.Types.ObjectId.isValid(userB)
  ) {
    return [];
  }

  const activeCalls = await CallModel.find({
    isGroup: { $ne: true },
    status: { $in: ["ringing", "ongoing"] },
    $or: [
      { callerId: userA, receiverId: userB },
      { callerId: userB, receiverId: userA },
    ],
  });

  const endedPayloads = [];
  const now = new Date();

  for (const call of activeCalls) {
    const previousStatus = call.status;
    clearRingTimeout(call._id);
    clearActiveUsersForCall(call);

    const wasRinging = previousStatus === "ringing";
    const durationSec =
      !wasRinging && call.answeredAt
        ? Math.max(0, Math.round((now.getTime() - new Date(call.answeredAt).getTime()) / 1000))
        : 0;

    call.status = wasRinging ? "cancelled" : "ended";
    call.endedAt = now;
    call.endedBy = String(endedBy || userA);
    call.durationSec = durationSec;
    await call.save();

    const payload = {
      callId: call._id.toString(),
      roomName: call.roomName,
      callType: call.callType,
      status: call.status,
      durationSec,
      endedBy: call.endedBy.toString(),
      endedAt: call.endedAt,
      reason: "blocked",
    };

    if (io) {
      io.to(call.callerId.toString()).emit("call:ended", payload);
      io.to(call.receiverId.toString()).emit("call:ended", payload);
    }

    endedPayloads.push(payload);
    console.log(
      `[CALL] 🚫 Terminated active call=${call._id.toString()} (${previousStatus} -> ${call.status}) due to user block`
    );
  }

  return endedPayloads;
};

module.exports = {
  initiateCall,
  acceptCall,
  rejectCall,
  endCall,
  terminateActiveCallBetweenUsers,
  handleUserDisconnectCallCleanup,
  syncPendingIncomingCallOnConnect,
  getCallTokenForParticipant,
  formatCallLog,
};
