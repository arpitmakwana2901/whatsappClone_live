const mongoose = require("mongoose");
const ChatWallpaperModel = require("../model/chatWallpaperModel");
const GroupModel = require("../model/groupModel");
const UserModel = require("../model/userModel");
const { getGroupRoomName } = require("./groupController");
const { checkBlockStatus } = require("../services/blockService");

const ALLOWED_WALLPAPER_TYPES = new Set(["default", "solid", "gradient", "image"]);

const formatWallpaperConfig = (raw) => {
  if (!raw || typeof raw !== "object") return null;
  const formatted = {
    type: raw.type,
    dimOpacity: typeof raw.dimOpacity === "number" ? raw.dimOpacity : 0,
    showDoodle: raw.showDoodle !== false,
  };
  if (raw.presetId) formatted.presetId = raw.presetId;
  if (raw.label) formatted.label = raw.label;
  if (raw.color) formatted.color = raw.color;
  if (Array.isArray(raw.colors) && raw.colors.length >= 2) {
    formatted.colors = raw.colors;
  }
  if (raw.imageUri) formatted.imageUri = raw.imageUri;
  return formatted;
};

const validateWallpaperPayload = (body) => {
  const raw =
    body && typeof body.wallpaper === "object" && body.wallpaper !== null
      ? body.wallpaper
      : body;

  if (!raw || typeof raw !== "object") {
    return { valid: false, message: "Wallpaper configuration is required" };
  }

  const type = typeof raw.type === "string" ? raw.type.trim().toLowerCase() : "";
  if (!ALLOWED_WALLPAPER_TYPES.has(type)) {
    return {
      valid: false,
      message: "Wallpaper type must be one of: default, solid, gradient, image",
    };
  }

  const dimNum = Number(raw.dimOpacity ?? 0);
  if (!Number.isFinite(dimNum) || dimNum < 0 || dimNum > 0.85) {
    return {
      valid: false,
      message: "dimOpacity must be a number between 0 and 0.85",
    };
  }

  const cleanConfig = {
    type,
    presetId:
      typeof raw.presetId === "string" && raw.presetId.trim()
        ? raw.presetId.trim().slice(0, 100)
        : null,
    label:
      typeof raw.label === "string" && raw.label.trim()
        ? raw.label.trim().slice(0, 120)
        : null,
    color: null,
    colors: undefined,
    imageUri: null,
    dimOpacity: Number(dimNum.toFixed(2)),
    showDoodle: raw.showDoodle !== false,
  };

  if (type === "solid") {
    if (typeof raw.color !== "string" || !raw.color.trim()) {
      return { valid: false, message: "color is required for solid wallpapers" };
    }
    cleanConfig.color = raw.color.trim().slice(0, 40);
  }

  if (type === "gradient") {
    if (!Array.isArray(raw.colors) || raw.colors.length < 2) {
      return {
        valid: false,
        message: "colors array with at least 2 colors is required for gradient wallpapers",
      };
    }
    const sanitizedColors = raw.colors
      .map((c) => (typeof c === "string" ? c.trim().slice(0, 40) : ""))
      .filter(Boolean);
    if (sanitizedColors.length < 2) {
      return { valid: false, message: "Invalid gradient colors array" };
    }
    cleanConfig.colors = sanitizedColors;
  }

  if (type === "image") {
    const uri = typeof raw.imageUri === "string" ? raw.imageUri.trim() : "";
    if (!uri) {
      return { valid: false, message: "imageUri is required for image wallpapers" };
    }
    if (uri.startsWith("file://") || uri.startsWith("content://")) {
      return {
        valid: false,
        message:
          "Custom wallpaper image must be uploaded first via POST /api/wallpapers/upload or /messages/upload",
      };
    }
    cleanConfig.imageUri = uri.slice(0, 1000);
  }

  return { valid: true, value: cleanConfig };
};

const buildDirectChatKey = (userIdA, userIdB) => {
  const sorted = [String(userIdA), String(userIdB)].sort();
  return `direct:${sorted[0]}_${sorted[1]}`;
};

const buildGroupChatKey = (groupId) => `group:${String(groupId)}`;

