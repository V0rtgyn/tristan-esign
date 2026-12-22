"use strict";

const fs = require("fs");
const fsp = require("node:fs/promises");
const crypto = require("node:crypto");
const path = require("path");

/**
 * Penyimpanan state Esign dengan dua backend di balik antarmuka yang sama:
 *
 *   json   (bawaan)  `db.json`, penulisan atomik temp → rename. Perilaku lama,
 *                    dipakai sebagai jalur rollback dan oleh uji lama.
 *   sqlite `db.sqlite` (better-sqlite3, journal_mode=WAL). Tabel nyata per
 *                    koleksi; setiap `save()` menulis seluruh state dalam satu
 *                    transaksi sehingga tidak ada state setengah tertulis.
 *
 * Pilihan backend: `ESIGN_BACKEND=sqlite` (atau opsi `{ backend }` pada
 * konstruktor, dipakai skrip migrasi). Cache in-memory tetap objek biasa supaya
 * pemanggil (`db.data.*`) tidak berubah.
 */

/** Koleksi array yang disimpan apa adanya; `meta` berupa objek. */
const COLLECTIONS = ["jobs", "documents", "apiKeys", "webhooks", "deliveries", "webhook_outbox", "idem"];

const SCHEMA = `
CREATE TABLE IF NOT EXISTS jobs (
  id TEXT PRIMARY KEY,
  status TEXT NOT NULL DEFAULT '',
  created_at TEXT,
  data TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS documents (
  id TEXT PRIMARY KEY,
  status TEXT NOT NULL DEFAULT '',
  created_at TEXT,
  data TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS api_keys (
  id TEXT PRIMARY KEY,
  hash TEXT,
  active INTEGER NOT NULL DEFAULT 1,
  data TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS api_keys_hash_idx ON api_keys(hash);
CREATE TABLE IF NOT EXISTS webhooks (
  id TEXT PRIMARY KEY,
  key_id TEXT,
  active INTEGER NOT NULL DEFAULT 1,
  data TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS webhooks_key_idx ON webhooks(key_id);
CREATE TABLE IF NOT EXISTS deliveries (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT,
  key_id TEXT,
  data TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS webhook_outbox (
  id TEXT PRIMARY KEY,
  status TEXT NOT NULL DEFAULT '',
  next_attempt_at INTEGER NOT NULL DEFAULT 0,
  data TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS idem (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  key_id TEXT,
  key TEXT,
  route TEXT,
  data TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
`;

function emptyData() {
  return {
    jobs: [],
    documents: [],
    apiKeys: [],
    webhooks: [],
    deliveries: [],
    webhook_outbox: [],
    idem: [],
    meta: {},
  };
}

class Store {
  constructor(dir, options = {}) {
    this.dir = dir;
    this.file = path.join(dir, "db.json");
    this.dbFile = path.join(dir, "db.sqlite");
    this.filesDir = path.join(dir, "files");
    this.backend =
      options.backend || (String(process.env.ESIGN_BACKEND || "").toLowerCase() === "sqlite" ? "sqlite" : "json");
    this.data = emptyData();
    this.sqlite = null;
    fs.mkdirSync(this.filesDir, { recursive: true });
    if (this.backend === "sqlite") this.openSqlite();
    this.load();
  }

  /** Buka basis data + pasang skema (WAL agar pembacaan tidak memblokir tulisan). */
  openSqlite() {
    if (this.sqlite) return this.sqlite;
    const Database = require("better-sqlite3");
    fs.mkdirSync(this.dir, { recursive: true });
    const db = new Database(this.dbFile);
    db.pragma("journal_mode = WAL");
    db.pragma("synchronous = NORMAL");
    db.pragma("foreign_keys = ON");
    db.pragma("busy_timeout = 5000");
    db.exec(SCHEMA);
    this.sqlite = db;
    return db;
  }

