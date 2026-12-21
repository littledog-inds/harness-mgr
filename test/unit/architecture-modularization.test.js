import test, { describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { isolateCoordProfile } from '../helpers/coord-ancestors.js';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { resolveLiveProbeCommand } from '../../scripts/e2e-upgrade-smoke.mjs';
import { captureSubprocess, captureSubprocessSync, normalizeExitOutcome, terminateChildProcess } from '../../src/subprocess.js';
import { execCapture, classifyScriptRuntimeArch, buildArchNote, buildFixArchAction } from '../../src/scanner.js';
import { execCaptureAbortable } from '../../src/desktop.js';
import { runSelfUpdate, checkSelfUpdate } from '../../src/self-update.js';
import {
  redactSecretsText,
  redactSensitiveOutput,
  redactPemBlocks,
  redactJsonSecretValues,
  redactStandaloneJwts,
} from '../../src/redaction.js';
import { redactSecretsText as diffRedactSecretsText } from '../../src/diff.js';
import {
  redactSensitiveOutput as troubleshootRedactSensitiveOutput,
  buildSafeHandoffEnv,
  listTroubleshootingAgents,
} from '../../src/tui/troubleshoot.js';
import * as shared__2 from '../../src/ecosystem/shared.js';
import {
  redactSecretsText as ecoSharedRedactSecretsText,
  redactSensitiveOutput as ecoSharedRedactSensitiveOutput,
  redactHookDisplayText,
  lstatSafe as ecoLstatSafe,
  statSafe as ecoStatSafe,
  realpathSafe as ecoRealpathSafe,
  getWinPathExts as ecoGetWinPathExts,
  isExecutableFile as ecoIsExecutableFile,
} from '../../src/ecosystem/shared.js';
import * as fsSafe from '../../src/fs-safe.js';
import {
  writeFileAtomic,
  isPathInsideDir,
  lstatSafe,
  statSafe,
  realpathSafe,
  getWinPathExts,
  isExecutableFile,
} from '../../src/fs-safe.js';
import { saveWslDistroCache, loadWslCache } from '../../src/wsl.js';
import * as mcp from '../../src/ecosystem/mcp.js';
import { groupMcpServers, normalizeTransport, isRemoteTransport } from '../../src/ecosystem/mcp.js';
import * as doctor from '../../src/doctor.js';
import { checkEcosystemHealth } from '../../src/doctor.js';
import * as tuiEcosystem from '../../src/tui/ecosystem.js';
import {
  getEcosystemItems,
  formatSkillVersionTag as ecoFormatSkillVersionTag,
  resolveSkillDuplicateStatus as ecoResolveSkillDuplicateStatus,
} from '../../src/tui/ecosystem.js';
import { removeDirFromEnvPath, runDedupeRemovalPlan, planBackupCleanup, cleanLeftoverArtifacts } from '../../src/updater.js';
import * as shared from '../../src/cli/shared.js';
import { sanitizeCliErrorText } from '../../src/cli/shared.js';
import { rmTemp } from '../helpers/rm-temp.js';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import * as ansi from '../../src/ansi.js';
import { stripAnsi } from '../../src/ansi.js';
import * as text from '../../src/text.js';
import * as statusCli from '../../src/cli/status.js';
import * as doctorCli from '../../src/cli/doctor.js';
import * as packagesCli from '../../src/cli/packages.js';
import * as configCli from '../../src/cli/config.js';
import * as ecosystemCli from '../../src/cli/ecosystem.js';
import * as completionCli from '../../src/cli/completion.js';
import * as ecosystem from '../../src/ecosystem.js';
import { getLspExtraBinDirs, buildTrustedLspBinDirsSet, scanLsps, probeLspVersionsAsync } from '../../src/ecosystem.js';
import * as rules from '../../src/ecosystem/rules.js';
import * as hooks from '../../src/ecosystem/hooks.js';
import * as skills from '../../src/ecosystem/skills.js';
import * as lsps from '../../src/ecosystem/lsps.js';
import * as preview from '../../src/ecosystem/preview.js';
import * as statuslineScan from '../../src/statusline/scan.js';
import * as tui from '../../src/tui.js';
import {
  formatSkillVersionTag as tuiFormatSkillVersionTag,
  resolveSkillDuplicateStatus as tuiResolveSkillDuplicateStatus,
  getInstalledUnifiedList,
} from '../../src/tui.js';
import * as tuiInput from '../../src/tui/input.js';
import * as tuiState from '../../src/tui/state.js';
import * as tuiLists from '../../src/tui/lists.js';
import * as tuiRender from '../../src/tui/render.js';
import * as tuiRenderPanels from '../../src/tui/render-panels.js';
import {
  resolveUtilityProbeInvocation,
  buildUtilityScanContext,
  scanInstalledUtilities,
  scanInstalledUtilitiesAsync,
} from '../../src/utilities.js';
import { getReadNonBlockFlags } from '../../src/arch.js';
import { IS_WIN, normalizeFsPath } from '../../src/platform.js';
import { expandTsconfigPattern, typecheckedFiles } from '../helpers/typecheck-coverage.js';
import { createTuiActions } from '../../src/tui/actions.js';
import { createKeypressHandler, doctorItemAllowsAddPath } from '../../src/tui/keypress.js';
import { handleFilterInputKeypress, handleLifecycleKeypress } from '../../src/tui/keypress/global.js';
import { handleHelpModalKeypress } from '../../src/tui/keypress/simple-modals.js';
import { doctorItemAllowsAddPath as doctorTabAllowsAddPath } from '../../src/tui/keypress/doctor-tab.js';
import * as facade from '../../src/doctor-fixers.js';
import * as fixersIndex from '../../src/doctor/fixers/index.js';
import { planHmShadowedFix } from '../../src/doctor/fixers/hm-shadowed.js';
import { EMPTY_CATCH_AUDITED_FILES } from '../../scripts/lib/empty-catch.mjs';
import { measureSource } from '../../scripts/lib/size-ratchet.mjs';
import * as liveProbes from '../../src/live-probes.js';
import * as probesIndex from '../../src/probes/index.js';
import { parseCodexUntrustedProjects, parseTomlMcpServersFull, parseYamlMcpServersFull } from '../../src/probes/mcp-parsers.js';
import { resolveSafeCliBin, resolveSafeGitBin } from '../../scripts/adversarial-review.mjs';
import {
  createSettingsModalState,
  buildSettingsModal,
  handleSettingsModalKey,
  getMainBodyLayout,
  getPickerVisibleHeight,
} from '../../src/tui/settings.js';
import {
  getLogModalLayout,
  getLogModalViewportHeight,
  scrollLogModal,
  renderLogModal,
  renderDiffModal,
} from '../../src/tui/modals.js';

describe('core-consolidation-268', () => {
function makeFakeChild({ code = 0, signal = null, stdout = '', stderr = '', delayMs = 5 } = {}) {
  const child = new EventEmitter();
  child.pid = 424242;
  child.exitCode = null;
  child.signalCode = null;
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.stdout.destroy = () => {};
  child.stderr.destroy = () => {};
  child.kill = () => true;
  setTimeout(() => {
    if (stdout) child.stdout.emit('data', Buffer.from(stdout));
    if (stderr) child.stderr.emit('data', Buffer.from(stderr));
    child.exitCode = code;
    child.signalCode = signal;
    child.emit('close', code, signal);
  }, delayMs);
  return child;
}

// ============================================================================
// 1. Subprocess capture & signal-aware exit handling
// ============================================================================

test('#268: normalizeExitOutcome never maps signal termination or null exit code to 0', () => {
  const sigKill = normalizeExitOutcome(null, 'SIGKILL');
  assert.equal(sigKill.ok, false);
  assert.equal(sigKill.signal, 'SIGKILL');
  assert.notEqual(sigKill.code, 0);
  assert.ok(sigKill.code > 0);

  const sigTerm = normalizeExitOutcome(null, 'SIGTERM');
  assert.equal(sigTerm.ok, false);
  assert.equal(sigTerm.signal, 'SIGTERM');
  assert.notEqual(sigTerm.code, 0);

  const zeroWithSig = normalizeExitOutcome(0, 'SIGTERM');
  assert.equal(zeroWithSig.ok, false);
  assert.equal(zeroWithSig.signal, 'SIGTERM');
  assert.notEqual(zeroWithSig.code, 0);

  const nullNoSig = normalizeExitOutcome(null, null);
  assert.equal(nullNoSig.ok, false);
  assert.equal(nullNoSig.code, 1);
  assert.equal(nullNoSig.signal, null);

  const okZero = normalizeExitOutcome(0, null);
  assert.deepEqual(okZero, { ok: true, code: 0, signal: null });

  const nonZero = normalizeExitOutcome(2, null);
  assert.deepEqual(nonZero, { ok: false, code: 2, signal: null });
});

test('#268: captureSubprocess / execCapture / execCaptureAbortable return non-zero + signal metadata when killed by signal', async () => {
  const fakeSpawnKill = () => makeFakeChild({ code: null, signal: 'SIGKILL', stdout: '' });
  const fakeSpawnNull = () => makeFakeChild({ code: null, signal: null, stdout: '' });

  for (const fn of [captureSubprocess, execCapture, execCaptureAbortable]) {
    const resKill = await fn('git', ['status', '--porcelain'], { spawn: fakeSpawnKill });
    assert.equal(resKill.ok, false);
    assert.equal(resKill.signal, 'SIGKILL');
    assert.notEqual(resKill.code, 0);
    assert.match(String(resKill.error || ''), /SIGKILL/);

    const resNull = await fn('git', ['status', '--porcelain'], { spawn: fakeSpawnNull });
    assert.equal(resNull.ok, false);
    assert.equal(resNull.signal, null);
    assert.equal(resNull.code, 1);
  }
});

test('#268: captureSubprocess enforces shell:false, bounded output, AbortSignal, and timeout', async () => {
  let seenOpts = null;
  const res = await captureSubprocess(
    'demo',
    ['--flag'],
    {
      maxStdoutBytes: 8,
      maxStderrBytes: 5,
      spawn: (_cmd, _args, opts) => {
        seenOpts = opts;
        return makeFakeChild({ code: 0, stdout: '0123456789ABCDEF', stderr: 'abcdefghij' });
      },
    }
  );
  assert.equal(seenOpts.shell, false);
  assert.equal(seenOpts.windowsHide, true);
  assert.equal(res.ok, true);
  assert.equal(res.code, 0);
  assert.equal(res.stdout, '01234567');
  assert.equal(res.stderr, 'abcde');

  const ac = new AbortController();
  ac.abort();
  const aborted = await captureSubprocess('demo', [], { signal: ac.signal });
  assert.equal(aborted.ok, false);
  assert.equal(aborted.aborted, true);
  assert.equal(aborted.code, -1);

  const realExit = await captureSubprocess(process.execPath, ['-e', 'process.stdout.write("hello")'], {
    timeoutMs: 5000,
  });
  assert.equal(realExit.ok, true);
  assert.equal(realExit.code, 0);
  assert.equal(realExit.signal, null);
  assert.equal(realExit.stdout, 'hello');
});

test('#268: captureSubprocessSync returns non-zero + signal on signal termination', () => {
  const res = captureSubprocessSync('git', ['status'], {
    spawnSync: () => ({ status: null, signal: 'SIGTERM', stdout: '', stderr: '', error: null }),
  });
  assert.equal(res.ok, false);
  assert.equal(res.signal, 'SIGTERM');
  assert.notEqual(res.code, 0);
});

test('#268: runSelfUpdate refuses git self-update when git status preflight is signal-killed', async () => {
  const tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-268-self-update-'));
  try {
    fs.mkdirSync(path.join(tmpRepo, '.git'));
    fs.writeFileSync(
      path.join(tmpRepo, 'package.json'),
      JSON.stringify({ name: 'harness-mgr', version: '2.8.1' }),
      'utf8'
    );

    let runCmdCalled = false;
    const lines = [];
    const res = await runSelfUpdate((line) => lines.push(line), {
      installDir: tmpRepo,
      execCapture: async (cmd, args) => {
        if (cmd === 'git' && args[0] === 'rev-parse') {
          return { ok: true, code: 0, signal: null, stdout: `${tmpRepo}\n`, stderr: '' };
        }
        if (cmd === 'git' && args[0] === 'status') {
          // Simulate signal-killed child through real captureSubprocess with fake spawn
          return captureSubprocess(cmd, args, {
            spawn: () => makeFakeChild({ code: null, signal: 'SIGKILL', stdout: '' }),
          });
        }
        return { ok: false, code: 1, signal: null, stdout: '', stderr: 'unexpected' };
      },
      runCommand: async () => {
        runCmdCalled = true;
        return { ok: true, code: 0 };
      },
    });

    assert.equal(res.ok, false);
    assert.equal(res.mode, 'git');
    assert.equal(runCmdCalled, false, 'git fetch/pull must never run when git status was signal-killed');
    assert.ok(lines.some((l) => /Git check failed/i.test(l) && /SIGKILL/.test(l)));
  } finally {
    rmTemp(tmpRepo);
  }
});

// ============================================================================
// 2. Consolidated single-pass secret redaction
// ============================================================================

test('#268: single-pass src/redaction.js redacts API keys, JWTs, PEM blocks, bearer tokens, URL creds/query, and JSON secrets', () => {
  const apiKey = ['sk-ant-', 'demoKey1234567890abcd'].join('');
  const ghPat = ['ghp_', 'DemoToken1234567890abcdef'].join('');
  const jwt = [
    'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9',
    'eyJzdWIiOiJ1c2VyXzEyMyJ9',
    'SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c',
  ].join('.');
  const pemBegin = ['-----BEGIN ', 'RSA PRIVATE KEY-----'].join('');
  const pemEnd = ['-----END ', 'RSA PRIVATE KEY-----'].join('');
  const bearer = ['Bear', 'er ', 'demoBearerSecretToken999'].join('');
  const credUrl = `https://alice:${['Super', 'SecretPass'].join('')}@api.example.com/v1?token=demoQueryTok99&v=2#fragSecret123`;
  const jsonBlob = JSON.stringify({
    apiKey: 'demoJsonApiVal111',
    tokens: ['demoArrTok1', 'demoArrTok2'],
    auth: { pass: 'demoNestedPass222' },
    hasAuth: false,
    ok: true,
  });

  const payload = [
    `key=${apiKey}`,
    `gh=${ghPat}`,
    `standalone ${jwt} suffix`,
    `Authorization: ${bearer}`,
    `url ${credUrl}`,
    pemBegin,
    'MIIE_FAKE_PRIVATE_KEY_BODY_LINE',
    pemEnd,
    `json ${jsonBlob}`,
  ].join('\n');

  const outSensitive = redactSensitiveOutput(payload);
  const outSecrets = redactSecretsText(payload);

  for (const out of [outSensitive, outSecrets]) {
    assert.equal(out.includes('demoKey1234567890abcd'), false, 'Anthropic key must be redacted');
    assert.equal(out.includes('DemoToken1234567890abcdef'), false, 'GitHub PAT must be redacted');
    assert.equal(out.includes('SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c'), false, 'Standalone JWT must be redacted in single pass');
    assert.equal(out.includes('demoBearerSecretToken999'), false, 'Bearer token must be redacted');
    assert.equal(out.includes('SuperSecretPass'), false, 'URL password must be redacted');
    assert.equal(out.includes('demoQueryTok99'), false, 'URL secret query param must be redacted');
    assert.equal(out.includes('fragSecret123'), false, 'URL fragment must be redacted');
    assert.equal(out.includes('MIIE_FAKE_PRIVATE_KEY_BODY_LINE'), false, 'PEM body must be redacted');
    assert.equal(out.includes('demoJsonApiVal111'), false, 'JSON apiKey must be redacted');
    assert.equal(out.includes('demoArrTok1'), false, 'JSON secret array must be redacted');
    assert.equal(out.includes('demoNestedPass222'), false, 'JSON secret object must be redacted');
    assert.ok(out.includes('[REDACTED PRIVATE KEY]'));
    assert.ok(out.includes('v=2'), 'Safe diagnostic query parameter must be preserved');
    assert.ok(out.includes('"ok":true'), 'Non-secret JSON sibling must be preserved');
    assert.ok(out.includes('"hasAuth":false'), 'Benign hasAuth boolean must not be clobbered');
  }

  // Re-exports remain backward-compatible and point to the canonical single-pass module
  assert.equal(diffRedactSecretsText, redactSecretsText);
  assert.equal(troubleshootRedactSensitiveOutput, redactSensitiveOutput);
  assert.equal(ecoSharedRedactSecretsText, redactSecretsText);
  assert.equal(ecoSharedRedactSensitiveOutput, redactSensitiveOutput);
  assert.equal(redactHookDisplayText(`hook ${jwt}`).includes('SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c'), false);

  // Building blocks exported cleanly
  assert.equal(redactPemBlocks(`${pemBegin}\nBODY\n${pemEnd}`), '[REDACTED PRIVATE KEY]');
  assert.equal(redactJsonSecretValues('{"secret":"abc","ok":true}'), '{"secret":"[REDACTED]","ok":true}');
  assert.equal(redactStandaloneJwts(jwt), '[REDACTED]');
});

// ============================================================================
// 3. Unified atomic file writes & FS safety helpers
// ============================================================================

test('#268: writeFileAtomic writes atomically with 0600 mode, cleans temp files on failure, and retries Windows EPERM', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-268-fs-safe-'));
  try {
    const dest = path.join(tmpDir, 'nested', 'state.json');
    writeFileAtomic(dest, '{"v":1}\n', { mode: 0o600, tmpPrefix: '.test-state' });
    assert.equal(fs.readFileSync(dest, 'utf8'), '{"v":1}\n');
    const leftover = fs.readdirSync(path.dirname(dest)).filter((f) => f.endsWith('.tmp'));
    assert.deepEqual(leftover, [], 'No temp files should remain after successful atomic write');
    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(dest).mode & 0o777, 0o600, 'POSIX file permissions must be 0600');
    }

    // Simulated rename failure must preserve existing file and clean up temp file
    const failingFs = {
      ...fs,
      renameSync: () => {
        const err = new Error('Simulated rename failure');
        err.code = 'EXDEV';
        throw err;
      },
    };
    assert.throws(
      () => writeFileAtomic(dest, '{"v":2}\n', { fsOps: failingFs, tmpPrefix: '.fail-test' }),
      /Simulated rename failure/
    );
    assert.equal(fs.readFileSync(dest, 'utf8'), '{"v":1}\n', 'Existing destination must remain intact on failure');
    const leftoverAfterFail = fs.readdirSync(path.dirname(dest)).filter((f) => f.endsWith('.tmp'));
    assert.deepEqual(leftoverAfterFail, [], 'Temp file must be unlinked on failure');

    // Simulated transient Windows EPERM rename recovers on retry
    let renameCalls = 0;
    const flakyWinFs = {
      ...fs,
      renameSync: (src, dst) => {
        renameCalls++;
        if (renameCalls === 1) {
          const err = new Error('transient lock');
          err.code = 'EPERM';
          throw err;
        }
        return fs.renameSync(src, dst);
      },
    };
    writeFileAtomic(dest, '{"v":3}\n', {
      fsOps: flakyWinFs,
      platform: 'win32',
      retries: 2,
      tmpPrefix: '.win-retry',
    });
    assert.equal(renameCalls, 2);
    assert.equal(fs.readFileSync(dest, 'utf8'), '{"v":3}\n');
  } finally {
    rmTemp(tmpDir);
  }
});

test('#268: wsl and self-update cache writes are atomic with zero leftover temp files', async (t) => {
  if (process.platform === 'win32') isolateCoordProfile(t);
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-268-caches-'));
  try {
    const wslCacheFile = path.join(tmpDir, 'wsl-cache.json');
    saveWslDistroCache('Ubuntu', { scanned: true, harnesses: [{ id: 'claude' }], lsps: [] }, wslCacheFile);
    const loadedWsl = loadWslCache(wslCacheFile);
    assert.equal(loadedWsl.Ubuntu?.scanned, true);
    assert.equal(fs.readdirSync(tmpDir).filter((f) => f.endsWith('.tmp')).length, 0);
    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(wslCacheFile).mode & 0o777, 0o600);
    }

    const selfUpdateCache = path.join(tmpDir, 'self-update-cache.json');
    const result = await checkSelfUpdate({
      force: true,
      cacheFile: selfUpdateCache,
      installDir: tmpDir,
      fetchFn: async () => ({
        ok: true,
        status: 200,
        json: async () => ({
          tag_name: 'v2.9.0',
          html_url: 'https://github.com/littledog-inds/harness-mgr/releases/tag/v2.9.0',
          published_at: '2026-01-01T00:00:00Z',
        }),
      }),
    });
    assert.equal(result.persisted, true, result.error);
    assert.equal(JSON.parse(fs.readFileSync(selfUpdateCache, 'utf8')).latestVersion, '2.9.0');
    assert.equal(fs.readdirSync(tmpDir).filter((f) => f.endsWith('.tmp')).length, 0);
    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(selfUpdateCache).mode & 0o777, 0o600);
    }
  } finally {
    rmTemp(tmpDir);
  }
});

test('#268: shared FS safety helpers in src/fs-safe.js behave accurately and are re-exported cleanly', () => {
  assert.equal(isPathInsideDir('/tmp/a/b', '/tmp/a', 'linux'), true);
  assert.equal(isPathInsideDir('/tmp/a', '/tmp/a', 'linux'), true);
  assert.equal(isPathInsideDir('/tmp/ab', '/tmp/a', 'linux'), false);
  assert.equal(isPathInsideDir('/tmp/a/../etc', '/tmp/a', 'linux'), false);
  assert.equal(isPathInsideDir('C:\\Users\\Demo\\sub', 'c:\\users\\demo', 'win32'), true);
  assert.equal(isPathInsideDir('C:\\Users\\Demo2\\sub', 'C:\\Users\\Demo', 'win32'), false);
  assert.equal(isPathInsideDir('D:\\Users\\Demo', 'C:\\Users\\Demo', 'win32'), false);

  const exts = getWinPathExts('.COM;.EXE');
  assert.deepEqual(exts, ['.com', '.exe', '.cmd', '.bat', '.ps1']);

  assert.equal(lstatSafe(path.join(os.tmpdir(), 'definitely-missing-hm-268-file')), null);
  assert.equal(statSafe(path.join(os.tmpdir(), 'definitely-missing-hm-268-file')), null);
  assert.equal(realpathSafe(path.join(os.tmpdir(), 'definitely-missing-hm-268-file')), null);
  assert.equal(isExecutableFile(path.join(os.tmpdir(), 'definitely-missing-hm-268-file')), false);

  assert.equal(ecoLstatSafe, lstatSafe);
  assert.equal(ecoStatSafe, statSafe);
  assert.equal(ecoRealpathSafe, realpathSafe);
  assert.equal(ecoGetWinPathExts, getWinPathExts);
  assert.equal(ecoIsExecutableFile, isExecutableFile);
});

