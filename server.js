
require("dotenv").config();

const path = require("path");
const fs = require("fs");
const express = require("express");
const crypto = require("crypto");
const Database = require("better-sqlite3");

const app = express();

app.use(express.json({ limit: "100kb" }));

/* CONFIG */

const BOT_TOKEN = process.env.BOT_TOKEN;
const PORT = process.env.PORT || 3000;

const WITHDRAW_GROUP_ID =
  process.env.WITHDRAW_GROUP_ID || "-1005706065061";

const USER_LOG_GROUP_ID =
  process.env.USER_LOG_GROUP_ID || "-1005875673443";

const WEBAPP_URL =
  process.env.WEBAPP_URL || "https://premium-services.onrender.com";

/* CORS */

app.use((req, res, next) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader(
    "Access-Control-Allow-Headers",
    "Content-Type, x-telegram-init-data"
  );
  res.setHeader(
    "Access-Control-Allow-Methods",
    "GET, POST, OPTIONS"
  );

  if (req.method === "OPTIONS") {
    return res.sendStatus(204);
  }

  next();
});

/* DATABASE */

const DB_PATH = path.resolve(
  process.env.DB_PATH ||
  path.join(__dirname, "data", "premium.db")
);

fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });

const db = new Database(DB_PATH);

db.pragma("journal_mode = WAL");
db.pragma("foreign_keys = ON");

console.log("Database connected:", DB_PATH);

if (!BOT_TOKEN) {
  throw new Error("BOT_TOKEN is required");
}

/* TABLES */

db.exec(`
CREATE TABLE IF NOT EXISTS users (
  telegram_id TEXT PRIMARY KEY,
  name TEXT,
  balance INTEGER NOT NULL DEFAULT 0,
  bonus_claimed INTEGER NOT NULL DEFAULT 0,
  created_at TEXT DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS withdrawals (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  telegram_id TEXT NOT NULL,
  amount INTEGER NOT NULL,
  method TEXT NOT NULL,
  account_name TEXT NOT NULL,
  account_number TEXT NOT NULL,
  status TEXT DEFAULT 'PENDING',
  created_at TEXT DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS connected_chats (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  telegram_id TEXT NOT NULL,
  chat_id TEXT NOT NULL UNIQUE,
  title TEXT,
  username TEXT,
  chat_type TEXT NOT NULL,
  connected_at TEXT DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS user_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  telegram_id TEXT NOT NULL,
  log_type TEXT NOT NULL,
  created_at TEXT DEFAULT CURRENT_TIMESTAMP
);
`);

/* MIGRATION */

const columns = db.prepare("PRAGMA table_info(users)").all()
  .map(column => column.name);

if (!columns.includes("bonus_claimed")) {
  db.exec(`
    ALTER TABLE users
    ADD COLUMN bonus_claimed INTEGER NOT NULL DEFAULT 0
  `);
}

/*
  Existing accounts:
  If they already have 500+ PTS, don't give another bonus.
  Otherwise give the one-time 500 PTS bonus.
*/

db.exec(`
  UPDATE users
  SET bonus_claimed = 1
  WHERE bonus_claimed = 0 AND balance >= 500;

  UPDATE users
  SET balance = balance + 500,
      bonus_claimed = 1
  WHERE bonus_claimed = 0 AND balance < 500;
`);

const findUser = db.prepare(
  "SELECT * FROM users WHERE telegram_id = ?"
);

/* HELPERS */

function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, char => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;"
  })[char]);
}

function delay(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

/* TELEGRAM API */

async function botApi(method, body = {}) {
  const response = await fetch(
    `https://api.telegram.org/bot${BOT_TOKEN}/${method}`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body)
    }
  );

  const result = await response.json();

  if (!result.ok) {
    throw new Error(result.description || `Telegram ${method} failed`);
  }

  return result.result;
}

async function sendMessage(chatId, text, extra = {}) {
  return botApi("sendMessage", {
    chat_id: chatId,
    text,
    parse_mode: "HTML",
    ...extra
  });
}

let botInfo = null;

