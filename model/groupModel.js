const mongoose = require("mongoose");

const groupMemberSchema = new mongoose.Schema(
  {
    userId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
    },
    role: {
      type: String,
      enum: ["admin", "member"],
      default: "member",
    },
    joinedAt: {
      type: Date,
      default: Date.now,
    },
  },
  { _id: false }
);

const groupSchema = new mongoose.Schema({
  name: {
    type: String,
    required: true,
    trim: true,
    maxlength: 100,
  },
  description: {
    type: String,
    default: "",
    trim: true,
    maxlength: 500,
  },
  avatarUrl: {
    type: String,
    default: null,
  },
  createdBy: {
    type: mongoose.Schema.Types.ObjectId,
    ref: "User",
    required: true,
  },
  members: {
    type: [groupMemberSchema],
    default: [],
  },
  onlyAdminsCanSend: {
    type: Boolean,
    default: false,
  },
  onlyAdminsCanEditInfo: {
    type: Boolean,
    default: true,
  },
  disappearingDuration: {
    type: Number,
    enum: [0, 86400, 604800, 7776000],
    default: 0,
  },
  lastMessageAt: {
    type: Date,
    default: Date.now,
    index: true,
  },
  createdAt: {
    type: Date,
    default: Date.now,
  },
});

groupSchema.index({ "members.userId": 1 });

const GroupModel = mongoose.model("group", groupSchema);

module.exports = GroupModel;
