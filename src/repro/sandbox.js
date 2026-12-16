// @ts-check
// Isolated repro sandbox builder, ordered path-slots shim synthesizer, cross-OS overlay wiring,
// `--exec -- <hm-args...>` runner, and `--shell` launcher (#1070).

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { isPathInsideDir, writeFileAtomic } from '../fs-safe.js';
import { resolveAuthoritativeWindowsSystemRoot } from '../platform.js';
import { registerForceExitHook } from '../runtime-lifecycle.js';
import { killSurvivingProcessGroup, terminateChildProcess } from '../subprocess.js';
import { ensureCleanExportDestination, validateAncestorsNoSymlinkEscape } from '../backup-export-helpers.js';
import { findCommandSpec, parseCliArgs } from '../cli/shared.js';
import { classifyReproConfigRelPath, inspectReproBundle } from './inspect.js';
import { REPRO_OVERLAY_SCHEMA_VERSION, isUncPath } from './overlay.js';

const SANDBOX_PREFIX = 'hm-repro-sandbox-';
const OWNER_FILE = '.hm-repro-sandbox-owner';
const SAFE_CMD_NAME_RE = /^[A-Za-z0-9._-]{1,64}$/;
const MAX_EXEC_CAPTURE_BYTES = 4 * 1024 * 1024;
const ALLOWED_REPLAY_EXEC_COMMANDS = new Set([
  'status', 'check', 'doctor', 'sbom', 'repro', 'ecosystem',
  'mcp', 'skills', 'lsp', 'rules', 'hooks', 'desktop', 'sessions',
  'usage', 'log', 'errors', 'shell', 'statusline', 'help', 'version', 'config',
]);
const ALLOWED_REPLAY_SUBACTIONS = new Map([
  ['repro', new Set(['inspect'])],
  ['errors', new Set(['list'])],
  ['statusline', new Set(['render'])],
  ['skills', new Set(['lint'])],
  ['mcp', new Set()],
  ['rules', new Set()],
]);
const BLOCKED_REPLAY_EXEC_FLAGS = new Set([
  '--fix', '--fix-path', '--apply', '--apply-recommended', '--clear', '--purge',
  '--reset', '--open', '--gh', '--live', '--allow-write', '--stop', '--shutdown',
  '--remote-allow-mutations',
]);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BIN_PATH = path.resolve(__dirname, '..', '..', 'bin', 'hm.js');

const PASSTHROUGH_ENV = new Set(['TERM', 'COLORTERM', 'NO_COLOR', 'LANG', 'LC_ALL', 'LC_CTYPE', 'PATHEXT']);

/**
 * Escape a string for single-quoted POSIX sh literals.
 *
 * @param {string} str
 * @returns {string}
 */
function shSingleQuote(str) {
  return `'${String(str ?? '').replace(/'/g, "'\\''")}'`;
}

const SAFE_WIN_DATA_REL_RE = /^[A-Za-z0-9._\\-]+$/;

/**
 * Build POSIX `sh` shim source preserving captured stdout/stderr and exit code.
 *
 * @param {{ stdout: string, stderr: string, exitCode: number }} probe
 * @returns {string}
 */
export function buildPosixShimScript(probe) {
  const exitCode = Number.isInteger(probe.exitCode) && probe.exitCode >= 0 && probe.exitCode <= 255 ? probe.exitCode : 0;
  const lines = ['#!/bin/sh'];
  if (probe.stdout) {
    lines.push(`printf '%s\\n' ${shSingleQuote(probe.stdout)}`);
  }
  if (probe.stderr) {
    lines.push(`printf '%s\\n' ${shSingleQuote(probe.stderr)} >&2`);
  }
  lines.push(`exit ${exitCode}`);
  return lines.join('\n') + '\n';
}

/**
 * Build a fixed Windows `.cmd` shim that streams captured stdout/stderr from separate data files
 * via `type` without EVER embedding untrusted probe output in batch source.
 *
 * @param {{ exitCode: number, stdout?: string, stderr?: string }} probe
 * @param {{ stdoutRelPath?: string | null, stderrRelPath?: string | null }} [opts]
 * @returns {string}
 */
export function buildWindowsCmdShimScript(probe, opts = {}) {
  const exitCode = Number.isInteger(probe.exitCode) && probe.exitCode >= 0 && probe.exitCode <= 255 ? probe.exitCode : 0;
  const lines = ['@echo off'];
  const outRel = typeof opts.stdoutRelPath === 'string' ? opts.stdoutRelPath : '';
  const errRel = typeof opts.stderrRelPath === 'string' ? opts.stderrRelPath : '';
  if (outRel) {
    if (!SAFE_WIN_DATA_REL_RE.test(outRel)) {
      throw new Error(`Unsafe Windows shim stdout data path: "${outRel}"`);
    }
    lines.push(`type "%~dp0${outRel}"`);
  }
  if (errRel) {
    if (!SAFE_WIN_DATA_REL_RE.test(errRel)) {
      throw new Error(`Unsafe Windows shim stderr data path: "${errRel}"`);
    }
    lines.push(`type "%~dp0${errRel}" 1>&2`);
  }
  lines.push(`exit /b ${exitCode}`);
  return lines.join('\r\n') + '\r\n';
}

