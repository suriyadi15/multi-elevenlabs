# multi-elevenlabs

**One endpoint. Many ElevenLabs API keys.** A tiny proxy + CLI that rotates between your ElevenLabs keys, parks rate-limited keys automatically, and keeps your app running when a key dies.

Built with [Bun](https://bun.sh) and TypeScript. No runtime dependencies.

```bash
mel keys add sk_key_one sk_key_two sk_key_three
mel serve
# → http://127.0.0.1:8790/v1/...  (rotating keys behind the scenes)
```

---

## Why

ElevenLabs API keys carry a credit quota, per-key rate limits, and can be revoked at any time. If your app hardcodes one key, one bad day takes your TTS down. `multi-elevenlabs` puts a pool in front:

- **Key rotation** — round-robin or least-used, per request
- **Automatic failover** — 401/402/403/429/5xx retried on the next key
- **Smart parking** — quota-exhausted keys rest for an hour, invalid keys are disabled, rate-limited keys back off exponentially
- **State that survives restarts** — cooldowns persist to disk
- **Two ways to use it** — HTTP proxy (drop-in for any SDK) or direct CLI
- **Streaming preserved** — audio bodies pass through untouched; WebSocket endpoints are bridged

---

## Install

```bash
curl -fsSL https://raw.githubusercontent.com/suriyadi15/multi-elevenlabs/main/install.sh | sh
```

Installs `mel` to `~/.local/bin` (override with `--prefix /usr/local/bin`). The installer downloads a prebuilt binary when one exists for your platform, otherwise it compiles from source with Bun.

Other options:

```bash
# from source, anywhere
git clone https://github.com/suriyadi15/multi-elevenlabs.git
cd multi-elevenlabs && ./install.sh --from-source

# as a dev dependency / global bun package
bun install -g multi-elevenlabs

# no install at all
bunx multi-elevenlabs serve
```

Uninstall: `mel-install --uninstall` or `rm ~/.local/bin/mel`.

Requires Linux or macOS (x64/arm64). Node is **not** required — the binary is standalone.

---

## Quick start

```bash
# 1. register keys (or export ELEVENLABS_KEYS=sk_a,sk_b)
mel keys add sk_aaaaaaaaaaaaaaaaaaaaaaaa sk_bbbbbbbbbbbbbbbbbbbbbbbb

# 2. sanity check — costs no credits
mel keys test
mel status

# 3. run the proxy
mel serve --port 8790

# 4. generate audio through the pool
mel tts "Halo dari mecabot" --voice 21m00Tcm4TlvDq8ikWAM -o hello.mp3
```

---

## Two ways to use it

### 1. Proxy mode

Point any ElevenLabs client at the proxy and use **any** placeholder value for the API key:

```bash
curl http://127.0.0.1:8790/v1/text-to-speech/21m00Tcm4TlvDq8ikWAM \
  -H "xi-api-key: unused" \
  -H "content-type: application/json" \
  -d '{"text":"Streaming audio through a key pool","model_id":"eleven_multilingual_v2"}' \
  --output speech.mp3
```

```ts
import { ElevenLabsClient } from "@elevenlabs/elevenlabs-js";

const client = new ElevenLabsClient({
  apiKey: "unused",                       // the proxy supplies the real key
  baseURL: "http://127.0.0.1:8790",       // ← only change
});

const audio = await client.textToSpeech.convert("21m00Tcm4TlvDq8ikWAM", {
  text: "Hello from the pool",
});
```

```python
from elevenlabs.client import ElevenLabs

client = ElevenLabs(api_key="unused", base_url="http://127.0.0.1:8790")
audio = client.text_to_speech.convert(voice_id="21m00Tcm4TlvDq8ikWAM", text="Hello")
```

Every proxied response carries diagnostics:

| Header | Meaning |
| --- | --- |
| `x-mel-key` | Fingerprint of the key that served the request |
| `x-mel-attempts` | How many keys were tried (1 = first key worked) |

### 2. CLI mode

```bash
mel tts "text" -o out.mp3                 # rotate + retry automatically
mel tts - --stream < script.txt           # stdin, streaming endpoint
mel stt ./recording.mp3 --lang id         # speech to text
mel voices --search rachel               # list voices
mel api GET /v1/user/subscription         # any endpoint, any method
mel api POST /v1/music --data @body.json -o track.mp3
```

---

## Commands

| Command | What it does |
| --- | --- |
| `mel serve` | Run the rotation proxy (default `127.0.0.1:8790`) |
| `mel tts <text\|->` | Text to speech with rotation (`--voice`, `--model`, `--format`, `--stream`) |
| `mel stt <file>` | Speech to text (`--model`, `--lang`) |
| `mel voices` | List/search voices |
| `mel api <METHOD> <path>` | Call any ElevenLabs endpoint through the pool |
| `mel keys add\|list\|remove\|test\|reset\|path` | Manage the key ring |
| `mel status` | Remaining quota and tier per key |
| `mel config` | Show effective config with keys masked |
| `mel version` / `mel help` | The usual |

Run `mel <command> --help` for the full flag list.

---

## Rotation policy

| Upstream result | Pool action |
| --- | --- |
| `2xx` | Key marked healthy, success counted |
| `401` / `403` (invalid key) | Key **disabled** until `mel keys reset` |
| `401` / `402` / `429` with quota wording | Key **cooled down** 60 min (or `Retry-After`) |
| `429` rate limit | Exponential backoff 60 s → 30 min |
| `5xx` / network error | Short cooldown 5 s → 60 s, retry next key |
| `400` / `404` / `422` | Returned as-is — the request was wrong, not the key |

Strategies:

- `round-robin` (default) — walks the pool in order, skips parked keys
- `least-used` — prefers the key with the fewest served requests

```bash
mel serve --strategy least-used
mel tts "hi" --strategy least-used
```

---

## Configuration

Config lives in `~/.config/multi-elevenlabs/config.json` (mode `0600`). Runtime cooldowns live next to it in `state.json`.

Priority: **CLI flags → environment → config file → defaults**.

| Env var | Default | Purpose |
| --- | --- | --- |
| `ELEVENLABS_KEYS` / `MEL_KEYS` | – | Comma-separated keys, merged with the config file |
| `MEL_HOST` | `127.0.0.1` | Bind address |
| `MEL_PORT` | `8790` | Listen port |
| `MEL_STRATEGY` | `round-robin` | `round-robin` or `least-used` |
| `MEL_ADMIN_TOKEN` | – | Protect `/__keys` and `/__stats` |
| `MEL_TIMEOUT_MS` | `300000` | Upstream timeout |
| `MEL_COOLDOWN_MS` | `60000` | Base rate-limit cooldown |
| `MEL_CONFIG_DIR` | `~/.config/multi-elevenlabs` | Config location |
| `MEL_NO_STATE` | – | Disable persisted cooldowns |

Full reference: [docs/CONFIGURATION.md](docs/CONFIGURATION.md).

---

## Security notes

- The proxy binds to `127.0.0.1` by default. Binding to `0.0.0.0` exposes **your keys** to the network — always pair it with `--admin-token` and a firewall or reverse proxy.
- Keys are stored `0600`, masked in all output, and fingerprinted with SHA-256 for logs.
- Incoming `xi-api-key` / `Authorization` headers are stripped and replaced; a client can never smuggle its own key through.
- Inherent to any shared pool: every caller shares one quota. Multi-tenant use needs an auth layer in front.

---

## Docs

- [Architecture](docs/ARCHITECTURE.md) — request flow, pool state machine, limitations
- [Configuration](docs/CONFIGURATION.md) — every option, env var, systemd/Docker recipes
- [Proxy API](docs/PROXY.md) — endpoints, headers, status codes, SDK examples
- [Deploy](docs/DEPLOY.md) — systemd, Caddy/nginx with TLS, Docker, Kubernetes
- [Troubleshooting](docs/TROUBLESHOOTING.md) — common failures and fixes

A ready-to-use `Dockerfile` sits at the repo root; `examples/docker-compose.yml` wires it up.

## Development

```bash
bun install
bun test              # 39 tests, no network or real keys required
bun run typecheck
bun run dev serve     # run from source
bun run build         # standalone binary at dist/mel
```

## License

MIT © Suriyadi
