import { openSync, readSync, closeSync, statSync, readdirSync, readFileSync, existsSync } from "node:fs";
import { homedir } from "node:os";
import { join, basename, dirname, sep } from "node:path";
import type { Agent, Snapshot, UsageEvent } from "./types.ts";
import { Pricing } from "./pricing.ts";
import { claudeParser, codexParser, parseGeminiFile, claudeStatuslineParser, type LineParser, type Sink } from "./parsers.ts";
import type { Config } from "./config.ts";

export interface Roots { claude: string[]; codex: string[]; gemini: string[]; statusline: string }

export function defaultRoots(config: Config, env = process.env, home = homedir()): Roots {
  const claude = config.claude.dirs ?? [
    ...(env.CLAUDE_CONFIG_DIR ? env.CLAUDE_CONFIG_DIR.split(",").filter(Boolean).map((d) => join(d, "projects")) : []),
    join(home, ".claude", "projects"),
    join(env.XDG_CONFIG_HOME || join(home, ".config"), "claude", "projects"),
  ];
  const codexHome = env.CODEX_HOME || join(home, ".codex");
  const codex = config.codex.dirs ?? [join(codexHome, "sessions"), join(codexHome, "archived_sessions")];
  const geminiHome = env.GEMINI_CLI_HOME ? join(env.GEMINI_CLI_HOME, ".gemini") : join(home, ".gemini");
  const gemini = config.gemini.dirs ?? [join(geminiHome, "tmp")];
  return { claude: [...new Set(claude)], codex: [...new Set(codex)], gemini: [...new Set(gemini)], statusline: config.statuslineFile };
}

interface Tracked { agent: Agent | "statusline"; size: number; mtime: number; offset: number; partial: string; parser?: LineParser; sink: Sink }

function walk(root: string, match: (p: string) => boolean, out: string[]) {
  let entries: string[];
  try { entries = readdirSync(root, { recursive: true }) as string[]; } catch { return; }
  for (const e of entries) if (match(e)) out.push(join(root, e));
}

/** Decode Claude's folder name ("-Users-me-src-api") into a readable fallback label. */
function claudeProjectFromPath(file: string): string {
  const parts = file.split(sep);
  const i = parts.lastIndexOf("projects");
  return i >= 0 && parts[i + 1] ? parts[i + 1] : basename(dirname(file));
}

/**
 * Keeps every relevant log file open-ended: on each scan only appended bytes are parsed.
 * Files older than the lookback window are skipped entirely.
 */
export class LogStore {
  private files = new Map<string, Tracked>();
  readonly pricing: Pricing;
  roots: Roots;
  config: Config;
  constructor(roots: Roots, config: Config) { this.roots = roots; this.config = config; this.pricing = new Pricing(config.pricing); }

  discover(now: number): Map<string, Agent | "statusline"> {
    const cutoff = now - this.config.lookbackDays * 86_400_000;
    const found = new Map<string, Agent | "statusline">();
    const add = (agent: Agent | "statusline", files: string[]) => {
      for (const f of files) {
        try { if (statSync(f).mtimeMs >= cutoff) found.set(f, agent); } catch { /* vanished */ }
      }
    };
    if (this.config.claude.enabled !== false) { const l: string[] = []; for (const r of this.roots.claude) walk(r, (p) => p.endsWith(".jsonl"), l); add("claude", l); }
    if (this.config.codex.enabled !== false) { const l: string[] = []; for (const r of this.roots.codex) walk(r, (p) => p.endsWith(".jsonl") && basename(p).startsWith("rollout-"), l); add("codex", l); }
    if (this.config.gemini.enabled !== false) { const l: string[] = []; for (const r of this.roots.gemini) walk(r, (p) => /(^|[\\/])chats[\\/].*session-[^\\/]*\.jsonl?$/.test(p), l); add("gemini", l); }
    if (this.config.claude.enabled !== false && existsSync(this.roots.statusline)) found.set(this.roots.statusline, "statusline");
    return found;
  }

