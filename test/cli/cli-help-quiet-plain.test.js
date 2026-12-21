import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { PassThrough } from 'node:stream';
import { fileURLToPath, pathToFileURL } from 'node:url';

import * as shared from '../../src/cli/shared.js';
import * as plain from '../../src/cli/plain.js';
import * as completion from '../../src/cli/completion.js';
import { cmdUpdate, cmdInstall } from '../../src/cli/packages.js';
import { cmdDedupe } from '../../src/cli/doctor.js';
import { loadBundledRegistry, writeCachedRemoteRegistry } from '../../src/registry.js';
import { CACHE_COORD_DIR_NAME } from '../../src/coord-parents.js';
import { writeVersionCache } from '../../src/versions.js';
import { getEffectiveCatalog } from '../../src/catalog.js';
import { generateManPage, DEFAULT_MAN_PATH } from '../../scripts/generate-man.mjs';
import { isolateCoordProfile } from '../helpers/coord-ancestors.js';
import { rmTemp } from '../helpers/rm-temp.js';
import { runCliInProcess, withNoAutoBackup } from '../helpers/in-process-cli.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const HM_BIN = path.join(REPO_ROOT, 'bin', 'hm.js');
const PKG = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));

const LOOPBACK_REGISTRY_URL = 'https://127.0.0.1:1/catalog/registry.json';
const SUBPROCESS_TIMEOUT_MS = 25_000;
const BOX_OR_ICON_RE = /[\u2500-\u259f\u2139\u2192\u25cb\u2600-\u27bf\u{1f300}-\u{1faff}]/u;

const STRIPPED_ENV_KEYS = new Set([
  'PATH',
  'HOME',
  'USERPROFILE',
  'APPDATA',
  'LOCALAPPDATA',
  'XDG_CONFIG_HOME',
  'XDG_CACHE_HOME',
  'DEBUG',
  'NO_COLOR',
  'CI',
  'FORCE_COLOR',
  'TERM',
  'WT_SESSION',
  'CONEMUPID',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'ALL_PROXY',
  'NO_PROXY',
]);

function buildMinimalPath(extraDirs = []) {
  const dirs = [...extraDirs, path.dirname(process.execPath)];
  if (process.platform === 'win32') {
    const sysRoot = process.env.SystemRoot || 'C:\\Windows';
    dirs.push(path.join(sysRoot, 'System32'));
  } else {
    dirs.push('/usr/bin', '/bin');
  }
  return [...new Set(dirs.filter(Boolean))].join(path.delimiter);
}

function seedSandboxCaches(cacheDir, registryUrl = LOOPBACK_REGISTRY_URL) {
  const now = Math.trunc(Date.now());
  fs.mkdirSync(cacheDir, { recursive: true });

  const versionCache = { schemaVersion: 2, installedById: {} };
  for (const item of getEffectiveCatalog()) {
    const src = item?.latestSource;
    if (src && src.type !== 'none') {
      if (src.type === 'npm' && typeof src.pkg === 'string' && src.pkg.trim()) {
        versionCache[`npm:${src.pkg.trim()}`] = { version: '1.0.0', ts: now };
      } else if (src.type === 'pypi' && typeof src.pkg === 'string' && src.pkg.trim()) {
        versionCache[`pypi:${src.pkg.trim()}`] = { version: '1.0.0', ts: now };
      } else if (src.type === 'github' && typeof src.repo === 'string' && src.repo.trim()) {
        versionCache[`github:${src.repo.trim()}`] = { version: '1.0.0', ts: now };
      }
    }
    if (typeof item?.githubRepo === 'string' && item.githubRepo.trim()) {
      versionCache[`stars:${item.githubRepo.trim()}`] = { stars: 1000, ts: now };
    }
  }

  writeVersionCache(versionCache, { cacheDir });
  writeCachedRemoteRegistry(loadBundledRegistry(), registryUrl, now, cacheDir);
  fs.writeFileSync(
    path.join(cacheDir, 'self-update-cache.json'),
    JSON.stringify(
      {
        latestVersion: PKG.version,
        checkedAt: now,
        releaseUrl: 'https://github.com/littledog-inds/harness-mgr/releases',
        publishedAt: null,
      },
      null,
      2
    ),
    { encoding: 'utf8', mode: 0o600 }
  );
}

function createSandbox({ seedCaches = true, extraEnv = {}, configPatch = {} } = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-231-232-'));
  const home = path.join(tmp, 'home');
  const xdgConfig = path.join(tmp, 'xdg-config');
  const xdgCache = path.join(tmp, 'xdg-cache');
  const appdata = path.join(tmp, 'appdata');
  const localappdata = path.join(tmp, 'localappdata');
  const work = path.join(tmp, 'work');

  for (const dir of [home, xdgConfig, xdgCache, appdata, localappdata, work]) {
    fs.mkdirSync(dir, { recursive: true });
  }

  const cacheDir =
    process.platform === 'win32'
      ? path.join(localappdata, 'harness-mgr')
      : path.join(xdgCache, 'harness-mgr');
  const configDir =
    process.platform === 'win32'
      ? path.join(localappdata, 'harness-mgr')
      : path.join(xdgConfig, 'harness-mgr');

  fs.mkdirSync(configDir, { recursive: true });
  fs.writeFileSync(
    path.join(configDir, 'config.json'),
    JSON.stringify(
      {
        detectDesktopApps: false,
        registryUrl: LOOPBACK_REGISTRY_URL,
        ...configPatch,
      },
      null,
      2
    ),
    { encoding: 'utf8', mode: 0o600 }
  );

  if (seedCaches) {
    seedSandboxCaches(cacheDir, LOOPBACK_REGISTRY_URL);
  }

  const env = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue;
    const upper = key.toUpperCase();
    if (upper.startsWith('HM_') || upper.startsWith('WSL_') || STRIPPED_ENV_KEYS.has(upper)) {
      continue;
    }
    env[key] = value;
  }

  env.PATH = buildMinimalPath();
  env.HOME = home;
  env.USERPROFILE = home;
  env.XDG_CONFIG_HOME = xdgConfig;
  env.XDG_CACHE_HOME = xdgCache;
  env.APPDATA = appdata;
  env.LOCALAPPDATA = localappdata;
  env.HM_CONFIG_DIR = configDir;
  env.HM_BACKUP_DIR = path.join(configDir, 'backups');
  env.HM_NO_AUTO_BACKUP = '1';
  env.HM_NO_WELCOME = '1';
  env.HM_NO_DEPRECATION = '1';
  env.CI = '1';
  Object.assign(env, extraEnv);

  return { tmp, home, work, cacheDir, configDir, env };
}

