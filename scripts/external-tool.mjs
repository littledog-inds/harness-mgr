import fs from 'node:fs';
import path from 'node:path';

const MAX_CMD_SHIM_BYTES = 16 * 1024;
const SHIM_REL_PATH_PATTERN = '([\\\\/]?[^"\\r\\n%<>|&^]+)';

const MODERN_NPM_CMD_SHIM_RE = new RegExp(
  '^' +
    '(?:@?ECHO\\s+off\\n)?' +
    '(?:@?GOTO\\s+start\\n:find_dp0\\nSET\\s+"?dp0=%~dp0"?\\nEXIT\\s+/b\\n:start\\n)?' +
    '(?:@?SETLOCAL\\n)?' +
    '(?:CALL\\s+:find_dp0\\n|SET\\s+"?dp0=%~dp0"?\\n)?' +
    'IF\\s+EXIST\\s+"%dp0%[\\\\/]node\\.exe"\\s*\\(\\n' +
    'SET\\s+"?_prog=%dp0%[\\\\/]node\\.exe"?\\n' +
    '\\)\\s*ELSE\\s*\\(\\n' +
    'SET\\s+"?_prog=node"?\\n' +
    '(?:@?SET\\s+"?PATHEXT=%PATHEXT:;\\.JS;=;%"?\\n)?' +
    '\\)\\n' +
    '(?:endLocal\\s*&\\s*goto\\s+#_undefined_#\\s+2>NUL\\s*\\|\\|\\s*title\\s+%COMSPEC%\\s*&\\s*)?' +
    '"%_prog%"\\s+"%(~dp0|dp0%)' +
    SHIM_REL_PATH_PATTERN +
    '"\\s+%\\*$',
  'i'
);

const CLASSIC_NPM_CMD_SHIM_RE = new RegExp(
  '^' +
    '(?:@?ECHO\\s+off\\n)?' +
    '@?IF\\s+EXIST\\s+"%~dp0[\\\\/]node\\.exe"\\s*\\(\\n' +
    '"%~dp0[\\\\/]node\\.exe"\\s+"%~dp0' +
    SHIM_REL_PATH_PATTERN +
    '"\\s+%\\*\\n' +
    '\\)\\s*ELSE\\s*\\(\\n' +
    '(?:@?SETLOCAL\\n)?' +
    '(?:@?SET\\s+"?PATHEXT=%PATHEXT:;\\.JS;=;%"?\\n)?' +
    'node(?:\\.exe)?\\s+"%~dp0' +
    SHIM_REL_PATH_PATTERN +
    '"\\s+%\\*\\n' +
    '\\)$',
  'i'
);

const DIRECT_NODE_CMD_SHIM_RE = new RegExp(
  '^(?:@?ECHO\\s+off\\n)?(?:@?SETLOCAL\\n)?(?:node(?:\\.exe)?|"%~dp0[\\\\/]node\\.exe")\\s+"%~dp0' +
    SHIM_REL_PATH_PATTERN +
    '"\\s+%\\*$',
  'i'
);

const DISALLOWED_SHIM_TARGET_EXT_RE = /\.(?:cmd|bat|exe|com|ps1)$/i;

/**
 * @param {string} targetPath
 * @param {string} dirPath
 * @param {string} [platform]
 * @returns {boolean}
 */
