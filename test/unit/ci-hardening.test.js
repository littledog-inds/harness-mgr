import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const WORKFLOW_DIR = path.join(REPO_ROOT, '.github', 'workflows');
const read = (...parts) => fs.readFileSync(path.join(REPO_ROOT, ...parts), 'utf8').replace(/\r\n/g, '\n');
const workflowFiles = fs.readdirSync(WORKFLOW_DIR).filter((f) => /\.ya?ml$/.test(f)).sort();

/**
 * Split a workflow YAML file into `{ name, block }` entries for every job under `jobs:`.
 * @param {string} yml
 * @returns {Array<{ name: string, block: string }>}
 */
function parseJobs(yml) {
  const idx = yml.indexOf('\njobs:\n');
  if (idx === -1) return [];
  const section = yml.slice(idx + '\njobs:\n'.length);
  const end = section.search(/^\S/m);
  const jobsBody = end === -1 ? section : section.slice(0, end);
  return jobsBody
    .split(/\n(?= {2}[a-zA-Z0-9_-]+:)/)
    .map((chunk) => {
      const match = chunk.match(/^ {2}([a-zA-Z0-9_-]+):/);
      return match ? { name: match[1], block: chunk } : null;
    })
    .filter(Boolean);
}

/**
 * Extract the top-level `on:` section of a workflow YAML file.
 * @param {string} yml
 */
function parseOnSection(yml) {
  const idx = yml.search(/^on:/m);
  if (idx === -1) return '';
  const rest = yml.slice(idx);
  const nextTop = rest.slice(3).search(/^\S/m);
  return nextTop === -1 ? rest : rest.slice(0, nextTop + 3);
}

/**
 * Return all transitive local relative imports starting from `entryRel`.
 * @param {string} entryRel
 */
function collectLocalImports(entryRel) {
  const visited = new Set();
  function visit(rel) {
    const norm = rel.replace(/\\/g, '/');
    if (visited.has(norm)) return;
    visited.add(norm);
    const src = read(...norm.split('/'));
    for (const match of src.matchAll(/(?:import|export)\s+(?:[\s\S]*?\s+from\s+)?['"](\.[^'"]+)['"]/g)) {
      const target = path.posix.normalize(path.posix.join(path.posix.dirname(norm), match[1]));
      visit(target);
    }
  }
  visit(entryRel);
  return [...visited].sort();
}

