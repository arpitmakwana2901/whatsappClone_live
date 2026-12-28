const mongoose = require("mongoose");
const MessageModel = require("../model/messageModel");
const UserModel = require("../model/userModel");
const {
  ChatSettingModel,
  ALLOWED_DISAPPEARING_DURATIONS,
  getConversationKey,
  formatDisappearingDurationLabel,
} = require("../model/chatSettingModel");
const { checkBlockStatus } = require("../services/blockService");
const {
  formatMessagePayload,
  getConversationPreviewText,
} = require("../utils/messageFormatter");
const {
  deleteMessageAction,
  editMessageAction,
  markConversationSeenAction,
  openViewOnceMessageAction,
  pinMessageAction,
  reactMessageAction,
  sendTextMessageAction,
} = require("../services/messageActions");

/**
 * Controller to fetch chat history between the authenticated user and a selected contact.
 * - Extracts authenticated user ID from req.user.userId (verified JWT).
 * - Queries messages in both directions (sent by user to contact, or sent by contact to user).
 * - Sorts messages by createdAt in ascending order (oldest first).
 */
const getChatHistory = async (req, res) => {
  const timestamp = new Date().toLocaleTimeString();

  try {
    const currentUserId = req.user?.userId;
    const { contactId } = req.params;

    console.log(
      `[MESSAGE API] [${timestamp}] 💬 Fetching chat history: User (${currentUserId}) <-> Contact (${contactId})`
    );

    // 1. Validation: check presence of IDs
    if (!currentUserId) {
      console.warn(`[MESSAGE API] [${timestamp}] ⚠️ Access rejected: No authenticated user in request`);
      return res.status(401).json({
        success: false,
        message: "Unauthorized: Invalid user session",
      });
    }

    if (!contactId) {
      console.warn(`[MESSAGE API] [${timestamp}] ⚠️ Request rejected: Contact ID is missing`);
      return res.status(400).json({
        success: false,
        message: "Contact ID is required",
      });
    }

    // 2. Validation: check MongoDB ObjectId formats
    if (
      !mongoose.Types.ObjectId.isValid(currentUserId) ||
      !mongoose.Types.ObjectId.isValid(contactId)
    ) {
      console.warn(
        `[MESSAGE API] [${timestamp}] ⚠️ Request rejected: Invalid ObjectId format (currentUserId: ${currentUserId}, contactId: ${contactId})`
      );
      return res.status(400).json({
        success: false,
        message: "Invalid user ID or contact ID format",
      });
    }

    const currentObjId = new mongoose.Types.ObjectId(currentUserId);

    // 3. Automatically mark any unread messages from contactId to currentUserId as "seen"
    const unreadQuery = {
      groupId: null,
      senderId: contactId,
      receiverId: currentUserId,
      deletedFor: { $ne: currentObjId },
      status: { $ne: "seen" },
    };
    const unreadDocs = await MessageModel.find(unreadQuery, "_id").lean();
    if (unreadDocs.length > 0) {
      const unreadIds = unreadDocs.map((doc) => doc._id.toString());
      const reader = await UserModel.findById(currentUserId, "showReadReceipts").lean();
      const showReadReceipts = reader?.showReadReceipts !== false;

      await MessageModel.updateMany(
        { _id: { $in: unreadDocs.map((d) => d._id) } },
        {
          $set: {
            status: "seen",
            readReceiptSuppressed: !showReadReceipts,
          },
        }
      );

      console.log(
        `[TICK] 👁️ getChatHistory marked ${unreadIds.length} message(s) as "seen" (reader=${currentUserId}, sender=${contactId}, showReadReceipts=${showReadReceipts})`
      );

      // Notify the sender in real-time via Socket.IO if io is available and read receipts are enabled
      const io = req.app?.get("io");
      if (io && showReadReceipts) {
        io.to(contactId).emit("messages_seen", {
          byUserId: currentUserId,
          senderId: contactId,
          receiverId: currentUserId,
          messageIds: unreadIds,
          status: "seen",
        });
      }
    }

    // 4. Query messages in both directions (excluding deleted-for-me and expired disappearing messages)
    const now = new Date();
    const messages = await MessageModel.find({
      groupId: null,
      deletedFor: { $ne: currentObjId },
      $and: [
        {
          $or: [
            { senderId: currentUserId, receiverId: contactId },
            { senderId: contactId, receiverId: currentUserId },
          ],
        },
        {
          $or: [{ expiresAt: null }, { expiresAt: { $gt: now } }],
        },
      ],
    })
      .sort({ createdAt: 1 }) // Ascending order (oldest first)
      .lean();

    console.log(
      `[MESSAGE API] [${timestamp}] ✅ Found ${messages.length} messages between ${currentUserId} and ${contactId}`
    );

    // 5. Format response data consistently including rich media, reply, reactions, and delete flags
    const formattedMessages = messages.map((msg) =>
      formatMessagePayload(msg, { viewerUserId: currentUserId })
    );

    return res.status(200).json({
      success: true,
      message: "Chat history fetched successfully",
      count: formattedMessages.length,
      data: formattedMessages,
    });
  } catch (error) {
    console.error(`[MESSAGE API] [${timestamp}] 🚨 Error fetching chat history:`, error.message);
    return res.status(500).json({
      success: false,
      message: "Server error while fetching chat history",
      error: error.message,
    });
  }
};

