import { readFileSync } from "node:fs";
import { resolveConfig, type Strategy } from "../config";
import { callWithRotation, NoKeyAvailableError } from "../rotate";
import { createPool, requireKeys } from "../runtime";
import { c, fail, flag, hasFlag, info, parseArgs } from "../util";

const HELP = `Usage: mel api <METHOD> <path> [options]

  Any ElevenLabs endpoint, proxied through the key pool.

Examples
  mel api GET /v1/models
  mel api GET /v1/voices
  mel api POST /v1/text-to-speech/<voice_id> --data @body.json -o out.mp3
  mel api GET /v1/user/subscription

Options
  --data, -d <json|@file>   Request body (inline JSON or @path)
  --out, -o <file>          Write binary response to file ("-" for stdout)
  --header, -H <k: v>       Extra request header (repeatable: --header "a: b")
  --strategy <s>            round-robin | least-used
  --base-url <url>          Upstream base URL
  --no-state                Do not persist key cooldowns
  --json                    Force JSON pretty-printing`;

export async function apiCommand(argv: string[]): Promise<void> {
  const args = parseArgs(argv, ["json", "help", "no-state"]);

  if (hasFlag(args, "help", "h")) {
    console.log(HELP);
    return;
  }

  const positionals = args.positionals;
  let method = "GET";
  let path = "";

  if (positionals.length >= 2) {
    method = positionals[0].toUpperCase();
    path = positionals[1];
  } else if (positionals.length === 1) {
    path = positionals[0];
  }

  if (!path) {
    fail("Path required.\n\n" + HELP);
  }
  if (!path.startsWith("/")) path = `/${path}`;

  const cfg = resolveConfig({
    baseUrl: flag(args, "base-url"),
    strategy: flag(args, "strategy") as Strategy | undefined,
  });
  requireKeys(cfg);

  const rawData = flag(args, "data", "d");
  let body: Bun.BodyInit | undefined;
  if (rawData !== undefined) {
    if (rawData.startsWith("@")) {
      try {
        body = readFileSync(rawData.slice(1));
      } catch (err) {
        fail(`Cannot read ${rawData.slice(1)}: ${(err as Error).message}`);
      }
    } else {
      body = rawData;
    }
  }

  const headers: Record<string, string> = { accept: "application/json" };
  if (body !== undefined) {
    const looksJson = typeof body === "string" && /^\s*[[{]/.test(body);
    if (looksJson) headers["content-type"] = "application/json";
  }

  const pool = createPool(cfg, !hasFlag(args, "no-state"));
  const base = cfg.baseUrl.replace(/\/+$/, "");

  let result: { response: Response; keyId: string; attempts: number };
  try {
    result = await callWithRotation(
      pool,
      base,
      path,
      { method, headers, body },
      { timeoutMs: cfg.timeoutMs },
    );
  } catch (err) {
    if (err instanceof NoKeyAvailableError) fail(err.message);
    throw err;
  }

  const { response } = result;
  const out = flag(args, "out", "o");

  if (!response.ok) {
    const detail = (await response.text()).slice(0, 500);
    fail(`${method} ${path} → ${response.status}: ${detail} (key ${result.keyId})`);
  }

  const contentType = response.headers.get("content-type") ?? "";
  const isJson = contentType.includes("json");

  if (out) {
    if (out === "-") {
      await Bun.write(Bun.stdout, response);
      return;
    }
    const written = await Bun.write(out, response);
    info(`${c.green("✔")} ${out} ${c.gray(`(${written} bytes, key ${result.keyId})`)}`);
    return;
  }

  if (isJson) {
    const text = await response.text();
    try {
      console.log(JSON.stringify(JSON.parse(text), null, 2));
    } catch {
      console.log(text);
    }
    return;
  }

  if (process.stdout.isTTY) {
    const size = response.headers.get("content-length") ?? "?";
    fail(
      `Binary response (${contentType || "unknown"}, ${size} bytes). Use --out <file> to save it.`,
    );
  }
  await Bun.write(Bun.stdout, response);
}
