const fs = require("fs");
const path = require("path");
const mongoose = require("mongoose");
const AiMessageModel = require("../model/aiMessageModel");
const GroupModel = require("../model/groupModel");
const MessageModel = require("../model/messageModel");
const UserModel = require("../model/userModel");
const {
  generateGeminiReply,
  getActiveGeminiModel,
  isGeminiConfigured,
  rewriteMessageTone,
  generateSmartReplies,
  transcribeAudioNote,
} = require("../services/geminiService");

const UPLOADS_DIR = path.resolve(__dirname, "..", "uploads");

const CONTEXT_HISTORY_LIMIT = 16;
const MAX_PROMPT_LENGTH = 4000;

const formatAiMessage = (doc) => ({
  _id: String(doc._id),
  role: doc.role,
  text: doc.text,
  model: doc.model || getActiveGeminiModel(),
  isError: Boolean(doc.isError),
  createdAt: doc.createdAt ? new Date(doc.createdAt).toISOString() : new Date().toISOString(),
});

/**
 * GET /ai/history - Fetch persisted Gemini AI messages for the logged-in user.
 */
const getAiHistory = async (req, res) => {
  try {
    const userId = req.user?.userId;
    if (!userId || !mongoose.Types.ObjectId.isValid(userId)) {
      return res.status(401).json({
        success: false,
        message: "Unauthorized: Invalid user session",
      });
    }

    const messages = await AiMessageModel.find({ userId })
      .sort({ createdAt: 1 })
      .limit(100)
      .lean();

    return res.status(200).json({
      success: true,
      configured: isGeminiConfigured(),
      model: getActiveGeminiModel(),
      data: messages.map(formatAiMessage),
    });
  } catch (error) {
    console.error("[AI API] Error fetching AI history:", error.message);
    return res.status(500).json({
      success: false,
      message: "Failed to load Gemini AI chat history.",
    });
  }
};

/**
 * POST /ai/chat - Send a prompt to Gemini AI and persist both turns.
 */
const sendAiChat = async (req, res) => {
  try {
    const userId = req.user?.userId;
    if (!userId || !mongoose.Types.ObjectId.isValid(userId)) {
      return res.status(401).json({
        success: false,
        message: "Unauthorized: Invalid user session",
      });
    }

    const prompt = typeof req.body?.prompt === "string" ? req.body.prompt.trim() : "";
    if (!prompt) {
      return res.status(400).json({
        success: false,
        message: "Please enter a message before sending.",
      });
    }

    if (prompt.length > MAX_PROMPT_LENGTH) {
      return res.status(400).json({
        success: false,
        message: `Message is too long (max ${MAX_PROMPT_LENGTH} characters).`,
      });
    }

    if (!isGeminiConfigured()) {
      return res.status(503).json({
        success: false,
        message:
          "Gemini API key is not configured yet. Add GEMINI_API_KEY in backend/.env and restart the server.",
      });
    }

    const [recentHistory, userDoc] = await Promise.all([
      AiMessageModel.find({ userId, isError: { $ne: true } })
        .sort({ createdAt: -1 })
        .limit(CONTEXT_HISTORY_LIMIT)
        .lean(),
      UserModel.findById(userId, "fullName").lean(),
    ]);

    const chronologicalHistory = recentHistory.reverse();

    const { text: replyText, model } = await generateGeminiReply({
      historyMessages: chronologicalHistory,
      userPrompt: prompt,
      userName: userDoc?.fullName || "",
    });

    const userMessageDoc = await AiMessageModel.create({
      userId,
      role: "user",
      text: prompt,
      model,
    });

    const assistantMessageDoc = await AiMessageModel.create({
      userId,
      role: "model",
      text: replyText,
      model,
    });

    return res.status(200).json({
      success: true,
      data: {
        userMessage: formatAiMessage(userMessageDoc),
        assistantMessage: formatAiMessage(assistantMessageDoc),
      },
    });
  } catch (error) {
    console.error("[AI API] Error generating Gemini response:", error.message);
    const statusCode = error?.status || 500;
    return res.status(statusCode).json({
      success: false,
      message: error?.message || "Failed to generate Gemini response.",
    });
  }
};

/**
 * POST /ai/regenerate - Regenerate the latest assistant reply using existing context.
 */