/**
 * Controller to fetch conversations summary for the authenticated user:
 * - Unread message counts per contact (where receiver is current user and status != "seen")
 * - Last message text, timestamp, and status for each conversation
 */
const getConversationsSummary = async (req, res) => {
  const timestamp = new Date().toLocaleTimeString();
  try {
    const currentUserId = req.user?.userId;
    if (!currentUserId || !mongoose.Types.ObjectId.isValid(currentUserId)) {
      return res.status(401).json({
        success: false,
        message: "Unauthorized: Invalid user session",
      });
    }

    const currentObjId = new mongoose.Types.ObjectId(currentUserId);

    const now = new Date();

    // 1. Aggregate unread message count per sender (excluding deleted-for-me and expired messages)
    const unreadAgg = await MessageModel.aggregate([
      {
        $match: {
          groupId: null,
          receiverId: currentObjId,
          deletedFor: { $ne: currentObjId },
          status: { $ne: "seen" },
          $or: [{ expiresAt: null }, { expiresAt: { $gt: now } }],
        },
      },
      {
        $group: {
          _id: "$senderId",
          unreadCount: { $sum: 1 },
        },
      },
    ]);

    const unreadMap = new Map();
    for (const item of unreadAgg) {
      unreadMap.set(item._id.toString(), item.unreadCount);
    }

    // 2. Aggregate last message per conversation (excluding deleted-for-me and expired messages)
    const lastMsgAgg = await MessageModel.aggregate([
      {
        $match: {
          groupId: null,
          deletedFor: { $ne: currentObjId },
          $and: [
            { $or: [{ senderId: currentObjId }, { receiverId: currentObjId }] },
            { $or: [{ expiresAt: null }, { expiresAt: { $gt: now } }] },
          ],
        },
      },
      {
        $sort: { createdAt: -1 },
      },
      {
        $project: {
          text: 1,
          messageType: 1,
          fileName: 1,
          mimeType: 1,
          isViewOnce: 1,
          location: 1,
          isDeletedForEveryone: 1,
          senderId: 1,
          receiverId: 1,
          status: 1,
          readReceiptSuppressed: 1,
          createdAt: 1,
          contactId: {
            $cond: {
              if: { $eq: ["$senderId", currentObjId] },
              then: "$receiverId",
              else: "$senderId",
            },
          },
        },
      },
      {
        $group: {
          _id: "$contactId",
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
          lastReadReceiptSuppressed: { $first: "$readReceiptSuppressed" },
          lastMessageSenderId: { $first: "$senderId" },
        },
      },
    ]);

    // Format results
    const conversations = lastMsgAgg.map((item) => {
      const contactIdStr = item._id.toString();
      const unreadCount = unreadMap.get(contactIdStr) || 0;
      const isOutgoing = item.lastMessageSenderId.toString() === currentUserId.toString();
      const rawStatus = item.lastMessageStatus || "sent";
      const lastMessageStatus =
        isOutgoing && item.lastReadReceiptSuppressed && rawStatus === "seen"
          ? "delivered"
          : rawStatus;
      const lastMessage = getConversationPreviewText({
        text: item.lastText,
        messageType: item.lastMessageType,
        fileName: item.lastFileName,
        mimeType: item.lastMimeType,
        isViewOnce: item.lastIsViewOnce,
        location: item.lastLocation,
        isDeletedForEveryone: item.lastIsDeletedForEveryone,
      });

      return {
        contactId: contactIdStr,
        lastMessageId: item.lastMessageId ? item.lastMessageId.toString() : undefined,
        unreadCount,
        lastMessage,
        lastMessageType: item.lastMessageType || "text",
        isDeletedForEveryone: Boolean(item.lastIsDeletedForEveryone),
        lastMessageAt: item.lastMessageAt ? new Date(item.lastMessageAt).toISOString() : null,
        lastMessageStatus,
        isOutgoing,
      };
    });

    console.log(
      `[MESSAGE API] [${timestamp}] 📊 Retrieved summary for ${conversations.length} active conversations for user ${currentUserId}`
    );

    return res.status(200).json({
      success: true,
      data: conversations,
    });
  } catch (error) {
    console.error(`[MESSAGE API] [${timestamp}] 🚨 Error fetching conversations summary:`, error.message);
    return res.status(500).json({
      success: false,
      message: "Server error while fetching conversations summary",
      error: error.message,
    });
  }
};

