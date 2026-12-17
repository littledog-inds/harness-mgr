import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { auditRulesBudget } from '../../src/ecosystem/rules.js';
import { buildDuplicateParagraphFinding } from '../../src/doctor/duplicate-paragraph.js';
import { runDoctorDiagnostics } from '../../src/doctor.js';
import {
  applyDoctorFix,
  getItemFixTier,
  isItemAutoFixable,
  planDoctorFix,
  planDoctorFixes,
} from '../../src/doctor-fixers.js';
import { buildManualGuidanceModal } from '../../src/tui/actions/doctor-fixes.js';
import { buildDoctorInspectorPanel } from '../../src/tui/doctor.js';
import { stripAnsi } from '../../src/ansi.js';
import { rmTemp } from '../helpers/rm-temp.js';

const PARA = 'Always run the full test suite before you commit any change to this repository.';
const LEAD_IN = 'Never perform any of the following destructive operations in this repository:';

function sandbox(t, { cwdInHome = false } = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hm-dup736-')));
  t.after(() => rmTemp(root));
  const home = path.join(root, 'home');
  const cwd = cwdInHome ? home : path.join(root, 'work', 'repo');
  fs.mkdirSync(home, { recursive: true });
  if (!cwdInHome) fs.mkdirSync(path.join(cwd, '.git'), { recursive: true });
  const configDir = path.join(root, 'config');
  const opts = { cwd, homeDir: home, configDir };
  const at = (rel) => (rel.startsWith('~/') ? path.join(home, rel.slice(2)) : path.join(cwd, rel));
  const write = (rel, text) => {
    fs.mkdirSync(path.dirname(at(rel)), { recursive: true });
    fs.writeFileSync(at(rel), text);
  };
  const read = (rel) => fs.readFileSync(at(rel), 'utf8');
  const dups = () => auditRulesBudget({ homeDir: home, cwd }).duplicateParagraphs;
  const items = () =>
    runDoctorDiagnostics({ harnesses: [], homeDir: home, cwd, pathEnv: '', env: {} }).items.filter((it) =>
      it.key.startsWith('instruction-hygiene:duplicate-paragraph:')
    );
  const toItem = (dup) => ({
    ...buildDuplicateParagraphFinding(dup),
    key: `instruction-hygiene:duplicate-paragraph:${dup.hash}`,
    kind: 'instruction-hygiene',
    path: dup.files[0],
  });
  return { root, home, cwd, opts, at, write, read, dups, items, toItem };
}

// ── Cross-harness global suppression & honest fix tiers ─────────────────────

test('#736: global files across 4 harnesses (including ~/.cursor/rules/*.mdc when cwd === home) emit zero Doctor findings', (t) => {
  const sb = sandbox(t, { cwdInHome: true });
  sb.write('~/.claude/CLAUDE.md', `${PARA}\n`);
  sb.write('~/.codex/AGENTS.md', `${PARA}\n`);
  sb.write('~/.gemini/GEMINI.md', `${PARA}\n`);
  sb.write('~/.cursor/rules/shared.mdc', `---\ndescription: Shared\nalwaysApply: true\n---\n\n${PARA}\n`);

  const [dup] = sb.dups();
  assert.ok(dup, 'auditRulesBudget still tracks cross-harness duplicates');
  assert.equal(dup.classification, 'maintenance-duplicate');
  assert.equal(dup.globalOnly, true);
  assert.equal(dup.crossScope, false);
  assert.deepEqual([...dup.consumers].sort(), ['claude', 'codex', 'cursor', 'gemini']);

  assert.deepEqual(sb.items(), [], 'Doctor must not emit false positives for independent global harness files');

  const bin = fileURLToPath(new URL('../../bin/hm.js', import.meta.url));
  const res = spawnSync(process.execPath, [bin, 'doctor', '--fix', 'instruction-hygiene', '--dry-run', '--json'], {
    cwd: sb.cwd,
    encoding: 'utf8',
    env: { ...process.env, HOME: sb.home, USERPROFILE: sb.home, CODEX_HOME: '', HM_CONFIG_DIR: sb.opts.configDir },
  });
  assert.equal(res.status, 0, res.stderr || res.stdout);
  const json = JSON.parse(res.stdout);
  assert.equal((json.planned || []).length, 0);
  assert.equal((json.skipped || []).filter((s) => String(s.key || '').includes('duplicate-paragraph')).length, 0);
});

