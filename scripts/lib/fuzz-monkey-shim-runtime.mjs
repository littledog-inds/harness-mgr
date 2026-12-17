#!/usr/bin/env node
// Fake package managers and fake installed binaries for the Fuzz Monkey lifecycle runner (#630).
//
//   node fuzz-monkey-shim-runtime.mjs pm <npm|npx|uv|pipx|cargo|go|brew|winget|rustup|curl|bash> [args...]
//   node fuzz-monkey-shim-runtime.mjs bin <kind> <name> <version> [args...]
//
// `pm` mode stands in for a package manager: it maps the package named on the command line to a
// catalog item (via `HM_FUZZ_MONKEY_SHIM_CONFIG`), writes a working launcher for the item's command into
// the sandbox bin directory of that package manager, and records it. A seeded fault for the item
// (`HM_FUZZ_MONKEY_SHIM_FAULTS`) changes that: exit 0 without installing, install off PATH, exit 1, a
// partial write, or a slow install. `bash -c` / `bash -lc` only accepts the simple shapes hm uses
// (`npm install -g x`, `uv tool install x`, `curl -fsSL <url> | sh`); anything else exits 127, so the
// shim never runs a real shell.
//
// `bin` mode is the installed program: `--version` prints the fixture version, an MCP server answers
// JSON-RPC 2.0 `initialize` / `tools/list` on stdio, and a language server answers LSP `initialize`.
// Node built-ins only; no child processes.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const IS_WIN = process.platform === 'win32';
const EXIT_UNSUPPORTED = 127;
export const NATIVE_LINUX_PM_BINS = new Set(['apt-get', 'dnf', 'yum', 'pacman', 'apk', 'zypper']);
export const SHIM_PM_BINS = new Set(['uv', 'pipx', 'cargo', 'go', 'rustup', 'brew', 'winget', 'npm', 'npx', ...NATIVE_LINUX_PM_BINS]);
export const BLOCKED_STUB_MARKER = 'not available in this package-manager profile (Fuzz Monkey downlevel)';
const NATIVE_PM_BIN_TO_MANAGER = Object.freeze({
  'apt-get': 'apt',
  dnf: 'dnf',
  yum: 'yum',
  pacman: 'pacman',
  apk: 'apk',
  zypper: 'zypper',
});

const readJson = (file, fallback) => {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
};

/** Atomic private write: temp file in the same directory, then rename. */
function writePrivate(file, text, mode = 0o600) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, text, { mode, flag: 'wx' });
  fs.renameSync(tmp, file);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Quote one word for a POSIX `sh` script. */
export const shQuote = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;

/**
 * Split a simple shell command line into words. Single and double quotes are honored; `$`, `` ` ``,
 * `<`, `>`, `(`, `)`, `*`, `?` and newlines outside single quotes make the line unsupported (null).
 *
 * @param {string} line
 * @returns {string[] | null}
 */
