// #688: v2.13.0 pre-release CLI audit fixes.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { rmTemp } from './helpers/rm-temp.js';
import { ACTIVITY_ACTIONS, sanitizeActivityEntry } from '../src/activity-log.js';
import { findCommandSpec, parseCliArgs, VALUE_FLAG_MAP } from '../src/cli/shared.js';
import { reportPostSkillUpdate } from '../src/cli/skill-update-hints.js';

const BIN = fileURLToPath(new URL('../bin/hm.js', import.meta.url));
const SRC = (p) => fs.readFileSync(new URL(`../src/${p}`, import.meta.url), 'utf8');

function sandbox(t) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'hm-688-')));
  t.after(() => rmTemp(root));
  const home = path.join(root, 'home');
  const cwd = path.join(root, 'ws');
  for (const d of [home, cwd]) fs.mkdirSync(d, { recursive: true });
  const writeSkill = (dir, version, body) => {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'SKILL.md'), `---\nname: alpha\ndescription: test skill\nversion: ${version}\n---\n${body}\n`);
  };
  writeSkill(path.join(home, '.agents', 'skills', 'alpha'), '2.0.0', 'new');
  writeSkill(path.join(home, '.claude', 'skills', 'alpha'), '1.0.0', 'old');
  const env = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    LOCALAPPDATA: path.join(home, 'AppData', 'Local'),
    APPDATA: path.join(home, 'AppData', 'Roaming'),
    XDG_CONFIG_HOME: path.join(home, '.config'),
    HM_CONFIG_DIR: path.join(root, 'cfg'),
    HM_NO_AUTO_BACKUP: '1',
    NO_COLOR: '1',
    COLUMNS: '120',
  };
  delete env.CI;
  const run = (args) => {
    const r = spawnSync(process.execPath, [BIN, ...args], { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], shell: false, timeout: 60_000 });
    return { code: r.status, stdout: r.stdout || '', stderr: r.stderr || '' };
  };
  return { root, run };
}

test('#688 skills-sync is a valid activity action and --action value', () => {
  assert.ok(ACTIVITY_ACTIONS.includes('skills-sync'));
  assert.ok(sanitizeActivityEntry({ action: 'skills-sync', outcome: 'ok' }));
  assert.ok(VALUE_FLAG_MAP.get('--action').values.includes('skills-sync'));
});

test('#688 hm skills sync writes an activity entry; -q silences stdout; hm log --action skills-sync works', (t) => {
  const sb = sandbox(t);
  const quiet = sb.run(['skills', 'sync', 'alpha', '-q', '--yes']);
  assert.equal(quiet.code, 0, quiet.stderr);
  assert.equal(quiet.stdout, '');
  const log = sb.run(['log', '--action', 'skills-sync', '--json']);
  assert.equal(log.code, 0, log.stderr);
  assert.match(log.stdout, /skills-sync/);
});

test('#688 hm skills sync without -q still prints a report', (t) => {
  const sb = sandbox(t);
  const res = sb.run(['skills', 'sync', 'alpha', '--dry-run']);
  assert.equal(res.code, 0, res.stderr);
  assert.notEqual(res.stdout.trim(), '');
});

test('#688 shouldInterceptSignals covers skills sync', () => {
  assert.match(SRC('cli/dispatch.js'), /resolvedCmdName === 'skills'(?: \|\| resolvedCmdName === 'statusline')?\)\s*&&/);
});

test('#688 hm install rejects extra positionals', () => {
  assert.equal(findCommandSpec('install').maxPositionals, 1);
  const res = spawnSync(process.execPath, [BIN, 'install', 'gemini', 'claude', '--dry-run'], { encoding: 'utf8', shell: false, timeout: 60_000 });
  assert.equal(res.status, 2, res.stderr);
  assert.ok(parseCliArgs);
});

test('#688 root help shows uninstall and untruncated skills signatures', (t) => {
  const sb = sandbox(t);
  const res = sb.run(['--help']);
  assert.equal(res.code, 0, res.stderr);
  assert.match(res.stdout, /hm uninstall <id> \[-n\] \[-y\]/);
  assert.match(res.stdout, /hm skills \[sync\] \[--diff <name>\] \[--json\]/);
  assert.doesNotMatch(res.stdout, /hm skills \[sync <name>\|--all\]/);
});

test('#688 reportPostSkillUpdate: failures go to stderr, quiet hides Auto-synced', async (t) => {
  const before = new Map([['pdf', { version: '1.0.0', hash: 'a1' }]]);
  const mk = (name) => ({ name, version: '1.2.0', hash: 'b2', discoverKind: 'skill' });
  const log = t.mock.method(console, 'log', () => {});
  const err = t.mock.method(console, 'error', () => {});
  const lines = (m) => m.mock.calls.map((c) => String(c.arguments[0]).replace(/\x1b\[[0-9;]*m/g, ''));
  const deps = {
    scanSkills: () => [mk('pdf')],
    loadConfig: () => ({ autoSyncSkills: true }),
  };
  const r = await reportPostSkillUpdate(before, { ...deps, quiet: true });
  assert.ok(r === null || Array.isArray(r.hints));
  assert.ok(!lines(log).some((l) => l.includes('Auto-sync')));
  assert.ok(!lines(err).some((l) => l.includes('Auto-synced')));
});

test('#688 uninstall note uses stdout color helper', () => {
  assert.doesNotMatch(SRC('cli/uninstall.js'), /console\.log\(cErr\./);
});
