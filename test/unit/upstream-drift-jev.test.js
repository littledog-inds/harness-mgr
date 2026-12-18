import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import {
  DRIFT_JEV_MODE_ENV,
  DRIFT_JEV_MODES,
  DRIFT_JEV_QUESTIONS,
  JEV_ENDPOINT,
  JEV_MAX_RELEASE_NOTES_CHARS,
  JEV_MAX_RESPONSE_BYTES,
  JEV_MIN_CONFIDENCE,
  JEV_MODEL,
  JEV_SUPPRESS_CONFIDENCE,
  JEV_TIMEOUT_MS,
  RELEASE_NOTES_FINDING_KIND,
  RELEASE_RELEVANCE_LABELS,
  TYPESAFE_API_KEY_ENV,
  applyReleaseRelevanceFilter,
  buildDriftJevRequest,
  classifyReleaseNotes,
  createHttp,
  evaluateRelevanceDecision,
  parseDriftJevMode,
  parseDriftJevResponse,
  resolveDriftJevMode,
  runChecks,
  summarizeReleaseNotes,
} from '../../scripts/lib/upstream-drift.mjs';
import { ISSUE_MARKER, formatIssueBody, syncIssue } from '../../scripts/lib/upstream-drift-issue.mjs';
import { main } from '../../scripts/qa-upstream-drift.mjs';

const TEST_API_KEY = 'ts_fixture_key_1123_example_only';
const json = (body, { status = 200, headers = {} } = {}) => new Response(JSON.stringify(body), { status, headers });
const noSleep = async () => {};

// Realistic fixture upstream changelogs covering breaking CLI, config/auth path, new binary/pkg manager, and irrelevant UI/docs.
const FIXTURE_CHANGELOGS = Object.freeze({
  breakingCli: {
    subject: 'acme/agent-cli',
    ids: ['acme-agent'],
    kind: RELEASE_NOTES_FINDING_KIND,
    tag: 'v3.0.0',
    releaseName: 'v3.0.0 — CLI Breaking Changes',
    detail: 'New upstream release v3.0.0',
    releaseNotes: [
      '## Breaking Changes',
      '- Removed deprecated `--legacy-json` and `-y` CLI flags; use `--output json` and `--yes`.',
      '- Installer script moved from `https://acme.example/install.sh` to `https://get.acme.example/v3/install.sh`.',
      '- Exit code for authentication failure changed from `1` to `3`.',
    ].join('\n'),
  },
  configPath: {
    subject: 'acme/coder-cli',
    ids: ['acme-coder'],
    kind: RELEASE_NOTES_FINDING_KIND,
    tag: 'v2.4.0',
    releaseName: 'v2.4.0 — XDG Config & Auth Migration',
    detail: 'New upstream release v2.4.0',
    releaseNotes: [
      '## Config and Auth Changes',
      '- Migrated user settings from `~/.acme-coder.json` to `~/.config/acme-coder/settings.toml`.',
      '- MCP servers now load from `~/.config/acme-coder/mcp.json` instead of `~/.acme/mcp.json`.',
      '- OAuth token cache moved to `$XDG_STATE_HOME/acme-coder/credentials.json` with 0600 permissions.',
    ].join('\n'),
  },
  newPkgManager: {
    subject: 'acme/agent-tui',
    ids: ['acme-tui'],
    kind: RELEASE_NOTES_FINDING_KIND,
    tag: 'v1.8.0',
    releaseName: 'v1.8.0 — Homebrew & Winget Distribution',
    detail: 'New upstream release v1.8.0',
    releaseNotes: [
      '## Packaging',
      '- Published official Homebrew cask `acme-tui` and Windows Winget package `Acme.AgentTui`.',
      '- Renamed primary binary from `acme-agent-old` to `acme-tui`.',
    ].join('\n'),
  },
  irrelevantUiDocs: {
    subject: 'acme/chat-cli',
    ids: ['acme-chat'],
    kind: RELEASE_NOTES_FINDING_KIND,
    tag: 'v1.12.3',
    releaseName: 'v1.12.3 — Docs and Theme Polish',
    detail: 'New upstream release v1.12.3',
    releaseNotes: [
      '## Highlights',
      '- Refreshed README screenshots and fixed three typos in the contributing guide.',
      '- Added a subtle animation to the dark-mode status bar spinner.',
      '- Updated internal syntax-highlighting color tokens for markdown code blocks.',
    ].join('\n'),
  },
});

/** Build a valid Jev System One Choice (+ optional companion Noul) response payload. */
function makeJevBody(label, confidence, { affectsIntegration = null, model = JEV_MODEL } = {}) {
  const rest = Number(((1 - confidence) / (RELEASE_RELEVANCE_LABELS.length - 1)).toFixed(6));
  /** @type {Record<string, number>} */
  const probabilities = {};
  for (const l of RELEASE_RELEVANCE_LABELS) probabilities[l] = l === label ? confidence : rest;
  /** @type {Record<string, any>} */
  const answers = {
    release_relevance: {
      type: 'choice',
      choice: label,
      probabilities,
    },
  };
  if (affectsIntegration !== null) {
    answers.affects_harness_integration = { type: 'noul', noul: affectsIntegration };
  }
  return {
    model,
    answers,
    usage: { input_tokens: 180, output_tokens: 8 },
  };
}

test('#1123 constants and HM_DRIFT_JEV_MODE parsing match specification', () => {
  assert.equal(JEV_ENDPOINT, 'https://api.typesafe.ai/v1/systemone');
  assert.equal(JEV_MODEL, 'jev-1.14.0');
  assert.equal(JEV_TIMEOUT_MS, 10_000);
  assert.equal(JEV_MIN_CONFIDENCE, 0.8);
  assert.equal(JEV_SUPPRESS_CONFIDENCE, 0.85);
  assert.equal(DRIFT_JEV_MODE_ENV, 'HM_DRIFT_JEV_MODE');
  assert.equal(TYPESAFE_API_KEY_ENV, 'TYPESAFE_API_KEY');
  assert.deepEqual(DRIFT_JEV_MODES, ['off', 'shadow', 'filter']);
  assert.deepEqual(RELEASE_RELEVANCE_LABELS, [
    'cli_flag_or_install_breaking',
    'config_or_auth_path_change',
    'new_binary_or_pkg_manager',
    'irrelevant_feature_or_docs',
  ]);
  assert.equal(DRIFT_JEV_QUESTIONS.release_relevance.type, 'choice');
  assert.deepEqual(Object.keys(DRIFT_JEV_QUESTIONS.release_relevance.criteria), RELEASE_RELEVANCE_LABELS);

  assert.equal(parseDriftJevMode(undefined), 'off');
  assert.equal(parseDriftJevMode(''), 'off');
  assert.equal(parseDriftJevMode('off'), 'off');
  assert.equal(parseDriftJevMode(' SHADOW '), 'shadow');
  assert.equal(parseDriftJevMode('Filter'), 'filter');
  assert.equal(parseDriftJevMode('invalid-mode'), 'off');
  assert.equal(resolveDriftJevMode({}), 'off');
  assert.equal(resolveDriftJevMode({ HM_DRIFT_JEV_MODE: 'shadow' }), 'shadow');
  assert.equal(resolveDriftJevMode({ HM_DRIFT_JEV_MODE: 'filter' }), 'filter');
});

