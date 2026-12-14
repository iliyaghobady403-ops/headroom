import { test } from "node:test";
import assert from "node:assert/strict";
import { buildReport, buildWindow, fiveHourBlocks, nextWeeklyReset, rollForward, nextMidnightIn, calibrate } from "../src/engine.ts";
import { defaultConfig } from "../src/config.ts";
import type { Snapshot, UsageEvent } from "../src/types.ts";
import { LogStore } from "../src/store.ts";
import { fixtureHome } from "./helpers.ts";

const H = 3_600_000, MIN = 60_000;
const T0 = Date.parse("2026-12-10T08:00:00Z");
function ev(ts: number, cost: number, extra: Partial<UsageEvent> = {}): UsageEvent {
  return { agent: "claude", ts, sessionId: "s1", project: "/p/api", model: "claude-opus-4-5", input: 10, output: 100, cacheRead: 1000, cacheWrite: 0, cost, priceGuessed: false, requests: 1, ...extra };
}
function snap(ts: number, used: number, resetsAt: number, window: "5h" | "weekly" = "5h", extra: Partial<Snapshot> = {}): Snapshot {
  return { agent: "claude", ts, limitId: "claude", window, windowMinutes: window === "5h" ? 300 : 10080, usedPercent: used, resetsAt, source: "claude-statusline", ...extra };
}
const cfg = () => defaultConfig({ HEADROOM_HOME: "/nonexistent" });

test("5h blocks open at the first message and last five hours", () => {
  const events = [ev(T0, 1), ev(T0 + 2 * H, 1), ev(T0 + 5 * H + 1, 1), ev(T0 + 11 * H, 1)];
  assert.deepEqual(fiveHourBlocks(events, "exact").map((b) => b.start), [T0, T0 + 5 * H + 1, T0 + 11 * H]);
  const odd = [ev(T0 + 17 * MIN, 1)];
  assert.equal(fiveHourBlocks(odd, "hour")[0].start, T0);
});

test("weekly reset from 'thu 09:00' and from an ISO anchor", () => {
  const now = new Date(2026, 11, 15, 12, 0).getTime(); // Tue 15 Dec 2026 local
  const r = new Date(nextWeeklyReset("thu 09:00", now)!);
  assert.equal(r.getDay(), 4); assert.equal(r.getHours(), 9); assert.equal(r.getDate(), 17);
  const sameDayPast = new Date(nextWeeklyReset("tuesday 08:00", now)!);
  assert.equal(sameDayPast.getDate(), 22, "a reset earlier today means next week");
  const iso = nextWeeklyReset("2026-11-05T09:00:00Z", Date.parse("2026-12-15T00:00:00Z"));
  assert.equal(iso, Date.parse("2026-12-17T09:00:00Z"));
  assert.equal(nextWeeklyReset("someday", now), null);
  assert.equal(rollForward(100, 10, 95), 100);
  assert.equal(rollForward(100, 10, 135), 140);
  assert.equal(rollForward(200, 10, 135), 140);
});

test("daily reset at midnight in the configured zone", () => {
  const now = Date.parse("2026-12-10T20:30:00Z"); // 12:30 in Los Angeles (PST, UTC-8)
  assert.equal(nextMidnightIn("America/Los_Angeles", now), Date.parse("2026-12-11T08:00:00Z"));
  assert.equal(nextMidnightIn("UTC", now), Date.parse("2026-12-11T00:00:00Z"));
});

