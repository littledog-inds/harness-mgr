// Per-harness non-mutating post-fix acceptance probes (#1027).
// Verifies that supported harnesses (Claude Code, OpenCode, Codex, Gemini) accept
// modified LSP/MCP/settings configs without schema or parse errors, gracefully falling
// back to `verified-static` when unsupported, unavailable, or `--offline`.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { IS_WIN, normalizeFsPath } from '../platform.js';
import { getWinPathExts, realpathSafe } from '../fs-safe.js';
import { captureSubprocess } from '../subprocess.js';
import { confineSandboxChildEnv } from '../sandbox-probes.js';
import { isOfflineMode } from '../net.js';
import { stripAnsi } from '../text.js';
import { redactDoctorText } from '../doctor-tier3.js';
import { resolveWindowsNpmNodeShim } from '../updater.js';
import { buildSafeMcpChildEnv } from '../live-probes.js';
import { claudeLspPaths, HM_LSP_PLUGIN_KEY } from '../ecosystem/lsp-wiring.js';
import { openAndReadNoFollowSingleFd } from './helpers.js';
import {
  createPrivateProbeCwd,
  isInsideEnclosingWorkspace,
  resolveSandboxProbePolicy,
  stripEnclosingWorkspacePathDirs,
  stripUnsandboxedPathDirs,
} from './lsp-live-probe.js';
import {
  expandHomePath,
  findExecutableInDirs,
  isAbsolutePathAnyPlatform,
  isRemoteOrWslUncPath,
  isWslUncPath,
  parsePathEnvDirs,
  resolveLocalPathSafe,
} from '../ecosystem/shared.js';

export const DEFAULT_HARNESS_ACCEPTANCE_TIMEOUT_MS = 5000;
const MIN_HARNESS_TIMEOUT_MS = 250;
const MAX_HARNESS_TIMEOUT_MS = 15000;
const MAX_HARNESS_CAPTURE_BYTES = 128 * 1024;
const MAX_CLAUDE_PLUGIN_CHECK_BYTES = 512 * 1024;

export const SUPPORTED_HARNESS_ACCEPTANCE_IDS = Object.freeze(['claude', 'opencode', 'codex', 'gemini']);

const HARNESS_BIN_NAMES = Object.freeze({
  claude: 'claude',
  opencode: 'opencode',
  codex: 'codex',
  gemini: 'gemini',
});

const HARNESS_ALIASES = Object.freeze({
  claude: 'claude',
  'claude-code': 'claude',
  'claude code': 'claude',
  opencode: 'opencode',
  'open-code': 'opencode',
  codex: 'codex',
  'codex-cli': 'codex',
  'openai codex cli': 'codex',
  gemini: 'gemini',
  'gemini-cli': 'gemini',
  'gemini cli': 'gemini',
});