  load() {
    if (this.backend === "sqlite") return this.loadSqlite();
    try {
      const raw = fs.readFileSync(this.file, "utf8");
      const parsed = JSON.parse(raw);
      this.data = {
        jobs: Array.isArray(parsed.jobs) ? parsed.jobs : [],
        documents: Array.isArray(parsed.documents) ? parsed.documents : [],
        apiKeys: Array.isArray(parsed.apiKeys) ? parsed.apiKeys : [],
        webhooks: Array.isArray(parsed.webhooks) ? parsed.webhooks : [],
        deliveries: Array.isArray(parsed.deliveries) ? parsed.deliveries : [],
        webhook_outbox: Array.isArray(parsed.webhook_outbox) ? parsed.webhook_outbox : [],
        idem: Array.isArray(parsed.idem) ? parsed.idem : [],
        meta: parsed.meta && typeof parsed.meta === "object" ? parsed.meta : {},
      };
    } catch (err) {
      if (err.code !== "ENOENT") throw err;
    }
    return this.data;
  }

  loadSqlite() {
    const db = this.openSqlite();
    const parse = (row) => {
      try {
        return JSON.parse(row.data);
      } catch {
        return null;
      }
    };
    const rows = (sql) => db.prepare(sql).all().map(parse).filter(Boolean);
    const data = emptyData();
    data.jobs = rows("SELECT data FROM jobs ORDER BY rowid");
    data.documents = rows("SELECT data FROM documents ORDER BY rowid");
    data.apiKeys = rows("SELECT data FROM api_keys ORDER BY rowid");
    data.webhooks = rows("SELECT data FROM webhooks ORDER BY rowid");
    data.deliveries = rows("SELECT data FROM deliveries ORDER BY seq");
    data.webhook_outbox = rows("SELECT data FROM webhook_outbox ORDER BY rowid");
    data.idem = rows("SELECT data FROM idem ORDER BY seq");
    for (const row of db.prepare("SELECT key, value FROM meta ORDER BY key").all()) {
      try {
        data.meta[row.key] = JSON.parse(row.value);
      } catch {
        /* lewati nilai meta rusak, jangan gagalkan start */
      }
    }
    this.data = data;
    return this.data;
  }

