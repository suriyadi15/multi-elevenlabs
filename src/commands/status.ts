import { resolveConfig } from "../config";
import { createPool } from "../runtime";
import { c, fail, hasFlag, parseArgs, printJson, table } from "../util";

interface Subscription {
  tier?: string;
  character_count?: number;
  character_limit?: number;
  next_character_count_reset_unix?: number;
  status?: string;
}

function fmtDate(unix?: number): string {
  if (!unix) return "-";
  return new Date(unix * 1000).toISOString().slice(0, 10);
}

export async function statusCommand(argv: string[]): Promise<void> {
  const args = parseArgs(argv, ["json", "help"]);
  const jsonOut = hasFlag(args, "json");

  if (hasFlag(args, "help", "h")) {
    console.log(`Usage: mel status [options]

  Fetches quota + tier for every configured key.

      --json     Raw JSON output`);
    return;
  }

  const cfg = resolveConfig();
  if (cfg.keys.length === 0) fail("No keys configured. Run: mel keys add sk_xxxxxxxx");

  const base = cfg.baseUrl.replace(/\/+$/, "");
  const pool = createPool(cfg);

  const rows = await Promise.all(
    cfg.keys.map(async (entry) => {
      try {
        const res = await fetch(`${base}/v1/user/subscription`, {
          headers: { "xi-api-key": entry.key },
          signal: AbortSignal.timeout(20_000),
        });
        if (!res.ok) {
          const detail = (await res.text()).slice(0, 120);
          return {
            id: entry.id,
            label: entry.label ?? null,
            ok: false,
            error: `HTTP ${res.status}: ${detail}`,
            tier: null as string | null,
            used: 0,
            limit: 0,
            reset: null as number | null,
          };
        }
        const sub = (await res.json()) as Subscription;
        const used = sub.character_count ?? 0;
        const limit = sub.character_limit ?? 0;
        if (limit > 0) pool.setQuota(entry.id, used, limit, sub.tier ?? "?");
        return {
          id: entry.id,
          label: entry.label ?? null,
          ok: true,
          error: null as string | null,
          tier: sub.tier ?? "?",
          used,
          limit,
          reset: sub.next_character_count_reset_unix ?? null,
        };
      } catch (err) {
        return {
          id: entry.id,
          label: entry.label ?? null,
          ok: false,
          error: (err as Error).message,
          tier: null,
          used: 0,
          limit: 0,
          reset: null,
        };
      }
    }),
  );

  if (jsonOut) {
    printJson(rows);
    return;
  }

  table(
    ["ID", "LABEL", "TIER", "USED", "LIMIT", "LEFT", "RESET"],
    rows.map((r) => {
      if (!r.ok) return [r.id, r.label ?? "-", c.red("error"), "-", "-", "-", "-"];
      const pct = r.limit > 0 ? Math.round((r.used / r.limit) * 100) : 0;
      const left = Math.max(0, r.limit - r.used);
      const colored = pct >= 90 ? c.red(`${pct}%`) : pct >= 70 ? c.yellow(`${pct}%`) : c.green(`${pct}%`);
      return [
        r.id,
        r.label ?? "-",
        r.tier ?? "-",
        `${r.used} (${colored})`,
        r.limit,
        left,
        fmtDate(r.reset ?? undefined),
      ];
    }),
  );

  const failed = rows.filter((r) => !r.ok);
  for (const r of failed) console.error(`${c.red("✖")} ${r.id}: ${r.error}`);
  if (failed.length === rows.length) process.exit(1);
}
