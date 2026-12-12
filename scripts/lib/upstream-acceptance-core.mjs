// Pure helpers for the upstream harness acceptance job (#650): the harness table, parsers for each
// harness's own MCP list output, the verdict for one listing, argument parsing, and the report.
// The runner (scripts/upstream-harness-acceptance.mjs) does the process and file work.

import fs from 'node:fs';
import path from 'node:path';

import { stripAnsi } from '../../src/text.js';

/**
 * The real harnesses the job installs, and the non-interactive command that lists their MCP config.
 * Every list command here works without a login (checked in a scrubbed sandbox, no credentials).
 * `postinstall: true` marks a package whose own `node <file>` postinstall must run to place its
 * native binary; the runner installs with `--ignore-scripts` and runs only these vetted scripts.
 */
export const ACCEPTANCE_HARNESSES = Object.freeze([
  Object.freeze({ id: 'claude', pkg: '@anthropic-ai/claude-code', bin: 'claude', listArgs: Object.freeze(['mcp', 'list']), format: 'claude-text', postinstall: true }),
  Object.freeze({ id: 'codex', pkg: '@openai/codex', bin: 'codex', listArgs: Object.freeze(['mcp', 'list', '--json']), format: 'codex-json', postinstall: false }),
  Object.freeze({ id: 'gemini', pkg: '@google/gemini-cli', bin: 'gemini', listArgs: Object.freeze(['mcp', 'list']), format: 'gemini-text', postinstall: false }),
  Object.freeze({ id: 'opencode', pkg: 'opencode-ai', bin: 'opencode', listArgs: Object.freeze(['mcp', 'list']), format: 'opencode-text', postinstall: true }),
]);

export const ACCEPTANCE_HARNESS_IDS = Object.freeze(ACCEPTANCE_HARNESSES.map((h) => h.id));

export const EXIT_OK = 0;
export const EXIT_FAIL = 1;
export const EXIT_USAGE = 2;

export const HELP = `Usage: node scripts/upstream-harness-acceptance.mjs [options]

Installs the real claude, codex, gemini, and opencode CLIs into a throwaway sandbox HOME, runs
hm doctor --fix, hm install, and hm mcp sync there, then asks each harness to list its MCP servers.
Fails when a harness rejects a config hm wrote, drops a server, or changes a field.

Harness source (pick one; default --install):
  --install               npm install each harness (@latest) into the sandbox. Needs the network.
  --harness-prefix <dir>  Use an npm prefix where the harness packages are already installed.
  --from-path             Use the harness executables found on PATH (configs stay in the sandbox).

Options:
  --only <ids>            Comma-separated subset of: ${ACCEPTANCE_HARNESS_IDS.join(', ')}.
  --report <file.json>    Write the JSON report (mode 0600).
  --summary <file.md>     Append a Markdown summary (for example "$GITHUB_STEP_SUMMARY").
  --root <dir>            Create the sandbox under <dir> instead of the system temp directory.
  --keep                  Keep the sandbox directory and print its path.
  -h, --help              Show this help.

Exit codes: 0 pass, 1 a check failed, 2 usage error.
`;

/**
 * @param {string[]} argv
 * @returns {{ ok: true, help: boolean, source: 'install' | 'prefix' | 'path', prefix: string | null, only: string[], report: string | null, summary: string | null, root: string | null, keep: boolean } | { ok: false, error: string }}
 */
export function parseAcceptanceArgs(argv) {
  const out = { help: false, sources: /** @type {string[]} */ ([]), prefix: null, only: [...ACCEPTANCE_HARNESS_IDS], report: null, summary: null, root: null, keep: false };
  const valueFlags = new Set(['--harness-prefix', '--only', '--report', '--summary', '--root']);
  for (let i = 0; i < argv.length; i++) {
    let arg = String(argv[i]);
    let value = null;
    const eq = arg.indexOf('=');
    if (arg.startsWith('--') && eq > 2) {
      value = arg.slice(eq + 1);
      arg = arg.slice(0, eq);
    }
    if (valueFlags.has(arg)) {
      if (value === null) {
        if (i + 1 >= argv.length || String(argv[i + 1]).startsWith('-')) return { ok: false, error: `${arg} needs a value` };
        value = String(argv[++i]);
      }
      if (!value.trim() || value.includes('\0')) return { ok: false, error: `${arg} needs a non-empty value` };
    } else if (value !== null) {
      return { ok: false, error: `Unknown option: ${arg.slice(0, 60)}` };
    }
    if (arg === '-h' || arg === '--help') out.help = true;
    else if (arg === '--keep') out.keep = true;
    else if (arg === '--install') out.sources.push('install');
    else if (arg === '--from-path') out.sources.push('path');
    else if (arg === '--harness-prefix') {
      out.sources.push('prefix');
      out.prefix = value;
    } else if (arg === '--only') {
      const ids = [...new Set(String(value).split(',').map((s) => s.trim().toLowerCase()).filter(Boolean))];
      const unknown = ids.filter((id) => !ACCEPTANCE_HARNESS_IDS.includes(id));
      if (ids.length === 0 || unknown.length > 0) return { ok: false, error: `--only takes ${ACCEPTANCE_HARNESS_IDS.join(', ')}; got ${unknown.join(', ').slice(0, 60) || 'nothing'}` };
      out.only = ACCEPTANCE_HARNESS_IDS.filter((id) => ids.includes(id));
    } else if (arg === '--report') out.report = value;
    else if (arg === '--summary') out.summary = value;
    else if (arg === '--root') out.root = value;
    else return { ok: false, error: `Unknown option: ${arg.slice(0, 60)}` };
  }
  const sources = [...new Set(out.sources)];
  if (sources.length > 1) return { ok: false, error: '--install, --harness-prefix, and --from-path cannot be combined' };
  const { sources: _s, ...rest } = out;
  return { ok: true, ...rest, source: /** @type {'install' | 'prefix' | 'path'} */ (sources[0] || 'install') };
}

