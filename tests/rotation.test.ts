import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { KeyPool, PoolExhaustedError } from "../src/keypool.ts";
import { requestWithRotation } from "../src/api.ts";
import { splitKeys } from "../src/config.ts";

let server: ReturnType<typeof Bun.serve>;
let baseUrl: string;

const POOL_OPTIONS = { cooldownMs: 1_000, quotaCooldownMs: 3_600_000, maxCooldownMs: 900_000 };

function pool(...keys: string[]): KeyPool {
  return new KeyPool(
    keys.map((key, index) => ({ key, label: `k${index + 1}` })),
    POOL_OPTIONS,
  );
}

beforeAll(() => {
  server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(req) {
      const key = req.headers.get("xi-api-key") ?? "";
      if (key.includes("rate")) {
        return new Response(JSON.stringify({ detail: { message: "too many requests" } }), {
          status: 429,
          headers: { "content-type": "application/json", "retry-after": "1" },
        });
      }
      if (key.includes("quota")) {
        return new Response(JSON.stringify({ detail: { status: "quota_exceeded" } }), {
          status: 401,
          headers: { "content-type": "application/json" },
        });
      }
      if (key.includes("invalid")) {
        return new Response(JSON.stringify({ detail: { status: "invalid_api_key" } }), {
          status: 401,
          headers: { "content-type": "application/json" },
        });
      }
      if (key.includes("boom")) {
        return new Response("upstream down", { status: 503 });
      }
      return Response.json({ ok: true, key: key.slice(-4) });
    },
  });
  baseUrl = `http://127.0.0.1:${server.port}`;
});

afterAll(() => {
  server.stop(true);
});

describe("requestWithRotation", () => {
  test("rotates away from a 429 key and succeeds on the next one", async () => {
    const keys = pool("sk_rate_1111", "sk_ok_2222");
    const result = await requestWithRotation(keys, baseUrl, "/v1/voices");

    expect(result.response.status).toBe(200);
    expect(result.key.label).toBe("k2");
    expect(result.attempts).toBe(2);
    expect((await result.response.json()).ok).toBe(true);

    const [first] = keys.stats();
    expect(first?.status).toBe("cooldown");
    expect(first?.reason).toBe("rate limited (429)");
    // Retry-After: 1 -> ~1000ms cooldown
    expect(first!.cooldownRemainingMs).toBeGreaterThan(500);
    expect(first!.cooldownRemainingMs).toBeLessThanOrEqual(1_100);
  });

  test("treats 401 quota_exceeded as a long cooldown, not a dead key", async () => {
    const keys = pool("sk_quota_1111", "sk_ok_2222");
    const result = await requestWithRotation(keys, baseUrl, "/v1/voices");

    expect(result.response.status).toBe(200);
    const [first, second] = keys.stats();
    expect(first?.status).toBe("cooldown");
    expect(first?.reason).toBe("quota/credit exhausted");
    expect(first!.cooldownRemainingMs).toBeGreaterThan(3_000_000);
    expect(second?.status).toBe("active");
  });

  test("disables a genuinely invalid key", async () => {
    const keys = pool("sk_invalid_1111", "sk_ok_2222");
    const result = await requestWithRotation(keys, baseUrl, "/v1/voices");

    expect(result.response.status).toBe(200);
    const [first, second] = keys.stats();
    expect(first?.status).toBe("disabled");
    expect(first?.reason).toContain("invalid");
    expect(second?.status).toBe("active");
  });

  test("returns the 401 body once every key has failed", async () => {
    const keys = pool("sk_invalid_1111");
    const result = await requestWithRotation(keys, baseUrl, "/v1/voices");

    expect(result.response.status).toBe(401);
    expect(await result.response.text()).toContain("invalid_api_key");
    expect(keys.available).toBe(0);
  });

  test("throws PoolExhaustedError when no key is usable", async () => {
    const keys = pool("sk_rate_1111");
    await requestWithRotation(keys, baseUrl, "/v1/voices");

    expect(keys.available).toBe(0);
    await expect(requestWithRotation(keys, baseUrl, "/v1/voices")).rejects.toBeInstanceOf(PoolExhaustedError);
  });

  test("does not rotate on 5xx upstream errors", async () => {
    const keys = pool("sk_boom_1111", "sk_ok_2222");
    const result = await requestWithRotation(keys, baseUrl, "/v1/voices");

    expect(result.response.status).toBe(503);
    expect(result.attempts).toBe(1);
    expect(keys.stats()[1]?.requests).toBe(0);
  });

  test("round-robins across healthy keys", async () => {
    const keys = pool("sk_ok_1111", "sk_ok_2222");
    const labels: string[] = [];
    for (let i = 0; i < 4; i++) {
      const result = await requestWithRotation(keys, baseUrl, "/v1/voices");
      labels.push(result.key.label);
    }
    expect(labels).toEqual(["k1", "k2", "k1", "k2"]);
  });
});

describe("splitKeys", () => {
  test("supports labels, separators and comments", () => {
    const parsed = splitKeys("main=sk_a, backup=sk_b\n# comment\nsk_c");
    expect(parsed).toEqual([
      { key: "sk_a", label: "main" },
      { key: "sk_b", label: "backup" },
      { key: "sk_c" },
    ]);
  });
});
