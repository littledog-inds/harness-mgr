import test from 'node:test';
import assert from 'node:assert/strict';
import { createProbe } from '../../scripts/lib/discover-ground-truth.mjs';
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