// ---------------------------------------------------------------------------------------------
// Parsers. Each returns `servers` (name -> the text the harness shows for it) and `errors` (lines
// where the harness says it rejected or skipped a config).

/** @typedef {{ servers: Map<string, string>, errors: string[] }} Listing */

const lines = (text) => stripAnsi(String(text ?? '')).replace(/\r\n?/g, '\n').split('\n');

/**
 * `claude mcp list`: `name: target - status` lines, then an optional "MCP config diagnostics" block
 * with `[Error]` / `[Warning] [name] ...: Skipped — invalid ...` lines for configs it refused.
 * @param {string} text
 * @returns {Listing}
 */
export function parseClaudeMcpList(text) {
  const servers = new Map();
  const errors = [];
  let inDiagnostics = false;
  for (const line of lines(text)) {
    if (/^MCP config diagnostics\b/.test(line)) {
      inDiagnostics = true;
      continue;
    }
    if (inDiagnostics) {
      if (/\[Error\]|\bSkipped\b|\binvalid\b/i.test(line)) errors.push(line.trim());
      continue;
    }
    const m = /^([^\s:]+):\s+(.+?)\s+-\s+(.*)$/.exec(line);
    if (m) servers.set(m[1], `${m[2]} - ${m[3]}`);
  }
  return { servers, errors };
}

/**
 * `codex mcp list --json`: a JSON array of `{ name, transport, ... }`.
 * @param {string} text
 * @returns {Listing}
 */