const DANGEROUS_EXT_RE = /\.(?:cmd|bat|exe|com|ps1|vbs|vbe|js|jse|wsf|wsh|msc|msi|scr|pif|hta)$/i;

/**
 * Extract ordered shim slot definitions (both on-PATH `slots` and `offPath` shims) from `bundle.env.probes`.
 * Rejects any command name that retains a Windows executable/batch extension after stripping one known suffix
 * so a POSIX shim can never be saved with a `.cmd`/`.bat` extension.
 *
 * @param {{ bom: any, env: any }} bundle
 * @returns {{ slots: Map<number, Array<{ command: string, stdout: string, stderr: string, exitCode: number }>>, offPathSlots: Map<number, Array<{ command: string, stdout: string, stderr: string, exitCode: number }>> }}
 */
function collectShimSlots(bundle) {
  /** @type {Map<number, Array<{ command: string, stdout: string, stderr: string, exitCode: number }>>} */
  const slots = new Map();
  /** @type {Map<number, Array<{ command: string, stdout: string, stderr: string, exitCode: number }>>} */
  const offPathSlots = new Map();
  const seenPerSlot = new Set();
  const seenOffPath = new Set();

  const normalizeCmd = (/** @type {string} */ rawCmd) => {
    const base = path.basename(String(rawCmd || '').trim());
    const cmd = base.replace(/\.(?:exe|cmd|bat|ps1)$/i, '');
    if (!cmd || !SAFE_CMD_NAME_RE.test(cmd) || cmd === '.' || cmd === '..' || DANGEROUS_EXT_RE.test(cmd)) return null;
    return cmd;
  };

  const addEntry = (/** @type {number} */ slotIndex, /** @type {string} */ rawCmd, /** @type {string} */ stdout, /** @type {string} */ stderr, /** @type {number} */ exitCode, /** @type {boolean} */ inPath = true) => {
    const cmd = normalizeCmd(rawCmd);
    if (!cmd) return;
    const safeSlot = Number.isInteger(slotIndex) && slotIndex >= 0 && slotIndex < 64 ? slotIndex : 0;
    const key = `${safeSlot}:${cmd.toLowerCase()}`;
    if (!inPath) {
      if (seenOffPath.has(key)) return;
      seenOffPath.add(key);
      if (!offPathSlots.has(safeSlot)) offPathSlots.set(safeSlot, []);
      offPathSlots.get(safeSlot).push({ command: cmd, stdout, stderr, exitCode });
      return;
    }
    if (seenPerSlot.has(key)) return;
    seenPerSlot.add(key);
    if (!slots.has(safeSlot)) slots.set(safeSlot, []);
    slots.get(safeSlot).push({ command: cmd, stdout, stderr, exitCode });
  };

  for (const p of Array.isArray(bundle.env?.probes) ? bundle.env.probes : []) {
    if (!p || typeof p !== 'object') continue;
    const verText = typeof p.stdout === 'string' ? p.stdout : (p.version ? `${p.command || p.id} ${p.version}` : '');
    addEntry(Number(p.slotIndex ?? 0), String(p.command || p.id || ''), String(verText), String(p.stderr || ''), Number(p.exitCode ?? 0), p.inPath !== false);
  }

  // Fallback: synthesize shims for harness/utility BOM components only when probes array is absent/empty.
  const hasProbes = Array.isArray(bundle.env?.probes) && bundle.env.probes.length > 0;
  if (slots.size === 0 && offPathSlots.size === 0 && !hasProbes && Array.isArray(bundle.bom?.components)) {
    for (const comp of bundle.bom.components) {
      const props = Array.isArray(comp?.properties) ? comp.properties : [];
      const kind = props.find((x) => x?.name === 'hm:kind')?.value;
      if (kind !== 'harness' && kind !== 'utility') continue;
      const id = props.find((x) => x?.name === 'hm:id')?.value || comp.name;
      const slot = Number(props.find((x) => x?.name === 'hm:slot')?.value ?? 0);
      const inPath = props.find((x) => x?.name === 'hm:inPath')?.value !== 'false';
      const ver = typeof comp.version === 'string' && comp.version ? `${id} ${comp.version}` : '';
      addEntry(slot, String(id || ''), ver, '', 0, inPath);
    }
  }

  return { slots, offPathSlots };
}

/**
 * Map a validated `configs/...` bundle relative path into its contained destination under `<sandboxRoot>`
 * using the shared `classifyReproConfigRelPath` allowlist policy.
 *
 * @param {string} relPath
 * @param {string} homeDir
 * @param {string} hmConfigDir
 * @returns {string | null}
 */
function resolveSandboxConfigTarget(relPath, homeDir, hmConfigDir) {
  const policy = classifyReproConfigRelPath(relPath);
  if (policy.ok === false) return null;
  if (policy.bucket === 'config') return path.resolve(hmConfigDir, ...policy.inner);
  return path.resolve(homeDir, ...policy.inner);
}

