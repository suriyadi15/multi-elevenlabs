import type { KeyEntry } from "./config.ts";
import { maskKey } from "./config.ts";

export type KeyStatus = "active" | "cooldown" | "disabled";

export interface KeyRuntime {
  key: string;
  label: string;
  masked: string;
  status: KeyStatus;
  reason?: string;
  cooldownUntil: number;
  failures: number;
  requests: number;
  errors: number;
  rateLimited: number;
  lastUsedAt: number;
}

export interface KeyStat {
  label: string;
  masked: string;
  status: KeyStatus;
  reason?: string;
  cooldownUntil: number;
  cooldownRemainingMs: number;
  failures: number;
  requests: number;
  errors: number;
  rateLimited: number;
  lastUsedAt: number;
}

export interface PoolOptions {
  cooldownMs: number;
  quotaCooldownMs: number;
  maxCooldownMs: number;
}

export class PoolExhaustedError extends Error {
  readonly retryInMs?: number;

  constructor(retryInMs?: number) {
    const suffix =
      retryInMs && retryInMs > 0
        ? ` Next key available in ${Math.ceil(retryInMs / 1000)}s.`
        : " No key is available; check your key pool.";
    super(`All API keys are unavailable (rate-limited, on cooldown, or disabled).${suffix}`);
    this.name = "PoolExhaustedError";
    this.retryInMs = retryInMs;
  }
}

export class KeyPool {
  private readonly entries: KeyRuntime[];
  private readonly options: PoolOptions;
  private cursor = 0;

  constructor(keys: KeyEntry[], options: PoolOptions) {
    this.options = options;
    this.entries = keys.map((entry, index) => ({
      key: entry.key,
      label: entry.label ?? `key-${index + 1}`,
      masked: maskKey(entry.key),
      status: "active",
      cooldownUntil: 0,
      failures: 0,
      requests: 0,
      errors: 0,
      rateLimited: 0,
      lastUsedAt: 0,
    }));
  }

  get size(): number {
    return this.entries.length;
  }

  get available(): number {
    const now = Date.now();
    return this.entries.filter((entry) =>
      entry.status === "active" || (entry.status === "cooldown" && entry.cooldownUntil <= now),
    ).length;
  }

  /** Round-robin pick, skipping keys on cooldown or disabled. */
  next(): KeyRuntime {
    const now = Date.now();
    const total = this.entries.length;

    for (let step = 0; step < total; step++) {
      const index = (this.cursor + step) % total;
      const entry = this.entries[index]!;

      if (entry.status === "disabled") continue;
      if (entry.status === "cooldown") {
        if (entry.cooldownUntil > now) continue;
        entry.status = "active";
        entry.cooldownUntil = 0;
        entry.reason = undefined;
      }

      this.cursor = (index + 1) % total;
      entry.requests += 1;
      entry.lastUsedAt = now;
      return entry;
    }

    const upcoming = this.entries
      .filter((entry) => entry.status === "cooldown")
      .map((entry) => entry.cooldownUntil);
    throw new PoolExhaustedError(upcoming.length > 0 ? Math.min(...upcoming) - now : undefined);
  }

  markSuccess(entry: KeyRuntime): void {
    entry.status = entry.status === "disabled" ? "disabled" : "active";
    entry.cooldownUntil = 0;
    entry.failures = 0;
    entry.reason = undefined;
  }

  markInvalid(entry: KeyRuntime, reason: string): void {
    entry.status = "disabled";
    entry.reason = reason;
    entry.errors += 1;
    entry.failures += 1;
  }

  markCooldown(entry: KeyRuntime, waitMs: number, reason: string, quota = false): void {
    const capped = Math.min(Math.max(waitMs, 1_000), this.options.maxCooldownMs);
    entry.status = "cooldown";
    entry.cooldownUntil = Date.now() + (quota ? this.options.quotaCooldownMs : capped);
    entry.reason = reason;
    entry.failures += 1;
    entry.errors += 1;
    if (quota) entry.rateLimited += 1;
  }

  /** Exponential-backoff cooldown for 429s without a Retry-After header. */
  backoffFor(entry: KeyRuntime): number {
    const exponent = Math.max(0, entry.failures);
    return Math.min(this.options.cooldownMs * 2 ** exponent, this.options.maxCooldownMs);
  }

  markError(entry: KeyRuntime): void {
    entry.errors += 1;
    entry.failures += 1;
  }

  reset(): void {
    const now = Date.now();
    for (const entry of this.entries) {
      if (entry.status === "cooldown" && entry.cooldownUntil > now) continue;
      if (entry.status === "disabled") entry.status = "active";
      entry.cooldownUntil = 0;
      entry.failures = 0;
      entry.reason = undefined;
    }
  }

  stats(): KeyStat[] {
    const now = Date.now();
    return this.entries.map((entry) => ({
      label: entry.label,
      masked: entry.masked,
      status: entry.status,
      reason: entry.reason,
      cooldownUntil: entry.cooldownUntil,
      cooldownRemainingMs: Math.max(0, entry.cooldownUntil - now),
      failures: entry.failures,
      requests: entry.requests,
      errors: entry.errors,
      rateLimited: entry.rateLimited,
      lastUsedAt: entry.lastUsedAt,
    }));
  }

  /** Raw entries — only for credential-aware operations like usage checks. */
  rawEntries(): readonly KeyRuntime[] {
    return this.entries;
  }
}