/**
 * Controller to upload a media attachment (image, document/file, or voice note audio).
 */
const uploadMedia = async (req, res) => {
  const timestamp = new Date().toLocaleTimeString();
  try {
    if (!req.file) {
      return res.status(400).json({
        success: false,
        message: "No file uploaded",
      });
    }

    const mediaUrl = `/uploads/${req.file.filename}`;
    console.log(
      `[MESSAGE API] [${timestamp}] 📎 Uploaded media file: ${req.file.originalname} -> ${mediaUrl} (${req.file.size} bytes)`
    );

    return res.status(200).json({
      success: true,
      message: "File uploaded successfully",
      data: {
        mediaUrl,
        fileName: req.file.originalname,
        fileSize: req.file.size,
        mimeType: req.file.mimetype,
      },
    });
  } catch (error) {
    console.error(`[MESSAGE API] [${timestamp}] 🚨 Error uploading media:`, error.message);
    return res.status(500).json({
      success: false,
      message: "Server error while uploading media",
      error: error.message,
    });
  }
};

/**
 * REST endpoint to edit a sent text message within 15 minutes.
 */
const editMessage = async (req, res) => {
  try {
    const currentUserId = req.user?.userId;
    const { messageId } = req.params;
    const { text } = req.body || {};
    const io = req.app?.get("io");

    const result = await editMessageAction({
      messageId,
      userId: currentUserId,
      text,
      io,
    });

    return res.status(result.status).json({
      success: result.success,
      message: result.message || "Message updated",
      data: result.data,
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: "Server error while editing message",
      error: error.message,
    });
  }
};

/**
 * REST endpoint to pin or unpin a message inside a 1-on-1 or group chat.
 */
const pinMessage = async (req, res) => {
  try {
    const currentUserId = req.user?.userId;
    const { messageId } = req.params;
    const pin = typeof req.body?.pin === "boolean" ? req.body.pin : undefined;
    const io = req.app?.get("io");

    const result = await pinMessageAction({
      messageId,
      userId: currentUserId,
      pin,
      io,
    });

    return res.status(result.status).json({
      success: result.success,
      message:
        result.message ||
        (result.data?.isPinned ? "Message pinned" : "Message unpinned"),
      data: result.data,
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: "Server error while updating pinned message",
      error: error.message,
    });
  }
};

/**
 * REST endpoint to mark a view-once photo/video as opened so it auto-expires after 1 view.
 */
const openViewOnceMessage = async (req, res) => {
  try {
    const currentUserId = req.user?.userId;
    const { messageId } = req.params;
    const io = req.app?.get("io");

    const result = await openViewOnceMessageAction({
      messageId,
      userId: currentUserId,
      io,
    });

    return res.status(result.status).json({
      success: result.success,
      message: result.message || "View-once media opened",
      alreadyOpened: Boolean(result.alreadyOpened),
      data: result.data,
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: "Server error while opening view-once media",
      error: error.message,
    });
  }
};

/**
 * REST endpoint to get the disappearing messages duration for a 1-on-1 chat.
 */
