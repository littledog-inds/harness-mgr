import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { classifyNodeManager } from '../src/node-runtime.js';

const checker = fileURLToPath(new URL('../scripts/lib/arm64-release-checks.mjs', import.meta.url));
const home = '/qa/home';
const tarball = home + '/.local/share/node-v24.24.0-linux-arm64/bin/node';
const classify = (file, platform = 'linux', real = file) =>
  classifyNodeManager(file, { platform, homedir: home, env: {}, realpathSync: () => real, existsSync: () => false }).id;

test('#725 Linux and WSL recognize the official tarball under the active home, including a symlink to it', () => {
  assert.equal(classify(tarball), 'official');
  assert.equal(classify('/qa/link', 'linux', tarball), 'official');
  for (const file of [
    tarball.replace(home, '/other'),
    tarball.replace('24.24.0', '24x24x0'),
    tarball.replace('/bin/node', '/wrapper/bin/node'),
    tarball + '-wrapper',
    tarball.replace('linux-arm64', 'darwin-arm64'),
  ]) assert.equal(classify(file), 'unknown');
  assert.equal(classify(tarball, 'linux', '/qa/other-node'), 'unknown');
  for (const platform of ['darwin', 'win32']) assert.equal(classify(tarball, platform), 'unknown');
});

function check(stage, report, pass) {
  const result = spawnSync(process.execPath, [checker, stage], {
    input: typeof report === 'string' ? report : JSON.stringify(report),
    encoding: 'utf8', shell: false, timeout: 10000,
  });
  assert.ifError(result.error);
  assert.equal(result.status, pass ? 0 : 1);
  assert.ok(!result.stderr.includes('PRIVATE-FIXTURE'));
}

test('#725 report checks reject missing, malformed or incorrect Node reports', () => {
  const runtime = { execPath: process.execPath, manager: { id: 'official' } };
  check('status', { harnesses: [], nodeRuntime: runtime }, true);
  check('doctor', { items: [], nodeRuntime: runtime }, true);
  check('doctor', { items: [], nodeRuntime: { ...runtime, manager: { id: 'unknown' } } }, false);
  check('status', { harnesses: [], nodeRuntime: { ...runtime, execPath: '/PRIVATE-FIXTURE' } }, false);
  check('doctor', 'PRIVATE-FIXTURE', false);
});

test('#725 install and isolation checks reject fallback routes and leaked host gh', () => {
  const apt = { ok: true, id: 'util-gh', command: 'apt-get install -y gh' };
  check('install', apt, true);
  check('install', { ...apt, command: 'go install' }, false);
  check('install', { ...apt, installedPrerequisites: ['util-go'] }, false);
  check('install', { ...apt, ok: false }, false);
  const visible = { utilities: [{ id: 'util-gh', installed: true }] };
  check('installed', visible, true);
  check('installed', { utilities: [] }, false);
  check('isolated', visible, false);
  check('isolated', { utilities: [] }, true);
});
