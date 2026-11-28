import type { AppConfig } from "./config.ts";
import { maskKey, maskKeyAscii } from "./config.ts";
import type { KeyPool } from "./keypool.ts";
import { PoolExhaustedError } from "./keypool.ts";
import { requestWithRotation } from "./api.ts";
import { VERSION } from "./version.ts";

const HOP_BY_HOP = [
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
];

const STRIP_REQUEST_HEADERS = new Set([
  ...HOP_BY_HOP,
  "host",
  "xi-api-key",
  "authorization",
  "content-length",
  "accept-encoding",
  "x-proxy-token",
]);

const STRIP_RESPONSE_HEADERS = new Set([...HOP_BY_HOP, "content-encoding", "content-length"]);

const CORS_HEADERS: Record<string, string> = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS",
  "access-control-allow-headers": "*",
  "access-control-expose-headers": "x-mel-key, x-mel-attempts",
  "access-control-max-age": "86400",
};

interface ProxyOptions {
  quiet?: boolean;
}

function jsonResponse(payload: unknown, status = 200): Response {
  return Response.json(payload, {
    status,
    headers: { ...CORS_HEADERS, "cache-control": "no-store" },
  });
}

function authorized(req: Request, token: string | undefined): boolean {
  if (!token) return true;
  const bearer = req.headers.get("authorization")?.replace(/^Bearer\s+/i, "");
  const xi = req.headers.get("xi-api-key");
  const custom = req.headers.get("x-proxy-token");
  return [bearer, xi, custom].some((value) => value === token);
}

export function startProxy(config: AppConfig, pool: KeyPool, options: ProxyOptions = {}) {
  const startedAt = Date.now();
  const log = (line: string) => {
    if (options.quiet) return;
    const stamp = new Date().toISOString().slice(11, 19);
    console.log(`${stamp} ${line}`);
  };

  const server = Bun.serve({
    hostname: config.host,
    port: config.port,
    idleTimeout: 255,
    async fetch(req: Request) {
      const url = new URL(req.url);
      const method = req.method.toUpperCase();

      if (method === "OPTIONS") {
        return new Response(null, { status: 204, headers: CORS_HEADERS });
      }

      // Local observability endpoints (never proxied upstream).
      if (url.pathname === "/health" || url.pathname === "/") {
        return jsonResponse({
          ok: true,
          name: "multi-elevenlabs",
          version: VERSION,
          uptimeSec: Math.round((Date.now() - startedAt) / 1000),
          keys: { total: pool.size, available: pool.available },
          upstream: config.baseUrl,
        });
      }

      if (url.pathname === "/__keys") {
        if (!authorized(req, config.proxyToken)) {
          return jsonResponse({ error: "unauthorized" }, 401);
        }
        return jsonResponse({
          total: pool.size,
          available: pool.available,
          keys: pool.stats(),
        });
      }

      if (!authorized(req, config.proxyToken)) {
        return jsonResponse({ error: "unauthorized: send Authorization: Bearer <proxy token>" }, 401);
      }

      const headers = new Headers();
      for (const [name, value] of req.headers.entries()) {
        if (!STRIP_REQUEST_HEADERS.has(name.toLowerCase())) headers.set(name, value);
      }

      const hasBody = method !== "GET" && method !== "HEAD";
      const target = `${config.baseUrl}${url.pathname}${url.search}`;
      const started = performance.now();

      try {
        const { response, key, attempts } = await requestWithRotation(
          pool,
          config.baseUrl,
          `${url.pathname}${url.search}`,
          { method, headers, body: hasBody ? req.body : undefined },
        );

        const outHeaders = new Headers();
        response.headers.forEach((value, name) => {
          if (!STRIP_RESPONSE_HEADERS.has(name.toLowerCase())) outHeaders.set(name, value);
        });
        for (const [name, value] of Object.entries(CORS_HEADERS)) outHeaders.set(name, value);
        outHeaders.set("x-mel-key", maskKeyAscii(key.key));
        outHeaders.set("x-mel-key-label", key.label);
        outHeaders.set("x-mel-attempts", String(attempts));

        const ms = Math.round(performance.now() - started);
        log(`${method} ${url.pathname} ${response.status} key=${key.label} ${ms}ms`);

        return new Response(response.body, {
          status: response.status,
          statusText: response.statusText,
          headers: outHeaders,
        });
      } catch (error) {
        const ms = Math.round(performance.now() - started);
        if (error instanceof PoolExhaustedError) {
          log(`${method} ${url.pathname} 503 pool-exhausted ${ms}ms`);
          return jsonResponse(
            { error: "all_keys_unavailable", message: error.message, retryInMs: error.retryInMs ?? null },
            503,
          );
        }
        log(`${method} ${url.pathname} 502 ${(error as Error).message} ${ms}ms`);
        return jsonResponse({ error: "upstream_error", message: (error as Error).message }, 502);
      }
    },
  });

  return server;
}

export function printProxyBanner(config: AppConfig, pool: KeyPool): void {
  const labels = pool.rawEntries().map((entry) => `${entry.label}:${maskKey(entry.key)}`).join(", ");
  console.log("");
  console.log(`  multi-elevenlabs ${VERSION}`);
  console.log(`  proxy    http://${config.host}:${config.port}`);
  console.log(`  upstream ${config.baseUrl}`);
  console.log(`  keys     ${pool.size} (${labels})`);
  if (config.proxyToken) console.log("  auth     proxy token enabled");
  if (config.configFile) console.log(`  config   ${config.configFile}`);
  console.log("");
  console.log(`  point your client at:  baseURL = "http://${config.host}:${config.port}"`);
  console.log(`  health check:          curl http://${config.host}:${config.port}/health`);
  console.log("");
}
