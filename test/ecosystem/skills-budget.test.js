// #742: skill progressive-disclosure budget (`hm skills --budget`) and lint (`hm skills lint`,
// `hm doctor --project`, `hm doctor`).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  collectWorkspaceSkills,
  countChars,
  extractTier3Links,
  findDanglingTier3Links,
  measureSkillDisclosure,
  measureTier3,
  parseSkillDisclosure,
} from '../../src/ecosystem/skill-tiers.js';
import {
  DEFAULT_SKILL_LIMITS,
  SPEC_MAX_DESCRIPTION_CHARS,
  computeSkillContextBudget,
  lintSkillDisclosure,
  resolveSkillLimits,
  skillCopiesFromScan,
  summarizeSkillLint,
} from '../../src/ecosystem/skill-budget.js';
import { auditRulesBudget } from '../../src/ecosystem/rules.js';
import { parseSkillFrontmatter, scanSkills } from '../../src/ecosystem/skills.js';
import { validateProjectManifest } from '../../src/project-manifest.js';
import { formatProjectAuditJson, runProjectDoctorAudit } from '../../src/project-audit.js';
import { runDoctorDiagnostics } from '../../src/doctor.js';
import { buildTier3RemediationSteps } from '../../src/doctor-tier3.js';
import { startupBudgetFindings } from '../../src/doctor/skill-budget.js';
import { DOCTOR_KIND_META } from '../../src/doctor-kinds.js';
import { rmTemp } from '../helpers/rm-temp.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const BIN_PATH = path.join(REPO_ROOT, 'bin', 'hm.js');

function sandbox() {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'hm-742-')));
  const homeDir = path.join(root, 'home');
  const cwd = path.join(root, 'repo');
  const configDir = path.join(root, 'hm-config');
  for (const d of [homeDir, cwd, configDir]) fs.mkdirSync(d, { recursive: true });
  return { root, homeDir, cwd, configDir };
}

function write(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content, 'utf8');
}

/** Write `<root>/<name>/SKILL.md` with frontmatter lines and a body. */
function writeSkill(root, name, { description = `Use ${name} for tests.`, extraFm = '', body = '# Body\n' } = {}) {
  const file = path.join(root, name, 'SKILL.md');
  write(file, `---\nname: ${name}\ndescription: ${description}\n${extraFm}---\n${body}`);
  return file;
}

function trySymlink(target, link, type) {
  try {
    fs.mkdirSync(path.dirname(link), { recursive: true });
    fs.symlinkSync(target, link, type);
    return true;
  } catch {
    return false;
  }
}

function runHm(args, sb, cwd = sb.cwd) {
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
  };
  delete env.FORCE_COLOR;
  delete env.CODEX_HOME;
  return spawnSync(process.execPath, [BIN_PATH, ...args], {
    cwd,
    env,
    encoding: 'utf8',
    shell: false,
    windowsHide: true,
    timeout: 60_000,
  });
}

// ── Frontmatter and Tier 1/2 ───────────────────────────────────────────────

test('#742 parseSkillDisclosure reads disable-model-invocation, paths, and splits the body', () => {
  const text = [
    '---',
    'name: demo',
    'description: >-',
    '  Folded description',
    '  over two lines.',
    'disable-model-invocation: true  # user-only',
    'paths:',
    '  - "src/**/*.ts"',
    "  - 'test/**'",
    '---',
    '# Title',
    'Body line',
  ].join('\r\n');
  const p = parseSkillDisclosure(text);
  assert.equal(p.name, 'demo');
  assert.equal(p.description, 'Folded description over two lines.');
  assert.equal(p.hasFrontmatter, true);
  assert.equal(p.disableModelInvocation, true);
  assert.deepEqual(p.paths, ['src/**/*.ts', 'test/**']);
  assert.equal(p.body, '# Title\nBody line');
  assert.equal(p.bodyStartLine, 11);
});

test('#742 parseSkillDisclosure handles inline/scalar paths, quoted false, BOM, and missing or unclosed frontmatter', () => {
  const inline = parseSkillDisclosure('\uFEFF---\nname: a\ndescription: d\npaths: [src/*.js, "lib/**"]\ndisable-model-invocation: "false"\n---\nbody\n');
  assert.deepEqual(inline.paths, ['src/*.js', 'lib/**']);
  assert.equal(inline.disableModelInvocation, false);
  assert.equal(inline.name, 'a');
  assert.deepEqual(parseSkillDisclosure('---\nname: a\npaths: src/a.js, src/b.js\n---\n').paths, ['src/a.js', 'src/b.js']);

  const none = parseSkillDisclosure('# No frontmatter\ntext\n', 'dir-name');
  assert.equal(none.hasFrontmatter, false);
  assert.equal(none.name, 'dir-name');
  assert.equal(none.body, '# No frontmatter\ntext\n');

  const unclosed = parseSkillDisclosure('---\nname: x\ndescription: y\nbody without close\n', 'fallback');
  assert.equal(unclosed.hasFrontmatter, false);
  assert.equal(unclosed.body.startsWith('---'), true);
});

test('#742 parseSkillFrontmatter stays exported from skills.js after the move', () => {
  assert.equal(parseSkillFrontmatter('---\nname: n\ndescription: d\nversion: 1.2.3\n---\n').version, '1.2.3');
});

