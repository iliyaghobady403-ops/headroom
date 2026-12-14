import type { Agent, AgentReport, Consumer, Report, Snapshot, UsageEvent, WindowKind, WindowReport } from "./types.ts";
import type { AgentConfig, Config, WindowLimit } from "./config.ts";

const H = 3_600_000;
const MIN = 60_000;
const WINDOW_MS: Record<WindowKind, number> = { "5h": 5 * H, weekly: 168 * H, daily: 24 * H, other: 0 };
export const AGENT_NAMES: Record<Agent, string> = { claude: "Claude Code", codex: "Codex", gemini: "Gemini CLI" };
const DAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];

const tokensOf = (e: UsageEvent) => e.input + e.output + e.cacheRead + e.cacheWrite;
const sum = (list: UsageEvent[], f: (e: UsageEvent) => number) => list.reduce((a, e) => a + f(e), 0);
const median = (xs: number[]) => { if (!xs.length) return null; const s = [...xs].sort((a, b) => a - b); const m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };

/** Next weekly reset from "thu 09:00" (local time of this machine) or an ISO anchor. */
export function nextWeeklyReset(spec: string, now: number): number | null {
  const s = spec.trim().toLowerCase();
  const m = /^([a-z]{3})[a-z]*\s+(\d{1,2}):(\d{2})$/.exec(s);
  if (m) {
    const day = DAYS.indexOf(m[1]);
    if (day < 0) return null;
    const d = new Date(now);
    d.setHours(Number(m[2]), Number(m[3]), 0, 0);
    let add = (day - d.getDay() + 7) % 7;
    if (add === 0 && d.getTime() <= now) add = 7;
    d.setDate(d.getDate() + add);
    return d.getTime();
  }
  const anchor = Date.parse(spec);
  if (Number.isNaN(anchor)) return null;
  return rollForward(anchor, WINDOW_MS.weekly, now);
}

export function rollForward(t: number, period: number, now: number): number {
  if (t > now) { while (t - period > now) t -= period; return t; }
  return t + Math.ceil((now - t + 1) / period) * period;
}

