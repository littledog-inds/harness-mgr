import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const BUDGET_PATH = path.join(REPO_ROOT, '.github', 'milestone-budget.json');

describe('milestone-budget.json config invariants', () => {
  it('declares valid harness-mgr budget caps, frozen milestones, and model IDs', () => {
    const cfg = JSON.parse(fs.readFileSync(BUDGET_PATH, 'utf8'));
    assert.equal(cfg.defaultMaxPoints, 28);
    assert.equal(cfg.defaultMaxIssues, 12);
    assert.equal(cfg.activeReleaseMaxPoints, 32);
    assert.deepEqual(cfg.frozenMilestones, ['v3.0.0', 'v4.0.0', 'Dev Tooling & CI']);
    assert.equal(cfg.backlogMilestone, 'Backlog');
    assert.equal(cfg.pinLabel, 'milestone: pinned');
    assert.equal(cfg.inProgressLabel, 'status: in progress');
    assert.equal(cfg.maxNewMilestonesPerRun, 2);
    assert.equal(cfg.maxMovesPerRun, 20);
    assert.equal(cfg.model.anthropic, 'claude-haiku-5-5');
    assert.equal(cfg.model.githubModels, 'openai/gpt-4.1-mini');
    assert.equal(cfg.effortPoints.unknown, 3);
  });
});

describe('milestone-rebalance workflow security & trigger invariants (#983)', () => {
  it('calls SHA-pinned milestone-rebalance-reusable.yml with least-privilege permissions, maintainer guard, and explicit secret passing', () => {
    const workflowPath = path.join(REPO_ROOT, '.github', 'workflows', 'milestone-rebalance.yml');
    const yml = fs.readFileSync(workflowPath, 'utf8').replace(/\r\n/g, '\n');

    // Triggers
    assert.match(yml, /cron:\s*['"]17 9 \* \* \*['"]/);
    assert.match(yml, /workflow_dispatch:/);
    assert.match(yml, /issue_comment:/);

    // Least-privilege permissions (top-level empty, job-level explicit)
    assert.match(yml, /^permissions: \{\}$/m);
    assert.match(yml, /^ {6}contents:\s*read$/m);
    assert.match(yml, /^ {6}issues:\s*write$/m);
    assert.match(yml, /^ {6}pull-requests:\s*read$/m);
    assert.match(yml, /^ {6}models:\s*read$/m);
    assert.equal(/write-all/.test(yml), false);

    // SHA-pinned reusable caller with lockstep helper_ref and no local checkout or secrets: inherit
    const pinMatch = yml.match(
      /uses: littledog-inds\/\.github\/\.github\/workflows\/milestone-rebalance-reusable\.yml@([0-9a-f]{40}) # v\d+\.\d+\.\d+$/m,
    );
    assert.ok(pinMatch, 'must pin milestone-rebalance-reusable.yml to a 40-char commit SHA');
    assert.ok(yml.includes(`helper_ref: '${pinMatch[1]}'`), 'helper_ref must match uses SHA');
    assert.doesNotMatch(yml, /actions\/checkout|secrets:\s*inherit/);

    // Trusted maintainer guard (login + account ID 42082417) + /apply-milestones + non-PR check
    assert.match(yml, /ariel-ookla-ride/);
    assert.match(yml, /42082417/);
    assert.match(yml, /\/apply-milestones/);
    assert.match(yml, /github\.event\.issue\.pull_request\s*==\s*null/);

    // Concurrency, apply_enabled var, comment_id defense-in-depth, and explicit secret
    assert.match(yml, /^concurrency:/m);
    assert.match(yml, /vars\.MILESTONE_REBALANCE_APPLY/);
    assert.match(yml, /comment_id:.*github\.event\.comment\.id/);
    assert.match(yml, /issue_number:.*github\.event\.issue\.number/);
    assert.match(yml, /anthropic_api_key: \$\{\{ secrets\.ANTHROPIC_API_KEY \}\}/);
  });
});
