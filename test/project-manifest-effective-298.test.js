import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  MAX_MANIFEST_BYTES,
  discoverProjectManifest,
  evaluateProjectManifest,
  isValidSemver,
  validateProjectManifest,
} from '../src/project-manifest.js';
import { formatHomeRedactedPath, resolveEffectiveRules } from '../src/rules-effective.js';
import {
  collectRepoMcpServers,
  collectRepoMcpServersInChain,
  formatProjectAuditGithub,
  formatProjectAuditJson,
  formatProjectAuditText,
  runProjectDoctorAudit,
} from '../src/project-audit.js';
import { runDoctorDiagnostics } from '../src/doctor.js';
import { compareSemver } from '../src/versions.js';
import { visibleLength } from '../src/ansi.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');
const BIN_PATH = path.join(REPO_ROOT, 'bin', 'hm.js');

function makeSandbox(prefix = 'hm-298-') {
  const rawRoot = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const root = fs.realpathSync.native(rawRoot);
  const homeDir = path.join(root, 'home');
  const configDir = path.join(root, 'hm-config');
  const repoDir = path.join(root, 'repo');
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(configDir, { recursive: true });
  fs.mkdirSync(repoDir, { recursive: true });
  return { root, homeDir, configDir, repoDir };
}

function writeEnsure(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, 'utf8');
}

function makeFakeGitRoot(dir) {
  fs.mkdirSync(path.join(dir, '.git'), { recursive: true });
}

function runHm(args, sb, extraEnv = {}, cwd = sb.repoDir) {
  const env = {
    ...process.env,
    HOME: sb.homeDir,
    USERPROFILE: sb.homeDir,
    APPDATA: path.join(sb.homeDir, 'AppData', 'Roaming'),
    LOCALAPPDATA: path.join(sb.homeDir, 'AppData', 'Local'),
    XDG_CONFIG_HOME: path.join(sb.homeDir, '.config'),
    XDG_DATA_HOME: path.join(sb.homeDir, '.local', 'share'),
    XDG_CACHE_HOME: path.join(sb.homeDir, '.cache'),
    HM_CONFIG_DIR: sb.configDir,
    // Host Codex config must never affect CLI tests.
    CODEX_HOME: path.join(sb.homeDir, '.codex'),
    NO_COLOR: '1',
    TERM: 'xterm-256color',
    ...extraEnv,
  };
  delete env.FORCE_COLOR;
  return spawnSync(process.execPath, [BIN_PATH, ...args], {
    cwd,
    env,
    encoding: 'utf8',
    shell: false,
    windowsHide: true,
    timeout: 30_000,
  });
}

// ── 1. Strict Schema Validation (`hm.json`) ─────────────────────────────────

test('#298: validateProjectManifest accepts valid hm.json (array & map forms), preserves Linux case sensitivity, and redacts unsafe schemas', () => {
  assert.equal(isValidSemver('1.2.3'), true);
  assert.equal(isValidSemver('v2.0.0-beta.1'), true);
  assert.equal(isValidSemver('0.10.4+build.7'), true);
  assert.equal(isValidSemver('1.2'), false);
  assert.equal(isValidSemver('latest'), false);
  assert.equal(isValidSemver('01.2.3'), false);
  assert.equal(isValidSemver('1.2.3.4'), false);

  // Valid array + alias schema
  const okArray = validateProjectManifest(
    JSON.stringify({
      schemaVersion: 1,
      name: 'demo-repo',
      harnesses: ['claude', { id: 'codex', minVersion: 'v0.10.0', optional: true }],
      mcp: ['github', { name: 'context7', scope: 'project', harness: ['claude', 'codex'] }],
      instructions: ['AGENTS.md', './CLAUDE.md'],
      rules: { maxChars: 8000, maxLines: 200, requireCanonical: true },
    })
  );
  assert.equal(okArray.valid, true, JSON.stringify(okArray.errors));
  assert.equal(okArray.manifest.schemaVersion, 1);
  assert.equal(okArray.manifest.harnesses.length, 2);
  assert.equal(okArray.manifest.harnesses[1].minVersion, '0.10.0');
  assert.equal(okArray.manifest.harnesses[1].optional, true);
  assert.deepEqual(okArray.manifest.instructions, ['AGENTS.md', 'CLAUDE.md']);
  assert.equal(okArray.manifest.rules.maxChars, 8000);
  assert.equal(okArray.manifest.rules.requireCanonical, true);

  // Valid map + alias fields (`clis`, `requiredMcps`, `canonicalInstructions`)
  const okMap = validateProjectManifest(
    JSON.stringify({
      clis: {
        claude: '1.0.0',
        gemini: { minVersion: '0.5.0' },
        cursor: true,
        ignoredTool: false,
      },
      requiredMcps: ['postgres'],
      canonicalInstructions: ['AGENTS.md'],
    })
  );
  assert.equal(okMap.valid, true, JSON.stringify(okMap.errors));
  assert.deepEqual(
    okMap.manifest.harnesses.map((h) => [h.id, h.minVersion]),
    [
      ['claude', '1.0.0'],
      ['gemini', '0.5.0'],
      ['cursor', null],
    ]
  );
  assert.equal(okMap.manifest.mcp[0].name, 'postgres');

  // Fix #13: Case-sensitive instruction paths preserved on Linux, folded on win32/darwin
  const linuxCase = validateProjectManifest(
    JSON.stringify({ instructions: ['AGENTS.md', 'agents.md'] }),
    { platform: 'linux' }
  );
  assert.equal(linuxCase.valid, true);
  assert.deepEqual(linuxCase.manifest.instructions, ['AGENTS.md', 'agents.md']);

  const winCase = validateProjectManifest(
    JSON.stringify({ instructions: ['AGENTS.md', 'agents.md'] }),
    { platform: 'win32' }
  );
  assert.equal(winCase.valid, true);
  assert.deepEqual(winCase.manifest.instructions, ['AGENTS.md']);

  // Invalid JSON syntax
  const badJson = validateProjectManifest('{"schemaVersion": 1,');
  assert.equal(badJson.valid, false);
  assert.match(badJson.errors[0], /Invalid JSON syntax/i);

  // Prototype-pollution keys rejected at top-level and nested
  const protoTop = validateProjectManifest('{"__proto__": {"polluted": true}, "schemaVersion": 1}');
  assert.equal(protoTop.valid, false);
  assert.ok(protoTop.errors.some((e) => /prototype-pollution/i.test(e)));

  const protoNested = validateProjectManifest('{"rules": {"constructor": {"polluted": true}}}');
  assert.equal(protoNested.valid, false);
  assert.ok(protoNested.errors.some((e) => /prototype-pollution/i.test(e)));

  // Fix #8: Secret-like tokens in invalid keys/values must be redacted in validation errors
  const secretCanary = 'sk-ant-ManifestSecretCanary9988776655';
  const secretSchema = validateProjectManifest(
    JSON.stringify({
      [secretCanary]: true,
      instructions: [`/secret/${secretCanary}.md`],
      harnesses: [secretCanary],
    })
  );
  assert.equal(secretSchema.valid, false);
  const joinedErrors = secretSchema.errors.join('\n');
  assert.equal(joinedErrors.includes(secretCanary), false, 'Validation errors must NEVER echo raw secrets');

  // Unknown top-level field, bad schemaVersion, bad semver, bad field types, path traversal
  const badSchema = validateProjectManifest(
    JSON.stringify({
      schemaVersion: 2,
      unknownKey: true,
      harnesses: { claude: 'not-semver' },
      mcp: 'github',
      instructions: ['../escape.md', '/etc/passwd'],
      rules: { maxChars: -10, requireCanonical: 'yes', extra: 1 },
    })
  );
  assert.equal(badSchema.valid, false);
  assert.ok(badSchema.errors.some((e) => /schemaVersion/i.test(e)));
  assert.ok(badSchema.errors.some((e) => /Unknown top-level field "unknownKey"/i.test(e)));
  assert.ok(badSchema.errors.some((e) => /valid SemVer/i.test(e)));
  assert.ok(badSchema.errors.some((e) => /Field "mcp" must be an array/i.test(e)));
  assert.ok(badSchema.errors.some((e) => /traversal/i.test(e)));
  assert.ok(badSchema.errors.some((e) => /repository-relative/i.test(e)));
  assert.ok(badSchema.errors.some((e) => /rules\.maxChars/i.test(e)));
  assert.ok(badSchema.errors.some((e) => /rules\.requireCanonical/i.test(e)));
  assert.ok(badSchema.errors.some((e) => /Unknown property "extra"/i.test(e)));
});

// ── 2. Discovery Walking Upward, Oversized Cap & Symlink Escape Guard ───────

test('#298: discoverProjectManifest walks up to git root, rejects oversized files, and blocks symlink escapes', (t) => {
  const sb = makeSandbox('hm-298-disc-');
  t.after(() => fs.rmSync(sb.root, { recursive: true, force: true }));

  makeFakeGitRoot(sb.repoDir);
  const subDir = path.join(sb.repoDir, 'packages', 'web');
  fs.mkdirSync(subDir, { recursive: true });
  writeEnsure(
    path.join(sb.repoDir, 'hm.json'),
    JSON.stringify({ schemaVersion: 1, instructions: ['AGENTS.md'] })
  );

  // Discovered from nested subdir walking up to git root
  const found = discoverProjectManifest(subDir);
  assert.equal(found.found, true);
  assert.equal(found.valid, true);
  assert.equal(found.relPath, 'hm.json');
  assert.equal(found.projectRoot, sb.repoDir);

  // Oversized manifest rejected
  const oversizedRepo = path.join(sb.root, 'oversized');
  fs.mkdirSync(oversizedRepo, { recursive: true });
  writeEnsure(path.join(oversizedRepo, 'hm.json'), '{"description":"' + 'a'.repeat(MAX_MANIFEST_BYTES + 1024) + '"}');
  const overRes = discoverProjectManifest(oversizedRepo);
  assert.equal(overRes.found, true);
  assert.equal(overRes.valid, false);
  assert.equal(overRes.status, 'oversized');
  assert.match(overRes.errors[0], /128 KiB/i);

  // Symlink escaping repo root rejected (if platform allows creating symlinks)
  const symRepo = path.join(sb.root, 'sym-repo');
  const outsideFile = path.join(sb.root, 'outside-hm.json');
  fs.mkdirSync(symRepo, { recursive: true });
  writeEnsure(outsideFile, JSON.stringify({ schemaVersion: 1 }));
  let symlinkCreated = false;
  try {
    fs.symlinkSync(outsideFile, path.join(symRepo, 'hm.json'));
    symlinkCreated = true;
  } catch {
    symlinkCreated = false;
  }
  if (symlinkCreated) {
    const symRes = discoverProjectManifest(symRepo);
    assert.equal(symRes.found, true);
    assert.equal(symRes.valid, false);
    assert.equal(symRes.status, 'escape');
    assert.match(symRes.errors[0], /outside the project root/i);
  }
});

