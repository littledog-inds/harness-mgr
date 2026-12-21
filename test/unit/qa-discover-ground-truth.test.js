import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { LEGACY_LINUX_REX_GUI_PATHS } from '../../src/rex-sandbox.js';
import { createProbe, ProbeError } from '../../scripts/lib/discover-ground-truth.mjs';
import { auditDiscover } from '../../scripts/qa-discover-ground-truth.mjs';

test('OS evidence fails an uninstalled utility and passes an installed one', () => {
  const utility = { id: 'util-node', checkCmd: 'node' };
  const probe = createProbe({ platform: 'linux', isWsl: false, appDirs: [],
    exec: () => '/usr/local/bin/node', file: file => file === '/usr/local/bin/node' });
  for (const installed of [false, true]) {
    const result = auditDiscover({
      discover: [{ ...utility, discoverKind: 'utility', alreadyInstalled: installed }],
      status: { harnesses: [], desktopApps: [], utilities: installed ? [utility] : [] },
      registry: { apps: [], harnesses: [], utilities: [utility] }, catalog: [], probe,
    });
    assert.equal(result.exitCode, installed ? 0 : 1);
    assert.deepEqual(result.differences, installed ? [] : ['util-node discover=false status=false OS=command -v']);
  }
});

test('a shared MSIX family requires evidence of the specific product', () => {
  const app = { sharedAppx: { name: 'Example', exeName: 'Fixture.exe' } };
  const probe = createProbe({ platform: 'win32', system: 'C:\\Windows\\System32',
    exec: file => file.endsWith('powershell.exe') ? 'Example_publisher|C:\\Apps\\Example\r\n' : '',
    file: file => file === 'C:\\Apps\\Example\\app\\Fixture.exe' });
  assert.equal(probe({}, app), 'Get-AppxPackage');
  assert.equal(probe({}, { sharedAppx: { name: 'Example', exeName: 'Other.exe' } }), null);
  assert.equal(probe({}, { appxNames: ['Example'], appxFamilyName: 'Example_other' }), null);
});

test('WSL removes normalized Windows paths before command lookup', () => {
  const probe = createProbe({ platform: 'linux', isWsl: true, appDirs: [],
    env: { PATH: '/usr/../mnt/c/Tools:/usr/bin' },
    exec: (file, args, opts) => {
      assert.equal(opts.env.PATH, '/usr/bin');
      return '';
    }, file: () => false });
  assert.equal(probe({ checkCmd: 'fixture' }), null);
});

test('archived catalog entries are absent by design', () => {
  const result = auditDiscover({
    discover: [{ id: 'util-node', discoverKind: 'utility', alreadyInstalled: false }],
    status: { harnesses: [], desktopApps: [], utilities: [] },
    registry: { apps: [{ id: 'app-cursor', archived: true }], harnesses: [],
      utilities: [{ id: 'util-gh', archived: true }] },
    catalog: [], probe: () => null,
  });
  assert.deepEqual(result.differences, []);
});

test('a remote editor helper and Copilot shim are insufficient evidence', () => {
  const paths = new Map([['code', '/tmp/remote-cli/code'], ['copilot', '/tmp/copilot-shim/copilot']]);
  const probe = createProbe({ platform: 'linux', isWsl: false, appDirs: [],
    exec: (_, args) => paths.get(args.at(-1)) || '', file: file => [...paths.values()].includes(file) });
  assert.equal(probe({ id: 'app-vscode' }, { id: 'vscode', companionBinaries: [{ kind: 'cli', command: 'code' }] }), null);
  assert.equal(probe({ id: 'copilot', commands: ['copilot'] }), null);
});

test('Linux and WSL reject resolved Rex GUI paths before reading binary headers', t => {
  const link = '/usr/local/bin/rex';
  let target;
  const resolve = t.mock.method(fs, 'realpathSync', () => target);
  const open = t.mock.method(fs, 'openSync', () => assert.fail('unexpected binary read'));
  for (const isWsl of [false, true]) {
    for (target of LEGACY_LINUX_REX_GUI_PATHS) {
      const probe = createProbe({ platform: 'linux', isWsl, appDirs: [], env: { PATH: '/usr/local/bin' },
        exec: () => link, file: file => file === link });
      assert.equal(probe({ checkCmd: 'rex' }), null);
    }
  }
  assert.equal(resolve.mock.callCount(), 2 * LEGACY_LINUX_REX_GUI_PATHS.size);
  assert.equal(open.mock.callCount(), 0);
});

test('probe failures show only a known tool and reason', () => {
  const result = { error: { code: 'ETIMEDOUT' }, stderr: 'private data' };
  assert.equal(new ProbeError('/private/bin/brew', result).message, 'brew failed (ETIMEDOUT)');
  assert.equal(new ProbeError('/private/unknown', { status: 3 }).message, 'native probe failed (exit 3)');
});
