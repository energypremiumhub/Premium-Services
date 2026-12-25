// server.js
require("dotenv").config();

const path = require("path");
const fs = require("fs");
const crypto = require("crypto");
const os = require("os");
const express = require("express");
const Database = require("better-sqlite3");

const app = express();
app.use(express.json({ limit: "2mb" }));

const PORT = process.env.PORT || 3000;
const BOT_TOKEN = process.env.BOT_TOKEN || "";
const WITHDRAW_GROUP_ID = process.env.WITHDRAW_GROUP_ID || "";
const USER_LOG_GROUP_ID = process.env.USER_LOG_GROUP_ID || "";
const BACKUP_GROUP_ID = process.env.BACKUP_GROUP_ID || "";
const WEBAPP_URL = process.env.WEBAPP_URL || "";
const ADMIN_IDS = (process.env.ADMIN_TELEGRAM_IDS || "")
  .split(",")
  .map(x => x.trim())
  .filter(Boolean);

const DB_PATH = path.resolve(
  process.env.DB_PATH || path.join(__dirname, "data", "premium.db")
);

fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });

if (!fs.existsSync(DB_PATH) && process.env.REQUIRE_EXISTING_DB === "true") {
  throw new Error("Database file missing. Refusing to create an empty database.");
}

const db = new Database(DB_PATH);
db.pragma("journal_mode = WAL");
db.pragma("foreign_keys = ON");
db.pragma("busy_timeout = 10000");

const BOT_API = `https://api.telegram.org/bot${BOT_TOKEN}`;