/**
 * Verify a root directory is owned by this sandbox session before deleting it.
 *
 * @param {string} root
 * @param {string} owner
 * @returns {boolean}
 */
function isOwnedSandboxRoot(root, owner) {
  if (!root || !owner) return false;
  const base = path.basename(root);
  if (!base.startsWith(SANDBOX_PREFIX)) return false;
  try {
    const marker = fs.readFileSync(path.join(root, OWNER_FILE), 'utf8').trim();
    return marker === owner;
  } catch {
    return false;
  }
}

/**
 * Restore redacted configs safely under `<sandboxRoot>` and synthesize ordered `path-slots/` shims.
 *
 * @param {{ bom: any, env: any, configs: Record<string, string> }} bundle
 * @param {{ root: string, home: string, hmConfigDir: string, pathSlotsRoot: string, platform: string }} dirs
 */
function populateSandboxConfigsAndShims(bundle, { root, home, hmConfigDir, pathSlotsRoot, platform }) {
  /** @type {string[]} */
  const restoredConfigs = [];
  for (const [relPath, content] of Object.entries(bundle.configs || {})) {
    const target = resolveSandboxConfigTarget(relPath, home, hmConfigDir);
    if (!target || !isPathInsideDir(target, root)) {
      const err = new Error(`Refused to restore config outside sandbox root: "${relPath}"`);
      /** @type {any} */ (err).code = 'EACCES';
      throw err;
    }
    const targetDir = path.dirname(target);
    const anc = validateAncestorsNoSymlinkEscape(targetDir, root);
    if (!anc.ok) {
      const err = new Error(anc.error);
      /** @type {any} */ (err).code = 'EACCES';
      throw err;
    }
    fs.mkdirSync(targetDir, { recursive: true, mode: 0o700 });
    writeFileAtomic(target, String(content), { mode: 0o600, tmpPrefix: '.hm-repro-restore' });
    restoredConfigs.push(relPath);
  }

  const { slots: shimSlots, offPathSlots } = collectShimSlots(bundle);
  const orderedSlotNums = [...shimSlots.keys()].sort((a, b) => a - b);
  if (orderedSlotNums.length === 0) orderedSlotNums.push(0);

  /** @type {string[]} */
  const slotDirs = [];
  let shimCount = 0;

  const shimDataRoot = path.join(root, 'shim-data');
  const writeShimEntry = (/** @type {string} */ targetDir, /** @type {string} */ dataSubdir, /** @type {string} */ relBackPrefix, /** @type {{ command: string, stdout: string, stderr: string, exitCode: number }} */ entry) => {
    if (platform === 'win32') {
      const dataDir = path.join(shimDataRoot, dataSubdir);
      let stdoutRelPath = null;
      let stderrRelPath = null;
      if (entry.stdout || entry.stderr) {
        const dataAnc = validateAncestorsNoSymlinkEscape(dataDir, root);
        if (!dataAnc.ok) {
          const err = new Error(dataAnc.error);
          /** @type {any} */ (err).code = 'EACCES';
          throw err;
        }
        fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
      }
      if (entry.stdout) {
        const outText = String(entry.stdout).replace(/\r?\n/g, '\r\n') + '\r\n';
        writeFileAtomic(path.join(dataDir, `${entry.command}.out`), outText, { mode: 0o600, tmpPrefix: '.hm-shim-out' });
        stdoutRelPath = `${relBackPrefix}shim-data\\${dataSubdir}\\${entry.command}.out`;
      }
      if (entry.stderr) {
        const errText = String(entry.stderr).replace(/\r?\n/g, '\r\n') + '\r\n';
        writeFileAtomic(path.join(dataDir, `${entry.command}.err`), errText, { mode: 0o600, tmpPrefix: '.hm-shim-err' });
        stderrRelPath = `${relBackPrefix}shim-data\\${dataSubdir}\\${entry.command}.err`;
      }
      writeFileAtomic(
        path.join(targetDir, `${entry.command}.cmd`),
        buildWindowsCmdShimScript(entry, { stdoutRelPath, stderrRelPath }),
        { mode: 0o700, tmpPrefix: '.hm-shim' }
      );
    } else {
      writeFileAtomic(path.join(targetDir, entry.command), buildPosixShimScript(entry), { mode: 0o700, tmpPrefix: '.hm-shim' });
    }
    shimCount += 1;
  };

  for (const slotNum of orderedSlotNums) {
    const slotLabel = `slot-${String(slotNum).padStart(2, '0')}`;
    const slotDir = path.join(pathSlotsRoot, slotLabel);
    const anc = validateAncestorsNoSymlinkEscape(slotDir, root);
    if (!anc.ok) {
      const err = new Error(anc.error);
      /** @type {any} */ (err).code = 'EACCES';
      throw err;
    }
    fs.mkdirSync(slotDir, { recursive: true, mode: 0o700 });
    slotDirs.push(slotDir);
    for (const entry of shimSlots.get(slotNum) || []) {
      writeShimEntry(slotDir, slotLabel, '..\\..\\', entry);
    }
  }

  // Off-PATH installs live in per-slot `<root>/off-path-shims/slot-XX/` (added to knownBinDirs, NOT PATH)
  // so multiple off-PATH installations of the same command are all preserved during same-OS replay.
  const orderedOffPathSlots = [...offPathSlots.keys()].sort((a, b) => a - b);
  for (const slotNum of orderedOffPathSlots) {
    const slotLabel = `slot-${String(slotNum).padStart(2, '0')}`;
    const offSlotDir = path.join(root, 'off-path-shims', slotLabel);
    const offAnc = validateAncestorsNoSymlinkEscape(offSlotDir, root);
    if (!offAnc.ok) {
      const err = new Error(offAnc.error);
      /** @type {any} */ (err).code = 'EACCES';
      throw err;
    }
    fs.mkdirSync(offSlotDir, { recursive: true, mode: 0o700 });
    for (const entry of offPathSlots.get(slotNum) || []) {
      writeShimEntry(offSlotDir, `off-path-${slotLabel}`, '..\\..\\', entry);
    }
  }
  return { restoredConfigs, slotDirs, shimCount };
}

