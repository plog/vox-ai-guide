# Changelog

## 0.6.3

- A new, shorter README: what the extension does for you, without the internals.

## 0.6.2

Two alerts that a daily budget raises too late.

- **Runaway spend.** Warns when Claude Code spend over the last 15 minutes, across every project, runs faster than `voxAiGuide.budget.hourlyRateUsd`: $25 an hour by default, 0 turns it off. A loop, a swarm of helpers or a huge context re-sent on every turn is caught within minutes. The warning names the chat that spent the most. It shows at most once an hour.
- **Helpers on an expensive model.** Warns once per chat when its helper agents run on Opus or Fable and have cost over $0.50 in the last 15 minutes. One click opens the fix that moves them to a small model. Turn it off with `voxAiGuide.alerts.expensiveHelpers`.

## 0.6.1

Fixes from a second review: the figures said more than they knew.

- **Budgets are checked on their own.** The daily and per-chat budgets were checked only while the status bar was shown and a Claude chat was on screen. They are now checked every 20 seconds no matter what is on screen. The per-chat budget counts the whole chat since it began, not the last 7 days, and gives its own 80 % and 100 % alerts. Raising a budget turns its alerts back on.
- **Partial figures say so.** When not every log could be read in time, today's spend reads "at least …". The newest logs are read first, across every project, so the amount left out is the oldest spend.
- **Rules that load on demand are no longer counted as sent every turn.** `.claude/rules/*.md` files with `paths:`, and Copilot instructions not set to `applyTo: '**'`, are now listed separately as loaded on demand.
- **Transcript scan:** "no credentials" is no longer claimed when the scan stopped early. The message says how many logs were read out of how many were found. A key split across two read blocks is now detected. A key used as a setting name is hidden in the findings.
- **Panel:** an edited fix keeps its text through a background refresh and through a failed write. Double-clicking Apply, or clicking an Apply button left over from an earlier view, does nothing. Credentials found in the config now have a Revoke button.
- When the cache lifetime is not recorded, the next-message cost says the cache *may* have expired, not that it has.
- The spend per day no longer skips or doubles a day when the clocks change. A turn with no timestamp is counted on the day its file was last written.
- Cache-read prices checked against the published rates for Opus 5.5, Sonnet 5.5, Haiku 5.5, Fable 5.2 and Fable 5.1. No change was needed.

## 0.6.0

Spend figures you can trust, panels that keep up, and controls on what you spend.

**Token and spend accuracy**
- A reply written as several transcript records is counted once (deduplicated by message id),
  helper transcripts nested one folder deeper are counted, and turns outside the period are left out.
- Dollars come from a price list per model, with the 1-hour cache write at its real rate (2×
  input, not 1.25×), Haiku's long-prompt rate, and unknown models priced by family and flagged.
  Override any price with `voxAiGuide.prices`.
- The cache lifetime (5 min or 1 h) is read from the transcript instead of assumed.

**Spend controls**
- Status bar: what your next message costs, minutes of cache left, this chat's spend over 7 days
  and today's spend across every project.
- Budgets: `voxAiGuide.budget.dailyUsd` and `voxAiGuide.budget.sessionUsd`. The status bar turns
  amber at 80 % and red past 100 %, with one notification per level per day.
- Compact on resume now uses the chat's own cache lifetime and shows the cost of re-reading the
  history; `voxAiGuide.compactOnResume.afterMinutes` sets your own delay.

**Panels**
- The panel and the sidebar refresh on their own when an instruction file, `.mcp.json`, a
  setting or the workspace folders change.
- Text you edit on a review screen survives a refresh; picking another library entry asks before
  replacing your edits. Apply cannot run twice on a double click.
- A rendering error shows "Something went wrong" with a retry button instead of a blank panel.
- Links in the panel only open regular files inside the workspace or the AI tools' own folders.

**Scan**
- MCP servers that Claude Code will not start (not enabled, or switched off with `/mcp`) are no
  longer counted as loaded.
- Nested `AGENTS.md` files and Claude's auto-memory `MEMORY.md` are listed; rules and instruction
  folders are read recursively and through symlinks; `CLAUDE_CONFIG_DIR` is honoured everywhere.
