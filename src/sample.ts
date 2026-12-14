import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/**
 * Writes clearly synthetic, realistic-shaped logs for Claude Code, Codex and Gemini CLI into a folder.
 * Used by 'headroom demo', the README screenshots and the tests. Deterministic for a given 'now'.
 */
const H = 3_600_000, MIN = 60_000;

function rng(seed: number) { return () => { seed = (seed * 1664525 + 1013904223) % 4294967296; return seed / 4294967296; }; }

export interface SampleDirs { claude: string; codex: string; gemini: string; statusline: string; home: string }

export function writeSample(root: string, now: number): SampleDirs {
  const r = rng(42);
  const dirs: SampleDirs = {
    home: root,
    claude: join(root, ".claude", "projects"),
    codex: join(root, ".codex", "sessions"),
    gemini: join(root, ".gemini", "tmp"),
    statusline: join(root, ".headroom", "claude-statusline.jsonl"),
  };
  // ── Claude Code ──
  const claudeProjects = [
    { cwd: "/home/sample/src/api-gateway", weight: 0.55, model: "claude-opus-4-5-20251101" },
    { cwd: "/home/sample/src/checkout-web", weight: 0.3, model: "claude-sonnet-4-5-20250929" },
    { cwd: "/home/sample/dotfiles", weight: 0.15, model: "claude-haiku-4-5-20251001" },
  ];
  const opusRate = { in: 5, out: 25, cr: 0.5, cw: 6.25 };
  const rates: Record<string, typeof opusRate> = {
    "claude-opus-4-5-20251101": opusRate,
    "claude-sonnet-4-5-20250929": { in: 3, out: 15, cr: 0.3, cw: 3.75 },
    "claude-haiku-4-5-20251001": { in: 1, out: 5, cr: 0.1, cw: 1.25 },
  };
  const FACTOR = 5.2; // % of the 5h window per API-equivalent dollar in this fictional plan
  const WFACTOR = 0.42; // weekly
  type Ev = { ts: number; p: number; cost: number; u: any; model: string };
  const evs: Ev[] = [];
  // current 5h window opened 2h50m ago; one earlier window yesterday and one 3 days ago for calibration
  const windows = [now - 2 * H - 50 * MIN, now - 26 * H, now - 74 * H];
  for (const [wi, ws] of windows.entries()) {
    const end = wi === 0 ? now - 2 * MIN : ws + 3.5 * H;
    let t = ws;
    while (t < end) {
      const roll = r();
      const p = roll < claudeProjects[0].weight ? 0 : roll < claudeProjects[0].weight + claudeProjects[1].weight ? 1 : 2;
      const model = claudeProjects[p].model;
      // the last 40 minutes of the current window run hot on Opus
      const hot = wi === 0 && t > now - 40 * MIN;
      const u = { input_tokens: Math.round(3 + r() * 40), cache_creation_input_tokens: Math.round(r() * 6000), cache_read_input_tokens: Math.round(20000 + r() * (hot ? 120000 : 60000)), output_tokens: Math.round(150 + r() * (hot ? 2600 : 1100)) };
      const k = rates[model];
      const cost = (u.input_tokens * k.in + u.output_tokens * k.out + u.cache_read_input_tokens * k.cr + u.cache_creation_input_tokens * k.cw) / 1e6;
      evs.push({ ts: t, p: hot ? 0 : p, cost, u, model: hot ? claudeProjects[0].model : model });
      t += (hot ? 25 : 55) * 1000 + r() * (hot ? 35 : 120) * 1000;
    }
  }
  const sessions = new Map<string, string[]>();
  let msg = 0;
  for (const e of evs) {
    const proj = claudeProjects[e.p];
    const sid = "5ample" + String(e.p) + "-" + Math.floor((e.ts - (now - 100 * H)) / (4 * H)).toString().padStart(2, "0") + "aa-4bb1-8cc2-sampledata00";
    const folder = proj.cwd.replace(/[\/]/g, "-");
    const file = join(dirs.claude, folder, sid + ".jsonl");
    const lines = sessions.get(file) ?? [];
    const ts = new Date(e.ts).toISOString();
    const id = "msg_sample" + (msg++).toString(36);
    if (!lines.length) lines.push(JSON.stringify({ type: "user", sessionId: sid, cwd: proj.cwd, version: "2.1.300", timestamp: new Date(e.ts - 4000).toISOString(), message: { role: "user", content: "Sample prompt (synthetic data)" } }));
    const base = { type: "assistant", sessionId: sid, cwd: proj.cwd, version: "2.1.300", gitBranch: "main", requestId: "req_" + id, timestamp: ts };
    // Claude Code splits one response into several lines that repeat the same usage block
    lines.push(JSON.stringify({ ...base, uuid: id + "a", message: { id, type: "message", role: "assistant", model: e.model, content: [{ type: "thinking", thinking: "" }], usage: { ...e.u, service_tier: "standard" } } }));
    lines.push(JSON.stringify({ ...base, uuid: id + "b", message: { id, type: "message", role: "assistant", model: e.model, content: [{ type: "tool_use", id: "toolu_" + id, name: "Edit", input: { file_path: proj.cwd + "/src/index.ts" } }], usage: { ...e.u, service_tier: "standard" } } }));
    sessions.set(file, lines);
  }
  for (const [file, lines] of sessions) { mkdirSync(join(file, ".."), { recursive: true }); writeFileSync(file, lines.join("\n") + "\n"); }

  // statusline capture: real readings every ~10 minutes while active
  const snaps: string[] = [];
  const weeklyReset = now + 2 * 24 * H + 6 * H + 20 * MIN;
  for (const [wi, ws] of windows.entries()) {
    let cum = 0, next = ws + 8 * MIN;
    const list = evs.filter((e) => e.ts >= ws && e.ts < ws + 5 * H);
    for (const e of list) {
      cum += e.cost;
      if (e.ts >= next) {
        next = e.ts + 10 * MIN;
        const weekCum = evs.filter((x) => x.ts <= e.ts && x.ts > weeklyReset - 168 * H).reduce((a, x) => a + x.cost, 0);
        snaps.push(JSON.stringify({ ts: e.ts, session_id: "sample", rate_limits: { five_hour: { used_percentage: Math.round(cum * FACTOR * 10) / 10, resets_at: Math.floor((ws + 5 * H) / 1000) }, seven_day: { used_percentage: Math.round(weekCum * WFACTOR * 10) / 10, resets_at: Math.floor(weeklyReset / 1000) } } }));
      }
      void wi;
    }
  }
  mkdirSync(join(dirs.statusline, ".."), { recursive: true });
  writeFileSync(dirs.statusline, snaps.join("\n") + "\n");

  // ── Codex ──
  const day = new Date(now - 90 * MIN);
  const cdir = join(dirs.codex, String(day.getUTCFullYear()), String(day.getUTCMonth() + 1).padStart(2, "0"), String(day.getUTCDate()).padStart(2, "0"));
  mkdirSync(cdir, { recursive: true });
  const cw = now - 3 * H - 10 * MIN; // codex 5h window started earlier
  const cl: string[] = [];
  const cstart = now - 95 * MIN;
  const sid = "019b-sample-7000-a000-codexsample01";
  cl.push(JSON.stringify({ timestamp: new Date(cstart).toISOString(), type: "session_meta", payload: { id: sid, timestamp: new Date(cstart).toISOString(), cwd: "/home/sample/src/billing-worker", originator: "codex_cli_rs", cli_version: "0.177.0", model_provider: "openai" } }));
  cl.push(JSON.stringify({ timestamp: new Date(cstart + 1000).toISOString(), type: "turn_context", payload: { cwd: "/home/sample/src/billing-worker", model: "gpt-5.1-codex", approval_policy: "on-request" } }));
  let total = { input_tokens: 0, cached_input_tokens: 0, output_tokens: 0, reasoning_output_tokens: 0, total_tokens: 0 };
  let p5 = 38, pw = 21;
  for (let t = cstart + 30_000; t < now - 3 * MIN; t += 70_000 + r() * 90_000) {
    const inp = Math.round(30000 + r() * 40000), cached = Math.round(inp * (0.75 + r() * 0.2)), out = Math.round(300 + r() * 1800);
    const last = { input_tokens: inp, cached_input_tokens: cached, output_tokens: out, reasoning_output_tokens: Math.round(out * 0.4), total_tokens: inp + out };
    total = { input_tokens: total.input_tokens + inp, cached_input_tokens: total.cached_input_tokens + cached, output_tokens: total.output_tokens + out, reasoning_output_tokens: total.reasoning_output_tokens + last.reasoning_output_tokens, total_tokens: total.total_tokens + inp + out };
    p5 += 0.45 + r() * 0.5; pw += 0.08 + r() * 0.06;
    const rl = { limit_id: "codex", limit_name: null, primary: { used_percent: Math.round(p5), window_minutes: 300, resets_at: Math.floor((cw + 5 * H) / 1000) }, secondary: { used_percent: Math.round(pw), window_minutes: 10080, resets_at: Math.floor((now + 4 * 24 * H + 2 * H) / 1000) }, credits: { has_credits: false, unlimited: false, balance: "0" }, plan_type: "plus", rate_limit_reached_type: null };
    cl.push(JSON.stringify({ timestamp: new Date(t).toISOString(), type: "event_msg", payload: { type: "token_count", info: { total_token_usage: total, last_token_usage: last, model_context_window: 258400 }, rate_limits: rl } }));
    // Codex re-emits the same totals when only the limits refresh: must not double count
    if (r() < 0.25) cl.push(JSON.stringify({ timestamp: new Date(t + 900).toISOString(), type: "event_msg", payload: { type: "token_count", info: { total_token_usage: total, last_token_usage: last, model_context_window: 258400 }, rate_limits: rl } }));
  }
  writeFileSync(join(cdir, "rollout-" + new Date(cstart).toISOString().slice(0, 19).replace(/:/g, "-") + "-" + sid + ".jsonl"), cl.join("\n") + "\n");

  // ── Gemini CLI ──
  const gdir = join(dirs.gemini, "docs-site", "chats");
  mkdirSync(gdir, { recursive: true });
  const gl: string[] = [JSON.stringify({ sessionId: "gem-sample-01", projectHash: "sample", startTime: new Date(now - 5 * H).toISOString(), lastUpdated: new Date(now - 20 * MIN).toISOString(), kind: "main" })];
  for (let i = 0; i < 46; i++) {
    const t = now - 5 * H + i * 6 * MIN;
    gl.push(JSON.stringify({ id: "u" + i, timestamp: new Date(t).toISOString(), type: "user", content: [{ text: "Sample prompt (synthetic data)" }] }));
    gl.push(JSON.stringify({ id: "g" + i, timestamp: new Date(t + 20_000).toISOString(), type: "gemini", model: i % 3 ? "gemini-3-pro-preview" : "gemini-2.5-flash", content: [{ text: "ok" }], tokens: { input: 9000 + i * 400, output: 500, cached: 6000, thoughts: 200, tool: 0, total: 9700 + i * 400 } }));
  }
  writeFileSync(join(gdir, "session-2026-sample.jsonl"), gl.join("\n") + "\n");
  return dirs;
}