/**
 * Create an isolated repro sandbox from a validated repro bundle.
 * Uses `HM_SANDBOX_ROOT` + `HM_SANDBOX_PROBES=1` (NEVER `HM_DISABLE_HOST_DISCOVERY=1`),
 * redirects all home/XDG/AppData/hm config dirs, restores redacted configs safely,
 * synthesizes ordered `path-slots/` shims (POSIX `sh` + Windows `.cmd`), and optionally
 * wires `HM_REPRO_OVERLAY` (`--simulate-host`, auto-enabled on cross-OS mismatch).
 *
 * @param {string} bundlePath
 * @param {{
 *   dir?: string | null,
 *   simulateHost?: boolean,
 *   keep?: boolean,
 *   hostEnv?: Record<string, string | undefined>,
 *   platform?: string,
 * }} [opts]
 * @returns {{
 *   ok: true,
 *   root: string,
 *   cwd: string,
 *   env: Record<string, string>,
 *   slotDirs: string[],
 *   shimCount: number,
 *   restoredConfigs: string[],
 *   simulateHost: boolean,
 *   simulateHostAutoEnabled: boolean,
 *   overlayPath: string | null,
 *   hostPlatform: string | null,
 *   keep: boolean,
 *   remove: () => void,
 * }}
 * @feature subprocess
 * @boundary Builds an isolated repro sandbox confined via HM_SANDBOX_ROOT and HM_SANDBOX_PROBES=1 with strict symlink/traversal containment checks and owner-verified cleanup.
 */
