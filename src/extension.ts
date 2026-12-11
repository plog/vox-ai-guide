import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { deployToRemote } from './deploy';
import { initPanel, refreshPanel, showDoctor } from './panel';
import { nextTurnInputUsd, setPriceOverrides, usd } from './pricing';
import { scanTranscripts } from './secrets';
import { DoctorSidebar } from './sidebar';
import { CleanupGroup, deleteArchives, groupForCleanup, humanBytes, shortPath } from './cleanup';
import { openChatTabs, setWorkspaceStorage } from './claudeTabs';
import { cacheTtlMs, canCompactHere, compactSession } from './compact';
import {
  Conversation,
  conversationById,
  currentUsage,
  recentConversations,
  recentSessions,
  invalidateSpendCache,
  SessionBrief,
  allClaudeTranscriptDirs,
  isExpensiveModel,
  chatLabelOf,
  chatTotalUsd,
  spendBreakdownCached,
  startOfToday,
  subagentCount,
} from './usage';

let status: vscode.StatusBarItem;
let timer: NodeJS.Timeout | undefined;
let sidebar: DoctorSidebar;
let log: vscode.OutputChannel;
/** Global state: which budget warnings were already shown, so a window reload does not repeat them. */
let globalState: vscode.Memento;
const BUDGET_KEY = 'voxAiGuide.budgetWarned';
const SESSION_BUDGET_KEY = 'voxAiGuide.sessionBudgetWarned';
const RUNAWAY_KEY = 'voxAiGuide.runawayWarned';
const HELPER_MODEL_KEY = 'voxAiGuide.helperModelWarned';

/** Chats already offered a compaction at resume, by `id@lastActivity`: one offer per pause. */
const offeredCompact = new Set<string>();

/**
 * The chat the status bar must keep describing, or undefined to follow the most recently
 * written one. Opening a chat writes nothing, so "most recent" drifts to whichever
 * conversation is talking — a terminal `claude` in the same folder steals the figure from
 * the chat on screen. Pinning is the only way to aim it, since no API tells us which chat
 * the user is looking at.
 */
let pinnedId: string | undefined;
let memento: vscode.Memento | undefined;
const PIN_KEY = 'statusBar.pinnedSession';

/** A conversation's identity across tools: two tools may well reuse an id shape. */
function conversationKey(c: Conversation): string {
  return `${c.tool}:${c.id}`;
}

/**
 * The pinned conversation, resolved by id rather than by scanning, and cached.
 *
 * A Claude figure is one tail read, cheap enough for every tick. Copilot's needs the archive
 * to be located first, which costs a directory walk — so the answer is held for a minute.
 * A pinned figure a minute old is still true; a VSCode that stutters every twenty seconds
 * would not be forgiven.
 */
const PINNED_TTL_MS = 60_000;
let pinnedCache: { key: string; at: number; value?: Conversation } | undefined;

function pinnedConversation(key: string): Conversation | undefined {
  const [tool, ...rest] = key.split(':');
  const fresh = pinnedCache?.key === key && Date.now() - pinnedCache.at < PINNED_TTL_MS;
  if (fresh && tool !== 'Claude') {
    return pinnedCache?.value;
  }
  const value = conversationById(tool, rest.join(':'), transcriptRoot());
  pinnedCache = { key, at: Date.now(), value };
  return value;
}

/** Saving one of these means the answer on screen may have just changed. */
const WATCHED = /(settings\.json|settings\.local\.json|\.claude\.json|mcp\.json|CLAUDE\.md|CLAUDE\.local\.md|AGENTS\.md|copilot-instructions\.md)$/;