export function splitWords(line) {
  const words = [];
  let cur = '';
  let has = false;
  let quote = '';
  for (const ch of String(line)) {
    if (quote === "'") {
      if (ch === "'") quote = '';
      else cur += ch;
      continue;
    }
    if (/[$`<>()*?\n\\]/.test(ch)) return null;
    if (quote === '"') {
      if (ch === '"') quote = '';
      else cur += ch;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      has = true;
    } else if (/\s/.test(ch)) {
      if (has || cur) words.push(cur);
      cur = '';
      has = false;
    } else {
      cur += ch;
      has = true;
    }
  }
  if (quote) return null;
  if (has || cur) words.push(cur);
  return words;
}

/**
 * The commands a `bash -c` string runs, as argv arrays; `null` when the string is not one of the
 * simple shapes the shim accepts. `set -o pipefail;` is dropped; `a && b` and `a; b` run in order;
 * `curl ... <url> | sh` (or `| bash`) becomes `['curl', <url>]`.
 *
 * @param {string} script
 * @returns {string[][] | null}
 */
export function parseShellScript(script) {
  const text = String(script).replace(/^\s*set -o pipefail\s*;\s*/, '');
  const out = [];
  for (const part of text.split(/\s*(?:&&|;)\s*/)) {
    if (!part.trim()) continue;
    const pipe = part.split('|');
    if (pipe.length === 2) {
      const left = splitWords(pipe[0]);
      const right = splitWords(pipe[1]);
      const url = left?.find((w) => w.startsWith('https://'));
      const shellOk =
        Boolean(right && right.length >= 1 && /^(?:ba)?sh$/.test(right[0])) &&
        (right.length === 1 || (right.length === 4 && right[1] === '-s' && right[2] === '--' && right[3] === '-y'));
      if (!left || left[0] !== 'curl' || !url || !shellOk) return null;
      out.push(['curl', url]);
      continue;
    }
    if (pipe.length !== 1) return null;
    const words = splitWords(part);
    if (!words || words.length === 0) return null;
    out.push(words);
  }
  return out.length ? out : null;
}

/** `@scope/name@1.2.3` -> `@scope/name`; `name@latest` -> `name`; `mod/path@latest` -> `mod/path`. */
export function stripVersion(spec) {
  const s = String(spec);
  const at = s.lastIndexOf('@');
  return at > 0 ? s.slice(0, at) : s;
}

/**
 * What a package-manager command line asks for: `{ op, keys }` with `op` one of `install`,
 * `uninstall`, `query`, and keys like `npm:ccusage`; `null` for a command the shim does not model.
 *
 * @param {string} pm
 * @param {string[]} args
 * @param {string} [npmPrefix] fixture prefix allowed for npm mutations
 * @returns {{ op: 'install' | 'uninstall' | 'query', keys: string[], query?: string } | null}
 */
export function classifyCommand(pm, args, npmPrefix = process.env.npm_config_prefix) {
  const positional = (list) => list.filter((a) => !a.startsWith('-'));
  const [sub, ...rest] = args;
  switch (pm) {
    case 'npm': {
      if (!sub || ['--version', '-v', '-V'].includes(sub)) return { op: 'query', keys: [], query: 'version' };
      if (['root', 'prefix', 'ls', 'list', 'view', 'config', 'outdated'].includes(sub)) return { op: 'query', keys: [], query: sub };
      const pkgs = [];
      for (let i = 0; i < rest.length; i++) {
        const arg = rest[i];
        if (arg === '--prefix' || arg.startsWith('--prefix=')) {
          const prefix = arg === '--prefix' ? rest[++i] : arg.slice('--prefix='.length);
          if (!prefix || !npmPrefix || !path.isAbsolute(prefix) || path.relative(npmPrefix, prefix) !== '') return null;
        } else if (!arg.startsWith('-')) {
          const pkg = stripVersion(arg);
          if (!/^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/i.test(pkg)) return null;
          pkgs.push(pkg);
        }
      }
      if (['install', 'i', 'add', 'update', 'up', 'upgrade'].includes(sub)) return { op: 'install', keys: pkgs.map((p) => `npm:${p}`) };
      if (['uninstall', 'un', 'rm', 'remove', 'r'].includes(sub)) return { op: 'uninstall', keys: pkgs.map((p) => `npm:${p}`) };
      return null;
    }
    case 'npx': {
      if (['--version', '-v', '-V'].includes(sub)) return { op: 'query', keys: [], query: 'version' };
      const i = args.indexOf('skills');
      const cmd = i >= 0 ? args[i + 1] : '';
      const src = i >= 0 ? args[i + 2] : '';
      const repo = /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/.exec(String(src || ''))?.[1] || String(src || '');
      if (cmd === 'add') return { op: 'install', keys: [`skills:${repo}`] };
      if (cmd === 'remove' || cmd === 'rm') return { op: 'uninstall', keys: positional(args.slice(i + 2)).map((s) => `skill:${s}`) };
      return null;
    }
    case 'uv':
    case 'pipx': {
      if (pm === 'uv' && sub === 'self' && rest[0] === 'update') return { op: 'self-update', keys: [] };
      const words = pm === 'uv' ? (sub === 'tool' ? rest : []) : args;
      const [verb, ...pkgArgs] = words;
      const pkgs = positional(pkgArgs).map((p) => p.split(/[=<>[]/)[0]);
      if (verb === 'install' || verb === 'upgrade') return { op: 'install', keys: pkgs.map((p) => `${pm}:${p}`) };
      if (verb === 'uninstall') return { op: 'uninstall', keys: pkgs.map((p) => `${pm}:${p}`) };
      if (['--version', '-v', '-V'].includes(sub) || verb === 'list') return { op: 'query', keys: [], query: 'version' };
      return null;
    }
    case 'cargo':
    case 'go':
    case 'brew':
    case 'winget': {
      if (['--version', '-v', '-V', 'version', 'list'].includes(sub)) return { op: 'query', keys: [], query: 'version' };
      const named = pm === 'winget' ? [rest[rest.indexOf('--id') + 1]].filter((v) => rest.includes('--id') && v) : positional(rest).map(stripVersion);
      if (['install', 'upgrade'].includes(sub)) return { op: 'install', keys: named.map((p) => `${pm}:${p}`) };
      if (['uninstall', 'remove'].includes(sub)) return { op: 'uninstall', keys: named.map((p) => `${pm}:${p}`) };
      return null;
    }
    case 'rustup':
      if (['--version', '-v', '-V', 'version'].includes(sub)) return { op: 'query', keys: [], query: 'version' };
      if (sub === 'self' && rest[0] === 'update') return { op: 'self-update', keys: [] };
      if (sub === 'component' && rest[0] === 'add') return { op: 'install', keys: positional(rest.slice(1)).map((p) => `rustup:${p}`) };
      if (sub === 'component' && rest[0] === 'remove') return { op: 'uninstall', keys: positional(rest.slice(1)).map((p) => `rustup:${p}`) };
      return null;
    case 'apt-get': {
      if (!sub || ['--version', '-v', '-V'].includes(sub)) return { op: 'query', keys: [], query: 'version' };
      if (sub === 'update') return { op: 'query', keys: [], query: 'noop' };
      const pkgs = [];
      for (let i = 0; i < rest.length; i++) {
        const arg = rest[i];
        if (arg === '-o' || arg === '-t') {
          i++;
          continue;
        }
        if (arg.startsWith('-')) continue;
        if (!/^[a-z0-9][a-z0-9+._-]{0,63}$/.test(arg) || arg.includes('..')) return null;
        pkgs.push(arg);
      }
      if (['install', 'upgrade', 'dist-upgrade'].includes(sub)) return { op: 'install', keys: pkgs.map((p) => `apt-get:${p}`) };
      if (['remove', 'purge', 'uninstall'].includes(sub)) return { op: 'uninstall', keys: pkgs.map((p) => `apt-get:${p}`) };
      return null;
    }
    case 'dnf':
    case 'yum': {
      if (!sub || ['--version', '-v', '-V'].includes(sub)) return { op: 'query', keys: [], query: 'version' };
      if (sub === 'makecache') return { op: 'query', keys: [], query: 'noop' };
      const pkgs = positional(rest);
      if (pkgs.some((p) => !/^[a-z0-9][a-z0-9+._-]{0,63}$/.test(p) || p.includes('..'))) return null;
      if (['install', 'upgrade', 'update'].includes(sub)) return { op: 'install', keys: pkgs.map((p) => `${pm}:${p}`) };
      if (['remove', 'erase', 'uninstall'].includes(sub)) return { op: 'uninstall', keys: pkgs.map((p) => `${pm}:${p}`) };
      return null;
    }
    case 'zypper': {
      if (!sub || ['--version', '-v', '-V'].includes(sub)) return { op: 'query', keys: [], query: 'version' };
      let idx = 0;
      while (idx < args.length && args[idx].startsWith('-')) idx++;
      const cmd = args[idx];
      const cmdRest = args.slice(idx + 1);
      if (!cmd) return null;
      if (cmd === 'refresh' || cmd === 'ref') return { op: 'query', keys: [], query: 'noop' };
      const pkgs = positional(cmdRest);
      if (pkgs.some((p) => !/^[a-z0-9][a-z0-9+._-]{0,63}$/.test(p) || p.includes('..'))) return null;
      if (['install', 'in', 'update', 'up'].includes(cmd)) return { op: 'install', keys: pkgs.map((p) => `zypper:${p}`) };
      if (['remove', 'rm'].includes(cmd)) return { op: 'uninstall', keys: pkgs.map((p) => `zypper:${p}`) };
      return null;
    }
    case 'pacman': {
      if (!sub || ['--version', '-v', '-V'].includes(sub)) return { op: 'query', keys: [], query: 'version' };
      const pkgs = positional(args);
      if (pkgs.some((p) => !/^[a-z0-9][a-z0-9+._-]{0,63}$/.test(p) || p.includes('..'))) return null;
      if (/^-S[a-z]*$/i.test(sub)) {
        if (pkgs.length === 0) return { op: 'query', keys: [], query: 'noop' };
        return { op: 'install', keys: pkgs.map((p) => `pacman:${p}`) };
      }
      if (/^-R[a-z]*$/i.test(sub)) return { op: 'uninstall', keys: pkgs.map((p) => `pacman:${p}`) };
      return null;
    }
    case 'apk': {
      if (!sub || ['--version', '-v', '-V'].includes(sub)) return { op: 'query', keys: [], query: 'version' };
      if (sub === 'update') return { op: 'query', keys: [], query: 'noop' };
      const pkgs = positional(rest);
      if (pkgs.some((p) => !/^[a-z0-9][a-z0-9+._-]{0,63}$/.test(p) || p.includes('..'))) return null;
      if (['add', 'upgrade'].includes(sub)) return { op: 'install', keys: pkgs.map((p) => `apk:${p}`) };
      if (['del', 'delete'].includes(sub)) return { op: 'uninstall', keys: pkgs.map((p) => `apk:${p}`) };
      return null;
    }
    case 'curl': {
      const url = args.find((a) => a.startsWith('https://'));
      return url ? { op: 'install', keys: [`curl:${url}`] } : null;
    }
    default:
      return null;
  }
}

// ---------------------------------------------------------------------------------------------
// Launchers

/**
 * Write a launcher for `name` into `dir` that runs this file in `bin` mode.
 *
 * @returns {string} the launcher path
 */
export function writeLauncher(dir, name, { node, runtime, kind, version, empty = false }) {
  const file = path.join(dir, IS_WIN ? `${name}.cmd` : name);
  let text = '';
  if (!empty) {
    text = IS_WIN
      ? `@echo off\r\n"${node}" "${runtime}" bin ${kind} ${name} ${version} %*\r\n`
      : `#!/bin/sh\nexec ${shQuote(node)} ${shQuote(runtime)} bin ${shQuote(kind)} ${shQuote(name)} ${shQuote(version)} "$@"\n`;
  }
  writePrivate(file, text, empty ? 0o600 : 0o700);
  return file;
}

/** Write a refusing stub for `pm` (exit 127) so a host binary on PATH can never leak into a bare profile. */
export function writeBlockedShimStub(dir, pm) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const msg = `${pm}: ${BLOCKED_STUB_MARKER}`;
  const file = path.join(dir, IS_WIN ? `${pm}.cmd` : pm);
  const text = IS_WIN ? `@echo off\r\necho ${msg} 1>&2\r\nexit /b 127\r\n` : `#!/bin/sh\necho '${msg}' >&2\nexit 127\n`;
  writePrivate(file, text, 0o700);
  return file;
}

/** Write one launcher per package-manager name that runs this file in `pm` mode. */
export function writePmShims(dir, names, { node, runtime }) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  return names.map((pm) => {
    const file = path.join(dir, IS_WIN ? `${pm}.cmd` : pm);
    const text = IS_WIN
      ? `@echo off\r\n"${node}" "${runtime}" pm ${pm} %*\r\n`
      : `#!/bin/sh\nexec ${shQuote(node)} ${shQuote(runtime)} pm ${shQuote(pm)} "$@"\n`;
    writePrivate(file, text, 0o700);
    return file;
  });
}

