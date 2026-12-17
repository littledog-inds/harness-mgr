// Doctor fixers: PATH hygiene and add-to-PATH fixers.
// Split from src/doctor-fixers.js (#485). Zero runtime dependencies; shell: false everywhere.

import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import { lstatSafe, realpathSafe } from '../../fs-safe.js';
import { removePinnedFile, stageInPhysicalDir, verifyStagedFile } from '../../physical-dir.js';
import { normalizeFsPath } from '../../platform.js';
import { getEnvCaseInsensitive } from '../../win-system-exe.js';
import { splitPathQuoteAware } from '../path-split.js';
import { computeFileSha256Safe } from '../fix-ledger.js';
import { isLinuxUserPrivateGroup } from '../posix-path-profiles.js';
import { isDefaultOptionalToolPath } from '../toolchains.js';
import {
  AUTO_BACKUP_MOD_URL,
  BACKUP_MOD_URL,
  FIX_TIERS,
  POSIX_SHARED_TMP_ROOT_RE,
  UPDATER_MOD_URL,
  collectBatchKeepSnapshotIds,
  isRemoteOrWslUncPathLocal,
  isWslUncPathLocal,
  invokeBackupStrict,
  loadLazyMod,
  quotePosixSingle,
  verifyNoSymlinkedAncestors,
} from './shared.js';

// ═════════════════════════════════════════════════════════════════════════════
// Tier 1 Fixer 3: path-hygiene (dedupe + prune dead User PATH preserving REG_EXPAND_SZ)
// ═════════════════════════════════════════════════════════════════════════════

const WIN_READ_USER_PATH_PS = [
  `$ErrorActionPreference = 'Stop'`,
  `[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)`,
  `$k = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Environment', $false)`,
  `$machine = [Environment]::GetEnvironmentVariable('Path', 'Machine')`,
  `try {`,
  `  $val = if ($k) { $k.GetValue('Path', $null, [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames) }`,
  `  $kind = if ($null -eq $val) { 'ExpandString' } else { $k.GetValueKind('Path').ToString() }`,
  `  @{ value = [string]$val; missing = ($null -eq $val); kind = $kind; machine = [string]$machine } | ConvertTo-Json -Compress`,
  `} finally { if ($k) { $k.Close() } }`,
].join('\n');

export const WIN_WRITE_USER_PATH_PS = [
  `$ErrorActionPreference = 'Stop'`,
  `[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)`,
  // Both raw values travel over stdin only. Base64 avoids the Windows console code page.
  `$payload = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String([Console]::In.ReadToEnd())) | ConvertFrom-Json`,
  `$newVal = $payload.newValue; $expected = $payload.expectedValue; $kindName = $payload.kind`,
  `if ($newVal -isnot [string] -or $expected -isnot [string] -or $newVal -match '[\\x00-\\x1f\\x7f]') { throw 'Invalid User PATH' }`,
  `if ($kindName -cnotin @('String', 'ExpandString')) { throw 'Invalid User PATH kind' }`,
  `$kind = [Microsoft.Win32.RegistryValueKind]::$kindName`,
  `$k = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Environment', $true)`,
  `if (-not $k) { Write-Error 'Unable to open HKCU\\Environment'; exit 1 }`,
  `try {`,
  `  $live = $k.GetValue('Path', $null, [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)`,
  `  if ($null -eq $live -or !$expected.Equals($live) -or $k.GetValueKind('Path') -ne $kind) { exit 3 }`,
  `  $k.SetValue('Path', $newVal, $kind)`,
  `  $verifyVal = [string]$k.GetValue('Path', '', [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)`,
  `  $verifyKind = $k.GetValueKind('Path').ToString()`,
  `  if (!$newVal.Equals($verifyVal) -or $verifyKind -ne $kindName) { throw 'Registry write verification mismatch' }`,
  `} catch {`,
  `  Write-Error $_.Exception.Message`,
  `  exit 1`,
  `} finally { $k.Close() }`,
  `try {`,
  `  $sig = '[DllImport("user32.dll",SetLastError=true,CharSet=CharSet.Unicode)] public static extern IntPtr SendMessageTimeout(IntPtr hWnd,uint Msg,UIntPtr wParam,string lParam,uint fuFlags,uint uTimeout,out UIntPtr lpdwResult);'`,
  `  $u32 = Add-Type -MemberDefinition $sig -Name 'HmEnvBroadcast' -Namespace 'Win32' -PassThru`,
  `  $res = [UIntPtr]::Zero; $WM_SETTINGCHANGE = 0x001A`,
  `  [void]$u32::SendMessageTimeout([IntPtr]0xffff, $WM_SETTINGCHANGE, [UIntPtr]::Zero, 'Environment', 0x0002, 1000, [ref]$res)`,
  `} catch { $null = $_ }`,
  `Write-Output 'OK'`,
].join('\n');

function expandWindowsEnvVars(entry, envObj) {
  const upperMap = new Map();
  for (const [k, v] of Object.entries(envObj || {})) {
    if (typeof v === 'string') upperMap.set(k.toUpperCase(), v);
  }
  let hasUnresolved = false;
  const expanded = String(entry).replace(/%([^%]+)%/g, (match, varName) => {
    const val = upperMap.get(String(varName).toUpperCase());
    if (val === undefined) {
      hasUnresolved = true;
      return match;
    }
    return val;
  });
  return { expanded, hasUnresolved };
}

