const mongoose = require("mongoose");
const BlockedUserModel = require("../model/blockedUserModel");
const UserModel = require("../model/userModel");
const { checkBlockStatus } = require("../services/blockService");
const { terminateActiveCallBetweenUsers } = require("../services/callService");
const { handleBlockRelationshipChanged } = require("../services/presenceService");

const formatBlockedUserItem = (record) => {
  const userDoc =
    record?.blockedUserId && typeof record.blockedUserId === "object" && record.blockedUserId._id
      ? record.blockedUserId
      : null;

  const targetId = userDoc
    ? userDoc._id.toString()
    : record?.blockedUserId
      ? String(record.blockedUserId)
      : "";

  const fullName = userDoc?.fullName || userDoc?.name || "Unknown User";

  return {
    id: targetId,
    _id: targetId,
    blockId: record?._id ? record._id.toString() : undefined,
    fullName,
    name: fullName,
    userId: userDoc?.userId || "",
    email: userDoc?.email || null,
    mobileNumber: userDoc?.mobileNumber || null,
    avatarUrl: userDoc?.avatarUrl || null,
    about: userDoc?.about || "Hey there! I am using TAVRA.",
    blockedAt: record?.createdAt ? new Date(record.createdAt).toISOString() : new Date().toISOString(),
  };
};

/**
 * POST /api/blocks/:userId
 * Block a contact for the authenticated user.
 */
const blockUser = async (req, res) => {
  const timestamp = new Date().toLocaleTimeString();
  try {
    const currentUserId = req.user?.userId || req.user?.id;
    const { userId: targetUserId } = req.params;

    if (!currentUserId || !mongoose.Types.ObjectId.isValid(String(currentUserId))) {
      return res.status(401).json({
        success: false,
        message: "Unauthorized: Invalid user session",
      });
    }

    if (!targetUserId || !mongoose.Types.ObjectId.isValid(String(targetUserId))) {
      return res.status(400).json({
        success: false,
        message: "Invalid target user ID format",
      });
    }

    const currentIdStr = String(currentUserId);
    const targetIdStr = String(targetUserId);

    if (currentIdStr === targetIdStr) {
      return res.status(400).json({
        success: false,
        message: "You cannot block yourself",
      });
    }

    const targetUser = await UserModel.findById(
      targetIdStr,
      "fullName name userId email mobileNumber avatarUrl about showLastSeen"
    ).lean();

    if (!targetUser) {
      return res.status(404).json({
        success: false,
        message: "User not found",
      });
    }

    const existingBlock = await BlockedUserModel.findOne({
      blockerId: currentIdStr,
      blockedUserId: targetIdStr,
    }).lean();

    if (existingBlock) {
      const status = await checkBlockStatus(currentIdStr, targetIdStr);
      return res.status(409).json({
        success: false,
        alreadyBlocked: true,
        message: "User is already blocked",
        data: {
          ...status,
          blockedUser: formatBlockedUserItem({
            _id: existingBlock._id,
            blockedUserId: targetUser,
            createdAt: existingBlock.createdAt,
          }),
        },
      });
    }

    const createdBlock = await BlockedUserModel.create({
      blockerId: currentIdStr,
      blockedUserId: targetIdStr,
      createdAt: new Date(),
    });

    const io = req.app?.get("io");

    // Terminate any active 1-to-1 ringing or ongoing call between both users
    await terminateActiveCallBetweenUsers(currentIdStr, targetIdStr, currentIdStr, io);
    await handleBlockRelationshipChanged(currentIdStr, targetIdStr, io);

    const status = await checkBlockStatus(currentIdStr, targetIdStr);
    const blockedUserPayload = formatBlockedUserItem({
      _id: createdBlock._id,
      blockedUserId: targetUser,
      createdAt: createdBlock.createdAt,
    });

    if (io) {
      // Sync all sessions of the blocker immediately
      io.to(currentIdStr).emit("block_status_updated", {
        targetUserId: targetIdStr,
        isBlocked: status.isBlocked,
        blockedByMe: true,
        blockedByThem: status.blockedByThem,
        blockedAt: createdBlock.createdAt.toISOString(),
        blockedUser: blockedUserPayload,
      });

      // Notify the other party's open chat state without revealing blocker identity toast,
      // and mask online/lastSeen presence in real time.
      io.to(targetIdStr).emit("block_status_updated", {
        targetUserId: currentIdStr,
        isBlocked: true,
        blockedByMe: status.blockedByThem,
        blockedByThem: true,
      });

      io.to(targetIdStr).emit("user_status_change", {
        userId: currentIdStr,
        isOnline: false,
        lastSeen: null,
      });

      io.to(currentIdStr).emit("user_status_change", {
        userId: targetIdStr,
        isOnline: false,
        lastSeen: null,
      });
    }

    console.log(
      `[BLOCK API] [${timestamp}] 🚫 User ${currentIdStr} blocked ${targetIdStr}`
    );

    return res.status(201).json({
      success: true,
      message: `${targetUser.fullName || "Contact"} has been blocked`,
      data: {
        ...status,
        blockedUser: blockedUserPayload,
      },
    });
  } catch (error) {
    if (error?.code === 11000) {
      return res.status(409).json({
        success: false,
        alreadyBlocked: true,
        message: "User is already blocked",
      });
    }
    console.error(`[BLOCK API] [${timestamp}] ❌ Failed to block user:`, error.message);
    return res.status(500).json({
      success: false,
      message: "Failed to block contact",
      error: error.message,
    });
  }
};

