import test from 'node:test';
import assert from 'node:assert/strict';
import { syncBuiltinESMExports } from 'node:module';
import threads from 'node:worker_threads';
import { PassThrough } from 'node:stream';
import { Worker } from 'node:worker_threads';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { COMMAND_SPECS } from '../../src/cli/command-specs.js';
import { DEFAULT_CONFIG, normalizeConfig } from '../../src/config.js';
import { CACHE_COORD_DIR_NAME, withLockedCoordParent } from '../../src/coord-parents.js';
import { withCacheWipeLock } from '../../src/fs-safe.js';
import { validateCliJsonPayload } from '../../src/json-contracts.js';
import { clearLocalCachesAndActivityLog } from '../../src/local-data.js';
import { runWithInputSource } from '../../src/remote/capability.js';
import {
  ALLOWED_PAYLOAD_KEYS,
  ALLOWED_TELEMETRY_COMMANDS,
  ALLOWED_TUI_TABS,
  TELEMETRY_SCHEMA_VERSION,
  USAGE_STATS_FILENAME,
  buildTelemetryPayload,
  clearUsageStats,
  getTelemetryDisableReasons,
  getUsageStatsPath,
  isTelemetryEnabled,
  readUsageStats,
  recordTelemetryDeltas,
  recordTelemetryDeltasAsync,
  recordTelemetryEvent,
  resolveTelemetryPolicy,
  validateTelemetryPayload,
} from '../../src/telemetry.js';
import { ScreenController } from '../../src/tui/screen-controller.js';
import { createInitialTuiState } from '../../src/tui/state.js';
import { createSandbox as createSharedSandbox } from '../helpers/sandbox.js';
import { runHm as runSharedHm } from '../helpers/run-hm.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');

function buildMinimalPath() {
  const dirs = [path.dirname(process.execPath)];
  if (process.platform === 'win32') {
    dirs.push(path.join(process.env.SystemRoot || 'C:\\Windows', 'System32'));
  } else {
    dirs.push('/usr/bin', '/bin');
  }
  return [...new Set(dirs.filter(Boolean))].join(path.delimiter);
}

function createSandbox(prefix = 'hm-302-', { telemetry = undefined } = {}) {
  const initialCfg = { detectDesktopApps: false, offlineMode: true };
  if (telemetry !== undefined) initialCfg.telemetry = telemetry;
  const sb = createSharedSandbox({
    prefix,
    baseEnv: { PATH: buildMinimalPath() },
    deleteEnv: ['NO_COLOR'],
    extraEnv: {
      HM_OFFLINE: '1',
      HM_NO_PATH_CHECK: '1',
      HM_NO_DEPRECATION: '1',
      HM_DISABLE_HOST_DISCOVERY: '1',
      TERM: 'xterm-256color',
    },
    config: initialCfg,
  });
  const tmp = sb.root;
  fs.chmodSync(path.join(sb.configDir, 'config.json'), 0o600);

  const fetchStubPath = path.join(tmp, 'fetch-stub.mjs');
  const fetchLogPath = path.join(tmp, 'fetch-calls.log');
  fs.writeFileSync(
    fetchStubPath,
    [
      "import fs from 'node:fs';",
      `const logPath = ${JSON.stringify(fetchLogPath)};`,
      "globalThis.fetch = async (input) => {",
      "  const u = typeof input === 'string' ? input : input?.url || String(input);",
      "  fs.appendFileSync(logPath, u + '\\n', 'utf8');",
      "  throw new Error('telemetry test stub blocked outbound fetch: ' + u);",
      "};",
    ].join('\n') + '\n',
    'utf8'
  );

  return {
    tmp,
    home: sb.home,
    work: sb.work,
    configDir: sb.configDir,
    cacheDir: sb.cacheDir,
    backupDir: sb.backupDir,
    statsPath: path.join(sb.cacheDir, USAGE_STATS_FILENAME),
    fetchStubUrl: pathToFileURL(fetchStubPath).href,
    fetchLogPath,
    env(extra = {}) {
      const merged = { ...sb.env, ...extra };
      for (const [k, v] of Object.entries(merged)) {
        if (v === undefined) delete merged[k];
      }
      return merged;
    },
    cleanup: sb.cleanup,
  };
}

function runHm(args, sandbox, extraEnv = {}) {
  return runSharedHm(
    args,
    { env: sandbox.env(extraEnv), cwd: sandbox.work },
    {},
    { nodeArgs: ['--import', sandbox.fetchStubUrl], stdio: ['ignore', 'pipe', 'pipe'], timeout: 25_000 }
  );
}

// ── 1. Default OFF, strict opt-in, and fail-closed config parsing ────────────

test('#302: telemetry defaults strictly to false and only literal true opts in', () => {
  assert.equal(DEFAULT_CONFIG.telemetry, false);
  assert.equal(normalizeConfig({}).telemetry, false);

  for (const invalidVal of ['true', 'on', '1', 1, null, undefined, [], {}]) {
    assert.equal(
      normalizeConfig({ telemetry: invalidVal }).telemetry,
      false,
      `non-boolean/non-true telemetry=${JSON.stringify(invalidVal)} must remain false`
    );
  }
  assert.equal(normalizeConfig({ telemetry: true }).telemetry, true);

  // Unreadable or corrupt configDir fails closed
  const sb = createSandbox('hm-302-corrupt-cfg-');
  try {
    fs.writeFileSync(path.join(sb.configDir, 'config.json'), '{not-valid-json', 'utf8');
    const policy = resolveTelemetryPolicy({ configDir: sb.configDir, env: {} });
    assert.equal(policy.optedIn, false);
    assert.equal(policy.enabled, false);
    assert.equal(policy.networkTransmission, false);
    assert.equal(policy.reason, 'not-opted-in');
  } finally {
    sb.cleanup();
  }
});

