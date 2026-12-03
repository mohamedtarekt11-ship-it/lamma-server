// «اللمة» — standalone game server (Node.js built-ins only).
// Implements the same action API as the Muse artifact version:
//   POST /actions  { "action": "...", "args": {...} }
//   -> { "data": ... }  on success
//   -> { "error": "..." } on failure
// Static game client is served from ./public.
// Run:  node server.mjs        (PORT env, default 3000; DB_PATH env optional)

import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { existsSync, statSync } from "node:fs";
import { extname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash, randomBytes } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import {
  BADGES,
  COIN_PER_CORRECT,
  DAILY_GEMS,
  DAILY_REWARD,
  SKINS,
  STICKER_PACKS,
  WELCOME_COINS,
  WELCOME_GEMS,
  WINNER_BONUS,
  WINNER_GEMS,
  drawQuestions,
  poolSize,
} from "./questions.mjs";

const HERE = fileURLToPath(new URL(".", import.meta.url));
const PUBLIC_DIR = join(HERE, "public");
const PORT = Number(process.env.PORT || 3000);
const DB_PATH = process.env.DB_PATH || join(HERE, "lamma.db");

const QUESTION_MS = 20000;
const REVEAL_MS = 1800; // انتقال سريع بين الأسئلة (كان 4000 — بطيء)
const BASE_POINTS = { 1: 100, 2: 150, 3: 200, 4: 300 };
const CATEGORIES = ["football", "movies", "actors", "general", "flags", "capitals", "food", "celebs", "players", "cartoon", "games", "memes"];

// ============ متجر الاشتراكات والحزم (VIP Store) ============
// كل الأسعار والحدود في مكان واحد — عدّل هنا بس.
const PLANS = {
  free: {
    id: "free", name: "المجاني", priceEGP: 0, days: 0,
    customRoomsPerDay: 0, customQuestionsPerRoom: 0, maxPlayersCustom: 6,
    privateRoom: false, customRoomName: false, coverImage: false, questionTimeOptions: [20000],
    monthlyCoins: 0, monthlyGems: 0,
  },
  vip: {
    id: "vip", name: "VIP", priceEGP: 30, days: 30,
    customRoomsPerDay: 3, customQuestionsPerRoom: 20, maxPlayersCustom: 6,
    privateRoom: true, customRoomName: false, coverImage: false, questionTimeOptions: [10000, 15000, 20000, 30000],
    monthlyCoins: 500, monthlyGems: 0,
  },
  vipplus: {
    id: "vipplus", name: "VIP+", priceEGP: 75, days: 30,
    customRoomsPerDay: 10, customQuestionsPerRoom: 40, maxPlayersCustom: 8,
    privateRoom: true, customRoomName: true, coverImage: true, questionTimeOptions: [5000, 10000, 15000, 20000, 30000, 45000],
    monthlyCoins: 1500, monthlyGems: 10,
  },
  royal: {
    id: "royal", name: "الملكي Royal", priceEGP: 150, days: 30,
    customRoomsPerDay: 999, customQuestionsPerRoom: 60, maxPlayersCustom: 10,
    privateRoom: true, customRoomName: true, coverImage: true, questionTimeOptions: [5000, 10000, 15000, 20000, 30000, 45000, 60000],
    monthlyCoins: 4000, monthlyGems: 30,
  },
};
const PLAN_ORDER = ["free", "vip", "vipplus", "royal"];
const COIN_PACKS = [
  { id: "coins_s", name: "حزمة عملات صغيرة", amount: 500, priceEGP: 10, best: false },
  { id: "coins_m", name: "حزمة عملات متوسطة", amount: 1500, priceEGP: 25, best: false },
  { id: "coins_l", name: "حزمة عملات كبيرة", amount: 4000, priceEGP: 50, best: true },
  { id: "coins_xl", name: "حزمة عملات عملاقة", amount: 10000, priceEGP: 100, best: false },
];
const GEM_PACKS = [
  { id: "gems_s", name: "حزمة جواهر صغيرة", amount: 20, priceEGP: 15, best: false },
  { id: "gems_m", name: "حزمة جواهر متوسطة", amount: 60, priceEGP: 40, best: false },
  { id: "gems_l", name: "حزمة جواهر كبيرة", amount: 150, priceEGP: 90, best: true },
  { id: "gems_xl", name: "حزمة جواهر عملاقة", amount: 400, priceEGP: 200, best: false },
];
// طرق الدفع المصرية — الواجهة جاهزة، والربط الحقيقي محتاج حساب بوابة دفع (Paymob/Fawry/Kashier)
const PAYMENT_METHODS = [
  { id: "vodafone_cash", name: "فودافون كاش" },
  { id: "orange_cash", name: "أورانج كاش" },
  { id: "etisalat_cash", name: "اتصالات كاش" },
  { id: "we_pay", name: "WE Pay" },
  { id: "visa", name: "فيزا / ماستركارد" },
  { id: "fawry", name: "فوري" },
  { id: "instapay", name: "إنستاباي" },
];
// وضع الدفع: "demo" = تجريبي (مفيش خصم حقيقي) لحد ما يتركب حساب بوابة دفع حقيقي
const PAYMENT_MODE = process.env.PAYMENT_MODE || "demo";
// ============ الدفع بالكاش + أكواد التفعيل ============
// رقم الكاش بتاع صاحب اللعبة — بيتبعت للتطبيق من السيرفر (getStore) ومش مكتوب في الـ APK.
// ممكن يتغيّر من متغيرات البيئة (CASH_NUMBER / CASH_NAME).
const CASH_NUMBER = process.env.CASH_NUMBER || "01272992365";
const CASH_NAME = process.env.CASH_NAME || "FURY";
// لوحة التحكم لصاحب اللعبة بس — الدخول بحساب جوجل بتاعه فقط (ADMIN_GOOGLE_EMAIL من البيئة)
// أو بكلمة سر من البيئة (ADMIN_PASSWORD). مفيش أي قيمة افتراضية: لو المتغير مش محطوط، الطريقة دي مقفولة.
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || "";
const ADMIN_GOOGLE_EMAIL = (process.env.ADMIN_GOOGLE_EMAIL || "").trim().toLowerCase();
const ADMIN_GOOGLE_CLIENT_ID = process.env.GOOGLE_CLIENT_ID || "";
const ADMIN_GOOGLE_ENABLED = Boolean(ADMIN_GOOGLE_EMAIL && ADMIN_GOOGLE_CLIENT_ID);
// ============ Paymob (بوابة دفع — تفعيل تلقائي فوري) ============
// فاضية = البوابة مقفولة والدفع بالكاش + موافقة الأدمن هو الطريق.
// املأ المفاتيح دي من لوحة Paymob (Developers) عشان التفعيل يبقى تلقائي أول ما اللاعب يدفع.
const PAYMOB = {
  apiKey: process.env.PAYMOB_API_KEY || "",
  hmacSecret: process.env.PAYMOB_HMAC_SECRET || "",
  iframeId: process.env.PAYMOB_IFRAME_ID || "",
  integrationCard: process.env.PAYMOB_INTEGRATION_ID_CARD || "",
  integrationWallet: process.env.PAYMOB_INTEGRATION_ID_WALLET || "",
  integrationFawry: process.env.PAYMOB_INTEGRATION_ID_FAWRY || "",
};
const PAYMOB_ENABLED = Boolean(
  PAYMOB.apiKey && (PAYMOB.integrationCard || PAYMOB.integrationWallet || PAYMOB.integrationFawry),
);
const PAYMOB_BASE = "https://accept.paymob.com/api";
// تسجيل الدخول الاجتماعي — محتاج تطبيقات مطوّر من صاحب اللعبة (Google/Facebook/Apple)
const SOCIAL_CONFIG = {
  google: { clientId: process.env.GOOGLE_CLIENT_ID || "" },
  facebook: { appId: process.env.FACEBOOK_APP_ID || "" },
  apple: { clientId: process.env.APPLE_CLIENT_ID || "" },
};
const SOCIAL_NAMES = { google: "جوجل", facebook: "فيسبوك", apple: "آبل" };

// ---------- database ----------
const db = new DatabaseSync(DB_PATH);
db.exec(`
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  username TEXT NOT NULL UNIQUE,
  display_name TEXT NOT NULL DEFAULT '',
  pass_hash TEXT NOT NULL,
  salt TEXT NOT NULL,
  coins INTEGER NOT NULL DEFAULT 0,
  gems INTEGER NOT NULL DEFAULT 0,
  equipped_skin TEXT NOT NULL DEFAULT 'rookie',
  equipped_badge TEXT NOT NULL DEFAULT '',
  last_daily TEXT NOT NULL DEFAULT '',
  games_played INTEGER NOT NULL DEFAULT 0,
  wins INTEGER NOT NULL DEFAULT 0,
  total_correct INTEGER NOT NULL DEFAULT 0,
  total_points INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS sessions (
  token TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL,
  created_at INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS rooms (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  code TEXT NOT NULL UNIQUE,
  mode TEXT NOT NULL,
  host_user_id INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'lobby',
  phase TEXT NOT NULL DEFAULT 'question',
  category TEXT NOT NULL DEFAULT 'football',
  difficulty INTEGER NOT NULL DEFAULT 1,
  question_count INTEGER NOT NULL DEFAULT 10,
  questions_json TEXT NOT NULL DEFAULT '[]',
  current_index INTEGER NOT NULL DEFAULT 0,
  question_started_at INTEGER NOT NULL DEFAULT 0,
  reveal_ends_at INTEGER NOT NULL DEFAULT 0,
  stats_applied INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS room_players (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  room_id INTEGER NOT NULL,
  user_id INTEGER,
  name TEXT NOT NULL,
  skin TEXT NOT NULL DEFAULT 'rookie',
  badge TEXT NOT NULL DEFAULT '',
  color_index INTEGER NOT NULL DEFAULT 0,
  score INTEGER NOT NULL DEFAULT 0,
  correct_count INTEGER NOT NULL DEFAULT 0,
  is_host INTEGER NOT NULL DEFAULT 0,
  joined_at INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS room_answers (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  room_id INTEGER NOT NULL,
  player_id INTEGER NOT NULL,
  question_index INTEGER NOT NULL,
  choice_index INTEGER NOT NULL,
  is_correct INTEGER NOT NULL DEFAULT 0,
  points INTEGER NOT NULL DEFAULT 0,
  response_ms INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS user_skins (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  skin_id TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS user_badges (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  badge_id TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS user_stickers (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  pack_id TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS friendships (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  requester_id INTEGER NOT NULL,
  addressee_id INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  created_at INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS room_invites (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  room_id INTEGER NOT NULL,
  code TEXT NOT NULL,
  from_user_id INTEGER NOT NULL,
  to_user_id INTEGER NOT NULL,
  created_at INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS chat_messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  room_id INTEGER NOT NULL,
  player_id INTEGER NOT NULL,
  player_name TEXT NOT NULL,
  player_badge TEXT NOT NULL DEFAULT '',
  kind TEXT NOT NULL DEFAULT 'text',
  body TEXT NOT NULL,
  created_at INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS subscriptions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  plan_id TEXT NOT NULL,
  started_at INTEGER NOT NULL DEFAULT 0,
  expires_at INTEGER NOT NULL DEFAULT 0,
  price_egp INTEGER NOT NULL DEFAULT 0,
  method TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'active'
);
CREATE TABLE IF NOT EXISTS purchases (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  kind TEXT NOT NULL,
  item_id TEXT NOT NULL,
  amount INTEGER NOT NULL DEFAULT 0,
  price_egp INTEGER NOT NULL DEFAULT 0,
  method TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'demo_paid',
  created_at INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS usage_counters (
  user_id INTEGER NOT NULL,
  day TEXT NOT NULL,
  custom_rooms_used INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (user_id, day)
);
CREATE TABLE IF NOT EXISTS custom_questions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  room_id INTEGER NOT NULL DEFAULT 0,
  q TEXT NOT NULL,
  options_json TEXT NOT NULL DEFAULT '[]',
  correct INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS activation_codes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  code_hash TEXT NOT NULL UNIQUE,
  code_hint TEXT NOT NULL DEFAULT '',
  kind TEXT NOT NULL,
  item_id TEXT NOT NULL,
  price_egp INTEGER NOT NULL DEFAULT 0,
  used INTEGER NOT NULL DEFAULT 0,
  used_by INTEGER,
  used_at INTEGER NOT NULL DEFAULT 0,
  assigned_user_id INTEGER,
  source TEXT NOT NULL DEFAULT 'admin',
  created_at INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS payment_requests (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  kind TEXT NOT NULL,
  item_id TEXT NOT NULL,
  item_name TEXT NOT NULL DEFAULT '',
  price_egp INTEGER NOT NULL DEFAULT 0,
  sender_number TEXT NOT NULL DEFAULT '',
  amount INTEGER NOT NULL DEFAULT 0,
  screenshot TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'pending',
  reject_reason TEXT NOT NULL DEFAULT '',
  delivered_code TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL DEFAULT 0,
  decided_at INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS gateway_orders (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  kind TEXT NOT NULL,
  item_id TEXT NOT NULL,
  price_egp INTEGER NOT NULL DEFAULT 0,
  paymob_order_id INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'pending',
  created_at INTEGER NOT NULL DEFAULT 0,
  paid_at INTEGER NOT NULL DEFAULT 0
);
`);