export function activate(ctx: vscode.ExtensionContext): void {
  initPanel(ctx.extensionUri);

  // Per folder, not global: a pinned chat belongs to the project it was opened in.
  memento = ctx.workspaceState;
  pinnedId = memento.get<string>(PIN_KEY);
  globalState = ctx.globalState;
  setWorkspaceStorage(ctx.storageUri?.fsPath);
  setPriceOverrides(vscode.workspace.getConfiguration('voxAiGuide').get('prices'));

  status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
  status.command = 'voxAiGuide.sessions';
  log = vscode.window.createOutputChannel('Vox AI Guide');
  ctx.subscriptions.push(status, log);

  // Set when VSCode runs us locally as a fallback in a remote window: everything we scan
  // then describes the laptop, not the host the developer is working on.
  const remoteFallbackHost =
    vscode.env.remoteName && ctx.extension.extensionKind === vscode.ExtensionKind.UI
      ? vscode.env.remoteName
      : undefined;

  sidebar = new DoctorSidebar(remoteFallbackHost, ctx.extension.packageJSON.version as string);
  ctx.subscriptions.push(
    // No retainContextWhenHidden: the html is cheap to rebuild (state lives in the
    // provider, not the webview), so a hidden sidebar costs zero memory instead of a
    // live iframe kept warm for nothing.
    vscode.window.registerWebviewViewProvider(DoctorSidebar.viewId, sidebar),
  );

  ctx.subscriptions.push(
    vscode.commands.registerCommand('voxAiGuide.run', () => showDoctor()),
    vscode.commands.registerCommand('voxAiGuide.sessions', showSessions),
    vscode.commands.registerCommand('voxAiGuide.showUsage', () => refresh(true)),
    vscode.commands.registerCommand('voxAiGuide.checkTranscripts', checkTranscripts),
    vscode.commands.registerCommand('voxAiGuide.cleanup', cleanupArchives),
    vscode.commands.registerCommand('voxAiGuide.refresh', () => {
      sidebar.home();
      refreshPanel();
    }),
    vscode.commands.registerCommand('voxAiGuide.installOnRemote', async () => {
      if (await installOnRemote(ctx)) {
        sidebar.remoteInstalled();
      }
    }),
    // Switching chats writes nothing to disk, so the 20 s tick would never notice it.
    vscode.window.tabGroups.onDidChangeTabs(() => refresh(false)),
    vscode.window.tabGroups.onDidChangeTabGroups(() => refresh(false)),
    // Saves cover the user-level files (~/.claude, user settings) the watcher below cannot.
    vscode.workspace.onDidSaveTextDocument((doc) => {
      if (WATCHED.test(doc.fileName)) {
        rescanSoon();
      }
    }),
    vscode.workspace.onDidChangeWorkspaceFolders(() => {
      invalidateSpendCache();
      refresh(false);
      rescanSoon();
    }),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('voxAiGuide.prices')) {
        setPriceOverrides(vscode.workspace.getConfiguration('voxAiGuide').get('prices'));
        invalidateSpendCache();
      }
      if (e.affectsConfiguration('voxAiGuide') || e.affectsConfiguration('chat') || e.affectsConfiguration('github.copilot')) {
        refresh(false);
        rescanSoon();
      }
    }),
  );

  // Instruction and settings files change outside the editor too: a git pull, a branch
  // switch, Claude Code writing its own settings. Debounced: a checkout touches many at once.
  const watcher = vscode.workspace.createFileSystemWatcher(
    '**/{CLAUDE.md,CLAUDE.local.md,AGENTS.md,.mcp.json,.claude/**,.github/copilot-instructions.md,.github/instructions/**,.vscode/settings.json,.vscode/mcp.json,.gitignore}',
  );
  watcher.onDidCreate(rescanSoon);
  watcher.onDidChange(rescanSoon);
  watcher.onDidDelete(rescanSoon);
  ctx.subscriptions.push(watcher, { dispose: () => rescanTimer && clearTimeout(rescanTimer) });

  void remoteFallbackNotice(ctx);

  refresh(false);
  checkBudgets();
  // The status bar follows the session closely (one file read); the sidebar re-runs a full
  // scan with git subprocesses, so only every quarter of an hour — or on demand.
  let ticks = 0;
  timer = setInterval(() => {
    refresh(false);
    checkBudgets();
    checkRunaway();
    if (++ticks % 45 === 0) {
      sidebar.refresh();
    }
  }, 20_000);
  ctx.subscriptions.push({ dispose: () => timer && clearInterval(timer) });
}

let rescanTimer: NodeJS.Timeout | undefined;

/** Sidebar and panel re-scan once things settle: one pass for a burst of changes. */
function rescanSoon(): void {
  if (rescanTimer) {
    clearTimeout(rescanTimer);
  }
  rescanTimer = setTimeout(() => {
    rescanTimer = undefined;
    sidebar.refresh();
    refreshPanel();
  }, 750);
}

/**
 * Where to look for transcripts. A window opened without a folder has no workspace folder,
 * but Claude Code still runs there — with the home directory as its cwd, so its transcripts
 * land in `projects/<encoded home>`. Falling back to the home directory is what makes the
 * status bar appear in such a window; the scans (panel, sidebar) keep using the workspace
 * folder alone, because "the project" is a different question from "the chat next door".
 */
function transcriptRoot(): string {
  return vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? os.homedir();
}

/**
 * Housekeeping: what every past conversation weighs, grouped by the folder it belongs to,
 * with the folders that no longer exist at the top.
 *
 * This is the one screen that looks beyond the current project, because the question it
 * answers — what do these archives weigh — is about the machine, not about the folder open.
 * Everywhere else the scope stays on this project.
 *
 * Conversations go to the operating system's trash, never to an unlink: removing one is then
 * recoverable, which is a better answer than warning the user that it would not be. Nothing
 * is preselected, and the modal names the exact number of conversations and megabytes.
 */