test('#742 measureSkillDisclosure computes Tier 1, Tier 2, and Tier 3 footprints', (t) => {
  const sb = sandbox();
  t.after(() => rmTemp(sb.root));
  const dir = path.join(sb.root, 'skill');
  write(path.join(dir, 'references', 'guide.md'), 'a\nb\nc\n');
  write(path.join(dir, 'references', 'deep', 'more.md'), 'x'.repeat(400));
  write(path.join(dir, 'scripts', 'run.sh'), '#!/bin/sh\necho hi\n');
  write(path.join(dir, 'assets', 'ignored.txt'), 'not tier 3');
  const text = '---\nname: demo\ndescription: Does things.\n---\nline 1\nline 2\nSee [guide](references/guide.md).\n';
  const d = measureSkillDisclosure({ text, skillRealDir: dir });

  assert.equal(d.tier1.chars, 'demo: Does things.'.length);
  assert.equal(d.tier1.bytes, Buffer.byteLength('demo: Does things.'));
  assert.equal(d.tier1.lines, 1);
  assert.equal(d.tier1.estimatedTokens, Math.ceil(d.tier1.bytes / 4));
  assert.equal(d.tier2.lines, 3);
  assert.equal(d.tier2.bytes, Buffer.byteLength('line 1\nline 2\nSee [guide](references/guide.md).\n'));
  assert.equal(d.tier3.files, 3);
  assert.equal(d.tier3.referencesFiles, 2);
  assert.equal(d.tier3.scriptsFiles, 1);
  assert.equal(d.tier3.bytes, 6 + 400 + Buffer.byteLength('#!/bin/sh\necho hi\n'));
  assert.equal(d.tier3.lines, 3 + 1 + 2);
  assert.equal(d.tier3.estimatedTokens, Math.ceil(d.tier3.bytes / 4));
  assert.equal(d.hasReferencesDir, true);
  assert.deepEqual(d.danglingReferences, []);
});

test('#742 measureTier3 never follows a symlink out of the skill directory', (t) => {
  const sb = sandbox();
  t.after(() => rmTemp(sb.root));
  const outside = path.join(sb.root, 'outside');
  write(path.join(outside, 'secret.md'), 'x'.repeat(10_000));
  const dir = path.join(sb.root, 'skill');
  write(path.join(dir, 'references', 'ok.md'), 'ok\n');
  const linked =
    trySymlink(outside, path.join(dir, 'references', 'linked'), 'junction') &&
    trySymlink(path.join(outside, 'secret.md'), path.join(dir, 'references', 'file-link.md'), 'file');
  if (!linked) {
    t.skip('symlinks are not available on this host');
    return;
  }
  const m = measureTier3(dir);
  assert.equal(m.files, 1);
  assert.equal(m.bytes, 3);
  assert.equal(m.symlinksSkipped, 2);
});

// ── references/ links ─────────────────────────────────────────────────────

test('#742 extractTier3Links finds Markdown, backtick, and ./ links and skips fences, URLs, and placeholders', () => {
  const body = [
    'Read [the guide](references/guide.md#setup) first.',
    'Then run `scripts/run.sh`, or open ./references/b.md.',
    'Remote: https://example.com/references/remote.md and docs/references/nested.md',
    'Template: references/{name}.md and references/$NAME.md',
    '```sh',
    'cat references/in-fence.md',
    '```',
    '~~~',
    'references/tilde-fence.md',
    '~~~',
    'Again [dup](references/guide.md#other)',
  ].join('\n');
  assert.deepEqual(extractTier3Links(body, 10), [
    { link: 'references/guide.md', line: 10 },
    { link: 'references/b.md', line: 11 },
    { link: 'scripts/run.sh', line: 11 },
  ]);
  assert.deepEqual(extractTier3Links(''), []);
});

test('#742 extractTier3Links follows CommonMark fence length and character', () => {
  const body = [
    '````md',
    '```',
    'references/inner-example.md',
    '```',
    '````',
    '~~~~',
    '~~~ not a close (text after)',
    'references/still-fenced.md',
    '~~~~~',
    'See references/after.md',
  ].join('\n');
  assert.deepEqual(extractTier3Links(body).map((l) => l.link), ['references/after.md']);
});

test('#742 countChars counts code points, so emoji descriptions are not over-counted', () => {
  assert.equal(countChars('a😀b'), 3);
  const emoji = fakeCopy('emoji', ['claude'], { desc: '😀'.repeat(600) });
  assert.equal(emoji.disclosure.description.length, 1200);
  assert.equal(lint([emoji], null, null).length, 0, '600 code points is under the 1024 limit');
});

test('#742 extractTier3Links stays linear on a long hostile line', () => {
  const hostile = `(${'references/'.repeat(20_000)}`;
  const started = process.hrtime.bigint();
  const links = extractTier3Links(hostile);
  const ms = Number(process.hrtime.bigint() - started) / 1e6;
  assert.ok(links.length <= 64);
  assert.ok(ms < 2000, `scan took ${ms} ms`);
});

test('#742 findDanglingTier3Links flags missing files and links that leave the skill', (t) => {
  const sb = sandbox();
  t.after(() => rmTemp(sb.root));
  const dir = path.join(sb.root, 'skill');
  write(path.join(dir, 'references', 'here.md'), 'ok');
  write(path.join(dir, 'references', 'with space.md'), 'ok');
  write(path.join(sb.root, 'escape.md'), 'outside');
  const body = [
    '[ok](references/here.md)',
    '[encoded](references/with%20space.md)',
    '[gone](references/gone.md)',
    '[escape](references/../../escape.md)',
  ].join('\n');
  assert.deepEqual(findDanglingTier3Links(body, dir, 5), [
    { link: 'references/gone.md', line: 7, reason: 'missing' },
    { link: 'references/../../escape.md', line: 8, reason: 'outside-skill' },
  ]);
});

test('#742 findDanglingTier3Links flags links that resolve through a symlink out of the skill', (t) => {
  const sb = sandbox();
  t.after(() => rmTemp(sb.root));
  const outside = path.join(sb.root, 'outside');
  write(path.join(outside, 'real.md'), 'outside');
  const dir = path.join(sb.root, 'skill');
  fs.mkdirSync(dir, { recursive: true });
  write(path.join(dir, 'scripts', 'inside.sh'), 'ok');
  const linked =
    trySymlink(outside, path.join(dir, 'references'), 'junction') &&
    trySymlink(path.join(outside, 'real.md'), path.join(dir, 'scripts', 'file-link.sh'), 'file');
  if (!linked) {
    t.skip('symlinks are not available on this host');
    return;
  }
  write(path.join(outside, 'sub', 'x'), 'x');
  write(path.join(dir, 'scripts', 'real.md'), 'decoy inside the skill');
  const subLinked = trySymlink(path.join(outside, 'sub'), path.join(dir, 'scripts', 'linked'), 'junction');
  const body = '[a](references/real.md)\n[b](scripts/file-link.sh)\n[c](scripts/inside.sh)\n[d](scripts/linked/../real.md)';
  const expected = [
    ['references/real.md', 'outside-skill'],
    ['scripts/file-link.sh', 'outside-skill'],
  ];
  const got = findDanglingTier3Links(body, dir).map((r) => [r.link, r.reason]);
  assert.deepEqual(got.slice(0, 2), expected);
  // POSIX resolves `linked/..` through the link, to outside/real.md. Windows may collapse `..` lexically.
  if (subLinked && process.platform !== 'win32') assert.deepEqual(got[2], ['scripts/linked/../real.md', 'outside-skill']);
});