test('#736: global @import (~/.claude/guide.md) vs ~/.codex/AGENTS.md is globalOnly, not crossScope, and emits zero Doctor findings', async (t) => {
  const sb = sandbox(t);
  sb.write('~/.claude/CLAUDE.md', '@guide.md\n');
  sb.write('~/.claude/guide.md', `${PARA}\n`);
  sb.write('~/.codex/AGENTS.md', `${PARA}\n`);

  const [dup] = sb.dups();
  assert.ok(dup);
  assert.equal(dup.classification, 'maintenance-duplicate');
  assert.equal(dup.globalOnly, true);
  assert.equal(dup.crossScope, false);
  assert.deepEqual(sb.items(), []);

  const item = sb.toItem(dup);
  assert.equal(getItemFixTier(item), 'manual-guided');
  assert.equal(isItemAutoFixable(item), false);
  const plan = await planDoctorFix(item, sb.opts);
  assert.equal(plan.status, 'skipped');
  assert.match(plan.manualGuidance, /Global files for different harnesses/);
});

test('#736: global file + its own @import repeating a paragraph is double-load (warn) with honest manual-guided tier', async (t) => {
  const sb = sandbox(t);
  sb.write('~/.claude/CLAUDE.md', `@guide.md\n\n${PARA}\n`);
  sb.write('~/.claude/guide.md', `${PARA}\n`);

  const [item] = sb.items();
  assert.ok(item, 'same-harness global double-load must still be reported');
  assert.equal(item.severity, 'warn');
  assert.equal(item.duplicateParagraph.classification, 'double-load');
  assert.equal(getItemFixTier(item), 'manual-guided');
  assert.equal(isItemAutoFixable(item), false);

  const bundle = await planDoctorFixes({ items: [item] }, sb.opts);
  assert.equal(bundle.tier2.length, 0);
  assert.equal(bundle.skipped.length, 1);
  assert.equal(bundle.skipped[0].fixTier, 'manual-guided');
});

test('#736: non-shim cross-harness workspace duplicates (.github/copilot-instructions.md + .windsurfrules) are suppressed in Doctor and manual-guided', (t) => {
  const sb = sandbox(t);
  sb.write('.github/copilot-instructions.md', `${PARA}\n`);
  sb.write('.windsurfrules', `${PARA}\n`);

  const [dup] = sb.dups();
  assert.ok(dup);
  assert.equal(dup.classification, 'maintenance-duplicate');
  assert.deepEqual(sb.items(), []);

  const item = sb.toItem(dup);
  assert.equal(getItemFixTier(item), 'manual-guided');
  assert.equal(isItemAutoFixable(item), false);
});

test('#736: separated same-file repeats are reported as warn but classified manual-guided without [f] dedupe hint', async (t) => {
  const sb = sandbox(t);
  sb.write('AGENTS.md', `${PARA}\n\n## Section\n\n${PARA}\n`);

  const [item] = sb.items();
  assert.ok(item);
  assert.equal(item.severity, 'warn');
  assert.equal(item.duplicateParagraph.hasAdjacentRepeat, false);
  assert.equal(getItemFixTier(item), 'manual-guided');
  assert.equal(isItemAutoFixable(item), false);

  const out = stripAnsi([buildDoctorInspectorPanel({}, item, 100, 40)].flat().join('\n'));
  assert.doesNotMatch(out, /dedupe \(diff\)/);
});

// ── Global + project dupStrip safety ────────────────────────────────────────

