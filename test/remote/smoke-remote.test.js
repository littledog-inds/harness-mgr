import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  redactSmokeText,
  buildSmokeFingerprint,
  analyzeCapturedScreen,
  validJourneyFrame,
  matchExistingOpenIssue,
  formatSmokeBugIssue,
  createSandboxFixture,
} from '../../scripts/lib/smoke-remote-core.mjs';
import {
  planBugFilingActions,
  parseSmokeArgs,
  parseOpenIssuesOutput,
  findAsciiModeViolation,
  runSmokeSuite,
  waitForSmokeIdle,
  removeRecordedOutputs,
  SMOKE_MANIFEST,
  shouldRetryRemoteRpc,
  executeBugFiling,
  liveStartupWouldWriteConfig,
  resolveTrustedWslExe,
  readHostReportingPolicy,
  buildSmokeEnvInfo,
  buildSandboxEnv,
  buildJourneyEnv,
  journeySocketFits,
  modalCoverage,
  runSandboxJourneys,
  buildWslLauncherCommand,
  parseWslLauncherPidRecord,
  hasUsableAnsiCapture,
  evaluateViewModeRoundtrip,
} from '../../scripts/smoke-remote.mjs';
import { listLocalSessions } from '../../src/remote/protocol.js';
import { MODAL_PRECEDENCE } from '../../src/tui/state.js';
import { resolveAuthoritativeWindowsSystemRoot } from '../../src/platform.js';
import { withoutV8Coverage } from '../../scripts/lib/v8-coverage-env.mjs';
import { rmTemp } from '../helpers/rm-temp.js';
import { waitForCondition } from '../helpers/wait-for.js';

const FAST_SMOKE_DELAYS = Object.freeze({ settleDelayMs: 0, pollDelayMs: 5, retryDelayMs: 5 });