function writeFetchStub(dir, { failAll = false, hmTag = `v${PKG.version}`, filename = 'fetch-stub.mjs' } = {}) {
  const stubPath = path.join(dir, filename);
  const bundled = loadBundledRegistry();
  const registryPayload = JSON.stringify({ ...bundled, updatedAt: '2026-12-09' });
  const src = `
const REGISTRY_JSON = ${JSON.stringify(registryPayload)};
const FAIL_ALL = ${JSON.stringify(Boolean(failAll))};
const STUB_HM_TAG = ${JSON.stringify(hmTag)};

function jsonResp(body, status = 200) {
  return new Response(typeof body === 'string' ? body : JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

globalThis.fetch = async (input) => {
  const url = typeof input === 'string' ? input : input?.url || String(input);
  if (FAIL_ALL) {
    throw new Error('stubbed network failure');
  }
  if (url.includes('/catalog/registry.json') || url.includes('/harness-mgr-data/main/registry.json')) {
    return jsonResp(REGISTRY_JSON, 200);
  }
  if (url.includes('api.github.com/repos/littledog-inds/harness-mgr/releases/latest')) {
    return jsonResp({
      tag_name: STUB_HM_TAG,
      html_url: 'https://github.com/littledog-inds/harness-mgr/releases/tag/' + STUB_HM_TAG,
      published_at: '2026-12-09T00:00:00Z',
    });
  }
  if (url.includes('registry.npmjs.org')) {
    return jsonResp({ version: '1.0.0' });
  }
  if (url.includes('pypi.org')) {
    return jsonResp({ info: { version: '1.0.0' } });
  }
  if (url.includes('api.github.com/repos/')) {
    return jsonResp({ tag_name: 'v1.0.0', stargazers_count: 1000 });
  }
  throw new Error('unexpected outbound fetch: ' + url);
};
`;
  fs.writeFileSync(stubPath, src, 'utf8');
  return pathToFileURL(stubPath).href;
}

function runHm(args, sandbox, { nodeArgs = [], envOverrides = {}, cwd = sandbox.work, subprocess = false } = {}) {
  const mergedEnv = withNoAutoBackup({ ...sandbox.env, ...envOverrides });
  if (!subprocess && nodeArgs.length === 0) {
    return runCliInProcess(args, { cwd, env: mergedEnv });
  }
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [...nodeArgs, HM_BIN, ...args], {
      cwd,
      env: mergedEnv,
      shell: false,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const outChunks = [];
    const errChunks = [];
    let timedOut = false;
    let settled = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill('SIGKILL');
      } catch {
        try {
          child.kill();
        } catch {}
      }
    }, SUBPROCESS_TIMEOUT_MS);

    child.stdout.on('data', (c) => outChunks.push(c));
    child.stderr.on('data', (c) => errChunks.push(c));

    const done = (status, signal, error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({
        status,
        signal,
        error,
        timedOut,
        stdout: Buffer.concat(outChunks).toString('utf8'),
        stderr: Buffer.concat(errChunks).toString('utf8'),
      });
    };
    child.on('error', (err) => done(null, null, err));
    child.on('close', (code, signal) => done(code, signal, undefined));
  });
}

// ---------------------------------------------------------------------------
// Issue #231: Grouped --help, Docs & Issues URLs, self-update summary, typos
// ---------------------------------------------------------------------------

test('#231: root --help groups commands by workflow, puts examples prominently, includes Docs & Issues URLs, and updates self-update summary', async () => {
  const sandbox = createSandbox({ seedCaches: false });
  try {
    const [helpLong, helpShort, helpCmd, helpE2e] = await Promise.all([
      runHm(['--help'], sandbox),
      runHm(['-h'], sandbox),
      runHm(['help'], sandbox),
      runHm(['--help'], sandbox, { subprocess: true }),
    ]);
    assert.equal(helpE2e.status, 0, `--help E2E stderr=${helpE2e.stderr}`);
    assert.equal(helpE2e.stdout, helpLong.stdout, 'in-process --help must match subprocess E2E');

    for (const [label, res] of [
      ['--help', helpLong],
      ['-h', helpShort],
      ['help', helpCmd],
    ]) {
      assert.equal(res.status, 0, `${label}: expected exit 0, stderr=${res.stderr}`);
      assert.equal(res.stderr, '', `${label}: expected empty stderr`);
      assert.equal(res.stdout.includes('\x1b'), false, `${label}: must not emit ANSI escapes when piped`);
      assert.equal(BOX_OR_ICON_RE.test(res.stdout), false, `${label}: piped help must not emit unicode icons`);
    }
    assert.equal(helpShort.stdout, helpLong.stdout, '-h must match --help');
    assert.equal(helpCmd.stdout, helpLong.stdout, 'hm help must match --help');

    const out = helpLong.stdout;
    for (const group of ['Core:', 'Maintenance:', 'Ecosystem:', 'Config & Tools:']) {
      assert.ok(out.includes(group), `root --help missing workflow group "${group}"`);
    }
    assert.ok(out.indexOf('Examples:') > 0, 'root --help must include Examples section');
    assert.ok(out.indexOf('Examples:') < out.indexOf('Commands:'), 'Examples should appear prominently before Commands');
    assert.ok(out.includes(shared.HM_DOCS_URL), 'root --help must include docs #readme URL');
    assert.ok(out.includes(shared.HM_ISSUES_URL), 'root --help must include /issues URL');

    for (const spec of shared.COMMAND_SPECS) {
      assert.ok(out.includes(`hm ${spec.name}`), `root --help should list command hm ${spec.name}`);
    }

    assert.equal(out.includes('fast-forward git pull'), false, 'stale "(fast-forward git pull)" must be removed');
    assert.match(out, /hm update\b.*Update hm itself/i);
    assert.equal(out.includes('hm self-update'), false, 'removed hm self-update must not appear in root --help');
  } finally {
    rmTemp(sandbox.tmp);
  }
});

test('#231: subcommand --help includes Docs & Issues URLs, -q/--quiet, --plain where supported, and accurate self-update text', async () => {
  const sandbox = createSandbox({ seedCaches: false });
  try {
    const subcommands = ['status', 'doctor', 'discover', 'update', 'mcp', 'skills', 'clean', 'backup'];
    const results = await Promise.all(subcommands.map((c) => runHm([c, '--help'], sandbox).then((res) => ({ c, res }))));

    for (const { c, res } of results) {
      assert.equal(res.status, 0, `hm ${c} --help failed: ${res.stderr}`);
      assert.equal(res.stderr, '', `hm ${c} --help stderr must be empty`);
      assert.equal(res.stdout.includes('\x1b'), false, `hm ${c} --help must not contain ANSI escapes`);
      assert.ok(res.stdout.includes(shared.HM_DOCS_URL), `hm ${c} --help must include docs URL`);
      assert.ok(res.stdout.includes(shared.HM_ISSUES_URL), `hm ${c} --help must include issues URL`);
      // #378 renders one generated row per global flag, so -q and --quiet are separate rows.
      assert.match(res.stdout, /^  -q\s+\S/m, `hm ${c} --help must document -q`);
      assert.match(res.stdout, /^  --quiet\s+\S/m, `hm ${c} --help must document --quiet`);
      if (['status', 'discover', 'mcp', 'skills'].includes(c)) {
        assert.ok(res.stdout.includes('--plain'), `hm ${c} --help must document --plain`);
      }
      if (c === 'update') {
        assert.equal(res.stdout.includes('fast-forward'), false, 'hm update --help must not claim fast-forward only');
        assert.match(res.stdout, /git.*release installer.*global npm/i);
      }
    }
  } finally {
    rmTemp(sandbox.tmp);
  }
});

