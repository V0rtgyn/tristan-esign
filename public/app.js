"use strict";

/* --------------------------------------------------------------- helpers */

const state = {
  info: null,
  types: [],
  docs: [],
  jobs: [],
  stats: null,
  view: "ringkasan",
  detailId: null,
  loadedInfo: false,
  keys: [],
  apiMeta: null,
  newKeyPlain: null,
  webhookKeyId: null,
};

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

const esc = (v) =>
  String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

const fmtDate = (iso) => {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "—";
  return d.toLocaleString("id-ID", { day: "2-digit", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" });
};

function csrfHeader() {
  const m = document.cookie.match(/(?:^|;\s*)esign_csrf=([^;]+)/);
  return m ? { "X-CSRF-Token": decodeURIComponent(m[1]) } : {};
}

async function api(path, opts = {}) {
  const isForm = opts.body instanceof FormData;
  const res = await fetch(path, {
    ...opts,
    headers: { ...(isForm ? {} : { "Content-Type": "application/json" }), ...csrfHeader(), ...(opts.headers || {}) },
  });
  if (res.status === 401) {
    location.href = "/login";
    throw new Error("Sesi berakhir.");
  }
  const ct = res.headers.get("content-type") || "";
  const data = ct.includes("application/json") ? await res.json().catch(() => null) : null;
  if (!res.ok) throw new Error(data?.error?.message || `Permintaan gagal (${res.status}).`);
  return data;
}

let toastTimer;
function toast(msg, kind = "") {
  const el = $("#toast");
  el.textContent = msg;
  el.className = `toast show ${kind}`;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (el.className = "toast"), 3200);
}

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    toast("Tautan disalin.", "ok");
  } catch {
    const ta = document.createElement("textarea");
    ta.value = text;
    document.body.appendChild(ta);
    ta.select();
    document.execCommand("copy");
    ta.remove();
    toast("Tautan disalin.", "ok");
  }
}

/* ---------------------------------------------------------------- labels */

const DOC_STATUS = {
  pending: ["Menunggu", "pending"],
  in_progress: ["Berjalan", "proc"],
  completed: ["Selesai", "ok"],
  declined: ["Ditolak", "err"],
  cancelled: ["Dibatalkan", "muted"],
  expired: ["Kedaluwarsa", "muted"],
};
const SIGNER_STATUS = {
  notified: ["Diundang", "proc"],
  waiting: ["Menunggu", "pending"],
  opened: ["Dibuka", "proc"],
  signed: ["Ditandatangani", "ok"],
  declined: ["Menolak", "err"],
  expired: ["Kedaluwarsa", "muted"],
};
const JOB_STATUS = {
  queued: ["Antre", "pending"],
  processing: ["Diproses", "proc"],
  stamped: ["Selesai", "ok"],
  failed: ["Gagal", "err"],
};

const badge = (map, status) => {
  const [label, cls] = map[status] || [status || "—", "muted"];
  return `<span class="badge ${cls}">${esc(label)}</span>`;
};

/* ------------------------------------------------------------------ data */

async function ensureInfo() {
  if (state.loadedInfo) return;
  const data = await api("/api/info");
  state.info = data.info;
  state.types = data.documentTypes || [];
  state.apiBase = data.apiBase;
  state.loadedInfo = true;
  const isTest = state.info?.mode === "test";
  if (isTest) {
    $("#top-mode").textContent = "SANDBOX";
    $("#mode-pill").textContent = "Mode Sandbox";
  } else {
    $("#top-mode").textContent = "LIVE";
    $("#top-mode").className = "badge ok";
    $("#mode-pill").textContent = "Mode Live";
  }
}

async function loadAll() {
  const [docs, jobs, stats] = await Promise.all([api("/api/documents"), api("/api/emeterai"), api("/api/stats")]);
  state.docs = docs.data || [];
  state.jobs = jobs.data || [];
  state.stats = stats;
}

/* ----------------------------------------------------------------- views */

const TITLES = {
  ringkasan: ["Ringkasan", "Tanda tangan elektronik & meterai digital"],
  kirim: ["Kirim Dokumen", "Unggah PDF, tentukan penanda tangan dan meterai"],
  dokumen: ["Dokumen", "Semua dokumen tanda tangan elektronik"],
  detail: ["Detail Dokumen", "Status penanda tangan dan berkas final"],
  meterai: ["e-Meterai", "Bubuhkan meterai Peruri pada PDF"],
  api: ["API", "Integrasi e-Sign & e-Meterai untuk subdomain tristan.center"],
  pengaturan: ["Pengaturan", "Koneksi Resmi.ID, webhook, dan batas sandbox"],
};

function render() {
  const [title, sub] = TITLES[state.view] || TITLES.ringkasan;
  $("#page-title").textContent = title;
  $("#page-sub").textContent = sub;
  $$("#nav a").forEach((a) => a.classList.toggle("active", a.dataset.view === (state.view === "detail" ? "dokumen" : state.view)));

  const view = $("#view");
  if (state.view === "ringkasan") view.innerHTML = viewRingkasan();
  else if (state.view === "kirim") {
    view.innerHTML = viewKirim();
    bindKirim();
  } else if (state.view === "dokumen") {
    view.innerHTML = viewDokumen();
  } else if (state.view === "detail") {
    view.innerHTML = `<div class="card"><div class="empty"><span class="spinner dark"></span> Memuat dokumen…</div></div>`;
    loadDetail(state.detailId);
  } else if (state.view === "meterai") {
    view.innerHTML = viewMeterai();
    bindMeterai();
  } else if (state.view === "api") {
    view.innerHTML = viewApi();
    bindApi();
  } else if (state.view === "pengaturan") {
    view.innerHTML = viewPengaturan();
  }
}

/* ------------------------------------------------------------- ringkasan */

function statCard(label, value, hint, accent = false) {
  return `<div class="card stat ${accent ? "accent" : ""}">
    <div class="label">${esc(label)}</div>
    <div class="value">${esc(value)}</div>
    <div class="hint">${esc(hint)}</div>
  </div>`;
}

