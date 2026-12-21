import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { formatStars, fetchReleaseNotes } from '../../src/versions.js';
import { checkCacheAndLocks, DEFAULT_CACHE_BLOAT_BYTES, MAX_CONFIG_VALIDATION_BYTES } from '../../src/doctor.js';
import * as desktopMod from '../../src/desktop.js';
import * as scannerMod from '../../src/scanner.js';
import { getPlatformLabel, IS_WIN } from '../../src/platform.js';
import { rmTemp } from '../helpers/rm-temp.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const BIN_PATH = path.join(REPO_ROOT, 'bin', 'hm.js');

function createIsolatedEnv(tmpRoot, configOverride = {}) {
  const isoHome = path.join(tmpRoot, 'home');
  const isoAppData = path.join(tmpRoot, 'appdata');
  const isoLocalAppData = path.join(tmpRoot, 'localappdata');
  const isoXdgConfig = path.join(tmpRoot, 'xdg-config');
  const isoXdgCache = path.join(tmpRoot, 'xdg-cache');
  const isoConfigDir = path.join(isoXdgConfig, 'harness-mgr');
  const isoLocalCfgDir = path.join(isoLocalAppData, 'harness-mgr');

  for (const d of [isoHome, isoAppData, isoLocalAppData, isoXdgConfig, isoXdgCache, isoConfigDir, isoLocalCfgDir]) {
    fs.mkdirSync(d, { recursive: true });
  }

  const cfgPayload = {
    detectDesktopApps: false,
    registryUrl: 'https://127.0.0.1:1/registry.json',
    ...configOverride,
  };
  for (const d of [isoConfigDir, isoLocalCfgDir]) {
    fs.writeFileSync(path.join(d, 'config.json'), JSON.stringify(cfgPayload, null, 2), 'utf8');
  }

  const env = {};
  const stripKeys = new Set([
    'HOME',
    'USERPROFILE',
    'HOMEDRIVE',
    'HOMEPATH',
    'APPDATA',
    'LOCALAPPDATA',
    'XDG_CONFIG_HOME',
    'XDG_CACHE_HOME',
    'PATH',
    'HM_CONFIG_DIR',
  ]);
  for (const [k, v] of Object.entries(process.env)) {
    if (!stripKeys.has(k.toUpperCase())) env[k] = v;
  }
  env.HOME = isoHome;
  env.USERPROFILE = isoHome;
  env.APPDATA = isoAppData;
  env.LOCALAPPDATA = isoLocalAppData;
  env.XDG_CONFIG_HOME = isoXdgConfig;
  env.XDG_CACHE_HOME = isoXdgCache;
  env.HM_CONFIG_DIR = isoConfigDir;
  env.PATH = path.dirname(process.execPath);
  env.NO_COLOR = '1';

  return {
    env,
    isoHome,
    isoConfigDir,
    isoXdgCache,
    isoLocalAppData,
  };
}

function runCli(args, env) {
  return spawnSync(process.execPath, [BIN_PATH, ...args], {
    cwd: REPO_ROOT,
    env,
    encoding: 'utf8',
    timeout: IS_WIN ? 60_000 : 30_000,
    shell: false,
    windowsHide: true,
  });
}

// ── 1. #66: formatStars rejects NaN / Infinity ──────────────────────────────
test('#66: formatStars returns em-dash for NaN, Infinity, -Infinity and formats finite numbers', () => {
  assert.equal(formatStars(NaN), '—');
  assert.equal(formatStars(Infinity), '—');
  assert.equal(formatStars(-Infinity), '—');
  assert.equal(formatStars(null), '—');
  assert.equal(formatStars(undefined), '—');
  assert.equal(formatStars(0), '0');
  assert.equal(formatStars(999), '999');
  assert.equal(formatStars(1500), '1.5k');
});

// ── 2. #66 & #67: hm lsp handles workspace-relative OpenCode LSPs cleanly ───
test('#66/#67: hm lsp never prints literal null and labels workspace-relative OpenCode LSP cleanly', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-bug-lsp-'));
  try {
    const { env, isoHome } = createIsolatedEnv(tmp);
    const ocDir = path.join(isoHome, '.config', 'opencode');
    fs.mkdirSync(ocDir, { recursive: true });
    fs.writeFileSync(
      path.join(ocDir, 'opencode.json'),
      JSON.stringify({
        lsp: {
          typescript: {
            command: ['./node_modules/.bin/typescript-language-server', '--stdio'],
          },
        },
      }),
      'utf8'
    );

    const res = runCli(['lsp', '--no-color'], env);
    assert.equal(res.status, 0, res.stderr);
    assert.ok(!/\bnull\b/.test(res.stdout), `Expected no literal "null" in hm lsp output:\n${res.stdout}`);
    assert.ok(
      !res.stdout.includes('OpenCode (workspa'),
      `Expected no truncated OpenCode status in hm lsp output:\n${res.stdout}`
    );
    assert.ok(
      res.stdout.includes('(workspace-relative)'),
      `Expected "(workspace-relative)" fallback path in hm lsp output:\n${res.stdout}`
    );
    assert.ok(
      /\bworkspace\b/.test(res.stdout),
      `Expected "workspace" status label in hm lsp output:\n${res.stdout}`
    );
  } finally {
    rmTemp(tmp);
  }
});

