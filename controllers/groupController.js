const mongoose = require("mongoose");
const GroupModel = require("../model/groupModel");
const MessageModel = require("../model/messageModel");
const UserModel = require("../model/userModel");
const {
  ALLOWED_DISAPPEARING_DURATIONS,
  formatDisappearingDurationLabel,
} = require("../model/chatSettingModel");
const {
  formatMessagePayload,
  getConversationPreviewText,
} = require("../utils/messageFormatter");

const GROUP_MEMBER_USER_FIELDS =
  "fullName name email userId avatarUrl about isOnline lastSeen showLastSeen";

const getGroupRoomName = (groupId) => `group:${String(groupId)}`;

const isMemberOfGroup = (groupDoc, userId) => {
  const uid = String(userId);
  return Array.isArray(groupDoc?.members) &&
    groupDoc.members.some((m) => String(m.userId?._id || m.userId) === uid);
};

const isAdminOfGroup = (groupDoc, userId) => {
  const uid = String(userId);
  return Array.isArray(groupDoc?.members) &&
    groupDoc.members.some(
      (m) => String(m.userId?._id || m.userId) === uid && m.role === "admin"
    );
};

const joinUserSocketsToGroupRoom = (io, userId, groupId) => {
  if (!io || !userId || !groupId) return;
  const room = getGroupRoomName(groupId);
  const userRoom = io.sockets.adapter.rooms.get(String(userId));
  if (!userRoom) return;
  for (const socketId of userRoom) {
    const s = io.sockets.sockets.get(socketId);
    if (s) {
      s.join(room);
    }
  }
};

const removeUserSocketsFromGroupRoom = (io, userId, groupId) => {
  if (!io || !userId || !groupId) return;
  const room = getGroupRoomName(groupId);
  const userRoom = io.sockets.adapter.rooms.get(String(userId));
  if (!userRoom) return;
  for (const socketId of userRoom) {
    const s = io.sockets.sockets.get(socketId);
    if (s) {
      s.leave(room);
    }
  }
};

const formatGroupPayload = (groupDoc, extra = {}) => {
  const viewerIdStr = extra.viewerUserId ? String(extra.viewerUserId) : "";
  const isUserOnlineFn = extra.isUserOnline;

  const members = Array.isArray(groupDoc.members)
    ? groupDoc.members
        .filter((m) => m && m.userId)
        .map((m) => {
          const u = typeof m.userId === "object" && m.userId._id ? m.userId : null;
          const uid = u ? u._id.toString() : String(m.userId);
          const showLastSeen = u ? u.showLastSeen !== false : true;
          const online =
            u && showLastSeen
              ? typeof isUserOnlineFn === "function"
                ? isUserOnlineFn(uid)
                : Boolean(u.isOnline)
              : false;

          return {
            userId: uid,
            _id: uid,
            name: u ? u.fullName || u.name || "Member" : "Member",
            fullName: u ? u.fullName || u.name || "Member" : "Member",
            email: u?.email || "",
            handle: u?.userId || "",
            avatarUrl: u?.avatarUrl || null,
            about: u?.about || "",
            isOnline: online,
            lastSeen: showLastSeen && u?.lastSeen ? new Date(u.lastSeen).toISOString() : null,
            role: m.role === "admin" ? "admin" : "member",
            joinedAt: m.joinedAt ? new Date(m.joinedAt).toISOString() : new Date().toISOString(),
          };
        })
    : [];

  const isAdmin = viewerIdStr
    ? members.some((m) => m.userId === viewerIdStr && m.role === "admin")
    : false;

  return {
    _id: groupDoc._id.toString(),
    id: groupDoc._id.toString(),
    name: groupDoc.name,
    description: groupDoc.description || "",
    avatarUrl: groupDoc.avatarUrl || null,
    createdBy: groupDoc.createdBy ? groupDoc.createdBy.toString() : "",
    onlyAdminsCanSend: Boolean(groupDoc.onlyAdminsCanSend),
    onlyAdminsCanEditInfo: groupDoc.onlyAdminsCanEditInfo !== false,
    disappearingDuration: Number(groupDoc.disappearingDuration) || 0,
    members,
    memberCount: members.length,
    isAdmin,
    unreadCount: extra.unreadCount ?? 0,
    lastMessageId: extra.lastMessageId || undefined,
    lastMessage: extra.lastMessage || "",
    lastMessageSenderName: extra.lastMessageSenderName || "",
    lastMessageAt: extra.lastMessageAt
      ? new Date(extra.lastMessageAt).toISOString()
      : groupDoc.lastMessageAt
        ? new Date(groupDoc.lastMessageAt).toISOString()
        : new Date(groupDoc.createdAt || Date.now()).toISOString(),
    lastMessageStatus: extra.lastMessageStatus || undefined,
    isOutgoing: Boolean(extra.isOutgoing),
    createdAt: groupDoc.createdAt
      ? new Date(groupDoc.createdAt).toISOString()
      : new Date().toISOString(),
  };
};

