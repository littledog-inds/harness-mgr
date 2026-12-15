// @ts-check
// Registry app metadata helpers: `docsUrl`, strictly validated `serverInstall` guidance,
// platform-aware headless install matching, and manual install labels (#1018).

const ALLOWED_SERVER_SCRIPT_HOSTS = new Set(['pkgs.superlogical.com']);
const ALLOWED_DARWIN_DOWNLOAD_HOSTS = new Set(['blob.superlogical.com', 'www.superlogical.com', 'superlogical.com']);
const ALLOWED_REX_WINGET_SOURCES = new Set(['rex']);
const ALLOWED_REX_WINGET_PACKAGES = new Set([
  'Superlogical.RexServer',
  'Superlogical.RexServer.Preview',
  'Superlogical.RexServer.Snapshot',
]);
const SAFE_WINGET_SOURCE_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$/;
const SAFE_WINGET_PKG_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{1,63}$/;
const CURL_SH_RE = /^curl -fsSL (https:\/\/[A-Za-z0-9.-]+\/[A-Za-z0-9._/-]+\.sh) \| sh$/;
const WINGET_SOURCE_ADD_RE =
  /^winget source add --name ([A-Za-z0-9][A-Za-z0-9._-]{0,31}) --arg (https:\/\/[A-Za-z0-9.-]+\/[A-Za-z0-9._/-]+) --type Microsoft\.Rest --explicit$/;
const WINGET_MSI_INSTALL_RE =
  /^winget install ([A-Za-z0-9][A-Za-z0-9._-]{1,63}) --source ([A-Za-z0-9][A-Za-z0-9._-]{0,31}) --installer-type msi$/;

function validateAllowedServerScript(raw, safeHttpsUrl) {
  if (typeof raw !== 'string') return null;
  const match = raw.trim().match(CURL_SH_RE);
  if (!match) return null;
  const url = safeHttpsUrl(match[1]);
  if (!url) return null;
  try {
    const parsed = new URL(url);
    if (!ALLOWED_SERVER_SCRIPT_HOSTS.has(parsed.hostname.toLowerCase()) || parsed.search || parsed.hash) return null;
    if (parsed.pathname.includes('..')) return null;
    return `curl -fsSL ${parsed.origin}${parsed.pathname} | sh`;
  } catch {
    return null;
  }
}

function validateWinGetSourceAdd(raw, safeHttpsUrl) {
  if (typeof raw !== 'string') return null;
  const match = raw.trim().match(WINGET_SOURCE_ADD_RE);
  if (!match) return null;
  const [, sourceName, rawUrl] = match;
  if (!SAFE_WINGET_SOURCE_NAME_RE.test(sourceName) || !ALLOWED_REX_WINGET_SOURCES.has(sourceName)) return null;
  const url = safeHttpsUrl(rawUrl);
  if (!url) return null;
  try {
    const parsed = new URL(url);
    if (!ALLOWED_SERVER_SCRIPT_HOSTS.has(parsed.hostname.toLowerCase()) || parsed.search || parsed.hash) return null;
    if (parsed.pathname.includes('..')) return null;
    return `winget source add --name ${sourceName} --arg ${parsed.origin}${parsed.pathname} --type Microsoft.Rest --explicit`;
  } catch {
    return null;
  }
}

function validateWinGetMsiInstall(raw) {
  if (typeof raw !== 'string') return null;
  const match = raw.trim().match(WINGET_MSI_INSTALL_RE);
  if (!match) return null;
  const [, pkgId, sourceName] = match;
  if (!ALLOWED_REX_WINGET_PACKAGES.has(pkgId) || !ALLOWED_REX_WINGET_SOURCES.has(sourceName)) return null;
  return `winget install ${pkgId} --source ${sourceName} --installer-type msi`;
}

function validateAllowedDarwinUrl(raw, safeHttpsUrl) {
  const url = safeHttpsUrl(raw);
  if (!url) return null;
  try {
    const parsed = new URL(url);
    if (!ALLOWED_DARWIN_DOWNLOAD_HOSTS.has(parsed.hostname.toLowerCase()) || parsed.search || parsed.hash) return null;
    if (parsed.pathname.includes('..') || !/^\/[A-Za-z0-9._/-]+$/.test(parsed.pathname)) return null;
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return null;
  }
}

/**
 * Strictly validate display-only `serverInstall` guidance on a registry app entry.
 * Reconstructs every command canonically from allowlisted grammar, package IDs, & host tokens so an untrusted
 * remote registry can never inject arbitrary shell commands or unrelated packages into copied install guidance.
 *
 * @param {any} raw
 * @param {{ safeStr: (v: any, maxLen: number) => string, safeHttpsUrl: (v: any) => string | null }} helpers
 * @returns {Record<string, any> | null}
 */
