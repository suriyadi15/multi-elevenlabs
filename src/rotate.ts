import type { KeyPool } from "./pool";
import { extractMessage, parseRetryAfter, shouldRetryStatus } from "./pool";

export class NoKeyAvailableError extends Error {
  retryAfterMs: number;
  constructor(retryAfterMs: number) {
    super(
      retryAfterMs === Infinity
        ? "No usable API keys (all disabled). Run `mel keys reset` or add new keys."
        : `All API keys are cooling down. Retry in ${Math.ceil(retryAfterMs / 1000)}s.`,
    );
    this.name = "NoKeyAvailableError";
    this.retryAfterMs = retryAfterMs;
  }
}

export interface RotateOptions {
  /** Max keys to try for a single logical request. Defaults to the pool size. */
  maxAttempts?: number;
  timeoutMs?: number;
  /** Small pause between attempts; helps with bursty 429s. */
  retryDelayMs?: number;
  logger?: (message: string) => void;
}

export interface RotateResult {
  response: Response;
  keyId: string;
  attempts: number;
}

/**
 * Send a request through the key pool, failing over to the next key on
 * 401/402/403/429/5xx. Returns the first successful response untouched
 * (streaming bodies included) or the last error response.
 */
export async function callWithRotation(
  pool: KeyPool,
  baseUrl: string,
  path: string,
  init: RequestInit & { body?: Bun.BodyInit | null },
  options: RotateOptions = {},
): Promise<RotateResult> {
  const maxAttempts = Math.max(1, Math.min(options.maxAttempts ?? pool.size, pool.size));
  const tried = new Set<string>();
  const log = options.logger ?? (() => {});
  const retryDelay = options.retryDelayMs ?? 250;

  let lastResponse: Response | null = null;
  let lastKeyId = "";

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const acquired = pool.acquire(tried);
    if (!acquired) {
      if (lastResponse) break;
      throw new NoKeyAvailableError(pool.waitTime());
    }

    const { entry } = acquired;
    tried.add(entry.id);

    const headers = new Headers(init.headers);
    headers.delete("xi-api-key");
    headers.delete("authorization");
    headers.set("xi-api-key", entry.key);
    headers.set("user-agent", headers.get("user-agent") ?? "multi-elevenlabs/1.0");

    const url = `${baseUrl.replace(/\/$/, "")}${path}`;
    const signal = init.signal ?? AbortSignal.timeout(options.timeoutMs ?? 300_000);

    let response: Response;
    try {
      response = await fetch(url, { ...init, headers, signal });
    } catch (err) {
      const message = (err as Error).message;
      pool.reportFailure(entry.id, 0, message);
      log(`key ${entry.id} network error: ${message}`);
      lastKeyId = entry.id;
      lastResponse = null;
      await sleep(retryDelay);
      continue;
    }

    if (response.ok) {
      pool.reportSuccess(entry.id);
      return { response, keyId: entry.id, attempts: attempt };
    }

    const bodyText = await response.text();
    lastResponse = rebuild(response, bodyText);
    lastKeyId = entry.id;

    if (!shouldRetryStatus(response.status)) {
      // Client-side error (bad payload, unknown voice, …). Key is fine.
      return { response: lastResponse, keyId: entry.id, attempts: attempt };
    }

    const retryAfter = parseRetryAfter(response.headers.get("retry-after"));
    const status = pool.reportFailure(entry.id, response.status, bodyText, retryAfter);
    log(
      `key ${entry.id} → ${response.status} (${status}): ${extractMessage(bodyText) || "no detail"}`,
    );

    if (response.status >= 500 || response.status === 429) {
      await sleep(retryDelay);
    }
  }

  if (!lastResponse) throw new NoKeyAvailableError(pool.waitTime());
  return { response: lastResponse, keyId: lastKeyId, attempts: tried.size };
}

function rebuild(original: Response, body: string): Response {
  const headers = new Headers(original.headers);
  headers.delete("content-encoding");
  headers.delete("content-length");
  headers.delete("transfer-encoding");
  return new Response(body, { status: original.status, statusText: original.statusText, headers });
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