test('#1123 summarizeReleaseNotes bounds and redacts secrets, tokens, ANSI escapes, and cross-OS home paths', () => {
  const raw = [
    '\x1b[31mBREAKING\x1b[0m: auth header Bearer secret.jwt.token_value',
    `TYPESAFE_API_KEY=${TEST_API_KEY}`,
    'GitHub token ghp_1234567890abcdef1234567890',
    'macOS path /Users/alice_dev/.config/tool.json',
    'Linux path /home/bob_dev/.tool/auth.json',
    'Windows path C:\\Users\\carol_dev\\AppData\\Roaming\\tool\\config.toml',
    'Host example-workstation-99 user alice_dev',
  ].join('\r\n');

  const summary = summarizeReleaseNotes(raw, {
    maxChars: 500,
    secrets: [TEST_API_KEY],
    user: 'alice_dev',
    host: 'example-workstation-99',
  });
  assert.equal(summary.truncated, false);
  assert.ok(!summary.text.includes('\x1b['), 'ANSI escapes stripped');
  assert.ok(!summary.text.includes('secret.jwt.token_value'), 'Bearer token redacted');
  assert.ok(!summary.text.includes(TEST_API_KEY), 'TYPESAFE_API_KEY redacted');
  assert.ok(!summary.text.includes('ghp_1234567890abcdef1234567890'), 'GitHub PAT redacted');
  assert.ok(!summary.text.includes('/Users/alice_dev'), 'macOS home redacted');
  assert.ok(!summary.text.includes('/home/bob_dev'), 'Linux home redacted');
  assert.ok(!summary.text.includes('C:\\Users\\carol_dev'), 'Windows home redacted');
  assert.ok(!summary.text.includes('example-workstation-99'), 'hostname redacted');

  const huge = 'Change line '.repeat(2_000);
  const bounded = summarizeReleaseNotes(huge, { maxChars: 200 });
  assert.equal(bounded.truncated, true);
  assert.ok(bounded.text.length <= 200);
  assert.ok(bounded.text.endsWith('…'));

  const defaultBounded = summarizeReleaseNotes('x'.repeat(JEV_MAX_RELEASE_NOTES_CHARS + 500));
  assert.equal(defaultBounded.truncated, true);
  assert.equal(defaultBounded.text.length, JEV_MAX_RELEASE_NOTES_CHARS);

  const built = buildDriftJevRequest(FIXTURE_CHANGELOGS.breakingCli, { secrets: [TEST_API_KEY] });
  assert.equal(built.request.model, 'jev-1.14.0');
  assert.equal(built.request.state.subject, 'acme/agent-cli');
  assert.equal(built.request.state.release_tag, 'v3.0.0');
  assert.match(built.request.state.release_notes, /--legacy-json/);
});

test('#1123 parseDriftJevResponse validates Choice and optional companion Noul strictly', () => {
  const valid = parseDriftJevResponse(makeJevBody('cli_flag_or_install_breaking', 0.93, { affectsIntegration: 0.91 }));
  assert.ok(valid);
  assert.equal(valid.label, 'cli_flag_or_install_breaking');
  assert.equal(valid.confidence, 0.93);
  assert.equal(valid.affectsIntegration, 0.91);
  assert.equal(valid.inputTokens, 180);
  assert.equal(valid.outputTokens, 8);

  const validChoiceOnly = parseDriftJevResponse(makeJevBody('irrelevant_feature_or_docs', 0.89));
  assert.ok(validChoiceOnly);
  assert.equal(validChoiceOnly.affectsIntegration, null);

  // Invalid shapes rejected
  assert.equal(parseDriftJevResponse(null), null);
  assert.equal(parseDriftJevResponse({ answers: {} }), null);
  assert.equal(parseDriftJevResponse({ answers: { release_relevance: { type: 'choice', choice: 'unknown_label', probabilities: { unknown_label: 0.9 } } } }), null);
  assert.equal(parseDriftJevResponse({ answers: { release_relevance: { type: 'choice', choice: 'irrelevant_feature_or_docs', probabilities: { irrelevant_feature_or_docs: 1.5 } } } }), null);
  assert.equal(parseDriftJevResponse({ answers: { release_relevance: { type: 'choice', choice: 'irrelevant_feature_or_docs', probabilities: {} } } }), null);
  // Contradictory probability distributions rejected (sum out of bounds or choice not top probability)
  assert.equal(parseDriftJevResponse({
    model: JEV_MODEL,
    answers: {
      release_relevance: {
        type: 'choice',
        choice: 'irrelevant_feature_or_docs',
        probabilities: {
          cli_flag_or_install_breaking: 0.99,
          config_or_auth_path_change: 0.0,
          new_binary_or_pkg_manager: 0.0,
          irrelevant_feature_or_docs: 0.99,
        },
      },
    },
  }), null);
  assert.equal(parseDriftJevResponse({
    model: JEV_MODEL,
    answers: {
      release_relevance: {
        type: 'choice',
        choice: 'irrelevant_feature_or_docs',
        probabilities: {
          cli_flag_or_install_breaking: 0.60,
          config_or_auth_path_change: 0.05,
          new_binary_or_pkg_manager: 0.05,
          irrelevant_feature_or_docs: 0.30,
        },
      },
    },
  }), null);
  assert.equal(parseDriftJevResponse({
    answers: {
      release_relevance: { type: 'choice', choice: 'irrelevant_feature_or_docs', probabilities: { irrelevant_feature_or_docs: 0.9 } },
      affects_harness_integration: { type: 'noul', noul: 'not-a-number' },
    },
  }), null);
});

