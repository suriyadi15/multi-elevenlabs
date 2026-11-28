import { describe, expect, test } from "bun:test";
import { makeEntry, type KeyEntry } from "../src/config";
import { isQuotaError, KeyPool, parseRetryAfter, shouldRetryStatus } from "../src/pool";

const OPTS = {
  strategy: "round-robin" as const,
  cooldownMs: 1_000,
  maxCooldownMs: 8_000,
  quotaCooldownMs: 60_000,
};

function keys(n: number): KeyEntry[] {
  return Array.from({ length: n }, (_, i) => makeEntry(`sk_test_key_${i}`.padEnd(24, "x"), `key-${i}`));
}

describe("KeyPool", () => {
  test("round-robin walks every key in order", () => {
    const pool = new KeyPool(keys(3), OPTS);
    const picks = [0, 1, 2, 3].map(() => pool.acquire()!.entry.label);
    expect(picks).toEqual(["key-0", "key-1", "key-2", "key-0"]);
  });

  test("skips keys already tried in the same request", () => {
    const pool = new KeyPool(keys(2), OPTS);
    const exclude = new Set<string>();
    const first = pool.acquire(exclude)!;
    exclude.add(first.entry.id);
    const second = pool.acquire(exclude)!;
    expect(second.entry.id).not.toBe(first.entry.id);
    exclude.add(second.entry.id);
    expect(pool.acquire(exclude)).toBeNull();
  });

  test("401 without quota wording disables the key permanently", () => {
    const pool = new KeyPool(keys(2), OPTS);
    const { entry } = pool.acquire()!;
    const status = pool.reportFailure(entry.id, 401, '{"detail":{"message":"invalid api key"}}');
    expect(status).toBe("disabled");
    expect(pool.availableCount()).toBe(1);
    expect(pool.acquire(new Set(), Date.now() + 10 * 60_000)!.entry.id).not.toBe(entry.id);
  });

  test("quota exhaustion puts the key on a long cooldown, not disabled", () => {
    const pool = new KeyPool(keys(1), OPTS);
    const { entry } = pool.acquire()!;
    const status = pool.reportFailure(entry.id, 401, '{"detail":{"status":"quota_exceeded"}}');
    expect(status).toBe("cooldown");
    const snapshot = pool.snapshot()[0];
    expect(snapshot.status).toBe("cooldown");
    expect(snapshot.cooldownRemainingMs).toBeGreaterThan(50_000);
  });

  test("429 backs off exponentially and caps out", () => {
    const pool = new KeyPool(keys(1), OPTS);
    const { entry } = pool.acquire()!;
    pool.reportFailure(entry.id, 429, "rate limited");
    const first = pool.snapshot()[0].cooldownRemainingMs;
    pool.reportFailure(entry.id, 429, "rate limited");
    const second = pool.snapshot()[0].cooldownRemainingMs;
    expect(second).toBeGreaterThan(first);
    for (let i = 0; i < 10; i++) pool.reportFailure(entry.id, 429, "rate limited");
    expect(pool.snapshot()[0].cooldownRemainingMs).toBeLessThanOrEqual(OPTS.maxCooldownMs + 50);
  });

  test("honours Retry-After over the default backoff", () => {
    const pool = new KeyPool(keys(1), OPTS);
    const { entry } = pool.acquire()!;
    pool.reportFailure(entry.id, 429, "slow down", 30_000);
    expect(pool.snapshot()[0].cooldownRemainingMs).toBeGreaterThan(29_000);
  });

  test("a 400 does not punish the key", () => {
    const pool = new KeyPool(keys(1), OPTS);
    const { entry } = pool.acquire()!;
    const status = pool.reportFailure(entry.id, 400, '{"detail":{"message":"bad text"}}');
    expect(status).toBe("active");
    expect(pool.availableCount()).toBe(1);
  });

  test("least-used prefers the key with fewer requests", () => {
    const pool = new KeyPool(keys(2), { ...OPTS, strategy: "least-used" });
    const first = pool.acquire()!;
    for (let i = 0; i < 6; i++) pool.reportSuccess(first.entry.id);
    const next = pool.acquire()!;
    expect(next.entry.id).not.toBe(first.entry.id);
  });

  test("reset revives disabled keys", () => {
    const pool = new KeyPool(keys(2), OPTS);
    for (const entry of pool.entries) pool.reportFailure(entry.id, 401, "invalid api key");
    expect(pool.availableCount()).toBe(0);
    pool.reset();
    expect(pool.availableCount()).toBe(2);
  });

  test("waitTime reports the soonest cooldown expiry", () => {
    const pool = new KeyPool(keys(2), OPTS);
    const a = pool.acquire()!;
    const b = pool.acquire()!;
    pool.reportFailure(a.entry.id, 429, "x", 5_000);
    pool.reportFailure(b.entry.id, 429, "x", 1_000);
    const wait = pool.waitTime();
    expect(wait).toBeGreaterThan(500);
    expect(wait).toBeLessThanOrEqual(1_100);
  });
});

describe("helpers", () => {
  test("shouldRetryStatus covers auth, quota, rate limit and 5xx", () => {
    for (const s of [0, 401, 402, 403, 429, 500, 502, 503]) expect(shouldRetryStatus(s)).toBe(true);
    for (const s of [200, 201, 400, 404, 422]) expect(shouldRetryStatus(s)).toBe(false);
  });

  test("quota errors are distinguished from real auth errors", () => {
    expect(isQuotaError(401, '{"detail":{"status":"quota_exceeded"}}')).toBe(true);
    expect(isQuotaError(401, "You have 0 credits left")).toBe(true);
    expect(isQuotaError(401, "Invalid API key")).toBe(false);
    expect(isQuotaError(200, "quota_exceeded")).toBe(false);
  });

  test("parseRetryAfter understands seconds and HTTP dates", () => {
    expect(parseRetryAfter("12")).toBe(12_000);
    expect(parseRetryAfter(null)).toBeNull();
    const inFive = new Date(Date.now() + 5_000).toUTCString();
    const ms = parseRetryAfter(inFive)!;
    expect(ms).toBeGreaterThan(3_000);
    expect(ms).toBeLessThanOrEqual(5_100);
  });
});