function isOptionalMissingUserPathEntry(expanded, rawUnquoted, opts) {
  return (
    isDefaultOptionalToolPath(expanded, opts) ||
    (rawUnquoted !== expanded && isDefaultOptionalToolPath(rawUnquoted, opts))
  );
}

/**
 * Pure deterministic cleaner for Windows User PATH strings.
 * Preserves unexpanded `%VAR%` tokens, WSL/remote UNC entries, relative paths,
 * unresolved `%VAR%` entries, default optional SDK tool directories (e.g. `%USERPROFILE%\.dotnet\tools`),
 * offline/unmounted drive entries (where the drive root cannot be stat'd),
 * and inaccessible/indeterminate directories (only prunes provably missing ENOENT/ENOTDIR local absolute dirs on online drives).
 *
 * @param {string} rawUserPath
 * @param {{ platform?: string, env?: Record<string, string | undefined>, homeDir?: string | null, statFn?: (p: string) => any, fsOps?: { statSync?: (p: string) => any }, fs?: { statSync?: (p: string) => any } }} [opts]
 */
export function computeCleanedUserPath(rawUserPath, opts = {}) {
  const platform = typeof opts.platform === 'string' ? opts.platform : process.platform;
  const isWin = platform === 'win32';
  const delimiter = isWin ? ';' : ':';
  const envObj = opts.env || process.env;
  const customStatFn = typeof opts.statFn === 'function' ? opts.statFn : null;
  const fsObj = opts.fsOps || opts.fs || fs;
  const statSyncFn = typeof fsObj?.statSync === 'function' ? fsObj.statSync.bind(fsObj) : fs.statSync;

  const entries = splitPathQuoteAware(rawUserPath, delimiter);

  const seen = new Set();
  const keptEntries = [];
  const keptIndeterminate = [];
  const removedDead = [];
  const removedDuplicates = [];
  const driveRootCache = new Map();

  const isWinDriveRootAccessible = (expandedPath) => {
    if (!isWin) return true;
    const driveRoot = path.win32.parse(expandedPath).root;
    if (!driveRoot) return false;
    const cacheKey = driveRoot.replace(/\//g, '\\').toLowerCase();
    if (driveRootCache.has(cacheKey)) return driveRootCache.get(cacheKey);
    let accessible = false;
    try {
      const rootStat = customStatFn ? customStatFn(driveRoot) : statSyncFn(driveRoot);
      accessible = Boolean(rootStat && (typeof rootStat.isDirectory !== 'function' || rootStat.isDirectory()));
    } catch {
      accessible = false;
    }
    driveRootCache.set(cacheKey, accessible);
    return accessible;
  };

  for (const { raw: rawEntry, unquoted: entry } of entries) {
    // Preserve remote/UNC/WSL paths untouched (dedupe exact normalized duplicates, never stat!)
    if (isWin && (isWslUncPathLocal(entry) || isRemoteOrWslUncPathLocal(entry))) {
      const normUnc = entry.replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase();
      if (seen.has(normUnc)) {
        removedDuplicates.push(rawEntry);
        continue;
      }
      seen.add(normUnc);
      keptEntries.push(rawEntry);
      continue;
    }

    const { expanded, hasUnresolved } = isWin
      ? expandWindowsEnvVars(entry, envObj)
      : { expanded: entry, hasUnresolved: false };

    // Preserve relative paths untouched
    const isAbsolute = isWin ? /^[A-Za-z]:[\\/]/.test(expanded) : expanded.startsWith('/');
    if (!hasUnresolved && !isAbsolute) {
      const normRel = isWin ? entry.toLowerCase() : entry;
      if (seen.has(normRel)) {
        removedDuplicates.push(rawEntry);
        continue;
      }
      seen.add(normRel);
      keptEntries.push(rawEntry);
      continue;
    }

    const hasDynamicEnvVar = isWin && /%[^%]+%/.test(entry);
    let normKey;
    if (hasUnresolved || hasDynamicEnvVar) {
      // Preserve dynamic %VAR% entries as distinct from literal expanded paths (e.g. %JAVA_HOME%\bin vs C:\Java\bin)
      normKey = entry.replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase();
    } else {
      try {
        normKey = isWin ? path.win32.resolve(expanded) : path.posix.resolve(expanded);
      } catch {
        normKey = expanded;
      }
      normKey = normKey.length > 1 ? normKey.replace(/[\\/]+$/, '') : normKey;
      if (isWin) normKey = normKey.toLowerCase();
    }

    if (seen.has(normKey)) {
      removedDuplicates.push(rawEntry);
      continue;
    }
    seen.add(normKey);

    if (hasUnresolved) {
      keptEntries.push(rawEntry);
      continue;
    }

    const optionalCheckOpts = { isWin, env: opts.env, homeDir: opts.homeDir };
    if (customStatFn) {
      try {
        const st = customStatFn(expanded);
        if (st && typeof st.isDirectory === 'function' && st.isDirectory()) {
          keptEntries.push(rawEntry);
        } else if (st && typeof st.isDirectory === 'function' && !st.isDirectory()) {
          removedDead.push(rawEntry);
        } else if (isOptionalMissingUserPathEntry(expanded, entry, optionalCheckOpts)) {
          keptEntries.push(rawEntry);
        } else if (!isWin || isWinDriveRootAccessible(expanded)) {
          removedDead.push(rawEntry);
        } else {
          keptEntries.push(rawEntry);
          keptIndeterminate.push(rawEntry);
        }
      } catch (err) {
        if (err?.code === 'ENOENT' && isOptionalMissingUserPathEntry(expanded, entry, optionalCheckOpts)) {
          keptEntries.push(rawEntry);
        } else if ((err?.code === 'ENOENT' || err?.code === 'ENOTDIR') && (!isWin || isWinDriveRootAccessible(expanded))) {
          removedDead.push(rawEntry);
        } else {
          keptEntries.push(rawEntry);
          keptIndeterminate.push(rawEntry);
        }
      }
      continue;
    }

    // Only prune provably absent local directories (ENOENT / ENOTDIR on an online drive whose root stats);
    // preserve inaccessible/indeterminate dirs (EACCES/EPERM/EBUSY) and entries on offline/unmounted drives (#340)
    try {
      const st = statSyncFn(expanded);
      if (st.isDirectory()) {
        keptEntries.push(rawEntry);
      } else {
        removedDead.push(rawEntry);
      }
    } catch (err) {
      if (err?.code === 'ENOENT' && isOptionalMissingUserPathEntry(expanded, entry, optionalCheckOpts)) {
        keptEntries.push(rawEntry);
      } else if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') {
        if (!isWin || isWinDriveRootAccessible(expanded)) {
          removedDead.push(rawEntry);
        } else {
          keptEntries.push(rawEntry);
          keptIndeterminate.push(rawEntry);
        }
      } else {
        keptEntries.push(rawEntry);
        keptIndeterminate.push(rawEntry);
      }
    }
  }

  const cleanedPath = keptEntries.join(delimiter);
  const changed = removedDead.length > 0 || removedDuplicates.length > 0;
  return {
    changed,
    cleanedPath,
    keptEntries,
    keptIndeterminate,
    removedDead,
    removedDuplicates,
  };
}