function viewRingkasan() {
  const s = state.stats || { documents: {}, emeterai: {} };
  const docs = state.docs.slice(0, 6);
  const jobs = state.jobs.slice(0, 6);
  const test = state.info?.mode === "test";

  return `
    ${test ? `<div class="notice warn"><div><strong>Mode sandbox aktif.</strong> Dokumen diberi tanda “DOKUMEN UJI”, meterai bersifat simulasi (tidak sah), tanpa biaya. Ganti kunci <span class="mono">dk_test_</span> ke <span class="mono">dk_live_</span> di server saat siap produksi.</div></div>` : ""}

    <div class="grid cols-4 mt-16">
      ${statCard("Dokumen dikirim", s.documents?.total ?? 0, `${s.documents?.pending ?? 0} menunggu tanda tangan`)}
      ${statCard("Selesai ditandatangani", s.documents?.completed ?? 0, "PDF final siap diunduh", true)}
      ${statCard("e-Meterai dibubuhkan", s.emeterai?.stamped ?? 0, `${s.emeterai?.processing ?? 0} sedang diproses`)}
      ${statCard("Gagal / ditolak", (s.emeterai?.failed ?? 0) + (s.documents?.declined ?? 0), "Perlu ditinjau ulang")}
    </div>

    <div class="card mt-24">
      <div class="card-head">
        <div><h2>Dokumen terbaru</h2><p>Kiriman tanda tangan elektronik terakhir.</p></div>
        <a class="secondary-btn sm" href="#/dokumen">Semua dokumen</a>
      </div>
      ${docs.length ? tableDocuments(docs) : `<div class="empty"><span class="big">▤</span>Belum ada dokumen. <a href="#/kirim">Kirim dokumen pertama</a>.</div>`}
    </div>

    <div class="grid cols-2 mt-16">
      <div class="card">
        <div class="card-head"><div><h2>e-Meterai terbaru</h2><p>Pembubuhan meterai digital.</p></div></div>
        ${jobs.length ? tableJobs(jobs) : `<div class="empty"><span class="big">◆</span>Belum ada meterai.</div>`}
      </div>
      <div class="card">
        <div class="card-head"><div><h2>Mulai cepat</h2><p>Alur singkat di portal ini.</p></div></div>
        <div class="stack small">
          <div class="notice info">1. Unggah PDF, isi penanda tangan, lalu kirim untuk ditandatangani.</div>
          <div class="notice info">2. Bagikan tautan tanda tangan — penanda tangan memverifikasi lewat OTP.</div>
          <div class="notice info">3. Setelah semua tanda tangan, e-Meterai (opsional) dibubuhkan otomatis.</div>
          <div class="notice info">4. Unduh PDF final dan verifikasi lewat kode publik Resmi.ID.</div>
          <a class="primary-btn mt-8 full" href="#/kirim">Kirim dokumen baru</a>
        </div>
      </div>
    </div>`;
}

/* ---------------------------------------------- shared table renderers */

function tableDocuments(list) {
  return `<div class="table-wrap"><table>
    <thead><tr><th>Judul</th><th>Status</th><th>Penanda tangan</th><th>Dibuat</th></tr></thead>
    <tbody>
      ${list
        .map((d) => {
          const signed = (d.signers || []).filter((s) => s.status === "signed").length;
          return `<tr class="clickable" data-doc="${esc(d.id)}">
            <td><div class="cell-title">${esc(d.title)}</div><div class="cell-sub mono">${esc(d.id.slice(0, 13))}…</div></td>
            <td>${badge(DOC_STATUS, d.status)}</td>
            <td>${signed}/${(d.signers || []).length} · ${esc(d.signing_order === "sequential" ? "berurutan" : "paralel")}</td>
            <td class="muted small">${esc(fmtDate(d.created_at))}</td>
          </tr>`;
        })
        .join("")}
    </tbody></table></div>`;
}

function tableJobs(list) {
  return `<div class="table-wrap"><table>
    <thead><tr><th>Dokumen</th><th>Status</th><th>Seri</th><th>Aksi</th></tr></thead>
    <tbody>
      ${list
        .map(
          (j) => `<tr>
        <td><div class="cell-title">${esc(j.document_number || j.filename || "(tanpa nama)")}</div><div class="cell-sub">${esc(j.document_type || "")}</div></td>
        <td>${badge(JOB_STATUS, j.status)}</td>
        <td class="mono">${esc(j.serial_number || "—")}</td>
        <td>${j.status === "stamped" ? `<a class="ghost-btn sm" href="/api/emeterai/${esc(j.id)}/file">Unduh</a>` : `<span class="muted small">—</span>`}</td>
      </tr>`
        )
        .join("")}
    </tbody></table></div>`;
}

/* ---------------------------------------------------------------- dokumen */

function viewDokumen() {
  const list = state.docs;
  return `<div class="card">
    <div class="card-head">
      <div><h2>Semua dokumen</h2><p>${list.length} dokumen tanda tangan elektronik.</p></div>
      <a class="primary-btn sm" href="#/kirim">+ Dokumen baru</a>
    </div>
    ${
      list.length
        ? `<div id="doc-list">${tableDocuments(list)}</div>`
        : `<div class="empty"><span class="big">▤</span><div>Belum ada dokumen.</div><a class="primary-btn mt-16" href="#/kirim">Kirim dokumen pertama</a></div>`
    }
  </div>`;
}

async function loadDetail(id) {
  if (!id) {
    location.hash = "#/dokumen";
    return;
  }
  try {
    const { data: d } = await api(`/api/documents/${id}`);
    state.detailId = id;
    $("#view").innerHTML = viewDetail(d);
  } catch (err) {
    $("#view").innerHTML = `<div class="card"><div class="notice err">${esc(err.message)}</div><a class="secondary-btn mt-16" href="#/dokumen">Kembali</a></div>`;
  }
}

