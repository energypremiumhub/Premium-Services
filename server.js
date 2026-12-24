
require("dotenv").config();

const express = require("express");
const crypto = require("crypto");
const path = require("path");
const fs = require("fs");
const Database = require("better-sqlite3");

const app = express();

app.use(express.json({ limit: "100kb" }));

/* ==============================
   CONFIGURATION
============================== */

const BOT_TOKEN = process.env.BOT_TOKEN;

const WITHDRAW_GROUP_ID =
  process.env.WITHDRAW_GROUP_ID || "-1005706065061";

const USER_LOG_GROUP_ID =
  process.env.USER_LOG_GROUP_ID || "-1005875673443";

const WEBAPP_URL =
  process.env.WEBAPP_URL || "https://premium-services.onrender.com";

const PORT = process.env.PORT || 3000;

if (!BOT_TOKEN) {
  throw new Error("BOT_TOKEN is required in Environment Variables");
}

/* ==============================
   DATABASE SETUP
============================== */

// Database path ကို အပြည့်အစုံသတ်မှတ်မယ်
const DB_PATH = path.resolve(
  process.env.DB_PATH || path.join(__dirname, "data", "premium.db")
);

// Database ရဲ့ Parent Folder မရှိရင် အလိုအလျောက်တည်ဆောက်မယ်
fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });

console.log("Database location:", DB_PATH);

const db = new Database(DB_PATH);

db.pragma("journal_mode = WAL");
db.pragma("foreign_keys = ON");

/* ==============================
   DATABASE TABLES
============================== */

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

CREATE TABLE IF NOT EXISTS pending_links (
  telegram_id TEXT PRIMARY KEY,
  link_type TEXT NOT NULL,
  created_at TEXT DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS user_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  telegram_id TEXT NOT NULL,
  log_type TEXT NOT NULL,
  created_at TEXT DEFAULT CURRENT_TIMESTAMP
);
`);

/* ==============================
   DATABASE MIGRATION
============================== */

const userColumns = db
  .prepare("PRAGMA table_info(users)")
  .all()
  .map(column => column.name);

if (!userColumns.includes("bonus_claimed")) {
  db.exec(`
    ALTER TABLE users
    ADD COLUMN bonus_claimed INTEGER NOT NULL DEFAULT 0
  `);

  // ရှိပြီးသားအသုံးပြုသူများကို Bonus ထပ်မပေးရန်
  db.exec(`
    UPDATE users SET bonus_claimed = 1
  `);
}

const findUser = db.prepare(
  "SELECT * FROM users WHERE telegram_id = ?"
);

/* ==============================
   HELPER FUNCTIONS
============================== */

function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, character => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;"
  })[character]);
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

/* ==============================
   TELEGRAM BOT API
============================== */

async function botApi(method, body = {}) {
  const response = await fetch(
    `https://api.telegram.org/bot${BOT_TOKEN}/${method}`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json"
      },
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

async function sendMessage(chatId, message, extra = {}) {
  return botApi("sendMessage", {
    chat_id: chatId,
    text: message,
    parse_mode: "HTML",
    ...extra
  });
}