// أعمدة جديدة على جداول موجودة (ترقية آمنة لقواعد بيانات قديمة)
function addColumnIfMissing(table, column, ddl) {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all();
  if (!cols.some((c) => c.name === column)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${ddl}`);
  }
}
addColumnIfMissing("users", "name_changed", "name_changed INTEGER NOT NULL DEFAULT 0");
addColumnIfMissing("users", "email", "email TEXT NOT NULL DEFAULT ''");
addColumnIfMissing("users", "auth_provider", "auth_provider TEXT NOT NULL DEFAULT 'email'");
addColumnIfMissing("users", "plan_id", "plan_id TEXT NOT NULL DEFAULT 'free'");
addColumnIfMissing("users", "plan_expires_at", "plan_expires_at INTEGER NOT NULL DEFAULT 0");
addColumnIfMissing("rooms", "is_custom", "is_custom INTEGER NOT NULL DEFAULT 0");
addColumnIfMissing("rooms", "room_name", "room_name TEXT NOT NULL DEFAULT ''");
addColumnIfMissing("rooms", "cover_image", "cover_image TEXT NOT NULL DEFAULT ''");
addColumnIfMissing("rooms", "question_ms", "question_ms INTEGER NOT NULL DEFAULT 20000");
addColumnIfMissing("rooms", "max_players", "max_players INTEGER NOT NULL DEFAULT 6");
addColumnIfMissing("rooms", "is_private", "is_private INTEGER NOT NULL DEFAULT 0");

const q = (sql) => db.prepare(sql);

// ---------- helpers ----------
function sha256(text) {
  return createHash("sha256").update(text, "utf8").digest("hex");
}
function randomHex(bytes) {
  return randomBytes(bytes).toString("hex");
}
function todayStr() {
  return new Date().toISOString().slice(0, 10);
}
function genCode() {
  const alphabet = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
  const arr = randomBytes(6);
  let code = "";
  for (const b of arr) code += alphabet[b % alphabet.length];
  return code;
}

// ---------- الاشتراكات والاستخدام ----------
function planOf(u) {
  const plan = PLANS[u?.plan_id] ?? PLANS.free;
  if (plan.id !== "free" && u.plan_expires_at > 0 && u.plan_expires_at < Date.now()) {
    return PLANS.free; // الاشتراك خلص
  }
  return plan;
}
function planAtLeast(u, planId) {
  return PLAN_ORDER.indexOf(planOf(u).id) >= PLAN_ORDER.indexOf(planId);
}
function usageToday(userId) {
  const row = q("SELECT custom_rooms_used FROM usage_counters WHERE user_id = ? AND day = ?").get(userId, todayStr());
  return row ? row.custom_rooms_used : 0;
}
function bumpCustomRoomUsage(userId) {
  q(
    "INSERT INTO usage_counters (user_id, day, custom_rooms_used) VALUES (?, ?, 1) ON CONFLICT(user_id, day) DO UPDATE SET custom_rooms_used = custom_rooms_used + 1",
  ).run(userId, todayStr());
}
function planOut(u) {
  const plan = planOf(u);
  const used = usageToday(u.id);
  return {
    planId: plan.id,
    planName: plan.name,
    planExpiresAt: plan.id === "free" ? 0 : u.plan_expires_at,
    usage: {
      customRoomsUsed: used,
      customRoomsLimit: plan.customRoomsPerDay,
      customQuestionsPerRoom: plan.customQuestionsPerRoom,
      maxPlayersCustom: plan.maxPlayersCustom,
    },
  };
}
function validPaymentMethod(method) {
  if (!PAYMENT_METHODS.some((m) => m.id === method)) {
    throw new Error("اختار طريقة دفع صح من الطرق المتاحة");
  }
  return method;
}
function recordPurchase(userId, kind, itemId, amount, priceEGP, method, status) {
  q(
    "INSERT INTO purchases (user_id, kind, item_id, amount, price_egp, method, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
  ).run(userId, kind, itemId, amount, priceEGP, method, status || (PAYMENT_MODE === "demo" ? "demo_paid" : "paid"), Date.now());
}

// ---------- تفعيل باقة/حزمة على حساب لاعب (بيستخدم في الكاش والأكواد وPaymob) ----------
function itemInfo(kind, itemId) {
  if (kind === "plan") {
    const plan = PLANS[itemId];
    if (!plan || plan.id === "free") return null;
    return { kind, itemId: plan.id, name: `اشتراك ${plan.name} — ${plan.days} يوم`, priceEGP: plan.priceEGP, plan };
  }
  if (kind === "coins") {
    const pack = COIN_PACKS.find((p) => p.id === itemId);
    if (!pack) return null;
    return { kind, itemId: pack.id, name: pack.name, priceEGP: pack.priceEGP, pack };
  }
  if (kind === "gems") {
    const pack = GEM_PACKS.find((p) => p.id === itemId);
    if (!pack) return null;
    return { kind, itemId: pack.id, name: pack.name, priceEGP: pack.priceEGP, pack };
  }
  return null;
}
function grantItem(userId, kind, itemId, method, status) {
  const info = itemInfo(kind, itemId);
  if (!info) throw new Error("المنتج ده مش موجود");
  const user = q("SELECT * FROM users WHERE id = ?").get(userId);
  if (!user) throw new Error("الحساب مش موجود");
  const now = Date.now();
  if (info.kind === "plan") {
    const plan = info.plan;
    const base = user.plan_expires_at > now && planOf(user).id === plan.id ? user.plan_expires_at : now;
    const expiresAt = base + plan.days * 24 * 60 * 60 * 1000;
    q("UPDATE users SET plan_id = ?, plan_expires_at = ?, coins = ?, gems = ? WHERE id = ?").run(
      plan.id, expiresAt, user.coins + plan.monthlyCoins, user.gems + plan.monthlyGems, user.id,
    );
    q(
      "INSERT INTO subscriptions (user_id, plan_id, started_at, expires_at, price_egp, method, status) VALUES (?, ?, ?, ?, ?, ?, 'active')",
    ).run(user.id, plan.id, now, expiresAt, plan.priceEGP, method);
    recordPurchase(user.id, "plan", plan.id, plan.days, plan.priceEGP, method, status);
  } else if (info.kind === "coins") {
    q("UPDATE users SET coins = ? WHERE id = ?").run(user.coins + info.pack.amount, user.id);
    recordPurchase(user.id, "coins", info.pack.id, info.pack.amount, info.pack.priceEGP, method, status);
  } else {
    q("UPDATE users SET gems = ? WHERE id = ?").run(user.gems + info.pack.amount, user.id);
    recordPurchase(user.id, "gems", info.pack.id, info.pack.amount, info.pack.priceEGP, method, status);
  }
  return q("SELECT * FROM users WHERE id = ?").get(userId);
}

// ---------- أكواد التفعيل ----------
function normalizeCode(code) {
  return String(code || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
}
function codeHash(code) {
  return sha256(`lamma-code:${normalizeCode(code)}`);
}
function genActivationCode(kind, itemId) {
  const info = itemInfo(kind, itemId);
  if (!info) throw new Error("المنتج ده مش موجود");
  const prefix = kind === "plan" ? itemId.toUpperCase().replace("VIPPLUS", "VIP+") : kind.toUpperCase();
  const alphabet = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
  const chunk = () => {
    const arr = randomBytes(4);
    let s = "";
    for (const b of arr) s += alphabet[b % alphabet.length];
    return s;
  };
  for (let tries = 0; tries < 10; tries++) {
    const code = `${prefix}-${chunk()}-${chunk()}`;
    const exists = q("SELECT id FROM activation_codes WHERE code_hash = ?").get(codeHash(code));
    if (!exists) return code;
  }
  throw new Error("حصلت مشكلة في توليد الكود — حاول تاني");
}
function createActivationCode(kind, itemId, source, assignedUserId) {
  const info = itemInfo(kind, itemId);
  if (!info) throw new Error("المنتج ده مش موجود");
  const code = genActivationCode(kind, itemId);
  const norm = normalizeCode(code);
  q(
    "INSERT INTO activation_codes (code_hash, code_hint, kind, item_id, price_egp, assigned_user_id, source, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
  ).run(codeHash(code), `${code.split("-")[0]}-••••-${norm.slice(-4)}`, kind, itemId, info.priceEGP, assignedUserId || null, source || "admin", Date.now());
  return code;
}

function toUserOut(u) {
  return {
    id: u.id,
    username: u.username,
    displayName: u.display_name || u.username,
    coins: u.coins,
    gems: u.gems,
    equippedSkin: u.equipped_skin,
    equippedBadge: u.equipped_badge,
    gamesPlayed: u.games_played,
    wins: u.wins,
    totalCorrect: u.total_correct,
    totalPoints: u.total_points,
    canClaimDaily: u.last_daily !== todayStr(),
    email: u.email || "",
    nameChanged: u.name_changed === 1,
    ...planOut(u),
  };
}

function userByToken(token) {
  if (!token || typeof token !== "string") return null;
  const s = q("SELECT * FROM sessions WHERE token = ?").get(token);
  if (!s) return null;
  return q("SELECT * FROM users WHERE id = ?").get(s.user_id) ?? null;
}
function requireUser(token) {
  const u = userByToken(token);
  if (!u) throw new Error("سجّل دخولك أولًا عشان تكمل");
  return u;
}
function roomByCode(code) {
  const room = q("SELECT * FROM rooms WHERE code = ?").get(
    String(code || "").toUpperCase().trim(),
  );
  if (!room) throw new Error("الغرفة اتقفلت أو مش موجودة — اتأكد من الكود");
  return room;
}
function playersOf(roomId) {
  return q("SELECT * FROM room_players WHERE room_id = ? ORDER BY id ASC").all(roomId);
}
// قفل غرفة ومسحها بكل اللي فيها — مفيش غرف بتفضل معلّقة
function closeRoom(roomId) {
  q("DELETE FROM room_answers WHERE room_id = ?").run(roomId);
  q("DELETE FROM room_players WHERE room_id = ?").run(roomId);
  q("DELETE FROM chat_messages WHERE room_id = ?").run(roomId);
  q("DELETE FROM room_invites WHERE room_id = ?").run(roomId);
  q("DELETE FROM custom_questions WHERE room_id = ?").run(roomId);
  q("DELETE FROM rooms WHERE id = ?").run(roomId);
}
// تنضيف الغرف المهجورة: منتهية من ساعة، أو انتظار من 6 ساعات
function cleanupRooms() {
  const now = Date.now();
  const stale = q(
    "SELECT id FROM rooms WHERE (status = 'finished' AND created_at < ?) OR (status = 'lobby' AND created_at < ?)",
  ).all(now - 60 * 60 * 1000, now - 6 * 60 * 60 * 1000);
  for (const r of stale) closeRoom(r.id);
}

function parseQuestions(room) {
  try {
    const parsed = JSON.parse(room.questions_json);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function applyFinishStats(room) {
  if (room.stats_applied === 1) return;
  q("UPDATE rooms SET stats_applied = 1 WHERE id = ?").run(room.id);
  const players = playersOf(room.id);
  if (players.length === 0) return;
  const topScore = Math.max(...players.map((p) => p.score));
  for (const p of players) {
    if (p.user_id == null) continue;
    const u = q("SELECT * FROM users WHERE id = ?").get(p.user_id);
    if (!u) continue;
    const isWinner = p.score === topScore && p.correct_count > 0;
    const earned = p.correct_count * COIN_PER_CORRECT + (isWinner ? WINNER_BONUS : 0);
    q(
      "UPDATE users SET games_played = ?, wins = ?, total_correct = ?, total_points = ?, coins = ?, gems = ? WHERE id = ?",
    ).run(
      u.games_played + 1,
      u.wins + (isWinner ? 1 : 0),
      u.total_correct + p.correct_count,
      u.total_points + p.score,
      u.coins + earned,
      u.gems + (isWinner ? WINNER_GEMS : 0),
      u.id,
    );
  }
}

function advance(roomIn) {
  let room = roomIn;
  for (let guard = 0; guard < 6 && room.status === "playing"; guard++) {
    const now = Date.now();
    const players = playersOf(room.id);
    const questions = parseQuestions(room);
    if (players.length === 0 || questions.length === 0) break;
    if (room.phase === "question") {
      const answers = q(
        "SELECT * FROM room_answers WHERE room_id = ? AND question_index = ?",
      ).all(room.id, room.current_index);
      const turnPlayer = players[room.current_index % players.length];
      const expected =
        room.mode === "online" ? players.map((p) => p.id) : turnPlayer ? [turnPlayer.id] : [];
      const allAnswered = expected.every((id) => answers.some((a) => a.player_id === id));
      const qMs = room.question_ms || QUESTION_MS;
      const expired = now - room.question_started_at >= qMs + 800;
      if (!allAnswered && !expired) break;
      q("UPDATE rooms SET phase = 'reveal', reveal_ends_at = ? WHERE id = ?").run(
        now + REVEAL_MS,
        room.id,
      );
    } else {
      if (now < room.reveal_ends_at) break;
      if (room.current_index + 1 >= questions.length) {
        q("UPDATE rooms SET status = 'finished' WHERE id = ?").run(room.id);
        const fresh = roomByCode(room.code);
        applyFinishStats(fresh);
      } else {
        q(
          "UPDATE rooms SET current_index = ?, phase = 'question', question_started_at = ? WHERE id = ?",
        ).run(room.current_index + 1, now, room.id);
      }
    }
    room = roomByCode(room.code);
  }
  return room;
}

function resolveMyPlayer(room, token, playerId) {
  const players = playersOf(room.id);
  if (token) {
    const u = userByToken(token);
    if (u) {
      const mine = players.find((p) => p.user_id === u.id);
      if (mine) return mine;
    }
  }
  if (playerId != null && room.mode === "local") {
    return players.find((p) => p.id === playerId) ?? null;
  }
  return null;
}

function buildState(room, me) {
  const players = playersOf(room.id);
  const questions = parseQuestions(room);
  const current = room.status === "playing" ? questions[room.current_index] : undefined;
  let answers = [];
  if (room.status === "playing") {
    const rows = q(
      "SELECT * FROM room_answers WHERE room_id = ? AND question_index = ?",
    ).all(room.id, room.current_index);
    answers = rows.map((r) => ({
      playerId: r.player_id,
      choiceIndex: r.choice_index,
      isCorrect: r.is_correct === 1,
      points: r.points,
    }));
  }
  const chatRows = q(
    "SELECT * FROM chat_messages WHERE room_id = ? ORDER BY id DESC LIMIT 80",
  ).all(room.id);
  const turnPlayer =
    room.mode === "local" && players.length > 0
      ? players[room.current_index % players.length]
      : undefined;
  return {
    code: room.code,
    mode: room.mode,
    status: room.status,
    phase: room.phase,
    category: room.category,
    difficulty: room.difficulty,
    questionCount: room.question_count,
    poolSize: poolSize(room.category),
    currentIndex: room.current_index,
    totalQuestions: questions.length,
    questionStartedAt: room.question_started_at,
    revealEndsAt: room.reveal_ends_at,
    serverNow: Date.now(),
    questionMs: room.question_ms || QUESTION_MS,
    isCustom: room.is_custom === 1,
    roomName: room.room_name || "",
    coverImage: room.cover_image || "",
    maxPlayers: room.max_players || 6,
    isPrivate: room.is_private === 1,
    myPlayerId: me ? me.id : null,
    isHost: me ? me.is_host === 1 : false,
    turnPlayerId: turnPlayer ? turnPlayer.id : null,
    question: current
      ? {
          text: current.q,
          options: current.options,
          image: current.image ?? null,
          pic: current.pic ?? null,
          optionImages: current.optionImages ?? null,
          correctIndex: room.phase === "reveal" ? current.correct : null,
          answers,
        }
      : null,
    players: players.map((p) => ({
      id: p.id,
      name: p.name,
      skin: p.skin,
      badge: p.badge,
      colorIndex: p.color_index,
      score: p.score,
      correctCount: p.correct_count,
      isHost: p.is_host === 1,
      answered: answers.some((a) => a.playerId === p.id),
      isMe: me ? p.id === me.id : false,
    })),
    chat: chatRows.reverse().map((m) => ({
      id: m.id,
      playerId: m.player_id,
      playerName: m.player_name,
      playerBadge: m.player_badge,
      kind: m.kind,
      body: m.body,
      at: m.created_at,
    })),
  };
}

// ---------- validation helpers ----------
function str(v, min, max, err) {
  if (typeof v !== "string") throw new Error(err);
  const s = v.trim();
  if (s.length < min || s.length > max) throw new Error(err);
  return s;
}
function int(v, min, max, err) {
  if (typeof v !== "number" || !Number.isInteger(v) || v < min || v > max) throw new Error(err);
  return v;
}

// ---------- actions ----------
const actions = {
  register(args) {
    const username = str(args.username, 3, 20, "اسم المستخدم لازم يكون من 3 لـ 20 حرف");
    const email = str(args.email, 5, 120, "اكتب بريد إلكتروني صح").toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new Error("اكتب بريد إلكتروني صح");
    const password = typeof args.password === "string" ? args.password : "";
    if (password.length < 4 || password.length > 64) {
      throw new Error("كلمة السر لازم تكون من 4 لـ 64 حرف");
    }
    const existing = q("SELECT id FROM users WHERE username = ?").get(username);
    if (existing) throw new Error("اسم المستخدم ده مستخدم قبل كده — جرّب اسم تاني");
    const emailUsed = q("SELECT id FROM users WHERE email = ? AND email != ''").get(email);
    if (emailUsed) throw new Error("البريد ده مسجل قبل كده — سجّل دخولك بيه");
    const salt = randomHex(8);
    const passHash = sha256(`${salt}:${password}`);
    const info = q(
      "INSERT INTO users (username, display_name, email, pass_hash, salt, coins, gems, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    ).run(username, username, email, passHash, salt, WELCOME_COINS, WELCOME_GEMS, Date.now());
    const user = q("SELECT * FROM users WHERE id = ?").get(Number(info.lastInsertRowid));
    if (!user) throw new Error("حصلت مشكلة في إنشاء الحساب — حاول تاني");
    const token = randomHex(24);
    q("INSERT INTO sessions (token, user_id, created_at) VALUES (?, ?, ?)").run(token, user.id, Date.now());
    q("INSERT INTO user_skins (user_id, skin_id) VALUES (?, 'rookie')").run(user.id);
    return { token, user: toUserOut(user) };
  },

  login(args) {
    const username = str(args.username, 1, 120, "اكتب اسم المستخدم أو البريد");
    const password = typeof args.password === "string" ? args.password : "";
    if (password.length < 1 || password.length > 64) throw new Error("اكتب كلمة السر");
    const user =
      q("SELECT * FROM users WHERE username = ?").get(username) ??
      q("SELECT * FROM users WHERE email = ? AND email != ''").get(username.toLowerCase());
    if (!user) throw new Error("الحساب ده مش موجود — اتأكد من الاسم أو البريد أو اعمل حساب جديد");
    const hash = sha256(`${user.salt}:${password}`);
    if (hash !== user.pass_hash) throw new Error("كلمة السر غلط — حاول تاني");
    const token = randomHex(24);
    q("INSERT INTO sessions (token, user_id, created_at) VALUES (?, ?, ?)").run(token, user.id, Date.now());
    return { token, user: toUserOut(user) };
  },

  socialLogin(args) {
    const provider = args.provider;
    if (!SOCIAL_CONFIG[provider]) throw new Error("طريقة التسجيل دي مش متاحة");
    const configured =
      provider === "google" ? SOCIAL_CONFIG.google.clientId :
      provider === "facebook" ? SOCIAL_CONFIG.facebook.appId :
      SOCIAL_CONFIG.apple.clientId;
    if (!configured) {
      throw new Error(`تسجيل ${SOCIAL_NAMES[provider]} لسه ما اتفعلش — محتاج تطبيق مطوّر من صاحب اللعبة. سجّل بالبريد دلوقتي`);
    }
    // TODO عند تركيب تطبيق المطوّر: التحقق من التوكن عند المزود ثم إنشاء/ربط الحساب
    throw new Error(`تسجيل ${SOCIAL_NAMES[provider]} بيتركب دلوقتي — سجّل بالبريد مؤقتًا`);
  },

  me(args) {
    const u = userByToken(args.token);
    return { user: u ? toUserOut(u) : null };
  },

  logout(args) {
    const user = requireUser(args.token);
    const password = typeof args.password === "string" ? args.password : "";
    if (password.length < 1 || password.length > 64) throw new Error("اكتب كلمة السر");
    const hash = sha256(`${user.salt}:${password}`);
    if (hash !== user.pass_hash) {
      throw new Error("كلمة السر غلط — مش هينفع تخرج من غير ما تأكدها صح");
    }
    q("DELETE FROM sessions WHERE token = ?").run(args.token);
    return { ok: true };
  },

  updateDisplayName(args) {
    const user = requireUser(args.token);
    const name = str(args.name, 2, 20, "الاسم لازم يكون من حرفين لـ 20 حرف");
    if (name === (user.display_name || user.username)) {
      return { user: toUserOut(user) }; // نفس الاسم — مفيش تغيير
    }
    if (user.name_changed === 1) {
      throw new Error("غيّرت اسمك مرة قبل كده — تغيير الاسم مرة واحدة بس لكل حساب");
    }
    q("UPDATE users SET display_name = ?, name_changed = 1 WHERE id = ?").run(name, user.id);
    q("UPDATE room_players SET name = ? WHERE user_id = ?").run(name, user.id);
    return { user: toUserOut({ ...user, display_name: name, name_changed: 1 }) };
  },

  claimDaily(args) {
    const user = requireUser(args.token);
    const today = todayStr();
    if (user.last_daily === today) {
      return { claimed: false, coins: user.coins, reward: DAILY_REWARD, gems: user.gems, gemReward: DAILY_GEMS };
    }
    const coins = user.coins + DAILY_REWARD;
    const gems = user.gems + DAILY_GEMS;
    q("UPDATE users SET coins = ?, gems = ?, last_daily = ? WHERE id = ?").run(coins, gems, today, user.id);
    return { claimed: true, coins, reward: DAILY_REWARD, gems, gemReward: DAILY_GEMS };
  },

  getShop(args) {
    const user = requireUser(args.token);
    const skinIds = new Set(q("SELECT skin_id FROM user_skins WHERE user_id = ?").all(user.id).map((o) => o.skin_id));
    skinIds.add("rookie");
    const badgeIds = new Set(q("SELECT badge_id FROM user_badges WHERE user_id = ?").all(user.id).map((o) => o.badge_id));
    const packIds = new Set(q("SELECT pack_id FROM user_stickers WHERE user_id = ?").all(user.id).map((o) => o.pack_id));
    packIds.add("basic");
    return {
      coins: user.coins,
      gems: user.gems,
      planId: planOf(user).id,
      skins: SKINS.map((s) => ({
        ...s,
        plan: s.plan ?? null,
        planLocked: s.plan ? !planAtLeast(user, s.plan) : false,
        owned: skinIds.has(s.id),
        equipped: user.equipped_skin === s.id,
      })),
      badges: BADGES.map((b) => ({
        ...b,
        plan: b.plan ?? null,
        planLocked: b.plan ? !planAtLeast(user, b.plan) : false,
        owned: badgeIds.has(b.id),
        equipped: user.equipped_badge === b.id,
      })),
      stickerPacks: STICKER_PACKS.map((p) => ({ ...p, owned: packIds.has(p.id) })),
    };
  },

  buySkin(args) {
    const user = requireUser(args.token);
    const skin = SKINS.find((s) => s.id === args.skinId);
    if (!skin) throw new Error("السكن ده مش موجود");
    if (skin.plan && !planAtLeast(user, skin.plan)) {
      throw new Error(`السكن ده حصري لمشتركين ${PLANS[skin.plan].name} — رقّي اشتراكك من المتجر`);
    }
    const owned = q("SELECT id FROM user_skins WHERE user_id = ? AND skin_id = ?").get(user.id, skin.id);
    if (owned || skin.price === 0) throw new Error("السكن ده معاك أصلًا");
    if (skin.currency === "gems") {
      if (user.gems < skin.price) {
        throw new Error(`جواهرك مش كفاية — محتاج ${skin.price} جوهرة وانت معاك ${user.gems}. اكسب ماتشات وخد المكافأة اليومية عشان تجمع جواهر`);
      }
      const gems = user.gems - skin.price;
      q("UPDATE users SET gems = ? WHERE id = ?").run(gems, user.id);
      q("INSERT INTO user_skins (user_id, skin_id) VALUES (?, ?)").run(user.id, skin.id);
      return { coins: user.coins, gems };
    }
    if (user.coins < skin.price) {
      throw new Error(`عملاتك مش كفاية — محتاج ${skin.price} Fury Coin وانت معاك ${user.coins}. العب واكسب عشان تجمع أكتر`);
    }
    const coins = user.coins - skin.price;
    q("UPDATE users SET coins = ? WHERE id = ?").run(coins, user.id);
    q("INSERT INTO user_skins (user_id, skin_id) VALUES (?, ?)").run(user.id, skin.id);
    return { coins, gems: user.gems };
  },

  buyBadge(args) {
    const user = requireUser(args.token);
    const badge = BADGES.find((b) => b.id === args.badgeId);
    if (!badge) throw new Error("الشارة دي مش موجودة");
    if (badge.plan && !planAtLeast(user, badge.plan)) {
      throw new Error(`الشارة دي حصرية لمشتركين ${PLANS[badge.plan].name} — رقّي اشتراكك من المتجر`);
    }
    const owned = q("SELECT id FROM user_badges WHERE user_id = ? AND badge_id = ?").get(user.id, badge.id);
    if (owned) throw new Error("الشارة دي معاك أصلًا");
    if (badge.currency === "gems") {
      if (user.gems < badge.price) throw new Error(`جواهرك مش كفاية — محتاج ${badge.price} جوهرة وانت معاك ${user.gems}`);
      const gems = user.gems - badge.price;
      q("UPDATE users SET gems = ? WHERE id = ?").run(gems, user.id);
      q("INSERT INTO user_badges (user_id, badge_id) VALUES (?, ?)").run(user.id, badge.id);
      return { coins: user.coins, gems };
    }
    if (user.coins < badge.price) throw new Error(`عملاتك مش كفاية — محتاج ${badge.price} Fury Coin وانت معاك ${user.coins}`);
    const coins = user.coins - badge.price;
    q("UPDATE users SET coins = ? WHERE id = ?").run(coins, user.id);
    q("INSERT INTO user_badges (user_id, badge_id) VALUES (?, ?)").run(user.id, badge.id);
    return { coins, gems: user.gems };
  },

  equipBadge(args) {
    const user = requireUser(args.token);
    const badgeId = typeof args.badgeId === "string" ? args.badgeId : "";
    if (badgeId !== "") {
      const badge = BADGES.find((b) => b.id === badgeId);
      if (!badge) throw new Error("الشارة دي مش موجودة");
      const owned = q("SELECT id FROM user_badges WHERE user_id = ? AND badge_id = ?").get(user.id, badge.id);
      if (!owned) throw new Error("لازم تشتري الشارة دي الأول");
    }
    q("UPDATE users SET equipped_badge = ? WHERE id = ?").run(badgeId, user.id);
    q("UPDATE room_players SET badge = ? WHERE user_id = ?").run(badgeId, user.id);
    return { ok: true };
  },

  buyStickerPack(args) {
    const user = requireUser(args.token);
    const pack = STICKER_PACKS.find((p) => p.id === args.packId);
    if (!pack) throw new Error("الحزمة دي مش موجودة");
    if (pack.price === 0) throw new Error("الحزمة دي معاك أصلًا");
    const owned = q("SELECT id FROM user_stickers WHERE user_id = ? AND pack_id = ?").get(user.id, pack.id);
    if (owned) throw new Error("الحزمة دي معاك أصلًا");
    if (pack.currency === "gems") {
      if (user.gems < pack.price) throw new Error(`جواهرك مش كفاية — محتاج ${pack.price} جوهرة وانت معاك ${user.gems}`);
      const gems = user.gems - pack.price;
      q("UPDATE users SET gems = ? WHERE id = ?").run(gems, user.id);
      q("INSERT INTO user_stickers (user_id, pack_id) VALUES (?, ?)").run(user.id, pack.id);
      return { coins: user.coins, gems };
    }
    if (user.coins < pack.price) throw new Error(`عملاتك مش كفاية — محتاج ${pack.price} Fury Coin وانت معاك ${user.coins}`);
    const coins = user.coins - pack.price;
    q("UPDATE users SET coins = ? WHERE id = ?").run(coins, user.id);
    q("INSERT INTO user_stickers (user_id, pack_id) VALUES (?, ?)").run(user.id, pack.id);
    return { coins, gems: user.gems };
  },

  equipSkin(args) {
    const user = requireUser(args.token);
    const skin = SKINS.find((s) => s.id === args.skinId);
    if (!skin) throw new Error("السكن ده مش موجود");
    if (skin.price > 0) {
      const owned = q("SELECT id FROM user_skins WHERE user_id = ? AND skin_id = ?").get(user.id, skin.id);
      if (!owned) throw new Error("لازم تشتري السكن ده الأول");
    }
    q("UPDATE users SET equipped_skin = ? WHERE id = ?").run(skin.id, user.id);
    q("UPDATE room_players SET skin = ? WHERE user_id = ?").run(skin.id, user.id);
    return { ok: true };
  },

  // ---------- متجر الاشتراكات والحزم ----------
  getStore(args) {
    const user = requireUser(args.token);
    return {
      paymentMode: PAYMENT_MODE,
      paymentMethods: PAYMENT_METHODS,
      cashNumber: CASH_NUMBER,
      cashName: CASH_NAME,
      paymobEnabled: PAYMOB_ENABLED,
      plans: PLAN_ORDER.map((id) => PLANS[id]),
      coinPacks: COIN_PACKS,
      gemPacks: GEM_PACKS,
      coins: user.coins,
      gems: user.gems,
      ...planOut(user),
    };
  },

  buyPlan(args) {
    const user = requireUser(args.token);
    const plan = PLANS[args.planId];
    if (!plan || plan.id === "free") throw new Error("الباقة دي مش موجودة");
    const method = validPaymentMethod(args.method);
    // وضع تجريبي: مفيش خصم حقيقي — التفعيل بيحصل عشان تجربة النظام كاملة
    const fresh = grantItem(user.id, "plan", plan.id, method);
    return { ok: true, demo: PAYMENT_MODE === "demo", user: toUserOut(fresh) };
  },

  buyPack(args) {
    const user = requireUser(args.token);
    const method = validPaymentMethod(args.method);
    const coinPack = COIN_PACKS.find((p) => p.id === args.packId);
    const gemPack = GEM_PACKS.find((p) => p.id === args.packId);
    if (!coinPack && !gemPack) throw new Error("الحزمة دي مش موجودة");
    const fresh = grantItem(user.id, coinPack ? "coins" : "gems", args.packId, method);
    return { ok: true, demo: PAYMENT_MODE === "demo", coins: fresh.coins, gems: fresh.gems };
  },

  // ---------- الدفع بالكاش + أكواد التفعيل ----------
  submitCashRequest(args) {
    const user = requireUser(args.token);
    const info = itemInfo(args.kind, args.itemId);
    if (!info) throw new Error("المنتج ده مش موجود");
    const senderNumber = str(args.senderNumber, 10, 15, "اكتب رقم المحفظة اللي حوّلت منها صح");
    const amount = int(args.amount, 1, 100000, "اكتب المبلغ اللي حوّلته صح");
    // مفيش صورة إثبات — صاحب اللعبة بيراجع محفظته بنفسه ولما الفلوس توصل بيبعت الكود من اللوحة
    const pending = q("SELECT id FROM payment_requests WHERE user_id = ? AND status = 'pending'").get(user.id);
    if (pending) throw new Error("عندك طلب دفع مستني المراجعة أصلًا — استنى الرد عليه الأول");
    const infoRow = q(
      "INSERT INTO payment_requests (user_id, kind, item_id, item_name, price_egp, sender_number, amount, screenshot, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, '', 'pending', ?)",
    ).run(user.id, info.kind, info.itemId, info.name, info.priceEGP, senderNumber, amount, Date.now());
    return { ok: true, requestId: Number(infoRow.lastInsertRowid), status: "pending" };
  },

  myPaymentRequests(args) {
    const user = requireUser(args.token);
    const rows = q("SELECT * FROM payment_requests WHERE user_id = ? ORDER BY id DESC LIMIT 10").all(user.id);
    return {
      requests: rows.map((r) => ({
        id: r.id,
        kind: r.kind,
        itemId: r.item_id,
        itemName: r.item_name,
        priceEGP: r.price_egp,
        amount: r.amount,
        status: r.status,
        rejectReason: r.reject_reason,
        deliveredCode: r.delivered_code,
        createdAt: r.created_at,
        decidedAt: r.decided_at,
      })),
    };
  },

  redeemCode(args) {
    const user = requireUser(args.token);
    const raw = typeof args.code === "string" ? args.code : "";
    if (normalizeCode(raw).length < 8) throw new Error("اكتب كود التفعيل صح");
    const row = q("SELECT * FROM activation_codes WHERE code_hash = ?").get(codeHash(raw));
    if (!row) throw new Error("الكود ده مش صح — اتأكد من الحروف والأرقام وحاول تاني");
    if (row.used === 1) throw new Error("الكود ده اتستخدم قبل كده — كل كود بيشتغل مرة واحدة بس");
    if (row.assigned_user_id && row.assigned_user_id !== user.id) {
      throw new Error("الكود ده مش بتاع حسابك");
    }
    const fresh = grantItem(user.id, row.kind, row.item_id, "code", "paid");
    q("UPDATE activation_codes SET used = 1, used_by = ?, used_at = ? WHERE id = ?").run(user.id, Date.now(), row.id);
    const info = itemInfo(row.kind, row.item_id);
    return { ok: true, itemName: info?.name ?? "", user: toUserOut(fresh) };
  },

  // ---------- Paymob: بداية دفع (تفعيل تلقائي بالويب هوك) ----------
  async startPaymobPayment(args) {
    const user = requireUser(args.token);
    if (!PAYMOB_ENABLED) {
      throw new Error("الدفع الفوري لسه ما اتفعلش — ادفع بالكاش دلوقتي وهيتفعل بعد المراجعة");
    }
    const info = itemInfo(args.kind, args.itemId);
    if (!info) throw new Error("المنتج ده مش موجود");
    const payMethod = args.payMethod;
    const integrationId =
      payMethod === "card" ? PAYMOB.integrationCard :
      payMethod === "wallet" ? PAYMOB.integrationWallet :
      payMethod === "fawry" ? PAYMOB.integrationFawry : "";
    if (!integrationId) throw new Error("طريقة الدفع دي مش متفعلة");
    if (payMethod === "wallet") {
      const wn = typeof args.walletNumber === "string" ? args.walletNumber.trim() : "";
      if (wn.length < 10) throw new Error("اكتب رقم المحفظة صح");
    }
    const amountCents = info.priceEGP * 100;
    // 1) توكن مصادقة
    const authRes = await fetch(`${PAYMOB_BASE}/auth/tokens`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ api_key: PAYMOB.apiKey }),
    });
    const auth = await authRes.json().catch(() => ({}));
    if (!auth.token) throw new Error("بوابة الدفع مش راضية تفتح دلوقتي — حاول تاني أو ادفع بالكاش");
    // 2) تسجيل أوردر
    const orderRes = await fetch(`${PAYMOB_BASE}/ecommerce/orders`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        auth_token: auth.token,
        delivery_needed: false,
        amount_cents: amountCents,
        currency: "EGP",
        items: [{ name: info.name, amount_cents: amountCents, description: info.name, quantity: 1 }],
      }),
    });
    const order = await orderRes.json().catch(() => ({}));
    if (!order.id) throw new Error("حصلت مشكلة في إنشاء طلب الدفع — حاول تاني");
    const row = q(
      "INSERT INTO gateway_orders (user_id, kind, item_id, price_egp, paymob_order_id, status, created_at) VALUES (?, ?, ?, ?, ?, 'pending', ?)",
    ).run(user.id, info.kind, info.itemId, info.priceEGP, Number(order.id), Date.now());
    // 3) مفتاح دفع
    const keyRes = await fetch(`${PAYMOB_BASE}/acceptance/payment_keys`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        auth_token: auth.token,
        amount_cents: amountCents,
        expiration: 3600,
        order_id: order.id,
        currency: "EGP",
        integration_id: Number(integrationId),
        billing_data: {
          first_name: user.display_name || user.username,
          last_name: "Lamma",
          email: user.email || "player@lamma.game",
          phone_number: typeof args.walletNumber === "string" && args.walletNumber ? args.walletNumber : "01000000000",
          apartment: "NA", floor: "NA", street: "NA", building: "NA",
          shipping_method: "NA", postal_code: "NA", city: "Cairo", country: "EG", state: "NA",
        },
      }),
    });
    const key = await keyRes.json().catch(() => ({}));
    if (!key.token) throw new Error("حصلت مشكلة في تجهيز الدفع — حاول تاني");
    if (payMethod === "card") {
      if (!PAYMOB.iframeId) throw new Error("دفع البطاقة لسه ما اتظبطش — جرّب المحفظة أو الكاش");
      return {
        ok: true,
        orderId: Number(row.lastInsertRowid),
        url: `https://accept.paymob.com/api/acceptance/iframes/${PAYMOB.iframeId}?payment_token=${key.token}`,
      };
    }
    // محفظة / فوري: طلب دفع مباشر
    const payRes = await fetch(`${PAYMOB_BASE}/acceptance/payments/pay`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        source: payMethod === "wallet"
          ? { identifier: String(args.walletNumber).trim(), subtype: "WALLET" }
          : { identifier: "AGGREGATOR", subtype: "AGGREGATOR" },
        payment_token: key.token,
      }),
    });
    const pay = await payRes.json().catch(() => ({}));
    if (payMethod === "wallet") {
      const redirect = pay.redirect_url || pay.iframe_redirection_url || "";
      if (!redirect) throw new Error("المحفظة رفضت الطلب — اتأكد من الرقم وحاول تاني");
      return { ok: true, orderId: Number(row.lastInsertRowid), url: redirect };
    }
    const ref = pay?.data?.bill_reference || pay?.bill_reference || "";
    if (!ref) throw new Error("فوري رفض الطلب — حاول تاني أو ادفع بالكاش");
    return { ok: true, orderId: Number(row.lastInsertRowid), fawryRef: String(ref) };
  },

  createCustomRoom(args) {
    const user = requireUser(args.token);
    const plan = planOf(user);
    if (plan.customRoomsPerDay <= 0) {
      throw new Error("الغرف المخصصة متاحة للمشتركين بس — اشترك في VIP من المتجر عشان تعمل غرفة بأسئلتك");
    }
    const used = usageToday(user.id);
    if (used >= plan.customRoomsPerDay) {
      throw new Error(`خلصت حد الغرف المخصصة النهاردة (${used}/${plan.customRoomsPerDay}) — رقّي اشتراكك أو استنى لبكرة`);
    }
    if (!Array.isArray(args.questions) || args.questions.length === 0) {
      throw new Error("ضيف سؤال واحد على الأقل لغرفتك");
    }
    if (args.questions.length > plan.customQuestionsPerRoom) {
      throw new Error(`باقتك ${plan.name} تسمح بـ ${plan.customQuestionsPerRoom} سؤال في الغرفة — انت ضفت ${args.questions.length}`);
    }
    const questions = args.questions.map((raw, i) => {
      const text = str(raw?.q, 3, 300, `نص السؤال رقم ${i + 1} مش صح`);
      if (!Array.isArray(raw?.options) || raw.options.length !== 4) {
        throw new Error(`السؤال رقم ${i + 1} لازم يكون له 4 إجابات`);
      }
      const options = raw.options.map((o, j) => str(o, 1, 120, `الإجابة رقم ${j + 1} في السؤال ${i + 1} مش صح`));
      const correct = int(raw?.correct, 0, 3, `الإجابة الصح في السؤال ${i + 1} مش صح`);
      return { q: text, options, correct };
    });
    const questionMs = plan.questionTimeOptions.includes(args.questionMs) ? args.questionMs : 20000;
    const maxPlayers = Math.min(
      Math.max(2, Number.isInteger(args.maxPlayers) ? args.maxPlayers : plan.maxPlayersCustom),
      plan.maxPlayersCustom,
    );
    const isPrivate = args.isPrivate === true;
    if (isPrivate && !plan.privateRoom) throw new Error("الغرف الخاصة للمشتركين بس");
    let roomName = "";
    if (typeof args.roomName === "string" && args.roomName.trim()) {
      if (!plan.customRoomName) throw new Error("تسمية الغرفة متاحة من باقة VIP+ — رقّي اشتراكك");
      roomName = str(args.roomName, 2, 30, "اسم الغرفة لازم يكون من حرفين لـ 30 حرف");
    }
    let coverImage = "";
    if (typeof args.coverImage === "string" && args.coverImage) {
      if (!plan.coverImage) throw new Error("صورة الغرفة متاحة من باقة VIP+ — رقّي اشتراكك");
      if (!/^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(args.coverImage) || args.coverImage.length > 600000) {
        throw new Error("صورة الغرفة مش صح — اختار صورة أصغر");
      }
      coverImage = args.coverImage;
    }
    let code = genCode();
    for (let tries = 0; tries < 8; tries++) {
      const clash = q("SELECT id FROM rooms WHERE code = ?").get(code);
      if (!clash) break;
      code = genCode();
    }
    const info = q(
      "INSERT INTO rooms (code, mode, host_user_id, category, question_count, is_custom, room_name, cover_image, question_ms, max_players, is_private, created_at) VALUES (?, 'online', ?, 'general', ?, 1, ?, ?, ?, ?, ?, ?)",
    ).run(code, user.id, questions.length, roomName, coverImage, questionMs, maxPlayers, isPrivate ? 1 : 0, Date.now());
    const roomId = Number(info.lastInsertRowid);
    for (const qq of questions) {
      q("INSERT INTO custom_questions (user_id, room_id, q, options_json, correct, created_at) VALUES (?, ?, ?, ?, ?, ?)").run(
        user.id, roomId, qq.q, JSON.stringify(qq.options), qq.correct, Date.now(),
      );
    }
    const p = q(
      "INSERT INTO room_players (room_id, user_id, name, skin, badge, color_index, is_host, joined_at) VALUES (?, ?, ?, ?, ?, 0, 1, ?)",
    ).run(roomId, user.id, user.display_name || user.username, user.equipped_skin, user.equipped_badge, Date.now());
    bumpCustomRoomUsage(user.id);
    return { code, playerId: Number(p.lastInsertRowid), usage: planOut(q("SELECT * FROM users WHERE id = ?").get(user.id)).usage };
  },

  leaderboard() {
    const rows = q("SELECT * FROM users ORDER BY wins DESC, total_points DESC LIMIT 20").all();
    return {
      leaders: rows
        .filter((u) => u.games_played > 0)
        .map((u) => ({
          name: u.display_name || u.username,
          skin: u.equipped_skin,
          badge: u.equipped_badge,
          wins: u.wins,
          gamesPlayed: u.games_played,
          totalPoints: u.total_points,
        })),
    };
  },

  createRoom(args) {
    const user = requireUser(args.token);
    if (args.mode !== "online" && args.mode !== "local") throw new Error("نوع الغرفة مش صح");
    const myIndex = args.myIndex == null ? 0 : int(args.myIndex, 0, 5, "رقم اللاعب مش صح");
    let playerNames;
    if (args.playerNames != null) {
      if (!Array.isArray(args.playerNames) || args.playerNames.length > 6) {
        throw new Error("أسماء اللاعبين مش صح");
      }
      playerNames = args.playerNames.map((n) => str(n, 1, 20, "اسم لاعب مش صح"));
    }
    let code = genCode();
    for (let tries = 0; tries < 8; tries++) {
      const clash = q("SELECT id FROM rooms WHERE code = ?").get(code);
      if (!clash) break;
      code = genCode();
    }
    const info = q("INSERT INTO rooms (code, mode, host_user_id, created_at) VALUES (?, ?, ?, ?)").run(
      code, args.mode, user.id, Date.now(),
    );
    const roomId = Number(info.lastInsertRowid);
    let hostPlayerId = 0;
    if (args.mode === "online") {
      const p = q(
        "INSERT INTO room_players (room_id, user_id, name, skin, badge, color_index, is_host, joined_at) VALUES (?, ?, ?, ?, ?, 0, 1, ?)",
      ).run(roomId, user.id, user.display_name || user.username, user.equipped_skin, user.equipped_badge, Date.now());
      hostPlayerId = Number(p.lastInsertRowid);
    } else {
      const names = playerNames && playerNames.length > 0 ? playerNames : [user.display_name || user.username];
      for (let i = 0; i < names.length; i++) {
        const isMe = i === myIndex;
        const p = q(
          "INSERT INTO room_players (room_id, user_id, name, skin, badge, color_index, is_host, joined_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        ).run(
          roomId,
          isMe ? user.id : null,
          names[i],
          isMe ? user.equipped_skin : "rookie",
          isMe ? user.equipped_badge : "",
          i,
          isMe ? 1 : 0,
          Date.now(),
        );
        if (isMe) hostPlayerId = Number(p.lastInsertRowid);
      }
    }
    return { code, playerId: hostPlayerId };
  },

  joinRoom(args) {
    const user = requireUser(args.token);
    const code = str(args.code, 4, 8, "كود الغرفة مش صح");
    const room = roomByCode(code);
    if (room.mode !== "online") throw new Error("الغرفة دي مش غرفة أونلاين");
    const players = playersOf(room.id);
    const mine = players.find((p) => p.user_id === user.id);
    if (mine) return { code: room.code, playerId: mine.id };
    if (room.status !== "lobby") throw new Error("المباراة بدأت خلاص — استنى الماتش الجاي");
    const cap = room.max_players || 6;
    if (players.length >= cap) throw new Error(`الغرفة كاملة — ${cap} لاعبين بالفعل`);
    const p = q(
      "INSERT INTO room_players (room_id, user_id, name, skin, badge, color_index, is_host, joined_at) VALUES (?, ?, ?, ?, ?, ?, 0, ?)",
    ).run(room.id, user.id, user.display_name || user.username, user.equipped_skin, user.equipped_badge, players.length, Date.now());
    return { code: room.code, playerId: Number(p.lastInsertRowid) };
  },

  updateSettings(args) {
    const user = requireUser(args.token);
    if (!CATEGORIES.includes(args.category)) throw new Error("القسم مش صح");
    const difficulty = int(args.difficulty, 1, 4, "مستوى الصعوبة مش صح");
    if (![10, 20, 40, 60].includes(args.questionCount)) {
      throw new Error("عدد الأسئلة لازم يكون 10 أو 20 أو 40 أو 60");
    }
    const room = roomByCode(args.code);
    if (room.host_user_id !== user.id) throw new Error("صاحب الغرفة بس هو اللي يقدر يغيّر إعدادات اللعب");
    if (room.status !== "lobby") throw new Error("المباراة بدأت — مينفعش تغيّر الإعدادات دلوقتي");
    q("UPDATE rooms SET category = ?, difficulty = ?, question_count = ? WHERE id = ?").run(
      args.category, difficulty, args.questionCount, room.id,
    );
    return { ok: true };
  },

  startGame(args) {
    const user = requireUser(args.token);
    const room = roomByCode(args.code);
    if (room.host_user_id !== user.id) throw new Error("صاحب الغرفة بس هو اللي يقدر يبدأ المباراة");
    if (room.status !== "lobby") throw new Error("المباراة بدأت بالفعل");
    const players = playersOf(room.id);
    if (players.length === 0) throw new Error("مفيش لاعبين في الغرفة");
    let drawn;
    if (room.is_custom === 1) {
      const rows = q("SELECT * FROM custom_questions WHERE room_id = ? ORDER BY id ASC").all(room.id);
      if (rows.length === 0) throw new Error("الغرفة المخصصة دي مفيهاش أسئلة");
      drawn = rows.map((r) => {
        let opts = [];
        try { opts = JSON.parse(r.options_json); } catch { opts = []; }
        return { q: r.q, options: opts, correct: r.correct };
      });
    } else {
      drawn = drawQuestions(room.category, room.difficulty, room.question_count);
    }
    q(
      "UPDATE rooms SET status = 'playing', phase = 'question', current_index = 0, questions_json = ?, question_count = ?, question_started_at = ?, stats_applied = 0 WHERE id = ?",
    ).run(JSON.stringify(drawn), drawn.length, Date.now(), room.id);
    return { ok: true, totalQuestions: drawn.length };
  },

  getRoomState(args) {
    let room = roomByCode(args.code);
    room = advance(room);
    const me = resolveMyPlayer(room, args.token, args.playerId);
    return buildState(room, me);
  },

  submitAnswer(args) {
    const choiceIndex = int(args.choiceIndex, 0, 3, "الاختيار مش صح");
    let room = roomByCode(args.code);
    room = advance(room);
    if (room.status !== "playing" || room.phase !== "question") {
      throw new Error("وقت الإجابة على السؤال ده خلص");
    }
    const players = playersOf(room.id);
    const player = players.find((p) => p.id === args.playerId);
    if (!player) throw new Error("اللاعب ده مش موجود في الغرفة");
    if (room.mode === "online") {
      if (!args.token) throw new Error("سجّل دخولك أولًا");
      const user = requireUser(args.token);
      if (player.user_id !== user.id) throw new Error("دي مش إجابتك");
    } else {
      const turn = players[room.current_index % players.length];
      if (!turn || turn.id !== player.id) {
        throw new Error(`الدور على ${turn?.name ?? "لاعب تاني"} دلوقتي`);
      }
    }
    const existing = q(
      "SELECT id FROM room_answers WHERE room_id = ? AND player_id = ? AND question_index = ?",
    ).get(room.id, player.id, room.current_index);
    if (existing) throw new Error("انت جاوبت على السؤال ده خلاص");
    const questions = parseQuestions(room);
    const qq = questions[room.current_index];
    if (!qq) throw new Error("السؤال مش موجود");
    const now = Date.now();
    const responseMs = Math.max(0, now - room.question_started_at);
    const correct = choiceIndex === qq.correct;
    const base = BASE_POINTS[room.difficulty] ?? 100;
    const qMs = room.question_ms || QUESTION_MS;
    const speedBonus = correct
      ? Math.round((Math.max(0, qMs - responseMs) / qMs) * 100)
      : 0;
    const points = correct ? base + speedBonus : 0;
    q(
      "INSERT INTO room_answers (room_id, player_id, question_index, choice_index, is_correct, points, response_ms) VALUES (?, ?, ?, ?, ?, ?, ?)",
    ).run(room.id, player.id, room.current_index, choiceIndex, correct ? 1 : 0, points, responseMs);
    q("UPDATE room_players SET score = ?, correct_count = ? WHERE id = ?").run(
      player.score + points,
      player.correct_count + (correct ? 1 : 0),
      player.id,
    );
    return { ok: true, correct, points };
  },

  sendChat(args) {
    if (args.kind !== "text" && args.kind !== "sticker") throw new Error("نوع الرسالة مش صح");
    const body = str(args.body, 1, 200, "الرسالة مش صح");
    const room = roomByCode(args.code);
    const players = playersOf(room.id);
    const player = players.find((p) => p.id === args.playerId);
    if (!player) throw new Error("اللاعب ده مش موجود في الغرفة");
    if (room.mode === "online") {
      if (!args.token) throw new Error("سجّل دخولك أولًا");
      const user = requireUser(args.token);
      if (player.user_id !== user.id) throw new Error("مينفعش تبعت باسم لاعب تاني");
    }
    if (args.kind === "sticker") {
      const pack = STICKER_PACKS.find((p) => p.stickers.includes(body));
      if (!pack) throw new Error("الستيكر ده مش متاح");
      if (pack.id !== "basic") {
        if (player.user_id == null) {
          throw new Error("الستيكر ده من حزمة مدفوعة — سجّل دخول واشتريها من المتجر");
        }
        const ownedPack = q("SELECT id FROM user_stickers WHERE user_id = ? AND pack_id = ?").get(player.user_id, pack.id);
        if (!ownedPack) throw new Error(`الستيكر ده من «${pack.name}» — اشتري الحزمة من المتجر الأول`);
      }
    }
    q(
      "INSERT INTO chat_messages (room_id, player_id, player_name, player_badge, kind, body, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
    ).run(room.id, player.id, player.name, player.badge, args.kind, body, Date.now());
    return { ok: true };
  },

  leaveRoom(args) {
    const room = roomByCode(args.code);
    const players = playersOf(room.id);
    const player = players.find((p) => p.id === args.playerId);
    if (!player) return { ok: true };
    // صاحب الغرفة خرج (أو قفل اللعبة) = الغرفة تتقفل وتتمسح خالص
    if (player.is_host === 1) {
      closeRoom(room.id);
      return { ok: true, closed: true };
    }
    q("DELETE FROM room_players WHERE id = ?").run(player.id);
    const remaining = playersOf(room.id);
    if (remaining.length === 0) closeRoom(room.id);
    return { ok: true };
  },

  rematch(args) {
    const user = requireUser(args.token);
    const room = roomByCode(args.code);
    if (room.host_user_id !== user.id) throw new Error("صاحب الغرفة بس هو اللي يقدر يعيد المباراة");
    if (room.status !== "finished") throw new Error("المباراة لسه مخلصتش");
    q("DELETE FROM room_answers WHERE room_id = ?").run(room.id);
    q("UPDATE room_players SET score = 0, correct_count = 0 WHERE room_id = ?").run(room.id);
    q(
      "UPDATE rooms SET status = 'lobby', phase = 'question', current_index = 0, questions_json = '[]', stats_applied = 0 WHERE id = ?",
    ).run(room.id);
    return { ok: true };
  },

  listOpenRooms() {
    cleanupRooms();
    const open = q(
      "SELECT * FROM rooms WHERE mode = 'online' AND status = 'lobby' AND is_private = 0 ORDER BY id DESC LIMIT 12",
    ).all();
    const rooms = [];
    let waitingPlayers = 0;
    for (const r of open) {
      const ps = playersOf(r.id);
      const cap = r.max_players || 6;
      if (ps.length === 0 || ps.length >= cap) continue;
      waitingPlayers += ps.length;
      const host = ps.find((p) => p.is_host === 1) ?? ps[0];
      rooms.push({
        code: r.code,
        hostName: host?.name ?? "لاعب",
        category: r.category,
        difficulty: r.difficulty,
        players: ps.length,
        maxPlayers: cap,
        isCustom: r.is_custom === 1,
        roomName: r.room_name || "",
        coverImage: r.cover_image || "",
      });
    }
    return { waitingPlayers, rooms: rooms.slice(0, 6) };
  },

  searchUsers(args) {
    const me = requireUser(args.token);
    const query = str(args.query, 2, 30, "اكتب حرفين على الأقل للبحث");
    const all = q("SELECT * FROM users LIMIT 200").all();
    const qq = query.toLowerCase();
    const matches = all
      .filter(
        (u) =>
          u.id !== me.id &&
          (u.username.toLowerCase().includes(qq) || (u.display_name || "").toLowerCase().includes(qq)),
      )
      .slice(0, 10);
    const rels = q("SELECT * FROM friendships WHERE requester_id = ? OR addressee_id = ?").all(me.id, me.id);
    return {
      results: matches.map((u) => {
        const rel = rels.find(
          (r) =>
            (r.requester_id === me.id && r.addressee_id === u.id) ||
            (r.requester_id === u.id && r.addressee_id === me.id),
        );
        const relation = !rel
          ? "none"
          : rel.status === "accepted"
            ? "friends"
            : rel.requester_id === me.id
              ? "pending_out"
              : "pending_in";
        return {
          id: u.id,
          username: u.username,
          displayName: u.display_name || u.username,
          skin: u.equipped_skin,
          badge: u.equipped_badge,
          relation,
        };
      }),
    };
  },

  sendFriendRequest(args) {
    const me = requireUser(args.token);
    if (args.userId === me.id) throw new Error("مينفعش تبعت طلب صداقة لنفسك");
    const target = q("SELECT id FROM users WHERE id = ?").get(args.userId);
    if (!target) throw new Error("اللاعب ده مش موجود");
    const rel = q(
      "SELECT * FROM friendships WHERE (requester_id = ? AND addressee_id = ?) OR (requester_id = ? AND addressee_id = ?)",
    ).get(me.id, args.userId, args.userId, me.id);
    if (rel) {
      if (rel.status === "accepted") throw new Error("انتوا أصدقاء أصلًا");
      if (rel.requester_id === me.id) throw new Error("انت بعت الطلب ده قبل كده — مستني الرد");
      throw new Error("اللاعب ده بعتلك طلب صداقة أصلًا — اقبله من قايمة الطلبات");
    }
    q("INSERT INTO friendships (requester_id, addressee_id, status, created_at) VALUES (?, ?, 'pending', ?)").run(
      me.id, args.userId, Date.now(),
    );
    return { ok: true };
  },

  friendsData(args) {
    const me = requireUser(args.token);
    const rels = q(
      "SELECT * FROM friendships WHERE requester_id = ? OR addressee_id = ? ORDER BY id DESC",
    ).all(me.id, me.id);
    const friends = [];
    const incoming = [];
    const outgoing = [];
    for (const r of rels) {
      const otherId = r.requester_id === me.id ? r.addressee_id : r.requester_id;
      const u = q("SELECT * FROM users WHERE id = ?").get(otherId);
      if (!u) continue;
      const item = {
        friendshipId: r.id,
        id: u.id,
        username: u.username,
        displayName: u.display_name || u.username,
        skin: u.equipped_skin,
        badge: u.equipped_badge,
        wins: u.wins,
      };
      if (r.status === "accepted") friends.push(item);
      else if (r.addressee_id === me.id) incoming.push(item);
      else outgoing.push(item);
    }
    return { friends, incoming, outgoing };
  },

  respondFriendRequest(args) {
    const me = requireUser(args.token);
    const rel = q("SELECT * FROM friendships WHERE id = ?").get(args.friendshipId);
    if (!rel || rel.addressee_id !== me.id || rel.status !== "pending") {
      throw new Error("الطلب ده مش موجود أو اترد عليه خلاص");
    }
    if (args.accept) {
      q("UPDATE friendships SET status = 'accepted' WHERE id = ?").run(rel.id);
    } else {
      q("DELETE FROM friendships WHERE id = ?").run(rel.id);
    }
    return { ok: true };
  },

  removeFriend(args) {
    const me = requireUser(args.token);
    const rel = q("SELECT * FROM friendships WHERE id = ?").get(args.friendshipId);
    if (!rel || (rel.requester_id !== me.id && rel.addressee_id !== me.id)) {
      throw new Error("العلاقة دي مش موجودة");
    }
    q("DELETE FROM friendships WHERE id = ?").run(rel.id);
    return { ok: true };
  },

  inviteFriend(args) {
    const me = requireUser(args.token);
    const room = roomByCode(args.code);
    if (room.mode !== "online" || room.status !== "lobby") {
      throw new Error("الدعوات بتتبعت من غرفة الانتظار الأونلاين بس");
    }
    const rel = q(
      "SELECT id FROM friendships WHERE status = 'accepted' AND ((requester_id = ? AND addressee_id = ?) OR (requester_id = ? AND addressee_id = ?))",
    ).get(me.id, args.friendUserId, args.friendUserId, me.id);
    if (!rel) throw new Error("لازم تكونوا أصدقاء عشان تبعت دعوة");
    const existing = q("SELECT id FROM room_invites WHERE room_id = ? AND to_user_id = ?").get(room.id, args.friendUserId);
    if (!existing) {
      q(
        "INSERT INTO room_invites (room_id, code, from_user_id, to_user_id, created_at) VALUES (?, ?, ?, ?, ?)",
      ).run(room.id, room.code, me.id, args.friendUserId, Date.now());
    }
    return { ok: true };
  },

  myInvites(args) {
    const me = requireUser(args.token);
    const rows = q("SELECT * FROM room_invites WHERE to_user_id = ? ORDER BY id DESC LIMIT 10").all(me.id);
    const invites = [];
    for (const inv of rows) {
      const room = q("SELECT * FROM rooms WHERE id = ?").get(inv.room_id);
      if (!room || room.status !== "lobby" || room.mode !== "online") {
        q("DELETE FROM room_invites WHERE id = ?").run(inv.id);
        continue;
      }
      const from = q("SELECT * FROM users WHERE id = ?").get(inv.from_user_id);
      const ps = playersOf(room.id);
      invites.push({
        id: inv.id,
        code: room.code,
        fromName: from?.display_name || from?.username || "صديق",
        category: room.category,
        players: ps.length,
      });
    }
    return { invites };
  },

  acceptInvite(args) {
    const me = requireUser(args.token);
    const inv = q("SELECT * FROM room_invites WHERE id = ?").get(args.inviteId);
    if (!inv || inv.to_user_id !== me.id) throw new Error("الدعوة دي مش موجودة");
    const room = roomByCode(inv.code);
    q("DELETE FROM room_invites WHERE id = ?").run(inv.id);
    if (room.mode !== "online") throw new Error("الغرفة دي مش غرفة أونلاين");
    const players = playersOf(room.id);
    const mine = players.find((p) => p.user_id === me.id);
    if (mine) return { code: room.code, playerId: mine.id };
    if (room.status !== "lobby") throw new Error("المباراة بدأت خلاص — استنى الماتش الجاي");
    const cap = room.max_players || 6;
    if (players.length >= cap) throw new Error(`الغرفة كاملة — ${cap} لاعبين بالفعل`);
    const p = q(
      "INSERT INTO room_players (room_id, user_id, name, skin, badge, color_index, is_host, joined_at) VALUES (?, ?, ?, ?, ?, ?, 0, ?)",
    ).run(room.id, me.id, me.display_name || me.username, me.equipped_skin, me.equipped_badge, players.length, Date.now());
    return { code: room.code, playerId: Number(p.lastInsertRowid) };
  },

  dismissInvite(args) {
    const me = requireUser(args.token);
    const inv = q("SELECT * FROM room_invites WHERE id = ?").get(args.inviteId);
    if (inv && inv.to_user_id === me.id) {
      q("DELETE FROM room_invites WHERE id = ?").run(args.inviteId);
    }
    return { ok: true };
  },
};

