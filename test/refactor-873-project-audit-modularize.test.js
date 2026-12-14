import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expandTsconfigPattern, typecheckedFiles } from './helpers/typecheck-coverage.js';
import { DEFAULT_LIMITS, measureSource } from '../scripts/lib/size-ratchet.mjs';

import * as projectAudit from '../src/project-audit.js';
import { validateProjectJson, validateProjectToml } from '../src/project-audit/syntax.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');

const MAX_MODULE_LOC = 1000;

// Exact pre-split public export surface of src/project-audit.js (16 exports).
const EXPECTED_PROJECT_AUDIT_EXPORTS = [
  'buildGitCheckArgs',
  'buildSafeDirectoryArgs',
  'checkGitignoreLeaksAsync',
  'checkGitignoreLeaksSync',
  'collectRepoMcpServers',
  'collectRepoMcpServersInChain',
  'escapeGithubAnnotationMessage',
  'escapeGithubAnnotationProperty',
  'formatProjectAuditGithub',
  'formatProjectAuditJson',
  'formatProjectAuditText',
  'isIgnoredByGitignoreRules',
  'parseGitignoreRules',
  'projectAuditRoots',
  'repoClaudeSettingsReadAgents',
  'runProjectDoctorAudit',
];

const PROJECT_AUDIT_SUBMODULE_HOME = {
  buildSafeDirectoryArgs: 'git.js',
  buildGitCheckArgs: 'git.js',
  parseGitignoreRules: 'gitignore-rules.js',
  isIgnoredByGitignoreRules: 'gitignore-rules.js',
  checkGitignoreLeaksAsync: 'gitignore.js',
  checkGitignoreLeaksSync: 'gitignore.js',
  projectAuditRoots: 'shared.js',
  repoClaudeSettingsReadAgents: 'claude-settings.js',
  collectRepoMcpServers: 'mcp.js',
  collectRepoMcpServersInChain: 'mcp.js',
  runProjectDoctorAudit: 'index.js',
  escapeGithubAnnotationProperty: 'format.js',
  escapeGithubAnnotationMessage: 'format.js',
  formatProjectAuditGithub: 'format.js',
  formatProjectAuditText: 'format.js',
  formatProjectAuditJson: 'format.js',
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

function countPhysicalLines(src) {
  if (!src) return 0;
  const parts = src.split(/\r\n|\n|\r/);
  if (parts[parts.length - 1] === '') parts.pop();
  return parts.length;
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

test('#873: src/project-audit.js is a thin facade preserving all 16 public exports by identity', async () => {
  assert.deepEqual(Object.keys(projectAudit).sort(), [...EXPECTED_PROJECT_AUDIT_EXPORTS].sort());

  const facadeSrc = readRel('src/project-audit.js');
  assert.doesNotMatch(facadeSrc, /^(?:export\s+)?(?:async\s+)?function\s/m, 'facade must not define functions');
  assert.doesNotMatch(facadeSrc, /^(?:export\s+)?(?:const|let|var)\s/m, 'facade must not define bindings');
  assert.ok(countPhysicalLines(facadeSrc) <= 100, 'facade stays thin (<= 100 LOC)');

  for (const [name, file] of Object.entries(PROJECT_AUDIT_SUBMODULE_HOME)) {
    const mod = await import(`../src/project-audit/${file}`);
    assert.ok(name in mod, `src/project-audit/${file} must export ${name}`);
    assert.strictEqual(projectAudit[name], mod[name], `projectAudit.${name} must re-export src/project-audit/${file}`);
  }
});

test('#873: every module under src/project-audit/ and facade is <= 1,000 LOC (and functions <= 200 LOC) with zero circular imports', () => {
  const submodules = listJs('src/project-audit');
  assert.ok(submodules.length >= 5, 'src/project-audit/ is split into focused submodules');

  const allFiles = ['src/project-audit.js', ...submodules];
  for (const rel of allFiles) {
    const src = readRel(rel);
    const lines = countPhysicalLines(src);
    assert.ok(lines <= MAX_MODULE_LOC, `${rel} has ${lines} lines (cap ${MAX_MODULE_LOC})`);

    const measured = measureSource(src);
    assert.ok(measured.lines <= MAX_MODULE_LOC, `${rel} measured ${measured.lines} lines (cap ${MAX_MODULE_LOC})`);
    for (const fn of measured.functions) {
      assert.ok(
        fn.lines <= DEFAULT_LIMITS.function,
        `${rel}::${fn.name} has ${fn.lines} lines (cap ${DEFAULT_LIMITS.function})`
      );
    }
  }

  assert.deepEqual(findImportCycles(allFiles), []);
});

test('#873: jsconfig.typecheck.json includes facade and all src/project-audit/ submodules', () => {
  const tcConfig = JSON.parse(readRel('jsconfig.typecheck.json'));
  const checked = typecheckedFiles(REPO_ROOT, tcConfig);
  const expected = ['src/project-audit.js', ...listJs('src/project-audit')];
  for (const rel of expected) {
    assert.ok(checked.has(rel), `jsconfig.typecheck.json must type-check ${rel}`);
  }
  for (const rel of tcConfig.include) {
    assert.ok(expandTsconfigPattern(REPO_ROOT, rel).length > 0, `jsconfig.typecheck.json includes missing file ${rel}`);
  }
});

test('#873: .size-ratchet.json has no entries for src/project-audit.js or src/project-audit/*', () => {
  const ratchet = JSON.parse(readRel('.size-ratchet.json'));
  for (const key of Object.keys(ratchet.files || {})) {
    assert.ok(
      key !== 'src/project-audit.js' && !key.startsWith('src/project-audit/'),
      `unexpected file ratchet ceiling: ${key}`
    );
  }
  for (const key of Object.keys(ratchet.functions || {})) {
    assert.ok(
      !key.startsWith('src/project-audit.js::') && !key.startsWith('src/project-audit/'),
      `unexpected function ratchet ceiling: ${key}`
    );
  }
});

test('#873: @boundary annotations for gitignore subprocess entrypoints are preserved in trust-index.md', () => {
  const gitignoreSrc = readRel('src/project-audit/gitignore.js');
  const boundaryMatches = gitignoreSrc.match(/@boundary\s+Runs git,/g) || [];
  assert.equal(boundaryMatches.length, 2, 'both sync and async gitignore leak checks keep @boundary annotations');

  const trustIndex = readRel('docs/trust-index.md');
  assert.ok(
    trustIndex.includes('### [`src/project-audit/gitignore.js`](../src/project-audit/gitignore.js)'),
    'docs/trust-index.md indexes src/project-audit/gitignore.js'
  );
  assert.ok(trustIndex.includes('`checkGitignoreLeaksAsync`'));
  assert.ok(trustIndex.includes('`checkGitignoreLeaksSync`'));
});

test('#873: refactored TOML/JSON validators and cross-platform helpers preserve edge-case behavior', () => {
  // Multiline string, multiline array, inline table, quoted header
  assert.deepEqual(
    validateProjectToml([
      '[projects."/work/repo"]',
      'note = """',
      'line 1',
      '"""',
      'args = [',
      '  "a",',
      '  "b"',
      ']',
      'env = { FOO = "bar" }',
    ].join('\n')),
    { valid: true, errorLine: null, errorMessage: null }
  );

  // Error cases for extracted TOML helpers
  assert.equal(validateProjectToml('args = ["a", "b"]]').errorMessage, 'Unexpected "]" in TOML value');
  assert.equal(validateProjectToml('env = { a = "b" }}').errorMessage, 'Unexpected "}" in TOML inline table');
  assert.equal(validateProjectToml('env = { a = "b"').errorMessage, 'Unterminated TOML inline table');
  assert.equal(validateProjectToml('args = [\n  "unterminated\n]').errorMessage, 'Unterminated string inside TOML array');
  assert.equal(validateProjectToml('note = """\nstill open').errorMessage, 'Unterminated TOML multiline string');
  assert.equal(validateProjectToml('args = [\n  "open"').errorMessage, 'Unterminated TOML array');

  // JSONC validation & error sanitization (never leaks raw input excerpt)
  assert.equal(validateProjectJson('{"a": 1 /* ok */}', true).valid, true);
  const badJson = validateProjectJson('{"token": sk-secret-raw-1234567890}', false);
  assert.equal(badJson.valid, false);
  assert.ok(!String(badJson.errorMessage).includes('sk-secret-raw-1234567890'));

  // Cross-platform gitignore rules & Windows path separators
  const rules = projectAudit.parseGitignoreRules('*.local.md\n!keep.local.md\n', 'packages\\app\\');
  assert.equal(projectAudit.isIgnoredByGitignoreRules('packages/app/CLAUDE.local.md', false, rules), true);
  assert.equal(projectAudit.isIgnoredByGitignoreRules('packages/app/keep.local.md', false, rules), false);
  assert.equal(projectAudit.isIgnoredByGitignoreRules('CLAUDE.local.md', false, rules), false);

  // Remote/UNC paths rejected by MCP collectors
  assert.deepEqual(projectAudit.collectRepoMcpServers('\\\\wsl$\\Ubuntu\\tmp'), []);
  assert.deepEqual(projectAudit.collectRepoMcpServersInChain('\\\\server\\share\\repo'), []);

  // GitHub annotation escaping preserves %0D / %0A / %25 / %3A / %2C
  assert.equal(projectAudit.escapeGithubAnnotationProperty('a%b:c,d\r\ne'), 'a%25b%3Ac%2Cd%0D%0Ae');
  assert.equal(projectAudit.escapeGithubAnnotationMessage('a%b:c,d\r\ne'), 'a%25b:c,d%0D%0Ae');
});
