const BREVO_API_URL = "https://api.brevo.com/v3/smtp/email";
const BREVO_TIMEOUT_MS = 15000;

const escapeHtml = (value) => {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
};

const sanitizeLogText = (text, secrets = []) => {
  let result = String(text ?? "");
  for (const secret of secrets) {
    if (secret && typeof secret === "string" && secret.length >= 4) {
      result = result.split(secret).join("[REDACTED]");
    }
  }
  return result;
};

/**
 * Validates and returns Brevo REST API configuration from environment variables.
 */
const getBrevoConfig = () => {
  const apiKey = process.env.BREVO_API_KEY?.trim();
  const senderEmail = process.env.BREVO_SENDER_EMAIL?.trim();
  const senderName = process.env.BREVO_SENDER_NAME?.trim() || "TAVRA";

  if (!apiKey || !senderEmail) {
    throw new Error(
      "Email service configuration error: BREVO_API_KEY or BREVO_SENDER_EMAIL is missing."
    );
  }

  return {
    apiKey,
    senderEmail,
    senderName,
  };
};

const buildVerificationEmailContent = (otp, fullName = "User") => {
  const displayName = String(fullName || "User").trim() || "User";
  const safeName = escapeHtml(displayName);

  const htmlContent = `
    <!DOCTYPE html>
    <html lang="en">
    <head>
      <meta charset="utf-8">
      <meta name="viewport" content="width=device-width, initial-scale=1.0">
      <title>Email Verification Code</title>
      <style>
        body {
          font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif;
          background-color: #ECE5DD;
          margin: 0;
          padding: 20px;
        }
        .container {
          max-width: 500px;
          margin: 0 auto;
          background-color: #FFFFFF;
          border-radius: 12px;
          overflow: hidden;
          box-shadow: 0 4px 12px rgba(0, 0, 0, 0.08);
        }
        .header {
          background-color: #008069;
          padding: 24px;
          text-align: center;
          color: #FFFFFF;
        }
        .header h1 {
          margin: 0;
          font-size: 24px;
          letter-spacing: 0.5px;
        }
        .content {
          padding: 28px 24px;
          color: #111B21;
        }
        .greeting {
          font-size: 16px;
          margin-bottom: 12px;
        }
        .text {
          font-size: 14px;
          color: #54656F;
          line-height: 1.6;
          margin-bottom: 24px;
        }
        .otp-box {
          background-color: #F0F2F5;
          border: 1px dashed #008069;
          border-radius: 8px;
          padding: 18px;
          text-align: center;
          margin: 20px 0;
        }
        .otp-code {
          font-size: 34px;
          font-weight: 700;
          letter-spacing: 8px;
          color: #008069;
          margin: 0;
        }
        .expiry-note {
          font-size: 12px;
          color: #8696A0;
          margin-top: 8px;
        }
        .security-warning {
          background-color: #FFF3CD;
          border-left: 4px solid #FFC107;
          padding: 12px;
          border-radius: 4px;
          font-size: 12px;
          color: #856404;
          margin-top: 20px;
        }
        .footer {
          background-color: #F0F2F5;
          padding: 16px;
          text-align: center;
          font-size: 12px;
          color: #8696A0;
        }
      </style>
    </head>
    <body>
      <div class="container">
        <div class="header">
          <h1>TAVRA</h1>
        </div>
        <div class="content">
          <div class="greeting">Hello <strong>${safeName}</strong>,</div>
          <p class="text">
            Thank you for registering with TAVRA! Please use the following 6-digit verification code to complete your email verification and activate your account:
          </p>
          <div class="otp-box">
            <div class="otp-code">${otp}</div>
            <div class="expiry-note">⏱️ Valid for 5 minutes only</div>
          </div>
          <div class="security-warning">
            🔒 <strong>Security Warning:</strong> Never share this verification code with anyone. TAVRA staff will never ask you for your code.
          </div>
        </div>
        <div class="footer">
          &copy; ${new Date().getFullYear()} TAVRA. All rights reserved.
        </div>
      </div>
    </body>
    </html>
  `;

  const textContent = `Hello ${displayName},\n\nYour TAVRA verification code is: ${otp}\n\nThis code will expire in 5 minutes. Never share this code with anyone.\n\nThank you,\nTAVRA Team`;

  return {
    subject: `Your TAVRA Verification Code: ${otp}`,
    htmlContent,
    textContent,
    recipientName: displayName,
  };
};