/**
 * Resolve whether targetId refers to a group or direct user chat, and validate access.
 */
const resolveChatTarget = async (currentUserId, targetId, explicitType) => {
  const normalizedType =
    explicitType === "group" || explicitType === "direct" ? explicitType : null;

  if (normalizedType === "group") {
    const group = await GroupModel.findById(targetId, "_id members").lean();
    if (!group) {
      return { ok: false, status: 404, message: "Group not found" };
    }
    const isMember = (group.members || []).some(
      (m) => String(m.userId) === String(currentUserId)
    );
    if (!isMember) {
      return { ok: false, status: 403, message: "You are not a member of this group" };
    }
    return {
      ok: true,
      chatType: "group",
      chatKey: buildGroupChatKey(targetId),
      groupId: targetId,
      participants: [],
    };
  }

  if (normalizedType === "direct") {
    const peerExists = await UserModel.exists({ _id: targetId });
    if (!peerExists) {
      return { ok: false, status: 404, message: "Contact user not found" };
    }
    const participants =
      String(currentUserId) === String(targetId)
        ? [currentUserId]
        : [currentUserId, targetId].sort();
    return {
      ok: true,
      chatType: "direct",
      chatKey: buildDirectChatKey(currentUserId, targetId),
      groupId: null,
      participants,
    };
  }

  // Auto-detect when chatType is not explicitly provided
  const group = await GroupModel.findById(targetId, "_id members").lean();
  if (group) {
    const isMember = (group.members || []).some(
      (m) => String(m.userId) === String(currentUserId)
    );
    if (!isMember) {
      return { ok: false, status: 403, message: "You are not a member of this group" };
    }
    return {
      ok: true,
      chatType: "group",
      chatKey: buildGroupChatKey(targetId),
      groupId: targetId,
      participants: [],
    };
  }

  const peerExists = await UserModel.exists({ _id: targetId });
  if (!peerExists) {
    return { ok: false, status: 404, message: "Chat user or group not found" };
  }

  const participants =
    String(currentUserId) === String(targetId)
      ? [currentUserId]
      : [currentUserId, targetId].sort();

  return {
    ok: true,
    chatType: "direct",
    chatKey: buildDirectChatKey(currentUserId, targetId),
    groupId: null,
    participants,
  };
};

const emitChatWallpaperSync = ({
  io,
  chatType,
  currentUserId,
  targetId,
  wallpaper,
  updatedAt,
}) => {
  if (!io) return;
  const updatedAtIso = updatedAt ? new Date(updatedAt).toISOString() : new Date().toISOString();

  if (chatType === "group") {
    io.to(getGroupRoomName(targetId)).emit("chat_wallpaper_updated", {
      chatId: String(targetId),
      groupId: String(targetId),
      chatType: "group",
      wallpaper,
      updatedBy: String(currentUserId),
      updatedAt: updatedAtIso,
    });
    return;
  }

  // Direct chat: emit to current user with peer's ID, and to peer with current user's ID
  io.to(String(currentUserId)).emit("chat_wallpaper_updated", {
    chatId: String(targetId),
    chatType: "direct",
    wallpaper,
    updatedBy: String(currentUserId),
    updatedAt: updatedAtIso,
  });

  if (String(targetId) !== String(currentUserId)) {
    io.to(String(targetId)).emit("chat_wallpaper_updated", {
      chatId: String(currentUserId),
      chatType: "direct",
      wallpaper,
      updatedBy: String(currentUserId),
      updatedAt: updatedAtIso,
    });
  }
};

/**
 * GET /api/wallpapers
 * Fetch authenticated user's global default wallpaper and all shared per-chat wallpapers.
 */
