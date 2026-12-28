const { GoogleGenAI } = require("@google/genai");

const DEFAULT_GEMINI_MODEL = "gemini-3.5-flash-lite";

let cachedClient = null;
let cachedApiKey = null;

/**
 * Returns the configured Gemini model name or the default fast model.
 */
const getActiveGeminiModel = () => {
  return process.env.GEMINI_MODEL?.trim() || DEFAULT_GEMINI_MODEL;
};

/**
 * Checks whether a Gemini API key is configured in the environment.
 */
const isGeminiConfigured = () => {
  return Boolean(process.env.GEMINI_API_KEY && process.env.GEMINI_API_KEY.trim().length > 0);
};

/**
 * Lazily returns a GoogleGenAI client instance keyed to the current API key.
 */
const getGeminiClient = () => {
  const apiKey = process.env.GEMINI_API_KEY?.trim();
  if (!apiKey) {
    const err = new Error(
      "GEMINI_API_KEY is not configured in backend/.env. Add your Google AI Studio key and restart the backend server."
    );
    err.status = 503;
    throw err;
  }

  if (!cachedClient || cachedApiKey !== apiKey) {
    cachedClient = new GoogleGenAI({ apiKey });
    cachedApiKey = apiKey;
  }

  return cachedClient;
};

/**
 * Converts recent database messages into Gemini Content[] format, ensuring
 * non-empty text parts and valid alternating roles.
 */
const buildGeminiContents = (historyMessages, currentPrompt) => {
  const contents = [];

  for (const msg of historyMessages) {
    const text = typeof msg?.text === "string" ? msg.text.trim() : "";
    if (!text || msg?.isError) continue;

    const role = msg.role === "model" ? "model" : "user";
    contents.push({
      role,
      parts: [{ text }],
    });
  }

  contents.push({
    role: "user",
    parts: [{ text: currentPrompt }],
  });

  return contents;
};

/**
 * Generates a response from Gemini using recent conversation context.
 */
const generateGeminiReply = async ({
  historyMessages = [],
  userPrompt,
  userName = "",
}) => {
  const client = getGeminiClient();
  const model = getActiveGeminiModel();
  const contents = buildGeminiContents(historyMessages, userPrompt);

  const systemInstruction = [
    "You are TAVRA AI, a smart, friendly, and concise assistant built inside the TAVRA mobile messaging app (powered by Google Gemini).",
    "Format answers cleanly for mobile reading: keep paragraphs short, use simple bullet points when listing steps, and avoid huge markdown tables.",
    "Reply in the same language the user writes in (English, Gujarati, Hindi, or Hinglish).",
    userName ? `The user's display name is ${userName}.` : "",
  ]
    .filter(Boolean)
    .join(" ");

  try {
    const response = await client.models.generateContent({
      model,
      contents,
      config: {
        systemInstruction,
        temperature: 0.7,
        maxOutputTokens: 1536,
      },
    });

    const replyText = response?.text?.trim();
    if (!replyText) {
      const emptyErr = new Error("Gemini returned an empty response. Please try rephrasing your prompt.");
      emptyErr.status = 502;
      throw emptyErr;
    }

    return {
      text: replyText,
      model,
    };
  } catch (error) {
    const status = error?.status || error?.statusCode;
    let rawMsg = error?.message || "Gemini request failed.";

    // Unwrap JSON error strings returned by the SDK into a readable message
    if (typeof rawMsg === "string" && rawMsg.trim().startsWith("{")) {
      try {
        const parsed = JSON.parse(rawMsg);
        if (parsed?.error?.message) {
          rawMsg = parsed.error.message;
        }
      } catch {
        // Keep original message if not valid JSON
      }
    }

    if (status === 401 || status === 403 || rawMsg.toLowerCase().includes("api key")) {
      const authErr = new Error(
        "Invalid or unauthorized GEMINI_API_KEY. Verify your key in backend/.env."
      );
      authErr.status = 502;
      throw authErr;
    }

    if (status === 429 || rawMsg.toLowerCase().includes("quota") || rawMsg.toLowerCase().includes("rate")) {
      const rateErr = new Error(
        "Gemini rate limit or quota exceeded. Please wait a moment and try again."
      );
      rateErr.status = 429;
      throw rateErr;
    }

    if (error?.status && typeof rawMsg === "string" && rawMsg !== error.message) {
      const cleanErr = new Error(rawMsg);
      cleanErr.status = error.status;
      throw cleanErr;
    }

    if (error?.status) {
      throw error;
    }

    const wrapped = new Error(rawMsg);
    wrapped.status = 502;
    throw wrapped;
  }
};

