import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import {
  BORDERLINE_HIGH,
  BORDERLINE_LOW,
  DEFAULT_JEV_ENDPOINT,
  DEFAULT_JEV_MODEL,
  DEFAULT_TIMEOUT_MS,
  JEV_ROUTER_PROMPT,
  MODEL_NEON_HIGH,
  MODEL_PRO_ORCHESTRATOR,
  TYPESAFE_API_KEY_ENV,
  VALID_REVIEW_CHURN,
  VALID_RISK_TIERS,
  appendTelemetryJsonl,
  buildJevRequestPayload,
  computeStaticModel,
  decideFromJevAnswers,
  evaluateDeterministicFloor,
  extractAcceptanceCriteria,
  extractTouchedModules,
  formatHelp,
  formatTextDecision,
  normalizeIssueInput,
  normalizeModelTier,
  parseCliArgs,
  redactText,
  routeWorkerModel,
  runCli,
  validateEndpointUrl,
} from '../../scripts/route-worker-model-jev.mjs';
import { rmTemp } from '../helpers/rm-temp.js';

const execFileAsync = promisify(execFile);
const SCRIPT_PATH = fileURLToPath(new URL('../../scripts/route-worker-model-jev.mjs', import.meta.url));
const TEST_STUB_CRED = 'fixture-stub-token-9999';

function makeJevReply({
  noul = 0.85,
  risk = 'high',
  riskConf = 0.91,
  churn = 'high',
  churnConf = 0.88,
  inputTokens = 410,
  outputTokens = 32,
  model = DEFAULT_JEV_MODEL,
} = {}) {
  return {
    model,
    answers: {
      needs_pro_model: { type: 'noul', noul },
      risk_tier: {
        type: 'choice',
        choice: risk,
        confidence: riskConf,
        probabilities: { low: 0.05, medium: 0.1, high: 0.85 },
      },
      expected_review_churn: {
        type: 'choice',
        choice: churn,
        confidence: churnConf,
        probabilities: { low: 0.12, high: 0.88 },
      },
    },
    usage: {
      input_tokens: inputTokens,
      output_tokens: outputTokens,
    },
  };
}

function makeStubResponse(body, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    async json() {
      return body;
    },
    async text() {
      return typeof body === 'string' ? body : JSON.stringify(body);
    },
  };
}

function createMemoryIo(stdinText = null) {
  let stdout = '';
  let stderr = '';
  const io = {
    stdout: {
      write(chunk) {
        stdout += String(chunk);
      },
    },
    stderr: {
      write(chunk) {
        stderr += String(chunk);
      },
    },
    ...(stdinText !== null
      ? {
          stdin: (async function* () {
            yield stdinText;
          })(),
        }
      : {}),
  };
  return {
    io,
    getStdout: () => stdout,
    getStderr: () => stderr,
  };
}

test('#1120 defaults, constants, and prompt criteria match specification', () => {
  assert.equal(MODEL_NEON_HIGH, 'gemini-4-neon-high');
  assert.equal(MODEL_PRO_ORCHESTRATOR, 'gemini-pro-orchestrator');
  assert.equal(DEFAULT_JEV_ENDPOINT, 'https://api.typesafe.ai/v1/systemone');
  assert.equal(DEFAULT_JEV_MODEL, 'jev-1.14.0');
  assert.equal(DEFAULT_TIMEOUT_MS, 10_000);
  assert.equal(TYPESAFE_API_KEY_ENV, 'TYPESAFE_API_KEY');
  assert.equal(BORDERLINE_LOW, 0.3);
  assert.equal(BORDERLINE_HIGH, 0.7);
  assert.deepEqual(VALID_RISK_TIERS, ['low', 'medium', 'high']);
  assert.deepEqual(VALID_REVIEW_CHURN, ['low', 'high']);
  assert.equal(JEV_ROUTER_PROMPT.questions.needs_pro_model.type, 'noul');
  assert.equal(JEV_ROUTER_PROMPT.questions.risk_tier.type, 'choice');
  assert.equal(JEV_ROUTER_PROMPT.questions.expected_review_churn.type, 'choice');
  assert.deepEqual(Object.keys(JEV_ROUTER_PROMPT.questions.risk_tier.criteria), ['low', 'medium', 'high']);
  assert.deepEqual(Object.keys(JEV_ROUTER_PROMPT.questions.expected_review_churn.criteria), ['low', 'high']);
});

test('#1120 extracts acceptance criteria and touched modules across LF/CRLF and Windows paths', () => {
  const body = [
    '## Summary',
    'Touch `src\\tui\\render.js:42` and `scripts/route-worker-model-jev.mjs` plus `package.json`.',
    'Ignore `../escape.js` and `https://example.com/src/fake.js`.',
    '',
    '## Acceptance Criteria',
    '- [ ] Handle CRLF inputs',
    '  across wrapped lines.',
    '```md',
    '- [ ] Fenced example should be ignored',
    '```',
    '~~~~',
    '~~~',
    '- [ ] Still inside the longer fence',
    '~~~~~',
    '- [x] Keep `src/fs-safe.js#L10-L20` untouched.',
    '## Notes',
    '- [ ] Outside section should be ignored',
  ].join('\r\n');

  assert.deepEqual(extractAcceptanceCriteria(body), [
    'Handle CRLF inputs across wrapped lines.',
    'Keep `src/fs-safe.js#L10-L20` untouched.',
  ]);
  assert.deepEqual(extractTouchedModules('fix(tui): update `bin/hm.js`', body), [
    'bin/hm.js',
    'src/tui/render.js',
    'scripts/route-worker-model-jev.mjs',
    'package.json',
    'src/fs-safe.js',
  ]);
});