test('#736: global + project CLI --fix --yes strips project copy and leaves global ~/.claude/CLAUDE.md untouched', (t) => {
  const sb = sandbox(t);
  sb.write('~/.claude/CLAUDE.md', `${PARA}\n\nGlobal rule.\n`);
  sb.write('CLAUDE.md', `${PARA}\n\nProject rule.\n`);

  const bin = fileURLToPath(new URL('../../bin/hm.js', import.meta.url));
  const res = spawnSync(process.execPath, [bin, 'doctor', '--fix', 'instruction-hygiene', '--yes', '--json'], {
    cwd: sb.cwd,
    encoding: 'utf8',
    env: { ...process.env, HOME: sb.home, USERPROFILE: sb.home, CODEX_HOME: '', HM_CONFIG_DIR: sb.opts.configDir },
  });
  assert.equal(res.status, 0, res.stderr || res.stdout);
  assert.equal(sb.read('~/.claude/CLAUDE.md'), `${PARA}\n\nGlobal rule.\n`);
  assert.equal(sb.read('CLAUDE.md'), 'Project rule.\n');
});

test('#736: global @import + project copy strips project copy by default and preserves global import', async (t) => {
  const sb = sandbox(t);
  sb.write('~/.claude/CLAUDE.md', '@guide.md\n');
  sb.write('~/.claude/guide.md', `${PARA}\n\nGlobal guide.\n`);
  sb.write('CLAUDE.md', `${PARA}\n\nProject note.\n`);

  const [item] = sb.items();
  assert.ok(item);
  assert.equal(item.duplicateParagraph.classification, 'double-load');
  assert.equal(item.duplicateParagraph.crossScope, true);
  assert.equal(getItemFixTier(item), 'confirm-with-diff');

  const plan = await planDoctorFix(item, sb.opts);
  assert.equal(plan.status, 'planned', plan.reason);
  const applied = await applyDoctorFix(plan, sb.opts);
  assert.equal(applied.status, 'applied', applied.error);
  assert.equal(sb.read('~/.claude/guide.md'), `${PARA}\n\nGlobal guide.\n`);
  assert.equal(sb.read('CLAUDE.md'), 'Project note.\n');
});

test('#736: when cwd === home, global ~/.claude/CLAUDE.md is never converted into a ../AGENTS.md shim', async (t) => {
  const sb = sandbox(t, { cwdInHome: true });
  sb.write('~/.claude/CLAUDE.md', `${PARA}\n`);
  sb.write('~/AGENTS.md', `${PARA}\n`);

  const [dup] = sb.dups();
  assert.ok(dup);
  const plan = await planDoctorFix(sb.toItem(dup), sb.opts);
  assert.equal(plan.status, 'skipped');
  assert.equal(sb.read('~/.claude/CLAUDE.md'), `${PARA}\n`);
});

// ── Orphaned heading cleanup ────────────────────────────────────────────────

