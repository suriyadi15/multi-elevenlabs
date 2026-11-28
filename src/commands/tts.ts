import { DEFAULT_VOICE, resolveConfig, type Strategy } from "../config";
import { callWithRotation, NoKeyAvailableError } from "../rotate";
import { createPool, requireKeys } from "../runtime";
import { c, fail, flag, hasFlag, info, parseArgs, printJson } from "../util";

function extensionFor(format: string): string {
  if (format.startsWith("mp3")) return "mp3";
  if (format.startsWith("pcm")) return "pcm";
  if (format.startsWith("ulaw")) return "ulaw";
  if (format.startsWith("opus")) return "opus";
  return "audio";
}

async function readStdin(): Promise<string> {
  const chunks: Uint8Array[] = [];
  for await (const chunk of Bun.stdin.stream()) chunks.push(chunk as Uint8Array);
  return Buffer.concat(chunks).toString("utf8").trim();
}

export async function ttsCommand(argv: string[]): Promise<void> {
  const args = parseArgs(argv, ["stream", "json", "help", "no-state"]);
  const jsonOut = hasFlag(args, "json");

  if (hasFlag(args, "help", "h")) {
    console.log(`Usage: mel tts <text|-> [options]

  -v, --voice <id>        Voice ID (default ${DEFAULT_VOICE})
  -m, --model <id>        Model ID (default eleven_multilingual_v2)
  -f, --format <fmt>      Output format (default mp3_44100_128)
  -o, --output <file>     Output path, "-" for stdout (default speech.mp3)
      --stream            Use the streaming endpoint (lower latency)
      --voice-settings <json>  e.g. '{"stability":0.4,"similarity_boost":0.8}'
      --json              Print result metadata as JSON
      --no-state          Do not persist key cooldowns

  Pipe text:  echo "halo dunia" | mel tts - -o hello.mp3`);
    return;
  }

  const cfg = resolveConfig({
    baseUrl: flag(args, "base-url"),
    strategy: flag(args, "strategy") as Strategy | undefined,
  });
  requireKeys(cfg);

  let text = args.positionals.join(" ").trim();
  if (!text || text === "-") text = await readStdin();
  if (!text) fail('No text. Usage: mel tts "Halo dunia" -o hello.mp3');

  const voice = flag(args, "voice", "v") || DEFAULT_VOICE;
  const model = flag(args, "model", "m") || "eleven_multilingual_v2";
  const format = flag(args, "format", "f") || "mp3_44100_128";
  const stream = hasFlag(args, "stream");
  const output = flag(args, "output", "o") || `speech.${extensionFor(format)}`;

  let voiceSettings: unknown;
  const rawSettings = flag(args, "voice-settings");
  if (rawSettings) {
    try {
      voiceSettings = JSON.parse(rawSettings);
    } catch {
      fail("--voice-settings must be valid JSON");
    }
  }

  const payload: Record<string, unknown> = { text, model_id: model };
  if (voiceSettings) payload.voice_settings = voiceSettings;

  const path = `/v1/text-to-speech/${encodeURIComponent(voice)}${stream ? "/stream" : ""}?output_format=${encodeURIComponent(format)}`;
  const pool = createPool(cfg, !hasFlag(args, "no-state"));

  if (!jsonOut) info(`${c.gray("→")} ${text.length} chars · ${model} · ${voice}`);
  const started = performance.now();

  let result: { response: Response; keyId: string; attempts: number };
  try {
    result = await callWithRotation(
      pool,
      cfg.baseUrl.replace(/\/+$/, ""),
      path,
      {
        method: "POST",
        headers: { "content-type": "application/json", accept: "audio/*" },
        body: JSON.stringify(payload),
      },
      { timeoutMs: cfg.timeoutMs },
    );
  } catch (err) {
    if (err instanceof NoKeyAvailableError) fail(err.message);
    throw err;
  }

  const { response } = result;
  if (!response.ok) {
    const detail = await response.text();
    fail(`ElevenLabs ${response.status}: ${detail.slice(0, 500)}`);
  }

  const bytes = Number(response.headers.get("content-length") ?? 0);
  const elapsed = Math.round(performance.now() - started);

  if (output === "-") {
    await Bun.write(Bun.stdout, response);
  } else {
    const written = await Bun.write(output, response);
    if (jsonOut) {
      printJson({
        ok: true,
        file: output,
        bytes: written,
        ms: elapsed,
        voice,
        model,
        format,
        key: result.keyId,
        attempts: result.attempts,
      });
    } else {
      console.log(
        `${c.green("✔")} ${c.bold(output)} ${c.gray(`(${written} bytes, ${elapsed}ms, key ${result.keyId}${result.attempts > 1 ? `, ${result.attempts} attempts` : ""})`)}`,
      );
    }
    return;
  }

  if (jsonOut) {
    printJson({
      ok: true,
      file: "-",
      bytes,
      ms: elapsed,
      voice,
      model,
      format,
      key: result.keyId,
      attempts: result.attempts,
    });
  }
}