export function isWinUserPathProbeDisabled(opts = {}) {
  if (opts.winUserPathAdapter) return false;
  const effectiveEnv = opts.env || process.env;
  if (String(getEnvCaseInsensitive(effectiveEnv, 'HM_SANDBOX_ROOT')).trim()) return true;
  return /^(?:1|true|yes)$/i.test(String(getEnvCaseInsensitive(effectiveEnv, 'HM_DISABLE_HOST_DISCOVERY')).trim());
}

/**
 * @feature subprocess
 * @boundary Runs PowerShell with shell: false to read the Windows user PATH.
 */
export function readWindowsUserPath(psExe) {
  const raw = execFileSync(psExe, ['-NoProfile', '-NonInteractive', '-Command', WIN_READ_USER_PATH_PS], {
    encoding: 'utf8',
    timeout: 10000,
    stdio: 'pipe',
    windowsHide: true,
    shell: false,
  });
  const parsed = JSON.parse(raw);
  if (typeof parsed.value !== 'string' || !['String', 'ExpandString'].includes(parsed.kind)) throw new Error('Unable to read Windows User PATH');
  return { value: parsed.value, machine: parsed.machine, kind: parsed.kind, missing: parsed.missing === true };
}

export function windowsUserPathEntries(record, env) {
  // REG_EXPAND_SZ expands before Windows splits, so a variable can hold several entries.
  const value = record.kind === 'String' ? record.value : expandWindowsEnvVars(record.value, env).expanded;
  return splitPathQuoteAware(value, ';').map(({ unquoted }) => unquoted);
}

/**
 * @feature subprocess
 * @boundary Runs PowerShell with shell: false to read or write the Windows user PATH.
 */
export function createDefaultWinUserPathAdapter() {
  return {
    async readUserPath() {
      const { resolveWindowsPowerShellExe } = await loadLazyMod('updater', UPDATER_MOD_URL);
      return readWindowsUserPath(resolveWindowsPowerShellExe());
    },
    async writeUserPath(newValue, kind, expectedValue) {
      const { resolveWindowsPowerShellExe } = await loadLazyMod('updater', UPDATER_MOD_URL);
      const psExe = resolveWindowsPowerShellExe();
      const output = execFileSync(psExe, ['-NoProfile', '-NonInteractive', '-Command', WIN_WRITE_USER_PATH_PS], {
        encoding: 'utf8',
        input: Buffer.from(JSON.stringify({ newValue, expectedValue, kind })).toString('base64'),
        timeout: 15000,
        stdio: 'pipe',
        windowsHide: true,
        shell: false,
      });
      return { ok: output.trim() === 'OK' };
    },
  };
}