const createSystemMessage = async ({
  groupId,
  actorId,
  text,
  io,
  groupName,
  groupAvatar,
}) => {
  const sysMsg = await MessageModel.create({
    senderId: actorId,
    receiverId: null,
    groupId,
    text,
    messageType: "system",
    status: "sent",
    seenBy: [{ userId: actorId, at: new Date() }],
  });

  await GroupModel.updateOne(
    { _id: groupId },
    { $set: { lastMessageAt: sysMsg.createdAt } }
  );

  const actor = await UserModel.findById(actorId, "fullName name avatarUrl userId").lean();
  const payload = formatMessagePayload(sysMsg, {
    senderName: actor?.fullName || actor?.name || "System",
    senderAvatar: actor?.avatarUrl || null,
    senderHandle: actor?.userId || "",
    groupName,
    groupAvatar,
  });

  if (io) {
    io.to(getGroupRoomName(groupId)).emit("receive_message", payload);
  }
  return payload;
};

const fetchPopulatedGroup = (groupId) =>
  GroupModel.findById(groupId)
    .populate("members.userId", GROUP_MEMBER_USER_FIELDS)
    .lean();

/**
 * POST /groups - Create a new WhatsApp-style group.
 */
const createGroup = async (req, res) => {
  try {
    const currentUserId = req.user?.userId;
    if (!currentUserId || !mongoose.Types.ObjectId.isValid(currentUserId)) {
      return res.status(401).json({ success: false, message: "Unauthorized: Invalid user session" });
    }

    const name = typeof req.body?.name === "string" ? req.body.name.trim() : "";
    const description =
      typeof req.body?.description === "string" ? req.body.description.trim() : "";
    const avatarUrl =
      typeof req.body?.avatarUrl === "string" && req.body.avatarUrl.trim()
        ? req.body.avatarUrl.trim()
        : null;
    const onlyAdminsCanSend = Boolean(req.body?.onlyAdminsCanSend);
    const rawMemberIds = Array.isArray(req.body?.memberIds) ? req.body.memberIds : [];

    if (!name) {
      return res.status(400).json({ success: false, message: "Group name is required." });
    }

    const uniqueMemberIds = Array.from(
      new Set(
        rawMemberIds
          .map((id) => String(id).trim())
          .filter((id) => mongoose.Types.ObjectId.isValid(id) && id !== String(currentUserId))
      )
    );

    if (uniqueMemberIds.length === 0) {
      return res.status(400).json({
        success: false,
        message: "Please select at least 1 member to create a group.",
      });
    }

    const existingUsers = await UserModel.find(
      { _id: { $in: uniqueMemberIds } },
      "_id"
    ).lean();
    const validIds = existingUsers.map((u) => u._id);

    if (validIds.length === 0) {
      return res.status(400).json({
        success: false,
        message: "No valid members found.",
      });
    }

    const now = new Date();
    const members = [
      { userId: new mongoose.Types.ObjectId(currentUserId), role: "admin", joinedAt: now },
      ...validIds.map((uid) => ({ userId: uid, role: "member", joinedAt: now })),
    ];

    const created = await GroupModel.create({
      name,
      description,
      avatarUrl,
      createdBy: currentUserId,
      members,
      onlyAdminsCanSend,
      onlyAdminsCanEditInfo: true,
      lastMessageAt: now,
    });

    const io = req.app?.get("io");
    const isUserOnline = req.app?.get("isUserOnline");

    for (const m of members) {
      joinUserSocketsToGroupRoom(io, m.userId.toString(), created._id.toString());
    }

    const creator = await UserModel.findById(currentUserId, "fullName name").lean();
    const creatorName = creator?.fullName || creator?.name || "Someone";
    const sysText = `${creatorName} created group "${name}"`;

    await createSystemMessage({
      groupId: created._id,
      actorId: currentUserId,
      text: sysText,
      io,
      groupName: name,
      groupAvatar: avatarUrl,
    });

    const populated = await fetchPopulatedGroup(created._id);
    const payload = formatGroupPayload(populated, {
      viewerUserId: currentUserId,
      isUserOnline,
      lastMessage: sysText,
      lastMessageAt: now,
    });

    if (io) {
      for (const m of members) {
        const uid = m.userId.toString();
        const perUserPayload = formatGroupPayload(populated, {
          viewerUserId: uid,
          isUserOnline,
          lastMessage: sysText,
          lastMessageAt: now,
        });
        io.to(uid).emit("group_created", perUserPayload);
      }
    }

    return res.status(201).json({
      success: true,
      message: "Group created successfully",
      data: payload,
    });
  } catch (error) {
    console.error("[GROUP API] Error creating group:", error.message);
    return res.status(500).json({
      success: false,
      message: "Failed to create group",
      error: error.message,
    });
  }
};