const getAllWallpapers = async (req, res) => {
  try {
    const currentUserId = req.user?.userId || req.user?.id;
    if (!currentUserId || !mongoose.Types.ObjectId.isValid(String(currentUserId))) {
      return res.status(401).json({ success: false, message: "Unauthorized" });
    }

    const currentIdStr = String(currentUserId);
    const [userDoc, userGroups] = await Promise.all([
      UserModel.findById(currentIdStr, "globalWallpaper").lean(),
      GroupModel.find({ "members.userId": currentIdStr }, "_id").lean(),
    ]);

    const groupIds = userGroups.map((g) => g._id);
    const query =
      groupIds.length > 0
        ? { $or: [{ participants: currentIdStr }, { groupId: { $in: groupIds } }] }
        : { participants: currentIdStr };

    const records = await ChatWallpaperModel.find(query).lean();

    const chatWallpapers = {};
    const items = [];

    for (const rec of records) {
      let chatId = null;
      if (rec.chatType === "group" && rec.groupId) {
        chatId = String(rec.groupId);
      } else if (rec.chatType === "direct") {
        const participantStrs = (rec.participants || []).map((p) => String(p));
        const otherId = participantStrs.find((pid) => pid !== currentIdStr);
        chatId = otherId || currentIdStr;
      }

      if (!chatId) continue;
      const formatted = formatWallpaperConfig(rec.wallpaper);
      if (!formatted) continue;

      chatWallpapers[chatId] = formatted;
      items.push({
        chatId,
        chatType: rec.chatType,
        wallpaper: formatted,
        updatedBy: rec.updatedBy ? String(rec.updatedBy) : null,
        updatedAt: rec.updatedAt ? new Date(rec.updatedAt).toISOString() : null,
      });
    }

    return res.status(200).json({
      success: true,
      data: {
        globalWallpaper: formatWallpaperConfig(userDoc?.globalWallpaper),
        chatWallpapers,
        items,
      },
    });
  } catch (error) {
    console.error("[WALLPAPER API] 🚨 Failed to fetch wallpapers:", error.message);
    return res.status(500).json({
      success: false,
      message: "Failed to fetch wallpapers",
      error: error.message,
    });
  }
};

/**
 * GET /api/wallpapers/:chatId
 * Fetch shared wallpaper for a single direct contact or group chat.
 */
const getChatWallpaper = async (req, res) => {
  try {
    const currentUserId = req.user?.userId || req.user?.id;
    const { chatId } = req.params;
    const explicitType = req.query?.chatType;

    if (!currentUserId || !mongoose.Types.ObjectId.isValid(String(currentUserId))) {
      return res.status(401).json({ success: false, message: "Unauthorized" });
    }
    if (!chatId || !mongoose.Types.ObjectId.isValid(String(chatId))) {
      return res.status(400).json({ success: false, message: "Invalid chatId format" });
    }

    const target = await resolveChatTarget(
      String(currentUserId),
      String(chatId),
      explicitType
    );
    if (!target.ok) {
      return res.status(target.status).json({ success: false, message: target.message });
    }

    const record = await ChatWallpaperModel.findOne({ chatKey: target.chatKey }).lean();

    return res.status(200).json({
      success: true,
      data: {
        chatId: String(chatId),
        chatType: target.chatType,
        wallpaper: record ? formatWallpaperConfig(record.wallpaper) : null,
        updatedBy: record?.updatedBy ? String(record.updatedBy) : null,
        updatedAt: record?.updatedAt ? new Date(record.updatedAt).toISOString() : null,
      },
    });
  } catch (error) {
    console.error("[WALLPAPER API] 🚨 Failed to fetch chat wallpaper:", error.message);
    return res.status(500).json({
      success: false,
      message: "Failed to fetch chat wallpaper",
      error: error.message,
    });
  }
};

/**
 * PUT /api/wallpapers/:chatId
 * Set or update shared wallpaper for a direct chat (synced to both users) or group chat.
 */
