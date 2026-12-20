import test, { describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  extractTier3Links,
  findDanglingTier3Links,
  collectWorkspaceSkills,
  countChars,
  measureSkillDisclosure,
  measureTier3,
  parseSkillDisclosure,
  measureSkillFile,
} from '../../src/ecosystem/skill-tiers.js';
import { isExternalRepoSlug } from '../../src/ecosystem/skill-link-context.js';
import {
  lintSkillDisclosure,
  SKILL_SCOPE_HARNESSES,
  DEFAULT_SKILL_LIMITS,
  SPEC_MAX_DESCRIPTION_CHARS,
  computeSkillContextBudget,
  resolveSkillLimits,
  skillCopiesFromScan,
  summarizeSkillLint,
} from '../../src/ecosystem/skill-budget.js';
import { runProjectDoctorAudit, formatProjectAuditJson } from '../../src/project-audit.js';
import { runDoctorDiagnostics } from '../../src/doctor.js';
import { buildTier3RemediationSteps } from '../../src/doctor-tier3.js';
import { startupBudgetFindings } from '../../src/doctor/skill-budget.js';
import { rmTemp } from '../helpers/rm-temp.js';
import { scanSkills, parseSkillFrontmatter } from '../../src/ecosystem/skills.js';
import { buildEcosystemInspectorPanel } from '../../src/tui/ecosystem.js';
import { stripAnsi } from '../../src/ansi.js';
import { getInstalledUnifiedList } from '../../src/tui/lists.js';
import { buildInspectorPanel } from '../../src/tui/render-panels.js';
import { createInitialTuiState, TABS } from '../../src/tui/state.js';
import { installedPluginSkillRoots } from '../../src/skill-roots.js';
import { actOnLargeSkill } from '../../src/skill-size-actions.js';
import { keptFile, largeSkillFinding, leanCatalog, measureSkillFootprint } from '../../src/skill-overlap.js';
import { loadBundledRegistry } from '../../src/registry.js';
import {
  getItemFixTier,
  FIX_TIERS,
  FIXABLE_DOCTOR_KINDS,
  planDoctorFix,
  planDoctorFixes,
  applyDoctorFix,
} from '../../src/doctor-fixers.js';
import { validateCliJsonPayload } from '../../src/json-contracts.js';
import { getBackupSnapshot, restoreBackupSnapshot } from '../../src/backup.js';
import { auditRulesBudget, parseMdcFrontmatter } from '../../src/ecosystem/rules.js';
import { validateProjectManifest } from '../../src/project-manifest.js';
import { DOCTOR_KIND_META } from '../../src/doctor-kinds.js';
import {
  extractFrontmatterRaw,
  parseMarkdownH2Sections,
  slugifyHeading,
  buildSkillSplitPreview,
  planSkillSplit,
  applySkillSplit,
} from '../../src/ecosystem/skill-split.js';
import {
  parseGlobListInput,
  suggestCursorGlobs,
  transformCursorMdcLazyLoad,
  transformClaudeSkillLazyLoad,
  planCursorRuleLazyLoad,
  planClaudeSkillLazyLoad,
  applyFrontmatterToggle,
} from '../../src/ecosystem/lazy-load-toggles.js';

describe('skill-broken-ref-external-prose-1023', () => {
// #1023: avoid skill-broken-reference false positives on external-repo prose,
// illustrative/placeholder script examples, and `<!-- hm-external -->` opt-out markers.


const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const BIN_PATH = path.join(REPO_ROOT, 'bin', 'hm.js');

function sandbox() {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'hm-1023-')));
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

function writeSkill(root, name, body) {
  const file = path.join(root, name, 'SKILL.md');
  write(file, `---\nname: ${name}\ndescription: Test skill ${name}.\n---\n${body}`);
  return file;
}

function runHm(args, sb) {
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
    cwd: sb.cwd,
    env,
    encoding: 'utf8',
    shell: false,
    windowsHide: true,
    timeout: 60_000,
  });
}

test('#1023 skips prose paths attributed to an external repository', () => {
  const body = [
    'Or run `scripts/bootstrap-repo.ps1` / `scripts/bootstrap-repo.sh` from `owner/repo` (syncs all universal labels; pass `-PruneDefaults`).',
    'Or run `scripts/bootstrap-repo.ps1` / `scripts/bootstrap-repo.sh` from `example-org/.github`.',
    'Run `pwsh scripts/bootstrap.ps1` (Windows) / `bash scripts/bootstrap.sh` (POSIX) from `acme/tooling`.',
    'Run `scripts/a.sh`, `scripts/b.sh`, or `scripts/c.sh` from `acme/tooling`.',
    'From `acme/tooling`, run `scripts/setup.sh` and `scripts/teardown.sh`.',
    "Use `acme/tooling`'s `scripts/sync.sh` to mirror labels.",
    'Invoke `acme/tooling:scripts/colon-ref.sh` when bootstrapping.',
    'Run `scripts/paren.sh` (from `acme/tooling`).',
    'Run `scripts/url.sh` from https://github.com/acme/tooling.',
    'Run `scripts/mdrepo.sh` from [acme/tooling](https://github.com/acme/tooling).',
    'See [`scripts/linked-label.sh`](https://github.com/acme/tooling/blob/main/scripts/linked-label.sh) for details.',
    'See [`scripts/build[ci.sh`](https://github.com/acme/tooling/blob/main/scripts/build.sh) for details.',
    'Run `scripts/other.sh` from another repo or `scripts/target.sh` in the target repository.',
    'Run `scripts/explicit.sh` from the repo `acme/tool.js`.',
  ].join('\n');
  assert.deepEqual(extractTier3Links(body, 1), []);
});

test('#1023 still flags local missing links in separate sentences, non-repo slash pairs, or Markdown hyperlinks', () => {
  const body = [
    'Run `scripts/bootstrap.sh` from `acme/tooling`. Also read `references/missing.md`.',
    'Run `scripts/check.sh` in ci/cd pipelines.',
    'Run `scripts/platform.sh` on macos/linux hosts.',
    'Copy `scripts/dest.sh` from `references/template.md`.',
    'When Node runs, run `node scripts/detect.js --file <input>` from that directory before the audit, taking `--context` from the [mode mapping](https://github.com/example-org/example-repo/blob/main/references/patterns.md#modes).',
    'Explicit link [bootstrap](scripts/md-target.sh) from `acme/tooling`.',
    'Download the schema from `acme/tooling`, then run the bundled `scripts/after-then.sh`.',
    'Explicit ellipsis link [guide](references/v1...v2.md) and traversal `references/../../v1...v2.md`.',
  ].join('\n');
  assert.deepEqual(
    extractTier3Links(body, 10),
    [
      { link: 'references/missing.md', line: 10 },
      { link: 'scripts/check.sh', line: 11 },
      { link: 'scripts/platform.sh', line: 12 },
      { link: 'references/template.md', line: 13 },
      { link: 'scripts/dest.sh', line: 13 },
      { link: 'scripts/detect.js', line: 14 },
      { link: 'scripts/md-target.sh', line: 15 },
      { link: 'scripts/after-then.sh', line: 16 },
      { link: 'references/v1...v2.md', line: 17 },
      { link: 'references/../../v1...v2.md', line: 17 },
    ],
  );
});

test('#1023 skips illustrative/placeholder script examples and template/glob tokens in prose', () => {
  const body = [
    'Invoke bundled scripts through their interpreter in the prose (`bash scripts/tool.sh`, `node scripts/tool.js`), never by bare path: a bare `scripts/tool.sh` fails there.',
    'Generic names: `scripts/foo.sh`, `scripts/bar.py`, `scripts/script.sh`, `scripts/my-script.sh`, `references/placeholder.md`, `references/topic-name.md`.',
    'Templates and globs: `scripts/<name>.sh`, `scripts/run-<target>.sh`, `references/api-*.md`, `scripts/....sh`.',
    'Run a bundled helper (e.g., `bash scripts/check.sh` or `node scripts/fmt.js`).',
    'For example, run `bash scripts/verify.sh` before committing.',
    'Keep helper tools such as `scripts/lint.sh` or `references/api.md` modular.',
    'Example: `scripts/demo-run.sh` prints JSON.',
  ].join('\n');
  assert.deepEqual(extractTier3Links(body, 1), []);
});

test('#1023 keeps real links when e.g. is closed earlier, when emphasized, or when a Markdown link uses a placeholder name', () => {
  const body = [
    'For linting (e.g. ESLint), run `scripts/lint.sh`.',
    'Run *important scripts/emphasized.sh* directly.',
    'See [the tool](scripts/tool.sh) for usage.',
    'Read `references/example.md` before starting.',
    'For example, run `scripts/reused.sh`.',
    'Then run [the real script](scripts/reused.sh).',
  ].join('\n');
  assert.deepEqual(extractTier3Links(body, 1), [
    { link: 'scripts/lint.sh', line: 1 },
    { link: 'scripts/emphasized.sh', line: 2 },
    { link: 'scripts/tool.sh', line: 3 },
    { link: 'references/example.md', line: 4 },
    { link: 'scripts/reused.sh', line: 6 },
  ]);
});

test('#1023 supports <!-- hm-external --> opt-out directives (inline, next-line, region, CRLF) without bypassing traversal checks', (t) => {
  const sb = sandbox();
  t.after(() => rmTemp(sb.root));
  const skillDir = path.join(sb.root, 'skill');
  fs.mkdirSync(skillDir, { recursive: true });
  const body = [
    'Run `scripts/inline-optout.sh` <!-- hm-external -->',
    'Run `scripts/reason-optout.sh` <!-- hm-external: lives in upstream repo -->',
    'Run `scripts/ignore-optout.sh` <!-- hm-ignore: skill-broken-reference -->',
    '<!-- hm-external -->',
    '',
    'Run `scripts/next-line-optout.sh`',
    'Run `scripts/still-checked-after-next-line.sh`',
    '<!-- hm-external-start -->',
    'Run `scripts/region-a.sh`',
    'See [region link](references/region-b.md)',
    '<!-- hm-external-end -->',
    'Run `scripts/after-region.sh`',
    '<!-- hm-ignore-start: unrelated-rule -->',
    'Run `scripts/not-suppressed-by-unrelated-rule.sh`',
    '<!-- commented out scripts/in-comment.sh -->',
    'Document `<!-- hm-external -->` while linking `scripts/code-quoted-comment.sh`.',
    'Traversal must never be suppressed: `references/../../escape.md` <!-- hm-external -->',
    'Encoded traversal: `references/%2e%2e/%2e%2e/escape2.md` from `acme/tooling`.',
  ].join('\r\n');

  const dangling = findDanglingTier3Links(body, skillDir, 5);
  assert.deepEqual(dangling, [
    { link: 'scripts/still-checked-after-next-line.sh', line: 11, reason: 'missing' },
    { link: 'scripts/after-region.sh', line: 16, reason: 'missing' },
    { link: 'scripts/not-suppressed-by-unrelated-rule.sh', line: 18, reason: 'missing' },
    { link: 'scripts/code-quoted-comment.sh', line: 20, reason: 'missing' },
    { link: 'references/../../escape.md', line: 21, reason: 'outside-skill' },
    { link: 'references/%2e%2e/%2e%2e/escape2.md', line: 22, reason: 'outside-skill' },
  ]);
});

test('#1023 isExternalRepoSlug validates owner/repo slugs accurately', () => {
  assert.equal(isExternalRepoSlug('owner/repo'), true);
  assert.equal(isExternalRepoSlug('`example-org/.github`'), true);
  assert.equal(isExternalRepoSlug('acme/tool-kit'), true);
  assert.equal(isExternalRepoSlug('acme/tool.js', { explicitRepoWord: true }), true);
  assert.equal(isExternalRepoSlug('acme/tool.js'), false);
  assert.equal(isExternalRepoSlug('references/guide.md'), false);
  assert.equal(isExternalRepoSlug('scripts/run.sh'), false);
  assert.equal(isExternalRepoSlug('ci/cd'), false);
  assert.equal(isExternalRepoSlug('macos/linux'), false);
  assert.equal(isExternalRepoSlug('a/b'), false);
  assert.equal(isExternalRepoSlug('org/..'), false);
  assert.equal(isExternalRepoSlug('org/a/b'), false);
});

test('#1023 extractTier3Links stays linear on hostile lines with many skipped prose matches', () => {
  const increasingTicks = Array.from({ length: 400 }, (_, i) => '`'.repeat(i + 1)).join(' ');
  const hostileLines = [
    'scripts/tool.sh '.repeat(15_000),
    `${'from '.repeat(10_000)}\`scripts/a.sh\``,
    `${'`'.repeat(20_000)} scripts/tool.sh`,
    `${increasingTicks} scripts/tool.sh`,
    'scripts/run-<name '.repeat(5_000),
    `${'('.repeat(20_000)} scripts/tool.sh`,
    `${'<!-- '.repeat(10_000)} scripts/missing.sh`,
    `${'](https://example.com) '.repeat(5_000)}${'scripts/tool.sh '.repeat(1_000)}`,
    'acme/tooling:scripts/build.sh '.repeat(5_000),
    `For example \`${':scripts/check.sh'.repeat(5_000)}\`.`,
    `---${' '.repeat(40_000)}X`,
    `${'`x` '.repeat(10_000)}<!-- end -->`,
  ].join('\n');
  const started = process.hrtime.bigint();
  const links = extractTier3Links(hostileLines);
  const ms = Number(process.hrtime.bigint() - started) / 1e6;
  assert.ok(links.length <= 64);
  assert.ok(ms < 1500, `scan took ${ms} ms`);
});

test('#1023 review regressions: whitespace/ref Markdown links, inline-code links, nested brackets, emphasis/HTML suffixes', () => {
  const body = [
    'See [run]( scripts/tool.sh ) and [alt]( <scripts/script.sh> ).',
    '[ref-tool]: scripts/foo.sh',
    '  [ref-angle]: <scripts/bar.sh>',
    'For example, link `[tool](scripts/example-in-code.sh)` or `[run](scripts/tool.sh)` in prose.',
    'See [scripts/build-nested.sh [Linux]](https://example.com/build.sh) for CI.',
    'Run **node scripts/detect-bold.js**.',
    'Run *scripts/detect-italic.js*.',
    'scripts/validate.sh<br>scripts/after-br.sh',
    '<code>scripts/in-html-code.sh</code>',
    'Globs still skipped: `scripts/sub/**/a.sh`, `scripts/build**.sh`, `references/api-*.md`, `scripts/run-<target>.sh`.',
  ].join('\n');
  assert.deepEqual(extractTier3Links(body, 1), [
    { link: 'scripts/tool.sh', line: 1 },
    { link: 'scripts/script.sh', line: 1 },
    { link: 'scripts/foo.sh', line: 2 },
    { link: 'scripts/bar.sh', line: 3 },
    { link: 'scripts/detect-bold.js', line: 6 },
    { link: 'scripts/detect-italic.js', line: 7 },
    { link: 'scripts/validate.sh', line: 8 },
    { link: 'scripts/after-br.sh', line: 8 },
    { link: 'scripts/in-html-code.sh', line: 9 },
  ]);
});

