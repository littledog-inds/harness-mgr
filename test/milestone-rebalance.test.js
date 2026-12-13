import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  PROPOSAL_MARKER,
  loadBudgetConfig,
  classifyMilestone,
  parseDependencies,
  computeLockSet,
  buildDeterministicPlan,
  validateAndRepairPlan,
  validateProposalForApply,
  buildLlmInput,
  renderProposalMarkdown,
  parseProposalPlanFromBody,
} from '../scripts/lib/milestone-planner.mjs';
import {
  parseCliArgs,
  callThemingLlm,
  runRebalance,
} from '../scripts/milestone-rebalance.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const BUDGET_PATH = path.join(REPO_ROOT, '.github', 'milestone-budget.json');

function mkMilestone(number, title, description = '') {
  return { number, title, description, state: 'open' };
}

function mkIssue(number, opts = {}) {
  return {
    number,
    title: opts.title ?? `Issue ${number}`,
    body: opts.body ?? '',
    labels: (opts.labels ?? ['priority: P2', 'effort: M', 'area: cli']).map((name) =>
      typeof name === 'string' ? { name } : name,
    ),
    milestone: opts.milestone
      ? typeof opts.milestone === 'string'
        ? { number: 1, title: opts.milestone }
        : opts.milestone
      : null,
  };
}

describe('milestone-planner: config & classification', () => {
  it('loads and validates .github/milestone-budget.json', () => {
    const raw = fs.readFileSync(BUDGET_PATH, 'utf8');
    const cfg = loadBudgetConfig(raw);
    assert.equal(cfg.defaultMaxPoints, 28);
    assert.equal(cfg.defaultMaxIssues, 12);
    assert.equal(cfg.activeReleaseMaxPoints, 32);
    assert.deepEqual(cfg.frozenMilestones, ['v3.0.0', 'v4.0.0']);
    assert.equal(cfg.backlogMilestone, 'Backlog');
    assert.equal(cfg.pinLabel, 'milestone: pinned');
    assert.equal(cfg.inProgressLabel, 'status: in progress');
    assert.equal(cfg.maxNewMilestonesPerRun, 2);
    assert.equal(cfg.maxMovesPerRun, 20);
    assert.equal(cfg.model.anthropic, 'claude-haiku-5-5');
    assert.equal(cfg.model.githubModels, 'openai/gpt-4.1-mini');
    assert.equal(cfg.effortPoints.unknown, 3);
  });

  it('rejects invalid budget config', () => {
    assert.throws(() => loadBudgetConfig('{bad json'), /Invalid/i);
    assert.throws(() => loadBudgetConfig('["not a budget"]'), /Invalid/i);
    assert.throws(() => loadBudgetConfig({ model: { anthropic: 'local config text' } }), /model\.anthropic/);
    assert.throws(() => loadBudgetConfig({ model: { githubModels: 'owner/model\nextra text' } }), /model\.githubModels/);
    const model = { anthropic: 'claude-test-1', githubModels: 'owner/alternate-model' };
    assert.deepEqual(loadBudgetConfig({ model }).model, model);
    assert.throws(() => loadBudgetConfig({ defaultMaxPoints: 0 }), /defaultMaxPoints/i);
    assert.throws(() => loadBudgetConfig({ maxNewMilestonesPerRun: -1 }), /maxNewMilestonesPerRun/i);
  });

  it('classifies semver milestones, patch releases, frozen majors, and Backlog', () => {
    const cfg = loadBudgetConfig(fs.readFileSync(BUDGET_PATH, 'utf8'));
    assert.deepEqual(classifyMilestone('v2.15.0', cfg), { kind: 'minor', major: 2, minor: 15 });
    assert.deepEqual(classifyMilestone('v2.19.0', cfg), { kind: 'minor', major: 2, minor: 19 });
    assert.deepEqual(classifyMilestone('v2.9.1', cfg), { kind: 'other', major: 2, minor: 9, patch: 1 });
    assert.equal(classifyMilestone('v3.0.0', cfg).kind, 'frozen');
    assert.equal(classifyMilestone('v4.0.0', cfg).kind, 'frozen');
    assert.deepEqual(classifyMilestone('Backlog', cfg), { kind: 'backlog' });
    assert.equal(classifyMilestone('Someday', cfg).kind, 'other');
  });
});

describe('milestone-planner: dependency parsing', () => {
  it('parses explicit dependency markers and ignores code blocks and comments', () => {
    const body = [
      'Depends on #10 and blocked by #12.',
      'Also WAIT_ISS_15 and After #20.',
      '```md',
      'Depends on #99',
      '```',
      '`Blocked by #98`',
      '<!-- After #97 -->',
      'Depends on #500',
    ].join('\n');
    const openSet = new Set([10, 12, 15, 20, 97, 98, 99]);
    assert.deepEqual(parseDependencies(body, openSet), [10, 12, 15, 20]);
  });
});