const UNKNOWN_SUBCMD_RE = /(?:unknown command|unrecognized command|unknown subcommand|unexpected argument ['"`]?(?:plugin|debug|config)['"`]?|no such command)/i;
const GENERIC_CONFIG_ERROR_RE =
  /(?:configuration is invalid|invalid configuration|invalid config|schema error|invalid json|invalid toml|syntaxerror|failed to parse|parse error|unexpected token)/i;

/**
 * Normalize a harness ID or display name to a canonical lowercase slug.
 *
 * @param {unknown} raw
 * @returns {string | null}
 */
export function normalizeHarnessId(raw) {
  if (typeof raw !== 'string') return null;
  const key = raw.trim().toLowerCase();
  if (!key) return null;
  if (Object.hasOwn(HARNESS_ALIASES, key)) return HARNESS_ALIASES[key];
  return key;
}

function inferHarnessFromPath(filePath) {
  if (typeof filePath !== 'string' || !filePath.trim()) return null;
  const norm = filePath.replace(/\\/g, '/').toLowerCase();
  const base = path.basename(norm);
  if (norm.includes('/.claude/') || base === '.claude.json' || base === 'claude.json') return 'claude';
  if (norm.includes('/opencode/') || base === 'opencode.json' || base === 'opencode.jsonc') return 'opencode';
  if (norm.includes('/.codex/') || (norm.includes('codex') && base === 'config.toml')) return 'codex';
  if (norm.includes('/.gemini/')) return 'gemini';
  if (norm.includes('/.cursor/')) return 'cursor';
  return null;
}

/**
 * Infer affected canonical harness IDs for a planned/applied Doctor fix.
 *
 * @param {Record<string, any>} plan
 * @param {Record<string, any>} [result]
 * @returns {string[]}
 */
export function inferHarnessesForFix(plan, result = null) {
  const out = [];
  const add = (raw) => {
    const id = normalizeHarnessId(raw);
    if (id && id !== 'unknown' && !out.includes(id)) out.push(id);
  };

  const item = plan?.item || result?.item || {};
  if (Array.isArray(result?.verifiedHarnesses)) {
    for (const h of result.verifiedHarnesses) add(h);
  }
  if (Array.isArray(item.missingHarnesses)) {
    for (const h of item.missingHarnesses) add(h);
  }
  if (item.lsp?.configFormat === 'opencode') add('opencode');
  if (item.lsp?.configFormat === 'claude-plugin') add('claude');
  if (item.harness) add(item.harness);
  if (item.mcp?.harnessId) add(item.mcp.harnessId);
  if (item.mcp?.source) add(item.mcp.source);
  if (item.configResult?.harness) add(item.configResult.harness);

  const items = Array.isArray(plan?.items) ? plan.items : [];
  for (const sub of items) {
    if (sub?.harness) add(sub.harness);
    if (sub?.mcp?.harnessId) add(sub.mcp.harnessId);
    if (sub?.mcp?.source) add(sub.mcp.source);
    if (sub?.path) add(inferHarnessFromPath(sub.path));
  }

  const paths = [
    result?.targetPath,
    ...(Array.isArray(result?.targetPaths) ? result.targetPaths : []),
    plan?.targetPath,
    ...(Array.isArray(plan?.targetPaths) ? plan.targetPaths : []),
    item?.path,
    item?.lsp?.configPath,
  ];
  for (const p of paths) {
    if (typeof p === 'string') add(inferHarnessFromPath(p));
  }

  return out;
}

const POSIX_ENV_NODE_SHEBANG_RE = /^#![ \t]*\/usr\/bin\/env(?:[ \t]+-S)?[ \t]+node[ \t]*$/;

/**
 * Check POSIX execute permission against the open-fd `fstatSync` metadata without TOCTOU.
 *
 * @param {{ mode: number, uid: number, gid: number }} st
 * @returns {boolean}
 */
function isExecutableByCurrentPosixUser(st) {
  const euid = typeof process.geteuid === 'function' ? process.geteuid() : typeof process.getuid === 'function' ? process.getuid() : null;
  if (euid === null) return (st.mode & 0o111) !== 0;
  if (euid === 0) return (st.mode & 0o111) !== 0;
  if (st.uid === euid) return (st.mode & 0o100) !== 0;
  const egid = typeof process.getegid === 'function' ? process.getegid() : typeof process.getgid === 'function' ? process.getgid() : null;
  const groups = typeof process.getgroups === 'function' ? process.getgroups() : [];
  if ((egid !== null && st.gid === egid) || groups.includes(st.gid)) return (st.mode & 0o010) !== 0;
  return (st.mode & 0o001) !== 0;
}

/**
 * Return true when `filePath` is an executable regular file on POSIX whose first line
 * is a plain `#!/usr/bin/env node` shebang (e.g. npm-installed harness CLIs like `codex`),
 * so acceptance probes can invoke it via `process.execPath` without requiring host Node
 * directories on a sandbox-confined `PATH`.
 *
 * @param {string} filePath
 * @returns {boolean}
 */
function isPosixEnvNodeShebangScript(filePath) {
  let fd = null;
  try {
    const flags =
      fs.constants.O_RDONLY |
      (typeof fs.constants.O_NOFOLLOW === 'number' ? fs.constants.O_NOFOLLOW : 0) |
      (typeof fs.constants.O_NONBLOCK === 'number' ? fs.constants.O_NONBLOCK : 0);
    fd = fs.openSync(filePath, flags);
    const st = fs.fstatSync(fd);
    if (!st.isFile() || !isExecutableByCurrentPosixUser(st)) return false;
    const buf = Buffer.alloc(128);
    const n = fs.readSync(fd, buf, 0, buf.length, 0);
    if (n < 4 || buf[0] !== 0x23 || buf[1] !== 0x21) return false;
    const slice = buf.subarray(0, n);
    const nl = slice.indexOf(0x0a);
    if (nl < 0 && n === buf.length) return false;
    const firstLine = (nl >= 0 ? slice.subarray(0, nl) : slice).toString('utf8').replace(/\r$/, '');
    return POSIX_ENV_NODE_SHEBANG_RE.test(firstLine);
  } catch {
    // Non-readable or symlinked path cannot be unwrapped safely.
    return false;
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close errors on read-only shebang inspection fd.
      }
    }
  }
}

function clampTimeoutMs(raw) {
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_HARNESS_ACCEPTANCE_TIMEOUT_MS;
  return Math.max(MIN_HARNESS_TIMEOUT_MS, Math.min(MAX_HARNESS_TIMEOUT_MS, Math.floor(n)));
}

/**
 * Safely resolve a supported harness CLI executable without invoking a shell
 * and without ever picking up workspace-local or out-of-sandbox binaries.
 *
 * @param {string} harnessId
 * @param {{
 *   harnesses?: Array<Record<string, any>>,
 *   homeDir?: string | null,
 *   cwd?: string | null,
 *   env?: Record<string, string | undefined>,
 *   platform?: string,
 *   isRealCapture?: boolean,
 *   sandboxGuard?: { contains: (target: unknown) => boolean } | null,
 * }} [opts]
 * @returns {{ ok: boolean, cmd: string, prefixArgs: string[], reason?: string }}
 */