// ── 2. Hard suppression precedence (DO_NOT_TRACK, HM_NO_TELEMETRY, CI, --no-input, --json) ──

test('#302: DO_NOT_TRACK, HM_NO_TELEMETRY, CI, --ci, --no-input, and --json suppress telemetry across all modes', () => {
  const optedIn = { telemetry: true };
  assert.equal(isTelemetryEnabled({ config: optedIn, env: {} }), true);
  assert.equal(isTelemetryEnabled({ config: { telemetry: false }, env: { DO_NOT_TRACK: '0', HM_NO_TELEMETRY: '0' } }), false);

  const envGates = [
    { env: { DO_NOT_TRACK: '1' }, token: 'DO_NOT_TRACK' },
    { env: { DO_NOT_TRACK: 'true' }, token: 'DO_NOT_TRACK' },
    { env: { HM_NO_TELEMETRY: '1' }, token: 'HM_NO_TELEMETRY' },
    { env: { HM_NO_TELEMETRY: 'true' }, token: 'HM_NO_TELEMETRY' },
    { env: { CI: '1' }, token: 'CI' },
    { env: { CI: 'true' }, token: 'CI' },
  ];
  for (const gate of envGates) {
    const policy = resolveTelemetryPolicy({ config: optedIn, env: gate.env });
    assert.equal(policy.optedIn, true);
    assert.equal(policy.enabled, false);
    assert.equal(policy.networkTransmission, false);
    assert.ok(policy.suppressedBy.includes(gate.token));
  }

  // Explicitly false/0 opt-out values do NOT suppress an opted-in user
  assert.equal(
    isTelemetryEnabled({ config: optedIn, env: { DO_NOT_TRACK: '0', HM_NO_TELEMETRY: 'false', CI: '0' } }),
    true
  );

  // CLI flags suppress even when env is completely clean
  for (const [flag, token] of [
    ['--ci', '--ci'],
    ['--no-input', '--no-input'],
    ['--json', '--json'],
  ]) {
    const policy = resolveTelemetryPolicy({ config: optedIn, env: {}, flags: new Set([flag]) });
    assert.equal(policy.enabled, false, `${flag} must disable telemetry`);
    assert.ok(policy.suppressedBy.includes(token));
  }

  assert.deepEqual(
    getTelemetryDisableReasons({
      env: { DO_NOT_TRACK: '1', HM_NO_TELEMETRY: '1', CI: '1' },
      flags: new Set(['--ci', '--no-input', '--json']),
      noInput: true,
    }),
    ['DO_NOT_TRACK', 'HM_NO_TELEMETRY', 'CI', '--ci', '--no-input', '--json']
  );
});

// ── 3. Local-only counter writes: mode 0600, zero writes when disabled, symlink refusal ──

