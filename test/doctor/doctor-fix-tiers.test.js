import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { rmTemp } from '../helpers/rm-temp.js';
import { isolateDoctorStore } from '../helpers/doctor-store.js';
import { runCliInProcess, withNoAutoBackup } from '../helpers/in-process-cli.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const BIN_HM = path.join(REPO_ROOT, 'bin', 'hm.js');
const IS_WIN = process.platform === 'win32';

test.beforeEach(isolateDoctorStore);

function makeTempDir(prefix = 'hm-docfix-278-279-') {
  const raw = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  return fs.realpathSync.native(raw);
}

function createIsolatedEnv(rootDir, extra = {}) {
  const isoHome = path.join(rootDir, 'home');
  const isoLocal = path.join(isoHome, 'AppData', 'Local');
  const isoAppData = path.join(isoHome, 'AppData', 'Roaming');
  const isoConfig = path.join(isoLocal, 'harness-mgr');
  fs.mkdirSync(isoLocal, { recursive: true });
  fs.mkdirSync(isoAppData, { recursive: true });
  fs.mkdirSync(isoConfig, { recursive: true });
  return {
    isoHome,
    isoLocal,
    isoAppData,
    isoConfig,
    env: withNoAutoBackup({
      ...process.env,
      HOME: isoHome,
      USERPROFILE: isoHome,
      LOCALAPPDATA: isoLocal,
      APPDATA: isoAppData,
      XDG_CONFIG_HOME: path.join(isoHome, '.config'),
      XDG_DATA_HOME: path.join(isoHome, '.local', 'share'),
      XDG_CACHE_HOME: path.join(isoHome, '.cache'),
      HM_CONFIG_DIR: isoConfig,
      HM_NO_AUTO_BACKUP: '1',
      NO_COLOR: '1',
      ...extra,
    }),
  };
}

function runCliSubprocess(args, env, opts = {}) {
  return spawnSync(process.execPath, [BIN_HM, ...args], {
    env: withNoAutoBackup(env),
    cwd: opts.cwd || REPO_ROOT,
    encoding: 'utf8',
    timeout: 30000,
    input: opts.input ?? '',
  });
}

async function runCli(args, env, opts = {}) {
  return runCliInProcess(args, {
    cwd: opts.cwd || REPO_ROOT,
    env: withNoAutoBackup(env),
  });
}

// ── 1. Fixability tier metadata & coverage across all Doctor diagnostic kinds ──
test('#278: FIX_TIER_BY_KIND covers every KIND_RANK kind and runDoctorDiagnostics attaches fixTier', async () => {
  const {
    FIX_TIER_BY_KIND,
    getFixTierForKind,
    getItemFixTier,
    getFixTierBadge,
    KNOWN_DOCTOR_KINDS,
  } = await import('../../src/doctor-fixers.js');
  const { runDoctorDiagnostics, attachLiveProbeResults } = await import('../../src/doctor.js');

  const expectedTier1 = [
    'auth-perms',
    'hook-crlf',
    'path-hygiene',
    'stale-lock',
    'artifact',
    'path',
    'lsp-off-path',
    'cache-bloat',
    'repair',
  ];
  const expectedTier2 = [
    'mcp-windows',
    'skill-duplicate',
    'skill-override',
    'state-bloat',
    'lsp-broken',
    'toolchain',
    'duplicate',
    'hm-shadowed',
  ];
  const expectedTier3 = [
    'config-syntax',
    'config-secret',
    'mcp-broken',
    'mcp-live-error',
    'mcp-live-timeout',
    'mcp-context-cost',
    'mcp-live-skipped',
    'hook-broken',
    'hook-hygiene',
    'hook-duplicate',
    'instruction-hygiene',
    'instruction-shadowing',
    'instruction-size',
    'gitignore-leak',
    'workspace-approval',
    'arch',
    'hm-cloud-git',
    'hm-wsl-interop',
    'auth',
    'auth-conflict',
    'auth-override',
    'live-auth-expired',
    'live-auth-conflict',
    'live-auth-status',
    'shim',
  ];

  for (const k of expectedTier1) {
    assert.equal(FIX_TIER_BY_KIND[k], 'safe-auto', `expected ${k} to be safe-auto`);
    assert.equal(getFixTierForKind(k), 'safe-auto');
    assert.ok(KNOWN_DOCTOR_KINDS.has(k), `expected ${k} in KNOWN_DOCTOR_KINDS`);
  }
  for (const k of expectedTier2) {
    assert.equal(FIX_TIER_BY_KIND[k], 'confirm-with-diff', `expected ${k} to be confirm-with-diff`);
    assert.equal(getFixTierForKind(k), 'confirm-with-diff');
    assert.ok(KNOWN_DOCTOR_KINDS.has(k), `expected ${k} in KNOWN_DOCTOR_KINDS`);
  }
  for (const k of expectedTier3) {
    assert.equal(FIX_TIER_BY_KIND[k], 'manual-guided', `expected ${k} to be manual-guided`);
    assert.equal(getFixTierForKind(k), 'manual-guided');
    assert.ok(KNOWN_DOCTOR_KINDS.has(k), `expected ${k} in KNOWN_DOCTOR_KINDS`);
  }
  assert.equal(getFixTierForKind('unknown-future-kind'), 'manual-guided');
  assert.equal(getFixTierBadge('safe-auto'), '[auto]');
  assert.equal(getFixTierBadge('confirm-with-diff'), '[diff]');
  assert.equal(getFixTierBadge('manual-guided'), '[manual]');

  const tmp = makeTempDir();
  try {
    const diag = runDoctorDiagnostics({
      harnesses: [
        {
          id: 'hermes',
          name: 'Hermes',
          installed: true,
          inPath: false,
          health: 'needs-repair',
          activePath: path.join(tmp, 'hermes'),
          activeDir: tmp,
          repairAction: { label: 'hermes pm repair', cmd: 'hermes', args: ['pm', 'repair'] },
          addToPathAction: { dir: tmp },
        },
      ],
      artifacts: [{ name: 'claude.old', path: path.join(tmp, 'claude.old'), type: 'old-binary', sizeBytes: 128 }],
      homeDir: tmp,
      cwd: tmp,
      pathEnv: path.join(tmp, 'does-not-exist'),
      configFiles: [],
    });
    assert.ok(diag.items.length > 0);
    for (const item of diag.items) {
      assert.ok(
        item.fixTier === 'safe-auto' || item.fixTier === 'confirm-with-diff' || item.fixTier === 'manual-guided',
        `missing/invalid fixTier on item ${item.key} (${item.kind}): ${item.fixTier}`
      );
      assert.equal(item.fixTier, getItemFixTier(item));
    }
    const goItem = diag.items.find((it) => it.key === 'toolchain:go');
    assert.equal(goItem?.fixTier, 'manual-guided', 'optional unrequired go toolchain must be manual-guided');
    assert.equal(getItemFixTier(goItem, { platform: 'darwin', hasBrew: true }), 'manual-guided', 'optional unrequired go toolchain must stay manual-guided even with brew');
    const gitItem = diag.items.find((it) => it.key === 'toolchain:git');
    assert.equal(gitItem?.fixTier, gitItem?.installerAvailable ? 'confirm-with-diff' : 'manual-guided');
    assert.equal(getItemFixTier(gitItem, { platform: 'darwin', hasBrew: true }), 'confirm-with-diff', 'essential git toolchain must remain confirm-with-diff when installer is available');
    assert.ok(diag.summary.byTier, 'summary.byTier should exist');
    assert.equal(
      diag.summary.byTier['safe-auto'] +
        diag.summary.byTier['confirm-with-diff'] +
        diag.summary.byTier['manual-guided'],
      diag.items.length
    );

    attachLiveProbeResults(diag, {
      enabled: true,
      items: [
        {
          key: 'mcp-live-error:test',
          kind: 'mcp-live-error',
          severity: 'error',
          title: 'MCP live error',
          detail: 'Failed',
        },
      ],
      summary: { mcp: { failed: 1 }, auth: {} },
    });
    const liveItem = diag.items.find((it) => it.key === 'mcp-live-error:test');
    assert.equal(liveItem?.fixTier, 'manual-guided');
  } finally {
    rmTemp(tmp);
  }
});