test('#1123 truncated release notes, contradictory probabilities, and duplicate GitHub target kinds fail open and dedupe cleanly', async () => {
  // 1. Truncated notes never suppress even with high-confidence irrelevant classification
  const hugeDocsThenBreaking = `${'Updated README formatting and typo fixes.\n'.repeat(400)}\nBREAKING: Removed --legacy flag.`;
  const truncRes = await classifyReleaseNotes(
    { ...FIXTURE_CHANGELOGS.irrelevantUiDocs, releaseNotes: hugeDocsThenBreaking },
    {
      mode: 'filter',
      apiKey: TEST_API_KEY,
      maxChars: 500,
      fetchImpl: async () => json(makeJevBody('irrelevant_feature_or_docs', 0.98, { affectsIntegration: 0.02 })),
    },
  );
  assert.equal(truncRes.notesTruncated, true);
  assert.equal(truncRes.relevant, true);
  assert.equal(truncRes.suppressed, false);
  assert.equal(truncRes.failOpen, true);
  assert.equal(truncRes.reason, 'truncated_notes_fail_open');

  // 2. Contradictory probability distribution fails open to relevant
  const contraRes = await classifyReleaseNotes(FIXTURE_CHANGELOGS.irrelevantUiDocs, {
    mode: 'filter',
    apiKey: TEST_API_KEY,
    fetchImpl: async () => json({
      model: JEV_MODEL,
      answers: {
        release_relevance: {
          type: 'choice',
          choice: 'irrelevant_feature_or_docs',
          probabilities: {
            cli_flag_or_install_breaking: 0.99,
            config_or_auth_path_change: 0.0,
            new_binary_or_pkg_manager: 0.0,
            irrelevant_feature_or_docs: 0.99,
          },
        },
      },
    }),
  });
  assert.equal(contraRes.status, 'error');
  assert.equal(contraRes.reason, 'invalid_schema');
  assert.equal(contraRes.relevant, true);
  assert.equal(contraRes.suppressed, false);

  // 3. Duplicate repo across github-release and github-repo targets classifies once and merges catalog IDs
  let jevCalls = 0;
  const dupFetch = async (input) => {
    const u = new URL(input);
    if (u.host === 'api.typesafe.ai') {
      jevCalls++;
      return json(makeJevBody('cli_flag_or_install_breaking', 0.95, { affectsIntegration: 0.92 }));
    }
    if (u.pathname.toLowerCase().endsWith('/repos/acme/shared-cli')) {
      return json({ full_name: 'acme/shared-cli', default_branch: 'main', archived: false });
    }
    if (u.pathname.toLowerCase().endsWith('/repos/acme/shared-cli/releases/latest')) {
      return json({ tag_name: 'v4.0.0', name: 'v4.0.0', body: FIXTURE_CHANGELOGS.breakingCli.releaseNotes });
    }
    return json({}, { status: 404 });
  };
  const hDup = createHttp({ fetchImpl: dupFetch, delayMs: 0, sleepFn: noSleep });
  const dupRes = await runChecks({
    targets: [
      { kind: 'github-release', subject: 'acme/shared-cli', ids: ['util-a'], expectVersion: true, selectors: [] },
      { kind: 'github-repo', subject: 'Acme/Shared-CLI', ids: ['harness-b'], expectVersion: false, selectors: [] },
    ],
    http: hDup,
    nodeDist: false,
    jevMode: 'filter',
    typesafeApiKey: TEST_API_KEY,
    fetchImpl: dupFetch,
  });
  assert.equal(jevCalls, 1, 'same repo+tag classified only once across target kinds');
  assert.equal(dupRes.releaseRelevance.length, 1);
  assert.deepEqual(dupRes.releaseRelevance[0].ids, ['util-a', 'harness-b']);
  assert.equal(dupRes.findings.filter((f) => f.kind === RELEASE_NOTES_FINDING_KIND).length, 1);
  assert.deepEqual(dupRes.findings[0].ids, ['util-a', 'harness-b']);
});

test('#1123 evaluateRelevanceDecision enforces shadow, filter (>=0.85), uncertain (<0.8), hard-drift, and companion-noul invariants', () => {
  // Breaking CLI / config / pkg manager are never suppressed in shadow or filter
  for (const label of ['cli_flag_or_install_breaking', 'config_or_auth_path_change', 'new_binary_or_pkg_manager']) {
    for (const mode of /** @type {const} */ (['shadow', 'filter'])) {
      const d = evaluateRelevanceDecision({ status: 'ok', label, confidence: 0.95 }, { mode });
      assert.equal(d.relevant, true, `${label} in ${mode}`);
      assert.equal(d.suppressed, false, `${label} in ${mode}`);
      assert.equal(d.wouldSuppress, false);
    }
  }

  // Irrelevant at >=0.85: shadow records wouldSuppress without suppressing; filter suppresses
  const shadowIrr = evaluateRelevanceDecision({ status: 'ok', label: 'irrelevant_feature_or_docs', confidence: 0.85, affectsIntegration: 0.1 }, { mode: 'shadow' });
  assert.equal(shadowIrr.relevant, false);
  assert.equal(shadowIrr.suppressed, false);
  assert.equal(shadowIrr.wouldSuppress, true);
  assert.equal(shadowIrr.reason, 'shadow_irrelevant');

  const filterIrr = evaluateRelevanceDecision({ status: 'ok', label: 'irrelevant_feature_or_docs', confidence: 0.85, affectsIntegration: 0.1 }, { mode: 'filter' });
  assert.equal(filterIrr.relevant, false);
  assert.equal(filterIrr.suppressed, true);
  assert.equal(filterIrr.wouldSuppress, true);
  assert.equal(filterIrr.reason, 'filtered_irrelevant');

  // Uncertain (<0.8) and borderline (0.80..0.84) fail open to relevant even in filter mode
  const uncertain = evaluateRelevanceDecision({ status: 'ok', label: 'irrelevant_feature_or_docs', confidence: 0.79, affectsIntegration: 0.1 }, { mode: 'filter' });
  assert.equal(uncertain.relevant, true);
  assert.equal(uncertain.suppressed, false);
  assert.equal(uncertain.failOpen, true);
  assert.equal(uncertain.reason, 'uncertain_confidence_fail_open');

  const borderline = evaluateRelevanceDecision({ status: 'ok', label: 'irrelevant_feature_or_docs', confidence: 0.84, affectsIntegration: 0.1 }, { mode: 'filter' });
  assert.equal(borderline.relevant, true);
  assert.equal(borderline.suppressed, false);
  assert.equal(borderline.failOpen, true);
  assert.equal(borderline.reason, 'below_suppress_threshold');

  // Companion noul disagreement fails open even when choice confidence >= 0.85
  const disagree = evaluateRelevanceDecision({ status: 'ok', label: 'irrelevant_feature_or_docs', confidence: 0.92, affectsIntegration: 0.65 }, { mode: 'filter' });
  assert.equal(disagree.relevant, true);
  assert.equal(disagree.suppressed, false);
  assert.equal(disagree.failOpen, true);
  assert.equal(disagree.reason, 'companion_noul_relevant_fail_open');

  // Hard structural drift is never suppressed even with high-confidence irrelevant release notes
  const hard = evaluateRelevanceDecision({ status: 'ok', label: 'irrelevant_feature_or_docs', confidence: 0.99 }, { mode: 'filter', isHardDrift: true });
  assert.equal(hard.relevant, true);
  assert.equal(hard.suppressed, false);
  assert.equal(hard.reason, 'hard_drift_never_suppressed');
});

