// #1256: harness-agnostic companion skill (`skills/hm/SKILL.md`, catalog ID `skill-hm`)
// for using the `hm` MCP server (`hm mcp-server`) and CLI fallback cleanly.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { measureSkillDisclosure } from '../../src/ecosystem/skill-tiers.js';
import { lintSkillDisclosure } from '../../src/ecosystem/skill-budget.js';
import { loadBundledRegistry, resolveRegistryInstallAction } from '../../src/registry.js';
import { buildDiscoverCatalog } from '../../src/discover.js';
import { resolveCatalogSkillNames, runSkillHarnessLink } from '../../src/skill-install.js';
import { runUninstall } from '../../src/uninstall.js';
import { createMcpServer } from '../../src/mcp-server.js';
import { rmTemp } from '../helpers/rm-temp.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const SKILL_DIR = path.join(REPO_ROOT, 'skills', 'hm');
const SKILL_PATH = path.join(SKILL_DIR, 'SKILL.md');
const PKG_PATH = path.join(REPO_ROOT, 'package.json');
const MCP_DOC_PATH = path.join(REPO_ROOT, 'docs', 'mcp-server.md');

test('#1256: skills/hm/SKILL.md meets frontmatter, budget, harness-agnostic, and disclosure invariants', () => {
  assert.ok(fs.existsSync(SKILL_PATH), 'skills/hm/SKILL.md must exist');
  const raw = fs.readFileSync(SKILL_PATH, 'utf8');
  const disclosure = measureSkillDisclosure({ text: raw, skillRealDir: SKILL_DIR });
  const { name, description } = disclosure;

  assert.ok(disclosure.hasFrontmatter);
  assert.equal(name, 'hm');
  assert.ok(description.startsWith('Use when '),
    'description must start with "Use when " (trigger-only SDO rule)');
  assert.ok(description.length <= 512,
    `description must be <= 512 chars, got ${description.length}`);

  assert.ok(disclosure.tier2.lines > 0, 'SKILL.md body must not be empty');
  assert.ok(disclosure.tier2.lines <= 80,
    `SKILL.md body must be <= 80 lines, got ${disclosure.tier2.lines}`);

  assert.deepEqual(disclosure.danglingReferences, []);

  const lintItems = lintSkillDisclosure({
    skills: [
      {
        name,
        id: 'hm',
        scope: 'universal',
        path: SKILL_PATH,
        disclosure,
      },
    ],
  });
  assert.deepEqual(lintItems, [], `Expected 0 skill-budget/disclosure findings, got: ${JSON.stringify(lintItems)}`);

  // Verify every registered MCP tool (both read-only and --allow-write) is covered in the skill
  const allTools = createMcpServer({ allowWrite: true }).getTools().map((t) => t.name);
  for (const tool of allTools) {
    assert.ok(raw.includes(`\`${tool}\``), `skills/hm/SKILL.md must reference MCP tool \`${tool}\``);
  }
  // Harness-agnostic: provides CLI --json fallback and multi-harness registration steps
  assert.match(raw, /--json/, 'skills/hm/SKILL.md must document CLI --json fallback for non-MCP harnesses');
  assert.match(raw, /Registering `hm mcp-server`/, 'skills/hm/SKILL.md must guide registering hm mcp-server in any harness');
  assert.match(raw, /hm backup create/, 'skills/hm/SKILL.md must require backup before config edits');
});

test('#1256: package.json ships the hm skill and catalog/registry.json wires skill-hm cleanly', () => {
  const pkg = JSON.parse(fs.readFileSync(PKG_PATH, 'utf8'));
  assert.ok(Array.isArray(pkg.files) && pkg.files.includes('skills/hm/SKILL.md'));

  const reg = loadBundledRegistry();
  const entry = reg.skills.find((s) => s.id === 'skill-hm');
  assert.ok(entry, 'catalog/registry.json must include skill-hm');
  assert.equal(entry.skillRepo, 'littledog-inds/harness-mgr');
  assert.equal(entry.skillSelector, 'hm');
  assert.deepEqual(entry.skillIds, ['hm']);

  const installAct = resolveRegistryInstallAction(entry, 'skill');
  assert.equal(installAct.cmd, 'npx');
  assert.deepEqual(installAct.args, [
    '--yes', '--package=skills', 'skills', 'add', 'https://github.com/littledog-inds/harness-mgr',
    '--skill', 'hm', '-g', '-y',
  ]);

  assert.deepEqual(resolveCatalogSkillNames(entry), ['hm']);
});

test('#1256: Discover links skill-hm and uninstall backs up the skill before removal', async (t) => {
  const homeDir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'hm-1256-')));
  t.after(() => rmTemp(homeDir));
  const canonical = path.join(homeDir, '.agents', 'skills', 'hm');
  const link = path.join(homeDir, '.claude', 'skills', 'hm');
  fs.mkdirSync(canonical, { recursive: true });
  fs.copyFileSync(SKILL_PATH, path.join(canonical, 'SKILL.md'));
  fs.mkdirSync(path.join(homeDir, '.claude'));

  const { skills } = loadBundledRegistry();
  const catalog = buildDiscoverCatalog({ harnesses: [], ecosystem: {} }, { registry: { skills } });
  const entry = catalog.find((item) => item.id === 'skill-hm');
  assert.equal(entry?.discoverKind, 'skill');
  const linked = await runSkillHarnessLink(entry, ['claude'], { homeDir });
  assert.equal(linked.ok, true);
  assert.equal(fs.realpathSync.native(link), fs.realpathSync.native(canonical));

  const removed = await runUninstall(entry, undefined, {
    homeDir,
    snapshot: async (paths) => {
      assert.ok(paths.includes(canonical));
      assert.ok(fs.lstatSync(link).isSymbolicLink());
      assert.ok(fs.existsSync(path.join(canonical, 'SKILL.md')));
      return 'snapshot-1256';
    },
  });
  assert.equal(removed.ok, true, removed.error);
  assert.equal(removed.backupId, 'snapshot-1256');
  assert.equal(fs.lstatSync(link, { throwIfNoEntry: false }), undefined);
  assert.equal(fs.existsSync(canonical), false);
});

test('#1256: both setup guides report the default MCP tool count', () => {
  const count = createMcpServer().getTools().length;
  for (const file of [SKILL_PATH, MCP_DOC_PATH]) {
    const guide = fs.readFileSync(file, 'utf8');
    const match = guide.match(/`tools\/list`[^\n]*?\b(\d+) read-only tools\b/);
    assert.equal(match?.[1], String(count), file);
  }
});

test('#1256: docs/mcp-server.md documents installing the companion skill', () => {
  const doc = fs.readFileSync(MCP_DOC_PATH, 'utf8');
  assert.match(doc, /### Companion skill/);
  assert.match(doc, /hm install skill-hm/);
  assert.match(doc, /littledog-inds\/harness-mgr --skill hm/);
});
