import type { Server, ServerWebSocket } from "bun";
import type { Config } from "./config";
import { maskKey } from "./config";
import type { KeyPool } from "./pool";
import { callWithRotation, NoKeyAvailableError } from "./rotate";

const HOP_BY_HOP = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "host",
  "content-length",
]);

/** Bodies larger than this are streamed once (no failover retry). */
const MAX_BUFFERED_BODY = 16 * 1024 * 1024;

const CORS = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET,POST,PUT,PATCH,DELETE,OPTIONS",
  "access-control-allow-headers": "content-type,xi-api-key,authorization,accept",
  "access-control-expose-headers": "x-mel-key,x-mel-attempts,request-id",
  "access-control-max-age": "86400",
};

export interface ProxyOptions {
  cfg: Config;
  pool: KeyPool;
  log?: (message: string) => void;
  verbose?: boolean;
}

export interface ProxyHandle {
  server: Server<unknown>;
  stats: { requests: number; errors: number; startedAt: number };
}

interface WsSession {
  upstream: WebSocket | null;
  keyId: string;
  open: boolean;
  queue: (string | Uint8Array)[];
}

function json(data: unknown, status = 200, extra: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(data, null, 2) + "\n", {
    status,
    headers: { "content-type": "application/json; charset=utf-8", ...CORS, ...extra },
  });
}

function isProxyable(pathname: string): boolean {
  return pathname === "/v1" || pathname === "/v2" || pathname.startsWith("/v1/") || pathname.startsWith("/v2/");
}