/* ==============================
   USER MANAGEMENT + 500 PTS BONUS
============================== */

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
    UPDATE users
    SET name = ?
    WHERE telegram_id = ?
  `).run(name, id);

  const account = findUser.get(id);

  if (account.bonus_claimed === 0) {
    const credited = db.transaction(() => {
      const result = db.prepare(`
        UPDATE users
        SET balance = balance + 500,
            bonus_claimed = 1
        WHERE telegram_id = ?
          AND bonus_claimed = 0
      `).run(id);

      return result.changes > 0;
    })();

    if (credited) {
      db.prepare(`
        INSERT INTO user_logs
        (telegram_id, log_type)
        VALUES (?, 'WELCOME_BONUS')
      `).run(id);

      sendMessage(USER_LOG_GROUP_ID, [
        "🎁 <b>WELCOME BONUS CREDITED</b>",
        "",
        `👤 ${escapeHtml(name)}`,
        `🆔 <code>${id}</code>`,
        "💰 Bonus: <b>500 PTS</b>"
      ].join("\n")).catch(error => {
        console.error("Welcome bonus log:", error.message);
      });
    }
  }

  return findUser.get(id);
}

/* ==============================
   TELEGRAM MINI APP AUTHENTICATION
============================== */

function verifyTelegramInitData(initData) {
  if (!initData || typeof initData !== "string") {
    return null;
  }

  const params = new URLSearchParams(initData);
  const hash = params.get("hash");

  if (!hash) return null;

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

  const received = Buffer.from(hash, "hex");
  const calculated = Buffer.from(calculatedHash, "hex");

  if (
    received.length !== calculated.length ||
    !crypto.timingSafeEqual(received, calculated)
  ) {
    return null;
  }

  const authDate = Number(params.get("auth_date"));

  const currentTime = Math.floor(Date.now() / 1000);

  if (
    !authDate ||
    authDate > currentTime + 60 ||
    currentTime - authDate > 86400
  ) {
    return null;
  }

  try {
    const user = JSON.parse(params.get("user"));

    if (!user?.id) return null;

    return user;
  } catch {
    return null;
  }
}

function authenticate(req, res, next) {
  const initData = req.headers["x-telegram-init-data"];

  const user = verifyTelegramInitData(initData);

  if (!user?.id) {
    return res.status(401).json({
      success: false,
      message: "Telegram authentication မအောင်မြင်ပါ။ Bot မှတစ်ဆင့် ပြန်ဝင်ပါ။"
    });
  }

  req.telegramUser = user;

  next();
}

/* ==============================
   DASHBOARD API
============================== */

app.get("/api/me", authenticate, (req, res) => {
  const account = ensureUser(req.telegramUser);

  const id = String(req.telegramUser.id);

  const channels = db.prepare(`
    SELECT *
    FROM connected_chats
    WHERE telegram_id = ?
      AND chat_type = 'channel'
    ORDER BY id DESC
  `).all(id);

  const groups = db.prepare(`
    SELECT *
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
});

/* ==============================
   CONNECTED CHATS API
============================== */

app.get("/api/chats", authenticate, (req, res) => {
  const id = String(req.telegramUser.id);

  const chats = db.prepare(`
    SELECT
      chat_id,
      title,
      username,
      chat_type,
      connected_at
    FROM connected_chats
    WHERE telegram_id = ?
    ORDER BY id DESC
  `).all(id);

  res.json({
    success: true,
    chats
  });
});

/* ==============================
   WITHDRAWAL API
============================== */

app.post("/api/withdraw", authenticate, async (req, res) => {
  const user = req.telegramUser;
  const id = String(user.id);

  const amount = Number(req.body.amount);

  const method = String(
    req.body.method || ""
  );

  const accountName = String(
    req.body.accountName || ""
  ).trim();

  const accountNumber = String(
    req.body.accountNumber || ""
  ).trim();

  if (
    !Number.isSafeInteger(amount) ||
    amount < 500
  ) {
    return res.status(400).json({
      success: false,
      message: "အနည်းဆုံး 500 PTS ထုတ်ယူနိုင်ပါသည်။"
    });
  }

  if (!["KPay", "WavePay"].includes(method)) {
    return res.status(400).json({
      success: false,
      message: "ငွေလက်ခံနည်းလမ်း မှားယွင်းနေပါသည်။"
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
      message: error.message === "INSUFFICIENT_BALANCE"
        ? "Wallet လက်ကျန် PTS မလုံလောက်ပါ။"
        : "Withdrawal Request ပြုလုပ်၍ မရပါ။"
    });
  }

  const message = [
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
  ].join("\n");

  try {
    await sendMessage(WITHDRAW_GROUP_ID, message);

    sendMessage(USER_LOG_GROUP_ID, [
      "📤 <b>WITHDRAWAL REQUEST CREATED</b>",
      "",
      `Request: #${requestId}`,
      `User: <code>${id}</code>`,
      `Amount: ${amount} PTS`
    ].join("\n")).catch(error => {
      console.error("Withdrawal log:", error.message);
    });

    return res.json({
      success: true,
      requestId,
      balance: findUser.get(id).balance,
      message: "Withdrawal Request ပို့ပြီးပါပြီ။"
    });

  } catch (error) {
    console.error(
      "Withdrawal Telegram error:",
      error.message
    );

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

    return res.status(502).json({
      success: false,
      message: "Withdrawal Group သို့ မပို့နိုင်ပါ။ PTS ကို ပြန်အမ်းထားပါသည်။"
    });
  }
});

/* ==============================
   BOT START COMMAND
============================== */

