import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
import { makeTempDir } from '../helpers/sandbox.js';
import { captureSubprocess } from '../../src/subprocess.js';
import { EventEmitter } from 'node:events';
import { registerHooks } from 'node:module';
import { parseAppModelPackages } from '../../src/desktop/appmodel.js';
import { DESKTOP_CATALOG, probeWindowsDesktopMeta, scanDesktopApps } from '../../src/desktop.js';
import { buildSyntheticPeWithVersion } from '../helpers/pe-version.js';
import { cmdDesktop, cmdStatus } from '../../src/cli/status.js';
import { createCliContext, parseCliArgs } from '../../src/cli/shared.js';

const key = String.raw`Software\Classes\Local Settings\Software\Microsoft\Windows\CurrentVersion\AppModel\Repository\Packages`;
const subkey = name => `HKEY_CURRENT_USER\\${key}\\${name}`;
const claude = 'Claude_19.39161.4.0_arm64__pzs8sxrjxfjjc';
const codex = 'OpenAI.Codex_26.1215.5372.0_arm64__2p2nqsd0c76g0';
const chat = 'OpenAI.ChatGPT-Desktop_2.0.0.1_x64__2p2nqsd0c76g0';
const output = [claude, codex, chat].map(subkey).join('\r\n');
const reg = 'D:\\Windows\\System32\\reg.exe';
const ps = path.resolve('mock-pwsh.exe');
const options = {
  platform: 'win32', hostArch: 'arm64', cliCompanions: false,
  systemRootFs: { realpathSync: () => 'D:\\Windows' },
  resolveWindowsCommand: () => ({ path: ps }),
  resolveWindowsPowerShellExe: () => null,
};

test('#1445 AppModel parses ARM64 main packages only and orders versions numerically', () => {
  const lines = [
    subkey(claude), subkey(claude.replace('39161', '9')), subkey(codex),
    subkey(claude.replace('arm64', 'unknown')), subkey(claude.replace('39161', '65536')),
    subkey(claude.replace('__', '_scale-100_')), subkey(claude.slice(0, -1)),
    subkey(claude) + '\\child', '  Data REG_SZ ' + subkey(claude),
    subkey(claude).replace('HKEY_CURRENT_USER', 'HKEY_LOCAL_MACHINE'),
  ];
  for (const rows of [lines, [...lines].reverse()]) {
    assert.deepEqual(parseAppModelPackages(rows.join('\r\n'), ['cLaUdE']), [{
      Name: 'Claude', Version: '19.39161.4.0', Architecture: 'arm64',
      PackageFamilyName: 'Claude_pzs8sxrjxfjjc', PackageFullName: claude,
    }]);
  }
});

test('#1445 PowerShell timeout reserves a bounded System32 query without a shell', async () => {
  let clock = 0;
  const calls = [];
  const meta = await probeWindowsDesktopMeta(['Claude'], [], {
    ...options, now: () => clock,
    execCapture: async (cmd, args, opts) => {
      calls.push([cmd, opts.timeoutMs]);
      if (cmd === ps) {
        clock += opts.timeoutMs;
        return { code: -1, timedOut: true };
      }
      return { code: 0, stdout: output };
    },
  });
  assert.deepEqual(calls, [[ps, 13000], [reg, 2000]]);
  assert.equal(meta.appx[0].PackageFullName, claude);
  assert.equal(meta.appxOk, false, 'a partial scan cannot prove removal');

  const spawned = [];
  await probeWindowsDesktopMeta(['Claude'], [], {
    ...options, resolveWindowsCommand: () => null,
    spawn(cmd, args, opts) {
      spawned.push([cmd, args, opts.shell]);
      const child = new EventEmitter();
      queueMicrotask(() => child.emit('close', 1));
      return child;
    },
  });
  assert.deepEqual(spawned, [[reg, ['query', 'HKCU\\' + key], false]]);
});

test('#1445 real subprocess timeout preserves registry matches and on-disk PE versions', async t => {
  const dir = makeTempDir(t, 'hm-appmodel-');
  const exe = path.join(dir, 'app.exe');
  fs.writeFileSync(exe, buildSyntheticPeWithVersion({ productVersion: '4.3.2' }), { mode: 0o600 });
  let timedOut = false;
  const result = await scanDesktopApps({
    ...options,
    catalog: [{ id: 'store', appxNames: ['Claude'] }, { id: 'direct', exePaths: [exe] }],
    execCapture: async cmd => {
      if (cmd === reg) return { code: 0, stdout: subkey(claude) };
      // Timeout can precede child exit. Windows locks the child's cwd until exit.
      const res = await captureSubprocess(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
        timeoutMs: 100, env: { ...process.env, HOME: dir, LOCALAPPDATA: dir, XDG_CONFIG_HOME: dir },
      });
      timedOut = res.timedOut;
      return res;
    },
  });
  assert.equal(timedOut, true);
  assert.deepEqual(result.installed.map(app => app.version), ['19.39161.4.0', '4.3.2']);
});