/**
 * Shared error normalizer for chat-integrated Gemini helpers.
 */
const normalizeGeminiError = (error) => {
  const status = error?.status || error?.statusCode;
  let rawMsg = error?.message || "Gemini request failed.";

  if (typeof rawMsg === "string" && rawMsg.trim().startsWith("{")) {
    try {
      const parsed = JSON.parse(rawMsg);
      if (parsed?.error?.message) {
        rawMsg = parsed.error.message;
      }
    } catch {
      // Keep original message if not valid JSON
    }
  }

  if (status === 401 || status === 403 || rawMsg.toLowerCase().includes("api key")) {
    const authErr = new Error(
      "Invalid or unauthorized GEMINI_API_KEY. Verify your key in backend/.env."
    );
    authErr.status = 502;
    return authErr;
  }

  if (status === 429 || rawMsg.toLowerCase().includes("quota") || rawMsg.toLowerCase().includes("rate")) {
    const rateErr = new Error(
      "Gemini rate limit or quota exceeded. Please wait a moment and try again."
    );
    rateErr.status = 429;
    return rateErr;
  }

  if (error?.status) {
    const cleanErr = new Error(rawMsg);
    cleanErr.status = error.status;
    return cleanErr;
  }

  const wrapped = new Error(rawMsg);
  wrapped.status = 502;
  return wrapped;
};

/**
 * Rewrite a draft message into a target tone (polite, professional, or gujlish).
 */
