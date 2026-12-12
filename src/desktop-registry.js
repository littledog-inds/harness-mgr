// Registry-defined desktop apps (#637). Discover's registry can list apps that the built-in
// DESKTOP_CATALOG does not know; this module turns each of them into a detection entry so the desktop
// scan reports them as installed. Detection paths come only from validated names, never from raw paths.

import os from 'node:os';
import path from 'node:path';

const SAFE_SEGMENT_RE = /^[A-Za-z0-9][A-Za-z0-9 ._+-]{0,62}$/;
const SAFE_APP_BUNDLE_RE = /^[A-Za-z0-9][A-Za-z0-9 ._+-]{0,62}\.app$/;
const SAFE_BIN_RE = /^[a-z0-9][a-z0-9._+-]{0,47}$/;

const isSafeSegment = (s) => typeof s === 'string' && SAFE_SEGMENT_RE.test(s) && !s.includes('..') && !s.endsWith('.');
const escapeRegExp = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const FLATPAK_ID_RE = /^[A-Za-z][A-Za-z0-9_-]{0,63}(?:\.[A-Za-z0-9_-]{1,63}){2,6}$/;

/** The Flathub app id of a registry app's `flatpak install --user -y flathub <id>` action, if any. */
function flatpakAppId(app) {
  const act = app?.installLinux;
  const args = Array.isArray(act?.args) ? act.args : [];
  return act?.cmd === 'flatpak' && args.length === 5 && FLATPAK_ID_RE.test(String(args[4])) ? args[4] : null;
}

/** The DESKTOP_CATALOG-style id of a registry app: `desktopId`, else its id without the `app-` prefix. */
export function registryAppDesktopId(app) {
  const raw = typeof app?.desktopId === 'string' && app.desktopId.trim() ? app.desktopId : String(app?.id || '').replace(/^app-/, '');
  const id = raw.trim().toLowerCase();
  return SAFE_BIN_RE.test(id) ? id : null;
}

/**
 * Build a detection entry for one registry app. Install locations follow the common per-user and
 * per-machine layouts: `<Name>.app`, `%LOCALAPPDATA%\Programs\<Name>\<Name>.exe`,
 * `%ProgramFiles%\<Name>\<Name>.exe`, `/opt/<Name>/<id>`, `~/Applications/<Name>.AppImage`, and a `<id>.desktop`
 * or `<flatpak-app-id>.desktop` launcher.
 *
 * @param {any} app Validated registry app.
 * @param {{ home?: string, localAppData?: string, programFiles?: string }} [opts]
 */
export function buildRegistryDesktopEntry(app, opts = {}) {
  const id = registryAppDesktopId(app);
  if (!id) return null;
  const home = opts.home || os.homedir();
  const localAppData = opts.localAppData || process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
  const programFiles = opts.programFiles || process.env.ProgramFiles || 'C:\\Program Files';
  const name = typeof app.name === 'string' ? app.name.trim() : '';
  const safeName = isSafeSegment(name) ? name : null;
  const macAppNames = [
    ...(Array.isArray(app.macAppNames) ? app.macAppNames.filter((n) => typeof n === 'string' && SAFE_APP_BUNDLE_RE.test(n) && !n.includes('..')) : []),
    ...(safeName ? [`${safeName}.app`] : []),
  ];
  const exeName = safeName ? `${safeName}.exe` : null;
  return {
    id,
    name: name || id,
    vendor: typeof app.vendor === 'string' ? app.vendor : '',
    category: typeof app.category === 'string' ? app.category : 'Desktop App',
    harnessId: null,
    appxNames: [],
    macAppNames: [...new Set(macAppNames)],
    exePaths: exeName
      ? [path.win32.join(localAppData, 'Programs', safeName, exeName), path.win32.join(programFiles, safeName, exeName)]
      : [],
    // No generic system path (`/usr/bin/<id>`): a registry id can match an unrelated command (`date`).
    linuxSpec: {
      bins: safeName ? [`/opt/${safeName}/${id}`, path.posix.join(home, 'Applications', `${safeName}.AppImage`)] : [],
      desktopRe: new RegExp(`^(?:${[id, flatpakAppId(app)].filter(Boolean).map(escapeRegExp).join('|')})(?:\\.desktop)?$`, 'i'),
    },
    homepage: app.homepage || null,
    description: typeof app.description === 'string' ? app.description : '',
    fromRegistry: true,
    registryId: app.id,
  };
}

/**
 * DESKTOP_CATALOG plus one entry per registry app it does not already cover. Built-in entries win:
 * they carry vetted bundle ids and install paths.
 *
 * @param {any[]} catalog
 * @param {any[]} registryApps
 * @param {{ home?: string, localAppData?: string, programFiles?: string }} [opts]
 */
export function mergeRegistryDesktopApps(catalog, registryApps, opts = {}) {
  const known = new Set(catalog.map((e) => String(e.id).toLowerCase()));
  const extra = [];
  for (const app of Array.isArray(registryApps) ? registryApps : []) {
    const id = registryAppDesktopId(app);
    if (!id || known.has(id)) continue;
    const entry = buildRegistryDesktopEntry(app, opts);
    if (!entry) continue;
    known.add(id);
    extra.push(entry);
  }
  return extra.length ? [...catalog, ...extra] : catalog;
}
