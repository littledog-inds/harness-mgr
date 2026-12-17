// Doctor submodule: mcp.js

import { effectiveMcpRecords, openCodeServers } from '../opencode-mcp.js';
import { antigravityMcpPaths, isShadowedOpenCodeConfig, openCodeDoctorPaths } from '../ecosystem/mcp-paths.js';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { IS_WIN, normalizeFsPath } from '../platform.js';
import { getWinPathExts } from '../fs-safe.js';
import { getEnvCaseInsensitive } from '../win-system-exe.js';
import { isRemoteTransport, normalizeTransport } from '../ecosystem/mcp.js';
import {
  canonicalizeForFingerprint,
  expandHomePath,
  parseTomlStringArray,
  parseTomlStringValue,
  resolveLocalPathSafe,
} from '../ecosystem/shared.js';
import {
  isRemoteOrWslUncPathLocal,
  resolveOptionalCwd,
  readJsonFileBoundedSafe,
  readTextFileBoundedSafe,
} from './helpers.js';
import { MAX_CONFIG_VALIDATION_BYTES } from './constants.js';

const MSYS_MANGLED_DRIVE_ARG_RE = /^[A-Za-z]:[\\/]?$/;
const BARE_WIN_MCP_RUNNER_RE = /^(?:npx|uvx)$/i;
const WIN_NATIVE_EXE_EXTS = new Set(['.exe', '.com']);
const WIN_BATCH_SHIM_EXTS = new Set(['.cmd', '.bat']);
const WIN_DRIVE_ABS_RE = /^[A-Za-z]:[\\/]/;
const WIN_UNC_ABS_RE = /^(?:\\\\|\/\/)[^\\/]+[\\/][^\\/]+/;

/**
 * @param {string} resolvedPath
 * @param {boolean} [isBatchHint]
 * @returns {{ kind: 'native' | 'batch' | 'other', path: string, ext: string | null }}
 */
function classifyResolvedWinRunnerPath(resolvedPath, isBatchHint = false) {
  const ext = path.win32.extname(resolvedPath).toLowerCase();
  if (isBatchHint || WIN_BATCH_SHIM_EXTS.has(ext)) {
    return { kind: 'batch', path: resolvedPath, ext: ext || '.cmd' };
  }
  if (WIN_NATIVE_EXE_EXTS.has(ext)) {
    return { kind: 'native', path: resolvedPath, ext };
  }
  return { kind: 'other', path: resolvedPath, ext: ext || null };
}

/**
 * Resolve a bare Windows MCP runner name (`npx`, `uvx`, etc.) against Windows `PATH`
 * using `PATHEXT` precedence, distinguishing native `.exe`/`.com` binaries from
 * `.cmd`/`.bat` batch shims. Never executes binaries and skips relative `PATH` entries.
 *
 * @param {string} runnerName
 * @param {Record<string, any>} [opts]
 * @returns {{ kind: 'native' | 'batch' | 'other' | 'unresolved', path: string | null, ext: string | null }}
 */