async function getBotInfo() {
  if (!botInfo) {
    botInfo = await botApi("getMe");
  }
  return botInfo;
}

/* USER + ONE-TIME BONUS */

function ensureUser(telegramUser) {
  const id = String(telegramUser.id);

  const name = [
    telegramUser.first_name,
    telegramUser.last_name
  ].filter(Boolean).join(" ") || "Telegram User";

  db.prepare(`
    INSERT OR IGNORE INTO users
    (telegram_id, name, balance, bonus_claimed)
    VALUES (?, ?, 0, 0)
  `).run(id, name);

  db.prepare(`
    UPDATE users SET name = ?
    WHERE telegram_id = ?
  `).run(name, id);

  const claimBonus = db.transaction(() => {
    return db.prepare(`
      UPDATE users
      SET balance = balance + 500,
          bonus_claimed = 1
      WHERE telegram_id = ?
        AND bonus_claimed = 0
    `).run(id).changes;
  });

  if (claimBonus() > 0) {
    db.prepare(`
      INSERT INTO user_logs (telegram_id, log_type)
      VALUES (?, 'WELCOME_BONUS')
    `).run(id);

    sendMessage(USER_LOG_GROUP_ID, [
      "🎁 <b>WELCOME BONUS CREDITED</b>",
      "",
      `👤 ${escapeHtml(name)}`,
      `🆔 <code>${id}</code>`,
      "💰 Bonus: <b>500 PTS</b>"
    ].join("\n")).catch(err => {
      console.error("Bonus log:", err.message);
    });
  }

  return findUser.get(id);
}

/* MINI APP AUTH */

function verifyTelegramInitData(initData) {
  if (!initData || typeof initData !== "string") return null;

  const params = new URLSearchParams(initData);
  const receivedHash = params.get("hash");

  if (!receivedHash) return null;

  params.delete("hash");

  const dataCheckString = [...params.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, value]) => `${key}=${value}`)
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
    return null;
  }

  const authDate = Number(params.get("auth_date"));
  const now = Math.floor(Date.now() / 1000);

  if (
    !authDate ||
    now - authDate > 86400 ||
    authDate > now + 60
  ) {
    return null;
  }

  try {
    return JSON.parse(params.get("user"));
  } catch {
    return null;
  }
}

function authenticate(req, res, next) {
  const user = verifyTelegramInitData(
    req.headers["x-telegram-init-data"]
  );

  if (!user?.id) {
    return res.status(401).json({
      success: false,
      message: "Telegram Mini App မှ ပြန်ဝင်ပေးပါ။"
    });
  }

  req.telegramUser = user;
  next();
}

/* DASHBOARD */

app.get("/api/me", authenticate, (req, res) => {
  try {
    const account = ensureUser(req.telegramUser);
    const id = String(req.telegramUser.id);

    const channels = db.prepare(`
      SELECT chat_id, title, username, chat_type, connected_at
      FROM connected_chats
      WHERE telegram_id = ? AND chat_type = 'channel'
      ORDER BY id DESC
    `).all(id);

    const groups = db.prepare(`
      SELECT chat_id, title, username, chat_type, connected_at
      FROM connected_chats
      WHERE telegram_id = ?
        AND chat_type IN ('group', 'supergroup')
      ORDER BY id DESC
    `).all(id);

    res.json({
      success: true,
      user: {
        id,
        name: account.name
      },
      balance: account.balance,
      unit: "PTS",
      bonusClaimed: Boolean(account.bonus_claimed),
      channels,
      groups
    });

  } catch (error) {
    console.error("Dashboard:", error.message);
    res.status(500).json({
      success: false,
      message: "Server Error"
    });
  }
});

/* GET CONNECTED CHATS */

app.get("/api/chats", authenticate, (req, res) => {
  const chats = db.prepare(`
    SELECT chat_id, title, username, chat_type, connected_at
    FROM connected_chats
    WHERE telegram_id = ?
    ORDER BY id DESC
  `).all(String(req.telegramUser.id));

  res.json({ success: true, chats });
});

