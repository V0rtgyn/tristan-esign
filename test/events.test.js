"use strict";

/**
 * Uji webhook keluar Esign (format v1 + outbox).
 *   node --test test/events.test.mjs
 *
 * `fetch` diganti tiruan; DB memakai stub in-memory sehingga tidak menyentuh data produksi.
 */
const { test } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const { Events, RETRY_DELAYS, MAX_ATTEMPTS } = require("../lib/events.js");

function makeDb() {
  return {
    data: {
      webhooks: [
        {
          id: "wh_uji",
          key_id: "key_uji",
          url: "https://contoh.tristan.center/webhook",
          secret: "whsec_rahasia_uji",
          active: true,
          events: ["*"],
        },
      ],
      webhook_outbox: [],
      deliveries: [],
    },
    save() {},
  };
}

function makeEvents() {
  const db = makeDb();
  const events = new Events(db, (r) => ({ id: r.id }), (r) => ({ id: r.id }));
  events.processDue = async () => {};
  return { db, events };
}

test("kontrak retry mengikuti spesifikasi (5 mnt, 30 mnt, 2 jam, 6 jam)", () => {
  assert.deepEqual(RETRY_DELAYS, [300_000, 1_800_000, 7_200_000, 21_600_000]);
  assert.equal(MAX_ATTEMPTS, 5);
});

test("event yang diantrekan memuat envelope v1 (id, event, created_at, data) + alias type", () => {
  const { db, events } = makeEvents();
  events.dispatch("key_uji", "document.completed", { id: "doc_1" });
  assert.equal(db.data.webhook_outbox.length, 1);
  const event = db.data.webhook_outbox[0].event;
  assert.match(event.id, /^evt_[0-9a-f-]{36}$/);
  assert.equal(event.event, "document.completed");
  assert.equal(event.type, "document.completed");
  assert.ok(!Number.isNaN(Date.parse(event.created_at)));
  assert.deepEqual(event.data, { id: "doc_1" });
});

test("pengiriman mengirim X-Tristan-Signature v1, X-Tristan-Delivery, X-Tristan-Key-Id", async () => {
  const { db, events } = makeEvents();
  const calls = [];
  globalThis.fetch = async (url, opts) => {
    calls.push({ url: String(url), opts });
    return new Response("{}", { status: 200 });
  };
  events.dispatch("key_uji", "emeterai.stamped", { id: "job_1" });
  const rec = db.data.webhook_outbox[0];
  await events.attempt(rec.id);

  assert.equal(calls.length, 1);
  const { headers, body } = calls[0].opts;
  assert.equal(calls[0].url, "https://contoh.tristan.center/webhook");
  assert.equal(headers["X-Tristan-Event"], "emeterai.stamped");
  assert.equal(headers["X-Tristan-Delivery"], rec.id);
  assert.equal(headers["X-Tristan-Key-Id"], "key_uji");

  const match = /^t=(\d+),v1=([a-f0-9]{64})$/.exec(headers["X-Tristan-Signature"]);
  assert.ok(match, "format tanda tangan harus t=<unix>,v1=<hex>");
  const ts = Number(match[1]);
  assert.ok(Math.abs(Math.floor(Date.now() / 1000) - ts) <= 30);
  const expected = crypto
    .createHmac("sha256", "whsec_rahasia_uji")
    .update(`${match[1]}.${body}`)
    .digest("hex");
  assert.equal(match[2], expected, "HMAC harus atas byte body persis");

  assert.equal(rec.status, "delivered");
  assert.equal(rec.last_status_code, 200);
  assert.equal(db.data.deliveries.length, 1);
  assert.equal(db.data.deliveries[0].ok, true);
  assert.equal(db.data.webhooks[0].last_delivery.ok, true);
});

test("kegagalan menjadwalkan retry sesuai kontrak lalu dead-letter + ALERT", async () => {
  const { db, events } = makeEvents();
  globalThis.fetch = async () => new Response("galat", { status: 500 });
  events.dispatch("key_uji", "document.declined", { id: "doc_2" });
  const rec = db.data.webhook_outbox[0];

  const before = Date.now();
  await events.attempt(rec.id);
  assert.equal(rec.status, "pending");
  assert.equal(rec.attempts, 1);
  assert.ok(rec.next_attempt_at >= before + RETRY_DELAYS[0]);

  const alerts = [];
  const originalError = console.error;
  console.error = (...args) => alerts.push(args.join(" "));
  try {
    rec.attempts = MAX_ATTEMPTS - 1;
    rec.next_attempt_at = 0;
    await events.attempt(rec.id);
  } finally {
    console.error = originalError;
  }
  assert.equal(rec.status, "failed");
  assert.equal(rec.attempts, MAX_ATTEMPTS);
  assert.ok(alerts.some((line) => line.startsWith("[ALERT]") && line.includes("document.declined")));
});

test("deliver() untuk uji webhook dari dashboard mengantrekan dan terkirim", async () => {
  const { db, events } = makeEvents();
  const calls = [];
  globalThis.fetch = async (url, opts) => {
    calls.push(opts);
    return new Response("{}", { status: 200 });
  };
  const hook = db.data.webhooks[0];
  events.deliver(hook, "webhook.test", { message: "Uji" });
  const rec = db.data.webhook_outbox[0];
  assert.equal(rec.event.event, "webhook.test");
  assert.equal(rec.event.type, "webhook.test");
  await events.attempt(rec.id);
  assert.equal(rec.status, "delivered");
  assert.equal(calls[0].headers["X-Tristan-Event"], "webhook.test");
  assert.equal(calls[0].headers["X-Tristan-Delivery"], rec.id);
});

test("event tanpa hook aktif tidak masuk outbox", () => {
  const { db, events } = makeEvents();
  db.data.webhooks[0].active = false;
  events.dispatch("key_uji", "document.completed", { id: "doc_3" });
  assert.equal(db.data.webhook_outbox.length, 0);
});

test("secret kosong membatalkan pengiriman (tidak menandatangani dengan kunci kosong)", async () => {
  const { db, events } = makeEvents();
  let called = false;
  globalThis.fetch = async () => {
    called = true;
    return new Response("{}", { status: 200 });
  };
  db.data.webhooks[0].secret = "";
  events.dispatch("key_uji", "document.completed", { id: "doc_4" });
  const rec = db.data.webhook_outbox[0];
  const originalError = console.error;
  console.error = () => {};
  try {
    await events.attempt(rec.id);
  } finally {
    console.error = originalError;
  }
  assert.equal(called, false);
  assert.equal(rec.status, "failed");
  assert.match(rec.last_error, /secret/);
});