test('#231: edit-distance unit helpers suggest close commands & flags and reject unrelated inputs', () => {
  assert.equal(shared.damerauLevenshtein('doctor', 'doctr'), 1);
  assert.equal(shared.damerauLevenshtein('status', 'stauts'), 1);
  assert.equal(shared.damerauLevenshtein('json', 'jso'), 1);

  assert.equal(shared.suggestCommand('doctr'), 'doctor');
  assert.equal(shared.suggestCommand('stauts'), 'status');
  assert.equal(shared.suggestCommand('discovr'), 'discover');
  assert.equal(shared.suggestCommand('updaet'), 'update');
  assert.equal(shared.suggestCommand('zzzzzzzzzz'), null);

  const doctorSpec = shared.findCommandSpec('doctor');
  const statusSpec = shared.findCommandSpec('status');
  assert.equal(shared.suggestFlag('--jso', doctorSpec), '--json');
  assert.equal(shared.suggestFlag('--formt=json', doctorSpec), '--format');
  assert.equal(shared.suggestFlag('--plian', statusSpec), '--plain');
  assert.equal(shared.suggestFlag('-json', statusSpec), '--json');
  assert.equal(shared.suggestFlag('--queit', statusSpec), '--quiet');
  assert.equal(shared.suggestFlag('--versoin', null), '--version');
  assert.equal(shared.suggestFlag('--clig-audit-no-such-flag', doctorSpec), null);
  assert.equal(shared.suggestFlag('-z', statusSpec), null);
  assert.equal(shared.suggestFlag('-Q', statusSpec), '-q');
});

test('#231: unknown commands and flags suggest close matches without auto-executing and exit 2', async () => {
  const sandbox = createSandbox({ seedCaches: false });
  try {
    // Seed a leftover file to verify typo `hm clen` does NOT execute `clean`
    const localBin = path.join(sandbox.home, '.local', 'bin');
    fs.mkdirSync(localBin, { recursive: true });
    const oldBackup = path.join(localBin, 'claude.exe.old.1');
    fs.writeFileSync(oldBackup, 'keep-me', 'utf8');

    const cases = [
      { args: ['doctr'], expectSuggestion: /Did you mean `hm doctor`\?/ },
      { args: ['stauts'], expectSuggestion: /Did you mean `hm status`\?/ },
      { args: ['clen'], expectSuggestion: /Did you mean `hm clean`\?/ },
      { args: ['help', 'discovr'], expectSuggestion: /Did you mean `hm discover`\?/ },
      { args: ['doctr', '--help'], expectSuggestion: /Did you mean `hm doctor`\?/ },
      { args: ['doctor', '--jso'], expectSuggestion: /Did you mean `--json`\?/ },
      { args: ['status', '--plian'], expectSuggestion: /Did you mean `--plain`\?/ },
      { args: ['doctor', '--formt=json'], expectSuggestion: /Did you mean `--format`\?/ },
      { args: ['--versoin'], expectSuggestion: /Did you mean `--version`\?/ },
      { args: ['unknown-cmd-xyz'], expectNoSuggestion: true },
      { args: ['doctor', '--clig-audit-no-such-flag'], expectNoSuggestion: true },
      { args: ['status', '-z'], expectNoSuggestion: true },
    ];

    const results = await Promise.all(cases.map((tc) => runHm(tc.args, sandbox).then((res) => ({ tc, res }))));
    for (const { tc, res } of results) {
      const label = `hm ${tc.args.join(' ')}`;
      assert.equal(res.status, 2, `${label}: expected exit 2, got ${res.status}`);
      assert.equal(res.stdout, '', `${label}: expected empty stdout`);
      if (tc.expectSuggestion) {
        assert.match(res.stderr, tc.expectSuggestion, `${label}: stderr=${res.stderr}`);
      }
      if (tc.expectNoSuggestion) {
        assert.equal(res.stderr.includes('Did you mean'), false, `${label}: unexpected suggestion in stderr=${res.stderr}`);
      }
    }

    assert.equal(fs.existsSync(oldBackup), true, 'typo `hm clen` must never auto-execute `hm clean`');
  } finally {
    rmTemp(sandbox.tmp);
  }
});

// ---------------------------------------------------------------------------
// Issue #232: plain.js unit tests, --plain + --json conflict, --plain & -q
// ---------------------------------------------------------------------------

test('#232: plain.js sanitizes ANSI, tabs, newlines, control chars, preserves long values, and handles empty lists', () => {
  assert.equal(plain.sanitizeTsvField(null), '-');
  assert.equal(plain.sanitizeTsvField(undefined), '-');
  assert.equal(plain.sanitizeTsvField('   \t\n  '), '-');
  assert.equal(
    plain.sanitizeTsvField('\x1b[31mhello\x1b[0m\tworld\r\nline2\x00\x07\u2028end'),
    'hello world line2 end'
  );
  assert.equal(
    plain.sanitizeTsvField('\x1b]8;;https://example.com\x07link-label\x1b]8;;\x07'),
    'link-label'
  );
  // P2 #6: strip colon-form ECMA-48 CSI sequences (e.g. ITU T.416 truecolor SGR)
  assert.equal(
    plain.sanitizeTsvField('\x1b[38:2::128:64:32mvalue\x1b[0m'),
    'value',
    'must strip colon-form CSI SGR sequences cleanly'
  );
  // P2 #3: preserve ordinary internal spaces verbatim (e.g. paths containing consecutive spaces)
  assert.equal(
    plain.sanitizeTsvField('/opt/AI  Tools/bin'),
    '/opt/AI  Tools/bin',
    'must preserve ordinary internal consecutive spaces in paths'
  );
  assert.equal(
    plain.sanitizeTsvField('\n/opt/AI  Tools/bin\r\n'),
    '/opt/AI  Tools/bin',
    'must strip edge record delimiters while preserving internal spaces'
  );

  const longPath = `/very/long/path/${'segment-'.repeat(40)}binary`;
  assert.equal(plain.sanitizeTsvField(longPath), longPath, 'must never truncate long fields');

  const record = plain.formatTsvRecord(['claude', 'a\tb\nc', null, longPath]);
  assert.equal(record.split('\t').length, 4, 'embedded tabs/newlines must not break column count');
  assert.deepEqual(record.split('\t'), ['claude', 'a b c', '-', longPath]);

  const emitted = [];
  assert.equal(plain.writePlainRecords([], (l) => emitted.push(l)), 0);
  assert.deepEqual(emitted, []);

  assert.equal(plain.writePlainRecords([['a', 'b'], ['c', null]], (l) => emitted.push(l)), 2);
  assert.deepEqual(emitted, ['a\tb', 'c\t-']);

  assert.equal(plain.isPlainMode({ flags: new Set(['--plain']) }), true);
  assert.equal(plain.isPlainMode({ plainMode: true }), true);
  assert.equal(plain.isPlainMode({ flags: new Set() }), false);
  assert.equal(plain.isQuietMode({ flags: new Set(['-q']) }), true);
  assert.equal(plain.isQuietMode({ flags: new Set(['--quiet']) }), true);
  assert.equal(plain.isQuietMode({ quietMode: true }), true);
  assert.equal(plain.isQuietMode({ flags: new Set() }), false);

  // Short flag bundling with -q
  const bundled = shared.parseCliArgs(['clean', '-yq']);
  assert.equal(bundled.flags.has('-y'), true);
  assert.equal(bundled.flags.has('-q'), true);
  assert.equal(bundled.cliArgError, null);
});