// ── 3. Evaluation: Passing/Failing Checks, Repo-Only Safety, Project-Scoped MCP, Oversized maxChars ─

test('#298: evaluateProjectManifest, runProjectDoctorAudit, and runDoctorDiagnostics handle manifest checks, repo MCPs, projectPath scoping, and oversized rules', async (t) => {
  const sb = makeSandbox('hm-298-eval-');
  t.after(() => fs.rmSync(sb.root, { recursive: true, force: true }));

  makeFakeGitRoot(sb.repoDir);
  writeEnsure(path.join(sb.repoDir, 'AGENTS.md'), '# Agents\nFollow repo rules.\n');
  writeEnsure(path.join(sb.repoDir, 'CLAUDE.md'), '# Claude\n@./AGENTS.md\n');
  writeEnsure(
    path.join(sb.repoDir, '.mcp.json'),
    JSON.stringify({ mcpServers: { github: { command: 'node', args: ['-v'] } } }, null, 2)
  );
  writeEnsure(
    path.join(sb.repoDir, 'hm.json'),
    JSON.stringify(
      {
        schemaVersion: 1,
        harnesses: {
          claude: { minVersion: '1.2.0' },
          codex: '0.10.0',
        },
        mcp: [
          { name: 'github', scope: 'project' },
          { name: 'context7', scope: 'any' },
        ],
        instructions: ['AGENTS.md', 'CLAUDE.md'],
        rules: { maxChars: 2000, requireCanonical: true },
      },
      null,
      2
    )
  );

  // Case A: Everything satisfied (with caller-injected harnesses & mcpServers)
  const passingAudit = await runProjectDoctorAudit({
    cwd: sb.repoDir,
    ci: true,
    harnesses: [
      { id: 'claude', installed: true, installedVersion: '1.5.0', commands: ['claude'] },
      { id: 'codex', installed: true, installedVersion: '0.12.1', commands: ['codex'] },
    ],
    mcpServers: [{ name: 'context7', harnessId: 'claude', scope: 'global', enabled: true }],
  });
  assert.equal(passingAudit.projectManifest.found, true);
  assert.equal(passingAudit.projectManifest.valid, true);
  assert.equal(passingAudit.projectManifest.hostChecksSkipped, false);
  assert.equal(passingAudit.projectManifest.checks.harnessesChecked, 2);
  assert.equal(passingAudit.projectManifest.checks.mcpsChecked, 2);
  assert.equal(passingAudit.projectManifest.checks.instructionsChecked, 2);
  assert.equal(passingAudit.ok, true, JSON.stringify(passingAudit.items, null, 2));

  // Case B (Fixes #1 & #2): Repo-only default (`includeHost: false`, no injected harnesses/mcpServers)
  // MUST NOT execute host binaries or scan user HOME; skips host harness & user MCP with info `host-check-skipped`
  const repoOnlyAudit = await runProjectDoctorAudit({
    cwd: sb.repoDir,
    ci: true,
    failOn: 'warn', // even strict mode passes on `info` host-check-skipped!
  });
  assert.equal(repoOnlyAudit.ok, true, JSON.stringify(repoOnlyAudit.items, null, 2));
  assert.equal(repoOnlyAudit.projectManifest.hostChecksSkipped, true);
  assert.equal(repoOnlyAudit.projectManifest.checks.harnessesSkipped, 2);
  assert.equal(repoOnlyAudit.projectManifest.checks.mcpsSkipped, 1); // context7 (any); github satisfied by .mcp.json!
  const skipItems = repoOnlyAudit.items.filter((it) => it.kind === 'host-check-skipped');
  assert.equal(skipItems.length, 2);
  assert.ok(skipItems.every((it) => it.severity === 'info'));

  // Case C (Fix #3): Full `runDoctorDiagnostics` shares repo MCP collector so `.mcp.json` satisfies project MCPs!
  const fullDoctorPass = runDoctorDiagnostics({
    cwd: sb.repoDir,
    homeDir: sb.homeDir,
    harnesses: [
      { id: 'claude', name: 'Claude Code', installed: true, installedVersion: '1.5.0', commands: ['claude'] },
      { id: 'codex', name: 'Codex', installed: true, installedVersion: '0.12.0', commands: ['codex'] },
    ],
    ecosystem: {
      mcpServers: [{ name: 'context7', harnessId: 'claude', scope: 'global', enabled: true }],
      lsps: [],
      hooks: [],
      skills: [],
      rules: [],
      configs: [],
    },
  });
  assert.equal(fullDoctorPass.projectManifest?.found, true);
  assert.equal(
    fullDoctorPass.items.some((it) => it.kind === 'project-mcp-missing'),
    false,
    'Full Doctor must recognize repo .mcp.json (`github`) as satisfying hm.json'
  );
  assert.ok(collectRepoMcpServers(sb.repoDir).some((s) => s.name === 'github' && s.enabled));

  // Case D (Fix #4): Project-scoped MCP in ecosystemMcpServers for a DIFFERENT project must NOT satisfy this project
  const otherProjectDir = path.join(sb.root, 'some-other-repo');
  fs.mkdirSync(otherProjectDir, { recursive: true });
  const discRepo = discoverProjectManifest(sb.repoDir);
  const wrongProjectEval = evaluateProjectManifest({
    manifestResult: discRepo,
    cwd: sb.repoDir,
    harnesses: [
      { id: 'claude', installed: true, installedVersion: '1.5.0', commands: ['claude'] },
      { id: 'codex', installed: true, installedVersion: '0.12.0', commands: ['codex'] },
    ],
    repoMcpServers: [],
    ecosystemMcpServers: [
      { name: 'github', harnessId: 'claude', scope: 'project', projectPath: otherProjectDir, enabled: true },
      { name: 'context7', harnessId: 'claude', scope: 'global', enabled: true },
    ],
  });
  assert.ok(
    wrongProjectEval.items.some((it) => it.kind === 'project-mcp-missing' && /github/i.test(it.title)),
    'Project-scoped MCP from another repo must NOT satisfy audited project'
  );

  // Same entry with matching projectPath DOES satisfy
  const rightProjectEval = evaluateProjectManifest({
    manifestResult: discRepo,
    cwd: sb.repoDir,
    harnesses: [
      { id: 'claude', installed: true, installedVersion: '1.5.0', commands: ['claude'] },
      { id: 'codex', installed: true, installedVersion: '0.12.0', commands: ['codex'] },
    ],
    repoMcpServers: [],
    ecosystemMcpServers: [
      { name: 'github', harnessId: 'claude', scope: 'project', projectPath: sb.repoDir, enabled: true },
      { name: 'context7', harnessId: 'claude', scope: 'global', enabled: true },
    ],
  });
  assert.equal(
    rightProjectEval.items.some((it) => it.kind === 'project-mcp-missing'),
    false,
    'Project-scoped MCP matching audited projectRoot must satisfy hm.json'
  );

  // Case E: Missing harness, outdated minVersion, missing MCP, missing instruction, and >512 KiB truncated file vs maxChars (Fix #12)
  const failRepo = path.join(sb.root, 'fail-repo');
  fs.mkdirSync(failRepo, { recursive: true });
  makeFakeGitRoot(failRepo);
  // Write >512 KiB file so bounded 512 KiB fast read truncates -> stream counter must still catch maxChars & maxLines!
  const bigLines = Array.from({ length: 6000 }, (_, i) => `Rule line ${i}: ${'a'.repeat(90)}`).join('\n') + '\n';
  assert.ok(Buffer.byteLength(bigLines, 'utf8') > 512 * 1024);
  writeEnsure(path.join(failRepo, 'AGENTS.md'), bigLines);
  writeEnsure(
    path.join(failRepo, 'hm.json'),
    JSON.stringify({
      schemaVersion: 1,
      harnesses: [
        { id: 'claude', minVersion: '2.0.0' },
        { id: 'codex', minVersion: '0.10.0' },
      ],
      mcp: [{ name: 'missing-mcp', scope: 'any' }],
      instructions: ['AGENTS.md', 'GEMINI.md'],
      rules: { maxChars: 1000, maxLines: 500 },
    })
  );

  const failingAudit = await runProjectDoctorAudit({
    cwd: failRepo,
    ci: true,
    harnesses: [
      { id: 'claude', installed: true, installedVersion: '1.4.0', commands: ['claude'] },
      { id: 'codex', installed: false, installedVersion: null, commands: ['codex'] },
    ],
    mcpServers: [{ name: 'missing-mcp', harnessId: 'claude', scope: 'global', disabled: true }],
  });
  assert.equal(failingAudit.ok, false);
  const kinds = new Set(failingAudit.items.map((it) => it.kind));
  assert.ok(kinds.has('project-harness-version'));
  assert.ok(kinds.has('project-harness-missing'));
  assert.ok(kinds.has('project-mcp-missing'));
  assert.ok(kinds.has('project-instruction-missing'));
  assert.ok(
    failingAudit.items.some((it) => it.key.includes('manifest-maxChars')),
    'Oversized (>512 KiB) file must NOT falsely pass rules.maxChars'
  );
  assert.ok(
    failingAudit.items.some((it) => it.key.includes('manifest-maxLines')),
    'Oversized (>512 KiB) file must NOT falsely pass rules.maxLines'
  );
  for (const it of failingAudit.items.filter((x) => x.kind.startsWith('project-'))) {
    assert.ok(typeof it.remediation === 'string' && it.remediation.length > 0, `Missing remediation on ${it.kind}`);
  }

  // Explicit `compareSemver` prerelease check
  const discFail = discoverProjectManifest(failRepo);
  const directEval = evaluateProjectManifest({
    manifestResult: discFail,
    cwd: failRepo,
    harnesses: [{ id: 'claude', installed: true, installedVersion: '2.0.0-alpha.1', commands: ['claude'] }],
    compareSemver,
  });
  assert.ok(
    directEval.items.some((it) => it.kind === 'project-harness-version' && it.harness === 'claude'),
    'Prerelease 2.0.0-alpha.1 must be considered < 2.0.0'
  );
});