test('#1004: failure-triage checks out scripts strictly from refs/heads/main with contents: read and covers all transitive imports', () => {
  const ci = read('.github', 'workflows', 'ci.yml');
  const job = parseJobs(ci).find((j) => j.name === 'failure-triage');
  assert.ok(job, 'failure-triage job must exist in ci.yml');
  assert.match(job.block, /^ {4}permissions:\n {6}actions: read\n {6}contents: read\n/m);
  assert.doesNotMatch(job.block, /: write\b/);
  assert.match(job.block, /^ {10}ref: refs\/heads\/main$/m);
  assert.match(job.block, /^ {10}persist-credentials: false$/m);
  assert.match(job.block, /^ {10}sparse-checkout-cone-mode: false$/m);

  const sparseMatch = job.block.match(/^ {10}sparse-checkout: \|\n((?: {12}\S+\n)+)/m);
  assert.ok(sparseMatch, 'failure-triage must declare sparse-checkout patterns');
  const patterns = sparseMatch[1].trim().split('\n').map((l) => l.trim());
  assert.ok(patterns.includes('/package.json'), 'package.json is required for ESM "type": "module"');
  assert.ok(patterns.includes('scripts/ci-failure-triage.mjs'));

  const covered = (file) =>
    patterns.some((pat) => {
      const clean = pat.replace(/^\//, '');
      return clean.endsWith('/') ? file.startsWith(clean) : file === clean;
    });
  for (const dep of collectLocalImports('scripts/ci-failure-triage.mjs')) {
    assert.ok(covered(dep), `failure-triage sparse-checkout must include transitive import ${dep}`);
  }
});

test('#1004: refresh-registry.yml gates on refs/heads/main and binds a main-only Environment', () => {
  const yml = read('.github', 'workflows', 'refresh-registry.yml');
  const job = parseJobs(yml).find((j) => j.name === 'refresh-registry');
  assert.ok(job, 'refresh-registry job must exist');
  assert.match(job.block, /^ {4}if: github\.ref == 'refs\/heads\/main'$/m);
  assert.match(job.block, /^ {4}environment: refresh-registry$/m);

  const docs = read('docs', 'ci.md');
  assert.ok(docs.includes('| `refresh-registry` | Selected branches: `main` | `OPENAI_API_KEY`, `REFRESH_PR_TOKEN` |'));
});

test('#1004: every non-reusable job in .github/workflows/*.yml declares an explicit timeout-minutes', () => {
  const missing = [];
  const invalid = [];
  let checked = 0;

  for (const file of workflowFiles) {
    const yml = read('.github', 'workflows', file);
    for (const { name, block } of parseJobs(yml)) {
      // Reusable workflow caller jobs (`uses:`) cannot declare `timeout-minutes` in GitHub Actions.
      if (/^ {4}uses:\s*\S+/m.test(block)) continue;
      checked += 1;
      const m = block.match(/^ {4}timeout-minutes:\s*(\S+)/m);
      if (!m) {
        missing.push(`${file}::${name}`);
      } else {
        const val = Number(m[1]);
        if (!Number.isInteger(val) || val < 1 || val > 360) {
          invalid.push(`${file}::${name}=${m[1]}`);
        }
      }
    }
  }

  assert.ok(checked >= 35, `expected to inspect >=35 jobs, got ${checked}`);
  assert.deepEqual(missing, [], `jobs missing timeout-minutes: ${missing.join(', ')}`);
  assert.deepEqual(invalid, [], `jobs with invalid timeout-minutes: ${invalid.join(', ')}`);
});

test('#1004, #1087: no workflow cancels merge_group or schedule runs, only ci.yml coalesces push: main via ci-main, and docs/ci.md matches', () => {
  const CI_MAIN_CANCEL_EXPR = "${{ github.event_name == 'pull_request' || (github.event_name == 'push' && github.ref == 'refs/heads/main') }}";
  for (const file of workflowFiles) {
    const yml = read('.github', 'workflows', file);
    const onSection = parseOnSection(yml);
    const hasProtectedTrigger =
      /^ {2}(?:push|merge_group|schedule):/m.test(onSection);
    if (!hasProtectedTrigger) continue;

    for (const match of yml.matchAll(/^\s*cancel-in-progress:\s*(.+)$/gm)) {
      const expr = match[1].trim();
      assert.notEqual(expr, 'true', `${file} must not unconditionally cancel push/merge_group/schedule runs`);
      assert.doesNotMatch(
        expr,
        /\b(?:merge_group|schedule)\b/,
        `${file} cancel-in-progress must not include merge_group or schedule: ${expr}`,
      );
      if (file === 'ci.yml') {
        assert.equal(expr, CI_MAIN_CANCEL_EXPR, `ci.yml must coalesce only pull_request and push: main: ${expr}`);
        continue;
      }
      assert.doesNotMatch(
        expr,
        /\bpush\b/,
        `${file} cancel-in-progress must not include push: ${expr}`,
      );
      const allowed =
        expr === 'false' ||
        expr === "${{ github.event_name == 'pull_request' }}" ||
        expr === "${{ github.event_name == 'pull_request_target' }}";
      assert.ok(allowed, `${file} has unexpected cancel-in-progress expression: ${expr}`);
    }
  }

  assert.match(
    read('.github', 'workflows', 'ci.yml'),
    /^concurrency:\n {2}group: \$\{\{ github\.event_name == 'push' && github\.ref == 'refs\/heads\/main' && 'ci-main' \|\| format\('\{0\}-\{1\}', github\.workflow, github\.ref\) \}\}\n {2}cancel-in-progress: \$\{\{ github\.event_name == 'pull_request' \|\| \(github\.event_name == 'push' && github\.ref == 'refs\/heads\/main'\) \}\}$/m,
    'ci.yml',
  );
  for (const file of ['dependency-review.yml', 'actionlint.yml', 'zizmor.yml', 'distro-pkg-matrix.yml']) {
    const yml = read('.github', 'workflows', file);
    assert.match(yml, /^ {2}cancel-in-progress: \$\{\{ github\.event_name == 'pull_request' \}\}$/m, file);
  }
  assert.match(
    read('.github', 'workflows', 'verify-distribution.yml'),
    /^ {2}cancel-in-progress: false$/m,
    'verify-distribution.yml',
  );

  const docs = read('docs', 'ci.md');
  assert.match(docs, /Pushes to `main` coalesce bursts under concurrency group `ci-main` \(`cancel-in-progress: true`\)/);
  assert.match(docs, /Merge groups and manual runs never cancel in-progress runs\./);
});

test('#1004: winget-publish downloads a version-pinned WingetCreate binary and verifies SHA-256 before submit', () => {
  const release = read('.github', 'workflows', 'release.yml');
  const job = parseJobs(release).find((j) => j.name === 'winget-publish');
  assert.ok(job, 'winget-publish job must exist in release.yml');
  assert.match(job.block, /^ {4}environment: release$/m);
  assert.match(job.block, /^ {10}WINGETCREATE_VERSION: '\d+\.\d+\.\d+\.\d+'$/m);
  assert.match(job.block, /^ {10}WINGETCREATE_SHA256: '[0-9a-f]{64}'$/m);
  assert.match(
    job.block,
    /https:\/\/github\.com\/microsoft\/winget-create\/releases\/download\/v\$\(\$env:WINGETCREATE_VERSION\)\/wingetcreate\.exe/,
  );
  assert.doesNotMatch(job.block, /install --id Microsoft\.WingetCreate/);

  const downloadIdx = job.block.indexOf('Invoke-WebRequest -Uri $wingetCreateUrl');
  const hashIdx = job.block.indexOf('Get-FileHash -Algorithm SHA256 -LiteralPath $wingetCreatePath');
  const submitIdx = job.block.indexOf('& $wingetCreatePath submit');
  assert.ok(downloadIdx > 0, 'must download wingetcreate.exe');
  assert.ok(hashIdx > downloadIdx, 'SHA-256 verification must follow download');
  assert.ok(submitIdx > hashIdx, 'SHA-256 verification must precede wingetcreate submit');
});