test('#232: passing both --plain and --json fails fast with exit 2 and clear stderr error (empty stdout)', async () => {
  const sandbox = createSandbox({ seedCaches: false });
  try {
    const cases = [
      ['status', '--plain', '--json'],
      ['discover', '--plain', '--json'],
      ['mcp', '--plain', '--json'],
      ['rules', '--plain', '--json'],
      ['--plain', '--json'],
    ];
    const results = await Promise.all(cases.map((args) => runHm(args, sandbox).then((res) => ({ args, res }))));
    for (const { args, res } of results) {
      const label = `hm ${args.join(' ')}`;
      assert.equal(res.status, 2, `${label}: expected exit 2, got ${res.status}`);
      assert.equal(res.stdout, '', `${label}: stdout must be empty on format conflict`);
      assert.match(res.stderr, /--plain/, `${label}: stderr should mention --plain`);
      assert.match(res.stderr, /--json/, `${label}: stderr should mention --json`);
      assert.match(res.stderr, /cannot be used together/i, `${label}: stderr should explain conflict`);
    }
  } finally {
    rmTemp(sandbox.tmp);
  }
});

test('#232: --plain outputs uncolored, non-truncating TSV across all tabular commands even with FORCE_COLOR=1 and --color', async () => {
  const longSubdir = path.join('very-long-bin-directory-name-for-non-truncation-verification-segment-0123456789');
  const sandbox = createSandbox({ extraEnv: { FORCE_COLOR: '1', HM_OFFLINE: '1' } });
  try {
    const binDir = path.join(sandbox.tmp, longSubdir);
    fs.mkdirSync(binDir, { recursive: true });
    const exeName = process.platform === 'win32' ? 'claude.cmd' : 'claude';
    const exePath = path.join(binDir, exeName);
    fs.writeFileSync(
      exePath,
      process.platform === 'win32' ? '@echo 1.2.3\r\n' : '#!/bin/sh\necho 1.2.3\n',
      { encoding: 'utf8', mode: 0o755 }
    );
    // Only probe the fixture. Host tools and their version checks can exhaust the CLI timeout.
    sandbox.env.PATH = buildMinimalPath([binDir]);
    sandbox.env.HM_SANDBOX_ROOT = sandbox.tmp;
    sandbox.env.HM_SANDBOX_PROBES = '1';

    // Seed Claude MCP config with a secret query param to verify redaction in --plain
    fs.writeFileSync(
      path.join(sandbox.home, '.claude.json'),
      JSON.stringify(
        {
          mcpServers: {
            'demo-mcp': {
              type: 'http',
              url: 'https://mcp.example.com/sse?api_key=super_secret_token_123',
            },
          },
        },
        null,
        2
      ),
      'utf8'
    );

    // Seed a skill in ~/.agents/skills/demo-skill/SKILL.md
    const skillDir = path.join(sandbox.home, '.agents', 'skills', 'demo-skill');
    fs.mkdirSync(skillDir, { recursive: true });
    fs.writeFileSync(
      path.join(skillDir, 'SKILL.md'),
      '---\nname: demo-skill\ndescription: Demo skill for plain output\nversion: 1.0.0\n---\n# Demo\n',
      'utf8'
    );

    // Seed a workspace rule file (CLAUDE.md)
    fs.writeFileSync(path.join(sandbox.work, 'CLAUDE.md'), '# Project Rules\nKeep code clean.\n', 'utf8');

    // Seed a Claude settings.json hook
    const claudeDir = path.join(sandbox.home, '.claude');
    fs.mkdirSync(claudeDir, { recursive: true });
    fs.writeFileSync(
      path.join(claudeDir, 'settings.json'),
      JSON.stringify(
        {
          hooks: {
            PreToolUse: [
              {
                matcher: 'Bash',
                hooks: [{ type: 'command', command: 'echo ok' }],
              },
            ],
          },
        },
        null,
        2
      ),
      'utf8'
    );

    const commands = [
      { args: ['status', '--plain', '--no-desktop', '--color'], cols: 7, minLines: 1, ids: ['claude'], mustInclude: [longSubdir] },
      { args: ['--plain', '--no-desktop'], cols: 7, minLines: 1, ids: ['claude'] },
      { args: ['discover', 'cli', '--plain', '--no-desktop', '--limit', '3', '--color'], cols: 6, minLines: 1 },
      { args: ['mcp', '--plain', '--color'], cols: 6, minLines: 1, mustInclude: ['demo-mcp'], mustExclude: ['super_secret_token_123'] },
      { args: ['mcp', '--grouped', '--plain'], cols: 6, minLines: 1, mustInclude: ['demo-mcp'], mustExclude: ['super_secret_token_123'] },
      { args: ['skills', '--plain'], cols: 5, minLines: 1, mustInclude: ['demo-skill'] },
      { args: ['lsp', '--plain'], cols: 6, minLines: 0 },
      { args: ['rules', '--plain'], cols: 5, minLines: 1, mustInclude: ['CLAUDE.md'] },
      { args: ['rules', '--budget', '--plain'], cols: 6, minLines: 1 },
      { args: ['hooks', '--plain'], cols: 6, minLines: 1 },
      { args: ['sessions', '--plain'], cols: 5, minLines: 0 },
      { args: ['desktop', '--plain'], cols: 6, minLines: 0 },
      { args: ['ps', '--plain'], cols: 4, minLines: 0 },
      { args: ['ecosystem', '--plain'], cols: 5, minLines: 1, mustInclude: ['demo-mcp', 'demo-skill'] },
    ];

    const runPlainSpec = async (spec) => {
      const label = `hm ${spec.args.join(' ')}`;
      const res = await runHm(spec.args, sandbox, { subprocess: true });
      assert.equal(res.timedOut, false, `${label}: timed out after ${SUBPROCESS_TIMEOUT_MS}ms`);
      assert.equal(res.status, 0, `${label}: expected exit 0, stderr=${res.stderr}`);
      assert.equal(res.stderr, '', `${label}: expected empty stderr`);
      assert.equal(res.stdout.includes('\x1b'), false, `${label}: --plain must emit zero ANSI escapes`);
      assert.equal(BOX_OR_ICON_RE.test(res.stdout), false, `${label}: --plain must emit zero box-drawing or unicode icons`);

      const lines = res.stdout.split(/\r?\n/).filter((l) => l.length > 0);
      assert.ok(lines.length >= spec.minLines, `${label}: expected >= ${spec.minLines} line(s), got ${lines.length}\nstdout:\n${res.stdout}`);
      if (spec.ids) {
        assert.deepEqual(lines.map((line) => line.split('\t')[0]), spec.ids, `${label}: expected only the sandbox harness`);
      }
      for (const line of lines) {
        const fields = line.split('\t');
        assert.equal(fields.length, spec.cols, `${label}: expected ${spec.cols} TSV columns, got ${fields.length} in line: ${JSON.stringify(line)}`);
        for (const f of fields) {
          assert.ok(f.length > 0, `${label}: TSV field must not be empty in line: ${JSON.stringify(line)}`);
        }
      }
      for (const token of spec.mustInclude || []) {
        assert.ok(res.stdout.includes(token), `${label}: expected stdout to include "${token}"\nstdout:\n${res.stdout}`);
      }
      for (const forbidden of spec.mustExclude || []) {
        assert.equal(res.stdout.includes(forbidden), false, `${label}: stdout leaked forbidden token "${forbidden}"`);
      }
    };
    // The explicit and implicit status commands share the same cache.
    for (const spec of commands) await runPlainSpec(spec);
  } finally {
    rmTemp(sandbox.tmp);
  }
});