// ── 4. Effective Precedence: Additive vs Shadowed, Conditional Rules, CODEX_HOME, Symlink & Non-Git Bounds ─

test('#298: resolveEffectiveRules classifies winning, additive, conditional, and shadowed accurately across all 6 harnesses and enforces symlink/non-git bounds', (t) => {
  const sb = makeSandbox('hm-298-eff-');
  t.after(() => fs.rmSync(sb.root, { recursive: true, force: true }));

  makeFakeGitRoot(sb.repoDir);
  const subDir = path.join(sb.repoDir, 'packages', 'app');
  fs.mkdirSync(subDir, { recursive: true });

  // Custom CODEX_HOME with config.toml specifying fallback filename & max bytes (Fix #10)
  const customCodexHome = path.join(sb.homeDir, 'custom-codex');
  writeEnsure(
    path.join(customCodexHome, 'config.toml'),
    'project_doc_fallback_filenames = ["TEAM_GUIDE.md"]\nproject_doc_max_bytes = 256\n'
  );
  writeEnsure(path.join(customCodexHome, 'AGENTS.md'), '# Global Codex\n');

  // Other user-global files under fake HOME
  writeEnsure(path.join(sb.homeDir, '.claude', 'CLAUDE.md'), '# Global Claude\nLine 2\n');
  writeEnsure(path.join(sb.homeDir, '.gemini', 'GEMINI.md'), '# Global Gemini\n');
  writeEnsure(path.join(sb.homeDir, '.config', 'opencode', 'AGENTS.md'), '# Global OpenCode\n');
  writeEnsure(path.join(sb.homeDir, '.agents', 'AGENTS.md'), '# Shared Fallback Agents\n');
  writeEnsure(path.join(sb.homeDir, '.cursor', 'rules', 'global.mdc'), '---\nalwaysApply: true\n---\n# Global Cursor\n');
  writeEnsure(path.join(sb.homeDir, '.copilot', 'copilot-instructions.md'), '# Global Copilot\n');

  // Repo root files
  writeEnsure(path.join(sb.repoDir, 'CLAUDE.md'), '# Root Claude\n');
  writeEnsure(path.join(sb.repoDir, '.claude', 'rules', 'always.md'), '# Always-on Claude rule\n');
  writeEnsure(path.join(sb.repoDir, '.claude', 'rules', 'ts-only.md'), '---\npaths:\n  - "src/**/*.ts"\n---\n# TS rule\n');
  writeEnsure(path.join(sb.repoDir, 'AGENTS.md'), '# Root Agents\nShared instructions.\n');
  writeEnsure(path.join(sb.repoDir, 'TEAM_GUIDE.md'), '# Codex Fallback Guide\n');
  writeEnsure(path.join(sb.repoDir, 'GEMINI.md'), '# Root Gemini\n');
  writeEnsure(path.join(sb.repoDir, '.cursorrules'), '# Legacy cursor rules\n');
  writeEnsure(path.join(sb.repoDir, '.cursor', 'rules', 'style.mdc'), '---\nalwaysApply: true\n---\n# Cursor Style\n');
  writeEnsure(path.join(sb.repoDir, '.cursor', 'rules', 'react.mdc'), '---\nglobs: "*.tsx"\nalwaysApply: false\n---\n# React only\n');
  writeEnsure(path.join(sb.repoDir, '.github', 'copilot-instructions.md'), '# Repo Copilot\n');
  writeEnsure(
    path.join(sb.repoDir, '.github', 'instructions', 'tests.instructions.md'),
    '---\napplyTo: "test/**/*.js"\n---\n# Test instructions\n'
  );

  // Subdir (`packages/app`) overrides
  writeEnsure(path.join(subDir, 'CLAUDE.local.md'), '# Local Claude Override\n');
  writeEnsure(path.join(subDir, 'CLAUDE.md'), '# App Claude\n');
  writeEnsure(path.join(subDir, 'AGENTS.override.md'), '# App Codex Override\n');
  writeEnsure(path.join(subDir, 'AGENTS.md'), '# App Agents\n');

  const eff = resolveEffectiveRules({
    cwd: subDir,
    homeDir: sb.homeDir,
    codexHome: customCodexHome,
    includeGlobal: true,
  });

  assert.equal(eff.harnesses.length, 6);
  assert.equal(eff.summary.harnessesChecked, 6);
  assert.equal(eff.summary.harnessesWithFiles, 6);
  assert.ok(eff.summary.winningFiles >= 6);
  assert.ok(eff.summary.additiveFiles >= 1);
  assert.ok(eff.summary.conditionalFiles >= 3);
  assert.ok(eff.summary.shadowedFiles >= 3);

  const byId = new Map(eff.harnesses.map((h) => [h.harnessId, h]));

  // Claude (Fix #7 & #11): CLAUDE.local.md wins; CLAUDE.md + unconditional .claude/rules/always.md + repo + global are additive;
  // path-scoped .claude/rules/ts-only.md is conditional!
  const claude = byId.get('claude');
  assert.equal(claude.winning[0].fileName, 'CLAUDE.local.md');
  assert.ok(claude.additive.some((f) => f.fileName === 'CLAUDE.md' && f.scope === 'cwd'));
  assert.ok(claude.additive.some((f) => f.fileName === '.claude/rules/always.md' && f.scope === 'repo-root'));
  assert.ok(claude.additive.some((f) => f.scope === 'global' && f.displayPath === '~/.claude/CLAUDE.md'));
  assert.ok(claude.conditional.some((f) => f.fileName === '.claude/rules/ts-only.md' && f.status === 'conditional'));
  assert.equal(claude.shadowed.length, 0, 'Claude loads unconditional instructions additively');

  // Codex (Fix #7 & #10): per-dir slot selection!
  // Same-dir AGENTS.md is shadowed by AGENTS.override.md; repo-root AGENTS.md & CODEX_HOME AGENTS.md are additive;
  // repo-root TEAM_GUIDE.md (from CODEX_HOME fallback_filenames) is shadowed by repo-root AGENTS.md!
  const codex = byId.get('codex');
  assert.equal(codex.projectDocMaxBytes, 256);
  assert.deepEqual(codex.fallbackFilenames, ['TEAM_GUIDE.md']);
  assert.equal(codex.winning[0].fileName, 'AGENTS.override.md');
  assert.ok(codex.shadowed.some((f) => f.fileName === 'AGENTS.md' && f.scope === 'cwd'));
  assert.ok(codex.additive.some((f) => f.fileName === 'AGENTS.md' && f.scope === 'repo-root'));
  assert.ok(codex.shadowed.some((f) => f.fileName === 'TEAM_GUIDE.md' && f.scope === 'repo-root'));
  assert.ok(codex.additive.some((f) => f.scope === 'global' && f.displayPath === '~/custom-codex/AGENTS.md'));

  // OpenCode (Fix #7): same-dir CLAUDE.md shadowed by AGENTS.md; ~/.agents/AGENTS.md shadowed by ~/.config/opencode/AGENTS.md;
  // repo-root AGENTS.md and ~/.config/opencode/AGENTS.md loaded additively!
  const opencode = byId.get('opencode');
  assert.equal(opencode.winning[0].fileName, 'AGENTS.md');
  assert.ok(opencode.shadowed.some((f) => f.fileName === 'CLAUDE.md' && f.scope === 'cwd'));
  assert.ok(opencode.additive.some((f) => f.scope === 'global' && f.displayPath === '~/.config/opencode/AGENTS.md'));
  assert.ok(opencode.shadowed.some((f) => f.scope === 'global' && f.displayPath === '~/.agents/AGENTS.md'));

  // Cursor (Fix #7 & #11): alwaysApply .mdc active; glob-scoped react.mdc is conditional; legacy .cursorrules is shadowed!
  const cursor = byId.get('cursor');
  assert.ok(cursor.winning.some((f) => f.fileName === 'AGENTS.md' && f.scope === 'cwd'));
  assert.ok(cursor.additive.some((f) => f.fileName === '.cursor/rules/style.mdc'));
  assert.ok(cursor.conditional.some((f) => f.fileName === '.cursor/rules/react.mdc' && f.status === 'conditional'));
  assert.ok(cursor.shadowed.some((f) => f.fileName === '.cursorrules' && /legacy/i.test(f.reason)));

  // Copilot (Fix #11): scoped applyTo .instructions.md is conditional!
  const copilot = byId.get('copilot');
  assert.ok(copilot.conditional.some((f) => f.fileName === '.github/instructions/tests.instructions.md' && f.status === 'conditional'));

  // Fix #9: Home redaction across EVERY serialized field
  const serialized = JSON.stringify(eff);
  assert.equal(serialized.includes(sb.homeDir), false, 'Effective rules JSON must redact homeDir everywhere');
  assert.equal(formatHomeRedactedPath(path.join(sb.homeDir, '.claude', 'CLAUDE.md'), sb.homeDir), '~/.claude/CLAUDE.md');

  // Fix #6: Repo-only mode (`includeGlobal: false`) in a NON-git subdir inside HOME MUST stop at absCwd (NEVER walk up into HOME!)
  const nonGitUnderHome = path.join(sb.homeDir, 'scratch-project', 'nested');
  fs.mkdirSync(nonGitUnderHome, { recursive: true });
  writeEnsure(path.join(sb.homeDir, 'CLAUDE.md'), '# Home root poison\n');
  writeEnsure(path.join(sb.homeDir, 'scratch-project', 'CLAUDE.md'), '# Parent non-git poison\n');
  const nonGitRepoOnly = resolveEffectiveRules({
    cwd: nonGitUnderHome,
    homeDir: null,
    includeGlobal: false,
  });
  const claudeNonGit = nonGitRepoOnly.harnesses.find((h) => h.harnessId === 'claude');
  assert.equal(claudeNonGit.files.length, 0, 'Non-git repo-only mode must stop strictly at absCwd and never walk into parent/HOME');

  // Fix #5: Symlinked rule file escaping canonical repo root is skipped
  const symRepo = path.join(sb.root, 'sym-rules-repo');
  const outsideRule = path.join(sb.root, 'outside-secret-rule.md');
  fs.mkdirSync(symRepo, { recursive: true });
  makeFakeGitRoot(symRepo);
  writeEnsure(outsideRule, '# Outside secret rule\n');
  let ruleSymlinkCreated = false;
  try {
    fs.symlinkSync(outsideRule, path.join(symRepo, 'CLAUDE.md'));
    ruleSymlinkCreated = true;
  } catch {
    ruleSymlinkCreated = false;
  }
  if (ruleSymlinkCreated) {
    const symEff = resolveEffectiveRules({ cwd: symRepo, homeDir: null, includeGlobal: false });
    const symClaude = symEff.harnesses.find((h) => h.harnessId === 'claude');
    assert.equal(symClaude.files.length, 0, 'Symlinked rule escaping repo root must be skipped before reading');
  }
});

