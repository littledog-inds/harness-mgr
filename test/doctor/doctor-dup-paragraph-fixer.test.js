import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { auditRulesBudget } from '../../src/ecosystem/rules.js';
import { scanProseParagraphs } from '../../src/ecosystem/rules-paragraphs.js';
import { buildDuplicateParagraphFinding } from '../../src/doctor/duplicate-paragraph.js';
import { runDoctorDiagnostics } from '../../src/doctor.js';
import {
  applyDoctorFix,
  getItemFixTier,
  isItemAutoFixable,
  planDoctorFix,
  planDoctorFixes,
} from '../../src/doctor-fixers.js';
import { buildDoctorInspectorPanel } from '../../src/tui/doctor.js';
import { stripAnsi } from '../../src/ansi.js';
import { rmTemp } from '../helpers/rm-temp.js';

const PARA = 'Always run the full test suite before you commit any change to this repository.';
const PARA2 = 'Never force push to the main branch without explicit approval from a maintainer.';

function sandbox(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hm-dup459-')));
  t.after(() => rmTemp(root));
  const home = path.join(root, 'home');
  const cwd = path.join(root, 'work', 'repo');
  fs.mkdirSync(path.join(cwd, '.git'), { recursive: true });
  fs.mkdirSync(home, { recursive: true });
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
  /** Plan + apply the first finding; returns the applied result. */
  const fix = async (extra = {}) => {
    const plan = await planDoctorFix(items()[0], { ...opts, ...extra });
    assert.equal(plan.status, 'planned', plan.reason || plan.error);
    const res = await applyDoctorFix(plan, { ...opts, ...extra });
    assert.equal(res.status, 'applied', res.error);
    assert.ok(res.backupId, 'pre-mutation backup id');
    return { plan, res };
  };
  return { root, home, cwd, opts, at, write, read, dups, items, fix };
}

// ── Classification ──────────────────────────────────────────────────────────

test('workspace CLAUDE.md + AGENTS.md without import is a maintenance duplicate (info)', (t) => {
  const sb = sandbox(t);
  sb.write('CLAUDE.md', `# Claude\n\n${PARA}\n`);
  sb.write('AGENTS.md', `# Agents\n\n${PARA}\n`);
  const [dup] = sb.dups();
  assert.equal(dup.classification, 'maintenance-duplicate');
  assert.deepEqual([...dup.consumers].sort(), ['claude', 'codex']);
  assert.equal(dup.sameFile, false);
  assert.deepEqual(
    dup.occurrences.map((o) => [path.basename(o.path), o.lineStart, o.lineEnd, o.harnessIds]),
    [
      ['CLAUDE.md', 3, 3, ['claude']],
      ['AGENTS.md', 3, 3, ['codex']],
    ]
  );
  const [item] = sb.items();
  assert.equal(item.severity, 'info');
  assert.equal(item.duplicateParagraph.hash, dup.hash);
  assert.equal(getItemFixTier(item), 'confirm-with-diff');
  assert.equal(isItemAutoFixable(item), true);
});

test('import, global+project, and same-file duplicates are double-load (warn)', (t) => {
  const sb = sandbox(t);
  sb.write('CLAUDE.md', `@AGENTS.md\n\n${PARA}\n`);
  sb.write('AGENTS.md', `${PARA}\n`);
  assert.equal(sb.dups()[0].classification, 'double-load');
  assert.equal(sb.items()[0].severity, 'warn');

  const g = sandbox(t);
  g.write('~/.codex/AGENTS.md', `${PARA}\n`);
  g.write('AGENTS.md', `${PARA}\n`);
  assert.equal(g.dups()[0].classification, 'double-load');

  const s = sandbox(t);
  s.write('AGENTS.md', `${PARA}\n\n${PARA}\n`);
  const [dup] = s.dups();
  assert.equal(dup.classification, 'double-load');
  assert.equal(dup.sameFile, true);
  assert.equal(dup.files.length, 1);
  assert.equal(dup.occurrences.length, 2);
});

test('global files for three different harnesses are a maintenance duplicate', (t) => {
  const sb = sandbox(t);
  for (const f of ['~/.claude/CLAUDE.md', '~/.codex/AGENTS.md', '~/.gemini/GEMINI.md']) sb.write(f, `${PARA}\n`);
  const [dup] = sb.dups();
  assert.equal(dup.classification, 'maintenance-duplicate');
  assert.deepEqual([...dup.consumers].sort(), ['claude', 'codex', 'gemini']);
});

// ── Markdown structure protection ───────────────────────────────────────────