test('#232: -q/--quiet suppresses informational stdout across mutating/refresh/doctor commands while preserving stderr errors & exit codes', async (t) => {
  const sandbox = createSandbox({ seedCaches: true });
  try {
    const okStubUrl = writeFetchStub(sandbox.tmp, { failAll: false, filename: 'fetch-stub-ok.mjs' });
    const failStubUrl = writeFetchStub(sandbox.tmp, { failAll: true, filename: 'fetch-stub-fail.mjs' });

    // 1. hm clean -q with a leftover .old file (mutating success -> empty stdout, exit 0, file deleted)
    const localBin = path.join(sandbox.home, '.local', 'bin');
    fs.mkdirSync(localBin, { recursive: true });
    const oldFile1 = path.join(localBin, 'claude.exe.old.1');
    const oldFile2 = path.join(localBin, 'claude.exe.old.2');
    fs.writeFileSync(oldFile1, 'older', 'utf8');
    fs.writeFileSync(oldFile2, 'newer', 'utf8');
    const past = new Date(Date.now() - 120_000);
    fs.utimesSync(oldFile1, past, past);

    const cleanQuiet = await runHm(['clean', '-q'], sandbox, { subprocess: true });
    assert.equal(cleanQuiet.status, 0, `hm clean -q stderr=${cleanQuiet.stderr}`);
    assert.equal(cleanQuiet.stdout, '', 'hm clean -q must suppress informational stdout');
    assert.equal(cleanQuiet.stderr, '', 'hm clean -q expected empty stderr');
    assert.equal(fs.existsSync(oldFile1), false, 'hm clean -q must still remove older .old file');

    // 2. hm clean --quiet when nothing left -> empty stdout, exit 0
    const cleanNone = await runHm(['clean', '--purge', '--yes', '--quiet'], sandbox, { subprocess: true });
    assert.equal(cleanNone.status, 0);
    assert.equal(cleanNone.stdout, '');

    // 3. hm refresh -q (success -> empty stdout, exit 0)
    // Windows cache locks use the OS profile even with a sandbox USERPROFILE.
    // Keep other workers' lockfile changes out of the refresh permission checks.
    const coordArgs = process.platform === 'win32' ? isolateCoordProfile(t) : [];
    const refreshOk = await runHm(['refresh', '-q'], sandbox, { nodeArgs: [...coordArgs, '--import', okStubUrl] });
    assert.equal(refreshOk.status, 0, `hm refresh -q stderr=${refreshOk.stderr}`);
    assert.equal(refreshOk.stdout, '', 'hm refresh -q must suppress informational stdout');
    assert.equal(refreshOk.stderr, '');
    // The seeded record has no source. A successful refresh must write a new record.
    const cache = JSON.parse(fs.readFileSync(path.join(sandbox.cacheDir, 'self-update-cache.json'), 'utf8'));
    assert.ok(['npm', 'github'].includes(cache.source));
    if (process.platform === 'win32') {
      const coordDir = path.join(os.userInfo().homedir, CACHE_COORD_DIR_NAME);
      assert.ok(fs.statSync(coordDir).isDirectory(), 'refresh must use the private coordination directory');
    }

    // 4. hm refresh --quiet (failure -> empty stdout, error on stderr, exit 1)
    const refreshFail = await runHm(['refresh', '--quiet'], sandbox, { nodeArgs: [...coordArgs, '--import', failStubUrl] });
    assert.equal(refreshFail.status, 1, 'hm refresh --quiet must preserve exit 1 on failure');
    assert.equal(refreshFail.stdout, '', 'hm refresh --quiet must not print informational stdout on failure');
    assert.ok(refreshFail.stderr.trim().length > 0, 'hm refresh --quiet must preserve error on stderr');

    // 5. P1 #1: NEVER run live `hm update --all` subprocess against host-discovered harnesses;
    // test missing-harness error path via subprocess, and test `update --all -q` via injected fixture deps below.
    const updateErr = await runHm(['update', 'nonexistent-harness-xyz', '-q'], sandbox, { nodeArgs: ['--import', okStubUrl] });
    assert.equal(updateErr.status, 1);
    assert.equal(updateErr.stdout, '');
    assert.ok(updateErr.stderr.includes('not installed'), 'hm update -q must preserve errors on stderr');

    // 6. hm install error with -q -> stderr, exit 1
    const installErr = await runHm(['install', 'nonexistent-item-xyz', '-q'], sandbox, { nodeArgs: ['--import', okStubUrl] });
    assert.equal(installErr.status, 1);
    assert.equal(installErr.stdout, '');
    assert.ok(installErr.stderr.includes('Unknown item'), 'hm install -q must preserve errors on stderr');

    // 7. hm update --check -q (up-to-date -> empty stdout, exit 0; error -> stderr, exit 1)
    const selfCheckOk = await runHm(['update', '--check', '-q'], sandbox, { nodeArgs: ['--import', okStubUrl] });
    assert.equal(selfCheckOk.status, 0, `hm update --check -q stderr=${selfCheckOk.stderr}`);
    assert.equal(selfCheckOk.stdout, '');

    const selfCheckFail = await runHm(['update', '--check', '-q'], sandbox, { nodeArgs: ['--import', failStubUrl] });
    assert.equal(selfCheckFail.status, 1);
    assert.equal(selfCheckFail.stdout, '');
    assert.ok(selfCheckFail.stderr.trim().length > 0, 'hm update --check -q must preserve stderr error');

    // 8. hm doctor -q, hm doctor --fix --dry-run -q, and hm doctor --project --ci -q
    const [docQuiet, docFixDryQuiet, docProjectQuiet] = await Promise.all([
      runHm(['doctor', '-q'], sandbox),
      runHm(['doctor', '--fix', '--dry-run', '-q'], sandbox),
      runHm(['doctor', '--project', '--ci', '-q'], sandbox),
    ]);
    assert.equal(docQuiet.status, 0);
    assert.equal(docQuiet.stdout, '', 'hm doctor -q must suppress informational stdout');
    assert.equal(docFixDryQuiet.status, 0);
    assert.equal(docFixDryQuiet.stdout, '', 'hm doctor --fix --dry-run -q must suppress informational stdout');
    assert.equal(docProjectQuiet.status, 0);
    assert.equal(docProjectQuiet.stdout, '', 'hm doctor --project --ci -q must suppress informational stdout');

    // 9. hm backup create -q -> creates backup, empty stdout, exit 0
    const backupCreateQuiet = await runHm(['backup', 'create', '-q'], sandbox);
    assert.equal(backupCreateQuiet.status, 0, `hm backup create -q stderr=${backupCreateQuiet.stderr}`);
    assert.equal(backupCreateQuiet.stdout, '', 'hm backup create -q must suppress informational stdout');

    // 10. P2 #9: config writes honor -q/--quiet while preserving query & JSON output
    const cfgWriteQuiet = await runHm(['config', 'density', 'compact', '-q'], sandbox);
    assert.equal(cfgWriteQuiet.status, 0, `hm config density compact -q stderr=${cfgWriteQuiet.stderr}`);
    assert.equal(cfgWriteQuiet.stdout, '', 'hm config write -q must suppress stdout acknowledgement');
    assert.equal(cfgWriteQuiet.stderr, '');
    const cfgJsonQuiet = await runHm(['config', 'view', 'full', '--json', '-q'], sandbox);
    assert.equal(cfgJsonQuiet.status, 0);
    assert.equal(JSON.parse(cfgJsonQuiet.stdout).value, 'full', 'hm config write --json -q must preserve JSON');
    const cfgShowQuiet = await runHm(['config', '-q'], sandbox);
    assert.equal(cfgShowQuiet.status, 0);
    assert.ok(cfgShowQuiet.stdout.includes('density:'), 'hm config -q read query must preserve query output');
  } finally {
    rmTemp(sandbox.tmp);
  }
});

