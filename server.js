"use strict";

const express = require("express");
const TelegramBot = require("node-telegram-bot-api");
const crypto = require("crypto");
const cors = require("cors");

const app = express();

const PORT = process.env.PORT || 10000;
const BOT_TOKEN = process.env.BOT_TOKEN;
const WEBAPP_URL =
  process.env.WEBAPP_URL ||
  "https://energypremiumhub.github.io/Premium-Services/";

const BOT_USERNAME = "PreServicesBot";

if (!BOT_TOKEN) {
  console.error("BOT_TOKEN is missing!");
  process.exit(1);
}

if (!WEBAPP_URL.startsWith("https://")) {
  console.error("WEBAPP_URL must use HTTPS.");
  process.exit(1);
}

app.use(cors({
  origin: [
    "https://energypremiumhub.github.io"
  ],
  methods: ["GET", "POST"],
  allowedHeaders: [
    "Content-Type",
    "X-Session-Token"
  ]
}));

app.use(express.json({ limit: "1mb" }));

const bot = new TelegramBot(BOT_TOKEN, {
  polling: true
});

/*
  Temporary in-memory sessions.
  Restart လုပ်လျှင် Browser Login session များ ပျောက်မည်။
*/

const browserLogins = new Map();
const accessSessions = new Map();

const LOGIN_LIFETIME = 3 * 60 * 1000;
const SESSION_LIFETIME = 7 * 24 * 60 * 60 * 1000;

function randomToken() {
  return crypto.randomBytes(32).toString("hex");
}

function cleanSessions() {
  const now = Date.now();

  for (const [key, value] of browserLogins) {
    if (value.expiresAt < now) {
      browserLogins.delete(key);
    }
  }

  for (const [key, value] of accessSessions) {
    if (value.expiresAt < now) {
      accessSessions.delete(key);
    }
  }
}

setInterval(cleanSessions, 60 * 1000).unref();

/* HEALTH */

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

/* TELEGRAM INIT DATA VALIDATION */

