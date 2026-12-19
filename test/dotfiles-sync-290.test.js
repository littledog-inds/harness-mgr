import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  classifyDotfilePathExclusion,
  isExcludedDotfilePath,
  detectPlaintextSecrets,
  redactDotfileContent,
  discoverHostDotfiles,
  discoverSourceDotfiles,
  getDotfilesStatus,
  exportDotfiles,
  linkDotfiles,
  unlinkDotfiles,
  compareWslDotfiles,
  syncWslDotfiles,
  buildWslDotfilesProbeScript,
  buildWslDotfilesWriterScript,
} from '../src/dotfiles.js';
import { cmdDotfiles } from '../src/cli/dotfiles.js';
import { cleanSingleLine } from '../src/cli/shared.js';
import { listBackupSnapshots, getBackupSnapshot } from '../src/backup.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');
const BIN_PATH = path.join(REPO_ROOT, 'bin', 'hm.js');

// Build synthetic test secret fixtures dynamically so secret scanners never flag static test strings
const FAKE_ANTHROPIC_TOKEN = ['sk', 'ant', 'testfixture0123456789abcdef'].join('-');
const FAKE_GITHUB_TOKEN = ['ghp', 'A1B2C3D4E5F6G7H8I9J0K1L2M3N4O5P6'].join('_');
const FAKE_PEM_BODY = 'SYNTHETIC_KEY_BODY_LINE_FOR_UNIT_TEST';
const FAKE_PEM_BLOCK = [
  '-----BEGIN ' + 'PRIVATE KEY-----',
  FAKE_PEM_BODY,
  '-----END ' + 'PRIVATE KEY-----',
].join('\n');
const FAKE_JWT = [
  'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9',
  'eyJzdWIiOiJ0ZXN0LXVzZXIifQ',
  'signatureFixture1234567890',
].join('.');

function createSandbox(prefix = 'hm-dotfiles-290-') {
  const rawRoot = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const root =
    typeof fs.realpathSync.native === 'function' ? fs.realpathSync.native(rawRoot) : fs.realpathSync(rawRoot);
  const homeDir = path.join(root, 'home');
  const configDir = path.join(root, 'config', 'harness-mgr');
  const backupDir = path.join(root, 'backups');
  const xdgConfigHome = path.join(homeDir, '.config');
  const appData = path.join(root, 'appdata');
  const localAppData = path.join(root, 'localappdata');
  const sourceDir = path.join(root, 'dotfiles-repo');

  for (const d of [homeDir, configDir, backupDir, xdgConfigHome, appData, localAppData, sourceDir]) {
    fs.mkdirSync(d, { recursive: true });
  }

  const opts = {
    homeDir,
    configDir,
    backupDir,
    xdgConfigHome,
    appData,
    localAppData,
  };

  const env = {
    ...process.env,
    HOME: homeDir,
    USERPROFILE: homeDir,
    HM_CONFIG_DIR: configDir,
    HM_NO_AUTO_BACKUP: '1',
    HM_BACKUP_DIR: backupDir,
    XDG_CONFIG_HOME: xdgConfigHome,
    XDG_CACHE_HOME: path.join(root, 'xdg-cache'),
    APPDATA: appData,
    LOCALAPPDATA: localAppData,
    NO_COLOR: '1',
    TERM: 'xterm-256color',
  };
  delete env.CI;
  delete env.HM_DOTFILES_DIR;

  return {
    root,
    homeDir,
    configDir,
    backupDir,
    xdgConfigHome,
    appData,
    localAppData,
    sourceDir,
    opts,
    env,
    cleanup() {
      rmTemp(root);
    },
  };
}

/** Create a file symlink; `false` when the host forbids it (non-elevated Windows without Developer Mode). */
function tryCreateFileSymlink(target, linkPath) {
  try {
    fs.symlinkSync(target, linkPath, 'file');
    return true;
  } catch (err) {
    if (err?.code === 'EPERM' || err?.code === 'EACCES') return false;
    throw err;
  }
}

// Stands in for the NT kernel `\\SystemRoot` lookup so `wsl.exe` resolves to a fixed absolute path on any test host.
const FAKE_WSL_EXE = 'C:\\Windows\\System32\\wsl.exe';
const FAKE_SYSTEM_ROOT_FS = {
  realpathSync: Object.assign(() => 'C:\\Windows', { native: () => 'C:\\Windows' }),
  statSync: (p) => {
    if (p === FAKE_WSL_EXE) return { isFile: () => true };
    throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
  },
};
const UNRESOLVED_SYSTEM_ROOT_FS = {
  realpathSync: () => {
    throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
  },
  statSync: FAKE_SYSTEM_ROOT_FS.statSync,
};

/** Names in `dir` left behind by a staged replace (`.hm-stage-`, `.hm-orig-`) or the WSL writer (`.hm-dotfiles.`). */
function stagingLeftovers(dir) {
  return fs.readdirSync(dir).filter((n) => /\.hm-(?:stage|orig)-|^\.hm-dotfiles\./.test(n));
}

function writeFile(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, 'utf8');
}

// Reads a regular, non-symlink file through one descriptor: the file whose type is asserted is the file that is read.
function readRegularFile(filePath) {
  const noFollow = fs.constants.O_NOFOLLOW || 0;
  const fd = fs.openSync(filePath, fs.constants.O_RDONLY | noFollow);
  try {
    const st = fs.fstatSync(fd);
    assert.equal(st.isFile(), true, `${filePath} is not a regular file`);
    // Without `O_NOFOLLOW` (Windows) the open follows a symlink, so the leaf is checked after it.
    if (noFollow === 0) assert.equal(fs.lstatSync(filePath).isSymbolicLink(), false);
    return { text: fs.readFileSync(fd, 'utf8'), st };
  } finally {
    fs.closeSync(fd);
  }
}

// Creates the file only when nothing is at the path (`wx`); an existing entry is left as it is.
function createIfAbsent(filePath, content) {
  try {
    fs.writeFileSync(filePath, content, { flag: 'wx' });
  } catch (err) {
    if (err?.code !== 'EEXIST') throw err;
  }
}

// Windows without Developer Mode / symlink privilege links through the supported managed-copy fallback.
function assertLinkedOrManagedCopy(targetPath, sourcePath, method) {
  if (method === 'copy') {
    assert.equal(process.platform, 'win32', 'managed-copy fallback is only expected without symlink privilege');
    assert.equal(readRegularFile(targetPath).text, fs.readFileSync(sourcePath, 'utf8'));
  } else {
    assert.equal(method, 'symlink');
    assert.equal(fs.lstatSync(targetPath).isSymbolicLink(), true);
  }
}

function runHm(args, env) {
  return spawnSync(process.execPath, [BIN_PATH, ...args], {
    cwd: REPO_ROOT,
    env,
    encoding: 'utf8',
    shell: false,
    windowsHide: true,
    timeout: 25_000,
  });
}

// ─────────────────────────────────────────────────────────────────────────────
// 1. Strict secret, auth, SQLite/history, and UNC path exclusion tests
// ─────────────────────────────────────────────────────────────────────────────

test('#290 exclusions: strictly blocks auth/secret files, keys, .env, SQLite/history, caches, binaries, and UNC paths', () => {
  const mustExclude = [
    ['/tmp/home/.claude/.credentials.json', 'protected-auth'],
    ['/tmp/home/.codex/auth.json', 'protected-auth'],
    ['/tmp/home/.gemini/oauth_creds.json', 'protected-auth'],
    ['/tmp/home/.hermes/.env', 'protected-auth'],
    ['/tmp/home/.hermes/.env.production', 'protected-auth'],
    ['/tmp/home/tls/server.key', 'protected-auth'],
    ['/tmp/home/tls/client.pem', 'protected-auth'],
    ['/tmp/home/.ssh/id_ed25519', 'protected-auth'],
    ['/tmp/home/.gnupg/trustdb.gpg', 'protected-auth'],
    ['/tmp/home/.claude/tokens.json', 'protected-auth'],
    ['/tmp/home/.claude/state.sqlite', 'sqlite-or-history'],
    ['/tmp/home/.claude/memory.sqlite3', 'sqlite-or-history'],
    ['/tmp/home/.cursor/state.db', 'sqlite-or-history'],
    ['/tmp/home/.claude/history.jsonl', 'sqlite-or-history'],
    ['/tmp/home/.claude/sessions/sess-1.json', 'sqlite-or-history'],
    ['/tmp/home/.config/harness-mgr/version-cache.json', 'ephemeral-cache'],
    ['/tmp/home/.claude/tool.exe', 'binary'],
    ['\\\\evil-host\\share\\CLAUDE.md', 'remote-unc'],
    ['\\\\wsl$\\Ubuntu\\home\\user\\.claude\\CLAUDE.md', 'remote-unc'],
  ];

  for (const [p, expected] of mustExclude) {
    assert.equal(
      classifyDotfilePathExclusion(p),
      expected,
      `Expected "${p}" to be excluded as "${expected}"`
    );
    assert.equal(isExcludedDotfilePath(p), true);
  }

  // Allowlisted non-secret files must pass path checks
  for (const safe of [
    '/tmp/home/.claude/CLAUDE.md',
    '/tmp/home/.codex/AGENTS.md',
    '/tmp/home/.gemini/GEMINI.md',
    '/tmp/home/.claude/settings.json',
    '/tmp/home/.agents/skills/my-skill/SKILL.md',
    '/tmp/home/.config/harness-mgr/themes/nord.json',
  ]) {
    assert.equal(classifyDotfilePathExclusion(safe), null, `Safe path "${safe}" should not be excluded`);
  }
});

test('#290 redaction: detects plaintext secrets, redacts JSON/text cleanly, preserves safe placeholders and docs links', () => {
  // Plaintext secrets detected
  assert.equal(detectPlaintextSecrets(`export KEY=${FAKE_ANTHROPIC_TOKEN}`), true);
  assert.equal(detectPlaintextSecrets(`token: ${FAKE_GITHUB_TOKEN}`), true);
  assert.equal(detectPlaintextSecrets(FAKE_PEM_BLOCK), true);
  assert.equal(detectPlaintextSecrets(`Bearer ${FAKE_JWT}`), true);
  assert.equal(detectPlaintextSecrets('{"apiKey": "live-real-secret-value-12345"}'), true);
  assert.equal(detectPlaintextSecrets('https://admin:supersecret@api.example.com/v1'), true);

  // Safe templates and benign Markdown links allowed
  assert.equal(detectPlaintextSecrets('{"apiKey": "[REDACTED]"}', 'configs/claude/settings.json'), false);
  assert.equal(detectPlaintextSecrets('{"apiKey": "${OPENAI_API_KEY}"}', 'configs/claude/settings.json'), false);
  assert.equal(
    detectPlaintextSecrets('# Rules\nSee https://docs.example.com/guide#getting-started for details.\n', 'rules/claude/CLAUDE.md'),
    false
  );

  // JSON redaction keeps output valid JSON and scrubs secret keys/env/home paths
  const rawConfig = JSON.stringify(
    {
      model: 'claude-sonnet',
      apiKey: FAKE_ANTHROPIC_TOKEN,
      mcpServers: {
        demo: {
          command: '/Users/alice/bin/mcp',
          env: {
            GITHUB_TOKEN: FAKE_GITHUB_TOKEN,
            SAFE_FLAG: '1',
            PLACEHOLDER_KEY: '${MY_SECRET}',
          },
        },
      },
    },
    null,
    2
  );
  const redacted = redactDotfileContent(rawConfig, 'configs/claude/settings.json', { homeDir: '/Users/alice' });
  assert.equal(redacted.redacted, true);
  assert.equal(redacted.content.includes(FAKE_ANTHROPIC_TOKEN), false);
  assert.equal(redacted.content.includes(FAKE_GITHUB_TOKEN), false);
  assert.equal(redacted.content.includes('/Users/alice'), false);
  const parsed = JSON.parse(redacted.content);
  assert.equal(parsed.apiKey, '[REDACTED]');
  assert.equal(parsed.mcpServers.demo.env.GITHUB_TOKEN, '[REDACTED]');
  assert.equal(parsed.mcpServers.demo.env.SAFE_FLAG, '1');
  assert.equal(parsed.mcpServers.demo.env.PLACEHOLDER_KEY, '${MY_SECRET}');
  assert.equal(parsed.mcpServers.demo.command, '~/bin/mcp');
  assert.equal(detectPlaintextSecrets(redacted.content, 'configs/claude/settings.json'), false);
});

// ─────────────────────────────────────────────────────────────────────────────
// 2. Export: allowlist + redaction + strict exclusion + dry-run
// ─────────────────────────────────────────────────────────────────────────────

test('#290 export: exports allowlisted dotfiles redacted, strictly excludes credentials/SQLite/history, honors dry-run', (t) => {
  const sb = createSandbox('hm-290-export-');
  t.after(() => sb.cleanup());

  // Seed allowlisted dotfiles
  writeFile(
    path.join(sb.homeDir, '.claude', 'CLAUDE.md'),
    '# Claude Global Rules\nSee https://example.com/docs#intro\n'
  );
  writeFile(path.join(sb.homeDir, '.codex', 'AGENTS.md'), '# Codex Agent Rules\n');
  writeFile(path.join(sb.homeDir, '.gemini', 'GEMINI.md'), '# Gemini Rules\n');
  writeFile(
    path.join(sb.homeDir, '.agents', 'skills', 'code-review', 'SKILL.md'),
    '---\nname: code-review\nversion: 1.0.0\n---\n# Code Review Skill\n'
  );
  writeFile(
    path.join(sb.configDir, 'themes', 'ocean.json'),
    JSON.stringify({ id: 'ocean', name: 'Ocean', colors: { accent: '#00aaff' } }, null, 2)
  );
  writeFile(
    path.join(sb.homeDir, '.claude', 'settings.json'),
    JSON.stringify(
      {
        theme: 'dark',
        apiKey: FAKE_ANTHROPIC_TOKEN,
        env: { GITHUB_TOKEN: FAKE_GITHUB_TOKEN },
      },
      null,
      2
    )
  );
  writeFile(path.join(sb.homeDir, '.claude', 'hooks', 'lint.sh'), '#!/bin/sh\necho ok\n');

  // Seed secret / auth / SQLite / history / binary files that MUST NEVER be exported
  writeFile(path.join(sb.homeDir, '.claude', '.credentials.json'), JSON.stringify({ accessToken: FAKE_JWT }));
  writeFile(path.join(sb.homeDir, '.codex', 'auth.json'), JSON.stringify({ api_key: FAKE_ANTHROPIC_TOKEN }));
  writeFile(path.join(sb.homeDir, '.hermes', '.env'), `OPENAI_API_KEY=${FAKE_ANTHROPIC_TOKEN}\n`);
  writeFile(path.join(sb.homeDir, '.claude', 'private.key'), FAKE_PEM_BLOCK);
  writeFile(path.join(sb.homeDir, '.claude', 'cert.pem'), FAKE_PEM_BLOCK);
  writeFile(path.join(sb.homeDir, '.claude', 'state.sqlite'), 'SQLite format 3\0binary');
  writeFile(path.join(sb.homeDir, '.claude', 'history.jsonl'), '{"prompt":"secret"}\n');
  writeFile(path.join(sb.homeDir, '.claude', 'sessions', 'session-1.json'), '{"token":"abc"}');

  // Discover host dotfiles directly verifies allowlist + secret exclusions
  const hostDisc = discoverHostDotfiles(sb.opts);
  assert.ok(hostDisc.entries.some((e) => e.repoKey === 'rules/claude/CLAUDE.md'));
  assert.ok(hostDisc.excluded.some((e) => e.reason === 'protected-auth'));

  // Dry-run must preview without writing any files
  const dry = exportDotfiles(sb.sourceDir, { ...sb.opts, dryRun: true });
  assert.equal(dry.ok, true);
  assert.equal(dry.dryRun, true);
  assert.ok(dry.exported.length >= 6);
  assert.deepEqual(fs.readdirSync(sb.sourceDir), []);

  // Real export
  const exp = exportDotfiles(sb.sourceDir, { ...sb.opts, dryRun: false });
  assert.equal(exp.ok, true);
  const exportedKeys = exp.exported.map((e) => e.repoKey);
  assert.ok(exportedKeys.includes('rules/claude/CLAUDE.md'));
  assert.ok(exportedKeys.includes('rules/codex/AGENTS.md'));
  assert.ok(exportedKeys.includes('rules/gemini/GEMINI.md'));
  assert.ok(exportedKeys.includes('skills/agents/code-review'));
  assert.ok(exportedKeys.includes('themes/ocean.json'));
  assert.ok(exportedKeys.includes('configs/claude/settings.json'));
  assert.ok(exportedKeys.includes('hooks/claude/hooks/lint.sh'));

  // Verify exported settings.json is valid JSON with zero plaintext secrets
  const exportedSettingsRaw = fs.readFileSync(
    path.join(sb.sourceDir, 'configs', 'claude', 'settings.json'),
    'utf8'
  );
  assert.equal(exportedSettingsRaw.includes(FAKE_ANTHROPIC_TOKEN), false);
  assert.equal(exportedSettingsRaw.includes(FAKE_GITHUB_TOKEN), false);
  const exportedSettings = JSON.parse(exportedSettingsRaw);
  assert.equal(exportedSettings.apiKey, '[REDACTED]');
  assert.equal(exportedSettings.env.GITHUB_TOKEN, '[REDACTED]');

  // Verify zero secret/auth/sqlite/history files exist anywhere in exported sourceDir
  const allExportedPaths = [];
  const walk = (d) => {
    for (const ent of fs.readdirSync(d, { withFileTypes: true })) {
      const full = path.join(d, ent.name);
      if (ent.isDirectory()) walk(full);
      else allExportedPaths.push(full);
    }
  };
  walk(sb.sourceDir);
  for (const p of allExportedPaths) {
    const content = fs.readFileSync(p, 'utf8');
    assert.equal(isExcludedDotfilePath(p) && path.basename(p) !== 'hm-dotfiles.json', false, `Secret path leaked: ${p}`);
    assert.equal(content.includes(FAKE_ANTHROPIC_TOKEN), false, `Anthropic token leaked into ${p}`);
    assert.equal(content.includes(FAKE_GITHUB_TOKEN), false, `GitHub token leaked into ${p}`);
    assert.equal(content.includes(FAKE_JWT), false, `JWT leaked into ${p}`);
    assert.equal(content.includes(FAKE_PEM_BODY), false, `PEM leaked into ${p}`);
  }
  assert.ok(exp.skipped.some((s) => s.reason === 'protected-auth'));
  assert.ok(exp.skipped.some((s) => s.reason === 'sqlite-or-history'));
});

// ─────────────────────────────────────────────────────────────────────────────
// 3. Adversarial link: refuses secret-bearing, protected, and escaping source files
// ─────────────────────────────────────────────────────────────────────────────

test('#290 adversarial link: refuses protected auth files, plaintext secrets in allowlisted files, non-allowlisted files, and symlink escapes', (t) => {
  const sb = createSandbox('hm-290-adversarial-');
  t.after(() => sb.cleanup());

  // Clean allowlisted rule
  writeFile(path.join(sb.sourceDir, 'rules', 'claude', 'CLAUDE.md'), '# Safe Claude Rules\n');
  // Mirror-layout allowlisted rule
  writeFile(path.join(sb.sourceDir, '.gemini', 'GEMINI.md'), '# Safe Mirror Gemini Rules\n');
  // Poisoned allowlisted config with unredacted secret -> must be blocked as secret-content
  writeFile(
    path.join(sb.sourceDir, 'configs', 'claude', 'settings.json'),
    JSON.stringify({ apiKey: FAKE_ANTHROPIC_TOKEN })
  );
  // Poisoned skill directory containing .env -> entire skill dir must be blocked
  writeFile(path.join(sb.sourceDir, 'skills', 'agents', 'poison-skill', 'SKILL.md'), '# Poison\n');
  writeFile(path.join(sb.sourceDir, 'skills', 'agents', 'poison-skill', '.env'), `TOKEN=${FAKE_GITHUB_TOKEN}\n`);
  // Protected auth & SQLite files placed inside repo
  writeFile(path.join(sb.sourceDir, '.claude', '.credentials.json'), '{"token":"bad"}');
  writeFile(path.join(sb.sourceDir, 'auth.json'), '{"token":"bad"}');
  writeFile(path.join(sb.sourceDir, 'state.sqlite'), 'SQLite format 3\0');
  writeFile(path.join(sb.sourceDir, 'random-unlisted.txt'), 'not allowlisted');
  // Symlink escape pointing outside sourceDir
  const outsideFile = path.join(sb.root, 'outside-secret.txt');
  writeFile(outsideFile, 'outside data');
  fs.mkdirSync(path.join(sb.sourceDir, 'rules', 'codex'), { recursive: true });
  // File symlinks need Developer Mode or elevation on Windows: skip that fixture cleanly on EPERM.
  const escapeLinkCreated = tryCreateFileSymlink(outsideFile, path.join(sb.sourceDir, 'rules', 'codex', 'AGENTS.md'));

  const disc = discoverSourceDotfiles(sb.sourceDir, sb.opts);
  assert.equal(disc.ok, true);
  assert.deepEqual(
    disc.entries.map((e) => e.repoKey),
    ['rules/claude/CLAUDE.md', 'rules/gemini/GEMINI.md']
  );

  const reasons = new Map(disc.excluded.map((e) => [e.relPath, e.reason]));
  assert.equal(reasons.get('configs/claude/settings.json'), 'secret-content');
  assert.equal(reasons.get('skills/agents/poison-skill'), 'protected-auth');
  assert.equal(reasons.get('.claude/.credentials.json'), 'protected-auth');
  assert.equal(reasons.get('auth.json'), 'protected-auth');
  assert.equal(reasons.get('state.sqlite'), 'sqlite-or-history');
  assert.equal(reasons.get('random-unlisted.txt'), 'not-allowlisted');
  if (escapeLinkCreated) assert.equal(reasons.get('rules/codex/AGENTS.md'), 'symlink-escape');

  const res = linkDotfiles(sb.sourceDir, { ...sb.opts, dryRun: false });
  assert.equal(res.ok, true);
  assert.equal(res.linked.length, 2);
  assert.equal(fs.existsSync(path.join(sb.homeDir, '.claude', 'settings.json')), false);
  assert.equal(fs.existsSync(path.join(sb.homeDir, '.claude', '.credentials.json')), false);
  assert.equal(fs.existsSync(path.join(sb.homeDir, '.agents', 'skills', 'poison-skill')), false);
  assert.equal(fs.existsSync(path.join(sb.homeDir, '.codex', 'AGENTS.md')), false);
});

