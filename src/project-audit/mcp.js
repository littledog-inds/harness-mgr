// Repository-local MCP server discovery, config syntax/secret auditing, and repo-confined MCP validation.

import path from 'node:path';
import { normalizeFsPath } from '../platform.js';
import { isExecutableFile, isPathInsideDir, realpathSafe } from '../fs-safe.js';
import { isRemoteOrWslUncPath, resolveLocalPathSafe } from '../ecosystem/shared.js';
import {
  MAX_GIT_WALK_HOPS,
  MAX_PROJECT_FILE_BYTES,
  hashKeyToken,
  readRepoFileSafe,
} from './shared.js';
import {
  extractRepoJsonMcpServers,
  parseCodexTomlMcpEntries,
  validateProjectJson,
  validateProjectToml,
} from './syntax.js';
import { scanTextForHardcodedSecrets } from './secrets.js';
import { isDisabledMcpjsonServer, readDisabledMcpjsonServers } from './claude-settings.js';

const SCRIPT_RUNNERS = new Set([
  'node',
  'node.exe',
  'python',
  'python.exe',
  'python3',
  'python3.exe',
  'bash',
  'bash.exe',
  'sh',
  'deno',
  'deno.exe',
  'bun',
  'bun.exe',
  'tsx',
  'ruby',
  'perl',
]);

const SCRIPT_EXT_RE = /\.(?:js|mjs|cjs|ts|mts|cts|py|sh|bash|rb|pl|ps1|cmd|bat)$/i;

export const REPO_MCP_CONFIG_TARGETS = Object.freeze([
  Object.freeze({ relPath: '.mcp.json', harness: 'claude', format: 'json', isMcp: true }),
  Object.freeze({ relPath: '.cursor/mcp.json', harness: 'cursor', format: 'json', isMcp: true }),
  Object.freeze({ relPath: '.codex/config.toml', harness: 'codex', format: 'toml', isMcp: true }),
  Object.freeze({ relPath: '.claude/settings.json', harness: 'claude', format: 'json', isMcp: false }),
  Object.freeze({ relPath: '.claude/settings.local.json', harness: 'claude', format: 'json', isMcp: false }),
  Object.freeze({ relPath: '.gemini/settings.json', harness: 'gemini', format: 'json', isMcp: true }),
  Object.freeze({ relPath: 'opencode.jsonc', harness: 'opencode', format: 'jsonc', isMcp: true }),
  Object.freeze({ relPath: 'opencode.json', harness: 'opencode', format: 'jsonc', isMcp: true }),
  Object.freeze({ relPath: '.opencode/opencode.jsonc', harness: 'opencode', format: 'jsonc', isMcp: true }),
  Object.freeze({ relPath: '.opencode/opencode.json', harness: 'opencode', format: 'jsonc', isMcp: true }),
]);

/**
 * Check if a command/script path looks like an explicit filesystem path (relative `./`, `../`, `dir/file.js`, or absolute).
 *
 * @param {string} token
 * @returns {boolean}
 */
