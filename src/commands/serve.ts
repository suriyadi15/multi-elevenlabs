import { resolveConfig, VERSION, type Strategy } from "../config";
import { createProxy } from "../proxy";
import { createPool, requireKeys } from "../runtime";
import { c, fail, flag, hasFlag, info, parseArgs } from "../util";

export async function serveCommand(argv: string[]): Promise<void> {
  const args = parseArgs(argv, ["verbose", "quiet", "help"]);

  if (hasFlag(args, "help", "h")) {
    console.log(`Usage: mel serve [options]

  -p, --port <n>          Listen port (default 8790, env MEL_PORT)
      --host <addr>       Bind address (default 127.0.0.1)
      --strategy <s>      round-robin | least-used
      --admin-token <t>   Protect /__keys and /__stats with a bearer token
      --base-url <url>    Upstream base URL (default https://api.elevenlabs.io)
      --timeout-ms <n>    Upstream timeout (default 300000)
      --no-state          Do not persist key cooldowns to disk
  -v, --verbose           Log every proxied request
  -q, --quiet             Banner only, no request logs`);
    return;
  }

  const portFlag = flag(args, "port", "p");
  const strategyFlag = flag(args, "strategy");
  if (strategyFlag && strategyFlag !== "round-robin" && strategyFlag !== "least-used") {
    fail(`Unknown strategy: ${strategyFlag} (use round-robin or least-used)`);
  }

  const cfg = resolveConfig({
    port: portFlag ? Number(portFlag) : undefined,
    host: flag(args, "host"),
    strategy: strategyFlag as Strategy | undefined,
    adminToken: flag(args, "admin-token"),
    baseUrl: flag(args, "base-url"),
    timeoutMs: flag(args, "timeout-ms") ? Number(flag(args, "timeout-ms")) : undefined,
  });

  if (!Number.isInteger(cfg.port) || cfg.port < 1 || cfg.port > 65535) {
    fail(`Invalid port: ${cfg.port}`);
  }

  requireKeys(cfg);

  const verbose = hasFlag(args, "verbose", "v") || Boolean(process.env.MEL_VERBOSE);
  const quiet = hasFlag(args, "quiet", "q");
  const log = (message: string) => {
    if (!quiet) info(`${c.gray("•")} ${message}`);
  };

  const pool = createPool(cfg);
  const { server } = createProxy({ cfg, pool, log, verbose });

  const displayHost = cfg.host === "0.0.0.0" || cfg.host === "::" ? "127.0.0.1" : cfg.host;
  const url = `http://${displayHost}:${server.port}`;
  const keyWord = cfg.keys.length === 1 ? "key" : "keys";

  console.log(`${c.bold("multi-elevenlabs")} ${c.gray("v" + VERSION)}`);
  console.log(`  proxy     ${c.cyan(url)}`);
  console.log(`  upstream  ${c.gray(cfg.baseUrl)}`);
  console.log(
    `  keys      ${c.green(String(cfg.keys.length))} ${keyWord} ${c.gray(`(${cfg.strategy})`)}`,
  );
  console.log(`  health    ${c.gray(url + "/health")}`);
  console.log("");
  console.log(c.dim("  Point any ElevenLabs client at the proxy:"));
  console.log(c.dim(`    baseUrl = "${url}"`) + c.dim("  +  xi-api-key: anything"));
  console.log("");
  console.log(c.dim("  Ctrl+C to stop."));

  if (cfg.host !== "127.0.0.1" && cfg.host !== "localhost" && !cfg.adminToken) {
    info(
      `${c.yellow("warning")} bound to ${cfg.host} without --admin-token; anyone on the network can use your keys.`,
    );
  }

  const shutdown = () => {
    console.log("");
    console.log(c.dim("  shutting down…"));
    server.stop();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}
