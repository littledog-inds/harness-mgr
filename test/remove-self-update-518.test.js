// #518: remove deprecated `hm self-update` / `selfupdate` in v3.0.0 while keeping `hm update` and `-U`/`--update`.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  COMMAND_SPECS,
  CliError,
  createUnknownCommandError,
  findCommandSpec,
} from '../src/cli/shared.js';
import { analyzeStartup, parseStartupArgs } from '../src/cli/dispatch.js';
import {
  generateBashCompletion,
  generateFishCompletion,
  generatePwshCompletion,
  generateZshCompletion,
} from '../src/cli/completion.js';
import { extractCompletionTopLevelCommands } from '../scripts/cli-matrix.mjs';
import { rmTemp } from './helpers/rm-temp.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BIN = path.join(REPO_ROOT, 'bin', 'hm.js');

function runHm(dir, args, extraEnv = {}) {
  const res = spawnSync(process.execPath, [BIN, ...args], {
    cwd: dir,
    env: {
      ...process.env,
      HOME: dir,
      USERPROFILE: dir,
      APPDATA: dir,
      LOCALAPPDATA: dir,
      XDG_CONFIG_HOME: dir,
      XDG_CACHE_HOME: dir,
      XDG_DATA_HOME: dir,
      HM_CONFIG_DIR: path.join(dir, 'config'),
      HM_CACHE_DIR: path.join(dir, 'cache'),
      NO_COLOR: '1',
      HM_NO_WELCOME: '1',
      HM_NO_DEPRECATION: '1',
      HM_OFFLINE: '1',
      ...extraEnv,
    },
    encoding: 'utf8',
    shell: false,
    timeout: 30_000,
    windowsHide: true,
  });
  assert.ifError(res.error);
  return res;
}

test('#518: self-update and selfupdate are unregistered and produce exit-2 UNKNOWN_COMMAND with hm update hint', () => {
  assert.equal(COMMAND_SPECS.some((s) => s.name === 'self-update' || s.aliases.includes('selfupdate')), false);
  assert.equal(findCommandSpec('self-update'), null);
  assert.equal(findCommandSpec('selfupdate'), null);
  assert.equal(findCommandSpec('SELF-UPDATE'), null);

  for (const raw of ['self-update', 'selfupdate', 'SELF-UPDATE', 'SelfUpdate']) {
    const err = createUnknownCommandError(raw);
    assert.ok(err instanceof CliError);
    assert.equal(err.exitCode, 2);
    assert.equal(err.code, 'UNKNOWN_COMMAND');
    assert.match(err.message, /removed in v3\.0\.0/i);
    assert.match(err.message, /hm update/);
    assert.match(err.hint, /hm update/);
    assert.deepEqual(err.details, { suggestion: 'hm update', removedIn: 'v3.0.0' });
  }

  // Prototype-property names must not trigger REMOVED_COMMANDS.
  for (const protoName of ['__proto__', 'constructor', 'toString']) {
    const err = createUnknownCommandError(protoName);
    assert.equal(err.exitCode, 2);
    assert.equal(err.code, 'UNKNOWN_COMMAND');
    assert.doesNotMatch(err.message, /removed in v3\.0\.0/i);
  }

  // Startup analysis treats removed commands as read-only usage errors (no legacy migration).
  const startup = analyzeStartup(parseStartupArgs(['self-update', '--apply']));
  assert.equal(startup.resolvedCmdName, null);
  assert.equal(startup.isReadOnlyInvocation, true);
  assert.equal(startup.shouldSkipConfigLoad, true);
});