test('#1123 classifyReleaseNotes posts to api.typesafe.ai with jev-1.14.0 and classifies fixture changelogs', async () => {
  const seen = [];
  const fetchImpl = async (url, init = {}) => {
    const body = JSON.parse(init.body);
    seen.push({ url, method: init.method, auth: init.headers?.authorization, redirect: init.redirect, body });
    const subject = body.state.subject;
    if (subject === 'acme/agent-cli') return json(makeJevBody('cli_flag_or_install_breaking', 0.96, { affectsIntegration: 0.94 }));
    if (subject === 'acme/coder-cli') return json(makeJevBody('config_or_auth_path_change', 0.91, { affectsIntegration: 0.88 }));
    if (subject === 'acme/agent-tui') return json(makeJevBody('new_binary_or_pkg_manager', 0.89, { affectsIntegration: 0.82 }));
    return json(makeJevBody('irrelevant_feature_or_docs', 0.94, { affectsIntegration: 0.06 }));
  };

  const cCli = await classifyReleaseNotes(FIXTURE_CHANGELOGS.breakingCli, { mode: 'filter', apiKey: TEST_API_KEY, fetchImpl });
  const cCfg = await classifyReleaseNotes(FIXTURE_CHANGELOGS.configPath, { mode: 'filter', apiKey: TEST_API_KEY, fetchImpl });
  const cPkg = await classifyReleaseNotes(FIXTURE_CHANGELOGS.newPkgManager, { mode: 'filter', apiKey: TEST_API_KEY, fetchImpl });
  const cIrrShadow = await classifyReleaseNotes(FIXTURE_CHANGELOGS.irrelevantUiDocs, { mode: 'shadow', apiKey: TEST_API_KEY, fetchImpl });
  const cIrrFilter = await classifyReleaseNotes(FIXTURE_CHANGELOGS.irrelevantUiDocs, { mode: 'filter', apiKey: TEST_API_KEY, fetchImpl });

  assert.equal(seen.length, 5);
  for (const call of seen) {
    assert.equal(call.url, 'https://api.typesafe.ai/v1/systemone');
    assert.equal(call.method, 'POST');
    assert.equal(call.auth, `Bearer ${TEST_API_KEY}`);
    assert.equal(call.redirect, 'error');
    assert.equal(call.body.model, 'jev-1.14.0');
  }

  assert.equal(cCli.label, 'cli_flag_or_install_breaking');
  assert.equal(cCli.confidence, 0.96);
  assert.equal(cCli.relevant, true);
  assert.equal(cCli.suppressed, false);

  assert.equal(cCfg.label, 'config_or_auth_path_change');
  assert.equal(cCfg.confidence, 0.91);
  assert.equal(cCfg.relevant, true);
  assert.equal(cCfg.suppressed, false);

  assert.equal(cPkg.label, 'new_binary_or_pkg_manager');
  assert.equal(cPkg.relevant, true);
  assert.equal(cPkg.suppressed, false);

  assert.equal(cIrrShadow.label, 'irrelevant_feature_or_docs');
  assert.equal(cIrrShadow.confidence, 0.94);
  assert.equal(cIrrShadow.suppressed, false);
  assert.equal(cIrrShadow.wouldSuppress, true);

  assert.equal(cIrrFilter.label, 'irrelevant_feature_or_docs');
  assert.equal(cIrrFilter.confidence, 0.94);
  assert.equal(cIrrFilter.suppressed, true);
});

test('#1123 classifyReleaseNotes fails open on missing key, timeout, network error, HTTP error, bad JSON, oversized response, and invalid endpoint', async () => {
  let called = 0;
  const noKey = await classifyReleaseNotes(FIXTURE_CHANGELOGS.irrelevantUiDocs, {
    mode: 'filter',
    apiKey: '   ',
    fetchImpl: async () => { called++; return json(makeJevBody('irrelevant_feature_or_docs', 0.99)); },
  });
  assert.equal(called, 0);
  assert.equal(noKey.status, 'skipped');
  assert.equal(noKey.reason, 'no_api_key');
  assert.equal(noKey.relevant, true);
  assert.equal(noKey.suppressed, false);
  assert.equal(noKey.failOpen, true);

  // Timeout with AbortSignal-respecting fetch
  const abortTimeout = await classifyReleaseNotes(FIXTURE_CHANGELOGS.irrelevantUiDocs, {
    mode: 'filter',
    apiKey: TEST_API_KEY,
    timeoutMs: 25,
    fetchImpl: (_url, { signal }) => new Promise((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(Object.assign(new Error('Aborted'), { name: 'AbortError' })));
    }),
  });
  assert.equal(abortTimeout.status, 'error');
  assert.equal(abortTimeout.reason, 'timeout');
  assert.equal(abortTimeout.relevant, true);
  assert.equal(abortTimeout.suppressed, false);
  assert.equal(abortTimeout.failOpen, true);

  // Timeout with hung fetch that ignores AbortSignal
  const hungTimeout = await classifyReleaseNotes(FIXTURE_CHANGELOGS.irrelevantUiDocs, {
    mode: 'filter',
    apiKey: TEST_API_KEY,
    timeoutMs: 25,
    fetchImpl: () => new Promise(() => {}),
  });
  assert.equal(hungTimeout.status, 'error');
  assert.equal(hungTimeout.reason, 'timeout');
  assert.equal(hungTimeout.relevant, true);
  assert.equal(hungTimeout.suppressed, false);

  // Network error
  const netErr = await classifyReleaseNotes(FIXTURE_CHANGELOGS.irrelevantUiDocs, {
    mode: 'filter',
    apiKey: TEST_API_KEY,
    fetchImpl: async () => { throw Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }); },
  });
  assert.equal(netErr.status, 'error');
  assert.equal(netErr.reason, 'network_error');
  assert.equal(netErr.relevant, true);
  assert.equal(netErr.suppressed, false);

  // HTTP 500 & 429
  const http500 = await classifyReleaseNotes(FIXTURE_CHANGELOGS.irrelevantUiDocs, {
    mode: 'filter',
    apiKey: TEST_API_KEY,
    fetchImpl: async () => json({ error: 'boom' }, { status: 500 }),
  });
  assert.equal(http500.reason, 'http_500');
  assert.equal(http500.relevant, true);
  assert.equal(http500.suppressed, false);

  // Malformed JSON
  const badJson = await classifyReleaseNotes(FIXTURE_CHANGELOGS.irrelevantUiDocs, {
    mode: 'filter',
    apiKey: TEST_API_KEY,
    fetchImpl: async () => new Response('{truncated', { status: 200 }),
  });
  assert.equal(badJson.reason, 'malformed_json');
  assert.equal(badJson.relevant, true);
  assert.equal(badJson.suppressed, false);

  // Invalid schema
  const badSchema = await classifyReleaseNotes(FIXTURE_CHANGELOGS.irrelevantUiDocs, {
    mode: 'filter',
    apiKey: TEST_API_KEY,
    fetchImpl: async () => json({ model: 'jev-1.14.0', answers: { release_relevance: { type: 'choice', choice: 'bogus', probabilities: {} } } }),
  });
  assert.equal(badSchema.reason, 'invalid_schema');
  assert.equal(badSchema.relevant, true);
  assert.equal(badSchema.suppressed, false);

  // Oversized response
  const hugeRes = await classifyReleaseNotes(FIXTURE_CHANGELOGS.irrelevantUiDocs, {
    mode: 'filter',
    apiKey: TEST_API_KEY,
    fetchImpl: async () => new Response('a'.repeat(JEV_MAX_RESPONSE_BYTES + 1024), { status: 200 }),
  });
  assert.equal(hugeRes.reason, 'response_too_large');
  assert.equal(hugeRes.relevant, true);
  assert.equal(hugeRes.suppressed, false);

  // Non-HTTPS endpoint rejected safely without calling fetch
  const badEndpoint = await classifyReleaseNotes(FIXTURE_CHANGELOGS.irrelevantUiDocs, {
    mode: 'filter',
    apiKey: TEST_API_KEY,
    endpoint: 'http://api.typesafe.ai/v1/systemone',
    fetchImpl: async () => { throw new Error('must not be called'); },
  });
  assert.equal(badEndpoint.reason, 'invalid_endpoint');
  assert.equal(badEndpoint.relevant, true);
  assert.equal(badEndpoint.suppressed, false);
});