// ── 3. #68: checkCacheAndLocks inspects h.dataBytes (and legacy h.diskBytes) ─
test('#68: checkCacheAndLocks flags harnesses exceeding threshold via h.dataBytes while preserving h.diskBytes compat', () => {
  const overLimit = DEFAULT_CACHE_BLOAT_BYTES + 4096;
  const resData = checkCacheAndLocks([
    {
      id: 'claude',
      name: 'Claude Code',
      dataBytes: overLimit,
      cacheBytes: 0,
      cacheDirs: [],
      activeDir: '/fake/bin',
    },
  ]);
  assert.equal(resData.dataFootprints.length, 1, 'Harness with large dataBytes must be flagged');
  assert.equal(resData.dataFootprints[0].sizeBytes, overLimit);
  assert.equal(resData.items.filter((it) => it.kind === 'data-footprint').length, 1);

  const resLegacy = checkCacheAndLocks([
    {
      id: 'codex',
      name: 'Codex CLI',
      diskBytes: overLimit + 1024,
      cacheBytes: 0,
      cacheDirs: [],
    },
  ]);
  assert.equal(resLegacy.dataFootprints.length, 1, 'Legacy diskBytes fixture must still be flagged');
  assert.equal(resLegacy.dataFootprints[0].sizeBytes, overLimit + 1024);

  const resUnder = checkCacheAndLocks([
    {
      id: 'gemini',
      name: 'Gemini CLI',
      dataBytes: 1024,
      cacheBytes: 512,
      cacheDirs: [],
    },
  ]);
  assert.equal(resUnder.dataFootprints.length, 0);
});

// ── 4. #68: cmdDoctor & runDoctorDiagnostics honor cfg.detectDesktopApps ─────
test('#68: CLI hm doctor honors cfg.detectDesktopApps and runDoctorDiagnostics emits desktop arch items only when enabled', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-bug-doc-desktop-'));
  try {
    const { env, isoConfigDir } = createIsolatedEnv(tmp);
    const loaderPath = path.join(tmp, 'desktop-stub-loader.mjs');
    const registerPath = path.join(tmp, 'desktop-stub-register.mjs');
    // Keep stub coverage separate from the real desktop.js source and its line offsets.
    const scanned = path.join(tmp, 'scanned');
    fs.writeFileSync(path.join(tmp, 'desktop-stub.mjs'), `
      import { writeFileSync } from 'node:fs';
      export async function scanDesktopApps() {
        writeFileSync(new URL('./scanned', import.meta.url), 'yes');
        const fake = { id: 'claude-desktop', name: 'Claude Desktop', archMismatch: true, archNote: 'x64 under emulation' };
        return { available: true, apps: [fake], installed: [fake] };
      }
    `);
    fs.writeFileSync(loaderPath, `
      export async function resolve(specifier, context, nextResolve) {
        if (context.parentURL?.endsWith('/src/cli/doctor/doctor.js') && specifier === '../../desktop.js') {
          return { url: new URL('./desktop-stub.mjs', import.meta.url).href, shortCircuit: true };
        }
        return nextResolve(specifier, context);
      }
    `);
    fs.writeFileSync(
      registerPath,
      `import { register } from 'node:module';\nregister(${JSON.stringify(pathToFileURL(loaderPath).href)});\n`,
      'utf8'
    );
    const runDoctorWithStub = () => spawnSync(
      process.execPath,
      ['--import', pathToFileURL(registerPath).href, BIN_PATH, 'doctor', '--json', '--offline'],
      { cwd: tmp, env, encoding: 'utf8', shell: false, windowsHide: true, timeout: 30_000 }
    );

    fs.writeFileSync(path.join(isoConfigDir, 'config.json'), JSON.stringify({ detectDesktopApps: false }), 'utf8');
    const offRes = runDoctorWithStub();
    assert.equal(offRes.status, 0, offRes.stderr);
    assert.equal(fs.existsSync(scanned), false, 'disabled desktop detection must not run the scan');
    const offPayload = JSON.parse(offRes.stdout);
    assert.equal(offPayload.items.some((i) => i.key === 'arch-app:claude-desktop'), false);

    fs.writeFileSync(path.join(isoConfigDir, 'config.json'), JSON.stringify({ detectDesktopApps: true }), 'utf8');
    const onRes = runDoctorWithStub();
    assert.equal(onRes.status, 0, onRes.stderr);
    assert.equal(fs.readFileSync(scanned, 'utf8'), 'yes');
    const onPayload = JSON.parse(onRes.stdout);
    assert.equal(onPayload.items.some((i) => i.key === 'arch-app:claude-desktop'), true);

    const { runDoctorDiagnostics } = await import('../../src/doctor.js');
    const fakeDesktop = { installed: [{ id: 'claude-desktop', name: 'Claude Desktop', archMismatch: true, archNote: 'x64 under emulation' }] };
    const diagDisabled = runDoctorDiagnostics({ harnesses: [], configFiles: [], pathEnv: '', homeDir: tmp, desktopInfo: fakeDesktop, detectDesktopApps: false });
    assert.equal(diagDisabled.items.some((i) => i.key === 'arch-app:claude-desktop'), false);
    const diagEnabled = runDoctorDiagnostics({ harnesses: [], configFiles: [], pathEnv: '', homeDir: tmp, desktopInfo: fakeDesktop, detectDesktopApps: true });
    assert.equal(diagEnabled.items.some((i) => i.key === 'arch-app:claude-desktop'), true);
  } finally {
    rmTemp(tmp);
  }
});

