import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { spawn, spawnSync } from 'node:child_process';

import { setIconMode, setTheme, stripAnsi, visibleLength } from '../../src/ansi.js';
import { DEFAULT_CONFIG, resolveEffectiveUi } from '../../src/config.js';
import { renderFrame, runTui } from '../../src/tui.js';
import {
  buildWindowsCommandLine,
  capturePosixTermios,
  isPosixForegroundTty,
  quoteWindowsArg,
  readPosixProcessTable,
  reapPosixProcessGroup,
  resolveTrustedPosixPython3,
  resolveTrustedPosixSystemBin,
  restorePosixTermios,
  startInteractiveHandoff,
} from '../../src/tui/handoff.js';
import { IS_WIN } from '../../src/platform.js';
import { resolveWindowsPowerShellExe } from '../../src/updater.js';
import { disableV8CoverageForChildren } from '../../scripts/lib/v8-coverage-env.mjs';
import { rmTemp } from '../helpers/rm-temp.js';

const WIN_VERIFIED_KILL_PS = String.raw`
$ErrorActionPreference = 'Stop'
$targetPidRaw = $env:HM_TEST_KILL_PID
$marker = $env:HM_TEST_KILL_MARKER
$exePathsRaw = $env:HM_TEST_KILL_EXES
$targetPid = [uint32]0
if (-not [uint32]::TryParse($targetPidRaw, [ref]$targetPid) -or $targetPid -eq 0) { exit 2 }
if ([string]::IsNullOrEmpty($marker)) { exit 2 }
$allowedExes = @()
if (-not [string]::IsNullOrEmpty($exePathsRaw)) {
  $allowedExes = $exePathsRaw -split "\r?\n" | Where-Object { -not [string]::IsNullOrWhiteSpace($_) } | ForEach-Object { $_.Trim().ToLowerInvariant() }
}
$src = @'
using System;
using System.Runtime.InteropServices;
using System.Text;

public static class HmTestVerifiedKiller {
  const uint PROCESS_TERMINATE = 0x0001;
  const uint PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;

  [DllImport("kernel32.dll", SetLastError = true)]
  public static extern IntPtr OpenProcess(uint access, bool inherit, uint pid);

  [DllImport("kernel32.dll", SetLastError = true)]
  public static extern bool TerminateProcess(IntPtr hProcess, uint exitCode);

  [DllImport("kernel32.dll", SetLastError = true)]
  public static extern bool GetProcessTimes(IntPtr hProcess, out long creation, out long exit, out long kernel, out long user);

  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  public static extern bool QueryFullProcessImageNameW(IntPtr hProcess, uint flags, StringBuilder exeName, ref uint size);

  [DllImport("kernel32.dll", SetLastError = true)]
  public static extern bool CloseHandle(IntPtr h);

  public static IntPtr OpenPinned(uint pid) {
    return OpenProcess(PROCESS_TERMINATE | PROCESS_QUERY_LIMITED_INFORMATION, false, pid);
  }

  public static string GetImagePath(IntPtr h) {
    uint size = 32768;
    var sb = new StringBuilder((int)size);
    if (!QueryFullProcessImageNameW(h, 0, sb, ref size)) return null;
    return sb.ToString();
  }

  public static long GetCreationFileTimeUtc(IntPtr h) {
    long c, e, k, u;
    if (!GetProcessTimes(h, out c, out e, out k, out u)) return 0;
    return c;
  }
}
'@
Add-Type -TypeDefinition $src -Language CSharp
$h = [HmTestVerifiedKiller]::OpenPinned($targetPid)
if ($h -eq [IntPtr]::Zero) { exit 3 }
try {
  $imgPath = [HmTestVerifiedKiller]::GetImagePath($h)
  if ($allowedExes.Count -gt 0) {
    if ([string]::IsNullOrEmpty($imgPath) -or ($allowedExes -notcontains $imgPath.ToLowerInvariant())) { exit 5 }
  }
  $creationFt = [HmTestVerifiedKiller]::GetCreationFileTimeUtc($h)
  if ($creationFt -le 0) { exit 6 }
  $pinnedStartUtc = [DateTime]::FromFileTimeUtc($creationFt)

  $cim = Get-CimInstance -ClassName Win32_Process -Filter ("ProcessId = " + $targetPid)
  if ($null -eq $cim) { exit 3 }
  $cmdLine = [string]$cim.CommandLine
  if ([string]::IsNullOrEmpty($cmdLine) -or -not $cmdLine.Contains($marker)) { exit 4 }
  if ($allowedExes.Count -gt 0) {
    $exePath = [string]$cim.ExecutablePath
    if ([string]::IsNullOrEmpty($exePath) -or ($allowedExes -notcontains $exePath.ToLowerInvariant())) { exit 5 }
  }
  if ($null -eq $cim.CreationDate) { exit 6 }
  $deltaMs = [Math]::Abs(($cim.CreationDate.ToUniversalTime() - $pinnedStartUtc).TotalMilliseconds)
  if ($deltaMs -gt 2000) { exit 7 }
  if ([HmTestVerifiedKiller]::TerminateProcess($h, 1)) { exit 0 }
  exit 8
} finally {
  [void][HmTestVerifiedKiller]::CloseHandle($h)
}
`.trim();
const WIN_VERIFIED_KILL_ENCODED = Buffer.from(WIN_VERIFIED_KILL_PS, 'utf16le').toString('base64');

const WIN_VERIFY_PID_MATCH_PS = String.raw`
$ErrorActionPreference = 'Stop'
$targetPidRaw = $env:HM_TEST_CHECK_PID
$marker = $env:HM_TEST_CHECK_MARKER
$exePathsRaw = $env:HM_TEST_CHECK_EXES
$targetPid = [uint32]0
if (-not [uint32]::TryParse($targetPidRaw, [ref]$targetPid) -or $targetPid -eq 0) { exit 5 }
if ([string]::IsNullOrEmpty($marker)) { exit 5 }
$allowedExes = @()
if (-not [string]::IsNullOrEmpty($exePathsRaw)) {
  $allowedExes = $exePathsRaw -split "\r?\n" | Where-Object { -not [string]::IsNullOrWhiteSpace($_) } | ForEach-Object { $_.Trim().ToLowerInvariant() }
}
$cim = Get-CimInstance -ClassName Win32_Process -Filter ("ProcessId = " + $targetPid)
if ($null -eq $cim) { exit 3 }
$cmdLine = [string]$cim.CommandLine
if (-not [string]::IsNullOrEmpty($cmdLine)) {
  if ($cmdLine.Contains($marker)) { exit 0 }
  exit 4
}
if ($allowedExes.Count -gt 0) {
  $exePath = [string]$cim.ExecutablePath
  if (-not [string]::IsNullOrEmpty($exePath) -and ($allowedExes -notcontains $exePath.ToLowerInvariant())) { exit 4 }
}
exit 5
`.trim();
const WIN_VERIFY_PID_MATCH_ENCODED = Buffer.from(WIN_VERIFY_PID_MATCH_PS, 'utf16le').toString('base64');

const LINUX_PIDFD_KILL_PY = String.raw`
import os, select, signal, sys

pid = int(sys.argv[1])
marker = sys.argv[2]
expected_start = sys.argv[3] if len(sys.argv) > 3 else ''

if pid <= 0 or pid == os.getpid() or not marker:
    sys.exit(2)
if not hasattr(os, 'pidfd_open') or not hasattr(signal, 'pidfd_send_signal'):
    sys.exit(3)

pfd = -1
try:
    pfd = os.pidfd_open(pid, 0)
    r, _, _ = select.select([pfd], [], [], 0)
    if r:
        sys.exit(4)
    with open(f'/proc/{pid}/cmdline', 'rb') as f:
        cmdline = f.read().replace(b'\x00', b' ').decode('utf-8', 'replace')
    if marker not in cmdline:
        sys.exit(5)
    if expected_start:
        with open(f'/proc/{pid}/stat', 'r', encoding='utf-8', errors='replace') as f:
            stat = f.read()
        rparen = stat.rfind(')')
        if rparen == -1:
            sys.exit(6)
        fields = stat[rparen + 2:].strip().split()
        if len(fields) <= 19 or f'proc:{fields[19]}' != expected_start:
            sys.exit(6)
    r2, _, _ = select.select([pfd], [], [], 0)
    if r2:
        sys.exit(4)
    signal.pidfd_send_signal(pfd, signal.SIGKILL)
    sys.exit(0)
except OSError:
    sys.exit(7)
finally:
    if pfd >= 0:
        try:
            os.close(pfd)
        except OSError:
            pass
`.trim();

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

function resolveAllowedWindowsExes(expectedExe) {
  if (!expectedExe || typeof expectedExe !== 'string') return [];
  const candidates = new Set([path.win32.resolve(expectedExe)]);
  try {
    candidates.add(path.win32.resolve(fs.realpathSync.native(expectedExe)));
  } catch {}
  return [...candidates];
}

function killVerifiedTestPid(entry) {
  const pid = entry?.pid;
  const marker = entry?.marker;
  if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid || typeof marker !== 'string' || !marker) {
    return false;
  }
  if (!isPidAlive(pid)) return false;

  if (IS_WIN) {
    const psExe = resolveWindowsPowerShellExe();
    if (!psExe) return false;
    const allowedExes = resolveAllowedWindowsExes(entry.expectedExe);
    const res = spawnSync(psExe, ['-NoProfile', '-NonInteractive', '-EncodedCommand', WIN_VERIFIED_KILL_ENCODED], {
      stdio: 'ignore',
      windowsHide: true,
      shell: false,
      timeout: 15000,
      env: {
        ...process.env,
        HM_TEST_KILL_PID: String(pid),
        HM_TEST_KILL_MARKER: marker,
        HM_TEST_KILL_EXES: allowedExes.join('\n'),
      },
    });
    return !res.error && res.status === 0;
  }

  // On Linux, pin the target via pidfd_open before verifying /proc/<pid> and signal only via pidfd_send_signal.
  // On POSIX platforms without pidfd (e.g. macOS/BSD), fail closed instead of signaling a bare unowned PID
  // that could be recycled between verification and kill; the time-limited test fixtures self-expire.
  if (process.platform !== 'linux') return false;
  const pythonBin = resolveTrustedPosixPython3();
  if (!pythonBin) return false;
  const res = spawnSync(
    pythonBin,
    ['-I', '-c', LINUX_PIDFD_KILL_PY, String(pid), marker, entry.posixStartToken || ''],
    {
      stdio: 'ignore',
      timeout: 5000,
      shell: false,
    }
  );
  return !res.error && res.status === 0;
}

function isVerifiedTargetPidAlive(entry) {
  const pid = entry?.pid;
  const marker = entry?.marker;
  if (!Number.isInteger(pid) || pid <= 0) return false;
  if (!isPidAlive(pid)) return false;
  if (typeof marker !== 'string' || !marker) return true;

  if (IS_WIN) {
    const psExe = resolveWindowsPowerShellExe();
    if (!psExe) return true;
    const allowedExes = resolveAllowedWindowsExes(entry.expectedExe);
    const res = spawnSync(psExe, ['-NoProfile', '-NonInteractive', '-EncodedCommand', WIN_VERIFY_PID_MATCH_ENCODED], {
      stdio: 'ignore',
      windowsHide: true,
      shell: false,
      timeout: 15000,
      env: {
        ...process.env,
        HM_TEST_CHECK_PID: String(pid),
        HM_TEST_CHECK_MARKER: marker,
        HM_TEST_CHECK_EXES: allowedExes.join('\n'),
      },
    });
    if (!res.error && (res.status === 3 || res.status === 4)) {
      return false;
    }
    return true;
  }

  if (process.platform === 'linux') {
    try {
      const cmdline = fs.readFileSync(`/proc/${pid}/cmdline`).toString('utf8').replace(/\0/g, ' ');
      if (cmdline && !cmdline.includes(marker)) return false;
    } catch (err) {
      if (err?.code === 'ENOENT') return false;
    }
  }
  return true;
}

