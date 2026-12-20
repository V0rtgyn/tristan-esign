"use strict";

const crypto = require("crypto");

/**
 * Webhook keluar untuk konsumen API v1 (subdomain tristan.center).
 * Format: { id, type, created_at, data } dengan header X-Tristan-Signature
 * memakai skema t=<unix>,v1=<HMAC-SHA256(secret, t + "." + body)>.
 *
 * Antrean (outbox) disimpan persisten di db.json → data.webhook_outbox,
 * sehingga pengiriman bertahan setelah restart. Retry memakai backoff
 * bertingkat; setelah MAX_ATTEMPTS kegagalan, delivery ditandai 'failed'
 * (dead-letter) dan memicu log [ALERT].
 */
// Jadwal retry mengikuti shared-contracts/webhook-signature.md: 5 mnt, 30 mnt, 2 jam, 6 jam.
const RETRY_DELAYS = [300_000, 1_800_000, 7_200_000, 21_600_000];
const MAX_ATTEMPTS = RETRY_DELAYS.length + 1;
const OUTBOX_MAX = 1000;
const OUTBOX_TTL_MS = 7 * 24 * 3600 * 1000;

class Events {
  constructor(db, jobView, documentView) {
    this.db = db;
    this.jobView = jobView;
    this.documentView = documentView;
    this.running = false;
    this.timer = setInterval(() => {
      this.processDue().catch(() => {});
    }, 15_000);
    this.timer.unref?.();
    setImmediate(() => this.processDue().catch(() => {}));
  }

  outbox() {
    const data = this.db.data;
    if (!Array.isArray(data.webhook_outbox)) data.webhook_outbox = [];
    return data.webhook_outbox;
  }

  maybeJob(prevStatus, record) {
    if (!record || !record.owner || !prevStatus || prevStatus === record.status) return;
    const map = { stamped: "emeterai.stamped", failed: "emeterai.failed" };
    this.dispatch(record.owner, map[record.status] || `emeterai.${record.status}`, this.jobView(record));
  }

  maybeDoc(prevStatus, record) {
    if (!record || !record.owner || !prevStatus || prevStatus === record.status) return;
    const map = {
      completed: "document.completed",
      declined: "document.declined",
      cancelled: "document.cancelled",
    };
    this.dispatch(record.owner, map[record.status] || `document.${record.status}`, this.documentView(record));
  }

  dispatch(keyId, type, data) {
    const hooks = (this.db.data.webhooks || []).filter(
      (w) => w.key_id === keyId && w.active !== false && (w.events || ["*"]).some((e) => e === "*" || e === type)
    );
    for (const hook of hooks) this.enqueue(hook, type, data);
  }

  /** Uji webhook dari dashboard: antrekan satu event langsung ke hook tertentu. */
  deliver(hook, type, data) {
    this.enqueue(hook, type, data);
  }

  enqueue(hook, type, data) {
    const outbox = this.outbox();
    const event = {
      id: `evt_${crypto.randomUUID()}`,
      // Envelope v1 memakai `event`; `type` dipertahankan untuk kompatibilitas.
      event: type,
      type,
      created_at: new Date().toISOString(),
      data,
    };
    const nowMs = Date.now();
    outbox.push({
      id: event.id,
      webhook_id: hook.id,
      key_id: hook.key_id,
      url: hook.url,
      event,
      attempts: 0,
      next_attempt_at: nowMs,
      status: "pending",
      last_error: null,
      created_at: nowMs,
    });
    // Bersihkan entri tua agar file tidak tumbuh tanpa batas.
    if (outbox.length > OUTBOX_MAX) {
      const cutoff = nowMs - OUTBOX_TTL_MS;
      for (let i = outbox.length - 1; i >= 0; i -= 1) {
        const d = outbox[i];
        if (d.status !== "pending" && Number(d.created_at || 0) < cutoff) outbox.splice(i, 1);
      }
      while (outbox.length > OUTBOX_MAX) outbox.shift();
    }
    this.db.save();
    setImmediate(() => this.processDue().catch(() => {}));
  }