test('#302: recordTelemetryEvent writes atomic 0600 JSON only when enabled and rejects symlinks/disallowed buckets', () => {
  const sb = createSandbox('hm-302-rec-');
  try {
    // 3a. Default OFF -> zero writes, does not create usage-stats.json
    const offRes = recordTelemetryEvent('command', 'status', {
      config: { telemetry: false },
      env: {},
      cacheDir: sb.cacheDir,
    });
    assert.equal(offRes.recorded, false);
    assert.equal(offRes.reason, 'not-opted-in');
    assert.equal(fs.existsSync(sb.statsPath), false);

    // 3b. Opted in but suppressed -> zero writes
    for (const opts of [
      { env: { DO_NOT_TRACK: '1' } },
      { env: { HM_NO_TELEMETRY: '1' } },
      { env: { CI: '1' } },
      { env: {}, flags: new Set(['--no-input']) },
      { env: {}, flags: new Set(['--json']) },
    ]) {
      const supRes = recordTelemetryEvent('command', 'status', {
        config: { telemetry: true },
        cacheDir: sb.cacheDir,
        ...opts,
      });
      assert.equal(supRes.recorded, false);
      assert.equal(fs.existsSync(sb.statsPath), false);
    }

    // 3c. Disallowed buckets (paths, secrets, unknown commands/tabs) are never recorded
    for (const [kind, bucket] of [
      ['command', '/Users/alice/secret-repo'],
      ['command', 'ghp_SecretToken123'],
      ['command', 'not-a-command'],
      ['tuiTab', 'settings-secret'],
      ['other', 'status'],
    ]) {
      const badRes = recordTelemetryEvent(/** @type {any} */ (kind), bucket, {
        config: { telemetry: true },
        env: {},
        cacheDir: sb.cacheDir,
      });
      assert.equal(badRes.recorded, false);
      assert.equal(fs.existsSync(sb.statsPath), false);
    }

    // 3d. Enabled + allowlisted -> writes atomic 0600 JSON
    const ok1 = recordTelemetryEvent('command', 'status', {
      config: { telemetry: true },
      env: {},
      cacheDir: sb.cacheDir,
    });
    assert.equal(ok1.recorded, true);
    assert.equal(ok1.path, sb.statsPath);
    assert.equal(fs.existsSync(sb.statsPath), true);
    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(sb.statsPath).mode & 0o777, 0o600);
    }

    recordTelemetryEvent('command', 'status', { config: { telemetry: true }, env: {}, cacheDir: sb.cacheDir });
    recordTelemetryEvent('tuiTab', 'doctor', { config: { telemetry: true }, env: {}, cacheDir: sb.cacheDir });

    const readBack = readUsageStats({ cacheDir: sb.cacheDir });
    assert.equal(readBack.exists, true);
    assert.equal(readBack.valid, true);
    assert.deepEqual(readBack.stats.command, { status: 2 });
    assert.deepEqual(readBack.stats.tuiTab, { doctor: 1 });

    // 3e. Busy cache lock drops counter write immediately (waitMs: 0) without blocking
    const lockBusyRes = withCacheWipeLock(sb.cacheDir, () =>
      recordTelemetryEvent('command', 'desktop', {
        config: { telemetry: true },
        env: {},
        cacheDir: sb.cacheDir,
      })
    );
    assert.equal(lockBusyRes.recorded, false);
    assert.equal(lockBusyRes.reason, 'lock-busy');
    assert.deepEqual(readUsageStats({ cacheDir: sb.cacheDir }).stats.command, { status: 2 });

    // 3f. Unreadable usage-stats.json preserves existing data and skips write
    if (process.platform !== 'win32' && typeof process.getuid === 'function' && process.getuid() !== 0) {
      fs.chmodSync(sb.statsPath, 0o000);
      try {
        const unreadRes = recordTelemetryEvent('command', 'desktop', {
          config: { telemetry: true },
          env: {},
          cacheDir: sb.cacheDir,
        });
        assert.equal(unreadRes.recorded, false);
        assert.equal(unreadRes.reason, 'unreadable-stats');
      } finally {
        fs.chmodSync(sb.statsPath, 0o600);
      }
      assert.deepEqual(readUsageStats({ cacheDir: sb.cacheDir }).stats.command, { status: 2 });
    }

    // 3g. Clear removes usage-stats.json cleanly
    const cleared = clearUsageStats({ cacheDir: sb.cacheDir });
    assert.equal(cleared.ok, true);
    assert.equal(cleared.removed, true);
    assert.equal(fs.existsSync(sb.statsPath), false);

    // 3h. Symlink trap: refuses to follow or overwrite symlinked usage-stats.json
    if (process.platform !== 'win32') {
      const targetFile = path.join(sb.tmp, 'victim.txt');
      fs.writeFileSync(targetFile, 'KEEP_INTACT', 'utf8');
      fs.symlinkSync(targetFile, sb.statsPath);

      const symRec = recordTelemetryEvent('command', 'status', {
        config: { telemetry: true },
        env: {},
        cacheDir: sb.cacheDir,
      });
      assert.equal(symRec.recorded, false);
      assert.equal(symRec.reason, 'unsafe-target');
      assert.equal(fs.readFileSync(targetFile, 'utf8'), 'KEEP_INTACT');

      const symClr = clearUsageStats({ cacheDir: sb.cacheDir });
      assert.equal(symClr.ok, false);
      assert.equal(fs.readFileSync(targetFile, 'utf8'), 'KEEP_INTACT');
    }
  } finally {
    sb.cleanup();
  }
});

// ── 4. Schema validation & strict zero-leak guarantees ───────────────────────