const setChatWallpaper = async (req, res) => {
  try {
    const currentUserId = req.user?.userId || req.user?.id;
    const { chatId } = req.params;
    const explicitType = req.body?.chatType || req.query?.chatType;

    if (!currentUserId || !mongoose.Types.ObjectId.isValid(String(currentUserId))) {
      return res.status(401).json({ success: false, message: "Unauthorized" });
    }
    if (!chatId || !mongoose.Types.ObjectId.isValid(String(chatId))) {
      return res.status(400).json({ success: false, message: "Invalid chatId format" });
    }

    const currentIdStr = String(currentUserId);
    const targetIdStr = String(chatId);

    const validation = validateWallpaperPayload(req.body);
    if (!validation.valid) {
      return res.status(400).json({ success: false, message: validation.message });
    }

    const target = await resolveChatTarget(currentIdStr, targetIdStr, explicitType);
    if (!target.ok) {
      return res.status(target.status).json({ success: false, message: target.message });
    }

    if (target.chatType === "direct" && targetIdStr !== currentIdStr) {
      const blockStatus = await checkBlockStatus(currentIdStr, targetIdStr);
      if (blockStatus.isBlocked) {
        return res.status(403).json({
          success: false,
          message: "Cannot change wallpaper for a blocked conversation",
        });
      }
    }

    const saved = await ChatWallpaperModel.findOneAndUpdate(
      { chatKey: target.chatKey },
      {
        $set: {
          chatKey: target.chatKey,
          chatType: target.chatType,
          participants: target.participants,
          groupId: target.groupId,
          wallpaper: validation.value,
          updatedBy: currentIdStr,
        },
      },
      { upsert: true, new: true }
    ).lean();

    const formattedWallpaper = formatWallpaperConfig(saved.wallpaper);
    const updatedAtIso = saved.updatedAt
      ? new Date(saved.updatedAt).toISOString()
      : new Date().toISOString();

    const io = req.app?.get("io");
    emitChatWallpaperSync({
      io,
      chatType: target.chatType,
      currentUserId: currentIdStr,
      targetId: targetIdStr,
      wallpaper: formattedWallpaper,
      updatedAt: updatedAtIso,
    });

    console.log(
      `[WALLPAPER API] 🎨 Updated ${target.chatType} wallpaper (${target.chatKey}) by user=${currentIdStr}`
    );

    return res.status(200).json({
      success: true,
      message: "Chat wallpaper updated successfully",
      data: {
        chatId: targetIdStr,
        chatType: target.chatType,
        wallpaper: formattedWallpaper,
        updatedBy: currentIdStr,
        updatedAt: updatedAtIso,
      },
    });
  } catch (error) {
    console.error("[WALLPAPER API] 🚨 Failed to update chat wallpaper:", error.message);
    return res.status(500).json({
      success: false,
      message: "Failed to update chat wallpaper",
      error: error.message,
    });
  }
};

/**
 * DELETE /api/wallpapers/:chatId
 * Reset shared per-chat wallpaper back to default for both participants / group members.
 */
const resetChatWallpaper = async (req, res) => {
  try {
    const currentUserId = req.user?.userId || req.user?.id;
    const { chatId } = req.params;
    const explicitType = req.body?.chatType || req.query?.chatType;

    if (!currentUserId || !mongoose.Types.ObjectId.isValid(String(currentUserId))) {
      return res.status(401).json({ success: false, message: "Unauthorized" });
    }
    if (!chatId || !mongoose.Types.ObjectId.isValid(String(chatId))) {
      return res.status(400).json({ success: false, message: "Invalid chatId format" });
    }

    const currentIdStr = String(currentUserId);
    const targetIdStr = String(chatId);

    const target = await resolveChatTarget(currentIdStr, targetIdStr, explicitType);
    if (!target.ok) {
      return res.status(target.status).json({ success: false, message: target.message });
    }

    if (target.chatType === "direct" && targetIdStr !== currentIdStr) {
      const blockStatus = await checkBlockStatus(currentIdStr, targetIdStr);
      if (blockStatus.isBlocked) {
        return res.status(403).json({
          success: false,
          message: "Cannot reset wallpaper for a blocked conversation",
        });
      }
    }

    await ChatWallpaperModel.deleteOne({ chatKey: target.chatKey });

    const updatedAtIso = new Date().toISOString();
    const io = req.app?.get("io");
    emitChatWallpaperSync({
      io,
      chatType: target.chatType,
      currentUserId: currentIdStr,
      targetId: targetIdStr,
      wallpaper: null,
      updatedAt: updatedAtIso,
    });

    console.log(
      `[WALLPAPER API] ♻️ Reset ${target.chatType} wallpaper (${target.chatKey}) by user=${currentIdStr}`
    );

    return res.status(200).json({
      success: true,
      message: "Chat wallpaper reset successfully",
      data: {
        chatId: targetIdStr,
        chatType: target.chatType,
        wallpaper: null,
        updatedBy: currentIdStr,
        updatedAt: updatedAtIso,
      },
    });
  } catch (error) {
    console.error("[WALLPAPER API] 🚨 Failed to reset chat wallpaper:", error.message);
    return res.status(500).json({
      success: false,
      message: "Failed to reset chat wallpaper",
      error: error.message,
    });
  }
};