// ── 2. Tier 1: auth-perms fixer (symlink-safe single-FD fchmod, dry-run, Windows skip) ──
test('#278: fixAuthPermissions applies fchmod 0600 on POSIX, refuses symlinks, and skips on Windows', async () => {
  const { planDoctorFix, applyDoctorFix } = await import('../../src/doctor-fixers.js');
  const tmp = makeTempDir();
  try {
    const authFile = path.join(tmp, 'auth.json');
    fs.writeFileSync(authFile, JSON.stringify({ token: ['tok', 'dummy', '0001'].join('-') }), 'utf8');

    // Mock POSIX fsOps to test single-FD fchmodSync cross-platform (including on Windows CI!)
    let fchmodCalledWith = null;
    const mockFsOps = {
      constants: { O_RDONLY: 0, O_NOFOLLOW: 0x20000, O_NONBLOCK: 0x800 },
      openSync: (p, flags) => {
        if (p.endsWith('link.json')) {
          const err = new Error('ELOOP');
          err.code = 'ELOOP';
          throw err;
        }
        assert.ok((flags & 0x20000) !== 0, 'must open with O_NOFOLLOW');
        return 42;
      },
      fstatSync: () => ({
        isFile: () => true,
        isSymbolicLink: () => false,
        mode: 0o100644,
        size: 32,
      }),
      fchmodSync: (fd, mode) => {
        fchmodCalledWith = { fd, mode };
      },
      closeSync: () => {},
    };

    const item = {
      key: 'auth-perms:codex:auth',
      kind: 'auth-perms',
      severity: 'warn',
      title: 'Codex auth permissions too open (644)',
      path: authFile,
      modeOctal: '644',
    };

    // Windows skips cleanly
    const winPlan = await planDoctorFix(item, { platform: 'win32' });
    assert.equal(winPlan.status, 'skipped');

    // POSIX dry-run plans without calling fchmod
    const posixPlan = await planDoctorFix(item, { platform: 'linux', fsOps: mockFsOps });
    assert.equal(posixPlan.status, 'planned');
    assert.equal(posixPlan.fixTier, 'safe-auto');
    assert.equal(fchmodCalledWith, null);

    // POSIX apply calls fchmodSync(42, 0o600)
    const applied = await applyDoctorFix(posixPlan, { platform: 'linux', fsOps: mockFsOps });
    assert.equal(applied.ok, true);
    assert.equal(applied.status, 'applied');
    assert.deepEqual(fchmodCalledWith, { fd: 42, mode: 0o600 });

    // Symlink refused via ELOOP
    const linkPlan = await planDoctorFix({ ...item, path: path.join(tmp, 'link.json') }, { platform: 'linux', fsOps: mockFsOps });
    assert.equal(linkPlan.ok, false);
    assert.match(linkPlan.error || '', /symlink/i);
  } finally {
    rmTemp(tmp);
  }
});

// ── 3. Tier 1: hook-crlf fixer (normalizes CRLF -> LF, preserves mode, takes backup, refuses symlinks) ──
test('#278: fixHookCrlf normalizes CRLF to LF, creates backup, preserves executable mode, and supports dry-run', async () => {
  const { planDoctorFix, applyDoctorFix } = await import('../../src/doctor-fixers.js');
  const tmp = makeTempDir();
  try {
    const hookPath = path.join(tmp, 'pre-tool.sh');
    fs.writeFileSync(hookPath, '#!/usr/bin/env bash\r\necho "ok"\r\n', 'utf8');
    if (!IS_WIN) fs.chmodSync(hookPath, 0o755);

    const item = {
      key: 'hook-crlf:claude:PreToolUse:pre-tool.sh',
      kind: 'hook-crlf',
      severity: 'warn',
      title: 'Hook PreToolUse (claude) — CRLF shebang',
      path: hookPath,
    };

    const plan = await planDoctorFix(item, { homeDir: tmp });
    assert.equal(plan.ok, true);
    assert.equal(plan.status, 'planned');
    assert.equal(plan.fixTier, 'safe-auto');
    assert.equal(plan.crlfCount, 2);
    // Dry-run / plan must NOT mutate file
    assert.equal(fs.readFileSync(hookPath, 'utf8'), '#!/usr/bin/env bash\r\necho "ok"\r\n');

    const backupCalls = [];
    const res = await applyDoctorFix(plan, {
      homeDir: tmp,
      createBackup: (action, paths) => {
        backupCalls.push({ action, paths });
        return { ok: true, snapshot: { id: 'snap-hook-1', entries: paths.map((p) => ({ kind: 'file', path: p })) } };
      },
    });
    assert.equal(res.ok, true);
    assert.equal(res.status, 'applied');
    assert.equal(res.backupId, 'snap-hook-1');
    assert.equal(backupCalls.length, 1);
    assert.equal(fs.readFileSync(hookPath, 'utf8'), '#!/usr/bin/env bash\necho "ok"\n');
    if (!IS_WIN) {
      assert.equal(fs.statSync(hookPath).mode & 0o777, 0o755);
    }
  } finally {
    rmTemp(tmp);
  }
});

// ── 4. Tier 1: path-hygiene fixer (dedupe + prune dead, preserve REG_EXPAND_SZ & WSL UNC, backup) ──
test('#278: fixPathHygiene cleans Windows User PATH preserving %VARS%, REG_EXPAND_SZ, WSL UNC, and writes backup', async () => {
  const { computeCleanedUserPath, planDoctorFix, applyDoctorFix } = await import('../../src/doctor-fixers.js');
  const tmp = makeTempDir();
  try {
    // Use host-OS-independent Windows drive paths with injected statFn so test passes on Windows, Linux, and macOS CI!
    const existingDir = 'C:\\Tools\\bin';
    const expandedBin = 'C:\\Users\\alice\\userbin';
    const deadDir = 'C:\\Tools\\missing-dir';
    const existingSet = new Set(['c:', existingDir.toLowerCase(), expandedBin.toLowerCase()]);
    const statFn = (p) => (existingSet.has(String(p).replace(/[\\/]+$/, '').toLowerCase()) ? { isDirectory: () => true } : null);

    const rawPath = `%TEST_USER_BIN%;${existingDir};${deadDir};${existingDir}\\;\\\\wsl.localhost\\Ubuntu\\usr\\bin;%UNSET_VAR%\\bin`;
    const cleaned = computeCleanedUserPath(rawPath, {
      platform: 'win32',
      env: { TEST_USER_BIN: expandedBin },
      statFn,
    });
    assert.equal(cleaned.changed, true);
    assert.deepEqual(cleaned.removedDead, [deadDir]);
    assert.deepEqual(cleaned.removedDuplicates, [`${existingDir}\\`]);
    assert.ok(cleaned.keptEntries.includes('%TEST_USER_BIN%'), 'must preserve unexpanded %VAR%');
    assert.ok(cleaned.keptEntries.includes('\\\\wsl.localhost\\Ubuntu\\usr\\bin'), 'must preserve WSL UNC untouched');
    assert.ok(cleaned.keptEntries.includes('%UNSET_VAR%\\bin'), 'must preserve entries with unresolved %VAR%');

    let writtenPayload = null;
    const adapter = {
      readUserPath: async () => ({ value: rawPath, kind: 'ExpandString' }),
      writeUserPath: async (value, kind) => {
        writtenPayload = { value, kind };
        return { ok: true };
      },
    };
    const item = {
      key: 'path-hygiene:dead',
      kind: 'path-hygiene',
      hygieneKind: 'dead',
      severity: 'warn',
      title: 'PATH has 1 dead directory',
      dirs: [deadDir],
    };

    const plan = await planDoctorFix(item, {
      platform: 'win32',
      env: { TEST_USER_BIN: expandedBin },
      statFn,
      winUserPathAdapter: adapter,
      configDir: tmp,
    });
    assert.equal(plan.ok, true);
    assert.equal(plan.status, 'planned');
    assert.equal(writtenPayload, null);

    const applied = await applyDoctorFix(plan, {
      platform: 'win32',
      env: { TEST_USER_BIN: expandedBin },
      statFn,
      winUserPathAdapter: adapter,
      configDir: tmp,
    });
    assert.equal(applied.ok, true);
    assert.equal(applied.status, 'applied');
    assert.equal(writtenPayload?.kind, 'ExpandString');
    assert.equal(writtenPayload?.value, cleaned.cleanedPath);
    // #644: the old value is recorded in a file that is snapshotted into the CAS store.
    assert.ok(applied.backupId, 'must take a CAS backup of the PATH record');
    const { getBackupSnapshot } = await import('../../src/backup.js');
    assert.equal(getBackupSnapshot(applied.backupId, { configDir: tmp }).snapshot.trigger, 'auto:doctor-fix-path-hygiene');
  } finally {
    rmTemp(tmp);
  }
});

