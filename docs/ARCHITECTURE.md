# Architecture

`multi-elevenlabs` is deliberately small: a key pool, a rotation loop, and two thin adapters (HTTP proxy, CLI). ~1,000 lines of TypeScript, zero runtime dependencies.

## Components

```
                    ┌──────────────────────────────────────────┐
  CLI calls         │                 src/                     │
  mel tts/stt/api ──┤ commands/*  ──► rotate.ts ──► pool.ts     │
                    │                (failover)    (state)      │
  HTTP clients      │                                          │
  baseURL=:8790 ────┤ proxy.ts    ──► rotate.ts ──► pool.ts     │
                    └─────────────────────────┬────────────────┘
                                              │ xi-api-key injected
                                              ▼
                                   https://api.elevenlabs.io
```

| File | Responsibility |
| --- | --- |
| `src/config.ts` | Config resolution, key fingerprints, masking, env precedence |
| `src/pool.ts` | Key runtime state, selection strategies, failure classification, persistence |
| `src/rotate.ts` | The retry loop: acquire → call → classify → retry/return |
| `src/proxy.ts` | Bun HTTP server, header hygiene, CORS, admin endpoints, WebSocket bridge |
| `src/commands/*` | CLI surface; all of them funnel through `rotate.ts` |

Both adapters share the same rotation engine, so behaviour is identical whether you call `mel tts` or `curl localhost:8790/v1/...`.

## Request lifecycle

1. **Sanitize** — drop hop-by-hop headers plus any client-supplied `xi-api-key` / `Authorization`.
2. **Acquire** — `pool.acquire(exclude)` returns the next usable key:
   - skip keys in the current attempt's `exclude` set (no point retrying the same key)
   - skip `disabled` keys
   - skip keys whose `cooldownUntil` is in the future
   - pick by strategy (`round-robin` cursor or lowest `requests + 5 × failures`)
3. **Call** — inject `xi-api-key`, forward method/query/body, `accept-encoding: identity` so audio bytes are never touched.
4. **Classify** — a single function decides the key's fate (see the table in the README):
   - `2xx` → `reportSuccess` and return the streaming response immediately
   - non-retryable `4xx` → return the error, key untouched (the payload was wrong)
   - retryable → `reportFailure`, then loop with the next key
5. **Exhaust** — when no key can serve the request: `503 no_key_available` with `Retry-After` = soonest cooldown expiry.

No response body is buffered unless failover is still possible. Bodies over 16 MiB are streamed once and marked non-retryable, so a 200 MB dubbing upload is never held in RAM twice.

## Pool state machine

```
             success
        ┌────────────────┐
        ▼                │
     active ──429/5xx──► cooldown ──timer──► active
        │                   ▲
        │ 401 (invalid)     │ 401/402 (quota)
        ▼                   │
    disabled ───────────────┘
        │  (only mel keys reset)
        └──────────────► active
```

- `disabled` is the only terminal state; it means "this key will never work again until a human intervenes".
- Quota exhaustion is *not* terminal — credits reset monthly, so the key is parked for `quotaCooldownMs` (1 h default) and retried later.
- Strikes reset on any success, so a single flaky 503 does not escalate forever.

State (`cursor`, strikes, counters, cooldowns, cached quota) is written atomically (`write tmp → rename`) to `state.json` after every transition. Restarting the proxy does not resurrect dead keys.

## Concurrency

Bun's event loop is single-threaded, but requests interleave at every `await`. The pool mutates state synchronously between awaits, so there are no torn reads; the cursor is advanced before the network call, meaning two in-flight requests never pick the same key by accident. State writes are atomic-file writes, not locks.

Retry budget per logical request: `pool.size` attempts (`1` for oversized or non-retryable bodies). Retries add ~250 ms spacing on 429/5xx to avoid hammering a fresh key that is also throttled.

## WebSocket bridging

Streaming TTS/STT/Agents endpoints upgrade to WebSocket. The proxy:

1. acquires a key at upgrade time,
2. dials upstream with `xi-api-key`,
3. queues client frames until the upstream socket opens,
4. pumps frames both ways, closes both sides on error.

A WebSocket that dies mid-stream cannot be transparently replayed with another key — the audio already sent is gone. Rotation therefore happens at connect time only; use the HTTP streaming endpoints if you need mid-request failover.

## Deliberate limitations

| Limitation | Why |
| --- | --- |
| Single process, in-memory counters | Simple, dependency-free. Run one proxy per machine; scale with a load balancer, not a cluster. |
| No per-caller quotas | Out of scope; put an auth/quota layer in front. |
| No mid-stream failover | Audio already delivered cannot be un-sent. |
| Key rotation only, not key *combination* | Each request uses exactly one key, as the API demands. |
| `mel` and proxy share `state.json` | They see the same cooldowns; this is a feature — a CLI run parks keys for the proxy too. |