/**
 * GET /groups - List all groups the current user belongs to with last message & unread count.
 */
const getMyGroups = async (req, res) => {
  try {
    const currentUserId = req.user?.userId;
    if (!currentUserId || !mongoose.Types.ObjectId.isValid(currentUserId)) {
      return res.status(401).json({ success: false, message: "Unauthorized: Invalid user session" });
    }

    const currentObjId = new mongoose.Types.ObjectId(currentUserId);
    const isUserOnline = req.app?.get("isUserOnline");

    const groups = await GroupModel.find({ "members.userId": currentObjId })
      .populate("members.userId", GROUP_MEMBER_USER_FIELDS)
      .sort({ lastMessageAt: -1 })
      .lean();

    if (groups.length === 0) {
      return res.status(200).json({ success: true, data: [] });
    }

    const groupIds = groups.map((g) => g._id);
    const now = new Date();

    const [unreadAgg, lastMsgAgg] = await Promise.all([
      MessageModel.aggregate([
        {
          $match: {
            groupId: { $in: groupIds },
            senderId: { $ne: currentObjId },
            messageType: { $ne: "system" },
            deletedFor: { $ne: currentObjId },
            "seenBy.userId": { $ne: currentObjId },
            $or: [{ expiresAt: null }, { expiresAt: { $gt: now } }],
          },
        },
        {
          $group: {
            _id: "$groupId",
            unreadCount: { $sum: 1 },
          },
        },
      ]),
      MessageModel.aggregate([
        {
          $match: {
            groupId: { $in: groupIds },
            deletedFor: { $ne: currentObjId },
            $or: [{ expiresAt: null }, { expiresAt: { $gt: now } }],
          },
        },
        { $sort: { createdAt: -1 } },
        {
          $group: {
            _id: "$groupId",
            lastMessageId: { $first: "$_id" },
            lastText: { $first: "$text" },
            lastMessageType: { $first: "$messageType" },
            lastFileName: { $first: "$fileName" },
            lastMimeType: { $first: "$mimeType" },
            lastIsViewOnce: { $first: "$isViewOnce" },
            lastLocation: { $first: "$location" },
            lastIsDeletedForEveryone: { $first: "$isDeletedForEveryone" },
            lastMessageAt: { $first: "$createdAt" },
            lastMessageStatus: { $first: "$status" },
            lastMessageSenderId: { $first: "$senderId" },
          },
        },
      ]),
    ]);

    const unreadMap = new Map(unreadAgg.map((item) => [item._id.toString(), item.unreadCount]));
    const lastMsgMap = new Map(lastMsgAgg.map((item) => [item._id.toString(), item]));

    const senderIdsToFetch = Array.from(
      new Set(
        lastMsgAgg
          .map((item) => item.lastMessageSenderId?.toString())
          .filter(Boolean)
      )
    );
    const senderDocs = senderIdsToFetch.length
      ? await UserModel.find({ _id: { $in: senderIdsToFetch } }, "fullName name").lean()
      : [];
    const senderNameMap = new Map(
      senderDocs.map((u) => [u._id.toString(), u.fullName || u.name || "Member"])
    );

    const formatted = groups.map((g) => {
      const gId = g._id.toString();
      const lm = lastMsgMap.get(gId);
      let lastMessage = "";
      let lastMessageSenderName = "";
      let isOutgoing = false;

      if (lm) {
        isOutgoing = String(lm.lastMessageSenderId) === String(currentUserId);
        const preview = getConversationPreviewText({
          text: lm.lastText,
          messageType: lm.lastMessageType,
          fileName: lm.lastFileName,
          mimeType: lm.lastMimeType,
          isViewOnce: lm.lastIsViewOnce,
          location: lm.lastLocation,
          isDeletedForEveryone: lm.lastIsDeletedForEveryone,
        });
        if (lm.lastMessageType === "system") {
          lastMessage = preview;
        } else {
          lastMessageSenderName = isOutgoing
            ? "You"
            : senderNameMap.get(String(lm.lastMessageSenderId)) || "Member";
          lastMessage = `${lastMessageSenderName}: ${preview}`;
        }
      }

      return formatGroupPayload(g, {
        viewerUserId: currentUserId,
        isUserOnline,
        unreadCount: unreadMap.get(gId) || 0,
        lastMessageId: lm?.lastMessageId ? lm.lastMessageId.toString() : undefined,
        lastMessage,
        lastMessageSenderName,
        lastMessageAt: lm?.lastMessageAt || g.lastMessageAt,
        lastMessageStatus: lm?.lastMessageStatus,
        isOutgoing,
      });
    });

    formatted.sort((a, b) => new Date(b.lastMessageAt).getTime() - new Date(a.lastMessageAt).getTime());

    return res.status(200).json({
      success: true,
      data: formatted,
    });
  } catch (error) {
    console.error("[GROUP API] Error fetching groups:", error.message);
    return res.status(500).json({
      success: false,
      message: "Failed to load groups",
      error: error.message,
    });
  }
};