// ============================================================================
// 4. MCP transport/grouping parity & dedupe PATH cleanup
// ============================================================================

test('#268: Doctor, CLI, and TUI agree on streamablehttp -> http MCP grouping and remote detection', () => {
  assert.equal(normalizeTransport('streamablehttp'), 'http');
  assert.equal(normalizeTransport('streamable-http'), 'http');
  assert.equal(normalizeTransport('remote'), 'http');
  assert.equal(normalizeTransport('local'), 'stdio');
  assert.equal(isRemoteTransport('streamablehttp'), true);

  const rawMcps = [
    {
      name: 'context7',
      harnessId: 'claude',
      source: 'Claude Code',
      transport: 'streamablehttp',
      url: 'https://mcp.context7.com/mcp',
      enabled: true,
      status: 'ok',
    },
    {
      name: 'context7',
      harnessId: 'codex',
      source: 'OpenAI Codex CLI',
      transport: 'http',
      url: 'https://mcp.context7.com/mcp',
      enabled: true,
      status: 'ok',
    },
  ];

  // CLI / shared grouping
  const groups = groupMcpServers(rawMcps, ['claude', 'codex']);
  assert.equal(groups.length, 1);
  assert.equal(groups[0].transport, 'http');
  assert.equal(groups[0].transportMismatch, false);
  assert.equal(groups[0].status, 'ok');
  assert.deepEqual(groups[0].harnesses, ['claude', 'codex']);

  // TUI grouped mode without precomputed eco.mcpGroups must agree 100%
  const tuiRows = getEcosystemItems({
    ecosystem: { mcpServers: rawMcps, skills: [], lsps: [], configs: [], rules: [], hooks: [] },
    ecosystemGroupedMcp: true,
    ecosystemSection: 'mcp',
  });
  assert.equal(tuiRows.length, 1);
  assert.equal(tuiRows[0].kind, 'mcp-group');
  assert.equal(tuiRows[0].transportMismatch, false);
  assert.equal(tuiRows[0].hasIssue, false);
  assert.equal(tuiRows[0].mcpGroup.transport, 'http');

  // Doctor Windows MCP command check must recognize streamablehttp as remote HTTP (never flag stdio npx issue)
  const docHealth = checkEcosystemHealth(
    {
      mcpServers: [
        {
          name: 'context7',
          harnessId: 'claude',
          source: 'Claude Code',
          transport: 'streamablehttp',
          url: 'https://mcp.context7.com/mcp',
          command: 'npx',
          enabled: true,
        },
      ],
      lsps: [],
      hooks: [],
      skills: [],
    },
    { platform: 'win32', configTargets: [] }
  );
  assert.equal(docHealth.windowsMcpIssues.length, 0, 'streamablehttp must be treated as remote HTTP, not bare npx stdio');
});

test('#268: removeDirFromEnvPath and runDedupeRemovalPlan clean PATH with platform delimiter semantics', async () => {
  // POSIX colon delimiter + case-sensitive
  const posixEnv = { PATH: '/usr/local/bin:/home/dev/.hm/dup-bin/:/home/dev/.hm/DUP-BIN:/usr/bin' };
  const posixRes = removeDirFromEnvPath('/home/dev/.hm/dup-bin', posixEnv, { isWin: false });
  assert.equal(posixRes.changed, true);
  assert.equal(posixEnv.PATH, '/usr/local/bin:/home/dev/.hm/DUP-BIN:/usr/bin');

  // Windows semicolon delimiter + case-insensitive + syncs Path alias
  const winEnv = {
    PATH: 'C:\\Windows\\System32;C:\\Users\\Dev\\DupBin\\;D:\\Tools',
    Path: 'C:\\Windows\\System32;C:\\Users\\Dev\\DupBin\\;D:\\Tools',
  };
  const winRes = removeDirFromEnvPath('c:\\users\\dev\\dupbin', winEnv, { isWin: true });
  assert.equal(winRes.changed, true);
  assert.equal(winEnv.PATH, 'C:\\Windows\\System32;D:\\Tools');
  assert.equal(winEnv.Path, 'C:\\Windows\\System32;D:\\Tools');

  // runDedupeRemovalPlan removes binDir on success and preserves PATH on failure
  const planEnv = { PATH: '/usr/bin:/opt/hm/ok-bin:/opt/hm/fail-bin' };
  const planOut = await runDedupeRemovalPlan(
    [
      {
        source: 'local npm wrapper A',
        removeAction: { type: 'local-npm-dir', binDir: '/opt/hm/ok-bin', dir: '/opt/hm/ok' },
      },
      {
        source: 'local npm wrapper B',
        removeAction: { type: 'local-npm-dir', binDir: '/opt/hm/fail-bin', dir: '/opt/hm/fail' },
      },
    ],
    {
      env: planEnv,
      isWin: false,
      removeAction: async (act) => ({ ok: act.binDir === '/opt/hm/ok-bin', code: act.binDir === '/opt/hm/ok-bin' ? 0 : 1 }),
    }
  );
  assert.equal(planOut.ok, false);
  assert.equal(planOut.cancelled, false);
  assert.equal(planEnv.PATH, '/usr/bin:/opt/hm/fail-bin');

  // POSIX preserves empty entries (CWD semantics) and whitespace-bearing directory names
  const posixSpecialEnv = { PATH: '/bin::/dup: /dup :/usr/bin' };
  removeDirFromEnvPath('/dup', posixSpecialEnv, { isWin: false });
  assert.equal(posixSpecialEnv.PATH, '/bin:: /dup :/usr/bin');

  // Fallback npm-uninstall (deletedDir: false) must NOT strip surviving dir from PATH, and 1-item plans forward code/signal
  const fallbackEnv = { PATH: '/usr/bin:/opt/project/node_modules/.bin' };
  const fallbackOut = await runDedupeRemovalPlan(
    [
      {
        source: 'project wrapper',
        removeAction: { type: 'local-npm-dir', binDir: '/opt/project/node_modules/.bin', dir: '/opt/project' },
      },
    ],
    {
      env: fallbackEnv,
      isWin: false,
      removeAction: async () => ({ ok: true, code: 0, deletedDir: false }),
    }
  );
  assert.equal(fallbackOut.ok, true);
  assert.equal(fallbackOut.code, 0);
  assert.equal(fallbackEnv.PATH, '/usr/bin:/opt/project/node_modules/.bin');

  const singleFail = await runDedupeRemovalPlan(
    [{ source: 'npm global', removeAction: { type: 'npm-global', pkg: 'demo' } }],
    {
      isWin: false,
      removeAction: async () => ({ ok: false, code: 137, signal: 'SIGKILL' }),
    }
  );
  assert.equal(singleFail.ok, false);
  assert.equal(singleFail.code, 137);
  assert.equal(singleFail.signal, 'SIGKILL');
});

test('#268 review fixes: multi-PEM single line, fail-closed JSON bare/multiline values, and 256 KiB combined capture budget', async () => {
  const pemBegin = ['-----BEGIN ', 'RSA PRIVATE KEY-----'].join('');
  const pemEnd = ['-----END ', 'RSA PRIVATE KEY-----'].join('');
  const twoOnOneLine = `{"k1":"${pemBegin}\\nSECRET_KEY_ONE\\n${pemEnd}","k2":"${pemBegin}\\nSECRET_KEY_TWO\\n${pemEnd}"}`;
  const scrubbedPem = redactPemBlocks(twoOnOneLine);
  assert.equal(scrubbedPem.includes('SECRET_KEY_ONE'), false, 'First PEM key on line must be redacted');
  assert.equal(scrubbedPem.includes('SECRET_KEY_TWO'), false, 'Second PEM key on same line must be redacted');
  assert.equal(sanitizeCliErrorText(twoOnOneLine).includes('SECRET_KEY_TWO'), false);

  const malformedBare = 'Parse error near {"password": bare_secret_value_123, "ok": true}';
  const scrubbedBare = sanitizeCliErrorText(malformedBare);
  assert.equal(scrubbedBare.includes('bare_secret_value_123'), false, 'Bare unquoted JSON password must be redacted');
  assert.ok(scrubbedBare.includes('"ok": true'), 'Non-secret sibling must remain intact');

  const multilineQuoted = '{"password": "secret_line_1\nsecret_line_2", "ok": true}';
  const scrubbedMulti = sanitizeCliErrorText(multilineQuoted);
  assert.equal(scrubbedMulti.includes('secret_line_1'), false);
  assert.equal(scrubbedMulti.includes('secret_line_2'), false, 'Second line of multiline quoted JSON password must be redacted');

  // Round 2 review fixes: camelCase auth fields (proxyAuth/basicAuth), >4096-char multiline quoted secret,
  // linear-time repeated unmatched PEM END markers, and cancellation propagation on last dedupe item
  const authFieldsJson = JSON.stringify({
    proxyAuth: 'demoProxyAuthVal777',
    basicAuth: 'demoBasicAuthVal888',
    hasAuth: false,
  });
  const scrubbedAuthFields = redactSensitiveOutput(authFieldsJson);
  assert.equal(scrubbedAuthFields.includes('demoProxyAuthVal777'), false, 'proxyAuth must be redacted');
  assert.equal(scrubbedAuthFields.includes('demoBasicAuthVal888'), false, 'basicAuth must be redacted');
  assert.ok(scrubbedAuthFields.includes('"hasAuth":false'), 'hasAuth boolean must still be preserved');

  const longMultilineSecret = `{"password": "first_line\n${'x'.repeat(5000)}LONG_TAIL_SECRET_999", "ok": true}`;
  const scrubbedLongMulti = sanitizeCliErrorText(longMultilineSecret);
  assert.equal(scrubbedLongMulti.includes('LONG_TAIL_SECRET_999'), false, '>4096-char multiline JSON secret must redact fail-closed');
  assert.ok(scrubbedLongMulti.includes('"ok": true'));

  const proseAfterMulti = 'Error in "password": "first\nCANARY_PROSE_SECRET" at offset 5';
  assert.equal(sanitizeCliErrorText(proseAfterMulti).includes('CANARY_PROSE_SECRET'), false);
  assert.equal(redactSensitiveOutput(proseAfterMulti).includes('CANARY_PROSE_SECRET'), false);

  const manyEndMarkers = `${pemEnd} `.repeat(2000);
  const t0 = Date.now();
  const scrubbedManyEnds = redactPemBlocks(manyEndMarkers);
  assert.ok(Date.now() - t0 < 500, 'Repeated unmatched PEM END markers must run in linear time');
  assert.ok(scrubbedManyEnds.includes('[REDACTED PRIVATE KEY]'));

  const cancelController = new AbortController();
  const cancelEnv = { PATH: '/usr/bin:/opt/hm/cancelled-bin' };
  const cancelOut = await runDedupeRemovalPlan(
    [
      {
        source: 'local wrapper',
        removeAction: { type: 'local-npm-dir', binDir: '/opt/hm/cancelled-bin', dir: '/opt/hm/cancelled' },
      },
    ],
    {
      env: cancelEnv,
      isWin: false,
      signal: cancelController.signal,
      removeAction: async () => {
        cancelController.abort();
        return { ok: false, code: 1, deletedDir: true };
      },
    }
  );
  assert.equal(cancelOut.cancelled, true, 'Abort during last item must propagate cancelled: true');
  assert.equal(cancelEnv.PATH, '/usr/bin', 'Already-deleted wrapper dir must still be cleaned from PATH');

  // 256 KiB combined capture budget must allow >64 KiB on a single stream
  const bigOut = 'A'.repeat(75_000) + 'v2.4.6';
  const bigRes = await captureSubprocess('demo-tool', ['--version'], {
    maxCombinedBytes: 256 * 1024,
    spawn: () => makeFakeChild({ code: 0, stdout: bigOut }),
  });
  assert.equal(bigRes.ok, true);
  assert.equal(bigRes.stdout.length, bigOut.length);
  assert.ok(bigRes.stdout.endsWith('v2.4.6'));
});
});

describe('core-dedupe-483', () => {
// Issue #483: core/UI boundary, consolidated lock/process primitives, pruned dead exports.


const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const read = (rel) => fs.readFileSync(path.resolve(ROOT, rel), 'utf8');

function listSources(dir = 'src') {
  return fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true }).flatMap((e) => {
    const rel = `${dir}/${e.name}`;
    if (e.isDirectory()) return listSources(rel);
    return e.name.endsWith('.js') ? [rel] : [];
  });
}

/** Static `import`/`export ... from` statements as `{ names, spec }`. */
function staticImports(rel) {
  const re = /^(?:import|export)\s+(?:\{([^}]*)\}|\*[^'"]*?|\w+)\s*from\s*['"]([^'"]+)['"]/gm;
  const source = read(rel);
  const sideEffects = [...source.matchAll(/^import\s*['"]([^'"]+)['"]/gm)].map((m) => ({ names: [], spec: m[1] }));
  return sideEffects.concat(
    [...source.matchAll(re)].map((m) => ({
      names: (m[1] || '')
        .split(',')
        .map((n) => n.trim().split(/\s+as\s+/)[0])
        .filter(Boolean),
      spec: m[2],
    }))
  );
}

function tmpDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-483-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function deadPid() {
  return spawnSync(process.execPath, ['-e', ''], { shell: false }).pid;
}

// ── src/text.js ──────────────────────────────────────────────────────────────

test('ansi.js re-exports the pure text helpers from text.js', () => {
  for (const name of [
    'stripAnsi',
    'sanitizeText',
    'visibleLength',
    'truncateVisible',
    'asciiVerbatim',
    'asciiVerbatimData',
    'asciiSafe',
    'asciiFold',
    'sanitizeTextKeepVerbatim',
    'segmentGraphemes',
    'graphemeDisplayWidth',
    'isAsciiMode',
  ]) {
    assert.equal(typeof text[name], 'function', name);
    assert.equal(ansi[name], text[name], name);
  }
});

test('text.js has no imports, so core modules do not pull in UI code through it', () => {
  assert.deepEqual(staticImports('src/text.js'), []);
});

test('text.js helpers work without the UI layer', () => {
  assert.equal(text.stripAnsi('\x1b[31mred\x1b[0m'), 'red');
  assert.equal(text.sanitizeText('a\x07b\tc'), 'ab  c');
  assert.equal(text.visibleLength('\x1b[1m中a\x1b[0m'), 3);
  assert.equal(text.stripAnsi(text.truncateVisible('abcdef', 4)), 'abc…');
});

test('ASCII text mode set through ansi.js applies to text.js', () => {
  try {
    ansi.setAsciiMode(true);
    assert.equal(text.isAsciiMode(), true);
    assert.equal(text.asciiSafe('a — b'), 'a -- b');
    assert.equal(text.stripAnsi(text.truncateVisible('abcdefgh', 5)), 'ab...');
  } finally {
    ansi.setAsciiMode(false);
  }
  assert.equal(text.asciiSafe('a — b'), 'a — b');
});

test('truncateVisible follows the icon mode set through ansi.js', () => {
  const before = ansi.getIconMode();
  try {
    ansi.setIconMode('ascii');
    assert.equal(text.stripAnsi(text.truncateVisible('abcdef', 4)), 'abc.');
  } finally {
    ansi.setIconMode(before);
  }
});

test('no non-UI module imports ansi.js only for pure text helpers', () => {
  const pure = new Set(Object.keys(text));
  const offenders = [];
  for (const rel of listSources()) {
    if (/^src\/(tui|cli)(\/|\.js$)/.test(rel) || rel === 'src/ansi.js') continue;
    for (const { names, spec } of staticImports(rel)) {
      if (!/(^|\/)ansi\.js$/.test(spec)) continue;
      const leaked = names.filter((n) => pure.has(n));
      if (leaked.length) offenders.push(`${rel}: ${leaked.join(', ')}`);
    }
  }
  assert.deepEqual(offenders, []);
});

// ── src/bug-report.js ────────────────────────────────────────────────────────

