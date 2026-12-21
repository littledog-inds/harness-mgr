import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { registerHooks } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { DESKTOP_CATALOG, probeWindowsDesktopMeta, scanDesktopApps as scan } from '../../src/desktop.js';
import { APPMODEL_TIMEOUT_MS, parseAppModelPackages, queryAppModelPackages } from '../../src/desktop/appmodel.js';
import { runCliInProcess } from '../helpers/in-process-cli.js';
import { createSandbox } from '../helpers/sandbox.js';

const ids = ['claude-desktop', 'codex-desktop', 'chatgpt-desktop'];
const catalog = DESKTOP_CATALOG.filter(app => ids.includes(app.id));
const key = 'Software\\Classes\\Local Settings\\Software\\Microsoft\\Windows\\CurrentVersion\\AppModel\\Repository\\Packages';
const prefix = `HKEY_CURRENT_USER\\${key}\\`;
const names = [
  'Claude_19.39161.4.0_arm64__pzs8sxrjxfjjc',
  'OpenAI.Codex_26.1215.5372.0_arm64__2p2nqsd0c76g0',
  'OpenAI.ChatGPT-Desktop_1.2.3.4_x64__2p2nqsd0c76g0',
];
const output = names.map(name => prefix + name).join('\r\n');
const pwsh = path.resolve('pwsh.exe');
const reg = path.resolve('reg.exe');
const windows = {
  platform: 'win32', hostArch: 'arm64', catalog, cliCompanions: false,
  fs: { existsSync: () => false },
  resolveWindowsCommand: () => ({ path: pwsh }),
  resolveWindowsPowerShellExe: () => assert.fail('no second shell after timeout'),
  resolveWindowsRegExe: () => reg,
};

test('#1446 AppModel accepts only direct main packages and preserves the publisher and architecture', () => {
  const invalid = [
    names[0] + '\\Nested', names[0].replace('__', '_split.scale-100_'),
    names[0].replace('39161', '65536'), names[0].replace('arm64', 'other'), names[0].slice(0, -1),
  ];
  const rows = [output, ...invalid.map(name => prefix + name), names[0], '    REG_SZ    ' + names[0]];
  const parsed = parseAppModelPackages(rows.join('\n'));
  assert.equal(parsed.length, 3);
  assert.deepEqual(parsed[0], {
    Name: 'Claude', Version: '19.39161.4.0', Architecture: 'arm64', PackageFamilyName: 'Claude_pzs8sxrjxfjjc',
  });
});

test('#1446 concurrent scanDesktopApps calls keep slow success separate from timeout recovery', async () => {
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  const slow = scan({ ...windows, execCapture: async cmd => {
    assert.equal(cmd, pwsh);
    started.resolve();
    await release.promise;
    return { code: 0, stdout: JSON.stringify({ appxOk: true, appx: [
      { Name: 'OpenAI.Codex', Architecture: 'x64', Version: '9.0.0.0' },
    ] }) };
  } });
  await started.promise;
  const calls = [];
  const timeout = await scan({ ...windows, execCapture: async (cmd, args, opts) => {
    calls.push(cmd);
    if (cmd === pwsh) {
      assert.match(args.at(-1), /Get-AppxPackage/);
      await new Promise(resolve => setImmediate(resolve));
      return { code: -1, timedOut: true, stdout: '' };
    }
    assert.deepEqual(args, ['query', `HKCU\\${key}`]);
    assert.equal(opts.timeoutMs, APPMODEL_TIMEOUT_MS);
    return { code: 0, stdout: output };
  } });
  release.resolve();
  assert.deepEqual(calls, [pwsh, reg]);
  assert.equal(timeout.installed.find(a => a.id === 'codex-desktop').appxFamilyName, 'OpenAI.Codex_2p2nqsd0c76g0');
  assert.equal(timeout.appxAvailable, false, 'registry presence cannot prove absence');
  assert.deepEqual(timeout.installed.map(a => [a.id, a.version, a.arch, a.launchAction]), [
    ['claude-desktop', '19.39161.4.0', 'arm64', null],
    ['codex-desktop', '26.1215.5372.0', 'arm64', null],
    ['chatgpt-desktop', '1.2.3.4', 'x64', null],
  ]);
  assert.deepEqual((await slow).installed.map(a => [a.id, a.version]), [['codex-desktop', '9.0.0.0']]);
});

test('#1446 a shared Codex package without a manifest cannot prove ChatGPT is absent or installed', async () => {
  const res = await scan({ ...windows, execCapture: cmd => cmd === pwsh
    ? { code: -1, timedOut: true } : { code: 0, stdout: prefix + names[1] } });
  assert.deepEqual(res.installed.map(app => app.id), ['codex-desktop']);
  assert.equal(res.appxAvailable, false);
});

