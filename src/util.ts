const useColor = Boolean(process.stdout.isTTY) && !process.env.NO_COLOR;

function wrap(open: string, close: string) {
  return (s: string | number) => (useColor ? `${open}${s}${close}` : String(s));
}

export const c = {
  bold: wrap("\x1b[1m", "\x1b[22m"),
  dim: wrap("\x1b[2m", "\x1b[22m"),
  red: wrap("\x1b[31m", "\x1b[39m"),
  green: wrap("\x1b[32m", "\x1b[39m"),
  yellow: wrap("\x1b[33m", "\x1b[39m"),
  blue: wrap("\x1b[34m", "\x1b[39m"),
  magenta: wrap("\x1b[35m", "\x1b[39m"),
  cyan: wrap("\x1b[36m", "\x1b[39m"),
  gray: wrap("\x1b[90m", "\x1b[39m"),
};

export interface Args {
  positionals: string[];
  flags: Record<string, string | boolean>;
}

/**
 * Minimal argv parser: `--flag value`, `--flag=value`, `-f value`, `--bool`.
 * Values that start with `-` are treated as flags unless written with `=`.
 */
export function parseArgs(argv: string[], booleans: string[] = []): Args {
  const positionals: string[] = [];
  const flags: Record<string, string | boolean> = {};

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--") {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    if (a.startsWith("--")) {
      const eq = a.indexOf("=");
      if (eq !== -1) {
        flags[a.slice(2, eq)] = a.slice(eq + 1);
      } else {
        const key = a.slice(2);
        if (booleans.includes(key)) flags[key] = true;
        else if (i + 1 < argv.length && !argv[i + 1].startsWith("-")) flags[key] = argv[++i];
        else flags[key] = true;
      }
    } else if (a.length > 1 && a.startsWith("-") && !/^-\d/.test(a)) {
      const key = a.slice(1);
      if (i + 1 < argv.length && !argv[i + 1].startsWith("-")) flags[key] = argv[++i];
      else flags[key] = true;
    } else {
      positionals.push(a);
    }
  }

  return { positionals, flags };
}

/** First defined flag among `names`. */
export function flag(args: Args, ...names: string[]): string | undefined {
  for (const name of names) {
    const v = args.flags[name];
    if (typeof v === "string") return v;
    if (v === true) return "";
  }
  return undefined;
}

export function hasFlag(args: Args, ...names: string[]): boolean {
  return names.some((name) => args.flags[name] !== undefined);
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function humanBytes(bytes: number): string {
  if (!Number.isFinite(bytes)) return "?";
  const units = ["B", "KB", "MB", "GB"];
  let n = bytes;
  let u = 0;
  while (n >= 1024 && u < units.length - 1) {
    n /= 1024;
    u++;
  }
  return `${n.toFixed(n >= 10 || u === 0 ? 0 : 1)} ${units[u]}`;
}

export function humanDuration(ms: number): string {
  if (!Number.isFinite(ms)) return "never";
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  const rest = s % 60;
  if (m < 60) return rest ? `${m}m ${rest}s` : `${m}m`;
  const h = Math.floor(m / 60);
  return `${h}h ${m % 60}m`;
}

export function printJson(value: unknown): void {
  process.stdout.write(JSON.stringify(value, null, 2) + "\n");
}

/** Print an aligned table (headers + rows). */
export function table(headers: string[], rows: (string | number)[][]): void {
  const widths = headers.map((h, i) =>
    Math.max(h.length, ...rows.map((r) => String(r[i] ?? "").length)),
  );
  const line = (cells: (string | number)[]) =>
    cells.map((cell, i) => String(cell ?? "").padEnd(widths[i])).join("  ").trimEnd();

  console.log(c.dim(line(headers)));
  for (const row of rows) console.log(line(row));
}

export function fail(message: string, code = 1): never {
  console.error(`${c.red("error")} ${message}`);
  process.exit(code);
}

export function info(message: string): void {
  console.error(message);
}