async function withTempEnv(envObj, fn) {
  const saved = { ...process.env };
  for (const k of Object.keys(process.env)) {
    if (!Object.hasOwn(envObj, k)) delete process.env[k];
  }
  for (const [k, v] of Object.entries(envObj)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = String(v);
  }
  process.env.HM_NO_AUTO_BACKUP = '1';
  try {
    return await fn();
  } finally {
    for (const k of Object.keys(process.env)) {
      if (!Object.hasOwn(saved, k)) delete process.env[k];
    }
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const SMOKE_SCRIPT = path.join(REPO_ROOT, 'scripts', 'smoke-remote.mjs');

function runNodeAsync(
  args,
  { env = process.env, cwd = REPO_ROOT, timeoutMs = 120_000, killGraceMs = 15_000 } = {}
) {
  return new Promise((resolve, reject) => {
    const stdoutChunks = [];
    const stderrChunks = [];
    // POSIX: own process group, so a last-resort SIGKILL also reaps the child's descendants.
    const ownGroup = process.platform !== 'win32';
    const child = spawn(process.execPath, args, {
      cwd,
      env,
      shell: false,
      windowsHide: true,
      detached: ownGroup,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let timedOut = false;
    let treeKillFailed = false;
    let killTimer = null;
    const timer = setTimeout(() => {
      timedOut = true;
      if (!ownGroup) {
        // Windows has no cooperative SIGTERM: `child.kill` would stop only the runner and orphan the
        // headless server it owns. Stop the whole owned process tree instead.
        // `taskkill.exe` comes from the verified system root by absolute path: a bare name could run a
        // checkout-local program with the test runner's privileges.
        const sysRoot = resolveAuthoritativeWindowsSystemRoot();
        let treeKilled = false;
        if (sysRoot) {
          try {
            const killRes = spawnSync(
              path.win32.join(sysRoot, 'System32', 'taskkill.exe'),
              ['/pid', String(child.pid), '/T', '/F'],
              { windowsHide: true, timeout: 15_000, shell: false }
            );
            treeKilled = killRes.status === 0 && !killRes.error;
          } catch {}
        }
        treeKillFailed = !treeKilled;
        try {
          child.kill('SIGKILL');
        } catch {}
        return;
      }
      // SIGTERM first: lets the child run its `finally` teardown (owned sessions, fixtures).
      try {
        child.kill('SIGTERM');
      } catch {}
      killTimer = setTimeout(() => {
        try {
          if (ownGroup && child.pid) process.kill(-child.pid, 'SIGKILL');
          else child.kill('SIGKILL');
        } catch {}
      }, killGraceMs);
    }, timeoutMs);
    child.stdout?.on('data', (c) => {
      stdoutChunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
    });
    child.stderr?.on('data', (c) => {
      stderrChunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
    });
    child.on('error', (err) => {
      clearTimeout(timer);
      clearTimeout(killTimer);
      reject(err);
    });
    child.on('close', (status, signal) => {
      clearTimeout(timer);
      clearTimeout(killTimer);
      if (timedOut) {
        const err = new Error(
          `Timed out after ${timeoutMs}ms: ${args.join(' ')}${treeKillFailed ? ' (process tree cleanup FAILED; descendants may survive)' : ''}`
        );
        err.timedOut = true;
        err.treeKillFailed = treeKillFailed;
        err.status = status;
        err.signal = signal;
        reject(err);
        return;
      }
      resolve({
        status,
        signal,
        stdout: stdoutChunks.length > 0 ? Buffer.concat(stdoutChunks).toString('utf8') : '',
        stderr: stderrChunks.length > 0 ? Buffer.concat(stderrChunks).toString('utf8') : '',
      });
    });
  });
}

test('redactSmokeText scrubs personal home paths across macOS, Linux/WSL, and Windows while preserving system names and backticks', () => {
  const input = [
    'mac personal: /Users/alice/src/project',
    'mac ci: /Users/runner/work/repo',
    'mac skip: /Users/Shared/data /Users/user/bin /Users/<user>/repo',
    'linux personal: /home/bob/.config/harness-mgr',
    'linux ci: /home/runner/work/repo',
    'linux skip: /home/user/app /home/<user>/cfg',
    'wsl mount: /mnt/c/Users/carol/Documents',
    'wsl mount space: /mnt/c/Users/Jane Smith/Documents',
    'wsl unc: //wsl.localhost/Ubuntu/home/dave/code',
    'win backslash: C:\\Users\\eve\\AppData\\Local\\harness-mgr',
    'win space backslash: C:\\Users\\Jane Smith\\AppData\\Local\\harness-mgr',
    'win forward: C:/Users/frank/src/hm',
    'win space forward: C:/Users/Jane Smith/work',
    'win space bare: C:\\Users\\John Doe',
    'win quoted remote: "C:/Users/Ada Lovelace" \'C:\\Users\\Grace Hopper\' `C:/Users/Alan Turing`',
    'wsl quoted remote: "/mnt/c/Users/Ada Lovelace"',
    'win quoted skip: "C:\\Users\\Default User"',
    'win skip: C:\\Users\\Public\\Desktop C:\\Users\\Default\\NTUSER.DAT C:\\Users\\Default User\\AppData C:\\Users\\All Users\\Data C:\\Users\\user\\tmp C:\\Users\\<user>\\ok',
    'win forward skip: C:/Users/Public/docs C:/Users/Default/cfg',
    'markdown backticks: `/Users/alice` `/home/bob` `C:\\Users\\eve`',
    'url untouched: https://example.com/home/about',
  ].join('\n');

  const out = redactSmokeText(input, { homeDir: 'C:\\Users\\John Doe' });

  assert.match(out, /mac personal: \/Users\/<user>\/src\/project/);
  assert.match(out, /mac ci: \/Users\/<user>\/work\/repo/);
  assert.match(out, /mac skip: \/Users\/Shared\/data \/Users\/user\/bin \/Users\/<user>\/repo/);
  assert.match(out, /linux personal: \/home\/<user>\/\.config\/harness-mgr/);
  assert.match(out, /linux ci: \/home\/<user>\/work\/repo/);
  assert.match(out, /linux skip: \/home\/user\/app \/home\/<user>\/cfg/);
  assert.match(out, /wsl mount: \/mnt\/c\/Users\/<user>\/Documents/);
  assert.match(out, /wsl mount space: \/mnt\/c\/Users\/<user>\/Documents/);
  assert.match(out, /wsl unc: \/\/wsl\.localhost\/Ubuntu\/home\/<user>\/code/);
  assert.ok(out.includes('win backslash: C:\\Users\\<user>\\AppData\\Local\\harness-mgr'));
  assert.ok(out.includes('win space backslash: C:\\Users\\<user>\\AppData\\Local\\harness-mgr'));
  assert.ok(out.includes('win forward: C:/Users/<user>/src/hm'));
  assert.ok(out.includes('win space forward: C:/Users/<user>/work'));
  assert.ok(out.includes('win space bare: C:\\Users\\<user>'));
  assert.ok(out.includes('win quoted remote: "C:/Users/<user>" \'C:\\Users\\<user>\' `C:/Users/<user>`'));
  assert.ok(out.includes('wsl quoted remote: "/mnt/c/Users/<user>"'));
  assert.ok(out.includes('win quoted skip: "C:\\Users\\Default User"'));
  assert.ok(out.includes('C:\\Users\\Public\\Desktop'));
  assert.ok(out.includes('C:\\Users\\Default\\NTUSER.DAT'));
  assert.ok(out.includes('C:\\Users\\Default User\\AppData'));
  assert.ok(out.includes('C:\\Users\\All Users\\Data'));
  assert.ok(out.includes('C:\\Users\\user\\tmp'));
  assert.ok(out.includes('C:\\Users\\<user>\\ok'));
  assert.ok(out.includes('C:/Users/Public/docs'));
  assert.ok(out.includes('C:/Users/Default/cfg'));
  assert.ok(out.includes('markdown backticks: `/Users/<user>` `/home/<user>` `C:\\Users\\<user>`'));
  assert.equal(
    out.split('\n').find((line) => line.startsWith('url untouched:')),
    'url untouched: https://example.com/home/about'
  );

  // None of the personal/runner usernames or surnames survive
  for (const name of [
    'alice',
    'bob',
    'carol',
    'dave',
    'eve',
    'frank',
    'runner',
    'Jane',
    'Smith',
    'John',
    'Doe',
    'Ada',
    'Lovelace',
    'Grace',
    'Hopper',
    'Alan',
    'Turing',
  ]) {
    assert.ok(!out.includes(name), `expected username "${name}" to be scrubbed`);
  }
});

test('redactSmokeText redacts HM_REMOTE_TOKEN, Authorization Bearer, extraTokens, API keys, and is idempotent', () => {
  const fakeApiKey = ['sk', 'ant', 'api03', '9'.repeat(32)].join('-');
  const remoteTok = ['hm', 'remote', 'tok', '9876543210'].join('_');
  const bearerTok = ['bearer', 'sample', 'abcd', 'ef12', '3456'].join('.');
  const canary = ['HM', 'SMOKE', 'CANARY', 'XYZ987'].join('_');

  const input = [
    `HM_REMOTE_TOKEN=${remoteTok}`,
    `cmd HM_REMOTE_TOKEN="${remoteTok}" --flag`,
    `Authorization: Bearer ${bearerTok}`,
    `Authorization: Bearer short`,
    `ANTHROPIC_API_KEY=${fakeApiKey}`,
    `leaked value: \x1b[31m${canary}\x1b[0m`,
    `current home: ${os.homedir()}${path.sep}secret-file.txt`,
  ].join('\n');

  const opts = { extraTokens: [canary, '', '   '] };
  const once = redactSmokeText(input, opts);
  const twice = redactSmokeText(once, opts);

  assert.equal(twice, once, 'redactSmokeText must be strictly idempotent');
  assert.ok(!once.includes(remoteTok));
  assert.ok(!once.includes(bearerTok));
  assert.ok(!once.includes(fakeApiKey));
  assert.ok(!once.includes(canary));
  assert.ok(once.includes('HM_REMOTE_TOKEN=<REDACTED>'));
  assert.ok(once.includes('Authorization: Bearer <REDACTED>'));
  assert.ok(once.includes('leaked value: <REDACTED>'));
  assert.equal(redactSmokeText(null), '');
  assert.equal(redactSmokeText(undefined), '');
});

test('buildSmokeFingerprint produces deterministic lowercase stable identifiers', () => {
  const fp1 = buildSmokeFingerprint({ kind: 'Border-Misalignment', label: 'Doctor Tab (120x36)' });
  const fp2 = buildSmokeFingerprint({ kind: 'border-misalignment', label: 'doctor tab 120x36' });
  const fp3 = buildSmokeFingerprint({ kind: 'secret-leak', label: '  Ecosystem / MCPs! ' });

  assert.equal(fp1, 'smoke:border-misalignment:doctor-tab-120x36');
  assert.equal(fp1, fp2);
  assert.equal(fp3, 'smoke:secret-leak:ecosystem-mcps');
  assert.equal(buildSmokeFingerprint({}), 'smoke:unknown:screen');
  assert.equal(buildSmokeFingerprint(null), 'smoke:unknown:screen');
});

test('analyzeCapturedScreen returns zero anomalies on a clean bordered screen with ANSI codes', () => {
  const screen = [
    '\x1b[36m╭────────────────────────╮\x1b[0m',
    '\x1b[36m│\x1b[0m Harness Manager v2.9.1 \x1b[36m│\x1b[0m',
    '\x1b[36m│\x1b[0m Status: ok             \x1b[36m┃\x1b[0m',
    '\x1b[36m│\x1b[0m ╭─ Overlay Title ──╮   \x1b[36m│\x1b[0m',
    '\x1b[36m╰────────────────────────╯\x1b[0m',
  ].join('\r\n') + '\r\n';

  const canary = ['HM', 'SMOKE', 'CANARY', 'CLEAN1'].join('_');
  const res = analyzeCapturedScreen(screen, {
    label: 'installed-tab',
    expectedCols: 26,
    expectedRows: 5,
    canaryTokens: [canary],
  });

  assert.equal(res.lines.length, 5);
  assert.deepEqual(res.anomalies, []);
});

test('analyzeCapturedScreen detects row-count, js-artifact, duplicate-source, border-misalignment, and secret-leak with redacted excerpts', () => {
  const canary = ['HM', 'SMOKE', 'CANARY', 'LEAKED77'].join('_');
  const screen = [
    '╭────────────────────────╮',
    '│ Value: undefined       │',
    '│ Workspace, Workspace   │',
    '│ short row │',
    `│ /Users/alice ${canary} │`,
    '╰────────────────────────╯',
  ].join('\n') + '\n';

  const res = analyzeCapturedScreen(screen, {
    label: 'ecosystem-tab',
    expectedCols: 26,
    expectedRows: 10,
    canaryTokens: [canary, ''],
  });

  assert.equal(res.lines.length, 6);
  const byKind = new Map(res.anomalies.map((a) => [a.kind, a]));

  assert.ok(byKind.has('row-count'));
  assert.ok(byKind.has('js-artifact'));
  assert.ok(byKind.has('duplicate-source'));
  assert.ok(byKind.has('border-misalignment'));
  assert.ok(byKind.has('secret-leak'));

  const secretLeak = byKind.get('secret-leak');
  assert.equal(secretLeak.severity, 'bug');
  assert.equal(secretLeak.fingerprint, 'smoke:secret-leak:ecosystem-tab');
  assert.equal(secretLeak.row, 5);
  assert.ok(!secretLeak.excerpt.includes(canary), 'excerpt must redact canary token');
  assert.ok(!secretLeak.excerpt.includes('alice'), 'excerpt must redact personal username');
  assert.ok(secretLeak.excerpt.includes('/Users/<user>'));
  assert.ok(secretLeak.excerpt.includes('<REDACTED>'));

  const borderBug = byKind.get('border-misalignment');
  assert.equal(borderBug.severity, 'bug');
  assert.equal(borderBug.row, 4);

  const dupBug = byKind.get('duplicate-source');
  assert.equal(dupBug.row, 3);

  const jsBug = byKind.get('js-artifact');
  assert.equal(jsBug.row, 2);
});

test('analyzeCapturedScreen detects all js-artifact variants, case-insensitive duplicate sources, and excludes nested overlay titles', () => {
  for (const artifact of ['NaN', '[object Object]', 'vunknown']) {
    const res = analyzeCapturedScreen(`line with ${artifact} here\n`, {
      label: 'artifact-check',
      expectedRows: 1,
    });
    assert.ok(
      res.anomalies.some((a) => a.kind === 'js-artifact'),
      `expected js-artifact for "${artifact}"`
    );
  }

  for (const dup of ['global, global', 'USER, User']) {
    const res = analyzeCapturedScreen(`Source: ${dup}\n`, {
      label: 'dup-check',
      expectedRows: 1,
    });
    assert.ok(
      res.anomalies.some((a) => a.kind === 'duplicate-source'),
      `expected duplicate-source for "${dup}"`
    );
  }

  // Nested overlay title starting with `╭─ ` or inside `│` with narrower width must NOT trigger border-misalignment
  const overlayScreen = [
    '╭──────────────────────────────╮',
    '╭─ Modal Title ───╮',
    '│  ╭─ Inner ──╮                │',
    '│ Exact width row 123456789012 │',
    '│ Off-by-1 row 123456789012   │',
    '╰──────────────────────────────╯',
  ].join('\n');
  const overlayRes = analyzeCapturedScreen(overlayScreen, {
    label: 'overlay-check',
    expectedRows: 6,
  });
  assert.equal(
    overlayRes.anomalies.some((a) => a.kind === 'border-misalignment'),
    false,
    'nested overlay titles and off-by-1 rows should not trigger border-misalignment'
  );

  // Raw-only canary leak (e.g., hidden inside OSC-8 hyperlink URL stripped by stripAnsi)
  const oscCanary = ['HM', 'SMOKE', 'CANARY', 'OSC8'].join('_');
  const oscScreen = `\x1b]8;;https://example.test/${oscCanary}\x07Click\x1b]8;;\x07\n`;
  const oscRes = analyzeCapturedScreen(oscScreen, {
    label: 'osc-check',
    expectedRows: 1,
    canaryTokens: [oscCanary],
  });
  assert.ok(
    oscRes.anomalies.some((a) => a.kind === 'secret-leak' && a.severity === 'bug'),
    'must detect canary present in raw screen text even if stripped by stripAnsi'
  );
});

test('matchExistingOpenIssue matches exact fingerprint first, then kind/keyword heuristics, and ignores closed issues', () => {
  const openIssues = [
    {
      number: 101,
      title: 'TUI border alignment off in hm remote screen',
      body: 'Right border drifts on narrow viewports.',
      state: 'OPEN',
    },
    {
      number: 102,
      title: 'Duplicate source shown as Workspace, Workspace',
      body: 'Ecosystem table prints Workspace, Workspace for project configs.',
      state: 'OPEN',
    },
    {
      number: 103,
      title: 'Non-ASCII glyph leaked under --ascii mode',
      body: 'Box drawing glyph appears when --ascii is passed.',
      state: 'OPEN',
    },
    {
      number: 104,
      title: 'hm remote throws ECONNREFUSED on stale socket',
      body: 'Client fails with ECONNREFUSED.',
      state: 'OPEN',
    },
    {
      number: 105,
      title: 'Exact fingerprint match issue',
      body: 'Details here.\n<!-- smoke-fingerprint:smoke:border-misalignment:doctor-tab -->',
      state: 'OPEN',
    },
    {
      number: 106,
      title: 'Closed fingerprint issue',
      body: '<!-- smoke-fingerprint:smoke:js-artifact:help-modal -->',
      state: 'CLOSED',
    },
  ];

  // Exact fingerprint takes precedence over keyword match (#105 over #101)
  const exactMatch = matchExistingOpenIssue(
    { kind: 'border-misalignment', label: 'doctor-tab', fingerprint: 'smoke:border-misalignment:doctor-tab' },
    openIssues
  );
  assert.deepEqual(exactMatch, { number: 105, title: 'Exact fingerprint match issue' });

  // Keyword fallbacks
  assert.deepEqual(
    matchExistingOpenIssue({ kind: 'border-misalignment', label: 'other-tab', fingerprint: 'smoke:border-misalignment:other-tab' }, openIssues),
    { number: 101, title: 'TUI border alignment off in hm remote screen' }
  );
  assert.deepEqual(
    matchExistingOpenIssue({ kind: 'duplicate-source', label: 'eco', fingerprint: 'smoke:duplicate-source:eco' }, openIssues),
    { number: 102, title: 'Duplicate source shown as Workspace, Workspace' }
  );
  assert.deepEqual(
    matchExistingOpenIssue({ kind: 'non-ascii', label: 'ascii-mode', fingerprint: 'smoke:non-ascii:ascii-mode' }, openIssues),
    { number: 103, title: 'Non-ASCII glyph leaked under --ascii mode' }
  );
  assert.deepEqual(
    matchExistingOpenIssue({ kind: 'econnrefused', label: 'remote-cli', fingerprint: 'smoke:econnrefused:remote-cli' }, openIssues),
    { number: 104, title: 'hm remote throws ECONNREFUSED on stale socket' }
  );

  // Closed issue is ignored
  assert.equal(
    matchExistingOpenIssue({ kind: 'js-artifact', label: 'help-modal', fingerprint: 'smoke:js-artifact:help-modal' }, openIssues),
    null
  );

  // Two different labels of the same kind with distinct smoke-fingerprints must NOT collide in Pass 2
  const screenAIssues = [
    {
      number: 201,
      title: 'fix(tui): [smoke] js-artifact detected on screen-a',
      body: 'Detected js-artifact [object Object] on TUI screen.\n<!-- smoke-fingerprint:smoke:js-artifact:screen-a -->',
      state: 'OPEN',
    },
  ];
  assert.deepEqual(
    matchExistingOpenIssue(
      { kind: 'js-artifact', label: 'screen-a', fingerprint: 'smoke:js-artifact:screen-a' },
      screenAIssues
    ),
    { number: 201, title: 'fix(tui): [smoke] js-artifact detected on screen-a' }
  );
  assert.equal(
    matchExistingOpenIssue(
      { kind: 'js-artifact', label: 'screen-b', fingerprint: 'smoke:js-artifact:screen-b' },
      screenAIssues
    ),
    null,
    'open smoke issue tagged for screen-a must not suppress screen-b js-artifact'
  );

  // Unmatched anomaly
  assert.equal(matchExistingOpenIssue({ kind: 'unknown-kind', label: 'x', fingerprint: 'smoke:unknown-kind:x' }, openIssues), null);
  assert.equal(matchExistingOpenIssue({ kind: 'border-misalignment', label: 'x' }, []), null);
});

test('formatSmokeBugIssue stamps environment metadata, fingerprint comment, labels, and redacts all personal data and tokens', () => {
  const token = ['hm', 'tok', 'secret123456'].join('_');
  const anomaly = {
    kind: 'border-misalignment',
    label: 'doctor-tab /Users/alice',
    fingerprint: 'smoke:border-misalignment:doctor-tab',
    severity: 'bug',
    row: 12,
    detail: `Row 12 drifted on C:\\Users\\bob\\proj with HM_REMOTE_TOKEN=${token}`,
    excerpt: `│ /home/carol Authorization: Bearer ${token} │`,
  };

  const formatted = formatSmokeBugIssue(anomaly, {
    environmentId: '11111111-2222-4333-8444-555555555555',
    platform: 'win32 (x64)',
    nodeVersion: 'v22.14.0',
    hmVersion: '2.9.1',
    extraTokens: [token],
  });

  assert.equal(typeof formatted.title, 'string');
  assert.equal(typeof formatted.body, 'string');
  assert.ok(Array.isArray(formatted.labels));
  assert.ok(formatted.labels.includes('type: bug'));

  // Required stamps
  assert.ok(formatted.body.includes('Environment GUID'));
  assert.ok(formatted.body.includes('11111111-2222-4333-8444-555555555555'));
  assert.ok(formatted.body.includes('OS / Platform'));
  assert.ok(formatted.body.includes('win32 (x64)'));
  assert.ok(formatted.body.includes('Node.js'));
  assert.ok(formatted.body.includes('v22.14.0'));
  assert.ok(formatted.body.includes('hm version'));
  assert.ok(formatted.body.includes('2.9.1'));
  assert.ok(formatted.body.includes('<!-- smoke-fingerprint:smoke:border-misalignment:doctor-tab -->'));

  // Zero leaks in title or body
  const combined = `${formatted.title}\n${formatted.body}`;
  for (const sensitive of ['alice', 'bob', 'carol', token]) {
    assert.ok(!combined.includes(sensitive), `bug issue must not contain "${sensitive}"`);
  }
  assert.ok(combined.includes('<REDACTED>'));
  assert.ok(combined.includes('/Users/<user>'));
});

test('createSandboxFixture allocates a fresh child dir under rootDir, preserves caller files on cleanup, and seeds Tier 1 CRLF hook', () => {
  const parentDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-smoke-276-test-'));
  const sentinelFile = path.join(parentDir, 'keep-me.txt');
  fs.writeFileSync(sentinelFile, 'caller file must survive cleanup\n', 'utf8');
  const fixture = createSandboxFixture(parentDir);

  try {
    assert.notEqual(path.resolve(fixture.rootDir), path.resolve(parentDir));
    assert.ok(fixture.rootDir.startsWith(path.resolve(parentDir) + path.sep));
    assert.ok(fixture.homeDir.startsWith(path.resolve(fixture.rootDir)));
    assert.ok(fixture.workspaceDir.startsWith(path.resolve(fixture.rootDir)));
    assert.ok(fixture.stalePrefixDir.startsWith(path.resolve(fixture.rootDir)));
    assert.notEqual(path.resolve(fixture.homeDir), path.resolve(os.homedir()));
    assert.equal(typeof fixture.canaryToken, 'string');
    assert.ok(fixture.canaryToken.length >= 16);

    // Seeded hm config exists in both POSIX and Windows isolated slots
    const unixCfg = JSON.parse(
      fs.readFileSync(path.join(fixture.homeDir, '.config', 'harness-mgr', 'config.json'), 'utf8')
    );
    const winCfg = JSON.parse(
      fs.readFileSync(path.join(fixture.homeDir, 'AppData', 'Local', 'harness-mgr', 'config.json'), 'utf8')
    );
    for (const cfg of [unixCfg, winCfg]) {
      assert.equal(cfg.welcomeCompleted, true);
      assert.equal(cfg.showWhatsNew, false);
      assert.equal(cfg.lastSeenVersion, '9.9.9');
      assert.equal(cfg.detectDesktopApps, false);
    }

    // Seeded claude config/env contains synthetic redactable key + canary
    const expectedKey = ['sk', 'ant', 'api03', '0'.repeat(40)].join('-');
    const claudeEnv = fs.readFileSync(path.join(fixture.homeDir, '.claude', '.env'), 'utf8');
    assert.ok(claudeEnv.includes(`ANTHROPIC_API_KEY=${expectedKey}`));
    assert.ok(claudeEnv.includes(fixture.canaryToken));
    const redactedClaudeEnv = redactSmokeText(claudeEnv, { extraTokens: [fixture.canaryToken] });
    assert.ok(!redactedClaudeEnv.includes(expectedKey));
    assert.ok(!redactedClaudeEnv.includes(fixture.canaryToken));

    // Seeded workspace artifacts + CRLF hook fixture
    assert.ok(fs.existsSync(path.join(fixture.workspaceDir, '.claude', 'settings.json')));
    assert.ok(fs.existsSync(path.join(fixture.workspaceDir, 'AGENTS.md')));
    assert.ok(fs.existsSync(path.join(fixture.workspaceDir, '.agents', 'skills', 'smoke-skill', 'SKILL.md')));
    assert.ok(fs.existsSync(fixture.crlfHookPath));
    assert.ok(fs.readFileSync(fixture.crlfHookPath, 'utf8').includes('\r\n'));

    // Seeded stale npm wrapper fixture
    const wrapperPkg = JSON.parse(fs.readFileSync(path.join(fixture.stalePrefixDir, 'package.json'), 'utf8'));
    assert.equal(wrapperPkg.allowScripts['@smoke/tool@1.0.0'], true);
    assert.equal(wrapperPkg.dependencies['@smoke/tool'], '^1.1.0');

    const toolPkg = JSON.parse(
      fs.readFileSync(path.join(fixture.stalePrefixDir, 'node_modules', '@smoke', 'tool', 'package.json'), 'utf8')
    );
    assert.equal(toolPkg.version, '1.1.0');
    assert.equal(toolPkg.scripts.postinstall, 'node ./post.js');

    fixture.cleanup();

    assert.equal(fs.existsSync(fixture.rootDir), false, 'cleanup() must remove only the allocated fixture child dir');
    assert.equal(fs.existsSync(parentDir), true, 'cleanup() must NEVER delete the caller parent directory');
    assert.equal(fs.existsSync(sentinelFile), true, 'cleanup() must preserve unrelated files in parentDir');
    // Calling cleanup() a second time must not throw
    assert.doesNotThrow(() => fixture.cleanup());
  } finally {
    fixture.cleanup();
    rmTemp(parentDir);
  }
});

test('smoke sandbox confines discovery to its own fixture even with inherited probe settings', () => {
  const fixture = createSandboxFixture(os.tmpdir());
  try {
    const env = buildSandboxEnv(fixture, {
      HM_DISABLE_HOST_DISCOVERY: '0',
      Hm_Sandbox_Root: os.tmpdir(),
      HM_SANDBOX_PROBES: '1',
      HM_REPRO_OVERLAY: 'host.json',
    });
    assert.equal(env.HM_DISABLE_HOST_DISCOVERY, '1');
    assert.equal(env.HM_SANDBOX_ROOT, fixture.rootDir);
    assert.equal(env.Hm_Sandbox_Root, undefined);
    assert.equal(env.HM_SANDBOX_PROBES, undefined);
    assert.equal(env.HM_REPRO_OVERLAY, undefined);
  } finally {
    fixture.cleanup();
  }
});

test('createSandboxFixture rejects empty, root, and os.homedir() (including Windows case variants)', () => {
  assert.throws(() => createSandboxFixture(''), /non-empty rootDir/i);
  assert.throws(() => createSandboxFixture('   '), /non-empty rootDir/i);
  assert.throws(() => createSandboxFixture(null), /non-empty rootDir/i);
  assert.throws(() => createSandboxFixture(path.parse(os.tmpdir()).root), /filesystem root/i);
  assert.throws(() => createSandboxFixture(os.homedir()), /os\.homedir/i);
  if (process.platform === 'win32') {
    assert.throws(() => createSandboxFixture(os.homedir().toUpperCase()), /os\.homedir/i);
    assert.throws(() => createSandboxFixture(os.homedir().toLowerCase()), /os\.homedir/i);
  }
});

test('smoke waits for a late scan after a successful but unmatched idle RPC', async () => {
  const calls = [];
  const rpc = async (method, params, opts) => {
    calls.push(method);
    if (method === 'wait') {
      assert.deepEqual(params, { idle: true, timeoutMs: 15_000 });
      assert.ok(opts.timeoutMs > params.timeoutMs);
      return { ok: true, data: { matched: false, timedOut: true } };
    }
    return { ok: true, data: { loading: calls.length === 2, busy: false } };
  };
  const result = await waitForSmokeIdle({ rpc, waitMs: 15_000, maxIdlePolls: 2, pause: async () => {} });
  assert.equal(result.ok, true);
  assert.deepEqual(calls, ['wait', 'state', 'state']);
});

test('smoke rejects a scan that finishes loading but stays busy through the last poll', async () => {
  const calls = [];
  const result = await waitForSmokeIdle({
    rpc: async (method) => {
      calls.push(method);
      if (method === 'wait') return { ok: true, data: { matched: false, timedOut: true } };
      return { ok: true, data: { loading: false, busy: true } };
    },
    waitMs: 15_000,
    maxIdlePolls: 2,
    pause: async () => { calls.push('pause'); },
  });
  assert.equal(result.ok, false);
  assert.match(result.detail, /loading=false, busy=true/);
  assert.deepEqual(calls, ['wait', 'state', 'pause', 'state']);
});

test('sandbox coverage needs a rendered frame for each modal except About on opt-out', () => {
  const captured = new Set(MODAL_PRECEDENCE.map(([, id]) => id));
  assert.ok(modalCoverage(captured, false).ok);
  for (const [, id] of MODAL_PRECEDENCE) {
    captured.delete(id);
    assert.deepEqual(modalCoverage(captured, false), { ok: false, detail: 'Missing ' + id });
    assert.equal(modalCoverage(captured, true).ok, id === 'about');
    captured.add(id);
  }
});

test('original frame audit counts terminal cells and rejects malformed ANSI and lost rows', () => {
  const good = '\x1b[38;5;42m界\x1b[0m';
  for (const newline of ['\n', '\r\n']) {
    assert.ok(validJourneyFrame(good + newline + 'ab' + newline, 2, 2));
  }
  for (const bad of ['界', good + 'x', good + '\x1b[31', good + '\x1b[2J', good + '\x1b]0;title\x07',
    good + '\n\n', good + '\t', good + '\x9b', null]) {
    assert.equal(validJourneyFrame(bad, 2, 1), false);
  }
  assert.equal(validJourneyFrame(good, 2, 2), false);
});

test('journey environment excludes host overrides even with Windows casing and WSL paths', t => {
  const fixture = createSandboxFixture(os.tmpdir());
  t.after(fixture.cleanup);
  const env = buildJourneyEnv(fixture, {
    Path: '/mnt/c/host', USERPROFILE: 'C:\\host', hM_cOnFig_DiR: '/host', HM_BACKUP_DIR: '/host',
    HM_REMOTE_URL: '/host', NODE_OPTIONS: '/host', XDG_CACHE_HOME: '/host', HERMES_HOME: '/host',
    CLAUDE_CONFIG_DIR: '/host', CI: 'true', HM_NO_PATH_CHECK: '1', HM_SANDBOX_PROBES: '1',
  });
  for (const key of ['HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'XDG_CONFIG_HOME', 'XDG_CACHE_HOME',
    'XDG_DATA_HOME', 'CODEX_HOME', 'HM_BACKUP_DIR', 'HM_CACHE_DIR', 'HM_CONFIG_DIR', 'TMPDIR', 'TEMP', 'TMP']) {
    const rel = path.relative(fixture.rootDir, env[key]);
    assert.ok(!path.isAbsolute(rel) && !rel.startsWith('..'), key);
  }
  for (const key of ['Path', 'hM_cOnFig_DiR', 'HM_REMOTE_URL', 'NODE_OPTIONS', 'HERMES_HOME',
    'CLAUDE_CONFIG_DIR', 'CI', 'HM_NO_PATH_CHECK', 'HM_SANDBOX_PROBES']) assert.equal(env[key], undefined);
  assert.equal(env.HM_DISABLE_HOST_DISCOVERY, '1');
  assert.equal(env.HM_SANDBOX_ROOT, fixture.rootDir);
  if (process.platform !== 'win32') {
    for (const file of [path.join(env.HM_CONFIG_DIR, 'config.json'), path.join(env.HOME, '.claude', 'settings.json')]) {
      assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    }
  }
});

test('POSIX sandbox socket length uses UTF-8 bytes and reserves room for the worker PID', () => {
  const max = 96 - Buffer.byteLength('/ipc/hm-2147483647-00000000.sock');
  const root = '/' + 'a'.repeat(max - 1);
  assert.ok(journeySocketFits(root));
  assert.equal(journeySocketFits(root + 'a'), false);
  assert.equal(journeySocketFits(root.slice(0, -1) + '界'), false);
});

test('cancellation stops the sandbox worker before it starts', async () => {
  let sessionDir;
  await assert.rejects(runSandboxJourneys(AbortSignal.abort(), dir => {
    sessionDir = dir;
    if (process.platform !== 'win32') assert.ok(fs.statSync(dir).isDirectory());
  }), { code: 'ABORT_ERR' });
  assert.ok(sessionDir && !fs.existsSync(sessionDir));
});

test('cancelling a live sandbox journey waits for exit and removes the private session', async t => {
  // A session under this TMPDIR would exceed the POSIX socket length limit.
  const prefix = process.platform === 'win32' ? 'hm j-' : 'hm journey ' + 'x'.repeat(80);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => rmTemp(tmp));
  await withTempEnv({ ...process.env, TMPDIR: tmp, TEMP: tmp, TMP: tmp }, async () => {
    const controller = new AbortController();
    let sessionDir;
    const pending = runSandboxJourneys(controller.signal, dir => { sessionDir = dir; }).catch(err => err);
    let pid;
    let socket;
    try {
      await waitForCondition(() => {
        const root = fs.readdirSync(tmp).find(name => name.startsWith('hm-smoke-'));
        if (!root) return false;
        const [session] = listLocalSessions({ sessionDir, pruneStale: false });
        if (!session) return false;
        pid = session.pid;
        socket = session.ipcEndpoint;
        return true;
      }, { timeoutMs: 30_000, label: 'private journey session' });
      if (process.platform !== 'win32') {
        assert.equal(path.dirname(sessionDir), '/tmp');
        assert.equal(path.dirname(socket), sessionDir);
        assert.ok(fs.lstatSync(socket).isSocket());
      }
    } finally {
      controller.abort();
      await pending;
    }
    assert.equal((await pending).code, 'ABORT_ERR');
    assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
    assert.deepEqual(fs.readdirSync(tmp), []);
    if (process.platform !== 'win32') {
      assert.ok(!fs.existsSync(socket));
      assert.ok(!fs.existsSync(path.dirname(socket)));
    }
  });
});

test('sandbox walkthrough frames pass the suite audit', async () => {
  const result = await runSandboxJourneys();
  assert.ok(result.ok, result.detail);
  const canary = ['HM', 'SMOKE', 'CANARY', 'SECRET'].join('_');
  assert.ok(!result.frames.some(({ screen }) => screen.text.includes(canary + '_')), 'canary value leaked');
  const defects = result.frames.flatMap(({ label, screen }) =>
    analyzeCapturedScreen(screen.text, { label, expectedCols: 140, expectedRows: 42 }).anomalies);
  assert.deepEqual(defects.map(({ label, kind, row }) => ({ label, kind, row })), []);
  const screens = new Map(result.frames.map(f => [f.label, f.screen]));
  assert.equal(screens.get('restore-apply')?.activeModal, 'confirm');
  assert.match(screens.get('backup-diff').text, /smokeChange/);
  const restored = screens.get('backup-restored').text;
  assert.match(restored, /\(no differences\)/);
  assert.doesNotMatch(restored, /smokeChange/);
  assert.match(screens.get('report-preview').text, /Smoke description/);
  assert.ok(!screens.get('report-preview').text.includes(process.version));
  assert.ok(!screens.get('report-preview').text.includes('0'.repeat(36)));
});

test('smoke-remote.mjs --sandbox runs end-to-end, isolates HM_BACKUP_DIR & CODEX_HOME, honors host bugReportEnabled=false, verifies Doctor safe-only dry-run, and leaves zero suite-owned orphan processes', async () => {
  const tmpOut = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-smoke-276-out-'));
  const hostBackupSentinelDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-smoke-276-host-bkp-'));
  const hostCodexSentinelDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-smoke-276-host-codex-'));
  const hostCfgSentinelDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-smoke-276-host-cfg-'));
  fs.writeFileSync(
    path.join(hostCfgSentinelDir, 'config.json'),
    JSON.stringify({ bugReportEnabled: false }, null, 2) + '\n',
    'utf8'
  );
  try {
    const sandboxRunEnv = {
      ...process.env,
      HM_BACKUP_DIR: hostBackupSentinelDir,
      CODEX_HOME: hostCodexSentinelDir,
      HM_CONFIG_DIR: hostCfgSentinelDir,
      HM_NO_AUTO_BACKUP: '1',
    };
    const res = await runNodeAsync(
      [SMOKE_SCRIPT, '--sandbox', '--viewports', '110x32', '--out', tmpOut, '--file-bugs', '--json'],
      { env: sandboxRunEnv, timeoutMs: 240_000 }
    );
    assert.ok(
      res.status === 0 || res.status === 1,
      `expected exit 0 or 1, got ${res.status} (stderr: ${res.stderr})`
    );

    const payload = JSON.parse(res.stdout);
    // Every CLI matrix check must be present AND pass: exit 1 from broken CLI JSON output is a failure.
    const cliByName = new Map(payload.cliChecks.map((c) => [c.name, c]));
    for (const name of [
      'cli:--version',
      'cli:--help',
      'cli:status --json',
      'cli:discover --json',
      'cli:doctor --json',
      'cli:doctor --no-color',
      'cli:doctor --ascii --no-color',
      'cli:config --json',
      'cli:backup list --json',
      'cli:ecosystem --json',
      'cli:bug-report --json',
      'cli:status --no-color',
      'cli:status --ascii --no-color',
    ]) {
      assert.ok(cliByName.has(name), `expected CLI check "${name}" to be recorded`);
    }
    // Legacy exception for #331: human-readable `--ascii --no-color` output still leaks non-ASCII glyphs.
    // Only that exact failure is tolerated, and only on the `--ascii` checks; everything else must pass.
    const isKnownAsciiLeak = (chk) =>
      chk.name.endsWith(' --ascii --no-color') && chk.detail === 'non-ASCII character leaked';
    for (const chk of payload.cliChecks) {
      if (isKnownAsciiLeak(chk)) continue;
      assert.equal(chk.ok, true, `expected CLI check "${chk.name}" to pass: ${chk.detail}`);
    }
    assert.equal(payload.schemaVersion, 1);
    assert.equal(payload.mode, 'sandbox');
    assert.match(
      String(payload.environment?.environmentId || ''),
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
    );
    // Host bugReportEnabled: false MUST block --file-bugs even in --sandbox mode
    assert.equal(payload.bugFiling?.disabled, true);
    assert.equal(payload.bugFiling?.bugReportEnabled, false);
    assert.equal(payload.bugFiling?.ok, true);

    // Every TUI check and sandbox mutating check must pass
    for (const chk of payload.checks) {
      assert.equal(chk.ok, true, `expected check "${chk.name}" to pass: ${chk.detail}`);
    }
    for (const name of ['initial-scan-idle', 'tui-ascii-screens']) {
      assert.ok(payload.checks.some((chk) => chk.name === name), `missing sandbox check "${name}"`);
    }
    for (const chk of payload.sandboxMutatingChecks) {
      assert.equal(chk.ok, true, `expected sandbox mutating check "${chk.name}" to pass: ${chk.detail}`);
    }

    assert.ok(Array.isArray(payload.checks) && payload.checks.length >= 15);
    assert.ok(Array.isArray(payload.cliChecks) && payload.cliChecks.length >= 10);
    assert.ok(Array.isArray(payload.sandboxMutatingChecks) && payload.sandboxMutatingChecks.length >= 7);

    const mutations = new Map(payload.sandboxMutatingChecks.map(c => [c.name, c]));
    assert.equal(mutations.get('sandbox:modal-coverage')?.detail, '21 modals captured');
    for (const step of [
      'path-shadow-option', 'duplicate-selected', 'installed-actions', 'native-doctor',
      'advisor-keep', 'activity-next', 'compare-diff', 'doctor-preview', 'troubleshoot-return',
      'skill-diff-toggle', 'inspect-smoke-mcp', 'inspect-smoke-drift', 'report-preview',
      'settings-density', 'settings-mouse', 'shortcut-rebind', 'shortcut-reset',
      'backup-create', 'backup-files', 'backup-diff', 'restore-cancel', 'restore-apply', 'backup-restored',
    ]) {
      assert.equal(mutations.get('sandbox:' + step)?.ok, true, step);
      assert.ok(payload.frames.some(f => f.label === step + '-140x42'), step);
    }
    assert.equal(mutations.get('sandbox:tui-journeys')?.ok, true);

    // Report the failing check above before checking the aggregate exit code.
    const asciiLeaks = new Set(payload.cliChecks.filter((chk) => !chk.ok && isKnownAsciiLeak(chk)).map((chk) => chk.name));
    const unexpected = payload.anomalies.filter((a) =>
      a.severity === 'bug' && !(a.kind === 'non-ascii' && asciiLeaks.has(a.label))
    );
    assert.deepEqual(unexpected.map(({ kind, label }) => ({ kind, label })), [], 'unexpected smoke anomalies');
    assert.equal(res.status, asciiLeaks.size ? 1 : 0, 'only the known --ascii glyph leak (#331) permits exit 1');

    // Host HM_BACKUP_DIR and CODEX_HOME must remain completely untouched
    assert.deepEqual(
      fs.readdirSync(hostBackupSentinelDir),
      [],
      'sandbox mode must override HM_BACKUP_DIR and never write to host backup store'
    );
    assert.deepEqual(
      fs.readdirSync(hostCodexSentinelDir),
      [],
      'sandbox mode must override CODEX_HOME and never touch host CODEX_HOME'
    );

    // Doctor safe-only dry-run must have discovered the seeded hook-crlf Tier 1 fix without applying it
    const doctorDryCheck = payload.sandboxMutatingChecks.find((c) => c.name === 'sandbox:doctor-fix-dry-run');
    assert.ok(doctorDryCheck, 'sandbox:doctor-fix-dry-run check must be present');
    assert.match(doctorDryCheck.detail, /safeOnly=true/);
    assert.match(doctorDryCheck.detail, /hookCrlfPlanned=true/);
    assert.match(doctorDryCheck.detail, /applied=0/);
    assert.match(doctorDryCheck.detail, /unmodified=true/);

    // Theme picker check must have verified live ANSI color preview & revert
    const themeCheck = payload.checks.find((c) => c.name === 'theme-picker-revert');
    assert.ok(themeCheck, 'theme-picker-revert check must be present');
    assert.match(themeCheck.detail, /ansiCaptured=true/);
    assert.match(themeCheck.detail, /ansiChecked=true/);
    assert.match(themeCheck.detail, /previewChanged=true/);
    assert.match(themeCheck.detail, /ansiReverted=true/);

    // #506: About modal is captured and clean, and no frame drops a viewport row
    const aboutCheck = payload.checks.find((c) => c.name === 'modal-about:110x32');
    assert.ok(aboutCheck?.ok, `modal-about check must pass: ${aboutCheck?.detail}`);
    assert.deepEqual(payload.anomalies.filter((a) => a.kind === 'row-count'), []);

    // Zero secret-leak anomalies
    assert.equal(
      payload.anomalies.some((a) => a.kind === 'secret-leak'),
      false,
      'sandbox run must have zero secret-leak anomalies'
    );

    // capture-bundle.json and frame .txt files exist and contain zero canary tokens
    const bundlePath = path.join(tmpOut, 'capture-bundle.json');
    assert.ok(fs.existsSync(bundlePath), 'capture-bundle.json must be written');
    const bundleRaw = fs.readFileSync(bundlePath, 'utf8');
    const bundleObj = JSON.parse(bundleRaw);
    assert.equal(bundleObj.schemaVersion, 1);
    assert.ok(Array.isArray(bundleObj.frames) && bundleObj.frames.length >= 10);

    const canaryPrefix = ['HM', 'SMOKE', 'CANARY', 'SECRET'].join('_');
    const apiKeyPrefix = ['sk', 'ant', 'api03'].join('-');
    assert.ok(!bundleRaw.includes(canaryPrefix), 'capture-bundle.json must not contain canary token');
    assert.ok(!bundleRaw.includes(apiKeyPrefix), 'capture-bundle.json must not contain synthetic API key');

    for (const frame of bundleObj.frames) {
      const frameFile = path.join(tmpOut, frame.file);
      assert.ok(fs.existsSync(frameFile), `expected frame file ${frame.file}`);
      const frameText = fs.readFileSync(frameFile, 'utf8');
      assert.ok(!frameText.includes(canaryPrefix), `${frame.file} must not leak canary token`);
      assert.ok(!frameText.includes(apiKeyPrefix), `${frame.file} must not leak synthetic API key`);
    }

    // Verify ONLY the sandbox's own spawned PID exited (ESRCH). The host session cache is never queried:
    // `hm remote sessions` prunes stale descriptors, so it would mutate the caller's real cache.
    const spawnCheck = payload.checks.find((c) => c.name === 'remote-spawn');
    assert.ok(spawnCheck, 'remote-spawn check must be present');
    const pidMatch = /PID (\d+)/.exec(spawnCheck.detail);
    assert.ok(pidMatch, `expected spawned PID in remote-spawn detail: ${spawnCheck.detail}`);
    const spawnedPid = Number.parseInt(pidMatch[1], 10);
    assert.throws(
      () => process.kill(spawnedPid, 0),
      (err) => err?.code === 'ESRCH',
      `sandbox spawned PID ${spawnedPid} must be dead after teardown`
    );
  } finally {
    rmTemp(tmpOut);
    rmTemp(hostBackupSentinelDir);
    rmTemp(hostCodexSentinelDir);
    rmTemp(hostCfgSentinelDir);
  }
});

test('planBugFilingActions computes deduplicated wouldCreate and wouldComment plans with zero network writes', () => {
  const openIssues = [
    {
      number: 410,
      title: 'Border alignment drifts in hm remote screen',
      body: 'Details.\n<!-- smoke-fingerprint:smoke:border-misalignment:doctor-110x32 -->',
      state: 'OPEN',
    },
    {
      number: 411,
      title: 'Non-ASCII glyph leaked under --ascii mode',
      body: 'Unicode glyph appeared under --ascii.',
      state: 'OPEN',
    },
  ];

  const anomalies = [
    {
      kind: 'border-misalignment',
      label: 'doctor-110x32',
      fingerprint: 'smoke:border-misalignment:doctor-110x32',
      severity: 'bug',
      row: 8,
      detail: 'Border right edge at col 108 vs top border col 110',
      excerpt: '│ row 8 │',
    },
    // Duplicate fingerprint in same run should be collapsed to one action
    {
      kind: 'border-misalignment',
      label: 'doctor-110x32',
      fingerprint: 'smoke:border-misalignment:doctor-110x32',
      severity: 'bug',
      row: 9,
      detail: 'Duplicate anomaly entry',
    },
    {
      kind: 'non-ascii',
      label: 'cli:status --ascii --no-color',
      fingerprint: 'smoke:non-ascii:cli-status-ascii-no-color',
      severity: 'bug',
      row: 12,
      detail: 'Non-ASCII character leaked',
    },
    // Second distinct non-ascii anomaly matching the same open issue #411 must be collapsed to one comment
    {
      kind: 'non-ascii',
      label: 'cli:doctor --ascii --no-color',
      fingerprint: 'smoke:non-ascii:cli-doctor-ascii-no-color',
      severity: 'bug',
      row: 5,
      detail: 'Another non-ASCII character leaked',
    },
    {
      kind: 'js-artifact',
      label: 'ecosystem-110x32',
      fingerprint: 'smoke:js-artifact:ecosystem-110x32',
      severity: 'bug',
      row: 5,
      detail: 'Detected undefined on row 5',
      excerpt: '│ Value: undefined │',
    },
    // Secret-leak anomalies MUST NEVER enter public GitHub issues (private advisory only)
    {
      kind: 'secret-leak',
      label: 'sandbox-backup-diff',
      fingerprint: 'smoke:secret-leak:sandbox-backup-diff',
      severity: 'bug',
      detail: 'Canary secret token leaked in backup diff',
    },
    // Warn-severity anomalies must not be filed as bugs
    {
      kind: 'row-count',
      label: 'installed-110x32',
      fingerprint: 'smoke:row-count:installed-110x32',
      severity: 'warn',
      detail: 'Rendered 31 rows',
    },
  ];

  const envInfo = {
    environmentId: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
    platform: 'Linux (x64)',
    nodeVersion: 'v22.14.0',
    hmVersion: '2.9.1',
  };

  const plan = planBugFilingActions(anomalies, openIssues, envInfo);

  assert.equal(plan.wouldCreate.length, 1);
  assert.equal(plan.wouldCreate[0].fingerprint, 'smoke:js-artifact:ecosystem-110x32');
  assert.ok(plan.wouldCreate[0].labels.includes('type: bug'));
  assert.ok(plan.wouldCreate[0].body.includes('aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'));
  assert.ok(plan.wouldCreate[0].body.includes('<!-- smoke-fingerprint:smoke:js-artifact:ecosystem-110x32 -->'));

  assert.equal(plan.wouldComment.length, 2);
  assert.equal(plan.wouldComment[0].issueNumber, 410);
  assert.equal(plan.wouldComment[1].issueNumber, 411);
  assert.ok(plan.wouldComment[0].body.includes('Cross-OS Smoke Suite Evidence'));

  assert.equal(plan.privateAdvisories.length, 1);
  assert.equal(plan.privateAdvisories[0].kind, 'secret-leak');
  assert.match(plan.privateAdvisories[0].guidance, /SECURITY\.md#how-we-handle-vulnerabilities/);
  assert.equal(plan.wouldCreate.some((x) => x.kind === 'secret-leak'), false);
  assert.equal(plan.wouldComment.some((x) => x.kind === 'secret-leak'), false);

  // Raw --token on argv must always be rejected
  const badArg = parseSmokeArgs(['--url', 'http://127.0.0.1:1234', '--token', 'secret']);
  assert.match(String(badArg.error || ''), /never accepted on argv/i);

  // Mutually exclusive modes must be rejected
  const conflictModes = parseSmokeArgs(['--sandbox', '--live']);
  assert.match(String(conflictModes.error || ''), /mutually exclusive/i);
  const conflictWslUrl = parseSmokeArgs(['--wsl', '--url', 'http://127.0.0.1:8080']);
  assert.match(String(conflictWslUrl.error || ''), /mutually exclusive/i);

  // Leading-dash --distro must be rejected to prevent wsl flag injection
  const badDistro = parseSmokeArgs(['--wsl', '--distro', '-e']);
  assert.match(String(badDistro.error || ''), /Invalid --distro/i);
  const badDistroLong = parseSmokeArgs(['--wsl', '--distro=--exec']);
  assert.match(String(badDistroLong.error || ''), /Invalid --distro/i);

  // Missing option values before another flag must NEVER consume the next flag
  const missingOut = parseSmokeArgs(['--file-bugs', '--out', '--dry-run']);
  assert.match(String(missingOut.error || ''), /--out.*requires/i);
  const missingUrl = parseSmokeArgs(['--url', '--dry-run']);
  assert.match(String(missingUrl.error || ''), /--url.*requires/i);
  const missingTokenEnv = parseSmokeArgs(['--token-env', '--json']);
  assert.match(String(missingTokenEnv.error || ''), /Invalid --token-env/i);
  const missingViewports = parseSmokeArgs(['--viewports', '--json']);
  assert.match(String(missingViewports.error || ''), /--viewports.*requires/i);

  // Dash-prefixed paths remain allowed explicitly via --out=<path>
  const dashOut = parseSmokeArgs(['--file-bugs', '--out=--literal-dir', '--dry-run']);
  assert.equal(dashOut.error, null);
  assert.equal(dashOut.fileBugs, true);
  assert.equal(dashOut.dryRun, true);
  assert.ok(dashOut.outDir.endsWith('--literal-dir'));
});

test('parseOpenIssuesOutput handles paginated NDJSON beyond 100 issues and filters out PR records', () => {
  const lines = [];
  for (let i = 1; i <= 115; i++) {
    lines.push(
      JSON.stringify({
        number: i,
        title: `Issue #${i}`,
        body: i === 112 ? '<!-- smoke-fingerprint:smoke:js-artifact:page-two -->' : 'body',
        state: 'OPEN',
      })
    );
  }
  // Include a PR object to ensure pull_request records are filtered out
  lines.push(JSON.stringify({ number: 999, title: 'PR', pull_request: { url: 'https://example.test/pr/999' } }));

  const parsed = parseOpenIssuesOutput(lines.join('\n') + '\n');
  assert.equal(parsed.ok, true);
  assert.equal(parsed.issues.length, 115);

  const plan = planBugFilingActions(
    [
      {
        kind: 'js-artifact',
        label: 'page-two',
        fingerprint: 'smoke:js-artifact:page-two',
        severity: 'bug',
        detail: 'Detected NaN',
      },
    ],
    parsed.issues,
    { environmentId: '11111111-2222-4333-8444-555555555555' }
  );
  assert.equal(plan.wouldCreate.length, 0);
  assert.equal(plan.wouldComment.length, 1);
  assert.equal(plan.wouldComment[0].issueNumber, 112);

  assert.deepEqual(parseOpenIssuesOutput(''), { ok: true, issues: [] });
});

test('formatSmokeBugIssue preserves systemInfoOptedOut without substituting runner Node version', () => {
  const formatted = formatSmokeBugIssue(
    {
      kind: 'js-artifact',
      label: 'installed-110x32',
      fingerprint: 'smoke:js-artifact:installed-110x32',
      severity: 'bug',
      detail: 'Detected undefined',
    },
    {
      environmentId: '11111111-2222-4333-8444-555555555555',
      systemInfoOptedOut: true,
      platform: 'Linux',
      nodeVersion: null,
      hmVersion: '2.9.1',
    }
  );
  assert.ok(formatted.body.includes('Node.js:** withheld (opted-out)'));
  assert.ok(!formatted.body.includes(process.version), 'opted-out bug issue must not substitute runner Node version');
});

test('runSmokeSuite validates mode, --distro, viewport bounds, and symlinked output paths before running', async () => {
  await assert.rejects(
    () => runSmokeSuite({ mode: 'sandox' }),
    /Invalid smoke mode/i
  );
  await assert.rejects(
    () => runSmokeSuite({ mode: 'url' }),
    /requires a valid http/i
  );
  await assert.rejects(
    () => runSmokeSuite({ mode: 'sandbox', distro: 'Ubuntu' }),
    /only valid with `--wsl`/i
  );
  await assert.rejects(
    () => runSmokeSuite({ mode: 'wsl', distro: '-e' }),
    /Invalid --distro/i
  );
  await assert.rejects(
    () => runSmokeSuite({ mode: 'sandbox', viewports: [{ cols: 10, rows: 10 }] }),
    /Invalid viewport dimensions/i
  );

  // Symlink / junction check on frames directory inside --out
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-smoke-276-symlink-'));
  try {
    const outsideDir = path.join(tmpBase, 'outside');
    const outDir = path.join(tmpBase, 'out');
    fs.mkdirSync(outsideDir, { recursive: true });
    fs.mkdirSync(outDir, { recursive: true });
    const framesLink = path.join(outDir, 'frames');
    let linkCreated = false;
    try {
      fs.symlinkSync(outsideDir, framesLink, process.platform === 'win32' ? 'junction' : 'dir');
      linkCreated = true;
    } catch {
      // Skip symlink assertion only if OS forbids link creation
    }
    if (linkCreated) {
      await assert.rejects(
        () => runSmokeSuite({ mode: 'url', url: 'http://127.0.0.1:9', outDir }),
        /Refusing to write to symlinked frames directory/i
      );
    }
  } finally {
    rmTemp(tmpBase);
  }
});

async function startMockRemoteServer(options = {}) {
  const testToken = options.token || ['hm', 'smoke', 'url', 'mock', '0'.repeat(16)].join('-');
  const testGuid = options.guid || '12345678-1234-4123-8123-123456789abc';
  const requestLog = [];

  const visibleTabs = options.visibleTabs || [
    { id: 'installed', label: 'Installed', num: 1 },
    { id: 'discover', label: 'Discover', num: 2 },
    { id: 'doctor', label: 'Doctor', num: 3 },
    { id: 'ecosystem', label: 'Ecosystem', num: 4 },
  ];
  const bugReportEnabled = options.bugReportEnabled !== false;
  const systemInfoOptedOut = Boolean(options.systemInfoOptedOut);
  const emptyInstalledList = Boolean(options.emptyInstalledList);
  const emptyDiscoverResults = Boolean(options.emptyDiscoverResults);
  const brokenPreferencesKey = Boolean(options.brokenPreferencesKey);
  const stickyThemePreview = Boolean(options.stickyThemePreview);
  const alwaysBusy = Boolean(options.alwaysBusy);
  const onRequest = typeof options.onRequest === 'function' ? options.onRequest : null;

  const mockState = {
    cols: 80,
    rows: 20,
    activeTab: visibleTabs[0]?.id || 'installed',
    activeModal: null,
    filter: '',
    filtering: false,
    theme: 'copper-slate',
    liveThemeColor: '\x1b[38;2;229;169;60m',
    originalThemeColor: '\x1b[38;2;229;169;60m',
  };

  const makeMockScreen = (ansi = false) => {
    const width = mockState.cols;
    const inner = width - 2;
    const color = ansi ? mockState.liveThemeColor : '';
    const reset = ansi ? '\x1b[0m' : '';
    const padLine = (content) => `${color}│${reset}${content.slice(0, inner).padEnd(inner, ' ')}${color}│${reset}`;
    const rows = [`${color}╭${'─'.repeat(inner)}╮${reset}`];
    rows.push(padLine(` Harness Manager v2.9.1  tab=${mockState.activeTab}  modal=${mockState.activeModal || 'none'}`));
    if (mockState.activeTab === 'discover' && mockState.filter.toLowerCase().includes('gh')) {
      if (emptyDiscoverResults) {
        rows.push(padLine(` Filter: /${mockState.filter} (0 matches)`));
      } else {
        rows.push(padLine(' util-gh   GitHub CLI (gh)   available'));
      }
    } else if (mockState.activeModal === 'bugReport') {
      rows.push(padLine(` Bug Report Preview  GUID: ${testGuid}`));
    } else {
      rows.push(padLine(' claude    Claude Code       ok'));
    }
    while (rows.length < mockState.rows - 1) {
      rows.push(padLine(''));
    }
    rows.push(`${color}╰${'─'.repeat(inner)}╯${reset}`);
    return rows.join('\n');
  };

  const getCurrentVisibleItems = () => {
    if (mockState.activeTab === 'installed') {
      return emptyInstalledList ? [] : [{ idx: 0, id: 'claude', name: 'Claude Code', kind: 'cli' }];
    }
    if (mockState.activeTab === 'discover') {
      if (mockState.filter.toLowerCase().includes('gh')) {
        return emptyDiscoverResults ? [] : [{ idx: 0, id: 'util-gh', name: 'GitHub CLI (gh)', kind: 'utility' }];
      }
      return [{ idx: 0, id: 'util-gh', name: 'GitHub CLI (gh)', kind: 'utility' }];
    }
    return [];
  };

  const server = http.createServer((req, res) => {
    const auth = String(req.headers.authorization || '');
    if (auth !== `Bearer ${testToken}`) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'Unauthorized' }));
      return;
    }

    const chunks = [];
    req.on('data', (chunk) => {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    });
    req.on('end', () => {
      const rawBody = chunks.length > 0 ? Buffer.concat(chunks).toString('utf8') : '';
      const parsed = rawBody ? JSON.parse(rawBody) : {};
      const method = String(parsed.method || '');
      const params = parsed.params || {};
      requestLog.push({ path: req.url, method, params });

      if (onRequest) {
        const handled = onRequest({ req, res, method, params, mockState, requestLog });
        if (handled) return;
      }

      const items = getCurrentVisibleItems();
      const baseStatePayload = {
        activeTab: mockState.activeTab,
        activeModal: mockState.activeModal,
        loading: false,
        busy: alwaysBusy,
        filtering: mockState.filtering,
        filter: mockState.filter,
        cols: mockState.cols,
        rows: mockState.rows,
        visibleTabs,
        selectedIndex: items.length > 0 ? 0 : -1,
        selectedItem: items.length > 0 ? items[0] : null,
        listLength: items.length,
        visibleItems: items,
      };

      let result = {};
      if (method === 'info') {
        result = {
          protocolVersion: 1,
          pid: 99999,
          mode: 'http',
          readonly: false,
          environmentId: testGuid,
          environmentIdOptedOut: false,
          systemInfoOptedOut,
          appVersion: '2.9.1',
          cols: mockState.cols,
          rows: mockState.rows,
          activeTab: mockState.activeTab,
          activeModal: mockState.activeModal,
          environment: {
            environmentId: testGuid,
            systemInfoOptedOut,
            osFamily: 'Linux',
            platform: 'linux',
            arch: systemInfoOptedOut ? null : 'x64',
            nodeVersion: systemInfoOptedOut ? null : process.version,
          },
        };
      } else if (method === 'wait') {
        result = {
          matched: !alwaysBusy,
          elapsedMs: 1,
          state: baseStatePayload,
        };
      } else if (method === 'state') {
        result = baseStatePayload;
      } else if (method === 'screen') {
        result = {
          cols: mockState.cols,
          rows: mockState.rows,
          activeTab: mockState.activeTab,
          activeModal: mockState.activeModal,
          text: makeMockScreen(Boolean(params.ansi)),
          ansi: Boolean(params.ansi),
        };
      } else if (method === 'diagnostics') {
        result = {
          schemaVersion: 1,
          config: { theme: mockState.theme, bugReportEnabled },
          environment: {
            environmentId: testGuid,
            environmentIdOptedOut: false,
            systemInfoOptedOut,
            osFamily: 'Linux',
            platform: 'linux',
            arch: systemInfoOptedOut ? null : 'x64',
            nodeVersion: systemInfoOptedOut ? null : process.version,
            appVersion: '2.9.1',
          },
          recentNotices: [],
        };
      } else if (method === 'key') {
        const k = String(params.key || '');
        const kl = k.toLowerCase();
        if (kl === 'escape') {
          if (mockState.activeModal === 'theme' && !stickyThemePreview) {
            mockState.liveThemeColor = mockState.originalThemeColor;
          }
          mockState.activeModal = null;
          mockState.filtering = false;
          mockState.filter = '';
        } else if (kl === 'down' || kl === 'up') {
          if (mockState.activeModal === 'theme') {
            mockState.liveThemeColor = '\x1b[38;2;203;166;247m';
          }
        } else if (kl === 'enter') {
          if (mockState.activeTab === 'installed' && !emptyInstalledList) {
            mockState.activeModal = 'actionMenu';
          }
        } else if (/^[1-9]$/.test(k)) {
          const tabMatch = visibleTabs.find((t) => String(t.num) === k);
          if (tabMatch) {
            mockState.activeTab = tabMatch.id;
          }
        } else if (k === '/') {
          mockState.filtering = true;
        } else if (k === '?') {
          mockState.activeModal = 'help';
        } else if (k === 't') {
          mockState.activeModal = 'theme';
        } else if (k === 'P') {
          if (!brokenPreferencesKey) {
            mockState.activeModal = 'settings';
          }
        } else if (k === ':') {
          mockState.activeModal = 'palette';
        } else if (k === '!') {
          mockState.activeModal = 'bugReport';
        }
        result = { sent: k, activeTab: mockState.activeTab, activeModal: mockState.activeModal };
      } else if (method === 'type') {
        mockState.filter += String(params.text || '');
        result = { typedLength: String(params.text || '').length };
      } else if (method === 'quit') {
        result = { quitting: true };
      }

      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, result }));
    });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  return {
    server,
    baseUrl: `http://127.0.0.1:${addr.port}`,
    token: testToken,
    guid: testGuid,
    requestLog,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

function buildIsolatedUrlEnv(cfgDir, extraEntries = []) {
  fs.mkdirSync(cfgDir, { recursive: true });
  const stripUpper = new Set([
    'HM_REMOTE_URL',
    'HM_REMOTE_TOKEN',
    'HM_CONFIG_DIR',
    'LOCALAPPDATA',
    'XDG_CONFIG_HOME',
    'HOME',
    'USERPROFILE',
  ]);
  return Object.fromEntries([
    ...Object.entries(process.env).filter(([k, v]) => v !== undefined && !stripUpper.has(k.toUpperCase())),
    ['HOME', cfgDir],
    ['USERPROFILE', cfgDir],
    ['LOCALAPPDATA', cfgDir],
    ['XDG_CONFIG_HOME', cfgDir],
    ['HM_CONFIG_DIR', cfgDir],
    ...extraEntries,
  ]);
}

test('smoke-remote.mjs --url restores tab 1 with Escape + Escape + 1, supports case-insensitive token env on Windows, and NEVER sends quit', async () => {
  const mock = await startMockRemoteServer();
  const tmpOut = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-smoke-276-url-'));

  try {
    const tokenEnvName = process.platform === 'win32' ? 'Hm_Test_Smoke_Token' : 'HM_TEST_SMOKE_TOKEN';
    const env = buildIsolatedUrlEnv(path.join(tmpOut, 'cfg'), [[tokenEnvName, mock.token]]);
    const res = await runNodeAsync(
      [SMOKE_SCRIPT, '--url', mock.baseUrl, '--token-env', 'HM_TEST_SMOKE_TOKEN', '--out', tmpOut, '--json'],
      { env }
    );
    assert.equal(res.status, 0, `expected exit 0 in --url mode, got ${res.status} (stderr: ${res.stderr})`);

    const payload = JSON.parse(res.stdout);
    assert.equal(payload.mode, 'url');
    assert.equal(payload.summary.failed, 0);
    assert.equal(payload.summary.bugCount, 0);
    assert.equal(payload.cliChecks.length, 0, '--url mode must skip local CLI matrix');
    assert.equal(payload.sandboxMutatingChecks.length, 0, '--url mode must skip sandbox mutating suite');

    // ZERO quit calls anywhere in request log
    const quitCalls = mock.requestLog.filter((r) => r.method === 'quit' || String(r.path || '').includes('/quit'));
    assert.equal(quitCalls.length, 0, '--url mode must NEVER send quit');

    // Final 3 RPC calls must restore cleanly: key Escape, key Escape, key 1
    const tail = mock.requestLog.filter((r) => r.method === 'key').slice(-3);
    assert.equal(tail.length, 3);
    assert.equal(tail[0].method, 'key');
    assert.equal(tail[0].params.key, 'Escape');
    assert.equal(tail[1].method, 'key');
    assert.equal(tail[1].params.key, 'Escape');
    assert.equal(tail[2].method, 'key');
    assert.equal(tail[2].params.key, '1');

    // Token must not appear in capture-bundle.json
    const bundleRaw = fs.readFileSync(path.join(tmpOut, 'capture-bundle.json'), 'utf8');
    assert.ok(!bundleRaw.includes(mock.token), 'capture-bundle.json must not contain bearer token');
  } finally {
    await mock.close();
    rmTemp(tmpOut);
  }
});

test('smoke-remote.mjs --url honors bugReportEnabled: false opt-out and propagates gh filing failures to exit code', async () => {
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-smoke-276-bugopt-'));
  const optedOutMock = await startMockRemoteServer({ bugReportEnabled: false });
  const enabledMock = await startMockRemoteServer({ bugReportEnabled: true });

  try {
    // 1. Target has bugReportEnabled: false -> --file-bugs MUST keep evidence local and never fail or invoke gh
    const outOptOut = path.join(tmpBase, 'out-optout');
    const envOptOut = buildIsolatedUrlEnv(path.join(tmpBase, 'cfg-optout'), [
      ['HM_TEST_OPT_TOKEN', optedOutMock.token],
      // Empty PATH ensures any accidental gh invocation would fail loudly
      ['PATH', ''],
    ]);
    const resOptOut = await withTempEnv(envOptOut, () =>
      runSmokeSuite({
        mode: 'url',
        url: optedOutMock.baseUrl,
        tokenEnv: 'HM_TEST_OPT_TOKEN',
        outDir: outOptOut,
        fileBugs: true,
        ...FAST_SMOKE_DELAYS,
      })
    );
    assert.equal(resOptOut.exitCode, 0, 'expected exit 0 when bugReportEnabled=false');
    const payloadOptOut = resOptOut.bundle;
    assert.equal(payloadOptOut.bugFiling?.disabled, true);
    assert.equal(payloadOptOut.bugFiling?.bugReportEnabled, false);
    assert.equal(payloadOptOut.bugFiling?.ok, true);

    // 2. Target allows bug reporting, --file-bugs --dry-run with gh unavailable -> exit 1 & bugFiling.ok === false
    const outGhFail = path.join(tmpBase, 'out-ghfail');
    const envGhFail = buildIsolatedUrlEnv(path.join(tmpBase, 'cfg-ghfail'), [
      ['HM_TEST_GH_TOKEN', enabledMock.token],
      ['PATH', ''],
    ]);
    const resGhFail = await withTempEnv(envGhFail, () =>
      runSmokeSuite({
        mode: 'url',
        url: enabledMock.baseUrl,
        tokenEnv: 'HM_TEST_GH_TOKEN',
        outDir: outGhFail,
        fileBugs: true,
        dryRun: true,
        ...FAST_SMOKE_DELAYS,
      })
    );
    assert.equal(resGhFail.exitCode, 1, 'bugFiling.ok === false must propagate to exit code 1');
    const bundleGhFail = JSON.parse(fs.readFileSync(path.join(outGhFail, 'capture-bundle.json'), 'utf8'));
    assert.equal(bundleGhFail.bugFiling?.ok, false);
  } finally {
    await optedOutMock.close();
    await enabledMock.close();
    rmTemp(tmpBase);
  }
});

test('smoke-remote.mjs --url handles systemInfoOptedOut, hidden tabs, empty installed selection, and strict negative probes', async () => {
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-smoke-276-probes-'));

  // A. Opted-out system info + hidden Discover tab + empty Installed list (never sends Enter!)
  const customMock = await startMockRemoteServer({
    systemInfoOptedOut: true,
    emptyInstalledList: true,
    visibleTabs: [
      { id: 'installed', label: 'Installed', num: 1 },
      { id: 'doctor', label: 'Doctor', num: 2 },
      { id: 'ecosystem', label: 'Ecosystem', num: 3 },
    ],
  });

  // B. Broken probes: Discover empty results, sticky theme preview ANSI color, broken P preferences modal
  const brokenMock = await startMockRemoteServer({
    emptyDiscoverResults: true,
    stickyThemePreview: true,
    brokenPreferencesKey: true,
  });

  try {
    const outA = path.join(tmpBase, 'out-a');
    const envA = buildIsolatedUrlEnv(path.join(tmpBase, 'cfg-a'), [['HM_TEST_A_TOKEN', customMock.token]]);
    const resA = await withTempEnv(envA, () =>
      runSmokeSuite({
        mode: 'url',
        url: customMock.baseUrl,
        tokenEnv: 'HM_TEST_A_TOKEN',
        outDir: outA,
        ...FAST_SMOKE_DELAYS,
      })
    );
    assert.equal(resA.exitCode, 0, 'expected exit 0 for opted-out/hidden-tab/empty-list session');
    const payloadA = resA.bundle;
    assert.equal(payloadA.environment.systemInfoOptedOut, true);
    assert.equal(payloadA.environment.nodeVersion, null, 'must not substitute runner Node version when opted out');
    assert.equal(payloadA.checks.find((c) => c.name === 'remote-info')?.ok, true);
    assert.ok(payloadA.frames.some((f) => f.label.startsWith('doctor-')), 'Doctor tab must be captured via its visible num (2)');
    assert.ok(payloadA.frames.some((f) => f.label.startsWith('ecosystem-')), 'Ecosystem tab must be captured via its visible num (3)');
    assert.equal(payloadA.frames.some((f) => f.label.startsWith('discover-')), false, 'hidden Discover tab must be skipped');
    // Enter must NEVER be sent when installed list has no selectedItem
    assert.equal(
      customMock.requestLog.some((r) => r.method === 'key' && String(r.params?.key || '').toLowerCase() === 'enter'),
      false,
      'must never send Enter when installed tab has no selectedItem'
    );

    const outB = path.join(tmpBase, 'out-b');
    const envB = buildIsolatedUrlEnv(path.join(tmpBase, 'cfg-b'), [['HM_TEST_B_TOKEN', brokenMock.token]]);
    const resB = await withTempEnv(envB, () =>
      runSmokeSuite({
        mode: 'url',
        url: brokenMock.baseUrl,
        tokenEnv: 'HM_TEST_B_TOKEN',
        outDir: outB,
        ...FAST_SMOKE_DELAYS,
      })
    );
    assert.equal(resB.exitCode, 1, 'broken discover/theme/preferences probes must fail the suite');
    const payloadB = resB.bundle;
    assert.equal(payloadB.checks.find((c) => c.name === 'discover-live-search')?.ok, false, 'empty visibleItems must fail discover-live-search even when /gh is echoed');
    assert.equal(payloadB.checks.find((c) => c.name === 'theme-picker-revert')?.ok, false, 'unreverted live ANSI colors must fail theme-picker-revert');
    assert.equal(payloadB.checks.find((c) => c.name === 'modal-preferences')?.ok, false, 'broken P binding must fail modal-preferences');
    assert.equal(
      payloadB.frames.some((f) => f.label.startsWith('modal-preferences-')),
      false,
      'failed modal open must not save underlying tab as modal-preferences frame'
    );
  } finally {
    await customMock.close();
    await brokenMock.close();
    rmTemp(tmpBase);
  }
});

test('runSmokeSuite skips interactive journey on busy target and runs teardown when aborted mid-run', async () => {
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-smoke-276-abort-'));
  const abortController = new AbortController();

  // Abort after first `screen` call to verify mid-run cancellation triggers clean --url teardown
  const abortMock = await startMockRemoteServer({
    onRequest: ({ method }) => {
      if (method === 'screen') {
        abortController.abort(new Error('Simulated SIGINT cancel'));
      }
      return false;
    },
  });

  // Busy target: wait matched=false and state busy=true
  let statePolls = 0;
  const busyMock = await startMockRemoteServer({
    alwaysBusy: true,
    onRequest: ({ method, res }) => {
      if (method === 'state') {
        statePolls += 1;
        // Speed up test by returning busy=true on first 2 polls, then exiting loop via abort on 3rd?
        // Actually test directly against real busy polling? Wait: 40 polls * 250ms = 10s; acceptable, let's check!
        void res;
      }
      return false;
    },
  });

  const savedToken = process.env.HM_TEST_ABORT_TOKEN;
  const savedBusyToken = process.env.HM_TEST_BUSY_TOKEN;
  try {
    process.env.HM_TEST_ABORT_TOKEN = abortMock.token;
    const outAbort = path.join(tmpBase, 'out-abort');
    await assert.rejects(
      () =>
        runSmokeSuite({
          mode: 'url',
          url: abortMock.baseUrl,
          tokenEnv: 'HM_TEST_ABORT_TOKEN',
          outDir: outAbort,
          signal: abortController.signal,
          ...FAST_SMOKE_DELAYS,
        }),
      /Simulated SIGINT cancel/i
    );
    // Zero quit calls and teardown restored Escape + Escape + 1
    assert.equal(abortMock.requestLog.some((r) => r.method === 'quit'), false);
    const tail = abortMock.requestLog.filter((r) => r.method === 'key').slice(-3);
    assert.equal(tail.length, 3);
    assert.equal(abortMock.requestLog.at(-1).method, 'state', 'teardown must read the final state to check restoration');
    assert.deepEqual(
      tail.map((r) => [r.method, r.params?.key]),
      [
        ['key', 'Escape'],
        ['key', 'Escape'],
        ['key', '1'],
      ]
    );

    // Busy target: must fail initial-scan-idle and MUST NOT inject interactive journey keys
    process.env.HM_TEST_BUSY_TOKEN = busyMock.token;
    const outBusy = path.join(tmpBase, 'out-busy');
    const busyRes = await runSmokeSuite({
      mode: 'url',
      url: busyMock.baseUrl,
      tokenEnv: 'HM_TEST_BUSY_TOKEN',
      outDir: outBusy,
      maxIdlePolls: 3,
      ...FAST_SMOKE_DELAYS,
    });
    assert.equal(busyRes.exitCode, 1);
    assert.equal(busyRes.bundle.checks.find((c) => c.name === 'initial-scan-idle')?.ok, false);
    assert.ok(statePolls >= 1);
    // A target the suite never drove stays untouched: zero journey keys AND zero teardown restore keys
    const allKeyCalls = busyMock.requestLog.filter((r) => r.method === 'key').map((r) => r.params?.key);
    assert.deepEqual(allKeyCalls, []);
  } finally {
    if (savedToken === undefined) delete process.env.HM_TEST_ABORT_TOKEN;
    else process.env.HM_TEST_ABORT_TOKEN = savedToken;
    if (savedBusyToken === undefined) delete process.env.HM_TEST_BUSY_TOKEN;
    else process.env.HM_TEST_BUSY_TOKEN = savedBusyToken;
    await abortMock.close();
    await busyMock.close();
    rmTemp(tmpBase);
  }
});

test('smoke-remote.mjs --url never sends quit or restore keys when info fails before the suite drove the target', async () => {
  const testToken = ['hm', 'smoke', 'url', 'err', '0'.repeat(16)].join('-');
  const requestLog = [];

  const server = http.createServer((req, res) => {
    const auth = String(req.headers.authorization || '');
    if (auth !== `Bearer ${testToken}`) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'Unauthorized' }));
      return;
    }
    const chunks = [];
    req.on('data', (chunk) => {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    });
    req.on('end', () => {
      const rawBody = chunks.length > 0 ? Buffer.concat(chunks).toString('utf8') : '';
      const parsed = rawBody ? JSON.parse(rawBody) : {};
      const method = String(parsed.method || '');
      const params = parsed.params || {};
      requestLog.push({ path: req.url, method, params });

      if (method === 'info') {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: `Simulated mid-run failure with ${testToken}` }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, result: { sent: params.key || null, activeTab: 'installed', activeModal: null } }));
    });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  const tmpOut = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-smoke-276-url-err-'));

  try {
    const stripUpper = new Set(['HM_REMOTE_URL', 'HM_REMOTE_TOKEN']);
    const env = Object.fromEntries([
      ...Object.entries(process.env).filter(([k, v]) => v !== undefined && !stripUpper.has(k.toUpperCase())),
      ['HM_TEST_ERR_TOKEN', testToken],
    ]);
    const res = await runNodeAsync(
      [SMOKE_SCRIPT, '--url', baseUrl, '--token-env', 'HM_TEST_ERR_TOKEN', '--out', tmpOut, '--json'],
      { env }
    );
    assert.equal(res.status, 1, 'simulated info failure should exit 1');
    const errPayload = JSON.parse(res.stdout);
    assert.equal(errPayload.ok, false);
    assert.ok(!res.stdout.includes(testToken), 'fatal JSON error must redact active --url token');
    assert.ok(!res.stderr.includes(testToken), 'fatal stderr must redact active --url token');

    // ZERO quit calls
    assert.equal(
      requestLog.filter((r) => r.method === 'quit' || String(r.path || '').includes('/quit')).length,
      0,
      '--url error teardown must NEVER send quit'
    );

    // The suite never drove this target, so teardown must leave it untouched (restore after a mid-run
    // abort is covered by the abort test above).
    assert.deepEqual(
      requestLog.filter((r) => r.method !== 'info').map((r) => r.method),
      [],
      'no key may reach a target whose info call failed'
    );
  } finally {
    await new Promise((resolve) => server.close(resolve));
    rmTemp(tmpOut);
  }
});