const regenerateAiReply = async (req, res) => {
  try {
    const userId = req.user?.userId;
    if (!userId || !mongoose.Types.ObjectId.isValid(userId)) {
      return res.status(401).json({
        success: false,
        message: "Unauthorized: Invalid user session",
      });
    }

    if (!isGeminiConfigured()) {
      return res.status(503).json({
        success: false,
        message:
          "Gemini API key is not configured yet. Add GEMINI_API_KEY in backend/.env and restart the server.",
      });
    }

    const lastUserMessage = await AiMessageModel.findOne({
      userId,
      role: "user",
    })
      .sort({ createdAt: -1 })
      .lean();

    if (!lastUserMessage) {
      return res.status(400).json({
        success: false,
        message: "No previous user prompt found to regenerate.",
      });
    }

    // Remove model responses created after the last user prompt before regenerating
    await AiMessageModel.deleteMany({
      userId,
      role: "model",
      createdAt: { $gte: lastUserMessage.createdAt },
    });

    const [priorHistory, userDoc] = await Promise.all([
      AiMessageModel.find({
        userId,
        isError: { $ne: true },
        createdAt: { $lt: lastUserMessage.createdAt },
      })
        .sort({ createdAt: -1 })
        .limit(CONTEXT_HISTORY_LIMIT)
        .lean(),
      UserModel.findById(userId, "fullName").lean(),
    ]);

    const { text: replyText, model } = await generateGeminiReply({
      historyMessages: priorHistory.reverse(),
      userPrompt: lastUserMessage.text,
      userName: userDoc?.fullName || "",
    });

    const assistantMessageDoc = await AiMessageModel.create({
      userId,
      role: "model",
      text: replyText,
      model,
    });

    return res.status(200).json({
      success: true,
      data: {
        userMessage: formatAiMessage(lastUserMessage),
        assistantMessage: formatAiMessage(assistantMessageDoc),
      },
    });
  } catch (error) {
    console.error("[AI API] Error regenerating Gemini response:", error.message);
    const statusCode = error?.status || 500;
    return res.status(statusCode).json({
      success: false,
      message: error?.message || "Failed to regenerate Gemini response.",
    });
  }
};

/**
 * DELETE /ai/history - Clear all Gemini AI messages for the logged-in user.
 */
const clearAiHistory = async (req, res) => {
  try {
    const userId = req.user?.userId;
    if (!userId || !mongoose.Types.ObjectId.isValid(userId)) {
      return res.status(401).json({
        success: false,
        message: "Unauthorized: Invalid user session",
      });
    }

    const result = await AiMessageModel.deleteMany({ userId });

    return res.status(200).json({
      success: true,
      message: "AI chat history cleared",
      deletedCount: result.deletedCount || 0,
    });
  } catch (error) {
    console.error("[AI API] Error clearing AI history:", error.message);
    return res.status(500).json({
      success: false,
      message: "Failed to clear AI chat history.",
    });
  }
};

const formatChatMessageForAi = (msg, currentUserId, contactName) => {
  const populatedSender =
    msg.senderId && typeof msg.senderId === "object" && msg.senderId._id
      ? msg.senderId
      : null;
  const senderIdStr = populatedSender
    ? populatedSender._id.toString()
    : String(msg.senderId || "");
  const isMine = senderIdStr === String(currentUserId);
  const senderLabel = isMine
    ? "You"
    : populatedSender?.fullName || populatedSender?.name || contactName || "Contact";
  const type = msg.messageType || "text";
  const rawText = typeof msg.text === "string" ? msg.text.trim() : "";

  let text = rawText;
  if (type === "audio") {
    text = msg.transcript
      ? `[Voice note]: ${msg.transcript}`
      : `[Voice note${msg.audioDuration ? ` (${Math.round(msg.audioDuration)}s)` : ""}]`;
  } else if (type === "image") {
    text = rawText ? `[Photo]: ${rawText}` : "[Photo]";
  } else if (type === "file") {
    const label = msg.fileName || "Document";
    text = rawText ? `[File: ${label}]: ${rawText}` : `[File: ${label}]`;
  } else if (type === "location") {
    text = msg.location?.address
      ? `[Shared location: ${msg.location.address}]`
      : "[Shared location]";
  }

  return { senderLabel, text };
};

const resolveAudioMimeType = (mimeType, filePath) => {
  const normalized = typeof mimeType === "string" ? mimeType.toLowerCase().trim() : "";
  if (normalized === "audio/x-m4a" || normalized === "audio/m4a") {
    return "audio/mp4";
  }
  if (normalized && normalized.startsWith("audio/")) {
    return normalized;
  }

  const ext = path.extname(filePath || "").toLowerCase();
  const extMap = {
    ".m4a": "audio/mp4",
    ".mp4": "audio/mp4",
    ".webm": "audio/webm",
    ".mp3": "audio/mpeg",
    ".wav": "audio/wav",
    ".ogg": "audio/ogg",
    ".aac": "audio/aac",
    ".flac": "audio/flac",
  };
  return extMap[ext] || "audio/mp4";
};

/**
 * POST /ai/rewrite - Rewrite a draft message into Polite, Professional, or Gujlish tone.
 */
