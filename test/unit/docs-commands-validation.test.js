// #598: every `hm ...` and `npm run ...` command in the active docs and man/hm.1 is checked
// against the real CLI parser and package.json, and every safe documented command runs live
// in an isolated, offline sandbox.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

import {
  STATIC_ONLY_COMMAND_REASONS,
  classifyHmCommand,
  extractAllDocCommands,
  isTemplate,
  listDocFiles,
  tokenize,
  validateHmCommand,
} from '../helpers/doc-commands.js';
import { rmTemp } from '../helpers/rm-temp.js';
import { runCliInProcess, withNoAutoBackup } from '../helpers/in-process-cli.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const HM_BIN = path.join(REPO_ROOT, 'bin', 'hm.js');
const BASE_TMPDIR = os.tmpdir();
const PKG = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
const RUN_TIMEOUT_MS = 60_000;
const CONCURRENCY = Math.max(1, Math.min(6, os.availableParallelism?.() ?? os.cpus().length));

/** Docs the issue names; each must be scanned (guards against a broken `git ls-files`). */
const REQUIRED_DOCS = [
  'README.md',
  'CONTRIBUTING.md',
  'SECURITY.md',
  'PRIVACY.md',
  'ROADMAP.md',
  'docs/cli-reference.md',
  'docs/configuration.md',
  'docs/install.md',
  'packaging/winget/README.md',
  'man/hm.1',
];

/** Documented on purpose as failing examples: they must keep failing with this exact code. */
const EXPECTED_USAGE_ERRORS = new Map([
  ['hm status bogus --plain', 'UNEXPECTED_ARG'],
  ['hm wsl --stop --shutdown', 'CONFLICTING_OPTIONS'],
]);

/** Deprecated spellings allowed only where the line itself says so (or in the spec-generated man page). */
const DEPRECATED_COMMANDS = [{ pattern: /^hm (?:self-update|selfupdate)\b/, context: /deprecat|alias|formerly|removed in/i }];

/**
 * Live commands that stop with exit 1 in the empty, offline sandbox: nothing is installed, no skill
 * exists, and offline mode blocks downloads. Each must return the expected error code or feed
 * status line. Stale entries fail.
 */
const SANDBOX_STATE_OUTCOMES = new Map([
  ['hm discover feeds refresh', 'github-breakouts: failed — Offline mode enabled'],
  ['hm doctor hermes', 'NOT_INSTALLED'],
  ['hm install skill-humanizer --harnesses claude,codex --dry-run', 'HARNESS_NOT_DETECTED'],
  ['hm launch gemini --new-session --dry-run --json', 'HARNESS_NOT_INSTALLED'],
  ['hm launch gemini --session --dry-run --json', 'HARNESS_NOT_INSTALLED'],
  ['hm skills --diff superpowers', 'NOT_FOUND'],
  ['hm skills split my-skill --dry-run', 'SKILL_NOT_FOUND'],
  ['hm skills lazy-load my-skill --disable-model-invocation --dry-run', 'SKILL_NOT_FOUND'],
  ['hm skills lazy-load my-skill --paths "src/**" --dry-run', 'SKILL_NOT_FOUND'],
  ['hm rules lazy-load .cursor/rules/ts.mdc --globs "**/*.ts,**/*.tsx" --dry-run', 'RULE_NOT_FOUND'],
  ['hm shell --show zshrc', 'ENOENT'],
  ['hm shell --diff ~/.zshrc', process.platform === 'win32' ? 'ENOENT' : 'ENOBACKUP'],
  ['hm workspace up --dry-run', 'HARNESS_NOT_INSTALLED'],
  ['hm backup restore latest --dry-run', 'ENOENT'],
  ['hm backup restore latest --exact --dry-run', 'ENOENT'],
  ['hm backup restore machine-id/latest --rebase --dry-run', 'ENOENT'],
  ['hm backup rollback --harness claude --dry-run', 'ENOENT'],
  ['hm undo --dry-run', 'ENOENT'],
  ['hm undo --harness claude --dry-run', 'ENOENT'],
  ['hm undo --path ~/.claude/settings.json --dry-run', 'ENOENT'],
  ['hm install --from-snapshot latest --dry-run', 'ENOENT'],
  ['hm sbom --cached', 'CACHE_MISS'],
]);

