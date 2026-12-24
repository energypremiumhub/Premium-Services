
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
const WITHDRAW_GROUP_ID =
  process.env.WITHDRAW_GROUP_ID || "-1005706065061";

const USER_LOG_GROUP_ID =
  process.env.USER_LOG_GROUP_ID || "-1005875673443";

const WEBAPP_URL =
  process.env.WEBAPP_URL || "https://premium-services.onrender.com";

const PORT = process.env.PORT || 3000;

/* DATABASE PATH FIX */

const DB_PATH = path.resolve(
  process.env.DB_PATH || path.join(__dirname, "data", "premium.db")
);

fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });

const db = new Database(DB_PATH);
db.pragma("journal_mode = WAL");

console.log("Database connected:", DB_PATH);

if (!BOT_TOKEN) {
  throw new Error("BOT_TOKEN is required in Environment Variables");
}

/* DATABASE TABLES */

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

/* DATABASE MIGRATION */

const userColumns = db
  .prepare("PRAGMA table_info(users)")
  .all()
  .map(column => column.name);

if (!userColumns.includes("bonus_claimed")) {
  db.exec(`
    ALTER TABLE users
    ADD COLUMN bonus_claimed INTEGER NOT NULL DEFAULT 0
  `);
}

/*
  Existing users with 500 or more PTS:
  mark bonus as already claimed.

  Existing users with less than 500 PTS:
  grant the one-time 500 PTS bonus.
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
  return String(value ?? "").replace(/[&<>"']/g, character => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;"
  })[character]);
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

async function sendMessage(chatId, text, extra = {}) {
  return botApi("sendMessage", {
    chat_id: chatId,
    text,
    parse_mode: "HTML",
    ...extra
  });
}

/* USER + WELCOME BONUS */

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

  const claimBonus = db.transaction(() => {
    const result = db.prepare(`
      UPDATE users
      SET balance = balance + 500,
          bonus_claimed = 1
      WHERE telegram_id = ?
        AND bonus_claimed = 0
    `).run(id);

    return result.changes;
  });

  const bonusClaimedNow = claimBonus();

  if (bonusClaimedNow > 0) {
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
      console.error("User log error:", error.message);
    });
  }

  return findUser.get(id);
}

/* TELEGRAM MINI APP AUTHENTICATION */

function verifyTelegramInitData(initData) {
  if (!initData || typeof initData !== "string") {
    return null;
  }

  const params = new URLSearchParams(initData);
  const hash = params.get("hash");

  if (!hash) {
    return null;
  }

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

  if (
    !authDate ||
    Date.now() / 1000 - authDate > 86400 ||
    authDate > Date.now() / 1000 + 60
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
  const initData = req.headers["x-telegram-init-data"];

  const user = verifyTelegramInitData(initData);

  if (!user?.id) {
    return res.status(401).json({
      success: false,
      message:
        "Telegram authentication မအောင်မြင်ပါ။ Bot မှတစ်ဆင့် ပြန်ဝင်ပါ။"
    });
  }

  req.telegramUser = user;
  next();
}

/* DASHBOARD API */

app.get("/api/me", authenticate, (req, res) => {
  try {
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

  } catch (error) {
    console.error("Dashboard API:", error.message);

    res.status(500).json({
      success: false,
      message: "Server Error"
    });
  }
});

/* CHANNEL / GROUP API */

app.get("/api/chats", authenticate, (req, res) => {
  try {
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

  } catch (error) {
    console.error("Chats API:", error.message);

    res.status(500).json({
      success: false,
      message: "Server Error"
    });
  }
});

/* WITHDRAWAL API */

app.post("/api/withdraw", authenticate, async (req, res) => {
  const user = req.telegramUser;
  const id = String(user.id);

  const amount = Number(req.body.amount);
  const method = String(req.body.method || "");
  const accountName = String(
    req.body.accountName || ""
  ).trim();

  const accountNumber = String(
    req.body.accountNumber || ""
  ).trim();

  if (!Number.isSafeInteger(amount) || amount < 500) {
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
        : "Withdrawal ပြုလုပ်၍မရပါ။"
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
      `Request: #${requestId}`,
      `User: <code>${id}</code>`,
      `Amount: ${amount} PTS`
    ].join("\n")).catch(error => {
      console.error("Withdrawal log:", error.message);
    });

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

    console.error(
      "Withdrawal Telegram error:",
      error.message
    );

    res.status(502).json({
      success: false,
      message:
        "Withdrawal Group သို့ မပို့နိုင်ပါ။ PTS ကို ပြန်အမ်းထားပါသည်။"
    });
  }
});