/**
 * GET /groups/:groupId - Get full group details & member list.
 */
const getGroupDetails = async (req, res) => {
  try {
    const currentUserId = req.user?.userId;
    const { groupId } = req.params;
    if (!currentUserId || !mongoose.Types.ObjectId.isValid(currentUserId)) {
      return res.status(401).json({ success: false, message: "Unauthorized" });
    }
    if (!groupId || !mongoose.Types.ObjectId.isValid(groupId)) {
      return res.status(400).json({ success: false, message: "Invalid group ID" });
    }

    const group = await fetchPopulatedGroup(groupId);
    if (!group || !isMemberOfGroup(group, currentUserId)) {
      return res.status(404).json({ success: false, message: "Group not found" });
    }

    const isUserOnline = req.app?.get("isUserOnline");
    return res.status(200).json({
      success: true,
      data: formatGroupPayload(group, { viewerUserId: currentUserId, isUserOnline }),
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: "Failed to load group details",
      error: error.message,
    });
  }
};

/**
 * PATCH /groups/:groupId - Update group name, description, avatar, or admin permissions.
 */
const updateGroupInfo = async (req, res) => {
  try {
    const currentUserId = req.user?.userId;
    const { groupId } = req.params;
    if (!currentUserId || !mongoose.Types.ObjectId.isValid(currentUserId)) {
      return res.status(401).json({ success: false, message: "Unauthorized" });
    }
    if (!groupId || !mongoose.Types.ObjectId.isValid(groupId)) {
      return res.status(400).json({ success: false, message: "Invalid group ID" });
    }

    const group = await GroupModel.findById(groupId);
    if (!group || !isMemberOfGroup(group, currentUserId)) {
      return res.status(404).json({ success: false, message: "Group not found" });
    }

    const isAdmin = isAdminOfGroup(group, currentUserId);
    const hasPermissionChange =
      req.body?.onlyAdminsCanSend !== undefined ||
      req.body?.onlyAdminsCanEditInfo !== undefined ||
      req.body?.disappearingDuration !== undefined;

    if (hasPermissionChange && !isAdmin) {
      return res.status(403).json({
        success: false,
        message: "Only group admins can change group permissions.",
      });
    }

    if (group.onlyAdminsCanEditInfo && !isAdmin) {
      return res.status(403).json({
        success: false,
        message: "Only group admins can edit group info.",
      });
    }

    const actor = await UserModel.findById(currentUserId, "fullName name").lean();
    const actorName = actor?.fullName || actor?.name || "Someone";
    const systemTexts = [];

    if (typeof req.body?.name === "string") {
      const nextName = req.body.name.trim();
      if (!nextName) {
        return res.status(400).json({ success: false, message: "Group name cannot be empty." });
      }
      if (nextName !== group.name) {
        group.name = nextName;
        systemTexts.push(`${actorName} changed the group name to "${nextName}"`);
      }
    }

    if (typeof req.body?.description === "string") {
      group.description = req.body.description.trim();
    }

    if (req.body?.avatarUrl !== undefined) {
      const nextAvatar =
        typeof req.body.avatarUrl === "string" && req.body.avatarUrl.trim()
          ? req.body.avatarUrl.trim()
          : null;
      if (nextAvatar !== group.avatarUrl) {
        group.avatarUrl = nextAvatar;
        systemTexts.push(`${actorName} changed the group icon`);
      }
    }

    if (typeof req.body?.onlyAdminsCanSend === "boolean") {
      if (req.body.onlyAdminsCanSend !== group.onlyAdminsCanSend) {
        group.onlyAdminsCanSend = req.body.onlyAdminsCanSend;
        systemTexts.push(
          req.body.onlyAdminsCanSend
            ? `${actorName} changed settings so only admins can send messages`
            : `${actorName} changed settings so all members can send messages`
        );
      }
    }

    if (typeof req.body?.onlyAdminsCanEditInfo === "boolean") {
      group.onlyAdminsCanEditInfo = req.body.onlyAdminsCanEditInfo;
    }

    let disappearingChangedTo = null;
    if (req.body?.disappearingDuration !== undefined) {
      const nextDuration = Number(req.body.disappearingDuration);
      if (!ALLOWED_DISAPPEARING_DURATIONS.has(nextDuration)) {
        return res.status(400).json({
          success: false,
          message: "disappearingDuration must be 0, 86400, 604800, or 7776000",
        });
      }
      if (nextDuration !== (Number(group.disappearingDuration) || 0)) {
        group.disappearingDuration = nextDuration;
        disappearingChangedTo = nextDuration;
        const label = formatDisappearingDurationLabel(nextDuration);
        systemTexts.push(
          nextDuration > 0
            ? `${actorName} turned on disappearing messages (${label})`
            : `${actorName} turned off disappearing messages`
        );
      }
    }

    await group.save();

    const io = req.app?.get("io");
    const isUserOnline = req.app?.get("isUserOnline");

    for (const sysText of systemTexts) {
      await createSystemMessage({
        groupId: group._id,
        actorId: currentUserId,
        text: sysText,
        io,
        groupName: group.name,
        groupAvatar: group.avatarUrl,
      });
    }

    const populated = await fetchPopulatedGroup(group._id);
    const updatedPayload = formatGroupPayload(populated, {
      viewerUserId: currentUserId,
      isUserOnline,
      lastMessage: systemTexts[systemTexts.length - 1],
    });

    if (io) {
      io.to(getGroupRoomName(group._id)).emit("group_updated", updatedPayload);
      if (disappearingChangedTo !== null) {
        io.to(getGroupRoomName(group._id)).emit("disappearing_setting_updated", {
          chatId: group._id.toString(),
          groupId: group._id.toString(),
          durationSeconds: disappearingChangedTo,
          updatedBy: String(currentUserId),
          updatedAt: new Date().toISOString(),
        });
      }
    }

    return res.status(200).json({
      success: true,
      message: "Group updated successfully",
      data: updatedPayload,
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: "Failed to update group",
      error: error.message,
    });
  }
};