async function cleanupArchives(): Promise<void> {
  const conversations = await vscode.window.withProgress(
    { location: vscode.ProgressLocation.Notification, title: 'Vox AI: measuring conversation archives…' },
    () => recentConversations(transcriptRoot(), { scope: 'everywhere', perTool: Infinity }),
  );
  const groups = groupForCleanup(conversations);
  if (!groups.length) {
    vscode.window.showInformationMessage('Vox AI: no conversation archive found.');
    return;
  }

  const total = groups.reduce((n, g) => n + g.bytes, 0);
  type Row = vscode.QuickPickItem & { group?: CleanupGroup };
  // The row used to read "627 MB — ~/Sites/my-app", which puts the project folder where the
  // object of the sentence goes: it looks like the folder is what gets deleted. What is
  // deleted is the chat logs; the folder is only where the conversations were held. So the
  // logs are the subject, the path is demoted to context, and every row says so outright.
  const rows: Row[] = groups.map((g) => ({
    label: `${g.missing ? '$(warning) ' : ''}${humanBytes(g.bytes)} of chat logs — ${
      g.conversations.length
    } conversation${g.conversations.length > 1 ? 's' : ''}`,
    description: `${g.tool} · held in ${shortPath(g.project)}`,
    // One short line each: this is a QuickPick row, not a paragraph — anything longer is
    // truncated mid-sentence and the reassurance never reaches the reader.
    detail: g.missing
      ? '$(trash) Project folder gone — only these logs are left.'
      : g.remote
        ? '$(device-desktop) Logs are on this disk; the project is remote.'
        : g.deletable
          ? '$(shield) Logs only — your code is untouched.'
          : '$(lock) Codex database — not written to by this extension.',
    picked: false,
  }));
  rows.forEach((r, i) => (r.group = groups[i]));

  const picked = await vscode.window.showQuickPick(
    rows.filter((r) => r.group?.deletable),
    {
      canPickMany: true,
      title: `Chat logs only — no project file is ever touched · ${humanBytes(total)} across ${
        conversations.length
      } conversations`,
      placeHolder:
        'Pick the chat logs to move to the Trash. Your code stays where it is. Nothing is selected by default.',
    },
  );
  if (!picked?.length) {
    return;
  }

  const doomed = picked.flatMap((r) => r.group?.conversations ?? []);
  const bytes = doomed.reduce((n, c) => n + (c.bytes ?? 0), 0);
  const go = 'Move to Trash';
  const answer = await vscode.window.showInformationMessage(
    `Move ${doomed.length} chat log${doomed.length > 1 ? 's' : ''} (${humanBytes(bytes)}) to the Trash?\n\n` +
      'These are conversation transcripts only. No project folder, and no file of yours, ' +
      'is touched — nothing leaves the archive folders Claude and Copilot write to.\n\n' +
      'You can restore them from the Trash. The conversation running right now is kept.',
    { modal: true },
    go,
  );
  if (answer !== go) {
    return;
  }

  const result = await vscode.window.withProgress(
    { location: vscode.ProgressLocation.Notification, title: 'Vox AI: moving conversations to the Trash…' },
    () =>
      deleteArchives(doomed, {
        protect: currentUsage(transcriptRoot())?.sessionFile,
        // The OS trash, not an unlink: recoverable by design, so nothing here is a one-way door.
        remove: (file) =>
          Promise.resolve(
            vscode.workspace.fs.delete(vscode.Uri.file(file), { recursive: true, useTrash: true }),
          ),
      }),
  );
  pinnedCache = undefined;
  refresh(false);

  const notes = [
    `Vox AI: ${result.deleted} conversation${result.deleted > 1 ? 's' : ''} moved to the Trash, ${humanBytes(result.bytes)} freed.`,
    ...(result.skipped.length ? [`${result.skipped.length} kept — ${result.skipped[0].reason}.`] : []),
    ...(result.failed.length ? [`${result.failed.length} could not be moved: ${result.failed[0].reason}.`] : []),
  ];
  // Whatever happened is reported as it happened: a partial result never poses as a clean one.
  (result.failed.length ? vscode.window.showWarningMessage : vscode.window.showInformationMessage)(
    notes.join(' '),
  );
}

function ago(d: Date): string {
  const min = Math.round((Date.now() - d.getTime()) / 60_000);
  if (min < 2) {
    return 'just now';
  }
  if (min < 90) {
    return `${min} min ago`;
  }
  const h = Math.round(min / 60);
  return h < 36 ? `${h} h ago` : `${Math.round(h / 24)} days ago`;
}

/**
 * The list behind the status bar figure — every conversation this machine can account for,
 * across Claude, Copilot and Codex. The bar shows one number, so it needs one list to choose
 * it in; and since VSCode never says which side-panel chat has the focus, picking a row here
 * is the only way to aim the figure at a tool other than Claude.
 *
 * "Compact" runs Claude Code's CLI on the stored session when this host can see both the
 * transcript and the CLI (see compact.ts). Otherwise — a remote window served from the
 * laptop, no Claude Code installed — `/compact` goes to the clipboard, one paste away.
 */
