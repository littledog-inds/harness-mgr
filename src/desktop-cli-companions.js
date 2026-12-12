// CLI companions of desktop apps (#637): the `code`, `cursor`, `zed`, `windsurf`... commands that an
// editor bundles but does not always put on PATH. The catalog entries in `desktop.js` carry these as
// `companionBinaries` with `kind: 'cli'`; this module finds them and reports the ones that are missing.
// Read-only: it checks PATH and the app bundle, and never runs a binary.

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const CMD_RE = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,63}$/;

// Paths are relative to the app's base directory: the `.app` bundle on macOS, and the directory of the
// main executable on Windows and Linux. `homeRelPaths` resolve against the home directory on every platform.
const cli = (command, bundled = {}, extra = {}) => ({ id: `${command}-cli`, name: command, kind: 'cli', command, bundled, ...extra });
const vscodeFork = (command, winRel = `bin/${command}.cmd`) =>
  cli(command, { darwin: [`Contents/Resources/app/bin/${command}`], win32: [winRel] });

/** CLI companions per DESKTOP_CATALOG id. */
export const DESKTOP_CLI_COMPANIONS = Object.freeze({
  // VS Code Insiders (its bundle or executable name says "Insiders") uses the command `code-insiders`; on
  // macOS its bundle still names the launcher `bin/code` (the Homebrew cask links it as `code-insiders`).
  vscode: [
    cli(
      'code',
      { darwin: ['Contents/Resources/app/bin/code'], win32: ['bin/code.cmd'], linux: ['bin/code'] },
      {
        editions: [
          {
            match: /insiders/i,
            ...cli('code-insiders', { darwin: ['Contents/Resources/app/bin/code'], win32: ['bin/code-insiders.cmd'], linux: ['bin/code-insiders'] }),
          },
        ],
      },
    ),
  ],
  'cursor-ide': [vscodeFork('cursor', 'resources/app/bin/cursor.cmd')],
  'windsurf-ide': [vscodeFork('windsurf')],
  'zed-editor': [cli('zed', { darwin: ['Contents/MacOS/cli'], linux: ['../bin/zed'] }, { altCommands: ['zeditor', 'zedit', 'zed-editor'] })],
  kiro: [vscodeFork('kiro')],
  void: [vscodeFork('void')],
  trae: [vscodeFork('trae')],
  ollama: [cli('ollama', { darwin: ['Contents/Resources/ollama'], win32: ['ollama.exe'] })],
  'lm-studio': [cli('lms', {}, { homeRelPaths: { win32: ['.lmstudio/bin/lms.exe'], default: ['.lmstudio/bin/lms'] } })],
});

/** True for a catalog companion that is a CLI command rather than a daemon binary. */
export const isCliCompanion = (companion) => companion?.kind === 'cli';

/** Add the CLI companions to the matching catalog entries (in place) and return the catalog. */
export function attachCliCompanions(catalog) {
  for (const entry of catalog) {
    const extra = DESKTOP_CLI_COMPANIONS[entry.id];
    if (extra) entry.companionBinaries = [...(entry.companionBinaries || []), ...extra];
  }
  return catalog;
}

/** Path functions for the scanned platform (a Windows install path also parses on a POSIX test host). */
const pathFor = (platform) => (platform === 'win32' ? path.win32 : path.posix);

function appBaseDir(app, platform) {
  const p = typeof app?.installPath === 'string' ? app.installPath : '';
  const P = pathFor(platform);
  if (!p || !P.isAbsolute(p)) return null;
  if (platform === 'darwin') return /\.app$/i.test(p) ? p : null;
  // A Linux `.desktop` launcher or a Windows MSIX package root has no bundled CLI hm can name.
  if (/\.desktop$/i.test(p) || app.source === 'MSIX Store') return null;
  return P.dirname(p);
}

function isRunnableFile(p, platform, fsOps) {
  try {
    const st = fsOps.statSync(p);
    return st.isFile() && (platform === 'win32' || (st.mode & 0o111) !== 0);
  } catch {
    return false;
  }
}