test('#1120 deterministic policy floors always force pro-orchestrator without calling fetch', async () => {
  const floorCases = [
    {
      name: 'release label',
      issue: { number: 101, title: 'Prepare v2.18.0', labels: [{ name: 'release-gate' }, { name: 'effort: S' }] },
      expectedReason: 'release',
    },
    {
      name: 'release title',
      issue: { number: 102, title: 'release(v2.18.0): cut release artifacts', labels: ['effort: S'] },
      expectedReason: 'release',
    },
    {
      name: 'refactor label',
      issue: { number: 103, title: 'Split backup internals', labels: ['type: refactor', 'effort: S'] },
      expectedReason: 'refactor',
    },
    {
      name: 'refactor title',
      issue: { number: 104, title: 'refactor(sync): unify locking', labels: ['effort: M'] },
      expectedReason: 'refactor',
    },
    {
      name: 'effort L label',
      issue: { number: 105, title: 'Large migration', labels: ['effort: L', 'type: feature'] },
      expectedReason: 'effort:L',
    },
    {
      name: 'effort XL label',
      issue: { number: 106, title: 'Huge migration', labels: ['effort: XL', 'type: tooling'] },
      expectedReason: 'effort:XL',
    },
    {
      name: 'small size cannot mask an XL label',
      issue: { size: 'S', labels: [{ name: 'effort: XL' }] },
      expectedReason: 'effort:XL',
    },
    {
      name: 'conflicting labels use the largest effort',
      issue: { labels: ['effort: S', 'size: l', 'effort: XL'] },
      expectedReason: 'effort:XL',
    },
    {
      name: 'large size takes precedence over small effort',
      issue: { effort: 'XS', size: ' l ', labels: ['effort: S'] },
      expectedReason: 'effort:L',
    },
    {
      name: 'security label',
      issue: { number: 107, title: 'Harden parser', labels: ['type: security', 'effort: S'] },
      expectedReason: 'security',
    },
    {
      name: 'CVE title',
      issue: { number: 108, title: 'Patch CVE-2026-12345 symlink check', labels: ['effort: S'] },
      expectedReason: 'security',
    },
    {
      name: 'GHSA title',
      issue: { number: 109, title: 'Mitigate GHSA-abcd-ef12-3456', labels: ['effort: S'] },
      expectedReason: 'security',
    },
    {
      name: 'explicit override JSON field',
      issue: { number: 110, title: 'Small docs fix', labels: ['effort: S', 'type: docs'], modelOverride: 'pro-orchestrator' },
      expectedReason: 'explicit_override',
    },
    {
      name: 'explicit override label',
      issue: { number: 111, title: 'Small task', labels: ['effort: S', 'model: pro-orchestrator'] },
      expectedReason: 'explicit_override',
    },
    {
      name: 'explicit override HTML directive in body',
      issue: {
        number: 112,
        title: 'Small task',
        labels: ['effort: S'],
        body: 'Needs deep review.\n<!-- model: pro-orchestrator -->',
      },
      expectedReason: 'explicit_override',
    },
    {
      name: 'explicit override line directive in body',
      issue: {
        number: 113,
        title: 'Small task',
        labels: ['effort: S'],
        body: 'model-override: gemini-pro-orchestrator\nSummary here.',
      },
      expectedReason: 'explicit_override',
    },
    {
      name: 'floor beats caller staticModel neon-high',
      issue: {
        number: 114,
        title: 'Security advisory patch',
        labels: ['effort: S'],
        staticModel: 'neon-high',
      },
      expectedReason: 'security',
    },
    {
      name: 'security label past position 40 still triggers floor',
      issue: {
        number: 115,
        title: 'Small task with many labels',
        labels: [
          'effort: S',
          ...Array.from({ length: 45 }, (_, idx) => `tag-${idx + 1}`),
          'type: security',
        ],
      },
      expectedReason: 'security',
    },
  ];

  let fetchCalls = 0;
  for (const tc of floorCases) {
    const decision = await routeWorkerModel(tc.issue, {
      apiKey: TEST_STUB_CRED,
      fetchImpl: async () => {
        fetchCalls++;
        return Response.json(makeJevReply({ noul: 0.01, risk: 'low', churn: 'low' }));
      },
    });
    assert.equal(decision.selectedModel, MODEL_PRO_ORCHESTRATOR, tc.name);
    assert.equal(decision.model, MODEL_PRO_ORCHESTRATOR, tc.name);
    assert.equal(decision.staticModel, MODEL_PRO_ORCHESTRATOR, tc.name);
    assert.equal(decision.overriddenByFloor, true, tc.name);
    assert.ok(decision.floorReasons.includes(tc.expectedReason), `${tc.name}: ${decision.floorReasons}`);
    assert.equal(decision.apiCalled, false, tc.name);
    assert.equal(decision.jevModel, null, tc.name);
    assert.equal(decision.confidence, null, tc.name);
    assert.equal(decision.riskTier, null, tc.name);
    assert.equal(decision.jevTokens, 0, tc.name);
    assert.equal(decision.telemetry.overriddenByFloor, true, tc.name);
    assert.equal(decision.telemetry.jevTokens, 0, tc.name);
  }
  assert.equal(fetchCalls, 0);
});