export async function planPathHygieneFix(item, opts = {}) {
  const platform = typeof opts.platform === 'string' ? opts.platform : process.platform;
  const base = {
    kind: 'path-hygiene',
    key: item?.key || 'path-hygiene',
    title: item?.title || 'Clean User PATH hygiene',
    fixTier: FIX_TIERS.SAFE_AUTO,
    targetPath: null,
    item,
  };

  if (item?.hygieneKind === 'skipped-wsl') {
    return {
      ...base,
      fixTier: FIX_TIERS.MANUAL_GUIDED,
      ok: true,
      status: 'skipped',
      reason: 'Unprobed WSL UNC PATH entries are intentionally preserved so stopped distros are not woken',
    };
  }

  if (platform !== 'win32') {
    const dirs = Array.isArray(item?.dirs) ? item.dirs : [];
    const sample = dirs.slice(0, 3).join(', ');
    return {
      ...base,
      fixTier: FIX_TIERS.MANUAL_GUIDED,
      ok: true,
      status: 'skipped',
      manualGuidance:
        dirs.length > 0
          ? `POSIX PATH entries are sourced from shell profiles (~/.zshrc, ~/.bashrc, ~/.profile, /etc/paths). Inspect references with: grep -nF -- ${quotePosixSingle(dirs[0])} ~/.bashrc ~/.zshrc ~/.profile`
          : 'Inspect your shell profile (~/.zshrc, ~/.bashrc, ~/.profile) to prune dead or duplicate PATH entries.',
      reason: `POSIX shell profiles are not auto-rewritten (inspect ${sample || 'shell rc files'})`,
    };
  }

  if (isWinUserPathProbeDisabled(opts)) {
    return {
      ...base,
      fixTier: FIX_TIERS.MANUAL_GUIDED,
      ok: true,
      status: 'skipped',
      reason: 'Windows User PATH registry probe is disabled when host discovery is disabled or sandboxed',
    };
  }

  const adapter = opts.winUserPathAdapter || createDefaultWinUserPathAdapter();
  try {
    const cur = await adapter.readUserPath();
    const cleaned = computeCleanedUserPath(cur.value, {
      platform: 'win32',
      env: opts.env || process.env,
      homeDir: opts.homeDir,
      statFn: opts.statFn,
      fsOps: opts.fsOps || opts.fs,
    });
    if (!cleaned.changed) {
      return {
        ...base,
        ok: true,
        status: 'noop',
        reason: 'Windows User PATH is already clean (remaining dead/duplicate entries may be in System PATH)',
      };
    }
    const previewLines = [
      `Registry: HKCU\\Environment\\Path (${cur.kind})`,
      ...(cleaned.removedDead.length > 0
        ? [`Remove ${cleaned.removedDead.length} dead dir(s): ${cleaned.removedDead.slice(0, 4).join(', ')}`]
        : []),
      ...(cleaned.removedDuplicates.length > 0
        ? [`Remove ${cleaned.removedDuplicates.length} duplicate(s): ${cleaned.removedDuplicates.slice(0, 4).join(', ')}`]
        : []),
      `Keep:     ${cleaned.keptEntries.length} valid/preserved entries`,
    ];
    return {
      ...base,
      ok: true,
      status: 'planned',
      beforePath: cur.value,
      afterPath: cleaned.cleanedPath,
      valueKind: cur.kind,
      removedDead: cleaned.removedDead,
      removedDuplicates: cleaned.removedDuplicates,
      keptEntries: cleaned.keptEntries,
      summary: `Prune ${cleaned.removedDead.length} dead and ${cleaned.removedDuplicates.length} duplicate User PATH entries (preserving ${cur.kind})`,
      previewLines,
    };
  } catch (err) {
    return { ...base, ok: false, status: 'failed', error: err?.message || String(err) };
  }
}

export async function resolveValidatedBackupStoreDir(opts = {}) {
  const platform = typeof opts.platform === 'string' ? opts.platform : process.platform;
  const { getBackupStoreDir } = await loadLazyMod('backup', BACKUP_MOD_URL);
  const backupDir = getBackupStoreDir(opts);
  if (isRemoteOrWslUncPathLocal(backupDir) || isWslUncPathLocal(backupDir)) {
    return { ok: false, error: `Refusing remote/UNC backup store directory (${backupDir})` };
  }
  const existingStat = lstatSafe(backupDir);
  if (existingStat) {
    if (existingStat.isSymbolicLink() || !existingStat.isDirectory()) {
      return { ok: false, error: `Refusing symlinked or non-directory backup store (${backupDir})` };
    }
  } else {
    const parentStat = lstatSafe(path.dirname(backupDir));
    if (parentStat && parentStat.isSymbolicLink()) {
      return { ok: false, error: `Refusing symlinked backup store parent (${path.dirname(backupDir)})` };
    }
  }
  const anchor = path.dirname(backupDir);
  if (lstatSafe(backupDir)) {
    const anc = verifyNoSymlinkedAncestors(anchor, backupDir, 'backup store', platform);
    if (!anc.ok) return anc;
  }
  return { ok: true, backupDir };
}

/**
 * @feature config-writes
 * @boundary Writes a 0600 record of the user PATH and snapshots it into the backup store before replacing it.
 */
