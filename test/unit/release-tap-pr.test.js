import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const read = (...parts) => fs.readFileSync(path.join(REPO_ROOT, ...parts), 'utf8').replace(/\r\n/g, '\n');

function extractJobBlock(yml, jobName) {
  const marker = `\n  ${jobName}:\n`;
  const start = yml.indexOf(marker);
  assert.notEqual(start, -1, `release.yml must define ${jobName} job`);
  const rest = yml.slice(start + 1);
  const nextJob = rest.search(/\n  [a-z][a-z0-9-]*:\n/);
  return nextJob === -1 ? yml.slice(start) : yml.slice(start, start + 1 + nextJob);
}

test('#778: release.yml homebrew-bump uses bump/harness-mgr-v* PR flow with auto-merge and safe fallback', () => {
  const releaseYml = read('.github', 'workflows', 'release.yml');
  const jobBlock = extractJobBlock(releaseYml, 'homebrew-bump');

  // Strict workflow permissions and checkout hygiene
  assert.match(jobBlock, /permissions:\n {6}contents: read\n/);
  assert.ok(jobBlock.includes('persist-credentials: false'));
  assert.ok(jobBlock.includes('package-manager-cache: false'));

  // Preserves token guard, generator, syntax check, and evaluateFormulaUpdate safety
  assert.ok(jobBlock.includes("HAS_TAP_TOKEN: ${{ secrets.HOMEBREW_TAP_TOKEN != '' }}"));
  assert.ok(jobBlock.includes('node scripts/generate-homebrew-formula.mjs'));
  assert.ok(jobBlock.includes('ruby -c "$NEW_FORMULA"'));
  assert.ok(jobBlock.includes('evaluateFormulaUpdate'));
  assert.ok(jobBlock.includes('fetch --depth 1 origin "$default_branch"'));
  assert.ok(jobBlock.includes('reset --hard "origin/${default_branch}"'));

  // PR-based bump branch flow
  assert.ok(jobBlock.includes('bump_branch="bump/harness-mgr-v${PKG_VERSION}"'));
  assert.ok(jobBlock.includes('git -C "$TAP_DIR" checkout -B "$bump_branch"'));
  assert.ok(jobBlock.includes('git -C "$TAP_DIR" push origin "+HEAD:refs/heads/${bump_branch}"'));
  assert.ok(
    jobBlock.includes(
      'gh pr list --repo "$TAP_REPO" --base "$default_branch" --head "$bump_branch" --state open'
    )
  );
  assert.ok(
    jobBlock.includes(
      'gh pr create --repo "$TAP_REPO" --base "$default_branch" --head "$bump_branch" --title "harness-mgr ${PKG_VERSION}"'
    )
  );
  assert.ok(
    jobBlock.includes(
      'gh pr merge --repo "$TAP_REPO" --auto --squash --delete-branch "$bump_branch" || true'
    )
  );

  // Safe transition fallback on PAT permission error (without force-pushing default_branch)
  assert.match(
    jobBlock,
    /echo "::warning::[^"]*Pull requests: Read and write[^"]*HOMEBREW_TAP_TOKEN[^"]*GitHub App token/
  );
  assert.ok(jobBlock.includes('git -C "$TAP_DIR" push origin "HEAD:refs/heads/${default_branch}"'));
  assert.ok(jobBlock.includes('git -C "$TAP_DIR" push origin --delete "$bump_branch"'));
  assert.doesNotMatch(jobBlock, /push[^\n]*\+HEAD:refs\/heads\/\$\{default_branch\}/);
  assert.doesNotMatch(jobBlock, /git\s+.*\bpush\b[^\n]*(?:--force|-f\b)/);

  // Order invariant: PR flow precedes direct-push fallback
  const prCreateIdx = jobBlock.indexOf('gh pr create --repo "$TAP_REPO"');
  const fallbackPushIdx = jobBlock.indexOf('git -C "$TAP_DIR" push origin "HEAD:refs/heads/${default_branch}"');
  assert.ok(prCreateIdx > 0 && fallbackPushIdx > prCreateIdx, 'direct push must only occur as fallback after gh pr create');
});

test('#778 & #779: docs/ci.md and SECURITY.md document tag creation restriction and companion-repo rulesets', () => {
  const ciDoc = read('docs', 'ci.md');
  const securityDoc = read('SECURITY.md');

  for (const [name, text] of [
    ['docs/ci.md', ciDoc],
    ['SECURITY.md', securityDoc],
  ]) {
    // #779 tag creation restriction
    assert.ok(text.includes('Org: Restrict release tag creation'), `${name} must document Org: Restrict release tag creation`);
    assert.ok(text.includes('refs/tags/v*'), `${name} must document refs/tags/v* tag pattern`);
    assert.ok(text.includes('Organization Admin'), `${name} must document Organization Admin bypass`);
    assert.match(text, /immutable/i, `${name} must mention immutable releases`);
    assert.match(text, /zero-bypass/i, `${name} must mention zero-bypass tag rulesets`);

    // #778 companion-repo rulesets, PR-based tap bump, and GitHub App token evaluation
    assert.ok(text.includes('littledog-inds/.github'), `${name} must document littledog-inds/.github ruleset`);
    assert.ok(text.includes('littledog-inds/homebrew-tap'), `${name} must document littledog-inds/homebrew-tap ruleset`);
    assert.ok(text.includes('Formula validation'), `${name} must document Formula validation check`);
    assert.ok(text.includes('ruby -c'), `${name} must document ruby -c`);
    assert.ok(text.includes('brew audit --strict'), `${name} must document brew audit --strict`);
    assert.ok(text.includes('brew install'), `${name} must document brew install`);
    assert.ok(text.includes('brew test'), `${name} must document brew test`);
    assert.ok(text.includes('actionlint'), `${name} must document actionlint`);
    assert.ok(text.includes('zizmor'), `${name} must document zizmor`);
    assert.ok(text.includes('bump/harness-mgr-v<version>'), `${name} must document bump/harness-mgr-v<version> PR branch`);
    assert.ok(text.includes('actions/create-github-app-token'), `${name} must include actions/create-github-app-token evaluation note`);
  }
});