  async processDue() {
    if (this.running) return;
    this.running = true;
    try {
      const nowMs = Date.now();
      const due = this.outbox()
        .filter((d) => d.status === "pending" && Number(d.next_attempt_at || 0) <= nowMs)
        .slice(0, 20);
      for (const item of due) await this.attempt(item.id);
    } finally {
      this.running = false;
    }
  }

  async attempt(id) {
    const rec = this.outbox().find((d) => d.id === id);
    if (!rec || rec.status !== "pending") return;
    const hook = (this.db.data.webhooks || []).find((w) => w.id === rec.webhook_id);
    if (!hook || hook.active === false) {
      rec.status = "failed";
      rec.last_error = "webhook tidak aktif";
      rec.failed_at = Date.now();
      this.db.save();
      return;
    }
    if (!hook.secret) {
      // Jangan menandatangani dengan kunci kosong.
      rec.status = "failed";
      rec.last_error = "secret webhook kosong";
      rec.failed_at = Date.now();
      console.error(`[ALERT] webhook ${hook.id} tidak memiliki secret; pengiriman dibatalkan`);
      this.db.save();
      return;
    }
    const raw = JSON.stringify(rec.event);
    const t = Math.floor(Date.now() / 1000);
    const sig = crypto.createHmac("sha256", hook.secret).update(`${t}.${raw}`).digest("hex");
    let statusCode = null;
    let ok = false;
    let error = null;
    try {
      const res = await fetch(hook.url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "User-Agent": "Tristan-eSign-Webhook/1.0",
          "X-Tristan-Event": rec.event.event || rec.event.type,
          "X-Tristan-Delivery": rec.id,
          "X-Tristan-Key-Id": hook.key_id,
          "X-Tristan-Signature": `t=${t},v1=${sig}`,
        },
        body: raw,
        signal: AbortSignal.timeout(10_000),
      });
      statusCode = res.status;
      ok = res.status >= 200 && res.status < 300;
      if (!ok) error = `HTTP ${res.status}`;
    } catch (err) {
      error = err.message;
    }
    rec.attempts = Number(rec.attempts || 0) + 1;
    rec.last_status_code = statusCode;
    this.log(hook, rec.event.type, rec.id, statusCode, ok, error, rec.attempts);
    if (ok) {
      rec.status = "delivered";
      rec.delivered_at = Date.now();
      rec.last_error = null;
    } else if (rec.attempts >= MAX_ATTEMPTS) {
      rec.status = "failed";
      rec.last_error = error;
      rec.failed_at = Date.now();
      console.error(
        `[ALERT] webhook ${hook.id} event ${rec.event.type} gagal setelah ${rec.attempts} percobaan: ${error}`
      );
    } else {
      const delay = RETRY_DELAYS[Math.min(rec.attempts - 1, RETRY_DELAYS.length - 1)];
      rec.next_attempt_at = Date.now() + delay;
      rec.last_error = error;
    }
    this.db.save();
  }

  log(hook, type, eventId, statusCode, ok, error, attempt) {
    const entries = this.db.data.deliveries || (this.db.data.deliveries = []);
    entries.push({
      id: eventId,
      key_id: hook.key_id,
      webhook_id: hook.id,
      url: hook.url,
      event: type,
      status_code: statusCode,
      ok,
      error: error || null,
      attempt,
      at: new Date().toISOString(),
    });
    if (entries.length > 300) entries.splice(0, entries.length - 300);
    const target = (this.db.data.webhooks || []).find((w) => w.id === hook.id);
    if (target) {
      target.last_delivery = { event: type, ok, status_code: statusCode, at: new Date().toISOString() };
    }
    this.db.save();
  }
}

module.exports = { Events, RETRY_DELAYS, MAX_ATTEMPTS };
