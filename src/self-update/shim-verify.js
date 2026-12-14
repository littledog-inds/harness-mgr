import fs from 'node:fs';
import path from 'node:path';
import {
  CONTROL_CHAR_RE,
  HM_NPM_PACKAGE,
  HM_PACKAGE_NAMES,
  HM_POSIX_WRAPPER_MARKERS,
  MAX_SHIM_INSPECT_BYTES,
  readBoundedRegularTextNoFollow,
} from './constants.js';
import { looksLikeWindowsPath, windowsPathReachesForeignUnc } from './unc-guard.js';

/**
 * Check that `entryPath` physically resolves to `<pkgRoot>/bin/hm.js` of a package whose `package.json`
 * declares `name: "harness-mgr"` and `bin.hm` -> `bin/hm.js`. Path substrings are never trusted.
 */
export function isHmPackageEntry(entryPath, fsOps = fs, homePath = null) {
  if (typeof entryPath !== 'string' || !entryPath || CONTROL_CHAR_RE.test(entryPath)) return false;
  // A path read from a launcher file is untrusted: never look up one that leads to a foreign UNC share.
  if (looksLikeWindowsPath(entryPath) && windowsPathReachesForeignUnc(entryPath, homePath, fsOps)) return false;
  if (!path.isAbsolute(entryPath)) return false;
  let real = null;
  try {
    real = fsOps.realpathSync(entryPath);
    if (!fsOps.statSync(real).isFile()) return false;
  } catch {
    return false;
  }
  if (!/(?:^|\/)bin\/hm\.js$/.test(String(real).replace(/\\/g, '/'))) return false;
  const pkgRoot = path.resolve(path.dirname(real), '..');
  const raw = readBoundedRegularTextNoFollow(path.join(pkgRoot, 'package.json'), 65536, fsOps);
  if (!raw) return false;
  try {
    const parsed = JSON.parse(raw);
    if (parsed?.name !== HM_NPM_PACKAGE) return false;
    const binHm = parsed?.bin && typeof parsed.bin === 'object' ? parsed.bin.hm : null;
    return typeof binHm === 'string' && binHm.replace(/^\.\//, '') === 'bin/hm.js';
  } catch {
    return false;
  }
}

export function isVerifiedPosixHmWrapper(rawText, fsOps = fs) {
  if (typeof rawText !== 'string' || !rawText) return false;
  const allLines = rawText.replace(/^\uFEFF/, '').split(/\r?\n/);
  if (allLines.length > 16) return false;
  const lines = allLines.map((l) => l.trim()).filter(Boolean);
  if (lines.length < 2 || lines.length > 8) return false;
  if (!/^#!\s*(?:\/usr\/bin\/env\s+(?:sh|bash)|\/bin\/(?:sh|bash))$/.test(lines[0])) {
    return false;
  }

  let hasMarker = false;
  let execCount = 0;
  let execPath = null;
  const singleQuotedExecRe = /^exec\s+node\s+'((?:[^']|'\\'')+\/bin\/hm\.js)'\s+"\$@"$/;
  const doubleOrBareExecRe =
    /^exec\s+node\s+(?:"([^";|&`$]+\/bin\/hm\.js)"|([^\s"'`;|&$]+\/bin\/hm\.js))\s+"\$@"$/;

  for (let i = 1; i < lines.length; i++) {
    const line = lines[i];
    if (HM_POSIX_WRAPPER_MARKERS.has(line)) {
      hasMarker = true;
      continue;
    }
    if (line.startsWith('#')) {
      continue;
    }
    if (/^set\s+-[euo]+(?:\s+pipefail)?$/.test(line)) {
      continue;
    }
    const mSingle = execCount === 0 ? singleQuotedExecRe.exec(line) : null;
    if (mSingle) {
      execCount++;
      execPath = mSingle[1].replace(/'\\''/g, "'");
      continue;
    }
    if (execCount === 0) {
      const m = doubleOrBareExecRe.exec(line);
      if (m) {
        const argPath = m[1] || m[2] || '';
        if (!/[;|&`$]|\$\(/.test(argPath)) {
          execCount++;
          execPath = argPath;
          continue;
        }
      }
    }
    return false;
  }

  if (execCount !== 1) return false;
  // Unmarked wrappers are trusted only when the exec target is a real harness-mgr package entry on disk.
  return hasMarker || isHmPackageEntry(execPath, fsOps);
}

// Body of the installer-generated `hm-shim.mjs` (`$mjsShimContent` in scripts/install.ps1), trimmed, without the marker.
const STANDALONE_MJS_HM_SHIM_BODY = Object.freeze([
  "import { readFileSync } from 'node:fs';",
  "import { pathToFileURL } from 'node:url';",
  "const configPath = new URL('./hm-shim.json', import.meta.url);",
  "const config = JSON.parse(readFileSync(configPath, 'utf8'));",
  "if (!config || typeof config.entry !== 'string' || !config.entry) {",
  "console.error('hm-shim: missing entry path in hm-shim.json');",
  'process.exit(1);',
  '}',
  'await import(pathToFileURL(config.entry).href);',
]);

/** True when `filePath` is a regular file holding exactly the installer's `hm-shim.mjs` (marker line optional). */
function isOwnedHmShimMjsFile(filePath, fsOps = fs) {
  const raw = readBoundedRegularTextNoFollow(filePath, MAX_SHIM_INSPECT_BYTES, fsOps);
  if (!raw) return false;
  const lines = raw
    .replace(/^\uFEFF/, '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  if (/^\/\/\s*harness-(?:mgr|manager)-shim$/.test(lines[0] || '')) lines.shift();
  return (
    lines.length === STANDALONE_MJS_HM_SHIM_BODY.length && lines.every((l, i) => l === STANDALONE_MJS_HM_SHIM_BODY[i])
  );
}

/** True when `filePath` is a regular file holding exactly the installer's PowerShell shim. */
function isOwnedHmShimPs1File(filePath, fsOps = fs) {
  const raw = readBoundedRegularTextNoFollow(filePath, MAX_SHIM_INSPECT_BYTES, fsOps);
  return Boolean(raw) && isVerifiedWindowsPs1HmShim(raw);
}

/**
 * Strict allowlist match of the standalone installer's `hm.cmd`. A file that carries the installer marker and
 * only known template lines is accepted. An unmarked file is accepted only when every target it invokes is
 * itself verified on disk: the sibling `hm-shim.mjs` / `hm-shim.ps1` in `shimDir`, or a real harness-mgr
 * package entry. A sibling's file name alone never proves ownership.
 *
 * @param {string} rawText
 * @param {{ shimDir?: string | null, fsOps?: typeof fs }} [opts]
 */
export function isVerifiedWindowsCmdHmShim(rawText, { shimDir = null, fsOps = fs } = {}) {
  if (typeof rawText !== 'string' || !rawText) return false;
  const clean = rawText.replace(/^\uFEFF/, '');
  const hasMarker = /^\s*::\s*harness-(?:mgr|manager)-shim\s*$/im.test(clean);
  const lines = clean
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.length < 2 || lines.length > 14) return false;
  if (lines[0].toLowerCase() !== '@echo off') return false;

  let hasInvocation = false;
  /** @type {Array<() => boolean>} */
  const ownershipChecks = [];
  const siblingCheck = (name, check) => () => typeof shimDir === 'string' && Boolean(shimDir) && check(path.join(shimDir, name), fsOps);
  for (const line of lines) {
    if (
      /^@echo off$/i.test(line) ||
      /^::\s*harness-(?:mgr|manager)-shim$/i.test(line) ||
      line.startsWith('::') ||
      /^setlocal(?:\s+DisableDelayedExpansion)?$/i.test(line) ||
      /^if\s+exist\s+"[^"]+"\s+goto\s+:hm_direct$/i.test(line) ||
      /^:hm_direct$/i.test(line) ||
      /^exit\s+\/b\s+%ERRORLEVEL%$/i.test(line)
    ) {
      continue;
    }
    if (/^(?:"(?:[^"]*[\\/])?node(?:\.exe)?"|node(?:\.exe)?)\s+"%~dp0hm-shim\.mjs"\s+%\*$/i.test(line)) {
      hasInvocation = true;
      ownershipChecks.push(siblingCheck('hm-shim.mjs', isOwnedHmShimMjsFile));
      continue;
    }
    const ps1Match =
      /^"%SystemRoot%\\System32\\WindowsPowerShell\\v1\.0\\powershell\.exe"\s+-NoProfile\s+-NonInteractive\s+-ExecutionPolicy\s+Bypass\s+-File\s+"%~dp0((?:hm-shim|hm)\.ps1)"\s+%\*$/i.exec(
        line
      );
    if (ps1Match) {
      hasInvocation = true;
      ownershipChecks.push(siblingCheck(ps1Match[1].toLowerCase(), isOwnedHmShimPs1File));
      continue;
    }
    const entryMatch =
      /^(?:"(?:[^"]*[\\/])?node(?:\.exe)?"|node(?:\.exe)?)\s+"([^"]*harness-(?:mgr|manager)(?:[\\/]app)?[\\/]bin[\\/]hm\.js)"\s+%\*$/i.exec(
        line
      );
    if (entryMatch) {
      hasInvocation = true;
      ownershipChecks.push(() => isHmPackageEntry(entryMatch[1], fsOps, shimDir));
      continue;
    }
    return false;
  }
  if (!hasInvocation) return false;
  // Unmarked shims are trusted only when every invoked target is verified on disk, never by file name alone.
  return hasMarker || ownershipChecks.every((check) => check());
}

// Ordered body of the installer-generated PowerShell shim (`$ps1ShimContent` in scripts/install.ps1): every
// non-empty line after the marker, trimmed. `<N>` stands for the minimum Node.js major version the installer
// interpolates. The body is identical in every release that shipped install.ps1 (v2.4.0 onwards).
const STANDALONE_PS1_HM_SHIM_BODY = Object.freeze([
  '$ErrorActionPreference = \'Stop\'',
  '$cfgPath = Join-Path $PSScriptRoot \'hm-shim.json\'',
  '$cfg = Get-Content -LiteralPath $cfgPath -Raw -Encoding UTF8 | ConvertFrom-Json',
  '$recordedNode = [string]$cfg.node',
  '$entryPath = [string]$cfg.entry',
  'if ([string]::IsNullOrWhiteSpace($entryPath) -or -not (Test-Path -LiteralPath $entryPath -PathType Leaf)) {',
  '[Console]::Error.WriteLine(\'hm-shim: invalid or missing entry path in hm-shim.json.\')',
  'exit 1',
  '}',
  'function Test-HmNodeCandidate {',
  'param([string]$CandidatePath)',
  'if ([string]::IsNullOrWhiteSpace($CandidatePath) -or -not (Test-Path -LiteralPath $CandidatePath -PathType Leaf)) {',
  'return $false',
  '}',
  '$prevEap = $ErrorActionPreference',
  'try {',
  '$ErrorActionPreference = \'Continue\'',
  '$global:LASTEXITCODE = 0',
  '$verOut = (& $CandidatePath --version 2>$null | Select-Object -First 1)',
  '$code = if (Test-Path Variable:LASTEXITCODE) { [int]$LASTEXITCODE } else { 0 }',
  'if ($code -ne 0 -or [string]::IsNullOrWhiteSpace([string]$verOut)) {',
  'return $false',
  '}',
  'if ([string]$verOut -match \'^v?(\\d+)\\.\') {',
  'return ([int]$Matches[1] -ge <N>)',
  '}',
  'return $false',
  '} catch {',
  'return $false',
  '} finally {',
  '$ErrorActionPreference = $prevEap',
  '}',
  '}',
  '$nodeExe = $null',
  'if (-not [string]::IsNullOrWhiteSpace($recordedNode) -and (Test-Path -LiteralPath $recordedNode -PathType Leaf)) {',
  '$nodeExe = $recordedNode',
  '} else {',
  '$cwdSet = New-Object \'System.Collections.Generic.HashSet[string]\' ([System.StringComparer]::OrdinalIgnoreCase)',
  'foreach ($cwdCandidate in @([Environment]::CurrentDirectory, (Get-Location).ProviderPath)) {',
  'if ([string]::IsNullOrWhiteSpace($cwdCandidate)) { continue }',
  'try {',
  '$cwdNorm = [System.IO.Path]::GetFullPath($cwdCandidate)',
  'if ($cwdNorm.Length -gt 3) { $cwdNorm = $cwdNorm.TrimEnd(\'\\\') }',
  '[void]$cwdSet.Add($cwdNorm)',
  '} catch { }',
  '}',
  '$searchDirs = New-Object \'System.Collections.Generic.List[string]\'',
  'if (-not [string]::IsNullOrWhiteSpace($env:Path)) {',
  'foreach ($seg in ($env:Path -split \';\')) {',
  'if (-not [string]::IsNullOrWhiteSpace($seg)) {',
  '$searchDirs.Add($seg.Trim().Trim(\'"\'))',
  '}',
  '}',
  '}',
  'foreach ($std in @(',
  '$(if ($env:ProgramFiles) { Join-Path $env:ProgramFiles \'nodejs\' }),',
  '$(if ($env:LOCALAPPDATA) { Join-Path $env:LOCALAPPDATA \'Programs\\nodejs\' })',
  ')) {',
  'if (-not [string]::IsNullOrWhiteSpace($std)) {',
  '$searchDirs.Add($std)',
  '}',
  '}',
  '$seen = New-Object \'System.Collections.Generic.HashSet[string]\' ([System.StringComparer]::OrdinalIgnoreCase)',
  'foreach ($rawDir in $searchDirs) {',
  'if ([string]::IsNullOrWhiteSpace($rawDir)) { continue }',
  '$expanded = [Environment]::ExpandEnvironmentVariables($rawDir).Trim()',
  'if ([string]::IsNullOrWhiteSpace($expanded)) { continue }',
  'if (-not [System.IO.Path]::IsPathRooted($expanded)) { continue }',
  'try {',
  '$fullDir = [System.IO.Path]::GetFullPath($expanded)',
  'if ($fullDir.Length -gt 3) { $fullDir = $fullDir.TrimEnd(\'\\\') }',
  '} catch {',
  'continue',
  '}',
  'if ($cwdSet.Contains($fullDir)) { continue }',
  'if (-not $seen.Add($fullDir)) { continue }',
  '$candidate = Join-Path $fullDir \'node.exe\'',
  'if (Test-HmNodeCandidate -CandidatePath $candidate) {',
  '$nodeExe = $candidate',
  'break',
  '}',
  '}',
  '}',
  'if ([string]::IsNullOrWhiteSpace($nodeExe)) {',
  '[Console]::Error.WriteLine(\'hm-shim: Node.js (>= <N>) was not found. Re-run the Harness Manager installer or install Node.js LTS.\')',
  'exit 1',
  '}',
  '$ErrorActionPreference = \'Continue\'',
  '& $nodeExe $entryPath @args',
  'exit $(if (Test-Path Variable:LASTEXITCODE) { [int]$LASTEXITCODE } else { 0 })',
]);
const STANDALONE_PS1_HM_SHIM_MARKER_RE = /^# harness-(?:mgr|manager)-shim$/;

/**
 * Exact ordered match of the standalone installer's PowerShell shim. The non-empty lines after the marker
 * must equal the shipped template line for line, in order, so a marked file with any added, removed,
 * repeated or reordered line (for example an extra `exit 1`) is refused.
 */
export function isVerifiedWindowsPs1HmShim(rawText) {
  if (typeof rawText !== 'string' || !rawText) return false;
  const lines = rawText
    .replace(/^\uFEFF/, '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.length !== STANDALONE_PS1_HM_SHIM_BODY.length + 1) return false;
  if (!STANDALONE_PS1_HM_SHIM_MARKER_RE.test(lines[0])) return false;
  for (let i = 0; i < STANDALONE_PS1_HM_SHIM_BODY.length; i++) {
    const line = lines[i + 1];
    const expected = STANDALONE_PS1_HM_SHIM_BODY[i];
    if (line === expected) continue;
    if (expected.includes('<N>') && line.replace(/(-ge |>= )\d{1,3}\)/, '$1<N>)') === expected) continue;
    return false;
  }
  return true;
}

const NPM_POSIX_HM_SHIM_ENTRY_SRC =
  '"(?:\\$basedir|\\$\\{basedir\\})\\/((?:\\.\\.\\/lib\\/)?node_modules\\/harness-(?:mgr|manager)\\/bin\\/hm\\.js)"\\s+"\\$@"$';
const NPM_POSIX_HM_SHIM_LOCAL_NODE_RE = new RegExp(
  `^(exec\\s+)?"(?:\\$basedir|\\$\\{basedir\\})\\/node"\\s+${NPM_POSIX_HM_SHIM_ENTRY_SRC}`
);
const NPM_POSIX_HM_SHIM_PATH_NODE_RE = new RegExp(`^(exec\\s+)?node\\s+${NPM_POSIX_HM_SHIM_ENTRY_SRC}`);
const NPM_POSIX_HM_SHIM_CYGPATH_GUARD_RE = /^if\s+command\s+-v\s+cygpath\s*>\s*\/dev\/null\s+2>&1;\s*then$/;

/**
 * Strict match of npm's generated POSIX shim (cmd-shim `sh` template), line by line in template order.
 * Returns the package entry path relative to the shim's directory (e.g. `../lib/node_modules/harness-mgr/bin/hm.js`),
 * or `null` when not an npm hm shim. A known line in the wrong place (for example `exit $ret` before the
 * invocation) is a mismatch: counting allowlisted lines would accept a shim that never starts hm.
 */
export function matchNpmPosixHmShim(rawText) {
  if (typeof rawText !== 'string' || !rawText) return null;
  const allLines = rawText.replace(/^\uFEFF/, '').split(/\r?\n/);
  if (allLines.length > 32) return null;
  const lines = allLines.map((l) => l.trim()).filter(Boolean);
  if (lines.length < 3 || lines.length > 24) return null;
  if (lines[0] !== '#!/bin/sh' && lines[0] !== '#!/usr/bin/env sh') return null;

  let i = 1;
  const take = (...accepted) => {
    if (i < lines.length && accepted.includes(lines[i])) {
      i++;
      return true;
    }
    return false;
  };

  if (!take('basedir=$(dirname "$(echo "$0" | sed -e \'s,\\\\,/,g\')")', 'basedir=`dirname "$0"`')) return null;

  // Optional cygpath block: the one-line legacy arm, or the multi-line arm with an optional `command -v` guard.
  if (take('case `uname` in', 'case "$(uname)" in')) {
    if (
      !take(
        '*CYGWIN*) basedir=`cygpath -w "$basedir"`;;',
        '*CYGWIN*|*MINGW*|*MSYS*) basedir=`cygpath -w "$basedir"`;;'
      )
    ) {
      if (!take('*CYGWIN*|*MINGW*|*MSYS*)', '*CYGWIN*)')) return null;
      const guarded = i < lines.length && NPM_POSIX_HM_SHIM_CYGPATH_GUARD_RE.test(lines[i]);
      if (guarded) i++;
      if (!take('basedir=`cygpath -w "$basedir"`', 'basedir="$(cygpath -w "$basedir")"')) return null;
      if (guarded && !take('fi')) return null;
      if (!take(';;')) return null;
    }
    if (!take('esac')) return null;
  }

  if (!take('if [ -x "$basedir/node" ]; then')) return null;
  const localNode = NPM_POSIX_HM_SHIM_LOCAL_NODE_RE.exec(lines[i] ?? '');
  if (!localNode) return null;
  i++;
  // Modern template: `exec` on both arms. Legacy template: no `exec`, `ret=$?` after each arm, final `exit $ret`.
  const usesExec = Boolean(localNode[1]);
  if (!usesExec && !take('ret=$?')) return null;
  if (!take('else')) return null;
  const pathNode = NPM_POSIX_HM_SHIM_PATH_NODE_RE.exec(lines[i] ?? '');
  if (!pathNode || Boolean(pathNode[1]) !== usesExec || pathNode[2] !== localNode[2]) return null;
  i++;
  if (!usesExec && !take('ret=$?')) return null;
  if (!take('fi')) return null;
  if (!usesExec && !take('exit $ret')) return null;
  return i === lines.length ? localNode[2] : null;
}

const NPM_PS1_HM_SHIM_ENTRY_SRC =
  '"\\$basedir\\/(node_modules\\/harness-(?:mgr|manager)\\/bin\\/hm\\.js)" \\$args$';
const NPM_PS1_HM_SHIM_LOCAL_NODE_RE = new RegExp(`^(\\$input \\| )?& "\\$basedir\\/node\\$exe"\\s+${NPM_PS1_HM_SHIM_ENTRY_SRC}`);
const NPM_PS1_HM_SHIM_PATH_NODE_RE = new RegExp(`^(\\$input \\| )?& "node\\$exe"\\s+${NPM_PS1_HM_SHIM_ENTRY_SRC}`);
const NPM_PS1_HM_SHIM_COMMENTS = new Set([
  '# Fix case when both the Windows and Linux builds of Node',
  '# are installed in the same directory',
  '# Support pipeline input',
]);

/**
 * Strict match of npm's generated PowerShell shim (cmd-shim `.ps1` template), line by line in template order.
 * Returns the package entry path relative to the shim's directory, or `null` when the text is not an
 * unmodified npm hm shim. A template line in the wrong place (for example `exit $ret` before the
 * invocations) is a mismatch.
 */
export function matchNpmPs1HmShim(rawText) {
  if (typeof rawText !== 'string' || !rawText) return null;
  const allLines = rawText.replace(/^\uFEFF/, '').split(/\r?\n/);
  if (allLines.length > 40) return null;
  const trimmed = allLines.map((l) => l.trim()).filter(Boolean);
  if (trimmed.length < 6 || trimmed.length > 30) return null;
  if (trimmed[0] !== '#!/usr/bin/env pwsh') return null;
  const lines = trimmed.filter((l) => !NPM_PS1_HM_SHIM_COMMENTS.has(l));

  let i = 1;
  let relTarget = null;
  const take = (expected) => {
    if (lines[i] === expected) {
      i++;
      return true;
    }
    return false;
  };
  const takeInvoke = (re, piped) => {
    const m = re.exec(lines[i] ?? '');
    if (!m || Boolean(m[1]) !== piped) return false;
    if (relTarget !== null && relTarget !== m[2]) return false;
    relTarget = m[2];
    i++;
    return true;
  };
  // One arm: the pipeline-aware block (current template) or the bare invocation (older template).
  const takeArm = (re) => {
    if (take('if ($MyInvocation.ExpectingInput) {')) {
      if (!takeInvoke(re, true) || !take('} else {') || !takeInvoke(re, false) || !take('}')) return false;
    } else if (!takeInvoke(re, false)) {
      return false;
    }
    return take('$ret=$LASTEXITCODE');
  };

  const ok =
    take('$basedir=Split-Path $MyInvocation.MyCommand.Definition -Parent') &&
    take('$exe=""') &&
    take('if ($PSVersionTable.PSVersion -lt "6.0" -or $IsWindows) {') &&
    take('$exe=".exe"') &&
    take('}') &&
    take('$ret=0') &&
    take('if (Test-Path "$basedir/node$exe") {') &&
    takeArm(NPM_PS1_HM_SHIM_LOCAL_NODE_RE) &&
    take('} else {') &&
    takeArm(NPM_PS1_HM_SHIM_PATH_NODE_RE) &&
    take('}') &&
    take('exit $ret');
  return ok && i === lines.length ? relTarget : null;
}

const HM_MANPAGE_TITLE_RE = /^\.TH HM 1 "harness-(?:mgr|manager) [0-9A-Za-z.+-]{1,64}" "harness-(?:mgr|manager)" "User Commands"$/;
const HM_MANPAGE_GENERATED_LINE = '.\\" Generated deterministically by scripts/generate-man.mjs — do not edit manually.';

// Accepts only the shipped generated header (scripts/generate-man.mjs): the exact `.TH` title on line 1 and
// the generated-by comment on line 2. A mention of harness-mgr elsewhere (e.g. SEE ALSO) proves nothing.
export function isVerifiedHmManPage(baseName, rawText) {
  if (baseName.toLowerCase() !== 'hm.1') return false;
  if (typeof rawText !== 'string' || !rawText) return false;
  const [titleLine, generatedLine] = rawText.replace(/^\uFEFF/, '').slice(0, 1024).split(/\r?\n/);
  return HM_MANPAGE_TITLE_RE.test(titleLine || '') && generatedLine === HM_MANPAGE_GENERATED_LINE;
}

export function verifyPackageRootIsHm(pkgRoot, fsOps = fs, homePath = pkgRoot) {
  const pkgPath = path.join(pkgRoot, 'package.json');
  if (looksLikeWindowsPath(pkgRoot) && windowsPathReachesForeignUnc(pkgPath, homePath, fsOps)) return false;
  const raw = readBoundedRegularTextNoFollow(pkgPath, 65536, fsOps);
  if (!raw) return false;
  try {
    const parsed = JSON.parse(raw);
    const name = typeof parsed?.name === 'string' ? parsed.name.trim() : '';
    return HM_PACKAGE_NAMES.has(name);
  } catch {
    return false;
  }
}