test('findAsciiModeViolation enforces full ASCII in strict sandbox mode and renderer-only glyphs on live hosts', () => {
  const userAccented = 'Skill: cafe-résumé-helper [ok]\n';
  const rendererLeak = 'Header — Status · OK\n';
  const boxLeak = '╭── Panel ──╮\n';

  assert.ok(findAsciiModeViolation(userAccented, { strict: true }), 'sandbox strict mode must flag any non-ASCII');
  assert.equal(findAsciiModeViolation(userAccented, { strict: false }), null, 'live non-strict mode must allow accented user data');
  assert.ok(findAsciiModeViolation(rendererLeak, { strict: false }), 'live mode must still catch renderer glyphs (em dash / middle dot)');
  assert.ok(findAsciiModeViolation(boxLeak, { strict: false }), 'live mode must still catch box-drawing glyphs');
  assert.equal(findAsciiModeViolation('Plain ASCII status: OK\n', { strict: true }), null);
});

test('smoke-remote.mjs --url handles Round 2 edge cases: omitted bugReportEnabled, ANSI-16 theme fallback, live Discover filter, action-menu modal/filter guard, missing visibleTabs, strict screen.activeModal, and abort during bug filing', async () => {
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-smoke-276-r2-'));

  // 1. Target omits config.bugReportEnabled -> fail closed; ANSI-16 theme fallback passes; Discover pre-filtered to Cursor app
  const r2PassMock = await startMockRemoteServer({
    onRequest: ({ res, method, params, mockState }) => {
      if (method === 'diagnostics') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            ok: true,
            result: {
              schemaVersion: 1,
              config: { theme: mockState.theme }, // bugReportEnabled intentionally omitted
              environment: {
                environmentId: '12345678-1234-4123-8123-123456789abc',
                environmentIdOptedOut: false,
                systemInfoOptedOut: false,
                osFamily: 'Linux',
                platform: 'linux',
                arch: 'x64',
                nodeVersion: process.version,
                appVersion: '2.9.1',
              },
              recentNotices: [],
            },
          })
        );
        return true;
      }
      if (method === 'screen' && params.ansi) {
        // ANSI-16 only (same \x1b[36m across themes)
        const inner = mockState.cols - 2;
        const pad = (s) => `\x1b[36m│\x1b[0m${s.slice(0, inner).padEnd(inner, ' ')}\x1b[36m│\x1b[0m`;
        const rows = [`\x1b[36m╭${'─'.repeat(inner)}╮\x1b[0m`, pad(` tab=${mockState.activeTab} modal=${mockState.activeModal || 'none'}`)];
        while (rows.length < mockState.rows - 1) rows.push(pad(''));
        rows.push(`\x1b[36m╰${'─'.repeat(inner)}╯\x1b[0m`);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            ok: true,
            result: {
              cols: mockState.cols,
              rows: mockState.rows,
              activeTab: mockState.activeTab,
              activeModal: mockState.activeModal,
              text: rows.join('\n'),
              ansi: true,
            },
          })
        );
        return true;
      }
      if (method === 'state' && mockState.activeTab === 'discover') {
        const items =
          !mockState.filter || 'cursor'.includes(mockState.filter.toLowerCase())
            ? [{ idx: 0, id: 'app-cursor', name: 'Cursor', kind: 'app' }]
            : [];
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            ok: true,
            result: {
              activeTab: 'discover',
              activeModal: mockState.activeModal,
              loading: false,
              busy: false,
              filtering: mockState.filtering,
              filter: mockState.filter,
              cols: mockState.cols,
              rows: mockState.rows,
              visibleTabs: [
                { id: 'installed', label: 'Installed', num: 1 },
                { id: 'discover', label: 'Discover', num: 2 },
                { id: 'doctor', label: 'Doctor', num: 3 },
                { id: 'ecosystem', label: 'Ecosystem', num: 4 },
              ],
              selectedIndex: items.length > 0 ? 0 : -1,
              selectedItem: items[0] || null,
              listLength: items.length,
              visibleItems: items,
            },
          })
        );
        return true;
      }
      return false;
    },
  });

  // 2. Action menu precondition guard: installed tab has activeModal='confirm' -> Enter must NEVER be sent
  let sawBugReportKey = false;
  const confirmModalGuardMock = await startMockRemoteServer({
    onRequest: ({ res, method, params, mockState }) => {
      if (method === 'key' && params.key === '!') {
        sawBugReportKey = true;
      }
      if (method === 'state' && sawBugReportKey && mockState.activeTab === 'installed') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            ok: true,
            result: {
              activeTab: 'installed',
              activeModal: 'confirm',
              loading: false,
              busy: false,
              filtering: false,
              filter: '',
              cols: mockState.cols,
              rows: mockState.rows,
              visibleTabs: [
                { id: 'installed', label: 'Installed', num: 1 },
                { id: 'discover', label: 'Discover', num: 2 },
                { id: 'doctor', label: 'Doctor', num: 3 },
                { id: 'ecosystem', label: 'Ecosystem', num: 4 },
              ],
              selectedIndex: 0,
              selectedItem: { idx: 0, id: 'claude', name: 'Claude Code', kind: 'cli' },
              listLength: 1,
              visibleItems: [{ idx: 0, id: 'claude', name: 'Claude Code', kind: 'cli' }],
            },
          })
        );
        return true;
      }
      return false;
    },
  });

  // 3. Strict screen.activeModal (screen returns activeModal: null even though key P returned 'settings')
  //    AND state omitting visibleTabs fails instead of skipping!
  let prefKeySeen = false;
  const strictFailMock = await startMockRemoteServer({
    onRequest: ({ res, method, params, mockState }) => {
      if (method === 'key' && params.key === 'P') {
        prefKeySeen = true;
        mockState.activeModal = null; // Modal didn't stay open on screen
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, result: { sent: 'P', activeTab: mockState.activeTab, activeModal: 'settings' } }));
        return true;
      }
      if (method === 'screen' && prefKeySeen) {
        prefKeySeen = false;
        const inner = mockState.cols - 2;
        const pad = (s) => `│${s.slice(0, inner).padEnd(inner, ' ')}│`;
        const rows = [`╭${'─'.repeat(inner)}╮`, pad(' underlying tab screen')];
        while (rows.length < mockState.rows - 1) rows.push(pad(''));
        rows.push(`╰${'─'.repeat(inner)}╯`);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            ok: true,
            result: {
              cols: mockState.cols,
              rows: mockState.rows,
              activeTab: mockState.activeTab,
              activeModal: null,
              text: rows.join('\n'),
              ansi: false,
            },
          })
        );
        return true;
      }
      return false;
    },
  });

  // 4. state omits visibleTabs -> must record failed state-visible-tabs check
  const missingTabsMock = await startMockRemoteServer({
    onRequest: ({ res, method, mockState }) => {
      if (method === 'state') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            ok: true,
            result: {
              activeTab: mockState.activeTab,
              activeModal: null,
              loading: false,
              busy: false,
              filtering: false,
              filter: '',
              cols: mockState.cols,
              rows: mockState.rows,
              selectedIndex: -1,
              selectedItem: null,
              listLength: 0,
              visibleItems: [],
            },
          })
        );
        return true;
      }
      return false;
    },
  });

  // 5. Abort during bug-filing phase (signal stays connected through executeBugFiling)
  const bugFilingAbortController = new AbortController();
  let diagCallsForAbort = 0;
  const abortBeforeBugFilingMock = await startMockRemoteServer({
    onRequest: ({ method }) => {
      if (method === 'diagnostics') {
        diagCallsForAbort += 1;
        // Diagnostics is called 2x during theme picker, 1x in section 6, and 1x by `hm remote bug-report`
        if (diagCallsForAbort >= 4) {
          setTimeout(() => {
            bugFilingAbortController.abort(new Error('Aborted before bug filing'));
          }, 10);
        }
      }
      return false;
    },
  });

  const savedAbortTok = process.env.HM_TEST_BF_ABORT_TOKEN;
  try {
    // Case 1: omitted bugReportEnabled fails closed + ANSI-16 theme passes + live Discover adapts to Cursor
    const out1 = path.join(tmpBase, 'out-1');
    const env1 = buildIsolatedUrlEnv(path.join(tmpBase, 'cfg-1'), [
      ['HM_TEST_R2_1', r2PassMock.token],
      ['PATH', ''],
    ]);
    const res1 = await withTempEnv(env1, () =>
      runSmokeSuite({
        mode: 'url',
        url: r2PassMock.baseUrl,
        tokenEnv: 'HM_TEST_R2_1',
        outDir: out1,
        fileBugs: true,
        ...FAST_SMOKE_DELAYS,
      })
    );
    assert.equal(res1.exitCode, 0, 'expected exit 0 for Case 1');
    const p1 = res1.bundle;
    assert.equal(p1.bugFiling?.disabled, true, 'omitted config.bugReportEnabled must fail closed');
    assert.equal(p1.checks.find((c) => c.name === 'theme-picker-revert')?.ok, true, 'ANSI-16 fallback must pass theme-picker-revert');
    assert.equal(p1.checks.find((c) => c.name === 'discover-live-search')?.ok, true, 'live --url Discover search must query visible item (Cursor)');
    assert.match(p1.checks.find((c) => c.name === 'discover-live-search')?.detail || '', /cursor/i);

    // Case 2: activeModal='confirm' on installed tab -> Enter NEVER sent
    const out2 = path.join(tmpBase, 'out-2');
    const env2 = buildIsolatedUrlEnv(path.join(tmpBase, 'cfg-2'), [['HM_TEST_R2_2', confirmModalGuardMock.token]]);
    const res2 = await withTempEnv(env2, () =>
      runSmokeSuite({
        mode: 'url',
        url: confirmModalGuardMock.baseUrl,
        tokenEnv: 'HM_TEST_R2_2',
        outDir: out2,
        ...FAST_SMOKE_DELAYS,
      })
    );
    // This mock keeps reporting the confirm modal after Escape, so the only failure allowed is the
    // teardown check that reports the session was not restored.
    assert.equal(res2.exitCode, 1, 'expected exit 1 for Case 2 (unrestored confirm modal)');
    const p2 = res2.bundle;
    assert.deepEqual(
      p2.checks.filter((c) => !c.ok).map((c) => c.name),
      ['url-teardown-restore'],
      'a modal the suite cannot dismiss must fail only url-teardown-restore'
    );
    assert.match(p2.checks.find((c) => c.name === 'url-teardown-restore').detail, /activeModal=confirm/);
    assert.equal(
      confirmModalGuardMock.requestLog.some((r) => r.method === 'key' && String(r.params?.key || '').toLowerCase() === 'enter'),
      false,
      'must never send Enter when activeModal is non-null (confirm dialog guard)'
    );

    // Case 3: screen.activeModal === null overrides key.activeModal === 'settings' -> fails modal-preferences
    const out3 = path.join(tmpBase, 'out-3');
    const env3 = buildIsolatedUrlEnv(path.join(tmpBase, 'cfg-3'), [['HM_TEST_R2_3', strictFailMock.token]]);
    const res3 = await withTempEnv(env3, () =>
      runSmokeSuite({
        mode: 'url',
        url: strictFailMock.baseUrl,
        tokenEnv: 'HM_TEST_R2_3',
        outDir: out3,
        ...FAST_SMOKE_DELAYS,
      })
    );
    assert.equal(res3.exitCode, 1);
    const p3 = res3.bundle;
    assert.equal(p3.checks.find((c) => c.name === 'modal-preferences')?.ok, false, 'screen.activeModal===null must fail modal-preferences');

    // Case 4: state omitting visibleTabs fails instead of silently skipping tabs
    const out4 = path.join(tmpBase, 'out-4');
    const env4 = buildIsolatedUrlEnv(path.join(tmpBase, 'cfg-4'), [['HM_TEST_R2_4', missingTabsMock.token]]);
    const res4 = await withTempEnv(env4, () =>
      runSmokeSuite({
        mode: 'url',
        url: missingTabsMock.baseUrl,
        tokenEnv: 'HM_TEST_R2_4',
        outDir: out4,
        ...FAST_SMOKE_DELAYS,
      })
    );
    assert.equal(res4.exitCode, 1);
    const p4 = res4.bundle;
    assert.equal(
      p4.checks.some((c) => c.name.startsWith('state-visible-tabs:') && c.ok === false),
      true,
      'omitted visibleTabs must record a failed state-visible-tabs check'
    );

    // Case 5: abort stays connected into bug-filing phase
    process.env.HM_TEST_BF_ABORT_TOKEN = abortBeforeBugFilingMock.token;
    const out5 = path.join(tmpBase, 'out-5');
    await assert.rejects(
      () =>
        runSmokeSuite({
          mode: 'url',
          url: abortBeforeBugFilingMock.baseUrl,
          tokenEnv: 'HM_TEST_BF_ABORT_TOKEN',
          outDir: out5,
          fileBugs: true,
          dryRun: true,
          signal: bugFilingAbortController.signal,
          ...FAST_SMOKE_DELAYS,
        }),
      /Aborted before bug filing/i
    );
  } finally {
    if (savedAbortTok === undefined) delete process.env.HM_TEST_BF_ABORT_TOKEN;
    else process.env.HM_TEST_BF_ABORT_TOKEN = savedAbortTok;
    await r2PassMock.close();
    await confirmModalGuardMock.close();
    await strictFailMock.close();
    await missingTabsMock.close();
    await abortBeforeBugFilingMock.close();
    rmTemp(tmpBase);
  }
});

