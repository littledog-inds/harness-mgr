// Windows Program Files and WinGet path helpers for Node.js runtime classification (#595, #1021).
import fs from 'node:fs';
import path from 'node:path';
import { getEnvCaseInsensitive } from './win-system-exe.js';

const STANDARD_PF_DRIVE_RE = /^([A-Za-z]:)[\\/]program files(?: \((?:x86|arm)\))?[\\/]*$/i;
const EXTENDED_WIN_DRIVE_RE = /^(?:\\\\\?\\|\/\/\?\/)([A-Za-z]:[\\/])/;

export const WINGET_SOURCE_ERROR_RE =
  /(?:failed when (?:searching|opening) source|source requires|source agreements|agreement|msstore|0x8a150045|0x8a15000f|0x8a15000e|unexpected error occurred)/i;

export function stripExtendedWinDrivePrefix(raw) {
  return typeof raw === 'string' ? raw.replace(EXTENDED_WIN_DRIVE_RE, '$1') : '';
}

function defaultWinRealpathSync(opts = {}) {
  if (opts.realpathSync !== undefined) return opts.realpathSync;
  const platform = typeof opts.platform === 'string' ? opts.platform : process.platform;
  if (platform === 'win32' && process.platform === 'win32') {
    return fs.realpathSync?.native || fs.realpathSync;
  }
  return null;
}

