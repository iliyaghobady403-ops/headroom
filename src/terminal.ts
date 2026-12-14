import type { AgentReport, Report, WindowReport } from "./types.ts";
import { clock, dur, pct, severity, tokens, usd, type FmtOpts } from "./format.ts";

export interface TermOpts { color: boolean; width: number; timeZone?: string; top?: number }

const ESC = "\u001b[";
function paint(on: boolean) {
  const c = (code: string) => (s: string) => (on ? ESC + code + "m" + s + ESC + "0m" : s);
  return {
    bold: c("1"), dim: c("2"), ok: c("38;5;72"), warn: c("38;5;178"), hot: c("38;5;167"), ghost: c("38;5;240"),
    head: c("1;38;5;252"), muted: c("38;5;245"), accent: c("38;5;109"),
  };
}

const visible = (s: string) => s.replace(/\u001b\[[\d;]*m/g, "");
const padEnd = (s: string, n: number) => s + " ".repeat(Math.max(0, n - visible(s).length));
const padStart = (s: string, n: number) => " ".repeat(Math.max(0, n - visible(s).length)) + s;

/** A percent bar: solid = used, light shade = where the current pace puts you at reset. */
export function bar(used: number | null, atReset: number | null, width: number, color: boolean): string {
  const p = paint(color);
  if (used == null) return p.ghost("╌".repeat(width));
  const u = Math.max(0, Math.min(width, Math.round((used / 100) * width)));
  const proj = atReset == null ? u : Math.max(u, Math.min(width, Math.round((atReset / 100) * width)));
  const sev = severity(used);
  const fill = sev === "hot" ? p.hot : sev === "warn" ? p.warn : p.ok;
  const projColor = atReset != null && atReset >= 100 ? p.hot : p.muted;
  return fill("█".repeat(u)) + projColor("░".repeat(proj - u)) + p.ghost("·".repeat(width - proj));
}

function windowLines(w: WindowReport, o: TermOpts, f: FmtOpts, labelW: number, barW: number): string[] {
  const p = paint(o.color);
  const out: string[] = [];
  const sev = severity(w.usedPercent);
  const pc = w.usedPercent == null ? p.muted("  no %") : (sev === "hot" ? p.hot : sev === "warn" ? p.warn : p.ok)(p.bold(padStart(pct(w.usedPercent), 6)));
  let reset = "";
  if (!w.active) reset = p.muted("idle");
  else if (w.resetsAt) reset = (w.resetKnown ? "resets " : "resets ~") + clock(w.resetsAt, f, w.window === "weekly") + p.muted("  in " + dur(w.resetsAt - f.now));
  else reset = p.muted("rolling 7 days");
  out.push("  " + padEnd(w.label, labelW) + bar(w.usedPercent, w.projection.percentAtReset, barW, o.color) + " " + pc + "   " + reset);

  const bits: string[] = [];
  if (w.basis === "real") {
    const age = w.snapshotAgeMs != null ? (w.snapshotAgeMs < 90_000 ? " just now" : " " + dur(w.snapshotAgeMs) + " ago") : "";
    const topped = w.snapshotPercent != null && w.usedPercent != null && Math.abs(w.usedPercent - w.snapshotPercent) >= 0.1;
    bits.push("real reading" + age + (topped ? " (" + pct(w.snapshotPercent) + ") + usage since" : ""));
  }
  else if (w.basis === "calibrated") bits.push("estimate (calibrated)");
  else if (w.basis === "configured" && w.limit) bits.push("of your " + (w.limit.unit === "usd" ? usd(w.limit.value) + " limit" : w.limit.unit === "tokens" ? tokens(w.limit.value) + " token limit" : w.limit.value + " requests"));
  if (w.active && w.burn.percentPerHour != null) bits.push("burn " + w.burn.percentPerHour.toFixed(1) + " %/h" + (w.projectionPace === "average" && w.burn.averagePercentPerHour != null ? ", avg " + w.burn.averagePercentPerHour.toFixed(2) + " %/h" : ""));
  else if (w.active && w.burn.costPerHour > 0) bits.push("burn " + usd(w.burn.costPerHour) + "/h");
  const pr = w.projection;
  if (w.limitReached) bits.push(p.hot("limit reached"));
  else if (pr.hitsLimitAt && pr.beforeReset) bits.push(p.hot("hits 100% at " + clock(pr.hitsLimitAt, f, w.window === "weekly") + " (" + dur(pr.hitsLimitAt - f.now) + ")"));
  else if (pr.percentAtReset != null) bits.push("on pace for " + pct(pr.percentAtReset, 0) + " at reset");
  else if (w.active && w.usedPercent != null && w.burn.percentPerHour === 0) bits.push("quiet");
  const indent = " ".repeat(2 + labelW);
  // wrap the detail line instead of letting the terminal break it mid-word
  let cur = "";
  for (const b of bits) {
    const next = cur ? cur + p.ghost("  /  ") + p.muted(b) : p.muted(b);
    if (cur && visible(indent + next).length > o.width) { out.push(indent + cur); cur = p.muted(b); }
    else cur = next;
  }
  if (cur) out.push(indent + cur);
  if (w.basis === "none" && w.basisNote) out.push(indent + p.muted(w.basisNote.split("; ")[0]));
  return out;
}

function topLine(name: string, list: { label: string; share: number }[], width: number, color: boolean): string | null {
  const p = paint(color);
  if (!list.length) return null;
  let line = "    " + padEnd(p.muted(name), 11);
  let used = visible(line).length;
  for (const c of list) {
    const piece = c.label + " " + p.accent(pct(c.share * 100, 0)) + "   ";
    if (used + visible(piece).length > width) break;
    line += piece; used += visible(piece).length;
  }
  return line.trimEnd();
}

export function renderAgent(a: AgentReport, o: TermOpts, f: FmtOpts): string[] {
  const p = paint(o.color);
  const lines: string[] = [];
  const meta = [a.plan ? "plan " + a.plan : "", a.lastActivity ? "last activity " + clock(a.lastActivity, f, true) : ""].filter(Boolean).join("   ");
  lines.push(p.head(a.name) + (meta ? "   " + p.muted(meta) : ""));
  if (!a.found) { lines.push("  " + p.muted("no logs found")); return lines; }
  const labelW = 16;
  const barW = Math.max(12, Math.min(40, o.width - labelW - 40));
  for (const w of a.windows) lines.push(...windowLines(w, o, f, labelW, barW));
  const main = a.windows.find((w) => w.active && w.usage.events > 0) ?? a.windows[0];
  if (main && main.usage.events > 0) {
    lines.push("  " + p.muted((main.window === "5h" ? "This 5-hour window: " : main.window === "weekly" ? "This week: " : main.window === "daily" ? "Today: " : main.label + ": ") + tokens(main.usage.tokens) + " tokens, " + usd(main.usage.cost) + " API-equivalent, " + main.usage.events + " responses"));
    for (const [n, l] of [["projects", main.top.projects], ["models", main.top.models], ["sessions", main.top.sessions]] as const) {
      const t = topLine(n, l.slice(0, o.top ?? 4), o.width, o.color); if (t) lines.push(t);
    }
  }
  for (const w of a.warnings) lines.push("  " + p.warn("! ") + p.muted(w));
  return lines;
}

export function renderText(r: Report, o: TermOpts): string {
  const p = paint(o.color);
  const f: FmtOpts = { now: r.generatedAt, timeZone: o.timeZone };
  const head = p.bold("headroom") + p.muted(" " + r.version) + (r.sampleData ? "   " + p.warn("sample data") : "");
  const right = p.muted("updated " + clock(r.generatedAt, f) + (o.timeZone ? " " + o.timeZone : ""));
  const out = [padEnd(head, Math.max(0, o.width - visible(right).length)) + right, ""];
  const shown = r.agents.filter((a) => a.found);
  if (!shown.length) {
    out.push("No Claude Code, Codex or Gemini CLI logs found in the last weeks.");
    out.push(p.muted("Looked in ~/.claude/projects, ~/.codex/sessions and ~/.gemini/tmp. Run 'headroom doctor' for details."));
  }
  for (const a of shown) { out.push(...renderAgent(a, o, f), ""); }
  const missing = r.agents.filter((a) => !a.found).map((a) => a.name);
  if (missing.length && shown.length) out.push(p.ghost("not found: " + missing.join(", ")));
  return out.join("\n").replace(/\n+$/, "") + "\n";
}