test('#1023 review regressions: clause boundaries, bare slash-pairs, backticked URLs, bare comma lists, and masked comments', () => {
  const body = [
    'Fetch the schema from `acme/tooling`, but run the bundled `scripts/check-but.sh` locally.',
    'In TypeScript/JavaScript projects, run `scripts/build-ts.sh`.',
    'Run `scripts/bare-repo.sh` from acme/tooling repo.',
    'Run `scripts/backtick-url.sh` from `https://github.com/acme/tooling`.',
    'Run scripts/comma-a.sh, scripts/comma-b.sh from `acme/tooling`.',
    'Fill in the placeholder values, then run `scripts/deploy-after-placeholder.sh`.',
    'Fill in the placeholder values and run `scripts/deploy-with-placeholder.sh`.',
    'For example, use ESLint, but always run `scripts/check-after-but.sh`.',
    'Use the illustrative layout with `scripts/render-real.sh`.',
    'Run <!-- for example --> `scripts/hidden-example-comment.sh`.',
    'Run `scripts/hidden-repo-comment.sh` <!-- from `acme/tooling` -->.',
  ].join('\n');
  assert.deepEqual(extractTier3Links(body, 1), [
    { link: 'scripts/check-but.sh', line: 1 },
    { link: 'scripts/build-ts.sh', line: 2 },
    { link: 'scripts/deploy-after-placeholder.sh', line: 6 },
    { link: 'scripts/deploy-with-placeholder.sh', line: 7 },
    { link: 'scripts/check-after-but.sh', line: 8 },
    { link: 'scripts/render-real.sh', line: 9 },
    { link: 'scripts/hidden-example-comment.sh', line: 10 },
    { link: 'scripts/hidden-repo-comment.sh', line: 11 },
  ]);
});

test('#1023 review regressions: spaced rule directives, multiline HTML comments, fence clearing next-line opt-out, and soft-wrapped paragraphs', () => {
  const body = [
    '<!-- hm-ignore-start : unrelated-rule -->',
    'Run `scripts/spaced-unrelated-start.sh`.',
    '<!-- hm-external-start -->',
    '<!-- hm-ignore-end : unrelated-rule -->',
    'Run `scripts/still-in-external-region.sh`.',
    '<!-- hm-external-end -->',
    '<!--',
    'Deprecated:',
    'Run `scripts/in-multiline-comment.sh`.',
    '--> Run `scripts/after-multiline-close.sh`.',
    '<!-- hm-external -->',
    '```sh',
    'scripts/inside-fence.sh',
    '```',
    'Run `scripts/after-fence.sh`.',
    '',
    'Run `scripts/wrapped-ext.sh` from',
    '`acme/tooling`.',
    '',
    'For example,',
    'run `scripts/wrapped-example.sh` before committing.',
    '',
    '## For example',
    'Run `scripts/after-heading.sh`.',
    '',
    '- Run `scripts/wrapped-list-ext.sh` from',
    '  `acme/tooling`.',
    '- Run `scripts/next-list-item.sh`.',
    '',
    '> Run `scripts/wrapped-quote-ext.sh` from',
    '> `acme/tooling`.',
    '',
    'Case | Script',
    '--- | ---',
    'For example, | test',
    'Required | `scripts/table-no-leading-pipe.sh`',
  ].join('\n');
  assert.deepEqual(extractTier3Links(body, 1), [
    { link: 'scripts/spaced-unrelated-start.sh', line: 2 },
    { link: 'scripts/after-multiline-close.sh', line: 10 },
    { link: 'scripts/after-fence.sh', line: 15 },
    { link: 'scripts/after-heading.sh', line: 24 },
    { link: 'scripts/next-list-item.sh', line: 28 },
    { link: 'scripts/table-no-leading-pipe.sh', line: 36 },
  ]);
});

test('#1023 integration: hm doctor, hm doctor --project, and hm skills lint pass cleanly on external/illustrative skills and show opt-out guidance on real errors', async (t) => {
  const sb = sandbox();
  t.after(() => rmTemp(sb.root));
  fs.mkdirSync(path.join(sb.cwd, '.git'), { recursive: true });

  writeSkill(
    path.join(sb.cwd, '.agents', 'skills'),
    'triage-demo',
    'Or run `scripts/bootstrap-repo.ps1` / `scripts/bootstrap-repo.sh` from `example-org/.github`.\n',
  );
  writeSkill(
    path.join(sb.cwd, '.agents', 'skills'),
    'writing-demo',
    'Invoke bundled scripts through their interpreter (`bash scripts/tool.sh`, `node scripts/tool.js`), never a bare `scripts/tool.sh`.\n',
  );
  writeSkill(
    path.join(sb.cwd, '.agents', 'skills'),
    'marked-external',
    'Run `scripts/custom-external.sh` <!-- hm-external -->\n',
  );

  // Project doctor audit should report zero skill-broken-reference findings.
  const cleanAudit = await runProjectDoctorAudit({ cwd: sb.cwd });
  assert.equal(
    cleanAudit.items.filter((i) => i.kind === 'skill-broken-reference').length,
    0,
    JSON.stringify(cleanAudit.items),
  );
  assert.equal(cleanAudit.exitCode, 0);

  // Host doctor diagnostics should also report zero skill-broken-reference findings.
  const hostDiag = runDoctorDiagnostics({ harnesses: [], homeDir: sb.homeDir, cwd: sb.cwd, pathEnv: '', env: {} });
  assert.equal(hostDiag.items.filter((i) => i.kind === 'skill-broken-reference').length, 0);

  // CLI `hm skills lint --ci` passes cleanly.
  const cleanCli = runHm(['skills', 'lint', '--ci'], sb);
  assert.equal(cleanCli.status, 0, cleanCli.stderr || cleanCli.stdout);

  // Adding a genuine broken reference still fails and guides the user to <!-- hm-external -->.
  writeSkill(path.join(sb.cwd, '.agents', 'skills'), 'actually-broken', 'Run `scripts/real-missing.sh`.\n');
  const brokenAudit = await runProjectDoctorAudit({ cwd: sb.cwd });
  const broken = brokenAudit.items.find((i) => i.kind === 'skill-broken-reference');
  assert.ok(broken, 'genuine broken link must still produce skill-broken-reference');
  assert.equal(broken.severity, 'error');
  assert.match(broken.detail, /<!-- hm-external -->/);

  // Direct lintSkillDisclosure check for missing-file detail wording.
  const lintItems = lintSkillDisclosure({
    skills: [
      {
        name: 'demo',
        scope: '.agents/skills',
        path: '/repo/.agents/skills/demo/SKILL.md',
        harnessIds: ['codex'],
        disclosure: {
          name: 'demo',
          description: 'desc',
          hasFrontmatter: true,
          disableModelInvocation: false,
          paths: [],
          tier1: { chars: 10, bytes: 10, lines: 1, estimatedTokens: 3 },
          tier2: { chars: 20, bytes: 20, lines: 2, estimatedTokens: 5 },
          tier3: { files: 0, bytes: 0, lines: 0, estimatedTokens: 0, referencesFiles: 0, scriptsFiles: 0, symlinksSkipped: 0, capped: false },
          hasReferencesDir: false,
          danglingReferences: [{ link: 'scripts/real-missing.sh', line: 5, reason: 'missing' }],
          truncated: false,
          realPath: '/repo/.agents/skills/demo/SKILL.md',
        },
      },
    ],
  });
  assert.equal(lintItems.length, 1);
  assert.match(lintItems[0].detail, /<!-- hm-external -->/);
});
});

