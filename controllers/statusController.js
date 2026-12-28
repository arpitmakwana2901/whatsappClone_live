const fs = require("fs");
const path = require("path");
const mongoose = require("mongoose");
const StatusModel = require("../model/statusModel");
const UserModel = require("../model/userModel");

const DEFAULT_BACKGROUND_COLORS = ["#6C5CE7", "#00D4AA"];
const ALLOWED_PRIVACY_MODES = new Set(["contacts", "except", "only"]);

const normalizeIdList = (rawList, excludeSelfId) => {
  let candidate = rawList;
  if (typeof candidate === "string") {
    try {
      candidate = JSON.parse(candidate);
    } catch {
      candidate = candidate
        .split(",")
        .map((id) => id.trim())
        .filter(Boolean);
    }
  }
  if (!Array.isArray(candidate)) return [];

  const selfStr = excludeSelfId ? String(excludeSelfId) : "";
  const unique = new Set();
  for (const item of candidate) {
    const idStr = item?._id ? item._id.toString() : String(item || "").trim();
    if (
      idStr &&
      idStr !== selfStr &&
      mongoose.Types.ObjectId.isValid(idStr)
    ) {
      unique.add(idStr);
    }
  }
  return Array.from(unique);
};

const canUserViewStatus = (statusDoc, viewerUserId) => {
  if (!statusDoc) return false;
  const viewerStr = String(viewerUserId || "");
  if (!viewerStr) return false;

  const ownerId =
    statusDoc.userId && typeof statusDoc.userId === "object" && statusDoc.userId._id
      ? statusDoc.userId._id.toString()
      : String(statusDoc.userId || "");

  if (ownerId === viewerStr) return true;

  const mode = ALLOWED_PRIVACY_MODES.has(statusDoc.privacyMode)
    ? statusDoc.privacyMode
    : "contacts";

  if (mode === "contacts") return true;

  if (mode === "except") {
    const excluded = Array.isArray(statusDoc.excludedUserIds)
      ? statusDoc.excludedUserIds.map((id) => String(id))
      : [];
    return !excluded.includes(viewerStr);
  }

  if (mode === "only") {
    const included = Array.isArray(statusDoc.includedUserIds)
      ? statusDoc.includedUserIds.map((id) => String(id))
      : [];
    return included.includes(viewerStr);
  }

  return true;
};

const formatUserSummary = (userDoc) => {
  if (!userDoc) {
    return {
      id: "",
      fullName: "User",
      name: "User",
      userId: "",
      avatarUrl: null,
    };
  }

  const idStr = userDoc._id ? userDoc._id.toString() : String(userDoc.id || userDoc);
  const fullName = userDoc.fullName || userDoc.name || "User";
  return {
    id: idStr,
    fullName,
    name: fullName,
    userId: userDoc.userId || "",
    avatarUrl: userDoc.avatarUrl || null,
  };
};

