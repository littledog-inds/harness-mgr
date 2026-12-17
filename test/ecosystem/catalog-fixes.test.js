import test from 'node:test';
import assert from 'node:assert/strict';
import { getHarnessById } from '../../src/catalog.js';
import { resolveUpdateAction } from '../../src/scanner.js';

test('#200: OpenCode catalog uses v2 installer and native 1.x updates pass --major', () => {
  const opencode = getHarnessById('opencode');
  assert.ok(opencode);
  assert.equal(opencode.wslInstall, 'curl -fsSL https://opencode.ai/v2/install | bash');
  assert.deepEqual(opencode.defaultInstall.args, ['install', '-g', '@opencode/cli@latest']);

  const v1Action = resolveUpdateAction({
    id: 'opencode',
    source: 'native (~/.opencode/bin)',
    installedVersion: '1.19.6',
    inPath: false,
    activePath: '/home/user/.opencode/bin/opencode',
  });
  assert.deepEqual(v1Action, {
    label: 'opencode upgrade --major',
    cmd: '/home/user/.opencode/bin/opencode',
    args: ['upgrade', '--major'],
  });

  const v1PrefixAction = resolveUpdateAction({
    id: 'opencode',
    source: 'native (~/.opencode/bin)',
    installedVersion: 'v1.19.6',
    inPath: true,
    activePath: '/home/user/.opencode/bin/opencode',
  });
  assert.deepEqual(v1PrefixAction, {
    label: 'opencode upgrade --major',
    cmd: 'opencode',
    args: ['upgrade', '--major'],
  });

  const v2Action = resolveUpdateAction({
    id: 'opencode',
    source: 'native (~/.opencode/bin)',
    installedVersion: '2.4.5',
    inPath: true,
    activePath: '/home/user/.opencode/bin/opencode',
  });
  assert.deepEqual(v2Action, {
    label: 'opencode upgrade',
    cmd: 'opencode',
    args: ['upgrade'],
  });

  const npmAction = resolveUpdateAction({
    id: 'opencode',
    source: 'npm (@opencode/cli)',
    npmPackage: '@opencode/cli',
    installedVersion: '2.4.2',
  });
  assert.deepEqual(npmAction, {
    label: 'npm install -g @opencode/cli@latest',
    cmd: 'npm',
    args: ['install', '-g', '@opencode/cli@latest'],
  });
});

test('#200: Pi catalog defaults and fallback update action use @earendil-works/pi-coding-agent', () => {
  const pi = getHarnessById('pi');
  assert.ok(pi);
  assert.deepEqual(pi.defaultInstall.args, ['install', '-g', '@earendil-works/pi-coding-agent@latest']);
  assert.equal(pi.wslInstall, 'npm install -g @earendil-works/pi-coding-agent@latest');

  const fallbackUpdate = resolveUpdateAction({ id: 'pi', source: 'PATH', npmPackage: null });
  assert.deepEqual(fallbackUpdate, {
    label: 'npm install -g @earendil-works/pi-coding-agent@latest',
    cmd: 'npm',
    args: ['install', '-g', '@earendil-works/pi-coding-agent@latest'],
  });

  const legacyUpdate = resolveUpdateAction({
    id: 'pi',
    source: 'npm (@mariozechner/pi-coding-agent)',
    npmPackage: '@mariozechner/pi-coding-agent',
  });
  assert.deepEqual(legacyUpdate, {
    label: 'npm install -g @mariozechner/pi-coding-agent@latest',
    cmd: 'npm',
    args: ['install', '-g', '@mariozechner/pi-coding-agent@latest'],
  });
});
