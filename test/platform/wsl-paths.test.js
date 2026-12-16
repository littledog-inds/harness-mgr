import test, { describe, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync, execFileSync } from 'node:child_process';
import { getCodexHome } from '../../src/platform.js';
import { scanHarnessConfigsAndMcps } from '../../src/ecosystem/mcp.js';
import { scanHooksAndPlugins } from '../../src/ecosystem/hooks.js';
import { buildGlobalConfigTargets, validateConfigSyntax } from '../../src/doctor/syntax.js';
import { getEffectiveCatalog } from '../../src/catalog.js';
import { resolveInstallAction } from '../../src/scanner.js';
import { buildDiscoverCatalog } from '../../src/discover.js';
import { buildWslProbeScript, loadWslCache, parseWslProbeOutput } from '../../src/wsl.js';
import { inspectShebangRuntime } from '../../src/arch.js';
import { checkHmInstallHygiene, detectWslInteropHm, isHmEntryPath } from '../../src/doctor/installs.js';
import { checkPathAndToolchains } from '../../src/doctor/toolchains.js';
import { parsePathEnvDirs, resolveCommandOnPath } from '../../src/ecosystem/shared.js';
import { nativePathEntry, resolveWslPathEntry, partitionWslPathDirs } from '../../src/inventory-cache.js';
import { resolveSelfUpdateBash, runSelfUpdate, resolveSelfUpdateNpm } from '../../src/self-update.js';
import { detectLinuxTerminalEmulator } from '../../src/sessions.js';
import { resolvePagerCommand } from '../../src/cli/shared.js';
import { scanDesktopApps, selectLinuxDesktopEntry, DESKTOP_CATALOG } from '../../src/desktop.js';
import { mayShadowHm } from '../../src/cli/dispatch.js';
import { buildSafeHandoffEnv, resolvePosixCommandOutsideCwd } from '../../src/safe-env.js';
import { resolveMuxBinary } from '../../src/mux/detect.js';
import {
  getWslWindowsHomeRoot,
  hasDistinctWorkspaceDir,
  isWslEnvironment,
  isWslWindowsHomeBoundary,
  isWslWindowsHomeDir,
  isWslWindowsHomeNonWorkspace,
  resolveWorkspaceCwd,
} from '../../src/wsl-workspace.js';
import { scanEcosystem } from '../../src/ecosystem.js';
import { scanSkills } from '../../src/ecosystem/skills.js';
import { auditRulesBudget, scanRulesFiles } from '../../src/ecosystem/rules.js';
import { openCodeConfigPaths } from '../../src/ecosystem/lsp-wiring.js';
import { scanStatuslines } from '../../src/statusline/scan.js';
import {
  checkCacheAndLocks,
  checkConfigSecurity,
  checkInstructionAndRulesHygiene,
  runDoctorDiagnostics,
  validateConfigSyntax as validateConfigSyntax__2,
} from '../../src/doctor.js';
import { collectHookHygieneIssues } from '../../src/doctor/hooks.js';
import { collectSafeAncestors } from '../../src/doctor/instruction-files.js';

describe('codex-home-wsl-path-629', () => {
// JSON.stringify doubles backslashes on win32; escape the needle the same way.
const inJson = (obj, needle) => JSON.stringify(obj).includes(JSON.stringify(needle).slice(1, -1));

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'hm-629-'));

test('#629 getCodexHome: env override, tilde expansion, fallback', () => {
  const home = tmp();
  assert.equal(getCodexHome(home, {}), path.join(home, '.codex'));
  assert.equal(getCodexHome(home, { CODEX_HOME: '  ' }), path.join(home, '.codex'));
  assert.equal(getCodexHome(home, { CODEX_HOME: '~/alt' }), path.join(home, 'alt'));
  const abs = path.join(tmp(), 'c');
  assert.equal(getCodexHome(home, { CODEX_HOME: abs }), abs);
});

test('#629 custom CODEX_HOME is read by MCP scan, hooks scan and doctor syntax', () => {
  const home = tmp();
  const custom = tmp();
  fs.writeFileSync(path.join(custom, 'config.toml'), '[mcp_servers.alpha]\ncommand = "node"\n[profiles.zed]\nmodel = "x"\n');
  const env = { CODEX_HOME: custom };

  const mcp = scanHarnessConfigsAndMcps({ opts: { homeDir: home, env } });
  assert.ok(mcp.mcpServers.some((s) => s.name === 'alpha' && s.harnessId === 'codex'));
  const cfg = mcp.configs.find((c) => c.id === 'codex');
  assert.ok(inJson(cfg.entries ?? cfg, custom), 'config entry points at CODEX_HOME');

  const hooks = scanHooksAndPlugins({ homeDir: home, env, cwd: null });
  assert.ok(inJson(hooks, path.join(custom, 'config.toml')), 'hooks scan reads CODEX_HOME');

  const targets = buildGlobalConfigTargets(home, null, process.platform, null, custom);
  assert.ok(targets.some((t) => t.harness === 'codex' && t.filePath === path.join(custom, 'config.toml')));

  fs.writeFileSync(path.join(custom, 'config.toml'), 'not = [valid');
  const res = validateConfigSyntax({ homeDir: home, env, cwd: null });
  assert.ok(inJson(res, path.join(custom, 'config.toml')));
});

test('#629 explicit homeDir without env ignores ambient CODEX_HOME', () => {
  const home = tmp();
  const prev = process.env.CODEX_HOME;
  process.env.CODEX_HOME = tmp();
  try {
    const res = validateConfigSyntax({ homeDir: home, cwd: null });
    assert.ok(!inJson(res, process.env.CODEX_HOME));
    const targets = buildGlobalConfigTargets(home);
    assert.ok(targets.some((t) => t.filePath === path.join(home, '.codex', 'config.toml')));
  } finally {
    if (prev === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = prev;
  }
});

test('#629 WSL: /mnt/<drive> PATH dirs are dropped; native Linux keeps them', { skip: process.platform !== 'linux' }, () => {
  const code =
    "import('./src/ecosystem/shared.js').then(m=>console.log(JSON.stringify(m.parsePathEnvDirs('/mnt/c/Windows:/mnt/D/x:/usr/bin:/mnt/cc'))))";
  const run = (extra) =>
    JSON.parse(
      spawnSync(process.execPath, ['-e', code], {
        cwd: path.resolve(import.meta.dirname, '..', '..'),
        env: { PATH: process.env.PATH, ...extra },
        encoding: 'utf8',
        shell: false,
      }).stdout
    );
  assert.deepEqual(run({ WSL_DISTRO_NAME: 'Ubuntu' }), ['/usr/bin', '/mnt/cc']);
  if (!fs.existsSync('/proc/sys/fs/binfmt_misc/WSLInterop')) {
    assert.deepEqual(run({}), ['/mnt/c/Windows', '/mnt/D/x', '/usr/bin', '/mnt/cc']);
  }
});
});

