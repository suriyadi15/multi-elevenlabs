/**
 * Use the official ElevenLabs JS SDK against the rotation proxy.
 *
 *   bun add @elevenlabs/elevenlabs-js
 *   mel keys add sk_a sk_b && mel serve &
 *   bun run examples/node-sdk.ts
 */
import { ElevenLabsClient } from "@elevenlabs/elevenlabs-js";

const client = new ElevenLabsClient({
  apiKey: "unused", // the proxy injects a real key
  baseURL: process.env.MEL_PROXY ?? "http://127.0.0.1:8790",
});

const audio = await client.textToSpeech.convert("21m00Tcm4TlvDq8ikWAM", {
  text: "Halo dunia, ini suara dari key pool.",
  modelId: "eleven_multilingual_v2",
});

// The SDK returns a stream; collect it.
const chunks: Uint8Array[] = [];
for await (const chunk of audio) chunks.push(chunk as Uint8Array);
await Bun.write("hello.mp3", Buffer.concat(chunks));

console.log(`wrote hello.mp3 (${chunks.reduce((n, c) => n + c.byteLength, 0)} bytes)`);