/**
 * POST /groups/:groupId/members - Add one or more members (Admin only).
 */
const addGroupMembers = async (req, res) => {
  try {
    const currentUserId = req.user?.userId;
    const { groupId } = req.params;
    if (!currentUserId || !mongoose.Types.ObjectId.isValid(currentUserId)) {
      return res.status(401).json({ success: false, message: "Unauthorized" });
    }
    if (!groupId || !mongoose.Types.ObjectId.isValid(groupId)) {
      return res.status(400).json({ success: false, message: "Invalid group ID" });
    }

    const group = await GroupModel.findById(groupId);
    if (!group || !isMemberOfGroup(group, currentUserId)) {
      return res.status(404).json({ success: false, message: "Group not found" });
    }
    if (!isAdminOfGroup(group, currentUserId)) {
      return res.status(403).json({
        success: false,
        message: "Only group admins can add members.",
      });
    }

    const rawMemberIds = Array.isArray(req.body?.memberIds) ? req.body.memberIds : [];
    const existingSet = new Set(group.members.map((m) => m.userId.toString()));
    const candidateIds = Array.from(
      new Set(
        rawMemberIds
          .map((id) => String(id).trim())
          .filter((id) => mongoose.Types.ObjectId.isValid(id) && !existingSet.has(id))
      )
    );

    if (candidateIds.length === 0) {
      return res.status(400).json({
        success: false,
        message: "Select at least one new user to add.",
      });
    }

    const newUsers = await UserModel.find(
      { _id: { $in: candidateIds } },
      "fullName name"
    ).lean();

    if (newUsers.length === 0) {
      return res.status(404).json({ success: false, message: "No valid users found." });
    }

    const now = new Date();
    for (const u of newUsers) {
      group.members.push({ userId: u._id, role: "member", joinedAt: now });
    }
    await group.save();

    const io = req.app?.get("io");
    const isUserOnline = req.app?.get("isUserOnline");

    for (const u of newUsers) {
      joinUserSocketsToGroupRoom(io, u._id.toString(), group._id.toString());
    }

    const actor = await UserModel.findById(currentUserId, "fullName name").lean();
    const actorName = actor?.fullName || actor?.name || "Admin";
    const addedNames = newUsers.map((u) => u.fullName || u.name || "Member").join(", ");
    const sysText = `${actorName} added ${addedNames}`;

    await createSystemMessage({
      groupId: group._id,
      actorId: currentUserId,
      text: sysText,
      io,
      groupName: group.name,
      groupAvatar: group.avatarUrl,
    });

    const populated = await fetchPopulatedGroup(group._id);
    const updatedPayload = formatGroupPayload(populated, {
      viewerUserId: currentUserId,
      isUserOnline,
      lastMessage: sysText,
    });

    if (io) {
      io.to(getGroupRoomName(group._id)).emit("group_updated", updatedPayload);
      for (const u of newUsers) {
        const uid = u._id.toString();
        io.to(uid).emit(
          "group_created",
          formatGroupPayload(populated, {
            viewerUserId: uid,
            isUserOnline,
            lastMessage: sysText,
          })
        );
      }
    }

    return res.status(200).json({
      success: true,
      message: "Members added successfully",
      data: updatedPayload,
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: "Failed to add group members",
      error: error.message,
    });
  }
};