describe('wsl-discover-install-746', () => {
// #746: preserve installer ownership across a WSL login shell and a custom catalog override.

function discoverInstall(override, platform) {
  const harness = getEffectiveCatalog([{ id: 'agy', name: 'Custom CLI', ...override }]).find((h) => h.id === 'agy');
  const defaultInstall = resolveInstallAction(harness, { platform });
  const rows = buildDiscoverCatalog({ harnesses: [{ ...harness, defaultInstall, installed: false }] }, {
    platform, isWsl: false, registry: { harnesses: [] }, hostProbes: false,
  });
  return rows.find((row) => row.id === 'agy').defaultInstall;
}

test('#746 Discover keeps a compatible custom installer through the scanner and effective catalog', () => {
  const npm = { label: 'Custom npm', cmd: 'npm', args: ['install', '-g', 'example-cli'] };
  for (const platform of ['darwin', 'linux', 'win32']) {
    assert.deepEqual(discoverInstall({ defaultInstall: npm }, platform), npm, platform);
  }
  const mac = { label: 'Custom Mac', cmd: 'bash', args: ['install-example.sh'] };
  assert.deepEqual(discoverInstall({ defaultInstall: npm, installMac: mac }, 'darwin'), mac);
  const win = { label: 'Custom Windows', cmd: 'winget', args: ['install', 'example'] };
  assert.equal(discoverInstall({ defaultInstall: win }, 'darwin').cmd, 'brew');
  assert.equal(discoverInstall({ defaultInstall: { ...npm, cmd: 'npm.cmd' } }, 'darwin').cmd, 'brew');
  assert.equal(discoverInstall({}, 'darwin').cmd, 'brew');
  assert.equal(discoverInstall({ defaultInstall: win }, 'linux').cmd, 'bash');
});

function parseCodex(prefix, marker) {
  const real = prefix + '/lib/node_modules/@openai/codex/cli.js';
  return parseWslProbeOutput(['codex', prefix + '/bin/codex', '', real, marker].join('\t')).harnesses[0];
}

test('#746 WSL npm needs a safe prefix and a confirmed runtime, including cached rows', (t) => {
  const prefix = '/opt/nvm/versions/node/v22';
  for (const unsafe of ['/opt/../tmp', '/opt/dot/./tmp', '/opt/a:b', '//mnt/c/runtime']) {
    assert.equal(parseCodex(unsafe, '1').updateLabel, null);
  }
  for (const marker of ['', '0', 'unknown']) {
    assert.equal(parseCodex(prefix, marker).updateLabel, null);
  }
  const current = parseCodex(prefix, '1');
  const bin = prefix + '/bin';
  assert.equal(current.updateLabel, `PATH=${bin}:"$PATH" ${bin}/node ${bin}/npm install -g --prefix ${prefix} @openai/codex@latest`);
  const old = { ...current, updateLabel: `npm install -g --prefix ${prefix} @openai/codex@latest` };
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-wsl-cache-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const cacheFile = path.join(tmp, 'wsl-cache.json');
  fs.writeFileSync(cacheFile, JSON.stringify({ Ubuntu: { harnesses: [old, current] } }));
  const [stale, fresh] = loadWslCache(cacheFile).Ubuntu.harnesses;
  assert.equal(stale.updateLabel, null);
  assert.match(stale.updateNote, /Rescan/);
  assert.equal(fresh.updateLabel, current.updateLabel);
});

test('#746 WSL probe and update use the off-PATH nvm runtime', { skip: process.platform === 'win32' }, (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-wsl-nvm-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const home = fs.realpathSync(tmp);
  const prefix = path.join(home, '.nvm', 'versions', 'node', "v22 with ' and $");
  const bin = path.join(prefix, 'bin');
  fs.mkdirSync(bin, { recursive: true });
  const codex = path.join(prefix, 'lib', 'node_modules', '@openai', 'codex', 'cli.js');
  fs.mkdirSync(path.dirname(codex), { recursive: true });
  fs.writeFileSync(codex, '#!/usr/bin/env node\n', { mode: 0o755 });
  fs.symlinkSync(codex, path.join(bin, 'codex'));

  const loginBin = path.join(home, 'login-bin');
  fs.mkdirSync(loginBin);
  for (const exe of ['/bin/ls', '/usr/bin/sort', '/usr/bin/tail']) fs.symlinkSync(exe, path.join(loginBin, path.basename(exe)));
  const env = { HOME: home, PATH: loginBin, HM_TEST_NODE: process.execPath };
  const fullProbe = buildWslProbeScript({ offline: true, registry: { lsps: [] } });
  // macOS ships Bash 3.2, which cannot parse the later WSL LSP heredocs.
  const probe = process.platform === 'darwin' ? fullProbe.split('printf "__HM_SECTION:LSPS__')[0] : fullProbe;
  const scan = () => {
    const raw = execFileSync('/bin/bash', ['-c', probe], { env, encoding: 'utf8' });
    return parseWslProbeOutput(raw).harnesses.find((row) => row.id === 'codex');
  };
  const npm = path.join(bin, 'npm');
  const node = path.join(bin, 'node');
  fs.writeFileSync(npm, `#!/usr/bin/env node
const child = require('node:child_process').execFileSync('node', ['-p', 'process.env.HM_TEST_RUNTIME']);
console.log(JSON.stringify([process.env.HM_TEST_RUNTIME, child.toString().trim(), ...process.argv.slice(2)]));
`, { mode: 0o755 });
  assert.equal(scan().updateLabel, null, 'npm alone cannot run the update');
  fs.writeFileSync(node, '#!/bin/sh\nexport HM_TEST_RUNTIME="$0"\nexec "$HM_TEST_NODE" "$@"\n', { mode: 0o755 });
  const action = scan().updateLabel;
  const report = execFileSync('/bin/bash', ['-c', action], { env, encoding: 'utf8' });
  assert.deepEqual(JSON.parse(report), [node, node, 'install', '-g', '--prefix', prefix, '@openai/codex@latest']);
  fs.unlinkSync(npm);
  for (const name of ['node', 'npm']) fs.writeFileSync(path.join(loginBin, name), '#!/bin/sh\nexit 64\n', { mode: 0o755 });
  assert.equal(scan().updateLabel, null, 'a different npm on PATH cannot replace the missing owner');
});
});

describe('wsl-mnt-path-803', () => {
const posix = { skip: process.platform === 'win32' };
const mount = '/./mnt/c/bin';
const wsl = { platform: 'linux', isWsl: true };

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-803-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('WSL normalizes mount aliases and only needs cwd for relative entries', (t) => {
  t.mock.method(process, 'cwd', () => { throw new Error('cwd removed'); });
  for (const entry of [mount, '/usr/../mnt/D', '//mnt/e//bin/', '../mnt/z']) {
    assert.equal(nativePathEntry(entry, true, '/work'), null);
    assert.equal(nativePathEntry(entry, false), entry);
  }
  assert.equal(nativePathEntry('bin', true), null);
  assert.equal(nativePathEntry('bin', true, '/work'), '/work/bin');
  assert.equal(nativePathEntry('/./mnt/data', true), '/mnt/data');
  assert.equal(nativePathEntry('/mnt/c/../../bin', true), '/bin');
});

test('ecosystem PATH parsing filters dotted mounts and deduplicates resolved native entries', posix, () => {
  const entries = [`"${mount}"`, '/usr/../mnt/D', './bin', '/tools/bin', '/mnt/cc'];
  assert.deepEqual(parsePathEnvDirs(entries.join(':'), { ...wsl, cwd: '/tools' }), ['/tools/bin', '/mnt/cc']);
  assert.deepEqual(parsePathEnvDirs(mount, { isWsl: false }), [mount]);
});

test('Windows PATH parsing keeps drive paths and uses the Windows delimiter', { skip: process.platform !== 'win32' }, () => {
  assert.deepEqual(parsePathEnvDirs('C:\\tools;D:\\bin', { isWsl: true }), ['C:\\tools', 'D:\\bin']);
});

test('runtime lookup skips mount aliases only for WSL', (t) => {
  const script = path.join(tempDir(t), 'tool');
  fs.writeFileSync(script, '#!/usr/bin/env node\n');
  const opened = [];
  const fsOps = {
    ...fs,
    openSync(p, flags) {
      if (p === script) return fs.openSync(p, flags);
      opened.push(p);
      throw Object.assign(new Error('test binary absent'), { code: 'ENOENT' });
    },
  };
  const probe = (platform, isWsl) => {
    opened.length = 0;
    inspectShebangRuntime(script, { platform, isWsl, fs: fsOps, pathDirs: [mount, '/mnt/cc'] });
    return [...opened];
  };
  assert.deepEqual(probe('linux', true), ['/mnt/cc/node']);
  for (const platform of ['darwin', 'linux']) {
    assert.deepEqual(probe(platform, false), ['/mnt/c/bin/node', '/mnt/cc/node']);
  }
});

test('Doctor probes the resolved WSL directory for both the directory and its executable', posix, (t) => {
  const cwd = tempDir(t);
  const dir = path.join(cwd, 'tools');
  const tool = path.join(dir, 'sample-tool');
  fs.mkdirSync(dir);
  fs.writeFileSync(tool, '', { mode: 0o755 });
  const result = checkPathAndToolchains({
    ...wsl, cwd, pathEnv: `tools:${mount}:./tools:missing`, toolchains: ['sample-tool'],
  });
  assert.deepEqual(result.pathHygiene.validDirs, [dir]);
  assert.deepEqual(result.pathHygiene.deadDirs, ['missing']);
  assert.deepEqual(result.pathHygiene.duplicates, ['./tools']);
  assert.equal(result.toolchains[0].path, tool);
});

test('Doctor skips stale wrappers and Windows-backed targets when suggesting a native install', posix, (t) => {
  const root = tempDir(t);
  const dirs = ['stale', 'mounted', 'native'].map((name) => path.join(root, name));
  for (const dir of dirs) fs.mkdirSync(dir);
  const [stale, mounted, native] = dirs.map((dir) => path.join(dir, 'hm'));
  fs.writeFileSync(stale, `#!/bin/sh\nexec node "${root}/missing" "$@"\n`, { mode: 0o755 });
  const target = path.join(root, 'target');
  fs.writeFileSync(target, '', { mode: 0o755 });
  fs.writeFileSync(mounted, `#!/bin/sh\nexec node "${target}" "$@"\n`, { mode: 0o755 });
  fs.writeFileSync(native, '#!/bin/sh\n', { mode: 0o755 });
  const real = fs.realpathSync.native;
  t.mock.method(fs.realpathSync, 'native', (p) => p === target ? '/mnt/C/target' : real(p));
  const scan = (paths) => checkHmInstallHygiene({ ...wsl, argv1: '/mnt/c/bin/hm', validDirs: paths, cwd: root });
  const item = (scanResult) => scanResult.items.find((i) => i.kind === 'hm-wsl-interop');
  const result = scan(dirs);
  assert.equal(result.installs[0].stale, true);
  assert.equal(result.installs[1].stale, false);
  assert.equal(result.installs[1].entryPath, '/mnt/C/target');
  assert.equal(item(result).nativeInstall, native);
  assert.ok(item(result).detail.includes(native));
  assert.equal(item(scan(dirs.slice(0, 2))).nativeInstall, null);
});

test('bash PATH fallback probes the native candidate after both system candidates are absent', posix, (t) => {
  const probed = [];
  t.mock.method(fs, 'statSync', (p) => {
    probed.push(p);
    if (p === '/bin/bash' || p === '/usr/bin/bash') throw new Error('missing');
    return { isFile: () => true, mode: 0o755 };
  });
  const find = (isWsl) => resolveSelfUpdateBash({
    platform: 'linux', env: { PATH: `${mount}:/mnt/shared` }, opts: { isWsl },
  });
  assert.equal(find(true), '/mnt/shared/bash');
  assert.deepEqual(probed, ['/bin/bash', '/usr/bin/bash', '/mnt/shared/bash']);
  assert.equal(find(false), '/mnt/c/bin/bash');
});

test('npm self-update filters PATH and the Node directory before filesystem probes or child commands', posix, async (t) => {
  const root = tempDir(t);
  const globalRoot = path.join(root, 'lib', 'node_modules');
  const installDir = path.join(globalRoot, 'harness-mgr');
  const bin = path.join(root, 'bin');
  fs.mkdirSync(installDir, { recursive: true });
  fs.mkdirSync(bin);
  const writeVersion = (version) => fs.writeFileSync(path.join(installDir, 'package.json'), JSON.stringify({ name: 'harness-mgr', version }));
  writeVersion('1.0.0');
  const npm = path.join(bin, 'npm');
  fs.writeFileSync(npm, '', { mode: 0o755 });
  const mountProbes = [];
  for (const method of ['realpathSync', 'statSync']) {
    const original = fs[method];
    const spy = t.mock.method(fs, method, (p, ...args) => {
      if (typeof p === 'string' && /^\/mnt\/[a-z](?:\/|$)/i.test(path.posix.normalize(p))) {
        mountProbes.push([method, p]);
        throw new Error('unexpected mount probe');
      }
      return original(p, ...args);
    });
    if (method === 'realpathSync') spy.native = original.native;
  }
  const commands = [];
  const result = await runSelfUpdate(() => {}, {
    ...wsl, installDir, expectedVersion: '1.1.0', processCwd: path.join(root, 'work'),
    nodeExecPath: '/usr/../mnt/D/node', env: { PATH: `${mount}:/mnt/E:${bin}/.:${bin}:.` },
    execCapture: async (cmd, args, opts) => {
      commands.push([cmd, args[0], opts.env.PATH]);
      return { code: 0, stdout: globalRoot, stderr: '' };
    },
    runCommand: async (cmd, args, opts) => {
      commands.push([cmd, args[0], opts.env.PATH]);
      writeVersion('1.1.0');
      return { ok: true, code: 0 };
    },
  });
  assert.deepEqual(mountProbes, []);
  assert.equal(result.updated, true, result.error);
  assert.deepEqual(commands, [[npm, 'root', bin], [npm, 'install', bin]]);
});
});

