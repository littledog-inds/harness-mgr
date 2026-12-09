import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

import {
  DEFAULT_STATE_BLOAT_WARN_BYTES,
  DEFAULT_STATE_BLOAT_ERROR_BYTES,
  MAX_CONFIG_VALIDATION_BYTES,
  checkCacheAndLocks,
  checkConfigSecurity,
  validateConfigSyntax,
  runDoctorDiagnostics,
  buildDoctorReport,
} from '../src/doctor.js';
import {
  DOCTOR_FILTERS,
  filterDoctorItemsByCategory,
  buildDoctorMasterPanel,
  buildDoctorInspectorPanel,
} from '../src/tui/doctor.js';
import { stripAnsi } from '../src/ansi.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');

// #271: src/doctor.js is a thin barrel; source contracts cover the barrel plus every src/doctor/* submodule.
function readDoctorSources() {
  const doctorDir = path.join(REPO_ROOT, 'src', 'doctor');
  const files = fs
    .readdirSync(doctorDir)
    .filter((name) => name.endsWith('.js'))
    .sort()
    .map((name) => path.join(doctorDir, name));
  return [path.join(REPO_ROOT, 'src', 'doctor.js'), ...files].map((file) => fs.readFileSync(file, 'utf8')).join('\n');
}

function makeTempSandbox(prefix = 'hm-doc-157-158-') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const homeDir = path.join(root, 'home');
  const cwd = path.join(root, 'workspace');
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(cwd, { recursive: true });
  return { root, homeDir, cwd };
}

function writeFileEnsure(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, 'utf8');
}

function writeBytesEnsure(filePath, sizeBytes) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, Buffer.alloc(sizeBytes, 0x61));
}

// ═════════════════════════════════════════════════════════════════════════════
// #157 — Multi-GB harness state bloat probes (checkCacheAndLocks)
// ═════════════════════════════════════════════════════════════════════════════

