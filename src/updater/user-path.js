import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isPathOrSubtreeWindowsMountInWsl } from '../checked-removal.js';
import { IS_WIN } from '../platform.js';
import { runStreamingCommand } from './runner.js';

const USER_PATH_CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;

/**
 * Validate a single directory path entry before mutating User PATH / shell profiles so
 * a single argument can never inject multiple PATH entries or control/newline characters.
 */
export function validateUserPathDir(dir, delimiter = path.delimiter) {
  if (typeof dir !== 'string') {
    return { ok: false, error: 'No directory specified for User PATH.' };
  }
  if (USER_PATH_CONTROL_CHAR_RE.test(dir)) {
    return {
      ok: false,
      error: 'Refused to modify User PATH: directory contains NUL, newline, or control characters.',
    };
  }
  if (!dir.trim()) {
    return { ok: false, error: 'No directory specified for User PATH.' };
  }
  if (dir.includes(delimiter)) {
    return {
      ok: false,
      error: `Refused to modify User PATH: directory must not contain PATH delimiter (${delimiter}).`,
    };
  }
  // Preserve leading/trailing spaces verbatim on POSIX (valid filename characters);
  // trim only on Windows where Win32 paths strip trailing whitespace.
  return { ok: true, dir: delimiter === ';' ? dir.trim() : dir };
}

export const WIN_REMOVE_USER_PATH_PS_SCRIPT = [
  `$rawTarget = $env:HM_REMOVE_PATH_DIR`,
  `if (-not $rawTarget) { Write-Error 'Missing HM_REMOVE_PATH_DIR'; exit 1 }`,
  `if ($rawTarget -match '[;\\x00-\\x1f\\x7f]') { Write-Error 'Invalid HM_REMOVE_PATH_DIR'; exit 1 }`,
  `$target = $rawTarget.Trim().TrimEnd('\\').ToLower()`,
  `$cur = [Environment]::GetEnvironmentVariable('Path', 'User')`,
  `if ($cur) {`,
  `  $parts = $cur -split ';' | Where-Object { $_ -and $_.Trim().TrimEnd('\\').ToLower() -ne $target }`,
  `  [Environment]::SetEnvironmentVariable('Path', ($parts -join ';'), 'User')`,
  `  Write-Output 'Updated User PATH cleanly (open a new terminal to refresh PATH).'`,
  `}`,
].join('\n');

const WIN_ADD_USER_PATH_PS_SCRIPT = [
  `$rawDir = $env:HM_ADD_PATH_DIR`,
  `if (-not $rawDir) { Write-Error 'Missing HM_ADD_PATH_DIR'; exit 1 }`,
  `if ($rawDir -match '[;\\x00-\\x1f\\x7f]') { Write-Error 'Invalid HM_ADD_PATH_DIR'; exit 1 }`,
  `$dir = $rawDir.Trim().TrimEnd('\\')`,
  `$cur = [Environment]::GetEnvironmentVariable('Path', 'User')`,
  `$parts = @()`,
  `if ($cur) { $parts = $cur -split ';' | Where-Object { $_ -and $_.Trim() } }`,
  `$exists = $parts | Where-Object { $_.Trim().TrimEnd('\\').ToLower() -eq $dir.ToLower() }`,
  `if ($exists) { Write-Output 'Directory is already present in User PATH.' }`,
  `else { [Environment]::SetEnvironmentVariable('Path', (($parts + $dir) -join ';'), 'User'); Write-Output ('Added ' + $dir + ' to User PATH (open a new terminal to apply).') }`,
].join('\n');

function normalizePathEntryForCompare(rawDir, isWin) {
  if (typeof rawDir !== 'string' || !rawDir) return '';
  if (isWin) {
    let trimmed = rawDir.trim();
    if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
      trimmed = trimmed.slice(1, -1).trim();
    }
    if (!trimmed) return '';
    let cleaned = trimmed.replace(/\//g, '\\');
    if (cleaned.length > 3 || !/^[A-Za-z]:\\?$/.test(cleaned)) {
      cleaned = cleaned.replace(/\\+$/, '');
    }
    return cleaned.toLowerCase();
  }
  return rawDir.length > 1 ? rawDir.replace(/\/+$/, '') : rawDir;
}

/**
 * Remove a directory entry from an environment's `PATH` (and Windows `Path` alias)
 * using the platform's `path.delimiter` and case-sensitivity semantics.
 *
 * @param {string} binDir
 * @param {Record<string, string | undefined>} [env]
 * @param {{ isWin?: boolean, delimiter?: string }} [opts]
 * @returns {{ changed: boolean, path: string }}
 */
