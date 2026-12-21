import fs from 'node:fs';
import path from 'node:path';
import { isWindowsReservedDeviceName } from '../win-device-names.js';
import { HOME, LOCAL_APPDATA, PROGRAM_FILES } from './shared.js';

/** A remote signature can identify an existing file, never a drive, UNC share or link. */
export function resolveKnowledgeExe(template, opts = {}) {
  if (typeof template !== 'string' || template.includes('..')) return null;
  const win = (opts.platform || process.platform) === 'win32';
  const paths = win ? path.win32 : path.posix;
  const home = opts.home || HOME;
  const env = opts.env || process.env;
  const roots = new Map([
    ['$HOME', home],
    ['$XDG_CONFIG_HOME', opts.xdgConfigHome || env.XDG_CONFIG_HOME || paths.join(home, '.config')],
  ]);
  if (win) {
    roots.set('$LOCALAPPDATA', opts.localAppData || env.LOCALAPPDATA || LOCAL_APPDATA);
    roots.set('$APPDATA', opts.appData || env.APPDATA || paths.join(home, 'AppData', 'Roaming'));
    roots.set('$PROGRAMFILES', opts.programFiles || env.ProgramFiles || env.PROGRAMFILES || PROGRAM_FILES);
  }
  const [key, ...parts] = template.split('/');
  const root = roots.get(key);
  if (!root || !parts.length || !paths.isAbsolute(root) || /^[\\/]{2}/.test(root)) return null;
  if (win && (!/^[a-z]:[\\/]/i.test(root) || !/\.exe$/i.test(parts.at(-1)))) return null;
  if (parts.some(p => !/^[a-z0-9._+() -]+$/i.test(p) || /[. ]$/.test(p) || isWindowsReservedDeviceName(p))) return null;
  const io = opts.fs || fs;
  try {
    let candidate = root;
    if (io.lstatSync(root).isSymbolicLink()) return null;
    for (const part of parts) {
      candidate = paths.join(candidate, part);
      if (io.lstatSync(candidate).isSymbolicLink()) return null;
    }
    const rel = paths.relative(io.realpathSync(root), io.realpathSync(candidate));
    if (paths.isAbsolute(rel) || rel !== parts.join(paths.sep)) return null;
    const st = io.lstatSync(candidate);
    return st.isFile() && (win || (st.mode & 0o111)) ? candidate : null;
  } catch {
    return null;
  }
}

export function mergeDesktopSignatures(entry, patch, opts, linuxSpec) {
  if (!patch) return entry;
  const next = { ...entry };
  if (Object.hasOwn(patch, 'harnessId')) next.harnessId = patch.harnessId;
  for (const key of ['appxNames', 'macAppNames', 'macBundleIds', 'processNames']) {
    if (patch[key]?.length) next[key] = [...new Set([...(entry[key] || []), ...patch[key]])];
  }
  if (Object.hasOwn(patch, 'appxFamilyName')) next.appxFamilyName = patch.appxFamilyName;
  const shared = patch.sharedAppx;
  if (shared && [shared.name, shared.exeName, shared.displayName].every(s => typeof s === 'string' && /^[\w. +()-]+$/.test(s))) {
    next.sharedAppx = { name: shared.name, exeName: shared.exeName, displayName: shared.displayName };
  }
  const files = (patch.relativeExePaths || []).map(p => resolveKnowledgeExe(p, opts)).filter(Boolean);
  if (files.length) {
    next.exePaths = [...new Set([...(entry.exePaths || []), ...files])];
    const spec = entry.linuxSpec || linuxSpec;
    next.linuxSpec = { ...spec, bins: [...(spec?.bins || []), ...files] };
    next.knowledgeBins = files;
  }
  return next;
}