// ── Budget ────────────────────────────────────────────────────────────────

/** Build a budget input copy without touching disk. */
function fakeCopy(name, harnessIds, { desc = 'x'.repeat(40), body = 100, refs = 0, disabled = false, paths = [], dangling = [], realPath } = {}) {
  const t1 = Buffer.byteLength(`${name}: ${desc}`);
  return {
    name,
    scope: 'test',
    path: `/repo/.claude/skills/${name}/SKILL.md`,
    harnessIds,
    disclosure: {
      name,
      description: desc,
      hasFrontmatter: true,
      disableModelInvocation: disabled,
      paths,
      tier1: { chars: t1, bytes: t1, lines: 1, estimatedTokens: Math.ceil(t1 / 4) },
      tier2: { chars: body * 10, bytes: body * 10, lines: body, estimatedTokens: Math.ceil((body * 10) / 4) },
      tier3: { files: refs, bytes: refs * 400, lines: refs * 10, estimatedTokens: refs * 100, referencesFiles: refs, scriptsFiles: 0, symlinksSkipped: 0, capped: false },
      hasReferencesDir: refs > 0,
      danglingReferences: dangling,
      truncated: false,
      realPath: realPath || `/repo/.claude/skills/${name}/SKILL.md`,
    },
  };
}

const RULES_BUDGET = {
  harnesses: [
    {
      harnessId: 'claude',
      harness: 'Claude Code',
      estimatedTokens: 1000,
      files: [
        { path: '/repo/CLAUDE.md', fileName: 'CLAUDE.md', scope: 'workspace', estimatedTokens: 700 },
        { path: '/repo/.claude/skills/big/SKILL.md', fileName: 'SKILL.md', scope: 'import', importedFrom: 'CLAUDE.md', estimatedTokens: 300 },
      ],
    },
    {
      harnessId: 'cursor',
      harness: 'Cursor',
      estimatedTokens: 500,
      files: [
        { path: '/repo/.cursor/rules/a.mdc', fileName: '.cursor/rules/a.mdc', scope: 'workspace', alwaysApply: true, globs: [], estimatedTokens: 300 },
        { path: '/repo/.cursor/rules/b.mdc', fileName: '.cursor/rules/b.mdc', scope: 'workspace', alwaysApply: true, globs: ['*.ts'], estimatedTokens: 200 },
      ],
    },
  ],
};

test('#742 computeSkillContextBudget splits Always-Loaded from On-Demand per harness', () => {
  const skills = [
    fakeCopy('alpha', ['claude', 'opencode'], { refs: 2 }),
    fakeCopy('beta', ['claude'], { disabled: true }),
    fakeCopy('gamma', ['claude'], { paths: ['src/**'] }),
    fakeCopy('alpha', ['claude'], { desc: 'shadowed copy', realPath: '/home/.claude/skills/alpha/SKILL.md' }),
  ];
  const b = computeSkillContextBudget({ rulesBudget: RULES_BUDGET, skills });
  const claude = b.harnesses.find((h) => h.harnessId === 'claude');
  const alphaTok = skills[0].disclosure.tier1.estimatedTokens;

  assert.equal(claude.alwaysLoaded.rulesTokens, 1000);
  assert.equal(claude.alwaysLoaded.skillDescriptionTokens, alphaTok, 'disabled and paths-scoped skills are not always loaded; one copy per name');
  assert.equal(claude.alwaysLoaded.totalTokens, 1000 + alphaTok);
  assert.equal(claude.alwaysLoaded.skillCount, 1);
  assert.equal(claude.alwaysLoaded.skillImportTokens, 300);
  assert.equal(claude.alwaysLoaded.skillImports[0].importedFrom, 'CLAUDE.md');
  assert.equal(claude.onDemand.disabledSkillCount, 1);
  assert.equal(claude.onDemand.conditionalSkillCount, 1);
  assert.equal(claude.onDemand.conditionalDescriptionTokens, skills[2].disclosure.tier1.estimatedTokens);
  assert.equal(claude.onDemand.skillResourceTokens, 200);
  assert.equal(claude.onDemand.skillBodyTokens, 3 * 250);
  assert.equal(claude.topOffenders.alwaysLoaded[0].name, 'CLAUDE.md');
  assert.equal(claude.topOffenders.alwaysLoaded.find((o) => o.kind === 'skill-import').estimatedTokens, 300);

  const cursor = b.harnesses.find((h) => h.harnessId === 'cursor');
  assert.equal(cursor.alwaysLoaded.alwaysApplyRules, 2);
  assert.equal(cursor.alwaysLoaded.alwaysApplyTokens, 500);

  const opencode = b.harnesses.find((h) => h.harnessId === 'opencode');
  assert.equal(opencode.harness, 'OpenCode');
  assert.equal(opencode.alwaysLoaded.rulesTokens, 0);
  assert.equal(opencode.alwaysLoaded.totalTokens, alphaTok);
  assert.equal(b.harnesses[0].harnessId, 'claude', 'sorted by Always-Loaded tokens');
  assert.equal(b.totals.peakHarnessId, 'claude');
});

test('#742 computeSkillContextBudget status uses combined rules + skill tokens', () => {
  const skills = [fakeCopy('wordy', ['codex'], { desc: 'w'.repeat(4000) })];
  const rulesBudget = { harnesses: [{ harnessId: 'codex', harness: 'Codex / AGENTS.md', estimatedTokens: 3500, files: [] }] };
  const b = computeSkillContextBudget({ rulesBudget, skills, tokenWarnThreshold: 4000, tokenErrorThreshold: 12000 });
  assert.equal(b.harnesses[0].status, 'warn');
  assert.equal(computeSkillContextBudget({ rulesBudget, skills: [] }).harnesses[0].status, 'ok');
});