// ── 5. Tier 2: mcp-windows fixer (JSON bare npx rewrite + Codex TOML backslash escaping + redacted diff) ──
test('#279: mcp-windows rewrites bare Windows npx in JSON/JSONC and escapes Windows backslashes in Codex TOML', async () => {
  const {
    escapeUnescapedWindowsBackslashesInToml,
    rewriteBareWinMcpInJsonText,
    planDoctorFix,
    applyDoctorFix,
  } = await import('../../src/doctor-fixers.js');
  const tmp = makeTempDir();
  try {
    // 5a. JSON bare npx rewrite with secret redaction in diff preview
    const fakeSecret = ['sk', 'ant', 'test', '00000000000000000000'].join('-');
    const mcpJsonPath = path.join(tmp, 'mcp.json');
    const origJson = JSON.stringify(
      {
        mcpServers: {
          context7: {
            command: 'npx',
            args: ['-y', '@upstash/context7-mcp'],
            env: { ANTHROPIC_API_KEY: fakeSecret },
          },
          other: {
            command: 'node',
            args: ['server.js'],
          },
        },
      },
      null,
      2
    ) + '\n';
    fs.writeFileSync(mcpJsonPath, origJson, 'utf8');

    const jsonRewrite = rewriteBareWinMcpInJsonText(origJson, { serverName: 'context7', runner: 'npx' });
    assert.equal(jsonRewrite.changed, true);
    const parsedAfter = JSON.parse(jsonRewrite.text);
    assert.equal(parsedAfter.mcpServers.context7.command, 'cmd');
    assert.deepEqual(parsedAfter.mcpServers.context7.args, ['/c', 'npx', '-y', '@upstash/context7-mcp']);
    assert.equal(parsedAfter.mcpServers.context7.env.ANTHROPIC_API_KEY, fakeSecret, 'must preserve env untouched on disk');
    assert.equal(parsedAfter.mcpServers.other.command, 'node', 'must preserve unrelated servers');

    const jsonItem = {
      key: 'mcp-win-runner:cursor:context7',
      kind: 'mcp-windows',
      severity: 'warn',
      title: 'MCP context7 (Cursor) — bare npx on Windows',
      path: mcpJsonPath,
      winMcpIssue: 'bare-runner',
      runner: 'npx',
      mcp: { name: 'context7', configPath: mcpJsonPath },
    };
    const jsonPlan = await planDoctorFix(jsonItem, { homeDir: tmp });
    assert.equal(jsonPlan.ok, true);
    assert.equal(jsonPlan.status, 'planned');
    assert.equal(jsonPlan.fixTier, 'confirm-with-diff');
    assert.ok(jsonPlan.diffText.includes('/c'), 'diff preview must show /c');
    assert.equal(jsonPlan.diffText.includes(fakeSecret), false, 'diff preview MUST redact secrets');

    const backups = [];
    const jsonRes = await applyDoctorFix(jsonPlan, {
      homeDir: tmp,
      createBackup: (act, paths) => {
        backups.push({ act, paths });
        return { ok: true, snapshot: { id: 'snap-mcp-1', entries: paths.map((p) => ({ kind: 'file', path: p })) } };
      },
    });
    assert.equal(jsonRes.ok, true);
    assert.equal(jsonRes.backupId, 'snap-mcp-1');
    const diskJson = JSON.parse(fs.readFileSync(mcpJsonPath, 'utf8'));
    assert.equal(diskJson.mcpServers.context7.command, 'cmd');
    assert.deepEqual(diskJson.mcpServers.context7.args, ['/c', 'npx', '-y', '@upstash/context7-mcp']);

    // 5b. Codex TOML unescaped Windows backslashes
    const origToml = [
      '# comment with C:\\Users\\ignored',
      '[mcp_servers.demo]',
      'command = "C:\\Users\\alice\\tools\\demo.exe"',
      'args = ["C:\\path\\to\\file.txt", \'C:\\literal\\single\\path\']',
      'already = "C:\\\\escaped\\\\ok.exe"',
      'note = "line1\\nline2"',
      '',
    ].join('\n');
    const tomlRes = escapeUnescapedWindowsBackslashesInToml(origToml);
    assert.equal(tomlRes.changed, true);
    assert.ok(tomlRes.text.includes('command = "C:\\\\Users\\\\alice\\\\tools\\\\demo.exe"'));
    assert.ok(tomlRes.text.includes('"C:\\\\path\\\\to\\\\file.txt"'));
    assert.ok(tomlRes.text.includes("'C:\\literal\\single\\path'"), 'must NOT touch single-quoted literal strings');
    assert.ok(tomlRes.text.includes('already = "C:\\\\escaped\\\\ok.exe"'), 'must NOT double-escape already escaped \\\\');
    assert.ok(tomlRes.text.includes('note = "line1\\nline2"'), 'must NOT touch normal non-path escape sequences');

    // Idempotent second run
    const tomlRes2 = escapeUnescapedWindowsBackslashesInToml(tomlRes.text);
    assert.equal(tomlRes2.changed, false);

    const tomlPath = path.join(tmp, 'config.toml');
    fs.writeFileSync(tomlPath, origToml, 'utf8');
    const tomlItem = {
      key: `config-syntax:codex:${tomlPath}`,
      kind: 'config-syntax',
      severity: 'error',
      title: 'Invalid TOML: config.toml (codex)',
      path: tomlPath,
      winTomlBackslash: true,
      configResult: { format: 'toml', harness: 'codex', filePath: tomlPath, valid: false, errorMessage: 'Invalid escape sequence (unescaped Windows backslash)' },
    };
    const tomlPlan = await planDoctorFix(tomlItem, { homeDir: tmp });
    assert.equal(tomlPlan.ok, true);
    assert.equal(tomlPlan.status, 'planned');
    assert.equal(tomlPlan.fixTier, 'confirm-with-diff');
    const tomlApplied = await applyDoctorFix(tomlPlan, {
      homeDir: tmp,
      createBackup: () => ({ ok: true, snapshot: { id: 'snap-toml-1', entries: [] } }),
    });
    assert.equal(tomlApplied.ok, true);
    assert.equal(fs.readFileSync(tomlPath, 'utf8'), tomlRes.text);
  } finally {
    rmTemp(tmp);
  }
});

// ── 6. Tier 2: skill-duplicate fixer (symlink/junction conversion + safe removal + rollback) ──
test('#279: skill-duplicate converts duplicate copy to symlink/junction (and supports removal) with backup', async () => {
  const { planDoctorFix, applyDoctorFix } = await import('../../src/doctor-fixers.js');
  const tmp = makeTempDir();
  try {
    const agentsSkillDir = path.join(tmp, '.agents', 'skills', 'demo-skill');
    const claudeSkillDir = path.join(tmp, '.claude', 'skills', 'demo-skill');
    fs.mkdirSync(agentsSkillDir, { recursive: true });
    fs.mkdirSync(claudeSkillDir, { recursive: true });
    const agentsMd = path.join(agentsSkillDir, 'SKILL.md');
    const claudeMd = path.join(claudeSkillDir, 'SKILL.md');
    fs.writeFileSync(agentsMd, '# Demo Skill\nSame content\n', 'utf8');
    fs.writeFileSync(claudeMd, '# Demo Skill\nSame content\n', 'utf8');

    const item = {
      key: 'skill-dup:demo-skill',
      kind: 'skill-duplicate',
      severity: 'warn',
      title: 'Skill demo-skill (identical duplicate)',
      path: agentsMd,
      skill: {
        name: 'demo-skill',
        paths: [agentsMd, claudeMd],
        scopes: ['~/.agents/skills', '~/.claude/skills'],
        duplicateStatus: 'identical',
      },
    };

    const plan = await planDoctorFix(item, { homeDir: tmp });
    assert.equal(plan.ok, true);
    assert.equal(plan.status, 'planned');
    assert.equal(plan.fixTier, 'confirm-with-diff');
    assert.equal(plan.mode, 'symlink');
    assert.equal(plan.canonicalDir, agentsSkillDir);
    assert.deepEqual(plan.duplicateDirs, [claudeSkillDir]);

    const applied = await applyDoctorFix(plan, {
      homeDir: tmp,
      createBackup: () => ({ ok: true, snapshot: { id: 'snap-skill-1', entries: [] } }),
    });
    assert.equal(applied.ok, true);
    assert.equal(applied.status, 'applied');
    assert.equal(applied.backupId, 'snap-skill-1');
    const lst = fs.lstatSync(claudeSkillDir);
    assert.equal(lst.isSymbolicLink(), true, 'duplicate dir should now be a symlink/junction');
    assert.equal(fs.realpathSync.native(claudeSkillDir), fs.realpathSync.native(agentsSkillDir));
    assert.equal(fs.readFileSync(claudeMd, 'utf8'), '# Demo Skill\nSame content\n');
  } finally {
    rmTemp(tmp);
  }
});