test('#1446 registry fallback fails closed on unavailable, incomplete or cancelled queries', async () => {
  assert.equal(await queryAppModelPackages({ resolveWindowsRegExe: () => null, execCapture: assert.fail }), null);
  for (const failure of [{ code: 1 }, { timedOut: true }, { truncated: true }]) {
    const res = await scan({ ...windows, execCapture: cmd => cmd === pwsh
      ? { code: -1, timedOut: true } : { code: 0, stdout: output, ...failure } });
    assert.equal(res.appxAvailable, false);
    assert.deepEqual(res.installed, []);
  }
  const wrongFamily = await scan({ ...windows, execCapture: cmd => cmd === pwsh
    ? { code: -1, timedOut: true }
    : { code: 0, stdout: prefix + names[0].replace('pzs8sxrjxfjjc', 'aaaaaaaaaaaaa') } });
  assert.deepEqual(wrongFamily.installed, []);
  const ac = new AbortController();
  const result = await scan({ ...windows, signal: ac.signal, execCapture: cmd => {
    if (cmd === pwsh) return { code: -1, timedOut: true };
    ac.abort();
    return { code: 0, stdout: output };
  } });
  assert.equal(result.aborted, true);
  assert.deepEqual(result.installed, []);
});

// Only status.js sees this adapter. Exercise the real scan, timer, shell-free
// spawn options and JSON serialization without reading the host inventory.
export { attachDesktopApps } from '../../src/desktop.js';
const calls = [];
export function scanDesktopApps({ signal }) {
  return scan({ ...windows, signal, timeoutMs: 50, spawn(cmd, args, opts) {
    calls.push([cmd, opts.shell]);
    const child = Object.assign(new EventEmitter(), {
      stdout: new EventEmitter(), stderr: new EventEmitter(), kill: () => true,
    });
    if (cmd === reg) setImmediate(() => {
      child.stdout.emit('data', Buffer.from(output));
      child.emit('close', 0, null);
    });
    return child;
  } });
}

test('#1446 hm status --desktop --json retains MSIX apps after a hanging PowerShell child', async t => {
  const sandbox = createSandbox(t, { config: { detectDesktopApps: false, offlineMode: true } });
  const statusUrl = new URL('../../src/cli/status.js', import.meta.url).href;
  const stubs = new Map([
    ['../scanner.js', 'export async function scanHostHarnesses() { return { harnesses: [], artifacts: [] }; }'],
    ['../ecosystem.js', 'export async function scanEcosystemAsync() { return {}; }'],
    ['../utilities.js', 'export async function getInstalledUtilitiesAsync() { return []; } export async function checkUtilityLatestVersions() {}'],
    ['../node-runtime.js', 'export function getNodeLtsInfo() {} export async function resolveNodeRuntime() {} export function formatNodeRuntimeSummary() {}'],
    ['../versions.js', 'export async function checkLatestVersions() {}'],
  ]);
  const hooks = registerHooks({ resolve(specifier, context, next) {
    if (context.parentURL === statusUrl) {
      if (specifier === '../desktop.js') return { shortCircuit: true, url: import.meta.url };
      if (stubs.has(specifier)) return { shortCircuit: true, url: 'data:text/javascript,' + encodeURIComponent(stubs.get(specifier)) };
    }
    return next(specifier, context);
  } });
  t.after(() => hooks.deregister());
  const result = await runCliInProcess(['status', '--desktop', '--json'], sandbox);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(calls, [[pwsh, false], [reg, false]]);
  assert.deepEqual(JSON.parse(result.stdout).desktopApps.map(app => app.id), ids);
});

// The windows-latest job runs node --test across four shards. Node itself is
// a known PE on every runner. No vendor desktop installation is required.
test('#1446 live Windows PowerShell, AppModel registry and PE fallback stay within budget', {
  skip: process.platform !== 'win32', timeout: 15000,
}, async () => {
  const start = performance.now();
  const packages = await queryAppModelPackages();
  assert.ok(performance.now() - start < APPMODEL_TIMEOUT_MS, 'registry probe exceeded its budget');
  assert.ok(packages?.length, 'expected current-user AppModel package keys');
  const probeStart = performance.now();
  const meta = await probeWindowsDesktopMeta([packages[0].Name], [process.execPath]);
  assert.ok(performance.now() - probeStart < 6000, 'desktop probe exceeded its budget');
  assert.equal(meta.appxOk, true);
  assert.ok(meta.exeVersions[process.execPath], 'expected PowerShell PE version');
  const result = await scan({
    platform: 'win32', cliCompanions: false,
    catalog: [{ id: 'node-test', name: 'Node', exePaths: [process.execPath], appxNames: [] }],
    resolveWindowsCommand: () => null, resolveWindowsPowerShellExe: () => null,
  });
  assert.ok(result.installed[0]?.version.startsWith(process.versions.node), 'expected native PE version without either shell');
});