function createPidCleanupTracker(opts = {}) {
  const entries = new Map();
  const isAliveFn = opts.isAliveFn || isPidAlive;
  const verifyTargetAliveFn = opts.verifyTargetAliveFn || isVerifiedTargetPidAlive;
  const killVerifiedFn = opts.killVerifiedFn || killVerifiedTestPid;

  const track = (pid, meta = {}) => {
    if (!Number.isInteger(pid) || pid <= 0) return;
    let posixStartToken = null;
    if (process.platform === 'linux' && !opts.skipPosixSnapshot) {
      try {
        posixStartToken = readPosixProcessTable().procs.get(pid)?.startToken ?? null;
      } catch {}
    }
    entries.set(pid, {
      pid,
      marker: meta.marker || '',
      expectedExe: meta.expectedExe || null,
      posixStartToken,
      dead: false,
    });
  };

  const markDead = (pid) => {
    const entry = entries.get(pid);
    if (entry) entry.dead = true;
  };

  const checkAlive = (pid) => {
    const entry = entries.get(pid);
    if (entry?.dead) return false;
    const alive = isAliveFn(pid);
    if (!alive && entry) entry.dead = true;
    return alive;
  };

  const isTargetAlive = (pid) => {
    if (!checkAlive(pid)) return false;
    const entry = entries.get(pid);
    if (!entry || !entry.marker) return true;
    const stillTarget = verifyTargetAliveFn(entry);
    if (!stillTarget) entry.dead = true;
    return stillTarget;
  };

  const getSurvivingPids = () => [...entries.values()].filter((e) => !e.dead).map((e) => e.pid);

  const cleanup = () => {
    const signaled = [];
    for (const entry of entries.values()) {
      if (entry.dead) continue;
      if (!isAliveFn(entry.pid)) {
        entry.dead = true;
        continue;
      }
      if (killVerifiedFn(entry)) {
        signaled.push(entry.pid);
      }
      entry.dead = true;
    }
    entries.clear();
    return signaled;
  };

  return { track, markDead, checkAlive, isTargetAlive, getSurvivingPids, cleanup };
}

async function waitUntil(predicate, timeoutMs = 5000, intervalMs = 40) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return true;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  return Boolean(await predicate());
}

async function waitForTrackedReap(tracker, pids, timeoutMs = 15000, intervalMs = 50) {
  const list = Array.isArray(pids) ? pids : [pids];
  const allFastDead = await waitUntil(() => list.every((pid) => !tracker.checkAlive(pid)), timeoutMs, intervalMs);
  if (allFastDead) return true;
  // Distinguish a genuine lingering orphan from Windows/Linux PID recycling under parallel test load
  return list.every((pid) => !tracker.isTargetAlive(pid));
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
  const tuiUrl = new URL('../../src/tui.js', import.meta.url).href;
  const ansiUrl = new URL('../../src/ansi.js', import.meta.url).href;
  const cfgUrl = new URL('../../src/config.js', import.meta.url).href;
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

  // #171: isPosixForegroundTty checks Linux /proc/self/stat tpgid and macOS python fallback
  assert.equal(isPosixForegroundTty({ platform: 'win32' }), true);
  assert.equal(isPosixForegroundTty({ platform: 'linux', isProcessStdin: false }), true);
  assert.equal(
    isPosixForegroundTty({
      platform: 'linux',
      isTTY: true,
      isProcessStdin: true,
      childPgid: 5050,
      fs: { readFileSync: () => '1000 (node) S 900 1000 900 34816 900 4194304\n' },
    }),
    false,
    'Backgrounded process whose tpgid belongs to the shell must return false'
  );
  assert.equal(
    isPosixForegroundTty({
      platform: 'linux',
      isTTY: true,
      isProcessStdin: true,
      childPgid: 5050,
      fs: { readFileSync: () => '1000 (node) S 900 1000 900 34816 5050 4194304\n' },
    }),
    true,
    'Active foreground handoff child pgrp must return true'
  );
  assert.equal(
    isPosixForegroundTty({
      platform: 'linux',
      isTTY: true,
      isProcessStdin: true,
      fs: { readFileSync: () => '1000 (node) S 1 1000 1000 0 -1 4194304\n' },
    }),
    true,
    'Non-controlling TTY (tpgid -1) must return true'
  );
  const psCalls = [];
  assert.equal(
    isPosixForegroundTty({
      platform: 'darwin',
      isTTY: true,
      isProcessStdin: true,
      pid: 4321,
      psBin: '/bin/ps',
      childPgid: 5050,
      spawnSync: (bin, args, opts) => {
        psCalls.push({ bin, args, opts });
        return { status: 0, stdout: '  4321  1000\n', error: null };
      },
    }),
    false,
    'macOS ps fallback with tpgid belonging to shell must return false without requiring Python'
  );
  assert.equal(psCalls.length, 1);
  assert.equal(psCalls[0].bin, '/bin/ps');
  assert.deepEqual(psCalls[0].args, ['-o', 'pgid=,tpgid=', '-p', '4321']);
  assert.equal(psCalls[0].opts.shell, false);
  assert.equal(
    isPosixForegroundTty({
      platform: 'darwin',
      isTTY: true,
      isProcessStdin: true,
      pid: 4321,
      psBin: '/bin/ps',
      childPgid: 5050,
      spawnSync: () => ({ status: 0, stdout: '  4321  5050\n', error: null }),
    }),
    true,
    'macOS ps fallback matching active handoff childPgid must return true'
  );
  assert.equal(
    isPosixForegroundTty({
      platform: 'darwin',
      isTTY: true,
      isProcessStdin: true,
      pid: 4321,
      psBin: '/bin/ps',
      failClosed: true,
      spawnSync: () => ({ status: null, error: new Error('ETIMEDOUT') }),
    }),
    false,
    'Failed/timed-out foreground probe must fail closed when failClosed is true'
  );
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
  // #431: the agent/grandchild fixtures below are force-killed; they must not write V8 coverage JSON
  t.after(disableV8CoverageForChildren());
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-w4-handoff-'));
  const testMarker = path.basename(tmpDir);
  const pidFile = path.join(tmpDir, 'grandchild.pid');
  const agentScript = path.join(tmpDir, 'agent-orphan.mjs');
  fs.writeFileSync(
    agentScript,
    `
import fs from 'node:fs';
import { spawn } from 'node:child_process';
const pidFile = process.argv[2];
const marker = process.argv[3];
const tmpPidFile = pidFile + '.tmp';
const grand = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)', '--', marker], {
  stdio: 'ignore',
  detached: false,
  windowsHide: true,
});
fs.writeFileSync(tmpPidFile, String(grand.pid), 'utf8');
fs.renameSync(tmpPidFile, pidFile);
setTimeout(() => process.exit(42), 150);
`,
    'utf8'
  );

  const tracker = createPidCleanupTracker();
  t.after(() => {
    tracker.cleanup();
    rmTemp(tmpDir);
  });

  const handoff = startInteractiveHandoff(
    { cmd: process.execPath },
    [agentScript, pidFile, testMarker],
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
  const grandchildPid = Number(fs.readFileSync(pidFile, 'utf8').trim());
  assert.ok(Number.isInteger(grandchildPid) && grandchildPid > 0);
  tracker.track(grandchildPid, { marker: testMarker, expectedExe: process.execPath });

  const reaped = await waitForTrackedReap(tracker, grandchildPid, 15000, 50);
  assert.equal(reaped, true, `Orphaned grandchild PID ${grandchildPid} must be reaped after agent exits`);
});

