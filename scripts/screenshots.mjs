// Renders the README screenshots from generated SAMPLE data (no real usage involved).
// Usage: npm run build && CHROME=/path/to/chrome node scripts/screenshots.mjs
import { mkdtempSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
const run = promisify(execFile);
import { writeSample } from "../dist/sample.js";
import { makeReporter } from "../dist/cli.js";
import { defaultConfig } from "../dist/config.js";
import { renderText } from "../dist/terminal.js";
import { startServer } from "../dist/server.js";

const chrome = process.env.CHROME || "google-chrome";
const out = join(process.cwd(), "docs");
mkdirSync(out, { recursive: true });
const NOW = Date.parse("2026-12-15T10:00:00Z");
const home = mkdtempSync(join(tmpdir(), "headroom-shots-"));
const d = writeSample(home, NOW);
const config = defaultConfig({ HEADROOM_HOME: join(home, ".headroom") });
const report = makeReporter({ config, roots: { claude: [d.claude], codex: [d.codex], gemini: [d.gemini], statusline: d.statusline }, now: () => NOW, sample: true });
const tz = "Europe/Berlin";

// ── terminal: ANSI → HTML, then a headless screenshot ──
const xterm = (n) => {
  const base = ["#1c1f1d", "#c45b4f", "#6aa86f", "#c9a03f", "#5f87af", "#a77fb0", "#5fafaf", "#c8ccc6"];
  if (n < 8) return base[n];
  if (n < 16) return base[n - 8];
  if (n < 232) { n -= 16; const s = [0, 95, 135, 175, 215, 255]; return "rgb(" + s[Math.floor(n / 36)] + "," + s[Math.floor(n / 6) % 6] + "," + s[n % 6] + ")"; }
  const g = 8 + (n - 232) * 10; return "rgb(" + g + "," + g + "," + g + ")";
};
function ansiToHtml(text) {
  let html = "", open = 0;
  const esc = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;");
  for (const part of text.split(/(\u001b\[[\d;]*m)/)) {
    const m = /^\u001b\[([\d;]*)m$/.exec(part);
    if (!m) { html += esc(part); continue; }
    const codes = m[1].split(";").map(Number);
    if (codes[0] === 0) { html += "</span>".repeat(open); open = 0; continue; }
    let style = "";
    for (let i = 0; i < codes.length; i++) {
      if (codes[i] === 1) style += "font-weight:600;";
      else if (codes[i] === 2) style += "opacity:.6;";
      else if (codes[i] === 38 && codes[i + 1] === 5) { style += "color:" + xterm(codes[i + 2]) + ";"; i += 2; }
    }
    html += '<span style="' + style + '">'; open++;
  }
  return html + "</span>".repeat(open);
}
const text = renderText(report(), { color: true, width: 104, timeZone: tz });
const termHtml = '<!doctype html><meta charset="utf-8"><style>body{margin:0;background:#1c1f1d}pre{margin:0;padding:22px 26px;font:14px/1.45 "IBM Plex Mono","DejaVu Sans Mono",monospace;color:#c8ccc6}</style><pre>' + ansiToHtml(text) + "</pre>";
const termFile = join(home, "term.html");
writeFileSync(termFile, termHtml);
const lines = text.split("\n").length;
const shot = (url, file, w, h) => run(chrome, ["--headless=new", "--no-sandbox", "--disable-gpu", "--hide-scrollbars", "--force-device-scale-factor=2", "--virtual-time-budget=4000", "--window-size=" + w + "," + h, "--screenshot=" + file, url]);
await shot("file://" + termFile, join(out, "terminal.png"), 980, Math.ceil(lines * 20.3 + 44));

// ── dashboard ──
const server = await startServer(report, { port: 0 });
const port = server.address().port;
await shot("http://127.0.0.1:" + port + "/?tz=" + tz, join(out, "dashboard.png"), 1280, 1900);
await shot("http://127.0.0.1:" + port + "/?tz=" + tz, join(out, "dashboard-mobile.png"), 390, 2600);
server.close();
console.log("wrote docs/terminal.png, docs/dashboard.png, docs/dashboard-mobile.png (sample data)");