export async function applyPathHygieneFix(plan, opts = {}) {
  const platform = typeof opts.platform === 'string' ? opts.platform : process.platform;
  if (platform !== 'win32') return { ...plan, ok: true, status: 'skipped', message: plan.reason || 'POSIX PATH profiles are not auto-rewritten' };
  if (isWinUserPathProbeDisabled(opts)) {
    return {
      ...plan,
      ok: true,
      status: 'skipped',
      message: 'Windows User PATH registry access is disabled when host discovery is disabled or sandboxed',
    };
  }

  const adapter = opts.winUserPathAdapter || createDefaultWinUserPathAdapter();
  try {
    const cur = await adapter.readUserPath();
    const cleaned = computeCleanedUserPath(cur.value, {
      platform: 'win32',
      env: opts.env || process.env,
      homeDir: opts.homeDir,
      statFn: opts.statFn,
      fsOps: opts.fsOps || opts.fs,
    });
    if (!cleaned.changed) {
      return { ...plan, ok: true, status: 'noop', message: 'Windows User PATH is already clean' };
    }

    // The registry value is not a file: record it in one, then snapshot that file into the CAS store,
    // so `hm backup list/restore/prune` see it like every other pre-mutation backup (#644).
    const { resolveBackupConfigDir } = await loadLazyMod('backup', BACKUP_MOD_URL);
    const configDir = resolveBackupConfigDir(opts);
    const storeRes = await resolveValidatedBackupStoreDir(opts); // never a remote or linked store
    if (!storeRes.ok || isRemoteOrWslUncPathLocal(configDir) || isWslUncPathLocal(configDir)) {
      return { ...plan, ok: false, status: 'failed', error: `Aborted: ${storeRes.ok ? `refusing remote config directory (${configDir})` : storeRes.error}` };
    }
    const backupPayload = `${JSON.stringify({
      action: 'doctor-fix-path-hygiene', timestamp: new Date().toISOString(), registryKey: 'HKCU\\Environment\\Path', valueKind: cur.kind,
      previousValue: cur.value, nextValue: cleaned.cleanedPath, removedDead: cleaned.removedDead, removedDuplicates: cleaned.removedDuplicates,
    }, null, 2)}\n`;
    // Stage directly via O_CREAT|O_EXCL in a verified physical directory, pinning dev/ino on the open fd (#644).
    const staged = stageInPhysicalDir(configDir, `path-hygiene-${Date.now()}-${crypto.randomBytes(4).toString('hex')}.json`, backupPayload);
    if (!staged.ok) return { ...plan, ok: false, status: 'failed', error: `Aborted: ${staged.error}` };
    let backup, stagedCheck, cleanup;
    try {
      backup = await invokeBackupStrict('doctor-fix-path-hygiene', [staged.filePath], {
        ...opts, note: 'Before cleaning the Windows User PATH', fileTargets: [staged.filePath], expectedFileIds: staged.expectedFileIds, requireComplete: true,
      });
      if (backup.ok) {
        // Re-verify the staged PATH record content (fd/stat/SHA-256 + physical dir chain) and captured snapshot hash before registry write (#837).
        stagedCheck = verifyStagedFile(configDir, staged);
        if (stagedCheck.ok && Array.isArray(backup.snapshot?.entries)) {
          const targetNorm = normalizeFsPath(path.resolve(staged.filePath));
          const matchedEntry = backup.snapshot.entries.some(
            (e) => e?.kind === 'file' && typeof e.path === 'string' && normalizeFsPath(path.resolve(e.path)) === targetNorm && e.sha256 === staged.sha256
          );
          if (!matchedEntry && (typeof opts.createBackup !== 'function' || backup.snapshot.entries.length > 0)) {
            stagedCheck = { ok: false, error: 'backup snapshot did not capture the verified PATH record hash' };
          }
        }
      }
    } finally {
      cleanup = removePinnedFile(staged.filePath, staged.stat, staged.sha256, staged.fd); // keeps POSIX fd open until cleanup finishes
    }
    if (!backup.ok) return { ...plan, ok: false, status: 'failed', error: `Aborted: ${backup.error}${cleanup.ok ? '' : ` (staged PATH record retained at ${staged.filePath}: ${cleanup.error})`}` };
    if (stagedCheck && !stagedCheck.ok) return { ...plan, ok: false, status: 'failed', error: `Aborted: ${stagedCheck.error}${cleanup.ok ? '' : ` (staged PATH record retained at ${staged.filePath}: ${cleanup.error})`}` };
    if (!cleanup.ok) return { ...plan, ok: false, status: 'failed', error: `Aborted: backup ${backup.backupId} succeeded, but could not remove staged PATH record at ${staged.filePath}: ${cleanup.error}` };
    if (opts.signal?.aborted) return { ...plan, ok: false, status: 'cancelled', cancelled: true, error: 'Cancelled before the User PATH was written' };
    // The backup can wait on the store lock: never write over a PATH that changed in the meantime.
    const now = await adapter.readUserPath();
    if (opts.signal?.aborted) return { ...plan, ok: false, status: 'cancelled', cancelled: true, error: 'Cancelled before the User PATH was written' };
    if (now.value !== cur.value || now.kind !== cur.kind) return { ...plan, ok: false, status: 'failed', error: 'Aborted: the User PATH changed during the backup; run the fix again' };
    let writeRes;
    try {
      writeRes = await adapter.writeUserPath(cleaned.cleanedPath, cur.kind, cur.value);
    } catch (err) {
      const error = err?.status === 3
        ? 'Aborted: the User PATH changed before the write; run the fix again'
        : 'Could not write or verify the Windows User PATH. Check the Registry before retrying.';
      return { ...plan, ok: false, status: 'failed', error };
    }
    if (writeRes && writeRes.ok === false) return { ...plan, ok: false, status: 'failed', error: 'Could not verify the Windows User PATH. Check the Registry before retrying.' };
    return {
      ...plan, ok: true, status: 'applied', backupId: backup.backupId, manualRollbackOnly: true, restoreScope: 'receipt-only', valueKind: cur.kind, removedDead: cleaned.removedDead, removedDuplicates: cleaned.removedDuplicates,
      message: `Cleaned User PATH: removed ${cleaned.removedDead.length} dead, ${cleaned.removedDuplicates.length} duplicate entry(ies) (preserved ${cur.kind}; backup: ${backup.backupId}). The backup holds a receipt only. Run hm backup restore ${backup.backupId} on Windows if the Registry PATH still matches the fix.`,
    };
  } catch (err) {
    return { ...plan, ok: false, status: 'failed', error: err?.message || String(err) };
  }
}