test('scanner ignores code, tables, lists, quotes, frontmatter, comments and managed regions', () => {
  const protectedText = [
    '---',
    `description: ${PARA}`,
    '---',
    '```',
    PARA,
    '',
    PARA,
    '```',
    '',
    `    ${PARA}`,
    '',
    `- ${PARA}`,
    '',
    `  ${PARA}`,
    '',
    `> ${PARA}`,
    '',
    `| ${PARA} |`,
    '| --- |',
    '',
    '<!--',
    PARA,
    '-->',
    '',
    '<!-- hm-managed: start -->',
    PARA,
    '<!-- hm-managed: end -->',
    '',
    `## ${PARA}`,
    '',
  ].join('\n');
  assert.deepEqual(scanProseParagraphs(protectedText), []);
  assert.deepEqual(scanProseParagraphs(`<!-- hm-managed: source=AGENTS.md -->\n\n${PARA}\n`), []);
  const [p] = scanProseParagraphs(`﻿# H\r\n\r\n${PARA}\r\n`);
  assert.equal(p.raw, PARA);
  assert.equal(p.lineStart, 3);
  assert.equal(p.byteEnd - p.byteStart, PARA.length + 2);
});

test('fixer leaves protected copies untouched', async (t) => {
  const sb = sandbox(t);
  const keep = `\`\`\`\n${PARA}\n\`\`\`\n\n- ${PARA}\n\n> ${PARA}\n`;
  sb.write('CLAUDE.md', `@AGENTS.md\n\n${PARA}\n\n${keep}`);
  sb.write('AGENTS.md', `${PARA}\n`);
  await sb.fix();
  assert.equal(sb.read('CLAUDE.md'), `@AGENTS.md\n\n${keep}`);
});

// ── Workspace CLAUDE.md / GEMINI.md + AGENTS.md ─────────────────────────────

test('CLAUDE.md that imports AGENTS.md: strips only the redundant paragraph; idempotent; backed up', async (t) => {
  const sb = sandbox(t);
  const original = `@AGENTS.md\n\n${PARA}\n\nClaude only: prefer the Task tool for broad searches.\n`;
  sb.write('CLAUDE.md', original);
  sb.write('AGENTS.md', `${PARA}\n`);
  const item = sb.items()[0];
  const { plan } = await sb.fix();
  assert.match(plan.diffText, /^-Always run the full test suite/m);
  assert.match(plan.summary, /claude 2 -> 1/);
  assert.equal(sb.read('CLAUDE.md'), '@AGENTS.md\n\nClaude only: prefer the Task tool for broad searches.\n');
  assert.equal(sb.read('AGENTS.md'), `${PARA}\n`);
  assert.deepEqual(sb.items(), []);
  assert.equal((await planDoctorFix(item, sb.opts)).status, 'noop');
});

test('CLAUDE.md without import becomes a thin shim, keeping unique sections', async (t) => {
  const sb = sandbox(t);
  sb.write('CLAUDE.md', `${PARA}\n\n${PARA2}\n\n## Claude\n\nUse plan mode for any change that touches more than three files.\n`);
  sb.write('AGENTS.md', `${PARA}\n\n${PARA2}\n`);
  const bundle = await planDoctorFixes({ items: sb.items() }, sb.opts);
  assert.equal(bundle.tier2.length, 1, 'both findings combine into one plan');
  assert.equal((await applyDoctorFix(bundle.tier2[0], sb.opts)).status, 'applied');
  assert.equal(
    sb.read('CLAUDE.md'),
    '@AGENTS.md\n\n## Claude\n\nUse plan mode for any change that touches more than three files.\n'
  );
  assert.deepEqual(sb.items(), []);
});

test('GEMINI.md consolidates to @./AGENTS.md, or strips when it already imports', async (t) => {
  const sb = sandbox(t);
  sb.write('GEMINI.md', `${PARA}\n`);
  sb.write('AGENTS.md', `${PARA}\n`);
  await sb.fix();
  assert.equal(sb.read('GEMINI.md'), '@./AGENTS.md\n');

  sb.write('GEMINI.md', `@./AGENTS.md\n\n${PARA}\n\nGemini only note.\n`);
  await sb.fix();
  assert.equal(sb.read('GEMINI.md'), '@./AGENTS.md\n\nGemini only note.\n');
});