export function prepareReproSandbox(bundlePath, opts = {}) {
  const inspection = inspectReproBundle(bundlePath);
  if (!inspection.ok || !inspection._bundle) {
    const err = new Error(`Refused to apply invalid repro bundle: ${inspection.errors.join('; ') || 'integrity check failed'}`);
    /** @type {any} */ (err).code = 'INVALID_BUNDLE';
    /** @type {any} */ (err).errors = inspection.errors;
    throw err;
  }

  const bundle = inspection._bundle;
  const platform = opts.platform || process.platform;
  const hostEnv = opts.hostEnv || process.env;
  const bundlePlatform = typeof bundle.env?.host?.platform === 'string' ? bundle.env.host.platform : null;
  const crossOs = Boolean(bundlePlatform && bundlePlatform !== platform);
  const simulateHost = Boolean(opts.simulateHost || crossOs);
  const simulateHostAutoEnabled = !opts.simulateHost && crossOs;

  let root;
  let ownedTemp = false;
  const owner = crypto.randomUUID();

  if (opts.dir && typeof opts.dir === 'string' && opts.dir.trim()) {
    const rawDir = opts.dir.trim();
    if (rawDir.includes('\0') || isUncPath(rawDir)) {
      const err = new Error('Invalid `--dir` path for repro sandbox.');
      /** @type {any} */ (err).code = 'EINVAL';
      throw err;
    }
    const absDir = path.resolve(rawDir);
    const cleanCheck = ensureCleanExportDestination(absDir, { redact: true });
    if (cleanCheck.ok === false) {
      const err = new Error(cleanCheck.error);
      /** @type {any} */ (err).code = cleanCheck.code || 'EACCES';
      throw err;
    }
    root = cleanCheck.realDest;
  } else {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), SANDBOX_PREFIX)));
    fs.chmodSync(root, 0o700);
    writeFileAtomic(path.join(root, OWNER_FILE), owner + '\n', { mode: 0o600, tmpPrefix: '.hm-owner' });
    ownedTemp = true;
  }

  const keep = Boolean(opts.keep || !ownedTemp);
  const remove = () => {
    if (!ownedTemp) return;
    if (isOwnedSandboxRoot(root, owner)) {
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 });
    }
  };

  try {
    const home = path.join(root, 'home');
    const xdgConfig = path.join(home, '.config');
    const xdgCache = path.join(home, '.cache');
    const xdgData = path.join(home, '.local', 'share');
    const appData = path.join(home, 'AppData', 'Roaming');
    const localAppData = path.join(home, 'AppData', 'Local');
    const hmConfigDir = path.join(xdgConfig, 'harness-mgr');
    const hmCacheDir = path.join(xdgCache, 'harness-mgr');
    const hmBackupDir = path.join(hmConfigDir, 'backups');
    const codexHome = path.join(home, '.codex');
    const cwd = path.join(root, 'workspace');
    const pathSlotsRoot = path.join(root, 'path-slots');

    for (const dir of [home, xdgConfig, xdgCache, xdgData, appData, localAppData, hmConfigDir, hmCacheDir, hmBackupDir, codexHome, cwd, pathSlotsRoot]) {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    }

    const { restoredConfigs, slotDirs, shimCount } = populateSandboxConfigsAndShims(bundle, {
      root,
      home,
      hmConfigDir,
      pathSlotsRoot,
      platform,
    });

    // Always write captured desktop apps into `<root>/desktop-overlay.json` so same-OS replay
    // never scans the reviewer's host `/Applications` or `WindowsApps`.
    const capturedDesktopPayload = {
      schemaVersion: REPRO_OVERLAY_SCHEMA_VERSION,
      apps: Array.isArray(bundle.env?.inventory?.desktopApps) ? bundle.env.inventory.desktopApps : [],
      appxAvailable: bundlePlatform === 'win32',
    };
    writeFileAtomic(path.join(root, 'desktop-overlay.json'), JSON.stringify(capturedDesktopPayload, null, 2) + '\n', { mode: 0o600, tmpPrefix: '.hm-desktop-ov' });

    // Optional HM_REPRO_OVERLAY for cross-OS / --simulate-host fidelity.
    let overlayPath = null;
    if (simulateHost) {
      overlayPath = path.join(root, 'overlay.json');
      const overlayPayload = {
        schemaVersion: REPRO_OVERLAY_SCHEMA_VERSION,
        host: bundle.env?.host || {},
        harnesses: Array.isArray(bundle.env?.inventory?.harnesses) ? bundle.env.inventory.harnesses : [],
        utilities: Array.isArray(bundle.env?.inventory?.utilities) ? bundle.env.inventory.utilities : [],
        desktopApps: {
          apps: Array.isArray(bundle.env?.inventory?.desktopApps) ? bundle.env.inventory.desktopApps : [],
          appxAvailable: bundlePlatform === 'win32',
        },
        wslDistros: Array.isArray(bundle.env?.host?.wslDistros) ? bundle.env.host.wslDistros : [],
        packageManagers: Array.isArray(bundle.env?.packageManagers) ? bundle.env.packageManagers : [],
        shadows: Array.isArray(bundle.env?.shadows) ? bundle.env.shadows : [],
      };
      writeFileAtomic(overlayPath, JSON.stringify(overlayPayload, null, 2) + '\n', { mode: 0o600, tmpPrefix: '.hm-overlay' });
    }

    // Construct clean, confined sandbox environment (NEVER setting HM_DISABLE_HOST_DISCOVERY).
    /** @type {Record<string, string>} */
    const env = {};
    for (const [k, v] of Object.entries(hostEnv)) {
      if (typeof v === 'string' && PASSTHROUGH_ENV.has(k.toUpperCase())) {
        env[k] = v;
      }
    }
    const systemDirs = [];
    if (platform === 'win32') {
      const sysRoot = resolveAuthoritativeWindowsSystemRoot() || hostEnv.SystemRoot || 'C:\\Windows';
      env.SystemRoot = sysRoot;
      env.WINDIR = sysRoot;
      env.SystemDrive = sysRoot.slice(0, 2);
      env.ComSpec = `${sysRoot}\\System32\\cmd.exe`;
      systemDirs.push(`${sysRoot}\\System32`);
    } else {
      systemDirs.push('/usr/bin', '/bin');
    }

    const tmp = path.resolve(os.tmpdir());
    Object.assign(env, {
      TMPDIR: tmp,
      TEMP: tmp,
      TMP: tmp,
      HOME: home,
      USERPROFILE: home,
      XDG_CONFIG_HOME: xdgConfig,
      XDG_CACHE_HOME: xdgCache,
      XDG_DATA_HOME: xdgData,
      APPDATA: appData,
      LOCALAPPDATA: localAppData,
      HM_CONFIG_DIR: hmConfigDir,
      HM_CACHE_DIR: hmCacheDir,
      HM_BACKUP_DIR: hmBackupDir,
      CODEX_HOME: codexHome,
      PATH: [...slotDirs, ...systemDirs].join(platform === 'win32' ? ';' : ':'),
      HM_SANDBOX_ROOT: root,
      HM_SANDBOX_PROBES: '1',
      HM_NO_WELCOME: '1',
      HM_NO_DEPRECATION: '1',
      HM_OFFLINE: '1',
      ...(overlayPath ? { HM_REPRO_OVERLAY: overlayPath } : {}),
    });

    return {
      ok: true,
      root,
      cwd,
      env,
      slotDirs,
      shimCount,
      restoredConfigs,
      simulateHost,
      simulateHostAutoEnabled,
      overlayPath,
      hostPlatform: bundlePlatform,
      keep,
      remove,
    };
  } catch (err) {
    remove();
    throw err;
  }
}

