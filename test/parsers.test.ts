import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, appendFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Pricing } from "../src/pricing.ts";
import { codexParser, parseGeminiFile, claudeParser, windowKindFromMinutes, toMs, type Sink } from "../src/parsers.ts";
import { LogStore } from "../src/store.ts";
import { FIX, fixtureHome } from "./helpers.ts";

const pricing = new Pricing();

test("pricing: exact rows, family fallbacks flagged as guesses, overrides win", () => {
  assert.equal(pricing.resolve("claude-opus-4-5-20251101")?.row.id, "claude-opus-4-5");
  assert.equal(pricing.resolve("claude-opus-4-20250514")?.row.id, "claude-opus-4");
  assert.equal(pricing.resolve("claude-sonnet-4-5-20250929")?.guessed, false);
  const future = pricing.resolve("claude-opus-5-20261001");
  assert.equal(future?.row.id, "claude-opus-4-5");
  assert.equal(future?.guessed, true);
  assert.equal(pricing.resolve("gpt-6-codex")?.guessed, true);
  assert.equal(pricing.resolve("gpt-5.1-codex-mini")?.row.id, "gpt-5-mini");
  assert.equal(pricing.resolve("totally-unknown"), undefined);
  const [c, g] = pricing.cost("totally-unknown", { input: 100 });
  assert.equal(c, 0); assert.equal(g, true);
  const custom = new Pricing([{ id: "gpt-6-codex", input: 2, output: 20, cacheRead: 0.2, cacheWrite: 0 }]);
  assert.deepEqual(custom.cost("gpt-6-codex", { input: 1e6, output: 1e6 }), [22, false]);
});

test("toMs handles ISO, seconds, millis and numeric strings", () => {
  assert.equal(toMs("2026-12-10T08:00:00.000Z"), Date.parse("2026-12-10T08:00:00.000Z"));
  assert.equal(toMs(1797152400), 1797152400000);
  assert.equal(toMs(1797152400123), 1797152400123);
  assert.equal(toMs("1797152400"), 1797152400000);
  assert.equal(toMs("nope", 7), 7);
  assert.equal(windowKindFromMinutes(300), "5h");
  assert.equal(windowKindFromMinutes(10080), "weekly");
  assert.equal(windowKindFromMinutes(60), "other");
});

test("claude: repeated content-block lines are counted once, synthetic errors skipped", () => {
  const { roots, config } = fixtureHome();
  const store = new LogStore({ ...roots, codex: [], gemini: [] }, config);
  const { events } = store.scan(Date.parse("2026-12-10T09:00:00Z"));
  assert.equal(events.length, 2);
  const [a, b] = events;
  assert.equal(a.model, "claude-opus-4-5-20251101");
  assert.equal(a.cacheWrite, 12000); assert.equal(a.cacheRead, 18000); assert.equal(a.output, 800);
  assert.equal(a.project, "/Users/dev/src/shop-api");
  assert.equal(a.sessionId, "0b6c2f4e-1a2b-4c3d-9e8f-001122334455");
  // 4*5 + 800*25 + 18000*0.5 + 12000*6.25 per 1M
  assert.ok(Math.abs(a.cost - (4 * 5 + 800 * 25 + 18000 * 0.5 + 12000 * 6.25) / 1e6) < 1e-9);
  assert.equal(b.model, "claude-sonnet-4-5-20250929");
});

test("claude parser tolerates garbage and half-written lines", () => {
  const sink: Sink = { events: [], snapshots: [] };
  const p = claudeParser(sink, pricing, { sessionId: "s", project: "p" });
  for (const l of ["", "not json", '{"type":"assistant","message":{"usage":', '{"type":"assistant","timestamp":"2026-12-10T08:00:00Z","message":{"model":"claude-haiku-4-5","usage":{"input_tokens":"x","output_tokens":10}}}']) p.line(l);
  assert.equal(sink.events.length, 1);
  assert.equal(sink.events[0].input, 0);
  assert.equal(sink.events[0].output, 10);
  assert.equal(sink.events[0].project, "p");
});

