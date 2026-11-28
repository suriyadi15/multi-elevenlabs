import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export const DEFAULT_BASE_URL = "https://api.elevenlabs.io";
export const DEFAULT_HOST = "127.0.0.1";
export const DEFAULT_PORT = 8787;
export const DEFAULT_COOLDOWN_MS = 30_000;
export const DEFAULT_QUOTA_COOLDOWN_MS = 3_600_000;
export const DEFAULT_MAX_COOLDOWN_MS = 15 * 60_000;
export const DEFAULT_VOICE_ID = "21m00Tcm4TlvDq8ikWAM";
export const DEFAULT_MODEL_ID = "eleven_multilingual_v2";
export const DEFAULT_OUTPUT_FORMAT = "mp3_44100_128";

export interface KeyEntry {
  key: string;
  label?: string;
}

export interface AppConfig {
  keys: KeyEntry[];
  baseUrl: string;
  host: string;
  port: number;
  proxyToken?: string;
  cooldownMs: number;
  quotaCooldownMs: number;
  maxCooldownMs: number;
  configFile?: string;
}

export interface CliOverrides {
  config?: string;
  keys?: string;
  baseUrl?: string;
  host?: string;
  port?: number;
  token?: string;
  cooldownMs?: number;
  quotaCooldownMs?: number;
}

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConfigError";
  }
}

export function candidateConfigPaths(explicit?: string): string[] {
  const paths: string[] = [];
  if (explicit) paths.push(explicit);
  if (process.env["MEL_CONFIG"]) paths.push(process.env["MEL_CONFIG"]);

  paths.push(join(process.cwd(), "multi-elevenlabs.json"));
  paths.push(join(process.cwd(), "keys.json"));

  const xdg = process.env["XDG_CONFIG_HOME"] || join(homedir(), ".config");
  paths.push(join(xdg, "multi-elevenlabs", "config.json"));
  paths.push(join(xdg, "multi-elevenlabs", "keys.json"));

  return [...new Set(paths)];
}

/** Accepts "sk_a, sk_b", "main=sk_a,backup=sk_b", newlines, and # comments. */
export function splitKeys(raw: string): KeyEntry[] {
  return raw
    .split("\n")
    .map((line) => line.replace(/#.*$/, ""))
    .join("\n")
    .split(/[\s,]+/)
    .map((part) => part.trim())
    .filter((part) => part.length > 0)
    .map((part) => {
      const eq = part.indexOf("=");
      if (eq > 0) {
        return { key: part.slice(eq + 1).trim(), label: part.slice(0, eq).trim() };
      }
      return { key: part };
    })
    .filter((entry) => entry.key.length > 0);
}

function normalizeKeys(raw: unknown): KeyEntry[] {
  if (raw == null) return [];
  if (typeof raw === "string") return splitKeys(raw);
  if (Array.isArray(raw)) return raw.flatMap((item) => normalizeKeys(item));
  if (typeof raw === "object") {
    const obj = raw as Record<string, unknown>;
    const key = obj["key"] ?? obj["apiKey"] ?? obj["value"];
    if (typeof key === "string" && key.trim().length > 0) {
      const label = obj["label"] ?? obj["name"];
      return [{ key: key.trim(), label: typeof label === "string" ? label : undefined }];
    }
  }
  return [];
}

function dedupe(entries: KeyEntry[]): KeyEntry[] {
  const seen = new Set<string>();
  const out: KeyEntry[] = [];
  for (const entry of entries) {
    if (seen.has(entry.key)) continue;
    seen.add(entry.key);
    out.push(entry);
  }
  return out;
}

function toPositiveInt(value: unknown, fallback: number): number {
  const num = typeof value === "number" ? value : Number.parseInt(String(value ?? ""), 10);
  return Number.isFinite(num) && num > 0 ? num : fallback;
}

function readConfigFile(paths: string[]): {
  file?: string;
  data: Record<string, unknown>;
} {
  for (const path of paths) {
    if (!existsSync(path)) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(path, "utf8"));
    } catch (error) {
      throw new ConfigError(`Config file is not valid JSON: ${path}\n${(error as Error).message}`);
    }
    return { file: path, data: (parsed ?? {}) as Record<string, unknown> };
  }
  return { data: {} };
}

function envStr(...names: string[]): string | undefined {
  for (const name of names) {
    const value = process.env[name];
    if (typeof value === "string" && value.trim().length > 0) return value.trim();
  }
  return undefined;
}

export function loadConfig(overrides: CliOverrides = {}): AppConfig {
  const paths = candidateConfigPaths(overrides.config);
  const { file, data } = readConfigFile(paths);

  const envKeys = envStr("MEL_KEYS", "ELEVENLABS_KEYS", "ELEVENLABS_API_KEYS");
  const fileKeys = normalizeKeys(data["keys"] ?? data["apiKeys"]);
  const flagKeys = overrides.keys ? splitKeys(overrides.keys) : [];

  const keys = dedupe([...flagKeys, ...normalizeKeys(envKeys), ...fileKeys]).map((entry, index) => ({
    key: entry.key,
    label: entry.label ?? `key-${index + 1}`,
  }));

  if (keys.length === 0) {
    throw new ConfigError(
      [
        "No API keys found.",
        "",
        "Provide them in one of these ways:",
        "  1. --keys \"label=sk_xxx,backup=sk_yyy\"",
        "  2. export MEL_KEYS=\"sk_xxx,sk_yyy\"",
        "  3. config file with { \"keys\": [{ \"key\": \"sk_xxx\", \"label\": \"main\" }] }",
        "",
        "Searched for config files:",
        ...paths.map((path) => `  - ${path}`),
      ].join("\n"),
    );
  }

  const baseUrl = String(
    overrides.baseUrl ?? envStr("MEL_BASE_URL", "ELEVENLABS_BASE_URL") ?? data["baseUrl"] ?? DEFAULT_BASE_URL,
  ).replace(/\/+$/, "");

  const host = String(overrides.host ?? envStr("MEL_HOST") ?? data["host"] ?? DEFAULT_HOST);
  const port = toPositiveInt(overrides.port ?? envStr("MEL_PORT") ?? data["port"], DEFAULT_PORT);
  const proxyToken = overrides.token ?? envStr("MEL_TOKEN", "MEL_PROXY_TOKEN") ??
    (typeof data["proxyToken"] === "string" ? (data["proxyToken"] as string) : undefined);

  const cooldownMs = toPositiveInt(
    overrides.cooldownMs ?? data["cooldownMs"],
    DEFAULT_COOLDOWN_MS,
  );
  const quotaCooldownMs = toPositiveInt(
    overrides.quotaCooldownMs ?? data["quotaCooldownMs"],
    DEFAULT_QUOTA_COOLDOWN_MS,
  );
  const maxCooldownMs = toPositiveInt(data["maxCooldownMs"], Math.max(DEFAULT_MAX_COOLDOWN_MS, cooldownMs));

  return {
    keys,
    baseUrl,
    host,
    port,
    proxyToken: proxyToken && proxyToken.length > 0 ? proxyToken : undefined,
    cooldownMs,
    quotaCooldownMs,
    maxCooldownMs,
    configFile: file,
  };
}

/** ASCII-only mask, safe to use in HTTP header values. */
export function maskKeyAscii(key: string): string {
  if (key.length <= 10) return "***";
  return `${key.slice(0, 6)}***${key.slice(-4)}`;
}

export function maskKey(key: string): string {
  if (key.length <= 10) return `${key.slice(0, 3)}…`;
  return `${key.slice(0, 6)}…${key.slice(-4)}`;
}
