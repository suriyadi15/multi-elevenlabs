import type { Config } from "./config";
import { statePath } from "./config";
import { KeyPool } from "./pool";
import { fail } from "./util";

export function createPool(cfg: Config, useState = true): KeyPool {
  const persist = useState && !process.env.MEL_NO_STATE;
  return new KeyPool(
    cfg.keys,
    {
      strategy: cfg.strategy,
      cooldownMs: cfg.cooldownMs,
      maxCooldownMs: cfg.maxCooldownMs,
      quotaCooldownMs: cfg.quotaCooldownMs,
    },
    persist ? statePath() : null,
  );
}

export function requireKeys(cfg: Config): void {
  if (cfg.keys.length === 0) {
    fail(
      "No API keys configured.\n" +
        "  Add one:  mel keys add sk_xxxxxxxx\n" +
        "  Or env:   export ELEVENLABS_KEYS=sk_aaa,sk_bbb",
    );
  }
}