/* LINK PARSER */

function parsePublicTelegramLink(value) {
  const input = String(value || "").trim();

  if (/^@[a-zA-Z0-9_]{5,32}$/.test(input)) {
    return input;
  }

  let url;

  try {
    url = new URL(
      input.startsWith("http") ? input : "https://" + input
    );
  } catch {
    throw new Error("Telegram Link မှန်ကန်စွာ ထည့်ပါ။");
  }

  const host = url.hostname.toLowerCase();

  if (!["t.me", "www.t.me", "telegram.me", "www.telegram.me"].includes(host)) {
    throw new Error("Telegram Public Link ကိုသာ ထည့်ပါ။");
  }

  const parts = url.pathname.split("/").filter(Boolean);

  if (
    parts.length !== 1 ||
    parts[0].startsWith("+") ||
    parts[0] === "joinchat" ||
    parts[0] === "c"
  ) {
    throw new Error("Private Invite Link မရပါ။ Public Link ကို ထည့်ပါ။");
  }

  const username = parts[0];

  if (!/^[a-zA-Z0-9_]{5,32}$/.test(username)) {
    throw new Error("Public Telegram Username မှားနေပါသည်။");
  }

  return "@" + username;
}

/* CONNECT CHANNEL / GROUP BY PUBLIC LINK */

app.post("/api/connect", authenticate, async (req, res) => {
  const user = req.telegramUser;
  const telegramId = String(user.id);

  const type = String(req.body.type || "").toLowerCase();
  const link = req.body.link;

  if (!["channel", "group"].includes(type)) {
    return res.status(400).json({
      success: false,
      message: "Channel / Group အမျိုးအစား ရွေးချယ်မှု မှားနေပါသည်။"
    });
  }

  let username;

  try {
    username = parsePublicTelegramLink(link);
  } catch (error) {
    return res.status(400).json({
      success: false,
      message: error.message
    });
  }

  try {
    ensureUser(user);

    const chat = await botApi("getChat", {
      chat_id: username
    });

    if (type === "channel") {
      if (chat.type !== "channel") {
        return res.status(400).json({
          success: false,
          message: "ဒီ Link က Public Channel မဟုတ်ပါ။"
        });
      }

      if (!chat.username) {
        return res.status(400).json({
          success: false,
          message: "Public Channel ဖြစ်မှ ချိတ်ဆက်နိုင်ပါသည်။"
        });
      }
    }

    if (type === "group") {
      if (
        chat.type !== "supergroup" ||
        !chat.username
      ) {
        return res.status(400).json({
          success: false,
          message: "Public Group Link ကိုသာ ချိတ်ဆက်နိုင်ပါသည်။"
        });
      }
    }

    /* CHECK BOT ADMIN */

    const me = await getBotInfo();

    const botMember = await botApi("getChatMember", {
      chat_id: chat.id,
      user_id: me.id
    });

    if (!["administrator", "creator"].includes(botMember.status)) {
      return res.status(400).json({
        success: false,
        message: "Bot ကို Channel / Group ထဲ Admin အရင်ပေးပါ။"
      });
    }

    /* CHECK BOT PERMISSIONS */

    if (
      type === "channel" &&
      botMember.status !== "creator" &&
      !botMember.can_post_messages
    ) {
      return res.status(400).json({
        success: false,
        message: "Bot ကို Post Messages Permission ပေးပါ။"
      });
    }

    /* CHECK CURRENT USER ADMIN */

    const userMember = await botApi("getChatMember", {
      chat_id: chat.id,
      user_id: user.id
    });

    if (!["administrator", "creator"].includes(userMember.status)) {
      return res.status(403).json({
        success: false,
        message: "သင်ကိုယ်တိုင် ဒီ Channel / Group ရဲ့ Admin ဖြစ်ရပါမယ်။"
      });
    }

    /* PREVENT CONNECTING ANOTHER USER'S CHAT */

    const existing = db.prepare(`
      SELECT telegram_id
      FROM connected_chats
      WHERE chat_id = ?
    `).get(String(chat.id));

    if (existing && existing.telegram_id !== telegramId) {
      return res.status(409).json({
        success: false,
        message: "ဒီ Channel / Group ကို အခြား Account တစ်ခုနဲ့ ချိတ်ထားပြီးပါပြီ။"
      });
    }

    /* SAVE CONNECTION */

    db.prepare(`
      INSERT INTO connected_chats
      (telegram_id, chat_id, title, username, chat_type)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(chat_id) DO UPDATE SET
        title = excluded.title,
        username = excluded.username,
        chat_type = excluded.chat_type
      WHERE connected_chats.telegram_id = excluded.telegram_id
    `).run(
      telegramId,
      String(chat.id),
      chat.title || "Telegram Chat",
      chat.username || null,
      chat.type
    );

    const label = type === "channel" ? "Channel" : "Group";

    sendMessage(USER_LOG_GROUP_ID, [
      "🔗 <b>NEW TELEGRAM CONNECTION</b>",
      "",
      `👤 User: <code>${telegramId}</code>`,
      `📌 Type: ${label}`,
      `📢 Name: ${escapeHtml(chat.title || "")}`,
      `🔗 Username: @${escapeHtml(chat.username || "")}`,
      `🆔 Chat ID: <code>${chat.id}</code>`
    ].join("\n")).catch(err => {
      console.error("Connection log:", err.message);
    });

    return res.json({
      success: true,
      message: `${label} ချိတ်ဆက်မှု အောင်မြင်ပါပြီ။`,
      chat: {
        chat_id: String(chat.id),
        title: chat.title,
        username: chat.username,
        chat_type: chat.type
      }
    });

  } catch (error) {
    console.error("Connect API:", error.message);

    let message = "ချိတ်ဆက်မှု မအောင်မြင်ပါ။ Bot Admin Permission ကို စစ်ပါ။";

    if (/chat not found/i.test(error.message)) {
      message = "Channel / Group ကို Bot က ရှာမတွေ့ပါ။ Public Link မှန်မမှန် စစ်ပါ။";
    } else if (/user not found/i.test(error.message)) {
      message = "သင့် Telegram Account ကို Chat ထဲမှာ မတွေ့ပါ။";
    } else if (/not enough rights|forbidden/i.test(error.message)) {
      message = "Bot မှာ လိုအပ်တဲ့ Admin Permission မရှိပါ။";
    }

    res.status(400).json({
      success: false,
      message
    });
  }
});

