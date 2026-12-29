const express = require("express");
const http = require("http");
const WebSocket = require("ws");
const { Chess } = require("chess.js");
const { Pool } = require("pg");
const bcrypt = require("bcryptjs");
const jwt = require("jsonwebtoken");
const crypto = require("crypto");

const app = express();
app.set("trust proxy", 1);
app.use(express.json({ limit: "32kb" }));
app.use(express.static("public"));

const pool = process.env.DATABASE_URL
  ? new Pool({ connectionString: process.env.DATABASE_URL, ssl: process.env.DATABASE_URL.includes("localhost") ? false : { rejectUnauthorized: false } })
  : null;
const JWT_SECRET = process.env.JWT_SECRET || "local-development-only-change-this-secret";
const COOKIE = "chesslify_token";
const PORT = process.env.PORT || 3000;
let databaseReady = false;

async function initDatabase() {
  if (!pool) return;
  await pool.query("CREATE TABLE IF NOT EXISTS users (id BIGSERIAL PRIMARY KEY, username VARCHAR(18) NOT NULL UNIQUE, password_hash TEXT NOT NULL, rating INTEGER NOT NULL DEFAULT 1200, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW())");
  await pool.query("CREATE TABLE IF NOT EXISTS player_queue (user_id BIGINT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), last_seen TIMESTAMPTZ NOT NULL DEFAULT NOW())");
  await pool.query("ALTER TABLE player_queue ADD COLUMN IF NOT EXISTS last_seen TIMESTAMPTZ NOT NULL DEFAULT NOW()");
  await pool.query("CREATE UNIQUE INDEX IF NOT EXISTS users_username_lower_unique ON users (LOWER(username))");
  await pool.query("CREATE TABLE IF NOT EXISTS online_games (id TEXT PRIMARY KEY, white_user_id BIGINT NOT NULL REFERENCES users(id), black_user_id BIGINT NOT NULL REFERENCES users(id), white_name VARCHAR(18) NOT NULL, black_name VARCHAR(18) NOT NULL, white_rating_before INTEGER NOT NULL, black_rating_before INTEGER NOT NULL, white_rating_after INTEGER, black_rating_after INTEGER, fen TEXT NOT NULL, pgn TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'active', result TEXT, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), ended_at TIMESTAMPTZ)");
  await pool.query("CREATE INDEX IF NOT EXISTS online_games_created_idx ON online_games(created_at DESC)");
  await pool.query("CREATE INDEX IF NOT EXISTS online_games_players_idx ON online_games(white_user_id, black_user_id, status)");
  databaseReady = true;
}
function needDb(req, res, next) {
  if (!databaseReady) return res.status(503).json({ error: "Database is not connected. Add PostgreSQL using DATABASE_URL on the server." });
  next();
}
function getToken(req) {
  const raw = req.headers.cookie || "";
  const item = raw.split(";").map(x => x.trim()).find(x => x.startsWith(COOKIE + "="));
  return item ? decodeURIComponent(item.slice(COOKIE.length + 1)) : null;
}
function setToken(res, token) {
  const secure = process.env.NODE_ENV === "production" ? "; Secure" : "";
  res.setHeader("Set-Cookie", COOKIE + "=" + encodeURIComponent(token) + "; HttpOnly; SameSite=Lax; Path=/; Max-Age=604800" + secure);
}
function clearToken(res) {
  const secure = process.env.NODE_ENV === "production" ? "; Secure" : "";
  res.setHeader("Set-Cookie", COOKIE + "=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0" + secure);
}
function auth(req, res, next) {
  try {
    const token = getToken(req);
    if (!token) return res.status(401).json({ error: "Please sign in first." });
    req.user = jwt.verify(token, JWT_SECRET);
    next();
  } catch {
    return res.status(401).json({ error: "Your session expired. Please sign in again." });
  }
}
function publicUser(row) {
  return { id: String(row.id), username: row.username, rating: row.rating };
}
function elo(rA, rB, scoreA) {
  const expectedA = 1 / (1 + Math.pow(10, (rB - rA) / 400));
  const change = Math.round(32 * (scoreA - expectedA));
  return [rA + change, rB - change];
}
function resultFor(chess) {
  if (chess.isCheckmate()) return chess.turn() === "w" ? "0-1" : "1-0";
  return "1/2-1/2";
}
async function finishGame(client, row, result, fen, pgn) {
  const users = await client.query("SELECT id, rating FROM users WHERE id = ANY($1::bigint[]) FOR UPDATE", [[row.white_user_id, row.black_user_id]]);
  const white = users.rows.find(u => String(u.id) === String(row.white_user_id));
  const black = users.rows.find(u => String(u.id) === String(row.black_user_id));
  let whiteAfter = white.rating, blackAfter = black.rating;
  if (result === "1-0") [whiteAfter, blackAfter] = elo(white.rating, black.rating, 1);
  else if (result === "0-1") [whiteAfter, blackAfter] = elo(white.rating, black.rating, 0);
  else [whiteAfter, blackAfter] = elo(white.rating, black.rating, 0.5);
  await client.query("UPDATE users SET rating = CASE WHEN id=$1 THEN $2 WHEN id=$3 THEN $4 END WHERE id IN ($1,$3)", [row.white_user_id, whiteAfter, row.black_user_id, blackAfter]);
  await client.query("UPDATE online_games SET status='finished', result=$2, fen=$3, pgn=$4, white_rating_after=$5, black_rating_after=$6, updated_at=NOW(), ended_at=NOW() WHERE id=$1", [row.id, result, fen, pgn, whiteAfter, blackAfter]);
}
app.get("/api/health", (_req, res) => res.json({ ok: true, database: databaseReady, sharedMatchmaking: databaseReady }));