test('#1445 registry failures, untrusted roots and cancellation never yield partial matches', async () => {
  for (const failure of [{ code: 1 }, { truncated: true }, { timedOut: true }, { signal: 'SIGTERM' }, { error: 'failed' }]) {
    const meta = await probeWindowsDesktopMeta(['Claude'], [], {
      ...options, resolveWindowsCommand: () => null,
      execCapture: async () => ({ code: 0, stdout: output, ...failure }),
    });
    assert.deepEqual(meta.appx, []);
  }
  let called = false;
  await probeWindowsDesktopMeta(['Claude'], [], {
    ...options, resolveWindowsCommand: () => null, systemRootFs: { realpathSync: () => 'D:\\bad\\root' },
    execCapture: async () => { called = true; },
  });
  assert.equal(called, false);
  const controller = new AbortController();
  const result = await scanDesktopApps({
    ...options, signal: controller.signal, catalog: [{ id: 'app', appxNames: ['Claude'] }],
    execCapture: async cmd => {
      if (cmd === ps) return { code: -1, timedOut: true };
      controller.abort();
      return { code: 0, stdout: output };
    },
  });
  assert.equal(result.aborted, true);
  assert.deepEqual(result.installed, []);
});

test('#1445 registry metadata retains a direct launch action when both copies exist', async () => {
  const exePath = 'D:\\Apps\\desktop.exe';
  const res = await scanDesktopApps({
    ...options, catalog: [{ id: 'desktop', name: 'Desktop', appxNames: ['Claude'], exePaths: [exePath] }],
    fs: { existsSync: file => file === exePath, statSync: () => ({ isFile: () => true }) },
    execCapture: async cmd => cmd === reg ? { code: 0, stdout: subkey(claude) } : { code: -1, timedOut: true },
  });
  assert.equal(res.installed[0].version, '19.39161.4.0');
  assert.deepEqual(res.installed[0].launchAction, { type: 'exe', exePath, label: 'Launch Desktop' });
});

function stubStatusImports(t, stubs) {
  const hooks = registerHooks({ resolve(specifier, context, next) {
    if (context.parentURL?.endsWith('/src/cli/status.js') && Object.hasOwn(stubs, specifier)) {
      return { shortCircuit: true, url: 'data:text/javascript,' + encodeURIComponent(stubs[specifier]) };
    }
    return next(specifier, context);
  } });
  t.after(() => hooks.deregister());
}

test('#1445 desktop only warns about unavailable MSIX on a native Windows scan', async t => {
  const stubs = {
    '../scanner.js': 'export async function scanHostHarnesses(){return {harnesses:[]}}',
    '../desktop.js': 'export async function scanDesktopApps(){return {installed:[], appxAvailable:false}}',
  };
  stubStatusImports(t, stubs);
  const log = t.mock.method(console, 'log', () => {});
  await cmdDesktop(createCliContext(parseCliArgs(['desktop'])));
  const text = log.mock.calls.map(call => call.arguments[0]).join('\n');
  assert.match(text, /No companion AI desktop apps/);
  assert.equal(text.includes('MSIX'), process.platform === 'win32');
});

test('#1445 shared packages require an actual companion under WindowsApps', async () => {
  const catalog = DESKTOP_CATALOG.filter(app => app.id === 'chatgpt-desktop');
  const programFiles = 'D:\\Program Files';
  const exe = path.win32.join(programFiles, 'WindowsApps', codex, 'app', 'ChatGPT.exe');
  for (const mode of ['missing', 'link', 'present']) {
    const res = await scanDesktopApps({
      ...options, catalog, programFiles,
      execCapture: async cmd => cmd === reg ? { code: 0, stdout: subkey(codex) } : { code: -1, timedOut: true },
      fs: {
        realpathSync: file => file,
        lstatSync: file => ({
          isFile: () => mode !== 'missing' && file === exe,
          isSymbolicLink: () => mode === 'link' && file.endsWith('WindowsApps'),
        }),
      },
    });
    assert.equal(res.installed.length, mode === 'present' ? 1 : 0);
  }
});