describe('wsl-mnt-path-followups-731', () => {
const POSIX = { skip: process.platform === 'win32' ? 'POSIX PATH fixtures' : false };
const MNT = '/mnt/c/Windows/System32';
const MNT_RE = /^\/mnt\/[a-z](\/|$)/i;
const tmpDirs = [];
const tmp = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-731-'));
  tmpDirs.push(dir);
  return dir;
};
after(() => {
  for (const dir of tmpDirs) fs.rmSync(dir, { recursive: true, force: true });
});

const touches = (log) => log.filter((p) => typeof p === 'string' && MNT_RE.test(p.replace(/\\/g, '/')));

function spyFs(log) {
  return new Proxy(fs, {
    get(target, prop) {
      const v = target[prop];
      if (typeof v !== 'function') return v;
      const wrapped = (...args) => {
        if (typeof args[0] === 'string') log.push(args[0]);
        return v.apply(target, args);
      };
      return Object.assign(wrapped, v);
    },
  });
}

/** Record every `/mnt/<drive>` path that the global `fs` sees while `fn` runs. */
async function withGlobalFsSpy(fn) {
  const log = [];
  const names = ['statSync', 'lstatSync', 'existsSync', 'accessSync', 'realpathSync', 'openSync', 'readdirSync'];
  const originals = names.map((n) => fs[n]);
  names.forEach((n, i) => {
    fs[n] = Object.assign((...args) => {
      if (typeof args[0] === 'string') log.push(args[0]);
      return originals[i](...args);
    }, originals[i]);
  });
  try {
    await fn();
  } finally {
    names.forEach((n, i) => {
      fs[n] = originals[i];
    });
  }
  return log;
}

test('#731 doctor toolchains: /mnt PATH dirs are never stat-ed in WSL, still checked elsewhere', POSIX, async () => {
  const native = tmp();
  const pathEnv = [MNT, native].join(':');
  const wslLog = await withGlobalFsSpy(async () => {
    checkPathAndToolchains({ platform: 'linux', isWsl: true, pathEnv, toolchains: ['node'], cwd: native });
  });
  assert.deepEqual(touches(wslLog), []);
  const plainLog = await withGlobalFsSpy(async () => {
    checkPathAndToolchains({ platform: 'linux', isWsl: false, pathEnv, toolchains: ['node'], cwd: native });
  });
  assert.ok(touches(plainLog).length > 0, 'outside WSL the /mnt dir is stat-ed');
});

test('#731 doctor toolchains: relative and dotted entries that land on /mnt are skipped in WSL', POSIX, async () => {
  const log = await withGlobalFsSpy(async () => {
    checkPathAndToolchains({ platform: 'linux', isWsl: true, pathEnv: '.:/./mnt/c/bin:/usr/../mnt/d/x', cwd: '/mnt/c/proj', toolchains: [] });
  });
  assert.deepEqual(touches(log), []);
});

test('#731 doctor toolchains: an absolute entry never reads the cwd', POSIX, () => {
  const realCwd = process.cwd;
  process.cwd = () => {
    throw new Error('cwd gone');
  };
  try {
    assert.doesNotThrow(() => checkPathAndToolchains({ platform: 'linux', isWsl: true, pathEnv: '/nonexistent-731', toolchains: [] }));
  } finally {
    process.cwd = realCwd;
  }
});

test('#731 resolveWslPathEntry normalizes absolute entries and reads the cwd only for relative ones', () => {
  assert.equal(resolveWslPathEntry('/./mnt/c/bin'), '/mnt/c/bin');
  assert.equal(resolveWslPathEntry('/usr/../mnt/c/bin/'), '/mnt/c/bin/');
  assert.equal(resolveWslPathEntry('bin', '/srv/p'), '/srv/p/bin');
  assert.equal(resolveWslPathEntry('', '/srv/p'), null);
  const realCwd = process.cwd;
  process.cwd = () => {
    throw new Error('cwd gone');
  };
  try {
    assert.equal(resolveWslPathEntry('/usr/bin'), '/usr/bin');
    assert.equal(resolveWslPathEntry('bin'), null);
  } finally {
    process.cwd = realCwd;
  }
});

test('#731 sessions: terminal emulator lookup never touches /mnt in WSL', POSIX, () => {
  const log = [];
  const r = detectLinuxTerminalEmulator({
    env: { PATH: `${MNT}:/nonexistent-731`, DISPLAY: ':0' },
    fs: spyFs(log),
    isWsl: true,
    cwd: '/srv/p',
  });
  assert.equal(r, null);
  assert.deepEqual(touches(log), []);
  const control = [];
  detectLinuxTerminalEmulator({ env: { PATH: `${MNT}:/nonexistent-731`, DISPLAY: ':0' }, fs: spyFs(control), isWsl: false });
  assert.ok(touches(control).length > 0, 'outside WSL the /mnt dir is probed');
});

test('#731 sessions: a dotted /mnt entry is skipped and a relative one is probed as the resolved path', POSIX, () => {
  const log = [];
  detectLinuxTerminalEmulator({ env: { PATH: '/./mnt/c/bin:.', DISPLAY: ':0' }, fs: spyFs(log), isWsl: true, cwd: '/nonexistent-731/p' });
  assert.deepEqual(touches(log), []);
  assert.ok(log.some((p) => p.startsWith('/nonexistent-731/p/')), 'the resolved absolute path is probed');
  assert.ok(log.every((p) => p.startsWith('/')), 'no bare name is probed');
});

test('#731 desktop: a dotted /mnt PATH entry never becomes the launch command', POSIX, async () => {
  const { home, apps } = ghosttyHome();
  const subset = DESKTOP_CATALOG.filter((e) => e.id === 'ghostty');
  const res = await scanDesktopApps({
    platform: 'linux', isWsl: true, home, desktopDirs: [apps], catalog: subset,
    fs: fsWithGio(home, '/mnt/c/bin/gio'), pathEnv: '/./mnt/c/bin', cliCompanions: false,
  });
  assert.ok(!res.installed[0]?.launchAction?.cmd?.startsWith('/mnt/'), 'the Windows-drive gio is not launched');
});

test('#731 self-update: bash and npm lookups skip /mnt PATH dirs in WSL', POSIX, async () => {
  const log = await withGlobalFsSpy(async () => {
    resolveSelfUpdateBash({ platform: 'linux', env: { PATH: `${MNT}:/nonexistent-731` }, opts: { isWsl: true } });
    resolveSelfUpdateNpm({
      platform: 'linux',
      installDir: '/nonexistent-731/install',
      cwd: '/nonexistent-731/cwd',
      env: { PATH: `${MNT}:/nonexistent-731` },
      opts: { isWsl: true, nodeExecPath: '/nonexistent-731/bin/node', processCwd: '/nonexistent-731/cwd' },
    });
  });
  assert.deepEqual(touches(log), []);
  const control = await withGlobalFsSpy(async () => {
    resolveSelfUpdateNpm({
      platform: 'linux',
      installDir: '/nonexistent-731/install',
      cwd: '/nonexistent-731/cwd',
      env: { PATH: `${MNT}:/nonexistent-731` },
      opts: { isWsl: false, nodeExecPath: '/nonexistent-731/bin/node', processCwd: '/nonexistent-731/cwd' },
    });
  });
  assert.ok(touches(control).length > 0, 'outside WSL the /mnt dir is probed');
});

test('#731 arch: a match behind a skipped /mnt dir reports the runtime as unknown', POSIX, () => {
  const nativeDir = tmp();
  const script = path.join(nativeDir, 'tool.js');
  fs.writeFileSync(script, '#!/usr/bin/env node\n');
  const nodeBin = path.join(nativeDir, 'node');
  const elf = Buffer.alloc(64);
  Buffer.from([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1]).copy(elf);
  elf.writeUInt16LE(0x3e, 18);
  fs.writeFileSync(nodeBin, elf, { mode: 0o755 });
  const base = { platform: 'linux', isWsl: true };
  const behind = inspectShebangRuntime(script, { ...base, pathEnv: `${MNT}:${nativeDir}` });
  assert.equal(behind.runtimePath, null, 'the shell would run the /mnt node first, so the native one is not reported');
  assert.equal(behind.inspected, false);
  const ahead = inspectShebangRuntime(script, { ...base, pathEnv: `${nativeDir}:${MNT}` });
  assert.equal(ahead.runtimePath, nodeBin, 'a /mnt dir after the match changes nothing');
  const notWsl = inspectShebangRuntime(script, { ...base, isWsl: false, pathEnv: `${MNT}:${nativeDir}` });
  assert.equal(notWsl.runtimePath, nodeBin, 'outside WSL the /mnt dir is an ordinary dir');
});

test('#731 isHmEntryPath accepts the hm entry and shims, rejects other scripts', () => {
  assert.equal(isHmEntryPath('/mnt/c/Users/x/AppData/Roaming/npm/node_modules/harness-mgr/bin/hm.js'), true);
  assert.equal(isHmEntryPath('/usr/local/bin/hm'), true);
  assert.equal(isHmEntryPath('/usr/local/bin/harness-mgr'), true);
  assert.equal(isHmEntryPath('/mnt/c/proj/build.js'), false);
  assert.equal(isHmEntryPath('/mnt/c/proj/hm.js'), false);
  assert.equal(isHmEntryPath(''), false);
  assert.equal(isHmEntryPath(undefined), false);
});

test('#731 detectWslInteropHm ignores a library caller script under /mnt', POSIX, () => {
  assert.equal(detectWslInteropHm('/mnt/c/proj/scripts/run-doctor.js', { isWsl: true }), null);
  assert.equal(detectWslInteropHm('/mnt/c/Users/x/npm/hm', { isWsl: true })?.kind, 'hm-wsl-interop');
  const native = tmp();
  const base = { platform: 'linux', isWsl: true, delimiter: ':', pathEnv: native, cwd: native, allowRepoRootFallback: false };
  assert.ok(!checkHmInstallHygiene({ ...base, argv1: '/mnt/c/proj/scripts/run-doctor.js' }).items.some((i) => i.kind === 'hm-wsl-interop'));
});

test('#731 interop hint names the native install that the Windows hm shadows', POSIX, () => {
  const native = tmp();
  fs.writeFileSync(path.join(native, 'hm'), '#!/bin/sh\n', { mode: 0o755 });
  const base = { platform: 'linux', isWsl: true, delimiter: ':', pathEnv: `${MNT}:${native}`, cwd: native, allowRepoRootFallback: false };
  const withNative = checkHmInstallHygiene({ ...base, argv1: '/mnt/c/npm/hm' }).items.find((i) => i.kind === 'hm-wsl-interop');
  assert.ok(withNative.nativeInstall.startsWith(native) || withNative.nativeInstall.includes('hm'));
  assert.match(withNative.detail, /shadows the native hm at /);
  assert.doesNotMatch(withNative.detail, /npm i -g/);

  const empty = tmp();
  const none = checkHmInstallHygiene({ ...base, pathEnv: `${MNT}:${empty}`, cwd: empty, argv1: '/mnt/c/npm/hm' }).items.find((i) => i.kind === 'hm-wsl-interop');
  assert.equal(none.nativeInstall, null);
  assert.match(none.detail, /npm i -g harness-mgr/);
});

test('#731 companion lookup (Zed) honours the isWsl override', POSIX, async () => {
  assert.deepEqual(parsePathEnvDirs(`${MNT}:/usr/bin`, { isWsl: true }), ['/usr/bin']);
  assert.deepEqual(parsePathEnvDirs(`${MNT}:/usr/bin`, { isWsl: false }), [MNT, '/usr/bin']);
  const log = await withGlobalFsSpy(async () => {
    resolveCommandOnPath('zed', { pathEnv: `${MNT}:/nonexistent-731`, isWsl: true });
  });
  assert.deepEqual(touches(log), []);
  const control = await withGlobalFsSpy(async () => {
    resolveCommandOnPath('zed', { pathEnv: `${MNT}:/nonexistent-731`, isWsl: false });
  });
  assert.ok(touches(control).length > 0);
});

test('#731 selectLinuxDesktopEntry resolves a bare zed exec without touching /mnt in WSL', POSIX, () => {
  const spec = { desktopRe: /(?:^|[-.])zed(?:\.desktop|$)|^zed\b/i };
  const entries = [{ file: 'dev.zed.Zed.desktop', name: 'Zed', execBin: 'zed', desktopEntryPath: '/nonexistent-731/dev.zed.Zed.desktop' }];
  const log = [];
  selectLinuxDesktopEntry('zed-editor', spec, entries, { fs: spyFs(log), pathEnv: `${MNT}:/nonexistent-731`, isWsl: true, noExec: true, home: '/nonexistent-731' });
  assert.deepEqual(touches(log), []);
  const control = [];
  selectLinuxDesktopEntry('zed-editor', spec, entries, { fs: spyFs(control), pathEnv: `${MNT}:/nonexistent-731`, isWsl: false, noExec: true, home: '/nonexistent-731' });
  assert.ok(touches(control).length > 0);
});

test('#731 pager resolver honours the isWsl override', POSIX, async () => {
  const env = { PAGER: 'less', PATH: `${MNT}:/nonexistent-731` };
  const log = await withGlobalFsSpy(async () => {
    resolvePagerCommand(env, { platform: 'linux', isWsl: true, cwd: '/nonexistent-731/c', repoRoot: '/nonexistent-731/r' });
  });
  assert.deepEqual(touches(log), []);
  const control = await withGlobalFsSpy(async () => {
    resolvePagerCommand(env, { platform: 'linux', isWsl: false, cwd: '/nonexistent-731/c', repoRoot: '/nonexistent-731/r' });
  });
  assert.ok(touches(control).length > 0);
});

function ghosttyHome() {
  const home = tmp();
  const apps = path.join(home, 'applications');
  fs.mkdirSync(apps, { recursive: true });
  fs.writeFileSync(path.join(apps, 'com.mitchellh.ghostty.desktop'), '[Desktop Entry]\nType=Application\nName=Ghostty\nExec=ghostty\nTerminal=false\n');
  return { home, apps };
}

function fsWithGio(home, gioPath) {
  const real = fs;
  return {
    ...real,
    constants: real.constants,
    existsSync: (p) => p === gioPath || (p.startsWith(home) && real.existsSync(p)),
    statSync: (p, ...r) => (p === gioPath ? { isFile: () => true, isDirectory: () => false, size: 16 } : real.statSync(p, ...r)),
    accessSync: (p, ...r) => (p === gioPath ? undefined : real.accessSync(p, ...r)),
  };
}

test('#731 WSL launcher: the launch action runs the absolute gio that the scan checked', POSIX, async () => {
  const { home, apps } = ghosttyHome();
  const subset = DESKTOP_CATALOG.filter((e) => e.id === 'ghostty');
  const res = await scanDesktopApps({
    platform: 'linux', isWsl: true, home, desktopDirs: [apps], catalog: subset,
    fs: fsWithGio(home, '/mock-bin/gio'), pathEnv: `${MNT}:/mock-bin`, cliCompanions: false,
  });
  assert.equal(res.installed[0].launchAction?.cmd, '/mock-bin/gio');
  const off = await scanDesktopApps({
    platform: 'linux', isWsl: false, home, desktopDirs: [apps], catalog: subset,
    fs: fsWithGio(home, '/mock-bin/gio'), pathEnv: '/mock-bin', cliCompanions: false,
  });
  assert.equal(off.installed[0].launchAction?.cmd, 'gio', 'outside WSL the bare name stays');
});

test('#731 WSL launcher: process.cwd() is not read when every PATH entry is absolute', POSIX, async () => {
  const { home, apps } = ghosttyHome();
  const subset = DESKTOP_CATALOG.filter((e) => e.id === 'ghostty');
  const realCwd = process.cwd;
  let calls = 0;
  process.cwd = () => {
    calls++;
    return realCwd.call(process);
  };
  try {
    await scanDesktopApps({
      platform: 'linux', isWsl: true, home, desktopDirs: [apps], catalog: subset,
      fs: fsWithGio(home, '/mock-bin/gio'), pathEnv: '/mock-bin:/usr/bin', cliCompanions: false,
    });
    assert.equal(calls, 0);
    await scanDesktopApps({
      platform: 'linux', isWsl: true, home, desktopDirs: [apps], catalog: subset,
      fs: fsWithGio(home, '/mock-bin/gio'), pathEnv: '/mock-bin:.', cliCompanions: false,
    });
    assert.ok(calls > 0, 'a relative entry still resolves against the cwd');
  } finally {
    process.cwd = realCwd;
  }
});
});