/**
 * DELETE /groups/:groupId/members/:memberId - Remove a member (admin) or leave group (self).
 */
const removeGroupMember = async (req, res) => {
  try {
    const currentUserId = req.user?.userId;
    const { groupId, memberId } = req.params;
    if (!currentUserId || !mongoose.Types.ObjectId.isValid(currentUserId)) {
      return res.status(401).json({ success: false, message: "Unauthorized" });
    }
    if (
      !groupId ||
      !mongoose.Types.ObjectId.isValid(groupId) ||
      !memberId ||
      !mongoose.Types.ObjectId.isValid(memberId)
    ) {
      return res.status(400).json({ success: false, message: "Invalid group or member ID" });
    }

    const group = await GroupModel.findById(groupId);
    if (!group || !isMemberOfGroup(group, currentUserId)) {
      return res.status(404).json({ success: false, message: "Group not found" });
    }

    const isSelfLeave = String(memberId) === String(currentUserId);
    if (!isSelfLeave && !isAdminOfGroup(group, currentUserId)) {
      return res.status(403).json({
        success: false,
        message: "Only group admins can remove members.",
      });
    }

    if (!isMemberOfGroup(group, memberId)) {
      return res.status(404).json({ success: false, message: "Member is not in this group." });
    }

    group.members = group.members.filter((m) => String(m.userId) !== String(memberId));

    const io = req.app?.get("io");
    const isUserOnline = req.app?.get("isUserOnline");

    if (group.members.length === 0) {
      await GroupModel.deleteOne({ _id: group._id });
      removeUserSocketsFromGroupRoom(io, memberId, group._id.toString());
      if (io) {
        io.to(String(memberId)).emit("group_removed", { groupId: group._id.toString() });
      }
      return res.status(200).json({
        success: true,
        message: "You left and the empty group was removed.",
        deletedGroup: true,
      });
    }

    // Ensure at least one admin remains if the last admin left
    const hasAdmin = group.members.some((m) => m.role === "admin");
    if (!hasAdmin && group.members.length > 0) {
      group.members[0].role = "admin";
    }

    await group.save();

    removeUserSocketsFromGroupRoom(io, memberId, group._id.toString());

    const [actor, target] = await Promise.all([
      UserModel.findById(currentUserId, "fullName name").lean(),
      UserModel.findById(memberId, "fullName name").lean(),
    ]);
    const actorName = actor?.fullName || actor?.name || "Member";
    const targetName = target?.fullName || target?.name || "Member";
    const sysText = isSelfLeave
      ? `${targetName} left`
      : `${actorName} removed ${targetName}`;

    await createSystemMessage({
      groupId: group._id,
      actorId: currentUserId,
      text: sysText,
      io,
      groupName: group.name,
      groupAvatar: group.avatarUrl,
    });

    const populated = await fetchPopulatedGroup(group._id);
    const updatedPayload = formatGroupPayload(populated, {
      viewerUserId: currentUserId,
      isUserOnline,
      lastMessage: sysText,
    });

    if (io) {
      io.to(String(memberId)).emit("group_removed", { groupId: group._id.toString() });
      io.to(getGroupRoomName(group._id)).emit("group_updated", updatedPayload);
    }

    return res.status(200).json({
      success: true,
      message: isSelfLeave ? "Left group successfully" : "Member removed successfully",
      data: updatedPayload,
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: "Failed to update group membership",
      error: error.message,
    });
  }
};