export function createProxy({ cfg, pool, log = () => {}, verbose = false }: ProxyOptions): ProxyHandle {
  const baseUrl = cfg.baseUrl.replace(/\/+$/, "");
  const startedAt = Date.now();
  const stats = { requests: 0, errors: 0, startedAt };

  const unauthorized = (req: Request): boolean => {
    if (!cfg.adminToken) return false;
    const auth = req.headers.get("authorization") ?? "";
    const key = req.headers.get("x-admin-token") ?? "";
    return auth !== `Bearer ${cfg.adminToken}` && key !== cfg.adminToken;
  };

  async function adminSnapshot(req: Request): Promise<Response> {
    if (unauthorized(req)) return json({ error: "unauthorized" }, 401);
    const snapshot = pool.snapshot();
    return json({
      strategy: cfg.strategy,
      baseUrl,
      uptimeSeconds: Math.round((Date.now() - startedAt) / 1000),
      requests: stats.requests,
      errors: stats.errors,
      keys: snapshot.map((s, i) => ({
        ...s,
        masked: maskKey(pool.entries[i]?.key ?? ""),
      })),
    });
  }

  async function proxyHttp(req: Request): Promise<Response> {
    const url = new URL(req.url);
    const headers = new Headers();
    for (const [name, value] of req.headers) {
      const lower = name.toLowerCase();
      if (HOP_BY_HOP.has(lower)) continue;
      if (lower === "xi-api-key" || lower === "authorization") continue;
      headers.set(name, value);
    }
    // Keep bytes untouched (important for audio) and avoid double decompression.
    headers.set("accept-encoding", "identity");

    let body: Bun.BodyInit | undefined;
    let retryable = true;
    const hasBody = req.method !== "GET" && req.method !== "HEAD";

    if (hasBody) {
      const declared = Number(req.headers.get("content-length") ?? NaN);
      if (Number.isFinite(declared) && declared > MAX_BUFFERED_BODY) {
        body = req.body ?? undefined;
        retryable = false;
      } else {
        body = await req.arrayBuffer();
      }
    }

    const upstreamPath = `${url.pathname}${url.search}`;

    try {
      const { response, keyId, attempts } = await callWithRotation(
        pool,
        baseUrl,
        upstreamPath,
        { method: req.method, headers, body },
        {
          maxAttempts: retryable ? Math.max(1, pool.size) : 1,
          timeoutMs: cfg.timeoutMs,
          logger: verbose ? log : undefined,
        },
      );
      return forwardResponse(response, keyId, attempts);
    } catch (err) {
      if (err instanceof NoKeyAvailableError) {
        stats.errors += 1;
        const retryAfter = Number.isFinite(err.retryAfterMs)
          ? String(Math.ceil(err.retryAfterMs / 1000))
          : undefined;
        return json(
          { error: "no_key_available", message: err.message },
          503,
          retryAfter ? { "retry-after": retryAfter } : {},
        );
      }
      stats.errors += 1;
      const message = (err as Error).message;
      log(`proxy error: ${message}`);
      return json({ error: "proxy_error", message }, 502);
    }
  }

  function forwardResponse(upstream: Response, keyId: string, attempts: number): Response {
    const headers = new Headers(upstream.headers);
    for (const name of ["content-encoding", "content-length", "transfer-encoding", "connection"]) {
      headers.delete(name);
    }
    for (const [k, v] of Object.entries(CORS)) headers.set(k, v);
    headers.set("x-mel-key", keyId);
    headers.set("x-mel-attempts", String(attempts));

    const noBody = upstream.status === 204 || upstream.status === 205 || upstream.status === 304;
    return new Response(noBody ? null : upstream.body, {
      status: upstream.status,
      statusText: upstream.statusText,
      headers,
    });
  }

  function handleUpgrade(req: Request, server: Server<unknown>, pathname: string): Response | undefined {
    const url = new URL(req.url);
    const acquired = pool.acquire();
    if (!acquired) {
      return json({ error: "no_key_available", message: "All API keys are disabled or cooling down." }, 503);
    }

    const target = `${baseUrl.replace(/^http/, "ws")}${pathname}${url.search}`;
    const session: WsSession = { upstream: null, keyId: acquired.entry.id, open: false, queue: [] };

    const upgraded = server.upgrade(req, { data: { session, target, key: acquired.entry.key } });
    if (!upgraded) return json({ error: "upgrade_failed" }, 400);
    return undefined;
  }

  const server = Bun.serve({
    hostname: cfg.host,
    port: cfg.port,
    idleTimeout: 0,

    async fetch(req: Request, srv: Server<unknown>) {
      const url = new URL(req.url);
      const pathname = url.pathname;

      if (req.method === "OPTIONS") {
        return new Response(null, { status: 204, headers: CORS });
      }

      if (pathname === "/" || pathname === "/health" || pathname === "/healthz") {
        return json({
          name: "multi-elevenlabs",
          status: "ok",
          strategy: cfg.strategy,
          keys: { total: pool.size, usable: pool.availableCount() },
          uptimeSeconds: Math.round((Date.now() - startedAt) / 1000),
          endpoints: ["/v1/*", "/v2/*", "/health", "/__keys"],
        });
      }

      if (pathname === "/__keys") {
        if (req.method === "POST" && new URL(req.url).searchParams.get("action") === "reset") {
          if (unauthorized(req)) return json({ error: "unauthorized" }, 401);
          pool.reset();
          return json({ ok: true, keys: pool.snapshot() });
        }
        return adminSnapshot(req);
      }

      if (pathname === "/__stats") {
        if (unauthorized(req)) return json({ error: "unauthorized" }, 401);
        return json({
          requests: stats.requests,
          errors: stats.errors,
          uptimeSeconds: Math.round((Date.now() - startedAt) / 1000),
          keys: pool.snapshot(),
        });
      }

      if (!isProxyable(pathname)) {
        return json({ error: "not_found", message: `Nothing at ${pathname}` }, 404);
      }

      if ((req.headers.get("upgrade") ?? "").toLowerCase() === "websocket") {
        return handleUpgrade(req, srv, pathname);
      }

      stats.requests += 1;
      const started = performance.now();
      const res = await proxyHttp(req);
      if (verbose) {
        log(
          `${req.method} ${pathname} → ${res.status} (${Math.round(performance.now() - started)}ms, key ${res.headers.get("x-mel-key") ?? "-"})`,
        );
      }
      return res;
    },

    websocket: {
      open(ws: ServerWebSocket<{ session: WsSession; target: string; key: string }>) {
        const { session, target, key } = ws.data;
        const upstream = new WebSocket(target, {
          headers: { "xi-api-key": key },
        } as unknown as string[]);
        session.upstream = upstream;

        upstream.onopen = () => {
          session.open = true;
          pool.reportSuccess(session.keyId);
          for (const msg of session.queue) upstream.send(msg);
          session.queue = [];
        };
        upstream.onmessage = (event) => {
          try {
            ws.send(event.data as string | Uint8Array);
          } catch {
            /* client gone */
          }
        };
        upstream.onerror = () => {
          pool.reportFailure(session.keyId, 0, "websocket upstream error");
          try {
            ws.close(1011, "upstream error");
          } catch {
            /* ignore */
          }
        };
        upstream.onclose = (event) => {
          try {
            ws.close(event.code === 1005 ? 1000 : event.code, event.reason);
          } catch {
            /* ignore */
          }
        };
      },

      message(ws: ServerWebSocket<{ session: WsSession }>, message: string | Uint8Array) {
        const session = ws.data.session;
        if (!session.upstream) return;
        if (session.open) session.upstream.send(message);
        else session.queue.push(message);
      },

      close(ws: ServerWebSocket<{ session: WsSession }>, code: number, reason: string) {
        const session = ws.data.session;
        try {
          session.upstream?.close(code === 1005 ? 1000 : code, reason);
        } catch {
          /* ignore */
        }
      },
    },
  });

  return { server, stats };
}