test('#742 a startup @import of a skill file is detected with Windows separators', () => {
  const rulesBudget = {
    harnesses: [
      {
        harnessId: 'gemini',
        harness: 'Gemini / Antigravity',
        estimatedTokens: 50,
        files: [{ path: 'C:\\repo\\.agents\\skills\\x\\references\\deep.md', fileName: 'deep.md', scope: 'import', estimatedTokens: 50 }],
      },
    ],
  };
  const b = computeSkillContextBudget({ rulesBudget });
  assert.equal(b.harnesses[0].alwaysLoaded.skillImports.length, 1);
  const docImport = { harnesses: [{ ...rulesBudget.harnesses[0], files: [{ path: '/repo/docs/skills-overview.md', fileName: 'x', scope: 'import', estimatedTokens: 5 }] }] };
  assert.equal(computeSkillContextBudget({ rulesBudget: docImport }).harnesses[0].alwaysLoaded.skillImports.length, 0);
});

// ── Lint ──────────────────────────────────────────────────────────────────

function lint(skills, limits = null, rulesBudget = RULES_BUDGET) {
  const budget = computeSkillContextBudget({ rulesBudget, skills });
  return lintSkillDisclosure({ skills, rulesBudget, budget, limits });
}

test('#742 lint: description limits, spec maximum, and disable-model-invocation', () => {
  const long = fakeCopy('long', ['claude'], { desc: 'd'.repeat(300) });
  const huge = fakeCopy('huge', ['claude'], { desc: 'd'.repeat(SPEC_MAX_DESCRIPTION_CHARS + 1) });
  const quiet = fakeCopy('quiet', ['claude'], { desc: 'd'.repeat(300), disabled: true });
  const items = lint([long, huge, quiet], { maxDescriptionChars: 200 }, null);
  const desc = items.filter((i) => i.key.startsWith('skill-budget:description-chars:'));
  assert.deepEqual(desc.map((i) => [i.severity, i.title.split(':').pop().trim()]).sort(), [
    ['error', 'huge'],
    ['warn', 'long'],
  ]);
  assert.equal(lint([long], null, null).length, 0, 'default limit is the 1024-char spec maximum');
  assert.equal(lint([long], { maxDescriptionChars: false }, null).length, 0);
  assert.equal(lint([huge], { maxDescriptionChars: false }, null)[0].severity, 'error', 'the spec maximum always applies');
});

test('#742 lint: monolithic body without references/, broken references, and discovery total', () => {
  const mono = fakeCopy('mono', ['claude'], { body: 400 });
  const split = fakeCopy('split', ['claude'], { body: 400, refs: 1 });
  const broken = fakeCopy('broken', ['claude'], { dangling: [{ link: 'references/gone.md', line: 9, reason: 'missing' }] });
  const items = lint([mono, split, broken], null, null);
  const mono1 = items.filter((i) => i.key.startsWith('skill-budget:monolithic-body:'));
  assert.equal(mono1.length, 1);
  assert.match(mono1[0].title, /mono/);
  const br = items.find((i) => i.kind === 'skill-broken-reference');
  assert.equal(br.severity, 'error');
  assert.equal(br.line, 9);
  assert.equal(lint([mono], { maxBodyLines: false }, null).length, 0);
  assert.equal(lint([mono], { maxBodyLines: 500 }, null).length, 0);

  const many = Array.from({ length: 5 }, (_, i) => fakeCopy(`s${i}`, ['codex'], { desc: 'w'.repeat(400) }));
  const disc = lint(many, { maxDiscoveryTokens: 300 }, null).filter((i) => i.key === 'skill-budget:discovery-tokens:codex');
  assert.equal(disc.length, 1);
  assert.equal(disc[0].harness, 'codex');
  assert.equal(lint(many, null, null).filter((i) => i.key.startsWith('skill-budget:discovery')).length, 0);
});

test('#742 lint: Cursor alwaysApply without globs and startup skill imports are eager loads', () => {
  const items = lint([], null);
  const eager = items.filter((i) => i.kind === 'skill-eager-load');
  assert.deepEqual(eager.map((i) => i.key.split(':')[1]).sort(), ['cursor-always-apply', 'startup-import']);
  assert.match(eager.find((i) => i.key.includes('cursor')).title, /a\.mdc/, 'a rule with globs is not flagged');
  assert.equal(lint([], { requireCursorGlobs: false, allowStartupSkillImports: true }).length, 0);
});

test('#742 lint: an incomplete workspace scan is an error, never a clean result', () => {
  const items = lintSkillDisclosure({ skills: [], scanTruncatedAt: 1024 });
  assert.equal(items.length, 1);
  assert.equal(items[0].key, 'skill-budget:scan-incomplete');
  assert.equal(summarizeSkillLint(items).exitCode, 1);
});

test('#742 summarizeSkillLint exit codes: errors fail, warnings fail only with strict', () => {
  assert.deepEqual(summarizeSkillLint([]), { total: 0, errors: 0, warnings: 0, info: 0, ok: true, exitCode: 0 });
  assert.equal(summarizeSkillLint([{ severity: 'warn' }]).exitCode, 0);
  assert.equal(summarizeSkillLint([{ severity: 'warn' }], { strict: true }).exitCode, 1);
  assert.equal(summarizeSkillLint([{ severity: 'error' }, { severity: 'info' }]).exitCode, 1);
});

test('#742 resolveSkillLimits merges overrides and ignores null', () => {
  assert.deepEqual(resolveSkillLimits(null), { ...DEFAULT_SKILL_LIMITS });
  const r = resolveSkillLimits({ maxBodyLines: false, maxDescriptionChars: null, requireCursorGlobs: false });
  assert.equal(r.maxBodyLines, false);
  assert.equal(r.maxDescriptionChars, DEFAULT_SKILL_LIMITS.maxDescriptionChars);
  assert.equal(r.requireCursorGlobs, false);
});

