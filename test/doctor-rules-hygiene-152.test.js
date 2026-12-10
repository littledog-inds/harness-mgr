import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  DEFAULT_CODEX_PROJECT_DOC_MAX_BYTES,
  CLAUDE_MD_WARN_LINES,
  CLAUDE_MD_MAX_BYTES,
  CLAUDE_SUB_RULE_MAX_CHARS,
  CLAUDE_MEMORY_MAX_LINES,
  CLAUDE_MEMORY_MAX_BYTES,
  SKILL_MD_BODY_MAX_LINES,
  CLAUDE_IMPORT_MAX_HOPS,
  checkInstructionAndRulesHygiene,
  runDoctorDiagnostics,
  buildDoctorReport,
} from '../src/doctor.js';
import {
  DOCTOR_FILTERS,
  filterDoctorItemsByCategory,
  buildDoctorMasterPanel,
  buildDoctorInspectorPanel,
} from '../src/tui/doctor.js';
import { stripAnsi } from '../src/ansi.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');

// #271: src/doctor.js is a thin barrel; source contracts cover the barrel plus every src/doctor/* submodule.
function readDoctorSources() {
  const doctorDir = path.join(REPO_ROOT, 'src', 'doctor');
  const files = fs
    .readdirSync(doctorDir)
    .filter((name) => name.endsWith('.js'))
    .sort()
    .map((name) => path.join(doctorDir, name));
  return [path.join(REPO_ROOT, 'src', 'doctor.js'), ...files].map((file) => fs.readFileSync(file, 'utf8')).join('\n');
}

function makeTempSandbox(prefix = 'hm-doc-152-') {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  const homeDir = path.join(root, 'home');
  const cwd = path.join(root, 'workspace');
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(cwd, { recursive: true });
  return { root, homeDir, cwd };
}

function writeFileEnsure(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, 'utf8');
}

function tryCreateSymlink(target, linkPath, type = 'file') {
  fs.mkdirSync(path.dirname(linkPath), { recursive: true });
  try {
    fs.symlinkSync(target, linkPath, type);
    return true;
  } catch (err) {
    if (err?.code === 'EPERM' || err?.code === 'EACCES') return false;
    throw err;
  }
}

// ═════════════════════════════════════════════════════════════════════════════
// 1. Cross-harness instruction shadowing (CLAUDE.md vs AGENTS.md & siblings)
// ═════════════════════════════════════════════════════════════════════════════