test('GEMINI.md is not pointed at an AGENTS.md that resolves outside the project', { skip: process.platform === 'win32' }, async (t) => {
  const sb = sandbox(t);
  const outside = path.join(sb.home, 'shared.md');
  fs.writeFileSync(outside, `${PARA}\n`);
  fs.symlinkSync(outside, sb.at('AGENTS.md'));
  sb.write('GEMINI.md', `${PARA}\n`);
  const [item] = sb.items();
  assert.ok(item);
  const plan = await planDoctorFix(item, sb.opts);
  assert.equal(plan.status, 'skipped');
  assert.equal(sb.read('GEMINI.md'), `${PARA}\n`);
});

test('CRLF, BOM, frontmatter and missing final newline are preserved', async (t) => {
  const sb = sandbox(t);
  sb.write('CLAUDE.md', `﻿---\r\nname: x\r\n---\r\n${PARA}\r\n\r\nUnique Claude line.\r\n`);
  sb.write('AGENTS.md', `${PARA}\r\n`);
  await sb.fix();
  assert.equal(sb.read('CLAUDE.md'), '﻿---\r\nname: x\r\n---\r\n@AGENTS.md\r\n\r\nUnique Claude line.\r\n');

  const n = sandbox(t);
  n.write('CLAUDE.md', `@AGENTS.md\r\n\r\nUnique.\r\n\r\n${PARA}`);
  n.write('AGENTS.md', PARA);
  await n.fix();
  assert.equal(n.read('CLAUDE.md'), '@AGENTS.md\r\n\r\nUnique.');
});

test('apply aborts when a file changed after the preview', async (t) => {
  const sb = sandbox(t);
  sb.write('CLAUDE.md', `@AGENTS.md\n\n${PARA}\n`);
  sb.write('AGENTS.md', `${PARA}\n`);
  const plan = await planDoctorFix(sb.items()[0], sb.opts);
  sb.write('AGENTS.md', 'The shared rule is gone now.\n');
  const res = await applyDoctorFix(plan, sb.opts);
  assert.equal(res.status, 'failed');
  assert.match(res.error, /changed on disk/);
  assert.equal(sb.read('CLAUDE.md'), `@AGENTS.md\n\n${PARA}\n`);
});

test('apply aborts without writing when the backup fails', async (t) => {
  const sb = sandbox(t);
  sb.write('CLAUDE.md', `${PARA}\n`);
  sb.write('AGENTS.md', `${PARA}\n`);
  const plan = await planDoctorFix(sb.items()[0], sb.opts);
  const res = await applyDoctorFix(plan, { ...sb.opts, createBackup: () => ({ ok: false, error: 'disk full' }) });
  assert.equal(res.status, 'failed');
  assert.equal(sb.read('CLAUDE.md'), `${PARA}\n`);
});

// ── Delete CLAUDE.md opt-in ─────────────────────────────────────────────────

test('delete-claude is explicit, version gated, and never drops unique content', async (t) => {
  const sb = sandbox(t);
  sb.write('CLAUDE.md', `${PARA}\n`);
  sb.write('AGENTS.md', `${PARA}\n`);
  const [item] = sb.items();
  const del = { ...sb.opts, dupMode: 'delete-claude' };
  assert.equal((await planDoctorFix(item, del)).status, 'skipped', 'unknown Claude version');
  assert.equal((await planDoctorFix(item, { ...del, claudeVersion: '2.1.200' })).status, 'skipped');

  sb.write('CLAUDE.md', `${PARA}\n\nUnique.\n`);
  assert.match((await planDoctorFix(item, { ...del, claudeVersion: '2.1.300' })).reason, /content that AGENTS\.md does not/);

  sb.write('CLAUDE.md', `${PARA}\n`);
  await sb.fix({ dupMode: 'delete-claude', claudeVersion: '2.1.277' });
  assert.equal(fs.existsSync(sb.at('CLAUDE.md')), false);
});

for (const name of ['CLAUDE.md', 'CLAUDE.local.md']) {
  test(`delete-claude refuses when an ancestor ${name} would suppress AGENTS.md`, async (t) => {
    const sb = sandbox(t);
    sb.write('CLAUDE.md', `${PARA}\n`);
    sb.write('AGENTS.md', `${PARA}\n`);
    fs.writeFileSync(path.join(sb.root, 'work', name), 'ancestor\n');
    const plan = await planDoctorFix(sb.items()[0], { ...sb.opts, dupMode: 'delete-claude', claudeVersion: '2.1.300' });
    assert.equal(plan.status, 'skipped');
    assert.match(plan.reason, /would stop Claude Code/);
    assert.ok(fs.existsSync(sb.at('CLAUDE.md')));
  });
}