// ── 7. Tier 2: state-bloat fixer (retention-based pruning keeping newest entries, symlink safe) ──
test('#279: state-bloat prunes aged Claude file-history entries while keeping newest entries and refusing symlinks', async () => {
  const { planDoctorFix, applyDoctorFix } = await import('../../src/doctor-fixers.js');
  const tmp = makeTempDir();
  try {
    const fhDir = path.join(tmp, '.claude', 'file-history');
    fs.mkdirSync(fhDir, { recursive: true });

    const nowMs = Date.now();
    const oldTimeSec = Math.floor((nowMs - 45 * 86400 * 1000) / 1000);
    const freshTimeSec = Math.floor((nowMs - 2 * 86400 * 1000) / 1000);

    const oldFiles = [];
    for (let i = 0; i < 4; i++) {
      const fp = path.join(fhDir, `old-${i}.snap`);
      fs.writeFileSync(fp, 'x'.repeat(2048), 'utf8');
      fs.utimesSync(fp, oldTimeSec - i * 60, oldTimeSec - i * 60);
      oldFiles.push(fp);
    }
    const freshFiles = [];
    for (let i = 0; i < 2; i++) {
      const fp = path.join(fhDir, `fresh-${i}.snap`);
      fs.writeFileSync(fp, 'y'.repeat(1024), 'utf8');
      fs.utimesSync(fp, freshTimeSec, freshTimeSec);
      freshFiles.push(fp);
    }

    const item = {
      key: 'state-bloat:claude:file-history',
      kind: 'state-bloat',
      severity: 'warn',
      title: 'Claude Code file-history bloat',
      harness: 'claude',
      path: fhDir,
      sizeBytes: 10240,
      stateBloat: { id: 'file-history', harnessId: 'claude', path: fhDir },
    };

    // With minKeep=3 and retentionDays=30: 2 fresh + 1 newest old kept = 3 kept, 3 oldest old pruned!
    const plan = await planDoctorFix(item, { homeDir: tmp, retentionDays: 30, minKeep: 3, nowMs });
    assert.equal(plan.ok, true);
    assert.equal(plan.status, 'planned');
    assert.equal(plan.fixTier, 'confirm-with-diff');
    assert.equal(plan.pruneCount, 3);
    assert.equal(plan.keptCount, 3);
    assert.equal(plan.reclaimableBytes, 3 * 2048);

    const applied = await applyDoctorFix(plan, { homeDir: tmp, configDir: tmp });
    assert.equal(applied.ok, true);
    assert.equal(applied.status, 'applied');
    assert.equal(applied.prunedCount, 3);
    assert.equal(applied.freedBytes, 3 * 2048);
    assert.ok(applied.manifestPath && fs.existsSync(applied.manifestPath), 'prune manifest backup must be written');
    // Fresh files untouched
    for (const fp of freshFiles) {
      assert.equal(fs.existsSync(fp), true);
    }
    assert.equal(fs.existsSync(oldFiles[0]), true, 'newest old file kept by minKeep=3');
    assert.equal(fs.existsSync(oldFiles[3]), false, 'oldest file pruned');

    // Non-prunable state-bloat (opencode:db) must NEVER be auto-pruned
    const dbItem = {
      key: 'state-bloat:opencode:db',
      kind: 'state-bloat',
      severity: 'warn',
      harness: 'opencode',
      path: path.join(tmp, 'opencode.db'),
      stateBloat: { id: 'db', harnessId: 'opencode' },
    };
    const dbPlan = await planDoctorFix(dbItem, { homeDir: tmp });
    assert.equal(dbPlan.status, 'skipped');
  } finally {
    rmTemp(tmp);
  }
});

// ── 8. Tier 2: lsp-broken & toolchain install planning ──
test('#279: lsp-broken and toolchain resolve catalog install commands and support dry-run + apply', async () => {
  const { planDoctorFix, applyDoctorFix } = await import('../../src/doctor-fixers.js');
  const lspItem = {
    key: 'lsp-broken:lsp-typescript',
    kind: 'lsp-broken',
    severity: 'error',
    title: 'LSP TypeScript LSP',
    lsp: { id: 'lsp-typescript', name: 'TypeScript LSP', command: 'typescript-language-server' },
  };
  // #631: the plan checks that the installer (npm) exists; this test simulates win32 on any host.
  const lspPlan = await planDoctorFix(lspItem, { platform: 'win32', resolveInstallerCommand: () => ({ ok: true }) });
  assert.equal(lspPlan.ok, true);
  assert.equal(lspPlan.status, 'planned');
  assert.equal(lspPlan.fixTier, 'confirm-with-diff');
  assert.equal(lspPlan.installAction?.cmd, 'npm');

  const ran = [];
  const lspApplied = await applyDoctorFix(lspPlan, {
    runCommand: async (cmd, args) => {
      ran.push({ cmd, args });
      return { ok: true, code: 0 };
    },
  });
  assert.equal(lspApplied.ok, true);
  assert.equal(ran.length, 1);
  assert.equal(ran[0].cmd, 'npm');

  const requiredToolItem = {
    key: 'toolchain:uv',
    kind: 'toolchain',
    severity: 'warn',
    title: 'Toolchain missing: uv',
    toolchain: { name: 'uv', available: false, essential: false, required: true, requiredBy: ['MCP: fetch'] },
  };
  const toolPlan = await planDoctorFix(requiredToolItem, { platform: 'darwin', hasBrew: true, resolveInstallerCommand: () => ({ ok: true }) });
  assert.equal(toolPlan.ok, true);
  assert.equal(toolPlan.status, 'planned');
  assert.equal(toolPlan.installAction?.cmd, 'brew');

  const optionalUnrequiredToolItem = {
    key: 'toolchain:uv',
    kind: 'toolchain',
    severity: 'info',
    title: 'Toolchain missing: uv',
    toolchain: { name: 'uv', available: false, essential: false, required: false, requiredBy: [] },
  };
  const skippedToolPlan = await planDoctorFix(optionalUnrequiredToolItem, { platform: 'darwin', hasBrew: true, resolveInstallerCommand: () => ({ ok: true }) });
  assert.equal(skippedToolPlan.ok, true);
  assert.equal(skippedToolPlan.status, 'skipped');
  assert.equal(skippedToolPlan.fixTier, 'manual-guided');
  assert.equal(skippedToolPlan.installAction, null);
});

// ── 9. CLI `hm doctor --json` and `hm doctor --fix` flags (--dry-run, --safe-only, <kind>, --no-input, unknown kind exit 2) ──
test('#278/#279: CLI hm doctor --json exposes fixTier and hm doctor --fix validates flags/kinds cleanly', async () => {
  const tmp = makeTempDir();
  try {
    const { env } = createIsolatedEnv(tmp);

    // Unknown kind -> exit code 2
    const badKind = await runCli(['doctor', '--fix', 'not-a-real-kind'], env, { cwd: tmp });
    assert.equal(badKind.status, 2, `Expected exit 2 for unknown kind, got ${badKind.status}: ${badKind.stderr}`);

    // --safe-only without --fix -> exit code 2
    const badSafeOnly = await runCli(['doctor', '--safe-only'], env, { cwd: tmp });
    assert.equal(badSafeOnly.status, 2, `Expected exit 2 for --safe-only without --fix, got ${badSafeOnly.status}`);

    // hm doctor --json exposes fixTier on every item and summary.byTier
    const docJson = await runCli(['doctor', '--json'], env, { cwd: tmp });
    assert.equal(docJson.status, 0, docJson.stderr);
    const parsedDoc = JSON.parse(docJson.stdout);
    assert.ok(parsedDoc.summary?.byTier, 'hm doctor --json must include summary.byTier');
    for (const it of parsedDoc.items || []) {
      assert.ok(['safe-auto', 'confirm-with-diff', 'manual-guided'].includes(it.fixTier));
    }

    // hm doctor --fix --dry-run --json returns structured plan without mutating disk
    const dryJson = await runCli(['doctor', '--fix', '--dry-run', '--json'], env, { cwd: tmp });
    assert.equal(dryJson.status, 0, dryJson.stderr);
    const parsedDry = JSON.parse(dryJson.stdout);
    assert.equal(parsedDry.ok, true);
    assert.equal(parsedDry.dryRun, true);
    assert.ok(Array.isArray(parsedDry.planned));
    assert.ok(Array.isArray(parsedDry.applied));
    assert.equal(parsedDry.applied.length, 0);

    // hm doctor --fix --safe-only --dry-run --json never plans Tier 2 items
    const safeDry = await runCli(['doctor', '--fix', '--safe-only', '--dry-run', '--json'], env, { cwd: tmp });
    assert.equal(safeDry.status, 0, safeDry.stderr);
    const parsedSafe = JSON.parse(safeDry.stdout);
    assert.equal(parsedSafe.safeOnly, true);
    for (const p of parsedSafe.planned) {
      assert.equal(p.fixTier, 'safe-auto', `expected only safe-auto under --safe-only, got ${p.fixTier}`);
    }
  } finally {
    rmTemp(tmp);
  }
});

// ── 10. TUI Doctor renders fixability tier badges cleanly in master and inspector panes ──
test('#278: TUI Doctor renders ASCII-safe fixTier badges in master & inspector without breaking narrow widths', async () => {
  const { buildDoctorMasterPanel, buildDoctorInspectorPanel } = await import('../../src/tui/doctor.js');
  const { stripAnsi, setIconMode } = await import('../../src/ansi.js');
  setIconMode('ascii');
  const state = {
    selected: [0, 0, 0, 0],
    tab: 2,
    tabFilter: { doctor: 'all' },
    tabSort: { doctor: 'severity' },
    doctorDiagnostics: {
      items: [
        {
          key: 'hook-crlf:claude:PreToolUse:test',
          kind: 'hook-crlf',
          severity: 'warn',
          fixTier: 'safe-auto',
          title: 'Hook PreToolUse (claude) - CRLF shebang',
          subtitle: 'CRLF shebang',
          detail: 'Hook script has CRLF line endings',
          path: '/tmp/test.sh',
        },
        {
          key: 'mcp-win-runner:cursor:context7',
          kind: 'mcp-windows',
          severity: 'warn',
          fixTier: 'confirm-with-diff',
          title: 'MCP context7 (Cursor) - bare npx',
          subtitle: 'bare npx',
          detail: 'Bare npx on Windows',
          path: '/tmp/mcp.json',
        },
      ],
      summary: { total: 2, errors: 0, warnings: 2, info: 0, toolchainsReady: 0, toolchainsTotal: 0 },
    },
  };
  const masterWide = stripAnsi(buildDoctorMasterPanel(state, 90, 16).join('\n'));
  assert.ok(masterWide.includes('[auto]'), 'master pane should show [auto] badge');
  assert.ok(masterWide.includes('[diff]'), 'master pane should show [diff] badge');

  const inspector = stripAnsi(buildDoctorInspectorPanel(state, state.doctorDiagnostics.items[1], 44, 18).join('\n'));
  assert.ok(inspector.includes('[diff]'), 'inspector pane should show [diff] badge');
});