function viewDetail(d) {
  const signers = d.signers || [];
  const signed = signers.filter((s) => s.status === "signed").length;
  const canCancel = ["pending", "in_progress"].includes(d.status);
  const verifyCode = typeof d.verification === "string" ? d.verification : d.verification?.code;
  return `
    <div class="flex-between mb-16">
      <a class="ghost-btn" href="#/dokumen">← Semua dokumen</a>
      <div class="flex-between">
        <button class="secondary-btn sm" data-refresh="${esc(d.id)}">Muat ulang</button>
        ${d.status === "completed" ? `<a class="primary-btn sm" href="/api/documents/${esc(d.id)}/file">Unduh PDF final</a>` : ""}
      </div>
    </div>

    <div class="card">
      <div class="card-head">
        <div>
          <h2>${esc(d.title)}</h2>
          <p>${badge(DOC_STATUS, d.status)} <span class="mono">${esc(d.id)}</span></p>
        </div>
        <span class="badge ${d.mode === "live" ? "ok" : "test"}">${d.mode === "live" ? "LIVE" : "DOKUMEN UJI"}</span>
      </div>

      <dl class="kv">
        <dt>Progres</dt><dd>${signed} dari ${signers.length} penanda tangan</dd>
        <dt>Urutan</dt><dd>${d.signing_order === "sequential" ? "Berurutan" : "Paralel"}</dd>
        <dt>Dibuat</dt><dd>${esc(fmtDate(d.created_at))}</dd>
        <dt>Diperbarui</dt><dd>${esc(fmtDate(d.updated_at))}</dd>
        ${d.completed_at ? `<dt>Selesai</dt><dd>${esc(fmtDate(d.completed_at))}</dd>` : ""}
        ${verifyCode ? `<dt>Kode verifikasi</dt><dd class="mono">${esc(verifyCode)}</dd>` : ""}
        ${d.emeterai ? `<dt>e-Meterai</dt><dd>${esc(d.emeterai.document_type || "Ya")}${d.emeterai.serial_numbers?.length ? ` · ${esc(d.emeterai.serial_numbers.join(", "))}` : ""}</dd>` : ""}
        ${d.decline_reason ? `<dt>Alasan penolakan</dt><dd>${esc(d.decline_reason)}</dd>` : ""}
      </dl>
    </div>

    <div class="card">
      <div class="card-head"><div><h2>Penanda tangan</h2><p>Tautan tanda tangan bersifat pribadi — hanya untuk penerima.</p></div></div>
      <div class="table-wrap"><table>
        <thead><tr><th>#</th><th>Nama</th><th>Kontak</th><th>Status</th><th>Tautan</th></tr></thead>
        <tbody>
          ${signers
            .map(
              (s) => `<tr>
                <td class="muted">${esc(s.order || "")}</td>
                <td><div class="cell-title">${esc(s.name)}</div><div class="cell-sub">${esc(s.role || "signer")}</div></td>
                <td class="small">${esc(s.email || "")}</td>
                <td>${badge(SIGNER_STATUS, s.status)}</td>
                <td>${
                  s.sign_url
                    ? `<div class="copy-row"><button class="secondary-btn sm" data-copy="${esc(s.sign_url)}">Salin tautan</button></div>`
                    : ["waiting", "notified"].includes(s.status)
                      ? `<button class="ghost-btn sm" data-relink="${esc(d.id)}|${esc(s.id)}">Terbitkan tautan</button>`
                      : `<span class="muted small">—</span>`
                }</td>
              </tr>`
            )
            .join("")}
        </tbody>
      </table></div>
    </div>

    <div class="card">
      <div class="flex-between">
        <div class="small muted">
          ${d.status === "completed" ? "Dokumen selesai. PDF final memuat QR verifikasi, hash SHA-256, dan jejak audit." : "Dokumen masih dalam proses."}
          ${verifyCode ? ` Verifikasi publik tersedia di <a href="https://docs.resmi.id" target="_blank" rel="noopener">docs.resmi.id</a>.` : ""}
        </div>
        <div class="flex-between">
          <a class="secondary-btn sm" href="/api/documents/${esc(d.id)}/file?type=original">PDF asli</a>
          ${canCancel ? `<button class="danger-btn sm" data-cancel="${esc(d.id)}">Batalkan dokumen</button>` : ""}
        </div>
      </div>
    </div>`;
}

/* ------------------------------------------------------------ form kirim */

function signerRow(index) {
  return `<div class="signer-row" data-row>
    <span class="num">${index}</span>
    <input type="text" name="name" placeholder="Nama lengkap" required />
    <input type="email" name="email" class="email" placeholder="email@perusahaan.id" required />
    <input type="text" name="phone" class="phone" placeholder="WhatsApp (opsional)" />
    <select name="auth" class="auth" title="Verifikasi identitas">
      <option value="email_otp">OTP email</option>
      <option value="whatsapp_otp">OTP WhatsApp</option>
      <option value="none">Tanpa OTP</option>
    </select>
    <button type="button" class="icon-btn" data-remove-row title="Hapus">×</button>
  </div>`;
}

function viewKirim() {
  return `
    <form id="form-doc" class="stack" style="gap:16px">
      <div class="card">
        <div class="card-head"><div><h2>1. Dokumen</h2><p>PDF maksimal 25 MB, hingga 200 halaman.</p></div></div>
        <label class="drop" id="doc-drop">
          <input type="file" id="doc-file" accept="application/pdf,.pdf" required />
          <div class="dz-icon">⬆</div>
          <strong id="doc-drop-title">Letakkan PDF di sini atau klik untuk memilih</strong>
          <span id="doc-drop-sub">Hanya berkas .pdf</span>
        </label>
        <div class="field mt-16">
          <label for="doc-title">Judul dokumen <span class="opt">(tampil di email penanda tangan)</span></label>
          <input type="text" id="doc-title" maxlength="200" placeholder="Contoh: Perjanjian Kerja Sama PT Maju" required />
        </div>
        <div class="field mb-8">
          <label for="doc-message">Pesan untuk penanda tangan <span class="opt">(opsional)</span></label>
          <textarea id="doc-message" maxlength="1000" placeholder="Mohon tinjau dan tanda tangani dokumen berikut."></textarea>
        </div>
      </div>

      <div class="card">
        <div class="card-head">
          <div><h2>2. Penanda tangan</h2><p>Hingga 20 orang. Tanpa akun — cukup tautan dan OTP.</p></div>
          <div class="seg" id="order-seg">
            <button type="button" class="on" data-order="parallel">Paralel</button>
            <button type="button" data-order="sequential">Berurutan</button>
          </div>
        </div>
        <div class="signer-list" id="signer-list">${signerRow(1)}</div>
        <button type="button" class="secondary-btn sm mt-12" id="add-signer">+ Tambah penanda tangan</button>
        <div class="row mt-16">
          <div class="field mb-8">
            <label for="doc-expires">Masa berlaku tautan</label>
            <select id="doc-expires">
              <option value="7">7 hari</option>
              <option value="14">14 hari</option>
              <option value="30" selected>30 hari</option>
              <option value="60">60 hari</option>
              <option value="90">90 hari</option>
            </select>
          </div>
          <div class="field mb-8">
            <label for="doc-ref">Referensi internal <span class="opt">(opsional)</span></label>
            <input type="text" id="doc-ref" maxlength="100" placeholder="PKS/017/X/2026" />
          </div>
        </div>
      </div>

      <div class="card">
        <div class="switch-row">
          <div>
            <h2 style="font-size:15px">3. e-Meterai</h2>
            <p class="small muted mt-8">Bubuhkan meterai Peruri setelah semua pihak menandatangani.</p>
          </div>
          <label class="switch"><input type="checkbox" id="use-meterai" /><span class="track"></span></label>
        </div>
        <div id="meterai-box" style="display:none">
          <div class="row">
            <div class="field">
              <label for="doc-mtype">Jenis dokumen</label>
              <select id="doc-mtype"></select>
            </div>
            <div class="field">
              <label for="doc-mnumber">Nomor dokumen <span class="opt">(opsional)</span></label>
              <input type="text" id="doc-mnumber" maxlength="100" placeholder="PKS/017/X/2026" />
            </div>
          </div>
          <div class="row">
            <div class="field">
              <label for="doc-mpage">Halaman meterai <span class="opt">(kosong = terakhir)</span></label>
              <input type="number" id="doc-mpage" min="1" placeholder="Terakhir" />
            </div>
            <div class="field">
              <label for="doc-mcorner">Posisi</label>
              <select id="doc-mcorner">
                <option value="bottom_right">Kanan bawah</option>
                <option value="bottom_left">Kiri bawah</option>
                <option value="top_right">Kanan atas</option>
                <option value="top_left">Kiri atas</option>
              </select>
            </div>
          </div>
          <div class="notice warn small mt-8">
            ${state.info?.mode === "test" ? "Mode sandbox: meterai simulasi, tidak sah, tanpa biaya." : "Meterai sah Rp10.000 akan dipotong setelah semua tanda tangan selesai."}
          </div>
        </div>
      </div>

      <div class="flex-between">
        <span class="small muted" id="form-hint">Pastikan berkas PDF sudah final sebelum dikirim.</span>
        <button class="primary-btn" type="submit" id="submit-doc">Kirim untuk ditandatangani</button>
      </div>
    </form>
    <div id="kirim-result"></div>`;
}