function validateSafeUserPathDirTrust(dir, platform = process.platform, opts = {}) {
  const isWin = platform === 'win32';
  if (typeof dir !== 'string' || !dir.trim() || dir.includes('\0')) {
    return { ok: false, error: 'Missing directory path' };
  }
  const candidate = isWin ? dir.trim() : dir;
  if (isRemoteOrWslUncPathLocal(candidate) || isWslUncPathLocal(candidate)) {
    return { ok: false, error: 'Refusing remote/UNC/WSL directory for User PATH' };
  }
  const pathMod = isWin ? path.win32 : path.posix;
  if (!pathMod.isAbsolute(candidate)) {
    return { ok: false, error: 'Refusing relative directory for User PATH' };
  }
  const resolved = pathMod.resolve(candidate);
  if (resolved === pathMod.parse(resolved).root) {
    return { ok: false, error: 'Refusing filesystem root directory for User PATH' };
  }
  const customFs = opts.fsOps || opts.fs || null;
  const lstatDir = (p) => {
    if (customFs && typeof customFs.lstatSync === 'function') {
      try {
        return customFs.lstatSync(p);
      } catch {
        return null;
      }
    }
    return lstatSafe(p);
  };
  const realpathDir = (p) => {
    if (customFs && typeof customFs.realpathSync === 'function') {
      try {
        return customFs.realpathSync(p);
      } catch {
        return null;
      }
    }
    return realpathSafe(p);
  };

  const lst = lstatDir(resolved);
  if (!lst) {
    return { ok: false, error: `Directory does not exist on disk (${resolved})` };
  }
  if (lst.isSymbolicLink()) {
    return { ok: false, error: `Refusing symlinked directory for User PATH (${resolved})` };
  }
  if (!lst.isDirectory()) {
    return { ok: false, error: `Target is not a directory (${resolved})` };
  }
  const realDir = realpathDir(resolved);
  if (!realDir) {
    return { ok: false, error: `Unable to resolve canonical path (${resolved})` };
  }
  if (!isWin) {
    if (POSIX_SHARED_TMP_ROOT_RE.test(resolved) || POSIX_SHARED_TMP_ROOT_RE.test(realDir)) {
      return { ok: false, error: `Refusing shared temporary directory for User PATH (${realDir})` };
    }
    const currentUid =
      Number.isInteger(opts.currentUid)
        ? opts.currentUid
        : typeof process.getuid === 'function'
          ? process.getuid()
          : null;
    const currentGid =
      Number.isInteger(opts.currentGid)
        ? opts.currentGid
        : typeof process.getgid === 'function'
          ? process.getgid()
          : null;
    const checkPosixDirTrust = (dirPath, isLeaf) => {
      const st = lstatDir(dirPath);
      if (!st) return { ok: false, error: `Directory ancestor missing (${dirPath})` };
      if (currentUid !== null && st.uid !== currentUid && st.uid !== 0) {
        return { ok: false, error: `Refusing directory/ancestor owned by another user for User PATH (${dirPath})` };
      }
      if (!st.isSymbolicLink()) {
        const worldWritable = (st.mode & 0o002) !== 0;
        const groupWritable = (st.mode & 0o020) !== 0;
        const allowedStickyRootDir = !isLeaf && st.uid === 0 && (st.mode & 0o1000) !== 0;
        // Linux/WSL User Private Groups (umask 0002) create user-owned 0775 (g+w, not o+w) directories (#917).
        const allowedUserPrivateGroupDir =
          !worldWritable &&
          groupWritable &&
          isLinuxUserPrivateGroup(platform, currentUid, currentGid, st.uid, st.gid, {
            etcGroupText: opts.etcGroupText,
            username: opts.username,
            allowHostEtcGroup: !customFs,
          });
        if ((worldWritable || groupWritable) && !allowedStickyRootDir && !allowedUserPrivateGroupDir) {
          return { ok: false, error: `Refusing group/world-writable directory or ancestor for User PATH (${dirPath})` };
        }
      }
      return { ok: true };
    };
    const walkPosixChain = (targetPath) => {
      const parts = targetPath.split('/').filter(Boolean);
      let cur = '/';
      for (let i = 0; i < parts.length; i++) {
        cur = i === 0 ? `/${parts[0]}` : `${cur}/${parts[i]}`;
        const isLeaf = i === parts.length - 1;
        const chk = checkPosixDirTrust(cur, isLeaf);
        if (!chk.ok) return chk;
      }
      return { ok: true };
    };
    const lexCheck = walkPosixChain(resolved);
    if (!lexCheck.ok) return lexCheck;
    if (realDir !== resolved) {
      const realCheck = walkPosixChain(realDir);
      if (!realCheck.ok) return realCheck;
    }
  }
  // Return the diagnosed lexical directory (after validating both lexical & canonical chains)
  // so stable paths like /opt/homebrew/opt/llvm/bin are written instead of versioned Cellar realpaths (#342)
  return { ok: true, dir: resolved, realDir };
}