test('#152: detects workspace CLAUDE.md, .claude/CLAUDE.md, CLAUDE.local.md shadowing AGENTS.md with both remediations', (t) => {
  const { root, homeDir, cwd } = makeTempSandbox('hm-152-shadow-ws-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  writeFileEnsure(path.join(cwd, 'AGENTS.md'), '# Repo Agents\nFollow repo conventions.\n');
  writeFileEnsure(path.join(cwd, 'CLAUDE.md'), '# Claude Instructions\nRun tests first.\n');

  const res = checkInstructionAndRulesHygiene({ homeDir, cwd, harnesses: [] });
  const shadows = res.items.filter((it) => it.kind === 'instruction-shadowing');
  assert.equal(shadows.length, 1);
  assert.equal(shadows[0].severity, 'warn');
  assert.match(shadows[0].detail, /Claude Code/i);
  assert.match(shadows[0].detail, /AGENTS\.md/);
  assert.match(shadows[0].detail, /@AGENTS\.md/);
  assert.match(shadows[0].detail, /claude-md-and-agents-md/);
  assert.match(shadows[0].detail, /Codex|OpenCode|Cursor/i);

  // Also test .claude/CLAUDE.md and CLAUDE.local.md
  fs.rmSync(path.join(cwd, 'CLAUDE.md'));
  writeFileEnsure(path.join(cwd, '.claude', 'CLAUDE.md'), '# Dot-claude instructions\n');
  writeFileEnsure(path.join(cwd, 'CLAUDE.local.md'), '# Local claude instructions\n');

  const res2 = checkInstructionAndRulesHygiene({ homeDir, cwd, harnesses: [] });
  const shadows2 = res2.items.filter((it) => it.kind === 'instruction-shadowing');
  assert.equal(shadows2.length, 2, 'Both .claude/CLAUDE.md and CLAUDE.local.md should flag shadowing');
});

test('#152: suppresses CLAUDE.md shadowing when @AGENTS.md/@./AGENTS.md imported, symlinked, or enabled in settings', (t) => {
  const { root, homeDir, cwd } = makeTempSandbox('hm-152-shadow-exempt-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  writeFileEnsure(path.join(cwd, 'AGENTS.md'), '# Shared Rules\nAlways test.\n');

  // 1) @AGENTS.md inside a fenced code block does NOT count as a real import
  writeFileEnsure(path.join(cwd, 'CLAUDE.md'), '# Rules\n```md\n@AGENTS.md\n```\n');
  const fenced = checkInstructionAndRulesHygiene({ homeDir, cwd });
  assert.equal(fenced.items.filter((it) => it.kind === 'instruction-shadowing').length, 1);

  // 2) Real @AGENTS.md import suppresses shadowing
  writeFileEnsure(path.join(cwd, 'CLAUDE.md'), '# Rules\n@AGENTS.md\n');
  const imported = checkInstructionAndRulesHygiene({ homeDir, cwd });
  assert.equal(imported.items.filter((it) => it.kind === 'instruction-shadowing').length, 0);

  // 3) Real @./AGENTS.md import suppresses shadowing
  writeFileEnsure(path.join(cwd, 'CLAUDE.md'), '# Rules\n@./AGENTS.md\n');
  const importedRel = checkInstructionAndRulesHygiene({ homeDir, cwd });
  assert.equal(importedRel.items.filter((it) => it.kind === 'instruction-shadowing').length, 0);

  // 4) Settings enabling claude-md-and-agents-md suppresses shadowing
  writeFileEnsure(path.join(cwd, 'CLAUDE.md'), '# Separate Claude Rules\n');
  writeFileEnsure(
    path.join(homeDir, '.claude', 'settings.json'),
    JSON.stringify({ instructionsMode: 'claude-md-and-agents-md' })
  );
  const viaGlobalSettings = checkInstructionAndRulesHygiene({ homeDir, cwd });
  assert.equal(viaGlobalSettings.items.filter((it) => it.kind === 'instruction-shadowing').length, 0);

  // Also works via workspace .claude/settings.json
  fs.rmSync(path.join(homeDir, '.claude', 'settings.json'));
  writeFileEnsure(
    path.join(cwd, '.claude', 'settings.json'),
    JSON.stringify({ projectInstructions: 'claude-md-and-agents-md' })
  );
  const viaWsSettings = checkInstructionAndRulesHygiene({ homeDir, cwd });
  assert.equal(viaWsSettings.items.filter((it) => it.kind === 'instruction-shadowing').length, 0);
  fs.rmSync(path.join(cwd, '.claude', 'settings.json'));

  // 5) Symlink CLAUDE.md -> AGENTS.md suppresses shadowing
  fs.rmSync(path.join(cwd, 'CLAUDE.md'));
  if (tryCreateSymlink(path.join(cwd, 'AGENTS.md'), path.join(cwd, 'CLAUDE.md'), 'file')) {
    const viaSym = checkInstructionAndRulesHygiene({ homeDir, cwd });
    assert.equal(viaSym.items.filter((it) => it.kind === 'instruction-shadowing').length, 0);
  }
});

test('#152: distinguishes ancestor CLAUDE.md shadowing child repo vs global ~/.claude/CLAUDE.md stacking', (t) => {
  const { root, homeDir } = makeTempSandbox('hm-152-ancestor-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const repoCwd = path.join(homeDir, 'projects', 'child-repo');
  writeFileEnsure(path.join(repoCwd, 'AGENTS.md'), '# Child Repo Rules\n');
  // Global ~/.claude/CLAUDE.md stacks — must NOT flag shadowing
  writeFileEnsure(path.join(homeDir, '.claude', 'CLAUDE.md'), '# User Global Preferences\n');

  const stacked = checkInstructionAndRulesHygiene({ homeDir, cwd: repoCwd });
  assert.equal(
    stacked.items.filter((it) => it.kind === 'instruction-shadowing').length,
    0,
    '~/.claude/CLAUDE.md stacks with workspace AGENTS.md and must not emit shadowing warning'
  );

  // Ancestor projects/CLAUDE.md shadows child-repo/AGENTS.md — MUST flag shadowing
  writeFileEnsure(path.join(homeDir, 'projects', 'CLAUDE.md'), '# Parent Monorepo Claude Rules\n');
  const shadowed = checkInstructionAndRulesHygiene({ homeDir, cwd: repoCwd });
  const ancItems = shadowed.items.filter((it) => it.kind === 'instruction-shadowing');
  assert.equal(ancItems.length, 1);
  assert.match(ancItems[0].title, /ancestor/i);
  assert.match(ancItems[0].detail, /ancestor/i);
  assert.equal(ancItems[0].path, path.join(homeDir, 'projects', 'CLAUDE.md'));
});

test('#152: detects diverged sibling instruction files when multiple corresponding harnesses are installed', (t) => {
  const { root, homeDir, cwd } = makeTempSandbox('hm-152-diverged-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  writeFileEnsure(path.join(cwd, 'AGENTS.md'), '# Agents Rules\nUse tabs.\n');
  writeFileEnsure(path.join(cwd, 'GEMINI.md'), '# Gemini Rules\nUse 2 spaces.\n');

  // Only one corresponding harness installed -> no diverged-sibling warning
  const singleHarness = checkInstructionAndRulesHygiene({
    homeDir,
    cwd,
    harnesses: [{ id: 'codex', name: 'Codex CLI', installed: true }],
  });
  assert.equal(singleHarness.items.filter((it) => it.kind === 'instruction-shadowing').length, 0);

  // Both Codex and Gemini installed -> diverged sibling warning
  const multiHarness = checkInstructionAndRulesHygiene({
    homeDir,
    cwd,
    harnesses: [
      { id: 'codex', name: 'Codex CLI', installed: true },
      { id: 'gemini', name: 'Gemini CLI', installed: true },
    ],
  });
  const diverged = multiHarness.items.filter((it) => it.kind === 'instruction-shadowing');
  assert.equal(diverged.length, 1);
  assert.match(diverged[0].title, /diverged/i);
  assert.match(diverged[0].detail, /AGENTS\.md/);
  assert.match(diverged[0].detail, /GEMINI\.md/);

  // If GEMINI.md @-imports AGENTS.md -> no diverged-sibling warning
  writeFileEnsure(path.join(cwd, 'GEMINI.md'), '@AGENTS.md\n');
  const linked = checkInstructionAndRulesHygiene({
    homeDir,
    cwd,
    harnesses: [
      { id: 'codex', name: 'Codex CLI', installed: true },
      { id: 'gemini', name: 'Gemini CLI', installed: true },
    ],
  });
  assert.equal(linked.items.filter((it) => it.kind === 'instruction-shadowing').length, 0);
});

// ═════════════════════════════════════════════════════════════════════════════
// 2. Harness-ignored override filenames
// ═════════════════════════════════════════════════════════════════════════════

test('#152: flags AGENTS.local.md and AGENTS.override.md when Claude Code is installed', (t) => {
  const { root, homeDir, cwd } = makeTempSandbox('hm-152-overrides-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  writeFileEnsure(path.join(cwd, 'AGENTS.local.md'), '# Local override\n');
  writeFileEnsure(path.join(cwd, 'AGENTS.override.md'), '# Codex override\n');

  // Without Claude Code installed -> not flagged
  const noClaude = checkInstructionAndRulesHygiene({
    homeDir,
    cwd,
    harnesses: [{ id: 'codex', name: 'Codex CLI', installed: true }],
  });
  assert.equal(noClaude.items.filter((it) => it.kind === 'instruction-shadowing').length, 0);

  // With Claude Code installed -> both flagged
  const withClaude = checkInstructionAndRulesHygiene({
    homeDir,
    cwd,
    harnesses: [
      { id: 'claude', name: 'Claude Code', installed: true },
      { id: 'codex', name: 'Codex CLI', installed: true },
    ],
  });
  const flagged = withClaude.items.filter((it) => it.kind === 'instruction-shadowing');
  assert.equal(flagged.length, 2);
  const overrideItem = flagged.find((it) => it.path.endsWith('AGENTS.override.md'));
  const localItem = flagged.find((it) => it.path.endsWith('AGENTS.local.md'));
  assert.ok(overrideItem);
  assert.ok(localItem);
  assert.match(overrideItem.detail, /Codex/i);
  assert.match(overrideItem.detail, /Claude Code/i);
  assert.match(localItem.detail, /Claude Code/i);
});

// ═════════════════════════════════════════════════════════════════════════════
// 3. Documented file-length & silent-truncation limits
// ═════════════════════════════════════════════════════════════════════════════

test('#152: detects Codex AGENTS.md cumulative 32 KiB cap and respects project_doc_max_bytes in ~/.codex/config.toml', (t) => {
  const { root, homeDir } = makeTempSandbox('hm-152-codex-cap-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  assert.equal(DEFAULT_CODEX_PROJECT_DOC_MAX_BYTES, 32768);

  const repoRoot = path.join(root, 'repo');
  const subCwd = path.join(repoRoot, 'packages', 'app');
  fs.mkdirSync(path.join(repoRoot, '.git'), { recursive: true });
  fs.mkdirSync(subCwd, { recursive: true });

  // Global 12 KiB + repo root 12 KiB + subCwd override 12 KiB = 36 KiB > 32 KiB
  const lineBlock = `${'Rule line for codex testing.\n'.repeat(420)}`; // ~12,180 bytes
  writeFileEnsure(path.join(homeDir, '.codex', 'AGENTS.md'), lineBlock);
  writeFileEnsure(path.join(repoRoot, 'AGENTS.md'), lineBlock);
  writeFileEnsure(path.join(subCwd, 'AGENTS.override.md'), lineBlock);

  const defaultCapRes = checkInstructionAndRulesHygiene({ homeDir, cwd: subCwd });
  const codexCapItem = defaultCapRes.items.find(
    (it) => it.kind === 'instruction-size' && it.harness === 'codex'
  );
  assert.ok(codexCapItem, 'Expected Codex cumulative AGENTS.md cap warning');
  assert.equal(codexCapItem.severity, 'warn');
  assert.ok(codexCapItem.sizeBytes > 32768);
  assert.match(codexCapItem.detail, /32768|32\s*KB|32\s*KiB/i);
  assert.match(codexCapItem.detail, /truncat/i);

  // Raise project_doc_max_bytes in ~/.codex/config.toml to 65_536 -> warning clears
  writeFileEnsure(path.join(homeDir, '.codex', 'config.toml'), 'project_doc_max_bytes = 65_536\n');
  const raisedCapRes = checkInstructionAndRulesHygiene({ homeDir, cwd: subCwd });
  assert.equal(
    raisedCapRes.items.some((it) => it.kind === 'instruction-size' && it.harness === 'codex'),
    false,
    'Custom higher project_doc_max_bytes should clear warning'
  );

  // Lower project_doc_max_bytes to 10000 -> triggers warning again
  writeFileEnsure(path.join(homeDir, '.codex', 'config.toml'), 'project_doc_max_bytes = 10000\n');
  const loweredCapRes = checkInstructionAndRulesHygiene({ homeDir, cwd: subCwd });
  assert.ok(
    loweredCapRes.items.some((it) => it.kind === 'instruction-size' && it.harness === 'codex'),
    'Custom lower project_doc_max_bytes should trigger warning'
  );
});

test('#152: detects Claude Code CLAUDE.md >200 lines (warn) and >4 MiB (error via fstatSync before read)', (t) => {
  const { root, homeDir, cwd } = makeTempSandbox('hm-152-claude-limits-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  assert.equal(CLAUDE_MD_WARN_LINES, 200);
  assert.equal(CLAUDE_MD_MAX_BYTES, 4 * 1024 * 1024);

  // Exact 200 lines -> clean
  const lines200 = Array.from({ length: 200 }, (_, i) => `Rule ${i + 1}`).join('\n') + '\n';
  writeFileEnsure(path.join(cwd, 'CLAUDE.md'), lines200);
  const ok200 = checkInstructionAndRulesHygiene({ homeDir, cwd });
  assert.equal(ok200.items.filter((it) => it.kind === 'instruction-size').length, 0);

  // 201 lines -> warn
  const lines201 = Array.from({ length: 201 }, (_, i) => `Rule ${i + 1}`).join('\n') + '\n';
  writeFileEnsure(path.join(cwd, 'CLAUDE.md'), lines201);
  const warn201 = checkInstructionAndRulesHygiene({ homeDir, cwd });
  const lineWarn = warn201.items.find((it) => it.kind === 'instruction-size');
  assert.ok(lineWarn);
  assert.equal(lineWarn.severity, 'warn');
  assert.match(lineWarn.detail, /200/);

  // > 4 MiB sparse file -> error (detected via fstatSync before reading)
  const hugePath = path.join(cwd, 'CLAUDE.md');
  fs.writeFileSync(hugePath, '# huge\n');
  fs.truncateSync(hugePath, CLAUDE_MD_MAX_BYTES + 1024);

  const errHuge = checkInstructionAndRulesHygiene({ homeDir, cwd });
  const sizeErr = errHuge.items.find((it) => it.kind === 'instruction-size' && it.severity === 'error');
  assert.ok(sizeErr, 'Expected error for CLAUDE.md > 4 MiB');
  assert.ok(sizeErr.sizeBytes > CLAUDE_MD_MAX_BYTES);
  assert.match(sizeErr.detail, /4\s*M/i);
  assert.match(sizeErr.detail, /skip/i);
});

test('#152: detects subdir CLAUDE.md, .claude/rules/*.md, and @imported files > 40,000 chars', (t) => {
  const { root, homeDir, cwd } = makeTempSandbox('hm-152-40k-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  assert.equal(CLAUDE_SUB_RULE_MAX_CHARS, 40000);
  const bigMd = `${'# Big Rule\n'}${'This rule explains an important codebase standard in detail.\n'.repeat(700)}`; // >41,000 chars

  writeFileEnsure(path.join(cwd, 'CLAUDE.md'), '# Root\n@./docs/imported-big.md\n');
  writeFileEnsure(path.join(cwd, 'docs', 'imported-big.md'), bigMd);
  writeFileEnsure(path.join(cwd, 'packages', 'api', 'CLAUDE.md'), bigMd);
  writeFileEnsure(path.join(cwd, '.claude', 'rules', 'style.md'), bigMd);

  const res = checkInstructionAndRulesHygiene({ homeDir, cwd });
  const charWarns = res.items.filter(
    (it) => it.kind === 'instruction-size' && it.severity === 'warn' && /40,000|40000/.test(it.detail)
  );
  assert.equal(charWarns.length, 3, `Expected 3 >40,000 char warnings, got ${charWarns.length}`);
  for (const it of charWarns) {
    assert.match(it.detail, /200K/i);
    assert.match(it.detail, /1M/i);
  }
});

test('#152: detects Claude auto-memory MEMORY.md > 200 lines or > 25 KB', (t) => {
  const { root, homeDir, cwd } = makeTempSandbox('hm-152-memory-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  assert.equal(CLAUDE_MEMORY_MAX_LINES, 200);
  assert.equal(CLAUDE_MEMORY_MAX_BYTES, 25 * 1024);

  // Project A: > 200 lines (small bytes)
  const memA = path.join(homeDir, '.claude', 'projects', 'proj-lines', 'memory', 'MEMORY.md');
  writeFileEnsure(memA, Array.from({ length: 205 }, (_, i) => `- item ${i + 1}`).join('\n') + '\n');

  // Project B: <= 200 lines but > 25 KB
  const memB = path.join(homeDir, '.claude', 'projects', 'proj-bytes', 'memory', 'MEMORY.md');
  const longLines = Array.from({ length: 50 }, (_, i) => `- entry ${i}: ${'x'.repeat(550)}`).join('\n') + '\n';
  writeFileEnsure(memB, longLines);

  // Project C: under both limits -> clean
  const memC = path.join(homeDir, '.claude', 'projects', 'proj-ok', 'memory', 'MEMORY.md');
  writeFileEnsure(memC, '# Memory\n- Short note\n');

  const res = checkInstructionAndRulesHygiene({ homeDir, cwd });
  const memWarns = res.items.filter(
    (it) => it.kind === 'instruction-size' && String(it.path || '').endsWith('MEMORY.md')
  );
  assert.equal(memWarns.length, 2);
  const paths = new Set(memWarns.map((it) => it.path));
  assert.ok(paths.has(memA));
  assert.ok(paths.has(memB));
  assert.equal(paths.has(memC), false);
  for (const w of memWarns) {
    assert.equal(w.severity, 'warn');
    assert.match(w.detail, /200/);
    assert.match(w.detail, /25\s*KB/i);
  }
});

test('#152: detects SKILL.md body > 500 lines after YAML frontmatter', (t) => {
  const { root, homeDir, cwd } = makeTempSandbox('hm-152-skill-lines-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  assert.equal(SKILL_MD_BODY_MAX_LINES, 500);

  const frontmatter = '---\nname: test-skill\ndescription: A valid skill\n---\n';
  // Exactly 500 body lines (even though total file is 504 lines) -> clean
  const okBody = Array.from({ length: 500 }, (_, i) => `Step ${i + 1}`).join('\n') + '\n';
  writeFileEnsure(path.join(homeDir, '.agents', 'skills', 'ok-skill', 'SKILL.md'), frontmatter + okBody);

  // 501 body lines -> warn
  const longBody = Array.from({ length: 501 }, (_, i) => `Step ${i + 1}`).join('\n') + '\n';
  const longPath = path.join(homeDir, '.agents', 'skills', 'long-skill', 'SKILL.md');
  writeFileEnsure(longPath, frontmatter + longBody);

  const res = checkInstructionAndRulesHygiene({ homeDir, cwd });
  const skillSizeItems = res.items.filter(
    (it) => it.kind === 'instruction-size' && String(it.path || '').endsWith('SKILL.md')
  );
  assert.equal(skillSizeItems.length, 1);
  assert.equal(skillSizeItems[0].path, longPath);
  assert.equal(skillSizeItems[0].severity, 'warn');
  assert.match(skillSizeItems[0].detail, /500/);
});

// ═════════════════════════════════════════════════════════════════════════════
// 4. Broken @imports & dangling skill/rule symlinks
// ═════════════════════════════════════════════════════════════════════════════

test('#152: validates @imports (missing targets, cycles, 5-hop limit, escapes) while ignoring fences, emails, and npm scopes', (t) => {
  const { root, homeDir, cwd } = makeTempSandbox('hm-152-imports-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  assert.equal(CLAUDE_IMPORT_MAX_HOPS, 5);

  const outsideSecret = path.join(root, 'outside-secret.md');
  writeFileEnsure(outsideSecret, 'TOP_SECRET_OUTSIDE_TOKEN_999\n');

  // Valid target
  writeFileEnsure(path.join(cwd, 'docs', 'valid.md'), '# Valid doc\n');

  // Cycle: cyc-a.md -> cyc-b.md -> cyc-a.md
  writeFileEnsure(path.join(cwd, 'docs', 'cyc-a.md'), '@./cyc-b.md\n');
  writeFileEnsure(path.join(cwd, 'docs', 'cyc-b.md'), '@./cyc-a.md\n');

  // 6-hop chain: root(0) -> h1(1) -> h2(2) -> h3(3) -> h4(4) -> h5(5) -> h6(6: exceeds 5-hop limit)
  writeFileEnsure(path.join(cwd, 'hops', 'h1.md'), '@./h2.md\n');
  writeFileEnsure(path.join(cwd, 'hops', 'h2.md'), '@./h3.md\n');
  writeFileEnsure(path.join(cwd, 'hops', 'h3.md'), '@./h4.md\n');
  writeFileEnsure(path.join(cwd, 'hops', 'h4.md'), '@./h5.md\n');
  writeFileEnsure(path.join(cwd, 'hops', 'h5.md'), '@./h6.md\n');
  writeFileEnsure(path.join(cwd, 'hops', 'h6.md'), '# Too deep\n');

  // Symlink escape inside cwd pointing outside allowed roots
  const symEscaped = tryCreateSymlink(outsideSecret, path.join(cwd, 'docs', 'escape-link.md'), 'file');

  const claudeMd = [
    '# Project Rules',
    'Contact admin@example.com or dev.team+ops@corp.example.org for access.',
    'Install @types/node and @anthropic-ai/claude-code and @scope/pkg via npm.',
    'Mention @alice or inline `@./not-an-import.md`.',
    '```markdown',
    '@./inside-code-fence-missing.md',
    '```',
    '~~~',
    '@./inside-tilde-fence-missing.md',
    '~~~',
    '@./docs/valid.md',
    '@./docs/does-not-exist.md',
    '@../outside-secret.md',
    '@./docs/cyc-a.md',
    '@./hops/h1.md',
    ...(symEscaped ? ['@./docs/escape-link.md'] : []),
  ].join('\n');
  writeFileEnsure(path.join(cwd, 'CLAUDE.md'), claudeMd);

  const res = checkInstructionAndRulesHygiene({ homeDir, cwd });
  const importItems = res.items.filter((it) => it.kind === 'instruction-hygiene');

  // Must NOT flag emails, npm scopes, handles, inline code, fenced imports, or valid.md
  const joinedDetails = importItems.map((it) => `${it.title} ${it.detail}`).join('\n');
  assert.doesNotMatch(joinedDetails, /admin@example\.com/);
  assert.equal(joinedDetails.includes('@types/node'), false);
  assert.equal(joinedDetails.includes('@scope/pkg'), false);
  assert.equal(joinedDetails.includes('not-an-import.md'), false);
  assert.equal(joinedDetails.includes('inside-code-fence-missing.md'), false);
  assert.equal(joinedDetails.includes('inside-tilde-fence-missing.md'), false);
  assert.equal(joinedDetails.includes('valid.md'), false);
  assert.equal(JSON.stringify(res).includes('TOP_SECRET_OUTSIDE_TOKEN_999'), false);

  // Must flag missing target, escape, cycle, and 5-hop depth exceeded
  assert.ok(
    importItems.some((it) => /does-not-exist\.md/.test(it.detail) && /missing|not found|broken/i.test(it.title + it.detail)),
    'Expected missing @import warning'
  );
  assert.ok(
    importItems.some((it) => /outside-secret\.md/.test(it.detail) && /outside|escape/i.test(it.title + it.detail)),
    'Expected path escape @import warning'
  );
  assert.ok(
    importItems.some((it) => /cycle|circular/i.test(it.title + it.detail)),
    'Expected circular @import cycle warning'
  );
  assert.ok(
    importItems.some((it) => /5-hop|5 hop|depth/i.test(it.title + it.detail)),
    'Expected 5-hop depth limit warning'
  );
  if (symEscaped) {
    assert.ok(
      importItems.some((it) => /escape-link\.md/.test(it.detail) && /symlink|outside|escape/i.test(it.title + it.detail)),
      'Expected symlink escape @import warning'
    );
  }
});

test('#152: detects dangling symlinks in rule and skill directories without following symlinks into external trees', (t) => {
  const { root, homeDir, cwd } = makeTempSandbox('hm-152-dangling-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const missingTarget = path.join(root, 'gone-target');
  const dirsToTest = [
    path.join(cwd, '.claude', 'rules'),
    path.join(homeDir, '.claude', 'rules'),
    path.join(homeDir, '.agents', 'skills'),
    path.join(homeDir, '.claude', 'skills'),
    path.join(homeDir, '.codex', 'skills'),
    path.join(homeDir, '.gemini', 'skills'),
    path.join(homeDir, '.config', 'opencode', 'skills'),
  ];

  let created = 0;
  for (let i = 0; i < dirsToTest.length; i++) {
    const linkPath = path.join(dirsToTest[i], `broken-link-${i}.md`);
    if (tryCreateSymlink(missingTarget, linkPath, 'file')) {
      created++;
    }
  }

  // Also add a valid symlink to an external tree containing a huge SKILL.md -> must NOT follow external tree
  const extDir = path.join(root, 'external-skill-tree');
  writeFileEnsure(
    path.join(extDir, 'SKILL.md'),
    '---\nname: ext\ndescription: ext\n---\n' + 'line\n'.repeat(600)
  );
  tryCreateSymlink(
    extDir,
    path.join(homeDir, '.agents', 'skills', 'ext-linked'),
    process.platform === 'win32' ? 'junction' : 'dir'
  );

  if (created === 0) {
    t.skip('Symlink creation requires privileges on this host');
    return;
  }

  const res = checkInstructionAndRulesHygiene({ homeDir, cwd });
  const dangling = res.items.filter(
    (it) => it.kind === 'instruction-hygiene' && /dangling|broken symlink/i.test(it.title + it.subtitle)
  );
  assert.equal(dangling.length, created, `Expected ${created} dangling symlink warnings, got ${dangling.length}`);
  assert.equal(
    res.items.some((it) => String(it.path || '').includes('external-skill-tree')),
    false,
    'Must never follow symlinks into external skill trees'
  );
});

// ═════════════════════════════════════════════════════════════════════════════
// 5. Markdown & SKILL.md file integrity hygiene
// ═════════════════════════════════════════════════════════════════════════════

test('#152: detects collapsed single-line Markdown, broken SKILL.md frontmatter (zero-leak), and NUL-byte corruption', (t) => {
  const { root, homeDir, cwd } = makeTempSandbox('hm-152-integrity-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  // 1) Collapsed single-line Markdown (>300 bytes on 1 line with ## / - markers)
  const collapsed =
    '# Guidelines ## Build Commands - Run npm test before pushing - Run npm run lint before pushing ## Style - Keep functions small and readable - Avoid unnecessary dependencies - Write deterministic unit tests with isolated temp directories and clean teardown hooks for every test case and verify coverage thresholds';
  assert.ok(Buffer.byteLength(collapsed, 'utf8') > 300);
  writeFileEnsure(path.join(cwd, 'AGENTS.md'), collapsed);

  // Normal multi-line Markdown > 300 bytes -> clean
  const normalMd = `# Guidelines\n\n## Build\n- Run tests\n${'- Normal rule line for testing.\n'.repeat(15)}`;
  writeFileEnsure(path.join(cwd, 'GEMINI.md'), normalMd);

  // 2) Broken SKILL.md frontmatter cases (with secret canary values that must NEVER leak!)
  const canarySecret = 'SUPER_SECRET_FRONTMATTER_CANARY_8842';
  // a) Missing closing ---
  const unclosedPath = path.join(homeDir, '.agents', 'skills', 'unclosed-skill', 'SKILL.md');
  writeFileEnsure(unclosedPath, `---\nname: unclosed\ndescription: ${canarySecret}\n# Body without closing delimiter\n`);

  // b) UTF-8 BOM preceding ---
  const bomPath = path.join(homeDir, '.claude', 'skills', 'bom-skill', 'SKILL.md');
  writeFileEnsure(bomPath, `\uFEFF---\nname: bom-skill\ndescription: ${canarySecret}\n---\n# Body\n`);

  // c) Missing required description key
  const missingDescPath = path.join(homeDir, '.codex', 'skills', 'no-desc', 'SKILL.md');
  writeFileEnsure(missingDescPath, `---\nname: ${canarySecret}\n---\n# Body\n`);

  // d) Missing required name key
  const missingNamePath = path.join(homeDir, '.gemini', 'skills', 'no-name', 'SKILL.md');
  writeFileEnsure(missingNamePath, `---\ndescription: ${canarySecret}\n---\n# Body\n`);

  // 3) Corrupt file with NUL bytes (0x00)
  const corruptRulePath = path.join(cwd, '.claude', 'rules', 'corrupt.md');
  fs.mkdirSync(path.dirname(corruptRulePath), { recursive: true });
  fs.writeFileSync(corruptRulePath, Buffer.from('# Rule\n\x00\x00binary garbage\n', 'utf8'));

  const res = checkInstructionAndRulesHygiene({ homeDir, cwd });

  // Verify zero secret leakage
  assert.equal(
    JSON.stringify(res).includes(canarySecret),
    false,
    'Must NEVER echo raw SKILL.md frontmatter values'
  );

  // Verify collapsed markdown flagged on AGENTS.md only (not multi-line GEMINI.md)
  const collapsedItems = res.items.filter(
    (it) => it.kind === 'instruction-hygiene' && /collapsed|single-line/i.test(it.title + it.detail)
  );
  assert.equal(collapsedItems.length, 1);
  assert.equal(collapsedItems[0].path, path.join(cwd, 'AGENTS.md'));
  assert.equal(collapsedItems[0].severity, 'warn');

  // Verify broken frontmatter findings
  assert.ok(
    res.items.some((it) => it.path === unclosedPath && it.kind === 'instruction-hygiene' && /closing|unclosed|---/i.test(it.title + it.detail)),
    'Expected missing closing --- warning'
  );
  assert.ok(
    res.items.some((it) => it.path === bomPath && it.kind === 'instruction-hygiene' && /BOM/i.test(it.title + it.detail)),
    'Expected UTF-8 BOM frontmatter warning'
  );
  assert.ok(
    res.items.some((it) => it.path === missingDescPath && it.kind === 'instruction-hygiene' && /description/i.test(it.title + it.detail)),
    'Expected missing description key warning'
  );
  assert.ok(
    res.items.some((it) => it.path === missingNamePath && it.kind === 'instruction-hygiene' && /name/i.test(it.title + it.detail)),
    'Expected missing name key warning'
  );

  // Verify NUL byte corruption is severity: 'error'
  const nulItem = res.items.find((it) => it.path === corruptRulePath);
  assert.ok(nulItem, 'Expected corrupt NUL-byte finding');
  assert.equal(nulItem.kind, 'instruction-hygiene');
  assert.equal(nulItem.severity, 'error');
  assert.match(nulItem.title + nulItem.detail, /NUL|0x00|corrupt/i);
});

// ═════════════════════════════════════════════════════════════════════════════
// 6. Security isolation, runDoctorDiagnostics, TUI, Report & CLI integration
// ═════════════════════════════════════════════════════════════════════════════

test('#152: honors cwd: null opt-out and performs zero live home reads when homeDir omitted', (t) => {
  const { root, homeDir, cwd } = makeTempSandbox('hm-152-isolation-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  writeFileEnsure(path.join(cwd, 'AGENTS.md'), '# Repo\n');
  writeFileEnsure(path.join(cwd, 'CLAUDE.md'), '# Shadow\n');

  // Omitted homeDir and cwd -> zero live reads, zero findings
  const empty = checkInstructionAndRulesHygiene({});
  assert.equal(empty.items.length, 0);

  // Explicit cwd: null in runDoctorDiagnostics skips workspace shadowing
  const diagNullCwd = runDoctorDiagnostics({
    harnesses: [],
    homeDir,
    cwd: null,
    pathEnv: '',
    env: {},
  });
  assert.equal(
    diagNullCwd.items.some((it) => it.kind === 'instruction-shadowing'),
    false,
    'cwd: null must opt out of workspace instruction checks'
  );
});

test('#152: integrates with runDoctorDiagnostics, buildDoctorReport, TUI filters/panels, and CLI text/--json/--report', (t) => {
  const { root, homeDir, cwd } = makeTempSandbox('hm-152-e2e-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  writeFileEnsure(path.join(cwd, 'AGENTS.md'), '# Repo Rules\nUse strict mode.\n');
  writeFileEnsure(path.join(cwd, 'CLAUDE.md'), '# Claude Rules\n@./missing-rule.md\n');
  writeFileEnsure(path.join(cwd, '.claude', 'rules', 'corrupt.md'), 'abc\x00def');

  const diag = runDoctorDiagnostics({
    harnesses: [{ id: 'claude', name: 'Claude Code', installed: true }],
    homeDir,
    cwd,
    pathEnv: '',
    env: {},
  });

  const kinds = new Set(diag.items.map((it) => it.kind));
  assert.ok(kinds.has('instruction-shadowing'));
  assert.ok(kinds.has('instruction-hygiene'));
  assert.ok(diag.summary.errors >= 1);
  assert.ok(diag.summary.warnings >= 2);

  // Redacted Markdown report
  const report = buildDoctorReport({
    appVersion: '2.6.1',
    homeDir,
    harnesses: [{ id: 'claude', name: 'Claude Code', installed: true }],
    diagnostics: diag,
  });
  assert.ok(report.includes('instruction-shadowing'));
  assert.ok(report.includes('instruction-hygiene'));
  assert.equal(report.includes(homeDir), false, 'Report must redact homeDir');

  // TUI: keep exact 6 DOCTOR_FILTERS & map new kinds to ecosystem (+ errors for error severity)
  assert.equal(DOCTOR_FILTERS.length, 6);
  const ecoFiltered = filterDoctorItemsByCategory(diag.items, 'ecosystem');
  assert.ok(ecoFiltered.some((it) => it.kind === 'instruction-shadowing'));
  assert.ok(ecoFiltered.some((it) => it.kind === 'instruction-hygiene'));

  const errFiltered = filterDoctorItemsByCategory(diag.items, 'errors');
  assert.ok(errFiltered.some((it) => it.kind === 'instruction-hygiene' && it.severity === 'error'));

  const tuiState = {
    doctorDiagnostics: diag,
    tabFilter: { doctor: 'ecosystem' },
    tabSort: { doctor: 'severity' },
    selected: 0,
  };
  const masterLines = buildDoctorMasterPanel(tuiState, 84, 18);
  const masterPlain = stripAnsi(masterLines.join('\n'));
  assert.match(masterPlain, /rules|shadow/i);

  const shadowItem = diag.items.find((it) => it.kind === 'instruction-shadowing');
  const inspLines = buildDoctorInspectorPanel(tuiState, shadowItem, 60, 18);
  const inspPlain = stripAnsi(inspLines.join('\n'));
  assert.match(inspPlain, /CLAUDE\.md/);
  assert.match(inspPlain, /AGENTS\.md/);

  // CLI subprocess test (`hm doctor --json`, `hm doctor --report`, `hm doctor`)
  const xdgConfig = path.join(homeDir, '.config');
  const xdgData = path.join(homeDir, '.local', 'share');
  const xdgCache = path.join(homeDir, '.cache');
  const cliEnv = {
    ...process.env,
    HOME: homeDir,
    USERPROFILE: homeDir,
    XDG_CONFIG_HOME: xdgConfig,
    XDG_DATA_HOME: xdgData,
    XDG_CACHE_HOME: xdgCache,
    LOCALAPPDATA: path.join(homeDir, 'AppData', 'Local'),
    APPDATA: path.join(homeDir, 'AppData', 'Roaming'),
    PATH: '',
    Path: '',
    NO_COLOR: '1',
  };
  const hmBin = path.join(REPO_ROOT, 'bin', 'hm.js');

  const jsonOut = execFileSync(process.execPath, [hmBin, 'doctor', '--json'], {
    cwd,
    env: cliEnv,
    encoding: 'utf8',
    windowsHide: true,
  });
  const parsedJson = JSON.parse(jsonOut);
  assert.ok(parsedJson.items.some((it) => it.kind === 'instruction-shadowing'));
  assert.ok(parsedJson.items.some((it) => it.kind === 'instruction-hygiene'));

  const textOut = execFileSync(process.execPath, [hmBin, 'doctor'], {
    cwd,
    env: cliEnv,
    encoding: 'utf8',
    windowsHide: true,
  });
  assert.match(stripAnsi(textOut), /\[RULES\]/);
  assert.equal(stripAnsi(textOut).includes('All clean!'), false);

  const reportOut = execFileSync(process.execPath, [hmBin, 'doctor', '--report'], {
    cwd,
    env: cliEnv,
    encoding: 'utf8',
    windowsHide: true,
  });
  assert.ok(reportOut.includes('instruction-shadowing'));
  assert.ok(reportOut.includes('instruction-hygiene'));
});

test('#152: accepts valid multiline YAML SKILL.md frontmatter, exact 5-hop @import chains, home @~/ imports, and renders size/hygiene TUI inspectors', (t) => {
  const { root, homeDir, cwd } = makeTempSandbox('hm-152-edge-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  // Valid SKILL.md with multiline block-scalar description and quoted name -> zero warnings
  writeFileEnsure(
    path.join(homeDir, '.agents', 'skills', 'multi-skill', 'SKILL.md'),
    [
      '---',
      'name: "multi-skill"',
      'description: |',
      '  First line of description.',
      '  Second line of description.',
      '---',
      '# Multi Skill',
      '- Works cleanly.',
    ].join('\n')
  );

  // Valid home-relative @~/import + escape @~/../outside.md
  writeFileEnsure(path.join(homeDir, 'shared-rules.md'), '# Shared Home Rules\n');
  writeFileEnsure(path.join(root, 'outside.md'), 'outside\n');

  // Exact 5-hop chain: root(0) -> a1(1) -> a2(2) -> a3(3) -> a4(4) -> a5(5) -> NO depth error!
  writeFileEnsure(path.join(cwd, 'chain', 'a1.md'), '@./a2.md\n');
  writeFileEnsure(path.join(cwd, 'chain', 'a2.md'), '@./a3.md\n');
  writeFileEnsure(path.join(cwd, 'chain', 'a3.md'), '@./a4.md\n');
  writeFileEnsure(path.join(cwd, 'chain', 'a4.md'), '@./a5.md\n');
  writeFileEnsure(path.join(cwd, 'chain', 'a5.md'), '# Leaf at hop 5\n');

  writeFileEnsure(
    path.join(cwd, 'AGENTS.md'),
    ['# Repo', '@~/shared-rules.md', '@./chain/a1.md', '@~/../outside.md'].join('\n')
  );

  const res = checkInstructionAndRulesHygiene({ homeDir, cwd });
  // Only @~/../outside.md escape should trigger; multi-skill, shared-rules, and 5-hop chain are all clean
  assert.equal(res.items.length, 1, `Expected only 1 escape finding, got: ${JSON.stringify(res.items)}`);
  assert.equal(res.items[0].kind, 'instruction-hygiene');
  assert.match(res.items[0].detail, /outside/);

  // Verify TUI inspector rendering for instruction-size (error) and instruction-hygiene (error)
  const sizeErrItem = {
    key: 'instruction-size:test',
    kind: 'instruction-size',
    severity: 'error',
    title: 'CLAUDE.md exceeds 4 MiB limit',
    subtitle: '4.1 MB > 4 MiB',
    detail: 'Skipped by Claude Code.',
    harness: 'claude',
    path: path.join(cwd, 'CLAUDE.md'),
    sizeBytes: CLAUDE_MD_MAX_BYTES + 100,
    actions: ['open-config'],
  };
  const hygieneErrItem = {
    key: 'instruction-hygiene:test',
    kind: 'instruction-hygiene',
    severity: 'error',
    title: 'Corrupt instruction file (NUL bytes): CLAUDE.md',
    subtitle: 'NUL bytes (0x00)',
    detail: 'Contains NUL bytes.',
    harness: 'claude',
    path: path.join(cwd, 'CLAUDE.md'),
    sizeBytes: 64,
    actions: ['open-config'],
  };
  const tuiState = {
    doctorDiagnostics: { items: [sizeErrItem, hygieneErrItem] },
    tabFilter: { doctor: 'all' },
    tabSort: { doctor: 'severity' },
    selected: 0,
  };
  const masterOut = stripAnsi(buildDoctorMasterPanel(tuiState, 84, 16).join('\n'));
  assert.match(masterOut, /size/);
  assert.match(masterOut, /rules/);

  const sizeInsp = stripAnsi(buildDoctorInspectorPanel(tuiState, sizeErrItem, 78, 18).join('\n'));
  assert.match(sizeInsp, /instruction size cap/);
  // #280: file-backed Tier 3 items expose the redacted handoff preview (never the raw file)
  assert.match(sizeInsp, /(?:\[v\]|v)\s+preview\s+(?:\[o\]|o)\s+open\s+(?:\[a\]|a)\s+ask agent/);

  const hygInsp = stripAnsi(buildDoctorInspectorPanel(tuiState, hygieneErrItem, 78, 18).join('\n'));
  assert.match(hygInsp, /rules hygiene/);
  assert.match(hygInsp, /(?:\[v\]|v)\s+preview\s+(?:\[o\]|o)\s+open\s+(?:\[a\]|a)\s+ask agent/);
});

// ═════════════════════════════════════════════════════════════════════════════
// Round 1 Adversarial Review Regression Tests (Findings 1–15)
// ═════════════════════════════════════════════════════════════════════════════

test('#152 R1 (findings 1, 2, 12): rejects UNC/remote @imports before FS probe, blocks parent-dir symlink escapes, and scopes 5-hop warnings to Claude roots', (t) => {
  const { root, homeDir, cwd } = makeTempSandbox('hm-152-r1-sec-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const outsideDir = path.join(root, 'outside-dir');
  writeFileEnsure(path.join(outsideDir, 'secret.md'), 'OUTSIDE_DIR_SECRET_TOKEN_777\n');

  // Create a symlinked parent directory inside cwd pointing outside allowed roots
  const linkedParentCreated = tryCreateSymlink(
    outsideDir,
    path.join(cwd, 'linked-docs'),
    process.platform === 'win32' ? 'junction' : 'dir'
  );

  // Finding 1: UNC / WSL remote imports must be rejected as remote/escape without touching network
  // Finding 2: Parent-dir symlink pointing outside allowed roots must be caught as symlink escape
  writeFileEnsure(
    path.join(cwd, 'CLAUDE.md'),
    [
      '# Claude',
      '@//nonexistent-smb-host.invalid/share/rules.md',
      '@\\\\nonexistent-smb-host.invalid\\share\\rules.md',
      '@//wsl$/Ubuntu/etc/passwd',
      ...(linkedParentCreated ? ['@./linked-docs/secret.md'] : []),
    ].join('\n')
  );

  // Finding 12: 6-hop chain from AGENTS.md (non-Claude) must NOT emit Claude 5-hop warning
  writeFileEnsure(path.join(cwd, 'ahops', 'h1.md'), '@./h2.md\n');
  writeFileEnsure(path.join(cwd, 'ahops', 'h2.md'), '@./h3.md\n');
  writeFileEnsure(path.join(cwd, 'ahops', 'h3.md'), '@./h4.md\n');
  writeFileEnsure(path.join(cwd, 'ahops', 'h4.md'), '@./h5.md\n');
  writeFileEnsure(path.join(cwd, 'ahops', 'h5.md'), '@./h6.md\n');
  writeFileEnsure(path.join(cwd, 'ahops', 'h6.md'), '# Leaf\n');
  writeFileEnsure(path.join(cwd, 'AGENTS.md'), '# Agents\n@./ahops/h1.md\n');

  const res = checkInstructionAndRulesHygiene({ homeDir, cwd });
  const serialized = JSON.stringify(res);
  assert.equal(serialized.includes('OUTSIDE_DIR_SECRET_TOKEN_777'), false, 'Must never read through parent symlink escape');

  const remoteItems = res.items.filter(
    (it) => it.kind === 'instruction-hygiene' && /remote\/UNC/i.test(it.title + it.detail)
  );
  assert.equal(remoteItems.length, 3, 'All 3 UNC/WSL remote @imports must be rejected immediately');

  if (linkedParentCreated) {
    assert.ok(
      res.items.some(
        (it) => it.kind === 'instruction-hygiene' && /linked-docs\/secret\.md/.test(it.detail) && /symlink|escape/i.test(it.title + it.detail)
      ),
      'Parent directory symlink/junction escape must be caught'
    );
  }

  assert.equal(
    res.items.some((it) => it.kind === 'instruction-hygiene' && /5-hop/i.test(it.title + it.detail)),
    false,
    'Claude 5-hop warning must NOT be emitted for non-Claude AGENTS.md chains'
  );
});

test('#152 R1 (findings 4, 5, 6, 14): repo-wide Claude @import reachability, imported overrides, relative import hints, and strict settings keys', (t) => {
  const { root, homeDir, cwd } = makeTempSandbox('hm-152-r1-reach-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  writeFileEnsure(path.join(cwd, 'AGENTS.md'), '# Repo Agents\n');
  writeFileEnsure(path.join(cwd, 'AGENTS.override.md'), '# Repo Override\n');
  writeFileEnsure(path.join(cwd, 'AGENTS.local.md'), '# Repo Local\n');

  // Finding 14: 'claude-md-and-agents-md' inside env must NOT suppress shadowing!
  writeFileEnsure(
    path.join(cwd, '.claude', 'settings.json'),
    JSON.stringify({ env: { FOO: 'claude-md-and-agents-md' } })
  );
  // Finding 6: .claude/CLAUDE.md shadowing hint must recommend @../AGENTS.md (relative to .claude/)
  writeFileEnsure(path.join(cwd, '.claude', 'CLAUDE.md'), '# Dot-claude rules\n');

  const resStrict = checkInstructionAndRulesHygiene({
    homeDir,
    cwd,
    harnesses: [{ id: 'claude', name: 'Claude Code', installed: true }],
  });
  const dotShadow = resStrict.items.find(
    (it) => it.kind === 'instruction-shadowing' && it.path === path.join(cwd, '.claude', 'CLAUDE.md')
  );
  assert.ok(dotShadow, 'env value must NOT suppress shadowing');
  assert.match(dotShadow.detail, /@\.\.\/AGENTS\.md/, 'Hint for .claude/CLAUDE.md must use relative @../AGENTS.md');

  // Valid nested memory.projectInstructions setting DOES suppress shadowing
  writeFileEnsure(
    path.join(cwd, '.claude', 'settings.json'),
    JSON.stringify({ memory: { projectInstructions: 'claude-md-and-agents-md' } })
  );
  const resMemSetting = checkInstructionAndRulesHygiene({ homeDir, cwd });
  assert.equal(
    resMemSetting.items.filter((it) => it.kind === 'instruction-shadowing').length,
    0,
    'Explicit memory.projectInstructions setting must suppress shadowing'
  );
  fs.rmSync(path.join(cwd, '.claude', 'settings.json'));

  // Finding 4 & 5: CLAUDE.md transitively imports AGENTS.md (via bridge.md), and CLAUDE.local.md imports overrides
  writeFileEnsure(path.join(cwd, 'docs', 'bridge.md'), '@../AGENTS.md\n');
  writeFileEnsure(path.join(cwd, 'CLAUDE.md'), '# Root Claude\n@./docs/bridge.md\n');
  writeFileEnsure(path.join(cwd, 'CLAUDE.local.md'), '@./AGENTS.override.md\n@./AGENTS.local.md\n');

  const resReached = checkInstructionAndRulesHygiene({
    homeDir,
    cwd,
    harnesses: [{ id: 'claude', name: 'Claude Code', installed: true }],
  });
  assert.equal(
    resReached.items.filter((it) => it.kind === 'instruction-shadowing').length,
    0,
    'Transitive Claude @import of AGENTS.md and explicit imports of override files must suppress shadowing & ignored-override warnings'
  );
});

test('#152 R1 (findings 7, 8): honors CODEX_HOME and project_doc_fallback_filenames (one doc per dir)', (t) => {
  const { root, homeDir, cwd } = makeTempSandbox('hm-152-r1-codex-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const customCodexHome = path.join(root, 'custom-codex');
  writeFileEnsure(
    path.join(customCodexHome, 'config.toml'),
    [
      'project_doc_max_bytes = 2000',
      'project_doc_fallback_filenames = [',
      '  "TEAM_GUIDE.md",',
      '  ".agents.md",',
      ']',
    ].join('\n')
  );
  // Global fallback in CODEX_HOME (1200 bytes) + workspace fallback TEAM_GUIDE.md (1200 bytes) = 2400 > 2000
  // Also put a second fallback .agents.md (5000 bytes) in cwd — only TEAM_GUIDE.md should be selected for cwd!
  const chunk1200 = 'Rule line.\n'.repeat(110); // 1210 bytes
  writeFileEnsure(path.join(customCodexHome, 'AGENTS.md'), chunk1200);
  writeFileEnsure(path.join(cwd, 'TEAM_GUIDE.md'), chunk1200);
  writeFileEnsure(path.join(cwd, '.agents.md'), 'X\n'.repeat(3000));

  const res = checkInstructionAndRulesHygiene({
    homeDir,
    cwd,
    env: { CODEX_HOME: customCodexHome },
  });
  const codexSize = res.items.find((it) => it.kind === 'instruction-size' && it.harness === 'codex');
  assert.ok(codexSize, 'Expected Codex cap warning via CODEX_HOME + project_doc_fallback_filenames');
  assert.equal(
    codexSize.sizeBytes,
    Buffer.byteLength(chunk1200, 'utf8') * 2,
    'Must count only the first matched filename per directory (not both TEAM_GUIDE.md and .agents.md)'
  );
});

test('#152 R1 (findings 9, 10, 11, 15): exact line counts on >512 KiB CLAUDE.md, large sibling hash divergence, >4 MiB SKILL.md prefix checks, and YAML comment/quoted keys', (t) => {
  const { root, homeDir, cwd } = makeTempSandbox('hm-152-r1-large-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  // Finding 9: 600 KiB CLAUDE.md with only 50 long lines must NOT warn >200 lines!
  const longLine = 'a'.repeat(12500);
  const fiftyLongLines = Array.from({ length: 50 }, (_, i) => `L${i}: ${longLine}`).join('\n') + '\n';
  assert.ok(Buffer.byteLength(fiftyLongLines, 'utf8') > 512 * 1024);
  assert.ok(Buffer.byteLength(fiftyLongLines, 'utf8') < CLAUDE_MD_MAX_BYTES);
  writeFileEnsure(path.join(cwd, 'CLAUDE.md'), fiftyLongLines);

  const res50 = checkInstructionAndRulesHygiene({ homeDir, cwd });
  assert.equal(
    res50.items.some((it) => it.kind === 'instruction-size' && /200 lines/i.test(it.title + it.detail)),
    false,
    '50-line >512 KiB CLAUDE.md must NOT falsely trigger >200 lines warning'
  );

  // Finding 10: Two >512 KiB siblings identical in first 512 KiB but differing at the end MUST flag divergence!
  const sharedPrefix = 'x'.repeat(530 * 1024) + '\n';
  writeFileEnsure(path.join(cwd, 'AGENTS.md'), `${sharedPrefix}END_AGENTS\n`);
  writeFileEnsure(path.join(cwd, 'GEMINI.md'), `${sharedPrefix}END_GEMINI\n`);
  fs.rmSync(path.join(cwd, 'CLAUDE.md'));

  const resDiv = checkInstructionAndRulesHygiene({
    homeDir,
    cwd,
    harnesses: [
      { id: 'codex', name: 'Codex CLI', installed: true },
      { id: 'gemini', name: 'Gemini CLI', installed: true },
    ],
  });
  assert.ok(
    resDiv.items.some((it) => it.kind === 'instruction-shadowing' && /diverged/i.test(it.title)),
    'Large siblings differing past 512 KiB prefix must be detected as diverged'
  );

  // Finding 11: >4 MiB SKILL.md must NOT be silently skipped — broken frontmatter & >500 body lines still checked!
  const hugeSkillPath = path.join(homeDir, '.agents', 'skills', 'huge-skill', 'SKILL.md');
  const hugeSkillHeader = '---\nname: huge-skill\n---\n' + Array.from({ length: 505 }, (_, i) => `Line ${i}`).join('\n') + '\n';
  writeFileEnsure(hugeSkillPath, hugeSkillHeader);
  // Pad to >4 MiB cleanly with ASCII spaces (no NUL bytes)
  const padSize = CLAUDE_MD_MAX_BYTES + 4096 - Buffer.byteLength(hugeSkillHeader, 'utf8');
  fs.appendFileSync(hugeSkillPath, Buffer.alloc(padSize, 0x20));

  // Finding 15: comment-only value (`description: # TODO`) must fail, while quoted keys (`"name":`, `'description':`) must pass
  const commentOnlySkill = path.join(homeDir, '.agents', 'skills', 'comment-desc', 'SKILL.md');
  writeFileEnsure(commentOnlySkill, '---\nname: comment-desc\ndescription: # TODO fill later\n---\n# Body\n');

  const quotedKeysSkill = path.join(homeDir, '.agents', 'skills', 'quoted-keys', 'SKILL.md');
  writeFileEnsure(quotedKeysSkill, '---\n"name": "quoted-keys"\n\'description\': \'Valid quoted keys\'\n---\n# Body\n');

  const resSkills = checkInstructionAndRulesHygiene({ homeDir, cwd: null });
  assert.ok(
    resSkills.items.some((it) => it.path === hugeSkillPath && it.kind === 'instruction-hygiene' && /description/i.test(it.title)),
    '>4 MiB SKILL.md missing description must still be flagged'
  );
  assert.ok(
    resSkills.items.some((it) => it.path === hugeSkillPath && it.kind === 'instruction-size' && /500/i.test(it.title)),
    '>4 MiB SKILL.md >500 body lines must still be flagged'
  );
  assert.ok(
    resSkills.items.some((it) => it.path === commentOnlySkill && it.kind === 'instruction-hygiene' && /description/i.test(it.title)),
    'Comment-only description (`description: # TODO`) must be flagged as missing'
  );
  assert.equal(
    resSkills.items.some((it) => it.path === quotedKeysSkill),
    false,
    'Quoted YAML keys (`"name":`, `\'description\':`) must be accepted cleanly'
  );
});

// ═════════════════════════════════════════════════════════════════════════════
// Round 2 Adversarial Review Regression Tests (Findings 1–12)
// ═════════════════════════════════════════════════════════════════════════════

test('#152 R2 (findings 1, 2, 3): remote symlink targets rejected before probe, external symlinked CLAUDE.md root not read, and import probe budget returns uncertain', (t) => {
  const { root, homeDir, cwd } = makeTempSandbox('hm-152-r2-high-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  // Finding 1: Symlink pointing to UNC/WSL share inside .claude/rules/ must NOT trigger SMB probe or dangling warning
  const remoteLinkPath = path.join(cwd, '.claude', 'rules', 'remote-unc.md');
  const remoteLinkCreated = tryCreateSymlink('\\\\nonexistent-smb.invalid\\share\\rule.md', remoteLinkPath, 'file');
  if (remoteLinkCreated) {
    const resRemote = checkInstructionAndRulesHygiene({ homeDir, cwd });
    assert.equal(
      resRemote.items.some((it) => it.path === remoteLinkPath),
      false,
      'Remote UNC symlink target must be rejected before probing and not reported as dangling'
    );
    fs.rmSync(remoteLinkPath);
  }

  // Finding 2: Symlinked workspace CLAUDE.md pointing OUTSIDE allowed roots must NOT be read to claim reachability
  const outsideClaude = path.join(root, 'outside-claude.md');
  writeFileEnsure(outsideClaude, `EXTERNAL_SECRET_8899\n@./workspace/AGENTS.md\n`);
  writeFileEnsure(path.join(cwd, 'AGENTS.md'), '# Repo Agents\n');
  const symClaudeCreated = tryCreateSymlink(outsideClaude, path.join(cwd, 'CLAUDE.md'), 'file');
  if (symClaudeCreated) {
    const resExtClaude = checkInstructionAndRulesHygiene({ homeDir, cwd });
    assert.equal(
      JSON.stringify(resExtClaude).includes('EXTERNAL_SECRET_8899'),
      false,
      'External symlinked CLAUDE.md root must never be read'
    );
    assert.ok(
      resExtClaude.items.some((it) => it.kind === 'instruction-shadowing' && it.path === path.join(cwd, 'CLAUDE.md')),
      'External symlinked CLAUDE.md must not bypass shadowing detection via unread external imports'
    );
    fs.rmSync(path.join(cwd, 'CLAUDE.md'));
  }

  // Finding 3: Exhausting MAX_IMPORT_PROBES (100) treats reachability as uncertain (no false shadowing warning)
  const manyImports = Array.from({ length: 115 }, (_, i) => `@./missing-probe-${i}.md`);
  manyImports.push('@./AGENTS.md');
  writeFileEnsure(path.join(cwd, 'CLAUDE.md'), `# Heavy imports\n${manyImports.join('\n')}\n`);

  const resBudget = checkInstructionAndRulesHygiene({ homeDir, cwd });
  assert.equal(
    resBudget.items.some((it) => it.kind === 'instruction-shadowing'),
    false,
    'Exhausted import probe budget must treat reachability as uncertain rather than falsely claiming shadowing'
  );
});

test('#152 R2 (findings 4, 5): Codex symlink precedence (no silent fallthrough) and project_doc_max_bytes = 0 disables check', (t) => {
  const { root, homeDir, cwd } = makeTempSandbox('hm-152-r2-codex-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  // Finding 5: project_doc_max_bytes = 0 disables Codex project-doc loading -> no truncation warning
  writeFileEnsure(path.join(homeDir, '.codex', 'config.toml'), 'project_doc_max_bytes = 0\n');
  writeFileEnsure(path.join(cwd, 'AGENTS.md'), 'Rule line.\n'.repeat(4000)); // >40 KiB
  const resZero = checkInstructionAndRulesHygiene({ homeDir, cwd });
  assert.equal(
    resZero.items.some((it) => it.kind === 'instruction-size' && it.harness === 'codex'),
    false,
    'project_doc_max_bytes = 0 must disable Codex cumulative cap check'
  );

  // Finding 4: Symlinked AGENTS.override.md inside allowed roots is counted (and does NOT fall through to AGENTS.md)
  writeFileEnsure(path.join(homeDir, '.codex', 'config.toml'), 'project_doc_max_bytes = 1000\n');
  const smallTarget = path.join(cwd, 'small-override.md');
  writeFileEnsure(smallTarget, '# Small override\n'); // 17 bytes < 1000
  const symOverride = path.join(cwd, 'AGENTS.override.md');
  if (tryCreateSymlink(smallTarget, symOverride, 'file')) {
    const resSymSelected = checkInstructionAndRulesHygiene({ homeDir, cwd });
    assert.equal(
      resSymSelected.items.some((it) => it.kind === 'instruction-size' && it.harness === 'codex'),
      false,
      'Small symlinked AGENTS.override.md must be selected instead of falling through to large AGENTS.md'
    );
    fs.rmSync(symOverride);

    // Unsafe external symlink as AGENTS.override.md must also stop selection (not fall through to large AGENTS.md)
    const outsideTarget = path.join(root, 'outside-override.md');
    writeFileEnsure(outsideTarget, '# Outside\n');
    if (tryCreateSymlink(outsideTarget, symOverride, 'file')) {
      const resUnsafeSym = checkInstructionAndRulesHygiene({ homeDir, cwd });
      assert.equal(
        resUnsafeSym.items.some((it) => it.kind === 'instruction-size' && it.harness === 'codex'),
        false,
        'Uncontained symlinked AGENTS.override.md must not silently fall through to lower-precedence AGENTS.md'
      );
    }
  }
});

test('#152 R2 (findings 6, 7, 8, 11): transitive sibling imports, incomparable >4 MiB siblings, ancestor/nested @imports, and strict instructionFiles matching', (t) => {
  const { root, homeDir } = makeTempSandbox('hm-152-r2-sib-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const parentDir = path.join(root, 'monorepo');
  const cwd = path.join(parentDir, 'app');

  // Finding 6: Transitive CLAUDE.md -> bridge.md -> AGENTS.md must suppress BOTH shadowing AND sibling divergence
  writeFileEnsure(path.join(cwd, 'AGENTS.md'), '# Agents\nUse strict mode.\n');
  writeFileEnsure(path.join(cwd, 'docs', 'bridge.md'), '@../AGENTS.md\n');
  writeFileEnsure(path.join(cwd, 'CLAUDE.md'), '# Claude\n@./docs/bridge.md\n');
  writeFileEnsure(path.join(cwd, 'GEMINI.md'), '# Gemini\n@./docs/bridge.md\n');

  const resTrans = checkInstructionAndRulesHygiene({
    homeDir,
    cwd,
    harnesses: [
      { id: 'claude', name: 'Claude Code', installed: true },
      { id: 'codex', name: 'Codex CLI', installed: true },
      { id: 'gemini', name: 'Gemini CLI', installed: true },
    ],
  });
  assert.equal(
    resTrans.items.filter((it) => it.kind === 'instruction-shadowing').length,
    0,
    'Transitive @import chains must satisfy both shadowing and diverged-sibling checks'
  );

  // Finding 8: Broken @imports inside ancestor CLAUDE.md and nested subdir CLAUDE.md must be validated
  writeFileEnsure(path.join(parentDir, 'CLAUDE.md'), '# Ancestor\n@./missing-ancestor-import.md\n');
  writeFileEnsure(path.join(cwd, 'packages', 'api', 'CLAUDE.md'), '# Nested\n@./missing-nested-import.md\n');
  const resNestedImp = checkInstructionAndRulesHygiene({ homeDir, cwd });
  assert.ok(
    resNestedImp.items.some((it) => it.kind === 'instruction-hygiene' && /missing-ancestor-import\.md/.test(it.detail)),
    'Ancestor CLAUDE.md broken @import must be detected'
  );
  assert.ok(
    resNestedImp.items.some((it) => it.kind === 'instruction-hygiene' && /missing-nested-import\.md/.test(it.detail)),
    'Nested subdirectory CLAUDE.md broken @import must be detected'
  );

  // Finding 7: >4 MiB sibling (exceeds-hard-limit -> incomparable) must NOT emit diverged-sibling false positive
  fs.rmSync(path.join(parentDir, 'CLAUDE.md'));
  fs.rmSync(path.join(cwd, 'GEMINI.md'));
  const hugeClaude = path.join(cwd, 'CLAUDE.md');
  fs.writeFileSync(hugeClaude, '# huge\n');
  fs.truncateSync(hugeClaude, CLAUDE_MD_MAX_BYTES + 2048);
  const resIncomp = checkInstructionAndRulesHygiene({
    homeDir,
    cwd,
    harnesses: [
      { id: 'claude', name: 'Claude Code', installed: true },
      { id: 'codex', name: 'Codex CLI', installed: true },
    ],
  });
  assert.equal(
    resIncomp.items.some((it) => it.kind === 'instruction-shadowing' && /diverged/i.test(it.title)),
    false,
    'Incomparable >4 MiB sibling must not be falsely flagged as diverged'
  );

  // Finding 11: archived-AGENTS.md.bak must NOT match instructionFiles; ./AGENTS.md MUST match
  writeFileEnsure(path.join(cwd, 'CLAUDE.md'), '# Plain Claude\n');
  writeFileEnsure(
    path.join(cwd, '.claude', 'settings.json'),
    JSON.stringify({ instructionFiles: ['archived-AGENTS.md.bak'] })
  );
  const resBak = checkInstructionAndRulesHygiene({ homeDir, cwd });
  assert.ok(
    resBak.items.some((it) => it.kind === 'instruction-shadowing'),
    'archived-AGENTS.md.bak must NOT suppress shadowing'
  );
  writeFileEnsure(
    path.join(cwd, '.claude', 'settings.json'),
    JSON.stringify({ instructionFiles: ['./AGENTS.md'] })
  );
  const resCanon = checkInstructionAndRulesHygiene({ homeDir, cwd });
  assert.equal(
    resCanon.items.filter((it) => it.kind === 'instruction-shadowing').length,
    0,
    'Canonical ./AGENTS.md in instructionFiles must suppress shadowing'
  );
});

test('#152 R2 (findings 9, 10, 12): SKILL.md streaming body lines past 512 KiB, truncated frontmatter info, workspace-only home isolation, and EACCES vs ENOENT', (t) => {
  const { root, homeDir, cwd } = makeTempSandbox('hm-152-r2-skill-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  // Finding 9a: SKILL.md with valid frontmatter + 540 KiB single-line intro + 510 trailing lines past 512 KiB
  const streamSkillPath = path.join(homeDir, '.agents', 'skills', 'stream-lines', 'SKILL.md');
  const streamSkillContent =
    '---\nname: stream-lines\ndescription: Streams past 512 KiB\n---\n' +
    'p'.repeat(540 * 1024) +
    '\n' +
    Array.from({ length: 510 }, (_, i) => `Trailing line ${i}`).join('\n') +
    '\n';
  writeFileEnsure(streamSkillPath, streamSkillContent);

  // Finding 9b: SKILL.md whose YAML frontmatter is >512 KiB (truncated before closing ---) -> info 'scan capped', NOT warn 'missing closing ---'
  const cappedFmPath = path.join(homeDir, '.agents', 'skills', 'capped-fm', 'SKILL.md');
  const cappedFmContent =
    '---\nname: capped-fm\ndescription: |\n  ' + 'd'.repeat(540 * 1024) + '\n---\n# Body\n';
  writeFileEnsure(cappedFmPath, cappedFmContent);

  const res = checkInstructionAndRulesHygiene({ homeDir, cwd: null });
  const streamSizeItem = res.items.find(
    (it) => it.path === streamSkillPath && it.kind === 'instruction-size'
  );
  assert.ok(streamSizeItem, 'SKILL.md with >500 body lines past 512 KiB must be detected via streaming count');
  assert.match(streamSizeItem.subtitle, /511 body lines/);

  const cappedFmItem = res.items.find(
    (it) => it.path === cappedFmPath && it.kind === 'instruction-hygiene'
  );
  assert.ok(cappedFmItem, 'Truncated >512 KiB frontmatter must emit info scan-capped notice');
  assert.equal(cappedFmItem.severity, 'info');
  assert.equal(/missing closing/i.test(cappedFmItem.title), false, 'Must not falsely claim missing closing --- on truncated scan');

  // Finding 10: Workspace-only checkInstructionAndRulesHygiene({ cwd }) protects live os.homedir()
  const doctorSrc = readDoctorSources();
  assert.ok(doctorSrc.includes('const shouldProtectLiveHome = !resolvedHome || isIsolatedHome;'));

  // Finding 12: resolveContainedImportTarget maps non-ENOENT error to 'inaccessible' (skipped, not 'missing')
  assert.ok(doctorSrc.includes("if (contained.status === 'inaccessible')"));
  if (process.platform !== 'win32' && typeof process.getuid === 'function' && process.getuid() !== 0) {
    const lockedDir = path.join(cwd, 'locked-dir');
    writeFileEnsure(path.join(lockedDir, 'secret.md'), '# locked\n');
    writeFileEnsure(path.join(cwd, 'CLAUDE.md'), '# Test\n@./locked-dir/secret.md\n');
    fs.chmodSync(lockedDir, 0o000);
    try {
      const resLocked = checkInstructionAndRulesHygiene({ homeDir, cwd });
      assert.equal(
        resLocked.items.some((it) => /target not found/i.test(it.title)),
        false,
        'EACCES directory must not be reported as target not found (ENOENT)'
      );
    } finally {
      fs.chmodSync(lockedDir, 0o755);
    }
  }
});

// ═════════════════════════════════════════════════════════════════════════════
// Round 3 Adversarial Review Regression Tests (Findings 1–10)
// ═════════════════════════════════════════════════════════════════════════════

test('#152 R3 (findings 1, 2, 7, 9): blocks external .claude symlink, validates contained symlinked CLAUDE.md imports, and preserves symlink/.. resolution order', (t) => {
  const { root, homeDir, cwd } = makeTempSandbox('hm-152-r3-sym-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  // Finding 1 & 2: Workspace .claude symlink pointing OUTSIDE workspace/home must NEVER be read
  const outsideClaudeDir = path.join(root, 'outside-dot-claude');
  writeFileEnsure(path.join(outsideClaudeDir, 'CLAUDE.md'), 'OUTSIDE_DOT_CLAUDE_SECRET_5544\n@./missing.md\n');
  const dotClaudeSym = tryCreateSymlink(
    outsideClaudeDir,
    path.join(cwd, '.claude'),
    process.platform === 'win32' ? 'junction' : 'dir'
  );
  if (dotClaudeSym) {
    writeFileEnsure(path.join(cwd, 'AGENTS.md'), '# Repo Agents\n');
    const resExtDot = checkInstructionAndRulesHygiene({ homeDir, cwd });
    assert.equal(
      JSON.stringify(resExtDot).includes('OUTSIDE_DOT_CLAUDE_SECRET_5544'),
      false,
      'External .claude symlink target must never be read'
    );
    assert.equal(
      resExtDot.items.some((it) => it.path === path.join(cwd, '.claude', 'CLAUDE.md')),
      false,
      'External .claude symlink must not be treated as a workspace instruction file'
    );
    fs.rmSync(path.join(cwd, '.claude'));
  }

  // Finding 7: Contained symlinked CLAUDE.md -> docs/real-claude.md MUST still have its broken @imports validated
  writeFileEnsure(path.join(cwd, 'docs', 'real-claude.md'), '# Linked Claude\n@./broken-linked-import.md\n');
  const linkedClaude = tryCreateSymlink(path.join(cwd, 'docs', 'real-claude.md'), path.join(cwd, 'CLAUDE.md'), 'file');
  if (linkedClaude) {
    const resLinked = checkInstructionAndRulesHygiene({ homeDir, cwd });
    assert.ok(
      resLinked.items.some((it) => it.kind === 'instruction-hygiene' && /broken-linked-import\.md/.test(it.detail)),
      'Contained symlinked CLAUDE.md must have its @imports validated'
    );
    fs.rmSync(path.join(cwd, 'CLAUDE.md'));
  }

  // Finding 9: Preserve `..` across directory symlinks (`link-sub/../outside-target.md` escapes via link-sub -> outside/sub)
  const outsideParent = path.join(root, 'outside-parent');
  const outsideSub = path.join(outsideParent, 'sub');
  writeFileEnsure(path.join(outsideParent, 'escape-target.md'), 'ESCAPED_VIA_DOTDOT_9911\n');
  fs.mkdirSync(outsideSub, { recursive: true });
  const linkSubCreated = tryCreateSymlink(
    outsideSub,
    path.join(cwd, 'link-sub'),
    process.platform === 'win32' ? 'junction' : 'dir'
  );
  if (linkSubCreated) {
    // Also place a decoy file at cwd/escape-target.md so lexical path.resolve(cwd, 'link-sub/../escape-target.md') would falsely hit cwd!
    writeFileEnsure(path.join(cwd, 'escape-target.md'), '# Decoy inside cwd\n');
    writeFileEnsure(path.join(cwd, 'CLAUDE.md'), '# Root\n@./link-sub/../escape-target.md\n');
    const resDotDot = checkInstructionAndRulesHygiene({ homeDir, cwd });
    assert.equal(JSON.stringify(resDotDot).includes('ESCAPED_VIA_DOTDOT_9911'), false);
    assert.ok(
      resDotDot.items.some(
        (it) =>
          it.kind === 'instruction-hygiene' &&
          /link-sub\/\.\.\/escape-target\.md/.test(it.detail) &&
          /symlink|escape/i.test(it.title + it.detail)
      ),
      'Preserving `..` across intermediate directory symlinks must catch symlink/.. escape'
    );
  }
});

test('#152 R3 (findings 3, 5, 6, 8, 10): linear punct stripping, workspace-only CODEX_HOME isolation, truncated reachability uncertain, capped SKILL.md lines, and multi-backtick code spans', (t) => {
  const { root, homeDir, cwd } = makeTempSandbox('hm-152-r3-misc-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  // Finding 10 & 3: Multi-backtick inline code spans ``@AGENTS.md`` & ```` ```@missing.md``` ```` must be ignored,
  // and pathological trailing punctuation must finish in linear time without backtracking
  writeFileEnsure(path.join(cwd, 'AGENTS.md'), '# Repo Agents\n');
  const longPunct = 'a'.repeat(500) + '.'.repeat(5000);
  writeFileEnsure(
    path.join(cwd, 'CLAUDE.md'),
    [
      '# Docs',
      'Example: ``@AGENTS.md`` and `` `@./AGENTS.md` `` and ```@./not-real.md```.',
      `Noise: @${longPunct}`,
    ].join('\n')
  );
  const resBacktick = checkInstructionAndRulesHygiene({ homeDir, cwd });
  // ``@AGENTS.md`` inside double backticks MUST NOT suppress shadowing!
  assert.ok(
    resBacktick.items.some((it) => it.kind === 'instruction-shadowing' && it.path === path.join(cwd, 'CLAUDE.md')),
    'Multi-backtick code span ``@AGENTS.md`` must NOT suppress shadowing'
  );
  assert.equal(
    resBacktick.items.some((it) => /not-real\.md/.test(it.detail)),
    false,
    'Triple-backtick inline code span must NOT trigger broken @import'
  );

  // Finding 6: Truncated >512 KiB CLAUDE.md with @AGENTS.md past byte 512 KiB must treat reachability as uncertain (no false shadowing warning!)
  const pad550k = `${'Rule note.\n'.repeat(52000)}@AGENTS.md\n`; // >550 KiB
  assert.ok(Buffer.byteLength(pad550k, 'utf8') > 512 * 1024);
  writeFileEnsure(path.join(cwd, 'CLAUDE.md'), pad550k);
  const resTrunc = checkInstructionAndRulesHygiene({ homeDir, cwd });
  assert.equal(
    resTrunc.items.some((it) => it.kind === 'instruction-shadowing'),
    false,
    'Truncated CLAUDE.md must treat reachability as uncertain rather than emitting false shadowing warning'
  );

  // Finding 5: Workspace-only checkInstructionAndRulesHygiene({ cwd }) must ignore ambient process.env.CODEX_HOME
  const ambientCodex = path.join(root, 'ambient-codex');
  writeFileEnsure(path.join(ambientCodex, 'config.toml'), 'project_doc_max_bytes = 10\n');
  writeFileEnsure(path.join(ambientCodex, 'AGENTS.md'), 'Exceeds 10 bytes easily.\n');
  const prevCodexHome = process.env.CODEX_HOME;
  process.env.CODEX_HOME = ambientCodex;
  try {
    const resWsOnly = checkInstructionAndRulesHygiene({ cwd });
    assert.equal(
      resWsOnly.items.some((it) => it.kind === 'instruction-size' && it.harness === 'codex'),
      false,
      'Workspace-only scan without homeDir/env must not fall back to ambient process.env.CODEX_HOME'
    );
  } finally {
    if (prevCodexHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = prevCodexHome;
  }

  // Finding 8: >4 MiB SKILL.md with <=500 lines in first 4 MiB surfaces capped scan notice cleanly (and >500 lines surfaces N+ body lines)
  const cappedLowLinesSkill = path.join(homeDir, '.agents', 'skills', 'capped-low-lines', 'SKILL.md');
  const hdr = '---\nname: capped-low-lines\ndescription: Huge single-paragraph body\n---\n';
  writeFileEnsure(cappedLowLinesSkill, hdr);
  fs.appendFileSync(cappedLowLinesSkill, Buffer.alloc(CLAUDE_MD_MAX_BYTES + 8192, 0x61));
  const resCapSkill = checkInstructionAndRulesHygiene({ homeDir, cwd: null });
  const cappedItem = resCapSkill.items.find(
    (it) => it.path === cappedLowLinesSkill && it.kind === 'instruction-size'
  );
  assert.ok(cappedItem, '>4 MiB SKILL.md must surface capped line-count notice');
  assert.equal(cappedItem.severity, 'info');
  assert.match(cappedItem.subtitle, /scan capped/i);
});

