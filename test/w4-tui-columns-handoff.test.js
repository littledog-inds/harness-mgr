import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { spawn, spawnSync } from 'node:child_process';

import { setIconMode, setTheme, stripAnsi, visibleLength } from '../src/ansi.js';
import { DEFAULT_CONFIG, resolveEffectiveUi } from '../src/config.js';
import { renderFrame, runTui } from '../src/tui.js';
import {
  buildWindowsCommandLine,
  capturePosixTermios,
  quoteWindowsArg,
  reapPosixProcessGroup,
  resolveTrustedPosixPython3,
  resolveTrustedPosixSystemBin,
  restorePosixTermios,
  startInteractiveHandoff,
} from '../src/tui/handoff.js';
import { IS_WIN } from '../src/platform.js';

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  if (process.platform === 'linux') {
    try {
      const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
      const rparen = stat.lastIndexOf(')');
      if (rparen !== -1) {
        const state = stat.slice(rparen + 2).trim()[0];
        if (state === 'Z' || state === 'X') return false;
      }
    } catch (err) {
      if (err?.code === 'ENOENT') return false;
    }
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

async function waitUntil(predicate, timeoutMs = 5000, intervalMs = 40) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return true;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  return Boolean(await predicate());
}

function buildLongVersionState(viewMode = 'full', overrides = {}) {
  const cfg = { ...DEFAULT_CONFIG, viewMode };
  const effectiveUi = resolveEffectiveUi(cfg);
  return {
    appVersion: '2.5.0',
    config: cfg,
    effectiveUi,
    tab: 0,
    selected: [0, 0, 0, 0],
    selectedKey: [null, null, null, null],
    loading: false,
    busy: false,
    spinIdx: 0,
    statusMessage: '',
    notice: null,
    noticeHistory: [],
    toast: null,
    batchSelected: new Set(),
    harnesses: [
      {
        id: 'codex',
        name: 'OpenAI Codex CLI',
        vendor: 'OpenAI',
        category: 'CLI Agent',
        installed: true,
        inPath: true,
        installedVersion: '10.18.0-nightly',
        latestVersion: '10.18.0-nightly.20260923',
        updateStatus: 'outdated',
        source: 'npm',
        activePath: '/usr/local/bin/codex',
        duplicates: [],
      },
      {
        id: 'claude',
        name: 'SuperLongHarnessNameWithArch',
        vendor: 'Anthropic',
        category: 'CLI Agent',
        installed: true,
        inPath: true,
        installedVersion: '2026.09.23-rc1',
        latestVersion: '2026.09.24-rc2',
        updateStatus: 'needs-repair',
        source: 'native',
        activePath: '/usr/local/bin/claude',
        arch: 'x64',
        hostArch: 'arm64',
        archMismatch: true,
        duplicates: [{ path: '/opt/bin/claude' }],
      },
    ],
    utilities: [
      {
        id: 'ripgrep',
        name: 'ripgrep-extended-utility-name',
        installed: true,
        inPath: true,
        version: '14.1.0-nightly.20260923',
        latestVersion: '14.2.0-nightly.20260924',
        updateStatus: 'outdated',
        source: 'cargo',
      },
    ],
    artifacts: [],
    wslInfo: {
      available: true,
      distros: [{ name: 'Ubuntu-24.04-LongName-Distro', state: 'Running', version: '2', isDefault: true }],
    },
    wslScans: new Map([
      [
        'Ubuntu-24.04-LongName-Distro',
        {
          distro: 'Ubuntu-24.04-LongName-Distro',
          scanned: true,
          cached: false,
          harnesses: [
            {
              id: 'codex',
              name: 'OpenAI Codex WSL Long Name',
              installedVersion: '10.18.0-nightly.2026',
              activePath: '/usr/local/bin/codex',
            },
          ],
          lsps: [
            {
              id: 'ts-lsp',
              name: 'typescript-language-server',
              language: 'TypeScriptExtended',
              installed: true,
              onPath: true,
              path: '/usr/local/bin/typescript-language-server',
            },
          ],
        },
      ],
    ]),
    detectDesktopApps: true,
    desktopInfo: {
      apps: [],
      installed: [
        {
          id: 'hermes-desktop',
          name: 'Hermes Desktop',
          vendor: 'Nous Research',
          category: 'Desktop App',
          version: 'built 2026-09-23',
          source: 'Local build',
          harnessId: 'hermes',
          arch: 'arm64',
          hostArch: 'arm64',
          archMismatch: false,
          installPath: '/Applications/Hermes.app',
        },
      ],
      appxAvailable: false,
    },
    processInfo: null,
    ecosystem: {
      configs: [],
      mcpServers: [],
      mcpGroups: [],
      skills: [],
      lsps: [
        {
          id: 'typescript-language-server',
          name: 'typescript-language-server',
          language: 'TypeScript',
          version: '4.3.3-nightly.2026',
          inPath: true,
          source: 'npm',
        },
      ],
      rules: [],
    },
    discoverCatalog: [],
    doctorDiagnostics: { items: [], counts: { error: 0, warn: 0, info: 0 } },
    tabFilter: { installed: 'all', discover: 'all', doctor: 'all', ecosystem: 'all' },
    tabSort: { installed: 'default', discover: 'popular', doctor: 'severity', ecosystem: 'type' },
    inspectorScroll: 0,
    filter: '',
    filtering: false,
    modal: null,
    textModal: null,
    themeModal: null,
    confirm: null,
    picker: null,
    actionMenu: null,
    settingsModal: null,
    paletteModal: null,
    welcomeModal: null,
    detailPopup: null,
    noticesModal: null,
    psModal: false,
    showHelp: false,
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// Issue #101: Installed table column gutter & width invariants
// ---------------------------------------------------------------------------

test('#101: Installed table enforces >=1 space gutter between NAME, LOCAL, LATEST, STATUS, and SOURCE across Simple/Full, widths, and ASCII', () => {
  setTheme('copper-slate');
  try {
    for (const iconMode of ['unicode', 'ascii']) {
      setIconMode(iconMode);
      for (const viewMode of ['simple', 'full']) {
        for (const cols of [80, 100, 120, 160]) {
          for (const selectedIdx of [0, 2]) {
            const state = buildLongVersionState(viewMode, { selected: [selectedIdx, 0, 0, 0] });
            const frame = renderFrame(state, cols, 28, {});
            const rawLines = frame.split('\n');
            assert.equal(rawLines.length, 28, `Expected exact height 28 (${viewMode} ${iconMode} @ ${cols})`);
            for (let li = 0; li < rawLines.length; li++) {
              const w = visibleLength(rawLines[li]);
              assert.ok(w <= cols, `line ${li} exceeds ${cols} (${w}) (${viewMode} ${iconMode})`);
              if (li >= 2 && li < rawLines.length - 1) {
                assert.equal(
                  w,
                  cols,
                  `panel line ${li} visibleLength must equal ${cols} (${viewMode} ${iconMode})`
                );
              }
            }

            const plainLines = stripAnsi(frame).split('\n');
            if (iconMode === 'ascii') {
              for (const line of plainLines) {
                assert.equal(
                  /[╭╮╰╯│─]/.test(line),
                  false,
                  `ASCII mode must not emit Unicode box-drawing borders: ${line}`
                );
              }
            }

            const headerIdx = plainLines.findIndex(
              (l) => l.includes('TYPE') && l.includes('NAME') && l.includes('LOCAL') && l.includes('LATEST') && l.includes('STATUS')
            );
            assert.ok(headerIdx >= 0, `Header row missing (${viewMode} ${iconMode} @ ${cols})`);
            const headerLine = plainLines[headerIdx];

            const nameCol = headerLine.indexOf('NAME');
            const localCol = headerLine.indexOf('LOCAL');
            const latestCol = headerLine.indexOf('LATEST');
            const statusCol = headerLine.indexOf('STATUS');
            const sourceCol = headerLine.indexOf('SOURCE');
            assert.ok(nameCol > 0 && localCol > nameCol && latestCol > localCol && statusCol > latestCol);

            // Slice exact Installed data rows directly below header + hairline rule
            const dataRows = plainLines.slice(headerIdx + 2, headerIdx + 7);
            assert.equal(
              dataRows.length,
              5,
              `Expected all 5 long-version Installed rows (${viewMode} ${iconMode} @ ${cols})`
            );

            for (const row of dataRows) {
              assert.equal(
                row[nameCol - 1],
                ' ',
                `TYPE->NAME gutter missing (${viewMode} ${iconMode} @ ${cols}): ${row}`
              );
              assert.equal(
                row[localCol - 1],
                ' ',
                `NAME->LOCAL gutter missing (${viewMode} ${iconMode} @ ${cols}): ${row}`
              );
              assert.equal(
                row[latestCol - 1],
                ' ',
                `LOCAL->LATEST gutter missing (${viewMode} ${iconMode} @ ${cols}): ${row}`
              );
              assert.equal(
                row[statusCol - 1],
                ' ',
                `LATEST->STATUS gutter missing (${viewMode} ${iconMode} @ ${cols}): ${row}`
              );
              if (sourceCol !== -1) {
                assert.equal(
                  row[sourceCol - 1],
                  ' ',
                  `STATUS->SOURCE gutter missing (${viewMode} ${iconMode} @ ${cols}): ${row}`
                );
              }
            }

            const hermesRow = dataRows.find((r) => r.includes('Hermes Desktop'));
            assert.ok(hermesRow, 'Expected Hermes Desktop row');
            const hermesLocalCell = hermesRow.slice(localCol, latestCol);
            assert.ok(
              hermesLocalCell.endsWith(' '),
              `Hermes Desktop >=10-char LOCAL version must end with space before LATEST: ${JSON.stringify(hermesLocalCell)}`
            );
            assert.ok(
              hermesLocalCell.startsWith('built 20'),
              `Hermes Desktop LOCAL cell should show truncated prefix: ${JSON.stringify(hermesLocalCell)}`
            );
          }
        }
      }
    }
  } finally {
    setIconMode('unicode');
  }
});

test('#101: Installed WSL sub-view also enforces >=1 space gutter for long versions and names', () => {
  setTheme('copper-slate');
  setIconMode('unicode');
  const state = buildLongVersionState('full', {
    tabFilter: { installed: 'wsl', discover: 'all', doctor: 'all', ecosystem: 'all' },
  });
  const frame = renderFrame(state, 120, 28, {});
  const plainLines = stripAnsi(frame).split('\n');
  const headerIdx = plainLines.findIndex((l) => l.includes('DISTRO / TOOL') && l.includes('STATE / VER') && l.includes('WSL / STAT'));
  assert.ok(headerIdx >= 0, 'Expected WSL header row');
  const headerLine = plainLines[headerIdx];

  const stCol = headerLine.indexOf('STATE / VER');
  const verCol = headerLine.indexOf('WSL / STAT');
  const detailCol = headerLine.indexOf('DETAIL');
  assert.ok(stCol > 0 && verCol > stCol && detailCol > verCol);

  const masterRows = plainLines.slice(headerIdx + 2, headerIdx + 8).map((l) => l.slice(0, detailCol + 16));
  const wslRows = masterRows.filter(
    (l) => l.includes('Ubuntu-24.04') || l.includes('OpenAI Codex') || l.includes('typescript-')
  );
  assert.equal(wslRows.length, 3, 'Expected distro + harness + LSP WSL rows');
  for (const row of wslRows) {
    assert.equal(row[stCol - 1], ' ', `WSL NAME->STATE/VER gutter missing: ${row}`);
    assert.equal(row[verCol - 1], ' ', `WSL STATE/VER->WSL/STAT gutter missing: ${row}`);
    assert.equal(row[detailCol - 1], ' ', `WSL WSL/STAT->DETAIL gutter missing: ${row}`);
  }
});

test('#101: NO_COLOR=1 preserves Installed column gutters and panel visibleLength === width', () => {
  const tuiUrl = new URL('../src/tui.js', import.meta.url).href;
  const ansiUrl = new URL('../src/ansi.js', import.meta.url).href;
  const cfgUrl = new URL('../src/config.js', import.meta.url).href;
  const script = `
import { renderFrame } from ${JSON.stringify(tuiUrl)};
import { visibleLength, stripAnsi } from ${JSON.stringify(ansiUrl)};
import { DEFAULT_CONFIG, resolveEffectiveUi } from ${JSON.stringify(cfgUrl)};
for (const viewMode of ['simple', 'full']) {
  const cfg = { ...DEFAULT_CONFIG, viewMode };
  const state = {
    appVersion: '2.5.0',
    config: cfg,
    effectiveUi: resolveEffectiveUi(cfg),
    tab: 0,
    selected: [0, 0, 0, 0],
    selectedKey: [null, null, null, null],
    harnesses: [],
    utilities: [],
    artifacts: [],
    wslInfo: { available: false, distros: [] },
    wslScans: new Map(),
    detectDesktopApps: true,
    desktopInfo: {
      apps: [],
      installed: [{
        id: 'hermes-desktop',
        name: 'Hermes Desktop',
        version: 'built 2026-09-23',
        source: 'Local build',
        harnessId: 'hermes',
      }],
      appxAvailable: false,
    },
    ecosystem: { configs: [], mcpServers: [], mcpGroups: [], skills: [], lsps: [], rules: [] },
    discoverCatalog: [],
    doctorDiagnostics: { items: [], counts: { error: 0, warn: 0, info: 0 } },
    tabFilter: { installed: 'all', discover: 'all', doctor: 'all', ecosystem: 'all' },
    tabSort: { installed: 'default', discover: 'popular', doctor: 'severity', ecosystem: 'type' },
  };
  const frame = renderFrame(state, 100, 24, {});
  const lines = frame.split('\\n');
  for (let i = 2; i < lines.length - 1; i++) {
    if (visibleLength(lines[i]) !== 100) process.exit(2);
  }
  const plain = stripAnsi(frame).split('\\n');
  const hdr = plain.find((l) => l.includes('LOCAL') && l.includes('LATEST'));
  const row = plain.find((l) => l.includes('Hermes Desktop'));
  if (!hdr || !row) process.exit(3);
  const latIdx = hdr.indexOf('LATEST');
  if (row[latIdx - 1] !== ' ') process.exit(4);
}
process.exit(0);
`;
  const res = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    env: { ...process.env, NO_COLOR: '1' },
    encoding: 'utf8',
    shell: false,
    timeout: 10000,
  });
  assert.equal(res.status, 0, `NO_COLOR=1 check failed (status ${res.status}): ${res.stderr}`);
});

