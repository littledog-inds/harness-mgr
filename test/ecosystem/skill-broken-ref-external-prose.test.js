// #1023: avoid skill-broken-reference false positives on external-repo prose,
// illustrative/placeholder script examples, and `<!-- hm-external -->` opt-out markers.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { extractTier3Links, findDanglingTier3Links } from '../../src/ecosystem/skill-tiers.js';
import { isExternalRepoSlug } from '../../src/ecosystem/skill-link-context.js';
import { lintSkillDisclosure } from '../../src/ecosystem/skill-budget.js';
import { runProjectDoctorAudit } from '../../src/project-audit.js';
import { runDoctorDiagnostics } from '../../src/doctor.js';
import { rmTemp } from '../helpers/rm-temp.js';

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