test('delete-claude rechecks for an ancestor CLAUDE.md at apply time', async (t) => {
  const sb = sandbox(t);
  sb.write('CLAUDE.md', `${PARA}\n`);
  sb.write('AGENTS.md', `${PARA}\n`);
  const del = { ...sb.opts, dupMode: 'delete-claude', claudeVersion: '2.1.300' };
  const plan = await planDoctorFix(sb.items()[0], del);
  assert.equal(plan.status, 'planned');
  fs.writeFileSync(path.join(sb.root, 'work', 'CLAUDE.md'), 'ancestor\n');
  const res = await applyDoctorFix(plan, del);
  assert.equal(res.status, 'failed');
  assert.match(res.error, /would stop Claude Code/);
  assert.ok(fs.existsSync(sb.at('CLAUDE.md')));
});

test('no manual-review warning when the shim removes separated repeats', async (t) => {
  const sb = sandbox(t);
  sb.write('CLAUDE.md', `${PARA}\n\n## Other\n\n${PARA}\n`);
  sb.write('AGENTS.md', `${PARA}\n`);
  const plan = await planDoctorFix(sb.items()[0], sb.opts);
  assert.equal(plan.status, 'planned');
  assert.ok(!(plan.warnings || []).some((w) => /manual review/.test(w)));
});

// ── Global + project ────────────────────────────────────────────────────────

test('global + project: strips the project copy and preserves global by default (#736)', async (t) => {
  const sb = sandbox(t);
  sb.write('~/.codex/AGENTS.md', `${PARA}\n\nGlobal only.\n`);
  sb.write('AGENTS.md', `${PARA}\n\nProject only.\n`);
  const { plan } = await sb.fix();
  assert.equal(plan.stripChoice, true);
  assert.equal(sb.read('~/.codex/AGENTS.md'), `${PARA}\n\nGlobal only.\n`);
  assert.equal(sb.read('AGENTS.md'), 'Project only.\n');
  assert.deepEqual(sb.items(), []);
});

test('global + project: the global copy can be stripped explicitly', async (t) => {
  const sb = sandbox(t);
  sb.write('~/.claude/CLAUDE.md', `${PARA}\n\nGlobal only.\n`);
  sb.write('CLAUDE.md', `${PARA}\n`);
  const { plan } = await sb.fix({ dupStrip: 'global' });
  assert.ok(plan.warnings.some((w) => /Other projects/.test(w)));
  assert.equal(sb.read('~/.claude/CLAUDE.md'), 'Global only.\n');
  assert.equal(sb.read('CLAUDE.md'), `${PARA}\n`);
});

// ── Global cross-harness ────────────────────────────────────────────────────

const GLOBALS = ['~/.claude/CLAUDE.md', '~/.codex/AGENTS.md', '~/.gemini/GEMINI.md'];

function globalDupItem(sb) {
  const [dup] = sb.dups();
  assert.ok(dup, 'expected auditRulesBudget to record cross-harness duplicate');
  return {
    ...buildDuplicateParagraphFinding(dup),
    key: `instruction-hygiene:duplicate-paragraph:${dup.hash}`,
    kind: 'instruction-hygiene',
    path: dup.files[0],
  };
}

test('global cross-harness: Doctor does not emit false positive; direct fixer refuses with guidance', async (t) => {
  const sb = sandbox(t);
  for (const f of GLOBALS) sb.write(f, `${PARA}\n`);
  assert.deepEqual(sb.items(), [], 'Doctor suppresses cross-harness global maintenance duplicates');
  const item = globalDupItem(sb);
  assert.equal(getItemFixTier(item), 'manual-guided');
  assert.equal(isItemAutoFixable(item), false);
  const plan = await planDoctorFix(item, sb.opts);
  assert.equal(plan.status, 'skipped');
  assert.match(plan.manualGuidance, /rejects external imports/);
  for (const f of GLOBALS) assert.equal(sb.read(f), `${PARA}\n`);
});

test('global cross-harness: opt-in symlink consolidation with Cowork caveat', { skip: process.platform === 'win32' }, async (t) => {
  const sb = sandbox(t);
  for (const f of GLOBALS) sb.write(f, `${PARA}\n`);
  const item = globalDupItem(sb);
  const plan = await planDoctorFix(item, { ...sb.opts, dupMode: 'symlink' });
  assert.equal(plan.status, 'planned', plan.reason || plan.error);
  const res = await applyDoctorFix(plan, { ...sb.opts, dupMode: 'symlink' });
  assert.equal(res.status, 'applied', res.error);
  assert.ok(plan.warnings.some((w) => /Cowork/.test(w)));
  for (const f of ['~/.claude/CLAUDE.md', '~/.gemini/GEMINI.md']) {
    assert.ok(fs.lstatSync(sb.at(f)).isSymbolicLink(), f);
    assert.equal(sb.read(f), `${PARA}\n`);
  }
  assert.equal((await planDoctorFix(item, { ...sb.opts, dupMode: 'symlink' })).status, 'noop');
});