// ── 11. Tier 2: skill-duplicate remove mode, Codex turn-diffs pruning, OpenCode JSONC array command ──
test('#279: skill-duplicate remove mode, Codex turn-diffs pruning, and OpenCode JSONC array command rewrite', async () => {
  const { planDoctorFix, applyDoctorFix, rewriteBareWinMcpInJsonText } = await import('../../src/doctor-fixers.js');
  const tmp = makeTempDir();
  try {
    // OpenCode JSONC array command (preserves JSONC comment & trailing commas!)
    const jsonc = `{\n  // OpenCode MCP config\n  "mcp": {\n    "demo": {\n      "command": ["npx", "-y", "@example/mcp"],\n    },\n  },\n}\n`;
    const ocRes = rewriteBareWinMcpInJsonText(jsonc, { serverName: 'demo', runner: 'npx' });
    assert.equal(ocRes.changed, true);
    assert.ok(ocRes.text.includes('// OpenCode MCP config'), 'JSONC comment must be preserved');
    assert.ok(ocRes.text.includes('"cmd", "/c", "npx", "-y", "@example/mcp"'));

    // Skill-duplicate remove mode
    const agentsDir = path.join(tmp, '.agents', 'skills', 'rm-skill');
    const claudeDir = path.join(tmp, '.claude', 'skills', 'rm-skill');
    fs.mkdirSync(agentsDir, { recursive: true });
    fs.mkdirSync(claudeDir, { recursive: true });
    fs.writeFileSync(path.join(agentsDir, 'SKILL.md'), '# RM Skill\n', 'utf8');
    fs.writeFileSync(path.join(claudeDir, 'SKILL.md'), '# RM Skill\n', 'utf8');

    const rmItem = {
      key: 'skill-dup:rm-skill',
      kind: 'skill-duplicate',
      severity: 'warn',
      title: 'Skill rm-skill (identical duplicate)',
      path: path.join(agentsDir, 'SKILL.md'),
      skill: {
        name: 'rm-skill',
        paths: [path.join(agentsDir, 'SKILL.md'), path.join(claudeDir, 'SKILL.md')],
      },
    };
    const rmPlan = await planDoctorFix(rmItem, { homeDir: tmp, skillMode: 'remove' });
    assert.equal(rmPlan.ok, true);
    assert.equal(rmPlan.mode, 'remove');
    const rmApplied = await applyDoctorFix(rmPlan, {
      homeDir: tmp,
      createBackup: () => ({ ok: true, snapshot: { id: 'snap-rm-1', entries: [] } }),
    });
    assert.equal(rmApplied.ok, true);
    assert.equal(fs.existsSync(claudeDir), false, 'duplicate copy should be deleted in remove mode');
    assert.equal(fs.existsSync(agentsDir), true, 'canonical copy must remain untouched');

    // Codex turn-diffs pruning
    const refsDir = path.join(tmp, '.git', 'refs', 'codex', 'turn-diffs');
    fs.mkdirSync(refsDir, { recursive: true });
    const nowMs = Date.now();
    const oldSec = Math.floor((nowMs - 40 * 86400 * 1000) / 1000);
    const newSec = Math.floor((nowMs - 1 * 86400 * 1000) / 1000);
    for (let i = 0; i < 3; i++) {
      const f = path.join(refsDir, `old-ref-${i}`);
      fs.writeFileSync(f, 'a'.repeat(40) + '\n', 'utf8');
      fs.utimesSync(f, oldSec - i * 10, oldSec - i * 10);
    }
    const freshRef = path.join(refsDir, 'fresh-ref');
    fs.writeFileSync(freshRef, 'b'.repeat(40) + '\n', 'utf8');
    fs.utimesSync(freshRef, newSec, newSec);

    const tdItem = {
      key: 'state-bloat:codex:turn-diffs',
      kind: 'state-bloat',
      severity: 'warn',
      harness: 'codex',
      path: refsDir,
      stateBloat: { id: 'turn-diffs', harnessId: 'codex', path: refsDir },
    };
    const tdPlan = await planDoctorFix(tdItem, { cwd: tmp, retentionDays: 30, minKeep: 1, nowMs, useGit: false });
    assert.equal(tdPlan.ok, true);
    assert.equal(tdPlan.pruneCount, 3);
    assert.equal(tdPlan.keptCount, 1);
    const tdApplied = await applyDoctorFix(tdPlan, { cwd: tmp, configDir: tmp, useGit: false });
    assert.equal(tdApplied.ok, true);
    assert.equal(tdApplied.prunedCount, 3);
    assert.equal(fs.existsSync(freshRef), true);
  } finally {
    rmTemp(tmp);
  }
});

// ── 12. Tier 1 existing fixers wired into unified engine (stale-lock, artifact, path, cache-bloat) + doctor-worker fixTier ──
test('#278: unified engine handles stale-lock, artifact, path, cache-bloat, and doctor-worker attaches fixTier', async () => {
  const { planDoctorFix, applyDoctorFix } = await import('../../src/doctor-fixers.js');
  const { computeInMemoryDoctorDiagnostics } = await import('../../src/doctor-worker.js');
  const tmp = makeTempDir();
  try {
    // Stale lockfile
    const hermesDir = path.join(tmp, '.hermes');
    fs.mkdirSync(hermesDir, { recursive: true });
    const lockFile = path.join(hermesDir, 'update.lock');
    fs.writeFileSync(lockFile, '12345\n', 'utf8');
    const lockItem = {
      key: `stale-lock:hermes:${lockFile}`,
      kind: 'stale-lock',
      severity: 'warn',
      title: 'Hermes stale lockfile',
      path: lockFile,
      harness: { id: 'hermes', name: 'Hermes', staleLockPath: lockFile },
      removeLockTarget: { path: lockFile },
    };
    const lockPlan = await planDoctorFix(lockItem, { homeDir: tmp, isPidAlive: () => false });
    assert.equal(lockPlan.ok, true);
    assert.equal(lockPlan.status, 'planned');
    const lockApplied = await applyDoctorFix(lockPlan, {
      homeDir: tmp,
      isPidAlive: () => false,
      createBackup: () => ({ ok: true, snapshot: { id: 'snap-lock-1', entries: [] } }),
    });
    assert.equal(lockApplied.ok, true);
    assert.equal(fs.existsSync(lockFile), false);

    // Artifact (explicit purge or older copy when 2 exist)
    const oldArt = path.join(tmp, 'claude.old');
    fs.writeFileSync(oldArt, 'old-binary-bytes', 'utf8');
    const artItem = {
      key: `art:${oldArt}`,
      kind: 'artifact',
      severity: 'info',
      title: 'claude.old',
      path: oldArt,
      sizeBytes: 16,
      artifact: { name: 'claude.old', path: oldArt, type: 'old-binary', sizeBytes: 16 },
    };
    const artPlan = await planDoctorFix(artItem, { purge: true });
    assert.equal(artPlan.ok, true);
    assert.equal(artPlan.status, 'planned');
    assert.equal(artPlan.fixTier, 'confirm-with-diff');
    const artApplied = await applyDoctorFix(artPlan);
    assert.equal(artApplied.ok, true);
    assert.equal(fs.existsSync(oldArt), false);

    // doctor-worker attaches fixTier + summary.byTier
    const memDiag = computeInMemoryDoctorDiagnostics({
      harnesses: [
        {
          id: 'claude',
          name: 'Claude Code',
          installed: true,
          inPath: false,
          health: 'ok',
          activeDir: tmp,
          activePath: path.join(tmp, 'claude'),
          addToPathAction: { dir: tmp },
        },
      ],
      artifacts: [],
      ecosystem: { lsps: [{ id: 'lsp-typescript', name: 'TypeScript LSP', command: 'typescript-language-server', broken: true }] },
    });
    assert.ok(memDiag.items.length >= 2);
    for (const it of memDiag.items) {
      assert.ok(['safe-auto', 'confirm-with-diff', 'manual-guided'].includes(it.fixTier));
    }
    assert.ok(memDiag.summary.byTier['safe-auto'] >= 1);
    assert.ok(memDiag.summary.byTier['confirm-with-diff'] >= 1);
  } finally {
    rmTemp(tmp);
  }
});

