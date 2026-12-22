"use strict";

const crypto = require("crypto");

const RATE_LIMIT = Number(process.env.API_RATE_LIMIT || 120); // permintaan per menit per kunci
const buckets = new Map();

function hashKey(raw) {
  return crypto.createHash("sha256").update(raw).digest("hex");
}

/** Perbandingan hash tahan waktu (panjang sama; hash SHA-256 heksadesimal 64 byte). */
function safeEqualHash(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const left = Buffer.from(a, "utf8");
  const right = Buffer.from(b, "utf8");
  if (left.length !== right.length) return false;
  return crypto.timingSafeEqual(left, right);
}

/**
 * Cari kunci API aktif yang cocok dengan kunci mentah. Hanya kunci aktif yang
 * diperiksa dan dihitung; seluruh kunci aktif dipindai tanpa early-return agar
 * waktu respons tidak membocorkan posisi/keberadaan kunci.
 */
function findActiveKeyByRaw(raw, apiKeys) {
  if (typeof raw !== "string" || !raw) return null;
  const hash = hashKey(raw);
  let match = null;
  for (const key of Array.isArray(apiKeys) ? apiKeys : []) {
    if (!key || key.active === false) continue;
    if (safeEqualHash(key.hash, hash)) match = key;
  }
  return match;
}

function modePrefix() {
  return String(process.env.RESMI_API_KEY || "").startsWith("dk_live") ? "live" : "test";
}

function generateKey() {
  const plain = `esk_${modePrefix()}_${crypto.randomBytes(24).toString("hex")}`;
  return {
    plain,
    hash: hashKey(plain),
    prefix: `${plain.slice(0, 14)}…${plain.slice(-4)}`,
    mode: modePrefix(),
  };
}

function scopesOf(value) {
  const list = Array.isArray(value) ? value : [];
  return [...new Set(list.filter((s) => s === "esign" || s === "emeterai"))];
}

function rateCheck(keyId) {
  const now = Date.now();
  let b = buckets.get(keyId);
  if (!b || now - b.start >= 60_000) {
    b = { start: now, count: 0 };
    buckets.set(keyId, b);
  }
  b.count += 1;
  return {
    allowed: b.count <= RATE_LIMIT,
    limit: RATE_LIMIT,
    remaining: Math.max(0, RATE_LIMIT - b.count),
    reset: Math.ceil((b.start + 60_000) / 1000),
  };
}

function corsMiddleware(req, res, next) {
  const origin = req.get("Origin") || "";
  const allowed =
    !origin ||
    origin === "https://tristan.center" ||
    /^https:\/\/([a-z0-9-]+\.)+tristan\.center$/.test(origin) ||
    origin === "http://localhost:3000" ||
    origin === "http://127.0.0.1:3000";
  if (allowed && origin) {
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Vary", "Origin");
    res.setHeader("Access-Control-Allow-Headers", "Authorization, Content-Type, Idempotency-Key, X-Request-Id");
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
    res.setHeader("Access-Control-Expose-Headers", "X-RateLimit-Limit, X-RateLimit-Remaining, X-RateLimit-Reset, X-Request-Id");
    res.setHeader("Access-Control-Max-Age", "600");
  }
  if (req.method === "OPTIONS") return res.status(204).end();
  next();
}

/**
 * Router /api/v1 — autentikasi Bearer API key, CORS untuk *.tristan.center,
 * rate limit, respons JSON seragam.
 */