const rewriteChatMessage = async (req, res) => {
  try {
    const userId = req.user?.userId;
    if (!userId || !mongoose.Types.ObjectId.isValid(userId)) {
      return res.status(401).json({ success: false, message: "Unauthorized: Invalid user session" });
    }

    const text = typeof req.body?.text === "string" ? req.body.text.trim() : "";
    const tone = typeof req.body?.tone === "string" ? req.body.tone.trim().toLowerCase() : "polite";
    const contactName = typeof req.body?.contactName === "string" ? req.body.contactName.trim() : "";

    if (!text) {
      return res.status(400).json({ success: false, message: "Please type a message to rewrite." });
    }
    if (text.length > 2000) {
      return res.status(400).json({ success: false, message: "Message is too long to rewrite." });
    }
    if (!["polite", "professional", "gujlish"].includes(tone)) {
      return res.status(400).json({
        success: false,
        message: "Tone must be one of: polite, professional, gujlish.",
      });
    }
    if (!isGeminiConfigured()) {
      return res.status(503).json({
        success: false,
        message: "Gemini API key is not configured yet. Add GEMINI_API_KEY in backend/.env.",
      });
    }

    const result = await rewriteMessageTone({ text, tone, contactName });
    return res.status(200).json({
      success: true,
      data: result,
    });
  } catch (error) {
    console.error("[AI API] Error rewriting message:", error.message);
    return res.status(error?.status || 500).json({
      success: false,
      message: error?.message || "Failed to rewrite message.",
    });
  }
};

/**
 * POST /ai/smart-reply - Generate 3 quick reply suggestions based on recent chat messages.
 */
const getChatSmartReplies = async (req, res) => {
  try {
    const userId = req.user?.userId;
    if (!userId || !mongoose.Types.ObjectId.isValid(userId)) {
      return res.status(401).json({ success: false, message: "Unauthorized: Invalid user session" });
    }

    const contactId = typeof req.body?.contactId === "string" ? req.body.contactId.trim() : "";
    const groupId = typeof req.body?.groupId === "string" ? req.body.groupId.trim() : "";
    const contactNameParam =
      typeof req.body?.contactName === "string" ? req.body.contactName.trim() : "";

    if (!groupId && (!contactId || !mongoose.Types.ObjectId.isValid(contactId))) {
      return res.status(400).json({ success: false, message: "Valid contactId or groupId is required." });
    }
    if (groupId && !mongoose.Types.ObjectId.isValid(groupId)) {
      return res.status(400).json({ success: false, message: "Valid groupId is required." });
    }
    if (!isGeminiConfigured()) {
      return res.status(503).json({
        success: false,
        message: "Gemini API key is not configured yet. Add GEMINI_API_KEY in backend/.env.",
      });
    }

    const currentObjId = new mongoose.Types.ObjectId(userId);
    const userDoc = await UserModel.findById(userId, "fullName name").lean();
    const resolvedUserName = userDoc?.fullName || userDoc?.name || "You";

    let resolvedContactName = contactNameParam || "Contact";
    let recentDocs = [];

    if (groupId) {
      const groupDoc = await GroupModel.findById(groupId, "name members").lean();
      const isMember = Boolean(
        groupDoc &&
          Array.isArray(groupDoc.members) &&
          groupDoc.members.some((m) => String(m.userId) === String(userId))
      );
      if (!isMember) {
        return res.status(403).json({ success: false, message: "Not a member of this group." });
      }
      resolvedContactName = contactNameParam || groupDoc.name || "Group";
      recentDocs = await MessageModel.find({
        groupId,
        messageType: { $ne: "system" },
        deletedFor: { $ne: currentObjId },
        isDeletedForEveryone: { $ne: true },
      })
        .populate("senderId", "fullName name")
        .sort({ createdAt: -1 })
        .limit(8)
        .lean();
    } else {
      const [docs, contactDoc] = await Promise.all([
        MessageModel.find({
          groupId: null,
          deletedFor: { $ne: currentObjId },
          isDeletedForEveryone: { $ne: true },
          $or: [
            { senderId: userId, receiverId: contactId },
            { senderId: contactId, receiverId: userId },
          ],
        })
          .sort({ createdAt: -1 })
          .limit(8)
          .lean(),
        UserModel.findById(contactId, "fullName name").lean(),
      ]);
      recentDocs = docs;
      resolvedContactName =
        contactNameParam || contactDoc?.fullName || contactDoc?.name || "Contact";
    }

    const formatted = recentDocs
      .reverse()
      .map((m) => formatChatMessageForAi(m, userId, resolvedContactName))
      .filter((m) => Boolean(m.text));

    const result = await generateSmartReplies({
      recentMessages: formatted,
      contactName: resolvedContactName,
      userName: resolvedUserName,
    });

    return res.status(200).json({
      success: true,
      data: result,
    });
  } catch (error) {
    console.error("[AI API] Error generating smart replies:", error.message);
    return res.status(error?.status || 500).json({
      success: false,
      message: error?.message || "Failed to generate smart replies.",
    });
  }
};