test('#736: shim conversion prunes headings emptied by paragraph removal (single, nested, setext) while keeping pre-existing empty and non-empty headings', async (t) => {
  // Single heading
  const s1 = sandbox(t);
  s1.write('CLAUDE.md', `# Claude\n\n${PARA}\n`);
  s1.write('AGENTS.md', `${PARA}\n`);
  let plan = await planDoctorFix(s1.items()[0], s1.opts);
  assert.equal((await applyDoctorFix(plan, s1.opts)).status, 'applied');
  assert.equal(s1.read('CLAUDE.md'), '@AGENTS.md\n');

  // Nested parent + child emptied -> both pruned
  const s2 = sandbox(t);
  s2.write('CLAUDE.md', `# Rules\n\n## Testing\n\n${PARA}\n`);
  s2.write('AGENTS.md', `${PARA}\n`);
  plan = await planDoctorFix(s2.items()[0], s2.opts);
  assert.equal((await applyDoctorFix(plan, s2.opts)).status, 'applied');
  assert.equal(s2.read('CLAUDE.md'), '@AGENTS.md\n');

  // Nested parent kept when sibling section has unique content; pre-existing empty heading untouched
  const s3 = sandbox(t);
  s3.write('CLAUDE.md', `## PreEmpty\n\n# Rules\n\n## Testing\n\n${PARA}\n\n## Style\n\nKeep code clean.\n`);
  s3.write('AGENTS.md', `${PARA}\n`);
  plan = await planDoctorFix(s3.items()[0], s3.opts);
  assert.equal((await applyDoctorFix(plan, s3.opts)).status, 'applied');
  assert.equal(s3.read('CLAUDE.md'), '@AGENTS.md\n\n## PreEmpty\n\n# Rules\n\n## Style\n\nKeep code clean.\n');

  // Setext heading pruned cleanly
  const s4 = sandbox(t);
  s4.write('CLAUDE.md', `Rules\n=====\n\n${PARA}\n`);
  s4.write('AGENTS.md', `${PARA}\n`);
  plan = await planDoctorFix(s4.items()[0], s4.opts);
  assert.equal((await applyDoctorFix(plan, s4.opts)).status, 'applied');
  assert.equal(s4.read('CLAUDE.md'), '@AGENTS.md\n');

  // CRLF + BOM + frontmatter + orphaned heading + fenced # comment kept intact
  const s5 = sandbox(t);
  s5.write(
    'CLAUDE.md',
    `\uFEFF---\r\nname: test\r\n---\r\n\r\n## Shared\r\n\r\n${PARA}\r\n\r\n## Code\r\n\r\n\`\`\`bash\r\n# Not a heading\r\necho ok\r\n\`\`\`\r\n`
  );
  s5.write('AGENTS.md', `${PARA}\r\n`);
  plan = await planDoctorFix(s5.items()[0], s5.opts);
  assert.equal((await applyDoctorFix(plan, s5.opts)).status, 'applied');
  assert.equal(
    s5.read('CLAUDE.md'),
    '\uFEFF---\r\nname: test\r\n---\r\n@AGENTS.md\r\n\r\n## Code\r\n\r\n```bash\r\n# Not a heading\r\necho ok\r\n```\r\n'
  );
});

// ── Orphaned list / lead-in guard ───────────────────────────────────────────

test('#736: refuses to strip lead-in paragraphs before lists/blocks or leave orphaned lists on shim conversion', async (t) => {
  // Lead-in ending with ':' before a list (even when @AGENTS.md already present)
  const s1 = sandbox(t);
  const claude1 = `@AGENTS.md\n\n${LEAD_IN}\n\n- Force push to main\n- Drop production tables\n`;
  s1.write('CLAUDE.md', claude1);
  s1.write('AGENTS.md', `${LEAD_IN}\n`);
  const p1 = await planDoctorFix(s1.items()[0], s1.opts);
  assert.equal(p1.status, 'skipped');
  assert.match(p1.reason, /orphaned block/);
  assert.equal(s1.read('CLAUDE.md'), claude1);

  // Paragraph immediately preceding a bullet list during shim conversion (even without ':')
  const s2 = sandbox(t);
  const claude2 = `${PARA}\n\n- Step 1\n- Step 2\n`;
  s2.write('CLAUDE.md', claude2);
  s2.write('AGENTS.md', `${PARA}\n`);
  const p2 = await planDoctorFix(s2.items()[0], s2.opts);
  assert.equal(p2.status, 'skipped');
  assert.match(p2.reason, /orphaned block/);
  assert.equal(s2.read('CLAUDE.md'), claude2);

  // Lead-in ending with ':' in global + project strip
  const s3 = sandbox(t);
  const proj3 = `${LEAD_IN}\n\n- Never commit secrets\n`;
  s3.write('~/.claude/CLAUDE.md', `${LEAD_IN}\n`);
  s3.write('CLAUDE.md', proj3);
  const p3 = await planDoctorFix(s3.items()[0], s3.opts);
  assert.equal(p3.status, 'skipped');
  assert.match(p3.reason, /orphaned block/);
  assert.equal(s3.read('CLAUDE.md'), proj3);
});