// ── 5. CLI End-to-End Tests (`hm rules --effective` & `hm doctor --project`) ─

test('#298: CLI hm rules --effective (--json & human table) and hm doctor --project (--json & text) work end-to-end with strict HOME isolation', (t) => {
  const sb = makeSandbox('hm-298-cli-');
  t.after(() => fs.rmSync(sb.root, { recursive: true, force: true }));

  makeFakeGitRoot(sb.repoDir);
  const subDir = path.join(sb.repoDir, 'services', 'api');
  fs.mkdirSync(subDir, { recursive: true });

  writeEnsure(path.join(sb.homeDir, '.claude', 'CLAUDE.md'), '# Global Claude\n');
  writeEnsure(path.join(sb.repoDir, 'AGENTS.md'), '# Root Agents\n');
  writeEnsure(path.join(sb.repoDir, 'CLAUDE.md'), '# Root Claude\n@./AGENTS.md\n');
  writeEnsure(path.join(subDir, 'AGENTS.override.md'), '# API Override\n');
  writeEnsure(path.join(subDir, 'AGENTS.md'), '# API Agents\n');
  writeEnsure(path.join(subDir, 'CLAUDE.md'), '# API Claude\n');
  writeEnsure(
    path.join(sb.repoDir, '.mcp.json'),
    JSON.stringify({ mcpServers: { docs: { command: 'node', args: ['-v'] } } })
  );
  writeEnsure(
    path.join(sb.repoDir, 'hm.json'),
    JSON.stringify({
      schemaVersion: 1,
      harnesses: [{ id: 'claude', minVersion: '1.0.0' }],
      mcp: [{ name: 'docs', scope: 'project' }],
      instructions: ['AGENTS.md', 'CLAUDE.md'],
    })
  );

  // 1) `hm rules --effective --json --cwd <subdir>`
  const effJsonRes = runHm(['rules', '--effective', '--json', '--cwd', subDir], sb);
  assert.equal(effJsonRes.status, 0, `hm rules --effective --json failed:\n${effJsonRes.stderr}`);
  assert.equal(effJsonRes.stdout.includes(sb.homeDir), false, 'CLI JSON must redact HOME');
  const effPayload = JSON.parse(effJsonRes.stdout);
  assert.equal(effPayload.summary.harnessesChecked, 6);
  const claudeEff = effPayload.harnesses.find((h) => h.harnessId === 'claude');
  assert.equal(claudeEff.winning[0].scope, 'cwd');
  assert.ok(claudeEff.additive.some((f) => f.scope === 'repo-root'));
  assert.ok(claudeEff.additive.some((f) => f.scope === 'global' && f.displayPath === '~/.claude/CLAUDE.md'));
  const codexEff = effPayload.harnesses.find((h) => h.harnessId === 'codex');
  assert.equal(codexEff.winning[0].fileName, 'AGENTS.override.md');
  assert.ok(codexEff.shadowed.some((f) => f.fileName === 'AGENTS.md' && f.scope === 'cwd'));

  // 2) `hm rules --effective --cwd <subdir>` human table at COLUMNS=60 (no line overflow)
  const effHumanRes = runHm(['rules', '--effective', '--ascii', '--cwd', subDir], sb, { COLUMNS: '60' });
  assert.equal(effHumanRes.status, 0, effHumanRes.stderr);
  assert.match(effHumanRes.stdout, /Effective Agent Instruction Precedence/);
  assert.match(effHumanRes.stdout, /winning/);
  assert.match(effHumanRes.stdout, /additive/);
  assert.match(effHumanRes.stdout, /shadowed/);
  for (const line of effHumanRes.stdout.split(/\r?\n/)) {
    assert.ok(visibleLength(line) <= 60, `hm rules --effective overflowed 60 cols: "${line}"`);
  }

  // 3) Conflicting `--budget` + `--effective` -> exit 2
  const conflictRes = runHm(['rules', '--budget', '--effective', '--cwd', subDir], sb);
  assert.equal(conflictRes.status, 2, 'Conflicting --budget and --effective must exit 2');

  // 4) `hm doctor --project --ci --json --cwd <subdir>` with valid hm.json (even with harnesses declared and poisoned file HOME!)
  // Must stay repo-only (zero HOME reads, zero host binary execution), exit 0, and emit `host-check-skipped` info
  const fileHome = path.join(sb.root, 'file-home');
  fs.writeFileSync(fileHome, 'not-a-dir', 'utf8');
  const docJsonRes = runHm(
    ['doctor', '--project', '--ci', '--strict', '--json', '--cwd', subDir],
    sb,
    { HOME: fileHome, USERPROFILE: fileHome, HM_CONFIG_DIR: fileHome }
  );
  assert.equal(docJsonRes.status, 0, `hm doctor --project --ci --strict failed:\n${docJsonRes.stdout}\n${docJsonRes.stderr}`);
  const docJson = JSON.parse(docJsonRes.stdout);
  assert.equal(docJson.ok, true);
  assert.equal(docJson.projectManifest.found, true);
  assert.equal(docJson.projectManifest.valid, true);
  assert.equal(docJson.projectManifest.hostChecksSkipped, true);
  assert.equal(docJson.projectManifest.file, 'hm.json');
  assert.ok(docJson.items.some((it) => it.kind === 'host-check-skipped' && it.severity === 'info'));
  assert.equal(docJson.effectiveRules.summary.harnessesChecked, 6);
  assert.equal(docJson.effectiveRules.includeGlobal, false);

  // 5) `hm doctor --project --cwd <subdir>` human view includes Manifest & Effective Instruction Precedence within 60 cols
  const docHumanRes = runHm(['doctor', '--project', '--ci', '--ascii', '--cwd', subDir], sb, { COLUMNS: '60' });
  assert.equal(docHumanRes.status, 0, docHumanRes.stderr);
  assert.match(docHumanRes.stdout, /Manifest:\s+hm\.json \(valid\)/);
  assert.match(docHumanRes.stdout, /Effective Instruction Precedence:/);
  for (const line of docHumanRes.stdout.split(/\r?\n/)) {
    assert.ok(visibleLength(line) <= 60, `hm doctor --project overflowed 60 cols: "${line}"`);
  }

  // 6) `hm doctor --project --ci --json` with malformed hm.json -> exit 1 + project-manifest-invalid
  const badRepo = path.join(sb.root, 'bad-manifest-repo');
  fs.mkdirSync(badRepo, { recursive: true });
  writeEnsure(path.join(badRepo, 'hm.json'), '{"schemaVersion": 99, "harnesses": {"claude": "bad"}}');
  const badRes = runHm(['doctor', '--project', '--ci', '--json', '--cwd', badRepo], sb);
  assert.equal(badRes.status, 1, 'Invalid hm.json must fail CI with exit 1');
  const badJson = JSON.parse(badRes.stdout);
  assert.equal(badJson.projectManifest.found, true);
  assert.equal(badJson.projectManifest.valid, false);
  assert.ok(badJson.items.some((it) => it.kind === 'project-manifest-invalid'));

  // 7) `hm doctor --project --ci --json` with missing required project-scoped MCP & instruction -> exit 1
  const missingRepo = path.join(sb.root, 'missing-req-repo');
  fs.mkdirSync(missingRepo, { recursive: true });
  writeEnsure(
    path.join(missingRepo, 'hm.json'),
    JSON.stringify({
      schemaVersion: 1,
      mcp: [{ name: 'nonexistent-mcp-server-298', scope: 'project' }],
      instructions: ['AGENTS.md'],
    })
  );
  const missRes = runHm(['doctor', '--project', '--ci', '--json', '--cwd', missingRepo], sb);
  assert.equal(missRes.status, 1, 'Missing required MCP & instruction must fail CI with exit 1');
  const missJson = JSON.parse(missRes.stdout);
  assert.ok(missJson.items.some((it) => it.kind === 'project-mcp-missing'));
  assert.ok(missJson.items.some((it) => it.kind === 'project-instruction-missing'));

  assert.ok(typeof formatProjectAuditJson === 'function');
  assert.ok(typeof formatProjectAuditText === 'function');
});

// ── 6. Codex review regressions (P1 #1-#2, P2 #3-#13) ───────────────────────

function evalWithMcps(repoDir, cwd, ecosystemMcpServers, extra = {}) {
  return evaluateProjectManifest({
    manifestResult: discoverProjectManifest(cwd),
    cwd,
    harnesses: [],
    repoMcpServers: [],
    ecosystemMcpServers,
    ...extra,
  });
}