describe('skill-lock-provenance-514', () => {
const HM_BIN = fileURLToPath(new URL('../../bin/hm.js', import.meta.url));
const COMMIT = '22f0b463e7a5e579904dd6211a520321035526f7';
const HASH = 'a7424777c0ffee00a7424777c0ffee00a7424777';
const UPDATED = '2026-12-07T21:33:50.394Z';

function write(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

function skillMd(name, version) {
  return `---\nname: ${name}\ndescription: ${name} skill.\n${version ? `version: ${version}\n` : ''}---\n`;
}

function sandbox(t) {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hm-514-')));
  t.after(() => rmTemp(home));
  return home;
}

function addSkill(home, name, version = null, root = '.agents') {
  const dir = path.join(home, root, 'skills', name);
  write(path.join(dir, 'SKILL.md'), skillMd(name, version));
  return dir;
}

function writeLock(home, skills) {
  write(path.join(home, '.agents', '.skill-lock.json'), JSON.stringify({ version: 3, skills }));
}

const byName = (home) => new Map(scanSkills({ home, cwd: home }).map((s) => [s.name, s]));

const lockEntry = (extra = {}) => ({
  commit: COMMIT,
  skillFolderHash: HASH,
  source: 'obra/superpowers',
  sourceType: 'github',
  updatedAt: UPDATED,
  ...extra,
});

test('#514 version precedence: frontmatter > lock version > commit > plugin version > hash', (t) => {
  const home = sandbox(t);
  addSkill(home, 'from-frontmatter', '5.0.0');
  addSkill(home, 'from-lock-version');
  addSkill(home, 'from-commit');
  write(path.join(addSkill(home, 'from-commit'), 'plugin.json'), JSON.stringify({ version: '9.9.9' }));
  write(path.join(addSkill(home, 'from-plugin'), 'plugin.json'), JSON.stringify({ version: '3.1.0' }));
  addSkill(home, 'from-hash');
  writeLock(home, {
    'from-frontmatter': lockEntry({ version: '4.0.0' }),
    'from-lock-version': lockEntry({ version: '4.0.0' }),
    'from-commit': lockEntry(),
    'from-plugin': lockEntry({ commit: undefined }),
    'from-hash': lockEntry({ commit: undefined }),
  });

  const skills = byName(home);
  const shown = (name) => skills.get(name).version || skills.get(name).installedVersion;
  assert.equal(shown('from-frontmatter'), '5.0.0');
  assert.equal(skills.get('from-frontmatter').installedVersion, '5.0.0');
  assert.equal(shown('from-lock-version'), '4.0.0');
  assert.equal(shown('from-commit'), '@22f0b46');
  assert.equal(shown('from-plugin'), '3.1.0');
  assert.equal(shown('from-hash'), '#a742477');
});

test('#514 skill objects expose lockfile provenance and drop malformed values', (t) => {
  const home = sandbox(t);
  addSkill(home, 'brainstorming');
  addSkill(home, 'hostile');
  addSkill(home, 'unlocked');
  writeLock(home, {
    brainstorming: lockEntry(),
    hostile: { commit: '\u001b[31mnope', skillFolderHash: '../..', updatedAt: 'yesterday-ish', sourceType: 'a\nb' },
  });

  const skills = byName(home);
  const sk = skills.get('brainstorming');
  assert.equal(sk.installedVersion, '@22f0b46');
  assert.equal(sk.commit, COMMIT);
  assert.equal(sk.skillFolderHash, HASH);
  assert.equal(sk.sourceType, 'github');
  assert.equal(sk.updatedAt, UPDATED);
  assert.equal(sk.lockSource, 'obra/superpowers');
  for (const name of ['hostile', 'unlocked']) {
    assert.equal(skills.get(name).installedVersion, null);
    for (const key of ['commit', 'skillFolderHash', 'sourceType', 'updatedAt']) {
      assert.equal(key in skills.get(name), false, `${name}.${key}`);
    }
  }
});

test('#514 version and provenance come from a single lockfile; free-text timestamps are dropped', (t) => {
  const home = sandbox(t);
  addSkill(home, 'twice');
  addSkill(home, 'loose-date');
  writeLock(home, { twice: lockEntry(), 'loose-date': lockEntry({ updatedAt: 'foo 1' }) });
  write(
    path.join(home, '.agents', 'skills', 'skills-lock.json'),
    JSON.stringify({ skills: { twice: { version: '0.0.1' } } })
  );
  write(path.join(home, '.agents', '.skills-lock.json'), JSON.stringify({ skills: {} }));

  const skills = byName(home);
  // ~/.agents/skills is searched first, so its record wins whole: no commit borrowed from the other file.
  assert.equal(skills.get('twice').installedVersion, '0.0.1');
  assert.equal('commit' in skills.get('twice'), false);
  assert.equal('updatedAt' in skills.get('loose-date'), false);
});

test('#514 a lockfile that names no revision yields to one that does', (t) => {
  const home = sandbox(t);
  addSkill(home, 'split');
  writeLock(home, { split: { source: 'acme/fork', sourceType: 'github', skillFolderHash: HASH } });
  write(path.join(home, '.agents', '.skills-lock.json'), JSON.stringify({ skills: { split: { version: '1.2.0' } } }));

  const sk = byName(home).get('split');
  assert.equal(sk.installedVersion, '1.2.0');
  // The repo is never borrowed from the record that lost.
  assert.equal(sk.lockSource, null);
});

test('#514 an empty lock entry does not hide a later entry that has a source', (t) => {
  const home = sandbox(t);
  addSkill(home, 'blank');
  addSkill(home, 'metadata-only');
  writeLock(home, { blank: { source: 'acme/skills' }, 'metadata-only': { source: 'acme/skills' } });
  write(
    path.join(home, '.agents', 'skills', 'skills-lock.json'),
    JSON.stringify({ skills: { blank: {}, 'metadata-only': { sourceType: 'github' } } })
  );

  const skills = byName(home);
  assert.equal(skills.get('blank').lockSource, 'acme/skills');
  assert.equal(skills.get('metadata-only').lockSource, 'acme/skills');
});

test('#514 lockfile @sha and checkout git:sha are the same revision', (t) => {
  const home = sandbox(t);
  addSkill(home, 'same');
  writeLock(home, { same: lockEntry() });
  const clone = addSkill(home, 'same', null, '.claude');
  write(path.join(clone, '.git', 'HEAD'), `${COMMIT}\n`);

  const sk = byName(home).get('same');
  assert.deepEqual(sk.copyHashes.map((c) => c.version), ['@22f0b46', 'git:22f0b46']);
  assert.equal(sk.versionMismatch, false);
});

test('#514 a symlink from another agent root inherits the ~/.agents lock entry', (t) => {
  const home = sandbox(t);
  const target = addSkill(home, 'linked');
  const claudeRoot = path.join(home, '.claude', 'skills');
  fs.mkdirSync(claudeRoot, { recursive: true });
  // 'junction' needs no elevation on Windows and is ignored elsewhere.
  fs.symlinkSync(target, path.join(claudeRoot, 'linked'), 'junction');
  writeLock(home, { linked: lockEntry() });

  const sk = byName(home).get('linked');
  assert.equal(sk.versionMismatch, false);
  assert.deepEqual(sk.copyHashes.map((c) => c.version), ['@22f0b46', '@22f0b46']);
});

test('#514 skills inside the Claude plugin cache fall back to the plugin version', (t) => {
  const home = sandbox(t);
  const plugins = path.join(home, '.claude', 'plugins');
  const recorded = path.join(plugins, 'cache', 'market', 'recorded', 'abc');
  const manifest = path.join(plugins, 'cache', 'market', 'manifest', 'abc');
  write(path.join(recorded, 'skills', 'rec', 'SKILL.md'), skillMd('rec'));
  write(path.join(manifest, 'skills', 'man', 'SKILL.md'), skillMd('man'));
  write(path.join(manifest, '.claude-plugin', 'plugin.json'), JSON.stringify({ version: '2.2.0' }));
  const unversioned = path.join(plugins, 'cache', 'market', 'sha', 'abc');
  write(path.join(unversioned, 'skills', 'sha', 'SKILL.md'), skillMd('sha'));
  write(path.join(unversioned, 'plugin.json'), JSON.stringify({ version: COMMIT.slice(0, 12) }));
  write(
    path.join(plugins, 'installed_plugins.json'),
    JSON.stringify({ version: 2, plugins: { 'recorded@market': [{ installPath: recorded, version: '6.0.3' }] } })
  );
  const root = path.join(home, '.claude', 'skills');
  fs.mkdirSync(root, { recursive: true });
  fs.symlinkSync(path.join(recorded, 'skills', 'rec'), path.join(root, 'rec'), 'junction');
  fs.symlinkSync(path.join(manifest, 'skills', 'man'), path.join(root, 'man'), 'junction');
  fs.symlinkSync(path.join(unversioned, 'skills', 'sha'), path.join(root, 'sha'), 'junction');

  const skills = byName(home);
  assert.equal(skills.get('rec').installedVersion, '6.0.3');
  assert.equal(skills.get('man').installedVersion, '2.2.0');
  assert.equal(skills.get('sha').installedVersion, '@22f0b46');
});

test('#514 Skill Inspector shows source repo, full commit and updatedAt', (t) => {
  const home = sandbox(t);
  addSkill(home, 'brainstorming');
  writeLock(home, { brainstorming: lockEntry() });
  const sk = byName(home).get('brainstorming');

  const text = buildEcosystemInspectorPanel({}, { kind: 'skill', name: sk.name, skill: sk }, 70, 40)
    .map((line) => stripAnsi(line))
    .join('\n');
  for (const expected of ['@22f0b46', 'obra/superpowers', COMMIT, UPDATED]) {
    assert.ok(text.includes(expected), `missing ${expected} in:\n${text}`);
  }
});

test('#514 Installed tab: SKL row carries the revision and its inspector shows provenance', (t) => {
  const home = sandbox(t);
  addSkill(home, 'brainstorming');
  writeLock(home, { brainstorming: lockEntry() });
  const state = createInitialTuiState({ ecosystem: { skills: scanSkills({ home, cwd: home }) } });

  const row = getInstalledUnifiedList(state).find((it) => it.itemKind === 'skill');
  assert.equal(row.installedVersion, '@22f0b46');
  const tab = TABS.findIndex((entry) => entry.id === 'installed');
  const text = buildInspectorPanel({ ...state, tab }, 70, 60, { itemOverride: row, unclipped: true })
    .map((line) => stripAnsi(line))
    .join('\n');
  for (const expected of ['obra/superpowers', COMMIT, UPDATED]) {
    assert.ok(text.includes(expected), `missing ${expected} in:\n${text}`);
  }
});

test('#514 CLI: hm skills prints the revision; skills and status JSON carry provenance', (t) => {
  const home = sandbox(t);
  addSkill(home, 'brainstorming');
  writeLock(home, { brainstorming: lockEntry() });
  // Keep the detached auto-backup worker from racing teardown after the CLI exits.
  const configDir = path.join(home, 'hm-config');
  write(path.join(configDir, 'config.json'), JSON.stringify({ autoBackupEnabled: false }));
  const run = (...args) => {
    const res = spawnSync(process.execPath, [HM_BIN, ...args], {
      cwd: home,
      encoding: 'utf8',
      env: { ...process.env, HOME: home, USERPROFILE: home, HM_CONFIG_DIR: configDir, HM_BACKUP_DIR: path.join(home, 'backups'), HM_NO_AUTO_BACKUP: '1', NO_COLOR: '1', COLUMNS: '120' },
    });
    assert.equal(res.status, 0, res.stderr);
    return res.stdout;
  };

  const table = run('skills');
  assert.match(table, /@22f0b46/);
  assert.doesNotMatch(table, /v@22f0b46/);

  const listed = JSON.parse(run('skills', '--json')).find((s) => s.name === 'brainstorming');
  assert.equal(listed.commit, COMMIT);
  assert.equal(listed.updatedAt, UPDATED);

  const status = JSON.parse(run('status', '--json'));
  assert.equal(status.ecosystemSummary.skills, 1);
  assert.equal(fs.existsSync(path.join(home, 'backups')), false);
  assert.deepEqual(status.skills, [
    {
      name: 'brainstorming',
      installedVersion: '@22f0b46',
      source: 'obra/superpowers',
      commit: COMMIT,
      sourceType: 'github',
      updatedAt: UPDATED,
    },
  ]);
});
});

describe('skill-size-732', () => {
const bin = fileURLToPath(new URL('../../bin/hm.js', import.meta.url));
function write(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}
function skill(dir, name, lines, description = 'Review and refactor modules', category = '') {
  const file = path.join(dir, name, 'SKILL.md');
  write(file, `---\r\nname: ${name}\r\ndescription: ${description}\r\n${category}---\r\n` + 'Check café modules.\r\n'.repeat(lines));
  return path.dirname(file);
}
function link(target, dest) {
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.symlinkSync(target, dest, 'junction');
}
function sandbox(t) {
  const homeDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hm-size-')));
  t.after(() => rmTemp(homeDir));
  const root = path.join(homeDir, '.agents', 'skills');
  const src = skill(root, 'refactor', 501);
  const lean = skill(root, 'safe-refactor', 16);
  const cwd = path.join(homeDir, 'project');
  fs.mkdirSync(cwd);
  const localAppData = path.join(homeDir, 'AppData', 'Local');
  const backupDir = path.join(homeDir, 'backups');
  const opts = { homeDir, localAppData, cwd, backupDir };
  const args = (action, alt, extra) => actOnLargeSkill(action, 'refactor', alt, { ...opts, ...extra });
  const cli = (...argv) => {
    const res = spawnSync(process.execPath, [bin, ...argv], { cwd, encoding: 'utf8', shell: false, timeout: 60_000,
      env: { ...process.env, HOME: homeDir, USERPROFILE: homeDir, LOCALAPPDATA: localAppData,
        APPDATA: path.join(homeDir, 'roaming'), XDG_CONFIG_HOME: path.join(homeDir, '.config'),
        HM_CONFIG_DIR: path.join(homeDir, 'config'), HM_BACKUP_DIR: path.join(homeDir, 'backups'), HM_OFFLINE: '1' } });
    return { ...res, json: () => { assert.equal(res.status, 0, res.stderr || res.stdout); return JSON.parse(res.stdout); } };
  };
  return { ...opts, root, src, lean, args, cli, scan: () => scanSkills(opts) };
}

test('offline size and overlap use exact bytes, body threshold, name stems, descriptions and category pins', (t) => {
  const sb = sandbox(t);
  skill(sb.root, 'short-review', 2, 'Review and refactor modules');
  skill(sb.root, 'unrelated', 2, 'Bake bread');
  skill(sb.root, 'boundary', 500, 'Study planets');
  write(path.join(sb.homeDir, '.agents', '.skill-lock.json'), JSON.stringify({ skills: { refactor: { source: 'github/awesome-copilot' } } }));
  const rows = sb.scan();
  const sk = rows.find((r) => r.id === 'refactor');
  const bytes = fs.statSync(path.join(sb.src, 'SKILL.md')).size;
  assert.deepEqual(sk.footprint, { bytes, lines: 505, tokens: Math.ceil(bytes / 4), capped: false, bloated: true, provenance: 'skills.sh' });
  assert.equal(rows.find((r) => r.id === 'boundary').footprint.bloated, false);
  assert.equal(rows.find((r) => r.id === 'short-review').footprint.provenance, 'user-authored');
  assert.deepEqual(sk.alternatives.map((a) => a.id).sort(), ['safe-refactor', 'short-review', 'skill-mattpocock']);
  assert.equal(largeSkillFinding(sk).kind, 'skill-overlap');
  assert.equal(getItemFixTier(largeSkillFinding(sk)), 'manual-guided');
});

test('marketplace and git copies retain their origin with or without frontmatter versions', (t) => {
  const sb = sandbox(t);
  const plug = skill(path.join(sb.homeDir, '.claude', 'plugins', 'cache', 'example', 'skills'), 'plugin', 510);
  link(plug, path.join(sb.homeDir, '.claude', 'skills', 'plugin'));
  write(path.join(sb.homeDir, '.agents', '.skill-lock.json'), JSON.stringify({ skills: { refactor: {} } }));
  write(path.join(sb.src, '.git', 'HEAD'), 'abcdef0123456789abcdef0123456789abcdef01\n');
  const rows = sb.scan();
  assert.equal(rows.find((r) => r.id === 'plugin').footprint.provenance, 'marketplace/plugin');
  assert.equal(rows.find((r) => r.id === 'refactor').footprint.provenance, 'git repo');
});

test('CLI replacement previews and backs up canonical files, named aliases and multiple harness links', (t) => {
  const sb = sandbox(t);
  const claude = path.join(sb.homeDir, '.claude', 'skills');
  const codex = path.join(sb.homeDir, '.codex', 'skills');
  link(sb.src, path.join(claude, 'alias'));
  link(sb.src, path.join(codex, 'refactor'));
  const foreignLock = path.join(sb.homeDir, '.claude', '.skill-lock.json');
  const foreignRecord = JSON.stringify({ skills: { alias: { source: 'example/other' } } });
  write(foreignLock, foreignRecord);
  const lock = path.join(sb.homeDir, '.agents', '.skill-lock.json');
  write(lock, JSON.stringify({ skills: { refactor: { version: '1' }, other: { version: '2' } } }));
  const cmd = ['skills', 'replace', 'refactor', 'safe-refactor', '--json'];
  const preview = sb.cli(...cmd, '--dry-run').json();
  assert.deepEqual(preview.removeLinks.sort(), ['claude/alias', 'codex/refactor']);
  assert.equal(fs.existsSync(sb.src), true);
  assert.equal(sb.cli(...cmd).status, 2);
  const done = sb.cli(...cmd, '--yes').json();
  assert.ok(done.backupId);
  assert.equal(fs.existsSync(sb.src), false);
  assert.equal(fs.lstatSync(path.join(claude, 'alias'), { throwIfNoEntry: false }), undefined);
  for (const dir of [claude, codex]) assert.equal(fs.realpathSync.native(path.join(dir, 'safe-refactor')), fs.realpathSync.native(sb.lean));
  assert.equal(fs.readFileSync(foreignLock, 'utf8'), foreignRecord);
  assert.deepEqual(JSON.parse(fs.readFileSync(lock)), { skills: { other: { version: '2' } } });
  if (process.platform !== 'win32') assert.equal(fs.statSync(lock).mode & 0o777, 0o600);
});

test('backup failures, conflicting destinations, and content changes preserve the original skill', async (t) => {
  const sb = sandbox(t);
  const dir = path.join(sb.homeDir, '.codex', 'skills');
  link(sb.src, path.join(dir, 'alias'));
  await assert.rejects(sb.args('remove', null, { snapshot: async () => ({ ok: false }) }), /backup failed/);
  assert.equal(fs.realpathSync(path.join(dir, 'alias')), sb.src);
  skill(dir, 'safe-refactor', 1);
  await assert.rejects(sb.args('replace', 'safe-refactor', { dryRun: true }), /different skill/);
  await assert.rejects(sb.args('remove', null, { snapshot: async () => {
    write(path.join(sb.src, 'new'), 'changed');
    return { ok: true, backupId: 'test-snapshot' };
  } }), /plan changed/);
  assert.equal(fs.realpathSync(path.join(dir, 'alias')), sb.src);
  assert.equal(fs.readFileSync(path.join(sb.src, 'new'), 'utf8'), 'changed');
});

test('CLI keep persists across scans and applies only to the chosen skill', (t) => {
  const sb = sandbox(t);
  const kept = keptFile(sb.homeDir, fs.realpathSync.native(path.join(sb.src, 'SKILL.md')));
  const finding = sb.cli('doctor', '--json').json().items.find((it) => it.kind === 'skill-overlap');
  assert.equal(finding.footprint.lines, 505);
  assert.equal(finding.alternatives[0].id, 'safe-refactor');
  assert.equal(sb.cli('skills', 'keep', 'refactor', '--dry-run', '--json').json().dryRun, true);
  assert.equal(fs.existsSync(kept), false);
  const keepDone = sb.cli('skills', 'keep', 'refactor', '--yes', '--json').json();
  assert.ok(keepDone.backupId);
  assert.equal(validateCliJsonPayload('skills', keepDone).ok, true);
  assert.match(fs.readFileSync(kept, 'utf8'), /^keep:[0-9a-f]{64}\n$/);
  const rows = sb.cli('skills', '--json').json();
  assert.equal(largeSkillFinding(rows.find((r) => r.id === 'refactor')), null);
  assert.equal(sb.cli('doctor', '--json').json().items.some((it) =>
    ['skill-overlap', 'skill-size', 'instruction-size'].includes(it.kind) && it.path === path.join(sb.src, 'SKILL.md')), false);
  assert.equal(sb.cli('skills', 'keep', 'refactor', '--yes', '--json').json().backupId, null);
  if (process.platform !== 'win32') assert.equal(fs.statSync(kept).mode & 0o777, 0o600);
  assert.ok(fs.existsSync(sb.src));
});

test('catalog preview is offline and a failed download keeps the original tree', async (t) => {
  const sb = sandbox(t);
  skill(sb.root, 'refactor', 650, 'Review changes', 'skillCategory: workflow\r\n');
  const id = 'skill-mattpocock';
  const preview = await sb.args('replace', id, { dryRun: true, fetchFn: () => assert.fail('preview requested a file') });
  assert.equal(preview.replacement.bytes, leanCatalog()[id].bytes);
  await assert.rejects(sb.args('replace', id, { fetchFn: async () => new Response('wrong content') }), /integrity check/);
  assert.ok(fs.existsSync(sb.src));
  assert.equal(fs.existsSync(path.join(sb.root, 'tdd')), false);
});

test('a home directory alias keeps the backup profile and covers the physical skill', async (t) => {
  const sb = sandbox(t);
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-profile-'));
  t.after(() => rmTemp(temp));
  const alias = path.join(temp, 'home');
  link(sb.homeDir, alias);
  const result = await sb.args('keep', null, { homeDir: alias, snapshot: async (action, paths, opts) => {
    assert.equal(opts.homeDir, alias);
    assert.ok(opts.extraAllowedRoots.includes(fs.realpathSync.native(sb.homeDir)));
    assert.ok(paths.includes(fs.realpathSync.native(path.join(sb.src, 'SKILL.md'))));
    return { ok: true, backupId: 'example' };
  } });
  assert.equal(result.ok, true);
  assert.equal(sb.scan().find((s) => s.id === 'refactor').keptLarge, true);
});

test('catalog choice installs the full skill before replacing harness links', async (t) => {
  const sb = sandbox(t);
  skill(sb.root, 'refactor', 650, 'Review changes', 'skillCategory: workflow\r\n');
  const claude = path.join(sb.homeDir, '.claude', 'skills');
  link(sb.src, path.join(claude, 'old'));
  const result = await sb.args('replace', 'skill-mattpocock', {
    download: async (id) => {
      assert.equal(id, 'skill-mattpocock');
      return [{ name: 'SKILL.md', text: '# TDD\n', mode: 0o600 }, { name: 'notes/tips.md', text: 'Test first.\n', mode: 0o600 }];
    },
    snapshot: async () => {
      assert.equal(fs.existsSync(path.join(sb.root, 'tdd')), false);
      return { ok: true, backupId: 'example' };
    },
  });
  assert.equal(result.ok, true);
  assert.equal(fs.existsSync(sb.src), false);
  assert.equal(fs.realpathSync.native(path.join(claude, 'tdd')), fs.realpathSync.native(path.join(sb.root, 'tdd')));
  assert.equal(fs.readFileSync(path.join(claude, 'tdd', 'notes', 'tips.md'), 'utf8'), 'Test first.\n');
});

test('Doctor action menu previews removal, checks authorization, then removes the skill with a backup', async (t) => {
  const { createInitialTuiState } = await import('../../src/tui/state.js');
  const { createActionMenuController } = await import('../../src/tui/action-menu.js');
  const { handleDoctorTabKeypress } = await import('../../src/tui/keypress/doctor-tab.js');
  const sb = sandbox(t);
  for (const [key, value] of Object.entries({ HOME: sb.homeDir, USERPROFILE: sb.homeDir,
    LOCALAPPDATA: sb.localAppData, HM_CONFIG_DIR: path.join(sb.homeDir, 'config'), HM_BACKUP_DIR: path.join(sb.homeDir, 'backups') })) {
    const saved = process.env[key];
    process.env[key] = value;
    t.after(() => { if (saved === undefined) delete process.env[key]; else process.env[key] = saved; });
  }
  const state = createInitialTuiState({ loading: false });
  const item = largeSkillFinding(sb.scan().find((s) => s.id === 'refactor'));
  state.doctorDiagnostics = { items: [item] };
  state.tab = 'doctor';
  state.tabFilter.doctor = 'all';
  const output = [];
  let allowed = false;
  const core = { getActiveItem: () => item, getActiveSelectionIdx: () => 0, render() {}, refreshAll() {},
    setNotice(_level, text) { throw new Error(text); },
    runInModal: (_title, fn) => fn((msg) => output.push(msg), new AbortController().signal) };
  const ctx = { state, services: { authorizeMutation: () => allowed }, actions: {}, core };
  const actionMenu = createActionMenuController(ctx);
  assert.ok(await handleDoctorTabKeypress({ ...ctx, actionMenu }, 'f', { name: 'f' }));
  const choices = state.actionMenu.actions;
  assert.ok(choices.some((c) => c.label.includes('Keep large skill')));
  assert.ok(choices.some((c) => c.label.includes('Replace with safe-refactor')));
  await choices.find((c) => c.label.includes('Remove large skill')).run();
  assert.equal(state.confirm.destructive, true);
  assert.equal(state.confirm.selected, 1);
  assert.ok(state.confirm.lines.some((l) => l.includes('universal/refactor')));
  await state.confirm.onConfirm();
  assert.ok(fs.existsSync(sb.src));
  allowed = true;
  await state.confirm.onConfirm();
  assert.ok(output.some((line) => line.startsWith('Backup:')));
  assert.equal(fs.existsSync(sb.src), false);
});

test('registered marketplace skills and harness roots across platforms preserve separate copies', async (t) => {
  const sb = sandbox(t);
  const plugin = path.join(sb.homeDir, '.claude', 'plugins', 'cache', 'market', 'plugin', 'v1');
  const dir = skill(path.join(plugin, 'skills'), 'plugin-skill', 520);
  write(path.join(sb.homeDir, '.claude', 'plugins', 'installed_plugins.json'),
    JSON.stringify({ plugins: { example: [{ installPath: plugin }] } }));
  assert.equal(sb.scan().find((r) => r.id === 'plugin-skill').footprint.provenance, 'marketplace/plugin');
  const plan = await actOnLargeSkill('remove', 'plugin-skill', null, { ...sb, dryRun: true });
  assert.equal(plan.canonical, 'claude-plugin/plugin-skill');
  assert.ok(fs.existsSync(dir));
  for (const platform of ['win32', 'darwin', 'linux', 'wsl']) {
    const hermes = platform === 'win32' ? path.join(sb.localAppData, 'hermes') : path.join(sb.homeDir, '.hermes');
    const alias = path.join(hermes, 'skills', 'alias');
    link(sb.src, alias);
    const preview = await sb.args('remove', null, { platform, dryRun: true });
    assert.ok(preview.removeLinks.includes('hermes/alias'));
    fs.unlinkSync(alias);
  }
});

test('CLI refuses traversal, malformed lockfiles and a changed confirmation plan', async (t) => {
  const sb = sandbox(t);
  assert.notEqual(sb.cli('skills', 'remove', '../refactor', '--yes').status, 0);
  const preview = await sb.args('remove', null, { dryRun: true });
  write(path.join(sb.src, 'companion.md'), 'new notes');
  await assert.rejects(sb.args('remove', null, { expected: preview }), /plan changed/);
  write(path.join(sb.homeDir, '.agents', '.skill-lock.json'), 'invalid');
  await assert.rejects(sb.args('remove', null, { dryRun: true }), /lockfile/);
  assert.ok(fs.existsSync(sb.src));
});

test('a large override has its own remove and keep target when the primary copy is lean', async (t) => {
  const sb = sandbox(t);
  skill(sb.root, 'refactor', 10);
  const override = skill(path.join(sb.homeDir, '.claude', 'skills'), 'refactor', 550);
  const sk = sb.scan().find((r) => r.id === 'refactor');
  const copy = sk.largeCopies[0];
  assert.equal(sk.footprint.bloated, false);
  assert.equal(copy.footprint.lines, 554);
  assert.equal(copy.dir, override);
  assert.ok(largeSkillFinding(copy).detail.includes(copy.selector));
  const result = sb.cli('skills', 'remove', copy.selector, '--yes', '--json').json();
  assert.equal(result.canonical, 'claude/refactor');
  assert.equal(fs.existsSync(override), false);
  assert.ok(fs.existsSync(sb.src));
});

test('static lean skills catalog stays aligned with bundled registry skillRepo and skillIds', () => {
  const bundled = loadBundledRegistry().skills;
  for (const [id, pin] of Object.entries(leanCatalog())) {
    const entry = bundled.find((r) => r.id === id);
    assert.ok(entry, `missing bundled registry entry for ${id}`);
    assert.equal(pin.skillRepo, entry.skillRepo);
    assert.ok(entry.skillIds.includes(pin.name), `${id} missing ${pin.name} in skillIds`);
  }
});

test('CLI rejects unsupported flags like --cwd and validates remove/replace/keep JSON and 5-column --plain output', (t) => {
  const sb = sandbox(t);
  for (const flag of ['--cwd', '--budget', '--strict', '--plain', '--paths', '--disable-model-invocation']) {
    const argv = flag === '--cwd' ? ['skills', 'remove', 'refactor', '--cwd', sb.homeDir, '--dry-run']
      : flag === '--paths' ? ['skills', 'remove', 'refactor', '--paths', 'src/**', '--dry-run']
      : ['skills', 'remove', 'refactor', flag, '--dry-run'];
    const res = sb.cli(...argv);
    assert.equal(res.status, 2, `expected exit 2 for ${flag}`);
  }
  const preview = sb.cli('skills', 'remove', 'refactor', '--dry-run', '--json').json();
  assert.equal(validateCliJsonPayload('skills', preview).ok, true);
  assert.equal(validateCliJsonPayload('skills', { ...preview, replacement: { kind: 'installed', id: 'x', name: 'x', lines: 1, bytes: 1 } }).ok, false);
  const replacePreview = sb.cli('skills', 'replace', 'refactor', 'safe-refactor', '--dry-run', '--json').json();
  assert.equal(validateCliJsonPayload('skills', replacePreview).ok, true);
  assert.equal(validateCliJsonPayload('skills', { ...replacePreview, replacement: {} }).ok, false);
  const plainRes = sb.cli('skills', '--plain');
  assert.equal(plainRes.status, 0, plainRes.stderr);
  const lines = plainRes.stdout.trim().split(/\r?\n/).filter(Boolean);
  assert.ok(lines.length >= 2);
  for (const line of lines) assert.equal(line.split('\t').length, 5, `expected 5 TSV columns: ${line}`);
});

test('stopwords do not cause false overlap, canonical ID is preserved, and new scopes map in SKILL_SCOPE_HARNESSES', (t) => {
  const sb = sandbox(t);
  skill(sb.root, 'pr-audit', 520, 'Review code in PRs or diffs as needed');
  skill(sb.root, 'kitchen', 5, 'Cook meals in oven or stove as planned');
  skill(sb.root, 'foo', 5, 'Shared frontmatter demo');
  const claudeBar = skill(path.join(sb.homeDir, '.claude', 'skills'), 'bar', 5, 'Shared frontmatter demo');
  write(path.join(sb.root, 'foo', 'SKILL.md'), '---\nname: SharedDemo\ndescription: Universal copy\n---\nbody\n');
  write(path.join(claudeBar, 'SKILL.md'), '---\nname: SharedDemo\ndescription: Claude copy\n---\nbody\n');
  link(claudeBar, path.join(sb.homeDir, '.codex', 'skills', 'bar-link'));
  const rows = sb.scan();
  assert.equal(rows.find((r) => r.id === 'pr-audit').alternatives.some((a) => a.id === 'kitchen'), false);
  const sharedRow = rows.find((r) => r.name === 'SharedDemo');
  assert.equal(sharedRow.id, 'foo');
  assert.deepEqual(SKILL_SCOPE_HARNESSES['Gemini (~/.gemini)'], ['gemini']);
  assert.deepEqual(SKILL_SCOPE_HARNESSES['OpenCode (~/.config/opencode/skill)'], ['opencode']);
  assert.deepEqual(SKILL_SCOPE_HARNESSES['Claude (plugin)'], ['claude']);
  // Remote/UNC symlink in ~/.claude/plugins is rejected before traversal
  const uncHome = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hm-unc-')));
  t.after(() => rmTemp(uncHome));
  fs.mkdirSync(path.join(uncHome, '.claude'), { recursive: true });
  let uncLinked = false;
  try {
    fs.symlinkSync('\\\\server\\share\\plugins', path.join(uncHome, '.claude', 'plugins'), 'dir');
    uncLinked = true;
  } catch (err) {
    if (process.platform !== 'win32' || (err?.code !== 'EPERM' && err?.code !== 'EACCES')) throw err;
  }
  if (uncLinked) assert.deepEqual(installedPluginSkillRoots(uncHome), []);
  assert.deepEqual(installedPluginSkillRoots('\\\\server\\share\\home'), []);
});

test('keep suppression invalidates when skill is removed or replaced with a new installation', async (t) => {
  const sb = sandbox(t);
  await sb.args('keep', null, { dryRun: false });
  assert.equal(sb.scan().find((r) => r.id === 'refactor').keptLarge, true);
  const kept = keptFile(sb.homeDir, fs.realpathSync.native(path.join(sb.src, 'SKILL.md')));
  assert.equal(fs.existsSync(kept), true);
  const removedKept = await sb.args('remove', null, { dryRun: false });
  assert.equal(fs.existsSync(kept), false);
  // Restoring the backup of a removed kept skill restores both SKILL.md and its keep decision
  const restoredKept = restoreBackupSnapshot(removedKept.backupId, { homeDir: sb.homeDir, backupDir: sb.backupDir });
  assert.equal(restoredKept.ok, true);
  assert.equal(sb.scan().find((r) => r.id === 'refactor').keptLarge, true);
  // Re-removing and installing fresh without restore does NOT inherit suppression
  await sb.args('remove', null, { dryRun: false });
  assert.equal(fs.existsSync(kept), false);
  skill(sb.root, 'refactor', 501);
  assert.equal(sb.scan().find((r) => r.id === 'refactor').keptLarge, false);
  await sb.args('keep', null, { dryRun: false });
  assert.equal(sb.scan().find((r) => r.id === 'refactor').keptLarge, true);
  skill(sb.root, 'refactor', 520, 'Different replacement skill');
  assert.equal(sb.scan().find((r) => r.id === 'refactor').keptLarge, false);
  // Re-keeping after content change (and after a legacy keep\n record) succeeds by replacing the stale record
  const rekept = await sb.args('keep', null, { dryRun: false });
  assert.equal(rekept.ok, true);
  assert.equal(sb.scan().find((r) => r.id === 'refactor').keptLarge, true);
  write(kept, 'keep\n');
  assert.equal(sb.scan().find((r) => r.id === 'refactor').keptLarge, false);
  const upgraded = await sb.args('keep', null, { dryRun: false });
  assert.equal(upgraded.ok, true);
  assert.equal(sb.scan().find((r) => r.id === 'refactor').keptLarge, true);
  // Truncated (>256 KiB) skill: same-size edit invalidates keep, while backup restore preserves keep
  const truncPath = path.join(sb.root, 'trunc-big', 'SKILL.md');
  const truncHeader = '---\nname: trunc-big\ndescription: Truncated skill\n---\n';
  const lineA = 'a'.repeat(512) + '\n';
  const lineB = 'b'.repeat(512) + '\n';
  write(truncPath, truncHeader + lineA.repeat(600));
  assert.equal(sb.scan().find((r) => r.id === 'trunc-big').contentHash, null);
  await actOnLargeSkill('keep', 'trunc-big', null, { ...sb, dryRun: false });
  assert.equal(sb.scan().find((r) => r.id === 'trunc-big').keptLarge, true);
  // Same-size, same-line edit invalidates keep
  write(truncPath, truncHeader + lineB.repeat(600));
  assert.equal(sb.scan().find((r) => r.id === 'trunc-big').keptLarge, false);
  // Re-keep, remove, then restore -> keptLarge survives restore!
  await actOnLargeSkill('keep', 'trunc-big', null, { ...sb, dryRun: false });
  assert.equal(sb.scan().find((r) => r.id === 'trunc-big').keptLarge, true);
  const truncRem = await actOnLargeSkill('remove', 'trunc-big', null, { ...sb, dryRun: false });
  assert.equal(truncRem.ok, true);
  const truncRest = restoreBackupSnapshot(truncRem.backupId, { homeDir: sb.homeDir, backupDir: sb.backupDir });
  assert.equal(truncRest.ok, true);
  assert.equal(sb.scan().find((r) => r.id === 'trunc-big').keptLarge, true);
});

test('in-place swap replaces oversized override with lean primary skill behind backup', async (t) => {
  const sb = sandbox(t);
  skill(sb.root, 'refactor', 10);
  const override = skill(path.join(sb.homeDir, '.claude', 'skills'), 'refactor', 550);
  const sk = sb.scan().find((r) => r.id === 'refactor');
  const copy = sk.largeCopies[0];
  assert.ok(copy.alternatives.some((a) => a.id === 'refactor'));
  const preview = await actOnLargeSkill('replace', copy.selector, 'refactor', { ...sb, dryRun: true });
  assert.equal(preview.canonical, 'claude/refactor');
  assert.deepEqual(preview.linkTo, ['claude/refactor']);
  const done = await actOnLargeSkill('replace', copy.selector, 'refactor', { ...sb, dryRun: false });
  assert.equal(done.ok, true);
  assert.ok(done.backupId);
  assert.equal(fs.lstatSync(override).isSymbolicLink(), true);
  assert.equal(fs.realpathSync.native(override), fs.realpathSync.native(sb.src));
});

test('file symlink alias in same root refuses deletion for both primary and secondary large copies', async (t) => {
  const sb = sandbox(t);
  const claude = path.join(sb.homeDir, '.claude', 'skills');
  link(sb.src, path.join(claude, 'dir-alias'));
  const wrapper = path.join(claude, 'file-alias');
  fs.mkdirSync(wrapper, { recursive: true });
  try {
    fs.symlinkSync(path.join(sb.src, 'SKILL.md'), path.join(wrapper, 'SKILL.md'), 'file');
  } catch (err) {
    if (process.platform === 'win32' && (err?.code === 'EPERM' || err?.code === 'EACCES')) {
      t.skip('Windows file symlinks require elevated privileges');
      return;
    }
    throw err;
  }
  await assert.rejects(sb.args('remove', null, { dryRun: true }), /file symlink|file-symlink/);
  assert.ok(fs.existsSync(sb.src));
  // Also test secondary large copy with an omitted file-symlink alias when both copies are linked
  skill(sb.root, 'refactor', 10);
  link(sb.src, path.join(sb.homeDir, '.cursor', 'skills', 'primary-link'));
  fs.unlinkSync(path.join(claude, 'dir-alias'));
  fs.rmSync(wrapper, { recursive: true, force: true });
  const bigOverride = skill(claude, 'refactor', 550);
  const codex = path.join(sb.homeDir, '.codex', 'skills');
  link(bigOverride, path.join(codex, 'dir-alias'));
  const codexWrap = path.join(codex, 'file-alias');
  fs.mkdirSync(codexWrap, { recursive: true });
  fs.symlinkSync(path.join(bigOverride, 'SKILL.md'), path.join(codexWrap, 'SKILL.md'), 'file');
  const copy = sb.scan().find((r) => r.id === 'refactor').largeCopies[0];
  assert.ok(copy.copyHashes.length >= 3);
  await assert.rejects(actOnLargeSkill('remove', copy.selector, null, { ...sb, dryRun: true }), /file symlink|file-symlink/);
});

test('external checkout link, workspace lockfiles outside HOME, custom HERMES_HOME, and WSL boundary work safely', async (t) => {
  const sb = sandbox(t);
  const backupDir = path.join(sb.homeDir, 'backups');
  const outside = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hm-ext-')));
  t.after(() => rmTemp(outside));
  // 1. External checkout link: keep, remove, manifest capture, and lockfile restore succeed without touching checkout
  const extSkill = skill(path.join(outside, 'checkout'), 'ext-big', 520);
  const extLink = path.join(sb.root, 'ext-big');
  const agentsLock = path.join(sb.homeDir, '.agents', '.skill-lock.json');
  write(agentsLock, JSON.stringify({ skills: { 'ext-big': { version: '1' } } }));
  link(extSkill, extLink);
  const keepRes = await actOnLargeSkill('keep', 'ext-big', null, { ...sb, backupDir, dryRun: false });
  assert.equal(keepRes.ok, true);
  assert.ok(keepRes.backupId);
  assert.equal(restoreBackupSnapshot(keepRes.backupId, { homeDir: sb.homeDir, backupDir }).ok, true);
  const remRes = await actOnLargeSkill('remove', 'ext-big', null, { ...sb, backupDir, dryRun: false });
  assert.equal(remRes.ok, true);
  assert.ok(remRes.backupId);
  assert.equal(fs.lstatSync(extLink, { throwIfNoEntry: false }), undefined);
  assert.ok(fs.existsSync(extSkill));
  const snap = getBackupSnapshot(remRes.backupId, { homeDir: sb.homeDir, backupDir });
  assert.equal(snap.ok, true);
  const normalizeLinkTarget = (raw) => {
    const resolved = path.resolve(path.dirname(extLink), String(raw).replace(/^\\\\\?\\/, ''));
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  };
  assert.ok(
    snap.snapshot.entries.some(
      (e) =>
        e.kind === 'symlink' &&
        e.path === extLink &&
        typeof e.symlinkTarget === 'string' &&
        e.symlinkTarget.length > 0 &&
        normalizeLinkTarget(e.symlinkTarget) === normalizeLinkTarget(extSkill)
    )
  );
  const extRestore = restoreBackupSnapshot(remRes.backupId, { homeDir: sb.homeDir, backupDir });
  assert.equal(extRestore.ok, true);
  assert.deepEqual(JSON.parse(fs.readFileSync(agentsLock, 'utf8')), { skills: { 'ext-big': { version: '1' } } });
  // 2. Workspace outside HOME with workspace lockfiles + full round-trip restore via --cwd (extraAllowedRoots)
  const wsDir = path.join(outside, 'workspace');
  const wsSkill = skill(path.join(wsDir, '.agents', 'skills'), 'ws-big', 520);
  const wsLock = path.join(wsDir, '.agents', '.skill-lock.json');
  const rootLock = path.join(wsDir, 'skills-lock.json');
  write(wsLock, JSON.stringify({ skills: { 'ws-big': { version: '1' } } }));
  write(rootLock, JSON.stringify({ skills: { 'ws-big': { version: '1' } } }));
  const wsDone = await actOnLargeSkill('remove', 'ws-big', null, { ...sb, cwd: wsDir, backupDir, dryRun: false });
  assert.equal(wsDone.ok, true);
  assert.ok(wsDone.backupId);
  assert.equal(fs.existsSync(wsSkill), false);
  assert.deepEqual(JSON.parse(fs.readFileSync(wsLock, 'utf8')), { skills: {} });
  assert.deepEqual(JSON.parse(fs.readFileSync(rootLock, 'utf8')), { skills: {} });
  const wsRestore = restoreBackupSnapshot(wsDone.backupId, { homeDir: sb.homeDir, backupDir, extraAllowedRoots: [wsDir] });
  assert.equal(wsRestore.ok, true);
  assert.equal(fs.existsSync(path.join(wsSkill, 'SKILL.md')), true);
  assert.deepEqual(JSON.parse(fs.readFileSync(wsLock, 'utf8')), { skills: { 'ws-big': { version: '1' } } });
  assert.deepEqual(JSON.parse(fs.readFileSync(rootLock, 'utf8')), { skills: { 'ws-big': { version: '1' } } });
  // 3. Custom HERMES_HOME outside HOME (both via opts and via process.env.HERMES_HOME in CLI)
  const customHermes = path.join(outside, 'custom-hermes');
  const hermesAlias = path.join(customHermes, 'skills', 'hermes-alias');
  link(sb.src, hermesAlias);
  const hermesCli = spawnSync(process.execPath, [bin, 'skills', 'remove', 'refactor', '--dry-run', '--json'], {
    cwd: sb.cwd, encoding: 'utf8', shell: false, timeout: 60_000,
    env: {
      ...process.env, HOME: sb.homeDir, USERPROFILE: sb.homeDir, LOCALAPPDATA: sb.localAppData,
      HERMES_HOME: customHermes, HM_CONFIG_DIR: path.join(sb.homeDir, 'config'), HM_BACKUP_DIR: backupDir, HM_OFFLINE: '1',
    },
  });
  assert.equal(hermesCli.status, 0, hermesCli.stderr);
  assert.ok(JSON.parse(hermesCli.stdout).removeLinks.includes('hermes/hermes-alias'));
  const hermesRes = await sb.args('remove', null, { hermesHome: customHermes, backupDir, dryRun: false });
  assert.equal(hermesRes.ok, true);
  assert.ok(hermesRes.removeLinks.includes('hermes/hermes-alias'));
  assert.equal(fs.lstatSync(hermesAlias, { throwIfNoEntry: false }), undefined);
  // 4. WSL workspace boundary excludes /mnt/c/Users/<user> even when a matching alias exists there
  skill(sb.root, 'refactor', 501);
  const wslTarget = path.join(outside, 'wsl-winhome');
  const wslAlias = path.join(wslTarget, '.agents', 'skills', 'wsl-alias');
  link(sb.src, wslAlias);
  const wslLink = path.join(outside, 'wsl-cwd-link');
  link(wslTarget, wslLink);
  const nonWslPreview = await sb.args('remove', null, { cwd: wslLink, isWsl: false, dryRun: true });
  assert.ok(nonWslPreview.removeLinks.includes('workspace-agents/wsl-alias'));
  if (process.platform !== 'win32') {
    const wslPreview = await sb.args('remove', null, {
      cwd: wslLink,
      isWsl: true,
      realpathSync: (p) => (path.resolve(p) === path.resolve(wslLink) ? '/mnt/c/Users/testuser' : fs.realpathSync(p)),
      dryRun: true,
    });
    assert.equal(wslPreview.removeLinks.includes('workspace-agents/wsl-alias'), false);
  }
  // Cross-platform POSIX WSL path guard check (native win32 drive-letter paths are not POSIX WSL paths)
  let wslRealpathCalls = 0;
  const wslPosixPreview = await sb.args('remove', null, {
    cwd: '/home/testuser/winhome',
    isWsl: true,
    lstatSync: () => ({ isSymbolicLink: () => true, isDirectory: () => false, isFile: () => false }),
    realpathSync: () => {
      wslRealpathCalls += 1;
      return '/mnt/c/Users/testuser';
    },
    dryRun: true,
  });
  assert.ok(wslRealpathCalls >= 2);
  assert.equal(wslPosixPreview.removeLinks.includes('workspace-agents/wsl-alias'), false);
});

test('primary selector mismatch, keep TOCTOU, in-place lockfile failure, and external HERMES_HOME uninstall', async (t) => {
  const sb = sandbox(t);
  // 1. Primary copy whose directory name differs from canonical sk.id uses its own selector
  const fooDir = skill(sb.root, 'foo', 5, 'Shared frontmatter');
  const barDir = skill(path.join(sb.homeDir, '.claude', 'skills'), 'bar', 520, 'Shared frontmatter');
  write(path.join(fooDir, 'SKILL.md'), '---\nname: SharedBig\ndescription: Shared\n---\nlean\n');
  write(path.join(barDir, 'SKILL.md'), '---\nname: SharedBig\ndescription: Shared\n---\n' + 'line\n'.repeat(520));
  link(barDir, path.join(sb.homeDir, '.codex', 'skills', 'bar-link'));
  const shared = sb.scan().find((r) => r.name === 'SharedBig');
  assert.equal(shared.id, 'foo');
  assert.match(shared.selector, /^bar@[0-9a-f]{16}$/);
  assert.equal(shared.scope, 'Claude (~/.claude)');
  await assert.rejects(actOnLargeSkill('remove', 'foo', null, { ...sb, dryRun: true }), /exact directory name/);
  const barRemoved = await actOnLargeSkill('remove', shared.selector, null, { ...sb, dryRun: false });
  assert.equal(barRemoved.ok, true);
  assert.equal(fs.existsSync(barDir), false);
  assert.equal(fs.existsSync(fooDir), true);

  // 2. Keep rejects if SKILL.md is replaced with identical bytes during backup
  const origBytes = fs.readFileSync(path.join(sb.src, 'SKILL.md'), 'utf8');
  await assert.rejects(
    sb.args('keep', null, {
      snapshot: async () => {
        fs.unlinkSync(path.join(sb.src, 'SKILL.md'));
        fs.writeFileSync(path.join(sb.src, 'SKILL.md'), origBytes);
        return { ok: true, backupId: 'snap-keep-toctou' };
      },
    }),
    /changed/
  );
  assert.equal(sb.scan().find((r) => r.id === 'refactor').keptLarge, false);

  // 3. In-place swap still installs replacement symlink when only the lockfile write fails
  skill(sb.root, 'refactor', 10);
  const claudeDir = path.join(sb.homeDir, '.claude');
  const bigClaude = skill(path.join(claudeDir, 'skills'), 'refactor', 550);
  const claudeLock = path.join(claudeDir, '.skill-lock.json');
  write(claudeLock, JSON.stringify({ skills: { refactor: { version: '1' } } }));
  const overrideCopy = sb.scan().find((r) => r.id === 'refactor').largeCopies[0];
  const canLockDir = process.platform !== 'win32' && typeof process.getuid === 'function' && process.getuid() !== 0;
  if (canLockDir) {
    fs.chmodSync(claudeDir, 0o500);
    t.after(() => { try { fs.chmodSync(claudeDir, 0o700); } catch {} });
  }
  const lockFailRes = await actOnLargeSkill('replace', overrideCopy.selector, 'refactor', { ...sb, dryRun: false });
  if (canLockDir) {
    fs.chmodSync(claudeDir, 0o700);
    assert.equal(lockFailRes.ok, false);
    assert.ok(lockFailRes.backupId);
  } else {
    assert.equal(lockFailRes.ok, true);
  }
  assert.equal(fs.lstatSync(bigClaude).isSymbolicLink(), true);
  assert.equal(fs.realpathSync.native(bigClaude), fs.realpathSync.native(sb.src));

  // 4. Ordinary skill uninstall covers external HERMES_HOME + legacy default Hermes root and passes backup extraAllowedRoots
  const { planSkillUninstall, skillUninstallExtraRoots } = await import('../../src/skill-uninstall.js');
  const { requiredUninstallSnapshot } = await import('../../src/uninstall.js');
  const extHermes = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hm-hermes-uninst-')));
  t.after(() => rmTemp(extHermes));
  const canonSkill = skill(sb.root, 'demo-hermes', 10);
  const extHermesLink = path.join(extHermes, 'skills', 'demo-hermes');
  const legacyHermesBase = process.platform === 'win32' ? path.join(sb.localAppData, 'hermes') : path.join(sb.homeDir, '.hermes');
  const legacyHermesLink = path.join(legacyHermesBase, 'skills', 'demo-hermes');
  link(canonSkill, extHermesLink);
  link(canonSkill, legacyHermesLink);
  const plan = planSkillUninstall(['demo-hermes'], { homeDir: sb.homeDir, localAppData: sb.localAppData, hermesHome: extHermes });
  const linkPaths = plan.skills[0].links.map((l) => l.path);
  assert.ok(linkPaths.includes(extHermesLink));
  assert.ok(linkPaths.includes(legacyHermesLink));
  const extraRoots = skillUninstallExtraRoots(plan);
  assert.ok(extraRoots.includes(path.join(extHermes, 'skills')));
  const snapFn = requiredUninstallSnapshot(null, { homeDir: sb.homeDir, backupDir: sb.backupDir, extraAllowedRoots: extraRoots });
  const backupId = await snapFn([extHermesLink, legacyHermesLink, canonSkill]);
  assert.ok(backupId);
  // Deduplicate harness roots when HERMES_HOME points to ~/.claude
  const dupLink = path.join(sb.homeDir, '.claude', 'skills', 'demo-hermes');
  link(canonSkill, dupLink);
  const dupPlan = planSkillUninstall(['demo-hermes'], { homeDir: sb.homeDir, hermesHome: path.join(sb.homeDir, '.claude') });
  assert.equal(dupPlan.skills[0].links.filter((l) => l.path === dupLink).length, 1);
  // Forced relink into custom HERMES_HOME succeeds via allowedSkillRoots and verifies under the same profile
  const { planSkillHarnessLinks, applySkillHarnessLinks, verifySkillHarnessLinks } = await import('../../src/skill-install.js');
  const altDir = skill(sb.root, 'other-target', 5);
  fs.unlinkSync(extHermesLink);
  link(altDir, extHermesLink);
  const linkPlan = await planSkillHarnessLinks(['demo-hermes'], ['hermes'], { homeDir: sb.homeDir, hermesHome: extHermes });
  const linkApplied = await applySkillHarnessLinks(linkPlan, { force: true, backupDir: sb.backupDir });
  assert.equal(linkApplied.ok, true);
  assert.equal(fs.realpathSync.native(extHermesLink), fs.realpathSync.native(canonSkill));
  const linkVerified = await verifySkillHarnessLinks(linkApplied);
  assert.equal(linkVerified.skills[0].harnesses[0].configured, true);
  // Remote HERMES_HOME is reported as blocked and apply returns ok: false
  const remotePlan = await planSkillHarnessLinks(['demo-hermes'], ['hermes'], { homeDir: sb.homeDir, hermesHome: '\\\\server\\share\\hermes' });
  assert.equal(remotePlan.skills[0].targets[0].status, 'blocked');
  assert.equal((await applySkillHarnessLinks(remotePlan)).ok, false);
  // Symlinked HERMES_HOME (including missing child or external symlinked parent) is blocked before writing through it
  const symHermes = path.join(sb.homeDir, 'sym-hermes');
  link(extHermes, symHermes);
  const symPlan = await planSkillHarnessLinks(['demo-hermes'], ['hermes'], { homeDir: sb.homeDir, hermesHome: symHermes });
  assert.equal(symPlan.skills[0].targets[0].status, 'blocked');
  const nestedSymPlan = await planSkillHarnessLinks(['demo-hermes'], ['hermes'], { homeDir: sb.homeDir, hermesHome: path.join(symHermes, 'missing-child') });
  assert.equal(nestedSymPlan.skills[0].targets[0].status, 'blocked');
  const extSymParent = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hm-ext-sym-')));
  t.after(() => rmTemp(extSymParent));
  const extSymDir = path.join(extSymParent, 'link-parent');
  link(extHermes, extSymDir);
  const extSymChild = path.join(extSymDir, 'sub-profile');
  fs.mkdirSync(extSymChild, { recursive: true });
  const extSymPlan = await planSkillHarnessLinks(['demo-hermes'], ['hermes'], { homeDir: sb.homeDir, hermesHome: extSymChild });
  assert.equal(extSymPlan.skills[0].targets[0].status, 'blocked');
  // External link replaced by a directory between planning and apply is refused without deleting the directory
  const { applySkillUninstallPlan } = await import('../../src/skill-uninstall.js');
  const swappedPlan = planSkillUninstall(['demo-hermes'], { homeDir: sb.homeDir, localAppData: sb.localAppData, hermesHome: extHermes });
  fs.unlinkSync(extHermesLink);
  const replacedFile = path.join(extHermesLink, 'keep.txt');
  write(replacedFile, 'do not delete');
  const swappedRes = await applySkillUninstallPlan(swappedPlan, { snapshot: async () => 'unused' });
  assert.equal(swappedRes.ok, false);
  assert.equal(fs.readFileSync(replacedFile, 'utf8'), 'do not delete');
  // Lean primary copy with selector is usable as a replacement alternative
  const leanAlt = skill(sb.root, 'lean-orig', 4, 'Shared replace target');
  const leanBar = skill(path.join(sb.homeDir, '.claude', 'skills'), 'lean-bar', 4, 'Shared replace target');
  write(path.join(leanAlt, 'SKILL.md'), '---\nname: LeanTarget\ndescription: Review and refactor modules\n---\nlean\n');
  write(path.join(leanBar, 'SKILL.md'), '---\nname: LeanTarget\ndescription: Review and refactor modules\n---\nlean\n');
  link(leanBar, path.join(sb.homeDir, '.codex', 'skills', 'lean-bar-link'));
  const bigRev = skill(sb.root, 'big-rev', 520, 'Review and refactor modules');
  assert.ok(fs.existsSync(bigRev));
  const bigRow = sb.scan().find((r) => r.id === 'big-rev');
  const selAlt = bigRow.alternatives.find((a) => a.name === 'lean-bar');
  assert.ok(selAlt && selAlt.id.startsWith('lean-bar@'));
  const selPreview = await actOnLargeSkill('replace', 'big-rev', selAlt.id, { ...sb, dryRun: true });
  assert.equal(selPreview.ok, true);
});

test('over-4MiB SKILL.md still counts lines past 256 KiB prefix and TUI renders large skill warning badge', async (t) => {
  const sb = sandbox(t);
  const bigFile = path.join(sb.root, 'huge-file', 'SKILL.md');
  const padLine = 'x'.repeat(2048) + '\n';
  const bigContent = '---\nname: huge-file\ndescription: Huge file\n---\n' + padLine.repeat(2100);
  write(bigFile, bigContent);
  const statBytes = Buffer.byteLength(bigContent, 'utf8');
  assert.ok(statBytes > 4 * 1024 * 1024);
  const fp = measureSkillFootprint(bigFile, { text: bigContent.slice(0, 256 * 1024), truncated: true, sizeBytes: statBytes }, 'user-authored');
  assert.equal(fp.bloated, true);
  assert.equal(fp.capped, true);
  // TUI ecosystem rendering shows warning status and badge for unique unsuppressed large skill
  const { getEcosystemItems, buildEcosystemMasterPanel } = await import('../../src/tui/ecosystem.js');
  const { createInitialTuiState } = await import('../../src/tui/state.js');
  const skills = sb.scan();
  const state = createInitialTuiState({ loading: false });
  state.tab = 'ecosystem';
  state.ecoSection = 'issues';
  state.ecosystem = { skills, mcpServers: [], mcpGroups: [], lsps: [], configs: [], rules: [], hooks: [] };
  const issueRows = getEcosystemItems(state);
  const bigRow = issueRows.find((r) => r.kind === 'skill' && r.skill?.id === 'refactor');
  assert.equal(bigRow.hasIssue, true);
  assert.equal(bigRow.isLargeSkill, true);
  const issuesScreen = buildEcosystemMasterPanel(state, 120, 30).join('\n');
  assert.ok(issuesScreen.includes('large skill'), 'Issues view should show large skill status');
  state.ecoSection = 'skill';
  const skillScreen = buildEcosystemMasterPanel(state, 120, 30).join('\n');
  assert.ok(skillScreen.includes('large skill'), 'Skills table should show large skill badge');
});

test('shared HERMES_HOME root installs once and remote HERMES_HOME still cleans local Hermes links', async (t) => {
  const sb = sandbox(t);
  const { planSkillHarnessLinks, applySkillHarnessLinks } = await import('../../src/skill-install.js');
  const { planSkillUninstall, applySkillUninstallPlan } = await import('../../src/skill-uninstall.js');
  const demoDir = skill(sb.root, 'shared-hermes-skill', 5, 'Shared root skill');
  const claudeHome = path.join(sb.homeDir, '.claude');
  const sharedPlan = await planSkillHarnessLinks(['shared-hermes-skill'], ['claude', 'hermes'], {
    homeDir: sb.homeDir,
    hermesHome: claudeHome,
  });
  const applied = await applySkillHarnessLinks(sharedPlan);
  assert.equal(applied.ok, true);
  assert.deepEqual(applied.skills[0].targets.map((r) => r.status), ['linked', 'linked']);

  // Remote UNC HERMES_HOME must not hide the local default Hermes link during uninstall
  const defaultHermesSkills = process.platform === 'win32'
    ? path.join(sb.localAppData, 'hermes', 'skills')
    : path.join(sb.homeDir, '.hermes', 'skills');
  const localHermesLink = path.join(defaultHermesSkills, 'shared-hermes-skill');
  link(demoDir, localHermesLink);
  const uninstallPlan = planSkillUninstall(['shared-hermes-skill'], {
    homeDir: sb.homeDir,
    localAppData: sb.localAppData,
    hermesHome: '\\\\remote-host\\share\\hermes',
  });
  assert.ok(uninstallPlan.skills[0].links.some((l) => l.path === localHermesLink));
  const res = await applySkillUninstallPlan(uninstallPlan, { snapshot: async () => 'bak-remote-hermes' });
  assert.equal(res.ok, true);
  assert.equal(fs.lstatSync(localHermesLink, { throwIfNoEntry: false }), undefined);
});
});

describe('skills-budget-742', () => {
// #742: skill progressive-disclosure budget (`hm skills --budget`) and lint (`hm skills lint`,
// `hm doctor --project`, `hm doctor`).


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
});

describe('skills-split-lazy-load-743', () => {
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const BIN_PATH = path.join(REPO_ROOT, 'bin', 'hm.js');

function makeSandbox() {
  const rawRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-743-'));
  const root = typeof fs.realpathSync.native === 'function' ? fs.realpathSync.native(rawRoot) : fs.realpathSync(rawRoot);
  const homeDir = path.join(root, 'home');
  const cwd = path.join(root, 'repo');
  const configDir = path.join(root, 'config');
  const backupDir = path.join(root, 'backups');
  for (const d of [homeDir, cwd, configDir, backupDir, path.join(cwd, '.git')]) {
    fs.mkdirSync(d, { recursive: true });
  }
  return { root, homeDir, cwd, configDir, backupDir };
}

function rmTemp(dir) {
  fs.rmSync(dir, { recursive: true, force: true });
}

function writeFile(filePath, text) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, text, 'utf8');
  return filePath;
}

function buildMonolithicSkill({
  name = 'deploy-helper',
  description = 'Helps run release deployments safely.',
  extraFrontmatter = 'version: 1.4.0\nauthor: test-author\nmetadata:\n  team: platform\n  tier: internal\ncustom_flag: enabled',
  eol = '\n',
  refLines = 180,
  exampleLines = 160,
  includeFenceHeading = true,
} = {}) {
  const fm = [
    '---',
    `name: ${name}`,
    `description: ${description}`,
    ...(extraFrontmatter ? extraFrontmatter.split('\n') : []),
    '---',
  ].join(eol);

  const overview = [
    `# ${name}`,
    '',
    'Use this skill to run safe staged deployments.',
    '',
    '## Overview',
    '',
    '1. Verify release checks.',
    '2. Confirm target environment.',
    '3. Follow the references below as needed.',
  ].join(eol);

  const fenceBlock = includeFenceHeading
    ? ['```markdown', '## Not A Real Heading Inside Code Fence', 'example line', '```']
    : [];

  const apiRefBody = [
    '## API Reference',
    '',
    '### Authentication',
    'Pass a short-lived token in headers.',
    ...fenceBlock,
    '### Endpoints',
    ...Array.from({ length: refLines }, (_, i) => `- Endpoint detail line ${i + 1}: describe status and retry behavior.`),
  ].join(eol);

  const examplesBody = [
    '## Usage Examples',
    '',
    '### Staging Rollout',
    ...Array.from({ length: exampleLines }, (_, i) => `- Example walkthrough step ${i + 1}: verify rollout health.`),
  ].join(eol);

  return `${fm}${eol}${overview}${eol}${eol}${apiRefBody}${eol}${eol}${examplesBody}${eol}`;
}

function runCli(args, sb) {
  return spawnSync(process.execPath, [BIN_PATH, ...args], {
    cwd: sb.cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      HOME: sb.homeDir,
      USERPROFILE: sb.homeDir,
      XDG_CONFIG_HOME: sb.configDir,
      HM_CONFIG_DIR: sb.configDir,
      HM_BACKUP_DIR: sb.backupDir,
      HM_NO_COLOR: '1',
      NO_COLOR: '1',
    },
  });
}

