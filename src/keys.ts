import type { AppConfig } from "./config.ts";
import type { KeyPool } from "./keypool.ts";

const RESET = "\x1b[0m";
const COLORS: Record<string, string> = {
  active: "\x1b[32m",
  cooldown: "\x1b[33m",
  disabled: "\x1b[31m",
};

function statusCell(status: string, tty: boolean): string {
  const padded = status.padEnd(8);
  return tty ? `${COLORS[status] ?? ""}${padded}${RESET}` : padded;
}

function humanMs(ms: number): string {
  if (ms <= 0) return "-";
  const seconds = Math.ceil(ms / 1000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.ceil(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  return `${(minutes / 60).toFixed(1)}h`;
}

export function printKeys(pool: KeyPool): void {
  const tty = Boolean(process.stdout.isTTY);
  const stats = pool.stats();

  const header = ["LABEL", "KEY", "STATUS", "COOLDOWN", "REQ", "ERR", "NOTE"];
  const rows = stats.map((entry) => [
    entry.label,
    entry.masked,
    statusCell(entry.status, tty),
    humanMs(entry.cooldownRemainingMs),
    String(entry.requests),
    String(entry.errors),
    entry.reason ?? "",
  ]);

  const widths = header.map((cell, index) =>
    Math.max(cell.length, ...rows.map((row) => (row[index] ?? "").length), 4),
  );

  const format = (cells: string[]) =>
    cells.map((cell, index) => cell.padEnd(widths[index]!)).join("  ").trimEnd();

  console.log(format(header));
  console.log(widths.map((width) => "-".repeat(width)).join("  "));
  for (const row of rows) console.log(format(row));
  console.log(`\n${pool.available}/${pool.size} key tersedia`);
}

interface Subscription {
  tier?: string;
  status?: string;
  character_count?: number;
  character_limit?: number;
  next_character_count_reset_unix?: number;
}

export async function checkKeys(config: AppConfig, pool: KeyPool): Promise<number> {
  const entries = pool.rawEntries();
  console.log(`Checking ${entries.length} key(s) against ${config.baseUrl}/v1/user/subscription\n`);

  let failed = 0;
  const results = await Promise.all(
    entries.map(async (entry) => {
      try {
        const response = await fetch(`${config.baseUrl}/v1/user/subscription`, {
          headers: { "xi-api-key": entry.key, accept: "application/json" },
        });
        if (!response.ok) {
          return { entry, ok: false, note: `HTTP ${response.status}` };
        }
        const data = (await response.json()) as Subscription;
        const used = data.character_count ?? 0;
        const limit = data.character_limit ?? 0;
        const pct = limit > 0 ? Math.round((used / limit) * 100) : 0;
        return {
          entry,
          ok: true,
          note: `${used.toLocaleString("en-US")}/${limit.toLocaleString("en-US")} chars (${pct}%), tier=${data.tier ?? "?"}`,
        };
      } catch (error) {
        return { entry, ok: false, note: (error as Error).message };
      }
    }),
  );

  for (const result of results) {
    const mark = result.ok ? "✔" : "✖";
    if (!result.ok) failed += 1;
    console.log(`${mark} ${result.entry.label.padEnd(12)} ${result.entry.masked}  ${result.note}`);
  }

  console.log(`\n${results.length - failed}/${results.length} key valid`);
  return failed > 0 ? 1 : 0;
}