export function resolveWindowsMcpRunner(runnerName, opts = {}) {
  const unresolved = { kind: /** @type {'unresolved'} */ ('unresolved'), path: null, ext: null };
  if (typeof runnerName !== 'string') return unresolved;
  const trimmed = runnerName.trim();
  if (!trimmed || trimmed.includes('/') || trimmed.includes('\\') || trimmed.includes('\0')) {
    return unresolved;
  }

  const fsOps = opts.fsOps || opts.fs || fs;
  if (typeof opts.resolveWindowsCommand === 'function') {
    const res = opts.resolveWindowsCommand(trimmed, {
      platform: 'win32',
      env: opts.env || process.env,
      cwd: opts.cwd,
      fs: fsOps,
    });
    if (!res || typeof res.path !== 'string' || !res.path || res.blockedCwdShadow) {
      return unresolved;
    }
    if (!res.path.includes('\\') && !res.path.includes('/')) {
      return unresolved;
    }
    return classifyResolvedWinRunnerPath(res.path, res.isBatch === true);
  }

  const rawPathEnv =
    opts.pathEnv !== undefined
      ? opts.pathEnv
      : opts.env !== undefined
        ? getEnvCaseInsensitive(opts.env, 'PATH')
        : IS_WIN
          ? getEnvCaseInsensitive(process.env, 'PATH')
          : '';
  if (!rawPathEnv) return unresolved;

  const rawPathExt =
    opts.pathExt !== undefined
      ? opts.pathExt
      : opts.env !== undefined
        ? getEnvCaseInsensitive(opts.env, 'PATHEXT') || '.COM;.EXE;.BAT;.CMD;.PS1'
        : (IS_WIN ? getEnvCaseInsensitive(process.env, 'PATHEXT') : '') || '.COM;.EXE;.BAT;.CMD;.PS1';
  const exts = getWinPathExts(rawPathExt);
  const lower = trimmed.toLowerCase();
  const explicitExt = exts.find((e) => lower.endsWith(e)) || null;
  const probeExts = explicitExt ? [''] : exts;

  const seenDirs = new Set();
  for (const rawDir of String(rawPathEnv).split(';')) {
    const dir = rawDir.trim().replace(/^"|"$/g, '');
    if (!dir) continue;
    const isWinAbs = WIN_DRIVE_ABS_RE.test(dir) || WIN_UNC_ABS_RE.test(dir);
    const isPosixAbs = !IS_WIN && dir.startsWith('/');
    if (!isWinAbs && !isPosixAbs) continue;
    const dirKey = (isWinAbs ? dir.toLowerCase() : dir).replace(/[\\/]+$/, '');
    if (seenDirs.has(dirKey)) continue;
    seenDirs.add(dirKey);

    for (const ext of probeExts) {
      const cand = isWinAbs ? path.win32.join(dir, lower + ext) : path.join(dir, lower + ext);
      try {
        if (fsOps.statSync(cand).isFile()) {
          return classifyResolvedWinRunnerPath(cand, false);
        }
      } catch {
        // Candidate probe: missing or unreadable entry means not this candidate.
      }
    }
  }

  return unresolved;
}

/**
 * Create a cached predicate returning `true` when a bare Windows runner resolves to a native
 * `.exe`/`.com` executable and therefore must NOT be wrapped with `cmd /c`.
 *
 * @param {Record<string, any>} [opts]
 * @param {{ implicitHostLookup?: boolean, item?: any }} [cfg]
 * @returns {(runnerName: string) => boolean}
 */
export function createWinMcpNativeRunnerCheck(opts = {}, cfg = {}) {
  const cache = new Map();
  const item = cfg.item || null;
  const hasExplicitOpts =
    opts.pathEnv !== undefined || opts.env !== undefined || typeof opts.resolveWindowsCommand === 'function';

  return (runnerName) => {
    const key = String(runnerName || '').trim().toLowerCase();
    if (!key) return false;
    if (cache.has(key)) return cache.get(key);

    let isNative = false;
    if (typeof opts.isNativeRunner === 'function') {
      isNative = Boolean(opts.isNativeRunner(key));
    } else if (
      (item?.resolvedRunnerKind === 'native' && (!item.runner || String(item.runner).toLowerCase() === key)) ||
      opts.resolvedRunnerKind === 'native'
    ) {
      isNative = true;
    } else if (cfg.implicitHostLookup || hasExplicitOpts) {
      isNative = resolveWindowsMcpRunner(key, opts).kind === 'native';
    }

    cache.set(key, isNative);
    return isNative;
  };
}

