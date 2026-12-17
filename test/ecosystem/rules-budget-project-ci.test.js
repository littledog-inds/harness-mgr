import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  DEFAULT_STARTUP_TOKEN_WARN,
  auditRulesBudget,
  parseMdcFrontmatter,
  scanRulesFiles,
} from '../../src/ecosystem/rules.js';
import {
  checkGitignoreLeaksAsync,
  checkGitignoreLeaksSync,
  escapeGithubAnnotationMessage,
  escapeGithubAnnotationProperty,
  formatProjectAuditGithub,
  isIgnoredByGitignoreRules,
  parseGitignoreRules,
  runProjectDoctorAudit,
} from '../../src/project-audit.js';
import { runDoctorDiagnostics } from '../../src/doctor.js';
import {
  buildEcosystemInspectorPanel,
  buildEcosystemMasterPanel,
  getEcosystemItems,
} from '../../src/tui/ecosystem.js';
import { stripAnsi, visibleLength } from '../../src/ansi.js';
import { rmTemp } from '../helpers/rm-temp.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const BIN_PATH = path.join(REPO_ROOT, 'bin', 'hm.js');

function makeTempSandbox(prefix = 'hm-288-293-') {
  const rawRoot = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const root = fs.realpathSync.native(rawRoot);
  const homeDir = path.join(root, 'home');
  const configDir = path.join(root, 'hm-config');
  const cwd = path.join(root, 'repo');
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(configDir, { recursive: true });
  fs.mkdirSync(cwd, { recursive: true });
  return { root, homeDir, configDir, cwd };
}

function writeEnsure(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, 'utf8');
}

function buildIsolatedEnv(sb, extra = {}) {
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
    NO_COLOR: '1',
    TERM: 'xterm-256color',
    ...extra,
  };
  delete env.FORCE_COLOR;
  return env;
}

function runHm(args, sb, extraEnv = {}, cwdOverride = null) {
  return spawnSync(process.execPath, [BIN_PATH, ...args], {
    cwd: cwdOverride || sb.cwd,
    env: buildIsolatedEnv(sb, extraEnv),
    encoding: 'utf8',
    shell: false,
    windowsHide: true,
    timeout: 30_000,
  });
}

function runGit(args, cwd) {
  const env = { ...process.env };
  for (const k of [
    'GIT_DIR',
    'GIT_WORK_TREE',
    'GIT_INDEX_FILE',
    'GIT_COMMON_DIR',
    'GIT_OBJECT_DIRECTORY',
    'GIT_ALTERNATE_OBJECT_DIRECTORIES',
    'GIT_CONFIG_PARAMETERS',
    'GIT_CONFIG_COUNT',
    'GIT_PREFIX',
  ]) {
    delete env[k];
  }
  env.GIT_TERMINAL_PROMPT = '0';
  env.GCM_INTERACTIVE = 'never';
  env.GIT_CONFIG_NOSYSTEM = '1';
  env.GIT_CONFIG_GLOBAL = process.platform === 'win32' ? 'NUL' : '/dev/null';
  return spawnSync('git', args, {
    cwd,
    env,
    encoding: 'utf8',
    shell: false,
    windowsHide: true,
    timeout: 10_000,
  });
}

function initGitRepo(cwd) {
  const initRes = runGit(['init', '-q'], cwd);
  if (initRes.error || initRes.status !== 0) return false;
  runGit(['config', 'user.email', 'test@example.com'], cwd);
  runGit(['config', 'user.name', 'Test User'], cwd);
  return true;
}

// ═════════════════════════════════════════════════════════════════════════════
// 1. Expanded Dotfile Detection & .mdc Frontmatter Parsing (#288)
// ═════════════════════════════════════════════════════════════════════════════

test('#288: parseMdcFrontmatter parses description, globs (scalar/CSV/array/list), and alwaysApply cleanly', () => {
  const mdc1 = [
    '---',
    'description: "TypeScript API conventions"',
    'globs: ["src/**/*.ts", "src/**/*.tsx"]',
    'alwaysApply: true',
    '---',
    '# TS Rules',
    'Always use strict types.',
  ].join('\n');
  const p1 = parseMdcFrontmatter(mdc1);
  assert.equal(p1.hasFrontmatter, true);
  assert.equal(p1.unclosed, false);
  assert.equal(p1.description, 'TypeScript API conventions');
  assert.deepEqual(p1.globs, ['src/**/*.ts', 'src/**/*.tsx']);
  assert.equal(p1.alwaysApply, true);
  assert.match(p1.body, /Always use strict types/);

  const mdc2 = [
    '---',
    'description: |',
    '  Multi-line rule',
    '  for tests.',
    'globs:',
    '  - "test/**/*.js"',
    '  - "*.spec.ts"',
    'alwaysApply: false',
    '---',
    '# Body',
  ].join('\n');
  const p2 = parseMdcFrontmatter(mdc2);
  assert.equal(p2.hasFrontmatter, true);
  assert.equal(p2.alwaysApply, false);
  assert.match(p2.description || '', /Multi-line rule/);
  assert.deepEqual(p2.globs, ['test/**/*.js', '*.spec.ts']);

  const mdcCsv = '---\ndescription: CSV globs\nglobs: "*.py, tests/*.py"\n---\nBody\n';
  const pCsv = parseMdcFrontmatter(mdcCsv);
  assert.deepEqual(pCsv.globs, ['*.py', 'tests/*.py']);
  assert.equal(pCsv.alwaysApply, false);

  const unclosed = '---\ndescription: broken\n# missing end\n';
  const pUnclosed = parseMdcFrontmatter(unclosed);
  assert.equal(pUnclosed.hasFrontmatter, true);
  assert.equal(pUnclosed.unclosed, true);
});