test('#87: live handoff reaps child and grandchild when parent is killed abruptly (SIGKILL / TerminateProcess)', async (t) => {
  // #431: the agent/grandchild fixtures below are force-killed; they must not write V8 coverage JSON
  t.after(disableV8CoverageForChildren());
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-w4-abrupt-'));
  const testMarker = path.basename(tmpDir);
  const stateFile = path.join(tmpDir, 'pids.json');
  const middleScript = path.join(tmpDir, 'sim-hm.mjs');
  const agentScript = path.join(tmpDir, 'long-agent.mjs');
  const handoffModuleUrl = new URL('../../src/tui/handoff.js', import.meta.url).href;

  fs.writeFileSync(
    agentScript,
    `
import fs from 'node:fs';
import { spawn } from 'node:child_process';
const stateFile = process.argv[2];
const marker = process.argv[3];
const tmpStateFile = stateFile + '.tmp';
const grand = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)', '--', marker], {
  stdio: 'ignore',
  detached: false,
  windowsHide: true,
});
fs.writeFileSync(tmpStateFile, JSON.stringify({ agentPid: process.pid, grandchildPid: grand.pid }), 'utf8');
fs.renameSync(tmpStateFile, stateFile);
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
  [${JSON.stringify(agentScript)}, ${JSON.stringify(stateFile)}, ${JSON.stringify(testMarker)}],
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
  let middleClosed = false;
  const tracker = createPidCleanupTracker();

  t.after(() => {
    tracker.cleanup();
    if (middleProc && !middleClosed && middleProc.exitCode === null && middleProc.signalCode === null) {
      try {
        middleProc.kill('SIGKILL');
      } catch {}
    }
    rmTemp(tmpDir);
  });

  if (!IS_WIN && !pythonBin) {
    // Without python3 supervisor on POSIX, abrupt SIGKILL of the parent cannot run JS finally handlers;
    // still verify explicit terminate() kills both child & grandchild in the dedicated process group.
    const handoff = startInteractiveHandoff({ cmd: process.execPath }, [agentScript, stateFile, testMarker], {
      stdio: ['ignore', 'ignore', 'ignore'],
    });
    const wrote = await waitUntil(() => fs.existsSync(stateFile), 15000, 40);
    assert.equal(wrote, true);
    const parsed = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    const agentPid = parsed.agentPid;
    const grandchildPid = parsed.grandchildPid;
    tracker.track(grandchildPid, { marker: testMarker, expectedExe: process.execPath });
    tracker.track(agentPid, { marker: testMarker, expectedExe: process.execPath });
    handoff.terminate();
    await handoff.promise;
    const allDead = await waitForTrackedReap(tracker, [agentPid, grandchildPid], 15000, 40);
    assert.equal(allDead, true);
    return;
  }

  middleProc = spawn(process.execPath, [middleScript], {
    stdio: ['ignore', 'ignore', 'pipe'],
    windowsHide: true,
    shell: false,
  });
  middleProc.once('close', () => {
    middleClosed = true;
  });

  const wrote = await waitUntil(() => fs.existsSync(stateFile), 25000, 50);
  assert.equal(wrote, true, 'Simulated hm process must spawn agent + grandchild and write state file');
  const parsed = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  const agentPid = parsed.agentPid;
  const grandchildPid = parsed.grandchildPid;
  tracker.track(grandchildPid, { marker: testMarker, expectedExe: process.execPath });
  tracker.track(agentPid, { marker: testMarker, expectedExe: process.execPath });
  assert.ok(tracker.checkAlive(agentPid), 'Agent should be alive before abrupt parent termination');
  assert.ok(tracker.checkAlive(grandchildPid), 'Grandchild should be alive before abrupt parent termination');

  // Give Job Object / PGID supervisor a brief beat to finish recording assignment before abrupt SIGKILL
  await new Promise((r) => setTimeout(r, 200));

  // Abruptly terminate simulated hm (untrapable SIGKILL / TerminateProcess!)
  middleProc.kill('SIGKILL');
  await new Promise((resolve) => middleProc.once('close', resolve));
  middleClosed = true;

  const allReaped = await waitForTrackedReap(tracker, [agentPid, grandchildPid], 15000, 50);
  assert.equal(
    allReaped,
    true,
    `Both agent (${agentPid}) and grandchild (${grandchildPid}) must terminate when parent dies abruptly`
  );
});

test('#87: POSIX PTY supervision restores foreground process group (tcsetpgrp) and termios after raw-mode SIGKILL crash', { skip: IS_WIN || !resolveTrustedPosixPython3() }, async (t) => {
  const pythonBin = resolveTrustedPosixPython3();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-w4-pty-'));
  const testMarker = path.basename(tmpDir);
  const resultFile = path.join(tmpDir, 'pty-result.json');
  const grandPidFile = path.join(tmpDir, 'grand.pid');
  const rawAgentPy = path.join(tmpDir, 'raw-crash-agent.py');
  const ptyHarnessPy = path.join(tmpDir, 'pty-harness.py');
  const nodeDriver = path.join(tmpDir, 'node-driver.mjs');
  const handoffModuleUrl = new URL('../../src/tui/handoff.js', import.meta.url).href;

  fs.writeFileSync(
    rawAgentPy,
    `
import os, signal, subprocess, sys, tty
grand_file = sys.argv[1]
info_file = sys.argv[2]
marker = sys.argv[3]
child_pgrp = os.getpgrp()
fg_pgrp = os.tcgetpgrp(0) if os.isatty(0) else -1
with open(info_file, 'w') as f:
    f.write(f'{child_pgrp},{fg_pgrp}')
p = subprocess.Popen([sys.executable, '-c', 'import time; time.sleep(60)', marker])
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
  [${JSON.stringify(rawAgentPy)}, ${JSON.stringify(grandPidFile)}, ${JSON.stringify(infoFile)}, ${JSON.stringify(testMarker)}],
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
    def normalize_termios(attrs):
        # Mask off kernel-managed BSD/macOS PENDIN (0x20000000) set by XNU on ~ICANON->ICANON transitions.
        pendin = getattr(termios, 'PENDIN', 0)
        return [attrs[0], attrs[1], attrs[2], attrs[3] & ~pendin, attrs[4], attrs[5], attrs[6]]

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
            'termiosMatched': normalize_termios(orig_termios) == normalize_termios(after_termios),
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

  const tracker = createPidCleanupTracker();
  t.after(() => {
    tracker.cleanup();
    rmTemp(tmpDir);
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

  const grandPid = Number(fs.readFileSync(grandPidFile, 'utf8').trim());
  assert.ok(Number.isInteger(grandPid) && grandPid > 0);
  tracker.track(grandPid, { marker: testMarker });
  const reaped = await waitForTrackedReap(tracker, grandPid, 15000, 40);
  assert.equal(reaped, true, `Grandchild ${grandPid} spawned in PTY session must be reaped`);
});

test('#171: POSIX PTY Ctrl+Z suspends whole hm job with cooked termios and visible cursor, bg re-stops via SIGTTOU without stealing TTY, and fg resumes agent with restored termios', { skip: IS_WIN || !resolveTrustedPosixPython3() }, async (t) => {
  const pythonBin = resolveTrustedPosixPython3();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-171-sigtstp-'));
  const resultFile = path.join(tmpDir, 'result.json');
  const agentInfoFile = path.join(tmpDir, 'agent-info.json');
  const driverFgFile = path.join(tmpDir, 'driver-fg.txt');
  const ready1File = path.join(tmpDir, 'ready1');
  const ready2File = path.join(tmpDir, 'ready2');
  const agentPy = path.join(tmpDir, 'agent.py');
  const nodeDriver = path.join(tmpDir, 'node-driver.mjs');
  const ptyHarnessPy = path.join(tmpDir, 'pty-harness.py');
  const handoffModuleUrl = new URL('../../src/tui/handoff.js', import.meta.url).href;

  fs.writeFileSync(
    agentPy,
    `
import json, os, signal, sys, termios

ready1_file, ready2_file, info_file = sys.argv[1:4]
cont_count = 0

def on_cont(_signum, _frame):
    global cont_count
    cont_count += 1

signal.signal(signal.SIGCONT, on_cont)

# Enter cbreak/noecho mode while preserving ISIG so real Ctrl+Z (0x1a) generates SIGTSTP
agent_attrs = termios.tcgetattr(0)
agent_attrs[3] = (agent_attrs[3] & ~(termios.ICANON | termios.ECHO)) | termios.ISIG
agent_attrs[6][termios.VMIN] = 1
agent_attrs[6][termios.VTIME] = 0
termios.tcsetattr(0, termios.TCSANOW, agent_attrs)
expected_attrs = termios.tcgetattr(0)
agent_pgrp = os.getpgrp()

def write_atomic(path, text):
    tmp = path + '.tmp'
    with open(tmp, 'w') as f:
        f.write(text)
    os.replace(tmp, path)

os.write(1, b'\\x1b[?25l')
write_atomic(ready1_file, str(agent_pgrp))

b1 = os.read(0, 1)
fg_after_fg1 = os.tcgetpgrp(0)
termios_after_fg1_matched = (termios.tcgetattr(0) == expected_attrs)

write_atomic(ready2_file, 'ready2')

b2 = os.read(0, 1)
fg_after_fg2 = os.tcgetpgrp(0)
termios_after_fg2_matched = (termios.tcgetattr(0) == expected_attrs)

with open(info_file, 'w') as f:
    json.dump({
        'agentPgrp': agent_pgrp,
        'contCount': cont_count,
        'byte1': b1.decode('latin1'),
        'byte2': b2.decode('latin1'),
        'fgAfterFg1': fg_after_fg1,
        'termiosAfterFg1Matched': termios_after_fg1_matched,
        'fgAfterFg2': fg_after_fg2,
        'termiosAfterFg2Matched': termios_after_fg2_matched,
    }, f)
`,
    'utf8'
  );

  fs.writeFileSync(
    nodeDriver,
    `
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import { startInteractiveHandoff } from ${JSON.stringify(handoffModuleUrl)};
const handoff = startInteractiveHandoff(
  { cmd: ${JSON.stringify(pythonBin)} },
  [${JSON.stringify(agentPy)}, ${JSON.stringify(ready1File)}, ${JSON.stringify(ready2File)}, ${JSON.stringify(agentInfoFile)}],
  { isTTY: true, isProcessStdin: true, pythonBin: ${JSON.stringify(pythonBin)} }
);
const res = await handoff.promise;
const fgProbe = spawnSync(${JSON.stringify(pythonBin)}, ['-I', '-c', 'import os; print(os.tcgetpgrp(0))'], {
  stdio: ['inherit', 'pipe', 'ignore'],
  encoding: 'utf8',
  shell: false,
});
fs.writeFileSync(${JSON.stringify(driverFgFile)}, (fgProbe.stdout || '').trim(), 'utf8');
process.exit(res.error ? 2 : (res.status ?? 3));
`,
    'utf8'
  );

  fs.writeFileSync(
    ptyHarnessPy,
    `
import json, os, pty, select, signal, sys, termios, time

result_file, ready1_file, ready2_file, node_bin, driver = sys.argv[1:6]
ctrl_r, ctrl_w = os.pipe()

def wait_file(path, timeout=10.0):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if os.path.exists(path) and os.path.getsize(path) > 0:
            return True
        time.sleep(0.02)
    return False

def wait_stop(pid, pinned=None, timeout=10.0):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        wpid, st = os.waitpid(pid, os.WNOHANG | os.WUNTRACED)
        if wpid == pid:
            if pinned is not None and not os.WIFSTOPPED(st):
                pinned.discard(pid)
            return st
        time.sleep(0.02)
    return None

pid, master_fd = pty.fork()
if pid == 0:
    os.close(ctrl_r)
    for sig_name in ('SIGTTOU', 'SIGTTIN', 'SIGTSTP'):
        signal.signal(getattr(signal, sig_name), signal.SIG_IGN)
    shell_pgrp = os.getpgrp()
    # Ensure standard cooked mode with ISIG and VSUSP=Ctrl+Z
    shell_termios = termios.tcgetattr(0)
    shell_termios[3] |= (termios.ICANON | termios.ECHO | termios.ISIG)
    shell_termios[6][termios.VSUSP] = b'\\x1a'
    termios.tcsetattr(0, termios.TCSANOW, shell_termios)
    shell_termios = termios.tcgetattr(0)

    hm_pid = os.fork()
    if hm_pid == 0:
        os.close(ctrl_w)
        for sig_name in ('SIGTTOU', 'SIGTTIN', 'SIGTSTP'):
            signal.signal(getattr(signal, sig_name), signal.SIG_DFL)
        os.setpgid(0, 0)
        os.execv(node_bin, [node_bin, driver])
        os._exit(127)

    try:
        os.setpgid(hm_pid, hm_pid)
    except OSError:
        pass
    os.tcsetpgrp(0, hm_pid)

    agent_pgrp = None
    pinned_hm = {hm_pid}
    def normalize_termios(attrs):
        # Mask off kernel-managed BSD/macOS PENDIN (0x20000000) set by XNU on ~ICANON->ICANON transitions.
        pendin = getattr(termios, 'PENDIN', 0)
        return [attrs[0], attrs[1], attrs[2], attrs[3] & ~pendin, attrs[4], attrs[5], attrs[6]]

    res = {'error': None}
    try:
        if not wait_file(ready1_file):
            raise RuntimeError('timed out waiting for agent ready1')
        agent_pgrp = int(open(ready1_file).read().strip())
        res['shellPgrp'] = shell_pgrp
        res['hmPgrp'] = hm_pid
        res['agentPgrp'] = agent_pgrp

        # Cycle 1: send real Ctrl+Z (0x1a) via PTY master
        os.write(ctrl_w, b'Z1\\n')
        st1 = wait_stop(hm_pid, pinned_hm)
        if st1 is None:
            raise RuntimeError('hm job did not stop on Ctrl+Z (terminal frozen)')
        res['stopped1'] = os.WIFSTOPPED(st1)
        res['stopSig1'] = os.WSTOPSIG(st1) if os.WIFSTOPPED(st1) else None
        res['fgOnStop1'] = os.tcgetpgrp(0)
        res['termiosOnStop1Matched'] = (normalize_termios(termios.tcgetattr(0)) == normalize_termios(shell_termios))

        # Shell reclaims terminal for prompt, then runs fg
        os.tcsetpgrp(0, shell_pgrp)
        os.tcsetpgrp(0, hm_pid)
        os.killpg(hm_pid, signal.SIGCONT)

        # Wait for supervisor to hand foreground back to agent before writing 'x'
        deadline = time.monotonic() + 10.0
        while time.monotonic() < deadline and os.tcgetpgrp(0) != agent_pgrp:
            time.sleep(0.02)
        if os.tcgetpgrp(0) != agent_pgrp:
            raise RuntimeError('supervisor did not restore agent foreground pgrp after fg #1')
        os.write(ctrl_w, b'X\\n')

        if not wait_file(ready2_file):
            raise RuntimeError('timed out waiting for agent ready2 after fg')

        # Cycle 2: send second Ctrl+Z, then bg -> supervisor re-stops hm via SIGTTIN without stealing TTY -> fg
        os.write(ctrl_w, b'Z2\\n')
        st2 = wait_stop(hm_pid, pinned_hm)
        if st2 is None:
            raise RuntimeError('hm job did not stop on second Ctrl+Z')
        res['stopped2'] = os.WIFSTOPPED(st2)
        res['stopSig2'] = os.WSTOPSIG(st2) if os.WIFSTOPPED(st2) else None

        # Shell reclaims terminal and runs bg (SIGCONT without tcsetpgrp)
        os.tcsetpgrp(0, shell_pgrp)
        os.killpg(hm_pid, signal.SIGCONT)

        st_bg = wait_stop(hm_pid, pinned_hm)
        if st_bg is None:
            raise RuntimeError('backgrounded hm job did not stop on SIGTTIN')
        res['stoppedBg'] = os.WIFSTOPPED(st_bg)
        res['stopSigBg'] = os.WSTOPSIG(st_bg) if os.WIFSTOPPED(st_bg) else None
        res['fgAfterBgStop'] = os.tcgetpgrp(0)
        res['termiosAfterBgStopMatched'] = (normalize_termios(termios.tcgetattr(0)) == normalize_termios(shell_termios))

        # Now fg from backgrounded SIGTTIN stop
        os.tcsetpgrp(0, hm_pid)
        os.killpg(hm_pid, signal.SIGCONT)
        deadline = time.monotonic() + 10.0
        while time.monotonic() < deadline and os.tcgetpgrp(0) != agent_pgrp:
            time.sleep(0.02)
        if os.tcgetpgrp(0) != agent_pgrp:
            raise RuntimeError('supervisor did not restore agent foreground pgrp after fg #2')
        os.write(ctrl_w, b'Y\\n')

        st_exit = wait_stop(hm_pid, pinned_hm)
        if st_exit is None:
            raise RuntimeError('hm job did not exit after final fg')
        res['exited'] = os.WIFEXITED(st_exit)
        res['exitCode'] = os.WEXITSTATUS(st_exit) if os.WIFEXITED(st_exit) else None
        res['afterTermiosMatched'] = (normalize_termios(termios.tcgetattr(0)) == normalize_termios(shell_termios))
    except Exception as exc:
        res['error'] = str(exc)
        for hm_child in list(pinned_hm):
            try:
                os.killpg(hm_child, signal.SIGKILL)
            except OSError:
                pass
            try:
                os.waitpid(hm_child, 0)
            except ChildProcessError:
                pass
    finally:
        os.close(ctrl_w)
        with open(result_file, 'w') as f:
            json.dump(res, f)
    os._exit(0 if not res['error'] else 1)

os.close(ctrl_w)
ctrl_buf = b''
pty_out = b''
watch_fds = [master_fd, ctrl_r]
while True:
    rlist, _, _ = select.select(watch_fds, [], [], 0.2)
    if master_fd in rlist:
        try:
            data = os.read(master_fd, 4096)
            if not data:
                break
            pty_out += data
        except OSError:
            break
    if ctrl_r in rlist:
        chunk = os.read(ctrl_r, 64)
        if not chunk:
            watch_fds.remove(ctrl_r)
        else:
            ctrl_buf += chunk
            while b'\\n' in ctrl_buf:
                cmd, ctrl_buf = ctrl_buf.split(b'\\n', 1)
                if cmd in (b'Z1', b'Z2'):
                    os.write(master_fd, b'\\x1a')
                elif cmd == b'X':
                    os.write(master_fd, b'x')
                elif cmd == b'Y':
                    os.write(master_fd, b'y')
    wpid, st = os.waitpid(pid, os.WNOHANG)
    if wpid == pid:
        break

try:
    os.close(ctrl_r)
except OSError:
    pass
try:
    os.waitpid(pid, 0)
except ChildProcessError:
    pass
os.close(master_fd)
if os.path.exists(result_file):
    try:
        r = json.load(open(result_file))
        r['cursorRestoredOnSuspend'] = (b'\\x1b[?25h' in pty_out)
        json.dump(r, open(result_file, 'w'))
    except Exception:
        pass
`,
    'utf8'
  );

  t.after(() => {
    rmTemp(tmpDir);
  });

  const run = spawnSync(
    pythonBin,
    [ptyHarnessPy, resultFile, ready1File, ready2File, process.execPath, nodeDriver],
    {
      encoding: 'utf8',
      timeout: 20000,
      shell: false,
    }
  );
  assert.equal(fs.existsSync(resultFile), true, `Expected PTY result JSON (stderr: ${run.stderr || run.error?.message})`);
  const res = JSON.parse(fs.readFileSync(resultFile, 'utf8'));
  assert.equal(res.error, null, `PTY job-control harness failed: ${res.error}`);
  assert.equal(run.status, 0, `PTY harness exited ${run.status}: ${run.stderr}`);

  // Verify Ctrl+Z suspended the whole hm job with cooked termios and visible cursor
  assert.equal(res.stopped1, true, 'hm job must stop on Ctrl+Z so parent shell regains control');
  assert.equal(res.stopSig1, os.constants.signals.SIGTSTP, 'Stop signal must be SIGTSTP');
  assert.equal(res.fgOnStop1, res.hmPgrp, 'Foreground pgrp must return to hm job pgrp on Ctrl+Z');
  assert.equal(res.termiosOnStop1Matched, true, 'Cooked shell termios must be restored while suspended');
  assert.equal(res.cursorRestoredOnSuspend, true, 'Cursor visibility must be restored before exposing shell prompt');

  // Verify second Ctrl+Z -> bg re-stops hm via kernel SIGTTOU without stealing shell TTY
  assert.equal(res.stopped2, true, 'hm job must stop on second Ctrl+Z');
  assert.equal(res.stopSig2, os.constants.signals.SIGTSTP);
  assert.equal(res.stoppedBg, true, 'bg on interactive handoff must immediately re-stop hm job via SIGTTOU');
  assert.equal(res.stopSigBg, os.constants.signals.SIGTTOU);
  assert.equal(res.fgAfterBgStop, res.shellPgrp, 'bg must never steal foreground TTY from shell');
  assert.equal(res.termiosAfterBgStopMatched, true, 'bg must not corrupt shell termios');

  // Verify clean exit & final terminal restoration
  assert.equal(res.exited, true, 'hm job must exit cleanly after final fg');
  assert.equal(res.exitCode, 0, 'hm driver must exit with code 0');
  assert.equal(fs.existsSync(driverFgFile), true, 'Expected driver foreground pgrp capture before exit');
  assert.equal(Number(fs.readFileSync(driverFgFile, 'utf8').trim()), res.hmPgrp, 'Foreground pgrp must be restored to hm pgrp before hm exits');
  assert.equal(res.afterTermiosMatched, true, 'Shell termios must be restored on exit');

  // Verify agent received SIGCONT, got its foreground pgrp & custom termios restored, and read input
  assert.equal(fs.existsSync(agentInfoFile), true, 'Expected agent info JSON');
  const agentInfo = JSON.parse(fs.readFileSync(agentInfoFile, 'utf8'));
  assert.equal(agentInfo.contCount, 2, `Agent must only be resumed on fg (not bg), got ${agentInfo.contCount}`);
  assert.equal(agentInfo.byte1, 'x', 'Agent must read live input after first fg');
  assert.equal(agentInfo.byte2, 'y', 'Agent must read live input after bg -> SIGTTIN -> fg');
  assert.equal(agentInfo.fgAfterFg1, agentInfo.agentPgrp, 'Agent pgrp must own foreground after first fg');
  assert.equal(agentInfo.termiosAfterFg1Matched, true, 'Agent termios must be restored after first fg');
  assert.equal(agentInfo.fgAfterFg2, agentInfo.agentPgrp, 'Agent pgrp must own foreground after second fg');
  assert.equal(agentInfo.termiosAfterFg2Matched, true, 'Agent termios must be restored after second fg');
});

test('#171: POSIX PTY suspended job terminates agent cleanly on kill %1 without touching shell TTY and defers dead-agent return until fg', { skip: IS_WIN || !resolveTrustedPosixPython3() }, async (t) => {
  const pythonBin = resolveTrustedPosixPython3();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-171-suspend-edge-'));
  const testMarker = path.basename(tmpDir);
  const resultFile = path.join(tmpDir, 'result.json');
  const readyAFile = path.join(tmpDir, 'ready-a.json');
  const readyBFile = path.join(tmpDir, 'ready-b.json');
  const driverAStateFile = path.join(tmpDir, 'driver-a-state.json');
  const driverBFgFile = path.join(tmpDir, 'driver-b-fg.txt');
  const agentPy = path.join(tmpDir, 'agent-sleep.py');
  const nodeDriver = path.join(tmpDir, 'node-driver.mjs');
  const ptyHarnessPy = path.join(tmpDir, 'pty-edge-harness.py');
  const handoffModuleUrl = new URL('../../src/tui/handoff.js', import.meta.url).href;
  const inputModuleUrl = new URL('../../src/tui/input.js', import.meta.url).href;

  fs.writeFileSync(
    agentPy,
    `
import json, os, subprocess, sys, termios, time

ready_file, marker = sys.argv[1:3]
attrs = termios.tcgetattr(0)
attrs[3] = (attrs[3] & ~(termios.ICANON | termios.ECHO)) | termios.ISIG
termios.tcsetattr(0, termios.TCSANOW, attrs)
grand = subprocess.Popen([sys.executable, '-c', 'import time; time.sleep(60)', marker])
tmp = ready_file + '.tmp'
with open(tmp, 'w') as f:
    json.dump({'agentPgrp': os.getpgrp(), 'grandPid': grand.pid}, f)
os.replace(tmp, ready_file)
time.sleep(60)
`,
    'utf8'
  );

  fs.writeFileSync(
    nodeDriver,
    `
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import {
  capturePosixTermios,
  isPosixForegroundTty,
  restorePosixTermios,
  startInteractiveHandoff,
} from ${JSON.stringify(handoffModuleUrl)};
import { installTerminalSafetyHooks } from ${JSON.stringify(inputModuleUrl)};

const readyFile = process.argv[2];
const fgFile = process.argv[3] || '';
const stateOutFile = process.argv[4] || '';
let savedTermios = capturePosixTermios({ isTTY: true, isProcessStdin: true });
const capturedTermios = typeof savedTermios === 'string' && savedTermios.length > 0;
let restoreCalled = false;
let activeHandoff = null;

// Exercise the production SIGTERM shutdown hook (same post-terminate foreground gate as runTui exitAltScreen)
const uninstall = installTerminalSafetyHooks(() => {
  const handoffRelinquished = Boolean(activeHandoff?.isTtyRelinquished?.());
  if (activeHandoff) {
    try {
      activeHandoff.terminate();
    } catch {}
  }
  activeHandoff = null;
  const skipTty =
    handoffRelinquished ||
    !isPosixForegroundTty({ isTTY: true, isProcessStdin: true, failClosed: true });
  if (skipTty) {
    savedTermios = null;
  } else if (savedTermios !== null) {
    const mode = savedTermios || 'sane';
    savedTermios = null;
    restoreCalled = true;
    restorePosixTermios(mode, { isTTY: true });
  }
  if (stateOutFile) {
    fs.writeFileSync(stateOutFile, JSON.stringify({ capturedTermios, handoffRelinquished, restoreCalled, skipTty }), 'utf8');
  }
  return { skipTty };
});

const handoff = startInteractiveHandoff(
  { cmd: ${JSON.stringify(pythonBin)} },
  [${JSON.stringify(agentPy)}, readyFile, ${JSON.stringify(testMarker)}],
  { isTTY: true, isProcessStdin: true, pythonBin: ${JSON.stringify(pythonBin)} }
);
activeHandoff = handoff;
const res = await handoff.promise;
activeHandoff = null;
uninstall();
if (fgFile) {
  const fgProbe = spawnSync(${JSON.stringify(pythonBin)}, ['-I', '-c', 'import os; print(os.tcgetpgrp(0))'], {
    stdio: ['inherit', 'pipe', 'ignore'],
    encoding: 'utf8',
    shell: false,
  });
  fs.writeFileSync(fgFile, (fgProbe.stdout || '').trim(), 'utf8');
}
process.exit(res.signal === 'SIGKILL' ? 0 : 1);
`,
    'utf8'
  );

  fs.writeFileSync(
    ptyHarnessPy,
    `
import json, os, pty, select, signal, sys, termios, time

result_file, ready_a, ready_b, driver_a_state, driver_b_fg, node_bin, driver = sys.argv[1:8]
ctrl_r, ctrl_w = os.pipe()

def wait_file(path, timeout=10.0):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if os.path.exists(path) and os.path.getsize(path) > 0:
            return True
        time.sleep(0.02)
    return False

def wait_stop(pid, pinned=None, timeout=10.0):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        wpid, st = os.waitpid(pid, os.WNOHANG | os.WUNTRACED)
        if wpid == pid:
            if pinned is not None and not os.WIFSTOPPED(st):
                pinned.discard(pid)
            return st
        time.sleep(0.02)
    return None

def pid_running(target_pid):
    if target_pid <= 0:
        return False
    if sys.platform.startswith('linux'):
        try:
            stat = open(f'/proc/{target_pid}/stat', 'r', encoding='utf-8', errors='replace').read()
            rparen = stat.rfind(')')
            if rparen != -1:
                state = stat[rparen + 2:].strip()[:1]
                if state in ('Z', 'X'):
                    return False
        except FileNotFoundError:
            return False
        except OSError:
            pass
    try:
        os.kill(target_pid, 0)
        return True
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    except OSError:
        return False

def spawn_hm(ready_path, fg_path='', state_path=''):
    hm_pid = os.fork()
    if hm_pid == 0:
        os.close(ctrl_w)
        for sig_name in ('SIGTTOU', 'SIGTTIN', 'SIGTSTP'):
            signal.signal(getattr(signal, sig_name), signal.SIG_DFL)
        os.setpgid(0, 0)
        os.execv(node_bin, [node_bin, driver, ready_path, fg_path, state_path])
        os._exit(127)
    try:
        os.setpgid(hm_pid, hm_pid)
    except OSError:
        pass
    os.tcsetpgrp(0, hm_pid)
    return hm_pid

pid, master_fd = pty.fork()
if pid == 0:
    os.close(ctrl_r)
    for sig_name in ('SIGTTOU', 'SIGTTIN', 'SIGTSTP'):
        signal.signal(getattr(signal, sig_name), signal.SIG_IGN)
    shell_pgrp = os.getpgrp()
    shell_termios = termios.tcgetattr(0)
    shell_termios[3] |= (termios.ICANON | termios.ECHO | termios.ISIG)
    shell_termios[6][termios.VSUSP] = b'\\x1a'
    termios.tcsetattr(0, termios.TCSANOW, shell_termios)
    shell_termios = termios.tcgetattr(0)

    def normalize_termios(attrs):
        # Mask off kernel-managed BSD/macOS PENDIN (0x20000000) set by XNU on ~ICANON->ICANON transitions.
        pendin = getattr(termios, 'PENDIN', 0)
        return [attrs[0], attrs[1], attrs[2], attrs[3] & ~pendin, attrs[4], attrs[5], attrs[6]]

    res = {'error': None}
    pinned_hm_children = set()
    try:
        # Part A: Ctrl+Z -> kill %1 (SIGTERM + SIGCONT) against suspended hm job -> reaps agent + grandchild without touching shell TTY
        hm_a = spawn_hm(ready_a, '', driver_a_state)
        pinned_hm_children.add(hm_a)
        if not wait_file(ready_a):
            raise RuntimeError('timed out waiting for ready_a')
        info_a = json.load(open(ready_a))
        agent_a = info_a['agentPgrp']
        grand_a = info_a['grandPid']
        res['grandPidA'] = grand_a

        os.write(ctrl_w, b'Z\\n')
        st_a = wait_stop(hm_a, pinned_hm_children)
        if st_a is None or not os.WIFSTOPPED(st_a):
            raise RuntimeError('Part A: hm did not stop on Ctrl+Z')
        os.tcsetpgrp(0, shell_pgrp)
        # Mutate an observable shell termios flag after reclaiming the PTY so we verify
        # suspended termination cleanup does not overwrite live shell settings with stale orig_termios.
        mutated_shell_termios = termios.tcgetattr(0)
        mutated_shell_termios[3] ^= termios.NOFLSH
        termios.tcsetattr(0, termios.TCSANOW, mutated_shell_termios)
        mutated_shell_termios = termios.tcgetattr(0)

        os.killpg(hm_a, signal.SIGTERM)
        os.killpg(hm_a, signal.SIGCONT)
        st_a_done = wait_stop(hm_a, pinned_hm_children)
        if st_a_done is None or os.WIFSTOPPED(st_a_done):
            raise RuntimeError('Part A: hm did not terminate on kill %1')

        deadline = time.monotonic() + 5.0
        while time.monotonic() < deadline and (pid_running(agent_a) or pid_running(grand_a)):
            time.sleep(0.03)
        res['partAStopSig'] = os.WSTOPSIG(st_a) if os.WIFSTOPPED(st_a) else None
        res['partAReaped'] = (not pid_running(agent_a)) and (not pid_running(grand_a))
        res['partAShellFgPreserved'] = (os.tcgetpgrp(0) == shell_pgrp)
        after_a_termios = termios.tcgetattr(0)
        res['partAShellTermiosPreserved'] = (normalize_termios(after_a_termios) == normalize_termios(mutated_shell_termios))
        res['partAMutatedFlags'] = mutated_shell_termios[:6]
        res['partAAfterFlags'] = after_a_termios[:6]
        res['partADoneStatus'] = {
            'exited': os.WIFEXITED(st_a_done),
            'code': os.WEXITSTATUS(st_a_done) if os.WIFEXITED(st_a_done) else None,
            'signaled': os.WIFSIGNALED(st_a_done),
            'sig': os.WTERMSIG(st_a_done) if os.WIFSIGNALED(st_a_done) else None,
        }

        # Restore baseline shell_termios before Part B and re-snapshot kernel-applied flags (macOS PENDIN)
        termios.tcsetattr(0, termios.TCSAFLUSH, shell_termios)
        shell_termios = termios.tcgetattr(0)
        res['partBShellFlags'] = shell_termios[:6]
        res['partBRestoredFlags'] = shell_termios[:6]

        # Part B: Ctrl+Z -> agent killed externally while suspended -> bg must NOT exit hm -> fg exits cleanly
        hm_b = spawn_hm(ready_b, driver_b_fg)
        pinned_hm_children.add(hm_b)
        res['hmPgrpB'] = hm_b
        if not wait_file(ready_b):
            raise RuntimeError('timed out waiting for ready_b')
        info_b = json.load(open(ready_b))
        agent_b = info_b['agentPgrp']
        grand_b = info_b['grandPid']
        res['grandPidB'] = grand_b

        os.write(ctrl_w, b'Z\\n')
        st_b1 = wait_stop(hm_b, pinned_hm_children)
        if st_b1 is None or not os.WIFSTOPPED(st_b1):
            raise RuntimeError('Part B: hm did not stop on Ctrl+Z')
        os.tcsetpgrp(0, shell_pgrp)
        res['partBStop1Flags'] = termios.tcgetattr(0)[:6]

        # Externally kill the stopped agent while hm is suspended (agent_b is pinned as supervisor child)
        os.killpg(agent_b, signal.SIGKILL)
        time.sleep(0.15)

        # Shell runs bg: hm must stop with SIGTTIN instead of exiting over the shell prompt
        os.killpg(hm_b, signal.SIGCONT)
        st_b_bg = wait_stop(hm_b, pinned_hm_children)
        if st_b_bg is None:
            raise RuntimeError('Part B: hm did not stop on bg after external agent death')
        res['partBStoppedOnBg'] = os.WIFSTOPPED(st_b_bg)
        res['partBStopSigBg'] = os.WSTOPSIG(st_b_bg) if os.WIFSTOPPED(st_b_bg) else None
        res['partBFgAfterBg'] = (os.tcgetpgrp(0) == shell_pgrp)
        after_b_bg = termios.tcgetattr(0)
        res['partBTermiosAfterBg'] = (normalize_termios(after_b_bg) == normalize_termios(shell_termios))
        res['partBBgFlags'] = after_b_bg[:6]
        res['partBCcDiff'] = [i for i in range(len(shell_termios[6])) if after_b_bg[6][i] != shell_termios[6][i]]

        # Shell runs fg: hm now receives SIGKILL exit cleanly in foreground
        os.tcsetpgrp(0, hm_b)
        os.killpg(hm_b, signal.SIGCONT)
        st_b_exit = wait_stop(hm_b, pinned_hm_children)
        if st_b_exit is None:
            raise RuntimeError('Part B: hm did not exit on fg after external agent death')
        res['partBExitedOnFg'] = os.WIFEXITED(st_b_exit)
        res['partBExitCode'] = os.WEXITSTATUS(st_b_exit) if os.WIFEXITED(st_b_exit) else None
        res['partBAfterTermios'] = (normalize_termios(termios.tcgetattr(0)) == normalize_termios(shell_termios))
    except Exception as exc:
        res['error'] = str(exc)
        for hm_child in list(pinned_hm_children):
            try:
                os.killpg(hm_child, signal.SIGKILL)
            except OSError:
                pass
            try:
                os.waitpid(hm_child, 0)
            except ChildProcessError:
                pass
    finally:
        os.close(ctrl_w)
        with open(result_file, 'w') as f:
            json.dump(res, f)
    os._exit(0 if not res['error'] else 1)

os.close(ctrl_w)
ctrl_buf = b''
watch_fds = [master_fd, ctrl_r]
while True:
    rlist, _, _ = select.select(watch_fds, [], [], 0.2)
    if master_fd in rlist:
        try:
            data = os.read(master_fd, 4096)
            if not data:
                break
        except OSError:
            break
    if ctrl_r in rlist:
        chunk = os.read(ctrl_r, 64)
        if not chunk:
            watch_fds.remove(ctrl_r)
        else:
            ctrl_buf += chunk
            while b'\\n' in ctrl_buf:
                cmd, ctrl_buf = ctrl_buf.split(b'\\n', 1)
                if cmd == b'Z':
                    os.write(master_fd, b'\\x1a')
    wpid, _ = os.waitpid(pid, os.WNOHANG)
    if wpid == pid:
        break

try:
    os.close(ctrl_r)
except OSError:
    pass
try:
    os.waitpid(pid, 0)
except ChildProcessError:
    pass
os.close(master_fd)
`,
    'utf8'
  );

  const tracker = createPidCleanupTracker();
  t.after(() => {
    tracker.cleanup();
    rmTemp(tmpDir);
  });

  const run = spawnSync(
    pythonBin,
    [ptyHarnessPy, resultFile, readyAFile, readyBFile, driverAStateFile, driverBFgFile, process.execPath, nodeDriver],
    {
      encoding: 'utf8',
      timeout: 20000,
      shell: false,
    }
  );
  assert.equal(fs.existsSync(resultFile), true, `Expected edge PTY result JSON (stderr: ${run.stderr || run.error?.message})`);
  const res = JSON.parse(fs.readFileSync(resultFile, 'utf8'));
  if (Number.isInteger(res.grandPidA)) tracker.track(res.grandPidA, { marker: testMarker });
  if (Number.isInteger(res.grandPidB)) tracker.track(res.grandPidB, { marker: testMarker });

  assert.equal(res.error, null, `Edge PTY harness failed: ${res.error}`);
  assert.equal(run.status, 0, `Edge PTY harness exited ${run.status}: ${run.stderr}`);

  // Part A assertions: kill %1 (SIGTERM + SIGCONT) reaps suspended agent + grandchild without touching shell TTY
  const driverAStateRaw = fs.existsSync(driverAStateFile) ? fs.readFileSync(driverAStateFile, 'utf8') : 'missing';
  assert.equal(res.partAReaped, true, 'Supervisor must reap suspended agent group on kill %1');
  assert.equal(res.partAShellFgPreserved, true, 'kill %1 cleanup must not steal shell foreground TTY');
  assert.equal(
    res.partAShellTermiosPreserved,
    true,
    `kill %1 cleanup must not overwrite shell termios (stopSig=${res.partAStopSig}, done=${JSON.stringify(res.partADoneStatus)}, mutated=${JSON.stringify(res.partAMutatedFlags)}, after=${JSON.stringify(res.partAAfterFlags)}, driverAState=${driverAStateRaw})`
  );
  assert.equal(fs.existsSync(driverAStateFile), true, 'Expected Part A shutdown hook state');
  const driverAState = JSON.parse(driverAStateRaw);
  assert.equal(driverAState.capturedTermios, true, 'Part A must have captured a real termios snapshot before handoff');
  assert.equal(driverAState.skipTty, true, 'Part A shutdown hook must detect shell owns TTY and skip TTY mutation');
  assert.equal(driverAState.restoreCalled, false, 'Part A shutdown hook must not invoke restorePosixTermios over shell');

  // Part B assertions: dead agent while suspended does not return hm to TUI on bg; returns cleanly on fg
  assert.equal(res.partBStoppedOnBg, true, 'bg after external agent death must stop hm rather than returning to TUI over shell');
  assert.equal(res.partBStopSigBg, os.constants.signals.SIGTTOU);
  assert.equal(res.partBFgAfterBg, true, 'Shell must retain foreground TTY after bg');
  assert.equal(
    res.partBTermiosAfterBg,
    true,
    `Shell termios must remain intact after bg (shell=${JSON.stringify(res.partBShellFlags)}, restored=${JSON.stringify(res.partBRestoredFlags)}, stop1=${JSON.stringify(res.partBStop1Flags)}, bg=${JSON.stringify(res.partBBgFlags)}, ccDiff=${JSON.stringify(res.partBCcDiff)})`
  );
  assert.equal(res.partBExitedOnFg, true, 'hm must complete handoff cleanly once foregrounded via fg');
  assert.equal(res.partBExitCode, 0, 'hm must observe agent SIGKILL status after fg');
  assert.equal(fs.existsSync(driverBFgFile), true, 'Expected Part B driver foreground pgrp capture before exit');
  assert.equal(Number(fs.readFileSync(driverBFgFile, 'utf8').trim()), res.hmPgrpB, 'Foreground pgrp must remain hm pgrp before Part B hm exits');
  assert.equal(res.partBAfterTermios, true, 'Shell termios must be restored on exit');
});

test('#171: POSIX PTY Ctrl+Z in session-leader (no job-control shell) resumes agent immediately without freezing', { skip: IS_WIN || !resolveTrustedPosixPython3() }, async (t) => {
  const pythonBin = resolveTrustedPosixPython3();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-171-orphan-'));
  const resultFile = path.join(tmpDir, 'result.json');
  const readyFile = path.join(tmpDir, 'ready');
  const contFile = path.join(tmpDir, 'cont');
  const agentInfoFile = path.join(tmpDir, 'agent-info.json');
  const agentPy = path.join(tmpDir, 'agent-orphan.py');
  const nodeDriver = path.join(tmpDir, 'node-driver.mjs');
  const ptyHarnessPy = path.join(tmpDir, 'pty-orphan-harness.py');
  const handoffModuleUrl = new URL('../../src/tui/handoff.js', import.meta.url).href;

  fs.writeFileSync(
    agentPy,
    `
import json, os, signal, sys, termios

ready_file, cont_file, info_file = sys.argv[1:4]
cont_count = 0

def on_cont(_signum, _frame):
    global cont_count
    cont_count += 1
    fd = os.open(cont_file, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    try:
        os.write(fd, str(cont_count).encode('ascii'))
    finally:
        os.close(fd)

signal.signal(signal.SIGCONT, on_cont)

attrs = termios.tcgetattr(0)
attrs[3] = (attrs[3] & ~(termios.ICANON | termios.ECHO)) | termios.ISIG
attrs[6][termios.VMIN] = 1
attrs[6][termios.VTIME] = 0
termios.tcsetattr(0, termios.TCSANOW, attrs)
expected_attrs = termios.tcgetattr(0)
agent_pgrp = os.getpgrp()

tmp_ready = ready_file + '.tmp'
with open(tmp_ready, 'w') as f:
    f.write(str(agent_pgrp))
os.replace(tmp_ready, ready_file)

b = os.read(0, 1)
with open(info_file, 'w') as f:
    json.dump({
        'agentPgrp': agent_pgrp,
        'contCount': cont_count,
        'byte': b.decode('latin1'),
        'fgAfterCont': os.tcgetpgrp(0),
        'termiosMatched': termios.tcgetattr(0) == expected_attrs,
    }, f)
`,
    'utf8'
  );

  fs.writeFileSync(
    nodeDriver,
    `
import { startInteractiveHandoff } from ${JSON.stringify(handoffModuleUrl)};
const handoff = startInteractiveHandoff(
  { cmd: ${JSON.stringify(pythonBin)} },
  [${JSON.stringify(agentPy)}, ${JSON.stringify(readyFile)}, ${JSON.stringify(contFile)}, ${JSON.stringify(agentInfoFile)}],
  { isTTY: true, isProcessStdin: true, pythonBin: ${JSON.stringify(pythonBin)} }
);
const res = await handoff.promise;
process.exit(res.error ? 2 : (res.status ?? 3));
`,
    'utf8'
  );

  fs.writeFileSync(
    ptyHarnessPy,
    `
import json, os, pty, select, signal, subprocess, sys, termios, time

result_file, ready_file, cont_file, node_bin, driver = sys.argv[1:6]

pid, master_fd = pty.fork()
if pid == 0:
    def normalize_termios(attrs):
        # Mask off kernel-managed BSD/macOS PENDIN (0x20000000) set by XNU on ~ICANON->ICANON transitions.
        pendin = getattr(termios, 'PENDIN', 0)
        return [attrs[0], attrs[1], attrs[2], attrs[3] & ~pendin, attrs[4], attrs[5], attrs[6]]

    orig_pgrp = os.tcgetpgrp(0)
    orig_termios = termios.tcgetattr(0)
    orig_termios[3] |= (termios.ICANON | termios.ECHO | termios.ISIG)
    orig_termios[6][termios.VSUSP] = b'\\x1a'
    termios.tcsetattr(0, termios.TCSANOW, orig_termios)
    orig_termios = termios.tcgetattr(0)
    proc = subprocess.run([node_bin, driver])
    with open(result_file, 'w') as f:
        json.dump({
            'driverRc': proc.returncode,
            'origPgrp': orig_pgrp,
            'afterPgrp': os.tcgetpgrp(0),
            'termiosMatched': normalize_termios(termios.tcgetattr(0)) == normalize_termios(orig_termios),
        }, f)
    os._exit(0)

sent_ctrl_z = False
sent_byte = False
exited = False
deadline = time.monotonic() + 10.0
while time.monotonic() < deadline:
    if not sent_ctrl_z and os.path.exists(ready_file) and os.path.getsize(ready_file) > 0:
        os.write(master_fd, b'\\x1a')
        sent_ctrl_z = True
    elif sent_ctrl_z and not sent_byte and os.path.exists(cont_file) and os.path.getsize(cont_file) > 0:
        os.write(master_fd, b'z')
        sent_byte = True
    try:
        r, _, _ = select.select([master_fd], [], [], 0.05)
        if r:
            data = os.read(master_fd, 4096)
            if not data:
                break
    except OSError:
        break
    wpid, _ = os.waitpid(pid, os.WNOHANG)
    if wpid == pid:
        exited = True
        break

while not exited and time.monotonic() < deadline:
    wpid, _ = os.waitpid(pid, os.WNOHANG)
    if wpid == pid:
        exited = True
        break
    time.sleep(0.02)

if not exited:
    # Signal only the currently attached PTY foreground group (owned by this private PTY session)
    # and our still-unreaped direct PTY child pid; never signal unpinned PGIDs read from disk.
    pgrps = set()
    try:
        fg_pg = os.tcgetpgrp(master_fd)
        if fg_pg > 0:
            pgrps.add(fg_pg)
    except OSError:
        pass
    pgrps.add(pid)
    for pg in pgrps:
        try:
            os.killpg(pg, signal.SIGKILL)
        except OSError:
            pass
    try:
        os.close(master_fd)
    except OSError:
        pass
    try:
        os.waitpid(pid, 0)
    except ChildProcessError:
        pass
    sys.stderr.write('Orphan PTY harness timed out waiting for child exit\\n')
    sys.exit(1)

os.close(master_fd)
`,
    'utf8'
  );

  t.after(() => {
    rmTemp(tmpDir);
  });

  const run = spawnSync(pythonBin, [ptyHarnessPy, resultFile, readyFile, contFile, process.execPath, nodeDriver], {
    encoding: 'utf8',
    timeout: 15000,
    shell: false,
  });
  assert.equal(run.status, 0, `Orphan PTY harness failed: ${run.stderr || run.error?.message}`);
  assert.equal(fs.existsSync(resultFile), true, 'Expected orphan PTY result JSON');
  const res = JSON.parse(fs.readFileSync(resultFile, 'utf8'));
  assert.equal(res.driverRc, 0, 'Driver must exit cleanly without freezing on Ctrl+Z in session-leader pgrp');
  assert.equal(res.afterPgrp, res.origPgrp, 'Foreground pgrp must be restored on exit');
  assert.equal(res.termiosMatched, true, 'Original termios must be restored on exit');

  assert.equal(fs.existsSync(agentInfoFile), true, 'Expected orphan agent info JSON');
  const agentInfo = JSON.parse(fs.readFileSync(agentInfoFile, 'utf8'));
  assert.ok(agentInfo.contCount >= 1, 'Agent must be immediately resumed via SIGCONT');
  assert.equal(agentInfo.byte, 'z', 'Agent must read live input after auto-resume');
  assert.equal(agentInfo.fgAfterCont, agentInfo.agentPgrp, 'Agent must retain foreground pgrp after auto-resume');
  assert.equal(agentInfo.termiosMatched, true, 'Agent termios must remain intact after auto-resume');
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
      env: { ...process.env, TERM: 'xterm-256color', HM_NO_WELCOME: '1' },
      services: {
        configFileExists: () => true,
        loadConfig: () => ({ ...DEFAULT_CONFIG, viewMode: 'full' }),
        saveConfig: () => {},
        saveConfigSafe: () => ({ ok: true }),
        replaceConfigSafe: () => ({ ok: true }),
        loadWslCache: () => ({}),
        resolveIconMode: () => ({ mode: 'unicode', setting: 'unicode' }),
        attachDiskFootprints: () => {},
        scanHostHarnessesFast: async () => ({ harnesses, artifacts: [] }),
        scanHostHarnesses: async () => ({ harnesses, artifacts: [] }),
        listWslDistros: async () => ({ available: false, distros: [] }),
        scanDesktopApps: async () => ({ apps: [], installed: [], appxAvailable: false }),
        scanRunningProcesses: async () => ({
          available: false,
          byHarness: new Map(),
          byDesktop: new Map(),
          activeProcesses: [],
          totalAiRamBytes: 0,
          wslVm: { running: false, ramBytes: 0 },
        }),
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

    try {
      assert.equal(await waitUntil(() => !ctl.state.loading, 15000, 20), true, 'Initial load should finish');
      // Open a text modal and press `a` -> Troubleshoot picker -> Enter to launch Claude Code
      ctl.state.textModal = { title: 'Doctor Output', lines: ['error: boom'], scroll: 0, troubleshootOk: false };
      tty.stdin.write('a');
      assert.equal(await waitUntil(() => Boolean(ctl.state.actionMenu), 15000, 20), true, 'Action menu should open');
      tty.stdin.write('\r');
      assert.equal(await waitUntil(() => handoffActive, 15000, 20), true, 'Handoff should become active');

      // SIGINT while handoff is active must be ignored by hm (does NOT exit TUI)
      signalTarget.emit('SIGINT');
      assert.equal(exitCode, null, 'hm must ignore SIGINT while interactive agent handoff owns foreground');

      // Simulate agent killed by SIGKILL -> hm must recover alt screen, raw mode, and notice
      resolveHandoff({ error: null, status: null, signal: 'SIGKILL', supervisionMode: 'posix-tty-pgrp' });
      assert.equal(
        await waitUntil(() => !handoffActive && Boolean(ctl.state.notice?.text?.includes('SIGKILL')), 15000, 20),
        true,
        'TUI should recover notice after SIGKILL handoff'
      );

      assert.equal(tty.stdin.rawModes[tty.stdin.rawModes.length - 1], true, 'Raw mode must be re-enabled after handoff');
      assert.ok(tty.getOut().includes('\x1b[?1049h'), 'Alt screen must be re-entered after handoff');
      assert.equal(restoreCalls, 0, 'Injected non-process stdin must not mutate host TTY via stty');

      ctl.exit(0);
      await ctl.waitForExit();
    } finally {
      ctl.exit(0);
      await ctl.waitForExit();
    }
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
      env: { ...process.env, TERM: 'xterm-256color', HM_NO_WELCOME: '1' },
      services: {
        configFileExists: () => true,
        loadConfig: () => ({ ...DEFAULT_CONFIG, viewMode: 'full' }),
        saveConfig: () => {},
        saveConfigSafe: () => ({ ok: true }),
        replaceConfigSafe: () => ({ ok: true }),
        loadWslCache: () => ({}),
        resolveIconMode: () => ({ mode: 'unicode', setting: 'unicode' }),
        attachDiskFootprints: () => {},
        scanHostHarnessesFast: async () => ({ harnesses, artifacts: [] }),
        scanHostHarnesses: async () => ({ harnesses, artifacts: [] }),
        listWslDistros: async () => ({ available: false, distros: [] }),
        scanDesktopApps: async () => ({ apps: [], installed: [], appxAvailable: false }),
        scanRunningProcesses: async () => ({
          available: false,
          byHarness: new Map(),
          byDesktop: new Map(),
          activeProcesses: [],
          totalAiRamBytes: 0,
          wslVm: { running: false, ramBytes: 0 },
        }),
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

    try {
      assert.equal(await waitUntil(() => !ctl.state.loading, 15000, 20), true, 'Initial load should finish');
      ctl.state.textModal = { title: 'Doctor Output', lines: ['error: boom'], scroll: 0, troubleshootOk: false };
      tty.stdin.write('a');
      assert.equal(await waitUntil(() => Boolean(ctl.state.actionMenu), 15000, 20), true, 'Action menu should open');
      tty.stdin.write('\r');
      assert.equal(await waitUntil(() => handoffActive, 15000, 20), true, 'Handoff should become active');

      signalTarget.emit('SIGTERM');
      await ctl.waitForExit();

      assert.ok(terminateCalled >= 1, 'SIGTERM must terminate active supervised handoff');
      assert.ok(exitCode !== null && exitCode >= 128, `SIGTERM should exit with signal exit code, got ${exitCode}`);
      assert.ok(tty.getOut().includes('\x1b[?1049l'), 'Terminal restore sequence must exit alt screen on SIGTERM');
    } finally {
      ctl.exit(0);
      await ctl.waitForExit();
    }
  }

  // Subtest 3 (#171): SIGTERM while suspended handoff relinquished TTY to shell suppresses
  // parent-side stty/raw-mode/alt-screen writes so hm never clobbers the live shell prompt.
  if (!IS_WIN) {
    const tty = makeFakeTty();
    const signalTarget = new EventEmitter();
    let exitCode = null;
    let handoffActive = false;
    let terminateCalled = 0;
    let restoreCalls = 0;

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
      env: { ...process.env, TERM: 'xterm-256color', HM_NO_WELCOME: '1' },
      services: {
        configFileExists: () => true,
        loadConfig: () => ({ ...DEFAULT_CONFIG, viewMode: 'full' }),
        saveConfig: () => {},
        saveConfigSafe: () => ({ ok: true }),
        replaceConfigSafe: () => ({ ok: true }),
        loadWslCache: () => ({}),
        resolveIconMode: () => ({ mode: 'unicode', setting: 'unicode' }),
        attachDiskFootprints: () => {},
        scanHostHarnessesFast: async () => ({ harnesses, artifacts: [] }),
        scanHostHarnesses: async () => ({ harnesses, artifacts: [] }),
        listWslDistros: async () => ({ available: false, distros: [] }),
        scanDesktopApps: async () => ({ apps: [], installed: [], appxAvailable: false }),
        scanRunningProcesses: async () => ({
          available: false,
          byHarness: new Map(),
          byDesktop: new Map(),
          activeProcesses: [],
          totalAiRamBytes: 0,
          wslVm: { running: false, ramBytes: 0 },
        }),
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
        isPosixForegroundTty: () => false,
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
              resolveP?.({ error: null, status: null, signal: 'SIGTERM', supervisionMode: 'posix-tty-pgrp' });
            },
            isActive: () => handoffActive,
            isTtyRelinquished: () => true,
            getPid: () => 88888,
            getSupervisionMode: () => 'posix-tty-pgrp',
          };
        },
      },
    });

    try {
      assert.equal(await waitUntil(() => !ctl.state.loading, 15000, 20), true, 'Initial load should finish');
      ctl.state.textModal = { title: 'Doctor Output', lines: ['error: boom'], scroll: 0, troubleshootOk: false };
      tty.stdin.write('a');
      assert.equal(await waitUntil(() => Boolean(ctl.state.actionMenu), 15000, 20), true, 'Action menu should open');
      tty.stdin.write('\r');
      assert.equal(await waitUntil(() => handoffActive, 15000, 20), true, 'Handoff should become active');

      const outLenBeforeSigterm = tty.getOut().length;
      const rawCountBeforeSigterm = tty.stdin.rawModes.length;

      signalTarget.emit('SIGTERM');
      await ctl.waitForExit();

      assert.ok(terminateCalled >= 1, 'SIGTERM must terminate active supervised handoff');
      assert.ok(exitCode !== null && exitCode >= 128, `SIGTERM should exit with signal exit code, got ${exitCode}`);
      assert.equal(restoreCalls, 0, 'Suspended background SIGTERM must not invoke restorePosixTermios over shell');
      assert.equal(tty.stdin.rawModes.length, rawCountBeforeSigterm, 'Suspended background SIGTERM must not mutate raw mode');
      assert.equal(
        tty.getOut().slice(outLenBeforeSigterm),
        '',
        'Suspended background SIGTERM must not write terminal restore escapes over live shell prompt'
      );
    } finally {
      ctl.exit(0);
      await ctl.waitForExit();
    }
  }

  // Subtest 4 (#171): When a handoff aborts while hm is backgrounded (e.g. controlling TTY owned
  // by another foreground group), launchTroubleshootingAgent exits without entering alt-screen or raw mode.
  if (!IS_WIN) {
    const tty = makeFakeTty();
    const signalTarget = new EventEmitter();
    let exitCode = null;
    let resolveHandoff;
    let handoffActive = false;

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
      env: { ...process.env, TERM: 'xterm-256color', HM_NO_WELCOME: '1' },
      services: {
        configFileExists: () => true,
        loadConfig: () => ({ ...DEFAULT_CONFIG, viewMode: 'full' }),
        saveConfig: () => {},
        saveConfigSafe: () => ({ ok: true }),
        replaceConfigSafe: () => ({ ok: true }),
        loadWslCache: () => ({}),
        resolveIconMode: () => ({ mode: 'unicode', setting: 'unicode' }),
        attachDiskFootprints: () => {},
        scanHostHarnessesFast: async () => ({ harnesses, artifacts: [] }),
        scanHostHarnesses: async () => ({ harnesses, artifacts: [] }),
        listWslDistros: async () => ({ available: false, distros: [] }),
        scanDesktopApps: async () => ({ apps: [], installed: [], appxAvailable: false }),
        scanRunningProcesses: async () => ({
          available: false,
          byHarness: new Map(),
          byDesktop: new Map(),
          activeProcesses: [],
          totalAiRamBytes: 0,
          wslVm: { running: false, ramBytes: 0 },
        }),
        scanInstalledUtilitiesAsync: async () => [],
        scanEcosystem: async () => ({ configs: [], mcpServers: [], mcpGroups: [], skills: [], lsps: [], rules: [] }),
        checkLatestVersions: async () => {},
        checkUtilityLatestVersions: async () => {},
        checkSelfUpdate: async () => null,
        refreshRemoteRegistry: async () => ({ ok: false, error: 'offline' }),
        copyToClipboardAsync: async () => false,
        isPosixForegroundTty: () => false,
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
            isTtyRelinquished: () => true,
            getPid: () => 88889,
            getSupervisionMode: () => 'posix-tty-pgrp',
          };
        },
      },
    });

    try {
      assert.equal(await waitUntil(() => !ctl.state.loading, 15000, 20), true, 'Initial load should finish');
      ctl.state.textModal = { title: 'Doctor Output', lines: ['error: boom'], scroll: 0, troubleshootOk: false };
      tty.stdin.write('a');
      assert.equal(await waitUntil(() => Boolean(ctl.state.actionMenu), 15000, 20), true, 'Action menu should open');
      tty.stdin.write('\r');
      assert.equal(await waitUntil(() => handoffActive, 15000, 20), true, 'Handoff should become active');

      const outLenBeforeAbort = tty.getOut().length;
      const rawCountBeforeAbort = tty.stdin.rawModes.length;

      resolveHandoff({
        error: new Error('Controlling terminal is owned by another foreground process group'),
        status: null,
        signal: null,
        supervisionMode: 'posix-tty-pgrp',
      });
      await ctl.waitForExit();

      assert.equal(exitCode, 1, 'Background handoff abort must exit cleanly');
      assert.equal(tty.stdin.rawModes.length, rawCountBeforeAbort, 'Background handoff abort must not re-enable raw mode');
      assert.equal(
        tty.getOut().slice(outLenBeforeAbort),
        '',
        'Background handoff abort must not enter alt-screen or write escapes over shell'
      );
    } finally {
      ctl.exit(0);
      await ctl.waitForExit();
    }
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
  t.after(() => rmTemp(tmpDir));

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
  assert.match(psScript, /DrainJob/);
  assert.match(psScript, /QueryInformationJobObject/);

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
  // #431: the agent/grandchild fixtures below are force-killed; they must not write V8 coverage JSON
  t.after(disableV8CoverageForChildren());
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-w5-joblist-'));
  const testMarker = path.basename(tmpDir);
  const stateFile = path.join(tmpDir, 'tree.json');
  const longAgent = path.join(tmpDir, 'long-tree-agent.mjs');
  fs.writeFileSync(
    longAgent,
    `
import fs from 'node:fs';
import { spawn } from 'node:child_process';
const stateFile = process.argv[2];
const marker = process.argv[3];
const tmpState = stateFile + '.tmp';
const grand = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)', '--', marker], {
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
  const tracker = createPidCleanupTracker();
  t.after(async () => {
    if (activeTreeHandoff) {
      try {
        activeTreeHandoff.terminate();
        await activeTreeHandoff.promise;
      } catch {}
      activeTreeHandoff = null;
    }
    tracker.cleanup();
    rmTemp(tmpDir);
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
    [longAgent, stateFile, testMarker],
    { stdio: ['ignore', 'ignore', 'ignore'] }
  );
  activeTreeHandoff = treeHandoff;
  const wrote = await waitUntil(() => fs.existsSync(stateFile), 25000, 50);
  assert.equal(wrote, true, 'Agent must spawn grandchild and write PID state file');
  const parsed = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  const agentPid = parsed.agentPid;
  const grandchildPid = parsed.grandchildPid;
  tracker.track(grandchildPid, { marker: testMarker, expectedExe: process.execPath });
  tracker.track(agentPid, { marker: testMarker, expectedExe: process.execPath });
  assert.ok(tracker.checkAlive(agentPid), 'Agent must be alive before terminate()');
  assert.ok(tracker.checkAlive(grandchildPid), 'Grandchild must be alive before terminate()');

  treeHandoff.terminate();
  const termRes = await treeHandoff.promise;
  activeTreeHandoff = null;
  assert.equal(termRes.supervisionMode, 'win32-job');

  const treeReaped = await waitForTrackedReap(tracker, [agentPid, grandchildPid], 15000, 50);
  assert.equal(
    treeReaped,
    true,
    `terminate() must reap both agent (${agentPid}) and grandchild (${grandchildPid}) via Kill-on-Close Job Object`
  );
  assert.deepEqual(tracker.getSurvivingPids(), [], 'Observed-dead PIDs must be filtered out before teardown');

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

// ---------------------------------------------------------------------------
// Issue #119: Windows fallback error context & verified test PID teardown
// ---------------------------------------------------------------------------

test('#119: Windows fallback preserves original Win32 error 5 diagnostic when direct fallback also fails to spawn', async () => {
  // 1. Async spawn error event on direct fallback after restricted-job ERROR_ACCESS_DENIED (5)
  for (const mode of ['async-error', 'sync-throw']) {
    const calls = [];
    const fallbackErr = Object.assign(new Error('spawn C:\\Tools\\denied.exe EACCES'), {
      code: 'EACCES',
      errno: -4092,
      syscall: 'spawn C:\\Tools\\denied.exe',
      path: 'C:\\Tools\\denied.exe',
    });
    const fakeSpawn = (cmd, args, opts) => {
      calls.push({ cmd, args, opts });
      if (calls.length === 1) {
        const proc = new EventEmitter();
        proc.pid = 7301;
        proc.killed = false;
        proc.kill = () => {
          proc.killed = true;
        };
        queueMicrotask(() => {
          fs.appendFileSync(opts.env.HM_JOB_STATUS_FILE, 'FALLBACK create_job_attr 5\n', 'utf8');
          proc.emit('close', 250, null);
        });
        return proc;
      }
      if (mode === 'sync-throw') {
        throw fallbackErr;
      }
      const proc = new EventEmitter();
      proc.pid = undefined;
      proc.killed = false;
      proc.kill = () => {
        proc.killed = true;
      };
      queueMicrotask(() => proc.emit('error', fallbackErr));
      return proc;
    };

    const handoff = startInteractiveHandoff(
      { cmd: 'C:\\Tools\\denied.exe' },
      ['--doctor'],
      {
        platform: 'win32',
        powerShellExe: 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
        spawn: fakeSpawn,
        stdio: ['ignore', 'ignore', 'ignore'],
      }
    );
    const res = await handoff.promise;

    assert.equal(calls.length, 2, `Expected fallback retry for ${mode}`);
    assert.equal(res.supervisionMode, 'win32-fallback');
    assert.equal(res.status, null);
    assert.ok(res.error instanceof Error);
    assert.match(res.error.message, /EACCES/, `Fallback spawn message must be kept (${mode})`);
    assert.match(res.error.message, /create_job_attr/, `Original fallback stage must be kept (${mode})`);
    assert.match(res.error.message, /Win32 error 5\b/, `Original Win32 error 5 diagnostic must be kept (${mode})`);
    assert.equal(res.error.code, 'EACCES');
    assert.equal(res.error.cause, fallbackErr);
    assert.equal(res.error.jobFallbackReason, 'create_job_attr 5');
    assert.equal(res.error.jobWin32Error, 5);
  }

  // 2. Helper spawn error + direct fallback spawn error preserves both error contexts
  {
    const calls = [];
    const helperErr = Object.assign(new Error('spawn powershell.exe ENOENT'), { code: 'ENOENT' });
    const directErr = Object.assign(new Error('spawn C:\\Tools\\missing.exe ENOENT'), { code: 'ENOENT' });
    const fakeSpawn = (cmd, args, opts) => {
      calls.push({ cmd, args, opts });
      const proc = new EventEmitter();
      proc.killed = false;
      proc.kill = () => {
        proc.killed = true;
      };
      queueMicrotask(() => proc.emit('error', calls.length === 1 ? helperErr : directErr));
      return proc;
    };

    const handoff = startInteractiveHandoff(
      { cmd: 'C:\\Tools\\missing.exe' },
      [],
      {
        platform: 'win32',
        powerShellExe: 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
        spawn: fakeSpawn,
        stdio: ['ignore', 'ignore', 'ignore'],
      }
    );
    const res = await handoff.promise;

    assert.equal(calls.length, 2);
    assert.equal(res.supervisionMode, 'win32-fallback');
    assert.ok(res.error instanceof Error);
    assert.match(res.error.message, /missing\.exe ENOENT/);
    assert.match(res.error.message, /powershell\.exe ENOENT/);
    assert.equal(res.error.cause, directErr);
    assert.equal(res.error.jobHelperError, helperErr);
    assert.equal(res.error.jobWin32Error, undefined);
  }

  // 3. When FALLBACK create_job_attr 5 is caused by parent job restriction and direct fallback succeeds, no error is returned
  {
    const calls = [];
    const fakeSpawn = (cmd, args, opts) => {
      calls.push({ cmd, args, opts });
      const proc = new EventEmitter();
      proc.pid = 7400 + calls.length;
      proc.killed = false;
      proc.kill = () => {
        proc.killed = true;
      };
      queueMicrotask(() => {
        if (calls.length === 1) {
          fs.appendFileSync(opts.env.HM_JOB_STATUS_FILE, 'FALLBACK create_job_attr 5\n', 'utf8');
          proc.emit('close', 250, null);
        } else {
          proc.emit('close', 0, null);
        }
      });
      return proc;
    };

    const handoff = startInteractiveHandoff(
      { cmd: 'C:\\Tools\\allowed.exe' },
      ['--ok'],
      {
        platform: 'win32',
        powerShellExe: 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
        spawn: fakeSpawn,
        stdio: ['ignore', 'ignore', 'ignore'],
      }
    );
    const res = await handoff.promise;

    assert.equal(calls.length, 2);
    assert.equal(res.error, null);
    assert.equal(res.status, 0);
    assert.equal(res.supervisionMode, 'win32-fallback');
  }
});

function canPinWindowsProcess(psExe, run = spawnSync) {
  if (!psExe) return false;
  // A busy runner can time out while starting PowerShell or querying CIM. Only an
  // explicit capability result can justify expecting the verified kill to fail.
  const script = `
    $ErrorActionPreference = 'Stop'
    if ($ExecutionContext.SessionState.LanguageMode -ne 'FullLanguage') { exit 10 }
    if (-not (Get-Command Get-CimInstance -ErrorAction SilentlyContinue)) { exit 10 }
    $c = Get-CimInstance -ClassName Win32_Process -Filter ("ProcessId = " + $PID)
    if ($null -eq $c) { exit 1 }
    if ([string]::IsNullOrEmpty([string]$c.CommandLine) -or [string]::IsNullOrEmpty([string]$c.ExecutablePath) -or $null -eq $c.CreationDate) { exit 10 }
    exit 0
  `;
  const probe = () => run(psExe, ['-NoProfile', '-NonInteractive', '-Command', script], {
    stdio: 'ignore', windowsHide: true, shell: false, timeout: 15000,
  });
  let result = probe();
  if (result.error || result.status !== 0) result = probe();
  if (result.error) throw result.error;
  if (result.status === 10) return false;
  assert.equal(result.status, 0, 'Windows process identity probe failed');
  return true;
}

test('#119: Windows process probe distinguishes transient failures from unavailable support', () => {
  const timeout = { error: Object.assign(new Error('probe timeout'), { code: 'ETIMEDOUT' }), status: null };
  for (const first of [timeout, { status: 1 }, { status: 10 }]) {
    const replies = [first, { status: 0 }];
    assert.equal(canPinWindowsProcess('powershell.exe', () => replies.shift()), true);
  }
  assert.equal(canPinWindowsProcess(null), false);
  assert.equal(canPinWindowsProcess('powershell.exe', () => ({ status: 10 })), false);
  assert.throws(() => canPinWindowsProcess('powershell.exe', () => timeout), { code: 'ETIMEDOUT' });
  assert.throws(() => canPinWindowsProcess('powershell.exe', () => ({ status: 1 })), /identity probe failed/);
});

test('#119: PID cleanup tracker skips observed-dead PIDs and verifies process identity before signaling', async (t) => {
  // #431: the agent/grandchild fixtures below are force-killed; they must not write V8 coverage JSON
  t.after(disableV8CoverageForChildren());
  // 1. Unit check: once a PID is observed dead, cleanup never signals it even if the PID number is later reused
  let reusedLive = false;
  const killed = [];
  const unitTracker = createPidCleanupTracker({
    skipPosixSnapshot: true,
    isAliveFn: (pid) => (pid === 90001 ? reusedLive : true),
    killVerifiedFn: (entry) => {
      killed.push(entry.pid);
      return true;
    },
  });
  unitTracker.track(90001, { marker: 'hm-unit-marker' });
  unitTracker.track(90002, { marker: 'hm-unit-marker' });
  assert.equal(unitTracker.checkAlive(90001), false, 'PID 90001 observed dead');
  reusedLive = true; // Simulate OS immediately reusing PID 90001 for an unrelated process
  assert.equal(unitTracker.checkAlive(90001), false, 'Observed-dead PID must stay filtered out even if reused');
  assert.deepEqual(unitTracker.getSurvivingPids(), [90002]);
  unitTracker.cleanup();
  assert.deepEqual(killed, [90002], 'Teardown must only signal PIDs not already observed dead');

  // 1b. waitForTrackedReap distinguishes recycled PIDs from genuinely surviving targets
  const recycledTracker = createPidCleanupTracker({
    isAliveFn: () => true,
    verifyTargetAliveFn: (entry) => entry.pid !== 90010,
    killVerifiedFn: () => false,
    skipPosixSnapshot: true,
  });
  recycledTracker.track(90010, { marker: 'recycled-marker' });
  recycledTracker.track(90011, { marker: 'lingering-marker' });
  assert.equal(await waitForTrackedReap(recycledTracker, 90010, 40, 10), true, 'Recycled PID must be treated as reaped');
  assert.equal(await waitForTrackedReap(recycledTracker, 90011, 40, 10), false, 'Genuine surviving target must fail reap check');
  assert.deepEqual(recycledTracker.getSurvivingPids(), [90011]);

  // Probe before starting the time-limited child so slow PowerShell startup cannot exhaust its lifetime.
  const windowsPinSupport = IS_WIN && canPinWindowsProcess(resolveWindowsPowerShellExe());

  // 2. Live OS check: identity verification refuses to kill mismatched live process and kills matching process
  const marker = `hm-w6-verify-${process.pid}-${Date.now()}`;
  const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)', '--', marker], {
    stdio: 'ignore',
    windowsHide: true,
    shell: false,
  });
  let childClosed = false;
  child.once('close', () => {
    childClosed = true;
  });
  t.after(() => {
    if (!childClosed && child.exitCode === null && child.signalCode === null) {
      try {
        child.kill('SIGKILL');
      } catch {}
    }
  });
  assert.ok(await waitUntil(() => isPidAlive(child.pid), 10000, 30), 'Test child should be alive');

  // Self PID and wrong marker must never be killed
  assert.equal(killVerifiedTestPid({ pid: process.pid, marker, expectedExe: process.execPath }), false);
  assert.equal(killVerifiedTestPid({ pid: child.pid, marker: `${marker}-wrong`, expectedExe: process.execPath }), false);
  assert.equal(isPidAlive(child.pid), true, 'Mismatched marker must not terminate live child');

  // Matching marker + executable verifies identity and terminates the child on platforms with
  // pinned process handles (Windows OpenProcess + CIM / Linux pidfd_open + pidfd_send_signal);
  // fails closed without signaling bare PIDs elsewhere or when required OS APIs are unavailable.
  let canPinProcessHandle = windowsPinSupport;
  if (process.platform === 'linux') {
    const py = resolveTrustedPosixPython3();
    if (py) {
      const probe = spawnSync(
        py,
        [
          '-I',
          '-c',
          'import os, signal\nwith open("/proc/self/cmdline", "rb"):\n    pass\npfd = os.pidfd_open(os.getpid(), 0)\ntry:\n    signal.pidfd_send_signal(pfd, 0)\nfinally:\n    os.close(pfd)\n',
        ],
        { stdio: 'ignore', timeout: 3000, shell: false }
      );
      canPinProcessHandle = !probe.error && probe.status === 0;
    }
  }
  if (canPinProcessHandle) {
    assert.equal(killVerifiedTestPid({ pid: child.pid, marker, expectedExe: process.execPath }), true);
    assert.equal(await waitUntil(() => !isPidAlive(child.pid), 10000, 40), true, 'Verified child must be terminated');
  } else {
    assert.equal(killVerifiedTestPid({ pid: child.pid, marker, expectedExe: process.execPath }), false);
    assert.equal(isPidAlive(child.pid), true, 'Platforms without verified pinned-handle support must fail closed');
  }
});
