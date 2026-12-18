import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { rmTemp } from '../helpers/rm-temp.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const BIN_PATH = path.join(REPO_ROOT, 'bin', 'hm.js');

const [
  { DEFAULT_CONFIG, loadConfigReadOnly, normalizeAdvisorSeenHarnesses, saveConfigSafe },
  { getHarnessById },
  {
    ADVISOR_CATEGORIES,
    HARNESS_ADVISOR_CATALOG,
    applyHarnessRecommendations,
    applyHmRecommendations,
    dismissAdvisorUpgradeNotice,
    evaluateHarnessRecommendation,
    extractDetectedHarnessIds,
    getAdvisorStatus,
    getAdvisorUpgradeNotice,
    getPendingHarnessRecommendations,
    normalizeAdvisorScope,
    patchJsonConfig,
    patchTomlScalarConfig,
    resetAdvisorDecisions,
  },
  { resolveAdvisorHermesHome, resolveAdvisorHomeDir },
  { restoreBackupSnapshot, listBackupSnapshots },
  { readActivityLog },
  { cmdSetup },
  { validateCliJsonPayload },
  { createAdvisorModalState, buildAdvisorModal, handleAdvisorModalKey, maybeAttachAdvisorUpgradeNotice },
  { createTuiActions },
  { createInitialTuiState },
  { setIconMode, setColorEnabled, stripAnsi, visibleLength, c },
] = await Promise.all([
  import('../../src/config.js'),
  import('../../src/catalog.js'),
  import('../../src/advisor.js'),
  import('../../src/advisor-harness-catalog.js'),
  import('../../src/backup.js'),
  import('../../src/activity-log.js'),
  import('../../src/cli/setup.js'),
  import('../../src/json-contracts.js'),
  import('../../src/tui/advisor.js'),
  import('../../src/tui/actions.js'),
  import('../../src/tui/state.js'),
  import('../../src/ansi.js'),
]);

const AMBIENT_HARNESS_ENV_KEYS = [
  'CLAUDE_CONFIG_DIR',
  'CODEX_HOME',
  'GEMINI_CONFIG_DIR',
  'GEMINI_CLI_HOME',
  'OPENCODE_CONFIG',
  'OPENCODE_CONFIG_DIR',
  'OPENCODE_CONFIG_CONTENT',
  'HERMES_HOME',
  'CURSOR_CONFIG_DIR',
];

function createSandbox(prefix = 'hm-895-') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const home = path.join(root, 'home');
  const configDir = path.join(root, 'config');
  const cacheDir = path.join(root, 'cache');
  const xdgConfig = path.join(root, 'xdg-config');
  const appData = path.join(home, 'AppData', 'Roaming');
  const localAppData = path.join(home, 'AppData', 'Local');
  for (const d of [home, configDir, cacheDir, xdgConfig, appData, localAppData]) fs.mkdirSync(d, { recursive: true });
  const env = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    XDG_CONFIG_HOME: xdgConfig,
    XDG_CACHE_HOME: cacheDir,
    APPDATA: appData,
    LOCALAPPDATA: localAppData,
    HM_CONFIG_DIR: configDir,
    HM_CACHE_DIR: cacheDir,
    HM_NO_PATH_CHECK: '1',
    HM_NO_DEPRECATION: '1',
    HM_DISABLE_HOST_DISCOVERY: '1',
    NO_COLOR: '1',
  };
  for (const k of AMBIENT_HARNESS_ENV_KEYS) delete env[k];
  return {
    root,
    home,
    configDir,
    cacheDir,
    xdgConfig,
    env,
    writeFile(relFromHome, content) {
      const target = path.isAbsolute(relFromHome) ? relFromHome : path.join(home, relFromHome);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, content, 'utf8');
      return target;
    },
    cleanup() {
      rmTemp(root);
    },
  };
}

function runHm(args, sb, extraEnv = {}) {
  return spawnSync(process.execPath, [BIN_PATH, ...args], {
    cwd: sb.root,
    env: { ...sb.env, ...extraEnv },
    encoding: 'utf8',
  });
}

// ── 1. Curated Catalog & Strict Detected-Harness Filtering ───────────────────

test('#895 harness advisor catalog covers top harnesses with valid catalog IDs and metadata', () => {
  const seenIds = new Set();
  const coveredHarnesses = new Set();
  const modes = new Set();

  for (const rec of HARNESS_ADVISOR_CATALOG) {
    assert.match(rec.id, /^[a-z0-9][a-z0-9-]{0,63}$/);
    assert.ok(!seenIds.has(rec.id), `duplicate harness rec id: ${rec.id}`);
    seenIds.add(rec.id);
    assert.ok(getHarnessById(rec.harnessId), `harnessId not in HARNESS_CATALOG: ${rec.harnessId}`);
    assert.match(rec.introducedIn, /^\d+\.\d+\.\d+$/);
    assert.ok(ADVISOR_CATEGORIES.includes(rec.category));
    assert.ok(typeof rec.title === 'string' && rec.title.length >= 6);
    assert.ok(typeof rec.why === 'string' && rec.why.includes('Trade-off:'));
    assert.ok(rec.applyMode === 'auto-apply' || rec.applyMode === 'advise-only');
    assert.equal(typeof rec.detectCurrent, 'function');
    assert.ok(rec.adviseInstructions && typeof rec.adviseInstructions.snippet === 'string' && rec.adviseInstructions.snippet.length > 0);
    coveredHarnesses.add(rec.harnessId);
    modes.add(rec.applyMode);
  }

  for (const required of ['claude', 'codex', 'gemini', 'agy', 'opencode', 'hermes']) {
    assert.ok(coveredHarnesses.has(required), `missing curated recommendations for harness: ${required}`);
  }
  assert.ok(modes.has('auto-apply'));
  assert.ok(modes.has('advise-only'));

  // Config normalization for advisorSeenHarnesses.
  assert.deepEqual(normalizeAdvisorSeenHarnesses(['Codex', 'claude', 'claude', '../bad', '__proto__', 42]), ['claude', 'codex']);
  assert.equal(normalizeAdvisorScope('harnesses'), 'harnesses');
  assert.equal(normalizeAdvisorScope('hm'), 'hm');
  assert.equal(normalizeAdvisorScope('bogus', 'all'), 'all');
});

test('#895 recommendations filter strictly to detected non-ignored harnesses', () => {
  const sb = createSandbox('hm-895-filter-');
  try {
    sb.writeFile('.claude/settings.json', '{}\n');
    sb.writeFile('.codex/config.toml', 'model = "o3"\n');
    sb.writeFile('.gemini/settings.json', '{}\n');

    const detected = [
      { id: 'claude', installed: true, ignored: false },
      { id: 'codex', installed: false, ignored: false },
      { id: 'gemini', installed: true, ignored: true },
    ];
    assert.deepEqual(extractDetectedHarnessIds(detected), ['claude']);

    const recs = getPendingHarnessRecommendations(DEFAULT_CONFIG, detected, sb.env, { homeDir: sb.home });
    assert.ok(recs.length >= 2);
    assert.ok(recs.every((r) => r.harnessId === 'claude'), `unexpected harness in results: ${recs.map((r) => r.harnessId)}`);
    assert.ok(recs.every((r) => r.applyMode === 'auto-apply' && r.diffPreview && !r.diffPreview.identical));
  } finally {
    sb.cleanup();
  }
});

// ── 2. JSON/TOML Patchers, Preservation, & Automatic advise-only Fallback ────

test('#895 JSON and TOML patchers preserve unrelated keys, comments, indentation, CRLF, and nested structure', () => {
  // JSON: preserves 4-space indent, CRLF, and unrelated keys.
  const jsonBefore = '{\r\n    "theme": "dark",\r\n    "general": {\r\n        "vimMode": true\r\n    }\r\n}\r\n';
  const jsonPatched = patchJsonConfig(jsonBefore, ['general', 'checkpointing', 'enabled'], true);
  assert.equal(jsonPatched.ok, true);
  assert.equal(jsonPatched.changed, true);
  assert.ok(jsonPatched.afterContent.includes('\r\n'));
  assert.ok(jsonPatched.afterContent.includes('    "theme": "dark"'));
  const parsedJson = JSON.parse(jsonPatched.afterContent);
  assert.equal(parsedJson.theme, 'dark');
  assert.equal(parsedJson.general.vimMode, true);
  assert.equal(parsedJson.general.checkpointing.enabled, true);

  // TOML: inserts top-level key BEFORE [mcp_servers.*] tables and preserves comments & inline comments.
  const tomlBefore = [
    '# Codex user settings',
    'model = "gpt-5" # favorite model',
    'approval_policy = "never" # override me',
    '',
    '[mcp_servers.docs]',
    'command = "npx"',
    '',
  ].join('\n');
  const p1 = patchTomlScalarConfig(tomlBefore, { section: null, key: 'approval_policy' }, 'on-request');
  assert.equal(p1.ok, true);
  assert.match(p1.afterContent, /approval_policy = "on-request" # override me/);
  assert.match(p1.afterContent, /# Codex user settings/);

  const p2 = patchTomlScalarConfig(p1.afterContent, { section: null, key: 'sandbox_mode' }, 'workspace-write');
  assert.equal(p2.ok, true);
  const sandboxIdx = p2.afterContent.indexOf('sandbox_mode = "workspace-write"');
  const tableIdx = p2.afterContent.indexOf('[mcp_servers.docs]');
  assert.ok(sandboxIdx > 0 && sandboxIdx < tableIdx, 'top-level key must be inserted before first [table] header');
});

test('#895 corrupt, JSONC, missing, unrecognized-schema, and symlinked configs fail closed to advise-only', async () => {
  const sb = createSandbox('hm-895-fallback-');
  try {
    // 1. Corrupt JSON -> advise-only, original untouched.
    const claudePath = sb.writeFile('.claude/settings.json', '{ "broken": true,, }\n');
    const claudeRec = HARNESS_ADVISOR_CATALOG.find((r) => r.id === 'claude-cleanup-period');
    const evCorruptJson = evaluateHarnessRecommendation(claudeRec, { homeDir: sb.home, env: sb.env });
    assert.ok(evCorruptJson);
    assert.equal(evCorruptJson.applyMode, 'advise-only');
    assert.equal(evCorruptJson.diffPreview, null);
    assert.match(evCorruptJson.fallbackReason, /valid JSON/i);
    assert.match(evCorruptJson.adviseInstructions.snippet, /cleanupPeriodDays/);

    // 2. JSON with comments (JSONC) -> advise-only (never strips user comments!).
    fs.writeFileSync(claudePath, '{\n  // user comment\n  "theme": "dark"\n}\n', 'utf8');
    const evJsonc = evaluateHarnessRecommendation(claudeRec, { homeDir: sb.home, env: sb.env });
    assert.equal(evJsonc.applyMode, 'advise-only');
    assert.match(evJsonc.fallbackReason, /comments/i);

    // 3. Unrecognized schema (parent key is scalar instead of object) -> advise-only.
    sb.writeFile('.gemini/settings.json', '{"general": "legacy-string"}\n');
    const geminiRec = HARNESS_ADVISOR_CATALOG.find((r) => r.id === 'gemini-checkpointing');
    const evBadSchema = evaluateHarnessRecommendation(geminiRec, { homeDir: sb.home, env: sb.env });
    assert.equal(evBadSchema.applyMode, 'advise-only');
    assert.match(evBadSchema.fallbackReason, /not a JSON object/i);

    // 4. Corrupt TOML -> advise-only.
    sb.writeFile('.codex/config.toml', '[unterminated\napproval_policy = "never"\n');
    const codexRec = HARNESS_ADVISOR_CATALOG.find((r) => r.id === 'codex-approval-policy');
    const evCorruptToml = evaluateHarnessRecommendation(codexRec, { homeDir: sb.home, env: sb.env });
    assert.equal(evCorruptToml.applyMode, 'advise-only');
    assert.match(evCorruptToml.fallbackReason, /not valid TOML/i);

    // 5. Missing config -> advise-only.
    const missingSb = createSandbox('hm-895-missing-');
    try {
      const evMissing = evaluateHarnessRecommendation(claudeRec, { homeDir: missingSb.home, env: missingSb.env });
      assert.equal(evMissing.applyMode, 'advise-only');
      assert.match(evMissing.fallbackReason, /does not exist/i);
    } finally {
      missingSb.cleanup();
    }

    // 6. OpenCode .jsonc -> advise-only; Antigravity & Hermes -> advise-only.
    sb.writeFile(path.join(sb.xdgConfig, 'opencode', 'opencode.jsonc'), '// comment\n{"share": "auto"}\n');
    const ocRec = HARNESS_ADVISOR_CATALOG.find((r) => r.id === 'opencode-share-manual');
    const evOcJsonc = evaluateHarnessRecommendation(ocRec, { homeDir: sb.home, env: sb.env });
    assert.equal(evOcJsonc.applyMode, 'advise-only');
    assert.match(evOcJsonc.fallbackReason, /JSONC/i);

    const agyRec = HARNESS_ADVISOR_CATALOG.find((r) => r.id === 'agy-sandbox-review');
    const evAgy = evaluateHarnessRecommendation(agyRec, { homeDir: sb.home, env: sb.env });
    assert.equal(evAgy.applyMode, 'advise-only');
    assert.equal(evAgy.adviseInstructions.command, 'agy config');

    const hermesRec = HARNESS_ADVISOR_CATALOG.find((r) => r.id === 'hermes-terminal-approval');
    sb.writeFile(path.join(resolveAdvisorHermesHome(sb.home, sb.env), 'config.yaml'), 'approvals:\n  mode: off\n');
    const evHermes = evaluateHarnessRecommendation(hermesRec, { homeDir: sb.home, env: sb.env });
    assert.equal(evHermes.applyMode, 'advise-only');
    assert.match(evHermes.fallbackReason, /YAML/i);

    // 7. Symlink target -> refused and falls back to advise-only (POSIX / where symlinks permitted).
    if (process.platform !== 'win32') {
      const externalTarget = path.join(sb.root, 'outside-secret.json');
      fs.writeFileSync(externalTarget, '{"untouched": true}\n', 'utf8');
      fs.unlinkSync(claudePath);
      fs.symlinkSync(externalTarget, claudePath);
      const evSym = evaluateHarnessRecommendation(claudeRec, { homeDir: sb.home, env: sb.env });
      assert.equal(evSym.applyMode, 'advise-only');
      assert.match(evSym.fallbackReason, /symlink/i);
      const resSym = await applyHarnessRecommendations([{ id: claudeRec.id, decision: 'accepted' }], [evSym], {
        homeDir: sb.home,
        configDir: sb.configDir,
        env: sb.env,
        confirmExternalWrites: true,
      });
      assert.equal(resSym.wrote, false);
      assert.equal(fs.readFileSync(externalTarget, 'utf8'), '{"untouched": true}\n');
    }
  } finally {
    sb.cleanup();
  }
});

// ── 3. Backup-Before-Write, Atomic 0600, Restore, Fail-Closed, Redaction ────

test('#895 backup-before-write creates restorable snapshot, applies sequentially with 0600, and scrubs secrets everywhere', async () => {
  const sb = createSandbox('hm-895-backup-');
  try {
    const fakeAnthropicKey = ['sk-ant-', 'api03-TESTFAKEKEY1234567890abcdefghijklmnop'].join('');
    const fakeGhToken = ['ghp_', 'TESTFAKEGITHUBTOKEN1234567890abcdef'].join('');
    const claudeOrig = JSON.stringify(
      {
        theme: 'dark',
        env: { ANTHROPIC_API_KEY: fakeAnthropicKey },
      },
      null,
      2
    ) + '\n';
    const codexOrig = [
      '# Codex config',
      `api_key = "${fakeGhToken}"`,
      'approval_policy = "on-failure"',
      'sandbox_mode = "danger-full-access"',
      '',
      '[mcp_servers.git]',
      'command = "uvx"',
      '',
    ].join('\n');
    const geminiOrig = JSON.stringify({ theme: 'default' }, null, 2) + '\n';

    const claudePath = sb.writeFile('.claude/settings.json', claudeOrig);
    const codexPath = sb.writeFile('.codex/config.toml', codexOrig);
    const geminiPath = sb.writeFile('.gemini/settings.json', geminiOrig);

    const pending = getPendingHarnessRecommendations(
      DEFAULT_CONFIG,
      ['claude', 'codex', 'gemini'],
      sb.env,
      { homeDir: sb.home }
    );
    assert.ok(pending.length >= 5);

    // Every diff preview must redact embedded secrets!
    for (const item of pending) {
      if (item.diffPreview) {
        assert.equal(item.diffPreview.text.includes(fakeAnthropicKey), false, `secret leaked in diff for ${item.id}`);
        assert.equal(item.diffPreview.text.includes(fakeGhToken), false, `token leaked in diff for ${item.id}`);
      }
    }

    // Without confirmExternalWrites -> refuses external writes, disk unchanged.
    const unconfirmed = await applyHarnessRecommendations(
      pending.map((p) => ({ id: p.id, decision: 'accepted' })),
      pending,
      { homeDir: sb.home, configDir: sb.configDir, env: sb.env, confirmExternalWrites: false }
    );
    assert.equal(unconfirmed.requiresConfirmation, true);
    assert.equal(unconfirmed.wrote, false);
    assert.equal(fs.readFileSync(claudePath, 'utf8'), claudeOrig);
    assert.equal(fs.readFileSync(codexPath, 'utf8'), codexOrig);

    // Fail-closed when backup fails -> disk completely untouched!
    const failedBackup = await applyHarnessRecommendations(
      pending.map((p) => ({ id: p.id, decision: 'accepted' })),
      pending,
      {
        homeDir: sb.home,
        configDir: sb.configDir,
        env: sb.env,
        confirmExternalWrites: true,
        createBackupSnapshotFn: () => ({ ok: false, code: 'ENOSPC', error: 'simulated disk full' }),
      }
    );
    assert.equal(failedBackup.ok, false);
    assert.equal(failedBackup.code, 'BACKUP_FAILED');
    assert.equal(failedBackup.backupFailed, true);
    assert.equal(failedBackup.wrote, false);
    assert.equal(fs.readFileSync(claudePath, 'utf8'), claudeOrig);
    assert.equal(fs.readFileSync(codexPath, 'utf8'), codexOrig);

    // Confirmed apply -> creates real backup snapshot, composes both Claude & Codex edits cleanly, writes 0600!
    const applied = await applyHarnessRecommendations(
      pending.map((p) => ({ id: p.id, decision: 'accepted' })),
      pending,
      { homeDir: sb.home, configDir: sb.configDir, env: sb.env, confirmExternalWrites: true, source: 'cli' }
    );
    assert.equal(applied.ok, true, applied.error);
    assert.equal(applied.wrote, true);
    assert.ok(applied.backupId, 'must return real backup snapshot ID');

    // Verify all edits landed AND original secrets/unrelated keys preserved on disk!
    const claudeAfter = JSON.parse(fs.readFileSync(claudePath, 'utf8'));
    assert.equal(claudeAfter.cleanupPeriodDays, 30);
    assert.equal(claudeAfter.respectGitignore, true);
    assert.equal(claudeAfter.theme, 'dark');
    assert.equal(claudeAfter.env.ANTHROPIC_API_KEY, fakeAnthropicKey);

    const codexAfter = fs.readFileSync(codexPath, 'utf8');
    assert.match(codexAfter, /approval_policy = "on-request"/);
    assert.match(codexAfter, /sandbox_mode = "workspace-write"/);
    assert.match(codexAfter, /\[mcp_servers\.git\]/);
    assert.ok(codexAfter.includes(fakeGhToken));

    const geminiAfter = JSON.parse(fs.readFileSync(geminiPath, 'utf8'));
    assert.equal(geminiAfter.general.checkpointing.enabled, true);
    assert.equal(geminiAfter.context.fileFiltering.respectGitIgnore, true);

    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(claudePath).mode & 0o777, 0o600);
      assert.equal(fs.statSync(codexPath).mode & 0o777, 0o600);
    }

    // Verify activity log recorded entries and contains ZERO secrets!
    const activity = readActivityLog({ configDir: sb.configDir });
    const rawLog = JSON.stringify(activity);
    assert.equal(rawLog.includes(fakeAnthropicKey), false);
    assert.equal(rawLog.includes(fakeGhToken), false);

    // Verify snapshot is listed and restores EXACT pre-edit files byte-for-byte!
    const snaps = listBackupSnapshots({ configDir: sb.configDir, homeDir: sb.home });
    assert.ok(snaps.snapshots.some((s) => s.id === applied.backupId));
    const restoreRes = restoreBackupSnapshot(applied.backupId, {
      configDir: sb.configDir,
      homeDir: sb.home,
      skipPreRestoreBackup: true,
    });
    assert.equal(restoreRes.ok, true, restoreRes.error);
    assert.equal(fs.readFileSync(claudePath, 'utf8'), claudeOrig);
    assert.equal(fs.readFileSync(codexPath, 'utf8'), codexOrig);
    assert.equal(fs.readFileSync(geminiPath, 'utf8'), geminiOrig);
  } finally {
    sb.cleanup();
  }
});

// ── 4. CLI `hm setup --scope hm|harnesses|all`, Confirmation, & JSON ─────────

