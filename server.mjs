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
} from "./questions.ts";

const HERE = fileURLToPath(new URL(".", import.meta.url));
const PUBLIC_DIR = join(HERE, "public");
const PORT = Number(process.env.PORT || 3000);
const DB_PATH = process.env.DB_PATH || join(HERE, "lamma.db");

const QUESTION_MS = 20000;
const REVEAL_MS = 4000;
const BASE_POINTS = { 1: 100, 2: 150, 3: 200, 4: 300 };
const CATEGORIES = ["football", "movies", "actors", "general", "flags", "capitals", "food", "celebs"];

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
`);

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
  if (!room) throw new Error("الغرفة دي مش موجودة — اتأكد من الكود");
  return room;
}
function playersOf(roomId) {
  return q("SELECT * FROM room_players WHERE room_id = ? ORDER BY id ASC").all(roomId);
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
      const expired = now - room.question_started_at >= QUESTION_MS + 1500;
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
    questionMs: QUESTION_MS,
    myPlayerId: me ? me.id : null,
    isHost: me ? me.is_host === 1 : false,
    turnPlayerId: turnPlayer ? turnPlayer.id : null,
    question: current
      ? {
          text: current.q,
          options: current.options,
          image: current.image ?? null,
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
    const password = typeof args.password === "string" ? args.password : "";
    if (password.length < 4 || password.length > 64) {
      throw new Error("كلمة السر لازم تكون من 4 لـ 64 حرف");
    }
    const existing = q("SELECT id FROM users WHERE username = ?").get(username);
    if (existing) throw new Error("اسم المستخدم ده مستخدم قبل كده — جرّب اسم تاني");
    const salt = randomHex(8);
    const passHash = sha256(`${salt}:${password}`);
    const info = q(
      "INSERT INTO users (username, display_name, pass_hash, salt, coins, gems, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
    ).run(username, username, passHash, salt, WELCOME_COINS, WELCOME_GEMS, Date.now());
    const user = q("SELECT * FROM users WHERE id = ?").get(Number(info.lastInsertRowid));
    if (!user) throw new Error("حصلت مشكلة في إنشاء الحساب — حاول تاني");
    const token = randomHex(24);
    q("INSERT INTO sessions (token, user_id, created_at) VALUES (?, ?, ?)").run(token, user.id, Date.now());
    q("INSERT INTO user_skins (user_id, skin_id) VALUES (?, 'rookie')").run(user.id);
    return { token, user: toUserOut(user) };
  },

  login(args) {
    const username = str(args.username, 1, 20, "اكتب اسم المستخدم");
    const password = typeof args.password === "string" ? args.password : "";
    if (password.length < 1 || password.length > 64) throw new Error("اكتب كلمة السر");
    const user = q("SELECT * FROM users WHERE username = ?").get(username);
    if (!user) throw new Error("الحساب ده مش موجود — اتأكد من الاسم أو اعمل حساب جديد");
    const hash = sha256(`${user.salt}:${password}`);
    if (hash !== user.pass_hash) throw new Error("كلمة السر غلط — حاول تاني");
    const token = randomHex(24);
    q("INSERT INTO sessions (token, user_id, created_at) VALUES (?, ?, ?)").run(token, user.id, Date.now());
    return { token, user: toUserOut(user) };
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
    q("UPDATE users SET display_name = ? WHERE id = ?").run(name, user.id);
    q("UPDATE room_players SET name = ? WHERE user_id = ?").run(name, user.id);
    return { user: toUserOut({ ...user, display_name: name }) };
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
      skins: SKINS.map((s) => ({ ...s, owned: skinIds.has(s.id), equipped: user.equipped_skin === s.id })),
      badges: BADGES.map((b) => ({ ...b, owned: badgeIds.has(b.id), equipped: user.equipped_badge === b.id })),
      stickerPacks: STICKER_PACKS.map((p) => ({ ...p, owned: packIds.has(p.id) })),
    };
  },

  buySkin(args) {
    const user = requireUser(args.token);
    const skin = SKINS.find((s) => s.id === args.skinId);
    if (!skin) throw new Error("السكن ده مش موجود");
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
    if (players.length >= 6) throw new Error("الغرفة كاملة — 6 لاعبين بالفعل");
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
    const drawn = drawQuestions(room.category, room.difficulty, room.question_count);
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
    const speedBonus = correct
      ? Math.round((Math.max(0, QUESTION_MS - responseMs) / QUESTION_MS) * 100)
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
    if (room.status === "playing") return { ok: true };
    if (player.is_host === 1 && room.mode === "local") {
      q("DELETE FROM room_players WHERE room_id = ?").run(room.id);
      q("DELETE FROM chat_messages WHERE room_id = ?").run(room.id);
      q("DELETE FROM rooms WHERE id = ?").run(room.id);
      return { ok: true };
    }
    q("DELETE FROM room_players WHERE id = ?").run(player.id);
    const remaining = playersOf(room.id);
    if (remaining.length === 0) {
      q("DELETE FROM chat_messages WHERE room_id = ?").run(room.id);
      q("DELETE FROM rooms WHERE id = ?").run(room.id);
    } else if (player.is_host === 1) {
      const next = remaining[0];
      if (next) {
        q("UPDATE room_players SET is_host = 1 WHERE id = ?").run(next.id);
        if (next.user_id != null) {
          q("UPDATE rooms SET host_user_id = ? WHERE id = ?").run(next.user_id, room.id);
        }
      }
    }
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
    const open = q(
      "SELECT * FROM rooms WHERE mode = 'online' AND status = 'lobby' ORDER BY id DESC LIMIT 12",
    ).all();
    const rooms = [];
    let waitingPlayers = 0;
    for (const r of open) {
      const ps = playersOf(r.id);
      if (ps.length === 0 || ps.length >= 6) continue;
      waitingPlayers += ps.length;
      const host = ps.find((p) => p.is_host === 1) ?? ps[0];
      rooms.push({
        code: r.code,
        hostName: host?.name ?? "لاعب",
        category: r.category,
        difficulty: r.difficulty,
        players: ps.length,
        maxPlayers: 6,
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
    if (players.length >= 6) throw new Error("الغرفة كاملة — 6 لاعبين بالفعل");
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
  req.on("end", () => {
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
      const data = fn(payload.args ?? {});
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
