// Doctor submodule: npm-scripts.js

import fs from 'node:fs';
import path from 'node:path';
import { normalizeFsPath } from '../platform.js';
import { lstatSafe, statSafe } from '../fs-safe.js';
import { readFileBoundedSingleFd } from '../diff.js';
import {
  isSafeNpmPackageName,
  isSafeNpmPackageSpec,
  isPinnableNpmTarballUrl,
  buildNpmAllowScriptsRemediation,
  deriveNpmPackageNameFromLockfilePath,
  evaluateNpmAllowScriptsPolicy,
} from '../updater.js';
import {
  HIDDEN_LOCKFILE_REL,
  readPrefixLockfileWithHidden,
  checkHiddenLockfileAgreement,
  findInstalledVersionsInLockfile,
} from '../npm-lockfile-verify.js';
import { isWslUncPath } from './helpers.js';
import { CONTROL_CHAR_RE } from './constants.js';

const NPM_INSTALL_LIFECYCLE_EVENTS = Object.freeze(['preinstall', 'install', 'postinstall']);
const MAX_NPM_MANIFEST_BYTES = 256 * 1024;
const MAX_NPM_LOCKFILE_BYTES = 8 * 1024 * 1024;
const MAX_NPM_LOCKFILE_PACKAGES = 500;