// ── hm.json `skills` ──────────────────────────────────────────────────────

test('#742 hm.json accepts a `skills` limits block and rejects bad values', () => {
  const ok = validateProjectManifest({ skills: { maxDescriptionChars: 200, maxDiscoveryTokens: false, allowStartupSkillImports: true } });
  assert.equal(ok.valid, true);
  assert.deepEqual(ok.manifest.skills, { maxDescriptionChars: 200, maxDiscoveryTokens: false, allowStartupSkillImports: true });
  assert.deepEqual(validateProjectManifest({}).manifest.skills, {});
  const bad = validateProjectManifest({ skills: { maxBodyLines: 0, requireCursorGlobs: 'yes', extra: 1 } });
  assert.equal(bad.valid, false);
  assert.equal(bad.errors.length, 3);
  assert.equal(validateProjectManifest({ skills: [] }).valid, false);
});

// ── Disk collectors ───────────────────────────────────────────────────────

test('#742 collectWorkspaceSkills maps repo skill roots to harnesses and stays repo-only', (t) => {
  const sb = sandbox();
  t.after(() => rmTemp(sb.root));
  writeSkill(path.join(sb.cwd, '.claude', 'skills'), 'claude-only');
  writeSkill(path.join(sb.cwd, '.agents', 'skills'), 'shared');
  writeSkill(path.join(sb.cwd, '.cursor', 'skills'), 'cur');
  write(path.join(sb.cwd, '.claude', 'skills', 'no-skill-md', 'README.md'), 'x');
  const homeSkill = writeSkill(path.join(sb.homeDir, '.claude', 'skills'), 'home-skill');
  const linkedOut = trySymlink(path.dirname(homeSkill), path.join(sb.cwd, '.claude', 'skills', 'home-skill'), 'junction');
  const linkedIn = trySymlink(path.join(sb.cwd, '.agents', 'skills', 'shared'), path.join(sb.cwd, '.claude', 'skills', 'shared'), 'junction');

  const res = collectWorkspaceSkills({ cwd: sb.cwd, containmentRoots: [sb.cwd] });
  assert.equal(res.truncated, false);
  const got = res.skills;
  const byName = Object.fromEntries(got.map((s) => [s.name, s]));
  assert.deepEqual(byName['claude-only'].harnessIds, ['claude', 'opencode']);
  assert.deepEqual(byName.cur.harnessIds, ['cursor']);
  assert.equal(byName['home-skill'], undefined, 'a link out of the repository is skipped');
  assert.equal(byName['no-skill-md'], undefined);
  if (linkedIn) {
    assert.deepEqual(byName.shared.harnessIds.sort(), ['claude', 'codex', 'gemini', 'opencode']);
    assert.equal(got.filter((s) => s.name === 'shared').length, 1, 'one record per real SKILL.md');
  }
  if (!linkedOut) t.diagnostic('symlinks unavailable: outside-link case not exercised');
});

test('#798 collectWorkspaceSkills ignores ineligible entries at the cap and merges later aliases', (t) => {
  const sb = sandbox();
  t.after(() => rmTemp(sb.root));
  writeSkill(path.join(sb.cwd, '.claude', 'skills'), 'alpha');
  writeSkill(path.join(sb.cwd, '.claude', 'skills'), 'beta');
  write(path.join(sb.cwd, '.claude', 'skills', 'z-no-skill-md', 'README.md'), 'x');
  const homeSkill = writeSkill(path.join(sb.homeDir, '.claude', 'skills'), 'outside-skill');
  const linkedOut = trySymlink(path.dirname(homeSkill), path.join(sb.cwd, '.claude', 'skills', 'z-outside'), 'junction');
  const linkedOutAgents = trySymlink(path.dirname(homeSkill), path.join(sb.cwd, '.agents', 'skills', 'a-outside'), 'junction');
  const linkedAgents = trySymlink(path.join(sb.cwd, '.claude', 'skills', 'alpha'), path.join(sb.cwd, '.agents', 'skills', 'z-alpha-alias'), 'junction');
  const linkedCursor = trySymlink(path.join(sb.cwd, '.claude', 'skills', 'beta'), path.join(sb.cwd, '.cursor', 'skills', 'beta'), 'junction');

  const res = collectWorkspaceSkills({ cwd: sb.cwd, containmentRoots: [sb.cwd], limit: 2 });
  assert.equal(res.limit, 2);
  assert.equal(res.truncated, false, 'outside-repo links and non-skill entries at the cap must not set truncated');
  assert.deepEqual(res.skills.map((s) => s.name), ['alpha', 'beta']);
  const byName = Object.fromEntries(res.skills.map((s) => [s.name, s]));
  assert.equal(byName['outside-skill'], undefined);
  if (linkedAgents) {
    assert.deepEqual(byName.alpha.harnessIds.slice().sort(), ['claude', 'codex', 'gemini', 'opencode']);
  }
  if (linkedCursor) {
    assert.deepEqual(byName.beta.harnessIds.slice().sort(), ['claude', 'cursor', 'opencode']);
  }
  if (!linkedOut || !linkedOutAgents) t.diagnostic('symlinks unavailable: outside-link case not exercised');
});

test('#798 collectWorkspaceSkills sets truncated only for a new in-repo skill and still merges aliases after the cap', (t) => {
  const sb = sandbox();
  t.after(() => rmTemp(sb.root));
  writeSkill(path.join(sb.cwd, '.claude', 'skills'), 'alpha');
  writeSkill(path.join(sb.cwd, '.claude', 'skills'), 'beta');
  writeSkill(path.join(sb.cwd, '.claude', 'skills'), 'gamma');
  const linkedAgents = trySymlink(path.join(sb.cwd, '.claude', 'skills', 'alpha'), path.join(sb.cwd, '.agents', 'skills', 'alpha'), 'junction');
  const linkedCursor = trySymlink(path.join(sb.cwd, '.claude', 'skills', 'beta'), path.join(sb.cwd, '.cursor', 'skills', 'beta'), 'junction');

  const res = collectWorkspaceSkills({ cwd: sb.cwd, containmentRoots: [sb.cwd], limit: 2 });
  assert.equal(res.limit, 2);
  assert.equal(res.truncated, true, 'a third eligible in-repo skill must set truncated');
  assert.deepEqual(res.skills.map((s) => s.name), ['alpha', 'beta']);
  const byName = Object.fromEntries(res.skills.map((s) => [s.name, s]));
  if (linkedAgents) {
    assert.deepEqual(byName.alpha.harnessIds.slice().sort(), ['claude', 'codex', 'gemini', 'opencode']);
  }
  if (linkedCursor) {
    assert.deepEqual(byName.beta.harnessIds.slice().sort(), ['claude', 'cursor', 'opencode']);
  }
});

