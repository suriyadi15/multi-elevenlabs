# Troubleshooting

## `503 no_key_available`

Every key is disabled or cooling down. The response's `retry-after` says how long until the next key frees up.

```bash
mel keys list          # status + cooldown per key
mel keys test          # does each key still authenticate?
mel keys reset         # clear every cooldown and re-enable disabled keys
```

Common causes:

- a key was revoked in the ElevenLabs dashboard → status `disabled`,
- all quotas are exhausted → status `cooldown` with ~60 min remaining,
- too many keys hit rate limits at once → wait for backoff.

`mel keys reset` is safe: it clears local bookkeeping, it does not change anything upstream. A truly invalid key will be disabled again on its next use.

## `401 invalid api key` on every key

Check for a trailing newline or copy/paste damage:

```bash
mel config --json | jq '.keys'
mel keys test
```

Keys shorter than 16 characters are rejected at `add` time. `mel keys add --stdin` reads whitespace-separated keys, so piping `cat keys.txt` works.

## Keys work with curl but not through the proxy

- The proxy strips client `xi-api-key`/`Authorization` on purpose. Don't expect a client key to pass through.
- Wrong path: only `/v1/**` and `/v2/**` are forwarded. Anything else is `404`.
- Wrong base URL: SDKs often append `/v1` themselves. Point them at `http://127.0.0.1:8790`, not `.../v1`.
- Behind nginx: set `proxy_buffering off;` or audio will stutter.

## `EADDRINUSE`

Another process owns the port (the default is 8790):

```bash
ss -ltnp | grep 8790
mel serve --port 8791
# or: MEL_PORT=8791 mel serve
```

## Cooldowns keep coming back after restart

`state.json` deliberately persists them. To start clean:

```bash
mel keys reset
# or run ephemeral: mel serve --no-state
```

To use a different state/config location: `MEL_CONFIG_DIR=/tmp/mel mel serve`.

## Audio file is empty or 0 bytes

- Confirm the request actually succeeded: `curl -i` and look for `x-mel-attempts`.
- `mel tts - -o out.mp3` needs piped text; an empty stdin produces an empty request.
- Writing to `-` sends binary to stdout — don't mix with `--json` when redirecting to a file.

## Dubbing / large uploads fail

Bodies over 16 MiB are streamed once and cannot fail over — if the selected key is exhausted the request fails. Add more healthy keys, run `mel keys reset`, or retry manually.

## WebSocket streaming drops

Rotation happens at connect time; a mid-stream failure cannot be replayed. Check `mel keys list` for a key that got disabled right after connecting, and prefer HTTP streaming (`/stream`) when reliability matters more than latency.

## Quota shown as `-` in `mel keys list`

Quota is only cached after `mel status` or a `setQuota` event. Run `mel status` once; the numbers persist in `state.json`.

## Debugging

```bash
MEL_DEBUG=1 mel serve --verbose     # stack traces + per-request log
NO_COLOR=1 mel keys list --json     # machine-readable
```

## Verifying the rotation logic itself

The test suite simulates a fake upstream, revoked keys, quota errors, 429 backoff, network failures and proxy failover — no real keys or network needed:

```bash
bun test
```
