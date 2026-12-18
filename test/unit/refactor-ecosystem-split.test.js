import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import * as ecosystem from '../../src/ecosystem.js';
import * as shared from '../../src/ecosystem/shared.js';
import * as mcp from '../../src/ecosystem/mcp.js';
import * as rules from '../../src/ecosystem/rules.js';
import * as hooks from '../../src/ecosystem/hooks.js';
import * as skills from '../../src/ecosystem/skills.js';
import * as lsps from '../../src/ecosystem/lsps.js';
import * as preview from '../../src/ecosystem/preview.js';
import * as statuslineScan from '../../src/statusline/scan.js';
import { rmTemp } from '../helpers/rm-temp.js';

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