// ── 13. End-to-end CLI: `--no-input` skips Tier 2 cleanly without mutating, `--yes` applies Tier 2 mcp-windows ──
test('#278/#279: CLI hm doctor --fix mcp-windows respects --no-input (skips) and --yes (applies with backup)', () => {
  const tmp = makeTempDir();
  try {
    const { env, isoHome } = createIsolatedEnv(tmp);
    const codexDir = path.join(isoHome, '.codex');
    fs.mkdirSync(codexDir, { recursive: true });
    const tomlPath = path.join(codexDir, 'config.toml');
    const brokenToml = '[mcp_servers.demo]\ncommand = "C:\\Users\\alice\\demo.exe"\n';
    fs.writeFileSync(tomlPath, brokenToml, 'utf8');

    // Non-interactive without --yes -> must skip Tier 2 without hanging or mutating
    const skippedRes = runCliSubprocess(['doctor', '--fix', 'mcp-windows', '--no-input', '--json'], env, { cwd: tmp });
    assert.equal(skippedRes.status, 0, skippedRes.stderr);
    const skippedJson = JSON.parse(skippedRes.stdout);
    assert.equal(skippedJson.applied.length, 0);
    assert.ok(
      skippedJson.skipped.some((s) => s.kind === 'mcp-windows' && /Confirmation required/i.test(s.reason || '')),
      `expected Tier 2 skipped for confirmation: ${skippedRes.stdout}`
    );
    assert.equal(fs.readFileSync(tomlPath, 'utf8'), brokenToml, 'file must remain untouched without --yes');

    // With --yes -> applies fix and records backup
    const appliedRes = runCliSubprocess(['doctor', '--fix', 'mcp-windows', '--yes', '--json'], env, { cwd: tmp });
    assert.equal(appliedRes.status, 0, appliedRes.stderr);
    const appliedJson = JSON.parse(appliedRes.stdout);
    assert.equal(appliedJson.ok, true);
    assert.equal(appliedJson.applied.length, 1);
    assert.equal(appliedJson.applied[0].kind, 'mcp-windows');
    assert.ok(fs.readFileSync(tomlPath, 'utf8').includes('command = "C:\\\\Users\\\\alice\\\\demo.exe"'));
  } finally {
    rmTemp(tmp);
  }
});

// ── 14. Codex Round 1 security & correctness regressions ──
test('#278/#279 Codex R1 regressions: structural env redaction, JSONC comment/string preservation, cmd metachar guard, TOML arg order, skill tree diff, exact LSP match', async () => {
  const {
    buildRedactedUnifiedDiff,
    rewriteBareWinMcpInJsonText,
    rewriteBareWinMcpInTomlText,
    stripCrlfBuffer,
    planDoctorFix,
    planDoctorFixes,
    applyDoctorFix,
  } = await import('../../src/doctor-fixers.js');
  const tmp = makeTempDir();
  try {
    // 14a. Structural redaction masks custom env keys (e.g. DD_APP_KEY) in minified MCP configs
    const customKey = 'a'.repeat(40);
    const beforeMin = JSON.stringify({ mcpServers: { s1: { command: 'npx', args: ['-y', 'pkg'], env: { DD_APP_KEY: customKey } } } });
    const rw = rewriteBareWinMcpInJsonText(beforeMin, { serverName: 's1', runner: 'npx' });
    assert.equal(rw.changed, true);
    const diff = buildRedactedUnifiedDiff(beforeMin, rw.text, { filePath: 'mcp.json' });
    assert.equal(diff.diffText.includes(customKey), false, 'custom env secret MUST be structurally redacted in diff');
    assert.ok(diff.diffText.includes('[REDACTED]'));

    // 14b. JSONC comments & strings containing `,]` are preserved intact
    const jsoncSrc = [
      '{',
      '  // keep this comment',
      '  "note": "literal,]",',
      '  "mcp": {',
      '    "demo": {',
      '      "command": ["npx", "-y", "@example/mcp"],',
      '    },',
      '  },',
      '}',
      '',
    ].join('\n');
    const jsoncRw = rewriteBareWinMcpInJsonText(jsoncSrc, { serverName: 'demo', runner: 'npx' });
    assert.equal(jsoncRw.changed, true);
    assert.ok(jsoncRw.text.includes('// keep this comment'), 'JSONC comment must be preserved');
    assert.ok(jsoncRw.text.includes('"literal,]"'), 'quoted literal,] must NEVER be corrupted');

    // 14c. Args with Windows cmd metacharacters (&, %) are refused from cmd /c wrapping
    const unsafeJson = JSON.stringify({ mcpServers: { bad: { command: 'npx', args: ['-y', 'pkg', 'a&calc', '%PATH%'] } } });
    const unsafeRw = rewriteBareWinMcpInJsonText(unsafeJson, { serverName: 'bad', runner: 'npx' });
    assert.equal(unsafeRw.changed, false);
    assert.deepEqual(unsafeRw.skippedUnsafeArgs, ['bad']);

    // 14d. TOML args BEFORE command & multiline args never create duplicate args key
    const tomlArgsFirst = [
      '[mcp_servers.demo]',
      'args = [',
      '  "-y",',
      '  "@example/pkg"',
      ']',
      'command = "npx"',
      '',
    ].join('\n');
    const tomlRw = rewriteBareWinMcpInTomlText(tomlArgsFirst, { serverName: 'demo', runner: 'npx' });
    assert.equal(tomlRw.changed, true);
    assert.equal((tomlRw.text.match(/\bargs\s*=/g) || []).length, 1, 'must NOT insert duplicate args key');
    assert.ok(tomlRw.text.includes('command = "cmd"'));
    assert.ok(tomlRw.text.includes('"/c"'));

    // 14e. Lossless buffer CRLF strip preserves non-UTF-8 bytes
    const rawBuf = Buffer.from([0x23, 0x21, 0x2f, 0x62, 0x69, 0x6e, 0x2f, 0x73, 0x68, 0x0d, 0x0a, 0xff, 0xfe, 0x0d, 0x0a]);
    const stripped = stripCrlfBuffer(rawBuf);
    assert.equal(stripped.crlfCount, 2);
    assert.deepEqual([...stripped.outBuf], [0x23, 0x21, 0x2f, 0x62, 0x69, 0x6e, 0x2f, 0x73, 0x68, 0x0a, 0xff, 0xfe, 0x0a]);

    // 14f. Divergent companion files skip skill deduplication
    const sA = path.join(tmp, '.agents', 'skills', 'div-skill');
    const sB = path.join(tmp, '.claude', 'skills', 'div-skill');
    fs.mkdirSync(sA, { recursive: true });
    fs.mkdirSync(sB, { recursive: true });
    fs.writeFileSync(path.join(sA, 'SKILL.md'), '# Same\n', 'utf8');
    fs.writeFileSync(path.join(sB, 'SKILL.md'), '# Same\n', 'utf8');
    fs.writeFileSync(path.join(sA, 'helper.sh'), 'echo A\n', 'utf8');
    fs.writeFileSync(path.join(sB, 'helper.sh'), 'echo B\n', 'utf8');
    const divPlan = await planDoctorFix(
      {
        key: 'skill-dup:div-skill',
        kind: 'skill-duplicate',
        path: path.join(sA, 'SKILL.md'),
        skill: { name: 'div-skill', paths: [path.join(sA, 'SKILL.md'), path.join(sB, 'SKILL.md')] },
      },
      { homeDir: tmp }
    );
    assert.equal(divPlan.status, 'skipped');
    assert.match(divPlan.reason || '', /Companion files differ/i);

    // 14g. Incomplete/failed backup aborts mutation cleanly
    const hookFile = path.join(tmp, 'h.sh');
    fs.writeFileSync(hookFile, '#!/bin/sh\r\necho hi\r\n', 'utf8');
    const hPlan = await planDoctorFix({ kind: 'hook-crlf', path: hookFile }, { homeDir: tmp });
    assert.equal(hPlan.status, 'planned');
    const hFail = await applyDoctorFix(hPlan, {
      homeDir: tmp,
      createBackup: () => ({ ok: false, error: 'disk full' }),
    });
    assert.equal(hFail.ok, false);
    assert.equal(fs.readFileSync(hookFile, 'utf8'), '#!/bin/sh\r\necho hi\r\n', 'must NOT mutate file when backup fails');

    // 14h. Exact LSP catalog matching: pyright-langserver selects pyright, NOT basedpyright
    const pyrightPlan = await planDoctorFix(
      {
        key: 'lsp-broken:pyright',
        kind: 'lsp-broken',
        lsp: { id: 'pyright', name: 'Pyright', command: 'pyright-langserver' },
      },
      { platform: 'win32', resolveInstallerCommand: () => ({ ok: true }) }
    );
    assert.equal(pyrightPlan.status, 'planned');
    assert.equal(pyrightPlan.installAction?.cmd, 'npm');
    assert.ok(pyrightPlan.installAction?.args?.includes('pyright'));

    // 14i. Batch artifact cleanup preserves newest .old rollback binary & skips .broken-* dir
    const art1 = path.join(tmp, 'claude.exe.old.1');
    const art2 = path.join(tmp, 'claude.exe.old.2');
    const brokenDir = path.join(tmp, 'claude.broken-1');
    fs.writeFileSync(art1, 'old1');
    fs.writeFileSync(art2, 'old2');
    fs.mkdirSync(brokenDir);
    const oldSec = Math.floor((Date.now() - 60000) / 1000);
    fs.utimesSync(art1, oldSec, oldSec);
    const batch = await planDoctorFixes({
      items: [
        { kind: 'artifact', key: `art:${art1}`, artifact: { name: 'claude.exe.old.1', path: art1, type: 'old-binary', sizeBytes: 4 } },
        { kind: 'artifact', key: `art:${art2}`, artifact: { name: 'claude.exe.old.2', path: art2, type: 'old-binary', sizeBytes: 4 } },
        { kind: 'artifact', key: `art:${brokenDir}`, artifact: { name: 'claude.broken-1', path: brokenDir, type: 'broken-dir', isDirectory: true, sizeBytes: 0 } },
      ],
    });
    assert.equal(batch.tier1.length, 1);
    assert.equal(batch.tier1[0].artifacts.length, 1);
    assert.equal(batch.tier1[0].artifacts[0].path, art1, 'only older .old should be deleted; newest retained');
    assert.ok(batch.tier2.some((s) => s.key === `art:${art2}` && s.fixTier === 'confirm-with-diff'));
    assert.ok(batch.skipped.some((s) => s.key === `art:${brokenDir}`));

    // 14j. Retention-managed ~/.claude/debug excluded from Tier 1 cache-bloat bulk deletion
    const debugDir = path.join(tmp, '.claude', 'debug');
    fs.mkdirSync(debugDir, { recursive: true });
    const cachePlan = await planDoctorFix(
      {
        kind: 'cache-bloat',
        key: 'cache-bloat:claude',
        harness: { id: 'claude', name: 'Claude Code', cacheDirs: [debugDir] },
        cacheDirs: [debugDir],
        pruneTarget: { canPrune: true, cacheDirs: [debugDir] },
      },
      { homeDir: tmp }
    );
    assert.equal(cachePlan.status, 'skipped');
    assert.match(cachePlan.reason || '', /retention-managed/i);

    // 14k. Packed-only Codex turn-diffs skipped cleanly
    const packedPlan = await planDoctorFix(
      {
        kind: 'state-bloat',
        key: 'state-bloat:codex:turn-diffs',
        harness: 'codex',
        stateBloat: { id: 'turn-diffs', harnessId: 'codex', looseRefCount: 0, packedRefCount: 250 },
      },
      { cwd: tmp }
    );
    assert.equal(packedPlan.status, 'skipped');
    assert.match(packedPlan.reason || '', /packed-refs/i);
  } finally {
    rmTemp(tmp);
  }
});