function bindKirim() {
  const list = $("#signer-list");
  const fileInput = $("#doc-file");

  const fillTypeOptions = () => {
    const sel = $("#doc-mtype");
    sel.innerHTML = state.types.map((t) => `<option value="${esc(t.name)}">${esc(t.name)}</option>`).join("");
  };
  fillTypeOptions();

  fileInput.addEventListener("change", () => {
    const f = fileInput.files[0];
    $("#doc-drop").classList.toggle("has-file", Boolean(f));
    if (f) {
      $("#doc-drop-title").innerHTML = `<span class="file-name">${esc(f.name)}</span>`;
      $("#doc-drop-sub").textContent = `${(f.size / 1024 / 1024).toFixed(2)} MB · siap dikirim`;
      if (!$("#doc-title").value) $("#doc-title").value = f.name.replace(/\.pdf$/i, "");
    }
  });

  const renumber = () => $$("[data-row]", list).forEach((row, i) => ($(".num", row).textContent = i + 1));
  $("#add-signer").addEventListener("click", () => {
    if ($$("[data-row]", list).length >= 20) return toast("Maksimal 20 penanda tangan.");
    list.insertAdjacentHTML("beforeend", signerRow($$("[data-row]", list).length + 1));
  });
  list.addEventListener("click", (e) => {
    const btn = e.target.closest("[data-remove-row]");
    if (!btn) return;
    if ($$("[data-row]", list).length === 1) return toast("Minimal satu penanda tangan.");
    btn.closest("[data-row]").remove();
    renumber();
  });

  const seg = $("#order-seg");
  seg.addEventListener("click", (e) => {
    const b = e.target.closest("button[data-order]");
    if (!b) return;
    $$("button", seg).forEach((x) => x.classList.toggle("on", x === b));
  });

  $("#use-meterai").addEventListener("change", (e) => {
    $("#meterai-box").style.display = e.target.checked ? "block" : "none";
  });

  $("#form-doc").addEventListener("submit", async (e) => {
    e.preventDefault();
    const file = fileInput.files[0];
    if (!file) return toast("Pilih berkas PDF terlebih dahulu.", "err");
    const title = $("#doc-title").value.trim();
    if (!title) return toast("Judul dokumen wajib diisi.", "err");

    const signers = $$("[data-row]", list).map((row, i) => ({
      name: $("[name=name]", row).value.trim(),
      email: $("[name=email]", row).value.trim(),
      phone: $("[name=phone]", row).value.trim(),
      auth: $("[name=auth]", row).value,
      order: i + 1,
    }));
    if (signers.some((s) => !s.name || !s.email)) return toast("Lengkapi nama dan email seluruh penanda tangan.", "err");

    const fd = new FormData();
    fd.append("file", file);
    fd.append("title", title);
    fd.append("signers", JSON.stringify(signers));
    fd.append("signing_order", $("button.on", seg)?.dataset.order || "parallel");
    fd.append("expires_in_days", $("#doc-expires").value);
    fd.append("message", $("#doc-message").value.trim());
    fd.append("external_ref", $("#doc-ref").value.trim());
    if ($("#use-meterai").checked) {
      fd.append("use_emeterai", "1");
      fd.append("emeterai_document_type", $("#doc-mtype").value);
      fd.append("emeterai_document_number", $("#doc-mnumber").value.trim());
      fd.append("emeterai_page", $("#doc-mpage").value);
      fd.append("emeterai_corner", $("#doc-mcorner").value);
    }

    const btn = $("#submit-doc");
    btn.disabled = true;
    btn.innerHTML = `<span class="spinner"></span> Mengirim…`;
    try {
      const { data } = await api("/api/documents", { method: "POST", body: fd });
      renderKirimResult(data);
      state.docs.unshift(data);
      toast("Dokumen terkirim ke penanda tangan.", "ok");
      window.scrollTo({ top: 0, behavior: "smooth" });
    } catch (err) {
      toast(err.message, "err");
    } finally {
      btn.disabled = false;
      btn.textContent = "Kirim untuk ditandatangani";
    }
  });
}

function renderKirimResult(d) {
  const links = (d.signers || []).filter((s) => s.sign_url);
  $("#kirim-result").innerHTML = `
    <div class="card mt-16">
      <div class="card-head">
        <div><h2>Dokumen terkirim</h2><p>${esc(d.title)} · ${esc(d.id)}</p></div>
        ${badge(DOC_STATUS, d.status)}
      </div>
      ${
        links.length
          ? `<div class="notice info small">Tautan tanda tangan hanya ditampilkan sekali. Salin dan kirimkan ke masing-masing penanda tangan melalui kanal aman.</div>
             <div class="stack mt-12">
               ${links
                 .map(
                   (s) => `<div class="copy-row">
                     <div style="flex:1"><div class="cell-title">${esc(s.name)}</div><div class="cell-sub">${esc(s.email || "")}</div></div>
                     <input type="text" readonly value="${esc(s.sign_url)}" />
                     <button type="button" class="secondary-btn sm" data-copy="${esc(s.sign_url)}">Salin</button>
                   </div>`
                 )
                 .join("")}
             </div>`
          : `<div class="notice warn small">Tautan tanda tangan tidak ditampilkan pada respons ini. Buka detail dokumen lalu terbitkan tautan.</div>`
      }
      <div class="mt-16 flex-between">
        <a class="secondary-btn sm" href="#/kirim" data-reset>Kirim dokumen lain</a>
        <a class="primary-btn sm" href="#/dokumen/${esc(d.id)}">Lihat detail dokumen</a>
      </div>
    </div>`;
  const form = $("#form-doc");
  form.reset();
  $("#signer-list").innerHTML = signerRow(1);
  $("#doc-drop").classList.remove("has-file");
  $("#doc-drop-title").textContent = "Letakkan PDF di sini atau klik untuk memilih";
  $("#doc-drop-sub").textContent = "Hanya berkas .pdf";
  $("#meterai-box").style.display = "none";
}