async function showSessions(): Promise<void> {
  // The status bar refreshes on a 20 s tick; the list is computed now. With two chats
  // writing to the same project, a stale tick makes the two disagree — resync first.
  refresh(false);

  type Item = vscode.QuickPickItem & {
    action?: 'compact' | 'diagnostic' | 'open' | 'pin-only' | 'cleanup' | 'unpin';
    sessionId?: string;
    /** Identifies a conversation across tools, and is what the pin stores. */
    key?: string;
  };

  // Item buttons need createQuickPick — showQuickPick has no per-row buttons.
  const compactButton: vscode.QuickInputButton = {
    iconPath: new vscode.ThemeIcon('fold'),
    tooltip: 'Compact this chat',
  };
  const pinButton: vscode.QuickInputButton = {
    iconPath: new vscode.ThemeIcon('pin'),
    tooltip: 'Pin the status bar to this chat',
  };
  const unpinButton: vscode.QuickInputButton = {
    iconPath: new vscode.ThemeIcon('pinned'),
    tooltip: 'Unpin — follow the chat on screen again',
  };

  // Grouped by tool, each group behind its own separator, so hundreds of rows stay navigable.
  const buildRows = (conversations: Conversation[]): Item[] => {
    const rows: Item[] = [];
    for (const tool of ['Claude', 'Copilot', 'Codex']) {
      const group = conversations.filter((c) => c.tool === tool);
      if (!group.length) {
        continue;
      }
      rows.push({
        label: `${tool} — ${group.length} conversation${group.length > 1 ? 's' : ''}`,
        kind: vscode.QuickPickItemKind.Separator,
      });
      for (const c of group) {
        const key = conversationKey(c);
        const pin = key === pinnedId ? unpinButton : pinButton;
        rows.push({
          label: `${key === pinnedId ? '$(pinned)' : '$(comment-discussion)'} ${Math.round(c.contextTokens / 1000)}k — ${c.label}`,
          description: `${c.model ? `${c.model} · ` : ''}${ago(c.lastActivity)}`,
          // Where it was held. Across hundreds of chats from every project on the machine, a
          // title on its own says nothing about which repository it belongs to.
          detail: c.projectMissing
            ? `$(warning) ${shortPath(c.project ?? '')} — this folder no longer exists`
            : `$(folder) ${c.project ? shortPath(c.project) : 'no folder'}`,
          // Only Claude chats can be reopened from here: Copilot and Codex expose no command
          // that takes a conversation id, so those rows say plainly that they only pin.
          action: c.tool === 'Claude' ? ('open' as const) : ('pin-only' as const),
          sessionId: c.tool === 'Claude' ? c.id : undefined,
          key,
          buttons: c.tool === 'Claude' ? [pin, compactButton] : [pin],
        });
      }
    }
    return rows;
  };

  const header: Item[] = [
    {
      label: '$(fold) Compact the current chat',
      description: 'copies /compact — you paste and send',
      action: 'compact',
    },
    { label: '$(list-tree) Open the full diagnostic', action: 'diagnostic' },
    // A pin is a mode, and a mode with no visible way out is a trap. It stays at the top of
    // the list as long as it holds, so undoing it never means hunting for the right row.
    ...(pinnedId
      ? [
          {
            label: '$(pinned) Unpin the status bar',
            description: 'follow the chat on screen again',
            action: 'unpin' as const,
          },
        ]
      : []),
    {
      label: '$(trash) Clean up old conversations',
      description: 'grouped by folder, vanished folders first',
      action: 'cleanup',
    },
  ];

  /**
   * `claude-vscode.editor.open` takes the session id as its first argument — the transcript
   * file name. Without it the extension opens a brand new conversation, which is never what
   * clicking a named chat means.
   */
  const openSession = async (sessionId: string): Promise<void> => {
    try {
      await vscode.commands.executeCommand('claude-vscode.editor.open', sessionId);
    } catch {
      // Claude Code extension absent or renamed the command: nothing sensible to fall back to.
    }
  };

  const prepareCompact = async (sessionId?: string): Promise<void> => {
    const target = recentSessions(transcriptRoot(), 50).find((s) => s.id === sessionId);
    if (target && canCompactHere(target.file)) {
      await runCompact(target);
      return;
    }
    await vscode.env.clipboard.writeText('/compact');
    try {
      if (sessionId) {
        await openSession(sessionId);
      }
      await vscode.commands.executeCommand('claude-vscode.focus');
    } catch {
      // Claude Code extension absent or renamed the command: the clipboard part still holds.
    }
    vscode.window.setStatusBarMessage('Vox AI: "/compact" copied — paste it into the chat and send.', 8000);
  };

  const qp = vscode.window.createQuickPick<Item>();
  qp.title = 'Conversations in this project — context size of each, across tools';
  qp.items = header;
  // Shown empty, then filled as each batch lands: Claude arrives at once, Copilot's hundreds
  // of archives over the next second. The alternative — build the whole list first — freezes
  // VSCode for that second, which is never worth a tidier first frame.
  qp.busy = true;
  let open = true;
  qp.onDidHide(() => {
    open = false;
    qp.dispose();
  });
  void recentConversations(transcriptRoot(), {
    onProgress: (soFar) => {
      if (open) {
        qp.items = [...header, ...buildRows(soFar)];
      }
    },
  }).then(() => {
    if (open) {
      qp.busy = false;
    }
  });
  qp.onDidTriggerItemButton((e) => {
    qp.hide();
    if (e.button === compactButton) {
      void prepareCompact(e.item.sessionId);
      return;
    }
    pinnedId = e.button === unpinButton ? undefined : e.item.key;
    void memento?.update(PIN_KEY, pinnedId);
    refresh(false);
  });
  qp.onDidAccept(() => {
    const pick = qp.selectedItems[0];
    qp.hide();
    if (pick?.action === 'pin-only' && pick.key) {
      // Accepting such a row used to do nothing at all, which read as "it opened Claude" —
      // the picker closed and focus fell back to whatever was behind it. Pin instead: it is
      // the only action these rows have, and the one the user came for.
      pinnedId = pick.key;
      void memento?.update(PIN_KEY, pinnedId);
      refresh(false);
    } else if (pick?.action === 'open' && pick.sessionId) {
      void openSession(pick.sessionId);
    } else if (pick?.action === 'compact') {
      void prepareCompact(activeChatSession().sessionId);
    } else if (pick?.action === 'unpin') {
      pinnedId = undefined;
      void memento?.update(PIN_KEY, undefined);
      refresh(false);
    } else if (pick?.action === 'cleanup') {
      void cleanupArchives();
    } else if (pick?.action === 'diagnostic') {
      showDoctor();
    }
  });
  qp.show();
}

/**
 * Transcripts record everything that hit the screen. Kept out of the panel: several MB per
 * session. The report contains only counts — never an excerpt.
 */
