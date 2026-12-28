const mongoose = require("mongoose");
const BlockedUserModel = require("../model/blockedUserModel");

/**
 * Check whether a block relationship exists between two users in either direction.
 * Returns directional flags plus combined `isBlocked`.
 */
const checkBlockStatus = async (senderId, receiverId) => {
  const emptyResult = {
    isBlocked: false,
    blockedBySender: false,
    blockedByReceiver: false,
    blockedByMe: false,
    blockedByThem: false,
    canCommunicate: true,
    blockerId: null,
    blockedUserId: null,
    blockedAt: null,
  };

  if (!senderId || !receiverId) {
    return emptyResult;
  }

  const senderStr = String(senderId).trim();
  const receiverStr = String(receiverId).trim();

  if (
    !mongoose.Types.ObjectId.isValid(senderStr) ||
    !mongoose.Types.ObjectId.isValid(receiverStr) ||
    senderStr === receiverStr
  ) {
    return emptyResult;
  }

  const records = await BlockedUserModel.find({
    $or: [
      { blockerId: senderStr, blockedUserId: receiverStr },
      { blockerId: receiverStr, blockedUserId: senderStr },
    ],
  })
    .select("blockerId blockedUserId createdAt")
    .lean();

  if (!records || records.length === 0) {
    return emptyResult;
  }

  const bySenderRecord = records.find(
    (r) => String(r.blockerId) === senderStr && String(r.blockedUserId) === receiverStr
  );
  const byReceiverRecord = records.find(
    (r) => String(r.blockerId) === receiverStr && String(r.blockedUserId) === senderStr
  );

  const blockedBySender = Boolean(bySenderRecord);
  const blockedByReceiver = Boolean(byReceiverRecord);
  const isBlocked = blockedBySender || blockedByReceiver;
  const primaryRecord = bySenderRecord || byReceiverRecord;

  return {
    isBlocked,
    blockedBySender,
    blockedByReceiver,
    blockedByMe: blockedBySender,
    blockedByThem: blockedByReceiver,
    canCommunicate: !isBlocked,
    blockerId: primaryRecord ? String(primaryRecord.blockerId) : null,
    blockedUserId: primaryRecord ? String(primaryRecord.blockedUserId) : null,
    blockedAt: bySenderRecord?.createdAt
      ? new Date(bySenderRecord.createdAt).toISOString()
      : null,
  };
};

/**
 * Fetch all user IDs that have a block relationship with `userId` in either direction.
 */
const getBlockedPeerIdsSet = async (userId) => {
  if (!userId || !mongoose.Types.ObjectId.isValid(String(userId))) {
    return new Set();
  }
  const userStr = String(userId);
  const records = await BlockedUserModel.find({
    $or: [{ blockerId: userStr }, { blockedUserId: userStr }],
  })
    .select("blockerId blockedUserId")
    .lean();

  const blockedSet = new Set();
  for (const r of records) {
    const blocker = String(r.blockerId);
    const blocked = String(r.blockedUserId);
    if (blocker === userStr) {
      blockedSet.add(blocked);
    } else if (blocked === userStr) {
      blockedSet.add(blocker);
    }
  }
  return blockedSet;
};

/**
 * Reusable Express middleware to prevent actions between blocked users.
 * Looks up target user ID from `req.params[paramKey]` or `req.body[paramKey]`.
 */
const checkBlockMiddleware = (paramKey = "userId") => async (req, res, next) => {
  try {
    const currentUserId = req.user?.userId || req.user?.id;
    const targetUserId =
      req.params?.[paramKey] ||
      req.body?.[paramKey] ||
      req.params?.receiverId ||
      req.body?.receiverId ||
      req.params?.contactId;

    if (!currentUserId || !targetUserId) {
      return next();
    }

    if (
      !mongoose.Types.ObjectId.isValid(String(currentUserId)) ||
      !mongoose.Types.ObjectId.isValid(String(targetUserId))
    ) {
      return res.status(400).json({
        success: false,
        message: "Invalid user ID format",
      });
    }

    const status = await checkBlockStatus(currentUserId, targetUserId);
    if (status.isBlocked) {
      return res.status(403).json({
        success: false,
        reason: "blocked",
        message: status.blockedByMe
          ? "You have blocked this contact. Unblock them to continue."
          : "Action is not allowed because this contact is unavailable.",
        data: status,
      });
    }

    req.blockStatus = status;
    return next();
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: "Failed to verify block status",
      error: error.message,
    });
  }
};

module.exports = {
  checkBlockStatus,
  getBlockedPeerIdsSet,
  checkBlockMiddleware,
};
