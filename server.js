
require("dotenv").config();

const path = require("path");
const fs = require("fs");
const os = require("os");
const crypto = require("crypto");
const express = require("express");
const Database = require("better-sqlite3");

const app = express();
app.use(express.json({ limit: "100kb" }));

const BOT_TOKEN = process.env.BOT_TOKEN;
const PORT = process.env.PORT || 3000;

const WITHDRAW_GROUP_ID =
  process.env.WITHDRAW_GROUP_ID || "-1005706065061";

const USER_LOG_GROUP_ID =
  process.env.USER_LOG_GROUP_ID || "-1005875673443";

const BACKUP_GROUP_ID =
  process.env.BACKUP_GROUP_ID || "-1005983372035";

const WEBAPP_URL =
  process.env.WEBAPP_URL || "https://premium-services.onrender.com";

const BACKUP_INTERVAL = 24 * 60 * 60 * 1000;

if (!BOT_TOKEN) throw new Error("BOT_TOKEN is required");
if (!BACKUP_GROUP_ID) throw new Error("BACKUP_GROUP_ID is required");

app.use((req, res, next) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader(
    "Access-Control-Allow-Headers",
    "Content-Type, x-telegram-init-data"
  );
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");

  if (req.method === "OPTIONS") return res.sendStatus(204);
  next();
});

/* =====================================================
   DATABASE
===================================================== */

const DB_PATH = path.resolve(
  process.env.DB_PATH || path.join(__dirname, "data", "premium.db")
);

fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });

const db = new Database(DB_PATH);

db.pragma("journal_mode = WAL");
db.pragma("foreign_keys = ON");
db.pragma("busy_timeout = 10000");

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
  photo_file_id TEXT,
  member_count INTEGER NOT NULL DEFAULT 0,
  connected_at TEXT DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS user_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  telegram_id TEXT NOT NULL,
  log_type TEXT NOT NULL,
  created_at TEXT DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS accepted_ads (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  telegram_id TEXT NOT NULL,
  channel_id TEXT,
  created_at TEXT DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS ads (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  title TEXT NOT NULL,
  message TEXT NOT NULL,
  url TEXT,
  status TEXT NOT NULL DEFAULT 'PENDING',
  created_at TEXT DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS channel_ads (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ad_id INTEGER NOT NULL,
  telegram_id TEXT NOT NULL,
  channel_id TEXT NOT NULL,
  message_id INTEGER,
  posted_at TEXT DEFAULT CURRENT_TIMESTAMP,
  expires_at TEXT,
  views INTEGER NOT NULL DEFAULT 0,
  reward INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'ACTIVE',
  UNIQUE(ad_id, channel_id)
);
`);

/* ADDITIVE MIGRATIONS ONLY */
function columns(table) {
  return db.prepare(`PRAGMA table_info(${table})`)
    .all()
    .map(x => x.name);
}

if (!columns("connected_chats").includes("photo_file_id")) {
  db.exec("ALTER TABLE connected_chats ADD COLUMN photo_file_id TEXT");
}

if (!columns("connected_chats").includes("member_count")) {
  db.exec(
    "ALTER TABLE connected_chats ADD COLUMN member_count INTEGER NOT NULL DEFAULT 0"
  );
}

if (!columns("users").includes("bonus_claimed")) {
  db.exec(
    "ALTER TABLE users ADD COLUMN bonus_claimed INTEGER NOT NULL DEFAULT 0"
  );
}

/*
  Legacy bonus migration.
  Existing balances are preserved.
  Users already marked bonus_claimed are not credited again.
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

/* =====================================================
   COMMON HELPERS
===================================================== */

function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, c => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;"
  })[c]);
}

function delay(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

/* =====================================================
   TELEGRAM API
===================================================== */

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
    throw new Error(
      result.description || `Telegram ${method} failed`
    );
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

async function sendPhoto(chatId, photo, caption, extra = {}) {
  return botApi("sendPhoto", {
    chat_id: chatId,
    photo,
    caption,
    parse_mode: "HTML",
    ...extra
  });
}

/* =====================================================
   DATABASE BACKUP SYSTEM
===================================================== */

/*
  SQLite online backup API ကို အသုံးပြုထားသည်။
  WAL mode ဖွင့်ထားသည့် Database ကိုလည်း
  consistent snapshot အဖြစ် Backup ယူနိုင်သည်။
*/

let backupRunning = false;

async function sendBackupDocument(filePath, caption) {
  const buffer = fs.readFileSync(filePath);

  const form = new FormData();

  form.append("chat_id", BACKUP_GROUP_ID);
  form.append("caption", caption);

  form.append(
    "document",
    new Blob([buffer], {
      type: "application/x-sqlite3"
    }),
    path.basename(filePath)
  );

  const response = await fetch(
    `https://api.telegram.org/bot${BOT_TOKEN}/sendDocument`,
    {
      method: "POST",
      body: form
    }
  );

  const result = await response.json();

  if (!result.ok) {
    throw new Error(
      result.description || "Telegram Backup Upload Failed"
    );
  }

  return result.result;
}