const rewriteMessageTone = async ({ text, tone = "polite", contactName = "" }) => {
  const client = getGeminiClient();
  const model = getActiveGeminiModel();

  const toneGuides = {
    polite:
      "Rewrite the message so it sounds warm, polite, respectful, and friendly while keeping the exact intent.",
    professional:
      "Rewrite the message so it is clear, concise, respectful, and professional for workplace or formal communication.",
    gujlish:
      "Rewrite the message in natural everyday Gujlish (Gujarati written in English/Roman letters, e.g., 'Ha bhai, thodi var ma call karu chhu'). Keep it warm, natural, and easy to read.",
  };

  const normalizedTone = String(tone).toLowerCase();
  const toneInstruction = toneGuides[normalizedTone] || toneGuides.polite;

  const systemInstruction = [
    "You are an AI writing assistant inside the TAVRA messaging app.",
    toneInstruction,
    contactName ? `The recipient's name is ${contactName}.` : "",
    "Return ONLY the rewritten message text. Do not wrap it in quotes, do not add explanations, and keep it concise for chat.",
  ]
    .filter(Boolean)
    .join(" ");

  try {
    const response = await client.models.generateContent({
      model,
      contents: [{ role: "user", parts: [{ text }] }],
      config: {
        systemInstruction,
        temperature: 0.6,
        maxOutputTokens: 512,
      },
    });

    const rewritten = response?.text?.trim().replace(/^["']|["']$/g, "");
    if (!rewritten) {
      const emptyErr = new Error("Gemini could not rewrite this message. Please try again.");
      emptyErr.status = 502;
      throw emptyErr;
    }

    return { text: rewritten, tone: normalizedTone, model };
  } catch (error) {
    throw normalizeGeminiError(error);
  }
};

/**
 * Suggest 3 short smart replies based on recent messages in a chat.
 */
const generateSmartReplies = async ({
  recentMessages = [],
  contactName = "Contact",
  userName = "Me",
}) => {
  const client = getGeminiClient();
  const model = getActiveGeminiModel();

  const transcript = recentMessages
    .map((m) => `${m.senderLabel}: ${m.text}`)
    .join("\n");

  const systemInstruction = [
    "You suggest quick WhatsApp-style replies inside the TAVRA chat app.",
    "Based on the conversation below, generate exactly 3 short, natural, ready-to-send reply options (each under 12 words).",
    "Match the language and vibe of the conversation (e.g. English, Gujlish, Hindi, or Gujarati).",
    "Make the 3 options distinct (e.g., affirmative/helpful, brief/casual, or follow-up question).",
    'Return ONLY a valid JSON array of 3 strings, like ["Sounds good!", "On my way!", "Can we do 5 PM?"].',
  ].join(" ");

  const prompt = transcript
    ? `Conversation between ${userName || "You"} and ${contactName}:\n${transcript}\n\nSuggest 3 quick replies for ${userName || "You"}:`
    : `No prior messages yet with ${contactName}. Suggest 3 friendly greeting starters:`;

  try {
    const response = await client.models.generateContent({
      model,
      contents: [{ role: "user", parts: [{ text: prompt }] }],
      config: {
        systemInstruction,
        temperature: 0.7,
        maxOutputTokens: 256,
        responseMimeType: "application/json",
      },
    });

    const raw = response?.text?.trim() || "";
    let suggestions = [];
    try {
      const cleaned = raw.replace(/^```json\s*/i, "").replace(/```$/i, "").trim();
      const parsed = JSON.parse(cleaned);
      if (Array.isArray(parsed)) {
        suggestions = parsed
          .map((item) => (typeof item === "string" ? item.trim() : ""))
          .filter(Boolean)
          .slice(0, 3);
      }
    } catch {
      suggestions = raw
        .split("\n")
        .map((line) => line.replace(/^[-*\d.)\s"]+/, "").replace(/["']+$/, "").trim())
        .filter(Boolean)
        .slice(0, 3);
    }

    if (suggestions.length === 0) {
      const emptyErr = new Error("Could not generate smart replies. Please try again.");
      emptyErr.status = 502;
      throw emptyErr;
    }

    return { suggestions, model };
  } catch (error) {
    throw normalizeGeminiError(error);
  }
};

/**
 * Transcribe a voice note audio buffer (base64) into text using Gemini multimodal input.
 */
const transcribeAudioNote = async ({ base64Audio, mimeType = "audio/mp4" }) => {
  const client = getGeminiClient();
  const model = getActiveGeminiModel();

  try {
    const response = await client.models.generateContent({
      model,
      contents: [
        {
          role: "user",
          parts: [
            {
              text: "Listen carefully to this voice message and transcribe what is spoken into clean, readable text in the original language (English, Gujarati, Hindi, or Gujlish/Hinglish). Output ONLY the transcribed speech with no extra commentary or labels. If the audio is silent or unintelligible, reply with: [No clear speech detected]",
            },
            {
              inlineData: {
                data: base64Audio,
                mimeType,
              },
            },
          ],
        },
      ],
      config: {
        temperature: 0.2,
        maxOutputTokens: 1024,
      },
    });

    const transcript = response?.text?.trim();
    if (!transcript) {
      const emptyErr = new Error("Gemini returned an empty transcription.");
      emptyErr.status = 502;
      throw emptyErr;
    }

    return { transcript, model };
  } catch (error) {
    throw normalizeGeminiError(error);
  }
};

module.exports = {
  getActiveGeminiModel,
  isGeminiConfigured,
  generateGeminiReply,
  rewriteMessageTone,
  generateSmartReplies,
  transcribeAudioNote,
};