test('#302: validateTelemetryPayload and buildTelemetryPayload strip/reject paths, secrets, hostnames, and machine IDs', () => {
  const sb = createSandbox('hm-302-schema-', { telemetry: true });
  try {
    // Inject tampered data (paths, tokens, sentinel hostname/username, UUID, unknown keys) into usage-stats.json
    const secretToken = 'ghp_SuperSecretToken998877';
    const fakeGuid = '12345678-90ab-4def-8123-456789abcdef';
    const sentinelHost = 'workstation-alpha-9988.local';
    const sentinelUser = 'alice-dev-sentinel';
    fs.writeFileSync(
      sb.statsPath,
      JSON.stringify({
        schemaVersion: 1,
        os: 'darwin',
        arch: 'arm64',
        hmVersion: '2.15.0',
        nodeMajor: 22,
        environmentId: fakeGuid,
        hostname: sentinelHost,
        user: sentinelUser,
        cwd: sb.work,
        secret: secretToken,
        command: {
          status: 3,
          '/Users/alice/.ssh/id_rsa': 99,
          'claude --dangerously-skip-permissions': 5,
          [secretToken]: 1,
        },
        tuiTab: {
          ecosystem: 2,
          '/tmp/evil': 1,
        },
      }),
      'utf8'
    );

    const built = buildTelemetryPayload({ cacheDir: sb.cacheDir });
    assert.equal(built.ok, true, built.errors.join('; '));
    assert.ok(built.payload);
    assert.deepEqual(Object.keys(built.payload).sort(), [...ALLOWED_PAYLOAD_KEYS].sort());
    assert.deepEqual(built.payload.command, { status: 3 });
    assert.deepEqual(built.payload.tuiTab, { ecosystem: 2 });

    // Historical `self-update` counts merge into `update` without dropping saved data (#518)
    fs.writeFileSync(
      getUsageStatsPath({ cacheDir: sb.cacheDir }),
      JSON.stringify({
        schemaVersion: 1,
        command: { status: 2, update: 4, 'self-update': 3 },
        tuiTab: { installed: 1 },
      }),
      'utf8'
    );
    const merged = buildTelemetryPayload({ cacheDir: sb.cacheDir });
    assert.equal(merged.ok, true, merged.errors.join('; '));
    assert.deepEqual(merged.payload.command, { status: 2, update: 7 });

    // Saved v1 previews bypass the on-disk migration when passed to the public validator.
    const preview = { ...built.payload, schemaVersion: 1, hmVersion: '2.11.0', command: { 'self-update': 3, update: 4 } };
    assert.equal(validateCliJsonPayload('telemetry', preview).ok, true);
    for (const command of [{ 'self-update': 0 }, { selfupdate: 3 }]) {
      assert.equal(validateCliJsonPayload('telemetry', { ...preview, command }).ok, false);
    }

    // ALLOWED_TELEMETRY_COMMANDS stays in exact lockstep with COMMAND_SPECS + 'tui'
    assert.deepEqual(
      [...ALLOWED_TELEMETRY_COMMANDS].sort(),
      [...new Set([...COMMAND_SPECS.map((s) => s.name), 'tui'])].sort()
    );

    // Pure schema module stays import-free so `harness-mgr/contracts` performs zero filesystem/platform probes
    const schemaSrc = fs.readFileSync(path.join(REPO_ROOT, 'src', 'telemetry-schema.js'), 'utf8');
    assert.equal(/^\s*(import|export\s+\{[^}]*\}\s+from|export\s+\*\s+from)\b/m.test(schemaSrc), false);

    // Contract validation rejects invalid totals or non-string suppression entries
    assert.equal(
      validateCliJsonPayload('telemetry', {
        schemaVersion: 1,
        command: 'telemetry',
        subcommand: 'status',
        optedIn: false,
        enabled: false,
        networkTransmission: false,
        suppressedBy: [123],
        statsPath: sb.statsPath,
        statsExists: true,
        totals: { commands: 0, tuiTabs: 0 },
      }).ok,
      false
    );
    assert.equal(
      validateCliJsonPayload('telemetry', {
        schemaVersion: 1,
        command: 'telemetry',
        subcommand: 'status',
        optedIn: false,
        enabled: false,
        networkTransmission: false,
        suppressedBy: [],
        statsPath: sb.statsPath,
        statsExists: true,
        totals: { commands: -1 },
      }).ok,
      false
    );

    const serialized = JSON.stringify(built.payload);
    for (const forbidden of [
      sb.home,
      sb.work,
      sb.cacheDir,
      sb.configDir,
      secretToken,
      fakeGuid,
      sentinelHost,
      sentinelUser,
      '/',
      '\\',
    ]) {
      assert.equal(serialized.includes(forbidden), false, `Payload leaked forbidden substring "${forbidden}": ${serialized}`);
    }

    // Validator rejects tampered payloads directly
    assert.equal(validateTelemetryPayload({ ...built.payload, environmentId: fakeGuid }).ok, false);
    assert.equal(validateTelemetryPayload({ ...built.payload, command: { '/etc/passwd': 1 } }).ok, false);
    assert.equal(validateTelemetryPayload({ ...built.payload, tuiTab: { secret: 1 } }).ok, false);
    assert.equal(validateTelemetryPayload({ ...built.payload, command: { status: 0 } }).ok, false);
    assert.equal(validateTelemetryPayload({ ...built.payload, command: { status: 1.5 } }).ok, false);
    assert.equal(validateTelemetryPayload({ ...built.payload, os: 'my-custom-host' }).ok, false);
    assert.equal(validateTelemetryPayload({ ...built.payload, hmVersion: '../evil' }).ok, false);
    assert.equal(validateTelemetryPayload({ ...built.payload, nodeMajor: -1 }).ok, false);
  } finally {
    sb.cleanup();
  }
});

// ── 5. End-to-end CLI controls, zero-network, suppression gates, and purge ──