async function createDatabaseBackup(reason = "AUTOMATIC") {
  if (backupRunning) {
    console.log("Backup skipped: another backup is running.");
    return false;
  }

  backupRunning = true;

  const tempDirectory = fs.mkdtempSync(
    path.join(os.tmpdir(), "premium-backup-")
  );

  const timestamp = new Date()
    .toISOString()
    .replace(/[:.]/g, "-");

  const backupPath = path.join(
    tempDirectory,
    `premium-services-${timestamp}.db`
  );

  try {
    console.log(`Starting database backup: ${reason}`);

    await db.backup(backupPath);

    const stats = fs.statSync(backupPath);

    if (!stats.size) {
      throw new Error("Backup file is empty.");
    }

    const caption = [
      "🛡️ <b>PREMIUM SERVICES DATABASE BACKUP</b>",
      "",
      `📅 Date: ${new Date().toISOString()}`,
      `📦 Size: ${(stats.size / 1024 / 1024).toFixed(2)} MB`,
      `📌 Type: ${escapeHtml(reason)}`,
      "",
      "✅ Database backup completed."
    ].join("\n");

    await sendBackupDocument(backupPath, caption);

    console.log(
      `Database backup uploaded successfully: ${stats.size} bytes`
    );

    return true;

  } catch (error) {
    console.error("DATABASE BACKUP ERROR:", error.message);

    try {
      await sendMessage(
        BACKUP_GROUP_ID,
        [
          "⚠️ <b>DATABASE BACKUP FAILED</b>",
          "",
          `📅 ${new Date().toISOString()}`,
          `❌ Error: ${escapeHtml(error.message)}`,
          "",
          "Please check Render logs and backup settings."
        ].join("\n")
      );
    } catch (notifyError) {
      console.error(
        "Backup failure notification error:",
        notifyError.message
      );
    }

    return false;

  } finally {
    try {
      fs.rmSync(tempDirectory, {
        recursive: true,
        force: true
      });
    } catch (error) {
      console.error("Backup temp cleanup:", error.message);
    }

    backupRunning = false;
  }
}

/* =====================================================
   BACKUP SCHEDULER
===================================================== */

let backupTimer = null;

function startBackupScheduler() {
  /*
    Startup backup:
    Server စတင်တိုင်း Database snapshot ပို့မည်။
  */
  createDatabaseBackup("SERVER STARTUP").catch(error => {
    console.error("Startup backup:", error.message);
  });

  /*
    ၂၄ နာရီတစ်ကြိမ် Backup ပို့မည်။
  */
  backupTimer = setInterval(() => {
    createDatabaseBackup("DAILY AUTOMATIC BACKUP")
      .catch(error => {
        console.error("Daily backup:", error.message);
      });
  }, BACKUP_INTERVAL);

  console.log("Automatic database backup scheduler started.");
}

/* =====================================================
   BOT INFO
===================================================== */

let botInfo = null;

async function getBotInfo() {
  if (!botInfo) {
    botInfo = await botApi("getMe");
  }

  return botInfo;
}

/* =====================================================
   USER
===================================================== */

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

  db.prepare(
    "UPDATE users SET name = ? WHERE telegram_id = ?"
  ).run(name, id);

  const claimBonus = db.transaction(() =>
    db.prepare(`
      UPDATE users
      SET balance = balance + 500,
          bonus_claimed = 1
      WHERE telegram_id = ?
      AND bonus_claimed = 0
    `).run(id).changes
  );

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
    ].join("\n")).catch(error => {
      console.error("Bonus log:", error.message);
    });
  }

  return findUser.get(id);
}

/* =====================================================
   MINI APP AUTH
===================================================== */