test('#1120 issue prose mentioning security or release gates does not falsely trigger floor', () => {
  const normalized = normalizeIssueInput({
    number: 1120,
    title: 'feat(tooling): POC Jev dynamic model-tier router',
    labels: [{ name: 'effort: M' }, { name: 'type: tooling' }, { name: 'area: cli' }],
    body: 'Strict policy overrides stay deterministic: release gates, L/XL refactors, security advisories.',
  });
  const floor = evaluateDeterministicFloor(normalized);
  assert.equal(floor.triggered, false);
  assert.deepEqual(floor.reasons, []);
  assert.equal(computeStaticModel(normalized, floor), MODEL_PRO_ORCHESTRATOR);
});

test('#1120 static label policy maps XS/S and docs/chore to neon-high and M/unknown to pro-orchestrator', () => {
  assert.equal(computeStaticModel(normalizeIssueInput({ title: 'Fix typo', labels: ['effort: XS'] })), MODEL_NEON_HIGH);
  assert.equal(computeStaticModel(normalizeIssueInput({ title: 'Small fix', labels: ['effort: S'] })), MODEL_NEON_HIGH);
  assert.equal(computeStaticModel(normalizeIssueInput({ title: 'Medium task', labels: ['effort: M'] })), MODEL_PRO_ORCHESTRATOR);
  assert.equal(computeStaticModel(normalizeIssueInput({ effort: 'S', labels: ['size: M'] })), MODEL_PRO_ORCHESTRATOR);
  assert.equal(computeStaticModel(normalizeIssueInput({ effort: 'M', labels: ['size: S'] })), MODEL_PRO_ORCHESTRATOR);
  assert.equal(computeStaticModel(normalizeIssueInput({ title: 'Update readme', labels: ['type: docs'] })), MODEL_NEON_HIGH);
  assert.equal(computeStaticModel(normalizeIssueInput({ title: 'Bump config', labels: ['type: chore'] })), MODEL_NEON_HIGH);
  assert.equal(computeStaticModel(normalizeIssueInput({ title: 'Unlabeled bug', labels: ['type: bug'] })), MODEL_PRO_ORCHESTRATOR);
  assert.equal(normalizeModelTier('neon-high'), MODEL_NEON_HIGH);
  assert.equal(normalizeModelTier('pro-orchestrator'), MODEL_PRO_ORCHESTRATOR);
  assert.equal(normalizeModelTier('unknown-tier'), null);
});

test('#1120 upgrades tricky S issue from neon-high to pro-orchestrator and respects --shadow mode', async () => {
  const trickySmall = {
    number: 888,
    title: 'fix(tui): race condition when resizing split pane during async probe',
    labels: ['effort: S', 'area: tui', 'type: bug'],
    body: [
      'Concurrent resize events corrupt `src/tui/render.js` frame state.',
      '## Acceptance Criteria',
      '- [ ] Serialize resize and probe ticks without dropping keystrokes.',
      '- [ ] Add regression test covering concurrent resize bursts.',
    ].join('\n'),
  };

  let capturedUrl = '';
  let capturedInit = null;
  let capturedPayload = null;
  const fetchImpl = async (url, init) => {
    capturedUrl = url;
    capturedInit = init;
    capturedPayload = JSON.parse(init.body);
    return Response.json(
      makeJevReply({
        noul: 0.91,
        risk: 'high',
        riskConf: 0.93,
        churn: 'high',
        churnConf: 0.89,
        inputTokens: 520,
        outputTokens: 44,
      })
    );
  };

  // Active mode upgrades neon-high -> pro-orchestrator
  const active = await routeWorkerModel(trickySmall, {
    apiKey: TEST_STUB_CRED,
    fetchImpl,
    now: () => '2026-12-16T00:00:00.000Z',
  });
  assert.equal(capturedUrl, DEFAULT_JEV_ENDPOINT);
  assert.equal(capturedInit.method, 'POST');
  assert.equal(capturedInit.redirect, 'error');
  assert.equal(capturedInit.headers.Authorization, `Bearer ${TEST_STUB_CRED}`);
  assert.ok(capturedInit.signal instanceof AbortSignal);
  assert.equal(capturedPayload.model, DEFAULT_JEV_MODEL);
  assert.deepEqual(Object.keys(capturedPayload.questions), [
    'needs_pro_model',
    'risk_tier',
    'expected_review_churn',
  ]);
  assert.deepEqual(capturedPayload.state.touched_modules, ['src/tui/render.js']);
  assert.equal(capturedPayload.state.acceptance_criteria.length, 2);

  assert.equal(active.issue, 888);
  assert.equal(active.staticModel, MODEL_NEON_HIGH);
  assert.equal(active.jevModel, MODEL_PRO_ORCHESTRATOR);
  assert.equal(active.selectedModel, MODEL_PRO_ORCHESTRATOR);
  assert.equal(active.model, MODEL_PRO_ORCHESTRATOR);
  assert.equal(active.shadow, false);
  assert.equal(active.overriddenByFloor, false);
  assert.equal(active.wouldChange, true);
  assert.equal(active.direction, 'upgrade');
  assert.equal(active.reason, 'jev_upgrade');
  assert.equal(active.confidence, 0.91);
  assert.equal(active.riskTier, 'high');
  assert.equal(active.expectedReviewChurn, 'high');
  assert.equal(active.jevTokens, 564);
  assert.equal(active.degraded, false);
  assert.equal(active.apiCalled, true);
  assert.deepEqual(
    {
      issue: active.telemetry.issue,
      staticModel: active.telemetry.staticModel,
      jevModel: active.telemetry.jevModel,
      confidence: active.telemetry.confidence,
      riskTier: active.telemetry.riskTier,
      overriddenByFloor: active.telemetry.overriddenByFloor,
      jevTokens: active.telemetry.jevTokens,
    },
    {
      issue: 888,
      staticModel: MODEL_NEON_HIGH,
      jevModel: MODEL_PRO_ORCHESTRATOR,
      confidence: 0.91,
      riskTier: 'high',
      overriddenByFloor: false,
      jevTokens: 564,
    }
  );

  // Shadow mode keeps selectedModel=staticModel while recording Jev upgrade prediction
  const shadow = await routeWorkerModel(trickySmall, {
    shadow: true,
    apiKey: TEST_STUB_CRED,
    fetchImpl,
  });
  assert.equal(shadow.shadow, true);
  assert.equal(shadow.staticModel, MODEL_NEON_HIGH);
  assert.equal(shadow.jevModel, MODEL_PRO_ORCHESTRATOR);
  assert.equal(shadow.selectedModel, MODEL_NEON_HIGH);
  assert.equal(shadow.wouldChange, true);
  assert.equal(shadow.direction, 'upgrade');
  assert.equal(shadow.telemetry.selectedModel, MODEL_NEON_HIGH);
  assert.equal(shadow.telemetry.jevModel, MODEL_PRO_ORCHESTRATOR);
});