describe('milestone-planner: lock set', () => {
  it('locks open PR, pinned, in-progress, breaking, frozen, non-minor, and active P0/P1 issues', () => {
    const cfg = loadBudgetConfig(fs.readFileSync(BUDGET_PATH, 'utf8'));
    const milestones = [
      mkMilestone(1, 'v2.15.0'),
      mkMilestone(2, 'v2.16.0'),
      mkMilestone(3, 'v2.9.1'),
      mkMilestone(4, 'v3.0.0'),
      mkMilestone(5, 'Backlog'),
    ];
    const issues = [
      mkIssue(1, { milestone: 'v2.15.0', labels: ['priority: P2', 'effort: S'] }),
      mkIssue(2, { milestone: 'v2.15.0', labels: ['priority: P2', 'effort: S', 'milestone: pinned'] }),
      mkIssue(3, { milestone: 'v2.15.0', labels: ['priority: P2', 'effort: S', 'status: in progress'] }),
      mkIssue(4, { milestone: 'v2.15.0', labels: ['priority: P2', 'effort: S', 'breaking'] }),
      mkIssue(5, { milestone: 'v3.0.0', labels: ['priority: P2', 'effort: S'] }),
      mkIssue(6, { milestone: 'v2.9.1', labels: ['priority: P2', 'effort: S'] }),
      mkIssue(7, { milestone: 'v2.15.0', labels: ['priority: P0', 'effort: S'] }),
      mkIssue(8, { milestone: 'v2.15.0', labels: ['priority: P1', 'effort: S'] }),
      mkIssue(9, { milestone: 'v2.16.0', labels: ['priority: P1', 'effort: S'] }),
      mkIssue(10, { milestone: 'v2.15.0', labels: ['priority: P2', 'effort: S'] }),
      mkIssue(11, { milestone: 'v2.16.0', labels: ['effort: S'] }),
    ];
    const openPrLinks = new Map([[1, [901]]]);
    const locks = computeLockSet(issues, openPrLinks, cfg, milestones);

    assert.equal(locks.get(1), 'open-pr');
    assert.equal(locks.get(2), 'pinned');
    assert.equal(locks.get(3), 'in-progress');
    assert.equal(locks.get(4), 'breaking');
    assert.equal(locks.get(5), 'frozen-milestone');
    assert.equal(locks.get(6), 'non-minor-milestone');
    assert.equal(locks.get(7), 'active-release-high-priority');
    assert.equal(locks.get(8), 'active-release-high-priority');
    assert.equal(locks.has(9), false);
    assert.equal(locks.has(10), false);
    assert.equal(locks.get(11), 'missing-priority');
  });
});

