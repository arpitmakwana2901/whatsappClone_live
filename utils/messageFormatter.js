/**
 * Shared formatting helpers for rich chat messages across Socket.IO and REST controllers.
 */

const formatLocation = (location) => {
  if (
    !location ||
    typeof location.latitude !== "number" ||
    !Number.isFinite(location.latitude) ||
    typeof location.longitude !== "number" ||
    !Number.isFinite(location.longitude)
  ) {
    return null;
  }

  return {
    latitude: location.latitude,
    longitude: location.longitude,
    address:
      typeof location.address === "string" && location.address.trim()
        ? location.address.trim()
        : null,
    accuracy:
      typeof location.accuracy === "number" && Number.isFinite(location.accuracy)
        ? location.accuracy
        : null,
    capturedAt: location.capturedAt
      ? new Date(location.capturedAt).toISOString()
      : null,
    isLive: Boolean(location.isLive),
    durationMinutes:
      typeof location.durationMinutes === "number" && Number.isFinite(location.durationMinutes)
        ? location.durationMinutes
        : null,
    expiresAt: location.expiresAt
      ? new Date(location.expiresAt).toISOString()
      : null,
    stoppedAt: location.stoppedAt
      ? new Date(location.stoppedAt).toISOString()
      : null,
    isStopped: Boolean(location.isStopped),
    lastUpdatedAt: location.lastUpdatedAt
      ? new Date(location.lastUpdatedAt).toISOString()
      : null,
    heading:
      typeof location.heading === "number" && Number.isFinite(location.heading)
        ? location.heading
        : null,
    speed:
      typeof location.speed === "number" && Number.isFinite(location.speed)
        ? location.speed
        : null,
    comment:
      typeof location.comment === "string" && location.comment.trim()
        ? location.comment.trim()
        : null,
  };
};

const formatReplyTo = (replyTo) => {
  if (!replyTo || !replyTo.messageId) return null;
  return {
    messageId: replyTo.messageId.toString(),
    senderId: replyTo.senderId ? replyTo.senderId.toString() : "",
    senderName: replyTo.senderName || "",
    text: replyTo.text || "",
    messageType: replyTo.messageType || "text",
  };
};

const formatReactions = (reactions) => {
  if (!Array.isArray(reactions)) return [];
  return reactions
    .filter((r) => r && r.userId && r.emoji)
    .map((r) => ({
      userId: r.userId.toString(),
      emoji: r.emoji,
    }));
};

const formatReceiptList = (entries) => {
  if (!Array.isArray(entries)) return [];
  return entries
    .filter((entry) => entry && entry.userId)
    .map((entry) => ({
      userId: entry.userId._id ? entry.userId._id.toString() : entry.userId.toString(),
      at: entry.at ? new Date(entry.at).toISOString() : new Date().toISOString(),
    }));
};

const isVideoMimeOrName = (fileName, mimeType) => {
  if (typeof mimeType === "string" && mimeType.toLowerCase().startsWith("video/")) {
    return true;
  }
  if (typeof fileName === "string" && /\.(mp4|mov|m4v|webm|mkv|avi)$/i.test(fileName)) {
    return true;
  }
  return false;
};

