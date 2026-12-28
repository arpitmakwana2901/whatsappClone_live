const mongoose = require("mongoose");
const GroupModel = require("../model/groupModel");
const MessageModel = require("../model/messageModel");
const UserModel = require("../model/userModel");
const {
  ChatSettingModel,
  getConversationKey,
} = require("../model/chatSettingModel");
const { checkBlockStatus } = require("./blockService");
const {
  sendMessagePushNotification,
  sendGroupMessagePushNotification,
} = require("./pushService");
const {
  formatMessagePayload,
  formatReactions,
  getConversationPreviewText,
} = require("../utils/messageFormatter");

const EDIT_WINDOW_MS = 15 * 60 * 1000; // 15 minutes
const MAX_EDIT_TEXT_LENGTH = 2000;
const MAX_REPLY_TEXT_LENGTH = 4000;
const MAX_PINNED_MESSAGES_PER_CHAT = 3;

const verifyMessageParticipant = async (msg, userStr) => {
  const senderStr = msg.senderId ? msg.senderId.toString() : "";
  const receiverStr = msg.receiverId ? msg.receiverId.toString() : "";
  const groupStr = msg.groupId ? msg.groupId.toString() : null;

  if (groupStr) {
    const group = await GroupModel.findById(groupStr, "members").lean();
    if (!group || !Array.isArray(group.members)) {
      return { allowed: false, isGroupAdmin: false, groupStr, senderStr, receiverStr };
    }
    const member = group.members.find((m) => String(m.userId) === userStr);
    return {
      allowed: Boolean(member),
      isGroupAdmin: member?.role === "admin",
      groupStr,
      senderStr,
      receiverStr,
    };
  }

  return {
    allowed: userStr === senderStr || userStr === receiverStr,
    isGroupAdmin: false,
    groupStr: null,
    senderStr,
    receiverStr,
  };
};

/**
 * Shared business logic for deleting a message ("for_me" or "for_everyone")
 * and broadcasting the update over Socket.IO.
 */
const deleteMessageAction = async ({ messageId, userId, deleteType, io }) => {
  if (!messageId || !mongoose.Types.ObjectId.isValid(messageId)) {
    return { success: false, status: 400, message: "Invalid message ID" };
  }
  if (!userId || !mongoose.Types.ObjectId.isValid(userId)) {
    return { success: false, status: 401, message: "Unauthorized user" };
  }
  if (deleteType !== "for_me" && deleteType !== "for_everyone") {
    return { success: false, status: 400, message: "Invalid deleteType" };
  }

  const msg = await MessageModel.findById(messageId);
  if (!msg) {
    return { success: false, status: 404, message: "Message not found" };
  }

  const userStr = userId.toString();
  const { allowed, isGroupAdmin, groupStr, senderStr, receiverStr } =
    await verifyMessageParticipant(msg, userStr);

  if (!allowed) {
    return { success: false, status: 403, message: "Not authorized to delete this message" };
  }

  if (deleteType === "for_everyone") {
    if (userStr !== senderStr && !(groupStr && isGroupAdmin)) {
      return {
        success: false,
        status: 403,
        message: "Only the sender or a group admin can delete a message for everyone",
      };
    }

    const wasLiveLocation = Boolean(msg.messageType === "location" && msg.location?.isLive);

    msg.isDeletedForEveryone = true;
    msg.text = "";
    msg.mediaUrl = null;
    msg.fileName = null;
    msg.fileSize = null;
    msg.mimeType = null;
    msg.audioDuration = null;
    msg.waveform = undefined;
    msg.location = null;
    msg.replyTo = null;
    msg.reactions = [];
    msg.isEdited = false;
    msg.editedAt = null;
    msg.isPinned = false;
    msg.pinnedAt = null;
    msg.pinnedBy = null;
    msg.isViewOnce = false;
    msg.viewedBy = [];
    msg.viewOnceOpenedAt = null;
    await msg.save();

    const payload = {
      messageId: msg._id.toString(),
      deleteType: "for_everyone",
      senderId: senderStr,
      receiverId: receiverStr,
      groupId: groupStr,
    };

    if (io) {
      if (groupStr) {
        io.to(`group:${groupStr}`).emit("message_deleted", payload);
        if (wasLiveLocation) {
          io.to(`group:${groupStr}`).emit("live_location:stopped", {
            messageId: msg._id.toString(),
            senderId: senderStr,
            receiverId: receiverStr,
            groupId: groupStr,
            location: null,
          });
        }
      } else {
        io.to(senderStr).emit("message_deleted", payload);
        if (receiverStr && receiverStr !== senderStr) {
          io.to(receiverStr).emit("message_deleted", payload);
        }
        if (wasLiveLocation) {
          io.to(senderStr).emit("live_location:stopped", {
            messageId: msg._id.toString(),
            senderId: senderStr,
            receiverId: receiverStr,
            groupId: groupStr,
            location: null,
          });
          if (receiverStr && receiverStr !== senderStr) {
            io.to(receiverStr).emit("live_location:stopped", {
              messageId: msg._id.toString(),
              senderId: senderStr,
              receiverId: receiverStr,
              groupId: groupStr,
              location: null,
            });
          }
        }
      }
    }

    return { success: true, status: 200, data: payload };
  }

  // deleteType === "for_me"
  await MessageModel.updateOne(
    { _id: msg._id },
    { $addToSet: { deletedFor: new mongoose.Types.ObjectId(userStr) } }
  );

  const payload = {
    messageId: msg._id.toString(),
    deleteType: "for_me",
    userId: userStr,
    senderId: senderStr,
    receiverId: receiverStr,
    groupId: groupStr,
  };

  if (io) {
    io.to(userStr).emit("message_deleted", payload);
  }

  return { success: true, status: 200, data: payload };
};