/**
 * DELETE /api/blocks/:userId
 * Unblock a previously blocked contact for the authenticated user.
 */
const unblockUser = async (req, res) => {
  const timestamp = new Date().toLocaleTimeString();
  try {
    const currentUserId = req.user?.userId || req.user?.id;
    const { userId: targetUserId } = req.params;

    if (!currentUserId || !mongoose.Types.ObjectId.isValid(String(currentUserId))) {
      return res.status(401).json({
        success: false,
        message: "Unauthorized: Invalid user session",
      });
    }

    if (!targetUserId || !mongoose.Types.ObjectId.isValid(String(targetUserId))) {
      return res.status(400).json({
        success: false,
        message: "Invalid target user ID format",
      });
    }

    const currentIdStr = String(currentUserId);
    const targetIdStr = String(targetUserId);

    if (currentIdStr === targetIdStr) {
      return res.status(400).json({
        success: false,
        message: "You cannot unblock yourself",
      });
    }

    const deleted = await BlockedUserModel.findOneAndDelete({
      blockerId: currentIdStr,
      blockedUserId: targetIdStr,
    }).lean();

    if (!deleted) {
      return res.status(404).json({
        success: false,
        message: "Block record not found",
      });
    }

    const status = await checkBlockStatus(currentIdStr, targetIdStr);
    const io = req.app?.get("io");
    const isOnlineFn = req.app?.get("isUserOnline");
    await handleBlockRelationshipChanged(currentIdStr, targetIdStr, io);

    if (io) {
      io.to(currentIdStr).emit("block_status_updated", {
        targetUserId: targetIdStr,
        isBlocked: status.isBlocked,
        blockedByMe: false,
        blockedByThem: status.blockedByThem,
        blockedAt: null,
      });

      io.to(targetIdStr).emit("block_status_updated", {
        targetUserId: currentIdStr,
        isBlocked: status.isBlocked,
        blockedByMe: status.blockedByThem,
        blockedByThem: false,
      });

      // If no block remains in either direction, restore live presence visibility if permitted
      if (!status.isBlocked) {
        const [currentUserDoc, targetUserDoc] = await Promise.all([
          UserModel.findById(currentIdStr, "isOnline lastSeen showLastSeen").lean(),
          UserModel.findById(targetIdStr, "isOnline lastSeen showLastSeen").lean(),
        ]);

        if (currentUserDoc && currentUserDoc.showLastSeen !== false) {
          const currentOnline = isOnlineFn ? isOnlineFn(currentIdStr) : Boolean(currentUserDoc.isOnline);
          io.to(targetIdStr).emit("user_status_change", {
            userId: currentIdStr,
            isOnline: currentOnline,
            lastSeen: !currentOnline && currentUserDoc.lastSeen ? currentUserDoc.lastSeen.toISOString() : null,
          });
        }

        if (targetUserDoc && targetUserDoc.showLastSeen !== false) {
          const targetOnline = isOnlineFn ? isOnlineFn(targetIdStr) : Boolean(targetUserDoc.isOnline);
          io.to(currentIdStr).emit("user_status_change", {
            userId: targetIdStr,
            isOnline: targetOnline,
            lastSeen: !targetOnline && targetUserDoc.lastSeen ? targetUserDoc.lastSeen.toISOString() : null,
          });
        }
      }
    }

    console.log(
      `[BLOCK API] [${timestamp}] ✅ User ${currentIdStr} unblocked ${targetIdStr}`
    );

    return res.status(200).json({
      success: true,
      message: "Contact has been unblocked",
      data: status,
    });
  } catch (error) {
    console.error(`[BLOCK API] [${timestamp}] ❌ Failed to unblock user:`, error.message);
    return res.status(500).json({
      success: false,
      message: "Failed to unblock contact",
      error: error.message,
    });
  }
};