test('#302: CLI commands respect default OFF, DO_NOT_TRACK/HM_NO_TELEMETRY/CI/--no-input/--json, preview, and off', () => {
  const sb = createSandbox('hm-302-cli-');
  const secretToken = 'sk-test-secret-do-not-leak-4455';
  const envGuid = 'a1b2c3d4-e5f6-4a7b-8c9d-0123456789ab';

  try {
    // Seed config with environmentId + credential-bearing registryUrl to verify preview never leaks them
    const cfgPath = path.join(sb.configDir, 'config.json');
    const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    cfg.environmentId = envGuid;
    cfg.registryUrl = `https://user:${secretToken}@registry.example.com/catalog/registry.json?token=${secretToken}`;
    fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2), 'utf8');

    // 5a. Default OFF: `hm status` writes ZERO stats and makes ZERO network requests (fetch stub active)
    const stDefault = runHm(['status'], sb);
    assert.equal(stDefault.status, 0, stDefault.stderr || stDefault.stdout);
    assert.equal(fs.existsSync(sb.statsPath), false, 'default OFF must never create usage-stats.json');

    // 5b. `hm telemetry status` is read-only and reports OFF
    const statusOff = runHm(['telemetry', 'status', '--json'], sb);
    assert.equal(statusOff.status, 0, statusOff.stderr || statusOff.stdout);
    const statusOffJson = JSON.parse(statusOff.stdout);
    assert.equal(validateCliJsonPayload('telemetry', statusOffJson).ok, true);
    assert.equal(statusOffJson.optedIn, false);
    assert.equal(statusOffJson.enabled, false);
    assert.equal(statusOffJson.networkTransmission, false);
    assert.equal(fs.existsSync(sb.statsPath), false);

    // 5c. Opt-in via `hm config telemetry on`
    const optIn = runHm(['config', 'telemetry', 'on'], sb);
    assert.equal(optIn.status, 0, optIn.stderr || optIn.stdout);
    assert.match(optIn.stdout, /local usage metrics.*ON/i);
    assert.equal(JSON.parse(fs.readFileSync(cfgPath, 'utf8')).telemetry, true);

    // 5d. `hm status` now records command.status = 1 locally (offline, zero network)
    const st1 = runHm(['status'], sb);
    assert.equal(st1.status, 0, st1.stderr || st1.stdout);
    assert.equal(fs.existsSync(sb.statsPath), true);
    assert.equal(JSON.parse(fs.readFileSync(sb.statsPath, 'utf8')).command.status, 1);

    // 5e. Every suppression gate and read-only startup command blocks recording on real CLI runs
    const suppressedRuns = [
      { args: ['status'], env: { DO_NOT_TRACK: '1' } },
      { args: ['status'], env: { HM_NO_TELEMETRY: '1' } },
      { args: ['status'], env: { CI: '1' } },
      { args: ['status', '--ci'], env: {} },
      { args: ['status', '--no-input'], env: {} },
      { args: ['status', '--json'], env: {} },
      { args: ['desktop', '--no-input'], env: {} },
      { args: ['statusline', 'render'], env: {} },
    ];
    for (const run of suppressedRuns) {
      const res = runHm(run.args, sb, run.env);
      assert.equal(res.status, 0, `hm ${run.args.join(' ')} failed: ${res.stderr}`);
      const cur = JSON.parse(fs.readFileSync(sb.statsPath, 'utf8'));
      assert.deepEqual(cur.command, { status: 1 }, `Suppression gate failed for ${JSON.stringify(run)}`);
    }

    // 5f. Second unsuppressed command increments cleanly
    const desktopRun = runHm(['desktop'], sb);
    assert.equal(desktopRun.status, 0, desktopRun.stderr || desktopRun.stdout);
    assert.deepEqual(JSON.parse(fs.readFileSync(sb.statsPath, 'utf8')).command, { desktop: 1, status: 1 });

    // 5g. `hm telemetry preview` and `hm telemetry preview --json` emit exact schema-validated JSON with zero leaks
    for (const previewArgs of [['telemetry', 'preview'], ['telemetry', 'preview', '--json']]) {
      const prev = runHm(previewArgs, sb);
      assert.equal(prev.status, 0, prev.stderr || prev.stdout);
      const parsed = JSON.parse(prev.stdout);
      assert.equal(validateTelemetryPayload(parsed).ok, true);
      assert.equal(validateCliJsonPayload('telemetry', parsed).ok, true);
      assert.equal(parsed.schemaVersion, TELEMETRY_SCHEMA_VERSION);
      assert.deepEqual(parsed.command, { desktop: 1, status: 1 });
      assert.deepEqual(parsed.tuiTab, {});
      for (const secret of [sb.home, sb.work, sb.cacheDir, sb.configDir, secretToken, envGuid]) {
        assert.equal(prev.stdout.includes(secret), false, `preview leaked "${secret}": ${prev.stdout}`);
      }
    }

    // 5h. `hm telemetry off` disables telemetry and stops future recording
    const turnOff = runHm(['telemetry', 'off', '--json'], sb);
    assert.equal(turnOff.status, 0, turnOff.stderr || turnOff.stdout);
    const turnOffJson = JSON.parse(turnOff.stdout);
    assert.equal(validateCliJsonPayload('telemetry', turnOffJson).ok, true);
    assert.equal(turnOffJson.ok, true);
    assert.equal(turnOffJson.optedIn, false);
    assert.equal(JSON.parse(fs.readFileSync(cfgPath, 'utf8')).telemetry, false);

    const stAfterOff = runHm(['status'], sb);
    assert.equal(stAfterOff.status, 0);
    assert.deepEqual(JSON.parse(fs.readFileSync(sb.statsPath, 'utf8')).command, { desktop: 1, status: 1 });

    // 5i. Unknown telemetry subcommand exits 2
    const badSub = runHm(['telemetry', 'upload'], sb);
    assert.equal(badSub.status, 2);

    // 5j. `hm config show` surfaces telemetry, and `hm config purge --yes` removes usage-stats.json
    const cfgShow = runHm(['config', 'show'], sb);
    assert.equal(cfgShow.status, 0);
    assert.match(cfgShow.stdout, /telemetry:\s+off/);

    const purgeRes = runHm(['config', 'purge', '--yes'], sb);
    assert.equal(purgeRes.status, 0, purgeRes.stderr || purgeRes.stdout);
    assert.equal(fs.existsSync(sb.statsPath), false, 'hm config purge --yes must remove usage-stats.json');

    // 5k. Shell completions expose telemetry subcommand
    for (const sh of ['bash', 'zsh', 'fish', 'pwsh']) {
      const comp = runHm(['completion', sh], sb);
      assert.equal(comp.status, 0, `completion ${sh} failed`);
      assert.ok(comp.stdout.includes('telemetry'), `completion ${sh} must include telemetry`);
    }

    assert.equal(fs.existsSync(sb.fetchLogPath), false, 'Phase 1 telemetry must never attempt fetch calls');
  } finally {
    sb.cleanup();
  }
});

