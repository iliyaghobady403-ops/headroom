export type Agent = "claude" | "codex" | "gemini";

/** One billed model response, normalised across tools. */
export interface UsageEvent {
  agent: Agent;
  ts: number; // epoch ms
  sessionId: string;
  project: string; // absolute cwd when known
  model: string;
  input: number; // uncached input tokens
  output: number; // output tokens (incl. reasoning where the tool folds it in)
  cacheRead: number;
  cacheWrite: number;
  /** API-equivalent USD at list prices. The weighting unit used to split a window between consumers. */
  cost: number;
  /** true when the model had no exact price row and a family fallback was used. */
  priceGuessed: boolean;
  /** Gemini counts requests too. */
  requests: number;
  /** de-duplication key when the source can repeat a response (Claude Code). */
  key?: string;
}

/** A quota reading the tool itself reported (Codex rollout files, Claude Code statusline JSON). */
export interface Snapshot {
  agent: Agent;
  ts: number;
  limitId: string; // "codex", "claude", ...
  window: WindowKind;
  windowMinutes: number;
  usedPercent: number;
  resetsAt: number; // epoch ms, 0 when unknown
  plan?: string;
  limitReached?: boolean;
  source: "codex-rollout" | "claude-statusline";
}

export type WindowKind = "5h" | "weekly" | "daily" | "other";

export interface Consumer {
  key: string;
  label: string;
  cost: number;
  tokens: number;
  share: number; // 0..1 of the window's weighted usage
  events: number;
}

export interface WindowReport {
  agent: Agent;
  window: WindowKind;
  label: string;
  /** "real" = the tool's own % (possibly topped up with usage since), "calibrated" = derived from earlier real readings, "configured" = your configured limit, "none" = no % possible. */
  basis: "real" | "calibrated" | "configured" | "none";
  basisNote: string;
  start: number | null;
  resetsAt: number | null;
  resetKnown: boolean;
  active: boolean;
  usedPercent: number | null;
  snapshotPercent: number | null;
  snapshotAgeMs: number | null;
  limitReached: boolean;
  usage: { cost: number; tokens: number; input: number; output: number; cacheRead: number; cacheWrite: number; events: number; requests: number };
  limit: { value: number; unit: "usd" | "tokens" | "requests" } | null;
  burn: { costPerHour: number; tokensPerHour: number; percentPerHour: number | null; basedOnMinutes: number; source: "snapshots" | "usage" | "none"; averagePercentPerHour: number | null };
  /** Which pace the projection uses: the recent burn (5h) or the window-average pace including idle time (weekly/daily). */
  projectionPace: "recent" | "average";
  projection: { hitsLimitAt: number | null; beforeReset: boolean | null; percentAtReset: number | null };
  top: { projects: Consumer[]; sessions: Consumer[]; models: Consumer[] };
  /** [epoch ms, percent] points across the window, for charts. Empty when no % is known. */
  series: [number, number][];
}

export interface AgentReport {
  agent: Agent;
  name: string;
  found: boolean;
  files: number;
  plan: string | null;
  lastActivity: number | null;
  windows: WindowReport[];
  warnings: string[];
}

export interface Report {
  tool: "headroom";
  version: string;
  generatedAt: number;
  timeZone: string;
  agents: AgentReport[];
  sampleData: boolean;
}
