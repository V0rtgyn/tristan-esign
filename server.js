"use strict";

const express = require("express");
const multer = require("multer");
const crypto = require("crypto");
const path = require("path");
const fs = require("fs");

const store = require("./lib/store");
const resmi = require("./lib/resmi");
const api = require("./lib/api");
const { StorageQuota, formatBytes } = require("./lib/quota");
const { Events } = require("./lib/events");

const PORT = Number(process.env.PORT || 3000);
const BIND = process.env.BIND || "127.0.0.1";
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, "data");
const APP_NAME = process.env.APP_NAME || "Tristan Tanda Tangan Elektronik";
const PUBLIC_URL = (process.env.PUBLIC_BASE_URL || "").replace(/\/$/, "");
const AUTH_PASSWORD = process.env.ESIGN_PASSWORD || "";
const SESSION_SECRET = process.env.SESSION_SECRET || crypto.randomBytes(32).toString("hex");
const WEBHOOK_SECRET = process.env.RESMI_WEBHOOK_SECRET || "";
const SESSION_COOKIE = "esign_session";
const SESSION_TTL = 7 * 24 * 3600;

if (!AUTH_PASSWORD) {
  console.warn("[peringatan] ESIGN_PASSWORD kosong — aplikasi tidak dapat diakses sampai diatur.");
}
if (!process.env.SESSION_SECRET) {
  console.warn("[peringatan] SESSION_SECRET kosong — sesi akan berakhir saat server restart.");
}

const db = new store.Store(DATA_DIR);
const events = new Events(db, jobView, documentView);
const quota = new StorageQuota(db);
const app = express();
app.disable("x-powered-by");
app.set("trust proxy", 1);

