import * as os from 'os';
import * as path from 'path';
import * as fs from 'fs';

/** Location of "managed" settings (deployed by IT, cannot be overridden). */
export function managedDir(): string {
  switch (process.platform) {
    case 'darwin':
      return '/Library/Application Support/ClaudeCode';
    case 'win32':
      return 'C:\\Program Files\\ClaudeCode';
    default:
      return '/etc/claude-code';
  }
}

/** Claude Code's own folder; `CLAUDE_CONFIG_DIR` moves it, as Claude Code itself honours. */
export function claudeUserDir(): string {
  const custom = process.env.CLAUDE_CONFIG_DIR?.trim();
  if (custom) {
    return path.resolve(custom.replace(/^~(?=$|[\\/])/, os.homedir()));
  }
  return path.join(os.homedir(), '.claude');
}

/**
 * Claude Code stores transcripts under ~/.claude/projects/<encoded path>/.
 * The encoding replaces every non-alphanumeric character with a dash:
 *   /Users/you/Sites/some.project  ->  -Users-you-Sites-some-project
 */
export function encodeProjectDir(absPath: string): string {
  return absPath.replace(/[^a-zA-Z0-9]/g, '-');
}

/** Resolves a workspace's transcript directory, falling back to a lenient search. */
export function projectTranscriptDir(workspaceRoot: string): string | undefined {
  const root = path.join(claudeUserDir(), 'projects');
  const exact = path.join(root, encodeProjectDir(workspaceRoot));
  if (fs.existsSync(exact)) {
    return exact;
  }
  // Fallback: the encoding may have changed across versions. Accept a directory whose name
  // ends with the workspace's own folder name as a whole segment — and only when exactly one
  // does: `-Users-a-app` must not pass for `-Users-b-my-app`, nor two `app` folders for one.
  const base = path.basename(workspaceRoot).replace(/[^a-zA-Z0-9]/g, '-');
  try {
    const match = fs
      .readdirSync(root, { withFileTypes: true })
      .filter((d) => d.isDirectory() && d.name.endsWith(`-${base}`))
      .map((d) => path.join(root, d.name));
    return match.length === 1 ? match[0] : undefined;
  } catch {
    return undefined;
  }
}

/**
 * VSCode "User" directories on this machine, one per installed product variant.
 * `workspaceStorage/<hash>/chatSessions/` under these is where VSCode itself archives
 * Copilot chats — the only local trace of Copilot usage.
 */
export function vscodeUserDirs(): string[] {
  const home = os.homedir();
  const base =
    process.platform === 'darwin'
      ? path.join(home, 'Library', 'Application Support')
      : process.platform === 'win32'
        ? (process.env.APPDATA ?? path.join(home, 'AppData', 'Roaming'))
        : (process.env.XDG_CONFIG_HOME ?? path.join(home, '.config'));
  return ['Code', 'Code - Insiders', 'VSCodium']
    .map((product) => path.join(base, product, 'User'))
    .filter(exists);
}

export function codexUserDir(): string {
  return path.join(os.homedir(), '.codex');
}

export function exists(p: string): boolean {
  try {
    fs.accessSync(p);
    return true;
  } catch {
    return false;
  }
}

/**
 * A rules folder holds two kinds of file: those that load on every turn and those that load
 * only when a matching file is in play. Claude Code's `.claude/rules/*.md` are conditional when
 * their frontmatter has `paths:`; Copilot's `*.instructions.md` attach by `applyTo:` and are not
 * attached automatically without one — except `applyTo: '**'`, which means everywhere.
 */
