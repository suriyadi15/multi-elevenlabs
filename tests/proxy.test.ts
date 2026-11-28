import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { DEFAULT_CONFIG, makeEntry, type Config } from "../src/config";
import { KeyPool } from "../src/pool";
import { createProxy } from "../src/proxy";

const OPTS = {
  strategy: "round-robin" as const,
  cooldownMs: 1_000,
  maxCooldownMs: 8_000,
  quotaCooldownMs: 60_000,
};

const seenKeys: string[] = [];
let upstream: ReturnType<typeof Bun.serve>;
let proxy: ReturnType<typeof Bun.serve>;
let proxyUrl = "";

function cfgFor(overrides: Partial<Config> = {}): Config {
  return {
    ...DEFAULT_CONFIG,
    port: 0,
    host: "127.0.0.1",
    baseUrl: `http://127.0.0.1:${upstream.port}`,
    keys: [makeEntry("sk_proxy_primary_000000", "primary"), makeEntry("sk_proxy_backup_0000000", "backup")],
    ...overrides,
  };
}

beforeAll(() => {
  upstream = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const key = req.headers.get("xi-api-key") ?? "";
      seenKeys.push(key);
      const url = new URL(req.url);

      if (url.pathname === "/v1/revoked" && key.startsWith("sk_proxy_primary")) {
        return new Response('{"detail":{"message":"invalid api key"}}', { status: 401 });
      }
      if (url.pathname === "/v1/echo") {
        const body = await req.text();
        return Response.json({
          key,
          method: req.method,
          body,
          query: url.search,
          contentType: req.headers.get("content-type"),
        });
      }
      if (url.pathname === "/v1/audio") {
        return new Response(new Uint8Array([1, 2, 3, 4, 5]), {
          headers: { "content-type": "audio/mpeg" },
        });
      }
      return Response.json({ key, path: url.pathname, ok: true });
    },
  });
});

afterAll(() => {
  proxy?.stop(true);
  upstream?.stop(true);
});

function startProxy(cfg: Config) {
  proxy?.stop(true);
  const pool = new KeyPool(cfg.keys, OPTS);
  const handle = createProxy({ cfg, pool });
  proxy = handle.server;
  proxyUrl = `http://127.0.0.1:${handle.server.port}`;
  return { pool, server: handle.server };
}

describe("proxy", () => {
  test("forwards requests and injects a pooled key", async () => {
    const { pool } = startProxy(cfgFor());
    const res = await fetch(`${proxyUrl}/v1/models`, { headers: { "xi-api-key": "client-dummy" } });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { key: string };
    expect(body.key).toBe(pool.entries[0].key);
    expect(res.headers.get("x-mel-key")).toBe(pool.entries[0].id);
    expect(res.headers.get("access-control-allow-origin")).toBe("*");
  });

  test("preserves method, query string, content-type and body", async () => {
    startProxy(cfgFor());
    const res = await fetch(`${proxyUrl}/v1/echo?output_format=mp3_44100_128`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: "halo" }),
    });
    const body = (await res.json()) as { method: string; body: string; query: string; contentType: string };
    expect(body.method).toBe("POST");
    expect(body.body).toBe('{"text":"halo"}');
    expect(body.query).toBe("?output_format=mp3_44100_128");
    expect(body.contentType).toBe("application/json");
  });

  test("fails over to the next key on 401 and reports attempts", async () => {
    const { pool } = startProxy(cfgFor());
    const res = await fetch(`${proxyUrl}/v1/revoked`);
    expect(res.status).toBe(200);
    expect(res.headers.get("x-mel-attempts")).toBe("2");
    expect(res.headers.get("x-mel-key")).toBe(pool.entries[1].id);
  });

  test("streams binary responses untouched", async () => {
    startProxy(cfgFor());
    const res = await fetch(`${proxyUrl}/v1/audio`);
    const bytes = new Uint8Array(await res.arrayBuffer());
    expect(res.headers.get("content-type")).toBe("audio/mpeg");
    expect(Array.from(bytes)).toEqual([1, 2, 3, 4, 5]);
  });

  test("returns 503 when every key is disabled", async () => {
    const { pool } = startProxy(cfgFor());
    for (const entry of pool.entries) pool.reportFailure(entry.id, 401, "invalid api key");
    const res = await fetch(`${proxyUrl}/v1/models`);
    expect(res.status).toBe(503);
    const body = (await res.json()) as { error: string };
    expect(body.error).toBe("no_key_available");
  });

  test("health endpoint summarises the pool", async () => {
    startProxy(cfgFor());
    const body = (await (await fetch(`${proxyUrl}/health`)).json()) as {
      status: string;
      keys: { total: number; usable: number };
    };
    expect(body.status).toBe("ok");
    expect(body.keys).toEqual({ total: 2, usable: 2 });
  });

  test("/__keys exposes masked keys and hides secrets", async () => {
    startProxy(cfgFor());
    const res = await fetch(`${proxyUrl}/__keys`);
    const text = await res.text();
    expect(res.status).toBe(200);
    expect(text).toContain("sk_p");
    expect(text).not.toContain("sk_proxy_primary_000000");
  });

  test("/__keys enforces the admin token when configured", async () => {
    startProxy(cfgFor({ adminToken: "s3cret" }));
    expect((await fetch(`${proxyUrl}/__keys`)).status).toBe(401);
    const ok = await fetch(`${proxyUrl}/__keys`, { headers: { authorization: "Bearer s3cret" } });
    expect(ok.status).toBe(200);
  });

  test("POST /__keys?action=reset clears cooldowns", async () => {
    const { pool } = startProxy(cfgFor());
    for (const entry of pool.entries) pool.reportFailure(entry.id, 401, "invalid api key");
    expect(pool.availableCount()).toBe(0);
    const res = await fetch(`${proxyUrl}/__keys?action=reset`, { method: "POST" });
    expect(res.status).toBe(200);
    expect(pool.availableCount()).toBe(2);
  });

  test("unknown paths 404 instead of hitting upstream", async () => {
    startProxy(cfgFor());
    const res = await fetch(`${proxyUrl}/admin`);
    expect(res.status).toBe(404);
  });

  test("CORS preflight is answered locally", async () => {
    startProxy(cfgFor());
    const res = await fetch(`${proxyUrl}/v1/models`, { method: "OPTIONS" });
    expect(res.status).toBe(204);
    expect(res.headers.get("access-control-allow-methods")).toContain("POST");
  });
});
