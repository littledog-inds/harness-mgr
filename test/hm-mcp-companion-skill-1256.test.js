// #1256: harness-agnostic companion skill (`skills/hm/SKILL.md`, catalog ID `skill-hm`)
// for using the `hm` MCP server (`hm mcp-server`) and CLI fallback cleanly.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { measureSkillDisclosure } from '../src/ecosystem/skill-tiers.js';
import { lintSkillDisclosure } from '../src/ecosystem/skill-budget.js';
import { createMcpServer } from '../src/mcp-server.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SKILL_DIR = path.join(REPO_ROOT, 'skills', 'hm');
const SKILL_PATH = path.join(SKILL_DIR, 'SKILL.md');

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
