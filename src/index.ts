#!/usr/bin/env bun
import {
  DEFAULT_MODEL_ID,
  DEFAULT_OUTPUT_FORMAT,
  DEFAULT_VOICE_ID,
  ConfigError,
  loadConfig,
  type AppConfig,
  type CliOverrides,
} from "./config.ts";
import { KeyPool, PoolExhaustedError } from "./keypool.ts";
import { startProxy, printProxyBanner } from "./proxy.ts";
import { synthesize } from "./tts.ts";
import { checkKeys, printKeys } from "./keys.ts";
import { requestWithRotation } from "./api.ts";
import { VERSION } from "./version.ts";

const HELP = `multi-elevenlabs ${VERSION} — ElevenLabs key pool: proxy + CLI

USAGE
  mel serve [options]                 Start local HTTP proxy with key rotation
  mel tts <text|-> [options]          Synthesize speech (rotation built in)
  mel keys [options]                  Show key pool status
  mel check [options]                 Validate keys and print quota usage
  mel api <path> [options]            Call any ElevenLabs endpoint through the pool
  mel help | mel --version

GLOBAL OPTIONS
  --keys <list>        label=sk_xxx,label2=sk_yyy  (or MEL_KEYS env)
  --config <path>      Config file (default: ./multi-elevenlabs.json, ./keys.json,
                       ~/.config/multi-elevenlabs/config.json)
  --base-url <url>     Upstream base URL (default: https://api.elevenlabs.io)

SERVE OPTIONS
  --host <addr>        Bind address (default: 127.0.0.1)
  --port <n>           Port (default: 8787)
  --token <secret>     Require Authorization: Bearer <secret> on proxy requests
  --quiet              Disable request logging

TTS OPTIONS
  -o, --out <file>     Output file ("-" = stdout, default)
  --voice <id>         Voice ID (default: ${DEFAULT_VOICE_ID})
  --model <id>         Model ID (default: ${DEFAULT_MODEL_ID})
  --format <fmt>       output_format (default: ${DEFAULT_OUTPUT_FORMAT})
  --stream             Use the /stream endpoint
  --stability <n>      0..1
  --similarity <n>     0..1
  --style <n>          0..1
  --speed <n>          0.7..1.2

API OPTIONS
  -X, --method <verb>  HTTP method (default: GET)
  -d, --data <json>    Request body
  -H, --header <k:v>   Extra header (repeatable via --header)

EXAMPLES
  export MEL_KEYS="main=sk_aaa,backup=sk_bbb"
  mel serve --port 8787
  mel tts "Halo dari mecabot" -o halo.mp3
  mel tts - < script.txt | ffplay -
  mel api /v1/voices
  mel api /v1/models --method GET
`;

interface ParsedArgs {
  positional: string[];
  flags: Record<string, string | boolean>;
  headers: string[];
}

function parseArgs(argv: string[]): ParsedArgs {
  const positional: string[] = [];
  const flags: Record<string, string | boolean> = {};
  const headers: string[] = [];

  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]!;

    if (token === "--") {
      positional.push(...argv.slice(i + 1));
      break;
    }

    if (token.startsWith("--")) {
      const eq = token.indexOf("=");
      if (eq > -1) {
        flags[token.slice(2, eq)] = token.slice(eq + 1);
        continue;
      }
      const name = token.slice(2);
      const next = argv[i + 1];
      if (next !== undefined && (!next.startsWith("-") || next === "-")) {
        if (name === "header") headers.push(next);
        else flags[name] = next;
        i++;
      } else {
        flags[name] = true;
      }
      continue;
    }

    if (token.startsWith("-") && token.length > 1) {
      const name = token.slice(1);
      const next = argv[i + 1];
      if (next !== undefined && (!next.startsWith("-") || next === "-")) {
        if (name === "H") headers.push(next);
        else flags[name] = next;
        i++;
      } else {
        flags[name] = true;
      }
      continue;
    }

    positional.push(token);
  }

  return { positional, flags, headers };
}

function str(flags: Record<string, string | boolean>, ...names: string[]): string | undefined {
  for (const name of names) {
    const value = flags[name];
    if (typeof value === "string") return value;
  }
  return undefined;
}

function num(flags: Record<string, string | boolean>, ...names: string[]): number | undefined {
  const raw = str(flags, ...names);
  if (raw === undefined) return undefined;
  const value = Number(raw);
  return Number.isFinite(value) ? value : undefined;
}

function bool(flags: Record<string, string | boolean>, ...names: string[]): boolean {
  return names.some((name) => flags[name] === true || flags[name] === "true");
}

function overrides(flags: Record<string, string | boolean>): CliOverrides {
  return {
    config: str(flags, "config"),
    keys: str(flags, "keys"),
    baseUrl: str(flags, "base-url", "baseUrl"),
    host: str(flags, "host"),
    port: num(flags, "port", "p"),
    token: str(flags, "token"),
    cooldownMs: num(flags, "cooldown"),
    quotaCooldownMs: num(flags, "quota-cooldown"),
  };
}