// ---------------------------------------------------------------------------------------------
// Regression tests for the Codex review findings on #276
// ---------------------------------------------------------------------------------------------

function makeReachError(causeCode, message = 'socket hang up') {
  const cause = Object.assign(new Error(message), { code: causeCode });
  return new Error(`Could not reach remote hm endpoint (127.0.0.1:1): ${message}`, { cause });
}

test('shouldRetryRemoteRpc never replays mutating RPCs after an ambiguous "Could not reach" failure', () => {
  const ambiguous = makeReachError('ECONNRESET');
  const refused = makeReachError('ECONNREFUSED', 'connect ECONNREFUSED 127.0.0.1:1');
  for (const method of ['key', 'type', 'action', 'paste', 'resize', 'quit']) {
    assert.equal(shouldRetryRemoteRpc(method, ambiguous), false, `${method} must not replay after ECONNRESET`);
    assert.equal(shouldRetryRemoteRpc(method, refused), true, `${method} may retry after confirmed ECONNREFUSED`);
    assert.equal(
      shouldRetryRemoteRpc(method, new Error('Could not reach remote hm endpoint (h): ECONNREFUSED-looking text')),
      false,
      `${method} must not trust message text without an ECONNREFUSED error code`
    );
  }
  for (const method of ['info', 'state', 'screen', 'diagnostics', 'wait']) {
    assert.equal(shouldRetryRemoteRpc(method, ambiguous), true, `${method} is read-only and may retry`);
    assert.equal(shouldRetryRemoteRpc(method, refused), true);
    assert.equal(shouldRetryRemoteRpc(method, new Error('HTTP 500 error')), false);
  }
  // Dual-stack AggregateError: confirmed only when every address refused.
  const allRefused = Object.assign(new AggregateError([{ code: 'ECONNREFUSED' }, { code: 'ECONNREFUSED' }], ''), {
    code: 'ECONNREFUSED',
  });
  const mixed = Object.assign(new AggregateError([{ code: 'ECONNREFUSED' }, { code: 'ETIMEDOUT' }], ''), {
    code: 'ECONNREFUSED',
  });
  assert.equal(shouldRetryRemoteRpc('key', new Error('Could not reach x', { cause: allRefused })), true);
  assert.equal(shouldRetryRemoteRpc('key', new Error('Could not reach x', { cause: mixed })), false);
  const abortErr = Object.assign(new Error('aborted'), { name: 'AbortError', code: 'ABORT_ERR' });
  assert.equal(shouldRetryRemoteRpc('state', abortErr), false);
});