// ── 1. Pure skill splitter tests ──────────────────────────────────────────

test('#743 skill-split: preserves exact frontmatter, skips fenced headings, and leaves lean router with read-when conditions', () => {
  const raw = buildMonolithicSkill({ eol: '\r\n' });
  const fmBefore = extractFrontmatterRaw(raw);
  assert.equal(fmBefore.hasFrontmatter, true);
  assert.equal(fmBefore.eol, '\r\n');

  const parsed = parseMarkdownH2Sections(fmBefore.body, fmBefore.bodyStartLine);
  assert.deepEqual(
    parsed.sections.map((s) => s.title),
    ['Overview', 'API Reference', 'Usage Examples'],
    'headings inside fenced code blocks must not be parsed as H2 sections'
  );

  const preview = buildSkillSplitPreview(raw, { fallbackName: 'deploy-helper' });
  assert.equal(preview.ok, true);
  assert.equal(preview.status, 'planned');
  assert.equal(preview.refFiles.length, 2);
  assert.deepEqual(preview.refFiles.map((r) => r.relPath), ['references/api-reference.md', 'references/usage-examples.md']);
  assert.ok(preview.afterText.includes('[API Reference](references/api-reference.md) — Read when '));
  assert.ok(preview.afterText.includes('[Usage Examples](references/usage-examples.md) — Read when '));
  assert.ok(preview.afterText.includes('## Overview'), 'core Overview section stays inline');
  assert.ok(preview.afterText.includes('custom_flag: enabled'), 'custom frontmatter preserved');
  assert.ok(preview.afterText.includes('  team: platform'), 'nested metadata preserved');
  assert.equal(preview.verification.frontmatterPreserved, true);
  assert.deepEqual(preview.verification.brokenLinks, []);
  assert.equal(preview.verification.passesMaxBodyLines, true);
  assert.ok(preview.metrics.afterBodyLines < 50, `expected lean router, got ${preview.metrics.afterBodyLines} lines`);

  // Idempotency: re-running on the split router yields noop.
  const second = buildSkillSplitPreview(preview.afterText, {
    fallbackName: 'deploy-helper',
    existingRefFiles: preview.refFiles.map((r) => `${r.slug}.md`),
  });
  assert.equal(second.status, 'noop');

  // Relative links inside moved sections are rewritten for `references/<slug>.md`, skipping fences.
  const withLinks = [
    '---', 'name: linked', 'description: test', '---',
    '# Linked', '', '## API Reference',
    'See [helper](scripts/run.sh) and [extra](references/extra.md).',
    '```md', '[fenced](scripts/fenced.sh)', '```',
    ...Array.from({ length: 20 }, (_, i) => `- line ${i}`),
    '',
  ].join('\n');
  const linkedPreview = buildSkillSplitPreview(withLinks, { fallbackName: 'linked' });
  assert.equal(linkedPreview.status, 'planned');
  assert.ok(linkedPreview.refFiles[0].content.includes('[helper](../scripts/run.sh)'));
  assert.ok(linkedPreview.refFiles[0].content.includes('[extra](extra.md)'));
  assert.ok(linkedPreview.refFiles[0].content.includes('[fenced](scripts/fenced.sh)'));
});