/**
 * PUT /api/wallpapers/global
 * Save user's personal default wallpaper across chats without a shared per-chat override.
 */
const setGlobalWallpaper = async (req, res) => {
  try {
    const currentUserId = req.user?.userId || req.user?.id;
    if (!currentUserId || !mongoose.Types.ObjectId.isValid(String(currentUserId))) {
      return res.status(401).json({ success: false, message: "Unauthorized" });
    }

    const validation = validateWallpaperPayload(req.body);
    if (!validation.valid) {
      return res.status(400).json({ success: false, message: validation.message });
    }

    const formatted = formatWallpaperConfig(validation.value);
    await UserModel.findByIdAndUpdate(currentUserId, {
      $set: { globalWallpaper: formatted },
    });

    const io = req.app?.get("io");
    if (io) {
      io.to(String(currentUserId)).emit("global_wallpaper_updated", {
        globalWallpaper: formatted,
        updatedAt: new Date().toISOString(),
      });
    }

    return res.status(200).json({
      success: true,
      message: "Default wallpaper updated successfully",
      data: {
        globalWallpaper: formatted,
      },
    });
  } catch (error) {
    console.error("[WALLPAPER API] 🚨 Failed to update global wallpaper:", error.message);
    return res.status(500).json({
      success: false,
      message: "Failed to update default wallpaper",
      error: error.message,
    });
  }
};

/**
 * DELETE /api/wallpapers/global
 * Reset user's personal default wallpaper to classic default.
 */
const resetGlobalWallpaper = async (req, res) => {
  try {
    const currentUserId = req.user?.userId || req.user?.id;
    if (!currentUserId || !mongoose.Types.ObjectId.isValid(String(currentUserId))) {
      return res.status(401).json({ success: false, message: "Unauthorized" });
    }

    await UserModel.findByIdAndUpdate(currentUserId, {
      $set: { globalWallpaper: null },
    });

    const io = req.app?.get("io");
    if (io) {
      io.to(String(currentUserId)).emit("global_wallpaper_updated", {
        globalWallpaper: null,
        updatedAt: new Date().toISOString(),
      });
    }

    return res.status(200).json({
      success: true,
      message: "Default wallpaper reset successfully",
      data: {
        globalWallpaper: null,
      },
    });
  } catch (error) {
    console.error("[WALLPAPER API] 🚨 Failed to reset global wallpaper:", error.message);
    return res.status(500).json({
      success: false,
      message: "Failed to reset default wallpaper",
      error: error.message,
    });
  }
};

/**
 * POST /api/wallpapers/upload
 * Upload a custom wallpaper image file and return its server mediaUrl.
 */
const uploadWallpaperImage = async (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({
        success: false,
        message: "No wallpaper image file provided",
      });
    }

    if (!String(req.file.mimetype || "").startsWith("image/")) {
      return res.status(400).json({
        success: false,
        message: "Only image files are allowed for chat wallpapers",
      });
    }

    return res.status(200).json({
      success: true,
      message: "Wallpaper image uploaded successfully",
      data: {
        mediaUrl: `/uploads/${req.file.filename}`,
        fileName: req.file.originalname || req.file.filename,
        fileSize: req.file.size,
        mimeType: req.file.mimetype,
      },
    });
  } catch (error) {
    console.error("[WALLPAPER API] 🚨 Failed to upload wallpaper image:", error.message);
    return res.status(500).json({
      success: false,
      message: "Failed to upload wallpaper image",
      error: error.message,
    });
  }
};

module.exports = {
  getAllWallpapers,
  getChatWallpaper,
  setChatWallpaper,
  resetChatWallpaper,
  setGlobalWallpaper,
  resetGlobalWallpaper,
  uploadWallpaperImage,
};
