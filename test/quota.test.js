"use strict";

/**
 * Uji Fase 3.8: kuota penyimpanan (global + per kunci API) dan pencocokan
 * hash kunci API dengan `timingSafeEqual` yang hanya menghitung kunci aktif.
 *
 * Pemakaian dihitung dari berkas nyata di `<DATA_DIR>/files`. Upstream Resmi.ID
 * diarahkan ke port tertutup sehingga unggahan yang lolos kuota berakhir 502,
 * sedangkan unggahan yang ditolak kuota harus 413 sebelum memanggil upstream.
 *
 *   node --test test/quota.test.js
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { StorageQuota, parseQuotaBytes } = require("../lib/quota");
const { findActiveKeyByRaw, hashKey, safeEqualHash } = require("../lib/api");

const PORT = 3991;
const BASE = `http://127.0.0.1:${PORT}`;
const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "esign-quota-data-"));
const UPLOAD_TMP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "esign-quota-tmp-"));
const PASSWORD = "sandi-uji-kuota-esign";

const KEY_PLAIN = `esk_test_${"a".repeat(48)}`;
const KEY_REVOKED = `esk_test_${"b".repeat(48)}`;
const KEY_NO_FLAG = `esk_test_${"c".repeat(48)}`;

const SIZE_GLOBAL_SEED = 3000;
const SIZE_OWNER_SEED = 700;
const TOTAL_SEED = SIZE_GLOBAL_SEED + SIZE_OWNER_SEED;
const GLOBAL_LIMIT = 10_000;
const PER_KEY_LIMIT = 1024;

let child;

function seedData() {
  fs.mkdirSync(path.join(DATA_DIR, "files"), { recursive: true });
  fs.writeFileSync(path.join(DATA_DIR, "files", "meterai-orig-global-1.pdf"), Buffer.alloc(SIZE_GLOBAL_SEED, 0x20));
  fs.writeFileSync(path.join(DATA_DIR, "files", "meterai-orig-job-owner-1.pdf"), Buffer.alloc(SIZE_OWNER_SEED, 0x20));
  const key = (id, plain, active) => ({
    id,
    name: id,
    prefix: `${plain.slice(0, 14)}…${plain.slice(-4)}`,
    hash: hashKey(plain),
    mode: "test",
    scopes: ["esign", "emeterai"],
    active,
    created_at: "2026-12-01T00:00:00.000Z",
    last_used_at: null,
    request_count: 0,
  });
  const db = {
    jobs: [
      { id: "job-owner-1", owner: "key_uji", status: "stamped", created_at: "2026-12-01T00:00:00.000Z" },
      { id: "job-global-1", status: "stamped", created_at: "2026-11-01T00:00:00.000Z" },
    ],
    documents: [],
    apiKeys: [key("key_uji", KEY_PLAIN, true), key("key_mati", KEY_REVOKED, false)],
    webhooks: [],
    deliveries: [],
    webhook_outbox: [],
    idem: [],
    meta: {},
  };
  fs.writeFileSync(path.join(DATA_DIR, "db.json"), JSON.stringify(db, null, 2));
}

async function waitReady() {
  for (let i = 0; i < 60; i++) {
    try {
      const r = await fetch(`${BASE}/api/session`);
      if (r.ok) return;
    } catch { /* belum siap */ }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error("server esign tidak siap");
}