const formatMessagePayload = (msg, extra = {}) => {
  const isDeleted = Boolean(msg.isDeletedForEveryone);
  const idStr = msg._id ? msg._id.toString() : msg.id || "";
  const populatedSender =
    msg.senderId && typeof msg.senderId === "object" && msg.senderId._id
      ? msg.senderId
      : null;
  const senderStr = populatedSender
    ? populatedSender._id.toString()
    : msg.senderId
      ? msg.senderId.toString()
      : "";
  const receiverStr = msg.receiverId ? msg.receiverId.toString() : "";
  const groupStr = msg.groupId ? msg.groupId.toString() : null;
  const viewerStr = extra.viewerUserId ? String(extra.viewerUserId) : "";
  const rawStatus = msg.status || "sent";
  const resolvedStatus =
    msg.readReceiptSuppressed && viewerStr && viewerStr === senderStr && rawStatus === "seen"
      ? "delivered"
      : rawStatus;

  const isViewOnce = !isDeleted && Boolean(msg.isViewOnce);
  const viewedByList = Array.isArray(msg.viewedBy) ? msg.viewedBy : [];
  const viewerOpened =
    isViewOnce &&
    Boolean(viewerStr) &&
    viewedByList.some(
      (entry) => entry && String(entry.userId?._id || entry.userId) === viewerStr
    );
  const anyRecipientOpened =
    isViewOnce &&
    viewedByList.some(
      (entry) => entry && String(entry.userId?._id || entry.userId) !== senderStr
    );
  const isViewerSender = Boolean(viewerStr) && viewerStr === senderStr;
  const isViewOnceOpenedForViewer = isViewOnce
    ? isViewerSender
      ? anyRecipientOpened
      : Boolean(viewerOpened || (!groupStr && anyRecipientOpened))
    : false;
  const shouldHideViewOnceMedia =
    isViewOnce && (isViewerSender || isViewOnceOpenedForViewer);

  const payload = {
    _id: idStr,
    id: idStr,
    text: isDeleted || shouldHideViewOnceMedia ? "" : msg.text || "",
    messageType: isDeleted ? "text" : msg.messageType || "text",
    mediaUrl: isDeleted || shouldHideViewOnceMedia ? null : msg.mediaUrl || null,
    fileName: isDeleted ? null : msg.fileName || null,
    fileSize: isDeleted ? null : msg.fileSize ?? null,
    mimeType: isDeleted ? null : msg.mimeType || null,
    audioDuration: isDeleted ? null : msg.audioDuration ?? null,
    videoDuration: isDeleted ? null : msg.videoDuration ?? msg.audioDuration ?? null,
    waveform: isDeleted ? undefined : Array.isArray(msg.waveform) ? msg.waveform : undefined,
    transcript: isDeleted ? null : msg.transcript || null,
    location: isDeleted ? null : formatLocation(msg.location),
    replyTo: isDeleted ? null : formatReplyTo(msg.replyTo),
    isForwarded: isDeleted ? false : Boolean(msg.isForwarded),
    isEdited: isDeleted ? false : Boolean(msg.isEdited),
    editedAt:
      isDeleted || !msg.editedAt ? null : new Date(msg.editedAt).toISOString(),
    isPinned: !isDeleted && Boolean(msg.isPinned),
    pinnedAt:
      !isDeleted && msg.pinnedAt ? new Date(msg.pinnedAt).toISOString() : null,
    pinnedBy:
      !isDeleted && msg.pinnedBy ? msg.pinnedBy.toString() : null,
    isViewOnce,
    isViewOnceOpened: isViewOnceOpenedForViewer,
    viewOnceOpenedAt:
      isViewOnce && msg.viewOnceOpenedAt
        ? new Date(msg.viewOnceOpenedAt).toISOString()
        : null,
    disappearingDuration: Number(msg.disappearingDuration) || 0,
    expiresAt: msg.expiresAt ? new Date(msg.expiresAt).toISOString() : null,
    reactions: isDeleted ? [] : formatReactions(msg.reactions),
    isDeletedForEveryone: isDeleted,
    senderId: senderStr,
    receiverId: receiverStr,
    recipientId: receiverStr,
    groupId: groupStr,
    deliveredTo: groupStr ? formatReceiptList(msg.deliveredTo) : undefined,
    seenBy: groupStr ? formatReceiptList(msg.seenBy) : undefined,
    status: resolvedStatus,
    createdAt: msg.createdAt
      ? new Date(msg.createdAt).toISOString()
      : new Date().toISOString(),
  };

  if (populatedSender) {
    payload.senderName = populatedSender.fullName || populatedSender.name || "Member";
    payload.senderAvatar = populatedSender.avatarUrl || null;
    payload.senderHandle = populatedSender.userId || "";
  }
  if (extra.senderName) payload.senderName = extra.senderName;
  if (extra.senderAvatar !== undefined) payload.senderAvatar = extra.senderAvatar;
  if (extra.senderHandle !== undefined) payload.senderHandle = extra.senderHandle;
  if (extra.groupName) payload.groupName = extra.groupName;
  if (extra.groupAvatar !== undefined) payload.groupAvatar = extra.groupAvatar;

  if (extra.clientTempId) {
    payload.clientTempId = extra.clientTempId;
  }

  return payload;
};

const getConversationPreviewText = (msg) => {
  if (!msg) return "";
  if (msg.isDeletedForEveryone) return "🚫 This message was deleted";

  const type = msg.messageType || "text";
  const text = msg.text ? String(msg.text).trim() : "";

  if (msg.isViewOnce) {
    return isVideoMimeOrName(msg.fileName, msg.mimeType)
      ? "🎥 Video (View once)"
      : "📷 Photo (View once)";
  }

  if (type === "system") {
    return text;
  }
  if (type === "image") {
    return text ? `📷 ${text}` : "📷 Photo";
  }
  if (type === "audio") {
    return "🎤 Voice message";
  }
  if (type === "video_note") {
    return "🎥 Video note";
  }
  if (type === "file") {
    if (isVideoMimeOrName(msg.fileName, msg.mimeType)) {
      return text ? `🎥 ${text}` : "🎥 Video";
    }
    return msg.fileName ? `📄 ${msg.fileName}` : "📄 Document";
  }
  if (type === "location") {
    return msg.location?.isLive ? "📍 Live location" : "📍 Location";
  }
  return text;
};

module.exports = {
  formatLocation,
  formatMessagePayload,
  formatReactions,
  formatReplyTo,
  getConversationPreviewText,
};