test('#798 collectWorkspaceSkills merges later aliases in the same root after truncation', (t) => {
  const sb = sandbox();
  t.after(() => rmTemp(sb.root));
  writeSkill(path.join(sb.cwd, '.claude', 'skills'), 'alpha');
  writeSkill(path.join(sb.cwd, '.agents', 'skills'), 'beta');
  writeSkill(path.join(sb.cwd, '.agents', 'skills'), 'gamma');
  const linkedSameRoot = trySymlink(
    path.join(sb.cwd, '.claude', 'skills', 'alpha'),
    path.join(sb.cwd, '.agents', 'skills', 'z-alpha-alias'),
    'junction',
  );

  const res = collectWorkspaceSkills({ cwd: sb.cwd, containmentRoots: [sb.cwd], limit: 2 });
  assert.equal(res.truncated, true);
  assert.deepEqual(res.skills.map((s) => s.name), ['alpha', 'beta']);
  const byName = Object.fromEntries(res.skills.map((s) => [s.name, s]));
  if (linkedSameRoot) {
    assert.deepEqual(byName.alpha.harnessIds.slice().sort(), ['claude', 'codex', 'gemini', 'opencode']);
  }
});

test('#798 collectWorkspaceSkills validates limit option edge cases', (t) => {
  const sb = sandbox();
  t.after(() => rmTemp(sb.root));
  const homeSkill = writeSkill(path.join(sb.homeDir, '.claude', 'skills'), 'outside-only');
  const linkedOut = trySymlink(path.dirname(homeSkill), path.join(sb.cwd, '.claude', 'skills', 'outside-only'), 'junction');

  const zeroOutside = collectWorkspaceSkills({ cwd: sb.cwd, containmentRoots: [sb.cwd], limit: 0 });
  assert.equal(zeroOutside.limit, 0);
  assert.equal(zeroOutside.truncated, false);
  assert.equal(zeroOutside.skills.length, 0);

  writeSkill(path.join(sb.cwd, '.claude', 'skills'), 'alpha');
  const zeroInRepo = collectWorkspaceSkills({ cwd: sb.cwd, containmentRoots: [sb.cwd], limit: 0 });
  assert.equal(zeroInRepo.limit, 0);
  assert.equal(zeroInRepo.truncated, true);
  assert.equal(zeroInRepo.skills.length, 0);

  for (const badLimit of [-1, Number.NaN, 1.5, undefined]) {
    const res = collectWorkspaceSkills({ cwd: sb.cwd, containmentRoots: [sb.cwd], limit: badLimit });
    assert.equal(res.limit, 1024);
    assert.equal(res.truncated, false);
    assert.deepEqual(res.skills.map((s) => s.name), ['alpha']);
  }
  if (!linkedOut) t.diagnostic('symlinks unavailable: outside-only case not exercised');
});

test('#742 scanSkills measures disclosure only when asked', (t) => {
  const sb = sandbox();
  t.after(() => rmTemp(sb.root));
  writeSkill(path.join(sb.homeDir, '.claude', 'skills'), 'measured', { body: 'See references/missing.md\n' });
  const plain = scanSkills({ homeDir: sb.homeDir, cwd: sb.cwd });
  assert.equal(plain[0].disclosure, undefined);
  const measured = scanSkills({ homeDir: sb.homeDir, cwd: sb.cwd, measureDisclosure: true });
  assert.equal(measured[0].disclosure.tier2.lines, 1);
  assert.deepEqual(measured[0].disclosure.danglingReferences.map((r) => r.link), ['references/missing.md']);
  const copies = skillCopiesFromScan(measured);
  assert.deepEqual(copies[0].harnessIds, ['claude', 'opencode']);
});

// ── Doctor integration ────────────────────────────────────────────────────

function seedRepo(sb) {
  fs.mkdirSync(path.join(sb.cwd, '.git'), { recursive: true });
  write(path.join(sb.cwd, 'CLAUDE.md'), '# Project\n\n@.claude/skills/eager/SKILL.md\n');
  writeSkill(path.join(sb.cwd, '.claude', 'skills'), 'eager', { body: 'Eager body.\n' });
  writeSkill(path.join(sb.cwd, '.claude', 'skills'), 'linky', { body: 'Load [it](references/absent.md).\n' });
  write(path.join(sb.cwd, '.cursor', 'rules', 'always.mdc'), '---\ndescription: d\nalwaysApply: true\n---\nRule.\n');
}

test('#742 hm doctor --project reports skill-budget, skill-eager-load, and skill-broken-reference', async (t) => {
  const sb = sandbox();
  t.after(() => rmTemp(sb.root));
  seedRepo(sb);
  const audit = await runProjectDoctorAudit({ cwd: sb.cwd });
  const kinds = new Set(audit.items.map((i) => i.kind));
  assert.ok(kinds.has('skill-broken-reference'));
  assert.ok(kinds.has('skill-eager-load'));
  const broken = audit.items.find((i) => i.kind === 'skill-broken-reference');
  assert.equal(broken.relPath, '.claude/skills/linky/SKILL.md');
  assert.equal(broken.line, 5);
  assert.equal(audit.exitCode, 1, 'a broken reference is an error');
  assert.ok(audit.items.some((i) => i.key.startsWith('skill-eager-load:startup-import:claude:')));
  assert.ok(audit.items.some((i) => i.key.startsWith('skill-eager-load:cursor-always-apply:')));

  const json = JSON.parse(formatProjectAuditJson(audit));
  const claude = json.skillBudget.harnesses.find((h) => h.harnessId === 'claude');
  assert.equal(claude.alwaysLoaded.skillCount, 2);
  assert.equal(claude.alwaysLoaded.skillImports[0].path, '.claude/skills/eager/SKILL.md');
  assert.ok(!JSON.stringify(json.skillBudget).includes(sb.root), 'skill budget paths are repo-relative');

  write(path.join(sb.cwd, 'hm.json'), JSON.stringify({ skills: { allowStartupSkillImports: true, requireCursorGlobs: false } }));
  const relaxed = await runProjectDoctorAudit({ cwd: sb.cwd });
  assert.equal(relaxed.items.filter((i) => i.kind === 'skill-eager-load').length, 0);
});