function buildBareWinRunnerFinding(rec, runner, resolved, safeMcpMeta, projSuffix) {
  const sourceLabel = rec.source || rec.harnessId || 'unknown';
  const manual = isShadowedOpenCodeConfig(rec.configPath);
  const shimLabel = resolved.kind === 'batch' && resolved.ext ? `${runner}${resolved.ext}` : runner;
  const record = {
    name: rec.name,
    harnessId: rec.harnessId,
    source: sourceLabel,
    configPath: rec.configPath,
    issueKind: 'bare-runner',
    runner,
    resolvedKind: resolved.kind,
    ...(resolved.ext ? { resolvedExt: resolved.ext } : {}),
  };
  const detail =
    runner === 'npx'
      ? `MCP server "${rec.name}" uses bare "npx" on Windows. Many harnesses cannot spawn .cmd shims directly without shell wrapping — prefer a direct binary/node entry or wrap with "cmd" + ["/c", "npx", ...] (note: "cmd /c npx" has shell-wrapper signal/quoting caveats, and Git Bash requires MSYS_NO_PATHCONV=1 so "/c" is not mangled to "C:/").`
      : resolved.kind === 'batch'
        ? `MCP server "${rec.name}" uses bare "uvx" on Windows, which resolves to a ${shimLabel} batch shim. Many harnesses cannot spawn ${resolved.ext} shims directly without shell wrapping — prefer a native uvx.exe install or wrap with "cmd" + ["/c", "uvx", ...] (noting "cmd /c" signal/quoting caveats and Git Bash MSYS_NO_PATHCONV=1).`
        : `MCP server "${rec.name}" uses bare "uvx" on Windows. Prefer a direct installed executable path (or "cmd" + ["/c", "uvx", ...] where a harness requires shell wrapping, noting "cmd /c" signal/quoting caveats and Git Bash MSYS_NO_PATHCONV=1).`;
  const item = {
    key: `mcp-win-runner:${rec.harnessId || sourceLabel}:${projSuffix}${rec.name}`,
    kind: manual ? 'mcp-broken' : 'mcp-windows',
    severity: 'warn',
    title: `MCP ${rec.name} (${sourceLabel}) — bare ${runner} on Windows`,
    subtitle: `bare ${runner}`,
    detail,
    harness: rec.harnessId || sourceLabel,
    path: rec.configPath || null,
    sizeBytes: 0,
    mcp: { ...safeMcpMeta, target: runner },
    winMcpIssue: 'bare-runner',
    runner,
    resolvedRunnerKind: resolved.kind,
    ...(resolved.ext ? { resolvedRunnerExt: resolved.ext } : {}),
    actions: manual ? ['open-config', 'preview'] : rec.configPath ? ['fix-mcp-windows', 'open-config', 'preview'] : [],
  };
  return { record, item };
}

function normalizeMcpCommandAndArgs(rawCommand, rawArgs) {
  if (Array.isArray(rawCommand)) {
    const cmd0 = typeof rawCommand[0] === 'string' ? rawCommand[0].trim() : null;
    const inlineArgs = rawCommand.slice(1).map((a) => (typeof a === 'string' ? a : String(a ?? '')));
    const args =
      inlineArgs.length > 0
        ? inlineArgs
        : Array.isArray(rawArgs)
          ? rawArgs
          : null;
    return { command: cmd0, args };
  }
  const cmdStr = typeof rawCommand === 'string' ? rawCommand.trim() : null;
  const args = Array.isArray(rawArgs) ? rawArgs : null;
  return { command: cmdStr, args };
}

function computeLocalMcpFingerprint(name, cfg, transport, enabled, projectPath = null) {
  const rawCmd = Array.isArray(cfg?.command)
    ? cfg.command
    : typeof cfg?.command === 'string'
      ? cfg.command.trim()
      : null;
  let effectiveCmd = rawCmd;
  if (typeof rawCmd === 'string' && projectPath && /^\.\.?[\\/]/.test(rawCmd)) {
    effectiveCmd = path.resolve(projectPath, rawCmd);
  } else if (Array.isArray(rawCmd) && typeof rawCmd[0] === 'string' && projectPath && /^\.\.?[\\/]/.test(rawCmd[0].trim())) {
    effectiveCmd = [path.resolve(projectPath, rawCmd[0].trim()), ...rawCmd.slice(1)];
  }
  const rawUrl = cfg?.url || cfg?.httpUrl || cfg?.serverUrl || cfg?.endpoint || cfg?.baseUrl || null;
  const envObj =
    cfg?.env && typeof cfg.env === 'object' && !Array.isArray(cfg.env)
      ? cfg.env
      : cfg?.environment && typeof cfg.environment === 'object' && !Array.isArray(cfg.environment)
        ? cfg.environment
        : null;
  const headersObj =
    cfg?.headers && typeof cfg.headers === 'object' && !Array.isArray(cfg.headers) ? cfg.headers : null;
  const payload = {
    name: String(name || '').trim().toLowerCase(),
    transport: normalizeTransport(transport),
    command: effectiveCmd,
    args: Array.isArray(cfg?.args) ? cfg.args : null,
    cwd: typeof cfg?.cwd === 'string' ? cfg.cwd.trim() : null,
    url: typeof rawUrl === 'string' ? rawUrl.trim() : null,
    env: canonicalizeForFingerprint(envObj),
    headers: canonicalizeForFingerprint(headersObj),
    enabled: Boolean(enabled),
  };
  return crypto.createHash('sha256').update(JSON.stringify(payload), 'utf8').digest('hex');
}