test('#1120 downgrades mechanical M issue from pro-orchestrator to neon-high only when risk and churn are low', async () => {
  const mechanicalMedium = {
    number: 901,
    title: 'docs(cli): document --json flag examples across commands',
    labels: ['effort: M', 'type: docs'],
    body: 'Update examples in `docs/cli-reference.md` and `README.md`.',
  };

  // Clear low-risk, low-churn mechanical M -> downgrade in active mode
  const downgraded = await routeWorkerModel(mechanicalMedium, {
    apiKey: TEST_STUB_CRED,
    fetchImpl: async () =>
      makeStubResponse(
        makeJevReply({
          noul: 0.11,
          risk: 'low',
          churn: 'low',
          inputTokens: 300,
          outputTokens: 25,
        })
      ),
  });
  assert.equal(downgraded.staticModel, MODEL_PRO_ORCHESTRATOR);
  assert.equal(downgraded.jevModel, MODEL_NEON_HIGH);
  assert.equal(downgraded.selectedModel, MODEL_NEON_HIGH);
  assert.equal(downgraded.direction, 'downgrade');
  assert.equal(downgraded.wouldChange, true);
  assert.equal(downgraded.reason, 'jev_downgrade');
  assert.equal(downgraded.jevTokens, 325);

  // Shadow mode keeps static pro-orchestrator while recording downgrade prediction
  const shadowDowngrade = await routeWorkerModel(mechanicalMedium, {
    shadow: true,
    apiKey: TEST_STUB_CRED,
    fetchImpl: async () => makeStubResponse(makeJevReply({ noul: 0.11, risk: 'low', churn: 'low' })),
  });
  assert.equal(shadowDowngrade.selectedModel, MODEL_PRO_ORCHESTRATOR);
  assert.equal(shadowDowngrade.jevModel, MODEL_NEON_HIGH);
  assert.equal(shadowDowngrade.wouldChange, true);
  assert.equal(shadowDowngrade.direction, 'downgrade');

  // Guard: low noul with medium/high risk or high churn MUST NOT downgrade pro-orchestrator
  for (const [risk, churn] of [
    ['medium', 'low'],
    ['high', 'low'],
    ['low', 'high'],
    ['high', 'high'],
  ]) {
    const guarded = await routeWorkerModel(mechanicalMedium, {
      apiKey: TEST_STUB_CRED,
      fetchImpl: async () => makeStubResponse(makeJevReply({ noul: 0.14, risk, churn })),
    });
    assert.equal(guarded.selectedModel, MODEL_PRO_ORCHESTRATOR, `risk=${risk}, churn=${churn}`);
    assert.equal(guarded.jevModel, MODEL_PRO_ORCHESTRATOR, `risk=${risk}, churn=${churn}`);
    assert.equal(guarded.reason, 'risk_churn_guard', `risk=${risk}, churn=${churn}`);
    assert.equal(guarded.wouldChange, false, `risk=${risk}, churn=${churn}`);
  }
});