test('#743 slugifyHeading: handles Windows reserved names, diacritics, and collision disambiguation', () => {
  const used = new Set();
  const existing = new Set(['api-reference.md']);
  assert.equal(slugifyHeading('CON', 0, used, existing), 'con-ref');
  assert.equal(slugifyHeading('NUL', 1, used, existing), 'nul-ref');
  assert.equal(slugifyHeading('API Reference', 2, used, existing), 'api-reference-2');
  assert.equal(slugifyHeading('API Reference', 3, used, existing), 'api-reference-3');
  assert.equal(slugifyHeading('Café Guide', 4, used, existing), 'cafe-guide');
  assert.equal(slugifyHeading('!!!', 5, used, existing), 'section-6');
});

// ── 2. Disk round-trip, dry-run, backup/rollback, 0600, TOCTOU, symlinks ──

test('#743 skill-split round-trip: dry-run, 0600 atomic writes, #259 backup/rollback, and zero-error lint', async (t) => {
  const sb = makeSandbox();
  t.after(() => rmTemp(sb.root));
  const skillFile = writeFile(
    path.join(sb.cwd, '.claude', 'skills', 'deploy-helper', 'SKILL.md'),
    buildMonolithicSkill()
  );
  const originalContent = fs.readFileSync(skillFile, 'utf8');
  const skillDir = path.dirname(skillFile);

  // Plan + dry-run must not mutate disk.
  const plan = planSkillSplit(skillFile);
  assert.equal(plan.status, 'planned');
  assert.ok(plan.diffText.includes('-## API Reference'));
  assert.ok(plan.diffText.includes('+## References'));

  const dryRes = await applySkillSplit(plan, { dryRun: true, backupDir: sb.backupDir, homeDir: sb.homeDir });
  assert.equal(dryRes.ok, true);
  assert.equal(dryRes.dryRun, true);
  assert.equal(fs.existsSync(path.join(skillDir, 'references')), false);
  assert.equal(fs.readFileSync(skillFile, 'utf8'), originalContent);

  // Apply behind #259 backup.
  const applied = await applySkillSplit(plan, { backupDir: sb.backupDir, homeDir: sb.homeDir, configDir: sb.configDir });
  assert.equal(applied.ok, true, applied.error);
  assert.equal(applied.status, 'applied');
  assert.ok(applied.backupId, 'must record #259 backup snapshot ID');
  assert.equal(applied.lintVerification.ok, true);
  assert.deepEqual(applied.lintVerification.danglingReferences, []);
  assert.equal(applied.lintVerification.errors, 0);
  assert.equal(applied.lintVerification.warnings, 0);

  for (const rel of applied.createdFiles) {
    const abs = path.join(skillDir, rel);
    assert.ok(fs.existsSync(abs), `expected created file ${rel}`);
    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(abs).mode & 0o777, 0o600, `${rel} must have 0600 mode`);
    }
  }
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(skillFile).mode & 0o777, 0o600, 'SKILL.md must have 0600 mode');
  }

  // Verify progressive-disclosure lint passes cleanly with zero broken references.
  const measured = measureSkillFile(skillFile, { fallbackName: 'deploy-helper', containmentRoots: [sb.cwd] });
  assert.ok(measured);
  assert.equal(measured.danglingReferences.length, 0);
  assert.equal(measured.tier3.referencesFiles, 2);
  const lintItems = lintSkillDisclosure({
    skills: [{ name: measured.name, scope: '.claude/skills', path: skillFile, harnessIds: ['claude'], disclosure: measured }],
  });
  assert.equal(lintItems.length, 0, `expected zero lint findings after split, got: ${JSON.stringify(lintItems)}`);

  // Rollback via backup snapshot restores exact original SKILL.md.
  const restored = restoreBackupSnapshot(applied.backupId, {
    backupDir: sb.backupDir,
    homeDir: sb.homeDir,
    extraAllowedRoots: [skillDir],
  });
  assert.equal(restored.ok, true, restored.error);
  assert.equal(fs.readFileSync(skillFile, 'utf8'), originalContent);
});

