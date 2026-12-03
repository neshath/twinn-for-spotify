// Twinn for Spotify on Cloudflare: the page (static assets), the twin database (D1)
// and the live Twin Plaza rooms (Durable Objects with WebSocket hibernation).
import { DurableObject } from "cloudflare:workers";

const CORS = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET,POST,PUT,DELETE,OPTIONS",
  "access-control-allow-headers": "content-type,x-twin-id,x-twin-secret",
  "access-control-max-age": "86400",
};
const json = (o, status = 200) =>
  new Response(JSON.stringify(o), { status, headers: { "content-type": "application/json", "cache-control": "no-store", ...CORS } });

const ROOMS = 40;          // plaza-0 … plaza-39
const ROOM_MAX = 50;       // people per room
const PER_ARTIST = 60;     // newest matches read per artist (keeps D1 reads small)
const PER_GENRE = 30;      // newest matches read per genre
const PER_SONG = 40;       // newest matches read per top song

/* ---------- database schema (created on first use, no migrations needed) ---------- */
const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS listeners(
     id TEXT PRIMARY KEY, secret_hash TEXT NOT NULL, nick TEXT NOT NULL, city TEXT,
     artists TEXT NOT NULL, genres TEXT NOT NULL, look TEXT, keys TEXT NOT NULL, updated_at INTEGER NOT NULL)`,
  // one row per (artist or genre, time, listener); the primary key doubles as the search index
  `CREATE TABLE IF NOT EXISTS listener_keys(k TEXT NOT NULL, t INTEGER NOT NULL, id TEXT NOT NULL, PRIMARY KEY(k, t, id)) WITHOUT ROWID`,
  `CREATE TABLE IF NOT EXISTS stats(name TEXT PRIMARY KEY, n INTEGER NOT NULL)`,
  `INSERT OR IGNORE INTO stats(name, n) VALUES('listeners', 0)`,
];
let schemaReady = null;
function ensureSchema(db) {
  if (!schemaReady) schemaReady = db.batch(SCHEMA.map((s) => db.prepare(s)))
    // top songs were added later: add the column once (ignore "duplicate column" on later starts)
    .then(() => db.prepare("ALTER TABLE listeners ADD COLUMN songs TEXT").run().catch(() => {}))
    .catch((e) => { schemaReady = null; throw e; });
  return schemaReady;
}

/* ---------- input checks ---------- */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const KEY = /^[a-z0-9$]{1,60}$/;
const clean = (s, n) => String(s == null ? "" : s).replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, n);
const strs = (a, max, len) => (Array.isArray(a) ? a.filter((x) => typeof x === "string").map((x) => clean(x, len)).filter(Boolean).slice(0, max) : []);
const genreKey = (g) => clean(g, 30).toLowerCase().replace(/[^a-z0-9$]+/g, "");
async function sha256(s) {
  const b = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, "0")).join("");
}
// device key comes in the body (simple requests, no CORS preflight) or, for older pages, in headers
function who(req, b = {}) {
  const id = String(req.headers.get("x-twin-id") || b.id || "");
  const sec = String(req.headers.get("x-twin-secret") || b.sec || "");
  return UUID.test(id) && sec.length >= 32 && sec.length <= 128 ? { id: id.toLowerCase(), sec } : null;
}
const count = async (db) => ((await db.prepare("SELECT n FROM stats WHERE name='listeners'").first()) || {}).n || 0;
const pub = (r) => ({
  id: r.id, nick: r.nick, city: r.city || "", updated_at: new Date(r.updated_at).toISOString(),
  artists: JSON.parse(r.artists || "[]"), genres: JSON.parse(r.genres || "[]"), look: JSON.parse(r.look || "{}"),
  songs: JSON.parse(r.songs || "[]"),
});

/* ---------- API ---------- */
async function hello(req, env, b) {
  const db = env.DB; await ensureSchema(db);
  const w = who(req, b); let me = null;
  if (w) {
    const r = await db.prepare("SELECT * FROM listeners WHERE id=?").bind(w.id).first();
    if (r && r.secret_hash === (await sha256(w.sec))) me = pub(r);
  }
  return json({ n: await count(db), me });
}

async function twins(req, env, b) {
  const db = env.DB; await ensureSchema(db);
  const ak = [...new Set(strs(b.keys, 10, 60).filter((k) => KEY.test(k)))].map((k) => "a:" + k);
  const gk = [...new Set(strs(b.genres, 6, 30).map(genreKey).filter((k) => KEY.test(k)))].map((k) => "g:" + k);
  const sk = [...new Set(strs(b.songs, 10, 60).filter((k) => KEY.test(k)))].map((k) => "s:" + k);
  const exclude = typeof b.exclude === "string" ? b.exclude.toLowerCase() : "";
  const limit = Math.max(1, Math.min(40, b.limit | 0 || 20));
  if (!ak.length && !gk.length && !sk.length) return json({ rows: [], n: await count(db) });
  const stmts = [
    ...ak.map((k) => db.prepare("SELECT id FROM listener_keys WHERE k=? ORDER BY t DESC LIMIT " + PER_ARTIST).bind(k)),
    ...gk.map((k) => db.prepare("SELECT id FROM listener_keys WHERE k=? ORDER BY t DESC LIMIT " + PER_GENRE).bind(k)),
    ...sk.map((k) => db.prepare("SELECT id FROM listener_keys WHERE k=? ORDER BY t DESC LIMIT " + PER_SONG).bind(k)),
    db.prepare("SELECT n FROM stats WHERE name='listeners'"),
  ];
  const res = await db.batch(stmts);
  const score = new Map();
  res.forEach((r, i) => {
    if (i >= ak.length + gk.length + sk.length) return;
    const w = i < ak.length ? 10 : i < ak.length + gk.length ? 1 : 12; // a shared top song counts most, then artists, then genres
    for (const { id } of r.results || []) if (id !== exclude) score.set(id, (score.get(id) || 0) + w);
  });
  const n = ((res[res.length - 1].results || [])[0] || {}).n || 0;
  const top = [...score].sort((a, b) => b[1] - a[1]).slice(0, limit).map((x) => x[0]);
  if (!top.length) return json({ rows: [], n });
  const got = await db.prepare(`SELECT * FROM listeners WHERE id IN (${top.map(() => "?").join(",")})`).bind(...top).all();
  const byId = new Map((got.results || []).map((r) => [r.id, r]));
  return json({ rows: top.map((id) => byId.get(id)).filter(Boolean).map(pub), n });
}

async function save(req, env, b) {
  const db = env.DB; await ensureSchema(db);
  const w = who(req, b); if (!w) return json({ error: "missing device key" }, 401);
  const nick = clean(b.nick, 16); if (!nick) return json({ error: "nickname needed" }, 400);
  const artists = strs(b.artists, 10, 60); if (artists.length < 1) return json({ error: "artists needed" }, 400);
  const genres = strs(b.genres, 6, 30);
  const songs = (Array.isArray(b.songs) ? b.songs : []).filter((x) => x && typeof x.t === "string").slice(0, 10)
    .map((x) => ({ t: clean(x.t, 80), a: clean(x.a, 60) })).filter((x) => x.t);
  let look = "{}"; try { look = JSON.stringify(b.look && typeof b.look === "object" ? b.look : {}); } catch {}
  if (look.length > 600) look = "{}";
  const keys = [
    ...new Set([...strs(b.artist_keys, 10, 60).filter((k) => KEY.test(k)).map((k) => "a:" + k),
                ...genres.map(genreKey).filter((k) => KEY.test(k)).map((k) => "g:" + k),
                ...strs(b.song_keys, 10, 60).filter((k) => KEY.test(k)).map((k) => "s:" + k)]),
  ];
  const hash = await sha256(w.sec);
  const old = await db.prepare("SELECT secret_hash, keys, updated_at FROM listeners WHERE id=?").bind(w.id).first();
  if (old && old.secret_hash !== hash) return json({ error: "not yours" }, 403);
  const t = Date.now();
  const stmts = [];
  if (old) {
    const ok = JSON.parse(old.keys || "[]");
    if (ok.length) stmts.push(db.prepare(`DELETE FROM listener_keys WHERE id=? AND t=? AND k IN (${ok.map(() => "?").join(",")})`).bind(w.id, old.updated_at, ...ok));
  }
  stmts.push(db.prepare(
    `INSERT INTO listeners(id, secret_hash, nick, city, artists, genres, look, keys, updated_at, songs) VALUES(?,?,?,?,?,?,?,?,?,?)
     ON CONFLICT(id) DO UPDATE SET nick=excluded.nick, city=excluded.city, artists=excluded.artists, genres=excluded.genres,
       look=excluded.look, keys=excluded.keys, updated_at=excluded.updated_at, songs=excluded.songs`
  ).bind(w.id, hash, nick, clean(b.city, 40) || null, JSON.stringify(artists), JSON.stringify(genres), look, JSON.stringify(keys), t, JSON.stringify(songs)));
  if (keys.length) stmts.push(db.prepare(`INSERT OR IGNORE INTO listener_keys(k, t, id) VALUES ${keys.map(() => "(?,?,?)").join(",")}`).bind(...keys.flatMap((k) => [k, t, w.id])));
  if (!old) stmts.push(db.prepare("UPDATE stats SET n=n+1 WHERE name='listeners'"));
  await db.batch(stmts);
  return json({ ok: true, n: await count(db) });
}

async function forget(req, env, b) {
  const db = env.DB; await ensureSchema(db);
  const w = who(req, b); if (!w) return json({ error: "missing device key" }, 401);
  const old = await db.prepare("SELECT secret_hash, keys, updated_at FROM listeners WHERE id=?").bind(w.id).first();
  if (!old) return json({ ok: true });
  if (old.secret_hash !== (await sha256(w.sec))) return json({ error: "not yours" }, 403);
  const ok = JSON.parse(old.keys || "[]");
  const stmts = [];
  if (ok.length) stmts.push(db.prepare(`DELETE FROM listener_keys WHERE id=? AND t=? AND k IN (${ok.map(() => "?").join(",")})`).bind(w.id, old.updated_at, ...ok));
  stmts.push(db.prepare("DELETE FROM listeners WHERE id=?").bind(w.id));
  stmts.push(db.prepare("UPDATE stats SET n=max(n-1,0) WHERE name='listeners'"));
  await db.batch(stmts);
  return json({ ok: true });
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (!url.pathname.startsWith("/api/")) return env.ASSETS.fetch(req);
    if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
    try {
      const p = url.pathname;
      if (p === "/api/plaza") {
        if (req.headers.get("Upgrade") !== "websocket") return json({ error: "websocket only" }, 426);
        const i = Math.max(0, Math.min(ROOMS - 1, parseInt(url.searchParams.get("room"), 10) || 0));
        return env.PLAZA.get(env.PLAZA.idFromName("plaza-" + i)).fetch(req);
      }
      let b = {};
      if (req.method !== "GET") {
        const t = await req.text();
        if (t.length > 8000) return json({ error: "too big" }, 413);
        try { b = t ? JSON.parse(t) : {}; } catch { return json({ error: "bad json" }, 400); }
        if (!b || typeof b !== "object" || Array.isArray(b)) b = {};
      }
      const m = req.method;
      if (p === "/api/hello" && (m === "GET" || m === "POST")) return await hello(req, env, b);
      if (p === "/api/twins" && m === "POST") return await twins(req, env, b);
      if ((p === "/api/me" && m === "PUT") || (p === "/api/me/save" && m === "POST")) return await save(req, env, b);
      if ((p === "/api/me" && m === "DELETE") || (p === "/api/me/forget" && m === "POST")) return await forget(req, env, b);
      return json({ error: "not found" }, 404);
    } catch (e) {
      console.error(e);
      return json({ error: "server error" }, 500);
    }
  },
};

/* ---------- Twin Plaza room: relays presence (position, chat, emotes) and game moves between up to 50 people ---------- */
export class Plaza extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    // keep-alive pings are answered without waking the room, so they cost nothing
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
  }
  async fetch(req) {
    const [client, server] = Object.values(new WebSocketPair());
    const open = this.ctx.getWebSockets().filter((ws) => ws.deserializeAttachment());
    this.ctx.acceptWebSocket(server);
    if (open.length >= ROOM_MAX) {
      server.send('{"t":"full"}');
      server.close(4000, "full");
      return new Response(null, { status: 101, webSocket: client });
    }
    const id = crypto.randomUUID().slice(0, 13);
    server.serializeAttachment({ id, s: null });
    const peers = [];
    for (const ws of open) { const a = ws.deserializeAttachment(); if (a && a.s) peers.push({ id: a.id, s: a.s }); }
    server.send(JSON.stringify({ t: "hi", id, peers }));
    return new Response(null, { status: 101, webSocket: client });
  }
  webSocketMessage(ws, msg) {
    if (typeof msg !== "string" || msg.length > 1500) return;
    let d; try { d = JSON.parse(msg); } catch { return; }
    const a = ws.deserializeAttachment(); if (!a) return;
    // game moves (Ludo, Tic-tac-toe): relayed as-is to the others in the room, never stored
    if (d && d.t === "e" && d.d && typeof d.d === "object" && !Array.isArray(d.d)) { this.broadcast(ws, JSON.stringify({ t: "e", id: a.id, d: d.d })); return; }
    if (!d || d.t !== "p" || !d.s || typeof d.s !== "object" || Array.isArray(d.s)) return;
    a.s = d.s; ws.serializeAttachment(a);
    this.broadcast(ws, JSON.stringify({ t: "p", id: a.id, s: d.s }));
  }
  webSocketClose(ws) { this.bye(ws); try { ws.close(1000, "bye"); } catch {} }
  webSocketError(ws) { this.bye(ws); }
  bye(ws) {
    const a = ws.deserializeAttachment(); if (!a) return;
    ws.serializeAttachment(null);
    this.broadcast(ws, JSON.stringify({ t: "x", id: a.id }));
  }
  broadcast(from, out) {
    for (const o of this.ctx.getWebSockets()) if (o !== from) { try { o.send(out); } catch {} }
  }
}