const getDisappearingSetting = async (req, res) => {
  try {
    const currentUserId = req.user?.userId;
    const { contactId } = req.params;

    if (!currentUserId || !mongoose.Types.ObjectId.isValid(currentUserId)) {
      return res.status(401).json({ success: false, message: "Unauthorized" });
    }
    if (!contactId || !mongoose.Types.ObjectId.isValid(contactId)) {
      return res.status(400).json({ success: false, message: "Invalid contact ID" });
    }

    const conversationKey = getConversationKey(currentUserId, contactId);
    const setting = await ChatSettingModel.findOne({ conversationKey }).lean();

    return res.status(200).json({
      success: true,
      data: {
        contactId,
        durationSeconds: setting?.disappearingDuration || 0,
        updatedAt: setting?.updatedAt ? new Date(setting.updatedAt).toISOString() : null,
      },
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: "Failed to load disappearing messages setting",
      error: error.message,
    });
  }
};

/**
 * REST endpoint to update the disappearing messages timer (0, 86400, 604800, 7776000) for a 1-on-1 chat.
 */
const updateDisappearingSetting = async (req, res) => {
  try {
    const currentUserId = req.user?.userId;
    const { contactId } = req.params;
    const rawDuration = req.body?.durationSeconds ?? req.body?.disappearingDuration ?? 0;
    const durationSeconds = Number(rawDuration);

    if (!currentUserId || !mongoose.Types.ObjectId.isValid(currentUserId)) {
      return res.status(401).json({ success: false, message: "Unauthorized" });
    }
    if (!contactId || !mongoose.Types.ObjectId.isValid(contactId)) {
      return res.status(400).json({ success: false, message: "Invalid contact ID" });
    }
    if (!ALLOWED_DISAPPEARING_DURATIONS.has(durationSeconds)) {
      return res.status(400).json({
        success: false,
        message: "durationSeconds must be 0 (Off), 86400 (24h), 604800 (7d), or 7776000 (90d)",
      });
    }

    const contactExists = await UserModel.exists({ _id: contactId });
    if (!contactExists) {
      return res.status(404).json({ success: false, message: "Contact not found" });
    }

    const blockStatus = await checkBlockStatus(currentUserId, contactId);
    if (blockStatus.isBlocked) {
      return res.status(403).json({
        success: false,
        message: "Cannot update disappearing messages for a blocked contact",
      });
    }

    const conversationKey = getConversationKey(currentUserId, contactId);
    const updated = await ChatSettingModel.findOneAndUpdate(
      { conversationKey },
      {
        $set: {
          participants: [
            new mongoose.Types.ObjectId(currentUserId),
            new mongoose.Types.ObjectId(contactId),
          ],
          disappearingDuration: durationSeconds,
          updatedBy: new mongoose.Types.ObjectId(currentUserId),
        },
      },
      { upsert: true, new: true }
    );

    const actor = await UserModel.findById(currentUserId, "fullName name avatarUrl userId").lean();
    const actorName = actor?.fullName || actor?.name || "Someone";
    const label = formatDisappearingDurationLabel(durationSeconds);
    const sysText =
      durationSeconds > 0
        ? `${actorName} turned on disappearing messages (${label})`
        : `${actorName} turned off disappearing messages`;

    const sysMsg = await MessageModel.create({
      senderId: currentUserId,
      receiverId: contactId,
      groupId: null,
      text: sysText,
      messageType: "system",
      status: "sent",
    });

    const sysPayload = formatMessagePayload(sysMsg, {
      senderName: actorName,
      senderAvatar: actor?.avatarUrl || null,
      senderHandle: actor?.userId || "",
    });

    const settingPayload = {
      chatId: String(contactId),
      contactId: String(contactId),
      senderId: String(currentUserId),
      groupId: null,
      durationSeconds,
      updatedBy: String(currentUserId),
      updatedAt: updated.updatedAt ? new Date(updated.updatedAt).toISOString() : new Date().toISOString(),
    };

    const io = req.app?.get("io");
    if (io) {
      io.to(String(currentUserId)).emit("receive_message", sysPayload);
      io.to(String(currentUserId)).emit("disappearing_setting_updated", {
        ...settingPayload,
        chatId: String(contactId),
      });
      if (String(contactId) !== String(currentUserId)) {
        io.to(String(contactId)).emit("receive_message", sysPayload);
        io.to(String(contactId)).emit("disappearing_setting_updated", {
          ...settingPayload,
          chatId: String(currentUserId),
        });
      }
    }

    return res.status(200).json({
      success: true,
      message:
        durationSeconds > 0
          ? `Disappearing messages set to ${label}`
          : "Disappearing messages turned off",
      data: settingPayload,
      systemMessage: sysPayload,
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: "Failed to update disappearing messages setting",
      error: error.message,
    });
  }
};