export async function planAddToPathFix(item, opts = {}) {
  if (item?.kind === 'path-not-persisted' && item.autoAddPath === false) {
    return { kind: item.kind, key: item.key, ok: true, status: 'skipped', fixTier: FIX_TIERS.MANUAL_GUIDED, reason: item.detail };
  }
  const dir = item?.addPathDir || item?.harness?.addToPathAction?.dir || item?.harness?.activeDir || '';
  const platform = typeof opts.platform === 'string' ? opts.platform : process.platform;
  const base = {
    kind: item?.kind || 'path',
    key: item?.key || `path:${dir}`,
    title: item?.title || 'Add directory to User PATH',
    // An inherited directory may belong to a temporary environment. Preview it before saving it.
    fixTier: item?.kind === 'path-not-persisted' ? FIX_TIERS.CONFIRM_WITH_DIFF : FIX_TIERS.SAFE_AUTO,
    targetPath: dir,
    addPathDir: dir,
    item,
  };
  const { validateUserPathDir } = await loadLazyMod('updater', UPDATER_MOD_URL);
  const checked = validateUserPathDir(dir, platform === 'win32' ? ';' : ':');
  if (!checked.ok) {
    return { ...base, ok: false, status: 'failed', error: checked.error };
  }
  const trust = validateSafeUserPathDirTrust(checked.dir, platform, opts);
  if (!trust.ok) {
    return { ...base, ok: false, status: 'failed', error: trust.error };
  }
  return {
    ...base,
    ok: true,
    status: 'planned',
    addPathDir: trust.dir,
    targetPath: trust.dir,
    summary: `Add ${trust.dir} to User PATH`,
    previewLines: [
      `Directory: ${trust.dir}`,
      platform === 'win32' ? 'Target:    Windows User PATH (HKCU)' : 'Target:    User shell profile',
      ...(platform === 'win32' && item?.kind === 'path-not-persisted' ? ['Registry edits have no automatic backup or undo.'] : []),
    ],
  };
}