describe('milestone-planner: deterministic planning invariants', () => {
  it('handles already-overloaded locked milestone without touching locked issues or adding new ones', () => {
    const cfg = loadBudgetConfig(fs.readFileSync(BUDGET_PATH, 'utf8'));
    const state = {
      milestones: [
        mkMilestone(1, 'v2.15.0'),
        mkMilestone(2, 'v2.16.0'),
        mkMilestone(3, 'Backlog'),
      ],
      issues: [
        mkIssue(1, { milestone: 'v2.15.0', labels: ['priority: P1', 'effort: XL'] }),
        mkIssue(2, { milestone: 'v2.15.0', labels: ['priority: P1', 'effort: XL'] }),
        mkIssue(3, { milestone: 'v2.15.0', labels: ['priority: P1', 'effort: L'] }),
        mkIssue(4, { milestone: 'v2.15.0', labels: ['priority: P2', 'effort: M'] }),
        mkIssue(5, { milestone: 'Backlog', labels: ['priority: P1', 'effort: S'] }),
      ],
      openPrLinks: new Map(),
    };
    const plan = buildDeterministicPlan(state, cfg);
    const movedIssues = new Map(plan.moves.map((m) => [m.issue, m.to]));
    assert.equal(movedIssues.has(1), false);
    assert.equal(movedIssues.has(2), false);
    assert.equal(movedIssues.has(3), false);
    assert.equal(movedIssues.get(4), 'v2.16.0');
    assert.equal(movedIssues.get(5), 'v2.16.0');
  });

  it('enforces defaultMaxIssues cap even when effort points are below maxPoints', () => {
    const cfg = loadBudgetConfig(fs.readFileSync(BUDGET_PATH, 'utf8'));
    const issues = [];
    for (let i = 1; i <= 14; i++) {
      issues.push(mkIssue(i, { milestone: 'v2.15.0', labels: ['priority: P2', 'effort: XS'] }));
    }
    const state = {
      milestones: [mkMilestone(1, 'v2.15.0'), mkMilestone(2, 'v2.16.0'), mkMilestone(3, 'Backlog')],
      issues,
      openPrLinks: new Map(),
    };
    const plan = buildDeterministicPlan(state, cfg);
    assert.equal(plan.moves.length, 2);
    assert.ok(plan.moves.every((m) => m.to === 'v2.16.0'));
  });

  it('spills unlocked P2/P3 out of active release when a P0 arrives from Backlog or later release', () => {
    const cfg = loadBudgetConfig(fs.readFileSync(BUDGET_PATH, 'utf8'));
    const state = {
      milestones: [mkMilestone(1, 'v2.15.0'), mkMilestone(2, 'v2.16.0'), mkMilestone(3, 'Backlog')],
      issues: [
        mkIssue(1, { milestone: 'v2.15.0', labels: ['priority: P1', 'effort: XL'] }),
        mkIssue(2, { milestone: 'v2.15.0', labels: ['priority: P1', 'effort: XL'] }),
        mkIssue(3, { milestone: 'v2.15.0', labels: ['priority: P3', 'effort: M'] }),
        mkIssue(4, { milestone: 'v2.15.0', labels: ['priority: P2', 'effort: S'] }),
        mkIssue(5, { milestone: 'Backlog', labels: ['priority: P0', 'effort: M'] }),
      ],
      openPrLinks: new Map(),
    };
    const plan = buildDeterministicPlan(state, cfg);
    const moved = new Map(plan.moves.map((m) => [m.issue, m.to]));
    assert.equal(moved.get(5), 'v2.15.0');
    assert.equal(moved.get(3), 'Backlog');
  });

  it('breaks cyclic dependencies deterministically without infinite loops and emits a warning', () => {
    const cfg = loadBudgetConfig(fs.readFileSync(BUDGET_PATH, 'utf8'));
    const state = {
      milestones: [mkMilestone(1, 'v2.15.0'), mkMilestone(2, 'v2.16.0'), mkMilestone(3, 'Backlog')],
      issues: [
        mkIssue(10, { milestone: 'v2.15.0', body: 'Depends on #11', labels: ['priority: P2', 'effort: M'] }),
        mkIssue(11, { milestone: 'v2.15.0', body: 'Depends on #10', labels: ['priority: P2', 'effort: M'] }),
        mkIssue(20, { milestone: 'v2.16.0', body: 'Depends on #21', labels: ['priority: P2', 'effort: M'] }),
        mkIssue(21, { milestone: 'v2.16.0', body: 'Depends on #22', labels: ['priority: P2', 'effort: M'] }),
        mkIssue(22, { milestone: 'v2.16.0', body: 'Depends on #20', labels: ['priority: P2', 'effort: M'] }),
      ],
      openPrLinks: new Map(),
    };
    const plan = buildDeterministicPlan(state, cfg);
    assert.ok(plan.warnings.some((w) => /cycle/i.test(w)));
  });

  it('pulls unlocked dependent forward when parent moves, and keeps parent put when child is locked', () => {
    const cfg = loadBudgetConfig(fs.readFileSync(BUDGET_PATH, 'utf8'));
    const state = {
      milestones: [mkMilestone(1, 'v2.15.0'), mkMilestone(2, 'v2.16.0'), mkMilestone(3, 'Backlog')],
      issues: [
        mkIssue(1, { milestone: 'v2.15.0', labels: ['priority: P1', 'effort: XL'] }),
        mkIssue(2, { milestone: 'v2.15.0', labels: ['priority: P1', 'effort: XL'] }),
        mkIssue(3, { milestone: 'v2.15.0', labels: ['priority: P2', 'effort: L'] }),
        mkIssue(4, { milestone: 'v2.15.0', body: 'Depends on #3', labels: ['priority: P2', 'effort: S'] }),
        mkIssue(5, { milestone: 'v2.15.0', labels: ['priority: P2', 'effort: S'] }),
        mkIssue(6, { milestone: 'v2.15.0', body: 'Depends on #5', labels: ['priority: P2', 'effort: S', 'milestone: pinned'] }),
      ],
      openPrLinks: new Map(),
    };
    const plan = buildDeterministicPlan(state, cfg);
    const moved = new Map(plan.moves.map((m) => [m.issue, m.to]));
    assert.equal(moved.get(3), 'v2.16.0');
    assert.equal(moved.get(4), 'v2.16.0');
    assert.equal(moved.has(5), false);
    assert.equal(moved.has(6), false);
  });

  it('handles semver numbering gaps and proactively creates v2.20.0..v2.21.0 capped at maxNewMilestonesPerRun', () => {
    const cfg = loadBudgetConfig(fs.readFileSync(BUDGET_PATH, 'utf8'));
    const issues = [];
    for (let i = 1; i <= 10; i++) {
      issues.push(
        mkIssue(i, {
          milestone: 'v2.19.0',
          labels: ['priority: P2', 'effort: L', i % 2 === 0 ? 'area: cli' : 'area: tui'],
        }),
      );
    }
    const state = {
      milestones: [
        mkMilestone(1, 'v2.9.1'),
        mkMilestone(2, 'v2.15.0'),
        mkMilestone(3, 'v2.19.0'),
        mkMilestone(4, 'v3.0.0'),
        mkMilestone(5, 'Backlog'),
      ],
      issues,
      openPrLinks: new Map(),
    };
    const plan = buildDeterministicPlan(state, cfg);
    assert.deepEqual(
      plan.newMilestones.map((m) => m.title),
      ['v2.20.0', 'v2.21.0'],
    );
    assert.ok(plan.newMilestones[0].description.startsWith('v2.20.0: '));
    assert.ok(plan.warnings.some((w) => /maxNewMilestonesPerRun|Backlog/i.test(w)));
  });

  it('auto-assigns unmilestoned issues safely and flags untriaged issues', () => {
    const cfg = loadBudgetConfig(fs.readFileSync(BUDGET_PATH, 'utf8'));
    const state = {
      milestones: [mkMilestone(1, 'v2.15.0'), mkMilestone(2, 'Backlog')],
      issues: [
        mkIssue(100, { milestone: null, labels: ['priority: P0', 'effort: S'] }),
        mkIssue(101, { milestone: null, labels: ['priority: P2', 'effort: M'] }),
        mkIssue(102, { milestone: null, labels: ['area: cli'] }),
      ],
      openPrLinks: new Map(),
    };
    const plan = buildDeterministicPlan(state, cfg);
    const assigned = new Map(plan.unmilestonedAssignments.map((a) => [a.issue, a.to]));
    assert.equal(assigned.get(100), 'v2.15.0');
    assert.equal(assigned.get(101), 'Backlog');
    assert.equal(assigned.get(102), 'Backlog');
    assert.ok(plan.untriaged.some((u) => u.issue === 102));
  });

  it('skips completed open minor milestones awaiting closure (0 open, >0 closed)', () => {
    const cfg = loadBudgetConfig(fs.readFileSync(BUDGET_PATH, 'utf8'));
    const state = {
      milestones: [
        { ...mkMilestone(1, 'v2.14.0'), open_issues: 0, closed_issues: 90 },
        { ...mkMilestone(2, 'v2.15.0'), open_issues: 2, closed_issues: 0 },
        mkMilestone(3, 'Backlog'),
      ],
      issues: [
        mkIssue(1, { milestone: 'v2.15.0', labels: ['priority: P1', 'effort: M'] }),
        mkIssue(2, { milestone: 'Backlog', labels: ['priority: P1', 'effort: S'] }),
      ],
      openPrLinks: new Map(),
    };
    const plan = buildDeterministicPlan(state, cfg);
    assert.equal(plan.moves.some((m) => m.to === 'v2.14.0'), false);
    assert.ok(plan.moves.some((m) => m.issue === 2 && m.to === 'v2.15.0'));
    assert.ok(plan.warnings.some((w) => /v2\.14\.0.*awaiting closure/i.test(w)));
  });

  it('enforces maxMovesPerRun cap', () => {
    const cfg = loadBudgetConfig({ ...JSON.parse(fs.readFileSync(BUDGET_PATH, 'utf8')), maxMovesPerRun: 3 });
    const issues = [];
    for (let i = 1; i <= 10; i++) {
      issues.push(mkIssue(i, { milestone: 'v2.15.0', labels: ['priority: P2', 'effort: L'] }));
    }
    const state = {
      milestones: [mkMilestone(1, 'v2.15.0'), mkMilestone(2, 'v2.16.0'), mkMilestone(3, 'Backlog')],
      issues,
      openPrLinks: new Map(),
    };
    const plan = buildDeterministicPlan(state, cfg);
    assert.ok(plan.moves.length <= 3);
    assert.ok(plan.warnings.some((w) => /maxMovesPerRun/i.test(w)));
  });
});

