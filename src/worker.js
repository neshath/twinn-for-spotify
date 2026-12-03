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
const PER_PAIR = 100;      // newest people read per (star sign, age) when pairing Audio Twins
const PAIR_MAX = 2;        // a Twin Room is for two
const READ_MODEL = "@cf/meta/llama-4-scout-17b-16e-instruct"; // vision model on Workers AI (free daily allowance)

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
    // Audio Twin pairing (added later): your own details, and what your Spotify Audio Twin card says
    .then(() => db.prepare("ALTER TABLE listeners ADD COLUMN me_info TEXT").run().catch(() => {}))
    .then(() => db.prepare("ALTER TABLE listeners ADD COLUMN twin_card TEXT").run().catch(() => {}))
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
/* ---------- Audio Twin details: star sign, age, city/country, usual listening time, month+year joined ---------- */
const SIGNS = ["aries", "taurus", "gemini", "cancer", "leo", "virgo", "libra", "scorpio", "sagittarius", "capricorn", "aquarius", "pisces"];
const fold = (s) => clean(s, 60).toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[^a-z0-9]+/g, "");
const COUNTRY = { usa: "unitedstates", us: "unitedstates", unitedstatesofamerica: "unitedstates", america: "unitedstates", uk: "unitedkingdom",
  greatbritain: "unitedkingdom", britain: "unitedkingdom", england: "unitedkingdom", scotland: "unitedkingdom", wales: "unitedkingdom",
  korea: "southkorea", republicofkorea: "southkorea", uae: "unitedarabemirates", russianfederation: "russia", czechrepublic: "czechia",
  turkey: "turkiye", hongkongsarchina: "hongkong", macaosarchina: "macao", ivorycoast: "cotedivoire", holland: "netherlands",
  thenetherlands: "netherlands", vietnam: "vietnam", vietnamsocialistrepublic: "vietnam", burma: "myanmar", eswatini: "eswatini", swaziland: "eswatini" };