test('#298 review: project-scoped MCP matching never touches remote/UNC/WSL paths and never accepts sibling packages', (t) => {
  const sb = makeSandbox('hm-298-rev-mcp-');
  t.after(() => fs.rmSync(sb.root, { recursive: true, force: true }));
  makeFakeGitRoot(sb.repoDir);
  const pkgA = path.join(sb.repoDir, 'packages', 'a');
  const pkgB = path.join(sb.repoDir, 'packages', 'b');
  fs.mkdirSync(pkgA, { recursive: true });
  fs.mkdirSync(pkgB, { recursive: true });
  writeEnsure(
    path.join(sb.repoDir, 'hm.json'),
    JSON.stringify({ schemaVersion: 1, mcp: [{ name: 'github', scope: 'project' }] })
  );
  const missing = (res) => res.items.some((it) => it.kind === 'project-mcp-missing');
  const srv = (extra) => [{ name: 'github', harnessId: 'claude', scope: 'project', enabled: true, ...extra }];

  // P1 #1: remote / UNC / WSL project paths are rejected before any filesystem call
  const touched = [];
  const record = (p) => {
    if (typeof p === 'string' && /fileserver|wsl/i.test(p)) touched.push(p);
  };
  const origLstat = fs.lstatSync;
  const origRealpath = fs.realpathSync;
  const origStat = fs.statSync;
  t.mock.method(fs, 'lstatSync', (p, ...rest) => (record(p), origLstat.call(fs, p, ...rest)));
  t.mock.method(fs, 'statSync', (p, ...rest) => (record(p), origStat.call(fs, p, ...rest)));
  const realpathSpy = Object.assign((p, ...rest) => (record(p), origRealpath.call(fs, p, ...rest)), {
    native: (p, ...rest) => (record(p), origRealpath.native.call(fs, p, ...rest)),
  });
  t.mock.method(fs, 'realpathSync', realpathSpy);
  for (const remote of [
    '\\\\fileserver\\share\\repo',
    '//fileserver/share/repo',
    '\\\\wsl$\\Ubuntu\\home\\dev\\repo',
    '\\\\wsl.localhost\\Ubuntu\\home\\dev\\repo',
  ]) {
    assert.equal(missing(evalWithMcps(sb.repoDir, pkgA, srv({ projectPath: remote }))), true, remote);
    assert.equal(
      missing(evalWithMcps(sb.repoDir, pkgA, srv({ configPath: `${remote}/.mcp.json` }))),
      true,
      `${remote} (configPath)`
    );
  }
  assert.deepEqual(touched, [], 'remote/UNC/WSL MCP paths must never reach the filesystem');
  t.mock.restoreAll();

  // P2 #3: sibling package does not satisfy; cwd, ancestor chain and project root do
  assert.equal(missing(evalWithMcps(sb.repoDir, pkgA, srv({ projectPath: pkgB }))), true, 'sibling projectPath');
  assert.equal(
    missing(evalWithMcps(sb.repoDir, pkgA, srv({ configPath: path.join(pkgB, '.mcp.json') }))),
    true,
    'sibling configPath'
  );
  assert.equal(
    missing(evalWithMcps(sb.repoDir, sb.repoDir, srv({ configPath: path.join(pkgB, '.cursor', 'mcp.json') }))),
    true,
    'descendant package config must not satisfy the repo root'
  );
  assert.equal(missing(evalWithMcps(sb.repoDir, pkgA, srv({ projectPath: pkgA }))), false, 'cwd');
  assert.equal(missing(evalWithMcps(sb.repoDir, pkgA, srv({ projectPath: path.dirname(pkgA) }))), false, 'ancestor');
  assert.equal(missing(evalWithMcps(sb.repoDir, pkgA, srv({ projectPath: sb.repoDir }))), false, 'project root');
  assert.equal(
    missing(evalWithMcps(sb.repoDir, pkgA, srv({ configPath: path.join(sb.repoDir, '.cursor', 'mcp.json') }))),
    false,
    'project-root dot-dir config'
  );
});

test('#298 review: Doctor findings hash user-supplied IDs in keys and redact manifest-derived display fields', (t) => {
  const sb = makeSandbox('hm-298-rev-redact-');
  t.after(() => fs.rmSync(sb.root, { recursive: true, force: true }));
  makeFakeGitRoot(sb.repoDir);
  const fakeToken = `ghp_${'A1b2C3d4E5'.repeat(4)}`; // built at runtime; not a real credential
  writeEnsure(
    path.join(sb.repoDir, 'hm.json'),
    JSON.stringify({
      schemaVersion: 1,
      harnesses: [{ id: 'my-private-cli', minVersion: '9.0.0' }, { id: 'absent-cli' }],
      instructions: [`docs/${fakeToken}.md`],
    })
  );
  const harnesses = [{ id: 'my-private-cli', installed: true, installedVersion: '1.0.0', commands: ['my-private-cli'] }];
  const direct = evaluateProjectManifest({
    manifestResult: discoverProjectManifest(sb.repoDir),
    cwd: sb.repoDir,
    harnesses,
  });
  const full = runDoctorDiagnostics({
    cwd: sb.repoDir,
    homeDir: sb.homeDir,
    harnesses,
    ecosystem: { mcpServers: [], lsps: [], hooks: [], skills: [], rules: [], configs: [] },
  });
  const manifestKinds = new Set(['project-harness-missing', 'project-harness-version', 'project-instruction-missing']);
  for (const [label, items] of [['evaluate', direct.items], ['doctor', full.items.filter((it) => manifestKinds.has(it.kind))]]) {
    assert.deepEqual(new Set(items.map((it) => it.kind)), manifestKinds, label);
    for (const it of items) {
      assert.match(it.key, /^[a-z-]+:[0-9a-f]{12}$/, `${label}: key must hold only a hash (${it.key})`);
      assert.equal(/my-private-cli|absent-cli/.test(it.key), false, `${label}: raw harness id in key`);
      for (const field of ['title', 'subtitle', 'detail', 'remediation']) {
        assert.equal(String(it[field]).includes(fakeToken), false, `${label}: ${it.kind}.${field} leaks a secret`);
      }
    }
  }
});

test('#298 review: host scans use full MCP match criteria, propagate cancellation, and report failed scans as incomplete', async (t) => {
  const sb = makeSandbox('hm-298-rev-host-');
  t.after(() => fs.rmSync(sb.root, { recursive: true, force: true }));
  makeFakeGitRoot(sb.repoDir);
  // Repo `.mcp.json` has `github`, but the manifest needs `github` for the `codex` harness (user config has it).
  writeEnsure(path.join(sb.repoDir, '.mcp.json'), JSON.stringify({ mcpServers: { github: { command: 'node' } } }));
  writeEnsure(path.join(sb.homeDir, '.codex', 'config.toml'), '[mcp_servers.github]\ncommand = "node"\n');
  writeEnsure(
    path.join(sb.repoDir, 'hm.json'),
    JSON.stringify({ schemaVersion: 1, mcp: [{ name: 'github', scope: 'any', harness: 'codex' }] })
  );

  // P2 #4: same-name repo MCP for another harness must not suppress the user MCP scan
  const audit = await runProjectDoctorAudit({ cwd: sb.repoDir, ci: true, includeHost: true, homeDir: sb.homeDir });
  assert.equal(
    audit.items.some((it) => it.kind === 'project-mcp-missing'),
    false,
    JSON.stringify(audit.items.filter((it) => it.kind.startsWith('project-')), null, 2)
  );
  assert.equal(audit.projectManifest.checks.mcpsChecked, 1);

  // P2 #6: an aborted signal rejects instead of producing an empty inventory
  writeEnsure(
    path.join(sb.repoDir, 'hm.json'),
    JSON.stringify({
      schemaVersion: 1,
      harnesses: ['claude', 'codex'],
      mcp: [{ name: 'context7', scope: 'user' }],
    })
  );
  const ctl = new AbortController();
  ctl.abort();
  await assert.rejects(
    runProjectDoctorAudit({ cwd: sb.repoDir, ci: true, includeHost: true, homeDir: sb.homeDir, signal: ctl.signal }),
    (err) => err?.name === 'AbortError'
  );

  // P2 #6: a failed scan yields ONE incomplete-check warning per area, never "missing" errors
  const failedEval = evaluateProjectManifest({
    manifestResult: discoverProjectManifest(sb.repoDir),
    cwd: sb.repoDir,
    harnesses: [],
    repoMcpServers: [],
    ecosystemMcpServers: [],
    harnessScanFailed: true,
    userMcpScanFailed: true,
  });
  assert.equal(failedEval.items.some((it) => it.kind.endsWith('-missing')), false);
  const incomplete = failedEval.items.filter((it) => it.key.startsWith('host-check-incomplete:'));
  assert.deepEqual(incomplete.map((it) => it.severity), ['warn', 'warn']);
  assert.equal(failedEval.hostChecksSkipped, true);
  assert.equal(failedEval.checks.harnessesSkipped, 2);
  assert.equal(failedEval.checks.harnessesMissing, 0);
  assert.equal(failedEval.checks.mcpsSkipped, 1);
  assert.equal(failedEval.checks.mcpsMissing, 0);
});

