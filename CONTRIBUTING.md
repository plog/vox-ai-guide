# Contributing

## Build

```bash
npm install
npm run compile          # or: npm run watch
npm test
```

**F5** in VSCode launches a test window. `npx @vscode/vsce package` builds the `.vsix`.

## Adding a fix

Edit `src/fixes.ts` only. A fix is `{ id, title, why, gain, applicable(), preview(), apply() }`. `preview()` is mandatory: a fix without one would be applied blind.

## Layout

| File | Role |
|---|---|
| `src/scan.ts` | Instruction locations, settings layers, warnings |
| `src/secrets.ts` | Credential detection — never carries a value |
| `src/fixes.ts` | Fixes and tips |
| `src/usage.ts` | Transcript reading: current session, spend split |
| `src/panel.ts` | The diagnostic panel |
| `src/sidebar.ts` | The activity-bar view and badge |
| `src/cleanup.ts` | Archive grouping and deletion to the Trash |
| `src/claudeTabs.ts` | Which chat is on screen, from Claude Code's tab order |
| `src/paths.ts` | Cross-platform paths, JSON I/O with `.bak` |

Only `--vscode-*` variables are used for colour, so Light and High Contrast work without a second palette. The sidebar shrinks to ~170px: everything is fluid.

## Before publishing

Audit the package, not the sources. Extract the `.vsix` and check that nothing unexpected is in it: no file outside `out/`, `media/`, `package.json`, `readme.md`, `changelog.md`, `LICENSE.txt`; no real absolute path; no project or client name. `vsce` packages from disk, so a file ignored by git still ships unless `.vscodeignore` excludes it.