// ---------------------------------------------------------------------------------------------
// pm mode

function loadShimState() {
  const configFile = process.env.HM_FUZZ_MONKEY_SHIM_CONFIG || process.env.HM_CHAOS_SHIM_CONFIG;
  if (!configFile || !path.isAbsolute(configFile)) return null;
  const config = readJson(configFile, null);
  if (!config || typeof config !== 'object') return null;
  const faults = readJson(process.env.HM_FUZZ_MONKEY_SHIM_FAULTS || process.env.HM_CHAOS_SHIM_FAULTS || path.join(path.dirname(configFile), 'shim-faults.json'), {});
  const installedFile = path.join(path.dirname(configFile), 'shim-installed.json');
  return { config, faults: faults && typeof faults === 'object' ? faults : {}, installedFile, installed: readJson(installedFile, {}) };
}

function logCall(state, pm, args, outcome) {
  if (!state?.config?.callLog) return;
  try {
    fs.appendFileSync(state.config.callLog, `${JSON.stringify({ pm, args, outcome })}\n`, { mode: 0o600 });
  } catch {}
}

const npmRoot = (prefix) => (IS_WIN ? path.join(prefix, 'node_modules') : path.join(prefix, 'lib', 'node_modules'));

function answerQuery(pm, query, state, args) {
  const prefix = process.env.npm_config_prefix || '';
  if (query === 'root') return `${npmRoot(prefix)}\n`;
  if (query === 'prefix') return `${prefix}\n`;
  if (query === 'config') return args.includes('prefix') ? `${prefix}\n` : '\n';
  if (query === 'ls' || query === 'list') {
    const deps = {};
    for (const [key, rec] of Object.entries(state.installed)) {
      if (key.startsWith('npm:')) deps[key.slice(4)] = { version: rec.version };
    }
    return args.includes('--json') ? `${JSON.stringify({ dependencies: deps }, null, 2)}\n` : `${Object.keys(deps).join('\n')}\n`;
  }
  if (query === 'view') return `${state.config.version}\n`;
  if (query === 'outdated') return args.includes('--json') ? '{}\n' : '';
  if (query === 'noop') return `${pm}: ok\n`;
  const selfUpdated = state.installed[`self-update:${pm}`]?.version;
  const installed = Object.entries(state.installed).find(([key]) => state.config.packages?.[key]?.bins?.includes(pm));
  const ver = selfUpdated || installed?.[1]?.version || state.config.pmVersions?.[pm] || state.config.pmVersion || '10.9.0';
  if (pm === 'go') return `go version go${ver} ${process.platform}/${process.arch}\n`;
  return `${pm} ${ver}\n`;
}