describe('wsl-mnt-path-guard-683', () => {
const tmpDirs = [];
const tmp = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-683-'));
  tmpDirs.push(dir);
  return dir;
};
after(() => {
  for (const dir of tmpDirs) fs.rmSync(dir, { recursive: true, force: true });
});
const MNT = '/mnt/c/Windows/System32';
const touches = (log) => log.filter((p) => typeof p === 'string' && /^\/mnt\/[a-z](\/|$)/i.test(p.replace(/\\/g, '/')));

/** fs wrapper that records every path any probe touches. */
function spyFs(log) {
  return new Proxy(fs, {
    get(target, prop) {
      const v = target[prop];
      if (typeof v !== 'function') return v;
      const wrapped = (...args) => {
        if (typeof args[0] === 'string') log.push(args[0]);
        return v.apply(target, args);
      };
      return Object.assign(wrapped, v);
    },
  });
}

test('#683 partitionWslPathDirs splits only inside WSL and only for /mnt/<drive>', () => {
  assert.deepEqual(partitionWslPathDirs(['/usr/bin', '/mnt/c/x', '/mnt/z'], { isWsl: true }).interop, ['/mnt/c/x', '/mnt/z']);
  assert.equal(partitionWslPathDirs(['/mnt/c/x'], { isWsl: false }).interop.length, 0);
  assert.equal(partitionWslPathDirs(['/mnt/cc', '/mntx/c'], { isWsl: true }).interop.length, 0);
});

test('#683 doctor install scan ignores /mnt dirs in WSL', () => {
  const native = tmp();
  fs.writeFileSync(path.join(native, 'hm'), '#!/bin/sh\n', { mode: 0o755 });
  const base = {
    platform: 'linux',
    delimiter: path.delimiter,
    pathEnv: [MNT, native].join(path.delimiter),
    cwd: native,
    allowRepoRootFallback: false,
    argv1: null,
  };
  const r = checkHmInstallHygiene({ ...base, isWsl: true });
  assert.ok(r.installs.every((i) => !String(i.execPath).startsWith('/mnt/')));
  assert.equal(r.installs.length, 1);
});

test('#683 mayShadowHm skips /mnt dirs in WSL', () => {
  const existing = new Set(['/usr/local/bin/hm', '/opt/hm/hm', `${MNT}/hm`]);
  const fakeFs = { existsSync: (p) => existing.has(p) };
  assert.equal(mayShadowHm({ PATH: `/usr/local/bin:${MNT}` }, 'linux', { isWsl: true, fs: fakeFs }), false);
  assert.equal(mayShadowHm({ PATH: `/usr/local/bin:${MNT}` }, 'linux', { isWsl: false, fs: fakeFs }), true);
  assert.equal(mayShadowHm({ PATH: '/usr/local/bin:/opt/hm' }, 'linux', { isWsl: true, fs: fakeFs }), true);
  assert.equal(mayShadowHm({ PATH: `/usr/local/bin:${MNT}` }, 'win32', { isWsl: true, fs: fakeFs }), true);
});

test('#683 safe-env: /mnt dirs stay reachable but search last in WSL', () => {
  const calls = [];
  const fakeFs = {
    existsSync: (p) => { calls.push(p); return true; },
    statSync: () => ({ isFile: () => true, isDirectory: () => true, mode: 0o755 }),
    accessSync: () => {},
    realpathSync: Object.assign((p) => p, { native: (p) => p }),
    lstatSync: () => ({ isSymbolicLink: () => false, isDirectory: () => true }),
  };
  const opts = { env: { PATH: `${MNT}:/usr/bin` }, platform: 'linux', isWsl: true, cwd: '/nonexistent-cwd', processCwd: '/nonexistent-cwd' };
  const hit = resolvePosixCommandOutsideCwd('gh', opts, fakeFs);
  assert.equal(hit, '/usr/bin/gh', 'native dir wins over an earlier /mnt entry');
  const winOnly = resolvePosixCommandOutsideCwd('gh', { ...opts, env: { PATH: MNT } }, fakeFs);
  assert.equal(winOnly, `${MNT}/gh`, 'a Windows-only tool still resolves');

  const env = buildSafeHandoffEnv({ PATH: `${MNT}:/usr/bin:/bin` }, { platform: 'linux', isWsl: true, fs: fakeFs, cwd: '/nonexistent-cwd', processCwd: '/nonexistent-cwd' });
  assert.deepEqual(env.PATH.split(':'), ['/usr/bin', '/bin', MNT]);
  const off = buildSafeHandoffEnv({ PATH: `${MNT}:/usr/bin:/bin` }, { platform: 'linux', isWsl: false, fs: fakeFs, cwd: '/nonexistent-cwd', processCwd: '/nonexistent-cwd' });
  assert.deepEqual(off.PATH.split(':'), [MNT, '/usr/bin', '/bin']);
});

test('#683 desktop (linux) never probes /mnt PATH dirs in WSL', async () => {
  const log = [];
  await scanDesktopApps({
    platform: 'linux', isWsl: true, fs: spyFs(log), home: tmp(), desktopDirs: [],
    pathEnv: `${MNT}:/usr/bin`, catalog: [],
  });
  assert.deepEqual(touches(log), []);
  const control = [];
  await scanDesktopApps({ platform: 'linux', isWsl: false, fs: spyFs(control), home: tmp(), desktopDirs: [], pathEnv: `${MNT}:/usr/bin`, catalog: [] });
  assert.ok(touches(control).length > 0, 'outside WSL the /mnt dir is still probed');
});

test('#683 arch runtime lookup never opens /mnt binaries in WSL', () => {
  const dir = tmp();
  const script = path.join(dir, 'tool.js');
  fs.writeFileSync(script, '#!/usr/bin/env node\n');
  const log = [];
  inspectShebangRuntime(script, { platform: 'linux', isWsl: true, fs: spyFs(log), pathEnv: `${MNT}:/nonexistent-683` });
  assert.deepEqual(touches(log), []);
  const log2 = [];
  inspectShebangRuntime(script, { platform: 'linux', isWsl: false, fs: spyFs(log2), pathEnv: `${MNT}:/nonexistent-683` });
  assert.ok(touches(log2).length > 0, 'outside WSL the /mnt dir is still probed');
});

test('#683 mux detection never resolves a /mnt binary in WSL', () => {
  const log = [];
  const r = resolveMuxBinary('tmux', { platform: 'linux', isWsl: true, fs: spyFs(log), env: { PATH: `${MNT}:/nonexistent-683` }, cwd: tmp() });
  assert.equal(r, null);
  assert.deepEqual(touches(log), []);
});

test('#683 detectWslInteropHm: only in WSL and only for /mnt/<drive> paths', () => {
  const item = detectWslInteropHm('/mnt/c/Users/someone/AppData/Roaming/npm/hm', { isWsl: true });
  assert.equal(item.kind, 'hm-wsl-interop');
  assert.equal(item.severity, 'info');
  assert.match(item.detail, /npm i -g harness-mgr/);
  assert.ok(!item.detail.includes('someone'));
  assert.equal(detectWslInteropHm('/mnt/c/Users/someone/hm', { isWsl: false }), null);
  assert.equal(detectWslInteropHm('/usr/local/bin/hm', { isWsl: true }), null);
  assert.equal(detectWslInteropHm('/mnt/cc/hm', { isWsl: true }), null);
  assert.equal(detectWslInteropHm('/mnt/c/../usr/bin/hm', { isWsl: true }), null);
  assert.equal(detectWslInteropHm(undefined, { isWsl: true }), null);
});

test('#683 checkHmInstallHygiene emits the interop item from argv1 only', () => {
  const native = tmp();
  const base = { platform: 'linux', isWsl: true, delimiter: path.delimiter, pathEnv: native, cwd: native, allowRepoRootFallback: false };
  assert.ok(checkHmInstallHygiene({ ...base, argv1: '/mnt/d/tools/npm/hm' }).items.some((i) => i.kind === 'hm-wsl-interop'));
  assert.ok(!checkHmInstallHygiene({ ...base, argv1: '/usr/bin/hm' }).items.some((i) => i.kind === 'hm-wsl-interop'));
  assert.ok(!checkHmInstallHygiene({ ...base }).items.some((i) => i.kind === 'hm-wsl-interop'));
  assert.ok(!checkHmInstallHygiene({ ...base, isWsl: false, argv1: '/mnt/d/tools/npm/hm' }).items.some((i) => i.kind === 'hm-wsl-interop'));
});

test('#683 audit: no scanner module keeps its own /mnt regex or reads PATH unfiltered', () => {
  const src = fs.readFileSync(new URL('../../src/mux/detect.js', import.meta.url), 'utf8');
  assert.ok(!/WSL_WINDOWS_MOUNT_RE/.test(src), 'mux/detect uses the shared isWslInteropDir');
  for (const f of ['desktop/probe-linux.js', 'arch.js', 'ecosystem/shared.js', 'self-update/subprocess-env.js', 'doctor/toolchains.js', 'doctor/installs.js', 'mux/detect.js', 'cli/dispatch.js', 'cli/shared/pager.js', 'safe-env.js']) {
    const text = fs.readFileSync(new URL(`../../src/${f}`, import.meta.url), 'utf8');
    assert.match(text, /isWslInteropDir|partitionWslPathDirs|nativePathEntry|getPosixCommandPathDirs/, `${f} routes PATH through the shared WSL filter`);
  }
});

test('#683 buildSafeHandoffEnv reorders WSL entries without rewriting them', () => {
  const quoted = '/opt/tools"';
  const fakeFs = { statSync: () => ({ isDirectory: () => true }), realpathSync: (p) => p };
  const env = buildSafeHandoffEnv(
    { PATH: `${MNT}:${quoted}` },
    { platform: 'linux', isWsl: true, fs: fakeFs, cwd: '/srv/project', processCwd: '/srv/project' }
  );
  assert.equal(env.PATH, `${quoted}:${MNT}`);
});

test('#683 relative PATH entries under /mnt are never probed', () => {
  const probed = [];
  const fakeFs = { existsSync: (p) => probed.push(p) > 0 };
  assert.equal(mayShadowHm({ PATH: '.:bin:' }, 'linux', { isWsl: true, fs: fakeFs, cwd: '/mnt/c/project' }), false);
  assert.deepEqual(probed, []);
});

test('#683 command lookup searches literal PATH entries, not quote-stripped ones', () => {
  const probed = [];
  const fakeFs = {
    statSync: (p) => (probed.push(p), { isDirectory: () => true, isFile: () => false }),
    realpathSync: (p) => p,
  };
  resolvePosixCommandOutsideCwd('gh', { env: { PATH: '/opt/tools"' }, isWsl: false, cwd: '/srv/p', processCwd: '/srv/p' }, fakeFs);
  assert.ok(probed.includes('/opt/tools"'));
  assert.ok(!probed.includes('/opt/tools'));
});

test('#683 WSL desktop launcher runs the absolute helper the scan checked', async () => {
  const probed = [];
  const fakeFs = {
    ...fs,
    existsSync: (p) => (probed.push(p), p === '/srv/p/gio'),
    statSync: () => ({ isFile: () => true, isDirectory: () => false }),
    accessSync: () => {},
    readdirSync: () => [],
  };
  await scanDesktopApps({ platform: 'linux', isWsl: true, pathEnv: `${MNT}:.`, cwd: '/srv/p', fs: fakeFs, catalog: [] });
  assert.ok(probed.includes('/srv/p/gio'));
  assert.ok(!probed.includes('gio'));
  assert.deepEqual(touches(probed), []);
});
});

