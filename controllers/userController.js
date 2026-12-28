const fs = require("fs");
const path = require("path");
const mongoose = require("mongoose");
const jwt = require("jsonwebtoken");
const UserModel = require("../model/userModel");
const { formatAuthUser } = require("../utils/userFormatter");
const { isValidExpoPushToken } = require("../services/pushService");
const { checkBlockStatus, getBlockedPeerIdsSet } = require("../services/blockService");
const { refreshUserPresenceProfile } = require("../services/presenceService");

const LOCAL_DEVICE_URI_RE = /^(file|content|ph|assets-library):/i;
const DATA_URI_IMAGE_RE = /^data:image\/([a-zA-Z0-9.+-]+);base64,(.+)$/;
const UPLOADS_DIR = path.join(__dirname, "..", "uploads");

const saveBase64AvatarFile = (dataUri) => {
  const match = String(dataUri || "").trim().match(DATA_URI_IMAGE_RE);
  if (!match) return null;

  const rawSubtype = match[1].toLowerCase().replace(/[^a-z0-9]/g, "");
  const ext = rawSubtype === "jpeg" ? "jpg" : rawSubtype || "jpg";
  const buffer = Buffer.from(match[2], "base64");
  if (!buffer || buffer.length === 0) return null;

  fs.mkdirSync(UPLOADS_DIR, { recursive: true });
  const filename = `${Date.now()}-${Math.round(Math.random() * 1e6)}.${ext}`;
  fs.writeFileSync(path.join(UPLOADS_DIR, filename), buffer);
  return `/uploads/${filename}`;
};

const getUploadedAvatarFile = (req) =>
  req.file ||
  req.files?.avatar?.[0] ||
  req.files?.file?.[0] ||
  req.files?.image?.[0] ||
  req.files?.photo?.[0] ||
  null;
const parseOptionalBoolean = (val) => {
  if (typeof val === "boolean") return val;
  if (val === "true") return true;
  if (val === "false") return false;
  return undefined;
};

// Get all verified users for Chats contact list
const getAllUsers = async (req, res) => {
  const timestamp = new Date().toLocaleTimeString();
  try {
    console.log(`[BACKEND API] [${timestamp}] 👥 Fetching verified users list`);
    // Fetch only verified accounts (email-verified or mobile-verified)
    const users = await UserModel.find(
      { $or: [{ isEmailVerified: true }, { isMobileVerified: true }] },
      { password: 0 }
    ).sort({ createdAt: -1 });

    const isOnlineFn = req.app.get("isUserOnline");
    let viewerId = null;
    const authHeader = req.headers?.authorization;
    if (authHeader) {
      try {
        const token = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : authHeader.trim();
        const decoded = jwt.verify(token, process.env.JWT_SECRET || "arpit123");
        viewerId = decoded?.userId || decoded?.id || null;
      } catch {
        viewerId = null;
      }
    }
    const blockedPeers = viewerId ? await getBlockedPeerIdsSet(viewerId) : new Set();

    const formattedUsers = users.map((u) => {
      const idStr = u._id.toString();
      const isBlockedPair = blockedPeers.has(idStr);
      const showLastSeen = !isBlockedPair && u.showLastSeen !== false;
      const online = showLastSeen
        ? isOnlineFn
          ? isOnlineFn(idStr)
          : Boolean(u.isOnline)
        : false;

      return {
        _id: idStr,
        id: idStr,
        name: u.fullName || u.name,
        fullName: u.fullName || u.name,
        userId: u.userId,
        email: u.email,
        mobileNumber: u.mobileNumber || null,
        avatarUrl: u.avatarUrl || null,
        about: u.about || "Hey there! I am using TAVRA.",
        showLastSeen,
        isOnline: online,
        lastSeen: showLastSeen ? u.lastSeen || null : null,
        createdAt: u.createdAt,
      };
    });

    console.log(
      `[BACKEND API] [${timestamp}] Found ${formattedUsers.length} verified users in database`
    );
    return res.status(200).json({
      message: "Users fetched successfully",
      data: formattedUsers,
      success: true,
    });
  } catch (error) {
    console.error(`[BACKEND API] [${timestamp}] 🚨 Failed to fetch users:`, error.message);
    return res.status(500).json({
      message: "Failed to fetch users",
      error: error.message,
      success: false,
    });
  }
};