  private parserFor(agent: Agent | "statusline", file: string, sink: Sink): LineParser | undefined {
    const id = basename(file).replace(/\.jsonl?$/, "");
    if (agent === "claude") return claudeParser(sink, this.pricing, { sessionId: id, project: claudeProjectFromPath(file) });
    if (agent === "codex") return codexParser(sink, this.pricing, { sessionId: id.replace(/^rollout-[\dT:-]+-?/, "") || id, project: "" });
    if (agent === "statusline") return claudeStatuslineParser(sink);
    return undefined;
  }

  /** Scan disk, parse what changed, return everything currently known. */
  scan(now = Date.now()): { events: UsageEvent[]; snapshots: Snapshot[]; files: Record<Agent, number> } {
    const found = this.discover(now);
    for (const f of [...this.files.keys()]) if (!found.has(f)) this.files.delete(f);
    for (const [file, agent] of found) {
      let st; try { st = statSync(file); } catch { continue; }
      let t = this.files.get(file);
      if (t && t.size === st.size && t.mtime === st.mtimeMs) continue;
      if (agent === "gemini") {
        const sink: Sink = { events: [], snapshots: [] };
        try {
          const parts = file.split(sep); const ci = parts.lastIndexOf("chats");
          const proj = ci > 0 ? parts[ci - 1] : basename(dirname(file));
          sink.events = parseGeminiFile(readFileSync(file, "utf8"), this.pricing, { sessionId: basename(file).replace(/\.jsonl?$/, ""), project: proj });
        } catch { /* unreadable */ }
        this.files.set(file, { agent, size: st.size, mtime: st.mtimeMs, offset: st.size, partial: "", sink });
        continue;
      }
      if (!t || st.size < t.offset) {
        const sink: Sink = { events: [], snapshots: [] };
        t = { agent, size: 0, mtime: 0, offset: 0, partial: "", sink, parser: this.parserFor(agent, file, sink) };
        this.files.set(file, t);
      }
      this.readAppended(file, t, st.size);
      t.size = st.size; t.mtime = st.mtimeMs;
    }
    const events: UsageEvent[] = [];
    const snapshots: Snapshot[] = [];
    const seen = new Set<string>();
    const files: Record<Agent, number> = { claude: 0, codex: 0, gemini: 0 };
    for (const t of this.files.values()) {
      if (t.agent !== "statusline") files[t.agent]++;
      for (const e of t.sink.events) {
        if (e.key) { if (seen.has(e.key)) continue; seen.add(e.key); }
        events.push(e);
      }
      for (const s of t.sink.snapshots) snapshots.push(s);
    }
    events.sort((a, b) => a.ts - b.ts);
    snapshots.sort((a, b) => a.ts - b.ts);
    return { events, snapshots, files };
  }

  private readAppended(file: string, t: Tracked, size: number) {
    if (size <= t.offset) return;
    let fd: number;
    try { fd = openSync(file, "r"); } catch { return; }
    try {
      const chunk = Buffer.allocUnsafe(1 << 20);
      let pos = t.offset;
      const decoder = new TextDecoder("utf-8");
      while (pos < size) {
        const read = readSync(fd, chunk, 0, Math.min(chunk.length, size - pos), pos);
        if (read <= 0) break;
        pos += read;
        const text = t.partial + decoder.decode(chunk.subarray(0, read), { stream: pos < size });
        const lines = text.split("\n");
        t.partial = lines.pop() ?? "";
        for (const l of lines) t.parser?.line(l);
      }
      // A final line without newline is complete JSON most of the time; parse it, but keep it for re-read if invalid.
      if (t.partial.trim().endsWith("}")) {
        const before = t.sink.events.length + t.sink.snapshots.length;
        t.parser?.line(t.partial);
        if (t.sink.events.length + t.sink.snapshots.length > before) t.partial = "";
      }
      t.offset = pos;
    } finally { closeSync(fd); }
  }
}