describe('wsl-win-home-workspace-926', () => {
const validateConfigSyntax = validateConfigSyntax__2;

const POSIX = { skip: process.platform === 'win32' ? 'POSIX /mnt/<drive> filesystem fixtures' : false };
const tmpDirs = [];
const mkTmp = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-926-'));
  tmpDirs.push(dir);
  return dir;
};
after(() => {
  for (const dir of tmpDirs) fs.rmSync(dir, { recursive: true, force: true });
});

function writeFile(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, 'utf8');
}

function fakeStat({ dir = false, file = false, symlink = false } = {}) {
  return {
    isDirectory: () => dir,
    isFile: () => file,
    isSymbolicLink: () => symlink,
  };
}

/**
 * Mount a real temporary directory at a virtual POSIX prefix (e.g. `/mnt/c`) across `node:fs`
 * sync methods so full Doctor/ecosystem pipelines execute against real files without root.
 * Also records every raw path touched under `virtualPrefix`.
 */
function withVirtualMount(realMountBase, virtualPrefix, fn) {
  const realBase = fs.realpathSync(realMountBase);
  const normPrefix = virtualPrefix.replace(/\/+$/, '');
  const touched = [];
  const toReal = (p) => {
    if (typeof p !== 'string') return p;
    if (p === normPrefix || p.startsWith(`${normPrefix}/`)) {
      touched.push(p);
      return realBase + p.slice(normPrefix.length);
    }
    return p;
  };
  const toVirtual = (p) => {
    if (typeof p !== 'string') return p;
    if (p === realBase || p.startsWith(`${realBase}/`)) {
      return normPrefix + p.slice(realBase.length);
    }
    return p;
  };

  const syncPathFns = [
    'statSync',
    'lstatSync',
    'existsSync',
    'accessSync',
    'openSync',
    'opendirSync',
    'readdirSync',
    'readFileSync',
    'readlinkSync',
  ];
  const orig = Object.fromEntries(syncPathFns.map((k) => [k, fs[k]]));
  const origRealpath = fs.realpathSync;
  const origRealpathNative = fs.realpathSync.native;

  for (const k of syncPathFns) {
    fs[k] = Object.assign((p, ...rest) => orig[k](toReal(p), ...rest), orig[k]);
  }
  const wrappedRealpath = (p, ...rest) => toVirtual(origRealpath(toReal(p), ...rest));
  wrappedRealpath.native = (p, ...rest) => toVirtual(origRealpathNative(toReal(p), ...rest));
  fs.realpathSync = wrappedRealpath;

  try {
    return { result: fn(), touched };
  } finally {
    for (const k of syncPathFns) fs[k] = orig[k];
    fs.realpathSync = origRealpath;
  }
}