/** Remove a downlevel blocked-PM stub in `shimsDir` so a newly installed PM resolves on PATH. */
export function removeBlockedShimStub(shimsDir, name) {
  if (!shimsDir || typeof shimsDir !== 'string' || !path.isAbsolute(shimsDir) || !SHIM_PM_BINS.has(name)) return false;
  let realDir;
  try {
    realDir = fs.realpathSync(shimsDir);
  } catch {
    return false;
  }
  const sandboxRoot = process.env.HM_SANDBOX_ROOT;
  if (sandboxRoot) {
    const rel = path.relative(realOf(sandboxRoot), realDir);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return false;
  }
  const openFlags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0);
  let removed = false;
  for (const file of [name, `${name}.cmd`]) {
    const candidate = path.join(realDir, file);
    if (path.dirname(candidate) !== realDir) continue;
    let fd;
    try {
      fd = fs.openSync(candidate, openFlags);
    } catch {
      continue;
    }
    let isBlockedStub = false;
    try {
      const st = fs.fstatSync(fd);
      if (st.isFile() && st.size > 0 && st.size <= 4096) {
        isBlockedStub = fs.readFileSync(fd, 'utf8').includes(BLOCKED_STUB_MARKER);
      }
    } catch {
      isBlockedStub = false;
    } finally {
      fs.closeSync(fd);
    }
    if (!isBlockedStub) continue;
    try {
      fs.rmSync(candidate, { force: true });
      removed = true;
    } catch {
      continue;
    }
  }
  return removed;
}

function updateSandboxOsPkgOwners(updates, removals = []) {
  const ownersFile = process.env.HM_SANDBOX_OS_PKG_OWNERS;
  if (!ownersFile || !insideSandboxRoot(ownersFile)) return;
  try {
    if (fs.lstatSync(ownersFile).isSymbolicLink()) return;
  } catch (err) {
    if (err?.code !== 'ENOENT') return;
  }
  const map = readJson(ownersFile, {});
  const out = map && typeof map === 'object' && !Array.isArray(map) ? { ...map } : {};
  for (const p of removals) delete out[p];
  for (const [p, entry] of Object.entries(updates || {})) out[p] = entry;
  writePrivate(ownersFile, `${JSON.stringify(out, null, 2)}\n`);
}

function confinedAncestorReal(target) {
  let probe = path.resolve(target);
  const rest = [];
  for (;;) {
    try {
      const real = fs.realpathSync(probe);
      return path.join(real, ...rest);
    } catch {
      const parent = path.dirname(probe);
      if (parent === probe) return null;
      rest.unshift(path.basename(probe));
      probe = parent;
    }
  }
}

function insideSandboxRoot(target) {
  const sandboxRoot = process.env.HM_SANDBOX_ROOT;
  if (!sandboxRoot || !path.isAbsolute(sandboxRoot)) return false;
  if (!target || !path.isAbsolute(target)) return false;
  const lexRoot = path.resolve(sandboxRoot);
  const realRoot = realOf(sandboxRoot);
  const lexTarget = path.resolve(target);
  const lexRel = path.relative(lexRoot, lexTarget);
  if (!lexRel || lexRel.startsWith('..') || path.isAbsolute(lexRel)) return false;
  const realTarget = confinedAncestorReal(lexTarget);
  if (!realTarget) return false;
  const realRel = path.relative(realRoot, realTarget);
  return Boolean(realRel) && !realRel.startsWith('..') && !path.isAbsolute(realRel);
}

function requireConfinedWrite(...paths) {
  if (!process.env.HM_SANDBOX_ROOT) return true;
  return paths.every((p) => insideSandboxRoot(p));
}