// ── 5. #68: hm doctor does not count valid:null configs as valid & prints note ─
test('#68: hm doctor excludes skipped/unreadable (valid: null) configs from valid count and prints [CONFIG] note', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-bug-doc-cfg-'));
  try {
    const { env, isoHome } = createIsolatedEnv(tmp);
    // Create an oversized ~/.claude.json (> MAX_CONFIG_VALIDATION_BYTES) so validateConfigSyntax marks valid: null, status: 'skipped'
    const oversizedPath = path.join(isoHome, '.claude.json');
    const padSize = MAX_CONFIG_VALIDATION_BYTES + 1024;
    fs.writeFileSync(oversizedPath, `{"pad":"${'a'.repeat(padSize)}"}`, 'utf8');

    const res = runCli(['doctor', '--no-color', '--offline'], env);
    assert.equal(res.status, 0, res.stderr || res.error?.message || `signal=${res.signal}`);
    assert.ok(
      !/Config syntax:\s+1\/1 valid/.test(res.stdout),
      `Skipped config must NOT be counted as 1/1 valid:\n${res.stdout}`
    );
    assert.match(
      res.stdout,
      /Config syntax:.*0 valid.*1 skipped/i,
      `Expected Config syntax line to report 0 valid and 1 skipped:\n${res.stdout}`
    );
    assert.match(
      res.stdout,
      /\[CONFIG\].*skipped/i,
      `Expected [CONFIG] notice for skipped config file:\n${res.stdout}`
    );
  } finally {
    rmTemp(tmp);
  }
});