test('cli/bug-report.js and the headless bug-report module import nothing from tui/', () => {
  for (const rel of ['src/cli/bug-report.js', 'src/bug-report.js', 'src/safe-env.js']) {
    const tui = staticImports(rel).filter(({ spec }) => /(^|\/)tui(\/|\.js$)/.test(spec));
    assert.deepEqual(tui, [], rel);
    assert.doesNotMatch(read(rel), /import\([^)]*tui\//, rel);
  }
});

test('tui/bug-report.js still exposes the headless bug-report API', async () => {
  const core = await import('../../src/bug-report.js');
  const tui = await import('../../src/tui/bug-report.js');
  for (const name of ['buildBugReportDraft', 'submitBugReportViaGh', 'openBugReportInBrowser', 'resolveSafeGhExecutable']) {
    assert.equal(tui[name], core[name], name);
  }
});

// ── src/fs-safe.js primitives ────────────────────────────────────────────────

test('sleepSyncMs blocks for about the requested time and ignores invalid input', () => {
  const start = process.hrtime.bigint();
  fsSafe.sleepSyncMs(30);
  assert.ok(Number(process.hrtime.bigint() - start) / 1e6 >= 20);
  for (const bad of [0, -5, NaN, Infinity, undefined]) fsSafe.sleepSyncMs(bad);
});

test('isPidAlive: own pid is alive; dead, zero, negative, and non-integer pids are not', () => {
  assert.equal(fsSafe.isPidAlive(process.pid), true);
  assert.equal(fsSafe.isPidAlive(deadPid()), false);
  for (const bad of [0, -1, 1.5, NaN, '12', null]) assert.equal(fsSafe.isPidAlive(bad), false, String(bad));
});

test('readRegularFileNoFollowSafe reads a regular file, bounded', (t) => {
  const file = path.join(tmpDir(t), 'f');
  fs.writeFileSync(file, 'abcdef');
  const full = fsSafe.readRegularFileNoFollowSafe(file);
  assert.equal(full.status, 'ok');
  assert.equal(full.raw, 'abcdef');
  assert.ok(full.st.isFile());
  assert.equal(fsSafe.readRegularFileNoFollowSafe(file, { maxBytes: 3 }).raw, 'abc');
});

test('readRegularFileNoFollowSafe reports missing files and refuses non-files', (t) => {
  const dir = tmpDir(t);
  assert.equal(fsSafe.readRegularFileNoFollowSafe(path.join(dir, 'nope')).status, 'missing');
  assert.notEqual(fsSafe.readRegularFileNoFollowSafe(dir).status, 'ok');
});

test('readRegularFileNoFollowSafe refuses a symlink', { skip: process.platform === 'win32' }, (t) => {
  const dir = tmpDir(t);
  fs.writeFileSync(path.join(dir, 'target'), 'secret');
  fs.symlinkSync(path.join(dir, 'target'), path.join(dir, 'link'));
  const res = fsSafe.readRegularFileNoFollowSafe(path.join(dir, 'link'));
  assert.equal(res.status, 'invalid');
  assert.equal(res.raw, null);
});

test('acquireFileLock writes a 0600 owner record and release removes it', (t) => {
  const lockPath = path.join(tmpDir(t), 'x.lock');
  const lock = fsSafe.acquireFileLock(lockPath, { timeoutMs: 0 });
  assert.equal(lock.ok, true);
  const owner = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
  assert.equal(owner.pid, process.pid);
  assert.ok(owner.token);
  if (process.platform !== 'win32') assert.equal(fs.statSync(lockPath).mode & 0o777, 0o600);
  lock.release();
  assert.equal(fs.existsSync(lockPath), false);
});

test('acquireFileLock times out on a held lock and leaves it in place', (t) => {
  const lockPath = path.join(tmpDir(t), 'x.lock');
  const first = fsSafe.acquireFileLock(lockPath, { timeoutMs: 0 });
  const held = fs.readFileSync(lockPath, 'utf8');
  const second = fsSafe.acquireFileLock(lockPath, { timeoutMs: 40, retryMs: 10 });
  assert.equal(second.ok, false);
  assert.equal(second.reason, 'timeout');
  assert.equal(fs.readFileSync(lockPath, 'utf8'), held);
  first.release();
});

test('acquireFileLock retries at once when reclaim removes the stale lock', (t) => {
  const lockPath = path.join(tmpDir(t), 'x.lock');
  fs.writeFileSync(lockPath, JSON.stringify({ pid: deadPid(), token: 'old' }));
  const lock = fsSafe.acquireFileLock(lockPath, {
    timeoutMs: 0,
    reclaim: () => {
      fs.unlinkSync(lockPath);
      return true;
    },
  });
  assert.equal(lock.ok, true);
  lock.release();
});

test('acquireFileLock reports non-contention errors', (t) => {
  const res = fsSafe.acquireFileLock(path.join(tmpDir(t), 'no-dir', 'x.lock'), { timeoutMs: 0 });
  assert.equal(res.ok, false);
  assert.equal(res.reason, 'error');
  assert.equal(res.error.code, 'ENOENT');
});

test('release never removes a lock that another owner replaced', (t) => {
  const lockPath = path.join(tmpDir(t), 'x.lock');
  const lock = fsSafe.acquireFileLock(lockPath, { timeoutMs: 0 });
  const other = JSON.stringify({ pid: process.pid, token: 'someone-else' });
  fs.writeFileSync(lockPath, other);
  lock.release();
  assert.equal(fs.readFileSync(lockPath, 'utf8'), other);
});

test('sleep and filesystem lock primitives each have a single implementation', () => {
  const sources = listSources();
  const sleepOwners = sources.filter(rel => /^(export )?function sleepSyncMs\b/m.test(read(rel)));
  assert.deepEqual(sleepOwners, ['src/file-lock.js']);
  const offenders = sources.filter(rel => rel !== 'src/fs-safe.js' &&
    /^(export )?function (isPidAlive\w*|acquireFileLock|releaseOwnedLock)\b/m.test(read(rel)));
  assert.deepEqual(offenders, []);
});

// ── process-tree kills ───────────────────────────────────────────────────────

function fakeChild(pid = 4242) {
  const child = new EventEmitter();
  child.pid = pid;
  child.exitCode = null;
  child.signalCode = null;
  child.signals = [];
  child.kill = (sig) => child.signals.push(sig);
  return child;
}

test('terminateChildProcess graceMs: SIGTERM to the group, then SIGKILL', async () => {
  const calls = [];
  const processKill = (pid, sig) => (calls.push([pid, sig]), true);
  terminateChildProcess(fakeChild(), { isWin: false, graceMs: 5, processKill });
  assert.deepEqual(calls, [[-4242, 'SIGTERM']]);
  await new Promise((r) => setTimeout(r, 40));
  assert.deepEqual(calls.slice(1), [[-4242, 0], [-4242, 'SIGKILL']]);
});

test('terminateChildProcess graceMs: no SIGKILL after the leader exits', async () => {
  const calls = [];
  const child = fakeChild();
  terminateChildProcess(child, { isWin: false, graceMs: 5, processKill: (pid, sig) => (calls.push(sig), true) });
  child.exitCode = 0;
  child.emit('exit', 0);
  await new Promise((r) => setTimeout(r, 40));
  assert.deepEqual(calls, ['SIGTERM']);
});

test('terminateChildProcess sync on Windows runs taskkill /T /F and falls back to child.kill', () => {
  const runs = [];
  const child = fakeChild();
  terminateChildProcess(child, {
    isWin: true,
    sync: true,
    timeoutMs: 3000,
    resolveWindowsTaskkillExe: () => 'C:\\Windows\\System32\\taskkill.exe',
    spawnSyncFn: (cmd, args, opts) => (runs.push({ cmd, args, opts }), { status: 1 }),
  });
  assert.deepEqual(runs[0].args, ['/PID', '4242', '/T', '/F']);
  assert.equal(runs[0].opts.shell, false);
  assert.equal(runs[0].opts.timeout, 3000);
  assert.deepEqual(child.signals, ['SIGKILL']);
});

test('updater.js (and src/updater/*) and cli/shared/pager.js do not run taskkill or signal process groups for kills', () => {
  const updaterDir = path.join(ROOT, 'src', 'updater');
  const updaterFiles = [
    'src/updater.js',
    ...fs
      .readdirSync(updaterDir)
      .filter((name) => name.endsWith('.js'))
      .sort()
      .map((name) => `src/updater/${name}`),
  ];
  let updaterCombined = '';
  for (const rel of updaterFiles) {
    const src = read(rel);
    updaterCombined += `${src}\n`;
    assert.doesNotMatch(src, /['"]\/T['"],\s*['"]\/F['"]/, rel);
    assert.doesNotMatch(src, /process\.kill\(-[^)]*SIG/, rel);
  }
  assert.match(updaterCombined, /terminateChildProcess/, 'src/updater');

  const sharedSrc = read('src/cli/shared/pager.js');
  assert.doesNotMatch(sharedSrc, /['"]\/T['"],\s*['"]\/F['"]/, 'src/cli/shared/pager.js');
  assert.doesNotMatch(sharedSrc, /process\.kill\(-[^)]*SIG/, 'src/cli/shared/pager.js');
  assert.match(sharedSrc, /terminateChildProcess/, 'src/cli/shared/pager.js');
});

// ── dead exports / public API ────────────────────────────────────────────────

test('dead exports are pruned', async () => {
  const fixers = await import('../../src/doctor-fixers.js');
  assert.equal(fixers.redactStructuredConfigForDiff, undefined);
  assert.equal(typeof fixers.buildRedactedUnifiedDiff, 'function');
});

test('public entry points still load with their exports', async () => {
  const api = await import('../../src/api.js');
  const contracts = await import('../../src/json-contracts.js');
  assert.ok(Object.keys(api).length > 0);
  assert.ok(Object.keys(contracts).length > 0);
});

// ── review follow-ups ────────────────────────────────────────────────────────

for (const [mode, opts] of [
  ['sync', { sync: true }],
  ['graceMs', { graceMs: 5 }],
]) {
  test(`terminateChildProcess ${mode} never signals the OS for a fake child`, async (t) => {
    const osKill = t.mock.method(process, 'kill', () => true);
    for (const isWin of [false, true]) {
      const child = fakeChild();
      const runs = [];
      terminateChildProcess(child, {
        ...opts,
        isWin,
        isRealSpawn: false,
        resolveWindowsTaskkillExe: () => 'C:\\Windows\\System32\\taskkill.exe',
        spawnSyncFn: (...a) => (runs.push(a), { status: 0 }),
      });
      assert.equal(child.signals.length, 1, `isWin=${isWin}`);
      assert.equal(runs.length, 0, `isWin=${isWin}`);
    }
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(osKill.mock.callCount(), 0);
  });
}

test('readRegularFileNoFollowSafe says when it truncated the file', (t) => {
  const file = path.join(tmpDir(t), 'f');
  fs.writeFileSync(file, 'abcdef');
  assert.equal(fsSafe.readRegularFileNoFollowSafe(file).truncated, false);
  assert.equal(fsSafe.readRegularFileNoFollowSafe(file, { maxBytes: 3 }).truncated, true);
  assert.equal(fsSafe.readRegularFileNoFollowSafe(file, { maxBytes: 6, skipTruncated: true }).raw, 'abcdef');
  const read = t.mock.method(fs, 'readSync');
  const skipped = fsSafe.readRegularFileNoFollowSafe(file, { maxBytes: 5, skipTruncated: true });
  assert.equal(skipped.truncated, true);
  assert.equal(skipped.raw, '');
  assert.equal(read.mock.callCount(), 0);
});

test('dotfiles keeps a live lock whose record is too large to read in full', async (t) => {
  const { unlinkDotfiles } = await import('../../src/dotfiles.js');
  const home = tmpDir(t);
  const configDir = path.join(home, 'cfg');
  fs.mkdirSync(configDir);
  const lockPath = path.join(configDir, 'dotfiles.lock');
  const record = JSON.stringify({ pid: process.pid, token: 'live', pad: 'x'.repeat(2_000_000) });
  fs.writeFileSync(lockPath, record);
  const old = new Date(Date.now() - 24 * 60 * 60 * 1000);
  fs.utimesSync(lockPath, old, old);
  unlinkDotfiles({ homeDir: home, configDir, lockTimeoutMs: 0 });
  assert.equal(fs.readFileSync(lockPath, 'utf8'), record);
});

test('the import scan sees side-effect imports', (t) => {
  const file = path.join(tmpDir(t), 'm.js');
  fs.writeFileSync(file, "import './ansi.js';\nimport { a } from './b.js';\n");
  assert.deepEqual(staticImports(file).map((i) => i.spec).sort(), ['./ansi.js', './b.js']);
});

test('dotfiles recovers an oversized lock whose owner is dead', async (t) => {
  const { unlinkDotfiles } = await import('../../src/dotfiles.js');
  const home = tmpDir(t);
  const configDir = path.join(home, 'cfg');
  fs.mkdirSync(configDir);
  const lockPath = path.join(configDir, 'dotfiles.lock');
  fs.writeFileSync(lockPath, JSON.stringify({ pid: deadPid(), token: 'dead', pad: 'x'.repeat(10_000) }));
  unlinkDotfiles({ homeDir: home, configDir, lockTimeoutMs: 0 });
  assert.equal(fs.existsSync(lockPath), false);
});

test('acquireFileLock never sleeps past its timeout', (t) => {
  const lockPath = path.join(tmpDir(t), 'x.lock');
  const first = fsSafe.acquireFileLock(lockPath, { timeoutMs: 0 });
  const start = Date.now();
  assert.equal(fsSafe.acquireFileLock(lockPath, { timeoutMs: 20, retryMs: 5000 }).ok, false);
  assert.ok(Date.now() - start < 2000);
  first.release();
});
});

describe('refactor-148-cli-split', () => {
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const BIN_PATH = path.join(REPO_ROOT, 'bin', 'hm.js');
const CLI_DIR = path.join(REPO_ROOT, 'src', 'cli');
const DISPATCH_PATH = path.join(CLI_DIR, 'dispatch.js');

test('#148: all src/cli/* modules export expected command and helper symbols', () => {
  for (const fn of [
    'getAppVersion',
    'findCommandSpec',
    'parseCliArgs',
    'createCliContext',
    'createDebugLogger',
    'validateFlagsForSpec',
    'printCommandHelp',
    'printHelp',
    'isInteractiveTerminal',
    'cleanSingleLine',
    'redactUrlForLog',
    'redactUrlsInText',
    'linkUrl',
    'formatAgeMs',
    'sanitizeRegistryStatusForOutput',
    'countHarnessUpdates',
    'buildBugReportUrl',
  ]) {
    assert.equal(typeof shared[fn], 'function', `shared.${fn} must be a function`);
  }
  assert.ok(Array.isArray(shared.COMMAND_SPECS) && shared.COMMAND_SPECS.length >= 25);

  for (const fn of ['cmdRefresh', 'cmdStatus', 'cmdDesktop', 'cmdPs', 'cmdSessions', 'cmdChangelog', 'cmdWsl']) {
    assert.equal(typeof statusCli[fn], 'function', `status.${fn} must be a function`);
  }
  for (const fn of ['cmdDoctor', 'cmdRepair', 'getDedupeActiveCopyUnsafeReason', 'cmdDedupe', 'cmdClean']) {
    assert.equal(typeof doctorCli[fn], 'function', `doctor.${fn} must be a function`);
  }
  for (const fn of [
    'resolveDiscoverWorksWith',
    'sanitizeRegistryStatusForOutput',
    'runRegistryUpdate',
    'cmdDiscover',
    'cmdUpdate',
    'cmdInstall',
    'cmdSelfUpdate',
    'cmdRegistry',
  ]) {
    assert.equal(typeof packagesCli[fn], 'function', `packages.${fn} must be a function`);
  }
  for (const fn of ['reportConfigWriteFailure', 'reportConfigError', 'persistConfigOrFail', 'isSafePurgeDir', 'cmdConfig']) {
    assert.equal(typeof configCli[fn], 'function', `config.${fn} must be a function`);
  }
  for (const fn of ['cmdEcosystem', 'cmdRules', 'cmdMcp', 'cmdHooks', 'cmdSkills', 'cmdLsp']) {
    assert.equal(typeof ecosystemCli[fn], 'function', `ecosystem.${fn} must be a function`);
  }
  for (const fn of ['generatePwshCompletion', 'generateBashCompletion', 'generateZshCompletion', 'cmdCompletion']) {
    assert.equal(typeof completionCli[fn], 'function', `completion.${fn} must be a function`);
  }
});

test('#148: bin/hm.js is a thin lazy dispatcher covering every COMMAND_SPECS command', () => {
  const src = fs.readFileSync(BIN_PATH, 'utf8');
  const lineCount = src.split(/\r?\n/).length;
  assert.ok(lineCount < 500, `bin/hm.js should stay thin (<500 lines), got ${lineCount}`);
  assert.ok(src.startsWith('#!/usr/bin/env node'), 'bin/hm.js must keep shebang');
  const dispatchSrc = fs.readFileSync(DISPATCH_PATH, 'utf8');
  const loadersSrc = fs.readFileSync(path.join(CLI_DIR, 'command-loaders.js'), 'utf8');

  // Must not statically import any CLI subcommand module besides shared.js
  for (const mod of ['status.js', 'doctor.js', 'packages.js', 'config.js', 'ecosystem.js', 'completion.js']) {
    const staticRe = new RegExp(`^import\\s+[\\s\\S]*?from\\s+['"]\\.\\.\\/src\\/cli\\/${mod.replace('.', '\\.')}['"]`, 'm');
    assert.equal(staticRe.test(src), false, `bin/hm.js must lazy-import ../src/cli/${mod}`);
    assert.equal(dispatchSrc.includes(`from './${mod}'`), false, `src/cli/dispatch.js must lazy-import ./${mod}`);
    assert.equal(loadersSrc.includes(`from './${mod}'`), false, `src/cli/command-loaders.js must lazy-import ./${mod}`);
    assert.ok(loadersSrc.includes(`import(/** @type {string} */ ('./${mod}'))`), `src/cli/command-loaders.js must dynamically import ./${mod}`);
  }

  // The `string` cast hides these specifiers from lint's import check, so resolve them here.
  for (const [, specifier] of loadersSrc.matchAll(/\('(\.[^']+\.js)'\)/g)) {
    assert.ok(fs.existsSync(path.join(CLI_DIR, specifier)), `command-loaders.js imports missing module ${specifier}`);
  }

  // Every non-meta command in COMMAND_SPECS must have an explicit dispatch case in src/cli/dispatch.js
  const metaCommands = new Set(['help', 'version']);
  for (const spec of shared.COMMAND_SPECS) {
    if (metaCommands.has(spec.name)) continue;
    assert.ok(
      dispatchSrc.includes(`case '${spec.name}':`),
      `src/cli/dispatch.js switch must handle COMMAND_SPECS command "${spec.name}"`
    );
  }
});

test('#148: src/cli/* has zero circular imports and shared.js stays free of heavy modules', () => {
  const cliFiles = fs.readdirSync(CLI_DIR).filter((f) => f.endsWith('.js')).sort();
  assert.deepEqual(cliFiles, [
    'app-install.js',
    'backup-auto.js',
    'backup-config.js',
    'backup-explorer.js',
    'backup-path-hygiene.js',
    'backup-remote.js',
    'backup-undo.js',
    'backup.js',
    'bug-report.js',
    'command-loaders.js',
    'command-specs.js',
    'completion.js',
    'config-theme-list.js',
    'config.js',
    'data.js',
    'discover-feeds.js',
    'discover-format.js',
    'dispatch.js',
    'doctor-all.js',
    'doctor-bundle.js',
    'doctor-json.js',
    'doctor-text.js',
    'doctor.js',
    'dotfiles.js',
    'ecosystem.js',
    'errors.js',
    'fleet.js',
    'install-failure-reason.js',
    'install-from-snapshot.js',
    'install-verify.js',
    'launch.js',
    'layout.js',
    'log.js',
    'lsp-install.js',
    'mcp-hm.js',
    'mcp-install.js',
    'node-deprecation.js',
    'packages.js',
    'path-check.js',
    'plain.js',
    'pre-mutation.js',
    'progress.js',
    'refresh.js',
    'remote-compare.js',
    'remote.js',
    'repair.js',
    'repro.js',
    'safety.js',
    'sbom.js',
    'setup.js',
    'shared.js',
    'shell.js',
    'skill-install.js',
    'skill-output.js',
    'skill-size.js',
    'skill-update-hints.js',
    'skills-args.js',
    'skills-budget.js',
    'skills-split.js',
    'status.js',
    'statusline.js',
    'telemetry.js',
    'troubleshoot-report.js',
    'uninstall.js',
    'update-node.js',
    'update-plan.js',
    'workspace.js',
    'wsl-bridge.js',
    'wsl-packages.js',
    'wsl-policy.js',
    'wsl-target.js',
  ]);

  const edges = new Map();
  for (const file of [...cliFiles, 'shared/wsl-args.js']) {
    const src = fs.readFileSync(path.join(CLI_DIR, file), 'utf8');
    const deps = [];
    for (const m of src.matchAll(/(?:from|import(?:\((?:\s*\/\*\*[^*]*\*\/\s*\()?)?)\s*['"](\.\.?\/[^'"]+\.js)['"]/g)) {
      const dep = path.posix.join(path.posix.dirname(file), m[1]);
      if (!dep.startsWith('../')) deps.push(dep);
    }
    edges.set(file, deps);
  }

  // Only the declarative specs and ./shared/*.js submodules belong in the shared CLI startup path.
  const sharedSiblingDeps = (edges.get('shared.js') || []).filter((dep) => !dep.startsWith('shared/'));
  assert.deepEqual(new Set(sharedSiblingDeps), new Set(['command-specs.js']));
  assert.deepEqual(edges.get('command-specs.js'), []);
  assert.deepEqual(edges.get('shared/wsl-args.js'), []);

  // Verify acyclic graph via DFS
  const visiting = new Set();
  const visited = new Set();
  function dfs(node) {
    if (visited.has(node)) return;
    assert.ok(!visiting.has(node), `Circular import detected involving src/cli/${node}`);
    visiting.add(node);
    for (const next of edges.get(node) || []) {
      dfs(next);
    }
    visiting.delete(node);
    visited.add(node);
  }
  for (const file of cliFiles) dfs(file);

  // shared.js and config.js must not import heavy runtime modules
  const heavyModules = [
    'tui.js',
    'scanner.js',
    'ecosystem.js',
    'doctor.js',
    'discover.js',
    'desktop.js',
    'processes.js',
    'utilities.js',
    'wsl.js',
    'sessions.js',
    'updater.js',
    'versions.js',
    'registry.js',
    'self-update.js',
    'diff.js',
    'arch.js',
  ];
  for (const lightFile of ['shared.js', 'config.js', 'config-theme-list.js', 'completion.js']) {
    const src = fs.readFileSync(path.join(CLI_DIR, lightFile), 'utf8');
    for (const heavy of heavyModules) {
      assert.equal(
        src.includes(`../${heavy}`),
        false,
        `src/cli/${lightFile} must not import heavy module ../${heavy}`
      );
    }
  }
});

test('#148: shared.js argument parsing, context creation, redaction, and helpers behave accurately', () => {
  assert.match(shared.getAppVersion(), /^\d+\.\d+\.\d+/);

  // Command lookup & aliases
  assert.equal(shared.findCommandSpec('ls')?.name, 'status');
  assert.equal(shared.findCommandSpec('ECO')?.name, 'ecosystem');
  assert.equal(shared.findCommandSpec('nonexistent'), null);

  // parseCliArgs
  const parsed = shared.parseCliArgs([
    'discover',
    'skills',
    '--category=writing',
    '--limit',
    '5',
    '--theme=nord',
    '--ascii',
    '--json',
    '-yh',
    '--',
    '--literal-arg',
  ]);
  assert.equal(parsed.cmd, 'discover');
  assert.deepEqual(parsed.positional, ['skills', '--literal-arg']);
  assert.equal(parsed.cliCategoryOverride, 'writing');
  assert.equal(parsed.cliLimitOverride, '5');
  assert.equal(parsed.cliThemeOverride, 'nord');
  assert.equal(parsed.cliIconOverride, 'ascii');
  assert.equal(parsed.cliArgError, null);
  assert.ok(parsed.flags.has('-y') && parsed.flags.has('-h') && parsed.flags.has('--json'));

  // Missing option value produces cliArgError
  const missingVal = shared.parseCliArgs(['--theme']);
  assert.match(missingVal.cliArgError || '', /--theme/);

  const missingDiff = shared.parseCliArgs(['skills', '--diff=']);
  assert.match(missingDiff.cliArgError || '', /--diff/);

  // createCliContext
  const ctx = shared.createCliContext(parsed, { debugEnabled: false, appVersion: '2.6.1' });
  assert.equal(ctx.jsonMode, true);
  assert.equal(ctx.asciiMode, true);
  assert.equal(ctx.debugMode, false);
  assert.equal(ctx.appVersion, '2.6.1');
  assert.equal(typeof ctx.debugLog, 'function');

  // Redaction & formatting helpers
  assert.equal(
    shared.redactUrlForLog('https://user:secret@example.com/catalog/reg.json?token=abc#frag'),
    'https://example.com/catalog/reg.json'
  );
  assert.equal(shared.redactUrlForLog('not-a-url'), '<invalid-url>');
  assert.equal(
    shared.redactUrlsInText('failed fetching https://example.com/a?key=secret now'),
    'failed fetching https://example.com/a now'
  );
  assert.equal(shared.formatAgeMs(-1), 'n/a');
  assert.equal(shared.formatAgeMs(500), 'just now');
  assert.equal(shared.formatAgeMs(12_000), '12s ago');
  assert.equal(shared.formatAgeMs(180_000), '3m ago');
  assert.equal(shared.formatAgeMs(7_200_000), '2h ago');
  assert.equal(shared.formatAgeMs(172_800_000), '2d ago');

  // sanitizeRegistryStatusForOutput
  const sanitized = shared.sanitizeRegistryStatusForOutput({
    source: 'remote-cached',
    registryUrl: 'https://example.com/reg.json?api_key=123',
  });
  assert.equal(sanitized.registryUrl, 'https://example.com/reg.json');

  // countHarnessUpdates
  const cmp = (a, b) => (a === b ? 0 : a < b ? -1 : 1);
  const counts = shared.countHarnessUpdates(
    [
      { id: 'a', updateStatus: 'outdated', updateAction: { cmd: 'npm' } },
      { id: 'b', updateStatus: 'outdated', updateAction: null },
      { id: 'c', ignored: true, updateStatus: 'outdated', updateAction: { cmd: 'npm' } },
      { id: 'd', pinnedVersion: '1.0.0', installedVersion: '1.0.0', latestVersion: '2.0.0', updateStatus: 'up-to-date' },
    ],
    cmp
  );
  assert.equal(counts.outdated.length, 1);
  assert.equal(counts.manualOutdated.length, 1);
  assert.equal(counts.skippedOutdated.length, 2);

  // buildBugReportUrl
  const bugUrl = shared.buildBugReportUrl(Object.assign(new Error('boom'), { code: 'ENOENT' }), 'status');
  assert.ok(bugUrl.startsWith(`https://github.com/${shared.HM_GITHUB_REPO}/issues/new?`));
  assert.ok(bugUrl.includes('ENOENT'));
  assert.ok(decodeURIComponent(bugUrl).includes('hm status'));

  // validateFlagsForSpec
  const prevExitCode = process.exitCode;
  try {
    assert.equal(shared.validateFlagsForSpec(shared.findCommandSpec('status'), new Set(['--json', '--fresh'])), true);
  } finally {
    process.exitCode = prevExitCode;
  }
});

test('#148: extracted domain helpers in doctor, packages, config, and completion work cleanly', () => {
  // doctor.js: getDedupeActiveCopyUnsafeReason
  assert.match(
    doctorCli.getDedupeActiveCopyUnsafeReason({}, null) || '',
    /not a healthy binary/
  );
  assert.match(
    doctorCli.getDedupeActiveCopyUnsafeReason({ shimOnly: true }, { role: 'ACTIVE', source: 'shim' }) || '',
    /shim/
  );
  assert.match(
    doctorCli.getDedupeActiveCopyUnsafeReason({ health: 'needs-repair' }, { role: 'ACTIVE', source: 'npm' }) || '',
    /needs repair/
  );

  // packages.js: resolveDiscoverWorksWith
  const universal = packagesCli.resolveDiscoverWorksWith({ worksWith: ['*'] });
  assert.equal(universal.isUniversal, true);
  const scoped = packagesCli.resolveDiscoverWorksWith({ worksWith: ['claude', 'codex'] });
  assert.equal(scoped.isUniversal, false);
  assert.equal(scoped.worksWithLabel, 'claude, codex');

  // config.js: isSafePurgeDir
  assert.equal(configCli.isSafePurgeDir(''), false);
  assert.equal(configCli.isSafePurgeDir(os.homedir()), false);
  assert.equal(configCli.isSafePurgeDir(path.join(os.tmpdir(), 'not-hm-dir')), false);
  assert.equal(configCli.isSafePurgeDir(path.join(os.tmpdir(), 'hm-nonexistent-check', 'harness-manager')), true);

  // completion.js: pwsh, bash, zsh generators include core commands
  const pwsh = completionCli.generatePwshCompletion();
  const bash = completionCli.generateBashCompletion();
  const zsh = completionCli.generateZshCompletion();
  assert.ok(pwsh.includes('Register-ArgumentCompleter') && pwsh.includes("'status'"));
  assert.ok(bash.includes('_hm_completions()') && bash.includes('discover'));
  assert.ok(zsh.includes('#compdef hm harness-mgr') && zsh.includes('registry'));
});
});

describe('refactor-148-ecosystem-split', () => {
const shared = shared__2;

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..', '..');

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function cleanupDir(dir) {
  try {
    rmTemp(dir);
  } catch {}
}

function writeFileEnsure(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, 'utf8');
}

test('#148: src/ecosystem.js barrel preserves all 24 public exports with identical submodule references', () => {
  const expectedMapping = {
    // shared.js
    isProtectedAuthFile: shared.isProtectedAuthFile,
    isUnparsedCommandString: shared.isUnparsedCommandString,
    resolveCommandOnPath: shared.resolveCommandOnPath,
    resolveSafeDiffReadPath: shared.resolveSafeDiffReadPath,
    sanitizeDisplayUrl: shared.sanitizeDisplayUrl,
    stripJsoncComments: shared.stripJsoncComments,
    // mcp.js
    MCP_CAPABLE_HARNESS_IDS: mcp.MCP_CAPABLE_HARNESS_IDS,
    canonicalizeMcpName: mcp.canonicalizeMcpName,
    extractJsonMcpServers: mcp.extractJsonMcpServers,
    groupMcpServers: mcp.groupMcpServers,
    parseTomlMcpServers: mcp.parseTomlMcpServers,
    parseYamlMcpServers: mcp.parseYamlMcpServers,
    // rules.js
    scanRulesFiles: rules.scanRulesFiles,
    // hooks.js
    scanHooksAndPlugins: hooks.scanHooksAndPlugins,
    // statusline/scan.js (#667)
    scanStatuslines: statuslineScan.scanStatuslines,
    // skills.js
    parseSkillFrontmatter: skills.parseSkillFrontmatter,
    resolveSkillByQuery: skills.resolveSkillByQuery,
    // lsps.js
    buildTrustedLspBinDirsSet: lsps.buildTrustedLspBinDirsSet,
    getLspExtraBinDirs: lsps.getLspExtraBinDirs,
    probeLspVersionsAsync: lsps.probeLspVersionsAsync,
    scanLsps: lsps.scanLsps,
    // preview.js
    previewEcosystemItem: preview.previewEcosystemItem,
  };

  const actualKeys = Object.keys(ecosystem).sort();
  const expectedKeys = [...Object.keys(expectedMapping), 'scanEcosystem', 'scanEcosystemAsync'].sort();
  assert.deepEqual(actualKeys, expectedKeys);

  for (const [name, expectedRef] of Object.entries(expectedMapping)) {
    assert.ok(expectedRef !== undefined, `submodule export ${name} must be defined`);
    assert.strictEqual(ecosystem[name], expectedRef, `ecosystem.${name} must be identical to its submodule export`);
  }
  assert.equal(typeof ecosystem.scanEcosystem, 'function');
  assert.equal(typeof ecosystem.scanEcosystemAsync, 'function');
});

test('#148: src/ecosystem.js is a thin orchestrator (< 450 lines) with zero circular imports across submodules', () => {
  const ecoFiles = [
    'src/ecosystem.js',
    'src/ecosystem/shared.js',
    'src/ecosystem/mcp.js',
    'src/ecosystem/rules.js',
    'src/ecosystem/hooks.js',
    'src/ecosystem/skills.js',
    'src/ecosystem/lsps.js',
    'src/ecosystem/preview.js',
  ];

  const barrelSource = fs.readFileSync(path.join(REPO_ROOT, 'src/ecosystem.js'), 'utf8');
  const barrelLines = barrelSource.split(/\r?\n/).length;
  assert.ok(barrelLines < 450, `src/ecosystem.js should be < 450 lines (got ${barrelLines})`);
  assert.match(
    barrelSource,
    /new URL\(['"]\.\/ecosystem-worker\.js['"],\s*import\.meta\.url\)/,
    'src/ecosystem.js must preserve ECOSYSTEM_WORKER_URL pointing at ./ecosystem-worker.js'
  );

  const graph = new Map();
  const importRe = /(?:import|export)\s+(?:[\s\S]*?\s+from\s+)?['"](\.[^'"]+)['"]/g;
  for (const relFile of ecoFiles) {
    const absFile = path.join(REPO_ROOT, relFile);
    const src = fs.readFileSync(absFile, 'utf8');
    const deps = new Set();
    let match;
    while ((match = importRe.exec(src))) {
      const target = path.relative(REPO_ROOT, path.resolve(path.dirname(absFile), match[1])).replace(/\\/g, '/');
      deps.add(target);
    }
    graph.set(relFile, [...deps]);
  }

  // DFS cycle detection across all ecosystem modules
  const visiting = new Set();
  const visited = new Set();
  function dfs(node, trail) {
    if (visiting.has(node)) {
      assert.fail(`Circular import detected: ${[...trail, node].join(' -> ')}`);
    }
    if (visited.has(node)) return;
    visiting.add(node);
    for (const dep of graph.get(node) || []) {
      if (graph.has(dep)) dfs(dep, [...trail, node]);
    }
    visiting.delete(node);
    visited.add(node);
  }
  for (const relFile of ecoFiles) {
    dfs(relFile, []);
  }
});

test('#148: shared.js core contract (JSONC, auth guard, URL sanitization, safe diff read path)', () => {
  const stripped = shared.stripJsoncComments('{ /* block */ "a": 1, // line\n "b": "https://example.com" }');
  assert.equal(stripped.ok, true);
  assert.deepEqual(JSON.parse(stripped.text), { a: 1, b: 'https://example.com' });

  assert.equal(shared.isProtectedAuthFile('/home/user/.codex/auth.json'), true);
  assert.equal(shared.isProtectedAuthFile('/home/user/.codex/config.toml'), false);
  assert.equal(
    shared.sanitizeDisplayUrl('https://user:pass@api.example.com/v1?token=secret'),
    'https://REDACTED@api.example.com/v1?token=REDACTED'
  );
  assert.equal(shared.isUnparsedCommandString('npx -y @foo/bar'), true);
  assert.equal(shared.isUnparsedCommandString('node'), false);

  const tmp = makeTempDir('hm-148-shared-');
  try {
    const mdFile = path.join(tmp, 'SKILL.md');
    const authFile = path.join(tmp, 'auth.json');
    writeFileEnsure(mdFile, '# Skill\n');
    writeFileEnsure(authFile, '{"token":"x"}');
    const okRes = shared.resolveSafeDiffReadPath(mdFile);
    assert.equal(okRes.ok, true);
    const blockedAuth = shared.resolveSafeDiffReadPath(authFile);
    assert.equal(blockedAuth.ok, false);
  } finally {
    cleanupDir(tmp);
  }
});

test('#148: mcp.js core contract (TOML, YAML, JSON extraction & grouping)', () => {
  assert.ok(Array.isArray(mcp.MCP_CAPABLE_HARNESS_IDS) && mcp.MCP_CAPABLE_HARNESS_IDS.includes('claude'));
  assert.equal(mcp.canonicalizeMcpName('Context7_MCP'), 'context7');

  const tomlParsed = mcp.parseTomlMcpServers(
    '[mcp_servers.github]\ncommand = "npx"\nargs = ["-y", "@modelcontextprotocol/server-github"]\n'
  );
  assert.equal(tomlParsed.length, 1);
  assert.equal(tomlParsed[0].name, 'github');

  const yamlParsed = mcp.parseYamlMcpServers(
    'mcp_servers:\n  context7:\n    url: https://mcp.context7.com/mcp\n    transport: http\n'
  );
  assert.equal(yamlParsed.length, 1);
  assert.equal(yamlParsed[0].name, 'context7');

  const jsonServers = mcp.extractJsonMcpServers(
    { mcpServers: { docs: { url: 'https://docs.example.com/mcp', type: 'http' } } },
    'Claude Code',
    '/fake/.claude.json',
    { harnessId: 'claude' }
  );
  assert.equal(jsonServers.length, 1);
  const groups = mcp.groupMcpServers(jsonServers, ['claude', 'codex']);
  assert.equal(groups.length, 1);
  assert.equal(groups[0].canonicalName, 'docs');
  assert.ok(groups[0].missingHarnesses.includes('codex'));
});

test('#148: rules.js, skills.js, hooks.js, lsps.js, preview.js & orchestrator contracts on isolated fixture', async () => {
  const tmp = makeTempDir('hm-148-eco-');
  try {
    const homeDir = path.join(tmp, 'home');
    const cwd = path.join(tmp, 'workspace');
    fs.mkdirSync(homeDir, { recursive: true });
    fs.mkdirSync(cwd, { recursive: true });

    // Rules fixture
    const claudeMd = path.join(cwd, 'CLAUDE.md');
    writeFileEnsure(claudeMd, '# Workspace Rules\nBe thorough.\n');

    // Skill fixture
    const skillFile = path.join(homeDir, '.agents', 'skills', 'demo-skill', 'SKILL.md');
    writeFileEnsure(
      skillFile,
      '---\nname: demo-skill\ndescription: A modularization test skill\nversion: 1.2.3\n---\n# Demo\n'
    );

    // Claude settings + auth fixture (for preview & hooks)
    const settingsFile = path.join(homeDir, '.claude', 'settings.json');
    writeFileEnsure(
      settingsFile,
      JSON.stringify({
        mcpServers: { remoteDocs: { url: 'https://docs.example.com/mcp' } },
        hooks: {
          PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'echo ok' }] }],
        },
      })
    );
    const credsFile = path.join(homeDir, '.claude', '.credentials.json');
    writeFileEnsure(credsFile, JSON.stringify({ secretToken: 'super-secret-value' }));

    // Submodule direct checks
    const foundRules = rules.scanRulesFiles({ homeDir, cwd });
    assert.ok(foundRules.some((r) => path.resolve(r.path) === path.resolve(claudeMd)));

    const fm = skills.parseSkillFrontmatter(fs.readFileSync(skillFile, 'utf8'), 'fallback');
    assert.equal(fm.name, 'demo-skill');
    assert.equal(fm.version, '1.2.3');

    const scannedSkills = skills.scanSkills({ home: homeDir, hermesHome: path.join(homeDir, '.hermes'), cwd });
    assert.equal(scannedSkills.length, 1);
    const resolved = skills.resolveSkillByQuery(scannedSkills, 'demo-skill');
    assert.equal(resolved.ok, true);
    assert.equal(resolved.skill?.name, 'demo-skill');

    const foundHooks = hooks.scanHooksAndPlugins({ homeDir, cwd });
    assert.ok(foundHooks.some((h) => h.harness === 'claude'));

    const extraDirs = lsps.getLspExtraBinDirs(homeDir);
    assert.ok(Array.isArray(extraDirs) && extraDirs.length > 0);
    const trustedSet = lsps.buildTrustedLspBinDirsSet(extraDirs);
    assert.ok(trustedSet instanceof Set);
    const scannedLsps = lsps.scanLsps({ homeDir, cwd, pathEnv: '', probeVersions: false });
    assert.ok(Array.isArray(scannedLsps));
    const probed = await lsps.probeLspVersionsAsync([], { homeDir, cwd });
    assert.deepEqual(probed, []);

    // Preview checks: auth redacted + config allowlisted
    const authPrev = preview.previewEcosystemItem({ kind: 'config', path: credsFile, isAuth: true });
    assert.equal(authPrev.protected, true);
    assert.ok(!authPrev.lines.join('\n').includes('super-secret-value'));

    const cfgPrev = preview.previewEcosystemItem({ kind: 'config', path: settingsFile });
    assert.equal(cfgPrev.ok, true);
    assert.equal(cfgPrev.protected, false);

    // Orchestrator sync + async checks
    const syncRes = ecosystem.scanEcosystem({ homeDir, cwd, pathEnv: '', probeVersions: false });
    assert.ok(Array.isArray(syncRes.configs) && syncRes.configs.length > 0);
    assert.equal(syncRes.skills.length, 1);
    assert.ok(syncRes.mcpServers.some((m) => m.name === 'remoteDocs'));
    assert.ok(syncRes.rules.some((r) => path.resolve(r.path) === path.resolve(claudeMd)));
    assert.ok(syncRes.hooks.some((h) => h.harness === 'claude'));

    const asyncRes = await ecosystem.scanEcosystemAsync({ homeDir, cwd, pathEnv: '', probeVersions: false });
    assert.equal(asyncRes.skills.length, 1);
    assert.ok(asyncRes.mcpServers.some((m) => m.name === 'remoteDocs'));
  } finally {
    cleanupDir(tmp);
  }
});
});

describe('refactor-148-tui-split', () => {
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..', '..');

const EXPECTED_TUI_EXPORTS = [
  'ALL_TABS',
  'TABS',
  'TAB_FILTERS',
  'TAB_SORTS',
  'buildDetailPopupPlainText',
  'buildFrameDiffPayload',
  'buildRedactedModalText',
  'buildScopedUpdateAllConfirm',
  'buildTerminalProgressSequence',
  'buildTerminalRestoreSequence',
  'buildTerminalTabTitle',
  'clearBatchSelection',
  'createAsyncRequestTracker',
  'createInitialTuiState',
  'createInputDemuxer',
  'createLatestSerialRunner',
  'dismissActiveModal',
  'formatSkillVersionTag',
  'getDesktopList',
  'getDiscoverList',
  'getDiscoverWslInstallCmd',
  'getDoctorItems',
  'getEcosystemRows',
  'getInstalledList',
  'getInstalledUnifiedList',
  'getListForTab',
  'getScopedUpdateTargets',
  'getSelectedBatchItems',
  'getVisibleTabs',
  'getWslFlatRows',
  'isBatchSelectableItem',
  'recordNoticeEntry',
  'renderFrame',
  'resolveSkillCopyVersionInfo',
  'resolveSkillDuplicateStatus',
  'runTui',
  'summarizeManualRefreshNotice',
  'syncSelectionForState',
  'toggleBatchSelectItem',
  'toggleBatchSelectVisibleOutdated',
  'verifyNoSymlinkedAncestors',
];

test('#148: src/tui.js preserves 100% of public exports identical to submodule implementations', () => {
  const actualExports = Object.keys(tui).sort();
  assert.deepEqual(actualExports, [...EXPECTED_TUI_EXPORTS].sort());

  // Existing submodule re-exports
  assert.strictEqual(tui.createInputDemuxer, tuiInput.createInputDemuxer);
  assert.strictEqual(tui.formatSkillVersionTag, tuiEcosystem.formatSkillVersionTag);
  assert.strictEqual(tui.resolveSkillDuplicateStatus, tuiEcosystem.resolveSkillDuplicateStatus);

  // src/tui/state.js re-exports
  const stateExports = [
    'ALL_TABS',
    'TABS',
    'TAB_FILTERS',
    'TAB_SORTS',
    'getVisibleTabs',
    'createAsyncRequestTracker',
    'createLatestSerialRunner',
    'createInitialTuiState',
    'recordNoticeEntry',
    'isBatchSelectableItem',
    'toggleBatchSelectItem',
    'clearBatchSelection',
    'buildScopedUpdateAllConfirm',
    'summarizeManualRefreshNotice',
    'verifyNoSymlinkedAncestors',
    'dismissActiveModal',
  ];
  for (const name of stateExports) {
    assert.strictEqual(tui[name], tuiState[name], `Expected tui.${name} === tuiState.${name}`);
  }

  // src/tui/lists.js re-exports
  const listExports = [
    'getInstalledList',
    'resolveSkillCopyVersionInfo',
    'getInstalledUnifiedList',
    'getDiscoverList',
    'getDiscoverWslInstallCmd',
    'getDoctorItems',
    'getWslFlatRows',
    'getDesktopList',
    'getEcosystemRows',
    'getSelectedBatchItems',
    'getScopedUpdateTargets',
    'toggleBatchSelectVisibleOutdated',
    'getListForTab',
    'syncSelectionForState',
  ];
  for (const name of listExports) {
    assert.strictEqual(tui[name], tuiLists[name], `Expected tui.${name} === tuiLists.${name}`);
  }

  // src/tui/render.js re-exports
  const renderExports = [
    'buildTerminalRestoreSequence',
    'buildFrameDiffPayload',
    'buildRedactedModalText',
    'buildDetailPopupPlainText',
    'buildTerminalTabTitle',
    'buildTerminalProgressSequence',
    'renderFrame',
  ];
  for (const name of renderExports) {
    assert.strictEqual(tui[name], tuiRender[name], `Expected tui.${name} === tuiRender.${name}`);
  }

  // Orchestrator entry point
  assert.equal(typeof tui.runTui, 'function');
  assert.equal(typeof tuiRenderPanels.buildMasterPanel, 'function');
  assert.equal(typeof tuiRenderPanels.buildInspectorPanel, 'function');
  assert.equal(typeof tuiRenderPanels.buildFooter, 'function');
});

test('#148: zero circular imports across src/tui.js and src/tui/*.js', () => {
  const tuiDir = path.join(REPO_ROOT, 'src', 'tui');
  const allFiles = [
    'src/tui.js',
    ...fs
      .readdirSync(tuiDir)
      .filter((f) => f.endsWith('.js'))
      .sort()
      .map((f) => `src/tui/${f}`),
  ];
  const fileSet = new Set(allFiles);
  const graph = new Map();

  for (const rel of allFiles) {
    const abs = path.join(REPO_ROOT, rel);
    const src = fs.readFileSync(abs, 'utf8');
    const deps = [];
    const re = /(?:import|export)\s+[^'"]*?from\s+['"](\.[^'"]+)['"]/g;
    let m;
    while ((m = re.exec(src)) !== null) {
      const target = path.relative(REPO_ROOT, path.resolve(path.dirname(abs), m[1])).replace(/\\/g, '/');
      if (fileSet.has(target)) deps.push(target);
    }
    graph.set(rel, [...new Set(deps)]);
  }

  const visiting = new Set();
  const visited = new Set();
  const cycles = [];

  function dfs(node, stack) {
    visiting.add(node);
    for (const dep of graph.get(node) || []) {
      if (visiting.has(dep)) {
        cycles.push([...stack, dep].join(' -> '));
      } else if (!visited.has(dep)) {
        dfs(dep, [...stack, dep]);
      }
    }
    visiting.delete(node);
    visited.add(node);
  }

  for (const rel of allFiles) {
    if (!visited.has(rel)) dfs(rel, [rel]);
  }

  assert.deepEqual(cycles, [], `Circular imports detected: ${cycles.join('; ')}`);
});

test('#148: extracted pure list & render modules have zero static fs/subprocess imports and zero runtime fs I/O', () => {
  const pureFiles = ['src/tui/lists.js', 'src/tui/render-panels.js', 'src/tui/render.js'];
  for (const rel of pureFiles) {
    const src = fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');
    assert.doesNotMatch(
      src,
      /\bfrom\s+['"](?:node:)?(?:fs|fs\/promises|child_process)['"]/,
      `${rel} must remain pure and never import fs or child_process`
    );
  }

  const state = tuiState.createInitialTuiState({
    sessionUiOverrides: { viewMode: 'full' },
    harnesses: [
      {
        id: 'codex',
        name: 'OpenAI Codex',
        installed: true,
        installedVersion: '0.20.0',
        latestVersion: '0.21.0',
        updateStatus: 'outdated',
        source: 'npm',
        activePath: '/usr/local/bin/codex',
        inPath: true,
        health: 'ok',
        duplicates: [],
      },
    ],
    ecosystem: {
      configs: [],
      mcpServers: [],
      mcpGroups: [],
      skills: [
        {
          name: 'demo-skill',
          harnesses: ['codex'],
          paths: ['/fake/skills/demo-skill/SKILL.md'],
          version: '1.0.0',
          copyVersions: { '/fake/skills/demo-skill/SKILL.md': '1.0.0' },
        },
      ],
      lsps: [],
      rules: [],
      hooks: [],
    },
    discoverCatalog: [
      {
        id: 'demo-tool',
        name: 'Demo Tool',
        kind: 'cli',
        installed: false,
        description: 'Pure render test item',
      },
    ],
    doctorDiagnostics: { items: [], counts: { error: 0, warn: 0, info: 0 } },
  });

  const watchedFns = [
    'existsSync',
    'readFileSync',
    'statSync',
    'lstatSync',
    'readdirSync',
    'realpathSync',
    'accessSync',
  ];
  const originals = new Map();
  const fsCalls = [];
  for (const fn of watchedFns) {
    originals.set(fn, fs[fn]);
    fs[fn] = (...args) => {
      fsCalls.push(`${fn}(${String(args[0] ?? '')})`);
      return originals.get(fn).apply(fs, args);
    };
  }

  try {
    tuiLists.resolveSkillCopyVersionInfo(state.ecosystem.skills[0]);
    tuiLists.getInstalledUnifiedList(state);
    const visibleTabs = tuiState.getVisibleTabs(state);
    assert.deepEqual(
      visibleTabs.map((t) => t.id),
      ['installed', 'discover', 'doctor', 'ecosystem'],
      'Render purity test must exercise all 4 tabs in Full View'
    );
    const visitedTabIds = [];
    for (let tab = 0; tab < visibleTabs.length; tab++) {
      state.tab = tab;
      visitedTabIds.push(visibleTabs[tab].id);
      tuiLists.getListForTab(state, tab);
      const frame = tuiRender.renderFrame(state, 110, 30);
      assert.equal(typeof frame, 'string');
      assert.ok(frame.length > 0);
      tuiRender.buildFrameDiffPayload(null, frame, 110, 30);
    }
    assert.deepEqual(visitedTabIds, ['installed', 'discover', 'doctor', 'ecosystem']);
    state.tab = 0;
    tuiRender.buildDetailPopupPlainText(state);
    tuiRender.buildTerminalTabTitle(state);
    tuiRender.buildTerminalProgressSequence(state);
  } finally {
    for (const [fn, orig] of originals.entries()) {
      fs[fn] = orig;
    }
  }

  assert.deepEqual(fsCalls, [], `Pure render/list modules performed fs I/O: ${fsCalls.join(', ')}`);
});
});

describe('refactor-168-dedupe', () => {
function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function cleanupDir(dir) {
  try {
    rmTemp(dir);
  } catch {}
}

function writeFileEnsure(filePath, content, mode = undefined) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, 'utf8');
  if (mode !== undefined && !IS_WIN) {
    fs.chmodSync(filePath, mode);
  }
}

function createMockSpawnEmitter(stdoutText, exitCode = 0, delayMs = 0) {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.stdout.destroy = () => {};
  child.stderr.destroy = () => {};
  child.killed = false;
  child.kill = () => {
    child.killed = true;
  };
  const emit = () => {
    if (child.killed) return;
    if (stdoutText) child.stdout.emit('data', Buffer.from(stdoutText, 'utf8'));
    child.emit('close', exitCode, null);
  };
  if (delayMs > 0) {
    const t = setTimeout(emit, delayMs);
    t.unref?.();
  } else {
    queueMicrotask(emit);
  }
  return child;
}

function createHangingSpawnEmitter(t) {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.stdout.destroy = () => {};
  child.stderr.destroy = () => {};
  child.killed = false;
  // Hold a referenced event-loop handle like a real live child process so Node 22
  // does not cancel the test while probeLspBinaryVersionAsync()'s unref'd timer waits.
  const keepAlive = setTimeout(() => {}, 60_000);
  const release = () => {
    clearTimeout(keepAlive);
  };
  t?.after?.(release);
  child.kill = () => {
    child.killed = true;
    release();
  };
  return child;
}

function createSyntheticPeX64(filePath) {
  const buf = Buffer.alloc(0x100, 0);
  buf[0] = 0x4d; // 'M'
  buf[1] = 0x5a; // 'Z'
  buf.writeUInt32LE(0x80, 0x3c);
  buf[0x80] = 0x50; // 'P'
  buf[0x81] = 0x45; // 'E'
  buf[0x82] = 0x00;
  buf[0x83] = 0x00;
  buf.writeUInt16LE(0x8664, 0x84); // IMAGE_FILE_MACHINE_AMD64
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, buf);
}

function createSyntheticElfX64(filePath) {
  const buf = Buffer.alloc(64, 0);
  buf[0] = 0x7f;
  buf[1] = 0x45; // 'E'
  buf[2] = 0x4c; // 'L'
  buf[3] = 0x46; // 'F'
  buf[4] = 2; // 64-bit
  buf[5] = 1; // little-endian
  buf.writeUInt16LE(0x003e, 18); // EM_X86_64
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, buf);
  if (!IS_WIN) fs.chmodSync(filePath, 0o755);
}

function createSyntheticMachOX64(filePath) {
  const buf = Buffer.alloc(32, 0);
  buf.writeUInt32LE(0xfeedfacf, 0); // MH_MAGIC_64 (little-endian)
  buf.writeUInt32LE(0x01000007, 4); // CPU_TYPE_X86_64
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, buf);
  if (!IS_WIN) fs.chmodSync(filePath, 0o755);
}