// ─────────────────────────────────────────────────────────────────────────────
// 4. Cross-platform link ladder: symlink -> Windows NTFS junction -> managed copy + drift + unlink
// ─────────────────────────────────────────────────────────────────────────────

test('#290 link ladder: Windows without Developer Mode falls back to NTFS junction for dirs and hash-tracked copy for files with drift detection', async (t) => {
  const sb = createSandbox('hm-290-ladder-');
  t.after(() => sb.cleanup());

  writeFile(path.join(sb.sourceDir, 'rules', 'claude', 'CLAUDE.md'), '# Initial Rules\n');
  writeFile(
    path.join(sb.sourceDir, 'skills', 'agents', 'my-skill', 'SKILL.md'),
    '---\nname: my-skill\n---\n# My Skill\n'
  );

  // Simulate Windows without Developer Mode: symlinkSync('file'|'dir') throws EPERM, symlinkSync('junction') succeeds!
  const junctionCalls = [];
  const winNoDevFs = new Proxy(fs, {
    get(target, prop) {
      if (prop === 'symlinkSync') {
        return (src, dst, type) => {
          if (type === 'file' || type === 'dir') {
            throw Object.assign(new Error('EPERM: operation not permitted, symlink'), { code: 'EPERM' });
          }
          if (type === 'junction') {
            junctionCalls.push({ src, dst, type });
            // A real junction on Windows (no privilege needed); a directory symlink simulates it on POSIX.
            return process.platform === 'win32' ? target.symlinkSync(src, dst, 'junction') : target.symlinkSync(src, dst);
          }
          return target.symlinkSync(src, dst, type);
        };
      }
      const val = target[prop];
      return typeof val === 'function' ? val.bind(target) : val;
    },
  });

  const winOpts = { ...sb.opts, platform: 'win32', fsOps: winNoDevFs };
  const linkRes = linkDotfiles(sb.sourceDir, winOpts);
  assert.equal(linkRes.ok, true);
  assert.equal(linkRes.linked.length, 2);

  const ruleLinked = linkRes.linked.find((e) => e.repoKey === 'rules/claude/CLAUDE.md');
  const skillLinked = linkRes.linked.find((e) => e.repoKey === 'skills/agents/my-skill');

  assert.equal(ruleLinked.method, 'copy');
  assert.equal(ruleLinked.fallbackReason, 'EPERM');
  assert.equal(skillLinked.method, 'junction');
  assert.equal(skillLinked.fallbackReason, 'EPERM');
  assert.equal(junctionCalls.length, 1);

  // Status reports both linked cleanly
  const st1 = await getDotfilesStatus({ ...winOpts, sourceDir: sb.sourceDir });
  assert.equal(st1.ok, true);
  assert.equal(st1.summary.linked, 2);
  assert.equal(st1.summary.drifted, 0);

  // Edit source file -> drift detected as source-ahead
  writeFile(path.join(sb.sourceDir, 'rules', 'claude', 'CLAUDE.md'), '# Updated Source Rules\n');
  const stSourceAhead = await getDotfilesStatus({ ...winOpts, sourceDir: sb.sourceDir });
  const ruleItem1 = stSourceAhead.items.find((i) => i.repoKey === 'rules/claude/CLAUDE.md');
  assert.equal(ruleItem1.status, 'drifted');
  assert.equal(ruleItem1.driftKind, 'source-ahead');

  // Edit host managed copy -> drift detected as both-modified; unlink must protect user's local edits!
  const hostRulePath = path.join(sb.homeDir, '.claude', 'CLAUDE.md');
  writeFile(hostRulePath, '# Local Uncommitted Edit\n');
  const stBoth = await getDotfilesStatus({ ...winOpts, sourceDir: sb.sourceDir });
  const ruleItem2 = stBoth.items.find((i) => i.repoKey === 'rules/claude/CLAUDE.md');
  assert.equal(ruleItem2.status, 'drifted');
  assert.equal(ruleItem2.driftKind, 'both-modified');

  const unl = unlinkDotfiles({ ...winOpts, sourceDir: sb.sourceDir });
  assert.equal(unl.ok, true);
  // Skill junction unlinked cleanly; locally edited managed copy was preserved!
  assert.ok(unl.unlinked.some((u) => u.repoKey === 'skills/agents/my-skill' && u.method === 'junction'));
  assert.ok(unl.skipped.some((s) => s.repoKey === 'rules/claude/CLAUDE.md' && s.reason === 'drifted-local-edits'));
  assert.equal(fs.readFileSync(hostRulePath, 'utf8'), '# Local Uncommitted Edit\n');
});

test('#290 link ladder: falls back to hash-tracked directory copy when both dir symlink and junction fail with EPERM', (t) => {
  const sb = createSandbox('hm-290-dir-copy-');
  t.after(() => sb.cleanup());

  writeFile(
    path.join(sb.sourceDir, 'skills', 'agents', 'fallback-skill', 'SKILL.md'),
    '---\nname: fallback-skill\n---\n# Fallback\n'
  );

  const noSymlinkAtAllFs = new Proxy(fs, {
    get(target, prop) {
      if (prop === 'symlinkSync') {
        return () => {
          throw Object.assign(new Error('EPERM: symlink disabled'), { code: 'EPERM' });
        };
      }
      const val = target[prop];
      return typeof val === 'function' ? val.bind(target) : val;
    },
  });

  const opts = { ...sb.opts, platform: 'win32', fsOps: noSymlinkAtAllFs };
  const res = linkDotfiles(sb.sourceDir, opts);
  assert.equal(res.ok, true);
  assert.equal(res.linked.length, 1);
  assert.equal(res.linked[0].method, 'copy');

  const targetSkillMd = path.join(sb.homeDir, '.agents', 'skills', 'fallback-skill', 'SKILL.md');
  assert.equal(fs.existsSync(targetSkillMd), true);

  // Cleanly unlinks unmodified copied directory
  const unl = unlinkDotfiles({ ...opts, sourceDir: sb.sourceDir });
  assert.equal(unl.ok, true);
  assert.equal(unl.unlinked.length, 1);
  assert.equal(unl.unlinked[0].method, 'copy');
  assert.equal(fs.existsSync(targetSkillMd), false);
});

// ─────────────────────────────────────────────────────────────────────────────
// 5. Mandatory pre-mutation backup via src/backup.js & fail-closed abort
// ─────────────────────────────────────────────────────────────────────────────

test('#290 pre-mutation backup: takes src/backup.js snapshot before mutating targets and aborts fail-closed if backup fails', (t) => {
  const sb = createSandbox('hm-290-backup-');
  t.after(() => sb.cleanup());

  const hostRulePath = path.join(sb.homeDir, '.claude', 'CLAUDE.md');
  writeFile(hostRulePath, '# Original Host Rules Before Link\n');
  writeFile(path.join(sb.sourceDir, 'rules', 'claude', 'CLAUDE.md'), '# Repo Rules\n');

  // 1. Failing pre-mutation backup MUST abort without touching host file
  const failed = linkDotfiles(sb.sourceDir, {
    ...sb.opts,
    backupFn: () => ({ ok: false, error: 'Simulated backup store disk full' }),
  });
  assert.equal(failed.ok, false);
  assert.equal(failed.code, 'BACKUP_FAILED');
  assert.equal(readRegularFile(hostRulePath).text, '# Original Host Rules Before Link\n');

  // 2. Dry-run creates ZERO snapshots and mutates ZERO files
  const dry = linkDotfiles(sb.sourceDir, { ...sb.opts, dryRun: true });
  assert.equal(dry.ok, true);
  assert.equal(dry.backupSnapshotId, null);
  assert.equal(listBackupSnapshots(sb.opts).snapshots.length, 0);

  // 3. Real link creates pre-mutation backup snapshot via src/backup.js before replacing target
  const linked = linkDotfiles(sb.sourceDir, sb.opts);
  assert.equal(linked.ok, true);
  assert.ok(linked.backupSnapshotId, 'Expected real pre-mutation backupSnapshotId');
  assertLinkedOrManagedCopy(hostRulePath, path.join(sb.sourceDir, 'rules', 'claude', 'CLAUDE.md'), linked.linked[0].method);
  assert.equal(fs.readFileSync(hostRulePath, 'utf8'), '# Repo Rules\n');

  const snap = getBackupSnapshot(linked.backupSnapshotId, sb.opts);
  assert.equal(snap.ok, true);
  assert.equal(snap.snapshot.trigger, 'auto:dotfiles-link');
  assert.ok(snap.snapshot.entries.some((e) => e.path === hostRulePath));

  // 4. Unlink also creates a pre-mutation backup before removing link
  const unlinked = unlinkDotfiles({ ...sb.opts, sourceDir: sb.sourceDir });
  assert.equal(unlinked.ok, true);
  assert.ok(unlinked.backupSnapshotId, 'Expected pre-mutation backupSnapshotId on unlink');
  assert.equal(fs.existsSync(hostRulePath), false);
});

// ─────────────────────────────────────────────────────────────────────────────
// 6. Windows <-> WSL parity: never wakes stopped WSL2 distros silently
// ─────────────────────────────────────────────────────────────────────────────

test('#290 WSL parity: never wakes stopped WSL2 distros unless --scan is passed, shows unified diffs, and backs up before sync', async (t) => {
  const sb = createSandbox('hm-290-wsl-');
  t.after(() => sb.cleanup());

  writeFile(path.join(sb.homeDir, '.claude', 'CLAUDE.md'), '# Host Claude Rules\nLine 2 host\n');
  writeFile(path.join(sb.homeDir, '.codex', 'AGENTS.md'), '# Host Only Codex Rules\n');

  const probedDistros = [];
  const writtenToWsl = [];
  const backedUpInWsl = [];

  const wslAdapter = {
    async listDistros() {
      return {
        available: true,
        error: null,
        distros: [
          { name: 'Ubuntu', state: 'Running', version: '2', isDefault: true },
          { name: 'Debian', state: 'Stopped', version: '2', isDefault: false },
        ],
      };
    },
    async probeDistro(distroName) {
      probedDistros.push(distroName);
      if (distroName === 'Ubuntu') {
        return {
          ok: true,
          home: '/home/dev',
          statuses: { 'rules/codex/AGENTS.md': 'missing' },
          files: {
            'rules/claude/CLAUDE.md': {
              wslRel: '.claude/CLAUDE.md',
              sha256: 'old-hash',
              text: '# Host Claude Rules\nLine 2 wsl-old\n',
            },
            'rules/gemini/GEMINI.md': {
              wslRel: '.gemini/GEMINI.md',
              sha256: 'wsl-only-hash',
              text: '# WSL Only Gemini Rules\n',
            },
          },
        };
      }
      return { ok: true, home: '/home/debian', files: {} };
    },
    async backupFile(distroName, wslRel) {
      backedUpInWsl.push({ distroName, wslRel });
      return { ok: true, backupPath: `/home/dev/.local/state/harness-mgr/dotfiles-wsl-backups/t/${wslRel}` };
    },
    async writeFile(distroName, wslRel, content, writeOpts) {
      writtenToWsl.push({ distroName, wslRel, content, action: writeOpts.action });
      return { ok: true };
    },
  };

  // Default scan=false MUST NOT wake Stopped Debian distro
  const cmp = await compareWslDotfiles({ ...sb.opts, scan: false, wslAdapter });
  assert.equal(cmp.available, true);
  assert.deepEqual(probedDistros, ['Ubuntu']);

  const ubuntu = cmp.distros.find((d) => d.distro === 'Ubuntu');
  const debian = cmp.distros.find((d) => d.distro === 'Debian');
  assert.equal(ubuntu.scanned, true);
  assert.equal(debian.scanned, false);
  assert.equal(debian.skippedReason, 'stopped');

  const claudeEntry = ubuntu.entries.find((e) => e.repoKey === 'rules/claude/CLAUDE.md');
  assert.equal(claudeEntry.status, 'different');
  assert.ok(claudeEntry.diffLines.length > 0, 'Expected unified diff preview for differing WSL file');
  assert.equal(ubuntu.entries.find((e) => e.repoKey === 'rules/codex/AGENTS.md').status, 'host-only');
  assert.equal(ubuntu.entries.find((e) => e.repoKey === 'rules/gemini/GEMINI.md').status, 'wsl-only');

  // Dry-run WSL sync writes nothing and creates no backup
  const syncDry = await syncWslDotfiles({ ...sb.opts, dryRun: true, scan: false, wslAdapter });
  assert.equal(syncDry.ok, true);
  assert.equal(syncDry.dryRun, true);
  assert.equal(syncDry.synced.length, 2);
  assert.equal(writtenToWsl.length, 0);
  assert.equal(syncDry.backupSnapshotId, null);

  // Real WSL sync takes pre-mutation backup and writes only to Running Ubuntu (still never waking Debian)
  const syncReal = await syncWslDotfiles({ ...sb.opts, dryRun: false, scan: false, wslAdapter });
  assert.equal(syncReal.ok, true);
  // The ORIGINAL WSL file is backed up inside the distro before the overwrite; the new file needs no backup.
  assert.deepEqual(backedUpInWsl, [{ distroName: 'Ubuntu', wslRel: '.claude/CLAUDE.md' }]);
  assert.deepEqual(syncReal.wslBackups.map((b) => b.wslRel), ['.claude/CLAUDE.md']);
  assert.equal(writtenToWsl.find((w) => w.wslRel === '.claude/CLAUDE.md').action, 'update');
  assert.equal(writtenToWsl.find((w) => w.wslRel === '.codex/AGENTS.md').action, 'create');
  assert.equal(writtenToWsl.length, 2);
  assert.ok(writtenToWsl.every((w) => w.distroName === 'Ubuntu'));
  assert.equal(probedDistros.includes('Debian'), false);

  // Explicit scan=true DOES probe Debian
  const cmpScan = await compareWslDotfiles({ ...sb.opts, scan: true, wslAdapter });
  assert.ok(probedDistros.includes('Debian'));
  assert.equal(cmpScan.distros.find((d) => d.distro === 'Debian').scanned, true);
});

// ─────────────────────────────────────────────────────────────────────────────
// 7. End-to-End CLI integration tests (`hm dotfiles ...`)
// ─────────────────────────────────────────────────────────────────────────────

