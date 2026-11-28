import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync, chmodSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export const VERSION = "0.1.0";
export const DEFAULT_BASE_URL = "https://api.elevenlabs.io";
export const DEFAULT_VOICE = "21m00Tcm4TlvDq8ikWAM";

export type Strategy = "round-robin" | "least-used";

export interface KeyEntry {
  /** Short stable fingerprint, safe to print. */
  id: string;
  /** The secret. Never logged. */
  key: string;
  label?: string;
  addedAt: number;
}

export interface Config {
  host: string;
  port: number;
  strategy: Strategy;
  cooldownMs: number;
  maxCooldownMs: number;
  quotaCooldownMs: number;
  timeoutMs: number;
  baseUrl: string;
  /** When set, /__keys and /__stats require `Authorization: Bearer <token>`. */
  adminToken: string | null;
  keys: KeyEntry[];
}

export const DEFAULT_CONFIG: Config = {
  host: "127.0.0.1",
  port: 8790,
  strategy: "round-robin",
  cooldownMs: 60_000,
  maxCooldownMs: 30 * 60_000,
  quotaCooldownMs: 60 * 60_000,
  timeoutMs: 300_000,
  baseUrl: DEFAULT_BASE_URL,
  adminToken: null,
  keys: [],
};

export function configDir(): string {
  if (process.env.MEL_CONFIG_DIR) return process.env.MEL_CONFIG_DIR;
  const xdg = process.env.XDG_CONFIG_HOME || join(homedir(), ".config");
  return join(xdg, "multi-elevenlabs");
}

export function configPath(): string {
  return join(configDir(), "config.json");
}

export function statePath(): string {
  return join(configDir(), "state.json");
}

export function fingerprint(key: string): string {
  return createHash("sha256").update(key.trim()).digest("hex").slice(0, 8);
}

export function maskKey(key: string): string {
  const k = key.trim();
  if (k.length <= 10) return "****";
  return `${k.slice(0, 4)}…${k.slice(-4)}`;
}

export function makeEntry(key: string, label?: string): KeyEntry {
  return { id: fingerprint(key), key: key.trim(), label, addedAt: Date.now() };
}

export function parseKeyList(raw: string): string[] {
  return raw
    .split(/[\s,;]+/)
    .map((s) => s.trim().replace(/^["']|["']$/g, ""))
    .filter((s) => s.length >= 16 && !s.startsWith("#"));
}

/** Keys from environment, if any. */
export function envKeys(): KeyEntry[] {
  const raw = process.env.MEL_KEYS || process.env.ELEVENLABS_KEYS || "";
  return parseKeyList(raw).map((k) => makeEntry(k));
}

export function readConfig(): Config {
  const path = configPath();
  if (!existsSync(path)) return { ...DEFAULT_CONFIG, keys: [] };
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as Partial<Config>;
    return {
      ...DEFAULT_CONFIG,
      ...parsed,
      keys: Array.isArray(parsed.keys) ? parsed.keys : [],
    };
  } catch (err) {
    throw new Error(`Cannot parse ${path}: ${(err as Error).message}`);
  }
}

export function writeConfig(cfg: Config): void {
  const dir = configDir();
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const path = configPath();
  writeFileSync(path, JSON.stringify(cfg, null, 2) + "\n", { mode: 0o600 });
  try {
    chmodSync(path, 0o600);
  } catch {
    /* best effort */
  }
}

export interface CliOverrides {
  host?: string;
  port?: number;
  strategy?: Strategy;
  baseUrl?: string;
  timeoutMs?: number;
  cooldownMs?: number;
  adminToken?: string;
}

/**
 * Resolve effective config.
 * Priority: explicit CLI flags > env settings > config file > defaults.
 */
export function resolveConfig(overrides: CliOverrides = {}): Config {
  const cfg = readConfig();
  const keys = dedupeKeys([...envKeys(), ...cfg.keys]);

  const resolved: Config = {
    ...cfg,
    host: overrides.host ?? process.env.MEL_HOST ?? cfg.host,
    port: overrides.port ?? (process.env.MEL_PORT ? Number(process.env.MEL_PORT) : cfg.port),
    strategy:
      overrides.strategy ??
      (process.env.MEL_STRATEGY as Strategy | undefined) ??
      cfg.strategy,
    baseUrl: overrides.baseUrl ?? process.env.MEL_BASE_URL ?? cfg.baseUrl,
    timeoutMs:
      overrides.timeoutMs ??
      (process.env.MEL_TIMEOUT_MS ? Number(process.env.MEL_TIMEOUT_MS) : cfg.timeoutMs),
    cooldownMs:
      overrides.cooldownMs ??
      (process.env.MEL_COOLDOWN_MS ? Number(process.env.MEL_COOLDOWN_MS) : cfg.cooldownMs),
    maxCooldownMs: process.env.MEL_MAX_COOLDOWN_MS
      ? Number(process.env.MEL_MAX_COOLDOWN_MS)
      : cfg.maxCooldownMs,
    quotaCooldownMs: process.env.MEL_QUOTA_COOLDOWN_MS
      ? Number(process.env.MEL_QUOTA_COOLDOWN_MS)
      : cfg.quotaCooldownMs,
    adminToken: overrides.adminToken ?? process.env.MEL_ADMIN_TOKEN ?? cfg.adminToken ?? null,
    keys,
  };
  if (resolved.strategy !== "round-robin" && resolved.strategy !== "least-used") {
    resolved.strategy = "round-robin";
  }
  return resolved;
}

export function dedupeKeys(keys: KeyEntry[]): KeyEntry[] {
  const seen = new Set<string>();
  const out: KeyEntry[] = [];
  for (const entry of keys) {
    const id = entry.id || fingerprint(entry.key);
    if (seen.has(id)) continue;
    seen.add(id);
    out.push({ ...entry, id });
  }
  return out;
}

/** Remove keys by id prefix, 1-based index, or label. Returns [removed, kept]. */
export function removeKeys(cfg: Config, target: string): { removed: KeyEntry[]; kept: KeyEntry[] } {
  const t = target.toLowerCase();
  const index = Number(t);
  const removed: KeyEntry[] = [];
  const kept: KeyEntry[] = [];

  cfg.keys.forEach((entry, i) => {
    const match =
      (Number.isInteger(index) && index >= 1 && index - 1 === i) ||
      entry.id.toLowerCase().startsWith(t) ||
      (entry.label ?? "").toLowerCase() === t;
    if (match) removed.push(entry);
    else kept.push(entry);
  });

  return { removed, kept };
}
