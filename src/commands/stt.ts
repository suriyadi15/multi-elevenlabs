import { basename } from "node:path";
import { resolveConfig, type Strategy } from "../config";
import { callWithRotation, NoKeyAvailableError } from "../rotate";
import { createPool, requireKeys } from "../runtime";
import { c, fail, flag, hasFlag, info, parseArgs, printJson } from "../util";

export async function sttCommand(argv: string[]): Promise<void> {
  const args = parseArgs(argv, ["json", "help", "no-state"]);
  const jsonOut = hasFlag(args, "json");

  if (hasFlag(args, "help", "h")) {
    console.log(`Usage: mel stt <audio-file> [options]

  -m, --model <id>     Model ID (default scribe_v1)
  -l, --lang <code>    ISO-639-1 language hint, e.g. "id", "en"
      --json           Print the raw API response as JSON
      --no-state       Do not persist key cooldowns`);
    return;
  }

  const file = args.positionals[0];
  if (!file) fail("Audio file required: mel stt ./recording.mp3");

  const handle = Bun.file(file);
  if (!(await handle.exists())) fail(`File not found: ${file}`);

  const cfg = resolveConfig({
    baseUrl: flag(args, "base-url"),
    strategy: flag(args, "strategy") as Strategy | undefined,
  });
  requireKeys(cfg);

  const model = flag(args, "model", "m") || "scribe_v1";
  const lang = flag(args, "lang", "l");

  const form = new FormData();
  form.set("file", new Blob([await handle.arrayBuffer()], { type: handle.type || "audio/mpeg" }), basename(file));
  form.set("model_id", model);
  if (lang) form.set("language_code", lang);

  const pool = createPool(cfg, !hasFlag(args, "no-state"));
  if (!jsonOut) info(`${c.gray("→")} transcribing ${basename(file)} · ${model}`);

  let result: { response: Response; keyId: string; attempts: number };
  try {
    result = await callWithRotation(
      pool,
      cfg.baseUrl.replace(/\/+$/, ""),
      "/v1/speech-to-text",
      { method: "POST", body: form },
      { timeoutMs: cfg.timeoutMs },
    );
  } catch (err) {
    if (err instanceof NoKeyAvailableError) fail(err.message);
    throw err;
  }

  const { response } = result;
  const raw = await response.text();
  if (!response.ok) fail(`ElevenLabs ${response.status}: ${raw.slice(0, 500)}`);

  let parsed: any = null;
  try {
    parsed = JSON.parse(raw);
  } catch {
    /* non-JSON */
  }

  if (jsonOut || !parsed) {
    process.stdout.write(raw.endsWith("\n") ? raw : raw + "\n");
    return;
  }

  process.stdout.write(`${parsed.text ?? ""}\n`);
  if (process.stderr.isTTY) {
    const meta = [
      parsed.language_code ? `lang ${parsed.language_code}` : null,
      parsed.audio_duration_secs ? `${parsed.audio_duration_secs}s audio` : null,
      `key ${result.keyId}`,
    ]
      .filter(Boolean)
      .join(" · ");
    info(c.gray(meta));
  }
}