function assertCombinedHint(text) {
  assert.match(text, /Run `hm skills --budget` for combined rules \+ skills\./);
  assert.match(text, /Use `hm rules --budget` for a rules-file breakdown\./);
  assert.ok(text.indexOf('hm skills --budget') < text.indexOf('hm rules --budget'));
}

test('#1211 startup guidance covers skills alone and leaves unrelated file limits alone', () => {
  const rules = { harnesses: [] };
  const budget = {
    thresholds: { warnTokens: 4000, errorTokens: 8000 },
    harnesses: [{
      harnessId: 'codex', harness: 'Codex', status: 'error',
      alwaysLoaded: { totalTokens: 8100, rulesTokens: 0, skillDescriptionTokens: 8100, skillCount: 40 },
    }],
  };
  const [item] = startupBudgetFindings(rules, budget);
  assert.equal(item.path, null);
  assert.match(item.detail, /8000 token budget threshold/);
  assertCombinedHint(item.detail);
  const steps = buildTier3RemediationSteps(item);
  assertCombinedHint(steps[0]);
  assert.match(steps.join(' '), /skill descriptions/);
  assert.doesNotMatch(steps.join(' '), /affected config file/);
  const fileSteps = buildTier3RemediationSteps({ kind: 'instruction-size', key: 'instruction-size:claude-lines:example' });
  assert.doesNotMatch(fileSteps.join(' '), /hm skills --budget/);
});

test('#742 #1211 host and project Doctor count skill descriptions when rules alone are under budget', async (t) => {
  const sb = sandbox();
  t.after(() => rmTemp(sb.root));
  fs.mkdirSync(path.join(sb.cwd, '.git'), { recursive: true });
  write(path.join(sb.cwd, 'CLAUDE.md'), 'r'.repeat(3600 * 4));
  for (let i = 0; i < 4; i++) writeSkill(path.join(sb.cwd, '.claude', 'skills'), `s${i}`, { description: 'w'.repeat(500) });
  const audit = await runProjectDoctorAudit({ cwd: sb.cwd });
  const item = audit.items.find((i) => i.key === 'instruction-size:startup-budget:claude');
  assert.ok(item, 'rules alone (3600 tok) are under 4000; rules + descriptions are over');
  assert.match(item.detail, /plus 4 auto-invocable skill description\(s\)/);
  assertCombinedHint(item.detail);
  const diag = runDoctorDiagnostics({ harnesses: [], homeDir: sb.homeDir, cwd: sb.cwd, pathEnv: '', env: {} });
  const host = diag.items.find((i) => i.key === item.key);
  assert.equal(host?.severity, 'warn');
  assertCombinedHint(host.detail);
  assertCombinedHint(buildTier3RemediationSteps(host)[0]);
  const rules = runHm(['rules', '--budget', '--json'], sb);
  assert.equal(rules.status, 0, rules.stderr);
  assert.equal(JSON.parse(rules.stdout).harnesses.find((h) => h.harnessId === 'claude').status, 'ok');
  const combined = runHm(['skills', '--budget', '--json'], sb);
  assert.equal(combined.status, 0, combined.stderr);
  assert.equal(JSON.parse(combined.stdout).harnesses.find((h) => h.harnessId === 'claude').status, 'warn');
});

test('#742 hm doctor (host) adds progressive-disclosure findings', (t) => {
  const sb = sandbox();
  t.after(() => rmTemp(sb.root));
  seedRepo(sb);
  const diag = runDoctorDiagnostics({ harnesses: [], homeDir: sb.homeDir, cwd: sb.cwd, pathEnv: '', env: {} });
  assert.ok(diag.items.some((i) => i.kind === 'skill-broken-reference'));
  assert.ok(diag.items.some((i) => i.kind === 'skill-eager-load'));
  for (const kind of ['skill-budget', 'skill-eager-load', 'skill-broken-reference']) {
    assert.equal(DOCTOR_KIND_META[kind].category, 'ecosystem');
  }
});

// ── CLI ───────────────────────────────────────────────────────────────────

test('#1204 hm doctor --ci explains a failing skill check in normal text', (t) => {
  const sb = sandbox();
  t.after(() => rmTemp(sb.root));
  seedRepo(sb);
  writeSkill(path.join(sb.cwd, '.claude', 'skills'), 'mono', { body: 'line\n'.repeat(301) });
  const result = runHm(['doctor', '--ci'], sb);
  assert.equal(result.status, 1, result.stderr);
  const text = result.stdout.replace(/\s+/g, ' ');
  assert.match(text, /\[error\] \[manual\] skill-broken-reference/);
  assert.match(text, /references\/absent\.md/);
  assert.match(text, /linky[\\/]SKILL\.md:5/);
  assert.match(text, /\[warn\] \[diff\] skill-budget/);
  assert.match(text, /mono[\\/]SKILL\.md:1/);
  assert.match(text, /\[warn\] \[diff\] skill-eager-load/);
  assert.match(text, /always\.mdc:1/);
  assert.match(text, /Summary: .*error/);
});