test('#743 skill-split safety: backup failure aborts cleanly, TOCTOU blocks stale apply, and symlinked references/ is refused', async (t) => {
  const sb = makeSandbox();
  t.after(() => rmTemp(sb.root));
  const skillFile = writeFile(
    path.join(sb.cwd, '.claude', 'skills', 'guarded', 'SKILL.md'),
    buildMonolithicSkill({ name: 'guarded' })
  );
  const skillDir = path.dirname(skillFile);
  const original = fs.readFileSync(skillFile, 'utf8');

  // 1. Backup failure must abort before touching disk.
  const plan1 = planSkillSplit(skillFile);
  assert.equal(plan1.status, 'planned');
  const failedBackup = await applySkillSplit(plan1, {
    invokeBackup: async () => ({ ok: false, error: 'backup store unavailable' }),
  });
  assert.equal(failedBackup.ok, false);
  assert.match(failedBackup.error, /Pre-mutation backup failed/);
  assert.equal(fs.existsSync(path.join(skillDir, 'references')), false);
  assert.equal(fs.readFileSync(skillFile, 'utf8'), original);

  // 2. Concurrent edit between plan and apply (TOCTOU) must fail cleanly.
  fs.writeFileSync(skillFile, `${original}\n<!-- concurrent edit -->\n`, 'utf8');
  const staleRes = await applySkillSplit(plan1, { backupDir: sb.backupDir, homeDir: sb.homeDir });
  assert.equal(staleRes.ok, false);
  assert.match(staleRes.error, /changed on disk since preview/i);
  assert.equal(fs.existsSync(path.join(skillDir, 'references')), false);

  // 3. Remote UNC path is rejected.
  const uncPlan = planSkillSplit('\\\\server\\share\\skill\\SKILL.md');
  assert.equal(uncPlan.ok, false);
  assert.match(uncPlan.error, /remote|UNC/i);

  // 4. Symlinked references/ directory is rejected.
  const outsideDir = path.join(sb.root, 'outside-refs');
  fs.mkdirSync(outsideDir, { recursive: true });
  let linked = false;
  try {
    fs.symlinkSync(outsideDir, path.join(skillDir, 'references'), process.platform === 'win32' ? 'junction' : 'dir');
    linked = true;
  } catch {
    // Symlinks unavailable in this environment; skip symlink assertion.
  }
  if (linked) {
    const symPlan = planSkillSplit(skillFile);
    assert.equal(symPlan.ok, false);
    assert.match(symPlan.error, /symlinked references/i);
  }
});