/**
 * REST endpoint to delete a message ("for_me" or "for_everyone").
 */
const deleteMessage = async (req, res) => {
  try {
    const currentUserId = req.user?.userId;
    const { messageId } = req.params;
    const deleteType = req.body?.deleteType || req.query?.deleteType || "for_me";
    const io = req.app?.get("io");

    const result = await deleteMessageAction({
      messageId,
      userId: currentUserId,
      deleteType,
      io,
    });

    return res.status(result.status).json({
      success: result.success,
      message: result.message || "Message deleted",
      data: result.data,
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: "Server error while deleting message",
      error: error.message,
    });
  }
};

/**
 * REST endpoint to toggle an emoji reaction on a message.
 */
const reactToMessage = async (req, res) => {
  try {
    const currentUserId = req.user?.userId;
    const { messageId } = req.params;
    const { emoji } = req.body || {};
    const io = req.app?.get("io");

    const result = await reactMessageAction({
      messageId,
      userId: currentUserId,
      emoji,
      io,
    });

    return res.status(result.status).json({
      success: result.success,
      message: result.message || "Reaction updated",
      data: result.data,
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: "Server error while updating reaction",
      error: error.message,
    });
  }
};

/**
 * REST endpoint to mark all unread incoming messages across all chats as "seen".
 */
const markAllChatsRead = async (req, res) => {
  const timestamp = new Date().toLocaleTimeString();
  try {
    const currentUserId = req.user?.userId;
    if (!currentUserId || !mongoose.Types.ObjectId.isValid(currentUserId)) {
      return res.status(401).json({
        success: false,
        message: "Unauthorized: Invalid user session",
      });
    }

    const currentObjId = new mongoose.Types.ObjectId(currentUserId);
    const unreadQuery = {
      groupId: null,
      receiverId: currentObjId,
      deletedFor: { $ne: currentObjId },
      status: { $ne: "seen" },
    };

    const unreadDocs = await MessageModel.find(
      unreadQuery,
      "_id senderId"
    ).lean();

    if (unreadDocs.length === 0) {
      return res.status(200).json({
        success: true,
        message: "All chats are already read",
        modifiedCount: 0,
      });
    }

    const reader = await UserModel.findById(
      currentUserId,
      "showReadReceipts"
    ).lean();
    const showReadReceipts = reader?.showReadReceipts !== false;

    const updateRes = await MessageModel.updateMany(
      { _id: { $in: unreadDocs.map((d) => d._id) } },
      {
        $set: {
          status: "seen",
          readReceiptSuppressed: !showReadReceipts,
        },
      }
    );

    const io = req.app?.get("io");
    if (io && showReadReceipts) {
      const bySender = new Map();
      for (const doc of unreadDocs) {
        const senderStr = doc.senderId.toString();
        if (!bySender.has(senderStr)) bySender.set(senderStr, []);
        bySender.get(senderStr).push(doc._id.toString());
      }
      for (const [senderIdStr, messageIds] of bySender.entries()) {
        io.to(senderIdStr).emit("messages_seen", {
          byUserId: currentUserId,
          senderId: senderIdStr,
          receiverId: currentUserId,
          messageIds,
          status: "seen",
        });
      }
    }

    console.log(
      `[MESSAGE API] [${timestamp}] ✅ Marked ${updateRes.modifiedCount} message(s) as read for user ${currentUserId}`
    );

    return res.status(200).json({
      success: true,
      message: "All chats marked as read",
      modifiedCount: updateRes.modifiedCount || 0,
    });
  } catch (error) {
    console.error(
      `[MESSAGE API] [${timestamp}] 🚨 Error marking all chats read:`,
      error.message
    );
    return res.status(500).json({
      success: false,
      message: "Server error while marking all chats as read",
      error: error.message,
    });
  }
};