test('#302: corrupt or unrecognized usage-stats.json fails closed without modifying file or configDir', (t) => {
  const sb = createSandbox('hm-302-corrupt-', { telemetry: true });
  try {
    // Windows derives the lock parent from os.userInfo(), not HOME. Use a private
    // fixture so the host profile ACL probe cannot mask the corrupt-data result.
    const coordDir = path.join(sb.home, CACHE_COORD_DIR_NAME);
    if (process.platform === 'win32') {
      fs.mkdirSync(coordDir, { mode: 0o700 });
      t.mock.method(os, 'userInfo', () => ({ homedir: sb.home }));
    }
    for (const badContent of [
      '{not-valid-json',
      JSON.stringify({ schemaVersion: 2, command: { status: 1 }, tuiTab: {} }),
      JSON.stringify({ schemaVersion: 1, command: [], tuiTab: {} }),
      JSON.stringify({ schemaVersion: 1, command: {}, tuiTab: 'bad' }),
    ]) {
      fs.writeFileSync(sb.statsPath, badContent, { encoding: 'utf8', mode: 0o600 });
      assert.equal(readUsageStats({ cacheDir: sb.cacheDir }).valid, false);
      assert.equal(buildTelemetryPayload({ cacheDir: sb.cacheDir }).ok, false);
      assert.equal(buildTelemetryPayload({ cacheDir: sb.cacheDir }).status, 'corrupt');
      const rec = withLockedCoordParent(coordDir, () => recordTelemetryEvent('command', 'status', {
        config: { telemetry: true },
        configDir: sb.configDir,
        cacheDir: sb.cacheDir,
        env: sb.env(),
      }));
      assert.equal(rec.recorded, false);
      assert.equal(rec.reason, 'corrupt-stats');
      assert.equal(fs.readFileSync(sb.statsPath, 'utf8'), badContent);

      const beforeCfgEntries = fs.readdirSync(sb.configDir).sort();
      const beforeCfgText = fs.readFileSync(path.join(sb.configDir, 'config.json'), 'utf8');
      assert.equal(runHm(['telemetry', 'status'], sb).status, 1);
      assert.equal(runHm(['telemetry', 'preview'], sb).status, 1);
      assert.equal(fs.readFileSync(sb.statsPath, 'utf8'), badContent);
      assert.deepEqual(fs.readdirSync(sb.configDir).sort(), beforeCfgEntries);
      assert.equal(fs.readFileSync(path.join(sb.configDir, 'config.json'), 'utf8'), beforeCfgText);
    }
    assert.equal(fs.existsSync(sb.fetchLogPath), false);
  } finally {
    sb.cleanup();
  }
});

// Workers do not inherit the parent test's os.userInfo mock. Preload the
// private profile inside the real worker, leaving its entry point and data intact.
function isolateWorkerProfile(t) {
  const { Worker } = threads;
  const preload = new URL('../helpers/telemetry-profile.js', import.meta.url).href;
  const mock = t.mock.method(threads, 'Worker', function (url, options) {
    return new Worker(url, { ...options, execArgv: ['--import', preload] });
  });
  syncBuiltinESMExports();
  t.after(() => {
    mock.mock.restore();
    syncBuiltinESMExports();
  });
}

test('#302: recordTelemetryDeltasAsync batches writes off-thread and respects on-disk opt-out', async (t) => {
  const sb = createSandbox('hm-302-worker-', { telemetry: true });
  try {
    if (process.platform === 'win32') isolateWorkerProfile(t);
    const res = await recordTelemetryDeltasAsync(
      { command: { doctor: 2 }, tuiTab: { ecosystem: 1 } },
      { configDir: sb.configDir, cacheDir: sb.cacheDir, env: sb.env() }
    );
    assert.equal(res.recorded, true, res.reason || 'worker batch write failed');
    if (process.platform === 'win32') {
      assert.ok(fs.statSync(path.join(sb.home, CACHE_COORD_DIR_NAME)).isDirectory());
    }
    const stats = readUsageStats({ cacheDir: sb.cacheDir }).stats;
    assert.deepEqual(stats.command, { doctor: 2 });
    assert.deepEqual(stats.tuiTab, { ecosystem: 1 });

    // Flipping telemetry off on disk stops delta writes before lock acquisition cleanly
    fs.writeFileSync(
      path.join(sb.configDir, 'config.json'),
      JSON.stringify({ detectDesktopApps: false, offlineMode: true, telemetry: false }, null, 2),
      'utf8'
    );
    const deniedSync = recordTelemetryDeltas(
      { command: { status: 1 } },
      { configDir: sb.configDir, cacheDir: sb.cacheDir, env: sb.env() }
    );
    assert.equal(deniedSync.recorded, false);
    assert.equal(deniedSync.reason, 'not-opted-in');
    const deniedAsync = await recordTelemetryDeltasAsync(
      { command: { status: 1 } },
      { configDir: sb.configDir, cacheDir: sb.cacheDir, env: sb.env() }
    );
    assert.equal(deniedAsync.recorded, false);
    assert.equal(deniedAsync.reason, 'not-opted-in');
    assert.deepEqual(readUsageStats({ cacheDir: sb.cacheDir }).stats.command, { doctor: 2 });
  } finally {
    sb.cleanup();
  }
});

