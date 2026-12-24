require("dotenv").config();

const express = require("express");
const crypto = require("crypto");
const Database = require("better-sqlite3");

const app = express();
const db = new Database("premium.db");

app.use(express.json());

const BOT_TOKEN = process.env.BOT_TOKEN;
const WITHDRAW_GROUP_ID = process.env.WITHDRAW_GROUP_ID;
const PORT = process.env.PORT || 3000;

if (!BOT_TOKEN || !WITHDRAW_GROUP_ID) {
  throw new Error("BOT_TOKEN and WITHDRAW_GROUP_ID are required");
}

db.exec(`
CREATE TABLE IF NOT EXISTS users (
  telegram_id TEXT PRIMARY KEY,
  name TEXT,
  balance INTEGER NOT NULL DEFAULT 500,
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
`);

const findUser = db.prepare(
  "SELECT * FROM users WHERE telegram_id = ?"
);

const createUser = db.prepare(`
  INSERT OR IGNORE INTO users (telegram_id, name, balance)
  VALUES (?, ?, 500)
`);

function verifyTelegramInitData(initData) {
  if (!initData || !BOT_TOKEN) return null;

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

  const a = Buffer.from(hash, "hex");
  const b = Buffer.from(calculatedHash, "hex");

  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return null;
  }

  const authDate = Number(params.get("auth_date"));

  if (!authDate || Date.now() / 1000 - authDate > 86400) {
    return null;
  }

  try {
    return JSON.parse(params.get("user"));
  } catch {
    return null;
  }
}

async function telegramSendMessage(chatId, text) {
  const response = await fetch(
    `https://api.telegram.org/bot${BOT_TOKEN}/sendMessage`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        chat_id: chatId,
        text,
        parse_mode: "HTML"
      })
    }
  );

  const result = await response.json();

  if (!result.ok) {
    throw new Error(result.description || "Telegram send failed");
  }

  return result.result;
}

function authenticate(req, res, next) {
  const initData = req.headers["x-telegram-init-data"];
  const user = verifyTelegramInitData(initData);

  if (!user?.id) {
    return res.status(401).json({
      success: false,
      message: "Telegram authentication မအောင်မြင်ပါ။"
    });
  }

  req.telegramUser = user;
  next();
}

app.get("/api/me", authenticate, (req, res) => {
  const user = req.telegramUser;

  createUser.run(
    String(user.id),
    user.first_name || "Telegram User"
  );

  const account = findUser.get(String(user.id));

  res.json({
    success: true,
    balance: account.balance,
    unit: "PTS"
  });
});

app.post("/api/withdraw", authenticate, async (req, res) => {
  const user = req.telegramUser;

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

  createUser.run(
    String(user.id),
    user.first_name || "Telegram User"
  );

  const account = findUser.get(String(user.id));

  if (amount > account.balance) {
    return res.status(400).json({
      success: false,
      message: "Wallet လက်ကျန် PTS မလုံလောက်ပါ။"
    });
  }

  const reserve = db.transaction(() => {
    const current = findUser.get(String(user.id));

    if (!current || current.balance < amount) {
      throw new Error("INSUFFICIENT_BALANCE");
    }

    db.prepare(
      "UPDATE users SET balance = balance - ? WHERE telegram_id = ?"
    ).run(amount, String(user.id));

    const result = db.prepare(`
      INSERT INTO withdrawals
      (telegram_id, amount, method, account_name, account_number)
      VALUES (?, ?, ?, ?, ?)
    `).run(
      String(user.id),
      amount,
      method,
      accountName,
      accountNumber
    );

    return result.lastInsertRowid;
  });

  let requestId;

  try {
    requestId = reserve();
  } catch {
    return res.status(400).json({
      success: false,
      message: "Wallet လက်ကျန် မလုံလောက်ပါ။"
    });
  }

  const message = [
    "💰 <b>NEW WITHDRAWAL REQUEST</b>",
    "",
    `🆔 Request ID: <b>#${requestId}</b>`,
    `👤 Name: ${escapeHtml(user.first_name || "")}`,
    `🆔 Telegram ID: <code>${user.id}</code>`,
    `💵 Amount: <b>${amount.toLocaleString()} PTS</b>`,
    `💳 Method: <b>${escapeHtml(method)}</b>`,
    `👤 Account Name: ${escapeHtml(accountName)}`,
    `📱 Account Number: <code>${escapeHtml(accountNumber)}</code>`,
    "",
    "⏳ Status: PENDING",
    "",
    "စစ်ဆေးပြီး လူကိုယ်တိုင် ငွေလွှဲပေးပါ။"
  ].join("\n");

  try {
    await telegramSendMessage(WITHDRAW_GROUP_ID, message);

    res.json({
      success: true,
      requestId,
      balance: findUser.get(String(user.id)).balance,
      message: "Withdrawal Request ကို ပို့ပြီးပါပြီ။"
    });
  } catch (error) {
    db.transaction(() => {
      db.prepare(
        "UPDATE users SET balance = balance + ? WHERE telegram_id = ?"
      ).run(amount, String(user.id));

      db.prepare(
        "UPDATE withdrawals SET status = 'FAILED' WHERE id = ?"
      ).run(requestId);
    })();

    console.error("Telegram error:", error.message);

    res.status(502).json({
      success: false,
      message: "Telegram Group သို့ မပို့နိုင်ပါ။ PTS ကို ပြန်အမ်းထားပါသည်။"
    });
  }
});

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, char => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;"
  })[char]);
}

app.get("/", (req, res) => {
  res.send("PREMIUM SERVICES Backend is running.");
});

app.listen(PORT, () => {
  console.log(`PREMIUM SERVICES running on port ${PORT}`);
});