/* --------------------------------------------------------------- meterai */

function viewMeterai() {
  const jobs = state.jobs;
  return `
    <div class="grid cols-2" style="align-items:start">
      <form id="form-meterai" class="card">
        <div class="card-head"><div><h2>Bubuhkan e-Meterai</h2><p>Satu PDF, satu meterai. Berlaku untuk dokumen final.</p></div></div>
        <label class="drop" id="met-drop">
          <input type="file" id="met-file" accept="application/pdf,.pdf" required />
          <div class="dz-icon">⬆</div>
          <strong id="met-drop-title">Letakkan PDF di sini atau klik untuk memilih</strong>
          <span id="met-drop-sub">Hanya berkas .pdf · maks 25 MB</span>
        </label>
        <div class="field mt-16">
          <label for="met-type">Jenis dokumen <span class="opt">(wajib, sesuai Peruri)</span></label>
          <select id="met-type"></select>
        </div>
        <div class="field">
          <label for="met-number">Nomor dokumen <span class="opt">(opsional)</span></label>
          <input type="text" id="met-number" maxlength="100" placeholder="INV-2026-0042" />
        </div>
        <div class="row">
          <div class="field">
            <label for="met-page">Halaman</label>
            <input type="number" id="met-page" min="1" value="1" />
          </div>
          <div class="field">
            <label for="met-corner">Posisi</label>
            <select id="met-corner">
              <option value="bottom_right">Kanan bawah</option>
              <option value="bottom_left">Kiri bawah</option>
              <option value="top_right">Kanan atas</option>
              <option value="top_left">Kiri atas</option>
            </select>
          </div>
        </div>
        <div class="notice ${state.info?.mode === "test" ? "warn" : "info"} small mb-16">
          ${state.info?.mode === "test" ? "Mode sandbox: meterai simulasi (<span class='mono'>SIM-</span>), tidak sah secara hukum, tanpa biaya." : `Biaya Rp${Number(state.info?.price_idr || 10500).toLocaleString("id-ID")} per meterai, dipotong dari saldo.`}
        </div>
        <button class="primary-btn full" type="submit" id="met-submit">Bubuhkan meterai</button>
      </form>

      <div class="card">
        <div class="card-head"><div><h2>Riwayat meterai</h2><p>${jobs.length} permintaan.</p></div></div>
        <div id="job-list">${jobs.length ? tableJobs(jobs) : `<div class="empty"><span class="big">◆</span>Belum ada meterai dibubuhkan.</div>`}</div>
      </div>
    </div>`;
}

function bindMeterai() {
  const sel = $("#met-type");
  sel.innerHTML = state.types.map((t) => `<option value="${esc(t.name)}">${esc(t.name)}</option>`).join("");
  const fileInput = $("#met-file");
  fileInput.addEventListener("change", () => {
    const f = fileInput.files[0];
    $("#met-drop").classList.toggle("has-file", Boolean(f));
    if (f) {
      $("#met-drop-title").innerHTML = `<span class="file-name">${esc(f.name)}</span>`;
      $("#met-drop-sub").textContent = `${(f.size / 1024 / 1024).toFixed(2)} MB · siap dibubuhi`;
    }
  });

  $("#form-meterai").addEventListener("submit", async (e) => {
    e.preventDefault();
    const file = fileInput.files[0];
    if (!file) return toast("Pilih berkas PDF terlebih dahulu.", "err");
    const fd = new FormData();
    fd.append("file", file);
    fd.append("document_type", sel.value);
    fd.append("document_number", $("#met-number").value.trim());
    fd.append("page", $("#met-page").value || "1");
    fd.append("corner", $("#met-corner").value);

    const btn = $("#met-submit");
    btn.disabled = true;
    btn.innerHTML = `<span class="spinner"></span> Mengirim…`;
    try {
      const { data } = await api("/api/emeterai", { method: "POST", body: fd });
      state.jobs.unshift(data);
      $("#job-list").innerHTML = tableJobs(state.jobs);
      $("#form-meterai").reset();
      $("#met-drop").classList.remove("has-file");
      $("#met-drop-title").textContent = "Letakkan PDF di sini atau klik untuk memilih";
      $("#met-drop-sub").textContent = "Hanya berkas .pdf · maks 25 MB";
      toast("Permintaan meterai diterima, sedang diproses.", "ok");
      pollJobs();
    } catch (err) {
      toast(err.message, "err");
    } finally {
      btn.disabled = false;
      btn.textContent = "Bubuhkan meterai";
    }
  });
}

/* ------------------------------------------------------------------- API */

const API_EVENTS = [
  ["emeterai.stamped", "Meterai selesai dibubuhkan"],
  ["emeterai.failed", "Pembubuhan meterai gagal"],
  ["document.completed", "Semua tanda tangan selesai"],
  ["document.declined", "Dokumen ditolak penanda tangan"],
  ["document.cancelled", "Dokumen dibatalkan"],
];

async function reloadKeys() {
  const d = await api("/api/keys");
  state.keys = d.data || [];
  state.apiMeta = { base_url: d.base_url, rate_limit: d.rate_limit };
}

function keyCard(k) {
  const scopes = (k.scopes || []).map((s) => `<span class="badge ${s === "esign" ? "proc" : "pending"} no-dot">${esc(s)}</span>`).join(" ");
  return `<tr>
    <td><div class="cell-title">${esc(k.name)}</div><div class="cell-sub mono">${esc(k.prefix)}</div></td>
    <td><div class="pill-list">${scopes}</div></td>
    <td>${k.active ? `<span class="badge ok">Aktif</span>` : `<span class="badge muted">Dicabut</span>`}</td>
    <td class="small muted">${k.last_used_at ? esc(fmtDate(k.last_used_at)) : "Belum dipakai"}<div class="cell-sub">${k.request_count || 0} permintaan</div></td>
    <td>${k.webhook ? `<span class="badge proc no-dot">Webhook</span>` : `<span class="muted small">—</span>`}</td>
    <td style="white-space:nowrap">${
      k.active
        ? `<button class="secondary-btn sm" data-webhook-open="${esc(k.id)}">Webhook</button>
           <button class="danger-btn sm" data-revoke="${esc(k.id)}">Cabut</button>`
        : `<span class="muted small">—</span>`
    }</td>
  </tr>`;
}

