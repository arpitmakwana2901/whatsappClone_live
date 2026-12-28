const express = require("express");
const auth = require("../middleware/auth");
const upload = require("../utils/uploadMiddleware");
const {
  getChatHistory,
  getConversationsSummary,
  uploadMedia,
  deleteMessage,
  editMessage,
  openViewOnceMessage,
  getDisappearingSetting,
  updateDisappearingSetting,
  reactToMessage,
  markAllChatsRead,
  markConversationRead,
  pinMessage,
  sendNotificationReply,
  deleteSelectedChats,
} = require("../controllers/messageController");

const messageRoute = express.Router();

// GET /messages/conversations - Fetch list of active conversations with unread counts and last message (Protected with JWT auth)
messageRoute.get("/conversations", auth, getConversationsSummary);

// POST /messages/read-all - Mark all unread messages as seen (Protected with JWT auth)
messageRoute.post("/read-all", auth, markAllChatsRead);

// POST /messages/reply - Send a text reply via REST (used by notification inline reply)
messageRoute.post("/reply", auth, sendNotificationReply);

// POST /messages/mark-read - Mark a direct or group chat as read via REST (used by notification action)
messageRoute.post("/mark-read", auth, markConversationRead);

// POST /messages/delete-chats - Delete selected or all conversations for current user (Protected with JWT auth)
messageRoute.post("/delete-chats", auth, deleteSelectedChats);

// GET /messages/disappearing/:contactId - Get disappearing messages timer for a 1-on-1 chat
messageRoute.get("/disappearing/:contactId", auth, getDisappearingSetting);

// PUT/PATCH /messages/disappearing/:contactId - Update disappearing messages timer for a 1-on-1 chat
messageRoute.put("/disappearing/:contactId", auth, updateDisappearingSetting);
messageRoute.patch("/disappearing/:contactId", auth, updateDisappearingSetting);

// POST /messages/upload - Upload image, file, or voice note audio (Protected with JWT auth)
messageRoute.post("/upload", auth, upload.single("file"), uploadMedia);

// PATCH /messages/:messageId - Edit a sent text message within 15 minutes (Protected with JWT auth)
messageRoute.patch("/:messageId", auth, editMessage);

// POST /messages/:messageId/view-once - Mark a view-once photo/video as opened (Protected with JWT auth)
messageRoute.post("/:messageId/view-once", auth, openViewOnceMessage);

// DELETE /messages/:messageId - Delete message for me or for everyone (Protected with JWT auth)
messageRoute.delete("/:messageId", auth, deleteMessage);

// POST /messages/:messageId/react - Add/toggle emoji reaction on a message (Protected with JWT auth)
messageRoute.post("/:messageId/react", auth, reactToMessage);

// POST /messages/:messageId/pin - Pin or unpin a message inside a chat (Protected with JWT auth)
messageRoute.post("/:messageId/pin", auth, pinMessage);

// GET /messages/:contactId - Fetch conversation history with a specific contact (Protected with JWT auth)
messageRoute.get("/:contactId", auth, getChatHistory);

module.exports = messageRoute;
