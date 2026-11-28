# Deploy

The binary is self-contained (Bun runtime included). Anywhere you can run a static executable, you can run `mel serve`.

## systemd (VPS / bare metal)

```bash
sudo sh install.sh --prefix /usr/local/bin
sudo install -m 600 /dev/null /etc/multi-elevenlabs.env
sudo tee /etc/multi-elevenlabs.env >/dev/null <<'ENV'
ELEVENLABS_KEYS=sk_first_key,sk_second_key
MEL_HOST=127.0.0.1
MEL_PORT=8790
MEL_STRATEGY=least-used
# MEL_ADMIN_TOKEN=change-me
ENV
```

```ini
# /etc/systemd/system/multi-elevenlabs.service
[Unit]
Description=multi-elevenlabs ElevenLabs key pool proxy
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=multi-elevenlabs
Group=multi-elevenlabs
EnvironmentFile=/etc/multi-elevenlabs.env
ExecStart=/usr/local/bin/mel serve --quiet
Restart=always
RestartSec=3
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=strict
ProtectHome=true
ReadWritePaths=

[Install]
WantedBy=multi-user.target
```

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now multi-elevenlabs
curl -s http://127.0.0.1:8790/health
journalctl -u multi-elevenlabs -f
```

Keys come from the env file, so `ProtectHome=true` is safe. If you instead use `mel keys add` (config under `~/.config`), drop `ProtectHome` and allow the config dir:

```ini
ProtectHome=read-only
ReadWritePaths=/home/multi-elevenlabs/.config/multi-elevenlabs
```

## Caddy (TLS + auth in one place)

```
tts.example.com {
    encode zstd gzip

    @admin path /__keys* /__stats*
    handle @admin {
        basic_auth {
            sur $2a$14$REPLACE_WITH_CADDY_HASH
        }
        reverse_proxy 127.0.0.1:8790
    }

    reverse_proxy 127.0.0.1:8790 {
        flush_interval -1        # do not buffer audio
        transport http {
            read_timeout 300s
            write_timeout 300s
        }
    }
}
```

`caddy hash-password --plaintext 'your-password'` generates the hash. Keep `/__keys` behind auth when the host is public — it reveals pool state (never raw keys).

## nginx

```nginx
server {
    listen 443 ssl http2;
    server_name tts.example.com;

    client_max_body_size 100m;

    location / {
        proxy_pass http://127.0.0.1:8790;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "upgrade";
        proxy_buffering off;
        proxy_request_buffering off;
        proxy_read_timeout 300s;
        proxy_send_timeout 300s;
    }

    location ~ ^/__(keys|stats) {
        auth_basic "admin";
        auth_basic_user_file /etc/nginx/.htpasswd;
        proxy_pass http://127.0.0.1:8790;
    }
}
```

## Docker / Compose

```bash
docker build -t multi-elevenlabs .
docker run --rm -p 127.0.0.1:8790:8790 \
  -e ELEVENLABS_KEYS=sk_a,sk_b \
  -v mel-state:/home/mel/.config/multi-elevenlabs \
  multi-elevenlabs
```

`examples/docker-compose.yml` is a starting point. Mount the config dir if you want cooldowns to survive container restarts; otherwise a restart resets all parking.

## Kubernetes (sketch)

```yaml
containers:
  - name: mel
    image: ghcr.io/suriyadi15/multi-elevenlabs:latest
    args: ["serve", "--quiet"]
    env:
      - name: ELEVENLABS_KEYS
        valueFrom: { secretKeyRef: { name: eleven-keys, key: keys } }
      - name: MEL_HOST
        value: "0.0.0.0"
    ports: [{ containerPort: 8790 }]
    livenessProbe:
      httpGet: { path: /health, port: 8790 }
      periodSeconds: 30
    readinessProbe:
      httpGet: { path: /health, port: 8790 }
      periodSeconds: 10
```

Run **one replica per distinct key set**. State is in-process + a local file; two replicas share nothing, which is fine for rotation but means each replica learns key failures independently (and doubles your effective traffic per key). Scale the proxy only after partitioning keys.

## Operational notes

- **Health check** — `GET /health` returns `200` unless the process is dead. It deliberately does not call upstream, so a network blip won't mark the pod unhealthy.
- **Key rotation on deploy** — new keys: `mel keys add`, then `mel keys reset` or restart the service. Removing a key does not interrupt in-flight requests.
- **Logs** — `--verbose` logs one line per proxied request with key fingerprint and status; without it, only failures and startup. Keys are never logged.
- **Disk** — `state.json` is a few hundred bytes per key; no log files are written by the process itself.
- **Upgrades** — replace the binary and restart; `state.json` is forward-compatible (unknown fields ignored, corrupt state is discarded, never fatal).