test('#298 review: Codex effective rules honor budget order, max_bytes = 0, rejected overrides, non-git cwd bound, and TOML parsing', (t) => {
  const sb = makeSandbox('hm-298-rev-codex-');
  t.after(() => fs.rmSync(sb.root, { recursive: true, force: true }));
  makeFakeGitRoot(sb.repoDir);
  const midDir = path.join(sb.repoDir, 'packages');
  const cwdDir = path.join(midDir, 'app');
  fs.mkdirSync(cwdDir, { recursive: true });
  const codexHome = path.join(sb.homeDir, '.codex');
  const body = `${'x'.repeat(29)}\n`; // 30 bytes each
  writeEnsure(path.join(sb.repoDir, 'AGENTS.md'), body);
  writeEnsure(path.join(midDir, 'AGENTS.md'), body);
  writeEnsure(path.join(cwdDir, 'AGENTS.md'), body);
  writeEnsure(path.join(codexHome, 'AGENTS.md'), '# Global Codex\n');
  const codexOf = (opts = {}) =>
    resolveEffectiveRules({ cwd: cwdDir, homeDir: sb.homeDir, includeGlobal: true, ...opts }).harnesses.find(
      (h) => h.harnessId === 'codex'
    );
  const at = (codex, scope) => codex.files.find((f) => f.fileName === 'AGENTS.md' && f.scope === scope);

  // P2 #7: budget is spent root -> cwd BEFORE precedence; partial and 0-byte files are distinguished
  writeEnsure(path.join(codexHome, 'config.toml'), 'project_doc_max_bytes = 40\n');
  let codex = codexOf();
  assert.deepEqual(
    [at(codex, 'repo-root').budget, at(codex, 'ancestor').budget, at(codex, 'cwd').budget],
    ['full', 'partial', 'excluded']
  );
  assert.deepEqual(
    [at(codex, 'repo-root').loadedBytes, at(codex, 'ancestor').loadedBytes, at(codex, 'cwd').loadedBytes],
    [30, 10, 0]
  );
  assert.equal(at(codex, 'cwd').status, 'shadowed', 'a file that contributes 0 bytes is never winning/additive');
  assert.match(at(codex, 'cwd').reason, /contributes 0 bytes/);
  assert.equal(at(codex, 'ancestor').status, 'winning');
  assert.match(at(codex, 'ancestor').reason, /partially loaded: first 10 of 30 bytes/);
  assert.equal(at(codex, 'repo-root').status, 'additive');

  // P2 #8: project_doc_max_bytes = 0 disables project documents (no 32 KiB fallback)
  writeEnsure(path.join(codexHome, 'config.toml'), 'project_doc_max_bytes = 0\n');
  codex = codexOf();
  assert.equal(codex.projectDocMaxBytes, 0);
  for (const scope of ['repo-root', 'ancestor', 'cwd']) {
    assert.equal(at(codex, scope).status, 'shadowed', scope);
    assert.match(at(codex, scope).reason, /project_doc_max_bytes = 0/);
  }
  assert.deepEqual(codex.winning.map((f) => f.scope), ['global']);

  // P2 #13: settings inside a TOML multiline string are string content, not settings
  writeEnsure(
    path.join(codexHome, 'config.toml'),
    [
      'notes = """',
      'project_doc_max_bytes = 5',
      'project_doc_fallback_filenames = ["EVIL.md"]',
      '"""',
      "more = '''",
      'project_doc_max_bytes = 6',
      "'''",
      'project_doc_max_bytes = 77',
      '',
    ].join('\n')
  );
  codex = codexOf();
  assert.equal(codex.projectDocMaxBytes, 77);
  assert.equal(codex.fallbackFilenames, undefined);

  // P2 #12: fallback filename dedup is case-sensitive on Linux, case-insensitive on win32/darwin
  writeEnsure(
    path.join(codexHome, 'config.toml'),
    'project_doc_fallback_filenames = ["Team.md", "team.md", "agents.md", "Team.md"]\n'
  );
  assert.deepEqual(codexOf({ platform: 'linux' }).fallbackFilenames, ['Team.md', 'team.md', 'agents.md']);
  assert.deepEqual(codexOf({ platform: 'darwin' }).fallbackFilenames, ['Team.md']);
  assert.deepEqual(codexOf({ platform: 'win32' }).fallbackFilenames, ['Team.md']);
  fs.rmSync(path.join(codexHome, 'config.toml'));

  // P2 #9: an override symlink that escapes the repo is reported as rejected, is never read,
  // and the adjacent AGENTS.md is NOT promoted to winning
  const outside = path.join(sb.root, 'outside-override.md');
  writeEnsure(outside, '# OUTSIDE-OVERRIDE-CONTENT\n');
  let linked = false;
  try {
    fs.symlinkSync(outside, path.join(cwdDir, 'AGENTS.override.md'));
    linked = true;
  } catch {
    linked = false;
  }
  if (linked) {
    codex = codexOf();
    const override = codex.files.find((f) => f.fileName === 'AGENTS.override.md');
    assert.ok(override, 'rejected override must be reported');
    assert.equal(override.rejected, true);
    assert.deepEqual([override.chars, override.lines, override.bytes], [0, 0, 0], 'target must not be read');
    assert.match(override.reason, /not inspected/);
    assert.equal(at(codex, 'cwd').status, 'shadowed', 'adjacent AGENTS.md must not be promoted');
    assert.equal(codex.winning.some((f) => f.fileName === 'AGENTS.md' && f.scope === 'cwd'), false);
    assert.equal(JSON.stringify(codex).includes('OUTSIDE-OVERRIDE-CONTENT'), false);

    // A dangling override is absent for Codex too: AGENTS.md wins as before
    fs.rmSync(outside);
    codex = codexOf();
    assert.equal(codex.files.some((f) => f.fileName === 'AGENTS.override.md'), false);
    assert.equal(at(codex, 'cwd').status, 'winning');
    fs.rmSync(path.join(cwdDir, 'AGENTS.override.md'));
  }

  // P2 #10: outside a Git repo Codex checks ONLY cwd, even with includeGlobal: true
  const nonGitParent = path.join(sb.homeDir, 'scratch');
  const nonGitCwd = path.join(nonGitParent, 'nested');
  fs.mkdirSync(nonGitCwd, { recursive: true });
  writeEnsure(path.join(nonGitParent, 'AGENTS.md'), '# Parent agents\n');
  writeEnsure(path.join(nonGitParent, 'CLAUDE.md'), '# Parent claude\n');
  writeEnsure(path.join(nonGitCwd, 'AGENTS.md'), '# Cwd agents\n');
  const nonGit = resolveEffectiveRules({ cwd: nonGitCwd, homeDir: sb.homeDir, includeGlobal: true });
  const nonGitCodex = nonGit.harnesses.find((h) => h.harnessId === 'codex');
  assert.deepEqual(
    nonGitCodex.files.map((f) => f.scope).sort(),
    ['cwd', 'global'],
    'Codex must not load ancestor AGENTS.md outside a Git repo'
  );
  // Other harnesses keep their own ancestor walk
  const nonGitClaude = nonGit.harnesses.find((h) => h.harnessId === 'claude');
  assert.ok(nonGitClaude.files.some((f) => f.scope === 'ancestor' && f.fileName === 'CLAUDE.md'));
});

test('#298 R2: manifest overlap merges required-wins, drive-relative paths are rejected, and path/harness fields are redacted', (t) => {
  const merged = validateProjectManifest({
    mcp: [{ name: 'docs', optional: true }],
    requiredMcps: ['docs'],
    harnesses: [{ id: 'claude', optional: true, minVersion: '1.0.0' }],
    clis: { claude: '2.1.0' },
  });
  assert.equal(merged.valid, true);
  assert.deepEqual(merged.manifest.mcp, [{ name: 'docs', scope: 'any', harnesses: [], optional: false }]);
  assert.deepEqual(merged.manifest.harnesses, [{ id: 'claude', minVersion: '2.1.0', optional: false }]);
  const reversed = validateProjectManifest({ harnesses: ['codex'], clis: [{ id: 'codex', optional: true }] });
  assert.equal(reversed.manifest.harnesses[0].optional, false);

  const drive = validateProjectManifest({ instructions: ['D:rules.md'] });
  assert.equal(drive.valid, false);
  assert.match(drive.errors.join(' '), /repository-relative/);

  const sb = makeSandbox();
  t.after(() => fs.rmSync(sb.root, { recursive: true, force: true }));
  makeFakeGitRoot(sb.repoDir);
  const secret = 'ghp_' + 'a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8';
  writeEnsure(
    path.join(sb.repoDir, 'hm.json'),
    JSON.stringify({ harnesses: [secret], instructions: [`docs/${secret}.md`], mcp: [{ name: 'x', harness: secret }] })
  );
  const discovery = discoverProjectManifest(sb.repoDir);
  assert.equal(discovery.valid, true);
  const evalRes = evaluateProjectManifest({ manifestResult: discovery, cwd: sb.repoDir, harnesses: [] });
  assert.ok(evalRes.items.length >= 3);
  assert.equal(JSON.stringify(evalRes.items).includes(secret), false);
  const full = runDoctorDiagnostics({ harnesses: [], cwd: sb.repoDir, homeDir: sb.homeDir });
  assert.equal(JSON.stringify(full.items.filter((it) => String(it.kind).startsWith('project-'))).includes(secret), false);
  // 6: no ecosystem inventory => user-scope MCP is skipped, not reported missing.
  assert.equal(full.items.some((it) => it.kind === 'project-mcp-missing'), false);
  assert.ok(full.projectManifest.checks.mcpsSkipped >= 1);
});

test('#298 R2: repo MCP chain collection, known-harness-dir scoping, and TOML multiline headers', (t) => {
  const sb = makeSandbox();
  t.after(() => fs.rmSync(sb.root, { recursive: true, force: true }));
  makeFakeGitRoot(sb.repoDir);
  const mid = path.join(sb.repoDir, 'packages');
  const leaf = path.join(mid, 'a');
  writeEnsure(path.join(mid, '.mcp.json'), JSON.stringify({ mcpServers: { midsrv: { command: 'node' } } }));
  writeEnsure(path.join(sb.repoDir, 'packages', 'b', '.mcp.json'), JSON.stringify({ mcpServers: { sibling: { command: 'node' } } }));
  writeEnsure(
    path.join(leaf, '.codex', 'config.toml'),
    'notes = """\n[mcp_servers.docs]\ncommand = "evil"\n"""\n\n[mcp_servers.real]\ncommand = "node"\n'
  );
  fs.mkdirSync(leaf, { recursive: true });
  const names = collectRepoMcpServersInChain(leaf, { topDir: sb.repoDir, projectRoot: sb.repoDir }).map((s) => s.name).sort();
  assert.deepEqual(names, ['midsrv', 'real']);

  writeEnsure(path.join(sb.repoDir, 'hm.json'), JSON.stringify({ mcp: [{ name: 'eco', scope: 'project' }] }));
  const discovery = discoverProjectManifest(sb.repoDir);
  const evalWith = (configPath) =>
    evaluateProjectManifest({
      manifestResult: discovery,
      cwd: sb.repoDir,
      ecosystemMcpServers: [{ name: 'eco', scope: 'project', configPath }],
    }).checks.mcpsMissing;
  assert.equal(evalWith(path.join(sb.repoDir, '.cursor', 'mcp.json')), 0);
  assert.equal(evalWith(path.join(sb.repoDir, '.sibling', 'mcp.json')), 1);
});

test('#298 R2: runProjectDoctorAudit rejects an already-aborted signal at entry', async (t) => {
  const sb = makeSandbox();
  t.after(() => fs.rmSync(sb.root, { recursive: true, force: true }));
  const ac = new AbortController();
  ac.abort();
  await assert.rejects(() => runProjectDoctorAudit({ cwd: sb.repoDir, signal: ac.signal }), /abort/i);
});