test('#232 P1/P2 regressions: isolated cmdUpdate/cmdInstall quiet & manual-only stderr, interactive quiet cmdDedupe, discover --update --plain, skills --diff --plain, and quiet backup warnings', async () => {
  const captureConsole = async (fn) => {
    const out = [];
    const err = [];
    const origLog = console.log;
    const origErr = console.error;
    const prevExit = process.exitCode;
    process.exitCode = 0;
    console.log = (...args) => out.push(args.join(' '));
    console.error = (...args) => err.push(args.join(' '));
    try {
      await fn();
      return { stdout: out.join('\n'), stderr: err.join('\n'), exitCode: process.exitCode };
    } finally {
      console.log = origLog;
      console.error = origErr;
      process.exitCode = prevExit;
    }
  };

  // A. P1 #1 + P2 #6 + Round-2 P1: Isolated cmdUpdate --all -q, manual-only skipped:true, & executed failure without stderr
  const updatedIds = [];
  const fakeScanner = {
    scanHostHarnesses: async () => ({
      harnesses: [
        {
          id: 'fake-ok',
          name: 'Fake OK',
          commands: ['fake-ok'],
          installed: true,
          installedVersion: '1.0.0',
          latestVersion: '2.0.0',
          updateStatus: 'outdated',
          updateAction: { cmd: 'fake-updater', args: ['upgrade'], label: 'fake-updater upgrade' },
        },
        {
          id: 'fake-manual',
          name: 'Fake Manual',
          commands: ['fake-manual'],
          installed: true,
          installedVersion: '1.0.0',
          latestVersion: '2.0.0',
          updateStatus: 'outdated',
          updateAction: { cmd: null, args: [], label: 'Update inside desktop app manually' },
        },
        {
          id: 'fake-fail-silent',
          name: 'Fake Failing',
          commands: ['fake-fail-silent'],
          installed: true,
          installedVersion: '1.0.0',
          latestVersion: '2.0.0',
          updateStatus: 'up-to-date',
          updateAction: {
            cmd: 'custom-cmd',
            args: ['--token', 'super_secret_override_tok'],
            label: 'custom-cmd --token super_secret_override_tok',
          },
        },
      ],
    }),
  };
  const fakeVersions = { checkLatestVersions: async () => {} };
  const fakeUpdater = {
    updateHostHarness: async (h, onLine) => {
      updatedIds.push(h.id);
      if (!h.updateAction?.cmd) {
        onLine(`[${h.name}] ${h.updateAction?.label}`, false);
        return { ok: false, skipped: true };
      }
      if (h.id === 'fake-fail-silent') {
        onLine('failing on stdout only', false);
        return { ok: false, code: 42 };
      }
      onLine(`upgrading ${h.id}...`, false);
      return { ok: true };
    },
  };

  const updAllRes = await captureConsole(() =>
    cmdUpdate(
      shared.createCliContext(shared.parseCliArgs(['update', '--all', '-q'])),
      { scanner: fakeScanner, versions: fakeVersions, updater: fakeUpdater }
    )
  );
  assert.deepEqual(updatedIds, ['fake-ok'], 'isolated update --all should invoke fake updater only');
  assert.equal(updAllRes.exitCode, 0);
  assert.equal(updAllRes.stdout, '', 'update --all -q must suppress stdout');
  assert.equal(updAllRes.stderr, '');

  const updManualRes = await captureConsole(() =>
    cmdUpdate(
      shared.createCliContext(shared.parseCliArgs(['update', 'fake-manual', '-q'])),
      { scanner: fakeScanner, versions: fakeVersions, updater: fakeUpdater }
    )
  );
  assert.equal(updManualRes.exitCode, 1, 'manual-only update -q must exit 1');
  assert.equal(updManualRes.stdout, '', 'manual-only update -q must keep stdout empty');
  assert.match(updManualRes.stderr, /Update inside desktop app manually/, 'manual-only update -q must report reason on stderr');

  const updFailSilentRes = await captureConsole(() =>
    cmdUpdate(
      shared.createCliContext(shared.parseCliArgs(['update', 'fake-fail-silent', '-q'])),
      { scanner: fakeScanner, versions: fakeVersions, updater: fakeUpdater }
    )
  );
  assert.equal(updFailSilentRes.exitCode, 1, 'executed update failure under -q must exit 1');
  assert.equal(updFailSilentRes.stdout, '', 'executed update failure under -q must keep stdout empty');
  assert.match(updFailSilentRes.stderr, /Fake Failing: update failed \(exit 42\)/);
  assert.equal(
    updFailSilentRes.stderr.includes('super_secret_override_tok'),
    false,
    'executed update failure under -q must NEVER print updateAction.label / credentials'
  );

  // B. P2 #6: Isolated cmdInstall manual-only { ok: false, skipped: true } under -q reports reason to stderr
  const instManualRes = await captureConsole(() =>
    cmdInstall(
      shared.createCliContext(shared.parseCliArgs(['install', 'fake-manual-app', '-q'])),
      {
        scanner: { scanHostHarnesses: async () => ({ harnesses: [] }) },
        desktop: { scanDesktopApps: async () => ({ apps: [], installed: [], appxAvailable: false }) },
        ecosystem: { scanEcosystemAsync: async () => ({ mcpServers: [], skills: [], lsps: [], rules: [], hooks: [], configs: [] }) },
        discover: {
          buildDiscoverCatalog: () => [
            {
              id: 'fake-manual-app',
              name: 'Fake Manual App',
              discoverKind: 'cli',
              alreadyInstalled: false,
              defaultInstall: { cmd: null, args: [], label: 'Download installer from https://example.com' },
            },
          ],
          isEntrySupportedInEnvironment: () => true,
        },
        registry: {
          getActiveRegistry: () => ({}),
          refreshRemoteRegistry: async () => null,
        },
        updater: {
          installDiscoverHarness: async (target, onLine) => {
            onLine(`[${target.name}] ${target.defaultInstall.label}`, false);
            return { ok: false, skipped: true };
          },
        },
      }
    )
  );
  assert.equal(instManualRes.exitCode, 1, 'manual-only install -q must exit 1');
  assert.equal(instManualRes.stdout, '', 'manual-only install -q must keep stdout empty');
  assert.match(
    instManualRes.stderr,
    /Download installer from https:\/\/example\.com/,
    'manual-only install -q must report manual reason on stderr'
  );

  // C. P2 #2: Interactive quiet cmdDedupe prints indexed copies and KEEP/REMOVE plan to stderr while stdout stays empty
  const fakeIn = new PassThrough();
  const stderrChunks = [];
  const fakeErr = new PassThrough();
  let sentChoice = false;
  let sentConfirm = false;
  fakeErr.on('data', (chunk) => {
    const text = chunk.toString('utf8');
    stderrChunks.push(text);
    const combined = stderrChunks.join('');
    if (!sentChoice && combined.includes('Which copy do you want to KEEP?')) {
      sentChoice = true;
      setImmediate(() => fakeIn.write('1\n'));
    } else if (!sentConfirm && combined.includes('Proceed with removing')) {
      sentConfirm = true;
      setImmediate(() => {
        fakeIn.write('n\n');
        fakeIn.end();
      });
    }
  });

  const dedupeCtx = {
    ...shared.createCliContext(shared.parseCliArgs(['dedupe', 'claude', '-q'])),
    stdin: fakeIn,
    stderr: fakeErr,
  };
  const dedupeInteractiveRes = await captureConsole(() =>
    cmdDedupe(dedupeCtx, {
      isInteractive: () => true,
      scanner: {
        scanHostHarnesses: async () => ({
          harnesses: [
            {
              id: 'claude',
              name: 'Claude Code',
              commands: ['claude'],
              installed: true,
              source: 'native',
              installedVersion: '1.0.0',
              activePath: '/bin/claude',
              sizeBytes: 1024,
              removeAction: { label: 'rm /bin/claude' },
              duplicates: [
                {
                  source: 'npm',
                  version: '0.9.0',
                  path: '/alt/claude',
                  sizeBytes: 1024,
                  removeAction: { label: 'rm /alt/claude' },
                },
              ],
            },
          ],
        }),
      },
      updater: {
        removeInstallAction: async () => ({ ok: true }),
        formatBytes: (n) => `${n} B`,
      },
    })
  );
  const interactiveStderr = stderrChunks.join('');
  assert.equal(dedupeInteractiveRes.stdout, '', 'interactive quiet dedupe must not pollute stdout');
  assert.ok(interactiveStderr.includes('[1]') && interactiveStderr.includes('[2]'), 'interactive quiet dedupe must show numbered choices on stderr');
  assert.ok(interactiveStderr.includes('KEEP:') && interactiveStderr.includes('REMOVE:'), 'interactive quiet dedupe must show KEEP/REMOVE plan on stderr');

  // D. P2 #4, #5, #7, #8 via isolated sandbox
  const sandbox = createSandbox({ seedCaches: true });
  try {
    const okStubUrl = writeFetchStub(sandbox.tmp, { failAll: false, filename: 'fetch-stub-p2.mjs' });

    // P2 #4: hm discover --update --plain emits a single 7-col TSV record (zero banner prose)
    const discUpdPlain = await runHm(['discover', '--update', '--plain'], sandbox, { nodeArgs: ['--import', okStubUrl] });
    assert.equal(discUpdPlain.status, 0, `hm discover --update --plain stderr=${discUpdPlain.stderr}`);
    assert.equal(discUpdPlain.stderr, '');
    assert.equal(discUpdPlain.stdout.includes('Discover Registry Updated'), false, 'must not emit human banner prose');
    const discLines = discUpdPlain.stdout.split(/\r?\n/).filter(Boolean);
    assert.equal(discLines.length, 1);
    assert.equal(discLines[0].split('\t').length, 7);
    assert.equal(discLines[0].split('\t')[0], 'ok');

    // P2 #5: hm skills --diff <name> --plain uses identical 9-col TSV schema for identical AND differing copies
    const skillA = path.join(sandbox.home, '.agents', 'skills', 'diff-demo');
    const skillB = path.join(sandbox.home, '.claude', 'skills', 'diff-demo');
    fs.mkdirSync(skillA, { recursive: true });
    fs.mkdirSync(skillB, { recursive: true });
    fs.writeFileSync(path.join(skillA, 'SKILL.md'), '---\nname: diff-demo\n---\n# Same\n', 'utf8');
    fs.writeFileSync(path.join(skillB, 'SKILL.md'), '---\nname: diff-demo\n---\n# Same\n', 'utf8');

    const diffIdentical = await runHm(['skills', '--diff', 'diff-demo', '--plain'], sandbox, { subprocess: true });
    assert.equal(diffIdentical.status, 0, `identical skills --diff --plain stderr=${diffIdentical.stderr}`);
    const idLines = diffIdentical.stdout.split(/\r?\n/).filter(Boolean);
    assert.equal(idLines.length, 1);
    assert.equal(idLines[0].split('\t').length, 9);
    assert.equal(idLines[0].split('\t')[0], 'identical');

    fs.writeFileSync(path.join(skillB, 'SKILL.md'), '---\nname: diff-demo\n---\n# Modified\nExtra line\n', 'utf8');
    const diffChanged = await runHm(['skills', '--diff', 'diff-demo', '--plain'], sandbox, { subprocess: true });
    assert.equal(diffChanged.status, 0, `changed skills --diff --plain stderr=${diffChanged.stderr}`);
    const chLines = diffChanged.stdout.split(/\r?\n/).filter(Boolean);
    assert.equal(chLines.length, 1, 'differing skills --diff --plain must emit 1 TSV record per pair, not multiline diff');
    assert.equal(chLines[0].split('\t').length, 9, 'differing skills --diff --plain must match identical 9-col TSV schema');
    assert.equal(chLines[0].split('\t')[0], 'diff');

    // Round-2 P2 #2: truncated skill comparison without confirmed diff emits 'unverified' (not 'diff')
    const largeSame = `---\nname: diff-demo\n---\n${'same-line\n'.repeat(7000)}`;
    fs.writeFileSync(path.join(skillA, 'SKILL.md'), largeSame, 'utf8');
    fs.writeFileSync(path.join(skillB, 'SKILL.md'), largeSame, 'utf8');
    const diffUnverified = await runHm(['skills', '--diff', 'diff-demo', '--plain'], sandbox, { subprocess: true });
    assert.equal(diffUnverified.status, 0, `truncated skills --diff --plain stderr=${diffUnverified.stderr}`);
    const unvLines = diffUnverified.stdout.split(/\r?\n/).filter(Boolean);
    assert.equal(unvLines.length, 1);
    assert.equal(unvLines[0].split('\t').length, 9);
    assert.equal(unvLines[0].split('\t')[0], 'unverified', 'truncated comparison without confirmed diff must emit unverified');

    // Round-2 P2 #3: hm status --desktop --plain fails fast with exit 2 and directs to hm desktop --plain
    const statusDesktopPlain = await runHm(['status', '--desktop', '--plain'], sandbox);
    assert.equal(statusDesktopPlain.status, 2, 'hm status --desktop --plain must exit 2');
    assert.equal(statusDesktopPlain.stdout, '');
    assert.match(statusDesktopPlain.stderr, /hm desktop --plain/i);

    // Round-2 P2 #4: native doctor failure writing only to stdout under -q emits stderr failure with exit code
    const docBinDir = path.join(sandbox.tmp, 'doc-bin');
    fs.mkdirSync(docBinDir, { recursive: true });
    const fakeClaudeExe = path.join(docBinDir, process.platform === 'win32' ? 'claude.cmd' : 'claude');
    fs.writeFileSync(
      fakeClaudeExe,
      process.platform === 'win32'
        ? '@echo off\r\nif /I "%~1"=="doctor" (\r\n  echo doctor problem on stdout only\r\n  exit /b 7\r\n)\r\necho 1.2.3\r\n'
        : '#!/bin/sh\nif [ "$1" = "doctor" ]; then echo "doctor problem on stdout only"; exit 7; fi\necho 1.2.3\n',
      { encoding: 'utf8', mode: 0o755 }
    );
    const nativeDocFail = await runHm(['doctor', 'claude', '-q'], sandbox, {
      envOverrides: { PATH: buildMinimalPath([docBinDir]) },
      subprocess: true,
    });
    assert.equal(nativeDocFail.status, 1, `native doctor -q failure must exit 1, stderr=${nativeDocFail.stderr}`);
    assert.equal(nativeDocFail.stdout, '', 'native doctor -q failure must keep stdout empty');
    assert.match(nativeDocFail.stderr, /Claude Code: doctor failed \(exit 7\)/);

    // Round-2 P2 #5: hm update --check -q prints available latest version when updateAvailable is true
    const availStubUrl = writeFetchStub(sandbox.tmp, { failAll: false, hmTag: 'v9.9.9', filename: 'fetch-stub-avail.mjs' });
    const selfCheckAvail = await runHm(['update', '--check', '-q'], sandbox, { nodeArgs: ['--import', availStubUrl] });
    assert.equal(selfCheckAvail.status, 0, `update --check -q stderr=${selfCheckAvail.stderr}`);
    assert.equal(selfCheckAvail.stdout.trim(), '9.9.9', 'update --check -q must print latestVersion when update is available');
    assert.equal(selfCheckAvail.stderr, '');

    // P2 #7: hm backup create -q warns on stderr with snapshot ID when unreadable/oversized file is skipped
    const hugeClaudeJson = path.join(sandbox.home, '.claude.json');
    fs.writeFileSync(hugeClaudeJson, 'x'.repeat(2 * 1024 * 1024 + 64), 'utf8');
    const bkpCreateSkipped = await runHm(['backup', 'create', '-q'], sandbox);
    assert.equal(bkpCreateSkipped.status, 0, `backup create -q stderr=${bkpCreateSkipped.stderr}`);
    assert.equal(bkpCreateSkipped.stdout, '', 'backup create -q must keep stdout empty');
    assert.match(bkpCreateSkipped.stderr, /Warning: backup snapshot .* skipped 1 item/i, 'backup create -q must warn on stderr when files are skipped');

    // P2 #8: hm backup delete <id> --yes -q warns on stderr when corrupt manifest causes gcSkipped
    fs.writeFileSync(hugeClaudeJson, '{}', 'utf8');
    const bkpJson = await runHm(['backup', 'create', '--json'], sandbox);
    assert.equal(bkpJson.status, 0);
    const snapId = JSON.parse(bkpJson.stdout).snapshot.id;
    const snapshotsDir = path.join(sandbox.env.HM_BACKUP_DIR, 'snapshots');
    fs.writeFileSync(path.join(snapshotsDir, 'corrupt-manifest.json'), '{not-valid-json', 'utf8');

    const bkpDelQuiet = await runHm(['backup', 'delete', snapId, '--yes', '-q'], sandbox);
    assert.equal(bkpDelQuiet.status, 0, `backup delete -q stderr=${bkpDelQuiet.stderr}`);
    assert.equal(bkpDelQuiet.stdout, '', 'backup delete -q must keep stdout empty');
    assert.match(bkpDelQuiet.stderr, /blob GC was skipped/i, 'backup delete -q must preserve corrupt-manifest gcSkipped warning on stderr');
  } finally {
    rmTemp(sandbox.tmp);
  }
});