// ── 6. #69: hm status excludes ignored harnesses from outdated & shows notes ─
test('#69: hm status excludes ignored and pinned harnesses from outdated count and shows ignored/pinned notes', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-bug-status-'));
  try {
    const binDir = path.join(tmp, 'bin');
    fs.mkdirSync(binDir, { recursive: true });

    // Create two tiny executable custom harness stubs (works cross-platform)
    const ignoredBin = path.join(binDir, IS_WIN ? 'ign-tool.cmd' : 'ign-tool');
    const pinnedBin = path.join(binDir, IS_WIN ? 'pin-tool.cmd' : 'pin-tool');
    if (IS_WIN) {
      fs.writeFileSync(ignoredBin, '@echo off\r\necho 1.0.0\r\n', 'utf8');
      fs.writeFileSync(pinnedBin, '@echo off\r\necho 1.0.0\r\n', 'utf8');
    } else {
      fs.writeFileSync(ignoredBin, '#!/bin/sh\necho 1.0.0\n', { mode: 0o755 });
      fs.writeFileSync(pinnedBin, '#!/bin/sh\necho 1.0.0\n', { mode: 0o755 });
    }

    const customHarnesses = [
      {
        id: 'igntool',
        name: 'Ignored Tool',
        commands: ['ign-tool'],
        versionArgs: ['--version'],
        latestSource: { type: 'npm', pkg: '@fake-scope/ign-tool-test' },
      },
      {
        id: 'pintool',
        name: 'Pinned Tool',
        commands: ['pin-tool'],
        versionArgs: ['--version'],
        latestSource: { type: 'npm', pkg: '@fake-scope/pin-tool-test' },
      },
    ];

    const { env, isoXdgCache, isoLocalAppData } = createIsolatedEnv(tmp, {
      customHarnesses,
      ignoredHarnesses: ['igntool'],
      pinnedVersions: { pintool: '1.0.0' },
    });
    env.PATH = `${binDir}${path.delimiter}${env.PATH}`;

    // Pre-populate version-cache.json in both cache locations with fresh timestamps so no network call is made
    const now = Date.now();
    const versionCache = {
      schemaVersion: 1,
      'npm:@fake-scope/ign-tool-test': { version: '9.9.9', ts: now },
      'npm:@fake-scope/pin-tool-test': { version: '9.9.9', ts: now },
      installedById: {},
    };
    for (const cacheBase of [
      path.join(isoXdgCache, 'harness-mgr'),
      path.join(isoLocalAppData, 'harness-mgr'),
    ]) {
      fs.mkdirSync(cacheBase, { recursive: true });
      fs.writeFileSync(path.join(cacheBase, 'version-cache.json'), JSON.stringify(versionCache), 'utf8');
    }

    // Verify baseline in a separate clean temp dir so unrelated host installs
    // cannot cause false failures without overwriting our fixture config.json.
    const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-bug-status-base-'));
    let baseOutdatedCount = 0;
    try {
      const baseRes = runCli(['status', '--no-color'], createIsolatedEnv(tmpBase).env);
      assert.equal(baseRes.status, 0, baseRes.stderr);
      const baseMatch = baseRes.stdout.match(/(\d+) update\(s\) available/);
      baseOutdatedCount = baseMatch ? Number(baseMatch[1]) : 0;
    } finally {
      rmTemp(tmpBase);
    }

    const res = runCli(['status', '--no-color'], env);
    assert.equal(res.status, 0, res.stderr);
    assert.ok(res.stdout.includes('igntool'), `Expected igntool in status output:\n${res.stdout}`);
    assert.ok(res.stdout.includes('pintool'), `Expected pintool in status output:\n${res.stdout}`);
    const afterMatch = res.stdout.match(/(\d+) update\(s\) available/);
    const afterOutdatedCount = afterMatch ? Number(afterMatch[1]) : 0;
    assert.equal(
      afterOutdatedCount,
      baseOutdatedCount,
      `Ignored/pinned harnesses must NOT increase outdated count (base=${baseOutdatedCount}, after=${afterOutdatedCount}):\n${res.stdout}`
    );
    assert.match(res.stdout, /igntool[\s\S]*ignored/, `Expected ignored note on igntool row:\n${res.stdout}`);
    assert.match(res.stdout, /pintool[\s\S]*pinned:1\.0\.0/, `Expected pinned note on pintool row:\n${res.stdout}`);
  } finally {
    rmTemp(tmp);
  }
});

// ── 7. #74: scanner off-PATH check preserves needs-repair & shim-only notes ─
test('#74: scanner off-PATH health resolution preserves needs-repair and shim-only healthNote', () => {
  assert.equal(
    typeof scannerMod.resolveHealthWithPath,
    'function',
    'Expected src/scanner.js to export resolveHealthWithPath'
  );

  const okOffPath = scannerMod.resolveHealthWithPath(
    { health: 'ok', healthNote: null },
    false,
    '/opt/tools/bin'
  );
  assert.equal(okOffPath.health, 'not-in-path');
  assert.equal(okOffPath.healthNote, 'Installed on disk, but /opt/tools/bin is missing from PATH');

  const repairOffPath = scannerMod.resolveHealthWithPath(
    { health: 'needs-repair', healthNote: 'Environment needs repair — run `hermes pm repair`' },
    false,
    '/opt/hermes/bin'
  );
  assert.equal(repairOffPath.health, 'needs-repair');
  assert.equal(repairOffPath.healthNote, 'Environment needs repair — run `hermes pm repair`');

  const shimOffPath = scannerMod.resolveHealthWithPath(
    { health: 'shim-only', healthNote: 'VS Code shim only — Copilot CLI is not installed yet' },
    false,
    '/opt/vscode/bin'
  );
  assert.equal(shimOffPath.health, 'shim-only');
  assert.equal(shimOffPath.healthNote, 'VS Code shim only — Copilot CLI is not installed yet');
});

