import { afterEach, describe, expect, test } from "bun:test";
import { makeEntry, type KeyEntry } from "../src/config";
import { KeyPool } from "../src/pool";
import { callWithRotation, NoKeyAvailableError } from "../src/rotate";

const OPTS = {
  strategy: "round-robin" as const,
  cooldownMs: 1_000,
  maxCooldownMs: 8_000,
  quotaCooldownMs: 60_000,
};

const realFetch = globalThis.fetch;
const BASE = "https://api.elevenlabs.io";

function keys(n: number): KeyEntry[] {
  return Array.from({ length: n }, (_, i) => makeEntry(`sk_rotate_${i}`.padEnd(24, "x"), `k${i}`));
}

function pool(n = 2): KeyPool {
  return new KeyPool(keys(n), OPTS);
}

/** Capture every xi-api-key seen by the fake upstream. */
function mockFetch(handler: (key: string, url: string, init: RequestInit) => Response) {
  const seen: string[] = [];
  globalThis.fetch = (async (input: string | URL | Request, init: RequestInit = {}) => {
    const key = new Headers(init.headers).get("xi-api-key") ?? "";
    seen.push(key);
    return handler(key, String(input), init);
  }) as typeof fetch;
  return seen;
}

afterEach(() => {
  globalThis.fetch = realFetch;
});

describe("callWithRotation", () => {
  test("fails over from a revoked key to the next one", async () => {
    const p = pool(2);
    const bad = p.entries[0].key;
    const seen = mockFetch((key) =>
      key === bad
        ? new Response('{"detail":{"message":"invalid api key"}}', { status: 401 })
        : new Response("audio-bytes", { status: 200, headers: { "content-type": "audio/mpeg" } }),
    );

    const result = await callWithRotation(p, BASE, "/v1/text-to-speech/voice", { method: "POST" });

    expect(result.response.status).toBe(200);
    expect(await result.response.text()).toBe("audio-bytes");
    expect(result.attempts).toBe(2);
    expect(seen).toHaveLength(2);
    expect(result.keyId).toBe(p.entries[1].id);
    // first key got disabled, second is healthy
    expect(p.snapshot().map((s) => s.status)).toEqual(["disabled", "active"]);
  });

  test("never leaks the caller-supplied xi-api-key", async () => {
    const p = pool(1);
    const seen = mockFetch(() => new Response("{}", { status: 200 }));
    await callWithRotation(
      p,
      BASE,
      "/v1/models",
      { method: "GET", headers: { "xi-api-key": "client-dummy-key" } },
    );
    expect(seen[0]).toBe(p.entries[0].key);
  });

  test("returns non-retryable 4xx immediately without burning other keys", async () => {
    const p = pool(3);
    const seen = mockFetch(() => new Response('{"detail":{"message":"bad payload"}}', { status: 422 }));
    const result = await callWithRotation(p, BASE, "/v1/tts", { method: "POST" });
    expect(result.response.status).toBe(422);
    expect(seen).toHaveLength(1);
    expect(result.attempts).toBe(1);
  });

  test("retries across every key on quota errors then surfaces the last one", async () => {
    const p = pool(2);
    const seen = mockFetch(() =>
      new Response('{"detail":{"status":"quota_exceeded"}}', { status: 401 }),
    );
    const result = await callWithRotation(p, BASE, "/v1/tts", { method: "POST" });
    expect(seen).toHaveLength(2);
    expect(result.response.status).toBe(401);
    expect(p.availableCount()).toBe(0);
  });

  test("retries network failures and succeeds on a later key", async () => {
    const p = pool(2);
    let calls = 0;
    const seen = mockFetch(() => {
      calls += 1;
      if (calls === 1) throw new TypeError("connection reset");
      return new Response("{}", { status: 200 });
    });
    const result = await callWithRotation(p, BASE, "/v1/models", { method: "GET" });
    expect(result.response.status).toBe(200);
    expect(seen).toHaveLength(2);
    expect(p.snapshot()[0].lastError).toContain("connection reset");
  });

  test("throws NoKeyAvailableError when every key is dead", async () => {
    const p = pool(1);
    for (const entry of p.entries) p.reportFailure(entry.id, 401, "invalid api key");
    mockFetch(() => new Response("{}", { status: 200 }));
    expect(callWithRotation(p, BASE, "/v1/models", { method: "GET" })).rejects.toBeInstanceOf(
      NoKeyAvailableError,
    );
  });

  test("maxAttempts caps how many keys are burned", async () => {
    const p = pool(4);
    const seen = mockFetch(() => new Response("boom", { status: 500 }));
    await callWithRotation(p, BASE, "/v1/models", { method: "GET" }, { maxAttempts: 2, retryDelayMs: 0 });
    expect(seen).toHaveLength(2);
  });
});