/**
 * POST /ai/transcribe - Transcribe a voice note message into text via Gemini.
 */
const transcribeVoiceNote = async (req, res) => {
  try {
    const userId = req.user?.userId;
    if (!userId || !mongoose.Types.ObjectId.isValid(userId)) {
      return res.status(401).json({ success: false, message: "Unauthorized: Invalid user session" });
    }

    const messageId = typeof req.body?.messageId === "string" ? req.body.messageId.trim() : "";
    if (!messageId || !mongoose.Types.ObjectId.isValid(messageId)) {
      return res.status(400).json({ success: false, message: "Valid messageId is required." });
    }

    const message = await MessageModel.findById(messageId);
    if (!message || message.isDeletedForEveryone) {
      return res.status(404).json({ success: false, message: "Voice note message not found." });
    }

    let isParticipant =
      String(message.senderId) === String(userId) ||
      (message.receiverId && String(message.receiverId) === String(userId));
    if (!isParticipant && message.groupId) {
      const memberMatch = await GroupModel.exists({
        _id: message.groupId,
        "members.userId": userId,
      });
      isParticipant = Boolean(memberMatch);
    }
    if (!isParticipant) {
      return res.status(403).json({
        success: false,
        message: "You do not have permission to transcribe this voice note.",
      });
    }

    if (message.messageType !== "audio" || !message.mediaUrl) {
      return res.status(400).json({
        success: false,
        message: "This message does not contain a voice note.",
      });
    }

    if (message.transcript && !req.body?.force) {
      return res.status(200).json({
        success: true,
        data: {
          messageId: String(message._id),
          transcript: message.transcript,
          cached: true,
        },
      });
    }

    if (!isGeminiConfigured()) {
      return res.status(503).json({
        success: false,
        message: "Gemini API key is not configured yet. Add GEMINI_API_KEY in backend/.env.",
      });
    }

    const uploadMatch = String(message.mediaUrl).match(/\/uploads\/([^/?#]+)$/);
    let audioBuffer;
    let resolvedMimeType = resolveAudioMimeType(message.mimeType, message.mediaUrl);

    if (uploadMatch && uploadMatch[1]) {
      const safeFileName = path.basename(uploadMatch[1]);
      const fullPath = path.resolve(UPLOADS_DIR, safeFileName);
      if (!fullPath.startsWith(UPLOADS_DIR + path.sep)) {
        return res.status(400).json({ success: false, message: "Invalid audio file path." });
      }
      if (!fs.existsSync(fullPath)) {
        return res.status(404).json({
          success: false,
          message: "Voice note audio file was not found on server.",
        });
      }
      audioBuffer = await fs.promises.readFile(fullPath);
      resolvedMimeType = resolveAudioMimeType(message.mimeType, fullPath);
    } else if (/^https?:\/\//i.test(message.mediaUrl)) {
      const audioRes = await fetch(message.mediaUrl);
      if (!audioRes.ok) {
        return res.status(404).json({
          success: false,
          message: "Could not download voice note audio for transcription.",
        });
      }
      const arrBuf = await audioRes.arrayBuffer();
      audioBuffer = Buffer.from(arrBuf);
      resolvedMimeType = resolveAudioMimeType(
        audioRes.headers.get("content-type") || message.mimeType,
        message.mediaUrl
      );
    } else {
      return res.status(400).json({
        success: false,
        message: "Unsupported audio URL format.",
      });
    }

    if (!audioBuffer || audioBuffer.length === 0) {
      return res.status(400).json({
        success: false,
        message: "Voice note audio file is empty.",
      });
    }

    const base64Audio = audioBuffer.toString("base64");
    const { transcript, model } = await transcribeAudioNote({
      base64Audio,
      mimeType: resolvedMimeType,
    });

    await MessageModel.updateOne(
      { _id: message._id },
      { $set: { transcript } }
    );

    return res.status(200).json({
      success: true,
      data: {
        messageId: String(message._id),
        transcript,
        model,
        cached: false,
      },
    });
  } catch (error) {
    console.error("[AI API] Error transcribing voice note:", error.message);
    return res.status(error?.status || 500).json({
      success: false,
      message: error?.message || "Failed to transcribe voice note.",
    });
  }
};

module.exports = {
  getAiHistory,
  sendAiChat,
  regenerateAiReply,
  clearAiHistory,
  rewriteChatMessage,
  getChatSmartReplies,
  transcribeVoiceNote,
};