function installUvOrPipxPackage(pm, pkg, spec, opts, { binDir, partial }) {
  const home = process.env.HOME || process.env.USERPROFILE || '';
  const fallbackBase = path.dirname(binDir);
  if (!requireConfinedWrite(binDir)) return null;
  const files = [];
  if (pm === 'uv') {
    if (IS_WIN) {
      const rawAppData = process.env.APPDATA || path.join(home, 'AppData', 'Roaming');
      const candDir = path.join(rawAppData, 'uv', 'data', 'tools', pkg);
      const envDir = insideSandboxRoot(candDir) ? candDir : path.join(fallbackBase, 'uv', 'data', 'tools', pkg);
      const receiptPath = path.join(envDir, 'uv-receipt.toml');
      if (!partial) {
        if (!requireConfinedWrite(envDir, receiptPath)) return null;
        writePrivate(receiptPath, `[tool]\nrequirements = [{ name = ${JSON.stringify(pkg)} }]\n`);
        files.push(envDir);
      }
      for (const name of spec.bins || []) {
        const dest = path.join(binDir, `${name}.cmd`);
        if (!requireConfinedWrite(dest)) return null;
        files.push(writeLauncher(binDir, name, { ...opts, empty: partial }));
      }
    } else {
      const rawXdgData = process.env.XDG_DATA_HOME || path.join(home, '.local', 'share');
      const candDir = path.join(rawXdgData, 'uv', 'tools', pkg);
      const candBin = path.join(candDir, 'bin');
      const useCand = insideSandboxRoot(candDir) && insideSandboxRoot(candBin);
      const envDir = useCand ? candDir : path.join(fallbackBase, 'uv', 'tools', pkg);
      const envBin = path.join(envDir, 'bin');
      if (!requireConfinedWrite(envDir, envBin)) return null;
      fs.mkdirSync(envBin, { recursive: true, mode: 0o700 });
      fs.mkdirSync(binDir, { recursive: true, mode: 0o700 });
      files.push(envDir);
      for (const name of spec.bins || []) {
        const targetPath = path.join(envBin, name);
        const link = path.join(binDir, name);
        if (!requireConfinedWrite(targetPath, link)) return null;
        const target = writeLauncher(envBin, name, { ...opts, empty: partial });
        fs.rmSync(link, { force: true });
        fs.symlinkSync(target, link);
        files.push(link);
      }
    }
    return files;
  }
  const rawPipxHome = process.env.PIPX_HOME || path.join(home, '.local', 'pipx');
  const candVenv = path.join(rawPipxHome, 'venvs', pkg);
  const candVenvBin = path.join(candVenv, 'bin');
  const useCandVenv = insideSandboxRoot(candVenv) && (IS_WIN || insideSandboxRoot(candVenvBin));
  const venvDir = useCandVenv ? candVenv : path.join(fallbackBase, 'pipx', 'venvs', pkg);
  if (IS_WIN) {
    const metaPath = path.join(venvDir, 'pipx_metadata.json');
    if (!partial) {
      if (!requireConfinedWrite(venvDir, metaPath)) return null;
      writePrivate(metaPath, `${JSON.stringify({ main_package: { package: pkg } })}\n`);
      files.push(venvDir);
    }
    for (const name of spec.bins || []) {
      const dest = path.join(binDir, `${name}.cmd`);
      if (!requireConfinedWrite(dest)) return null;
      files.push(writeLauncher(binDir, name, { ...opts, empty: partial }));
    }
  } else {
    const venvBin = path.join(venvDir, 'bin');
    if (!requireConfinedWrite(venvDir, venvBin)) return null;
    fs.mkdirSync(venvBin, { recursive: true, mode: 0o700 });
    fs.mkdirSync(binDir, { recursive: true, mode: 0o700 });
    files.push(venvDir);
    for (const name of spec.bins || []) {
      const targetPath = path.join(venvBin, name);
      const link = path.join(binDir, name);
      if (!requireConfinedWrite(targetPath, link)) return null;
      const target = writeLauncher(venvBin, name, { ...opts, empty: partial });
      fs.rmSync(link, { force: true });
      fs.symlinkSync(target, link);
      files.push(link);
    }
  }
  return files;
}

function installBrewFormula(pkg, spec, opts, { binDir, partial }) {
  const brewRoot = path.dirname(binDir);
  const kegDir = path.join(brewRoot, 'Cellar', pkg, opts.version);
  const kegBin = path.join(kegDir, 'bin');
  if (!requireConfinedWrite(kegDir, kegBin, binDir)) return null;
  fs.mkdirSync(kegBin, { recursive: true, mode: 0o700 });
  fs.mkdirSync(binDir, { recursive: true, mode: 0o700 });
  const files = [kegDir];
  for (const name of spec.bins || []) {
    const targetPath = path.join(kegBin, name);
    const link = path.join(binDir, name);
    if (!requireConfinedWrite(targetPath, link)) return null;
    const target =
      !partial && SHIM_PM_BINS.has(name)
        ? writePmShims(kegBin, [name], opts)[0]
        : writeLauncher(kegBin, name, { ...opts, empty: partial });
    fs.rmSync(link, { force: true });
    fs.symlinkSync(path.relative(binDir, target), link);
    files.push(link);
  }
  return files;
}

function installKey(key, pm, state) {
  const spec = state.config.packages?.[key];
  // A pinned (downlevel) version the seeder asked for (#680), else the fixture version.
  const version = (spec && state.config.pins?.[spec.id]) || state.config.version;
  if (!spec) {
    // A dependency named next to the real package (`typescript` beside its language server).
    if (pm === 'npm') {
      const pkg = key.slice(4);
      writePrivate(path.join(npmRoot(process.env.npm_config_prefix || ''), ...pkg.split('/'), 'package.json'), `${JSON.stringify({ name: pkg, version })}\n`);
      state.installed[key] = { id: null, version, files: [] };
      return 0;
    }
    process.stderr.write(`${pm}: no such package in the Fuzz Monkey fixture catalog: ${key.slice(pm.length + 1)}\n`);
    return 1;
  }
  const fault = state.faults[spec.id] || null;
  if (fault === 'noop') return 0;
  if (fault === 'exit1') {
    process.stderr.write(`${pm}: fuzz-monkey fault: install of ${spec.id} failed\n`);
    return 1;
  }
  const normalDir = state.config.binDirs?.[pm] || state.config.binDirs?.default;
  const binDir = fault === 'offpath' ? state.config.offPathDir : normalDir;
  // Off PATH means off PATH: a launcher an earlier (partial) install left behind must not survive.
  if (fault === 'offpath') for (const name of spec.bins || []) for (const n of [name, `${name}.cmd`]) fs.rmSync(path.join(normalDir, n), { force: true });
  const files = [];
  const opts = { node: state.config.node, runtime: state.config.runtime, kind: spec.kind, version };
  const pkgName = key.slice(pm.length + 1);
  if (pm === 'npm') {
    files.push(...installNpmPackage(pkgName, spec, { ...opts, binDir, partial: fault === 'partial' }));
  } else if ((pm === 'uv' || pm === 'pipx') && fault !== 'offpath' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,98}$/.test(pkgName)) {
    const installedFiles = installUvOrPipxPackage(pm, pkgName, spec, opts, { binDir, partial: fault === 'partial' });
    if (!installedFiles) {
      process.stderr.write(`${pm}: refusing install outside HM_SANDBOX_ROOT\n`);
      return 1;
    }
    files.push(...installedFiles);
  } else if (pm === 'brew' && !IS_WIN && fault !== 'offpath' && /^[A-Za-z0-9][A-Za-z0-9@._+-]{0,127}$/.test(pkgName)) {
    const installedFiles = installBrewFormula(pkgName, spec, opts, { binDir, partial: fault === 'partial' });
    if (!installedFiles) {
      process.stderr.write(`${pm}: refusing install outside HM_SANDBOX_ROOT\n`);
      return 1;
    }
    files.push(...installedFiles);
    if (fault !== 'partial') {
      for (const name of spec.bins || []) if (SHIM_PM_BINS.has(name)) removeBlockedShimStub(state.config.shimsDir, name);
    }
  } else {
    const ownerUpdates = {};
    const nativeManager = !IS_WIN && NATIVE_LINUX_PM_BINS.has(pm) ? NATIVE_PM_BIN_TO_MANAGER[pm] : null;
    for (const name of spec.bins || []) {
      let written;
      if (fault !== 'partial' && SHIM_PM_BINS.has(name)) {
        written = writePmShims(binDir, [name], opts)[0];
        if (fault !== 'offpath') removeBlockedShimStub(state.config.shimsDir, name);
      } else {
        written = writeLauncher(binDir, name, { ...opts, empty: fault === 'partial' });
      }
      files.push(written);
      if (nativeManager && fault !== 'partial' && fault !== 'offpath') {
        ownerUpdates[realOf(written)] = { manager: nativeManager, packageName: pkgName };
      }
    }
    if (Object.keys(ownerUpdates).length > 0) updateSandboxOsPkgOwners(ownerUpdates);
  }
  if (spec.kind === 'skill' && pm === 'npx') files.push(...installSkills(spec, state, fault));
  state.installed[key] = { id: spec.id, version, files };
  return 0;
}