test('#1120 borderline confidence (0.3-0.7 inclusive) falls back to static label routing without downgrading pro', async () => {
  const medIssue = { number: 910, title: 'Medium task', labels: ['effort: M', 'type: tooling'] };
  const smallIssue = { number: 911, title: 'Small task', labels: ['effort: S', 'type: bug'] };

  for (const score of [0.3, 0.5, 0.7]) {
    const medRes = await routeWorkerModel(medIssue, {
      apiKey: TEST_STUB_CRED,
      fetchImpl: async () => Response.json(makeJevReply({ noul: score, risk: 'low', churn: 'low' })),
    });
    assert.equal(medRes.borderline, true, `med score=${score}`);
    assert.equal(medRes.reason, 'borderline_confidence');
    assert.equal(medRes.staticModel, MODEL_PRO_ORCHESTRATOR);
    assert.equal(medRes.jevModel, MODEL_PRO_ORCHESTRATOR);
    assert.equal(medRes.selectedModel, MODEL_PRO_ORCHESTRATOR);
    assert.equal(medRes.confidence, score);
    assert.equal(medRes.wouldChange, false);

    const smallRes = await routeWorkerModel(smallIssue, {
      apiKey: TEST_STUB_CRED,
      fetchImpl: async () => Response.json(makeJevReply({ noul: score, risk: 'high', churn: 'high' })),
    });
    assert.equal(smallRes.borderline, true, `small score=${score}`);
    assert.equal(smallRes.reason, 'borderline_confidence');
    assert.equal(smallRes.staticModel, MODEL_NEON_HIGH);
    assert.equal(smallRes.jevModel, MODEL_NEON_HIGH);
    assert.equal(smallRes.selectedModel, MODEL_NEON_HIGH);
    assert.equal(smallRes.confidence, score);
    assert.equal(smallRes.wouldChange, false);
  }

  // Direct unit check on conflicting neon signal
  const conflicting = decideFromJevAnswers({
    staticModel: MODEL_NEON_HIGH,
    needsProModel: 0.15,
    riskTier: 'high',
    expectedReviewChurn: 'high',
  });
  assert.equal(conflicting.jevModel, MODEL_NEON_HIGH);
  assert.equal(conflicting.reason, 'conflicting_signal_fallback');
});

test('#1120 fails open to static label routing on missing key, API errors, malformed responses, and timeouts', async () => {
  const medIssue = { number: 920, title: 'Medium tooling change', labels: ['effort: M', 'type: tooling'] };
  const smallIssue = { number: 921, title: 'Small CLI tweak', labels: ['effort: S', 'type: feature'] };

  // Missing API key -> no fetch call, falls back to static policy
  let fetchCalls = 0;
  const noKey = await routeWorkerModel(medIssue, {
    env: {},
    fetchImpl: async () => {
      fetchCalls++;
      return Response.json(makeJevReply());
    },
  });
  assert.equal(fetchCalls, 0);
  assert.equal(noKey.selectedModel, MODEL_PRO_ORCHESTRATOR);
  assert.equal(noKey.staticModel, MODEL_PRO_ORCHESTRATOR);
  assert.equal(noKey.jevModel, null);
  assert.equal(noKey.apiCalled, false);
  assert.equal(noKey.degraded, true);
  assert.equal(noKey.degradedReason, 'missing_api_key');
  assert.equal(noKey.jevTokens, 0);

  // Various bad fetch behaviors
  const badFetches = [
    {
      name: 'network error with key in message',
      fn: async () => {
        throw new Error(`ECONNRESET using ${TEST_STUB_CRED}`);
      },
      expectedReason: 'api_error',
    },
    {
      name: 'HTTP 429',
      fn: async () => new Response(`rate limited ${TEST_STUB_CRED}`, { status: 429 }),
      expectedReason: 'api_http_error',
    },
    {
      name: 'HTTP 503',
      fn: async () => makeStubResponse('service unavailable', 503),
      expectedReason: 'api_http_error',
    },
    {
      name: 'invalid response object',
      fn: async () => null,
      expectedReason: 'invalid_api_response',
    },
    {
      name: 'invalid JSON',
      fn: async () => new Response('not-json', { status: 200 }),
      expectedReason: 'invalid_api_response',
    },
    {
      name: 'missing answers map',
      fn: async () => Response.json({ model: DEFAULT_JEV_MODEL }),
      expectedReason: 'invalid_api_response',
    },
    {
      name: 'out-of-range noul > 1',
      fn: async () => Response.json(makeJevReply({ noul: 1.5 })),
      expectedReason: 'invalid_api_response',
    },
    {
      name: 'out-of-range noul < 0',
      fn: async () => Response.json(makeJevReply({ noul: -0.1 })),
      expectedReason: 'invalid_api_response',
    },
    {
      name: 'invalid risk_tier',
      fn: async () => Response.json(makeJevReply({ risk: 'critical' })),
      expectedReason: 'invalid_api_response',
    },
    {
      name: 'invalid expected_review_churn',
      fn: async () => Response.json(makeJevReply({ churn: 'medium' })),
      expectedReason: 'invalid_api_response',
    },
    {
      name: 'oversized response body',
      fn: async () => new Response('x'.repeat(300 * 1024), { status: 200 }),
      expectedReason: 'response_too_large',
    },
  ];

  for (const tc of badFetches) {
    const res = await routeWorkerModel(smallIssue, {
      apiKey: TEST_STUB_CRED,
      fetchImpl: tc.fn,
    });
    assert.equal(res.selectedModel, MODEL_NEON_HIGH, tc.name);
    assert.equal(res.staticModel, MODEL_NEON_HIGH, tc.name);
    assert.equal(res.jevModel, null, tc.name);
    assert.equal(res.degraded, true, tc.name);
    assert.equal(res.degradedReason, tc.expectedReason, tc.name);
    assert.equal(res.jevTokens, 0, tc.name);
    assert.ok(!JSON.stringify(res).includes(TEST_STUB_CRED), `${tc.name} leaked API key`);
  }

  const caller = new AbortController();
  const cancelled = await routeWorkerModel(medIssue, {
    apiKey: TEST_STUB_CRED,
    signal: caller.signal,
    fetchImpl: async () => {
      caller.abort();
      return new Promise(() => {});
    },
  });
  assert.equal(cancelled.selectedModel, MODEL_PRO_ORCHESTRATOR);
  assert.equal(cancelled.telemetry.degradedReason, 'api_aborted');
  const preAborted = await routeWorkerModel(medIssue, { apiKey: TEST_STUB_CRED, signal: caller.signal });
  assert.equal(preAborted.apiCalled, false);
  assert.equal(preAborted.telemetry.degradedReason, 'api_aborted');

  // Timeout on stalled fetch
  const fetchTimeout = await routeWorkerModel(medIssue, {
    apiKey: TEST_STUB_CRED,
    timeoutMs: 20,
    fetchImpl: async (_url, { signal }) =>
      new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      }),
  });
  assert.equal(fetchTimeout.selectedModel, MODEL_PRO_ORCHESTRATOR);
  assert.equal(fetchTimeout.degraded, true);
  assert.equal(fetchTimeout.degradedReason, 'api_timeout');

  // Timeout on stalled streaming response body
  const streamTimeout = await routeWorkerModel(medIssue, {
    apiKey: TEST_STUB_CRED,
    timeoutMs: 20,
    fetchImpl: async (_url, { signal }) =>
      new Response(
        new ReadableStream({
          start(controller) {
            signal.addEventListener('abort', () => controller.error(signal.reason), { once: true });
          },
        })
      ),
  });
  assert.equal(streamTimeout.selectedModel, MODEL_PRO_ORCHESTRATOR);
  assert.equal(streamTimeout.degraded, true);
  assert.equal(streamTimeout.degradedReason, 'api_timeout');

  // Timeout on stalled stub response.json()
  const jsonTimeout = await routeWorkerModel(medIssue, {
    apiKey: TEST_STUB_CRED,
    timeoutMs: 20,
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      json: () => new Promise(() => {}),
    }),
  });
  assert.equal(jsonTimeout.selectedModel, MODEL_PRO_ORCHESTRATOR);
  assert.equal(jsonTimeout.degraded, true);
  assert.equal(jsonTimeout.degradedReason, 'api_timeout');

  // HTTP error response whose body.cancel() never settles must return immediately
  let cancelCalled = false;
  const stalledCancel = await routeWorkerModel(medIssue, {
    apiKey: TEST_STUB_CRED,
    timeoutMs: 50,
    fetchImpl: async () => ({
      ok: false,
      status: 500,
      body: {
        cancel() {
          cancelCalled = true;
          return new Promise(() => {});
        },
      },
    }),
  });
  assert.equal(cancelCalled, true);
  assert.equal(stalledCancel.selectedModel, MODEL_PRO_ORCHESTRATOR);
  assert.equal(stalledCancel.degraded, true);
  assert.equal(stalledCancel.degradedReason, 'api_http_error');
});

