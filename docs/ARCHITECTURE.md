# Arsitektur

## Alur request

```
client
  │  POST /v1/text-to-speech/{voice}?output_format=...
  ▼
Bun.serve  (src/proxy.ts)
  │  strip hop-by-hop + kredensial client
  ▼
requestWithRotation  (src/api.ts)
  │  loop maks. N kali (N = jumlah key)
  │
  ├─ pool.next()           round-robin, skip cooldown/disabled
  ├─ fetch(upstream, xi-api-key)
  ├─ 2xx / 4xx lain        → return
  ├─ 401 quota            → cooldown 1 jam, lanjut key berikutnya
  ├─ 401 invalid          → disable, lanjut
  ├─ 429                  → cooldown (Retry-After / backoff), lanjut
  └─ 403 / 5xx            → return apa adanya
  ▼
Response body dipipe langsung (streaming, tanpa buffer)
```

## State machine key

```
        ┌──────────── success ────────────┐
        │                                 │
     active ── 429 / quota ──► cooldown ──┘ (setelah cooldownUntil lewat)
        │
        └── 401 invalid ──► disabled  (terminal sampai proses restart)
```

- `cooldown` punya `cooldownUntil` + `reason`; transisi balik ke `active` dicek *lazy* saat `next()` dipanggil, bukan pakai timer.
- `disabled` tidak pernah otomatis pulih. Restart proses = pool bersih.
- Tidak ada state ke disk. Proxy sengaja stateless: kalau crash, cukup start ulang.

## Keputusan desain

| Keputusan | Alasan |
|---|---|
| Round-robin, bukan least-used | Sederhana, deterministik, dan menyebar beban merata tanpa perlu tracking kuota real-time (yang butuh request ekstra ke `/v1/user/subscription`). |
| Baca body hanya pada 401/429 | Supaya response audio/streaming tidak pernah dibuffer. Status itu selalu JSON kecil. |
| `403` tidak dirotasi | 403 = IP tidak di-allowlist atau scope key kurang. Ganti key tidak mengubah hasil, cuma buang waktu. |
| `5xx` tidak dirotasi | Masalah upstream/ElevenLabs, bukan key. Client dapat error asli. |
| Cooldown tidak persist | Menghindari state file yang bisa basi; restart = reset yang jelas. Konsekuensi: cooldown hilang saat restart. |
| Proxy bind `127.0.0.1` | Default aman. Untuk expose ke jaringan, pakai `--token` + reverse proxy TLS. |
| Strip `accept-encoding` | Bun fetch sudah dekompresi; meneruskan header bisa menghasilkan body ganda-terkompresi. `content-encoding`/`content-length` response juga dibuang karena body hasil dekode panjangnya beda. |
| Mask ASCII di header | Header HTTP harus ASCII; mask `…` (U+2026) bikin `Response` melempar error. `maskKeyAscii()` dipakai khusus header. |

## Batasan

- Rotasi hanya pada level *request*, bukan *stream chunk*. Kalau stream terputus di tengah, client harus retry sendiri.
- Deteksi "quota habis" berbasis regex pada body 401 (`quota|exceed|credit|insufficient|limit reached`). Kalau ElevenLabs mengubah pesan error, key invalid bisa salah diklasifikasi — cukup ubah `QUOTA_PATTERN` di `src/api.ts`.
- Belum ada metrik Prometheus. `/__keys` + log request sudah cukup untuk skala kecil; tambahkan exporter kalau perlu.
- Concurrency limit ElevenLabs berlaku per workspace, jadi menambah key dari workspace berbeda lebih efektif daripada menambah key di workspace yang sama.

## Test

`tests/rotation.test.ts` memakai mock upstream (`Bun.serve` lokal) untuk memverifikasi:

1. 429 di key pertama → pindah ke key kedua, response sukses.
2. 401 quota → cooldown panjang, bukan disable.
3. 401 invalid → disable.
4. semua key cooldown → `PoolExhaustedError`.

Jalankan: `bun test`.