export function splitRuleLines(dir: string, field: 'paths' | 'applyTo'): { always: number; conditional: number } {
  const out = { always: 0, conditional: 0 };
  const walk = (p: string, depth: number) => {
    if (depth > 4) {
      return;
    }
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(p, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (e.name.startsWith('.') || e.name === 'node_modules') {
        continue;
      }
      const child = path.join(p, e.name);
      if (e.isDirectory()) {
        walk(child, depth + 1);
      } else if (e.isFile() && /\.md$/i.test(e.name)) {
        const n = countLines(child);
        const fm = frontmatterField(child, field);
        const everywhere = fm !== undefined && /^['"]?\*\*(\/\*)?['"]?$/.test(fm.trim());
        const always = field === 'paths' ? fm === undefined || everywhere : everywhere;
        out[always ? 'always' : 'conditional'] += n;
      }
    }
  };
  walk(dir, 0);
  return out;
}

/** The raw value of one frontmatter key (`''` for a key whose value is a YAML list), or undefined. */
function frontmatterField(file: string, key: string): string | undefined {
  let text: string;
  try {
    text = fs.readFileSync(file, 'utf8').slice(0, 8192);
  } catch {
    return undefined;
  }
  const m = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---/.exec(text);
  if (!m) {
    return undefined;
  }
  const line = new RegExp(`^${key}\\s*:(.*)$`, 'm').exec(m[1]);
  return line ? line[1].trim() : undefined;
}

/** Lines of text in a file, or in every text file under a folder (a `rules/` directory). */
export function countLines(p: string, depth = 0): number {
  let st: fs.Stats;
  try {
    st = fs.statSync(p);
  } catch {
    return 0;
  }
  if (st.isDirectory()) {
    if (depth > 4) {
      return 0;
    }
    let n = 0;
    try {
      for (const e of fs.readdirSync(p)) {
        if (!e.startsWith('.') && (depth === 0 || !/node_modules/.test(e))) {
          const child = path.join(p, e);
          if (/\.(md|mdc|txt)$/i.test(e) || fs.statSync(child).isDirectory()) {
            n += countLines(child, depth + 1);
          }
        }
      }
    } catch {
      // Unreadable folder: what was counted so far stands.
    }
    return n;
  }
  try {
    const text = fs.readFileSync(p, 'utf8');
    if (!text) {
      return 0;
    }
    const n = text.split('\n').length;
    return text.endsWith('\n') ? n - 1 : n;
  } catch {
    return 0;
  }
}

/**
 * JSON with comments and trailing commas, as VS Code and Claude Code both accept. Strips
 * `//` and `/* *\/` comments and dangling commas outside strings, then parses.
 */
export function parseJsonc(text: string): unknown {
  let out = '';
  let i = 0;
  const n = text.length;
  if (text.charCodeAt(0) === 0xfeff) {
    i = 1;
  }
  while (i < n) {
    const c = text[i];
    if (c === '"') {
      let j = i + 1;
      while (j < n && text[j] !== '"') {
        j += text[j] === '\\' ? 2 : 1;
      }
      out += text.slice(i, j + 1);
      i = j + 1;
    } else if (c === '/' && text[i + 1] === '/') {
      while (i < n && text[i] !== '\n') {
        i++;
      }
    } else if (c === '/' && text[i + 1] === '*') {
      const end = text.indexOf('*/', i + 2);
      i = end < 0 ? n : end + 2;
    } else if (c === ',') {
      let j = i + 1;
      while (j < n && /\s/.test(text[j])) {
        j++;
      }
      // Look past comments too before deciding the comma dangles.
      const ahead = text.slice(j).replace(/^(\s*(\/\/[^\n]*\n|\/\*[\s\S]*?\*\/))*\s*/, '');
      if (ahead[0] !== '}' && ahead[0] !== ']') {
        out += c;
      }
      i++;
    } else {
      out += c;
      i++;
    }
  }
  return JSON.parse(out);
}

export type JsonState = 'ok' | 'missing' | 'unreadable';

/** Reads a JSON(C) object and says whether it was there, and whether it parsed. */
export function readJsonState(p: string): { data: Record<string, unknown>; state: JsonState } {
  let text: string;
  try {
    text = fs.readFileSync(p, 'utf8');
  } catch {
    return { data: {}, state: 'missing' };
  }
  if (!text.trim()) {
    return { data: {}, state: 'ok' };
  }
  try {
    const v = parseJsonc(text);
    return v && typeof v === 'object' && !Array.isArray(v)
      ? { data: v as Record<string, unknown>, state: 'ok' }
      : { data: {}, state: 'unreadable' };
  } catch {
    return { data: {}, state: 'unreadable' };
  }
}

/** Reads JSON(C), tolerating a missing file. Returns {} when missing or unreadable. */
export function readJson(p: string): Record<string, unknown> {
  return readJsonState(p).data;
}

/**
 * Writes JSON with 2-space indentation. The previous file is kept as a timestamped `.bak`
 * (a second fix must not overwrite the first one's backup) and the new one lands by rename,
 * so a crash mid-write never leaves half a settings file. Refuses to overwrite a file that
 * exists but does not parse: rewriting it from `{}` would silently drop its content.
 */
export function writeJson(p: string, data: unknown): void {
  if (exists(p)) {
    if (readJsonState(p).state === 'unreadable') {
      throw new Error(`${path.basename(p)} does not parse as JSON; fix it by hand first — not overwritten.`);
    }
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    fs.copyFileSync(p, `${p}.${stamp}.bak`);
  }
  fs.mkdirSync(path.dirname(p), { recursive: true });
  const tmp = `${p}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
  fs.renameSync(tmp, p);
}
