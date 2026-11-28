import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..");
const ENTRY = join(ROOT, "src", "index.ts");
let dir = "";

function mel(args: string[], env: Record<string, string> = {}) {
  const proc = Bun.spawnSync([process.execPath, ENTRY, ...args], {
    cwd: ROOT,
    env: { ...process.env, MEL_CONFIG_DIR: dir, NO_COLOR: "1", MEL_NO_STATE: "1", ...env },
  });
  return {
    code: proc.exitCode ?? 0,
    out: proc.stdout.toString(),
    err: proc.stderr.toString(),
  };
}

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "mel-cli-"));
});
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("cli", () => {
  test("prints help with every documented command", () => {
    const { code, out } = mel(["help"]);
    expect(code).toBe(0);
    for (const cmd of ["serve", "tts", "stt", "voices", "api", "keys", "status", "config"]) {
      expect(out).toContain(cmd);
    }
  });

  test("version matches package.json", async () => {
    const pkg = (await Bun.file(join(ROOT, "package.json")).json()) as { version: string };
    const { out } = mel(["version"]);
    expect(out.trim()).toBe(pkg.version);
  });

  test("keys add → list → remove round trip", () => {
    const added = mel(["keys", "add", "sk_cli_test_key_aaaaaaaa", "sk_cli_test_key_bbbbbbbb"]);
    expect(added.code).toBe(0);
    expect(added.out).toContain("2 key(s) added");

    const listed = mel(["keys", "list", "--json"]);
    const parsed = JSON.parse(listed.out) as { keys: Array<{ id: string; status: string }> };
    expect(parsed.keys).toHaveLength(2);
    expect(parsed.keys[0].status).toBe("active");

    const removed = mel(["keys", "remove", "all"]);
    expect(removed.out).toContain("removed 2 key(s)");
  });

  test("rejects obviously malformed keys", () => {
    const { code, err } = mel(["keys", "add", "short"]);
    expect(code).toBe(1);
    expect(err).toContain("shorter than 16 chars");
  });

  test("config masks secrets and never echoes raw keys", () => {
    mel(["keys", "add", "--label", "main", "sk_cli_secret_value_1234567890"]);
    const { out } = mel(["config", "--json"]);
    expect(out).not.toContain("sk_cli_secret_value_1234567890");
    const parsed = JSON.parse(out) as { keys: Array<{ masked: string; label: string }> };
    expect(parsed.keys[0].label).toBe("main");
    expect(parsed.keys[0].masked).toContain("sk_c");
    mel(["keys", "remove", "all"]);
  });

  test("tts without keys fails with actionable guidance", () => {
    const { code, err } = mel(["tts", "halo"]);
    expect(code).toBe(1);
    expect(err).toContain("mel keys add");
  });

  test("env keys are picked up without a config file", () => {
    const { out } = mel(["config", "--json"], { ELEVENLABS_KEYS: "sk_env_key_1111111111,sk_env_key_2222222222" });
    const parsed = JSON.parse(out) as { keys: Array<{ id: string }> };
    expect(parsed.keys).toHaveLength(2);
  });

  test("rejects unknown commands", () => {
    const { code, err } = mel(["bogus"]);
    expect(code).toBe(1);
    expect(err).toContain("Unknown command");
  });
});
