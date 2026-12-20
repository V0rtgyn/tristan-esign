#!/usr/bin/env node
"use strict";

/**
 * Migrasi state Esign dari `db.json` ke `db.sqlite` (better-sqlite3, WAL).
 *
 * Langkah:
 *   1. baca `db.json` lewat backend JSON;
 *   2. cadangkan berkas JSON (`db.json.pre-sqlite-<ts>`, mode 600); berkas asli
 *      tidak diubah sehingga rollback cukup mengosongkan ESIGN_BACKEND;
 *   3. tulis seluruh koleksi ke SQLite dalam satu transaksi;
 *   4. buka ulang basis data dan bandingkan sidik jari tiap koleksi.
 *
 * Pemakaian:
 *   DATA_DIR=/opt/esign/data node scripts/migrate-sqlite.js
 * Opsi: --force menimpa db.sqlite yang sudah ada.
 */
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

const { Store } = require("../lib/store");

const ROOT = path.resolve(__dirname, "..");
const DATA_DIR = process.env.DATA_DIR || path.join(ROOT, "data");
const JSON_FILE = path.join(DATA_DIR, "db.json");
const DB_FILE = path.join(DATA_DIR, "db.sqlite");
const FORCE = process.argv.includes("--force");

function canonical(value) {
  if (Array.isArray(value)) return `[${value.map((v) => canonical(v)).sort().join(",")}]`;
  if (value && typeof value === "object") {
    const keys = Object.keys(value).sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonical(value[k])}`).join(",")}}`;
  }
  return JSON.stringify(value === undefined ? null : value);
}

function fingerprint(data) {
  const out = {};
  for (const key of Object.keys(data).sort()) {
    out[key] = crypto.createHash("sha256").update(canonical(data[key])).digest("hex").slice(0, 16);
  }
  return out;
}

function main() {
  if (!fs.existsSync(JSON_FILE)) {
    console.error(`[migrasi] berkas sumber tidak ada: ${JSON_FILE}`);
    process.exit(1);
  }
  if (fs.existsSync(DB_FILE) && !FORCE) {
    console.error(`[migrasi] ${DB_FILE} sudah ada. Pakai --force untuk menimpa (cadangan JSON tetap dibuat).`);
    process.exit(1);
  }

  const jsonStore = new Store(DATA_DIR, { backend: "json" });
  const source = JSON.parse(JSON.stringify(jsonStore.data));
  const before = fingerprint(source);

  const backup = `${JSON_FILE}.pre-sqlite-${Date.now()}`;
  fs.copyFileSync(JSON_FILE, backup, fs.constants.COPYFILE_EXCL);
  fs.chmodSync(backup, 0o600);
  console.log(`[migrasi] cadangan JSON: ${backup}`);

  const sqliteStore = new Store(DATA_DIR, { backend: "sqlite" });
  sqliteStore.data = source;
  sqliteStore.save();
  sqliteStore.close();

  const verify = new Store(DATA_DIR, { backend: "sqlite" });
  const after = fingerprint(verify.data);
  const counts = Object.fromEntries(
    Object.entries(verify.data).map(([k, v]) => [k, Array.isArray(v) ? v.length : Object.keys(v).length])
  );
  verify.close();

  const keys = [...new Set([...Object.keys(before), ...Object.keys(after)])].sort();
  const mismatch = keys.filter((k) => before[k] !== after[k]);
  console.log("[migrasi] isi SQLite:", JSON.stringify(counts));
  if (mismatch.length) {
    console.error(`[migrasi] VERIFIKASI GAGAL untuk: ${mismatch.join(", ")}`);
    console.error("[migrasi] berkas JSON sumber belum diubah; jangan aktifkan ESIGN_BACKEND=sqlite.");
    process.exit(1);
  }
  console.log(`[migrasi] verifikasi OK — ${keys.length} koleksi cocok dengan sumber JSON.`);
  console.log(`[migrasi] basis data: ${DB_FILE}`);
}

main();
