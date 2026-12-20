"use strict";

/**
 * Uji backend SQLite pada Store Esign (`db.sqlite`, better-sqlite3, WAL):
 * migrasi dari `db.json`, persistensi CRUD, mode jurnal WAL, atomisitas
 * transaksi (rollback penuh saat serialisasi gagal), dan outbox webhook.
 *
 *   node --test test/store-sqlite.test.js
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { Store } = require("../lib/store");

function tempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function seedJson(dir) {
  const data = {
    jobs: [
      { id: "job-1", status: "stamped", serial_number: "SER-1", owner: "key_1", created_at: "2026-01-01T00:00:00.000Z" },
    ],
    documents: [
      { id: "doc-1", status: "completed", owner: "key_1", created_at: "2026-01-02T00:00:00.000Z", signers: [{ id: "s1" }] },
    ],
    apiKeys: [{ id: "key_1", hash: "hash-1", active: true, label: "uji" }],
    webhooks: [{ id: "wh_1", key_id: "key_1", url: "https://contoh.test/hook", events: ["*"], active: true }],
    deliveries: [{ id: "evt_1", key_id: "key_1", ok: true }],
    webhook_outbox: [{ id: "evt_2", status: "pending", next_attempt_at: 123, attempts: 0 }],
    idem: [{ key_id: "key_1", key: "k-1", route: "/api/v1/x", status: 200 }],
    meta: { rate_limits: { "upload:ip:1.2.3.4": { count: 1 } }, webhook_events: { a: 1 } },
  };
  fs.writeFileSync(path.join(dir, "db.json"), JSON.stringify(data, null, 2));
  return data;
}

test("migrasi db.json → db.sqlite dipertahankan seluruhnya", () => {
  const dir = tempDir("esign-mig-");
  const source = seedJson(dir);
  const script = path.join(__dirname, "..", "scripts", "migrate-sqlite.js");
  const out = execFileSync(process.execPath, [script], { env: { ...process.env, DATA_DIR: dir }, encoding: "utf8" });
  assert.match(out, /verifikasi OK/);
  assert.ok(fs.existsSync(path.join(dir, "db.sqlite")));
  // JSON asli tidak berubah dan cadangannya dibuat dengan mode 600.
  const backups = fs.readdirSync(dir).filter((f) => f.startsWith("db.json.pre-sqlite-"));
  assert.equal(backups.length, 1);
  assert.equal(fs.statSync(path.join(dir, backups[0])).mode & 0o777, 0o600);

  const sqliteStore = new Store(dir, { backend: "sqlite" });
  assert.deepEqual(sqliteStore.data, source);
  sqliteStore.close();
});

test("SQLite: mode WAL aktif dan data bertahan setelah dibuka ulang", () => {
  const dir = tempDir("esign-wal-");
  const store = new Store(dir, { backend: "sqlite" });
  assert.equal(store.sqlite.pragma("journal_mode", { simple: true }), "wal");

  store.upsertJob({ id: "job-x", status: "queued", created_at: "2026-02-01T00:00:00.000Z" });
  store.upsertJob({ id: "job-x", status: "processing" });
  store.upsertDocument({ id: "doc-x", status: "pending", created_at: "2026-02-01T00:00:00.000Z" });
  store.data.deliveries.push({ id: "evt-a", key_id: "key_1", ok: true });
  store.data.deliveries.push({ id: "evt-a", key_id: "key_1", ok: false, attempt: 2 });
  store.data.meta.rate_limits = { k: 1 };
  store.save();
  store.close();

  const again = new Store(dir, { backend: "sqlite" });
  const job = again.getJob("job-x");
  assert.equal(job.status, "processing", "upsert menggabungkan record lama");
  assert.equal(again.getDocument("doc-x").status, "pending");
  assert.equal(again.data.deliveries.length, 2, "dua catatan pengiriman dengan id sama tetap tersimpan (urutan seq)");
  assert.equal(again.data.deliveries[1].ok, false);
  assert.deepEqual(again.data.meta.rate_limits, { k: 1 });
  again.close();
});

test("SQLite: save gagal dibatalkan seluruhnya (transaksi atomik)", () => {
  const dir = tempDir("esign-rollback-");
  const store = new Store(dir, { backend: "sqlite" });
  store.upsertJob({ id: "job-ok", status: "stamped", created_at: "2026-03-01T00:00:00.000Z" });
  store.close();

  const broken = new Store(dir, { backend: "sqlite" });
  const circular = { id: "job-rusak", status: "queued" };
  circular.self = circular;
  broken.data.jobs.push(circular);
  assert.throws(() => broken.save(), /circular|Converting/i);
  broken.close();

  const verify = new Store(dir, { backend: "sqlite" });
  assert.deepEqual(verify.data.jobs.map((j) => j.id), ["job-ok"], "tidak ada sisa penulisan sebagian");
  verify.close();
});

test("SQLite: outbox & idempotensi webhook tersimpan lintas restart", () => {
  const dir = tempDir("esign-outbox-");
  const store = new Store(dir, { backend: "sqlite" });
  store.data.webhook_outbox.push({
    id: "evt_1",
    webhook_id: "wh_1",
    key_id: "key_1",
    url: "https://contoh.test/hook",
    event: { id: "evt_1", event: "emeterai.stamped", data: {} },
    attempts: 0,
    next_attempt_at: 1,
    status: "pending",
    created_at: 1,
  });
  store.data.idem.push({ key_id: "key_1", key: "k-9", route: "/api/v1/doc", status: 201, body: { data: 1 } });
  store.save();
  store.close();

  const again = new Store(dir, { backend: "sqlite" });
  assert.equal(again.data.webhook_outbox.length, 1);
  assert.equal(again.data.webhook_outbox[0].event.event, "emeterai.stamped");
  assert.equal(again.data.idem[0].body.data, 1);
  again.close();
});
