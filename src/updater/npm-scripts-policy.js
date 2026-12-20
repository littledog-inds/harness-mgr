import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { IS_WIN } from '../platform.js';
import { isMissingPathError } from '../fs-safe.js';
import { sanitizeText, stripAnsi } from '../text.js';
import {
  readPrefixLockfileWithHidden,
  checkHiddenLockfileAgreement,
  isUnpinnableSpecStatus,
  formatLockfileWithheldReason,
} from '../npm-lockfile-verify.js';

const SAFE_NPM_PKG_RE = /^(?:@[a-z0-9][a-z0-9._-]{0,99}\/)?[a-z0-9][a-z0-9._-]{0,213}$/i;
export const SAFE_NPM_VERSION_RE = /^[0-9A-Za-z][0-9A-Za-z._+-]{0,127}$/;
const NPM_INSTALL_SCRIPTS_WARN_LINE_RE = /^\s*npm\s+warn\s+install-scripts[ \t]+(.+?)\s*$/i;
const NPM_BLOCKED_SCRIPT_ENTRY_RE = /^([^\s()]+)\s+\((.+)\)$/;
const NPM_BLOCKED_SCRIPT_ENTRY_OPEN_RE = /^([^\s()]+)\s+\((.*)$/;
export const UNSAFE_PREFIX_CONTROL_RE = /[\x00-\x1f\x7f]/;
export const MAX_NPM_WARN_CONTINUATION_LINES = 20;

const MAX_NPM_VERIFY_MANIFEST_BYTES = 256 * 1024;
const MAX_NPM_LOCKFILE_BYTES = 8 * 1024 * 1024;
const MAX_NPMRC_BYTES = 64 * 1024;
const MAX_NPM_VERIFY_DEPTH = 6;
const MAX_NPM_VERIFY_DIRS = 250;

/**
 * Strictly validate an npm package name (scoped `@scope/name` or unscoped `name`).
 * Rejects leading dashes (CLI flag injection), `..` path traversal, whitespace, and shell metacharacters.
 *
 * @param {unknown} pkgName
 * @returns {boolean}
 */
export function isSafeNpmPackageName(pkgName) {
  if (typeof pkgName !== 'string') return false;
  if (pkgName.length === 0 || pkgName.length > 214) return false;
  if (pkgName.startsWith('-') || pkgName.includes('..') || pkgName.includes('\\')) return false;
  return SAFE_NPM_PKG_RE.test(pkgName);
}

/**
 * Parse npm 11.20+ `npm warn install-scripts` blocks from updater stdout/stderr, including
 * lifecycle-script lists that wrap across continuation lines. Returns the validated entries plus
 * an `incomplete` flag when a warning entry started but its script list never terminated
 * (the entry is still reported, marked `incomplete: true`, so it is never silently dropped).
 *
 * @param {string} outputText
 * @returns {{ entries: Array<{ spec: string, pkgName: string, version: string, scripts: string, incomplete?: boolean }>, incomplete: boolean }}
 */
export function parseNpmBlockedInstallScriptsDetailed(outputText) {
  const entries = [];
  let incomplete = false;
  if (typeof outputText !== 'string' || !outputText) return { entries, incomplete };
  const seenSpecs = new Set();
  const lines = outputText.split(/\r?\n/);

  const payloadOf = (rawLine) => {
    const cleanLine = stripAnsi(rawLine || '');
    const warnMatch = cleanLine.match(NPM_INSTALL_SCRIPTS_WARN_LINE_RE);
    return warnMatch ? { warn: true, payload: warnMatch[1].trim() } : { warn: false, payload: cleanLine.trim() };
  };
  const startsNewEntry = (payload) => {
    const m = payload.match(NPM_BLOCKED_SCRIPT_ENTRY_OPEN_RE);
    return Boolean(m && m[1].lastIndexOf('@') > 0 && isSafeNpmPackageSpec(m[1]));
  };
  const pushEntry = (rawSpec, rawScripts, isIncomplete) => {
    const spec = rawSpec.trim();
    const scripts = sanitizeText(rawScripts).trim();
    if (!spec || !scripts) return;
    const lastAt = spec.lastIndexOf('@');
    if (lastAt <= 0 || lastAt >= spec.length - 1) return;
    const pkgName = spec.slice(0, lastAt);
    const version = spec.slice(lastAt + 1);
    if (!isSafeNpmPackageName(pkgName)) return;
    if (!SAFE_NPM_VERSION_RE.test(version)) return;
    if (seenSpecs.has(spec)) return;
    seenSpecs.add(spec);
    entries.push({ spec, pkgName, version, scripts, ...(isIncomplete ? { incomplete: true } : {}) });
  };

  for (let i = 0; i < lines.length; i++) {
    const rawLine = lines[i];
    if (!rawLine || !/install-scripts/i.test(rawLine)) continue;
    const { warn, payload } = payloadOf(rawLine);
    if (!warn) continue;
    const entryMatch = payload.match(NPM_BLOCKED_SCRIPT_ENTRY_RE);
    if (entryMatch) {
      pushEntry(entryMatch[1], entryMatch[2], false);
      continue;
    }
    const openMatch = payload.match(NPM_BLOCKED_SCRIPT_ENTRY_OPEN_RE);
    if (!openMatch) continue;

    // Multiline entry: `<spec> (<scripts...` continues on following lines until the closing `)`
    let acc = openMatch[2].trim();
    let closed = false;
    let j = i + 1;
    for (; j < lines.length && j - i <= MAX_NPM_WARN_CONTINUATION_LINES; j++) {
      const next = payloadOf(lines[j]);
      if (!next.payload) continue;
      if (next.warn ? startsNewEntry(next.payload) : /^npm\s/i.test(next.payload)) break;
      acc = acc ? `${acc} ${next.payload}` : next.payload;
      if (next.payload.endsWith(')')) {
        closed = true;
        j++;
        break;
      }
    }
    if (closed) {
      pushEntry(openMatch[1], acc.slice(0, -1), false);
    } else {
      incomplete = true;
      pushEntry(openMatch[1], `${acc} …`.trim(), true);
    }
    i = j - 1;
  }

  return { entries, incomplete };
}

/**
 * Parse npm 11.20+ `npm warn install-scripts` blocks from updater stdout/stderr.
 * Extracts validated `{ spec, pkgName, version, scripts }` entries while rejecting
 * malformed specs, flag injection (`--...`), path traversal (`..`), and metacharacters.
 * Entries whose multiline script list never terminated carry `incomplete: true`.
 *
 * @param {string} outputText
 * @returns {Array<{ spec: string, pkgName: string, version: string, scripts: string, incomplete?: boolean }>}
 */
export function parseNpmBlockedInstallScripts(outputText) {
  return parseNpmBlockedInstallScriptsDetailed(outputText).entries;
}

export function isSafeNpmPackageSpec(spec) {
  if (typeof spec !== 'string') return false;
  const trimmed = spec.trim();
  if (!trimmed || trimmed.length > 343) return false;
  const lastAt = trimmed.lastIndexOf('@');
  if (lastAt <= 0) return isSafeNpmPackageName(trimmed);
  if (lastAt >= trimmed.length - 1) return false;
  const pkgName = trimmed.slice(0, lastAt);
  const version = trimmed.slice(lastAt + 1);
  return isSafeNpmPackageName(pkgName) && SAFE_NPM_VERSION_RE.test(version);
}

export function parseNpmPackageSpecParts(rawSpec) {
  const trimmed = String(rawSpec ?? '').trim();
  const lastAt = trimmed.lastIndexOf('@');
  if (lastAt <= 0 || lastAt >= trimmed.length - 1) {
    return { spec: trimmed, pkgName: trimmed, version: null };
  }
  return {
    spec: trimmed,
    pkgName: trimmed.slice(0, lastAt),
    version: trimmed.slice(lastAt + 1),
  };
}

const PS_SMART_SINGLE_QUOTE_SPLIT_RE = /([\u2018\u2019\u201A\u201B])/;

/**
 * Quote a local prefix path safely for copy-paste in the target shell (PowerShell on Windows, POSIX single quotes elsewhere).
 * PowerShell treats typographic single quotes (\u2018, \u2019, \u201A, \u201B) as string delimiters, so emit them via `[char]0x...`.
 */
function quotePrefixForDisplay(prefixDir, platform = process.platform) {
  const s = String(prefixDir ?? '');
  if (!s) return '';
  if (platform === 'win32') {
    if (PS_SMART_SINGLE_QUOTE_SPLIT_RE.test(s)) {
      const parts = s
        .split(PS_SMART_SINGLE_QUOTE_SPLIT_RE)
        .filter(Boolean)
        .map((part) => {
          if (part === '\u2018') return '[char]0x2018';
          if (part === '\u2019') return '[char]0x2019';
          if (part === '\u201A') return '[char]0x201A';
          if (part === '\u201B') return '[char]0x201B';
          return `'${part.replace(/'/g, "''")}'`;
        });
      if (parts.length > 0 && parts[0].startsWith('[char]')) {
        parts.unshift("''");
      }
      return `(${parts.join(' + ')})`;
    }
    return `'${s.replace(/'/g, "''")}'`;
  }
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

export function isNpmGlobalArgs(args) {
  if (!Array.isArray(args)) return false;
  for (const raw of args) {
    const tok = String(raw ?? '');
    if (tok === '--') break;
    if (tok === '-g' || tok === '--global' || /^--global=(?:true|1)$/i.test(tok)) {
      return true;
    }
  }
  return false;
}

export function isNpmCommandInvocation(cmd, args = []) {
  if (typeof cmd !== 'string') return false;
  const cleaned = cmd.trim().replace(/^["']|["']$/g, '');
  if (!cleaned) return false;
  const base = cleaned.split(/[\\/]/).pop()?.toLowerCase() || '';
  if (/^npm(?:\.(?:cmd|exe|bat|ps1))?$/.test(base)) return true;
  if (/^node(?:\.exe)?$/.test(base) && Array.isArray(args) && args.length > 0) {
    const first = String(args[0] ?? '').trim().replace(/^["']|["']$/g, '');
    const firstBase = first.split(/[\\/]/).pop()?.toLowerCase() || '';
    if (firstBase === 'npm-cli.js' || firstBase === 'npm.js') return true;
  }
  return false;
}

/** @param {string} dir */
function isSharedOsTempDir(dir) {
  /** @param {string} p */
  const canon = (p) => {
    let out = path.resolve(p);
    try {
      out = fs.realpathSync.native(out);
    } catch (err) {
      // A missing path compares by its resolved form; any other failure leaves the answer unknown.
      if (!isMissingPathError(err)) return null;
    }
    return IS_WIN ? out.toLowerCase() : out;
  };
  const a = canon(dir);
  const b = canon(os.tmpdir());
  // #557: when either side cannot be resolved, treat the directory as shared so no npm project is trusted there.
  return a === null || b === null || a === b;
}

/**
 * Resolve a local npm prefix directory from an `npm` command invocation's args or cwd.
 * Requires npm invocation provenance (returns `null` for non-npm wrapper commands)
 * and returns `null` for global (`-g`/`--global`) npm invocations since `npm install-scripts`
 * throws `EGLOBAL` on global installs.
 *
 * @param {string} cmd
 * @param {string[]} [args]
 * @param {string | null | undefined} [cwd]
 * @returns {string | null}
 */
export function resolveLocalNpmPrefixFromInvocation(cmd, args = [], cwd = null) {
  if (!isNpmCommandInvocation(cmd, args)) return null;
  if (isNpmGlobalArgs(args)) return null;
  // Resolve the caller's original working directory ONCE so a relative `--prefix <dir>` (or relative cwd)
  // always yields one absolute path that later approval/remediation steps can reuse from any cwd.
  const baseCwd =
    typeof cwd === 'string' && cwd.trim() && !UNSAFE_PREFIX_CONTROL_RE.test(cwd)
      ? path.resolve(cwd.trim())
      : null;
  const resolvePrefixValue = (val) => {
    if (!val || UNSAFE_PREFIX_CONTROL_RE.test(val)) return null;
    if (path.isAbsolute(val)) return val;
    const callerCwd = baseCwd || process.cwd();
    if (!callerCwd || UNSAFE_PREFIX_CONTROL_RE.test(callerCwd)) return null;
    return path.resolve(callerCwd, val);
  };
  if (Array.isArray(args)) {
    // npm uses the LAST `--prefix`. Several different (or unusable) prefixes make the target ambiguous, so
    // no local prefix is reported and no approval is written to a project npm would not use.
    /** @type {(string | null)[]} */
    const prefixes = [];
    for (let i = 0; i < args.length; i++) {
      const tok = String(args[i] ?? '');
      if (tok === '--') break;
      if (tok === '--prefix') {
        prefixes.push(i + 1 < args.length ? resolvePrefixValue(String(args[i + 1] ?? '').trim()) : null);
        i++;
      } else if (tok.startsWith('--prefix=')) {
        prefixes.push(resolvePrefixValue(tok.slice('--prefix='.length).trim()));
      }
    }
    if (prefixes.length > 0) {
      const effective = prefixes[prefixes.length - 1];
      return effective && prefixes.every((p) => p === effective) ? effective : null;
    }
  }
  // A cwd that is the shared OS temp dir is only a neutral exec location (the installer resolver's
  // fallback), never an npm project: do not read or approve a `package.json` that anyone could plant there.
  if (baseCwd && !isSharedOsTempDir(baseCwd)) {
    return baseCwd;
  }
  return null;
}

/**
 * Derive the canonical npm package name from a lockfile v2/v3 `packages` key
 * (e.g. `"node_modules/@scope/pkg"` -> `"@scope/pkg"`, `"node_modules/a/node_modules/b"` -> `"b"`).
 *
 * @param {string} relKey
 * @returns {string | null}
 */
export function deriveNpmPackageNameFromLockfilePath(relKey) {
  if (typeof relKey !== 'string' || !relKey) return null;
  const norm = relKey.replace(/\\/g, '/').replace(/\/+$/, '');
  const marker = 'node_modules/';
  const idx = norm.lastIndexOf(marker);
  if (idx < 0) return null;
  const suffix = norm.slice(idx + marker.length);
  if (!suffix || !isSafeNpmPackageName(suffix)) return null;
  return suffix;
}

/**
 * Evaluate npm 11.20+ `allowScripts` policy keys for `(pkgName, installedVersion)` with
 * wildcard (`pkg@*`), exact disjunction (`pkg@1.0.0 || 2.0.0`), and deny (`false`) precedence.
 *
 * @param {Record<string, any> | null | undefined} allowScripts
 * @param {string} pkgName
 * @param {string} installedVersion
 * @returns {'allowed' | 'denied' | 'unreviewed'}
 */
export function evaluateNpmAllowScriptsPolicy(allowScripts, pkgName, installedVersion) {
  let matchedAllow = false;
  let matchedDeny = false;
  const prefix = `${pkgName}@`;

  for (const [key, rawVal] of Object.entries(allowScripts || {})) {
    if (rawVal !== true && rawVal !== false) continue;
    let matches = false;
    if (key === pkgName) {
      matches = true;
    } else if (key.startsWith(prefix)) {
      const expr = key.slice(prefix.length).trim();
      const parts = expr.split('||').map((p) => p.trim()).filter(Boolean);
      for (const part of parts) {
        if (part === '*' || part === installedVersion) {
          matches = true;
          break;
        }
      }
    }
    if (!matches) continue;
    if (rawVal === false) matchedDeny = true;
    else if (rawVal === true) matchedAllow = true;
  }

  if (matchedDeny) return 'denied';
  if (matchedAllow) return 'allowed';
  return 'unreviewed';
}

export function hasPinnedAllowScriptsEntry(allowScripts, pkgName, installedVersion) {
  const prefix = `${pkgName}@`;
  for (const [key, rawVal] of Object.entries(allowScripts)) {
    if (rawVal !== true) continue;
    if (!key.startsWith(prefix)) continue;
    const expr = key.slice(prefix.length).trim();
    const parts = expr.split('||').map((p) => p.trim()).filter(Boolean);
    if (parts.includes(installedVersion)) return true;
  }
  return false;
}

export function extractApprovedPinnedVersions(allowScripts, pkgName) {
  const versions = new Set();
  const prefix = `${pkgName}@`;
  for (const [key, rawVal] of Object.entries(allowScripts || {})) {
    if (rawVal !== true) continue;
    if (!key.startsWith(prefix)) continue;
    const expr = key.slice(prefix.length).trim();
    const parts = expr.split('||').map((p) => p.trim()).filter(Boolean);
    for (const part of parts) {
      if (part !== '*' && SAFE_NPM_VERSION_RE.test(part)) {
        versions.add(part);
      }
    }
  }
  return [...versions];
}

/**
 * True when any path component strictly below `prefixDir` (down to and including `filePath`) is a symlink,
 * or when `filePath` is not lexically inside `prefixDir`. The prefix itself may be a symlink.
 */
function hasSymlinkBelowPrefix(filePath, prefixDir) {
  const absPrefix = path.resolve(prefixDir);
  const rel = path.relative(absPrefix, path.resolve(filePath));
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return true;
  let cur = absPrefix;
  for (const seg of rel.split(path.sep)) {
    cur = path.join(cur, seg);
    if (fs.lstatSync(cur).isSymbolicLink()) return true;
  }
  return false;
}

/**
 * Read a bounded JSON object from a regular file without following symlinks (`lstat` + `O_NOFOLLOW`).
 * With `prefixDir`, also rejects a symlinked parent directory below that prefix, so a manifest that
 * resolves outside the npm prefix is never trusted.
 *
 * @param {string} filePath
 * @param {number} [maxBytes]
 * @param {string} [prefixDir]
 */
export function readJsonRegularBounded(filePath, maxBytes = MAX_NPM_VERIFY_MANIFEST_BYTES, prefixDir) {
  let fd = null;
  try {
    if (prefixDir ? hasSymlinkBelowPrefix(filePath, prefixDir) : fs.lstatSync(filePath).isSymbolicLink()) {
      return { ok: false, reason: 'symlink' };
    }
    const flags =
      fs.constants.O_RDONLY |
      (typeof fs.constants.O_NONBLOCK === 'number' ? fs.constants.O_NONBLOCK : 0) |
      (typeof fs.constants.O_NOFOLLOW === 'number' ? fs.constants.O_NOFOLLOW : 0);
    // Read-only open: the mode is unused (no O_CREAT) and only states that nothing here may create a shared file
    fd = fs.openSync(filePath, flags, 0o600);
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.size > maxBytes) return { ok: false, reason: 'non-regular-or-oversized' };
    const buf = Buffer.allocUnsafe(st.size + 1);
    let total = 0;
    while (total < buf.length) {
      const n = fs.readSync(fd, buf, total, buf.length - total, null);
      if (n <= 0) break;
      total += n;
    }
    if (total > maxBytes) return { ok: false, reason: 'oversized' };
    const rawBuf = Buffer.from(buf.subarray(0, total));
    const parsed = JSON.parse(rawBuf.toString('utf8').replace(/^\uFEFF/, ''));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? { ok: true, json: parsed, rawBuf, mtimeMs: st.mtimeMs, mode: st.mode }
      : { ok: false, reason: 'invalid-json' };
  } catch (err) {
    return { ok: false, reason: err?.code === 'ENOENT' ? 'missing' : err?.code === 'ELOOP' ? 'symlink' : 'unreadable' };
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch { /* best-effort close; the read result is already decided */ }
    }
  }
}

function readTextRegularBounded(filePath, maxBytes = MAX_NPMRC_BYTES) {
  let fd = null;
  try {
    const flags = fs.constants.O_RDONLY | (typeof fs.constants.O_NONBLOCK === 'number' ? fs.constants.O_NONBLOCK : 0);
    fd = fs.openSync(filePath, flags);
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.size > maxBytes) return { ok: false, reason: 'non-regular-or-oversized' };
    const buf = Buffer.allocUnsafe(st.size + 1);
    let total = 0;
    while (total < buf.length) {
      const n = fs.readSync(fd, buf, total, buf.length - total, null);
      if (n <= 0) break;
      total += n;
    }
    if (total > maxBytes) return { ok: false, reason: 'oversized' };
    return { ok: true, text: buf.subarray(0, total).toString('utf8') };
  } catch (err) {
    return { ok: false, reason: err?.code === 'ENOENT' || err?.code === 'ENOTDIR' ? 'missing' : 'unreadable' };
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch { /* best-effort close; the read result is already decided */ }
    }
  }
}

function parseNpmrcAllowScriptsSetting(rawText) {
  if (typeof rawText !== 'string' || !rawText) return null;
  let lastVal = null;
  const arrayVals = [];
  for (const rawLine of rawText.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith(';')) continue;
    // Scalar (`allow-scripts=a,b`) and ini array (`allow-scripts[]=a`) forms, with optionally quoted keys
    const match = /^["']?allow-scripts["']?\s*(\[\])?\s*=\s*(.*)$/i.exec(trimmed);
    if (!match) continue;
    const val = match[2].trim().replace(/^["']|["']$/g, '').trim();
    if (match[1]) {
      if (val && val.toLowerCase() !== 'false') arrayVals.push(val);
    } else {
      lastVal = val;
    }
  }
  const scalar = lastVal && lastVal.toLowerCase() !== 'false' ? lastVal : null;
  const merged = [...(scalar ? [scalar] : []), ...arrayVals];
  return merged.length > 0 ? merged.join(',') : null;
}

function getEnvInsensitive(envObj, key) {
  if (!envObj || typeof envObj !== 'object') return undefined;
  if (envObj[key] !== undefined) return envObj[key];
  const lower = key.toLowerCase();
  for (const [k, v] of Object.entries(envObj)) {
    if (k.toLowerCase() === lower && v !== undefined) return v;
  }
  return undefined;
}

export function findExistingNpmrcAllowScripts(prefixDir, { env = process.env, homeDir = undefined } = {}) {
  const candidates = [];
  if (prefixDir) {
    candidates.push(path.join(prefixDir, '.npmrc'));
  }
  const explicitUserConfig = getEnvInsensitive(env, 'NPM_CONFIG_USERCONFIG');
  if (typeof explicitUserConfig === 'string' && explicitUserConfig.trim()) {
    candidates.push(explicitUserConfig.trim());
  } else {
    const effectiveHome =
      (typeof homeDir === 'string' && homeDir.trim()) ||
      String(getEnvInsensitive(env, 'HOME') || getEnvInsensitive(env, 'USERPROFILE') || os.homedir() || '').trim();
    if (effectiveHome) {
      candidates.push(path.join(effectiveHome, '.npmrc'));
    }
  }
  const explicitGlobalConfig = getEnvInsensitive(env, 'NPM_CONFIG_GLOBALCONFIG');
  if (typeof explicitGlobalConfig === 'string' && explicitGlobalConfig.trim()) {
    candidates.push(explicitGlobalConfig.trim());
  }

  const seen = new Set();
  for (const cand of candidates) {
    const abs = path.resolve(cand);
    const key = IS_WIN ? abs.toLowerCase() : abs;
    if (seen.has(key)) continue;
    seen.add(key);
    const res = readTextRegularBounded(abs, MAX_NPMRC_BYTES);
    if (!res.ok) {
      // Fail closed: an existing but unreadable/oversized/non-regular .npmrc may define allow-scripts
      if (res.reason !== 'missing') return { source: abs, value: null, unreadable: true, reason: res.reason };
      continue;
    }
    const val = parseNpmrcAllowScriptsSetting(res.text);
    if (val) {
      return { source: abs, value: val };
    }
  }

  const envAllow = getEnvInsensitive(env, 'NPM_CONFIG_ALLOW_SCRIPTS');
  if (typeof envAllow === 'string') {
    const cleaned = envAllow.trim();
    if (cleaned && cleaned.toLowerCase() !== 'false') {
      return { source: 'NPM_CONFIG_ALLOW_SCRIPTS', value: cleaned };
    }
  }
  return null;
}

function isSafeLockfileNodeModulesRelPath(relKey) {
  if (typeof relKey !== 'string' || !relKey.startsWith('node_modules/')) return false;
  if (relKey.includes('\\') || UNSAFE_PREFIX_CONTROL_RE.test(relKey)) return false;
  const parts = relKey.split('/');
  return parts.length >= 2 && parts.every((seg) => seg.length > 0 && seg !== '.' && seg !== '..');
}

/**
 * Verify that a lockfile `resolved` URL is a pinnable HTTP(S) registry tarball URL
 * whose full package path matches `/[@scope/]<pkg>/-/<pkg>-<expectedVersion>.tgz`.
 *
 * @param {unknown} resolved
 * @param {string} pkgName
 * @param {string} expectedVersion
 * @returns {boolean}
 */
export function isPinnableNpmTarballUrl(resolved, pkgName, expectedVersion) {
  if (typeof resolved !== 'string' || !pkgName || !expectedVersion) return false;
  const trimmed = resolved.trim();
  if (!trimmed) return false;
  let parsedUrl;
  try {
    parsedUrl = new URL(trimmed);
  } catch {
    return false;
  }
  if (parsedUrl.protocol !== 'https:' && parsedUrl.protocol !== 'http:') return false;
  let pathname;
  try {
    pathname = decodeURIComponent(parsedUrl.pathname);
  } catch {
    return false;
  }
  const slashIdx = pkgName.indexOf('/');
  const scope = slashIdx > 0 ? pkgName.slice(0, slashIdx) : null;
  const unscopedBase = slashIdx > 0 ? pkgName.slice(slashIdx + 1) : pkgName;
  if (!unscopedBase || (scope && !scope.startsWith('@'))) return false;
  // Verify the full registry package path (`[@scope/]pkg/-/pkg-<version>.tgz`), not only the tarball
  // basename, so `@alpha/widgets` can never be satisfied by an `@beta/widgets` (or unscoped) tarball.
  const segs = pathname.split('/').filter(Boolean);
  const n = segs.length;
  if (n < 3) return false;
  if (segs[n - 1] !== `${unscopedBase}-${expectedVersion}.tgz` || segs[n - 2] !== '-' || segs[n - 3] !== unscopedBase) {
    return false;
  }
  const ownerSeg = n >= 4 ? segs[n - 4] : '';
  return scope ? ownerSeg === scope : !ownerSeg.startsWith('@');
}

export function readPrefixLockfileBounded(prefixDir) {
  return readPrefixLockfileWithHidden(
    prefixDir,
    (lockPath, maxBytes) => readJsonRegularBounded(lockPath, maxBytes, prefixDir),
    MAX_NPM_LOCKFILE_BYTES
  );
}

function findInstalledNpmSpecInPrefix(prefixDir, pkgName, expectedVersion) {
  const topPkgPath = path.join(prefixDir, 'node_modules', ...pkgName.split('/'), 'package.json');
  const seenVersions = new Set();
  let foundAnyManifest = false;

  const checkManifest = (pkgPath) => {
    const res = readJsonRegularBounded(pkgPath, undefined, prefixDir);
    if (!res.ok) return false;
    const manifestName = typeof res.json?.name === 'string' ? res.json.name.trim() : '';
    if (manifestName && manifestName !== pkgName) return false;
    foundAnyManifest = true;
    const ver = typeof res.json?.version === 'string' ? res.json.version.trim() : '';
    if (ver) seenVersions.add(ver);
    return ver === expectedVersion;
  };

  if (checkManifest(topPkgPath)) {
    return { matched: true, foundAnyManifest: true, seenVersions: [...seenVersions] };
  }

  // Bounded BFS over nested node_modules for transitive dependencies
  const rootNm = path.join(prefixDir, 'node_modules');
  const queue = [{ dir: rootNm, depth: 0 }];
  let visitedDirs = 0;
  while (queue.length > 0 && visitedDirs < MAX_NPM_VERIFY_DIRS) {
    const { dir, depth } = queue.shift();
    if (depth > MAX_NPM_VERIFY_DEPTH) continue;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    visitedDirs++;
    for (const e of entries) {
      if (!e.isDirectory() || e.name === '.bin' || e.name.startsWith('.')) continue;
      if (e.name.startsWith('@')) {
        queue.push({ dir: path.join(dir, e.name), depth: depth + 1 });
        continue;
      }
      const nestedNm = path.join(dir, e.name, 'node_modules');
      const cand = path.join(nestedNm, ...pkgName.split('/'), 'package.json');
      if (checkManifest(cand)) {
        return { matched: true, foundAnyManifest: true, seenVersions: [...seenVersions] };
      }
      if (depth + 1 < MAX_NPM_VERIFY_DEPTH && fs.existsSync(nestedNm)) {
        queue.push({ dir: nestedNm, depth: depth + 1 });
      }
    }
  }

  return { matched: false, foundAnyManifest, seenVersions: [...seenVersions] };
}

export function inspectInstalledAndLockfileSpec(prefixDir, lockfile, pkgName, expectedVersion) {
  const lockfileVersions = new Set();
  let foundUnpinnable = false;
  let hiddenConflictReason = null;
  let matchedPinnableRelPath = null;

  if (lockfile?.ok && lockfile.packages) {
    for (const [relKey, entry] of Object.entries(lockfile.packages)) {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
      if (entry.inBundle === true) continue;
      if (!isSafeLockfileNodeModulesRelPath(relKey)) continue;
      const canonicalName =
        typeof entry.name === 'string' && entry.name.trim()
          ? entry.name.trim()
          : deriveNpmPackageNameFromLockfilePath(relKey);
      if (canonicalName !== pkgName) continue;
      const entryVer = typeof entry.version === 'string' ? entry.version.trim() : '';
      if (entryVer) lockfileVersions.add(entryVer);
      if (entryVer !== expectedVersion) continue;

      // Every matching copy in the lockfile MUST be pinnable (never return early on first match)
      if (entry.link === true || !isPinnableNpmTarballUrl(entry.resolved, pkgName, expectedVersion)) {
        foundUnpinnable = true;
        continue;
      }

      const manifestPath = path.join(prefixDir, ...relKey.split('/'), 'package.json');
      const manifestRes = readJsonRegularBounded(manifestPath, undefined, prefixDir);
      if (!manifestRes.ok) continue;
      const installedName = typeof manifestRes.json?.name === 'string' ? manifestRes.json.name.trim() : '';
      const installedVer = typeof manifestRes.json?.version === 'string' ? manifestRes.json.version.trim() : '';
      if (installedName !== pkgName || installedVer !== expectedVersion) continue;

      const hiddenCheck = checkHiddenLockfileAgreement(
        lockfile,
        relKey,
        pkgName,
        expectedVersion,
        isPinnableNpmTarballUrl,
        deriveNpmPackageNameFromLockfilePath
      );
      if (!hiddenCheck.ok) {
        hiddenConflictReason = hiddenCheck.reason;
        continue;
      }

      if (!matchedPinnableRelPath) {
        matchedPinnableRelPath = relKey;
      }
    }
  }

  if (foundUnpinnable) {
    return { ok: false, status: 'unpinnable', seenVersions: [expectedVersion] };
  }
  if (hiddenConflictReason) {
    return { ok: false, status: hiddenConflictReason, seenVersions: [expectedVersion] };
  }
  if (matchedPinnableRelPath) {
    return { ok: true, status: 'pinnable', relPath: matchedPinnableRelPath };
  }

  const diskFound = findInstalledNpmSpecInPrefix(prefixDir, pkgName, expectedVersion);
  if (diskFound.matched) {
    return {
      ok: false,
      status: lockfile?.ok ? 'missing-lockfile-entry' : 'missing-lockfile',
      seenVersions: diskFound.seenVersions,
    };
  }
  if (diskFound.foundAnyManifest || lockfileVersions.size > 0) {
    const merged = [...new Set([...diskFound.seenVersions, ...lockfileVersions])];
    return { ok: false, status: 'version-drift', seenVersions: merged };
  }
  return { ok: false, status: 'missing-package', seenVersions: [] };
}

/**
 * Build structured, safe remediation commands for npm 11.20+ `allowScripts` notices.
 * - For local prefix installs: emits version-pinned `npm --prefix <literal-quoted> install-scripts approve <pkg@ver>`
 *   (advisory policy review — never automatically adds `npm rebuild` unless `includeRebuild: true`).
 * - For global (`-g`) installs: never emits local `npm install-scripts approve`; emits global `npm config set allow-scripts` guidance.
 *
 * @param {Array<{ spec?: string, pkgName?: string, version?: string }>} blockedInstallScripts
 * @param {string | null | undefined} [prefixDir]
 * @param {{ isGlobal?: boolean, includeRebuild?: boolean, platform?: string, rootPkg?: any, lockfile?: any }} [opts]
 */
export function buildNpmAllowScriptsRemediation(blockedInstallScripts, prefixDir = null, opts = {}) {
  const pkgNames = [];
  const specs = [];
  const seenNames = new Set();
  const seenSpecs = new Set();
  for (const entry of Array.isArray(blockedInstallScripts) ? blockedInstallScripts : []) {
    const name = entry?.pkgName;
    if (!isSafeNpmPackageName(name)) continue;
    if (!seenNames.has(name)) {
      seenNames.add(name);
      pkgNames.push(name);
    }
    const rawVer = typeof entry?.version === 'string' && SAFE_NPM_VERSION_RE.test(entry.version.trim())
      ? entry.version.trim()
      : null;
    const rawSpec = typeof entry?.spec === 'string' && isSafeNpmPackageSpec(entry.spec)
      ? entry.spec.trim()
      : rawVer
        ? `${name}@${rawVer}`
        : name;
    if (!seenSpecs.has(rawSpec)) {
      seenSpecs.add(rawSpec);
      specs.push(rawSpec);
    }
  }
  if (pkgNames.length === 0) return null;

  const isGlobal = Boolean(opts?.isGlobal);
  const includeRebuild = Boolean(opts?.includeRebuild);
  const platform = typeof opts?.platform === 'string' && opts.platform ? opts.platform : process.platform;
  const safePrefix =
    !isGlobal && typeof prefixDir === 'string' && prefixDir.trim() && !UNSAFE_PREFIX_CONTROL_RE.test(prefixDir)
      ? prefixDir.trim()
      : null;

  const baseTargets = specs.length > 0 ? specs : pkgNames;
  const approveTargets = [...baseTargets];
  let hasUnpinnableLiveSibling = false;
  let withheldReason = null;
  let cachedLockfile = opts?.lockfile;
  const getLockfile = () => {
    if (cachedLockfile === undefined) cachedLockfile = readPrefixLockfileBounded(safePrefix);
    return cachedLockfile;
  };

  // Withhold direct approve commands when a REQUESTED spec cannot be version-pinned: npm would refuse
  // the pin or record an unpinned approval, so a copyable command would be misleading.
  if (safePrefix) {
    const unpinnable = [];
    for (const target of baseTargets) {
      const parsed = parseNpmPackageSpecParts(target);
      if (!parsed.version) continue;
      const reqCheck = inspectInstalledAndLockfileSpec(safePrefix, getLockfile(), parsed.pkgName, parsed.version);
      if (!reqCheck.ok && isUnpinnableSpecStatus(reqCheck.status)) {
        unpinnable.push({ spec: parsed.spec, status: reqCheck.status });
      }
    }
    if (unpinnable.length > 0) {
      withheldReason = formatLockfileWithheldReason(unpinnable, safePrefix);
    }
  }

  // Preserve verified live sibling version pins in copyable manual approval commands
  if (safePrefix && !withheldReason) {
    const pkgJson =
      opts?.rootPkg && typeof opts.rootPkg === 'object' && !Array.isArray(opts.rootPkg)
        ? opts.rootPkg
        : readJsonRegularBounded(path.join(safePrefix, 'package.json'), undefined, safePrefix).json || null;
    const existingAllowScripts =
      pkgJson?.allowScripts &&
      typeof pkgJson.allowScripts === 'object' &&
      !Array.isArray(pkgJson.allowScripts)
        ? pkgJson.allowScripts
        : null;
    if (existingAllowScripts && Object.keys(existingAllowScripts).length > 0) {
      const targetSet = new Set(approveTargets);
      const lockfile = getLockfile();
      for (const name of pkgNames) {
        for (const existingVer of extractApprovedPinnedVersions(existingAllowScripts, name)) {
          const siblingSpec = `${name}@${existingVer}`;
          if (targetSet.has(siblingSpec)) continue;
          const sibCheck = inspectInstalledAndLockfileSpec(safePrefix, lockfile, name, existingVer);
          if (sibCheck.ok) {
            targetSet.add(siblingSpec);
            approveTargets.push(siblingSpec);
          } else if (isUnpinnableSpecStatus(sibCheck.status)) {
            hasUnpinnableLiveSibling = true;
          }
        }
      }
    }
  }

  const joinedTargets = approveTargets.join(' ');
  const joinedRebuildTargets = baseTargets.join(' ');
  const allowScriptsCsv = baseTargets.join(',');
  const commands = withheldReason
    ? []
    : safePrefix
    ? hasUnpinnableLiveSibling
      ? [
          `hm doctor --fix npm-allow-scripts  # inspect existing live sibling pins in ${quotePrefixForDisplay(path.join(safePrefix, 'package.json'), platform)} before approving`,
        ]
      : [
          `npm --prefix ${quotePrefixForDisplay(safePrefix, platform)} install-scripts approve --allow-scripts-pin=true ${joinedTargets}`,
          ...(includeRebuild
            ? [`npm --prefix ${quotePrefixForDisplay(safePrefix, platform)} rebuild ${joinedRebuildTargets}`]
            : []),
        ]
    : isGlobal
      ? [
          `npm config get allow-scripts --location=user  # inspect existing user approvals before merging ${allowScriptsCsv}`,
          `npm install -g ${quotePrefixForDisplay(`--allow-scripts=${allowScriptsCsv}`, platform)} <package>  # one-install override without clobbering user config`,
        ]
      : [];

  return {
    prefixDir: safePrefix,
    isGlobal,
    canRunInPrefix: Boolean(safePrefix) && !withheldReason,
    ...(withheldReason ? { withheldReason } : {}),
    pkgNames,
    specs: baseTargets,
    approveArgs: ['install-scripts', 'approve', '--allow-scripts-pin=true', ...approveTargets],
    rebuildArgs: ['rebuild', ...baseTargets],
    includeRebuild,
    commands,
  };
}