/**
 * GET /api/blocks
 * Fetch all contacts blocked by the authenticated user.
 */
const getBlockedUsers = async (req, res) => {
  const timestamp = new Date().toLocaleTimeString();
  try {
    const currentUserId = req.user?.userId || req.user?.id;
    if (!currentUserId || !mongoose.Types.ObjectId.isValid(String(currentUserId))) {
      return res.status(401).json({
        success: false,
        message: "Unauthorized: Invalid user session",
      });
    }

    const records = await BlockedUserModel.find({ blockerId: String(currentUserId) })
      .sort({ createdAt: -1 })
      .populate("blockedUserId", "fullName name userId email mobileNumber avatarUrl about")
      .lean();

    const formatted = records
      .filter((r) => Boolean(r.blockedUserId))
      .map(formatBlockedUserItem);

    console.log(
      `[BLOCK API] [${timestamp}] 📋 Fetched ${formatted.length} blocked user(s) for ${currentUserId}`
    );

    return res.status(200).json({
      success: true,
      message: "Blocked users fetched successfully",
      count: formatted.length,
      data: formatted,
    });
  } catch (error) {
    console.error(`[BLOCK API] [${timestamp}] ❌ Failed to fetch blocked users:`, error.message);
    return res.status(500).json({
      success: false,
      message: "Failed to fetch blocked contacts",
      error: error.message,
    });
  }
};

/**
 * GET /api/blocks/:userId/status
 * Fetch block status between the authenticated user and `:userId`.
 */
const getBlockStatus = async (req, res) => {
  try {
    const currentUserId = req.user?.userId || req.user?.id;
    const { userId: targetUserId } = req.params;

    if (!currentUserId || !mongoose.Types.ObjectId.isValid(String(currentUserId))) {
      return res.status(401).json({
        success: false,
        message: "Unauthorized: Invalid user session",
      });
    }

    if (!targetUserId || !mongoose.Types.ObjectId.isValid(String(targetUserId))) {
      return res.status(400).json({
        success: false,
        message: "Invalid user ID format",
      });
    }

    const status = await checkBlockStatus(currentUserId, targetUserId);
    return res.status(200).json({
      success: true,
      data: status,
    });
  } catch (error) {
    console.error("[BLOCK API] ❌ Failed to fetch block status:", error.message);
    return res.status(500).json({
      success: false,
      message: "Failed to fetch block status",
      error: error.message,
    });
  }
};

module.exports = {
  blockUser,
  unblockUser,
  getBlockedUsers,
  getBlockStatus,
};
