import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline/promises';
import {
  c,
  padRight,
  setTheme,
  getTheme,
  listThemes,
  renderThemeSwatches,
} from '../ansi.js';
import { getThemesDir, getCustomThemeWarnings } from '../themes.js';
import { DEFAULT_CONFIG, loadConfig, saveConfigSafe, replaceConfigSafe, getConfigPath } from '../config.js';
import { resolveIconMode } from '../fonts.js';
import {
  IS_WIN,
  APP_DIR_NAME,
  LEGACY_APP_DIR_NAME,
  getConfigDir,
  getCacheDir,
  getLegacyConfigDir,
  getLegacyCacheDir,
  normalizeFsPath,
} from '../platform.js';
import {
  DEFAULT_REGISTRY_URL,
  getAppVersion,
  isInteractiveTerminal,
  cleanSingleLine,
  redactUrlForLog,
  linkUrl,
} from './shared.js';

export const PURGE_OWNED_FILES = [
  'config.json',
  'version-cache.json',
  'self-update-cache.json',
  'wsl-cache.json',
  'registry-cache.json',
];
export const PURGE_OWNED_DIRS = ['registry-cache', 'themes'];

export function reportConfigWriteFailure(ctx, res, actionDesc, fallbackPath = getConfigPath()) {
  const safePath = cleanSingleLine(res?.path || fallbackPath);
  const safeErr = cleanSingleLine(res?.error || 'unknown error');
  if (ctx.flags.has('--json')) {
    console.log(JSON.stringify({ ok: false, error: `Failed to ${actionDesc}: ${safeErr}`, path: safePath }, null, 2));
  } else {
    console.error(c.red(`Failed to ${actionDesc} (${safePath}): ${safeErr}`));
  }
  process.exitCode = 1;
}

export function reportConfigError(ctx, msg, exitCode = 2) {
  if (ctx.flags.has('--json')) {
    console.log(JSON.stringify({ ok: false, error: msg }, null, 2));
  } else {
    console.error(c.red(msg));
  }
  process.exitCode = exitCode;
}

export function persistConfigOrFail(ctx, patch, actionDesc) {
  const res = saveConfigSafe(patch);
  if (!res.ok) {
    reportConfigWriteFailure(ctx, res, actionDesc);
    return null;
  }
  return res;
}

export function isSafePurgeDir(dirPath) {
  if (typeof dirPath !== 'string' || !dirPath.trim()) return false;
  const resolved = path.resolve(dirPath);
  const root = path.parse(resolved).root;
  const home = path.resolve(os.homedir());
  const norm = (p) => (IS_WIN ? p.toLowerCase() : p).replace(/[\\/]+$/, '');
  if (!norm(resolved) || norm(resolved) === norm(root) || norm(resolved) === norm(home)) {
    return false;
  }
  const base = path.basename(resolved).toLowerCase();
  if (base !== APP_DIR_NAME && base !== LEGACY_APP_DIR_NAME) {
    return false;
  }
  try {
    const st = fs.lstatSync(resolved);
    if (st.isSymbolicLink() || !st.isDirectory()) return false;
  } catch (err) {
    if (err?.code === 'ENOENT') return true;
    return false;
  }
  return true;
}