test('global cross-harness: symlink refused on partial overlap or without symlink support', async (t) => {
  const sb = sandbox(t);
  sb.write('~/.claude/CLAUDE.md', `${PARA}\n\nClaude extra.\n`);
  sb.write('~/.codex/AGENTS.md', `${PARA}\n`);
  const partial = await planDoctorFix(globalDupItem(sb), { ...sb.opts, dupMode: 'symlink' });
  assert.equal(partial.status, 'skipped');
  assert.match(partial.reason, /Partial overlap/);

  sb.write('~/.claude/CLAUDE.md', `${PARA}\n`);
  const denied = await planDoctorFix(globalDupItem(sb), {
    ...sb.opts,
    dupMode: 'symlink',
    symlinkSync: () => {
      throw Object.assign(new Error('EPERM'), { code: 'EPERM' });
    },
  });
  assert.equal(denied.status, 'skipped');
  assert.match(denied.reason, /cannot create file symlinks/);
});

// ── Same file ───────────────────────────────────────────────────────────────

test('same-file adjacent repeat: keeps the first occurrence', async (t) => {
  const sb = sandbox(t);
  sb.write('AGENTS.md', `# H\n\n${PARA}\n\n${PARA}\n\n${PARA}\n\nTail.\n`);
  await sb.fix();
  assert.equal(sb.read('AGENTS.md'), `# H\n\n${PARA}\n\nTail.\n`);
  assert.deepEqual(sb.items(), []);
});

for (const [label, between] of [
  ['another heading', '\n\n## Other\n\n'],
  ['a code block', '\n\n```\nx\n```\n\n'],
  ['short prose', '\n\nShort.\n\n'],
]) {
  test(`same-file repeat separated by ${label} is left for manual review`, async (t) => {
    const sb = sandbox(t);
    const text = `${PARA}${between}${PARA}\n`;
    sb.write('AGENTS.md', text);
    const plan = await planDoctorFix(sb.items()[0], sb.opts);
    assert.equal(plan.status, 'skipped');
    assert.match(plan.reason, /manual review/);
    assert.equal(sb.read('AGENTS.md'), text);
  });
}

// ── Inspector ───────────────────────────────────────────────────────────────

test('Doctor Inspector shows preview, classification, harnesses and file:line', (t) => {
  const sb = sandbox(t);
  sb.write('CLAUDE.md', `${PARA}\n`);
  sb.write('AGENTS.md', `# A\n\n${PARA}\n`);
  const out = stripAnsi([buildDoctorInspectorPanel({}, sb.items()[0], 100, 40)].flat().join('\n'));
  assert.match(out, /maintenance-duplicate/);
  assert.match(out, /claude, codex/);
  assert.match(out, /AGENTS\.md:3/);
  assert.match(out, /Always run the full test suite/);
});

// ── CLI integration ─────────────────────────────────────────────────────────

test('hm doctor --fix instruction-hygiene --yes applies once, then is a no-op', (t) => {
  const sb = sandbox(t);
  sb.write('CLAUDE.md', `${PARA}\n`);
  sb.write('AGENTS.md', `${PARA}\n`);
  const bin = fileURLToPath(new URL('../../bin/hm.js', import.meta.url));
  const run = () =>
    spawnSync(process.execPath, [bin, 'doctor', '--fix', 'instruction-hygiene', '--yes', '--json'], {
      cwd: sb.cwd,
      encoding: 'utf8',
      env: { ...process.env, HOME: sb.home, USERPROFILE: sb.home, CODEX_HOME: '', HM_CONFIG_DIR: sb.opts.configDir },
    });
  const first = run();
  assert.equal(first.status, 0, first.stderr || first.stdout);
  assert.equal(sb.read('CLAUDE.md'), '@AGENTS.md\n');
  assert.equal(JSON.parse(first.stdout).applied.length, 1);
  const second = run();
  assert.equal(second.status, 0, second.stderr || second.stdout);
  assert.equal(JSON.parse(second.stdout).applied.length, 0);
  assert.equal(sb.read('CLAUDE.md'), '@AGENTS.md\n');
});