export function resolveHarnessExecutableForAcceptance(harnessId, opts = {}) {
  const id = normalizeHarnessId(harnessId);
  if (!id || !Object.hasOwn(HARNESS_BIN_NAMES, id)) {
    return { ok: false, cmd: '', prefixArgs: [], reason: 'unsupported-harness' };
  }
  const homeDir = opts.homeDir || os.homedir();
  const env = opts.env || process.env;
  const platform = typeof opts.platform === 'string' ? opts.platform : process.platform;
  const isWin = platform === 'win32';
  const isRealCapture = opts.isRealCapture !== false;
  const sandboxGuard = opts.sandboxGuard || null;
  const winExts = isWin ? getWinPathExts(env.PATHEXT ?? env.PathExt) : null;

  let candidate = null;
  const harnesses = Array.isArray(opts.harnesses) ? opts.harnesses : [];
  const match = harnesses.find((h) => h && normalizeHarnessId(h.id) === id && h.installed && typeof h.activePath === 'string');
  if (match?.activePath?.trim()) {
    candidate = match.activePath.trim();
  }

  if (!candidate) {
    const rawPath = String(env.PATH ?? env.Path ?? '');
    const dirs = parsePathEnvDirs(rawPath)
      .map((d) => expandHomePath(d, homeDir))
      .filter((d) => {
        if (!isAbsolutePathAnyPlatform(d)) return false;
        if (isRemoteOrWslUncPath(d) || (isWin && isWslUncPath(d))) return false;
        if (sandboxGuard && !sandboxGuard.contains(d)) return false;
        if (isInsideEnclosingWorkspace(d, opts.cwd, homeDir)) return false;
        return true;
      });
    const hit = findExecutableInDirs(HARNESS_BIN_NAMES[id], dirs, winExts);
    if (hit) candidate = hit.path;
  }

  if (!candidate || !isAbsolutePathAnyPlatform(candidate) || isRemoteOrWslUncPath(candidate)) {
    return { ok: false, cmd: '', prefixArgs: [], reason: 'harness-cli-unavailable' };
  }
  if (sandboxGuard && !sandboxGuard.contains(candidate)) {
    return { ok: false, cmd: '', prefixArgs: [], reason: 'sandbox-confined' };
  }
  if (isInsideEnclosingWorkspace(candidate, opts.cwd, homeDir)) {
    return { ok: false, cmd: '', prefixArgs: [], reason: 'workspace-binary-blocked' };
  }

  let realCandidate = candidate;
  if (isRealCapture) {
    const localRes = resolveLocalPathSafe(candidate, { rejectProtectedAuth: false });
    if (!localRes.ok || !localRes.isFile || !localRes.path || isRemoteOrWslUncPath(localRes.path)) {
      return { ok: false, cmd: '', prefixArgs: [], reason: 'harness-cli-unavailable' };
    }
    if (sandboxGuard && !sandboxGuard.contains(localRes.path)) {
      return { ok: false, cmd: '', prefixArgs: [], reason: 'sandbox-confined' };
    }
    if (isInsideEnclosingWorkspace(localRes.path, opts.cwd, homeDir)) {
      return { ok: false, cmd: '', prefixArgs: [], reason: 'workspace-binary-blocked' };
    }
    realCandidate = localRes.path;
  }

  if (isWin && /\.(?:cmd|bat|ps1)$/i.test(realCandidate)) {
    if (/\.(?:cmd|bat)$/i.test(realCandidate)) {
      const scriptPath = resolveWindowsNpmNodeShim(realCandidate);
      if (scriptPath && !isRemoteOrWslUncPath(scriptPath)) {
        if (sandboxGuard && !sandboxGuard.contains(scriptPath)) {
          return { ok: false, cmd: '', prefixArgs: [], reason: 'sandbox-confined' };
        }
        if (isInsideEnclosingWorkspace(scriptPath, opts.cwd, homeDir)) {
          return { ok: false, cmd: '', prefixArgs: [], reason: 'workspace-binary-blocked' };
        }
        return { ok: true, cmd: process.execPath, prefixArgs: [scriptPath] };
      }
    }
    return { ok: false, cmd: '', prefixArgs: [], reason: 'unsupported-windows-shim' };
  }

  if (!isWin && isRealCapture && isPosixEnvNodeShebangScript(realCandidate)) {
    return { ok: true, cmd: process.execPath, prefixArgs: [realCandidate] };
  }

  return { ok: true, cmd: path.resolve(candidate), prefixArgs: [] };
}

function summarizeLines(rawText, homeDir) {
  const clean = stripAnsi(String(rawText || '')).replace(/\r\n?/g, '\n');
  const first = clean
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
    .slice(0, 3)
    .join(' | ');
  const redacted = redactDoctorText(first, { homeDir });
  return redacted.length > 220 ? `${redacted.slice(0, 219)}…` : redacted;
}