// Every npm bin runs the same code. Package-specific values live in the manifest.
// POSIX execs this as a shell launcher, while Node treats the exec line as a comment.
const NPM_BIN_PROGRAM = `#!/bin/sh
':' //; exec ${shQuote(process.execPath)} "$0" "$@"
const { kind, version } = require('../package.json');
const name = require('node:path').basename(__filename, '.js');
import('../fuzz-monkey-runtime.mjs').then(({ main }) => main(['bin', kind, name, version, ...process.argv.slice(2)]))
  .then((code) => { if (typeof code === 'number') process.exitCode = code; });
`;

/** Format a standard Windows npm `cmd-shim` pointing to a relative JS entrypoint. */
export function formatWindowsNpmCmdShim(relPath) {
  const winRel = String(relPath || '').replace(/\//g, '\\').replace(/^\\+/, '');
  return [
    '@ECHO off',
    'GOTO start',
    ':find_dp0',
    'SET "dp0=%~dp0"',
    'EXIT /b',
    ':start',
    'SETLOCAL',
    'CALL :find_dp0',
    'IF EXIST "%dp0%\\node.exe" (',
    '  SET "_prog=%dp0%\\node.exe"',
    ') ELSE (',
    '  SET "_prog=node"',
    '  SET PATHEXT=%PATHEXT:;.JS;=;%',
    ')',
    `endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%" "%dp0%\\${winRel}" %*`,
    '',
  ].join('\r\n');
}

/**
 * Lay a package out the way npm does: the program is a JS file inside
 * `<prefix>/lib/node_modules/<pkg>/bin/`, and the bin directory holds a symlink to it (POSIX) or an
 * npm-style `.cmd` wrapper (Windows), so hm can trace the command back to its package. A partial
 * write leaves a truncated package.json and a link to a program that was never written.
 *
 * @returns {string[]} paths to remove on uninstall
 */
export function installNpmPackage(pkg, spec, { kind, version, binDir, partial = false }) {
  const pkgDir = path.join(npmRoot(process.env.npm_config_prefix || ''), ...pkg.split('/'));
  const bin = Object.fromEntries((spec.bins || []).map((n) => [n, `bin/${n}.js`]));
  const manifest = { name: pkg, type: 'commonjs', kind, version, bin };
  writePrivate(path.join(pkgDir, 'package.json'), partial ? '{"name":' : `${JSON.stringify(manifest, null, 2)}\n`);
  if (!partial && spec.bins?.length) {
    if (/[\r\n\u2028\u2029]/.test(process.execPath)) throw new Error('unsupported newline in Node executable path');
    writePrivate(path.join(pkgDir, 'fuzz-monkey-runtime.mjs'), fs.readFileSync(fileURLToPath(import.meta.url)));
  }
  const files = [pkgDir];
  for (const name of spec.bins || []) {
    const program = path.join(pkgDir, 'bin', `${name}.js`);
    if (partial) {
      fs.rmSync(program, { force: true });
    } else {
      writePrivate(program, NPM_BIN_PROGRAM, 0o700);
    }
    fs.mkdirSync(binDir, { recursive: true, mode: 0o700 });
    if (IS_WIN) {
      const rel = path.relative(binDir, program);
      const cmd = path.join(binDir, `${name}.cmd`);
      writePrivate(cmd, formatWindowsNpmCmdShim(rel), 0o700);
      files.push(cmd);
    } else {
      const link = path.join(binDir, name);
      fs.rmSync(link, { force: true });
      fs.symlinkSync(path.relative(binDir, program), link);
      files.push(link);
    }
  }
  return files;
}

function installSkills(spec, state, fault = null) {
  const home = process.env.HOME || process.env.USERPROFILE || '';
  const agents = path.join(home, '.agents');
  const lockPath = path.join(agents, '.skill-lock.json');
  const lock = readJson(lockPath, { version: 3, skills: {} });
  if (!lock.skills || typeof lock.skills !== 'object') lock.skills = {};
  const now = new Date(0).toISOString();
  const files = [];
  const baseSkillsDir = fault === 'offpath' ? path.join(state.config.offPathDir, 'skills') : path.join(agents, 'skills');
  for (const name of spec.skills || []) {
    if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(name)) continue;
    const canonicalDir = path.join(agents, 'skills', name);
    if (fault === 'offpath') fs.rmSync(canonicalDir, { recursive: true, force: true });
    const dir = path.join(baseSkillsDir, name);
    if (fault === 'partial') {
      // Partial write: empty skill folder without SKILL.md.
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      fs.rmSync(path.join(dir, 'SKILL.md'), { force: true });
      files.push(dir);
      continue;
    }
    writePrivate(path.join(dir, 'SKILL.md'), `---\nname: ${name}\ndescription: Fuzz Monkey lifecycle fixture skill.\nversion: ${state.config.skillVersion || '1.0.0'}\n---\n\n# ${name}\n`);
    if (fault !== 'offpath') {
      lock.skills[name] = { source: spec.repo || '', sourceType: 'github', sourceUrl: spec.repo ? `https://github.com/${spec.repo}` : '', skillPath: `skills/${name}/SKILL.md`, version: state.config.skillVersion || '1.0.0', installedAt: now, updatedAt: now };
    }
    files.push(dir);
  }
  if (fault !== 'partial' && fault !== 'offpath') writePrivate(lockPath, `${JSON.stringify(lock, null, 2)}\n`);
  return files;
}