function createApiRouter(ctx) {
  const { db, resmi, events, upload, helpers } = ctx;
  const { cleanText, isPdf, inspectPdfUpload, uploadCleanup, uploadGuard, quota, jobView, documentView, sha256, storeFile, storeFileCopy, findJobForOwner, findDocForOwner } = helpers;
  const express = require("express");
  const router = express.Router();

  router.use(corsMiddleware);
  router.use(express.json({ limit: "1mb" }));
  router.use((req, res, next) => {
    res.setHeader("X-Request-Id", crypto.randomUUID());
    res.setHeader("Cache-Control", "no-store");
    next();
  });

  router.get("/openapi.json", (req, res) => {
    res.json(openApiSpec());
  });

  // Autentikasi kunci API.
  router.use((req, res, next) => {
    const header = req.get("Authorization") || "";
    const raw = header.startsWith("Bearer ") ? header.slice(7).trim() : "";
    if (!raw) {
      return res.status(401).json({ error: { code: "unauthorized", message: "Sertakan header Authorization: Bearer <kunci API>." } });
    }
    const key = findActiveKeyByRaw(raw, db.data.apiKeys);
    if (!key) {
      return res.status(401).json({ error: { code: "invalid_key", message: "Kunci API tidak valid atau sudah dicabut." } });
    }
    key.last_used_at = new Date().toISOString();
    key.request_count = (key.request_count || 0) + 1;
    db.save();
    req.apiKey = key;

    const rl = rateCheck(key.id);
    res.setHeader("X-RateLimit-Limit", rl.limit);
    res.setHeader("X-RateLimit-Remaining", rl.remaining);
    res.setHeader("X-RateLimit-Reset", rl.reset);
    if (!rl.allowed) {
      res.setHeader("Retry-After", Math.max(1, rl.reset - Math.floor(Date.now() / 1000)));
      return res.status(429).json({ error: { code: "rate_limited", message: `Batas ${rl.limit} permintaan/menit terlampaui.` } });
    }
    next();
  });

  const requireScope = (scope) => (req, res, next) => {
    if (!(req.apiKey.scopes || []).includes(scope)) {
      return res.status(403).json({ error: { code: "insufficient_scope", message: `Kunci API tidak memiliki akses ${scope}.` } });
    }
    next();
  };

  router.get("/me", (req, res) => {
    const k = req.apiKey;
    res.json({
      data: {
        id: k.id,
        name: k.name,
        prefix: k.prefix,
        mode: k.mode,
        scopes: k.scopes,
        active: k.active !== false,
        created_at: k.created_at,
        last_used_at: k.last_used_at || null,
        request_count: k.request_count || 0,
        rate_limit: RATE_LIMIT,
        webhook: (db.data.webhooks || []).find((w) => w.key_id === k.id && w.active)
          ? { configured: true, events: (db.data.webhooks || []).find((w) => w.key_id === k.id && w.active).events }
          : { configured: false },
      },
    });
  });

  /* ------------------------------------------------------------- e-Meterai */

  router.post(
    "/emeterai",
    requireScope("emeterai"),
    uploadGuard,
    upload.single("file"),
    uploadCleanup,
    async (req, res, next) => {
      try {
        const idem = req.get("Idempotency-Key");
        const cached = idemGet(db, req.apiKey.id, idem);
        if (cached) return res.status(cached.status).json({ ...cached.body, replay: true });

        if (!req.file) {
          return res.status(400).json({ error: { code: "file_required", message: "Unggah berkas PDF yang valid pada field 'file'." } });
        }
        const pdf = await inspectPdfUpload(req.file);
        if (!pdf.ok) {
          return res.status(400).json({ error: { code: "file_required", message: "Unggah berkas PDF yang valid pada field 'file'." } });
        }
        const documentType = cleanText(req.body.document_type, 120);
        if (!documentType) {
          return res.status(400).json({ error: { code: "invalid_document_type", message: "Field document_type wajib diisi." } });
        }
        const documentNumber = cleanText(req.body.document_number, 100) || undefined;
        const page = Math.max(1, parseInt(req.body.page, 10) || 1);
        const corner = ["bottom_right", "bottom_left", "top_right", "top_left"].includes(req.body.corner) ? req.body.corner : "bottom_right";
        const externalRef = cleanText(req.body.external_ref, 100) || undefined;

        const quotaCheck = quota.check({ ownerId: req.apiKey.id, addBytes: pdf.size });
        if (!quotaCheck.ok) return res.status(413).json(quota.errorBody(quotaCheck));

        const result = await resmi.createEmeterai({
          file: req.file,
          filename: cleanText(req.file.originalname, 120) || "dokumen.pdf",
          documentType,
          documentNumber,
          page,
          corner,
          externalRef,
          idempotencyKey: idem || `api-${req.apiKey.id}-${crypto.randomUUID()}`,
        });
        const data = result.data;
        await storeFileCopy(db.fileName("meterai-orig", data.id), req.file.path);
        const record = db.upsertJob({
          id: data.id,
          kind: "emeterai",
          owner: req.apiKey.id,
          source: "api",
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

        const body = { data: jobView(record), replay: false };
        idemPut(db, req.apiKey.id, idem, req.path, 202, body);
        res.status(202).json(body);
      } catch (err) {
        next(err);
      }
    }
  );

  router.get("/emeterai", requireScope("emeterai"), (req, res) => {
    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit, 10) || 20));
    const status = cleanText(req.query.status, 20);
    let list = db.listJobs().filter((j) => j.owner === req.apiKey.id);
    if (status) list = list.filter((j) => j.status === status);
    res.json({ data: list.slice(0, limit).map(jobView) });
  });

  router.get("/emeterai/:id", requireScope("emeterai"), async (req, res, next) => {
    try {
      const record = findJobForOwner(req.apiKey.id, req.params.id);
      if (!record) return res.status(404).json({ error: { code: "not_found", message: "Job meterai tidak ditemukan." } });
      if (["queued", "processing"].includes(record.status)) {
        const prev = record.status;
        const data = (await resmi.getEmeterai(record.id)).data;
        const updated = db.upsertJob({
          ...record,
          status: data.status,
          serial_number: data.serial_number || null,
          completed_at: data.completed_at || null,
          error: data.error || null,
          updated_at: new Date().toISOString(),
        });
        events.maybeJob(prev, updated);
        return res.json({ data: jobView(updated) });
      }
      res.json({ data: jobView(record) });
    } catch (err) {
      next(err);
    }
  });

  router.get("/emeterai/:id/file", requireScope("emeterai"), async (req, res, next) => {
    try {
      const record = findJobForOwner(req.apiKey.id, req.params.id);
      if (!record) return res.status(404).json({ error: { code: "not_found", message: "Job meterai tidak ditemukan." } });
      const name = db.fileName("meterai", record.id);
      if (!db.hasFile(name)) {
        if (record.status !== "stamped") {
          return res.status(409).json({ error: { code: "not_ready", message: "Dokumen belum selesai dibubuhi meterai." } });
        }
        const file = await resmi.getEmeteraiFile(record.id);
        storeFile(name, file.buffer);
      }
      res.setHeader("Content-Type", "application/pdf");
      res.setHeader("Content-Disposition", `attachment; filename="bermeterai-${record.id.slice(0, 8)}.pdf"`);
      res.send(db.readFile(name));
    } catch (err) {
      next(err);
    }
  });

  /* ---------------------------------------------------------------- e-Sign */

  router.post(
    "/documents",
    requireScope("esign"),
    uploadGuard,
    upload.single("file"),
    uploadCleanup,
    async (req, res, next) => {
      try {
        const idem = req.get("Idempotency-Key");
        const cached = idemGet(db, req.apiKey.id, idem);
        if (cached) return res.status(cached.status).json({ ...cached.body, replay: true });

        if (!req.file) {
          return res.status(400).json({ error: { code: "file_required", message: "Unggah berkas PDF yang valid pada field 'file'." } });
        }
        const pdf = await inspectPdfUpload(req.file);
        if (!pdf.ok) {
          return res.status(400).json({ error: { code: "file_required", message: "Unggah berkas PDF yang valid pada field 'file'." } });
        }
        const title = cleanText(req.body.title, 200);
        if (!title) return res.status(400).json({ error: { code: "invalid_title", message: "Field title wajib diisi." } });

        let signers;
        try {
          signers = JSON.parse(req.body.signers || "[]");
        } catch {
          return res.status(400).json({ error: { code: "invalid_signers", message: "Field signers harus berupa JSON array." } });
        }
        if (!Array.isArray(signers) || signers.length < 1 || signers.length > 20) {
          return res.status(400).json({ error: { code: "invalid_signers", message: "Isi 1–20 penanda tangan." } });
        }
        signers = signers.map((s, i) => {
          const name = cleanText(s?.name, 120);
          const email = cleanText(s?.email, 180);
          if (!name || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) {
            const err = new Error(`Penanda tangan #${i + 1}: nama dan email wajib valid.`);
            err.status = 400;
            err.code = "invalid_signers";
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
            return res.status(400).json({ error: { code: "invalid_fields", message: "Field fields harus berupa JSON array." } });
          }
          if (!Array.isArray(fields)) fields = [];
        }

        let emeterai;
        if (req.body.emeterai) {
          try {
            emeterai = typeof req.body.emeterai === "string" ? JSON.parse(req.body.emeterai) : req.body.emeterai;
          } catch {
            return res.status(400).json({ error: { code: "invalid_emeterai", message: "Field emeterai harus berupa JSON objek." } });
          }
          if (!emeterai || !cleanText(emeterai.document_type, 120)) {
            return res.status(400).json({ error: { code: "invalid_emeterai", message: "emeterai.document_type wajib diisi." } });
          }
        }

        const signingOrder = req.body.signing_order === "sequential" ? "sequential" : "parallel";
        const message = cleanText(req.body.message, 1000) || undefined;
        const expiresIn = Math.min(90, Math.max(1, parseInt(req.body.expires_in_days, 10) || 30));
        const externalRef = cleanText(req.body.external_ref, 100) || undefined;

        const quotaCheck = quota.check({ ownerId: req.apiKey.id, addBytes: pdf.size });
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
          idempotencyKey: idem || `api-${req.apiKey.id}-${crypto.randomUUID()}`,
        });

        const data = result.data;
        await storeFileCopy(db.fileName("doc-orig", data.id), req.file.path);
        const record = db.upsertDocument({
          id: data.id,
          owner: req.apiKey.id,
          source: "api",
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

        const body = { data: documentView(record), replay: false };
        idemPut(db, req.apiKey.id, idem, req.path, 201, body);
        res.status(201).json(body);
      } catch (err) {
        next(err);
      }
    }
  );

  router.get("/documents", requireScope("esign"), (req, res) => {
    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit, 10) || 20));
    const status = cleanText(req.query.status, 20);
    let list = db.listDocuments().filter((d) => d.owner === req.apiKey.id);
    if (status) list = list.filter((d) => d.status === status);
    res.json({ data: list.slice(0, limit).map(documentView) });
  });

  router.get("/documents/:id", requireScope("esign"), async (req, res, next) => {
    try {
      const record = findDocForOwner(req.apiKey.id, req.params.id);
      if (!record) return res.status(404).json({ error: { code: "not_found", message: "Dokumen tidak ditemukan." } });
      if (["completed", "declined", "cancelled"].includes(record.status)) {
        return res.json({ data: documentView(record) });
      }
      const prev = record.status;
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
      events.maybeDoc(prev, updated);
      res.json({ data: documentView(updated) });
    } catch (err) {
      next(err);
    }
  });

  router.get("/documents/:id/file", requireScope("esign"), async (req, res, next) => {
    try {
      const record = findDocForOwner(req.apiKey.id, req.params.id);
      if (!record) return res.status(404).json({ error: { code: "not_found", message: "Dokumen tidak ditemukan." } });
      const type = req.query.type === "original" ? "original" : undefined;
      const name = type === "original" ? db.fileName("doc-orig", record.id) : db.fileName("doc", record.id);
      if (!db.hasFile(name)) {
        if (type !== "original" && record.status !== "completed") {
          return res.status(409).json({ error: { code: "not_ready", message: "Dokumen belum selesai ditandatangani." } });
        }
        const file = await resmi.getDocumentFile(record.id, type);
        storeFile(name, file.buffer);
      }
      res.setHeader("Content-Type", "application/pdf");
      res.setHeader("Content-Disposition", `attachment; filename="${type === "original" ? "asli" : "final"}-${record.id.slice(0, 8)}.pdf"`);
      res.send(db.readFile(name));
    } catch (err) {
      next(err);
    }
  });

  router.post("/documents/:id/cancel", requireScope("esign"), async (req, res, next) => {
    try {
      const record = findDocForOwner(req.apiKey.id, req.params.id);
      if (!record) return res.status(404).json({ error: { code: "not_found", message: "Dokumen tidak ditemukan." } });
      const reason = cleanText(req.body?.reason, 300) || undefined;
      const prev = record.status;
      await resmi.cancelDocument(record.id, reason);
      const updated = db.upsertDocument({ ...record, status: "cancelled", updated_at: new Date().toISOString() });
      events.maybeDoc(prev, updated);
      res.json({ data: documentView(updated) });
    } catch (err) {
      next(err);
    }
  });

  router.post("/documents/:id/signers/:signerId/link", requireScope("esign"), async (req, res, next) => {
    try {
      const record = findDocForOwner(req.apiKey.id, req.params.id);
      if (!record) return res.status(404).json({ error: { code: "not_found", message: "Dokumen tidak ditemukan." } });
      const result = await resmi.reissueLink(record.id, req.params.signerId);
      const signUrl = result?.data?.sign_url || result?.sign_url;
      const signers = (record.signers || []).map((s) => (s.id === req.params.signerId ? { ...s, sign_url: signUrl || s.sign_url } : s));
      const updated = db.upsertDocument({ ...record, signers, updated_at: new Date().toISOString() });
      res.json({ data: { signer_id: req.params.signerId, sign_url: signUrl || null, document: documentView(updated) } });
    } catch (err) {
      next(err);
    }
  });

  // Galat khas API v1.
  router.use((req, res) => {
    res.status(404).json({ error: { code: "not_found", message: "Endpoint API tidak ditemukan." } });
  });

  router.use((err, req, res, next) => {
    if (res.headersSent) return next(err);
    if (err && err.name === "MulterError") {
      return res.status(413).json({ error: { code: "file_too_large", message: err.code === "LIMIT_FILE_SIZE" ? "Berkas melebihi 25 MB." : err.message } });
    }
    if (err instanceof resmi.ResmiError) {
      const status = err.status >= 400 && err.status < 600 ? err.status : 502;
      return res.status(status).json({ error: { code: err.code, message: err.message } });
    }
    if (err && err.status && err.code) {
      return res.status(err.status).json({ error: { code: err.code, message: err.message } });
    }
    console.error("[api/v1]", err);
    res.status(500).json({ error: { code: "internal_error", message: "Terjadi kesalahan di server." } });
  });

  return router;
}