export function isInsideDir(targetPath, dirPath, platform = process.platform) {
  const pathMod = platform === 'win32' ? path.win32 : path;
  const normTarget = platform === 'win32' ? targetPath.toLowerCase() : targetPath;
  const normDir = platform === 'win32' ? dirPath.toLowerCase() : dirPath;
  const rel = pathMod.relative(normDir, normTarget);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${pathMod.sep}`) && !pathMod.isAbsolute(rel));
}

/**
 * @param {Record<string, string | undefined>} [env]
 * @param {string} [platform]
 * @returns {string}
 */
export function getPathEnvValue(env = process.env, platform = process.platform) {
  if (platform !== 'win32') {
    return env.PATH || '';
  }
  const key = Object.keys(env).find((k) => k.toLowerCase() === 'path');
  return key ? env[key] || '' : '';
}

/**
 * @param {string} toolName
 * @param {string} [platform]
 * @param {Record<string, string | undefined>} [env]
 * @returns {string[]}
 */
export function getToolCandidateNames(toolName, platform = process.platform, env = process.env) {
  if (platform === 'win32') {
    const allowedWinExts = new Set(['.exe', '.com']);
    const rawExt = env.PATHEXT || '.COM;.EXE';
    const exts = [];
    const seen = new Set();
    for (const part of rawExt.split(';')) {
      const trimmed = part.trim();
      if (!trimmed) continue;
      const ext = (trimmed.startsWith('.') ? trimmed : `.${trimmed}`).toLowerCase();
      if (allowedWinExts.has(ext) && !seen.has(ext)) {
        seen.add(ext);
        exts.push(ext);
      }
    }
    if (exts.length === 0) {
      exts.push('.exe', '.com');
    }
    const lowerTool = toolName.toLowerCase();
    if ([...allowedWinExts].some((ext) => lowerTool.endsWith(ext))) {
      return [toolName];
    }
    return exts.map((ext) => `${toolName}${ext}`);
  }

  if (toolName.toLowerCase().endsWith('.exe')) {
    return [toolName];
  }
  return [toolName, `${toolName}.exe`];
}

/**
 * @param {string} repoRoot
 * @param {string} [platform]
 * @returns {(targetPath: string) => boolean}
 */
function makeInsideRepoChecker(repoRoot, platform = process.platform) {
  const absRepoRoot = path.resolve(repoRoot);
  let realRepoRoot;
  try {
    realRepoRoot = fs.realpathSync.native(absRepoRoot);
  } catch {
    realRepoRoot = absRepoRoot;
  }
  return (targetPath) =>
    isInsideDir(targetPath, absRepoRoot, platform) || isInsideDir(targetPath, realRepoRoot, platform);
}

/**
 * @param {string} content
 * @returns {string | null}
 */
export function extractWindowsNpmNodeShimScript(content) {
  if (typeof content !== 'string') return null;
  const lines = content
    .replace(/^\uFEFF/, '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (lines.length === 0 || lines.length > 24) return null;
  const normalized = lines.join('\n');

  const modernMatch = normalized.match(MODERN_NPM_CMD_SHIM_RE);
  if (modernMatch) {
    const dp0Token = modernMatch[1].toLowerCase();
    if (dp0Token === 'dp0%' && !/^SET\s+"?dp0=%~dp0"?$/im.test(normalized)) {
      return null;
    }
    return modernMatch[2];
  }

  const classicMatch = normalized.match(CLASSIC_NPM_CMD_SHIM_RE);
  if (classicMatch) {
    if (classicMatch[1].toLowerCase() !== classicMatch[2].toLowerCase()) return null;
    return classicMatch[1];
  }

  const directMatch = normalized.match(DIRECT_NODE_CMD_SHIM_RE);
  if (directMatch) {
    return directMatch[1];
  }

  return null;
}

/**
 * @param {string} batchPath
 * @param {string} repoRoot
 * @param {{ platform?: string }} [options]
 * @returns {string | null}
 */
export function unwrapWindowsNpmCmdShim(batchPath, repoRoot, options = {}) {
  if (!batchPath || typeof batchPath !== 'string') return null;
  const platform = options.platform ?? process.platform;
  const isInsideRepo = makeInsideRepoChecker(repoRoot, platform);
  if (isInsideRepo(batchPath)) return null;

  let realBatchPath;
  try {
    realBatchPath = fs.realpathSync.native(batchPath);
  } catch {
    return null;
  }
  if (isInsideRepo(realBatchPath)) return null;

  let fd = null;
  let content;
  try {
    fd = fs.openSync(realBatchPath, 'r');
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size > MAX_CMD_SHIM_BYTES) {
      return null;
    }
    const chunks = [];
    let totalBytes = 0;
    const chunkSize = 4096;
    while (true) {
      const remaining = MAX_CMD_SHIM_BYTES + 1 - totalBytes;
      const buf = Buffer.allocUnsafe(Math.min(chunkSize, remaining));
      const bytesRead = fs.readSync(fd, buf, 0, buf.length, null);
      if (bytesRead === 0) break;
      chunks.push(bytesRead === buf.length ? buf : buf.subarray(0, bytesRead));
      totalBytes += bytesRead;
      if (totalBytes > MAX_CMD_SHIM_BYTES) {
        return null;
      }
    }
    content = Buffer.concat(chunks, totalBytes).toString('utf8');
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close error
      }
    }
  }

  const rawRel = extractWindowsNpmNodeShimScript(content);
  if (
    !rawRel ||
    !rawRel.trim() ||
    rawRel.includes('\0') ||
    /^[A-Za-z]:/.test(rawRel) ||
    /^[\\/]{2}/.test(rawRel) ||
    DISALLOWED_SHIM_TARGET_EXT_RE.test(rawRel.trim())
  ) {
    return null;
  }

  const pathMod = /^[A-Za-z]:[\\/]/.test(batchPath) || batchPath.includes('\\') ? path.win32 : path;
  const baseDir = pathMod.dirname(batchPath);
  const normalizedRel = rawRel.trim().replace(/^[\\/]+/, '').replace(/[\\/]+/g, pathMod.sep);
  if (!normalizedRel) return null;

  const scriptPath = pathMod.resolve(baseDir, normalizedRel);
  if (isInsideRepo(scriptPath)) return null;

  let realScriptPath;
  try {
    realScriptPath = fs.realpathSync.native(scriptPath);
  } catch {
    return null;
  }
  if (isInsideRepo(realScriptPath)) return null;

  try {
    const scriptStat = fs.statSync(realScriptPath);
    if (!scriptStat.isFile()) return null;
  } catch {
    return null;
  }

  return scriptPath;
}

/**
 * Safely resolve a native executable on PATH outside the repository root.
 * Relative PATH entries, repo-local directories, and symlinks that resolve into the
 * repository are skipped. The approved candidate path (not its realpath) is returned
 * so multicall symlinks keep their argv[0].
 *
 * @param {string} toolName
 * @param {string} repoRoot
 * @param {{ platform?: string, env?: Record<string, string | undefined> }} [options]
 * @returns {{ found: boolean, path: string | null }}
 */
export function resolveExternalTool(toolName, repoRoot, options = {}) {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const isInsideRepo = makeInsideRepoChecker(repoRoot, platform);

  const pathEnv = getPathEnvValue(env, platform);
  if (!pathEnv) return { found: false, path: null };

  const candidateNames = getToolCandidateNames(toolName, platform, env);
  for (const rawDir of pathEnv.split(path.delimiter)) {
    let dir = rawDir.trim();
    if (platform === 'win32' && dir.length >= 2 && dir.startsWith('"') && dir.endsWith('"')) {
      dir = dir.slice(1, -1).trim();
    }
    if (!dir || !path.isAbsolute(dir)) continue;

    const absDir = path.resolve(dir);
    if (isInsideRepo(absDir)) continue;
    try {
      if (isInsideRepo(fs.realpathSync.native(absDir))) continue;
    } catch {
      continue;
    }

    for (const name of candidateNames) {
      const candidate = path.join(absDir, name);
      if (isInsideRepo(candidate)) continue;
      try {
        const realCandidate = fs.realpathSync.native(candidate);
        if (isInsideRepo(realCandidate) || !fs.statSync(realCandidate).isFile()) continue;
        fs.accessSync(candidate, fs.constants.X_OK);
      } catch {
        continue;
      }
      return { found: true, path: candidate };
    }
  }

  return { found: false, path: null };
}

/**
 * Safely resolve an external Node/native CLI executable on PATH outside the repository root.
 *
 * @param {string} toolName
 * @param {string} repoRoot
 * @param {{ platform?: string, env?: Record<string, string | undefined>, execPath?: string }} [options]
 */
export function resolveExternalNodeTool(toolName, repoRoot, options = {}) {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const execPath = options.execPath ?? process.execPath;
  const isInsideRepo = makeInsideRepoChecker(repoRoot, platform);

  const pathEnv = getPathEnvValue(env, platform);
  if (!pathEnv) {
    return { found: false, command: null, prefixArgs: [], displayPath: null };
  }

  const nativeCandidates = getToolCandidateNames(toolName, platform, env);
  const candidateNames = platform === 'win32' ? [...nativeCandidates, `${toolName}.cmd`] : nativeCandidates;
  const dirs = pathEnv.split(path.delimiter);

  for (const rawDir of dirs) {
    let dir = rawDir.trim();
    if (!dir) continue;
    if (platform === 'win32' && dir.length >= 2 && dir.startsWith('"') && dir.endsWith('"')) {
      dir = dir.slice(1, -1).trim();
      if (!dir) continue;
    }
    if (!path.isAbsolute(dir)) continue;

    const absDir = path.resolve(dir);
    if (isInsideRepo(absDir)) continue;
    try {
      const realDir = fs.realpathSync.native(absDir);
      if (isInsideRepo(realDir)) continue;
    } catch {
      continue;
    }

    for (const name of candidateNames) {
      const candidate = path.join(absDir, name);
      if (isInsideRepo(candidate)) continue;

      if (platform === 'win32' && name.toLowerCase().endsWith('.cmd')) {
        const scriptPath = unwrapWindowsNpmCmdShim(candidate, repoRoot, { platform });
        if (scriptPath) {
          let nodeCmd = execPath;
          const colocatedNode = path.join(absDir, 'node.exe');
          if (!isInsideRepo(colocatedNode)) {
            try {
              const realColocated = fs.realpathSync.native(colocatedNode);
              if (
                !isInsideRepo(realColocated) &&
                realColocated.toLowerCase().endsWith('.exe') &&
                fs.statSync(realColocated).isFile()
              ) {
                nodeCmd = colocatedNode;
              }
            } catch {
              // Fall back to current Node executable when no colocated node.exe exists
            }
          }
          return {
            found: true,
            command: nodeCmd,
            prefixArgs: [scriptPath],
            displayPath: candidate,
            unwrappedScript: scriptPath,
          };
        }
        continue;
      }

      let realCandidate;
      try {
        realCandidate = fs.realpathSync.native(candidate);
      } catch {
        continue;
      }
      if (isInsideRepo(realCandidate)) continue;

      let stat;
      try {
        stat = fs.statSync(realCandidate);
      } catch {
        continue;
      }
      if (!stat.isFile()) continue;

      try {
        fs.accessSync(candidate, fs.constants.X_OK);
      } catch {
        continue;
      }

      return {
        found: true,
        command: candidate,
        prefixArgs: [],
        displayPath: candidate,
      };
    }
  }

  return { found: false, command: null, prefixArgs: [], displayPath: null };
}

/**
 * Strip relative and repo-local directories from PATH before spawning an external tool.
 *
 * @param {string} repoRoot
 * @param {Record<string, string | undefined>} [baseEnv]
 * @returns {Record<string, string | undefined>}
 */
export function buildExternalEnv(repoRoot, baseEnv = process.env) {
  const absRepoRoot = path.resolve(repoRoot);
  let realRepoRoot;
  try {
    realRepoRoot = fs.realpathSync.native(absRepoRoot);
  } catch {
    realRepoRoot = absRepoRoot;
  }

  const env = { ...baseEnv };
  const pathKey =
    process.platform === 'win32'
      ? Object.keys(env).find((k) => k.toLowerCase() === 'path')
      : 'PATH';
  if (!pathKey || !env[pathKey]) {
    return env;
  }

  const filtered = [];
  for (const rawDir of env[pathKey].split(path.delimiter)) {
    let dir = rawDir.trim();
    if (!dir) continue;
    if (process.platform === 'win32' && dir.length >= 2 && dir.startsWith('"') && dir.endsWith('"')) {
      dir = dir.slice(1, -1).trim();
      if (!dir) continue;
    }
    if (!path.isAbsolute(dir)) continue;
    const absDir = path.resolve(dir);
    if (isInsideDir(absDir, absRepoRoot) || isInsideDir(absDir, realRepoRoot)) continue;
    try {
      const realDir = fs.realpathSync.native(absDir);
      if (isInsideDir(realDir, absRepoRoot) || isInsideDir(realDir, realRepoRoot)) continue;
    } catch {
      // Ignore unreachable PATH entries
    }
    filtered.push(absDir);
  }

  env[pathKey] = filtered.join(path.delimiter);
  return env;
}