// ── 15. Codex Round 2 regressions (Gemini chats, TOML unicode decode & inline redaction, JSONC comment-before-colon, empty CLI kind, PID-less lock, quoted PATH, YAML manual) ──
test('#278/#279 Codex R2 regressions: Gemini chats excluded, TOML unicode & redaction, JSONC comments in arrays, empty kind exit 2, PID-less lock skipped', async () => {
  const {
    buildRedactedUnifiedDiff,
    rewriteBareWinMcpInJsonText,
    rewriteBareWinMcpInTomlText,
    computeCleanedUserPath,
    planDoctorFix,
  } = await import('../../src/doctor-fixers.js');
  const tmp = makeTempDir();
  try {
    // 15a. Gemini ~/.gemini/tmp/<project>/chats excluded from state-bloat pruning
    const gemTmp = path.join(tmp, '.gemini', 'tmp');
    const chatsDir = path.join(gemTmp, 'proj1', 'chats');
    const scratchDir = path.join(gemTmp, 'proj1', 'scratch');
    fs.mkdirSync(chatsDir, { recursive: true });
    fs.mkdirSync(scratchDir, { recursive: true });
    const oldSec = Math.floor((Date.now() - 45 * 86400 * 1000) / 1000);
    const chatFile = path.join(chatsDir, 'session-1.json');
    const scratchFile = path.join(scratchDir, 'junk.tmp');
    fs.writeFileSync(chatFile, '{"chat":true}', 'utf8');
    fs.writeFileSync(scratchFile, 'junk', 'utf8');
    fs.utimesSync(chatFile, oldSec, oldSec);
    fs.utimesSync(scratchFile, oldSec, oldSec);
    const gemPlan = await planDoctorFix(
      {
        kind: 'state-bloat',
        key: 'state-bloat:gemini:tmp',
        harness: 'gemini',
        path: gemTmp,
        stateBloat: { id: 'tmp', harnessId: 'gemini', path: gemTmp },
      },
      { homeDir: tmp, retentionDays: 30, minKeep: 0 }
    );
    assert.equal(gemPlan.status, 'planned');
    assert.equal(gemPlan.toPrune.some((f) => f.path === chatFile), false, 'Gemini chats MUST NEVER be pruned');
    assert.equal(gemPlan.toPrune.some((f) => f.path === scratchFile), true);

    // 15b. TOML Unicode escape \u0026 (&) decoded and rejected as unsafe cmd arg
    const tomlUnicode = '[mcp_servers.demo]\ncommand = "npx"\nargs = ["-y", "foo\\u0026calc"]\n';
    const uRes = rewriteBareWinMcpInTomlText(tomlUnicode, { serverName: 'demo', runner: 'npx' });
    assert.equal(uRes.changed, false);
    assert.deepEqual(uRes.skippedUnsafeArgs, ['demo']);

    // 15c. TOML multiline args with first item on opening line preserves exact arg order
    const tomlInlineFirst = '[mcp_servers.demo]\ncommand = "npx"\nargs = ["-y",\n  "@example/pkg"\n]\n';
    const ifRes = rewriteBareWinMcpInTomlText(tomlInlineFirst, { serverName: 'demo', runner: 'npx' });
    assert.equal(ifRes.changed, true);
    assert.ok(ifRes.text.includes('args = ["/c", "npx", "-y",'), `unexpected arg order: ${ifRes.text}`);

    // 15d. TOML inline env table & http_headers redacted in diff
    const customSecret = 'z'.repeat(32);
    const tomlBefore = `[mcp_servers.demo]\ncommand = "npx"\nenv = { CUSTOM = "${customSecret}" }\n[mcp_servers.demo.http_headers]\nX-Custom = "${customSecret}"\n`;
    const tomlAfter = tomlBefore.replace('"npx"', '"cmd"');
    const tomlDiff = buildRedactedUnifiedDiff(tomlBefore, tomlAfter, { filePath: 'config.toml', isToml: true });
    assert.equal(tomlDiff.diffText.includes(customSecret), false, 'TOML inline env & http_headers MUST be redacted');

    // 15e. JSONC comment between key and colon + OpenCode `environment` redacted in diff, AND array comments preserved
    const jsoncSec = `{\n  "mcp": {\n    "demo": {\n      "command": "npx",\n      "args": [\n        // keep arg comment\n        "-y",\n        "@example/pkg"\n      ],\n      "environment" /* note */ : { "CUSTOM_VAR": "${customSecret}" }\n    }\n  }\n}\n`;
    const jsoncRw = rewriteBareWinMcpInJsonText(jsoncSec, { serverName: 'demo', runner: 'npx' });
    assert.equal(jsoncRw.changed, true);
    assert.ok(jsoncRw.text.includes('// keep arg comment'), 'comment inside args array must be preserved');
    const jsoncDiff = buildRedactedUnifiedDiff(jsoncSec, jsoncRw.text, { filePath: 'opencode.jsonc' });
    assert.equal(jsoncDiff.diffText.includes(customSecret), false, 'OpenCode environment with JSONC comment MUST be redacted');

    // 15f. YAML MCP config skipped cleanly as manual
    const yamlPath = path.join(tmp, 'config.yaml');
    fs.writeFileSync(yamlPath, 'mcp_servers:\n  demo:\n    command: npx\n', 'utf8');
    const yamlPlan = await planDoctorFix({ kind: 'mcp-windows', path: yamlPath, runner: 'npx' });
    assert.equal(yamlPlan.status, 'skipped');
    assert.equal(yamlPlan.ok, true);

    // 15g. PID-less lockfile skipped out of safe-auto
    const hDir = path.join(tmp, '.hermes');
    fs.mkdirSync(hDir, { recursive: true });
    const emptyLock = path.join(hDir, 'empty.lock');
    fs.writeFileSync(emptyLock, '', 'utf8');
    const emptyLockPlan = await planDoctorFix(
      { kind: 'stale-lock', path: emptyLock, harness: { id: 'hermes', name: 'Hermes' }, removeLockTarget: { path: emptyLock } },
      { homeDir: tmp }
    );
    assert.equal(emptyLockPlan.status, 'skipped');

    // 15h. Quoted Windows PATH entry containing semicolon preserved intact (host-OS-independent)
    const semiDir = 'C:\\Tools\\dir;semi';
    const deadDir = 'C:\\Tools\\nope';
    const cleaned = computeCleanedUserPath(`"${semiDir}";${deadDir}`, {
      platform: 'win32',
      statFn: (p) => (p.toLowerCase() === semiDir.toLowerCase() || p.toLowerCase() === 'c:\\' ? { isDirectory: () => true } : null),
    });
    assert.equal(cleaned.changed, true);
    assert.deepEqual(cleaned.keptEntries, [`"${semiDir}"`]);
    assert.deepEqual(cleaned.removedDead, [deadDir]);

    // 15i. Empty positional filter `hm doctor --fix ""` and `--project --safe-only` rejected with exit code 2
    const { env } = createIsolatedEnv(tmp);
    const emptyKind = await runCli(['doctor', '--fix', ''], env, { cwd: tmp });
    assert.equal(emptyKind.status, 2, `Expected exit 2 for empty kind filter, got ${emptyKind.status}`);
    const projSafe = await runCli(['doctor', '--project', '--safe-only'], env, { cwd: tmp });
    assert.equal(projSafe.status, 2, `Expected exit 2 for --project --safe-only, got ${projSafe.status}`);
  } finally {
    rmTemp(tmp);
  }
});