function evaluateClaudeOutput(stdout, stderr, exitOk, context, homeDir) {
  const combined = `${stripAnsi(stdout || '')}\n${stripAnsi(stderr || '')}`;
  const lines = combined.replace(/\r\n?/g, '\n').split('\n');
  const errors = [];
  let inDiagnostics = false;
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (/^MCP config diagnostics\b/i.test(trimmed)) {
      inDiagnostics = true;
      continue;
    }
    if (inDiagnostics && (/\[Error\]|\bSkipped\b|\binvalid\b/i.test(trimmed))) {
      errors.push(trimmed);
      continue;
    }
    if (GENERIC_CONFIG_ERROR_RE.test(trimmed) || /^(?:Error:|Invalid plugin|Invalid settings)/i.test(trimmed)) {
      errors.push(trimmed);
    }
  }
  if (!exitOk && errors.length === 0) {
    errors.push(summarizeLines(stderr || stdout, homeDir) || 'Claude Code rejected the configuration');
  }
  if (errors.length > 0) {
    return { ok: false, error: redactDoctorText(errors.slice(0, 2).join('; '), { homeDir }) };
  }
  const kinds = Array.isArray(context?.kinds) ? context.kinds : [];
  if (kinds.includes('lsp-unwired')) {
    const cleanStdout = stripAnsi(stdout || '');
    if (!cleanStdout.includes(HM_LSP_PLUGIN_KEY)) {
      return { ok: true, skipped: true, skippedReason: 'unrecognized-harness-output', error: null };
    }
  }
  return { ok: true, error: null };
}

function evaluateOpencodeOutput(stdout, stderr, exitOk, homeDir) {
  const errLines = [];
  for (const rawLine of stripAnsi(stderr || '').replace(/\r\n?/g, '\n').split('\n')) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    if (/^(?:Error:|Configuration is invalid)/i.test(trimmed) || GENERIC_CONFIG_ERROR_RE.test(trimmed)) {
      errLines.push(trimmed);
    }
  }
  if (exitOk && errLines.length === 0) {
    const trimmedOut = stripAnsi(stdout || '').trim();
    const start = trimmedOut.indexOf('{');
    if (start >= 0) {
      try {
        const parsed = JSON.parse(trimmedOut.slice(start));
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return { ok: true, error: null };
      } catch {
        return { ok: false, error: 'opencode debug config did not output a valid JSON config object' };
      }
    }
    return { ok: false, error: 'opencode debug config did not output a JSON config object' };
  }
  if (!exitOk && errLines.length === 0) {
    errLines.push(summarizeLines(stderr || stdout, homeDir) || 'OpenCode rejected the configuration');
  }
  return { ok: false, error: redactDoctorText(errLines.slice(0, 2).join('; '), { homeDir }) };
}

function evaluateCodexOutput(stdout, stderr, exitOk, context, homeDir) {
  if (!exitOk) {
    const detail = summarizeLines(stderr || stdout, homeDir) || 'Codex rejected config.toml';
    return { ok: false, error: detail };
  }
  const raw = stripAnsi(String(stdout || ''));
  const start = raw.search(/^\s*\[/m);
  let parsed = null;
  try {
    parsed = start >= 0 ? JSON.parse(raw.slice(start)) : null;
  } catch {
    parsed = null;
  }
  if (!Array.isArray(parsed)) {
    return { ok: false, error: 'codex mcp list --json did not return a valid JSON array' };
  }
  const recognizedServers = [
    ...new Set(
      parsed.filter((e) => e && typeof e === 'object' && typeof e.name === 'string').map((e) => e.name)
    ),
  ];
  const expectedServers = Array.isArray(context?.expectedServers) ? context.expectedServers.filter(Boolean) : [];
  if (expectedServers.length > 0) {
    const foundNames = new Set(recognizedServers);
    const missing = expectedServers.filter((name) => !foundNames.has(name));
    if (missing.length > 0) {
      return {
        ok: false,
        error: redactDoctorText(`Codex did not recognize configured MCP server(s): ${missing.join(', ')}`, { homeDir }),
        recognizedServers,
      };
    }
  }
  return { ok: true, error: null, recognizedServers };
}

function evaluateGeminiOutput(stdout, stderr, exitOk, homeDir) {
  const combined = `${stripAnsi(stdout || '')}\n${stripAnsi(stderr || '')}`;
  const errors = [];
  for (const rawLine of combined.replace(/\r\n?/g, '\n').split('\n')) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    if (/^(?:Invalid configuration in\b|Error in:|Error:)/i.test(trimmed) || GENERIC_CONFIG_ERROR_RE.test(trimmed)) {
      errors.push(trimmed);
    }
  }
  if (!exitOk && errors.length === 0) {
    errors.push(summarizeLines(stderr || stdout, homeDir) || 'Gemini CLI rejected the configuration');
  }
  if (errors.length > 0) {
    return { ok: false, error: redactDoctorText(errors.slice(0, 2).join('; '), { homeDir }) };
  }
  return { ok: true, error: null };
}

function checkClaudeLspPluginStructure(homeDir, targetPaths) {
  const paths = claudeLspPaths(homeDir);
  const normTargets = new Set((targetPaths || []).map((p) => normalizeFsPath(path.resolve(p))));
  const touchesHmLsp =
    normTargets.has(normalizeFsPath(path.resolve(paths.plugin))) ||
    normTargets.has(normalizeFsPath(path.resolve(paths.marketplace)));
  if (!touchesHmLsp) return { ok: true, error: null };

  for (const [label, filePath] of [
    ['marketplace.json', paths.marketplace],
    ['plugin.json', paths.plugin],
    ['settings.json', paths.settings],
  ]) {
    const read = openAndReadNoFollowSingleFd(filePath, MAX_CLAUDE_PLUGIN_CHECK_BYTES);
    if (read.status !== 'ok') {
      return { ok: false, error: `Claude Code LSP ${label} is missing or unreadable` };
    }
    let obj;
    try {
      obj = JSON.parse(read.text);
    } catch {
      return { ok: false, error: `Claude Code LSP ${label} is not valid JSON` };
    }
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
      return { ok: false, error: `Claude Code LSP ${label} must be a JSON object` };
    }
    if (label === 'settings.json' && obj.enabledPlugins?.[HM_LSP_PLUGIN_KEY] !== true) {
      return { ok: false, error: `Claude Code settings.json does not enable ${HM_LSP_PLUGIN_KEY}` };
    }
  }
  return { ok: true, error: null };
}