function extractMcpRecordsFromJsonObj(obj, { source, harnessId, configPath, homeDir = null }) {
  const records = [];
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return records;

  const buildList = (mapObj, entrySource, projectPath = null, disabledNames = null) => {
    const out = [];
    if (!mapObj || typeof mapObj !== 'object' || Array.isArray(mapObj)) return out;
    for (const [name, cfg] of Object.entries(mapObj)) {
      if (typeof name !== 'string' || !name.trim()) continue;
      if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) continue;
      const trimmedName = name.trim();
      const disabled =
        cfg.disabled === true ||
        cfg.enabled === false ||
        Boolean(disabledNames && disabledNames.has(trimmedName.toLowerCase()));
      const rawUrl = cfg.url || cfg.httpUrl || cfg.serverUrl || cfg.endpoint || cfg.baseUrl || null;
      const rawTransport = typeof cfg.type === 'string' ? cfg.type : typeof cfg.transport === 'string' ? cfg.transport : null;
      const transport = normalizeTransport(rawTransport || (rawUrl ? 'http' : 'stdio'));
      const { command, args } = normalizeMcpCommandAndArgs(cfg.command, cfg.args);
      const record = {
        name: trimmedName,
        source: entrySource,
        harnessId,
        configPath,
        projectPath,
        transport,
        command,
        args,
        enabled: !disabled,
        disabled,
      };
      const fingerprint = computeLocalMcpFingerprint(trimmedName, cfg, transport, !disabled, projectPath);
      out.push({ record, fingerprint });
    }
    return out;
  };

  const globalList = buildList(obj.mcpServers || obj.mcp_servers || openCodeServers(obj.mcp) || null, source);
  const globalFingerprints = new Set(globalList.map((r) => r.fingerprint));
  for (const r of globalList) records.push(r.record);

  if (obj.projects && typeof obj.projects === 'object' && !Array.isArray(obj.projects)) {
    const seenProjects = new Set();
    for (const [rawProjDir, projCfg] of Object.entries(obj.projects)) {
      if (typeof rawProjDir !== 'string' || !rawProjDir.trim()) continue;
      if (!projCfg || typeof projCfg !== 'object' || Array.isArray(projCfg)) continue;
      const projRoot = projCfg.mcpServers || projCfg.mcp_servers || null;
      if (!projRoot || typeof projRoot !== 'object' || Array.isArray(projRoot)) continue;

      const exactProjPath = homeDir ? expandHomePath(rawProjDir, homeDir) : rawProjDir;
      const isRemoteProj = isRemoteOrWslUncPathLocal(rawProjDir) || isRemoteOrWslUncPathLocal(exactProjPath);
      if (!isRemoteProj) {
        const projRes = resolveLocalPathSafe(exactProjPath, { rejectProtectedAuth: false });
        if (projRes.ok) {
          if (!projRes.isDirectory) continue;
        } else if (projRes.reason === 'not-found' || projRes.reason === 'broken-symlink') {
          continue;
        }
      }

      const isWinDriveRoot = IS_WIN && /^[A-Za-z]:[\\/]+$/.test(exactProjPath);
      const effectiveProjPath = isWinDriveRoot
        ? `${exactProjPath.slice(0, 2)}\\`
        : IS_WIN
          ? exactProjPath.replace(/[\\/]+$/, '') || exactProjPath
          : exactProjPath.replace(/\/+$/, '') || exactProjPath;
      const projDedupKey = IS_WIN ? effectiveProjPath.toLowerCase() : effectiveProjPath;
      if (seenProjects.has(projDedupKey)) continue;
      seenProjects.add(projDedupKey);

      const projBase = path.basename(effectiveProjPath) || effectiveProjPath;
      const disabledNames = new Set(
        Array.isArray(projCfg.disabledMcpjsonServers)
          ? projCfg.disabledMcpjsonServers.filter((n) => typeof n === 'string').map((n) => n.trim().toLowerCase())
          : []
      );
      const projList = buildList(projRoot, `${source} (project: ${projBase})`, effectiveProjPath, disabledNames);
      for (const item of projList) {
        if (globalFingerprints.has(item.fingerprint)) continue;
        records.push(item.record);
      }
    }
  }
  return records;
}