test('#518: completions, help, man page, and docs exclude hm self-update', (t) => {
  const shells = [
    ['pwsh', generatePwshCompletion()],
    ['bash', generateBashCompletion()],
    ['zsh', generateZshCompletion()],
    ['fish', generateFishCompletion()],
  ];
  for (const [shell, script] of shells) {
    const cmds = extractCompletionTopLevelCommands(shell, script);
    assert.ok(cmds, `${shell} completion must expose top-level commands`);
    assert.equal(cmds.has('self-update'), false, `${shell} completion must not list self-update`);
    assert.equal(cmds.has('selfupdate'), false, `${shell} completion must not list selfupdate`);
    assert.equal(cmds.has('update'), true, `${shell} completion must keep update`);
  }

  const manText = fs.readFileSync(path.join(REPO_ROOT, 'man', 'hm.1'), 'utf8');
  assert.equal(/hm self\\-update/.test(manText), false, 'man/hm.1 must not contain hm self-update');
  assert.equal(/\bselfupdate\b/.test(manText), false, 'man/hm.1 must not contain selfupdate');
  assert.match(manText, /\.B hm update /);

  const cliRef = fs.readFileSync(path.join(REPO_ROOT, 'docs', 'cli-reference.md'), 'utf8');
  assert.equal(cliRef.includes('hm self-update'), false, 'docs/cli-reference.md must not document hm self-update');
  assert.equal(cliRef.includes('`selfupdate`'), false, 'docs/cli-reference.md must not document selfupdate');

  const installDoc = fs.readFileSync(path.join(REPO_ROOT, 'docs', 'install.md'), 'utf8');
  assert.equal(installDoc.includes('hm self-update'), false, 'docs/install.md must not document hm self-update');

  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hm-518-help-')));
  t.after(() => rmTemp(dir));
  for (const args of [['--help'], ['help']]) {
    const res = runHm(dir, args);
    assert.equal(res.status, 0, res.stderr);
    assert.equal(res.stdout.includes('hm self-update'), false, `${args.join(' ')} must not list hm self-update`);
    assert.equal(res.stdout.includes('selfupdate'), false, `${args.join(' ')} must not list selfupdate`);
    assert.match(res.stdout, /hm update\b/);
  }
});

test('#518 CLI: invoking hm self-update / selfupdate exits 2 with a clear hint pointing to hm update', (t) => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hm-518-cli-')));
  t.after(() => rmTemp(dir));

  for (const args of [
    ['self-update'],
    ['selfupdate'],
    ['SELF-UPDATE'],
    ['self-update', '--check'],
    ['self-update', '--dry-run'],
    ['self-update', '--apply'],
    ['self-update', '--help'],
    ['help', 'self-update'],
    ['help', 'selfupdate'],
  ]) {
    const res = runHm(dir, args);
    assert.equal(res.status, 2, `${args.join(' ')}: stdout=${res.stdout} stderr=${res.stderr}`);
    assert.equal(res.stdout, '', `${args.join(' ')} must not write stdout`);
    assert.match(res.stderr, /Code: UNKNOWN_COMMAND/, `${args.join(' ')} missing UNKNOWN_COMMAND`);
    assert.match(res.stderr, /Try:.*hm update/, `${args.join(' ')} missing hm update hint`);
  }

  for (const args of [['self-update', '--json'], ['self-update', '--check', '--json'], ['selfupdate', '--json']]) {
    const res = runHm(dir, args);
    assert.equal(res.status, 2, `${args.join(' ')}: ${res.stderr}`);
    const payload = JSON.parse(res.stdout);
    assert.equal(payload.ok, false);
    assert.equal(payload.code, 'UNKNOWN_COMMAND');
    assert.match(String(payload.error || ''), /hm update/);
    assert.match(String(payload.hint || ''), /hm update/);
    assert.equal(payload.suggestion, 'hm update');
    assert.equal(payload.removedIn, 'v3.0.0');
  }

  // Must not create config dir or migrate state on removed-command invocation.
  assert.equal(fs.existsSync(path.join(dir, 'config')), false, 'removed command must stay read-only');
});

test('#518 CLI: hm update (self/hm/--check/--dry-run/--all) and root --update/-U still work', (t) => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hm-518-keep-')));
  t.after(() => rmTemp(dir));

  // Offline check returns exit 1 (offline error, NOT exit 2 usage error) across all self-update forms.
  for (const args of [
    ['update', '--check', '--json'],
    ['update', 'self', '--check', '--json'],
    ['update', 'hm', '--check', '--json'],
    ['--update', '--check', '--json'],
    ['-U', '--check', '--json'],
  ]) {
    const res = runHm(dir, args);
    assert.equal(res.status, 1, `${args.join(' ')}: stdout=${res.stdout} stderr=${res.stderr}`);
    const payload = JSON.parse(res.stdout);
    assert.equal(payload.offline, true, `${args.join(' ')} must reach self-update offline check`);
  }

  // Harness update routes (--all and <harness-id>) reach the harness updater (exit 1 OFFLINE_MODE, not exit 2).
  for (const args of [
    ['update', '--all', '--dry-run', '--json'],
    ['update', 'claude', '--dry-run', '--json'],
  ]) {
    const res = runHm(dir, args, { PATH: path.dirname(process.execPath) });
    assert.equal(res.status, 1, `${args.join(' ')}: stdout=${res.stdout} stderr=${res.stderr}`);
    const payload = JSON.parse(res.stdout);
    assert.equal(payload.ok, false);
    assert.equal(payload.code, 'OFFLINE_MODE');
  }
});
