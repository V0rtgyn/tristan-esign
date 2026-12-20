# Deploy Log — esign.tristan.center

## Tanggal
16 Desember 2026

## Ringkasan
Portal **Tristan Tanda Tangan Elektronik | Meterai Digital** dipasang di CT baru Proxmox dan dipublikasikan lewat Cloudflare Tunnel.

| Item | Nilai |
|---|---|
| VMID | **112** |
| Hostname | `esign.tristan.center` |
| IP | `172.72.4.218/24` (bridge `Intranet`, gw `172.72.4.1`) |
| Template | `debian-12-standard_12.12-1_amd64` |
| Resource | 2 vCPU · 2048 MB RAM · 512 MB swap · 8 GB disk (`local-lvm`) |
| Fitur | `nesting=1`, unprivileged, `onboot=1`, timezone Asia/Jakarta |
| Runtime | Node.js **20.20.2**, Express, systemd `esign` |
| Bind | `127.0.0.1:3000` |
| Data | `/opt/esign/data` (db.json + files) |

## Cloudflare
| Item | Nilai |
|---|---|
| Tunnel | `tristan-esign` |
| Tunnel ID | `a21675aa-28e2-421a-855a-4699f8de82b9` |
| Ingress | `esign.tristan.center` → `http://127.0.0.1:3000` |
| DNS | CNAME `esign` → `a21675aa-28e2-421a-855a-4699f8de82b9.cfargotunnel.com` (proxied) |
| Connector | `cloudflared 2026.12.0` di dalam CT 112, service enabled |
| Metadata | `/root/esign/esign-tunnel.json` (600) |

## DNS internal (PowerDNS ns1)
- Ditambahkan: `esign.tristan.center` A `104.21.36.104` dan `172.67.192.145`, TTL 300.
- ns2 tersinkron via NOTIFY. Resolver lokal `10.0.32.1` dapat menyimpan NXDOMAIN negatif hingga TTL cache habis (maks. 1 jam).

## Integrasi Resmi.ID
- Base URL `https://docs.resmi.id/api/ext/v1`
- Kunci **sandbox** `dk_test_…` — mode `test`, scopes `emeterai` + `esign`, gratis.
- e-Meterai test: serial `SIM-…`, dokumen diberi tanda DOKUMEN UJI, tanpa email/WhatsApp sungguhan.
- Batas sandbox: 100 meterai & 50 dokumen per 24 jam.

## Uji yang dilakukan
| Uji | Hasil |
|---|---|
| `/health` via edge | 200 JSON |
| Login portal (cookie sesi) | 200, akses `/` 200 |
| Tanpa sesi → `/api/*` | 401 JSON, `/` 302 ke `/login` |
| `POST /api/emeterai` | 202 `queued` |
| Polling status | `stamped`, serial `SIM-28E800FC…` / `SIM-E0C6AF99…` |
| Unduh PDF bermeterai | 200 `application/pdf` (±1,4 KB) |
| `POST /api/documents` 2 penanda tangan | 201, `sign_url` terbit |
| Halaman tanda tangan Resmi.ID | 200 (UA peramban) |
| DNS publik `@1.1.1.1` | dua A record Cloudflare |
| Data uji | dibersihkan; `data/` kosong |

## Kredensial
Kata sandi portal tersimpan di `/root/esign/.portal-credentials` (600). Kunci API & secret ada di `/root/esign/.env` dan `/opt/esign/.env` (600).

## Langkah berikutnya
1. Ubah `ESIGN_PASSWORD` bila perlu, lalu `systemctl restart esign` di CT 112.
2. Daftarkan webhook `https://esign.tristan.center/api/webhook/resmi` di dashboard Resmi.ID (opsional).
3. Saat siap produksi: ganti `RESMI_API_KEY` ke `dk_live_…`, isi saldo bisnis, restart.
4. Opsional: tambahkan kartu `esign` pada halaman `tristan.center`.

## Pembaruan 17 Desember 2026 — API publik v1
Ditambahkan API publik untuk konsumen di lingkungan `tristan.center`:

- **Kunci API** (`esk_test_…` / `esk_live_…`) dengan hash SHA-256, scope `esign`/`emeterai`, maks. 10 kunci, dapat dicabut; UI baru di menu **API**.
- **Endpoint** `/api/v1`: `/me`, `/emeterai` (buat/daftar/status/unduh), `/documents` (buat/daftar/status/unduh/batal/terbitkan tautan).
- **OpenAPI 3.1** di `/api/v1/openapi.json`.
- **Rate limit** 120/menit per kunci + header `X-RateLimit-*` dan `X-Request-Id`.
- **Idempotensi** 24 jam via `Idempotency-Key` (maks. 500 entri).
- **Webhook keluar** per kunci, HMAC-SHA256 (`X-Tristan-Signature`), retry 3×, hanya URL `https://*.tristan.center` (localhost untuk uji).
- **CORS** terbatas `https://*.tristan.center`; OPTIONS 204.
- Isolasi data: kunci hanya melihat record yang dibuatnya (`owner`), record portal tidak terekspos.

Uji: kunci dibuat via UI/API, `/me` 200, e-Meterai `queued → stamped` + unduh PDF 200, idempotensi `replay: true`, dokumen 2 penanda tangan 201, webhook uji diterima dengan HMAC valid, kunci palsu 401, kunci tanpa scope 403, preflight CORS 204. Data uji dibersihkan; `data/` kosong dan service aktif.

## Pembaruan 17 Desember 2026 — produksi (live)

- `RESMI_API_KEY` diganti dari `dk_test_…` ke **`dk_live_…`** (akses e-Meterai + e-Sign).
- `GET /emeterai/info` mengonfirmasi: `mode: live`, `price_idr: 10500`, `available: true`, `scopes: [emeterai, esign]`, `simulated: false`.
- Portal otomatis menampilkan badge **LIVE**; kunci API baru berprefix `esk_live_`.
- `RESMI_WEBHOOK_SECRET` diisi `whsec_…` untuk verifikasi webhook masuk; diuji: tanpa tanda tangan 400, HMAC valid 200.
- Tidak ada transaksi berbayar yang dijalankan saat verifikasi (hanya endpoint info yang gratis).
