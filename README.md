# Agy Dashboard

Local usage dashboard for Google Antigravity. Tracks token consumption, model calls, and session activity from on-disk conversation ledgers. No cloud, no telemetry.

![Agy Dashboard](assets/demo.png)

## What it does

- Aggregates per-session token counts (input, cached, output, thinking) from local Antigravity SQLite databases.
- Shows activity over time: 52-week heatmap, turns and token trend lines, 24-hour distribution.
- Breaks usage down by model, project, and tool calls.
- Provides a searchable conversation table with a per-session inspector (duration, turns, token split, tool counts).
- Displays a status bar summary for today and optional live quota from the local language server.

## What it does not do

- No network calls except loopback (`127.0.0.1`) to the local Antigravity language server for quota.
- No writes to conversation databases. They are opened read-only (`mode=ro`, `query_only = ON`).
- No cost billing. Dollar figures are estimates from fixed per-token rates for reference only.

## Requirements

- VS Code `^1.80.0` (or a compatible fork with the same extension API).
- Python 3 available to the extension host. Auto-detected; override with `agy-dashboard.pythonPath` if needed.
- Antigravity data on disk under `~/.gemini/antigravity*/conversations/*.db`. If absent, the dashboard reports no data.

## Install

From source:

```bash
git clone https://github.com/hariii15/agy-dashboard.git
cd agy-dashboard
npm install
npm test
```

Package and install the VSIX:

```bash
npx @vscode/vsce package --no-git-tag-version
code --install-extension agy-dashboard-0.1.0.vsix
```

## Usage

The sidebar entry is a launcher. All analytics render in the full editor tab (`Dashboard / Antigravity`).

Command palette (`Ctrl+Shift+P`):

| Command | Behaviour |
|---|---|
| `Agy Dashboard: Open Dashboard` | Open the dashboard tab |
| `Agy Dashboard: Refresh` | Re-read changed databases, refresh the open panel |
| `Agy Dashboard: Rebuild Cache` | Ignore the cache file and re-parse every database |
| `Agy Dashboard: Export Report` | Open the current payload as JSON in a new document |

Dashboard controls:

- Range: Today / 7 Days / 30 Days / All Time. Defaults to `agy-dashboard.defaultRange`.
- Refresh: re-fetch for the current range.
- Rebuild Cache: full rescan (`collector.py --force` equivalent).
- Export CSV: writes the visible conversation list to a CSV document.

## Configuration

Settings namespace: `agy-dashboard`.

| Setting | Default | Notes |
|---|---|---|
| `showStatusBar` | `true` | Today's token total in the status bar |
| `autoRefreshMinutes` | `3` | Status bar polling interval, minimum 1 |
| `defaultRange` | `"today"` | `today`, `yesterday`, `7d`, `30d`, `90d`, `180d`, `all` |
| `pythonPath` | `""` | Explicit interpreter path; empty means auto-detect |
| `quotaAlerts` | `true` | Warn on live quota thresholds; live data only, never estimates |
| `quotaAlertThresholds` | `[75, 90, 100]` | Each level fires once until usage drops 5 points below it |
| `demoMode` | `false` | Render deterministic sample data instead of reading disk |

## How it works

Three components:

1. `collector.py` — parses conversation databases and transcript files, maintains an incremental JSON cache at `~/.gemini/antigravity/antigravity_stats_cache.json`. CLI: `python collector.py --json [--start YYYY-MM-DD --end YYYY-MM-DD] [--force] [--demo]`.
2. `extension.js` — resolves Python, runs the collector, merges optional live quota from `src/quota_detector.js`, serves the webview, owns the status bar item.
3. `src/ui/dashboard.html` — static single-file dashboard (no CDN, no build step). Renders hero totals, heatmap, KPI tiles, model/tool/project distributions, trend lines, hourly and project bars, and the conversation table.

Data sources (all local, all read-only except the cache file):

- `~/.gemini/antigravity*/conversations/*.db` — token counts and step metadata.
- `~/.gemini/antigravity*/brain/<session>/.system_generated/logs/transcript.jsonl` — tool names, error counts, session titles.
- `127.0.0.1` language server `GetUserStatus` — live quota fractions when the server is running. Falls back to a local 5-hour rolling estimate when offline.

## Dashboard reference

- Hero row: Today / This Month / All Time totals, computed from the full daily series regardless of the selected range.
- Activity heatmap: 52 weeks, Monday-first, 5 intensity levels, auto-scrolled to the current week.
- KPI tiles: input, output, cached (with hit rate), thinking, conversation count, model calls (with tool success rate).
- Distributions: model calls, tokens by model, tool calls, conversations by project.
- Trends: agent turns over time, token usage over time (thin line charts, hover for per-day values).
- Patterns: hourly activity bars, tokens by project (top 8).
- Conversation table: filter by ID, project, model, or title. Row click opens the inspector with token split, tool chips, and copy actions.

## Development

```bash
npm test            # syntax check extension.js, quota_detector.js, py_compile collector.py
python collector.py --demo --json | python -m json.tool   # inspect the payload without touching real data
```

Notes:

- `collector.py` has no third-party dependencies (stdlib only: `sqlite3`, `json`, `os`, `sys`).
- The extension host code uses Node built-ins only.
- Cache location: `~/.gemini/antigravity/antigravity_stats_cache.json`. Safe to delete at any time; it is rebuilt on next refresh.

## Troubleshooting

- `Python interpreter not found` — set `agy-dashboard.pythonPath` to an absolute interpreter path.
- `AI: no data` in the status bar — no readable `*.db` files were found, or all parsed sessions have zero turns. Run an Antigravity task, then Refresh.
- Stale numbers — run Rebuild Cache once. The incremental cache keys on file mtime, so externally restored databases with preserved mtimes can require a forced rescan.
- Quota shows estimates — the language server is unreachable. Start Antigravity and refresh; live quota only appears on successful loopback queries.

## Privacy

Local-only by design. The extension makes no outbound internet requests. Filesystem access is limited to the paths listed above. See `PRIVACY.md` and `SECURITY.md` for the full statement.

## License

MIT. See `LICENSE`.