/**
 * Shared business logic for toggling/updating an emoji reaction on a message
 * and broadcasting the updated reactions list over Socket.IO.
 */
const reactMessageAction = async ({ messageId, userId, emoji, io }) => {
  if (!messageId || !mongoose.Types.ObjectId.isValid(messageId)) {
    return { success: false, status: 400, message: "Invalid message ID" };
  }
  if (!userId || !mongoose.Types.ObjectId.isValid(userId)) {
    return { success: false, status: 401, message: "Unauthorized user" };
  }

  const cleanEmoji = typeof emoji === "string" ? emoji.trim() : "";
  if (!cleanEmoji || cleanEmoji.length > 16) {
    return { success: false, status: 400, message: "Invalid emoji reaction" };
  }

  const msg = await MessageModel.findById(messageId);
  if (!msg) {
    return { success: false, status: 404, message: "Message not found" };
  }

  const userStr = userId.toString();
  const { allowed, groupStr, senderStr, receiverStr } =
    await verifyMessageParticipant(msg, userStr);

  if (!allowed) {
    return { success: false, status: 403, message: "Not authorized to react to this message" };
  }

  if (msg.isDeletedForEveryone) {
    return { success: false, status: 400, message: "Cannot react to a deleted message" };
  }

  if (!Array.isArray(msg.reactions)) {
    msg.reactions = [];
  }

  const existingIndex = msg.reactions.findIndex(
    (r) => r.userId && r.userId.toString() === userStr
  );

  if (existingIndex !== -1) {
    if (msg.reactions[existingIndex].emoji === cleanEmoji) {
      msg.reactions.splice(existingIndex, 1);
    } else {
      msg.reactions[existingIndex].emoji = cleanEmoji;
    }
  } else {
    msg.reactions.push({
      userId: new mongoose.Types.ObjectId(userStr),
      emoji: cleanEmoji,
    });
  }

  await msg.save();

  const reactions = formatReactions(msg.reactions);
  const payload = {
    messageId: msg._id.toString(),
    reactions,
    senderId: senderStr,
    receiverId: receiverStr,
    groupId: groupStr,
  };

  if (io) {
    if (groupStr) {
      io.to(`group:${groupStr}`).emit("message_reaction_updated", payload);
    } else {
      io.to(senderStr).emit("message_reaction_updated", payload);
      if (receiverStr && receiverStr !== senderStr) {
        io.to(receiverStr).emit("message_reaction_updated", payload);
      }
    }
  }

  return { success: true, status: 200, data: payload };
};

/**
 * Edit a sent text message within the 15-minute edit window and broadcast via Socket.IO.
 */
