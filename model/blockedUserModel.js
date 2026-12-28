const mongoose = require("mongoose");

const blockedUserSchema = new mongoose.Schema(
  {
    blockerId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
      index: true,
    },
    blockedUserId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
      index: true,
    },
    createdAt: {
      type: Date,
      default: Date.now,
    },
  },
  {
    versionKey: false,
  }
);

// Prevent duplicate block records for the same blocker -> blockedUser pair
blockedUserSchema.index({ blockerId: 1, blockedUserId: 1 }, { unique: true });

const BlockedUserModel = mongoose.model("BlockedUser", blockedUserSchema);

module.exports = BlockedUserModel;