// ── 16. Codex Round 3 security & correctness regressions ──
test('#278/#279 Codex R3 regressions: dotted TOML redaction, duplicate JSON keys, UTF-8 BOM, TOML array-of-tables/multiline, dynamic %VAR% PATH, install coalescing, hook-crlf dedupe', async () => {
  const {
    buildRedactedUnifiedDiff,
    rewriteBareWinMcpInJsonText,
    rewriteBareWinMcpInTomlText,
    escapeUnescapedWindowsBackslashesInToml,
    computeCleanedUserPath,
    planDoctorFix,
    planDoctorFixes,
  } = await import('../../src/doctor-fixers.js');
  const tmp = makeTempDir();
  try {
    // 16a. Dotted TOML keys (`env.CUSTOM = "..."`, `http_headers."X-Key" = "..."`) redacted in diff
    const customSecret = 'w'.repeat(32);
    const dottedBefore = `[mcp_servers.demo]\ncommand = "npx"\nenv.CUSTOM_VAL = "${customSecret}"\nhttp_headers."X-Custom" = "${customSecret}"\n`;
    const dottedAfter = dottedBefore.replace('"npx"', '"cmd"');
    const dottedDiff = buildRedactedUnifiedDiff(dottedBefore, dottedAfter, { filePath: 'config.toml', isToml: true });
    assert.equal(dottedDiff.diffText.includes(customSecret), false, 'Dotted TOML env/http_headers keys must be redacted');

    // 16b. Duplicate `args` key in JSON MCP server rejected cleanly
    const dupJson = '{"mcpServers":{"demo":{"command":"npx","args":["-y","a"],"args":["-y","b"]}}}';
    const dupRes = rewriteBareWinMcpInJsonText(dupJson, { serverName: 'demo', runner: 'npx' });
    assert.equal(dupRes.changed, false);
    assert.match(dupRes.error || '', /Duplicate command\/args key/i);

    // 16c. UTF-8 BOM at offset 0 accepted in JSON/JSONC rewriter
    const bomJson = '\uFEFF{"mcpServers":{"demo":{"command":"npx","args":["-y","@example/pkg"]}}}';
    const bomRes = rewriteBareWinMcpInJsonText(bomJson, { serverName: 'demo', runner: 'npx' });
    assert.equal(bomRes.changed, true);
    assert.ok(bomRes.text.includes('"/c", "npx", "-y"'));

    // 16d. TOML [[array_of_tables]] ends [mcp_servers.demo] AND multiline string inside section hides fake `args =`
    const tomlAoT = [
      '[mcp_servers.demo]',
      'command = "npx"',
      'notes = """',
      'args = ["fake"]',
      '"""',
      '[[other_items]]',
      'args = ["real-other"]',
      '',
    ].join('\n');
    const aotRes = rewriteBareWinMcpInTomlText(tomlAoT, { serverName: 'demo', runner: 'npx' });
    assert.equal(aotRes.changed, true, aotRes.error || '');
    assert.ok(aotRes.text.includes('args = ["/c", "npx"]'), `Expected new args in demo section: ${aotRes.text}`);
    assert.ok(aotRes.text.includes('[[other_items]]\nargs = ["real-other"]'), 'Array-of-tables args must remain untouched');

    // 16e. Partially-escaped TOML Windows path ("C:\\Users\alice\\bin") still repairs remaining unescaped backslashes
    const escOk = escapeUnescapedWindowsBackslashesInToml('path = "C:\\\\Users\\alice\\\\bin"\n');
    assert.equal(escOk.changed, true);
    assert.equal(escOk.text, 'path = "C:\\\\Users\\\\alice\\\\bin"\n');
    const alreadyEscaped = escapeUnescapedWindowsBackslashesInToml('path = "C:\\\\Users\\\\alice\\\\bin"\n');
    assert.equal(alreadyEscaped.changed, false);

    // 16f. Dynamic %JAVA_HOME%\bin preserved alongside literal expanded path
    const cleanedDyn = computeCleanedUserPath('C:\\Java\\bin;%JAVA_HOME%\\bin;C:\\Missing\\bin', {
      platform: 'win32',
      env: { JAVA_HOME: 'C:\\Java' },
      statFn: (p) => (p.toLowerCase() === 'c:\\java\\bin' || p.toLowerCase() === 'c:\\' ? { isDirectory: () => true } : null),
    });
    assert.equal(cleanedDyn.changed, true);
    assert.deepEqual(cleanedDyn.keptEntries, ['C:\\Java\\bin', '%JAVA_HOME%\\bin']);
    assert.deepEqual(cleanedDyn.removedDead, ['C:\\Missing\\bin']);

    // 16g. Workspace-scoped hook-crlf outside opts.cwd refused; duplicate hook-crlf events deduped in planDoctorFixes
    const wsDir = path.join(tmp, 'ws');
    const outsideHook = path.join(tmp, 'outside.sh');
    const insideHook = path.join(wsDir, 'hook.sh');
    fs.mkdirSync(wsDir, { recursive: true });
    fs.writeFileSync(outsideHook, '#!/bin/sh\r\necho hi\r\n', 'utf8');
    fs.writeFileSync(insideHook, '#!/bin/sh\r\necho ok\r\n', 'utf8');
    const outPlan = await planDoctorFix(
      { kind: 'hook-crlf', path: outsideHook, scope: 'workspace' },
      { cwd: wsDir }
    );
    assert.equal(outPlan.ok, false);
    assert.match(outPlan.error || '', /outside trusted root/i);

    const bundle = await planDoctorFixes(
      {
        items: [
          { kind: 'hook-crlf', key: 'hook-crlf:e1', path: insideHook, scope: 'workspace', title: 'Hook E1' },
          { kind: 'hook-crlf', key: 'hook-crlf:e2', path: insideHook, scope: 'workspace', title: 'Hook E2' },
          { kind: 'toolchain', key: 'tc:uv', title: 'Missing uv', toolchain: { name: 'uv' } },
          { kind: 'toolchain', key: 'tc:uvx', title: 'Missing uvx', toolchain: { name: 'uvx' } },
        ],
      },
      { cwd: wsDir, platform: 'win32', registry: { utilities: [], lsps: [] }, resolveInstallerCommand: (cmd) => ({ ok: cmd === 'winget' }) }
    );
    assert.equal(bundle.tier1.filter((p) => p.kind === 'hook-crlf').length, 1, 'Duplicate hook-crlf events must dedupe to 1 plan');
    assert.equal(bundle.tier2.filter((p) => p.kind === 'toolchain').length, 1, 'Identical uv+uvx installer commands must coalesce to 1 plan');

    // 16h. Codex turn-diffs preview accurately reports manifest-only backup coverage
    const refsDir = path.join(tmp, '.git', 'refs', 'codex', 'turn-diffs');
    fs.mkdirSync(refsDir, { recursive: true });
    const oldRef = path.join(refsDir, 'old-ref');
    fs.writeFileSync(oldRef, 'a'.repeat(40) + '\n', 'utf8');
    const oldSec = Math.floor((Date.now() - 45 * 86400 * 1000) / 1000);
    fs.utimesSync(oldRef, oldSec, oldSec);
    const tdPlan = await planDoctorFix(
      { kind: 'state-bloat', harness: 'codex', path: refsDir, stateBloat: { id: 'turn-diffs', harnessId: 'codex', path: refsDir } },
      { cwd: tmp, retentionDays: 30, minKeep: 0 }
    );
    assert.equal(tdPlan.status, 'planned');
    assert.ok(tdPlan.previewLines.some((l) => /Manifest-only/i.test(l)));
    assert.ok(tdPlan.warnings.some((w) => /manifest-only/i.test(w)));
  } finally {
    rmTemp(tmp);
  }
});

test('#633 CLI previews and applies a project JSON repair through --cwd', async () => {
  const root = makeTempDir();
  try {
    const { env } = createIsolatedEnv(root, { HM_OFFLINE: '1' });
    const project = path.join(root, 'workspace');
    fs.mkdirSync(project);
    const file = path.join(project, '.mcp.json');
    const original = '{"mcpServers":{},}\n';
    fs.writeFileSync(file, original);
    const run = async (...flags) => {
      const res = await runCli(['doctor', '--cwd', project, '--fix', 'config-syntax', '--json', ...flags], env, { cwd: root });
      assert.equal(res.status, 0, res.stderr || res.stdout);
      return JSON.parse(res.stdout);
    };
    assert.equal((await run('--dry-run', '--safe-only')).planned.length, 0);
    const preview = (await run('--dry-run')).planned;
    assert.equal(preview.length, 1);
    assert.equal(preview[0].fixTier, 'confirm-with-diff');
    assert.ok(preview[0].diff);
    assert.equal(fs.readFileSync(file, 'utf8'), original);
    const applied = (await run('--yes')).applied;
    assert.equal(applied.length, 1);
    assert.ok(applied[0].backupId);
    assert.equal(fs.readFileSync(file, 'utf8'), '{"mcpServers":{}}\n');
    assert.deepEqual((await run('--dry-run')).planned, []);
  } finally {
    rmTemp(root);
  }
});
