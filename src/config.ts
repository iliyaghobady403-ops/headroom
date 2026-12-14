import { readFileSync, existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { PriceRow } from "./pricing.ts";

/**
 * Your plan limits. Anthropic, OpenAI and Google do not publish token budgets for the subscription
 * windows, so headroom ships NO limit numbers: every limit below defaults to null (unknown).
 * Percentages come, in order of preference, from:
 *   1. the tool's own reading (Codex rollout files; Claude Code statusline capture),
 *   2. calibration learned from those readings in earlier windows,
 *   3. a limit you set here, in API-equivalent USD or tokens.
 */
export interface WindowLimit { usd?: number | null; tokens?: number | null }
export interface AgentConfig {
  enabled?: boolean;
  plan?: string | null;
  fiveHour?: WindowLimit;
  weekly?: WindowLimit;
  /** Weekly reset: "thu 09:00" (local time) or an ISO timestamp of any past/future reset, e.g. "2026-12-17T09:00:00+01:00". */
  weeklyReset?: string | null;
  /** Override the log folders. */
  dirs?: string[];
}
export interface GeminiConfig extends Omit<AgentConfig, "fiveHour" | "weekly" | "weeklyReset"> {
  /** Requests per day for your tier, if you know it. */
  dailyRequests?: number | null;
  /** IANA zone in which the daily quota resets (midnight). */
  resetTimeZone?: string;
}
export interface Config {
  claude: AgentConfig;
  codex: AgentConfig;
  gemini: GeminiConfig;
  /** How far back to read logs (days). Must cover the weekly window plus calibration history. */
  lookbackDays: number;
  /** Minutes of recent activity used for the burn rate. */
  burnMinutes: number;
  /** Claude 5h window start when no real reading exists: "exact" (first message, per Anthropic's help page) or "hour" (floored, like some older tools). */
  blockStart: "exact" | "hour";
  pricing: Partial<PriceRow>[];
  statuslineFile: string;
}

export function headroomHome(env = process.env): string {
  return env.HEADROOM_HOME || join(homedir(), ".headroom");
}

export function configPath(env = process.env): string {
  if (env.HEADROOM_CONFIG) return env.HEADROOM_CONFIG;
  const xdg = env.XDG_CONFIG_HOME || join(homedir(), ".config");
  return join(xdg, "headroom", "config.json");
}

export function defaultConfig(env = process.env): Config {
  return {
    claude: { enabled: true, plan: null, fiveHour: { usd: null, tokens: null }, weekly: { usd: null, tokens: null }, weeklyReset: null },
    codex: { enabled: true, plan: null, fiveHour: { usd: null, tokens: null }, weekly: { usd: null, tokens: null }, weeklyReset: null },
    gemini: { enabled: true, plan: null, dailyRequests: null, resetTimeZone: "America/Los_Angeles" },
    lookbackDays: 21,
    burnMinutes: 60,
    blockStart: "exact",
    pricing: [],
    statuslineFile: join(headroomHome(env), "claude-statusline.jsonl"),
  };
}

function merge<T>(base: T, over: any): T {
  if (!over || typeof over !== "object" || Array.isArray(over)) return base;
  const out: any = Array.isArray(base) ? [...(base as any)] : { ...base };
  for (const [k, v] of Object.entries(over)) {
    if (k.startsWith("_")) continue; // comments
    const b = (base as any)[k];
    out[k] = b && typeof b === "object" && !Array.isArray(b) && v && typeof v === "object" && !Array.isArray(v) ? merge(b, v) : v;
  }
  return out;
}

export function loadConfig(path = configPath(), env = process.env): { config: Config; path: string; loaded: boolean; error?: string } {
  const base = defaultConfig(env);
  if (!existsSync(path)) return { config: base, path, loaded: false };
  try {
    const raw = JSON.parse(readFileSync(path, "utf8"));
    return { config: merge(base, raw), path, loaded: true };
  } catch (e) {
    return { config: base, path, loaded: false, error: "Could not read " + path + ": " + (e as Error).message };
  }
}

export function configTemplate(): string {
  return JSON.stringify({
    _readme: "headroom ships no plan limits: vendors do not publish them. Leave a limit null to rely on the tool's own readings (Codex logs it; for Claude Code run 'headroom init --statusline'). Set usd (API-equivalent dollars at list price) or tokens only if you have measured your own plan.",
    claude: { plan: null, fiveHour: { usd: null, tokens: null }, weekly: { usd: null, tokens: null }, weeklyReset: null, _weeklyResetExample: "thu 09:00" },
    codex: { plan: null, fiveHour: { usd: null, tokens: null }, weekly: { usd: null, tokens: null }, weeklyReset: null },
    gemini: { dailyRequests: null, resetTimeZone: "America/Los_Angeles" },
    lookbackDays: 21,
    burnMinutes: 60,
    blockStart: "exact",
    pricing: [],
  }, null, 2) + "\n";
}
