import type { Agent, Snapshot, UsageEvent, WindowKind } from "./types.ts";
import type { Pricing } from "./pricing.ts";

/**
 * Line-oriented parsers. Each one keeps its own per-file state so a file can be fed incrementally
 * (only the bytes appended since the last scan), which keeps the live view cheap on multi-GB logs.
 */
export interface Sink { events: UsageEvent[]; snapshots: Snapshot[] }
export interface LineParser { line(text: string): void }

export function safeJson(line: string): any {
  const t = line.trim();
  if (!t || t[0] !== "{") return undefined;
  try { return JSON.parse(t); } catch { return undefined; }
}

export function toMs(v: unknown, fallback = 0): number {
  if (typeof v === "number" && Number.isFinite(v)) return v < 1e12 ? Math.round(v * 1000) : v;
  if (typeof v === "string" && v) {
    if (/^\d+(\.\d+)?$/.test(v)) return toMs(Number(v), fallback);
    const n = Date.parse(v); if (!Number.isNaN(n)) return n;
  }
  return fallback;
}

const n = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0);

export function windowKindFromMinutes(min: number): WindowKind {
  if (Math.abs(min - 300) <= 1) return "5h";
  if (Math.abs(min - 10080) <= 5) return "weekly";
  if (Math.abs(min - 1440) <= 2) return "daily";
  return "other";
}

function event(agent: Agent, pricing: Pricing, base: Omit<UsageEvent, "agent" | "cost" | "priceGuessed" | "requests"> & { requests?: number }, key?: string): UsageEvent & { key?: string } {
  const [cost, guessed] = pricing.cost(base.model, base);
  return { agent, ...base, requests: base.requests ?? 1, cost, priceGuessed: guessed, key };
}

// ─── Claude Code: ~/.claude/projects/<encoded-cwd>/<session>.jsonl (+ <session>/subagents/*.jsonl) ───
export function claudeParser(sink: Sink, pricing: Pricing, ctx: { sessionId: string; project: string }): LineParser {
  let cwd = "";
  return {
    line(text) {
      if (!text.includes('"usage"') && !text.includes('"cwd"')) return;
      const o = safeJson(text);
      if (!o || typeof o !== "object") return;
      if (typeof o.cwd === "string" && o.cwd) cwd = o.cwd;
      const msg = o.message;
      if (o.type !== "assistant" || !msg || typeof msg !== "object" || !msg.usage) return;
      const model = typeof msg.model === "string" ? msg.model : "";
      if (model === "<synthetic>") return; // local error stubs, not billed
      const u = msg.usage;
      const ts = toMs(o.timestamp);
      if (!ts) return;
      // Claude Code writes one line per content block of the same API message, each repeating usage.
      const key = msg.id ? "claude:" + msg.id + ":" + (o.requestId ?? "") : undefined;
      sink.events.push(event("claude", pricing, {
        ts, sessionId: String(o.sessionId ?? ctx.sessionId), project: cwd || ctx.project, model,
        input: n(u.input_tokens), output: n(u.output_tokens), cacheRead: n(u.cache_read_input_tokens), cacheWrite: n(u.cache_creation_input_tokens),
      }, key));
    },
  };
}