async function handleStart(message) {
  const user = message.from;

  const text = message.text || "";

  const payload = text.split(" ")[1] || "";

  ensureUser(user);

  if (
    payload === "connect_channel" ||
    payload === "connect_group"
  ) {
    const type =
      payload === "connect_channel"
        ? "channel"
        : "group";

    db.prepare(`
      INSERT INTO pending_links
      (telegram_id, link_type)
      VALUES (?, ?)
      ON CONFLICT(telegram_id)
      DO UPDATE SET
        link_type = excluded.link_type,
        created_at = CURRENT_TIMESTAMP
    `).run(String(user.id), type);

    const instructions =
      type === "channel"
        ? "📢 သင့် Channel ထဲသို့ Bot ကို Admin ထည့်ပါ။ Post Messages ခွင့်ပြုထားပါ။"
        : "👥 သင့် Group ထဲသို့ Bot ကို Admin ထည့်ပါ။";

    await sendMessage(user.id, [
      `🔗 <b>Connect ${type === "channel" ? "Channel" : "Group"}</b>`,
      "",
      instructions,
      "",
      "Bot ကို Admin ထည့်ပြီးသည်နှင့် ချိတ်ဆက်မှုကို အလိုအလျောက် စစ်ဆေးပေးပါမည်။",
      "",
      "⚠️ Bot ကို Admin ထည့်သူသည် အဆိုပါ Channel / Group ၏ Admin ဖြစ်ရပါမည်။"
    ].join("\n"));

    return;
  }

  await sendMessage(user.id, [
    "👋 <b>PREMIUM SERVICES မှ ကြိုဆိုပါတယ်။</b>",
    "",
    "🎁 Welcome Bonus: <b>500 PTS</b>",
    "💰 သင့် Wallet ကို Website မှာ ကြည့်နိုင်ပါတယ်။",
    "",
    "အောက်ပါ ခလုတ်များမှ Channel / Group ချိတ်ဆက်နိုင်ပါတယ်။"
  ].join("\n"), {
    reply_markup: {
      inline_keyboard: [
        [
          {
            text: "📢 Connect Channel",
            url: "https://t.me/PreServicesBot?start=connect_channel"
          }
        ],
        [
          {
            text: "👥 Connect Group",
            url: "https://t.me/PreServicesBot?start=connect_group"
          }
        ],
        [
          {
            text: "🌐 Open PREMIUM SERVICES",
            web_app: {
              url: WEBAPP_URL
            }
          }
        ]
      ]
    }
  });
}

/* ==============================
   AUTO CHANNEL / GROUP CONNECTION
============================== */