function resolveRootVariants(rawRoots, realpathFn, excludeNorm = '') {
  const out = [];
  for (const root of rawRoots) {
    if (typeof root !== 'string') continue;
    const trimmed = stripExtendedWinDrivePrefix(root.trim());
    if (!trimmed) continue;
    out.push(trimmed);
    if (typeof realpathFn === 'function') {
      try {
        const resolved = realpathFn(trimmed);
        const cleaned = typeof resolved === 'string' ? stripExtendedWinDrivePrefix(resolved.trim()) : '';
        if (cleaned && cleaned.toLowerCase() !== trimmed.toLowerCase()) {
          const normResolved = path.win32.normalize(cleaned.replace(/\//g, '\\')).replace(/\\/g, '/').toLowerCase().replace(/\/+$/, '');
          if (!excludeNorm || normResolved !== excludeNorm) out.push(cleaned);
        }
      } catch {
        // Non-existent or inaccessible root keeps only its literal form.
      }
    }
  }
  return out;
}

function inferStandardProgramFilesDrive(pf, pw64, pfArm, pf86, sysDriveEnv) {
  if (sysDriveEnv) return sysDriveEnv;
  for (const candidate of [pw64, pf, pfArm, pf86]) {
    const m = STANDARD_PF_DRIVE_RE.exec(stripExtendedWinDrivePrefix(candidate));
    if (m) return m[1];
  }
  return null;
}

export function listPrimaryProgramFilesRoots(env = process.env) {
  const pf = String(getEnvCaseInsensitive(env, 'ProgramFiles') || '').trim();
  const pw64 = String(getEnvCaseInsensitive(env, 'ProgramW6432') || '').trim();
  const pfArm = String(getEnvCaseInsensitive(env, 'ProgramFiles(Arm)') || '').trim();
  const pf86 = String(getEnvCaseInsensitive(env, 'ProgramFiles(x86)') || '').trim();
  const sysDriveEnv = /^[A-Za-z]:/.exec(String(getEnvCaseInsensitive(env, 'SystemDrive') || '').trim())?.[0] || null;
  const hasExplicitPf = Boolean(pf || pw64 || pfArm || pf86);
  const inferredDrive = inferStandardProgramFilesDrive(pf, pw64, pfArm, pf86, sysDriveEnv);
  const sysDrive = inferredDrive || 'C:';
  // Under WOW64, ProgramW6432 points to the native 64-bit Program Files while ProgramFiles points to (x86).
  if (pw64) return [pw64];
  if (pf) return [pf];
  return [!hasExplicitPf || inferredDrive ? `${sysDrive}\\Program Files` : ''];
}

export function listSecondaryProgramFilesRoots(env = process.env) {
  const pf = String(getEnvCaseInsensitive(env, 'ProgramFiles') || '').trim();
  const pw64 = String(getEnvCaseInsensitive(env, 'ProgramW6432') || '').trim();
  const pfArm = String(getEnvCaseInsensitive(env, 'ProgramFiles(Arm)') || '').trim();
  const pf86 = String(getEnvCaseInsensitive(env, 'ProgramFiles(x86)') || '').trim();
  const sysDriveEnv = /^[A-Za-z]:/.exec(String(getEnvCaseInsensitive(env, 'SystemDrive') || '').trim())?.[0] || null;
  const hasExplicitPf = Boolean(pf || pw64 || pfArm || pf86);
  const inferredDrive = inferStandardProgramFilesDrive(pf, pw64, pfArm, pf86, sysDriveEnv);
  const sysDrive = inferredDrive || 'C:';
  return [
    ...(pw64 && pf && pf.toLowerCase() !== pw64.toLowerCase() ? [pf] : []),
    pfArm || (!hasExplicitPf || inferredDrive ? `${sysDrive}\\Program Files (Arm)` : ''),
    pf86 || (!hasExplicitPf || inferredDrive ? `${sysDrive}\\Program Files (x86)` : ''),
  ];
}

export function listMachineProgramFilesRoots(env = process.env) {
  return [...listPrimaryProgramFilesRoots(env), ...listSecondaryProgramFilesRoots(env)];
}

export function classifyDirectWingetNode(rawNorm, realNorm, winLocal, env, norm, opts = {}) {
  const cleanNorm = (/** @type {string | null | undefined} */ p) =>
    p ? stripExtendedWinDrivePrefix(String(p)).replace(/\\/g, '/').toLowerCase().replace(/\/+$/, '') : '';
  const normRoot = (/** @type {string} */ d) => cleanNorm(norm(stripExtendedWinDrivePrefix(d)));
  const normRaw = cleanNorm(rawNorm);
  const normReal = realNorm ? cleanNorm(realNorm) : null;
  const targetNorm = normReal || normRaw;
  const realpathFn = opts.realpathSync !== undefined ? opts.realpathSync : null;
  const localRoots = resolveRootVariants(winLocal ? [winLocal] : [], realpathFn, targetNorm);
  const machineRoots = resolveRootVariants(listMachineProgramFilesRoots(env), realpathFn, targetNorm);
  const pkgRoots = [
    ...new Set([
      ...localRoots.map((d) => `${normRoot(d)}/microsoft/winget/packages`),
      ...machineRoots.map((d) => `${normRoot(d)}/winget/packages`),
    ]),
  ];
  const pkgIdFor = (/** @type {string | null} */ p) => {
    if (!p) return null;
    for (const root of pkgRoots) {
      const prefix = `${root}/`;
      if (!p.startsWith(prefix)) continue;
      const seg = p.slice(prefix.length).split('/')[0] || '';
      const m = /^(openjs\.nodejs(?:\.lts)?)_[^/]+$/i.exec(seg);
      if (m) return /\.lts$/i.test(m[1]) ? 'OpenJS.NodeJS.LTS' : 'OpenJS.NodeJS';
    }
    return null;
  };
  const targetPkg = pkgIdFor(targetNorm);
  const rawPkg = normReal && normReal !== normRaw ? pkgIdFor(normRaw) : targetPkg;
  if (targetPkg) {
    if (rawPkg && rawPkg !== targetPkg) return {};
    return { packageName: targetPkg };
  }
  const linkRoots = [
    ...new Set([
      ...localRoots.map((d) => `${normRoot(d)}/microsoft/winget/links`),
      ...machineRoots.map((d) => `${normRoot(d)}/winget/links`),
    ]),
  ];
  if (linkRoots.some((root) => targetNorm === `${root}/node.exe` || targetNorm === `${root}/node`)) {
    return {};
  }
  return null;
}

function isNodeUnderRoots(execPath, rawRoots, opts = {}) {
  if (typeof execPath !== 'string' || !execPath) return false;
  const raw = stripExtendedWinDrivePrefix(execPath.replace(/^"|"$/g, '').trim());
  if (!raw || /^(?:\\\\|\/\/|\\\\\?\\UNC\\)/i.test(raw)) return false;
  const p = path.win32.normalize(raw.replace(/\//g, '\\')).replace(/\\/g, '/').toLowerCase();
  const realpathFn = defaultWinRealpathSync(opts);
  const expandedRoots = resolveRootVariants(rawRoots, realpathFn, p);
  const dirs = expandedRoots
    .filter((d) => typeof d === 'string' && d.trim() && !/^(?:\\\\|\/\/|\\\\\?\\UNC\\)/i.test(d.trim()))
    .map((d) =>
      path.win32
        .normalize(stripExtendedWinDrivePrefix(d.trim()).replace(/\//g, '\\'))
        .replace(/\\/g, '/')
        .toLowerCase()
        .replace(/\/+$/, '')
    )
    .filter((d) => d.length > 1 && !/^[a-z]:$/.test(d))
    .map((d) => `${d}/nodejs/`);
  return dirs.some((d) => {
    if (!p.startsWith(d)) return false;
    const rel = p.slice(d.length);
    return rel === 'node.exe' || rel === 'node' || rel === 'node.cmd';
  });
}

export function isSecondaryProgramFilesNode(execPath, env = process.env, opts = {}) {
  return isNodeUnderRoots(execPath, listSecondaryProgramFilesRoots(env), opts);
}

function isMissingFsError(err) {
  return Boolean(err && (err.code === 'ENOENT' || err.code === 'ENOTDIR'));
}

function probePathExists(p, existsFn) {
  if (existsFn === fs.existsSync) {
    try {
      fs.lstatSync(p);
      return true;
    } catch (err) {
      if (isMissingFsError(err)) return false;
      // Inaccessible directory/file cannot confirm absence of a coexisting install: fail closed.
      return true;
    }
  }
  try {
    return Boolean(existsFn(p));
  } catch (err) {
    if (isMissingFsError(err)) return false;
    return true;
  }
}

function hasCoexistingPortableWingetNode(env, existsFn, opts = {}) {
  const localAppData = stripExtendedWinDrivePrefix(
    (typeof opts.localAppDataDir === 'string' && opts.localAppDataDir.trim()) ||
      String(getEnvCaseInsensitive(env, 'LOCALAPPDATA') || '').trim() ||
      (() => {
        const home =
          (typeof opts.homeDir === 'string' && opts.homeDir.trim()) ||
          (typeof opts.homedir === 'string' && opts.homedir.trim()) ||
          String(getEnvCaseInsensitive(env, 'USERPROFILE') || '').trim();
        return home ? path.win32.join(home, 'AppData', 'Local') : '';
      })()
  );
  const machineRoots = listMachineProgramFilesRoots(env)
    .map((d) => (typeof d === 'string' ? stripExtendedWinDrivePrefix(d.trim()) : ''))
    .filter(Boolean);
  const linkRoots = [
    ...(localAppData ? [path.win32.join(localAppData, 'Microsoft', 'WinGet', 'Links')] : []),
    ...machineRoots.map((d) => path.win32.join(d.trim(), 'WinGet', 'Links')),
  ];
  const seenLinks = new Set();
  for (const dir of linkRoots) {
    const key = path.win32.normalize(dir.replace(/\//g, '\\')).toLowerCase().replace(/\\+$/, '');
    if (!key || seenLinks.has(key)) continue;
    seenLinks.add(key);
    for (const name of ['node.exe', 'node.cmd']) {
      if (probePathExists(path.win32.join(dir, name), existsFn)) return true;
    }
  }
  const readdirFn =
    typeof opts.readdirSync === 'function'
      ? opts.readdirSync
      : existsFn === fs.existsSync
        ? fs.readdirSync
        : null;
  if (typeof readdirFn !== 'function') return false;
  const pkgRoots = [
    ...(localAppData ? [path.win32.join(localAppData, 'Microsoft', 'WinGet', 'Packages')] : []),
    ...machineRoots.map((d) => path.win32.join(d.trim(), 'WinGet', 'Packages')),
  ];
  const seenPkgs = new Set();
  for (const dir of pkgRoots) {
    const key = path.win32.normalize(dir.replace(/\//g, '\\')).toLowerCase().replace(/\\+$/, '');
    if (!key || seenPkgs.has(key)) continue;
    seenPkgs.add(key);
    try {
      const entries = readdirFn(dir);
      if (Array.isArray(entries) && entries.some((entry) => /^openjs\.nodejs(?:\.lts)?_/i.test(String(entry)))) {
        return true;
      }
    } catch (err) {
      if (isMissingFsError(err)) continue;
      // Unreadable WinGet Packages directory cannot confirm absence of a coexisting portable install: fail closed.
      return true;
    }
  }
  return false;
}

/**
 * True when another Windows Node.js install coexists alongside primary `%ProgramFiles%\nodejs`
 * (a secondary Program Files architecture root like x86/Arm, or a direct WinGet portable/Links
 * package), making `winget list` ownership of the primary MSI ambiguous.
 */
export function hasCoexistingSecondaryNode(
  env = process.env,
  existsFn = process.platform === 'win32' ? fs.existsSync : () => false,
  opts = {}
) {
  if (typeof existsFn !== 'function') return false;
  const primaryRoots = listPrimaryProgramFilesRoots(env)
    .map((d) => (typeof d === 'string' ? stripExtendedWinDrivePrefix(d.trim()) : ''))
    .filter(Boolean);
  const primarySet = new Set(
    primaryRoots.map((d) => path.win32.normalize(d.replace(/\//g, '\\')).toLowerCase().replace(/\\+$/, ''))
  );
  const inferredDrive =
    /^[A-Za-z]:/.exec(String(getEnvCaseInsensitive(env, 'SystemDrive') || '').trim())?.[0] ||
    primaryRoots.map((d) => /^[A-Za-z]:/.exec(d)?.[0]).find(Boolean) ||
    null;
  const candidateRoots = [
    ...listSecondaryProgramFilesRoots(env),
    ...(inferredDrive ? [`${inferredDrive}\\Program Files (Arm)`, `${inferredDrive}\\Program Files (x86)`] : []),
  ];
  const seen = new Set();
  for (const rawRoot of candidateRoots) {
    if (typeof rawRoot !== 'string' || !rawRoot.trim()) continue;
    const root = stripExtendedWinDrivePrefix(rawRoot.trim());
    const normRoot = path.win32.normalize(root.replace(/\//g, '\\')).toLowerCase().replace(/\\+$/, '');
    if (!normRoot || primarySet.has(normRoot) || seen.has(normRoot)) continue;
    seen.add(normRoot);
    if (probePathExists(path.win32.join(root, 'nodejs', 'node.exe'), existsFn)) return true;
  }
  return hasCoexistingPortableWingetNode(env, existsFn, opts);
}

/** True when a Windows `node.exe` lives in the primary native `%ProgramFiles%\nodejs` MSI install root. */
export function isProgramFilesNode(execPath, env = process.env, opts = {}) {
  return isNodeUnderRoots(execPath, listPrimaryProgramFilesRoots(env), opts);
}

/** False in a sandbox session or with host discovery disabled: no package-owner or WinGet probes. */
export function hostProbesAllowed(env = process.env) {
  if (String(env.HM_SANDBOX_ROOT || '').trim()) return false;
  return !/^(?:1|true|yes)$/i.test(String(env.HM_DISABLE_HOST_DISCOVERY || '').trim());
}