app.post("/api/register", needDb, async (req, res) => {
  const username = String(req.body.username || "").trim();
  const password = String(req.body.password || "");
  if (!/^[A-Za-z0-9_]{3,18}$/.test(username)) return res.status(400).json({ error: "Username must be 3–18 letters, numbers or underscores." });
  if (password.length < 8 || password.length > 72) return res.status(400).json({ error: "Password must be 8–72 characters." });
  try {
    const hash = await bcrypt.hash(password, 12);
    const q = await pool.query("INSERT INTO users(username,password_hash) VALUES($1,$2) RETURNING id,username,rating", [username, hash]);
    const user = publicUser(q.rows[0]);
    setToken(res, jwt.sign(user, JWT_SECRET, { expiresIn: "7d" }));
    res.json({ user });
  } catch (e) {
    if (e.code === "23505") return res.status(409).json({ error: "That username is already taken." });
    console.error(e); res.status(500).json({ error: "Could not create account." });
  }
});
app.post("/api/login", needDb, async (req, res) => {
  const username = String(req.body.username || "").trim();
  const password = String(req.body.password || "");
  try {
    const q = await pool.query("SELECT id,username,password_hash,rating FROM users WHERE LOWER(username)=LOWER($1)", [username]);
    if (!q.rowCount || !(await bcrypt.compare(password, q.rows[0].password_hash))) return res.status(401).json({ error: "Incorrect username or password." });
    const user = publicUser(q.rows[0]);
    setToken(res, jwt.sign(user, JWT_SECRET, { expiresIn: "7d" }));
    res.json({ user });
  } catch (e) { console.error(e); res.status(500).json({ error: "Could not sign in." }); }
});
app.post("/api/logout", (_req, res) => { clearToken(res); res.json({ ok: true }); });
app.get("/api/me", needDb, auth, async (req, res) => {
  const q = await pool.query("SELECT id,username,rating FROM users WHERE id=$1", [req.user.id]);
  if (!q.rowCount) return res.status(401).json({ error: "Account not found." });
  res.json({ user: publicUser(q.rows[0]) });
});
app.get("/api/leaderboard", needDb, async (_req, res) => {
  const q = await pool.query("SELECT username,rating FROM users ORDER BY rating DESC, username ASC LIMIT 20");
  res.json({ players: q.rows });
});
app.get("/api/history", needDb, async (_req, res) => {
  const q = await pool.query("SELECT id,white_name AS white,black_name AS black,result,created_at AS played_at,white_rating_after,black_rating_after FROM online_games WHERE status='finished' ORDER BY ended_at DESC LIMIT 30");
  res.json({ games: q.rows, persistent: true });
});

app.post("/api/matchmaking/queue", needDb, auth, async (req, res) => {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(734291)");
    await client.query("DELETE FROM player_queue WHERE last_seen < NOW() - INTERVAL '90 seconds'");
    const active = await client.query("SELECT id FROM online_games WHERE status='active' AND (white_user_id=$1 OR black_user_id=$1) ORDER BY created_at DESC LIMIT 1", [req.user.id]);
    if (active.rowCount) {
      await client.query("COMMIT");
      return res.json({ status: "matched", gameId: active.rows[0].id });
    }
    const opponent = await client.query("SELECT q.user_id,u.username,u.rating FROM player_queue q JOIN users u ON u.id=q.user_id WHERE q.user_id<>$1 ORDER BY q.created_at ASC LIMIT 1 FOR UPDATE OF q SKIP LOCKED", [req.user.id]);
    if (!opponent.rowCount) {
      await client.query("INSERT INTO player_queue(user_id) VALUES($1) ON CONFLICT(user_id) DO UPDATE SET last_seen=NOW()", [req.user.id]);
      await client.query("COMMIT");
      return res.json({ status: "waiting" });
    }
    const meQ = await client.query("SELECT id,username,rating FROM users WHERE id=$1", [req.user.id]);
    const me = meQ.rows[0], other = opponent.rows[0];
    await client.query("DELETE FROM player_queue WHERE user_id IN ($1,$2)", [me.id, other.user_id]);
    const currentIsWhite = Math.random() < 0.5;
    const white = currentIsWhite ? me : other, black = currentIsWhite ? other : me;
    const gameId = crypto.randomUUID();
    await client.query("INSERT INTO online_games(id,white_user_id,black_user_id,white_name,black_name,white_rating_before,black_rating_before,fen) VALUES($1,$2,$3,$4,$5,$6,$7,$8)", [gameId, white.id, black.id, white.username, black.username, white.rating, black.rating, new Chess().fen()]);
    await client.query("COMMIT");
    return res.json({ status: "matched", gameId });
  } catch (e) {
    await client.query("ROLLBACK"); console.error(e); res.status(500).json({ error: "Matchmaking failed." });
  } finally { client.release(); }
});
app.post("/api/matchmaking/cancel", needDb, auth, async (req, res) => {
  await pool.query("DELETE FROM player_queue WHERE user_id=$1", [req.user.id]);
  res.json({ ok: true });
});