function createSyntheticNativeX64(filePath) {
  if (IS_WIN) {
    createSyntheticPeX64(filePath);
  } else if (process.platform === 'darwin') {
    createSyntheticMachOX64(filePath);
  } else {
    createSyntheticElfX64(filePath);
  }
}

// ── 1. resolveUtilityProbeInvocation & sync/async utility version probe parity ──

test('#1308: PowerShell probes reject bare and batch hosts and accept an absolute pwsh.exe', async (t) => {
  const dir = makeTempDir('hm-probe-1308-');
  t.after(() => cleanupDir(dir));
  const script = path.join(dir, 'example tool.ps1');
  const env = { PATH: dir, SystemRoot: 'relative' };
  writeFileEnsure(script, '');
  const exe = path.join(dir, 'pwsh.exe');
  const args = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script, '--version'];
  for (const host of [null, 'pwsh.cmd', 'pwsh.exe']) {
    if (host) writeFileEnsure(path.join(dir, host), '');
    const accepted = IS_WIN && host === 'pwsh.exe';
    assert.deepEqual(resolveLiveProbeCommand(script, env, 'win32'), accepted ? { cmd: exe, args } : null);
    if (!IS_WIN) continue;
    assert.deepEqual(resolveUtilityProbeInvocation(script, { env }),
      accepted ? { runCmd: exe, runArgs: args, windowsVerbatimArguments: false } : null);
    const calls = [];
    await probeLspVersionsAsync([{ path: script, command: 'example' }], {
      env, allowUntrustedProbes: true, useVersionCache: false,
      spawn(cmd, argv) {
        calls.push([cmd, argv]);
        return createMockSpawnEmitter('example 1.2.3');
      },
    });
    assert.deepEqual(calls, accepted ? [[exe, args]] : []);
  }
});