async function handleMyChatMember(update) {
  const change = update.my_chat_member;

  if (!change) return;

  const chat = change.chat;

  const newMember = change.new_chat_member;

  const newStatus = newMember?.status;

  const actor = change.from;

  if (!actor?.id || !chat?.id) return;

  if (newStatus !== "administrator") {
    return;
  }

  const pending = db.prepare(`
    SELECT *
    FROM pending_links
    WHERE telegram_id = ?
  `).get(String(actor.id));

  if (!pending) {
    await sendMessage(
      actor.id,
      "Bot ကို ထည့်ပေးတာ ကျေးဇူးတင်ပါတယ်။ Website မှာ Connect Channel / Connect Group ကို အရင်နှိပ်ပြီး ပြန်ချိတ်ဆက်ပေးပါ။"
    ).catch(() => {});

    return;
  }

  const chatType = chat.type;

  const isChannel = chatType === "channel";

  const isGroup =
    chatType === "group" ||
    chatType === "supergroup";

  if (pending.link_type === "channel" && !isChannel) {
    return;
  }

  if (pending.link_type === "group" && !isGroup) {
    return;
  }

  try {
    // Bot ကိုထည့်သူက Chat Admin ဖြစ်ကြောင်းစစ်မယ်
    const actorMember = await botApi("getChatMember", {
      chat_id: chat.id,
      user_id: actor.id
    });

    if (
      !["administrator", "creator"].includes(
        actorMember.status
      )
    ) {
      await sendMessage(
        actor.id,
        "❌ သင်သည် ဒီ Channel / Group ၏ Admin မဟုတ်ပါ။ Admin အကောင့်ဖြင့် ပြန်ချိတ်ဆက်ပါ။"
      ).catch(() => {});

      return;
    }

    // Bot ကိုယ်တိုင် Admin ဖြစ်ကြောင်းစစ်မယ်
    if (newMember.status !== "administrator") {
      await sendMessage(
        actor.id,
        "❌ Bot ကို Admin အဖြစ် ထည့်ပေးပါ။"
      ).catch(() => {});

      return;
    }

    // Channel အတွက် Post Messages ခွင့်ပြုချက်စစ်မယ်
    if (isChannel && !newMember.can_post_messages) {
      await sendMessage(
        actor.id,
        "❌ Channel ထဲတွင် Bot ကို Post Messages ခွင့်ပြုပါ။"
      ).catch(() => {});

      return;
    }

    // Connection သိမ်းမယ်
    db.prepare(`
      INSERT INTO connected_chats
      (
        telegram_id,
        chat_id,
        title,
        username,
        chat_type
      )
      VALUES (?, ?, ?, ?, ?)

      ON CONFLICT(chat_id)
      DO UPDATE SET
        telegram_id = excluded.telegram_id,
        title = excluded.title,
        username = excluded.username,
        chat_type = excluded.chat_type
    `).run(
      String(actor.id),
      String(chat.id),
      chat.title || "Telegram Chat",
      chat.username || null,
      chatType
    );

    db.prepare(`
      DELETE FROM pending_links
      WHERE telegram_id = ?
    `).run(String(actor.id));

    const label = isChannel ? "Channel" : "Group";

    await sendMessage(actor.id, [
      "✅ <b>ချိတ်ဆက်မှု အောင်မြင်ပါပြီ။</b>",
      "",
      `${isChannel ? "📢" : "👥"} ${label}: <b>${escapeHtml(chat.title || "")}</b>`,
      `🆔 Chat ID: <code>${chat.id}</code>`,
      "",
      "Website ရဲ့ My Channel / My Group မှာ ပြသပေးပါမယ်။"
    ].join("\n"));

    sendMessage(USER_LOG_GROUP_ID, [
      "🔗 <b>NEW TELEGRAM CONNECTION</b>",
      "",
      `👤 User: <code>${actor.id}</code>`,
      `📌 Type: ${label}`,
      `📢 Name: ${escapeHtml(chat.title || "")}`,
      `🆔 Chat ID: <code>${chat.id}</code>`
    ].join("\n")).catch(error => {
      console.error("Connection log:", error.message);
    });

  } catch (error) {
    console.error(
      "Chat connect error:",
      error.message
    );

    await sendMessage(
      actor.id,
      "ချိတ်ဆက်မှု စစ်ဆေးရာမှာ Error ဖြစ်နေပါတယ်။ Bot Admin Permission ကို ပြန်စစ်ပါ။"
    ).catch(() => {});
  }
}

/* ==============================
   TELEGRAM LONG POLLING
============================== */

let polling = false;

async function startBotPolling() {
  if (polling) return;

  polling = true;

  try {
    await botApi("deleteWebhook", {
      drop_pending_updates: false
    });

    console.log("Telegram polling started");

  } catch (error) {
    console.error(
      "Delete webhook:",
      error.message
    );
  }

  let offset = 0;

  while (true) {
    try {
      const updates = await botApi("getUpdates", {
        offset,
        timeout: 25,
        allowed_updates: [
          "message",
          "my_chat_member"
        ]
      });

      for (const update of updates) {
        offset = update.update_id + 1;

        if (update.message?.text?.startsWith("/start")) {
          handleStart(update.message).catch(error => {
            console.error(
              "Start handler:",
              error.message
            );
          });
        }

        if (update.my_chat_member) {
          handleMyChatMember(update).catch(error => {
            console.error(
              "Chat member handler:",
              error.message
            );
          });
        }
      }

    } catch (error) {
      console.error(
        "Bot polling error:",
        error.message
      );

      await sleep(5000);
    }
  }
}

/* ==============================
   HEALTH CHECK
============================== */

app.get("/", (req, res) => {
  res.send("PREMIUM SERVICES Backend is running.");
});

app.get("/health", (req, res) => {
  res.json({
    status: "online",
    service: "PREMIUM SERVICES",
    database: "connected",
    bot: polling ? "starting" : "starting"
  });
});

/* ==============================
   START SERVER
============================== */

app.listen(PORT, () => {
  console.log(
    `PREMIUM SERVICES running on port ${PORT}`
  );

  console.log(
    `Database connected: ${DB_PATH}`
  );

  startBotPolling();
});
