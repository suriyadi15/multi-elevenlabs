#!/usr/bin/env bun
import { configPath, maskKey, resolveConfig, statePath, VERSION } from "./config";
import { apiCommand } from "./commands/api";
import { keysCommand } from "./commands/keys";
import { serveCommand } from "./commands/serve";
import { statusCommand } from "./commands/status";
import { sttCommand } from "./commands/stt";
import { ttsCommand } from "./commands/tts";
import { voicesCommand } from "./commands/voices";
import { c, hasFlag, parseArgs, printJson } from "./util";

const HELP = `${c.bold("multi-elevenlabs")} ${c.gray("v" + VERSION)} — ElevenLabs multi-key proxy & CLI

${c.bold("USAGE")}
  mel <command> [options]

${c.bold("COMMANDS")}
  serve                Run the rotation proxy (point clients at it)
  tts <text|->         Text to speech, with automatic key rotation
  stt <file>           Speech to text
  voices               List available voices
  api <METHOD> <path>  Call any endpoint through the key pool
  keys <cmd>           add | list | remove | test | reset | path
  status               Quota and tier for every key
  config               Show effective configuration (keys masked)
  version              Print version
  help                 This message

${c.bold("QUICK START")}
  mel keys add sk_first_key sk_second_key
  mel serve                        # http://127.0.0.1:8790/v1/*
  mel tts "Halo dunia" -o hello.mp3

${c.bold("ENV")}
  ELEVENLABS_KEYS      Comma/space separated keys (adds to config file)
  MEL_PORT, MEL_HOST, MEL_STRATEGY, MEL_BASE_URL
  MEL_ADMIN_TOKEN, MEL_TIMEOUT_MS, MEL_CONFIG_DIR, MEL_NO_STATE

${c.bold("DOCS")}  https://github.com/suriyadi15/multi-elevenlabs`;

function inspectConfig(): void {
  const cfg = resolveConfig();
  const args = parseArgs(Bun.argv.slice(3), ["json"]);
  const payload = {
    configFile: configPath(),
    stateFile: statePath(),
    host: cfg.host,
    port: cfg.port,
    strategy: cfg.strategy,
    baseUrl: cfg.baseUrl,
    timeoutMs: cfg.timeoutMs,
    cooldownMs: cfg.cooldownMs,
    adminToken: cfg.adminToken ? "***" : null,
    keys: cfg.keys.map((k) => ({ id: k.id, label: k.label ?? null, masked: maskKey(k.key) })),
  };
  if (hasFlag(args, "json")) printJson(payload);
  else console.log(JSON.stringify(payload, null, 2));
}

async function main(): Promise<void> {
  const argv = Bun.argv.slice(2);
  const command = argv[0];
  const rest = argv.slice(1);

  switch (command) {
    case "serve":
      return serveCommand(rest);
    case "tts":
    case "say":
      return ttsCommand(rest);
    case "stt":
    case "transcribe":
      return sttCommand(rest);
    case "voices":
      return voicesCommand(rest);
    case "api":
      return apiCommand(rest);
    case "keys":
      return keysCommand(rest);
    case "status":
      return statusCommand(rest);
    case "config":
      return inspectConfig();
    case "version":
    case "-v":
      console.log(VERSION);
      return;
    case "help":
    case "-h":
    case "--help":
    case undefined:
      console.log(HELP);
      return;
    default:
      console.error(`${c.red("error")} Unknown command: ${command}`);
      console.error(c.dim("Run `mel help` to see available commands."));
      process.exit(1);
  }
}

main().catch((err) => {
  console.error(`${c.red("error")} ${(err as Error).message}`);
  if (process.env.MEL_DEBUG) console.error(err);
  process.exit(1);
});