test('runSmokeSuite sends a dropped mutating key exactly once but retries a dropped read-only state', async () => {
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-smoke-276-replay-'));
  let droppedKey = false;
  let droppedState = false;
  const mock = await startMockRemoteServer({
    onRequest: ({ req, method, params }) => {
      if (method === 'key' && params.key === '?' && !droppedKey) {
        droppedKey = true;
        req.socket.destroy(); // delivered, then the connection dies: ambiguous for the client
        return true;
      }
      if (method === 'state' && !droppedState) {
        droppedState = true;
        req.socket.destroy();
        return true;
      }
      return false;
    },
  });
  const saved = process.env.HM_TEST_REPLAY_TOKEN;
  try {
    process.env.HM_TEST_REPLAY_TOKEN = mock.token;
    const res = await runSmokeSuite({
      mode: 'url',
      url: mock.baseUrl,
      tokenEnv: 'HM_TEST_REPLAY_TOKEN',
      outDir: path.join(tmpBase, 'out'),
    });
    assert.equal(droppedKey, true, 'the mock must have dropped the "?" key request');
    assert.equal(droppedState, true, 'the mock must have dropped a state request');
    assert.equal(
      mock.requestLog.filter((r) => r.method === 'key' && r.params?.key === '?').length,
      1,
      'a mutating key must never be replayed after an ambiguous connection failure'
    );
    const helpChk = res.bundle.checks.find((c) => c.name.startsWith('modal-help'));
    assert.equal(helpChk?.ok, false, 'the dropped key must surface as a failed check, not a silent replay');
    assert.match(helpChk.detail, /keyOk=false/);
    assert.ok(mock.requestLog.filter((r) => r.method === 'state').length >= 2, 'read-only state must be retried');
  } finally {
    if (saved === undefined) delete process.env.HM_TEST_REPLAY_TOKEN;
    else process.env.HM_TEST_REPLAY_TOKEN = saved;
    await mock.close();
    rmTemp(tmpBase);
  }
});

