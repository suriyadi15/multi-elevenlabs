# Proxy API

`mel serve` exposes an ElevenLabs-compatible HTTP surface. Suffix any path you would normally call on `api.elevenlabs.io` to your proxy base URL.

```
https://api.elevenlabs.io/v1/text-to-speech/{voice_id}
                       ↓
http://127.0.0.1:8790/v1/text-to-speech/{voice_id}
```

The real key is injected server-side. Whatever the client sends in `xi-api-key` or `Authorization` is discarded, so SDKs that demand a non-empty key work unchanged (`apiKey: "unused"`).

## Proxied routes

| Path | Behaviour |
| --- | --- |
| `/v1/**`, `/v2/**` | Forwarded upstream with key rotation |
| `/health`, `/healthz` | Liveness + pool summary, never touches upstream |
| `/__keys` | Pool snapshot (admin) |
| `/__keys?action=reset` (POST) | Clear cooldowns and re-enable disabled keys (admin) |
| `/__stats` | Counters + pool snapshot (admin) |
| anything else | `404` — the proxy does not act as an open relay |

Methods, query strings, request bodies and response bodies are passed through verbatim. `accept-encoding: identity` is forced so audio is never re-compressed.

## Response headers

| Header | Description |
| --- | --- |
| `x-mel-key` | 8-char fingerprint of the key that produced the response |
| `x-mel-attempts` | Number of keys tried before success |
| `retry-after` | Present on `503 no_key_available`, seconds until a key is free |
| `access-control-*` | Permissive CORS, so browser clients work locally |

The upstream body and status code are returned unchanged on success. On key exhaustion the proxy answers itself:

```json
{
  "error": "no_key_available",
  "message": "All API keys are cooling down. Retry in 42s."
}
```

## Status codes

| Status | Cause |
| --- | --- |
| `200`/`2xx` | Upstream success (audio, JSON, stream) |
| `4xx` | Returned from upstream untouched — bad payload, unknown voice, etc. |
| `502 proxy_error` | Upstream unreachable / transport failure after all attempts |
| `503 no_key_available` | Every key is disabled or cooling down; see `retry-after` |

Client errors never burn keys. Only auth, quota, rate-limit and transport failures do.

## Admin endpoints

By default they are open on localhost. Set a token to protect them:

```bash
mel serve --admin-token "$(openssl rand -hex 16)"
```

```bash
curl -H "Authorization: Bearer $TOKEN" http://127.0.0.1:8790/__keys
```

```json
{
  "strategy": "round-robin",
  "baseUrl": "https://api.elevenlabs.io",
  "uptimeSeconds": 3600,
  "requests": 412,
  "errors": 3,
  "keys": [
    {
      "id": "a1b2c3d4",
      "label": "primary",
      "masked": "sk_a…9f2e",
      "status": "active",
      "cooldownRemainingMs": 0,
      "requests": 206,
      "failures": 0,
      "lastError": null,
      "quota": { "used": 1200, "limit": 10000, "tier": "creator" }
    }
  ]
}
```

Secrets are never returned — only the mask and fingerprint.

## Streaming

- HTTP chunked audio is streamed through; the first byte reaches the client as soon as upstream sends it.
- Failover happens only *before* the first byte. If the upstream stream breaks mid-audio, the client sees the truncated response (retrying would duplicate audio).
- Requests with a body over 16 MiB (dubbing uploads) are streamed once and not retried.
- WebSocket upgrades (`/v1/text-to-speech/.../stream-input`, Agents, realtime STT) are bridged: key selected at connect, frames pumped both ways.

## Client examples

### curl

```bash
curl -s http://127.0.0.1:8790/v1/models -H "xi-api-key: unused" | jq '.[].model_id'
```

### JavaScript SDK

```ts
import { ElevenLabsClient } from "@elevenlabs/elevenlabs-js";

const client = new ElevenLabsClient({
  apiKey: "unused",
  baseURL: "http://127.0.0.1:8790",
});

const audio = await client.textToSpeech.convert("21m00Tcm4TlvDq8ikWAM", {
  text: "Halo dunia",
  modelId: "eleven_multilingual_v2",
});
await Bun.write("halo.mp3", audio);
```

### Python SDK

```python
from elevenlabs.client import ElevenLabs

client = ElevenLabs(api_key="unused", base_url="http://127.0.0.1:8790")
audio = client.text_to_speech.convert(
    voice_id="21m00Tcm4TlvDq8ikWAM",
    text="Halo dunia",
    model_id="eleven_multilingual_v2",
)
with open("halo.mp3", "wb") as f:
    for chunk in audio:
        f.write(chunk)
```

### Plain fetch (Node/Bun/Deno/browser)

```ts
const res = await fetch("http://127.0.0.1:8790/v1/text-to-speech/21m00Tcm4TlvDq8ikWAM", {
  method: "POST",
  headers: { "content-type": "application/json", "xi-api-key": "unused" },
  body: JSON.stringify({ text: "hello", model_id: "eleven_multilingual_v2" }),
});

console.log(res.headers.get("x-mel-key"), res.headers.get("x-mel-attempts"));
await Bun.write("hello.mp3", res);
```

## Debugging a single request

```bash
mel serve --verbose
# • key a1b2c3d4 → 401 (disabled): invalid api key
# • key e5f6a7b8 → 200 (active): no detail
```

The same information is available per request via `x-mel-key` and `x-mel-attempts`, and in bulk via `/__keys`.