function buildHarnessProbeEnv(baseEnv, homeDir, cwd, harnessId, targetPaths = []) {
  const envIn = baseEnv || process.env;
  const safe = buildSafeMcpChildEnv(envIn, null, null, {
    stripWorkspacePath: true,
    cwd,
    homeDir,
    skipEnvExpansion: true,
  });
  stripEnclosingWorkspacePathDirs(safe, cwd, homeDir);
  safe.NO_COLOR = '1';
  safe.TERM = 'dumb';
  safe.DISABLE_AUTOUPDATER = '1';
  safe.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = '1';
  if (homeDir) {
    if (!safe.HOME) safe.HOME = homeDir;
    if (IS_WIN && !safe.USERPROFILE) safe.USERPROFILE = homeDir;
  }
  const resolveBase = typeof cwd === 'string' && cwd.trim() ? path.resolve(cwd.trim()) : process.cwd();
  for (const key of ['XDG_CONFIG_HOME', 'CODEX_HOME', 'OPENCODE_CONFIG']) {
    if (typeof envIn[key] === 'string' && envIn[key].trim()) {
      const raw = envIn[key].trim();
      safe[key] =
        isRemoteOrWslUncPath(raw) || isWslUncPath(raw) || isAbsolutePathAnyPlatform(raw)
          ? raw
          : path.resolve(resolveBase, raw);
    }
  }
  if (harnessId === 'codex') {
    const tomlTarget = (targetPaths || []).find((p) => typeof p === 'string' && path.basename(p).toLowerCase() === 'config.toml');
    if (tomlTarget) safe.CODEX_HOME = path.dirname(path.resolve(tomlTarget));
  } else if (harnessId === 'opencode') {
    const ocTarget = (targetPaths || []).find((p) => typeof p === 'string' && /^opencode\.jsonc?$/i.test(path.basename(p)));
    if (ocTarget && !safe.OPENCODE_CONFIG) {
      safe.OPENCODE_CONFIG = path.resolve(ocTarget);
    }
  }
  return safe;
}

function checkEffectiveHarnessConfigPaths(id, childEnv, targetPaths, { cwd, homeDir, allowWorkspace, sandboxGuard }) {
  const envOverrides = [];
  if (id === 'opencode') {
    if (childEnv.OPENCODE_CONFIG) envOverrides.push(childEnv.OPENCODE_CONFIG);
    if (childEnv.XDG_CONFIG_HOME) envOverrides.push(childEnv.XDG_CONFIG_HOME);
  } else if (id === 'codex') {
    if (childEnv.CODEX_HOME) envOverrides.push(childEnv.CODEX_HOME);
  } else if (id === 'claude') {
    if (childEnv.XDG_CONFIG_HOME) envOverrides.push(childEnv.XDG_CONFIG_HOME);
  }
  const effectivePaths = [...envOverrides, ...(id === 'opencode' || id === 'codex' ? targetPaths : [])];
  for (const p of effectivePaths) {
    if (isRemoteOrWslUncPath(p) || isWslUncPath(p)) {
      return { ok: false, skippedReason: 'remote-config-path' };
    }
  }
  if (sandboxGuard) {
    const defaultCfgDirs = [];
    if (homeDir) {
      defaultCfgDirs.push(homeDir);
      if (id === 'claude') defaultCfgDirs.push(path.join(homeDir, '.claude'));
      else if (id === 'opencode') defaultCfgDirs.push(path.join(homeDir, '.config', 'opencode'));
      else if (id === 'codex') defaultCfgDirs.push(path.join(homeDir, '.codex'));
      else if (id === 'gemini') defaultCfgDirs.push(path.join(homeDir, '.gemini'));
    }
    const homeEnvPaths = [childEnv.HOME, childEnv.USERPROFILE].filter((v) => typeof v === 'string' && v.trim());
    for (const p of [...envOverrides, ...homeEnvPaths, ...defaultCfgDirs, ...targetPaths]) {
      const absP = path.resolve(p);
      const realP = realpathSafe(absP) || absP;
      if (!sandboxGuard.contains(absP) || !sandboxGuard.contains(realP)) {
        return { ok: false, skippedReason: 'sandbox-confined' };
      }
    }
  }
  if (!allowWorkspace) {
    for (const p of effectivePaths) {
      if (isInsideEnclosingWorkspace(p, cwd, homeDir)) {
        return { ok: false, skippedReason: 'workspace-opt-in-required' };
      }
    }
  }
  return { ok: true, skippedReason: null };
}