function twinInfo(o, minAge) {
  if (!o || typeof o !== "object" || Array.isArray(o)) return null;
  const sign = String(o.sign || "").toLowerCase().trim(), age = Math.round(+o.age);
  if (!SIGNS.includes(sign) || !(age >= minAge && age <= 99)) return null;
  const t = String(o.listen || "").toLowerCase();
  const listen = /morning/.test(t) ? "morning" : /afternoon/.test(t) ? "afternoon" : /evening/.test(t) ? "evening" : /night/.test(t) ? "night" : "";
  const jm = Math.round(+o.jm), jy = Math.round(+o.jy);
  const city = clean(o.city, 40), country = clean(o.country, 40), kk = fold(country);
  return { sign, age, city, country, listen, jm: jm >= 1 && jm <= 12 ? jm : 0, jy: jy >= 2006 && jy <= 2035 ? jy : 0, ck: fold(city), kk: COUNTRY[kk] || kk };
}
const pj = (s) => { try { const v = JSON.parse(s || "null"); return v && typeof v === "object" ? v : null; } catch { return null; } };
// how well a card (what Spotify says about someone's Audio Twin) describes a person's own details
function fits(card, self) {
  if (!card || !self || card.sign !== self.sign) return null;
  const da = Math.abs(card.age - self.age); if (da > 1) return null;
  let s = da === 0 ? 3 : 2; const h = { sign: true, age: da === 0, city: false, country: false, listen: false, joined: false };
  if (card.kk && self.kk) { if (card.kk === self.kk) { s += 2; h.country = true; } else s -= 6; }
  if (card.ck && self.ck && card.ck === self.ck) { s += 3; h.city = true; }
  if (card.listen && self.listen) { if (card.listen === self.listen) { s += 1; h.listen = true; } else s -= 1; }
  if (card.jy && self.jy) {
    if (card.jy !== self.jy) s -= 2;
    else if (card.jm && self.jm) { if (card.jm === self.jm) { s += 3; h.joined = true; } else s -= 1; }
    else s += 1;
  }
  return s >= 3 ? { s, h } : null;
}
const pairKeys = (info, tag) => (info ? [tag + info.sign + info.age] : []);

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
    if (r && r.secret_hash === (await sha256(w.sec))) me = { ...pub(r), me_info: pj(r.me_info), twin_card: pj(r.twin_card) };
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
  const hash = await sha256(w.sec);
  const old = await db.prepare("SELECT * FROM listeners WHERE id=?").bind(w.id).first();
  if (old && old.secret_hash !== hash) return json({ error: "not yours" }, 403);
  // Audio Twin details are kept until you send new ones (or null to clear them)
  const meInfo = b.me === undefined ? pj(old && old.me_info) : twinInfo(b.me, 18);
  if (b.me !== undefined && b.me !== null && !meInfo) return json({ error: "your star sign and age (18+) are needed" }, 400);
  const card = b.at === undefined ? pj(old && old.twin_card) : twinInfo(b.at, 18);
  let artists = strs(b.artists, 10, 60), genres = strs(b.genres, 6, 30);
  let songs = (Array.isArray(b.songs) ? b.songs : []).filter((x) => x && typeof x.t === "string").slice(0, 10)
    .map((x) => ({ t: clean(x.t, 80), a: clean(x.a, 60) })).filter((x) => x.t);
  let musicKeys = [...strs(b.artist_keys, 10, 60).filter((k) => KEY.test(k)).map((k) => "a:" + k),
                   ...genres.map(genreKey).filter((k) => KEY.test(k)).map((k) => "g:" + k),
                   ...strs(b.song_keys, 10, 60).filter((k) => KEY.test(k)).map((k) => "s:" + k)];
  if (!artists.length && old) { // an Audio-Twin-only visit keeps the music you saved before
    artists = pj(old.artists) || []; genres = pj(old.genres) || []; songs = pj(old.songs) || [];
    musicKeys = (pj(old.keys) || []).filter((k) => /^[ags]:/.test(k));
  }
  if (!artists.length && !meInfo) return json({ error: "artists needed" }, 400);
  let look = "{}"; try { look = JSON.stringify(b.look && typeof b.look === "object" ? b.look : {}); } catch {}
  if (look.length > 600) look = "{}";
  const keys = [...new Set([...musicKeys, ...pairKeys(meInfo, "m:"), ...pairKeys(card, "w:")])];
  const t = Date.now();
  const stmts = [];
  if (old) {
    const ok = pj(old.keys) || [];
    if (ok.length) stmts.push(db.prepare(`DELETE FROM listener_keys WHERE id=? AND t=? AND k IN (${ok.map(() => "?").join(",")})`).bind(w.id, old.updated_at, ...ok));
  }
  stmts.push(db.prepare(
    `INSERT INTO listeners(id, secret_hash, nick, city, artists, genres, look, keys, updated_at, songs, me_info, twin_card) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)
     ON CONFLICT(id) DO UPDATE SET nick=excluded.nick, city=excluded.city, artists=excluded.artists, genres=excluded.genres,
       look=excluded.look, keys=excluded.keys, updated_at=excluded.updated_at, songs=excluded.songs,
       me_info=excluded.me_info, twin_card=excluded.twin_card`
  ).bind(w.id, hash, nick, clean(b.city, 40) || (meInfo && meInfo.city) || null, JSON.stringify(artists), JSON.stringify(genres), look,
         JSON.stringify(keys), t, JSON.stringify(songs), meInfo ? JSON.stringify(meInfo) : null, card ? JSON.stringify(card) : null));
  if (keys.length) stmts.push(db.prepare(`INSERT OR IGNORE INTO listener_keys(k, t, id) VALUES ${keys.map(() => "(?,?,?)").join(",")}`).bind(...keys.flatMap((k) => [k, t, w.id])));
  if (!old) stmts.push(db.prepare("UPDATE stats SET n=n+1 WHERE name='listeners'"));
  await db.batch(stmts);
  return json({ ok: true, n: await count(db) });
}

/* Audio Twin pairing, one to one: people whose own details match your Audio Twin card,
   and people whose card describes you. Both at once means you're each other's twin. */