// ── 8. #74: probeWindowsDesktopMeta falls back from pwsh to powershell.exe ──
test('#74: probeWindowsDesktopMeta falls back to powershell.exe when pwsh fails with ENOENT or non-zero empty stdout', async () => {
  assert.equal(
    typeof desktopMod.probeWindowsDesktopMeta,
    'function',
    'Expected src/desktop.js to export probeWindowsDesktopMeta'
  );

  const payload = JSON.stringify({
    appxOk: true,
    appx: [{ Name: 'Claude', Version: '1.2.3.0', Architecture: 'X64' }],
    exeVersions: { 'C:\\Apps\\claude.exe': '1.2.3' },
  });

  const expectedWinPs = path.resolve('mock-win-powershell.exe');
  const fakePwsh = path.resolve('mock-pwsh.exe');

  // Case A: pwsh ENOENT -> fallback to validated SystemRoot powershell.exe with UTF-8 encoding & env JSON
  const callsA = [];
  let sawUtf8Script = false;
  let sawEnvJson = false;
  const resA = await desktopMod.probeWindowsDesktopMeta(['Claude'], ['C:\\Apps\\claude.exe'], {
    resolveWindowsCommand: () => ({ path: fakePwsh, blockedCwdShadow: false, isBatch: false }),
    resolveWindowsPowerShellExe: () => expectedWinPs,
    execCapture: async (cmd, args, execOpts) => {
      callsA.push(cmd);
      if (Array.isArray(args) && args.some((a) => String(a).includes('[System.Text.Encoding]::UTF8'))) {
        sawUtf8Script = true;
      }
      if (execOpts?.env?.HM_PROBE_APPX_JSON === '["Claude"]' && execOpts?.env?.HM_PROBE_EXES_JSON === '["C:\\\\Apps\\\\claude.exe"]') {
        sawEnvJson = true;
      }
      if (cmd === fakePwsh) return { code: null, stdout: '', stderr: '', error: { code: 'ENOENT' } };
      return { code: 0, stdout: payload, stderr: '', error: null };
    },
  });
  assert.deepEqual(callsA, [fakePwsh, expectedWinPs]);
  assert.equal(sawUtf8Script, true);
  assert.equal(sawEnvJson, true);
  assert.equal(resA.appxOk, true);
  assert.equal(resA.appx.length, 1);
  assert.equal(resA.exeVersions['C:\\Apps\\claude.exe'], '1.2.3');

  // Case B: bare non-absolute 'pwsh' skips pwsh completely -> runs validated SystemRoot powershell.exe
  const callsB = [];
  const resB = await desktopMod.probeWindowsDesktopMeta(['Claude'], [], {
    resolveWindowsCommand: () => ({ path: 'pwsh', blockedCwdShadow: false, isBatch: false }),
    resolveWindowsPowerShellExe: () => expectedWinPs,
    execCapture: async (cmd) => {
      callsB.push(cmd);
      return { code: 0, stdout: payload, stderr: '', error: null };
    },
  });
  assert.deepEqual(callsB, [expectedWinPs]);
  assert.equal(resB.appxOk, true);

  // Case C: resolved pwsh returns appxOk: false -> falls back to Windows PowerShell for Appx while preserving exeVersions
  const callsC = [];
  const resC = await desktopMod.probeWindowsDesktopMeta(['Claude'], ['C:\\Apps\\claude.exe'], {
    resolveWindowsCommand: () => ({ path: fakePwsh, blockedCwdShadow: false, isBatch: false }),
    resolveWindowsPowerShellExe: () => expectedWinPs,
    execCapture: async (cmd) => {
      callsC.push(cmd);
      if (cmd === fakePwsh) {
        return { code: 0, stdout: JSON.stringify({ appxOk: false, appx: [], exeVersions: { 'C:\\Apps\\claude.exe': '1.2.3' } }), stderr: '', error: null };
      }
      return { code: 0, stdout: JSON.stringify({ appxOk: true, appx: [{ Name: 'Claude', Version: '1.2.3.0', Architecture: 'X64' }], exeVersions: {} }), stderr: '', error: null };
    },
  });
  assert.deepEqual(callsC, [fakePwsh, expectedWinPs]);
  assert.equal(resC.appxOk, true);
  assert.equal(resC.appx.length, 1);
  assert.equal(resC.exeVersions['C:\\Apps\\claude.exe'], '1.2.3');

  // Case D: resolved pwsh succeeds with appxOk: true -> powershell.exe NOT invoked
  const callsD = [];
  const resD = await desktopMod.probeWindowsDesktopMeta(['Claude'], [], {
    resolveWindowsCommand: () => ({ path: fakePwsh, blockedCwdShadow: false, isBatch: false }),
    resolveWindowsPowerShellExe: () => expectedWinPs,
    execCapture: async (cmd) => {
      callsD.push(cmd);
      return { code: 0, stdout: payload, stderr: '', error: null };
    },
  });
  assert.deepEqual(callsD, [fakePwsh]);
  assert.equal(resD.appxOk, true);

  // Case E: untrusted/missing SystemRoot fallback -> returns safe empty metadata without executing anything
  const callsE = [];
  const resE = await desktopMod.probeWindowsDesktopMeta(['Claude'], [], {
    resolveWindowsCommand: () => ({ path: 'pwsh', blockedCwdShadow: false, isBatch: false }),
    resolveWindowsPowerShellExe: () => null,
    systemRootFs: { realpathSync: () => null },
    execCapture: async (cmd) => {
      callsE.push(cmd);
      return { code: 0, stdout: payload, stderr: '', error: null };
    },
  });
  assert.deepEqual(callsE, []);
  assert.equal(resE.appxOk, false);
});