function selectHarnessAcceptanceArgs(id, context) {
  const kinds = Array.isArray(context?.kinds) ? context.kinds : [];
  const expectedServers = Array.isArray(context?.expectedServers)
    ? context.expectedServers.map((s) => String(s || '').trim()).filter(Boolean)
    : [];
  const hasLsp = kinds.some((k) => k === 'lsp-unwired' || k === 'lsp-broken' || k === 'lsp-off-path');
  const hasMcp =
    kinds.some((k) => k === 'mcp-windows' || k === 'mcp-broken' || k === 'project-mcp-missing') ||
    expectedServers.length > 0;

  if (id === 'claude') {
    // Only `claude plugin list` is config-only; `claude mcp get` connects to/starts the server
    // and would bypass `prepareSafeMcpProbeTarget` trust/sandbox guards (MCP servers are probed directly).
    if (hasLsp && !hasMcp) return ['plugin', 'list'];
    return null;
  }
  if (id === 'gemini') return null;
  if (id === 'codex') return ['mcp', 'list', '--json'];
  if (id === 'opencode') return ['debug', 'config'];
  return null;
}

function interpretHarnessCapture(id, probeArgs, cap, { base, context, homeDir, timeoutMs, startedAt }) {
  const commandLabel = `${HARNESS_BIN_NAMES[id]} ${probeArgs.join(' ')}`;
  if (
    ((id === 'claude' && probeArgs[0] === 'plugin') || (id === 'opencode' && probeArgs[0] === 'debug')) &&
    !cap.ok &&
    !cap.timedOut &&
    !cap.aborted &&
    UNKNOWN_SUBCMD_RE.test(`${cap.stdout || ''}\n${cap.stderr || ''}`)
  ) {
    return { ...base, ok: true, status: 'skipped', command: commandLabel, skippedReason: 'unsupported-harness-subcommand', latencyMs: Date.now() - startedAt };
  }
  if (cap.aborted) {
    return { ...base, status: 'aborted', command: commandLabel, error: 'Harness acceptance check aborted', latencyMs: Date.now() - startedAt };
  }
  if (cap.timedOut) {
    return { ...base, ok: false, status: 'timeout', command: commandLabel, error: `${commandLabel} timed out after ${timeoutMs}ms`, latencyMs: Date.now() - startedAt };
  }
  if (typeof cap.error === 'string' && /\bENOENT\b/.test(cap.error)) {
    return { ...base, ok: true, status: 'skipped', command: commandLabel, skippedReason: 'harness-cli-unavailable', latencyMs: Date.now() - startedAt };
  }
  if ((id === 'claude' || id === 'codex' || id === 'opencode') && cap.ok && (cap.truncated || cap.stderrTruncated)) {
    return { ...base, ok: true, status: 'skipped', command: commandLabel, skippedReason: 'output-truncated', latencyMs: Date.now() - startedAt };
  }

  let verdict;
  if (id === 'claude') verdict = evaluateClaudeOutput(cap.stdout, cap.stderr, cap.ok, context, homeDir);
  else if (id === 'opencode') verdict = evaluateOpencodeOutput(cap.stdout, cap.stderr, cap.ok, homeDir);
  else if (id === 'codex') verdict = evaluateCodexOutput(cap.stdout, cap.stderr, cap.ok, context, homeDir);
  else verdict = evaluateGeminiOutput(cap.stdout, cap.stderr, cap.ok, homeDir);

  const extra = Array.isArray(verdict.recognizedServers) ? { recognizedServers: verdict.recognizedServers } : {};
  if (!verdict.ok) {
    return { ...base, ...extra, ok: false, status: 'error', command: commandLabel, error: `${commandLabel}: ${verdict.error}`, latencyMs: Date.now() - startedAt };
  }
  if (verdict.skipped) {
    return { ...base, ...extra, ok: true, status: 'skipped', command: commandLabel, skippedReason: verdict.skippedReason || 'unrecognized-harness-output', error: null, latencyMs: Date.now() - startedAt };
  }
  return { ...base, ...extra, ok: true, status: 'ok', command: commandLabel, error: null, latencyMs: Date.now() - startedAt };
}

/**
 * Project a cached Codex `mcp list --json` acceptance result onto an individual fix record
 * so missing MCP servers are attributed only to the fix(es) that expected them.
 *
 * @param {string} harnessId
 * @param {any} harnessResult
 * @param {any} rec
 * @param {string} [homeDir]
 * @returns {any}
 */
export function evaluateRecordHarnessCheck(harnessId, harnessResult, rec, homeDir) {
  if (!harnessResult || harnessId !== 'codex' || !Array.isArray(harnessResult.recognizedServers)) {
    return harnessResult;
  }
  const expected = [
    ...new Set(
      (Array.isArray(rec?.mcpTargets) ? rec.mcpTargets : [])
        .filter((t) => (!t?.harnessId || normalizeHarnessId(t.harnessId) === 'codex') && typeof t?.name === 'string' && t.name.trim())
        .map((t) => t.name.trim())
    ),
  ];
  const found = new Set(harnessResult.recognizedServers);
  const missing = expected.filter((name) => !found.has(name));
  if (missing.length === 0) {
    return { ...harnessResult, ok: true, status: 'ok', error: null };
  }
  const prefix = harnessResult.command ? `${harnessResult.command}: ` : '';
  return {
    ...harnessResult,
    ok: false,
    status: 'error',
    error: redactDoctorText(`${prefix}Codex did not recognize configured MCP server(s): ${missing.join(', ')}`, { homeDir }),
  };
}