// ---------------------------------------------------------------------------
// Issue #87: Cross-platform unit tests for handoff supervision helpers
// ---------------------------------------------------------------------------

test('#87: resolveTrustedPosixPython3 avoids macOS /usr/bin/python3 xcrun stub and validates executable files', () => {
  assert.equal(resolveTrustedPosixPython3({ platform: 'win32' }), null);

  const probedDarwin = [];
  const fakeFsDarwin = {
    statSync(p) {
      probedDarwin.push(p);
      if (p === '/opt/homebrew/bin/python3') return { isFile: () => true };
      throw new Error('ENOENT');
    },
    accessSync() {},
  };
  assert.equal(
    resolveTrustedPosixPython3({ platform: 'darwin', fs: fakeFsDarwin }),
    '/opt/homebrew/bin/python3'
  );
  assert.equal(
    probedDarwin.includes('/usr/bin/python3'),
    false,
    'macOS lookup must never probe /usr/bin/python3 xcrun stub'
  );

  const fakeFsLinux = {
    statSync(p) {
      if (p === '/usr/bin/python3') return { isFile: () => true };
      throw new Error('ENOENT');
    },
    accessSync() {},
  };
  assert.equal(resolveTrustedPosixPython3({ platform: 'linux', fs: fakeFsLinux }), '/usr/bin/python3');
});

