# multi-elevenlabs

ElevenLabs API key pool — **local HTTP proxy + CLI** dengan rotasi API key otomatis.
Punya 2, 5, atau 20 key? Taruh semua di satu tempat, aplikasi lo cukup ngobrol sama satu endpoint.

```
client  ──►  localhost:8787  ──►  key pool  ──►  api.elevenlabs.io
             (multi-elevenlabs)   round-robin
                                  + cooldown 429
                                  + disable 401
```

Dibangun dengan **Bun + TypeScript**, zero runtime dependency, single file entry, ~1.1k LOC.

---

## Kenapa

- **Rate limit 429 / concurrency limit** bikin request gagal padahal kuota masih ada → otomatis pindah key.
- **Key kena limit / kredit habis** → key di-cooldown, request tetap jalan pakai key lain.
- **Key invalid / di-revoke** → langsung disable, nggak dipakai lagi sampai proses restart.
- **Nggak perlu ubah kode aplikasi** — cukup ganti `baseURL`, key asli nggak pernah nyebar ke client.

---

## Fitur

| Fitur | Detail |
|---|---|
| HTTP proxy | Semua endpoint `api.elevenlabs.io` diproxy apa adanya, termasuk streaming audio & upload file |
| CLI langsung | `mel tts`, `mel api` — rotasi key tetap aktif tanpa proxy |
| Rotasi | Round-robin + skip key yang cooldown/disabled |
| 429 handling | Hormati `Retry-After`, kalau nggak ada pakai exponential backoff (30s → 15m) |
| Quota handling | `401 quota_exceeded` → cooldown 1 jam (configurable), bukan dianggap key mati |
| 401 invalid | Key di-disable untuk sisa proses + alasan dicatat |
| Observability | `GET /health`, `GET /__keys`, header `x-mel-key` / `x-mel-attempts` di tiap response |
| Proteksi proxy | Opsional `--token` (Bearer), karena default bind ke `127.0.0.1` |
| CORS | Preflight `OPTIONS` dijawab langsung, aman untuk client browser |
| Deploy | Instalasi script, `bun link`, standalone binary, Docker, systemd |

---

## Instalasi

### 1. Script installer (paling cepat)

```sh
curl -fsSL https://raw.githubusercontent.com/suriyadi15/multi-elevenlabs/main/install.sh | sh
```

Installer akan: cek/install Bun → clone repo ke `~/.local/share/multi-elevenlabs` → bikin wrapper `~/.local/bin/mel` → bikin config kosong di `~/.config/multi-elevenlabs/config.json`.

Mau binary standalone (nggak butuh Bun saat runtime, ~100 MB):

```sh
curl -fsSL .../install.sh | sh -s -- --compile
```

### 2. Manual (dev mode)

```sh
git clone https://github.com/suriyadi15/multi-elevenlabs.git
cd multi-elevenlabs
bun install
bun link          # bikin command `mel` global
mel --version
```

### 3. Docker

```sh
docker build -t multi-elevenlabs .
docker run -p 8787:8787 -e MEL_KEYS="main=sk_xxx,backup=sk_yyy" multi-elevenlabs
```

---

## Setup API key

Tiga cara, urutan prioritas: **flag → env → file config**.

```sh
# 1. flag
mel serve --keys "main=sk_aaa,backup=sk_bbb"

# 2. env (paling praktis untuk service)
export MEL_KEYS="main=sk_aaa,backup=sk_bbb"

# 3. file config
cat > ~/.config/multi-elevenlabs/config.json <<'EOF'
{
  "keys": [
    { "key": "sk_aaa", "label": "main" },
    { "key": "sk_bbb", "label": "backup" }
  ],
  "host": "127.0.0.1",
  "port": 8787
}
EOF
```

Cek dulu semuanya kebaca dan valid:

```sh
mel keys     # status pool
mel check    # hit /v1/user/subscription per key -> sisa karakter + tier
```

---

## Proxy

```sh
mel serve                 # http://127.0.0.1:8787
mel serve --port 9000 --token s3cret
```

Client tinggal arahkan base URL ke proxy. Key yang dikirim client diabaikan (boleh dummy).

```sh
curl http://127.0.0.1:8787/v1/voices -H 'xi-api-key: dummy'
```

```ts
// JS SDK
const client = new ElevenLabsClient({
  apiKey: "dummy",
  baseURL: "http://127.0.0.1:8787",
});
```

```python
# Python SDK
from elevenlabs.client import ElevenLabs
client = ElevenLabs(api_key="dummy", base_url="http://127.0.0.1:8787")
```

Streaming tetap streaming — body response diteruskan sebagai `ReadableStream`, nggak dibuffer.

### Endpoint lokal

```sh
curl http://127.0.0.1:8787/health
# {"ok":true,"version":"0.1.0","keys":{"total":2,"available":2},...}

curl http://127.0.0.1:8787/__keys        # detail per key (butuh token kalau di-set)
```

### Header tambahan di response