function readJsonManifestZeroSpawn(filePath, fsOps = null, maxBytes = MAX_NPM_MANIFEST_BYTES) {
  if (!filePath || typeof filePath !== 'string' || filePath.includes('\0')) return null;
  if (isWslUncPath(filePath) || filePath.startsWith('\\\\') || filePath.startsWith('//')) return null;
  try {
    let raw = null;
    if (fsOps && typeof fsOps.readFileSync === 'function') {
      const txt = fsOps.readFileSync(filePath, 'utf8');
      if (typeof txt !== 'string' || Buffer.byteLength(txt, 'utf8') > maxBytes) return null;
      raw = txt;
    } else {
      const res = readFileBoundedSingleFd(filePath, maxBytes);
      if (!res?.ok || typeof res.text !== 'string') return null;
      raw = res.text;
    }
    const parsed = JSON.parse(raw.replace(/^\uFEFF/, ''));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function isSafeLockfileRelPathZeroSpawn(relKey) {
  if (typeof relKey !== 'string' || !relKey.startsWith('node_modules/')) return false;
  if (relKey.includes('\\') || CONTROL_CHAR_RE.test(relKey)) return false;
  const parts = relKey.split('/');
  return parts.length >= 2 && parts.every((seg) => seg.length > 0 && seg !== '.' && seg !== '..');
}

function hasImplicitNativeBindingGyp(depPkg, depDir, fsOps = null) {
  if (!depDir || depPkg?.gypfile === false) return false;
  const gypPath = path.join(depDir, 'binding.gyp');
  try {
    if (fsOps && typeof fsOps.statSync === 'function') {
      return Boolean(fsOps.statSync(gypPath)?.isFile());
    }
    if (fsOps && typeof fsOps.existsSync === 'function') {
      return Boolean(fsOps.existsSync(gypPath));
    }
    return Boolean(statSafe(gypPath)?.isFile());
  } catch {
    return false;
  }
}

function extractInstallLifecycleScripts(depPkg, depDir = null, fsOps = null) {
  const scripts = [];
  const scriptsObj = depPkg?.scripts;
  if (scriptsObj && typeof scriptsObj === 'object' && !Array.isArray(scriptsObj)) {
    for (const ev of NPM_INSTALL_LIFECYCLE_EVENTS) {
      if (Object.prototype.hasOwnProperty.call(scriptsObj, ev)) {
        const val = scriptsObj[ev];
        if (typeof val === 'string' && val.trim()) {
          scripts.push({ event: ev, command: val.trim() });
        }
      }
    }
  }
  // npm runs implicit `install: node-gyp rebuild` whenever binding.gyp is present and neither preinstall nor install is defined
  const hasExplicitPreOrInstall = scripts.some((s) => s.event === 'preinstall' || s.event === 'install');
  if (!hasExplicitPreOrInstall && hasImplicitNativeBindingGyp(depPkg, depDir, fsOps)) {
    scripts.push({ event: 'install', command: 'node-gyp rebuild (implicit binding.gyp)' });
  }
  return scripts;
}

function isPathSymlinkBelowPrefixZeroSpawn(absPrefix, filePath, fsOps = null) {
  const rel = path.relative(absPrefix, path.resolve(filePath));
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return true;
  let cur = absPrefix;
  for (const seg of rel.split(path.sep)) {
    cur = path.join(cur, seg);
    try {
      const st = fsOps && typeof fsOps.lstatSync === 'function' ? fsOps.lstatSync(cur) : lstatSafe(cur);
      if (st?.isSymbolicLink?.()) return true;
    } catch {
      // Missing path components are checked by the caller; lstat failure is not a symlink hit.
    }
  }
  return false;
}

function readLockfileForZeroSpawn(absPrefix, fsOps = null) {
  return readPrefixLockfileWithHidden(
    absPrefix,
    (filePath, maxBytes) => {
      let exists = false;
      try {
        exists =
          fsOps && typeof fsOps.existsSync === 'function'
            ? Boolean(fsOps.existsSync(filePath))
            : Boolean(lstatSafe(filePath));
      } catch {
        exists = true;
      }
      if (!exists) return { ok: false, reason: 'missing' };
      if (isPathSymlinkBelowPrefixZeroSpawn(absPrefix, filePath, fsOps)) {
        return { ok: false, reason: 'symlink' };
      }
      const json = readJsonManifestZeroSpawn(filePath, fsOps, maxBytes);
      return json ? { ok: true, json } : { ok: false, reason: 'unreadable' };
    },
    MAX_NPM_LOCKFILE_BYTES
  );
}

function collectStaleAllowScriptPins(allowScripts, allowKeys, pkgName, spec, installedVersions) {
  const stalePrefix = `${pkgName}@`;
  return allowKeys.filter((k) => {
    if (!k.startsWith(stalePrefix) || k === spec || allowScripts[k] !== true) return false;
    const parts = k
      .slice(stalePrefix.length)
      .split('||')
      .map((p) => p.trim())
      .filter(Boolean);
    if (parts.length === 0) return true;
    return !parts.some((p) => p === '*' || installedVersions.has(p));
  });
}

function isPinnableLockfileEntryZeroSpawn(lockEntry, expectedName, expectedVersion, relPath) {
  if (!lockEntry || typeof lockEntry !== 'object' || Array.isArray(lockEntry)) return false;
  if (lockEntry.link === true || lockEntry.inBundle === true) return false;
  const canonicalName =
    typeof lockEntry.name === 'string' && lockEntry.name.trim()
      ? lockEntry.name.trim()
      : deriveNpmPackageNameFromLockfilePath(relPath);
  if (canonicalName !== expectedName) return false;
  if (typeof lockEntry.version !== 'string' || lockEntry.version.trim() !== expectedVersion) return false;
  return isPinnableNpmTarballUrl(lockEntry.resolved, expectedName, expectedVersion);
}

function checkZeroSpawnPinAndHiddenSync(lockfileRes, lockEntry, pkgName, installedVersion, relPath, absPrefix) {
  const rootPinnable = isPinnableLockfileEntryZeroSpawn(lockEntry, pkgName, installedVersion, relPath);
  if (!rootPinnable) return { rootPinnable: false, pinnable: false, hiddenReason: null };
  const hidden = checkHiddenLockfileAgreement(
    lockfileRes,
    relPath,
    pkgName,
    installedVersion,
    isPinnableNpmTarballUrl,
    deriveNpmPackageNameFromLockfilePath
  );
  if (hidden.ok) return { rootPinnable: true, pinnable: true, hiddenReason: null };
  return {
    rootPinnable: true,
    pinnable: false,
    hiddenReason: `${HIDDEN_LOCKFILE_REL} in ${absPrefix} is out of sync, unreadable, or lacks a pinnable registry resolved URL for ${pkgName}@${installedVersion}; run \`npm install\` in ${absPrefix} to refresh it before approving.`,
  };
}

function isLocalNpmWrapperCandidate(entry, dir, fsOps = null) {
  if (!dir || typeof dir !== 'string' || !dir.trim()) return false;
  const trimmed = dir.trim();
  if (isWslUncPath(trimmed) || trimmed.startsWith('\\\\') || trimmed.startsWith('//')) return false;

  // Require positive local npm provenance for THIS specific prefix (reject pnpm/Yarn/Bun/global npm)
  const src = String(entry?.source || '').trim().toLowerCase();
  const pm = String(entry?.localPackageManager || '').trim().toLowerCase();
  if (pm && pm !== 'npm') return false;
  if (src && /^(?:pnpm|yarn|bun|brew|winget|scoop|uv|cargo|go|native|release)\b/.test(src)) return false;
  // Scanner records for global npm packages use `npm (<name>)` or `global npm`; only `local npm...` is a local wrapper
  if (src && (/^npm(?:\s*\(|\s*$)/.test(src) || /\bglobal\s+npm\b|\bnpm\s+\(global\)/.test(src))) return false;

  const act = entry?.updateAction;
  const hasLocalNpmUpdate =
    act?.cmd === 'npm' &&
    Array.isArray(act.args) &&
    !act.args.some((a) => a === '-g' || a === '--global') &&
    typeof act.cwd === 'string' &&
    normalizeFsPath(path.resolve(act.cwd.trim())) === normalizeFsPath(path.resolve(trimmed));

  const hasLocalNpmMeta = pm === 'npm' || src.startsWith('local npm');
  if (!hasLocalNpmMeta && !hasLocalNpmUpdate) {
    // Fallback provenance check on disk: refuse non-npm lockfiles and require package-lock.json
    const absDir = path.resolve(trimmed);
    const exists = (p) => {
      try {
        if (fsOps && typeof fsOps.existsSync === 'function') return Boolean(fsOps.existsSync(p));
        return fs.existsSync(p);
      } catch {
        return false;
      }
    };
    if (
      exists(path.join(absDir, 'pnpm-lock.yaml')) ||
      exists(path.join(absDir, 'yarn.lock')) ||
      exists(path.join(absDir, 'bun.lock')) ||
      exists(path.join(absDir, 'bun.lockb'))
    ) {
      return false;
    }
    if (
      !exists(path.join(absDir, 'package-lock.json')) &&
      !exists(path.join(absDir, 'npm-shrinkwrap.json')) &&
      !exists(path.join(absDir, 'node_modules', '.package-lock.json'))
    ) {
      return false;
    }
    if (act?.cmd && act.cmd !== 'npm') return false;
    if (act?.cmd === 'npm' && Array.isArray(act.args) && act.args.some((a) => a === '-g' || a === '--global')) {
      return false;
    }
  }
  return true;
}

/**
 * Zero-spawn check for npm 11.20+ `allowScripts` policy mismatches in local-prefix npm installs.
 * Reads wrapper `package.json`, optional bounded `npm-shrinkwrap.json`/`package-lock.json`
 * (including transitive `hasInstallScript` packages capped at 500 entries), and installed
 * `node_modules/.../package.json` via single-FD synchronous reads (zero subprocesses).
 *
 * Resolves `npm:` aliased dependencies to their real trusted lockfile package identity
 * (or withholds auto-fix with manual guidance when no trusted lockfile identity exists).
 *
 * Detects packages that have lifecycle install scripts (`preinstall`/`install`/`postinstall`)
 * under a prefix where `allowScripts` is active, when neither `<pkg>@<installedVersion>` nor `<pkg>`
 * is approved (`true`) and neither is explicitly denied (`false`).
 *
 * @param {Array<any>} [harnesses]
 * @param {{ fs?: any }} [opts]
 */
export function checkNpmAllowScriptsHygiene(harnesses = [], opts = {}) {
  const fsOps = opts.fs || null;
  const items = [];
  const findings = [];
  const checkedPrefixes = new Set();

  const inspectPrefix = (prefixDir, harness, provenanceEntry = harness) => {
    if (!isLocalNpmWrapperCandidate(provenanceEntry, prefixDir, fsOps)) return;
    const absPrefix = path.resolve(String(prefixDir).trim());
    const normKey = normalizeFsPath(absPrefix);
    if (!normKey || checkedPrefixes.has(normKey)) return;
    checkedPrefixes.add(normKey);

    const packageJsonPath = path.join(absPrefix, 'package.json');
    const rootPkg = readJsonManifestZeroSpawn(packageJsonPath, fsOps);
    if (!rootPkg) return;

    const allowScripts = rootPkg.allowScripts;
    if (!allowScripts || typeof allowScripts !== 'object' || Array.isArray(allowScripts)) {
      return;
    }

    // Strict npm lockfile precedence: shrinkwrap -> package-lock -> hidden lockfile only when both are absent.
    // Also reads node_modules/.package-lock.json alongside a root lockfile to detect stale/unpinnable hidden state.
    const lockfileRes = readLockfileForZeroSpawn(absPrefix, fsOps);
    const lockPackages = lockfileRes.ok && lockfileRes.packages ? lockfileRes.packages : null;

    const allowKeys = Object.keys(allowScripts);
    const harnessLabel = harness?.name || harness?.id || path.basename(absPrefix);
    const inspectedRelPaths = new Set();
    const emittedSpecs = new Set();

    const recordCandidate = ({
      pkgName,
      installedVersion,
      scripts,
      aliasName = null,
      transitive = false,
      canAutoFix = true,
      withheldReason = null,
    }) => {
      if (!isSafeNpmPackageName(pkgName) || !installedVersion) return;
      const spec = `${pkgName}@${installedVersion}`;
      if (!isSafeNpmPackageSpec(spec)) return;
      if (emittedSpecs.has(spec)) return;

      const policyDecision = evaluateNpmAllowScriptsPolicy(allowScripts, pkgName, installedVersion);
      // Explicitly denied: nothing to approve
      if (policyDecision === 'denied') return;
      if (policyDecision === 'allowed') {
        // Name-only (`pkg`) and wildcard (`pkg@*`) approvals do not depend on a version identity.
        const allowedByNameOnly =
          allowScripts[pkgName] === true ||
          Object.entries(allowScripts).some(
            ([k, v]) =>
              v === true &&
              k.startsWith(`${pkgName}@`) &&
              k
                .slice(pkgName.length + 1)
                .split('||')
                .some((part) => part.trim() === '*')
          );
        // An exact version pin only counts as an active approval when the installed copy has a trusted
        // lockfile identity (pinnable registry `resolved`); otherwise keep the item with manual guidance.
        if (allowedByNameOnly || canAutoFix) return;
        canAutoFix = false;
        withheldReason = `allowScripts pins ${spec}, but that pin cannot be verified against a trusted lockfile identity, so it is not treated as an active approval. ${withheldReason || 'Review and approve manually with `npm install-scripts`.'}`;
      }

      emittedSpecs.add(spec);
      const stalePrefix = `${pkgName}@`;
      const installedVersions = findInstalledVersionsInLockfile(
        lockPackages,
        pkgName,
        deriveNpmPackageNameFromLockfilePath
      );
      installedVersions.add(installedVersion);
      const stalePins = collectStaleAllowScriptPins(allowScripts, allowKeys, pkgName, spec, installedVersions);
      const scriptsSummary = scripts.map((s) => `${s.event}: ${s.command}`).join(', ');
      // `detail` goes into shareable Doctor reports: it names lifecycle events only. Command bodies can
      // carry secrets (a license key argument), so they stay in the local approval preview (`scriptsSummary`).
      const scriptEvents = [...new Set(scripts.map((s) => s.event))].join(', ');
      const remediation = canAutoFix
        ? buildNpmAllowScriptsRemediation([{ pkgName, version: installedVersion, spec }], absPrefix, {
            rootPkg,
            lockfile: lockfileRes,
          })
        : null;

      const finding = {
        prefixDir: absPrefix,
        packageJsonPath,
        pkgName,
        installedVersion,
        spec,
        ...(aliasName ? { aliasName } : {}),
        ...(transitive ? { transitive: true } : {}),
        canAutoFix,
        ...(withheldReason ? { withheldReason } : {}),
        stalePins,
        scripts,
        scriptsSummary,
        commands: remediation?.commands || [],
      };
      findings.push(finding);

      const staleVersionLabel =
        stalePins.length > 0 ? stalePins.map((k) => k.slice(stalePrefix.length)).join(', ') : null;
      const aliasTag = aliasName ? ` (aliased as ${aliasName})` : '';
      const guidance = withheldReason
        ? withheldReason
        : 'Approve allowScripts policy (run `npm rebuild` separately if a native/postinstall artifact needs rebuilding).';
      items.push({
        key: `npm-allow-scripts:${normKey}:${spec}`,
        kind: 'npm-allow-scripts',
        severity: 'warn',
        title:
          stalePins.length > 0
            ? `${harnessLabel}: stale allowScripts pin (${spec})`
            : `${harnessLabel}: blocked install scripts (${spec})`,
        subtitle: staleVersionLabel ? `${staleVersionLabel} -> ${installedVersion}` : scripts.map((s) => s.event).join(', '),
        detail:
          stalePins.length > 0
            ? `Installed ${spec}${aliasTag} in ${absPrefix} defines install scripts (${scriptEvents}) not covered by allowScripts (stale pin: ${stalePins.join(', ')}). ${guidance}`
            : `Installed ${spec}${aliasTag} in ${absPrefix} defines install scripts (${scriptEvents}) not covered by allowScripts. ${guidance}`,
        harness: harness || null,
        harnessId: harness?.id || null,
        path: packageJsonPath,
        sizeBytes: 0,
        npmAllowScripts: finding,
        actions: canAutoFix ? ['approve-npm-scripts', 'open-config'] : ['open-config'],
      });
    };

    // 1. Direct dependencies from wrapper package.json (resolving npm: aliases to real package identity)
    const directDeps = [];
    const seenDirect = new Set();
    for (const section of [rootPkg.dependencies, rootPkg.optionalDependencies, rootPkg.devDependencies]) {
      if (!section || typeof section !== 'object' || Array.isArray(section)) continue;
      for (const [depKey, rawSpec] of Object.entries(section)) {
        if (!isSafeNpmPackageName(depKey) || seenDirect.has(depKey)) continue;
        seenDirect.add(depKey);
        directDeps.push({ depKey, rawSpec: typeof rawSpec === 'string' ? rawSpec.trim() : '' });
      }
    }

    for (const { depKey, rawSpec } of directDeps) {
      const relPath = `node_modules/${depKey}`;
      inspectedRelPaths.add(relPath);
      const lockEntry =
        lockPackages &&
        Object.prototype.hasOwnProperty.call(lockPackages, relPath) &&
        lockPackages[relPath] &&
        typeof lockPackages[relPath] === 'object'
          ? lockPackages[relPath]
          : null;
      if (lockEntry?.inBundle === true) continue;

      const depDir = path.join(absPrefix, 'node_modules', ...depKey.split('/'));
      const depPkgPath = path.join(depDir, 'package.json');
      const depPkg = readJsonManifestZeroSpawn(depPkgPath, fsOps);
      if (!depPkg) continue;

      const installedVersion = typeof depPkg.version === 'string' ? depPkg.version.trim() : '';
      if (!installedVersion) continue;
      const scripts = extractInstallLifecycleScripts(depPkg, depDir, fsOps);
      if (scripts.length === 0) continue;

      const installedName = typeof depPkg.name === 'string' ? depPkg.name.trim() : '';
      const lockName =
        lockEntry && typeof lockEntry.name === 'string' && lockEntry.name.trim()
          ? lockEntry.name.trim()
          : null;

      const isAlias =
        rawSpec.startsWith('npm:') ||
        (Boolean(installedName) && installedName !== depKey) ||
        (Boolean(lockName) && lockName !== depKey);

      if (isAlias) {
        const aliasCheck =
          Boolean(lockName) && lockName === installedName && isSafeNpmPackageName(installedName)
            ? checkZeroSpawnPinAndHiddenSync(lockfileRes, lockEntry, installedName, installedVersion, relPath, absPrefix)
            : { rootPinnable: false, pinnable: false, hiddenReason: null };
        if (aliasCheck.pinnable) {
          recordCandidate({ pkgName: installedName, installedVersion, scripts, aliasName: depKey, canAutoFix: true });
        } else {
          const displayPkgName = isSafeNpmPackageName(installedName) ? installedName : depKey;
          recordCandidate({
            pkgName: displayPkgName,
            installedVersion,
            scripts,
            aliasName: depKey,
            canAutoFix: false,
            withheldReason:
              aliasCheck.hiddenReason ||
              `Aliased dependency "${depKey}" (${rawSpec || installedName || 'alias'}) lacks a matching pinnable lockfile package identity; automatic approval is withheld. Review and approve manually with \`npm install-scripts\`.`,
          });
        }
        continue;
      }

      const directCheck = checkZeroSpawnPinAndHiddenSync(lockfileRes, lockEntry, depKey, installedVersion, relPath, absPrefix);
      recordCandidate({
        pkgName: depKey,
        installedVersion,
        scripts,
        canAutoFix: directCheck.pinnable,
        ...(directCheck.pinnable
          ? {}
          : {
              withheldReason:
                directCheck.hiddenReason ||
                (!lockPackages
                  ? `Missing package-lock.json or npm-shrinkwrap.json in ${absPrefix}; automatic version-pinned approval is withheld. Review and approve manually with \`npm install-scripts\`.`
                  : `Lockfile entry for ${depKey}@${installedVersion} is missing or lacks a pinnable registry resolved URL; automatic approval is withheld. Review and approve manually with \`npm install-scripts\`.`),
            }),
      });
    }

    // 2. Bounded transitive walk via package-lock.json / npm-shrinkwrap.json (zero-spawn, capped at 500 entries)
    if (lockPackages) {
      let scannedEntries = 0;
      for (const [relKey, entry] of Object.entries(lockPackages)) {
        if (scannedEntries >= MAX_NPM_LOCKFILE_PACKAGES) break;
        if (!relKey || inspectedRelPaths.has(relKey)) continue;
        if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
        scannedEntries++;
        if (entry.link === true || entry.inBundle === true || entry.hasInstallScript !== true) continue;
        if (!isSafeLockfileRelPathZeroSpawn(relKey)) continue;

        const canonicalName =
          typeof entry.name === 'string' && entry.name.trim()
            ? entry.name.trim()
            : deriveNpmPackageNameFromLockfilePath(relKey);
        if (!isSafeNpmPackageName(canonicalName)) continue;

        const lockVersion = typeof entry.version === 'string' ? entry.version.trim() : '';
        if (!lockVersion) continue;

        const depDir = path.join(absPrefix, ...relKey.split('/'));
        const depPkgPath = path.join(depDir, 'package.json');
        const depPkg = readJsonManifestZeroSpawn(depPkgPath, fsOps);
        if (!depPkg) continue;

        const installedName = typeof depPkg.name === 'string' ? depPkg.name.trim() : '';
        const installedVersion = typeof depPkg.version === 'string' ? depPkg.version.trim() : '';
        if (installedName !== canonicalName || installedVersion !== lockVersion) continue;

        const scripts = extractInstallLifecycleScripts(depPkg, depDir, fsOps);
        if (scripts.length === 0) continue;

        const pathPkgName = deriveNpmPackageNameFromLockfilePath(relKey);
        const aliasName = pathPkgName && pathPkgName !== canonicalName ? pathPkgName : null;
        const transCheck = checkZeroSpawnPinAndHiddenSync(lockfileRes, entry, canonicalName, installedVersion, relKey, absPrefix);
        recordCandidate({
          pkgName: canonicalName,
          installedVersion,
          scripts,
          aliasName,
          transitive: true,
          canAutoFix: transCheck.pinnable,
          ...(transCheck.pinnable
            ? {}
            : {
                withheldReason:
                  transCheck.hiddenReason ||
                  `Lockfile entry for ${canonicalName}@${installedVersion} lacks a pinnable registry resolved URL; automatic approval is withheld. Review and approve manually with \`npm install-scripts\`.`,
              }),
        });
      }
    }
  };

  for (const h of Array.isArray(harnesses) ? harnesses : []) {
    if (!h || typeof h !== 'object') continue;
    if (typeof h.packageDir === 'string' && h.packageDir.trim()) {
      inspectPrefix(h.packageDir, h);
    }
    if (
      h.updateAction?.cmd === 'npm' &&
      typeof h.updateAction?.cwd === 'string' &&
      h.updateAction.cwd.trim() &&
      !(Array.isArray(h.updateAction.args) && h.updateAction.args.some((a) => a === '-g' || a === '--global'))
    ) {
      inspectPrefix(h.updateAction.cwd, h);
    }
    if (Array.isArray(h.duplicates)) {
      for (const d of h.duplicates) {
        if (typeof d?.packageDir === 'string' && d.packageDir.trim()) {
          inspectPrefix(d.packageDir, h, d);
        }
      }
    }
  }

  return { items, findings };
}