test("codex: usage once per new total, rate limits become snapshots", () => {
  const sink: Sink = { events: [], snapshots: [] };
  const p = codexParser(sink, pricing, { sessionId: "file-id", project: "" });
  const text = readFileSync(join(FIX, ".codex/sessions/2026/12/10/rollout-2026-12-10T09-00-00-019b1111-2222-7333-8444-555566667777.jsonl"), "utf8");
  for (const l of text.split("\n")) p.line(l);
  assert.equal(sink.events.length, 2, "the repeated token_count with the same total must not double count");
  assert.equal(sink.events[0].input, 5000); assert.equal(sink.events[0].cacheRead, 15000);
  assert.equal(sink.events[1].input, 5000); assert.equal(sink.events[1].cacheRead, 35000); assert.equal(sink.events[1].output, 2000);
  assert.equal(sink.events[0].model, "gpt-5.1-codex");
  assert.equal(sink.events[0].project, "/Users/dev/src/etl");
  assert.equal(sink.events[0].sessionId, "019b1111-2222-7333-8444-555566667777");
  const primary = sink.snapshots.filter((s) => s.window === "5h");
  const weekly = sink.snapshots.filter((s) => s.window === "weekly");
  assert.equal(primary.length, 5); assert.equal(weekly.length, 5);
  assert.equal(primary.at(-1)!.usedPercent, 100);
  assert.equal(primary.at(-1)!.limitReached, true);
  assert.equal(primary[0].limitReached, false);
  assert.equal(primary[0].plan, "pro");
  assert.equal(primary[0].resetsAt, Date.parse("2026-12-10T12:00:00Z"));
});

test("codex: older rollouts with resets_in_seconds still give a reset time", () => {
  const sink: Sink = { events: [], snapshots: [] };
  const p = codexParser(sink, pricing, { sessionId: "s", project: "" });
  p.line(JSON.stringify({ timestamp: "2026-09-01T10:00:00Z", type: "event_msg", payload: { type: "token_count", info: null, rate_limits: { primary: { used_percent: 12.5, window_minutes: 300, resets_in_seconds: 600 } } } }));
  assert.equal(sink.snapshots[0].resetsAt, Date.parse("2026-09-01T10:10:00Z"));
  assert.equal(sink.snapshots[0].limitId, "codex");
});

test("gemini: JSONL records patched by id keep the last version; legacy JSON documents work", () => {
  const jsonl = readFileSync(join(FIX, ".gemini/tmp/my-docs/chats/session-2026-12-10T07-00-g1.jsonl"), "utf8");
  const ev = parseGeminiFile(jsonl, pricing, { sessionId: "f", project: "my-docs" });
  assert.equal(ev.length, 2);
  const m2 = ev.find((e) => e.model === "gemini-3-pro-preview")!;
  assert.equal(m2.input, 4000); assert.equal(m2.cacheRead, 8000); assert.equal(m2.output, 400);
  assert.equal(m2.sessionId, "g-1");
  const legacy = parseGeminiFile(readFileSync(join(FIX, ".gemini/tmp/my-docs/chats/session-2026-12-09T07-00-legacy.json"), "utf8"), pricing, { sessionId: "f", project: "my-docs" });
  assert.equal(legacy.length, 1);
  assert.equal(legacy[0].input, 1500);
  assert.equal(legacy[0].sessionId, "g-legacy");
});

test("store: reads only appended bytes, survives truncation and partial lines", () => {
  const { roots, config, home } = fixtureHome();
  const store = new LogStore({ ...roots, claude: [], gemini: [] }, config);
  const now = Date.parse("2026-12-10T10:00:00Z");
  assert.equal(store.scan(now).events.length, 2);
  const file = join(home, ".codex/sessions/2026/12/10/rollout-2026-12-10T09-00-00-019b1111-2222-7333-8444-555566667777.jsonl");
  const line = JSON.stringify({ timestamp: "2026-12-10T09:50:00.000Z", type: "event_msg", payload: { type: "token_count", info: { total_token_usage: { total_tokens: 99999 }, last_token_usage: { input_tokens: 1000, cached_input_tokens: 0, output_tokens: 10 } } } });
  appendFileSync(file, line.slice(0, 40));
  assert.equal(store.scan(now).events.length, 2, "half a line is not an event yet");
  appendFileSync(file, line.slice(40) + "\n");
  const after = store.scan(now);
  assert.equal(after.events.length, 3);
  assert.equal(after.events[2].model, "gpt-5.1-codex", "state (model) carries over between incremental reads");
  writeFileSync(file, line + "\n");
  assert.equal(store.scan(now).events.length, 1, "a truncated file is re-read from the start");
});

test("store: claude duplicates across files (resumed sessions) are de-duplicated", () => {
  const { roots, config, home } = fixtureHome();
  const src = join(home, ".claude/projects/-Users-dev-src-shop-api/0b6c2f4e-1a2b-4c3d-9e8f-001122334455.jsonl");
  writeFileSync(join(home, ".claude/projects/-Users-dev-src-shop-api/resumed.jsonl"), readFileSync(src, "utf8"));
  const store = new LogStore({ ...roots, codex: [], gemini: [] }, config);
  assert.equal(store.scan(Date.parse("2026-12-10T10:00:00Z")).events.length, 2);
});