function verifyTelegramInitData(initData) {
  if (!initData || typeof initData !== "string") {
    return null;
  }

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

/* =====================================================
   PUBLIC CHANNEL LINK
===================================================== */

function parsePublicTelegramLink(value) {
  const input = String(value || "").trim();

  if (/^@[a-zA-Z0-9_]{5,32}$/.test(input)) {
    return input;
  }

  let url;

  try {
    url = new URL(
      /^https?:\/\//i.test(input)
        ? input
        : "https://" + input
    );
  } catch {
    throw new Error("Telegram Link မှန်ကန်စွာ ထည့်ပါ။");
  }

  const host = url.hostname.toLowerCase();

  if (
    ![
      "t.me",
      "www.t.me",
      "telegram.me",
      "www.telegram.me"
    ].includes(host)
  ) {
    throw new Error("Public Telegram Channel Link ကိုသာ ထည့်ပါ။");
  }

  const parts = url.pathname.split("/").filter(Boolean);

  if (parts[0] === "s" && parts.length === 2) {
    parts.shift();
  }

  if (
    parts.length !== 1 ||
    parts[0].startsWith("+") ||
    parts[0] === "joinchat" ||
    parts[0] === "c"
  ) {
    throw new Error("Private Invite Link မရပါ။ Public Link ထည့်ပါ။");
  }

  if (!/^[a-zA-Z0-9_]{5,32}$/.test(parts[0])) {
    throw new Error("Channel Username မှားနေပါသည်။");
  }

  return "@" + parts[0];
}

/* =====================================================
   CHANNEL CHECK
===================================================== */

async function checkChannel(link, telegramUserId) {
  const username = parsePublicTelegramLink(link);

  const checks = [
    { id: "public", label: "Public Channel", status: "checking" },
    { id: "bot", label: "Bot Admin", status: "pending" },
    { id: "owner", label: "Channel Admin", status: "pending" }
  ];

  const fail = (index, message, chat = null) => {
    checks[index].status = "failed";
    return { success: false, checks, message, chat };
  };

  let chat;

  try {
    chat = await botApi("getChat", {
      chat_id: username
    });
  } catch (error) {
    console.error("getChat:", error.message);
    return fail(0, "Channel ကို ရှာမတွေ့ပါ။ Public Link စစ်ပါ။");
  }

  if (chat.type !== "channel" || !chat.username) {
    return fail(0, "ဒီ Link က Public Channel မဟုတ်ပါ။");
  }

  checks[0].status = "passed";
  checks[1].status = "checking";

  let botMember;

  try {
    const me = await getBotInfo();

    botMember = await botApi("getChatMember", {
      chat_id: chat.id,
      user_id: me.id
    });
  } catch (error) {
    console.error("Bot admin check:", error.message);
    return fail(
      1,
      "Bot ကို Channel ထဲ Admin အရင်ထည့်ပေးပါ။",
      chat
    );
  }

  if (
    !["administrator", "creator"].includes(botMember.status) ||
    (
      botMember.status !== "creator" &&
      botMember.can_post_messages !== true
    )
  ) {
    return fail(
      1,
      "Bot ကို Admin ပေးပြီး Post Messages Permission ဖွင့်ပေးပါ။",
      chat
    );
  }

  checks[1].status = "passed";
  checks[2].status = "checking";

  let userMember;

  try {
    userMember = await botApi("getChatMember", {
      chat_id: chat.id,
      user_id: telegramUserId
    });
  } catch (error) {
    console.error("Channel owner check:", error.message);
    return fail(
      2,
      "သင့် Admin အခြေအနေကို စစ်ဆေး၍မရပါ။",
      chat
    );
  }

  if (!["administrator", "creator"].includes(userMember.status)) {
    return fail(
      2,
      "သင်ကိုယ်တိုင် Channel Admin ဖြစ်ရပါမယ်။",
      chat
    );
  }

  checks[2].status = "passed";

  let memberCount = 0;

  try {
    memberCount = Number(
      await botApi("getChatMemberCount", {
        chat_id: chat.id
      })
    );
  } catch (error) {
    console.error("Member count:", error.message);
  }

  return {
    success: true,
    checks,
    chat: {
      id: String(chat.id),
      title: chat.title || "Telegram Channel",
      username: chat.username,
      member_count: memberCount,
      photo_file_id: chat.photo?.small_file_id || null
    }
  };
}

function checkChannelOwnership(chatId) {
  return db.prepare(`
    SELECT telegram_id
    FROM connected_chats
    WHERE chat_id = ?
  `).get(chatId);
}

/* =====================================================
   VERIFY CHANNEL
===================================================== */

app.post("/api/verify-channel", authenticate, async (req, res) => {
  try {
    ensureUser(req.telegramUser);

    const result = await checkChannel(
      req.body.link,
      String(req.telegramUser.id)
    );

    if (!result.success) {
      return res.status(400).json(result);
    }

    const existing = checkChannelOwnership(result.chat.id);

    if (
      existing &&
      existing.telegram_id !== String(req.telegramUser.id)
    ) {
      return res.status(409).json({
        success: false,
        checks: result.checks,
        message: "ဒီ Channel ကို အခြား Account တစ်ခုနဲ့ ချိတ်ထားပြီးပါပြီ။"
      });
    }

    res.json(result);

  } catch (error) {
    res.status(400).json({
      success: false,
      message: error.message || "Channel စစ်ဆေးမှု မအောင်မြင်ပါ။"
    });
  }
});

/* =====================================================
   CONNECT CHANNEL
===================================================== */

app.post("/api/connect", authenticate, async (req, res) => {
  const telegramId = String(req.telegramUser.id);

  try {
    ensureUser(req.telegramUser);

    const result = await checkChannel(
      req.body.link,
      telegramId
    );

    if (!result.success) {
      return res.status(400).json(result);
    }

    const chat = result.chat;
    const existing = checkChannelOwnership(chat.id);

    if (
      existing &&
      existing.telegram_id !== telegramId
    ) {
      return res.status(409).json({
        success: false,
        message: "ဒီ Channel ကို အခြား Account တစ်ခုနဲ့ ချိတ်ထားပြီးပါပြီ။"
      });
    }

    db.prepare(`
      INSERT INTO connected_chats
      (
        telegram_id,
        chat_id,
        title,
        username,
        chat_type,
        photo_file_id,
        member_count
      )
      VALUES (?, ?, ?, ?, 'channel', ?, ?)

      ON CONFLICT(chat_id) DO UPDATE SET
        title = excluded.title,
        username = excluded.username,
        photo_file_id = excluded.photo_file_id,
        member_count = excluded.member_count

      WHERE connected_chats.telegram_id = excluded.telegram_id
    `).run(
      telegramId,
      chat.id,
      chat.title,
      chat.username,
      chat.photo_file_id,
      chat.member_count
    );

    const caption = [
      "🔗 <b>NEW CHANNEL CONNECTED</b>",
      "",
      `👤 User ID: <code>${telegramId}</code>`,
      `📢 Channel: <b>${escapeHtml(chat.title)}</b>`,
      `🔗 Link: https://t.me/${escapeHtml(chat.username)}`,
      `👥 Subscribers: <b>${chat.member_count.toLocaleString()}</b>`,
      `🆔 Chat ID: <code>${chat.id}</code>`,
      "",
      chat.member_count >= 500
        ? "🟢 Ads Eligibility: ELIGIBLE"
        : "🟡 Ads Eligibility: NEED 500 SUBSCRIBERS"
    ].join("\n");

    if (chat.photo_file_id) {
      sendPhoto(
        USER_LOG_GROUP_ID,
        chat.photo_file_id,
        caption
      ).catch(() => {
        sendMessage(USER_LOG_GROUP_ID, caption).catch(() => {});
      });
    } else {
      sendMessage(USER_LOG_GROUP_ID, caption).catch(() => {});
    }

    db.prepare(`
      INSERT INTO user_logs (telegram_id, log_type)
      VALUES (?, 'CHANNEL_CONNECTED')
    `).run(telegramId);

    res.json({
      success: true,
      message: "Channel ချိတ်ဆက်မှု အောင်မြင်ပါပြီ။",
      chat
    });

  } catch (error) {
    console.error("Connect:", error.message);

    res.status(400).json({
      success: false,
      message: error.message || "Channel ချိတ်ဆက်မှု မအောင်မြင်ပါ။"
    });
  }
});

/* =====================================================
   CHANNEL DETAILS
===================================================== */

app.get("/api/channel/:chatId", authenticate, async (req, res) => {
  const telegramId = String(req.telegramUser.id);
  const chatId = String(req.params.chatId);

  try {
    const channel = db.prepare(`
      SELECT *
      FROM connected_chats
      WHERE chat_id = ?
      AND telegram_id = ?
      AND chat_type = 'channel'
    `).get(chatId, telegramId);

    if (!channel) {
      return res.status(404).json({
        success: false,
        message: "Channel မတွေ့ပါ။"
      });
    }

    let memberCount = Number(channel.member_count || 0);
    let refreshFailed = false;

    try {
      const freshChat = await botApi("getChat", {
        chat_id: channel.chat_id
      });

      memberCount = Number(
        await botApi("getChatMemberCount", {
          chat_id: channel.chat_id
        })
      );

      const photoFileId =
        freshChat.photo?.small_file_id ||
        channel.photo_file_id;

      db.prepare(`
        UPDATE connected_chats
        SET title = ?,
            username = ?,
            photo_file_id = ?,
            member_count = ?
        WHERE chat_id = ?
        AND telegram_id = ?
      `).run(
        freshChat.title || channel.title,
        freshChat.username || channel.username,
        photoFileId,
        memberCount,
        chatId,
        telegramId
      );

      channel.title = freshChat.title || channel.title;
      channel.username = freshChat.username || channel.username;
      channel.photo_file_id = photoFileId;

    } catch (error) {
      refreshFailed = true;
      console.error("Channel refresh:", error.message);
    }

    res.json({
      success: true,
      channel: {
        ...channel,
        member_count: memberCount,
        eligible: memberCount >= 500,
        refreshFailed
      }
    });

  } catch (error) {
    res.status(500).json({
      success: false,
      message: error.message || "Channel information မရရှိပါ။"
    });
  }
});

/* =====================================================
   DASHBOARD
===================================================== */

app.get("/api/me", authenticate, async (req, res) => {
  try {
    const account = ensureUser(req.telegramUser);
    const id = String(req.telegramUser.id);

    const channels = db.prepare(`
      SELECT
        chat_id,
        title,
        username,
        chat_type,
        photo_file_id,
        member_count,
        connected_at
      FROM connected_chats
      WHERE telegram_id = ?
      AND chat_type = 'channel'
      ORDER BY id DESC
    `).all(id);

    for (const channel of channels) {
      try {
        const count = Number(
          await botApi("getChatMemberCount", {
            chat_id: channel.chat_id
          })
        );

        channel.member_count = count;

        db.prepare(`
          UPDATE connected_chats
          SET member_count = ?
          WHERE chat_id = ?
          AND telegram_id = ?
        `).run(count, channel.chat_id, id);

      } catch (error) {
        channel.member_count = Number(
          channel.member_count || 0
        );
      }

      channel.eligible =
        Number(channel.member_count) >= 500;
    }

    const completedWithdrawals = db.prepare(`
      SELECT COALESCE(SUM(amount), 0) AS total
      FROM withdrawals
      WHERE telegram_id = ?
      AND UPPER(status) IN (
        'SUCCESS',
        'SUCCEEDED',
        'COMPLETED'
      )
    `).get(id).total;

    const globalStats = {
      channels: db.prepare(`
        SELECT COUNT(*) AS total
        FROM connected_chats
        WHERE chat_type = 'channel'
      `).get().total,

      acceptedAds: db.prepare(`
        SELECT COUNT(*) AS total
        FROM accepted_ads
      `).get().total,

      users: db.prepare(`
        SELECT COUNT(*) AS total
        FROM users
      `).get().total
    };

    res.json({
      success: true,
      user: {
        id,
        name: account.name
      },
      balance: account.balance,
      completedWithdrawals,
      unit: "PTS",
      bonusClaimed: Boolean(account.bonus_claimed),
      channels,
      globalStats
    });

  } catch (error) {
    console.error("Dashboard:", error.message);

    res.status(500).json({
      success: false,
      message: "Server Error"
    });
  }
});

/* =====================================================
   CHANNEL PHOTO
===================================================== */

app.get("/api/channel-photo/:fileId", async (req, res) => {
  try {
    const fileId = String(req.params.fileId || "");

    if (!fileId || fileId.length > 500) {
      return res.sendStatus(400);
    }

    const file = await botApi("getFile", {
      file_id: fileId
    });

    if (!file.file_path) {
      return res.sendStatus(404);
    }

    const response = await fetch(
      `https://api.telegram.org/file/bot${BOT_TOKEN}/${file.file_path}`
    );

    if (!response.ok) {
      return res.sendStatus(404);
    }

    res.setHeader(
      "Content-Type",
      response.headers.get("content-type") || "image/jpeg"
    );

    res.setHeader(
      "Cache-Control",
      "public, max-age=86400"
    );

    res.send(Buffer.from(await response.arrayBuffer()));

  } catch (error) {
    console.error("Photo:", error.message);
    res.sendStatus(404);
  }
});

/* =====================================================
   AVAILABLE ADS
===================================================== */

app.get("/api/ads", authenticate, (req, res) => {
  try {
    const id = String(req.telegramUser.id);

    const channels = db.prepare(`
      SELECT chat_id, title, username, member_count
      FROM connected_chats
      WHERE telegram_id = ?
      AND chat_type = 'channel'
    `).all(id).map(channel => ({
      ...channel,
      eligible: Number(channel.member_count || 0) >= 500
    }));

    const ads = db.prepare(`
      SELECT id, title, message, url, created_at
      FROM ads
      WHERE status = 'APPROVED'
      ORDER BY id DESC
    `).all();

    const acceptedAds = db.prepare(`
      SELECT ca.*, a.title, a.message, a.url
      FROM channel_ads ca
      LEFT JOIN ads a ON a.id = ca.ad_id
      WHERE ca.telegram_id = ?
      ORDER BY ca.id DESC
    `).all(id);

    res.json({
      success: true,
      ads,
      channels,
      acceptedAds
    });

  } catch (error) {
    console.error("Ads:", error.message);

    res.status(500).json({
      success: false,
      message: "Ads data မရရှိပါ။"
    });
  }
});

/* =====================================================
   ACCEPT AD
===================================================== */

app.post("/api/ads/accept", authenticate, async (req, res) => {
  const telegramId = String(req.telegramUser.id);
  const adId = Number(req.body.adId);
  const channelId = String(req.body.channelId || "");

  if (!Number.isSafeInteger(adId) || !channelId) {
    return res.status(400).json({
      success: false,
      message: "Ad သို့မဟုတ် Channel အချက်အလက် မမှန်ပါ။"
    });
  }

  try {
    const channel = db.prepare(`
      SELECT *
      FROM connected_chats
      WHERE chat_id = ?
      AND telegram_id = ?
      AND chat_type = 'channel'
    `).get(channelId, telegramId);

    if (!channel) {
      return res.status(404).json({
        success: false,
        message: "သင့် Channel မဟုတ်ပါ။"
      });
    }

    const ad = db.prepare(`
      SELECT *
      FROM ads
      WHERE id = ?
      AND status = 'APPROVED'
    `).get(adId);

    if (!ad) {
      return res.status(404).json({
        success: false,
        message: "ကြော်ငြာ မရရှိနိုင်တော့ပါ။"
      });
    }

    const memberCount = Number(
      await botApi("getChatMemberCount", {
        chat_id: channelId
      })
    );

    db.prepare(`
      UPDATE connected_chats
      SET member_count = ?
      WHERE chat_id = ?
      AND telegram_id = ?
    `).run(memberCount, channelId, telegramId);

    if (memberCount < 500) {
      return res.status(400).json({
        success: false,
        message:
          `Ads လက်ခံရန် Subscribers 500 လိုအပ်ပါသည်။ လက်ရှိ ${memberCount} ယောက်သာရှိပါသည်။`
      });
    }

    const dailyCount = db.prepare(`
      SELECT COUNT(*) AS total
      FROM channel_ads
      WHERE telegram_id = ?
      AND channel_id = ?
      AND date(posted_at) = date('now')
    `).get(telegramId, channelId).total;

    if (dailyCount >= 3) {
      return res.status(400).json({
        success: false,
        message: "Channel တစ်ခုလျှင် တစ်ရက် Ads 3 ခုသာ လက်ခံနိုင်ပါသည်။"
      });
    }

    const already = db.prepare(`
      SELECT id
      FROM channel_ads
      WHERE ad_id = ?
      AND channel_id = ?
    `).get(adId, channelId);

    if (already) {
      return res.status(409).json({
        success: false,
        message: "ဒီကြော်ငြာကို လက်ခံထားပြီးပါပြီ။"
      });
    }

    const text = [
      `<b>${escapeHtml(ad.title)}</b>`,
      "",
      escapeHtml(ad.message),
      ad.url ? `\n${escapeHtml(ad.url)}` : ""
    ].join("\n");

    const posted = await botApi("sendMessage", {
      chat_id: channelId,
      text,
      parse_mode: "HTML",
      disable_web_page_preview: false
    });

    const expires = new Date(
      Date.now() + 24 * 60 * 60 * 1000
    ).toISOString();

    const result = db.prepare(`
      INSERT INTO channel_ads
      (
        ad_id,
        telegram_id,
        channel_id,
        message_id,
        expires_at
      )
      VALUES (?, ?, ?, ?, ?)
    `).run(
      adId,
      telegramId,
      channelId,
      posted.message_id,
      expires
    );

    db.prepare(`
      INSERT INTO accepted_ads (telegram_id, channel_id)
      VALUES (?, ?)
    `).run(telegramId, channelId);

    db.prepare(`
      INSERT INTO user_logs (telegram_id, log_type)
      VALUES (?, 'AD_ACCEPTED')
    `).run(telegramId);

    res.json({
      success: true,
      message: "ကြော်ငြာကို Channel တွင် တင်ပြီးပါပြီ။",
      acceptedId: result.lastInsertRowid,
      messageId: posted.message_id,
      expiresAt: expires,
      views: 0,
      reward: 0
    });

  } catch (error) {
    console.error("Accept Ad:", error.message);

    res.status(500).json({
      success: false,
      message: error.message || "ကြော်ငြာတင်၍ မရပါ။"
    });
  }
});

/* =====================================================
   WITHDRAWAL
===================================================== */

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
        UPDATE users
        SET balance = balance - ?
        WHERE telegram_id = ?
      `).run(amount, id);

      const result = db.prepare(`
        INSERT INTO withdrawals
        (
          telegram_id,
          amount,
          method,
          account_name,
          account_number
        )
        VALUES (?, ?, ?, ?, ?)
      `).run(
        id,
        amount,
        method,
        accountName,
        accountNumber
      );

      return result.lastInsertRowid;
    })();

  } catch (error) {
    return res.status(400).json({
      success: false,
      message:
        error.message === "INSUFFICIENT_BALANCE"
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
        UPDATE users
        SET balance = balance + ?
        WHERE telegram_id = ?
      `).run(amount, id);

      db.prepare(`
        UPDATE withdrawals
        SET status = 'FAILED'
        WHERE id = ?
      `).run(requestId);
    })();

    res.status(502).json({
      success: false,
      message: "Withdrawal Group သို့ မပို့နိုင်ပါ။ PTS ပြန်အမ်းထားပါသည်။"
    });
  }
});