export async function applyAddToPathFix(plan, opts = {}) {
  const platform = typeof opts.platform === 'string' ? opts.platform : process.platform;
  const trust = validateSafeUserPathDirTrust(plan.addPathDir, platform, opts);
  if (!trust.ok) {
    return { ...plan, ok: false, status: 'failed', error: `Aborted: ${trust.error}` };
  }
  let fn = opts.addDirToUserPath;
  const pathStore = {
    ...(opts.backupDir || opts.storeDir ? { backupDir: opts.backupDir || opts.storeDir } : {}),
    ...(opts.configDir ? { configDir: opts.configDir } : {}),
  };
  const updaterMod = await loadLazyMod('updater', UPDATER_MOD_URL);
  if (typeof fn !== 'function') {
    const { createGuardedMutators } = await loadLazyMod('autoBackup', AUTO_BACKUP_MOD_URL);
    // Snapshots the shell profile before the PATH line is appended.
    fn = createGuardedMutators(updaterMod, null, pathStore).addDirToUserPath;
  }
  const posixProfile = platform !== 'win32' ? updaterMod.resolveUserPathProfile?.({ isWin: false })?.profilePath || null : null;
  const profileBeforeSha256 = posixProfile ? computeFileSha256Safe(posixProfile, { fsOps: opts.fsOps }) : null;
  const lines = [];
  const keepSnapshotIds = collectBatchKeepSnapshotIds(opts);
  const res = await fn(
    trust.dir,
    (line) => {
      lines.push(line);
      if (typeof opts.onLine === 'function') opts.onLine(line, false);
    },
    // A fix-all run appends every PATH line to the same profile: one snapshot covers them all.
    {
      signal: opts.signal,
      requireBackup: opts.requireBackup === true || (plan.kind === 'path-not-persisted' && platform !== 'win32'),
      ...(plan.kind === 'path-not-persisted' && platform !== 'win32' ? { persistMissingPath: true } : {}),
      ...(opts.batches?.path ? { mutationBatch: opts.batches.path } : {}),
      ...(keepSnapshotIds.length > 0 ? { keepSnapshotIds } : {}),
    }
  );
  if (!res?.ok) {
    return { ...plan, ok: false, status: 'failed', error: res?.error || lines.join(' ') || 'Failed to add directory to PATH' };
  }
  const modifiedProfile = res.profilePath || posixProfile;
  const writeTimeBeforeSha = typeof res.beforeSha256 === 'string' && /^[0-9a-f]{64}$/i.test(res.beforeSha256.trim()) ? res.beforeSha256.trim().toLowerCase() : null;
  const writeTimeSha = typeof res.afterSha256 === 'string' && /^[0-9a-f]{64}$/i.test(res.afterSha256.trim()) ? res.afterSha256.trim().toLowerCase() : null;
  const writeTimeBeforeMode = platform !== 'win32' && Number.isInteger(res.beforeMode) && res.beforeMode >= 0 && res.beforeMode <= 0o777 ? res.beforeMode : null;
  const writeTimeMode = platform !== 'win32' && Number.isInteger(res.afterMode) && res.afterMode >= 0 && res.afterMode <= 0o777 ? res.afterMode : null;
  let rollbackPreimageVerified = false;
  if (modifiedProfile && writeTimeSha && writeTimeBeforeSha) {
    const absProf = path.resolve(modifiedProfile);
    const batchChain = opts.batches?.path?.lastVerifiedProfileSha256;
    const batchModeChain = opts.batches?.path?.lastVerifiedProfileMode;
    if (batchChain instanceof Map && batchChain.has(absProf)) {
      const modeMatch =
        platform === 'win32' ||
        (writeTimeBeforeMode !== null &&
          writeTimeMode !== null &&
          writeTimeMode === writeTimeBeforeMode &&
          batchModeChain instanceof Map &&
          batchModeChain.get(absProf) === writeTimeBeforeMode);
      rollbackPreimageVerified = batchChain.get(absProf) === writeTimeBeforeSha && modeMatch;
    } else if (res.backupId) {
      try {
        const { getBackupSnapshotAsync } = await loadLazyMod('backup', BACKUP_MOD_URL);
        const snapRes = await getBackupSnapshotAsync(res.backupId, {
          ...pathStore,
          ...(opts.homeDir ? { homeDir: opts.homeDir } : {}),
        });
        const entries = Array.isArray(snapRes?.snapshot?.entries) ? snapRes.snapshot.entries : [];
        const matchEntry = entries.find((e) => e?.kind === 'file' && typeof e.path === 'string' && normalizeFsPath(path.resolve(e.path)) === normalizeFsPath(absProf));
        const shaMatch = Boolean(matchEntry && typeof matchEntry.sha256 === 'string' && matchEntry.sha256.toLowerCase() === writeTimeBeforeSha);
        const snapMode = Number.isInteger(matchEntry?.mode) ? matchEntry.mode & 0o777 : null;
        const modeMatch =
          platform === 'win32' ||
          (snapMode !== null &&
            writeTimeBeforeMode !== null &&
            writeTimeMode !== null &&
            writeTimeBeforeMode === snapMode &&
            writeTimeMode === snapMode);
        rollbackPreimageVerified = shaMatch && modeMatch;
      } catch {
        // Snapshot lookup failed; leave automatic rollback preimage unverified.
        rollbackPreimageVerified = false;
      }
    }
    if (rollbackPreimageVerified && opts.batches?.path) {
      if (!(opts.batches.path.lastVerifiedProfileSha256 instanceof Map)) opts.batches.path.lastVerifiedProfileSha256 = new Map();
      opts.batches.path.lastVerifiedProfileSha256.set(absProf, writeTimeSha);
      if (platform !== 'win32' && writeTimeMode !== null) {
        if (!(opts.batches.path.lastVerifiedProfileMode instanceof Map)) opts.batches.path.lastVerifiedProfileMode = new Map();
        opts.batches.path.lastVerifiedProfileMode.set(absProf, writeTimeMode);
      }
    }
  }
  return {
    ...plan,
    ok: true,
    status: 'applied',
    ...(modifiedProfile ? { targetPath: modifiedProfile, addPathDir: trust.dir } : { manualRollbackOnly: true }),
    ...(writeTimeBeforeSha || profileBeforeSha256 ? { beforeSha256: writeTimeBeforeSha || profileBeforeSha256 } : {}),
    ...(writeTimeSha ? { afterSha256: writeTimeSha } : {}),
    ...(modifiedProfile && writeTimeSha && rollbackPreimageVerified ? { afterSha256ByPath: { [path.resolve(modifiedProfile)]: writeTimeSha } } : {}),
    ...(modifiedProfile && writeTimeSha && rollbackPreimageVerified && writeTimeMode !== null ? { afterModeByPath: { [path.resolve(modifiedProfile)]: writeTimeMode } } : {}),
    ...(typeof res.addedProcessPathDir === 'string' && res.addedProcessPathDir ? { addedProcessPathDir: res.addedProcessPathDir } : {}),
    ...(res.backupId ? { backupId: res.backupId } : {}),
    message: lines[lines.length - 1] || `Added ${trust.dir} to User PATH`,
  };
}