test('#1367: Windows telemetry worker retries only transient lock failures and rechecks consent', async (t) => {
  const transient = ['EPERM', 'EBUSY', 'EACCES', 'EEXIST'];
  for (const scenario of [
    { name: 'sharing violations and contention', faults: transient, reason: null },
    { name: 'persistent sharing violation', faults: Array(8).fill('EBUSY'), persistent: true, reason: 'lock-error' },
    { name: 'permanent I/O failure', faults: ['ENOSPC'], reason: 'lock-error' },
    { name: 'purge during backoff', faults: ['EPERM'], optOut: true, reason: 'not-opted-in' },
    { name: 'profile ACL denial', faults: [], deny: true, reason: 'lock-error' },
  ]) {
    await t.test(scenario.name, { timeout: 15_000 }, async (t) => {
      const sb = createSandbox('hm-1367-', { telemetry: true });
      t.after(() => sb.cleanup());
      const worker = new Worker(new URL('../helpers/telemetry-lock-worker.js', import.meta.url), {
        env: sb.env(),
        workerData: {
          __hmTelemetryWorker: true,
          home: fs.realpathSync.native(sb.home),
          ...scenario,
          deltas: { command: { doctor: 2 }, tuiTab: { ecosystem: 1 } },
          opts: { configDir: sb.configDir, cacheDir: sb.cacheDir },
        },
      });
      t.after(() => worker.terminate());
      const attempts = [];
      const results = [];
      await new Promise((resolve, reject) => {
        worker.on('message', msg => msg.attempt ? attempts.push(msg.attempt) : results.push(msg));
        worker.once('error', reject);
        worker.once('exit', code => code ? reject(new Error(`Worker exited ${code}`)) : resolve());
      });
      assert.equal(results.length, 1);
      assert.equal(results[0].reason, scenario.reason);
      assert.equal(results[0].recorded, scenario.reason === null);
      if (scenario.persistent) {
        // One initial open and at most six transient retries within the lock deadline.
        assert.ok(attempts.length > 1 && attempts.length <= 7);
      } else {
        const acquired = !scenario.reason || scenario.optOut;
        assert.deepEqual(attempts, acquired ? [...scenario.faults, 'success'] : scenario.faults);
      }
      assert.deepEqual(fs.readdirSync(path.join(sb.home, CACHE_COORD_DIR_NAME)), []);
      if (scenario.reason) {
        assert.equal(fs.existsSync(sb.statsPath), false);
      } else {
        const { stats } = readUsageStats({ cacheDir: sb.cacheDir });
        assert.deepEqual(stats.command, { doctor: 2 });
        assert.deepEqual(stats.tuiTab, { ecosystem: 1 });
      }
    });
  }
});

// ── 6. TUI tab tracking + clearLocalCachesAndActivityLog cleanup ─────────────

test('#302: ScreenController batches tuiTab counts off input thread, skips unprivileged remote input, and honors opt-out', async () => {
  const sb = createSandbox('hm-302-tui-', { telemetry: true });
  try {
    const state = createInitialTuiState({
      config: { ...DEFAULT_CONFIG, viewMode: 'full', telemetry: true },
      effectiveUi: {
        viewMode: 'full',
        showRamChip: true,
        showDoctorChip: true,
        showWslChip: true,
        showThemeHint: true,
        inspectorMode: 'split',
        tabs: { installed: true, discover: true, doctor: true, ecosystem: true },
        visibleTabIds: ['installed', 'discover', 'doctor', 'ecosystem'],
        density: 'comfortable',
        reducedMotion: true,
        asciiMode: false,
        isCliViewOverride: false,
      },
      appVersion: '2.15.0',
    });

    const mockSession = {
      opts: { oscTitleEnabled: false, oscProgressEnabled: false, telemetrySuppressed: false },
      cfg: { oscProgress: false },
      passedRemoteOpts: { allowMutations: false },
      state,
      env: {},
      flags: null,
      stdout: new PassThrough(),
      notices: { clearToastTimer: () => {} },
      lifecycle: { exited: false, trackAdvisorOp: (p) => p },
      services: {
        shouldEmitTerminalOsc: () => false,
        shouldEmitOscProgress: () => false,
        recordTelemetryDeltasAsync: (deltas, opts) =>
          Promise.resolve(recordTelemetryDeltas(deltas, { ...opts, configDir: sb.configDir, cacheDir: sb.cacheDir })),
      },
    };
    const screen = new ScreenController(/** @type {any} */ (mockSession));

    // Switch to discover (1), doctor (2), ecosystem (3), plus explicit recordTabVisit path
    screen.selectVisibleTab(1);
    screen.selectVisibleTab(2);
    screen.selectVisibleTab(3);
    // Selecting same tab again does not double count
    screen.selectVisibleTab(3);
    screen.recordTabVisit('doctor', 'ecosystem');
    screen.recordTabVisit('doctor', 'doctor');

    // Batched in memory: zero synchronous disk write occurred on the input thread
    assert.equal(fs.existsSync(sb.statsPath), false);

    await screen.flushTabTelemetry();
    const stats = readUsageStats({ cacheDir: sb.cacheDir }).stats;
    assert.deepEqual(stats.tuiTab, { discover: 1, doctor: 2, ecosystem: 1 });
    for (const tabKey of Object.keys(stats.tuiTab)) {
      assert.ok(ALLOWED_TUI_TABS.has(tabKey));
    }
    assert.ok(ALLOWED_TELEMETRY_COMMANDS.has('tui'));

    // Unprivileged remote navigation updates the active tab without writing telemetry
    runWithInputSource('remote', () => {
      screen.selectVisibleTab(0);
      screen.recordTabVisit('discover', 'installed');
    });
    assert.equal(state.tab, 0);
    await screen.flushTabTelemetry();
    assert.deepEqual(readUsageStats({ cacheDir: sb.cacheDir }).stats.tuiTab, {
      discover: 1,
      doctor: 2,
      ecosystem: 1,
    });

    // DO_NOT_TRACK=1 prevents further tab recording
    mockSession.env = { DO_NOT_TRACK: '1' };
    screen.selectVisibleTab(1);
    await screen.flushTabTelemetry();
    assert.deepEqual(readUsageStats({ cacheDir: sb.cacheDir }).stats.tuiTab, {
      discover: 1,
      doctor: 2,
      ecosystem: 1,
    });

    // External opt-out on disk stops an already-open TUI session immediately even if state.config.telemetry is stale true
    mockSession.env = {};
    fs.writeFileSync(
      path.join(sb.configDir, 'config.json'),
      JSON.stringify({ detectDesktopApps: false, offlineMode: true, telemetry: false }, null, 2),
      'utf8'
    );
    screen.selectVisibleTab(2);
    await screen.flushTabTelemetry();
    assert.deepEqual(readUsageStats({ cacheDir: sb.cacheDir }).stats.tuiTab, {
      discover: 1,
      doctor: 2,
      ecosystem: 1,
    });

    // clearLocalCachesAndActivityLog wipes usage-stats.json while leaving config.json intact
    const wipeRes = clearLocalCachesAndActivityLog({
      configDir: sb.configDir,
      cacheDir: sb.cacheDir,
      backupDir: sb.backupDir,
    });
    assert.equal(wipeRes.ok, true, JSON.stringify(wipeRes.errors));
    assert.equal(fs.existsSync(sb.statsPath), false);
    assert.equal(fs.existsSync(path.join(sb.configDir, 'config.json')), true);
  } finally {
    sb.cleanup();
  }
});