const editMessageAction = async ({ messageId, userId, text, io }) => {
  if (!messageId || !mongoose.Types.ObjectId.isValid(messageId)) {
    return { success: false, status: 400, message: "Invalid message ID" };
  }
  if (!userId || !mongoose.Types.ObjectId.isValid(userId)) {
    return { success: false, status: 401, message: "Unauthorized user" };
  }

  const cleanText = typeof text === "string" ? text.trim() : "";
  if (!cleanText) {
    return { success: false, status: 400, message: "Edited message text cannot be empty" };
  }
  if (cleanText.length > MAX_EDIT_TEXT_LENGTH) {
    return {
      success: false,
      status: 400,
      message: `Message cannot exceed ${MAX_EDIT_TEXT_LENGTH} characters`,
    };
  }

  const msg = await MessageModel.findById(messageId);
  if (!msg) {
    return { success: false, status: 404, message: "Message not found" };
  }

  const userStr = userId.toString();
  const { allowed, groupStr, senderStr, receiverStr } =
    await verifyMessageParticipant(msg, userStr);

  if (!allowed || userStr !== senderStr) {
    return {
      success: false,
      status: 403,
      message: "Only the sender can edit this message",
    };
  }

  if (msg.isDeletedForEveryone) {
    return { success: false, status: 400, message: "Cannot edit a deleted message" };
  }

  if (msg.isViewOnce) {
    return { success: false, status: 400, message: "View-once messages cannot be edited" };
  }

  if ((msg.messageType || "text") !== "text") {
    return { success: false, status: 400, message: "Only text messages can be edited" };
  }

  if (msg.expiresAt && new Date(msg.expiresAt).getTime() <= Date.now()) {
    return { success: false, status: 410, message: "This disappearing message has expired" };
  }

  const elapsedMs = Date.now() - new Date(msg.createdAt).getTime();
  if (elapsedMs > EDIT_WINDOW_MS) {
    return {
      success: false,
      status: 400,
      message: "Messages can only be edited within 15 minutes of sending",
    };
  }

  const editedAt = new Date();
  msg.text = cleanText;
  msg.isEdited = true;
  msg.editedAt = editedAt;
  await msg.save();

  const payload = {
    messageId: msg._id.toString(),
    text: cleanText,
    isEdited: true,
    editedAt: editedAt.toISOString(),
    senderId: senderStr,
    receiverId: receiverStr,
    groupId: groupStr,
  };

  if (io) {
    if (groupStr) {
      io.to(`group:${groupStr}`).emit("message_edited", payload);
    } else {
      io.to(senderStr).emit("message_edited", payload);
      if (receiverStr && receiverStr !== senderStr) {
        io.to(receiverStr).emit("message_edited", payload);
      }
    }
  }

  return { success: true, status: 200, data: payload };
};

/**
 * Mark a view-once photo or video as opened by a recipient so it auto-expires after 1 view.
 */
const openViewOnceMessageAction = async ({ messageId, userId, io }) => {
  if (!messageId || !mongoose.Types.ObjectId.isValid(messageId)) {
    return { success: false, status: 400, message: "Invalid message ID" };
  }
  if (!userId || !mongoose.Types.ObjectId.isValid(userId)) {
    return { success: false, status: 401, message: "Unauthorized user" };
  }

  const msg = await MessageModel.findById(messageId);
  if (!msg) {
    return { success: false, status: 404, message: "Message not found" };
  }

  const userStr = userId.toString();
  const { allowed, groupStr, senderStr, receiverStr } =
    await verifyMessageParticipant(msg, userStr);

  if (!allowed) {
    return {
      success: false,
      status: 403,
      message: "Not authorized to view this message",
    };
  }

  if (msg.isDeletedForEveryone || !msg.isViewOnce) {
    return {
      success: false,
      status: 400,
      message: "This message is not a view-once media item",
    };
  }

  if (msg.expiresAt && new Date(msg.expiresAt).getTime() <= Date.now()) {
    return { success: false, status: 410, message: "This message has expired" };
  }

  if (userStr === senderStr) {
    return {
      success: false,
      status: 403,
      message: "Sender cannot re-open their own view-once media",
    };
  }

  if (!Array.isArray(msg.viewedBy)) {
    msg.viewedBy = [];
  }

  const alreadyViewedByUser = msg.viewedBy.some(
    (entry) => entry && String(entry.userId) === userStr
  );
  const alreadyViewedInDirect = !groupStr && msg.viewedBy.length > 0;

  if (alreadyViewedByUser || alreadyViewedInDirect) {
    return {
      success: false,
      status: 410,
      message: "This view-once media has already expired",
      alreadyOpened: true,
    };
  }

  const now = new Date();
  msg.viewedBy.push({
    userId: new mongoose.Types.ObjectId(userStr),
    at: now,
  });
  if (!msg.viewOnceOpenedAt) {
    msg.viewOnceOpenedAt = now;
  }
  await msg.save();

  const payload = {
    messageId: msg._id.toString(),
    openedBy: userStr,
    viewOnceOpenedAt: msg.viewOnceOpenedAt.toISOString(),
    senderId: senderStr,
    receiverId: receiverStr,
    groupId: groupStr,
  };

  if (io) {
    io.to(senderStr).emit("message_view_once_opened", payload);
    if (groupStr) {
      io.to(userStr).emit("message_view_once_opened", payload);
    } else if (receiverStr && receiverStr !== senderStr) {
      io.to(receiverStr).emit("message_view_once_opened", payload);
    }
  }

  return { success: true, status: 200, data: payload };
};

