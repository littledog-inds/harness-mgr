// Windows Program Files and WinGet path helpers for Node.js runtime classification (#595, #1021).
import fs from 'node:fs';
import path from 'node:path';
import { getEnvCaseInsensitive } from './win-system-exe.js';

const STANDARD_PF_DRIVE_RE = /^([A-Za-z]:)[\\/]program files(?: \((?:x86|arm)\))?[\\/]*$/i;
const EXTENDED_WIN_DRIVE_RE = /^\\\\\?\\([A-Za-z]:[\\/])/;

function inferStandardProgramFilesDrive(pf, pw64, pfArm, pf86, sysDriveEnv) {
  if (sysDriveEnv) return sysDriveEnv;
  for (const candidate of [pw64, pf, pfArm, pf86]) {
    const m = STANDARD_PF_DRIVE_RE.exec(candidate);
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

export function classifyDirectWingetNode(rawNorm, realNorm, winLocal, env, norm) {
  const pkgRoots = [
    ...(winLocal ? [`${norm(winLocal)}/microsoft/winget/packages`] : []),
    ...listMachineProgramFilesRoots(env)
      .filter((d) => typeof d === 'string' && d.trim())
      .map((d) => `${norm(d)}/winget/packages`),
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
  const targetNorm = realNorm || rawNorm;
  const targetPkg = pkgIdFor(targetNorm);
  const rawPkg = realNorm && realNorm !== rawNorm ? pkgIdFor(rawNorm) : targetPkg;
  if (targetPkg) {
    if (rawPkg && rawPkg !== targetPkg) return {};
    return { packageName: targetPkg };
  }
  const linkRoots = [
    ...(winLocal ? [`${norm(winLocal)}/microsoft/winget/links`] : []),
    ...listMachineProgramFilesRoots(env)
      .filter((d) => typeof d === 'string' && d.trim())
      .map((d) => `${norm(d)}/winget/links`),
  ];
  if (
    linkRoots.some(
      (root) =>
        rawNorm === `${root}/node.exe` ||
        rawNorm === `${root}/node` ||
        targetNorm === `${root}/node.exe` ||
        targetNorm === `${root}/node`
    )
  ) {
    return {};
  }
  return null;
}

function isNodeUnderRoots(execPath, rawRoots) {
  if (typeof execPath !== 'string' || !execPath) return false;
  const raw = execPath.replace(/^"|"$/g, '').trim().replace(EXTENDED_WIN_DRIVE_RE, '$1');
  if (!raw || /^(?:\\\\|\/\/|\\\\\?\\UNC\\)/i.test(raw)) return false;
  const p = path.win32.normalize(raw.replace(/\//g, '\\')).replace(/\\/g, '/').toLowerCase();
  const dirs = rawRoots
    .filter((d) => typeof d === 'string' && d.trim() && !/^(?:\\\\|\/\/|\\\\\?\\UNC\\)/i.test(d.trim()))
    .map((d) => path.win32.normalize(d.trim().replace(/\//g, '\\')).replace(/\\/g, '/').toLowerCase().replace(/\/+$/, ''))
    .filter((d) => d.length > 1 && !/^[a-z]:$/.test(d))
    .map((d) => `${d}/nodejs/`);
  return dirs.some((d) => {
    if (!p.startsWith(d)) return false;
    const rel = p.slice(d.length);
    return rel === 'node.exe' || rel === 'node' || rel === 'node.cmd';
  });
}

export function isSecondaryProgramFilesNode(execPath, env = process.env) {
  return isNodeUnderRoots(execPath, listSecondaryProgramFilesRoots(env));
}

function hasCoexistingPortableWingetNode(env, existsFn, opts = {}) {
  const localAppData =
    (typeof opts.localAppDataDir === 'string' && opts.localAppDataDir.trim()) ||
    String(getEnvCaseInsensitive(env, 'LOCALAPPDATA') || '').trim() ||
    (() => {
      const home =
        (typeof opts.homeDir === 'string' && opts.homeDir.trim()) ||
        (typeof opts.homedir === 'string' && opts.homedir.trim()) ||
        String(getEnvCaseInsensitive(env, 'USERPROFILE') || '').trim();
      return home ? path.win32.join(home, 'AppData', 'Local') : '';
    })();
  const machineRoots = listMachineProgramFilesRoots(env).filter((d) => typeof d === 'string' && d.trim());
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
      try {
        if (existsFn(path.win32.join(dir, name))) return true;
      } catch {
        // Unreadable WinGet Links directory is ignored rather than throwing during classification.
      }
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
    } catch {
      // Missing or unreadable WinGet Packages directory is ignored.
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
  const primaryRoots = listPrimaryProgramFilesRoots(env).filter((d) => typeof d === 'string' && d.trim());
  const primarySet = new Set(
    primaryRoots.map((d) => path.win32.normalize(d.trim().replace(/\//g, '\\')).toLowerCase().replace(/\\+$/, ''))
  );
  const inferredDrive =
    /^[A-Za-z]:/.exec(String(getEnvCaseInsensitive(env, 'SystemDrive') || '').trim())?.[0] ||
    primaryRoots.map((d) => /^[A-Za-z]:/.exec(d.trim())?.[0]).find(Boolean) ||
    null;
  const candidateRoots = [
    ...listSecondaryProgramFilesRoots(env),
    ...(inferredDrive ? [`${inferredDrive}\\Program Files (Arm)`, `${inferredDrive}\\Program Files (x86)`] : []),
  ];
  const seen = new Set();
  for (const root of candidateRoots) {
    if (typeof root !== 'string' || !root.trim()) continue;
    const normRoot = path.win32.normalize(root.trim().replace(/\//g, '\\')).toLowerCase().replace(/\\+$/, '');
    if (!normRoot || primarySet.has(normRoot) || seen.has(normRoot)) continue;
    seen.add(normRoot);
    try {
      if (existsFn(path.win32.join(root.trim(), 'nodejs', 'node.exe'))) return true;
    } catch {
      // Unreadable secondary root is ignored rather than throwing during classification.
    }
  }
  return hasCoexistingPortableWingetNode(env, existsFn, opts);
}

/** True when a Windows `node.exe` lives in the primary native `%ProgramFiles%\nodejs` MSI install root. */
export function isProgramFilesNode(execPath, env = process.env) {
  return isNodeUnderRoots(execPath, listPrimaryProgramFilesRoots(env));
}