function viewApi() {
  const base = state.apiMeta?.base_url || `${location.origin}/api/v1`;
  const keys = state.keys;
  const activeKey = keys.find((k) => k.id === state.webhookKeyId);
  const hook = activeKey?.webhook;

  return `
    ${state.newKeyPlain ? `<div class="card mb-16" style="border-color:#86efac;background:#f0fdf4">
      <div class="card-head"><div><h2>Kunci API dibuat</h2><p>Salin sekarang — kunci lengkap hanya ditampilkan sekali.</p></div><span class="badge ok">Baru</span></div>
      <div class="copy-row"><input type="text" readonly value="${esc(state.newKeyPlain)}" /><button class="primary-btn sm" data-copy="${esc(state.newKeyPlain)}">Salin</button></div>
    </div>` : ""}

    <div class="grid cols-2" style="align-items:start">
      <div class="card">
        <div class="card-head"><div><h2>Buat kunci API</h2><p>Untuk aplikasi di subdomain tristan.center.</p></div></div>
        <form id="form-key">
          <div class="field">
            <label for="key-name">Nama aplikasi / kunci</label>
            <input type="text" id="key-name" maxlength="60" placeholder="billing.tristan.center" required />
          </div>
          <div class="field">
            <label>Akses</label>
            <div class="checks">
              <label class="check"><input type="checkbox" name="scope" value="esign" checked /> e-Sign</label>
              <label class="check"><input type="checkbox" name="scope" value="emeterai" checked /> e-Meterai</label>
            </div>
          </div>
          <button class="primary-btn full" type="submit">Buat kunci</button>
        </form>
      </div>

      <div class="card">
        <div class="card-head"><div><h2>Ringkas</h2><p>Detail koneksi API v1.</p></div></div>
        <dl class="kv">
          <dt>Base URL</dt><dd class="mono">${esc(base)}</dd>
          <dt>Autentikasi</dt><dd class="mono">Authorization: Bearer …</dd>
          <dt>Rate limit</dt><dd>${esc(String(state.apiMeta?.rate_limit || 120))} permintaan/menit per kunci</dd>
          <dt>CORS</dt><dd>https://*.tristan.center</dd>
          <dt>Spesifikasi</dt><dd><a href="/api/v1/openapi.json" target="_blank" rel="noopener">openapi.json (3.1)</a></dd>
        </dl>
        <div class="notice info small mt-16">Kunci hanya ditampilkan sekali. Simpan di secret manager aplikasi, jangan di kode klien.</div>
      </div>
    </div>

    <div class="card mt-16">
      <div class="card-head"><div><h2>Kunci API</h2><p>${keys.length} kunci terdaftar (maks. 10 aktif).</p></div></div>
      ${
        keys.length
          ? `<div class="table-wrap"><table>
              <thead><tr><th>Nama</th><th>Akses</th><th>Status</th><th>Pemakaian</th><th>Webhook</th><th>Aksi</th></tr></thead>
              <tbody>${keys.map(keyCard).join("")}</tbody>
            </table></div>`
          : `<div class="empty"><span class="big">⇄</span>Belum ada kunci API.</div>`
      }
    </div>

    ${
      activeKey
        ? `<div class="card mt-16">
          <div class="card-head">
            <div><h2>Webhook · ${esc(activeKey.name)}</h2><p>Notifikasi keluar bertanda tangan HMAC-SHA256 saat status berubah.</p></div>
            <button class="ghost-btn sm" data-webhook-close>×</button>
          </div>
          <form id="form-hook">
            <div class="field">
              <label for="hook-url">URL webhook</label>
              <input type="text" id="hook-url" placeholder="https://billing.tristan.center/api/esign/webhook" value="${esc(hook?.url || "")}" required />
              <div class="hint">Wajib https dan domain tristan.center (atau localhost saat pengembangan).</div>
            </div>
            <div class="field">
              <label>Event</label>
              <div class="checks">
                ${API_EVENTS.map(([ev, label]) => {
                  const on = !hook || (hook.events || []).includes("*") || (hook.events || []).includes(ev);
                  return `<label class="check"><input type="checkbox" name="hook-event" value="${ev}" ${on ? "checked" : ""} /> ${esc(label)}</label>`;
                }).join("")}
              </div>
            </div>
            <div class="flex-between">
              <div class="flex-between">
                <button class="primary-btn sm" type="submit">Simpan webhook</button>
                ${hook ? `<button class="secondary-btn sm" type="button" data-webhook-test="${esc(activeKey.id)}">Kirim uji</button>
                          <button class="danger-btn sm" type="button" data-webhook-del="${esc(activeKey.id)}">Hapus</button>` : ""}
              </div>
            </div>
          </form>
          ${hook ? `<div class="field mt-16 mb-8">
              <label>Rahasia HMAC (whsec)</label>
              <div class="copy-row"><input type="text" readonly value="${esc(hook.secret)}" /><button class="secondary-btn sm" data-copy="${esc(hook.secret)}">Salin</button></div>
              <div class="hint">${hook.last_delivery ? `Pengiriman terakhir: ${esc(hook.last_delivery.event)} · ${hook.last_delivery.ok ? "berhasil" : "gagal"} · ${esc(fmtDate(hook.last_delivery.at))}` : "Belum ada pengiriman."}</div>
            </div>` : ""}
        </div>`
        : ""
    }

    <div class="card mt-16">
      <div class="card-head"><div><h2>Referensi cepat</h2><p>Semua respons JSON: <span class="mono">{ data }</span> atau <span class="mono">{ error: { code, message } }</span>.</p></div></div>
      <div class="table-wrap"><table>
        <thead><tr><th>Metode</th><th>Endpoint</th><th>Fungsi</th></tr></thead>
        <tbody>
          <tr><td><span class="badge proc no-dot">GET</span></td><td class="mono">/me</td><td>Info kunci, kuota, webhook</td></tr>
          <tr><td><span class="badge proc no-dot">POST</span></td><td class="mono">/emeterai</td><td>Bubuhkan meterai (multipart)</td></tr>
          <tr><td><span class="badge proc no-dot">GET</span></td><td class="mono">/emeterai/{id}</td><td>Status job meterai</td></tr>
          <tr><td><span class="badge proc no-dot">GET</span></td><td class="mono">/emeterai/{id}/file</td><td>Unduh PDF bermeterai</td></tr>
          <tr><td><span class="badge proc no-dot">POST</span></td><td class="mono">/documents</td><td>Kirim dokumen untuk ditandatangani</td></tr>
          <tr><td><span class="badge proc no-dot">GET</span></td><td class="mono">/documents/{id}</td><td>Status dokumen</td></tr>
          <tr><td><span class="badge proc no-dot">GET</span></td><td class="mono">/documents/{id}/file</td><td>Unduh PDF final / asli</td></tr>
          <tr><td><span class="badge proc no-dot">POST</span></td><td class="mono">/documents/{id}/cancel</td><td>Batalkan dokumen</td></tr>
          <tr><td><span class="badge proc no-dot">POST</span></td><td class="mono">/documents/{id}/signers/{sid}/link</td><td>Terbitkan tautan tanda tangan</td></tr>
        </tbody>
      </table></div>

      <div class="grid cols-2 mt-16">
        <div>
          <h3 style="font-size:14px;margin-bottom:8px">e-Meterai</h3>
          <pre class="code">curl -X POST ${esc(base)}/emeterai \\
  -H "Authorization: Bearer esk_…" \\
  -H "Idempotency-Key: INV-2026-0042" \\
  -F "file=@invoice.pdf" \\
  -F "document_type=Dokumen Transaksi" \\
  -F "document_number=INV-2026-0042"</pre>
        </div>
        <div>
          <h3 style="font-size:14px;margin-bottom:8px">e-Sign</h3>
          <pre class="code">curl -X POST ${esc(base)}/documents \\
  -H "Authorization: Bearer esk_…" \\
  -F "file=@kontrak.pdf" \\
  -F "title=Perjanjian Kerja Sama" \\
  -F 'signers=[{"name":"Budi","email":"budi@tristan.center"}]' \\
  -F "signing_order=sequential"</pre>
        </div>
      </div>
      <div class="notice info small mt-16">Verifikasi webhook: <span class="mono">HMAC-SHA256(secret, t + "." + body)</span> dibandingkan dengan header <span class="mono">X-Tristan-Signature: t=…,v1=…</span>. Tolak bila selisih waktu &gt; 5 menit.</div>
    </div>`;
}