// ---------- لوحة تحكم الأدمن + ويب هوك Paymob ----------
const adminTokens = new Set();
function adminAuthed(req) {
  const cookie = req.headers.cookie || "";
  const m = cookie.match(/lamma_admin=([a-f0-9]+)/);
  return Boolean(m && adminTokens.has(m[1]));
}
function readBody(req, limit = 2_000_000) {
  return new Promise((resolve, reject) => {
    let raw = "";
    req.on("data", (chunk) => {
      raw += chunk;
      if (raw.length > limit) req.destroy();
    });
    req.on("end", () => resolve(raw));
    req.on("error", reject);
  });
}
async function handleAdmin(req, res, url) {
  const path = url.pathname;
  if (req.method === "GET" && (path === "/admin" || path === "/admin/")) {
    try {
      const html = await readFile(join(HERE, "admin.html"), "utf8");
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-cache" });
      return res.end(html);
    } catch {
      res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
      return res.end("admin.html not found");
    }
  }
  if (req.method === "GET" && path === "/admin/config") {
    // إعدادات شاشة دخول اللوحة — الـ Client ID بتاع جوجل عام بطبيعته، ومفيش أي بريد أو سر بيطلع هنا
    return sendJson(res, {
      googleEnabled: ADMIN_GOOGLE_ENABLED,
      googleClientId: ADMIN_GOOGLE_ENABLED ? ADMIN_GOOGLE_CLIENT_ID : "",
      passwordEnabled: Boolean(ADMIN_PASSWORD),
    });
  }
  if (req.method === "POST" && path === "/admin/google-login") {
    if (!ADMIN_GOOGLE_ENABLED) return sendJson(res, { error: "دخول جوجل للوحة لسه ما اتفعلش" }, 503);
    let body = {};
    try { body = JSON.parse((await readBody(req)) || "{}"); } catch { /* ignore */ }
    const credential = typeof body.credential === "string" ? body.credential : "";
    if (!credential) return sendJson(res, { error: "مفيش بيانات دخول من جوجل" }, 400);
    let info;
    try {
      const r = await fetch(`https://oauth2.googleapis.com/tokeninfo?id_token=${encodeURIComponent(credential)}`);
      if (!r.ok) throw new Error("bad token");
      info = await r.json();
    } catch {
      return sendJson(res, { error: "التحقق من حساب جوجل فشل — حاول تاني" }, 401);
    }
    const email = String(info.email || "").trim().toLowerCase();
    const emailOk = info.email_verified === true || info.email_verified === "true";
    if (info.aud !== ADMIN_GOOGLE_CLIENT_ID || !emailOk || email !== ADMIN_GOOGLE_EMAIL) {
      return sendJson(res, { error: "الحساب ده مش مسموح له يدخل لوحة التحكم" }, 403);
    }
    const token = randomHex(24);
    adminTokens.add(token);
    res.writeHead(200, {
      "content-type": "application/json; charset=utf-8",
      "set-cookie": `lamma_admin=${token}; HttpOnly; Path=/; Max-Age=86400; SameSite=Lax`,
    });
    return res.end(JSON.stringify({ ok: true }));
  }
  if (req.method === "POST" && path === "/admin/login") {
    if (!ADMIN_PASSWORD) return sendJson(res, { error: "دخول كلمة السر مقفول — ادخل بحساب جوجل" }, 503);
    let body = {};
    try { body = JSON.parse((await readBody(req)) || "{}"); } catch { /* ignore */ }
    if (body.password !== ADMIN_PASSWORD) return sendJson(res, { error: "كلمة السر غلط" }, 401);
    const token = randomHex(24);
    adminTokens.add(token);
    res.writeHead(200, {
      "content-type": "application/json; charset=utf-8",
      "set-cookie": `lamma_admin=${token}; HttpOnly; Path=/; Max-Age=86400; SameSite=Lax`,
    });
    return res.end(JSON.stringify({ ok: true }));
  }
  if (!adminAuthed(req)) return sendJson(res, { error: "سجّل دخول الأدمن الأول" }, 401);

  if (req.method === "GET" && path === "/admin/api/requests") {
    const status = url.searchParams.get("status") || "pending";
    const rows = q(
      "SELECT pr.*, u.username, u.display_name FROM payment_requests pr JOIN users u ON u.id = pr.user_id WHERE pr.status = ? ORDER BY pr.id DESC LIMIT 50",
    ).all(status);
    return sendJson(res, {
      data: rows.map((r) => ({
        id: r.id, userId: r.user_id, username: r.username, displayName: r.display_name || r.username,
        kind: r.kind, itemId: r.item_id, itemName: r.item_name, priceEGP: r.price_egp,
        senderNumber: r.sender_number, amount: r.amount,
        status: r.status, rejectReason: r.reject_reason, deliveredCode: r.delivered_code,
        createdAt: r.created_at, decidedAt: r.decided_at,
      })),
    });
  }
  const approveMatch = path.match(/^\/admin\/api\/requests\/(\d+)\/approve$/);
  if (req.method === "POST" && approveMatch) {
    let body = {};
    try { body = JSON.parse((await readBody(req)) || "{}"); } catch { /* ignore */ }
    const row = q("SELECT * FROM payment_requests WHERE id = ?").get(Number(approveMatch[1]));
    if (!row) return sendJson(res, { error: "الطلب مش موجود" }, 404);
    if (row.status !== "pending") return sendJson(res, { error: "الطلب ده اترد عليه خلاص" }, 400);
    const mode = body.mode === "code" ? "code" : "activate";
    let deliveredCode = "";
    if (mode === "code") {
      deliveredCode = createActivationCode(row.kind, row.item_id, "cash_request", row.user_id);
    } else {
      grantItem(row.user_id, row.kind, row.item_id, "cash", "paid");
    }
    q("UPDATE payment_requests SET status = 'approved', delivered_code = ?, decided_at = ? WHERE id = ?").run(deliveredCode, Date.now(), row.id);
    return sendJson(res, { ok: true, mode, deliveredCode });
  }
  const rejectMatch = path.match(/^\/admin\/api\/requests\/(\d+)\/reject$/);
  if (req.method === "POST" && rejectMatch) {
    let body = {};
    try { body = JSON.parse((await readBody(req)) || "{}"); } catch { /* ignore */ }
    const row = q("SELECT * FROM payment_requests WHERE id = ?").get(Number(rejectMatch[1]));
    if (!row) return sendJson(res, { error: "الطلب مش موجود" }, 404);
    if (row.status !== "pending") return sendJson(res, { error: "الطلب ده اترد عليه خلاص" }, 400);
    q("UPDATE payment_requests SET status = 'rejected', reject_reason = ?, decided_at = ? WHERE id = ?").run(
      String(body.reason || "التحويل مش ظاهر عندنا — اتأكد من الرقم والمبلغ وحاول تاني").slice(0, 300), Date.now(), row.id,
    );
    return sendJson(res, { ok: true });
  }
  if (req.method === "POST" && path === "/admin/api/codes/generate") {
    let body = {};
    try { body = JSON.parse((await readBody(req)) || "{}"); } catch { /* ignore */ }
    const count = Math.min(100, Math.max(1, Number(body.count) || 1));
    if (!itemInfo(body.kind, body.itemId)) return sendJson(res, { error: "المنتج مش موجود" }, 400);
    const codes = [];
    for (let i = 0; i < count; i++) codes.push(createActivationCode(body.kind, body.itemId, "admin", null));
    return sendJson(res, { ok: true, codes });
  }
  if (req.method === "GET" && path === "/admin/api/codes") {
    const rows = q(
      "SELECT ac.*, u.username AS used_by_name FROM activation_codes ac LEFT JOIN users u ON u.id = ac.used_by ORDER BY ac.id DESC LIMIT 200",
    ).all();
    return sendJson(res, {
      data: rows.map((r) => ({
        id: r.id, hint: r.code_hint, kind: r.kind, itemId: r.item_id, priceEGP: r.price_egp,
        used: r.used === 1, usedBy: r.used_by_name || "", usedAt: r.used_at,
        source: r.source, createdAt: r.created_at,
      })),
    });
  }
  if (req.method === "GET" && path === "/admin/api/sales") {
    const purchases = q(
      "SELECT p.*, u.username FROM purchases p JOIN users u ON u.id = p.user_id ORDER BY p.id DESC LIMIT 100",
    ).all();
    const subs = q(
      "SELECT s.*, u.username FROM subscriptions s JOIN users u ON u.id = s.user_id ORDER BY s.id DESC LIMIT 100",
    ).all();
    const totalEGP = purchases.filter((p) => p.status === "paid").reduce((sum, p) => sum + p.price_egp, 0);
    return sendJson(res, {
      data: {
        totalPaidEGP: totalEGP,
        purchases: purchases.map((p) => ({
          id: p.id, username: p.username, kind: p.kind, itemId: p.item_id, amount: p.amount,
          priceEGP: p.price_egp, method: p.method, status: p.status, createdAt: p.created_at,
        })),
        subscriptions: subs.map((s) => ({
          id: s.id, username: s.username, planId: s.plan_id, priceEGP: s.price_egp,
          method: s.method, startedAt: s.started_at, expiresAt: s.expires_at, status: s.status,
        })),
      },
    });
  }
  if (req.method === "GET" && path === "/admin/api/catalog") {
    return sendJson(res, {
      data: {
        plans: PLAN_ORDER.filter((id) => id !== "free").map((id) => PLANS[id]),
        coinPacks: COIN_PACKS,
        gemPacks: GEM_PACKS,
        cashNumber: CASH_NUMBER,
        cashName: CASH_NAME,
        paymobEnabled: PAYMOB_ENABLED,
      },
    });
  }
  return sendJson(res, { error: "not found" }, 404);
}

