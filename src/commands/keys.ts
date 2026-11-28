import { unlinkSync } from "node:fs";
import {
  configPath,
  dedupeKeys,
  maskKey,
  makeEntry,
  readConfig,
  removeKeys,
  resolveConfig,
  statePath,
  writeConfig,
  type KeyEntry,
} from "../config";
import { createPool } from "../runtime";
import { c, fail, flag, hasFlag, humanDuration, info, parseArgs, printJson, table } from "../util";

const HELP = `Usage: mel keys <command>

  add <key...>        Register one or more keys (or pipe with --stdin)
  list                Show all keys with live status
  remove <id|#>       Remove a key by id prefix, index, or label (or "all")
  test                Verify each key against the API
  reset               Clear cooldowns and re-enable disabled keys
  path                Print the config file location

Options:
  --label <name>      Label for a single added key
  --stdin             Read keys from stdin (whitespace/comma separated)
  --json              Machine-readable output`;

async function readStdin(): Promise<string> {
  const chunks: Uint8Array[] = [];
  for await (const chunk of Bun.stdin.stream()) chunks.push(chunk as Uint8Array);
  return Buffer.concat(chunks).toString("utf8");
}

export async function keysCommand(argv: string[]): Promise<void> {
  const args = parseArgs(argv, ["stdin", "json", "help"]);
  const sub = args.positionals[0];
  const jsonOut = hasFlag(args, "json");

  if (!sub || hasFlag(args, "help", "h")) {
    console.log(HELP);
    return;
  }

  if (sub === "path") {
    console.log(configPath());
    return;
  }

  if (sub === "add") {
    const cfg = readConfig();
    const label = flag(args, "label", "l");
    let raw = args.positionals.slice(1).join(" ");
    if (hasFlag(args, "stdin") || !raw) raw = raw ? `${raw} ${await readStdin()}` : await readStdin();

    const incoming: KeyEntry[] = raw
      .split(/[\s,;]+/)
      .map((s) => s.trim().replace(/^["']|["']$/g, ""))
      .filter(Boolean)
      .map((k) => makeEntry(k, args.positionals.length === 2 && label ? label : undefined));

    if (incoming.length === 0) fail("No key provided.");

    const short = incoming.filter((e) => e.key.length < 16);
    if (short.length) fail(`Suspicious key(s) shorter than 16 chars: ${short.map((e) => maskKey(e.key)).join(", ")}`);

    const before = cfg.keys.length;
    cfg.keys = dedupeKeys([...cfg.keys, ...incoming]);
    writeConfig(cfg);
    const added = cfg.keys.length - before;

    if (jsonOut) printJson({ added, total: cfg.keys.length, keys: cfg.keys.map((k) => ({ id: k.id, label: k.label ?? null })) });
    else {
      console.log(`${c.green("✔")} ${added} key(s) added · ${cfg.keys.length} total`);
      for (const entry of cfg.keys) console.log(`  ${c.cyan(entry.id)}  ${maskKey(entry.key)}  ${c.gray(entry.label ?? "")}`);
      info(c.dim(`config: ${configPath()}`));
    }
    return;
  }

  if (sub === "list") {
    const cfg = resolveConfig();
    if (cfg.keys.length === 0) {
      console.log(c.dim("No keys yet. Add one with: mel keys add sk_xxxxxxxx"));
      return;
    }
    const pool = createPool(cfg);
    const snapshot = pool.snapshot();
    const rows = snapshot.map((s) => [
      s.id,
      s.label ?? "-",
      s.status === "active" ? c.green(s.status) : s.status === "cooldown" ? c.yellow(s.status) : c.red(s.status),
      s.cooldownRemainingMs > 0 ? humanDuration(s.cooldownRemainingMs) : "-",
      s.requests,
      s.failures,
      s.quota ? `${s.quota.used}/${s.quota.limit}` : "-",
    ]);
    if (jsonOut) {
      printJson({ strategy: cfg.strategy, keys: snapshot });
      return;
    }
    table(["ID", "LABEL", "STATUS", "COOLDOWN", "REQS", "FAILS", "QUOTA"], rows);
    console.log(c.dim(`\n${cfg.keys.length} key(s) · strategy ${cfg.strategy} · ${configPath()}`));
    return;
  }

  if (sub === "remove" || sub === "rm") {
    const target = args.positionals[1];
    if (!target) fail("Which key? mel keys remove <id|index|label|all>");
    const cfg = readConfig();

    if (target.toLowerCase() === "all") {
      const count = cfg.keys.length;
      cfg.keys = [];
      writeConfig(cfg);
      console.log(`${c.green("✔")} removed ${count} key(s)`);
      return;
    }

    const { removed, kept } = removeKeys(cfg, target);
    if (removed.length === 0) fail(`No key matches "${target}".`);
    cfg.keys = kept;
    writeConfig(cfg);
    console.log(`${c.green("✔")} removed ${removed.length} key(s): ${removed.map((k) => k.id).join(", ")}`);
    return;
  }

  if (sub === "reset") {
    try {
      unlinkSync(statePath());
    } catch {
      /* no state file */
    }
    const cfg = resolveConfig();
    createPool(cfg, false).reset();
    console.log(`${c.green("✔")} cooldowns cleared, all keys re-enabled`);
    return;
  }

  if (sub === "test") {
    const cfg = resolveConfig();
    if (cfg.keys.length === 0) fail("No keys configured.");
    const base = cfg.baseUrl.replace(/\/+$/, "");

    const results = await Promise.all(
      cfg.keys.map(async (entry) => {
        const started = performance.now();
        try {
          const res = await fetch(`${base}/v1/user/subscription`, {
            headers: { "xi-api-key": entry.key },
            signal: AbortSignal.timeout(20_000),
          });
          const text = await res.text();
          return {
            id: entry.id,
            label: entry.label ?? "-",
            ok: res.ok,
            status: res.status,
            ms: Math.round(performance.now() - started),
            detail: res.ok ? "ok" : text.slice(0, 120),
          };
        } catch (err) {
          return {
            id: entry.id,
            label: entry.label ?? "-",
            ok: false,
            status: 0,
            ms: Math.round(performance.now() - started),
            detail: (err as Error).message,
          };
        }
      }),
    );

    if (jsonOut) {
      printJson(results);
      return;
    }
    table(
      ["ID", "LABEL", "RESULT", "STATUS", "LATENCY"],
      results.map((r) => [
        r.id,
        r.label,
        r.ok ? c.green("valid") : c.red("failed"),
        String(r.status),
        `${r.ms}ms`,
      ]),
    );
    for (const r of results.filter((x) => !x.ok)) info(c.red(`  ${r.id}: ${r.detail}`));
    return;
  }

  fail(`Unknown keys command: ${sub}\n\n${HELP}`);
}