async function telegram(method, payload = {}) {
  if (!BOT_TOKEN) throw new Error("BOT_TOKEN is missing");

  const response = await fetch(`${BOT_API}/${method}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload)
  });

  const result = await response.json();

  if (!result.ok) {
    throw new Error(result.description || `Telegram ${method} failed`);
  }

  return result.result;
}

async function telegramFile(method, formData) {
  if (!BOT_TOKEN) throw new Error("BOT_TOKEN is missing");

  const response = await fetch(`${BOT_API}/${method}`, {
    method: "POST",
    body: formData
  });

  const result = await response.json();

  if (!result.ok) {
    throw new Error(result.description || `Telegram ${method} failed`);
  }

  return result.result;
}

/* DATABASE SCHEMA */

db.exec(`
CREATE TABLE IF NOT EXISTS users (
  telegram_id TEXT PRIMARY KEY,
  first_name TEXT DEFAULT '',
  username TEXT DEFAULT '',
  balance INTEGER NOT NULL DEFAULT 0,
  bonus_claimed INTEGER NOT NULL DEFAULT 0,
  created_at TEXT DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS connected_chats (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  chat_id TEXT UNIQUE NOT NULL,
  owner_id TEXT NOT NULL,
  title TEXT DEFAULT '',
  username TEXT DEFAULT '',
  member_count INTEGER DEFAULT 0,
  photo_file_id TEXT DEFAULT '',
  status TEXT DEFAULT 'ACTIVE',
  created_at TEXT DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS withdrawals (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  telegram_id TEXT NOT NULL,
  amount INTEGER NOT NULL,
  method TEXT NOT NULL,
  account_name TEXT NOT NULL,
  account_number TEXT NOT NULL,
  status TEXT DEFAULT 'PENDING',
  failure_reason TEXT DEFAULT '',
  admin_id TEXT DEFAULT '',
  created_at TEXT DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS user_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  telegram_id TEXT NOT NULL,
  action TEXT NOT NULL,
  details TEXT DEFAULT '',
  created_at TEXT DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS ads (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  title TEXT NOT NULL,
  url TEXT NOT NULL,
  reward INTEGER DEFAULT 0,
  status TEXT DEFAULT 'ACTIVE',
  created_at TEXT DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS accepted_ads (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  telegram_id TEXT NOT NULL,
  ad_id INTEGER NOT NULL,
  status TEXT DEFAULT 'PENDING',
  created_at TEXT DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(telegram_id, ad_id)
);

CREATE TABLE IF NOT EXISTS channel_ads (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  chat_id TEXT NOT NULL,
  ad_id INTEGER NOT NULL,
  status TEXT DEFAULT 'ACTIVE',
  created_at TEXT DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT DEFAULT ''
);
`);

/* SAFE COLUMN MIGRATIONS */

function ensureColumn(table, column, definition) {
  const columns = db.prepare(`PRAGMA table_info(${table})`).all();
  if (!columns.some(c => c.name === column)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  }
}

ensureColumn("users", "photo_file_id", "TEXT DEFAULT ''");
ensureColumn("users", "member_count", "INTEGER DEFAULT 0");
ensureColumn("users", "bonus_claimed", "INTEGER NOT NULL DEFAULT 0");
ensureColumn("connected_chats", "photo_file_id", "TEXT DEFAULT ''");
ensureColumn("connected_chats", "member_count", "INTEGER DEFAULT 0");
ensureColumn("withdrawals", "failure_reason", "TEXT DEFAULT ''");
ensureColumn("withdrawals", "admin_id", "TEXT DEFAULT ''");

/* IMPORTANT:
   Existing balances are never reset or automatically credited here.
*/

const statements = {
  getUser: db.prepare("SELECT * FROM users WHERE telegram_id = ?"),
  insertUser: db.prepare(`
    INSERT OR IGNORE INTO users
    (telegram_id, first_name, username, balance, bonus_claimed)
    VALUES (?, ?, ?, 0, 0)
  `),
  updateUser: db.prepare(`
    UPDATE users SET first_name=?, username=?, updated_at=CURRENT_TIMESTAMP
    WHERE telegram_id=?
  `),
  getChannels: db.prepare(`
    SELECT * FROM connected_chats
    WHERE owner_id=? AND status='ACTIVE'
    ORDER BY id DESC
  `),
  log: db.prepare(`
    INSERT INTO user_logs (telegram_id, action, details)
    VALUES (?, ?, ?)
  `)
};

function saveLog(userId, action, details = "") {
  statements.log.run(String(userId), action, String(details));
}

function ensureUser(user) {
  const id = String(user.id);
  statements.insertUser.run(
    id,
    user.first_name || "",
    user.username || ""
  );

  statements.updateUser.run(
    user.first_name || "",
    user.username || "",
    id
  );

  let record = statements.getUser.get(id);

  // Welcome bonus is issued only to a genuinely new account.
  if (record && Number(record.bonus_claimed) === 0) {
    const count = db.prepare(
      "SELECT COUNT(*) AS total FROM user_logs WHERE telegram_id=? AND action='WELCOME_BONUS'"
    ).get(id).total;

    if (count === 0) {
      const tx = db.transaction(() => {
        db.prepare(`
          UPDATE users
          SET balance=balance+500, bonus_claimed=1,
              updated_at=CURRENT_TIMESTAMP
          WHERE telegram_id=?
        `).run(id);

        saveLog(id, "WELCOME_BONUS", "500 PTS");
      });
      tx();
    }
  }

  return statements.getUser.get(id);
}

/* TELEGRAM MINI APP AUTH */

function validateInitData(initData) {
  if (!BOT_TOKEN || !initData) return null;

  const params = new URLSearchParams(initData);
  const hash = params.get("hash");
  if (!hash) return null;

  params.delete("hash");

  const authDate = Number(params.get("auth_date") || 0);
  if (!authDate || Math.floor(Date.now() / 1000) - authDate > 86400) {
    return null;
  }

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

  const a = Buffer.from(calculatedHash, "hex");
  const b = Buffer.from(hash, "hex");

  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return null;
  }

  try {
    return JSON.parse(params.get("user") || "null");
  } catch {
    return null;
  }
}

function auth(req, res, next) {
  const initData = req.headers["x-telegram-init-data"];
  const user = validateInitData(initData);

  if (!user || !user.id) {
    return res.status(401).json({
      success: false,
      message: "Telegram authentication failed"
    });
  }

  req.telegramUser = user;
  req.user = ensureUser(user);
  next();
}

function isAdmin(userId) {
  return ADMIN_IDS.includes(String(userId));
}

async function notifyUser(userId, message) {
  try {
    await telegram("sendMessage", {
      chat_id: userId,
      text: message
    });
  } catch (error) {
    console.error("User notification failed:", error.message);
  }
}

async function logToTelegram(message) {
  if (!USER_LOG_GROUP_ID) return;

  try {
    await telegram("sendMessage", {
      chat_id: USER_LOG_GROUP_ID,
      text: message
    });
  } catch (error) {
    console.error("Telegram log failed:", error.message);
  }
}

/* DATABASE BACKUP */

async function createDatabaseBackup(label = "AUTOMATIC BACKUP") {
  if (!BACKUP_GROUP_ID || !BOT_TOKEN) return;

  try {
    const backupPath = path.join(
      os.tmpdir(),
      `premium-services-${Date.now()}.db`
    );

    await db.backup(backupPath);

    const file = new Blob([fs.readFileSync(backupPath)], {
      type: "application/octet-stream"
    });

    const form = new FormData();
    form.append("chat_id", BACKUP_GROUP_ID);
    form.append("caption", `PREMIUM SERVICES DATABASE\n${label}\n${new Date().toISOString()}`);
    form.append("document", file, path.basename(backupPath));

    await telegramFile("sendDocument", form);

    fs.unlinkSync(backupPath);
    console.log("Database backup uploaded.");
  } catch (error) {
    console.error("Database backup error:", error.message);
  }
}

/* SINGLE TELEGRAM STATUS POST */

async function updateStatusPost() {
  if (!BACKUP_GROUP_ID || !BOT_TOKEN) return;

  try {
    const users = db.prepare(
      "SELECT COUNT(*) AS total FROM users"
    ).get().total;

    const channels = db.prepare(
      "SELECT COUNT(*) AS total FROM connected_chats WHERE status='ACTIVE'"
    ).get().total;

    const withdrawals = db.prepare(
      "SELECT COUNT(*) AS total FROM withdrawals WHERE status='PENDING'"
    ).get().total;

    const message = [
      "📊 PREMIUM SERVICES STATUS",
      "",
      `👥 Users: ${users}`,
      `📢 Connected Channels: ${channels}`,
      `💸 Pending Withdrawals: ${withdrawals}`,
      "",
      `🕒 Updated: ${new Date().toISOString()}`
    ].join("\n");

    const saved = db.prepare(
      "SELECT value FROM settings WHERE key='status_message_id'"
    ).get();

    if (saved?.value) {
      try {
        await telegram("editMessageText", {
          chat_id: BACKUP_GROUP_ID,
          message_id: Number(saved.value),
          text: message
        });
        return;
      } catch (error) {
        console.error("Status post edit failed; creating a new post:", error.message);
      }
    }

    const result = await telegram("sendMessage", {
      chat_id: BACKUP_GROUP_ID,
      text: message
    });

    db.prepare(`
      INSERT INTO settings(key,value) VALUES('status_message_id',?)
      ON CONFLICT(key) DO UPDATE SET value=excluded.value
    `).run(String(result.message_id));
  } catch (error) {
    console.error("Status post error:", error.message);
  }
}

/* HEALTH */

app.get("/", (req, res) => {
  res.json({
    status: "online",
    service: "PREMIUM SERVICES Backend",
    database: "connected"
  });
});

app.get("/api/health", (req, res) => {
  res.json({
    success: true,
    database: db.open,
    time: new Date().toISOString()
  });
});

/* CURRENT USER */

app.get("/api/me", auth, (req, res) => {
  const userId = String(req.telegramUser.id);
  const user = statements.getUser.get(userId);
  const channels = statements.getChannels.all(userId);

  const globalStats = {
    users: db.prepare("SELECT COUNT(*) AS total FROM users").get().total,
    channels: db.prepare(`
      SELECT COUNT(*) AS total FROM connected_chats WHERE status='ACTIVE'
    `).get().total
  };

  const completedWithdrawals = db.prepare(`
    SELECT * FROM withdrawals
    WHERE telegram_id=? AND status='SUCCESS'
    ORDER BY id DESC LIMIT 30
  `).all(userId);

  res.json({
    success: true,
    user,
    channels,
    globalStats,
    completedWithdrawals,
    isAdmin: isAdmin(userId)
  });
});

/* VERIFY CHANNEL */

async function inspectChannel(chatId, userId) {
  const chat = await telegram("getChat", { chat_id: chatId });

  if (!["channel", "supergroup"].includes(chat.type)) {
    throw new Error("Channel သို့မဟုတ် Group ဖြစ်ရပါမယ်။");
  }

  const bot = await telegram("getMe");
  const botMember = await telegram("getChatMember", {
    chat_id: chatId,
    user_id: bot.id
  });

  if (!["administrator", "creator"].includes(botMember.status)) {
    throw new Error("Bot ကို Channel Admin ခန့်ပေးပါ။");
  }

  if (chat.type === "channel" && botMember.status === "administrator") {
    if (botMember.can_post_messages === false) {
      throw new Error("Bot ကို Post Messages ခွင့်ပြုပေးပါ။");
    }
  }

  const userMember = await telegram("getChatMember", {
    chat_id: chatId,
    user_id: userId
  });

  if (!["administrator", "creator"].includes(userMember.status)) {
    throw new Error("သင်ကိုယ်တိုင် Channel Admin ဖြစ်ရပါမယ်။");
  }

  let memberCount = 0;
  try {
    memberCount = await telegram("getChatMemberCount", {
      chat_id: chatId
    });
  } catch {}

  return {
    chat,
    memberCount
  };
}

app.post("/api/verify-channel", auth, async (req, res) => {
  const started = Date.now();

  try {
    const chatId = String(req.body.chatId || "").trim();
    if (!chatId) {
      return res.status(400).json({
        success: false,
        message: "Channel ID သို့မဟုတ် Username ထည့်ပါ။"
      });
    }

    const result = await inspectChannel(chatId, req.telegramUser.id);

    const elapsed = Date.now() - started;
    if (elapsed < 3000) {
      await new Promise(resolve => setTimeout(resolve, 3000 - elapsed));
    }

    res.json({
      success: true,
      chat: {
        id: String(result.chat.id),
        title: result.chat.title || "",
        username: result.chat.username || "",
        type: result.chat.type,
        member_count: result.memberCount
      }
    });
  } catch (error) {
    const elapsed = Date.now() - started;
    if (elapsed < 3000) {
      await new Promise(resolve => setTimeout(resolve, 3000 - elapsed));
    }

    res.status(400).json({
      success: false,
      message: error.message || "Channel verification failed"
    });
  }
});

/* CONNECT CHANNEL */

app.post("/api/connect", auth, async (req, res) => {
  try {
    const chatId = String(req.body.chatId || "").trim();
    if (!chatId) {
      return res.status(400).json({
        success: false,
        message: "Channel ID မရှိပါ။"
      });
    }

    const result = await inspectChannel(chatId, req.telegramUser.id);
    const chat = result.chat;

    const existing = db.prepare(
      "SELECT * FROM connected_chats WHERE chat_id=?"
    ).get(String(chat.id));

    if (existing && String(existing.owner_id) !== String(req.telegramUser.id)) {
      return res.status(409).json({
        success: false,
        message: "ဒီ Channel ကို အခြား User တစ်ယောက် ချိတ်ထားပြီးပါပြီ။"
      });
    }

    db.prepare(`
      INSERT INTO connected_chats
      (chat_id, owner_id, title, username, member_count, status)
      VALUES (?, ?, ?, ?, ?, 'ACTIVE')
      ON CONFLICT(chat_id) DO UPDATE SET
        title=excluded.title,
        username=excluded.username,
        member_count=excluded.member_count,
        status='ACTIVE',
        updated_at=CURRENT_TIMESTAMP
    `).run(
      String(chat.id),
      String(req.telegramUser.id),
      chat.title || "",
      chat.username || "",
      result.memberCount || 0
    );

    saveLog(
      req.telegramUser.id,
      "CHANNEL_CONNECTED",
      `${chat.title || chat.id}`
    );

    await logToTelegram(
      `📢 CHANNEL CONNECTED\nUser: ${req.telegramUser.id}\nChannel: ${chat.title || ""}\nID: ${chat.id}`
    );

    await updateStatusPost();

    res.json({
      success: true,
      message: "Channel ချိတ်ဆက်ပြီးပါပြီ။"
    });
  } catch (error) {
    res.status(400).json({
      success: false,
      message: error.message || "Channel connection failed"
    });
  }
});

/* CHANNEL DETAILS */

app.get("/api/channel/:chatId", auth, async (req, res) => {
  try {
    const chatId = String(req.params.chatId);

    const channel = db.prepare(`
      SELECT * FROM connected_chats
      WHERE chat_id=? AND owner_id=? AND status='ACTIVE'
    `).get(chatId, String(req.telegramUser.id));

    if (!channel) {
      return res.status(404).json({
        success: false,
        message: "Channel မတွေ့ပါ။"
      });
    }

    let memberCount = channel.member_count;

    try {
      memberCount = await telegram("getChatMemberCount", {
        chat_id: chatId
      });

      db.prepare(`
        UPDATE connected_chats
        SET member_count=?, updated_at=CURRENT_TIMESTAMP
        WHERE chat_id=?
      `).run(memberCount, chatId);
    } catch {}

    res.json({
      success: true,
      channel: {
        ...channel,
        member_count: memberCount,
        eligible_for_ads: Number(memberCount) >= 500
      }
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: error.message
    });
  }
});

/* DISCONNECT CHANNEL */

app.post("/api/disconnect/:chatId", auth, (req, res) => {
  const result = db.prepare(`
    UPDATE connected_chats
    SET status='DISCONNECTED', updated_at=CURRENT_TIMESTAMP
    WHERE chat_id=? AND owner_id=?
  `).run(
    String(req.params.chatId),
    String(req.telegramUser.id)
  );

  if (!result.changes) {
    return res.status(404).json({
      success: false,
      message: "Channel မတွေ့ပါ။"
    });
  }

  saveLog(
    req.telegramUser.id,
    "CHANNEL_DISCONNECTED",
    req.params.chatId
  );

  updateStatusPost();

  res.json({
    success: true,
    message: "Channel ချိတ်ဆက်မှု ဖြုတ်ပြီးပါပြီ။"
  });
});

/* ADS */

app.get("/api/ads", auth, (req, res) => {
  const ads = db.prepare(`
    SELECT * FROM ads WHERE status='ACTIVE'
    ORDER BY id DESC
  `).all();

  res.json({
    success: true,
    ads
  });
});

app.post("/api/ads/accept", auth, (req, res) => {
  const adId = Number(req.body.adId);

  if (!Number.isInteger(adId) || adId <= 0) {
    return res.status(400).json({
      success: false,
      message: "Invalid advertisement"
    });
  }

  const ad = db.prepare(
    "SELECT * FROM ads WHERE id=? AND status='ACTIVE'"
  ).get(adId);

  if (!ad) {
    return res.status(404).json({
      success: false,
      message: "Advertisement မတွေ့ပါ။"
    });
  }

  try {
    db.prepare(`
      INSERT INTO accepted_ads (telegram_id, ad_id)
      VALUES (?, ?)
    `).run(String(req.telegramUser.id), adId);

    saveLog(
      req.telegramUser.id,
      "AD_ACCEPTED",
      `Ad ${adId}`
    );

    res.json({
      success: true,
      message: "ကြော်ငြာကို လက်ခံပြီးပါပြီ။"
    });
  } catch {
    res.status(409).json({
      success: false,
      message: "ဒီကြော်ငြာကို လက်ခံပြီးသားဖြစ်ပါတယ်။"
    });
  }
});

/* WITHDRAWAL */

app.post("/api/withdraw", auth, async (req, res) => {
  const amount = Number(req.body.amount);
  const method = String(req.body.method || "");
  const accountName = String(req.body.accountName || "").trim();
  const accountNumber = String(req.body.accountNumber || "").trim();
  const userId = String(req.telegramUser.id);

  if (!Number.isInteger(amount) || amount < 500) {
    return res.status(400).json({
      success: false,
      message: "အနည်းဆုံး 500 PTS ထုတ်ယူနိုင်ပါတယ်။"
    });
  }

  if (!["KPay", "WavePay"].includes(method)) {
    return res.status(400).json({
      success: false,
      message: "Payment Method မှန်ကန်စွာရွေးပါ။"
    });
  }

  if (accountName.length < 2 || accountName.length > 80) {
    return res.status(400).json({
      success: false,
      message: "Account Name မှန်ကန်စွာထည့်ပါ။"
    });
  }

  if (accountNumber.length < 5 || accountNumber.length > 30) {
    return res.status(400).json({
      success: false,
      message: "Account Number မှန်ကန်စွာထည့်ပါ။"
    });
  }

  if (!WITHDRAW_GROUP_ID) {
    return res.status(503).json({
      success: false,
      message: "Withdrawal group မသတ်မှတ်ရသေးပါ။"
    });
  }

  const request = db.transaction(() => {
    const current = statements.getUser.get(userId);

    if (!current || Number(current.balance) < amount) {
      throw new Error("လက်ကျန် Points မလုံလောက်ပါ။");
    }

    db.prepare(`
      UPDATE users
      SET balance=balance-?, updated_at=CURRENT_TIMESTAMP
      WHERE telegram_id=?
    `).run(amount, userId);

    const inserted = db.prepare(`
      INSERT INTO withdrawals
      (telegram_id, amount, method, account_name, account_number)
      VALUES (?, ?, ?, ?, ?)
    `).run(
      userId,
      amount,
      method,
      accountName,
      accountNumber
    );

    saveLog(
      userId,
      "WITHDRAW_REQUEST",
      `${amount} PTS - ${method}`
    );

    return inserted.lastInsertRowid;
  });

  let withdrawalId;

  try {
    withdrawalId = request();
  } catch (error) {
    return res.status(400).json({
      success: false,
      message: error.message
    });
  }

  try {
    const message = [
      "💸 NEW WITHDRAWAL REQUEST",
      "",
      `🆔 Request: #${withdrawalId}`,
      `👤 User ID: ${userId}`,
      `💰 Amount: ${amount} PTS`,
      `🏦 Method: ${method}`,
      `👤 Account Name: ${accountName}`,
      `📱 Account Number: ${accountNumber}`,
      "",
      "အောက်ပါခလုတ်များဖြင့် ဆောင်ရွက်ပါ။"
    ].join("\n");

    await telegram("sendMessage", {
      chat_id: WITHDRAW_GROUP_ID,
      text: message,
      reply_markup: {
        inline_keyboard: [
          [
            {
              text: "✅ ငွေလွှဲပြီးပါပြီ",
              callback_data: `withdraw_success:${withdrawalId}`
            },
            {
              text: "❌ မအောင်မြင်ပါ",
              callback_data: `withdraw_fail:${withdrawalId}`
            }
          ]
        ]
      }
    });

    await logToTelegram(
      `💸 WITHDRAW REQUEST\nUser: ${userId}\nAmount: ${amount} PTS\nRequest: #${withdrawalId}`
    );

    res.json({
      success: true,
      message: "ငွေထုတ်ယူရန် တောင်းဆိုမှု ပေးပို့ပြီးပါပြီ။",
      withdrawalId
    });
  } catch (error) {
    db.transaction(() => {
      db.prepare(`
        UPDATE users
        SET balance=balance+?, updated_at=CURRENT_TIMESTAMP
        WHERE telegram_id=?
      `).run(amount, userId);

      db.prepare(`
        UPDATE withdrawals
        SET status='FAILED', failure_reason=?, updated_at=CURRENT_TIMESTAMP
        WHERE id=?
      `).run("Telegram group notification failed", withdrawalId);
    })();

    res.status(500).json({
      success: false,
      message: "တောင်းဆိုမှု ပေးပို့မရပါ။ Points ပြန်ထည့်ပေးထားပါတယ်။"
    });
  }

  updateStatusPost();
});

/* WITHDRAWAL HISTORY */

app.get("/api/withdrawals", auth, (req, res) => {
  const rows = db.prepare(`
    SELECT * FROM withdrawals
    WHERE telegram_id=?
    ORDER BY id DESC LIMIT 100
  `).all(String(req.telegramUser.id));

  res.json({
    success: true,
    withdrawals: rows
  });
});

/* USER ACTIVITY */

app.get("/api/history", auth, (req, res) => {
  const rows = db.prepare(`
    SELECT * FROM user_logs
    WHERE telegram_id=?
    ORDER BY id DESC LIMIT 100
  `).all(String(req.telegramUser.id));

  res.json({
    success: true,
    history: rows
  });
});

/* ADMIN CHANNEL LIST */

app.get("/api/admin/channels", auth, (req, res) => {
  if (!isAdmin(req.telegramUser.id)) {
    return res.status(403).json({
      success: false,
      message: "Admin only"
    });
  }

  const channels = db.prepare(`
    SELECT c.*, u.first_name, u.username
    FROM connected_chats c
    LEFT JOIN users u ON u.telegram_id=c.owner_id
    ORDER BY c.id DESC
  `).all();

  res.json({
    success: true,
    channels
  });
});

/* ADMIN USER LIST */

app.get("/api/admin/users", auth, (req, res) => {
  if (!isAdmin(req.telegramUser.id)) {
    return res.status(403).json({
      success: false,
      message: "Admin only"
    });
  }

  const users = db.prepare(`
    SELECT telegram_id, first_name, username, balance, created_at
    FROM users ORDER BY created_at DESC
  `).all();

  res.json({
    success: true,
    users
  });
});

/* TELEGRAM WEBHOOK CALLBACKS */

async function handleWithdrawalCallback(query) {
  const data = String(query.data || "");
  const match = data.match(/^withdraw_(success|fail):(\d+)$/);

  if (!match) return false;

  const action = match[1];
  const withdrawalId = Number(match[2]);
  const adminId = String(query.from.id);

  if (!isAdmin(adminId)) {
    await telegram("answerCallbackQuery", {
      callback_query_id: query.id,
      text: "Admin ခွင့်ပြုချက်မရှိပါ။",
      show_alert: true
    });
    return true;
  }

  const withdrawal = db.prepare(
    "SELECT * FROM withdrawals WHERE id=?"
  ).get(withdrawalId);

  if (!withdrawal || withdrawal.status !== "PENDING") {
    await telegram("answerCallbackQuery", {
      callback_query_id: query.id,
      text: "ဒီ Request ကို ဆောင်ရွက်ပြီးသားဖြစ်ပါတယ်။",
      show_alert: true
    });
    return true;
  }

  if (action === "success") {
    db.prepare(`
      UPDATE withdrawals
      SET status='SUCCESS', admin_id=?, updated_at=CURRENT_TIMESTAMP
      WHERE id=? AND status='PENDING'
    `).run(adminId, withdrawalId);

    await notifyUser(
      withdrawal.telegram_id,
      `✅ ငွေထုတ်ယူမှု အောင်မြင်ပါပြီ။\n\n💰 ${withdrawal.amount} PTS\n🏦 ${withdrawal.method}`
    );

    await telegram("editMessageReplyMarkup", {
      chat_id: query.message.chat.id,
      message_id: query.message.message_id,
      reply_markup: { inline_keyboard: [] }
    });

    await telegram("answerCallbackQuery", {
      callback_query_id: query.id,
      text: "Withdrawal marked successful"
    });

    await telegram("sendMessage", {
      chat_id: WITHDRAW_GROUP_ID,
      text: `✅ Request #${withdrawalId} SUCCESS\nAdmin: ${adminId}`
    });
  } else {
    db.prepare(`
      UPDATE withdrawals
      SET status='WAITING_REASON', admin_id=?, updated_at=CURRENT_TIMESTAMP
      WHERE id=? AND status='PENDING'
    `).run(adminId, withdrawalId);

    await telegram("answerCallbackQuery", {
      callback_query_id: query.id,
      text: "အကြောင်းပြချက်ကို စာရိုက်ပေးပါ။"
    });

    await telegram("sendMessage", {
      chat_id: WITHDRAW_GROUP_ID,
      text: `❌ Request #${withdrawalId}\nမအောင်မြင်ရတဲ့ အကြောင်းပြချက်ကို Reply ဖြင့်ရေးပေးပါ။`,
      reply_to_message_id: query.message.message_id,
      reply_markup: {
        force_reply: true,
        input_field_placeholder: "Failure reason..."
      }
    });
  }

  updateStatusPost();
  return true;
}

async function handleFailureReason(message) {
  if (!message.reply_to_message || !message.text) return false;

  const match = String(
    message.reply_to_message.text || ""
  ).match(/Request #(\d+)/);

  if (!match) return false;

  const withdrawalId = Number(match[1]);
  const adminId = String(message.from.id);

  if (!isAdmin(adminId)) return false;

  const withdrawal = db.prepare(
    "SELECT * FROM withdrawals WHERE id=? AND status='WAITING_REASON'"
  ).get(withdrawalId);

  if (!withdrawal) return false;

  const reason = message.text.trim().slice(0, 500);
  if (!reason) return false;

  await telegram("sendMessage", {
    chat_id: WITHDRAW_GROUP_ID,
    text: `အကြောင်းပြချက်ကို အတည်ပြုပါ။\n\nRequest: #${withdrawalId}\nReason: ${reason}`,
    reply_markup: {
      inline_keyboard: [[
        {
          text: "အတည်ပြုမည်",
          callback_data: `confirm_fail:${withdrawalId}`
        },
        {
          text: "မလုပ်တော့ပါ",
          callback_data: `cancel_fail:${withdrawalId}`
        }
      ]]
    }
  });

  db.prepare(`
    UPDATE withdrawals SET failure_reason=?, admin_id=?
    WHERE id=?
  `).run(reason, adminId, withdrawalId);

  return true;
}

async function handleFailureConfirmation(query) {
  const match = String(query.data || "").match(
    /^(confirm_fail|cancel_fail):(\d+)$/
  );

  if (!match) return false;

  if (!isAdmin(query.from.id)) {
    await telegram("answerCallbackQuery", {
      callback_query_id: query.id,
      text: "Admin only",
      show_alert: true
    });
    return true;
  }

  const action = match[1];
  const id = Number(match[2]);

  const withdrawal = db.prepare(
    "SELECT * FROM withdrawals WHERE id=? AND status='WAITING_REASON'"
  ).get(id);

  if (!withdrawal) {
    await telegram("answerCallbackQuery", {
      callback_query_id: query.id,
      text: "Request မတွေ့ပါ။",
      show_alert: true
    });
    return true;
  }

  if (action === "cancel_fail") {
    db.prepare(`
      UPDATE withdrawals SET status='PENDING',
      failure_reason='', updated_at=CURRENT_TIMESTAMP
      WHERE id=?
    `).run(id);

    await telegram("answerCallbackQuery", {
      callback_query_id: query.id,
      text: "Cancelled"
    });

    return true;
  }

  const reason = withdrawal.failure_reason || "အချက်အလက်မှားယွင်းနေပါသည်။";

  db.transaction(() => {
    db.prepare(`
      UPDATE users SET balance=balance+?,
      updated_at=CURRENT_TIMESTAMP WHERE telegram_id=?
    `).run(withdrawal.amount, withdrawal.telegram_id);

    db.prepare(`
      UPDATE withdrawals
      SET status='FAILED', updated_at=CURRENT_TIMESTAMP
      WHERE id=?
    `).run(id);

    saveLog(
      withdrawal.telegram_id,
      "WITHDRAW_FAILED_REFUND",
      `${withdrawal.amount} PTS: ${reason}`
    );
  })();

  await notifyUser(
    withdrawal.telegram_id,
    `❌ ငွေထုတ်ယူမှု မအောင်မြင်ပါ။\n\nအကြောင်းပြချက်: ${reason}\n\n💰 ${withdrawal.amount} PTS ကို Wallet ထဲ ပြန်ထည့်ပေးထားပါတယ်။`
  );

  await telegram("answerCallbackQuery", {
    callback_query_id: query.id,
    text: "Failure confirmed and refunded"
  });

  await telegram("editMessageText", {
    chat_id: query.message.chat.id,
    message_id: query.message.message_id,
    text: `❌ Request #${id} FAILED\nReason: ${reason}\nRefund: ${withdrawal.amount} PTS`
  });

  updateStatusPost();
  return true;
}

/* BOT UPDATE HANDLER */

app.post("/telegram-webhook", async (req, res) => {
  res.sendStatus(200);

  try {
    const update = req.body;

    if (update.callback_query) {
      const query = update.callback_query;

      if (await handleWithdrawalCallback(query)) return;
      if (await handleFailureConfirmation(query)) return;
    }

    if (update.message) {
      const message = update.message;

      if (message.text === "/start") {
        await telegram("sendMessage", {
          chat_id: message.chat.id,
          text: "မင်္ဂလာပါ။ PREMIUM SERVICES မှ ကြိုဆိုပါတယ်။",
          reply_markup: WEBAPP_URL ? {
            inline_keyboard: [[
              {
                text: "Open PREMIUM SERVICES",
                web_app: { url: WEBAPP_URL }
              }
            ]]
          } : undefined
        });
        return;
      }

      if (String(message.chat.id) === String(WITHDRAW_GROUP_ID)) {
        await handleFailureReason(message);
      }
    }
  } catch (error) {
    console.error("Telegram update error:", error.message);
  }
});

/* OPTIONAL WEBHOOK SETUP */

app.post("/api/admin/set-webhook", auth, async (req, res) => {
  if (!isAdmin(req.telegramUser.id)) {
    return res.status(403).json({ success: false });
  }

  const url = `${WEBAPP_URL.replace(/\/$/, "")}/telegram-webhook`;

  try {
    const result = await telegram("setWebhook", {
      url,
      allowed_updates: ["message", "callback_query"]
    });

    res.json({ success: true, result });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: error.message
    });
  }
});

/* START SERVER */

const server = app.listen(PORT, async () => {
  console.log(`PREMIUM SERVICES running on ${PORT}`);
  console.log(`Database: ${DB_PATH}`);

  updateStatusPost();

  setTimeout(() => {
    createDatabaseBackup("SERVER STARTUP");
  }, 5000);

  setInterval(() => {
    createDatabaseBackup("SCHEDULED BACKUP");
    updateStatusPost();
  }, 24 * 60 * 60 * 1000);
});

/* GRACEFUL SHUTDOWN */

async function shutdown() {
  console.log("Shutting down...");

  await createDatabaseBackup("SERVER SHUTDOWN");

  server.close(() => {
    try {
      db.close();
    } catch {}

    process.exit(0);
  });

  setTimeout(() => process.exit(1), 10000).unref();
}

process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