export function removeDirFromEnvPath(binDir, env = process.env, opts = {}) {
  if (!env || typeof env !== 'object') return { changed: false, path: '' };
  const isWin = typeof opts.isWin === 'boolean' ? opts.isWin : IS_WIN;
  const delimiter =
    typeof opts.delimiter === 'string' && opts.delimiter.length > 0
      ? opts.delimiter
      : typeof opts.isWin === 'boolean'
        ? isWin
          ? ';'
          : ':'
        : path.delimiter;
  const targetNorm = normalizePathEntryForCompare(binDir, isWin);
  const rawPath = String(isWin ? (env.PATH ?? env.Path ?? '') : (env.PATH ?? ''));
  if (!targetNorm || !rawPath) {
    return { changed: false, path: rawPath };
  }
  const parts = rawPath.split(delimiter);
  const filtered = [];
  let changed = false;
  for (const part of parts) {
    if (isWin && !part) continue;
    if (part && normalizePathEntryForCompare(part, isWin) === targetNorm) {
      changed = true;
      continue;
    }
    filtered.push(part);
  }
  const nextPath = filtered.join(delimiter);
  if (changed) {
    env.PATH = nextPath;
    if (isWin && Object.hasOwn(env, 'Path')) {
      env.Path = nextPath;
    }
  }
  return { changed, path: nextPath };
}

/**
 * The shell profile `addDirToUserPath` appends to on POSIX, chosen from `$SHELL`. Null on Windows,
 * where the user PATH lives in the registry.
 * @param {{ env?: Record<string, string | undefined>, homeDir?: string, isWin?: boolean }} [opts]
 * @returns {{ profilePath: string, legacyFishPath: string | null, shellName: string } | null}
 */
export function resolveUserPathProfile(opts = {}) {
  if (opts.isWin ?? IS_WIN) return null;
  const home = opts.homeDir || os.homedir();
  const shellName = path.basename((opts.env || process.env).SHELL || 'bash').toLowerCase();
  if (shellName === 'fish') {
    return {
      shellName,
      profilePath: path.join(home, '.config', 'fish', 'conf.d', 'harness-mgr.fish'),
      legacyFishPath: path.join(home, '.config', 'fish', 'conf.d', 'harness-manager.fish'),
    };
  }
  return { shellName, profilePath: path.join(home, shellName === 'zsh' ? '.zshrc' : shellName === 'bash' ? '.bashrc' : '.profile'), legacyFishPath: null };
}

/**
 * Append a directory to Windows User PATH (idempotent) so an off-PATH harness works in terminals.
 *
 * @feature config-writes
 * @boundary Appends a validated directory entry to the user's POSIX shell profile (single-FD a+ read/append) or Windows User PATH via PowerShell.
 * @param {string} dir
 * @param {(line: string, isErr?: boolean) => void} [onLine]
 * @param {Record<string, any>} [opts]
 */
