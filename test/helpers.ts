import { mkdtempSync, cpSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { defaultConfig, type Config } from "../src/config.ts";
import type { Roots } from "../src/store.ts";

export const FIX = fileURLToPath(new URL("./fixtures/", import.meta.url));

/** Copy fixtures to a temp dir so tests can append/truncate freely. */
export function fixtureHome(): { home: string; roots: Roots; config: Config } {
  const home = mkdtempSync(join(tmpdir(), "headroom-test-"));
  cpSync(FIX, home, { recursive: true });
  const config = defaultConfig({ HEADROOM_HOME: join(home, ".headroom") });
  config.lookbackDays = 100000; // fixtures have fixed dates
  const roots: Roots = { claude: [join(home, ".claude", "projects")], codex: [join(home, ".codex", "sessions")], gemini: [join(home, ".gemini", "tmp")], statusline: join(home, ".headroom", "claude-statusline.jsonl") };
  return { home, roots, config };
}
