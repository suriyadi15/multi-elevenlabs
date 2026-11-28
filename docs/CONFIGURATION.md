# Configuration

Priority, highest first:

1. CLI flags (`mel serve --port 9000`)
2. Environment variables (`MEL_PORT=9000`)
3. Config file (`~/.config/multi-elevenlabs/config.json`)
4. Built-in defaults

Keys are special: the pool is the **union** of `ELEVENLABS_KEYS` / `MEL_KEYS` and the config file, deduplicated by fingerprint. Env keys are convenient for CI and containers; config-file keys survive reboots.

## Config file

```jsonc
{
  "host": "127.0.0.1",
  "port": 8790,
  "strategy": "round-robin",
  "cooldownMs": 60000,
  "maxCooldownMs": 1800000,
  "quotaCooldownMs": 3600000,
  "timeoutMs": 300000,
  "baseUrl": "https://api.elevenlabs.io",
  "adminToken": null,
  "keys": [
    {
      "id": "a1b2c3d4",
      "key": "sk_…",
      "label": "primary",
      "addedAt": 1732800000000
    }
  ]
}
```

Created with mode `0600` in a `0700` directory. Never commit it. Prefer `mel keys add` over hand-editing — it computes fingerprints and preserves permissions.

### Fields

| Field | Default | Description |
| --- | --- | --- |
| `host` | `127.0.0.1` | Bind address for `mel serve` |
| `port` | `8790` | Listen port |
| `strategy` | `round-robin` | `round-robin` or `least-used` |
| `cooldownMs` | `60000` | Base cooldown for 429 / network errors |
| `maxCooldownMs` | `1800000` | Ceiling for exponential backoff (30 min) |
| `quotaCooldownMs` | `3600000` | Park duration for exhausted quota (1 h) |
| `timeoutMs` | `300000` | Upstream request timeout (5 min) |
| `baseUrl` | `https://api.elevenlabs.io` | Upstream root; override only for testing |
| `adminToken` | `null` | Bearer token required by `/__keys` and `/__stats` |
| `keys` | `[]` | Key ring |

`id` is the first 8 hex chars of `sha256(key)`. It is safe to log, share, and use in `mel keys remove <id>`.

## Environment variables

| Variable | Equivalent | Notes |
| --- | --- | --- |
| `ELEVENLABS_KEYS` | `keys` | Comma/space/semicolon separated, merged with file |
| `MEL_KEYS` | `keys` | Alias, takes precedence over `ELEVENLABS_KEYS` |
| `MEL_HOST` | `host` | |
| `MEL_PORT` | `port` | |
| `MEL_STRATEGY` | `strategy` | Invalid values fall back to `round-robin` |
| `MEL_BASE_URL` | `baseUrl` | |
| `MEL_ADMIN_TOKEN` | `adminToken` | |
| `MEL_TIMEOUT_MS` | `timeoutMs` | |
| `MEL_COOLDOWN_MS` | `cooldownMs` | |
| `MEL_MAX_COOLDOWN_MS` | `maxCooldownMs` | Ceiling for exponential backoff |
| `MEL_QUOTA_COOLDOWN_MS` | `quotaCooldownMs` | Park duration for exhausted quota |
| `MEL_CONFIG_DIR` | — | Moves both `config.json` and `state.json` |
| `MEL_NO_STATE` | — | Disable cooldown persistence (ephemeral) |
| `MEL_VERBOSE` | — | Log every proxied request |
| `NO_COLOR` | — | Plain output |

`~/.config` is honoured; `XDG_CONFIG_HOME` is respected.

## Strategies

**round-robin** — deterministic and predictable. Each key gets one request in turn; parked keys are skipped and the cursor keeps advancing. Best when keys share similar quotas.

**least-used** — picks the key with the lowest `requests + 5 × failures`. Best when keys have asymmetric quotas (free + paid tiers) or when you want to drain an expiring key last.

Note: counters are per-process-lifetime and reset on restart, while `state.json` restores `requests`, so "least-used" survives restarts too.

## Tuning recipes

**Aggressive failover** (many cheap keys, low latency matters):

```bash
MEL_COOLDOWN_MS=15000 MEL_QUOTA_COOLDOWN_MS=900000 mel serve
```

**Conservative** (two precious keys; avoid burning them):

```bash
mel serve --strategy least-used
# quotaCooldownMs 3600000 in config — an exhausted key rests a full hour
```

**Fresh start after adding keys**:

```bash
mel keys reset        # clears all cooldowns and re-enables disabled keys
```

## Running as a service (systemd)

`/etc/systemd/system/multi-elevenlabs.service`:

```ini
[Unit]
Description=multi-elevenlabs key rotation proxy
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=mecabot
Environment=MEL_PORT=8790
Environment=MEL_STRATEGY=least-used
EnvironmentFile=/etc/multi-elevenlabs.env   # ELEVENLABS_KEYS=sk_a,sk_b
ExecStart=/usr/local/bin/mel serve --quiet
Restart=always
RestartSec=3
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=strict
ProtectHome=read-only
ReadWritePaths=/home/mecabot/.config/multi-elevenlabs

[Install]
WantedBy=multi-user.target
```

```bash
sudo systemctl daemon-reload && sudo systemctl enable --now multi-elevenlabs
journalctl -u multi-elevenlabs -f
```

Keep the env file `0600` and owned by the service user.

## Docker

```dockerfile
FROM oven/bun:1-alpine
WORKDIR /app
COPY package.json ./
COPY src ./src
RUN bun build --compile --minify src/index.ts --outfile /usr/local/bin/mel
ENV MEL_HOST=0.0.0.0 MEL_PORT=8790
EXPOSE 8790
ENTRYPOINT ["mel", "serve"]
```

```yaml
services:
  mel:
    build: .
    environment:
      ELEVENLABS_KEYS: ${ELEVENLABS_KEYS}
      MEL_ADMIN_TOKEN: ${MEL_ADMIN_TOKEN}
    ports: ["127.0.0.1:8790:8790"]
    restart: unless-stopped
```

Mounted volume recommended for `/root/.config/multi-elevenlabs` if you want cooldowns to survive container restarts.

## Behind a reverse proxy

```nginx
location /eleven/ {
    proxy_pass http://127.0.0.1:8790/;
    proxy_http_version 1.1;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection "upgrade";
    proxy_buffering off;          # audio streams, do not buffer
    proxy_read_timeout 300s;
    client_max_body_size 100m;    # dubbing uploads
}
```

Always add authentication in front when the proxy is reachable from the internet — the pool has no caller authentication of its own beyond `adminToken` for its admin routes.