async function checkTranscripts(): Promise<void> {
  const r = await vscode.window.withProgress(
    { location: vscode.ProgressLocation.Notification, title: 'Vox AI: scanning transcripts…' },
    async () => scanTranscripts(vscode.workspace.workspaceFolders?.[0]?.uri.fsPath),
  );
  const read = r.filesScanned - r.unreadable;
  const coverage = r.truncated
    ? ` Scan incomplete: ${read} of ${r.filesFound} log(s) read in full, newest first — the rest were not checked.`
    : '';
  if (!r.filesWithSecrets) {
    if (r.truncated) {
      vscode.window.showWarningMessage(`Vox AI: no credentials in the logs read so far.${coverage}`);
    } else {
      vscode.window.showInformationMessage(`Vox AI: no credentials spotted in ${read} conversation log(s).`);
    }
    return;
  }
  vscode.window.showWarningMessage(
    `Vox AI: ${r.filesWithSecrets} of ${read} conversation log(s) read contain credentials ` +
      `(${r.kinds.join(', ')}) — ${r.tools.join(', ')}. These files sit on your disk: clearing a ` +
      'chat erases nothing. Revoke the keys involved, then delete the logs.' +
      coverage,
  );
}

/**
 * In an SSH window with no remote install, VSCode falls back to running us locally
 * (extensionKind lists "ui" second). Everything we scan then describes the wrong machine —
 * the laptop's ~/.claude while the developer works on the VM. Say it once per host, and
 * offer to fix it rather than explain it.
 */
async function remoteFallbackNotice(ctx: vscode.ExtensionContext): Promise<void> {
  const host = vscode.env.remoteName;
  if (!host || ctx.extension.extensionKind !== vscode.ExtensionKind.UI) {
    return;
  }
  const dismissKey = `remoteNotice.${host}`;
  if (ctx.globalState.get<boolean>(dismissKey)) {
    return;
  }

  const install = 'Install on the remote host';
  const never = "Don't show again";
  const pick = await vscode.window.showWarningMessage(
    `Vox AI Guide is running on your local machine: it sees your local AI configuration, ` +
      `not the remote host's. Install it on "${host}" to diagnose that machine.`,
    install,
    never,
  );
  if (pick === never) {
    await ctx.globalState.update(dismissKey, true);
  } else if (pick === install) {
    await installOnRemote(ctx);
  }
}

/**
 * The extension deploys itself: it rebuilds its own .vsix from the bytes already running
 * locally, writes it to the remote /tmp through the extension API — a remote window has
 * native access to the host's filesystem — and hands it to VSCode's installer. No scp, no
 * terminal, no network, and nothing to verify: the artefact is the running copy itself.
 */
async function installOnRemote(ctx: vscode.ExtensionContext): Promise<boolean> {
  try {
    await deployToRemote(ctx);
    return true;
  } catch (e) {
    // Self-deploy failed (unwritable /tmp, exotic remote): leave the manual gesture.
    const version = ctx.extension.packageJSON.version as string;
    await vscode.env.clipboard.writeText(`code --install-extension /tmp/vox-ai-guide-${version}.vsix`);
    vscode.window.showWarningMessage(
      `Vox AI: self-install failed — ${e instanceof Error ? e.message : String(e)}. ` +
        `Manual path: scp vox-ai-guide-${version}.vsix to the host's /tmp, then run the ` +
        'command now in your clipboard from the remote window terminal.',
    );
    return false;
  }
}

/**
 * The session id of the chat tab the user is looking at.
 *
 * VSCode tells us which tab is active and what it is called, but not which conversation it
 * holds; the Claude Code extension's own workspace state lists its open chats with the title
 * it gave each tab. Those titles are the same strings VSCode paints on the tabs — ellipsis
 * included, since both come from that extension — so the title joins the two halves.
 *
 * Position would be simpler and is wrong: the stored list reorders when tabs are moved or
 * reopened, which points the figure at the neighbouring conversation without any sign.
 *
 * Returns undefined for a chat docked in the side panel: that is a WebviewView, invisible to
 * the tab API. Also undefined when no stored title matches, because naming the wrong chat is
 * worse than falling back and saying so.
 */
function activeChatSession(): { onChatTab: boolean; sessionId?: string } {
  const root = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
  if (!root) {
    return { onChatTab: false };
  }

  let active: vscode.Tab | undefined;
  for (const group of vscode.window.tabGroups.all) {
    const tab = group.activeTab;
    const input = tab?.input as { viewType?: unknown } | undefined;
    if (!tab || typeof input?.viewType !== 'string' || !/claude/i.test(input.viewType)) {
      continue;
    }
    // The focused group's active tab wins; another group's only stands in for it.
    if (group.isActive) {
      active = tab;
      break;
    }
    active ??= tab;
  }
  if (!active) {
    return { onChatTab: false };
  }
  // A brand new chat has a tab but no stored session and no transcript: it is on screen and
  // it is empty, which is a figure of its own — not a reason to show the neighbour's.
  return { onChatTab: true, sessionId: openChatTabs(root).find((t) => t.title === active?.label)?.sessionId };
}