export async function addDirToUserPath(dir, onLine = () => {}, opts = {}) {
  const checked = validateUserPathDir(dir, IS_WIN ? ';' : ':');
  if (!checked.ok) {
    onLine(checked.error, true);
    return { ok: false, code: 1, error: checked.error };
  }
  const safeDir = checked.dir;

  if (!IS_WIN) {
    const posixSingleQuote = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;
    const fishSingleQuote = (s) => `'${String(s).replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;
    const { profilePath, legacyFishPath, shellName } = /** @type {NonNullable<ReturnType<typeof resolveUserPathProfile>>} */ (
      resolveUserPathProfile({ isWin: false, ...(opts.env ? { env: opts.env } : {}), ...(opts.homeDir ? { homeDir: opts.homeDir } : {}) })
    );
    const mountOpts = { isWsl: opts.isWsl, mountsText: opts.mountsText, checkSubtree: false };
    if (isPathOrSubtreeWindowsMountInWsl(profilePath, mountOpts) || isPathOrSubtreeWindowsMountInWsl(path.dirname(profilePath), mountOpts)) {
      const errMsg = `Refusing to modify shell profile on a Windows-backed WSL mount: ${profilePath}`;
      onLine(errMsg, true);
      return { ok: false, code: 1, error: errMsg };
    }
    const exportLine =
      shellName === 'fish' ? `fish_add_path ${fishSingleQuote(safeDir)}` : `export PATH="$PATH":${posixSingleQuote(safeDir)}`;
    if (legacyFishPath) {
      let legFd = null;
      try {
        const noFollow = typeof fs.constants?.O_NOFOLLOW === 'number' ? fs.constants.O_NOFOLLOW : 0;
        const nonBlock = typeof fs.constants?.O_NONBLOCK === 'number' ? fs.constants.O_NONBLOCK : 0;
        legFd = fs.openSync(legacyFishPath, (fs.constants?.O_RDONLY ?? 0) | noFollow | nonBlock);
        const legSt = fs.fstatSync(legFd);
        if (legSt.isFile() && legSt.size > 0 && legSt.size <= 1024 * 1024) {
          const legText = fs.readFileSync(legFd, 'utf8');
          if (legText.includes(safeDir) || legText.includes(exportLine)) {
            onLine(`Directory is already referenced in ${legacyFishPath}.`, false);
            const curEnv = process.env.PATH || '';
            let addedProcessPathDir = null;
            if (!curEnv.split(':').includes(safeDir)) {
              process.env.PATH = curEnv ? `${curEnv}:${safeDir}` : safeDir;
              addedProcessPathDir = safeDir;
            }
            return { ok: true, code: 0, ...(addedProcessPathDir ? { addedProcessPathDir } : {}) };
          }
        }
      } catch {
        // Legacy fish conf absent or unreadable — proceed to canonical harness-mgr.fish
      } finally {
        if (legFd !== null) {
          try { fs.closeSync(legFd); } catch { /* best-effort close of a read-only probe */ }
        }
      }
    }
    let fd = null;
    try {
      fs.mkdirSync(path.dirname(profilePath), { recursive: true });
      // Read and append through one descriptor. An inherited-only fix must not follow a replaced profile.
      const flags = fs.constants.O_RDWR | fs.constants.O_APPEND | fs.constants.O_CREAT;
      const strictFlags = flags | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK;
      fd = fs.openSync(profilePath, opts.persistMissingPath ? strictFlags : 'a+', opts.persistMissingPath ? 0o600 : undefined);
      const st = fs.fstatSync(fd);
      if (!st.isFile() || (opts.persistMissingPath && st.nlink !== 1)) throw new Error('Expected a regular shell profile without hard links');
      const beforeMode = Number.isInteger(st?.mode) ? st.mode & 0o777 : null;
      if (opts.persistMissingPath && st.size > 1024 * 1024) throw new Error('Shell profile exceeds 1 MiB');
      const existingBuf = fs.readFileSync(fd);
      if (existingBuf.length !== st.size) throw new Error('Shell profile changed during read');
      const existing = existingBuf.toString('utf8');
      let finalBuf = existingBuf;
      // A mere mention in a comment or a longer directory did not put this command on the saved PATH.
      const alreadyAdded = opts.persistMissingPath
        ? existing.trimEnd().split('\n').at(-1) === exportLine
        : existing.includes(safeDir) || existing.includes(exportLine);
      if (alreadyAdded) {
        onLine(`Directory is already referenced in ${profilePath}.`, false);
      } else {
        const prefix = existing && !existing.endsWith('\n') ? '\n' : '';
        const appended = `${prefix}\n# Added by harness-mgr (hm)\n${exportLine}\n`;
        const appendedBuf = Buffer.from(appended, 'utf8');
        let written = 0;
        while (written < appendedBuf.length) {
          const n = fs.writeSync(fd, appendedBuf, written, appendedBuf.length - written, null);
          if (n <= 0) throw new Error(`Incomplete write to ${profilePath}`);
          written += n;
        }
        finalBuf = Buffer.concat([existingBuf, appendedBuf]);
        onLine(`Added ${safeDir} to ${profilePath} (run \`source ${profilePath}\` or open a new shell).`, false);
      }
      const beforeSha256 = crypto.createHash('sha256').update(existingBuf).digest('hex');
      const afterSha256 = crypto.createHash('sha256').update(finalBuf).digest('hex');
      const afterSt = fs.fstatSync(fd);
      const afterMode = Number.isInteger(afterSt?.mode) ? afterSt.mode & 0o777 : null;
      const curEnv = process.env.PATH || '';
      let addedProcessPathDir = null;
      if (!curEnv.split(':').includes(safeDir)) {
        process.env.PATH = curEnv ? `${curEnv}:${safeDir}` : safeDir;
        addedProcessPathDir = safeDir;
      }
      return { ok: true, code: 0, profilePath, beforeSha256, afterSha256, ...(beforeMode !== null ? { beforeMode } : {}), ...(afterMode !== null ? { afterMode } : {}), ...(addedProcessPathDir ? { addedProcessPathDir } : {}) };
    } catch (err) {
      onLine(`Failed to update ${profilePath}: ${err.message}`, true);
      return { ok: false, code: 1 };
    } finally {
      if (fd !== null) {
        try { fs.closeSync(fd); } catch { /* best-effort close; the profile result is already decided */ }
      }
    }
  }

  const resolvedDir = path.resolve(safeDir);
  const checkedResolved = validateUserPathDir(resolvedDir, ';');
  if (!checkedResolved.ok) {
    onLine(checkedResolved.error, true);
    return { ok: false, code: 1, error: checkedResolved.error };
  }
  onLine(`Adding ${resolvedDir} to Windows User PATH…`, false);
  const res = await runStreamingCommand('pwsh', ['-NoProfile', '-Command', WIN_ADD_USER_PATH_PS_SCRIPT], {
    onLine,
    signal: opts.signal,
    env: { ...process.env, HM_ADD_PATH_DIR: resolvedDir },
  });
  if (res.ok) {
    // Also update current process PATH so immediate re-scan sees it right away
    const curEnv = process.env.PATH || process.env.Path || '';
    const normTarget = resolvedDir.replace(/[\\/]+$/, '').toLowerCase();
    const hasEntry = curEnv
      .split(';')
      .some((p) => p.trim().replace(/^"|"$/g, '').replace(/[\\/]+$/, '').toLowerCase() === normTarget);
    if (!hasEntry) {
      process.env.PATH = `${resolvedDir};${curEnv}`;
    }
  }
  return res;
}