test('#168-1: resolveUtilityProbeInvocation validates paths and shares invocation logic between sync and async probes', async () => {
  assert.equal(resolveUtilityProbeInvocation(''), null);
  assert.equal(resolveUtilityProbeInvocation(null), null);
  assert.equal(resolveUtilityProbeInvocation('C:\\bin\\bad\ntool.exe'), null);
  assert.equal(resolveUtilityProbeInvocation('/usr/bin/bad\x00tool'), null);

  const root = makeTempDir('hm-168-probe-inv-');
  try {
    const homeDir = path.join(root, 'home');
    const binDir = path.join(root, 'bin');
    const cwdDir = path.join(root, 'cwd');
    fs.mkdirSync(homeDir, { recursive: true });
    fs.mkdirSync(binDir, { recursive: true });
    fs.mkdirSync(cwdDir, { recursive: true });

    const binName = IS_WIN ? 'myutil.cmd' : 'myutil';
    const binPath = path.join(binDir, binName);
    if (IS_WIN) {
      writeFileEnsure(binPath, '@echo off\r\necho myutil 2.3.4\r\n');
    } else {
      writeFileEnsure(binPath, '#!/bin/sh\necho myutil 2.3.4\n', 0o755);
    }

    const directSpec = resolveUtilityProbeInvocation(binPath, { versionArgs: ['--version'] });
    assert.ok(directSpec, 'expected a valid invocation spec');
    if (IS_WIN) {
      assert.equal(directSpec.windowsVerbatimArguments, true);
      assert.ok(path.isAbsolute(directSpec.runCmd), 'Windows cmd.exe path must be absolute');
    } else {
      assert.equal(directSpec.runCmd, binPath);
      assert.deepEqual(directSpec.runArgs, ['--version']);
      assert.equal(directSpec.windowsVerbatimArguments, false);
    }

    if (IS_WIN) {
      // Also verify .ps1 and npm node shim handling
      const ps1Path = path.join(binDir, 'tool.ps1');
      writeFileEnsure(ps1Path, 'Write-Output "1.0.0"\r\n');
      const psSpec = resolveUtilityProbeInvocation(ps1Path, { versionArgs: ['--version'] });
      assert.ok(psSpec);
      assert.ok(path.isAbsolute(psSpec.runCmd));
      assert.ok(psSpec.runArgs.includes('-File'));
      assert.ok(psSpec.runArgs.includes(ps1Path));
      assert.equal(psSpec.windowsVerbatimArguments, false);

      const shimDir = path.join(root, 'npm-bin');
      const cliJs = path.join(shimDir, 'node_modules', 'demo-cli', 'bin', 'cli.js');
      writeFileEnsure(cliJs, 'console.log("3.1.0");\n');
      const npmCmd = path.join(shimDir, 'demo-cli.cmd');
      writeFileEnsure(
        npmCmd,
        '@ECHO off\r\nnode "%~dp0\\node_modules\\demo-cli\\bin\\cli.js" %*\r\n'
      );
      const shimSpec = resolveUtilityProbeInvocation(npmCmd, { versionArgs: ['--version'] });
      assert.ok(shimSpec);
      assert.equal(shimSpec.runCmd, process.execPath);
      assert.deepEqual(shimSpec.runArgs, [cliJs, '--version']);
      assert.equal(shimSpec.windowsVerbatimArguments, false);
    }

    const registry = {
      utilities: [{ id: 'util-demo', name: 'Demo', checkCmd: 'myutil' }],
    };

    const syncCalls = [];
    const syncRes = scanInstalledUtilities({
      registry,
      homeDir,
      cwd: cwdDir,
      allowCwdPath: true,
      pathEnv: binDir,
      probeVersions: true,
      allowUntrustedProbes: true,
      useVersionCache: false,
      spawnSync: (cmd, args, opts) => {
        syncCalls.push({ cmd, args: [...args], windowsVerbatimArguments: opts.windowsVerbatimArguments, shell: opts.shell });
        return { status: 0, stdout: 'myutil 2.3.4\n', stderr: '', error: null, signal: null };
      },
    });

    const asyncCalls = [];
    const asyncRes = await scanInstalledUtilitiesAsync({
      registry,
      homeDir,
      cwd: cwdDir,
      allowCwdPath: true,
      pathEnv: binDir,
      probeVersions: true,
      allowUntrustedProbes: true,
      useVersionCache: false,
      spawn: (cmd, args, opts) => {
        asyncCalls.push({ cmd, args: [...args], windowsVerbatimArguments: opts.windowsVerbatimArguments, shell: opts.shell });
        return createMockSpawnEmitter('myutil 2.3.4\n', 0);
      },
    });

    assert.equal(syncRes[0].version, '2.3.4');
    assert.equal(asyncRes[0].version, '2.3.4');
    assert.equal(syncCalls.length, 1);
    assert.equal(asyncCalls.length, 1);
    assert.deepEqual(syncCalls[0], asyncCalls[0]);
    assert.equal(syncCalls[0].shell, false);
  } finally {
    cleanupDir(root);
  }
});

// ── 2. buildUtilityScanContext shared between sync and async utility scans ──

test('#168-2: buildUtilityScanContext produces shared isolated setup for sync and async scans', async () => {
  const root = makeTempDir('hm-168-scan-ctx-');
  try {
    const homeDir = path.join(root, 'home');
    const appDataDir = path.join(root, 'appdata');
    const safeBin = path.join(root, 'safe-bin');
    const checkoutDir = path.join(root, 'repo');
    const checkoutBin = path.join(checkoutDir, 'bin');
    fs.mkdirSync(path.join(checkoutDir, '.git'), { recursive: true });
    fs.mkdirSync(checkoutBin, { recursive: true });
    fs.mkdirSync(homeDir, { recursive: true });
    fs.mkdirSync(appDataDir, { recursive: true });
    fs.mkdirSync(safeBin, { recursive: true });

    const localBin = path.join(homeDir, '.local', 'bin');
    fs.mkdirSync(localBin, { recursive: true });

    const pathEnv = [safeBin, checkoutBin, localBin].join(path.delimiter);
    const ctx = buildUtilityScanContext({
      homeDir,
      appDataDir,
      cwd: checkoutDir,
      pathEnv,
      env: { PATH: pathEnv },
    });

    assert.equal(ctx.homeDir, homeDir);
    assert.equal(ctx.rawAppData, appDataDir);
    assert.equal(ctx.npmBinDir, path.join(appDataDir, 'npm'));
    // localBin is already on PATH so it must not be duplicated in wellKnownDirs
    assert.equal(
      ctx.wellKnownDirs.some((d) => normalizeFsPath(d) === normalizeFsPath(localBin)),
      false
    );
    // checkoutBin is inside excluded git root so it must not appear in safeProbeDirs
    assert.equal(
      ctx.safeProbeDirs.some((d) => normalizeFsPath(d) === normalizeFsPath(checkoutBin)),
      false
    );
    assert.ok(ctx.safeProbeDirs.some((d) => normalizeFsPath(d) === normalizeFsPath(safeBin)));

    // Place a binary in checkoutBin and one in safeBin; verify sync & async behave identically
    const safeName = IS_WIN ? 'goodtool.cmd' : 'goodtool';
    const badName = IS_WIN ? 'repotool.cmd' : 'repotool';
    writeFileEnsure(path.join(safeBin, safeName), IS_WIN ? '@echo off\r\n' : '#!/bin/sh\n', 0o755);
    writeFileEnsure(path.join(checkoutBin, badName), IS_WIN ? '@echo off\r\n' : '#!/bin/sh\n', 0o755);

    const registry = {
      utilities: [
        { id: 'u-good', name: 'Good', checkCmd: 'goodtool' },
        { id: 'u-repo', name: 'Repo', checkCmd: 'repotool' },
      ],
    };

    const probedSync = [];
    const syncOut = scanInstalledUtilities({
      registry,
      homeDir,
      appDataDir,
      cwd: checkoutDir,
      pathEnv,
      allowUntrustedProbes: true,
      useVersionCache: false,
      spawnSync: (cmd, args) => {
        probedSync.push(`${cmd} ${args.join(' ')}`);
        return { status: 0, stdout: '1.2.3\n', stderr: '', error: null, signal: null };
      },
    });

    const probedAsync = [];
    const asyncOut = await scanInstalledUtilitiesAsync({
      registry,
      homeDir,
      appDataDir,
      cwd: checkoutDir,
      pathEnv,
      allowUntrustedProbes: true,
      useVersionCache: false,
      spawn: (cmd, args) => {
        probedAsync.push(`${cmd} ${args.join(' ')}`);
        return createMockSpawnEmitter('1.2.3\n', 0);
      },
    });

    assert.deepEqual(syncOut, asyncOut);
    assert.equal(syncOut.find((u) => u.id === 'u-good')?.version, '1.2.3');
    assert.equal(syncOut.find((u) => u.id === 'u-repo')?.version, null);
    assert.equal(probedSync.length, 1);
    assert.equal(probedAsync.length, 1);
  } finally {
    cleanupDir(root);
  }
});

// ── 3. classifyScriptRuntimeArch, buildArchNote & buildFixArchAction deduplication ──

test('#168-3: classifyScriptRuntimeArch powers consistent arch notes and fix actions for js/* and py/*', () => {
  const root = makeTempDir('hm-168-arch-interp-');
  try {
    assert.equal(classifyScriptRuntimeArch({ activePath: path.join(root, 'missing', 'foo') }, { arch: 'x64', hostArch: 'arm64', mismatch: true }), null);

    // Managed pure-JS npm package (uninspected -> Node.js managed path)
    const npmItem = { id: 'demo', activePath: path.join(root, 'missing', 'demo'), source: 'npm (@demo/cli)' };
    const jsEval = { arch: 'js/x64', hostArch: 'arm64', status: 'emulated', mismatch: true };
    const npmRt = classifyScriptRuntimeArch(npmItem, jsEval);
    assert.equal(npmRt.family, 'js');
    assert.equal(npmRt.runtimeLabel, 'Node.js');
    assert.equal(npmRt.confirmedInspected, false);
    assert.equal(npmRt.isManagedPureJsNode, true);
    assert.match(buildArchNote(npmItem, jsEval, npmRt), /Pure-JS CLI runs on x64 Node\.js under emulation on a arm64 host/);
    const npmFix = buildFixArchAction(npmItem, jsEval);
    assert.equal(npmFix.label, 'Switch to native arm64 Node.js runtime');
    assert.match(npmFix.note, /Pure-JS CLI runs on x64 Node\.js under emulation on arm64/);

    // Inferred generic JS script
    const genericJsItem = { id: 'demo2', activePath: path.join(root, 'missing', 'script'), source: 'PATH' };
    const genericJsRt = classifyScriptRuntimeArch(genericJsItem, jsEval);
    assert.equal(genericJsRt.family, 'js');
    assert.equal(genericJsRt.runtimeLabel, 'JavaScript');
    assert.equal(genericJsRt.confirmedInspected, false);
    assert.equal(genericJsRt.isManagedPureJsNode, false);
    assert.match(buildArchNote(genericJsItem, jsEval, genericJsRt), /Script runtime arch \(x64\) was inferred/);
    const genericJsFix = buildFixArchAction(genericJsItem, jsEval);
    assert.equal(genericJsFix.label, 'Verify native arm64 JavaScript runtime');

    // Inferred Python script
    const pyItem = { id: 'aider', activePath: path.join(root, 'missing', 'aider'), source: 'pipx' };
    const pyEval = { arch: 'py/x64', hostArch: 'arm64', status: 'emulated', mismatch: true };
    const pyRt = classifyScriptRuntimeArch(pyItem, pyEval);
    assert.equal(pyRt.family, 'py');
    assert.equal(pyRt.runtimeLabel, 'Python');
    assert.equal(pyRt.confirmedInspected, false);
    assert.match(buildArchNote(pyItem, pyEval, pyRt), /Python runtime arch \(x64\) was inferred/);
    const pyFix = buildFixArchAction(pyItem, pyEval);
    assert.equal(pyFix.label, 'Verify native arm64 Python runtime');

    // Inspected explicit Bun shebang pointing to synthetic x64 binary
    const fakeBun = path.join(root, IS_WIN ? 'bun.exe' : 'bun');
    createSyntheticNativeX64(fakeBun);
    const bunScript = path.join(root, 'mycli');
    writeFileEnsure(bunScript, '#!/usr/bin/env bun\nconsole.log("hi");\n', 0o755);
    const bunItem = { id: 'bun-cli', activePath: bunScript, source: 'bun global' };
    const bunRt = classifyScriptRuntimeArch(bunItem, jsEval, { pathDirs: [root] });
    assert.equal(bunRt.family, 'js');
    assert.equal(bunRt.runtimeLabel, 'Bun');
    assert.equal(bunRt.confirmedInspected, true);
    assert.equal(bunRt.interp.runtimePath, fakeBun);
    assert.match(buildArchNote(bunItem, jsEval, bunRt), /Bun script runs on x64 Bun/);
    const bunFix = buildFixArchAction(bunItem, jsEval, { pathDirs: [root] });
    assert.equal(bunFix.label, 'Switch to native arm64 Bun runtime');
    assert.match(bunFix.note, /Bun script runs on x64 Bun/);

    // Non-script archNote branches
    assert.equal(buildArchNote(npmItem, { arch: 'arm64', hostArch: 'arm64', status: 'native', mismatch: false }), null);
    assert.match(
      buildArchNote(npmItem, { arch: 'x64', hostArch: 'arm64', status: 'incompatible', mismatch: true }),
      /incompatible with this arm64 host/
    );
    assert.equal(
      buildArchNote(
        { arm64NativeStatus: 'x64-only', arm64Note: 'Custom x64-only note' },
        { arch: 'x64', hostArch: 'arm64', status: 'emulated', mismatch: true }
      ),
      'Custom x64-only note'
    );
    assert.match(
      buildArchNote({ id: 'native' }, { arch: 'x64', hostArch: 'arm64', status: 'emulated', mismatch: true }),
      /Installed binary is x64 on a arm64 host \(running emulated\)/
    );
  } finally {
    cleanupDir(root);
  }
});

// ── 4. Shared LSP trusted bin dirs & probeDeadlineMs enforcement in probeLspVersionsAsync ──

test('#168-4: scanLsps and probeLspVersionsAsync share trusted bin dirs and enforce probeDeadlineMs', async (t) => {
  const root = makeTempDir('hm-168-lsp-deadline-');
  try {
    const homeDir = path.join(root, 'home');
    const cwdDir = path.join(root, 'cwd');
    const cargoBin = path.join(homeDir, '.cargo', 'bin');
    fs.mkdirSync(cargoBin, { recursive: true });
    fs.mkdirSync(cwdDir, { recursive: true });

    const extraDirs = getLspExtraBinDirs(homeDir);
    assert.ok(extraDirs.some((d) => normalizeFsPath(d) === normalizeFsPath(cargoBin)));

    const checkoutDir = path.join(root, 'checkout');
    fs.mkdirSync(checkoutDir, { recursive: true });
    const trustedSet = buildTrustedLspBinDirsSet([cargoBin, checkoutDir], [checkoutDir]);
    assert.equal(trustedSet.has(normalizeFsPath(cargoBin)), true);
    assert.equal(trustedSet.has(normalizeFsPath(checkoutDir)), false);

    // Place two trusted bundled LSPs (gopls, rust-analyzer) inside ~/.cargo/bin (off PATH)
    const bin1 = path.join(cargoBin, IS_WIN ? 'gopls.cmd' : 'gopls');
    const bin2 = path.join(cargoBin, IS_WIN ? 'rust-analyzer.cmd' : 'rust-analyzer');
    writeFileEnsure(bin1, IS_WIN ? '@echo off\r\n' : '#!/bin/sh\n', 0o755);
    writeFileEnsure(bin2, IS_WIN ? '@echo off\r\n' : '#!/bin/sh\n', 0o755);

    const registry = {
      lsps: [
        { id: 'lsp-gopls', name: 'gopls', checkCmd: 'gopls', language: 'Go' },
        { id: 'lsp-ra', name: 'rust-analyzer', checkCmd: 'rust-analyzer', language: 'Rust' },
      ],
    };

    // 4a. Discover off-PATH in ~/.cargo/bin and verify probeLspVersionsAsync trusts it without allowUntrustedProbes
    const discovered = scanLsps({
      registry,
      pathEnv: '',
      homeDir,
      cwd: cwdDir,
      allowCwdPath: true,
      opencodeConfigPath: path.join(homeDir, 'missing.json'),
      probeVersions: false,
      useVersionCache: false,
    });
    assert.equal(discovered.length, 2);

    // 4b. Already-expired deadline -> 0 spawns, sets undefined versions to null
    let expiredSpawns = 0;
    const expiredTargets = discovered.map((r) => ({ ...r, version: undefined }));
    await probeLspVersionsAsync(expiredTargets, {
      pathEnv: '',
      homeDir,
      cwd: cwdDir,
      allowCwdPath: true,
      useVersionCache: false,
      _probeDeadlineMs: Date.now() - 50,
      spawn: () => {
        expiredSpawns += 1;
        return createMockSpawnEmitter('1.0.0\n', 0);
      },
    });
    assert.equal(expiredSpawns, 0, 'expired deadline must spawn 0 probes');
    assert.equal(expiredTargets[0].version, null);
    assert.equal(expiredTargets[1].version, null);

    // 4c. Tight deadline across 2 sequential probes (concurrency: 1) driven by controlled clock:
    // First probe hangs -> killed cleanly when deadline expires; clock advances past deadline
    // during/after first spawn so second queued probe is deterministically skipped regardless of load.
    const spawnedChildren = [];
    const tightTargets = discovered.map((r) => ({ ...r, version: undefined }));
    let fakeNow = 10_000;
    const deadlineAt = fakeNow + 40;
    const startedAt = Date.now();
    await probeLspVersionsAsync(tightTargets, {
      pathEnv: '',
      homeDir,
      cwd: cwdDir,
      allowCwdPath: true,
      concurrency: 1,
      versionTimeoutMs: 5000,
      probeDeadlineMs: deadlineAt,
      _now: () => fakeNow,
      useVersionCache: false,
      spawn: () => {
        const child = createHangingSpawnEmitter(t);
        spawnedChildren.push(child);
        fakeNow = deadlineAt + 100;
        return child;
      },
    });
    const elapsedMs = Date.now() - startedAt;
    assert.equal(spawnedChildren.length, 1, 'second queued LSP must not spawn after deadline elapses');
    assert.equal(spawnedChildren[0].killed, true, 'first hanging LSP probe must be terminated at deadline');
    assert.ok(elapsedMs < 2000, `probeLspVersionsAsync should finish near deadline (elapsed=${elapsedMs}ms)`);
    assert.equal(tightTargets[0].version, null);
    assert.equal(tightTargets[1].version, null);

    // 4d. Both trusted ~/.cargo/bin LSPs probe successfully when within budget (without allowUntrustedProbes)
    let fastSpawns = 0;
    const partialTargets = discovered.map((r) => ({ ...r, version: undefined }));
    await probeLspVersionsAsync(partialTargets, {
      pathEnv: '',
      homeDir,
      cwd: cwdDir,
      allowCwdPath: true,
      concurrency: 1,
      versionTimeoutMs: 5000,
      _probeDeadlineMs: Date.now() + 5000,
      useVersionCache: false,
      spawn: () => {
        fastSpawns += 1;
        return createMockSpawnEmitter(fastSpawns === 1 ? 'gopls 0.18.2\n' : 'rust-analyzer 1.85.0\n', 0);
      },
    });
    assert.equal(fastSpawns, 2, 'trusted ~/.cargo/bin LSPs must both probe when within budget');
    assert.equal(partialTargets[0].version, '0.18.2');
    assert.equal(partialTargets[1].version, '1.85.0');
  } finally {
    cleanupDir(root);
  }
});