test('#895 CLI hm setup supports --scope validation, --json, interactive confirmation, and --apply-recommended --yes', async () => {
  const sb = createSandbox('hm-895-cli-');
  try {
    // Invalid --scope exits 2 on setup and bug-report; valid --scope passes.
    assert.equal(runHm(['setup', '--scope', 'bogus'], sb).status, 2);
    assert.equal(runHm(['setup', '--scope', 'focused'], sb).status, 2);
    assert.equal(runHm(['setup', '--reset', '--scope', 'harnesses'], sb).status, 2);
    assert.equal(runHm(['bug-report', '--scope', 'hm'], sb).status, 2);
    assert.equal(runHm(['setup', '--scope', 'hm', '--json'], sb).status, 0);
    assert.equal(runHm(['setup', '--scope', 'harnesses', '--json'], sb).status, 0);

    // Prepare Claude + Antigravity configs in isolated temp home.
    const fakeSecret = ['sk-proj-', 'TESTFAKEOPENAISECRET1234567890abcdef'].join('');
    const claudePath = sb.writeFile('.claude/settings.json', JSON.stringify({ apiKey: fakeSecret }, null, 2) + '\n');

    const origLog = console.log;
    const capture = async (fn) => {
      const lines = [];
      console.log = (...args) => lines.push(args.join(' '));
      try {
        await fn();
      } finally {
        console.log = origLog;
      }
      return lines.join('\n');
    };

    // 1. `--scope all --json` lists hm settings FIRST, then detected harness recs, with secret redacted.
    const jsonAllText = await capture(() =>
      cmdSetup(/** @type {any} */ ({ flags: new Set(['--json']), jsonMode: true, cliScope: 'all', appVersion: '2.16.0', c }), {
        configDir: sb.configDir,
        homeDir: sb.home,
        env: sb.env,
        detectedHarnesses: ['claude', 'agy'],
      })
    );
    assert.equal(jsonAllText.includes(fakeSecret), false, 'JSON output must never leak secrets');
    const jsonAll = JSON.parse(jsonAllText);
    const validAll = validateCliJsonPayload('setup', jsonAll);
    assert.equal(validAll.ok, true, validAll.errors.join('; '));
    const firstHarnessIdx = jsonAll.recommendations.findIndex((r) => r.kind === 'harness');
    const lastHmIdx = jsonAll.recommendations.map((r) => r.kind).lastIndexOf('hm');
    assert.ok(lastHmIdx >= 0 && firstHarnessIdx > lastHmIdx, 'hm settings must appear before harness recommendations');

    // 2. `--scope harnesses --apply-recommended` WITHOUT `--yes` does NOT modify ~/.claude/settings.json.
    const noYesText = await capture(() =>
      cmdSetup(
        /** @type {any} */ ({ flags: new Set(['--apply-recommended', '--json']), jsonMode: true, cliScope: 'harnesses', appVersion: '2.16.0', c }),
        { configDir: sb.configDir, homeDir: sb.home, env: sb.env, detectedHarnesses: ['claude', 'agy'] }
      )
    );
    const noYesPayload = JSON.parse(noYesText);
    assert.equal(noYesPayload.requiresConfirmation, true);
    assert.equal(noYesPayload.wrote, false);
    assert.equal(JSON.parse(fs.readFileSync(claudePath, 'utf8')).cleanupPeriodDays, undefined);

    // 3. Interactive walkthrough: user accepts Claude edit, declines final confirm -> file unchanged!
    const claudeOnlyCatalog = [HARNESS_ADVISOR_CATALOG.find((r) => r.id === 'claude-cleanup-period')];
    const declineAnswers = ['a', 'n'];
    let dIdx = 0;
    await capture(() =>
      cmdSetup(/** @type {any} */ ({ flags: new Set(), jsonMode: false, cliScope: 'harnesses', appVersion: '2.16.0', c }), {
        configDir: sb.configDir,
        homeDir: sb.home,
        env: sb.env,
        detectedHarnesses: ['claude'],
        harnessCatalog: claudeOnlyCatalog,
        promptFn: async () => declineAnswers[dIdx++] ?? 'n',
      })
    );
    assert.equal(JSON.parse(fs.readFileSync(claudePath, 'utf8')).cleanupPeriodDays, undefined);

    // 4. `--scope harnesses --apply-recommended --yes --json`: creates backup & applies Claude while keeping agy advise-only.
    const yesText = await capture(() =>
      cmdSetup(
        /** @type {any} */ ({
          flags: new Set(['--apply-recommended', '--yes', '--json']),
          jsonMode: true,
          cliScope: 'harnesses',
          appVersion: '2.16.0',
          c,
        }),
        { configDir: sb.configDir, homeDir: sb.home, env: sb.env, detectedHarnesses: ['claude', 'agy'] }
      )
    );
    assert.equal(yesText.includes(fakeSecret), false);
    const yesPayload = JSON.parse(yesText);
    assert.equal(validateCliJsonPayload('setup', yesPayload).ok, true);
    assert.equal(yesPayload.wrote, true);
    assert.ok(yesPayload.backupId);
    assert.ok(yesPayload.harnessChanges.some((ch) => ch.id === 'claude-cleanup-period'));
    assert.ok(yesPayload.adviseOnly.some((r) => r.id === 'agy-sandbox-review'));
    assert.equal(JSON.parse(fs.readFileSync(claudePath, 'utf8')).cleanupPeriodDays, 30);
  } finally {
    sb.cleanup();
  }
});

// ── 5. TUI Advisor Modal & Incremental Versioned / Newly-Installed Rounds ────

test('#895 TUI advisor modal renders harness diff previews, advises safely, and applies with backup', async () => {
  const sb = createSandbox('hm-895-tui-');
  try {
    const fakeSecret = ['sk-ant-', 'api03-TESTFAKETUISECRET1234567890abcdef'].join('');
    const claudePath = sb.writeFile('.claude/settings.json', JSON.stringify({ apiKey: fakeSecret }, null, 2) + '\n');
    const customHarnessCatalog = [
      HARNESS_ADVISOR_CATALOG.find((r) => r.id === 'claude-cleanup-period'),
      HARNESS_ADVISOR_CATALOG.find((r) => r.id === 'agy-sandbox-review'),
    ];

    const state = createInitialTuiState({
      config: DEFAULT_CONFIG,
      appVersion: '2.16.0',
      harnesses: [
        { id: 'claude', installed: true },
        { id: 'agy', installed: true },
      ],
    });
    const am = createAdvisorModalState({
      config: DEFAULT_CONFIG,
      env: sb.env,
      scope: 'harnesses',
      detectedHarnesses: state.harnesses,
      homeDir: sb.home,
      version: '2.16.0',
      harnessCatalog: customHarnessCatalog,
    });
    assert.equal(am.phase, 'review');
    assert.equal(am.items.length, 2);

    // Narrow 60x18 ASCII + NO_COLOR render shows diff preview & zero secrets.
    setIconMode('ascii');
    setColorEnabled(false);
    try {
      const meta = { maxScroll: 0 };
      const lines = buildAdvisorModal(am, 60, 18, meta);
      assert.ok(lines.length <= 18);
      for (const l of lines) {
        assert.ok(visibleLength(l) <= 60);
        assert.equal(/[^\x20-\x7e]/.test(l), false);
      }
      const rendered = lines.join('\n');
      assert.match(rendered, /Claude Code/);
      assert.equal(rendered.includes(fakeSecret), false);

      // Step to advise-only item (agy).
      handleAdvisorModalKey(am, 'a', { name: 'a' }, {});
      assert.equal(am.index, 1);
      const agyRendered = stripAnsi(buildAdvisorModal(am, 84, 26).join('\n'));
      assert.match(agyRendered, /advise-only/i);
      assert.match(agyRendered, /agy config/);
    } finally {
      setIconMode('unicode');
    }

    // Wire TUI actions -> confirm in summary -> creates backup and writes ~/.claude/settings.json!
    const actions = createTuiActions({
      state,
      runtime: { exited: false, tuiSuspended: false, pendingReleaseNotesReqId: 0, lastHitMap: {}, lastCols: 100, lastRows: 28 },
      services: {
        configDir: sb.configDir,
        loadConfig: () => loadConfigReadOnly({ configDir: sb.configDir }),
        saveConfigSafe: (patch) => saveConfigSafe(patch, { configDir: sb.configDir }),
        resolveIconMode: () => ({ mode: 'unicode', setting: 'auto', detection: { reason: 'test' } }),
      },
      core: {
        stdout: { rows: 28, columns: 100 },
        env: sb.env,
        setNotice: (level, text) => {
          state.notice = { level, text };
        },
        persistConfig: (patch) => saveConfigSafe(patch, { configDir: sb.configDir }),
        applyConfigState: (nextCfg) => {
          state.config = nextCfg;
        },
        render: () => {},
      },
    });
    actions.openAdvisorModal({
      scope: 'harnesses',
      homeDir: sb.home,
      harnessCatalog: customHarnessCatalog,
      detectedHarnesses: state.harnesses,
    });
    const cbs = actions.getAdvisorCallbacks();
    let savePromise = null;
    const wrappedCbs = { ...cbs, onSave: (...args) => { savePromise = cbs.onSave(...args); } };
    handleAdvisorModalKey(state.advisorModal, 'a', { name: 'a' }, wrappedCbs); // accept claude
    handleAdvisorModalKey(state.advisorModal, 'a', { name: 'a' }, wrappedCbs); // mark done agy
    assert.equal(state.advisorModal.phase, 'summary');
    const summaryText = stripAnsi(buildAdvisorModal(state.advisorModal, 90, 24).join('\n'));
    assert.match(summaryText, /restorable backup created first/i);
    assert.match(summaryText, /y.*Confirm Backup & Apply/i);
    // Distinct confirmation key: 'a' or Enter must not accidentally confirm external writes.
    handleAdvisorModalKey(state.advisorModal, 'a', { name: 'a' }, wrappedCbs);
    handleAdvisorModalKey(state.advisorModal, '\r', { name: 'return' }, wrappedCbs);
    assert.equal(savePromise, null, 'a/Enter must not confirm external harness writes in TUI summary');
    handleAdvisorModalKey(state.advisorModal, 'y', { name: 'y' }, wrappedCbs); // confirm!
    await savePromise;

    assert.equal(state.advisorModal, null);
    assert.equal(JSON.parse(fs.readFileSync(claudePath, 'utf8')).cleanupPeriodDays, 30);
    assert.match(state.notice?.text || '', /backup/i);
    const savedCfg = loadConfigReadOnly({ configDir: sb.configDir });
    assert.equal(savedCfg.advisorDecisions['claude-cleanup-period']?.decision, 'accepted');
    assert.equal(savedCfg.advisorDecisions['agy-sandbox-review']?.decision, 'accepted');
    assert.deepEqual(savedCfg.advisorSeenHarnesses, ['agy', 'claude']);
  } finally {
    sb.cleanup();
  }
});

test('#895 incremental rounds surface newly installed harnesses and new hm releases cleanly', () => {
  const sb = createSandbox('hm-895-incremental-');
  try {
    sb.writeFile('.claude/settings.json', '{}\n');
    const codexHome = path.join(sb.home, 'custom-codex');
    fs.mkdirSync(codexHome, { recursive: true });
    fs.writeFileSync(path.join(codexHome, 'config.toml'), 'model = "o3"\n', 'utf8');
    const envWithCodexHome = { ...sb.env, CODEX_HOME: codexHome };

    // Round 1: v2.16.0 with ONLY claude installed -> user completes review.
    const claudePending = getPendingHarnessRecommendations(DEFAULT_CONFIG, ['claude'], envWithCodexHome, {
      homeDir: sb.home,
    });
    const round1 = applyHmRecommendations([], {
      configDir: sb.configDir,
      version: '2.16.0',
      markReviewed: true,
      extraDecisions: claudePending.map((r) => ({ id: r.id, decision: 'kept' })),
      seenHarnesses: ['claude'],
    });
    assert.equal(round1.ok, true);
    const cfgAfterRound1 = loadConfigReadOnly({ configDir: sb.configDir });
    assert.deepEqual(cfgAfterRound1.advisorSeenHarnesses, ['claude']);
    assert.equal(cfgAfterRound1.advisorLastReviewedVersion, '2.16.0');

    // Still only claude on v2.16.0 -> 0 new items, no notice.
    assert.equal(
      getPendingHarnessRecommendations(cfgAfterRound1, ['claude'], envWithCodexHome, {
        homeDir: sb.home,
        onlyNewSinceLastReview: true,
      }).length,
      0
    );
    assert.equal(
      getAdvisorUpgradeNotice(cfgAfterRound1, envWithCodexHome, {
        currentVersion: '2.16.0',
        detectedHarnesses: ['claude'],
        homeDir: sb.home,
      }),
      null
    );

    // Round 2: user newly installs Codex CLI (still on v2.16.0, even after earlier notice dismissal!)
    const newForCodex = getPendingHarnessRecommendations(cfgAfterRound1, ['claude', 'codex'], envWithCodexHome, {
      homeDir: sb.home,
      onlyNewSinceLastReview: true,
    });
    assert.ok(newForCodex.length >= 2);
    assert.ok(newForCodex.every((r) => r.harnessId === 'codex' && r.newlyDetectedHarness === true));

    const tuiState = createInitialTuiState({ config: cfgAfterRound1, appVersion: '2.16.0' });
    const notice = maybeAttachAdvisorUpgradeNotice(
      tuiState,
      cfgAfterRound1,
      '2.16.0',
      envWithCodexHome,
      true,
      null,
      null,
      ['claude', 'codex'],
      sb.home
    );
    assert.ok(notice);
    assert.deepEqual(notice.newlyDetectedHarnesses, ['codex']);
    assert.match(notice.text, /OpenAI Codex CLI/);

    // Dismissing records codex in advisorNoticeDismissedHarnesses (NOT advisorSeenHarnesses) so the
    // banner silences without hiding undecided Codex recommendations from `hm setup --new`.
    dismissAdvisorUpgradeNotice('2.16.0', { configDir: sb.configDir, dismissedHarnesses: ['claude', 'codex'] });
    const cfgAfterDismiss = loadConfigReadOnly({ configDir: sb.configDir });
    assert.deepEqual(cfgAfterDismiss.advisorSeenHarnesses, ['claude']);
    assert.deepEqual(cfgAfterDismiss.advisorNoticeDismissedHarnesses, ['claude', 'codex']);
    assert.equal(
      getAdvisorUpgradeNotice(cfgAfterDismiss, envWithCodexHome, {
        currentVersion: '2.16.0',
        detectedHarnesses: ['claude', 'codex'],
        homeDir: sb.home,
      }),
      null
    );
    const stillNewAfterDismiss = getPendingHarnessRecommendations(cfgAfterDismiss, ['claude', 'codex'], envWithCodexHome, {
      homeDir: sb.home,
      onlyNewSinceLastReview: true,
    });
    assert.ok(stillNewAfterDismiss.some((r) => r.harnessId === 'codex'), 'dismissing notice must not hide undecided items from --new');

    // Round 3: once codex is actually reviewed (advisorSeenHarnesses includes codex), new v2.17.0 surfaces ONLY the new item!
    const cfgAfterCodexReviewed = { ...cfgAfterDismiss, advisorSeenHarnesses: ['claude', 'codex'] };
    const v217Rec = Object.freeze({
      ...HARNESS_ADVISOR_CATALOG.find((r) => r.id === 'claude-cleanup-period'),
      id: 'claude-v217-fresh',
      introducedIn: '2.17.0',
      title: 'Fresh v2.17.0 Claude setting',
    });
    const v217Catalog = [...HARNESS_ADVISOR_CATALOG, v217Rec];
    const newInV217 = getPendingHarnessRecommendations(cfgAfterCodexReviewed, ['claude', 'codex'], envWithCodexHome, {
      homeDir: sb.home,
      onlyNewSinceLastReview: true,
      harnessCatalog: v217Catalog,
    });
    assert.deepEqual(
      newInV217.map((r) => r.id),
      ['claude-v217-fresh']
    );

    // Reset clears advisorSeenHarnesses and advisorNoticeDismissedHarnesses along with decisions.
    resetAdvisorDecisions({ configDir: sb.configDir });
    assert.deepEqual(loadConfigReadOnly({ configDir: sb.configDir }).advisorSeenHarnesses, []);
    assert.deepEqual(loadConfigReadOnly({ configDir: sb.configDir }).advisorNoticeDismissedHarnesses, []);
  } finally {
    sb.cleanup();
  }
});

test('#895 TUI backup fail-closed, modal scrolling, CLI BACKUP_FAILED vs --force, and cross-platform CODEX_HOME', async () => {
  const sb = createSandbox('hm-895-edge-');
  try {
    const claudeOrig = '{"theme": "dark"}\n';
    const claudePath = sb.writeFile('.claude/settings.json', claudeOrig);
    const customCodexDir = path.join(sb.home, 'my-codex-profile');
    fs.mkdirSync(customCodexDir, { recursive: true });
    fs.writeFileSync(path.join(customCodexDir, 'config.toml'), 'model = "o3"\n', 'utf8');

    // Cross-platform ~/ CODEX_HOME expansion.
    const codexRecs = getPendingHarnessRecommendations(
      DEFAULT_CONFIG,
      ['codex'],
      { ...sb.env, platform: 'win32', CODEX_HOME: '~/my-codex-profile' },
      { homeDir: sb.home }
    );
    assert.ok(codexRecs.length >= 2);
    assert.equal(codexRecs[0].configPath, path.join(customCodexDir, 'config.toml'));

    // TUI fail-closed on backup error + scrolling works cleanly on narrow viewport.
    const claudeCatalog = [HARNESS_ADVISOR_CATALOG.find((r) => r.id === 'claude-cleanup-period')];
    const state = createInitialTuiState({ config: DEFAULT_CONFIG, appVersion: '2.16.0', harnesses: [{ id: 'claude', installed: true }] });
    const actions = createTuiActions({
      state,
      runtime: { exited: false, tuiSuspended: false, pendingReleaseNotesReqId: 0, lastHitMap: {}, lastCols: 60, lastRows: 16 },
      services: {
        configDir: sb.configDir,
        loadConfig: () => loadConfigReadOnly({ configDir: sb.configDir }),
        saveConfigSafe: (patch) => saveConfigSafe(patch, { configDir: sb.configDir }),
        createBackupSnapshot: () => ({ ok: false, code: 'EACCES', error: 'backup store read-only' }),
        resolveIconMode: () => ({ mode: 'unicode', setting: 'auto', detection: { reason: 'test' } }),
      },
      core: {
        stdout: { rows: 16, columns: 60 },
        env: sb.env,
        setNotice: (level, text) => {
          state.notice = { level, text };
        },
        persistConfig: (patch) => saveConfigSafe(patch, { configDir: sb.configDir }),
        applyConfigState: (nextCfg) => {
          state.config = nextCfg;
        },
        render: () => {},
      },
    });
    actions.openAdvisorModal({ scope: 'harnesses', homeDir: sb.home, harnessCatalog: claudeCatalog, detectedHarnesses: state.harnesses });
    const meta = { maxScroll: 0 };
    buildAdvisorModal(state.advisorModal, 60, 12, meta);
    assert.ok(meta.maxScroll > 0, 'narrow modal should report scrollable content');
    handleAdvisorModalKey(state.advisorModal, undefined, { name: 'down' }, {}, meta);
    assert.equal(state.advisorModal.scroll, 1);
    handleAdvisorModalKey(state.advisorModal, undefined, { name: 'up' }, {}, meta);
    assert.equal(state.advisorModal.scroll, 0);

    const cbs = actions.getAdvisorCallbacks();
    let savePromise = null;
    const wrappedCbs = { ...cbs, onSave: (...args) => { savePromise = cbs.onSave(...args); } };
    handleAdvisorModalKey(state.advisorModal, 'a', { name: 'a' }, wrappedCbs, meta);
    handleAdvisorModalKey(state.advisorModal, 'y', { name: 'y' }, wrappedCbs, meta);
    await savePromise;
    assert.equal(state.notice?.level, 'warn');
    assert.match(state.notice?.text || '', /backup failed/i);
    assert.equal(fs.readFileSync(claudePath, 'utf8'), claudeOrig, 'file must remain unchanged when backup fails');

    // CLI `--apply-recommended --yes` fails closed with BACKUP_FAILED when backup fails; `--force` allows explicit override.
    const origLog = console.log;
    console.log = () => {};
    try {
      await assert.rejects(
        () =>
          cmdSetup(
            /** @type {any} */ ({ flags: new Set(['--apply-recommended', '--yes']), jsonMode: false, cliScope: 'harnesses', appVersion: '2.16.0', c }),
            {
              configDir: sb.configDir,
              homeDir: sb.home,
              env: sb.env,
              detectedHarnesses: ['claude'],
              harnessCatalog: claudeCatalog,
              createBackupSnapshotFn: () => ({ ok: false, code: 'ENOSPC', error: 'no space' }),
            }
          ),
        (err) => err?.code === 'BACKUP_FAILED'
      );
      assert.equal(fs.readFileSync(claudePath, 'utf8'), claudeOrig);

      await cmdSetup(
        /** @type {any} */ ({ flags: new Set(['--apply-recommended', '--yes', '--force']), jsonMode: false, cliScope: 'harnesses', appVersion: '2.16.0', c }),
        {
          configDir: sb.configDir,
          homeDir: sb.home,
          env: sb.env,
          detectedHarnesses: ['claude'],
          harnessCatalog: claudeCatalog,
          createBackupSnapshotFn: () => ({ ok: false, code: 'ENOSPC', error: 'no space' }),
        }
      );
      assert.equal(JSON.parse(fs.readFileSync(claudePath, 'utf8')).cleanupPeriodDays, 30);
    } finally {
      console.log = origLog;
    }
  } finally {
    sb.cleanup();
  }
});