test('#87: resolveTrustedPosixSystemBin rejects traversal and capturePosixTermios/restorePosixTermios enforce shell:false', () => {
  assert.equal(resolveTrustedPosixSystemBin('../sh', { platform: 'linux' }), null);
  assert.equal(resolveTrustedPosixSystemBin('/bin/stty', { platform: 'linux' }), null);
  assert.equal(resolveTrustedPosixSystemBin('stty', { platform: 'win32' }), null);

  const calls = [];
  const fakeSpawnSync = (bin, args, opts) => {
    calls.push({ bin, args, opts });
    if (args[0] === '-g') return { status: 0, stdout: '500:5:bf:8a3b:3:1c\n', error: null };
    return { status: 0, stdout: '', error: null };
  };

  const saved = capturePosixTermios({
    platform: 'linux',
    isTTY: true,
    isProcessStdin: true,
    sttyBin: '/bin/stty',
    spawnSync: fakeSpawnSync,
  });
  assert.equal(saved, '500:5:bf:8a3b:3:1c');
  assert.equal(calls[0].opts.shell, false);

  const restored = restorePosixTermios(saved, {
    platform: 'linux',
    isTTY: true,
    sttyBin: '/bin/stty',
    spawnSync: fakeSpawnSync,
  });
  assert.equal(restored, true);
  assert.deepEqual(calls[1].args, ['500:5:bf:8a3b:3:1c']);
  assert.equal(calls[1].opts.shell, false);

  restorePosixTermios('', {
    platform: 'linux',
    isTTY: true,
    sttyBin: '/bin/stty',
    spawnSync: fakeSpawnSync,
  });
  assert.deepEqual(calls[2].args, ['sane']);
});

test('#87: reapPosixProcessGroup sends SIGTERM then escalates to SIGKILL and guards invalid/self PGIDs', () => {
  assert.deepEqual(reapPosixProcessGroup(0, { platform: 'linux' }), { signaled: false, escalated: false });
  assert.deepEqual(reapPosixProcessGroup(process.pid, { platform: 'linux' }), { signaled: false, escalated: false });
  assert.deepEqual(reapPosixProcessGroup(4242, { platform: 'win32' }), { signaled: false, escalated: false });

  const signals = [];
  const res = reapPosixProcessGroup(4242, {
    platform: 'linux',
    graceMs: 30,
    killFn: (pid, sig) => {
      signals.push([pid, sig]);
    },
  });
  assert.equal(res.signaled, true);
  assert.equal(res.escalated, true);
  assert.deepEqual(signals[0], [-4242, 'SIGTERM']);
  assert.deepEqual(signals[signals.length - 1], [-4242, 'SIGKILL']);

  // Returns immediately with no SIGKILL when ESRCH indicates group already gone
  const esrchSignals = [];
  const resGone = reapPosixProcessGroup(9999, {
    platform: 'linux',
    graceMs: 500,
    killFn: (pid, sig) => {
      esrchSignals.push([pid, sig]);
      const e = new Error('ESRCH');
      e.code = 'ESRCH';
      throw e;
    },
  });
  assert.deepEqual(resGone, { signaled: false, escalated: false });
  assert.equal(esrchSignals.length, 1);
});

test('#87: startInteractiveHandoff gracefully falls back when Windows Job Object supervisor is unavailable', async () => {
  const handoff = startInteractiveHandoff(
    { cmd: process.execPath },
    ['-e', 'process.exit(0)'],
    {
      stdio: ['ignore', 'ignore', 'ignore'],
      enableWinJob: false,
    }
  );
  const res = await handoff.promise;
  assert.equal(res.error, null);
  assert.equal(res.status, 0);
  if (IS_WIN) {
    assert.equal(res.supervisionMode, 'win32-fallback');
  } else {
    assert.equal(res.supervisionMode, 'posix-pgrp');
  }
});

// ---------------------------------------------------------------------------
// Issue #87: Live OS-level orphan reaping & abrupt parent exit tests
// ---------------------------------------------------------------------------