function validateTelegramInitData(initData) {
  if (!initData || typeof initData !== "string") {
    throw new Error("Telegram initData is missing.");
  }

  const params = new URLSearchParams(initData);
  const receivedHash = params.get("hash");

  if (!receivedHash || !/^[a-f0-9]{64}$/i.test(receivedHash)) {
    throw new Error("Telegram signature is missing or invalid.");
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

  let user;

  try {
    user = JSON.parse(userText);
  } catch {
    throw new Error("Invalid Telegram user information.");
  }

  if (!user.id) {
    throw new Error("Invalid Telegram user.");
  }

  return user;
}

/* AUTHENTICATION */

function requireTelegramUser(req, res, next) {
  try {
    const initData = req.body?.initData;

    if (initData) {
      req.telegramUser = validateTelegramInitData(initData);
      req.authMethod = "telegram";
      return next();
    }

    const sessionToken = req.headers["x-session-token"];

    if (sessionToken) {
      const session = accessSessions.get(sessionToken);

      if (!session || session.expiresAt < Date.now()) {
        accessSessions.delete(sessionToken);
        throw new Error("Session expired. Please login again.");
      }

      req.telegramUser = session.user;
      req.authMethod = "browser";
      return next();
    }

    throw new Error("Telegram authentication required.");

  } catch (error) {
    return res.status(401).json({
      success: false,
      error: error.message
    });
  }
}

/* MINI APP LOGIN */

app.post("/api/telegram/auth", requireTelegramUser, (req, res) => {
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
});

/* CREATE BROWSER LOGIN */

app.post("/api/browser/login", (req, res) => {
  cleanSessions();

  const loginId = randomToken();

  browserLogins.set(loginId, {
    status: "pending",
    user: null,
    sessionToken: null,
    expiresAt: Date.now() + LOGIN_LIFETIME
  });

  const loginUrl =
    `https://t.me/${BOT_USERNAME}?start=login_${loginId}`;

  res.json({
    success: true,
    loginId,
    loginUrl,
    expiresIn: LOGIN_LIFETIME
  });
});

/* CHECK BROWSER LOGIN */

app.get("/api/browser/status/:loginId", (req, res) => {
  cleanSessions();

  const login = browserLogins.get(req.params.loginId);

  if (!login) {
    return res.status(404).json({
      success: false,
      status: "expired",
      error: "Login session expired."
    });
  }

  if (login.status === "pending") {
    return res.json({
      success: true,
      status: "pending"
    });
  }

  if (login.status === "confirmed") {
    return res.json({
      success: true,
      status: "confirmed",
      sessionToken: login.sessionToken,
      user: {
        id: login.user.id,
        first_name: login.user.first_name || "",
        last_name: login.user.last_name || "",
        username: login.user.username || "",
        photo_url: login.user.photo_url || ""
      }
    });
  }

  res.status(400).json({
    success: false,
    status: "expired"
  });
});

/* CONNECTION LIST */

app.post(
  "/api/connections/list",
  requireTelegramUser,
  (req, res) => {
    res.json({
      success: true,
      connections: [],
      channels: [],
      groups: []
    });
  }
);

/* CLAIM CONNECTION */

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

/* BOT START */

bot.onText(/^\/start(?:\s+(.+))?$/, async (msg, match) => {
  const chatId = msg.chat.id;
  const payload = (match && match[1] ? match[1] : "").trim();

  /* BROWSER LOGIN */

  if (payload.startsWith("login_")) {
    const loginId = payload.slice(6);
    const login = browserLogins.get(loginId);

    if (
      !login ||
      login.expiresAt < Date.now() ||
      login.status !== "pending"
    ) {
      await bot.sendMessage(
        chatId,
        "❌ Login Request သက်တမ်းကုန်သွားပါပြီ။ Browser မှ ပြန်စတင်ပါ။"
      );
      return;
    }

    await bot.sendMessage(
      chatId,
      "🔐 PREMIUM SERVICES Browser Login\n\n" +
      "သင့် Telegram Account ကို Browser နှင့် ချိတ်ဆက်ရန် တောင်းဆိုထားပါသည်။\n\n" +
      "အောက်ပါ Confirm Login ကိုနှိပ်ပါ။\n\n" +
      "သင်ကိုယ်တိုင် စတင်ထားသော Login Request ဖြစ်မှသာ အတည်ပြုပါ။",
      {
        reply_markup: {
          inline_keyboard: [
            [
              {
                text: "✅ Confirm Login",
                callback_data: "confirm_login_" + loginId
              }
            ],
            [
              {
                text: "❌ Cancel",
                callback_data: "cancel_login_" + loginId
              }
            ]
          ]
        }
      }
    );

    return;
  }

  /* NORMAL BOT START */

  await bot.sendMessage(
    chatId,
    "👋 Welcome to PREMIUM SERVICES!\n\n" +
    "သင့် Telegram Account ဖြင့် ဝင်ရောက်အသုံးပြုနိုင်ပါပြီ။\n\n" +
    "အောက်က Button ကိုနှိပ်ပြီး Mini App ကိုဖွင့်ပါ။",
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
});

/* BOT CALLBACK */

bot.on("callback_query", async (query) => {
  const data = query.data || "";
  const chatId = query.message?.chat?.id;

  try {
    if (data.startsWith("confirm_login_")) {
      const loginId = data.slice("confirm_login_".length);
      const login = browserLogins.get(loginId);

      if (
        !login ||
        login.expiresAt < Date.now() ||
        login.status !== "pending"
      ) {
        await bot.answerCallbackQuery(query.id, {
          text: "Login Request သက်တမ်းကုန်သွားပါပြီ။",
          show_alert: true
        });
        return;
      }

      const telegramUser = query.from;

      if (!telegramUser || !telegramUser.id) {
        throw new Error("Telegram User not found.");
      }

      const sessionToken = randomToken();

      const user = {
        id: telegramUser.id,
        first_name: telegramUser.first_name || "",
        last_name: telegramUser.last_name || "",
        username: telegramUser.username || "",
        photo_url: ""
      };

      accessSessions.set(sessionToken, {
        user,
        expiresAt: Date.now() + SESSION_LIFETIME
      });

      login.status = "confirmed";
      login.user = user;
      login.sessionToken = sessionToken;
      login.expiresAt = Date.now() + LOGIN_LIFETIME;

      await bot.answerCallbackQuery(query.id, {
        text: "Login အတည်ပြုပြီးပါပြီ။"
      });

      await bot.editMessageText(
        "✅ PREMIUM SERVICES Login အောင်မြင်ပါပြီ။\n\n" +
        "သင့် Browser သို့ ပြန်သွားပါ။ Dashboard ကို အလိုအလျောက် ဖွင့်ပေးပါမည်။",
        {
          chat_id: chatId,
          message_id: query.message.message_id
        }
      );

      return;
    }

    if (data.startsWith("cancel_login_")) {
      const loginId = data.slice("cancel_login_".length);
      const login = browserLogins.get(loginId);

      if (login && login.status === "pending") {
        browserLogins.delete(loginId);
      }

      await bot.answerCallbackQuery(query.id, {
        text: "Login Request ကို ပယ်ဖျက်လိုက်ပါပြီ။"
      });

      await bot.editMessageText(
        "❌ Browser Login Request ကို ပယ်ဖျက်လိုက်ပါပြီ။",
        {
          chat_id: chatId,
          message_id: query.message.message_id
        }
      );
    }

  } catch (error) {
    console.error("Callback error:", error.message);

    try {
      await bot.answerCallbackQuery(query.id, {
        text: "လုပ်ဆောင်မှု မအောင်မြင်ပါ။",
        show_alert: true
      });
    } catch {}
  }
});

/* POLLING ERRORS */

bot.on("polling_error", (error) => {
  console.error("Telegram polling error:", error.message);
});

/* START SERVER */

const server = app.listen(PORT, "0.0.0.0", () => {
  console.log("================================");
  console.log("PREMIUM SERVICES BACKEND");
  console.log("Server running on port:", PORT);
  console.log("Website:", WEBAPP_URL);
  console.log("Telegram Bot: @" + BOT_USERNAME);
  console.log("================================");
});

/* SHUTDOWN */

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