/**
 * PATCH /groups/:groupId/admins/:memberId - Promote or demote a member's admin role.
 */
const toggleGroupAdmin = async (req, res) => {
  try {
    const currentUserId = req.user?.userId;
    const { groupId, memberId } = req.params;
    if (!currentUserId || !mongoose.Types.ObjectId.isValid(currentUserId)) {
      return res.status(401).json({ success: false, message: "Unauthorized" });
    }
    if (
      !groupId ||
      !mongoose.Types.ObjectId.isValid(groupId) ||
      !memberId ||
      !mongoose.Types.ObjectId.isValid(memberId)
    ) {
      return res.status(400).json({ success: false, message: "Invalid group or member ID" });
    }

    const group = await GroupModel.findById(groupId);
    if (!group || !isMemberOfGroup(group, currentUserId)) {
      return res.status(404).json({ success: false, message: "Group not found" });
    }
    if (!isAdminOfGroup(group, currentUserId)) {
      return res.status(403).json({
        success: false,
        message: "Only group admins can change admin roles.",
      });
    }

    const memberEntry = group.members.find((m) => String(m.userId) === String(memberId));
    if (!memberEntry) {
      return res.status(404).json({ success: false, message: "Member not found in group." });
    }

    const makeAdmin =
      typeof req.body?.isAdmin === "boolean"
        ? req.body.isAdmin
        : memberEntry.role !== "admin";

    if (!makeAdmin) {
      const adminCount = group.members.filter((m) => m.role === "admin").length;
      if (adminCount <= 1 && memberEntry.role === "admin") {
        return res.status(400).json({
          success: false,
          message: "Group must have at least one admin.",
        });
      }
    }

    memberEntry.role = makeAdmin ? "admin" : "member";
    await group.save();

    const [actor, target] = await Promise.all([
      UserModel.findById(currentUserId, "fullName name").lean(),
      UserModel.findById(memberId, "fullName name").lean(),
    ]);
    const actorName = actor?.fullName || actor?.name || "Admin";
    const targetName = target?.fullName || target?.name || "Member";
    const sysText = makeAdmin
      ? `${actorName} made ${targetName} an admin`
      : `${actorName} dismissed ${targetName} as admin`;

    const io = req.app?.get("io");
    const isUserOnline = req.app?.get("isUserOnline");

    await createSystemMessage({
      groupId: group._id,
      actorId: currentUserId,
      text: sysText,
      io,
      groupName: group.name,
      groupAvatar: group.avatarUrl,
    });

    const populated = await fetchPopulatedGroup(group._id);
    const updatedPayload = formatGroupPayload(populated, {
      viewerUserId: currentUserId,
      isUserOnline,
      lastMessage: sysText,
    });

    if (io) {
      io.to(getGroupRoomName(group._id)).emit("group_updated", updatedPayload);
    }

    return res.status(200).json({
      success: true,
      message: makeAdmin ? "Member promoted to admin" : "Admin role removed",
      data: updatedPayload,
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: "Failed to update admin role",
      error: error.message,
    });
  }
};