test('#1123 applyReleaseRelevanceFilter keeps all in shadow mode, suppresses only high-confidence irrelevant release entries in filter mode, and never suppresses hard drift', async () => {
  const entries = [
    FIXTURE_CHANGELOGS.breakingCli,
    FIXTURE_CHANGELOGS.configPath,
    FIXTURE_CHANGELOGS.irrelevantUiDocs,
    {
      kind: 'github-moved',
      subject: 'acme/moved-repo',
      ids: ['acme-moved'],
      detail: 'Repository moved to `neworg/moved-repo`',
      tag: 'v1.0.1',
      releaseNotes: 'Docs typo fix only.',
    },
  ];

  const fetchImpl = async (_url, init) => {
    const body = JSON.parse(init.body);
    if (body.state.subject === 'acme/agent-cli') return json(makeJevBody('cli_flag_or_install_breaking', 0.95, { affectsIntegration: 0.93 }));
    if (body.state.subject === 'acme/coder-cli') return json(makeJevBody('config_or_auth_path_change', 0.90, { affectsIntegration: 0.87 }));
    return json(makeJevBody('irrelevant_feature_or_docs', 0.93, { affectsIntegration: 0.05 }));
  };

  // off mode: untouched, no Jev calls
  let offCalls = 0;
  const offRes = await applyReleaseRelevanceFilter(entries, {
    mode: 'off',
    apiKey: TEST_API_KEY,
    fetchImpl: async () => { offCalls++; return json({}); },
  });
  assert.equal(offCalls, 0);
  assert.equal(offRes.kept.length, 4);
  assert.equal(offRes.suppressed.length, 0);

  // shadow mode: every entry kept, relevance attached, nothing suppressed
  const shadowRes = await applyReleaseRelevanceFilter(entries, { mode: 'shadow', apiKey: TEST_API_KEY, fetchImpl });
  assert.equal(shadowRes.kept.length, 4);
  assert.equal(shadowRes.suppressed.length, 0);
  assert.equal(shadowRes.summary.evaluated, 4);
  assert.equal(shadowRes.summary.suppressed, 0);
  assert.equal(shadowRes.summary.wouldSuppress, 1);
  const shadowIrr = shadowRes.kept.find((e) => e.subject === 'acme/chat-cli');
  assert.equal(shadowIrr.relevance.label, 'irrelevant_feature_or_docs');
  assert.equal(shadowIrr.relevance.confidence, 0.93);
  assert.equal(shadowIrr.relevance.suppressed, false);
  assert.equal(shadowIrr.relevance.wouldSuppress, true);

  // filter mode: only high-confidence irrelevant release-notes suppressed; breaking CLI, config path, and hard github-moved kept
  const filterRes = await applyReleaseRelevanceFilter(entries, { mode: 'filter', apiKey: TEST_API_KEY, fetchImpl });
  assert.deepEqual(filterRes.kept.map((e) => e.subject), ['acme/agent-cli', 'acme/coder-cli', 'acme/moved-repo']);
  assert.deepEqual(filterRes.suppressed.map((e) => e.subject), ['acme/chat-cli']);
  assert.equal(filterRes.summary.suppressed, 1);

  // Verify syncIssue in shadow mode vs filter mode on release-notes-only batch
  const issueCalls = [];
  const ghFetch = async (input, init = {}) => {
    const u = new URL(input);
    const method = init.method || 'GET';
    issueCalls.push({ method, path: u.pathname, body: init.body ? JSON.parse(init.body) : undefined });
    if (method === 'GET') return json([]);
    if (method === 'POST' && u.pathname.endsWith('/issues')) return json({ number: 501 });
    return json({});
  };
  const ghEnv = { GITHUB_TOKEN: 'gh-test-tok', GITHUB_REPOSITORY: 'octo/repo', GITHUB_API_URL: 'https://api.github.test' };

  // Irrelevant-only release in shadow mode STILL files issue with label + confidence
  const irrShadow = await applyReleaseRelevanceFilter([FIXTURE_CHANGELOGS.irrelevantUiDocs], { mode: 'shadow', apiKey: TEST_API_KEY, fetchImpl });
  const rShadow = await syncIssue({
    result: { findings: irrShadow.kept, inconclusive: [], checked: 1, jev: irrShadow.summary, releaseRelevance: irrShadow.releaseRelevance, suppressedFindings: irrShadow.suppressed },
    env: ghEnv,
    fetchImpl: ghFetch,
  });
  assert.deepEqual(rShadow, { action: 'created', number: 501 });
  const createdBody = issueCalls.find((c) => c.method === 'POST').body.body;
  assert.ok(createdBody.includes(ISSUE_MARKER));
  assert.match(createdBody, /irrelevant_feature_or_docs/);
  assert.match(createdBody, /0\.93/);
  assert.match(createdBody, /shadow/);
  assert.ok(!createdBody.includes(TEST_API_KEY), 'API key never leaks to issue body');
  assert.ok(!createdBody.includes('dark-mode status bar spinner'), 'raw upstream release text stays out of public issue');

  // Irrelevant-only release in filter mode suppresses filing completely
  const irrFilter = await applyReleaseRelevanceFilter([FIXTURE_CHANGELOGS.irrelevantUiDocs], { mode: 'filter', apiKey: TEST_API_KEY, fetchImpl });
  const rFilter = await syncIssue({
    result: { findings: irrFilter.kept, inconclusive: [], checked: 1, jev: irrFilter.summary, releaseRelevance: irrFilter.releaseRelevance, suppressedFindings: irrFilter.suppressed },
    env: ghEnv,
    fetchImpl: ghFetch,
  });
  assert.deepEqual(rFilter, { action: 'none' });
});