test('#288: scanRulesFiles, hm rules, hm rules --json, and TUI Ecosystem detect all expanded dotfile formats', (t) => {
  const sb = makeTempSandbox('hm-288-formats-');
  t.after(() => rmTemp(sb.root));

  writeEnsure(path.join(sb.cwd, 'AGENTS.md'), '# Agents\n');
  writeEnsure(
    path.join(sb.cwd, '.cursor', 'rules', 'always.mdc'),
    '---\ndescription: Always-on style guide\nglobs: "*.js"\nalwaysApply: true\n---\nUse ESM.\n'
  );
  writeEnsure(
    path.join(sb.cwd, '.cursor', 'rules', 'scoped.mdc'),
    '---\ndescription: Scoped SQL rule\nglobs: ["**/*.sql"]\nalwaysApply: false\n---\nParameterize queries.\n'
  );
  writeEnsure(path.join(sb.cwd, '.cursorrules'), '# Legacy cursor rules\n');
  writeEnsure(path.join(sb.cwd, '.github', 'copilot-instructions.md'), '# Copilot rules\n');
  writeEnsure(path.join(sb.cwd, '.windsurfrules'), '# Windsurf rules\n');
  writeEnsure(path.join(sb.cwd, '.clinerules'), '# Cline single file rules\n');
  writeEnsure(path.join(sb.cwd, 'CLAUDE.local.md'), '# Local Claude notes\n');
  writeEnsure(path.join(sb.cwd, 'AGENTS.local.md'), '# Local Agents notes\n');
  writeEnsure(path.join(sb.cwd, '.claude', 'settings.local.json'), '{"permissions":{"allow":["Read"]}}\n');

  const rules = scanRulesFiles({ homeDir: sb.homeDir, cwd: sb.cwd });
  const byName = new Map(rules.map((r) => [r.fileName, r]));

  assert.ok(byName.has('AGENTS.md'));
  assert.ok(byName.has('.cursor/rules/always.mdc'));
  assert.ok(byName.has('.cursor/rules/scoped.mdc'));
  assert.ok(byName.has('.cursorrules'));
  assert.ok(byName.has('.github/copilot-instructions.md'));
  assert.ok(byName.has('.windsurfrules'));
  assert.ok(byName.has('.clinerules'));
  assert.ok(byName.has('CLAUDE.local.md'));
  assert.ok(byName.has('AGENTS.local.md'));
  assert.ok(byName.has('.claude/settings.local.json'));

  const alwaysMdc = byName.get('.cursor/rules/always.mdc');
  assert.equal(alwaysMdc.format, 'cursor-mdc');
  assert.equal(alwaysMdc.alwaysApply, true);
  assert.equal(alwaysMdc.description, 'Always-on style guide');
  assert.deepEqual(alwaysMdc.globs, ['*.js']);

  const scopedMdc = byName.get('.cursor/rules/scoped.mdc');
  assert.equal(scopedMdc.alwaysApply, false);
  assert.deepEqual(scopedMdc.globs, ['**/*.sql']);

  const legacy = byName.get('.cursorrules');
  assert.equal(legacy.deprecated, true);
  assert.equal(legacy.hasIssue, true);

  assert.equal(byName.get('.github/copilot-instructions.md').harnessId, 'copilot');
  assert.equal(byName.get('.windsurfrules').harnessId, 'windsurf');
  assert.equal(byName.get('.clinerules').harnessId, 'cline');
  assert.equal(byName.get('CLAUDE.local.md').isLocal, true);
  assert.equal(byName.get('.claude/settings.local.json').isLocal, true);

  // Also test .clinerules/*.md directory variant
  fs.rmSync(path.join(sb.cwd, '.clinerules'));
  writeEnsure(path.join(sb.cwd, '.clinerules', 'security.md'), '# Cline dir security rule\n');
  const rulesDirCline = scanRulesFiles({ homeDir: sb.homeDir, cwd: sb.cwd });
  assert.ok(rulesDirCline.some((r) => r.fileName === '.clinerules/security.md' && r.harnessId === 'cline'));

  // CLI: hm rules --json & hm rules at COLUMNS=60 and COLUMNS=100
  const jsonRes = runHm(['rules', '--json'], sb);
  assert.equal(jsonRes.status, 0, jsonRes.stderr);
  const parsed = JSON.parse(jsonRes.stdout);
  assert.ok(parsed.some((r) => r.fileName === '.cursor/rules/always.mdc' && r.alwaysApply === true));
  assert.ok(parsed.some((r) => r.fileName === '.cursorrules' && r.deprecated === true));
  assert.ok(parsed.some((r) => r.fileName === '.github/copilot-instructions.md'));
  assert.ok(parsed.some((r) => r.fileName === '.windsurfrules'));
  assert.ok(parsed.some((r) => r.fileName === '.clinerules/security.md'));
  assert.ok(parsed.some((r) => r.fileName === 'CLAUDE.local.md' && r.isLocal === true));
  assert.ok(parsed.some((r) => r.fileName === '.claude/settings.local.json' && r.isLocal === true));

  for (const width of [60, 100]) {
    const textRes = runHm(['rules', '--ascii'], sb, { COLUMNS: String(width) });
    assert.equal(textRes.status, 0, textRes.stderr);
    for (const line of textRes.stdout.split(/\r?\n/)) {
      assert.ok(visibleLength(line) <= width, `hm rules overflowed ${width} cols: "${line}"`);
    }
    assert.match(textRes.stdout, /deprecated/i);
  }

  // TUI Ecosystem integration
  const tuiState = {
    ecosystem: { rules: rulesDirCline, mcpServers: [], mcpGroups: [], skills: [], lsps: [], configs: [], hooks: [] },
    tabFilter: { ecosystem: 'rule' },
    tabSort: { ecosystem: 'name' },
    selected: [0],
    tab: 0,
  };
  const items = getEcosystemItems(tuiState);
  assert.ok(items.some((it) => it.name === '.cursor/rules/always.mdc'));
  assert.ok(items.some((it) => it.name === '.cursorrules' && it.hasIssue === true));
  assert.ok(items.some((it) => it.name === '.github/copilot-instructions.md'));

  const master = stripAnsi(buildEcosystemMasterPanel(tuiState, 108, 20).join('\n'));
  assert.match(master, /\.cursorrules/);
  assert.match(master, /\.cursor\/rules\/always\.mdc/);
  assert.match(master, /\.github\/copilot-instr/);

  const mdcRow = items.find((it) => it.name === '.cursor/rules/always.mdc');
  const mdcInsp = stripAnsi(buildEcosystemInspectorPanel(tuiState, mdcRow, 64, 22).join('\n'));
  assert.match(mdcInsp, /Always\s+yes/i);
  assert.match(mdcInsp, /Globs/i);
  assert.match(mdcInsp, /Always-on style guide/);

  const legacyRow = items.find((it) => it.name === '.cursorrules');
  const legacyInsp = stripAnsi(buildEcosystemInspectorPanel(tuiState, legacyRow, 64, 22).join('\n'));
  assert.match(legacyInsp, /Warning/i);
  assert.match(legacyInsp, /\.cursor\/rules\/\*\.mdc/);
});