test('readHostReportingPolicy fails closed for unreadable or malformed host config.json but not for ENOENT', () => {
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-smoke-276-hostcfg-'));
  const mk = (name, content) => {
    const dir = path.join(tmpBase, name);
    fs.mkdirSync(dir, { recursive: true });
    if (content !== undefined) fs.writeFileSync(path.join(dir, 'config.json'), content, 'utf8');
    return dir;
  };
  try {
    const missing = readHostReportingPolicy({ configDir: mk('missing') });
    assert.equal(missing.hostConfigState, 'missing');
    assert.equal(missing.hostSystemInfoOptedOut, false, 'a missing config.json uses defaults, not opt-out');

    for (const [name, content] of [
      ['malformed', '{ "bugReportEnabled": true, '],
      ['empty', ''],
      ['array', '[]'],
      ['null', 'null'],
    ]) {
      const policy = readHostReportingPolicy({ configDir: mk(name, content) });
      assert.deepEqual(
        policy,
        { hostBugReportEnabled: false, hostSystemInfoOptedOut: true, hostConfigState: 'unreadable' },
        `${name} config.json must disable public filing and opt out of system info`
      );
    }

    // config.json exists but is not a readable file (EISDIR): fail closed as well.
    const dirCfg = mk('isdir');
    fs.mkdirSync(path.join(dirCfg, 'config.json'));
    assert.equal(readHostReportingPolicy({ configDir: dirCfg }).hostConfigState, 'unreadable');
    assert.equal(readHostReportingPolicy({ configDir: dirCfg }).hostBugReportEnabled, false);

    const optedOut = readHostReportingPolicy({
      configDir: mk('optout', JSON.stringify({ bugReportEnabled: true, shareSystemInfo: false })),
    });
    assert.deepEqual(optedOut, { hostBugReportEnabled: true, hostSystemInfoOptedOut: true, hostConfigState: 'ok' });

    const allowed = readHostReportingPolicy({
      configDir: mk('allowed', JSON.stringify({ bugReportEnabled: true, shareSystemInfo: true })),
    });
    assert.deepEqual(allowed, { hostBugReportEnabled: true, hostSystemInfoOptedOut: false, hostConfigState: 'ok' });
  } finally {
    rmTemp(tmpBase);
  }
});

test('buildSmokeEnvInfo withholds system info when the HOST opted out even if the target did not', () => {
  const infoPayload = {
    environmentId: '12345678-1234-4123-8123-123456789abc',
    appVersion: '2.9.1',
    systemInfoOptedOut: false,
    environment: { osFamily: 'Linux', platform: 'linux', arch: 'x64', nodeVersion: 'v22.1.0' },
  };
  const shared = buildSmokeEnvInfo(infoPayload, { hostSystemInfoOptedOut: false, homeDir: '/tmp/h' });
  assert.equal(shared.systemInfoOptedOut, false);
  assert.equal(shared.platform, 'Linux (x64)');
  assert.equal(shared.nodeVersion, 'v22.1.0');
  assert.equal(shared.homeDir, '/tmp/h');

  const hostOptOut = buildSmokeEnvInfo(infoPayload, { hostSystemInfoOptedOut: true });
  assert.equal(hostOptOut.systemInfoOptedOut, true);
  assert.equal(hostOptOut.nodeVersion, 'withheld (opted-out)');
  assert.equal(hostOptOut.platform, 'Linux', 'arch must be withheld under host opt-out');

  const noTarget = buildSmokeEnvInfo(null, { hostSystemInfoOptedOut: true });
  assert.equal(noTarget.platform, 'withheld (opted-out)', 'must never substitute the runner platform');
  assert.equal(noTarget.nodeVersion, 'withheld (opted-out)');

  const plan = planBugFilingActions(
    [{ kind: 'js-artifact', label: 'installed-80x24', severity: 'bug', detail: 'undefined in row' }],
    [],
    hostOptOut
  );
  const publicText = JSON.stringify(plan);
  assert.equal(publicText.includes('v22.1.0'), false, 'public issue text must not carry the Node version');
  assert.equal(publicText.includes('x64'), false, 'public issue text must not carry the arch');
});

test('Discover search never types the query when "/" is not confirmed as an active Discover filter', async () => {
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-smoke-276-slash-'));
  // "/" is accepted by the transport but the target never enters filter mode.
  const ignoredSlashMock = await startMockRemoteServer({
    onRequest: ({ res, method, params, mockState }) => {
      if (method === 'key' && params.key === '/') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, result: { sent: '/', activeTab: mockState.activeTab } }));
        return true;
      }
      return false;
    },
  });
  // "/" itself fails with an RPC error.
  const failedSlashMock = await startMockRemoteServer({
    onRequest: ({ res, method, params }) => {
      if (method === 'key' && params.key === '/') {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'key rejected' }));
        return true;
      }
      return false;
    },
  });
  const saved = process.env.HM_TEST_SLASH_TOKEN;
  try {
    for (const [name, mock] of [
      ['ignored', ignoredSlashMock],
      ['failed', failedSlashMock],
    ]) {
      process.env.HM_TEST_SLASH_TOKEN = mock.token;
      const res = await runSmokeSuite({
        mode: 'url',
        url: mock.baseUrl,
        tokenEnv: 'HM_TEST_SLASH_TOKEN',
        outDir: path.join(tmpBase, `out-${name}`),
        ...FAST_SMOKE_DELAYS,
      });
      assert.equal(
        mock.requestLog.some((r) => r.method === 'type'),
        false,
        `${name}: the query must never be typed as hotkeys`
      );
      const chk = res.bundle.checks.find((c) => c.name === 'discover-live-search');
      assert.equal(chk?.ok, false, `${name}: discover-live-search must fail`);
      assert.match(chk.detail, /query not typed/);
    }
  } finally {
    if (saved === undefined) delete process.env.HM_TEST_SLASH_TOKEN;
    else process.env.HM_TEST_SLASH_TOKEN = saved;
    await ignoredSlashMock.close();
    await failedSlashMock.close();
    rmTemp(tmpBase);
  }
});

test('abort cancels an in-flight remote HTTP request immediately', async () => {
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-smoke-276-inflight-'));
  const abortController = new AbortController();
  const timing = { hungSocketClosedAt: 0, abortedAt: 0 };
  const mock = await startMockRemoteServer({
    onRequest: ({ req, method }) => {
      if (method !== 'screen') return false;
      // Never answer: the request stays in flight until the client destroys the socket.
      req.socket.once('close', () => {
        timing.hungSocketClosedAt = Date.now();
      });
      setTimeout(() => {
        timing.abortedAt = Date.now();
        abortController.abort(new Error('Simulated in-flight cancel'));
      }, 50);
      return true;
    },
  });
  const saved = process.env.HM_TEST_INFLIGHT_TOKEN;
  try {
    process.env.HM_TEST_INFLIGHT_TOKEN = mock.token;
    await assert.rejects(
      () =>
        runSmokeSuite({
          mode: 'url',
          url: mock.baseUrl,
          tokenEnv: 'HM_TEST_INFLIGHT_TOKEN',
          outDir: path.join(tmpBase, 'out'),
          signal: abortController.signal,
          ...FAST_SMOKE_DELAYS,
        }),
      /Simulated in-flight cancel/i
    );
    await waitForCondition(() => timing.hungSocketClosedAt > 0, {
      intervalMs: 5,
      timeoutMs: 2000,
      throwOnTimeout: false,
    });
    assert.ok(timing.hungSocketClosedAt > 0, 'abort must destroy the in-flight HTTP request socket');
    assert.ok(
      timing.hungSocketClosedAt - timing.abortedAt < 2000,
      `in-flight request must be cancelled promptly, took ${timing.hungSocketClosedAt - timing.abortedAt}ms`
    );
  } finally {
    if (saved === undefined) delete process.env.HM_TEST_INFLIGHT_TOKEN;
    else process.env.HM_TEST_INFLIGHT_TOKEN = saved;
    await mock.close();
    rmTemp(tmpBase);
  }
});

test('WSL launcher records Linux PID and /proc start time inside wslCacheDir before exec node', () => {
  const wslCacheDir = '/tmp/hm-smoke-wsl-0123456789abcdef';
  const cmd = buildWslLauncherCommand({ wslCacheDir, wslBinPath: "/mnt/c/it's/bin/hm.js", cols: 100, rows: 30 });
  const mkdirIdx = cmd.indexOf('mkdir -p -m 700');
  const recordIdx = cmd.indexOf(`> '${wslCacheDir}/launcher.pid'`);
  const execIdx = cmd.indexOf('exec node');
  assert.ok(mkdirIdx >= 0 && recordIdx > mkdirIdx, 'PID record must be written after the cache dir exists');
  assert.ok(execIdx > recordIdx, 'PID record must be written BEFORE exec node');
  assert.match(cmd, /"\$\$"/, 'must record the launcher PID ($$ survives exec)');
  assert.match(cmd, /\/proc\/\$\$\/stat/, 'must record the /proc/$$/stat start time');
  assert.match(cmd, /--cols 100 --rows 30$/);
  assert.ok(cmd.includes(`'/mnt/c/it'\\''s/bin/hm.js'`), 'bin path must stay single-quote escaped');

  assert.deepEqual(parseWslLauncherPidRecord('4242 987654\n'), { pid: 4242, startTime: '987654' });
  for (const bad of ['', '4242', '4242 ', 'abc 1', '1 5', '0 5', '-4 5', '42 5; rm -rf /', '42 5\n43 6']) {
    assert.equal(parseWslLauncherPidRecord(bad), null, `must reject launcher record ${JSON.stringify(bad)}`);
  }
});

test(
  'WSL launcher PID record matches the process that exec replaces',
  { skip: process.platform !== 'linux' ? 'needs /proc' : false },
  async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-smoke-276-launcher-'));
    try {
      const cmd = buildWslLauncherCommand({ wslCacheDir: dir, wslBinPath: '/nonexistent/hm.js', cols: 80, rows: 24 })
        // Swap the real server for a short sleep that keeps the exec'd PID alive.
        .replace(/exec node .*$/, 'exec sleep 5');
      const child = spawn('bash', ['-c', cmd], { stdio: 'ignore' });
      try {
        const record = await waitForCondition(
          () => {
            try {
              return parseWslLauncherPidRecord(fs.readFileSync(path.join(dir, 'launcher.pid'), 'utf8'));
            } catch {
              return null;
            }
          },
          { intervalMs: 5, timeoutMs: 2000, throwOnTimeout: false }
        );
        assert.ok(record, 'launcher.pid must be written');
        assert.equal(record.pid, child.pid);
        const stat = fs.readFileSync(`/proc/${child.pid}/stat`, 'utf8');
        assert.equal(stat.replace(/^.*\) /s, '').split(' ')[19], record.startTime);
      } finally {
        child.kill('SIGKILL');
      }
    } finally {
      rmTemp(dir);
    }
  }
);

test('redactSmokeText redacts the entire macOS profile component including spaces', () => {
  assert.equal(redactSmokeText('/Users/Jane Smith/Library/Caches'), '/Users/<user>/Library/Caches');
  assert.equal(redactSmokeText('at /Users/Mary Ann Lee/src/x.js:1'), 'at /Users/<user>/src/x.js:1');
  assert.equal(redactSmokeText('see /Users/alice and /Users/bob/x'), 'see /Users/<user> and /Users/<user>/x');
  assert.equal(redactSmokeText('/Users/Shared/data /Users/<user>/repo'), '/Users/Shared/data /Users/<user>/repo');
  assert.equal(redactSmokeText('/Users/Jane Smith/Library').includes('Smith'), false);
});

test('hasUsableAnsiCapture requires a successful screen --ansi response with non-empty text', () => {
  assert.equal(hasUsableAnsiCapture({ ok: true, data: { text: '\x1b[38;2;1;2;3mX' } }), true);
  assert.equal(hasUsableAnsiCapture({ ok: false, data: { text: '\x1b[38;2;1;2;3mX' } }), false);
  assert.equal(hasUsableAnsiCapture({ ok: true, data: { text: '' } }), false);
  assert.equal(hasUsableAnsiCapture({ ok: true, data: {} }), false);
  assert.equal(hasUsableAnsiCapture({ ok: false, data: null }), false);
  assert.equal(hasUsableAnsiCapture(null), false);
});

test('theme-picker-revert fails when screen --ansi captures fail or return empty text', async () => {
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-smoke-276-ansi-'));
  const emptyAnsiMock = await startMockRemoteServer({
    onRequest: ({ res, method, params, mockState }) => {
      if (method === 'screen' && params.ansi) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, result: { cols: mockState.cols, rows: mockState.rows, text: '', ansi: true } }));
        return true;
      }
      return false;
    },
  });
  const failedAnsiMock = await startMockRemoteServer({
    onRequest: ({ res, method, params }) => {
      if (method === 'screen' && params.ansi) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'ansi capture failed' }));
        return true;
      }
      return false;
    },
  });
  const saved = process.env.HM_TEST_ANSI_TOKEN;
  try {
    for (const [name, mock] of [
      ['empty', emptyAnsiMock],
      ['failed', failedAnsiMock],
    ]) {
      process.env.HM_TEST_ANSI_TOKEN = mock.token;
      const res = await runSmokeSuite({
        mode: 'url',
        url: mock.baseUrl,
        tokenEnv: 'HM_TEST_ANSI_TOKEN',
        outDir: path.join(tmpBase, `out-${name}`),
      });
      const chk = res.bundle.checks.find((c) => c.name === 'theme-picker-revert');
      assert.equal(chk?.ok, false, `${name}: theme-picker-revert must fail without usable ANSI captures`);
      assert.match(chk.detail, /ansiCaptured=false/);
    }
  } finally {
    if (saved === undefined) delete process.env.HM_TEST_ANSI_TOKEN;
    else process.env.HM_TEST_ANSI_TOKEN = saved;
    await emptyAnsiMock.close();
    await failedAnsiMock.close();
    rmTemp(tmpBase);
  }
});

test('evaluateViewModeRoundtrip requires successful keys and valid non-empty visibleTabs on all three reads', () => {
  const st = (n) => ({ ok: true, data: { visibleTabs: Array.from({ length: n }, (_, i) => ({ id: `t${i}`, num: i + 1 })) } });
  const okKey = { ok: true };
  const good = evaluateViewModeRoundtrip({ keyResults: [okKey, okKey], states: [st(2), st(4), st(2)] });
  assert.equal(good.ok, true);
  assert.match(good.detail, /visibleTabs: 2 -> 4 -> 2/);

  const cases = {
    'first key failed': { keyResults: [{ ok: false }, okKey], states: [st(2), st(4), st(2)] },
    'second key failed': { keyResults: [okKey, { ok: false }], states: [st(2), st(4), st(2)] },
    'missing key result': { keyResults: [okKey], states: [st(2), st(4), st(2)] },
    'mid state RPC failed': { keyResults: [okKey, okKey], states: [st(2), { ok: false, data: null }, st(2)] },
    'before+after reads failed (old 0 -> 4 -> 0 false pass)': {
      keyResults: [okKey, okKey],
      states: [{ ok: false, data: null }, st(4), { ok: false, data: null }],
    },
    'visibleTabs omitted': { keyResults: [okKey, okKey], states: [st(2), { ok: true, data: {} }, st(2)] },
    'visibleTabs empty': { keyResults: [okKey, okKey], states: [st(2), st(0), st(2)] },
    'stale ok=false with data': {
      keyResults: [okKey, okKey],
      states: [st(2), { ...st(4), ok: false }, st(2)],
    },
    'toggle had no effect': { keyResults: [okKey, okKey], states: [st(2), st(2), st(2)] },
    'not restored': { keyResults: [okKey, okKey], states: [st(2), st(4), st(4)] },
  };
  for (const [name, input] of Object.entries(cases)) {
    assert.equal(evaluateViewModeRoundtrip(input).ok, false, `${name} must fail view-mode-roundtrip`);
  }
});