export function parseCodexMcpListJson(text) {
  const servers = new Map();
  const raw = stripAnsi(String(text ?? ''));
  const start = raw.search(/^\s*\[/m);
  let parsed = null;
  try {
    parsed = start >= 0 ? JSON.parse(raw.slice(start)) : null;
  } catch {
    parsed = null;
  }
  if (!Array.isArray(parsed)) return { servers, errors: ['codex mcp list --json did not print a JSON array'] };
  for (const entry of parsed) {
    if (entry && typeof entry === 'object' && typeof entry.name === 'string') servers.set(entry.name, JSON.stringify(entry));
  }
  return { servers, errors: [] };
}

/**
 * `gemini mcp list`: an optional "Invalid configuration in ..." / "Error in: ..." block, then
 * `<glyph> name: target (transport) - status` lines under "Configured MCP servers:".
 * @param {string} text
 * @returns {Listing}
 */
export function parseGeminiMcpList(text) {
  const servers = new Map();
  const errors = [];
  let inList = false;
  for (const line of lines(text)) {
    if (/^(?:Invalid configuration in\b|Error in:|Error:)/i.test(line.trim())) errors.push(line.trim());
    if (/^Configured MCP servers:/i.test(line.trim())) {
      inList = true;
      continue;
    }
    if (!inList) continue;
    const m = /^\s*(?:[^\w\s]+\s+)?([^\s:]+):\s+(.+)$/.exec(line);
    if (m) servers.set(m[1], m[2]);
  }
  return { servers, errors };
}

// OpenCode draws with @clack/prompts, which falls back to ASCII on consoles without Unicode
// (Windows CI): `┌`/`T` starts, `│`/`|` continues, `└`/`—` ends, and a log line starts with `●`/`•`
// (or another clack step symbol) followed by two spaces.
const OPENCODE_HEAD_RE = /^[●•◆◇■▲*!xo]\s{2,}(?:[^\w\s]+\s+)?(\S+)(?:\s+(.*))?$/;
const OPENCODE_DETAIL_RE = /^[│|]\s+(\S.*)$/;
const OPENCODE_EDGE_RE = /^(?:[┌└—]|T\s{2})/;

/**
 * `opencode mcp list`: `●  <glyph> name status` lines, each followed by `│  detail` lines (error,
 * then the command or URL). A bad config prints `Error: Configuration is invalid ...` and exits 1.
 * @param {string} text
 * @returns {Listing}
 */
export function parseOpencodeMcpList(text) {
  const servers = new Map();
  const errors = [];
  let current = null;
  for (const line of lines(text)) {
    if (/^(?:Error:|Configuration is invalid)/i.test(line.trim())) errors.push(line.trim());
    const head = OPENCODE_HEAD_RE.exec(line);
    if (head) {
      current = head[1];
      servers.set(current, (head[2] || '').trim());
      continue;
    }
    if (OPENCODE_EDGE_RE.test(line)) {
      current = null;
      continue;
    }
    const detail = OPENCODE_DETAIL_RE.exec(line);
    if (current && detail) servers.set(current, `${servers.get(current)}\n${detail[1].trim()}`.trim());
  }
  return { servers, errors };
}

const PARSERS = Object.freeze({
  'claude-text': parseClaudeMcpList,
  'codex-json': parseCodexMcpListJson,
  'gemini-text': parseGeminiMcpList,
  'opencode-text': parseOpencodeMcpList,
});

/** @param {string} format @param {string} text @returns {Listing} */
export function parseListing(format, text) {
  const parse = PARSERS[format];
  if (!parse) throw new Error(`unknown listing format: ${format}`);
  return parse(text);
}

// A failure that asks for credentials means the command does not work without a login.
const LOGIN_RE =
  /\b(?:not logged in|log ?in required|please (?:log ?in|sign in|authenticate)|run [`'"]?\w+ (?:auth )?login|authentication required|unauthori[sz]ed|api key (?:is )?(?:missing|required|not set))\b/i;

/**
 * The verdict for one list command.
 *
 * @param {{ code: number | null, stdout: string, stderr: string, timedOut?: boolean }} run
 * @param {string} format
 * @param {Array<{ name: string, match?: string[] }>} expected servers that must be listed, each
 *   with fragments that must appear in what the harness shows for it
 * @returns {{ status: 'ok' | 'timeout' | 'login-required' | 'rejected' | 'dropped' | 'mismatched', ok: boolean, worksWithoutLogin: boolean, listed: string[], missing: string[], mismatched: Array<{ name: string, missing: string[] }>, errors: string[] }}
 */
export function evaluateListing(run, format, expected) {
  // Codex prints JSON on stdout and warnings on stderr; the text formats may use either stream.
  const listing = parseListing(format, format === 'codex-json' ? run.stdout : `${run.stdout}\n${run.stderr}`);
  const listed = [...listing.servers.keys()];
  const both = `${run.stdout}\n${run.stderr}`;
  const errors = [...listing.errors];
  const base = { listed, missing: [], mismatched: [], errors };
  if (run.timedOut) return { ...base, status: 'timeout', ok: false, worksWithoutLogin: false };
  if (run.code !== 0 && LOGIN_RE.test(both)) return { ...base, status: 'login-required', ok: false, worksWithoutLogin: false };
  if (run.code !== 0) {
    const first = lines(both).map((l) => l.trim()).find((l) => /error|invalid|fail/i.test(l));
    return { ...base, errors: [...errors, first || `exit ${run.code}`], status: 'rejected', ok: false, worksWithoutLogin: true };
  }
  if (errors.length > 0) return { ...base, status: 'rejected', ok: false, worksWithoutLogin: true };
  const missing = expected.filter((e) => !listing.servers.has(e.name)).map((e) => e.name);
  if (missing.length > 0) return { ...base, missing, status: 'dropped', ok: false, worksWithoutLogin: true };
  const mismatched = expected
    .map((e) => ({ name: e.name, missing: (e.match || []).filter((frag) => !String(listing.servers.get(e.name)).includes(frag)) }))
    .filter((m) => m.missing.length > 0);
  if (mismatched.length > 0) return { ...base, mismatched, status: 'mismatched', ok: false, worksWithoutLogin: true };
  return { ...base, status: 'ok', ok: true, worksWithoutLogin: true };
}

// ---------------------------------------------------------------------------------------------
// Launching an installed package without a shell.

const SCRIPT_EXT_RE = /\.(?:c|m)?js$/i;

/**
 * How to start an installed npm package's bin with `spawn(command, args, { shell: false })`.
 * A Node script runs under the current Node (no `.cmd` shim on Windows); a native binary runs as is.
 * The bin must stay inside the package directory.
 *
 * @param {string} pkgDir
 * @param {string} binName
 * @returns {{ ok: true, command: string, args: string[], binPath: string } | { ok: false, error: string }}
 */
export function resolvePackageLaunch(pkgDir, binName) {
  let manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(path.join(pkgDir, 'package.json'), 'utf8'));
  } catch (err) {
    return { ok: false, error: `cannot read ${path.basename(pkgDir)}/package.json: ${err?.code || err?.message || err}` };
  }
  const rel = typeof manifest?.bin === 'string' ? manifest.bin : manifest?.bin?.[binName];
  if (typeof rel !== 'string' || !rel.trim()) return { ok: false, error: `package has no "${binName}" bin` };
  const root = fs.realpathSync.native(pkgDir);
  let binPath;
  try {
    binPath = fs.realpathSync.native(path.resolve(root, rel));
  } catch (err) {
    return { ok: false, error: `bin "${rel}" is missing: ${err?.code || err}` };
  }
  const inside = path.relative(root, binPath);
  if (!inside || inside.startsWith('..') || path.isAbsolute(inside)) return { ok: false, error: `bin "${rel}" leaves the package directory` };
  if (SCRIPT_EXT_RE.test(binPath) || readsAsNodeScript(binPath)) return { ok: true, command: process.execPath, args: [binPath], binPath };
  return { ok: true, command: binPath, args: [], binPath };
}

function readsAsNodeScript(file) {
  let fd = null;
  try {
    fd = fs.openSync(file, 'r');
    const buf = Buffer.alloc(64);
    const n = fs.readSync(fd, buf, 0, buf.length, 0);
    return /^#!.*\bnode\b/.test(buf.subarray(0, n).toString('utf8').split('\n')[0]);
  } catch {
    return false;
  } finally {
    if (fd !== null) fs.closeSync(fd);
  }
}

/**
 * The postinstall file a package may run, when its script is exactly `node <file>` inside the package.
 * @param {string} pkgDir
 * @returns {{ ok: true, file: string | null } | { ok: false, error: string }}
 */
export function vettedPostinstall(pkgDir) {
  let manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(path.join(pkgDir, 'package.json'), 'utf8'));
  } catch (err) {
    return { ok: false, error: `cannot read package.json: ${err?.code || err}` };
  }
  const script = manifest?.scripts?.postinstall;
  if (script === undefined) return { ok: true, file: null };
  const m = /^node\s+((?:\.\/)?[\w.-]+\.(?:c|m)?js)$/.exec(String(script).trim());
  if (!m) return { ok: false, error: `postinstall is not a plain "node <file>" script: ${String(script).slice(0, 80)}` };
  return { ok: true, file: path.join(pkgDir, m[1]) };
}

// ---------------------------------------------------------------------------------------------
// Report

const cell = (v) => String(v ?? '').replace(/\\/g, '\\\\').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
// Inside a code span GFM keeps backslashes literally; only the table delimiter needs an escape.
const codeCell = (v) => String(v ?? '').split('|').join('\\|').replace(/\r?\n/g, ' ');

/**
 * @param {{ ok: boolean, platform: string, harnesses: Array<{ id: string, version?: string | null, listings: Array<{ scope: string, command: string, status: string, worksWithoutLogin: boolean, listed: string[], missing: string[], mismatched: Array<{ name: string, missing: string[] }>, errors: string[] }> }>, failures: string[] }} report
 * @returns {string}
 */
export function renderSummaryMarkdown(report) {
  const out = [`## Upstream harness acceptance (${report.platform}): ${report.ok ? 'pass' : 'FAIL'}`, '', '| Harness | Version | Command | Works without login | Result | Servers listed |', '| --- | --- | --- | --- | --- | --- |'];
  for (const h of report.harnesses) {
    if (h.listings.length === 0) out.push(`| ${cell(h.id)} | ${cell(h.version || 'n/a')} | | | not run | |`);
    for (const l of h.listings) {
      const result = l.status === 'ok' ? 'ok' : `${l.status}${l.missing.length ? ` (missing ${l.missing.join(', ')})` : ''}${l.mismatched.length ? ` (changed ${l.mismatched.map((m) => m.name).join(', ')})` : ''}`;
      out.push(`| ${cell(h.id)} | ${cell(h.version || 'n/a')} | \`${codeCell(l.command)}\` (${cell(l.scope)}) | ${l.worksWithoutLogin ? 'yes' : 'no'} | ${cell(result)} | ${cell(l.listed.join(', '))} |`);
    }
  }
  if (report.failures.length > 0) out.push('', '### Failed checks', '', ...report.failures.map((f) => `- ${f}`));
  return `${out.join('\n')}\n`;
}
