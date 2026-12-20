"use strict";

const fs = require("fs");
const fsp = require("node:fs/promises");
const crypto = require("node:crypto");
const path = require("path");

/**
 * Penyimpanan JSON sederhana dengan penulisan atomik.
 * Volume data kecil (puluhan/ratusan record), jadi tidak perlu basis data.
 */
class Store {
  constructor(dir) {
    this.dir = dir;
    this.file = path.join(dir, "db.json");
    this.filesDir = path.join(dir, "files");
    this.data = { jobs: [], documents: [], apiKeys: [], webhooks: [], deliveries: [], webhook_outbox: [], idem: [], meta: {} };
    fs.mkdirSync(this.filesDir, { recursive: true });
    this.load();
  }

  load() {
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
  }

  save() {
    const tmp = `${this.file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.data, null, 2));
    fs.renameSync(tmp, this.file);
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

module.exports = { Store };