// ─── Codex CLI: ~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl ───
export function codexParser(sink: Sink, pricing: Pricing, ctx: { sessionId: string; project: string }): LineParser {
  let model = "", cwd = ctx.project, sessionId = ctx.sessionId, lastTotal = -1;
  return {
    line(text) {
      const o = safeJson(text);
      if (!o || typeof o !== "object") return;
      const p = o.payload ?? {};
      const ts = toMs(o.timestamp);
      if (o.type === "session_meta") {
        if (p.id) sessionId = String(p.id);
        if (p.cwd) cwd = String(p.cwd);
        if (p.model) model = String(p.model);
        return;
      }
      if (o.type === "turn_context") {
        if (p.model) model = String(p.model);
        if (p.cwd) cwd = String(p.cwd);
        return;
      }
      if (o.type !== "event_msg" || p.type !== "token_count" || !ts) return;
      const info = p.info;
      if (info && info.last_token_usage) {
        const total = Number(info.total_token_usage?.total_tokens ?? NaN);
        // Codex re-emits token_count when only the rate limits changed; count usage once per new total.
        if (!(Number.isFinite(total) && total === lastTotal)) {
          if (Number.isFinite(total)) lastTotal = total;
          const l = info.last_token_usage;
          const cached = n(l.cached_input_tokens);
          sink.events.push(event("codex", pricing, {
            ts, sessionId, project: cwd, model,
            input: Math.max(0, n(l.input_tokens) - cached), output: n(l.output_tokens), cacheRead: cached, cacheWrite: n(l.cache_write_input_tokens),
          }));
        }
      }
      const rl = p.rate_limits;
      if (rl && typeof rl === "object") {
        const limitId = String(rl.limit_id ?? "codex");
        for (const slot of ["primary", "secondary"] as const) {
          const w = rl[slot];
          if (!w || typeof w.used_percent !== "number") continue;
          const minutes = Number(w.window_minutes) || (slot === "primary" ? 300 : 10080);
          sink.snapshots.push({
            agent: "codex", ts, limitId, window: windowKindFromMinutes(minutes), windowMinutes: minutes,
            usedPercent: w.used_percent, resetsAt: w.resets_at ? toMs(w.resets_at) : (typeof w.resets_in_seconds === "number" ? ts + w.resets_in_seconds * 1000 : 0),
            plan: rl.plan_type ? String(rl.plan_type) : undefined,
            limitReached: rl.rate_limit_reached_type != null && rl.rate_limit_reached_type !== false,
            source: "codex-rollout",
          });
        }
      }
    },
  };
}

// ─── Gemini CLI: ~/.gemini/tmp/<project>/chats/session-*.jsonl (legacy: one .json document) ───
/** Gemini records can be patched later (same id), so the whole file is parsed and the last version of each message wins. */
export function parseGeminiFile(text: string, pricing: Pricing, ctx: { sessionId: string; project: string }): UsageEvent[] {
  const byId = new Map<string, any>();
  let sessionId = ctx.sessionId;
  let fallback = 0;
  const visit = (m: any) => {
    if (!m || typeof m !== "object") return;
    if (m.sessionId && !sessionId) sessionId = String(m.sessionId);
    if (Array.isArray(m.messages)) { if (m.sessionId) sessionId = String(m.sessionId); for (const x of m.messages) visit(x); return; }
    for (const k of ["message", "record", "patch", "value"]) if (m[k] && typeof m[k] === "object") visit(m[k]);
    if (m.tokens && typeof m.tokens === "object" && (m.type === "gemini" || m.model)) {
      const id = String(m.id ?? "auto-" + byId.size);
      byId.set(id, { ...(byId.get(id) ?? {}), ...m });
    }
  };
  const trimmed = text.trimStart();
  if (trimmed.startsWith("{") && !trimmed.includes("\n{")) visit(safeJson(trimmed));
  else for (const line of text.split(/\r?\n/)) { const o = safeJson(line); if (o) { if (o.sessionId) sessionId = String(o.sessionId); visit(o); } }
  const out: UsageEvent[] = [];
  for (const m of byId.values()) {
    const t = m.tokens;
    const ts = toMs(m.timestamp, fallback); fallback = ts;
    if (!ts) continue;
    const cached = n(t.cached);
    out.push(event("gemini", pricing, {
      ts, sessionId: sessionId || ctx.sessionId, project: ctx.project, model: String(m.model ?? ""),
      input: Math.max(0, n(t.input) - cached), output: n(t.output) + n(t.thoughts), cacheRead: cached, cacheWrite: 0, requests: 1,
    }));
  }
  return out;
}

// ─── headroom's own capture of Claude Code statusline JSON (rate_limits.five_hour / seven_day) ───
export function claudeStatuslineParser(sink: Sink): LineParser {
  return {
    line(text) {
      const o = safeJson(text);
      if (!o || typeof o !== "object") return;
      const ts = toMs(o.ts);
      const rl = o.rate_limits;
      if (!ts || !rl || typeof rl !== "object") return;
      const add = (k: string, window: WindowKind, minutes: number) => {
        const w = rl[k];
        if (!w || typeof w.used_percentage !== "number") return;
        sink.snapshots.push({ agent: "claude", ts, limitId: "claude", window, windowMinutes: minutes, usedPercent: w.used_percentage, resetsAt: w.resets_at ? toMs(w.resets_at) : 0, limitReached: w.used_percentage >= 100, source: "claude-statusline" });
      };
      add("five_hour", "5h", 300);
      add("seven_day", "weekly", 10080);
    },
  };
}