test('#742 CLI: hm skills lint exit codes with --ci and --strict', (t) => {
  const sb = sandbox();
  t.after(() => rmTemp(sb.root));
  fs.mkdirSync(path.join(sb.cwd, '.git'), { recursive: true });
  writeSkill(path.join(sb.cwd, '.claude', 'skills'), 'fine');

  const clean = runHm(['skills', 'lint', '--ci'], sb);
  assert.equal(clean.status, 0, clean.stderr);
  assert.match(clean.stdout, /PASS/);

  writeSkill(path.join(sb.cwd, '.claude', 'skills'), 'mono', { body: 'line\n'.repeat(301) });
  const warnOnly = runHm(['skills', 'lint', '--ci'], sb);
  assert.equal(warnOnly.status, 0, 'warnings alone pass without --strict');
  const strict = runHm(['skills', 'lint', '--ci', '--strict', '--json'], sb);
  assert.equal(strict.status, 1);
  const payload = JSON.parse(strict.stdout);
  assert.equal(payload.mode, 'skills-lint');
  assert.equal(payload.strict, true);
  assert.equal(payload.summary.warnings, 1);
  assert.equal(payload.items[0].path, '.claude/skills/mono/SKILL.md');

  writeSkill(path.join(sb.cwd, '.claude', 'skills'), 'broken', { body: 'See `references/none.md`.\n' });
  const failing = runHm(['skills', 'lint', '--cwd', sb.cwd], sb, sb.root);
  assert.equal(failing.status, 1);
  assert.match(failing.stdout, /Broken link references\/none\.md/);

  write(path.join(sb.cwd, 'hm.json'), '{"skills":{"maxBodyLines":"x"}}');
  const badManifest = runHm(['skills', 'lint', '--json'], sb);
  assert.equal(badManifest.status, 1);
  assert.ok(JSON.parse(badManifest.stdout).items.some((i) => i.kind === 'project-manifest-invalid'));
});

test('#742 CLI: hm doctor --project --ci fails on a broken skill reference', (t) => {
  const sb = sandbox();
  t.after(() => rmTemp(sb.root));
  fs.mkdirSync(path.join(sb.cwd, '.git'), { recursive: true });
  writeSkill(path.join(sb.cwd, '.agents', 'skills'), 'broken', { body: '[x](references/none.md)\n' });
  const res = runHm(['doctor', '--project', '--ci', '--format', 'github'], sb);
  assert.equal(res.status, 1, res.stderr);
  assert.match(res.stdout, /file=\.agents\/skills\/broken\/SKILL\.md,line=5/);
});

test('#742 CLI: hm skills --budget --json reports per-harness tiers from an isolated home', (t) => {
  const sb = sandbox();
  t.after(() => rmTemp(sb.root));
  write(path.join(sb.homeDir, '.claude', 'CLAUDE.md'), 'global rules\n');
  writeSkill(path.join(sb.homeDir, '.claude', 'skills'), 'auto');
  writeSkill(path.join(sb.homeDir, '.claude', 'skills'), 'manual', { extraFm: 'disable-model-invocation: true\n' });
  writeSkill(path.join(sb.cwd, '.codex', 'skills'), 'repo-codex');
  writeSkill(path.join(sb.cwd, '.claude', 'skills'), 'both');
  fs.mkdirSync(path.join(sb.cwd, '.cursor', 'skills'), { recursive: true });
  const bothLinked = trySymlink(path.join(sb.cwd, '.claude', 'skills', 'both'), path.join(sb.cwd, '.cursor', 'skills', 'both'), 'junction');
  const res = runHm(['skills', '--budget', '--json'], sb);
  assert.equal(res.status, 0, res.stderr);
  const out = JSON.parse(res.stdout);
  const claude = out.harnesses.find((h) => h.harnessId === 'claude');
  assert.equal(claude.alwaysLoaded.skillCount, 2, "auto (home) + both (repo)");
  assert.equal(claude.onDemand.disabledSkillCount, 1);
  assert.ok(claude.alwaysLoaded.rulesTokens > 0);
  assert.ok(out.harnesses.some((h) => h.harnessId === 'codex' && h.alwaysLoaded.skillCount === 1));
  const auto = out.skills.find((s) => s.name === 'auto');
  assert.equal(auto.path, '~/.claude/skills/auto/SKILL.md', 'home paths are shown as ~/');
  assert.ok(auto.tier1.estimatedTokens > 0);
  if (bothLinked) {
    const both = out.skills.filter((s) => s.name === 'both');
    assert.equal(both.length, 1, 'one record per real SKILL.md');
    assert.ok(both[0].harnessIds.includes('claude') && both[0].harnessIds.includes('cursor'), both[0].harnessIds.join(','));
  }

  const text = runHm(['skills', '--budget'], sb);
  assert.equal(text.status, 0, text.stderr);
  assert.match(text.stdout, /ALWAYS/);
  assert.match(text.stdout, /1 disable-model-invocation/);
  const plain = runHm(['skills', '--budget', '--plain'], sb);
  assert.equal(plain.status, 0);
  assert.ok(plain.stdout.split('\n').some((l) => l.startsWith('Claude Code\t')));
});

test('#742 CLI: usage errors exit 2', (t) => {
  const sb = sandbox();
  t.after(() => rmTemp(sb.root));
  for (const args of [
    ['skills', '--strict'],
    ['skills', 'lint', '--budget'],
    ['skills', '--budget', '--diff', 'x'],
    ['skills', '--cwd', '.'],
    ['skills', 'sync', 'x', '--budget'],
    ['skills', 'lint', 'extra'],
    ['skills', 'lint', '--cwd', path.join(sb.root, 'missing')],
  ]) {
    const res = runHm(args, sb);
    assert.equal(res.status, 2, `${args.join(' ')} -> ${res.status}: ${res.stderr}`);
  }
});

test('#742 auditRulesBudget keeps Cursor globs on alwaysApply entries', (t) => {
  const sb = sandbox();
  t.after(() => rmTemp(sb.root));
  write(path.join(sb.cwd, '.cursor', 'rules', 'g.mdc'), '---\nalwaysApply: true\nglobs: ["*.ts"]\n---\nx\n');
  const b = auditRulesBudget({ homeDir: null, cwd: sb.cwd, includeGlobal: false });
  const f = b.harnesses.find((h) => h.harnessId === 'cursor').files[0];
  assert.deepEqual(f.globs, ['*.ts']);
});
