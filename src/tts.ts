import type { KeyPool } from "./keypool.ts";
import { requestWithRotation } from "./api.ts";

export interface TtsOptions {
  text: string;
  voiceId: string;
  modelId: string;
  outputFormat: string;
  out?: string;
  stream: boolean;
  stability?: number;
  similarityBoost?: number;
  style?: number;
  speed?: number;
  baseUrl: string;
  pool: KeyPool;
  quiet?: boolean;
}

function buildPayload(options: TtsOptions): Record<string, unknown> {
  const voiceSettings: Record<string, number> = {};
  if (options.stability !== undefined) voiceSettings["stability"] = options.stability;
  if (options.similarityBoost !== undefined) voiceSettings["similarity_boost"] = options.similarityBoost;
  if (options.style !== undefined) voiceSettings["style"] = options.style;
  if (options.speed !== undefined) voiceSettings["speed"] = options.speed;

  const payload: Record<string, unknown> = {
    text: options.text,
    model_id: options.modelId,
  };
  if (Object.keys(voiceSettings).length > 0) payload["voice_settings"] = voiceSettings;
  return payload;
}

async function writeStdout(body: ReadableStream<Uint8Array> | null): Promise<number> {
  if (!body) return 0;
  let bytes = 0;
  const reader = body.getReader();
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) {
      bytes += value.byteLength;
      process.stdout.write(value);
    }
  }
  return bytes;
}

export async function synthesize(options: TtsOptions): Promise<number> {
  const suffix = options.stream ? "/stream" : "";
  const path =
    `/v1/text-to-speech/${encodeURIComponent(options.voiceId)}${suffix}` +
    `?output_format=${encodeURIComponent(options.outputFormat)}`;

  const started = performance.now();
  const { response, key, attempts } = await requestWithRotation(options.pool, options.baseUrl, path, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "audio/mpeg" },
    body: JSON.stringify(buildPayload(options)),
  });

  if (!response.ok) {
    const body = await response.text();
    console.error(`✖ ElevenLabs ${response.status} (key ${key.label}, ${attempts} attempt(s))`);
    console.error(body.slice(0, 2000));
    return 1;
  }

  const ms = Math.round(performance.now() - started);

  if (options.out && options.out !== "-") {
    await Bun.write(options.out, response);
    const size = Bun.file(options.out).size;
    if (!options.quiet) {
      console.error(`✔ ${options.out} — ${(size / 1024).toFixed(1)} KiB, ${ms}ms, key=${key.label}`);
    }
    return 0;
  }

  const bytes = await writeStdout(response.body);
  if (!options.quiet) {
    console.error(`✔ ${(bytes / 1024).toFixed(1)} KiB to stdout, ${ms}ms, key=${key.label}`);
  }
  return 0;
}