const server = http.createServer(app);
const wss = new WebSocket.Server({ server, path: "/ws" });
function wsSend(ws, obj) { if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(obj)); }
async function handleGameMessage(ws, msg) {
  if (msg.type !== "move" && msg.type !== "resign") return;
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const q = await client.query("SELECT * FROM online_games WHERE id=$1 FOR UPDATE", [ws.gameId]);
    if (!q.rowCount) throw new Error("Game not found.");
    const row = q.rows[0];
    if (row.status !== "active") { await client.query("COMMIT"); return; }
    const isWhite = String(row.white_user_id) === String(ws.userId);
    const isBlack = String(row.black_user_id) === String(ws.userId);
    if (!isWhite && !isBlack) throw new Error("You are not a player in this game.");
    if (msg.type === "resign") {
      await finishGame(client, row, isWhite ? "0-1" : "1-0", row.fen, row.pgn);
    } else {
      const chess = new Chess();
      if (row.pgn) chess.loadPgn(row.pgn);
      const expectedColor = isWhite ? "w" : "b";
      if (chess.turn() !== expectedColor) throw new Error("It is not your turn.");
      chess.move({ from: String(msg.from || ""), to: String(msg.to || ""), promotion: msg.promotion === "n" || msg.promotion === "r" || msg.promotion === "b" ? msg.promotion : "q" });
      if (chess.isGameOver()) await finishGame(client, row, resultFor(chess), chess.fen(), chess.pgn());
      else await client.query("UPDATE online_games SET fen=$2,pgn=$3,updated_at=NOW() WHERE id=$1", [row.id, chess.fen(), chess.pgn()]);
    }
    await client.query("COMMIT");
  } catch (e) {
    await client.query("ROLLBACK");
    wsSend(ws, { type: "error", message: e.message || "Move failed." });
  } finally { client.release(); }
}
wss.on("connection", async (ws, req) => {
  try {
    const parsed = new URL(req.url, "http://localhost");
    const gameId = parsed.searchParams.get("game");
    const token = (req.headers.cookie || "").split(";").map(x => x.trim()).find(x => x.startsWith(COOKIE + "="));
    if (!token || !gameId) return ws.close(4401, "Sign in required");
    const decoded = jwt.verify(decodeURIComponent(token.slice(COOKIE.length + 1)), JWT_SECRET);
    ws.userId = decoded.id; ws.gameId = gameId;
    const access = await pool.query("SELECT id FROM online_games WHERE id=$1 AND (white_user_id=$2 OR black_user_id=$2)", [gameId, ws.userId]);
    if (!access.rowCount) return ws.close(4403, "Game access denied");
    let lastUpdate = "";
    const poll = async () => {
      if (ws.readyState !== WebSocket.OPEN) return;
      try {
        const q = await pool.query("SELECT id,white_user_id,black_user_id,white_name,black_name,fen,pgn,status,result,white_rating_after,black_rating_after,updated_at FROM online_games WHERE id=$1", [gameId]);
        if (!q.rowCount) return;
        const g = q.rows[0], stamp = new Date(g.updated_at).toISOString();
        if (stamp !== lastUpdate) {
          lastUpdate = stamp;
          wsSend(ws, { type: "state", game: { id:g.id, whiteUserId:String(g.white_user_id), blackUserId:String(g.black_user_id), white:g.white_name, black:g.black_name, fen:g.fen, pgn:g.pgn, status:g.status, result:g.result, whiteRating:g.white_rating_after, blackRating:g.black_rating_after } });
        }
      } catch (e) { console.error("Game sync:", e.message); }
    };
    await poll();
    ws.pollTimer = setInterval(poll, 800);
    ws.on("message", raw => {
      let msg; try { msg = JSON.parse(raw.toString()); } catch { return; }
      handleGameMessage(ws, msg).catch(() => wsSend(ws, { type:"error", message:"Server error." }));
    });
    ws.on("close", () => clearInterval(ws.pollTimer));
  } catch { ws.close(4401, "Invalid session"); }
});

initDatabase().then(() => {
  server.listen(PORT, () => console.log("Chesslify running on port " + PORT + (databaseReady ? " with PostgreSQL" : " without PostgreSQL — account and online features disabled")));
}).catch(err => {
  console.error("Database initialization failed:", err);
  process.exit(1);
});