const ALL = extractAllDocCommands(REPO_ROOT);
const HM = ALL.filter((e) => e.command.startsWith('hm'));
const NPM = ALL.filter((e) => e.command.startsWith('npm'));
const where = (entries) => entries.map((e) => `${e.file}:${e.line}`).join(', ');

function groupByCommand(entries) {
  const map = new Map();
  for (const e of entries) {
    if (!map.has(e.command)) map.set(e.command, []);
    map.get(e.command).push(e);
  }
  return map;
}

test('#598 extractor scans every active tracked doc and the man page', () => {
  const files = listDocFiles(REPO_ROOT);
  assert.ok(!files.includes('CHANGELOG.md'), 'CHANGELOG.md is history and stays excluded');
  for (const doc of REQUIRED_DOCS) assert.ok(files.includes(doc), `${doc} is scanned`);
  const withCommands = new Set(ALL.map((e) => e.file));
  for (const doc of ['README.md', 'docs/cli-reference.md', 'man/hm.1', 'CONTRIBUTING.md']) {
    assert.ok(withCommands.has(doc), `${doc} yields commands`);
  }
  assert.ok(HM.length > 300, `extracted ${HM.length} hm commands`);
  assert.ok(NPM.length > 20, `extracted ${NPM.length} npm commands`);
});

test('#598 every documented npm script exists in package.json', () => {
  const missing = [];
  for (const [command, entries] of groupByCommand(NPM)) {
    const [, verb, script] = tokenize(command);
    if (verb === 'test') continue;
    if (!script || !Object.hasOwn(PKG.scripts, script)) missing.push(`${command} (${where(entries)})`);
  }
  assert.deepEqual(missing, [], `documented npm scripts missing from package.json:\n${missing.join('\n')}`);
});

test('#598 every documented hm command passes the real CLI parser and validators', () => {
  const failures = [];
  for (const [command, entries] of groupByCommand(HM)) {
    const expected = EXPECTED_USAGE_ERRORS.get(command);
    try {
      validateHmCommand(command);
      if (expected) failures.push(`${command}: documented to fail with ${expected} but parses (${where(entries)})`);
    } catch (err) {
      if (expected && err?.code === expected) continue;
      failures.push(`${command}: ${err?.code ?? 'ERROR'} ${err?.message} (${where(entries)})`);
    }
  }
  assert.deepEqual(failures, [], `stale or broken documented commands:\n${failures.join('\n')}`);
});

test('#598 expected-failure allowlist entries are still documented', () => {
  const documented = new Set(HM.map((e) => e.command));
  for (const command of EXPECTED_USAGE_ERRORS.keys()) assert.ok(documented.has(command), `${command} is still in the docs`);
});

test('#598 deprecated commands appear only where the docs call them deprecated', () => {
  const lines = new Map();
  const offenders = [];
  for (const e of HM) {
    for (const { pattern, context } of DEPRECATED_COMMANDS) {
      if (!pattern.test(e.command) || e.file === 'man/hm.1') continue;
      if (!lines.has(e.file)) lines.set(e.file, fs.readFileSync(path.join(REPO_ROOT, e.file), 'utf8').split(/\r?\n/));
      if (!context.test(lines.get(e.file)[e.line - 1])) offenders.push(`${e.file}:${e.line} ${e.command}`);
    }
  }
  assert.deepEqual(offenders, [], `use \`hm update\` instead of the deprecated alias:\n${offenders.join('\n')}`);
});

/** @returns {{ live: string[], staticOnly: Map<string, string> }} */
function planLiveRuns() {
  const live = [];
  const staticOnly = new Map();
  for (const command of groupByCommand(HM).keys()) {
    if (isTemplate(command) || EXPECTED_USAGE_ERRORS.has(command)) continue;
    let validated;
    try {
      validated = validateHmCommand(command);
    } catch {
      continue; // reported by the parser test above
    }
    const verdict = classifyHmCommand(validated);
    if (verdict.live) live.push(command);
    else staticOnly.set(command, verdict.reason);
  }
  return { live: live.sort(), staticOnly };
}