// ── 9. #74: parseDesktopExecLine handles quoted paths with spaces & %u/%U/%f/%F ─
test('#74: parseDesktopExecLine parses double/single-quoted paths with spaces and strips field codes', () => {
  assert.equal(
    typeof desktopMod.parseDesktopExecLine,
    'function',
    'Expected src/desktop.js to export parseDesktopExecLine'
  );

  const doubleQuoted = desktopMod.parseDesktopExecLine('"/opt/LM Studio/lm-studio" %U');
  assert.equal(doubleQuoted.execBin, '/opt/LM Studio/lm-studio');
  assert.equal(doubleQuoted.execHasArgs, false);

  const singleQuoted = desktopMod.parseDesktopExecLine("'/opt/Cherry Studio/cherry-studio' --no-sandbox %F");
  assert.equal(singleQuoted.execBin, '/opt/Cherry Studio/cherry-studio');
  assert.equal(singleQuoted.execHasArgs, true);

  const simple = desktopMod.parseDesktopExecLine('/usr/bin/cursor %u %f');
  assert.equal(simple.execBin, '/usr/bin/cursor');
  assert.equal(simple.execHasArgs, false);

  const launcherCode = desktopMod.parseDesktopExecLine('"/opt/My App/app" %k');
  assert.equal(launcherCode.execBin, '/opt/My App/app');
  assert.equal(launcherCode.execHasArgs, true);
  assert.deepEqual(launcherCode.args, ['%k']);

  const emptyArg = desktopMod.parseDesktopExecLine('/opt/tool ""');
  assert.equal(emptyArg.execBin, '/opt/tool');
  assert.equal(emptyArg.execHasArgs, true);
  assert.deepEqual(emptyArg.args, ['']);

  const empty = desktopMod.parseDesktopExecLine('   ');
  assert.equal(empty.execBin, null);
  assert.equal(empty.execHasArgs, false);
});

// ── 10. #74: Linux desktop arch returns unknown instead of hostArch for wrappers ─
test('#74: Linux desktop arch evaluation reports unknown (not native hostArch) when ELF arch is unavailable', () => {
  assert.equal(
    typeof desktopMod.evaluateLinuxDesktopArch,
    'function',
    'Expected src/desktop.js to export evaluateLinuxDesktopArch'
  );

  // Flatpak/Snap .desktop wrapper: no ELF binary -> unknown, not native hostArch, not emulated mismatch
  const desktopOnly = desktopMod.evaluateLinuxDesktopArch(
    '/var/lib/flatpak/exports/share/applications/dev.zed.Zed.desktop',
    'x64'
  );
  assert.equal(desktopOnly.status, 'unknown');
  assert.equal(desktopOnly.mismatch, false);
  assert.notEqual(desktopOnly.arch, 'x64');

  // Shell script wrapper where readElfArch returns null
  const shellWrapper = desktopMod.evaluateLinuxDesktopArch('/usr/bin/wrapper.sh', 'arm64', () => null);
  assert.equal(shellWrapper.status, 'unknown');
  assert.equal(shellWrapper.mismatch, false);
  assert.notEqual(shellWrapper.arch, 'arm64');

  // Native ELF binary still reports native
  const nativeElf = desktopMod.evaluateLinuxDesktopArch('/usr/bin/real-app', 'arm64', () => 'arm64');
  assert.equal(nativeElf.status, 'native');
  assert.equal(nativeElf.arch, 'arm64');
  assert.equal(nativeElf.mismatch, false);

  // Cross-arch ELF binary on Linux arm64 reports emulated when binfmt_misc / x64 emulation is enabled
  const emulatedElf = desktopMod.evaluateLinuxDesktopArch('/usr/bin/x64-app', 'arm64', () => 'x64', {
    linuxX64EmulationSupported: true,
  });
  assert.equal(emulatedElf.status, 'emulated');
  assert.equal(emulatedElf.arch, 'x64');
  assert.equal(emulatedElf.mismatch, true);

  // Cross-arch ELF binary on Linux arm64 reports incompatible when x64 emulation is unavailable
  const incompatibleElf = desktopMod.evaluateLinuxDesktopArch('/usr/bin/x64-app', 'arm64', () => 'x64', {
    linuxX64EmulationSupported: false,
  });
  assert.equal(incompatibleElf.status, 'incompatible');
  assert.equal(incompatibleElf.arch, 'x64');
  assert.equal(incompatibleElf.mismatch, true);
});