// Paymob HMAC: الحقول بالترتيب الرسمي، SHA512 بمفتاح الـ HMAC
function paymobHmac(obj) {
  const fields = [
    obj.amount_cents, obj.created_at, obj.currency, obj.error_occured, obj.has_parent_transaction,
    obj.id, obj.integration_id, obj.is_3d_secure, obj.is_auth, obj.is_capture, obj.is_refunded,
    obj.is_standalone_payment, obj.is_voided, obj.order?.id, obj.owner, obj.pending,
    obj.source_data?.pan, obj.source_data?.sub_type, obj.source_data?.type, obj.success,
  ];
  const joined = fields.map((v) => (v === undefined || v === null ? "" : String(v))).join("");
  return createHash("sha512").update(joined + PAYMOB.hmacSecret, "utf8").digest("hex");
}
async function handlePaymobWebhook(req, res, url) {
  let body = {};
  try { body = JSON.parse((await readBody(req)) || "{}"); } catch { /* ignore */ }
  const obj = body.obj || {};
  if (PAYMOB.hmacSecret) {
    const given = url.searchParams.get("hmac") || "";
    if (!given || given.toLowerCase() !== paymobHmac(obj).toLowerCase()) {
      return sendJson(res, { error: "bad hmac" }, 401);
    }
  }
  const orderId = Number(obj.order?.id || 0);
  const row = orderId ? q("SELECT * FROM gateway_orders WHERE paymob_order_id = ?").get(orderId) : null;
  if (row && obj.success === true && row.status !== "paid") {
    try {
      grantItem(row.user_id, row.kind, row.item_id, "paymob", "paid");
      q("UPDATE gateway_orders SET status = 'paid', paid_at = ? WHERE id = ?").run(Date.now(), row.id);
    } catch (e) {
      console.error("paymob grant failed", e);
    }
  } else if (row && obj.success === false) {
    q("UPDATE gateway_orders SET status = 'failed' WHERE id = ?").run(row.id);
  }
  return sendJson(res, { ok: true });
}
function handlePaymobCallback(req, res, url) {
  const success = url.searchParams.get("success") === "true";
  const html = `<!doctype html><html lang="ar" dir="rtl"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>اللمة — الدفع</title></head><body style="margin:0;background:#050A18;color:#fff;font-family:sans-serif;display:flex;align-items:center;justify-content:center;min-height:100vh;text-align:center"><div><div style="font-size:64px">${success ? "✅" : "❌"}</div><h1>${success ? "تم الدفع بنجاح!" : "الدفع ما كملش"}</h1><p>${success ? "اشتراكك اتفعّل — ارجع للعبة وهتلاقيه شغال" : "ارجع للعبة وحاول تاني أو ادفع بالكاش"}</p><p style="color:#7DD3FC">© 2026 FURY. All rights reserved.</p></div></body></html>`;
  res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
  res.end(html);
}