function isExplicitFilePathToken(token) {
  if (typeof token !== 'string' || !token.trim()) return false;
  const t = token.trim();
  if (t.startsWith('-') || /^[a-z][a-z0-9+.-]*:\/\//i.test(t) || t.startsWith('@')) return false;
  if (isRemoteOrWslUncPath(t)) return true;
  if (t.startsWith('./') || t.startsWith('../') || t.startsWith('.\\') || t.startsWith('..\\')) return true;
  if (path.isAbsolute(t) || /^[A-Za-z]:[\\/]/.test(t)) return true;
  if ((t.includes('/') || t.includes('\\')) && SCRIPT_EXT_RE.test(t)) return true;
  return false;
}

/**
 * Collect enabled/disabled repository-local MCP server definitions strictly inside `targetDir`
 * (and optional `containmentRoots`). Shared between `hm doctor --project` and full `hm doctor`.
 *
 * @param {string} targetDir
 * @param {{ containmentRoots?: string[] | null }} [opts]
 * @returns {Array<{ name: string, harnessId: string, scope: 'project', projectPath: string, configPath: string, enabled: boolean }>}
 */
export function collectRepoMcpServers(targetDir, { containmentRoots = null } = {}) {
  if (typeof targetDir !== 'string' || !targetDir.trim() || isRemoteOrWslUncPath(targetDir)) {
    return [];
  }
  const absDir = path.resolve(targetDir);
  const realDir = realpathSafe(absDir) || absDir;
  const roots =
    Array.isArray(containmentRoots) && containmentRoots.length > 0
      ? containmentRoots
      : [absDir, ...(normalizeFsPath(realDir) !== normalizeFsPath(absDir) ? [realDir] : [])];

  /** @type {Array<{ name: string, harnessId: string, scope: 'project', projectPath: string, configPath: string, enabled: boolean }>} */
  const collected = [];
  const disabledMcpjson = readDisabledMcpjsonServers(absDir, roots);
  for (const cfg of REPO_MCP_CONFIG_TARGETS) {
    if (!cfg.isMcp) continue;
    const absPath = path.join(absDir, cfg.relPath);
    const readRes = readRepoFileSafe(absPath, roots, MAX_PROJECT_FILE_BYTES);
    if (readRes.status !== 'ok') continue;
    let servers = [];
    if (cfg.format === 'toml') {
      const val = validateProjectToml(readRes.text);
      if (val.valid) servers = parseCodexTomlMcpEntries(readRes.text);
    } else {
      const val = validateProjectJson(readRes.text, cfg.format === 'jsonc');
      if (val.valid) servers = extractRepoJsonMcpServers(val.parsed, cfg.harness);
    }
    for (const srv of servers) {
      collected.push({
        name: srv.name,
        harnessId: cfg.harness,
        scope: 'project',
        projectPath: absDir,
        configPath: absPath,
        enabled: Boolean(srv.enabled) && !isDisabledMcpjsonServer(cfg, srv.name, disabledMcpjson),
      });
    }
  }
  return collected;
}

/**
 * Collect repository MCP servers from every directory on the bounded active chain: `cwd`, each ancestor up to
 * `topDir` (the Git root, else the manifest's project root), and `projectRoot`. The walk never leaves `topDir`;
 * when `cwd` is not under `topDir`, only `cwd` and `projectRoot` are read. Shared by project and full Doctor.
 *
 * @param {string} cwd
 * @param {{ topDir?: string | null, projectRoot?: string | null, containmentRoots?: string[] | null, skipCwd?: boolean }} [opts]
 * @returns {ReturnType<typeof collectRepoMcpServers>}
 */
export function collectRepoMcpServersInChain(cwd, { topDir = null, projectRoot = null, containmentRoots = null, skipCwd = false } = {}) {
  if (typeof cwd !== 'string' || !cwd.trim() || isRemoteOrWslUncPath(cwd)) return [];
  const absCwd = path.resolve(cwd);
  /** @type {string[]} */
  const dirs = [absCwd];
  const absTop = typeof topDir === 'string' && topDir.trim() && !isRemoteOrWslUncPath(topDir) ? path.resolve(topDir) : null;
  if (absTop && isPathInsideDir(absCwd, absTop)) {
    const normTop = normalizeFsPath(absTop);
    let cur = absCwd;
    for (let hop = 0; hop < MAX_GIT_WALK_HOPS && normalizeFsPath(cur) !== normTop; hop++) {
      const parent = path.dirname(cur);
      if (parent === cur) break;
      cur = parent;
      dirs.push(cur);
    }
  }
  if (typeof projectRoot === 'string' && projectRoot.trim()) dirs.push(path.resolve(projectRoot));

  /** @type {ReturnType<typeof collectRepoMcpServers>} */
  const collected = [];
  const seenDirs = new Set(skipCwd ? [normalizeFsPath(absCwd)] : []);
  for (const dir of dirs) {
    const normDir = normalizeFsPath(dir);
    if (seenDirs.has(normDir)) continue;
    seenDirs.add(normDir);
    collected.push(...collectRepoMcpServers(dir, { containmentRoots }));
  }
  return collected;
}

/**
 * Validate an explicit MCP local command or script path without probing remote UNC or external host paths.
 *
 * @param {string} rawToken
 * @param {string} srvName
 * @param {string} srvHash
 * @param {number} srvLine
 * @param {'command' | 'script'} role
 * @param {{
 *   cfg: { relPath: string, harness: string },
 *   absPath: string,
 *   cfgPathHash: string,
 *   absCwd: string,
 *   containmentRoots: string[],
 *   platform: string,
 *   pushItem: (item: any) => void,
 * }} ctx
 */
function validateRepoMcpPath(rawToken, srvName, srvHash, srvLine, role, ctx) {
  const { cfg, absPath, cfgPathHash, absCwd, containmentRoots, platform, pushItem } = ctx;
  if (isRemoteOrWslUncPath(rawToken)) {
    pushItem({
      key: `mcp-broken:${cfg.harness}:${cfgPathHash}:${srvHash}:unc-${role}`,
      kind: 'mcp-broken',
      severity: 'error',
      title: `MCP server "${srvName}" uses disallowed remote/UNC ${role} path in ${cfg.relPath}`,
      subtitle: 'remote/UNC path',
      detail: `MCP server "${srvName}" in ${cfg.relPath} specifies a remote/UNC ${role} path, which is disallowed in repository MCP configs.`,
      harness: cfg.harness,
      path: absPath,
      relPath: cfg.relPath,
      line: srvLine,
      sizeBytes: 0,
    });
    return;
  }
  const isAbs = path.isAbsolute(rawToken) || /^[A-Za-z]:[\\/]/.test(rawToken);
  const targetAbs = isAbs ? path.resolve(rawToken) : path.resolve(absCwd, rawToken);
  if (!containmentRoots.some((r) => isPathInsideDir(targetAbs, r))) {
    // Do NOT probe host filesystem outside the repository; warn on non-portable external path
    pushItem({
      key: `mcp-broken:${cfg.harness}:${cfgPathHash}:${srvHash}:ext-${role}`,
      kind: 'mcp-broken',
      severity: 'warn',
      title: `MCP server "${srvName}" references external ${role} path outside repository in ${cfg.relPath}`,
      subtitle: 'non-portable path',
      detail: `MCP server "${srvName}" in ${cfg.relPath} references a ${role} path outside the repository root; use a repo-relative path or PATH command for portable CI/team configs.`,
      harness: cfg.harness,
      path: absPath,
      relPath: cfg.relPath,
      line: srvLine,
      sizeBytes: 0,
    });
    return;
  }
  const resolved = resolveLocalPathSafe(targetAbs, { rejectProtectedAuth: true });
  if (!resolved.ok || !resolved.path) {
    pushItem({
      key: `mcp-broken:${cfg.harness}:${cfgPathHash}:${srvHash}:missing-${role}`,
      kind: 'mcp-broken',
      severity: 'error',
      title: `MCP server "${srvName}" references missing ${role} in ${cfg.relPath}`,
      subtitle: `missing ${role}`,
      detail: `MCP server "${srvName}" in ${cfg.relPath} references ${role} "${rawToken}", which does not exist inside the repository.`,
      harness: cfg.harness,
      path: absPath,
      relPath: cfg.relPath,
      line: srvLine,
      sizeBytes: 0,
    });
    return;
  }
  if (!containmentRoots.some((r) => isPathInsideDir(resolved.path, r))) {
    pushItem({
      key: `mcp-broken:${cfg.harness}:${cfgPathHash}:${srvHash}:sym-ext-${role}`,
      kind: 'mcp-broken',
      severity: 'error',
      title: `MCP server "${srvName}" ${role} symlink escapes repository in ${cfg.relPath}`,
      subtitle: 'symlink escape',
      detail: `MCP server "${srvName}" in ${cfg.relPath} references ${role} "${rawToken}" whose symlink target resolves outside the repository.`,
      harness: cfg.harness,
      path: absPath,
      relPath: cfg.relPath,
      line: srvLine,
      sizeBytes: 0,
    });
    return;
  }
  if (!resolved.isFile || (role === 'command' && !isExecutableFile(resolved.path, { isWin: platform === 'win32' }))) {
    pushItem({
      key: `mcp-broken:${cfg.harness}:${cfgPathHash}:${srvHash}:unusable-${role}`,
      kind: 'mcp-broken',
      severity: 'error',
      title: `MCP server "${srvName}" ${role} is not ${role === 'command' ? 'an executable file' : 'a regular file'} in ${cfg.relPath}`,
      subtitle: resolved.isFile ? 'not executable' : 'not a file',
      detail: `MCP server "${srvName}" in ${cfg.relPath} references ${role} "${rawToken}", which is ${resolved.isFile ? 'not executable' : 'a directory or non-regular file'}.`,
      harness: cfg.harness,
      path: absPath,
      relPath: cfg.relPath,
      line: srvLine,
      sizeBytes: 0,
    });
  }
}

/**
 * Validate parsed MCP server entries for a single repo config file and collect them for manifest checks.
 *
 * @param {Array<{ name: string, command: string | null, args: string[], url: string | null, transport: string, enabled: boolean, line?: number }>} servers
 * @param {{
 *   cfg: { relPath: string, harness: string },
 *   absPath: string,
 *   cfgPathHash: string,
 *   absCwd: string,
 *   containmentRoots: string[],
 *   platform: string,
 *   cwdDisabledMcpjson: Set<string>,
 *   repoMcpServers: Array<{ name: string, harnessId: string, scope: 'project', projectPath: string, configPath: string, enabled: boolean }>,
 *   pushItem: (item: any) => void,
 * }} ctx
 */
function validateRepoMcpServers(servers, ctx) {
  const { cfg, absPath, cfgPathHash, absCwd, platform, cwdDisabledMcpjson, repoMcpServers, pushItem } = ctx;
  for (const srv of servers) {
    repoMcpServers.push({
      name: srv.name,
      harnessId: cfg.harness,
      scope: 'project',
      projectPath: absCwd,
      configPath: absPath,
      // A server that `.claude/settings*.json` disables must not satisfy an `hm.json` requirement.
      enabled: Boolean(srv.enabled) && !isDisabledMcpjsonServer(cfg, srv.name, cwdDisabledMcpjson),
    });
    if (!srv.enabled) continue;
    const srvLine = srv.line || 1;
    const srvHash = hashKeyToken(srv.name);

    if (srv.transport !== 'stdio') {
      let validUrl = false;
      if (srv.url) {
        try {
          const u = new URL(srv.url);
          validUrl = u.protocol === 'http:' || u.protocol === 'https:' || u.protocol === 'ws:' || u.protocol === 'wss:';
        } catch {
          validUrl = false;
        }
      }
      if (!validUrl) {
        pushItem({
          key: `mcp-broken:${cfg.harness}:${cfgPathHash}:${srvHash}:url`,
          kind: 'mcp-broken',
          severity: 'error',
          title: `MCP server "${srv.name}" has missing or invalid URL in ${cfg.relPath}`,
          subtitle: srv.transport,
          detail: `MCP server "${srv.name}" in ${cfg.relPath} uses transport "${srv.transport}" without a valid http(s)/ws(s) URL.`,
          harness: cfg.harness,
          path: absPath,
          relPath: cfg.relPath,
          line: srvLine,
          sizeBytes: 0,
        });
      }
      continue;
    }

    if (!srv.command) {
      pushItem({
        key: `mcp-broken:${cfg.harness}:${cfgPathHash}:${srvHash}:cmd`,
        kind: 'mcp-broken',
        severity: 'error',
        title: `MCP server "${srv.name}" is missing a command in ${cfg.relPath}`,
        subtitle: 'stdio',
        detail: `MCP server "${srv.name}" in ${cfg.relPath} defines a stdio server without a command.`,
        harness: cfg.harness,
        path: absPath,
        relPath: cfg.relPath,
        line: srvLine,
        sizeBytes: 0,
      });
      continue;
    }

    if (isExplicitFilePathToken(srv.command)) {
      validateRepoMcpPath(srv.command, srv.name, srvHash, srvLine, 'command', ctx);
    } else {
      const cmdBase = path.basename(srv.command).toLowerCase();
      if (SCRIPT_RUNNERS.has(cmdBase) && srv.args.length > 0) {
        const firstPathArg = srv.args.find((arg) => isExplicitFilePathToken(arg));
        if (firstPathArg) {
          validateRepoMcpPath(firstPathArg, srv.name, srvHash, srvLine, 'script', ctx);
        }
      }

      if (platform === 'win32' && (cmdBase === 'npx' || cmdBase === 'npx.cmd')) {
        pushItem({
          key: `mcp-windows:${cfg.harness}:${cfgPathHash}:${srvHash}:npx`,
          kind: 'mcp-windows',
          severity: 'warn',
          title: `MCP server "${srv.name}" invokes bare npx on Windows in ${cfg.relPath}`,
          subtitle: 'Windows npx wrap',
          detail: `MCP server "${srv.name}" in ${cfg.relPath} runs "${srv.command}" directly. On Windows, wrap with \`"command": "cmd", "args": ["/c", "npx", ...]\` for reliable stdio spawning.`,
          harness: cfg.harness,
          path: absPath,
          relPath: cfg.relPath,
          line: srvLine,
          sizeBytes: 0,
        });
      }
    }
  }
}

/**
 * Audit repository MCP & agent config files for escapes, secrets, syntax errors, and broken MCP entries.
 *
 * @param {{
 *   absCwd: string,
 *   containmentRoots: string[],
 *   platform: string,
 *   pushItem: (item: any) => void,
 * }} opts
 * @returns {{
 *   repoMcpServers: Array<{ name: string, harnessId: string, scope: 'project', projectPath: string, configPath: string, enabled: boolean }>,
 *   filesChecked: number,
 * }}
 */
export function auditRepoConfigs({ absCwd, containmentRoots, platform, pushItem }) {
  /** @type {Array<{ name: string, harnessId: string, scope: 'project', projectPath: string, configPath: string, enabled: boolean }>} */
  const repoMcpServers = [];
  const cwdDisabledMcpjson = readDisabledMcpjsonServers(absCwd, containmentRoots);
  let filesChecked = 0;

  for (const cfg of REPO_MCP_CONFIG_TARGETS) {
    const absPath = path.join(absCwd, cfg.relPath);
    const readRes = readRepoFileSafe(absPath, containmentRoots, MAX_PROJECT_FILE_BYTES);
    if (readRes.status === 'absent') continue;
    filesChecked++;
    const cfgPathHash = hashKeyToken(normalizeFsPath(absPath));

    if (readRes.status === 'escape') {
      pushItem({
        key: `config-syntax:escape:${cfgPathHash}`,
        kind: 'config-syntax',
        severity: 'error',
        title: `Config file resolves outside repository: ${cfg.relPath}`,
        subtitle: 'symlink escape',
        detail: `${cfg.relPath} resolves outside the repository boundary or targets a protected path and was not read.`,
        harness: cfg.harness,
        path: absPath,
        relPath: cfg.relPath,
        line: 1,
        sizeBytes: 0,
      });
      continue;
    }

    if (readRes.status === 'unreadable') {
      pushItem({
        key: `config-syntax:unreadable:${cfgPathHash}`,
        kind: 'config-syntax',
        severity: 'warn',
        title: `Unable to read config file: ${cfg.relPath}`,
        subtitle: 'unreadable',
        detail: `${cfg.relPath} exists but could not be opened for validation; check file permissions.`,
        harness: cfg.harness,
        path: absPath,
        relPath: cfg.relPath,
        line: 1,
        sizeBytes: 0,
      });
      continue;
    }

    if (readRes.status === 'oversized') {
      pushItem({
        key: `config-syntax:oversized:${cfgPathHash}`,
        kind: 'config-syntax',
        severity: 'warn',
        title: `Oversized config file (>512 KiB): ${cfg.relPath}`,
        subtitle: `${readRes.sizeBytes} bytes`,
        detail: `${cfg.relPath} exceeds the 512 KiB project audit limit and was skipped.`,
        harness: cfg.harness,
        path: absPath,
        relPath: cfg.relPath,
        line: 1,
        sizeBytes: readRes.sizeBytes,
      });
      continue;
    }

    // Secret scan BEFORE syntax validation so broken JSON with secrets still flags secrets (zero-leak!)
    for (const secretItem of scanTextForHardcodedSecrets(readRes.text, absPath, cfg.relPath, cfg.harness)) {
      pushItem(secretItem);
    }

    // Syntax validation
    let parsedObj = null;
    if (cfg.format === 'json' || cfg.format === 'jsonc') {
      const val = validateProjectJson(readRes.text, cfg.format === 'jsonc');
      if (!val.valid) {
        pushItem({
          key: `config-syntax:${cfg.harness}:${cfgPathHash}`,
          kind: 'config-syntax',
          severity: 'error',
          title: `Invalid ${cfg.format.toUpperCase()}: ${cfg.relPath}`,
          subtitle: val.errorLine ? `line ${val.errorLine}` : cfg.format.toUpperCase(),
          detail: `${cfg.relPath} has a ${cfg.format.toUpperCase()} syntax error: ${val.errorMessage || 'parse error'}${val.errorLine ? ` (line ${val.errorLine})` : ''}.`,
          harness: cfg.harness,
          path: absPath,
          relPath: cfg.relPath,
          line: val.errorLine || 1,
          sizeBytes: readRes.sizeBytes,
        });
        continue;
      }
      parsedObj = val.parsed;
    } else if (cfg.format === 'toml') {
      const val = validateProjectToml(readRes.text);
      if (!val.valid) {
        pushItem({
          key: `config-syntax:${cfg.harness}:${cfgPathHash}`,
          kind: 'config-syntax',
          severity: 'error',
          title: `Invalid TOML: ${cfg.relPath}`,
          subtitle: val.errorLine ? `line ${val.errorLine}` : 'TOML',
          detail: `${cfg.relPath} has a TOML syntax error: ${val.errorMessage || 'parse error'}${val.errorLine ? ` (line ${val.errorLine})` : ''}.`,
          harness: cfg.harness,
          path: absPath,
          relPath: cfg.relPath,
          line: val.errorLine || 1,
          sizeBytes: readRes.sizeBytes,
        });
        continue;
      }
    }

    if (cfg.isMcp) {
      const servers =
        cfg.format === 'toml'
          ? parseCodexTomlMcpEntries(readRes.text).map((s) => ({
              ...s,
              transport: !s.command && s.url ? 'http' : 'stdio',
            }))
          : extractRepoJsonMcpServers(parsedObj, cfg.harness);
      validateRepoMcpServers(servers, {
        cfg,
        absPath,
        cfgPathHash,
        absCwd,
        containmentRoots,
        platform,
        cwdDisabledMcpjson,
        repoMcpServers,
        pushItem,
      });
    }
  }

  return { repoMcpServers, filesChecked };
}