// ── 11. #75: fetchReleaseNotes returns sanitized data on cache miss ─────────
test('#75: fetchReleaseNotes returns sanitized release notes on cache miss matching cache hit', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-bug-notes-'));
  try {
    const harness = {
      id: 'fake-cli',
      name: 'Fake CLI',
      githubRepo: 'example/fake-cli',
      homepage: 'https://example.com',
      latestSource: { type: 'github', repo: 'example/fake-cli' },
    };

    let fetches = 0;
    const fakeFetchJson = async () => {
      fetches++;
      return {
        tag_name: 'v2.0.0\x1b[31m\r\n',
        published_at: '2026-01-15T12:00:00Z',
        html_url: 'javascript:alert(1)',
        body: 'Release\x1b[32m notes\x07\nSecond line',
      };
    };

    const miss = await fetchReleaseNotes(harness, {
      force: true,
      cacheDir: tmp,
      fetchJson: fakeFetchJson,
    });
    assert.equal(fetches, 1);
    assert.ok(!miss.body.includes('\x1b'), 'Cache miss body must strip ANSI escape sequences');
    assert.ok(!miss.body.includes('\x07'), 'Cache miss body must strip control characters');
    assert.ok(!miss.version.includes('\x1b'), 'Cache miss version must strip ANSI escape sequences');
    assert.equal(miss.url, null, 'Cache miss must reject non-http(s) URLs');

    const hit = await fetchReleaseNotes(harness, {
      force: false,
      cacheDir: tmp,
      fetchJson: fakeFetchJson,
    });
    assert.equal(fetches, 1, 'Second call should hit cache');
    assert.deepEqual(miss, hit, 'Cache miss and cache hit must return identical sanitized data');
  } finally {
    rmTemp(tmp);
  }
});

// ── 12. #75: CLI copy fixes (Installed tab + getPlatformLabel()) ────────────
test('#75: CLI modules use Installed tab copy and getPlatformLabel() instead of hardcoded Windows string', () => {
  const cliDir = path.join(REPO_ROOT, 'src', 'cli');
  const cliSources = [
    fs.readFileSync(BIN_PATH, 'utf8'),
    ...fs.readdirSync(cliDir)
      .filter((f) => f.endsWith('.js'))
      .map((f) => fs.readFileSync(path.join(cliDir, f), 'utf8')),
  ].join('\n');
  assert.ok(!cliSources.includes('[a] in Desktop tab'), 'Stale "[a] in Desktop tab" text must be replaced');
  assert.ok(cliSources.includes('[a] in Installed tab'), 'Expected "[a] in Installed tab" text');
  assert.ok(
    !cliSources.includes('is not installed on Windows.'),
    'Hardcoded "is not installed on Windows." must be replaced with getPlatformLabel()'
  );

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-bug-copy-'));
  try {
    const { env } = createIsolatedEnv(tmp);
    const expectedPlatform = getPlatformLabel();

    const repairRes = runCli(['repair', 'nonexistent-harness-xyz', '--no-color'], env);
    assert.equal(repairRes.status, 1);
    assert.ok(
      repairRes.stderr.includes(`is not installed on ${expectedPlatform}.`),
      `Expected platform label in repair error:\n${repairRes.stderr}`
    );

    const updateRes = runCli(['update', 'nonexistent-harness-xyz', '--no-color'], env);
    assert.equal(updateRes.status, 1);
    assert.ok(
      updateRes.stderr.includes(`is not installed on ${expectedPlatform}.`),
      `Expected platform label in update error:\n${updateRes.stderr}`
    );
  } finally {
    rmTemp(tmp);
  }
});

