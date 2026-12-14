import { parseArgs } from "node:util";
import { readFileSync, existsSync, mkdirSync, writeFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { loadConfig, configPath, configTemplate, type Config } from "./config.ts";
import { LogStore, defaultRoots, type Roots } from "./store.ts";
import { buildReport } from "./engine.ts";
import { renderText } from "./terminal.ts";
import { runStatusline, installStatusline } from "./statusline.ts";
import { startServer } from "./server.ts";
import { writeSample } from "./sample.ts";
import type { Agent, Report } from "./types.ts";

export const VERSION: string = (() => {
  try { return JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version; } catch { return "0.0.0"; }
})();

const HELP = `headroom ${VERSION}: see how much of your AI coding quota is left, before you hit the wall.

Usage
  headroom                 live view in a terminal (one-shot when piped)
  headroom now             print once and exit
  headroom watch           live view, refreshes every --interval seconds
  headroom json            print the full report as JSON (same as --json)
  headroom serve           local web dashboard on http://127.0.0.1:4317
  headroom statusline      Claude Code statusline command: records real quota % and prints a short line
  headroom init            write a config file you can edit (no limits are pre-filled)
  headroom init --statusline   hook headroom into Claude Code's statusline (keeps an existing one)
  headroom doctor          show which log folders were found
  headroom demo            the live view on generated sample data

Options
  --json                   JSON output
  --agent <name>           claude, codex or gemini (repeatable)
  --interval <sec>         refresh rate for watch / serve (default 5)
  --tz <zone>              show times in an IANA zone (default: system)
  --at <time>              pretend it is this time (ISO); handy for replaying logs
  --port <n>               port for serve (default 4317)
  --host <addr>            bind address for serve (default 127.0.0.1)
  --claude-dir, --codex-dir, --gemini-dir <path>   read logs from here (repeatable)
  --config <file>          config file (default ${configPath()})
  --wrap <command>         (statusline) run your existing statusline command and append ours
  --no-color               plain output (NO_COLOR is honoured too)
  -v, --version            print the version
  -h, --help               this help

Made by @qyyur (https://t.me/qyyur). MIT licence.
`;

export interface Ctx { config: Config; roots: Roots; agents?: Agent[]; now?: () => number; sample?: boolean }

export function makeReporter(ctx: Ctx): () => Report {
  const store = new LogStore(ctx.roots, ctx.config);
  return () => {
    const now = ctx.now ? ctx.now() : Date.now();
    const data = store.scan(now);
    const r = buildReport({ ...data, config: ctx.config, now, version: VERSION, sampleData: ctx.sample });
    if (ctx.agents?.length) r.agents = r.agents.filter((a) => ctx.agents!.includes(a.agent));
    return r;
  };
}

function readStdin(): Promise<string> {
  return new Promise((resolve) => {
    if (process.stdin.isTTY) return resolve("");
    let data = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (c) => (data += c));
    process.stdin.on("end", () => resolve(data));
    process.stdin.on("error", () => resolve(data));
  });
}