test('#926 pure classifiers: detect WSL Windows host home (/mnt/<drive>/Users/<name>) only inside WSL', () => {
  assert.equal(isWslEnvironment({ isWsl: true }), true);
  assert.equal(isWslEnvironment({ isWsl: false }), false);
  assert.equal(isWslEnvironment({ platform: 'win32' }), false);
  assert.equal(isWslEnvironment({ platform: 'darwin' }), false);
  assert.equal(isWslEnvironment({ platform: 'linux', env: { WSL_DISTRO_NAME: 'Ubuntu' } }), true);
  assert.equal(isWslEnvironment({ platform: 'linux', env: { WSL_INTEROP: '/run/WSL/1_interop' } }), true);

  assert.equal(getWslWindowsHomeRoot('/mnt/c/Users/example'), '/mnt/c/Users/example');
  assert.equal(getWslWindowsHomeRoot('/mnt/c/Users/example/src/myrepo'), '/mnt/c/Users/example');
  assert.equal(getWslWindowsHomeRoot('/mnt/D/users/Jane Smith/Desktop'), '/mnt/D/users/Jane Smith');
  assert.equal(getWslWindowsHomeRoot('/mnt/cc/Users/example'), null);
  assert.equal(getWslWindowsHomeRoot('/home/example'), null);
  assert.equal(getWslWindowsHomeRoot('C:\\Users\\example'), null);

  for (const p of [
    '/mnt/c/Users/example',
    '/mnt/c/Users/example/',
    '/mnt/D/users/alice',
    '/mnt/c/Users/Jane Smith',
    '/mnt/c/Users/example/.',
    '/mnt/c/Users/example/src/..',
  ]) {
    assert.equal(isWslWindowsHomeDir(p, { isWsl: true }), true, `${p} should match in WSL`);
    assert.equal(isWslWindowsHomeDir(p, { isWsl: false }), false, `${p} must not match outside WSL`);
    assert.equal(isWslWindowsHomeDir(p, { platform: 'darwin' }), false, `${p} must not match on macOS`);
    assert.equal(isWslWindowsHomeDir(p, { platform: 'win32' }), false, `${p} must not match on Windows`);
  }

  for (const p of [
    '/mnt/c/Users/example/src/myrepo',
    '/mnt/c/Users',
    '/mnt/c',
    '/mnt/cc/Users/example',
    '/mnt/c/Users/..',
    '/mnt/c/Users/.',
    '/home/example',
    '/mnt/d/work/repo',
    'C:\\Users\\example',
    '',
    null,
  ]) {
    assert.equal(isWslWindowsHomeDir(p, { isWsl: true }), false, `${String(p)} is not exact Windows host home`);
  }

  assert.equal(isWslWindowsHomeBoundary('/mnt/c/Users/example', { isWsl: true }), true);
  assert.equal(isWslWindowsHomeBoundary('/mnt/c/Users', { isWsl: true }), true);
  assert.equal(isWslWindowsHomeBoundary('/mnt/c', { isWsl: true }), true);
  assert.equal(isWslWindowsHomeBoundary('/mnt/c/Users/example/src/myrepo', { isWsl: true }), false);
  assert.equal(isWslWindowsHomeBoundary('/mnt/c/Users/example', { isWsl: false }), false);
});