/* ------------------------------------------------------------ idempotensi */

const IDEM_TTL = 24 * 3600 * 1000;

function idemGet(db, keyId, key) {
  if (!key) return null;
  const list = db.data.idem || [];
  const hit = list.find((e) => e.key_id === keyId && e.key === key);
  if (!hit) return null;
  if (Date.now() - new Date(hit.created_at).getTime() > IDEM_TTL) return null;
  return hit;
}

function idemPut(db, keyId, key, route, status, body) {
  if (!key) return;
  db.data.idem = (db.data.idem || []).filter((e) => !(e.key_id === keyId && e.key === key));
  db.data.idem.push({ key_id: keyId, key, route, status, body, created_at: new Date().toISOString() });
  if (db.data.idem.length > 500) db.data.idem.splice(0, db.data.idem.length - 500);
  db.save();
}

/* ------------------------------------------------------------ OpenAPI 3.1 */

function openApiSpec() {
  const signer = {
    type: "object",
    required: ["name", "email"],
    properties: {
      name: { type: "string" },
      email: { type: "string", format: "email" },
      phone: { type: "string" },
      auth: { type: "string", enum: ["email_otp", "whatsapp_otp", "none"], default: "email_otp" },
      role: { type: "string", enum: ["signer", "approver"] },
      order: { type: "integer" },
    },
  };
  const error = {
    type: "object",
    properties: { error: { type: "object", properties: { code: { type: "string" }, message: { type: "string" } } } },
  };
  return {
    openapi: "3.1.0",
    info: {
      title: "Tristan Tanda Tangan Elektronik API",
      version: "1.0.0",
      description: "API e-Sign dan e-Meterai untuk aplikasi di lingkungan tristan.center.",
    },
    servers: [{ url: "https://esign.tristan.center/api/v1" }],
    security: [{ bearer: [] }],
    components: {
      securitySchemes: { bearer: { type: "http", scheme: "bearer" } },
      schemas: {
        Signer: signer,
        Error: error,
        Job: {
          type: "object",
          properties: {
            id: { type: "string" },
            status: { type: "string", enum: ["queued", "processing", "stamped", "failed"] },
            serial_number: { type: ["string", "null"] },
            download_url: { type: ["string", "null"] },
          },
        },
        Document: {
          type: "object",
          properties: {
            id: { type: "string" },
            status: { type: "string", enum: ["pending", "in_progress", "completed", "declined", "cancelled"] },
            signers: { type: "array", items: signer },
            verification: { type: ["object", "null"] },
          },
        },
      },
    },
    paths: {
      "/me": { get: { summary: "Info kunci API", responses: { 200: { description: "OK" } } } },
      "/emeterai": {
        post: {
          summary: "Bubuhkan e-Meterai pada PDF",
          parameters: [{ name: "Idempotency-Key", in: "header", schema: { type: "string" } }],
          requestBody: {
            required: true,
            content: {
              "multipart/form-data": {
                schema: {
                  type: "object",
                  required: ["file", "document_type"],
                  properties: {
                    file: { type: "string", format: "binary" },
                    document_type: { type: "string" },
                    document_number: { type: "string" },
                    page: { type: "integer", default: 1 },
                    corner: { type: "string", enum: ["bottom_right", "bottom_left", "top_right", "top_left"] },
                    external_ref: { type: "string" },
                  },
                },
              },
            },
          },
          responses: { 202: { description: "Diterima" }, 401: { description: "Kunci tidak valid", content: { "application/json": { schema: error } } } },
        },
        get: { summary: "Daftar job meterai", responses: { 200: { description: "OK" } } },
      },
      "/emeterai/{id}": {
        get: { summary: "Status job meterai", parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }], responses: { 200: { description: "OK" } } },
      },
      "/emeterai/{id}/file": {
        get: { summary: "Unduh PDF bermeterai", parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }], responses: { 200: { description: "PDF", content: { "application/pdf": {} } } } },
      },
      "/documents": {
        post: {
          summary: "Kirim dokumen untuk ditandatangani",
          parameters: [{ name: "Idempotency-Key", in: "header", schema: { type: "string" } }],
          requestBody: {
            required: true,
            content: {
              "multipart/form-data": {
                schema: {
                  type: "object",
                  required: ["file", "title", "signers"],
                  properties: {
                    file: { type: "string", format: "binary" },
                    title: { type: "string" },
                    signers: { type: "string", description: "JSON array dari Signer" },
                    fields: { type: "string", description: "JSON array posisi tanda tangan" },
                    emeterai: { type: "string", description: "JSON objek {document_type, document_number, page, corner}" },
                    signing_order: { type: "string", enum: ["parallel", "sequential"] },
                    message: { type: "string" },
                    expires_in_days: { type: "integer", minimum: 1, maximum: 90 },
                    external_ref: { type: "string" },
                  },
                },
              },
            },
          },
          responses: { 201: { description: "Dibuat" } },
        },
        get: { summary: "Daftar dokumen", responses: { 200: { description: "OK" } } },
      },
      "/documents/{id}": {
        get: { summary: "Status dokumen", parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }], responses: { 200: { description: "OK" } } },
      },
      "/documents/{id}/file": {
        get: {
          summary: "Unduh PDF",
          parameters: [
            { name: "id", in: "path", required: true, schema: { type: "string" } },
            { name: "type", in: "query", schema: { type: "string", enum: ["final", "original"] } },
          ],
          responses: { 200: { description: "PDF", content: { "application/pdf": {} } } },
        },
      },
      "/documents/{id}/cancel": {
        post: { summary: "Batalkan dokumen", parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }], responses: { 200: { description: "OK" } } },
      },
      "/documents/{id}/signers/{signerId}/link": {
        post: {
          summary: "Terbitkan tautan tanda tangan baru",
          parameters: [
            { name: "id", in: "path", required: true, schema: { type: "string" } },
            { name: "signerId", in: "path", required: true, schema: { type: "string" } },
          ],
          responses: { 200: { description: "OK" } },
        },
      },
    },
  };
}

module.exports = {
  createApiRouter,
  generateKey,
  hashKey,
  safeEqualHash,
  findActiveKeyByRaw,
  corsMiddleware,
  openApiSpec,
  RATE_LIMIT,
};