export async function cmdConfig(ctx) {
  const { flags, positional, cliIconOverride } = ctx;
  const key = positional[0]?.toLowerCase();
  const val = positional[1]?.toLowerCase();

  if (!key || key === 'show') {
    const cfg = loadConfig();
    if (flags.has('--json')) {
      console.log(JSON.stringify({ path: getConfigPath(), config: cfg }, null, 2));
      return;
    }
    const iconState = resolveIconMode(cfg.icons, cliIconOverride);
    const effectiveRegUrl = cfg.registryUrl || DEFAULT_REGISTRY_URL;
    console.log(`\n${c.bold(c.cyan('Harness Manager Config'))}`);
    console.log(`  File:              ${c.gray(getConfigPath())}`);
    console.log(`  detectDesktopApps: ${cfg.detectDesktopApps ? c.green('on') : c.yellow('off')}`);
    const activeTheme = getTheme();
    console.log(
      `  theme:             ${c.cyan(activeTheme.id)} ${c.gray(`(${activeTheme.name})`)}${activeTheme.custom ? ` ${c.yellow('[custom]')}` : ''}`
    );
    console.log(`  themesDir:         ${c.gray(cleanSingleLine(getThemesDir()))}`);
    console.log(`  mouse:             ${(cfg.mouse ?? true) ? c.green('on') : c.yellow('off')}`);
    console.log(`  keepLatestOld:     ${(cfg.keepLatestOldBackup ?? true) ? c.green('on') : c.yellow('off')}`);
    const lim = typeof cfg.discoverLimitPerCategory === 'number' ? cfg.discoverLimitPerCategory : 10;
    console.log(`  discoverLimit:     ${c.cyan(lim > 0 ? `${lim} per category` : 'all (unlimited)')}`);
    console.log(`  registryUrl:       ${c.gray(linkUrl(effectiveRegUrl))}`);
    console.log(
      `  icons:             ${c.cyan(cfg.icons || 'auto')} ${c.gray(`(active: ${iconState.mode} · ${iconState.detection.reason})`)}`
    );
    console.log(`  viewMode:          ${c.cyan(cfg.viewMode || 'simple')}`);
    console.log(`  density:           ${c.cyan(cfg.density || 'comfortable')}`);
    console.log(`  reducedMotion:     ${cfg.reducedMotion ? c.green('on') : c.yellow('off')}`);
    console.log(`  showWhatsNew:      ${(cfg.showWhatsNew ?? true) ? c.green('on') : c.yellow('off')}`);
    console.log(`  lastSeenVersion:   ${cfg.lastSeenVersion ? c.cyan(cfg.lastSeenVersion) : c.gray('none')}`);
    const uiOverrides = [];
    if (cfg.ui?.inspectorMode) uiOverrides.push(`inspector=${cfg.ui.inspectorMode}`);
    if (typeof cfg.ui?.showRamChip === 'boolean') uiOverrides.push(`ramChip=${cfg.ui.showRamChip ? 'on' : 'off'}`);
    if (typeof cfg.ui?.showDoctorChip === 'boolean') uiOverrides.push(`doctorChip=${cfg.ui.showDoctorChip ? 'on' : 'off'}`);
    if (typeof cfg.ui?.showWslChip === 'boolean') uiOverrides.push(`wslChip=${cfg.ui.showWslChip ? 'on' : 'off'}`);
    if (typeof cfg.ui?.showThemeHint === 'boolean') uiOverrides.push(`themeHint=${cfg.ui.showThemeHint ? 'on' : 'off'}`);
    for (const tabId of ['discover', 'doctor', 'ecosystem']) {
      if (typeof cfg.ui?.tabs?.[tabId] === 'boolean') {
        uiOverrides.push(`tab.${tabId}=${cfg.ui.tabs[tabId] ? 'on' : 'off'}`);
      }
    }
    console.log(
      `  ui:                ${uiOverrides.length > 0 ? c.cyan(uiOverrides.join(', ')) : c.gray('preset defaults (no overrides)')}`
    );
    const pins = Object.entries(cfg.pinnedVersions || {});
    if (pins.length > 0) {
      console.log(`  pinnedVersions:    ${c.cyan(pins.map(([k, v]) => `${k}=${v}`).join(', '))}`);
    }
    const ignored = Array.isArray(cfg.ignoredHarnesses) ? cfg.ignoredHarnesses : [];
    if (ignored.length > 0) {
      console.log(`  ignoredHarnesses:  ${c.yellow(ignored.join(', '))}`);
    }
    if ((cfg.customHarnesses || []).length > 0) {
      console.log(`  customHarnesses:   ${c.cyan(cfg.customHarnesses.map((h) => h.id).join(', '))}`);
    }
    if (iconState.detection.installedFonts.length > 0) {
      console.log(`  nerdFontsFound:    ${c.gray(iconState.detection.installedFonts.join(', '))}`);
    }
    console.log(
      `\n  Examples: ${c.bold('hm config theme list')}  ·  ${c.bold('hm config ignore copilot on')}  ·  ${c.bold('hm config reset --yes')}  ·  ${c.bold('hm config purge --yes')}\n`
    );
    return;
  }

  if (key === 'theme' || key === 'themes') {
    const all = listThemes();
    const themesDir = getThemesDir();
    const warnings = getCustomThemeWarnings();
    if (!val || val === 'list') {
      const activeId = getTheme().id;
      if (flags.has('--json')) {
        console.log(
          JSON.stringify(
            {
              activeTheme: activeId,
              themesDir,
              themes: all.map((t) => ({
                id: t.id,
                name: t.name,
                mode: t.mode,
                description: t.description,
                custom: Boolean(t.custom),
                ...(t.filePath ? { filePath: t.filePath } : {}),
              })),
              warnings,
            },
            null,
            2
          )
        );
        return;
      }
      const customCount = all.filter((t) => t.custom).length;
      const builtInCount = all.length - customCount;
      const countSummary =
        customCount > 0 ? `${all.length}: ${builtInCount} built-in, ${customCount} custom` : `${all.length}`;
      console.log(`\n${c.bold(c.cyan(`Available TUI Themes (${countSummary})`))}\n`);
      for (const t of all) {
        const mark = t.id === activeId ? c.green('●') : ' ';
        const customTag = t.custom ? ` ${c.yellow('[custom]')}` : '';
        console.log(
          `  ${mark} ${renderThemeSwatches(t)}  ${padRight(c.cyan(t.id), 22)} ${padRight(t.name, 22)} ${padRight(c.gray(t.mode), 6)} ${c.gray(t.description)}${customTag}`
        );
      }
      console.log(`\n  Custom themes dir: ${c.gray(cleanSingleLine(themesDir))}`);
      if (warnings.length > 0) {
        console.log(`\n  ${c.bold(c.yellow(`Custom theme warning(s) (${warnings.length}):`))}`);
        for (const w of warnings) {
          console.log(`    ${c.yellow('!')} ${c.gray(cleanSingleLine(w.file))}: ${cleanSingleLine(w.message)}`);
        }
      }
      console.log(`\n  Apply via ${c.bold('hm config theme <id>')} or press ${c.bold('[t]')} inside ${c.bold('hm')} for live preview.\n`);
      return;
    }
    const matched = all.find((t) => t.id === val.toLowerCase());
    if (!matched) {
      const safeVal = cleanSingleLine(val);
      reportConfigError(ctx, `Unknown theme "${safeVal}". Run \`hm config theme list\` to see all ${all.length} themes.`, 1);
      return;
    }
    const saved = persistConfigOrFail(ctx, { theme: matched.id }, `save theme "${matched.id}"`);
    if (!saved) return;
    setTheme(matched.id);
    if (flags.has('--json')) {
      console.log(
        JSON.stringify(
          {
            ok: true,
            key: 'theme',
            value: matched.id,
            theme: { id: matched.id, name: matched.name, custom: Boolean(matched.custom) },
            path: saved.path || getConfigPath(),
          },
          null,
          2
        )
      );
      return;
    }
    const customTag = matched.custom ? ` ${c.yellow('[custom]')}` : '';
    console.log(`Theme set to ${c.green(matched.name)} (${c.cyan(matched.id)})${customTag} ${renderThemeSwatches(matched)}`);
    return;
  }

  if (key === 'desktop' || key === 'detectdesktopapps') {
    if (val !== 'on' && val !== 'off' && val !== 'true' && val !== 'false') {
      reportConfigError(ctx, 'Usage: hm config desktop <on|off>', 2);
      return;
    }
    const enabled = val === 'on' || val === 'true';
    const saved = persistConfigOrFail(ctx, { detectDesktopApps: enabled }, 'save desktop detection setting');
    if (!saved) return;
    if (flags.has('--json')) {
      console.log(JSON.stringify({ ok: true, key: 'detectDesktopApps', value: enabled, path: saved.path || getConfigPath() }, null, 2));
      return;
    }
    console.log(
      `Desktop app detection is now ${enabled ? c.green('ON') : c.yellow('OFF')} (${c.gray(getConfigPath())}).`
    );
    return;
  }

  if (key === 'view' || key === 'viewmode') {
    if (val !== 'simple' && val !== 'full') {
      reportConfigError(ctx, 'Usage: hm config view <simple|full>', 2);
      return;
    }
    const saved = persistConfigOrFail(ctx, { viewMode: val }, 'save view mode');
    if (!saved) return;
    if (flags.has('--json')) {
      console.log(JSON.stringify({ ok: true, key: 'viewMode', value: val, path: saved.path || getConfigPath() }, null, 2));
      return;
    }
    console.log(`TUI view mode set to ${c.cyan(val)} (${c.gray(getConfigPath())}).`);
    return;
  }

  if (key === 'density') {
    if (val !== 'comfortable' && val !== 'compact') {
      reportConfigError(ctx, 'Usage: hm config density <comfortable|compact>', 2);
      return;
    }
    const saved = persistConfigOrFail(ctx, { density: val }, 'save density setting');
    if (!saved) return;
    if (flags.has('--json')) {
      console.log(JSON.stringify({ ok: true, key: 'density', value: val, path: saved.path || getConfigPath() }, null, 2));
      return;
    }
    console.log(`Row density set to ${c.cyan(val)} (${c.gray(getConfigPath())}).`);
    return;
  }

  if (key === 'icons' || key === 'nerd' || key === 'nerdfont') {
    const normalized = val === 'on' || val === 'true' ? 'nerd' : val === 'off' || val === 'false' ? 'unicode' : val;
    if (normalized !== 'auto' && normalized !== 'nerd' && normalized !== 'unicode' && normalized !== 'ascii') {
      reportConfigError(ctx, 'Usage: hm config icons <auto|nerd|unicode|ascii>', 2);
      return;
    }
    const saved = persistConfigOrFail(ctx, { icons: normalized }, 'save icon mode');
    if (!saved) return;
    const resolved = resolveIconMode(normalized, null);
    if (flags.has('--json')) {
      console.log(
        JSON.stringify(
          {
            ok: true,
            key: 'icons',
            value: normalized,
            active: resolved.mode,
            path: saved.path || getConfigPath(),
          },
          null,
          2
        )
      );
      return;
    }
    console.log(
      `Icon mode set to ${c.cyan(normalized)} (active: ${c.green(resolved.mode)} — ${resolved.detection.reason}).`
    );
    return;
  }

  if (key === 'reduced-motion') {
    if (val !== 'on' && val !== 'off' && val !== 'true' && val !== 'false') {
      reportConfigError(ctx, 'Usage: hm config reduced-motion <on|off>', 2);
      return;
    }
    const enabled = val === 'on' || val === 'true';
    const saved = persistConfigOrFail(ctx, { reducedMotion: enabled }, 'save reduced motion setting');
    if (!saved) return;
    if (flags.has('--json')) {
      console.log(JSON.stringify({ ok: true, key: 'reducedMotion', value: enabled, path: saved.path || getConfigPath() }, null, 2));
      return;
    }
    console.log(`Reduced motion is now ${enabled ? c.green('ON') : c.yellow('OFF')} (${c.gray(getConfigPath())}).`);
    return;
  }

  if (key === 'whats-new') {
    if (val !== 'on' && val !== 'off' && val !== 'true' && val !== 'false') {
      reportConfigError(ctx, 'Usage: hm config whats-new <on|off>', 2);
      return;
    }
    const enabled = val === 'on' || val === 'true';
    const saved = persistConfigOrFail(ctx, { showWhatsNew: enabled }, 'save whats-new setting');
    if (!saved) return;
    if (flags.has('--json')) {
      console.log(JSON.stringify({ ok: true, key: 'showWhatsNew', value: enabled, path: saved.path || getConfigPath() }, null, 2));
      return;
    }
    console.log(`What's New card on upgrades is now ${enabled ? c.green('ON') : c.yellow('OFF')} (${c.gray(getConfigPath())}).`);
    return;
  }

  if (key === 'mouse') {
    if (val !== 'on' && val !== 'off' && val !== 'true' && val !== 'false') {
      reportConfigError(ctx, 'Usage: hm config mouse <on|off>', 2);
      return;
    }
    const enabled = val === 'on' || val === 'true';
    const saved = persistConfigOrFail(ctx, { mouse: enabled }, 'save mouse setting');
    if (!saved) return;
    if (flags.has('--json')) {
      console.log(JSON.stringify({ ok: true, key: 'mouse', value: enabled, path: saved.path || getConfigPath() }, null, 2));
      return;
    }
    console.log(
      `TUI mouse clicks & wheel scrolling are now ${enabled ? c.green('ON') : c.yellow('OFF')} (${c.gray(getConfigPath())}).`
    );
    return;
  }

  if (key === 'keep-backup' || key === 'keeplatestoldbackup') {
    if (val !== 'on' && val !== 'off' && val !== 'true' && val !== 'false') {
      reportConfigError(ctx, 'Usage: hm config keep-backup <on|off>', 2);
      return;
    }
    const enabled = val === 'on' || val === 'true';
    const saved = persistConfigOrFail(ctx, { keepLatestOldBackup: enabled }, 'save backup retention setting');
    if (!saved) return;
    if (flags.has('--json')) {
      console.log(JSON.stringify({ ok: true, key: 'keepLatestOldBackup', value: enabled, path: saved.path || getConfigPath() }, null, 2));
      return;
    }
    console.log(`Smart .old backup retention is now ${enabled ? c.green('ON') : c.yellow('OFF')}.`);
    return;
  }

  if (key === 'pin') {
    const id = val;
    const ver = positional[2];
    if (!id) {
      reportConfigError(ctx, 'Usage: hm config pin <harness-id> <version|off>', 2);
      return;
    }
    const cfg = loadConfig();
    const pins = { ...cfg.pinnedVersions };
    if (!ver || ver.toLowerCase() === 'off' || ver.toLowerCase() === 'none') {
      delete pins[id];
      const saved = persistConfigOrFail(ctx, { pinnedVersions: pins }, `unpin "${cleanSingleLine(id)}"`);
      if (!saved) return;
      if (flags.has('--json')) {
        console.log(
          JSON.stringify(
            {
              ok: true,
              key: 'pinnedVersions',
              harnessId: id,
              value: null,
              pinnedVersions: pins,
              path: saved.path || getConfigPath(),
            },
            null,
            2
          )
        );
        return;
      }
      console.log(`Unpinned ${c.cyan(cleanSingleLine(id))}.`);
    } else {
      pins[id] = ver;
      const saved = persistConfigOrFail(ctx, { pinnedVersions: pins }, `pin "${cleanSingleLine(id)}"`);
      if (!saved) return;
      if (flags.has('--json')) {
        console.log(
          JSON.stringify(
            {
              ok: true,
              key: 'pinnedVersions',
              harnessId: id,
              value: ver,
              pinnedVersions: pins,
              path: saved.path || getConfigPath(),
            },
            null,
            2
          )
        );
        return;
      }
      console.log(`Pinned ${c.cyan(cleanSingleLine(id))} to ${c.green(cleanSingleLine(ver))} (will be skipped in \`hm update --all\`).`);
    }
    return;
  }

  if (key === 'ignore' || key === 'ignored') {
    const id = cleanSingleLine(val || '').toLowerCase();
    const mode = positional[2]?.toLowerCase();
    if (!id || (mode !== 'on' && mode !== 'off' && mode !== 'true' && mode !== 'false')) {
      reportConfigError(ctx, 'Usage: hm config ignore <harness-id> <on|off>', 2);
      return;
    }
    const cfg = loadConfig();
    const existing = Array.isArray(cfg.ignoredHarnesses)
      ? cfg.ignoredHarnesses.map((x) => String(x).toLowerCase()).filter(Boolean)
      : [];
    const enable = mode === 'on' || mode === 'true';
    const next = enable
      ? [...new Set([...existing, id])]
      : existing.filter((x) => x !== id);
    const saved = persistConfigOrFail(ctx, { ignoredHarnesses: next }, `update ignoredHarnesses for "${id}"`);
    if (!saved) return;
    if (flags.has('--json')) {
      console.log(
        JSON.stringify(
          {
            ok: true,
            key: 'ignoredHarnesses',
            harnessId: id,
            ignored: enable,
            ignoredHarnesses: next,
            path: saved.path || getConfigPath(),
          },
          null,
          2
        )
      );
      return;
    }
    console.log(
      enable
        ? `Ignored ${c.cyan(id)} (will be skipped in \`hm update --all\`).`
        : `Removed ${c.cyan(id)} from ignored harnesses.`
    );
    return;
  }

  if (key === 'registry' || key === 'registryurl') {
    if (!val || val === 'default' || val === 'reset') {
      const saved = persistConfigOrFail(ctx, { registryUrl: null }, 'reset registry URL');
      if (!saved) return;
      if (flags.has('--json')) {
        console.log(
          JSON.stringify(
            {
              ok: true,
              key: 'registryUrl',
              value: null,
              defaultUrl: DEFAULT_REGISTRY_URL,
              path: saved.path || getConfigPath(),
            },
            null,
            2
          )
        );
        return;
      }
      console.log(`Discover registry URL reset to default (${c.gray(linkUrl(DEFAULT_REGISTRY_URL))}).`);
      return;
    }
    try {
      const u = new URL(positional[1]);
      if (u.protocol !== 'https:') throw new Error('must use https://');
      const saved = persistConfigOrFail(ctx, { registryUrl: u.toString() }, 'save registry URL');
      if (!saved) return;
      if (flags.has('--json')) {
        console.log(
          JSON.stringify(
            {
              ok: true,
              key: 'registryUrl',
              value: redactUrlForLog(u.toString()),
              path: saved.path || getConfigPath(),
            },
            null,
            2
          )
        );
        return;
      }
      console.log(`Discover registry URL set to ${c.cyan(linkUrl(u.toString()))}.`);
    } catch {
      reportConfigError(ctx, 'Usage: hm config registry <https://...|default>', 2);
    }
    return;
  }

  if (key === 'discover-limit' || key === 'discoverlimit' || key === 'limit') {
    if (!val) {
      reportConfigError(ctx, 'Usage: hm config discover-limit <number|all> (e.g. `hm config discover-limit 10` or `all`)', 2);
      return;
    }
    if (val === 'all' || val === '0' || val === 'off' || val === 'none') {
      const saved = persistConfigOrFail(ctx, { discoverLimitPerCategory: 0 }, 'save discover limit');
      if (!saved) return;
      if (flags.has('--json')) {
        console.log(
          JSON.stringify(
            {
              ok: true,
              key: 'discoverLimitPerCategory',
              value: 0,
              path: saved.path || getConfigPath(),
            },
            null,
            2
          )
        );
        return;
      }
      console.log(`Discover per-category limit set to ${c.cyan('all (unlimited)')}.`);
      return;
    }
    const n = Number(val);
    if (!Number.isInteger(n) || n < 1 || n > 100) {
      reportConfigError(ctx, 'Usage: hm config discover-limit <1..100|all>', 2);
      return;
    }
    const saved = persistConfigOrFail(ctx, { discoverLimitPerCategory: n }, 'save discover limit');
    if (!saved) return;
    if (flags.has('--json')) {
      console.log(
        JSON.stringify(
          {
            ok: true,
            key: 'discoverLimitPerCategory',
            value: n,
            path: saved.path || getConfigPath(),
          },
          null,
          2
        )
      );
      return;
    }
    console.log(`Discover per-category limit set to ${c.cyan(`${n} per category`)}.`);
    return;
  }

  if (key === 'reset') {
    const autoYes = flags.has('--yes') || flags.has('-y');
    const cfgPath = getConfigPath();
    if (!autoYes) {
      if (!isInteractiveTerminal()) {
        console.error(c.red('Non-interactive/CI terminal detected; re-run with `hm config reset --yes` to confirm.'));
        process.exitCode = 1;
        return;
      }
      const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
      try {
        const confirm = (await rl.question(`Reset configuration (${cfgPath}) to defaults? [y/N]: `)).trim().toLowerCase();
        if (confirm !== 'y' && confirm !== 'yes') {
          console.log(c.gray('Cancelled.'));
          return;
        }
      } finally {
        rl.close();
      }
    }
    let backupId = null;
    let resetBackupTarget = null;
    try {
      const cfgLst = fs.lstatSync(cfgPath);
      if (cfgLst.isSymbolicLink()) {
        // Resolve symlinked config.json to its physical regular target (matching replaceConfigSafe)
        const resolvedTarget = fs.realpathSync(cfgPath);
        const targetLst = fs.lstatSync(resolvedTarget);
        if (targetLst.isFile() && !targetLst.isSymbolicLink()) {
          resetBackupTarget = resolvedTarget;
        }
      } else if (cfgLst.isFile()) {
        resetBackupTarget = cfgPath;
      }
    } catch {
      // Missing or broken symlink — nothing to back up
    }
    if (resetBackupTarget) {
      const { createPreMutationBackup } = await import('../backup.js');
      const snap = createPreMutationBackup('config-reset', [resetBackupTarget], {
        note: 'Automatic backup before hm config reset',
      });
      if (snap?.ok && snap.snapshot?.entries?.some((e) => e.kind === 'file')) {
        backupId = snap.snapshot.id;
      }
    }
    const res = replaceConfigSafe({ ...DEFAULT_CONFIG, lastSeenVersion: getAppVersion() });
    if (!res.ok) {
      reportConfigWriteFailure(ctx, res, 'reset configuration', cfgPath);
      return;
    }
    const writtenPath = res.path || cfgPath;
    if (flags.has('--json')) {
      console.log(JSON.stringify({ ok: true, path: writtenPath, config: res.config, ...(backupId ? { backupId } : {}) }, null, 2));
      return;
    }
    if (backupId) {
      console.error(c.gray(`Backup saved: ${backupId}`));
    }
    console.log(c.green(`Configuration reset to defaults (${c.gray(writtenPath)}).`));
    return;
  }

  if (key === 'purge') {
    const CONFIG_OWNED_FILES = ['config.json'];
    const CONFIG_OWNED_DIRS = ['themes'];
    const CACHE_OWNED_FILES = ['version-cache.json', 'self-update-cache.json', 'wsl-cache.json', 'registry-cache.json'];
    const CACHE_OWNED_DIRS = ['registry-cache'];

    const planByKey = new Map();
    const addPurgeOwner = (rawDir, files, dirs) => {
      if (!rawDir) return;
      const resolved = path.resolve(rawDir);
      const normKey = (IS_WIN ? resolved.toLowerCase() : resolved).replace(/[\\/]+$/, '');
      if (!planByKey.has(normKey)) {
        planByKey.set(normKey, { dir: resolved, files: new Set(), dirs: new Set() });
      }
      const entry = planByKey.get(normKey);
      for (const f of files) entry.files.add(f);
      for (const d of dirs) entry.dirs.add(d);
    };
    const addExistingLegacyPurgeOwner = (rawDir, files, dirs) => {
      if (!rawDir) return;
      try {
        const st = fs.lstatSync(rawDir);
        if (!st.isSymbolicLink() && st.isDirectory()) {
          addPurgeOwner(rawDir, files, dirs);
        }
      } catch {}
    };
    addPurgeOwner(getConfigDir(), CONFIG_OWNED_FILES, CONFIG_OWNED_DIRS);
    if (process.env.HM_CONFIG_DIR && process.env.HM_CONFIG_DIR.trim()) {
      addPurgeOwner(path.dirname(getConfigPath()), [...CONFIG_OWNED_FILES, 'version-cache.json'], CONFIG_OWNED_DIRS);
    }
    addPurgeOwner(getCacheDir(), CACHE_OWNED_FILES, CACHE_OWNED_DIRS);
    addExistingLegacyPurgeOwner(getLegacyConfigDir(), CONFIG_OWNED_FILES, CONFIG_OWNED_DIRS);
    addExistingLegacyPurgeOwner(getLegacyCacheDir(), CACHE_OWNED_FILES, CACHE_OWNED_DIRS);
    const purgePlans = Array.from(planByKey.values());
    const targetDirs = purgePlans.map((p) => p.dir);

    for (const dir of targetDirs) {
      if (!isSafePurgeDir(dir)) {
        console.error(
          c.red(
            `Refusing to purge unsafe directory "${cleanSingleLine(dir)}" (must be a non-symlink directory ending in "${APP_DIR_NAME}" or "${LEGACY_APP_DIR_NAME}" and never home/root).`
          )
        );
        process.exitCode = 1;
        return;
      }
    }

    const autoYes = flags.has('--yes') || flags.has('-y');
    if (!autoYes) {
      if (!isInteractiveTerminal()) {
        console.error(c.red('Non-interactive/CI terminal detected; re-run with `hm config purge --yes` to confirm.'));
        process.exitCode = 1;
        return;
      }
      console.log(`\n${c.bold(c.yellow('Config & cache directories to purge (hm-owned files only):'))}`);
      for (const dir of targetDirs) {
        console.log(`  ${c.gray(dir)}${fs.existsSync(dir) ? '' : c.gray(' (not present)')}`);
      }
      console.log('');
      const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
      try {
        const confirm = (await rl.question('Permanently delete hm-owned config & cache files inside these directories? [y/N]: '))
          .trim()
          .toLowerCase();
        if (confirm !== 'y' && confirm !== 'yes') {
          console.log(c.gray('Cancelled.'));
          return;
        }
      } finally {
        rl.close();
      }
    }

    // Snapshot hm-owned non-cache config files & custom themes before purging.
    // Store in canonical getConfigDir() (or active HM_CONFIG_DIR when identical) so separate
    // HM_CONFIG_DIR directories still empty cleanly while backups/ survives safely, and report
    // the exact backup store location when HM_CONFIG_DIR differs (Finding #17).
    let backupId = null;
    let backupStoreDir = null;
    let backupConfigDir = null;
    let usedSeparateBackupStore = false;
    const prePurgeTargets = [];
    for (const plan of purgePlans) {
      if (plan.files.has('config.json')) {
        const cfgFile = path.join(plan.dir, 'config.json');
        if (fs.existsSync(cfgFile)) prePurgeTargets.push(cfgFile);
      }
      if (plan.dirs.has('themes')) {
        const themesPath = path.join(plan.dir, 'themes');
        if (fs.existsSync(themesPath)) prePurgeTargets.push(themesPath);
      }
    }
    if (prePurgeTargets.length > 0) {
      const { createPreMutationBackup, getBackupStoreDir } = await import('../backup.js');
      const canonicalCfgDir = path.resolve(getConfigDir());
      const customCfgDir =
        process.env.HM_CONFIG_DIR && process.env.HM_CONFIG_DIR.trim()
          ? path.resolve(process.env.HM_CONFIG_DIR.trim())
          : null;
      const envBackupDir =
        process.env.HM_BACKUP_DIR && process.env.HM_BACKUP_DIR.trim()
          ? path.resolve(process.env.HM_BACKUP_DIR.trim())
          : null;
      const isInsidePurgeTarget = (candidatePath) => {
        const candNorm = normalizeFsPath(candidatePath);
        return targetDirs.some((d) => {
          const dNorm = normalizeFsPath(d);
          return candNorm === dNorm || candNorm.startsWith(dNorm + path.sep);
        });
      };
      const defaultStoreDir = path.resolve(getBackupStoreDir());
      // Honor HM_BACKUP_DIR when it lies outside purge targets; otherwise fall back to canonical config store (Round 3 M8)
      const honorEnvBackupDir = Boolean(envBackupDir && !isInsidePurgeTarget(envBackupDir));
      const snapOpts = honorEnvBackupDir
        ? {
            backupDir: envBackupDir,
            extraAllowedRoots: targetDirs,
            note: 'Automatic backup before hm config purge',
          }
        : {
            configDir: canonicalCfgDir,
            extraAllowedRoots: targetDirs,
            note: 'Automatic backup before hm config purge',
          };
      const snap = createPreMutationBackup('config-purge', prePurgeTargets, snapOpts);
      if (snap && !snap.ok && snap.code === 'ELOCKED') {
        const lockMsg = cleanSingleLine(snap.error || 'Backup store is locked; refusing to purge without a safety backup.');
        if (flags.has('--json')) {
          console.log(
            JSON.stringify(
              {
                ok: false,
                code: 'ELOCKED',
                error: lockMsg,
                removed: [],
                unlinkedSymlinks: [],
                missing: [],
                errors: [{ path: canonicalCfgDir, error: lockMsg }],
              },
              null,
              2
            )
          );
        } else {
          console.error(c.red(`Aborting purge: ${lockMsg}`));
        }
        process.exitCode = 1;
        return;
      }
      if (snap?.ok && snap.snapshot?.entries?.length > 0) {
        backupId = snap.snapshot.id;
        backupStoreDir = snap.storeDir ? path.resolve(snap.storeDir) : null;
        backupConfigDir = honorEnvBackupDir ? null : canonicalCfgDir;
        usedSeparateBackupStore = Boolean(
          (backupStoreDir && normalizeFsPath(backupStoreDir) !== normalizeFsPath(defaultStoreDir)) ||
            (!honorEnvBackupDir && customCfgDir && normalizeFsPath(customCfgDir) !== normalizeFsPath(canonicalCfgDir))
        );
      }
    }

    const removed = [];
    const unlinkedSymlinks = [];
    const missing = [];
    const errors = [];
    for (const plan of purgePlans) {
      const dir = plan.dir;
      let dirStat;
      try {
        dirStat = fs.lstatSync(dir);
      } catch (err) {
        if (err?.code === 'ENOENT') {
          missing.push(dir);
          continue;
        }
        errors.push({ path: dir, error: err?.message || String(err) });
        continue;
      }
      if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
        errors.push({ path: dir, error: 'Refused non-directory or symlink purge target' });
        continue;
      }

      for (const fileName of plan.files) {
        const entryPath = path.join(dir, fileName);
        try {
          const st = fs.lstatSync(entryPath);
          if (fileName === 'config.json' && st.isSymbolicLink()) {
            // Unlink only the symlink entry itself; never follow or delete the symlink target.
            fs.unlinkSync(entryPath);
            unlinkedSymlinks.push({ path: entryPath, targetUntouched: true });
          } else if (!st.isSymbolicLink() && st.isFile()) {
            fs.unlinkSync(entryPath);
            removed.push(entryPath);
          }
        } catch (err) {
          if (err?.code !== 'ENOENT') {
            errors.push({ path: entryPath, error: err?.message || String(err) });
          }
        }
      }

      for (const subDirName of plan.dirs) {
        const subPath = path.join(dir, subDirName);
        try {
          const st = fs.lstatSync(subPath);
          if (!st.isSymbolicLink() && st.isDirectory()) {
            fs.rmSync(subPath, { recursive: true, force: true });
            removed.push(subPath);
          }
        } catch (err) {
          if (err?.code !== 'ENOENT') {
            errors.push({ path: subPath, error: err?.message || String(err) });
          }
        }
      }

      // Only remove the parent harness-mgr / harness-manager directory if it is completely empty (non-recursive).
      try {
        if (fs.readdirSync(dir).length === 0) {
          fs.rmdirSync(dir);
          removed.push(dir);
        }
      } catch (err) {
        if (err?.code !== 'ENOENT' && err?.code !== 'ENOTEMPTY' && err?.code !== 'EEXIST') {
          errors.push({ path: dir, error: err?.message || String(err) });
        }
      }
    }

    if (flags.has('--json')) {
      console.log(
        JSON.stringify(
          {
            ok: errors.length === 0,
            removed,
            unlinkedSymlinks,
            missing,
            errors,
            ...(backupId
              ? {
                  backupId,
                  ...(backupStoreDir ? { backupStoreDir } : {}),
                  ...(usedSeparateBackupStore && backupConfigDir ? { backupConfigDir } : {}),
                }
              : {}),
          },
          null,
          2
        )
      );
      process.exitCode = errors.length === 0 ? 0 : 1;
      return;
    }

    if (backupId) {
      if (usedSeparateBackupStore && backupStoreDir) {
        console.error(
          c.gray(
            `Backup saved: ${backupId} (store: ${cleanSingleLine(backupStoreDir)}; inspect or restore with HM_BACKUP_DIR="${cleanSingleLine(backupStoreDir)}")`
          )
        );
      } else if (usedSeparateBackupStore && backupConfigDir) {
        const fallbackStore = path.join(backupConfigDir, 'backups');
        console.error(
          c.gray(
            `Backup saved: ${backupId} (store: ${cleanSingleLine(fallbackStore)}; inspect or restore with HM_BACKUP_DIR="${cleanSingleLine(fallbackStore)}")`
          )
        );
      } else {
        console.error(c.gray(`Backup saved: ${backupId}`));
      }
    }
    for (const item of removed) {
      console.log(c.green(`Removed ${cleanSingleLine(item)}`));
    }
    for (const link of unlinkedSymlinks) {
      console.log(
        c.yellow(`Unlinked config.json symlink ${cleanSingleLine(link.path)} (target untouched)`)
      );
    }
    if (removed.length === 0 && unlinkedSymlinks.length === 0 && errors.length === 0) {
      console.log(c.gray('No harness-mgr config or cache files were present.'));
    }
    for (const e of errors) {
      console.error(c.red(`Failed to remove ${cleanSingleLine(e.path)}: ${cleanSingleLine(e.error)}`));
    }
    process.exitCode = errors.length === 0 ? 0 : 1;
    return;
  }

  reportConfigError(
    ctx,
    `Unknown config key: ${cleanSingleLine(key)}. Supported: view, density, theme, desktop, icons, mouse, reduced-motion, whats-new, keep-backup, discover-limit, registry, pin, ignore, reset, purge`,
    2
  );
}
