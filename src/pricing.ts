/**
 * API list prices in USD per 1M tokens. headroom uses them only as a *weight* so one window can be
 * split fairly between projects, sessions and models (an Opus output token costs the quota far more
 * than a cached Haiku read). They are not your bill. Override any row in the config file.
 */
export interface PriceRow { id: string; input: number; output: number; cacheRead: number; cacheWrite: number }

export const PRICE_TABLE: PriceRow[] = [
  { id: "claude-opus-4-5", input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 },
  { id: "claude-opus-4", input: 15, output: 75, cacheRead: 1.5, cacheWrite: 18.75 },
  { id: "claude-sonnet-4", input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
  { id: "claude-haiku-4-5", input: 1, output: 5, cacheRead: 0.1, cacheWrite: 1.25 },
  { id: "claude-3-5-haiku", input: 0.8, output: 4, cacheRead: 0.08, cacheWrite: 1 },
  { id: "gpt-5-nano", input: 0.05, output: 0.4, cacheRead: 0.005, cacheWrite: 0 },
  { id: "gpt-5-mini", input: 0.25, output: 2, cacheRead: 0.025, cacheWrite: 0 },
  { id: "gpt-5", input: 1.25, output: 10, cacheRead: 0.125, cacheWrite: 0 },
  { id: "o4-mini", input: 1.1, output: 4.4, cacheRead: 0.275, cacheWrite: 0 },
  { id: "o3", input: 2, output: 8, cacheRead: 0.5, cacheWrite: 0 },
  { id: "codex-mini", input: 1.5, output: 6, cacheRead: 0.375, cacheWrite: 0 },
  { id: "gemini-3-pro", input: 2, output: 12, cacheRead: 0.2, cacheWrite: 0 },
  { id: "gemini-2.5-pro", input: 1.25, output: 10, cacheRead: 0.31, cacheWrite: 0 },
  { id: "gemini-2.5-flash-lite", input: 0.1, output: 0.4, cacheRead: 0.025, cacheWrite: 0 },
  { id: "gemini-2.5-flash", input: 0.3, output: 2.5, cacheRead: 0.075, cacheWrite: 0 },
];

/** Exact-ish aliases first; family fallbacks after them are flagged as guesses. */
const ALIASES: [RegExp, string, boolean][] = [
  [/opus-4[-.]5/, "claude-opus-4-5", false],
  [/opus-4(?![-.]?\d)|opus-4[-.]1|claude-opus-4-\d{8}/, "claude-opus-4", false],
  [/sonnet-4|sonnet-3[-.][57]|3[-.][57]-sonnet/, "claude-sonnet-4", false],
  [/haiku-4/, "claude-haiku-4-5", false],
  [/3[-.]5-haiku|haiku-3/, "claude-3-5-haiku", false],
  [/gpt-5(\.\d)?-nano/, "gpt-5-nano", false],
  [/gpt-5(\.\d)?(-codex)?-mini/, "gpt-5-mini", false],
  [/gpt-5/, "gpt-5", false],
  [/codex-mini/, "codex-mini", false],
  [/o4-mini/, "o4-mini", false],
  [/(^|[^a-z])o3/, "o3", false],
  [/gemini-3/, "gemini-3-pro", false],
  [/gemini-2\.5-pro/, "gemini-2.5-pro", false],
  [/gemini-2\.5-flash-lite/, "gemini-2.5-flash-lite", false],
  [/gemini-2\.5-flash/, "gemini-2.5-flash", false],
  // family fallbacks for models newer than this table
  [/opus|fable/, "claude-opus-4-5", true],
  [/sonnet/, "claude-sonnet-4", true],
  [/haiku/, "claude-haiku-4-5", true],
  [/claude/, "claude-sonnet-4", true],
  [/gpt-\d+(\.\d+)?-(nano)/, "gpt-5-nano", true],
  [/gpt-\d+(\.\d+)?-.*mini/, "gpt-5-mini", true],
  [/gpt|codex|^o\d/, "gpt-5", true],
  [/gemini.*flash/, "gemini-2.5-flash", true],
  [/gemini/, "gemini-3-pro", true],
];

export interface PriceHit { row: PriceRow; guessed: boolean }

export class Pricing {
  private rows = new Map<string, PriceRow>();
  private custom: PriceRow[] = [];
  constructor(overrides: Partial<PriceRow>[] = []) {
    for (const r of PRICE_TABLE) this.rows.set(r.id, { ...r });
    for (const o of overrides) {
      if (!o || typeof o.id !== "string") continue;
      const base = this.rows.get(o.id) ?? { id: o.id, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
      const row: PriceRow = { ...base };
      for (const k of ["input", "output", "cacheRead", "cacheWrite"] as const) {
        const v = Number(o[k]);
        if (o[k] !== undefined && Number.isFinite(v) && v >= 0) row[k] = v;
      }
      this.rows.set(o.id, row);
      this.custom.push(row);
    }
  }
  resolve(model: string | undefined): PriceHit | undefined {
    if (!model) return undefined;
    const m = model.toLowerCase().replace(/^(anthropic|openai|google|models)\//, "").trim();
    for (const r of this.custom) if (m === r.id || m.startsWith(r.id)) return { row: r, guessed: false };
    const exact = this.rows.get(m);
    if (exact) return { row: exact, guessed: false };
    for (const [re, id, guessed] of ALIASES) if (re.test(m)) return { row: this.rows.get(id)!, guessed };
    return undefined;
  }
  /** Returns [usd, guessed]. Unknown model families cost 0 and are reported as guessed. */
  cost(model: string | undefined, u: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number }): [number, boolean] {
    const hit = this.resolve(model);
    if (!hit) return [0, true];
    const r = hit.row;
    const usd = ((u.input || 0) * r.input + (u.output || 0) * r.output + (u.cacheRead || 0) * r.cacheRead + (u.cacheWrite || 0) * r.cacheWrite) / 1e6;
    return [Math.round(usd * 1e7) / 1e7, hit.guessed];
  }
}