/**
 * Validate `--exec -- <hm-args...>` using the real CLI parser (`parseCliArgs` + `findCommandSpec`)
 * so flag values (like `--cwd <dir>`) can never shift positionals, only explicitly read-only commands
 * and subactions are allowed, and every output/workspace path stays inside `sandbox.root`.
 *
 * @param {string[]} hmArgs
 * @param {{ root: string, cwd: string }} sandbox
 */
export function validateReplayExecArgs(hmArgs, sandbox) {
  if (!Array.isArray(hmArgs) || hmArgs.length === 0) {
    const err = new Error('Missing child hm arguments for `--exec`.');
    /** @type {any} */ (err).code = 'MISSING_ARGUMENT';
    throw err;
  }
  const parsed = /** @type {any} */ (parseCliArgs(hmArgs));
  for (const flag of parsed.flags) {
    if (BLOCKED_REPLAY_EXEC_FLAGS.has(flag)) {
      const err = new Error(`Option "${flag}" is blocked inside repro sandbox \`--exec\`.`);
      /** @type {any} */ (err).code = 'EACCES';
      throw err;
    }
  }
  const BACKUP_REF_RE = /^(?:latest|-\d+|[0-9]{8}T[0-9]{6}Z-[0-9a-f]{6,12})$/i;
  const assertConfinedPath = (/** @type {unknown} */ candidate) => {
    if (typeof candidate !== 'string' || !candidate || candidate === '-') return;
    if (candidate !== candidate.trim() || candidate.includes('\0') || isUncPath(candidate)) {
      const err = new Error(`Refused unsafe replay path: "${candidate}"`);
      /** @type {any} */ (err).code = 'EACCES';
      throw err;
    }
    const resolved = path.resolve(sandbox.cwd, candidate);
    if (!isPathInsideDir(resolved, sandbox.root)) {
      const err = new Error(`Refused replay path outside sandbox root: "${candidate}"`);
      /** @type {any} */ (err).code = 'EACCES';
      throw err;
    }
    if (fs.existsSync(sandbox.root)) {
      const parentAnc = validateAncestorsNoSymlinkEscape(path.dirname(resolved), sandbox.root);
      if (!parentAnc.ok) {
        const err = new Error(`Refused symlink-escaped replay path: "${candidate}"`);
        /** @type {any} */ (err).code = 'EACCES';
        throw err;
      }
      try {
        const st = fs.lstatSync(resolved);
        if (st.isSymbolicLink()) {
          const err = new Error(`Refused symlink replay path: "${candidate}"`);
          /** @type {any} */ (err).code = 'EACCES';
          throw err;
        }
        const realLeaf = fs.realpathSync(resolved);
        const realRoot = fs.realpathSync(sandbox.root);
        if (!isPathInsideDir(realLeaf, realRoot)) {
          const err = new Error(`Refused replay path resolving outside sandbox root: "${candidate}"`);
          /** @type {any} */ (err).code = 'EACCES';
          throw err;
        }
      } catch (err) {
        if (err?.code === 'EACCES') throw err;
        if (err?.code !== 'ENOENT') {
          const wrap = new Error(`Cannot validate replay path "${candidate}": ${err?.message || String(err)}`);
          /** @type {any} */ (wrap).code = 'EACCES';
          throw wrap;
        }
      }
    }
  };

  for (const candidate of [
    parsed.cliOutPath, parsed.cliSavePath, parsed.cliDir, parsed.cliCwd,
    parsed.cliPath, parsed.cliShow, parsed.cliSource, parsed.cliSourceDir,
  ]) {
    assertConfinedPath(candidate);
  }
  if (typeof parsed.cliDiffTarget === 'string' && parsed.cliDiffTarget && !BACKUP_REF_RE.test(parsed.cliDiffTarget.trim())) {
    assertConfinedPath(parsed.cliDiffTarget);
  }
  if (!parsed.cmd) {
    const isHelpOrVersionOnly =
      parsed.flags.size > 0 &&
      [...parsed.flags].every((f) => f === '-h' || f === '--help' || f === '-v' || f === '-V' || f === '--version');
    if (isHelpOrVersionOnly) return;
    const err = new Error('An explicit read-only subcommand (e.g. `status`, `doctor`, `sbom`) is required for repro sandbox `--exec`.');
    /** @type {any} */ (err).code = 'EACCES';
    throw err;
  }
  const spec = findCommandSpec(parsed.cmd);
  const cmdName = spec?.name || parsed.cmd;
  if (!ALLOWED_REPLAY_EXEC_COMMANDS.has(cmdName)) {
    const err = new Error(`Command "hm ${cmdName}" is not permitted inside repro sandbox \`--exec\` (read-only inspection commands only).`);
    /** @type {any} */ (err).code = 'EACCES';
    throw err;
  }
  const sub = String(parsed.positional[0] || '').toLowerCase();
  if (cmdName === 'config') {
    const isReadConfig =
      parsed.positional.length === 0 ||
      (sub === 'show' && parsed.positional.length === 1) ||
      (sub === 'theme' && String(parsed.positional[1] || '').toLowerCase() === 'list' && parsed.positional.length === 2);
    if (!isReadConfig) {
      const err = new Error('Mutating `hm config` actions are not permitted inside repro sandbox `--exec`.');
      /** @type {any} */ (err).code = 'EACCES';
      throw err;
    }
  }
  const allowedSubs = ALLOWED_REPLAY_SUBACTIONS.get(cmdName);
  if (allowedSubs && sub && !allowedSubs.has(sub)) {
    const err = new Error(`Subcommand "hm ${cmdName} ${sub}" is not permitted inside repro sandbox \`--exec\`.`);
    /** @type {any} */ (err).code = 'EACCES';
    throw err;
  }
  if (cmdName === 'repro' && sub === 'inspect' && parsed.positional[1]) {
    assertConfinedPath(parsed.positional[1]);
  }
}

