# headroom

**See how much of your Claude Code, Codex and Gemini CLI quota is left, and when you will hit the wall.**

You are deep in a refactor and the agent stops: *usage limit reached, resets at 18:00*. headroom is a small local CLI that tells you before that happens. For each tool it shows:

- how much of the **5-hour window** and the **weekly limit** you have used
- **what used it**: projects, sessions and models, ranked
- your **burn rate** and the time you will **hit 100%** at that pace
- when each window **resets**

It reads the logs your tools already write. Nothing leaves your machine, there is no account, and it has zero runtime dependencies.

![headroom in a terminal, sample data](docs/terminal.png)
<sub>Screenshot made from generated sample data (`npm run screenshots`), not anyone's real usage.</sub>

## Install

Needs Node.js 22.18 or newer.

```sh
npm install -g https://github.com/iliyaghobady403-ops/headroom/releases/latest/download/headroom.tgz
headroom
```

That URL always points at the newest release. To pin a version, use the versioned file from the [releases page](https://github.com/iliyaghobady403-ops/headroom/releases), for example `headroom-quota-1.0.1.tgz`. The package has no install scripts and no dependencies.

Try it without any logs of your own: `headroom demo` runs the live view on generated sample data.

## Real numbers, not guesses

Anthropic, OpenAI and Google do not publish token budgets for subscription plans, and the windows change. A meter that divides your tokens by a guessed plan limit will drift. headroom uses the vendor's own reading wherever one exists and says which kind of number you are looking at:

| Label | Where the % comes from |
| --- | --- |
| **real** | The tool's own reading. Codex writes `rate_limits` (primary 5-hour and secondary weekly `used_percent` and `resets_at`) into every rollout file. Claude Code passes `rate_limits.five_hour` and `seven_day` to its statusline command, which headroom records. Usage logged after the latest reading is added on top. |
| **calibrated** | No reading in this window yet, but earlier windows had one. headroom learns how many % one API-equivalent dollar costs you and estimates from there. |
| **configured** | A limit you set yourself in the config file. |
| **no % yet** | None of the above. You still get usage, burn rate and the top consumers. |

### Turn on real numbers for Claude Code

Claude Code does not write quota % to its transcript logs; it only hands them to the statusline. One command hooks headroom in:

```sh
headroom init --statusline
```

This edits `~/.claude/settings.json` (a backup is saved next to it). If you already have a statusline, it keeps running and headroom appends a short segment such as `5h 43% ↻2h 05m  wk 61% ↻Thu 09:00`. Readings go to `~/.headroom/claude-statusline.jsonl` and contain only the percentages, reset times and session id. Rate limits are sent for Claude.ai subscription logins (Pro, Max and similar); API-key users have no subscription window to track.

## Commands

```
headroom                 live view (one-shot when piped)
headroom now             print once
headroom json            full report as JSON, for scripts and status bars
headroom serve           local dashboard on http://127.0.0.1:4317
headroom statusline      Claude Code statusline command
headroom init            write an editable config (no limits pre-filled)
headroom doctor          which log folders were found
headroom demo            live view on sample data
```

Useful flags: `--agent codex`, `--tz Europe/Berlin`, `--interval 10`, `--at 2026-12-14T18:00:00Z` (replay your logs as of a past moment), `--claude-dir` / `--codex-dir` / `--gemini-dir`.

### Dashboard

`headroom serve` opens a small page on localhost. Each window gets a chart from its start to its reset: the solid line is your real usage, the dashed line is where the current pace takes you, and a red dot marks the moment you would hit 100% before the reset.

![headroom dashboard, sample data](docs/dashboard.png)
<sub>Sample data. The server binds to 127.0.0.1, is read-only and sends a strict Content-Security-Policy.</sub>

## How the numbers are worked out

- **Windows.** With a real reading, the window and its reset come straight from it. Without one, a Claude 5-hour window starts at your first message and lasts five hours, as Anthropic's help centre describes it. The weekly reset is fixed per account: set `weeklyReset` (for example `"thu 09:00"`) if you have no reading, otherwise headroom carries the last known reset forward. Gemini CLI gets a daily window that resets at midnight in `resetTimeZone` (default America/Los_Angeles; change it if yours differs).
- **What used it.** Each response is weighted by its API list price, because an output token from a large model costs your quota far more than a cached read. Shares by project, session and model use that weight. Models newer than the built-in price table fall back to their family (opus, sonnet, gpt, gemini) and headroom says so; add an exact row under `pricing` in the config.
- **Burn rate.** For real readings, the slope of the readings over the last hour. Otherwise recent usage converted with your calibration or limit.
- **Projection.** The 5-hour window is projected at your recent pace. Weekly and daily windows use the average pace so far, nights included, so one busy hour does not predict doom for the whole week.
- **Duplicates.** Claude Code repeats the same usage block on every content line of a response, and Codex re-emits identical token counts when only the limits refresh. Both are counted once.

## Config

`headroom init` writes `~/.config/headroom/config.json` (or `$HEADROOM_CONFIG`). Every limit ships as `null`: headroom does not invent plan limits.

```json
{
  "claude": { "plan": "max5x", "fiveHour": { "usd": null, "tokens": null }, "weekly": { "usd": null }, "weeklyReset": "thu 09:00" },
  "codex":  { "fiveHour": { "usd": null }, "weekly": { "usd": null } },
  "gemini": { "dailyRequests": null, "resetTimeZone": "America/Los_Angeles" },
  "lookbackDays": 21,
  "burnMinutes": 60,
  "pricing": [{ "id": "gpt-6-codex", "input": 2, "output": 16, "cacheRead": 0.2, "cacheWrite": 0 }]
}
```

Log folders follow each tool's own settings: `CLAUDE_CONFIG_DIR`, `CODEX_HOME` and `GEMINI_CLI_HOME` are honoured.

## Where headroom fits

[ccusage](https://github.com/ryoppippi/ccusage) is excellent for cost reports over days and months, and [Claude-Code-Usage-Monitor](https://github.com/Maciek-roboblog/Claude-Code-Usage-Monitor) pioneered live limit predictions for Claude. headroom is built around a narrower question, *how long until I am locked out?*, and answers it with the vendors' own readings, for Claude Code, Codex and Gemini CLI side by side, together with which project ate the window. It was written from scratch.

## Limitations, honestly

- Claude's real % appears only after `headroom init --statusline` and your next message. Before that, Claude windows show usage and burn without a %, unless calibrated or configured.
- Usage from claude.ai in the browser or from another computer counts against the same Claude limit but is not in your local logs. Real readings include it; estimates and the attribution do not.
- Gemini CLI does not log quota usage. Its % needs `dailyRequests` from you, and the midnight reset is an assumption you can change.
- The JSON formats are undocumented and move. headroom skips lines it does not understand instead of failing; if a tool update breaks something, please open an issue with a redacted line.
- API list prices are used only as a weight. They are not your bill.

## Development

```sh
npm ci
npm test            # node:test, realistic log fixtures for all three tools
npm run typecheck
npm run build
npm run screenshots # regenerates docs/*.png from sample data (needs Chrome)
```

## Credits

Made by **[@qyyur](https://t.me/qyyur)** on Telegram. Issues and pull requests are welcome.

MIT licence, see [LICENSE](LICENSE).