const parseBackgroundColors = (rawColors) => {
  let candidate = rawColors;
  if (typeof candidate === "string") {
    try {
      candidate = JSON.parse(candidate);
    } catch {
      candidate = candidate
        .split(",")
        .map((c) => c.trim())
        .filter(Boolean);
    }
  }

  if (Array.isArray(candidate) && candidate.length >= 2) {
    const valid = candidate
      .slice(0, 2)
      .map((c) => String(c || "").trim())
      .filter((c) => /^#[0-9a-fA-F]{3,8}$/.test(c));
    if (valid.length === 2) {
      return valid;
    }
  }

  return DEFAULT_BACKGROUND_COLORS;
};

const formatStatusItem = (statusDoc, viewerUserId) => {
  const viewerStr = String(viewerUserId || "");
  const ownerObj =
    statusDoc.userId && typeof statusDoc.userId === "object" && statusDoc.userId._id
      ? statusDoc.userId
      : null;
  const ownerId = ownerObj ? ownerObj._id.toString() : String(statusDoc.userId);
  const isMine = ownerId === viewerStr;

  const rawViewers = Array.isArray(statusDoc.viewers) ? statusDoc.viewers : [];
  const hasViewed = rawViewers.some((entry) => {
    const entryId =
      entry?.userId && typeof entry.userId === "object" && entry.userId._id
        ? entry.userId._id.toString()
        : String(entry?.userId || "");
    return entryId === viewerStr;
  });

  const formattedViewers = isMine
    ? rawViewers
        .map((entry) => {
          const vObj =
            entry?.userId && typeof entry.userId === "object" && entry.userId._id
              ? entry.userId
              : null;
          const vId = vObj ? vObj._id.toString() : String(entry?.userId || "");
          return {
            userId: vId,
            fullName: vObj?.fullName || vObj?.name || "User",
            name: vObj?.fullName || vObj?.name || "User",
            handle: vObj?.userId || "",
            avatarUrl: vObj?.avatarUrl || null,
            viewedAt: entry?.viewedAt ? new Date(entry.viewedAt).toISOString() : null,
          };
        })
        .sort((a, b) => {
          const tA = a.viewedAt ? new Date(a.viewedAt).getTime() : 0;
          const tB = b.viewedAt ? new Date(b.viewedAt).getTime() : 0;
          return tB - tA;
        })
    : [];

  return {
    id: statusDoc._id.toString(),
    _id: statusDoc._id.toString(),
    userId: ownerId,
    user: formatUserSummary(ownerObj || { _id: ownerId }),
    type: statusDoc.type,
    text: statusDoc.text || "",
    mediaUrl: statusDoc.mediaUrl || null,
    backgroundColors:
      Array.isArray(statusDoc.backgroundColors) && statusDoc.backgroundColors.length >= 2
        ? statusDoc.backgroundColors.slice(0, 2)
        : DEFAULT_BACKGROUND_COLORS,
    viewers: formattedViewers,
    viewsCount: isMine ? formattedViewers.length : 0,
    hasViewed,
    privacyMode: ALLOWED_PRIVACY_MODES.has(statusDoc.privacyMode)
      ? statusDoc.privacyMode
      : "contacts",
    ...(isMine
      ? {
          excludedCount: Array.isArray(statusDoc.excludedUserIds)
            ? statusDoc.excludedUserIds.length
            : 0,
          includedCount: Array.isArray(statusDoc.includedUserIds)
            ? statusDoc.includedUserIds.length
            : 0,
        }
      : {}),
    createdAt: statusDoc.createdAt ? new Date(statusDoc.createdAt).toISOString() : null,
    expiresAt: statusDoc.expiresAt ? new Date(statusDoc.expiresAt).toISOString() : null,
  };
};

const cleanupUploadedFile = (mediaUrl) => {
  if (!mediaUrl || typeof mediaUrl !== "string" || !mediaUrl.startsWith("/uploads/")) {
    return;
  }
  const filename = path.basename(mediaUrl);
  const fullPath = path.join(__dirname, "..", "uploads", filename);
  fs.unlink(fullPath, () => {});
};

/**
 * POST /statuses
 * Create a new text or image status that expires after 24 hours.
 */
const createStatus = async (req, res) => {
  try {
    const currentUserId = req.user?.userId || req.user?.id;
    if (!currentUserId || !mongoose.Types.ObjectId.isValid(currentUserId)) {
      return res.status(401).json({
        success: false,
        message: "Unauthorized: Invalid user session",
      });
    }

    const rawText = req.body?.text ?? req.body?.caption ?? "";
    const text = String(rawText).trim();
    const backgroundColors = parseBackgroundColors(req.body?.backgroundColors);

    let statusType = "text";
    let mediaUrl = null;

    if (req.file) {
      if (!String(req.file.mimetype || "").startsWith("image/")) {
        fs.unlink(req.file.path, () => {});
        return res.status(400).json({
          success: false,
          message: "Only image files are supported for photo status updates.",
        });
      }
      statusType = "image";
      mediaUrl = `/uploads/${req.file.filename}`;
    } else if (req.body?.mediaUrl) {
      statusType = "image";
      mediaUrl = String(req.body.mediaUrl).trim();
    }

    if (statusType === "text" && !text) {
      return res.status(400).json({
        success: false,
        message: "Status text cannot be empty.",
      });
    }

    const ownerPrefs = await UserModel.findById(
      currentUserId,
      "statusPrivacyMode statusPrivacyExcludedIds statusPrivacyIncludedIds"
    ).lean();

    const requestedMode = req.body?.privacyMode ? String(req.body.privacyMode).trim() : "";
    const privacyMode = ALLOWED_PRIVACY_MODES.has(requestedMode)
      ? requestedMode
      : ALLOWED_PRIVACY_MODES.has(ownerPrefs?.statusPrivacyMode)
        ? ownerPrefs.statusPrivacyMode
        : "contacts";

    const excludedUserIds =
      req.body?.excludedUserIds !== undefined
        ? normalizeIdList(req.body.excludedUserIds, currentUserId)
        : normalizeIdList(ownerPrefs?.statusPrivacyExcludedIds, currentUserId);

    const includedUserIds =
      req.body?.includedUserIds !== undefined
        ? normalizeIdList(req.body.includedUserIds, currentUserId)
        : normalizeIdList(ownerPrefs?.statusPrivacyIncludedIds, currentUserId);

    const created = await StatusModel.create({
      userId: currentUserId,
      type: statusType,
      text: text.slice(0, 700),
      mediaUrl,
      backgroundColors,
      privacyMode,
      excludedUserIds: privacyMode === "except" ? excludedUserIds : [],
      includedUserIds: privacyMode === "only" ? includedUserIds : [],
    });

    const populated = await StatusModel.findById(created._id)
      .populate("userId", "fullName userId avatarUrl")
      .lean();

    const formatted = formatStatusItem(populated, currentUserId);
    const broadcastPayload = formatStatusItem(populated, "");

    const io = req.app?.get("io");
    if (io) {
      if (privacyMode === "contacts") {
        io.emit("status:created", broadcastPayload);
      } else if (privacyMode === "only") {
        const recipients = new Set([String(currentUserId), ...includedUserIds]);
        for (const recipientId of recipients) {
          io.to(recipientId).emit(
            "status:created",
            recipientId === String(currentUserId) ? formatted : broadcastPayload
          );
        }
      } else if (privacyMode === "except") {
        const excludedSet = new Set(excludedUserIds);
        io.to(String(currentUserId)).emit("status:created", formatted);
        if (io.sockets?.sockets) {
          for (const clientSocket of io.sockets.sockets.values()) {
            const targetUserId = clientSocket?.userId ? String(clientSocket.userId) : "";
            if (
              targetUserId &&
              targetUserId !== String(currentUserId) &&
              !excludedSet.has(targetUserId)
            ) {
              clientSocket.emit("status:created", broadcastPayload);
            }
          }
        }
      }
    }

    console.log(
      `[STATUS API] ✨ Created ${statusType} status=${formatted.id} (privacy=${privacyMode}) for user=${currentUserId}`
    );

    return res.status(201).json({
      success: true,
      message: "Status posted successfully",
      data: formatted,
    });
  } catch (error) {
    if (req.file?.path) {
      fs.unlink(req.file.path, () => {});
    }
    console.error("[STATUS API] ❌ Error creating status:", error.message);
    return res.status(500).json({
      success: false,
      message: "Failed to post status",
      error: error.message,
    });
  }
};

/**
 * GET /statuses
 * Fetch all active (non-expired) statuses grouped into `myStatuses` and `updates`.
 */
const getStatuses = async (req, res) => {
  try {
    const currentUserId = req.user?.userId || req.user?.id;
    if (!currentUserId || !mongoose.Types.ObjectId.isValid(currentUserId)) {
      return res.status(401).json({
        success: false,
        message: "Unauthorized: Invalid user session",
      });
    }

    const now = new Date();
    const docs = await StatusModel.find({ expiresAt: { $gt: now } })
      .sort({ createdAt: 1 })
      .populate("userId", "fullName userId avatarUrl")
      .populate("viewers.userId", "fullName userId avatarUrl")
      .lean();

    const myStatuses = [];
    const friendBuckets = new Map();

    for (const doc of docs) {
      if (!canUserViewStatus(doc, currentUserId)) {
        continue;
      }
      const formatted = formatStatusItem(doc, currentUserId);
      if (formatted.userId === String(currentUserId)) {
        myStatuses.push(formatted);
        continue;
      }

      if (!friendBuckets.has(formatted.userId)) {
        friendBuckets.set(formatted.userId, {
          user: formatted.user,
          statuses: [],
          latestAt: formatted.createdAt,
          hasUnviewed: false,
        });
      }

      const bucket = friendBuckets.get(formatted.userId);
      bucket.statuses.push(formatted);
      if (
        formatted.createdAt &&
        (!bucket.latestAt || new Date(formatted.createdAt) > new Date(bucket.latestAt))
      ) {
        bucket.latestAt = formatted.createdAt;
      }
      if (!formatted.hasViewed) {
        bucket.hasUnviewed = true;
      }
    }

    const updates = Array.from(friendBuckets.values()).sort((a, b) => {
      if (a.hasUnviewed !== b.hasUnviewed) {
        return a.hasUnviewed ? -1 : 1;
      }
      const timeA = a.latestAt ? new Date(a.latestAt).getTime() : 0;
      const timeB = b.latestAt ? new Date(b.latestAt).getTime() : 0;
      return timeB - timeA;
    });

    return res.status(200).json({
      success: true,
      data: {
        myStatuses,
        updates,
      },
    });
  } catch (error) {
    console.error("[STATUS API] ❌ Error fetching statuses:", error.message);
    return res.status(500).json({
      success: false,
      message: "Failed to load statuses",
      error: error.message,
    });
  }
};

/**
 * POST /statuses/:statusId/view
 * Mark an active status as viewed by the authenticated user.
 */
const viewStatus = async (req, res) => {
  try {
    const currentUserId = req.user?.userId || req.user?.id;
    const { statusId } = req.params;

    if (!currentUserId || !mongoose.Types.ObjectId.isValid(currentUserId)) {
      return res.status(401).json({
        success: false,
        message: "Unauthorized: Invalid user session",
      });
    }

    if (!statusId || !mongoose.Types.ObjectId.isValid(statusId)) {
      return res.status(400).json({
        success: false,
        message: "Invalid statusId",
      });
    }

    const now = new Date();
    const existing = await StatusModel.findOne({
      _id: statusId,
      expiresAt: { $gt: now },
    });

    if (!existing) {
      return res.status(404).json({
        success: false,
        message: "Status not found or expired",
      });
    }

    if (!canUserViewStatus(existing, currentUserId)) {
      return res.status(403).json({
        success: false,
        message: "You do not have permission to view this status",
      });
    }

    const ownerIdStr = existing.userId.toString();
    if (ownerIdStr === String(currentUserId)) {
      return res.status(200).json({
        success: true,
        data: {
          statusId: existing._id.toString(),
          hasViewed: true,
          viewsCount: existing.viewers.length,
        },
      });
    }

    const viewedAt = new Date();
    const updated = await StatusModel.findOneAndUpdate(
      {
        _id: statusId,
        expiresAt: { $gt: now },
        "viewers.userId": { $ne: currentUserId },
      },
      {
        $push: {
          viewers: {
            userId: currentUserId,
            viewedAt,
          },
        },
      },
      { new: true }
    );

    let viewsCount = existing.viewers.length;
    if (updated) {
      viewsCount = updated.viewers.length;
      const io = req.app?.get("io");
      if (io) {
        const viewerUser = await UserModel.findById(
          currentUserId,
          "fullName userId avatarUrl"
        ).lean();
        io.to(ownerIdStr).emit("status:viewed", {
          statusId: existing._id.toString(),
          ownerId: ownerIdStr,
          viewsCount,
          viewer: {
            userId: String(currentUserId),
            fullName: viewerUser?.fullName || "User",
            name: viewerUser?.fullName || "User",
            handle: viewerUser?.userId || "",
            avatarUrl: viewerUser?.avatarUrl || null,
            viewedAt: viewedAt.toISOString(),
          },
        });
      }
    }

    return res.status(200).json({
      success: true,
      data: {
        statusId: existing._id.toString(),
        hasViewed: true,
        viewsCount,
      },
    });
  } catch (error) {
    console.error("[STATUS API] ❌ Error recording status view:", error.message);
    return res.status(500).json({
      success: false,
      message: "Failed to record status view",
      error: error.message,
    });
  }
};

/**
 * DELETE /statuses/:statusId
 * Owner-only deletion of an active status.
 */
const deleteStatus = async (req, res) => {
  try {
    const currentUserId = req.user?.userId || req.user?.id;
    const { statusId } = req.params;

    if (!currentUserId || !mongoose.Types.ObjectId.isValid(currentUserId)) {
      return res.status(401).json({
        success: false,
        message: "Unauthorized: Invalid user session",
      });
    }

    if (!statusId || !mongoose.Types.ObjectId.isValid(statusId)) {
      return res.status(400).json({
        success: false,
        message: "Invalid statusId",
      });
    }

    const existing = await StatusModel.findById(statusId);
    if (!existing) {
      return res.status(404).json({
        success: false,
        message: "Status not found",
      });
    }

    if (existing.userId.toString() !== String(currentUserId)) {
      return res.status(403).json({
        success: false,
        message: "Only the status owner can delete this status",
      });
    }

    await StatusModel.deleteOne({ _id: statusId });
    cleanupUploadedFile(existing.mediaUrl);

    const io = req.app?.get("io");
    if (io) {
      io.emit("status:deleted", {
        statusId: existing._id.toString(),
        userId: String(currentUserId),
      });
    }

    console.log(`[STATUS API] 🗑️ Deleted status=${existing._id.toString()} by user=${currentUserId}`);

    return res.status(200).json({
      success: true,
      message: "Status deleted",
      data: {
        statusId: existing._id.toString(),
      },
    });
  } catch (error) {
    console.error("[STATUS API] ❌ Error deleting status:", error.message);
    return res.status(500).json({
      success: false,
      message: "Failed to delete status",
      error: error.message,
    });
  }
};

/**
 * GET /statuses/privacy
 * Retrieve the authenticated user's default WhatsApp-style status privacy settings.
 */
const getStatusPrivacy = async (req, res) => {
  try {
    const currentUserId = req.user?.userId || req.user?.id;
    if (!currentUserId || !mongoose.Types.ObjectId.isValid(currentUserId)) {
      return res.status(401).json({
        success: false,
        message: "Unauthorized: Invalid user session",
      });
    }

    const user = await UserModel.findById(
      currentUserId,
      "statusPrivacyMode statusPrivacyExcludedIds statusPrivacyIncludedIds"
    ).lean();

    if (!user) {
      return res.status(404).json({
        success: false,
        message: "User not found",
      });
    }

    const mode = ALLOWED_PRIVACY_MODES.has(user.statusPrivacyMode)
      ? user.statusPrivacyMode
      : "contacts";

    return res.status(200).json({
      success: true,
      data: {
        mode,
        excludedUserIds: normalizeIdList(user.statusPrivacyExcludedIds, currentUserId),
        includedUserIds: normalizeIdList(user.statusPrivacyIncludedIds, currentUserId),
      },
    });
  } catch (error) {
    console.error("[STATUS PRIVACY API] ❌ Error fetching status privacy:", error.message);
    return res.status(500).json({
      success: false,
      message: "Failed to load status privacy settings",
      error: error.message,
    });
  }
};

/**
 * PUT /statuses/privacy
 * Update the authenticated user's default status privacy settings.
 */
const updateStatusPrivacy = async (req, res) => {
  try {
    const currentUserId = req.user?.userId || req.user?.id;
    if (!currentUserId || !mongoose.Types.ObjectId.isValid(currentUserId)) {
      return res.status(401).json({
        success: false,
        message: "Unauthorized: Invalid user session",
      });
    }

    const rawMode = String(req.body?.mode || "").trim();
    if (!ALLOWED_PRIVACY_MODES.has(rawMode)) {
      return res.status(400).json({
        success: false,
        message: "Invalid status privacy mode. Expected 'contacts', 'except', or 'only'.",
      });
    }

    const updateDoc = {
      statusPrivacyMode: rawMode,
    };

    if (req.body?.excludedUserIds !== undefined) {
      updateDoc.statusPrivacyExcludedIds = normalizeIdList(
        req.body.excludedUserIds,
        currentUserId
      );
    }
    if (req.body?.includedUserIds !== undefined) {
      updateDoc.statusPrivacyIncludedIds = normalizeIdList(
        req.body.includedUserIds,
        currentUserId
      );
    }

    const updated = await UserModel.findByIdAndUpdate(
      currentUserId,
      { $set: updateDoc },
      {
        new: true,
        select: "statusPrivacyMode statusPrivacyExcludedIds statusPrivacyIncludedIds",
      }
    ).lean();

    if (!updated) {
      return res.status(404).json({
        success: false,
        message: "User not found",
      });
    }

    const resultData = {
      mode: updated.statusPrivacyMode || "contacts",
      excludedUserIds: normalizeIdList(updated.statusPrivacyExcludedIds, currentUserId),
      includedUserIds: normalizeIdList(updated.statusPrivacyIncludedIds, currentUserId),
    };

    console.log(
      `[STATUS PRIVACY API] 🔒 Updated for user=${currentUserId}: mode=${resultData.mode}, excluded=${resultData.excludedUserIds.length}, included=${resultData.includedUserIds.length}`
    );

    return res.status(200).json({
      success: true,
      message: "Status privacy updated",
      data: resultData,
    });
  } catch (error) {
    console.error("[STATUS PRIVACY API] ❌ Error updating status privacy:", error.message);
    return res.status(500).json({
      success: false,
      message: "Failed to update status privacy settings",
      error: error.message,
    });
  }
};

module.exports = {
  createStatus,
  getStatuses,
  viewStatus,
  deleteStatus,
  getStatusPrivacy,
  updateStatusPrivacy,
  formatStatusItem,
};