test('#1120 redacts secrets, usernames, home paths, and hostnames before bounding outbound payload', () => {
  const person = 'fixture-person';
  const fakeGhToken = ['ghp', '1234567890abcdef1234567890abcdef1234'].join('_');
  const fakeSkToken = ['sk', 'fixture', 'abcdefgh1234'].join('_');
  const issue = normalizeIssueInput({
    number: 930,
    title: `Fix bug for ${TEST_STUB_CRED} on ${os.hostname()}`,
    labels: ['effort: S', 'type: bug'],
    body: [
      `Authorization: Bearer ${TEST_STUB_CRED}`,
      `TYPESAFE_API_KEY=${TEST_STUB_CRED}`,
      `Token: ${fakeGhToken}`,
      `macOS: /Users/${person}/src/repo`,
      `Linux: /home/${person}/src/repo`,
      `Windows: C:\\Users\\${person}\\src\\repo`,
      `WSL: /mnt/c/Users/${person}/src/repo`,
      `Host: ${os.hostname()}`,
      'Filler: ' + '🔥'.repeat(20_000),
    ].join('\n'),
  });

  const payload = buildJevRequestPayload(issue, { secretKey: TEST_STUB_CRED });
  const serialized = JSON.stringify(payload);
  assert.ok(Buffer.byteLength(serialized, 'utf8') <= 48 * 1024);
  for (const sensitive of [TEST_STUB_CRED, fakeGhToken, person, os.hostname()]) {
    assert.ok(!serialized.includes(sensitive), `Payload leaked sensitive value: ${sensitive}`);
  }
  // Outbound payload still caps labels at 40 even though local normalization keeps all labels
  const manyLabelIssue = normalizeIssueInput({
    number: 931,
    title: 'Many tags',
    labels: Array.from({ length: 50 }, (_, idx) => `tag-${idx + 1}`),
  });
  assert.equal(manyLabelIssue.labels.length, 50);
  assert.equal(buildJevRequestPayload(manyLabelIssue).state.labels.length, 40);
  const redactedLine = redactText(`Bearer ${TEST_STUB_CRED} ${fakeSkToken}`, TEST_STUB_CRED);
  assert.ok(!redactedLine.includes(TEST_STUB_CRED));
  assert.ok(!redactedLine.includes(fakeSkToken));
});