test('#302: subprocess createSession isolates mock TTY tests and headless suppression against real HM_CACHE_DIR', () => {
  const sb = createSandbox('hm-302-subproc-session-', { telemetry: true });
  try {
    const preExisting = JSON.stringify({
      schemaVersion: 1,
      os: 'darwin',
      arch: 'arm64',
      hmVersion: '2.15.0',
      nodeMajor: 22,
      command: { status: 2 },
      tuiTab: {},
    });
    fs.writeFileSync(sb.statsPath, preExisting, { encoding: 'utf8', mode: 0o600 });

    const script = `
      import { EventEmitter } from 'node:events';
      import { PassThrough } from 'node:stream';
      import assert from 'node:assert/strict';
      import { DEFAULT_CONFIG } from './src/config.js';
      import { createSession } from './src/tui/session.js';
      const makeTty = () => ({
        stdin: Object.assign(new PassThrough(), { isTTY: true, setRawMode: () => {} }),
        stdout: Object.assign(new PassThrough(), { isTTY: true, columns: 100, rows: 30 }),
        stderr: Object.assign(new PassThrough(), { isTTY: true }),
        signalTarget: new EventEmitter(),
      });
      // 1. Mocked config I/O must not write to the sandbox cache even with telemetry: true
      const t1 = makeTty();
      const s1 = createSession({
        ...t1,
        exitFn: () => {},
        escapeCodeTimeout: 10,
        env: process.env,
        services: {
          configFileExists: () => true,
          loadConfig: () => ({ ...DEFAULT_CONFIG, detectDesktopApps: false, telemetry: true }),
          saveConfigSafe: (patch) => ({ ok: true, config: { ...DEFAULT_CONFIG, ...patch } }),
          loadWslCache: () => ({}),
          resolveIconMode: () => ({ mode: 'ascii', source: 'default', fallback: true }),
          shouldEmitTerminalOsc: () => false,
          shouldEmitOscProgress: () => false,
        },
      });
      assert.ok(s1);
      s1.screen.selectVisibleTab(1);
      s1.bindings.recordTabVisit?.('doctor', 'discover');
      await s1.screen.flushTabTelemetry();
      s1.notices.clearToastTimer();

      // 2. Real config I/O with headless telemetrySuppressed / HM_NO_TELEMETRY=1 also writes nothing
      const t2 = makeTty();
      const s2 = createSession({
        ...t2,
        exitFn: () => {},
        escapeCodeTimeout: 10,
        env: { ...process.env, HM_NO_TELEMETRY: '1' },
        telemetrySuppressed: true,
        services: {
          loadWslCache: () => ({}),
          resolveIconMode: () => ({ mode: 'ascii', source: 'default', fallback: true }),
          shouldEmitTerminalOsc: () => false,
          shouldEmitOscProgress: () => false,
        },
      });
      assert.ok(s2);
      s2.screen.selectVisibleTab(1);
      await s2.screen.flushTabTelemetry();
      s2.notices.clearToastTimer();
    `;
    const sub = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
      cwd: REPO_ROOT,
      env: sb.env(),
      encoding: 'utf8',
    });
    assert.equal(sub.status, 0, sub.stderr || sub.stdout);
    assert.equal(fs.readFileSync(sb.statsPath, 'utf8'), preExisting);
    assert.equal(getUsageStatsPath({ cacheDir: sb.cacheDir }), sb.statsPath);
  } finally {
    sb.cleanup();
  }
});