// ── 3. Cursor .mdc and Claude SKILL.md frontmatter lazy-load toggles ──────

test('#743 Cursor .mdc lazy-load toggle: suggested & explicit globs, metadata preservation, backup/rollback', async (t) => {
  const sb = makeSandbox();
  t.after(() => rmTemp(sb.root));
  const mdcPath = writeFile(
    path.join(sb.cwd, '.cursor', 'rules', 'typescript.mdc'),
    '---\ndescription: TypeScript coding standards\nauthor: team-core\nalwaysApply: true\n---\n\nAlways use strict types.\n'
  );
  const original = fs.readFileSync(mdcPath, 'utf8');

  assert.deepEqual(suggestCursorGlobs({ filePath: mdcPath }), ['**/*.ts', '**/*.tsx']);
  assert.deepEqual(suggestCursorGlobs({ filePath: 'build-guidelines.mdc' }), ['**/*'], 'build must not match ui');
  assert.deepEqual(suggestCursorGlobs({ filePath: 'english-prose.mdc' }), ['**/*'], 'english must not match sh');
  assert.deepEqual(suggestCursorGlobs({ filePath: 'decision-log.mdc' }), ['**/*'], 'decision must not match ci');
  assert.throws(() => parseGlobListInput('**/*.ts\ninjected: true'), /newlines|control/i);

  // Suggested globs preview + apply.
  const suggestedPlan = planCursorRuleLazyLoad(mdcPath, { cwd: sb.cwd });
  assert.equal(suggestedPlan.status, 'planned');
  assert.equal(suggestedPlan.globsSuggested, true);
  assert.deepEqual(suggestedPlan.globs, ['**/*.ts', '**/*.tsx']);
  assert.ok(suggestedPlan.diffText.includes('-alwaysApply: true'));
  assert.ok(suggestedPlan.diffText.includes('+alwaysApply: false'));
  assert.ok(suggestedPlan.diffText.includes('+globs: "**/*.ts, **/*.tsx"'));

  // Explicit user-supplied globs + backup + rollback.
  const customPlan = planCursorRuleLazyLoad(mdcPath, { globs: 'src/**/*.ts, test/**/*.ts', cwd: sb.cwd });
  assert.equal(customPlan.globsSuggested, false);
  assert.deepEqual(customPlan.globs, ['src/**/*.ts', 'test/**/*.ts']);

  const applied = await applyFrontmatterToggle(customPlan, { backupDir: sb.backupDir, homeDir: sb.homeDir });
  assert.equal(applied.ok, true, applied.error);
  assert.ok(applied.backupId);
  const afterText = fs.readFileSync(mdcPath, 'utf8');
  const fm = parseMdcFrontmatter(afterText);
  assert.equal(fm.alwaysApply, false);
  assert.deepEqual(fm.globs, ['src/**/*.ts', 'test/**/*.ts']);
  assert.equal(fm.description, 'TypeScript coding standards');
  assert.ok(afterText.includes('author: team-core'), 'custom frontmatter preserved');

  // Verify lint clears Cursor eager-load finding.
  const rb = auditRulesBudget({ homeDir: null, cwd: sb.cwd, includeGlobal: false });
  const lintItems = lintSkillDisclosure({ rulesBudget: rb });
  assert.equal(lintItems.filter((i) => i.kind === 'skill-eager-load').length, 0);

  // Restore original via backup snapshot.
  const restored = restoreBackupSnapshot(applied.backupId, {
    backupDir: sb.backupDir,
    homeDir: sb.homeDir,
    extraAllowedRoots: [path.dirname(mdcPath)],
  });
  assert.equal(restored.ok, true, restored.error);
  assert.equal(fs.readFileSync(mdcPath, 'utf8'), original);

  // Direct transform edge cases: CRLF + empty globs: [] replacement + unclosed frontmatter failure.
  const crlfRes = transformCursorMdcLazyLoad('---\r\ndescription: SQL rules\r\nglobs: []\r\nalwaysApply: true\r\n---\r\nBody.\r\n', { filePath: 'sql.mdc' });
  assert.equal(crlfRes.status, 'planned');
  assert.ok(crlfRes.afterText.includes('globs: "**/*.sql"\r\n'));
  assert.ok(crlfRes.afterText.includes('alwaysApply: false\r\n'));
  assert.equal(transformCursorMdcLazyLoad('---\nalwaysApply: true\nno closing fence', { filePath: 'bad.mdc' }).ok, false);
});

test('#743 Claude Code skill lazy-load toggles: disable-model-invocation and paths scoping + budget effect', async (t) => {
  const sb = makeSandbox();
  t.after(() => rmTemp(sb.root));
  const skillPath = writeFile(
    path.join(sb.cwd, '.claude', 'skills', 'release-ops', 'SKILL.md'),
    '---\nname: release-ops\ndescription: Manual release checklist for maintainers.\nversion: 2.0.0\ncustom_owner: release-eng\n---\n\n# Release Ops\n\nFollow steps.\n'
  );
  const original = fs.readFileSync(skillPath, 'utf8');

  // 1. Toggle disable-model-invocation: true.
  const planDisable = planClaudeSkillLazyLoad(skillPath, { mode: 'disable-model-invocation', cwd: sb.cwd });
  assert.equal(planDisable.status, 'planned');
  assert.ok(planDisable.diffText.includes('+disable-model-invocation: true'));

  const appliedDisable = await applyFrontmatterToggle(planDisable, { backupDir: sb.backupDir, homeDir: sb.homeDir });
  assert.equal(appliedDisable.ok, true, appliedDisable.error);
  assert.ok(appliedDisable.backupId);
  const disabledText = fs.readFileSync(skillPath, 'utf8');
  assert.ok(disabledText.includes('custom_owner: release-eng'), 'custom frontmatter preserved');
  const parsedDisabled = parseSkillDisclosure(disabledText, 'release-ops');
  assert.equal(parsedDisabled.disableModelInvocation, true);
  assert.equal(parsedDisabled.name, 'release-ops');

  // Budget excludes disable-model-invocation skill from alwaysLoaded.
  const m1 = measureSkillFile(skillPath, { fallbackName: 'release-ops', containmentRoots: [sb.cwd] });
  const b1 = computeSkillContextBudget({
    skills: [{ name: 'release-ops', scope: '.claude/skills', path: skillPath, harnessIds: ['claude'], disclosure: m1 }],
  });
  assert.equal(b1.harnesses[0].alwaysLoaded.skillCount, 0);
  assert.equal(b1.harnesses[0].onDemand.disabledSkillCount, 1);

  // Restore original and test paths: scoping.
  const restored = restoreBackupSnapshot(appliedDisable.backupId, {
    backupDir: sb.backupDir,
    homeDir: sb.homeDir,
    extraAllowedRoots: [path.dirname(skillPath)],
  });
  assert.equal(restored.ok, true);
  assert.equal(fs.readFileSync(skillPath, 'utf8'), original);

  // 2. Toggle paths: scoping.
  const planPaths = planClaudeSkillLazyLoad(skillPath, { mode: 'paths', paths: ['src/release/**', 'scripts/release*.mjs'], cwd: sb.cwd });
  assert.equal(planPaths.status, 'planned');
  assert.ok(planPaths.diffText.includes('+paths:'));
  assert.ok(planPaths.diffText.includes('+  - "src/release/**"'));

  const appliedPaths = await applyFrontmatterToggle(planPaths, { backupDir: sb.backupDir, homeDir: sb.homeDir });
  assert.equal(appliedPaths.ok, true, appliedPaths.error);
  const parsedPaths = parseSkillDisclosure(fs.readFileSync(skillPath, 'utf8'), 'release-ops');
  assert.deepEqual(parsedPaths.paths, ['src/release/**', 'scripts/release*.mjs']);

  const m2 = measureSkillFile(skillPath, { fallbackName: 'release-ops', containmentRoots: [sb.cwd] });
  const b2 = computeSkillContextBudget({
    skills: [{ name: 'release-ops', scope: '.claude/skills', path: skillPath, harnessIds: ['claude'], disclosure: m2 }],
  });
  assert.equal(b2.harnesses[0].alwaysLoaded.skillCount, 0);
  assert.equal(b2.harnesses[0].onDemand.conditionalSkillCount, 1);

  // Direct transform handles SKILL.md with no frontmatter cleanly.
  const bare = transformClaudeSkillLazyLoad('# Plain Skill\n\nBody text.\n', { mode: 'disable-model-invocation', fallbackName: 'plain' });
  assert.equal(bare.status, 'planned');
  assert.equal(parseSkillDisclosure(bare.afterText, 'plain').disableModelInvocation, true);
});