test('#1120 validates endpoint URLs strictly', () => {
  assert.equal(validateEndpointUrl('https://api.typesafe.ai/v1/systemone'), 'https://api.typesafe.ai/v1/systemone');
  assert.equal(validateEndpointUrl('http://127.0.0.1:8080/v1/systemone'), 'http://127.0.0.1:8080/v1/systemone');
  assert.equal(validateEndpointUrl('http://localhost:8080/v1/systemone'), 'http://localhost:8080/v1/systemone');
  assert.equal(validateEndpointUrl('http://[::1]:8080/v1/systemone'), 'http://[::1]:8080/v1/systemone');
  assert.throws(() => validateEndpointUrl('http://api.typesafe.ai/v1/systemone'));
  assert.throws(() => validateEndpointUrl('https://user:pass@api.typesafe.ai/v1/systemone'));
  assert.throws(() => validateEndpointUrl('file:///etc/passwd'));
  assert.throws(() => validateEndpointUrl(''));
});

test('#1120 CLI parses args, reads stdin/files/inline JSON, writes 0600 JSONL telemetry, and rejects symlinks', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-route-jev-'));
  t.after(() => rmTemp(tmpDir));

  // --help exits 0
  const helpIo = createMemoryIo();
  assert.equal(await runCli(['--help'], helpIo.io), 0);
  assert.match(helpIo.getStdout(), /route-worker-model-jev\.mjs/);
  assert.equal(formatHelp().includes('--shadow'), true);

  // Stdin + --shadow + --json + --telemetry-out
  const telemetryPath = path.join(tmpDir, 'nested', 'router-telemetry.jsonl');
  const issueJson = JSON.stringify({
    number: 1120,
    title: 'Add standalone helper script',
    labels: ['effort: M', 'type: tooling'],
    body: 'Mechanical tooling helper in `scripts/example.mjs`.',
  });
  const stdinIo = createMemoryIo(issueJson);
  const code1 = await runCli(['--shadow', '--json', '--telemetry-out', telemetryPath], {
    ...stdinIo.io,
    env: { [TYPESAFE_API_KEY_ENV]: TEST_STUB_CRED },
    fetchImpl: async () => Response.json(makeJevReply({ noul: 0.1, risk: 'low', churn: 'low', inputTokens: 200, outputTokens: 20 })),
  });
  assert.equal(code1, 0, stdinIo.getStderr());
  const out1 = JSON.parse(stdinIo.getStdout());
  assert.equal(out1.selectedModel, MODEL_PRO_ORCHESTRATOR);
  assert.equal(out1.jevModel, MODEL_NEON_HIGH);
  assert.equal(out1.shadow, true);

  // Append a second record via --input file and --text output
  const inputPath = path.join(tmpDir, 'issue.json');
  fs.writeFileSync(
    inputPath,
    JSON.stringify({
      number: 1121,
      title: 'Tricky small TUI concurrency issue',
      labels: ['effort: S', 'area: tui'],
      body: 'Fix race in `src/tui/render.js`.',
    }),
    'utf8'
  );
  const fileIo = createMemoryIo();
  const code2 = await runCli(['--input', inputPath, '--text', '--jsonl-out', telemetryPath], {
    ...fileIo.io,
    env: { [TYPESAFE_API_KEY_ENV]: TEST_STUB_CRED },
    fetchImpl: async () => Response.json(makeJevReply({ noul: 0.92, risk: 'high', churn: 'high', inputTokens: 310, outputTokens: 28 })),
  });
  assert.equal(code2, 0, fileIo.getStderr());
  assert.match(fileIo.getStdout(), /Issue #1121 \[active\]: selected=gemini-pro-orchestrator/);

  // Verify JSONL telemetry contains both records with all AC3 fields and 0600 permissions on POSIX
  const lines = fs.readFileSync(telemetryPath, 'utf8').trim().split('\n');
  assert.equal(lines.length, 2);
  const rec1 = JSON.parse(lines[0]);
  const rec2 = JSON.parse(lines[1]);
  assert.equal(rec1.issue, 1120);
  assert.equal(rec1.staticModel, MODEL_PRO_ORCHESTRATOR);
  assert.equal(rec1.jevModel, MODEL_NEON_HIGH);
  assert.equal(rec1.confidence, 0.1);
  assert.equal(rec1.riskTier, 'low');
  assert.equal(rec1.overriddenByFloor, false);
  assert.equal(rec1.jevTokens, 220);

  assert.equal(rec2.issue, 1121);
  assert.equal(rec2.staticModel, MODEL_NEON_HIGH);
  assert.equal(rec2.jevModel, MODEL_PRO_ORCHESTRATOR);
  assert.equal(rec2.confidence, 0.92);
  assert.equal(rec2.riskTier, 'high');
  assert.equal(rec2.overriddenByFloor, false);
  assert.equal(rec2.jevTokens, 338);

  if (process.platform !== 'win32') {
    const mode = fs.statSync(telemetryPath).mode & 0o777;
    assert.equal(mode, 0o600);

    // Refuse symlink targets for telemetry append and file input
    const symlinkTelemetry = path.join(tmpDir, 'sym-telemetry.jsonl');
    fs.symlinkSync(telemetryPath, symlinkTelemetry);
    assert.throws(() => appendTelemetryJsonl(symlinkTelemetry, rec1));

    const symlinkInput = path.join(tmpDir, 'sym-input.json');
    fs.symlinkSync(inputPath, symlinkInput);
    const symIo = createMemoryIo();
    assert.equal(await runCli(['--input', symlinkInput], { ...symIo.io, env: {} }), 1);
  }

  // Inline --issue-json and direct flags
  const directIo = createMemoryIo();
  const code3 = await runCli(
    ['--issue', '1122', '--title', 'Small tweak', '--label', 'effort: S', '--force-pro', '--json'],
    { ...directIo.io, env: {} }
  );
  assert.equal(code3, 0, directIo.getStderr());
  const out3 = JSON.parse(directIo.getStdout());
  assert.equal(out3.overriddenByFloor, true);
  assert.equal(out3.selectedModel, MODEL_PRO_ORCHESTRATOR);
  assert.match(formatTextDecision(out3), /Floor: explicit_override/);

  // A directory is not a valid JSONL destination. Keep the decision available to the caller.
  const failedLog = createMemoryIo();
  const logExit = await runCli(['--issue', '1122', '--force-pro', '--telemetry-out', tmpDir], {
    ...failedLog.io, env: {},
  });
  assert.equal(logExit, 1);
  assert.match(failedLog.getStderr(), /Error writing telemetry JSONL/);
  assert.equal(JSON.parse(failedLog.getStdout()).selectedModel, MODEL_PRO_ORCHESTRATOR);

  // Windows locked telemetry fallback serializes appends and cleans up its lock file
  const lockedPath = path.join(tmpDir, 'locked-telemetry.jsonl');
  appendTelemetryJsonl(lockedPath, rec1, { useLockedFallback: true });
  appendTelemetryJsonl(lockedPath, rec2, { useLockedFallback: true });
  assert.equal(fs.existsSync(`${lockedPath}.lock`), false);
  const lockedLines = fs.readFileSync(lockedPath, 'utf8').trim().split('\n');
  assert.equal(lockedLines.length, 2);
  assert.equal(JSON.parse(lockedLines[0]).issue, 1120);
  assert.equal(JSON.parse(lockedLines[1]).issue, 1121);

  // Explicit --override only forces pro-orchestrator and rejects neon-high
  const badOverrideIo = createMemoryIo();
  assert.equal(
    await runCli(['--issue', '1123', '--title', 'Medium task', '--label', 'effort: M', '--override', 'neon-high'], {
      ...badOverrideIo.io,
      env: {},
    }),
    1
  );
  assert.match(badOverrideIo.getStderr(), /explicit overrides only force gemini-pro-orchestrator/);

  // Invalid CLI args exit 1
  assert.throws(() => parseCliArgs(['--unknown-flag']));
  assert.throws(() => parseCliArgs(['--format', 'yaml']));
  const badIo = createMemoryIo();
  assert.equal(await runCli(['--unknown-flag'], badIo.io), 1);
  assert.match(badIo.getStderr(), /Unknown argument/);
});