test('#926 non-workspace guard: Windows host home vs real Git repo vs non-Git subdir vs native home', () => {
  const probed = [];
  const entries = new Map([
    ['/mnt/c/Users/example', fakeStat({ dir: true })],
    ['/mnt/c/Users/example/.git', fakeStat({ dir: true })], // even if C:\Users\example has .git
    ['/mnt/c/Users/example/Desktop', fakeStat({ dir: true })],
    ['/mnt/c/Users/example/src', fakeStat({ dir: true })],
    ['/mnt/c/Users/example/src/myrepo', fakeStat({ dir: true })],
    ['/mnt/c/Users/example/src/myrepo/.git', fakeStat({ dir: true })],
    ['/mnt/c/Users/example/src/myrepo/packages', fakeStat({ dir: true })],
    ['/mnt/c/Users/example/src/myrepo/packages/app', fakeStat({ dir: true })],
    ['/mnt/c/Users/example/src/wt-repo', fakeStat({ dir: true })],
    ['/mnt/c/Users/example/src/wt-repo/.git', fakeStat({ file: true })], // git worktree file
    ['/mnt/c/Users/example/src/symlink-git', fakeStat({ dir: true })],
    ['/mnt/c/Users/example/src/symlink-git/.git', fakeStat({ symlink: true })],
    ['/home/example', fakeStat({ dir: true })],
    ['/home/example/winhome', fakeStat({ symlink: true })],
    ['/home/example/src/native-proj', fakeStat({ dir: true })],
  ]);
  const lstatSync = (p) => {
    probed.push(p);
    const hit = entries.get(p);
    if (!hit) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    return hit;
  };
  const realpathSync = (p) => (p === '/home/example/winhome' ? '/mnt/c/Users/example' : p);
  const wsl = { isWsl: true, lstatSync, realpathSync };

  // 1. Exact Windows host home: skipped immediately with ZERO fs probes (even though .git exists there).
  assert.equal(isWslWindowsHomeNonWorkspace('/mnt/c/Users/example', wsl), true);
  assert.equal(resolveWorkspaceCwd('/mnt/c/Users/example', wsl), null);
  assert.equal(hasDistinctWorkspaceDir('/mnt/c/Users/example', '/home/example', wsl), false);
  assert.deepEqual(probed, [], 'exact Windows host home must short-circuit without drvfs I/O');

  // 2. Non-Git subdir under Windows host home: skipped (stops before /mnt/c/Users/example/.git).
  assert.equal(isWslWindowsHomeNonWorkspace('/mnt/c/Users/example/Desktop', wsl), true);
  assert.equal(resolveWorkspaceCwd('/mnt/c/Users/example/Desktop', wsl), null);
  assert.ok(!probed.includes('/mnt/c/Users/example/.git'), 'must never inspect Windows host home .git');

  // 3. Symlinked .git under Windows host home: rejected (untrusted symlink).
  assert.equal(isWslWindowsHomeNonWorkspace('/mnt/c/Users/example/src/symlink-git', wsl), true);

  // 4. Symlink from Linux home to Windows host home: detected via realpathSync.
  assert.equal(isWslWindowsHomeNonWorkspace('/home/example/winhome', wsl), true);
  assert.equal(hasDistinctWorkspaceDir('/home/example/winhome', '/home/example', wsl), false);

  // 5. Real Git repo (and nested subdir and worktree) under Windows host home: ALLOWED workspace!
  assert.equal(isWslWindowsHomeNonWorkspace('/mnt/c/Users/example/src/myrepo', wsl), false);
  assert.equal(resolveWorkspaceCwd('/mnt/c/Users/example/src/myrepo', wsl), '/mnt/c/Users/example/src/myrepo');
  assert.equal(hasDistinctWorkspaceDir('/mnt/c/Users/example/src/myrepo', '/home/example', wsl), true);
  assert.equal(isWslWindowsHomeNonWorkspace('/mnt/c/Users/example/src/myrepo/packages/app', wsl), false);
  assert.equal(isWslWindowsHomeNonWorkspace('/mnt/c/Users/example/src/wt-repo', wsl), false);

  // 6. Native Linux home & native Linux repo (even without .git): normal native behavior.
  assert.equal(isWslWindowsHomeNonWorkspace('/home/example', wsl), false);
  assert.equal(hasDistinctWorkspaceDir('/home/example', '/home/example', wsl), false);
  assert.equal(hasDistinctWorkspaceDir('/home/example/src/native-proj', '/home/example', wsl), true);

  // 7. Non-Users drive path on WSL: allowed workspace.
  assert.equal(isWslWindowsHomeNonWorkspace('/mnt/d/work/repo', wsl), false);

  // 8. Outside WSL (`isWsl: false`): /mnt/c/Users/example is not treated as a WSL Windows host home.
  assert.equal(isWslWindowsHomeNonWorkspace('/mnt/c/Users/example', { isWsl: false, lstatSync }), false);
  assert.equal(resolveWorkspaceCwd('/mnt/c/Users/example', { isWsl: false, lstatSync }), '/mnt/c/Users/example');
});

