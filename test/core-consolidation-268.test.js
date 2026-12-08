import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';

import {
  captureSubprocess,
  captureSubprocessSync,
  normalizeExitOutcome,
} from '../src/subprocess.js';
import { execCapture } from '../src/scanner.js';
import { execCaptureAbortable } from '../src/desktop.js';
import { runSelfUpdate, checkSelfUpdate } from '../src/self-update.js';
import {
  redactSecretsText,
  redactSensitiveOutput,
  redactPemBlocks,
  redactJsonSecretValues,
  redactStandaloneJwts,
} from '../src/redaction.js';
import { redactSecretsText as diffRedactSecretsText } from '../src/diff.js';
import { redactSensitiveOutput as troubleshootRedactSensitiveOutput } from '../src/tui/troubleshoot.js';
import {
  redactSecretsText as ecoSharedRedactSecretsText,
  redactSensitiveOutput as ecoSharedRedactSensitiveOutput,
  redactHookDisplayText,
  lstatSafe as ecoLstatSafe,
  statSafe as ecoStatSafe,
  realpathSafe as ecoRealpathSafe,
  getWinPathExts as ecoGetWinPathExts,
  isExecutableFile as ecoIsExecutableFile,
} from '../src/ecosystem/shared.js';
import {
  writeFileAtomic,
  isPathInsideDir,
  lstatSafe,
  statSafe,
  realpathSafe,
  getWinPathExts,
  isExecutableFile,
} from '../src/fs-safe.js';
import { saveWslDistroCache, loadWslCache } from '../src/wsl.js';
import { groupMcpServers, normalizeTransport, isRemoteTransport } from '../src/ecosystem/mcp.js';
import { checkEcosystemHealth } from '../src/doctor.js';
import { getEcosystemItems } from '../src/tui/ecosystem.js';
import { removeDirFromEnvPath, runDedupeRemovalPlan } from '../src/updater.js';
import { sanitizeCliErrorText } from '../src/cli/shared.js';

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
    fs.rmSync(tmpRepo, { recursive: true, force: true });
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
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('#268: wsl and self-update cache writes are atomic with zero leftover temp files', async () => {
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
    await checkSelfUpdate({
      force: true,
      cacheFile: selfUpdateCache,
      installDir: tmpDir,
      fetchFn: async () => ({
        ok: true,
        status: 200,
        json: async () => ({
          tag_name: 'v2.9.0',
          html_url: 'https://github.com/ookla-ariel-ride/harness-mgr/releases/tag/v2.9.0',
          published_at: '2026-01-01T00:00:00Z',
        }),
      }),
    });
    assert.equal(fs.existsSync(selfUpdateCache), true);
    assert.equal(JSON.parse(fs.readFileSync(selfUpdateCache, 'utf8')).latestVersion, '2.9.0');
    assert.equal(fs.readdirSync(tmpDir).filter((f) => f.endsWith('.tmp')).length, 0);
    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(selfUpdateCache).mode & 0o777, 0o600);
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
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