/**
 * Mark unread messages in a direct chat or group as seen and notify senders over Socket.IO.
 */
const markConversationSeenAction = async ({
  userId,
  contactId,
  groupId,
  messageId,
  io,
}) => {
  if (!userId || !mongoose.Types.ObjectId.isValid(userId)) {
    return { success: false, status: 401, message: "Unauthorized user" };
  }

  const userStr = String(userId);
  const currentObjId = new mongoose.Types.ObjectId(userStr);

  if (groupId && mongoose.Types.ObjectId.isValid(groupId)) {
    const groupStr = String(groupId);
    const group = await GroupModel.findById(groupStr, "members").lean();
    if (
      !group ||
      !Array.isArray(group.members) ||
      !group.members.some((m) => String(m.userId) === userStr)
    ) {
      return { success: false, status: 403, message: "Not a member of this group" };
    }

    const query = {
      groupId: groupStr,
      senderId: { $ne: currentObjId },
      "seenBy.userId": { $ne: currentObjId },
    };
    if (messageId && mongoose.Types.ObjectId.isValid(messageId)) {
      query._id = messageId;
    }

    const unreadDocs = await MessageModel.find(query, "_id senderId seenBy").lean();
    if (unreadDocs.length === 0) {
      return { success: true, status: 200, modifiedCount: 0 };
    }

    const now = new Date();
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

    const totalMembers = group.members.length;
    const fullySeenDocs = unreadDocs.filter((doc) => {
      const seenSet = new Set((doc.seenBy || []).map((s) => String(s.userId)));
      seenSet.add(userStr);
      return seenSet.size >= Math.max(1, totalMembers - 1);
    });

    if (fullySeenDocs.length > 0) {
      await MessageModel.updateMany(
        { _id: { $in: fullySeenDocs.map((d) => d._id) } },
        { $set: { status: "seen" } }
      );

      if (io) {
        const bySender = new Map();
        for (const doc of fullySeenDocs) {
          const sId = doc.senderId.toString();
          if (!bySender.has(sId)) bySender.set(sId, []);
          bySender.get(sId).push(doc._id.toString());
        }
        for (const [sId, msgIds] of bySender.entries()) {
          io.to(sId).emit("messages_seen", {
            byUserId: userStr,
            senderId: sId,
            groupId: groupStr,
            messageIds: msgIds,
            status: "seen",
          });
        }
      }
    }

    if (io) {
      io.to(`group:${groupStr}`).emit("group_messages_seen", {
        groupId: groupStr,
        byUserId: userStr,
        messageIds: unreadIds.map((id) => id.toString()),
        fullySeenIds: fullySeenDocs.map((d) => d._id.toString()),
      });
    }

    return {
      success: true,
      status: 200,
      modifiedCount: unreadIds.length,
    };
  }

  const query = {
    groupId: null,
    receiverId: currentObjId,
    status: { $ne: "seen" },
  };
  if (contactId && mongoose.Types.ObjectId.isValid(contactId)) {
    query.senderId = new mongoose.Types.ObjectId(String(contactId));
  } else if (messageId && mongoose.Types.ObjectId.isValid(messageId)) {
    query._id = new mongoose.Types.ObjectId(String(messageId));
  } else {
    return {
      success: false,
      status: 400,
      message: "contactId, groupId, or messageId is required",
    };
  }

  const unreadMessages = await MessageModel.find(query, "_id senderId").lean();
  if (unreadMessages.length === 0) {
    return { success: true, status: 200, modifiedCount: 0 };
  }

  const messageIds = unreadMessages.map((m) => m._id.toString());
  const senderIds = [...new Set(unreadMessages.map((m) => m.senderId.toString()))];

  const reader = await UserModel.findById(userStr, "showReadReceipts").lean();
  const showReadReceipts = reader?.showReadReceipts !== false;

  await MessageModel.updateMany(
    { _id: { $in: unreadMessages.map((m) => m._id) } },
    {
      $set: {
        status: "seen",
        readReceiptSuppressed: !showReadReceipts,
      },
    }
  );

  if (io && showReadReceipts) {
    for (const sId of senderIds) {
      io.to(sId).emit("messages_seen", {
        byUserId: userStr,
        senderId: sId,
        receiverId: userStr,
        messageIds,
        status: "seen",
      });
    }
  }

  return {
    success: true,
    status: 200,
    modifiedCount: unreadMessages.length,
  };
};