/**
 * GET /groups/:groupId/messages - Fetch message history for a group and mark unread as seen.
 */
const getGroupMessages = async (req, res) => {
  try {
    const currentUserId = req.user?.userId;
    const { groupId } = req.params;
    if (!currentUserId || !mongoose.Types.ObjectId.isValid(currentUserId)) {
      return res.status(401).json({ success: false, message: "Unauthorized" });
    }
    if (!groupId || !mongoose.Types.ObjectId.isValid(groupId)) {
      return res.status(400).json({ success: false, message: "Invalid group ID" });
    }

    const group = await GroupModel.findById(groupId).lean();
    if (!group || !isMemberOfGroup(group, currentUserId)) {
      return res.status(404).json({ success: false, message: "Group not found" });
    }

    const currentObjId = new mongoose.Types.ObjectId(currentUserId);
    const now = new Date();

    // Mark unread incoming messages in this group as seen by current user
    const unreadDocs = await MessageModel.find(
      {
        groupId,
        senderId: { $ne: currentObjId },
        deletedFor: { $ne: currentObjId },
        "seenBy.userId": { $ne: currentObjId },
      },
      "_id senderId seenBy"
    ).lean();

    if (unreadDocs.length > 0) {
      const unreadIds = unreadDocs.map((d) => d._id);
      await Promise.all([
        MessageModel.updateMany(
          { _id: { $in: unreadIds }, "seenBy.userId": { $ne: currentObjId } },
          { $push: { seenBy: { userId: currentObjId, at: now } } }
        ),
        MessageModel.updateMany(
          { _id: { $in: unreadIds }, "deliveredTo.userId": { $ne: currentObjId } },
          { $push: { deliveredTo: { userId: currentObjId, at: now } } }
        ),
      ]);

      // Upgrade message status to "seen" if all other group members have now seen it
      const totalMembers = group.members.length;
      const fullySeenIds = unreadDocs
        .filter((doc) => {
          const seenSet = new Set(
            (doc.seenBy || []).map((s) => String(s.userId))
          );
          seenSet.add(String(currentUserId));
          return seenSet.size >= Math.max(1, totalMembers - 1);
        })
        .map((doc) => doc._id);

      if (fullySeenIds.length > 0) {
        await MessageModel.updateMany(
          { _id: { $in: fullySeenIds } },
          { $set: { status: "seen" } }
        );
      }

      const io = req.app?.get("io");
      if (io) {
        io.to(getGroupRoomName(groupId)).emit("group_messages_seen", {
          groupId: String(groupId),
          byUserId: String(currentUserId),
          messageIds: unreadDocs.map((d) => d._id.toString()),
          fullySeenIds: fullySeenIds.map((id) => id.toString()),
        });
      }
    }

    const messages = await MessageModel.find({
      groupId,
      deletedFor: { $ne: currentObjId },
      $or: [{ expiresAt: null }, { expiresAt: { $gt: now } }],
    })
      .populate("senderId", "fullName name avatarUrl userId")
      .sort({ createdAt: 1 })
      .lean();

    const formatted = messages.map((m) =>
      formatMessagePayload(m, {
        viewerUserId: currentUserId,
        groupName: group.name,
        groupAvatar: group.avatarUrl,
      })
    );

    return res.status(200).json({
      success: true,
      message: "Group messages fetched successfully",
      count: formatted.length,
      data: formatted,
    });
  } catch (error) {
    console.error("[GROUP API] Error fetching group messages:", error.message);
    return res.status(500).json({
      success: false,
      message: "Failed to fetch group messages",
      error: error.message,
    });
  }
};

module.exports = {
  getGroupRoomName,
  isMemberOfGroup,
  isAdminOfGroup,
  joinUserSocketsToGroupRoom,
  createGroup,
  getMyGroups,
  getGroupDetails,
  updateGroupInfo,
  addGroupMembers,
  removeGroupMember,
  toggleGroupAdmin,
  getGroupMessages,
};