function makePool(config: AppConfig): KeyPool {
  return new KeyPool(config.keys, {
    cooldownMs: config.cooldownMs,
    quotaCooldownMs: config.quotaCooldownMs,
    maxCooldownMs: config.maxCooldownMs,
  });
}

async function readStdin(): Promise<string> {
  const chunks: Uint8Array[] = [];
  for await (const chunk of Bun.stdin.stream()) chunks.push(chunk);
  return Buffer.concat(chunks).toString("utf8").trim();
}

async function commandServe(flags: Record<string, string | boolean>): Promise<number> {
  const config = loadConfig(overrides(flags));
  const pool = makePool(config);
  const server = startProxy(config, pool, { quiet: bool(flags, "quiet") });

  printProxyBanner(config, pool);
  console.log(`  listening on http://${config.host}:${server.port}`);

  const shutdown = () => {
    console.log("\nstopping proxy…");
    server.stop(true);
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);

  await new Promise(() => {});
  return 0;
}

async function commandTts(
  positional: string[],
  flags: Record<string, string | boolean>,
): Promise<number> {
  const config = loadConfig(overrides(flags));
  const pool = makePool(config);

  const raw = positional.slice(1).join(" ").trim();
  const text = raw === "-" || raw.length === 0 ? await readStdin() : raw;

  if (text.length === 0) {
    console.error("✖ no text provided. Try: mel tts \"hello world\" -o out.mp3");
    return 2;
  }

  const stability = num(flags, "stability");
  const similarity = num(flags, "similarity", "similarity-boost");
  const style = num(flags, "style");
  const speed = num(flags, "speed");

  return synthesize({
    text,
    voiceId: str(flags, "voice") ?? DEFAULT_VOICE_ID,
    modelId: str(flags, "model") ?? DEFAULT_MODEL_ID,
    outputFormat: str(flags, "format") ?? DEFAULT_OUTPUT_FORMAT,
    out: str(flags, "out", "o"),
    stream: bool(flags, "stream"),
    baseUrl: config.baseUrl,
    pool,
    quiet: bool(flags, "quiet"),
    ...(stability !== undefined ? { stability } : {}),
    ...(similarity !== undefined ? { similarityBoost: similarity } : {}),
    ...(style !== undefined ? { style } : {}),
    ...(speed !== undefined ? { speed } : {}),
  });
}

async function commandApi(
  positional: string[],
  flags: Record<string, string | boolean>,
  headers: string[],
): Promise<number> {
  const config = loadConfig(overrides(flags));
  const pool = makePool(config);

  const path = positional[1];
  if (!path) {
    console.error("✖ missing path. Example: mel api /v1/voices");
    return 2;
  }

  const method = (str(flags, "method", "X") ?? "GET").toUpperCase();
  const data = str(flags, "data", "d");
  const requestHeaders = new Headers();
  for (const raw of headers) {
    const separator = raw.indexOf(":");
    if (separator > 0) {
      requestHeaders.set(raw.slice(0, separator).trim(), raw.slice(separator + 1).trim());
    }
  }
  if (data && !requestHeaders.has("content-type")) {
    requestHeaders.set("content-type", "application/json");
  }

  const { response, key, attempts } = await requestWithRotation(
    pool,
    config.baseUrl,
    path.startsWith("/") ? path : `/${path}`,
    { method, headers: requestHeaders, body: method === "GET" || method === "HEAD" ? undefined : data },
  );

  const contentType = response.headers.get("content-type") ?? "application/octet-stream";
  console.error(`# ${method} ${path} → ${response.status} (key=${key.label}, attempts=${attempts})`);

  if (contentType.includes("application/json") || contentType.includes("text/")) {
    console.log(await response.text());
  } else {
    const bytes = await response.arrayBuffer();
    process.stdout.write(new Uint8Array(bytes));
  }
  return response.ok ? 0 : 1;
}

async function main(): Promise<number> {
  const argv = Bun.argv.slice(2);
  const { positional, flags, headers } = parseArgs(argv);
  const command = positional[0] ?? (bool(flags, "help", "h") ? "help" : "help");

  if (bool(flags, "version", "v") || command === "version") {
    console.log(VERSION);
    return 0;
  }

  switch (command) {
    case "serve":
    case "proxy":
      return commandServe(flags);
    case "tts":
    case "speak":
      return commandTts(positional, flags);
    case "keys":
    case "status": {
      const config = loadConfig(overrides(flags));
      printKeys(makePool(config));
      return 0;
    }
    case "check":
    case "doctor": {
      const config = loadConfig(overrides(flags));
      return checkKeys(config, makePool(config));
    }
    case "api":
      return commandApi(positional, flags, headers);
    case "help":
      console.log(HELP);
      return 0;
    default:
      console.error(`unknown command: ${command}\n`);
      console.log(HELP);
      return 2;
  }
}

main()
  .then((code) => {
    if (code !== 0) process.exitCode = code;
  })
  .catch((error) => {
    if (error instanceof ConfigError) {
      console.error(`✖ ${error.message}`);
    } else if (error instanceof PoolExhaustedError) {
      console.error(`✖ ${error.message}`);
    } else {
      console.error(`✖ ${(error as Error).stack ?? (error as Error).message}`);
    }
    process.exitCode = 1;
  });