// Header keamanan dasar untuk semua respons (portal & API).
app.use((req, res, next) => {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
  res.setHeader("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
  res.setHeader(
    "Content-Security-Policy",
    "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'"
  );
  next();
});

/* ------------------------------------------------------------------ utils */

const mimePdf = "application/pdf";

function sha256(buf) {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

function isPdf(buffer) {
  return Buffer.isBuffer(buffer) && buffer.length > 4 && buffer.subarray(0, 5).toString("latin1") === "%PDF-";
}

function cleanText(value, max = 200) {
  if (typeof value !== "string") return "";
  return value.replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, max);
}

function signSession(payload) {
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  const sig = crypto.createHmac("sha256", SESSION_SECRET).update(body).digest("base64url");
  return `${body}.${sig}`;
}

function verifySession(token) {
  if (typeof token !== "string" || !token.includes(".")) return null;
  const [body, sig] = token.split(".");
  const expected = crypto.createHmac("sha256", SESSION_SECRET).update(body).digest("base64url");
  if (sig.length !== expected.length) return null;
  if (!crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) return null;
  try {
    const payload = JSON.parse(Buffer.from(body, "base64url").toString("utf8"));
    if (!payload || typeof payload.exp !== "number" || payload.exp < Date.now() / 1000) return null;
    return payload;
  } catch {
    return null;
  }
}

function parseCookies(header) {
  const out = {};
  if (!header) return out;
  for (const part of header.split(";")) {
    const i = part.indexOf("=");
    if (i === -1) continue;
    out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

function authFrom(req) {
  return verifySession(parseCookies(req.headers.cookie)[SESSION_COOKIE]);
}

function requireAuth(req, res, next) {
  if (!AUTH_PASSWORD) return res.status(503).json({ error: { code: "auth_not_configured", message: "Kata sandi belum diatur di server." } });
  if (authFrom(req)) return next();
  res.status(401).json({ error: { code: "unauthorized", message: "Silakan masuk terlebih dahulu." } });
}

function requirePage(req, res, next) {
  if (!AUTH_PASSWORD) return res.redirect("/login?setup=1");
  if (authFrom(req)) return next();
  res.redirect("/login");
}

function csrfCookieValue() {
  return crypto.randomBytes(24).toString("hex");
}
function setSessionCookie(res, maxAge) {
  const token = signSession({ exp: Math.floor(Date.now() / 1000) + SESSION_TTL });
  const secure = process.env.COOKIE_SECURE === "0" ? "" : "; Secure";
  const csrf = csrfCookieValue();
  const attrs = [
    `${SESSION_COOKIE}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${secure}`,
    // Token CSRF harus dapat dibaca JS (double-submit), bukan HttpOnly.
    `esign_csrf=${csrf}; Path=/; SameSite=Lax; Max-Age=${maxAge}${secure}`,
  ];
  res.setHeader("Set-Cookie", attrs);
}
function clearSessionCookies(res) {
  const secure = process.env.COOKIE_SECURE === "0" ? "" : "; Secure";
  res.setHeader("Set-Cookie", [
    `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0${secure}`,
    `esign_csrf=; Path=/; SameSite=Lax; Max-Age=0${secure}`,
  ]);
}

function asyncRoute(fn) {
  return (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
}

// Pembatas laju persisten di db.json (bertahan setelah restart).
function rateLimit(key, max, windowMs) {
  const t = Date.now();
  const all = (db.data.meta.rate_limits && typeof db.data.meta.rate_limits === "object") ? db.data.meta.rate_limits : {};
  let b = all[key];
  if (!b || t - b.start >= windowMs) b = { start: t, count: 0 };
  b.count += 1;
  all[key] = b;
  // Bersihkan entri lama agar db.json tidak tumbuh tanpa batas.
  if (Object.keys(all).length > 500) {
    for (const k of Object.keys(all)) if (t - all[k].start > 24 * 3600_000) delete all[k];
  }
  db.data.meta.rate_limits = all;
  db.save();
  return { allowed: b.count <= max, retryAfter: Math.max(0, Math.ceil((b.start + windowMs - t) / 1000)) };
}
function loginGuard(ip) {
  return rateLimit(`login:ip:${ip || "unknown"}`, 30, 15 * 60_000).allowed ? 0 : 900;
}
function loginFailed(ip) {
  const r = rateLimit("login:fail:global", 10, 15 * 60_000);
  return r.allowed ? 0 : r.retryAfter;
}
function loginSuccess(ip) { /* kegagalan tidak direset otomatis; jendela 15 menit */ }

// Unggahan streaming ke disk (Fase 3.8): berkas tidak pernah ditampung penuh
// di memori; direktori sementara dibuat 0700 dan dibersihkan setelah respons.
const fsp = require("node:fs/promises");
const IS_PROD = process.env.NODE_ENV === "production";
if (IS_PROD && !process.env.UPLOAD_TMP_DIR) {
  throw new Error("UPLOAD_TMP_DIR wajib diatur saat NODE_ENV=production (jangan pakai /tmp).");
}
const UPLOAD_TMP_DIR = process.env.UPLOAD_TMP_DIR || path.join(require("node:os").tmpdir(), "esign-uploads");
fs.mkdirSync(UPLOAD_TMP_DIR, { recursive: true, mode: 0o700 });
// `mode` hanya berlaku saat direktori dibuat; verifikasi direktori yang sudah ada
// agar bukan symlink, milik user ini, dan tidak dapat diakses user lain (SEC-K14-01).
{
  const st = fs.lstatSync(UPLOAD_TMP_DIR);
  const uid = typeof process.getuid === "function" ? process.getuid() : st.uid;
  if (!st.isDirectory() || st.isSymbolicLink() || st.uid !== uid || (st.mode & 0o077) !== 0) {
    throw new Error(`Direktori unggahan tidak aman: ${UPLOAD_TMP_DIR} (harus direktori biasa milik sendiri, mode 0700).`);
  }
}

/**
 * Sapu sisa unggahan dari proses yang mati mendadak (mis. crash/OOM). Berkas
 * lebih tua dari 6 jam dihapus saat start; berkas aktif selalu jauh lebih muda.
 */
function pruneStaleUploads(maxAgeMs = 6 * 3600 * 1000) {
  let removed = 0;
  try {
    const now = Date.now();
    for (const name of fs.readdirSync(UPLOAD_TMP_DIR)) {
      if (!name.startsWith("up-")) continue;
      const full = path.join(UPLOAD_TMP_DIR, name);
      try {
        if (now - fs.statSync(full).mtimeMs > maxAgeMs) { fs.unlinkSync(full); removed += 1; }
      } catch { /* diabaikan */ }
    }
  } catch { /* direktori belum ada / tidak terbaca */ }
  if (removed) console.log(`[upload] ${removed} berkas sementara lama dibersihkan`);
}
pruneStaleUploads();

const upload = multer({
  storage: multer.diskStorage({
    destination: (_req, _file, cb) => cb(null, UPLOAD_TMP_DIR),
    filename: (_req, _file, cb) => cb(null, `up-${crypto.randomBytes(16).toString("hex")}.pdf`),
  }),
  limits: { fileSize: 25 * 1024 * 1024, files: 1, fields: 24, parts: 30, fieldSize: 64 * 1024 },
});

// Batas unggahan: 10/menit per IP + maksimal 6 unggahan bersamaan (SEC-K14-04).
let activeUploads = 0;
const MAX_ACTIVE_UPLOADS = 6;
function uploadGuard(req, res, next) {
  if (activeUploads >= MAX_ACTIVE_UPLOADS) {
    return res.status(429).json({ error: { code: "upload_busy", message: "Terlalu banyak unggahan bersamaan. Coba lagi sebentar." } });
  }
  const apiKeyId = req.apiKey && req.apiKey.id;
  // Kuota sudah habis: tolak sebelum body multipart ditulis ke disk.
  const pre = quota.precheck({ ownerId: apiKeyId || null });
  if (!pre.ok) {
    return res.status(413).json(quota.errorBody(pre));
  }
  // Portal (sesi): 10/menit per IP. API v1: 60/menit per kunci agar klien di balik NAT bersama tidak saling mengunci.
  const max = apiKeyId ? 60 : 10;
  const key = apiKeyId ? `upload:api:${apiKeyId}` : `upload:ip:${req.ip || "unknown"}`;
  const rl = rateLimit(key, max, 60_000);
  if (!rl.allowed) {
    res.setHeader("Retry-After", String(rl.retryAfter));
    return res.status(429).json({ error: { code: "rate_limited", message: `Batas ${max} unggahan/menit. Coba lagi dalam ${rl.retryAfter} detik.` } });
  }
  activeUploads += 1;
  let released = false;
  const release = () => { if (!released) { released = true; activeUploads -= 1; } };
  res.on("finish", release);
  res.on("close", release);
  next();
}

/** Hapus berkas sementara setelah respons selesai/ditutup. */
const uploadCleanup = (req, _res, next) => {
  const done = () => { if (req.file && req.file.path) fsp.unlink(req.file.path).catch(() => {}); };
  _res.on("finish", done);
  _res.on("close", done);
  next();
};

/**
 * Validasi unggahan PDF dari disk: cek 5 byte awal (`%PDF-`) dan hitung
 * SHA-256 secara streaming (tanpa memuat isi berkas ke memori).
 */
async function inspectPdfUpload(file) {
  if (!file || !file.path) return { ok: false };
  let fh;
  try {
    fh = await fsp.open(file.path, "r");
  } catch {
    return { ok: false };
  }
  try {
    const st = await fh.stat();
    if (!st.isFile() || st.size < 5) return { ok: false };
    if (typeof file.size === "number" && st.size !== file.size) return { ok: false };
    const head = Buffer.alloc(5);
    await fh.read(head, 0, 5, 0);
    if (head.toString("latin1") !== "%PDF-") return { ok: false };
    const hash = crypto.createHash("sha256");
    await new Promise((resolve, reject) => {
      const stream = fh.createReadStream({ start: 0, autoClose: false });
      stream.on("data", (chunk) => hash.update(chunk));
      stream.on("end", resolve);
      stream.on("error", reject);
    });
    return { ok: true, sha256: hash.digest("hex"), size: st.size };
  } catch {
    return { ok: false };
  } finally {
    await fh.close().catch(() => {});
  }
}

/* --------------------------------------------------------------- webhook */

// Rate limit persisten per IP untuk endpoint webhook (anti-flood).
app.use("/api/webhook/resmi", (req, res, next) => {
  if (!rateLimit(`webhook:ip:${req.ip || "unknown"}`, 120, 60_000).allowed) {
    return res.status(429).json({ error: { code: "rate_limited" } });
  }
  return next();
});

// Harus didaftarkan sebelum express.json agar body mentah tetap utuh untuk HMAC.
app.post("/api/webhook/resmi", express.raw({ type: "*/*", limit: "5mb" }), (req, res) => {
  const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.from("");
  const sigHeader = req.get("X-Resmi-Signature") || "";

  // Fail-closed: tanpa secret webhook, endpoint ditolak total.
  if (!WEBHOOK_SECRET) {
    return res.status(503).json({ error: { code: "webhook_not_configured" } });
  }

  const parts = Object.fromEntries(sigHeader.split(",").map((p) => p.split("=")));
  const expected = crypto.createHmac("sha256", WEBHOOK_SECRET).update(`${parts.t}.${raw}`).digest("hex");
  const ok =
    typeof parts.v1 === "string" &&
    parts.v1.length === expected.length &&
    crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(parts.v1)) &&
    Math.abs(Date.now() / 1000 - Number(parts.t)) <= 300;
  if (!ok) return res.status(400).json({ error: { code: "invalid_signature" } });

  let payload;
  try {
    payload = JSON.parse(raw.toString("utf8"));
  } catch {
    return res.status(400).json({ error: { code: "invalid_json" } });
  }

  // Dedupe/replay: event bertanda tangan yang sama tidak diproses ulang.
  const payloadHash = crypto.createHash("sha256").update(raw).digest("hex");
  const eventId = (payload && payload.id) ? String(payload.id) : `resmi:${payloadHash}`;
  const claimed = claimWebhookEvent(eventId, payloadHash);
  if (!claimed) return res.json({ received: true, duplicate: true });

  try {
    handleWebhook(payload);
  } catch (err) {
    releaseWebhookEvent(eventId);
    console.error("[webhook] gagal memproses:", err.message);
    return res.status(500).json({ error: { code: "webhook_failed" } });
  }
  res.json({ received: true });
});

/* Jejak webhook masuk untuk dedupe/replay (disimpan di db.json → meta). */
const WEBHOOK_EVENTS_TTL_MS = 7 * 24 * 3600 * 1000;

function webhookEvents() {
  if (!db.data.meta.webhook_events || typeof db.data.meta.webhook_events !== "object") {
    db.data.meta.webhook_events = {};
  }
  return db.data.meta.webhook_events;
}

function claimWebhookEvent(eventId, payloadHash) {
  const events = webhookEvents();
  const nowMs = Date.now();
  if (Math.random() < 0.01) {
    for (const [k, v] of Object.entries(events)) {
      if (!v || Number(v.received_at) < nowMs - WEBHOOK_EVENTS_TTL_MS) delete events[k];
    }
  }
  if (events[eventId]) return false;
  events[eventId] = { received_at: nowMs, payload_hash: payloadHash };
  db.save();
  return true;
}

function releaseWebhookEvent(eventId) {
  const events = webhookEvents();
  if (events[eventId]) {
    delete events[eventId];
    db.save();
  }
}

function handleWebhook(payload) {
  const { event, data } = payload || {};
  if (!event || !data || !data.id) return;

  if (event.startsWith("emeterai.")) {
    const existing = db.getJob(data.id);
    if (existing) {
      const updated = db.upsertJob({ id: data.id, status: data.status, serial_number: data.serial_number || null, error: data.error || null, updated_at: new Date().toISOString() });
      events.maybeJob(existing.status, updated);
    }
  } else if (event.startsWith("document.") || event.startsWith("signer.")) {
    const doc = data.document || data;
    if (doc && doc.id) {
      const existing = db.getDocument(doc.id);
      if (existing) {
        const updated = db.upsertDocument({ id: doc.id, status: doc.status || existing.status, verification: doc.verification || existing.verification, signers: doc.signers || existing.signers, updated_at: new Date().toISOString() });
        events.maybeDoc(existing.status, updated);
      }
    }
  }
}

/* ------------------------------------------------------------------ auth */

app.post("/api/login", express.json({ limit: "20kb" }), (req, res) => {
  const ip = req.ip || "unknown";
  const wait = loginGuard(ip);
  if (wait > 0) {
    return res.status(429).json({ error: { code: "rate_limited", message: `Terlalu banyak percobaan. Coba lagi dalam ${wait} detik.` } });
  }
  const password = typeof req.body?.password === "string" ? req.body.password : "";
  const expected = AUTH_PASSWORD;
  const ok =
    expected &&
    password.length === expected.length &&
    crypto.timingSafeEqual(Buffer.from(password), Buffer.from(expected));
  if (!ok) {
    const waitFail = loginFailed(ip);
    if (waitFail > 0) {
      return res.status(429).json({ error: { code: "rate_limited", message: `Terlalu banyak percobaan. Coba lagi dalam ${waitFail} detik.` } });
    }
    return res.status(401).json({ error: { code: "invalid_credentials", message: "Kata sandi salah." } });
  }
  loginSuccess(ip);
  setSessionCookie(res, SESSION_TTL);
  res.json({ ok: true });
});

app.post("/api/logout", (req, res) => {
  clearSessionCookies(res);
  res.json({ ok: true });
});

app.get("/api/session", (req, res) => {
  res.json({ authenticated: Boolean(authFrom(req)), app: APP_NAME, publicUrl: PUBLIC_URL });
});

/* ------------------------------------------------------- API publik (v1) */

const apiHelpers = {
  cleanText,
  isPdf,
  inspectPdfUpload,
  uploadCleanup,
  jobView,
  documentView,
  sha256,
  storeFile: (name, buffer) => db.saveFile(name, buffer),
  storeFileCopy: (name, srcPath) => db.saveFileCopy(name, srcPath),
  uploadGuard,
  quota,
  findJobForOwner: (ownerId, id) => {
    const record = db.getJob(id);
    return record && record.owner === ownerId ? record : null;
  },
  findDocForOwner: (ownerId, id) => {
    const record = db.getDocument(id);
    return record && record.owner === ownerId ? record : null;
  },
};

app.use("/api/v1", api.createApiRouter({ db, resmi, events, upload, helpers: apiHelpers }));

/* ------------------------------------------------------------------- api */

app.use("/api", requireAuth);
// CSRF double-submit untuk permintaan ber-cookie (API key di /api/v1 tidak terkena).
app.use("/api", (req, res, next) => {
  if (!["POST", "PUT", "PATCH", "DELETE"].includes(req.method)) return next();
  if (req.path === "/login") return next();
  const cookies = parseCookies(req.headers.cookie);
  if (!cookies[SESSION_COOKIE]) return next();
  const fetchSite = String(req.get("sec-fetch-site") || "").toLowerCase();
  if (fetchSite === "cross-site") {
    return res.status(403).json({ error: { code: "csrf_origin", message: "Permintaan lintas situs ditolak." } });
  }
  const origin = req.get("origin");
  if (origin) {
    let hostOk = false;
    try { hostOk = new URL(origin).host === req.get("host"); } catch { hostOk = false; }
    if (!hostOk) {
      return res.status(403).json({ error: { code: "csrf_origin", message: "Origin tidak diizinkan." } });
    }
  }
  const header = req.get("x-csrf-token") || "";
  if (!cookies.esign_csrf || header !== cookies.esign_csrf) {
    return res.status(403).json({ error: { code: "csrf_invalid", message: "Token CSRF tidak valid. Muat ulang halaman." } });
  }
  return next();
});
app.use("/api", express.json({ limit: "1mb" }));

let infoCache = { at: 0, value: null };
let typesCache = { at: 0, value: null };

app.get(
  "/api/info",
  asyncRoute(async (req, res) => {
    const now = Date.now();
    if (!infoCache.value || now - infoCache.at > 60_000) {
      infoCache = { at: now, value: (await resmi.info()).data };
    }
    if (!typesCache.value || now - typesCache.at > 6 * 3600_000) {
      typesCache = { at: now, value: (await resmi.documentTypes()).data };
    }
    res.json({ info: infoCache.value, documentTypes: typesCache.value, apiBase: resmi.API_BASE });
  })
);

app.get("/api/stats", (req, res) => {
  const jobs = db.listJobs();
  const docs = db.listDocuments();
  const count = (arr, fn) => arr.filter(fn).length;
  res.json({
    documents: {
      total: docs.length,
      pending: count(docs, (d) => ["pending", "in_progress"].includes(d.status)),
      completed: count(docs, (d) => d.status === "completed"),
      declined: count(docs, (d) => d.status === "declined"),
      cancelled: count(docs, (d) => d.status === "cancelled"),
    },
    emeterai: {
      total: jobs.length,
      stamped: count(jobs, (j) => j.status === "stamped"),
      processing: count(jobs, (j) => ["queued", "processing"].includes(j.status)),
      failed: count(jobs, (j) => j.status === "failed"),
    },
    storage: "lokal (JSON)",
    storage_quota: quota.snapshot(),
  });
});

/* ------------------------------------------------------------ kunci API */

function keyView(k) {
  const hook = (db.data.webhooks || []).find((w) => w.key_id === k.id);
  const lastDelivery = (db.data.deliveries || []).filter((d) => d.key_id === k.id).slice(-1)[0] || null;
  return {
    id: k.id,
    name: k.name,
    prefix: k.prefix,
    mode: k.mode,
    scopes: k.scopes,
    active: k.active !== false,
    created_at: k.created_at,
    last_used_at: k.last_used_at || null,
    request_count: k.request_count || 0,
    webhook: hook
      ? { id: hook.id, url: hook.url, events: hook.events, active: hook.active !== false, secret: hook.secret, last_delivery: hook.last_delivery || null }
      : null,
    last_delivery: lastDelivery,
  };
}

app.get("/api/keys", (req, res) => {
  res.json({ data: (db.data.apiKeys || []).map(keyView), rate_limit: api.RATE_LIMIT, base_url: `${PUBLIC_URL || ""}/api/v1` });
});

app.post("/api/keys", (req, res) => {
  const name = cleanText(req.body?.name, 60);
  if (!name) return res.status(400).json({ error: { code: "invalid_name", message: "Nama kunci wajib diisi." } });
  const scopes = (Array.isArray(req.body?.scopes) ? req.body.scopes : []).filter((s) => ["esign", "emeterai"].includes(s));
  if (!scopes.length) return res.status(400).json({ error: { code: "invalid_scopes", message: "Pilih minimal satu akses (esign / emeterai)." } });
  if ((db.data.apiKeys || []).length >= 10) {
    return res.status(400).json({ error: { code: "key_limit", message: "Maksimal 10 kunci API aktif." } });
  }

  const { plain, hash, prefix, mode } = api.generateKey();
  const key = {
    id: `key_${crypto.randomUUID()}`,
    name,
    prefix,
    hash,
    mode,
    scopes: [...new Set(scopes)],
    active: true,
    created_at: new Date().toISOString(),
    last_used_at: null,
    request_count: 0,
  };
  db.data.apiKeys.push(key);
  db.save();
  res.status(201).json({ data: keyView(key), plain_key: plain });
});

app.delete("/api/keys/:id", (req, res) => {
  const key = (db.data.apiKeys || []).find((k) => k.id === req.params.id);
  if (!key) return res.status(404).json({ error: { code: "not_found", message: "Kunci API tidak ditemukan." } });
  key.active = false;
  (db.data.webhooks || []).forEach((w) => {
    if (w.key_id === key.id) w.active = false;
  });
  db.save();
  res.json({ data: keyView(key) });
});

function validateWebhookUrl(raw) {
  try {
    const url = new URL(raw);
    const host = url.hostname;
    const isLoopback = host === "localhost" || host === "127.0.0.1" || host === "[::1]";
    const allowLoopback = process.env.NODE_ENV !== "production" || process.env.ALLOW_WEBHOOK_LOCALHOST === "1";
    if (isLoopback) {
      if (!allowLoopback) return null;
      if (url.protocol !== "https:" && url.protocol !== "http:") return null;
      return url.toString();
    }
    if (url.protocol !== "https:") return null;
    const allowed = host === "tristan.center" || host.endsWith(".tristan.center");
    return allowed ? url.toString() : null;
  } catch {
    return null;
  }
}

app.put("/api/keys/:id/webhook", (req, res) => {
  const key = (db.data.apiKeys || []).find((k) => k.id === req.params.id && k.active !== false);
  if (!key) return res.status(404).json({ error: { code: "not_found", message: "Kunci API tidak ditemukan." } });
  const url = validateWebhookUrl(cleanText(req.body?.url, 300));
  if (!url) {
    return res.status(400).json({ error: { code: "invalid_url", message: "URL harus https:// pada domain tristan.center atau localhost." } });
  }
  const allowedEvents = ["emeterai.stamped", "emeterai.failed", "document.completed", "document.declined", "document.cancelled"];
  let eventsList = Array.isArray(req.body?.events) ? req.body.events.filter((e) => allowedEvents.includes(e)) : [];
  if (!eventsList.length) eventsList = ["*"];

  let hook = (db.data.webhooks || []).find((w) => w.key_id === key.id);
  if (!hook) {
    hook = {
      id: `wh_${crypto.randomUUID()}`,
      key_id: key.id,
      secret: `whsec_${crypto.randomBytes(24).toString("hex")}`,
      created_at: new Date().toISOString(),
      last_delivery: null,
    };
    db.data.webhooks.push(hook);
  }
  hook.url = url;
  hook.events = eventsList;
  hook.active = true;
  db.save();
  res.json({ data: { id: hook.id, url: hook.url, events: hook.events, secret: hook.secret, active: true } });
});

app.delete("/api/keys/:id/webhook", (req, res) => {
  const hook = (db.data.webhooks || []).find((w) => w.key_id === req.params.id);
  if (!hook) return res.status(404).json({ error: { code: "not_found", message: "Webhook belum diatur." } });
  hook.active = false;
  db.save();
  res.json({ ok: true });
});

app.post("/api/keys/:id/webhook/test", (req, res) => {
  const hook = (db.data.webhooks || []).find((w) => w.key_id === req.params.id && w.active !== false);
  if (!hook) return res.status(404).json({ error: { code: "not_found", message: "Webhook belum diatur." } });
  events.deliver(hook, "webhook.test", { message: "Uji webhook dari Tristan Tanda Tangan Elektronik.", at: new Date().toISOString() });
  res.json({ ok: true });
});

/* e-Meterai */

function jobView(record) {
  return {
    id: record.id,
    status: record.status,
    document_type: record.document_type,
    document_number: record.document_number,
    page: record.page,
    corner: record.corner,
    filename: record.filename,
    page_count: record.page_count,
    serial_number: record.serial_number || null,
    price_idr: record.price_idr,
    mode: record.mode,
    error: record.error || null,
    created_at: record.created_at,
    completed_at: record.completed_at || null,
    has_file: db.hasFile(db.fileName("meterai", record.id)),
  };
}

app.get("/api/emeterai", (req, res) => {
  res.json({ data: db.listJobs().map(jobView) });
});

app.post(
  "/api/emeterai",
  uploadGuard,
  upload.single("file"),
  uploadCleanup,
  asyncRoute(async (req, res) => {
    if (!req.file) {
      return res.status(400).json({ error: { code: "file_required", message: "Unggah berkas PDF yang valid." } });
    }
    const pdf = await inspectPdfUpload(req.file);
    if (!pdf.ok) {
      return res.status(400).json({ error: { code: "file_required", message: "Unggah berkas PDF yang valid." } });
    }
    const documentType = cleanText(req.body.document_type, 120);
    if (!documentType) {
      return res.status(400).json({ error: { code: "invalid_document_type", message: "Jenis dokumen wajib dipilih." } });
    }
    const documentNumber = cleanText(req.body.document_number, 100) || undefined;
    const page = Math.max(1, parseInt(req.body.page, 10) || 1);
    const corner = ["bottom_right", "bottom_left", "top_right", "top_left"].includes(req.body.corner) ? req.body.corner : "bottom_right";
    const externalRef = cleanText(req.body.external_ref, 100) || undefined;
    const idempotencyKey = documentNumber ? `esign-${documentNumber}-${pdf.sha256.slice(0, 16)}` : crypto.randomUUID();

    const quotaCheck = quota.check({ addBytes: pdf.size });
    if (!quotaCheck.ok) return res.status(413).json(quota.errorBody(quotaCheck));

    const result = await resmi.createEmeterai({
      file: req.file,
      filename: cleanText(req.file.originalname, 120) || "dokumen.pdf",
      documentType,
      documentNumber,
      page,
      corner,
      externalRef,
      idempotencyKey,
    });

    const data = result.data;
    await db.saveFileCopy(db.fileName("meterai-orig", data.id), req.file.path);
    const record = db.upsertJob({
      id: data.id,
      kind: "emeterai",
      status: data.status,
      mode: data.mode,
      document_type: data.document_type,
      document_number: data.document_number || null,
      page: data.position?.page || page,
      corner: data.position?.corner || corner,
      filename: data.filename || req.file.originalname,
      page_count: data.page_count || null,
      serial_number: data.serial_number || null,
      price_idr: data.price_idr || 0,
      error: data.error || null,
      external_ref: data.external_ref || externalRef || null,
      created_at: data.created_at || new Date().toISOString(),
      completed_at: data.completed_at || null,
      updated_at: new Date().toISOString(),
    });

    res.status(202).json({ data: jobView(record), replay: Boolean(result.replay) });
  })
);

app.get(
  "/api/emeterai/:id",
  asyncRoute(async (req, res) => {
    const record = db.getJob(req.params.id);
    if (!record) return res.status(404).json({ error: { code: "not_found", message: "Job tidak ditemukan." } });
    const data = (await resmi.getEmeterai(record.id)).data;
    const updated = db.upsertJob({
      ...record,
      status: data.status,
      serial_number: data.serial_number || null,
      completed_at: data.completed_at || null,
      error: data.error || null,
      updated_at: new Date().toISOString(),
    });
    events.maybeJob(record.status, updated);
    res.json({ data: jobView(updated) });
  })
);

app.get(
  "/api/emeterai/:id/file",
  asyncRoute(async (req, res) => {
    const record = db.getJob(req.params.id);
    if (!record) return res.status(404).json({ error: { code: "not_found", message: "Job tidak ditemukan." } });
    const name = db.fileName("meterai", record.id);
    if (!db.hasFile(name)) {
      if (record.status !== "stamped") {
        return res.status(409).json({ error: { code: "not_ready", message: "Dokumen belum selesai dibubuhi meterai." } });
      }
      const file = await resmi.getEmeteraiFile(record.id);
      db.saveFile(name, file.buffer);
    }
    res.type(mimePdf);
    res.setHeader("Content-Disposition", `attachment; filename="bermeterai-${record.id.slice(0, 8)}.pdf"`);
    res.send(db.readFile(name));
  })
);

/* e-Sign */

function documentView(record) {
  const data = record.raw || {};
  const signers = (record.signers || data.signers || []).map((s) => ({
    id: s.id,
    name: s.name,
    email: s.email,
    order: s.order,
    status: s.status,
    role: s.role,
    sign_url: s.sign_url || null,
  }));
  return {
    id: record.id,
    title: record.title,
    status: record.status,
    mode: record.mode,
    signing_order: record.signing_order,
    created_at: record.created_at,
    updated_at: record.updated_at,
    completed_at: record.completed_at || null,
    expires_at: record.expires_at || null,
    signers,
    emeterai: record.emeterai || null,
    verification: record.verification || null,
    decline_reason: record.decline_reason || null,
    has_file: db.hasFile(db.fileName("doc", record.id)),
  };
}

app.get("/api/documents", (req, res) => {
  res.json({ data: db.listDocuments().map(documentView) });
});

app.post(
  "/api/documents",
  uploadGuard,
  upload.single("file"),
  uploadCleanup,
  asyncRoute(async (req, res) => {
    if (!req.file) {
      return res.status(400).json({ error: { code: "file_required", message: "Unggah berkas PDF yang valid." } });
    }
    const pdf = await inspectPdfUpload(req.file);
    if (!pdf.ok) {
      return res.status(400).json({ error: { code: "file_required", message: "Unggah berkas PDF yang valid." } });
    }
    const title = cleanText(req.body.title, 200);
    if (!title) return res.status(400).json({ error: { code: "invalid_title", message: "Judul dokumen wajib diisi." } });

    let signers;
    try {
      signers = JSON.parse(req.body.signers || "[]");
    } catch {
      return res.status(400).json({ error: { code: "invalid_signers", message: "Format penanda tangan tidak valid." } });
    }
    if (!Array.isArray(signers) || signers.length < 1 || signers.length > 20) {
      return res.status(400).json({ error: { code: "invalid_signers", message: "Isi 1–20 penanda tangan." } });
    }
    signers = signers.map((s, i) => {
      const name = cleanText(s?.name, 120);
      const email = cleanText(s?.email, 180);
      if (!name || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) {
        const err = new Error(`Penanda tangan #${i + 1}: nama dan email wajib valid.`);
        err.code = "invalid_signers";
        err.status = 400;
        throw err;
      }
      const item = { name, email, role: s.role === "approver" ? "approver" : "signer" };
      const phone = cleanText(s?.phone, 30);
      if (phone) item.phone = phone.replace(/[^\d+]/g, "");
      const auth = ["email_otp", "whatsapp_otp", "none"].includes(s?.auth) ? s.auth : "email_otp";
      item.auth = auth === "whatsapp_otp" && !item.phone ? "email_otp" : auth;
      const order = parseInt(s?.order, 10);
      item.order = Number.isFinite(order) && order > 0 ? order : i + 1;
      return item;
    });

    let fields = [];
    if (req.body.fields) {
      try {
        fields = JSON.parse(req.body.fields);
      } catch {
        return res.status(400).json({ error: { code: "invalid_fields", message: "Format posisi tanda tangan tidak valid." } });
      }
      if (!Array.isArray(fields)) fields = [];
    }

    let emeterai;
    if (req.body.use_emeterai === "1" || req.body.use_emeterai === "true") {
      const documentType = cleanText(req.body.emeterai_document_type, 120);
      if (!documentType) {
        return res.status(400).json({ error: { code: "invalid_document_type", message: "Jenis dokumen meterai wajib dipilih." } });
      }
      emeterai = { document_type: documentType };
      const num = cleanText(req.body.emeterai_document_number, 100);
      if (num) emeterai.document_number = num;
      const page = parseInt(req.body.emeterai_page, 10);
      if (Number.isFinite(page) && page > 0) emeterai.page = page;
      if (["bottom_right", "bottom_left", "top_right", "top_left"].includes(req.body.emeterai_corner)) {
        emeterai.corner = req.body.emeterai_corner;
      }
    }

    const signingOrder = req.body.signing_order === "sequential" ? "sequential" : "parallel";
    const message = cleanText(req.body.message, 1000) || undefined;
    const expiresIn = Math.min(90, Math.max(1, parseInt(req.body.expires_in_days, 10) || 30));
    const externalRef = cleanText(req.body.external_ref, 100) || undefined;

    const quotaCheck = quota.check({ addBytes: pdf.size });
    if (!quotaCheck.ok) return res.status(413).json(quota.errorBody(quotaCheck));

    const result = await resmi.createDocument({
      file: req.file,
      filename: cleanText(req.file.originalname, 120) || "dokumen.pdf",
      title,
      signers,
      fields,
      emeterai,
      signingOrder,
      message,
      expiresInDays: expiresIn,
      externalRef,
      idempotencyKey: crypto.randomUUID(),
    });

    const data = result.data;
    await db.saveFileCopy(db.fileName("doc-orig", data.id), req.file.path);
    const record = db.upsertDocument({
      id: data.id,
      title: data.title || title,
      status: data.status || "pending",
      mode: data.mode,
      signing_order: data.signing_order || signingOrder,
      signers: data.signers || [],
      emeterai: data.emeterai || null,
      verification: data.verification || null,
      created_at: data.created_at || new Date().toISOString(),
      updated_at: new Date().toISOString(),
      expires_at: data.expires_at || null,
      raw: data,
    });

    res.status(201).json({ data: documentView(record), replay: Boolean(result.replay) });
  })
);

app.get(
  "/api/documents/:id",
  asyncRoute(async (req, res) => {
    const record = db.getDocument(req.params.id);
    if (!record) return res.status(404).json({ error: { code: "not_found", message: "Dokumen tidak ditemukan." } });
    if (["completed", "declined", "cancelled"].includes(record.status)) {
      return res.json({ data: documentView(record) });
    }
    try {
      const data = (await resmi.getDocument(record.id)).data;
      const updated = db.upsertDocument({
        ...record,
        status: data.status || record.status,
        signers: data.signers || record.signers,
        emeterai: data.emeterai || record.emeterai,
        verification: data.verification || record.verification,
        completed_at: data.completed_at || record.completed_at || null,
        decline_reason: data.decline_reason || null,
        updated_at: new Date().toISOString(),
        raw: { ...(record.raw || {}), ...data },
      });
      events.maybeDoc(record.status, updated);
      return res.json({ data: documentView(updated) });
    } catch (err) {
      if (err instanceof resmi.ResmiError && err.status === 502) {
        return res.json({ data: documentView(record), stale: true });
      }
      throw err;
    }
  })
);

app.get(
  "/api/documents/:id/file",
  asyncRoute(async (req, res) => {
    const record = db.getDocument(req.params.id);
    if (!record) return res.status(404).json({ error: { code: "not_found", message: "Dokumen tidak ditemukan." } });
    const type = req.query.type === "original" ? "original" : undefined;
    const name = type === "original" ? db.fileName("doc-orig", record.id) : db.fileName("doc", record.id);
    if (!db.hasFile(name)) {
      if (type !== "original" && record.status !== "completed") {
        return res.status(409).json({ error: { code: "not_ready", message: "Dokumen belum selesai ditandatangani." } });
      }
      const file = await resmi.getDocumentFile(record.id, type);
      db.saveFile(name, file.buffer);
    }
    res.type(mimePdf);
    const label = type === "original" ? "asli" : "final";
    res.setHeader("Content-Disposition", `attachment; filename="${label}-${record.id.slice(0, 8)}.pdf"`);
    res.send(db.readFile(name));
  })
);

app.post(
  "/api/documents/:id/cancel",
  asyncRoute(async (req, res) => {
    const record = db.getDocument(req.params.id);
    if (!record) return res.status(404).json({ error: { code: "not_found", message: "Dokumen tidak ditemukan." } });
    const reason = cleanText(req.body?.reason, 300) || undefined;
    await resmi.cancelDocument(record.id, reason);
    const updated = db.upsertDocument({ ...record, status: "cancelled", updated_at: new Date().toISOString() });
    events.maybeDoc(record.status, updated);
    res.json({ data: documentView(updated) });
  })
);

app.post(
  "/api/documents/:id/signers/:signerId/link",
  asyncRoute(async (req, res) => {
    const record = db.getDocument(req.params.id);
    if (!record) return res.status(404).json({ error: { code: "not_found", message: "Dokumen tidak ditemukan." } });
    const result = await resmi.reissueLink(record.id, req.params.signerId);
    const signUrl = result?.data?.sign_url || result?.sign_url;
    const signers = (record.signers || []).map((s) => (s.id === req.params.signerId ? { ...s, sign_url: signUrl || s.sign_url } : s));
    const updated = db.upsertDocument({ ...record, signers, updated_at: new Date().toISOString() });
    res.json({ data: documentView(updated) });
  })
);

/* ------------------------------------------------------------- halaman ui */

app.get("/health", (req, res) => {
  res.json({ status: true, app: APP_NAME, storage: db.backend, time: new Date().toISOString() });
});

app.get("/login", (req, res) => {
  res.sendFile(path.join(__dirname, "public", "login.html"));
});

app.get("/", requirePage, (req, res) => {
  res.sendFile(path.join(__dirname, "public", "index.html"));
});

// Alias aditif dokumen hukum publik (tanpa autentikasi/redirect tertutup).
app.get("/kebijakan-privasi", (_req, res) => res.redirect(301, "/kebijakan-privasi.html"));
app.get("/ketentuan-layanan", (_req, res) => res.redirect(301, "/ketentuan-layanan.html"));

app.use(express.static(path.join(__dirname, "public"), { index: false, etag: true, maxAge: 0 }));

app.use((req, res, next) => {
  if (req.path.startsWith("/api/")) {
    return res.status(404).json({ error: { code: "not_found", message: "Endpoint tidak ditemukan." } });
  }
  next();
});

/* ---------------------------------------------------------------- errors */

app.use((err, req, res, next) => {
  if (err instanceof multer.MulterError) {
    const message = err.code === "LIMIT_FILE_SIZE" ? "Berkas melebihi 25 MB." : `Unggahan gagal: ${err.message}`;
    return res.status(413).json({ error: { code: "file_too_large", message } });
  }
  if (err instanceof resmi.ResmiError) {
    const status = err.status >= 400 && err.status < 600 ? err.status : 502;
    if (status >= 500) console.error("[resmi]", err.code, err.message);
    return res.status(status).json({ error: { code: err.code, message: err.message } });
  }
  if (err && err.status && err.code) {
    return res.status(err.status).json({ error: { code: err.code, message: err.message } });
  }
  console.error("[error]", err);
  res.status(500).json({ error: { code: "internal_error", message: "Terjadi kesalahan di server." } });
});

app.listen(PORT, BIND, () => {
  console.log(`${APP_NAME} berjalan di http://${BIND}:${PORT}`);
  console.log(`Data: ${DATA_DIR} · API Resmi.ID: ${resmi.API_BASE} · mode kunci: ${(process.env.RESMI_API_KEY || "").split("_").slice(0, 2).join("_") || "-"}`);
  if (quota.enabled) {
    const global = quota.globalLimit > 0 ? formatBytes(quota.globalLimit) : "nonaktif";
    const perKey = quota.perKeyLimit > 0 ? formatBytes(quota.perKeyLimit) : "nonaktif";
    console.log(`Kuota penyimpanan: global ${global} · per kunci API ${perKey}`);
  }
});