/* WITHDRAWAL */

app.post("/api/withdraw", authenticate, async (req, res) => {
  const user = req.telegramUser;
  const id = String(user.id);

  const amount = Number(req.body.amount);
  const method = String(req.body.method || "");
  const accountName = String(req.body.accountName || "").trim();
  const accountNumber = String(req.body.accountNumber || "").trim();

  if (!Number.isSafeInteger(amount) || amount < 500) {
    return res.status(400).json({
      success: false,
      message: "အနည်းဆုံး 500 PTS ထုတ်ယူနိုင်ပါသည်။"
    });
  }

  if (!["KPay", "WavePay"].includes(method)) {
    return res.status(400).json({
      success: false,
      message: "ငွေလက်ခံနည်းလမ်း မှားနေပါသည်။"
    });
  }

  if (
    accountName.length < 2 ||
    accountName.length > 80 ||
    accountNumber.length < 5 ||
    accountNumber.length > 30
  ) {
    return res.status(400).json({
      success: false,
      message: "အကောင့်အချက်အလက်များကို ပြန်စစ်ပါ။"
    });
  }

  ensureUser(user);

  let requestId;

  try {
    requestId = db.transaction(() => {
      const account = findUser.get(id);

      if (!account || account.balance < amount) {
        throw new Error("INSUFFICIENT_BALANCE");
      }

      db.prepare(`
        UPDATE users SET balance = balance - ?
        WHERE telegram_id = ?
      `).run(amount, id);

      const result = db.prepare(`
        INSERT INTO withdrawals
        (telegram_id, amount, method, account_name, account_number)
        VALUES (?, ?, ?, ?, ?)
      `).run(id, amount, method, accountName, accountNumber);

      return result.lastInsertRowid;
    })();

  } catch (error) {
    return res.status(400).json({
      success: false,
      message: error.message === "INSUFFICIENT_BALANCE"
        ? "Wallet လက်ကျန် PTS မလုံလောက်ပါ။"
        : "Withdrawal ပြုလုပ်၍မရပါ။"
    });
  }

  try {
    await sendMessage(WITHDRAW_GROUP_ID, [
      "💰 <b>NEW WITHDRAWAL REQUEST</b>",
      "",
      `🆔 Request: <b>#${requestId}</b>`,
      `👤 Name: ${escapeHtml(user.first_name || "")}`,
      `🆔 Telegram ID: <code>${id}</code>`,
      `💵 Amount: <b>${amount.toLocaleString()} PTS</b>`,
      `💳 Method: <b>${escapeHtml(method)}</b>`,
      `👤 Account Name: ${escapeHtml(accountName)}`,
      `📱 Account Number: <code>${escapeHtml(accountNumber)}</code>`,
      "",
      "⏳ Status: PENDING"
    ].join("\n"));

    sendMessage(USER_LOG_GROUP_ID, [
      "📤 <b>WITHDRAWAL REQUEST CREATED</b>",
      `Request: #${requestId}`,
      `User: <code>${id}</code>`,
      `Amount: ${amount} PTS`
    ].join("\n")).catch(() => {});

    res.json({
      success: true,
      requestId,
      balance: findUser.get(id).balance,
      message: "Withdrawal Request ပို့ပြီးပါပြီ။"
    });

  } catch (error) {
    db.transaction(() => {
      db.prepare(`
        UPDATE users SET balance = balance + ?
        WHERE telegram_id = ?
      `).run(amount, id);

      db.prepare(`
        UPDATE withdrawals SET status = 'FAILED'
        WHERE id = ?
      `).run(requestId);
    })();

    console.error("Withdrawal:", error.message);

    res.status(502).json({
      success: false,
      message: "Withdrawal Group သို့ မပို့နိုင်ပါ။ PTS ပြန်အမ်းထားပါသည်။"
    });
  }
});