/** POSIX single-quote a path for a copyable shell command. */
const shQuote = (p) => `'${String(p).replaceAll("'", `'\\''`)}'`;

function remediation(command, bundledPath, platform, home) {
  if (!bundledPath) return null;
  if (platform === 'win32') return `Add "${path.win32.dirname(bundledPath)}" to your user PATH, then open a new terminal.`;
  // The launcher already sits where the link would go (Zed's `~/.local/bin/zed`): only PATH is missing.
  if (bundledPath === path.posix.join(home, '.local', 'bin', command)) return 'Add ~/.local/bin to your PATH, then open a new terminal.';
  return `mkdir -p ~/.local/bin && ln -s ${shQuote(bundledPath)} ~/.local/bin/${command}`;
}

/**
 * Check the CLI companions of one installed app: on PATH (`ok`), only inside the app bundle (`unwired`),
 * or not found (`missing`). Apps that are not installed, or only headless, get an empty list.
 *
 * @param {any} app Scanned desktop app.
 * @param {{ platform?: string, home?: string, fs?: any, resolveCommand?: (cmd: string) => string | null, verifyCommand?: (companion: any, cmd: string, resolvedPath: string) => boolean }} [opts]
 */
export function detectCliCompanions(app, opts = {}) {
  const companions = (Array.isArray(app?.companionBinaries) ? app.companionBinaries : []).filter(isCliCompanion);
  if (!app?.installed || app.headless || companions.length === 0) return [];
  const platform = opts.platform || process.platform;
  const fsOps = opts.fs || fs;
  const home = opts.home || os.homedir();
  const resolve = typeof opts.resolveCommand === 'function' ? opts.resolveCommand : () => null;
  const verify = typeof opts.verifyCommand === 'function' ? opts.verifyCommand : () => true;
  const base = appBaseDir(app, platform);
  const P = pathFor(platform);
  // Only the bundle or executable name decides the edition, never a parent directory such as `/Users/insiders`.
  const appName = app.installPath ? P.basename(String(app.installPath)) : '';
  const out = [];
  for (const listed of companions) {
    // An edition of the app (VS Code Insiders) has its own command; use it for the PATH check and the fix.
    const edition = (listed.editions || []).find((e) => e.match.test(appName));
    const comp = edition ? { ...edition, match: undefined } : listed;
    if (!CMD_RE.test(String(comp.command || ''))) continue;
    const commands = [comp.command, ...(comp.altCommands || []).filter((c) => CMD_RE.test(String(c)))];
    let onPathAt = null;
    for (const cmd of commands) {
      const found = resolve(cmd) || null;
      // A command of the same name that is another program (Linux ZFS `zed`) does not count.
      onPathAt = found && verify(comp, cmd, found) ? found : null;
      if (onPathAt) break;
    }
    const homeRel = comp.homeRelPaths ? comp.homeRelPaths[platform] || comp.homeRelPaths.default || [] : [];
    const candidates = [
      ...(base ? (comp.bundled?.[platform] || []).map((rel) => P.resolve(base, rel)) : []),
      ...homeRel.map((rel) => P.join(home, rel)),
    ];
    const bundledPath = candidates.find((p) => isRunnableFile(p, platform, fsOps) && verify(comp, comp.command, p)) || null;
    const status = onPathAt ? 'ok' : bundledPath ? 'unwired' : 'missing';
    out.push({
      id: comp.id,
      name: comp.name || comp.command,
      kind: 'cli',
      command: comp.command,
      status,
      onPath: Boolean(onPathAt),
      path: onPathAt,
      bundledPath,
      hint: status === 'unwired' ? remediation(comp.command, bundledPath, platform, home) : null,
    });
  }
  return out;
}

/** Attach `cliCompanions` to every installed app that defines CLI companions. */
export function withCliCompanions(apps, opts = {}) {
  return apps.map((app) => {
    const found = detectCliCompanions(app, opts);
    return found.length ? { ...app, cliCompanions: found } : app;
  });
}

/**
 * Doctor items for CLI companions that are not on PATH: `warn` when the app bundles the command
 * (hm shows the command that links it), `info` when hm cannot find it at all.
 *
 * @param {{ installed?: any[] } | null | undefined} desktopInfo
 */
export function collectDesktopCliItems(desktopInfo) {
  const items = [];
  for (const app of desktopInfo?.installed || []) {
    for (const comp of app?.cliCompanions || []) {
      if (comp.status === 'ok') continue;
      const unwired = comp.status === 'unwired';
      items.push({
        key: `desktop-cli:${app.id}:${comp.command}`,
        kind: 'desktop-cli',
        severity: unwired ? 'warn' : 'info',
        title: `${app.name} CLI \`${comp.command}\` not on PATH`,
        subtitle: unwired ? 'not wired' : 'not found',
        detail: unwired
          ? `${app.name} bundles \`${comp.command}\` at ${comp.bundledPath}, but no PATH directory has it. Fix: ${comp.hint}${String(comp.hint || '').startsWith('mkdir') ? ' (~/.local/bin must be on PATH)' : ''}`
          : `${app.name} is installed, but hm found no \`${comp.command}\` command on PATH or in the app. Install it from the app's settings${app.homepage ? ` (see ${app.homepage})` : ''}.`,
        harness: null,
        desktopApp: app,
        cliCompanion: comp,
        path: comp.bundledPath || app.installPath || null,
        sizeBytes: 0,
        actions: [],
      });
    }
  }
  return items;
}