// ── @import cycle prevention ────────────────────────────────────────────────

test('#736: shim conversion refuses when AGENTS.md directly or transitively imports CLAUDE.md or GEMINI.md', async (t) => {
  // Direct cycle: AGENTS.md -> @CLAUDE.md
  const s1 = sandbox(t);
  s1.write('AGENTS.md', `@CLAUDE.md\n\n${PARA}\n`);
  s1.write('CLAUDE.md', `${PARA}\n`);
  const p1 = await planDoctorFix(s1.items()[0], s1.opts);
  assert.equal(p1.status, 'skipped');
  assert.match(p1.reason, /@import cycle/);
  assert.equal(s1.read('CLAUDE.md'), `${PARA}\n`);

  // Transitive cycle: AGENTS.md -> @shared.md -> @GEMINI.md
  const s2 = sandbox(t);
  s2.write('AGENTS.md', `@shared.md\n\n${PARA}\n`);
  s2.write('shared.md', '@GEMINI.md\n');
  s2.write('GEMINI.md', `${PARA}\n`);
  const p2 = await planDoctorFix(s2.items()[0], s2.opts);
  assert.equal(p2.status, 'skipped');
  assert.match(p2.reason, /@import cycle/);
  assert.equal(s2.read('GEMINI.md'), `${PARA}\n`);

  // Fail-closed when @import chain exceeds hop bound
  const s3 = sandbox(t);
  s3.write('AGENTS.md', `@chain-0.md\n\n${PARA}\n`);
  for (let i = 0; i < 18; i++) {
    s3.write(`chain-${i}.md`, `@chain-${i + 1}.md\n`);
  }
  s3.write('chain-18.md', '@CLAUDE.md\n');
  s3.write('CLAUDE.md', `${PARA}\n`);
  const p3 = await planDoctorFix(s3.items()[0], s3.opts);
  assert.equal(p3.status, 'skipped');
  assert.match(p3.reason, /deep or large @import graph/);
  assert.equal(s3.read('CLAUDE.md'), `${PARA}\n`);
});

// ── TUI Manual Guidance modal deduplication & subtitle ──────────────────────

test('#736: buildManualGuidanceModal deduplicates identical reason/manualGuidance and sets accurate subtitle', () => {
  const msg =
    'Global files for different harnesses each load one copy. Codex has no @import and global GEMINI.md rejects external imports.';
  const modal = buildManualGuidanceModal(
    { kind: 'instruction-hygiene', title: 'Duplicate instruction paragraph (~103 tokens) across 3 files' },
    { status: 'skipped', reason: msg, manualGuidance: msg }
  );
  assert.equal(modal.title, 'Manual Guidance · Duplicate instruction paragraph (~103 tokens) across 3 files');
  assert.equal(modal.subtitle, 'Manual review guidance');
  assert.deepEqual(modal.lines, [msg]);

  // Distinct reason + manualGuidance both kept with separator
  const distinct = buildManualGuidanceModal(
    { kind: 'auth-perms', title: 'Permissions' },
    { status: 'skipped', reason: 'Skipped on Windows', manualGuidance: 'Run chmod 0600 ~/.config/file' }
  );
  assert.equal(distinct.subtitle, 'Non-destructive POSIX guidance');
  assert.deepEqual(distinct.lines, ['Skipped on Windows', '', 'Run chmod 0600 ~/.config/file']);

  // hm-shadowed preserves its subtitle
  const hmModal = buildManualGuidanceModal(
    { kind: 'hm-shadowed', title: 'Shadowed hm' },
    { status: 'skipped', reason: 'Manual', manualGuidance: 'Uninstall extra copy' }
  );
  assert.equal(hmModal.subtitle, 'Manual cleanup instructions');
});