test('#290 CLI: hm dotfiles <status|export|link|unlink> end-to-end with --source, --repo, --dry-run/-n, --yes, --json, and guards', (t) => {
  const sb = createSandbox('hm-290-cli-');
  t.after(() => sb.cleanup());

  // Seed host files + secret file
  writeFile(path.join(sb.homeDir, '.claude', 'CLAUDE.md'), '# CLI Host Claude Rules\n');
  writeFile(path.join(sb.homeDir, '.claude', '.credentials.json'), JSON.stringify({ token: FAKE_JWT }));
  writeFile(
    path.join(sb.homeDir, '.claude', 'settings.json'),
    JSON.stringify({ model: 'opus', apiKey: FAKE_ANTHROPIC_TOKEN }, null, 2)
  );

  // 1. Help & usage guards
  const helpRes = runHm(['dotfiles', '--help'], sb.env);
  assert.equal(helpRes.status, 0);
  assert.match(helpRes.stdout, /hm dotfiles <status\|link\|unlink\|export\|protect>/);

  const missingSub = runHm(['dotfiles'], sb.env);
  assert.equal(missingSub.status, 2);

  const badDryRunOnStatus = runHm(['dotfiles', 'status', '--dry-run'], sb.env);
  assert.equal(badDryRunOnStatus.status, 2);

  const badScanWithoutWsl = runHm(['dotfiles', 'status', '--scan'], sb.env);
  assert.equal(badScanWithoutWsl.status, 2);

  // 2. Non-interactive export without --yes fails fast with exit 2
  const noYes = runHm(['dotfiles', 'export', '--source', sb.sourceDir, '--no-input'], sb.env);
  assert.equal(noYes.status, 2);

  // 3. Dry-run export (-n) succeeds and writes nothing
  const expDry = runHm(['dotfiles', 'export', '--source', sb.sourceDir, '-n', '--json'], sb.env);
  assert.equal(expDry.status, 0, expDry.stderr);
  const expDryJson = JSON.parse(expDry.stdout);
  assert.equal(expDryJson.ok, true);
  assert.equal(expDryJson.dryRun, true);
  assert.deepEqual(fs.readdirSync(sb.sourceDir), []);

  // 4. Real export with --yes --json
  const expReal = runHm(['dotfiles', 'export', '--source', sb.sourceDir, '--yes', '--json'], sb.env);
  assert.equal(expReal.status, 0, expReal.stderr);
  const expJson = JSON.parse(expReal.stdout);
  assert.equal(expJson.ok, true);
  assert.ok(expJson.exported.some((e) => e.repoKey === 'rules/claude/CLAUDE.md'));
  assert.ok(expJson.exported.some((e) => e.repoKey === 'configs/claude/settings.json' && e.redacted === true));
  assert.equal(fs.existsSync(path.join(sb.sourceDir, '.claude', '.credentials.json')), false);

  // 5. Status with --repo alias works identically to --source
  const stRes = runHm(['dotfiles', 'status', '--repo', sb.sourceDir, '--json'], sb.env);
  assert.equal(stRes.status, 0, stRes.stderr);
  const stJson = JSON.parse(stRes.stdout);
  assert.equal(stJson.ok, true);
  assert.equal(stJson.summary.conflict, 2); // host files exist as unmanaged files before linking

  // 6. #643: the live settings.json still holds the API key that the exported copy redacted, so link refuses
  //    to replace it; once the key moves to an environment variable reference, link proceeds.
  const refused = runHm(['dotfiles', 'link', '--source', sb.sourceDir, '-n', '--json'], sb.env);
  assert.equal(refused.status, 1);
  assert.match(refused.stderr + refused.stdout, /ESECRETLOSS|redacted source copy would drop/);
  writeFile(
    path.join(sb.homeDir, '.claude', 'settings.json'),
    JSON.stringify({ model: 'opus', apiKey: '${ANTHROPIC_API_KEY}' }, null, 2)
  );

  // Dry-run link (-n) previews without mutating
  const linkDry = runHm(['dotfiles', 'link', '--source', sb.sourceDir, '-n', '--json'], sb.env);
  assert.equal(linkDry.status, 0, linkDry.stderr);
  const linkDryJson = JSON.parse(linkDry.stdout);
  assert.equal(linkDryJson.dryRun, true);
  assert.equal(linkDryJson.linked.length, 2);

  // 7. Real link with --yes --json creates pre-mutation backup and symlinks targets
  const linkReal = runHm(['dotfiles', 'link', '--source', sb.sourceDir, '--yes', '--json'], sb.env);
  assert.equal(linkReal.status, 0, linkReal.stderr);
  const linkJson = JSON.parse(linkReal.stdout);
  assert.equal(linkJson.ok, true);
  assert.ok(linkJson.backupSnapshotId);
  assertLinkedOrManagedCopy(
    path.join(sb.homeDir, '.claude', 'CLAUDE.md'),
    path.join(sb.sourceDir, 'rules', 'claude', 'CLAUDE.md'),
    linkJson.linked.find((e) => e.repoKey === 'rules/claude/CLAUDE.md').method
  );

  // 8. Status after link shows all linked
  const stLinked = runHm(['dotfiles', 'status', '--source', sb.sourceDir, '--json'], sb.env);
  assert.equal(stLinked.status, 0, stLinked.stderr);
  const stLinkedJson = JSON.parse(stLinked.stdout);
  assert.equal(stLinkedJson.summary.linked, 2);

  // 9. Unlink with --yes --json cleanly unlinks managed links and takes backup
  const unlRes = runHm(['dotfiles', 'unlink', '--source', sb.sourceDir, '--yes', '--json'], sb.env);
  assert.equal(unlRes.status, 0, unlRes.stderr);
  const unlJson = JSON.parse(unlRes.stdout);
  assert.equal(unlJson.ok, true);
  assert.equal(unlJson.unlinked.length, 2);
  assert.ok(unlJson.backupSnapshotId);
  assert.equal(fs.existsSync(path.join(sb.homeDir, '.claude', 'CLAUDE.md')), false);

  // 10. Shell completions include dotfiles
  for (const shell of ['bash', 'zsh', 'pwsh']) {
    const comp = runHm(['completion', shell], sb.env);
    assert.equal(comp.status, 0);
    assert.ok(comp.stdout.includes('dotfiles'), `${shell} completion must include dotfiles`);
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// 8. Review regressions (Codex P1/P2 findings on #290)
// ─────────────────────────────────────────────────────────────────────────────

const POSIX_ONLY = { skip: process.platform === 'win32' ? 'needs POSIX symlinks/modes' : false };

function noSymlinkFs() {
  return new Proxy(fs, {
    get(target, prop) {
      if (prop === 'symlinkSync') {
        return () => {
          throw Object.assign(new Error('EPERM: symlink disabled'), { code: 'EPERM' });
        };
      }
      const val = target[prop];
      return typeof val === 'function' ? val.bind(target) : val;
    },
  });
}

test('#290 review: backup must cover every replaced file; a skipped or uncaptured target aborts before mutation', (t) => {
  const sb = createSandbox('hm-290-coverage-');
  t.after(() => sb.cleanup());
  const hostRulePath = path.join(sb.homeDir, '.claude', 'CLAUDE.md');
  writeFile(hostRulePath, '# Original\n');
  writeFile(path.join(sb.sourceDir, 'rules', 'claude', 'CLAUDE.md'), '# Repo\n');

  const skippedTarget = linkDotfiles(sb.sourceDir, {
    ...sb.opts,
    backupFn: () => ({
      ok: true,
      snapshot: { id: 'snap-1', entries: [], skipped: [{ path: hostRulePath, reason: 'exceeds-size-cap' }] },
    }),
  });
  assert.equal(skippedTarget.code, 'BACKUP_FAILED');
  assert.match(skippedTarget.error, /skipped a file that would be replaced/);

  const uncaptured = linkDotfiles(sb.sourceDir, {
    ...sb.opts,
    backupFn: () => ({ ok: true, snapshot: { id: 'snap-2', entries: [], skipped: [] } }),
  });
  assert.equal(uncaptured.code, 'BACKUP_FAILED');
  assert.match(uncaptured.error, /did not capture 1 file/);
  assert.equal(fs.readFileSync(hostRulePath, 'utf8'), '# Original\n');
  assert.equal(fs.lstatSync(hostRulePath).isSymbolicLink(), false);

  // Children of a replaced directory count too.
  const skillTarget = path.join(sb.homeDir, '.agents', 'skills', 'cov-skill');
  writeFile(path.join(skillTarget, 'SKILL.md'), '# host skill\n');
  writeFile(path.join(skillTarget, 'notes', 'deep.md'), '# deep\n');
  writeFile(path.join(sb.sourceDir, 'skills', 'agents', 'cov-skill', 'SKILL.md'), '# repo skill\n');
  const dirChild = linkDotfiles(sb.sourceDir, {
    ...sb.opts,
    backupFn: () => ({
      ok: true,
      snapshot: {
        id: 'snap-3',
        entries: [{ path: hostRulePath, kind: 'file' }, { path: path.join(skillTarget, 'SKILL.md'), kind: 'file' }],
        skipped: [],
      },
    }),
  });
  assert.equal(dirChild.code, 'BACKUP_FAILED');
  assert.equal(fs.existsSync(path.join(skillTarget, 'notes', 'deep.md')), true);
});

test('#290 review: rejects source/target physical overlap and targets physically outside host roots', POSIX_ONLY, (t) => {
  const sb = createSandbox('hm-290-overlap-');
  t.after(() => sb.cleanup());

  // Mirror layout with the home directory itself as --source maps the file onto itself.
  const selfPath = path.join(sb.homeDir, '.claude', 'CLAUDE.md');
  writeFile(selfPath, '# Do not destroy me\n');
  for (const dryRun of [true, false]) {
    const res = linkDotfiles(sb.homeDir, { ...sb.opts, dryRun });
    assert.equal(res.ok, false);
    assert.equal(res.code, 'EOVERLAP');
  }
  assert.equal(fs.readFileSync(selfPath, 'utf8'), '# Do not destroy me\n');
  assert.equal(fs.lstatSync(selfPath).isSymbolicLink(), false);

  // A symlinked parent moves the target outside every allowed host root.
  const outside = path.join(sb.root, 'elsewhere');
  fs.mkdirSync(outside, { recursive: true });
  fs.symlinkSync(outside, path.join(sb.homeDir, '.codex'));
  writeFile(path.join(sb.sourceDir, 'rules', 'codex', 'AGENTS.md'), '# Repo codex\n');
  const res = linkDotfiles(sb.sourceDir, sb.opts);
  assert.equal(res.linked.length, 0);
  assert.equal(res.excluded.find((e) => e.relPath === 'rules/codex/AGENTS.md').reason, 'outside-root');
  assert.deepEqual(fs.readdirSync(outside), []);
});

test('#290 review: export keeps every output physically inside the destination and checks symlink referents', POSIX_ONLY, (t) => {
  const sb = createSandbox('hm-290-export-escape-');
  t.after(() => sb.cleanup());
  writeFile(path.join(sb.homeDir, '.claude', 'CLAUDE.md'), '# Rules\n');
  writeFile(path.join(sb.homeDir, '.agents', 'skills', 'esc-skill', 'SKILL.md'), '# Skill\n');
  writeFile(path.join(sb.homeDir, '.agents', 'skills', 'esc-skill', 'sub', 'more.md'), '# More\n');

  // Host symlinks whose physical referent is protected or outside the approved roots.
  writeFile(path.join(sb.homeDir, '.claude', '.credentials.json'), JSON.stringify({ note: 'x' }));
  fs.mkdirSync(path.join(sb.homeDir, '.codex'), { recursive: true });
  fs.symlinkSync(path.join(sb.homeDir, '.claude', '.credentials.json'), path.join(sb.homeDir, '.codex', 'AGENTS.md'));
  const outsideFile = path.join(sb.root, 'outside', 'GEMINI.md');
  writeFile(outsideFile, '# outside\n');
  fs.mkdirSync(path.join(sb.homeDir, '.gemini'), { recursive: true });
  fs.symlinkSync(outsideFile, path.join(sb.homeDir, '.gemini', 'GEMINI.md'));

  // Destination with redirected directories: the entry root and a nested skill subdirectory.
  const leak = path.join(sb.root, 'leak');
  fs.mkdirSync(leak, { recursive: true });
  fs.symlinkSync(leak, path.join(sb.sourceDir, 'rules'));
  fs.mkdirSync(path.join(sb.sourceDir, 'skills', 'agents', 'esc-skill'), { recursive: true });
  fs.symlinkSync(leak, path.join(sb.sourceDir, 'skills', 'agents', 'esc-skill', 'sub'));

  const exp = exportDotfiles(sb.sourceDir, sb.opts);
  assert.equal(exp.ok, true);
  const keys = exp.exported.map((e) => e.repoKey);
  assert.equal(keys.includes('rules/claude/CLAUDE.md'), false);
  assert.equal(keys.includes('rules/codex/AGENTS.md'), false);
  assert.equal(keys.includes('rules/gemini/GEMINI.md'), false);
  assert.deepEqual(fs.readdirSync(leak), []);
  const reasons = new Map(exp.skipped.map((s) => [s.path, s.reason]));
  assert.equal(reasons.get(path.join(sb.homeDir, '.claude', 'CLAUDE.md')), 'export-path-escape');
  assert.equal(reasons.get(path.join(sb.homeDir, '.codex', 'AGENTS.md')), 'protected-auth');
  assert.equal(reasons.get(path.join(sb.homeDir, '.gemini', 'GEMINI.md')), 'symlink-escape');
  assert.equal(reasons.get(path.join(sb.homeDir, '.agents', 'skills', 'esc-skill', 'sub', 'more.md')), 'export-path-escape');
  // The safe part of the skill is still exported.
  assert.equal(fs.existsSync(path.join(sb.sourceDir, 'skills', 'agents', 'esc-skill', 'SKILL.md')), true);
});

test('#290 review: rejects nonportable names and incomplete directory inventories', POSIX_ONLY, (t) => {
  const sb = createSandbox('hm-290-inventory-');
  t.after(() => sb.cleanup());

  // A literal backslash is one POSIX filename; it must not be converted into `rules/claude/CLAUDE.md`.
  fs.writeFileSync(path.join(sb.sourceDir, 'rules\\claude\\CLAUDE.md'), '# sneaky\n');
  writeFile(path.join(sb.sourceDir, 'skills', 'agents', 'bs-skill', 'SKILL.md'), '# ok\n');
  fs.writeFileSync(path.join(sb.sourceDir, 'skills', 'agents', 'bs-skill', 'a\\b.md'), '# sneaky\n');
  // A skill tree with an unexpected `.git` directory is not fully inventoried and must not be linked.
  writeFile(path.join(sb.sourceDir, 'skills', 'agents', 'git-skill', 'SKILL.md'), '# ok\n');
  writeFile(path.join(sb.sourceDir, 'skills', 'agents', 'git-skill', '.git', 'config'), '[core]\n');
  writeFile(path.join(sb.sourceDir, 'skills', 'agents', 'good-skill', 'SKILL.md'), '# good\n');

  const disc = discoverSourceDotfiles(sb.sourceDir, sb.opts);
  assert.deepEqual(disc.entries.map((e) => e.repoKey), ['skills/agents/good-skill']);
  const reasons = disc.excluded.map((e) => e.reason);
  assert.equal(reasons.filter((r) => r === 'nonportable-path').length, 2);
  assert.equal(disc.excluded.find((e) => e.relPath === 'skills/agents/git-skill').reason, 'excluded-dir');

  // A managed directory copy is "unchanged" only when the whole tree was inventoried.
  const opts = { ...sb.opts, fsOps: noSymlinkFs() };
  const linked = linkDotfiles(sb.sourceDir, opts);
  assert.equal(linked.linked[0].method, 'copy');
  const target = path.join(sb.homeDir, '.agents', 'skills', 'good-skill');
  writeFile(path.join(target, 'cache', 'user-data.md'), '# user data the hash never saw\n');
  const unl = unlinkDotfiles({ ...opts, sourceDir: sb.sourceDir });
  assert.equal(unl.unlinked.length, 0);
  assert.equal(unl.skipped[0].reason, 'drifted-local-edits');
  assert.equal(fs.existsSync(path.join(target, 'cache', 'user-data.md')), true);
});

test('#290 review: redaction covers CLI credentials, argv pairs, large files and stays valid TOML', () => {
  // Markdown: shared CLI-argument redaction, ordinary documentation links and commands preserved.
  const md = redactDotfileContent(
    'See https://docs.example.com/guide#auth. Run `git push -u origin main`.\ncurl --user bob:hunter2pass https://api.example.com\ntool --token abc123def456 --password=pw-123456\n',
    'rules/claude/CLAUDE.md'
  );
  assert.equal(md.refused, null);
  assert.equal(md.content.includes('hunter2pass'), false);
  assert.equal(md.content.includes('abc123def456'), false);
  assert.equal(md.content.includes('pw-123456'), false);
  assert.ok(md.content.includes('https://docs.example.com/guide#auth'));
  assert.ok(md.content.includes('git push -u origin main'));
  assert.equal(detectPlaintextSecrets(md.content, 'rules/claude/CLAUDE.md'), false);
  assert.equal(detectPlaintextSecrets('run tool --token abc123def456\n', 'rules/claude/CLAUDE.md'), true);
  assert.equal(detectPlaintextSecrets('run tool --token ${MY_TOKEN}\n', 'rules/claude/CLAUDE.md'), false);

  // JSON argv arrays: flag and value are redacted as a unit.
  const json = redactDotfileContent(
    JSON.stringify({ mcpServers: { a: { args: ['--token', 'plain-value-1', '--port', '8080', '--password', '${PW}', '-y'] } } }),
    'configs/claude/settings.json'
  );
  assert.deepEqual(JSON.parse(json.content).mcpServers.a.args, ['--token', '[REDACTED]', '--port', '8080', '--password', '${PW}', '-y']);
  assert.equal(json.redacted, true);

  // TOML: quoted replacement, no `[REDACTED]]`, argv pairs, env tables, inline tables; output re-parses.
  // Key name and values are assembled at runtime so secret scanners do not flag the fixtures.
  const keyName = ['api', 'key'].join('_');
  const liveValue = ['live', 'secret', '123456'].join('-');
  const toml = [
    `# ${keyName} = "commented-secret-1"`,
    'model = "gpt"',
    `${keyName} = "${liveValue}"`,
    'retries = 3',
    '[mcp_servers.gh]',
    'args = ["--token", "argv-secret-1", "-y"]',
    'opts = { password = "inline-secret-1", depth = 2 }',
    '[mcp_servers.gh.env]',
    `GITHUB_TOKEN = "${FAKE_GITHUB_TOKEN}"`,
    'SAFE = "1"',
    '',
  ].join('\n');
  const red = redactDotfileContent(toml, 'configs/codex/config.toml');
  assert.equal(red.refused, null);
  for (const secret of ['commented-secret-1', liveValue, 'argv-secret-1', 'inline-secret-1', FAKE_GITHUB_TOKEN]) {
    assert.equal(red.content.includes(secret), false, `leaked ${secret}`);
  }
  assert.equal(red.content.includes('[REDACTED]]'), false);
  assert.ok(red.content.includes(`${keyName} = "[REDACTED]"`));
  assert.ok(red.content.includes('args = ["--token", "[REDACTED]", "-y"]'));
  assert.ok(red.content.includes('opts = { password = "[REDACTED]", depth = 2 }'));
  assert.ok(red.content.includes('GITHUB_TOKEN = "[REDACTED]"'));
  assert.ok(red.content.includes('retries = 3') && red.content.includes('SAFE = "1"'));
  assert.equal(detectPlaintextSecrets(red.content, 'configs/codex/config.toml'), false);
  assert.equal(redactDotfileContent(red.content, 'configs/codex/config.toml').content, red.content);
  // Broken TOML that needs redaction is refused, never written half-redacted.
  const broken = redactDotfileContent(`${keyName} = "${liveValue}\nmodel = [oops\n`, 'configs/codex/config.toml');
  assert.equal(broken.refused, 'redaction-invalid-toml');
  assert.equal(broken.content, '');

  // > 256 KiB: nothing is truncated; head and tail survive and the tail secret is redacted.
  const big = `# head marker\n${'setting_line = "value"\n'.repeat(16000)}password = "tail-secret-1"\n# tail marker\n`;
  assert.ok(big.length > 256 * 1024);
  const bigRed = redactDotfileContent(big, 'hooks/claude/hooks/big.conf');
  assert.equal(bigRed.refused, null);
  assert.ok(bigRed.content.startsWith('# head marker\n'));
  assert.ok(bigRed.content.endsWith('# tail marker\n'));
  assert.equal(bigRed.content.includes('tail-secret-1'), false);
  assert.equal(bigRed.content.split('\n').length, big.split('\n').length);
  // No safe split point: refused instead of truncated.
  const unsplittable = redactDotfileContent('x'.repeat(300 * 1024), 'hooks/claude/hooks/blob.conf');
  assert.equal(unsplittable.refused, 'exceeds-safe-redaction-bounds');
  assert.equal(unsplittable.content, '');
});

test('#290 review: export and managed copy keep the owner execute bit of hooks', POSIX_ONLY, (t) => {
  const sb = createSandbox('hm-290-execbit-');
  t.after(() => sb.cleanup());
  const hook = path.join(sb.homeDir, '.claude', 'hooks', 'run.sh');
  const plain = path.join(sb.homeDir, '.claude', 'hooks', 'data.txt');
  writeFile(hook, '#!/bin/sh\necho ok\n');
  writeFile(plain, 'data\n');
  fs.chmodSync(hook, 0o755);
  fs.chmodSync(plain, 0o644);

  const exp = exportDotfiles(sb.sourceDir, sb.opts);
  assert.equal(exp.ok, true);
  const exportedHook = path.join(sb.sourceDir, 'hooks', 'claude', 'hooks', 'run.sh');
  assert.equal(fs.statSync(exportedHook).mode & 0o777, 0o700);
  assert.equal(fs.statSync(path.join(sb.sourceDir, 'hooks', 'claude', 'hooks', 'data.txt')).mode & 0o777, 0o600);

  fs.rmSync(path.join(sb.homeDir, '.claude'), { recursive: true, force: true });
  const linked = linkDotfiles(sb.sourceDir, { ...sb.opts, preferCopy: true });
  assert.equal(linked.ok, true);
  assert.equal(fs.statSync(hook).mode & 0o777, 0o700);
  assert.equal(fs.statSync(plain).mode & 0o777, 0o600);
});

test('#290 review: link/unlink hold a lock; status reports deleted sources; unlink checks dangling links', POSIX_ONLY, async (t) => {
  const sb = createSandbox('hm-290-lock-');
  t.after(() => sb.cleanup());
  const srcClaude = path.join(sb.sourceDir, 'rules', 'claude', 'CLAUDE.md');
  const srcCodex = path.join(sb.sourceDir, 'rules', 'codex', 'AGENTS.md');
  writeFile(srcClaude, '# Repo claude\n');
  writeFile(srcCodex, '# Repo codex\n');
  const lockPath = path.join(sb.configDir, 'dotfiles.lock');

  // A live owner blocks link and unlink; nothing is mutated.
  fs.writeFileSync(lockPath, JSON.stringify({ pid: process.pid, token: 'other', createdAt: new Date().toISOString() }));
  const blocked = linkDotfiles(sb.sourceDir, { ...sb.opts, lockTimeoutMs: 80 });
  assert.equal(blocked.code, 'ELOCKED');
  assert.equal(fs.existsSync(path.join(sb.homeDir, '.claude', 'CLAUDE.md')), false);
  assert.equal(unlinkDotfiles({ ...sb.opts, sourceDir: sb.sourceDir, lockTimeoutMs: 80 }).code, 'ELOCKED');
  // Dry-run is read-only and does not need the lock.
  assert.equal(linkDotfiles(sb.sourceDir, { ...sb.opts, dryRun: true }).ok, true);

  // A dead owner is reclaimed, and the lock is released afterwards.
  fs.writeFileSync(lockPath, JSON.stringify({ pid: 2147483646, token: 'dead', createdAt: new Date().toISOString() }));
  const linked = linkDotfiles(sb.sourceDir, sb.opts);
  assert.equal(linked.ok, true);
  assert.equal(linked.linked.length, 2);
  assert.equal(fs.existsSync(lockPath), false);

  // Deleted source: status still reports the tracked entry as a broken link.
  fs.rmSync(srcCodex);
  const st = await getDotfilesStatus({ ...sb.opts, sourceDir: sb.sourceDir });
  assert.equal(st.summary.brokenLink, 1);
  const broken = st.items.find((i) => i.repoKey === 'rules/codex/AGENTS.md');
  assert.equal(broken.status, 'broken-link');
  assert.equal(broken.sourceMissing, true);

  // Dangling link that no longer points at the stored source is not ours to remove.
  const claudeTarget = path.join(sb.homeDir, '.claude', 'CLAUDE.md');
  fs.rmSync(claudeTarget);
  fs.symlinkSync(path.join(sb.root, 'user-owned-missing-target.md'), claudeTarget);
  const unl = unlinkDotfiles({ ...sb.opts, sourceDir: sb.sourceDir });
  assert.equal(unl.ok, true, JSON.stringify(unl.errors));
  assert.equal(unl.skipped.find((s) => s.repoKey === 'rules/claude/CLAUDE.md').reason, 'unmanaged-symlink');
  assert.equal(fs.lstatSync(claudeTarget).isSymbolicLink(), true);
  // Dangling link whose text still equals the stored source is removed.
  assert.deepEqual(unl.unlinked.map((u) => u.repoKey), ['rules/codex/AGENTS.md']);
  assert.equal(fs.existsSync(lockPath), false);
});

test('#290 review: WSL create needs probe status `missing`, overwrite needs a WSL backup, probe errors fail the sync', async (t) => {
  const sb = createSandbox('hm-290-wsl-guard-');
  t.after(() => sb.cleanup());
  writeFile(path.join(sb.homeDir, '.claude', 'CLAUDE.md'), '# Host claude\n');
  writeFile(path.join(sb.homeDir, '.codex', 'AGENTS.md'), '# Host codex\n');
  writeFile(path.join(sb.homeDir, '.gemini', 'GEMINI.md'), '# Host gemini\n');

  const written = [];
  const makeAdapter = (extra = {}) => ({
    async listDistros() {
      return {
        available: true,
        distros: [
          { name: 'Ubuntu', state: 'Running' },
          { name: 'Broken', state: 'Running' },
          { name: 'Debian', state: 'Stopped' },
        ],
      };
    },
    async probeDistro(name) {
      if (name === 'Broken') return { ok: false, error: 'node: command not found' };
      return {
        ok: true,
        home: '/home/dev',
        // AGENTS.md is a symlink in WSL, GEMINI.md has no status at all: neither may be created.
        statuses: { 'rules/codex/AGENTS.md': 'symlink' },
        files: { 'rules/claude/CLAUDE.md': { wslRel: '.claude/CLAUDE.md', sha256: 'x', text: '# WSL claude\n' } },
      };
    },
    async writeFile(distro, wslRel) {
      written.push(wslRel);
      return { ok: true };
    },
    ...extra,
  });

  const cmp = await compareWslDotfiles({ ...sb.opts, wslAdapter: makeAdapter() });
  const ubuntu = cmp.distros.find((d) => d.distro === 'Ubuntu');
  assert.equal(ubuntu.entries.find((e) => e.repoKey === 'rules/codex/AGENTS.md').status, 'wsl-blocked');
  assert.equal(ubuntu.entries.find((e) => e.repoKey === 'rules/codex/AGENTS.md').wslStatus, 'symlink');
  assert.equal(ubuntu.entries.find((e) => e.repoKey === 'rules/gemini/GEMINI.md').status, 'wsl-blocked');
  assert.equal(ubuntu.summary.hostOnly, 0);

  // No backupFile: the overwrite is refused; the probe failure on a running distro is a failure too.
  const res = await syncWslDotfiles({ ...sb.opts, wslAdapter: makeAdapter() });
  assert.equal(res.ok, false);
  assert.equal(res.code, 'PARTIAL_FAILURE');
  assert.deepEqual(written, []);
  assert.ok(res.errors.some((e) => e.distro === 'Broken' && /probe failed/i.test(e.error)));
  assert.ok(res.errors.some((e) => e.repoKey === 'rules/claude/CLAUDE.md' && /backup of the original failed/.test(e.error)));
  assert.deepEqual(res.skippedDistros.map((d) => d.distro), ['Debian']);
  assert.deepEqual(res.skipped.map((s) => s.reason).sort(), ['wsl-symlink', 'wsl-unknown']);

  // A failing WSL backup also refuses the overwrite.
  const failingBackup = await syncWslDotfiles({
    ...sb.opts,
    distro: 'Ubuntu',
    wslAdapter: makeAdapter({ backupFile: async () => ({ ok: false, error: 'disk full' }) }),
  });
  assert.equal(failingBackup.ok, false);
  assert.deepEqual(written, []);

  // Dry-run reports the probe failure as well; a selected distro that does not exist is an error.
  const dry = await syncWslDotfiles({ ...sb.opts, dryRun: true, wslAdapter: makeAdapter() });
  assert.equal(dry.ok, false);
  const missingDistro = await syncWslDotfiles({ ...sb.opts, distro: 'Nope', wslAdapter: makeAdapter() });
  assert.equal(missingDistro.ok, false);
});

test('#290 review: WSL probe and writer scripts (stdin payload, statuses, symlink refusal, in-distro backup, >64 KiB)', POSIX_ONLY, async (t) => {
  const sb = createSandbox('hm-290-wsl-script-');
  t.after(() => sb.cleanup());
  const wslHome = path.join(sb.root, 'wsl-home');
  fs.mkdirSync(path.join(wslHome, '.claude'), { recursive: true });
  const bigRules = `# Big rules\n${'A rule line that is long enough to matter.\n'.repeat(4000)}`;
  assert.ok(bigRules.length > 100 * 1024);
  writeFile(path.join(sb.homeDir, '.claude', 'CLAUDE.md'), `${bigRules}# host tail\n`);
  writeFile(path.join(sb.homeDir, '.codex', 'AGENTS.md'), '# Host codex\n');
  writeFile(path.join(sb.homeDir, '.gemini', 'GEMINI.md'), '# Host gemini\n');
  fs.writeFileSync(path.join(wslHome, '.claude', 'CLAUDE.md'), `${bigRules}# wsl tail\n`);
  // GEMINI.md is a symlink inside the simulated distro.
  const decoy = path.join(sb.root, 'decoy.md');
  fs.writeFileSync(decoy, 'decoy\n');
  fs.mkdirSync(path.join(wslHome, '.gemini'));
  fs.symlinkSync(decoy, path.join(wslHome, '.gemini', 'GEMINI.md'));

  const simEnv = { ...process.env, HOME: wslHome };
  const calls = [];
  // Simulate `wsl.exe -d <distro> -- bash -lc <script>` with a local bash whose HOME is the fake distro home.
  const wslExec = async (cmd, args, execOpts) => {
    calls.push({ kind: 'probe', cmd, args, execOpts });
    const r = spawnSync('bash', ['-c', args[args.length - 1]], { env: simEnv, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
    return { code: r.status, stdout: r.stdout, stderr: r.stderr, error: null };
  };
  const wslExecWithStdin = async (cmd, args, input) => {
    calls.push({ kind: 'write', cmd, args, input });
    const r = spawnSync('bash', ['-c', args[args.length - 1]], { env: simEnv, input, encoding: 'utf8' });
    return { code: r.status, stdout: r.stdout, stderr: r.stderr, error: null };
  };
  const wslAdapter = {
    async listDistros() {
      return { available: true, distros: [{ name: 'Ubuntu', state: 'Running' }] };
    },
  };
  const opts = { ...sb.opts, wslAdapter, wslExec, wslExecWithStdin, systemRootFs: FAKE_SYSTEM_ROOT_FS };

  // R3 P1-3: without a resolvable system root nothing is spawned (never a bare `wsl.exe` from PATH).
  const unresolved = await compareWslDotfiles({ ...opts, systemRootFs: UNRESOLVED_SYSTEM_ROOT_FS });
  assert.equal(unresolved.distros[0].scanned, false);
  assert.match(unresolved.distros[0].error, /Unable to resolve wsl\.exe/);
  assert.equal(calls.length, 0);

  const cmp = await compareWslDotfiles(opts);
  const entries = new Map(cmp.distros[0].entries.map((e) => [e.repoKey, e]));
  // The > 64 KiB file came back whole (a cut probe would fail JSON parsing and the distro would not be scanned).
  assert.equal(cmp.distros[0].scanned, true);
  assert.equal(entries.get('rules/claude/CLAUDE.md').status, 'different');
  assert.equal(entries.get('rules/codex/AGENTS.md').status, 'host-only');
  assert.equal(entries.get('rules/gemini/GEMINI.md').status, 'wsl-blocked');
  assert.equal(entries.get('rules/gemini/GEMINI.md').wslStatus, 'symlink');
  assert.ok(calls[0].execOpts.maxStdoutBytes > 2 * 1024 * 1024, 'probe output bound must be explicit');

  const res = await syncWslDotfiles(opts);
  assert.equal(res.ok, true, JSON.stringify(res.errors));
  assert.equal(res.synced.length, 2);
  assert.equal(fs.readFileSync(path.join(wslHome, '.claude', 'CLAUDE.md'), 'utf8'), `${bigRules}# host tail\n`);
  assert.equal(fs.readFileSync(path.join(wslHome, '.codex', 'AGENTS.md'), 'utf8'), '# Host codex\n');
  assert.equal(fs.readFileSync(decoy, 'utf8'), 'decoy\n');
  // The original WSL content was backed up inside the distro before the overwrite.
  assert.equal(res.wslBackups.length, 1);
  assert.equal(fs.readFileSync(res.wslBackups[0].backupPath, 'utf8'), `${bigRules}# wsl tail\n`);
  assert.ok(res.wslBackups[0].backupPath.startsWith(fs.realpathSync(wslHome)));
  // Content and path travel over stdin; the writer command line is fixed.
  const writes = calls.filter((c) => c.kind === 'write');
  assert.equal(writes.length, 2);
  for (const w of writes) {
    assert.equal(w.args[w.args.length - 1], buildWslDotfilesWriterScript());
    assert.equal(w.args.join(' ').includes(Buffer.from('# Host codex\n').toString('base64')), false);
    assert.ok(JSON.parse(w.input).rel);
  }
  assert.equal(buildWslDotfilesProbeScript().includes('statuses'), true);
  // R3 P1-3: probe and writer were spawned through the resolved absolute path.
  assert.ok(calls.length >= 3);
  for (const c of calls) assert.equal(c.cmd, FAKE_WSL_EXE);
  // R3 P1-6: no staged temp or displaced original is left next to the written files.
  assert.deepEqual(stagingLeftovers(path.join(wslHome, '.claude')), []);
  assert.deepEqual(stagingLeftovers(path.join(wslHome, '.codex')), []);

  // R3 P1-6: a file edited inside the distro after the probe is not replaced; the edit stays in place.
  writeFile(path.join(sb.homeDir, '.codex', 'AGENTS.md'), '# Host codex v2\n');
  const wslCodex = path.join(wslHome, '.codex', 'AGENTS.md');
  const racedOpts = {
    ...opts,
    wslExecWithStdin: async (cmd, args, input) => {
      fs.writeFileSync(wslCodex, '# Concurrent WSL edit\n');
      return wslExecWithStdin(cmd, args, input);
    },
  };
  const raced = await syncWslDotfiles(racedOpts);
  assert.equal(raced.ok, false);
  assert.match(raced.errors[0].error, /changed-since-probe/);
  assert.equal(fs.readFileSync(wslCodex, 'utf8'), '# Concurrent WSL edit\n');
  assert.deepEqual(stagingLeftovers(path.join(wslHome, '.codex')), []);
  assert.equal(raced.wslBackups.length, 0);

  // Direct writer checks: never through a symlink, never over an existing file on create.
  const runWriter = (req) => {
    const r = spawnSync('bash', ['-c', buildWslDotfilesWriterScript()], { env: simEnv, input: JSON.stringify(req), encoding: 'utf8' });
    return { status: r.status, out: JSON.parse(r.stdout) };
  };
  const b64 = Buffer.from('evil\n').toString('base64');
  assert.deepEqual(runWriter({ rel: '.gemini/GEMINI.md', action: 'update', b64 }).out, { ok: false, error: 'symlink-or-non-regular-destination' });
  assert.equal(runWriter({ rel: '.codex/AGENTS.md', action: 'create', b64 }).out.error, 'destination-exists');
  fs.symlinkSync(sb.root, path.join(wslHome, '.cursor'));
  assert.equal(runWriter({ rel: '.cursor/rules.md', action: 'create', b64 }).out.error, 'symlink-or-non-directory-parent');
  assert.equal(runWriter({ rel: '../escape.md', action: 'create', b64 }).out.error, 'unsafe-path');
  assert.equal(runWriter({ rel: '.claude/CLAUDE.md', action: 'update', b64, expectSha: 'stale', stamp: 's' }).out.error, 'changed-since-probe');
  // R3 P1-6: an update without the probed hash is refused, and a refused update leaves the file in place.
  assert.equal(runWriter({ rel: '.claude/CLAUDE.md', action: 'update', b64, stamp: 's' }).out.error, 'missing-expected-hash');
  assert.equal(fs.readFileSync(path.join(wslHome, '.claude', 'CLAUDE.md'), 'utf8'), `${bigRules}# host tail\n`);
  assert.deepEqual(stagingLeftovers(path.join(wslHome, '.claude')), []);
  assert.equal(fs.readFileSync(decoy, 'utf8'), 'decoy\n');
  assert.equal(fs.existsSync(path.join(sb.root, 'rules.md')), false);
});

test('#290 review: `link --source --wsl` previews proposed host contents and reports partial failure with exit 1', async (t) => {
  const sb = createSandbox('hm-290-cli-wsl-');
  const savedEnv = {};
  for (const key of ['HOME', 'USERPROFILE', 'HM_CONFIG_DIR', 'HM_BACKUP_DIR', 'XDG_CONFIG_HOME', 'APPDATA', 'LOCALAPPDATA', 'HM_DOTFILES_DIR']) {
    savedEnv[key] = process.env[key];
    if (sb.env[key] === undefined) delete process.env[key];
    else process.env[key] = sb.env[key];
  }
  const savedExitCode = process.exitCode;
  t.after(() => {
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    process.exitCode = savedExitCode;
    sb.cleanup();
  });

  writeFile(path.join(sb.sourceDir, 'rules', 'claude', 'CLAUDE.md'), '# Repo claude\n');
  let failWrites = false;
  const wslAdapter = {
    async listDistros() {
      return { available: true, distros: [{ name: 'Ubuntu', state: 'Running' }] };
    },
    async probeDistro() {
      return { ok: true, home: '/home/dev', statuses: { 'rules/claude/CLAUDE.md': 'missing' }, files: {} };
    },
    async writeFile() {
      return failWrites ? { ok: false, error: 'simulated WSL write failure' } : { ok: true };
    },
  };
  const run = async (flagList) => {
    const logs = [];
    const logMock = t.mock.method(console, 'log', (line) => logs.push(String(line)));
    try {
      await cmdDotfiles({ flags: new Set(flagList), positional: ['link'], cliSourceDir: sb.sourceDir, wslAdapter });
    } finally {
      logMock.mock.restore();
    }
    return JSON.parse(logs.join('\n'));
  };

  // Dry-run: the host file does not exist yet, so the WSL plan must come from the proposed link contents.
  const dry = await run(['--json', '--wsl', '--dry-run']);
  assert.equal(dry.ok, true);
  assert.equal(dry.linked.length, 1);
  assert.deepEqual(dry.wsl.synced.map((s) => `${s.action}:${s.repoKey}`), ['create-in-wsl:rules/claude/CLAUDE.md']);
  assert.equal(fs.existsSync(path.join(sb.homeDir, '.claude', 'CLAUDE.md')), false);

  // Real run with a failing WSL write: host result is kept, overall result is a partial failure.
  failWrites = true;
  process.exitCode = undefined;
  const real = await run(['--json', '--wsl', '--yes']);
  assert.equal(real.ok, false);
  assert.equal(real.code, 'PARTIAL_FAILURE');
  assert.equal(real.linked.length, 1);
  assert.equal(real.wsl.ok, false);
  assert.equal(process.exitCode, 1);
  assert.equal(fs.existsSync(path.join(sb.homeDir, '.claude', 'CLAUDE.md')), true);
});

// ─────────────────────────────────────────────────────────────────────────────
// R2 review findings (P1 1-5, P2 6-16)
// ─────────────────────────────────────────────────────────────────────────────
import { resolveDotfilesEnv, loadDotfilesState } from '../src/dotfiles.js';
import { createPreMutationBackup } from '../src/backup.js';

test('#290 R2 redaction: fenced multiline secrets, URL lists and signed URLs, structured TOML, valid YAML/JSONC, shell short flags', (t) => {
  const sb = createSandbox('hm-290-r2-red-');
  t.after(() => sb.cleanup());

  // P1-1: a multiline credential inside a Markdown fence is redacted with its continuation lines.
  const md = redactDotfileContent(
    'Intro\n```yaml\npassword: |\n  hunter2-line-one\n  line-two-secret\nname: demo\n```\nSee https://example.com/docs?page=2#section\n',
    'rules/claude/CLAUDE.md'
  );
  assert.equal(md.refused, null);
  for (const leaked of ['hunter2-line-one', 'line-two-secret']) assert.equal(md.content.includes(leaked), false, leaked);
  assert.ok(md.content.includes('```yaml') && md.content.includes('name: demo'));
  assert.ok(md.content.includes('https://example.com/docs?page=2#section'));
  assert.equal(detectPlaintextSecrets(md.content, 'rules/claude/CLAUDE.md'), false);
  assert.equal(
    detectPlaintextSecrets('```yaml\npassword: [REDACTED]\n  leftover-continuation-line\n```\n', 'rules/claude/CLAUDE.md'),
    true
  );

  // P1-2: every URL of a comma-separated list is checked; signed URL parameters are redacted.
  const urlPw = ['pw', 'fixture', '123456'].join('-');
  const sigValue = ['abcDEF', '1234567890', 'sigfixture'].join('');
  const urls = redactDotfileContent(
    [
      `List https://a.test/docs,https://bob:${urlPw}@b.test/x done`,
      `Azure https://s.test/f?sv=2024&sig=${sigValue}`,
      `AWS https://b.s3.test/o?X-Amz-Signature=${sigValue}`,
      `GCS https://g.test/o?X-Goog-Signature=${sigValue}`,
      'Plain https://example.com/guide?page=3',
      '',
    ].join('\n'),
    'rules/claude/CLAUDE.md'
  );
  assert.equal(urls.content.includes(urlPw), false);
  assert.equal(urls.content.includes(sigValue), false);
  assert.ok(urls.content.includes('https://a.test/docs,'));
  assert.ok(urls.content.includes('https://example.com/guide?page=3'));
  assert.equal(detectPlaintextSecrets(`x https://s.test/f?sv=1&sig=${sigValue}\n`, 'rules/claude/CLAUDE.md'), true);

  // P1-3: quoted keys in `http_headers` are caught by the structured TOML check before `link` accepts them.
  const headerValue = ['plain', 'header', 'value', '0123456789'].join('');
  const secretToml = `[mcp_servers.a.http_headers]\n"X-Api-Key" = "${headerValue}"\n`;
  assert.equal(detectPlaintextSecrets(secretToml, 'configs/codex/config.toml'), true);
  assert.equal(
    detectPlaintextSecrets('model_max_output_tokens = 4096\n[projects."/tmp/x"]\ntrust_level = "trusted"\n', 'configs/codex/config.toml'),
    false
  );
  writeFile(path.join(sb.sourceDir, 'configs', 'codex', 'config.toml'), secretToml);
  writeFile(path.join(sb.sourceDir, 'skills', 'agents', 'demo', 'SKILL.md'), '# Demo\n');
  writeFile(path.join(sb.sourceDir, 'skills', 'agents', 'demo', 'server.toml'), secretToml);
  const disc = discoverSourceDotfiles(sb.sourceDir, sb.opts);
  assert.deepEqual(disc.entries.map((e) => e.repoKey), []);
  assert.deepEqual(
    disc.excluded.filter((e) => e.reason === 'secret-content').map((e) => path.basename(e.path)).sort(),
    ['config.toml', 'server.toml']
  );

  // P2-15: home paths in quoted TOML table segments are made portable.
  const toml = redactDotfileContent(
    `[projects."${sb.homeDir}/src/repo"]\ntrust_level = "trusted"\n`,
    'configs/codex/config.toml',
    { homeDir: sb.homeDir }
  );
  assert.equal(toml.refused, null);
  assert.ok(toml.content.includes('[projects."~/src/repo"]'));
  assert.equal(toml.content.includes(sb.homeDir), false);

  // P2-12: redacted YAML and JSONC stay valid.
  const yaml = redactDotfileContent(
    `model:\n  provider: anthropic\n  api_key: ${FAKE_ANTHROPIC_TOKEN}\nkeys:\n  - token: ${FAKE_GITHUB_TOKEN}\nproviders:\n  x: {api_key: ${FAKE_ANTHROPIC_TOKEN}, base: "https://x.test"}\ndone: [REDACTED]\n`,
    'configs/hermes/config.yaml'
  );
  assert.equal(yaml.refused, null);
  assert.equal(yaml.content.includes('[REDACTED]]'), false);
  assert.equal(yaml.content.includes(FAKE_ANTHROPIC_TOKEN) || yaml.content.includes(FAKE_GITHUB_TOKEN), false);
  assert.ok(yaml.content.includes('  api_key: "[REDACTED]"\n'));
  assert.ok(yaml.content.includes('  - token: "[REDACTED]"\n'));
  assert.ok(yaml.content.includes('x: {api_key: "[REDACTED]", base: "https://x.test"}'));
  assert.equal(redactDotfileContent(yaml.content, 'configs/hermes/config.yaml').content, yaml.content);

  const jsonc = redactDotfileContent(
    `{\n  // provider block\n  "provider": {\n    "apiKey": "${FAKE_ANTHROPIC_TOKEN}", // trailing\n    "name": "x",\n  },\n  "n": 1\n}\n`,
    'configs/opencode/opencode.jsonc'
  );
  assert.equal(jsonc.refused, null);
  assert.deepEqual(JSON.parse(jsonc.content), { provider: { apiKey: '[REDACTED]', name: 'x' }, n: 1 });
  const brokenJsonc = redactDotfileContent(`{ "apiKey": "${FAKE_ANTHROPIC_TOKEN}", oops\n`, 'configs/opencode/opencode.jsonc');
  assert.equal(brokenJsonc.refused, 'redaction-invalid-json');
  assert.equal(brokenJsonc.content, '');

  // P2-13: shell hooks keep `git push -u origin main`; real credentials after `-u` are still redacted.
  const curlCred = ['bob', 'hunter2fixture'].join(':');
  const sh = redactDotfileContent(
    `#!/bin/sh\ngit push -u origin main\ncurl -u ${curlCred} https://x.test\n`,
    'hooks/claude/hooks/pre-push.sh'
  );
  assert.equal(sh.refused, null);
  assert.ok(sh.content.includes('git push -u origin main\n'));
  assert.equal(sh.content.includes('hunter2fixture'), false);
});

test('#290 R2 export: refuses in-place redaction, includes hm-managed hook symlinks, bounds buffered skill bytes', POSIX_ONLY, (t) => {
  const sb = createSandbox('hm-290-r2-export-');
  t.after(() => sb.cleanup());
  const liveText = `# Rules\nNotes live in ${sb.homeDir}/notes.md\n`;
  const srcClaude = path.join(sb.sourceDir, 'rules', 'claude', 'CLAUDE.md');
  const srcCodex = path.join(sb.sourceDir, 'rules', 'codex', 'AGENTS.md');
  const srcHook = path.join(sb.sourceDir, 'hooks', 'claude', 'hooks', 'pre.sh');
  writeFile(srcClaude, liveText);
  writeFile(srcCodex, '# Codex\n');
  writeFile(srcHook, '#!/bin/sh\necho ok\n');
  const linked = linkDotfiles(sb.sourceDir, sb.opts);
  assert.equal(linked.ok, true, JSON.stringify(linked.errors));
  assert.equal(fs.lstatSync(path.join(sb.homeDir, '.claude', 'hooks', 'pre.sh')).isSymbolicLink(), true);
  // An untracked manual symlink in the hooks directory is not exported.
  const outside = path.join(sb.root, 'outside.sh');
  writeFile(outside, '#!/bin/sh\necho manual\n');
  fs.symlinkSync(outside, path.join(sb.homeDir, '.claude', 'hooks', 'manual.sh'));

  // P1-5: export into the linked repository must not rewrite the live file through the symlink.
  const inPlace = exportDotfiles(sb.sourceDir, sb.opts);
  assert.equal(inPlace.ok, true);
  assert.equal(fs.readFileSync(srcClaude, 'utf8'), liveText);
  assert.equal(inPlace.skipped.find((s) => s.path === path.join(sb.homeDir, '.claude', 'CLAUDE.md')).reason, 'export-in-place');
  assert.equal(inPlace.exported.find((e) => e.repoKey === 'rules/codex/AGENTS.md').action, 'unchanged');
  assert.equal(inPlace.exported.some((e) => e.repoKey === 'rules/claude/CLAUDE.md'), false);

  // P2-14: a separate export includes the tracked hook symlink through its referent.
  const dest = path.join(sb.root, 'export-out');
  const out = exportDotfiles(dest, sb.opts);
  assert.equal(out.ok, true);
  assert.ok(out.exported.some((e) => e.repoKey === 'hooks/claude/hooks/pre.sh'));
  assert.equal(fs.readFileSync(path.join(dest, 'hooks', 'claude', 'hooks', 'pre.sh'), 'utf8'), '#!/bin/sh\necho ok\n');
  assert.equal(out.exported.some((e) => e.repoKey === 'hooks/claude/hooks/manual.sh'), false);
  assert.ok(out.skipped.some((s) => s.path.endsWith('manual.sh')));
  assert.equal(fs.readFileSync(path.join(dest, 'rules', 'claude', 'CLAUDE.md'), 'utf8'), '# Rules\nNotes live in ~/notes.md\n');

  // P2-16: a skill whose redacted files exceed the aggregate cap is skipped whole.
  const skillDir = path.join(sb.homeDir, '.agents', 'skills', 'big');
  writeFile(path.join(skillDir, 'SKILL.md'), `# Big\n${'line of text\n'.repeat(60)}`);
  writeFile(path.join(skillDir, 'extra.md'), 'more text\n'.repeat(60));
  const capped = exportDotfiles(path.join(sb.root, 'export-capped'), { ...sb.opts, maxExportDirBytes: 1000 });
  assert.equal(capped.ok, true);
  assert.equal(capped.skipped.find((s) => s.path === skillDir).reason, 'exceeds-export-size-cap');
  assert.equal(capped.exported.some((e) => e.repoKey === 'skills/agents/big'), false);
  assert.equal(fs.existsSync(path.join(sb.root, 'export-capped', 'skills', 'agents', 'big')), false);
  const uncapped = exportDotfiles(path.join(sb.root, 'export-uncapped'), sb.opts);
  assert.equal(uncapped.exported.find((e) => e.repoKey === 'skills/agents/big').fileCount, 2);
});

test('#290 R2 link/unlink: state errors, target identity recheck, exclusive creation, ownership evidence, source switch', POSIX_ONLY, (t) => {
  const sb = createSandbox('hm-290-r2-link-');
  t.after(() => sb.cleanup());
  const src = path.join(sb.sourceDir, 'rules', 'claude', 'CLAUDE.md');
  const target = path.join(sb.homeDir, '.claude', 'CLAUDE.md');
  const statePath = path.join(sb.configDir, 'dotfiles-state.json');
  writeFile(src, '# Repo rules\n');

  // P2-11: an unreadable state file is an explicit error before any mutation; a missing one is empty state.
  assert.equal(loadDotfilesState(sb.opts).error, null);
  fs.writeFileSync(statePath, '{ "entries": ');
  assert.match(loadDotfilesState(sb.opts).error, /invalid JSON/);
  const badLink = linkDotfiles(sb.sourceDir, sb.opts);
  assert.equal(badLink.code, 'ESTATE');
  assert.equal(fs.existsSync(target), false);
  assert.equal(unlinkDotfiles({ ...sb.opts, sourceDir: sb.sourceDir }).code, 'ESTATE');
  assert.equal(fs.readFileSync(statePath, 'utf8'), '{ "entries": ');
  fs.rmSync(statePath);

  // P1-4: a file that appears at a planned-missing target is never deleted (symlink and copy tiers).
  const racingSymlinkFs = {
    ...fs,
    symlinkSync: (from, to, ...rest) => {
      createIfAbsent(to, 'appeared after planning');
      return fs.symlinkSync(from, to, ...rest);
    },
  };
  const raceSym = linkDotfiles(sb.sourceDir, { ...sb.opts, fsOps: racingSymlinkFs });
  assert.equal(raceSym.ok, false);
  assert.equal(raceSym.linked.length, 0);
  assert.equal(fs.readFileSync(target, 'utf8'), 'appeared after planning');
  fs.rmSync(target);
  const racingCopyFs = {
    ...fs,
    openSync: (p, flags, ...rest) => {
      if (p === target && flags === 'wx') createIfAbsent(p, 'appeared before copy');
      return fs.openSync(p, flags, ...rest);
    },
  };
  const raceCopy = linkDotfiles(sb.sourceDir, { ...sb.opts, preferCopy: true, fsOps: racingCopyFs });
  assert.equal(raceCopy.ok, false);
  assert.equal(fs.readFileSync(target, 'utf8'), 'appeared before copy');

  // P1-4: a target edited after the backup was collected is not replaced.
  const editAfterBackup = (text) => (action, targets, o) => {
    const res = createPreMutationBackup(action, targets, o);
    fs.writeFileSync(target, text);
    return res;
  };
  const changed = linkDotfiles(sb.sourceDir, { ...sb.opts, backupFn: editAfterBackup('edited after link backup') });
  assert.equal(changed.ok, false);
  assert.match(changed.errors[0].error, /changed after the pre-mutation backup/);
  assert.equal(fs.readFileSync(target, 'utf8'), 'edited after link backup');

  // ... and the same recheck protects `unlink`.
  const copied = linkDotfiles(sb.sourceDir, { ...sb.opts, preferCopy: true });
  assert.equal(copied.ok, true, JSON.stringify(copied.errors));
  assert.equal(copied.linked[0].method, 'copy');
  const unlChanged = unlinkDotfiles({ ...sb.opts, backupFn: editAfterBackup('edited after unlink backup') });
  assert.equal(unlChanged.ok, false);
  assert.match(unlChanged.errors[0].error, /changed after the pre-mutation backup/);
  assert.equal(fs.readFileSync(target, 'utf8'), 'edited after unlink backup');

  // P2-10: switching to another repository with an identical managed copy moves the record to the new source.
  writeFile(target, '# Repo rules\n');
  const repoB = path.join(sb.root, 'dotfiles-repo-b');
  const srcB = path.join(repoB, 'rules', 'claude', 'CLAUDE.md');
  writeFile(srcB, '# Repo rules\n');
  const switched = linkDotfiles(repoB, { ...sb.opts, preferCopy: true });
  assert.equal(switched.ok, true, JSON.stringify(switched.errors));
  assert.deepEqual(switched.unchanged.map((u) => u.repoKey), ['rules/claude/CLAUDE.md']);
  const stateAfter = loadDotfilesState(sb.opts);
  assert.equal(stateAfter.sourceDir, repoB);
  assert.equal(stateAfter.entries['rules/claude/CLAUDE.md'].sourcePath, srcB);
  const unlDefault = unlinkDotfiles(sb.opts);
  assert.equal(unlDefault.ok, true, JSON.stringify(unlDefault.errors));
  assert.deepEqual(unlDefault.unlinked.map((u) => u.repoKey), ['rules/claude/CLAUDE.md']);
  assert.equal(fs.existsSync(target), false);

  // P2-9: a manual symlink without a state record is left alone by `unlink --source`.
  fs.symlinkSync(src, target);
  const untracked = unlinkDotfiles({ ...sb.opts, sourceDir: sb.sourceDir });
  assert.equal(untracked.ok, true);
  assert.deepEqual(untracked.unlinked, []);
  assert.equal(untracked.skipped.find((s) => s.repoKey === 'rules/claude/CLAUDE.md').reason, 'untracked-symlink');
  assert.equal(fs.lstatSync(target).isSymbolicLink(), true);
  // `link` records the existing link; after that `unlink` removes it.
  assert.equal(linkDotfiles(sb.sourceDir, sb.opts).unchanged.length, 1);
  assert.deepEqual(unlinkDotfiles({ ...sb.opts, sourceDir: sb.sourceDir }).unlinked.map((u) => u.repoKey), ['rules/claude/CLAUDE.md']);
  assert.equal(fs.existsSync(target), false);
});

test('#290 R2 lock and env: HM_BACKUP_DIR, live owner keeps an old lock, stale recovery is bounded', POSIX_ONLY, (t) => {
  const sb = createSandbox('hm-290-r2-lock-');
  t.after(() => sb.cleanup());

  // P2-6: HM_BACKUP_DIR decides the default snapshot store; an explicit configDir still wins.
  const saved = { backup: process.env.HM_BACKUP_DIR, config: process.env.HM_CONFIG_DIR };
  t.after(() => {
    for (const [key, name] of [['backup', 'HM_BACKUP_DIR'], ['config', 'HM_CONFIG_DIR']]) {
      if (saved[key] === undefined) delete process.env[name];
      else process.env[name] = saved[key];
    }
  });
  const envBackupDir = path.join(sb.root, 'env-backups');
  process.env.HM_BACKUP_DIR = envBackupDir;
  process.env.HM_CONFIG_DIR = sb.configDir;
  assert.equal(resolveDotfilesEnv({}).backupDir, envBackupDir);
  assert.equal(resolveDotfilesEnv({ configDir: sb.configDir }).backupDir, path.join(sb.configDir, 'backups'));
  assert.equal(resolveDotfilesEnv({ backupDir: sb.backupDir }).backupDir, sb.backupDir);

  writeFile(path.join(sb.sourceDir, 'rules', 'claude', 'CLAUDE.md'), '# Repo rules\n');
  const target = path.join(sb.homeDir, '.claude', 'CLAUDE.md');
  const lockPath = path.join(sb.configDir, 'dotfiles.lock');
  const old = new Date(Date.now() - 20 * 60 * 1000);

  // P2-7: a live owner keeps its lock after the stale timeout.
  const liveRecord = JSON.stringify({ pid: process.pid, token: 'other', createdAt: old.toISOString() });
  fs.writeFileSync(lockPath, liveRecord);
  fs.utimesSync(lockPath, old, old);
  assert.equal(linkDotfiles(sb.sourceDir, { ...sb.opts, lockTimeoutMs: 80 }).code, 'ELOCKED');
  assert.equal(fs.readFileSync(lockPath, 'utf8'), liveRecord);
  assert.equal(fs.existsSync(target), false);
  fs.rmSync(lockPath);

  // P2-8: a stale lock that cannot be removed ends at the deadline instead of spinning.
  fs.mkdirSync(lockPath);
  fs.utimesSync(lockPath, old, old);
  const started = Date.now();
  assert.equal(linkDotfiles(sb.sourceDir, { ...sb.opts, lockTimeoutMs: 120 }).code, 'ELOCKED');
  assert.ok(Date.now() - started < 5000);
  fs.rmdirSync(lockPath);

  // An unreadable record is only reclaimed by age: fresh blocks, old is recovered.
  fs.writeFileSync(lockPath, 'not-json');
  assert.equal(linkDotfiles(sb.sourceDir, { ...sb.opts, lockTimeoutMs: 80 }).code, 'ELOCKED');
  fs.utimesSync(lockPath, old, old);
  const recovered = linkDotfiles(sb.sourceDir, { ...sb.opts, lockTimeoutMs: 80 });
  assert.equal(recovered.ok, true, JSON.stringify(recovered.errors));
  assert.equal(fs.existsSync(lockPath), false);
  assert.equal(fs.existsSync(`${lockPath}.reclaim`), false);
});

// ─────────────────────────────────────────────────────────────────────────────
// R3 Codex review regressions (7 P1 + 7 P2)
// ─────────────────────────────────────────────────────────────────────────────

test('#290 R3 redaction: front matter block scalars, fail-closed TOML, quoted `]` headers, token counts and URL queries', (t) => {
  const sb = createSandbox('hm-290-r3-redact-');
  t.after(() => sb.cleanup());

  // P1-1: a YAML block scalar under a secret key in Markdown front matter is redacted with its body lines.
  const skill = '---\nname: demo\npassword: |\n  first-secret-line\n  second-secret-line\ndescription: kept\n---\n# Body stays\n';
  const md = redactDotfileContent(skill, 'skills/agents/demo/SKILL.md');
  assert.equal(md.refused, null);
  assert.equal(md.content.includes('first-secret-line'), false);
  assert.equal(md.content.includes('second-secret-line'), false);
  assert.match(md.content, /description: kept\n---\n# Body stays\n$/);
  assert.equal(detectPlaintextSecrets(skill, 'skills/agents/demo/SKILL.md'), true);
  assert.equal(detectPlaintextSecrets('---\nname: demo\n---\n# Body\n', 'SKILL.md'), false);

  // P1-2: TOML the walker cannot parse is refused by export and counts as secret content for link.
  const brokenToml = 'model = "x"\nbroken = [1,\n';
  assert.equal(redactDotfileContent(brokenToml, 'configs/codex/config.toml').refused, 'redaction-invalid-toml');
  assert.equal(detectPlaintextSecrets(brokenToml, 'configs/codex/config.toml'), true);
  // A quoted table name may contain `]`.
  const quotedHeader = '[projects."/srv/a]b"]\ntrust_level = "trusted"\n\n[[profiles."x]y".list]]\nname = "p"\n';
  const quoted = redactDotfileContent(quotedHeader, 'configs/codex/config.toml');
  assert.equal(quoted.refused, null);
  assert.equal(quoted.content, quotedHeader);
  assert.equal(detectPlaintextSecrets(quotedHeader, 'configs/codex/config.toml'), false);

  writeFile(path.join(sb.homeDir, '.codex', 'config.toml'), brokenToml);
  const dest = path.join(sb.root, 'export');
  const exp = exportDotfiles(dest, sb.opts);
  assert.ok(exp.skipped.some((x) => x.path.endsWith('config.toml') && x.reason === 'redaction-invalid-toml'), JSON.stringify(exp.skipped));
  assert.equal(fs.existsSync(path.join(dest, 'configs', 'codex', 'config.toml')), false);
  writeFile(path.join(sb.sourceDir, 'configs', 'codex', 'config.toml'), brokenToml);
  const linkRes = linkDotfiles(sb.sourceDir, { ...sb.opts, dryRun: true });
  assert.equal(linkRes.linked.length, 0);
  assert.ok(linkRes.excluded.some((x) => x.relPath === 'configs/codex/config.toml' && x.reason === 'secret-content'));

  // P2-8: a numeric token count is a setting; a numeric value under a credential key is still redacted.
  const counts = redactDotfileContent('model_max_output_tokens = 4096\nmax_tokens = 100\napi_key = 12345\n', 'configs/codex/config.toml');
  assert.equal(counts.content, 'model_max_output_tokens = 4096\nmax_tokens = 100\napi_key = "[REDACTED]"\n');
  assert.equal(detectPlaintextSecrets(counts.content, 'configs/codex/config.toml'), false);

  const FAKE_QUERY_VALUE = ['abcdef', '1234567890'].join('');
  // Pre-commit review: a `*-Key` header is a credential even with an opaque value; a numeric token count is not.
  const OPAQUE = ['zq7', 'opaque', 'value', '0042'].join('');
  const headerJson = JSON.stringify({ mcpServers: { a: { headers: { 'Ocp-Apim-Subscription-Key': OPAQUE }, max_tokens: 1024 } } });
  const headerOut = redactDotfileContent(headerJson, 'configs/cursor/mcp.json');
  assert.equal(headerOut.content.includes(OPAQUE), false);
  assert.equal(JSON.parse(headerOut.content).mcpServers.a.max_tokens, 1024);
  assert.equal(detectPlaintextSecrets(headerJson, 'configs/cursor/mcp.json'), true);
  assert.equal(detectPlaintextSecrets(headerOut.content, 'configs/cursor/mcp.json'), false);
  assert.equal(detectPlaintextSecrets('{"max_tokens":1024}', 'configs/cursor/mcp.json'), false);

  // P2-9: JSON string values keep non-secret URL queries; credentials in a URL are still redacted.
  const json = redactDotfileContent(
    JSON.stringify({
      mcpServers: {
        a: { url: 'https://mcp.example.com/sse?transport=sse&mode=fast' },
        b: { url: 'https://user:hunter2pass@mcp.example.com/sse' },
        c: { url: `https://mcp.example.com/sse?${['api', 'key'].join('_')}=${FAKE_QUERY_VALUE}` },
      },
    }),
    'configs/cursor/mcp.json'
  );
  const servers = JSON.parse(json.content).mcpServers;
  assert.equal(servers.a.url, 'https://mcp.example.com/sse?transport=sse&mode=fast');
  assert.equal(servers.b.url.includes('hunter2pass'), false);
  assert.equal(servers.c.url.includes(FAKE_QUERY_VALUE), false);
});

test('#290 R3 link: protected physical parent is refused, exact POSIX names are backed up, and a replace is staged and restorable', (t) => {
  const sb = createSandbox('hm-290-r3-link-');
  t.after(() => sb.cleanup());
  const dirLinkType = process.platform === 'win32' ? 'junction' : undefined;

  // P1-4: `~/.codex -> ~/.ssh` stays inside the home root, but the physical parent is a protected auth dir.
  const sshDir = path.join(sb.homeDir, '.ssh');
  fs.mkdirSync(sshDir);
  fs.symlinkSync(sshDir, path.join(sb.homeDir, '.codex'), dirLinkType);
  writeFile(path.join(sb.sourceDir, 'rules', 'codex', 'AGENTS.md'), '# Codex rules\n');
  const protectedRes = linkDotfiles(sb.sourceDir, sb.opts);
  assert.equal(protectedRes.ok, false);
  assert.match(protectedRes.errors[0].error, /protected path \(protected-auth\)/);
  assert.deepEqual(fs.readdirSync(sshDir), []);
  fs.rmSync(path.join(sb.sourceDir, 'rules', 'codex'), { recursive: true });

  // P1-7: an existing target is replaced through a staged sibling; a failed swap restores the original.
  const src = path.join(sb.sourceDir, 'rules', 'claude', 'CLAUDE.md');
  const target = path.join(sb.homeDir, '.claude', 'CLAUDE.md');
  writeFile(src, '# New rules\n');
  writeFile(target, '# Original user rules\n');
  const renames = [];
  const failingFs = (failOn) =>
    new Proxy(fs, {
      get(real, prop) {
        if (prop === 'renameSync') {
          return (from, to) => {
            renames.push({ from, to });
            const out = real.renameSync(from, to);
            // Another program saves a new file right after the original was moved aside.
            if (failOn === 'concurrent-save' && from === target) real.writeFileSync(target, '# Concurrent save\n');
            return out;
          };
        }
        if (prop === 'linkSync' && failOn === 'swap') {
          return (from, to) => {
            if (String(from).includes('.hm-stage-')) throw Object.assign(new Error('EIO: simulated swap failure'), { code: 'EIO' });
            return real.linkSync(from, to);
          };
        }
        if (prop === 'openSync' && failOn === 'stage') {
          return (p, ...rest) => {
            if (String(p).includes('.hm-stage-')) throw Object.assign(new Error('ENOSPC: simulated'), { code: 'ENOSPC' });
            return real.openSync(p, ...rest);
          };
        }
        const val = real[prop];
        return typeof val === 'function' ? val.bind(real) : val;
      },
    });

  const stageFail = linkDotfiles(sb.sourceDir, { ...sb.opts, preferCopy: true, fsOps: failingFs('stage') });
  assert.equal(stageFail.ok, false);
  assert.equal(fs.readFileSync(target, 'utf8'), '# Original user rules\n');
  // The original was never moved: staging failed first.
  assert.equal(renames.some((r) => r.from === target), false);
  assert.deepEqual(stagingLeftovers(path.dirname(target)), []);

  const swapFail = linkDotfiles(sb.sourceDir, { ...sb.opts, preferCopy: true, fsOps: failingFs('swap') });
  assert.equal(swapFail.ok, false);
  assert.match(swapFail.errors[0].error, /original target was restored/);
  assert.equal(fs.readFileSync(target, 'utf8'), '# Original user rules\n');
  assert.deepEqual(stagingLeftovers(path.dirname(target)), []);

  // Pre-commit review: a file saved at the target after the original was moved aside is never
  // overwritten; the save stays in place and the original is preserved next to it.
  const saved = linkDotfiles(sb.sourceDir, { ...sb.opts, preferCopy: true, fsOps: failingFs('concurrent-save') });
  assert.equal(saved.ok, false);
  assert.equal(fs.readFileSync(target, 'utf8'), '# Concurrent save\n');
  const preserved = /preserved at (.+)\.$/.exec(saved.errors[0].error);
  assert.ok(preserved, saved.errors[0].error);
  assert.equal(fs.readFileSync(preserved[1], 'utf8'), '# Original user rules\n');
  fs.renameSync(preserved[1], target);
  assert.deepEqual(stagingLeftovers(path.dirname(target)), []);

  const replaced = linkDotfiles(sb.sourceDir, { ...sb.opts, preferCopy: true });
  assert.equal(replaced.ok, true, JSON.stringify(replaced.errors));
  assert.equal(replaced.linked[0].method, 'copy');
  assert.equal(fs.readFileSync(target, 'utf8'), '# New rules\n');
  assert.deepEqual(stagingLeftovers(path.dirname(target)), []);

  // P1-5: `note.md` and `note.md ` are two files on POSIX; a snapshot holding only one must not pass.
  if (process.platform !== 'win32') {
    const skillTarget = path.join(sb.homeDir, '.agents', 'skills', 'my-skill');
    writeFile(path.join(sb.sourceDir, 'skills', 'agents', 'my-skill', 'SKILL.md'), '# Skill\n');
    writeFile(path.join(skillTarget, 'note.md'), 'plain\n');
    writeFile(path.join(skillTarget, 'note.md '), 'trailing space\n');
    const partialBackup = () => ({
      ok: true,
      snapshot: { id: 'partial', entries: [{ path: path.join(skillTarget, 'note.md') }], skipped: [] },
    });
    const refused = linkDotfiles(sb.sourceDir, { ...sb.opts, preferCopy: true, backupFn: partialBackup });
    assert.equal(refused.code, 'BACKUP_FAILED');
    assert.match(refused.error, /did not capture 1 file/);
    assert.equal(fs.readFileSync(path.join(skillTarget, 'note.md '), 'utf8'), 'trailing space\n');
    const fullBackup = () => ({
      ok: true,
      snapshot: {
        id: 'full',
        entries: [{ path: path.join(skillTarget, 'note.md') }, { path: path.join(skillTarget, 'note.md ') }],
        skipped: [],
      },
    });
    const dirReplaced = linkDotfiles(sb.sourceDir, { ...sb.opts, preferCopy: true, backupFn: fullBackup });
    assert.equal(dirReplaced.ok, true, JSON.stringify(dirReplaced.errors));
    assert.deepEqual(fs.readdirSync(skillTarget), ['SKILL.md']);
    assert.deepEqual(stagingLeftovers(path.dirname(skillTarget)), []);
  }
});

test('#290 R3 unlink and state: an edit made after the ownership check survives, and an invalid state file is ESTATE everywhere', async (t) => {
  const sb = createSandbox('hm-290-r3-state-');
  t.after(() => sb.cleanup());
  const src = path.join(sb.sourceDir, 'rules', 'claude', 'CLAUDE.md');
  const target = path.join(sb.homeDir, '.claude', 'CLAUDE.md');
  const statePath = path.join(sb.configDir, 'dotfiles-state.json');
  writeFile(src, '# Repo rules\n');

  // P2-11: the user edits the managed copy right after the Nth read of it during `unlink`.
  for (const editAfterRead of [1, 2]) {
    fs.rmSync(target, { force: true });
    fs.rmSync(statePath, { force: true });
    assert.equal(linkDotfiles(sb.sourceDir, { ...sb.opts, preferCopy: true }).ok, true);
    let reads = 0;
    // The target is read by path or through a descriptor that was opened on it; both count as a read.
    const targetFds = new Set();
    const racingFs = new Proxy(fs, {
      get(real, prop) {
        if (prop === 'openSync') {
          return (p, ...rest) => {
            const fd = real.openSync(p, ...rest);
            if (p === target) targetFds.add(fd);
            return fd;
          };
        }
        if (prop === 'closeSync') {
          return (fd) => {
            targetFds.delete(fd);
            return real.closeSync(fd);
          };
        }
        if (prop === 'readFileSync') {
          return (p, ...rest) => {
            const out = real.readFileSync(p, ...rest);
            if (p === target || targetFds.has(p)) {
              reads += 1;
              if (reads === editAfterRead) real.writeFileSync(target, '# User edit after the ownership check\n');
            }
            return out;
          };
        }
        const val = real[prop];
        return typeof val === 'function' ? val.bind(real) : val;
      },
    });
    const unl = unlinkDotfiles({ ...sb.opts, sourceDir: sb.sourceDir, fsOps: racingFs });
    assert.equal(unl.unlinked.length, 0, `edit after read ${editAfterRead} must not be removed`);
    assert.equal(fs.readFileSync(target, 'utf8'), '# User edit after the ownership check\n');
  }

  // Pre-commit review: a file that replaces the managed target after the last fingerprint check is
  // not deleted. The DISPLACED item is checked, and a mismatch is put back.
  fs.rmSync(target, { force: true });
  fs.rmSync(statePath, { force: true });
  assert.equal(linkDotfiles(sb.sourceDir, { ...sb.opts, preferCopy: true }).ok, true);
  const swappingFs = new Proxy(fs, {
    get(real, prop) {
      if (prop === 'renameSync') {
        return (from, to) => {
          if (from === target && String(to).includes('.hm-orig-')) {
            real.rmSync(target);
            real.writeFileSync(target, '# Replaced by an editor\n');
          }
          return real.renameSync(from, to);
        };
      }
      const val = real[prop];
      return typeof val === 'function' ? val.bind(real) : val;
    },
  });
  const swapped = unlinkDotfiles({ ...sb.opts, sourceDir: sb.sourceDir, fsOps: swappingFs });
  assert.equal(swapped.unlinked.length, 0);
  assert.match(swapped.errors[0].error, /it was put back/);
  assert.equal(fs.readFileSync(target, 'utf8'), '# Replaced by an editor\n');
  assert.deepEqual(stagingLeftovers(path.dirname(target)), []);

  // P2-12 / P2-13: invalid `entries` shapes and unsupported schema versions are ESTATE before any mutation.
  const invalidStates = [
    { schemaVersion: 1, sourceDir: sb.sourceDir, entries: [] },
    { schemaVersion: 1, sourceDir: sb.sourceDir, entries: 'nope' },
    { schemaVersion: 1, sourceDir: sb.sourceDir, entries: { 'rules/claude/CLAUDE.md': 'not-a-record' } },
    { schemaVersion: 99, sourceDir: sb.sourceDir, entries: {} },
  ];
  for (const bad of invalidStates) {
    const raw = JSON.stringify(bad);
    fs.writeFileSync(statePath, raw);
    const before = fs.readFileSync(target, 'utf8');
    assert.equal(linkDotfiles(sb.sourceDir, sb.opts).code, 'ESTATE', raw);
    assert.equal(unlinkDotfiles({ ...sb.opts, sourceDir: sb.sourceDir }).code, 'ESTATE', raw);
    const st = await getDotfilesStatus({ ...sb.opts, sourceDir: sb.sourceDir });
    assert.equal(st.ok, false, raw);
    assert.equal(st.code, 'ESTATE', raw);
    assert.match(st.error, /state file is unusable/);
    assert.equal(fs.readFileSync(statePath, 'utf8'), raw);
    assert.equal(fs.readFileSync(target, 'utf8'), before);
  }
  // A state file without the optional fields is still valid.
  fs.writeFileSync(statePath, '{}');
  assert.equal((await getDotfilesStatus({ ...sb.opts, sourceDir: sb.sourceDir })).ok, true);
});

test('#290 R3 WSL: allowlisted directories (hooks, commands, skills) are probed, compared and synced; `wsl.exe` is listed by absolute path', POSIX_ONLY, async (t) => {
  const sb = createSandbox('hm-290-r3-wsl-dirs-');
  t.after(() => sb.cleanup());
  const wslHome = path.join(sb.root, 'wsl-home');
  const hookBody = '#!/bin/sh\necho hook\n';
  writeFile(path.join(sb.homeDir, '.claude', 'hooks', 'pre.sh'), hookBody);
  writeFile(path.join(sb.homeDir, '.claude', 'commands', 'review.md'), '# Host review\n');
  writeFile(path.join(sb.homeDir, '.claude', 'agents', 'sub', 'helper.md'), '# Host helper\n');
  writeFile(path.join(sb.homeDir, '.agents', 'skills', 'my-skill', 'SKILL.md'), '---\nname: my-skill\n---\n# Skill\n');
  writeFile(path.join(wslHome, '.claude', 'commands', 'review.md'), '# WSL review\n');
  writeFile(path.join(wslHome, '.claude', 'hooks', 'old.sh'), '#!/bin/sh\necho old\n');
  writeFile(path.join(wslHome, '.claude', 'hooks', '.env'), `TOKEN=${FAKE_GITHUB_TOKEN}\n`);
  writeFile(path.join(wslHome, '.agents', 'skills', 'my-skill', 'auth.json'), '{"note":"wsl-auth-marker"}\n');
  writeFile(path.join(wslHome, '.agents', 'skills', 'my-skill', 'oauth_creds.json'), '{"note":"wsl-oauth-marker"}\n');
  // `agents/sub` is a symlink inside the distro: nothing below it may be created.
  const decoyDir = path.join(sb.root, 'decoy-dir');
  fs.mkdirSync(decoyDir);
  fs.mkdirSync(path.join(wslHome, '.claude', 'agents'), { recursive: true });
  fs.symlinkSync(decoyDir, path.join(wslHome, '.claude', 'agents', 'sub'), process.platform === 'win32' ? 'junction' : undefined);

  assert.ok(buildWslDotfilesProbeScript().includes('.claude/hooks'));
  assert.ok(buildWslDotfilesProbeScript().includes('.agents/skills'));

  const simEnv = { ...process.env, HOME: wslHome };
  const cmds = [];
  const probeOutputs = [];
  const run = (args, input) => {
    const r = spawnSync('bash', ['-c', args[args.length - 1]], { env: simEnv, input, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
    return { code: r.status, stdout: r.stdout, stderr: r.stderr, error: null };
  };
  const wslExec = async (cmd, args) => {
    cmds.push(cmd);
    if (args.includes('--running')) return { code: 0, stdout: 'Ubuntu\r\n', stderr: '', error: null };
    if (args[0] === '--list') return { code: 0, stdout: '  NAME      STATE           VERSION\r\n* Ubuntu    Running         2\r\n', stderr: '', error: null };
    const res = run(args);
    probeOutputs.push(res.stdout);
    return res;
  };
  const wslExecWithStdin = async (cmd, args, input) => {
    cmds.push(cmd);
    return run(args, input);
  };
  // No `wslAdapter`: listing, probing and writing all go through the resolved absolute `wsl.exe`.
  const opts = { ...sb.opts, platform: 'win32', wslExec, wslExecWithStdin, systemRootFs: FAKE_SYSTEM_ROOT_FS };

  const cmp = await compareWslDotfiles(opts);
  assert.equal(cmp.available, true, cmp.reason);
  assert.equal(cmp.distros[0].scanned, true, cmp.distros[0].error);
  const entries = new Map(cmp.distros[0].entries.map((e) => [e.repoKey, e]));
  assert.equal(entries.get('hooks/claude/hooks/pre.sh').status, 'host-only');
  assert.equal(entries.get('hooks/claude/hooks/old.sh').status, 'wsl-only');
  assert.equal(entries.get('hooks/claude/commands/review.md').status, 'different');
  assert.equal(entries.get('skills/agents/my-skill/SKILL.md').status, 'host-only');
  assert.equal(entries.get('hooks/claude/agents/sub/helper.md').status, 'wsl-blocked');
  assert.equal(entries.get('hooks/claude/agents/sub/helper.md').wslStatus, 'symlink');
  // The probe never reads a protected file below an allowlisted directory.
  assert.equal(entries.has('hooks/claude/hooks/.env'), false);
  assert.equal(probeOutputs.join('').includes(Buffer.from(`TOKEN=${FAKE_GITHUB_TOKEN}\n`).toString('base64')), false);
  assert.equal(probeOutputs.join('').includes(Buffer.from('{"note":"wsl-auth-marker"}\n').toString('base64')), false);
  assert.equal(probeOutputs.join('').includes(Buffer.from('{"note":"wsl-oauth-marker"}\n').toString('base64')), false);

  const res = await syncWslDotfiles(opts);
  assert.equal(res.ok, true, JSON.stringify(res.errors));
  assert.deepEqual(res.synced.map((x) => x.repoKey).sort(), [
    'hooks/claude/commands/review.md',
    'hooks/claude/hooks/pre.sh',
    'skills/agents/my-skill/SKILL.md',
  ]);
  assert.ok(res.skipped.some((x) => x.repoKey === 'hooks/claude/agents/sub/helper.md' && x.reason === 'wsl-symlink'));
  const wslHook = path.join(wslHome, '.claude', 'hooks', 'pre.sh');
  assert.equal(fs.readFileSync(wslHook, 'utf8'), hookBody);
  if (process.platform !== 'win32') assert.equal(fs.statSync(wslHook).mode & 0o777, 0o700);
  assert.equal(fs.readFileSync(path.join(wslHome, '.claude', 'commands', 'review.md'), 'utf8'), '# Host review\n');
  assert.equal(fs.existsSync(path.join(wslHome, '.agents', 'skills', 'my-skill', 'SKILL.md')), true);
  assert.deepEqual(fs.readdirSync(decoyDir), []);
  assert.equal(res.wslBackups.length, 1);
  assert.equal(fs.readFileSync(res.wslBackups[0].backupPath, 'utf8'), '# WSL review\n');
  assert.deepEqual(stagingLeftovers(path.join(wslHome, '.claude', 'commands')), []);
  assert.ok(cmds.length >= 5);
  for (const cmd of cmds) assert.equal(cmd, FAKE_WSL_EXE);
});

// ─────────────────────────────────────────────────────────────────────────────
// R4 review findings (P1 1-8, P2 9-15)
// ─────────────────────────────────────────────────────────────────────────────

import crypto from 'node:crypto';
import { PassThrough } from 'node:stream';
import { rmTemp } from './helpers/rm-temp.js';

// Opaque credential fixture with no known token prefix: only the `headers`/`env` key name marks it.
const OPAQUE_KEY = ['opaque', 'fixture', 'value', '0042'].join('-');

test('#290 R4 redaction: fail-closed JSON/YAML, container aliases, YAML header rules, indented Markdown blocks, quoted markers, short flags, numeric TOML', () => {
  // P1-7: JSON the parser rejects is refused by export and counts as secret content for link.
  const truncated = `{"mcpServers":{"a":{"headers":{"X-Functions-Key":"${OPAQUE_KEY}"`;
  const truncRes = redactDotfileContent(truncated, 'mcp.json');
  assert.equal(truncRes.refused, 'redaction-invalid-json');
  assert.equal(truncRes.content, '');
  assert.equal(detectPlaintextSecrets(truncated, 'mcp.json'), true);
  assert.equal(detectPlaintextSecrets('{ "model": "x", ', 'settings.jsonc'), true);
  assert.equal(redactDotfileContent('', 'empty.json').refused, null);

  // P1-5: every environment/header container alias activates the credential-name check.
  for (const alias of ['env', 'environment', 'headers', 'httpHeaders', 'http_headers', 'requestHeaders', 'request_headers', 'defaultHeaders', 'envVars']) {
    const raw = JSON.stringify({ mcpServers: { a: { [alias]: { 'X-Functions-Key': OPAQUE_KEY, Accept: 'application/json' } } } });
    const res = redactDotfileContent(raw, 'mcp.json');
    assert.equal(res.refused, null, alias);
    assert.equal(res.content.includes(OPAQUE_KEY), false, alias);
    assert.ok(res.content.includes('application/json'), alias);
    assert.equal(detectPlaintextSecrets(raw, 'mcp.json'), true, alias);
    assert.equal(detectPlaintextSecrets(res.content, 'mcp.json'), false, alias);
  }
  // The same aliases hold for TOML tables.
  const tomlAlias = `[mcp_servers.a.request_headers]\n"X-Functions-Key" = "${OPAQUE_KEY}"\n`;
  assert.equal(redactDotfileContent(tomlAlias, 'config.toml').content.includes(OPAQUE_KEY), false);

  // P1-1: credential-header rules for YAML mappings (block, flow, block scalar, list at key column, env list).
  const yamlCases = [
    `mcp:\n  headers:\n    X-Functions-Key: ${OPAQUE_KEY}\n    Accept: application/json\nmodel: demo\n`,
    `mcp:\n  http_headers: { X-Functions-Key: ${OPAQUE_KEY}, Accept: application/json }\nmodel: demo\n`,
    `mcp:\n  headers:\n    "X-Functions-Key": |\n      ${OPAQUE_KEY}\n    Accept: application/json\nmodel: demo\n`,
    `mcp:\n  environment:\n  - FUNCTIONS_KEY=${OPAQUE_KEY}\n  - LANG=C\nmodel: demo\nAccept: application/json\n`,
    `servers:\n  - name: a\n    requestHeaders:\n      Ocp-Apim-Subscription-Key: '${OPAQUE_KEY}'\n      Accept: application/json\nmodel: demo\n`,
  ];
  for (const raw of yamlCases) {
    const res = redactDotfileContent(raw, 'config.yaml');
    assert.equal(res.refused, null, raw);
    assert.equal(res.content.includes(OPAQUE_KEY), false, res.content);
    assert.ok(res.content.includes('application/json'), res.content);
    assert.ok(res.content.includes('model: demo'), res.content);
    assert.equal(detectPlaintextSecrets(raw, 'config.yaml'), true, raw);
    assert.equal(detectPlaintextSecrets(res.content, 'config.yaml'), false, res.content);
  }
  // A key that only looks like a credential name outside `headers`/`env` is a setting.
  assert.equal(detectPlaintextSecrets('keymap:\n  Enter-Key: submit\n', 'config.yaml'), false);
  // YAML the line check rejects is refused, as TOML and JSON are.
  const badYaml = `headers: {\n  X-Functions-Key: ${OPAQUE_KEY}\n}\n`;
  assert.equal(redactDotfileContent(badYaml, 'config.yaml').refused, 'redaction-invalid-yaml');
  assert.equal(detectPlaintextSecrets(badYaml, 'config.yaml'), true);

  // P2: the quoted marker export writes is a safe value for the final scan; unrelated settings survive.
  const yamlKey = redactDotfileContent(`api_key: ${OPAQUE_KEY}\nmodel: demo\n`, 'config.yaml');
  assert.ok(yamlKey.content.includes('api_key: "[REDACTED]"'), yamlKey.content);
  assert.ok(yamlKey.content.includes('model: demo'));
  assert.equal(detectPlaintextSecrets(yamlKey.content, 'config.yaml'), false);
  assert.equal(detectPlaintextSecrets(`api_key: "${OPAQUE_KEY}"\n`, 'config.yaml'), true);

  // P1-6: multi-line credentials in indented code blocks, indented/list fences and list items.
  const md = [
    '# Setup',
    '',
    'Example config:',
    '',
    '    password: |',
    '      indented-block-pass',
    '      second-line-pass',
    '',
    '    private_key:',
    '      nested-value-pass',
    '',
    '1. Step one',
    '',
    '      ```yaml',
    '      password: |',
    '        list-fence-pass',
    '      name: kept-in-fence',
    '      ```',
    '',
    '- token: >-',
    '    list-item-pass',
    '- next item stays',
    '',
    '> secret: |',
    '>   quoted-pass',
    '',
    'Closing prose stays.',
    '',
  ].join('\n');
  const mdRes = redactDotfileContent(md, 'rules/claude/CLAUDE.md');
  for (const leaked of ['indented-block-pass', 'second-line-pass', 'nested-value-pass', 'list-fence-pass', 'list-item-pass', 'quoted-pass']) {
    assert.equal(mdRes.content.includes(leaked), false, `${leaked}\n${mdRes.content}`);
  }
  for (const kept of ['# Setup', 'name: kept-in-fence', '- next item stays', 'Closing prose stays.', '1. Step one']) {
    assert.ok(mdRes.content.includes(kept), `${kept}\n${mdRes.content}`);
  }
  assert.equal(detectPlaintextSecrets(md, 'CLAUDE.md'), true);
  assert.equal(detectPlaintextSecrets(mdRes.content, 'CLAUDE.md'), false, mdRes.content);

  // P2: non-credential short flags in structured argument arrays stay; credential shapes are still redacted.
  const pushJson = JSON.stringify({ hooks: [{ command: 'git', args: ['push', '-u', 'origin', 'main'] }] }, null, 2);
  const pushRes = redactDotfileContent(pushJson, 'settings.json');
  assert.deepEqual(JSON.parse(pushRes.content).hooks[0].args, ['push', '-u', 'origin', 'main']);
  assert.equal(detectPlaintextSecrets(pushJson, 'settings.json'), false);
  const curlJson = JSON.stringify({ args: ['curl', '-u', `dev:${OPAQUE_KEY}`, '-b', `sid=${OPAQUE_KEY}`, '--token', 'plain'] });
  const curlRes = redactDotfileContent(curlJson, 'settings.json');
  assert.deepEqual(JSON.parse(curlRes.content).args, ['curl', '-u', '[REDACTED]', '-b', '[REDACTED]', '--token', '[REDACTED]']);
  assert.equal(detectPlaintextSecrets(curlJson, 'settings.json'), true);
  const pushToml = 'args = ["push", "-u", "origin", "main"]\n';
  assert.equal(redactDotfileContent(pushToml, 'config.toml').content, pushToml);
  assert.equal(detectPlaintextSecrets(pushToml, 'config.toml'), false);
  assert.equal(redactDotfileContent(`args = ["-u", "dev:${OPAQUE_KEY}"]\n`, 'config.toml').content, 'args = ["-u", "[REDACTED]"]\n');

  // P2: a number under a credential key is a credential for the TOML source scan; token counts stay.
  assert.equal(detectPlaintextSecrets('[mcp_servers.a.http_headers]\n"X-Functions-Key" = 1234567890\n', 'config.toml'), true);
  assert.equal(detectPlaintextSecrets('api_key = 1234567890\n', 'config.toml'), true);
  assert.equal(detectPlaintextSecrets('model_max_output_tokens = 4096\nenabled = true\n', 'config.toml'), false);
});

test('#290 R4 export and link: single-descriptor read, cross-entry overlap, displaced target check', POSIX_ONLY, (t) => {
  // P1-4: the leaf becomes a symlink right before it is opened; the referent is never read or exported.
  const sbx = createSandbox('hm-290-r4-export-');
  t.after(() => sbx.cleanup());
  const hostRules = path.join(sbx.homeDir, '.claude', 'CLAUDE.md');
  writeFile(hostRules, '# Host rules\n');
  const outside = path.join(sbx.root, 'outside.md');
  fs.writeFileSync(outside, '# OUTSIDE-MARKER\n');
  let pathReads = 0;
  const swapFs = {
    ...fs,
    openSync: (p, flags, ...rest) => {
      if (p === hostRules && typeof flags === 'number' && fs.lstatSync(p).isFile()) {
        fs.rmSync(p);
        fs.symlinkSync(outside, p);
      }
      return fs.openSync(p, flags, ...rest);
    },
    readFileSync: (p, ...rest) => {
      if (p === hostRules) pathReads += 1;
      return fs.readFileSync(p, ...rest);
    },
  };
  const dest = path.join(sbx.root, 'export-out');
  const exp = exportDotfiles(dest, { ...sbx.opts, fsOps: swapFs });
  assert.equal(pathReads, 0, 'the host file is read through one descriptor, never by path');
  assert.equal(fs.lstatSync(hostRules).isSymbolicLink(), true);
  assert.equal(fs.existsSync(path.join(dest, 'rules', 'claude', 'CLAUDE.md')), false, JSON.stringify(exp.exported));

  // P1-2: the target of one entry is the directory that holds the source of another entry.
  const sb = createSandbox('hm-290-r4-link-');
  t.after(() => sb.cleanup());
  const nestedSource = path.join(sb.homeDir, '.claude', 'hooks');
  const victim = path.join(nestedSource, 'rules', 'claude', 'CLAUDE.md');
  writeFile(victim, '# Second source\n');
  writeFile(path.join(nestedSource, 'hooks', 'claude', 'hooks', 'rules'), '#!/bin/sh\necho hook\n');
  for (const dryRun of [true, false]) {
    const res = linkDotfiles(nestedSource, { ...sb.opts, dryRun });
    assert.equal(res.ok, false);
    assert.equal(res.code, 'EOVERLAP', JSON.stringify(res));
    assert.equal(res.linked.length, 0);
  }
  assert.equal(fs.readFileSync(victim, 'utf8'), '# Second source\n');
  assert.equal(fs.lstatSync(path.join(nestedSource, 'rules')).isDirectory(), true);

  // P1-3: a save that lands after the last fingerprint check and before the rename is in the
  // displaced file; it is put back and the replacement is not published.
  const sb2 = createSandbox('hm-290-r4-displaced-');
  t.after(() => sb2.cleanup());
  const src = path.join(sb2.sourceDir, 'rules', 'claude', 'CLAUDE.md');
  const target = path.join(sb2.homeDir, '.claude', 'CLAUDE.md');
  writeFile(src, '# Repo rules\n');
  writeFile(target, '# Original host rules\n');
  let raced = 0;
  const lateSaveFs = {
    ...fs,
    renameSync: (from, to) => {
      if (from === target && path.basename(to).includes('.hm-orig-')) {
        raced += 1;
        fs.writeFileSync(from, '# Editor save during link\n');
      }
      return fs.renameSync(from, to);
    },
  };
  for (const preferCopy of [true, false]) {
    const res = linkDotfiles(sb2.sourceDir, { ...sb2.opts, preferCopy, fsOps: lateSaveFs });
    assert.equal(res.ok, false);
    assert.match(res.errors[0].error, /changed after the pre-mutation backup/);
    assert.equal(readRegularFile(target).text, '# Editor save during link\n');
    assert.deepEqual(stagingLeftovers(path.dirname(target)), []);
    writeFile(target, '# Original host rules\n');
  }
  assert.equal(raced, 2);
  // Without the race the same link succeeds.
  assert.equal(linkDotfiles(sb2.sourceDir, sb2.opts).ok, true);
});

test('#290 R4 WSL writer: the backup is an independent copy and its ancestors are never followed', POSIX_ONLY, (t) => {
  const sb = createSandbox('hm-290-r4-writer-');
  t.after(() => sb.cleanup());
  const wslHome = path.join(sb.root, 'wsl-home');
  const wslFile = path.join(wslHome, '.claude', 'CLAUDE.md');
  writeFile(wslFile, '# Original WSL rules\n');
  const simEnv = { ...process.env, HOME: wslHome };
  const runWriter = (req) => {
    const r = spawnSync('bash', ['-c', buildWslDotfilesWriterScript()], { env: simEnv, input: JSON.stringify(req), encoding: 'utf8' });
    return JSON.parse(r.stdout);
  };
  const shaOf = (p) => crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
  const b64 = Buffer.from('# New rules\n').toString('base64');

  // P1-8: a process that still has the original open writes to it after the sync; the backup keeps the original bytes.
  const held = fs.openSync(wslFile, 'r+');
  t.after(() => {
    try {
      fs.closeSync(held);
    } catch {}
  });
  const first = runWriter({ rel: '.claude/CLAUDE.md', action: 'update', b64, expectSha: shaOf(wslFile), stamp: 'r4a' });
  assert.equal(first.ok, true, JSON.stringify(first));
  fs.writeSync(held, '# LATE WRITE THROUGH OLD FD\n', 0);
  fs.closeSync(held);
  const backup = readRegularFile(first.backupPath);
  assert.equal(backup.text, '# Original WSL rules\n');
  assert.equal(backup.st.nlink, 1);
  assert.equal(backup.st.mode & 0o077, 0);
  assert.equal(readRegularFile(wslFile).text, '# New rules\n');
  // An existing backup is never replaced.
  const again = runWriter({ rel: '.claude/CLAUDE.md', action: 'update', b64, expectSha: shaOf(wslFile), stamp: 'r4a' });
  assert.equal(again.error, 'backup-exists');
  assert.equal(readRegularFile(first.backupPath).text, '# Original WSL rules\n');
  assert.equal(readRegularFile(wslFile).text, '# New rules\n');

  // P2: `~/.local/state` is a symlink; nothing is created in its referent and the file stays in place.
  const elsewhere = path.join(sb.root, 'elsewhere');
  fs.mkdirSync(elsewhere);
  fs.rmSync(path.join(wslHome, '.local', 'state'), { recursive: true, force: true });
  fs.symlinkSync(elsewhere, path.join(wslHome, '.local', 'state'));
  const redirected = runWriter({ rel: '.claude/CLAUDE.md', action: 'update', b64: Buffer.from('# v3\n').toString('base64'), expectSha: shaOf(wslFile), stamp: 'r4b' });
  assert.equal(redirected.ok, false);
  assert.equal(redirected.error, 'redirected-backup-dir');
  assert.deepEqual(fs.readdirSync(elsewhere), []);
  assert.equal(readRegularFile(wslFile).text, '# New rules\n');
  assert.deepEqual(stagingLeftovers(path.dirname(wslFile)), []);
});

test('#290 R4 WSL compare: localized state labels, proposed skill directories, host byte bound, prompt names WSL', async (t) => {
  // The source path can contain "WSL" even when the only destination is the host.
  const sb = createSandbox('hm-290-r4-WSL-');
  const savedEnv = {};
  for (const key of ['HOME', 'USERPROFILE', 'HM_CONFIG_DIR', 'HM_BACKUP_DIR', 'XDG_CONFIG_HOME', 'APPDATA', 'LOCALAPPDATA', 'HM_DOTFILES_DIR']) {
    savedEnv[key] = process.env[key];
    if (sb.env[key] === undefined) delete process.env[key];
    else process.env[key] = sb.env[key];
  }
  const savedExitCode = process.exitCode;
  t.after(() => {
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    process.exitCode = savedExitCode;
    sb.cleanup();
  });
  writeFile(path.join(sb.homeDir, '.claude', 'CLAUDE.md'), '# Host claude\n');
  writeFile(path.join(sb.homeDir, '.codex', 'AGENTS.md'), '# Host codex\n');

  // P2: the STATE column is localized; `--list --running --quiet` decides which distro is running.
  const probed = [];
  const listArgs = [];
  const makeExec = (runningResult, verbose) => async (cmd, args) => {
    if (args[0] === '--list') {
      listArgs.push(args.join(' '));
      return args.includes('--running') ? runningResult : { code: 0, stdout: verbose, stderr: '', error: null };
    }
    probed.push(args[1]);
    return { code: 0, stdout: JSON.stringify({ home: '/home/dev', files: {}, statuses: {}, dirs: {} }), stderr: '', error: null };
  };
  const localized = '  NAME      STATE           VERSION\r\n* Ubuntu    Wird ausgeführt         2\r\n  Debian    Beendet         2\r\n';
  const base = { ...sb.opts, platform: 'win32', systemRootFs: FAKE_SYSTEM_ROOT_FS };
  const loc = await compareWslDotfiles({ ...base, wslExec: makeExec({ code: 0, stdout: 'Ubuntu\r\n', stderr: '', error: null }, localized) });
  assert.equal(loc.available, true, loc.reason);
  assert.deepEqual(loc.distros.map((d) => [d.distro, d.scanned, d.skippedReason]), [['Ubuntu', true, null], ['Debian', false, 'stopped']]);
  assert.deepEqual(probed, ['Ubuntu']);
  assert.ok(listArgs.includes('--list --running --quiet'));
  // When the running query fails the English label is the fallback; a stopped distro is still never started.
  probed.length = 0;
  const english = '  NAME      STATE           VERSION\r\n* Ubuntu    Running         2\r\n  Debian    Stopped         2\r\n';
  const fb = await compareWslDotfiles({ ...base, wslExec: makeExec({ code: 1, stdout: '', stderr: 'no running distributions', error: null }, english) });
  assert.deepEqual(fb.distros.map((d) => d.scanned), [true, false]);
  assert.deepEqual(probed, ['Ubuntu']);

  // P2: the host contents kept for the comparison are bounded in aggregate; the rest is reported, not synced.
  const boundAdapter = {
    async listDistros() {
      return { available: true, distros: [{ name: 'Ubuntu', state: 'Running' }] };
    },
    async probeDistro() {
      return { ok: true, home: '/home/dev', statuses: { 'rules/claude/CLAUDE.md': 'missing', 'rules/codex/AGENTS.md': 'missing' }, files: {} };
    },
    async writeFile() {
      return { ok: true };
    },
  };
  const bounded = await syncWslDotfiles({ ...sb.opts, wslAdapter: boundAdapter, dryRun: true, maxHostTotalBytes: 16 });
  assert.equal(bounded.synced.length, 1);
  assert.deepEqual(bounded.skipped.map((s) => s.reason), ['host-total-size-cap']);
  const unbounded = await syncWslDotfiles({ ...sb.opts, wslAdapter: boundAdapter, dryRun: true });
  assert.equal(unbounded.synced.length, 2);
  assert.deepEqual(unbounded.skipped, []);

  // P2: `link --source --wsl --dry-run` previews skill files from the proposed directories.
  const newSkill = '---\nname: my-skill\n---\n# Proposed skill\n';
  writeFile(path.join(sb.sourceDir, 'skills', 'agents', 'my-skill', 'SKILL.md'), newSkill);
  writeFile(path.join(sb.sourceDir, 'skills', 'agents', 'new-skill', 'SKILL.md'), '---\nname: new-skill\n---\n# New skill\n');
  writeFile(path.join(sb.homeDir, '.agents', 'skills', 'my-skill', 'SKILL.md'), '---\nname: my-skill\n---\n# Old host skill\n');
  writeFile(path.join(sb.homeDir, '.agents', 'skills', 'my-skill', 'old-only.md'), '# Removed by the replacement\n');
  const wslAdapter = {
    async listDistros() {
      return { available: true, distros: [{ name: 'Ubuntu', state: 'Running' }] };
    },
    async probeDistro() {
      return {
        ok: true,
        home: '/home/dev',
        dirs: { 'skills/agents': 'ok' },
        statuses: {},
        files: { 'skills/agents/my-skill/SKILL.md': { wslRel: '.agents/skills/my-skill/SKILL.md', text: newSkill } },
      };
    },
  };
  const logs = [];
  const logMock = t.mock.method(console, 'log', (line) => logs.push(String(line)));
  try {
    await cmdDotfiles({ flags: new Set(['--json', '--wsl', '--dry-run']), positional: ['link'], cliSourceDir: sb.sourceDir, wslAdapter });
  } finally {
    logMock.mock.restore();
  }
  const dry = JSON.parse(logs.join('\n'));
  assert.equal(dry.ok, true, JSON.stringify(dry));
  const plannedKeys = dry.wsl.synced.map((s) => `${s.action}:${s.repoKey}`);
  // The new skill is created; the replaced skill already matches its PROPOSED content; its old host files are not previewed.
  assert.ok(plannedKeys.includes('create-in-wsl:skills/agents/new-skill/SKILL.md'), plannedKeys.join(' '));
  assert.equal(plannedKeys.some((k) => k.includes('my-skill')), false, plannedKeys.join(' '));

  // P2: the confirmation prompt names the WSL destinations, not only the host paths.
  const ask = async (flagList, extra = {}) => {
    const stdin = Object.assign(new PassThrough(), { isTTY: true });
    const stderr = Object.assign(new PassThrough(), { isTTY: true });
    let shown = '';
    stderr.on('data', (d) => {
      shown += String(d);
    });
    const quiet = t.mock.method(console, 'log', () => {});
    try {
      const pending = cmdDotfiles({ flags: new Set(flagList), positional: ['link'], stdin, stderr, stdout: { isTTY: true }, env: {}, noInput: false, wslAdapter, ...extra });
      setTimeout(() => stdin.write('n\n'), 20);
      await pending;
    } finally {
      quiet.mock.restore();
    }
    return shown;
  };
  const both = await ask(['--wsl'], { cliSourceDir: sb.sourceDir });
  assert.match(both, /host harness paths/);
  assert.match(both, /home directory \(~\) of each running WSL distro/);
  const scanAll = await ask(['--wsl', '--scan']);
  assert.match(scanAll, /every WSL distro \(--scan starts stopped distros\)/);
  const hostOnly = await ask([], { cliSourceDir: sb.sourceDir });
  assert.match(hostOnly, /" into host harness paths\?/);
  assert.doesNotMatch(hostOnly.replace(`"${cleanSingleLine(sb.sourceDir)}"`, ''), /WSL/);
  // Declined every time: nothing was linked.
  assert.equal(fs.existsSync(path.join(sb.homeDir, '.agents', 'skills', 'new-skill')), false);
});

// ─────────────────────────────────────────────────────────────────────────────
// R5 review findings (P1 1-6, P2 7-13)
// ─────────────────────────────────────────────────────────────────────────────

test('#290 R5 redaction: anchored and nested YAML header maps, header arguments, PowerShell assignments, quoted home paths', () => {
  // P1-1: anchors and nested flow mappings do not hide a header scope.
  const yamlCases = [
    `server:\n  headers: &common\n    X-Functions-Key: ${OPAQUE_KEY}\n    Accept: application/json\n`,
    `common: &common\n  X-Functions-Key: ${OPAQUE_KEY}\n  Accept: application/json\nserver:\n  headers: *common\n`,
    `base: &base\n  X-Functions-Key: ${OPAQUE_KEY}\n  Accept: application/json\nserver:\n  headers:\n    <<: *base\n`,
    `mcp: { headers: { X-Functions-Key: ${OPAQUE_KEY}, Accept: application/json } }\n`,
    `servers:\n  - { name: a, http_headers: { "X-Functions-Key": "${OPAQUE_KEY}", Accept: application/json } }\n`,
    `server:\n  environment: [FUNCTIONS_KEY=${OPAQUE_KEY}, ACCEPT=application/json]\n`,
  ];
  for (const raw of yamlCases) {
    const res = redactDotfileContent(raw, 'config.yaml');
    assert.equal(res.refused, null, raw);
    assert.equal(res.content.includes(OPAQUE_KEY), false, res.content);
    assert.ok(res.content.includes('application/json'), res.content);
    assert.equal(detectPlaintextSecrets(raw, 'config.yaml'), true, raw);
    assert.equal(detectPlaintextSecrets(res.content, 'config.yaml'), false, res.content);
  }

  // P1-2: the header-name rules hold for `-H`/`--header` arguments in hooks and argument arrays.
  const hook = [
    '#!/bin/sh',
    `curl -H "X-Functions-Key: ${OPAQUE_KEY}" -H 'Accept: application/json' https://example.com/api`,
    `curl --header=Ocp-Apim-Subscription-Key:${OPAQUE_KEY} --header "Content-Type: text/plain" https://example.com/api`,
    '',
  ].join('\n');
  const hookRes = redactDotfileContent(hook, 'hooks/claude/hooks/call.sh');
  assert.equal(hookRes.content.includes(OPAQUE_KEY), false, hookRes.content);
  assert.ok(hookRes.content.includes(`-H "X-Functions-Key: [REDACTED]" -H 'Accept: application/json' https://example.com/api`), hookRes.content);
  assert.ok(hookRes.content.includes('--header "Content-Type: text/plain"'), hookRes.content);
  assert.equal(detectPlaintextSecrets(hook, 'call.sh'), true);
  assert.equal(detectPlaintextSecrets(hookRes.content, 'call.sh'), false, hookRes.content);
  const argJson = JSON.stringify({ args: ['curl', '-H', `X-Functions-Key: ${OPAQUE_KEY}`, '--header', 'Accept: application/json'] });
  const argRes = redactDotfileContent(argJson, 'settings.json');
  assert.deepEqual(JSON.parse(argRes.content).args, ['curl', '-H', 'X-Functions-Key: [REDACTED]', '--header', 'Accept: application/json']);
  assert.equal(detectPlaintextSecrets(argJson, 'settings.json'), true);
  assert.equal(detectPlaintextSecrets(argRes.content, 'settings.json'), false);
  const argToml = `args = ["-H", "X-Functions-Key: ${OPAQUE_KEY}", "-H", "Accept: application/json"]\n`;
  assert.equal(
    redactDotfileContent(argToml, 'config.toml').content,
    'args = ["-H", "X-Functions-Key: [REDACTED]", "-H", "Accept: application/json"]\n'
  );
  assert.equal(detectPlaintextSecrets(argToml, 'config.toml'), true);

  // P1-3: PowerShell credential assignments; variable references and ordinary settings stay.
  const ps = [
    `$token = "${OPAQUE_KEY}"`,
    `$env:API_KEY = '${OPAQUE_KEY}'`,
    `Set-Item Env:API_KEY "${OPAQUE_KEY}"`,
    `Set-Item -Path Env:FUNCTIONS_KEY -Value ${OPAQUE_KEY}`,
    `Set-Item -Value "${OPAQUE_KEY}" -Path Env:CLIENT_SECRET`,
    `[Environment]::SetEnvironmentVariable("API_KEY", "${OPAQUE_KEY}", "User")`,
    '$authToken = $env:GITHUB_TOKEN',
    '$sessionToken = "$env:SESSION_TOKEN"',
    '$name = "demo"',
    'Set-Item Env:EDITOR "code"',
    '',
  ].join('\n');
  const psRes = redactDotfileContent(ps, 'hooks/claude/hooks/setup.ps1');
  assert.equal(psRes.content.includes(OPAQUE_KEY), false, psRes.content);
  for (const kept of ['$authToken = $env:GITHUB_TOKEN', '$sessionToken = "$env:SESSION_TOKEN"', '$name = "demo"', 'Set-Item Env:EDITOR "code"']) {
    assert.ok(psRes.content.includes(kept), `${kept}\n${psRes.content}`);
  }
  assert.equal(detectPlaintextSecrets(ps, 'setup.ps1'), true);
  assert.equal(detectPlaintextSecrets(psRes.content, 'setup.ps1'), false, psRes.content);
  assert.equal(detectPlaintextSecrets('$authToken = $env:GITHUB_TOKEN\n$name = "demo"\n', 'setup.ps1'), false);

  // P2-7: a quoted home path stays executable in an exported hook; documents keep `~`.
  const helper = '#!/bin/sh\n"/home/alice/bin/helper" --flag\n/home/alice/bin/other\n';
  assert.equal(
    redactDotfileContent(helper, 'hooks/claude/hooks/run.sh', { homeDir: '/home/alice' }).content,
    '#!/bin/sh\n"$HOME/bin/helper" --flag\n$HOME/bin/other\n'
  );
  assert.equal(redactDotfileContent('& "C:\\Users\\alice\\bin\\x.ps1"\n', 'run.ps1', { homeDir: 'C:\\Users\\alice' }).content, '& "$HOME\\bin\\x.ps1"\n');
  assert.equal(redactDotfileContent('See /home/alice/notes\n', 'CLAUDE.md', { homeDir: '/home/alice' }).content, 'See ~/notes\n');
  // P2-9: `dotfiles status` and dry runs take the read-only startup path (no legacy directory migration).
  const hmSource = fs.readFileSync(path.join(path.dirname(BIN_PATH), '..', 'src', 'cli', 'dispatch.js'), 'utf8');
  assert.match(hmSource, /const isDotfilesReadOnly =[\s\S]{0,300}--dry-run/);
  assert.match(hmSource, /const shouldSkipConfigLoad =[\s\S]{0,200}isDotfilesReadOnly/);
});

test('#290 R5 export and link: strict UTF-8, unreadable source root, source recheck, exclusive restore, source switch', POSIX_ONLY, (t) => {
  // P2-8: text that is not valid UTF-8 is reported, never exported with replacement characters.
  const sbx = createSandbox('hm-290-r5-export-');
  t.after(() => sbx.cleanup());
  const latin1Hook = path.join(sbx.homeDir, '.claude', 'hooks', 'accent.sh');
  fs.mkdirSync(path.dirname(latin1Hook), { recursive: true });
  fs.writeFileSync(latin1Hook, Buffer.from([0x23, 0x20, 0x63, 0x61, 0x66, 0xe9, 0x0a]));
  writeFile(path.join(sbx.homeDir, '.claude', 'hooks', 'ok.sh'), '#!/bin/sh\necho café\n');
  const dest = path.join(sbx.root, 'export-out');
  const exp = exportDotfiles(dest, sbx.opts);
  assert.equal(fs.existsSync(path.join(dest, 'hooks', 'claude', 'hooks', 'accent.sh')), false);
  assert.equal(fs.readFileSync(path.join(dest, 'hooks', 'claude', 'hooks', 'ok.sh'), 'utf8'), '#!/bin/sh\necho café\n');
  assert.ok(JSON.stringify(exp).includes('unsupported-encoding'), JSON.stringify(exp.skipped));

  // P2-10: a source root that cannot be listed is an error; no state is saved for it.
  const sb = createSandbox('hm-290-r5-link-');
  t.after(() => sb.cleanup());
  const src = path.join(sb.sourceDir, 'rules', 'claude', 'CLAUDE.md');
  const target = path.join(sb.homeDir, '.claude', 'CLAUDE.md');
  const statePath = path.join(sb.configDir, 'dotfiles-state.json');
  writeFile(src, '# Repo rules\n');
  const unlistableFs = {
    ...fs,
    readdirSync: (p, ...rest) => {
      if (p === sb.sourceDir) throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
      return fs.readdirSync(p, ...rest);
    },
  };
  const denied = linkDotfiles(sb.sourceDir, { ...sb.opts, fsOps: unlistableFs });
  assert.equal(denied.ok, false);
  assert.equal(denied.code, 'EACCES');
  assert.equal(fs.existsSync(statePath), false);

  // P1-4: the source changes after inspection (during the backup, or before a first copy): the
  // managed copy is refused and nothing is published.
  writeFile(target, '# Original host rules\n');
  const changedDuringBackup = linkDotfiles(sb.sourceDir, {
    ...sb.opts,
    preferCopy: true,
    backupFn: (action, targets, backupOpts) => {
      fs.writeFileSync(src, '# Changed after inspection\n');
      return createPreMutationBackup(action, targets, backupOpts);
    },
  });
  assert.equal(changedDuringBackup.ok, false);
  assert.match(changedDuringBackup.errors[0].error, /source changed after it was inspected/);
  assert.equal(fs.readFileSync(target, 'utf8'), '# Original host rules\n');
  assert.deepEqual(stagingLeftovers(path.dirname(target)), []);
  fs.rmSync(target);
  fs.writeFileSync(src, '# Repo rules\n');
  const changedBeforeCreate = linkDotfiles(sb.sourceDir, {
    ...sb.opts,
    preferCopy: true,
    fsOps: {
      ...fs,
      mkdirSync: (p, ...rest) => {
        if (p === path.dirname(target)) fs.writeFileSync(src, '# Changed before first copy\n');
        return fs.mkdirSync(p, ...rest);
      },
    },
  });
  assert.equal(changedBeforeCreate.ok, false);
  assert.match(changedBeforeCreate.errors[0].error, /source changed after it was inspected/);
  assert.equal(fs.existsSync(target), false);
  fs.writeFileSync(src, '# Repo rules\n');

  // P1-5: the displaced original is a symlink and a file is saved at the target before the restore;
  // the saved file is not overwritten and the original stays at its set-aside path.
  const userFile = path.join(sb.homeDir, '.claude', 'user-own-rules.md');
  fs.writeFileSync(userFile, '# User file\n');
  fs.symlinkSync(userFile, target);
  const savingFs = {
    ...fs,
    symlinkSync: (from, to, ...rest) => {
      if (to === target) createIfAbsent(to, '# Saved during link\n');
      return fs.symlinkSync(from, to, ...rest);
    },
  };
  const saved = linkDotfiles(sb.sourceDir, { ...sb.opts, fsOps: savingFs });
  assert.notEqual(saved.code, 'BACKUP_FAILED', saved.error);
  {
    assert.equal(saved.ok, false);
    assert.match(saved.errors[0].error, /original target is preserved at /);
    assert.equal(readRegularFile(target).text, '# Saved during link\n');
    const aside = fs.readdirSync(path.dirname(target)).filter((n) => n.includes('.hm-orig-'));
    assert.equal(aside.length, 1);
    assert.equal(fs.readlinkSync(path.join(path.dirname(target), aside[0])), userFile);
    fs.rmSync(path.join(path.dirname(target), aside[0]));
  }
  fs.rmSync(target, { force: true });

  // P2-11: switching from repository A to repository B backs up the existing link into A and relinks.
  const repoB = path.join(sb.root, 'dotfiles-repo-b');
  writeFile(path.join(repoB, 'rules', 'claude', 'CLAUDE.md'), '# Repo B rules\n');
  const first = linkDotfiles(sb.sourceDir, sb.opts);
  assert.equal(first.ok, true, JSON.stringify(first.errors));
  assert.equal(first.linked[0].method, 'symlink');
  const switched = linkDotfiles(repoB, sb.opts);
  assert.equal(switched.ok, true, `${switched.error} ${JSON.stringify(switched.errors)}`);
  assert.equal(fs.readFileSync(target, 'utf8'), '# Repo B rules\n');
  assert.equal(fs.realpathSync(target), fs.realpathSync(path.join(repoB, 'rules', 'claude', 'CLAUDE.md')));
  assert.equal(fs.readFileSync(src, 'utf8'), '# Repo rules\n');
});

test('#290 R5 WSL: probe output is framed, the probe reads one descriptor, omitted proposed files are reported', async (t) => {
  const sb = createSandbox('hm-290-r5-wsl-');
  t.after(() => sb.cleanup());
  writeFile(path.join(sb.homeDir, '.claude', 'CLAUDE.md'), '# Host claude\n');
  writeFile(path.join(sb.homeDir, '.codex', 'AGENTS.md'), '# Host codex\n');

  // P2-12: a replacement that was not read (aggregate bound) is reported, never previewed from the old host file.
  const wslAdapter = {
    async listDistros() {
      return { available: true, distros: [{ name: 'Ubuntu', state: 'Running' }] };
    },
    async probeDistro() {
      return { ok: true, home: '/home/dev', statuses: { 'rules/claude/CLAUDE.md': 'missing', 'rules/codex/AGENTS.md': 'missing' }, files: {} };
    },
  };
  const omitted = await syncWslDotfiles({
    ...sb.opts,
    wslAdapter,
    dryRun: true,
    proposedHostFiles: { 'rules/claude/CLAUDE.md': null, 'hooks/claude/hooks/big.sh': null },
  });
  assert.deepEqual(omitted.synced.map((s) => s.repoKey), ['rules/codex/AGENTS.md']);
  assert.deepEqual(
    omitted.skipped.map((s) => `${s.repoKey}:${s.reason}`).sort(),
    ['hooks/claude/hooks/big.sh:proposed-total-size-cap', 'rules/claude/CLAUDE.md:proposed-total-size-cap']
  );

  if (process.platform === 'win32') return;
  // P2-13: text a login profile prints before and after the probe result does not break the probe.
  const wslHome = path.join(sb.root, 'wsl-home');
  writeFile(path.join(wslHome, '.claude', 'CLAUDE.md'), '# WSL claude\n');
  // P1-6: a symlinked leaf is reported as `symlink` by the open itself; its referent is never read.
  const secretOutside = path.join(sb.root, 'outside-secret.md');
  fs.writeFileSync(secretOutside, '# OUTSIDE-REFERENT\n');
  fs.mkdirSync(path.join(wslHome, '.codex'), { recursive: true });
  fs.symlinkSync(secretOutside, path.join(wslHome, '.codex', 'AGENTS.md'));
  const simEnv = { ...process.env, HOME: wslHome };
  let rawProbe = '';
  const wslExec = async (cmd, args) => {
    const r = spawnSync('bash', ['-c', args[args.length - 1]], { env: simEnv, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
    rawProbe = r.stdout;
    return { code: r.status, stdout: `Welcome to Ubuntu {"motd": true}\n${r.stdout}\nlogout\n`, stderr: r.stderr, error: null };
  };
  const cmp = await compareWslDotfiles({ ...sb.opts, wslAdapter: { listDistros: wslAdapter.listDistros }, wslExec, systemRootFs: FAKE_SYSTEM_ROOT_FS });
  assert.equal(cmp.distros[0].scanned, true, cmp.distros[0].error);
  const entries = new Map(cmp.distros[0].entries.map((e) => [e.repoKey, e]));
  assert.equal(entries.get('rules/claude/CLAUDE.md').status, 'different');
  assert.equal(entries.get('rules/codex/AGENTS.md').status, 'wsl-blocked');
  assert.equal(entries.get('rules/codex/AGENTS.md').wslStatus, 'symlink');
  assert.equal(rawProbe.includes(Buffer.from('# OUTSIDE-REFERENT\n').toString('base64')), false);
  const probeScript = buildWslDotfilesProbeScript();
  assert.ok(probeScript.includes('O_NOFOLLOW') && probeScript.includes('fstatSync'));
  assert.equal(probeScript.includes('readFileSync'), false);
});

test('#290 R6 WSL: a host file that redaction changed is never written into WSL (`host-redacted`)', async (t) => {
  const sb = createSandbox('hm-290-wsl-redacted-');
  t.after(() => sb.cleanup());
  // CLAUDE.md names the host home path (rewritten to `~`), AGENTS.md holds a token (replaced by a placeholder).
  writeFile(path.join(sb.homeDir, '.claude', 'CLAUDE.md'), `# Host claude\nRun ${sb.homeDir}/bin/tool\n`);
  writeFile(path.join(sb.homeDir, '.codex', 'AGENTS.md'), `# Host codex\nGITHUB_TOKEN=${FAKE_GITHUB_TOKEN}\n`);
  writeFile(path.join(sb.homeDir, '.gemini', 'GEMINI.md'), '# Host gemini\n');

  const written = [];
  const backedUp = [];
  const wslAdapter = {
    async listDistros() {
      return { available: true, distros: [{ name: 'Ubuntu', state: 'Running' }] };
    },
    async probeDistro() {
      return {
        ok: true,
        home: '/home/dev',
        statuses: { 'rules/codex/AGENTS.md': 'missing', 'rules/gemini/GEMINI.md': 'missing' },
        files: { 'rules/claude/CLAUDE.md': { wslRel: '.claude/CLAUDE.md', sha256: 'x', text: '# WSL claude\n' } },
      };
    },
    async backupFile(distro, wslRel) {
      backedUp.push(wslRel);
      return { ok: true, backupPath: `/home/dev/.local/state/bk/${wslRel}` };
    },
    async writeFile(distro, wslRel, content) {
      written.push({ wslRel, content });
      return { ok: true };
    },
  };

  // The comparison still reports the entries: the refusal belongs to the sync.
  const cmp = await compareWslDotfiles({ ...sb.opts, wslAdapter });
  const statusOf = (key) => cmp.distros[0].entries.find((e) => e.repoKey === key).status;
  assert.equal(statusOf('rules/claude/CLAUDE.md'), 'different');
  assert.equal(statusOf('rules/codex/AGENTS.md'), 'host-only');

  for (const dryRun of [true, false]) {
    const res = await syncWslDotfiles({ ...sb.opts, dryRun, wslAdapter });
    assert.equal(res.ok, true, JSON.stringify(res.errors));
    assert.deepEqual(res.synced.map((s) => `${s.action}:${s.repoKey}`), ['create-in-wsl:rules/gemini/GEMINI.md']);
    assert.deepEqual(
      res.skipped.map((s) => `${s.reason}:${s.repoKey}`).sort(),
      ['host-redacted:rules/claude/CLAUDE.md', 'host-redacted:rules/codex/AGENTS.md']
    );
  }
  assert.deepEqual(written, [{ wslRel: '.gemini/GEMINI.md', content: '# Host gemini\n' }]);
  assert.deepEqual(backedUp, []);
  assert.ok(!written.some((w) => w.content.includes('[REDACTED]') || w.content.includes('~/bin/tool')));
});

test('#290 R6 redaction: a numeric string under a token-count key stays in JSON, YAML and TOML', () => {
  const opaque = ['zq9Xk2LmPp7RtVw4', 'YbNc8HdJf3Gs6Aa1'].join('');

  // JSON: `env.MAX_THINKING_TOKENS` is a count, not a credential.
  const countJson = JSON.stringify({ env: { MAX_THINKING_TOKENS: '8000', max_output_tokens: ' -12.5 ' } });
  assert.equal(detectPlaintextSecrets(countJson, 'configs/claude/settings.json'), false);
  const countOut = redactDotfileContent(countJson, 'configs/claude/settings.json');
  assert.equal(countOut.redacted, false);
  assert.deepEqual(JSON.parse(countOut.content).env, { MAX_THINKING_TOKENS: '8000', max_output_tokens: ' -12.5 ' });
  // A non-numeric string under a count key, and a numeric string under a credential key, are still redacted.
  const mixedJson = JSON.stringify({ env: { MAX_THINKING_TOKENS: opaque, API_TOKEN: '8000', GITHUB_TOKEN: opaque, MAX_TOKENS: '8000' } });
  assert.equal(detectPlaintextSecrets(mixedJson, 'configs/claude/settings.json'), true);
  assert.deepEqual(JSON.parse(redactDotfileContent(mixedJson, 'configs/claude/settings.json').content).env, {
    MAX_THINKING_TOKENS: '[REDACTED]',
    API_TOKEN: '[REDACTED]',
    GITHUB_TOKEN: '[REDACTED]',
    MAX_TOKENS: '8000',
  });

  // TOML
  const countToml = '[mcp_servers.a.env]\nMAX_THINKING_TOKENS = "8000"\nmax_tokens = \'1024\'\n';
  assert.equal(detectPlaintextSecrets(countToml, 'configs/codex/config.toml'), false);
  const tomlOut = redactDotfileContent(countToml, 'configs/codex/config.toml');
  assert.equal(tomlOut.content, countToml);
  assert.equal(tomlOut.redacted, false);
  const mixedToml = redactDotfileContent(
    `[mcp_servers.a.env]\nMAX_THINKING_TOKENS = "${opaque}"\nAPI_TOKEN = "8000"\nMAX_TOKENS = "8000"\n`,
    'configs/codex/config.toml'
  );
  assert.equal(mixedToml.content, '[mcp_servers.a.env]\nMAX_THINKING_TOKENS = "[REDACTED]"\nAPI_TOKEN = "[REDACTED]"\nMAX_TOKENS = "8000"\n');

  // YAML
  const countYaml = 'env:\n  MAX_THINKING_TOKENS: "8000"\n  max_tokens: 1024\n  - budget_tokens: \'2048\' # count\nname: x\n';
  assert.equal(detectPlaintextSecrets(countYaml, 'configs/x/config.yaml'), false);
  const yamlOut = redactDotfileContent(countYaml, 'configs/x/config.yaml');
  assert.equal(yamlOut.content, countYaml);
  assert.equal(yamlOut.redacted, false);
  const mixedYaml = redactDotfileContent(
    `env:\n  MAX_THINKING_TOKENS: "8000"\n  API_TOKEN: "8000"\n  MAX_TOKENS: ${opaque}\npassword: |\n  max_tokens: 99\nname: x\n`,
    'configs/x/config.yaml'
  );
  assert.equal(
    mixedYaml.content,
    'env:\n  MAX_THINKING_TOKENS: "8000"\n  API_TOKEN: "[REDACTED]"\n  MAX_TOKENS: "[REDACTED]"\npassword: "[REDACTED]"\nname: x\n'
  );
});

test('#290 R6 discovery: a source or skill directory below `backups`/`logs` ancestors is classified by its relative path', (t) => {
  const sb = createSandbox('hm-290-rel-excl-');
  t.after(() => sb.cleanup());
  // Every ancestor name here is an excluded directory segment for files INSIDE a dotfiles tree.
  const sourceDir = path.join(sb.root, 'backups', 'logs', 'cache', 'dotfiles-repo');
  writeFile(path.join(sourceDir, 'rules', 'claude', 'CLAUDE.md'), '# Claude rules\n');
  writeFile(path.join(sourceDir, 'skills', 'claude', 'demo', 'SKILL.md'), '# Demo skill\n');
  writeFile(path.join(sourceDir, 'skills', 'claude', 'demo', 'lib', 'helper.sh'), '#!/bin/sh\necho ok\n');
  // Relative-path exclusions still apply below the source root.
  writeFile(path.join(sourceDir, 'rules', 'claude', '.env'), 'X=1\n');

  const found = discoverSourceDotfiles(sourceDir, sb.opts);
  assert.equal(found.ok, true);
  assert.deepEqual(found.entries.map((e) => `${e.kind}:${e.repoKey}:${e.fileCount}`), [
    'file:rules/claude/CLAUDE.md:1',
    'dir:skills/claude/demo:2',
  ]);
  assert.deepEqual(
    found.excluded.map((e) => `${e.relPath}:${e.reason}`),
    ['rules/claude/.env:protected-auth']
  );

  // Linking from that directory, then exporting into a directory with the same ancestors, keeps every file.
  const linked = linkDotfiles(sourceDir, { ...sb.opts, yes: true });
  assert.equal(linked.ok, true, JSON.stringify(linked));
  assert.ok(fs.existsSync(path.join(sb.homeDir, '.claude', 'skills', 'demo', 'lib', 'helper.sh')));
  const destDir = path.join(sb.root, 'backups', 'logs', 'export');
  const exported = exportDotfiles(destDir, sb.opts);
  assert.equal(exported.ok, true, JSON.stringify(exported));
  assert.ok(fs.existsSync(path.join(destDir, 'rules', 'claude', 'CLAUDE.md')));
  assert.ok(fs.existsSync(path.join(destDir, 'skills', 'claude', 'demo', 'lib', 'helper.sh')));
});
