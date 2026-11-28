import { existsSync, mkdirSync, readFileSync, writeFileSync, renameSync } from "node:fs";
import { dirname } from "node:path";
import type { KeyEntry, Strategy } from "./config";
import { fingerprint } from "./config";

export type KeyStatus = "active" | "cooldown" | "disabled";

export interface KeyRuntime {
  status: KeyStatus;
  /** Epoch ms until which the key is parked. */
  cooldownUntil: number;
  /** Consecutive failures (reset on success). */
  strikes: number;
  requests: number;
  failures: number;
  lastUsedAt: number | null;
  lastError: string | null;
  quota: { used: number; limit: number; tier: string } | null;
}

export interface PoolState {
  cursor: number;
  keys: Record<string, Partial<KeyRuntime>>;
}

export interface PoolOptions {
  strategy: Strategy;
  cooldownMs: number;
  maxCooldownMs: number;
  quotaCooldownMs: number;
}

const ACTIVE: KeyRuntime = {
  status: "active",
  cooldownUntil: 0,
  strikes: 0,
  requests: 0,
  failures: 0,
  lastUsedAt: null,
  lastError: null,
  quota: null,
};

/** HTTP statuses worth retrying with another key. */
export function shouldRetryStatus(status: number): boolean {
  return status === 0 || status === 401 || status === 402 || status === 403 || status === 429 || status >= 500;
}

/** ElevenLabs reports exhausted quota as 401 with a `quota_exceeded` payload. */
export function isQuotaError(status: number, body: string): boolean {
  if (status !== 401 && status !== 402 && status !== 429) return false;
  return /quota[_ -]?exceeded|insufficient[_ -]?(?:credit|quota)|out of credits?|(?:no|0|zero)[_ -]?credits?(?:[_ -]?left)?|credits?[_ -]?(?:left|limit)|character[_ -]?limit[_ -]?exceeded/i.test(body);
}

export function isAuthError(status: number, body: string): boolean {
  if (status !== 401 && status !== 403) return false;
  return !isQuotaError(status, body);
}

export interface Acquired {
  entry: KeyEntry;
  runtime: KeyRuntime;
  index: number;
}

export class KeyPool {
  readonly entries: KeyEntry[];
  readonly opts: PoolOptions;
  private runtime = new Map<string, KeyRuntime>();
  private cursor = 0;
  private stateFile: string | null;

  constructor(entries: KeyEntry[], opts: PoolOptions, stateFile: string | null = null) {
    this.entries = entries;
    this.opts = opts;
    this.stateFile = stateFile;
    for (const entry of entries) this.runtime.set(entry.id, { ...ACTIVE });
    if (stateFile) this.load();
  }

  static fromEntries(entries: KeyEntry[], opts: PoolOptions, stateFile?: string): KeyPool {
    return new KeyPool(entries, opts, stateFile ?? null);
  }

  get size(): number {
    return this.entries.length;
  }

  availableCount(now = Date.now()): number {
    return this.entries.filter((entry) => this.isAvailable(entry, now)).length;
  }

  private isAvailable(entry: KeyEntry, now: number): boolean {
    const rt = this.runtime.get(entry.id)!;
    if (rt.status === "disabled") return false;
    return rt.cooldownUntil <= now;
  }

  /** Milliseconds until at least one key is usable again, 0 if one is free now. */
  waitTime(now = Date.now()): number {
    let best = Infinity;
    for (const entry of this.entries) {
      const rt = this.runtime.get(entry.id)!;
      if (rt.status === "disabled") continue;
      best = Math.min(best, Math.max(0, rt.cooldownUntil - now));
    }
    return Number.isFinite(best) ? best : Infinity;
  }

  /**
   * Pick the next key. Returns null when every key is cooling down or dead.
   * `exclude` lets the caller skip keys already tried in the current request.
   */
  acquire(exclude: Set<string> = new Set(), now = Date.now()): Acquired | null {
    const candidates: number[] = [];
    for (let i = 0; i < this.entries.length; i++) {
      const entry = this.entries[i];
      if (exclude.has(entry.id)) continue;
      if (!this.isAvailable(entry, now)) continue;
      candidates.push(i);
    }
    if (candidates.length === 0) return null;

    let chosen: number;
    if (this.opts.strategy === "least-used") {
      chosen = candidates.reduce((best, idx) => {
        const a = this.runtime.get(this.entries[idx].id)!;
        const b = this.runtime.get(this.entries[best].id)!;
        return this.score(a) < this.score(b) ? idx : best;
      }, candidates[0]);
    } else {
      chosen = candidates.find((idx) => idx >= this.cursor % this.entries.length) ?? candidates[0];
    }

    this.cursor = (chosen + 1) % this.entries.length;
    const entry = this.entries[chosen];
    return { entry, runtime: this.runtime.get(entry.id)!, index: chosen };
  }

  private score(rt: KeyRuntime): number {
    // Least-used prefers low request count; failures weigh heavier.
    return rt.requests + rt.failures * 5;
  }

  reportSuccess(id: string): void {
    const rt = this.runtime.get(id);
    if (!rt) return;
    rt.requests += 1;
    rt.strikes = 0;
    rt.status = "active";
    rt.cooldownUntil = 0;
    rt.lastUsedAt = Date.now();
    rt.lastError = null;
    this.persist();
  }