test('#1120 real subprocess integration against loopback HTTP mock server', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-route-jev-http-'));
  t.after(() => rmTemp(tmpDir));

  let receivedAuth = '';
  let receivedBody = null;
  const server = http.createServer((req, res) => {
    receivedAuth = req.headers.authorization || '';
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      receivedBody = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify(
          makeJevReply({
            noul: 0.89,
            risk: 'high',
            churn: 'high',
            inputTokens: 450,
            outputTokens: 35,
          })
        )
      );
    });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const addr = server.address();
  const endpoint = `http://127.0.0.1:${addr.port}/v1/systemone`;
  const telemetryOut = path.join(tmpDir, 'shadow.jsonl');

  const issuePayload = JSON.stringify({
    number: 1120,
    title: 'fix(sync): handle concurrent lock contention across WSL',
    labels: ['effort: S', 'area: sync'],
    body: 'Race condition in `src/sync/mcp-sync.js`.',
  });

  const { stdout } = await execFileAsync(
    process.execPath,
    [
      SCRIPT_PATH,
      '--issue-json',
      issuePayload,
      '--shadow',
      '--json',
      '--endpoint',
      endpoint,
      '--telemetry-out',
      telemetryOut,
    ],
    {
      env: { ...process.env, [TYPESAFE_API_KEY_ENV]: TEST_STUB_CRED },
      shell: false,
      windowsHide: true,
    }
  );

  assert.equal(receivedAuth, `Bearer ${TEST_STUB_CRED}`);
  assert.equal(receivedBody.model, DEFAULT_JEV_MODEL);
  const parsed = JSON.parse(stdout);
  assert.equal(parsed.selectedModel, MODEL_NEON_HIGH);
  assert.equal(parsed.jevModel, MODEL_PRO_ORCHESTRATOR);
  assert.equal(parsed.wouldChange, true);
  assert.equal(parsed.jevTokens, 485);

  const telemetryRecord = JSON.parse(fs.readFileSync(telemetryOut, 'utf8').trim());
  assert.equal(telemetryRecord.issue, 1120);
  assert.equal(telemetryRecord.jevModel, MODEL_PRO_ORCHESTRATOR);
  assert.equal(telemetryRecord.jevTokens, 485);
});
