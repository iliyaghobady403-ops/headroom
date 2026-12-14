import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync, existsSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { recordReading, statusText, runStatusline, installStatusline } from "../src/statusline.ts";
import { LogStore } from "../src/store.ts";
import { buildReport } from "../src/engine.ts";
import { FIX, fixtureHome } from "./helpers.ts";

const input = JSON.parse(readFileSync(join(FIX, "statusline-input.json"), "utf8"));
const tmp = () => mkdtempSync(join(tmpdir(), "headroom-sl-"));

test("statusline: records Claude Code's rate_limits and skips repeats within a minute", () => {
  const file = join(tmp(), "nested", "readings.jsonl");
  const t = Date.parse("2026-12-10T08:00:00Z");
  assert.equal(recordReading(file, input, t), true);
  assert.equal(recordReading(file, input, t + 10_000), false);
  assert.equal(recordReading(file, input, t + 61_000), true);
  assert.equal(recordReading(file, { ...input, rate_limits: { ...input.rate_limits, five_hour: { used_percentage: 43, resets_at: 1797152400 } } }, t + 62_000), true);
  assert.equal(recordReading(file, { session_id: "x" }, t + 63_000), false, "no rate_limits (API-key users) writes nothing");
  const lines = readFileSync(file, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.equal(lines.length, 3);
  assert.equal(lines[0].rate_limits.five_hour.used_percentage, 42.5);
  assert.equal(lines[0].transcript_path, undefined, "only quota numbers are stored, nothing about your code");
});

test("statusline readings feed the report as real Claude numbers", () => {
  const { roots, config, home } = fixtureHome();
  const now = Date.parse("2026-12-10T08:12:00Z");
  const resets = Math.floor(Date.parse("2026-12-10T12:00:00Z") / 1000);
  recordReading(roots.statusline, { rate_limits: { five_hour: { used_percentage: 12, resets_at: resets }, seven_day: { used_percentage: 33, resets_at: resets + 3 * 86400 } } }, now - 60_000);
  const store = new LogStore(roots, config);
  const r = buildReport({ ...store.scan(now), config, now, version: "t" });
  const claude = r.agents.find((a) => a.agent === "claude")!;
  const five = claude.windows.find((w) => w.window === "5h")!;
  assert.equal(five.basis, "real");
  assert.equal(five.usedPercent, 12);
  assert.equal(five.resetsAt, resets * 1000);
  assert.equal(claude.windows.find((w) => w.window === "weekly")!.usedPercent, 33);
  assert.ok(!claude.warnings.some((w) => /statusline/.test(w)));
  void home;
});

test("statusline text", () => {
  const now = 1797152400 * 1000 - 2 * 3_600_000 - 5 * 60_000;
  assert.equal(statusText(input, now, "UTC").split("  ")[0], "5h 43% ↻2h 05m");
  assert.match(statusText(input, now, "UTC"), /wk 61% ↻\w{3} \d\d:\d\d/);
  assert.match(statusText({}, now), /waiting for rate limits/);
  assert.equal(statusText(input, 1797152400 * 1000 + 1000, "UTC").split("  ")[0], "5h reset", "a reading from before the reset is not shown as current");
});

test("statusline never breaks on bad input and can wrap an existing command", () => {
  const file = join(tmp(), "r.jsonl");
  assert.match(runStatusline("not json", file), /waiting/);
  const out = runStatusline(JSON.stringify(input), file, { wrap: "echo my-line", now: 1797152400 * 1000 - 3_600_000 });
  assert.match(out, /^my-line  5h 43%/);
});

test("init --statusline wraps an existing statusline and keeps a backup", () => {
  const dir = tmp();
  const settings = join(dir, "settings.json");
  writeFileSync(settings, JSON.stringify({ model: "opus", statusLine: { type: "command", command: "~/.claude/my-status.sh", padding: 0 } }));
  const r = installStatusline(settings);
  assert.equal(r.already, false);
  assert.ok(r.backup && existsSync(r.backup));
  const s = JSON.parse(readFileSync(settings, "utf8"));
  assert.equal(s.model, "opus");
  assert.equal(s.statusLine.padding, 0);
  assert.equal(s.statusLine.command, 'headroom statusline --wrap "~/.claude/my-status.sh"');
  assert.equal(installStatusline(settings).already, true);
  const fresh = join(dir, "sub", "settings.json");
  installStatusline(fresh);
  assert.equal(JSON.parse(readFileSync(fresh, "utf8")).statusLine.command, "headroom statusline");
  assert.equal(readdirSync(dir).filter((f) => f.includes("backup")).length, 1);
});