// ── 5. Shared getReadNonBlockFlags helper exported from src/arch.js ──

test('#168-5: getReadNonBlockFlags merges O_RDONLY and O_NONBLOCK from fsOps or node:fs fallback', () => {
  const expectedDefault = (fs.constants?.O_RDONLY || 0) | (fs.constants?.O_NONBLOCK || 0);
  assert.equal(getReadNonBlockFlags(), expectedDefault);
  assert.equal(getReadNonBlockFlags(fs), expectedDefault);
  assert.equal(
    getReadNonBlockFlags({ constants: { O_RDONLY: 0x04, O_NONBLOCK: 0x800 } }),
    0x804
  );
  assert.equal(
    getReadNonBlockFlags({ constants: {} }),
    expectedDefault
  );
  assert.equal(
    getReadNonBlockFlags({}),
    expectedDefault
  );
});
});

describe('refactor-271-doctor-tui-modularize', () => {
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..', '..');

// Public surface of src/doctor.js before the #271 split (v2.9.1). The barrel must keep it byte-for-byte.
const EXPECTED_DOCTOR_EXPORTS = [
  'CLAUDE_IMPORT_MAX_HOPS',
  'CLAUDE_MD_MAX_BYTES',
  'CLAUDE_MD_WARN_LINES',
  'CLAUDE_MEMORY_MAX_BYTES',
  'CLAUDE_MEMORY_MAX_LINES',
  'CLAUDE_SUB_RULE_MAX_CHARS',
  'CORE_TOOLCHAINS',
  'DEFAULT_CACHE_BLOAT_BYTES',
  'DEFAULT_CODEX_PROJECT_DOC_MAX_BYTES',
  'DEFAULT_CODEX_TURN_DIFF_REF_WARN_COUNT',
  'DEFAULT_STATE_BLOAT_ERROR_BYTES',
  'DEFAULT_STATE_BLOAT_WARN_BYTES',
  'DOCTOR_KIND_META',
  'FIX_TIER_BY_KIND',
  'KIND_RANK',
  'MAX_CONFIG_VALIDATION_BYTES',
  'PROVIDER_OVERRIDE_ENV_VARS',
  'SKILL_MD_BODY_MAX_LINES',
  'STANDARD_AUTH_ENV_VARS',
  'TIER3_FILE_BACKED_PREVIEW_KINDS',
  'TIER3_STANDARDIZED_KINDS',
  'attachLiveProbeResults',
  'buildCleanupCommandsForInstall',
  'buildDoctorReport',
  'buildRedactedDoctorHandoffPrompt',
  'buildRedactedDoctorPreview',
  'buildTier3RemediationSteps',
  'checkAuthPresence',
  'checkCacheAndLocks',
  'checkConfigSecurity',
  'checkEcosystemHealth',
  'checkHmInstallHygiene',
  'checkInstructionAndRulesHygiene',
  'checkNpmAllowScriptsHygiene',
  'checkPathAndToolchains',
  'deriveNpmGlobalPackageAndPrefix',
  'deriveVerifiedBrewBinary',
  'detectCloudSyncProvider',
  'detectInstallModeNonblocking',
  'getBatchNativeDoctorTargets',
  'getDoctorKindCategory',
  'getDoctorKindRank',
  'getFixTierBadge',
  'getFixTierForKind',
  'getItemFixTier',
  'getTier3RemediationContract',
  'hasVerifiedReleaseMarkerNonblocking',
  'isMacCryptexPath',
  'isOwnedPosixWrapperContent',
  'isOwnedWindowsShimFile',
  'isReleaseDirSafeForRecursiveCleanup',
  'isTrustedStaleLockPath',
  'isWslUncPath',
  'redactReportText',
  'runDoctorDiagnostics',
  'stripJsoncComments',
  'summarizeFixTiers',
  'validateConfigSyntax',
  'validateTomlSyntax',
  'validateYamlSyntax',
];

// Public keys (and key order) returned by createTuiActions before the #271 split.
const EXPECTED_ACTION_KEYS = [
  'buildModalBundle',
  'buildTextModalBundle',
  'buildModalTroubleshootContext',
  'buildTextModalTroubleshootContext',
  'openTroubleshootAgentPicker',
  'openDedupePicker',
  'openHmShadowedPicker', 'openPathShadowModal', 'runPathShadowOption', 'openSkillDriftModal', 'runSkillDriftOption', 'shellProfileDiff', 'shellProfileHistory', 'shellProfileRestore',
  'openReleaseNotesModal',
  'openSessionsMenu',
  'showErrorDetails',
  'inspectMultiCopyEntries',
  'getMultiCopyEntries',
  'summarizeCompanionDiff',
  'buildDiffModalForItem',
  'buildInstalledEcoPreviewItem',
  'openSkillInDoctor',
  'previewEcosystemItem',
  'previewDoctorMetadataModal',
  'previewDoctorItem',
  'askAgentForDoctorItem',
  'confirmFixArch',
  'confirmAddDirToPath',
  'confirmAddToPath',
  'jumpToDiscoverForInstall',
  'confirmRemoveSkillCopy',
  'validateSafeStaleLockPath',
  'confirmRemoveStaleLock',
  'confirmPruneHarnessCache',
  'confirmApplyDoctorItemFix',
  'confirmFixAllSafeAutoDoctorItems',
  'runBatchNativeDoctors',
  'copyRedactedDoctorReport',
  'openDoctorFixAuditModal',
  'toggleDoctorBatchSelectCurrent',
  'toggleDoctorBatchSelectAllFixable',
  'openDoctorBatchGroupPicker',
  'confirmApplySelectedDoctorBatch',
  'exportDoctorBundleAction',
  'openDoctorExportBundleMenu',
  'confirmInstallDiscoverItem',
  'confirmUninstallItem',
  'confirmInstallDiscoverInWsl',
  'toggleDesktopDetection',
  'scanTargetWslDistro',
  'confirmStopWsl',
  'confirmSelfUpdate',
  'openThemeSelector',
  'openSettingsModal',
  'openWelcomeModal',
  'openAdvisorModal',
  'getAdvisorCallbacks',
  'dismissAdvisorNoticeAction',
  'scrollDetailPopup',
  'openDetailPopup',
  'copySelectedItemPrimaryTarget',
  'openCommandPalette',
  'openNoticesModal',
  'openBackupsModal',
  'openCompareModal',
  'loadCompareTarget',
  'refreshCompareModal',
  'exportCompareModalManifest',
  'confirmApplyCompareSelection',
  'createManualBackupAction',
  'toggleBackupPinAction',
  'openBackupSnapshotFiles',
  'openBackupFileDiff',
  'confirmRestoreBackup',
  'startBackupNotePrompt',
  'startBackupExportPrompt',
  'cancelBackupPrompt',
  'submitBackupExportAction',
  'confirmDeleteBackup',
  'confirmPruneBackups',
  'hydrateTimelineDeltas',
  'refreshActiveDiffPreview',
  'loadSnapshotPreview',
  'stepBackupSnapshotAction',
  'cycleTimelineFilterAction',
  'toggleChangedOnlyAction',
  'toggleDiffModeAction',
  'toggleCompareMarkAction',
  'openFileHistoryAction',
  'refreshHistoryDiffPreview',
  'jumpFileChangeAction',
  'undoLatestPreOpAction',
  'toggleBatchSelectCurrent',
  'confirmBatchUpdateInstalled',
  'confirmBatchInstallDiscover',
  'previewThemeIndex',
  'saveSelectedTheme',
  'cancelThemeSelector',
  'normalizeSectionFilter',
  'switchToTab',
  'toggleViewModeAction',
  'toggleDensityAction',
  'toggleReducedMotionAction',
  'cycleIconModeAction',
  'getWelcomeCallbacks',
  'toggleMouseAction',
  'getSettingsCallbacks',
  'getCommandPaletteActions',
  'refreshLiveMuxPanes',
  'focusSelectedMuxPane',
  'peekSelectedMuxPane',
  'launchHarnessItem',
  'openAboutModal',
  'runAboutAction',
  'openAboutLink',
  'confirmCaptureReproBundle',
  'runReproBundleCaptureAsync',
];

const DOCTOR_SUBMODULE_HOME = {
  validateConfigSyntax: 'syntax.js',
  validateTomlSyntax: 'toml.js',
  validateYamlSyntax: 'yaml.js',
  checkEcosystemHealth: 'ecosystem-health.js',
  checkCacheAndLocks: 'locks-cache.js',
  isTrustedStaleLockPath: 'locks-cache.js',
  checkPathAndToolchains: 'toolchains.js',
  checkHmInstallHygiene: 'installs.js',
  buildCleanupCommandsForInstall: 'install-cleanup.js',
  isOwnedWindowsShimFile: 'install-inspect.js',
  checkAuthPresence: 'auth.js',
  checkConfigSecurity: 'security.js',
  checkInstructionAndRulesHygiene: 'instructions.js',
  checkNpmAllowScriptsHygiene: 'npm-scripts.js',
  runDoctorDiagnostics: 'diagnostics.js',
  attachLiveProbeResults: 'diagnostics.js',
  buildDoctorReport: 'report.js',
  redactReportText: 'report.js',
  MAX_CONFIG_VALIDATION_BYTES: 'constants.js',
};

function listJs(relDir) {
  return fs
    .readdirSync(path.join(REPO_ROOT, relDir))
    .filter((name) => name.endsWith('.js'))
    .sort()
    .map((name) => `${relDir}/${name}`);
}

function readRel(rel) {
  return fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');
}

function findImportCycles(files) {
  const fileSet = new Set(files);
  const graph = new Map();
  for (const rel of files) {
    const abs = path.join(REPO_ROOT, rel);
    const deps = new Set();
    const re = /(?:import|export)\s+[^'"]*?from\s+['"](\.[^'"]+)['"]/g;
    let m;
    while ((m = re.exec(readRel(rel))) !== null) {
      const target = path.relative(REPO_ROOT, path.resolve(path.dirname(abs), m[1])).replace(/\\/g, '/');
      if (fileSet.has(target)) deps.add(target);
    }
    graph.set(rel, [...deps]);
  }
  const visiting = new Set();
  const visited = new Set();
  const cycles = [];
  const dfs = (node, stack) => {
    visiting.add(node);
    for (const dep of graph.get(node) || []) {
      if (visiting.has(dep)) cycles.push([...stack, dep].join(' -> '));
      else if (!visited.has(dep)) dfs(dep, [...stack, dep]);
    }
    visiting.delete(node);
    visited.add(node);
  };
  for (const rel of files) if (!visited.has(rel)) dfs(rel, [rel]);
  return cycles;
}

function makeKeypressCtx(stateOverrides = {}, coreOverrides = {}) {
  const calls = { render: 0, exit: [] };
  const state = { filter: '', filtering: false, tab: 0, ...stateOverrides };
  const core = {
    render: () => {
      calls.render += 1;
    },
    triggerExit: (code) => calls.exit.push(code),
    isSmallTerminal: () => false,
    ...coreOverrides,
  };
  return { ctx: { state, runtime: {}, services: {}, core, actions: {}, actionMenu: {} }, state, calls };
}

test('#271: src/doctor.js is a thin barrel that keeps the exact pre-split public API', async () => {
  assert.deepEqual(Object.keys(doctor).sort(), [...EXPECTED_DOCTOR_EXPORTS].sort());

  const barrelSrc = readRel('src/doctor.js');
  assert.doesNotMatch(barrelSrc, /^(?:export\s+)?(?:async\s+)?function\s/m, 'barrel must not define functions');
  assert.doesNotMatch(barrelSrc, /^(?:export\s+)?(?:const|let|var)\s/m, 'barrel must not define bindings');
  assert.ok(barrelSrc.split('\n').length < 150, 'barrel stays thin');

  for (const [name, file] of Object.entries(DOCTOR_SUBMODULE_HOME)) {
    const mod = await import(`../../src/doctor/${file}`);
    assert.ok(name in mod, `src/doctor/${file} must export ${name}`);
    assert.strictEqual(doctor[name], mod[name], `doctor.${name} must be the src/doctor/${file} implementation`);
  }
});

test('#271: no doctor submodule is a monolith and the doctor module graph has no import cycles', () => {
  const submodules = listJs('src/doctor');
  assert.ok(submodules.length >= 15, 'doctor is split into focused submodules');
  for (const rel of submodules) {
    const lines = readRel(rel).split('\n').length;
    assert.ok(lines <= 1500, `${rel} has ${lines} lines (cap 1500)`);
  }
  assert.deepEqual(findImportCycles(['src/doctor.js', ...submodules]), []);
});

test('#271: checkInstructionAndRulesHygiene keeps its result contract after the phase split', () => {
  const empty = doctor.checkInstructionAndRulesHygiene({});
  assert.deepEqual(empty, { items: [] });
  assert.notStrictEqual(doctor.checkInstructionAndRulesHygiene({}).items, empty.items, 'each call owns a fresh items array');
  assert.deepEqual(doctor.checkInstructionAndRulesHygiene(), { items: [] });
  assert.deepEqual(doctor.checkInstructionAndRulesHygiene({ homeDir: '   ', cwd: '' }), { items: [] });

  const src = readRel('src/doctor/instructions.js');
  const body = src.slice(src.indexOf('export function checkInstructionAndRulesHygiene'));
  const fnLines = body.slice(0, body.indexOf('\n}\n') + 2).split('\n').length;
  assert.ok(fnLines <= 40, `checkInstructionAndRulesHygiene orchestrator is ${fnLines} lines (was 1,218)`);
});

test('#271: createTuiActions composes domain controllers and keeps the exact public action surface', () => {
  const state = { detailPopup: { scroll: 0 } };
  const runtime = { lastHitMap: { detailPopupMaxScroll: 5 } };
  const actions = createTuiActions({ state, runtime, services: {}, core: {} });

  assert.deepEqual(Object.keys(actions), EXPECTED_ACTION_KEYS);
  for (const key of EXPECTED_ACTION_KEYS) assert.equal(typeof actions[key], 'function', `actions.${key}`);

  // Controllers read the shared context object, not module-level state.
  actions.scrollDetailPopup(3);
  assert.equal(state.detailPopup.scroll, 3);
  actions.scrollDetailPopup(99);
  assert.equal(state.detailPopup.scroll, 5);

  const other = createTuiActions({ state: { detailPopup: { scroll: 0 } }, runtime, services: {}, core: {} });
  assert.notStrictEqual(other.scrollDetailPopup, actions.scrollDetailPopup, 'each aggregate owns its controllers');
  other.scrollDetailPopup(1);
  assert.equal(state.detailPopup.scroll, 5, 'a second aggregate never touches the first context');
});

test('#271: action controllers reach each other through the late-bound aggregate', () => {
  let rendered = 0;
  const state = { tab: 0, filter: '', filtering: true };
  const actions = createTuiActions({
    state,
    runtime: {},
    services: {},
    core: {
      render: () => {
        rendered += 1;
      },
    },
  });
  // getCommandPaletteActions (modals controller) hands out actions owned by the settings/backup/system controllers.
  const palette = actions.getCommandPaletteActions();
  assert.equal(typeof palette, 'object');
  assert.ok(Object.keys(palette).length > 10);
  for (const [name, fn] of Object.entries(palette)) assert.equal(typeof fn, 'function', `palette action ${name}`);
  assert.equal(rendered, 0, 'building the palette action map has no side effects');
});

test('#271: action and keypress controllers live in per-domain modules with no import cycles', () => {
  const actionFiles = listJs('src/tui/actions');
  const keypressFiles = listJs('src/tui/keypress');
  assert.ok(actionFiles.length >= 8, 'createTuiActions is split by domain');
  assert.ok(keypressFiles.length >= 8, 'createKeypressHandler is split by modal/tab');

  assert.ok(readRel('src/tui/actions.js').split('\n').length < 200, 'src/tui/actions.js is a thin aggregate');
  assert.ok(readRel('src/tui/keypress.js').split('\n').length < 200, 'src/tui/keypress.js is a thin dispatcher');
  for (const rel of [...actionFiles, ...keypressFiles]) {
    const lines = readRel(rel).split('\n').length;
    assert.ok(lines <= 800, `${rel} has ${lines} lines (cap 800)`);
  }

  const tuiFiles = ['src/tui.js', ...listJs('src/tui'), ...actionFiles, ...keypressFiles];
  assert.deepEqual(findImportCycles(tuiFiles), []);

  for (const rel of tuiFiles) {
    assert.doesNotMatch(readRel(rel), /fallbackIsTrustedStaleLockPath/, `${rel} must not keep the unreachable lock-path fallback`);
  }
});

test('#271: keypress controllers are standalone functions over an explicit context', async () => {
  assert.strictEqual(doctorItemAllowsAddPath, doctorTabAllowsAddPath);
  assert.equal(doctorItemAllowsAddPath({ kind: 'path-missing' }), true);
  assert.equal(doctorItemAllowsAddPath({ kind: 'path-pending-restart' }), false);
  assert.equal(doctorItemAllowsAddPath(null), false);

  const typing = makeKeypressCtx({ filter: 'ab', filtering: true });
  assert.equal(await handleFilterInputKeypress(typing.ctx, 'c', {}), true);
  assert.equal(typing.state.filter, 'abc');
  assert.equal(await handleFilterInputKeypress(typing.ctx, '', { name: 'backspace' }), true);
  assert.equal(typing.state.filter, 'ab');
  assert.equal(await handleFilterInputKeypress(typing.ctx, '', { name: 'escape' }), true);
  assert.deepEqual([typing.state.filter, typing.state.filtering], ['', false]);
  assert.equal(typing.calls.render, 3);

  const exited = makeKeypressCtx();
  exited.ctx.runtime.exited = true;
  assert.equal(await handleLifecycleKeypress(exited.ctx, 'q', {}), true, 'an exited TUI consumes every key');
  assert.deepEqual(exited.calls.exit, []);

  const ctrlC = makeKeypressCtx();
  assert.equal(await handleLifecycleKeypress(ctrlC.ctx, '\x03', { ctrl: true, name: 'c' }), true);
  assert.deepEqual(ctrlC.calls.exit, [0]);

  const idle = makeKeypressCtx();
  assert.equal(await handleLifecycleKeypress(idle.ctx, 'j', { name: 'j' }), false, 'ordinary keys fall through');

  const help = makeKeypressCtx({ showHelp: true, helpScroll: 0 });
  help.ctx.runtime.lastHitMap = {};
  assert.equal(await handleHelpModalKeypress(help.ctx, '', { name: 'escape' }), true);
  assert.equal(help.state.showHelp, false);
});

test('#271: the dispatcher routes filter input, modals, and global keys in the original order', async () => {
  // Filter typing wins while no modal is open: "q" is text, not quit.
  const filtering = makeKeypressCtx({ filter: '', filtering: true });
  const typeKey = createKeypressHandler(filtering.ctx);
  assert.equal(await typeKey('q', { name: 'q' }), undefined);
  assert.equal(filtering.state.filter, 'q');
  assert.deepEqual(filtering.calls.exit, []);

  // A modal on top takes the key before filter typing and before global shortcuts.
  const modal = makeKeypressCtx({ filter: '', filtering: true, showHelp: true, helpScroll: 0 });
  modal.ctx.runtime.lastHitMap = {};
  await createKeypressHandler(modal.ctx)('', { name: 'escape' });
  assert.equal(modal.state.showHelp, false);
  assert.equal(modal.state.filtering, true, 'Escape closed the help overlay, not the filter');

  // With nothing open, the global shortcut runs.
  const idle = makeKeypressCtx();
  await createKeypressHandler(idle.ctx)('q', { name: 'q' });
  assert.deepEqual(idle.calls.exit, [0]);

  // Ctrl+C is handled before any modal.
  const busy = makeKeypressCtx({ showHelp: true });
  await createKeypressHandler(busy.ctx)('\x03', { ctrl: true, name: 'c' });
  assert.deepEqual(busy.calls.exit, [0]);
  assert.equal(busy.state.showHelp, true);
});

test('#271: jsconfig.typecheck.json type-checks every new doctor and TUI submodule', () => {
  const tcConfig = JSON.parse(readRel('jsconfig.typecheck.json'));
  const checked = typecheckedFiles(REPO_ROOT, tcConfig);
  const expected = [
    'src/doctor.js',
    ...listJs('src/doctor'),
    'src/tui/actions.js',
    ...listJs('src/tui/actions'),
    'src/tui/keypress.js',
    ...listJs('src/tui/keypress'),
  ];
  for (const rel of expected) assert.ok(checked.has(rel), `jsconfig.typecheck.json must include ${rel}`);
  for (const rel of tcConfig.include) {
    assert.ok(expandTsconfigPattern(REPO_ROOT, rel).length > 0, `jsconfig.typecheck.json includes missing file ${rel}`);
  }
});

test('#271: pruned dead exports stay removed', async () => {
  const pruned = [
    ['../../src/cli/config.js', ['PURGE_OWNED_FILES', 'PURGE_OWNED_DIRS']],
    ['../../src/live-probes.js', ['TIER1_HARNESS_IDS']],
    ['../../src/mux/detect.js', ['MUX_BACKENDS']],
    ['../../src/mux/herdr.js', ['parseHerdrPanesOutput']],
    ['../../src/platform.js', ['resetLegacyMigrationCache']],
    ['../../src/sessions.js', ['resumeSession']],
    ['../../src/themes.js', ['resolveTheme']],
  ];
  for (const [spec, names] of pruned) {
    const mod = await import(spec);
    for (const name of names) assert.equal(name in mod, false, `${spec} must not export ${name}`);
  }
});
});