function refresh(verbose: boolean): void {
  const cfg = vscode.workspace.getConfiguration('voxAiGuide');
  if (cfg.get<boolean>('statusBar.enabled') === false) {
    status.hide();
    return;
  }

  // The chat tab on screen wins, always. A pin exists for what VSCode cannot report — a chat
  // docked in the side panel, or a Copilot or Codex conversation — so it must never override
  // the one signal we do have: making the pin win froze the figure on tab switches, which
  // reads as the bar being broken.
  const { onChatTab, sessionId } = activeChatSession();
  const claude = recentSessions(transcriptRoot());
  const asConversation = (s: SessionBrief): Conversation => ({ tool: 'Claude', ...s });
  const usage = onChatTab
    ? claude.filter((s) => s.id === sessionId).map(asConversation)[0]
    : pinnedId
      ? pinnedConversation(pinnedId)
      : claude.slice(0, 1).map(asConversation)[0];

  // An empty chat on screen measures zero — that is an answer, and hiding the bar instead
  // would leave the previous conversation's figure standing as if it were this one's.
  if (onChatTab && !usage) {
    status.text = '0k';
    status.tooltip = new vscode.MarkdownString(
      'This chat has not sent a message yet, so it costs nothing so far.',
    );
    status.backgroundColor = undefined;
    status.show();
    return;
  }

  if (!usage || !usage.contextTokens) {
    status.hide();
    if (verbose) {
      vscode.window.showInformationMessage('Vox AI: no Claude session detected here.');
    }
    return;
  }

  const live = onChatTab;
  const pinned = !live && Boolean(pinnedId);
  const threshold = cfg.get<number>('statusBar.warnAtTokens') ?? 150_000;
  const k = Math.round(usage.contextTokens / 1000);
  const hot = usage.contextTokens >= threshold;
  const money = spendSignals(usage, threshold);

  // The figure alone, with no decorative icon: `$(symbol-namespace)` drew a `{ }` that means
  // "namespace" in every other VSCode surface and nothing at all here. Only the two icons
  // that carry information remain — pinned, and over threshold.
  status.text = `${pinned ? '$(pin) ' : ''}${k}k${hot ? ' $(warning)' : ''}`;
  status.tooltip = new vscode.MarkdownString(
    [
      `**${usage.label || 'Untitled chat'}** — ${usage.contextTokens.toLocaleString('en-GB')} context tokens`,
      '',
      `Tool: ${usage.tool}`,
      `Model: \`${usage.model ?? 'unknown'}\``,
      // Sub-agents are a Claude notion, and the count needs its transcript.
      ...(usage.file ? [`Subagents spawned: ${subagentCount(usage.file)}`] : []),
      '',
      live
        ? 'This is the chat open in front of you.'
        : pinned
        ? `Pinned to this ${usage.tool} conversation: the figure stays here whatever else writes. Click to unpin or pin another.`
        : 'This is the conversation that wrote *last* — which may be a terminal `claude` rather ' +
          'than the one you are reading. Click a chat to pin the bar to it.',
      '',
      hot
        ? `Past ${Math.round(threshold / 1000)}k, every turn resends this whole history. ` +
          'Click for the chat list and a ready-to-paste `/compact`.'
        : 'Click for the list of recent chats, each with its own counter.',
      ...(money.lines.length ? ['', ...money.lines] : []),
    ].join('\n'),
  );
  if (money.over) {
    status.text += ' $(alert)';
  }
  status.backgroundColor = money.over
    ? new vscode.ThemeColor('statusBarItem.errorBackground')
    : hot || money.warn
      ? new vscode.ThemeColor('statusBarItem.warningBackground')
      : undefined;
  status.show();

  if (live && hot && usage.file) {
    offerCompactOnResume({ ...usage, file: usage.file });
  }

  if (verbose) {
    showDoctor();
  }
}

/**
 * The money side of the status bar: what the next message will cost on its input side,
 * how long the cache stays warm, what this chat and today have cost, against the budgets.
 * Dollars at list prices — an estimate of API cost; on a subscription, a measure of weight.
 */