/**
 * Send a text message (used for notification inline replies and REST fallback),
 * persisting to MongoDB, syncing via Socket.IO, and dispatching push notifications.
 */
const sendTextMessageAction = async ({
  senderId,
  receiverId,
  groupId,
  text,
  clientTempId,
  replyToMessageId,
  markAsRead = true,
  io,
}) => {
  if (!senderId || !mongoose.Types.ObjectId.isValid(senderId)) {
    return { success: false, status: 401, message: "Unauthorized user" };
  }

  const senderStr = String(senderId);
  const cleanText = typeof text === "string" ? text.trim() : "";
  if (!cleanText) {
    return { success: false, status: 400, message: "Message text cannot be empty" };
  }
  if (cleanText.length > MAX_REPLY_TEXT_LENGTH) {
    return {
      success: false,
      status: 400,
      message: `Message cannot exceed ${MAX_REPLY_TEXT_LENGTH} characters`,
    };
  }

  const cleanGroupId =
    groupId && String(groupId).trim() ? String(groupId).trim() : null;
  const cleanReceiverId =
    receiverId && String(receiverId).trim() ? String(receiverId).trim() : null;
  const cleanClientTempId =
    typeof clientTempId === "string" && clientTempId.trim()
      ? clientTempId.trim().slice(0, 120)
      : null;

  if (!cleanGroupId && !cleanReceiverId) {
    return {
      success: false,
      status: 400,
      message: "receiverId or groupId is required",
    };
  }
  if (cleanGroupId && !mongoose.Types.ObjectId.isValid(cleanGroupId)) {
    return { success: false, status: 400, message: "Invalid group ID format" };
  }
  if (!cleanGroupId && !mongoose.Types.ObjectId.isValid(cleanReceiverId)) {
    return { success: false, status: 400, message: "Invalid receiver ID format" };
  }

  // Idempotency check so duplicate foreground/background triggers never double-send
  if (cleanClientTempId) {
    const existingMessage = await MessageModel.findOne({
      senderId: senderStr,
      clientTempId: cleanClientTempId,
    }).lean();

    if (existingMessage) {
      if (markAsRead) {
        await markConversationSeenAction({
          userId: senderStr,
          contactId: cleanGroupId ? undefined : cleanReceiverId,
          groupId: cleanGroupId,
          io,
        }).catch(() => {});
      }

      return {
        success: true,
        status: 200,
        duplicate: true,
        data: formatMessagePayload(existingMessage, {
          clientTempId: cleanClientTempId,
          viewerUserId: senderStr,
        }),
      };
    }
  }

  // Optional quoted reply metadata when replying to a specific message in the same chat
  let replyToPayload = null;
  if (replyToMessageId && mongoose.Types.ObjectId.isValid(replyToMessageId)) {
    const targetMsg = await MessageModel.findById(replyToMessageId)
      .populate("senderId", "fullName name")
      .lean();
    if (targetMsg && !targetMsg.isDeletedForEveryone) {
      const targetGroupStr = targetMsg.groupId ? String(targetMsg.groupId) : null;
      const targetSenderStr = targetMsg.senderId?._id
        ? String(targetMsg.senderId._id)
        : targetMsg.senderId
          ? String(targetMsg.senderId)
          : "";
      const targetReceiverStr = targetMsg.receiverId
        ? String(targetMsg.receiverId)
        : "";
      const belongsToConversation = cleanGroupId
        ? targetGroupStr === cleanGroupId
        : !targetGroupStr &&
          ((targetSenderStr === cleanReceiverId && targetReceiverStr === senderStr) ||
            (targetSenderStr === senderStr && targetReceiverStr === cleanReceiverId));

      if (belongsToConversation) {
        const quotedSenderName =
          targetMsg.senderId?.fullName || targetMsg.senderId?.name || "";
        replyToPayload = {
          messageId: targetMsg._id,
          senderId: targetSenderStr || undefined,
          senderName: String(quotedSenderName).slice(0, 120),
          text: String(getConversationPreviewText(targetMsg) || "").slice(0, 500),
          messageType: targetMsg.messageType || "text",
        };
      }
    }
  }

  const now = new Date();

  if (cleanGroupId) {
    const group = await GroupModel.findById(cleanGroupId).lean();
    if (!group) {
      return { success: false, status: 404, message: "Group not found" };
    }
    const memberEntry = (group.members || []).find(
      (m) => String(m.userId) === senderStr
    );
    if (!memberEntry) {
      return {
        success: false,
        status: 403,
        message: "You are not a member of this group",
      };
    }
    if (group.onlyAdminsCanSend && memberEntry.role !== "admin") {
      return {
        success: false,
        status: 403,
        message: "Only group admins can send messages in this group",
      };
    }

    const groupDisappearingDuration = Number(group.disappearingDuration) || 0;
    const groupExpiresAt =
      groupDisappearingDuration > 0
        ? new Date(now.getTime() + groupDisappearingDuration * 1000)
        : null;

    const newGroupMsg = new MessageModel({
      senderId: senderStr,
      receiverId: null,
      groupId: cleanGroupId,
      text: cleanText,
      messageType: "text",
      clientTempId: cleanClientTempId,
      replyTo: replyToPayload,
      disappearingDuration: groupDisappearingDuration,
      expiresAt: groupExpiresAt,
      status: "sent",
      seenBy: [{ userId: senderStr, at: now }],
      createdAt: now,
    });

    const savedGroupMsg = await newGroupMsg.save();
    await GroupModel.updateOne(
      { _id: cleanGroupId },
      { $set: { lastMessageAt: savedGroupMsg.createdAt } }
    );

    const senderProfile = await UserModel.findById(
      senderStr,
      "fullName name userId email avatarUrl about"
    ).lean();

    const senderGroupPayload = formatMessagePayload(savedGroupMsg, {
      clientTempId: cleanClientTempId || undefined,
      viewerUserId: senderStr,
      senderName: senderProfile?.fullName || senderProfile?.name || "Member",
      senderAvatar: senderProfile?.avatarUrl || null,
      senderHandle: senderProfile?.userId || "",
      groupName: group.name,
      groupAvatar: group.avatarUrl || null,
    });

    const groupPayload = formatMessagePayload(savedGroupMsg, {
      clientTempId: cleanClientTempId || undefined,
      senderName: senderProfile?.fullName || senderProfile?.name || "Member",
      senderAvatar: senderProfile?.avatarUrl || null,
      senderHandle: senderProfile?.userId || "",
      groupName: group.name,
      groupAvatar: group.avatarUrl || null,
    });

    if (io) {
      io.to(senderStr).emit("message_sent", senderGroupPayload);
      io.to(`group:${cleanGroupId}`).except(senderStr).emit("receive_message", groupPayload);

      const recipientIds = (group.members || [])
        .map((m) => String(m.userId))
        .filter((uid) => uid !== senderStr);

      for (const memberUid of recipientIds) {
        const memberRoomSize = io.sockets.adapter.rooms.get(memberUid)?.size || 0;
        if (memberRoomSize === 0) {
          sendGroupMessagePushNotification({
            senderId: senderStr,
            receiverId: memberUid,
            group,
            messagePayload: groupPayload,
            savedMessage: savedGroupMsg,
            sender: senderProfile,
          }).catch(() => {});
        } else {
          const fallbackTimer = setTimeout(async () => {
            try {
              const latest = await MessageModel.findById(savedGroupMsg._id, "deliveredTo").lean();
              const hasDelivered = Boolean(
                latest?.deliveredTo?.some((d) => String(d.userId) === memberUid)
              );
              if (!hasDelivered) {
                await sendGroupMessagePushNotification({
                  senderId: senderStr,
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
    }

    if (markAsRead) {
      await markConversationSeenAction({
        userId: senderStr,
        groupId: cleanGroupId,
        io,
      }).catch(() => {});
    }

    return {
      success: true,
      status: 201,
      data: senderGroupPayload,
    };
  }

  // Direct message branch
  const receiverExists = await UserModel.exists({ _id: cleanReceiverId });
  if (!receiverExists) {
    return { success: false, status: 404, message: "Receiver not found" };
  }

  const blockStatus = await checkBlockStatus(senderStr, cleanReceiverId);
  if (blockStatus.isBlocked) {
    return {
      success: false,
      status: 403,
      message: blockStatus.blockedByMe
        ? "You have blocked this contact. Unblock to send messages."
        : "You cannot send messages to this contact.",
    };
  }

  const conversationKey = getConversationKey(senderStr, cleanReceiverId);
  const chatSetting = conversationKey
    ? await ChatSettingModel.findOne({ conversationKey }, "disappearingDuration").lean()
    : null;
  const directDisappearingDuration = Number(chatSetting?.disappearingDuration) || 0;
  const directExpiresAt =
    directDisappearingDuration > 0
      ? new Date(now.getTime() + directDisappearingDuration * 1000)
      : null;

  const newMessage = new MessageModel({
    senderId: senderStr,
    receiverId: cleanReceiverId,
    text: cleanText,
    messageType: "text",
    clientTempId: cleanClientTempId,
    replyTo: replyToPayload,
    disappearingDuration: directDisappearingDuration,
    expiresAt: directExpiresAt,
    status: "sent",
    createdAt: now,
  });

  const savedMessage = await newMessage.save();

  const senderMessagePayload = formatMessagePayload(savedMessage, {
    clientTempId: cleanClientTempId || undefined,
    viewerUserId: senderStr,
  });
  const messagePayload = formatMessagePayload(savedMessage, {
    clientTempId: cleanClientTempId || undefined,
  });

  if (io) {
    io.to(senderStr).emit("message_sent", senderMessagePayload);

    if (cleanReceiverId !== senderStr) {
      const senderProfile = await UserModel.findById(
        senderStr,
        "fullName userId email avatarUrl about"
      ).lean();

      if (senderProfile) {
        messagePayload.senderName = senderProfile.fullName || "New Message";
        messagePayload.senderEmail = senderProfile.email || "";
        messagePayload.senderAvatar = senderProfile.avatarUrl || "";
        messagePayload.senderAbout = senderProfile.about || "";
        messagePayload.senderHandle = senderProfile.userId || "";
      }

      io.to(cleanReceiverId).emit("receive_message", messagePayload);

      const activeCount = io.sockets.adapter.rooms.get(cleanReceiverId)?.size || 0;
      if (activeCount > 0) {
        const fallbackTimer = setTimeout(async () => {
          try {
            const latest = await MessageModel.findById(savedMessage._id)
              .select("status")
              .lean();
            if (latest && latest.status === "sent") {
              await sendMessagePushNotification({
                senderId: senderStr,
                receiverId: cleanReceiverId,
                messagePayload,
                savedMessage,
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
      } else {
        sendMessagePushNotification({
          senderId: senderStr,
          receiverId: cleanReceiverId,
          messagePayload,
          savedMessage,
          sender: senderProfile,
        }).catch(() => {});
      }
    }
  } else if (cleanReceiverId !== senderStr) {
    sendMessagePushNotification({
      senderId: senderStr,
      receiverId: cleanReceiverId,
      messagePayload,
      savedMessage,
    }).catch(() => {});
  }

  if (markAsRead) {
    await markConversationSeenAction({
      userId: senderStr,
      contactId: cleanReceiverId,
      io,
    }).catch(() => {});
  }

  return {
    success: true,
    status: 201,
    data: senderMessagePayload,
  };
};

/**
 * Pin or unpin a message inside a 1-on-1 or group chat and broadcast via Socket.IO.
 * Keeps up to MAX_PINNED_MESSAGES_PER_CHAT (3) pinned messages per conversation by
 * automatically unpinning the oldest pinned item when a 4th message is pinned.
 */
const pinMessageAction = async ({ messageId, userId, pin, io }) => {
  if (!messageId || !mongoose.Types.ObjectId.isValid(messageId)) {
    return { success: false, status: 400, message: "Invalid message ID" };
  }
  if (!userId || !mongoose.Types.ObjectId.isValid(userId)) {
    return { success: false, status: 401, message: "Unauthorized user" };
  }

  const msg = await MessageModel.findById(messageId);
  if (!msg) {
    return { success: false, status: 404, message: "Message not found" };
  }

  const userStr = userId.toString();
  const { allowed, groupStr, senderStr, receiverStr } =
    await verifyMessageParticipant(msg, userStr);

  if (!allowed) {
    return {
      success: false,
      status: 403,
      message: "Not authorized to pin messages in this chat",
    };
  }

  if (
    msg.isDeletedForEveryone ||
    (Array.isArray(msg.deletedFor) &&
      msg.deletedFor.some((id) => String(id) === userStr))
  ) {
    return {
      success: false,
      status: 400,
      message: "Cannot pin a deleted message",
    };
  }

  if (msg.isViewOnce) {
    return {
      success: false,
      status: 400,
      message: "View-once messages cannot be pinned",
    };
  }

  if ((msg.messageType || "text") === "system") {
    return {
      success: false,
      status: 400,
      message: "System messages cannot be pinned",
    };
  }

  if (msg.expiresAt && new Date(msg.expiresAt).getTime() <= Date.now()) {
    return {
      success: false,
      status: 410,
      message: "This disappearing message has expired",
    };
  }

  if (!groupStr && senderStr && receiverStr && senderStr !== receiverStr) {
    const blockStatus = await checkBlockStatus(senderStr, receiverStr);
    if (blockStatus.isBlocked) {
      return {
        success: false,
        status: 403,
        message: "Cannot pin messages in a blocked chat",
      };
    }
  }

  const nextPinned = typeof pin === "boolean" ? pin : !Boolean(msg.isPinned);
  const now = new Date();
  const unpinnedMessageIds = [];

  if (nextPinned && !msg.isPinned) {
    const conversationFilter = groupStr
      ? { groupId: new mongoose.Types.ObjectId(groupStr) }
      : {
          groupId: null,
          $or: [
            { senderId: msg.senderId, receiverId: msg.receiverId },
            { senderId: msg.receiverId, receiverId: msg.senderId },
          ],
        };

    const existingPinned = await MessageModel.find(
      {
        ...conversationFilter,
        _id: { $ne: msg._id },
        isPinned: true,
        isDeletedForEveryone: { $ne: true },
        $or: [{ expiresAt: null }, { expiresAt: { $gt: now } }],
      },
      "_id pinnedAt createdAt"
    )
      .sort({ pinnedAt: 1, createdAt: 1 })
      .lean();

    if (existingPinned.length >= MAX_PINNED_MESSAGES_PER_CHAT) {
      const excessCount =
        existingPinned.length - (MAX_PINNED_MESSAGES_PER_CHAT - 1);
      const toUnpin = existingPinned.slice(0, Math.max(0, excessCount));
      const toUnpinIds = toUnpin.map((doc) => doc._id);
      if (toUnpinIds.length > 0) {
        await MessageModel.updateMany(
          { _id: { $in: toUnpinIds } },
          { $set: { isPinned: false, pinnedAt: null, pinnedBy: null } }
        );
        for (const id of toUnpinIds) {
          unpinnedMessageIds.push(id.toString());
        }
      }
    }

    msg.isPinned = true;
    msg.pinnedAt = now;
    msg.pinnedBy = new mongoose.Types.ObjectId(userStr);
    await msg.save();
  } else if (!nextPinned && msg.isPinned) {
    msg.isPinned = false;
    msg.pinnedAt = null;
    msg.pinnedBy = null;
    await msg.save();
  }

  const actor = await UserModel.findById(userStr, "fullName name").lean();
  const payload = {
    messageId: msg._id.toString(),
    isPinned: Boolean(msg.isPinned),
    pinnedAt: msg.pinnedAt ? msg.pinnedAt.toISOString() : null,
    pinnedBy: msg.pinnedBy ? msg.pinnedBy.toString() : null,
    pinnedByName: actor?.fullName || actor?.name || "",
    unpinnedMessageIds,
    senderId: senderStr,
    receiverId: receiverStr,
    groupId: groupStr,
  };

  if (io) {
    if (groupStr) {
      io.to(`group:${groupStr}`).emit("message_pin_updated", payload);
    } else {
      io.to(senderStr).emit("message_pin_updated", payload);
      if (receiverStr && receiverStr !== senderStr) {
        io.to(receiverStr).emit("message_pin_updated", payload);
      }
    }
  }

  return { success: true, status: 200, data: payload };
};

module.exports = {
  EDIT_WINDOW_MS,
  MAX_PINNED_MESSAGES_PER_CHAT,
  deleteMessageAction,
  editMessageAction,
  markConversationSeenAction,
  openViewOnceMessageAction,
  pinMessageAction,
  reactMessageAction,
  sendTextMessageAction,
};