export async function main(argv: string[], io: { out: (s: string) => void; err: (s: string) => void } = { out: (s) => process.stdout.write(s), err: (s) => process.stderr.write(s) }): Promise<number> {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv, allowPositionals: true, strict: true,
      options: {
        json: { type: "boolean" }, agent: { type: "string", multiple: true }, interval: { type: "string" }, tz: { type: "string" },
        at: { type: "string" }, port: { type: "string" }, host: { type: "string" }, "claude-dir": { type: "string", multiple: true },
        "codex-dir": { type: "string", multiple: true }, "gemini-dir": { type: "string", multiple: true }, config: { type: "string" },
        wrap: { type: "string" }, statusline: { type: "boolean" }, "no-color": { type: "boolean" }, width: { type: "string" },
        version: { type: "boolean", short: "v" }, help: { type: "boolean", short: "h" }, force: { type: "boolean" },
      },
    });
  } catch (e) { io.err((e as Error).message + "\nRun 'headroom --help' for usage.\n"); return 2; }
  const { values: v, positionals } = parsed;
  const cmd = positionals[0] ?? (v.json ? "json" : process.stdout.isTTY ? "watch" : "now");
  if (v.help || cmd === "help") { io.out(HELP); return 0; }
  if (v.version) { io.out(VERSION + "\n"); return 0; }

  const cfgFile = v.config ?? configPath();
  const loaded = loadConfig(cfgFile);
  if (loaded.error) io.err("headroom: " + loaded.error + " (using defaults)\n");
  const config = loaded.config;

  if (cmd === "statusline") {
    const text = await readStdin();
    io.out(runStatusline(text, config.statuslineFile, { wrap: v.wrap, timeZone: v.tz }) + "\n");
    return 0;
  }
  if (cmd === "init") {
    if (v.statusline) {
      try {
        const r = installStatusline();
        if (r.already) io.out("Claude Code already uses headroom for its statusline (" + r.path + ").\n");
        else io.out("Updated " + r.path + (r.backup ? "\nBackup: " + r.backup : "") + (r.wrapped ? "\nYour existing statusline still runs; headroom appends its segment: " + r.wrapped : "") + "\nRestart Claude Code. Real 5-hour and weekly % will show up after your next message.\n");
        return 0;
      } catch (e) { io.err("Could not update Claude Code settings: " + (e as Error).message + "\nAdd this to ~/.claude/settings.json by hand:\n  \"statusLine\": { \"type\": \"command\", \"command\": \"headroom statusline\" }\n"); return 1; }
    }
    if (existsSync(cfgFile) && !v.force) { io.out("Config already exists: " + cfgFile + " (use --force to overwrite)\n"); return 0; }
    mkdirSync(dirname(cfgFile), { recursive: true });
    writeFileSync(cfgFile, configTemplate());
    io.out("Wrote " + cfgFile + "\nAll limits are null: vendors do not publish them. headroom uses the tools' own readings first.\n");
    return 0;
  }

  let sampleRoot: string | undefined;
  let roots = defaultRoots(config);
  let at = v.at ? Date.parse(v.at) : NaN;
  if (v.at && Number.isNaN(at)) { io.err("--at: could not read '" + v.at + "' as a time\n"); return 2; }
  if (cmd === "demo") {
    sampleRoot = mkdtempSync(join(tmpdir(), "headroom-demo-"));
    const now = Number.isNaN(at) ? Date.now() : at;
    const d = writeSample(sampleRoot, now);
    roots = { claude: [d.claude], codex: [d.codex], gemini: [d.gemini], statusline: d.statusline };
    process.on("exit", () => { try { rmSync(sampleRoot!, { recursive: true, force: true }); } catch { /* ignore */ } });
  }
  if (v["claude-dir"]) roots.claude = v["claude-dir"];
  if (v["codex-dir"]) roots.codex = v["codex-dir"];
  if (v["gemini-dir"]) roots.gemini = v["gemini-dir"];
  const agents = v.agent?.flatMap((a) => a.split(",")).map((a) => a.trim().toLowerCase()) as Agent[] | undefined;
  if (agents?.some((a) => !["claude", "codex", "gemini"].includes(a))) { io.err("--agent: use claude, codex or gemini\n"); return 2; }
  const start = Date.now();
  const nowFn = Number.isNaN(at) ? undefined : () => at + (Date.now() - start);
  const report = makeReporter({ config, roots, agents, now: nowFn, sample: cmd === "demo" });
  const color = !v["no-color"] && !process.env.NO_COLOR && !!process.stdout.isTTY;
  const width = Number(v.width) || process.stdout.columns || 100;
  const interval = Math.max(1, Number(v.interval) || 5) * 1000;

  if (cmd === "doctor") {
    const r = report();
    io.out("headroom " + VERSION + "\nconfig   " + cfgFile + (loaded.loaded ? "" : " (not present, defaults in use)") + "\n");
    const show = (name: string, list: string[]) => io.out(name.padEnd(9) + list.map((p) => (existsSync(p) ? "found   " : "missing ") + p).join("\n" + " ".repeat(9)) + "\n");
    show("claude", roots.claude); show("codex", roots.codex); show("gemini", roots.gemini); show("readings", [roots.statusline]);
    for (const a of r.agents) io.out(a.name.padEnd(12) + a.files + " recent log files" + (a.windows.length ? ", windows: " + a.windows.map((w) => w.label + " " + (w.usedPercent ?? "no %") + (w.basis !== "none" ? " (" + w.basis + ")" : "")).join(", ") : "") + "\n");
    return 0;
  }
  if (cmd === "json") { io.out(JSON.stringify(report(), null, 2) + "\n"); return 0; }
  if (cmd === "now") { io.out(v.json ? JSON.stringify(report(), null, 2) + "\n" : renderText(report(), { color, width, timeZone: v.tz })); return 0; }
  if (cmd === "serve") {
    const port = Number(v.port ?? 4317);
    let cache: { at: number; r: Report } | undefined;
    const get = () => { if (!cache || Date.now() - cache.at > interval) cache = { at: Date.now(), r: report() }; return cache.r; };
    try {
      await startServer(get, { port, host: v.host });
    } catch (e) { io.err("Could not listen on port " + port + ": " + (e as Error).message + "\nTry --port 4318.\n"); return 1; }
    io.out("headroom dashboard: http://" + (v.host ?? "127.0.0.1") + ":" + port + "/" + (v.tz ? "?tz=" + encodeURIComponent(v.tz) : "") + "\nCtrl+C to stop.\n");
    return await new Promise<number>(() => { /* run until killed */ });
  }
  if (cmd === "watch" || cmd === "demo") {
    if (!process.stdout.isTTY) { io.out(renderText(report(), { color: false, width, timeZone: v.tz })); return 0; }
    const draw = () => {
      const w = process.stdout.columns || width;
      const text = renderText(report(), { color, width: w, timeZone: v.tz });
      process.stdout.write("\u001b[H\u001b[2J" + text + "\n\u001b[2m" + "refreshing every " + interval / 1000 + "s  /  q to quit" + "\u001b[0m");
    };
    process.stdout.write("\u001b[?25l");
    const restore = () => process.stdout.write("\u001b[?25h\n");
    process.on("exit", restore);
    process.on("SIGINT", () => process.exit(0));
    if (process.stdin.isTTY) {
      process.stdin.setRawMode(true); process.stdin.resume();
      process.stdin.on("data", (b) => { const k = b.toString(); if (k === "q" || k === "\u0003") process.exit(0); if (k === "r") draw(); });
    }
    draw();
    setInterval(draw, interval);
    return await new Promise<number>(() => { /* until quit */ });
  }
  io.err("Unknown command '" + cmd + "'. Run 'headroom --help'.\n");
  return 2;
}