// ═════════════════════════════════════════════════════════════════════════════
// 2. Startup Context-Budget Audit (`hm rules --budget` & Doctor warnings)
// ═════════════════════════════════════════════════════════════════════════════

test('#1211: rules --budget labels empty reports and only annotates global duplicates that Doctor skips', (t) => {
  const sb = makeTempSandbox('hm-1211-');
  t.after(() => rmTemp(sb.root));
  fs.mkdirSync(path.join(sb.cwd, '.git'));
  const env = { CODEX_HOME: '', COLUMNS: '100' };
  const label = 'rules-only (run hm skills --budget for combined rules + skills)';
  const empty = runHm(['rules', '--budget'], sb, env);
  assert.equal(empty.status, 0, empty.stderr);
  assert.ok(empty.stdout.includes(label));
  assert.match(empty.stdout, /No global or workspace/);

  const shared = 'Shared guidance for separate harnesses that each load one global copy of these instructions.';
  const doubled = 'Duplicated guidance that the same harness loads in both its main file and an imported file.';
  const repeated = 'Repeated guidance that appears twice within a single global instruction file.';
  writeEnsure(path.join(sb.homeDir, '.claude', 'CLAUDE.md'), `@guide.md\n\n${doubled}\n\n${repeated}\n\n${repeated}\n`);
  writeEnsure(path.join(sb.homeDir, '.claude', 'guide.md'), `${shared}\n\n${doubled}\n`);
  writeEnsure(path.join(sb.homeDir, '.codex', 'AGENTS.md'), `${shared}\r\n`);
  const report = runHm(['rules', '--budget', '--ascii'], sb, { ...env, COLUMNS: '60' });
  assert.equal(report.status, 0, report.stderr);
  for (const line of report.stdout.split(/\r?\n/)) assert.ok(visibleLength(line) <= 60, line);
  const text = stripAnsi(report.stdout).replace(/\s+/g, ' ');
  assert.ok(text.indexOf(label) >= 0 && text.indexOf(label) < text.indexOf('STATUS'));
  const rows = text.split(/~\d+ tok \(/).filter((row) => row.startsWith('global-only)'));
  assert.equal(rows.length, 3);
  const marked = rows.filter((row) => row.includes('maintenance-only'));
  assert.equal(marked.length, 1);
  assert.match(marked[0], /global-only/);
  assert.match(marked[0], /Doctor skips.*no auto-fix/);
  assert.match(marked[0], /Shared guidance/);

  const plain = runHm(['rules', '--budget', '--plain'], sb, env);
  assert.equal(plain.status, 0, plain.stderr);
  assert.doesNotMatch(plain.stdout, /rules-only|maintenance-only/);
  assert.ok(plain.stdout.trim().split(/\r?\n/).every((line) => line.split('\t').length === 6));
});

test('#288: auditRulesBudget walks global + project + @imports + alwaysApply .mdc, detects duplicates and high budgets', (t) => {
  const sb = makeTempSandbox('hm-288-budget-');
  t.after(() => rmTemp(sb.root));

  const sharedPara =
    'Always run the full unit test suite and linter before committing any pull request to the repository.';
  writeEnsure(
    path.join(sb.homeDir, '.claude', 'CLAUDE.md'),
    `# Global Claude\n\n${sharedPara}\n\nGlobal preference note.\n`
  );
  writeEnsure(
    path.join(sb.cwd, 'docs', 'extra-standards.md'),
    '# Imported Standards\n' + 'Follow strict error handling patterns across modules.\n'.repeat(20)
  );
  writeEnsure(
    path.join(sb.cwd, 'CLAUDE.md'),
    `# Project Claude\n\n${sharedPara}\n\n@./docs/extra-standards.md\n`
  );
  writeEnsure(
    path.join(sb.cwd, '.cursor', 'rules', 'always.mdc'),
    '---\ndescription: Always applied\nalwaysApply: true\n---\nAlways enforce strict linting.\n'
  );
  writeEnsure(
    path.join(sb.cwd, '.cursor', 'rules', 'conditional.mdc'),
    '---\ndescription: Only for SQL\nglobs: "*.sql"\nalwaysApply: false\n---\nUse transactions.\n'
  );
  writeEnsure(path.join(sb.cwd, '.cursorrules'), '# Legacy cursorrules\nOld rule.\n');

  writeEnsure(path.join(sb.cwd, '.windsurfrules'), '# Windsurf rules\n');
  const budget = auditRulesBudget({ homeDir: sb.homeDir, cwd: sb.cwd, includeGlobal: true });
  const windsurf = budget.harnesses.find((h) => h.harnessId === 'windsurf');
  assert.equal(windsurf?.files[0]?.format, 'windsurfrules');
  const claude = budget.harnesses.find((h) => h.harnessId === 'claude');
  assert.ok(claude, 'Expected Claude Code budget chain');
  assert.equal(claude.totalFiles, 3, 'Global CLAUDE.md + project CLAUDE.md + @imported extra-standards.md');
  assert.ok(claude.files.some((f) => f.scope === 'global'));
  assert.ok(claude.files.some((f) => f.scope === 'workspace'));
  assert.ok(claude.files.some((f) => f.scope === 'import' && f.fileName === 'extra-standards.md'));
  assert.ok(claude.totalBytes > 1000);
  assert.equal(claude.estimatedTokens, claude.files.reduce((s, f) => s + f.estimatedTokens, 0));

  const cursor = budget.harnesses.find((h) => h.harnessId === 'cursor');
  assert.ok(cursor, 'Expected Cursor budget chain');
  assert.equal(cursor.totalFiles, 2, 'Only alwaysApply: true .mdc + legacy .cursorrules');
  assert.equal(cursor.conditionalMdcCount, 1);

  assert.equal(budget.deprecatedRules.length, 1);
  assert.equal(budget.duplicateParagraphs.length, 1);
  assert.equal(budget.duplicateParagraphs[0].crossScope, true);
  assert.equal(budget.duplicateParagraphs[0].files.length, 2);

  // CLI: hm rules --budget --json & hm rules --budget (COLUMNS=60, --ascii)
  const bJson = runHm(['rules', '--budget', '--json'], sb);
  assert.equal(bJson.status, 0, bJson.stderr);
  const parsedBudget = JSON.parse(bJson.stdout);
  assert.equal(parsedBudget.deprecatedRules.length, 1);
  assert.equal(parsedBudget.duplicateParagraphs.length, 1);

  const bText = runHm(['rules', '--budget', '--ascii'], sb, { COLUMNS: '60' });
  assert.equal(bText.status, 0, bText.stderr);
  assert.match(bText.stdout, /Startup Context Budget/);
  assert.match(bText.stdout, /DEPRECATED/i);
  assert.match(bText.stdout, /DUPLICATES/i);
  assert.doesNotMatch(bText.stdout, /maintenance-only/);
  for (const line of bText.stdout.split(/\r?\n/)) {
    assert.ok(visibleLength(line) <= 60, `hm rules --budget overflowed 60 cols: "${line}"`);
  }

  // Doctor diagnostics emit warnings for deprecated .cursorrules, duplicate paragraph, and high budget
  writeEnsure(
    path.join(sb.cwd, 'AGENTS.md'),
    '# Big Agents\n' + 'This instruction line adds startup token budget pressure.\n'.repeat(400)
  );
  const diag = runDoctorDiagnostics({
    harnesses: [],
    homeDir: sb.homeDir,
    cwd: sb.cwd,
    pathEnv: '',
    env: {},
  });
  assert.ok(
    diag.items.some((it) => it.key.startsWith('instruction-hygiene:deprecated-cursorrules:')),
    'Doctor should warn on deprecated .cursorrules'
  );
  assert.ok(
    diag.items.some((it) => it.key.startsWith('instruction-hygiene:duplicate-paragraph:')),
    'Doctor should warn on duplicate paragraphs'
  );
  assert.ok(
    diag.items.some((it) => it.key === 'instruction-size:startup-budget:codex' && it.severity === 'warn'),
    `Doctor should warn on startup budget >= ${DEFAULT_STARTUP_TOKEN_WARN} tokens`
  );
});

// ═════════════════════════════════════════════════════════════════════════════
// 3. Git Repository .gitignore Leak Detection (#288)
// ═════════════════════════════════════════════════════════════════════════════

test('#288: detects tracked and unignored local/auth agent files in Git repos without ever mutating .gitignore', async (t) => {
  const sb = makeTempSandbox('hm-288-git-');
  t.after(() => rmTemp(sb.root));

  if (!initGitRepo(sb.cwd)) {
    t.skip('git executable unavailable on this host');
    return;
  }

  const fakeApiKey = 'sk-proj-TestCanarySecretValue9988776655';
  writeEnsure(path.join(sb.cwd, 'CLAUDE.local.md'), '# My local Claude rules\n');
  writeEnsure(path.join(sb.cwd, 'AGENTS.local.md'), '# Tracked local agents\n');
  writeEnsure(path.join(sb.cwd, '.claude', 'settings.local.json'), '{"local":true}\n');
  writeEnsure(path.join(sb.cwd, 'memory-bank', 'activeContext.md'), '# Private notes\n');
  writeEnsure(path.join(sb.cwd, '.superpowers', 'session.md'), '# Private brainstorm\n');
  writeEnsure(path.join(sb.cwd, '.codex', 'auth.json'), `{"token":"${fakeApiKey}"}\n`);
  writeEnsure(path.join(sb.cwd, '.env'), `OPENAI_API_KEY=${fakeApiKey}\n`);

  // Track AGENTS.local.md in git index
  const addRes = runGit(['add', 'AGENTS.local.md'], sb.cwd);
  assert.equal(addRes.status, 0, addRes.stderr);

  const giPath = path.join(sb.cwd, '.gitignore');
  assert.equal(fs.existsSync(giPath), false, '.gitignore starts absent');

  const asyncRes = await checkGitignoreLeaksAsync(sb.cwd);
  const syncRes = checkGitignoreLeaksSync(sb.cwd, { repoOnly: true });

  // Must NEVER create or mutate .gitignore
  assert.equal(fs.existsSync(giPath), false, 'Leak check must NEVER create or mutate .gitignore');

  // Zero secret leaks anywhere in serialized output
  assert.equal(JSON.stringify(asyncRes).includes(fakeApiKey), false, 'Must NEVER leak .env or auth.json secret');
  assert.equal(JSON.stringify(syncRes).includes(fakeApiKey), false);

  assert.equal(asyncRes.isGitRepo, true);
  assert.equal(asyncRes.findings.length, syncRes.findings.length);
  assert.ok(asyncRes.findings.some((f) => f.relPath === 'CLAUDE.local.md' && !f.tracked && f.suggestedPattern === '*.local.md'));
  assert.ok(asyncRes.findings.some((f) => f.relPath === 'AGENTS.local.md' && f.tracked && f.severity === 'error'));
  assert.ok(asyncRes.findings.some((f) => f.relPath === '.claude/settings.local.json'));
  assert.ok(asyncRes.findings.some((f) => f.relPath === 'memory-bank' && f.suggestedPattern === 'memory-bank/'));
  assert.ok(asyncRes.findings.some((f) => f.relPath === '.superpowers' && f.suggestedPattern === '.superpowers/'));
  assert.ok(asyncRes.findings.some((f) => f.relPath === '.codex/auth.json' && f.severity === 'error'));
  assert.ok(asyncRes.findings.some((f) => f.relPath === '.env' && f.severity === 'error'));

  // Untrack AGENTS.local.md and add all suggested patterns to .gitignore -> clean!
  runGit(['rm', '--cached', '-q', 'AGENTS.local.md'], sb.cwd);
  const giContent = asyncRes.suggestedPatterns.join('\n') + '\n';
  writeEnsure(giPath, giContent);

  const cleanRes = await checkGitignoreLeaksAsync(sb.cwd);
  assert.equal(cleanRes.findings.length, 0, `Expected 0 leaks after ignoring, got: ${JSON.stringify(cleanRes.findings)}`);
  assert.equal(fs.readFileSync(giPath, 'utf8'), giContent, '.gitignore must remain untouched');

  // Pure-JS fallback when git binary is unavailable:
  // Non-secret ignored files stay clean, while sensitive auth/env files report unverified tracking status!
  const fallbackRes = await checkGitignoreLeaksAsync(sb.cwd, { gitBin: 'hm-nonexistent-git-binary-xyz' });
  assert.equal(fallbackRes.usedFallback, true);
  assert.equal(
    fallbackRes.findings.some((f) => f.relPath === 'CLAUDE.local.md'),
    false,
    'Pure-JS .gitignore fallback should honor ignore rules for non-secret local files'
  );
  assert.ok(
    fallbackRes.findings.some((f) => f.relPath === '.codex/auth.json' && f.trackingUnverified === true),
    'Pure-JS fallback must not silently declare sensitive auth files untracked when git is unavailable'
  );

  // Unit check for parseGitignoreRules / isIgnoredByGitignoreRules
  const rules = parseGitignoreRules('# comment\n*.local.md\n!keep.local.md\nmemory-bank/\n.claude/settings.local.json\n');
  assert.equal(isIgnoredByGitignoreRules('CLAUDE.local.md', false, rules), true);
  assert.equal(isIgnoredByGitignoreRules('keep.local.md', false, rules), false);
  assert.equal(isIgnoredByGitignoreRules('memory-bank', true, rules), true);
  assert.equal(isIgnoredByGitignoreRules('.claude/settings.local.json', false, rules), true);
});

// ═════════════════════════════════════════════════════════════════════════════
// 4. Repo-Only Project Audit & CI Mode (`hm doctor --project --ci`) (#293)
// ═════════════════════════════════════════════════════════════════════════════

test('#293: GitHub Actions annotation escaping and secret redaction', () => {
  assert.equal(escapeGithubAnnotationProperty('a:b,c%d\re\nf'), 'a%3Ab%2Cc%25d%0De%0Af');
  assert.equal(escapeGithubAnnotationMessage('100% done\r\nnext: line, ok'), '100%25 done%0D%0Anext: line, ok');

  const secret = 'sk-ant-SuperSecretCanaryToken1234567890';
  const out = formatProjectAuditGithub(
    [
      {
        severity: 'error',
        relPath: '.mcp.json',
        line: 4,
        title: `Leak: ${secret}, bad`,
        detail: `Found ${secret}\n100% redact`,
      },
      {
        severity: 'warn',
        relPath: '.cursorrules',
        line: 1,
        title: 'Deprecated .cursorrules',
        detail: 'Migrate to .cursor/rules/*.mdc',
      },
    ],
    {}
  );
  assert.equal(out.includes(secret), false, 'GitHub annotations must NEVER leak secrets');
  const lines = out.split('\n');
  assert.equal(lines.length, 2);
  assert.match(lines[0], /^::error file=\.mcp\.json,line=4,title=Leak%3A \[REDACTED\]%2C bad::Found \[REDACTED\]%0A100%25 redact$/);
  assert.match(lines[1], /^::warning file=\.cursorrules,line=1,title=Deprecated \.cursorrules::Migrate to \.cursor\/rules\/\*\.mdc$/);
});

test('#293: hm doctor --project --ci end-to-end exit codes (0/1/2), zero-leak secrets, github format, and strict HOME isolation', (t) => {
  const sb = makeTempSandbox('hm-293-e2e-');
  t.after(() => rmTemp(sb.root));

  // Poison fake HOME with broken configs, secrets, huge rules, and invalid hm config.json
  const homePoisonSecret = 'sk-ant-PoisonedHomeSecret999988887777';
  writeEnsure(path.join(sb.homeDir, '.claude.json'), '{ broken json !!!');
  writeEnsure(path.join(sb.homeDir, '.codex', 'config.toml'), `api_key = "${homePoisonSecret}"\n[broken`);
  writeEnsure(path.join(sb.homeDir, '.claude', 'CLAUDE.md'), '# Huge\n' + 'x'.repeat(200_000));
  writeEnsure(path.join(sb.homeDir, '.config', 'harness-mgr', 'config.json'), '{ invalid hm config');
  writeEnsure(path.join(sb.configDir, 'config.json'), '{ invalid hm config');

  // 1) Clean repo -> exit 0 (even with heavily poisoned HOME!)
  const cleanRepo = path.join(sb.root, 'clean-repo');
  fs.mkdirSync(cleanRepo, { recursive: true });
  initGitRepo(cleanRepo);
  writeEnsure(path.join(cleanRepo, 'AGENTS.md'), '# Clean Repo\nFollow tests.\n');
  writeEnsure(
    path.join(cleanRepo, '.mcp.json'),
    JSON.stringify({ mcpServers: { okServer: { command: 'node', args: ['-v'] } } }, null, 2)
  );

  const startedAt = Date.now();
  const cleanRes = runHm(['doctor', '--project', '--ci', '--cwd', cleanRepo, '--format', 'json'], sb);
  const elapsedMs = Date.now() - startedAt;
  assert.equal(cleanRes.status, 0, `Clean repo should exit 0:\n${cleanRes.stdout}\n${cleanRes.stderr}`);
  const cleanJson = JSON.parse(cleanRes.stdout);
  assert.equal(cleanJson.ok, true);
  assert.equal(cleanJson.summary.errors, 0);
  assert.equal(cleanJson.summary.warnings, 0);
  assert.equal(cleanRes.stdout.includes(homePoisonSecret), false);
  assert.equal(cleanRes.stdout.includes(sb.homeDir), false, 'Must NEVER read or reference poisoned HOME');
  assert.ok(elapsedMs < 10_000, `Expected fast project audit, took ${elapsedMs}ms`);

  // Even when HOME points to a regular file (not a dir), --project must still succeed with exit 0!
  const fileHome = path.join(sb.root, 'not-a-dir-home');
  fs.writeFileSync(fileHome, 'poison', 'utf8');
  const fileHomeRes = runHm(
    ['doctor', '--project', '--ci', '--cwd', cleanRepo],
    sb,
    { HOME: fileHome, USERPROFILE: fileHome, HM_CONFIG_DIR: fileHome }
  );
  assert.equal(fileHomeRes.status, 0, `Project mode must not touch HOME even if HOME is a file:\n${fileHomeRes.stderr}`);

  // 2) Repo with broken .mcp.json -> exit 1
  const brokenMcpRepo = path.join(sb.root, 'broken-mcp-repo');
  fs.mkdirSync(brokenMcpRepo, { recursive: true });
  writeEnsure(path.join(brokenMcpRepo, '.mcp.json'), '{"mcpServers": { broken }\n');
  const brokenRes = runHm(['doctor', '--project', '--ci', '--cwd', brokenMcpRepo], sb);
  assert.equal(brokenRes.status, 1, 'Broken .mcp.json must exit 1');
  assert.match(brokenRes.stdout, /Invalid JSON/i);

  // 3) Repo with hardcoded secret in .mcp.json + unignored CLAUDE.local.md + deprecated .cursorrules -> exit 1, zero secret leak, valid github annotations
  const dirtyRepo = path.join(sb.root, 'dirty-repo');
  fs.mkdirSync(dirtyRepo, { recursive: true });
  const hasGit = initGitRepo(dirtyRepo);
  const repoSecret = 'sk-ant-RepoSecretCanaryValue4455667788';
  writeEnsure(
    path.join(dirtyRepo, '.mcp.json'),
    JSON.stringify(
      {
        mcpServers: {
          leaky: {
            command: 'node',
            args: ['./scripts/missing-mcp.js'],
            env: { ANTHROPIC_API_KEY: repoSecret },
          },
        },
      },
      null,
      2
    )
  );
  writeEnsure(path.join(dirtyRepo, '.cursorrules'), '# Legacy cursor rules\n');
  writeEnsure(path.join(dirtyRepo, 'CLAUDE.local.md'), '# Unignored local file\n');

  const dirtyGh = runHm(['doctor', '--project', '--ci', '--cwd', dirtyRepo, '--format', 'github'], sb);
  assert.equal(dirtyGh.status, 1, 'Dirty repo must exit 1');
  assert.equal(dirtyGh.stdout.includes(repoSecret), false, 'GitHub output must NEVER leak secret');
  assert.equal(dirtyGh.stderr.includes(repoSecret), false, 'stderr must NEVER leak secret');
  assert.match(dirtyGh.stdout, /^::error file=\.mcp\.json,/m);
  assert.match(dirtyGh.stdout, /^::warning file=\.cursorrules,/m);
  if (hasGit) {
    assert.match(dirtyGh.stdout, /^::warning file=CLAUDE\.local\.md,/m);
  }

  const dirtyJsonRes = runHm(['doctor', '--project', '--ci', '--cwd', dirtyRepo, '--json'], sb);
  assert.equal(dirtyJsonRes.status, 1);
  assert.equal(dirtyJsonRes.stdout.includes(repoSecret), false, 'JSON output must NEVER leak secret');
  const dirtyJson = JSON.parse(dirtyJsonRes.stdout);
  assert.ok(dirtyJson.items.some((it) => it.kind === 'config-secret'));
  assert.ok(dirtyJson.items.some((it) => it.kind === 'mcp-broken'));
  assert.ok(dirtyJson.items.some((it) => it.kind === 'instruction-hygiene' && it.file === '.cursorrules'));
  if (hasGit) {
    assert.ok(dirtyJson.items.some((it) => it.kind === 'gitignore-leak' && it.file === 'CLAUDE.local.md'));
  }

  // 4) Repo with ONLY warnings (unignored CLAUDE.local.md + deprecated .cursorrules):
  //    --ci exits 0 (default failOn=error), --ci --strict exits 1!
  const warnRepo = path.join(sb.root, 'warn-only-repo');
  fs.mkdirSync(warnRepo, { recursive: true });
  initGitRepo(warnRepo);
  writeEnsure(path.join(warnRepo, '.cursorrules'), '# Deprecated\n');
  writeEnsure(path.join(warnRepo, 'CLAUDE.local.md'), '# Unignored local\n');

  const warnDefault = runHm(['doctor', '--project', '--ci', '--cwd', warnRepo], sb);
  assert.equal(warnDefault.status, 0, 'Warn-only repo should exit 0 without --strict');
  const warnStrict = runHm(['doctor', '--project', '--ci', '--strict', '--cwd', warnRepo], sb);
  assert.equal(warnStrict.status, 1, 'Warn-only repo should exit 1 with --strict');

  // 5) Invalid --format and nonexistent --cwd -> exit 2
  const badFmt = runHm(['doctor', '--project', '--ci', '--format', 'xml', '--cwd', cleanRepo], sb);
  assert.equal(badFmt.status, 2, `Invalid --format must exit 2, got ${badFmt.status}`);
  assert.match(badFmt.stderr, /Invalid `--format`/i);

  const badCwd = runHm(['doctor', '--project', '--ci', '--cwd', path.join(sb.root, 'does-not-exist-dir')], sb);
  assert.equal(badCwd.status, 2, `Nonexistent --cwd must exit 2, got ${badCwd.status}`);
  assert.match(badCwd.stderr, /Invalid `--cwd`/i);

  const conflictFmt = runHm(['doctor', '--project', '--json', '--format', 'github', '--cwd', cleanRepo], sb);
  assert.equal(conflictFmt.status, 2, 'Conflicting --json and --format github must exit 2');

  const conflictFix = runHm(['doctor', '--project', '--fix', '--cwd', cleanRepo], sb);
  assert.equal(conflictFix.status, 2, 'Conflicting --project and --fix must exit 2');
});

test('#293: runProjectDoctorAudit checks Windows npx wrap, .codex/config.toml syntax, sibling drift, and broken @imports', async (t) => {
  const sb = makeTempSandbox('hm-293-audit-');
  t.after(() => rmTemp(sb.root));

  writeEnsure(path.join(sb.cwd, 'AGENTS.md'), '# Shared Agents\nRule A.\n');
  writeEnsure(path.join(sb.cwd, 'CLAUDE.md'), '# Claude\n@./missing-doc.md\n@../escape.md\n');
  writeEnsure(
    path.join(sb.cwd, '.cursor', 'mcp.json'),
    JSON.stringify({ mcpServers: { demo: { command: 'npx', args: ['-y', 'demo-mcp'] } } })
  );
  writeEnsure(path.join(sb.cwd, '.codex', 'config.toml'), '[mcp_servers.bad\ncommand = "node"\n');

  const audit = await runProjectDoctorAudit({ cwd: sb.cwd, platform: 'win32', ci: true });
  assert.equal(audit.exitCode, 1);
  assert.ok(audit.items.some((it) => it.kind === 'mcp-windows' && it.relPath === '.cursor/mcp.json'));
  assert.ok(audit.items.some((it) => it.kind === 'config-syntax' && it.relPath === '.codex/config.toml'));
  assert.ok(audit.items.some((it) => it.kind === 'instruction-shadowing' && it.relPath === 'CLAUDE.md'));
  assert.ok(audit.items.some((it) => it.kind === 'instruction-hygiene' && /missing-doc\.md/.test(it.detail)));
  assert.ok(audit.items.some((it) => it.kind === 'instruction-hygiene' && it.severity === 'error' && /escape\.md/.test(it.detail)));
});

test('#288/#293 hardening: minified secret lines, quoted TOML headers/subtables, Gemini MCP, JSON no-excerpt, UNC reject, and path-scoped Claude rules', async (t) => {
  const sb = makeTempSandbox('hm-288-293-harden-');
  t.after(() => rmTemp(sb.root));

  initGitRepo(sb.cwd);

  // 1) Valid TOML with quoted path table, multiline string, and [mcp_servers.demo.env] subtable -> zero TOML/MCP errors
  writeEnsure(
    path.join(sb.cwd, '.codex', 'config.toml'),
    [
      '[projects."/work/my-repo"]',
      'trust_level = "trusted"',
      'note = """',
      'multiline body without equals',
      '"""',
      '[mcp_servers.demo]',
      'command = "node"',
      'args = ["-v"]',
      '[mcp_servers.demo.env]',
      'LOG_LEVEL = "info"',
    ].join('\n')
  );

  // 2) Path-scoped .claude/rules/ts.md should be excluded from unconditional startup budget
  writeEnsure(
    path.join(sb.cwd, '.claude', 'rules', 'ts.md'),
    '---\npaths:\n  - "src/**/*.ts"\n---\n' + 'Conditional TS rule line.\n'.repeat(500)
  );
  writeEnsure(path.join(sb.cwd, 'CLAUDE.md'), '# Short Root\n');

  // 3) Valid Gemini settings with httpUrl MCP server -> clean; invalid httpUrl -> error
  writeEnsure(
    path.join(sb.cwd, '.gemini', 'settings.json'),
    JSON.stringify({ mcpServers: { badGem: { httpUrl: 'not-a-valid-url' } } })
  );

  // 4) Minified >10 KiB single-line .mcp.json containing a secret -> MUST detect secret without leaking it!
  const minifiedSecret = 'sk-ant-MinifiedLineSecret9876543210abcd';
  const padding = 'a'.repeat(10_000);
  writeEnsure(
    path.join(sb.cwd, '.mcp.json'),
    `{"note":"${padding}","mcpServers":{"srv":{"command":"\\\\\\\\evil-host\\\\share\\\\bin.exe","env":{"KEY":"${minifiedSecret}"}}}}`
  );

  // 5) Invalid JSON with unquoted credential must NEVER echo raw password text in error diagnostics
  const unquotedPass = 'UnquotedSuperSecretPwd776655';
  writeEnsure(path.join(sb.cwd, '.cursor', 'mcp.json'), `{"password": ${unquotedPass}}`);

  // 6) Subdir --cwd packages/app importing @../../AGENTS.md stays inside repo root
  writeEnsure(path.join(sb.cwd, 'AGENTS.md'), '# Repo Root Agents\n');
  const pkgApp = path.join(sb.cwd, 'packages', 'app');
  writeEnsure(path.join(pkgApp, 'CLAUDE.md'), '@../../AGENTS.md\n');

  // 7) Imported markdown file containing a secret + placeholder followed by real client_secret on same line
  const importedSecret = 'sk-ant-ImportedDocSecret554433221100';
  writeEnsure(path.join(sb.cwd, 'docs', 'team-guide.md'), `Notes: ${importedSecret}\n`);
  writeEnsure(path.join(sb.cwd, 'CLAUDE.md'), '# Short Root\n@./docs/team-guide.md\n');
  const secondSecret = 'RealClientSecretAfterPlaceholder9999';
  writeEnsure(
    path.join(sb.cwd, '.claude', 'settings.json'),
    `{"api_key":"\${API_KEY}","client_secret":"${secondSecret}"}`
  );

  const audit = await runProjectDoctorAudit({ cwd: sb.cwd, ci: true });
  const serialized = JSON.stringify(audit);
  assert.equal(serialized.includes(minifiedSecret), false, 'Must NEVER leak minified secret');
  assert.equal(serialized.includes(unquotedPass), false, 'Must NEVER leak unquoted JSON syntax excerpt');
  assert.equal(serialized.includes(importedSecret), false, 'Must NEVER leak imported doc secret');
  assert.equal(serialized.includes(secondSecret), false, 'Must NEVER leak second assignment secret');

  assert.ok(
    audit.items.some((it) => it.kind === 'config-secret' && it.relPath === 'docs/team-guide.md'),
    'Imported markdown files must be scanned for hardcoded secrets'
  );
  assert.ok(
    audit.items.some((it) => it.kind === 'config-secret' && it.relPath === '.claude/settings.json'),
    'Secret matcher must continue after a placeholder assignment on the same line'
  );

  // TOML valid & demo.env did NOT invent a broken MCP server
  assert.equal(
    audit.items.some((it) => it.relPath === '.codex/config.toml'),
    false,
    `Expected clean .codex/config.toml, got: ${JSON.stringify(audit.items.filter((it) => it.relPath === '.codex/config.toml'))}`
  );
  // Gemini invalid httpUrl caught
  assert.ok(audit.items.some((it) => it.kind === 'mcp-broken' && it.relPath === '.gemini/settings.json'));
  // Minified >10 KiB line secret caught
  assert.ok(audit.items.some((it) => it.kind === 'config-secret' && it.relPath === '.mcp.json'));
  // Remote UNC MCP command rejected
  assert.ok(audit.items.some((it) => it.kind === 'mcp-broken' && it.relPath === '.mcp.json' && /UNC/i.test(it.title)));
  // Path-scoped .claude/rules/ts.md excluded from startup budget
  const claudeBudget = audit.budget.harnesses.find((h) => h.harnessId === 'claude');
  assert.ok(claudeBudget);
  assert.equal(claudeBudget.conditionalRuleCount, 1);
  assert.equal(claudeBudget.files.some((f) => f.fileName.includes('ts.md')), false);

  // Subdir audit allows @../../AGENTS.md inside enclosing Git root
  const subAudit = await runProjectDoctorAudit({ cwd: pkgApp, ci: true });
  assert.equal(
    subAudit.items.some((it) => /escape/i.test(it.title + it.detail)),
    false,
    `In-repo @../../AGENTS.md should not be flagged as escape: ${JSON.stringify(subAudit.items)}`
  );
});