// ---------- HTTP server ----------
const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
};

function sendJson(res, obj, status = 200) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "access-control-allow-origin": "*",
    "access-control-allow-headers": "content-type, x-request-id",
    "access-control-allow-methods": "GET, POST, OPTIONS",
  });
  res.end(body);
}

async function handleAction(req, res) {
  let raw = "";
  req.on("data", (chunk) => {
    raw += chunk;
    if (raw.length > 1_000_000) req.destroy();
  });
  req.on("end", async () => {
    let payload;
    try {
      payload = JSON.parse(raw || "{}");
    } catch {
      return sendJson(res, { error: "طلب غير صالح" });
    }
    const fn = actions[payload.action];
    if (typeof fn !== "function") {
      return sendJson(res, { error: `action ${payload.action} not found` });
    }
    try {
      const data = await fn(payload.args ?? {});
      sendJson(res, { data });
    } catch (e) {
      sendJson(res, { error: e instanceof Error ? e.message : String(e) });
    }
  });
}

async function serveStatic(req, res, urlPath) {
  let rel = decodeURIComponent(urlPath);
  if (rel === "/" || rel === "") rel = "/index.html";
  const safe = normalize(rel).replace(/^(\.\.[/\\])+/, "");
  let filePath = join(PUBLIC_DIR, safe);
  if (!filePath.startsWith(PUBLIC_DIR)) filePath = join(PUBLIC_DIR, "index.html");
  if (!existsSync(filePath) || statSync(filePath).isDirectory()) {
    filePath = join(PUBLIC_DIR, "index.html"); // SPA fallback
  }
  try {
    const buf = await readFile(filePath);
    res.writeHead(200, {
      "content-type": MIME[extname(filePath).toLowerCase()] || "application/octet-stream",
      "access-control-allow-origin": "*",
      "cache-control": extname(filePath) === ".html" ? "no-cache" : "public, max-age=86400",
    });
    res.end(buf);
  } catch {
    res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
    res.end("not found");
  }
}