test('#157: detects bloated Claude, Codex, OpenCode (db+wal+shm), and Gemini state dirs with warn/error severity', (t) => {
  const { root, homeDir, cwd } = makeTempSandbox('hm-157-bloat-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  // Default constants sanity check
  assert.equal(DEFAULT_STATE_BLOAT_WARN_BYTES, 500 * 1024 * 1024);
  assert.equal(DEFAULT_STATE_BLOAT_ERROR_BYTES, 2 * 1024 * 1024 * 1024);

  // Use small byte thresholds (1000 warn / 4000 error) so test runs instantaneously
  writeBytesEnsure(path.join(homeDir, '.claude', 'file-history', 'snap1.bin'), 1500);
  writeBytesEnsure(path.join(homeDir, '.claude', 'projects', 'projA', 'transcript.jsonl'), 4500);
  writeBytesEnsure(path.join(homeDir, '.claude', 'debug', 'run.log'), 1200);
  writeBytesEnsure(path.join(homeDir, '.codex', 'sessions', '2026', 'rollout.jsonl'), 1300);
  // OpenCode SQLite DB + WAL + SHM combined exceed threshold (600 + 600 + 100 = 1300 > 1000)
  writeBytesEnsure(path.join(homeDir, '.local', 'share', 'opencode', 'opencode.db'), 600);
  writeBytesEnsure(path.join(homeDir, '.local', 'share', 'opencode', 'opencode.db-wal'), 600);
  writeBytesEnsure(path.join(homeDir, '.local', 'share', 'opencode', 'opencode.db-shm'), 100);
  // Gemini / Antigravity tmp
  writeBytesEnsure(path.join(homeDir, '.gemini', 'tmp', 'cache.bin'), 1100);

  // Codex workspace .git/refs/codex/turn-diffs ref count bloat
  const refsDir = path.join(cwd, '.git', 'refs', 'codex', 'turn-diffs');
  for (let i = 0; i < 6; i++) {
    writeFileEnsure(path.join(refsDir, `ref-${i}`), '0123456789abcdef0123456789abcdef01234567\n');
  }

  const res = checkCacheAndLocks([], {
    homeDir,
    cwd,
    stateBloatThresholdBytes: 1000,
    stateBloatErrorBytes: 4000,
    codexTurnDiffRefThreshold: 5,
  });

  const bloatItems = res.items.filter((it) => it.kind === 'state-bloat');
  assert.equal(bloatItems.length, 7, `Expected 7 state-bloat items, got ${bloatItems.length}`);

  const byKey = new Map(bloatItems.map((it) => [it.key, it]));
  assert.equal(byKey.get('state-bloat:claude:file-history')?.severity, 'warn');
  assert.equal(byKey.get('state-bloat:claude:projects')?.severity, 'error');
  assert.equal(byKey.get('state-bloat:claude:debug')?.severity, 'warn');
  assert.equal(byKey.get('state-bloat:codex:sessions')?.severity, 'warn');
  assert.equal(byKey.get('state-bloat:opencode:db')?.severity, 'warn');
  assert.equal(byKey.get('state-bloat:opencode:db')?.sizeBytes, 1300);
  assert.equal(byKey.get('state-bloat:gemini:tmp')?.severity, 'warn');
  assert.equal(byKey.get('state-bloat:codex:turn-diffs')?.severity, 'warn');

  // Verify safe harness-specific remediation guidance and NO auto-delete actions
  assert.match(byKey.get('state-bloat:opencode:db').detail, /sqlite3.*VACUUM/i);
  assert.match(byKey.get('state-bloat:claude:projects').detail, /transcript/i);
  assert.match(byKey.get('state-bloat:codex:turn-diffs').detail, /turn-diffs|update-ref|prune/i);
  for (const it of bloatItems) {
    assert.equal((it.actions || []).includes('prune-cache'), false, 'State bloat must never offer auto-prune/delete');
    assert.equal((it.actions || []).includes('clean-artifact'), false, 'State bloat must never auto-delete');
  }
});

test('#157: skips below-threshold state dirs, never reads live home when homeDir omitted, and rejects symlinks', (t) => {
  const { root, homeDir, cwd } = makeTempSandbox('hm-157-safe-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  // Below threshold files
  writeBytesEnsure(path.join(homeDir, '.claude', 'debug', 'small.log'), 100);
  writeBytesEnsure(path.join(homeDir, '.local', 'share', 'opencode', 'opencode.db'), 100);

  // External large directory pointed to via symlink inside ~/.gemini/tmp or as ~/.claude/file-history
  const outsideDir = path.join(root, 'outside-big');
  writeBytesEnsure(path.join(outsideDir, 'huge.bin'), 5000);
  fs.mkdirSync(path.join(homeDir, '.claude'), { recursive: true });
  fs.mkdirSync(path.join(homeDir, '.gemini', 'tmp'), { recursive: true });

  let symDirCreated = false;
  try {
    fs.symlinkSync(
      outsideDir,
      path.join(homeDir, '.claude', 'file-history'),
      process.platform === 'win32' ? 'junction' : 'dir'
    );
    fs.symlinkSync(
      outsideDir,
      path.join(homeDir, '.gemini', 'tmp', 'escaped'),
      process.platform === 'win32' ? 'junction' : 'dir'
    );
    symDirCreated = true;
  } catch (err) {
    if (err?.code !== 'EPERM' && err?.code !== 'EACCES') throw err;
  }

  const res = checkCacheAndLocks([], {
    homeDir,
    cwd,
    stateBloatThresholdBytes: 1000,
  });

  assert.equal(res.items.filter((it) => it.kind === 'state-bloat').length, 0);
  if (symDirCreated) {
    assert.equal(
      res.items.some((it) => it.key === 'state-bloat:claude:file-history' || it.key === 'state-bloat:gemini:tmp'),
      false,
      'Symlinks/junctions must never be followed during state bloat probes'
    );
  }

  // Omitted homeDir must NOT probe live user home
  const noHome = checkCacheAndLocks([], { stateBloatThresholdBytes: 1 });
  assert.equal(noHome.items.filter((it) => it.kind === 'state-bloat').length, 0);
});

// ═════════════════════════════════════════════════════════════════════════════
// #158 — Project-scoped config syntax validation
// ═════════════════════════════════════════════════════════════════════════════

test('#158: validates project-scoped harness configs in cwd and honors cwd: null opt-out', (t) => {
  const { root, homeDir, cwd } = makeTempSandbox('hm-158-proj-syntax-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const sentinel = 'do-not-leak-project-sentinel-777';
  writeFileEnsure(path.join(cwd, '.mcp.json'), `{"mcpServers": {"a": "${sentinel}", }\n`);
  writeFileEnsure(path.join(cwd, '.claude', 'settings.json'), '{"permissions": {"allow": ["Bash(npm test)"]}}\n');
  writeFileEnsure(path.join(cwd, '.claude', 'settings.local.json'), '{broken json\n');
  writeFileEnsure(path.join(cwd, '.gemini', 'settings.json'), '{"theme": "dark"}\n');
  writeFileEnsure(path.join(cwd, 'opencode.json'), '// valid jsonc\n{"model": "x",}\n');
  writeFileEnsure(path.join(cwd, '.codex', 'config.toml'), 'approval_policy = "on-request"\n[broken\n');

  const res = validateConfigSyntax({ homeDir, cwd });
  const byRel = new Map(res.map((r) => [path.relative(cwd, r.filePath).replace(/\\/g, '/'), r]));

  assert.equal(byRel.get('.mcp.json')?.valid, false);
  assert.equal(byRel.get('.mcp.json')?.scope, 'project');
  assert.equal(String(byRel.get('.mcp.json')?.errorMessage || '').includes(sentinel), false);
  assert.equal(byRel.get('.claude/settings.json')?.valid, true);
  assert.equal(byRel.get('.claude/settings.local.json')?.valid, false);
  assert.equal(byRel.get('.gemini/settings.json')?.valid, true);
  assert.equal(byRel.get('opencode.json')?.valid, true);
  assert.equal(byRel.get('.codex/config.toml')?.valid, false);

  // Oversized project config is skipped cleanly
  writeFileEnsure(
    path.join(cwd, '.gemini', 'settings.json'),
    `{"pad":"${'x'.repeat(MAX_CONFIG_VALIDATION_BYTES + 256)}"}`
  );
  const resOver = validateConfigSyntax({ homeDir, cwd });
  const gemRes = resOver.find((r) => r.filePath === path.join(cwd, '.gemini', 'settings.json'));
  assert.equal(gemRes?.valid, null);
  assert.equal(gemRes?.status, 'skipped');

  // Explicit cwd: null skips all project configs
  const optedOut = validateConfigSyntax({ homeDir, cwd: null });
  assert.equal(optedOut.some((r) => r.scope === 'project'), false);
});

test('#158: validateConfigSyntax rejects leaf symlinks in project configs', (t) => {
  const { root, homeDir, cwd } = makeTempSandbox('hm-158-sym-cfg-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const outsideTarget = path.join(root, 'outside.json');
  writeFileEnsure(outsideTarget, '{invalid');
  let symOk = false;
  try {
    fs.symlinkSync(outsideTarget, path.join(cwd, '.mcp.json'), 'file');
    symOk = true;
  } catch (err) {
    if (err?.code !== 'EPERM' && err?.code !== 'EACCES') throw err;
  }

  if (symOk) {
    const res = validateConfigSyntax({ homeDir, cwd });
    assert.equal(
      res.some((r) => r.filePath === path.join(cwd, '.mcp.json')),
      false,
      'Leaf symlinked project config must not be read'
    );
  }
});

// ═════════════════════════════════════════════════════════════════════════════
// #158 — Zero-leak plaintext secret detection
// ═════════════════════════════════════════════════════════════════════════════

test('#158: detects hardcoded plaintext secrets across global & project configs with zero secret leakage', (t) => {
  const { root, homeDir, cwd } = makeTempSandbox('hm-158-secrets-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  // Construct synthetic tokens via concatenation so Gitleaks stays clean
  const tokAnt = ['sk', 'ant', 'FakeAnthropicTestToken0123456789'].join('-');
  const tokProj = ['sk', 'proj', 'FakeOpenAiProjToken0123456789'].join('-');
  const tokSk = ['sk', 'FakeGenericOpenAiSecret0123456789'].join('-');
  const tokAiza = ['AIza', 'FakeGoogleApiKeyTest0123456789ab'].join('');
  const tokGhp = ['ghp', 'FakeGitHubClassicToken0123456789'].join('_');
  const tokGhPat = ['github', 'pat', 'FakeFineGrainedPat0123456789abcd'].join('_');
  const tokBearer = ['hardcoded', 'bearer', 'token', '0000111122223333'].join('_');
  const authCanary = ['sk', 'ant', 'ProtectedAuthFileNeverScan012345'].join('-');

  writeFileEnsure(
    path.join(cwd, '.mcp.json'),
    JSON.stringify(
      {
        mcpServers: {
          demo: {
            command: 'node',
            args: ['server.js'],
            env: {
              ANTHROPIC_API_KEY: tokAnt,
              OPENAI_API_KEY: tokProj,
              LEGACY_KEY: tokSk,
              GEMINI_KEY: tokAiza,
              GH_CLASSIC: tokGhp,
              GH_FINE: tokGhPat,
              SAFE_INTERP: '${MY_API_KEY}',
            },
            headers: {
              Authorization: `Bearer ${tokBearer}`,
              SafeAuth: 'Bearer ${API_TOKEN}',
              SafeEnvSyntax: 'Bearer {env:API_TOKEN}',
            },
          },
        },
      },
      null,
      2
    )
  );

  // Protected auth file MUST be skipped by plaintext secret scanner
  writeFileEnsure(
    path.join(homeDir, '.claude', '.credentials.json'),
    JSON.stringify({ token: authCanary })
  );

  const sec = checkConfigSecurity({ homeDir, cwd, platform: 'win32' });
  const secretItems = sec.items.filter((it) => it.kind === 'config-secret');

  // 7 hardcoded secrets in .mcp.json; SafeAuth / SafeEnvSyntax / .credentials.json skipped
  assert.equal(secretItems.length, 7, `Expected 7 config-secret items, got ${secretItems.length}`);
  for (const it of secretItems) {
    assert.equal(it.severity, 'error');
    assert.match(it.detail, /\$\{[A-Z0-9_]+\}/);
    assert.match(it.detail, /line \d+/i);
    assert.equal(it.path, path.join(cwd, '.mcp.json'));
  }

  // Verify ZERO leakage in structured result AND Markdown report
  const allSecrets = [tokAnt, tokProj, tokSk, tokAiza, tokGhp, tokGhPat, tokBearer, authCanary];
  const serialized = JSON.stringify(sec);
  for (const s of allSecrets) {
    assert.equal(serialized.includes(s), false, 'Secret value must NEVER appear in checkConfigSecurity output');
  }

  const diag = runDoctorDiagnostics({
    homeDir,
    cwd,
    platform: 'win32',
    pathEnv: '',
    env: {},
  });
  const report = buildDoctorReport({
    appVersion: '2.6.1',
    platform: 'win32',
    arch: 'x64',
    nodeVersion: 'v22.0.0',
    homeDir,
    diagnostics: diag,
  });
  assert.ok(report.includes('config-secret'));
  for (const s of allSecrets) {
    assert.equal(report.includes(s), false, 'Secret value must NEVER appear in buildDoctorReport output');
  }
});

// ═════════════════════════════════════════════════════════════════════════════
// #158 — Risky workspace approval detection
// ═════════════════════════════════════════════════════════════════════════════

test('#158: flags risky workspace approvals (Bash(*), bypassPermissions, Codex never/danger-full-access) as warn', (t) => {
  const { root, homeDir, cwd } = makeTempSandbox('hm-158-approvals-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  writeFileEnsure(
    path.join(cwd, '.claude', 'settings.json'),
    JSON.stringify({
      permissions: {
        allow: ['Bash(*)', 'Read'],
        defaultMode: 'bypassPermissions',
      },
    })
  );
  writeFileEnsure(
    path.join(cwd, '.claude', 'settings.local.json'),
    JSON.stringify({
      'dangerously-skip-permissions': true,
    })
  );
  writeFileEnsure(
    path.join(cwd, '.codex', 'config.toml'),
    [
      'approval_policy = "never"',
      'sandbox_mode = "danger-full-access"',
    ].join('\n')
  );

  const sec = checkConfigSecurity({ homeDir, cwd, platform: 'win32' });
  const approvals = sec.items.filter((it) => it.kind === 'workspace-approval');

  assert.equal(approvals.length, 5, `Expected 5 workspace-approval warnings, got ${approvals.length}`);
  for (const it of approvals) {
    assert.equal(it.severity, 'warn');
    assert.match(it.detail, /cloned|shared/i);
  }
  assert.ok(approvals.some((it) => it.approvalKind === 'claude-bash-wildcard'));
  assert.ok(approvals.some((it) => it.approvalKind === 'claude-bypass-permissions'));
  assert.ok(approvals.some((it) => it.approvalKind === 'codex-approval-never'));
  assert.ok(approvals.some((it) => it.approvalKind === 'codex-sandbox-full-access'));

  // Explicit cwd: null skips workspace approval checks
  const optedOut = checkConfigSecurity({ homeDir, cwd: null, platform: 'win32' });
  assert.equal(optedOut.items.filter((it) => it.kind === 'workspace-approval').length, 0);

  // When cwd === homeDir, global personal settings must NOT be flagged as cloned-repo workspace approvals
  writeFileEnsure(
    path.join(homeDir, '.claude', 'settings.json'),
    JSON.stringify({ permissions: { allow: ['Bash(*)'] } })
  );
  const sameAsHome = checkConfigSecurity({ homeDir, cwd: homeDir, platform: 'win32' });
  assert.equal(sameAsHome.items.filter((it) => it.kind === 'workspace-approval').length, 0);
});

test('#158: does not flag safe scoped workspace approvals', (t) => {
  const { root, homeDir, cwd } = makeTempSandbox('hm-158-safe-approvals-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  writeFileEnsure(
    path.join(cwd, '.claude', 'settings.json'),
    JSON.stringify({
      permissions: {
        allow: ['Bash(npm test)', 'Read'],
        defaultMode: 'default',
      },
    })
  );
  writeFileEnsure(
    path.join(cwd, '.codex', 'config.toml'),
    ['approval_policy = "on-request"', 'sandbox_mode = "workspace-write"'].join('\n')
  );

  const sec = checkConfigSecurity({ homeDir, cwd, platform: 'win32' });
  assert.equal(sec.items.filter((it) => it.kind === 'workspace-approval').length, 0);
});

// ═════════════════════════════════════════════════════════════════════════════
// #158 — POSIX credential file mode check (no symlink follow, never reads file)
// ═════════════════════════════════════════════════════════════════════════════

test('#158: warns on overly permissive POSIX credential file modes via safe lstat without reading content', (t) => {
  const { root, homeDir } = makeTempSandbox('hm-158-perms-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const canary = 'CREDENTIAL_CANARY_NEVER_READ_999';
  const claudeCreds = path.join(homeDir, '.claude', '.credentials.json');
  const geminiTokens = path.join(homeDir, '.gemini', 'tokens.json');
  const geminiOauth = path.join(homeDir, '.gemini', 'oauth_creds.json');
  const codexAuth = path.join(homeDir, '.codex', 'auth.json');
  const opencodeAuth = path.join(homeDir, '.local', 'share', 'opencode', 'auth.json');
  const hmCfg = path.join(homeDir, '.config', 'harness-manager', 'config.json');

  for (const p of [claudeCreds, geminiTokens, geminiOauth, codexAuth, opencodeAuth, hmCfg]) {
    writeFileEnsure(p, JSON.stringify({ canary }));
  }

  // Mock lstatSync so POSIX mode logic is deterministically tested across Windows/macOS/Linux
  const modeByPath = new Map([
    [claudeCreds, { isSymbolicLink: () => false, isFile: () => true, mode: 0o100644 }],
    [geminiTokens, { isSymbolicLink: () => false, isFile: () => true, mode: 0o100600 }], // safe -> no warn
    [geminiOauth, { isSymbolicLink: () => true, isFile: () => false, mode: 0o120777 }], // symlink -> ignored
    [codexAuth, { isSymbolicLink: () => false, isFile: () => true, mode: 0o100640 }],
    [opencodeAuth, { isSymbolicLink: () => false, isFile: () => true, mode: 0o100666 }],
    [hmCfg, { isSymbolicLink: () => false, isFile: () => true, mode: 0o100644 }],
  ]);
  const mockLstat = (p) => {
    const entry = modeByPath.get(p);
    if (!entry) {
      const err = new Error('ENOENT');
      err.code = 'ENOENT';
      throw err;
    }
    return entry;
  };

  const posixRes = checkConfigSecurity({
    homeDir,
    cwd: null,
    platform: 'linux',
    lstatSync: mockLstat,
  });
  const permItems = posixRes.items.filter((it) => it.kind === 'auth-perms');
  assert.equal(permItems.length, 4, `Expected 4 auth-perms warnings, got ${permItems.length}`);
  for (const it of permItems) {
    assert.equal(it.severity, 'warn');
    assert.match(it.detail, /chmod 600/);
    assert.deepEqual(it.actions, [], 'Auth permission warnings must never expose preview/open actions');
  }
  assert.equal(permItems.some((it) => it.path === geminiTokens), false, 'Mode 600 must not warn');
  assert.equal(permItems.some((it) => it.path === geminiOauth), false, 'Symlink must not be followed/warned');
  assert.equal(JSON.stringify(posixRes).includes(canary), false, 'Must NEVER read credential file contents');

  // Skipped on win32
  const winRes = checkConfigSecurity({
    homeDir,
    cwd: null,
    platform: 'win32',
    lstatSync: mockLstat,
  });
  assert.equal(winRes.items.filter((it) => it.kind === 'auth-perms').length, 0);
});

// ═════════════════════════════════════════════════════════════════════════════
// CLI & TUI Wiring (#157 + #158)
// ═════════════════════════════════════════════════════════════════════════════

test('#157/#158: TUI Doctor category filters, master panel, and inspector render all new kinds cleanly', () => {
  assert.equal(DOCTOR_FILTERS.length, 6, 'DOCTOR_FILTERS must retain 6 categories');

  const sampleItems = [
    {
      key: 'state-bloat:opencode:db',
      kind: 'state-bloat',
      severity: 'error',
      title: 'OpenCode SQLite database bloat (2.1 GB)',
      subtitle: '2.1 GB',
      detail: 'Run sqlite3 VACUUM after closing OpenCode.',
      harness: 'opencode',
      path: '~/.local/share/opencode/opencode.db',
      sizeBytes: 2_200_000_000,
      stateBloat: { id: 'db', harnessId: 'opencode', label: 'OpenCode SQLite database', walBytes: 500_000_000 },
    },
    {
      key: 'config-secret:claude:mcp:4',
      kind: 'config-secret',
      severity: 'error',
      title: 'Plaintext Anthropic API key in .mcp.json (project)',
      subtitle: 'ANTHROPIC_API_KEY · line 4',
      detail: 'Use ${ANTHROPIC_API_KEY} interpolation instead.',
      harness: 'claude',
      path: '/repo/.mcp.json',
      secretFinding: { harness: 'claude', scope: 'project', line: 4, keyHint: 'ANTHROPIC_API_KEY', secretType: 'Anthropic API key', envHint: 'ANTHROPIC_API_KEY' },
    },
    {
      key: 'workspace-approval:claude:bash',
      kind: 'workspace-approval',
      severity: 'warn',
      title: 'Workspace Bash(*) allowlist (.claude/settings.json)',
      subtitle: 'Bash(*)',
      detail: 'Risky in cloned/shared repos.',
      harness: 'claude',
      path: '/repo/.claude/settings.json',
      approvalKind: 'claude-bash-wildcard',
    },
    {
      key: 'auth-perms:claude:creds',
      kind: 'auth-perms',
      severity: 'warn',
      title: 'Claude Code credentials permissions too open (644)',
      subtitle: 'mode 644',
      detail: 'Fix: run chmod 600 "~/.claude/.credentials.json".',
      harness: 'claude',
      path: '~/.claude/.credentials.json',
      modeOctal: '644',
    },
  ];

  assert.deepEqual(
    filterDoctorItemsByCategory(sampleItems, 'config').map((i) => i.kind),
    ['config-secret', 'workspace-approval', 'auth-perms']
  );
  assert.deepEqual(
    filterDoctorItemsByCategory(sampleItems, 'path-cache').map((i) => i.kind),
    ['state-bloat']
  );
  assert.deepEqual(
    filterDoctorItemsByCategory(sampleItems, 'errors').map((i) => i.kind),
    ['state-bloat', 'config-secret']
  );

  const state = {
    tabFilter: { doctor: 'all' },
    tabSort: { doctor: 'severity' },
    doctorDiagnostics: { items: sampleItems, summary: { errors: 2, warnings: 2, info: 0 } },
  };
  const masterPlain = stripAnsi(buildDoctorMasterPanel(state, 100, 18, {}).join('\n'));
  assert.ok(masterPlain.includes('OpenCode SQLite'));
  assert.ok(masterPlain.includes('Plaintext Anthropic'));

  for (const item of sampleItems) {
    const inspPlain = stripAnsi(buildDoctorInspectorPanel(state, item, 70, 18, null, {}).join('\n'));
    assert.ok(inspPlain.length > 0, `Inspector must render ${item.kind}`);
  }
});

test('#157/#158: CLI hm doctor, hm doctor --json, and hm doctor --report render new diagnostics without leaking secrets', (t) => {
  const { root, homeDir, cwd } = makeTempSandbox('hm-157-158-cli-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const tokAnt = ['sk', 'ant', 'CliTestSecretTokenCanary01234567'].join('-');
  writeFileEnsure(
    path.join(cwd, '.mcp.json'),
    JSON.stringify({
      mcpServers: {
        s1: { command: 'node', args: ['s.js'], env: { ANTHROPIC_API_KEY: tokAnt } },
      },
    })
  );
  writeFileEnsure(
    path.join(cwd, '.claude', 'settings.json'),
    JSON.stringify({ permissions: { allow: ['Bash(*)'] } })
  );
  writeFileEnsure(path.join(cwd, '.codex', 'config.toml'), 'approval_policy = "never"\n');

  const binPath = path.join(REPO_ROOT, 'bin', 'hm.js');
  const cliEnv = {
    ...process.env,
    HOME: homeDir,
    USERPROFILE: homeDir,
    LOCALAPPDATA: path.join(homeDir, 'AppData', 'Local'),
    APPDATA: path.join(homeDir, 'AppData', 'Roaming'),
    XDG_CONFIG_HOME: path.join(homeDir, '.config'),
    XDG_DATA_HOME: path.join(homeDir, '.local', 'share'),
    XDG_CACHE_HOME: path.join(homeDir, '.cache'),
    PATH: '',
    Path: '',
    NO_COLOR: '1',
  };

  const humanOut = execFileSync(process.execPath, [binPath, 'doctor'], {
    cwd,
    env: cliEnv,
    encoding: 'utf8',
    windowsHide: true,
  });
  assert.match(humanOut, /\[SECRET\]/);
  assert.match(humanOut, /\[SECURITY\]/);
  assert.equal(humanOut.includes(tokAnt), false, 'CLI human output must NEVER leak secret');

  const jsonRaw = execFileSync(process.execPath, [binPath, 'doctor', '--json'], {
    cwd,
    env: cliEnv,
    encoding: 'utf8',
    windowsHide: true,
  });
  assert.equal(jsonRaw.includes(tokAnt), false, 'CLI JSON output must NEVER leak secret');
  const parsed = JSON.parse(jsonRaw);
  assert.ok(parsed.items.some((it) => it.kind === 'config-secret'));
  assert.ok(parsed.items.some((it) => it.kind === 'workspace-approval'));

  const reportOut = execFileSync(process.execPath, [binPath, 'doctor', '--report'], {
    cwd,
    env: cliEnv,
    encoding: 'utf8',
    windowsHide: true,
  });
  assert.equal(reportOut.includes(tokAnt), false, 'CLI report output must NEVER leak secret');
  assert.ok(reportOut.includes('config-secret'));
  assert.ok(reportOut.includes('workspace-approval'));
});

// ═════════════════════════════════════════════════════════════════════════════
// Codex Adversarial Review Regressions (#157 + #158 — 14 confirmed findings)
// ═════════════════════════════════════════════════════════════════════════════

test('#157 regression (items 1, 4, 5): no git gc --prune=now, bounded opendirSync without off-by-one, and capped state scans surface as info', (t) => {
  const { root, homeDir, cwd } = makeTempSandbox('hm-157-reg-cap-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  // 1. Codex turn-diffs bloat: must never recommend git gc --prune=now
  const refsDir = path.join(cwd, '.git', 'refs', 'codex', 'turn-diffs');
  for (let i = 0; i < 6; i++) {
    writeFileEnsure(path.join(refsDir, `ref-${i}`), '0123456789abcdef0123456789abcdef01234567\n');
  }
  const refBloat = checkCacheAndLocks([], {
    homeDir,
    cwd,
    codexTurnDiffRefThreshold: 5,
  });
  const refItem = refBloat.items.find((it) => it.key === 'state-bloat:codex:turn-diffs');
  assert.ok(refItem, 'Expected turn-diffs bloat item');
  assert.match(refItem.detail, /git update-ref -d/i);
  assert.match(refItem.detail, /ordinary `git gc`/i);
  assert.equal(/--prune=now/i.test(refItem.detail), false, 'Must NEVER recommend git gc --prune=now');

  // 2. Exact maxEntries boundary (4 files, maxEntries = 4, below byte threshold) -> NOT truncated
  const debugDir = path.join(homeDir, '.claude', 'debug');
  for (let i = 0; i < 4; i++) {
    writeBytesEnsure(path.join(debugDir, `f-${i}.log`), 10);
  }
  const exactRes = checkCacheAndLocks([], {
    homeDir,
    cwd: null,
    stateBloatThresholdBytes: 10000,
    stateProbeMaxEntries: 4,
  });
  assert.equal(
    exactRes.items.some((it) => it.key === 'state-bloat:claude:debug'),
    false,
    'Exact maxEntries count with no extra entries must not falsely report truncation'
  );

  // 3. Exceeding maxEntries (5 files > maxEntries = 4) while still below byte threshold -> surfaced as info scan-capped
  writeBytesEnsure(path.join(debugDir, 'f-4.log'), 10);
  const cappedRes = checkCacheAndLocks([], {
    homeDir,
    cwd,
    stateBloatThresholdBytes: 10000,
    codexTurnDiffRefThreshold: 100,
    stateProbeMaxEntries: 4,
  });
  const cappedDebug = cappedRes.items.find((it) => it.key === 'state-bloat:claude:debug');
  assert.ok(cappedDebug, 'Truncated state dir scan below threshold must be surfaced');
  assert.equal(cappedDebug.severity, 'info');
  assert.equal(cappedDebug.stateBloat?.truncated, true);
  assert.equal(cappedDebug.stateBloat?.exceededThreshold, false);
  assert.match(cappedDebug.title, /scan capped/i);
  assert.match(cappedDebug.subtitle, /\(capped\)/i);

  const cappedRefs = cappedRes.items.find((it) => it.key === 'state-bloat:codex:turn-diffs');
  assert.ok(cappedRefs, 'Truncated turn-diffs ref scan below threshold must be surfaced');
  assert.equal(cappedRefs.severity, 'info');
  assert.equal(cappedRefs.stateBloat?.truncated, true);
  assert.equal(cappedRefs.stateBloat?.exceededThreshold, false);
  assert.equal(/--prune=now/i.test(cappedRefs.detail), false, 'Capped turn-diffs detail must not recommend --prune=now');

  // Verify TUI inspector renders info-level capped state-bloat item cleanly
  const state = {
    tabFilter: { doctor: 'all' },
    tabSort: { doctor: 'severity' },
    doctorDiagnostics: { items: [cappedDebug], summary: { errors: 0, warnings: 0, info: 1 } },
  };
  const insp = stripAnsi(buildDoctorInspectorPanel(state, cappedDebug, 72, 16, null, {}).join('\n'));
  assert.match(insp, /scan capped/i);

  // Source contract: state probe uses opendirSync + closeSync (never readdirSync in src/doctor.js)
  const doctorSrc = readDoctorSources();
  assert.ok(
    doctorSrc.includes('fs.opendirSync') && doctorSrc.includes('opendirSync(dir)'),
    'State probe must use fs.opendirSync'
  );
  assert.ok(doctorSrc.includes('dirHandle.closeSync()'), 'State probe must close opendir handle in finally');
  assert.equal(/\breaddirSync\b/.test(doctorSrc), false, 'src/doctor.js must not use unbounded readdirSync');
});

test('#157 regression (items 6, 7, 8): OpenCode XDG_DATA_HOME, regular-DB VACUUM gate, orphaned sidecars & shell-safe command templates', (t) => {
  const { root, homeDir } = makeTempSandbox('hm-157-reg-opencode-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  // 1. Orphaned -wal / -shm without opencode.db -> must NOT suggest sqlite3 VACUUM
  const xdgOrphan = path.join(root, 'xdg-orphan');
  writeBytesEnsure(path.join(xdgOrphan, 'opencode', 'opencode.db-wal'), 1500);
  writeBytesEnsure(path.join(xdgOrphan, 'opencode', 'opencode.db-shm'), 200);
  const orphanRes = checkCacheAndLocks([], {
    homeDir,
    cwd: null,
    env: { XDG_DATA_HOME: xdgOrphan },
    stateBloatThresholdBytes: 1000,
  });
  const orphanItem = orphanRes.items.find((it) => it.key === 'state-bloat:opencode:db');
  assert.ok(orphanItem, 'Expected orphaned OpenCode sidecar finding via env.XDG_DATA_HOME');
  assert.equal(orphanItem.stateBloat?.hasRegularDb, false);
  assert.equal(orphanItem.stateBloat?.dbIsSymlink, false);
  assert.match(orphanItem.title, /sidecars/i);
  assert.equal(/sqlite3|VACUUM/i.test(orphanItem.detail), false, 'Must NOT suggest sqlite3 VACUUM when opencode.db is missing');

  // 2. Symlinked opencode.db + large regular -wal -> must NOT suggest sqlite3 VACUUM
  const xdgSym = path.join(root, 'xdg-sym');
  const outsideDb = path.join(root, 'outside.db');
  writeBytesEnsure(outsideDb, 5000);
  writeBytesEnsure(path.join(xdgSym, 'opencode', 'opencode.db-wal'), 1500);
  let symCreated = false;
  try {
    fs.symlinkSync(outsideDb, path.join(xdgSym, 'opencode', 'opencode.db'), 'file');
    symCreated = true;
  } catch (err) {
    if (err?.code !== 'EPERM' && err?.code !== 'EACCES') throw err;
  }
  if (symCreated) {
    const symRes = checkCacheAndLocks([], {
      homeDir,
      cwd: null,
      env: { XDG_DATA_HOME: xdgSym },
      stateBloatThresholdBytes: 1000,
    });
    const symItem = symRes.items.find((it) => it.key === 'state-bloat:opencode:db');
    assert.ok(symItem, 'Expected orphaned sidecar finding when opencode.db is a symlink');
    assert.equal(symItem.stateBloat?.hasRegularDb, false);
    assert.equal(symItem.stateBloat?.dbIsSymlink, true);
    assert.match(symItem.detail, /symlink/i);
    assert.equal(/sqlite3|VACUUM/i.test(symItem.detail), false, 'Must NOT suggest sqlite3 VACUUM when opencode.db is a symlink');
  }

  // 3. Regular opencode.db in a directory with shell metacharacters -> command template never double-quotes raw path
  const xdgMetachar = path.join(root, "xdg o'brien $HOME");
  writeBytesEnsure(path.join(xdgMetachar, 'opencode', 'opencode.db'), 1500);
  const regularRes = checkCacheAndLocks([], {
    homeDir,
    cwd: null,
    env: { XDG_DATA_HOME: xdgMetachar },
    stateBloatThresholdBytes: 1000,
  });
  const regularItem = regularRes.items.find((it) => it.key === 'state-bloat:opencode:db');
  assert.ok(regularItem, 'Expected regular OpenCode DB finding');
  assert.equal(regularItem.stateBloat?.hasRegularDb, true);
  assert.match(regularItem.detail, /sqlite3 <path-to-opencode\.db> "PRAGMA wal_checkpoint\(TRUNCATE\); VACUUM;"/);
  assert.equal(
    regularItem.detail.includes(`sqlite3 "${path.join(xdgMetachar, 'opencode', 'opencode.db')}"`),
    false,
    'sqlite3 command template must never interpolate raw double-quoted path'
  );
});

test('#157/#158 regression (items 6, 9, 10): default homeDir preserves redirected XDG_DATA_HOME, APPDATA, and LOCALAPPDATA without touching real home', (t) => {
  const { root, homeDir, cwd } = makeTempSandbox('hm-157-158-reg-env-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const redirectedXdgData = path.join(root, 'redirected-xdg-data');
  const redirectedAppData = path.join(root, 'redirected-appdata');
  const redirectedLocalAppData = path.join(root, 'redirected-localappdata');

  // 1. OpenCode DB under redirected XDG_DATA_HOME
  writeBytesEnsure(path.join(redirectedXdgData, 'opencode', 'opencode.db'), 2000);
  // 2. Claude Desktop config with secret under redirected APPDATA (win32)
  const tokClaudeDesktop = ['sk', 'ant', 'RedirectedAppDataDesktop01234567'].join('-');
  writeFileEnsure(
    path.join(redirectedAppData, 'Claude', 'claude_desktop_config.json'),
    JSON.stringify({ mcpServers: { s: { env: { ANTHROPIC_API_KEY: tokClaudeDesktop } } } })
  );
  // 3. Hermes config with invalid YAML + secret under redirected LOCALAPPDATA (win32)
  const tokHermes = ['sk', 'proj', 'RedirectedLocalAppDataHermes0123'].join('-');
  writeFileEnsure(
    path.join(redirectedLocalAppData, 'hermes', 'config.yaml'),
    `model: "gpt-5"\napi_key: "${tokHermes}"\nbad: [unclosed\n`
  );

  // Run in an isolated child process where HOME/USERPROFILE point to sandbox homeDir,
  // calling runDoctorDiagnostics WITHOUT explicit homeDir so default-home env resolution is exercised.
  const doctorUrl = pathToFileURL(path.join(REPO_ROOT, 'src', 'doctor.js')).href;
  const script = `
    import { runDoctorDiagnostics } from ${JSON.stringify(doctorUrl)};
    const diag = runDoctorDiagnostics({
      cwd: null,
      platform: 'win32',
      pathEnv: '',
      stateBloatThresholdBytes: 1000,
    });
    process.stdout.write(JSON.stringify({
      keys: diag.items.map((it) => it.key),
      paths: diag.items.map((it) => ({ kind: it.kind, harness: it.harness, path: it.path })),
    }));
  `;
  const childOut = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
    cwd,
    env: {
      ...process.env,
      HOME: homeDir,
      USERPROFILE: homeDir,
      XDG_DATA_HOME: redirectedXdgData,
      APPDATA: redirectedAppData,
      LOCALAPPDATA: redirectedLocalAppData,
      PATH: '',
      Path: '',
    },
    encoding: 'utf8',
    windowsHide: true,
  });
  assert.equal(childOut.includes(tokClaudeDesktop), false, 'Must not leak Claude Desktop secret');
  assert.equal(childOut.includes(tokHermes), false, 'Must not leak Hermes secret');

  const parsed = JSON.parse(childOut);
  assert.ok(
    parsed.paths.some(
      (p) => p.kind === 'state-bloat' && p.path === path.join(redirectedXdgData, 'opencode', 'opencode.db')
    ),
    'Default homeDir must honor process.env.XDG_DATA_HOME for OpenCode DB'
  );
  assert.ok(
    parsed.paths.some(
      (p) =>
        p.kind === 'config-secret' &&
        p.harness === 'claude-desktop' &&
        p.path === path.join(redirectedAppData, 'Claude', 'claude_desktop_config.json')
    ),
    'Default homeDir must honor redirected APPDATA for Claude Desktop config'
  );
  assert.ok(
    parsed.paths.some(
      (p) =>
        p.kind === 'config-syntax' &&
        p.harness === 'hermes' &&
        p.path === path.join(redirectedLocalAppData, 'hermes', 'config.yaml')
    ),
    'Default homeDir must honor redirected LOCALAPPDATA for Hermes config syntax validation'
  );
  assert.ok(
    parsed.paths.some(
      (p) =>
        p.kind === 'config-secret' &&
        p.harness === 'hermes' &&
        p.path === path.join(redirectedLocalAppData, 'hermes', 'config.yaml')
    ),
    'Default homeDir must honor redirected LOCALAPPDATA for Hermes config secret scan'
  );

  // Verify macOS & Linux platform-specific Claude Desktop config paths match src/ecosystem/mcp.js
  const tokMac = ['sk', 'ant', 'MacDesktopConfigSecretTest012345'].join('-');
  writeFileEnsure(
    path.join(homeDir, 'Library', 'Application Support', 'Claude', 'claude_desktop_config.json'),
    JSON.stringify({ mcpServers: { s: { env: { ANTHROPIC_API_KEY: tokMac } } } })
  );
  const macSec = checkConfigSecurity({ homeDir, cwd: null, platform: 'darwin' });
  assert.ok(
    macSec.items.some(
      (it) =>
        it.kind === 'config-secret' &&
        it.harness === 'claude-desktop' &&
        it.path === path.join(homeDir, 'Library', 'Application Support', 'Claude', 'claude_desktop_config.json')
    ),
    'macOS must scan ~/Library/Application Support/Claude/claude_desktop_config.json'
  );
  assert.equal(JSON.stringify(macSec).includes(tokMac), false);

  const tokLinux = ['sk', 'ant', 'LinuxXdgDesktopSecretTest0123456'].join('-');
  const xdgCfg = path.join(root, 'xdg-cfg');
  writeFileEnsure(
    path.join(xdgCfg, 'Claude', 'claude_desktop_config.json'),
    JSON.stringify({ mcpServers: { s: { env: { ANTHROPIC_API_KEY: tokLinux } } } })
  );
  const linuxSec = checkConfigSecurity({
    homeDir,
    cwd: null,
    platform: 'linux',
    env: { XDG_CONFIG_HOME: xdgCfg },
  });
  assert.ok(
    linuxSec.items.some(
      (it) =>
        it.kind === 'config-secret' &&
        it.harness === 'claude-desktop' &&
        it.path === path.join(xdgCfg, 'Claude', 'claude_desktop_config.json')
    ),
    'Linux must scan $XDG_CONFIG_HOME/Claude/claude_desktop_config.json'
  );
  assert.equal(JSON.stringify(linuxSec).includes(tokLinux), false);
});

test('#158 regression (items 2, 12, 13): bare Bash flag, safe guidance without Bash(npm test), and TOML table/multiline scope tracking', (t) => {
  const { root, homeDir, cwd } = makeTempSandbox('hm-158-reg-approvals-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  // 1. Bare "Bash" in permissions.allow must be flagged, and detail must NOT call Bash(npm test) safe
  writeFileEnsure(
    path.join(cwd, '.claude', 'settings.json'),
    JSON.stringify({ permissions: { allow: ['Bash', 'Read'] } })
  );
  const bareRes = checkConfigSecurity({ homeDir, cwd, platform: 'win32' });
  const bareItem = bareRes.items.find((it) => it.approvalKind === 'claude-bash-wildcard');
  assert.ok(bareItem, 'Bare "Bash" in permissions.allow must be flagged');
  assert.equal(bareItem.subtitle, 'Bash');
  assert.equal(/npm test/i.test(bareItem.detail), false, 'Guidance must NOT call Bash(npm test) safe in cloned/shared repos');

  // Restricted rule Bash(git status) must NOT be flagged
  writeFileEnsure(
    path.join(cwd, '.claude', 'settings.json'),
    JSON.stringify({ permissions: { allow: ['Bash(git status)', 'Read'] } })
  );
  const restrictedRes = checkConfigSecurity({ homeDir, cwd, platform: 'win32' });
  assert.equal(
    restrictedRes.items.filter((it) => it.kind === 'workspace-approval').length,
    0,
    'Restricted Bash(git status) rule must not be flagged'
  );

  // 2. Codex TOML scope tracking: ignore multiline strings & non-approval tables like [mcp_servers.*.env]
  writeFileEnsure(
    path.join(cwd, '.codex', 'config.toml'),
    [
      'approval_policy = "on-request"',
      'developer_instructions = """',
      'approval_policy = "never"',
      'sandbox_mode = "danger-full-access"',
      '"""',
      "notes = '''",
      '[profiles.fake]',
      'approval_policy = "never"',
      "'''",
      '[mcp_servers.demo.env]',
      'approval_policy = "never"',
      'sandbox_mode = "danger-full-access"',
      '[mcp_servers.other]',
      'approval_policy = "never"',
    ].join('\n')
  );
  const tomlSafeRes = checkConfigSecurity({ homeDir, cwd, platform: 'win32' });
  assert.equal(
    tomlSafeRes.items.filter((it) => it.kind === 'workspace-approval').length,
    0,
    'approval_policy/sandbox_mode inside multiline strings or [mcp_servers.*] tables must NOT be false positives'
  );

  // Active [profiles.<name>] table MUST still be flagged
  writeFileEnsure(
    path.join(cwd, '.codex', 'config.toml'),
    [
      '[mcp_servers.demo.env]',
      'approval_policy = "never"',
      '[profiles.fast]',
      'approval_policy = "never"',
      'sandbox_mode = "danger-full-access"',
    ].join('\n')
  );
  const tomlProfileRes = checkConfigSecurity({ homeDir, cwd, platform: 'win32' });
  const profileApprovals = tomlProfileRes.items.filter((it) => it.kind === 'workspace-approval');
  assert.equal(profileApprovals.length, 2, 'Profile-level never and danger-full-access must be flagged');
  assert.ok(profileApprovals.every((it) => /Codex profile \(line \d+\)/.test(it.title)));
  assert.ok(profileApprovals.every((it) => !it.title.includes('profiles.fast') && !it.detail.includes('profiles.fast')));
});

test('#158 regression (items 3, 8, 11, 14): multi-secret single-line scan, placeholder skip, harness-specific advice, POSIX single-quoting, single-FD O_NOFOLLOW', (t) => {
  const { root, homeDir, cwd } = makeTempSandbox('hm-158-reg-sec-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  // 1. Minified single-line JSON with placeholder Bearer + literal Bearer + multiple API keys on ONE line
  const tokAnt = ['sk', 'ant', 'MinifiedLineFirstSecret012345678'].join('-');
  const tokBearer = ['minified', 'literal', 'bearer', 'token', '99887766'].join('_');
  const tokAiza = ['AIza', 'MinifiedGoogleKeyValue0123456789'].join('');

  writeFileEnsure(
    path.join(cwd, '.mcp.json'),
    JSON.stringify({
      mcpServers: {
        s1: {
          env: { KEY_ONE: tokAnt, KEY_TWO: tokAiza },
          headers: {
            SafeHeader: 'Bearer ${API_TOKEN}',
            RealHeader: `Bearer ${tokBearer}`,
          },
        },
      },
    })
  );

  // 2. Harness-specific replacement guidance: OpenCode ({env:...}) & Codex (env_vars / bearer_token_env_var)
  const tokOpenCode = ['sk', 'proj', 'OpenCodeProjectSecret01234567890'].join('-');
  writeFileEnsure(
    path.join(cwd, 'opencode.json'),
    JSON.stringify({ provider: { openai: { options: { apiKey: tokOpenCode } } } })
  );
  const tokCodex = ['ghp', 'CodexTomlSecretToken0123456789ab'].join('_');
  writeFileEnsure(
    path.join(cwd, '.codex', 'config.toml'),
    `[mcp_servers.gh.env]\nGITHUB_TOKEN = "${tokCodex}"\n`
  );

  const sec = checkConfigSecurity({ homeDir, cwd, platform: 'win32' });
  const mcpSecrets = sec.items.filter((it) => it.kind === 'config-secret' && it.path === path.join(cwd, '.mcp.json'));
  assert.equal(mcpSecrets.length, 3, 'All 3 secrets on minified single line must be caught while skipping placeholder Bearer');
  assert.equal(new Set(mcpSecrets.map((it) => it.key)).size, 3, 'Multiple findings on the same line must have distinct keys');
  assert.deepEqual(
    mcpSecrets.map((it) => it.secretFinding?.keyHint).sort(),
    ['KEY_ONE', 'KEY_TWO', 'RealHeader']
  );

  const ocSecret = sec.items.find((it) => it.kind === 'config-secret' && it.harness === 'opencode');
  assert.ok(ocSecret, 'Expected OpenCode secret finding');
  assert.match(ocSecret.detail, /\{env:OPENAI_API_KEY\}/, 'OpenCode advice must suggest {env:...} syntax');

  const codexSecret = sec.items.find((it) => it.kind === 'config-secret' && it.harness === 'codex');
  assert.ok(codexSecret, 'Expected Codex secret finding');
  assert.match(codexSecret.detail, /env_vars|bearer_token_env_var/, 'Codex advice must suggest env_vars / bearer_token_env_var');

  const allSecrets = [tokAnt, tokBearer, tokAiza, tokOpenCode, tokCodex];
  const serialized = JSON.stringify(sec);
  for (const s of allSecrets) {
    assert.equal(serialized.includes(s), false, 'Zero secret leakage across multi-match minified lines');
  }

  // 3. Per-file cap on a single minified line with >20 secrets
  const manySecrets = Array.from({ length: 25 }, (_, i) => ['sk', 'ant', `CapTestToken${String(i).padStart(2, '0')}AbCdEfGhIjKl`].join('-'));
  const capObj = Object.fromEntries(manySecrets.map((v, i) => [`K_${i}`, v]));
  writeFileEnsure(path.join(cwd, '.mcp.json'), JSON.stringify(capObj));
  const capRes = checkConfigSecurity({ homeDir, cwd, platform: 'win32' });
  const capItems = capRes.items.filter((it) => it.kind === 'config-secret' && it.path === path.join(cwd, '.mcp.json'));
  assert.equal(capItems.length, 20, 'Single-line multi-secret scan must respect per-file cap (20)');
  assert.equal(new Set(capItems.map((it) => it.key)).size, 20, 'Capped findings must have distinct keys');
  const capSerialized = JSON.stringify(capRes);
  for (const s of manySecrets) {
    assert.equal(capSerialized.includes(s), false, 'Zero secret leakage under per-file cap');
  }

  // 4. Shell-safe POSIX single-quoting in chmod 600 suggestion for paths with quotes & shell metacharacters
  const trickyHome = path.join(root, "o'brien $(id) home");
  const trickyCred = path.join(trickyHome, '.claude', '.credentials.json');
  writeFileEnsure(trickyCred, '{}');
  const permRes = checkConfigSecurity({
    homeDir: trickyHome,
    cwd: null,
    platform: 'linux',
    lstatSync: (p) => {
      if (p === trickyCred) return { isSymbolicLink: () => false, isFile: () => true, mode: 0o100644 };
      const err = new Error('ENOENT');
      err.code = 'ENOENT';
      throw err;
    },
  });
  const permItem = permRes.items.find((it) => it.kind === 'auth-perms' && it.path === trickyCred);
  assert.ok(permItem, 'Expected auth-perms warning for tricky path');
  const expectedQuoted = `'${trickyCred.replace(/'/g, "'\\''")}'`;
  assert.ok(
    permItem.detail.includes(`chmod 600 ${expectedQuoted}`),
    `Expected POSIX single-quoted chmod path, got: ${permItem.detail}`
  );
  assert.equal(permItem.detail.includes(`chmod 600 "${trickyCred}"`), false, 'Must NEVER double-quote raw path in chmod');

  // 5. Single-FD O_NOFOLLOW contract in src/doctor.js for both validateConfigSyntax & readConfigTextNoFollowSafe
  const doctorSrc = readDoctorSources();
  assert.ok(doctorSrc.includes('function openAndReadNoFollowSingleFd('));
  assert.ok(doctorSrc.includes('fs.constants.O_NOFOLLOW'));
  assert.ok(doctorSrc.includes('fs.fstatSync(fd)'));
  assert.ok(doctorSrc.includes('openAndReadNoFollowSingleFd(target.filePath, maxBytes)'));
  assert.ok(doctorSrc.includes('openAndReadNoFollowSingleFd(filePath, maxBytes)'));
});

// ═════════════════════════════════════════════════════════════════════════════
// Round 2 Codex Adversarial Review Regressions (12 confirmed findings)
// ═════════════════════════════════════════════════════════════════════════════

test('Round 2 (finding 1): Base64-padded Bearer token on TOML line never leaks into keyHint, title, or detail', (t) => {
  const { root, homeDir, cwd } = makeTempSandbox('hm-r2-keyhint-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  // Construct synthetic Base64-padded Bearer token and second Bearer token via concatenation
  const b64Part = ['YWJjZGVm', 'Z2hpamts', 'bW5vcHFy'].join('');
  const tok1 = `${b64Part}==`;
  const tok2 = ['secondBearer', 'LiteralToken', '99887766'].join('');

  // Two Bearer headers on ONE TOML line where the first contains Base64 '=' padding
  writeFileEnsure(
    path.join(cwd, '.codex', 'config.toml'),
    `headers = { First = "Bearer ${tok1}", Second = "Bearer ${tok2}" }\n`
  );

  const sec = checkConfigSecurity({ homeDir, cwd, platform: 'win32' });
  const secretItems = sec.items.filter((it) => it.kind === 'config-secret');
  assert.equal(secretItems.length, 2, 'Both Bearer tokens on the single TOML line must be detected');
  assert.deepEqual(
    secretItems.map((it) => it.secretFinding?.keyHint),
    ['First', 'Second'],
    'keyHint must extract clean outside-quote TOML keys, never Base64 credential fragments'
  );

  const serialized = JSON.stringify(sec);
  for (const leak of [tok1, b64Part, tok2]) {
    assert.equal(serialized.includes(leak), false, `Zero credential characters may appear in output (${leak})`);
  }

  // Unkeyed / raw Base64 '=' token inside value must omit keyHint cleanly without leaking token text
  writeFileEnsure(
    path.join(cwd, '.codex', 'config.toml'),
    `["Bearer ${tok1}", "Bearer ${tok2}"]\n`
  );
  const unkeyedSec = checkConfigSecurity({ homeDir, cwd, platform: 'win32' });
  const unkeyedItems = unkeyedSec.items.filter((it) => it.kind === 'config-secret');
  assert.equal(unkeyedItems.length, 2);
  for (const it of unkeyedItems) {
    assert.equal(it.secretFinding?.keyHint, null, 'Unkeyed array line must omit keyHint (line number only)');
    assert.equal(it.title.includes(b64Part), false);
    assert.equal(it.detail.includes(b64Part), false);
  }
  assert.equal(JSON.stringify(unkeyedSec).includes(b64Part), false);
  assert.equal(JSON.stringify(unkeyedSec).includes(tok2), false);
});

test('Round 2 (findings 3, 6, 7): Codex TOML profile names never echoed, separate profiles preserved, dotted/quoted keys parsed', (t) => {
  const { root, homeDir, cwd } = makeTempSandbox('hm-r2-toml-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const secretProfileName = ['SECRET', 'PROFILE', 'CANARY', '987654321'].join('_');
  writeFileEnsure(
    path.join(cwd, '.codex', 'config.toml'),
    [
      '"approval_policy" = "never"',
      "'sandbox_mode' = 'danger-full-access'",
      `[profiles."${secretProfileName}"]`,
      'approval_policy = "never"',
      'sandbox_mode = "danger-full-access"',
      '[profiles.second]',
      '"approval_policy" = "never"',
      'profiles.inline.sandbox_mode = "danger-full-access"',
      'profiles."quoted".approval_policy = "never"',
      '[mcp_servers.demo.env]',
      'approval_policy = "never"',
      'profiles.fake.sandbox_mode = "danger-full-access"',
    ].join('\n')
  );

  // Note: line 8 & 9 are inside [profiles.second], so test root dotted keys in a separate write too
  const sec1 = checkConfigSecurity({ homeDir, cwd, platform: 'win32' });
  const approvals1 = sec1.items.filter((it) => it.kind === 'workspace-approval');
  // Expect: line 1 (root quoted approval_policy), line 2 (root single-quoted sandbox_mode),
  // line 4 (profile 1 approval_policy), line 5 (profile 1 sandbox_mode), line 7 (profile 2 quoted approval_policy) = 5
  assert.equal(approvals1.length, 5, `Expected 5 distinct approval findings across root + 2 profiles, got ${approvals1.length}`);
  assert.equal(new Set(approvals1.map((it) => it.key)).size, 5, 'Separate profile findings must have distinct keys');

  const serialized1 = JSON.stringify(sec1);
  assert.equal(
    serialized1.includes(secretProfileName),
    false,
    'Raw TOML profile name must NEVER appear in title, subtitle, detail, or JSON output'
  );
  const profileOnly = approvals1.filter((it) => it.line >= 4);
  assert.equal(profileOnly.length, 3);
  for (const it of profileOnly) {
    assert.match(it.title, /Codex profile \(line \d+\)/);
    assert.match(it.detail, /Codex profile \(line \d+\)/);
  }

  // Test top-level dotted & quoted profile key paths (profiles.fast.sandbox_mode & profiles."fast".approval_policy)
  writeFileEnsure(
    path.join(cwd, '.codex', 'config.toml'),
    [
      'profiles.fast.sandbox_mode = "danger-full-access"',
      'profiles."fast".approval_policy = "never"',
      `profiles."${secretProfileName}".sandbox_mode = "danger-full-access"`,
    ].join('\n')
  );
  const sec2 = checkConfigSecurity({ homeDir, cwd, platform: 'win32' });
  const approvals2 = sec2.items.filter((it) => it.kind === 'workspace-approval');
  assert.equal(approvals2.length, 3, 'All dotted/quoted top-level profile key paths must trigger warnings');
  assert.equal(new Set(approvals2.map((it) => it.key)).size, 3);
  assert.equal(JSON.stringify(sec2).includes(secretProfileName), false, 'Dotted quoted profile name must never be echoed');
});

test('Round 2 (findings 4, 5, 11): XDG_CONFIG_HOME global OpenCode, project .opencode/ configs, explicit maxBytes: 0, and parent-bound open', (t) => {
  const { root, homeDir, cwd } = makeTempSandbox('hm-r2-opencode-cfg-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const customXdgCfg = path.join(root, 'custom-xdg-cfg');
  const tokGlobalOc = ['sk', 'ant', 'GlobalXdgOpenCodeSecret01234567'].join('-');
  const tokProjOcJson = ['sk', 'proj', 'ProjectDotOpencodeJson012345678'].join('-');
  const tokProjOcJsonc = ['AIza', 'ProjectDotOpencodeJsonc01234567'].join('');

  // Global OpenCode config under custom XDG_CONFIG_HOME (invalid JSONC + secret)
  writeFileEnsure(
    path.join(customXdgCfg, 'opencode', 'opencode.jsonc'),
    `{\n  "apiKey": "${tokGlobalOc}",\n  broken\n`
  );
  // Project-local .opencode/opencode.json & .opencode/opencode.jsonc
  writeFileEnsure(
    path.join(cwd, '.opencode', 'opencode.json'),
    JSON.stringify({ apiKey: tokProjOcJson })
  );
  writeFileEnsure(
    path.join(cwd, '.opencode', 'opencode.jsonc'),
    `// broken project jsonc\n{"apiKey": "${tokProjOcJsonc}", bad}\n`
  );

  const syn = validateConfigSyntax({
    homeDir,
    cwd,
    env: { XDG_CONFIG_HOME: customXdgCfg },
  });
  const synByPath = new Map(syn.map((r) => [r.filePath, r]));
  assert.equal(
    synByPath.get(path.join(customXdgCfg, 'opencode', 'opencode.jsonc'))?.valid,
    false,
    'Global OpenCode config under XDG_CONFIG_HOME must be syntax-checked'
  );
  assert.equal(
    synByPath.get(path.join(cwd, '.opencode', 'opencode.json'))?.valid,
    true,
    'Project .opencode/opencode.json must be syntax-checked'
  );
  assert.equal(
    synByPath.get(path.join(cwd, '.opencode', 'opencode.jsonc'))?.valid,
    false,
    'Project .opencode/opencode.jsonc must be syntax-checked'
  );

  const sec = checkConfigSecurity({
    homeDir,
    cwd,
    env: { XDG_CONFIG_HOME: customXdgCfg },
    platform: 'linux',
  });
  const secPaths = new Set(sec.items.filter((it) => it.kind === 'config-secret').map((it) => it.path));
  assert.ok(secPaths.has(path.join(customXdgCfg, 'opencode', 'opencode.jsonc')), 'XDG_CONFIG_HOME global OpenCode secret must be scanned');
  assert.ok(secPaths.has(path.join(cwd, '.opencode', 'opencode.json')), 'Project .opencode/opencode.json secret must be scanned');
  assert.ok(secPaths.has(path.join(cwd, '.opencode', 'opencode.jsonc')), 'Project .opencode/opencode.jsonc secret must be scanned');
  const secJson = JSON.stringify(sec);
  for (const s of [tokGlobalOc, tokProjOcJson, tokProjOcJsonc]) {
    assert.equal(secJson.includes(s), false);
  }

  // Finding 11: explicit maxBytes: 0 must skip non-empty files instead of falling back to 512 KiB
  const zeroCap = validateConfigSyntax({
    homeDir,
    cwd,
    maxBytes: 0,
  });
  const projJsonZero = zeroCap.find((r) => r.filePath === path.join(cwd, '.opencode', 'opencode.json'));
  assert.ok(projJsonZero, 'Non-empty file under maxBytes: 0 must produce skipped entry');
  assert.equal(projJsonZero.status, 'skipped');
  assert.equal(projJsonZero.maxBytes, 0);
  assert.match(projJsonZero.errorMessage || '', />0 B/);

  // Finding 2: openAndReadNoFollowSingleFd verifies parent + leaf identity before and after openSync
  const doctorSrc = readDoctorSources();
  assert.ok(doctorSrc.includes('parentPreStat'));
  assert.ok(doctorSrc.includes('parentPostStat'));
  assert.ok(doctorSrc.includes('leafPreStat'));
  assert.ok(doctorSrc.includes('leafPostStat'));
  assert.ok(doctorSrc.includes('verifyNoSymlinkSegments(parentRes.path)'));
});

test('Round 2 (findings 8, 9, 10): incomplete FS error state scans, packed turn-diff refs deduplication, and WAL-safe SQLite backup guidance', (t) => {
  const { root, homeDir, cwd } = makeTempSandbox('hm-r2-state-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  // Finding 8: FS error during state directory walk must emit an incomplete info finding (not clean)
  const debugDir = path.join(homeDir, '.claude', 'debug');
  const lockedSubdir = path.join(debugDir, 'unreadable-sub');
  writeBytesEnsure(path.join(debugDir, 'small.log'), 50);
  fs.mkdirSync(lockedSubdir, { recursive: true });
  const errRes = checkCacheAndLocks([], {
    homeDir,
    cwd: null,
    stateBloatThresholdBytes: 10000,
    stateProbeOpendirSync: (dir) => {
      if (path.basename(dir) === 'unreadable-sub') {
        const err = new Error('EACCES: permission denied');
        err.code = 'EACCES';
        throw err;
      }
      return fs.opendirSync(dir);
    },
  });
  const incompleteItem = errRes.items.find((it) => it.key === 'state-bloat:claude:debug');
  assert.ok(incompleteItem, 'Unreadable state subtree must surface an incomplete scan diagnostic');
  assert.equal(incompleteItem.severity, 'info');
  assert.equal(incompleteItem.stateBloat?.incomplete, true);
  assert.equal(incompleteItem.stateBloat?.readErrors, 1);
  assert.match(incompleteItem.title, /scan incomplete/i);
  assert.match(incompleteItem.subtitle, /\(incomplete\)/i);

  // Finding 9: .git/packed-refs counting, skipping # comments & ^ peeled lines, deduplicating with loose refs
  const looseDir = path.join(cwd, '.git', 'refs', 'codex', 'turn-diffs');
  writeFileEnsure(path.join(looseDir, 'shared-ref'), '0123456789abcdef0123456789abcdef01234567\n');
  writeFileEnsure(path.join(looseDir, 'loose-only'), '0123456789abcdef0123456789abcdef01234567\n');
  const oid = '0123456789abcdef0123456789abcdef01234567';
  writeFileEnsure(
    path.join(cwd, '.git', 'packed-refs'),
    [
      '# pack-refs with: peeled fully-peeled sorted',
      `${oid} refs/heads/main`,
      `${oid} refs/codex/turn-diffs/shared-ref`,
      `^${oid}`,
      `${oid} refs/codex/turn-diffs/packed-1`,
      `${oid} refs/codex/turn-diffs/packed-2`,
      `${oid} refs/codex/turn-diffs/packed-3`,
    ].join('\n')
  );
  const packedRes = checkCacheAndLocks([], {
    homeDir,
    cwd,
    codexTurnDiffRefThreshold: 5,
  });
  const packedItem = packedRes.items.find((it) => it.key === 'state-bloat:codex:turn-diffs');
  assert.ok(packedItem, 'Combined loose + packed turn-diff refs must trigger bloat warning');
  // 2 loose (shared-ref, loose-only) + 3 unique packed (packed-1..3; shared-ref deduplicated) = 5
  assert.equal(packedItem.stateBloat?.refCount, 5);
  assert.equal(packedItem.stateBloat?.looseRefCount, 2);
  assert.equal(packedItem.stateBloat?.packedRefCount, 3);
  assert.equal(/--prune=now/i.test(packedItem.detail), false);

  // Packed-only refs (no loose .git/refs/codex/turn-diffs directory at all)
  fs.rmSync(looseDir, { recursive: true, force: true });
  const packedOnlyRes = checkCacheAndLocks([], {
    homeDir,
    cwd,
    codexTurnDiffRefThreshold: 4,
  });
  const packedOnlyItem = packedOnlyRes.items.find((it) => it.key === 'state-bloat:codex:turn-diffs');
  assert.ok(packedOnlyItem, 'Packed-only turn-diff refs must be detected even without loose refs directory');
  assert.equal(packedOnlyItem.stateBloat?.refCount, 4);
  assert.equal(packedOnlyItem.path, path.join(cwd, '.git', 'packed-refs'));

  // Finding 10: WAL-aware SQLite backup guidance
  writeBytesEnsure(path.join(homeDir, '.local', 'share', 'opencode', 'opencode.db'), 800);
  writeBytesEnsure(path.join(homeDir, '.local', 'share', 'opencode', 'opencode.db-wal'), 800);
  const walRes = checkCacheAndLocks([], {
    homeDir,
    cwd: null,
    stateBloatThresholdBytes: 1000,
  });
  const walItem = walRes.items.find((it) => it.key === 'state-bloat:opencode:db');
  assert.ok(walItem, 'Expected OpenCode SQLite bloat finding');
  assert.match(walItem.detail, /\.backup <backup-path>/);
  assert.match(walItem.detail, /PRAGMA wal_checkpoint\(TRUNCATE\);/);
});