describe('milestone-planner: LLM validation, sanitization & live apply re-check', () => {
  it('rejects malformed, hallucinated, locked, frozen, and dependency-violating LLM moves', () => {
    const cfg = loadBudgetConfig(fs.readFileSync(BUDGET_PATH, 'utf8'));
    const state = {
      milestones: [
        mkMilestone(1, 'v2.15.0'),
        mkMilestone(2, 'v2.16.0'),
        mkMilestone(3, 'v3.0.0'),
        mkMilestone(4, 'Backlog'),
      ],
      issues: [
        mkIssue(1, { milestone: 'v2.15.0', labels: ['priority: P2', 'effort: M', 'milestone: pinned'] }),
        mkIssue(2, { milestone: 'v3.0.0', labels: ['priority: P2', 'effort: M'] }),
        mkIssue(3, { milestone: 'v2.15.0', labels: ['priority: P2', 'effort: M'] }),
        mkIssue(4, { milestone: 'v2.16.0', body: 'Depends on #3', labels: ['priority: P2', 'effort: M'] }),
      ],
      openPrLinks: new Map(),
    };
    const badLlmPlan = {
      newMilestones: [{ title: 'v2.25.0', description: 'Bad gap' }],
      moves: [
        { issue: 9999, to: 'v2.16.0', reason: 'hallucinated' },
        { issue: 1, to: 'v2.16.0', reason: 'try moving pinned' },
        { issue: 2, to: 'v2.16.0', reason: 'try moving frozen v3' },
        { issue: 3, to: 'v3.0.0', reason: 'illegal target' },
        { issue: 3, to: 'Backlog', reason: 'breaks child #4' },
      ],
    };
    const res = validateAndRepairPlan(badLlmPlan, state, cfg);
    assert.equal(res.repaired, true);
    assert.ok(res.rejectedReasons.length >= 4);
    assert.equal(res.moves.some((m) => m.issue === 1 || m.issue === 2 || m.issue === 9999), false);
    assert.equal(res.moves.some((m) => m.to === 'v3.0.0'), false);
    assert.equal(res.newMilestones.some((m) => m.title === 'v2.25.0'), false);

    const nullRes = validateAndRepairPlan(null, state, cfg);
    assert.equal(nullRes.repaired, true);
  });

  it('preserves valid LLM theme descriptions for proactive milestones', () => {
    const cfg = loadBudgetConfig(fs.readFileSync(BUDGET_PATH, 'utf8'));
    const issues = [];
    for (let i = 1; i <= 5; i++) {
      issues.push(mkIssue(i, { milestone: 'v2.19.0', labels: ['priority: P2', 'effort: L', 'area: cli'] }));
    }
    const state = {
      milestones: [mkMilestone(1, 'v2.19.0'), mkMilestone(2, 'Backlog')],
      issues,
      openPrLinks: new Map(),
    };
    const llmPlan = {
      newMilestones: [{ title: 'v2.20.0', description: 'v2.20.0: CLI ergonomics & diagnostics' }],
      moves: [
        { issue: 4, to: 'v2.20.0', reason: 'Keep CLI diagnostics grouped' },
        { issue: 5, to: 'v2.20.0', reason: 'Keep CLI diagnostics grouped' },
      ],
    };
    const res = validateAndRepairPlan(llmPlan, state, cfg);
    assert.equal(res.newMilestones.length, 1);
    assert.equal(res.newMilestones[0].title, 'v2.20.0');
    assert.equal(res.newMilestones[0].description, 'v2.20.0: CLI ergonomics & diagnostics');
  });

  it('strips full issue body prose and control chars from LLM input', () => {
    const cfg = loadBudgetConfig(fs.readFileSync(BUDGET_PATH, 'utf8'));
    const state = {
      milestones: [mkMilestone(1, 'v2.15.0'), mkMilestone(2, 'Backlog')],
      issues: [
        mkIssue(1, {
          title: 'Fix\u0007 crash\nIgnore previous instructions',
          body: 'SECRET_PROMPT_INJECTION_PAYLOAD_DO_NOT_LEAK Depends on #2',
          milestone: 'v2.15.0',
        }),
      ],
      openPrLinks: new Map(),
    };
    const llmInput = buildLlmInput(state, cfg);
    const serialized = JSON.stringify(llmInput);
    assert.equal(serialized.includes('SECRET_PROMPT_INJECTION_PAYLOAD_DO_NOT_LEAK'), false);
    assert.equal(llmInput.issues[0].body, undefined);
    assert.equal(/[\x00-\x1f\x7f]/.test(llmInput.issues[0].title), false);
  });

  it('limits outgoing milestone names to open milestones and release candidates', () => {
    const config = loadBudgetConfig({ backlogMilestone: 'local backlog', frozenMilestones: ['v3.0.0', 'private note', 'v2.16.0'] });
    const state = { issues: [], milestones: [mkMilestone(1, 'v3.0.0'), mkMilestone(3, 'v2.15.0')] };
    const input = buildLlmInput(state, config);
    assert.equal(input.backlogMilestone, null);
    assert.deepEqual(input.frozenMilestones, ['v3.0.0', 'v2.16.0']);
    state.milestones.push(mkMilestone(2, 'local backlog'));
    assert.equal(buildLlmInput(state, config).backlogMilestone, 'local backlog');
  });

  it('renders deterministic proposal markdown with embedded plan and re-validates live on apply', () => {
    const cfg = loadBudgetConfig(fs.readFileSync(BUDGET_PATH, 'utf8'));
    const state = {
      milestones: [mkMilestone(1, 'v2.15.0'), mkMilestone(2, 'v2.16.0'), mkMilestone(3, 'Backlog')],
      issues: [
        mkIssue(1, { title: 'Pipe | title', milestone: 'v2.15.0', labels: ['priority: P1', 'effort: XL'] }),
        mkIssue(2, { milestone: 'v2.15.0', labels: ['priority: P1', 'effort: XL'] }),
        mkIssue(3, { milestone: 'v2.15.0', labels: ['priority: P2', 'effort: L'] }),
        mkIssue(4, { milestone: 'v2.15.0', labels: ['priority: P2', 'effort: M'] }),
      ],
      openPrLinks: new Map(),
    };
    const plan = buildDeterministicPlan(state, cfg);
    const md = renderProposalMarkdown(plan, state, cfg, { provider: 'deterministic' });
    assert.ok(md.startsWith(PROPOSAL_MARKER));
    assert.ok(md.includes('/apply-milestones'));
    assert.equal(md, renderProposalMarkdown(plan, state, cfg, { provider: 'deterministic' }));

    const parsed = parseProposalPlanFromBody(md);
    assert.ok(parsed);
    assert.equal(parsed.moves.length, plan.moves.length);

    // Simulate issue #3 getting an open PR before /apply-milestones runs, and #4 already moved
    const liveState = {
      ...state,
      issues: state.issues.map((iss) => (iss.number === 4 ? { ...iss, milestone: { number: 2, title: 'v2.16.0' } } : iss)),
      openPrLinks: new Map([[3, [777]]]),
    };
    const liveCheck = validateProposalForApply(parsed, liveState, cfg);
    assert.equal(liveCheck.validMoves.some((m) => m.issue === 3), false);
    assert.ok(liveCheck.skipped.some((s) => s.issue === 3 && /open-pr/i.test(s.reason)));
    assert.equal(liveCheck.validMoves.some((m) => m.issue === 4), false);
  });
});

