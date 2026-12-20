import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { collectHookHygieneIssues } from '../../src/doctor/hooks.js';
import { redactSensitiveOutput } from '../../src/redaction.js';
import {
  createHostileHome,
  hostileChildEnv,
  hostileRootParent,
  HOSTILE_DIR_NAME,
  hostileDirName,
  HOSTILE_LANG,
  HOSTILE_TZ,
  longPathSegments,
  WINDOWS_MAX_PATH,
} from '../../scripts/lib/hostile-env.mjs';
import { buildSuiteArgs, parseArgs as parseHostileArgs, SUITES } from '../../scripts/hostile-env-run.mjs';
import { CHECKS, METACHAR_ARGS, parseArgs as parsePrepublishArgs } from '../../scripts/prepublish-e2e.mjs';
import { rmTemp } from '../helpers/rm-temp.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const read = (...parts) => fs.readFileSync(path.join(REPO_ROOT, ...parts), 'utf8').replace(/\r\n/g, '\n');

function withTemp(fn) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-test-652-'));
  try {
    return fn(root);
  } finally {
    rmTemp(root);
  }
}

test('#652: the hostile home name has spaces, non-ASCII, and shell metacharacters but no Windows-illegal characters', () => {
  assert.match(HOSTILE_DIR_NAME, / /);
  assert.match(HOSTILE_DIR_NAME, /[^\x00-\x7f]/);
  for (const ch of ['$', '&', ';', '(', ')', "'"]) assert.ok(HOSTILE_DIR_NAME.includes(ch), ch);
  assert.doesNotMatch(HOSTILE_DIR_NAME, /["<>|:*?\\/]/);
  assert.doesNotMatch(HOSTILE_DIR_NAME, /[. ]$/);
});

test('#652: the Windows hostile name has no PATH separator, the POSIX one keeps every metacharacter', () => {
  assert.equal(hostileDirName('linux'), HOSTILE_DIR_NAME);
  const win = hostileDirName('win32');
  // A Windows account name cannot contain `;`, and an unquoted `;` splits a PATH entry in two.
  assert.ok(!win.includes(';'));
  for (const ch of ['$', '&', '(', ')', "'", ' ', '日']) assert.ok(win.includes(ch), ch);
});

test('#652: createHostileHome sets the locale and timezone and keeps every directory inside the hostile home', () => {
  withTemp((root) => {
    const posix = createHostileHome(root, { platform: 'linux' });
    assert.equal(posix.env.LANG, HOSTILE_LANG);
    assert.equal(posix.env.LC_ALL, HOSTILE_LANG);
    assert.equal(posix.env.TZ, HOSTILE_TZ);
    assert.equal(posix.env.HOME, posix.home);
    assert.equal(posix.env.USERPROFILE, undefined);
    for (const key of ['XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_CACHE_HOME', 'TMPDIR']) {
      assert.ok(posix.env[key].startsWith(posix.home + path.sep), key);
      assert.ok(fs.statSync(posix.env[key]).isDirectory(), key);
    }
    const win = createHostileHome(path.join(root, 'w'), { platform: 'win32' }).env;
    for (const key of ['USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'TEMP', 'TMP']) assert.ok(win[key].includes(hostileDirName('win32')), key);
    // Git for Windows reads $XDG_CONFIG_HOME/git/config before it applies core.longpaths, so a long one breaks every git call.
    for (const key of ['XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_CACHE_HOME']) assert.equal(win[key], undefined, key);
  });
});

test('#652: the long-path variant pushes the config and data directories past the Windows MAX_PATH limit', () => {
  const segments = longPathSegments('C:\\r');
  assert.ok(segments.join('/').length + 4 > WINDOWS_MAX_PATH);
  withTemp((root) => {
    // POSIX allows 4096 characters in a path, so the nested home is creatable on any CI host.
    const { home, base, env } = createHostileHome(root, { longPath: true, platform: 'win32' });
    assert.ok(base.length > WINDOWS_MAX_PATH, String(base.length));
    assert.ok(home.length < WINDOWS_MAX_PATH, 'the home stays short so os.homedir() works on Windows');
    for (const key of ['APPDATA', 'LOCALAPPDATA']) assert.ok(env[key].startsWith(base + path.sep), key);
    // Node's fs.mkdtemp does not add the \\?\\ long-path prefix, and a real Windows TEMP sits under the short profile.
    for (const key of ['TEMP', 'TMP']) assert.equal(env[key], path.join(home, 'tmp'), key);
  });
});

test('#652: a Windows child never inherits XDG variables from the parent; POSIX children get the hostile ones', () => {
  const parent = { PATH: 'p', XDG_CONFIG_HOME: 'C:\\real', xdg_cache_home: 'C:\\real-cache' };
  assert.deepEqual(hostileChildEnv(parent, { HOME: 'h' }, 'win32'), { PATH: 'p', HOME: 'h' });
  assert.deepEqual(hostileChildEnv(parent, { XDG_CONFIG_HOME: '/h/.config' }, 'linux'), { ...parent, XDG_CONFIG_HOME: '/h/.config' });
  assert.equal(parent.XDG_CONFIG_HOME, 'C:\\real', 'the parent environment is not changed');
});

test('#652: the hostile root sits under the user home on POSIX, never in a shared temporary directory', () => {
  const dirs = { homedir: '/home/runner', tmpdir: '/tmp' };
  assert.equal(hostileRootParent('linux', dirs), '/home/runner');
  assert.equal(hostileRootParent('darwin', dirs), '/home/runner');
  // The Windows temp directory is per user, and the profile path must stay short.
  assert.equal(hostileRootParent('win32', { homedir: 'C:\\Users\\r', tmpdir: 'C:\\Users\\r\\AppData\\Local\\Temp' }), 'C:\\Users\\r\\AppData\\Local\\Temp');
});

test('#652: hostile-env-run parses suites and rejects unknown input', () => {
  assert.deepEqual(parseHostileArgs([]).suites, Object.keys(SUITES));
  assert.deepEqual(parseHostileArgs(['--suite', 'mcp']).suites, ['mcp']);
  assert.deepEqual(parseHostileArgs(['--suite=matrix', '--long-path']).longPath, true);
  assert.match(parseHostileArgs(['--suite', 'nope']).error, /Unknown suite/);
  assert.match(parseHostileArgs(['--bogus']).error, /Unknown argument/);
  // Keep headroom for the CLI matrix and MCP E2E inside the 45m job cap.
  assert.ok(SUITES.unit.timeoutMs >= 30 * 60 * 1000 && SUITES.unit.timeoutMs <= 40 * 60 * 1000);
});

test('#1188: hostile shards split unit files and run the matrix and MCP exactly once per Windows profile', () => {
  for (const [shard, extra] of [['1/2', 'matrix'], ['2/2', 'mcp']]) {
    const opts = parseHostileArgs(['--long-path', `--shard=${shard}`]);
    assert.equal(opts.error, undefined);
    assert.equal(opts.longPath, true);
    assert.equal(opts.shard, shard);
    assert.deepEqual(opts.suites, ['unit', extra]);
    assert.deepEqual(buildSuiteArgs('unit', 'win32', {}, opts.shard), ['--test', `--test-shard=${shard}`, ...SUITES.unit.args.slice(1)]);
    assert.deepEqual(buildSuiteArgs(extra, 'win32', {}, opts.shard), buildSuiteArgs(extra, 'win32', {}));
  }
  const unsharded = parseHostileArgs([]);
  assert.equal(unsharded.error, undefined);
  assert.deepEqual(unsharded.suites, Object.keys(SUITES));
  for (const args of [['--shard=3/2'], ['--shard=1/3'], ['--shard=1/2', '--shard=2/2'],
    ['--suite=unit', '--shard=1/2'], ['--shard=2/2', '--suite', 'mcp']]) {
    assert.ok(parseHostileArgs(args).error, args.join(' '));
  }
});

test('#656: hostile sharding applies only to node --test and preserves the worker limit', () => {
  const env = { HM_TEST_CONCURRENCY: '2' };
  const argv = ['--unit-shard=1/2'];
  assert.match(parseHostileArgs([...argv, '--suite=matrix']).error, /requires the unit suite/);
  assert.match(parseHostileArgs(['--suite=mcp', ...argv]).error, /requires the unit suite/);
  assert.ifError(parseHostileArgs([...argv, '--help']).error);
  const { unitShard } = parseHostileArgs(argv);
  const expected = ['--test', '--test-concurrency=2', '--test-shard=1/2', ...SUITES.unit.args.slice(1)];
  for (const platform of ['win32', 'darwin', 'linux']) {
    assert.deepEqual(buildSuiteArgs('unit', platform, env, unitShard), expected, platform);
  }
  const wsl = { ...env, WSL_DISTRO_NAME: 'Ubuntu' };
  assert.deepEqual(buildSuiteArgs('unit', 'linux', wsl, unitShard), expected, 'WSL');
  for (const suite of ['matrix', 'mcp']) {
    assert.deepEqual(buildSuiteArgs(suite, 'win32', env, unitShard), buildSuiteArgs(suite, 'win32', env));
  }
  assert.deepEqual(parseHostileArgs(['--unit-shard=9999/9999']).suites, ['unit']);
  for (const shard of ['', '0/2', '3/2', '1/0', '1/10000', '1/2x', '1/2 --help']) {
    assert.match(parseHostileArgs([`--unit-shard=${shard}`]).error, /Invalid unit shard/);
  }
});

test('#1194: hostile unit shards preserve concurrency and run the CLI matrix and MCP once', () => {
  for (let i = 1; i <= 4; i++) {
    const shard = `${i}/4`;
    const regular = parseHostileArgs([`--unit-shard=${shard}`]);
    assert.equal(regular.longPath, false);
    assert.equal(regular.unitShard, shard);
    assert.deepEqual(regular.suites, i === 1 ? ['unit', 'matrix', 'mcp'] : ['unit']);
    const opts = parseHostileArgs(['--long-path', `--unit-shard=${shard}`]);
    assert.equal(opts.longPath, true);
    assert.deepEqual(opts.suites, i === 1 ? ['unit', 'matrix', 'mcp'] : ['unit']);
    const args = buildSuiteArgs('unit', 'win32', { HM_TEST_CONCURRENCY: '4' }, opts.unitShard);
    const files = SUITES.unit.args.slice(1);
    const flags = buildSuiteArgs('unit', 'win32', { HM_TEST_CONCURRENCY: '4' }).slice(0, -files.length);
    assert.deepEqual(args, [...flags, `--test-shard=${shard}`, ...files]);
    const batch = files.slice(0, 2);
    assert.deepEqual(buildSuiteArgs('unit', 'win32', {}, opts.unitShard, batch), ['--test', `--test-shard=${shard}`, ...batch]);
    for (const name of ['matrix', 'mcp']) {
      assert.deepEqual(buildSuiteArgs(name, 'win32', {}, opts.unitShard), buildSuiteArgs(name, 'win32', {}));
    }
  }
  for (const args of [['--shard=1/2', '--unit-shard=2/4'], ['--unit-shard=2/4', '--shard=1/2']]) {
    assert.match(parseHostileArgs(args).error, /Use --shard without --unit-shard/);
  }
  assert.match(parseHostileArgs(['--unit-shard=2/4', '--suite=mcp']).error, /requires the unit suite/);
  assert.match(parseHostileArgs(['--unit-shard=1/4', '--unit-shard=2/4']).error, /Invalid unit shard/);
  assert.deepEqual(buildSuiteArgs('unit', 'win32', {}, parseHostileArgs([]).unitShard), SUITES.unit.args);
  for (const invalid of ['', '1', '0/4', '5/4', '1/0', '1/4x', '1/2 --help']) {
    assert.match(parseHostileArgs([`--unit-shard=${invalid}`]).error, /Invalid unit shard/);
  }
});

test('#652: prepublish-e2e covers every channel and rejects unknown checks', () => {
  assert.deepEqual([...CHECKS], ['npm-pack', 'homebrew', 'install-sh', 'install-ps1', 'hm-exe']);
  assert.deepEqual(parsePrepublishArgs(['--check', 'hm-exe', '--check=npm-pack']).checks, ['hm-exe', 'npm-pack']);
  assert.match(parsePrepublishArgs(['--check', 'nope']).error, /Unknown check/);
  assert.ok(METACHAR_ARGS.includes('$(echo pwned)') && METACHAR_ARGS.includes('&echo pwned'));
});

test('#652: hostile-env CI leg and pre-publish E2E are declared, gated, and documented', () => {
  const scripts = JSON.parse(read('package.json')).scripts;
  assert.equal(scripts['test:hostile'], 'node ./scripts/hostile-env-run.mjs');
  assert.equal(scripts['test:prepublish'], 'node ./scripts/prepublish-e2e.mjs');
  const ci = read('.github', 'workflows', 'ci.yml');
  assert.match(ci, /needs: \[[^\]]*hostile-env[^\]]*\]/);
  assert.ok(ci.includes('check hostile-env "${RESULT_HOSTILE_ENV}" "${hostile_skip}"'));
  const release = read('.github', 'workflows', 'release.yml');
  assert.ok(release.includes('uses: ./.github/workflows/prepublish-e2e.yml'));
  assert.ok(read('.github', 'workflows', 'prepublish-e2e.yml').includes('run: npm run test:prepublish\n'));
  assert.match(release, /needs: \[advisory-gate, build-windows-launchers, live-e2e, node-compat, node-compat-windows, hostile-env-macos, prepublish-e2e, validate, arm64-linux\]/);
  const docs = read('docs', 'ci.md');
  assert.ok(docs.includes('npm run test:hostile') && docs.includes('npm run test:prepublish'));
});

test('#748, #1087: CI and nightly QA use the same hostile suite, scoping long-path via include_long_path and keeping Ubuntu in merge_group', () => {
  const workflow = (name) => read('.github', 'workflows', name);
  const ci = workflow('ci.yml');
  const nightly = workflow('nightly-qa.yml');
  const hostile = workflow('hostile-env.yml');
  assert.match(ci, /\n  push:\n    branches: \[main\]/);
  assert.match(ci, /\n  pull_request:\n/);
  assert.match(ci, /\n  merge_group:\n    types: \[checks_requested\]/);
  assert.match(nightly, /\n  schedule:\n    - cron:/);
  assert.match(
    ci,
    /\n  hostile-env:(?: #[^\n]*)?\n    needs: changes\n    if: github\.event_name != 'push' && needs\.changes\.outputs\.docs_only != 'true' && needs\.changes\.outputs\.hostile_env_relevant != 'false'\n    uses: \.\/\.github\/workflows\/hostile-env\.yml\n    with:\n      include_long_path: \$\{\{ github\.event_name != 'pull_request' \|\| needs\.changes\.outputs\.hostile_long_path_relevant == 'true' \|\| needs\.changes\.outputs\.fail_closed == 'true' \}\}\n(?=\n  \S)/
  );
  assert.match(nightly, /\n  hostile-env:(?: #[^\n]*)?\n    uses: \.\/\.github\/workflows\/hostile-env\.yml\n(?=\n  \S)/);
  assert.match(hostile, /\n  workflow_call:\n    inputs:\n      include_long_path:\n[\s\S]*?type: boolean\n        default: true\n/);
  assert.match(hostile, /runs-on: \$\{\{ matrix\.os \}\}/);
  assert.ok(hostile.includes('HOSTILE_ARGS: ${{ matrix.args }}'));
  assert.ok(hostile.includes('HOSTILE_SHARD: ${{ matrix.profile_shard }}'));
  assert.ok(hostile.includes('set -- "$@" "--shard=${HOSTILE_SHARD}"'));
  assert.ok(hostile.includes('export HM_TEST_CONCURRENCY=2'));
  assert.ok(hostile.includes('UNIT_SHARD: ${{ matrix.shard }}'));
  assert.ok(hostile.includes('set -- "$@" "${HOSTILE_ARGS}"'));
  assert.ok(hostile.includes('set -- "$@" "--unit-shard=${UNIT_SHARD}"'));
  assert.ok(hostile.includes('npm run test:hostile -- "$@"'));
  const matrix = hostile.match(
    /include: >-\s+\$\{\{ fromJSON\(inputs\.macos_only\s+&& '([^']+)'\s+\|\| github\.event_name == 'merge_group'\s+&& '([^']+)'\s+\|\| \(inputs\.include_long_path\s+&& '([^']+)'\s+\|\| '([^']+)'\)\) \}\}/
  );
  assert.ok(matrix, 'select the include list before Actions allocates runners');
  const ubuntu = { name: 'ubuntu', os: 'ubuntu-latest', args: '' };
  const macos = { name: 'macos', os: 'macos-latest', args: '' };
  const windows = [1, 2, 3, 4].map((i) => ({
    name: `windows ${i}/4`, os: 'windows-latest', args: '', shard: `${i}/4`,
  }));
  const windowsLongPath = [1, 2, 3, 4].map((i) => ({
    name: `windows long path ${i}/4`, os: 'windows-latest', args: '--long-path', shard: `${i}/4`,
  }));
  assert.deepEqual(JSON.parse(matrix[1]), [macos]);
  assert.deepEqual(JSON.parse(matrix[2]), [ubuntu]);
  assert.deepEqual(JSON.parse(matrix[3]), [ubuntu, ...windows, ...windowsLongPath]);
  assert.deepEqual(JSON.parse(matrix[4]), [ubuntu, ...windows]);
  assert.match(hostile, /macos_only:\n        description: [^\n]+\n        type: boolean\n        default: false/);
  for (const caller of [ci, nightly, workflow('release.yml')]) {
    const job = caller.split('\n  hostile-env-macos:')[1]?.split('\n\n')[0];
    assert.ok(job?.includes('uses: ./.github/workflows/hostile-env.yml\n    with:\n      macos_only: true'));
    if (caller === ci) {
      assert.match(job, /^    if: github\.event_name != 'merge_group' && /m);
    } else {
      assert.doesNotMatch(job, /\n    if:/);
    }
  }
  for (const jobs of [windows, windowsLongPath]) {
    const suites = jobs.flatMap(({ args, shard }) => {
      const flag = `--unit-shard=${shard}`;
      const opts = parseHostileArgs([args, flag].filter(Boolean));
      assert.equal(opts.error, undefined);
      const extras = shard === '1/4' ? ['matrix', 'mcp'] : [];
      assert.deepEqual(opts.suites, ['unit', ...extras]);
      assert.deepEqual(buildSuiteArgs('unit', 'win32', {}, opts.unitShard), ['--test', `--test-shard=${shard}`, ...SUITES.unit.args.slice(1)]);
      return opts.suites;
    });
    assert.deepEqual(suites, ['unit', 'matrix', 'mcp', 'unit', 'unit', 'unit']);
  }
});

test('#652: a hook under a home with $, quotes, and spaces still gets its CRLF shebang check', () => {
  withTemp((root) => {
    const home = path.join(root, "it's $HOME & ' $& x");
    const script = path.join(home, '.claude', 'hooks', 'e2e.sh');
    fs.mkdirSync(path.dirname(script), { recursive: true });
    fs.writeFileSync(script, '#!/bin/sh\r\nexit 0\r\n');
    fs.writeFileSync(
      path.join(home, '.claude', 'settings.json'),
      JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: 'command', command: 'bash ~/.claude/hooks/e2e.sh' }] }] } })
    );
    const { issues } = collectHookHygieneIssues({}, { homeDir: home, cwd: home });
    assert.ok(issues.some((i) => i.kind === 'hook-crlf'), JSON.stringify(issues).slice(0, 300));
  });
});

test("#652: a home path with a single quote is redacted inside a POSIX single-quoted fix hint", () => {
  const home = "/tmp/it's a home/user";
  const hint = `Fix: run \`chmod 600 '/tmp/it'\\''s a home/user/.claude/.credentials.json'\`.`;
  const out = redactSensitiveOutput(hint, home);
  assert.ok(!out.includes('a home'), out);
  assert.ok(out.includes("'~/.claude/.credentials.json'"), out);
});