/**
 * Bare `hm <command>` spans that only ever appear inline in prose name a command family
 * (`hm backup`, `hm dotfiles`); they are not invocations, so a missing operand is expected.
 */
function nameReferences() {
  const refs = new Set();
  for (const [command, entries] of groupByCommand(HM)) {
    if (tokenize(command).length === 2 && entries.every((e) => e.kind === 'inline')) refs.add(command);
  }
  return refs;
}

test('#598 every concrete documented command is either run live or explicitly classified', () => {
  const { live, staticOnly } = planLiveRuns();
  const unclassified = [...staticOnly].filter(([, reason]) => !reason).map(([command]) => command);
  assert.deepEqual(unclassified, [], `classify these as live or static-only:\n${unclassified.join('\n')}`);
  assert.ok(live.length >= 80, `${live.length} documented commands run live`);
  for (const command of SANDBOX_STATE_OUTCOMES.keys()) assert.ok(live.includes(command), `${command} is still a documented live command`);
  for (const name of Object.keys(STATIC_ONLY_COMMAND_REASONS)) {
    assert.ok(name === '' || HM.some((e) => tokenize(e.command)[1] === name), `static-only entry \`hm ${name}\` is still documented`);
  }
});

// `node` is the only executable in the sandbox bin dir, so the directory holding the real node binary
// (where host harnesses such as `claude` or `gemini` are often installed) never reaches the child's PATH.
function writeNodeShim(binDir) {
  if (process.platform === 'win32') fs.writeFileSync(path.join(binDir, 'node.cmd'), `@"${process.execPath}" %*\r\n`, 'utf8');
  else fs.symlinkSync(process.execPath, path.join(binDir, 'node'));
}

function buildMinimalPath(binDir) {
  const dirs = [binDir];
  if (process.platform === 'win32') dirs.push(path.join(process.env.SystemRoot || 'C:\\Windows', 'System32'));
  else dirs.push('/usr/bin', '/bin');
  return dirs.join(path.delimiter);
}

const FETCH_STUB = `globalThis.fetch = async (input) => {
  throw new Error('docs-commands sandbox: unexpected outbound fetch to ' + String(input?.url ?? input).split('?')[0]);
};
`;

function createSandbox(stubUrl, command = '') {
  const tmp = fs.mkdtempSync(path.join(BASE_TMPDIR, 'hm-docs-cmds-'));
  const dirs = Object.fromEntries(
    ['home', 'config', 'cache', 'backups', 'dotfiles', 'xdg-config', 'xdg-cache', 'appdata', 'localappdata', 'work', 'bin', 'tmp'].map((d) => {
      const p = path.join(tmp, d);
      fs.mkdirSync(p, { recursive: true });
      return [d, p];
    })
  );
  if (/^hm skills (?:remove|replace) refactor\b/.test(command)) {
    for (const [name, count] of [['refactor', 501], ['safe-refactor', 10]]) {
      const dir = path.join(dirs.home, '.agents', 'skills', name);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'SKILL.md'), `---\nname: ${name}\ndescription: Refactor modules\n---\n${'Review code.\n'.repeat(count)}`);
    }
  }
  fs.writeFileSync(
    path.join(dirs.config, 'config.json'),
    JSON.stringify({ detectDesktopApps: false, offlineMode: true, registryUrl: 'https://127.0.0.1:1/catalog/registry.json' }),
    { encoding: 'utf8', mode: 0o600 }
  );
  writeNodeShim(dirs.bin);
  const env = {};
  for (const key of ['SystemRoot', 'SYSTEMROOT', 'windir', 'ComSpec', 'PATHEXT', 'LANG']) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  Object.assign(env, {
    PATH: buildMinimalPath(dirs.bin),
    TMPDIR: dirs.tmp,
    TEMP: dirs.tmp,
    TMP: dirs.tmp,
    HM_SANDBOX_ROOT: tmp,
    HOME: dirs.home,
    USERPROFILE: dirs.home,
    XDG_CONFIG_HOME: dirs['xdg-config'],
    XDG_CACHE_HOME: dirs['xdg-cache'],
    APPDATA: dirs.appdata,
    LOCALAPPDATA: dirs.localappdata,
    HM_CONFIG_DIR: dirs.config,
    HM_CACHE_DIR: dirs.cache,
    HM_BACKUP_DIR: dirs.backups,
    HM_DOTFILES_DIR: dirs.dotfiles,
    HM_NO_AUTO_BACKUP: '1',
    HM_OFFLINE: '1',
    HM_NO_REMOTE: '1',
    HM_NO_PATH_CHECK: '1',
    HM_NO_WELCOME: '1',
    HM_NO_DEPRECATION: '1',
    HM_NO_GITHUB_AUTH: '1',
    HM_DISABLE_HOST_DISCOVERY: '1',
    NO_COLOR: '1',
    CI: '1',
    TERM: 'dumb',
  });
  // Inputs the documented sync/dotfiles examples expect in a real project or home directory.
  fs.writeFileSync(path.join(dirs.work, 'AGENTS.md'), '# Agent rules\n\nUse the test suite.\n', 'utf8');
  fs.writeFileSync(path.join(dirs.work, '.mcp.json'), JSON.stringify({ mcpServers: {} }), 'utf8');
  fs.mkdirSync(path.join(dirs.home, 'src', 'agent-dotfiles'), { recursive: true });
  return { tmp, cwd: dirs.work, env, nodeArgs: ['--import', stubUrl] };
}