// ── 13. #75: --json honored on hm repair <target> --json and mutating hm config ─
test('#75: hm repair <unknown> --json outputs structured JSON without touching host installations', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-bug-repair-json-'));
  try {
    const { env } = createIsolatedEnv(tmp);
    const res = runCli(['repair', 'nonexistent-harness-xyz', '--json'], env);
    assert.equal(res.status, 1);
    const parsed = JSON.parse(res.stdout);
    assert.equal(parsed.ok, false);
    assert.match(String(parsed.error || ''), /not installed/i);
  } finally {
    rmTemp(tmp);
  }
});

test('#75: mutating hm config <key> <val> --json subactions output valid JSON with ok field', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-bug-cfg-json-'));
  try {
    const { env } = createIsolatedEnv(tmp);

    const cases = [
      { args: ['config', 'desktop', 'on', '--json'], check: (j) => j.ok === true && j.value === true },
      { args: ['config', 'view', 'full', '--json'], check: (j) => j.ok === true && j.value === 'full' },
      { args: ['config', 'density', 'compact', '--json'], check: (j) => j.ok === true && j.value === 'compact' },
      { args: ['config', 'theme', 'nord', '--json'], check: (j) => j.ok === true && j.value === 'nord' },
      { args: ['config', 'icons', 'ascii', '--json'], check: (j) => j.ok === true && j.value === 'ascii' },
      { args: ['config', 'reduced-motion', 'on', '--json'], check: (j) => j.ok === true && j.value === true },
      { args: ['config', 'whats-new', 'off', '--json'], check: (j) => j.ok === true && j.value === false },
      { args: ['config', 'mouse', 'off', '--json'], check: (j) => j.ok === true && j.value === false },
      { args: ['config', 'keep-backup', 'off', '--json'], check: (j) => j.ok === true && j.value === false },
      { args: ['config', 'discover-limit', '15', '--json'], check: (j) => j.ok === true && j.value === 15 },
      { args: ['config', 'pin', 'claude', '1.2.3', '--json'], check: (j) => j.ok === true && j.value === '1.2.3' },
      { args: ['config', 'pin', 'claude', 'off', '--json'], check: (j) => j.ok === true && j.value === null },
      { args: ['config', 'ignore', 'copilot', 'on', '--json'], check: (j) => j.ok === true && j.ignored === true },
      { args: ['config', 'ignore', 'copilot', 'off', '--json'], check: (j) => j.ok === true && j.ignored === false },
      { args: ['config', 'registry', 'default', '--json'], check: (j) => j.ok === true && j.value === null },
    ];

    for (const tc of cases) {
      const res = runCli(tc.args, env);
      assert.equal(res.status, 0, `Command ${tc.args.join(' ')} failed: ${res.stderr}`);
      let parsed;
      try {
        parsed = JSON.parse(res.stdout);
      } catch (err) {
        assert.fail(`Command ${tc.args.join(' ')} did not output valid JSON:\nstdout=${res.stdout}\nerr=${err.message}`);
      }
      assert.ok(tc.check(parsed), `Unexpected JSON for ${tc.args.join(' ')}: ${JSON.stringify(parsed)}`);
    }

    // Never leak full config or unrelated registryUrl secrets in mutation responses
    const regSet = runCli(['config', 'registry', 'https://u:s@example.com/reg.json?tok=xyz', '--json'], env);
    assert.equal(regSet.status, 0, regSet.stderr);
    const regParsed = JSON.parse(regSet.stdout);
    assert.equal(regParsed.ok, true);
    assert.equal(Object.hasOwn(regParsed, 'config'), false);
    assert.ok(!regSet.stdout.includes('u:s') && !regSet.stdout.includes('tok=xyz'), 'Registry URL credentials/query must be redacted in JSON output');

    const themeAfterReg = runCli(['config', 'theme', 'nord', '--json'], env);
    assert.equal(themeAfterReg.status, 0, themeAfterReg.stderr);
    const themeParsed = JSON.parse(themeAfterReg.stdout);
    assert.equal(Object.hasOwn(themeParsed, 'config'), false);
    assert.deepEqual(Object.keys(themeParsed).sort(), ['key', 'ok', 'path', 'theme', 'value']);
    assert.ok(
      !themeAfterReg.stdout.includes('u:s') && !themeAfterReg.stdout.includes('tok=xyz'),
      'Seeded registry credentials must not leak into unrelated mutation output'
    );

    // Error case with --json returns { ok: false, error } and non-zero exit code
    const badTheme = runCli(['config', 'theme', 'does-not-exist-xyz', '--json'], env);
    assert.equal(badTheme.status, 1);
    const badParsed = JSON.parse(badTheme.stdout);
    assert.equal(badParsed.ok, false);
    assert.equal(typeof badParsed.error, 'string');
  } finally {
    rmTemp(tmp);
  }
});
