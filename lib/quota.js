"use strict";

/**
 * Kuota penyimpanan berkas arsip Esign (Fase 3.8, aditif).
 *
 * Batas bersifat opsional dan kompatibel mundur:
 *   UPLOAD_QUOTA_BYTES         0 / kosong = nonaktif (bawaan)
 *   UPLOAD_QUOTA_BYTES_PER_KEY 0 / kosong = nonaktif; hanya berlaku untuk
 *                              unggahan lewat API v1 (record memiliki `owner`).
 *
 * Pemakaian dihitung dari ukuran berkas nyata di `<DATA_DIR>/files`, bukan dari
 * metadata, sehingga berkas yang hilang/terhapus manual tidak ikut terhitung.
 * Tidak ada penghapusan otomatis berkas lama: penolakan hanya mencegah
 * penambahan pemakaian.
 */

const fs = require("node:fs");
const path = require("node:path");

function parseQuotaBytes(raw, fallback = 0) {
  if (raw === undefined || raw === null || String(raw).trim() === "") return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0) return fallback;
  return Math.floor(value);
}

function formatBytes(bytes) {
  const n = Math.max(0, Math.floor(Number(bytes) || 0));
  if (n < 1024) return `${n} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let value = n / 1024;
  let i = 0;
  while (value >= 1024 && i < units.length - 1) {
    value /= 1024;
    i += 1;
  }
  return `${value >= 10 ? Math.round(value) : value.toFixed(1)} ${units[i]}`;
}

class StorageQuota {
  constructor(db, options = {}) {
    this.db = db;
    this.filesDir =
      options.filesDir || (db && db.filesDir) || path.join((db && db.dir) || process.cwd(), "files");
    this.globalLimit = parseQuotaBytes(
      options.globalLimit !== undefined ? options.globalLimit : process.env.UPLOAD_QUOTA_BYTES,
      0
    );
    this.perKeyLimit = parseQuotaBytes(
      options.perKeyLimit !== undefined ? options.perKeyLimit : process.env.UPLOAD_QUOTA_BYTES_PER_KEY,
      0
    );
  }

  get enabled() {
    return this.globalLimit > 0 || this.perKeyLimit > 0;
  }

  /** Ukuran satu berkas tersimpan; 0 bila tidak ada / bukan berkas biasa. */
  fileSize(name) {
    if (typeof name !== "string" || !name) return 0;
    try {
      const st = fs.statSync(path.join(this.filesDir, name));
      return st.isFile() ? st.size : 0;
    } catch {
      return 0;
    }
  }

  /** Total ukuran seluruh berkas di direktori arsip (simbol tautan diabaikan). */
  totalUsage() {
    let entries;
    try {
      entries = fs.readdirSync(this.filesDir, { withFileTypes: true });
    } catch {
      return 0;
    }
    let total = 0;
    for (const entry of entries) {
      if (!entry.isFile()) continue;
      try {
        total += fs.statSync(path.join(this.filesDir, entry.name)).size;
      } catch {
        /* berkas hilang di tengah pemindaian; lewati */
      }
    }
    return total;
  }

  /**
   * Pemakaian milik satu kunci API: jumlahkan berkas arsip dari job/dokumen
   * dengan `owner` yang sama. Nama dihitung dengan `db.fileName` agar identik
   * dengan jalur simpan/baca; nama ganda (sanitasi id) dihitung sekali.
   */
  ownerUsage(ownerId) {
    if (!ownerId || !this.db || !this.db.data) return 0;
    const jobs = Array.isArray(this.db.data.jobs) ? this.db.data.jobs : [];
    const docs = Array.isArray(this.db.data.documents) ? this.db.data.documents : [];
    const seen = new Set();
    let total = 0;
    const add = (prefix, id) => {
      let name;
      try {
        name = this.db.fileName(prefix, id);
      } catch {
        return;
      }
      if (!name || seen.has(name)) return;
      seen.add(name);
      total += this.fileSize(name);
    };
    for (const job of jobs) {
      if (!job || job.owner !== ownerId) continue;
      add("meterai-orig", job.id);
      add("meterai", job.id);
    }
    for (const doc of docs) {
      if (!doc || doc.owner !== ownerId) continue;
      add("doc-orig", doc.id);
      add("doc", doc.id);
    }
    return total;
  }

  rejection(scope, limit, used, incoming, label) {
    const uploadPart = incoming > 0
      ? `unggahan ${formatBytes(incoming)} ditolak`
      : "unggahan baru ditolak";
    return {
      ok: false,
      scope,
      limit,
      used,
      incoming,
      remaining: Math.max(0, limit - used),
      message:
        `Kuota penyimpanan ${label} tidak mencukupi: terpakai ${formatBytes(used)} ` +
        `dari ${formatBytes(limit)}; ${uploadPart}. Berkas lama tidak dihapus otomatis; ` +
        "hubungi admin untuk menambah kuota.",
    };
  }

  /** Tolak lebih awal bila pemakaian sudah mencapai batas (sebelum body ditulis ke disk). */
  precheck({ ownerId = null } = {}) {
    if (!this.enabled) return { ok: true };
    if (this.globalLimit > 0) {
      const used = this.totalUsage();
      if (used >= this.globalLimit) return this.rejection("global", this.globalLimit, used, 0, "server");
    }
    if (this.perKeyLimit > 0 && ownerId) {
      const used = this.ownerUsage(ownerId);
      if (used >= this.perKeyLimit) return this.rejection("api_key", this.perKeyLimit, used, 0, "kunci API");
    }
    return { ok: true };
  }

  /**
   * Periksa apakah `addBytes` masih muat. Cek global lebih dulu, lalu per kunci
   * API. Perlombaan antar unggahan bersamaan dapat melewati batas paling banyak
   * (`MAX_ACTIVE_UPLOADS` × ukuran berkas); sengaja tidak memblokir seluruh jalur.
   */
  check({ ownerId = null, addBytes = 0 } = {}) {
    if (!this.enabled) return { ok: true };
    const incoming = Math.max(0, Math.floor(Number(addBytes) || 0));
    if (this.globalLimit > 0) {
      const used = this.totalUsage();
      if (used + incoming > this.globalLimit) {
        return this.rejection("global", this.globalLimit, used, incoming, "server");
      }
    }
    if (this.perKeyLimit > 0 && ownerId) {
      const used = this.ownerUsage(ownerId);
      if (used + incoming > this.perKeyLimit) {
        return this.rejection("api_key", this.perKeyLimit, used, incoming, "kunci API");
      }
    }
    return { ok: true };
  }

  /** Ringkasan pemakaian untuk /api/stats (aditif). */
  snapshot({ ownerId = null } = {}) {
    const globalUsed = this.totalUsage();
    return {
      global: {
        enabled: this.globalLimit > 0,
        limit_bytes: this.globalLimit,
        used_bytes: globalUsed,
        remaining_bytes: this.globalLimit > 0 ? Math.max(0, this.globalLimit - globalUsed) : null,
      },
      api_key:
        this.perKeyLimit > 0 && ownerId
          ? {
              enabled: true,
              limit_bytes: this.perKeyLimit,
              used_bytes: this.ownerUsage(ownerId),
            }
          : null,
    };
  }

  /** Bentuk galat JSON seragam untuk portal dan API v1. */
  errorBody(result) {
    return {
      error: {
        code: "storage_quota_exceeded",
        message: result.message,
        quota: {
          scope: result.scope,
          limit_bytes: result.limit,
          used_bytes: result.used,
          incoming_bytes: result.incoming,
          remaining_bytes: result.remaining,
        },
      },
    };
  }
}

module.exports = { StorageQuota, formatBytes, parseQuotaBytes };
