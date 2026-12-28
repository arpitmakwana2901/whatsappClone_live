const mongoose = require("mongoose");

const wallpaperConfigSchema = new mongoose.Schema(
  {
    type: {
      type: String,
      enum: ["default", "solid", "gradient", "image"],
      required: true,
    },
    presetId: {
      type: String,
      default: null,
      trim: true,
    },
    label: {
      type: String,
      default: null,
      trim: true,
      maxlength: 120,
    },
    color: {
      type: String,
      default: null,
      trim: true,
      maxlength: 40,
    },
    colors: {
      type: [String],
      default: undefined,
    },
    imageUri: {
      type: String,
      default: null,
      trim: true,
      maxlength: 1000,
    },
    dimOpacity: {
      type: Number,
      default: 0,
      min: 0,
      max: 0.85,
    },
    showDoodle: {
      type: Boolean,
      default: true,
    },
  },
  { _id: false }
);

const chatWallpaperSchema = new mongoose.Schema(
  {
    chatKey: {
      type: String,
      required: true,
      unique: true,
      index: true,
    },
    chatType: {
      type: String,
      enum: ["direct", "group"],
      required: true,
    },
    participants: {
      type: [{ type: mongoose.Schema.Types.ObjectId, ref: "User" }],
      default: [],
      index: true,
    },
    groupId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "group",
      default: null,
      index: true,
    },
    wallpaper: {
      type: wallpaperConfigSchema,
      required: true,
    },
    updatedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
    },
  },
  { timestamps: true }
);

const ChatWallpaperModel = mongoose.model("ChatWallpaper", chatWallpaperSchema);

module.exports = ChatWallpaperModel;