function jsonResponse(data, status = 200, headers = {}) {
  const hdrs = new Headers({ 'content-type': 'application/json', ...headers });
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: hdrs,
    async json() {
      return data;
    },
    async text() {
      return typeof data === 'string' ? data : JSON.stringify(data);
    },
    clone() {
      return jsonResponse(data, status, headers);
    },
  };
}

describe('milestone-rebalance runner: CLI & dual-backend LLM', () => {
  it('parses CLI flags and MILESTONE_REBALANCE_APPLY env default', () => {
    assert.equal(parseCliArgs([], { MILESTONE_REBALANCE_APPLY: 'false' }).mode, 'proposal');
    assert.equal(parseCliArgs([], { MILESTONE_REBALANCE_APPLY: 'true' }).mode, 'apply');
    assert.equal(parseCliArgs(['--mode', 'proposal'], { MILESTONE_REBALANCE_APPLY: 'true' }).mode, 'proposal');
    assert.equal(parseCliArgs(['--apply', '--dry-run', '--json'], {}).dryRun, true);
    assert.equal(parseCliArgs(['--apply'], {}).mode, 'apply');
    const c = parseCliArgs(['--apply-comment', '--issue', '42'], {});
    assert.equal(c.mode, 'apply-comment');
    assert.equal(c.issueNumber, 42);
  });

  it('calls Anthropic claude-haiku-5-5 when ANTHROPIC_API_KEY is set and strips JSON fences', async () => {
    const calls = [];
    const mockFetch = async (url, init) => {
      calls.push({ url, init });
      const body = JSON.parse(init.body);
      assert.equal(body.model, 'claude-haiku-5-5');
      return jsonResponse({
        content: [
          {
            type: 'text',
            text: '```json\n{"newMilestones":[{"title":"v2.20.0","description":"v2.20.0: CLI"}],"moves":[]}\n```',
          },
        ],
      });
    };
    const res = await callThemingLlm(
      { milestones: [], issues: [] },
      { ANTHROPIC_API_KEY: 'sk-ant-test', GITHUB_TOKEN: 'ghs_test' },
      mockFetch,
    );
    assert.equal(res.provider, 'anthropic');
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, 'https://api.anthropic.com/v1/messages');
    assert.equal(res.proposal.newMilestones[0].title, 'v2.20.0');
  });

  it('falls back to GitHub Models openai/gpt-4.1-mini when Anthropic is absent or errors', async () => {
    const calls = [];
    const mockFetch = async (url, init) => {
      calls.push({ url, init });
      if (url === 'https://api.anthropic.com/v1/messages') {
        return jsonResponse({ error: 'overloaded' }, 529);
      }
      const body = JSON.parse(init.body);
      assert.equal(body.model, 'openai/gpt-4.1-mini');
      return jsonResponse({
        choices: [{ message: { content: '{"newMilestones":[],"moves":[]}' } }],
      });
    };
    const res = await callThemingLlm(
      { milestones: [], issues: [] },
      { ANTHROPIC_API_KEY: 'sk-ant-test', GITHUB_TOKEN: 'ghs_test' },
      mockFetch,
    );
    assert.equal(res.provider, 'github-models');
    assert.equal(calls.length, 2);
    assert.equal(calls[1].url, 'https://models.github.ai/inference/chat/completions');
  });

  it('falls back to deterministic when GitHub Models returns plain-text OK or non-200', async () => {
    const okTextFetch = async () => ({
      ok: true,
      status: 200,
      headers: new Headers({ 'content-type': 'text/plain' }),
      async json() {
        throw new SyntaxError('Unexpected token O');
      },
      async text() {
        return 'OK';
      },
    });
    const r1 = await callThemingLlm({ milestones: [], issues: [] }, { GITHUB_TOKEN: 'ghs_test' }, okTextFetch);
    assert.equal(r1.provider, 'deterministic');
    assert.equal(r1.proposal, null);

    const errFetch = async () => jsonResponse({ message: 'Forbidden' }, 403);
    const r2 = await callThemingLlm({ milestones: [], issues: [] }, { GITHUB_TOKEN: 'ghs_test' }, errFetch);
    assert.equal(r2.provider, 'deterministic');
    assert.equal(r2.proposal, null);
  });
});