test('runNodeAsync timeout sends SIGTERM first so the child can run teardown, then escalates to SIGKILL', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-smoke-276-term-'));
  const marker = path.join(dir, 'teardown-ran');
  const graceful = path.join(dir, 'graceful.mjs');
  const stubborn = path.join(dir, 'stubborn.mjs');
  fs.writeFileSync(
    graceful,
    `import fs from 'node:fs';
process.on('SIGTERM', () => { fs.writeFileSync(${JSON.stringify(marker)}, 'ok'); process.exit(143); });
setInterval(() => {}, 1000);
`
  );
  fs.writeFileSync(stubborn, `process.on('SIGTERM', () => {});\nsetInterval(() => {}, 1000);\n`);
  try {
    await assert.rejects(
      () => runNodeAsync([graceful], { env: withoutV8Coverage(), timeoutMs: 600, killGraceMs: 20_000 }),
      (err) => {
        assert.match(err.message, /Timed out after 600ms/);
        if (process.platform !== 'win32') {
          assert.equal(err.status, 143, 'child must exit through its own SIGTERM teardown, not SIGKILL');
          assert.equal(err.signal, null);
        }
        return true;
      }
    );
    if (process.platform !== 'win32') {
      assert.equal(fs.existsSync(marker), true, 'SIGTERM must let the child run its teardown');
      await assert.rejects(
        () => runNodeAsync([stubborn], { env: withoutV8Coverage(), timeoutMs: 600, killGraceMs: 300 }),
        (err) => {
          assert.equal(err.signal, 'SIGKILL', 'a child that ignores SIGTERM must be SIGKILLed');
          return true;
        }
      );
    }
  } finally {
    rmTemp(dir);
  }
});

test('findAsciiModeViolation reports the full code point for surrogate pairs', () => {
  const hit = findAsciiModeViolation('ok \u{1F600} done');
  assert.equal(hit.char, '\u{1F600}');
  assert.equal(hit.codePointHex, '1F600');
  assert.equal(findAsciiModeViolation('caf\u00e9').codePointHex, 'E9');
  assert.equal(findAsciiModeViolation('plain ascii'), null);
});

// ---------------------------------------------------------------------------------------------
// Regression tests for the pre-commit review round on #276
// ---------------------------------------------------------------------------------------------

test(
  'executeBugFiling runs only the resolved gh executable and pins reads and writes to github.com',
  { skip: process.platform === 'win32' ? 'uses a POSIX shebang stub' : false },
  async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-smoke-276-gh-'));
    const argLog = path.join(dir, 'args.ndjson');
    const fakeGh = path.join(dir, 'trusted-gh');
    fs.writeFileSync(
      fakeGh,
      `#!${process.execPath}\nrequire('node:fs').appendFileSync(${JSON.stringify(argLog)}, JSON.stringify(process.argv.slice(2)) + '\\n');\nif (process.argv[2] === 'issue') console.log('https://github.com/o/r/issues/1');\n`,
      { mode: 0o755 }
    );
    const anomalies = [{ kind: 'js-artifact', label: 'installed-80x24', severity: 'bug', detail: 'undefined in row' }];
    const envInfo = buildSmokeEnvInfo(null, { hostSystemInfoOptedOut: true });
    try {
      const missing = await executeBugFiling(anomalies, envInfo, { repo: 'o/r', dryRun: true, resolveGhExe: () => null });
      assert.equal(missing.ok, false);
      assert.match(missing.error, /Trusted GitHub CLI \(gh\) executable not found/);
      assert.equal(fs.existsSync(argLog), false, 'no gh process may run without a trusted executable');

      const resolverOpts = [];
      const filed = await executeBugFiling(anomalies, envInfo, {
        repo: 'o/r',
        resolveGhExe: (opts) => {
          resolverOpts.push(opts);
          return fakeGh;
        },
      });
      assert.deepEqual(resolverOpts, [{ cwd: REPO_ROOT }], 'gh resolution must exclude the script checkout');
      assert.equal(filed.ok, true, JSON.stringify(filed.errors || filed.error || ''));
      const calls = fs
        .readFileSync(argLog, 'utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line));
      assert.ok(calls.length >= 2, 'expected one list call and at least one write call');
      const apiCall = calls.find((c) => c[0] === 'api');
      assert.deepEqual(apiCall.slice(0, 3), ['api', '--hostname', 'github.com']);
      for (const call of calls.filter((c) => c[0] === 'issue')) {
        assert.equal(call[call.indexOf('-R') + 1], 'github.com/o/r', 'issue writes must use a host-qualified repo');
      }
    } finally {
      rmTemp(dir);
    }
  }
);

test('resolveTrustedWslExe uses only the verified Windows system root, never %SystemRoot%', () => {
  const seen = [];
  const fsWith = (present, realRoot = 'C:\\Windows') => ({
    realpathSync: () => {
      if (realRoot === null) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      return realRoot;
    },
    statSync: (p) => {
      seen.push(p);
      if (!present.includes(p)) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      return { isFile: () => true };
    },
  });
  const sys32 = 'C:\\Windows\\System32\\wsl.exe';
  const sysnative = 'C:\\Windows\\Sysnative\\wsl.exe';
  const savedRoot = process.env.SystemRoot;
  try {
    // A caller-controlled SystemRoot pointing at a writable directory must be ignored.
    process.env.SystemRoot = 'C:\\Users\\Public\\evil';
    assert.equal(resolveTrustedWslExe({ platform: 'win32', fsOps: fsWith([sys32]) }), sys32);
    assert.equal(resolveTrustedWslExe({ platform: 'win32', fsOps: fsWith([sysnative]) }), sysnative);
    assert.throws(
      () => resolveTrustedWslExe({ platform: 'win32', fsOps: fsWith([]) }),
      /Trusted wsl\.exe not found in the Windows system directory/
    );
    assert.ok(seen.length > 0 && seen.every((p) => /^C:\\Windows\\(System32|Sysnative)\\wsl\.exe$/.test(p)));
    // Unverifiable roots are rejected outright
    for (const badRoot of [null, '\\\\evil\\share\\Windows', 'Windows', 'C:\\Windows\\..\\x']) {
      assert.throws(
        () => resolveTrustedWslExe({ platform: 'win32', fsOps: fsWith([sys32], badRoot) }),
        /system root could not be verified/
      );
    }
  } finally {
    if (savedRoot === undefined) delete process.env.SystemRoot;
    else process.env.SystemRoot = savedRoot;
  }
  assert.throws(() => resolveTrustedWslExe({ platform: 'linux' }), /needs Windows/);
});

test(
  'readHostReportingPolicy never blocks on a FIFO config.json and fails closed',
  { skip: process.platform === 'win32' ? 'POSIX FIFO' : false },
  () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-smoke-276-fifo-'));
    try {
      const made = spawnSync('mkfifo', [path.join(dir, 'config.json')]);
      assert.equal(made.status, 0, 'mkfifo must succeed');
      const started = Date.now();
      const policy = readHostReportingPolicy({ configDir: dir });
      assert.ok(Date.now() - started < 2000, 'a FIFO with no writer must not block');
      assert.deepEqual(policy, {
        hostBugReportEnabled: false,
        hostSystemInfoOptedOut: true,
        hostConfigState: 'unreadable',
      });
    } finally {
      rmTemp(dir);
    }
  }
);

test('readHostReportingPolicy derives the policy from one read and treats non-boolean flags as opt-out', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-smoke-276-onepolicy-'));
  try {
    fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ bugReportEnabled: 'yes', shareSystemInfo: 0 }));
    assert.deepEqual(readHostReportingPolicy({ configDir: dir }), {
      hostBugReportEnabled: false,
      hostSystemInfoOptedOut: true,
      hostConfigState: 'ok',
    });
    fs.writeFileSync(path.join(dir, 'config.json'), '{}');
    assert.deepEqual(readHostReportingPolicy({ configDir: dir }), {
      hostBugReportEnabled: true,
      hostSystemInfoOptedOut: false,
      hostConfigState: 'ok',
    });
  } finally {
    rmTemp(dir);
  }
});

test('--url target with a pre-existing modal or failed info receives zero keys, including teardown', async () => {
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-smoke-276-untouched-'));
  const welcomeMock = await startMockRemoteServer({
    onRequest: ({ mockState, requestLog }) => {
      if (requestLog.length === 1) mockState.activeModal = 'welcome';
      return false;
    },
  });
  const infoFailMock = await startMockRemoteServer({
    onRequest: ({ res, method }) => {
      if (method !== 'info') return false;
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'info unavailable' }));
      return true;
    },
  });
  const saved = process.env.HM_TEST_UNTOUCHED_TOKEN;
  try {
    process.env.HM_TEST_UNTOUCHED_TOKEN = welcomeMock.token;
    const res = await runSmokeSuite({
      mode: 'url',
      url: welcomeMock.baseUrl,
      tokenEnv: 'HM_TEST_UNTOUCHED_TOKEN',
      outDir: path.join(tmpBase, 'out-welcome'),
      ...FAST_SMOKE_DELAYS,
    });
    assert.equal(res.exitCode, 1);
    const chk = res.bundle.checks.find((c) => c.name.startsWith('target-safe-to-drive:'));
    assert.equal(chk?.ok, false);
    assert.match(chk.detail, /activeModal=welcome/);
    assert.deepEqual(
      welcomeMock.requestLog.filter((r) => ['key', 'type', 'action', 'quit'].includes(r.method)),
      [],
      'a pre-existing welcome modal must never be dismissed by the suite'
    );

    process.env.HM_TEST_UNTOUCHED_TOKEN = infoFailMock.token;
    await assert.rejects(
      () =>
        runSmokeSuite({
          mode: 'url',
          url: infoFailMock.baseUrl,
          tokenEnv: 'HM_TEST_UNTOUCHED_TOKEN',
          outDir: path.join(tmpBase, 'out-info'),
          ...FAST_SMOKE_DELAYS,
        }),
      /hm remote info failed/
    );
    assert.deepEqual(
      infoFailMock.requestLog.filter((r) => r.method !== 'info'),
      [],
      'teardown must not send restore keys when the suite never drove the target'
    );
  } finally {
    if (saved === undefined) delete process.env.HM_TEST_UNTOUCHED_TOKEN;
    else process.env.HM_TEST_UNTOUCHED_TOKEN = saved;
    await welcomeMock.close();
    await infoFailMock.close();
    rmTemp(tmpBase);
  }
});

test('a missing Installed tab fails navigation checks instead of passing as a skip', async () => {
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-smoke-276-noinstalled-'));
  const emptyTabsMock = await startMockRemoteServer({
    onRequest: ({ res, method, mockState }) => {
      if (method !== 'state') return false;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          ok: true,
          result: {
            activeTab: mockState.activeTab,
            activeModal: mockState.activeModal,
            loading: false,
            busy: false,
            filtering: false,
            filter: '',
            visibleTabs: [],
            visibleItems: [],
            listLength: 0,
            selectedItem: null,
          },
        })
      );
      return true;
    },
  });
  const saved = process.env.HM_TEST_NOINST_TOKEN;
  try {
    process.env.HM_TEST_NOINST_TOKEN = emptyTabsMock.token;
    const res = await runSmokeSuite({
      mode: 'url',
      url: emptyTabsMock.baseUrl,
      tokenEnv: 'HM_TEST_NOINST_TOKEN',
      outDir: path.join(tmpBase, 'out'),
      ...FAST_SMOKE_DELAYS,
    });
    assert.equal(res.exitCode, 1);
    const tabChk = res.bundle.checks.find((c) => c.name.startsWith('tab-installed:'));
    assert.equal(tabChk?.ok, false, 'empty visibleTabs must fail tab-installed');
    assert.match(tabChk.detail, /mandatory tab/);
    assert.equal(res.bundle.checks.find((c) => c.name === 'modal-action-menu')?.ok, false);
  } finally {
    if (saved === undefined) delete process.env.HM_TEST_NOINST_TOKEN;
    else process.env.HM_TEST_NOINST_TOKEN = saved;
    await emptyTabsMock.close();
    rmTemp(tmpBase);
  }
});

test('redactSmokeText redacts a quoted or exact bare macOS home directory with spaces', () => {
  assert.equal(redactSmokeText('home: "/Users/Jane Smith"'), 'home: "/Users/<user>"');
  assert.equal(redactSmokeText("cwd='/Users/Jane Smith'"), "cwd='/Users/<user>'");
  assert.equal(redactSmokeText('`/Users/Shared`'), '`/Users/Shared`');
  const opts = { homeDir: '/Users/Jane Smith' };
  assert.equal(redactSmokeText('home is /Users/Jane Smith', opts), 'home is /Users/<user>');
  assert.equal(redactSmokeText('HOME=/Users/Jane Smith\nnext', opts), 'HOME=/Users/<user>\nnext');
  assert.equal(redactSmokeText('/Users/Jane Smithson/x', opts).includes('Jane'), false);
});

// ---------------------------------------------------------------------------------------------
// Regression tests for the second pre-commit review round on #276
// ---------------------------------------------------------------------------------------------

test('readHostReportingPolicy applies the strict reader to the legacy config and uses defaults only when neither exists', () => {
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-smoke-276-legacy-'));
  const primaryDir = path.join(tmpBase, 'primary');
  const legacyPath = path.join(tmpBase, 'legacy', 'config.json');
  fs.mkdirSync(primaryDir);
  fs.mkdirSync(path.dirname(legacyPath));
  const read = () => readHostReportingPolicy({ configDir: primaryDir, legacyConfigPath: legacyPath });
  const closed = { hostBugReportEnabled: false, hostSystemInfoOptedOut: true, hostConfigState: 'unreadable' };
  try {
    assert.deepEqual(read(), { hostBugReportEnabled: true, hostSystemInfoOptedOut: false, hostConfigState: 'missing' });

    fs.writeFileSync(legacyPath, '{ not json');
    assert.deepEqual(read(), closed, 'a malformed legacy config must fail closed');

    fs.rmSync(legacyPath);
    fs.mkdirSync(legacyPath);
    assert.deepEqual(read(), closed, 'an unreadable legacy config must fail closed');
    fs.rmSync(legacyPath, { recursive: true });

    fs.writeFileSync(legacyPath, JSON.stringify({ bugReportEnabled: false, shareSystemInfo: false }));
    assert.deepEqual(read(), { hostBugReportEnabled: false, hostSystemInfoOptedOut: true, hostConfigState: 'ok' });

    // The primary config wins over the legacy one, as in the product loader
    fs.writeFileSync(path.join(primaryDir, 'config.json'), JSON.stringify({ bugReportEnabled: true }));
    assert.deepEqual(read(), { hostBugReportEnabled: true, hostSystemInfoOptedOut: false, hostConfigState: 'ok' });
  } finally {
    rmTemp(tmpBase);
  }
});

test('shouldRetryRemoteRpc never treats an RPC response code as a refused connection', () => {
  // A delivered request whose server answered with `code: "ECONNREFUSED"` (callHttpOnce copies it to err.code)
  const delivered = Object.assign(new Error('upstream ECONNREFUSED'), { statusCode: 502, code: 'ECONNREFUSED' });
  const bareCode = Object.assign(new Error('rpc failed'), { code: 'ECONNREFUSED' });
  for (const method of ['key', 'type', 'action', 'quit']) {
    assert.equal(shouldRetryRemoteRpc(method, delivered), false, `${method}: delivered response must not replay`);
    assert.equal(shouldRetryRemoteRpc(method, bareCode), false, `${method}: top-level code is not transport proof`);
  }
  const wrongSyscall = new Error('Could not reach x', {
    cause: Object.assign(new Error('refused'), { code: 'ECONNREFUSED', syscall: 'read' }),
  });
  assert.equal(shouldRetryRemoteRpc('key', wrongSyscall), false);
  const connectRefused = new Error('Could not reach x', {
    cause: Object.assign(new Error('refused'), { code: 'ECONNREFUSED', syscall: 'connect' }),
  });
  assert.equal(shouldRetryRemoteRpc('key', connectRefused), true);
});

test('liveStartupWouldWriteConfig flags only an existing config that would get a persisted environmentId', () => {
  const id = '12345678-1234-4123-8123-123456789abc';
  assert.equal(liveStartupWouldWriteConfig({ shareEnvironmentId: true }, true), true);
  assert.equal(liveStartupWouldWriteConfig({ environmentId: 'not-a-uuid' }, true), true);
  assert.equal(liveStartupWouldWriteConfig({ environmentId: id }, true), false);
  assert.equal(liveStartupWouldWriteConfig({ shareEnvironmentId: false }, true), false);
  assert.equal(liveStartupWouldWriteConfig({ shareEnvironmentId: true }, false), false, 'no file, nothing persisted');
});

test('--url session with a committed search filter receives zero keys', async () => {
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-smoke-276-filter-'));
  const mock = await startMockRemoteServer({
    onRequest: ({ mockState, requestLog }) => {
      if (requestLog.length === 1) {
        mockState.filter = 'my search';
        mockState.filtering = false;
      }
      return false;
    },
  });
  const saved = process.env.HM_TEST_FILTER_TOKEN;
  try {
    process.env.HM_TEST_FILTER_TOKEN = mock.token;
    const res = await runSmokeSuite({
      mode: 'url',
      url: mock.baseUrl,
      tokenEnv: 'HM_TEST_FILTER_TOKEN',
      outDir: path.join(tmpBase, 'out'),
      ...FAST_SMOKE_DELAYS,
    });
    const chk = res.bundle.checks.find((c) => c.name.startsWith('target-safe-to-drive:'));
    assert.equal(chk?.ok, false);
    assert.match(chk.detail, /filterSet=true/);
    assert.equal(chk.detail.includes('my search'), false, 'the user filter text must not be copied into the report');
    assert.deepEqual(mock.requestLog.filter((r) => ['key', 'type'].includes(r.method)), []);
    assert.equal(res.bundle.checks.some((c) => c.name === 'url-teardown-restore'), false);
  } finally {
    if (saved === undefined) delete process.env.HM_TEST_FILTER_TOKEN;
    else process.env.HM_TEST_FILTER_TOKEN = saved;
    await mock.close();
    rmTemp(tmpBase);
  }
});