// Get single user online, last seen, and profile summary
const getUserStatus = async (req, res) => {
  const timestamp = new Date().toLocaleTimeString();
  try {
    const { id } = req.params;

    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({
        success: false,
        message: "Invalid user ID format",
      });
    }

    const user = await UserModel.findById(
      id,
      "isOnline lastSeen fullName userId email mobileNumber avatarUrl about showLastSeen"
    );
    if (!user) {
      return res.status(404).json({
        success: false,
        message: "User not found",
      });
    }

    let isBlockedPair = false;
    const authHeader = req.headers?.authorization;
    if (authHeader) {
      try {
        const token = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : authHeader.trim();
        const decoded = jwt.verify(token, process.env.JWT_SECRET || "arpit123");
        const viewerId = decoded?.userId || decoded?.id || null;
        if (viewerId && String(viewerId) !== String(id)) {
          const blockStatus = await checkBlockStatus(viewerId, id);
          isBlockedPair = blockStatus.isBlocked;
        }
      } catch {
        isBlockedPair = false;
      }
    }

    const showLastSeen = !isBlockedPair && user.showLastSeen !== false;
    const isOnlineFn = req.app.get("isUserOnline");
    const online = showLastSeen
      ? isOnlineFn
        ? isOnlineFn(id)
        : Boolean(user.isOnline)
      : false;

    return res.status(200).json({
      success: true,
      data: {
        userId: user._id.toString(),
        username: user.userId,
        fullName: user.fullName || user.name,
        name: user.fullName || user.name,
        email: user.email,
        mobileNumber: user.mobileNumber || null,
        avatarUrl: user.avatarUrl || null,
        about: user.about || "Hey there! I am using TAVRA.",
        showLastSeen,
        isOnline: online,
        lastSeen: showLastSeen && user.lastSeen ? user.lastSeen.toISOString() : null,
      },
    });
  } catch (error) {
    console.error(`[BACKEND API] [${timestamp}] 🚨 Failed to fetch user status:`, error.message);
    return res.status(500).json({
      success: false,
      message: "Failed to fetch user status",
      error: error.message,
    });
  }
};

/**
 * PATCH /user/profile
 * Update authenticated user's profile (fullName, about, avatarUrl or uploaded avatar file, privacy settings).
 */
const updateProfile = async (req, res) => {
  const timestamp = new Date().toLocaleTimeString();
  try {
    const currentUserId = req.user?.userId || req.user?.id;
    if (!currentUserId || !mongoose.Types.ObjectId.isValid(currentUserId)) {
      return res.status(401).json({
        success: false,
        message: "Unauthorized: Invalid user session",
      });
    }

    const user = await UserModel.findById(currentUserId);
    if (!user) {
      return res.status(404).json({
        success: false,
        message: "User not found",
      });
    }

    const body = req.body || {};

    if (body.fullName !== undefined) {
      const trimmedName = String(body.fullName).trim();
      if (!trimmedName || trimmedName.length < 2) {
        return res.status(400).json({
          success: false,
          message: "Display name must be at least 2 characters long.",
        });
      }
      user.fullName = trimmedName.slice(0, 80);
    }

    if (body.about !== undefined) {
      user.about = String(body.about).trim().slice(0, 200);
    }

    const uploadedFile = getUploadedAvatarFile(req);
    const hasJsonAvatarField =
      body.avatarUrl !== undefined ||
      body.avatar !== undefined ||
      body.profilePhoto !== undefined;

    if (uploadedFile) {
      user.avatarUrl = `/uploads/${uploadedFile.filename}`;
    } else if (hasJsonAvatarField) {
      const rawAvatar =
        body.avatarUrl !== undefined
          ? body.avatarUrl
          : body.avatar !== undefined
            ? body.avatar
            : body.profilePhoto;
      const trimmedAvatar = rawAvatar ? String(rawAvatar).trim() : "";

      if (!trimmedAvatar) {
        user.avatarUrl = null;
      } else if (DATA_URI_IMAGE_RE.test(trimmedAvatar)) {
        const savedPath = saveBase64AvatarFile(trimmedAvatar);
        if (!savedPath) {
          return res.status(400).json({
            success: false,
            message: "Invalid base64 image payload.",
          });
        }
        user.avatarUrl = savedPath;
      } else if (LOCAL_DEVICE_URI_RE.test(trimmedAvatar)) {
        return res.status(400).json({
          success: false,
          message:
            "Local device file URIs cannot be saved as profile avatars. Upload the image via multipart form-data or base64.",
        });
      } else {
        user.avatarUrl = trimmedAvatar;
      }
    }

    const nextShowLastSeen = parseOptionalBoolean(body.showLastSeen);
    if (nextShowLastSeen !== undefined) {
      user.showLastSeen = nextShowLastSeen;
    }

    const nextShowReadReceipts = parseOptionalBoolean(body.showReadReceipts);
    if (nextShowReadReceipts !== undefined) {
      user.showReadReceipts = nextShowReadReceipts;
    }

    const nextShowLivePresence = parseOptionalBoolean(body.showLivePresence);
    if (nextShowLivePresence !== undefined) {
      user.showLivePresence = nextShowLivePresence;
    }

    const nextNotificationsEnabled = parseOptionalBoolean(body.notificationsEnabled);
    if (nextNotificationsEnabled !== undefined) {
      user.notificationsEnabled = nextNotificationsEnabled;
    }

    await user.save();

    const formattedUser = formatAuthUser(user);
    console.log(
      `[BACKEND API] [${timestamp}] ✅ Updated profile for ${user.userId} (${currentUserId})`
    );

    // Broadcast profile & visibility changes in real time
    const io = req.app?.get("io");
    const isOnlineFn = req.app?.get("isUserOnline");
    if (io) {
      io.emit("user_profile_updated", {
        userId: formattedUser.id,
        fullName: formattedUser.fullName,
        name: formattedUser.name,
        avatarUrl: formattedUser.avatarUrl,
        about: formattedUser.about,
        showLastSeen: formattedUser.showLastSeen,
        showLivePresence: formattedUser.showLivePresence,
        isOnline:
          formattedUser.showLastSeen && isOnlineFn
            ? isOnlineFn(formattedUser.id)
            : false,
        lastSeen:
          formattedUser.showLastSeen && user.lastSeen
            ? user.lastSeen.toISOString()
            : null,
      });

      refreshUserPresenceProfile(
        formattedUser.id,
        {
          fullName: formattedUser.fullName,
          avatarUrl: formattedUser.avatarUrl,
          showLivePresence: formattedUser.showLivePresence,
        },
        io
      );
    }

    return res.status(200).json({
      success: true,
      message: "Profile updated successfully",
      avatarUrl: formattedUser.avatarUrl,
      user: formattedUser,
    });
  } catch (error) {
    console.error(`[BACKEND API] [${timestamp}] 🚨 Failed to update profile:`, error.message);
    return res.status(500).json({
      success: false,
      message: "Failed to update profile",
      error: error.message,
    });
  }
};