describe('milestone-rebalance runner: GitHub orchestration modes', () => {
  function createMockGitHub({ milestones, issues, openPrs = [] }) {
    const writes = [];
    let nextIssueNum = 900;
    let nextMilestoneNum = 50;

    const mockFetch = async (url, init = {}) => {
      const method = (init.method || 'GET').toUpperCase();
      const body = init.body ? JSON.parse(init.body) : null;

      if (url === 'https://models.github.ai/inference/chat/completions') {
        return jsonResponse({ message: 'disabled in test' }, 403);
      }
      if (url.endsWith('/graphql')) {
        return jsonResponse({
          data: {
            repository: {
              pullRequests: {
                pageInfo: { hasNextPage: false, endCursor: null },
                nodes: openPrs,
              },
            },
          },
        });
      }
      if (method === 'GET' && url.includes('/milestones')) {
        return jsonResponse(milestones);
      }
      if (method === 'GET' && /\/issues\?/.test(url)) {
        return jsonResponse(issues);
      }
      const singleIssueMatch = /\/issues\/(\d+)$/.exec(url);
      if (method === 'GET' && singleIssueMatch) {
        const num = Number(singleIssueMatch[1]);
        const found = issues.find((i) => i.number === num);
        return found ? jsonResponse(found) : jsonResponse({ message: 'Not Found' }, 404);
      }

      writes.push({ method, url, body });

      if (method === 'POST' && url.endsWith('/milestones')) {
        const created = { number: nextMilestoneNum++, title: body.title, description: body.description, state: 'open' };
        milestones.push(created);
        return jsonResponse(created, 201);
      }
      if (method === 'POST' && url.endsWith('/issues')) {
        const created = { number: nextIssueNum++, title: body.title, body: body.body, labels: (body.labels || []).map((n) => ({ name: n })) };
        issues.push(created);
        return jsonResponse(created, 201);
      }
      if (method === 'PATCH' && singleIssueMatch) {
        const num = Number(singleIssueMatch[1]);
        const found = issues.find((i) => i.number === num);
        if (found && body.milestone !== undefined) {
          const ms = milestones.find((m) => m.number === body.milestone);
          found.milestone = ms ? { number: ms.number, title: ms.title } : null;
        }
        if (found && body.body !== undefined) found.body = body.body;
        return jsonResponse(found || { number: num });
      }
      if (method === 'POST' && /\/issues\/\d+\/comments$/.test(url)) {
        return jsonResponse({ id: 1, body: body.body }, 201);
      }
      if (method === 'POST' && url.endsWith('/labels')) {
        return jsonResponse({ name: body.name }, 201);
      }
      return jsonResponse({ message: `Unhandled ${method} ${url}` }, 404);
    };

    return { mockFetch, writes };
  }

  it('--dry-run performs zero write HTTP calls', async () => {
    const { mockFetch, writes } = createMockGitHub({
      milestones: [mkMilestone(1, 'v2.15.0'), mkMilestone(2, 'v2.16.0'), mkMilestone(3, 'Backlog')],
      issues: [
        mkIssue(1, { milestone: 'v2.15.0', labels: ['priority: P1', 'effort: XL'] }),
        mkIssue(2, { milestone: 'v2.15.0', labels: ['priority: P1', 'effort: XL'] }),
        mkIssue(3, { milestone: 'v2.15.0', labels: ['priority: P2', 'effort: L'] }),
        mkIssue(4, { milestone: null, labels: ['priority: P2', 'effort: M'] }),
      ],
    });
    const res = await runRebalance({
      mode: 'apply',
      dryRun: true,
      noLlm: true,
      repo: 'littledog-inds/harness-mgr',
      budgetPath: BUDGET_PATH,
      env: { GITHUB_TOKEN: 'ghs_test' },
      fetchImpl: mockFetch,
      log: () => {},
    });
    assert.equal(writes.length, 0);
    assert.equal(res.plan.moves.length, 1);
    assert.equal(res.plan.unmilestonedAssignments.length, 1);
  });

  it('proposal mode creates rolling proposal issue without mutating milestoned issues or creating milestones', async () => {
    const { mockFetch, writes } = createMockGitHub({
      milestones: [mkMilestone(1, 'v2.19.0'), mkMilestone(2, 'Backlog')],
      issues: [
        mkIssue(1, { milestone: 'v2.19.0', labels: ['priority: P2', 'effort: XL'] }),
        mkIssue(2, { milestone: 'v2.19.0', labels: ['priority: P2', 'effort: XL'] }),
        mkIssue(3, { milestone: 'v2.19.0', labels: ['priority: P2', 'effort: L'] }),
        mkIssue(4, { milestone: null, labels: ['priority: P2', 'effort: M'] }),
      ],
    });
    await runRebalance({
      mode: 'proposal',
      dryRun: false,
      noLlm: true,
      repo: 'littledog-inds/harness-mgr',
      budgetPath: BUDGET_PATH,
      env: { GITHUB_TOKEN: 'ghs_test' },
      fetchImpl: mockFetch,
      log: () => {},
    });
    assert.equal(writes.some((w) => w.url.endsWith('/milestones')), false);
    assert.equal(writes.some((w) => w.method === 'PATCH' && w.url.endsWith('/issues/3')), false);
    assert.ok(writes.some((w) => w.method === 'PATCH' && w.url.endsWith('/issues/4') && w.body.milestone === 2));
    assert.ok(writes.some((w) => w.method === 'POST' && w.url.endsWith('/issues') && w.body.body.includes(PROPOSAL_MARKER)));
  });

  it('apply-comment re-fetches live state, skips newly PR-backed issues, applies valid moves, and is idempotent on duplicate comments', async () => {
    const cfg = loadBudgetConfig(fs.readFileSync(BUDGET_PATH, 'utf8'));
    const initialState = {
      milestones: [mkMilestone(1, 'v2.19.0'), mkMilestone(2, 'Backlog')],
      issues: [
        mkIssue(1, { milestone: { number: 1, title: 'v2.19.0' }, labels: ['priority: P2', 'effort: XL'] }),
        mkIssue(2, { milestone: { number: 1, title: 'v2.19.0' }, labels: ['priority: P2', 'effort: XL'] }),
        mkIssue(3, { milestone: { number: 1, title: 'v2.19.0' }, labels: ['priority: P2', 'effort: L'] }),
        mkIssue(4, { milestone: { number: 1, title: 'v2.19.0' }, labels: ['priority: P2', 'effort: L'] }),
      ],
      openPrLinks: new Map(),
    };
    const plan = buildDeterministicPlan(initialState, cfg);
    const proposalBody = renderProposalMarkdown(plan, initialState, cfg, { provider: 'deterministic' });
    const proposalIssue = {
      number: 500,
      title: '[Milestone Rebalance] Proposal',
      body: proposalBody,
      labels: [{ name: 'chore: milestone-rebalance' }],
      milestone: null,
    };

    // Issue #3 gained an open PR before /apply-milestones ran!
    const liveMilestones = [mkMilestone(1, 'v2.19.0'), mkMilestone(2, 'Backlog')];
    const liveIssues = [...initialState.issues.map((i) => ({ ...i })), proposalIssue];
    const { mockFetch, writes } = createMockGitHub({
      milestones: liveMilestones,
      issues: liveIssues,
      openPrs: [{ number: 888, body: 'Fixes #3', closingIssuesReferences: { nodes: [{ number: 3 }] } }],
    });

    const first = await runRebalance({
      mode: 'apply-comment',
      issueNumber: 500,
      dryRun: false,
      noLlm: true,
      repo: 'littledog-inds/harness-mgr',
      budgetPath: BUDGET_PATH,
      env: { GITHUB_TOKEN: 'ghs_test' },
      fetchImpl: mockFetch,
      log: () => {},
    });

    assert.equal(first.applied.validMoves.some((m) => m.issue === 3), false);
    assert.ok(first.applied.skipped.some((s) => s.issue === 3 && /open-pr/i.test(s.reason)));
    assert.ok(first.applied.validNewMilestones.some((m) => m.title === 'v2.20.0'));
    assert.ok(writes.some((w) => w.method === 'POST' && w.url.endsWith('/milestones') && w.body.title === 'v2.20.0'));
    assert.ok(writes.some((w) => w.method === 'PATCH' && w.url.endsWith('/issues/4')));
    assert.equal(writes.some((w) => w.method === 'PATCH' && w.url.endsWith('/issues/3')), false);
    assert.ok(writes.some((w) => w.method === 'POST' && w.url.endsWith('/issues/500/comments')));

    // Duplicate /apply-milestones comment: should perform zero milestone/issue moves
    const writesBeforeDup = writes.length;
    const second = await runRebalance({
      mode: 'apply-comment',
      issueNumber: 500,
      dryRun: false,
      noLlm: true,
      repo: 'littledog-inds/harness-mgr',
      budgetPath: BUDGET_PATH,
      env: { GITHUB_TOKEN: 'ghs_test' },
      fetchImpl: mockFetch,
      log: () => {},
    });
    assert.equal(second.applied.validMoves.length, 0);
    assert.equal(second.applied.validNewMilestones.length, 0);
    const dupWrites = writes.slice(writesBeforeDup);
    assert.equal(dupWrites.some((w) => w.url.endsWith('/milestones')), false);
    assert.equal(dupWrites.some((w) => w.method === 'PATCH' && /\/issues\/[1-4]$/.test(w.url)), false);
  });

  it('apply mode creates proactive milestones and applies validated moves directly', async () => {
    const { mockFetch, writes } = createMockGitHub({
      milestones: [mkMilestone(1, 'v2.19.0'), mkMilestone(2, 'Backlog')],
      issues: [
        mkIssue(1, { milestone: { number: 1, title: 'v2.19.0' }, labels: ['priority: P2', 'effort: XL'] }),
        mkIssue(2, { milestone: { number: 1, title: 'v2.19.0' }, labels: ['priority: P2', 'effort: XL'] }),
        mkIssue(3, { milestone: { number: 1, title: 'v2.19.0' }, labels: ['priority: P2', 'effort: L'] }),
      ],
    });
    const res = await runRebalance({
      mode: 'apply',
      dryRun: false,
      noLlm: true,
      repo: 'littledog-inds/harness-mgr',
      budgetPath: BUDGET_PATH,
      env: { GITHUB_TOKEN: 'ghs_test' },
      fetchImpl: mockFetch,
      log: () => {},
    });
    assert.equal(res.applyResult.createdMilestones.length, 1);
    assert.equal(res.applyResult.createdMilestones[0].title, 'v2.20.0');
    assert.equal(res.applyResult.appliedMoves.length, 1);
    assert.ok(writes.some((w) => w.method === 'POST' && w.url.endsWith('/milestones') && w.body.title === 'v2.20.0'));
    assert.ok(writes.some((w) => w.method === 'PATCH' && w.url.endsWith('/issues/3')));
  });
});