export function validateServerInstall(raw, { safeStr, safeHttpsUrl }) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  /** @type {Record<string, any>} */
  const out = {};
  const linux = validateAllowedServerScript(raw.linux, safeHttpsUrl);
  if (linux) out.linux = linux;
  const wsl = validateAllowedServerScript(raw.wsl, safeHttpsUrl);
  if (wsl) out.wsl = wsl;
  if (raw.win32 && typeof raw.win32 === 'object' && !Array.isArray(raw.win32)) {
    /** @type {Record<string, any>} */
    const winObj = {};
    const sourceAdd = validateWinGetSourceAdd(raw.win32.sourceAdd, safeHttpsUrl);
    const install = sourceAdd ? validateWinGetMsiInstall(raw.win32.install) : null;
    if (sourceAdd) winObj.sourceAdd = sourceAdd;
    if (install) winObj.install = install;
    if (Array.isArray(raw.win32.channels)) {
      const channels = raw.win32.channels
        .slice(0, 6)
        .map((ch) => safeStr(ch, 64))
        .filter((ch) => SAFE_WINGET_PKG_ID_RE.test(ch) && ALLOWED_REX_WINGET_PACKAGES.has(ch));
      if (channels.length > 0) winObj.channels = [...new Set(channels)];
    }
    if (Object.keys(winObj).length > 0) out.win32 = winObj;
  }
  const darwinUrl = validateAllowedDarwinUrl(raw.darwin, safeHttpsUrl);
  if (darwinUrl) out.darwin = darwinUrl;
  return Object.keys(out).length > 0 ? out : null;
}

/**
 * Determine whether a scanned desktop app entry counts as "installed" for a Discover registry app
 * in the target runtime environment: headless servers count on Linux/WSL when `serverInstall` targets
 * the headless server, while Windows/macOS keep requiring the GUI client so the client stays discoverable.
 *
 * @param {any} regApp
 * @param {Map<string, any>} installedById
 * @param {string | null} desktopId
 * @param {{ platform: string, isWsl: boolean }} runtimeEnv
 * @returns {boolean}
 */
export function isDiscoverDesktopAppInstalled(regApp, installedById, desktopId, runtimeEnv) {
  if (!desktopId) return false;
  const matched = installedById.get(desktopId);
  if (!matched) return false;
  if (!matched.headless) return true;
  return Boolean(
    (runtimeEnv.isWsl && regApp?.serverInstall?.wsl) ||
      (runtimeEnv.platform === 'linux' && regApp?.serverInstall?.linux)
  );
}

/**
 * Format display-only manual/server install label for an app without an automated package-manager `cmd`.
 * On Windows, keeps GUI client download instructions primary while noting optional server WinGet MSI steps.
 *
 * @param {any} entry
 * @param {string} platform
 * @param {boolean} [isWsl]
 * @returns {string}
 */
export function resolveAppManualInstallLabel(entry, platform, isWsl = false) {
  const srv = entry?.serverInstall && typeof entry.serverInstall === 'object' ? entry.serverInstall : null;
  if (isWsl && typeof srv?.wsl === 'string' && srv.wsl) {
    return srv.wsl;
  }
  if (platform === 'linux' && typeof srv?.linux === 'string' && srv.linux) {
    return srv.linux;
  }
  if (platform === 'win32' && srv?.win32) {
    const win = srv.win32;
    const target = entry?.docsUrl || entry?.homepage || null;
    const srvCmd = win.sourceAdd && win.install
      ? `1) ${win.sourceAdd} (skip if already added)  2) ${win.install}`
      : [win.sourceAdd, win.install].filter(Boolean).join(' ');
    if (target && srvCmd) return `Download from ${target} (optional standalone server: ${srvCmd})`;
    if (target) return `Download from ${target}`;
    if (srvCmd) return srvCmd;
  }
  if (platform === 'darwin' && typeof srv?.darwin === 'string' && srv.darwin) {
    return `Download from ${srv.darwin}`;
  }
  const url = entry?.docsUrl || entry?.homepage || null;
  return url ? `Download from ${url}` : 'Manual download';
}

/**
 * Format display-only manual/server install action for a utility without an automated package-manager `cmd`.
 * Keeps human-readable steps in `label` and exposes clean per-step shell commands in `copyCommands` so
 * clipboard copy actions never paste prose (`1)`, `(skip if already added)`) into PowerShell.
 *
 * @param {any} entry
 * @param {string} platform
 * @param {boolean} [isWsl]
 * @returns {{ label: string, cmd: null, args: string[], copyCommands?: Array<{ label: string, command: string }> }}
 */
export function resolveUtilityManualInstallAction(entry, platform, isWsl = false) {
  const srv = entry?.serverInstall && typeof entry.serverInstall === 'object' ? entry.serverInstall : null;
  if (isWsl && typeof srv?.wsl === 'string' && srv.wsl) {
    return { label: srv.wsl, cmd: null, args: [] };
  }
  if (platform === 'linux' && typeof srv?.linux === 'string' && srv.linux) {
    return { label: srv.linux, cmd: null, args: [] };
  }
  if (platform === 'win32' && srv?.win32) {
    const win = srv.win32;
    if (win.sourceAdd && win.install) {
      return {
        label: `1) ${win.sourceAdd} (skip if already added)  2) ${win.install}`,
        cmd: null,
        args: [],
        copyCommands: [
          { label: 'Copy step 1 (add WinGet source)', command: win.sourceAdd },
          { label: 'Copy step 2 (install Rex Server MSI)', command: win.install },
        ],
      };
    }
    const single = [win.sourceAdd, win.install].filter(Boolean).join(' ');
    if (single) return { label: single, cmd: null, args: [] };
  }
  const url = entry?.docsUrl || entry?.homepage || null;
  return { label: url ? `See ${url}` : 'Manual install', cmd: null, args: [] };
}

/**
 * Format display-only manual/server install label for a utility without an automated package-manager `cmd`.
 *
 * @param {any} entry
 * @param {string} platform
 * @param {boolean} [isWsl]
 * @returns {string}
 */
export function resolveUtilityManualInstallLabel(entry, platform, isWsl = false) {
  return resolveUtilityManualInstallAction(entry, platform, isWsl).label;
}