function bindApi() {
  const form = $("#form-key");
  if (form) {
    form.addEventListener("submit", async (e) => {
      e.preventDefault();
      const name = $("#key-name").value.trim();
      const scopes = $$("input[name=scope]:checked", form).map((c) => c.value);
      if (!name) return toast("Nama kunci wajib diisi.", "err");
      if (!scopes.length) return toast("Pilih minimal satu akses.", "err");
      const btn = $("button[type=submit]", form);
      btn.disabled = true;
      btn.innerHTML = `<span class="spinner"></span> Membuat…`;
      try {
        const { plain_key } = await api("/api/keys", { method: "POST", body: JSON.stringify({ name, scopes }) });
        state.newKeyPlain = plain_key;
        await reloadKeys();
        render();
        toast("Kunci API dibuat. Salin sekarang.", "ok");
      } catch (err) {
        toast(err.message, "err");
        btn.disabled = false;
        btn.textContent = "Buat kunci";
      }
    });
  }

  const hookForm = $("#form-hook");
  if (hookForm) {
    hookForm.addEventListener("submit", async (e) => {
      e.preventDefault();
      const url = $("#hook-url").value.trim();
      const events = $$("input[name=hook-event]:checked", hookForm).map((c) => c.value);
      if (!url) return toast("URL webhook wajib diisi.", "err");
      const btn = $("button[type=submit]", hookForm);
      btn.disabled = true;
      try {
        await api(`/api/keys/${state.webhookKeyId}/webhook`, { method: "PUT", body: JSON.stringify({ url, events }) });
        await reloadKeys();
        render();
        toast("Webhook disimpan.", "ok");
      } catch (err) {
        toast(err.message, "err");
      } finally {
        btn.disabled = false;
      }
    });
  }
}

/* ------------------------------------------------------------- pengaturan */

function viewPengaturan() {
  const info = state.info || {};
  const webhookUrl = `${location.origin}/api/webhook/resmi`;
  return `
    <div class="grid cols-2" style="align-items:start">
      <div class="card">
        <div class="card-head"><div><h2>Koneksi Resmi.ID</h2><p>Kredensial disimpan di server, tidak pernah dikirim ke peramban.</p></div></div>
        <dl class="kv">
          <dt>Mode kunci</dt><dd>${badge(info.mode === "test" ? { test: ["Sandbox", "test"] } : { live: ["Live", "ok"] }, info.mode)}</dd>
          <dt>Status layanan</dt><dd>${info.available ? "Tersedia" : "Tidak tersedia"}</dd>
          <dt>Harga per meterai</dt><dd>${info.price_idr === 0 ? "Gratis (sandbox)" : `Rp${Number(info.price_idr).toLocaleString("id-ID")}`}</dd>
          <dt>Akses kunci</dt><dd>${(info.scopes || []).join(" + ") || "—"}</dd>
          <dt>Batas berkas</dt><dd>${info.max_file_mb || 25} MB · ${info.max_pages || 200} halaman</dd>
          <dt>Batas harian sandbox</dt><dd>${info.test_limit_per_day || "—"} e-Meterai / 50 dokumen</dd>
        </dl>
        <div class="notice info small mt-16">Untuk produksi: buat kunci <span class="mono">dk_live_</span> di dashboard Resmi.ID, isi saldo, lalu ganti <span class="mono">RESMI_API_KEY</span> pada berkas <span class="mono">/opt/esign/.env</span> dan jalankan <span class="mono">systemctl restart esign</span>.</div>
      </div>

      <div class="card">
        <div class="card-head"><div><h2>Webhook</h2><p>Opsional — portal ini juga memantau status lewat polling.</p></div></div>
        <div class="field">
          <label>URL webhook</label>
          <div class="copy-row"><input type="text" readonly value="${esc(webhookUrl)}" /><button class="secondary-btn sm" data-copy="${esc(webhookUrl)}">Salin</button></div>
          <div class="hint">Daftarkan di Dashboard → Developer → Webhook. Event ditandatangani HMAC-SHA256 (<span class="mono">X-Resmi-Signature</span>).</div>
        </div>
        <div class="notice info small">Rahasia webhook diatur lewat <span class="mono">RESMI_WEBHOOK_SECRET</span>. Bila kosong, tanda tangan tidak diverifikasi.</div>
        <hr style="border:0;border-top:1px solid var(--line);margin:18px 0" />
        <h3 style="font-size:14px;margin-bottom:8px">Dokumentasi & API</h3>
        <div class="stack small">
          <a href="https://docs.resmi.id/docs" target="_blank" rel="noopener">Referensi API e-Meterai & e-Sign →</a>
          <a href="https://docs.resmi.id/dashboard/api" target="_blank" rel="noopener">Dashboard kunci API →</a>
          <a href="https://docs.resmi.id" target="_blank" rel="noopener">Verifikasi dokumen publik →</a>
        </div>
        <div class="small muted mt-16 mono">${esc(state.apiBase || "https://docs.resmi.id/api/ext/v1")}</div>
      </div>
    </div>

    <div class="card mt-16">
      <div class="card-head"><div><h2>Tentang portal</h2><p>Tristan Tanda Tangan Elektronik | Meterai Digital</p></div></div>
      <dl class="kv">
        <dt>Status aplikasi</dt><dd><a href="/health" target="_blank" rel="noopener">/health</a></dd>
        <dt>Penyimpanan</dt><dd>Lokal di server (JSON + berkas PDF)</dd>
        <dt>Alamat publik</dt><dd>${esc(location.origin)}</dd>
        <dt>Dasar hukum</dt><dd>UU ITE Pasal 5 & 11 · PP 71/2019 · UU 10/2020 (bea meterai)</dd>
      </dl>
    </div>`;
}