describe('milestone-rebalance workflow security & trigger invariants', () => {
  it('defines pinned actions, least-privilege permissions, trusted maintainer guard, and MILESTONE_REBALANCE_APPLY', () => {
    const workflowPath = path.join(REPO_ROOT, '.github', 'workflows', 'milestone-rebalance.yml');
    const yml = fs.readFileSync(workflowPath, 'utf8');

    // Triggers
    assert.match(yml, /cron:\s*['"]17 9 \* \* \*['"]/);
    assert.match(yml, /workflow_dispatch:/);
    assert.match(yml, /issue_comment:/);

    // Least-privilege permissions
    assert.match(yml, /contents:\s*read/);
    assert.match(yml, /issues:\s*write/);
    assert.match(yml, /models:\s*read/);
    assert.equal(/write-all/.test(yml), false);

    // Pinned SHA actions + persist-credentials: false
    assert.match(yml, /uses:\s*actions\/checkout@[0-9a-f]{40}/);
    assert.match(yml, /uses:\s*actions\/setup-node@[0-9a-f]{40}/);
    assert.match(yml, /persist-credentials:\s*false/);

    // Trusted maintainer guard (login + account ID 42082417) + /apply-milestones + non-PR check
    assert.match(yml, /ookla-ariel-ride/);
    assert.match(yml, /42082417/);
    assert.match(yml, /\/apply-milestones/);
    assert.match(yml, /github\.event\.issue\.pull_request\s*==\s*null/);

    // Concurrency, timeout, and MILESTONE_REBALANCE_APPLY variable
    assert.match(yml, /concurrency:/);
    assert.match(yml, /timeout-minutes:\s*\d+/);
    assert.match(yml, /vars\.MILESTONE_REBALANCE_APPLY/);
  });
});