/* BOT START */

async function handleStart(message) {
  const user = message.from;

  ensureUser(user);

  await sendMessage(user.id, [
    "👋 <b>PREMIUM SERVICES မှ ကြိုဆိုပါတယ်။</b>",
    "",
    "🎁 Welcome Bonus: <b>500 PTS</b>",
    "💰 သင့် Wallet ကို Mini App မှာ ကြည့်နိုင်ပါတယ်။"
  ].join("\n"), {
    reply_markup: {
      inline_keyboard: [[
        {
          text: "🌐 Open PREMIUM SERVICES",
          web_app: { url: WEBAPP_URL }
        }
      ]]
    }
  });
}

/* BOT POLLING */

async function startBotPolling() {
  try {
    await botApi("deleteWebhook", {
      drop_pending_updates: false
    });

    console.log("Telegram polling started");
  } catch (error) {
    console.error("Webhook:", error.message);
  }

  let offset = 0;

  while (true) {
    try {
      const updates = await botApi("getUpdates", {
        offset,
        timeout: 25,
        allowed_updates: ["message"]
      });

      for (const update of updates) {
        offset = update.update_id + 1;

        if (update.message?.text?.startsWith("/start")) {
          handleStart(update.message).catch(error => {
            console.error("Start:", error.message);
          });
        }
      }

    } catch (error) {
      console.error("Polling:", error.message);
      await delay(5000);
    }
  }
}

/* HEALTH */

app.get("/", (req, res) => {
  res.send("PREMIUM SERVICES Backend is running.");
});

app.get("/health", (req, res) => {
  res.json({
    status: "online",
    service: "PREMIUM SERVICES",
    database: "connected"
  });
});

/* START */

app.listen(PORT, () => {
  console.log(`PREMIUM SERVICES running on port ${PORT}`);
  startBotPolling();
});
