# Deploy

## systemd (baremetal / VPS)

Instal binary:

```sh
curl -fsSL https://raw.githubusercontent.com/suriyadi15/multi-elevenlabs/main/install.sh | sudo sh -s -- --bin-dir /usr/local/bin
```

Environment file (permission ketat, isinya key):

```sh
sudo install -m 600 /dev/null /etc/multi-elevenlabs.env
sudo tee /etc/multi-elevenlabs.env >/dev/null <<'EOF'
MEL_KEYS="main=sk_aaa,backup=sk_bbb"
MEL_HOST=127.0.0.1
MEL_PORT=8787
EOF
```

Unit:

```ini
# /etc/systemd/system/multi-elevenlabs.service
[Unit]
Description=multi-elevenlabs ElevenLabs key pool proxy
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=multi-elevenlabs
EnvironmentFile=/etc/multi-elevenlabs.env
ExecStart=/usr/local/bin/mel serve
Restart=always
RestartSec=3
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=strict
ProtectHome=true

[Install]
WantedBy=multi-user.target
```

```sh
sudo systemctl daemon-reload
sudo systemctl enable --now multi-elevenlabs
sudo systemctl status multi-elevenlabs
curl -s http://127.0.0.1:8787/health
```

> `ProtectHome=true` aman karena key diambil dari env file, bukan `~/.config`.

## Reverse proxy + TLS (Caddy)

```caddyfile
tts.example.com {
    encode zstd gzip
    reverse_proxy 127.0.0.1:8787 {
        flush_interval -1          # penting: streaming audio
        transport http {
            read_timeout 5m
        }
    }
}
```

Dengan domain publik, **wajib** pasang token:

```ini
MEL_TOKEN=<random-32-char>
```

Client kirim `Authorization: Bearer <token>` (atau `xi-api-key: <token>`).

## Nginx

```nginx
location / {
    proxy_pass http://127.0.0.1:8787;
    proxy_http_version 1.1;
    proxy_buffering off;            # streaming
    proxy_read_timeout 300s;
    proxy_set_header Host $host;
    proxy_set_header Authorization $http_authorization;
}
```

## Docker Compose

```yaml
services:
  multi-elevenlabs:
    build: .
    restart: unless-stopped
    ports:
      - "127.0.0.1:8787:8787"
    environment:
      MEL_KEYS: "main=sk_aaa,backup=sk_bbb"
      MEL_TOKEN: "${MEL_TOKEN}"
    healthcheck:
      test: ["CMD", "wget", "-qO-", "http://127.0.0.1:8787/health"]
      interval: 30s
```

## Catatan operasional

- **Log** per request: `POST /v1/text-to-speech/... 200 key=main 812ms`. Matikan dengan `--quiet`.
- **Monitor** `/health` (ringan, tanpa auth) dan `/__keys` (butuh token kalau di-set) untuk status per key.
- **Restart** menghapus semua cooldown/disable — trik cepat kalau key sudah pulih tapi status masih nyangkut.
- **Rotasi key** tanpa downtime: update env file, lalu `systemctl restart multi-elevenlabs`.
- Jangan taruh proxy di port publik tanpa `--token`; key lo jadi milik siapa pun yang menemukannya.