test('#926 end-to-end WSL Doctor + Ecosystem: /mnt/c/Users/example vs real repo /mnt/c/Users/example/src/myrepo vs native /home/example', POSIX, () => {
  const root = mkTmp();
  const linuxHome = path.join(root, 'home', 'example');
  const mntRoot = path.join(root, 'mnt');
  const winHomeReal = path.join(mntRoot, 'c', 'Users', 'example');
  const winDesktopReal = path.join(winHomeReal, 'Desktop');
  const realRepoReal = path.join(winHomeReal, 'src', 'myrepo');

  const sharedParagraph =
    'Always verify every cross-platform path guard with focused unit and integration tests before shipping any release candidate.';
  const skillBody = '---\nname: shared-skill\ndescription: Test skill\n---\n\n# Shared Skill\n\nBody.\n';
  const overrideSkillLinux = '---\nname: custom-skill\ndescription: Linux copy\n---\n\n# Custom Skill\n\nLinux version.\n';
  const overrideSkillWin = '---\nname: custom-skill\ndescription: Windows copy\n---\n\n# Custom Skill\n\nWindows version.\n';

  // Linux home (~/) fixtures
  writeFile(
    path.join(linuxHome, '.claude', 'settings.json'),
    JSON.stringify({ hooks: { SessionStart: [{ hooks: [{ type: 'command', command: 'echo ok' }] }] } }, null, 2)
  );
  writeFile(path.join(linuxHome, '.claude', 'CLAUDE.md'), `# Linux Global Rules\n\n${sharedParagraph}\n`);
  writeFile(path.join(linuxHome, '.agents', 'skills', 'shared-skill', 'SKILL.md'), skillBody);
  writeFile(path.join(linuxHome, '.agents', 'skills', 'custom-skill', 'SKILL.md'), overrideSkillLinux);

  // Windows host home (/mnt/c/Users/example) fixtures — reproduces every #926 false finding!
  writeFile(
    path.join(winHomeReal, '.claude', 'settings.json'),
    JSON.stringify(
      {
        permissions: { allow: ['Bash(*)'] },
        hooks: {
          SessionStart: [
            {
              hooks: [
                {
                  type: 'command',
                  command: 'powershell -NoProfile -ExecutionPolicy Bypass -File C:\\Users\\example\\herdr-agent-state.ps1',
                },
              ],
            },
          ],
        },
        statusLine: { command: 'powershell -NoProfile -Command echo hi' },
      },
      null,
      2
    )
  );
  writeFile(path.join(winHomeReal, '.claude', 'CLAUDE.md'), `# Windows Host Rules\n\n${sharedParagraph}\n`);
  writeFile(path.join(winHomeReal, '.agents', 'skills', 'shared-skill', 'SKILL.md'), skillBody);
  writeFile(path.join(winHomeReal, '.agents', 'skills', 'custom-skill', 'SKILL.md'), overrideSkillWin);
  writeFile(path.join(winHomeReal, '.codex', 'config.toml'), 'approval_policy = "never"\n');
  writeFile(path.join(winHomeReal, '.cursorrules'), 'legacy windows cursorrules\n');
  writeFile(path.join(winHomeReal, 'opencode.json'), JSON.stringify({ lsp: { custom: { command: ['missing-win-lsp'] } } }));
  fs.mkdirSync(winDesktopReal, { recursive: true });
  writeFile(path.join(winDesktopReal, '.claude', 'settings.json'), JSON.stringify({ permissions: { allow: ['Bash(*)'] } }));

  // Real Git repo under Windows host home (/mnt/c/Users/example/src/myrepo)
  fs.mkdirSync(path.join(realRepoReal, '.git'), { recursive: true });
  writeFile(
    path.join(realRepoReal, '.claude', 'settings.json'),
    JSON.stringify({
      hooks: {
        PreToolUse: [{ hooks: [{ type: 'command', command: 'missing-repo-only-hook-cmd --check' }] }],
      },
    })
  );
  writeFile(path.join(realRepoReal, '.agents', 'skills', 'shared-skill', 'SKILL.md'), skillBody);
  writeFile(path.join(realRepoReal, 'AGENTS.md'), '# Repo Agents\n');
  writeFile(path.join(realRepoReal, 'CLAUDE.md'), '# Repo Claude without import\n');

  const baseOpts = {
    homeDir: linuxHome,
    platform: 'linux',
    env: { PATH: '/usr/bin:/bin', HOME: linuxHome },
    pathEnv: '/usr/bin:/bin',
  };

  // Baseline: native Linux home (`cd ~`)
  const nativeHomeEco = scanEcosystem({ ...baseOpts, cwd: linuxHome, isWsl: true });
  const nativeHomeDiag = runDoctorDiagnostics({
    ...baseOpts,
    cwd: linuxHome,
    isWsl: true,
    ecosystem: nativeHomeEco,
    pinnedSkillOverrides: {},
  });

  // Case A: WSL with cwd = /mnt/c/Users/example -> ZERO Windows host home findings and ZERO /mnt touches!
  const { result: caseA, touched: touchedA } = withVirtualMount(mntRoot, '/mnt', () => {
    const eco = scanEcosystem({ ...baseOpts, cwd: '/mnt/c/Users/example', isWsl: true });
    const diag = runDoctorDiagnostics({
      ...baseOpts,
      cwd: '/mnt/c/Users/example',
      isWsl: true,
      ecosystem: eco,
      pinnedSkillOverrides: {},
    });
    return { eco, diag };
  });

  assert.deepEqual(touchedA, [], 'WSL Doctor/ecosystem at /mnt/c/Users/example must not stat or read /mnt/c');
  assert.equal(
    caseA.eco.hooks.some((h) => h.scope === 'Workspace' || String(h.path || '').startsWith('/mnt/c/')),
    false,
    'must not scan Windows host .claude/settings.json hooks as Workspace'
  );
  assert.equal(
    caseA.eco.skills.some((sk) => sk.scopes.some((s) => s.startsWith('Workspace'))),
    false,
    'must not scan Windows host .agents/skills as Workspace'
  );
  assert.equal(
    caseA.eco.rules.some((r) => String(r.path || '').startsWith('/mnt/c/')),
    false,
    'must not scan Windows host rules as Workspace'
  );
  assert.equal(
    caseA.eco.statuslines.some((s) => s.scope === 'Workspace' || String(s.path || '').startsWith('/mnt/c/')),
    false,
    'must not scan Windows host statuslines as Workspace'
  );
  assert.equal(
    caseA.diag.items.some((it) => it.kind === 'hook-broken'),
    false,
    'Windows powershell hook must never be flagged as Linux Workspace hook-broken error'
  );
  assert.equal(
    caseA.diag.items.some((it) => it.kind === 'skill-duplicate' || it.kind === 'skill-override'),
    false,
    'Windows ~/.agents/skills must never be flagged as Workspace skill-dup or skill-override'
  );
  assert.equal(
    caseA.diag.items.some((it) => String(it.path || '').startsWith('/mnt/c/')),
    false,
    'no Doctor finding may originate from /mnt/c/Users/example'
  );
  assert.deepEqual(
    caseA.diag.items.map((it) => it.key),
    nativeHomeDiag.items.map((it) => it.key),
    'WSL cwd=/mnt/c/Users/example should produce the exact same findings as cd ~'
  );

  // Case B: WSL with cwd = /mnt/c/Users/example/Desktop (non-Git subdir under Windows home) -> skipped!
  const { result: caseB } = withVirtualMount(mntRoot, '/mnt', () => {
    const eco = scanEcosystem({ ...baseOpts, cwd: '/mnt/c/Users/example/Desktop', isWsl: true });
    const diag = runDoctorDiagnostics({
      ...baseOpts,
      cwd: '/mnt/c/Users/example/Desktop',
      isWsl: true,
      ecosystem: eco,
      pinnedSkillOverrides: {},
    });
    return { eco, diag };
  });
  assert.equal(
    caseB.diag.items.some((it) => String(it.path || '').startsWith('/mnt/c/')),
    false,
    'non-Git subdir under /mnt/c/Users/example must not be scanned as a Linux workspace'
  );

  // Case C: WSL with cwd = /mnt/c/Users/example/src/myrepo (real Git repo!) -> scanned as Workspace,
  // while ancestor walks stop BEFORE /mnt/c/Users/example so Windows host configs never bleed in!
  const { result: caseC } = withVirtualMount(mntRoot, '/mnt', () => {
    const eco = scanEcosystem({ ...baseOpts, cwd: '/mnt/c/Users/example/src/myrepo', isWsl: true });
    const diag = runDoctorDiagnostics({
      ...baseOpts,
      cwd: '/mnt/c/Users/example/src/myrepo',
      isWsl: true,
      ecosystem: eco,
      pinnedSkillOverrides: {},
    });
    const ancestors = collectSafeAncestors('/mnt/c/Users/example/src/myrepo', linuxHome, { isWsl: true });
    const budget = auditRulesBudget({ homeDir: linuxHome, cwd: '/mnt/c/Users/example/src/myrepo', isWsl: true });
    return { eco, diag, ancestors, budget };
  });
  assert.ok(
    caseC.diag.items.some((it) => it.kind === 'hook-broken' && String(it.path || '').includes('src/myrepo/.claude/settings.json')),
    'real Git repo /mnt/c/Users/example/src/myrepo must still report its own broken Workspace hook'
  );
  assert.ok(
    caseC.diag.items.some((it) => it.kind === 'skill-duplicate' && it.skill?.name === 'shared-skill'),
    'real Git repo /mnt/c/Users/example/src/myrepo must still detect Workspace skill duplicates'
  );
  assert.ok(
    caseC.diag.items.some((it) => it.kind === 'instruction-shadowing'),
    'real Git repo /mnt/c/Users/example/src/myrepo must still run workspace instruction checks'
  );
  assert.equal(
    caseC.ancestors.includes('/mnt/c/Users/example'),
    false,
    'ancestor walk from /mnt/c/Users/example/src/myrepo must stop before /mnt/c/Users/example'
  );
  assert.equal(
    caseC.budget.harnesses.some((h) => h.files.some((f) => f.path === '/mnt/c/Users/example/.claude/CLAUDE.md')),
    false,
    'rules budget for real repo must not bleed Windows host /mnt/c/Users/example/.claude/CLAUDE.md'
  );
  assert.equal(
    caseC.diag.items.some((it) => it.path === '/mnt/c/Users/example/.claude/settings.json'),
    false,
    'real repo scan must never bleed Windows host home settings'
  );

  // Case D: Outside WSL (`isWsl: false`), /mnt/c/Users/example is treated as an ordinary Linux path.
  const { result: caseD } = withVirtualMount(mntRoot, '/mnt', () => {
    const eco = scanEcosystem({ ...baseOpts, cwd: '/mnt/c/Users/example', isWsl: false });
    const diag = runDoctorDiagnostics({
      ...baseOpts,
      cwd: '/mnt/c/Users/example',
      isWsl: false,
      ecosystem: eco,
      pinnedSkillOverrides: {},
    });
    return { eco, diag };
  });
  assert.ok(
    caseD.diag.items.some((it) => it.kind === 'hook-broken' && it.path === '/mnt/c/Users/example/.claude/settings.json'),
    'outside WSL (isWsl: false), /mnt/c/Users/example is an ordinary directory and is not skipped'
  );
  assert.ok(
    caseD.diag.items.some((it) => it.kind === 'skill-duplicate' && it.skill?.name === 'shared-skill'),
    'fixture reproduces skill-duplicate when guard is off'
  );
  assert.ok(
    caseD.diag.items.some((it) => it.kind === 'skill-override' && it.skill?.name === 'custom-skill'),
    'fixture reproduces skill-override when guard is off'
  );
  assert.ok(
    caseD.diag.items.some((it) => it.key.startsWith('instruction-hygiene:duplicate-paragraph:')),
    'fixture reproduces duplicate-paragraph when guard is off'
  );
});

test('#926 direct submodule callers honor WSL Windows host home guard individually', POSIX, () => {
  const root = mkTmp();
  const linuxHome = path.join(root, 'home', 'example');
  const mntRoot = path.join(root, 'mnt');
  const winHomeReal = path.join(mntRoot, 'c', 'Users', 'example');

  fs.mkdirSync(linuxHome, { recursive: true });
  writeFile(path.join(winHomeReal, '.claude', 'settings.json'), '{ invalid json');
  writeFile(path.join(winHomeReal, '.codex', 'config.toml'), 'approval_policy = "never"\n');
  writeFile(path.join(winHomeReal, '.agents', 'skills', 's1', 'SKILL.md'), '---\nname: s1\ndescription: d\n---\nbody\n');
  writeFile(path.join(winHomeReal, 'AGENTS.md'), '# Windows Home Agents\n');
  writeFile(path.join(winHomeReal, 'opencode.json'), JSON.stringify({ lsp: { py: { command: ['pyright'] } } }));

  const wslOpts = { homeDir: linuxHome, cwd: '/mnt/c/Users/example', isWsl: true, platform: 'linux', env: { PATH: '/usr/bin' } };

  const { touched } = withVirtualMount(mntRoot, '/mnt', () => {
    assert.deepEqual(validateConfigSyntax(wslOpts), []);
    assert.deepEqual(checkConfigSecurity(wslOpts).items, []);
    assert.deepEqual(collectHookHygieneIssues({}, wslOpts).items, []);
    assert.deepEqual(checkInstructionAndRulesHygiene(wslOpts).items, []);
    assert.deepEqual(checkCacheAndLocks([], wslOpts).items, []);
    assert.deepEqual(scanSkills(wslOpts), []);
    assert.deepEqual(scanHooksAndPlugins(wslOpts), []);
    assert.deepEqual(scanRulesFiles(wslOpts), []);
    assert.equal(auditRulesBudget(wslOpts).harnesses.length, 0);
    assert.equal(
      scanStatuslines(wslOpts).some((s) => s.scope === 'Workspace'),
      false
    );
    assert.deepEqual(openCodeConfigPaths(wslOpts), []);
  });

  assert.deepEqual(touched, [], 'no direct Doctor or ecosystem submodule should touch /mnt/c/Users/example in WSL');
});
});