test('#87: live handoff reaps orphaned grandchild when agent exits abnormally (Windows Job Object / POSIX -pgid)', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-w4-handoff-'));
  const pidFile = path.join(tmpDir, 'grandchild.pid');
  const agentScript = path.join(tmpDir, 'agent-orphan.mjs');
  fs.writeFileSync(
    agentScript,
    `
import fs from 'node:fs';
import { spawn } from 'node:child_process';
const pidFile = process.argv[2];
const grand = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], {
  stdio: 'ignore',
  detached: false,
  windowsHide: true,
});
fs.writeFileSync(pidFile, String(grand.pid), 'utf8');
setTimeout(() => process.exit(42), 150);
`,
    'utf8'
  );

  let grandchildPid = 0;
  t.after(() => {
    if (grandchildPid > 0 && isPidAlive(grandchildPid)) {
      try {
        process.kill(grandchildPid, 'SIGKILL');
      } catch {}
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const handoff = startInteractiveHandoff(
    { cmd: process.execPath },
    [agentScript, pidFile],
    {
      stdio: ['ignore', 'ignore', 'ignore'],
      winJobReadyTimeoutMs: 8000,
    }
  );

  const res = await handoff.promise;
  assert.equal(res.error, null);
  assert.equal(res.status, 42);
  if (IS_WIN) {
    assert.equal(res.supervisionMode, 'win32-job', 'Windows handoff should supervise via Kill-on-Close Job Object');
  } else {
    assert.equal(res.supervisionMode, 'posix-pgrp', 'POSIX non-TTY handoff should supervise via dedicated process group');
  }

  assert.equal(fs.existsSync(pidFile), true, 'Grandchild PID file must have been written');
  grandchildPid = Number(fs.readFileSync(pidFile, 'utf8').trim());
  assert.ok(Number.isInteger(grandchildPid) && grandchildPid > 0);

  const reaped = await waitUntil(() => !isPidAlive(grandchildPid), 3000, 50);
  assert.equal(reaped, true, `Orphaned grandchild PID ${grandchildPid} must be reaped after agent exits`);
});

test('#87: live handoff reaps child and grandchild when parent is killed abruptly (SIGKILL / TerminateProcess)', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-w4-abrupt-'));
  const stateFile = path.join(tmpDir, 'pids.json');
  const middleScript = path.join(tmpDir, 'sim-hm.mjs');
  const agentScript = path.join(tmpDir, 'long-agent.mjs');
  const handoffModuleUrl = new URL('../src/tui/handoff.js', import.meta.url).href;

  fs.writeFileSync(
    agentScript,
    `
import fs from 'node:fs';
import { spawn } from 'node:child_process';
const stateFile = process.argv[2];
const grand = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], {
  stdio: 'ignore',
  detached: false,
  windowsHide: true,
});
fs.writeFileSync(stateFile, JSON.stringify({ agentPid: process.pid, grandchildPid: grand.pid }), 'utf8');
setTimeout(() => {}, 60000);
`,
    'utf8'
  );

  const pythonBin = !IS_WIN ? resolveTrustedPosixPython3() : null;
  // On POSIX, exercise the Python supervisor (control-pipe EOF on SIGKILL); on Windows, exercise Kill-on-Close Job Object.
  fs.writeFileSync(
    middleScript,
    `
import { startInteractiveHandoff } from ${JSON.stringify(handoffModuleUrl)};
const handoff = startInteractiveHandoff(
  { cmd: process.execPath },
  [${JSON.stringify(agentScript)}, ${JSON.stringify(stateFile)}],
  {
    stdio: ['ignore', 'ignore', 'ignore'],
    isTTY: ${!IS_WIN && Boolean(pythonBin) ? 'true' : 'false'},
    isProcessStdin: ${!IS_WIN && Boolean(pythonBin) ? 'true' : 'false'},
    pythonBin: ${pythonBin ? JSON.stringify(pythonBin) : 'null'},
    winJobReadyTimeoutMs: 8000,
  }
);
await handoff.promise;
`,
    'utf8'
  );

  let middleProc = null;
  let agentPid = 0;
  let grandchildPid = 0;

  t.after(() => {
    for (const pid of [grandchildPid, agentPid, middleProc?.pid]) {
      if (Number.isInteger(pid) && pid > 0 && isPidAlive(pid)) {
        try {
          process.kill(pid, 'SIGKILL');
        } catch {}
      }
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  if (!IS_WIN && !pythonBin) {
    // Without python3 supervisor on POSIX, abrupt SIGKILL of the parent cannot run JS finally handlers;
    // still verify explicit terminate() kills both child & grandchild in the dedicated process group.
    const handoff = startInteractiveHandoff({ cmd: process.execPath }, [agentScript, stateFile], {
      stdio: ['ignore', 'ignore', 'ignore'],
    });
    const wrote = await waitUntil(() => fs.existsSync(stateFile), 4000, 40);
    assert.equal(wrote, true);
    const parsed = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    agentPid = parsed.agentPid;
    grandchildPid = parsed.grandchildPid;
    handoff.terminate();
    await handoff.promise;
    assert.equal(await waitUntil(() => !isPidAlive(agentPid) && !isPidAlive(grandchildPid), 3000, 40), true);
    return;
  }

  middleProc = spawn(process.execPath, [middleScript], {
    stdio: ['ignore', 'ignore', 'pipe'],
    windowsHide: true,
    shell: false,
  });

  const wrote = await waitUntil(() => fs.existsSync(stateFile), 10000, 50);
  assert.equal(wrote, true, 'Simulated hm process must spawn agent + grandchild and write state file');
  const parsed = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  agentPid = parsed.agentPid;
  grandchildPid = parsed.grandchildPid;
  assert.ok(isPidAlive(agentPid), 'Agent should be alive before abrupt parent termination');
  assert.ok(isPidAlive(grandchildPid), 'Grandchild should be alive before abrupt parent termination');

  // Give Job Object / PGID supervisor a brief beat to finish recording assignment before abrupt SIGKILL
  await new Promise((r) => setTimeout(r, 200));

  // Abruptly terminate simulated hm (untrapable SIGKILL / TerminateProcess!)
  middleProc.kill('SIGKILL');
  await new Promise((resolve) => middleProc.once('close', resolve));

  const allReaped = await waitUntil(() => !isPidAlive(agentPid) && !isPidAlive(grandchildPid), 5000, 50);
  assert.equal(
    allReaped,
    true,
    `Both agent (${agentPid}) and grandchild (${grandchildPid}) must terminate when parent dies abruptly`
  );
});

test('#87: POSIX PTY supervision restores foreground process group (tcsetpgrp) and termios after raw-mode SIGKILL crash', { skip: IS_WIN || !resolveTrustedPosixPython3() }, async (t) => {
  const pythonBin = resolveTrustedPosixPython3();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-w4-pty-'));
  const resultFile = path.join(tmpDir, 'pty-result.json');
  const grandPidFile = path.join(tmpDir, 'grand.pid');
  const rawAgentPy = path.join(tmpDir, 'raw-crash-agent.py');
  const ptyHarnessPy = path.join(tmpDir, 'pty-harness.py');
  const nodeDriver = path.join(tmpDir, 'node-driver.mjs');
  const handoffModuleUrl = new URL('../src/tui/handoff.js', import.meta.url).href;

  fs.writeFileSync(
    rawAgentPy,
    `
import os, signal, subprocess, sys, tty
grand_file = sys.argv[1]
info_file = sys.argv[2]
child_pgrp = os.getpgrp()
fg_pgrp = os.tcgetpgrp(0) if os.isatty(0) else -1
with open(info_file, 'w') as f:
    f.write(f'{child_pgrp},{fg_pgrp}')
p = subprocess.Popen([sys.executable, '-c', 'import time; time.sleep(60)'])
with open(grand_file, 'w') as f:
    f.write(str(p.pid))
tty.setraw(0)
os.kill(os.getpid(), signal.SIGKILL)
`,
    'utf8'
  );

  const infoFile = path.join(tmpDir, 'agent-pgrp.txt');
  fs.writeFileSync(
    nodeDriver,
    `
import { startInteractiveHandoff } from ${JSON.stringify(handoffModuleUrl)};
const handoff = startInteractiveHandoff(
  { cmd: ${JSON.stringify(pythonBin)} },
  [${JSON.stringify(rawAgentPy)}, ${JSON.stringify(grandPidFile)}, ${JSON.stringify(infoFile)}],
  { isTTY: true, isProcessStdin: true, pythonBin: ${JSON.stringify(pythonBin)} }
);
const res = await handoff.promise;
process.exit(res.signal === 'SIGKILL' ? 0 : 1);
`,
    'utf8'
  );

  fs.writeFileSync(
    ptyHarnessPy,
    `
import json, os, pty, select, subprocess, sys, termios

result_file = sys.argv[1]
node_bin = sys.argv[2]
driver = sys.argv[3]

pid, master_fd = pty.fork()
if pid == 0:
    orig_pgrp = os.tcgetpgrp(0)
    orig_termios = termios.tcgetattr(0)
    proc = subprocess.run([node_bin, driver])
    after_pgrp = os.tcgetpgrp(0)
    after_termios = termios.tcgetattr(0)
    with open(result_file, 'w') as f:
        json.dump({
            'driverRc': proc.returncode,
            'origPgrp': orig_pgrp,
            'afterPgrp': after_pgrp,
            'termiosMatched': orig_termios == after_termios,
        }, f)
    os._exit(0)

# Drain PTY master so child never blocks on stdout
while True:
    try:
        r, _, _ = select.select([master_fd], [], [], 0.2)
        if r:
            data = os.read(master_fd, 4096)
            if not data:
                break
    except OSError:
        break
    wpid, _ = os.waitpid(pid, os.WNOHANG)
    if wpid == pid:
        break
try:
    os.waitpid(pid, 0)
except ChildProcessError:
    pass
os.close(master_fd)
`,
    'utf8'
  );

  let grandPid = 0;
  t.after(() => {
    if (grandPid > 0 && isPidAlive(grandPid)) {
      try {
        process.kill(grandPid, 'SIGKILL');
      } catch {}
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const run = spawnSync(pythonBin, [ptyHarnessPy, resultFile, process.execPath, nodeDriver], {
    encoding: 'utf8',
    timeout: 15000,
    shell: false,
  });
  assert.equal(run.status, 0, `PTY harness failed: ${run.stderr || run.error?.message}`);
  assert.equal(fs.existsSync(resultFile), true, 'Expected PTY result JSON');
  const ptyRes = JSON.parse(fs.readFileSync(resultFile, 'utf8'));
  assert.equal(ptyRes.driverRc, 0, 'Handoff driver must observe SIGKILL from crashed raw-mode agent');
  assert.equal(ptyRes.afterPgrp, ptyRes.origPgrp, 'Controlling terminal foreground pgrp must be restored');
  assert.equal(ptyRes.termiosMatched, true, 'Controlling terminal termios must be restored after raw-mode crash');

  const [childPgrp, fgPgrp] = fs.readFileSync(infoFile, 'utf8').trim().split(',').map(Number);
  assert.notEqual(childPgrp, ptyRes.origPgrp, 'Agent must run in its own dedicated process group');
  assert.equal(fgPgrp, childPgrp, 'Agent process group must own the foreground terminal during handoff');

  grandPid = Number(fs.readFileSync(grandPidFile, 'utf8').trim());
  assert.ok(Number.isInteger(grandPid) && grandPid > 0);
  const reaped = await waitUntil(() => !isPidAlive(grandPid), 3000, 40);
  assert.equal(reaped, true, `Grandchild ${grandPid} spawned in PTY session must be reaped`);
});

// ---------------------------------------------------------------------------
// Issue #87: runTui terminal state recovery & signal coordination during handoff
// ---------------------------------------------------------------------------

test('#87: runTui suspends cleanly during handoff, ignores SIGINT for foreground agent, and recovers terminal on crash or SIGTERM', async () => {
  const makeFakeTty = () => {
    const stdin = new PassThrough();
    stdin.isTTY = true;
    stdin.rawModes = [];
    stdin.setRawMode = (mode) => {
      stdin.rawModes.push(Boolean(mode));
    };
    const stdout = new PassThrough();
    stdout.isTTY = true;
    stdout.columns = 110;
    stdout.rows = 30;
    let outBuf = '';
    stdout.on('data', (chunk) => {
      outBuf += chunk.toString('utf8');
    });
    return { stdin, stdout, getOut: () => outBuf };
  };

  // Subtest 1: Abnormal agent exit (SIGKILL) + SIGINT ignored during handoff -> TUI recovers alt screen & raw mode
  {
    const tty = makeFakeTty();
    const signalTarget = new EventEmitter();
    let exitCode = null;
    let resolveHandoff;
    let handoffActive = false;
    let restoreCalls = 0;

    const fakeAgentPath = IS_WIN ? process.execPath : process.execPath;
    const harnesses = [
      {
        id: 'claude',
        name: 'Claude Code',
        vendor: 'Anthropic',
        category: 'CLI Agent',
        installed: true,
        inPath: true,
        installedVersion: '2.1.0',
        latestVersion: '2.1.0',
        updateStatus: 'up-to-date',
        source: 'native',
        activePath: fakeAgentPath,
        duplicates: [],
      },
    ];

    const ctl = await runTui({
      stdin: tty.stdin,
      stdout: tty.stdout,
      signalTarget,
      exitFn: (code) => {
        exitCode = code;
      },
      escapeCodeTimeout: 5,
      env: { ...process.env, HM_NO_WELCOME: '1' },
      services: {
        configFileExists: () => true,
        loadConfig: () => ({ ...DEFAULT_CONFIG, viewMode: 'full' }),
        saveConfig: () => {},
        saveConfigSafe: () => ({ ok: true }),
        replaceConfigSafe: () => ({ ok: true }),
        loadWslCache: () => ({}),
        resolveIconMode: () => ({ mode: 'unicode', setting: 'unicode' }),
        scanHostHarnessesFast: async () => ({ harnesses, artifacts: [] }),
        scanHostHarnesses: async () => ({ harnesses, artifacts: [] }),
        listWslDistros: async () => ({ available: false, distros: [] }),
        scanDesktopApps: async () => ({ apps: [], installed: [], appxAvailable: false }),
        scanRunningProcesses: async () => ({ available: false, activeProcesses: [], totalAiRamBytes: 0, wslVm: { running: false, ramBytes: 0 } }),
        scanInstalledUtilitiesAsync: async () => [],
        scanEcosystem: async () => ({ configs: [], mcpServers: [], mcpGroups: [], skills: [], lsps: [], rules: [] }),
        checkLatestVersions: async () => {},
        checkUtilityLatestVersions: async () => {},
        checkSelfUpdate: async () => null,
        refreshRemoteRegistry: async () => ({ ok: false, error: 'offline' }),
        copyToClipboardAsync: async () => false,
        capturePosixTermios: () => 'saved-termios-state',
        restorePosixTermios: () => {
          restoreCalls += 1;
          return true;
        },
        startInteractiveHandoff: () => {
          handoffActive = true;
          return {
            promise: new Promise((resolve) => {
              resolveHandoff = (res) => {
                handoffActive = false;
                resolve(res);
              };
            }),
            terminate: () => {
              handoffActive = false;
            },
            isActive: () => handoffActive,
            getPid: () => 99999,
            getSupervisionMode: () => (IS_WIN ? 'win32-job' : 'posix-tty-pgrp'),
          };
        },
      },
    });

    await waitUntil(() => !ctl.state.loading, 3000, 20);
    // Open a text modal and press `a` -> Troubleshoot picker -> Enter to launch Claude Code
    ctl.state.textModal = { title: 'Doctor Output', lines: ['error: boom'], scroll: 0, troubleshootOk: false };
    tty.stdin.write('a');
    await waitUntil(() => Boolean(ctl.state.actionMenu), 2000, 20);
    tty.stdin.write('\r');
    await waitUntil(() => handoffActive, 2000, 20);

    // SIGINT while handoff is active must be ignored by hm (does NOT exit TUI)
    signalTarget.emit('SIGINT');
    assert.equal(exitCode, null, 'hm must ignore SIGINT while interactive agent handoff owns foreground');

    // Simulate agent killed by SIGKILL -> hm must recover alt screen, raw mode, and notice
    resolveHandoff({ error: null, status: null, signal: 'SIGKILL', supervisionMode: 'posix-tty-pgrp' });
    await waitUntil(() => !handoffActive && Boolean(ctl.state.notice?.text?.includes('SIGKILL')), 2000, 20);

    assert.equal(tty.stdin.rawModes[tty.stdin.rawModes.length - 1], true, 'Raw mode must be re-enabled after handoff');
    assert.ok(tty.getOut().includes('\x1b[?1049h'), 'Alt screen must be re-entered after handoff');
    assert.equal(restoreCalls, 0, 'Injected non-process stdin must not mutate host TTY via stty');

    tty.stdin.write('q');
    await ctl.exited;
  }

  // Subtest 2: SIGTERM while handoff is active must terminate supervised handoff and restore terminal
  {
    const tty = makeFakeTty();
    const signalTarget = new EventEmitter();
    let exitCode = null;
    let handoffActive = false;
    let terminateCalled = 0;

    const harnesses = [
      {
        id: 'claude',
        name: 'Claude Code',
        vendor: 'Anthropic',
        category: 'CLI Agent',
        installed: true,
        inPath: true,
        installedVersion: '2.1.0',
        latestVersion: '2.1.0',
        updateStatus: 'up-to-date',
        source: 'native',
        activePath: process.execPath,
        duplicates: [],
      },
    ];

    const ctl = await runTui({
      stdin: tty.stdin,
      stdout: tty.stdout,
      signalTarget,
      exitFn: (code) => {
        exitCode = code;
      },
      escapeCodeTimeout: 5,
      env: { ...process.env, HM_NO_WELCOME: '1' },
      services: {
        configFileExists: () => true,
        loadConfig: () => ({ ...DEFAULT_CONFIG, viewMode: 'full' }),
        saveConfig: () => {},
        saveConfigSafe: () => ({ ok: true }),
        replaceConfigSafe: () => ({ ok: true }),
        loadWslCache: () => ({}),
        resolveIconMode: () => ({ mode: 'unicode', setting: 'unicode' }),
        scanHostHarnessesFast: async () => ({ harnesses, artifacts: [] }),
        scanHostHarnesses: async () => ({ harnesses, artifacts: [] }),
        listWslDistros: async () => ({ available: false, distros: [] }),
        scanDesktopApps: async () => ({ apps: [], installed: [], appxAvailable: false }),
        scanRunningProcesses: async () => ({ available: false, activeProcesses: [], totalAiRamBytes: 0, wslVm: { running: false, ramBytes: 0 } }),
        scanInstalledUtilitiesAsync: async () => [],
        scanEcosystem: async () => ({ configs: [], mcpServers: [], mcpGroups: [], skills: [], lsps: [], rules: [] }),
        checkLatestVersions: async () => {},
        checkUtilityLatestVersions: async () => {},
        checkSelfUpdate: async () => null,
        refreshRemoteRegistry: async () => ({ ok: false, error: 'offline' }),
        copyToClipboardAsync: async () => false,
        startInteractiveHandoff: () => {
          handoffActive = true;
          let resolveP;
          return {
            promise: new Promise((resolve) => {
              resolveP = resolve;
            }),
            terminate: () => {
              terminateCalled += 1;
              handoffActive = false;
              resolveP?.({ error: null, status: null, signal: 'SIGTERM', supervisionMode: 'win32-job' });
            },
            isActive: () => handoffActive,
            getPid: () => 88888,
            getSupervisionMode: () => 'win32-job',
          };
        },
      },
    });

    await waitUntil(() => !ctl.state.loading, 3000, 20);
    ctl.state.textModal = { title: 'Doctor Output', lines: ['error: boom'], scroll: 0, troubleshootOk: false };
    tty.stdin.write('a');
    await waitUntil(() => Boolean(ctl.state.actionMenu), 2000, 20);
    tty.stdin.write('\r');
    await waitUntil(() => handoffActive, 2000, 20);

    signalTarget.emit('SIGTERM');
    await ctl.exited;

    assert.ok(terminateCalled >= 1, 'SIGTERM must terminate active supervised handoff');
    assert.ok(exitCode !== null && exitCode >= 128, `SIGTERM should exit with signal exit code, got ${exitCode}`);
    assert.ok(tty.getOut().includes('\x1b[?1049l'), 'Terminal restore sequence must exit alt screen on SIGTERM');
  }
});

test('#87: quoteWindowsArg & buildWindowsCommandLine preserve CRT quoting and verbatim cmd.exe batch args', () => {
  assert.equal(quoteWindowsArg(''), '""');
  assert.equal(quoteWindowsArg('simple'), 'simple');
  assert.equal(quoteWindowsArg('C:\\Program Files\\node.exe'), '"C:\\Program Files\\node.exe"');
  assert.equal(quoteWindowsArg('say "hi"'), '"say \\"hi\\""');
  assert.equal(quoteWindowsArg('dir with space\\'), '"dir with space\\\\"');

  assert.equal(
    buildWindowsCommandLine('C:\\Program Files\\nodejs\\node.exe', ['a b', 'c"d'], false),
    '"C:\\Program Files\\nodejs\\node.exe" "a b" "c\\"d"'
  );
  assert.equal(
    buildWindowsCommandLine('C:\\Windows\\System32\\cmd.exe', ['/d', '/v:off', '/c', '""C:\\My Tools\\a.cmd""'], true),
    'C:\\Windows\\System32\\cmd.exe /d /v:off /c ""C:\\My Tools\\a.cmd""'
  );
});

test('#87: live Windows Job Object launch preserves spaced/quoted args and scrubs HM_JOB_* env vars', { skip: !IS_WIN }, async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-w4-args-'));
  const outFile = path.join(tmpDir, 'out.json');
  const script = path.join(tmpDir, 'echo args.mjs');
  fs.writeFileSync(
    script,
    `
import fs from 'node:fs';
fs.writeFileSync(process.argv[2], JSON.stringify({
  args: process.argv.slice(3),
  hasSpec: Object.hasOwn(process.env, 'HM_JOB_SPEC'),
  hasParent: Object.hasOwn(process.env, 'HM_JOB_PARENT_PID'),
  hasStatus: Object.hasOwn(process.env, 'HM_JOB_STATUS_FILE'),
}), 'utf8');
`,
    'utf8'
  );
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const handoff = startInteractiveHandoff(
    { cmd: process.execPath },
    [script, outFile, 'hello world', 'say "quoted"', 'trail\\'],
    { stdio: ['ignore', 'ignore', 'ignore'] }
  );
  const res = await handoff.promise;
  assert.equal(res.error, null);
  assert.equal(res.status, 0);
  assert.equal(res.supervisionMode, 'win32-job');
  const data = JSON.parse(fs.readFileSync(outFile, 'utf8'));
  assert.deepEqual(data.args, ['hello world', 'say "quoted"', 'trail\\']);
  assert.equal(data.hasSpec, false, 'HM_JOB_SPEC must be scrubbed before CreateProcessW');
  assert.equal(data.hasParent, false, 'HM_JOB_PARENT_PID must be scrubbed before CreateProcessW');
  assert.equal(data.hasStatus, false, 'HM_JOB_STATUS_FILE must be scrubbed before CreateProcessW');
});

// ---------------------------------------------------------------------------
// Issue #112: Atomic PROC_THREAD_ATTRIBUTE_JOB_LIST Windows Job launcher
// ---------------------------------------------------------------------------

test('#112: Windows Job Object launcher uses STARTUPINFOEXW + PROC_THREAD_ATTRIBUTE_JOB_LIST (no CREATE_SUSPENDED micro-window)', async () => {
  const calls = [];
  const fakeSpawn = (cmd, args, opts) => {
    calls.push({ cmd, args, opts });
    const proc = new EventEmitter();
    proc.pid = 7001;
    proc.killed = false;
    proc.kill = () => {
      proc.killed = true;
    };
    queueMicrotask(() => {
      fs.appendFileSync(opts.env.HM_JOB_STATUS_FILE, 'STARTED 7002\nEXIT 0\n', 'utf8');
      proc.emit('close', 0, null);
    });
    return proc;
  };

  const handoff = startInteractiveHandoff(
    { cmd: 'C:\\Tools\\agent.exe' },
    ['--check'],
    {
      platform: 'win32',
      powerShellExe: 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
      spawn: fakeSpawn,
      stdio: ['ignore', 'ignore', 'ignore'],
    }
  );
  const res = await handoff.promise;

  assert.equal(res.error, null);
  assert.equal(res.status, 0);
  assert.equal(res.supervisionMode, 'win32-job');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].cmd, 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe');
  assert.equal(calls[0].opts.shell, false);

  const encIdx = calls[0].args.indexOf('-EncodedCommand');
  assert.ok(encIdx >= 0 && typeof calls[0].args[encIdx + 1] === 'string', 'Expected -EncodedCommand payload');
  const encodedCmd = calls[0].args[encIdx + 1];
  assert.ok(
    encodedCmd.length < 30000,
    `EncodedCommand payload (${encodedCmd.length} chars) must stay well under Win32 32767-char CreateProcessW limit`
  );
  const psScript = Buffer.from(encodedCmd, 'base64').toString('utf16le');

  assert.match(psScript, /PROC_THREAD_ATTRIBUTE_JOB_LIST/);
  assert.match(psScript, /0x0002000D/);
  assert.match(psScript, /EXTENDED_STARTUPINFO_PRESENT/);
  assert.match(psScript, /0x00080000/);
  assert.match(psScript, /STARTUPINFOEXW/);
  assert.match(psScript, /InitializeProcThreadAttributeList/);
  assert.match(psScript, /UpdateProcThreadAttribute/);
  assert.match(psScript, /DeleteProcThreadAttributeList/);
  assert.match(psScript, /JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE/);

  assert.equal(psScript.includes('CREATE_SUSPENDED'), false, 'CREATE_SUSPENDED micro-window must be removed');
  assert.equal(psScript.includes('AssignProcessToJobObject'), false, 'Post-create AssignProcessToJobObject must be removed');
  assert.equal(psScript.includes('ResumeThread'), false, 'ResumeThread must be removed');
});

test('#112: Windows Job launcher falls back on pre-create attribute FALLBACK markers and surfaces CREATE_ERROR without fallback', async () => {
  for (const marker of ['FALLBACK attr_job_list 50', 'FALLBACK create_job_attr 50']) {
    const calls = [];
    const fakeSpawn = (cmd, args, opts) => {
      calls.push({ cmd, args, opts });
      const proc = new EventEmitter();
      proc.pid = 7100 + calls.length;
      proc.killed = false;
      proc.kill = () => {
        proc.killed = true;
      };
      queueMicrotask(() => {
        if (calls.length === 1) {
          fs.appendFileSync(opts.env.HM_JOB_STATUS_FILE, `${marker}\n`, 'utf8');
          proc.emit('close', 250, null);
        } else {
          proc.emit('close', 0, null);
        }
      });
      return proc;
    };

    const handoff = startInteractiveHandoff(
      { cmd: 'C:\\Tools\\agent.exe' },
      ['--version'],
      {
        platform: 'win32',
        powerShellExe: 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
        spawn: fakeSpawn,
        stdio: ['ignore', 'ignore', 'ignore'],
      }
    );
    const res = await handoff.promise;
    assert.equal(calls.length, 2, `Expected fallback to direct spawn for ${marker}`);
    assert.equal(calls[1].cmd, 'C:\\Tools\\agent.exe');
    assert.deepEqual(calls[1].args, ['--version']);
    assert.equal(calls[1].opts.shell, false);
    assert.equal(res.error, null);
    assert.equal(res.status, 0);
    assert.equal(res.supervisionMode, 'win32-fallback');
  }

  // Non-job CreateProcessW failures (e.g., ERROR_FILE_NOT_FOUND = 2, ERROR_ACCESS_DENIED = 5)
  // must report the Win32 error without falling back to a second spawn.
  for (const win32Err of [2, 5]) {
    const errCalls = [];
    const fakeErrSpawn = (cmd, args, opts) => {
      errCalls.push({ cmd, args, opts });
      const proc = new EventEmitter();
      proc.pid = 7200 + win32Err;
      proc.killed = false;
      proc.kill = () => {
        proc.killed = true;
      };
      queueMicrotask(() => {
        fs.appendFileSync(opts.env.HM_JOB_STATUS_FILE, `CREATE_ERROR ${win32Err}\n`, 'utf8');
        proc.emit('close', 251, null);
      });
      return proc;
    };
    const errHandoff = startInteractiveHandoff(
      { cmd: 'C:\\Tools\\missing.exe' },
      [],
      {
        platform: 'win32',
        powerShellExe: 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
        spawn: fakeErrSpawn,
        stdio: ['ignore', 'ignore', 'ignore'],
      }
    );
    const errRes = await errHandoff.promise;
    assert.equal(errCalls.length, 1, `CREATE_ERROR ${win32Err} must not retry via direct fallback`);
    assert.match(errRes.error?.message || '', new RegExp(`Win32 error ${win32Err}\\b`));
    assert.equal(errRes.status, null);
    assert.equal(errRes.supervisionMode, 'win32-job');
  }
});

test('#112: live Windows PROC_THREAD_ATTRIBUTE_JOB_LIST handoff propagates exit code, reports missing exe, and terminate() reaps full child + grandchild tree', { skip: !IS_WIN }, async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-w5-joblist-'));
  const stateFile = path.join(tmpDir, 'tree.json');
  const longAgent = path.join(tmpDir, 'long-tree-agent.mjs');
  fs.writeFileSync(
    longAgent,
    `
import fs from 'node:fs';
import { spawn } from 'node:child_process';
const stateFile = process.argv[2];
const tmpState = stateFile + '.tmp';
const grand = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], {
  stdio: 'ignore',
  detached: false,
  windowsHide: true,
});
fs.writeFileSync(tmpState, JSON.stringify({ agentPid: process.pid, grandchildPid: grand.pid }), 'utf8');
fs.renameSync(tmpState, stateFile);
setTimeout(() => {}, 60000);
`,
    'utf8'
  );

  let activeTreeHandoff = null;
  let survivingPids = [];
  t.after(async () => {
    if (activeTreeHandoff) {
      try {
        activeTreeHandoff.terminate();
        await activeTreeHandoff.promise;
      } catch {}
      activeTreeHandoff = null;
    }
    for (const pid of survivingPids) {
      if (Number.isInteger(pid) && pid > 0 && isPidAlive(pid)) {
        try {
          process.kill(pid, 'SIGKILL');
        } catch {}
      }
    }
    survivingPids = [];
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  // 1. Exact non-zero exit code propagation under win32-job
  const exitHandoff = startInteractiveHandoff(
    { cmd: process.execPath },
    ['-e', 'process.exit(19)'],
    { stdio: ['ignore', 'ignore', 'ignore'] }
  );
  const exitRes = await exitHandoff.promise;
  assert.equal(exitRes.error, null);
  assert.equal(exitRes.status, 19);
  assert.equal(exitRes.supervisionMode, 'win32-job');

  // 2. terminate() cancels launcher -> Kill-on-Close Job Object atomically reaps agent + grandchild
  const treeHandoff = startInteractiveHandoff(
    { cmd: process.execPath },
    [longAgent, stateFile],
    { stdio: ['ignore', 'ignore', 'ignore'] }
  );
  activeTreeHandoff = treeHandoff;
  const wrote = await waitUntil(() => fs.existsSync(stateFile), 10000, 50);
  assert.equal(wrote, true, 'Agent must spawn grandchild and write PID state file');
  const parsed = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  const agentPid = parsed.agentPid;
  const grandchildPid = parsed.grandchildPid;
  survivingPids = [grandchildPid, agentPid];
  assert.ok(isPidAlive(agentPid), 'Agent must be alive before terminate()');
  assert.ok(isPidAlive(grandchildPid), 'Grandchild must be alive before terminate()');

  treeHandoff.terminate();
  const termRes = await treeHandoff.promise;
  activeTreeHandoff = null;
  assert.equal(termRes.supervisionMode, 'win32-job');

  const treeReaped = await waitUntil(() => !isPidAlive(agentPid) && !isPidAlive(grandchildPid), 5000, 50);
  if (treeReaped) {
    survivingPids = [];
  }
  assert.equal(
    treeReaped,
    true,
    `terminate() must reap both agent (${agentPid}) and grandchild (${grandchildPid}) via Kill-on-Close Job Object`
  );

  // 3. Missing executable surfaces Win32 CreateProcessW error cleanly under win32-job
  const missingExe = path.join(tmpDir, 'nonexistent-hm-agent.exe');
  const missingHandoff = startInteractiveHandoff(
    { cmd: missingExe },
    [],
    { stdio: ['ignore', 'ignore', 'ignore'] }
  );
  const missingRes = await missingHandoff.promise;
  assert.ok(missingRes.error instanceof Error, 'Missing executable must return Error');
  assert.match(missingRes.error.message, /Win32 error 2/);
  assert.equal(missingRes.status, null);
  assert.equal(missingRes.supervisionMode, 'win32-job');
});