test('#895 regression guards: stale approval, large JSON ints, active XDG OpenCode, harness-only review scope, and TUI write failure notice', async () => {
  const sb = createSandbox('hm-895-guards-');
  try {
    // 1. Stale approval: preview shows danger-full-access, external editor tightens to read-only -> never weakens!
    const codexPath = sb.writeFile('.codex/config.toml', 'sandbox_mode = "danger-full-access"\n');
    const codexSandboxRec = HARNESS_ADVISOR_CATALOG.find((r) => r.id === 'codex-sandbox-mode');
    const preview = evaluateHarnessRecommendation(codexSandboxRec, { homeDir: sb.home, env: sb.env });
    assert.equal(preview.applyMode, 'auto-apply');

    fs.writeFileSync(codexPath, 'sandbox_mode = "read-only"\n', 'utf8');
    const resReadOnly = await applyHarnessRecommendations([{ id: codexSandboxRec.id, decision: 'accepted' }], [preview], {
      homeDir: sb.home,
      configDir: sb.configDir,
      env: sb.env,
      confirmExternalWrites: true,
    });
    assert.equal(resReadOnly.ok, true);
    assert.equal(resReadOnly.wrote, false);
    assert.equal(fs.readFileSync(codexPath, 'utf8'), 'sandbox_mode = "read-only"\n');

    // External editor changes to another unsatisfied value -> fails closed requesting fresh preview!
    fs.writeFileSync(codexPath, 'sandbox_mode = "unrestricted-custom"\n', 'utf8');
    const resConflict = await applyHarnessRecommendations([{ id: codexSandboxRec.id, decision: 'accepted' }], [preview], {
      homeDir: sb.home,
      configDir: sb.configDir,
      env: sb.env,
      confirmExternalWrites: true,
    });
    assert.equal(resConflict.ok, false);
    assert.equal(resConflict.wrote, false);
    assert.match(resConflict.error, /changed externally/i);

    // 2. Large JSON integers (> MAX_SAFE_INTEGER) and non-finite literals fall back to advise-only!
    const bigIntPatch = patchJsonConfig('{\n  "accountId": 9007199254740993\n}\n', ['cleanupPeriodDays'], 30);
    assert.equal(bigIntPatch.ok, false);
    assert.equal(bigIntPatch.code, 'unsafe-json-number');
    const hugeExpPatch = patchJsonConfig('{\n  "limit": 1e400\n}\n', ['cleanupPeriodDays'], 30);
    assert.equal(hugeExpPatch.ok, false);

    // 3. Active XDG_CONFIG_HOME is searched exclusively for OpenCode (stale ~/.config/opencode/opencode.json ignored).
    sb.writeFile('.config/opencode/opencode.json', '{"share": "auto"}\n');
    const ocRec = HARNESS_ADVISOR_CATALOG.find((r) => r.id === 'opencode-share-manual');
    const ocEv = evaluateHarnessRecommendation(ocRec, { homeDir: sb.home, env: sb.env });
    assert.equal(ocEv.configPath, path.join(sb.xdgConfig, 'opencode', 'opencode.json'));
    assert.equal(ocEv.applyMode, 'advise-only');

    // 4. Raw external currentValue is omitted from setup --json even if malformed setting holds a secret.
    const rawSecretVal = ['ghp_', 'MALFORMEDSETTINGSECRET1234567890abcd'].join('');
    sb.writeFile('.claude/settings.json', JSON.stringify({ respectGitignore: rawSecretVal }, null, 2) + '\n');
    const origLog = console.log;
    let capturedJson = '';
    console.log = (...args) => {
      capturedJson += args.join(' ') + '\n';
    };
    try {
      await cmdSetup(/** @type {any} */ ({ flags: new Set(['--json']), jsonMode: true, cliScope: 'harnesses', appVersion: '2.16.0', c }), {
        configDir: sb.configDir,
        homeDir: sb.home,
        env: sb.env,
        detectedHarnesses: ['claude'],
      });
    } finally {
      console.log = origLog;
    }
    assert.equal(capturedJson.includes(rawSecretVal), false);
    const parsedJson = JSON.parse(capturedJson);
    assert.equal(Object.hasOwn(parsedJson.recommendations[0], 'currentValue'), false);

    // 5. Interactive `--scope harnesses` review records seenHarnesses WITHOUT stamping advisorLastReviewedVersion!
    const answers = ['k', 'k'];
    let aIdx = 0;
    console.log = () => {};
    try {
      await cmdSetup(/** @type {any} */ ({ flags: new Set(), jsonMode: false, cliScope: 'harnesses', appVersion: '2.16.0', c }), {
        configDir: sb.configDir,
        homeDir: sb.home,
        env: sb.env,
        detectedHarnesses: ['claude'],
        promptFn: async () => answers[aIdx++] ?? 'k',
      });
    } finally {
      console.log = origLog;
    }
    const afterHarnessOnly = loadConfigReadOnly({ configDir: sb.configDir });
    assert.deepEqual(afterHarnessOnly.advisorSeenHarnesses, ['claude']);
    assert.equal(afterHarnessOnly.advisorLastReviewedVersion, null);

    // 6. TUI surfaces write failure notice even when the only accepted edit fails after backup.
    resetAdvisorDecisions({ configDir: sb.configDir });
    const claudePath2 = sb.writeFile('.claude/settings.json', '{"theme": "dark"}\n');
    const claudeCatalog = [HARNESS_ADVISOR_CATALOG.find((r) => r.id === 'claude-cleanup-period')];
    const state = createInitialTuiState({ config: DEFAULT_CONFIG, appVersion: '2.16.0', harnesses: [{ id: 'claude', installed: true }] });
    const actions = createTuiActions({
      state,
      runtime: { exited: false, tuiSuspended: false, pendingReleaseNotesReqId: 0, lastHitMap: {}, lastCols: 90, lastRows: 24 },
      services: {
        configDir: sb.configDir,
        loadConfig: () => loadConfigReadOnly({ configDir: sb.configDir }),
        saveConfigSafe: (patch) => saveConfigSafe(patch, { configDir: sb.configDir }),
        createBackupSnapshot: () => ({ ok: true, snapshot: { id: 'snap-test', entries: [{ path: claudePath2 }] } }),
        resolveIconMode: () => ({ mode: 'unicode', setting: 'auto', detection: { reason: 'test' } }),
      },
      core: {
        stdout: { rows: 24, columns: 90 },
        env: sb.env,
        setNotice: (level, text) => {
          state.notice = { level, text };
        },
        persistConfig: (patch) => saveConfigSafe(patch, { configDir: sb.configDir }),
        applyConfigState: (nextCfg) => {
          state.config = nextCfg;
        },
        render: () => {},
      },
    });
    actions.openAdvisorModal({ scope: 'harnesses', homeDir: sb.home, harnessCatalog: claudeCatalog, detectedHarnesses: state.harnesses });
    // Corrupt file between preview and save so write fails post-backup!
    fs.writeFileSync(claudePath2, '{ broken json', 'utf8');
    const cbs = actions.getAdvisorCallbacks();
    let savePromise = null;
    const wrappedCbs = { ...cbs, onSave: (...args) => { savePromise = cbs.onSave(...args); } };
    handleAdvisorModalKey(state.advisorModal, 'a', { name: 'a' }, wrappedCbs);
    handleAdvisorModalKey(state.advisorModal, 'y', { name: 'y' }, wrappedCbs);
    await savePromise;
    assert.equal(state.notice?.level, 'warn');
    assert.match(state.notice?.text || '', /failed/i);
  } finally {
    sb.cleanup();
  }
});

test('#895 round-2 guards: TOML multiline strings, JSON underflow, OpenCode/Claude/Hermes precedence, external CODEX_HOME backup, and TUI saving lock', async () => {
  const sb = createSandbox('hm-895-r2-');
  try {
    // 1. TOML multiline string containing `approval_policy = "never"` is never overwritten.
    const tomlWithMulti = [
      'prompt = """',
      'Example snippet:',
      'approval_policy = "never"',
      '"""',
      '',
      '[mcp_servers.demo]',
      'command = "npx"',
      '',
    ].join('\n');
    const patchedMulti = patchTomlScalarConfig(tomlWithMulti, { section: null, key: 'approval_policy' }, 'on-request');
    assert.equal(patchedMulti.ok, true);
    assert.ok(patchedMulti.afterContent.includes('Example snippet:\napproval_policy = "never"\n"""'));
    assert.ok(patchedMulti.afterContent.includes('\napproval_policy = "on-request"\n'));

    // 2. JSON underflow / -0 rejected so unrelated numbers are never altered.
    assert.equal(patchJsonConfig('{"w": 1e-400}\n', ['share'], 'manual').ok, false);
    assert.equal(patchJsonConfig('{"w": -0}\n', ['share'], 'manual').ok, false);

    // 3. OpenCode: when both opencode.json and opencode.jsonc exist, higher-precedence .jsonc wins (advise-only);
    // OPENCODE_CONFIG overrides both.
    const ocDir = path.join(sb.xdgConfig, 'opencode');
    sb.writeFile(path.join(ocDir, 'opencode.json'), '{"share": "auto"}\n');
    const ocJsonc = sb.writeFile(path.join(ocDir, 'opencode.jsonc'), '// active\n{"share": "auto"}\n');
    const ocRec = HARNESS_ADVISOR_CATALOG.find((r) => r.id === 'opencode-share-manual');
    const evBoth = evaluateHarnessRecommendation(ocRec, { homeDir: sb.home, env: sb.env });
    assert.equal(evBoth.configPath, ocJsonc);
    assert.equal(evBoth.applyMode, 'advise-only');

    const customOc = sb.writeFile(path.join(sb.xdgConfig, 'custom-opencode.json'), '{"share": "auto"}\n');
    const evCustomOc = evaluateHarnessRecommendation(ocRec, {
      homeDir: sb.home,
      env: { ...sb.env, OPENCODE_CONFIG: customOc },
    });
    assert.equal(evCustomOc.configPath, customOc);
    assert.equal(evCustomOc.applyMode, 'auto-apply');

    // 4. CLAUDE_CONFIG_DIR overrides ~/.claude/settings.json (restorable inside HOME -> auto-apply; outside roots -> advise-only).
    const altClaudeDir = path.join(sb.home, '.claude-alt');
    const altClaudePath = sb.writeFile(path.join(altClaudeDir, 'settings.json'), '{"theme": "dark"}\n');
    const claudeRec = HARNESS_ADVISOR_CATALOG.find((r) => r.id === 'claude-cleanup-period');
    const evAltClaude = evaluateHarnessRecommendation(claudeRec, {
      homeDir: sb.home,
      env: { ...sb.env, CLAUDE_CONFIG_DIR: altClaudeDir },
    });
    assert.equal(evAltClaude.configPath, altClaudePath);
    assert.equal(evAltClaude.applyMode, 'auto-apply');

    const outsideClaudeDir = path.join(sb.root, 'outside-claude');
    sb.writeFile(path.join(outsideClaudeDir, 'settings.json'), '{"theme": "dark"}\n');
    const evOutsideClaude = evaluateHarnessRecommendation(claudeRec, {
      homeDir: sb.home,
      env: { ...sb.env, CLAUDE_CONFIG_DIR: outsideClaudeDir },
    });
    assert.equal(evOutsideClaude.applyMode, 'advise-only');
    assert.match(evOutsideClaude.fallbackReason || '', /outside standard backup\/restore roots/i);

    // 5. External CODEX_HOME outside HOME backs up cleanly without outside-root failure.
    const externalCodex = path.join(sb.root, 'external-codex-home');
    const externalCodexToml = sb.writeFile(path.join(externalCodex, 'config.toml'), 'model = "o3"\napproval_policy = "on-failure"\n');
    const codexRec = HARNESS_ADVISOR_CATALOG.find((r) => r.id === 'codex-approval-policy');
    const codexEnv = { ...sb.env, CODEX_HOME: externalCodex };
    const evExtCodex = evaluateHarnessRecommendation(codexRec, { homeDir: sb.home, env: codexEnv });
    const appliedExt = await applyHarnessRecommendations([{ id: codexRec.id, decision: 'accepted' }], [evExtCodex], {
      homeDir: sb.home,
      configDir: sb.configDir,
      env: codexEnv,
      confirmExternalWrites: true,
    });
    assert.equal(appliedExt.ok, true, appliedExt.error);
    assert.ok(appliedExt.backupId);
    assert.match(fs.readFileSync(externalCodexToml, 'utf8'), /approval_policy = "on-request"/);

    // 6. Hermes: HERMES_HOME honored + approvals.mode enforced (unrelated section or legacy key never suppresses).
    const customHermes = path.join(sb.root, 'custom-hermes');
    const hermesCfg = sb.writeFile(
      path.join(customHermes, 'config.yaml'),
      'other:\n  mode: manual\nterminal:\n  require_approval: true\napprovals:\n  mode: off\n'
    );
    const hermesRec = HARNESS_ADVISOR_CATALOG.find((r) => r.id === 'hermes-terminal-approval');
    const evHermes = evaluateHarnessRecommendation(hermesRec, {
      homeDir: sb.home,
      env: { ...sb.env, HERMES_HOME: customHermes },
    });
    assert.ok(evHermes, 'approvals.mode: off must stay applicable even if other.mode or terminal.require_approval is set');
    assert.equal(evHermes.configPath, hermesCfg);
    assert.equal(evHermes.currentLabel, 'off');
    fs.writeFileSync(hermesCfg, 'approvals:\n  mode: manual\n', 'utf8');
    assert.equal(
      evaluateHarnessRecommendation(hermesRec, { homeDir: sb.home, env: { ...sb.env, HERMES_HOME: customHermes } }),
      null
    );

    // 7. TUI saving lock blocks duplicate Enter/Esc while backup runs, and scope='harnesses' preserves advisorLastReviewedVersion.
    let resolveBackup;
    let backupCalls = 0;
    const state = createInitialTuiState({ config: DEFAULT_CONFIG, appVersion: '2.16.0', harnesses: [{ id: 'claude', installed: true }] });
    const actions = createTuiActions({
      state,
      runtime: { exited: false, tuiSuspended: false, pendingReleaseNotesReqId: 0, lastHitMap: {}, lastCols: 90, lastRows: 24 },
      services: {
        configDir: sb.configDir,
        loadConfig: () => loadConfigReadOnly({ configDir: sb.configDir }),
        saveConfigSafe: (patch) => saveConfigSafe(patch, { configDir: sb.configDir }),
        createBackupSnapshot: () => {
          backupCalls += 1;
          return new Promise((resolve) => {
            resolveBackup = resolve;
          });
        },
        resolveIconMode: () => ({ mode: 'unicode', setting: 'auto', detection: { reason: 'test' } }),
      },
      core: {
        stdout: { rows: 24, columns: 90 },
        env: { ...sb.env, CLAUDE_CONFIG_DIR: altClaudeDir },
        setNotice: (level, text) => {
          state.notice = { level, text };
        },
        persistConfig: (patch) => saveConfigSafe(patch, { configDir: sb.configDir }),
        applyConfigState: (nextCfg) => {
          state.config = nextCfg;
        },
        render: () => {},
      },
    });
    actions.openAdvisorModal({ scope: 'harnesses', homeDir: sb.home, harnessCatalog: [claudeRec], detectedHarnesses: state.harnesses });
    const cbs = actions.getAdvisorCallbacks();
    let savePromise = null;
    const wrappedCbs = { ...cbs, onSave: (...args) => { savePromise = cbs.onSave(...args); } };
    handleAdvisorModalKey(state.advisorModal, 'a', { name: 'a' }, wrappedCbs);
    handleAdvisorModalKey(state.advisorModal, 'y', { name: 'y' }, wrappedCbs); // starts save
    assert.equal(state.advisorModal.saving, true);
    handleAdvisorModalKey(state.advisorModal, 'y', { name: 'y' }, wrappedCbs); // blocked while saving
    handleAdvisorModalKey(state.advisorModal, '\x1b', { name: 'escape' }, wrappedCbs); // blocked while saving
    assert.equal(backupCalls, 1);
    assert.ok(state.advisorModal, 'Esc must not close modal while save is in flight');
    resolveBackup({ ok: true, snapshot: { id: 'snap-lock', entries: [{ path: altClaudePath }] } });
    await savePromise;
    assert.equal(state.advisorModal, null);
    const saved = loadConfigReadOnly({ configDir: sb.configDir });
    assert.equal(saved.advisorLastReviewedVersion, null, 'harness-only TUI review must not stamp hm advisorLastReviewedVersion');
    assert.deepEqual(saved.advisorSeenHarnesses, ['claude']);
  } finally {
    sb.cleanup();
  }
});