test('#298 R2: effective rules keep symlinks inside their own scope root, follow imports, and parse quoted Codex keys', (t) => {
  const sb = makeSandbox();
  t.after(() => fs.rmSync(sb.root, { recursive: true, force: true }));
  const codexHome = path.join(sb.homeDir, '.codex');

  // 2: non-Git project under includeGlobal: an ancestor chain must not widen containment to unrelated files.
  const outer = path.join(sb.root, 'work');
  const proj = path.join(outer, 'proj');
  writeEnsure(path.join(sb.root, 'unrelated', 'secret.md'), 'unrelated local file\n');
  fs.mkdirSync(proj, { recursive: true });
  let symlinkOk = true;
  try {
    fs.symlinkSync(path.join(sb.root, 'unrelated', 'secret.md'), path.join(proj, 'CLAUDE.md'));
  } catch {
    symlinkOk = false;
  }
  if (symlinkOk) {
    const res = resolveEffectiveRules({ cwd: proj, gitRoot: null, homeDir: sb.homeDir, includeGlobal: true, codexHome });
    assert.equal(res.harnesses.find((h) => h.harnessId === 'claude').files.length, 0);
  }

  // 12: Claude CLAUDE.md importing @./AGENTS.md; an import that escapes the repo is ignored.
  makeFakeGitRoot(sb.repoDir);
  writeEnsure(path.join(sb.repoDir, 'AGENTS.md'), 'shared rules\n');
  writeEnsure(path.join(sb.repoDir, 'CLAUDE.md'), '@./AGENTS.md\n@../unrelated/secret.md\n');
  const repoRes = resolveEffectiveRules({ cwd: sb.repoDir, homeDir: null, includeGlobal: false });
  const claude = repoRes.harnesses.find((h) => h.harnessId === 'claude');
  assert.deepEqual(claude.files.map((f) => [f.fileName, f.status, f.importedFrom || null]), [
    ['CLAUDE.md', 'winning', null],
    ['AGENTS.md', 'additive', 'CLAUDE.md'],
  ]);

  // 11: root and child slots that point at the same file are both kept; the root slot is charged first.
  const child = path.join(sb.repoDir, 'pkg');
  fs.mkdirSync(child, { recursive: true });
  writeEnsure(path.join(sb.repoDir, 'AGENTS.md'), 'x'.repeat(100));
  // 13 + 14: quoted keys and redacted fallback filenames.
  const secret = 'ghp_' + 'a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8';
  writeEnsure(
    path.join(codexHome, 'config.toml'),
    `"project_doc_max_bytes" = 150\n'project_doc_fallback_filenames' = ["TEAM.md", "${secret}.md"]\n`
  );
  if (symlinkOk) fs.symlinkSync(path.join(sb.repoDir, 'AGENTS.md'), path.join(child, 'AGENTS.md'));
  const codexRes = resolveEffectiveRules({ cwd: child, homeDir: sb.homeDir, includeGlobal: true, codexHome });
  const codex = codexRes.harnesses.find((h) => h.harnessId === 'codex');
  assert.equal(codex.projectDocMaxBytes, 150);
  assert.equal(codex.fallbackFilenames[0], 'TEAM.md');
  assert.equal(JSON.stringify(codex.fallbackFilenames).includes(secret), false);
  if (symlinkOk) {
    const slots = codex.files.filter((f) => f.fileName === 'AGENTS.md').map((f) => [f.scope, f.loadedBytes, f.budget]);
    assert.deepEqual(slots, [
      ['cwd', 50, 'partial'],
      ['repo-root', 100, 'full'],
    ]);
  }

  // 8: a remote/UNC home disables global discovery before any filesystem probe.
  const remote = resolveEffectiveRules({ cwd: sb.repoDir, homeDir: '\\\\server\\share\\home', includeGlobal: true });
  assert.equal(remote.includeGlobal, false);
});

// ── R4 review regressions ───────────────────────────────────────────────────

const R4_SECRET = 'ghp_' + 'a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8';
const R4_IS_WIN = process.platform === 'win32';

/** Point HOME/USERPROFILE (and optional extra vars) at the sandbox for one in-process test. */
function withEnv(t, vars) {
  const saved = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]));
  for (const [k, v] of Object.entries(vars)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  t.after(() => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });
}

test('#298 R4: full Doctor redacts a credential-shaped manifest directory in projectManifest path/relPath', (t) => {
  const sb = makeSandbox('hm-298-r4-p1-');
  t.after(() => fs.rmSync(sb.root, { recursive: true, force: true }));
  makeFakeGitRoot(sb.repoDir);
  const secretDir = path.join(sb.repoDir, R4_SECRET);
  writeEnsure(path.join(secretDir, 'hm.json'), JSON.stringify({ schemaVersion: 1, instructions: ['MISSING.md'] }));

  const full = runDoctorDiagnostics({ harnesses: [], cwd: secretDir, homeDir: sb.homeDir });
  assert.equal(full.projectManifest.found, true);
  assert.equal(JSON.stringify(full.projectManifest).includes(R4_SECRET), false, JSON.stringify(full.projectManifest));
  assert.match(full.projectManifest.path, /\[REDACTED\]/);
  assert.match(full.projectManifest.relPath, /\[REDACTED\]/);
  assert.match(full.projectManifest.relPath, /hm\.json$/);
});

test('#298 R5: hm doctor --project text and JSON reports redact a credential-shaped manifest directory', async (t) => {
  const sb = makeSandbox('hm-298-r5-p1-');
  t.after(() => fs.rmSync(sb.root, { recursive: true, force: true }));
  makeFakeGitRoot(sb.repoDir);
  const secretDir = path.join(sb.repoDir, R4_SECRET);
  writeEnsure(path.join(secretDir, 'hm.json'), JSON.stringify({ schemaVersion: 1, instructions: ['MISSING.md'] }));

  // cwd is the Git root (secret only on the `Manifest:` line), then the secret directory (also on `Target:`).
  for (const cwd of [sb.repoDir, secretDir]) {
    const audit = await runProjectDoctorAudit({ cwd, ci: true });
    if (cwd === secretDir) assert.equal(audit.projectManifest.found, true);
    const text = formatProjectAuditText(audit);
    assert.equal(text.includes(R4_SECRET), false, text);
    assert.equal(formatProjectAuditJson(audit).includes(R4_SECRET), false);
  }
  const text = formatProjectAuditText(await runProjectDoctorAudit({ cwd: secretDir, ci: true }), { cols: 400 });
  assert.match(text, /Manifest:.*hm\.json/);
  assert.match(text, /Target:.*\[REDACTED\]/);
});

test('#298 R4: .claude/settings*.json disabledMcpjsonServers stops a .mcp.json server from satisfying hm.json', async (t) => {
  const sb = makeSandbox('hm-298-r4-disabled-');
  t.after(() => fs.rmSync(sb.root, { recursive: true, force: true }));
  makeFakeGitRoot(sb.repoDir);
  const pkg = path.join(sb.repoDir, 'pkg');
  fs.mkdirSync(pkg, { recursive: true });
  writeEnsure(
    path.join(sb.repoDir, '.mcp.json'),
    JSON.stringify({ mcpServers: { github: { command: 'node' }, docs: { command: 'node' }, keep: { command: 'node' } } })
  );
  writeEnsure(path.join(sb.repoDir, '.claude', 'settings.json'), JSON.stringify({ disabledMcpjsonServers: ['GitHub'] }));
  writeEnsure(path.join(sb.repoDir, '.claude', 'settings.local.json'), JSON.stringify({ disabledMcpjsonServers: ['docs'] }));
  writeEnsure(
    path.join(sb.repoDir, 'hm.json'),
    JSON.stringify({ schemaVersion: 1, mcp: ['github', 'docs', 'keep'].map((name) => ({ name, scope: 'project' })) })
  );

  const enabledByName = Object.fromEntries(collectRepoMcpServers(sb.repoDir).map((s) => [s.name, s.enabled]));
  assert.deepEqual(enabledByName, { github: false, docs: false, keep: true });

  // Both collection paths: `.mcp.json` in cwd, and `.mcp.json` in an ancestor of cwd.
  for (const cwd of [sb.repoDir, pkg]) {
    const audit = await runProjectDoctorAudit({ cwd, ci: true });
    const missing = audit.items.filter((it) => it.kind === 'project-mcp-missing').map((it) => it.title);
    assert.equal(missing.length, 2, `${cwd}: ${JSON.stringify(missing)}`);
    assert.ok(missing.some((title) => title.includes('"github"')) && missing.some((title) => title.includes('"docs"')));
  }
});

test('#298 R4: includeHost scans host inventory for unmet project-scoped requirements, then filters by project path', async (t) => {
  const sb = makeSandbox('hm-298-r4-host-');
  t.after(() => fs.rmSync(sb.root, { recursive: true, force: true }));
  makeFakeGitRoot(sb.repoDir);
  const otherProject = path.join(sb.root, 'other-project');
  fs.mkdirSync(otherProject, { recursive: true });
  writeEnsure(
    path.join(sb.homeDir, '.claude.json'),
    JSON.stringify({
      projects: {
        [sb.repoDir]: { mcpServers: { mine: { command: 'node' } } },
        [otherProject]: { mcpServers: { theirs: { command: 'node' } } },
      },
    })
  );
  writeEnsure(
    path.join(sb.repoDir, 'hm.json'),
    JSON.stringify({ schemaVersion: 1, mcp: [{ name: 'mine', scope: 'project' }, { name: 'theirs', scope: 'project' }] })
  );

  const audit = await runProjectDoctorAudit({ cwd: sb.repoDir, ci: true, includeHost: true, homeDir: sb.homeDir });
  const missing = audit.items.filter((it) => it.kind === 'project-mcp-missing').map((it) => it.title);
  assert.equal(missing.length, 1, JSON.stringify(missing));
  assert.match(missing[0], /"theirs"/);

  // Repo-only mode still performs no host scan: both stay missing.
  const repoOnly = await runProjectDoctorAudit({ cwd: sb.repoDir, ci: true, homeDir: sb.homeDir });
  assert.equal(repoOnly.items.filter((it) => it.kind === 'project-mcp-missing').length, 2);
});

test('#298 R4: GitHub annotations resolve hm.json findings from the real path, never from the redacted display path', async (t) => {
  const sb = makeSandbox('hm-298-r4-gh-');
  t.after(() => fs.rmSync(sb.root, { recursive: true, force: true }));
  // The repository lives under HOME, so the display path of every hm.json finding becomes `~/...`.
  withEnv(t, { HOME: sb.homeDir, USERPROFILE: sb.homeDir });
  const proj = path.join(sb.homeDir, 'proj');
  makeFakeGitRoot(proj);
  writeEnsure(path.join(proj, 'hm.json'), JSON.stringify({ schemaVersion: 1, mcp: [{ name: 'absent', scope: 'project' }] }));

  const audit = await runProjectDoctorAudit({ cwd: proj, ci: true });
  const item = audit.items.find((it) => it.kind === 'project-mcp-missing');
  assert.ok(item);
  assert.equal(JSON.stringify(item).includes(proj), false, 'the real path must not be serialized');
  const line = formatProjectAuditGithub([item], { cwd: proj });
  assert.match(line, /^::error file=hm\.json,line=1,/, line);

  // A credential-shaped directory gets no `file=` at all, and the name never reaches the annotation.
  const secretDir = path.join(proj, R4_SECRET);
  writeEnsure(path.join(secretDir, 'hm.json'), JSON.stringify({ schemaVersion: 1, mcp: [{ name: 'absent', scope: 'project' }] }));
  const secretAudit = await runProjectDoctorAudit({ cwd: secretDir, ci: true });
  const secretItems = secretAudit.items.filter((it) => it.kind === 'project-mcp-missing');
  assert.equal(secretItems.length, 1);
  const secretLine = formatProjectAuditGithub(secretItems, { cwd: secretDir });
  assert.equal(secretLine.includes(R4_SECRET), false, secretLine);
  assert.equal(/file=/.test(secretLine), false, secretLine);
});

