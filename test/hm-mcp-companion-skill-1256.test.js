// #1256: harness-agnostic companion skill (`skills/hm/SKILL.md`, catalog ID `skill-hm`)
// for using the `hm` MCP server (`hm mcp-server`) and CLI fallback cleanly.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { parseSkillFrontmatter } from '../src/ecosystem/skill-frontmatter.js';
import { findDanglingTier3Links, measureSkillDisclosure } from '../src/ecosystem/skill-tiers.js';
import { lintSkillDisclosure } from '../src/ecosystem/skill-budget.js';
import { loadBundledRegistry, resolveRegistryInstallAction } from '../src/registry.js';
import { resolveCatalogSkillNames } from '../src/skill-install.js';
import { createMcpServer } from '../src/mcp-server.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SKILL_DIR = path.join(REPO_ROOT, 'skills', 'hm');
const SKILL_PATH = path.join(SKILL_DIR, 'SKILL.md');
const PKG_PATH = path.join(REPO_ROOT, 'package.json');
const MCP_DOC_PATH = path.join(REPO_ROOT, 'docs', 'mcp-server.md');

test('#1256: skills/hm/SKILL.md meets frontmatter, budget, harness-agnostic, and disclosure invariants', () => {
  assert.ok(fs.existsSync(SKILL_PATH), 'skills/hm/SKILL.md must exist');
  const raw = fs.readFileSync(SKILL_PATH, 'utf8');
  const fm = parseSkillFrontmatter(raw, 'hm');

  assert.equal(fm.name, 'hm');
  assert.ok(typeof fm.description === 'string' && fm.description.startsWith('Use when '),
    'description must start with "Use when " (trigger-only SDO rule)');
  assert.ok(fm.description.length <= 512,
    `description must be <= 512 chars, got ${fm.description.length}`);

  const disclosure = measureSkillDisclosure(SKILL_PATH, raw);
  assert.ok(disclosure.tier2.lines <= 80,
    `SKILL.md body must be <= 80 lines, got ${disclosure.tier2.lines}`);

  const dangling = findDanglingTier3Links(SKILL_DIR, raw);
  assert.deepEqual(dangling, [], `Expected 0 dangling skill references, got: ${JSON.stringify(dangling)}`);

  const lintItems = lintSkillDisclosure({
    skills: [
      {
        name: fm.name,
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

test('#1256: package.json ships skills/ and catalog/registry.json wires skill-hm cleanly', () => {
  const pkg = JSON.parse(fs.readFileSync(PKG_PATH, 'utf8'));
  assert.ok(Array.isArray(pkg.files) && pkg.files.includes('skills'),
    'package.json "files" must include "skills"');

  const reg = loadBundledRegistry();
  const entry = reg.skills.find((s) => s.id === 'skill-hm');
  assert.ok(entry, 'catalog/registry.json must include skill-hm');
  assert.equal(entry.skillRepo, 'littledog-inds/harness-mgr');
  assert.equal(entry.skillSelector, 'hm');
  assert.deepEqual(entry.skillIds, ['hm']);

  const installAct = resolveRegistryInstallAction(entry, 'skill');
  assert.ok(installAct?.cmd && Array.isArray(installAct.args), 'skill-hm must resolve to an install action');
  assert.ok(installAct.args.includes('https://github.com/littledog-inds/harness-mgr'),
    `Expected canonical GitHub URL in install args: ${JSON.stringify(installAct.args)}`);
  assert.ok(installAct.args.includes('--skill') && installAct.args.includes('hm'),
    `Expected --skill hm selector in install args: ${JSON.stringify(installAct.args)}`);

  assert.deepEqual(resolveCatalogSkillNames(entry), ['hm']);
});

test('#1256: docs/mcp-server.md documents installing the companion skill', () => {
  const doc = fs.readFileSync(MCP_DOC_PATH, 'utf8');
  assert.match(doc, /### Companion skill/);
  assert.match(doc, /hm install skill-hm/);
  assert.match(doc, /littledog-inds\/harness-mgr --skill hm/);
});