test("real reading: uses the tool's own %, its reset time, and the readings' slope for burn", () => {
  const reset = T0 + 4 * H;
  const now = T0 + 2 * H;
  const snaps = [snap(T0 + 30 * MIN, 30, reset), snap(T0 + 90 * MIN, 50, reset), snap(T0 + 115 * MIN, 60, reset)];
  const events = [ev(T0 - 50 * MIN, 2), ev(T0 + 60 * MIN, 3), ev(T0 + 100 * MIN, 3)];
  const w = buildWindow("claude", "5h", events, snaps, cfg(), now);
  assert.equal(w.basis, "real");
  assert.equal(w.resetsAt, reset);
  assert.equal(w.resetKnown, true);
  assert.equal(w.start, reset - 5 * H);
  assert.equal(w.usedPercent, 60);
  assert.equal(w.burn.source, "snapshots");
  // readings inside the last 60 min: 50% at +90m and 60% at +115m => 24 %/h
  assert.ok(Math.abs(w.burn.percentPerHour! - 24) < 0.01);
  assert.ok(w.projection.hitsLimitAt! < reset);
  assert.equal(w.projection.beforeReset, true);
  assert.equal(w.top.projects[0].label, "api");
});

test("real reading is topped up with usage logged after it", () => {
  const reset = T0 + 4 * H, now = T0 + 2 * H;
  const snaps = [snap(T0 - 40 * MIN, 10, reset), snap(T0 + 60 * MIN, 30, reset)];
  const events = [ev(T0, 5), ev(T0 + 30 * MIN, 5), ev(T0 + 100 * MIN, 2.5)];
  const w = buildWindow("claude", "5h", events, snaps, cfg(), now);
  // factor from the two readings: (30-10) / (5+5) = 2 %/$  => 30 + 2.5*2 = 35
  assert.equal(w.usedPercent, 35);
  assert.equal(w.snapshotPercent, 30);
});

test("configured limits give a % when no reading exists", () => {
  const c = cfg(); c.claude.fiveHour = { usd: 40 };
  const now = T0 + 60 * MIN;
  const events = [ev(T0, 4), ev(T0 + 30 * MIN, 6)];
  const w = buildWindow("claude", "5h", events, [], c, now);
  assert.equal(w.basis, "configured");
  assert.equal(w.usedPercent, 25);
  assert.equal(w.resetsAt, T0 + 5 * H);
  assert.equal(w.resetKnown, false);
  assert.ok(w.burn.percentPerHour! > 0);
  const c2 = cfg(); c2.claude.fiveHour = { tokens: 2220 };
  assert.equal(buildWindow("claude", "5h", events, [], c2, now).usedPercent, 100);
});

test("calibration learned from an earlier window estimates the current one", () => {
  const prevReset = T0 - 2 * H;
  const old = [ev(prevReset - 4 * H, 10), ev(prevReset - 3 * H, 10)];
  const snaps = [snap(prevReset - 2.5 * H, 40, prevReset)]; // 40% for $20 => 2 %/$
  assert.equal(calibrate(old, snaps, "5h", null), 2);
  const now = T0 + 30 * MIN;
  const events = [...old, ev(T0, 5), ev(T0 + 20 * MIN, 5)];
  const w = buildWindow("claude", "5h", events, snaps, cfg(), now);
  assert.equal(w.basis, "calibrated");
  assert.equal(w.usedPercent, 20);
});

test("no reading, no limit: honest 'no %' with guidance", () => {
  const w = buildWindow("claude", "5h", [ev(T0, 1)], [], cfg(), T0 + 10 * MIN);
  assert.equal(w.usedPercent, null);
  assert.equal(w.basis, "none");
  assert.match(w.basisNote, /statusline/);
  assert.equal(w.projection.hitsLimitAt, null);
});

test("idle 5h window when the last message is older than five hours", () => {
  const w = buildWindow("claude", "5h", [ev(T0, 1)], [], cfg(), T0 + 6 * H);
  assert.equal(w.active, false);
  assert.match(w.basisNote, /idle/);
  assert.equal(w.usage.events, 0);
});

test("weekly projection uses the average pace, not the last hour", () => {
  const reset = T0 + 3 * 24 * H, now = T0;
  const start = reset - 168 * H; // 4 days ago
  const snaps = [snap(now - 50 * MIN, 38, reset, "weekly"), snap(now - 2 * MIN, 40, reset, "weekly")];
  const w = buildWindow("claude", "weekly", [ev(now - 30 * MIN, 1)], snaps, cfg(), now);
  assert.equal(w.projectionPace, "average");
  assert.ok(Math.abs(w.burn.averagePercentPerHour! - 40 / ((now - start) / H)) < 0.01);
  // recent pace 2.5%/h would hit 100% in 24h; average pace says ~70% at reset
  assert.equal(w.projection.beforeReset, false);
  assert.ok(w.projection.percentAtReset! > 65 && w.projection.percentAtReset! < 75);
});