const server = createServer((req, res) => {
  const url = new URL(req.url || "/", "http://localhost");
  if (req.method === "OPTIONS") {
    res.writeHead(204, {
      "access-control-allow-origin": "*",
      "access-control-allow-headers": "content-type, x-request-id",
      "access-control-allow-methods": "GET, POST, OPTIONS",
    });
    return res.end();
  }
  if (req.method === "POST" && (url.pathname === "/actions" || url.pathname === "/actions/")) {
    return handleAction(req, res);
  }
  if (url.pathname === "/admin" || url.pathname.startsWith("/admin/")) {
    return handleAdmin(req, res, url);
  }
  if (req.method === "POST" && url.pathname === "/paymob/webhook") {
    return handlePaymobWebhook(req, res, url);
  }
  if (req.method === "GET" && url.pathname === "/paymob/callback") {
    return handlePaymobCallback(req, res, url);
  }
  if (req.method === "GET" && url.pathname === "/health") {
    return sendJson(res, { ok: true, app: "اللمة", time: Date.now() });
  }
  if (req.method === "GET") return serveStatic(req, res, url.pathname);
  res.writeHead(405);
  res.end();
});

server.listen(PORT, "0.0.0.0", () => {
  console.log(`«اللمة» game server listening on http://0.0.0.0:${PORT}  (db: ${DB_PATH})`);
});
