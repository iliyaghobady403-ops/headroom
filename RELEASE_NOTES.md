headroom shows how much of your Claude Code, Codex and Gemini CLI quota is left: the 5-hour window and the weekly limit, burn rate, the time you hit 100% at that pace, the reset time, and which projects, sessions and models used it.

Install (Node.js 22.18+):

    npm install -g https://github.com/iliyaghobady403-ops/headroom/releases/latest/download/headroom.tgz
    headroom demo      # sample data
    headroom           # your own logs

- Codex: real % from the rate_limits Codex writes into its rollout files.
- Claude Code: run `headroom init --statusline` to record the real five_hour / seven_day % Claude Code hands to its statusline.
- Gemini CLI: usage, burn and top consumers; % once you set your daily request quota.
- `headroom serve` opens a local dashboard on 127.0.0.1; `headroom json` for scripts.

No plan limits are invented: anything that is not the tool's own reading is labelled as calibrated or configured.

Made by @qyyur (https://t.me/qyyur). MIT licence.