test("weekly reset from config when no reading exists", () => {
  const c = cfg(); c.claude.weeklyReset = "2026-12-17T09:00:00Z";
  const w = buildWindow("claude", "weekly", [ev(T0, 1)], [], c, T0);
  assert.equal(w.resetsAt, Date.parse("2026-12-10T09:00:00Z"), "the anchor is rolled to the next upcoming reset");
  assert.equal(w.resetKnown, true);
  const rolling = buildWindow("claude", "weekly", [ev(T0, 1)], [], cfg(), T0);
  assert.equal(rolling.resetsAt, null);
  assert.match(rolling.basisNote, /rolling/);
});

test("codex fixture end to end: limit reached, plan, weekly reading", () => {
  const { roots, config } = fixtureHome();
  const store = new LogStore(roots, config);
  const now = Date.parse("2026-12-10T09:45:00Z");
  const r = buildReport({ ...store.scan(now), config, now, version: "test" });
  const codex = r.agents.find((a) => a.agent === "codex")!;
  assert.equal(codex.plan, "pro");
  const five = codex.windows.find((w) => w.window === "5h")!;
  assert.equal(five.usedPercent, 100);
  assert.equal(five.limitReached, true);
  assert.equal(five.resetsAt, Date.parse("2026-12-10T12:00:00Z"));
  const week = codex.windows.find((w) => w.window === "weekly")!;
  assert.equal(week.usedPercent, 31);
  const claude = r.agents.find((a) => a.agent === "claude")!;
  assert.ok(claude.warnings.some((w) => /statusline/.test(w)));
  const gem = r.agents.find((a) => a.agent === "gemini")!;
  assert.equal(gem.found, true);
  assert.equal(gem.windows[0].window, "daily");
});

test("gemini daily % from a configured request quota", () => {
  const { roots, config } = fixtureHome();
  config.gemini.dailyRequests = 4;
  config.gemini.resetTimeZone = "UTC";
  const store = new LogStore({ ...roots, claude: [], codex: [] }, config);
  const now = Date.parse("2026-12-10T07:30:00Z");
  const r = buildReport({ ...store.scan(now), config, now, version: "t" });
  const w = r.agents.find((a) => a.agent === "gemini")!.windows[0];
  assert.equal(w.usage.requests, 2);
  assert.equal(w.usedPercent, 50);
  assert.equal(w.resetsAt, Date.parse("2026-12-11T00:00:00Z"));
});

test("unknown models are flagged, other codex limit ids are mentioned not mixed", () => {
  const c = cfg();
  const events: UsageEvent[] = [{ ...ev(T0, 0, { agent: "codex", model: "mystery-1" }), priceGuessed: true }];
  const snaps: Snapshot[] = [
    { ...snap(T0, 20, T0 + H), agent: "codex", limitId: "codex", source: "codex-rollout" },
    { ...snap(T0, 90, T0 + H), agent: "codex", limitId: "codex_bengalfox", source: "codex-rollout" },
  ];
  const r = buildReport({ events, snapshots: snaps, files: { claude: 0, codex: 1, gemini: 0 }, config: c, now: T0 + 1, version: "t" });
  const codex = r.agents.find((a) => a.agent === "codex")!;
  assert.equal(codex.windows.find((w) => w.window === "5h")!.usedPercent, 20);
  assert.ok(codex.warnings.some((w) => /codex_bengalfox/.test(w)));
  assert.ok(codex.warnings.some((w) => /mystery-1/.test(w)));
  assert.equal(r.agents.find((a) => a.agent === "claude")!.found, false);
});