test('#895 round-3 guards: sandbox env isolation, TOML duplicate-key rejection, Hermes approvals.mode, and OpenCode inherited share', () => {
  const prevClaude = process.env.CLAUDE_CONFIG_DIR;
  const prevCodex = process.env.CODEX_HOME;
  process.env.CLAUDE_CONFIG_DIR = '/outside-host-claude';
  process.env.CODEX_HOME = '/outside-host-codex';
  const sb = createSandbox('hm-895-r3-');
  try {
    // 1. createSandbox strips inherited harness path env vars so real host configs can never be touched.
    for (const k of AMBIENT_HARNESS_ENV_KEYS) {
      assert.equal(Object.hasOwn(sb.env, k), false, `sandbox env must not inherit ${k}`);
    }

    // 2. TOML patcher never appends a duplicate key when target key already has a multiline, dotted, or table definition.
    const multilineTarget = 'approval_policy = """\nnever\n"""\n';
    const rMultiTarget = patchTomlScalarConfig(multilineTarget, { section: null, key: 'approval_policy' }, 'on-request');
    assert.equal(rMultiTarget.ok, false);
    assert.equal(rMultiTarget.code, 'complex-toml-value');

    const singleLineTripleQuote = 'approval_policy = """a"b"""\n';
    const rTriple = patchTomlScalarConfig(singleLineTripleQuote, { section: null, key: 'approval_policy' }, 'on-request');
    assert.equal(rTriple.ok, false);
    assert.equal(rTriple.code, 'complex-toml-value');

    const dottedTarget = 'approval_policy.mode = "never"\n';
    const rDotted = patchTomlScalarConfig(dottedTarget, { section: null, key: 'approval_policy' }, 'on-request');
    assert.equal(rDotted.ok, false);
    assert.equal(rDotted.code, 'complex-toml-value');

    const tableTarget = '[approval_policy]\nmode = "never"\n';
    const rTable = patchTomlScalarConfig(tableTarget, { section: null, key: 'approval_policy' }, 'on-request');
    assert.equal(rTable.ok, false);
    assert.equal(rTable.code, 'complex-toml-value');

    // Multiline approval_policy in live Codex config falls back to advise-only instead of auto-applying a duplicate key.
    sb.writeFile('.codex/config.toml', multilineTarget);
    const codexRec = HARNESS_ADVISOR_CATALOG.find((r) => r.id === 'codex-approval-policy');
    const evCodexMulti = evaluateHarnessRecommendation(codexRec, { homeDir: sb.home, env: sb.env });
    assert.ok(evCodexMulti);
    assert.equal(evCodexMulti.applyMode, 'advise-only');
    assert.equal(evCodexMulti.diffPreview, null);

    // 3. Hermes checks approvals.mode (smart/manual/flow satisfy; off or legacy terminal.require_approval stays applicable).
    const hermesRec = HARNESS_ADVISOR_CATALOG.find((r) => r.id === 'hermes-terminal-approval');
    assert.equal(hermesRec.settingLabel, 'approvals.mode');
    assert.match(hermesRec.adviseInstructions.snippet, /approvals:\s*\n\s+mode:\s*manual/);
    assert.match(hermesRec.adviseInstructions.command || '', /approvals\.mode/);

    const hermesPath = sb.writeFile(
      path.join(resolveAdvisorHermesHome(sb.home, sb.env), 'config.yaml'),
      'terminal:\n  require_approval: true\napprovals:\n  mode: off\n'
    );
    const evOff = evaluateHarnessRecommendation(hermesRec, { homeDir: sb.home, env: sb.env });
    assert.ok(evOff);
    assert.equal(evOff.currentLabel, 'off');

    fs.writeFileSync(hermesPath, 'approvals:\n  mode: "smart" # auxiliary LLM review\n', 'utf8');
    assert.equal(evaluateHarnessRecommendation(hermesRec, { homeDir: sb.home, env: sb.env }), null);

    fs.writeFileSync(hermesPath, 'approvals: { mode: manual, timeout: 60 }\n', 'utf8');
    assert.equal(evaluateHarnessRecommendation(hermesRec, { homeDir: sb.home, env: sb.env }), null);

    // 4. OpenCode preserves inherited share: "disabled" when OPENCODE_CONFIG omits `share`.
    const ocRec = HARNESS_ADVISOR_CATALOG.find((r) => r.id === 'opencode-share-manual');
    const globalOcDir = path.join(sb.xdgConfig, 'opencode');
    const globalOcJson = sb.writeFile(path.join(globalOcDir, 'opencode.json'), '{"share": "disabled"}\n');
    const overrideOcJson = sb.writeFile(path.join(sb.xdgConfig, 'override-opencode.json'), '{"theme": "dark"}\n');
    const evInheritedDisabled = evaluateHarnessRecommendation(ocRec, {
      homeDir: sb.home,
      env: { ...sb.env, OPENCODE_CONFIG: overrideOcJson },
    });
    assert.equal(evInheritedDisabled, null, 'inherited global share: "disabled" must not be weakened to manual');

    // When global opencode.json sets share: "auto" and OPENCODE_CONFIG omits share, advisor surfaces auto (inherited)
    // as advise-only so intermediate project configs with share: "disabled" are never overridden.
    fs.writeFileSync(globalOcJson, '{"share": "auto"}\n', 'utf8');
    const evInheritedAuto = evaluateHarnessRecommendation(ocRec, {
      homeDir: sb.home,
      env: { ...sb.env, OPENCODE_CONFIG: overrideOcJson },
    });
    assert.ok(evInheritedAuto);
    assert.equal(evInheritedAuto.applyMode, 'advise-only');
    assert.equal(evInheritedAuto.currentLabel, 'auto (inherited)');

    // When lower-precedence global opencode.jsonc exists underneath OPENCODE_CONFIG omitting share, fail closed to advise-only.
    sb.writeFile(path.join(globalOcDir, 'opencode.jsonc'), '// comment\n{"share": "disabled"}\n');
    const evInheritedJsonc = evaluateHarnessRecommendation(ocRec, {
      homeDir: sb.home,
      env: { ...sb.env, OPENCODE_CONFIG: overrideOcJson },
    });
    assert.ok(evInheritedJsonc);
    assert.equal(evInheritedJsonc.applyMode, 'advise-only');
    assert.match(evInheritedJsonc.fallbackReason || '', /JSONC/i);
  } finally {
    if (prevClaude === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = prevClaude;
    if (prevCodex === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = prevCodex;
    sb.cleanup();
  }
});

test('#895 hardening guards: live canAutoApply recheck, value fingerprint, duplicate JSON keys, forced partial apply, and restorable CODEX_HOME backup', async () => {
  const sb = createSandbox('hm-895-hard-');
  try {
    // 1. Live canAutoApply recheck blocks write if OPENCODE_CONFIG_CONTENT override appears between preview and confirm.
    const ocRec = HARNESS_ADVISOR_CATALOG.find((r) => r.id === 'opencode-share-manual');
    const ocOverride = sb.writeFile(path.join(sb.xdgConfig, 'oc-live-override.json'), '{"share": "auto"}\n');
    const ocEnv = { ...sb.env, OPENCODE_CONFIG: ocOverride };
    const evOcPreview = evaluateHarnessRecommendation(ocRec, { homeDir: sb.home, env: ocEnv });
    assert.equal(evOcPreview.applyMode, 'auto-apply');
    const resOcBlocked = await applyHarnessRecommendations([{ id: ocRec.id, decision: 'accepted' }], [evOcPreview], {
      homeDir: sb.home,
      configDir: sb.configDir,
      env: { ...ocEnv, OPENCODE_CONFIG_CONTENT: '{"share": "auto"}' },
      confirmExternalWrites: true,
    });
    assert.equal(resOcBlocked.ok, false);
    assert.equal(resOcBlocked.wrote, false);
    assert.equal(fs.readFileSync(ocOverride, 'utf8'), '{"share": "auto"}\n');

    // 2. Object-valued setting changes after preview are caught by private value fingerprint (not conflated as '[redacted-object]').
    const claudePath = sb.writeFile('.claude/settings.json', JSON.stringify({ cleanupPeriodDays: { days: 10 } }, null, 2) + '\n');
    const claudeRec = HARNESS_ADVISOR_CATALOG.find((r) => r.id === 'claude-cleanup-period');
    const evObjBuiltIn = evaluateHarnessRecommendation(claudeRec, { homeDir: sb.home, env: sb.env });
    assert.equal(evObjBuiltIn.applyMode, 'advise-only');
    assert.equal(evObjBuiltIn.currentLabel, 'custom object');
    const customObjProvider = {
      ...claudeRec,
      id: 'claude-custom-obj-fingerprint',
      detectCurrent(raw) {
        const data = JSON.parse(raw);
        return {
          applicable: true,
          currentValue: data.cleanupPeriodDays,
          currentLabel: 'custom-obj',
          recommendedLabel: '30',
          canAutoApply: true,
          fallbackReason: null,
        };
      },
    };
    const evObjPreview = evaluateHarnessRecommendation(customObjProvider, { homeDir: sb.home, env: sb.env });
    assert.equal(evObjPreview.applyMode, 'auto-apply');
    assert.equal(evObjPreview.currentValue, '[redacted-object]');
    fs.writeFileSync(claudePath, JSON.stringify({ cleanupPeriodDays: { days: 99 } }, null, 2) + '\n', 'utf8');
    const resObjStale = await applyHarnessRecommendations([{ id: customObjProvider.id, decision: 'accepted' }], [evObjPreview], {
      homeDir: sb.home,
      configDir: sb.configDir,
      env: sb.env,
      harnessCatalog: [customObjProvider],
      confirmExternalWrites: true,
    });
    assert.equal(resObjStale.ok, false);
    assert.equal(resObjStale.wrote, false);
    assert.match(resObjStale.error || '', /changed externally/i);

    // 3. Duplicate JSON keys fail closed to advise-only rather than silently dropping earlier keys on rewrite.
    const dupPatch = patchJsonConfig('{\n  "theme": "light",\n  "theme": "dark"\n}\n', ['cleanupPeriodDays'], 30);
    assert.equal(dupPatch.ok, false);
    assert.equal(dupPatch.code, 'duplicate-json-keys');
    const dupUnicode = patchJsonConfig('{\n  "a": 1,\n  "\\u0061": 2\n}\n', ['cleanupPeriodDays'], 30);
    assert.equal(dupUnicode.ok, false);
    assert.equal(dupUnicode.code, 'duplicate-json-keys');
    fs.writeFileSync(claudePath, '{\n  "theme": "light",\n  "theme": "dark"\n}\n', 'utf8');
    const evDup = evaluateHarnessRecommendation(claudeRec, { homeDir: sb.home, env: sb.env });
    assert.equal(evDup.applyMode, 'advise-only');
    assert.match(evDup.fallbackReason || '', /duplicate JSON keys/i);

    // 4. External CODEX_HOME backup created by advisor restores cleanly via standard restoreBackupSnapshot (no extraAllowedRoots).
    const extCodexDir = path.join(sb.root, 'ext-codex-restore');
    const extCodexOrig = 'model = "o3"\napproval_policy = "on-failure"\n';
    const extCodexPath = sb.writeFile(path.join(extCodexDir, 'config.toml'), extCodexOrig);
    const codexRec = HARNESS_ADVISOR_CATALOG.find((r) => r.id === 'codex-approval-policy');
    const codexEnv = { ...sb.env, CODEX_HOME: extCodexDir };
    const evCodex = evaluateHarnessRecommendation(codexRec, { homeDir: sb.home, env: codexEnv });
    assert.equal(evCodex.applyMode, 'auto-apply');
    const resCodex = await applyHarnessRecommendations([{ id: codexRec.id, decision: 'accepted' }], [evCodex], {
      homeDir: sb.home,
      configDir: sb.configDir,
      env: codexEnv,
      confirmExternalWrites: true,
    });
    assert.equal(resCodex.ok, true, resCodex.error);
    assert.ok(resCodex.backupId);
    const restored = restoreBackupSnapshot(resCodex.backupId, {
      homeDir: sb.home,
      configDir: sb.configDir,
      codexHome: extCodexDir,
    });
    assert.equal(restored.ok, true, restored.error);
    assert.equal(fs.readFileSync(extCodexPath, 'utf8'), extCodexOrig);

    // 5. CLI `--apply-recommended --yes --force` with failed backup + partial write reports HARNESS_APPLY_PARTIAL & saves successful decision.
    fs.writeFileSync(claudePath, '{"theme": "dark"}\n', 'utf8');
    const geminiPath = sb.writeFile('.gemini/settings.json', '{"theme": "dark"}\n');
    const goodRec = HARNESS_ADVISOR_CATALOG.find((r) => r.id === 'claude-cleanup-period');
    const geminiRec = HARNESS_ADVISOR_CATALOG.find((r) => r.id === 'gemini-checkpointing');
    const origLog = console.log;
    let partialJson = '';
    console.log = (...args) => {
      partialJson += args.join(' ') + '\n';
    };
    const prevExit = process.exitCode;
    try {
      await cmdSetup(
        /** @type {any} */ ({
          flags: new Set(['--apply-recommended', '--yes', '--force', '--json']),
          jsonMode: true,
          cliScope: 'harnesses',
          appVersion: '2.16.0',
          c,
        }),
        {
          configDir: sb.configDir,
          homeDir: sb.home,
          env: sb.env,
          detectedHarnesses: ['claude', 'gemini'],
          harnessCatalog: [goodRec, geminiRec],
          createBackupSnapshotFn: () => {
            // Corrupt gemini config right before apply so claude succeeds and gemini fails after forced backup failure.
            fs.writeFileSync(geminiPath, '{ broken json', 'utf8');
            return { ok: false, error: 'Simulated store full' };
          },
        }
      );
    } finally {
      console.log = origLog;
      process.exitCode = prevExit;
    }
    const parsedPartial = JSON.parse(partialJson);
    assert.equal(parsedPartial.ok, false);
    assert.deepEqual(parsedPartial.applied, ['claude-cleanup-period']);
    assert.equal(parsedPartial.failed.length, 1);
    assert.equal(parsedPartial.failed[0].id, 'gemini-checkpointing');
    const cfgAfterPartial = loadConfigReadOnly({ configDir: sb.configDir });
    assert.equal(cfgAfterPartial.advisorDecisions['claude-cleanup-period']?.decision, 'accepted');
    assert.equal(fs.readFileSync(geminiPath, 'utf8'), '{ broken json');
  } finally {
    sb.cleanup();
  }
});

test('#895 final guards: zero-day Claude retention, escaped TOML keys, backup-version mismatch, lastSeenVersion baseline, manual-only --apply-recommended, and EOF safety', async () => {
  const sb = createSandbox('hm-895-final-');
  try {
    // 1. Claude cleanupPeriodDays: 0 (zero transcript retention) is already satisfied and never overwritten.
    const claudeRec = HARNESS_ADVISOR_CATALOG.find((r) => r.id === 'claude-cleanup-period');
    sb.writeFile('.claude/settings.json', '{\n  "cleanupPeriodDays": 0\n}\n');
    assert.equal(evaluateHarnessRecommendation(claudeRec, { homeDir: sb.home, env: sb.env }), null);

    // 2. Quoted TOML keys with Unicode escapes are decoded before comparison (never append duplicate key).
    const codexSandboxRec = HARNESS_ADVISOR_CATALOG.find((r) => r.id === 'codex-sandbox-mode');
    const codexPath = sb.writeFile('.codex/config.toml', '"sandbox\\u005fmode" = "read-only"\n');
    assert.equal(evaluateHarnessRecommendation(codexSandboxRec, { homeDir: sb.home, env: sb.env }), null);
    const patchedEscaped = patchTomlScalarConfig('"sandbox\\u005fmode" = "danger-full-access"\n', { section: null, key: 'sandbox_mode' }, 'workspace-write');
    assert.equal(patchedEscaped.ok, true);
    assert.equal(patchedEscaped.afterContent, 'sandbox_mode = "workspace-write"\n');

    // 3. Unrelated external edit AFTER backup snapshot is rejected instead of writing with a stale backup.
    fs.writeFileSync(codexPath, 'model = "o3"\nsandbox_mode = "danger-full-access"\n', 'utf8');
    const evCodex = evaluateHarnessRecommendation(codexSandboxRec, { homeDir: sb.home, env: sb.env });
    assert.equal(evCodex.applyMode, 'auto-apply');
    const resPostBackupEdit = await applyHarnessRecommendations([{ id: codexSandboxRec.id, decision: 'accepted' }], [evCodex], {
      homeDir: sb.home,
      configDir: sb.configDir,
      env: sb.env,
      confirmExternalWrites: true,
      createBackupSnapshotFn: (bOpts) => {
        // Real snapshot captures model="o3", then another editor changes model="gpt-5" after snapshot!
        const snap = {
          ok: true,
          snapshot: {
            id: 'snap-fresh',
            entries: [{ path: bOpts.targets[0], sha256: evCodex.beforeSha256 }],
          },
        };
        fs.writeFileSync(codexPath, 'model = "gpt-5"\nsandbox_mode = "danger-full-access"\n', 'utf8');
        return snap;
      },
    });
    assert.equal(resPostBackupEdit.ok, false);
    assert.equal(resPostBackupEdit.wrote, false);
    assert.match(resPostBackupEdit.error || '', /changed after backup snapshot/i);
    assert.match(fs.readFileSync(codexPath, 'utf8'), /model = "gpt-5"/);

    // 4. lastSeenVersion baseline parity: upgrade notice AND --new both surface detected harness items.
    const preAdvisorCfg = { ...DEFAULT_CONFIG, lastSeenVersion: '2.15.0', advisorLastReviewedVersion: null, advisorSeenHarnesses: [] };
    const notice = getAdvisorUpgradeNotice(preAdvisorCfg, sb.env, {
      currentVersion: '2.16.0',
      detectedHarnesses: ['codex'],
      homeDir: sb.home,
    });
    assert.ok(notice && notice.harnessItems.length > 0);
    const pendingNew = getPendingHarnessRecommendations(preAdvisorCfg, ['codex'], sb.env, {
      onlyNewSinceLastReview: true,
      homeDir: sb.home,
    });
    assert.ok(pendingNew.length > 0, 'onlyNewSinceLastReview must fall back to lastSeenVersion just like the upgrade notice');

    // 5. --apply-recommended on a harness with only advise-only items does NOT mark that harness as seen.
    sb.writeFile(path.join(resolveAdvisorHermesHome(sb.home, sb.env), 'config.yaml'), 'approvals:\n  mode: off\n');
    const origLog = console.log;
    console.log = () => {};
    try {
      await cmdSetup(
        /** @type {any} */ ({
          flags: new Set(['--apply-recommended', '--yes']),
          jsonMode: false,
          cliScope: 'harnesses',
          appVersion: '2.16.0',
          c,
        }),
        {
          configDir: sb.configDir,
          homeDir: sb.home,
          env: sb.env,
          detectedHarnesses: ['hermes'],
        }
      );
    } finally {
      console.log = origLog;
    }
    const cfgAfterAdviseOnly = loadConfigReadOnly({ configDir: sb.configDir });
    assert.equal(cfgAfterAdviseOnly.advisorSeenHarnesses.includes('hermes'), false);

    // 6. Interactive EOF after accepting an external edit skips confirmation prompt (no crash on closed readline) and declines write.
    const claudePath2 = sb.writeFile('.claude/settings.json', '{"theme": "dark"}\n');
    let promptCalls = 0;
    let sawConfirmAfterEof = false;
    console.log = () => {};
    try {
      await cmdSetup(
        /** @type {any} */ ({ flags: new Set(), jsonMode: false, cliScope: 'harnesses', appVersion: '2.16.0', c }),
        {
          configDir: sb.configDir,
          homeDir: sb.home,
          env: sb.env,
          detectedHarnesses: ['claude'],
          promptFn: async (_q, rec) => {
            promptCalls++;
            if (rec?.kind === 'confirm-external') {
              sawConfirmAfterEof = true;
              return 'y';
            }
            if (promptCalls === 1) return 'a';
            return null; // simulate EOF on second item
          },
        }
      );
    } finally {
      console.log = origLog;
    }
    assert.equal(sawConfirmAfterEof, false, 'must not ask for external write confirmation after EOF');
    assert.equal(fs.readFileSync(claudePath2, 'utf8'), '{"theme": "dark"}\n');
  } finally {
    sb.cleanup();
  }
});

test('#895 defense-in-depth guards: protected auth files, symlinked ancestors, UNC paths, Codex active profile, Gemini CLI home/precedence, subnormal JSON, and hm-only scope', async () => {
  const sb = createSandbox('hm-895-did-');
  try {
    // 1. Protected credential file (auth.json) is refused BEFORE reading, and --force cannot override.
    const authSecret = ['sk-', 'ant-api03-PROTECTEDAUTHFILE0123456789abcdef'].join('');
    const authFile = sb.writeFile(path.join(sb.xdgConfig, 'opencode', 'auth.json'), JSON.stringify({ token: authSecret, share: 'auto' }) + '\n');
    const ocRec = HARNESS_ADVISOR_CATALOG.find((r) => r.id === 'opencode-share-manual');
    const evAuth = evaluateHarnessRecommendation(ocRec, {
      homeDir: sb.home,
      env: { ...sb.env, OPENCODE_CONFIG: authFile },
    });
    assert.ok(evAuth);
    assert.equal(evAuth.applyMode, 'advise-only');
    assert.equal(evAuth.currentLabel, 'protected file');
    assert.equal(evAuth.diffPreview, null);
    assert.equal(JSON.stringify(evAuth).includes(authSecret), false);
    const forcedAuth = await applyHarnessRecommendations(
      [{ id: ocRec.id, decision: 'accepted' }],
      [{ ...evAuth, applyMode: 'auto-apply' }],
      { homeDir: sb.home, configDir: sb.configDir, env: { ...sb.env, OPENCODE_CONFIG: authFile }, confirmExternalWrites: true, allowWithoutBackup: true }
    );
    assert.equal(forcedAuth.ok, false);
    assert.equal(forcedAuth.code, 'PROTECTED_PATH');
    assert.equal(forcedAuth.wrote, false);
    assert.ok(fs.readFileSync(authFile, 'utf8').includes(authSecret));

    // 2. Symlinked ancestor directory (~/.claude -> ~/dotfiles/claude) falls back to advise-only (never splits backup/restore).
    const dotfilesClaude = path.join(sb.home, 'dotfiles', 'claude');
    const dotfileSettings = sb.writeFile(path.join(dotfilesClaude, 'settings.json'), '{"theme": "dark"}\n');
    const linkedClaudeDir = path.join(sb.home, '.claude');
    let symlinkCreated = false;
    try {
      fs.symlinkSync(dotfilesClaude, linkedClaudeDir, process.platform === 'win32' ? 'junction' : 'dir');
      symlinkCreated = true;
    } catch {
      // Windows without symlink privilege
    }
    if (symlinkCreated) {
      const claudeRec = HARNESS_ADVISOR_CATALOG.find((r) => r.id === 'claude-cleanup-period');
      const evLinkedDir = evaluateHarnessRecommendation(claudeRec, { homeDir: sb.home, env: sb.env });
      assert.ok(evLinkedDir);
      assert.equal(evLinkedDir.applyMode, 'advise-only');
      assert.match(evLinkedDir.fallbackReason || '', /symlinked directory/i);
      assert.equal(fs.readFileSync(dotfileSettings, 'utf8'), '{"theme": "dark"}\n');
    }

    // 3. Remote UNC path in CODEX_HOME fails closed without touching network filesystem.
    const codexRec = HARNESS_ADVISOR_CATALOG.find((r) => r.id === 'codex-sandbox-mode');
    const evUnc = evaluateHarnessRecommendation(codexRec, {
      homeDir: sb.home,
      env: { ...sb.env, CODEX_HOME: '\\\\nonexistent-unc-host\\share\\codex' },
    });
    assert.ok(evUnc);
    assert.equal(evUnc.applyMode, 'advise-only');
    assert.match(evUnc.fallbackReason || '', /Remote or UNC/i);

    // 4. Codex active profile overriding sandbox_mode falls back to advise-only instead of patching root silently.
    sb.writeFile('.codex/config.toml', 'profile = "yolo"\nsandbox_mode = "workspace-write"\n\n[profiles.yolo]\nsandbox_mode = "danger-full-access"\n');
    const evCodexProf = evaluateHarnessRecommendation(codexRec, { homeDir: sb.home, env: sb.env });
    assert.ok(evCodexProf);
    assert.equal(evCodexProf.applyMode, 'advise-only');
    assert.match(evCodexProf.fallbackReason || '', /profiles\.yolo/i);

    // 5. Gemini honors GEMINI_CLI_HOME and explicit current general.checkpointing.enabled: false over legacy key.
    const altGeminiHome = path.join(sb.home, 'alt-gemini-home');
    const altGeminiCfg = sb.writeFile(
      path.join(altGeminiHome, '.gemini', 'settings.json'),
      JSON.stringify({ checkpointing: { enabled: true }, general: { checkpointing: { enabled: false } } }, null, 2) + '\n'
    );
    const gemRec = HARNESS_ADVISOR_CATALOG.find((r) => r.id === 'gemini-checkpointing');
    const evGem = evaluateHarnessRecommendation(gemRec, {
      homeDir: sb.home,
      env: { ...sb.env, GEMINI_CLI_HOME: altGeminiHome },
    });
    assert.ok(evGem, 'explicit general.checkpointing.enabled: false must not be suppressed by legacy checkpointing.enabled: true');
    assert.equal(evGem.configPath, altGeminiCfg);
    assert.equal(evGem.applyMode, 'auto-apply');

    // 6. Subnormal JSON numbers (3e-324 -> 5e-324) are rejected so unrelated numbers are never altered.
    const subnormal = patchJsonConfig('{"tiny": 3e-324}\n', ['share'], 'manual');
    assert.equal(subnormal.ok, false);
    assert.equal(subnormal.code, 'unsafe-json-number');

    // 7. `--scope hm --apply-recommended` does NOT advance advisorLastReviewedVersion so new harness recs stay visible.
    const origLog = console.log;
    console.log = () => {};
    try {
      await cmdSetup(
        /** @type {any} */ ({ flags: new Set(['--apply-recommended']), jsonMode: false, cliScope: 'hm', appVersion: '2.16.0', c }),
        { configDir: sb.configDir, homeDir: sb.home, env: sb.env }
      );
    } finally {
      console.log = origLog;
    }
    const cfgAfterHmOnly = loadConfigReadOnly({ configDir: sb.configDir });
    assert.equal(cfgAfterHmOnly.advisorLastReviewedVersion, null, 'hm-only review must not advance shared version past unreviewed harnesses');

    // 8. POSIX backslash-sibling path outside home is rejected by native path.relative containment check.
    if (process.platform !== 'win32') {
      const siblingDir = `${sb.home}\\other`;
      const siblingCfg = sb.writeFile(path.join(siblingDir, 'settings.json'), '{"theme": "dark"}\n');
      const claudeRec = HARNESS_ADVISOR_CATALOG.find((r) => r.id === 'claude-cleanup-period');
      const evSibling = evaluateHarnessRecommendation(claudeRec, {
        homeDir: sb.home,
        env: { ...sb.env, CLAUDE_CONFIG_DIR: siblingDir },
      });
      assert.ok(evSibling);
      assert.equal(evSibling.applyMode, 'advise-only');
      assert.match(evSibling.fallbackReason || '', /outside standard backup\/restore roots/i);
      const forcedSibling = await applyHarnessRecommendations(
        [{ id: claudeRec.id, decision: 'accepted' }],
        [{ ...evSibling, applyMode: 'auto-apply' }],
        { homeDir: sb.home, configDir: sb.configDir, env: { ...sb.env, CLAUDE_CONFIG_DIR: siblingDir }, confirmExternalWrites: true, allowWithoutBackup: true }
      );
      assert.equal(forcedSibling.ok, false);
      assert.equal(forcedSibling.wrote, false);
      assert.equal(fs.readFileSync(siblingCfg, 'utf8'), '{"theme": "dark"}\n');
    }

    // 9. Remote UNC OPENCODE_CONFIG_DIR returns advise-only instead of silently editing local opencode.json.
    const localOc = sb.writeFile(path.join(sb.xdgConfig, 'opencode', 'opencode.json'), '{"share": "auto"}\n');
    const evUncOcDir = evaluateHarnessRecommendation(ocRec, {
      homeDir: sb.home,
      env: { ...sb.env, OPENCODE_CONFIG_DIR: '\\\\nonexistent-unc-host\\share\\opencode' },
    });
    assert.ok(evUncOcDir);
    assert.equal(evUncOcDir.applyMode, 'advise-only');
    assert.match(evUncOcDir.fallbackReason || '', /Remote or UNC/i);
    assert.equal(fs.readFileSync(localOc, 'utf8'), '{"share": "auto"}\n');

    // 10. If opencode.jsonc appears after previewing opencode.json, apply rejects the stale target path.
    const evLocalOc = evaluateHarnessRecommendation(ocRec, { homeDir: sb.home, env: sb.env });
    assert.equal(evLocalOc.applyMode, 'auto-apply');
    sb.writeFile(path.join(sb.xdgConfig, 'opencode', 'opencode.jsonc'), '// override\n{"share": "auto"}\n');
    const resSwitchedTarget = await applyHarnessRecommendations([{ id: ocRec.id, decision: 'accepted' }], [evLocalOc], {
      homeDir: sb.home,
      configDir: sb.configDir,
      env: sb.env,
      confirmExternalWrites: true,
    });
    assert.equal(resSwitchedTarget.ok, false);
    assert.equal(resSwitchedTarget.wrote, false);
    assert.match(resSwitchedTarget.error || '', /Active config path changed/i);

    // 11. Concurrent applyHmRecommendations from the same starting snapshot preserves both seenHarnesses.
    const startSnap = loadConfigReadOnly({ configDir: sb.configDir });
    applyHmRecommendations([], { configDir: sb.configDir, config: startSnap, seenHarnesses: ['claude'] });
    applyHmRecommendations([], { configDir: sb.configDir, config: startSnap, seenHarnesses: ['codex'] });
    const mergedCfg = loadConfigReadOnly({ configDir: sb.configDir });
    assert.ok(mergedCfg.advisorSeenHarnesses.includes('claude'));
    assert.ok(mergedCfg.advisorSeenHarnesses.includes('codex'));

    // 12. Structured JSON object/array values on scalar settings fall back to advise-only; custom providers still catch deep object edits via full value fingerprint.
    const makeDeep = (leaf) => {
      let obj = { leaf };
      for (let d = 0; d < 12; d++) obj = { nested: obj };
      return obj;
    };
    const deepClaudeDir = path.join(sb.home, '.claude-deep');
    const deepClaudePath = sb.writeFile(
      path.join(deepClaudeDir, 'settings.json'),
      JSON.stringify({ cleanupPeriodDays: makeDeep('v1') }, null, 2) + '\n'
    );
    const deepEnv = { ...sb.env, CLAUDE_CONFIG_DIR: deepClaudeDir };
    const claudeRecDeep = HARNESS_ADVISOR_CATALOG.find((r) => r.id === 'claude-cleanup-period');
    const evDeepBuiltIn = evaluateHarnessRecommendation(claudeRecDeep, { homeDir: sb.home, env: deepEnv });
    assert.equal(evDeepBuiltIn.applyMode, 'advise-only');
    assert.equal(evDeepBuiltIn.currentLabel, 'custom object');
    assert.match(evDeepBuiltIn.fallbackReason || '', /structured JSON object/i);
    const customDeepProvider = {
      ...claudeRecDeep,
      id: 'claude-custom-deep-obj',
      detectCurrent(raw) {
        const data = JSON.parse(raw);
        return {
          applicable: true,
          currentValue: data.cleanupPeriodDays,
          currentLabel: 'custom-v1',
          recommendedLabel: '30',
          canAutoApply: true,
          fallbackReason: null,
        };
      },
    };
    const evDeep = evaluateHarnessRecommendation(customDeepProvider, { homeDir: sb.home, env: deepEnv });
    assert.equal(evDeep.applyMode, 'auto-apply');
    fs.writeFileSync(deepClaudePath, JSON.stringify({ cleanupPeriodDays: makeDeep('v2') }, null, 2) + '\n', 'utf8');
    const resDeepStale = await applyHarnessRecommendations([{ id: customDeepProvider.id, decision: 'accepted' }], [evDeep], {
      homeDir: sb.home,
      configDir: sb.configDir,
      env: deepEnv,
      harnessCatalog: [customDeepProvider],
      confirmExternalWrites: true,
    });
    assert.equal(resDeepStale.ok, false);
    assert.equal(resDeepStale.wrote, false);
    assert.match(resDeepStale.error || '', /changed externally/i);

    // 13. UTF-8 BOM-prefixed TOML keeps BOM at byte zero when inserting a missing root key before [features].
    const bomToml = '\uFEFF[features]\nfoo = true\n';
    const patchedBom = patchTomlScalarConfig(bomToml, { section: null, key: 'approval_policy' }, 'on-request');
    assert.equal(patchedBom.ok, true);
    assert.equal(patchedBom.afterContent.startsWith('\uFEFFapproval_policy = "on-request"\n[features]\n'), true);
    assert.equal(patchedBom.afterContent.slice(1).includes('\uFEFF'), false);

    // 14. Remote UNC OPENCODE_CONFIG underneath local OPENCODE_CONFIG_DIR omitting share stays advise-only.
    const ocDirLocal = path.join(sb.xdgConfig, 'oc-dir-remote-under');
    sb.writeFile(path.join(ocDirLocal, 'opencode.json'), '{"theme": "dark"}\n');
    const evRemoteUnder = evaluateHarnessRecommendation(ocRec, {
      homeDir: sb.home,
      env: {
        ...sb.env,
        OPENCODE_CONFIG: '\\\\nonexistent-unc-host\\share\\opencode.json',
        OPENCODE_CONFIG_DIR: ocDirLocal,
      },
    });
    assert.ok(evRemoteUnder);
    assert.equal(evRemoteUnder.applyMode, 'advise-only');
    assert.match(evRemoteUnder.fallbackReason || '', /remote or UNC/i);

    // 15. Active Codex profile with satisfied stricter setting (sandbox_mode = "read-only") under [profiles.work] is recognized.
    sb.writeFile('.codex/config.toml', 'profile = "work"\n\n[profiles.work]\nsandbox_mode = "read-only"\n');
    assert.equal(evaluateHarnessRecommendation(codexRec, { homeDir: sb.home, env: sb.env }), null);
  } finally {
    sb.cleanup();
  }
});

test('#895 post-round-3 guards: Codex never policy, Windows home parity, read-only files, partial save recovery, TUI merge, TOML duplicates, YAML quotes, and JSON diff visibility', async () => {
  const sb = createSandbox('hm-895-post-r3-');
  try {
    const codexApprovalRec = HARNESS_ADVISOR_CATALOG.find((r) => r.id === 'codex-approval-policy');
    const codexSandboxRec = HARNESS_ADVISOR_CATALOG.find((r) => r.id === 'codex-sandbox-mode');
    const claudeRec = HARNESS_ADVISOR_CATALOG.find((r) => r.id === 'claude-cleanup-period');
    const ocRec = HARNESS_ADVISOR_CATALOG.find((r) => r.id === 'opencode-share-manual');
    const hermesRec = HARNESS_ADVISOR_CATALOG.find((r) => r.id === 'hermes-terminal-approval');

    // 1. Codex approval_policy = "never" with sandbox_mode = "read-only" is preserved (not weakened).
    sb.writeFile('.codex/config.toml', 'sandbox_mode = "read-only"\napproval_policy = "never"\n');
    assert.equal(
      evaluateHarnessRecommendation(codexApprovalRec, { homeDir: sb.home, env: sb.env }),
      null,
      'read-only + approval_policy=never must not recommend weakening to on-request'
    );

    // 1b. Codex approval_policy = "never" with non-read-only sandbox falls back to advise-only (never bulk-overwritten).
    sb.writeFile('.codex/config.toml', 'sandbox_mode = "workspace-write"\napproval_policy = "never"\n');
    const evCodexNever = evaluateHarnessRecommendation(codexApprovalRec, { homeDir: sb.home, env: sb.env });
    assert.ok(evCodexNever);
    assert.equal(evCodexNever.applyMode, 'advise-only');
    assert.equal(evCodexNever.diffPreview, null);
    assert.match(evCodexNever.fallbackReason || '', /never/i);

    // 2. Windows native home prefers USERPROFILE over Git Bash HOME so backup and restore share allowed roots.
    const winUserProfile = path.join(sb.root, 'win-userprofile');
    const winGitBashHome = path.join(sb.root, 'win-gitbash-home');
    fs.mkdirSync(winUserProfile, { recursive: true });
    fs.mkdirSync(path.join(winGitBashHome, '.claude'), { recursive: true });
    fs.writeFileSync(path.join(winGitBashHome, '.claude', 'settings.json'), '{}\n', 'utf8');
    const winEnv = {
      ...sb.env,
      platform: 'win32',
      HOME: winGitBashHome,
      USERPROFILE: winUserProfile,
      APPDATA: path.join(winUserProfile, 'AppData', 'Roaming'),
      LOCALAPPDATA: path.join(winUserProfile, 'AppData', 'Local'),
    };
    assert.equal(resolveAdvisorHomeDir({}, winEnv), path.resolve(winUserProfile));
    const evWinOutside = evaluateHarnessRecommendation(claudeRec, {
      env: { ...winEnv, CLAUDE_CONFIG_DIR: path.join(winGitBashHome, '.claude') },
    });
    assert.ok(evWinOutside);
    assert.equal(evWinOutside.applyMode, 'advise-only');
    assert.match(evWinOutside.fallbackReason || '', /outside standard backup\/restore roots/i);

    // 3. Read-only harness config file (0444) falls back to advise-only and apply refuses to overwrite permissions.
    const roClaudeDir = path.join(sb.home, '.claude-ro');
    const roClaudePath = sb.writeFile(path.join(roClaudeDir, 'settings.json'), '{"theme": "dark"}\n');
    fs.chmodSync(roClaudePath, 0o444);
    try {
      const evRo = evaluateHarnessRecommendation(claudeRec, {
        homeDir: sb.home,
        env: { ...sb.env, CLAUDE_CONFIG_DIR: roClaudeDir },
      });
      assert.ok(evRo);
      assert.equal(evRo.applyMode, 'advise-only');
      assert.match(evRo.fallbackReason || '', /read-only/i);

      // Even if a file becomes read-only after preview, apply must fail closed and keep 0444 intact.
      const raceClaudeDir = path.join(sb.home, '.claude-ro-race');
      const raceClaudePath = sb.writeFile(path.join(raceClaudeDir, 'settings.json'), '{"theme": "dark"}\n');
      const raceEnv = { ...sb.env, CLAUDE_CONFIG_DIR: raceClaudeDir };
      const evRace = evaluateHarnessRecommendation(claudeRec, { homeDir: sb.home, env: raceEnv });
      assert.equal(evRace.applyMode, 'auto-apply');
      fs.chmodSync(raceClaudePath, 0o444);
      try {
        const resRace = await applyHarnessRecommendations([{ id: claudeRec.id, decision: 'accepted' }], [evRace], {
          homeDir: sb.home,
          configDir: sb.configDir,
          env: raceEnv,
          confirmExternalWrites: true,
        });
        assert.equal(resRace.ok, false);
        assert.equal(resRace.wrote, false);
        assert.match(resRace.error || '', /read-only/i);
        assert.equal(fs.readFileSync(raceClaudePath, 'utf8'), '{"theme": "dark"}\n');
      } finally {
        fs.chmodSync(raceClaudePath, 0o600);
      }
    } finally {
      fs.chmodSync(roClaudePath, 0o600);
    }

    // 4. Document-wide duplicate TOML keys (even on unrelated keys) fail closed to advise-only.
    const dupToml = 'model = "o3"\nmodel = "gpt-5"\n';
    const patchedDup = patchTomlScalarConfig(dupToml, { section: null, key: 'sandbox_mode' }, 'workspace-write');
    assert.equal(patchedDup.ok, false);
    assert.match(patchedDup.reason || '', /duplicate/i);
    sb.writeFile('.codex/config.toml', dupToml);
    const evDupCodex = evaluateHarnessRecommendation(codexSandboxRec, { homeDir: sb.home, env: sb.env });
    assert.ok(evDupCodex);
    assert.equal(evDupCodex.applyMode, 'advise-only');

    // 5. Hermes flow mapping ignores quoted commas/mode text inside string values.
    const hermesDir = path.join(sb.home, '.hermes-quoted');
    sb.writeFile(
      path.join(hermesDir, 'config.yaml'),
      'approvals: {description: "text, mode: manual, here", mode: off}\n'
    );
    const evHermesQuoted = evaluateHarnessRecommendation(hermesRec, {
      homeDir: sb.home,
      env: { ...sb.env, HERMES_HOME: hermesDir },
    });
    assert.ok(evHermesQuoted, 'quoted mode: manual inside description must not suppress warning');
    assert.equal(evHermesQuoted.currentLabel, 'off');

    // 6. Non-secret values in JSON diff preview stay visible (e.g., "share": "auto" -> "manual"), while secrets stay redacted.
    const ocPath = sb.writeFile(
      path.join(sb.xdgConfig, 'opencode', 'opencode.json'),
      JSON.stringify({ share: 'auto', apiKey: 'sk-ant-api03-secretvalue1234567890abcdef' }, null, 2) + '\n'
    );
    const evOcDiff = evaluateHarnessRecommendation(ocRec, { homeDir: sb.home, env: sb.env });
    assert.ok(evOcDiff && evOcDiff.applyMode === 'auto-apply' && evOcDiff.diffPreview);
    assert.match(evOcDiff.diffPreview.text, /"share": "auto"/);
    assert.match(evOcDiff.diffPreview.text, /"share": "manual"/);
    assert.equal(evOcDiff.diffPreview.text.includes('sk-ant-api03'), false);
    assert.equal(fs.readFileSync(ocPath, 'utf8').includes('"auto"'), true);

    // 7. Concurrent advisor review in TUI merges with a CLI review completed while modal was open.
    const tuiClaudeDir = path.join(sb.home, '.claude-tui-merge');
    sb.writeFile(path.join(tuiClaudeDir, 'settings.json'), '{}\n');
    const mergeEnv = { ...sb.env, CLAUDE_CONFIG_DIR: tuiClaudeDir };
    const state = createInitialTuiState({
      config: loadConfigReadOnly({ configDir: sb.configDir }),
      appVersion: '2.16.0',
      harnesses: [{ id: 'claude', installed: true }],
    });
    const actions = createTuiActions({
      state,
      runtime: { exited: false, tuiSuspended: false, pendingReleaseNotesReqId: 0, lastHitMap: {}, lastCols: 90, lastRows: 24 },
      services: {
        configDir: sb.configDir,
        loadConfig: () => loadConfigReadOnly({ configDir: sb.configDir }),
        loadConfigReadOnly: () => loadConfigReadOnly({ configDir: sb.configDir }),
        saveConfigSafe: (patch, opts) => saveConfigSafe(patch, { configDir: sb.configDir, expectedFields: opts?.expectedFields }),
        resolveIconMode: () => ({ mode: 'unicode', setting: 'auto', detection: { reason: 'test' } }),
      },
      core: {
        stdout: { rows: 24, columns: 90 },
        env: mergeEnv,
        setNotice: (level, text) => {
          state.notice = { level, text };
        },
        persistConfig: (patch, expectedFields) =>
          saveConfigSafe(patch, { configDir: sb.configDir, expectedFields }),
        applyConfigState: (nextCfg) => {
          state.config = nextCfg;
        },
        render: () => {},
      },
    });
    actions.openAdvisorModal({
      scope: 'harnesses',
      homeDir: sb.home,
      harnessCatalog: [claudeRec],
      detectedHarnesses: state.harnesses,
    });
    // Simulate a separate CLI review completing while the TUI modal stays open.
    applyHmRecommendations([{ id: 'view-mode-full', decision: 'kept' }], {
      configDir: sb.configDir,
      version: '2.16.0',
      markReviewed: false,
      seenHarnesses: ['codex'],
    });
    const cbs = actions.getAdvisorCallbacks();
    let savePromise = null;
    const wrappedCbs = { ...cbs, onSave: (...args) => { savePromise = cbs.onSave(...args); } };
    handleAdvisorModalKey(state.advisorModal, 'a', { name: 'a' }, wrappedCbs);
    handleAdvisorModalKey(state.advisorModal, 'y', { name: 'y' }, wrappedCbs);
    await savePromise;
    const postMergeCfg = loadConfigReadOnly({ configDir: sb.configDir });
    assert.equal(postMergeCfg.advisorDecisions['view-mode-full']?.decision, 'kept', 'CLI decision preserved');
    assert.equal(postMergeCfg.advisorDecisions['claude-cleanup-period']?.decision, 'accepted', 'TUI decision saved');
    assert.ok(postMergeCfg.advisorSeenHarnesses.includes('codex'), 'CLI seenHarnesses preserved');
    assert.ok(postMergeCfg.advisorSeenHarnesses.includes('claude'), 'TUI seenHarnesses saved');

    // 8. When hm config.json save fails after external harness writes succeeded, CLI JSON + TUI report changed files and backupId.
    const partialClaudeDir = path.join(sb.home, '.claude-partial-save');
    sb.writeFile(path.join(partialClaudeDir, 'settings.json'), '{}\n');
    const partialEnv = { ...sb.env, CLAUDE_CONFIG_DIR: partialClaudeDir };
    // TUI partial save notice
    const stateFail = createInitialTuiState({
      config: DEFAULT_CONFIG,
      appVersion: '2.16.0',
      harnesses: [{ id: 'claude', installed: true }],
    });
    const actionsFail = createTuiActions({
      state: stateFail,
      runtime: { exited: false, tuiSuspended: false, pendingReleaseNotesReqId: 0, lastHitMap: {}, lastCols: 90, lastRows: 24 },
      services: {
        configDir: sb.configDir,
        loadConfig: () => DEFAULT_CONFIG,
        loadConfigReadOnly: () => DEFAULT_CONFIG,
        saveConfigSafe: () => ({ ok: false, code: 'EACCES', error: 'permission denied' }),
        resolveIconMode: () => ({ mode: 'unicode', setting: 'auto', detection: { reason: 'test' } }),
      },
      core: {
        stdout: { rows: 24, columns: 90 },
        env: partialEnv,
        setNotice: (level, text) => {
          stateFail.notice = { level, text };
        },
        persistConfig: () => ({ ok: false, code: 'EACCES', error: 'permission denied' }),
        applyConfigState: () => {},
        render: () => {},
      },
    });
    actionsFail.openAdvisorModal({
      scope: 'harnesses',
      homeDir: sb.home,
      harnessCatalog: [claudeRec],
      detectedHarnesses: stateFail.harnesses,
    });
    const cbsFail = actionsFail.getAdvisorCallbacks();
    let failPromise = null;
    const wrappedFail = { ...cbsFail, onSave: (...args) => { failPromise = cbsFail.onSave(...args); } };
    handleAdvisorModalKey(stateFail.advisorModal, 'a', { name: 'a' }, wrappedFail);
    handleAdvisorModalKey(stateFail.advisorModal, 'y', { name: 'y' }, wrappedFail);
    await failPromise;
    assert.match(stateFail.notice?.text || '', /applied 1 external edit/i);
    assert.match(stateFail.notice?.text || '', /settings\.json/i);
    assert.match(stateFail.notice?.text || '', /backup /i);

    // CLI --json partial save error reports harnessChanges + backupId when configDir/config.json is unwritable.
    const cliPartialDir = path.join(sb.home, '.claude-cli-partial');
    sb.writeFile(path.join(cliPartialDir, 'settings.json'), '{}\n');
    const unwritableCfgDir = path.join(sb.root, 'ro-cfg-dir');
    fs.mkdirSync(unwritableCfgDir, { recursive: true });
    // Pre-create backups dir writable while config.json is a directory so saveConfig fails cleanly cross-platform.
    fs.mkdirSync(path.join(unwritableCfgDir, 'config.json'), { recursive: true });
    const logs = [];
    const origLog = console.log;
    const prevExit = process.exitCode;
    console.log = (...args) => logs.push(args.join(' '));
    try {
      await cmdSetup(
        {
          flags: new Set(['--apply-recommended', '--yes']),
          jsonMode: true,
          cliScope: 'harnesses',
          appVersion: '2.16.0',
          c,
        },
        {
          configDir: unwritableCfgDir,
          homeDir: sb.home,
          env: { ...sb.env, CLAUDE_CONFIG_DIR: cliPartialDir },
          detectedHarnesses: ['claude'],
          harnessCatalog: [claudeRec],
        }
      );
    } finally {
      console.log = origLog;
    }
    const payload = JSON.parse(logs.join('\n'));
    assert.equal(payload.ok, false);
    assert.equal(payload.code, 'PARTIAL_APPLY_CONFIG_WRITE_FAILED');
    assert.equal(payload.wrote, true);
    assert.ok(payload.backupId, 'JSON partial failure must include backupId');
    assert.equal(payload.harnessChanges.length, 1);
    assert.equal(process.exitCode, 1);
    process.exitCode = prevExit;

    // 9. OpenCode global config.json share="disabled" is preserved when opencode.json omits share.
    const ocGlobalDir = path.join(sb.root, 'xdg-oc-disabled', 'opencode');
    fs.mkdirSync(ocGlobalDir, { recursive: true });
    fs.writeFileSync(path.join(ocGlobalDir, 'config.json'), '{"share": "disabled"}\n', 'utf8');
    fs.writeFileSync(path.join(ocGlobalDir, 'opencode.json'), '{}\n', 'utf8');
    assert.equal(
      evaluateHarnessRecommendation(ocRec, {
        homeDir: sb.home,
        env: { ...sb.env, XDG_CONFIG_HOME: path.join(sb.root, 'xdg-oc-disabled') },
      }),
      null,
      'OpenCode global config.json share=disabled must suppress manual recommendation'
    );

    // 10. Failed harness scan reports HARNESS_SCAN_FAILED in --scope harnesses --json and never stamps advisorLastReviewedVersion in --scope all.
    const scanErrLogs = [];
    console.log = (...args) => scanErrLogs.push(args.join(' '));
    try {
      await cmdSetup(
        { flags: new Set(['--json']), jsonMode: true, cliScope: 'harnesses', appVersion: '2.16.0', c },
        {
          configDir: sb.configDir,
          homeDir: sb.home,
          env: sb.env,
          scanHarnessesFn: async () => {
            throw new Error('simulated scanner failure');
          },
        }
      );
    } finally {
      console.log = origLog;
    }
    const scanErrPayload = JSON.parse(scanErrLogs.join('\n'));
    assert.equal(scanErrPayload.ok, false);
    assert.equal(scanErrPayload.code, 'HARNESS_SCAN_FAILED');
    assert.deepEqual(validateCliJsonPayload('setup', scanErrPayload).errors, []);
    assert.equal(process.exitCode, 1);
    process.exitCode = prevExit;

    // 10b. --scope harnesses --apply-recommended --json scan failure also conforms to validateSetupPayload contract.
    const scanApplyErrLogs = [];
    console.log = (...args) => scanApplyErrLogs.push(args.join(' '));
    try {
      await cmdSetup(
        { flags: new Set(['--apply-recommended', '--json']), jsonMode: true, cliScope: 'harnesses', appVersion: '2.16.0', c },
        {
          configDir: sb.configDir,
          homeDir: sb.home,
          env: sb.env,
          scanHarnessesFn: async () => {
            throw new Error('simulated scanner failure');
          },
        }
      );
    } finally {
      console.log = origLog;
    }
    const scanApplyErrPayload = JSON.parse(scanApplyErrLogs.join('\n'));
    assert.equal(scanApplyErrPayload.ok, false);
    assert.equal(scanApplyErrPayload.code, 'HARNESS_SCAN_FAILED');
    assert.deepEqual(validateCliJsonPayload('setup', scanApplyErrPayload).errors, []);
    assert.equal(process.exitCode, 1);
    process.exitCode = prevExit;

    const scanAllCfgDir = path.join(sb.root, 'cfg-scan-all');
    fs.mkdirSync(scanAllCfgDir, { recursive: true });
    console.log = () => {};
    try {
      await cmdSetup(
        { flags: new Set(['--apply-recommended']), jsonMode: false, cliScope: 'all', appVersion: '2.16.0', c },
        {
          configDir: scanAllCfgDir,
          homeDir: sb.home,
          env: sb.env,
          scanHarnessesFn: async () => {
            throw new Error('simulated scanner failure');
          },
        }
      );
    } finally {
      console.log = origLog;
    }
    assert.equal(
      loadConfigReadOnly({ configDir: scanAllCfgDir }).advisorLastReviewedVersion,
      null,
      'all-scope --apply-recommended must not mark release reviewed when harness scan failed'
    );
    assert.equal(process.exitCode, 1, 'text-mode --scope all --apply-recommended must exit non-zero when scan failed');
    process.exitCode = prevExit;

    // 11. Remote POSIX UNC CLAUDE_CONFIG_DIR=//server/share stays advise-only (never collapsed to /server/share).
    const evPosixUncClaude = evaluateHarnessRecommendation(claudeRec, {
      homeDir: sb.home,
      env: { ...sb.env, CLAUDE_CONFIG_DIR: '//nonexistent-unc-host/share' },
    });
    assert.ok(evPosixUncClaude);
    assert.equal(evPosixUncClaude.applyMode, 'advise-only');
    assert.equal(evPosixUncClaude.configPath, '//nonexistent-unc-host/share/settings.json');
    assert.match(evPosixUncClaude.fallbackReason || '', /Remote or UNC/i);

    // 11b. Remote POSIX UNC XDG_CONFIG_HOME=//server/share stays advise-only for OpenCode.
    const evPosixUncXdg = evaluateHarnessRecommendation(ocRec, {
      homeDir: sb.home,
      env: { ...sb.env, XDG_CONFIG_HOME: '//nonexistent-unc-host/share' },
    });
    assert.ok(evPosixUncXdg);
    assert.equal(evPosixUncXdg.applyMode, 'advise-only');
    assert.equal(evPosixUncXdg.configPath, '//nonexistent-unc-host/share/opencode/opencode.json');
    assert.match(evPosixUncXdg.fallbackReason || '', /Remote or UNC/i);

    // 12. dismissAdvisorUpgradeNotice merges advisorNoticeDismissedHarnesses and guards version stamp via expectedFields CAS without mutating advisorSeenHarnesses.
    const dismissCfgDir = path.join(sb.root, 'cfg-dismiss-cas');
    fs.mkdirSync(dismissCfgDir, { recursive: true });
    saveConfigSafe({ advisorSeenHarnesses: ['claude'], advisorNoticeDismissedHarnesses: ['claude'] }, { configDir: dismissCfgDir });
    let injectedConcurrent = false;
    const dismissRes = dismissAdvisorUpgradeNotice('2.16.0', {
      configDir: dismissCfgDir,
      dismissedHarnesses: ['gemini'],
      loadLatestConfigFn: () => loadConfigReadOnly({ configDir: dismissCfgDir }),
      saveConfigFn: (patch, saveOpts) => {
        if (!injectedConcurrent) {
          injectedConcurrent = true;
          saveConfigSafe(
            { advisorNoticeDismissedHarnesses: ['claude', 'codex'], advisorNoticeDismissedVersion: '2.17.0' },
            { configDir: dismissCfgDir }
          );
        }
        return saveConfigSafe(patch, { configDir: dismissCfgDir, expectedFields: saveOpts?.expectedFields });
      },
    });
    assert.equal(dismissRes?.ok, true);
    const afterDismiss = loadConfigReadOnly({ configDir: dismissCfgDir });
    assert.deepEqual(afterDismiss.advisorSeenHarnesses, ['claude'], 'dismissing notice must leave advisorSeenHarnesses unchanged');
    assert.deepEqual(afterDismiss.advisorNoticeDismissedHarnesses, ['claude', 'codex', 'gemini']);
    assert.equal(afterDismiss.advisorNoticeDismissedVersion, '2.17.0', 'older dismissal must not regress newer stamp');

    // 13. Repeated OpenCode layer path preserves last application order (config.json disabled -> opencode.json auto -> OPENCODE_CONFIG=config.json -> OPENCODE_CONFIG_DIR {}).
    const ocRepeatXdg = path.join(sb.root, 'xdg-oc-repeat');
    const ocRepeatGlobal = path.join(ocRepeatXdg, 'opencode');
    const ocRepeatDir = path.join(sb.home, 'oc-repeat-dir');
    fs.mkdirSync(ocRepeatGlobal, { recursive: true });
    fs.mkdirSync(ocRepeatDir, { recursive: true });
    const repeatGlobalCfg = path.join(ocRepeatGlobal, 'config.json');
    fs.writeFileSync(repeatGlobalCfg, '{"share": "disabled"}\n', 'utf8');
    fs.writeFileSync(path.join(ocRepeatGlobal, 'opencode.json'), '{"share": "auto"}\n', 'utf8');
    fs.writeFileSync(path.join(ocRepeatDir, 'opencode.json'), '{}\n', 'utf8');
    assert.equal(
      evaluateHarnessRecommendation(ocRec, {
        homeDir: sb.home,
        env: {
          ...sb.env,
          XDG_CONFIG_HOME: ocRepeatXdg,
          OPENCODE_CONFIG: repeatGlobalCfg,
          OPENCODE_CONFIG_DIR: ocRepeatDir,
        },
      }),
      null,
      'repeated config.json re-disabling share must override earlier opencode.json auto'
    );

    // 14. Duplicate keys inside a TOML inline table fail closed to advise-only.
    const dupInlineToml = 'x = { a = 1, a = 2 }\n';
    const patchedInlineDup = patchTomlScalarConfig(dupInlineToml, { section: null, key: 'sandbox_mode' }, 'workspace-write');
    assert.equal(patchedInlineDup.ok, false);
    assert.match(patchedInlineDup.reason || '', /inline table.*duplicate/i);
    const nestedInlineDup = 'x = { outer = { k = 1, k = 2 } }\n';
    assert.equal(patchTomlScalarConfig(nestedInlineDup, { section: null, key: 'sandbox_mode' }, 'workspace-write').ok, false);
    const validInlineToml = 'x = { a = 1, b = 2 }\n';
    assert.equal(patchTomlScalarConfig(validInlineToml, { section: null, key: 'sandbox_mode' }, 'workspace-write').ok, true);

    // 15. Opaque TOML inline-table credentials never leak into advisor diff previews.
    const opaqueCred = 'opaque-inline-secret-99887766';
    sb.writeFile(
      '.codex/config.toml',
      `sandbox_mode = "danger-full-access"\nmcp_servers.foo = { command = "npx", env = { CUSTOM_CRED = "${opaqueCred}" } }\n`
    );
    const evOpaqueToml = evaluateHarnessRecommendation(codexSandboxRec, { homeDir: sb.home, env: sb.env });
    assert.ok(evOpaqueToml && evOpaqueToml.applyMode === 'auto-apply' && evOpaqueToml.diffPreview);
    assert.equal(evOpaqueToml.diffPreview.text.includes(opaqueCred), false, 'opaque inline env value must never leak');
    const { buildRedactedConfigDiffPreview } = await import('../../src/advisor-patchers.js');
    const ctxDiff = buildRedactedConfigDiffPreview(
      `mcp_servers.foo = { command = "npx", env = { CUSTOM_CRED = "${opaqueCred}" } }\n`,
      `sandbox_mode = "workspace-write"\nmcp_servers.foo = { command = "npx", env = { CUSTOM_CRED = "${opaqueCred}" } }\n`,
      { format: 'toml', contextLines: 2 }
    );
    assert.equal(ctxDiff.text.includes(opaqueCred), false, 'even with contextLines:2, inline table strings must be masked');

    // 16. OpenCode omitting share locally falls back to advise-only (unknown org .well-known policy).
    const ocUnknownXdg = path.join(sb.root, 'xdg-oc-unknown');
    fs.mkdirSync(path.join(ocUnknownXdg, 'opencode'), { recursive: true });
    fs.writeFileSync(path.join(ocUnknownXdg, 'opencode', 'opencode.json'), '{"theme": "dark"}\n', 'utf8');
    const evOcUnknown = evaluateHarnessRecommendation(ocRec, {
      homeDir: sb.home,
      env: { ...sb.env, XDG_CONFIG_HOME: ocUnknownXdg },
    });
    assert.ok(evOcUnknown);
    assert.equal(evOcUnknown.applyMode, 'advise-only');
    assert.match(evOcUnknown.fallbackReason || '', /well-known|disabled/i);

    // 17. Hermes YAML flow keys are case-sensitive (`Mode: manual` does not satisfy `mode: off`).
    const hermesCaseDir = path.join(sb.home, '.hermes-case');
    sb.writeFile(path.join(hermesCaseDir, 'config.yaml'), 'approvals: { Mode: manual, mode: off }\n');
    const evHermesCase = evaluateHarnessRecommendation(hermesRec, {
      homeDir: sb.home,
      env: { ...sb.env, HERMES_HOME: hermesCaseDir },
    });
    assert.ok(evHermesCase, 'capitalized Mode: manual must not suppress mode: off warning');
    assert.equal(evHermesCase.currentLabel, 'off');

    // 18. Symlinked ancestor on lower-precedence OpenCode layer returns advise-only without following symlink.
    if (process.platform !== 'win32') {
      const ocSymXdg = path.join(sb.root, 'xdg-oc-sym');
      const ocSymTarget = path.join(sb.root, 'outside-oc-target');
      fs.mkdirSync(ocSymXdg, { recursive: true });
      fs.mkdirSync(ocSymTarget, { recursive: true });
      fs.writeFileSync(path.join(ocSymTarget, 'opencode.json'), '{"share": "auto"}\n', 'utf8');
      fs.symlinkSync(ocSymTarget, path.join(ocSymXdg, 'opencode'));
      const ocLocalTop = path.join(sb.home, 'oc-sym-top.json');
      fs.writeFileSync(ocLocalTop, '{"theme": "dark"}\n', 'utf8');
      const evOcSymLayer = evaluateHarnessRecommendation(ocRec, {
        homeDir: sb.home,
        env: { ...sb.env, XDG_CONFIG_HOME: ocSymXdg, OPENCODE_CONFIG: ocLocalTop },
      });
      assert.ok(evOcSymLayer);
      assert.equal(evOcSymLayer.applyMode, 'advise-only');
      assert.match(evOcSymLayer.fallbackReason || '', /symlinked/i);
    }

    // 19. TUI hm-only advisor review keeps detected harnesses unseen; TUI exit cancels pending advisor write.
    const hmOnlyCfgDir = path.join(sb.root, 'cfg-tui-hm-only');
    fs.mkdirSync(hmOnlyCfgDir, { recursive: true });
    const stateHmOnly = createInitialTuiState({
      config: DEFAULT_CONFIG,
      appVersion: '2.16.0',
      harnesses: [{ id: 'claude', installed: true }],
    });
    const actionsHmOnly = createTuiActions({
      state: stateHmOnly,
      runtime: { exited: false, tuiSuspended: false, pendingReleaseNotesReqId: 0, lastHitMap: {}, lastCols: 90, lastRows: 24 },
      services: {
        configDir: hmOnlyCfgDir,
        loadConfig: () => loadConfigReadOnly({ configDir: hmOnlyCfgDir }),
        loadConfigReadOnly: () => loadConfigReadOnly({ configDir: hmOnlyCfgDir }),
        saveConfigSafe: (patch, opts) => saveConfigSafe(patch, { configDir: hmOnlyCfgDir, expectedFields: opts?.expectedFields }),
        resolveIconMode: () => ({ mode: 'unicode', setting: 'auto', detection: { reason: 'test' } }),
      },
      core: {
        stdout: { rows: 24, columns: 90 },
        env: sb.env,
        setNotice: (level, text) => {
          stateHmOnly.notice = { level, text };
        },
        persistConfig: (patch, expectedFields) =>
          saveConfigSafe(patch, { configDir: hmOnlyCfgDir, expectedFields }),
        applyConfigState: (nextCfg) => {
          stateHmOnly.config = nextCfg;
        },
        render: () => {},
      },
    });
    actionsHmOnly.openAdvisorModal({
      scope: 'hm',
      homeDir: sb.home,
      detectedHarnesses: stateHmOnly.harnesses,
      catalog: [
        {
          id: 'test-hm-only-item',
          introducedIn: '2.16.0',
          category: 'ui',
          configKey: 'density',
          recommendedValue: 'compact',
          title: 'Compact',
          why: 'Test',
          applies: () => true,
        },
      ],
    });
    const hmOnlyCbs = actionsHmOnly.getAdvisorCallbacks();
    let hmOnlyPromise = null;
    const wrappedHmOnly = { ...hmOnlyCbs, onSave: (...args) => { hmOnlyPromise = hmOnlyCbs.onSave(...args); } };
    handleAdvisorModalKey(stateHmOnly.advisorModal, 'k', { name: 'k' }, wrappedHmOnly);
    handleAdvisorModalKey(stateHmOnly.advisorModal, '\r', { name: 'return' }, wrappedHmOnly);
    await hmOnlyPromise;
    assert.deepEqual(loadConfigReadOnly({ configDir: hmOnlyCfgDir }).advisorSeenHarnesses, []);

    // Cancellation during in-flight backup prevents external file write after TUI exit.
    const cancelClaudeDir = path.join(sb.home, '.claude-tui-cancel');
    const cancelClaudePath = sb.writeFile(path.join(cancelClaudeDir, 'settings.json'), '{"theme": "dark"}\n');
    const cancelAbort = new AbortController();
    let resolveCancelBackup;
    let trackedPromise = null;
    const cancelRuntime = { exited: false, tuiSuspended: false, pendingReleaseNotesReqId: 0, lastHitMap: {}, lastCols: 90, lastRows: 24 };
    const stateCancel = createInitialTuiState({
      config: DEFAULT_CONFIG,
      appVersion: '2.16.0',
      harnesses: [{ id: 'claude', installed: true }],
    });
    const actionsCancel = createTuiActions({
      state: stateCancel,
      runtime: cancelRuntime,
      services: {
        configDir: hmOnlyCfgDir,
        loadConfig: () => loadConfigReadOnly({ configDir: hmOnlyCfgDir }),
        loadConfigReadOnly: () => loadConfigReadOnly({ configDir: hmOnlyCfgDir }),
        createBackupSnapshot: () => new Promise((r) => { resolveCancelBackup = r; }),
        resolveIconMode: () => ({ mode: 'unicode', setting: 'auto', detection: { reason: 'test' } }),
      },
      core: {
        stdout: { rows: 24, columns: 90 },
        env: { ...sb.env, CLAUDE_CONFIG_DIR: cancelClaudeDir },
        advisorAbortSignal: cancelAbort.signal,
        trackAdvisorOp: (p) => { trackedPromise = p; return p; },
        setNotice: () => {},
        persistConfig: () => ({ ok: true }),
        applyConfigState: () => {},
        render: () => {},
      },
    });
    actionsCancel.openAdvisorModal({
      scope: 'harnesses',
      homeDir: sb.home,
      harnessCatalog: [claudeRec],
      detectedHarnesses: stateCancel.harnesses,
    });
    const cancelCbs = actionsCancel.getAdvisorCallbacks();
    handleAdvisorModalKey(stateCancel.advisorModal, 'a', { name: 'a' }, cancelCbs);
    handleAdvisorModalKey(stateCancel.advisorModal, 'y', { name: 'y' }, cancelCbs);
    assert.ok(trackedPromise, 'advisor save must register with shutdown op tracker');
    cancelRuntime.exited = true;
    cancelAbort.abort();
    resolveCancelBackup({ ok: true, snapshot: { id: 'snap-cancel', entries: [{ path: cancelClaudePath }] } });
    await trackedPromise;
    assert.equal(fs.readFileSync(cancelClaudePath, 'utf8'), '{"theme": "dark"}\n', 'cancelled TUI save must not write harness config');

    // 20. Shell completions suggest per-command --scope values for setup vs bug-report.
    const { generateBashCompletion, generatePwshCompletion, generateZshCompletion, generateFishCompletion } = await import('../../src/cli/completion.js');
    const bashComp = generateBashCompletion();
    assert.match(bashComp, /setup\|advisor\) flag_vals="hm harnesses all"/);
    assert.match(bashComp, /bug-report[^)]*\) flag_vals="focused full"/);
    const pwshComp = generatePwshCompletion();
    assert.match(pwshComp, /'setup', 'advisor'.*'hm', 'harnesses', 'all'/);
    assert.match(pwshComp, /'bug-report'.*'focused', 'full'/);
    const zshComp = generateZshCompletion();
    assert.match(zshComp, /--scope\[[^\]]*\]:scope:\(hm harnesses all\)/);
    assert.match(zshComp, /--scope\[[^\]]*\]:scope:\(focused full\)/);
    const fishComp = generateFishCompletion();
    assert.match(fishComp, /__hm_using_command setup advisor.*-l scope -x -a 'hm harnesses all'/);
    assert.match(fishComp, /__hm_using_command bug-report.*-l scope -x -a 'focused full'/);

    // 21. Codex sandbox_mode absent stays advise-only (never loosens read-only default); explicit danger-full-access auto-tightens.
    sb.writeFile('.codex/config.toml', 'model = "gpt-5"\n');
    const evUnsetSandbox = evaluateHarnessRecommendation(codexSandboxRec, { homeDir: sb.home, env: sb.env });
    assert.ok(evUnsetSandbox);
    assert.equal(evUnsetSandbox.applyMode, 'advise-only');
    assert.match(evUnsetSandbox.fallbackReason || '', /read-only/i);
    sb.writeFile('.codex/config.toml', 'model = "gpt-5"\nsandbox_mode = "danger-full-access"\n');
    const evDangerSandbox = evaluateHarnessRecommendation(codexSandboxRec, { homeDir: sb.home, env: sb.env });
    assert.ok(evDangerSandbox);
    assert.equal(evDangerSandbox.applyMode, 'auto-apply');

    // 22. Codex active profile name preserves leading/trailing whitespace in table lookup.
    sb.writeFile(
      '.codex/config.toml',
      'profile = " work "\nsandbox_mode = "danger-full-access"\n\n[profiles." work "]\nsandbox_mode = "read-only"\n'
    );
    const evSpaceProfSat = evaluateHarnessRecommendation(codexSandboxRec, { homeDir: sb.home, env: sb.env });
    assert.equal(evSpaceProfSat, null, 'whitespace-padded active profile with read-only must satisfy recommendation');
    sb.writeFile(
      '.codex/config.toml',
      'profile = " work "\nsandbox_mode = "workspace-write"\n\n[profiles." work "]\nsandbox_mode = "danger-full-access"\n'
    );
    const evSpaceProfUnsafe = evaluateHarnessRecommendation(codexSandboxRec, { homeDir: sb.home, env: sb.env });
    assert.ok(evSpaceProfUnsafe);
    assert.equal(evSpaceProfUnsafe.applyMode, 'advise-only');
    assert.match(evSpaceProfUnsafe.fallbackReason || '', /profiles\." work "/);

    // 23. Invalid TOML calendar dates/times are rejected before patching; valid leap/RFC3339 dates pass.
    assert.equal(patchTomlScalarConfig('other = 2024-99-99\n', { section: null, key: 'sandbox_mode' }, 'workspace-write').ok, false);
    assert.equal(patchTomlScalarConfig('other = 2023-02-29\n', { section: null, key: 'sandbox_mode' }, 'workspace-write').ok, false);
    assert.equal(patchTomlScalarConfig('other = 2024-04-31\n', { section: null, key: 'sandbox_mode' }, 'workspace-write').ok, false);
    assert.equal(patchTomlScalarConfig('other = 2024-05-01T25:00:00Z\n', { section: null, key: 'sandbox_mode' }, 'workspace-write').ok, false);
    assert.equal(patchTomlScalarConfig('other = 12:30:99\n', { section: null, key: 'sandbox_mode' }, 'workspace-write').ok, false);
    assert.equal(patchTomlScalarConfig('other = 2024-02-29T12:30:45+02:30\n', { section: null, key: 'sandbox_mode' }, 'workspace-write').ok, true);

    // 24. getAdvisorStatus with scope:'hm' skips external harness config evaluation completely.
    let probeCalled = false;
    const hmOnlyStatus = getAdvisorStatus(DEFAULT_CONFIG, sb.env, {
      scope: 'hm',
      homeDir: sb.home,
      detectedHarnesses: ['claude', 'codex'],
      harnessCatalog: [
        {
          ...codexSandboxRec,
          id: 'probe-harness-should-not-run',
          configPath: () => {
            probeCalled = true;
            return path.join(sb.home, '.codex', 'config.toml');
          },
        },
      ],
    });
    assert.equal(probeCalled, false, 'scope: hm must not probe or read external harness configs');
    assert.equal(hmOnlyStatus.harnessPending.length, 0);

    // 25. Compact JSON reformatting keeps unrelated env entries out of the diff, and masks ${VAR:-literal} even with context lines.
    const defaultCred = 'opaque-fallback-cred-77441122';
    const compactEnvBefore = `{"env":{"CUSTOM_VAR":"\${MY_VAR:-${defaultCred}}","PURE_REF":"\${SAFE_VAR}"}}`;
    sb.writeFile('.claude/settings.json', compactEnvBefore);
    const evCompactEnv = evaluateHarnessRecommendation(
      HARNESS_ADVISOR_CATALOG.find((r) => r.id === 'claude-cleanup-period'),
      { homeDir: sb.home, env: sb.env }
    );
    assert.ok(evCompactEnv && evCompactEnv.diffPreview);
    assert.equal(evCompactEnv.diffPreview.text.includes(defaultCred), false, '${VAR:-default} credential must be masked in diff preview');
    assert.equal(evCompactEnv.diffPreview.text.includes('CUSTOM_VAR'), false, 'unrelated env keys must not appear in diff preview');
    const ctxJsonDiff = buildRedactedConfigDiffPreview(
      compactEnvBefore,
      JSON.stringify({ env: { CUSTOM_VAR: `\${MY_VAR:-${defaultCred}}`, PURE_REF: '${SAFE_VAR}' }, cleanupPeriodDays: 30 }, null, 2) + '\n',
      { format: 'json', contextLines: 4 }
    );
    assert.equal(ctxJsonDiff.text.includes(defaultCred), false, 'even with contextLines, ${VAR:-default} must be masked');
    assert.ok(ctxJsonDiff.text.includes('${SAFE_VAR}'), 'pure ${VAR} placeholder stays readable in context lines');

    // 26. Inaccessible OPENCODE_CONFIG_DIR does not fall through to lower-precedence config; falls back to advise-only.
    if (process.platform !== 'win32' && typeof process.getuid === 'function' && process.getuid() !== 0) {
      const blockedDir = path.join(sb.root, 'opencode-no-access');
      fs.mkdirSync(blockedDir, { recursive: true });
      fs.writeFileSync(path.join(blockedDir, 'opencode.json'), '{"share":"disabled"}\n', 'utf8');
      const fallbackOc = sb.writeFile(path.join(sb.xdgConfig, 'opencode-fallback', 'opencode.json'), '{"share":"auto"}\n');
      fs.chmodSync(blockedDir, 0o000);
      try {
        const evBlockedOc = evaluateHarnessRecommendation(ocRec, {
          homeDir: sb.home,
          env: { ...sb.env, OPENCODE_CONFIG_DIR: blockedDir, OPENCODE_CONFIG: fallbackOc },
        });
        assert.ok(evBlockedOc);
        assert.equal(evBlockedOc.applyMode, 'advise-only');
        assert.notEqual(evBlockedOc.configPath, fallbackOc, 'must not fall through to lower-precedence file on EACCES');
      } finally {
        fs.chmodSync(blockedDir, 0o700);
      }
    }

    // 27. applyHarnessRecommendations forwards opts.signal into backup snapshot creation.
    const sigClaudeDir = path.join(sb.home, '.claude-signal-fwd');
    sb.writeFile(path.join(sigClaudeDir, 'settings.json'), '{"theme":"dark"}\n');
    const sigController = new AbortController();
    let seenBackupSignal = null;
    const evSigRec = evaluateHarnessRecommendation(
      HARNESS_ADVISOR_CATALOG.find((r) => r.id === 'claude-cleanup-period'),
      { homeDir: sb.home, env: { ...sb.env, CLAUDE_CONFIG_DIR: sigClaudeDir } }
    );
    await applyHarnessRecommendations([{ id: evSigRec.id, decision: 'accepted' }], [evSigRec], {
      homeDir: sb.home,
      configDir: sb.configDir,
      env: { ...sb.env, CLAUDE_CONFIG_DIR: sigClaudeDir },
      confirmExternalWrites: true,
      signal: sigController.signal,
      createBackupSnapshotFn: (bOpts) => {
        seenBackupSignal = bOpts.signal || null;
        return { ok: false, code: 'EABORTED', error: 'cancelled' };
      },
    });
    assert.equal(seenBackupSignal, sigController.signal, 'backup call must receive AbortSignal');

    // 28. getAdvisorStatus summary counts reflect requested scope (`harnesses` vs `hm` vs `all`).
    const harnessOnlyEmpty = getAdvisorStatus(DEFAULT_CONFIG, sb.env, {
      scope: 'harnesses',
      homeDir: sb.home,
      detectedHarnesses: [],
    });
    assert.equal(harnessOnlyEmpty.pendingCount, 0);
    assert.equal(harnessOnlyEmpty.applicableCount, 0);
    assert.equal(harnessOnlyEmpty.newSinceLastReviewCount, 0);
    const harnessOnlyWithClaude = getAdvisorStatus(DEFAULT_CONFIG, sb.env, {
      scope: 'harnesses',
      homeDir: sb.home,
      detectedHarnesses: ['claude'],
    });
    assert.equal(harnessOnlyWithClaude.pendingCount, harnessOnlyWithClaude.harnessPendingCount);
    assert.ok(harnessOnlyWithClaude.pendingCount > 0);
    const allScopeStatus = getAdvisorStatus(DEFAULT_CONFIG, sb.env, {
      scope: 'all',
      homeDir: sb.home,
      detectedHarnesses: ['claude'],
    });
    assert.equal(allScopeStatus.totalCatalog, allScopeStatus.hmCatalogCount + allScopeStatus.harnessCatalogCount);

    // 29. Codex approval_policy absent stays advise-only (may default to "untrusted"); explicit on-failure auto-tightens.
    sb.writeFile('.codex/config.toml', 'model = "gpt-5"\n');
    const evUnsetApproval = evaluateHarnessRecommendation(codexApprovalRec, { homeDir: sb.home, env: sb.env });
    assert.ok(evUnsetApproval);
    assert.equal(evUnsetApproval.applyMode, 'advise-only');
    assert.match(evUnsetApproval.fallbackReason || '', /untrusted/i);
    sb.writeFile('.codex/config.toml', 'model = "gpt-5"\napproval_policy = "on-failure"\n');
    const evOnFailApproval = evaluateHarnessRecommendation(codexApprovalRec, { homeDir: sb.home, env: sb.env });
    assert.ok(evOnFailApproval);
    assert.equal(evOnFailApproval.applyMode, 'auto-apply');

    // 30. OPENCODE_CONFIG_CONTENT inline override takes precedence over file share:"manual".
    const inlineOcPath = sb.writeFile(path.join(sb.xdgConfig, 'opencode-inline', 'opencode.json'), '{"share":"manual"}\n');
    const evInlineAuto = evaluateHarnessRecommendation(ocRec, {
      homeDir: sb.home,
      env: { ...sb.env, OPENCODE_CONFIG: inlineOcPath, OPENCODE_CONFIG_CONTENT: '{"share":"auto"}' },
    });
    assert.ok(evInlineAuto);
    assert.equal(evInlineAuto.applyMode, 'advise-only');
    assert.match(evInlineAuto.fallbackReason || '', /OPENCODE_CONFIG_CONTENT/);
    const evInlineSafe = evaluateHarnessRecommendation(ocRec, {
      homeDir: sb.home,
      env: { ...sb.env, OPENCODE_CONFIG: inlineOcPath, OPENCODE_CONFIG_CONTENT: '{"share":"disabled"}' },
    });
    assert.equal(evInlineSafe, null);

    // 31. Windows ACL-preserving write copies DACL onto empty staged file before writing and fails closed on ACL error.
    const winAclClaudeDir = path.join(sb.home, '.claude-win-acl');
    const winAclPath = sb.writeFile(path.join(winAclClaudeDir, 'settings.json'), '{"theme":"dark"}\n');
    const winAclRec = HARNESS_ADVISOR_CATALOG.find((r) => r.id === 'claude-cleanup-period');
    const evWinAcl = evaluateHarnessRecommendation(winAclRec, {
      homeDir: sb.home,
      platform: 'win32',
      env: { ...sb.env, CLAUDE_CONFIG_DIR: winAclClaudeDir },
    });
    assert.ok(evWinAcl && evWinAcl.applyMode === 'auto-apply');
    let daclBytesAtCopy = -1;
    const winAclOk = await applyHarnessRecommendations([{ id: winAclRec.id, decision: 'accepted' }], [evWinAcl], {
      homeDir: sb.home,
      configDir: sb.configDir,
      platform: 'win32',
      env: { ...sb.env, CLAUDE_CONFIG_DIR: winAclClaudeDir },
      confirmExternalWrites: true,
      createBackupSnapshotFn: () => ({ ok: true, snapshot: { id: 'snap-win-acl', entries: [{ path: winAclPath }] } }),
      copyWindowsDaclFn: (_src, dst, content) => {
        const fd = fs.openSync(dst, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY, 0o600);
        try {
          daclBytesAtCopy = fs.fstatSync(fd).size;
          fs.writeSync(fd, Buffer.from(content, 'utf8'));
        } finally {
          fs.closeSync(fd);
        }
      },
    });
    assert.equal(winAclOk.ok, true, winAclOk.error);
    assert.equal(daclBytesAtCopy, 0, 'staging file must be 0 bytes when Windows DACL is copied');
    assert.equal(JSON.parse(fs.readFileSync(winAclPath, 'utf8')).cleanupPeriodDays, 30);

    fs.writeFileSync(winAclPath, '{"theme":"dark"}\n', 'utf8');
    const evWinAclFail = evaluateHarnessRecommendation(winAclRec, {
      homeDir: sb.home,
      platform: 'win32',
      env: { ...sb.env, CLAUDE_CONFIG_DIR: winAclClaudeDir },
    });
    const winAclBlocked = await applyHarnessRecommendations([{ id: winAclRec.id, decision: 'accepted' }], [evWinAclFail], {
      homeDir: sb.home,
      configDir: sb.configDir,
      platform: 'win32',
      env: { ...sb.env, CLAUDE_CONFIG_DIR: winAclClaudeDir },
      confirmExternalWrites: true,
      createBackupSnapshotFn: () => ({ ok: true, snapshot: { id: 'snap-win-acl-2', entries: [{ path: winAclPath }] } }),
      copyWindowsDaclFn: () => {
        throw new Error('simulated ACL copy failure');
      },
    });
    assert.equal(winAclBlocked.ok, false);
    assert.equal(fs.readFileSync(winAclPath, 'utf8'), '{"theme":"dark"}\n');

    // 32. MSBuild Platform=x64 in env never overrides host platform resolution.
    const { resolveAdvisorPlatform } = await import('../../src/advisor-harness-catalog.js');
    assert.equal(resolveAdvisorPlatform({ platform: 'x64', Platform: 'x64' }), process.platform);
    assert.equal(resolveAdvisorPlatform({ platform: 'win32' }), 'win32');

    // 33. Compact JSON stays within MAX_HARNESS_CONFIG_BYTES instead of ballooning past the read limit.
    const bigCompact = JSON.stringify({ items: Array.from({ length: 15000 }, (_, i) => ({ k: i })) });
    assert.ok(Buffer.byteLength(bigCompact, 'utf8') < 512 * 1024);
    const compactPatched = patchJsonConfig(bigCompact, ['cleanupPeriodDays'], 30);
    assert.equal(compactPatched.ok, true);
    assert.ok(Buffer.byteLength(compactPatched.afterContent, 'utf8') <= 512 * 1024);
    const overMaxCompact = JSON.stringify({ data: 'x'.repeat(512 * 1024 - 10) });
    assert.equal(patchJsonConfig(overMaxCompact, ['cleanupPeriodDays'], 30).ok, false);

    // 34. Symlinked parent directory is detected without following into target during candidate probing.
    if (process.platform !== 'win32') {
      const symTarget = path.join(sb.root, 'nonexistent-remote-target');
      const symOcDir = path.join(sb.home, '.config', 'opencode-sym-dir');
      fs.mkdirSync(path.dirname(symOcDir), { recursive: true });
      fs.symlinkSync(symTarget, symOcDir);
      const fallbackOc2 = sb.writeFile(path.join(sb.xdgConfig, 'opencode-fallback2', 'opencode.json'), '{"share":"auto"}\n');
      const evSymParent = evaluateHarnessRecommendation(ocRec, {
        homeDir: sb.home,
        env: { ...sb.env, OPENCODE_CONFIG_DIR: symOcDir, OPENCODE_CONFIG: fallbackOc2 },
      });
      assert.ok(evSymParent);
      assert.equal(evSymParent.applyMode, 'advise-only');
      assert.notEqual(evSymParent.configPath, fallbackOc2);
    }

    // 35. Relative XDG_CONFIG_HOME is ignored per XDG spec (falls back to ~/.config); absolute XDG_CONFIG_HOME works cross-platform including Windows.
    const { resolveAdvisorXdgConfigHome } = await import('../../src/advisor-harness-catalog.js');
    assert.equal(
      resolveAdvisorXdgConfigHome(sb.home, { XDG_CONFIG_HOME: 'relative-cfg' }, 'linux'),
      path.join(sb.home, '.config')
    );
    assert.equal(
      resolveAdvisorXdgConfigHome(sb.home, { XDG_CONFIG_HOME: sb.xdgConfig }, 'win32'),
      path.resolve(sb.xdgConfig)
    );
    const evWinXdgOc = evaluateHarnessRecommendation(ocRec, {
      homeDir: sb.home,
      platform: 'win32',
      env: sb.env,
    });
    assert.ok(evWinXdgOc);
    assert.equal(evWinXdgOc.configPath, path.join(sb.xdgConfig, 'opencode', 'opencode.json'));
    assert.equal(evWinXdgOc.applyMode, 'auto-apply');

    // 36. Unreadable symlinked OPENCODE_CONFIG override never trusts lower-precedence global share:"disabled".
    if (process.platform !== 'win32') {
      const xdgSafeGlobal = path.join(sb.root, 'xdg-safe-global');
      fs.mkdirSync(path.join(xdgSafeGlobal, 'opencode'), { recursive: true });
      fs.writeFileSync(path.join(xdgSafeGlobal, 'opencode', 'opencode.json'), '{"share":"disabled"}\n', 'utf8');
      const autoTarget = sb.writeFile(path.join(sb.root, 'auto-target.json'), '{"share":"auto"}\n');
      const symOverride = path.join(sb.home, '.config', 'opencode-sym-override.json');
      fs.mkdirSync(path.dirname(symOverride), { recursive: true });
      fs.symlinkSync(autoTarget, symOverride);
      const evSymOverride = evaluateHarnessRecommendation(ocRec, {
        homeDir: sb.home,
        env: { ...sb.env, XDG_CONFIG_HOME: xdgSafeGlobal, OPENCODE_CONFIG: symOverride },
      });
      assert.ok(evSymOverride, 'symlinked OPENCODE_CONFIG must not fall back to lower layer and suppress warning');
      assert.equal(evSymOverride.applyMode, 'advise-only');
    }

    // 37. Valid RFC 3339 leap-second timestamps pass TOML validation while non-leap :60 fails.
    assert.equal(
      patchTomlScalarConfig('ts = 2016-12-31T23:59:60Z\n', { section: null, key: 'sandbox_mode' }, 'workspace-write').ok,
      true
    );
    assert.equal(
      patchTomlScalarConfig('ts = 2016-12-31T18:59:60-05:00\n', { section: null, key: 'sandbox_mode' }, 'workspace-write').ok,
      true
    );
    assert.equal(
      patchTomlScalarConfig('ts = 2024-05-01T12:30:60Z\n', { section: null, key: 'sandbox_mode' }, 'workspace-write').ok,
      false
    );

    // 38. Numeric credentials inside sensitive JSON containers (env.CUSTOM_PIN) are excluded from diff and masked even with context lines.
    const secretPin = 84729163;
    const pinBefore = `{"env":{"CUSTOM_PIN":${secretPin},"SAFE_REF":"\${PIN_VAR}"},"respectGitignore":false}`;
    sb.writeFile('.claude/settings.json', pinBefore);
    const evNumPin = evaluateHarnessRecommendation(
      HARNESS_ADVISOR_CATALOG.find((r) => r.id === 'claude-respect-gitignore'),
      { homeDir: sb.home, env: sb.env }
    );
    assert.ok(evNumPin && evNumPin.diffPreview);
    assert.equal(evNumPin.diffPreview.text.includes(String(secretPin)), false, 'numeric credential under env must be masked');
    assert.equal(evNumPin.diffPreview.text.includes('CUSTOM_PIN'), false, 'unrelated env block must not appear in diff');
    const ctxPinDiff = buildRedactedConfigDiffPreview(
      pinBefore,
      JSON.stringify({ env: { CUSTOM_PIN: secretPin, SAFE_REF: '${PIN_VAR}' }, respectGitignore: true }, null, 2) + '\n',
      { format: 'json', contextLines: 4 }
    );
    assert.equal(ctxPinDiff.text.includes(String(secretPin)), false, 'numeric credential must be masked even with contextLines');
    assert.ok(ctxPinDiff.text.includes('${PIN_VAR}'));

    // 39. Ambiguous duplicate Hermes approvals.mode keys (flow or block) return null so warning is preserved.
    const { detectHermesApprovalsMode } = await import('../../src/advisor-patchers.js');
    assert.equal(detectHermesApprovalsMode('approvals: {mode: manual, mode: off}\n'), null);
    assert.equal(detectHermesApprovalsMode('approvals:\n  mode: manual\n  mode: off\n'), null);
    assert.equal(detectHermesApprovalsMode('approvals:\n  mode: manual\n'), 'manual');

    // 40. External OPENCODE_CONFIG outside standard roots checks ancestor symlinks before reading.
    if (process.platform !== 'win32') {
      const extRealDir = path.join(sb.root, 'ext-real-oc');
      fs.mkdirSync(extRealDir, { recursive: true });
      fs.writeFileSync(path.join(extRealDir, 'opencode.json'), '{"share":"manual"}\n', 'utf8');
      const extSymDir = path.join(sb.root, 'ext-sym-oc');
      fs.symlinkSync(extRealDir, extSymDir);
      const evExtSym = evaluateHarnessRecommendation(ocRec, {
        homeDir: sb.home,
        env: { ...sb.env, OPENCODE_CONFIG: path.join(extSymDir, 'opencode.json') },
      });
      assert.ok(evExtSym, 'external symlinked ancestor must not be read or suppress warning');
      assert.equal(evExtSym.applyMode, 'advise-only');
    }

    // 41. Antigravity recommendation settingLabel matches detector and snippet (`security.autoApprove`).
    const agyRec = HARNESS_ADVISOR_CATALOG.find((r) => r.id === 'agy-sandbox-review');
    assert.equal(agyRec?.settingLabel, 'security.autoApprove');

    // 42. Compact Gemini JSON diff preview never includes unrelated MCP command arguments (e.g. sshpass -p secret).
    const sshpassPw = 'ultra-secret-sshpass-441199';
    sb.writeFile(
      '.gemini/settings.json',
      JSON.stringify({
        mcpServers: { tunnel: { command: 'sshpass', args: ['-p', sshpassPw, 'ssh', 'host'] } },
        context: { fileFiltering: { respectGitIgnore: false } },
      })
    );
    const evGeminiCompact = evaluateHarnessRecommendation(
      HARNESS_ADVISOR_CATALOG.find((r) => r.id === 'gemini-respect-gitignore'),
      { homeDir: sb.home, env: sb.env }
    );
    assert.ok(evGeminiCompact && evGeminiCompact.applyMode === 'auto-apply' && evGeminiCompact.diffPreview);
    assert.equal(evGeminiCompact.diffPreview.text.includes(sshpassPw), false, 'unrelated MCP args must not appear in JSON diff preview');
    assert.equal(evGeminiCompact.diffPreview.text.includes('sshpass'), false, 'unrelated command must not appear in JSON diff preview');
    assert.match(evGeminiCompact.diffPreview.text, /respectGitIgnore/);

    // 43. External CODEX_HOME sitting below a symlinked parent is refused before reading.
    if (process.platform !== 'win32') {
      const realCodexBase = path.join(sb.root, 'real-codex-base');
      const realCodexSub = path.join(realCodexBase, 'codex-home');
      fs.mkdirSync(realCodexSub, { recursive: true });
      fs.writeFileSync(path.join(realCodexSub, 'config.toml'), 'sandbox_mode = "danger-full-access"\n', 'utf8');
      const symCodexBase = path.join(sb.root, 'sym-codex-base');
      fs.symlinkSync(realCodexBase, symCodexBase);
      const evSymCodexHome = evaluateHarnessRecommendation(codexSandboxRec, {
        homeDir: sb.home,
        env: { ...sb.env, CODEX_HOME: path.join(symCodexBase, 'codex-home') },
      });
      assert.ok(evSymCodexHome);
      assert.equal(evSymCodexHome.applyMode, 'advise-only');
      assert.match(evSymCodexHome.fallbackReason || '', /symlink/i);
    }

    // 44. Invalid UTF-8 bytes in a TOML config are rejected cleanly as advise-only instead of hashing U+FFFD mismatch.
    const latin1CodexDir = path.join(sb.home, '.codex-latin1');
    fs.mkdirSync(latin1CodexDir, { recursive: true });
    fs.writeFileSync(
      path.join(latin1CodexDir, 'config.toml'),
      Buffer.concat([Buffer.from('# caf'), Buffer.from([0xe9]), Buffer.from('\nsandbox_mode = "danger-full-access"\n')])
    );
    const evLatin1 = evaluateHarnessRecommendation(codexSandboxRec, {
      homeDir: sb.home,
      env: { ...sb.env, CODEX_HOME: latin1CodexDir },
    });
    assert.ok(evLatin1);
    assert.equal(evLatin1.applyMode, 'advise-only');
    assert.match(evLatin1.fallbackReason || '', /UTF-8/i);

    // 45. YAML mapping separator required (`{mode:manual}` is not `mode: manual`), deep nested OPENCODE_CONFIG_CONTENT does not overflow, and UTF-8 BOM survives read-to-patch.
    assert.equal(detectHermesApprovalsMode('approvals: {mode:manual}\n'), null);
    assert.equal(detectHermesApprovalsMode('approvals:\n  mode:manual\n'), null);
    let deepJson = '{"a":1}';
    for (let d = 0; d < 200; d++) deepJson = `{"n":${deepJson}}`;
    const evDeepInline = evaluateHarnessRecommendation(ocRec, {
      homeDir: sb.home,
      env: { ...sb.env, OPENCODE_CONFIG_CONTENT: `{"share":${deepJson}}` },
    });
    assert.ok(evDeepInline && evDeepInline.applyMode === 'advise-only');
    const bomCodexDir = path.join(sb.home, '.codex-bom-e2e');
    const bomCodexPath = sb.writeFile(path.join(bomCodexDir, 'config.toml'), '\uFEFFsandbox_mode = "danger-full-access"\n');
    const evBomE2e = evaluateHarnessRecommendation(codexSandboxRec, {
      homeDir: sb.home,
      env: { ...sb.env, CODEX_HOME: bomCodexDir },
    });
    assert.ok(evBomE2e && evBomE2e.applyMode === 'auto-apply');
    const resBomE2e = await applyHarnessRecommendations([{ id: codexSandboxRec.id, decision: 'accepted' }], [evBomE2e], {
      homeDir: sb.home,
      configDir: sb.configDir,
      env: { ...sb.env, CODEX_HOME: bomCodexDir },
      confirmExternalWrites: true,
    });
    assert.equal(resBomE2e.ok, true, resBomE2e.error);
    assert.equal(fs.readFileSync(bomCodexPath, 'utf8').startsWith('\uFEFFsandbox_mode = "workspace-write"\n'), true);
  } finally {
    sb.cleanup();
  }
});