const HOME_SNAPSHOT_CMDS = new Set([
  'clean',
  'skills',
  'sessions',
  'dotfiles',
  'mcp',
  'discover',
  'status',
  'ecosystem',
  'desktop',
  'doctor',
  'check',
  'refresh',
  'self-update',
  'update',
]);

async function runHmInProcess(argv, sandbox) {
  const prevFetch = globalThis.fetch;
  globalThis.fetch = async (input) => {
    const url = typeof input === 'string' ? input : input?.url || String(input);
    if (url.includes('catalog/registry.json')) {
      return new Response(JSON.stringify({ schemaVersion: 1, version: '1.0.0', harps: [], tools: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    throw new Error('unexpected outbound fetch: ' + url);
  };
  try {
    const inProcEnv = withNoAutoBackup({ ...sandbox.env });
    delete inProcEnv.TMPDIR;
    delete inProcEnv.TEMP;
    delete inProcEnv.TMP;
    const res = await runCliInProcess(argv, {
      cwd: sandbox.cwd,
      env: inProcEnv,
    });
    return { code: res.status, timedOut: false, stdout: res.stdout, stderr: res.stderr };
  } finally {
    globalThis.fetch = prevFetch;
  }
}

function runHm(argv, sandbox, { subprocess = true } = {}) {
  if (!subprocess) {
    return runHmInProcess(argv, sandbox);
  }
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [...sandbox.nodeArgs, HM_BIN, ...argv], {
      cwd: sandbox.cwd,
      env: withNoAutoBackup(sandbox.env),
      shell: false,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', (d) => { stdout += d; });
    child.stderr.setEncoding('utf8').on('data', (d) => { stderr += d; });
    // On timeout, settle without waiting for 'close': a grandchild holding the pipes would keep them open.
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      child.stdout.destroy();
      child.stderr.destroy();
      resolve({ code: null, timedOut: true, stdout, stderr });
    }, RUN_TIMEOUT_MS);
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, timedOut: false, stdout, stderr });
    });
  });
}

/** One failure line per problem; empty when the run matches the docs. */
function checkRun(command, argv, res, refs) {
  const problems = [];
  const out = `${res.stdout}\n${res.stderr}`;
  const errorCode = /Code: ([A-Z_]+)/.exec(res.stderr)?.[1] ?? /"code":\s*"([A-Z_]+)"/.exec(res.stdout)?.[1];
  const nameRef = res.code === 2 && errorCode === 'MISSING_ARG' && refs.has(command);
  const expected = SANDBOX_STATE_OUTCOMES.get(command);
  // Feed refresh reports per-feed failures on stdout without a CLI error code.
  const outcome = command === 'hm discover feeds refresh' ? res.stdout.trim() : errorCode;
  if (res.timedOut) problems.push(`timed out after ${RUN_TIMEOUT_MS} ms`);
  else if (expected && (res.code !== 1 || outcome !== expected)) {
    problems.push(`expected exit 1 with ${expected} in the sandbox, got exit ${res.code} ${outcome ?? ''}`.trim());
  } else if (!expected && res.code !== 0 && !nameRef) problems.push(`exit ${res.code}`);
  if (/Unknown (?:or unsupported )?(?:option|command)/.test(out)) problems.push('prints Unknown option/command');
  // Offline mode refuses requests before fetch; the stub catches any code path that skips that gate.
  if (/unexpected outbound fetch/.test(out)) problems.push('tried to reach the network');
  if (argv.includes('--json') && !argv.includes('--help') && !argv.includes('-h') && !nameRef) {
    try {
      JSON.parse(res.stdout);
    } catch {
      problems.push('--json stdout is not valid JSON');
    }
  }
  if (problems.length === 0) return null;
  const tail = (res.stderr.trim() || res.stdout.trim()).split(/\r?\n/).slice(-3).join(' | ').slice(0, 300);
  return `${command}: ${problems.join('; ')}${tail ? ` — ${tail}` : ''}`;
}