/* BOT START COMMAND */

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
      payload === "connect_channel" ? "channel" : "group";

    db.prepare(`
      INSERT INTO pending_links
      (telegram_id, link_type)
      VALUES (?, ?)
      ON CONFLICT(telegram_id)
      DO UPDATE SET
        link_type = excluded.link_type,
        created_at = CURRENT_TIMESTAMP
    `).run(String(user.id), type);

    const instructions = type === "channel"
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
        [{
          text: "📢 Connect Channel",
          url: "https://t.me/PreServicesBot?start=connect_channel"
        }],
        [{
          text: "👥 Connect Group",
          url: "https://t.me/PreServicesBot?start=connect_group"
        }],
        [{
          text: "🌐 Open PREMIUM SERVICES",
          web_app: {
            url: WEBAPP_URL
          }
        }]
      ]
    }
  });
}

/* AUTO-DETECT BOT ADDED TO CHANNEL / GROUP */

async function handleMyChatMember(update) {
  const change = update.my_chat_member;

  if (!change) return;

  const chat = change.chat;
  const newStatus = change.new_chat_member?.status;
  const actor = change.from;

  if (!actor?.id || !chat?.id) return;

  if (!["administrator", "member"].includes(newStatus)) {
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
    const actorMember = await botApi("getChatMember", {
      chat_id: chat.id,
      user_id: actor.id
    });

    if (
      !["administrator", "creator"].includes(actorMember.status)
    ) {
      await sendMessage(
        actor.id,
        "❌ သင်သည် ဒီ Channel / Group ၏ Admin မဟုတ်ပါ။ Admin အကောင့်ဖြင့် ပြန်ချိတ်ဆက်ပါ။"
      ).catch(() => {});

      return;
    }

    if (newStatus !== "administrator") {
      await sendMessage(
        actor.id,
        "❌ Bot ကို Admin အဖြစ် ထည့်ပေးပါ။"
      ).catch(() => {});

      return;
    }

    const botMember = change.new_chat_member;

    if (isChannel && !botMember.can_post_messages) {
      await sendMessage(
        actor.id,
        "❌ Channel ထဲတွင် Bot ကို Post Messages ခွင့်ပြုပါ။ ပြီးမှ ပြန်စမ်းပါ။"
      ).catch(() => {});

      return;
    }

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
      `👤 User: <code>${actor.id}</code>`,
      `📌 Type: ${label}`,
      `📢 Name: ${escapeHtml(chat.title || "")}`,
      `🆔 Chat ID: <code>${chat.id}</code>`
    ].join("\n")).catch(error => {
      console.error("Connection log:", error.message);
    });

  } catch (error) {
    console.error("Chat connect error:", error.message);

    await sendMessage(
      actor.id,
      "ချိတ်ဆက်မှု စစ်ဆေးရာမှာ Error ဖြစ်နေပါတယ်။ Bot Admin Permission ကို ပြန်စစ်ပါ။"
    ).catch(() => {});
  }
}

/* TELEGRAM LONG POLLING */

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
    console.error("Delete webhook:", error.message);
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
            console.error("Start handler:", error.message);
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
      console.error("Bot polling error:", error.message);
      await delay(5000);
    }
  }
}

/* HEALTH CHECK */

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

/* START SERVER */

app.listen(PORT, () => {
  console.log(`PREMIUM SERVICES running on port ${PORT}`);
  startBotPolling();
});
