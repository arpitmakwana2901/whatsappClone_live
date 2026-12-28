const mongoose = require("mongoose");

const reactionSchema = new mongoose.Schema(
  {
    userId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
    },
    emoji: {
      type: String,
      required: true,
    },
  },
  { _id: false }
);

const locationSchema = new mongoose.Schema(
  {
    latitude: {
      type: Number,
      required: true,
      min: -90,
      max: 90,
    },
    longitude: {
      type: Number,
      required: true,
      min: -180,
      max: 180,
    },
    address: {
      type: String,
      default: null,
      trim: true,
      maxlength: 500,
    },
    accuracy: {
      type: Number,
      default: null,
      min: 0,
    },
    capturedAt: {
      type: Date,
      default: null,
    },
    isLive: {
      type: Boolean,
      default: false,
    },
    durationMinutes: {
      type: Number,
      default: null,
      enum: [null, 15, 60, 480],
    },
    expiresAt: {
      type: Date,
      default: null,
    },
    stoppedAt: {
      type: Date,
      default: null,
    },
    isStopped: {
      type: Boolean,
      default: false,
    },
    lastUpdatedAt: {
      type: Date,
      default: null,
    },
    heading: {
      type: Number,
      default: null,
      min: 0,
      max: 360,
    },
    speed: {
      type: Number,
      default: null,
      min: 0,
    },
    comment: {
      type: String,
      default: null,
      trim: true,
      maxlength: 140,
    },
  },
  { _id: false }
);

const replyToSchema = new mongoose.Schema(
  {
    messageId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "message",
    },
    senderId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
    },
    senderName: {
      type: String,
      default: "",
    },
    text: {
      type: String,
      default: "",
    },
    messageType: {
      type: String,
      enum: ["text", "image", "file", "audio", "video_note", "location", "system"],
      default: "text",
    },
  },
  { _id: false }
);

const receiptEntrySchema = new mongoose.Schema(
  {
    userId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
    },
    at: {
      type: Date,
      default: Date.now,
    },
  },
  { _id: false }
);

const messageSchema = new mongoose.Schema({
  senderId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: "User",
    required: true,
  },
  receiverId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: "User",
    required: false,
    default: null,
  },
  groupId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: "group",
    default: null,
    index: true,
  },
  text: {
    type: String,
    default: "",
    trim: true,
  },
  messageType: {
    type: String,
    enum: ["text", "image", "file", "audio", "video_note", "location", "system"],
    default: "text",
  },
  clientTempId: {
    type: String,
    default: null,
    trim: true,
    maxlength: 120,
    index: true,
  },
  location: {
    type: locationSchema,
    default: null,
  },
  mediaUrl: {
    type: String,
    default: null,
  },
  fileName: {
    type: String,
    default: null,
  },
  fileSize: {
    type: Number,
    default: null,
  },
  mimeType: {
    type: String,
    default: null,
  },
  audioDuration: {
    type: Number,
    default: null,
  },
  videoDuration: {
    type: Number,
    default: null,
  },
  waveform: {
    type: [Number],
    default: undefined,
  },
  transcript: {
    type: String,
    default: null,
  },
  replyTo: {
    type: replyToSchema,
    default: null,
  },
  isForwarded: {
    type: Boolean,
    default: false,
  },
  isEdited: {
    type: Boolean,
    default: false,
  },
  editedAt: {
    type: Date,
    default: null,
  },
  isPinned: {
    type: Boolean,
    default: false,
    index: true,
  },
  pinnedAt: {
    type: Date,
    default: null,
  },
  pinnedBy: {
    type: mongoose.Schema.Types.ObjectId,
    ref: "User",
    default: null,
  },
  isViewOnce: {
    type: Boolean,
    default: false,
  },
  viewedBy: {
    type: [receiptEntrySchema],
    default: [],
  },
  viewOnceOpenedAt: {
    type: Date,
    default: null,
  },
  disappearingDuration: {
    type: Number,
    default: 0,
  },
  expiresAt: {
    type: Date,
    default: null,
    index: true,
  },
  reactions: {
    type: [reactionSchema],
    default: [],
  },
  isDeletedForEveryone: {
    type: Boolean,
    default: false,
  },
  deletedFor: {
    type: [{ type: mongoose.Schema.Types.ObjectId, ref: "User" }],
    default: [],
  },
  status: {
    type: String,
    enum: ["sent", "delivered", "seen"],
    default: "sent",
    index: true,
  },
  readReceiptSuppressed: {
    type: Boolean,
    default: false,
  },
  deliveredTo: {
    type: [receiptEntrySchema],
    default: [],
  },
  seenBy: {
    type: [receiptEntrySchema],
    default: [],
  },
  createdAt: {
    type: Date,
    default: Date.now,
  },
});

const MessageModel = mongoose.model("message", messageSchema);

module.exports = MessageModel;
