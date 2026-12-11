import { execFile } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { CACHE_TTL_MS, CacheTtl, transcriptCwd } from './usage';

/**
 * Running `/compact` for the user, instead of handing it to them through the clipboard.
 *
 * The Claude Code extension exposes no command that sends text into a chat, but its CLI does
 * the job on a stored session: `claude --resume <id> -p /compact` appends the summary to the
 * transcript exactly like the interactive command, and the chat picks it up when reopened.
 *
 * Where it runs is settled by construction, not by guessing: a child process runs on the host
 * this extension runs on. In an SSH, WSL or container window that is the server when VSCode
 * installed us there, the laptop when it fell back to us locally. So we only offer it when
 * both halves are visible from here — the chat's transcript and Claude Code's own CLI. If
 * either is missing, we are on the wrong side and the clipboard remains the honest answer.
 */

/**
 * How long a chat's prompt stays cached: the lifetime its last write used (Claude Code writes
 * 1-hour entries on subscriptions, 5-minute ones on some API setups). Unknown → 5 minutes,
 * the API default: offering a compaction a little early costs a click, offering it late
 * costs a full-price re-read.
 */
export function cacheTtlMs(ttl: CacheTtl | undefined): number {
  return CACHE_TTL_MS[ttl ?? '5m'];
}

/** The CLI shipped inside the Claude Code extension installed on *this* host, if any. */
export function claudeBinary(): string | undefined {
  const ext = vscode.extensions.getExtension('anthropic.claude-code');
  if (!ext) {
    return undefined;
  }
  const bin = path.join(
    ext.extensionPath,
    'resources',
    'native-binary',
    process.platform === 'win32' ? 'claude.exe' : 'claude',
  );
  return fs.existsSync(bin) ? bin : undefined;
}

/** True when the chat can be compacted from this host: transcript, folder and CLI are all here. */
export function canCompactHere(file: string | undefined): boolean {
  if (!file || !fs.existsSync(file) || !claudeBinary()) {
    return false;
  }
  const cwd = transcriptCwd(file);
  return Boolean(cwd && fs.existsSync(cwd));
}

/**
 * Compacts one stored chat. Its tab is closed first, so that no live Claude process holds the
 * old history in memory and writes after the summary; it is reopened from disk afterwards.
 */
export async function compactSession(
  session: { id: string; file: string; label: string },
  log: vscode.OutputChannel,
): Promise<boolean> {
  const bin = claudeBinary();
  const cwd = transcriptCwd(session.file);
  if (!bin || !cwd) {
    return false;
  }

  const tabs = vscode.window.tabGroups.all.flatMap((g) =>
    g.tabs.filter((t) => {
      const input = t.input as { viewType?: unknown } | undefined;
      return typeof input?.viewType === 'string' && /claude/i.test(input.viewType) && t.label === session.label;
    }),
  );
  const reopen = tabs.length > 0;
  if (reopen) {
    await vscode.window.tabGroups.close(tabs);
  }

  log.appendLine(`compact ${session.id} in ${cwd}`);
  const ok = await vscode.window.withProgress(
    { location: vscode.ProgressLocation.Notification, title: 'Vox AI: compacting the chat…' },
    () =>
      new Promise<boolean>((resolve) => {
        execFile(
          bin,
          ['-p', '/compact', '--resume', session.id, '--output-format', 'json'],
          { cwd, timeout: 5 * 60_000, maxBuffer: 4 * 1024 * 1024 },
          (err) => {
            if (err) {
              log.appendLine(`  failed: ${err.message.split('\n')[0]}`);
            }
            resolve(!err);
          },
        );
      }),
  );

  if (reopen) {
    try {
      await vscode.commands.executeCommand('claude-vscode.editor.open', session.id);
    } catch {
      // Claude Code renamed the command: the chat is still in its history list.
    }
  }
  return ok;
}