/**
 * Execute `hm <hmArgs...>` inside a prepared repro sandbox with `shell: false`, output cap,
 * process-tree teardown, and signal-safe cleanup.
 *
 * @param {ReturnType<typeof prepareReproSandbox>} sandbox
 * @param {string[]} hmArgs
 * @param {{ capture?: boolean, signal?: AbortSignal | null, maxCaptureBytes?: number }} [opts]
 * @returns {Promise<{ exitCode: number, stdout: string, stderr: string, truncated?: boolean }>}
 * @feature subprocess
 * @boundary Runs read-only child hm commands inside the repro sandbox using execPath with shell: false, output byte cap, and process-tree teardown.
 */
export async function runReproSandboxExec(sandbox, hmArgs, opts = {}) {
  validateReplayExecArgs(hmArgs, sandbox);
  if (opts.signal?.aborted) {
    const err = new Error('Repro sandbox exec cancelled');
    err.name = 'AbortError';
    throw err;
  }
  const capture = Boolean(opts.capture);
  const maxCaptureBytes = Number.isFinite(opts.maxCaptureBytes) && Number(opts.maxCaptureBytes) > 0
    ? Number(opts.maxCaptureBytes)
    : MAX_EXEC_CAPTURE_BYTES;
  const args = [BIN_PATH, ...hmArgs];
  const detached = process.platform !== 'win32';

  let child = null;
  let truncated = false;
  const unregister = registerForceExitHook(() => {
    if (child) terminateChildProcess(child, { detached, graceMs: 250 });
    if (!sandbox.keep) sandbox.remove();
  });

  const forwardSignal = () => {
    if (child) terminateChildProcess(child, { detached, graceMs: 1000 });
  };

  try {
    child = spawn(process.execPath, args, {
      cwd: sandbox.cwd,
      env: sandbox.env,
      stdio: capture ? ['ignore', 'pipe', 'pipe'] : 'inherit',
      shell: false,
      detached,
      windowsHide: true,
    });
    process.on('SIGINT', forwardSignal);
    process.on('SIGTERM', forwardSignal);
    process.on('SIGHUP', forwardSignal);
    opts.signal?.addEventListener('abort', forwardSignal, { once: true });

    let stdout = '';
    let stderr = '';
    let capturedBytes = 0;
    const onChunk = (/** @type {'stdout' | 'stderr'} */ stream, /** @type {string} */ chunk) => {
      if (truncated) return;
      const len = Buffer.byteLength(chunk, 'utf8');
      if (capturedBytes + len > maxCaptureBytes) {
        truncated = true;
        if (child) terminateChildProcess(child, { detached, graceMs: 500 });
        return;
      }
      capturedBytes += len;
      if (stream === 'stdout') stdout += chunk;
      else stderr += chunk;
    };
    if (capture) {
      child.stdout?.setEncoding('utf8');
      child.stderr?.setEncoding('utf8');
      child.stdout?.on('data', (chunk) => onChunk('stdout', chunk));
      child.stderr?.on('data', (chunk) => onChunk('stderr', chunk));
    }

    const exitCode = await new Promise((resolve, reject) => {
      child.once('error', reject);
      if (detached && child.pid) {
        const pgid = child.pid;
        child.once('exit', () => {
          killSurvivingProcessGroup(pgid);
        });
      }
      child.once('close', (code, sig) => {
        if (truncated) resolve(1);
        else if (typeof code === 'number') resolve(code);
        else resolve(128 + (os.constants.signals[sig] || 15));
      });
    });

    return { exitCode, stdout, stderr, ...(truncated ? { truncated: true } : {}) };
  } finally {
    if (child && child.exitCode === null && child.signalCode === null) {
      terminateChildProcess(child, { detached, graceMs: 500 });
    }
    process.off('SIGINT', forwardSignal);
    process.off('SIGTERM', forwardSignal);
    process.off('SIGHUP', forwardSignal);
    opts.signal?.removeEventListener('abort', forwardSignal);
    unregister();
  }
}