function extractCodexTomlMcpRecords(text, configPath) {
  const records = [];
  if (typeof text !== 'string' || !text) return records;
  const lines = text.split(/\r?\n/);
  let current = null;

  const flush = () => {
    if (!current) return;
    const transport = normalizeTransport(current.transport || (current.url ? 'http' : 'stdio'));
    records.push({
      name: current.name,
      source: 'Codex CLI',
      harnessId: 'codex',
      configPath,
      projectPath: null,
      transport,
      command: current.command,
      args: current.args,
      enabled: current.enabled,
      disabled: current.disabled,
    });
    current = null;
  };

  for (let lineIdx = 0; lineIdx < lines.length; lineIdx++) {
    const rawLine = lines[lineIdx];
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const sec = line.match(/^\[mcp_servers\.([^\].\s"]+)\]$/i) || line.match(/^\[mcp_servers\."([^"]+)"\]$/i);
    if (sec) {
      flush();
      current = {
        name: sec[1],
        command: null,
        args: null,
        url: null,
        transport: null,
        enabled: true,
        disabled: false,
      };
      continue;
    }
    if (line.startsWith('[')) {
      flush();
      continue;
    }
    if (!current) continue;

    const cmdM = line.match(/^command\s*=\s*(.+)$/);
    if (cmdM) {
      const val = parseTomlStringValue(cmdM[1]);
      if (val !== null) current.command = val.trim() || null;
      continue;
    }
    const argsM = line.match(/^args\s*=\s*(.*)$/);
    if (argsM) {
      const rhs = argsM[1].trimStart();
      if (rhs.startsWith('[')) {
        const openCol = rawLine.indexOf('[');
        const arrRes = parseTomlStringArray(lines, lineIdx, openCol + 1);
        lineIdx = arrRes.endLineIdx;
        if (arrRes.ok) {
          current.args = arrRes.items.filter((s) => typeof s === 'string');
        }
      }
      continue;
    }
    const urlM = line.match(/^url\s*=\s*(.+)$/);
    if (urlM) {
      const val = parseTomlStringValue(urlM[1]);
      if (val !== null) {
        current.url = val.trim() || null;
        if (current.url && !current.transport) current.transport = 'http';
      }
      continue;
    }
    const typeM = line.match(/^(?:type|transport)\s*=\s*(.+)$/);
    if (typeM) {
      const val = parseTomlStringValue(typeM[1]);
      if (val !== null && val.trim()) current.transport = val.trim();
      continue;
    }
    const enabledM = line.match(/^enabled\s*=\s*(true|false)(?:\s*(?:#.*)?$)/i);
    if (enabledM) {
      current.enabled = enabledM[1].toLowerCase() === 'true';
      current.disabled = !current.enabled;
      continue;
    }
    const disabledM = line.match(/^disabled\s*=\s*(true|false)(?:\s*(?:#.*)?$)/i);
    if (disabledM) {
      current.disabled = disabledM[1].toLowerCase() === 'true';
      current.enabled = !current.disabled;
    }
  }
  flush();
  return records;
}

export function collectWindowsMcpIssues(ecosystem, opts = {}) {
  const isWin = opts.platform ? opts.platform === 'win32' : IS_WIN;
  const items = [];
  const issues = [];
  if (!isWin) return { items, issues };

  const homeDir = typeof opts.homeDir === 'string' && opts.homeDir.trim() ? opts.homeDir.trim() : null;
  const cwd = resolveOptionalCwd(opts);
  const appDataDir =
    typeof opts.appDataDir === 'string' && opts.appDataDir.trim()
      ? opts.appDataDir.trim()
      : homeDir
        ? path.join(homeDir, 'AppData', 'Roaming')
        : null;

  const byKey = new Map();
  const makeRecKey = (rec) => {
    const h = String(rec.harnessId || rec.source || 'unknown').toLowerCase();
    const cfg = rec.configPath ? normalizeFsPath(rec.configPath) : '';
    const proj = rec.projectPath ? normalizeFsPath(rec.projectPath) : '';
    const n = String(rec.name || '').trim().toLowerCase();
    return `${h}\0${cfg}\0${proj}\0${n}`;
  };

  const oc = openCodeDoctorPaths(homeDir, cwd, {
    ...opts, env: opts.env ?? (opts._isDefaultHomeDir ? process.env : undefined),
  });
  // 1. Seed from ecosystem.mcpServers
  const configFilesToInspect = new Map();
  const tomlFilesToInspect = new Map();
  for (const s of ecosystem?.mcpServers || []) {
    if (!s || typeof s !== 'object') continue;
    if (typeof s.configPath === 'string' && oc.managed.has(normalizeFsPath(s.configPath))) continue;
    const disabled = s.enabled === false || s.disabled === true || s.status === 'disabled';
    const { command, args } = normalizeMcpCommandAndArgs(s.command, s.args);
    const rec = {
      name: s.name,
      source: s.source || s.harnessId || 'unknown',
      harnessId: s.harnessId || 'unknown',
      configPath: s.configPath || null,
      projectPath: s.projectPath || null,
      transport: normalizeTransport(s.transport || (s.url ? 'http' : 'stdio')),
      command,
      args,
      enabled: !disabled,
      disabled,
    };
    byKey.set(makeRecKey(rec), rec);
    if (typeof s.configPath === 'string' && /\.(?:json|jsonc)$/i.test(s.configPath)) {
      const normCfg = normalizeFsPath(s.configPath);
      if (!configFilesToInspect.has(normCfg)) {
        configFilesToInspect.set(normCfg, {
          filePath: s.configPath,
          source: s.source || s.harnessId || 'MCP',
          harnessId: s.harnessId || 'unknown',
          isJsonc: s.configPath.toLowerCase().endsWith('.jsonc'),
        });
      }
    } else if (typeof s.configPath === 'string' && /\.toml$/i.test(s.configPath)) {
      const normCfg = normalizeFsPath(s.configPath);
      if (!tomlFilesToInspect.has(normCfg)) {
        tomlFilesToInspect.set(normCfg, s.configPath);
      }
    }
  }

  // 2. Add standard JSON/JSONC & Codex TOML MCP configs under homeDir / cwd when provided
  const addCfgTarget = (filePath, source, harnessId, isJsonc = false) => {
    if (!filePath) return;
    const normCfg = normalizeFsPath(filePath);
    if (!configFilesToInspect.has(normCfg)) {
      configFilesToInspect.set(normCfg, { filePath, source, harnessId, isJsonc });
    }
  };
  if (homeDir) {
    addCfgTarget(path.join(homeDir, '.claude.json'), 'Claude Code', 'claude');
    addCfgTarget(path.join(homeDir, '.cursor', 'mcp.json'), 'Cursor', 'cursor');
    addCfgTarget(path.join(homeDir, '.gemini', 'settings.json'), 'Gemini CLI', 'gemini');
    for (const file of antigravityMcpPaths(homeDir)) addCfgTarget(file, 'Antigravity', 'agy');
    for (const file of oc.userFiles) addCfgTarget(file, 'OpenCode', 'opencode', true);
    if (appDataDir) {
      addCfgTarget(path.join(appDataDir, 'Claude', 'claude_desktop_config.json'), 'Claude Desktop', 'claude-desktop');
    }
    const codexToml = path.join(homeDir, '.codex', 'config.toml');
    const normCodex = normalizeFsPath(codexToml);
    if (!tomlFilesToInspect.has(normCodex)) {
      tomlFilesToInspect.set(normCodex, codexToml);
    }
  }
  if (cwd) {
    addCfgTarget(path.join(cwd, '.mcp.json'), 'Workspace (.mcp.json)', 'claude');
    for (const file of oc.projectFiles) addCfgTarget(file, 'OpenCode', 'opencode', true);
  }

  const mergeRecords = (extracted) => {
    for (const rec of extracted) {
      const key = makeRecKey(rec);
      const existing = byKey.get(key);
      if (existing) {
        if ((!existing.args || existing.args.length === 0) && Array.isArray(rec.args) && rec.args.length > 0) {
          existing.args = rec.args;
        }
        if (!existing.command && rec.command) {
          existing.command = rec.command;
        }
      } else {
        byKey.set(key, rec);
      }
    }
  };

  for (const target of configFilesToInspect.values()) {
    const obj = readJsonFileBoundedSafe(target.filePath, target.isJsonc);
    if (!obj) continue;
    mergeRecords(
      extractMcpRecordsFromJsonObj(obj, {
        source: target.source,
        harnessId: target.harnessId,
        configPath: target.filePath,
        homeDir,
      })
    );
  }

  for (const tomlPath of tomlFilesToInspect.values()) {
    const rawToml = readTextFileBoundedSafe(tomlPath, MAX_CONFIG_VALIDATION_BYTES);
    if (!rawToml) continue;
    mergeRecords(extractCodexTomlMcpRecords(rawToml, tomlPath));
  }

  const runnerCache = new Map();
  for (const rec of effectiveMcpRecords([...byKey.values()])) {
    if (!rec.enabled || rec.disabled) continue;
    if (isRemoteTransport(rec.transport)) {
      continue;
    }

    const rawCmd = rec.command;
    let cmdStr = null;
    let arg0 = null;
    if (Array.isArray(rawCmd)) {
      cmdStr = typeof rawCmd[0] === 'string' ? rawCmd[0].trim() : null;
      arg0 = typeof rawCmd[1] === 'string' ? rawCmd[1].trim() : Array.isArray(rec.args) && typeof rec.args[0] === 'string' ? rec.args[0].trim() : null;
    } else if (typeof rawCmd === 'string') {
      cmdStr = rawCmd.trim();
      arg0 = Array.isArray(rec.args) && typeof rec.args[0] === 'string' ? rec.args[0].trim() : null;
    }
    if (!cmdStr) continue;

    const cleanCmd = cmdStr.replace(/^["']|["']$/g, '');
    const cmdBase = path.win32.basename(cleanCmd).toLowerCase();
    const projSuffix = rec.projectPath ? `${rec.projectPath}:` : '';
    const sourceLabel = rec.source || rec.harnessId || 'unknown';

    const safeMcpMeta = {
      name: rec.name,
      source: sourceLabel,
      harnessId: rec.harnessId,
      configPath: rec.configPath,
      projectPath: rec.projectPath,
      transport: rec.transport,
      enabled: rec.enabled,
      disabled: rec.disabled,
    };

    // Check 1: Mangled MSYS2 / Git Bash `/c` -> `C:/` argument
    if ((cmdBase === 'cmd' || cmdBase === 'cmd.exe') && typeof arg0 === 'string' && MSYS_MANGLED_DRIVE_ARG_RE.test(arg0)) {
      const record = {
        name: rec.name,
        harnessId: rec.harnessId,
        source: sourceLabel,
        configPath: rec.configPath,
        issueKind: 'msys-pathconv',
        mangledArg: arg0,
      };
      issues.push(record);
      items.push({
        key: `mcp-win-mangled:${rec.harnessId || sourceLabel}:${projSuffix}${rec.name}`,
        kind: 'mcp-broken',
        severity: 'error',
        title: `MCP ${rec.name} (${sourceLabel}) — mangled Git Bash /c arg`,
        subtitle: `mangled ${arg0}`,
        detail: `MCP server "${rec.name}" invokes "${cmdBase}" with args[0] = "${arg0}" instead of "/c". Git Bash / MSYS2 path conversion turns "/c" into "${arg0}". Fix: replace "${arg0}" with "/c" in the config, or prefix CLI commands with MSYS_NO_PATHCONV=1.`,
        harness: rec.harnessId || sourceLabel,
        path: rec.configPath || null,
        sizeBytes: 0,
        mcp: { ...safeMcpMeta, target: `${cmdBase} ${arg0}` },
        winMcpIssue: 'msys-pathconv',
        actions: rec.configPath ? ['open-config', 'preview'] : [],
      });
      continue;
    }

    // Check 2: Bare `npx` or `uvx` stdio MCP command on Windows (skip native `.exe`/`.com` executables)
    if (BARE_WIN_MCP_RUNNER_RE.test(cleanCmd)) {
      const runner = cleanCmd.toLowerCase();
      let resolved = runnerCache.get(runner);
      if (!resolved) {
        resolved = resolveWindowsMcpRunner(runner, opts);
        runnerCache.set(runner, resolved);
      }
      if (resolved.kind === 'native') continue;
      const finding = buildBareWinRunnerFinding(rec, runner, resolved, safeMcpMeta, projSuffix);
      issues.push(finding.record);
      items.push(finding.item);
    }
  }

  return { items, issues };
}
