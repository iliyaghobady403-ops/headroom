import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main, makeReporter } from "../src/cli.ts";
import { startServer } from "../src/server.ts";
import { writeSample } from "../src/sample.ts";
import { defaultConfig } from "../src/config.ts";
import { renderText } from "../src/terminal.ts";

function run(args: string[]) {
  let out = "", err = "";
  return main(args, { out: (s) => (out += s), err: (s) => (err += s) }).then((code) => ({ code, out, err }));
}
const NOW = Date.parse("2026-12-15T10:00:00Z");
const sampleHome = () => { const h = mkdtempSync(join(tmpdir(), "headroom-cli-")); return { h, d: writeSample(h, NOW) }; };
const cfgArg = (h: string) => ["--config", join(h, "none.json")];

test("cli: json report on sample data is complete and consistent", async () => {
  const { h, d } = sampleHome();
  process.env.HEADROOM_HOME = join(h, ".headroom");
  const r = await run(["json", "--at", new Date(NOW).toISOString(), "--claude-dir", d.claude, "--codex-dir", d.codex, "--gemini-dir", d.gemini, ...cfgArg(h)]);
  delete process.env.HEADROOM_HOME;
  assert.equal(r.code, 0, r.err);
  const rep = JSON.parse(r.out);
  assert.equal(rep.tool, "headroom");
  const claude = rep.agents.find((a: any) => a.agent === "claude");
  const five = claude.windows.find((w: any) => w.window === "5h");
  assert.equal(five.basis, "real");
  assert.ok(five.usedPercent > 20 && five.usedPercent < 80, String(five.usedPercent));
  assert.equal(five.top.projects[0].label, "api-gateway");
  assert.equal(five.top.models[0].label, "claude-opus-4-5");
  const codex = rep.agents.find((a: any) => a.agent === "codex");
  assert.equal(codex.plan, "plus");
  const c5 = codex.windows.find((w: any) => w.window === "5h");
  assert.equal(c5.projection.beforeReset, true, "the sample burns Codex fast enough to hit the wall before reset");
  assert.ok(c5.series.length > 10);
});

test("cli: plain text view and agent filter", async () => {
  const { h, d } = sampleHome();
  process.env.HEADROOM_HOME = join(h, ".headroom");
  const r = await run(["now", "--no-color", "--tz", "UTC", "--agent", "codex", "--at", new Date(NOW).toISOString(), "--claude-dir", d.claude, "--codex-dir", d.codex, "--gemini-dir", d.gemini, ...cfgArg(h)]);
  delete process.env.HEADROOM_HOME;
  assert.equal(r.code, 0);
  assert.match(r.out, /Codex\s+plan plus/);
  assert.match(r.out, /5-hour window/);
  assert.match(r.out, /hits 100% at \d\d:\d\d/);
  assert.doesNotMatch(r.out, /Claude Code/);
  assert.doesNotMatch(r.out, /\u001b\[/, "no colour codes when --no-color");
});

test("cli: errors, help, version, init", async () => {
  assert.equal((await run(["nope"])).code, 2);
  assert.equal((await run(["--bogus"])).code, 2);
  assert.equal((await run(["now", "--at", "yesterday-ish"])).code, 2);
  assert.equal((await run(["now", "--agent", "cursor"])).code, 2);
  const help = await run(["--help"]);
  assert.match(help.out, /t\.me\/qyyur/);
  assert.match((await run(["--version"])).out, /^\d+\.\d+\.\d+\n$/);
  const dir = mkdtempSync(join(tmpdir(), "headroom-init-"));
  const file = join(dir, "c", "config.json");
  const i = await run(["init", "--config", file]);
  assert.equal(i.code, 0);
  const cfg = JSON.parse(readFileSync(file, "utf8"));
  assert.equal(cfg.claude.fiveHour.usd, null, "no invented limits are shipped");
  assert.match((await run(["init", "--config", file])).out, /already exists/);
});

test("cli: empty machine prints guidance instead of crashing", async () => {
  const dir = mkdtempSync(join(tmpdir(), "headroom-empty-"));
  process.env.HEADROOM_HOME = join(dir, ".headroom");
  const r = await run(["now", "--no-color", "--claude-dir", join(dir, "a"), "--codex-dir", join(dir, "b"), "--gemini-dir", join(dir, "c"), ...cfgArg(dir)]);
  delete process.env.HEADROOM_HOME;
  assert.equal(r.code, 0);
  assert.match(r.out, /No Claude Code, Codex or Gemini CLI logs found/);
  const doc = await run(["doctor", "--claude-dir", join(dir, "a"), "--codex-dir", join(dir, "b"), "--gemini-dir", join(dir, "c"), ...cfgArg(dir)]);
  assert.match(doc.out, /missing/);
});

test("terminal renderer stays within the requested width", () => {
  const { h, d } = sampleHome();
  const config = defaultConfig({ HEADROOM_HOME: join(h, ".headroom") });
  const rep = makeReporter({ config, roots: { claude: [d.claude], codex: [d.codex], gemini: [d.gemini], statusline: d.statusline }, now: () => NOW })();
  for (const width of [80, 120]) {
    const text = renderText(rep, { color: true, width, timeZone: "UTC" });
    for (const line of text.split("\n")) assert.ok(line.replace(/\u001b\[[\d;]*m/g, "").length <= width + 2, width + ": " + line);
  }
});

test("server: dashboard and JSON on localhost only, read-only", async () => {
  const { h, d } = sampleHome();
  const config = defaultConfig({ HEADROOM_HOME: join(h, ".headroom") });
  const get = makeReporter({ config, roots: { claude: [d.claude], codex: [d.codex], gemini: [d.gemini], statusline: d.statusline }, now: () => NOW, sample: true });
  const server = await startServer(get, { port: 0 });
  try {
    const addr = server.address() as { port: number; address: string };
    assert.equal(addr.address, "127.0.0.1");
    const base = "http://127.0.0.1:" + addr.port;
    const page = await fetch(base + "/");
    assert.equal(page.status, 200);
    assert.match(page.headers.get("content-security-policy") ?? "", /default-src 'none'/);
    const html = await page.text();
    assert.match(html, /headroom/);
    assert.match(html, /t\.me\/qyyur/);
    const api = await fetch(base + "/api/report");
    const rep = await api.json();
    assert.equal(rep.sampleData, true);
    assert.equal(rep.agents.length, 3);
    assert.equal((await fetch(base + "/nope")).status, 404);
    assert.equal((await fetch(base + "/api/report", { method: "POST" })).status, 405);
  } finally { server.close(); }
});