/**
 * POST /user/push-token
 * Register an Expo push token for the authenticated user.
 */
const registerPushToken = async (req, res) => {
  try {
    const currentUserId = req.user?.userId || req.user?.id;
    if (!currentUserId || !mongoose.Types.ObjectId.isValid(currentUserId)) {
      return res.status(401).json({
        success: false,
        message: "Unauthorized: Invalid user session",
      });
    }

    const token = typeof req.body?.token === "string" ? req.body.token.trim() : "";
    if (!isValidExpoPushToken(token)) {
      return res.status(400).json({
        success: false,
        message: "Invalid Expo push token format",
      });
    }

    const updated = await UserModel.findByIdAndUpdate(
      currentUserId,
      { $addToSet: { expoPushTokens: token } },
      { new: true, select: "expoPushTokens userId" }
    ).lean();

    console.log(
      `[PUSH TOKEN] ✅ Registered token for user=${currentUserId} (${updated?.userId || "n/a"}), totalTokens=${updated?.expoPushTokens?.length || 1}, token=${token.slice(0, 28)}...`
    );

    return res.status(200).json({
      success: true,
      message: "Push token registered successfully",
    });
  } catch (error) {
    console.error("[BACKEND API] 🚨 Failed to register push token:", error.message);
    return res.status(500).json({
      success: false,
      message: "Failed to register push token",
      error: error.message,
    });
  }
};

/**
 * DELETE /user/push-token
 * Remove an Expo push token for the authenticated user (e.g. on logout).
 */
const removePushToken = async (req, res) => {
  try {
    const currentUserId = req.user?.userId || req.user?.id;
    if (!currentUserId || !mongoose.Types.ObjectId.isValid(currentUserId)) {
      return res.status(401).json({
        success: false,
        message: "Unauthorized: Invalid user session",
      });
    }

    const token = typeof req.body?.token === "string" ? req.body.token.trim() : "";
    if (token) {
      await UserModel.findByIdAndUpdate(currentUserId, {
        $pull: { expoPushTokens: token },
      });
      console.log(
        `[PUSH TOKEN] 🗑️ Removed token for user=${currentUserId}: ${token.slice(0, 28)}...`
      );
    } else {
      await UserModel.findByIdAndUpdate(currentUserId, {
        $set: { expoPushTokens: [] },
      });
      console.log(`[PUSH TOKEN] 🗑️ Cleared all push tokens for user=${currentUserId}`);
    }

    return res.status(200).json({
      success: true,
      message: "Push token removed successfully",
    });
  } catch (error) {
    console.error("[BACKEND API] 🚨 Failed to remove push token:", error.message);
    return res.status(500).json({
      success: false,
      message: "Failed to remove push token",
      error: error.message,
    });
  }
};

module.exports = {
  getAllUsers,
  getUserStatus,
  updateProfile,
  registerPushToken,
  removePushToken,
};