async function pair(req, env, b) {
  const db = env.DB; await ensureSchema(db);
  const w = who(req, b); if (!w) return json({ error: "missing device key" }, 401);
  const r = await db.prepare("SELECT * FROM listeners WHERE id=?").bind(w.id).first();
  if (!r || r.secret_hash !== (await sha256(w.sec))) return json({ rows: [] });
  const me = pj(r.me_info), card = pj(r.twin_card);
  if (!me && !card) return json({ rows: [] });
  const look = [];
  if (card) for (const a of [card.age - 1, card.age, card.age + 1]) look.push("m:" + card.sign + a);
  if (me) for (const a of [me.age - 1, me.age, me.age + 1]) look.push("w:" + me.sign + a);
  const res = await db.batch(look.map((k) => db.prepare("SELECT id FROM listener_keys WHERE k=? ORDER BY t DESC LIMIT " + PER_PAIR).bind(k)));
  const ids = new Set();
  for (const x of res) for (const { id } of x.results || []) if (id !== w.id) ids.add(id);
  if (!ids.size) return json({ rows: [] });
  const list = [...ids].slice(0, 90);
  const got = await db.prepare(`SELECT id, nick, artists, look, updated_at, secret_hash, me_info, twin_card FROM listeners WHERE id IN (${list.map(() => "?").join(",")})`).bind(...list).all();
  const out = [];
  for (const o of got.results || []) {
    const mine = fits(card, pj(o.me_info));    // your card describes them
    const theirs = fits(pj(o.twin_card), me);  // their card describes you
    if (!mine && !theirs) continue;
    const both = !!(mine && theirs), best = Math.max(mine ? mine.s : 0, theirs ? theirs.s : 0);
    out.push({ o, mine, theirs, both, score: (mine ? mine.s : 0) + (theirs ? theirs.s : 0) + (both ? 6 : 0),
      level: both ? "perfect" : best >= 8 ? "strong" : best >= 5 ? "likely" : "maybe" });
  }
  out.sort((a, b) => b.both - a.both || b.score - a.score || b.o.updated_at - a.o.updated_at);
  const rows = [];
  for (const x of out.slice(0, 6)) rows.push({
    id: x.o.id, nick: x.o.nick, look: pj(x.o.look) || {}, artists: (pj(x.o.artists) || []).slice(0, 3),
    updated_at: new Date(x.o.updated_at).toISOString(), both: x.both, level: x.level,
    mine: x.mine ? x.mine.h : null, theirs: x.theirs ? x.theirs.h : null,
    // a private two-person room only the two of you can open (built from both secrets, never shown)
    room: (await sha256([r.secret_hash, x.o.secret_hash].sort().join(":"))).slice(0, 32),
  });
  return json({ rows });
}

/* Screenshot reader: Workers AI vision (free daily allowance). The image is read and dropped, never stored.
   When the allowance runs out the page falls back to its on-device reader. */
