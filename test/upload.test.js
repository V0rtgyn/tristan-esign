"use strict";

/**
 * Uji Fase 3.8: unggahan PDF dialirkan ke disk (bukan memoryStorage),
 * divalidasi dari disk (magic byte + SHA-256 streaming), dan berkas
 * sementara dibersihkan setelah respons. Upstream Resmi.ID dicegah dengan
 * RESMI_API_BASE yang tidak dapat dijangkau.
 *
 *   node --test test/upload.test.js
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const PORT = 3987;
const BASE = `http://127.0.0.1:${PORT}`;
const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "esign-upload-data-"));
const UPLOAD_TMP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "esign-upload-tmp-"));
const PASSWORD = "sandi-uji-esign-panjang";

let child;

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

test.before(async () => {
  // Berkas sisa proses mati (mtime > 6 jam) harus disapu saat start.
  const stale = path.join(UPLOAD_TMP_DIR, "up-stale000000000000000000000000.pdf");
  fs.writeFileSync(stale, "%PDF-1.4\n");
  const old = new Date(Date.now() - 7 * 3600 * 1000);
  fs.utimesSync(stale, old, old);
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

test("berkas sementara basi dibersihkan saat start", () => {
  assert.deepEqual(fs.readdirSync(UPLOAD_TMP_DIR), []);
});

test("PDF bukan-PDF ditolak 400 dari validasi disk", async () => {
  const { cookies, csrf } = await login();
  const form = new FormData();
  form.append("file", new Blob([Buffer.from("bukan pdf sama sekali")], { type: "application/pdf" }), "palsu.pdf");
  form.append("document_type", "perjanjian");
  const r = await fetch(`${BASE}/api/emeterai`, {
    method: "POST",
    headers: { Cookie: cookies, "X-CSRF-Token": csrf },
    body: form,
  });
  assert.equal(r.status, 400);
  const body = await r.json();
  assert.equal(body.error.code, "file_required");
});

test("PDF valid dialirkan ke upstream dan berkas sementara dibersihkan", async () => {
  const { cookies, csrf } = await login();
  const pdf = Buffer.concat([Buffer.from("%PDF-1.4\n"), Buffer.alloc(64 * 1024, 0x20)]);
  const form = new FormData();
  form.append("file", new Blob([pdf], { type: "application/pdf" }), "uji.pdf");
  form.append("document_type", "perjanjian");
  const r = await fetch(`${BASE}/api/emeterai`, {
    method: "POST",
    headers: { Cookie: cookies, "X-CSRF-Token": csrf },
    body: form,
  });
  // Upstream tiruan tidak dapat dijangkau → 502, tetapi unggahan sudah lewat disk.
  assert.equal(r.status, 502);
  await new Promise((res) => setTimeout(res, 150));
  const leftover = fs.readdirSync(UPLOAD_TMP_DIR);
  assert.deepEqual(leftover, [], "direktori unggahan sementara harus kosong");
});

test("berkas PDF > batas 25 MB ditolak (413) tanpa meninggalkan file", async () => {
  const { cookies, csrf } = await login();
  const big = Buffer.concat([Buffer.from("%PDF-1.4\n"), Buffer.alloc(26 * 1024 * 1024, 0x20)]);
  const form = new FormData();
  form.append("file", new Blob([big], { type: "application/pdf" }), "besar.pdf");
  form.append("document_type", "perjanjian");
  const r = await fetch(`${BASE}/api/emeterai`, {
    method: "POST",
    headers: { Cookie: cookies, "X-CSRF-Token": csrf },
    body: form,
  });
  assert.equal(r.status, 413);
  await new Promise((res) => setTimeout(res, 200));
  assert.deepEqual(fs.readdirSync(UPLOAD_TMP_DIR), []);
});