test('#1445 status --desktop --json retains MSIX and PE versions during concurrent startup', async t => {
  const ids = ['cursor-ide', 'warp-terminal', 'vscode', 'opencode-desktop'];
  const store = ['claude-desktop', 'codex-desktop', 'chatgpt-desktop'];
  const catalog = DESKTOP_CATALOG.filter(app => store.includes(app.id) || ids.includes(app.id))
    .map(app => ({ ...app, exePaths: ids.includes(app.id) ? [`D:\\Apps\\${app.id}.exe`] : [] }));
  const pe = buildSyntheticPeWithVersion({ productVersion: '3.2.1', fileVersion: '2.0.0' });
  const gate = Promise.withResolvers();
  let scanning = false;
  let concurrent = false;
  const desktop = async ({ signal }) => scanDesktopApps({
    ...options, catalog, signal, readPeArch: () => 'arm64',
    fs: {
      existsSync: file => file.endsWith('.exe'), statSync: () => ({ isFile: () => true }),
      readFileSync: file => file.endsWith('.exe') ? pe : Buffer.alloc(0),
    },
    execCapture: async cmd => {
      if (cmd === reg) return { code: 0, stdout: output };
      concurrent = scanning;
      gate.resolve();
      return { code: -1, timedOut: true };
    },
  });
  const host = async () => {
    scanning = true;
    await gate.promise;
    scanning = false;
    return { harnesses: [], artifacts: [] };
  };
  // Only intercept cmdStatus's dynamic imports. Exercise the real desktop scanner and JSON writer.
  const stubs = {
    '../scanner.js': 'export const scanHostHarnesses = globalThis.hmTestHost',
    '../desktop.js': 'export const scanDesktopApps = globalThis.hmTestDesktop; export function attachDesktopApps() {}',
    '../utilities.js': 'export async function getInstalledUtilitiesAsync(){return []} export async function checkUtilityLatestVersions(){}',
    '../ecosystem.js': 'export async function scanEcosystemAsync(){return {}}',
    '../versions.js': 'export async function checkLatestVersions(){}',
    '../node-runtime.js': 'export function getNodeLtsInfo(){} export async function resolveNodeRuntime(){return null}',
    '../repro/auto-sbom.js': 'export function maybeUpdateAutoSbom(){}',
  };
  globalThis.hmTestDesktop = desktop;
  globalThis.hmTestHost = host;
  stubStatusImports(t, stubs);
  t.after(() => {
    delete globalThis.hmTestDesktop;
    delete globalThis.hmTestHost;
  });
  const log = t.mock.method(console, 'log', () => {});
  await cmdStatus(createCliContext(parseCliArgs(['status', '--desktop', '--json'])));
  const { desktopApps } = JSON.parse(log.mock.calls[0].arguments[0]);
  assert.ok(concurrent);
  const apps = new Map(desktopApps.map(app => [app.id, app]));
  assert.equal(apps.size, 7);
  for (const id of ids) assert.equal(apps.get(id).version, '3.2.1');
  assert.deepEqual(store.map(id => apps.get(id).version), ['19.39161.4.0', '26.1215.5372.0', '2.0.0.1']);
  assert.equal(apps.get('claude-desktop').arch, 'arm64');
  assert.equal(apps.get('claude-desktop').launchAction, null);
});

test('#1445 macOS, Linux and WSL desktop scans never query the Windows registry', async () => {
  for (const [platform, isWsl] of [['darwin', false], ['linux', false], ['linux', true]]) {
    const calls = [];
    await scanDesktopApps({
      ...options, platform, isWsl, catalog: [], desktopDirs: [], noExec: true,
      systemRootFs: { realpathSync: file => { calls.push(file); return 'D:\\Windows'; } },
      execCapture: async cmd => { calls.push(cmd); return { code: 1 }; },
    });
    assert.deepEqual(calls, []);
  }
});

test('#1445 successful PowerShell metadata wins and missing versions use PE FileVersion', async () => {
  const exes = ['D:\\Apps\\first.exe', 'D:\\Apps\\second.exe'];
  const calls = [];
  const pe = buildSyntheticPeWithVersion({ fileVersion: '5.4.3.2' });
  const res = await scanDesktopApps({
    ...options, readPeArch: () => 'x64',
    catalog: exes.map((exe, i) => ({ id: String(i), exePaths: [exe], appxNames: ['Claude'] })),
    fs: {
      existsSync: file => exes.includes(file), statSync: () => ({ isFile: () => true }),
      readFileSync: file => exes.includes(file) ? pe : Buffer.alloc(0),
    },
    execCapture: async cmd => {
      calls.push(cmd);
      return { code: 0, stdout: JSON.stringify({ appxOk: true, exeVersions: { [exes[0]]: '1.2.3' } }) };
    },
  });
  assert.deepEqual(calls, [ps]);
  assert.deepEqual(res.installed.map(app => app.version), ['1.2.3', '5.4.3.2']);
});