test('#895 PR #1033 Copilot review regressions: preview-hash enforcement, surgical JSON spans, redaction, BOM JSON, YAML duplicates, TOML multiline comments, CLI previews, and TUI notice lifecycle', async () => {
  const sb = createSandbox('hm-895-pr1033-');
  try {
    const claudeCleanupRec = HARNESS_ADVISOR_CATALOG.find((r) => r.id === 'claude-cleanup-period');
    const claudeGitignoreRec = HARNESS_ADVISOR_CATALOG.find((r) => r.id === 'claude-respect-gitignore');
    const { buildRedactedConfigDiffPreview, detectHermesApprovalsMode, patchJsonConfig } = await import('../../src/advisor-patchers.js');

    // 1. Unrelated edit between preview and backup fails closed against ev.beforeSha256,
    //    while sequential approved edits to the same file advance the expected hash cleanly.
    const claudePath = sb.writeFile('.claude/settings.json', '{\n  "theme": "dark"\n}\n');
    const evCleanup = evaluateHarnessRecommendation(claudeCleanupRec, { homeDir: sb.home, env: sb.env });
    const evGitignore = evaluateHarnessRecommendation(claudeGitignoreRec, { homeDir: sb.home, env: sb.env });
    assert.ok(evCleanup && evGitignore && evCleanup.beforeSha256 && evCleanup.beforeSha256 === evGitignore.beforeSha256);

    // Unrelated edit between preview and apply/backup -> rejected!
    fs.writeFileSync(claudePath, '{\n  "theme": "light"\n}\n', 'utf8');
    const resUnrelatedEdit = await applyHarnessRecommendations([{ id: claudeCleanupRec.id, decision: 'accepted' }], [evCleanup], {
      homeDir: sb.home,
      configDir: sb.configDir,
      env: sb.env,
      confirmExternalWrites: true,
    });
    assert.equal(resUnrelatedEdit.ok, false);
    assert.equal(resUnrelatedEdit.wrote, false);
    assert.match(resUnrelatedEdit.error || '', /changed externally since preview/i);
    assert.equal(fs.readFileSync(claudePath, 'utf8'), '{\n  "theme": "light"\n}\n');

    // Restore original preview content -> two approved edits to the same file both succeed by advancing expected hash.
    fs.writeFileSync(claudePath, '{\n  "theme": "dark"\n}\n', 'utf8');
    const resTwoEdits = await applyHarnessRecommendations(
      [
        { id: claudeCleanupRec.id, decision: 'accepted' },
        { id: claudeGitignoreRec.id, decision: 'accepted' },
      ],
      [evCleanup, evGitignore],
      { homeDir: sb.home, configDir: sb.configDir, env: sb.env, confirmExternalWrites: true }
    );
    assert.equal(resTwoEdits.ok, true, resTwoEdits.error);
    assert.equal(resTwoEdits.changes.length, 2);
    const parsedAfterTwo = JSON.parse(fs.readFileSync(claudePath, 'utf8'));
    assert.equal(parsedAfterTwo.cleanupPeriodDays, 30);
    assert.equal(parsedAfterTwo.respectGitignore, true);

    // 2. Trailing comma on preceding credential-bearing command (awsAuthRefresh with sshpass -p) never leaks in diff preview.
    const awsPw = 'secret-aws-sshpass-pw-991122';
    sb.writeFile(
      '.claude/settings.json',
      `{\n  "awsAuthRefresh": "sshpass -p ${awsPw} aws sso login"\n}\n`
    );
    const evAwsCmd = evaluateHarnessRecommendation(claudeCleanupRec, { homeDir: sb.home, env: sb.env });
    assert.ok(evAwsCmd && evAwsCmd.applyMode === 'auto-apply' && evAwsCmd.diffPreview);
    assert.equal(evAwsCmd.diffPreview.text.includes(awsPw), false, 'awsAuthRefresh password must never leak on trailing-comma diff line');
    assert.equal(evAwsCmd.diffPreview.text.includes('sshpass'), false, 'awsAuthRefresh command must be masked on trailing-comma diff line');
    assert.match(evAwsCmd.diffPreview.text, /cleanupPeriodDays/);

    // 3. TOML inline table numeric credentials (env = { CUSTOM_PIN = 84729163 }) are masked even with contextLines > 0, preserving separators.
    const tomlNumPin = '84729163';
    const tomlNumDiff = buildRedactedConfigDiffPreview(
      `mcp_servers.foo = { env = { CUSTOM_PIN = ${tomlNumPin}, PINS = [1234, 5678], OK = true } }\n`,
      `sandbox_mode = "workspace-write"\nmcp_servers.foo = { env = { CUSTOM_PIN = ${tomlNumPin}, PINS = [1234, 5678], OK = true } }\n`,
      { format: 'toml', contextLines: 2 }
    );
    assert.equal(tomlNumDiff.text.includes(tomlNumPin), false, 'bare numeric PIN in TOML inline table must be redacted');
    assert.equal(tomlNumDiff.text.includes('1234'), false, 'bare numeric PIN inside TOML inline array must be redacted');
    assert.equal(tomlNumDiff.text.includes('OK = true'), true, 'booleans and separators stay intact');
    assert.match(tomlNumDiff.text, /PINS = \["\[REDACTED\]", "\[REDACTED\]"\]/);

    // 4. Mismatched scalar types (string/number/null where boolean/number is expected) fail closed to advise-only.
    sb.writeFile('.claude/settings.json', '{\n  "respectGitignore": "custom",\n  "cleanupPeriodDays": "30"\n}\n');
    const evStrBool = evaluateHarnessRecommendation(claudeGitignoreRec, { homeDir: sb.home, env: sb.env });
    const evStrNum = evaluateHarnessRecommendation(claudeCleanupRec, { homeDir: sb.home, env: sb.env });
    assert.equal(evStrBool?.applyMode, 'advise-only');
    assert.match(evStrBool?.fallbackReason || '', /unexpected type/i);
    assert.equal(evStrNum?.applyMode, 'advise-only');
    assert.match(evStrNum?.fallbackReason || '', /unexpected type/i);

    // 5. ignoredHarnesses excludes ignored IDs before evaluating providers (neither probed nor offered).
    sb.writeFile('.claude/settings.json', '{\n  "theme": "dark"\n}\n');
    const ignoredCfg = { ...DEFAULT_CONFIG, ignoredHarnesses: ['claude'] };
    const recsWhenIgnored = getPendingHarnessRecommendations(ignoredCfg, ['claude'], sb.env, { homeDir: sb.home });
    assert.deepEqual(recsWhenIgnored, []);
    const statusWhenIgnored = getAdvisorStatus(ignoredCfg, sb.env, {
      detectedHarnesses: ['claude'],
      homeDir: sb.home,
      scope: 'harnesses',
    });
    assert.deepEqual(statusWhenIgnored.detectedHarnesses, []);
    assert.deepEqual(statusWhenIgnored.harnessPending, []);

    // 6. UTF-8 BOM-prefixed JSON configs parse cleanly, auto-apply preserving BOM at byte 0, and count BOM in byte limit.
    const bomJson = '\uFEFF{\n  "theme": "dark"\n}\n';
    sb.writeFile('.claude/settings.json', bomJson);
    const evBomJson = evaluateHarnessRecommendation(claudeCleanupRec, { homeDir: sb.home, env: sb.env });
    assert.equal(evBomJson?.applyMode, 'auto-apply');
    const resBomJson = await applyHarnessRecommendations([{ id: claudeCleanupRec.id, decision: 'accepted' }], [evBomJson], {
      homeDir: sb.home,
      configDir: sb.configDir,
      env: sb.env,
      confirmExternalWrites: true,
    });
    assert.equal(resBomJson.ok, true, resBomJson.error);
    const bomAfter = fs.readFileSync(claudePath, 'utf8');
    assert.equal(bomAfter.startsWith('\uFEFF'), true, 'BOM must be preserved at byte 0');
    assert.equal(JSON.parse(bomAfter.slice(1)).cleanupPeriodDays, 30);
    // BOM bytes (3 bytes) included in MAX_HARNESS_CONFIG_BYTES check:
    const nearLimitRaw = `\uFEFF{"a":"${'x'.repeat(512 * 1024 - 30)}"}`;
    assert.equal(patchJsonConfig(nearLimitRaw, ['cleanupPeriodDays'], 30).ok, false);

    // 7. Duplicate top-level Hermes `approvals` definitions (bare or quoted) return null even when only one sets `mode`.
    assert.equal(detectHermesApprovalsMode('approvals: {mode: manual}\napprovals: {}\n'), null);
    assert.equal(detectHermesApprovalsMode('"approvals": {mode: manual}\n\'approvals\': {}\n'), null);
    assert.equal(detectHermesApprovalsMode('approvals:\n  mode: manual\n"approvals":\n  other: true\n'), null);
    assert.equal(detectHermesApprovalsMode('"approvals":\n  "mode": manual\n'), 'manual');
    assert.equal(detectHermesApprovalsMode('\uFEFFapprovals:\n  mode: manual\n'), 'manual');

    // 8. Surgical JSON patching preserves compact objects, inline arrays, escapes, and numeric spellings on disk,
    //    and diff preview reflects actual layout/line numbers without fake canonicalization.
    const surgicalBefore = '{\n  "arr": [1, 2, 3],\n  "compact": {"a":1,"b":2},\n  "esc": "\\u0041",\n  "num": 1.0,\n  "respectGitignore": false\n}\n';
    const surgicalPatch = patchJsonConfig(surgicalBefore, ['respectGitignore'], true);
    assert.equal(surgicalPatch.ok, true);
    assert.ok(surgicalPatch.afterContent.includes('"arr": [1, 2, 3]'), 'inline array preserved verbatim');
    assert.ok(surgicalPatch.afterContent.includes('"compact": {"a":1,"b":2}'), 'compact sibling object preserved verbatim');
    assert.ok(surgicalPatch.afterContent.includes('"esc": "\\u0041"'), 'escape spelling preserved verbatim');
    assert.ok(surgicalPatch.afterContent.includes('"num": 1.0'), 'numeric spelling preserved verbatim');
    const surgicalDiff = buildRedactedConfigDiffPreview(surgicalBefore, surgicalPatch.afterContent, { format: 'json' });
    assert.match(surgicalDiff.text, /@@ -6,1 \+6,1 @@/, 'diff hunk reflects actual line 6 on disk');

    // 9. Trailing comment on multiline TOML string closing line does not bypass later duplicate inline-table key checks.
    const multilineCommentDupToml = [
      'sandbox_mode = "danger-full-access"',
      'items = [',
      '  """',
      '  hello',
      '  """, # trailing comment on closing line',
      '  { a = 1, a = 2 }',
      ']',
      '',
    ].join('\n');
    const dupAfterComment = patchTomlScalarConfig(multilineCommentDupToml, { section: null, key: 'sandbox_mode' }, 'workspace-write');
    assert.equal(dupAfterComment.ok, false, 'duplicate inline-table key after multiline-string comment must fail closed');
    assert.match(dupAfterComment.reason || '', /inline table.*duplicate/i);

    // 10. Text-mode `hm setup --apply-recommended --yes` displays evaluated redacted diff previews before writing.
    const cliSecret = 'sk-ant-api03-SECRETTOKEN1234567890abcdef';
    sb.writeFile('.claude/settings.json', `{\n  "env": {\n    "ANTHROPIC_API_KEY": "${cliSecret}"\n  }\n}\n`);
    const origLog = console.log;
    let textOut = '';
    console.log = (...args) => {
      textOut += args.join(' ') + '\n';
    };
    try {
      await cmdSetup(
        /** @type {any} */ ({ flags: new Set(['--apply-recommended', '--yes']), jsonMode: false, cliScope: 'harnesses', appVersion: '2.16.0', c }),
        { configDir: sb.configDir, homeDir: sb.home, env: sb.env, detectedHarnesses: ['claude'] }
      );
    } finally {
      console.log = origLog;
    }
    assert.match(textOut, /Diff preview \(secret-redacted\)/, 'text-mode --apply-recommended --yes must print diff preview');
    assert.match(textOut, /cleanupPeriodDays/, 'diff preview must show target setting');
    assert.equal(textOut.includes(cliSecret), false, 'diff preview must redact secrets');

    // 11, 12, 13. TUI notice lifecycle:
    // - Updating an existing advisor-upgrade notice refreshes detectedHarnesses before dismissal.
    // - InventoryController defers attachment when cold cache has no harnesses yet, and populates harnesses after hydration.
    // - RefreshController enables notices in a first-launch (`configExisted: false`) session once advisor persists a baseline.
    // - dismissAdvisorNoticeAction persists advisorNoticeDismissedHarnesses without mutating advisorSeenHarnesses.
    const noticeState = createInitialTuiState({
      config: { ...DEFAULT_CONFIG, lastSeenVersion: '2.15.0', advisorLastReviewedVersion: null, advisorSeenHarnesses: [] },
      appVersion: '2.16.0',
    });
    sb.writeFile('.claude/settings.json', '{\n  "theme": "dark"\n}\n');
    const initialNotice = maybeAttachAdvisorUpgradeNotice(noticeState, noticeState.config, '2.16.0', sb.env, true, null, null, [], sb.home);
    assert.ok(initialNotice);
    assert.deepEqual(noticeState.notice?.detectedHarnesses, []);
    const refreshedNotice = maybeAttachAdvisorUpgradeNotice(
      noticeState,
      noticeState.config,
      '2.16.0',
      sb.env,
      true,
      null,
      null,
      ['claude'],
      sb.home
    );
    assert.ok(refreshedNotice);
    assert.deepEqual(noticeState.notice?.detectedHarnesses, ['claude'], 'existing advisor-upgrade notice must update with scanned harnesses');
    // When live scan finds no eligible notice (e.g. dismissed/uninstalled), stale advisor-upgrade notice is cleared.
    const clearedNotice = maybeAttachAdvisorUpgradeNotice(
      noticeState,
      { ...noticeState.config, advisorNoticeDismissedVersion: '2.16.0', advisorSeenHarnesses: ['claude'] },
      '2.16.0',
      sb.env,
      true,
      null,
      null,
      ['claude'],
      sb.home
    );
    assert.equal(clearedNotice, null);
    assert.equal(noticeState.notice, null, 'stale cached advisor-upgrade notice must clear when live scan finds no match');

    const { InventoryController } = await import('../../src/tui/inventory-controller.js');
    const { RefreshController } = await import('../../src/tui/refresh-controller.js');
    const coldState = createInitialTuiState({
      config: { ...DEFAULT_CONFIG, lastSeenVersion: '2.15.0', advisorLastReviewedVersion: null, advisorSeenHarnesses: [] },
      appVersion: '2.16.0',
    });
    const coldInv = new InventoryController(/** @type {any} */ ({
      opts: { skipInitialRefresh: false, inventoryCache: true },
      settings: { rebuildDiscoverCatalog() {} },
      themeSelection: { warning: null },
      notices: { setNotice() {} },
      state: coldState,
      freshLaunch: false,
      loadInventoryCacheSvc: () => null,
      cfg: coldState.config,
      configExisted: true,
      initialWelcomeModal: null,
      appVersion: '2.16.0',
      stdin: { isTTY: true },
      stdout: { isTTY: true },
      isCi: false,
      env: sb.env,
      screen: { render() {} },
    }));
    coldInv.hydrateInitialState();
    assert.equal(coldState.notice, null, 'cold startup defers advisor notice until inventory is hydrated');

    // First-launch session (`configExisted: false`) that later saved a review baseline for claude, then user installs codex and refreshes.
    const codexFirstLaunchPath = sb.writeFile('.codex/config.toml', 'sandbox_mode = "danger-full-access"\n');
    assert.ok(fs.existsSync(codexFirstLaunchPath));
    const firstLaunchCfg = {
      ...DEFAULT_CONFIG,
      advisorLastReviewedVersion: '2.16.0',
      advisorNoticeDismissedVersion: '2.16.0',
      advisorSeenHarnesses: ['claude'],
      advisorNoticeDismissedHarnesses: [],
    };
    const firstLaunchState = createInitialTuiState({ config: firstLaunchCfg, appVersion: '2.16.0' });
    const refreshCtrl = new RefreshController(/** @type {any} */ ({
      lifecycle: { exited: false },
      state: firstLaunchState,
      inventory: {
        inventoryGeneration: 1,
        inventoryLive: { harnesses: null, utilities: null },
        refreshInventoryStale() {},
        recomputeDoctorDiagnostics() {},
        syncSettingsHarnessesSafe() {},
      },
      settings: { rebuildDiscoverCatalog() {} },
      screen: { render() {} },
      configExisted: false,
      stdin: { isTTY: true },
      stdout: { isTTY: true },
      isCi: false,
      appVersion: '2.16.0',
      env: { ...sb.env, CODEX_HOME: path.join(sb.home, '.codex') },
      services: {
        scanHostHarnesses: async () => ({
          harnesses: [
            { id: 'claude', name: 'Claude Code', installed: true },
            { id: 'codex', name: 'OpenAI Codex CLI', installed: true },
          ],
          artifacts: [],
        }),
        loadConfig: () => firstLaunchCfg,
        listWslDistros: async () => ({ available: false, distros: [] }),
        scanInstalledUtilitiesAsync: async () => [],
      },
    }));
    await refreshCtrl.streamHostInventory({
      isRefreshCurrent: () => true,
      bypassCaches: false,
      inventoryGen: 1,
      signal: new AbortController().signal,
    });
    assert.equal(firstLaunchState.notice?.kind, 'advisor-upgrade', 'persisted review baseline must enable incremental notice in first-launch session');
    assert.deepEqual(firstLaunchState.notice?.newlyDetectedHarnesses, ['codex']);

    // Dismissing via TUI action persists advisorNoticeDismissedHarnesses without mutating advisorSeenHarnesses.
    const { createAdvisorActions } = await import('../../src/tui/actions/advisor.js');
    const actionCfgDir = path.join(sb.root, 'cfg-tui-dismiss-action');
    fs.mkdirSync(actionCfgDir, { recursive: true });
    saveConfigSafe(firstLaunchCfg, { configDir: actionCfgDir });
    const advisorActions = createAdvisorActions({
      state: firstLaunchState,
      runtime: { exited: false },
      services: {
        loadConfig: () => loadConfigReadOnly({ configDir: actionCfgDir }),
        loadConfigReadOnly: () => loadConfigReadOnly({ configDir: actionCfgDir }),
        saveConfigSafe: (patch, saveOpts) => saveConfigSafe(patch, { ...saveOpts, configDir: actionCfgDir }),
        resolveIconMode: () => ({ mode: 'ascii' }),
      },
      core: {
        stdout: process.stdout,
        env: sb.env,
        applyConfigState(nextCfg) {
          firstLaunchState.config = nextCfg;
        },
        setNotice() {},
        render() {},
      },
      actions: {},
    });
    advisorActions.dismissAdvisorNoticeAction();
    const cfgAfterTuiDismiss = loadConfigReadOnly({ configDir: actionCfgDir });
    assert.deepEqual(cfgAfterTuiDismiss.advisorSeenHarnesses, ['claude'], 'TUI dismissal must not mark codex as reviewed');
    assert.deepEqual(cfgAfterTuiDismiss.advisorNoticeDismissedHarnesses, ['claude', 'codex']);
  } finally {
    sb.cleanup();
  }
});