| Header | Isi |
|---|---|
| `x-mel-key` | key yang dipakai, dimask (`sk_abc***1234`) |
| `x-mel-key-label` | label key (`main`, `backup`, …) |
| `x-mel-attempts` | berapa kali rotasi sampai sukses |

Kalau semua key habis: `503 {"error":"all_keys_unavailable","retryInMs":...}`.

---

## CLI

```sh
mel tts "Halo dari mecabot" -o halo.mp3
cat script.txt | mel tts - -o narration.mp3
mel tts "streaming" --stream | ffplay -

mel api /v1/voices
mel api /v1/text-to-speech/<voice_id> -X POST -d '{"text":"hi","model_id":"eleven_multilingual_v2"}' -o out.mp3
```

| Command | Fungsi |
|---|---|
| `mel serve` | Start proxy + rotasi key |
| `mel tts <text\|->` | Text-to-speech langsung (rotasi tetap jalan) |
| `mel keys` | Status pool: aktif / cooldown / disabled, jumlah request, error |
| `mel check` | Validasi semua key + sisa kuota karakter |
| `mel api <path>` | Panggil endpoint apa pun lewat pool |
| `mel help` | Bantuan lengkap |

Opsi TTS: `--voice`, `--model`, `--format`, `--stream`, `--stability`, `--similarity`, `--style`, `--speed`, `-o/--out` (`-` = stdout).

---

## Perilaku rotasi

| Situasi upstream | Aksi | Efek |
|---|---|---|
| `401` + indikasi quota/kredit habis | cooldown `quotaCooldownMs` (**1 jam**) | key dilewati, dicoba lagi nanti |
| `401` lainnya (invalid/revoked) | **disable** permanen | key tidak dipakai sampai restart |
| `429` + `Retry-After` | cooldown sesuai header | dicoba lagi setelah waktu itu |
| `429` tanpa header | exponential backoff: 30s, 60s, 120s … max 15m | dicoba lagi belakangan |
| `403` (IP allowlist / scope) | diteruskan ke client | rotasi tidak menolong |
| `5xx` | diteruskan ke client | masalah upstream, bukan key |
| Sukses | `failures` di-reset | key balik `active` |

Maksimal percobaan per request = jumlah key. Kalau semua key cooldown, proxy balas **503** plus `retryInMs`.

---

## Konfigurasi lengkap

```json
{
  "keys": [
    { "key": "sk_aaa", "label": "main" },
    { "key": "sk_bbb", "label": "backup" }
  ],
  "baseUrl": "https://api.elevenlabs.io",
  "host": "127.0.0.1",
  "port": 8787,
  "proxyToken": "",
  "cooldownMs": 30000,
  "quotaCooldownMs": 3600000,
  "maxCooldownMs": 900000
}
```

Lokasi yang dicari (urutan): `--config` → `$MEL_CONFIG` → `./multi-elevenlabs.json` → `./keys.json` → `~/.config/multi-elevenlabs/config.json` → `~/.config/multi-elevenlabs/keys.json`.

Env var: `MEL_KEYS`, `MEL_HOST`, `MEL_PORT`, `MEL_TOKEN`, `MEL_BASE_URL`, `MEL_CONFIG`.

> `keys.json` masuk `.gitignore`. Jangan pernah commit key.

---

## Deploy

Lihat [docs/DEPLOY.md](docs/DEPLOY.md) untuk unit systemd, reverse proxy TLS (Caddy/Nginx), dan Docker Compose.

```ini
# /etc/systemd/system/multi-elevenlabs.service
[Service]
EnvironmentFile=/etc/multi-elevenlabs.env
ExecStart=/usr/local/bin/mel serve --host 127.0.0.1 --port 8787
Restart=always
```

---

## Troubleshooting

- **`401 invalid or revoked key` di semua key** → cek `mel check`; key mungkin di-revoke atau beda workspace.
- **`403`** → key punya IP allowlist / scope restriction. Rotasi tidak menolong; perbaiki key-nya.
- **429 terus walau ganti key** → ElevenLabs juga membatasi *concurrency* per workspace/tier, bukan cuma quota. Kurangi paralelisme.
- **`all_keys_unavailable`** → semua key cooldown; lihat `mel keys`, atau restart (cooldown tidak persist).
- **Audio rusak lewat proxy** → pastikan client tidak memaksa `Accept-Encoding` yang aneh; proxy sudah strip `content-encoding`/`content-length`.

---

## Development

```sh
bun install
bun run src/index.ts keys              # jalankan tanpa install
bun test                               # unit test rotasi
bunx tsc --noEmit                      # typecheck
bun build src/index.ts --compile --minify --outfile dist/mel
```

Struktur:

```
src/
  index.ts    CLI & arg parsing
  config.ts   load config, env, key list
  keypool.ts  state key: active / cooldown / disabled
  api.ts      request + kebijakan rotasi
  proxy.ts    Bun.serve passthrough + CORS + health
  tts.ts      text-to-speech via pool
  keys.ts     status & validasi kuota
```

Arsitektur & keputusan desain: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

---

## Lisensi

MIT — lihat [LICENSE](LICENSE).
