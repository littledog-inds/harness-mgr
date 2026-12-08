import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { checkEcosystemHealth } from '../src/doctor.js';
import { scanEcosystem } from '../src/ecosystem.js';
import { attachDiskFootprints } from '../src/sessions.js';
import { computeLineDiff, renderUnifiedDiff, renderSideBySideDiff } from '../src/diff.js';
import { probeWindowsDesktopMeta } from '../src/desktop.js';
import {
  resolveXdgDataFontsDir,
  getInstalledFontSearchDirs,
  detectNerdFont,
  resolveIconMode,
} from '../src/fonts.js';
import { stripAnsi } from '../src/ansi.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');

function writeFileEnsure(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, 'utf8');
}

function createMockChild(pid = 77701) {
  const child = new EventEmitter();
  child.pid = pid;
  child.exitCode = null;
  child.signalCode = null;
  child.stdout = new EventEmitter();
  child.stdout.destroy = () => {};
  child.stderr = new EventEmitter();
  child.stderr.destroy = () => {};
  child.killCalls = [];
  child.kill = (sig) => {
    child.killCalls.push(sig);
    return true;
  };
  return child;
}

// ── 1. #166 (doctor.js): duplicate hooks emit ONE warning per duplicate group ──

test('#166 doctor: identical hook across two settings files emits one hook-duplicate warning listing all locations', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-261-hook-dup-'));
  const homeDir = path.join(root, 'home');
  const cwd = path.join(root, 'repo');
  try {
    const globalSettings = path.join(homeDir, '.claude', 'settings.json');
    const workspaceSettings = path.join(cwd, '.claude', 'settings.json');
    const settingsPayload = JSON.stringify({
      hooks: {
        Stop: [{ hooks: [{ type: 'command', command: 'echo done' }] }],
      },
    });
    writeFileEnsure(globalSettings, settingsPayload);
    writeFileEnsure(workspaceSettings, settingsPayload);

    const eco = scanEcosystem({ homeDir, cwd });
    const stopHooks = eco.hooks.filter((h) => h.harness === 'claude' && h.event === 'Stop');
    assert.equal(stopHooks.length, 2, 'Scanner should record both Global and Workspace hook entries');
    assert.ok(stopHooks.every((h) => h.duplicateStatus === 'identical'));

    const health = checkEcosystemHealth(eco);
    const dupItems = health.items.filter((it) => it.kind === 'hook-duplicate');
    assert.equal(dupItems.length, 1, `Expected 1 hook-duplicate warning per group, got ${dupItems.length}`);
    assert.ok(dupItems[0].detail.includes('2 locations'), dupItems[0].detail);
    assert.ok(dupItems[0].detail.includes(globalSettings), dupItems[0].detail);
    assert.ok(dupItems[0].detail.includes(workspaceSettings), dupItems[0].detail);
    assert.deepEqual(dupItems[0].paths, [globalSettings, workspaceSettings]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('#166 doctor: separate duplicate hook groups emit one warning each and merge 3-location groups regardless of path order', () => {
  const p1 = '/home/u/.claude/settings.json';
  const p2 = '/repo/.claude/settings.json';
  const p3 = '/repo/.claude/settings.local.json';

  const health = checkEcosystemHealth({
    mcps: [],
    lsps: [],
    skills: [],
    hooks: [
      {
        id: 'hook:claude:Global:Stop:1',
        kind: 'hook',
        harness: 'claude',
        name: 'Stop',
        event: 'Stop',
        command: 'echo alpha',
        path: p1,
        paths: [p1, p2, p3],
        copyHashes: [
          { path: p1, hash: 'hash-alpha' },
          { path: p2, hash: 'hash-alpha' },
          { path: p3, hash: 'hash-alpha' },
        ],
        duplicateStatus: 'identical',
        enabled: true,
        broken: false,
      },
      {
        id: 'hook:claude:Workspace:Stop:1',
        kind: 'hook',
        harness: 'claude',
        name: 'Stop',
        event: 'Stop',
        command: 'echo alpha',
        path: p2,
        paths: [p3, p1, p2],
        copyHashes: [
          { path: p3, hash: 'hash-alpha' },
          { path: p1, hash: 'hash-alpha' },
          { path: p2, hash: 'hash-alpha' },
        ],
        duplicateStatus: 'identical',
        enabled: true,
        broken: false,
      },
      {
        id: 'hook:claude:Local:Stop:1',
        kind: 'hook',
        harness: 'claude',
        name: 'Stop',
        event: 'Stop',
        command: 'echo alpha',
        path: p3,
        paths: [p2, p3, p1],
        copyHashes: [
          { path: p2, hash: 'hash-alpha' },
          { path: p3, hash: 'hash-alpha' },
          { path: p1, hash: 'hash-alpha' },
        ],
        duplicateStatus: 'identical',
        enabled: true,
        broken: false,
      },
      {
        id: 'hook:claude:Global:Stop:2',
        kind: 'hook',
        harness: 'claude',
        name: 'Stop',
        event: 'Stop',
        command: 'echo beta',
        path: p1,
        paths: [p1, p2],
        copyHashes: [
          { path: p1, hash: 'hash-beta' },
          { path: p2, hash: 'hash-beta' },
        ],
        duplicateStatus: 'identical',
        enabled: true,
        broken: false,
      },
      {
        id: 'hook:claude:Workspace:Stop:2',
        kind: 'hook',
        harness: 'claude',
        name: 'Stop',
        event: 'Stop',
        command: 'echo beta',
        path: p2,
        paths: [p1, p2],
        copyHashes: [
          { path: p1, hash: 'hash-beta' },
          { path: p2, hash: 'hash-beta' },
        ],
        duplicateStatus: 'identical',
        enabled: true,
        broken: false,
      },
    ],
  });

  const dupItems = health.items.filter((it) => it.kind === 'hook-duplicate');
  assert.equal(dupItems.length, 2, 'Two distinct duplicate hook groups must emit exactly 2 warnings');
  assert.notEqual(dupItems[0].key, dupItems[1].key);
  assert.ok(dupItems[0].detail.includes('3 locations'));
  assert.ok(dupItems[0].detail.includes(p1) && dupItems[0].detail.includes(p2) && dupItems[0].detail.includes(p3));
  assert.ok(dupItems[1].detail.includes('2 locations'));
  assert.ok(dupItems[1].detail.includes(p1) && dupItems[1].detail.includes(p2));
});

// ── 2. #166 (sessions.js): excluded subfolders excluded at exact depth & only from containing parent ──

test('#166 sessions: Gemini dataBytes does not over-subtract deeper files under ~/.gemini/antigravity-cli', () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-261-gemini-size-'));
  try {
    const geminiDir = path.join(tmpHome, '.gemini');
    const agyDir = path.join(geminiDir, 'antigravity-cli');
    // 1,000 bytes of actual Gemini data
    writeFileEnsure(path.join(geminiDir, 'settings.json'), 'g'.repeat(1000));
    // Shallow file inside antigravity-cli (depth 2 from ~/.gemini)
    writeFileEnsure(path.join(agyDir, 'shallow.bin'), 's'.repeat(400));
    // Deep file inside antigravity-cli: depth 5 from ~/.gemini (outside depth-4 walk of ~/.gemini),
    // but depth 4 from antigravity-cli (previously counted during separate subtraction!)
    writeFileEnsure(path.join(agyDir, 'a', 'b', 'c', 'deep.bin'), 'd'.repeat(5000));

    const sessionsUrl = pathToFileURL(path.join(REPO_ROOT, 'src', 'sessions.js')).href;
    const probeScript = `
      import { attachDiskFootprints } from ${JSON.stringify(sessionsUrl)};
      const harnesses = [{ id: 'gemini' }, { id: 'agy' }];
      attachDiskFootprints(harnesses);
      process.stdout.write(JSON.stringify(harnesses));
    `;
    const env = { ...process.env, HOME: tmpHome, USERPROFILE: tmpHome };
    const run = spawnSync(process.execPath, ['--input-type=module', '-e', probeScript], {
      cwd: REPO_ROOT,
      env,
      encoding: 'utf8',
      timeout: 15000,
      shell: false,
      windowsHide: true,
    });
    assert.equal(run.status, 0, run.stderr);
    const result = JSON.parse(run.stdout);
    const gemini = result.find((h) => h.id === 'gemini');
    const agy = result.find((h) => h.id === 'agy');

    assert.equal(gemini.dataBytes, 1000, 'Gemini dataBytes must equal 1000 (not 0 from depth-5 over-subtraction)');
    assert.equal(agy.dataBytes, 5400, 'Antigravity dataBytes must count both shallow and depth-4 files');
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('#166 sessions: excluded subfolder is only excluded from a parent dataDir that actually contains it', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-261-multi-datadir-'));
  try {
    const dirA = path.join(root, 'data-a');
    const dirB = path.join(root, 'data-b');
    const excludedInA = path.join(dirA, 'nested-excluded');

    writeFileEnsure(path.join(dirA, 'keep-a.txt'), 'a'.repeat(1000));
    writeFileEnsure(path.join(excludedInA, 'shallow.bin'), 'x'.repeat(300));
    writeFileEnsure(path.join(excludedInA, 'l1', 'l2', 'l3', 'deep.bin'), 'y'.repeat(4000));
    writeFileEnsure(path.join(dirB, 'keep-b.txt'), 'b'.repeat(750));

    const harnesses = [{ id: 'custom' }];
    attachDiskFootprints(harnesses, {
      dataDirMap: {
        custom: {
          dataDirs: [dirA, dirB],
          excludeDataSubdirs: [excludedInA],
          cacheDirs: [],
        },
      },
    });

    assert.equal(
      harnesses[0].dataBytes,
      1750,
      'dirA (1000) + dirB (750) must be 1750 without subtracting dirA/nested-excluded from dirB'
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// ── 3. #166 (diff.js): missing-newline markers when neither file ends in newline ──

test('#166 diff: emits no-newline marker for both sides when neither ends in newline and one continues (a vs a\\nb and reverse)', () => {
  // Shorter left (`a`) vs longer right (`a\nb`)
  const diffLR = computeLineDiff('a', 'a\nb');
  assert.equal(diffLR.identical, false);
  assert.equal(diffLR.eofNewlineDiff, true);
  assert.equal(diffLR.leftNoNewlineAtEof, true);
  assert.equal(diffLR.rightNoNewlineAtEof, true);

  const delLeftA = diffLR.ops.find((op) => op.type === 'delete' && op.text === 'a');
  const insRightA = diffLR.ops.find((op) => op.type === 'insert' && op.text === 'a');
  const insRightB = diffLR.ops.find((op) => op.type === 'insert' && op.text === 'b');
  assert.equal(delLeftA?.noNewlineAtEof, true, 'Left unterminated line "a" must carry noNewlineAtEof');
  assert.equal(Boolean(insRightA?.noNewlineAtEof), false, 'Right line "a" followed by newline must not carry noNewlineAtEof');
  assert.equal(insRightB?.noNewlineAtEof, true, 'Right unterminated line "b" must carry noNewlineAtEof');

  const uniLR = stripAnsi(renderUnifiedDiff(diffLR, { changesOnly: true }).join('\n'));
  assert.ok(
    uniLR.includes('-a\n\\ No newline at end of file\n+a\n+b\n\\ No newline at end of file'),
    `Expected both sides to emit no-newline markers in unified diff:\n${uniLR}`
  );

  const sbsLR = stripAnsi(renderSideBySideDiff(diffLR, { width: 110, changesOnly: true }).join('\n'));
  const eofMarkerLines = sbsLR.split('\n').filter((line) => line.includes('No newline at end of file'));
  assert.equal(eofMarkerLines.length, 2, `Expected separate left and right EOF markers in side-by-side diff:\n${sbsLR}`);

  // Reverse: longer left (`a\nb`) vs shorter right (`a`)
  const diffRL = computeLineDiff('a\nb', 'a');
  assert.equal(diffRL.identical, false);
  assert.equal(diffRL.eofNewlineDiff, true);
  const delLeftB = diffRL.ops.find((op) => op.type === 'delete' && op.text === 'b');
  const insRightARev = diffRL.ops.find((op) => op.type === 'insert' && op.text === 'a');
  assert.equal(delLeftB?.noNewlineAtEof, true, 'Left unterminated line "b" must carry noNewlineAtEof');
  assert.equal(insRightARev?.noNewlineAtEof, true, 'Right unterminated line "a" must carry noNewlineAtEof');

  const uniRL = stripAnsi(renderUnifiedDiff(diffRL, { changesOnly: true }).join('\n'));
  assert.ok(
    uniRL.includes('-a\n-b\n\\ No newline at end of file\n+a\n\\ No newline at end of file'),
    `Expected standard delete-then-insert unified diff with markers on both sides:\n${uniRL}`
  );

  // Identical unterminated files (`a` vs `a`) stay identical with no false diff
  const diffSame = computeLineDiff('a', 'a');
  assert.equal(diffSame.identical, true);
  assert.equal(diffSame.eofNewlineDiff, false);
  assert.equal(diffSame.hunks.length, 0);
});

// ── 4. #167 (desktop.js): shared timeout budget across pwsh and Windows PowerShell fallback ──

test('#167 desktop: probeWindowsDesktopMeta skips Windows PowerShell fallback when pwsh times out (mocked hanging process)', async () => {
  const fakePwsh = path.resolve('mock-pwsh-timeout.exe');
  const fakeWinPs = path.resolve('mock-winps-timeout.exe');
  const spawnedCmds = [];
  const pwshChild = createMockChild(88801);

  const startedAt = Date.now();
  const meta = await probeWindowsDesktopMeta(['Claude'], ['C:\\Apps\\claude.exe'], {
    timeoutMs: 80,
    platform: 'win32',
    resolveWindowsCommand: () => ({ path: fakePwsh, blockedCwdShadow: false, isBatch: false }),
    resolveWindowsPowerShellExe: () => fakeWinPs,
    spawn: (cmd) => {
      spawnedCmds.push(cmd);
      return pwshChild;
    },
  });
  const elapsedMs = Date.now() - startedAt;

  assert.deepEqual(spawnedCmds, [fakePwsh], 'Must NOT spawn Windows PowerShell fallback after pwsh times out');
  assert.equal(pwshChild.killCalls.length, 1, 'Timed-out pwsh child must be terminated');
  assert.equal(meta.appxOk, false);
  assert.deepEqual(meta.appx, []);
  assert.deepEqual(meta.exeVersions, {});
  assert.ok(elapsedMs < 1000, `Expected single-budget timeout without second wait, took ${elapsedMs}ms`);
});

test('#167 desktop: probeWindowsDesktopMeta shares one remaining time budget with fallback and still falls back on quick failure or missing pwsh', async () => {
  const fakePwsh = path.resolve('mock-pwsh-budget.exe');
  const fakeWinPs = path.resolve('mock-winps-budget.exe');

  // Case A: pwsh uses 2500ms of a 6000ms budget and returns appxOk:false -> fallback gets remaining 3500ms
  let clock = 10000;
  const recordedTimeouts = [];
  const resShared = await probeWindowsDesktopMeta(['Claude'], ['C:\\Apps\\claude.exe'], {
    timeoutMs: 6000,
    now: () => clock,
    resolveWindowsCommand: () => ({ path: fakePwsh, blockedCwdShadow: false, isBatch: false }),
    resolveWindowsPowerShellExe: () => fakeWinPs,
    execCapture: async (cmd, _args, execOpts) => {
      recordedTimeouts.push({ cmd, timeoutMs: execOpts.timeoutMs });
      if (cmd === fakePwsh) {
        clock += 2500;
        return {
          code: 0,
          stdout: JSON.stringify({ appxOk: false, appx: [], exeVersions: { 'C:\\Apps\\claude.exe': '2.0.0' } }),
          stderr: '',
          timedOut: false,
        };
      }
      clock += 400;
      return {
        code: 0,
        stdout: JSON.stringify({
          appxOk: true,
          appx: [{ Name: 'Claude', Version: '2.0.0.0', Architecture: 'X64' }],
          exeVersions: {},
        }),
        stderr: '',
        timedOut: false,
      };
    },
  });
  assert.deepEqual(recordedTimeouts, [
    { cmd: fakePwsh, timeoutMs: 6000 },
    { cmd: fakeWinPs, timeoutMs: 3500 },
  ]);
  assert.equal(resShared.appxOk, true);
  assert.equal(resShared.appx.length, 1);
  assert.equal(resShared.exeVersions['C:\\Apps\\claude.exe'], '2.0.0');

  // Case B: pwsh consumes the entire budget before failing -> fallback is skipped
  let clockExhausted = 20000;
  const callsExhausted = [];
  const resExhausted = await probeWindowsDesktopMeta(['Claude'], [], {
    timeoutMs: 6000,
    now: () => clockExhausted,
    resolveWindowsCommand: () => ({ path: fakePwsh, blockedCwdShadow: false, isBatch: false }),
    resolveWindowsPowerShellExe: () => fakeWinPs,
    execCapture: async (cmd) => {
      callsExhausted.push(cmd);
      clockExhausted += 6000;
      return { code: 1, stdout: '', stderr: 'slow failure', timedOut: false };
    },
  });
  assert.deepEqual(callsExhausted, [fakePwsh], 'Fallback must be skipped when budget is exhausted');
  assert.equal(resExhausted.appxOk, false);

  // Case C: pwsh is missing -> fallback runs with full 6000ms budget
  const callsMissing = [];
  const resMissing = await probeWindowsDesktopMeta(['Claude'], [], {
    timeoutMs: 6000,
    now: () => 30000,
    resolveWindowsCommand: () => null,
    resolveWindowsPowerShellExe: () => fakeWinPs,
    execCapture: async (cmd, _args, execOpts) => {
      callsMissing.push({ cmd, timeoutMs: execOpts.timeoutMs });
      return {
        code: 0,
        stdout: JSON.stringify({
          appxOk: true,
          appx: [{ Name: 'Claude', Version: '2.1.0.0', Architecture: 'X64' }],
          exeVersions: {},
        }),
        stderr: '',
        timedOut: false,
      };
    },
  });
  assert.deepEqual(callsMissing, [{ cmd: fakeWinPs, timeoutMs: 6000 }]);
  assert.equal(resMissing.appxOk, true);

  // Case D: pwsh fails quickly -> fallback still runs with remaining budget
  let clockQuick = 40000;
  const callsQuick = [];
  const resQuick = await probeWindowsDesktopMeta(['Claude'], [], {
    timeoutMs: 6000,
    now: () => clockQuick,
    resolveWindowsCommand: () => ({ path: fakePwsh, blockedCwdShadow: false, isBatch: false }),
    resolveWindowsPowerShellExe: () => fakeWinPs,
    execCapture: async (cmd, _args, execOpts) => {
      callsQuick.push({ cmd, timeoutMs: execOpts.timeoutMs });
      if (cmd === fakePwsh) {
        clockQuick += 50;
        return { code: -1, stdout: '', stderr: 'ENOENT', timedOut: false, error: 'ENOENT' };
      }
      return {
        code: 0,
        stdout: JSON.stringify({
          appxOk: true,
          appx: [{ Name: 'Claude', Version: '2.2.0.0', Architecture: 'X64' }],
          exeVersions: {},
        }),
        stderr: '',
        timedOut: false,
      };
    },
  });
  assert.deepEqual(callsQuick, [
    { cmd: fakePwsh, timeoutMs: 6000 },
    { cmd: fakeWinPs, timeoutMs: 5950 },
  ]);
  assert.equal(resQuick.appxOk, true);
});

// ── 5. #174 (fonts.js): detect Nerd Fonts installed under custom XDG_DATA_HOME ──

test('#174 fonts: resolveXdgDataFontsDir and getInstalledFontSearchDirs include valid XDG_DATA_HOME and ignore relative/invalid values', () => {
  assert.equal(resolveXdgDataFontsDir({ XDG_DATA_HOME: '/custom/xdg-data' }), '/custom/xdg-data/fonts');
  assert.equal(resolveXdgDataFontsDir({ XDG_DATA_HOME: '/custom/xdg-data/' }), '/custom/xdg-data/fonts');
  assert.equal(resolveXdgDataFontsDir({ XDG_DATA_HOME: '/custom/sub/../xdg-data' }), '/custom/xdg-data/fonts');

  // Relative and invalid values must be ignored
  for (const bad of [
    undefined,
    '',
    'relative/data',
    './local-data',
    '../parent-data',
    '~/.local/share',
    ' /leading/space',
    'C:\\Users\\demo\\AppData\\Local',
    '/',
    '///',
    '/a/..',
    '/tmp/bad\npath',
    '/tmp/bad\rpath',
    '/tmp/bad\0path',
    '/tmp/bad\tpath',
    '/tmp/bad\x7fpath',
  ]) {
    assert.equal(
      resolveXdgDataFontsDir({ XDG_DATA_HOME: bad }),
      null,
      `Expected invalid XDG_DATA_HOME ${JSON.stringify(bad)} to be ignored`
    );
  }

  const linuxDirsCustom = getInstalledFontSearchDirs({
    platform: 'linux',
    homeDir: '/home/tester',
    env: { XDG_DATA_HOME: '/opt/xdg-data' },
  });
  assert.equal(linuxDirsCustom[0], '/opt/xdg-data/fonts');
  assert.ok(linuxDirsCustom.includes('/home/tester/.local/share/fonts'));
  assert.ok(linuxDirsCustom.includes('/home/tester/.fonts'));
  assert.ok(linuxDirsCustom.includes('/usr/local/share/fonts'));
  assert.ok(linuxDirsCustom.includes('/usr/share/fonts'));

  // Deduplicated when XDG_DATA_HOME equals default ~/.local/share
  const linuxDirsDefault = getInstalledFontSearchDirs({
    platform: 'linux',
    homeDir: '/home/tester',
    env: { XDG_DATA_HOME: '/home/tester/.local/share' },
  });
  assert.equal(
    linuxDirsDefault.filter((d) => d === '/home/tester/.local/share/fonts').length,
    1,
    'Default ~/.local/share/fonts must not be duplicated'
  );

  // Relative XDG_DATA_HOME is excluded from search dirs
  const linuxDirsRel = getInstalledFontSearchDirs({
    platform: 'linux',
    homeDir: '/home/tester',
    env: { XDG_DATA_HOME: 'relative/xdg' },
  });
  assert.ok(!linuxDirsRel.some((d) => d.includes('relative/xdg')));
  assert.equal(linuxDirsRel[0], '/home/tester/.local/share/fonts');
});

test('#174 fonts: detectNerdFont and resolveIconMode find Nerd Fonts installed under custom XDG_DATA_HOME and ignore relative XDG_DATA_HOME', () => {
  const realTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-261-xdg-fonts-'));
  try {
    // Mirror scripts/install.sh layout: $XDG_DATA_HOME/fonts/JetBrainsMonoNerdFont/*.ttf
    const realFontFile = path.join(realTmp, 'fonts', 'JetBrainsMonoNerdFont', 'JetBrainsMonoNerdFont-Regular.ttf');
    writeFileEnsure(realFontFile, 'fake-ttf');

    // Map POSIX virtual prefix `/virtual-xdg` to our real temp directory so walkFontDir reads real fs entries on all OSes
    const virtualXdg = '/virtual-xdg';
    const mapPosixToReal = (posixPath) => {
      if (posixPath === virtualXdg) return realTmp;
      if (posixPath.startsWith(`${virtualXdg}/`)) {
        return path.join(realTmp, ...posixPath.slice(virtualXdg.length + 1).split('/'));
      }
      return null;
    };
    const scopedFs = {
      existsSync: (p) => {
        const mapped = mapPosixToReal(p);
        return mapped ? fs.existsSync(mapped) : false;
      },
      readdirSync: (p, opts) => {
        const mapped = mapPosixToReal(p);
        if (!mapped) throw new Error('ENOENT');
        return fs.readdirSync(mapped, opts);
      },
    };

    const detected = detectNerdFont(true, {
      platform: 'linux',
      homeDir: '/home/tester',
      env: { XDG_DATA_HOME: virtualXdg },
      fs: scopedFs,
    });
    assert.equal(detected.detected, true, 'Must detect Nerd Font installed under custom XDG_DATA_HOME/fonts');
    assert.ok(detected.installedFonts.includes('JetBrainsMonoNerdFont'), JSON.stringify(detected.installedFonts));

    const iconRes = resolveIconMode('auto', null, {
      isTTY: true,
      platform: 'linux',
      homeDir: '/home/tester',
      env: { XDG_DATA_HOME: virtualXdg },
      fs: scopedFs,
    });
    assert.equal(iconRes.mode, 'nerd', 'resolveIconMode(auto) must select nerd when font exists in custom XDG_DATA_HOME');

    // Relative XDG_DATA_HOME must be ignored even if a relative folder were mapped
    const relativeFs = {
      existsSync: (p) => p.includes('relative-xdg') || scopedFs.existsSync(p),
      readdirSync: (p, opts) => {
        if (p === 'relative-xdg/fonts') return fs.readdirSync(path.join(realTmp, 'fonts'), opts);
        if (p === 'relative-xdg/fonts/JetBrainsMonoNerdFont') {
          return fs.readdirSync(path.join(realTmp, 'fonts', 'JetBrainsMonoNerdFont'), opts);
        }
        throw new Error('ENOENT');
      },
    };
    const ignoredRel = detectNerdFont(true, {
      platform: 'linux',
      homeDir: '/home/tester',
      env: { XDG_DATA_HOME: 'relative-xdg' },
      fs: relativeFs,
    });
    assert.equal(ignoredRel.detected, false, 'Relative XDG_DATA_HOME must be ignored');
    assert.deepEqual(ignoredRel.installedFonts, []);

    const iconRel = resolveIconMode('auto', null, {
      isTTY: true,
      platform: 'linux',
      homeDir: '/home/tester',
      env: { XDG_DATA_HOME: 'relative-xdg' },
      fs: relativeFs,
    });
    assert.equal(iconRel.mode, 'unicode');
  } finally {
    fs.rmSync(realTmp, { recursive: true, force: true });
  }
});
