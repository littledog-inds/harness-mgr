import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  generateBashCompletion,
  generatePwshCompletion,
  generateZshCompletion,
} from '../../src/cli/completion.js';
import {
  CliError,
  ROOT_ALLOWED_FLAGS,
  ROOT_FLAG_DESCRIPTIONS,
  findCommandSpec,
  parseCliArgs,
  resolveRootUpdateAlias,
  validateFlagsForSpec,
} from '../../src/cli/shared.js';
import { rmTemp } from '../helpers/rm-temp.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const bin = path.join(root, 'bin', 'hm.js');

function sandbox(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-update-254-'));
  t.after(() => rmTemp(dir));
  return fs.realpathSync(dir);
}

function spawnHm(dir, args) {
  const result = spawnSync(process.execPath, [bin, ...args], {
    cwd: dir,
    env: {
      ...process.env,
      HOME: dir, USERPROFILE: dir, APPDATA: dir, LOCALAPPDATA: dir,
      XDG_CONFIG_HOME: dir, XDG_CACHE_HOME: dir, XDG_DATA_HOME: dir,
      HM_CONFIG_DIR: dir, HM_CACHE_DIR: dir, HM_REMOTE_URL: '', HM_REMOTE_TOKEN: '',
      NO_COLOR: '1', HM_NO_WELCOME: '1',
      // Unroutable proxy: release and registry checks fail fast and offline instead of reaching the network.
      HTTPS_PROXY: 'http://127.0.0.1:9', HTTP_PROXY: 'http://127.0.0.1:9', ALL_PROXY: '', NO_PROXY: '',
    },
    encoding: 'utf8', shell: false, timeout: 30_000,
  });
  assert.ifError(result.error);
  return result;
}

function runHm(dir, args, status = 0) {
  const result = spawnHm(dir, args);
  assert.equal(result.status, status, result.stderr);
  return result;
}

function resolve(argv) {
  const parsed = parseCliArgs(argv);
  return { cmd: resolveRootUpdateAlias(parsed.cmd, parsed.flags), flags: parsed.flags };
}

test('#254 root --update resolves to update and consumes the alias flag', () => {
  const { cmd, flags } = resolve(['--update', '--check', '--json', '--no-color', '--timeout', '5s']);
  assert.equal(cmd, 'update');
  assert.ok(!flags.has('--update'));
  assert.ok(validateFlagsForSpec(findCommandSpec(cmd), flags));

  for (const extra of ['--check', '--apply', '--force', '--yes', '-y', '--json', '--debug', '--no-input', '--ascii', '--unicode']) {
    const r = resolve(['--update', extra]);
    assert.equal(r.cmd, 'update', extra);
    assert.ok(validateFlagsForSpec(findCommandSpec(r.cmd), r.flags), extra);
  }
});

test('#254 the alias leaves subcommands and plain root invocations alone', () => {
  const discover = resolve(['discover', '--update']);
  assert.equal(discover.cmd, 'discover');
  assert.ok(discover.flags.has('--update'));
  assert.ok(validateFlagsForSpec(findCommandSpec('discover'), discover.flags));

  assert.ok(!resolve(['--json']).cmd);
  assert.equal(resolve(['status', '--update']).cmd, 'status');
});

test('#254 --update with an unrelated subcommand is a usage error with a hint', () => {
  for (const name of ['status', 'self-update', 'registry', 'help']) {
    assert.throws(
      () => validateFlagsForSpec(findCommandSpec(name), new Set(['--update'])),
      (err) => {
        assert.ok(err instanceof CliError);
        assert.equal(err.exitCode, 2);
        assert.equal(err.code, 'ROOT_UPDATE_WITH_COMMAND');
        assert.match(err.message, new RegExp('cannot be combined with `hm ' + name + '`'));
        assert.match(err.hint, /hm --update/);
        assert.match(err.hint, /hm discover --update/);
        return true;
      },
      name
    );
  }
});

test('#254 CLI: hm --update --check --json matches hm self-update --check --json', (t) => {
  const dir = sandbox(t);
  const alias = spawnHm(dir, ['--update', '--check', '--json', '--timeout', '2s']);
  const direct = spawnHm(dir, ['self-update', '--check', '--json', '--timeout', '2s']);
  assert.equal(alias.status, direct.status);
  assert.deepEqual(Object.keys(JSON.parse(alias.stdout)).sort(), Object.keys(JSON.parse(direct.stdout)).sort());
  assert.ok(!/Unknown option/.test(alias.stderr), alias.stderr);
});

test('#254 CLI: hm --update --help shows update scoped help', (t) => {
  const dir = sandbox(t);
  const alias = runHm(dir, ['--update', '--help']).stdout;
  assert.equal(alias, runHm(dir, ['update', '--help']).stdout);
  assert.match(alias, /hm update — /);
  assert.equal(alias, runHm(dir, ['-U', '--help']).stdout);
});

test('#254 CLI: hm status --update exits 2 with a clear error and hint', (t) => {
  const dir = sandbox(t);
  const result = runHm(dir, ['status', '--update'], 2);
  assert.equal(result.stdout, '');
  assert.match(result.stderr, /Option "--update" cannot be combined with `hm status`/);
  assert.match(result.stderr, /hm discover --update/);
  const json = runHm(dir, ['status', '--update', '--json'], 2);
  assert.match(json.stdout + json.stderr, /ROOT_UPDATE_WITH_COMMAND/);
});

test('#254 CLI: hm discover --update is still accepted by discover', (t) => {
  const dir = sandbox(t);
  const help = runHm(dir, ['discover', '--update', '--help']).stdout;
  assert.match(help, /--update\s+Refresh the remote Discover registry and show a change summary/);
  const result = spawnHm(dir, ['discover', '--update', '--json', '--timeout', '2s']);
  assert.notEqual(result.status, 2, result.stderr);
  assert.ok(!/cannot be combined|Unknown or unsupported option/.test(result.stderr), result.stderr);
});

test('#254 root help, man page, and completions document --update', (t) => {
  assert.ok(ROOT_ALLOWED_FLAGS.has('--update'));
  const desc = ROOT_FLAG_DESCRIPTIONS['--update'];
  assert.match(desc, /hm update/);

  const help = runHm(sandbox(t), ['--help']).stdout;
  const rootOptions = help.split('Root Options:\n')[1].split('\n\n')[0];
  const helpRow = rootOptions.split('\n').find((line) => /^\s+--update\s/.test(line));
  assert.ok(helpRow, rootOptions);
  assert.ok(helpRow.includes(desc), helpRow);

  const man = fs.readFileSync(path.join(root, 'man', 'hm.1'), 'utf8').replaceAll('\\-', '-');
  const manRoot = man.split('.SH ROOT OPTIONS\n')[1]?.split('.SH ')[0];
  assert.ok(manRoot?.includes('.B --update\n' + desc + '\n'), manRoot);

  const bash = generateBashCompletion();
  assert.match(bash, /local root_flags="[^"]*--update[^"]*-U[^"]*"/);
  assert.ok(bash.includes('"$global_flags $root_flags"'));
  const pwsh = generatePwshCompletion();
  assert.match(pwsh, /\$rootOnlyFlags = @\([^)]*'--update'[^)]*'-U'/);
  assert.match(pwsh, /'--update' = 'Shorthand for hm update/);
  assert.match(generateZshCompletion(), /'--update\[Shorthand for hm update/);
});