test('#298 R4: project path matching keeps exact leading/trailing filename whitespace on POSIX', { skip: R4_IS_WIN }, (t) => {
  const sb = makeSandbox('hm-298-r4-ws-');
  t.after(() => fs.rmSync(sb.root, { recursive: true, force: true }));
  makeFakeGitRoot(sb.repoDir);
  writeEnsure(path.join(sb.repoDir, 'hm.json'), JSON.stringify({ schemaVersion: 1, mcp: [{ name: 'github', scope: 'project' }] }));
  const spaced = `${sb.repoDir} `;
  makeFakeGitRoot(spaced);
  writeEnsure(path.join(spaced, 'hm.json'), JSON.stringify({ schemaVersion: 1, mcp: [{ name: 'github', scope: 'project' }] }));

  const missingFor = (cwd, srv) =>
    evaluateProjectManifest({
      manifestResult: discoverProjectManifest(cwd),
      cwd,
      harnesses: [],
      ecosystemMcpServers: [{ name: 'github', harnessId: 'claude', scope: 'project', enabled: true, ...srv }],
    }).items.some((it) => it.kind === 'project-mcp-missing');

  // `<repo> ` is another directory: its server must not satisfy `<repo>`, and the reverse.
  assert.equal(missingFor(sb.repoDir, { projectPath: spaced }), true);
  assert.equal(missingFor(sb.repoDir, { configPath: path.join(spaced, '.mcp.json') }), true);
  assert.equal(missingFor(spaced, { projectPath: sb.repoDir }), true);
  // The exact path still matches, with and without the whitespace.
  assert.equal(missingFor(sb.repoDir, { projectPath: sb.repoDir }), false);
  assert.equal(missingFor(spaced, { projectPath: spaced }), false);
  assert.equal(missingFor(spaced, { configPath: path.join(spaced, '.mcp.json') }), false);
});

test('#298 R4: an unconditional rule or import promotes a conditionally discovered file and its imports', (t) => {
  const sb = makeSandbox('hm-298-r4-promote-');
  t.after(() => fs.rmSync(sb.root, { recursive: true, force: true }));
  makeFakeGitRoot(sb.repoDir);
  const rules = path.join(sb.repoDir, '.claude', 'rules');
  const scoped = (body) => `---\npaths:\n  - "src/**"\n---\n${body}`;
  // `a-scoped.md` is path-scoped, so everything it imports starts as conditional.
  writeEnsure(path.join(rules, 'a-scoped.md'), scoped('@../../docs/shared.md\n@./m-plain.md\n'));
  writeEnsure(path.join(sb.repoDir, 'docs', 'shared.md'), 'shared\n@./deep.md\n');
  writeEnsure(path.join(sb.repoDir, 'docs', 'deep.md'), 'deep\n');
  // `m-plain.md` is itself an unconditional rule file; `z-plain.md` imports `shared.md` unconditionally.
  writeEnsure(path.join(rules, 'm-plain.md'), 'plain rule\n');
  writeEnsure(path.join(rules, 'z-plain.md'), 'always\n@../../docs/shared.md\n');

  const res = resolveEffectiveRules({ cwd: sb.repoDir, homeDir: null, includeGlobal: false });
  const claude = res.harnesses.find((h) => h.harnessId === 'claude');
  const statusOf = (suffix) => claude.files.filter((f) => f.displayPath.endsWith(suffix)).map((f) => f.status);
  assert.deepEqual(statusOf('a-scoped.md'), ['conditional']);
  for (const suffix of ['shared.md', 'deep.md', 'm-plain.md', 'z-plain.md']) {
    const statuses = statusOf(suffix);
    assert.equal(statuses.length, 1, `${suffix}: ${JSON.stringify(claude.files.map((f) => [f.displayPath, f.status]))}`);
    assert.notEqual(statuses[0], 'conditional', suffix);
    assert.notEqual(statuses[0], 'shadowed', suffix);
  }
  assert.equal(res.summary.conditionalFiles >= 1, true);
});

test('#298 R4: an empty child AGENTS.md does not shadow or outrank a non-empty root AGENTS.md for Codex', (t) => {
  const sb = makeSandbox('hm-298-r4-empty-');
  t.after(() => fs.rmSync(sb.root, { recursive: true, force: true }));
  makeFakeGitRoot(sb.repoDir);
  const child = path.join(sb.repoDir, 'pkg');
  writeEnsure(path.join(sb.repoDir, 'AGENTS.md'), 'root rules\n');
  writeEnsure(path.join(child, 'AGENTS.md'), '');

  const res = resolveEffectiveRules({ cwd: child, homeDir: null, includeGlobal: false });
  const codex = res.harnesses.find((h) => h.harnessId === 'codex');
  assert.deepEqual(
    codex.files.map((f) => [f.scope, f.status, f.loadedBytes]),
    [
      ['cwd', 'shadowed', 0],
      ['repo-root', 'winning', 11],
    ]
  );
  assert.match(codex.files[0].reason, /empty/);
  assert.equal(codex.winning.length, 1);
  assert.equal(codex.additive.length, 0);
});

test('#298 R4: includeGlobalEffective without homeDir honors CODEX_HOME and XDG_CONFIG_HOME', async (t) => {
  const sb = makeSandbox('hm-298-r4-env-');
  t.after(() => fs.rmSync(sb.root, { recursive: true, force: true }));
  makeFakeGitRoot(sb.repoDir);
  const codexHome = path.join(sb.root, 'custom-codex');
  const xdg = path.join(sb.root, 'custom-xdg');
  withEnv(t, { HOME: sb.homeDir, USERPROFILE: sb.homeDir, CODEX_HOME: codexHome, XDG_CONFIG_HOME: xdg });
  writeEnsure(path.join(codexHome, 'AGENTS.md'), 'codex home rules\n');
  writeEnsure(path.join(xdg, 'opencode', 'AGENTS.md'), 'xdg rules\n');

  const audit = await runProjectDoctorAudit({ cwd: sb.repoDir, ci: true, includeGlobalEffective: true });
  const globalFiles = (id) =>
    audit.effectiveRules.harnesses.find((h) => h.harnessId === id).files.filter((f) => f.scope === 'global');
  assert.equal(globalFiles('codex').length, 1, JSON.stringify(audit.effectiveRules.harnesses.find((h) => h.harnessId === 'codex')));
  assert.match(globalFiles('codex')[0].displayPath, /custom-codex/);
  assert.equal(globalFiles('opencode').length, 1);
  assert.match(globalFiles('opencode')[0].displayPath, /custom-xdg/);

  // A caller-supplied home still pins every global path under that home.
  const pinned = await runProjectDoctorAudit({ cwd: sb.repoDir, ci: true, includeGlobalEffective: true, homeDir: sb.homeDir });
  assert.equal(pinned.effectiveRules.harnesses.find((h) => h.harnessId === 'codex').files.length, 0);
});

test('#298 R4: SemVer comparison keeps precision for numeric identifiers above 2^53', (t) => {
  const sb = makeSandbox('hm-298-r4-semver-');
  t.after(() => fs.rmSync(sb.root, { recursive: true, force: true }));
  makeFakeGitRoot(sb.repoDir);
  const outdated = (minVersion, installedVersion) => {
    writeEnsure(path.join(sb.repoDir, 'hm.json'), JSON.stringify({ schemaVersion: 1, harnesses: { claude: { minVersion } } }));
    return evaluateProjectManifest({
      manifestResult: discoverProjectManifest(sb.repoDir),
      cwd: sb.repoDir,
      harnesses: [{ id: 'claude', installed: true, installedVersion, commands: ['claude'] }],
    }).items.some((it) => it.kind === 'project-harness-version');
  };
  // 9007199254740993 and 9007199254740992 are the same `Number`.
  assert.equal(outdated('1.0.9007199254740993', '1.0.9007199254740992'), true);
  assert.equal(outdated('1.0.9007199254740992', '1.0.9007199254740993'), false);
  assert.equal(outdated('9007199254740993.0.0', '9007199254740992.9.9'), true);
  assert.equal(outdated('1.0.0-rc.9007199254740993', '1.0.0-rc.9007199254740992'), true);
  assert.equal(outdated('1.0.0-rc.9007199254740993', '1.0.0-rc.9007199254740993'), false);
  // Ordinary ordering is unchanged: numeric, not lexical.
  assert.equal(outdated('1.10.0', '1.9.0'), true);
  assert.equal(outdated('1.9.0', '1.10.0'), false);
  assert.equal(outdated('1.0.0-rc.10', '1.0.0-rc.9'), true);
});

test('#298 R5: a nearer repo MCP definition that disables a server overrides an enabled ancestor definition', async (t) => {
  const sb = makeSandbox('hm-298-r5-layers-');
  t.after(() => fs.rmSync(sb.root, { recursive: true, force: true }));
  makeFakeGitRoot(sb.repoDir);
  const pkg = path.join(sb.repoDir, 'pkg');
  writeEnsure(path.join(sb.repoDir, '.codex', 'config.toml'), '[mcp_servers.github]\ncommand = "node"\n\n[mcp_servers.docs]\ncommand = "node"\n');
  writeEnsure(path.join(pkg, '.codex', 'config.toml'), '[mcp_servers.github]\ncommand = "node"\nenabled = false\n');
  writeEnsure(
    path.join(sb.repoDir, 'hm.json'),
    JSON.stringify({ schemaVersion: 1, mcp: ['github', 'docs'].map((name) => ({ name, scope: 'project', harness: 'codex' })) })
  );

  const missingIn = async (cwd) =>
    (await runProjectDoctorAudit({ cwd, ci: true })).items.filter((it) => it.kind === 'project-mcp-missing').map((it) => it.title);
  // In `pkg`, the child config disables `github`; the root `docs` entry still applies.
  const childMissing = await missingIn(pkg);
  assert.equal(childMissing.length, 1, JSON.stringify(childMissing));
  assert.match(childMissing[0], /"github"/);
  // At the root, the child config does not apply.
  assert.deepEqual(await missingIn(sb.repoDir), []);

  // Full Doctor shares the collector and the same nearest-first order.
  const full = runDoctorDiagnostics({ harnesses: [], cwd: pkg, homeDir: sb.homeDir });
  const fullMissing = full.items.filter((it) => it.kind === 'project-mcp-missing').map((it) => it.title);
  assert.equal(fullMissing.length, 1, JSON.stringify(fullMissing));
  assert.match(fullMissing[0], /"github"/);
});