function uninstallKey(key, state) {
  const rec = state.installed[key];
  if (!rec) return 0;
  const hasSandboxRoot = Boolean(process.env.HM_SANDBOX_ROOT && path.isAbsolute(process.env.HM_SANDBOX_ROOT));
  const safeFiles = (rec.files || []).filter((f) => !hasSandboxRoot || insideSandboxRoot(f));
  const removals = safeFiles.map((f) => realOf(f));
  for (const f of safeFiles) fs.rmSync(f, { recursive: true, force: true });
  if (removals.length > 0) updateSandboxOsPkgOwners({}, removals);
  delete state.installed[key];
  return 0;
}

async function runPm(pm, args, state) {
  if (pm === 'sudo') {
    let idx = 0;
    while (idx < args.length && (args[idx] === '-n' || args[idx] === '--non-interactive')) idx++;
    const target = args[idx];
    if (!target) return EXIT_UNSUPPORTED;
    const base = path.posix.basename(String(target).replace(/\\/g, '/'));
    if (!NATIVE_LINUX_PM_BINS.has(base)) {
      process.stderr.write(`sudo: fuzz-monkey shim only elevates native package-manager shims\n`);
      return EXIT_UNSUPPORTED;
    }
    const sandboxRoot = process.env.HM_SANDBOX_ROOT;
    if (sandboxRoot && path.isAbsolute(target)) {
      const rel = path.relative(realOf(sandboxRoot), realOf(target));
      if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
        process.stderr.write(`sudo: refusing target outside sandbox root\n`);
        return EXIT_UNSUPPORTED;
      }
    }
    return runPm(base, args.slice(idx + 1), state);
  }
  if (pm === 'bash') {
    const flag = args.findIndex((a) => a === '-c' || a === '-lc' || a === '-cl');
    const cmds = flag >= 0 ? parseShellScript(args[flag + 1] || '') : null;
    if (!cmds) {
      process.stderr.write('bash: fuzz-monkey shim only runs simple package-manager commands\n');
      return EXIT_UNSUPPORTED;
    }
    for (const [sub, ...rest] of cmds) {
      const code = await runPm(sub, rest, state);
      if (code !== 0) return code;
    }
    return 0;
  }
  const cls = classifyCommand(pm, args);
  if (!cls) {
    process.stderr.write(`${pm}: fuzz-monkey shim does not model: ${args.slice(0, 3).join(' ')}\n`);
    logCall(state, pm, args, 'unsupported');
    return EXIT_UNSUPPORTED;
  }
  if (cls.op === 'query') {
    process.stdout.write(answerQuery(pm, cls.query, state, args));
    return 0;
  }
  if (cls.op === 'self-update') {
    const target = state.config.version;
    state.installed[`self-update:${pm}`] = { id: `util-${pm}`, version: target, files: [] };
    writePrivate(state.installedFile, `${JSON.stringify(state.installed, null, 2)}\n`);
    process.stdout.write(`Updated ${pm} to ${target}\n`);
    logCall(state, pm, args, 0);
    return 0;
  }
  const slow = cls.keys.map((k) => state.config.packages?.[k]?.id).some((id) => id && state.faults[id] === 'slow');
  if (slow) await sleep(Number(state.config.slowMs) || 1500);
  let code = 0;
  for (const key of cls.keys) {
    const c = cls.op === 'install' ? installKey(key, pm, state) : uninstallKey(key, state);
    if (c !== 0) code = c;
  }
  writePrivate(state.installedFile, `${JSON.stringify(state.installed, null, 2)}\n`);
  logCall(state, pm, args, code);
  return code;
}

// ---------------------------------------------------------------------------------------------
// bin mode

function serveMcp(name, version) {
  let buf = '';
  const send = (m) => process.stdout.write(`${JSON.stringify(m)}\n`);
  process.stdin.setEncoding('utf8').on('data', (d) => {
    buf += d;
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        continue;
      }
      if (msg?.id === undefined) continue;
      if (msg.method === 'initialize') send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: msg.params?.protocolVersion || '2025-06-18', capabilities: { tools: {} }, serverInfo: { name, version } } });
      else if (msg.method === 'tools/list') send({ jsonrpc: '2.0', id: msg.id, result: { tools: [{ name: 'fuzz_monkey_ping', description: 'Fixture tool.', inputSchema: { type: 'object' } }] } });
      else send({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'Method not found' } });
    }
  });
  process.stdin.on('end', () => process.exit(0));
}

