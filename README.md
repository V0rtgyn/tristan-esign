# Tristan Tanda Tangan Elektronik | Meterai Digital

Portal internal untuk mengirim dokumen PDF untuk ditandatangani secara elektronik (e-Sign) dan membubuhkan e-Meterai Peruri, terintegrasi dengan API Resmi.ID.

- **Alamat publik:** https://esign.tristan.center
- **Server:** CT 112 di Proxmox `10.0.32.36` — hostname `esign.tristan.center`, IP `172.72.4.218/24`
- **Aplikasi:** Node.js 20 + Express, systemd service `esign`, bind `127.0.0.1:3000`
- **Publikasi:** Cloudflare Tunnel `tristan-esign` (cloudflared berjalan di dalam CT)
- **Penyimpanan:** `/opt/esign/data` (JSON + PDF), di luar kode agar aman saat redeploy
- **Mode API:** live (`dk_live_…`) — e-Meterai dan tanda tangan sah, biaya per transaksi

## Struktur

```
/root/esign
├── server.js              API + auth + webhook + halaman
├── lib/resmi.js           klien API Resmi.ID (e-Sign & e-Meterai)
├── lib/store.js           penyimpanan JSON atomik
├── public/                UI (index, login, app.js, style.css)
├── deploy/deploy.sh       deploy kode + restart
├── deploy/cf-setup.sh     buat tunnel + DNS Cloudflare (idempoten)
├── deploy/esign.service   unit systemd
├── .env                   kredensial (600, tidak ikut terpaket)
└── .portal-credentials    kata sandi portal (600)
```

## API publik v1

Portal mengekspos REST API agar aplikasi di subdomain `tristan.center` lain (billing, ppob, smm, wagateway, dll.) dapat memakai e-Sign dan e-Meterai.

- **Base URL:** `https://esign.tristan.center/api/v1`
- **Spesifikasi:** `https://esign.tristan.center/api/v1/openapi.json` (OpenAPI 3.1)
- **Autentikasi:** `Authorization: Bearer esk_test_…` (kunci dibuat di portal → menu **API**)
- **CORS:** hanya `https://*.tristan.center` (dan localhost saat pengembangan)
- **Rate limit:** 120 permintaan/menit per kunci; header `X-RateLimit-Limit/Remaining/Reset`
- **Idempotensi:** header `Idempotency-Key` pada POST; pengulangan mengembalikan respons sama (`replay: true`)

| Metode | Endpoint | Keterangan |
|---|---|---|
| GET | `/me` | Info kunci, scope, pemakaian, status webhook |
| POST | `/emeterai` | Bubuhkan meterai (multipart: `file`, `document_type`, `document_number`, `page`, `corner`) |
| GET | `/emeterai` | Daftar job milik kunci (`limit`, `status`) |
| GET | `/emeterai/{id}` | Status job + serial |
| GET | `/emeterai/{id}/file` | Unduh PDF bermeterai |
| POST | `/documents` | Kirim dokumen (multipart: `file`, `title`, `signers`, `fields`, `emeterai`, `signing_order`) |
| GET | `/documents` | Daftar dokumen milik kunci |
| GET | `/documents/{id}` | Status dokumen + penanda tangan |
| GET | `/documents/{id}/file` | PDF final (`?type=original` untuk asli) |
| POST | `/documents/{id}/cancel` | Batalkan dokumen |
| POST | `/documents/{id}/signers/{sid}/link` | Terbitkan `sign_url` baru |

Contoh:

```bash
KEY=esk_test_…
curl -X POST https://esign.tristan.center/api/v1/emeterai \
  -H "Authorization: Bearer $KEY" \
  -H "Idempotency-Key: INV-2026-0042" \
  -F "file=@invoice.pdf" \
  -F "document_type=Dokumen Transaksi" \
  -F "document_number=INV-2026-0042"
```

### Webhook keluar

Atur per kunci API di portal (menu **API** → **Webhook**). Hanya menerima URL `https://*.tristan.center` (localhost untuk uji).

- Event: `emeterai.stamped`, `emeterai.failed`, `document.completed`, `document.declined`, `document.cancelled`, plus `webhook.test`.
- Header: `X-Tristan-Event` dan `X-Tristan-Signature: t=<unix>,v1=<hex>`.
- Verifikasi: `v1 = HMAC-SHA256(secret, t + "." + body_mentah)`; tolak bila selisih waktu > 5 menit.
- Percobaan ulang otomatis hingga 3 kali; riwayat tersimpan di `data/db.json` (maks. 300).

Kunci API disimpan sebagai hash SHA-256; nilai lengkap hanya ditampilkan sekali saat dibuat. Maksimal 10 kunci aktif, dapat dicabut kapan saja.

## Operasional

```bash
# deploy ulang kode (dari mesin ini)
/root/esign/deploy/deploy.sh

# status & log di CT
ssh root@10.0.32.36 'pct exec 112 -- systemctl status esign'
ssh root@10.0.32.36 'pct exec 112 -- journalctl -u esign -f'

# cek kesehatan
curl https://esign.tristan.center/health
```

Data (dokumen, job meterai, PDF) berada di `/opt/esign/data`. Backup cukup menyalin direktori tersebut.

### Backend SQLite (WAL)

State (`jobs`, `documents`, `apiKeys`, `webhooks`, `deliveries`, `webhook_outbox`, `idem`, `meta`)
disimpan di `db.json` secara bawaan. Setel `ESIGN_BACKEND=sqlite` untuk memakai `db.sqlite`
(better-sqlite3, `journal_mode=WAL`, satu transaksi per `save()`) dengan antarmuka `Store`
yang sama.