  reportFailure(
    id: string,
    status: number,
    body: string,
    retryAfterMs: number | null = null,
  ): KeyStatus {
    const rt = this.runtime.get(id);
    if (!rt) return "active";
    rt.failures += 1;
    rt.lastUsedAt = Date.now();

    const message = extractMessage(body) || `HTTP ${status}`;
    rt.lastError = message.slice(0, 300);

    if (isQuotaError(status, body)) {
      rt.strikes += 1;
      rt.status = "cooldown";
      rt.cooldownUntil = Date.now() + (retryAfterMs ?? this.opts.quotaCooldownMs);
      this.persist();
      return rt.status;
    }

    if (isAuthError(status, body)) {
      rt.status = "disabled";
      rt.strikes += 1;
      rt.cooldownUntil = 0;
      this.persist();
      return rt.status;
    }

    if (status === 429) {
      rt.strikes += 1;
      const backoff = Math.min(
        this.opts.cooldownMs * 2 ** Math.max(0, rt.strikes - 1),
        this.opts.maxCooldownMs,
      );
      rt.status = "cooldown";
      rt.cooldownUntil = Date.now() + (retryAfterMs ?? backoff);
      this.persist();
      return rt.status;
    }

    if (status === 0 || status >= 500) {
      rt.strikes += 1;
      const backoff = Math.min(5_000 * rt.strikes, this.opts.cooldownMs);
      rt.status = "cooldown";
      rt.cooldownUntil = Date.now() + (retryAfterMs ?? backoff);
      this.persist();
      return rt.status;
    }

    // 4xx that is the client's fault (400, 422, …): do not punish the key.
    this.persist();
    return rt.status;
  }

  setQuota(id: string, used: number, limit: number, tier: string): void {
    const rt = this.runtime.get(id);
    if (!rt) return;
    rt.quota = { used, limit, tier };
    if (limit > 0 && used >= limit && rt.status !== "disabled") {
      rt.status = "cooldown";
      rt.cooldownUntil = Date.now() + this.opts.quotaCooldownMs;
    }
    this.persist();
  }

  /** Clear cooldowns and re-enable disabled keys. */
  reset(): void {
    for (const entry of this.entries) {
      this.runtime.set(entry.id, { ...ACTIVE });
    }
    this.cursor = 0;
    this.persist();
  }

  /** Reset only runtime bookkeeping, keep quota caches. */
  snapshot(): Array<{
    id: string;
    label: string | null;
    status: KeyStatus;
    cooldownRemainingMs: number;
    requests: number;
    failures: number;
    lastError: string | null;
    quota: KeyRuntime["quota"];
  }> {
    const now = Date.now();
    return this.entries.map((entry) => {
      const rt = this.runtime.get(entry.id)!;
      const status: KeyStatus =
        rt.status === "cooldown" && rt.cooldownUntil <= now ? "active" : rt.status;
      return {
        id: entry.id,
        label: entry.label ?? null,
        status,
        cooldownRemainingMs: Math.max(0, rt.cooldownUntil - now),
        requests: rt.requests,
        failures: rt.failures,
        lastError: rt.lastError,
        quota: rt.quota,
      };
    });
  }

  private load(): void {
    if (!this.stateFile || !existsSync(this.stateFile)) return;
    try {
      const state = JSON.parse(readFileSync(this.stateFile, "utf8")) as PoolState;
      this.cursor = Number.isInteger(state.cursor) ? state.cursor : 0;
      for (const entry of this.entries) {
        const saved = state.keys?.[entry.id];
        if (!saved) continue;
        const rt = this.runtime.get(entry.id)!;
        this.runtime.set(entry.id, {
          ...rt,
          status: saved.status ?? "active",
          cooldownUntil: saved.cooldownUntil ?? 0,
          strikes: saved.strikes ?? 0,
          requests: saved.requests ?? 0,
          failures: saved.failures ?? 0,
          lastUsedAt: saved.lastUsedAt ?? null,
          lastError: saved.lastError ?? null,
          quota: saved.quota ?? null,
        });
      }
    } catch {
      /* corrupt state is not fatal */
    }
  }

  private persist(): void {
    if (!this.stateFile) return;
    try {
      const keys: Record<string, Partial<KeyRuntime>> = {};
      for (const entry of this.entries) keys[entry.id] = this.runtime.get(entry.id)!;
      const payload: PoolState = { cursor: this.cursor, keys };
      mkdirSync(dirname(this.stateFile), { recursive: true, mode: 0o700 });
      const tmp = `${this.stateFile}.tmp`;
      writeFileSync(tmp, JSON.stringify(payload, null, 2), { mode: 0o600 });
      renameSync(tmp, this.stateFile);
    } catch {
      /* non-fatal */
    }
  }
}

export function extractMessage(body: string): string {
  if (!body) return "";
  try {
    const parsed = JSON.parse(body);
    const detail = parsed?.detail;
    if (typeof detail === "string") return detail;
    if (detail && typeof detail === "object") {
      if (typeof detail.message === "string") return detail.message;
      if (typeof detail.status === "string") return detail.status;
    }
    if (typeof parsed?.message === "string") return parsed.message;
  } catch {
    /* not JSON */
  }
  return body.slice(0, 300).trim();
}

export function parseRetryAfter(value: string | null): number | null {
  if (!value) return null;
  const seconds = Number(value);
  if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000;
  const date = Date.parse(value);
  if (Number.isFinite(date)) return Math.max(0, date - Date.now());
  return null;
}

export function poolIdFor(key: string): string {
  return fingerprint(key);
}