test('#231 & #232: shell completions and man/hm.1 include -q, --quiet, --plain, and updated self-update summary', () => {
  const pwsh = completion.generatePwshCompletion();
  const bash = completion.generateBashCompletion();
  const zsh = completion.generateZshCompletion();

  for (const [name, script] of [
    ['pwsh', pwsh],
    ['bash', bash],
    ['zsh', zsh],
  ]) {
    assert.ok(script.includes('-q'), `${name} completion must include -q`);
    assert.ok(script.includes('--quiet'), `${name} completion must include --quiet`);
    assert.ok(script.includes('--plain'), `${name} completion must include --plain`);
  }

  const manText = generateManPage();
  assert.ok(manText.includes('.B \\-q\n'), 'man page must include -q');
  assert.ok(manText.includes('.B \\-\\-quiet\n'), 'man page must include --quiet');
  assert.ok(manText.includes('\\-\\-plain'), 'man page must include --plain');
  assert.equal(manText.includes('fast\\-forward'), false, 'man page must not contain stale fast-forward-only text');
  assert.match(manText, /git, release installer, or global npm/i);

  const onDisk = fs.readFileSync(DEFAULT_MAN_PATH, 'utf8');
  assert.equal(onDisk, manText, 'man/hm.1 must be in sync with generateManPage()');
});