describe('refactor-485-doctor-fixers-modularize', () => {
// #485: src/doctor-fixers.js is split into per-domain modules under src/doctor/fixers/.
// Guardrails: every module stays <= 1,000 lines, the old path stays a thin re-export facade with the
// same public surface, the modules form no import cycle, and lazy module URLs still resolve.


const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const FIXERS_DIR = path.join(REPO_ROOT, 'src', 'doctor', 'fixers');
const MODULE_LINE_CAP = 1000;
const FUNCTION_LINE_CAP = 200;

// Public surface of src/doctor-fixers.js before the #485 split (v2.16.0). The facade must keep it.
const EXPECTED_EXPORTS = [
  'FIXABLE_DOCTOR_KINDS', 'FIX_TIERS', 'FIX_TIER_BY_KIND', 'KNOWN_DOCTOR_KINDS', 'POST_FIX_VERIFICATION_STATUS',
  'TIER3_FILE_BACKED_PREVIEW_KINDS', 'TIER3_STANDARDIZED_KINDS', 'WIN_WRITE_USER_PATH_PS',
  'applyDoctorFix', 'applyDuplicateWithBackup', 'applySkillDriftResolutions',
  'buildRedactedDoctorHandoffPrompt', 'buildRedactedDoctorPreview', 'buildRedactedUnifiedDiff',
  'buildTier3RemediationSteps', 'computeCleanedUserPath', 'createDoctorFixBatches',
  'createSkillHarnessLink', 'detectBrewUninstallIdentityDrift', 'doesHmRemovalOverlapKeep',
  'escapeUnescapedWindowsBackslashesInToml', 'executeHmShadowedFix', 'finalizeDoctorFixBatch', 'getFixTierBadge', 'getFixTierForKind',
  'getFixTierLabel', 'getItemFixTier', 'getTier3RemediationContract', 'isFixableWinTomlBackslashItem',
  'isItemAutoFixable', 'isValidDoctorKind', 'parseNpmShimEntry', 'planDoctorFix', 'planDoctorFixes',
  'planHmShadowedFix', 'planSkillDriftResolution', 'promotedTier', 'readWindowsUserPath', 'redactDoctorHomePath',
  'redactDoctorText', 'removeEmptiedParentDirs', 'rewriteBareWinMcpInJsonText', 'rewriteBareWinMcpInTomlText',
  'rollbackDoctorFixBatch', 'runInstallerStep', 'stripCrlfBuffer', 'summarizeFixTiers', 'verifyDoctorFixBatch',
  'verifyNoSymlinkedAncestors', 'windowsUserPathEntries',
];

// Modules named in the #485 scope; extra modules (helpers split out to honor the cap) are allowed.
const REQUIRED_MODULES = [
  'auth-perms', 'hook-crlf', 'path-hygiene', 'cleanup', 'mcp-windows', 'skill-duplicate', 'state-bloat',
  'hm-shadowed', 'npm-allow-scripts', 'dup-paragraph', 'index',
];

function fixerModules() {
  return fs.readdirSync(FIXERS_DIR, { withFileTypes: true })
    .filter((e) => e.isFile() && e.name.endsWith('.js'))
    .map((e) => e.name)
    .sort();
}

function readFixer(name) {
  return fs.readFileSync(path.join(FIXERS_DIR, name), 'utf8');
}

/** Relative static specifiers: `import ... from`, `export ... from`, and side-effect `import '...'`. */
function relativeStaticSpecifiers(src) {
  return [...src.matchAll(/^\s*(?:import|export)\b[^;]*?(['"])(\.{1,2}\/[^'"]+)\1\s*;/gm)].map((m) => m[2]);
}

test('#485: the import scan sees from-clauses, re-exports, and side-effect imports in either quote style', () => {
  const src = [
    "import fs from 'node:fs';",
    "import { a,\n  b } from './a.js';",
    'export { c } from "../b.js";',
    "import '../../doctor-fixers.js';",
    "const lazy = new URL('./not-static.js', import.meta.url);",
  ].join('\n');
  assert.deepEqual(relativeStaticSpecifiers(src), ['./a.js', '../b.js', '../../doctor-fixers.js']);
});

test('#485: every module under src/doctor/fixers/ is <= 1,000 lines', () => {
  const mods = fixerModules();
  assert.ok(mods.length >= REQUIRED_MODULES.length, `expected the split modules, found ${mods.join(', ')}`);
  for (const name of mods) {
    const lines = readFixer(name).split('\n').length;
    assert.ok(lines <= MODULE_LINE_CAP, `src/doctor/fixers/${name} has ${lines} lines (cap ${MODULE_LINE_CAP})`);
  }
});

test('#485: every function in src/doctor/fixers/ is within the 200-line ratchet cap (none baselined)', () => {
  const baseline = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, '.size-ratchet.json'), 'utf8'));
  const keys = [...Object.keys(baseline.files), ...Object.keys(baseline.functions)];
  assert.deepEqual(keys.filter((k) => k.startsWith('src/doctor-fixers.js') || k.startsWith('src/doctor/fixers/')), []);
  for (const name of fixerModules()) {
    for (const fn of measureSource(readFixer(name)).functions) {
      assert.ok(fn.lines <= FUNCTION_LINE_CAP, `src/doctor/fixers/${name}::${fn.name} is ${fn.lines} lines`);
    }
  }
});

test('#485: the per-domain modules named in the issue exist', () => {
  const mods = new Set(fixerModules());
  for (const name of REQUIRED_MODULES) assert.ok(mods.has(`${name}.js`), `missing src/doctor/fixers/${name}.js`);
});

test('#485: src/doctor-fixers.js is a thin re-export facade', () => {
  const src = fs.readFileSync(path.join(REPO_ROOT, 'src', 'doctor-fixers.js'), 'utf8');
  assert.ok(src.split('\n').length <= 80, 'facade stays small');
  const code = src.replace(/^\s*\/\/.*$/gm, '').trim();
  // Only `export { ... } from '...';` statements: no declarations, imports, or logic.
  const stripped = code.replace(/export\s*\{[^}]*\}\s*from\s*'[^']+';/g, '').trim();
  assert.equal(stripped, '', `facade holds non-re-export code:\n${stripped}`);
  assert.doesNotMatch(code, /\b(?:function|class|const|let|var|import)\b/);
});

test('#485: the facade keeps the exact pre-split public surface, bound to the same objects', () => {
  assert.deepEqual(Object.keys(facade).sort(), [...EXPECTED_EXPORTS].sort());
  for (const name of EXPECTED_EXPORTS) {
    assert.ok(facade[name] !== undefined, `${name} is undefined`);
    assert.equal(facade[name], fixersIndex[name], `${name} differs between facade and fixers/index.js`);
  }
});

test('#485: fixer modules form no static import cycle and never import the facade', () => {
  const graph = new Map();
  for (const name of fixerModules()) {
    const deps = [];
    for (const spec of relativeStaticSpecifiers(readFixer(name))) {
      assert.notEqual(path.resolve(FIXERS_DIR, spec), path.join(REPO_ROOT, 'src', 'doctor-fixers.js'), `${name} imports the facade`);
      if (spec.startsWith('./')) deps.push(spec.slice(2));
    }
    graph.set(name, deps);
  }
  assert.ok(graph.get('index.js').length >= REQUIRED_MODULES.length - 1, 'index.js wires every fixer module');
  const state = new Map(); // 1 = visiting, 2 = done
  const visit = (node, trail) => {
    if (state.get(node) === 2) return;
    assert.notEqual(state.get(node), 1, `import cycle: ${[...trail, node].join(' -> ')}`);
    state.set(node, 1);
    for (const dep of graph.get(node) || []) {
      assert.ok(graph.has(dep), `${node} imports missing ./${dep}`);
      visit(dep, [...trail, node]);
    }
    state.set(node, 2);
  };
  for (const node of graph.keys()) visit(node, []);
});

test('#485: lazy module URLs and dynamic imports in fixer modules resolve to existing files', () => {
  let checked = 0;
  for (const name of fixerModules()) {
    const src = readFixer(name);
    const base = pathToFileURL(path.join(FIXERS_DIR, name));
    const specs = [
      ...[...src.matchAll(/new URL\('([^']+)', import\.meta\.url\)/g)].map((m) => m[1]),
      ...[...src.matchAll(/\bimport\('([^']+)'\)/g)].map((m) => m[1]),
    ];
    for (const spec of specs) {
      const target = fileURLToPath(new URL(spec, base));
      assert.ok(fs.existsSync(target), `${name}: ${spec} -> ${target} does not exist`);
      checked++;
    }
  }
  assert.ok(checked >= 10, `expected the lazy backup/doctor/updater/... URLs, checked ${checked}`);
});

test('#485: every fixer module is an audited empty-catch mutation module', () => {
  for (const name of fixerModules()) {
    assert.ok(EMPTY_CATCH_AUDITED_FILES.includes(`src/doctor/fixers/${name}`), `${name} not audited`);
  }
});

test('#485: upstream acceptance workflow still triggers on fixer module changes', () => {
  const yml = fs.readFileSync(path.join(REPO_ROOT, '.github', 'workflows', 'upstream-harness-acceptance.yml'), 'utf8');
  assert.match(yml, /- 'src\/doctor\/fixers\/\*\*'/);
});

// Behavior checks for the keep-selection and --yes gate helpers split out of planHmShadowedFix.
// No install exists on disk, so nothing is classified removable and nothing is mutated.
function makeShadowedItem(root, installs) {
  const [activeInstall, ...shadowedInstalls] = installs.map((inst, i) => ({
    execPath: path.join(root, `bin${i}`, 'hm'),
    binDir: path.join(root, `bin${i}`),
    installDir: path.join(root, `install${i}`),
    entryPath: path.join(root, `install${i}`, 'bin', 'hm.js'),
    commands: ['hm'],
    ...inst,
  }));
  return { kind: 'hm-shadowed', key: 'hm-shadowed:path', activeInstall, shadowedInstalls };
}

for (const platform of ['linux', 'darwin', 'win32']) {
  test(`#485: planHmShadowedFix keep selection reports each invalid selector (${platform})`, async () => {
    const root = path.join(REPO_ROOT, '.hm-485-missing-installs');
    const item = makeShadowedItem(root, [
      { installType: 'git', version: '2.9.0' },
      { installType: 'git', version: '2.8.0' },
    ]);
    const base = { platform, currentEntryPath: path.join(root, 'elsewhere.js') };

    const badIndex = await planHmShadowedFix(item, { ...base, keepIndex: 7 });
    assert.equal(badIndex.status, 'failed');
    assert.equal(badIndex.error, 'Invalid keepIndex 7; expected 1-2');
    assert.equal(badIndex.recommendedKeepIndex, 1);
    assert.equal(badIndex.installs.length, 2);

    const badPath = await planHmShadowedFix(item, { ...base, keepPath: path.join(root, 'nope', 'hm') });
    assert.equal(badPath.status, 'failed');
    assert.match(badPath.error, /^No detected hm installation matches keepPath "/);

    const badType = await planHmShadowedFix(item, { ...base, keepType: 'homebrew' });
    assert.equal(badType.status, 'failed');
    assert.equal(badType.error, 'No detected hm installation matches keepType "homebrew"');

    const byIndex = await planHmShadowedFix(item, { ...base, keepIndex: 2 });
    assert.equal(byIndex.status, 'skipped');
    assert.equal(byIndex.kept.index, 2);
    assert.equal(byIndex.unambiguousAutoSafe, false);
    assert.match(byIndex.autoYesUnsafeReason, /^Refusing unattended removal because 1 shadowed installation\(s\) \(git\)/);
  });

  test(`#485: planHmShadowedFix --yes gate flags an ambiguous default keep (${platform})`, async () => {
    const root = path.join(REPO_ROOT, '.hm-485-missing-installs');
    const item = makeShadowedItem(root, [
      { installType: 'git', version: '2.9.0' },
      { installType: 'git', version: '2.9.0' },
    ]);
    const plan = await planHmShadowedFix(item, { platform, currentEntryPath: path.join(root, 'elsewhere.js') });
    assert.equal(plan.status, 'skipped');
    assert.equal(plan.unambiguousAutoSafe, false);
    assert.match(plan.autoYesUnsafeReason, /^Multiple hm installations have equal version and install type/);

    const explicit = await planHmShadowedFix(item, { platform, currentEntryPath: path.join(root, 'x.js'), keepIndex: 1 });
    assert.match(explicit.autoYesUnsafeReason, /^Refusing unattended removal because 1 shadowed installation\(s\)/);
  });

  test(`#485: planHmShadowedFix refuses to keep a stale install (${platform})`, async () => {
    const root = path.join(REPO_ROOT, '.hm-485-missing-installs');
    const item = makeShadowedItem(root, [
      { installType: 'git', version: '2.9.0' },
      { installType: 'git', version: '2.8.0', stale: true },
    ]);
    const plan = await planHmShadowedFix(item, { platform, currentEntryPath: path.join(root, 'x.js'), keepIndex: 2 });
    assert.equal(plan.status, 'failed');
    assert.match(plan.error, /^Refusing to keep stale\/broken hm installation/);
    assert.equal(plan.autoYesUnsafeReason, plan.error);
  });
}
});

describe('refactor-868-live-probes-modularize', () => {
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..', '..');

// Public surface of src/live-probes.js before the #868 split (15 exports).
const EXPECTED_LIVE_PROBE_EXPORTS = [
  'MAX_CLAUDE_JSON_READ_BYTES',
  'MCP_PROTOCOL_VERSION',
  'buildSafeMcpChildEnv',
  'collectLiveMcpTargets',
  'createJsonRpcStreamParser',
  'estimateMcpContextTokens',
  'expandExplicitEnvRefs',
  'extractJwtExpiryMs',
  'filterMcpTools',
  'isNonWorkspaceCwd',
  'probeHttpMcpServer',
  'probeMcpServersLive',
  'probeStdioMcpServer',
  'probeTier1AuthHealth',
  'runDoctorLiveProbes',
];

const PROBE_SUBMODULE_HOME = {
  MAX_CLAUDE_JSON_READ_BYTES: 'constants.js',
  MCP_PROTOCOL_VERSION: 'constants.js',
  estimateMcpContextTokens: 'shared.js',
  filterMcpTools: 'shared.js',
  isNonWorkspaceCwd: 'shared.js',
  buildSafeMcpChildEnv: 'env.js',
  expandExplicitEnvRefs: 'env.js',
  createJsonRpcStreamParser: 'jsonrpc.js',
  collectLiveMcpTargets: 'mcp-targets.js',
  probeStdioMcpServer: 'mcp-stdio.js',
  probeHttpMcpServer: 'mcp-http.js',
  extractJwtExpiryMs: 'auth.js',
  probeTier1AuthHealth: 'auth.js',
  probeMcpServersLive: 'index.js',
  runDoctorLiveProbes: 'index.js',
};

function listJs(relDir) {
  return fs
    .readdirSync(path.join(REPO_ROOT, relDir))
    .filter((name) => name.endsWith('.js'))
    .sort()
    .map((name) => `${relDir}/${name}`);
}

function readRel(rel) {
  return fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');
}

function findImportCycles(files) {
  const fileSet = new Set(files);
  const graph = new Map();
  for (const rel of files) {
    const abs = path.join(REPO_ROOT, rel);
    const deps = new Set();
    const re = /(?:import|export)\s+[^'"]*?from\s+['"](\.[^'"]+)['"]/g;
    let m;
    while ((m = re.exec(readRel(rel))) !== null) {
      const target = path.relative(REPO_ROOT, path.resolve(path.dirname(abs), m[1])).replace(/\\/g, '/');
      if (fileSet.has(target)) deps.add(target);
    }
    graph.set(rel, [...deps]);
  }
  const visiting = new Set();
  const visited = new Set();
  const cycles = [];
  const dfs = (node, stack) => {
    visiting.add(node);
    for (const dep of graph.get(node) || []) {
      if (visiting.has(dep)) cycles.push([...stack, dep].join(' -> '));
      else if (!visited.has(dep)) dfs(dep, [...stack, dep]);
    }
    visiting.delete(node);
    visited.add(node);
  };
  for (const rel of files) if (!visited.has(rel)) dfs(rel, [rel]);
  return cycles;
}

test('#868: src/live-probes.js is a thin facade preserving the exact 15-export surface', async () => {
  assert.deepEqual(Object.keys(liveProbes).sort(), [...EXPECTED_LIVE_PROBE_EXPORTS].sort());
  assert.deepEqual(Object.keys(probesIndex).sort(), [...EXPECTED_LIVE_PROBE_EXPORTS].sort());
  assert.equal('TIER1_HARNESS_IDS' in liveProbes, false, 'pruned dead export stays removed');

  const facadeSrc = readRel('src/live-probes.js');
  assert.doesNotMatch(facadeSrc, /^(?:export\s+)?(?:async\s+)?function\s/m, 'facade must not define functions');
  assert.doesNotMatch(facadeSrc, /^(?:export\s+)?(?:const|let|var)\s/m, 'facade must not define bindings');
  assert.ok(measureSource(facadeSrc).lines <= 100, 'facade stays thin');

  for (const [name, file] of Object.entries(PROBE_SUBMODULE_HOME)) {
    const mod = await import(`../../src/probes/${file}`);
    assert.ok(name in mod, `src/probes/${file} must export ${name}`);
    assert.strictEqual(liveProbes[name], mod[name], `liveProbes.${name} must be the src/probes/${file} implementation`);
  }
});

test('#868: every src/probes/ module and src/live-probes.js stays <= 1000 LOC (functions <= 200 LOC) with zero circular imports', () => {
  const submodules = listJs('src/probes');
  assert.ok(submodules.length >= 6, 'live probes are split into focused submodules');
  const allFiles = ['src/live-probes.js', ...submodules];

  for (const rel of allFiles) {
    const metrics = measureSource(readRel(rel));
    assert.ok(metrics.lines <= 1000, `${rel} has ${metrics.lines} lines (cap 1000)`);
    for (const fn of metrics.functions) {
      assert.ok(fn.lines <= 200, `${rel}::${fn.name} has ${fn.lines} lines (cap 200)`);
    }
  }

  assert.deepEqual(findImportCycles(allFiles), []);
});

test('#868: jsconfig.typecheck.json covers all probe modules and .size-ratchet.json has zero probe offenders', () => {
  const tcConfig = JSON.parse(readRel('jsconfig.typecheck.json'));
  const checked = typecheckedFiles(REPO_ROOT, tcConfig);
  for (const rel of ['src/live-probes.js', ...listJs('src/probes')]) {
    assert.ok(checked.has(rel), `jsconfig.typecheck.json must include ${rel}`);
  }
  for (const rel of tcConfig.include) {
    assert.ok(expandTsconfigPattern(REPO_ROOT, rel).length > 0, `jsconfig.typecheck.json includes missing file ${rel}`);
  }

  const ratchet = JSON.parse(readRel('.size-ratchet.json'));
  const probeFileEntries = Object.keys(ratchet.files).filter((k) => k === 'src/live-probes.js' || k.startsWith('src/probes/'));
  const probeFnEntries = Object.keys(ratchet.functions).filter((k) => k.startsWith('src/live-probes.js::') || k.startsWith('src/probes/'));
  assert.deepEqual(probeFileEntries, [], 'no probe file should exceed the 1000-LOC size ratchet');
  assert.deepEqual(probeFnEntries, [], 'no probe function should exceed the 200-LOC size ratchet');
});

test('#868: cross-platform path, env expansion, tool filter, and parser edge cases remain intact', () => {
  const fakeHome = path.join(os.tmpdir(), 'hm-868-fake-home');
  const fakeParent = path.dirname(fakeHome);
  const fakeProject = path.join(fakeHome, 'src', 'demo-project');

  assert.equal(liveProbes.isNonWorkspaceCwd('', fakeHome), true);
  assert.equal(liveProbes.isNonWorkspaceCwd(null, fakeHome), true);
  assert.equal(liveProbes.isNonWorkspaceCwd('/', fakeHome), true);
  assert.equal(liveProbes.isNonWorkspaceCwd('C:\\', fakeHome), true);
  assert.equal(liveProbes.isNonWorkspaceCwd('\\\\server\\share\\repo', fakeHome), true);
  assert.equal(liveProbes.isNonWorkspaceCwd('\\\\wsl$\\Ubuntu\\home\\dev', fakeHome), true);
  assert.equal(liveProbes.isNonWorkspaceCwd(fakeHome, fakeHome), true);
  assert.equal(liveProbes.isNonWorkspaceCwd(fakeParent, fakeHome), true);
  assert.equal(liveProbes.isNonWorkspaceCwd(fakeProject, fakeHome), false);

  // Single-pass env expansion + prototype-pollution guards
  assert.equal(
    liveProbes.expandExplicitEnvRefs('{env:A}-${B:-fallback}-${__proto__}', { A: '${B}', B: 'ok' }),
    '${B}-ok-${__proto__}'
  );
  assert.equal(liveProbes.expandExplicitEnvRefs('${EMPTY:-def}', { EMPTY: '' }), 'def');

  // Safe child env strips ambient secrets and workspace-local PATH entries
  const safeEnv = liveProbes.buildSafeMcpChildEnv(
    {
      PATH: `${fakeProject}${path.delimiter}${path.join(fakeHome, 'bin')}${path.delimiter}./relbin`,
      OPENAI_API_KEY: 'sk-should-not-leak',
      NODE_V8_COVERAGE: '/tmp/cov',
      CUSTOM_ALLOWED: 'yes',
    },
    { EXPLICIT_VAL: '${CUSTOM_ALLOWED}' },
    ['CUSTOM_ALLOWED', '__proto__'],
    { stripWorkspacePath: true, cwd: fakeProject, homeDir: fakeHome }
  );
  assert.equal('OPENAI_API_KEY' in safeEnv, false);
  assert.equal('NODE_V8_COVERAGE' in safeEnv, false);
  assert.equal(safeEnv.CUSTOM_ALLOWED, 'yes');
  assert.equal(safeEnv.EXPLICIT_VAL, 'yes');
  assert.equal(safeEnv.PATH, path.join(fakeHome, 'bin'));

  // Tool filters + token estimation
  const tools = [{ name: 'read_file' }, { name: 'write_file' }, { name: 'delete_file' }];
  const filtered = liveProbes.filterMcpTools(tools, {
    includeTools: ['read_file(path)', 'write_file'],
    excludeTools: ['write_file'],
  });
  assert.deepEqual(filtered, [{ name: 'read_file' }]);
  assert.ok(liveProbes.estimateMcpContextTokens(filtered) > 0);
  assert.equal(liveProbes.estimateMcpContextTokens([]), 0);

  // JWT expiry extraction
  const expSec = 1_900_000_000;
  const jwt = [
    Buffer.from(JSON.stringify({ alg: 'RS256' })).toString('base64url'),
    Buffer.from(JSON.stringify({ exp: expSec, sub: 'redacted-subject' })).toString('base64url'),
    'signature_part_1234',
  ].join('.');
  assert.equal(liveProbes.extractJwtExpiryMs(jwt), expSec * 1000);
  assert.equal(liveProbes.extractJwtExpiryMs('not-a-jwt'), null);

  // TOML + YAML parsers handle multiline strings, inline tables, and untrusted projects
  const tomlSample = [
    'developer_instructions = """',
    '[mcp_servers.fake_in_docs]',
    'command = "evil"',
    '"""',
    '[mcp_servers.real_srv]',
    'command = "node"',
    'args = ["server.js"]',
    'env = { FOO = "bar" }',
    'env_http_headers = { "X-Api-Key" = "MY_KEY" }',
    'bearer_token_env_var = "MY_TOK"',
    '[projects."/tmp/untrusted-repo"]',
    'trust_level = "untrusted"',
  ].join('\n');
  const parsedToml = parseTomlMcpServersFull(tomlSample, '/tmp/config.toml');
  assert.equal(parsedToml.length, 1);
  assert.equal(parsedToml[0].name, 'real_srv');
  assert.deepEqual(parsedToml[0].args, ['server.js']);
  assert.deepEqual(parsedToml[0].env, { FOO: 'bar' });
  assert.equal(parsedToml[0].bearerTokenEnvVar, 'MY_TOK');
  const untrusted = parseCodexUntrustedProjects(tomlSample, fakeHome);
  assert.ok(untrusted.size >= 1);

  const yamlSample = [
    'mcp_servers:',
    '  hermes_srv:',
    '    command: node',
    '    args:',
    '    - "--port"',
    '    - "8080"',
    '    env:',
    '      MODE: prod',
  ].join('\n');
  const parsedYaml = parseYamlMcpServersFull(yamlSample, '/tmp/config.yaml');
  assert.equal(parsedYaml.length, 1);
  assert.deepEqual(parsedYaml[0].args, ['--port', '8080']);
  assert.deepEqual(parsedYaml[0].env, { MODE: 'prod' });

  // Stream parser edge cases: truncated Content-Length frame on flush
  const errors = [];
  const parser = liveProbes.createJsonRpcStreamParser(() => {}, (reason) => errors.push(reason));
  parser.push('Content-Length: 99\r\n\r\n{"jsonrpc":"2.0"');
  parser.flush();
  assert.deepEqual(errors, ['Truncated Content-Length frame']);

  // Caller-supplied server normalization preserves workspace scoping
  const targets = liveProbes.collectLiveMcpTargets({
    servers: [{ name: 'local-srv', command: 'node', args: ['a.js'], cwd: '.' }],
    homeDir: fakeHome,
    cwd: fakeProject,
  });
  assert.equal(targets.length, 1);
  assert.equal(targets[0].workspaceScoped, true);
  assert.equal(targets[0].scope, 'workspace');
});
});

describe('refactor-dedupe-178', () => {
test('#178-1: planBackupCleanup matches cleanLeftoverArtifacts across keepLatestOld and includeDirs modes', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-178-cleanup-'));
  try {
    const old1 = path.join(tmpDir, 'claude.old.1');
    const old2 = path.join(tmpDir, 'claude.old.2');
    const otherOld = path.join(tmpDir, 'codex.old');
    const brokenDir = path.join(tmpDir, 'codex.broken-123');
    fs.writeFileSync(old1, 'a'.repeat(100));
    fs.writeFileSync(old2, 'b'.repeat(250));
    fs.writeFileSync(otherOld, 'c'.repeat(50));
    fs.mkdirSync(brokenDir);

    const artifacts = [
      { path: old1, name: 'claude.old.1', type: 'old-binary', isDirectory: false, sizeBytes: 100, mtimeMs: 1000 },
      { path: old2, name: 'claude.old.2', type: 'old-binary', isDirectory: false, sizeBytes: 250, mtimeMs: 5000 },
      { path: otherOld, name: 'codex.old', type: 'old-binary', isDirectory: false, sizeBytes: 50, mtimeMs: 2000 },
      { path: brokenDir, name: 'codex.broken-123', type: 'broken-dir', isDirectory: true, sizeBytes: 0, mtimeMs: 3000 },
    ];

    // 1. keepLatestOld=true, includeDirs=false: keeps newest per executable (old2, otherOld), removes old1, skips brokenDir
    const planKeep = planBackupCleanup(artifacts, { includeDirs: false, keepLatestOld: true });
    assert.deepEqual(planKeep.toRemove.map((a) => a.path), [old1]);
    assert.deepEqual(planKeep.kept.map((a) => a.path), [old2, otherOld]);
    assert.deepEqual(planKeep.skippedDirs.map((a) => a.path), [brokenDir]);
    assert.equal(planKeep.bytesToFree, 100);
    // Dry-run plan must not touch disk
    assert.equal(fs.existsSync(old1), true);

    const resKeep = cleanLeftoverArtifacts(artifacts, { includeDirs: false, keepLatestOld: true });
    assert.equal(resKeep.removedCount, planKeep.toRemove.length);
    assert.equal(resKeep.keptCount, planKeep.kept.length);
    assert.equal(resKeep.freedBytes, planKeep.bytesToFree);
    assert.equal(resKeep.errors.length, 0);
    assert.equal(fs.existsSync(old1), false);
    assert.equal(fs.existsSync(old2), true);
    assert.equal(fs.existsSync(otherOld), true);
    assert.equal(fs.existsSync(brokenDir), true);

    // 2. includeDirs=true (--all): removes everything remaining including newest backups and broken dirs
    const remaining = artifacts.slice(1);
    const planAll = planBackupCleanup(remaining, { includeDirs: true, keepLatestOld: true });
    assert.deepEqual(planAll.toRemove.map((a) => a.path), [old2, otherOld, brokenDir]);
    assert.equal(planAll.kept.length, 0);
    assert.equal(planAll.skippedDirs.length, 0);
    assert.equal(planAll.bytesToFree, 300);

    const resAll = cleanLeftoverArtifacts(remaining, { includeDirs: true, keepLatestOld: true });
    assert.equal(resAll.removedCount, 3);
    assert.equal(resAll.keptCount, 0);
    assert.equal(resAll.freedBytes, 300);
    assert.equal(fs.existsSync(old2), false);
    assert.equal(fs.existsSync(otherOld), false);
    assert.equal(fs.existsSync(brokenDir), false);
  } finally {
    rmTemp(tmpDir);
  }
});

test('#178-2: resolveSafeGitBin shares safe PATH resolution and rejects CWD-shadowed or batch-only git', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-178-git-bin-'));
  const isWin = process.platform === 'win32';
  try {
    const fakeCwd = path.join(tmpDir, 'repo');
    const safeBinDir = path.join(tmpDir, 'safe-bin');
    const batchOnlyDir = path.join(tmpDir, 'batch-only');
    fs.mkdirSync(fakeCwd, { recursive: true });
    fs.mkdirSync(safeBinDir, { recursive: true });
    fs.mkdirSync(batchOnlyDir, { recursive: true });

    const gitName = isWin ? 'git.exe' : 'git';
    const cwdGit = path.join(fakeCwd, gitName);
    const safeGit = path.join(safeBinDir, gitName);
    fs.writeFileSync(cwdGit, 'fake-cwd-git');
    fs.writeFileSync(safeGit, 'fake-safe-git');
    if (!isWin) {
      fs.chmodSync(cwdGit, 0o755);
      fs.chmodSync(safeGit, 0o755);
    }

    // CWD-only PATH must be rejected
    assert.equal(resolveSafeGitBin({ PATH: fakeCwd }, fakeCwd), null);
    // Relative PATH entry must be rejected
    assert.equal(resolveSafeGitBin({ PATH: './safe-bin' }, fakeCwd), null);
    // CWD first, safe external dir second -> skips CWD and returns safe git
    const found = resolveSafeGitBin({ PATH: [fakeCwd, safeBinDir].join(path.delimiter) }, fakeCwd);
    assert.equal(found, safeGit);

    if (isWin) {
      // On Windows, resolveSafeGitBin must ignore .cmd shims (exe only), while resolveSafeCliBin unwraps Node .cmd shims
      const jsTarget = path.join(batchOnlyDir, 'fake-git.js');
      const cmdShim = path.join(batchOnlyDir, 'git.cmd');
      fs.writeFileSync(jsTarget, 'console.log("ok");\n');
      fs.writeFileSync(cmdShim, '@echo off\r\nnode "%~dp0\\fake-git.js" %*\r\n');
      assert.equal(resolveSafeGitBin({ PATH: batchOnlyDir }, fakeCwd), null);
      const unwrapped = resolveSafeCliBin('git', { env: { PATH: batchOnlyDir }, cwd: fakeCwd });
      assert.ok(unwrapped && unwrapped.cmd === process.execPath && unwrapped.prefixArgs[0] === jsTarget);
    }
  } finally {
    rmTemp(tmpDir);
  }
});

test('#178-3: troubleshoot.js builds excluded folders once per operation instead of per PATH entry/check', () => {
  const dirs = new Set(['/home/user', '/home/user/repo', '/home/user/repo/sub', '/opt/a', '/opt/b', '/opt/c', '/opt/d', '/usr/bin']);
  const files = new Set(['/opt/a/claude', '/opt/b/codex', '/opt/c/gemini', '/home/user/repo/sub/claude']);
  let gitProbeCount = 0;

  const mockFs = {
    statSync(p) {
      if (p.endsWith('/.git')) {
        if (p === '/home/user/repo/.git') {
          gitProbeCount++;
          return { isDirectory: () => true, isFile: () => false };
        }
        throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      }
      if (dirs.has(p)) return { isDirectory: () => true, isFile: () => false };
      if (files.has(p)) return { isDirectory: () => false, isFile: () => true };
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    },
    realpathSync(p) {
      return p;
    },
    accessSync() {},
  };

  const baseEnv = {
    HOME: '/home/user',
    PATH: '/home/user/repo/sub:/opt/a:/opt/b:/opt/c:/opt/d:/usr/bin',
  };

  gitProbeCount = 0;
  const safeEnv = buildSafeHandoffEnv(baseEnv, {
    platform: 'linux',
    fs: mockFs,
    processCwd: '/home/user/repo/sub',
    cwd: '/home/user/repo/sub',
  });
  assert.equal(safeEnv.PATH, '/opt/a:/opt/b:/opt/c:/opt/d:/usr/bin');
  // processCwd + cwd are checked once during collectExcludedPosixDirs (2 entries), NOT 6x per PATH entry
  assert.ok(gitProbeCount <= 2, `Expected excluded roots to be collected once per buildSafeHandoffEnv, got ${gitProbeCount} .git probes`);

  gitProbeCount = 0;
  const agents = listTroubleshootingAgents(
    [
      { id: 'claude', name: 'Claude Code', installed: true, activePath: '/home/user/repo/sub/claude' },
      { id: 'codex', name: 'Codex CLI', installed: true, activePath: '/opt/b/codex' },
      { id: 'gemini', name: 'Gemini CLI', installed: true },
    ],
    {
      platform: 'linux',
      fs: mockFs,
      env: baseEnv,
      processCwd: '/home/user/repo/sub',
      cwd: '/home/user/repo/sub',
    }
  );
  assert.equal(agents.length, 3);
  assert.equal(agents.find((a) => a.id === 'claude')?.cmd, '/opt/a/claude', 'CWD-shadowed claude must fall back to safe PATH copy');
  assert.ok(gitProbeCount <= 2, `Expected excluded roots to be collected once per listTroubleshootingAgents, got ${gitProbeCount} .git probes`);
});

test('#178-4: skill status and version labels share one implementation and agree on multi-copy no-explicit-status skills', () => {
  assert.equal(tuiFormatSkillVersionTag, ecoFormatSkillVersionTag);
  assert.equal(tuiResolveSkillDuplicateStatus, ecoResolveSkillDuplicateStatus);

  assert.equal(ecoFormatSkillVersionTag('1.2.3'), 'v1.2.3');
  assert.equal(ecoFormatSkillVersionTag('v1.2.3'), 'v1.2.3');
  assert.equal(ecoFormatSkillVersionTag('git:deadbeef'), 'git:deadbeef');
  assert.equal(ecoFormatSkillVersionTag('  2.0.0  '), 'v2.0.0');

  // Conflicting known copyHashes without explicit duplicateStatus must classify as override
  // (including when an empty nested skill.copyHashes sits beside populated wrapper copyHashes)
  const conflictingHashesSkill = {
    id: 'override-skill',
    name: 'override-skill',
    copyHashes: [
      { path: '/a/SKILL.md', hash: 'aaa111' },
      { path: '/b/SKILL.md', hash: 'bbb222' },
    ],
  };
  assert.equal(ecoResolveSkillDuplicateStatus(conflictingHashesSkill), 'override');
  assert.equal(tuiResolveSkillDuplicateStatus(conflictingHashesSkill), 'override');
  assert.equal(
    ecoResolveSkillDuplicateStatus({
      skill: { copyHashes: [] },
      copyHashes: conflictingHashesSkill.copyHashes,
    }),
    'override'
  );

  const multiNoStatus = {
    id: 'multi-skill',
    name: 'multi-skill',
    paths: ['/a/SKILL.md', '/b/SKILL.md'],
    scopes: ['Claude', 'Agents'],
  };
  assert.equal(ecoResolveSkillDuplicateStatus(multiNoStatus), 'identical');
  assert.equal(tuiResolveSkillDuplicateStatus(multiNoStatus), 'identical');

  // Explicit statuses always take precedence over multi-copy fallback
  assert.equal(ecoResolveSkillDuplicateStatus({ ...multiNoStatus, duplicateStatus: 'unique' }), 'unique');
  assert.equal(ecoResolveSkillDuplicateStatus({ ...multiNoStatus, duplicateStatus: 'unverified' }), 'unverified');
  assert.equal(ecoResolveSkillDuplicateStatus({ ...multiNoStatus, duplicateStatus: 'override' }), 'override');

  // Both Installed and Ecosystem lists agree for the exact same multi-copy skill without explicit status
  const state = {
    harnesses: [],
    desktopApps: [],
    utilities: [],
    ecosystem: { skills: [multiNoStatus], mcpServers: [], mcpGroups: [], lsps: [], configs: [], rules: [], hooks: [] },
    tabFilter: { ecosystem: 'skill', installed: 'skill' },
    tabSort: { ecosystem: 'name', installed: 'name' },
  };
  const installedItem = getInstalledUnifiedList(state).find((it) => it.itemKind === 'skill');
  const ecoItem = getEcosystemItems(state).find((it) => it.kind === 'skill');
  assert.equal(installedItem?.duplicateStatus, 'identical');
  assert.equal(ecoItem?.duplicateStatus, 'identical');
});

test('#178-5: scroll height helpers stay in lockstep between navigation and rendering for settings and log modals', () => {
  // 1. Settings modal main view & pickers
  const sm = createSettingsModalState(
    {
      viewMode: 'full',
      autoRefreshOnStart: true,
      keepLatestOldBackup: true,
      desktopAppDetection: true,
    },
    Array.from({ length: 12 }, (_, i) => ({
      id: `tool-${i}`,
      name: `Tool ${i}`,
      installed: true,
      installedVersion: `1.0.${i}`,
    }))
  );
  // Enter search mode with empty/broad query that matches many rows or navigate General category in tight height
  for (const [W, H] of [
    [64, 12],
    [88, 13],
    [100, 18],
  ]) {
    sm.mode = 'main';
    sm.selected = 0;
    sm.scrollStart = 0;
    sm.focusPane = 'items';
    sm.searchQuery = 'a';
    for (let step = 0; step < 8; step++) {
      handleSettingsModalKey(sm, '', { name: 'down' }, {}, { totalW: W, totalH: H });
      const built = buildSettingsModal(sm, W, H, 'default');
      assert.equal(built.scrollStart, sm.scrollStart, `main settings scrollStart mismatch at ${W}x${H} step ${step}`);
      assert.ok(built.visibleCount >= 1);
    }

    // Pin & Ignore picker navigation vs render parity
    for (const pickerMode of ['pick-pin', 'pick-ignore']) {
      sm.mode = pickerMode;
      sm.subSelected = 0;
      sm.subScrollStart = 0;
      for (let step = 0; step < 10; step++) {
        handleSettingsModalKey(sm, '', { name: 'down' }, {}, { totalW: W, totalH: H });
        const built = buildSettingsModal(sm, W, H, 'default');
        assert.equal(built.scrollStart, sm.subScrollStart, `${pickerMode} scrollStart mismatch at ${W}x${H} step ${step}`);
        assert.ok(built.visibleCount >= 1);
      }
    }
  }
  // Direct helper sanity check
  const layout = getMainBodyLayout({ safeW: 90, boxW: 86, maxInnerH: 14 }, 20);
  assert.equal(layout.isTwoPane, true);
  assert.equal(layout.showHintLine, true);
  assert.equal(layout.bodyH, 9);
  assert.equal(getPickerVisibleHeight({ maxInnerH: 10 }, 12), 6);

  // 2. Log modal layout parity between getLogModalLayout, getLogModalViewportHeight, scrollLogModal, and renderLogModal
  const lines = Array.from({ length: 40 }, (_, i) => `log-line-${String(i).padStart(2, '0')}`);
  const cases = [
    { title: 'Plain', running: true, done: false, ok: false, lines, startedAt: Date.now(), follow: true },
    {
      title: 'Batch',
      running: true,
      done: false,
      ok: false,
      lines,
      startedAt: Date.now(),
      follow: true,
      batch: { total: 4, completed: 1, current: 2, currentLabel: 'Step 2' },
    },
    {
      title: 'Restart',
      running: false,
      done: true,
      ok: true,
      allowRestart: true,
      lines,
      startedAt: Date.now(),
      follow: true,
    },
  ];
  for (const baseModal of cases) {
    for (const totalH of [8, 12, 18]) {
      const m = { ...baseModal, scrollOffset: 0 };
      const logLayout = getLogModalLayout(m, totalH);
      assert.equal(getLogModalViewportHeight(m, totalH), logLayout.viewportH);
      scrollLogModal(m, -5, totalH);
      assert.equal(m.follow, false);
      assert.equal(m.scrollOffset, Math.max(0, lines.length - logLayout.viewportH - 5));
      const rendered = renderLogModal(m, 80, totalH, 0);
      assert.equal(rendered.length, totalH);
      const plain = stripAnsi(rendered.join('\n'));
      const firstExpected = lines[m.scrollOffset];
      const lastExpected = lines[m.scrollOffset + logLayout.viewportH - 1];
      assert.ok(plain.includes(firstExpected), `${m.title} H=${totalH} missing first visible line ${firstExpected}`);
      assert.ok(plain.includes(lastExpected), `${m.title} H=${totalH} missing last visible line ${lastExpected}`);
    }
  }
});

test('#178-6: renderDiffModal uses canonical banner and showDoctorAction fields only', () => {
  const base = {
    title: 'Diff · sample',
    leftLabel: 'A',
    rightLabel: 'B',
    diffResult: {
      identical: false,
      truncated: false,
      stats: { added: 1, removed: 0, modified: 0, unchanged: 1 },
      ops: [
        { type: 'equal', leftLine: 1, rightLine: 1, text: 'same' },
        { type: 'add', rightLine: 2, text: 'added' },
      ],
      hunks: [],
    },
  };

  // Canonical fields render banner and [d] doctor
  const withCanonical = stripAnsi(
    renderDiffModal({ ...base, banner: 'Version mismatch: v2.0.0 vs v1.0.0', showDoctorAction: true }, 100, 20).join('\n')
  );
  assert.ok(withCanonical.includes('Version mismatch: v2.0.0 vs v1.0.0'));
  assert.match(withCanonical, /\bdoctor\b/);

  // Deprecated duplicate field names are no longer read
  const withLegacyOnly = stripAnsi(
    renderDiffModal(
      {
        ...base,
        versionMismatchDetail: 'Legacy detail',
        versionMismatchBanner: '⚠ Legacy banner',
        canOpenDoctor: true,
      },
      100,
      20
    ).join('\n')
  );
  assert.equal(withLegacyOnly.includes('Legacy detail'), false);
  assert.equal(withLegacyOnly.includes('Legacy banner'), false);
  assert.equal(/\bdoctor\b/.test(withLegacyOnly), false);
});
});