/** Midnight of the next day in an IANA zone. */
export function nextMidnightIn(timeZone: string, now: number): number {
  const fmt = new Intl.DateTimeFormat("en-US", { timeZone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" });
  const parts = Object.fromEntries(fmt.formatToParts(new Date(now)).map((p) => [p.type, p.value]));
  const elapsed = ((Number(parts.hour) * 60 + Number(parts.minute)) * 60 + Number(parts.second)) * 1000 + (now % 1000);
  return now - elapsed + 24 * H; // DST days are off by up to an hour; good enough for a reset hint
}

/** Claude-style 5h blocks: a block opens with the first message and lasts five hours. */
export function fiveHourBlocks(events: UsageEvent[], mode: "exact" | "hour"): { start: number; end: number }[] {
  const blocks: { start: number; end: number }[] = [];
  for (const e of events) {
    const cur = blocks[blocks.length - 1];
    if (cur && e.ts < cur.end) continue;
    const start = mode === "hour" ? Math.floor(e.ts / H) * H : e.ts;
    blocks.push({ start, end: start + 5 * H });
  }
  return blocks;
}

function consumers(list: UsageEvent[], keyOf: (e: UsageEvent) => string, labelOf: (e: UsageEvent) => string, limit = 5): Consumer[] {
  const total = sum(list, (e) => e.cost) || sum(list, tokensOf) || 1;
  const useCost = sum(list, (e) => e.cost) > 0;
  const map = new Map<string, Consumer>();
  for (const e of list) {
    const k = keyOf(e);
    const c = map.get(k) ?? { key: k, label: labelOf(e), cost: 0, tokens: 0, share: 0, events: 0 };
    c.cost += e.cost; c.tokens += tokensOf(e); c.events++;
    map.set(k, c);
  }
  const out = [...map.values()];
  for (const c of out) { c.share = (useCost ? c.cost : c.tokens) / total; c.cost = Math.round(c.cost * 1e4) / 1e4; }
  return out.sort((a, b) => b.share - a.share).slice(0, limit);
}

export function projectLabel(p: string): string {
  if (!p) return "(unknown)";
  const parts = p.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] || p;
}

function modelLabel(m: string) { return m ? m.replace(/-\d{8}$/, "") : "(unknown model)"; }

/** %-per-API-USD learned from finished windows where the tool reported a real reading. */
export function calibrate(events: UsageEvent[], snaps: Snapshot[], kind: WindowKind, beforeStart: number | null): number | null {
  const byWindow = new Map<number, Snapshot>();
  for (const s of snaps) {
    if (s.window !== kind || !s.resetsAt) continue;
    const key = Math.round(s.resetsAt / MIN); // resets_at can jitter by seconds between readings
    const prev = byWindow.get(key) ?? byWindow.get(key - 1) ?? byWindow.get(key + 1);
    if (!prev || s.ts >= prev.ts) { if (prev) byWindow.delete(Math.round(prev.resetsAt / MIN)); byWindow.set(key, s); }
  }
  const ratios: number[] = [];
  for (const s of byWindow.values()) {
    const start = s.resetsAt - s.windowMinutes * MIN;
    if (beforeStart != null && start >= beforeStart) continue; // current window handled separately
    if (s.usedPercent < 3) continue; // too coarse to learn from
    const c = sum(events.filter((e) => e.ts >= start && e.ts <= s.ts), (e) => e.cost);
    if (c > 0) ratios.push(s.usedPercent / c);
  }
  return median(ratios);
}

function limitFor(cfg: AgentConfig | undefined, kind: WindowKind): WindowLimit | undefined {
  if (!cfg) return undefined;
  return kind === "5h" ? cfg.fiveHour : kind === "weekly" ? cfg.weekly : undefined;
}

export interface BuildInput { events: UsageEvent[]; snapshots: Snapshot[]; files: Record<Agent, number>; config: Config; now: number; version: string; sampleData?: boolean }

export function buildWindow(agent: Agent, kind: WindowKind, all: UsageEvent[], snaps: Snapshot[], config: Config, now: number): WindowReport {
  const cfg = agent === "gemini" ? undefined : config[agent];
  const period = WINDOW_MS[kind] || (snaps.at(-1)?.windowMinutes ?? 0) * MIN;
  const mine = snaps.filter((s) => s.window === kind && s.ts <= now);
  const latest = mine.at(-1);
  let start: number | null = null, resetsAt: number | null = null, resetKnown = false, active = true;
  let notes: string[] = [];

  if (latest && latest.resetsAt > now) {
    resetsAt = latest.resetsAt; start = resetsAt - latest.windowMinutes * MIN; resetKnown = true;
  } else if (kind === "weekly" && cfg?.weeklyReset && nextWeeklyReset(cfg.weeklyReset, now)) {
    resetsAt = nextWeeklyReset(cfg.weeklyReset, now)!; start = resetsAt - period; resetKnown = true;
  } else if (kind === "weekly" && latest?.resetsAt) {
    resetsAt = rollForward(latest.resetsAt, period, now); start = resetsAt - period; resetKnown = true;
    notes.push("reset time carried forward from an earlier reading");
  } else if (kind === "5h") {
    const after = latest?.resetsAt ? all.filter((e) => e.ts >= latest.resetsAt) : all;
    const block = fiveHourBlocks(after.filter((e) => e.ts > now - 10 * H && e.ts <= now), config.blockStart).at(-1);
    if (block && block.end > now) { start = block.start; resetsAt = block.end; notes.push("window start inferred from your first message"); }
    else { active = false; notes.push("idle: your next message opens a fresh 5-hour window"); }
  } else if (kind === "daily") {
    const tz = config.gemini.resetTimeZone || "America/Los_Angeles";
    resetsAt = nextMidnightIn(tz, now); start = resetsAt - 24 * H; notes.push("daily quota assumed to reset at midnight " + tz);
  } else {
    start = now - period; notes.push("rolling 7 days; set weeklyReset in the config for your real reset time");
  }

  const inWin = start == null ? [] : all.filter((e) => e.ts >= start! && e.ts <= now);
  const cost = sum(inWin, (e) => e.cost), tokens = sum(inWin, tokensOf), requests = sum(inWin, (e) => e.requests);
  const usage = {
    cost: Math.round(cost * 1e4) / 1e4, tokens, input: sum(inWin, (e) => e.input), output: sum(inWin, (e) => e.output),
    cacheRead: sum(inWin, (e) => e.cacheRead), cacheWrite: sum(inWin, (e) => e.cacheWrite), events: inWin.length, requests,
  };

  // calibration: earlier windows first, else this window's own reading
  let factor = calibrate(all, mine, kind, start);
  const snapInWindow = latest && start != null && latest.ts >= start && (latest.resetsAt === 0 || latest.resetsAt > now) ? latest : undefined;
  if (factor == null && snapInWindow) {
    // differential first: usage outside these logs (claude.ai chat, other machines) cancels out
    const inThis = mine.filter((s) => s.ts >= start!);
    const first = inThis[0];
    const dp = snapInWindow.usedPercent - (first?.usedPercent ?? 0);
    const dc = first ? sum(all.filter((e) => e.ts > first.ts && e.ts <= snapInWindow.ts), (e) => e.cost) : 0;
    if (first && dp >= 2 && dc > 0) factor = dp / dc;
    else if (snapInWindow.usedPercent >= 1) {
      const c = sum(all.filter((e) => e.ts >= start! && e.ts <= snapInWindow.ts), (e) => e.cost);
      if (c > 0) factor = snapInWindow.usedPercent / c;
    }
  }

  const lim = limitFor(cfg, kind);
  let basis: WindowReport["basis"] = "none";
  let usedPercent: number | null = null;
  let limit: WindowReport["limit"] = null;
  if (!active) { usedPercent = 0; basis = latest ? "real" : "none"; }
  else if (snapInWindow) {
    const since = sum(inWin.filter((e) => e.ts > snapInWindow.ts), (e) => e.cost);
    usedPercent = snapInWindow.usedPercent + (factor ? since * factor : 0);
    basis = "real";
    notes.unshift((agent === "codex" ? "Codex's own reading" : "Claude Code's own reading") + (since > 0 && factor ? ", topped up with usage since" : ""));
  } else if (lim?.usd) { limit = { value: lim.usd, unit: "usd" }; usedPercent = (cost / lim.usd) * 100; basis = "configured"; }
  else if (lim?.tokens) { limit = { value: lim.tokens, unit: "tokens" }; usedPercent = (tokens / lim.tokens) * 100; basis = "configured"; }
  else if (agent === "gemini" && config.gemini.dailyRequests) { limit = { value: config.gemini.dailyRequests, unit: "requests" }; usedPercent = (requests / config.gemini.dailyRequests) * 100; basis = "configured"; }
  else if (factor) { usedPercent = cost * factor; basis = "calibrated"; notes.unshift("estimated from your earlier real readings"); }
  else notes.unshift(agent === "claude" ? "no % yet: run 'headroom init --statusline' so Claude Code reports it" : agent === "gemini" ? "no % yet: set gemini.dailyRequests in the config" : "no % yet: Codex has not written a reading in this window");
  if (usedPercent != null) usedPercent = Math.round(usedPercent * 10) / 10;

  // burn rate over the recent stretch of this window
  const spanStart = Math.max(start ?? now, now - config.burnMinutes * MIN);
  const spanMs = now - spanStart;
  const recent = inWin.filter((e) => e.ts >= spanStart);
  let burn: WindowReport["burn"] = { costPerHour: 0, tokensPerHour: 0, percentPerHour: null, basedOnMinutes: Math.round(spanMs / MIN), source: "none", averagePercentPerHour: null };
  if (active && spanMs >= 5 * MIN && recent.length) {
    const hrs = spanMs / H;
    burn.costPerHour = Math.round((sum(recent, (e) => e.cost) / hrs) * 1e4) / 1e4;
    burn.tokensPerHour = Math.round(sum(recent, tokensOf) / hrs);
    burn.source = "usage";
  }
  // 1) the tool's own readings moving over time are the most honest burn rate
  if (active && basis === "real") {
    const pts = mine.filter((s) => start != null && s.ts >= Math.max(start, spanStart));
    if (pts.length >= 2 && pts.at(-1)!.ts - pts[0].ts >= 10 * MIN && now - pts.at(-1)!.ts < 15 * MIN) {
      burn.percentPerHour = Math.max(0, ((pts.at(-1)!.usedPercent - pts[0].usedPercent) / (pts.at(-1)!.ts - pts[0].ts)) * H);
      burn.source = "snapshots";
    }
  }
  // 2) otherwise recent usage converted with your limit or the calibration
  if (active && burn.percentPerHour == null && burn.source === "usage") {
    const hrs = spanMs / H;
    if (basis === "configured" && limit) {
      const per = limit.unit === "usd" ? burn.costPerHour : limit.unit === "tokens" ? burn.tokensPerHour : sum(recent, (e) => e.requests) / hrs;
      burn.percentPerHour = (per / limit.value) * 100;
    } else if (factor) burn.percentPerHour = burn.costPerHour * factor;
  }
  if (active && burn.percentPerHour == null && usedPercent != null && burn.source === "none") burn.percentPerHour = 0;
  if (burn.percentPerHour != null) burn.percentPerHour = Math.round(burn.percentPerHour * 100) / 100;
  // Long windows include nights and weekends: project them with the average pace so far, not the last hour.
  const projectionPace: WindowReport["projectionPace"] = kind === "5h" ? "recent" : "average";
  if (active && start != null && usedPercent != null && now - start >= 30 * MIN) burn.averagePercentPerHour = Math.round((usedPercent / ((now - start) / H)) * 100) / 100;
  const pace = projectionPace === "recent" ? burn.percentPerHour : burn.averagePercentPerHour;

  const projection: WindowReport["projection"] = { hitsLimitAt: null, beforeReset: null, percentAtReset: null };
  const limitReached = !!(snapInWindow?.limitReached) || (usedPercent != null && usedPercent >= 100);
  if (usedPercent != null && active) {
    if (usedPercent >= 100) { projection.hitsLimitAt = snapInWindow?.ts ?? now; projection.beforeReset = true; }
    else if (pace && pace > 0) {
      const hit = now + ((100 - usedPercent) / pace) * H;
      projection.hitsLimitAt = Math.round(hit);
      if (resetsAt) {
        projection.beforeReset = hit < resetsAt;
        projection.percentAtReset = Math.round(Math.min(999, usedPercent + pace * ((resetsAt - now) / H)) * 10) / 10;
      }
    }
  }

  let series: [number, number][] = [];
  if (active && start != null && usedPercent != null) {
    if (basis === "real") {
      series = mine.filter((s) => s.ts >= start!).map((s) => [s.ts, s.usedPercent] as [number, number]);
      if (usedPercent !== series.at(-1)?.[1]) series.push([now, usedPercent]);
    } else {
      let cum = 0; const step = Math.max(1, Math.ceil(inWin.length / 150));
      const conv = (c: number, t: number, r: number) => basis === "calibrated" ? c * (factor ?? 0) : limit?.unit === "usd" ? (c / limit.value) * 100 : limit?.unit === "tokens" ? (t / limit.value) * 100 : limit ? (r / limit.value) * 100 : 0;
      let tok = 0, req = 0;
      series.push([start, 0]);
      inWin.forEach((e, i) => { cum += e.cost; tok += tokensOf(e); req += e.requests; if (i % step === 0 || i === inWin.length - 1) series.push([e.ts, Math.round(conv(cum, tok, req) * 10) / 10]); });
    }
    if (series.length > 300) { const k = Math.ceil(series.length / 300); series = series.filter((_, i) => i % k === 0 || i === series.length - 1); }
  }

  const label = kind === "5h" ? "5-hour window" : kind === "weekly" ? "Weekly" : kind === "daily" ? "Today" : (latest?.windowMinutes ?? 0) / 60 + "h window";
  return {
    agent, window: kind, label, basis, basisNote: notes.join("; "),
    start, resetsAt, resetKnown, active, usedPercent,
    snapshotPercent: snapInWindow?.usedPercent ?? null, snapshotAgeMs: snapInWindow ? now - snapInWindow.ts : null,
    limitReached, usage, limit, burn, projectionPace, projection, series,
    top: {
      projects: consumers(inWin, (e) => e.project || "?", (e) => projectLabel(e.project)),
      sessions: consumers(inWin, (e) => e.sessionId, (e) => projectLabel(e.project) + " " + e.sessionId.slice(0, 8)),
      models: consumers(inWin, (e) => modelLabel(e.model), (e) => modelLabel(e.model)),
    },
  };
}

export function buildReport(input: BuildInput): Report {
  const { config, now } = input;
  const agents: AgentReport[] = [];
  for (const agent of ["claude", "codex", "gemini"] as Agent[]) {
    const cfg = agent === "gemini" ? config.gemini : config[agent];
    if (cfg.enabled === false) continue;
    const events = input.events.filter((e) => e.agent === agent && e.ts <= now);
    let snaps = input.snapshots.filter((s) => s.agent === agent && s.ts <= now);
    const warnings: string[] = [];
    if (agent === "codex") {
      const ids = new Map<string, number>();
      for (const s of snaps) ids.set(s.limitId, (ids.get(s.limitId) ?? 0) + 1);
      const main = ids.has("codex") ? "codex" : [...ids.entries()].sort((a, b) => b[1] - a[1])[0]?.[0];
      if (ids.size > 1) warnings.push("Codex also reported limits for: " + [...ids.keys()].filter((k) => k !== main).join(", ") + " (not shown)");
      snaps = snaps.filter((s) => s.limitId === main);
    }
    const guessed = new Set(events.filter((e) => e.priceGuessed).map((e) => e.model || "(unknown)"));
    if (guessed.size) warnings.push("No exact price row for " + [...guessed].slice(0, 4).join(", ") + "; weighted with the nearest model family. Add a pricing override for exact shares.");
    const kinds: WindowKind[] = agent === "gemini" ? ["daily"] : ["5h", "weekly"];
    if (agent === "codex") for (const s of snaps) if (!kinds.includes(s.window)) kinds.push(s.window);
    const found = input.files[agent] > 0 || snaps.length > 0;
    const windows = found ? kinds.map((k) => buildWindow(agent, k, events, snaps, config, now)) : [];
    const plan = (agent !== "gemini" && config[agent].plan) || snaps.filter((s) => s.plan).at(-1)?.plan || null;
    if (agent === "claude" && found && !snaps.length) warnings.push("Claude Code does not write quota % to its logs. Run 'headroom init --statusline' to capture the real numbers.");
    agents.push({ agent, name: AGENT_NAMES[agent], found, files: input.files[agent], plan, lastActivity: events.at(-1)?.ts ?? snaps.at(-1)?.ts ?? null, windows, warnings });
  }
  return { tool: "headroom", version: input.version, generatedAt: now, timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone, agents, sampleData: !!input.sampleData };
}
