const mongoose = require("mongoose");

const ALLOWED_DISAPPEARING_DURATIONS = new Set([0, 86400, 604800, 7776000]);

const getConversationKey = (userIdA, userIdB) => {
  const a = String(userIdA || "").trim();
  const b = String(userIdB || "").trim();
  if (!a || !b) return "";
  return a < b ? `${a}:${b}` : `${b}:${a}`;
};

const formatDisappearingDurationLabel = (seconds) => {
  const n = Number(seconds) || 0;
  if (n === 86400) return "24 hours";
  if (n === 604800) return "7 days";
  if (n === 7776000) return "90 days";
  return "Off";
};

const chatSettingSchema = new mongoose.Schema(
  {
    conversationKey: {
      type: String,
      required: true,
      unique: true,
      index: true,
    },
    participants: [
      {
        type: mongoose.Schema.Types.ObjectId,
        ref: "User",
        required: true,
      },
    ],
    disappearingDuration: {
      type: Number,
      enum: [0, 86400, 604800, 7776000],
      default: 0,
    },
    updatedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null,
    },
  },
  {
    timestamps: true,
  }
);

const ChatSettingModel = mongoose.model("chatSetting", chatSettingSchema);

module.exports = {
  ChatSettingModel,
  ALLOWED_DISAPPEARING_DURATIONS,
  getConversationKey,
  formatDisappearingDurationLabel,
};