const HARNESS_SUPERVISOR_CODE =
  "const {spawn}=require('node:child_process');" +
  "const [cmd,...args]=JSON.parse(process.env.HM_SUP_ARGV);" +
  "const env=JSON.parse(process.env.HM_SUP_ENV);" +
  "const ch=spawn(cmd,args,{stdio:['ignore','pipe','pipe'],shell:false,env});" +
  "ch.stdout.pipe(process.stdout);ch.stderr.pipe(process.stderr);" +
  "ch.once('error',(e)=>{process.stderr.write((e.code||'')+' '+(e.message||e)+'\\n');process.exit(127);});" +
  "ch.once('close',(code,sig)=>process.exit(sig?128:code??1));";

async function runHarnessCapture(captureFn, exe, probeArgs, { isRealCapture, isWin, cwd, childEnv, timeoutMs, signal }) {
  const baseOpts = { cwd, timeoutMs, maxStdoutBytes: MAX_HARNESS_CAPTURE_BYTES, maxStderrBytes: MAX_HARNESS_CAPTURE_BYTES, signal: signal || undefined };
  if (isRealCapture && !isWin) {
    return captureFn(process.execPath, ['-e', HARNESS_SUPERVISOR_CODE], {
      ...baseOpts,
      env: { PATH: '/usr/bin:/bin', TMPDIR: os.tmpdir(), HM_SUP_ARGV: JSON.stringify([exe.cmd, ...exe.prefixArgs, ...probeArgs]), HM_SUP_ENV: JSON.stringify(childEnv) },
    });
  }
  return captureFn(exe.cmd, [...exe.prefixArgs, ...probeArgs], { ...baseOpts, env: childEnv });
}

/**
 * Run a fast, non-mutating post-fix acceptance check against a supported harness CLI
 * (`claude`, `opencode`, `codex`, `gemini`) to verify modified LSP/MCP/settings configs
 * load cleanly without schema or parse errors.
 *
 * @param {string} harnessId
 * @param {{ kinds?: string[], expectedServers?: string[], targetPaths?: string[], workspaceScoped?: boolean }} [context]
 * @param {{
 *   harnesses?: Array<Record<string, any>>,
 *   homeDir?: string | null,
 *   cwd?: string | null,
 *   env?: Record<string, string | undefined>,
 *   platform?: string,
 *   offline?: boolean,
 *   configOffline?: boolean | { value: boolean, gen: number },
 *   allowWorkspace?: boolean,
 *   timeoutMs?: number,
 *   signal?: AbortSignal | null,
 *   captureSubprocess?: typeof captureSubprocess,
 * }} [opts]
 * @returns {Promise<{
 *   ok: boolean,
 *   status: 'ok' | 'error' | 'timeout' | 'skipped' | 'aborted',
 *   harness: string,
 *   command: string | null,
 *   latencyMs: number,
 *   error: string | null,
 *   skippedReason: string | null,
 *   recognizedServers?: string[],
 * }>}
 * @feature subprocess
 * @boundary Runs read-only, non-mutating harness CLI acceptance checks (shell: false, neutral CWD, bounded timeout, no workspace binaries, offline-gated) to verify post-fix configs are accepted without schema or parse errors.
 */