/**
 * Launch an interactive shell inside a prepared repro sandbox with `[hm-repro]` prompt and signal-safe cleanup.
 *
 * @param {ReturnType<typeof prepareReproSandbox>} sandbox
 * @param {{ hostEnv?: Record<string, string | undefined>, platform?: string, signal?: AbortSignal | null }} [opts]
 * @returns {Promise<{ exitCode: number }>}
 * @feature subprocess
 * @boundary Launches an interactive shell inside the isolated repro sandbox with shell: false, a [hm-repro] prompt, and signal-safe temp directory cleanup.
 */
export async function runReproSandboxShell(sandbox, opts = {}) {
  if (opts.signal?.aborted) {
    const err = new Error('Repro sandbox shell cancelled');
    err.name = 'AbortError';
    throw err;
  }
  const platform = opts.platform || process.platform;
  const hostEnv = opts.hostEnv || process.env;
  const shellBin =
    platform === 'win32'
      ? sandbox.env.ComSpec || hostEnv.ComSpec || 'cmd.exe'
      : hostEnv.SHELL && path.isAbsolute(hostEnv.SHELL) && fs.existsSync(hostEnv.SHELL)
        ? hostEnv.SHELL
        : '/bin/sh';

  // Ensure `hm` itself is callable inside the interactive shell via a native wrapper bin dir inside sandbox.
  const hmBinDir = path.join(sandbox.root, 'hm-bin');
  fs.mkdirSync(hmBinDir, { recursive: true, mode: 0o700 });
  const nodeExec = process.execPath;
  if (platform === 'win32') {
    writeFileAtomic(path.join(hmBinDir, 'hm.cmd'), `@echo off\r\n"${nodeExec}" "${BIN_PATH}" %*\r\n`, { mode: 0o700, tmpPrefix: '.hm-bin' });
  } else {
    writeFileAtomic(path.join(hmBinDir, 'hm'), `#!/bin/sh\nexec ${shSingleQuote(nodeExec)} ${shSingleQuote(BIN_PATH)} "$@"\n`, { mode: 0o700, tmpPrefix: '.hm-bin' });
  }

  const shellBase = path.basename(shellBin).toLowerCase().replace(/\.exe$/, '');
  /** @type {string[]} */
  let shellArgs = [];
  if (platform === 'win32') {
    shellArgs = ['/D'];
  } else if (shellBase === 'bash') {
    shellArgs = ['--noprofile', '--norc'];
  } else if (shellBase === 'zsh') {
    shellArgs = ['--no-rcs'];
  } else if (shellBase === 'fish') {
    shellArgs = ['--no-config'];
  }

  const shellEnv = {
    ...sandbox.env,
    PATH: `${hmBinDir}${platform === 'win32' ? ';' : ':'}${sandbox.env.PATH}`,
    HM_REPRO_PROMPT: '[hm-repro]',
    ...(platform === 'win32'
      ? { PROMPT: '[hm-repro] $P$G' }
      : { PS1: '[hm-repro] \\w \\$ ', PROMPT: '[hm-repro] %~ %# ', ENV: '' }),
  };

  process.stderr.write(
    '[hm-repro] Note: --shell provides environment-variable/PATH replay only (NOT OS-enforced filesystem or network isolation). Commands using absolute paths or network access can still reach the host.\n'
  );

  let child = null;
  const unregister = registerForceExitHook(() => {
    if (child) terminateChildProcess(child, { detached: false, graceMs: 250 });
    if (!sandbox.keep) sandbox.remove();
  });
  const forwardSignal = () => {
    if (child) terminateChildProcess(child, { detached: false, graceMs: 1000 });
  };

  try {
    child = spawn(shellBin, shellArgs, {
      cwd: sandbox.cwd,
      env: shellEnv,
      stdio: 'inherit',
      shell: false,
      windowsHide: false,
    });
    process.on('SIGTERM', forwardSignal);
    process.on('SIGHUP', forwardSignal);
    opts.signal?.addEventListener('abort', forwardSignal, { once: true });

    const exitCode = await new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('close', (code, sig) => {
        if (typeof code === 'number') resolve(code);
        else resolve(128 + (os.constants.signals[sig] || 15));
      });
    });

    return { exitCode };
  } finally {
    if (child && child.exitCode === null && child.signalCode === null) {
      terminateChildProcess(child, { detached: false, graceMs: 500 });
    }
    process.off('SIGTERM', forwardSignal);
    process.off('SIGHUP', forwardSignal);
    opts.signal?.removeEventListener('abort', forwardSignal);
    unregister();
  }
}