  save() {
    if (this.backend === "sqlite") return this.saveSqlite();
    const tmp = `${this.file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.data, null, 2));
    fs.renameSync(tmp, this.file);
    return undefined;
  }

  /** Tulis seluruh state dalam satu transaksi (rollback penuh bila gagal). */
  saveSqlite() {
    const db = this.openSqlite();
    const list = (name) => (Array.isArray(this.data[name]) ? this.data[name] : []);
    const text = (record) => JSON.stringify(record);

    const insertJob = db.prepare("INSERT INTO jobs(id, status, created_at, data) VALUES (?, ?, ?, ?)");
    const insertDoc = db.prepare("INSERT INTO documents(id, status, created_at, data) VALUES (?, ?, ?, ?)");
    const insertKey = db.prepare("INSERT INTO api_keys(id, hash, active, data) VALUES (?, ?, ?, ?)");
    const insertHook = db.prepare("INSERT INTO webhooks(id, key_id, active, data) VALUES (?, ?, ?, ?)");
    const insertDelivery = db.prepare("INSERT INTO deliveries(id, key_id, data) VALUES (?, ?, ?)");
    const insertOutbox = db.prepare(
      "INSERT INTO webhook_outbox(id, status, next_attempt_at, data) VALUES (?, ?, ?, ?)"
    );
    const insertIdem = db.prepare("INSERT INTO idem(key_id, key, route, data) VALUES (?, ?, ?, ?)");
    const insertMeta = db.prepare("INSERT INTO meta(key, value) VALUES (?, ?)");

    const run = db.transaction(() => {
      for (const table of ["jobs", "documents", "api_keys", "webhooks", "deliveries", "webhook_outbox", "idem", "meta"]) {
        db.exec(`DELETE FROM ${table}`);
      }
      for (const job of list("jobs")) {
        insertJob.run(String(job.id), String(job.status || ""), job.created_at || null, text(job));
      }
      for (const doc of list("documents")) {
        insertDoc.run(String(doc.id), String(doc.status || ""), doc.created_at || null, text(doc));
      }
      for (const key of list("apiKeys")) {
        insertKey.run(String(key.id), String(key.hash || ""), key.active === false ? 0 : 1, text(key));
      }
      for (const hook of list("webhooks")) {
        insertHook.run(String(hook.id), String(hook.key_id || ""), hook.active === false ? 0 : 1, text(hook));
      }
      for (const delivery of list("deliveries")) {
        insertDelivery.run(delivery.id == null ? null : String(delivery.id), String(delivery.key_id || ""), text(delivery));
      }
      for (const entry of list("webhook_outbox")) {
        insertOutbox.run(
          String(entry.id),
          String(entry.status || ""),
          Math.trunc(Number(entry.next_attempt_at) || 0),
          text(entry)
        );
      }
      for (const entry of list("idem")) {
        insertIdem.run(String(entry.key_id || ""), String(entry.key || ""), String(entry.route || ""), text(entry));
      }
      const meta = this.data.meta && typeof this.data.meta === "object" ? this.data.meta : {};
      for (const [key, value] of Object.entries(meta)) insertMeta.run(key, JSON.stringify(value));
    });
    run();
    return undefined;
  }

  /** Tutup handle basis data (dipakai uji dan skrip migrasi). */
  close() {
    if (this.sqlite) {
      this.sqlite.close();
      this.sqlite = null;
    }
  }

  listJobs() {
    return [...this.data.jobs].sort((a, b) => (a.created_at < b.created_at ? 1 : -1));
  }

  listDocuments() {
    return [...this.data.documents].sort((a, b) => (a.created_at < b.created_at ? 1 : -1));
  }

  getJob(id) {
    return this.data.jobs.find((j) => j.id === id) || null;
  }

  getDocument(id) {
    return this.data.documents.find((d) => d.id === id) || null;
  }

  upsertJob(record) {
    const i = this.data.jobs.findIndex((j) => j.id === record.id);
    if (i === -1) this.data.jobs.push(record);
    else this.data.jobs[i] = { ...this.data.jobs[i], ...record };
    this.save();
    return this.getJob(record.id);
  }

  upsertDocument(record) {
    const i = this.data.documents.findIndex((d) => d.id === record.id);
    if (i === -1) this.data.documents.push(record);
    else this.data.documents[i] = { ...this.data.documents[i], ...record };
    this.save();
    return this.getDocument(record.id);
  }

  filePath(name) {
    // Tolak nama berisi pemisah path / traversal / karakter kontrol.
    if (typeof name !== "string" || !/^[A-Za-z0-9._:-]{1,160}$/.test(name) || name.includes("..")) {
      throw new Error("nama berkas tidak valid");
    }
    return path.join(this.filesDir, name);
  }

  saveFile(name, buffer) {
    const target = this.filePath(name);
    const tmp = `${target}.tmp`;
    fs.writeFileSync(tmp, buffer);
    fs.renameSync(tmp, target);
    return target;
  }

  /** Salin berkas dari path (mis. unggahan sementara di disk) tanpa memuat ke memori. */
  async saveFileCopy(name, srcPath) {
    const target = this.filePath(name);
    const tmp = `${target}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
    try {
      await fsp.copyFile(srcPath, tmp);
      await fsp.rename(tmp, target);
    } catch (err) {
      await fsp.unlink(tmp).catch(() => {});
      throw err;
    }
    return target;
  }

  /** Nama berkas arsip yang aman dari id upstream/record (dipakai konsisten simpan & baca). */
  fileName(prefix, id) {
    const safe = String(id == null ? "" : id).replace(/[^A-Za-z0-9._:-]/g, "_").slice(0, 100) || "x";
    return `${prefix}-${safe}.pdf`;
  }

  hasFile(name) {
    try {
      return fs.statSync(this.filePath(name)).size > 0;
    } catch {
      return false;
    }
  }

  readFile(name) {
    return fs.readFileSync(this.filePath(name));
  }
}

module.exports = { Store, COLLECTIONS };