function spendSignals(usage: Conversation, threshold: number): { lines: string[]; warn: boolean; over: boolean } {
  const cfg = vscode.workspace.getConfiguration('voxAiGuide');
  const lines: string[] = [];
  let warn = false;
  let over = false;
  if (usage.tool !== 'Claude') {
    return { lines, warn, over };
  }

  if (usage.lastReplyAt) {
    const ttl = cacheTtlMs(usage.cacheTtl);
    const left = ttl - (Date.now() - usage.lastReplyAt.getTime());
    const warm = left > 0;
    const cost = usd(nextTurnInputUsd(usage.contextTokens, usage.model, warm, usage.cacheTtl ?? '5m'));
    lines.push(
      warm
        ? `Next message: ≈ ${cost} to re-read the history — cache warm for ${Math.ceil(left / 60_000)} more min`
        : usage.cacheTtl
          ? `Next message: ≈ ${cost} — the cache has expired, the whole history is written again`
          : `Next message: up to ≈ ${cost} — the cache may have expired (its lifetime is not recorded)`,
    );
  }

  const sessionBudget = cfg.get<number>('budget.sessionUsd') ?? 0;
  try {
    const chat = usage.file ? chatTotalUsd(usage.file) : undefined;
    if (chat && chat.usd > 0) {
      lines.push(
        `This chat so far: ${chat.complete ? '' : 'at least '}${usd(chat.usd)}, helpers included` +
          (sessionBudget > 0 ? ` — ${usd(sessionBudget)} budget` : ''),
      );
      if (sessionBudget > 0 && chat.usd >= sessionBudget * 0.8) {
        warn = true;
        over ||= chat.usd >= sessionBudget;
      }
    }
  } catch (e) {
    log.appendLine(`spend (chat): ${e instanceof Error ? e.message : String(e)}`);
  }

  const daily = cfg.get<number>('budget.dailyUsd') ?? 0;
  if (daily > 0) {
    try {
      const today = spendBreakdownCached(undefined, { since: startOfToday(), everywhere: true });
      const spent = today?.usd ?? 0;
      lines.push(
        `Today, every project: ${today?.partial ? 'at least ' : ''}${usd(spent)} of ${usd(daily)} budget` +
          (today?.partial ? ' (partial read)' : ''),
      );
      over ||= spent >= daily;
      warn ||= spent >= daily * 0.8;
    } catch (e) {
      log.appendLine(`spend (today): ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  return { lines, warn, over };
}

/**
 * Budgets are checked on their own clock, whatever the status bar shows or whether it is shown
 * at all: an alert that depends on which chat happens to be on screen is not an alert.
 */
function checkBudgets(): void {
  const cfg = vscode.workspace.getConfiguration('voxAiGuide');
  const daily = cfg.get<number>('budget.dailyUsd') ?? 0;
  if (daily > 0) {
    try {
      const today = spendBreakdownCached(undefined, { since: startOfToday(), everywhere: true });
      const spent = today?.usd ?? 0;
      if (spent >= daily * 0.8) {
        warnBudgetOnce('day', spent >= daily ? 100 : 80, spent, daily, !!today?.partial);
      }
    } catch (e) {
      log.appendLine(`budget (today): ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  const perChat = cfg.get<number>('budget.sessionUsd') ?? 0;
  if (perChat > 0) {
    const recent = Date.now() - 3_600_000;
    for (const dir of allClaudeTranscriptDirs()) {
      let names: string[];
      try {
        names = fs.readdirSync(dir).filter((n) => n.endsWith('.jsonl'));
      } catch {
        continue;
      }
      for (const n of names) {
        const file = path.join(dir, n);
        try {
          if (fs.statSync(file).mtimeMs < recent) {
            continue;
          }
          const t = chatTotalUsd(file);
          if (t && t.usd >= perChat * 0.8) {
            warnBudgetOnce(file, t.usd >= perChat ? 100 : 80, t.usd, perChat, !t.complete);
          }
        } catch (e) {
          log.appendLine(`budget (chat): ${e instanceof Error ? e.message : String(e)}`);
        }
      }
    }
  }
}

let lastRunawayCheck = 0;

/**
 * Two things a daily budget sees too late: spend that suddenly runs away (a loop, a swarm of
 * helpers, a huge context re-sent turn after turn), and helpers quietly running on the most
 * expensive model. Both read the last 15 minutes, every project, once a minute.
 */
function checkRunaway(): void {
  if (Date.now() - lastRunawayCheck < 60_000) {
    return;
  }
  lastRunawayCheck = Date.now();
  const cfg = vscode.workspace.getConfiguration('voxAiGuide');
  const rate = cfg.get<number>('budget.hourlyRateUsd') ?? 25;
  const helpersAlert = cfg.get<boolean>('alerts.expensiveHelpers') !== false;
  if (rate <= 0 && !helpersAlert) {
    return;
  }
  const windowMs = 15 * 60_000;
  let recent;
  try {
    // Rounded to the minute so the 60 s memo is shared with nothing stale.
    const since = Math.floor(Date.now() / 60_000) * 60_000 - windowMs;
    recent = spendBreakdownCached(undefined, { since, everywhere: true });
  } catch (e) {
    log.appendLine(`runaway: ${e instanceof Error ? e.message : String(e)}`);
    return;
  }
  if (!recent) {
    return;
  }

  const perHour = recent.usd * (3_600_000 / windowMs);
  if (rate > 0 && perHour >= rate) {
    const hour = new Date().toISOString().slice(0, 13);
    const done = globalState.get<string[]>(RUNAWAY_KEY, []).slice(-50);
    if (!done.includes(hour)) {
      void globalState.update(RUNAWAY_KEY, [...done, hour]);
      const top = [...recent.chats].sort((a, b) => b.cost - a.cost)[0];
      const where = top
        ? ` Most of it: “${chatLabelOf(top.file)}” (${usd(top.cost)}` +
          (top.helperRuns ? `, ${top.helperRuns} helper run${top.helperRuns > 1 ? 's' : ''}` : '') +
          ').'
        : '';
      void vscode.window
        .showWarningMessage(
          `Vox AI: Claude spend is running at ≈ ${usd(perHour)}/hour — ` +
            `${recent.partial ? 'at least ' : ''}${usd(recent.usd)} in the last 15 minutes, past your ` +
            `${usd(rate)}/hour alert.${where}`,
          'See where it went',
          'Change the threshold',
        )
        .then((c) => {
          if (c === 'See where it went') {
            showDoctor({ mode: 'map', tab: 'report' });
          } else if (c === 'Change the threshold') {
            void vscode.commands.executeCommand('workbench.action.openSettings', 'voxAiGuide.budget.hourlyRateUsd');
          }
        });
    }
  }

  if (helpersAlert) {
    const warned = globalState.get<string[]>(HELPER_MODEL_KEY, []).slice(-200);
    for (const chat of recent.chats) {
      const costly = chat.helpers.filter((h) => isExpensiveModel(h.model));
      const spent = costly.reduce((n, h) => n + h.usd, 0);
      if (spent < 0.5 || warned.includes(chat.file)) {
        continue;
      }
      warned.push(chat.file);
      void globalState.update(HELPER_MODEL_KEY, warned);
      const models = [...new Set(costly.map((h) => h.model.replace(/^claude-/, '')))].join(', ');
      void vscode.window
        .showWarningMessage(
          `Vox AI: helper agents in “${chatLabelOf(chat.file)}” run on ${models} — ` +
            `${usd(spent)} in the last 15 minutes. Lookups and searches rarely need it: a small model ` +
            'does them for a fraction of the price.',
          'Use a small model',
        )
        .then((c) => {
          if (c === 'Use a small model') {
            showDoctor({ mode: 'review', fixId: 'explore-on-haiku' });
          }
        });
      break; // one at a time
    }
  }
}

/**
 * One notification per level, per day for the daily budget, per chat for the session one —
 * across reloads. The budget is part of the key: raising it re-arms the alert.
 */
function warnBudgetOnce(scope: 'day' | string, level: 80 | 100, spent: number, budget: number, partial: boolean): void {
  const day = new Date(startOfToday()).toISOString().slice(0, 10);
  const store = scope === 'day' ? BUDGET_KEY : SESSION_BUDGET_KEY;
  const id = scope === 'day' ? day : scope;
  const key = `${id}:${budget}:${level}`;
  const all = globalState.get<string[]>(store, []);
  const kept = scope === 'day' ? all.filter((k) => k.startsWith(day)) : all.slice(-200);
  if (kept.includes(key) || (level === 80 && kept.includes(`${id}:${budget}:100`))) {
    return;
  }
  void globalState.update(store, [...kept, key]);
  const amount = `${partial ? 'at least ' : ''}${usd(spent)}`;
  const what =
    scope === 'day'
      ? `today's Claude spend is ${amount}`
      : `the chat “${chatLabelOf(scope)}” has cost ${amount} so far, helpers included,`;
  const budgetName = scope === 'day' ? 'daily' : 'per-chat';
  const text =
    (level === 100
      ? `Vox AI: ${what} past your ${usd(budget)} ${budgetName} budget`
      : `Vox AI: ${what} 80% of your ${usd(budget)} ${budgetName} budget`) +
    ` (list prices${scope === 'day' ? ', every project' : ''}${partial ? '; not every file could be read in time' : ''}).`;
  const show = level === 100 ? vscode.window.showWarningMessage : vscode.window.showInformationMessage;
  void show(text, 'See where it went').then((c) => {
    if (c === 'See where it went') {
      showDoctor({ mode: 'map', tab: 'report' });
    }
  });
}

/**
 * The one moment compacting pays for sure: a heavy chat brought back on screen after its
 * prompt cache expired. Its next message would re-read the whole history at full price;
 * compacting now costs about that once, and every following turn starts from the summary.
 * A paused chat nobody reopens costs nothing — so we never compact in the background.
 */
function offerCompactOnResume(chat: Conversation & { file: string }): void {
  const cfg = vscode.workspace.getConfiguration('voxAiGuide');
  // The cache clock starts at the model's last answer, not at the file's mtime: a tool
  // result or a hook can touch the file long after the last cached write.
  const since = (chat.lastReplyAt ?? chat.lastActivity).getTime();
  const idle = Date.now() - since;
  const after = cfg.get<number>('compactOnResume.afterMinutes') ?? 0;
  const ttl = after > 0 ? after * 60_000 : cacheTtlMs(chat.cacheTtl);
  const key = `${chat.id}@${since}`;
  if (
    cfg.get<boolean>('compactOnResume.enabled') === false ||
    idle < ttl ||
    offeredCompact.has(key) ||
    !canCompactHere(chat.file)
  ) {
    return;
  }
  offeredCompact.add(key);

  const k = Math.round(chat.contextTokens / 1000);
  const mins = Math.floor(idle / 60_000);
  const quiet = mins >= 120 ? `${Math.floor(mins / 60)} hours` : mins >= 60 ? 'over an hour' : `${mins} minutes`;
  void vscode.window
    .showInformationMessage(
      `Vox AI: this chat has been idle ${quiet}, so its cache ` +
        `${chat.cacheTtl || after > 0 ? 'has' : 'has probably'} expired. Your next message would write all ${k}k tokens back into it ` +
        `(≈ ${usd(nextTurnInputUsd(chat.contextTokens, chat.model, false, chat.cacheTtl ?? '5m'))}). Compact it first?`,
      'Compact now',
      'Not now',
    )
    .then((choice) => {
      if (choice === 'Compact now') {
        void runCompact(chat);
      }
    });
}

async function runCompact(chat: { id: string; file: string; label: string; contextTokens: number }): Promise<void> {
  const before = Math.round(chat.contextTokens / 1000);
  if (await compactSession(chat, log)) {
    const after = recentSessions(transcriptRoot(), 50).find((s) => s.id === chat.id);
    vscode.window.setStatusBarMessage(
      `Vox AI: chat compacted — ${before}k → ${after ? Math.round(after.contextTokens / 1000) : '?'}k tokens`,
      10_000,
    );
  } else {
    void vscode.window.showWarningMessage(
      'Vox AI: compaction failed — see the "Vox AI Guide" output. Type /compact in the chat instead.',
    );
  }
  refresh(false);
}

export function deactivate(): void {
  if (timer) {
    clearInterval(timer);
  }
}