/* ------------------------------------------------------------- interactions */

document.addEventListener("click", async (e) => {
  const copyBtn = e.target.closest("[data-copy]");
  if (copyBtn) {
    e.preventDefault();
    return copyText(copyBtn.dataset.copy);
  }

  const revokeBtn = e.target.closest("[data-revoke]");
  if (revokeBtn) {
    if (!confirm("Cabut kunci ini? Semua aplikasi yang memakainya akan ditolak.")) return;
    revokeBtn.disabled = true;
    try {
      await api(`/api/keys/${revokeBtn.dataset.revoke}`, { method: "DELETE" });
      await reloadKeys();
      render();
      toast("Kunci API dicabut.", "ok");
    } catch (err) {
      toast(err.message, "err");
      revokeBtn.disabled = false;
    }
    return;
  }

  const hookOpen = e.target.closest("[data-webhook-open]");
  if (hookOpen) {
    state.webhookKeyId = hookOpen.dataset.webhookOpen;
    render();
    return;
  }

  if (e.target.closest("[data-webhook-close]")) {
    state.webhookKeyId = null;
    render();
    return;
  }

  const hookTest = e.target.closest("[data-webhook-test]");
  if (hookTest) {
    hookTest.disabled = true;
    try {
      await api(`/api/keys/${hookTest.dataset.webhookTest}/webhook/test`, { method: "POST" });
      toast("Event uji dikirim. Cek endpoint penerima.", "ok");
    } catch (err) {
      toast(err.message, "err");
    } finally {
      hookTest.disabled = false;
    }
    return;
  }

  const hookDel = e.target.closest("[data-webhook-del]");
  if (hookDel) {
    if (!confirm("Hapus webhook kunci ini?")) return;
    try {
      await api(`/api/keys/${hookDel.dataset.webhookDel}/webhook`, { method: "DELETE" });
      await reloadKeys();
      render();
      toast("Webhook dihapus.", "ok");
    } catch (err) {
      toast(err.message, "err");
    }
    return;
  }

  const resetLink = e.target.closest("[data-reset]");
  if (resetLink) {
    e.preventDefault();
    const result = $("#kirim-result");
    if (result) result.innerHTML = "";
    return;
  }

  const docRow = e.target.closest("[data-doc]");
  if (docRow) {
    location.hash = `#/dokumen/${docRow.dataset.doc}`;
    return;
  }

  const refreshBtn = e.target.closest("[data-refresh]");
  if (refreshBtn) {
    refreshBtn.disabled = true;
    refreshBtn.textContent = "Memuat…";
    await loadDetail(refreshBtn.dataset.refresh);
    await refreshStats();
    return;
  }

  const relinkBtn = e.target.closest("[data-relink]");
  if (relinkBtn) {
    const [docId, signerId] = relinkBtn.dataset.relink.split("|");
    relinkBtn.disabled = true;
    try {
      const { data } = await api(`/api/documents/${docId}/signers/${signerId}/link`, { method: "POST" });
      await loadDetail(docId);
      const s = (data.signers || []).find((x) => x.id === signerId);
      if (s?.sign_url) copyText(s.sign_url);
      toast("Tautan baru diterbitkan.", "ok");
    } catch (err) {
      toast(err.message, "err");
      relinkBtn.disabled = false;
    }
    return;
  }

  const cancelBtn = e.target.closest("[data-cancel]");
  if (cancelBtn) {
    if (!confirm("Batalkan dokumen ini? Penanda tangan tidak dapat lagi menandatangani.")) return;
    cancelBtn.disabled = true;
    try {
      await api(`/api/documents/${cancelBtn.dataset.cancel}/cancel`, { method: "POST", body: JSON.stringify({}) });
      toast("Dokumen dibatalkan.", "ok");
      await loadDetail(cancelBtn.dataset.cancel);
      await refreshStats();
    } catch (err) {
      toast(err.message, "err");
      cancelBtn.disabled = false;
    }
  }
});

$("#logout-btn").addEventListener("click", async () => {
  await api("/api/logout", { method: "POST" }).catch(() => {});
  location.href = "/login";
});

/* ------------------------------------------------------------------ router */

async function refreshStats() {
  try {
    const [stats, docs] = await Promise.all([api("/api/stats"), api("/api/documents")]);
    state.stats = stats;
    state.docs = docs.data || [];
  } catch {
    /* abaikan */
  }
}

function route() {
  const parts = location.hash.replace(/^#\/?/, "").split("/").filter(Boolean);
  const view = parts[0] || "ringkasan";
  state.view = view === "dokumen" && parts[1] ? "detail" : view;
  state.detailId = parts[1] || null;
  if (view === "api") {
    reloadKeys()
      .catch((err) => toast(err.message, "err"))
      .finally(() => render());
    return;
  }
  render();
}

async function pollJobs() {
  const active = state.jobs.filter((j) => ["queued", "processing"].includes(j.status));
  if (!active.length) return;
  let changed = false;
  for (const job of active) {
    try {
      const { data } = await api(`/api/emeterai/${job.id}`);
      Object.assign(job, data);
      changed = true;
    } catch {
      /* coba lagi di siklus berikutnya */
    }
  }
  if (changed && state.view === "meterai") {
    const el = $("#job-list");
    if (el) el.innerHTML = tableJobs(state.jobs);
  }
}

setInterval(() => {
  if (state.view === "meterai") pollJobs();
  if (state.view === "detail" && state.detailId) {
    const d = state.docs.find((x) => x.id === state.detailId);
    if (d && ["pending", "in_progress"].includes(d.status)) loadDetail(state.detailId);
  }
}, 12000);

window.addEventListener("hashchange", route);

(async function boot() {
  try {
    await ensureInfo();
    await loadAll();
  } catch (err) {
    toast(err.message, "err");
  }
  if (!location.hash) location.hash = "#/ringkasan";
  route();
})();