- Fewer false alarms in the secrets scan: npm scopes, versions and git remotes are no longer
  "emails"; `bypass` and `passthrough` are no longer passwords; masked values (`sk-...`, `****`) are
  placeholders. A file over 2 MB is reported as unchecked instead of passing as clean, and when
  git cannot answer, the file is treated as tracked.
- git never runs a program named by the scanned repo's config.

**Fixes**
- New files are created atomically and never overwrite one that appeared since the preview.
- A `CLAUDE.md` that only imports `AGENTS.md` sends the style section to `AGENTS.md`.
- VS Code settings are written where they take effect (workspace if set there, else User).
- A half-applied fix says what is missing; closing tabs reports how many really closed.
- "Add to .gitignore" writes a root-anchored, escaped pattern.
- Cleanup resolves symlinks before deleting and counts the sub-agent folder in the freed space.

## 0.5.2

- **Compact on resume.** Reopen a heavy Claude chat after its prompt cache expired (one hour)
  and the extension offers to compact it before your next message re-reads the whole history at
  full price. It runs Claude Code's own CLI on the host the chat lives on — local, SSH, WSL or
  container — and never compacts on its own.
- The compact button in the chat list now compacts the chat instead of copying `/compact`.
  Falls back to the clipboard when the chat is not reachable from where the extension runs.
- README rewritten; build notes moved to `CONTRIBUTING.md`.

## 0.5.1

- Removed a project folder name that had been quoted in a source comment, and two screenshots
  showing real conversation titles. Nothing in a published package should name anyone's work.

## 0.5.0

- Every instruction source, not just ours. Added the files Claude Code loads **on demand** —
  `.claude/skills`, `.claude/agents`, `.claude/commands`, personal and project — Copilot's
  `.github/prompts` and `.github/chatmodes`, and the third-party ecosystem: `.cursor/rules`,
  `.cursorrules`, `.windsurf/rules`, `.windsurfrules`, `.clinerules`, `.roo/rules`,
  `.continue/rules`, `GEMINI.md`, `.gemini/styleguide.md`, `.aiexclude`, `.rules` (Zed),
  `CONVENTIONS.md`, `.junie/guidelines.md`.
- New **on demand** state next to *loaded* and *ignored*: a skill costs nothing until it is used.
  It is excluded from the "lines re-sent every turn" total, which was previously overstated.
- Instruction map redesigned: four tables — Claude's stack, Copilot's merge, on-demand, and the
  rest of the ecosystem — each with real column headers.
- Panel redesigned: sticky header, four clickable figures answering "is anything wrong" before
  the first scroll, tabs as a segmented control, framed tables.
- Clicking a conversation in the status-bar list now opens that conversation instead of starting
  a new one.
- New command **Clean up old conversation archives**: what every past chat weighs, grouped by
  the folder it belongs to, vanished projects first. Chat logs only — no project file is ever
  touched — moved to the OS Trash so the one irreversible act in this extension is recoverable.
  Nothing preselected, the live conversation spared, every path checked against a known archive
  folder.
- The status bar now follows the chat **in front of you**, read from the tab order Claude Code
  records in VSCode's workspace state, and a chat can be **pinned** so the figure stops drifting
  to whichever conversation wrote last.
- Status bar shows the figure alone: the chat name filled the bar with prose, since a transcript
  often has no name beyond the opening words of its first message.

## 0.4.1

- Marketplace listing: screenshots, cleaned README, source repository link.

## 0.4.0

First public release.

- Configuration map: every instruction file and settings layer Copilot, Claude Code and Codex
  read, with what is loaded, what overrides, and what merges.
- Tune-up report: measured checks with a one-click, previewed fix on each line that needs one.
- Credential and personal-data detection in AI config files — findings never carry the value.
- Local spend measurement from Claude Code transcripts; Continue counters; honest "not
  measurable" rows for tools that keep none.
- Status bar context counter with a per-conversation list and a ready-to-paste /compact.
- No telemetry, no network calls, nothing written without a preview.