test('url-teardown-restore passes after a clean restore and fails when a restore key is rejected', async () => {
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-smoke-276-teardown-'));
  const cleanMock = await startMockRemoteServer();
  // Reject the final `1` restore key: it is the only `1` sent directly after two consecutive Escapes.
  const stuckMock = await startMockRemoteServer({
    onRequest: ({ res, method, params, requestLog }) => {
      const prev = requestLog.slice(-3, -1).map((r) => (r.method === 'key' ? r.params?.key : r.method));
      if (method === 'key' && params.key === '1' && prev[0] === 'Escape' && prev[1] === 'Escape') {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'key rejected' }));
        return true;
      }
      return false;
    },
  });
  const saved = process.env.HM_TEST_TEARDOWN_TOKEN;
  try {
    process.env.HM_TEST_TEARDOWN_TOKEN = cleanMock.token;
    const cleanRes = await runSmokeSuite({
      mode: 'url',
      url: cleanMock.baseUrl,
      tokenEnv: 'HM_TEST_TEARDOWN_TOKEN',
      outDir: path.join(tmpBase, 'out-clean'),
      ...FAST_SMOKE_DELAYS,
    });
    const cleanChk = cleanRes.bundle.checks.find((c) => c.name === 'url-teardown-restore');
    assert.equal(cleanChk?.ok, true, cleanChk?.detail);

    process.env.HM_TEST_TEARDOWN_TOKEN = stuckMock.token;
    const stuckRes = await runSmokeSuite({
      mode: 'url',
      url: stuckMock.baseUrl,
      tokenEnv: 'HM_TEST_TEARDOWN_TOKEN',
      outDir: path.join(tmpBase, 'out-stuck'),
      ...FAST_SMOKE_DELAYS,
    });
    const stuckChk = stuckRes.bundle.checks.find((c) => c.name === 'url-teardown-restore');
    assert.equal(stuckChk?.ok, false, 'a rejected restore key must fail the suite');
    assert.match(stuckChk.detail, /failedKeys=1/);
    assert.equal(stuckRes.exitCode, 1);
  } finally {
    if (saved === undefined) delete process.env.HM_TEST_TEARDOWN_TOKEN;
    else process.env.HM_TEST_TEARDOWN_TOKEN = saved;
    await cleanMock.close();
    await stuckMock.close();
    rmTemp(tmpBase);
  }
});

test('redactSmokeText redacts whole remote profile names with spaces or apostrophes on every OS', () => {
  assert.equal(redactSmokeText('/home/Jane Smith/work/config'), '/home/<user>/work/config');
  assert.equal(redactSmokeText("/Users/O'Brien/Library"), '/Users/<user>/Library');
  assert.equal(redactSmokeText("C:\\Users\\O'Brien\\AppData"), 'C:\\Users\\<user>\\AppData');
  assert.equal(redactSmokeText("C:\\Users\\O'Brien"), 'C:\\Users\\<user>');
  assert.equal(redactSmokeText("/mnt/c/Users/D'Arcy Lee/Docs"), '/mnt/c/Users/<user>/Docs');
  assert.equal(redactSmokeText(`"/Users/O'Brien"`), '"/Users/<user>"');
  assert.equal(redactSmokeText("'/home/bob' and '/tmp/x'"), "'/home/<user>' and '/tmp/x'");
  assert.equal(redactSmokeText('/home/bob and /home/alice/x'), '/home/<user> and /home/<user>/x');
  assert.equal(redactSmokeText('/home/user/app /Users/Shared/d'), '/home/user/app /Users/Shared/d');
  for (const leaked of ['Smith', 'Brien', 'Arcy', 'Lee']) {
    assert.equal(
      redactSmokeText(`/home/Jane Smith/x /Users/O'Brien/y /mnt/c/Users/D'Arcy Lee/z`).includes(leaked),
      false,
      `${leaked} must not survive redaction`
    );
  }
});

test('#506: when state is unreadable with Help open, no further keys are probed and no gallery is saved', async () => {
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-smoke-506-help-'));
  let helpSent = false;
  const mock = await startMockRemoteServer({
    onRequest: ({ req, method, params }) => {
      if (method === 'key' && params.key === '?') helpSent = true;
      if (method === 'state' && helpSent) {
        req.socket.destroy();
        return true;
      }
      return false;
    },
  });
  const saved = process.env.HM_TEST_HELP_TOKEN;
  try {
    const outDir = path.join(tmpBase, 'out');
    fs.mkdirSync(outDir, { mode: 0o700 });
    fs.writeFileSync(path.join(outDir, 'index.html'), 'gallery from an earlier run');
    process.env.HM_TEST_HELP_TOKEN = mock.token;
    const res = await runSmokeSuite({
      mode: 'url',
      url: mock.baseUrl,
      tokenEnv: 'HM_TEST_HELP_TOKEN',
      outDir,
      visualReport: true,
      ...FAST_SMOKE_DELAYS,
    });
    assert.equal(res.bundle.checks.find((c) => c.name.startsWith('help-dismiss'))?.ok, false);
    assert.equal(res.bundle.checks.find((c) => c.name === 'visual-report')?.ok, false);
    assert.match(fs.readFileSync(path.join(outDir, 'index.html'), 'utf8'), /Gallery unavailable/);
    assert.equal(mock.requestLog.some((r) => r.method === 'key' && r.params?.key === 't'), false);
  } finally {
    if (saved === undefined) delete process.env.HM_TEST_HELP_TOKEN;
    else process.env.HM_TEST_HELP_TOKEN = saved;
    await mock.close();
    rmTemp(tmpBase);
  }
});

for (const [title, hooks] of [
  ['the state reply omits activeModal', { reply: { ok: true, result: {} } }],
  ['Escape is rejected and Help stays open', { dropEscape: true }],
]) {
  test(`#506: no further keys are probed when ${title}`, async () => {
    const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-smoke-506-stuck-'));
    let helpSent = false;
    const mock = await startMockRemoteServer({
      onRequest: ({ req, res, method, params }) => {
        if (method === 'key' && params.key === '?') helpSent = true;
        if (helpSent && hooks.reply && method === 'state') {
          res.end(JSON.stringify(hooks.reply));
          return true;
        }
        if (helpSent && hooks.dropEscape && method === 'key' && params.key === 'Escape') {
          req.socket.destroy();
          return true;
        }
        return false;
      },
    });
    const saved = process.env.HM_TEST_STUCK_TOKEN;
    try {
      process.env.HM_TEST_STUCK_TOKEN = mock.token;
      const res = await runSmokeSuite({
        mode: 'url',
        url: mock.baseUrl,
        tokenEnv: 'HM_TEST_STUCK_TOKEN',
        outDir: path.join(tmpBase, 'out'),
        ...FAST_SMOKE_DELAYS,
      });
      assert.equal(res.bundle.checks.find((c) => c.name.startsWith('help-dismiss'))?.ok, false);
      assert.equal(mock.requestLog.some((r) => r.method === 'key' && r.params?.key === 't'), false);
      // #531: no restore keys at a modal that was never confirmed closed. Only the one dismiss
      // attempt (when state could be read) may follow `?`.
      const keys = mock.requestLog.filter((r) => r.method === 'key').map((r) => r.params.key);
      assert.deepEqual(keys.slice(keys.indexOf('?') + 1), hooks.dropEscape ? ['Escape'] : []);
      const restore = res.bundle.checks.find((c) => c.name === 'url-teardown-restore');
      assert.equal(restore?.ok, false);
      assert.match(restore.detail, /no restore keys sent/);
    } finally {
      if (saved === undefined) delete process.env.HM_TEST_STUCK_TOKEN;
      else process.env.HM_TEST_STUCK_TOKEN = saved;
      await mock.close();
      rmTemp(tmpBase);
    }
  });
}

test('#506: a target that never becomes idle replaces an earlier gallery', async () => {
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-smoke-506-busy-'));
  const mock = await startMockRemoteServer({ alwaysBusy: true });
  const saved = process.env.HM_TEST_IDLE_TOKEN;
  try {
    const outDir = path.join(tmpBase, 'out');
    fs.mkdirSync(outDir, { mode: 0o700 });
    fs.writeFileSync(path.join(outDir, 'index.html'), 'gallery from an earlier run');
    process.env.HM_TEST_IDLE_TOKEN = mock.token;
    const res = await runSmokeSuite({
      mode: 'url',
      url: mock.baseUrl,
      tokenEnv: 'HM_TEST_IDLE_TOKEN',
      outDir,
      visualReport: true,
      maxIdlePolls: 1,
      ...FAST_SMOKE_DELAYS,
    });
    assert.match(res.bundle.checks.find((c) => c.name === 'visual-report')?.detail || '', /could not confirm idle state/);
    assert.match(fs.readFileSync(path.join(outDir, 'index.html'), 'utf8'), /Gallery unavailable/);
  } finally {
    if (saved === undefined) delete process.env.HM_TEST_IDLE_TOKEN;
    else process.env.HM_TEST_IDLE_TOKEN = saved;
    await mock.close();
    rmTemp(tmpBase);
  }
});

test('#506: the gallery never captures a modal already open on a shared target', async () => {
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-smoke-506-open-'));
  const mock = await startMockRemoteServer({
    onRequest: ({ mockState }) => {
      mockState.activeModal = 'about';
      return false;
    },
  });
  const saved = process.env.HM_TEST_OPEN_TOKEN;
  try {
    process.env.HM_TEST_OPEN_TOKEN = mock.token;
    const outDir = path.join(tmpBase, 'out');
    const res = await runSmokeSuite({
      mode: 'url',
      url: mock.baseUrl,
      tokenEnv: 'HM_TEST_OPEN_TOKEN',
      outDir,
      visualReport: true,
      ...FAST_SMOKE_DELAYS,
    });
    assert.equal(res.bundle.checks.find((c) => c.name === 'visual-report')?.ok, false);
    assert.deepEqual(fs.readdirSync(path.join(outDir, 'frames')).filter((f) => f.startsWith('visual-')), []);
  } finally {
    if (saved === undefined) delete process.env.HM_TEST_OPEN_TOKEN;
    else process.env.HM_TEST_OPEN_TOKEN = saved;
    await mock.close();
    rmTemp(tmpBase);
  }
});

test('#506: the gallery skips a screen reply that does not confirm no modal is open', async () => {
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-smoke-506-nomodal-'));
  const mock = await startMockRemoteServer({
    alwaysBusy: false,
    onRequest: ({ res, method, params }) => {
      if (method !== 'screen' || !params?.ansi) return false;
      res.end(JSON.stringify({ ok: true, result: { text: 'About harness-mgr', cols: 80, rows: 20 } }));
      return true;
    },
  });
  const saved = process.env.HM_TEST_NOMODAL_TOKEN;
  try {
    process.env.HM_TEST_NOMODAL_TOKEN = mock.token;
    const outDir = path.join(tmpBase, 'out');
    const res = await runSmokeSuite({
      mode: 'url',
      url: mock.baseUrl,
      tokenEnv: 'HM_TEST_NOMODAL_TOKEN',
      outDir,
      visualReport: true,
      ...FAST_SMOKE_DELAYS,
    });
    assert.equal(res.bundle.checks.find((c) => c.name === 'visual-report')?.ok, false);
    assert.deepEqual(fs.readdirSync(path.join(outDir, 'frames')).filter((f) => f.startsWith('visual-')), []);
  } finally {
    if (saved === undefined) delete process.env.HM_TEST_NOMODAL_TOKEN;
    else process.env.HM_TEST_NOMODAL_TOKEN = saved;
    await mock.close();
    rmTemp(tmpBase);
  }
});

test('#531: a reused --out drops only the files an earlier run recorded', async () => {
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-smoke-531-reuse-'));
  const mock = await startMockRemoteServer();
  const saved = process.env.HM_TEST_REUSE_TOKEN;
  try {
    process.env.HM_TEST_REUSE_TOKEN = ['hm', 'smoke', 'url', 'mock', '0'.repeat(16)].join('-');
    const outDir = path.join(tmpBase, 'out');
    const run = (visualReport) =>
      runSmokeSuite({ mode: 'url', url: mock.baseUrl, tokenEnv: 'HM_TEST_REUSE_TOKEN', outDir, visualReport, ...FAST_SMOKE_DELAYS });
    const visuals = () => fs.readdirSync(path.join(outDir, 'frames')).filter((f) => f.startsWith('visual-')).sort();

    await run(true);
    const recorded = visuals();
    assert.ok(recorded.length > 0);
    assert.ok(fs.existsSync(path.join(outDir, 'index.html')));
    // Files the suite never wrote, including ones named like its own.
    const foreign = ['visual-mine-1x1.svg', 'modal-about-1x1.txt', 'notes.txt'];
    for (const f of foreign) fs.writeFileSync(path.join(outDir, 'frames', f), 'keep');

    await run(false);
    assert.deepEqual(visuals(), ['visual-mine-1x1.svg']);
    assert.equal(fs.existsSync(path.join(outDir, 'index.html')), false);
    for (const f of foreign) assert.equal(fs.readFileSync(path.join(outDir, 'frames', f), 'utf8'), 'keep');
    const manifest = JSON.parse(fs.readFileSync(path.join(outDir, SMOKE_MANIFEST), 'utf8'));
    assert.ok(manifest.files.includes('capture-bundle.json'));
    assert.ok(manifest.files.every((f) => fs.existsSync(path.join(outDir, f))));
    assert.equal(manifest.files.some((f) => foreign.includes(path.basename(f))), false);
    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(path.join(outDir, SMOKE_MANIFEST)).mode & 0o777, 0o600);
    }
  } finally {
    if (saved === undefined) delete process.env.HM_TEST_REUSE_TOKEN;
    else process.env.HM_TEST_REUSE_TOKEN = saved;
    await mock.close();
    rmTemp(tmpBase);
  }
});

test('#531: manifest cleanup never leaves the output directory or follows links', () => {
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-smoke-531-manifest-'));
  try {
    const outDir = path.join(tmpBase, 'out');
    fs.mkdirSync(path.join(outDir, 'frames', 'sub'), { recursive: true });
    const keep = ['victim.txt', 'out/user.txt', 'out/frames/sub/deep.txt'].map((f) => path.join(tmpBase, f));
    for (const f of keep) fs.writeFileSync(f, 'keep');
    fs.writeFileSync(path.join(outDir, 'frames', 'own.txt'), 'x');
    const files = ['../victim.txt', 'frames/../../victim.txt', keep[0], 'user.txt', 'frames/sub/deep.txt', 'frames/..', 'frames/sub', 7, 'frames/gone.txt', 'frames/own.txt'];
    if (process.platform !== 'win32') {
      fs.symlinkSync(keep[0], path.join(outDir, 'frames', 'link.txt'));
      files.push('frames/link.txt');
    }
    fs.writeFileSync(path.join(outDir, SMOKE_MANIFEST), JSON.stringify({ schemaVersion: 1, files }));
    removeRecordedOutputs(outDir);
    assert.equal(fs.existsSync(path.join(outDir, 'frames', 'own.txt')), false);
    for (const f of keep) assert.equal(fs.readFileSync(f, 'utf8'), 'keep');
    if (process.platform !== 'win32') assert.ok(fs.lstatSync(path.join(outDir, 'frames', 'link.txt')).isSymbolicLink());

    // A missing or unreadable manifest deletes nothing.
    for (const body of [null, '{broken', 'null', '{"files":"index.html"}']) {
      fs.writeFileSync(path.join(outDir, 'index.html'), 'keep');
      if (body === null) fs.rmSync(path.join(outDir, SMOKE_MANIFEST), { force: true });
      else fs.writeFileSync(path.join(outDir, SMOKE_MANIFEST), body);
      removeRecordedOutputs(outDir);
      assert.ok(fs.existsSync(path.join(outDir, 'index.html')), String(body));
    }

    // Neither does a manifest that is a directory or a symlink.
    const manifestPath = path.join(outDir, SMOKE_MANIFEST);
    fs.rmSync(manifestPath, { force: true });
    fs.mkdirSync(manifestPath);
    removeRecordedOutputs(outDir);
    assert.ok(fs.existsSync(path.join(outDir, 'index.html')), 'directory manifest');
    if (process.platform !== 'win32') {
      fs.rmdirSync(manifestPath);
      const target = path.join(tmpBase, 'linked-manifest.json');
      fs.writeFileSync(target, JSON.stringify({ files: ['index.html'] }));
      fs.symlinkSync(target, manifestPath);
      removeRecordedOutputs(outDir);
      assert.ok(fs.existsSync(path.join(outDir, 'index.html')), 'symlinked manifest');
    }
  } finally {
    rmTemp(tmpBase);
  }
});

for (const [name, opener] of [['Theme picker', 't'], ['Command Palette', ':'], ['Bug Report', '!']]) {
  test(`#531: a ${name} that will not close gets no further keys on --url`, async () => {
    const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-smoke-531-stuck-'));
    let opened = false;
    const mock = await startMockRemoteServer({
      onRequest: ({ req, method, params }) => {
        if (method === 'key' && params.key === opener) opened = true;
        if (opened && method === 'key' && params.key === 'Escape') {
          req.socket.destroy();
          return true;
        }
        return false;
      },
    });
    const saved = process.env.HM_TEST_MODAL_TOKEN;
    try {
      process.env.HM_TEST_MODAL_TOKEN = ['hm', 'smoke', 'url', 'mock', '0'.repeat(16)].join('-');
      const res = await runSmokeSuite({
        mode: 'url',
        url: mock.baseUrl,
        tokenEnv: 'HM_TEST_MODAL_TOKEN',
        outDir: path.join(tmpBase, 'out'),
        ...FAST_SMOKE_DELAYS,
      });
      const keys = mock.requestLog.filter((r) => r.method === 'key').map((r) => r.params.key);
      assert.deepEqual(keys.slice(keys.indexOf(opener) + 1).filter((k) => k !== 'Down' && k !== 'Up'), ['Escape']);
      // One defect, not one per later probe that could not run.
      const later = ['modal-preferences', 'modal-palette', 'modal-bug-report', 'modal-action-menu'];
      assert.deepEqual(res.bundle.checks.filter((c) => later.includes(c.name) && !c.ok), []);
      const restore = res.bundle.checks.find((c) => c.name === 'url-teardown-restore');
      assert.equal(restore?.ok, false);
      assert.match(restore.detail, /no restore keys sent/);
    } finally {
      if (saved === undefined) delete process.env.HM_TEST_MODAL_TOKEN;
      else process.env.HM_TEST_MODAL_TOKEN = saved;
      await mock.close();
      rmTemp(tmpBase);
    }
  });
}

for (const [name, opener, modal] of [['Theme picker', 't', 'theme'], ['Command Palette', ':', 'palette']]) {
  test(`#531: a ${name} opened behind a failed screen read is still closed on --url`, async () => {
    const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-smoke-531-unread-'));
    let blind = false;
    const mock = await startMockRemoteServer({
      onRequest: ({ req, method, params }) => {
        if (method === 'key' && params.key === opener) blind = true;
        if (method === 'key' && params.key === 'Escape') blind = false;
        if (blind && method === 'screen') {
          req.socket.destroy();
          return true;
        }
        return false;
      },
    });
    const saved = process.env.HM_TEST_UNREAD_TOKEN;
    try {
      process.env.HM_TEST_UNREAD_TOKEN = ['hm', 'smoke', 'url', 'mock', '0'.repeat(16)].join('-');
      const res = await runSmokeSuite({
        mode: 'url',
        url: mock.baseUrl,
        tokenEnv: 'HM_TEST_UNREAD_TOKEN',
        outDir: path.join(tmpBase, 'out'),
        ...FAST_SMOKE_DELAYS,
      });
      const keys = mock.requestLog.filter((r) => r.method === 'key').map((r) => r.params.key);
      assert.equal(keys[keys.indexOf(opener) + 1], 'Escape', `${modal} must be dismissed`);
      assert.equal(res.bundle.checks.find((c) => c.name === 'url-teardown-restore')?.ok, true);
    } finally {
      if (saved === undefined) delete process.env.HM_TEST_UNREAD_TOKEN;
      else process.env.HM_TEST_UNREAD_TOKEN = saved;
      await mock.close();
      rmTemp(tmpBase);
    }
  });
}
