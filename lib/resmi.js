"use strict";

const fs = require("node:fs");
const API_BASE = process.env.RESMI_API_BASE || "https://docs.resmi.id/api/ext/v1";

class ResmiError extends Error {
  constructor(status, code, message, details) {
    super(message);
    this.name = "ResmiError";
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

function apiKey() {
  const key = process.env.RESMI_API_KEY;
  if (!key) throw new ResmiError(500, "missing_api_key", "RESMI_API_KEY belum diatur di server.");
  return key;
}

async function call(pathname, { method = "GET", body, headers = {}, timeout = 45000, expectBinary = false } = {}) {
  const h = { Authorization: `Bearer ${apiKey()}`, Accept: "application/json", ...headers };
  const init = { method, headers: h, signal: AbortSignal.timeout(timeout), redirect: "follow" };
  if (body instanceof FormData) {
    init.body = body;
  } else if (body !== undefined) {
    h["Content-Type"] = "application/json";
    init.body = JSON.stringify(body);
  }

  let res;
  try {
    res = await fetch(`${API_BASE}${pathname}`, init);
  } catch (err) {
    const timedOut = err && (err.name === "TimeoutError" || err.name === "AbortError");
    throw new ResmiError(
      timedOut ? 504 : 502,
      timedOut ? "upstream_timeout" : "upstream_unreachable",
      timedOut ? "Resmi.ID tidak merespons tepat waktu." : `Gagal menghubungi Resmi.ID: ${err.message}`
    );
  }

  if (expectBinary && res.ok) {
    return { buffer: Buffer.from(await res.arrayBuffer()), contentType: res.headers.get("content-type") || "application/pdf" };
  }

  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    /* bukan JSON */
  }

  if (!res.ok) {
    const e = (json && json.error) || {};
    throw new ResmiError(res.status, e.code || `http_${res.status}`, e.message || text.slice(0, 300) || "Permintaan ke Resmi.ID gagal.", json);
  }

  return json;
}


/**
 * Siapkan bagian "file" untuk FormData. Bila `file.path` tersedia (unggahan
 * streaming di disk), pakai `fs.openAsBlob` agar berkas dialirkan ke upstream
 * tanpa dimuat penuh ke memori; `buffer` lama tetap didukung.
 */
async function formFilePart(file, buffer, filename) {
  if (file && typeof file.path === "string") {
    if (typeof fs.openAsBlob === "function") {
      const blob = await fs.openAsBlob(file.path, { type: "application/pdf" });
      return { blob, name: file.originalname || file.filename || filename || "dokumen.pdf" };
    }
    const raw = fs.readFileSync(file.path);
    return { blob: new Blob([raw], { type: "application/pdf" }), name: file.originalname || filename || "dokumen.pdf" };
  }
  return { blob: new Blob([buffer], { type: "application/pdf" }), name: filename || "dokumen.pdf" };
}

function info() {
  return call("/emeterai/info");
}

function documentTypes() {
  return call("/emeterai/document-types");
}

async function createEmeterai({ buffer, file, filename, documentType, documentNumber, page, corner, x, y, externalRef, idempotencyKey }) {
  const form = new FormData();
  const part = await formFilePart(file, buffer, filename);
  form.append("file", part.blob, part.name);
  form.append("document_type", documentType);
  if (documentNumber) form.append("document_number", documentNumber);
  if (page) form.append("page", String(page));
  if (corner) form.append("corner", corner);
  if (x !== undefined && x !== null && x !== "") form.append("x", String(x));
  if (y !== undefined && y !== null && y !== "") form.append("y", String(y));
  if (externalRef) form.append("external_ref", externalRef);
  const headers = idempotencyKey ? { "Idempotency-Key": idempotencyKey } : {};
  return call("/emeterai", { method: "POST", body: form, headers, timeout: 60000 });
}

function getEmeterai(id) {
  return call(`/emeterai/${encodeURIComponent(id)}`);
}

function getEmeteraiFile(id) {
  return call(`/emeterai/${encodeURIComponent(id)}/file`, { expectBinary: true, timeout: 60000 });
}

function listEmeterai(limit = 50) {
  return call(`/emeterai?limit=${encodeURIComponent(limit)}`);
}

async function createDocument({ buffer, file, filename, title, signers, fields, emeterai, signingOrder, message, expiresInDays, externalRef, idempotencyKey }) {
  const form = new FormData();
  const part = await formFilePart(file, buffer, filename);
  form.append("file", part.blob, part.name);
  form.append("title", title);
  form.append("signers", JSON.stringify(signers));
  if (fields && fields.length) form.append("fields", JSON.stringify(fields));
  if (emeterai) form.append("emeterai", JSON.stringify(emeterai));
  if (signingOrder) form.append("signing_order", signingOrder);
  if (message) form.append("message", message);
  if (expiresInDays) form.append("expires_in_days", String(expiresInDays));
  if (externalRef) form.append("external_ref", externalRef);
  const headers = idempotencyKey ? { "Idempotency-Key": idempotencyKey } : {};
  return call("/documents", { method: "POST", body: form, headers, timeout: 60000 });
}

function getDocument(id) {
  return call(`/documents/${encodeURIComponent(id)}`);
}

function getDocumentFile(id, type) {
  const q = type ? `?type=${encodeURIComponent(type)}` : "";
  return call(`/documents/${encodeURIComponent(id)}/file${q}`, { expectBinary: true, timeout: 60000 });
}

function cancelDocument(id, reason) {
  return call(`/documents/${encodeURIComponent(id)}/cancel`, { method: "POST", body: reason ? { reason } : {} });
}

function reissueLink(documentId, signerId) {
  return call(`/documents/${encodeURIComponent(documentId)}/signers/${encodeURIComponent(signerId)}/link`, { method: "POST" });
}

module.exports = {
  API_BASE,
  ResmiError,
  call,
  info,
  documentTypes,
  createEmeterai,
  getEmeterai,
  getEmeteraiFile,
  listEmeterai,
  createDocument,
  getDocument,
  getDocumentFile,
  cancelDocument,
  reissueLink,
};