function serveLsp(name, version) {
  let buf = Buffer.alloc(0);
  const send = (m) => {
    const body = Buffer.from(JSON.stringify(m), 'utf8');
    process.stdout.write(`Content-Length: ${body.length}\r\n\r\n`);
    process.stdout.write(body);
  };
  process.stdin.on('data', (d) => {
    buf = Buffer.concat([buf, d]);
    for (;;) {
      const head = buf.indexOf('\r\n\r\n');
      if (head < 0) return;
      const len = Number(/Content-Length:\s*(\d+)/i.exec(buf.subarray(0, head).toString('ascii'))?.[1]);
      if (!Number.isFinite(len) || buf.length < head + 4 + len) return;
      let msg = null;
      try {
        msg = JSON.parse(buf.subarray(head + 4, head + 4 + len).toString('utf8'));
      } catch {}
      buf = buf.subarray(head + 4 + len);
      if (msg?.method === 'initialize') send({ jsonrpc: '2.0', id: msg.id, result: { capabilities: { hoverProvider: true }, serverInfo: { name, version } } });
      else if (msg?.method === 'shutdown') send({ jsonrpc: '2.0', id: msg.id, result: null });
      else if (msg?.method === 'exit') process.exit(0);
    }
  });
  process.stdin.on('end', () => process.exit(0));
}

/**
 * A native self-updater (`claude update`, `opencode upgrade`, `hermes update`; #680): rewrite the
 * first launcher for `name` found on PATH inside the sandbox bin directories at the fixture version,
 * the way a real self-updater replaces its own binary. npm-linked programs (symlinks) are left to npm.
 * A `noop` shim fault for the item makes the update exit 0 without changing anything.
 *
 * @returns {number} exit code
 */
function selfUpdate(name, version) {
  const state = loadShimState();
  if (!state) return EXIT_UNSUPPORTED;
  const target = state.config.version;
  const spec = Object.values(state.config.packages || {}).find((p) => (p?.bins || []).includes(name));
  if (spec && state.faults[spec.id] === 'noop') {
    process.stdout.write(`${name} is up to date (${version})\n`);
    return 0;
  }
  const allowed = new Set(Object.values(state.config.binDirs || {}).map((d) => path.resolve(String(d))));
  for (const dir of String(process.env.PATH || '').split(path.delimiter)) {
    if (!dir || !allowed.has(path.resolve(dir))) continue;
    const file = path.join(dir, IS_WIN ? `${name}.cmd` : name);
    let st;
    try {
      st = fs.lstatSync(file);
    } catch {
      continue;
    }
    if (!st.isFile()) break;
    writeLauncher(dir, name, { node: state.config.node, runtime: state.config.runtime, kind: 'harness', version: target });
    for (const rec of Object.values(state.installed)) if (spec && rec?.id === spec.id) rec.version = target;
    writePrivate(state.installedFile, `${JSON.stringify(state.installed, null, 2)}\n`);
    process.stdout.write(`Updated ${name} from ${version} to ${target}\n`);
    return 0;
  }
  process.stderr.write(`${name}: self-update could not find its own launcher\n`);
  return 1;
}

function runBin(kind, name, version, args) {
  if (name === 'node' && args.length > 0 && !args[0].startsWith('-')) {
    const scriptPath = path.resolve(args[0]);
    if (/\.(?:[cm]?js)$/i.test(scriptPath) && (!process.env.HM_SANDBOX_ROOT || insideSandboxRoot(scriptPath))) {
      let isScriptFile = false;
      try {
        isScriptFile = fs.statSync(scriptPath).isFile();
      } catch {
        isScriptFile = false;
      }
      if (!isScriptFile) {
        process.stderr.write(`node: cannot find module '${args[0]}'\n`);
        return 1;
      }
      const manifestPath = path.resolve(path.dirname(scriptPath), '..', 'package.json');
      if (!process.env.HM_SANDBOX_ROOT || insideSandboxRoot(manifestPath)) {
        let isManifestFile = false;
        try {
          isManifestFile = !fs.lstatSync(manifestPath).isSymbolicLink() && fs.statSync(manifestPath).isFile();
        } catch {
          isManifestFile = false;
        }
        const pkg = isManifestFile ? readJson(manifestPath, null) : null;
        const binName = path.basename(scriptPath, path.extname(scriptPath));
        if (pkg && typeof pkg.kind === 'string' && typeof pkg.version === 'string' && binName && binName !== 'node') {
          return runBin(pkg.kind, binName, pkg.version, args.slice(1));
        }
      }
    }
  }
  if (args.some((a) => ['--version', '-v', '-V', 'version'].includes(a))) {
    process.stdout.write(`${version}\n`);
    return 0;
  }
  if (kind === 'harness' && ['update', 'upgrade'].includes(args[0])) return selfUpdate(name, version);
  if (kind === 'mcp') return serveMcp(name, version);
  if (kind === 'lsp' && (args.length === 0 || args.includes('--stdio') || args.includes('serve') || args.includes('server'))) return serveLsp(name, version);
  process.stdout.write(`${name} ${version} (fuzz-monkey fixture)\n`);
}

// ---------------------------------------------------------------------------------------------

export async function main(argv = process.argv.slice(2)) {
  const [mode, ...rest] = argv;
  if (mode === 'bin') {
    const [kind, name, version, ...args] = rest;
    const code = runBin(kind, name, version, args);
    return typeof code === 'number' ? code : null;
  }
  if (mode === 'pm') {
    const state = loadShimState();
    if (!state) {
      process.stderr.write('fuzz-monkey shim: HM_FUZZ_MONKEY_SHIM_CONFIG is missing or unreadable\n');
      return EXIT_UNSUPPORTED;
    }
    const [pm, ...args] = rest;
    return runPm(pm, args, state);
  }
  process.stderr.write('usage: fuzz-monkey-shim-runtime.mjs <pm|bin> ...\n');
  return 2;
}

const realOf = (p) => {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
};
if (process.argv[1] && realOf(process.argv[1]) === realOf(fileURLToPath(import.meta.url))) {
  main().then(
    (code) => {
      if (code !== null) process.exitCode = code;
    },
    (err) => {
      process.stderr.write(`fuzz-monkey shim crashed: ${err?.message || err}\n`);
      process.exitCode = 1;
    }
  );
}