```bash
# migrasi + verifikasi (cadangan db.json.pre-sqlite-<ts>; db.json tidak diubah)
DATA_DIR=/opt/esign/data node scripts/migrate-sqlite.js
# aktifkan di .env: ESIGN_BACKEND=sqlite  → systemctl restart esign
curl -s localhost:3000/health   # "storage":"sqlite"
```

- **Rollback:** kosongkan `ESIGN_BACKEND` lalu restart; `db.json` masih utuh (perubahan
  selama SQLite aktif tidak tertulis ke JSON).
- **Backup:** salin `db.sqlite` beserta `db.sqlite-wal`/`-shm` (mode 600, direktori data 700).
- **Uji:** `test/store-sqlite.test.js`; suite penuh juga lulus saat `ESIGN_BACKEND=sqlite`.

## Konfigurasi (.env)

| Variabel | Keterangan |
|---|---|
| `RESMI_API_KEY` | kunci API Resmi.ID. Sekarang `dk_live_…` (produksi). |
| `RESMI_API_BASE` | `https://docs.resmi.id/api/ext/v1` |
| `RESMI_WEBHOOK_SECRET` | rahasia HMAC webhook (opsional). |
| `ESIGN_PASSWORD` | kata sandi login portal. |
| `SESSION_SECRET` | kunci tanda tangan cookie sesi. |
| `PUBLIC_BASE_URL` | `https://esign.tristan.center` |
| `DATA_DIR` | direktori data (`/opt/esign/data`); berkas arsip di `files/`. |
| `NODE_ENV` | `production` di CT112; mode produksi mewajibkan `UPLOAD_TMP_DIR`. |
| `UPLOAD_TMP_DIR` | direktori unggahan sementara (`/opt/esign/data/tmp-uploads`, 0700 milik user layanan, harus di dalam `ReadWritePaths`). Unit systemd menyetel default ini; jangan pakai `/tmp`. |
| `ESIGN_BACKEND` | `json` (bawaan, `db.json`) atau `sqlite` (`db.sqlite`, WAL). Lihat bagian Backend SQLite. |
| `UPLOAD_QUOTA_BYTES` | batas total penyimpanan berkas arsip (`files/`); `0`/kosong = nonaktif (bawaan). Unggahan yang melebihi batas ditolak `413 storage_quota_exceeded` sebelum memanggil Resmi.ID. Berkas lama tidak dihapus otomatis. |
| `UPLOAD_QUOTA_BYTES_PER_KEY` | batas opsional per kunci API untuk berkas milik job/dokumen dengan `owner` kunci tersebut; `0`/kosong = nonaktif (bawaan). Hanya berlaku untuk unggahan `/api/v1`. |

### Mode produksi (live)

Status: **aktif** sejak 17 Desember 2026 — `RESMI_API_KEY` memakai `dk_live_…`.

- e-Meterai sah Rp10.500/meterai (termasuk bea Rp10.000), dipotong saat permintaan diterima dan dikembalikan otomatis bila gagal.
- e-Sign Rp5.000/penanda tangan, dipotong saat dokumen dikirim; e-Meterai pada dokumen Rp10.000 setelah dibubuhkan.
- Email/WhatsApp OTP **benar-benar terkirim**; tautan tanda tangan berlaku nyata.
- Saldo bisnis harus mencukupi, jika tidak API mengembalikan `402 insufficient_balance`.
- Kunci API portal yang baru dibuat otomatis berprefix `esk_live_`.

Untuk kembali ke sandbox (uji tanpa biaya): ganti `RESMI_API_KEY` ke `dk_test_…`, restart service. Tidak ada perubahan kode.

## Webhook (opsional)

URL: `https://esign.tristan.center/api/webhook/resmi`
Daftarkan di Dashboard → Developer → Webhook. Verifikasi HMAC-SHA256 header `X-Resmi-Signature` memakai `RESMI_WEBHOOK_SECRET`. Tanpa webhook, portal tetap memperbarui status lewat polling otomatis (setiap 12 detik) dan tombol “Muat ulang”.

Event yang ditangani: `emeterai.stamped`, `emeterai.failed`, `signer.*`, `document.completed`, `document.cancelled`.

## Cloudflare

- Tunnel: `tristan-esign` → `http://127.0.0.1:3000`
- DNS: `esign.tristan.center` CNAME `a21675aa-28e2-421a-855a-4699f8de82b9.cfargotunnel.com` (proxied)
- Metadata (zone/tunnel/DNS id) disimpan di `esign-tunnel.json` (600).
- DNS internal (PowerDNS ns1/ns2) ditambahkan: `esign` → `104.21.36.104` dan `172.67.192.145`.

## Catatan keamanan

- Kunci API hanya di server; UI tidak pernah menerima kunci.
- Portal dilindungi kata sandi (cookie sesi HttpOnly, Secure, SameSite=Lax) dan pembatasan 6 percobaan login per 5 menit.
- Berkas hasil dan asli disimpan di server; tautan unduh melewati autentikasi portal.
- Tautan tanda tangan bersifat pribadi dan hanya ditampilkan sekali di respons pembuatan; dapat diterbitkan ulang dari halaman detail.

## CI

GitHub Actions: `.github/workflows/ci.yml` (push `main`/`feat/orchestration`,
pull request ke `main`, dan manual).

- **test** — Node `20.20.2`, `npm ci`, `npm test`, `npm audit --audit-level=high`.
- **security** — gitleaks (blocking) + Semgrep OSS `--config=auto` (SARIF artifact).
- Validasi lokal: `npm test` dan gitleaks default config → 0 temuan.