const formatBrevoHttpError = (status, responseData, secrets) => {
  const rawMessage =
    responseData?.message || responseData?.error || `HTTP ${status}`;
  const cleanMessage = sanitizeLogText(rawMessage, secrets);

  if (status === 401 || status === 403) {
    return "Email delivery failed: Brevo API authorization failed. Please verify your Brevo API key and authorized IP settings.";
  }
  if (status === 429) {
    return "Email delivery failed: Email provider rate limit reached. Please try again shortly.";
  }
  if (status >= 400 && status < 500) {
    return `Email delivery failed: Brevo API rejected the email request (${cleanMessage}).`;
  }
  return `Email delivery failed: Brevo email service returned HTTP ${status}. Please try again.`;
};

/**
 * Dispatches an email via Brevo HTTPS REST API (POST https://api.brevo.com/v3/smtp/email).
 */
const sendViaBrevoApi = async ({ email, otp, fullName = "User" }) => {
  const timestamp = new Date().toLocaleTimeString();
  let config;

  try {
    config = getBrevoConfig();
  } catch (configErr) {
    console.error(
      `[EMAIL SERVICE] [${timestamp}] ❌ Brevo configuration error: ${configErr.message}`
    );
    throw configErr;
  }

  const { apiKey, senderEmail, senderName } = config;
  const secrets = [apiKey, otp];
  const { subject, htmlContent, textContent, recipientName } =
    buildVerificationEmailContent(otp, fullName);

  const payload = {
    sender: {
      name: senderName,
      email: senderEmail,
    },
    to: [
      {
        email,
        name: recipientName,
      },
    ],
    subject,
    htmlContent,
    textContent,
  };

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), BREVO_TIMEOUT_MS);

  try {
    const response = await fetch(BREVO_API_URL, {
      method: "POST",
      headers: {
        accept: "application/json",
        "content-type": "application/json",
        "api-key": apiKey,
      },
      body: JSON.stringify(payload),
      signal: controller.signal,
    });

    const rawBody = await response.text();
    let responseData = null;
    if (rawBody) {
      try {
        responseData = JSON.parse(rawBody);
      } catch {
        responseData = { message: sanitizeLogText(rawBody.slice(0, 200), secrets) };
      }
    }

    if (!response.ok) {
      const sanitizedMessage = sanitizeLogText(
        responseData?.message || responseData?.error || `HTTP ${response.status}`,
        secrets
      );
      console.error("[EMAIL SERVICE] ❌ Brevo API error:", {
        timestamp,
        provider: "brevo",
        recipient: email,
        status: response.status,
        code: responseData?.code || null,
        message: sanitizedMessage,
      });
      throw new Error(formatBrevoHttpError(response.status, responseData, secrets));
    }

    const messageId =
      responseData?.messageId ||
      (Array.isArray(responseData?.messageIds) ? responseData.messageIds[0] : null) ||
      null;

    console.log("[EMAIL SERVICE] ✅ Brevo API response:", {
      timestamp,
      provider: "brevo",
      recipient: email,
      status: response.status,
      messageId,
    });

    return {
      success: true,
      messageId,
      provider: "brevo",
      isTest: false,
    };
  } catch (error) {
    if (error?.name === "AbortError") {
      console.error("[EMAIL SERVICE] ❌ Brevo API timeout:", {
        timestamp,
        provider: "brevo",
        recipient: email,
        timeoutMs: BREVO_TIMEOUT_MS,
      });
      throw new Error(
        "Email delivery failed: Brevo API request timed out. Please try again."
      );
    }

    if (error?.message?.startsWith("Email delivery failed:")) {
      throw error;
    }

    const sanitizedError = sanitizeLogText(error?.message || "Unknown network error", secrets);
    console.error("[EMAIL SERVICE] ❌ Brevo API request failed:", {
      timestamp,
      provider: "brevo",
      recipient: email,
      message: sanitizedError,
    });
    throw new Error(
      `Email delivery failed: Unable to reach Brevo email service (${sanitizedError}).`
    );
  } finally {
    clearTimeout(timeoutId);
  }
};

/**
 * Sends a real 6-digit OTP verification email to the user via Brevo REST API.
 *
 * @param {string} email - Recipient email address
 * @param {string} otp - 6-digit verification code
 * @param {string} fullName - Recipient's name
 */
const sendVerificationEmail = async (email, otp, fullName = "User") => {
  const timestamp = new Date().toLocaleTimeString();
  console.log(
    `[EMAIL SERVICE] [${timestamp}] 📧 Preparing verification email via Brevo for: ${email}`
  );

  // Never log OTP codes outside test environment
  if (process.env.NODE_ENV === "test") {
    console.log(`[EMAIL SERVICE] 🔑 VERIFICATION CODE: ${otp}`);
    return {
      success: true,
      messageId: `test-${Date.now()}`,
      provider: "brevo-test",
      isTest: true,
    };
  }

  return sendViaBrevoApi({ email, otp, fullName });
};

module.exports = {
  sendVerificationEmail,
  sendViaBrevoApi,
  getBrevoConfig,
};
