import { resolveConfig, type Strategy } from "../config";
import { callWithRotation, NoKeyAvailableError } from "../rotate";
import { createPool, requireKeys } from "../runtime";
import { c, fail, flag, hasFlag, parseArgs, printJson, table } from "../util";

interface Voice {
  voice_id: string;
  name: string;
  category?: string;
  labels?: Record<string, string>;
  description?: string;
}

export async function voicesCommand(argv: string[]): Promise<void> {
  const args = parseArgs(argv, ["json", "help"]);
  const jsonOut = hasFlag(args, "json");

  if (hasFlag(args, "help", "h")) {
    console.log(`Usage: mel voices [options]

      --search <q>     Filter by name/description
      --json           Raw JSON output
      --limit <n>      Page size (default 100)`);
    return;
  }

  const cfg = resolveConfig({
    baseUrl: flag(args, "base-url"),
    strategy: flag(args, "strategy") as Strategy | undefined,
  });
  requireKeys(cfg);

  const search = flag(args, "search", "s");
  const limit = flag(args, "limit", "l") ?? "100";
  const query = new URLSearchParams({ page_size: limit });
  if (search) query.set("search", search);

  const pool = createPool(cfg);
  const base = cfg.baseUrl.replace(/\/+$/, "");

  let result: { response: Response; keyId: string; attempts: number };
  try {
    result = await callWithRotation(pool, base, `/v2/voices?${query}`, { method: "GET" }, { timeoutMs: 30_000 });
    if (!result.response.ok && result.response.status === 404) {
      result = await callWithRotation(pool, base, `/v1/voices`, { method: "GET" }, { timeoutMs: 30_000 });
    }
  } catch (err) {
    if (err instanceof NoKeyAvailableError) fail(err.message);
    throw err;
  }

  const { response } = result;
  const raw = await response.text();
  if (!response.ok) fail(`ElevenLabs ${response.status}: ${raw.slice(0, 500)}`);

  const parsed = JSON.parse(raw) as { voices?: Voice[] };
  const voices = parsed.voices ?? [];

  if (jsonOut) {
    printJson(voices);
    return;
  }

  if (voices.length === 0) {
    console.log(c.dim("No voices found."));
    return;
  }

  table(
    ["VOICE ID", "NAME", "CATEGORY", "LABELS"],
    voices.map((v) => [
      v.voice_id,
      v.name,
      v.category ?? "-",
      Object.entries(v.labels ?? {})
        .map(([k, val]) => `${k}:${val}`)
        .slice(0, 3)
        .join(" ") || "-",
    ]),
  );
  console.log(c.dim(`\n${voices.length} voice(s) · key ${result.keyId}`));
}