test('#1123 runChecks and qa-upstream-drift main emit structured JSON and issue bodies in shadow/filter modes, and do nothing extra in default off mode', async () => {
  const routes = {
    'api.github.com/repos/acme/agent-cli': { full_name: 'acme/agent-cli', default_branch: 'main', archived: false },
    'api.github.com/repos/acme/agent-cli/releases/latest': {
      tag_name: 'v3.0.0',
      name: FIXTURE_CHANGELOGS.breakingCli.releaseName,
      body: FIXTURE_CHANGELOGS.breakingCli.releaseNotes,
    },
    'api.github.com/repos/acme/coder-cli': { full_name: 'acme/coder-cli', default_branch: 'main', archived: false },
    'api.github.com/repos/acme/coder-cli/releases/latest': {
      tag_name: 'v2.4.0',
      name: FIXTURE_CHANGELOGS.configPath.releaseName,
      body: FIXTURE_CHANGELOGS.configPath.releaseNotes,
    },
    'api.github.com/repos/acme/chat-cli': { full_name: 'acme/chat-cli', default_branch: 'main', archived: false },
    'api.github.com/repos/acme/chat-cli/releases/latest': {
      tag_name: 'v1.12.3',
      name: FIXTURE_CHANGELOGS.irrelevantUiDocs.releaseName,
      body: FIXTURE_CHANGELOGS.irrelevantUiDocs.releaseNotes,
    },
    'api.github.com/repos/acme/dead-cli': [404, {}],
  };

  const makeFetch = () => {
    const calls = [];
    const fetchImpl = async (input, init = {}) => {
      const u = new URL(input);
      calls.push({ url: u.href, method: init.method || 'GET', auth: init.headers?.authorization });
      if (u.host === 'api.typesafe.ai') {
        const body = JSON.parse(init.body);
        if (body.state.subject === 'acme/agent-cli') return json(makeJevBody('cli_flag_or_install_breaking', 0.95, { affectsIntegration: 0.92 }));
        if (body.state.subject === 'acme/coder-cli') return json(makeJevBody('config_or_auth_path_change', 0.90, { affectsIntegration: 0.87 }));
        return json(makeJevBody('irrelevant_feature_or_docs', 0.94, { affectsIntegration: 0.04 }));
      }
      if (u.host === 'api.github.test') {
        if ((init.method || 'GET') === 'GET') return json([]);
        if (init.method === 'POST' && u.pathname.endsWith('/issues')) return json({ number: 777 });
        return json({});
      }
      const hit = routes[`${u.host}${decodeURIComponent(u.pathname)}`];
      if (hit === undefined) return json({}, { status: 404 });
      return Array.isArray(hit) ? json(hit[1], { status: hit[0] }) : json(hit);
    };
    return { fetchImpl, calls };
  };

  const targets = [
    { kind: 'github-release', subject: 'acme/agent-cli', ids: ['acme-agent'], expectVersion: true, selectors: [] },
    { kind: 'github-repo', subject: 'acme/coder-cli', ids: ['acme-coder'], expectVersion: false, selectors: [] },
    { kind: 'github-release', subject: 'acme/chat-cli', ids: ['acme-chat'], expectVersion: true, selectors: [] },
  ];

  // Default off mode: zero calls to api.typesafe.ai and no extra /releases/latest call for github-repo
  const fOff = makeFetch();
  const hOff = createHttp({ fetchImpl: fOff.fetchImpl, delayMs: 0, sleepFn: noSleep });
  const offRes = await runChecks({ targets, http: hOff, nodeDist: false });
  assert.equal(offRes.jev, undefined);
  assert.equal(offRes.releaseRelevance, undefined);
  assert.ok(!fOff.calls.some((c) => c.url.includes('api.typesafe.ai')));
  assert.ok(!fOff.calls.some((c) => c.url.includes('coder-cli/releases/latest')));

  // Shadow mode via qa-upstream-drift main (--json)
  const fShadow = makeFetch();
  const reg = { apps: [], utilities: [], mcps: [], skills: [], lsps: [], harnesses: [] };
  const harnesses = [
    { id: 'acme-agent', latestSource: { type: 'github', repo: 'acme/agent-cli' }, githubRepo: 'acme/agent-cli' },
    { id: 'acme-coder', latestSource: { type: 'none' }, githubRepo: 'acme/coder-cli' },
    { id: 'acme-chat', latestSource: { type: 'github', repo: 'acme/chat-cli' }, githubRepo: 'acme/chat-cli' },
    { id: 'acme-dead', latestSource: { type: 'none' }, githubRepo: 'acme/dead-cli' },
  ];
  const outLines = [];
  const exitCode = await main(['--json', '--no-node-dist', '--delay-ms', '0'], {
    env: { HM_DRIFT_JEV_MODE: 'shadow', TYPESAFE_API_KEY: TEST_API_KEY },
    fetchImpl: fShadow.fetchImpl,
    out: (s) => outLines.push(s),
    err: () => {},
    registry: reg,
    harnesses,
  });
  assert.equal(exitCode, 1, 'real github-missing drift still exits 1');
  const report = JSON.parse(outLines.join('\n'));
  assert.equal(report.jev.mode, 'shadow');
  assert.equal(report.jev.evaluated, 3);
  assert.equal(report.jev.relevant, 2);
  assert.equal(report.jev.suppressed, 0);
  assert.equal(report.jev.wouldSuppress, 1);
  assert.equal(report.releaseRelevance.length, 3);
  assert.equal(report.findings.filter((f) => f.kind === RELEASE_NOTES_FINDING_KIND).length, 3, 'shadow keeps all release-note findings');
  assert.ok(report.findings.every((f) => f.releaseNotes === undefined), 'raw release notes stripped from report findings');
  assert.ok(!JSON.stringify(report).includes(TEST_API_KEY), 'API key never leaks into JSON report');
  // Verify TYPESAFE_API_KEY never sent to GitHub
  for (const c of fShadow.calls.filter((x) => !x.url.includes('api.typesafe.ai'))) {
    assert.notEqual(c.auth, `Bearer ${TEST_API_KEY}`);
  }

  // Issue body in shadow mode emits all 3 labels + calibrated confidences without suppressing
  const shadowBody = formatIssueBody({
    findings: report.findings,
    carried: [],
    inconclusive: [],
    checked: report.checked,
    releaseRelevance: report.releaseRelevance,
    jev: report.jev,
  });
  assert.match(shadowBody, /### Release-note relevance \(Jev shadow mode\)/);
  assert.match(shadowBody, /`cli_flag_or_install_breaking` \| 0\.95 \| relevant/);
  assert.match(shadowBody, /`config_or_auth_path_change` \| 0\.90 \| relevant/);
  assert.match(shadowBody, /`irrelevant_feature_or_docs` \| 0\.94 \| shadow \(would filter\)/);

  // Filter mode via qa-upstream-drift main (--json): irrelevant release-note finding suppressed, breaking CLI & config path kept
  const fFilter = makeFetch();
  const filterLines = [];
  await main(['--json', '--no-node-dist', '--delay-ms', '0'], {
    env: { HM_DRIFT_JEV_MODE: 'filter', TYPESAFE_API_KEY: TEST_API_KEY },
    fetchImpl: fFilter.fetchImpl,
    out: (s) => filterLines.push(s),
    err: () => {},
    registry: reg,
    harnesses,
  });
  const filterReport = JSON.parse(filterLines.join('\n'));
  assert.equal(filterReport.jev.mode, 'filter');
  assert.equal(filterReport.jev.suppressed, 1);
  assert.deepEqual(
    filterReport.findings.filter((f) => f.kind === RELEASE_NOTES_FINDING_KIND).map((f) => f.subject),
    ['acme/agent-cli', 'acme/coder-cli'],
  );
  assert.deepEqual(filterReport.suppressedFindings.map((f) => f.subject), ['acme/chat-cli']);
  const filterBody = formatIssueBody({
    findings: filterReport.findings,
    carried: [],
    inconclusive: [],
    checked: filterReport.checked,
    releaseRelevance: filterReport.releaseRelevance,
    jev: filterReport.jev,
    suppressedFindings: filterReport.suppressedFindings,
  });
  assert.match(filterBody, /### Release-note relevance \(Jev filter mode\)/);
  assert.match(filterBody, /`cli_flag_or_install_breaking` \| 0\.95 \| relevant/);
  assert.match(filterBody, /`config_or_auth_path_change` \| 0\.90 \| relevant/);
  assert.doesNotMatch(filterBody, /acme\/chat-cli/);
  assert.match(filterBody, /Suppressed 1 high-confidence `irrelevant_feature_or_docs`/);
});

test('#1123 qa-upstream-drift main + --issue with healthy repos files breaking releases, shadows irrelevant releases, and suppresses irrelevant releases in filter mode', async () => {
  const makeEnvFetch = () => {
    const issuePosts = [];
    const fetchImpl = async (input, init = {}) => {
      const u = new URL(input);
      if (u.host === 'api.typesafe.ai') {
        const body = JSON.parse(init.body);
        if (body.state.subject === 'acme/agent-cli') return json(makeJevBody('cli_flag_or_install_breaking', 0.96, { affectsIntegration: 0.93 }));
        return json(makeJevBody('irrelevant_feature_or_docs', 0.95, { affectsIntegration: 0.03 }));
      }
      if (u.host === 'api.github.test') {
        if ((init.method || 'GET') === 'GET') return json([]);
        if (init.method === 'POST' && u.pathname.endsWith('/issues')) {
          const payload = JSON.parse(init.body);
          issuePosts.push(payload);
          return json({ number: 888 });
        }
        return json({});
      }
      if (u.pathname.endsWith('/repos/acme/agent-cli')) return json({ full_name: 'acme/agent-cli', default_branch: 'main', archived: false });
      if (u.pathname.endsWith('/repos/acme/agent-cli/releases/latest')) return json({ tag_name: 'v3.0.0', name: FIXTURE_CHANGELOGS.breakingCli.releaseName, body: FIXTURE_CHANGELOGS.breakingCli.releaseNotes });
      if (u.pathname.endsWith('/repos/acme/chat-cli')) return json({ full_name: 'acme/chat-cli', default_branch: 'main', archived: false });
      if (u.pathname.endsWith('/repos/acme/chat-cli/releases/latest')) return json({ tag_name: 'v1.12.3', name: FIXTURE_CHANGELOGS.irrelevantUiDocs.releaseName, body: FIXTURE_CHANGELOGS.irrelevantUiDocs.releaseNotes });
      if (u.host === 'nodejs.org') return json([{ version: 'v22.12.0', lts: 'Jod' }]);
      return json({}, { status: 404 });
    };
    return { fetchImpl, issuePosts };
  };

  const reg = { apps: [], utilities: [], mcps: [], skills: [], lsps: [], harnesses: [] };
  const baseGh = { GITHUB_TOKEN: 'gh-tok', GITHUB_REPOSITORY: 'octo/repo', GITHUB_API_URL: 'https://api.github.test' };

  // 1. Healthy repo + breaking CLI release in filter mode -> files issue and exits 1
  const fBreak = makeEnvFetch();
  const breakCode = await main(['--issue', '--json', '--delay-ms', '0'], {
    env: { ...baseGh, HM_DRIFT_JEV_MODE: 'filter', TYPESAFE_API_KEY: TEST_API_KEY },
    fetchImpl: fBreak.fetchImpl,
    out: () => {},
    err: () => {},
    registry: reg,
    harnesses: [{ id: 'acme-agent', latestSource: { type: 'github', repo: 'acme/agent-cli' }, githubRepo: 'acme/agent-cli' }],
  });
  assert.equal(breakCode, 1);
  assert.equal(fBreak.issuePosts.length, 1);
  assert.match(fBreak.issuePosts[0].body, /`release-notes` \| acme\/agent-cli/);
  assert.match(fBreak.issuePosts[0].body, /`cli_flag_or_install_breaking` \(0\.96\)/);

  // 2. Healthy repo + irrelevant UI/docs release in shadow mode -> STILL files issue and exits 1
  const fShadow = makeEnvFetch();
  const shadowCode = await main(['--issue', '--json', '--delay-ms', '0'], {
    env: { ...baseGh, HM_DRIFT_JEV_MODE: 'shadow', TYPESAFE_API_KEY: TEST_API_KEY },
    fetchImpl: fShadow.fetchImpl,
    out: () => {},
    err: () => {},
    registry: reg,
    harnesses: [{ id: 'acme-chat', latestSource: { type: 'github', repo: 'acme/chat-cli' }, githubRepo: 'acme/chat-cli' }],
  });
  assert.equal(shadowCode, 1);
  assert.equal(fShadow.issuePosts.length, 1);
  assert.match(fShadow.issuePosts[0].body, /`irrelevant_feature_or_docs` \(0\.95, shadow: would filter\)/);

  // 3. Healthy repo + irrelevant UI/docs release in filter mode -> suppresses finding, creates NO issue, exits 0
  const fFilter = makeEnvFetch();
  const filterCode = await main(['--issue', '--json', '--delay-ms', '0'], {
    env: { ...baseGh, HM_DRIFT_JEV_MODE: 'filter', TYPESAFE_API_KEY: TEST_API_KEY },
    fetchImpl: fFilter.fetchImpl,
    out: () => {},
    err: () => {},
    registry: reg,
    harnesses: [{ id: 'acme-chat', latestSource: { type: 'github', repo: 'acme/chat-cli' }, githubRepo: 'acme/chat-cli' }],
  });
  assert.equal(filterCode, 0);
  assert.equal(fFilter.issuePosts.length, 0);

  // 4. Healthy repo + irrelevant release in filter mode WITHOUT TYPESAFE_API_KEY -> fails open, files issue, exits 1
  const fNoKey = makeEnvFetch();
  const noKeyCode = await main(['--issue', '--json', '--delay-ms', '0'], {
    env: { ...baseGh, HM_DRIFT_JEV_MODE: 'filter' },
    fetchImpl: fNoKey.fetchImpl,
    out: () => {},
    err: () => {},
    registry: reg,
    harnesses: [{ id: 'acme-chat', latestSource: { type: 'github', repo: 'acme/chat-cli' }, githubRepo: 'acme/chat-cli' }],
  });
  assert.equal(noKeyCode, 1);
  assert.equal(fNoKey.issuePosts.length, 1);
  assert.match(fNoKey.issuePosts[0].body, /fail-open \(no_api_key\)/);
});

test('#1123 classifyReleaseNotes cancels unread response bodies on early failures and keeps timeout timer refd until settled', async () => {
  // 1. Non-200 response cancels body and aborts controller
  let non200Cancelled = false;
  let non200Aborted = false;
  const rNon200 = await classifyReleaseNotes(FIXTURE_CHANGELOGS.irrelevantUiDocs, {
    mode: 'filter',
    apiKey: TEST_API_KEY,
    fetchImpl: async (_url, { signal }) => {
      signal.addEventListener('abort', () => { non200Aborted = true; });
      return {
        status: 502,
        headers: new Headers(),
        body: { cancel: async () => { non200Cancelled = true; } },
      };
    },
  });
  assert.equal(rNon200.reason, 'http_502');
  assert.equal(non200Cancelled, true);
  assert.equal(non200Aborted, true);

  // 2. Oversized Content-Length cancels body and aborts controller without draining stream
  let clCancelled = false;
  let clAborted = false;
  const rLargeCl = await classifyReleaseNotes(FIXTURE_CHANGELOGS.irrelevantUiDocs, {
    mode: 'filter',
    apiKey: TEST_API_KEY,
    fetchImpl: async (_url, { signal }) => {
      signal.addEventListener('abort', () => { clAborted = true; });
      return {
        status: 200,
        headers: new Headers({ 'content-length': String(JEV_MAX_RESPONSE_BYTES + 1) }),
        body: { cancel: async () => { clCancelled = true; } },
      };
    },
  });
  assert.equal(rLargeCl.reason, 'response_too_large');
  assert.equal(clCancelled, true);
  assert.equal(clAborted, true);

  // 3. Pending fetch with no active event-loop handle still settles via timeout rather than letting Node exit early
  const modUrl = pathToFileURL(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'scripts', 'lib', 'upstream-drift.mjs')).href;
  const probe = `
    import { classifyReleaseNotes } from ${JSON.stringify(modUrl)};
    const r = await classifyReleaseNotes(
      { subject: 'acme/chat-cli', ids: ['acme-chat'], tag: 'v1.0.0', releaseNotes: 'Docs tweak.' },
      { mode: 'filter', apiKey: ${JSON.stringify(TEST_API_KEY)}, timeoutMs: 30, fetchImpl: () => new Promise(() => {}) }
    );
    console.log(JSON.stringify({ status: r.status, reason: r.reason, relevant: r.relevant, suppressed: r.suppressed }));
  `;
  const stdout = execFileSync(process.execPath, ['--input-type=module', '-e', probe], { encoding: 'utf8', timeout: 5_000 }).trim();
  assert.deepEqual(JSON.parse(stdout), { status: 'error', reason: 'timeout', relevant: true, suppressed: false });
});

test('#1123 formatIssueBody sanitizes untrusted labels, tags, and error reasons', () => {
  const body = formatIssueBody({
    findings: [
      {
        kind: 'release-notes',
        subject: 'acme/tool',
        ids: ['tool'],
        detail: 'New release',
        relevance: {
          label: 'injected_label|evil',
          confidence: Number.NaN,
          relevant: true,
          suppressed: false,
          wouldSuppress: false,
          uncertain: true,
          failOpen: true,
          status: 'error',
          reason: 'ECONNRESET raw secret\n| injected',
          model: 'jev-1.14.0',
          tag: 'v1.0.0\n| injected',
        },
      },
    ],
    carried: [],
    inconclusive: [],
    checked: 1,
    releaseRelevance: [
      {
        subject: 'acme/tool',
        ids: ['tool'],
        tag: 'v1.0.0|bad',
        label: 'injected_label',
        confidence: null,
        status: 'error',
        reason: 'ECONNRESET raw secret',
        suppressed: false,
        wouldSuppress: false,
        failOpen: true,
        mode: 'shadow',
      },
    ],
  });
  assert.doesNotMatch(body, /injected_label/);
  assert.doesNotMatch(body, /ECONNRESET/);
  assert.match(body, /fail-open \(unavailable\)/);
});
