import type { KeyPool, KeyRuntime } from "./keypool.ts";
import { PoolExhaustedError } from "./keypool.ts";

export interface RotationOptions {
  maxAttempts?: number;
  signal?: AbortSignal;
}

export interface RotationResult {
  response: Response;
  key: KeyRuntime;
  attempts: number;
  triedLabels: string[];
}

const QUOTA_PATTERN = /quota|exceed|credit|insufficient|limit reached/i;

function retryAfterMs(response: Response): number | undefined {
  const header = response.headers.get("retry-after");
  if (!header) return undefined;

  const seconds = Number(header);
  if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000;

  const date = Date.parse(header);
  if (Number.isFinite(date)) return Math.max(0, date - Date.now());
  return undefined;
}

function rebuild(response: Response, body: string): Response {
  return new Response(body, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
}

/**
 * Performs an upstream request, rotating API keys on auth/quota/rate-limit failures.
 *
 * Rotation policy:
 *  - 401 without quota hints  -> key disabled for the rest of the process
 *  - 401 with quota hints     -> long cooldown (quota reset window)
 *  - 429                      -> cooldown with Retry-After, else exponential backoff
 *  - 403                      -> returned as-is (IP allowlist / scope issue, rotating won't help)
 *  - 5xx                      -> returned as-is (upstream problem)
 */
export async function requestWithRotation(
  pool: KeyPool,
  baseUrl: string,
  path: string,
  init: RequestInit = {},
  options: RotationOptions = {},
): Promise<RotationResult> {
  const maxAttempts = Math.min(options.maxAttempts ?? pool.size, pool.size);
  const tried: string[] = [];
  let lastResult: RotationResult | undefined;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const key = pool.next();
    tried.push(key.label);

    const headers = new Headers(init.headers);
    headers.set("xi-api-key", key.key);

    const response = await fetch(`${baseUrl}${path}`, {
      ...init,
      headers,
      signal: options.signal,
    });

    if (response.status === 429 || response.status === 401) {
      const body = await response.text();
      const quota = response.status === 401 ? QUOTA_PATTERN.test(body) : QUOTA_PATTERN.test(body);

      if (response.status === 401 && !quota) {
        pool.markInvalid(key, "invalid or revoked key (401)");
      } else if (quota) {
        pool.markCooldown(key, pool.backoffFor(key), "quota/credit exhausted", true);
      } else {
        pool.markCooldown(key, retryAfterMs(response) ?? pool.backoffFor(key), "rate limited (429)");
      }

      lastResult = {
        response: rebuild(response, body),
        key,
        attempts: attempt,
        triedLabels: [...tried],
      };

      if (attempt === maxAttempts) return lastResult;
      continue;
    }

    if (response.status === 403) {
      pool.markError(key);
      return { response, key, attempts: attempt, triedLabels: tried };
    }

    if (response.status >= 500) {
      pool.markError(key);
      return { response, key, attempts: attempt, triedLabels: tried };
    }

    pool.markSuccess(key);
    return { response, key, attempts: attempt, triedLabels: tried };
  }

  if (lastResult) return lastResult;
  throw new PoolExhaustedError();
}
