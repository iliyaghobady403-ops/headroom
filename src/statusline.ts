import { appendFileSync, mkdirSync, openSync, readSync, closeSync, statSync, existsSync, readFileSync, writeFileSync, copyFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { homedir } from "node:os";
import { spawnSync } from "node:child_process";
import { clock, pct, dur } from "./format.ts";

/**
 * Claude Code pipes a JSON document to the statusline command on every update. Since v2.1 it carries
 * rate_limits.five_hour / seven_day {used_percentage, resets_at}: the real quota numbers that are NOT
 * in the transcript logs. 'headroom statusline' records them and prints a short line.
 */
export interface StatuslineInput { rate_limits?: any; session_id?: string; model?: { id?: string; display_name?: string }; workspace?: { current_dir?: string }; cwd?: string }

function lastLine(file: string): string {
  try {
    const size = statSync(file).size;
    if (!size) return "";
    const len = Math.min(size, 4096);
    const buf = Buffer.alloc(len);
    const fd = openSync(file, "r");
    try { readSync(fd, buf, 0, len, size - len); } finally { closeSync(fd); }
    const lines = buf.toString("utf8").trimEnd().split("\n");
    return lines[lines.length - 1] ?? "";
  } catch { return ""; }
}

/** Append a reading unless it repeats the previous one within a minute. Returns true when written. */
export function recordReading(file: string, input: StatuslineInput, now = Date.now()): boolean {
  const rl = input.rate_limits;
  if (!rl || typeof rl !== "object" || (!rl.five_hour && !rl.seven_day)) return false;
  const pick = (w: any) => (w && typeof w.used_percentage === "number" ? { used_percentage: w.used_percentage, resets_at: w.resets_at ?? null } : undefined);
  const rec = { ts: now, rate_limits: { five_hour: pick(rl.five_hour), seven_day: pick(rl.seven_day) }, session_id: input.session_id ?? null };
  const prev = lastLine(file);
  if (prev) {
    try {
      const p = JSON.parse(prev);
      if (JSON.stringify(p.rate_limits) === JSON.stringify(rec.rate_limits) && now - Number(p.ts) < 60_000) return false;
    } catch { /* corrupt tail: just append */ }
  }
  mkdirSync(dirname(file), { recursive: true });
  appendFileSync(file, JSON.stringify(rec) + "\n");
  return true;
}

export function statusText(input: StatuslineInput, now = Date.now(), timeZone?: string): string {
  const rl = input.rate_limits ?? {};
  const f = { now, timeZone };
  const seg = (name: string, w: any, withDay: boolean) => {
    if (!w || typeof w.used_percentage !== "number") return "";
    if (w.resets_at && w.resets_at * 1000 <= now) return name + " reset"; // stale reading from before the reset
    const reset = w.resets_at ? " ↻" + (withDay ? clock(w.resets_at * 1000, f, true) : dur(w.resets_at * 1000 - now)) : "";
    return name + " " + pct(w.used_percentage, 0) + reset;
  };
  const parts = [seg("5h", rl.five_hour, false), seg("wk", rl.seven_day, true)].filter(Boolean);
  return parts.length ? parts.join("  ") : "headroom: waiting for rate limits (Claude.ai plan login needed)";
}

export function runStatusline(stdinText: string, file: string, opts: { wrap?: string; timeZone?: string; now?: number } = {}): string {
  let input: StatuslineInput = {};
  try { input = JSON.parse(stdinText || "{}"); } catch { /* not JSON: still print something */ }
  const now = opts.now ?? Date.now();
  try { recordReading(file, input, now); } catch { /* never break the statusline */ }
  const ours = statusText(input, now, opts.timeZone);
  if (!opts.wrap) return ours;
  const res = spawnSync(opts.wrap, { shell: true, input: stdinText, encoding: "utf8", timeout: 3000 });
  const theirs = (res.stdout ?? "").replace(/[\r\n]+$/, "");
  return theirs ? theirs + "  " + ours : ours;
}

/** Install headroom as Claude Code's statusline, keeping an existing one by wrapping it. */
export function installStatusline(settingsPath = join(process.env.CLAUDE_CONFIG_DIR?.split(",")[0] || join(homedir(), ".claude"), "settings.json"), command = "headroom statusline"): { path: string; backup?: string; wrapped?: string; already: boolean } {
  let settings: any = {};
  if (existsSync(settingsPath)) settings = JSON.parse(readFileSync(settingsPath, "utf8") || "{}");
  const cur = settings.statusLine;
  if (cur?.command && String(cur.command).includes("headroom statusline")) return { path: settingsPath, already: true };
  let backup: string | undefined;
  if (existsSync(settingsPath)) { backup = settingsPath + ".headroom-backup-" + new Date().toISOString().replace(/[:.]/g, "-"); copyFileSync(settingsPath, backup); }
  const wrapped = cur?.command ? String(cur.command) : undefined;
  settings.statusLine = { ...(cur ?? {}), type: "command", command: wrapped ? command + " --wrap " + JSON.stringify(wrapped) : command };
  mkdirSync(dirname(settingsPath), { recursive: true });
  writeFileSync(settingsPath, JSON.stringify(settings, null, 2) + "\n");
  return { path: settingsPath, backup, wrapped, already: false };
}