// ── 4. Doctor Tier 2 integration ──────────────────────────────────────────

test('#743 Doctor Tier 2 fixes: monolithic SKILL.md split, Cursor .mdc globs, and Claude lazy-load', async (t) => {
  const sb = makeSandbox();
  t.after(() => rmTemp(sb.root));

  assert.ok(FIXABLE_DOCTOR_KINDS.includes('skill-budget'));
  assert.ok(FIXABLE_DOCTOR_KINDS.includes('skill-eager-load'));

  const monoSkill = writeFile(
    path.join(sb.cwd, '.claude', 'skills', 'big-skill', 'SKILL.md'),
    buildMonolithicSkill({ name: 'big-skill' })
  );
  const cursorRule = writeFile(
    path.join(sb.cwd, '.cursor', 'rules', 'python.mdc'),
    '---\ndescription: Python style rules\nalwaysApply: true\n---\nUse type hints.\n'
  );
  writeFile(path.join(sb.cwd, 'hm.json'), JSON.stringify({ skills: { maxDescriptionChars: 20 } }));
  const verboseClaudeSkill = writeFile(
    path.join(sb.cwd, '.claude', 'skills', 'manual-audit', 'SKILL.md'),
    '---\nname: manual-audit\ndescription: A deliberately verbose manual skill description exceeding twenty characters.\n---\n# Manual Audit\n\nRun manually.\n'
  );

  const diag = runDoctorDiagnostics({ harnesses: [], homeDir: sb.homeDir, cwd: sb.cwd, pathEnv: '', env: {} });
  const monoItem = diag.items.find((i) => i.key?.startsWith('skill-budget:monolithic-body:'));
  const cursorItem = diag.items.find((i) => i.key?.startsWith('skill-eager-load:cursor-always-apply:'));
  const descItem = diag.items.find((i) => i.key?.startsWith('skill-budget:description-chars:') && i.path === verboseClaudeSkill);
  assert.ok(monoItem, 'monolithic body finding expected');
  assert.ok(cursorItem, 'cursor alwaysApply finding expected');
  assert.ok(descItem, 'description-chars warn finding expected');

  assert.equal(getItemFixTier(monoItem), FIX_TIERS.CONFIRM_WITH_DIFF);
  assert.equal(getItemFixTier(cursorItem), FIX_TIERS.CONFIRM_WITH_DIFF);
  assert.equal(getItemFixTier(descItem), FIX_TIERS.CONFIRM_WITH_DIFF);

  // --safe-only must skip Tier 2 skill disclosure fixes.
  const safeBundle = await planDoctorFixes(diag, { safeOnly: true, cwd: sb.cwd, homeDir: sb.homeDir });
  assert.equal(safeBundle.tier1.filter((p) => p.kind === 'skill-budget' || p.kind === 'skill-eager-load').length, 0);
  assert.equal(safeBundle.tier2.filter((p) => p.kind === 'skill-budget' || p.kind === 'skill-eager-load').length, 0);

  // Plan & apply monolithic split through Doctor.
  const monoPlan = await planDoctorFix(monoItem, { cwd: sb.cwd, homeDir: sb.homeDir });
  assert.equal(monoPlan.status, 'planned');
  assert.equal(monoPlan.fixTier, FIX_TIERS.CONFIRM_WITH_DIFF);
  assert.ok(monoPlan.diffText.includes('+## References'));
  const monoRes = await applyDoctorFix(monoPlan, { cwd: sb.cwd, homeDir: sb.homeDir, backupDir: sb.backupDir, configDir: sb.configDir });
  assert.equal(monoRes.ok, true, monoRes.error);
  assert.equal(monoRes.status, 'applied');
  assert.ok(monoRes.backupId);
  assert.equal(monoRes.lintVerification.ok, true);
  assert.equal(fs.existsSync(path.join(path.dirname(monoSkill), 'references', 'api-reference.md')), true);

  // Plan & apply Cursor lazy-load through Doctor.
  const cursorPlan = await planDoctorFix(cursorItem, { cwd: sb.cwd, homeDir: sb.homeDir });
  assert.equal(cursorPlan.status, 'planned');
  assert.ok(cursorPlan.diffText.includes('+alwaysApply: false'));
  assert.ok(cursorPlan.diffText.includes('**/*.py'));
  const cursorRes = await applyDoctorFix(cursorPlan, { cwd: sb.cwd, homeDir: sb.homeDir, backupDir: sb.backupDir, configDir: sb.configDir });
  assert.equal(cursorRes.ok, true, cursorRes.error);
  assert.equal(cursorRes.status, 'applied');
  assert.ok(cursorRes.backupId);
  const cursorAfter = parseMdcFrontmatter(fs.readFileSync(cursorRule, 'utf8'));
  assert.equal(cursorAfter.alwaysApply, false);
  assert.deepEqual(cursorAfter.globs, ['**/*.py']);

  // Plan & apply Claude skill lazy-load through Doctor (`paths:` override).
  const claudePlan = await planDoctorFix(descItem, { cwd: sb.cwd, homeDir: sb.homeDir, paths: 'docs/**' });
  assert.equal(claudePlan.status, 'planned');
  assert.ok(claudePlan.diffText.includes('+paths:'));
  const claudeRes = await applyDoctorFix(claudePlan, { cwd: sb.cwd, homeDir: sb.homeDir, backupDir: sb.backupDir, configDir: sb.configDir });
  assert.equal(claudeRes.ok, true, claudeRes.error);
  assert.deepEqual(parseSkillDisclosure(fs.readFileSync(verboseClaudeSkill, 'utf8'), 'manual-audit').paths, ['docs/**']);
});

// ── 5. CLI integration tests ──────────────────────────────────────────────

test('#743 CLI integration: hm skills split, hm skills lazy-load, hm rules lazy-load, and lint round-trip', (t) => {
  const sb = makeSandbox();
  t.after(() => rmTemp(sb.root));

  const monoPath = writeFile(
    path.join(sb.cwd, '.claude', 'skills', 'mono-cli', 'SKILL.md'),
    buildMonolithicSkill({ name: 'mono-cli' })
  );
  const lazySkillPath = writeFile(
    path.join(sb.cwd, '.claude', 'skills', 'manual-cli', 'SKILL.md'),
    '---\nname: manual-cli\ndescription: Run manually for incident drills.\n---\n# Manual CLI\n\nSteps.\n'
  );
  const cursorPath = writeFile(
    path.join(sb.cwd, '.cursor', 'rules', 'frontend.mdc'),
    '---\ndescription: React component conventions\nalwaysApply: true\n---\nUse function components.\n'
  );

  // 1. hm skills split --dry-run --json previews diff without mutating disk.
  const splitDry = runCli(['skills', 'split', 'mono-cli', '--dry-run', '--json', '--cwd', sb.cwd], sb);
  assert.equal(splitDry.status, 0, splitDry.stderr);
  const splitDryJson = JSON.parse(splitDry.stdout);
  assert.equal(splitDryJson.ok, true);
  assert.equal(splitDryJson.dryRun, true);
  assert.equal(splitDryJson.status, 'planned');
  assert.ok(splitDryJson.diff.includes('+## References'));
  assert.equal(splitDryJson.refFiles.length, 2);
  assert.equal(fs.existsSync(path.join(path.dirname(monoPath), 'references')), false);

  // 2. Non-interactive without --yes fails fast with exit 2.
  const splitNoYes = runCli(['skills', 'split', 'mono-cli', '--no-input', '--cwd', sb.cwd], sb);
  assert.equal(splitNoYes.status, 2);

  // 3. hm skills split --yes --json applies split with backup and passes lint verification.
  const splitApply = runCli(['skills', 'split', 'mono-cli', '--yes', '--json', '--cwd', sb.cwd], sb);
  assert.equal(splitApply.status, 0, splitApply.stderr);
  const splitApplyJson = JSON.parse(splitApply.stdout);
  assert.equal(splitApplyJson.ok, true);
  assert.equal(splitApplyJson.status, 'applied');
  assert.ok(splitApplyJson.backupId);
  assert.equal(splitApplyJson.lintVerification.ok, true);
  assert.equal(splitApplyJson.lintVerification.danglingReferences.length, 0);

  // 4. hm skills lazy-load conflicting flags exit 2.
  const conflict = runCli(['skills', 'lazy-load', 'manual-cli', '--disable-model-invocation', '--paths', 'src/**', '--cwd', sb.cwd], sb);
  assert.equal(conflict.status, 2);

  // 5. hm skills lazy-load --disable-model-invocation --yes --json.
  const lazyDisable = runCli(['skills', 'lazy-load', 'manual-cli', '--disable-model-invocation', '--yes', '--json', '--cwd', sb.cwd], sb);
  assert.equal(lazyDisable.status, 0, lazyDisable.stderr);
  const lazyDisableJson = JSON.parse(lazyDisable.stdout);
  assert.equal(lazyDisableJson.ok, true);
  assert.equal(lazyDisableJson.status, 'applied');
  assert.ok(lazyDisableJson.backupId);
  assert.equal(parseSkillDisclosure(fs.readFileSync(lazySkillPath, 'utf8'), 'manual-cli').disableModelInvocation, true);

  // 6. hm rules lazy-load --all --dry-run --json, then apply with explicit --globs.
  const rulesDry = runCli(['rules', 'lazy-load', '--all', '--dry-run', '--json', '--cwd', sb.cwd], sb);
  assert.equal(rulesDry.status, 0, rulesDry.stderr);
  const rulesDryJson = JSON.parse(rulesDry.stdout);
  assert.equal(rulesDryJson.ok, true);
  assert.equal(rulesDryJson.rules.length, 1);
  assert.equal(rulesDryJson.rules[0].globsSuggested, true);
  assert.equal(parseMdcFrontmatter(fs.readFileSync(cursorPath, 'utf8')).alwaysApply, true);

  const rulesApply = runCli(
    ['rules', 'lazy-load', '.cursor/rules/frontend.mdc', '--globs', 'web/**/*.tsx,web/**/*.jsx', '--yes', '--json', '--cwd', sb.cwd],
    sb
  );
  assert.equal(rulesApply.status, 0, rulesApply.stderr);
  const rulesApplyJson = JSON.parse(rulesApply.stdout);
  assert.equal(rulesApplyJson.ok, true);
  assert.equal(rulesApplyJson.rules[0].status, 'applied');
  assert.ok(rulesApplyJson.rules[0].backupId);
  const mdcAfter = parseMdcFrontmatter(fs.readFileSync(cursorPath, 'utf8'));
  assert.equal(mdcAfter.alwaysApply, false);
  assert.deepEqual(mdcAfter.globs, ['web/**/*.tsx', 'web/**/*.jsx']);

  // 7. After splitting and lazy-loading, `hm skills lint --strict --ci` exits 0!
  const lintAfter = runCli(['skills', 'lint', '--ci', '--strict', '--json', '--cwd', sb.cwd], sb);
  assert.equal(lintAfter.status, 0, `expected clean strict lint, got stdout=${lintAfter.stdout} stderr=${lintAfter.stderr}`);
  const lintJson = JSON.parse(lintAfter.stdout);
  assert.equal(lintJson.summary.errors, 0);
  assert.equal(lintJson.summary.warnings, 0);

  // 8. hm doctor --fix skill-eager-load --dry-run --json previews Tier 2 Cursor fix without mutating disk.
  const eagerRule = writeFile(
    path.join(sb.cwd, '.cursor', 'rules', 'go.mdc'),
    '---\ndescription: Go conventions\nalwaysApply: true\n---\nRun gofmt.\n'
  );
  const docDry = runCli(['doctor', '--fix', 'skill-eager-load', '--dry-run', '--json', '--cwd', sb.cwd], sb);
  assert.equal(docDry.status, 0, docDry.stderr);
  const docDryJson = JSON.parse(docDry.stdout);
  const plannedCursor = (docDryJson.planned || []).find((p) => p.kind === 'skill-eager-load');
  assert.ok(plannedCursor, `expected planned tier2 skill-eager-load fix, got: ${docDry.stdout}`);
  assert.equal(plannedCursor.fixTier, 'confirm-with-diff');
  assert.ok(plannedCursor.diff.includes('+alwaysApply: false'));
  assert.ok(plannedCursor.diff.includes('**/*.go'));
  assert.equal(parseMdcFrontmatter(fs.readFileSync(eagerRule, 'utf8')).alwaysApply, true);
});

test('#743 containment root canonicalization: aliased/symlinked cwd still measures repo skills while rejecting outside links', (t) => {
  const sb = makeSandbox();
  t.after(() => rmTemp(sb.root));
  const skillFile = writeFile(
    path.join(sb.cwd, '.claude', 'skills', 'aliased-skill', 'SKILL.md'),
    buildMonolithicSkill({ name: 'aliased-skill' })
  );
  const outsideSkill = writeFile(
    path.join(sb.homeDir, '.claude', 'skills', 'outside-skill', 'SKILL.md'),
    buildMonolithicSkill({ name: 'outside-skill' })
  );

  const aliasCwd = path.join(sb.root, 'repo-alias');
  let aliasCreated = false;
  try {
    fs.symlinkSync(sb.cwd, aliasCwd, process.platform === 'win32' ? 'junction' : 'dir');
    aliasCreated = true;
  } catch {
    // Symlinks/junctions unavailable; fall back to verifying canonical containment directly.
  }

  if (aliasCreated) {
    try {
      fs.symlinkSync(
        path.dirname(outsideSkill),
        path.join(sb.cwd, '.claude', 'skills', 'outside-skill'),
        process.platform === 'win32' ? 'junction' : 'dir'
      );
    } catch {
      // Ignore if secondary symlink cannot be created.
    }
    const aliasedSkillFile = path.join(aliasCwd, '.claude', 'skills', 'aliased-skill', 'SKILL.md');
    const measured = measureSkillFile(aliasedSkillFile, { fallbackName: 'aliased-skill', containmentRoots: [aliasCwd] });
    assert.ok(measured, 'measureSkillFile must accept canonical target when containmentRoot is an alias of cwd');
    assert.equal(measured.name, 'aliased-skill');

    const collected = collectWorkspaceSkills({ cwd: aliasCwd, containmentRoots: [aliasCwd] });
    assert.deepEqual(collected.skills.map((s) => s.name), ['aliased-skill'], 'outside-repo symlink must remain excluded');
  } else {
    const measured = measureSkillFile(skillFile, { fallbackName: 'aliased-skill', containmentRoots: [sb.cwd] });
    assert.ok(measured);
  }
});
});