test('#598 safe documented hm commands run live in an isolated offline sandbox', { timeout: 15 * 60_000 }, async () => {
  const { live } = planLiveRuns();
  const refs = nameReferences();
  const stubDir = fs.mkdtempSync(path.join(BASE_TMPDIR, 'hm-docs-stub-'));
  const stubPath = path.join(stubDir, 'fetch-stub.mjs');
  fs.writeFileSync(stubPath, FETCH_STUB, 'utf8');
  const stubUrl = pathToFileURL(stubPath).href;
  const failures = [];
  try {
    let e2eRemaining = 2;
    const queue = [...live];
    const worker = async () => {
      for (let command = queue.shift(); command !== undefined; command = queue.shift()) {
        const sandbox = createSandbox(stubUrl, command);
        // A shell expands `~/` before hm sees it; spawn without a shell does not, so expand to the sandbox HOME.
        const argv = tokenize(command).slice(1).map((a) => (a.startsWith('~/') ? path.join(sandbox.env.HOME, a.slice(2)) : a));
        const head = argv[0];
        const canInProcess =
          !argv.includes('--help') &&
          !argv.includes('-h')
            ? head && !HOME_SNAPSHOT_CMDS.has(head) && ['config', 'completion', 'backup', 'rules', 'bug-report', 'repro', 'registry', 'help', 'errors', 'shells', 'statuslines', 'setup', 'ps', 'wsl'].includes(head)
            : !HOME_SNAPSHOT_CMDS.has(head);
        const forceSubprocess = e2eRemaining > 0 && canInProcess && (e2eRemaining-- > 0);
        try {
          const problem = checkRun(command, argv, await runHm(argv, sandbox, { subprocess: !canInProcess || forceSubprocess }), refs);
          if (problem) failures.push(problem);
        } finally {
          rmTemp(sandbox.tmp);
        }
      }
    };
    await Promise.all(Array.from({ length: CONCURRENCY }, worker));
  } finally {
    rmTemp(stubDir);
  }
  failures.sort();
  assert.deepEqual(failures, [], `documented commands that fail live (${failures.length}/${live.length}):\n${failures.join('\n')}`);
});

test('#598 documented usage-error examples exit 2 live with their documented code', async () => {
  const stubDir = fs.mkdtempSync(path.join(BASE_TMPDIR, 'hm-docs-stub-'));
  const stubPath = path.join(stubDir, 'fetch-stub.mjs');
  fs.writeFileSync(stubPath, FETCH_STUB, 'utf8');
  try {
    let first = true;
    for (const [command, code] of EXPECTED_USAGE_ERRORS) {
      const useSubprocess = first;
      first = false;
      const sandbox = createSandbox(pathToFileURL(stubPath).href);
      try {
        const argv = [...tokenize(command).slice(1), '--json'].filter((a, i, all) => a !== '--plain' || !all.includes('--json'));
        const res = await runHm(argv, sandbox, { subprocess: useSubprocess });
        assert.equal(res.code, 2, `${command} exits 2 (stderr: ${res.stderr.slice(0, 200)})`);
        assert.ok(`${res.stdout}${res.stderr}`.includes(code), `${command} reports ${code}`);
      } finally {
        rmTemp(sandbox.tmp);
      }
    }
  } finally {
    rmTemp(stubDir);
  }
});