export async function probeHarnessAcceptance(harnessId, context = {}, opts = {}) {
  const startedAt = Date.now();
  const id = normalizeHarnessId(harnessId) || 'unknown';
  const homeDir = opts.homeDir || os.homedir();
  const env = opts.env || process.env;
  const platform = typeof opts.platform === 'string' ? opts.platform : process.platform;
  const captureFn = typeof opts.captureSubprocess === 'function' ? opts.captureSubprocess : captureSubprocess;
  const isRealCapture = captureFn === captureSubprocess;
  const timeoutMs = clampTimeoutMs(opts.timeoutMs);

  const base = {
    ok: false,
    status: /** @type {'ok' | 'error' | 'timeout' | 'skipped' | 'aborted'} */ ('error'),
    harness: id,
    command: /** @type {string | null} */ (null),
    latencyMs: 0,
    error: /** @type {string | null} */ (null),
    skippedReason: /** @type {string | null} */ (null),
  };

  if (opts.signal?.aborted) {
    return { ...base, status: 'aborted', error: 'Harness acceptance check aborted', latencyMs: Date.now() - startedAt };
  }

  if (!SUPPORTED_HARNESS_ACCEPTANCE_IDS.includes(id)) {
    return {
      ...base,
      ok: true,
      status: 'skipped',
      skippedReason: 'unsupported-harness',
      latencyMs: Date.now() - startedAt,
    };
  }

  if (id === 'claude') {
    const structCheck = checkClaudeLspPluginStructure(homeDir, context?.targetPaths);
    if (!structCheck.ok) {
      return {
        ...base,
        ok: false,
        status: 'error',
        error: structCheck.error,
        latencyMs: Date.now() - startedAt,
      };
    }
  }

  if (isOfflineMode({ env, offline: opts.offline, configOffline: opts.configOffline })) {
    return {
      ...base,
      ok: true,
      status: 'skipped',
      skippedReason: 'offline-mode',
      latencyMs: Date.now() - startedAt,
    };
  }

  if (isRealCapture && platform !== process.platform) {
    return {
      ...base,
      ok: true,
      status: 'skipped',
      skippedReason: 'foreign-platform',
      latencyMs: Date.now() - startedAt,
    };
  }

  const sandboxPolicy = isRealCapture ? resolveSandboxProbePolicy(env) : { sandboxed: false, allowed: true, guard: null };
  if (sandboxPolicy.sandboxed && !sandboxPolicy.allowed) {
    return {
      ...base,
      ok: true,
      status: 'skipped',
      skippedReason: 'sandbox-mode',
      latencyMs: Date.now() - startedAt,
    };
  }

  const exe = isRealCapture
    ? resolveHarnessExecutableForAcceptance(id, {
        harnesses: opts.harnesses,
        homeDir,
        cwd: opts.cwd,
        env,
        platform,
        isRealCapture,
        sandboxGuard: sandboxPolicy.guard,
      })
    : { ok: true, cmd: HARNESS_BIN_NAMES[id], prefixArgs: [], reason: undefined };

  if (!exe.ok) {
    return {
      ...base,
      ok: true,
      status: 'skipped',
      skippedReason: exe.reason || 'harness-cli-unavailable',
      latencyMs: Date.now() - startedAt,
    };
  }

  const targetPaths = Array.isArray(context?.targetPaths) ? context.targetPaths : [];
  const probeArgs = selectHarnessAcceptanceArgs(id, context);
  if (!probeArgs) {
    return {
      ...base,
      ok: true,
      status: 'skipped',
      skippedReason: 'no-safe-readonly-check',
      latencyMs: Date.now() - startedAt,
    };
  }

  if (context?.workspaceScoped && !opts.allowWorkspace) {
    return {
      ...base,
      ok: true,
      status: 'skipped',
      skippedReason: 'workspace-opt-in-required',
      latencyMs: Date.now() - startedAt,
    };
  }
  const childEnv = buildHarnessProbeEnv(env, homeDir, opts.cwd, id, targetPaths);
  if (sandboxPolicy.guard) {
    stripUnsandboxedPathDirs(childEnv, sandboxPolicy.guard, homeDir);
  }
  const cfgCheck = checkEffectiveHarnessConfigPaths(id, childEnv, targetPaths, {
    cwd: opts.cwd,
    homeDir,
    allowWorkspace: Boolean(opts.allowWorkspace),
    sandboxGuard: sandboxPolicy.guard,
  });
  if (!cfgCheck.ok) {
    return {
      ...base,
      ok: true,
      status: 'skipped',
      skippedReason: cfgCheck.skippedReason,
      latencyMs: Date.now() - startedAt,
    };
  }
  if (id === 'opencode' && typeof env.OPENCODE_CONFIG === 'string' && env.OPENCODE_CONFIG.trim()) {
    const ocTarget = targetPaths.find((p) => typeof p === 'string' && /^opencode\.jsonc?$/i.test(path.basename(p)));
    const effectiveOcCfg = childEnv.OPENCODE_CONFIG || env.OPENCODE_CONFIG.trim();
    if (ocTarget && normalizeFsPath(path.resolve(effectiveOcCfg)) !== normalizeFsPath(path.resolve(ocTarget))) {
      return {
        ...base,
        ok: true,
        status: 'skipped',
        skippedReason: 'opencode-config-override-active',
        latencyMs: Date.now() - startedAt,
      };
    }
  }

  const baseTmp = (typeof env?.TMPDIR === 'string' && env.TMPDIR.trim()) || (typeof env?.TEMP === 'string' && env.TEMP.trim()) || os.tmpdir();
  const privateCwd = createPrivateProbeCwd(baseTmp, {
    cwd: opts.cwd,
    homeDir,
    allowWorkspace: Boolean(opts.allowWorkspace),
    sandboxGuard: sandboxPolicy.guard,
    sandboxRoot: env?.HM_SANDBOX_ROOT,
  });
  if (!privateCwd.ok || !privateCwd.dir) {
    return {
      ...base,
      ok: true,
      status: 'skipped',
      skippedReason: sandboxPolicy.guard ? 'sandbox-confined' : 'private-cwd-unavailable',
      latencyMs: Date.now() - startedAt,
    };
  }
  if (sandboxPolicy.guard && !confineSandboxChildEnv(childEnv, sandboxPolicy.guard, privateCwd.dir).ok) {
    privateCwd.cleanup();
    return {
      ...base,
      ok: true,
      status: 'skipped',
      skippedReason: 'sandbox-confined',
      latencyMs: Date.now() - startedAt,
    };
  }
  let cap;
  try {
    cap = await runHarnessCapture(captureFn, exe, probeArgs, {
      isRealCapture,
      isWin: platform === 'win32',
      cwd: privateCwd.dir,
      childEnv,
      timeoutMs,
      signal: opts.signal,
    });
  } finally {
    privateCwd.cleanup();
  }

  return interpretHarnessCapture(id, probeArgs, cap, { base, context, homeDir, timeoutMs, startedAt });
}