/**
 * REST endpoint to delete selected (or all) conversations for the current user
 * by adding currentUserId to `deletedFor` on all matching messages.
 */
const deleteSelectedChats = async (req, res) => {
  const timestamp = new Date().toLocaleTimeString();
  try {
    const currentUserId = req.user?.userId;
    if (!currentUserId || !mongoose.Types.ObjectId.isValid(currentUserId)) {
      return res.status(401).json({
        success: false,
        message: "Unauthorized: Invalid user session",
      });
    }

    const { contactIds, deleteAll } = req.body || {};
    const currentObjId = new mongoose.Types.ObjectId(currentUserId);

    let filter;
    if (deleteAll === true) {
      filter = {
        groupId: null,
        deletedFor: { $ne: currentObjId },
        $or: [{ senderId: currentObjId }, { receiverId: currentObjId }],
      };
    } else {
      if (!Array.isArray(contactIds) || contactIds.length === 0) {
        return res.status(400).json({
          success: false,
          message: "Please select at least one chat to delete",
        });
      }

      const validContactObjIds = contactIds
        .filter((id) => mongoose.Types.ObjectId.isValid(id))
        .map((id) => new mongoose.Types.ObjectId(id));

      if (validContactObjIds.length === 0) {
        return res.status(400).json({
          success: false,
          message: "No valid contact IDs provided",
        });
      }

      filter = {
        groupId: null,
        deletedFor: { $ne: currentObjId },
        $or: [
          { senderId: currentObjId, receiverId: { $in: validContactObjIds } },
          { senderId: { $in: validContactObjIds }, receiverId: currentObjId },
        ],
      };
    }

    const updateRes = await MessageModel.updateMany(filter, {
      $addToSet: { deletedFor: currentObjId },
    });

    console.log(
      `[MESSAGE API] [${timestamp}] 🗑️ Deleted ${updateRes.modifiedCount || 0} message(s) for user ${currentUserId}`
    );

    return res.status(200).json({
      success: true,
      message: "Selected chats deleted successfully",
      modifiedCount: updateRes.modifiedCount || 0,
    });
  } catch (error) {
    console.error(
      `[MESSAGE API] [${timestamp}] 🚨 Error deleting chats:`,
      error.message
    );
    return res.status(500).json({
      success: false,
      message: "Server error while deleting chats",
      error: error.message,
    });
  }
};

/**
 * REST endpoint for sending a text reply (used by notification inline replies and offline fallbacks).
 */
const sendNotificationReply = async (req, res) => {
  try {
    const currentUserId = req.user?.userId;
    const {
      receiverId,
      groupId,
      text,
      clientTempId,
      replyToMessageId,
      markAsRead,
    } = req.body || {};
    const io = req.app?.get("io");

    const result = await sendTextMessageAction({
      senderId: currentUserId,
      receiverId,
      groupId,
      text,
      clientTempId,
      replyToMessageId,
      markAsRead: markAsRead !== false,
      io,
    });

    return res.status(result.status).json({
      success: result.success,
      message: result.message || "Reply sent",
      duplicate: Boolean(result.duplicate),
      data: result.data,
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: "Server error while sending reply",
      error: error.message,
    });
  }
};

/**
 * REST endpoint to mark a single direct chat or group conversation as read (used by notification actions).
 */
const markConversationRead = async (req, res) => {
  try {
    const currentUserId = req.user?.userId;
    const { contactId, groupId, messageId } = req.body || {};
    const io = req.app?.get("io");

    const result = await markConversationSeenAction({
      userId: currentUserId,
      contactId,
      groupId,
      messageId,
      io,
    });

    return res.status(result.status).json({
      success: result.success,
      message: result.message || "Conversation marked as read",
      modifiedCount: result.modifiedCount || 0,
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: "Server error while marking conversation as read",
      error: error.message,
    });
  }
};

module.exports = {
  getChatHistory,
  getConversationsSummary,
  uploadMedia,
  deleteMessage,
  editMessage,
  openViewOnceMessage,
  getDisappearingSetting,
  updateDisappearingSetting,
  reactToMessage,
  markAllChatsRead,
  markConversationRead,
  pinMessage,
  sendNotificationReply,
  deleteSelectedChats,
};
