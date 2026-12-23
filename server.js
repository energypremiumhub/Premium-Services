
const express = require("express");
const TelegramBot = require("node-telegram-bot-api");
const crypto = require("crypto");
const cors = require("cors");

const app = express();

const PORT = process.env.PORT || 10000;
const BOT_TOKEN = process.env.BOT_TOKEN;
const WEBAPP_URL = process.env.WEBAPP_URL ||
  "https://energypremiumhub.github.io/Premium-Services/";

if (!BOT_TOKEN) {
  console.error("ERROR: BOT_TOKEN is missing!");
  process.exit(1);
}

if (!WEBAPP_URL.startsWith("https://")) {
  console.error("ERROR: WEBAPP_URL must use HTTPS.");
  process.exit(1);
}

app.use(cors({
  origin: [
    "https://energypremiumhub.github.io"
  ],
  methods: ["GET", "POST"],
  allowedHeaders: ["Content-Type"]
}));

app.use(express.json({ limit: "1mb" }));

// Telegram Bot
const bot = new TelegramBot(BOT_TOKEN, {
  polling: true
});

// Health check
app.get("/", (req, res) => {
  res.json({
    success: true,
    service: "PREMIUM SERVICES BACKEND",
    status: "running"
  });
});

app.get("/health", (req, res) => {
  res.json({
    success: true,
    status: "online"
  });
});

// Telegram Mini App initData validation
function validateTelegramInitData(initData) {
  if (!initData || typeof initData !== "string") {
    throw new Error("Telegram initData is missing.");
  }

  const params = new URLSearchParams(initData);
  const receivedHash = params.get("hash");

  if (!receivedHash) {
    throw new Error("Telegram signature is missing.");
  }

  params.delete("hash");

  const dataCheckString = [...params.entries()]
    .map(([key, value]) => `${key}=${value}`)
    .sort()
    .join("\n");

  const secretKey = crypto
    .createHmac("sha256", "WebAppData")
    .update(BOT_TOKEN)
    .digest();

  const calculatedHash = crypto
    .createHmac("sha256", secretKey)
    .update(dataCheckString)
    .digest("hex");

  const received = Buffer.from(receivedHash, "hex");
  const calculated = Buffer.from(calculatedHash, "hex");

  if (
    received.length !== calculated.length ||
    !crypto.timingSafeEqual(received, calculated)
  ) {
    throw new Error("Telegram signature is invalid.");
  }

  const authDate = Number(params.get("auth_date"));

  if (!Number.isFinite(authDate)) {
    throw new Error("Invalid Telegram auth date.");
  }

  const age = Math.floor(Date.now() / 1000) - authDate;

  if (age < -60 || age > 86400) {
    throw new Error("Telegram login has expired. Reopen the app.");
  }

  const userText = params.get("user");

  if (!userText) {
    throw new Error("Telegram user information is missing.");
  }

  const user = JSON.parse(userText);

  if (!user.id) {
    throw new Error("Invalid Telegram user.");
  }

  return user;
}

// Authentication middleware
function requireTelegramUser(req, res, next) {
  try {
    const user = validateTelegramInitData(req.body.initData);
    req.telegramUser = user;
    next();
  } catch (error) {
    return res.status(401).json({
      success: false,
      error: error.message
    });
  }
}

// Telegram Authentication API
app.post(
  "/api/telegram/auth",
  requireTelegramUser,
  (req, res) => {
    const user = req.telegramUser;

    res.json({
      success: true,
      user: {
        id: user.id,
        first_name: user.first_name || "",
        last_name: user.last_name || "",
        username: user.username || "",
        photo_url: user.photo_url || ""
      }
    });
  }
);

// Connections List API
app.post(
  "/api/connections/list",
  requireTelegramUser,
  (req, res) => {
    // Connection database will be added in the next stage.
    res.json({
      success: true,
      connections: [],
      channels: [],
      groups: []
    });
  }
);

// Claim Connection API
app.post(
  "/api/connections/claim",
  requireTelegramUser,
  (req, res) => {
    return res.status(501).json({
      success: false,
      error: "Channel and Group verification is not configured yet."
    });
  }
);

// Bot /start command
bot.onText(/^\/start(?:\s|$)/, async (msg) => {
  const chatId = msg.chat.id;

  try {
    await bot.sendMessage(
      chatId,
      "👋 Welcome to PREMIUM SERVICES!\n\n" +
      "သင့် Account ဖြင့် ဝင်ရောက်ပြီး ဝန်ဆောင်မှုများကို အသုံးပြုနိုင်ပါပြီ။\n\n" +
      "အောက်က Button ကိုနှိပ်ပြီး Website ကိုဖွင့်ပါ။",
      {
        reply_markup: {
          inline_keyboard: [
            [
              {
                text: "🚀 OPEN PREMIUM SERVICES",
                web_app: {
                  url: WEBAPP_URL
                }
              }
            ]
          ]
        }
      }
    );
  } catch (error) {
    console.error("Bot /start error:", error.message);
  }
});

// Bot polling errors
bot.on("polling_error", (error) => {
  console.error("Telegram polling error:", error.message);
});

// Start server
const server = app.listen(PORT, "0.0.0.0", () => {
  console.log("================================");
  console.log("PREMIUM SERVICES BACKEND");
  console.log("Server running on port:", PORT);
  console.log("Website:", WEBAPP_URL);
  console.log("Telegram Bot: @PreServicesBot");
  console.log("================================");
});

// Graceful shutdown
function shutdown() {
  console.log("Stopping server...");
  bot.stopPolling()
    .catch(() => {})
    .finally(() => {
      server.close(() => process.exit(0));
    });
}

process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