const READ_PROMPT = `You read ONE screenshot from Spotify Wrapped and reply with JSON only, no other text:
{"kind":"top_artists"|"top_songs"|"audio_twin"|"other","artists":[],"songs":[{"title":"","artist":""}],"twin":{"city":"","country":"","age":0,"sign":"","listens":"","joined_month":0,"joined_year":0}}
- "Your top artists" card: kind "top_artists"; artists = the artist names in order, #1 first, exactly as written (max 10).
- "Your top songs" card: kind "top_songs"; songs = each song title with its artist, #1 first (max 10).
- "Audio Twin" card ("Your audio twin is close to ..."): kind "audio_twin"; fill twin: city and country it is close to, age (number), star sign (one word), when they usually listen (e.g. "Afternoon"), month joined Spotify (1-12) and year joined. Leave artists and songs empty.
- Anything else: kind "other".
Never put ages, star signs, months, years, cities, minutes or labels into artists. Use "" or 0 for anything you cannot read.`;
let aiOffUntil = 0;
async function read(req, env, b) {
  if (!env.AI || Date.now() < aiOffUntil) return json({ ok: false, why: "off" });
  const img = typeof b.img === "string" ? b.img : "";
  if (img.length > 1600000 || !/^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(img)) return json({ ok: false, why: "bad image" }, 400);
  const ask = (input) => env.AI.run(READ_MODEL, { ...input, max_tokens: 700, temperature: 0 });
  let out;
  try {
    out = await ask({ messages: [{ role: "system", content: READ_PROMPT },
      { role: "user", content: [{ type: "text", text: "Read this screenshot." }, { type: "image_url", image_url: { url: img } }] }] });
  } catch (e) {
    const m = String((e && e.message) || e);
    if (/4006|allocation|neurons|quota|limit/i.test(m)) { aiOffUntil = Date.now() + 20 * 60e3; return json({ ok: false, why: "busy" }); }
    try { out = await ask({ messages: [{ role: "system", content: READ_PROMPT }, { role: "user", content: "Read this screenshot." }], image: img }); }
    catch (e2) { console.warn("read failed", m, String((e2 && e2.message) || e2)); return json({ ok: false, why: "ai" }); }
  }
  let v = out && (out.response !== undefined ? out.response : out.result);
  if (typeof v === "string") { const m = v.match(/\{[\s\S]*\}/); try { v = m ? JSON.parse(m[0]) : null; } catch { v = null; } }
  if (!v || typeof v !== "object") return json({ ok: false, why: "unreadable" });
  const kind = ["top_artists", "top_songs", "audio_twin", "other"].includes(v.kind) ? v.kind : "other";
  const songs = (Array.isArray(v.songs) ? v.songs : []).filter((x) => x && typeof x.title === "string" && x.title.trim()).slice(0, 10)
    .map((x) => ({ t: clean(x.title, 80), a: clean(typeof x.artist === "string" ? x.artist : "", 60) }));
  const tw = v.twin && typeof v.twin === "object" ? v.twin : {};
  const twin = kind === "audio_twin" ? { city: clean(tw.city, 40), country: clean(tw.country, 40), age: Math.round(+tw.age) || 0,
    sign: clean(tw.sign, 12).toLowerCase(), listen: clean(tw.listens, 20), jm: Math.round(+tw.joined_month) || 0, jy: Math.round(+tw.joined_year) || 0 } : null;
  return json({ ok: true, kind, artists: kind === "top_artists" ? strs(v.artists, 10, 60) : [], songs: kind === "top_songs" ? songs : [], twin });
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
        const pt = url.searchParams.get("pair");
        if (pt != null) { // private Twin Room for an Audio Twin pair
          if (!/^[0-9a-f]{32}$/.test(pt)) return json({ error: "bad room" }, 400);
          return env.PLAZA.get(env.PLAZA.idFromName("pair-" + pt)).fetch(req);
        }
        const i = Math.max(0, Math.min(ROOMS - 1, parseInt(url.searchParams.get("room"), 10) || 0));
        return env.PLAZA.get(env.PLAZA.idFromName("plaza-" + i)).fetch(req);
      }
      let b = {};
      if (req.method !== "GET") {
        const t = await req.text();
        if (t.length > (p === "/api/read" ? 1700000 : 8000)) return json({ error: "too big" }, 413);
        try { b = t ? JSON.parse(t) : {}; } catch { return json({ error: "bad json" }, 400); }
        if (!b || typeof b !== "object" || Array.isArray(b)) b = {};
      }
      const m = req.method;
      if (p === "/api/hello" && (m === "GET" || m === "POST")) return await hello(req, env, b);
      if (p === "/api/twins" && m === "POST") return await twins(req, env, b);
      if (p === "/api/pair" && m === "POST") return await pair(req, env, b);
      if (p === "/api/read" && m === "POST") return await read(req, env, b);
      if ((p === "/api/me" && m === "PUT") || (p === "/api/me/save" && m === "POST")) return await save(req, env, b);
      if ((p === "/api/me" && m === "DELETE") || (p === "/api/me/forget" && m === "POST")) return await forget(req, env, b);
      return json({ error: "not found" }, 404);
    } catch (e) {
      console.error(e);
      return json({ error: "server error" }, 500);
    }
  },
};

/* ---------- Twin Plaza room: relays presence (position, chat, emotes) and game moves between up to 50 people.
   The same class runs private Twin Rooms for an Audio Twin pair (2 people). ---------- */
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
    const max = new URL(req.url).searchParams.get("pair") != null ? PAIR_MAX : ROOM_MAX;
    if (open.length >= max) {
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