/* =====================================================
   BOT START
===================================================== */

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

/* =====================================================
   BOT POLLING
===================================================== */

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

/* =====================================================
   HEALTH
===================================================== */

app.get("/", (req, res) => {
  res.send("PREMIUM SERVICES Backend is running.");
});

app.get("/health", (req, res) => {
  res.json({
    status: "online",
    service: "PREMIUM SERVICES",
    database: "connected",
    backup: "enabled"
  });
});

/* =====================================================
   START SERVER
===================================================== */

const server = app.listen(PORT, () => {
  console.log(`PREMIUM SERVICES running on port ${PORT}`);
  console.log(`Database: ${DB_PATH}`);
  console.log(`Backup Group: ${BACKUP_GROUP_ID}`);

  startBackupScheduler();
  startBotPolling();
});

/* =====================================================
   GRACEFUL SHUTDOWN
===================================================== */

let shuttingDown = false;

async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;

  console.log(`${signal} received. Starting shutdown...`);

  if (backupTimer) {
    clearInterval(backupTimer);
  }

  /*
    Render shutdown အချိန် Backup ယူရန် ကြိုးစားမည်။
    Platform က အချိန်မလုံလောက်ပါက မပြီးနိုင်နိုင်သည်။
  */
  try {
    await createDatabaseBackup(`SHUTDOWN ${signal}`);
  } catch (error) {
    console.error("Shutdown backup:", error.message);
  }

  server.close(() => {
    try {
      db.pragma("wal_checkpoint(TRUNCATE)");
      db.close();

      console.log("Database closed.");
      process.exit(0);

    } catch (error) {
      console.error("Database close:", error.message);
      process.exit(1);
    }
  });

  setTimeout(() => {
    console.error("Shutdown timeout.");
    process.exit(1);
  }, 25000).unref();
}

process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