async function login() {
  const r = await fetch(`${BASE}/api/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ password: PASSWORD }),
  });
  assert.equal(r.status, 200);
  const cookies = (r.headers.getSetCookie?.() || []).map((c) => c.split(";")[0]).join("; ");
  const csrf = /esign_csrf=([^;]+)/.exec(cookies)?.[1] || "";
  return { cookies, csrf };
}

/** PDF minimal dengan ukuran tepat `size` byte (>= 9). */
function pdfOfSize(size) {
  const head = Buffer.from("%PDF-1.4\n");
  assert.ok(size >= head.length);
  return Buffer.concat([head, Buffer.alloc(size - head.length, 0x20)]);
}

function portalForm(size) {
  const form = new FormData();
  form.append("file", new Blob([pdfOfSize(size)], { type: "application/pdf" }), "uji.pdf");
  form.append("document_type", "perjanjian");
  return form;
}

function apiDocumentForm(size) {
  const form = new FormData();
  form.append("file", new Blob([pdfOfSize(size)], { type: "application/pdf" }), "uji.pdf");
  form.append("title", "Dokumen uji kuota");
  form.append("signers", JSON.stringify([{ name: "Uji", email: "uji@contoh.test" }]));
  return form;
}

test.before(async () => {
  seedData();
  child = spawn(process.execPath, ["server.js"], {
    cwd: path.join(__dirname, ".."),
    env: {
      ...process.env,
      DATA_DIR,
      UPLOAD_TMP_DIR,
      PORT: String(PORT),
      BIND: "127.0.0.1",
      ESIGN_PASSWORD: PASSWORD,
      COOKIE_SECURE: "0",
      RESMI_API_KEY: "dk_test_uji",
      RESMI_API_BASE: "http://127.0.0.1:9/api",
      ESIGN_BACKEND: "json",
      UPLOAD_QUOTA_BYTES: String(GLOBAL_LIMIT),
      UPLOAD_QUOTA_BYTES_PER_KEY: String(PER_KEY_LIMIT),
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  await waitReady();
});

test.after(() => {
  if (child) child.kill("SIGKILL");
  fs.rmSync(DATA_DIR, { recursive: true, force: true });
  fs.rmSync(UPLOAD_TMP_DIR, { recursive: true, force: true });
});

/* ------------------------------------------------------------------ unit */

test("kuota nonaktif secara default dan parsing env aman", () => {
  assert.equal(parseQuotaBytes(undefined), 0);
  assert.equal(parseQuotaBytes(""), 0);
  assert.equal(parseQuotaBytes("0"), 0);
  assert.equal(parseQuotaBytes("-5", 0), 0);
  assert.equal(parseQuotaBytes("bukan-angka", 0), 0);
  assert.equal(parseQuotaBytes("2048"), 2048);

  const db = {
    dir: DATA_DIR,
    filesDir: path.join(DATA_DIR, "files"),
    data: { jobs: [], documents: [] },
    fileName: (prefix, id) => `${prefix}-${id}.pdf`,
  };
  const off = new StorageQuota(db, { globalLimit: 0, perKeyLimit: 0 });
  assert.equal(off.enabled, false);
  assert.deepEqual(off.check({ ownerId: "key_uji", addBytes: 10 ** 12 }), { ok: true });
  assert.deepEqual(off.precheck({ ownerId: "key_uji" }), { ok: true });

  // Pemakaian dihitung dari berkas nyata yang di-seed (3000 + 700 byte).
  const seededDb = {
    ...db,
    data: { jobs: [{ id: "job-owner-1", owner: "key_uji" }], documents: [] },
  };
  assert.equal(off.totalUsage(), TOTAL_SEED);
  assert.equal(off.ownerUsage("key_uji"), 0, "tanpa record owner tidak menghitung berkas");
  const seededOff = new StorageQuota(seededDb, { globalLimit: 0, perKeyLimit: 0 });
  assert.equal(seededOff.ownerUsage("key_uji"), SIZE_OWNER_SEED);
  assert.equal(seededOff.ownerUsage("key_lain"), 0);

  const full = new StorageQuota(seededDb, { globalLimit: TOTAL_SEED, perKeyLimit: 0 });
  const preGlobal = full.precheck();
  assert.equal(preGlobal.ok, false);
  assert.equal(preGlobal.scope, "global");
  assert.equal(full.check({ addBytes: 1 }).ok, false);

  const keyFull = new StorageQuota(seededDb, { globalLimit: 0, perKeyLimit: SIZE_OWNER_SEED });
  const preKey = keyFull.precheck({ ownerId: "key_uji" });
  assert.equal(preKey.ok, false);
  assert.equal(preKey.scope, "api_key");
  assert.equal(keyFull.precheck({ ownerId: "key_lain" }).ok, true, "owner lain tidak terpengaruh");
});

test("hanya kunci aktif yang cocok; perbandingan hash memakai timingSafeEqual", () => {
  const keys = [
    { id: "mati", hash: hashKey(KEY_REVOKED), active: false },
    { id: "aktif", hash: hashKey(KEY_PLAIN), active: true },
    { id: "tanpa-flag", hash: hashKey(KEY_NO_FLAG) },
  ];
  assert.equal(findActiveKeyByRaw(KEY_PLAIN, keys)?.id, "aktif");
  assert.equal(findActiveKeyByRaw(KEY_NO_FLAG, keys)?.id, "tanpa-flag");
  assert.equal(findActiveKeyByRaw("esk_test_salah", keys), null);
  assert.equal(findActiveKeyByRaw(KEY_REVOKED, keys), null, "kunci nonaktif tidak boleh cocok");
  assert.equal(findActiveKeyByRaw(KEY_PLAIN, []), null);
  assert.equal(findActiveKeyByRaw("", keys), null);

  assert.equal(safeEqualHash(hashKey(KEY_PLAIN), hashKey(KEY_PLAIN)), true);
  assert.equal(safeEqualHash(hashKey(KEY_PLAIN), hashKey(KEY_REVOKED)), false);
  assert.equal(safeEqualHash("pendek", hashKey(KEY_PLAIN)), false, "panjang beda tidak melempar");
  assert.equal(safeEqualHash(null, hashKey(KEY_PLAIN)), false);
});

/* --------------------------------------------------------------- server */

test("unggahan portal dalam kuota global diteruskan ke upstream (502)", async () => {
  const { cookies, csrf } = await login();
  const r = await fetch(`${BASE}/api/emeterai`, {
    method: "POST",
    headers: { Cookie: cookies, "X-CSRF-Token": csrf },
    body: portalForm(500),
  });
  assert.equal(r.status, 502, "dalam kuota: diteruskan ke Resmi.ID yang tidak dapat dijangkau");
  await new Promise((res) => setTimeout(res, 100));
  assert.deepEqual(fs.readdirSync(UPLOAD_TMP_DIR), [], "berkas sementara dibersihkan");
});

test("unggahan portal melebihi kuota global ditolak 413 sebelum upstream", async () => {
  const { cookies, csrf } = await login();
  const r = await fetch(`${BASE}/api/emeterai`, {
    method: "POST",
    headers: { Cookie: cookies, "X-CSRF-Token": csrf },
    body: portalForm(7000),
  });
  assert.equal(r.status, 413);
  const body = await r.json();
  assert.equal(body.error.code, "storage_quota_exceeded");
  assert.equal(body.error.quota.scope, "global");
  assert.equal(body.error.quota.limit_bytes, GLOBAL_LIMIT);
  assert.equal(body.error.quota.used_bytes, TOTAL_SEED);
  assert.equal(body.error.quota.incoming_bytes, 7000);
  assert.equal(body.error.quota.remaining_bytes, GLOBAL_LIMIT - TOTAL_SEED);
  assert.match(body.error.message, /Kuota penyimpanan server tidak mencukupi/);

  await new Promise((res) => setTimeout(res, 100));
  assert.deepEqual(fs.readdirSync(UPLOAD_TMP_DIR), [], "berkas sementara dibersihkan");
});

test("kuota per kunci API menolak unggahan walau kuota global masih cukup (413)", async () => {
  const r = await fetch(`${BASE}/api/v1/documents`, {
    method: "POST",
    headers: { Authorization: `Bearer ${KEY_PLAIN}` },
    body: apiDocumentForm(500),
  });
  assert.equal(r.status, 413);
  const body = await r.json();
  assert.equal(body.error.code, "storage_quota_exceeded");
  assert.equal(body.error.quota.scope, "api_key");
  assert.equal(body.error.quota.limit_bytes, PER_KEY_LIMIT);
  assert.equal(body.error.quota.used_bytes, SIZE_OWNER_SEED);
  assert.equal(body.error.quota.incoming_bytes, 500);
  assert.match(body.error.message, /Kuota penyimpanan kunci API tidak mencukupi/);
  assert.equal(TOTAL_SEED + 500 < GLOBAL_LIMIT, true, "global memang masih cukup");

  await new Promise((res) => setTimeout(res, 100));
  assert.deepEqual(fs.readdirSync(UPLOAD_TMP_DIR), []);
});

test("kuota per kunci API yang masih cukup diteruskan ke upstream (502)", async () => {
  const me = await fetch(`${BASE}/api/v1/me`, { headers: { Authorization: `Bearer ${KEY_PLAIN}` } });
  assert.equal(me.status, 200);
  const r = await fetch(`${BASE}/api/v1/documents`, {
    method: "POST",
    headers: { Authorization: `Bearer ${KEY_PLAIN}` },
    body: apiDocumentForm(100),
  });
  assert.equal(r.status, 502, "pemakaian 700 + 100 = 800 <= 1024 byte");
});

test("kunci nonaktif ditolak 401 dan request_count tidak bertambah", async () => {
  const r = await fetch(`${BASE}/api/v1/me`, { headers: { Authorization: `Bearer ${KEY_REVOKED}` } });
  assert.equal(r.status, 401);
  const body = await r.json();
  assert.equal(body.error.code, "invalid_key");

  const disk = JSON.parse(fs.readFileSync(path.join(DATA_DIR, "db.json"), "utf8"));
  const revoked = disk.apiKeys.find((k) => k.id === "key_mati");
  assert.equal(revoked.request_count, 0, "kunci nonaktif tidak dihitung");
});
