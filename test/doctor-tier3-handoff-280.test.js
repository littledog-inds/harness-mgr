import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  DOCTOR_KIND_META,
  FIX_TIER_BY_KIND,
  getFixTierForKind,
  getFixTierBadge,
  TIER3_STANDARDIZED_KINDS,
  buildTier3RemediationSteps,
  getTier3RemediationContract,
  buildRedactedDoctorPreview,
  buildRedactedDoctorHandoffPrompt,
  runDoctorDiagnostics,
  getItemFixTier,
} from '../src/doctor.js';
import { redactDoctorText, redactDoctorHomePath, recordDoctorScanPath } from '../src/doctor-tier3.js';
import {
  buildDoctorMasterPanel,
  buildDoctorInspectorPanel,
} from '../src/tui/doctor.js';
import { buildFooter } from '../src/tui/render-panels.js';
import { runTui } from '../src/tui.js';
import { runDoctorFixCli } from '../src/cli/doctor.js';
import { DEFAULT_CONFIG } from '../src/config.js';
import { stripAnsi, setIconMode, getIconMode } from '../src/ansi.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');
const BIN_HM = path.join(REPO_ROOT, 'bin', 'hm.js');

function makeTempDir(prefix = 'hm-tier3-280-') {
  const raw = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  return fs.realpathSync.native(raw);
}

function makeAdversarialFixtures() {
  // Dynamically concatenated fake secret literals so static secret scanners do not trigger on test code
  const openaiProj = ['sk', 'proj', 'CanaryOpenAi9876543210abcdef'].join('-');
  const githubPat = ['ghp', 'CanaryGhToken0123456789ABCDEFGH'].join('_');
  const awsAccess = ['AKIA', '0123456789CANARY'].join('');
  const bearerRaw = ['tok', 'canary', 'BearerVal9876543210'].join('_');
  const bearerHeader = `Bearer ${bearerRaw}`;
  const slackBot = ['xoxb', '123456789012', '987654321098', 'CanarySlackTokenXYZ'].join('-');
  const jwtSig = 'CanaryJwtSignature9876543210abcd';
  const jwtToken = [
    'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9',
    'eyJzdWIiOiJjYW5hcnl1c2VyIn0',
    jwtSig,
  ].join('.');
  const pemBody = 'MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQCanaryPemBody01';
  const pemBlock = [
    '-----BEGIN ',
    'RSA PRIVATE KEY-----\n',
    `${pemBody}\n`,
    '-----END ',
    'RSA PRIVATE KEY-----',
  ].join('');
  const macUser = 'canaryalice';
  const linuxUser = 'canarybob';
  const winUser = 'canarycarol';
  const macPath = `/Users/${macUser}/.claude/settings.json`;
  const linuxPath = `/home/${linuxUser}/.codex/config.toml`;
  const winPath = `C:\\Users\\${winUser}\\.mcp.json`;

  const forbiddenSubstrings = [
    openaiProj,
    githubPat,
    awsAccess,
    bearerRaw,
    slackBot,
    jwtToken,
    jwtSig,
    pemBody,
    macUser,
    linuxUser,
    winUser,
  ];

  return {
    openaiProj,
    githubPat,
    awsAccess,
    bearerRaw,
    bearerHeader,
    slackBot,
    jwtToken,
    pemBody,
    pemBlock,
    macUser,
    linuxUser,
    winUser,
    macPath,
    linuxPath,
    winPath,
    forbiddenSubstrings,
  };
}

function assertZeroLeaks(output, forbiddenSubstrings, label) {
  for (const needle of forbiddenSubstrings) {
    assert.equal(
      output.includes(needle),
      false,
      `${label} must NOT leak forbidden substring "${needle.slice(0, 18)}..."`
    );
  }
}

function makeFakeTty(columns = 100, rows = 30) {
  const stdin = new PassThrough();
  stdin.isTTY = true;
  stdin.setRawMode = () => stdin;
  const stdout = new EventEmitter();
  stdout.isTTY = true;
  stdout.columns = columns;
  stdout.rows = rows;
  let outBuf = '';
  stdout.write = (chunk) => {
    outBuf += String(chunk);
    return true;
  };
  return { stdin, stdout, getOut: () => outBuf };
}

async function waitUntil(pred, timeoutMs = 5000, stepMs = 15, label = 'condition') {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pred()) return;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  if (pred()) return;
  throw new Error(`Timed out waiting for ${label}`);
}

// ── 1. All 10 Tier 3 kinds + every other manual-guided kind expose [manual] contract & structured steps ──
test('#280: all 10 Tier 3 kinds and every manual-guided kind expose [manual] badge, structured remediation steps, and handoff prompt', () => {
  const tmp = makeTempDir();
  try {
    assert.equal(getFixTierBadge('safe-auto'), '[auto]');
    assert.equal(getFixTierBadge('confirm-with-diff'), '[diff]');
    assert.equal(getFixTierBadge('manual-guided'), '[manual]');
    assert.equal(getFixTierBadge('unknown'), '[manual]');

    const expectedTen = [
      'config-secret',
      'config-syntax',
      'auth-conflict',
      'auth-override',
      'workspace-approval',
      'instruction-shadowing',
      'instruction-size',
      'skill-override',
      'hook-broken',
      'hook-hygiene',
    ];
    assert.deepEqual([...TIER3_STANDARDIZED_KINDS], expectedTen);

    // Every manual-guided kind in DOCTOR_KIND_META must produce valid [manual] contract + steps + prompt
    const allManualKinds = Object.keys(DOCTOR_KIND_META).filter(
      (k) => getFixTierForKind(k) === 'manual-guided'
    );
    assert.ok(allManualKinds.length >= 10);
    for (const k of expectedTen) {
      assert.equal(FIX_TIER_BY_KIND[k], 'manual-guided', `${k} must be manual-guided`);
      assert.ok(allManualKinds.includes(k), `${k} must be in DOCTOR_KIND_META`);
    }

    const sampleConfig = path.join(tmp, 'settings.json');
    const sampleToml = path.join(tmp, 'config.toml');
    const sampleMd = path.join(tmp, 'CLAUDE.md');
    const sampleSkill = path.join(tmp, 'SKILL.md');
    const sampleHook = path.join(tmp, 'pre-tool.sh');
    fs.writeFileSync(sampleConfig, '{\n  "permissions": { "allow": ["Bash(*)"] }\n}\n', 'utf8');
    fs.writeFileSync(sampleToml, 'model = "gpt-5"\nbroken = [\n', 'utf8');
    fs.writeFileSync(sampleMd, '# Instructions\nFollow project rules.\n', 'utf8');
    fs.writeFileSync(sampleSkill, '# Skill Override\nCustom steps.\n', 'utf8');
    fs.writeFileSync(sampleHook, '#!/usr/bin/env bash\necho ok\n', 'utf8');

    const tenFixtures = [
      {
        kind: 'config-secret',
        severity: 'error',
        title: 'Plaintext OpenAI project API key in .mcp.json',
        subtitle: 'OPENAI_API_KEY · line 2',
        detail: 'Hardcoded OpenAI project API key detected.',
        harness: 'claude',
        path: sampleConfig,
        secretFinding: {
          harness: 'claude',
          scope: 'project',
          line: 2,
          keyHint: 'OPENAI_API_KEY',
          secretType: 'OpenAI project API key',
          envHint: 'OPENAI_API_KEY',
        },
      },
      {
        kind: 'config-syntax',
        severity: 'error',
        title: 'Invalid TOML: config.toml (codex)',
        subtitle: 'line 2',
        detail: 'Unclosed array literal (line 2)',
        harness: 'codex',
        path: sampleToml,
        configResult: {
          format: 'toml',
          harness: 'codex',
          filePath: sampleToml,
          errorLine: 2,
          errorColumn: 10,
          errorMessage: 'Unclosed array literal',
        },
      },
      {
        kind: 'auth-conflict',
        severity: 'warn',
        title: 'Claude Code auth override conflict',
        subtitle: 'ANTHROPIC_API_KEY overrides OAuth',
        detail: 'Both OAuth login and ANTHROPIC_API_KEY are active.',
        harness: { id: 'claude', name: 'Claude Code' },
        path: null,
        envVar: 'ANTHROPIC_API_KEY',
      },
      {
        kind: 'auth-override',
        severity: 'warn',
        title: 'ANTHROPIC_BASE_URL active (Claude Code)',
        subtitle: 'https://proxy.example.com',
        detail: 'ANTHROPIC_BASE_URL overrides default endpoint.',
        harness: { id: 'claude', name: 'Claude Code' },
        path: null,
        envVar: 'ANTHROPIC_BASE_URL',
        overrideTarget: 'https://proxy.example.com',
      },
      {
        kind: 'workspace-approval',
        severity: 'warn',
        title: 'Workspace Bash(*) allowlist (.claude/settings.json)',
        subtitle: 'Bash(*)',
        detail: 'Overly permissive wildcard command approval.',
        harness: 'claude',
        path: sampleConfig,
        approvalKind: 'claude-bash-wildcard',
        line: 2,
      },
      {
        kind: 'instruction-shadowing',
        severity: 'warn',
        title: 'CLAUDE.md shadows workspace AGENTS.md',
        subtitle: 'Claude skips AGENTS.md',
        detail: 'CLAUDE.md exists alongside AGENTS.md without @AGENTS.md.',
        harness: 'claude',
        path: sampleMd,
      },
      {
        kind: 'instruction-size',
        severity: 'warn',
        title: 'CLAUDE.md exceeds 200 lines',
        subtitle: '285 lines',
        detail: 'CLAUDE.md has 285 lines (recommended <= 200 lines).',
        harness: 'claude',
        path: sampleMd,
      },
      {
        kind: 'skill-override',
        severity: 'info',
        title: 'Skill code-review (customized override)',
        subtitle: 'override (modified)',
        detail: 'Customized local override across global and project scopes.',
        harness: null,
        path: sampleSkill,
        skill: { name: 'code-review', paths: [sampleSkill], scopes: ['global', 'project'] },
      },
      {
        kind: 'hook-broken',
        severity: 'error',
        title: 'Hook PreToolUse (claude)',
        subtitle: 'not executable',
        detail: 'Hook script is not executable.',
        harness: 'claude',
        path: sampleHook,
        hook: { name: 'pre-tool', event: 'PreToolUse', harness: 'claude', path: sampleHook },
      },
      {
        kind: 'hook-hygiene',
        hygieneKind: 'missing-timeout',
        severity: 'warn',
        title: 'Hook PreToolUse (claude) — no timeout',
        subtitle: 'no timeout',
        detail: 'Synchronous hook omits explicit timeout.',
        harness: 'claude',
        path: sampleConfig,
        hook: { name: 'pre-tool', event: 'PreToolUse', harness: 'claude', path: sampleConfig },
      },
    ];

    for (const item of tenFixtures) {
      const contract = getTier3RemediationContract(item, { homeDir: tmp });
      assert.equal(contract.badge, '[manual]', `${item.kind} badge must be [manual]`);
      assert.equal(contract.fixTier, 'manual-guided');
      assert.ok(contract.steps.length >= 2, `${item.kind} must provide >=2 structured steps`);
      assert.ok(contract.actions.includes('ask-agent'), `${item.kind} must include ask-agent action`);
      if (item.path) {
        assert.equal(contract.fileBacked, true);
        assert.ok(contract.actions.includes('preview'), `${item.kind} must include preview action`);
        assert.ok(contract.actions.includes('open-config'), `${item.kind} must include open-config action`);
        const preview = buildRedactedDoctorPreview(item, { homeDir: tmp });
        assert.equal(preview.ok, true, `${item.kind} preview must succeed`);
        assert.equal(preview.redacted, true);
        assert.ok(preview.text.includes('[manual]'), `${item.kind} preview must show [manual]`);
      }

      const prompt = buildRedactedDoctorHandoffPrompt(item, { homeDir: tmp });
      assert.ok(prompt.includes(`\`${item.kind}\``), `${item.kind} prompt must include diagnostic kind`);
      assert.ok(prompt.includes(item.severity), `${item.kind} prompt must include severity`);
      assert.ok(prompt.includes('[manual]'), `${item.kind} prompt must include [manual] tier badge`);
      assert.ok(/Do NOT print/i.test(prompt), `${item.kind} prompt must forbid printing raw secrets`);
      if (item.path) {
        assert.ok(prompt.includes('~/'), `${item.kind} prompt must home-redact path to ~/...`);
      }
    }

    // Specific kind-tailored step assertions
    const secretSteps = buildTier3RemediationSteps(tenFixtures[0], { homeDir: tmp }).join('\n');
    assert.match(secretSteps, /rotate|revoke/i, 'config-secret must advise key rotation');
    assert.match(secretSteps, /\$\{OPENAI_API_KEY\}/, 'config-secret must advise env-var interpolation');

    const syntaxSteps = buildTier3RemediationSteps(tenFixtures[1], { homeDir: tmp }).join('\n');
    assert.match(syntaxSteps, /line 2, column 10/, 'config-syntax must report exact line and column');
    assert.ok(syntaxSteps.includes('~/config.toml'), 'config-syntax must show home-redacted file path');

    const conflictSteps = buildTier3RemediationSteps(tenFixtures[2]).join('\n');
    assert.match(conflictSteps, /unset ANTHROPIC_API_KEY/, 'auth-conflict must give exact bash unset command');
    assert.match(conflictSteps, /Remove-Item Env:ANTHROPIC_API_KEY/, 'auth-conflict must give exact PowerShell command');

    const overrideSteps = buildTier3RemediationSteps(tenFixtures[3]).join('\n');
    assert.match(overrideSteps, /unset ANTHROPIC_BASE_URL/, 'auth-override must give exact unset command');

    const slowHookSteps = buildTier3RemediationSteps({
      ...tenFixtures[9],
      hygieneKind: 'slow-runner',
      runner: 'npx',
    }).join('\n');
    assert.match(slowHookSteps, /npx/i, 'hook-hygiene slow-runner must name the slow runner');
    assert.match(slowHookSteps, /--offline|local/i, 'hook-hygiene slow-runner must advise local binary or --offline');

    // Every remaining manual-guided kind in DOCTOR_KIND_META also returns clean steps & prompt
    for (const kind of allManualKinds) {
      const steps = buildTier3RemediationSteps({ kind, severity: 'warn', title: `Test ${kind}`, harness: 'claude' });
      assert.ok(steps.length >= 2, `manual-guided kind ${kind} must return >=2 remediation steps`);
      const p = buildRedactedDoctorHandoffPrompt({ kind, severity: 'warn', title: `Test ${kind}`, harness: 'claude' });
      assert.ok(p.includes('[manual]'), `manual-guided kind ${kind} prompt must include [manual]`);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ── 2. Adversarial redaction tests across steps, redacted preview (<REDACTED>), and Ask Agent handoff ──
test('#280 adversarial redaction: zero raw secrets or personal usernames survive in steps, preview, or Ask Agent handoff prompt', () => {
  const tmp = makeTempDir();
  const adv = makeAdversarialFixtures();
  try {
    // Seed a real fixture config file packed with all adversarial secret shapes & personal paths
    const mcpPath = path.join(tmp, '.mcp.json');
    const secretConfigContent = [
      '{',
      '  "mcpServers": {',
      '    "adversarial": {',
      '      "command": "node",',
      `      "cwd": "${adv.macPath}",`,
      '      "env": {',
      `        "OPENAI_API_KEY": "${adv.openaiProj}",`,
      `        "GITHUB_TOKEN": "${adv.githubPat}",`,
      `        "AWS_ACCESS_KEY_ID": "${adv.awsAccess}",`,
      `        "SLACK_BOT_TOKEN": "${adv.slackBot}",`,
      `        "JWT_TOKEN": "${adv.jwtToken}",`,
      `        "LINUX_REF": "${adv.linuxPath}",`,
      `        "WIN_REF": "${adv.winPath.replace(/\\/g, '\\\\')}"`,
      '      },',
      '      "headers": {',
      `        "Authorization": "${adv.bearerHeader}"`,
      '      }',
      '    }',
      '  },',
      `  "private_cert": "${adv.pemBlock.replace(/\n/g, '\\n')}"`,
      '}',
    ].join('\n');
    fs.writeFileSync(mcpPath, secretConfigContent, 'utf8');

    // Also seed a multiline PEM + raw secret script/markdown fixture for non-JSON Tier 3 kinds
    const mdPath = path.join(tmp, 'CLAUDE.md');
    const mdContent = [
      '# Project Rules',
      `Mac path: ${adv.macPath}`,
      `Linux path: ${adv.linuxPath}`,
      `Win path: ${adv.winPath}`,
      `Key: ${adv.openaiProj}`,
      `GH: ${adv.githubPat}`,
      `AWS: ${adv.awsAccess}`,
      `Auth: Authorization: ${adv.bearerHeader}`,
      `Slack: ${adv.slackBot}`,
      `JWT: ${adv.jwtToken}`,
      adv.pemBlock,
    ].join('\n');
    fs.writeFileSync(mdPath, mdContent, 'utf8');

    // Adversarial tainted items (even if detail/title/errorMessage/path accidentally contain secrets & usernames!)
    const taintedSecretItem = {
      key: 'config-secret:claude:mcp:7',
      kind: 'config-secret',
      severity: 'error',
      title: `Plaintext secret in ${adv.winPath} (${adv.openaiProj})`,
      subtitle: `OPENAI_API_KEY · line 7 · ${adv.githubPat}`,
      detail: `Found ${adv.openaiProj}, ${adv.githubPat}, ${adv.awsAccess}, ${adv.bearerHeader}, ${adv.slackBot}, ${adv.jwtToken}, ${adv.pemBlock} in ${adv.macPath} and ${adv.winPath}`,
      harness: 'claude',
      path: mcpPath,
      secretFinding: {
        harness: 'claude',
        scope: 'project',
        line: 7,
        keyHint: 'OPENAI_API_KEY',
        secretType: `OpenAI key ${adv.openaiProj}`,
        envHint: 'OPENAI_API_KEY',
      },
    };

    const steps = buildTier3RemediationSteps(taintedSecretItem, { homeDir: tmp });
    const stepsJoined = steps.join('\n');
    assertZeroLeaks(stepsJoined, adv.forbiddenSubstrings, 'config-secret buildTier3RemediationSteps');

    const secretPreview = buildRedactedDoctorPreview(taintedSecretItem, { homeDir: tmp, maxLines: 40 });
    assert.equal(secretPreview.ok, true);
    assert.ok(secretPreview.text.includes('<REDACTED>'), 'config-secret preview must mask matched secret lines with <REDACTED>');
    assertZeroLeaks(secretPreview.text, adv.forbiddenSubstrings, 'config-secret buildRedactedDoctorPreview');

    const secretPrompt = buildRedactedDoctorHandoffPrompt(taintedSecretItem, { homeDir: tmp });
    assert.ok(secretPrompt.includes('[manual]'));
    assert.ok(secretPrompt.includes('~/.mcp.json'));
    assert.ok(/Do NOT print/i.test(secretPrompt));
    assertZeroLeaks(secretPrompt, adv.forbiddenSubstrings, 'config-secret buildRedactedDoctorHandoffPrompt');

    // Verify adversarial redaction on ALL other 9 Tier 3 kinds as well
    const otherTaintedItems = [
      {
        kind: 'config-syntax',
        path: mcpPath,
        configResult: {
          format: 'json',
          errorLine: 7,
          errorColumn: 12,
          errorMessage: `Unexpected token ${adv.openaiProj} at ${adv.macPath} (${adv.bearerHeader})`,
        },
      },
      { kind: 'auth-conflict', path: null, envVar: 'ANTHROPIC_API_KEY' },
      { kind: 'auth-override', path: null, envVar: 'ANTHROPIC_BASE_URL', overrideTarget: `https://user:${adv.githubPat}@proxy.example.com?token=${adv.slackBot}` },
      { kind: 'workspace-approval', path: mcpPath, subtitle: `Bash(*) ${adv.awsAccess}` },
      { kind: 'instruction-shadowing', path: mdPath },
      { kind: 'instruction-size', path: mdPath },
      { kind: 'skill-override', path: mdPath, skill: { name: 'tainted-skill', paths: [mdPath] } },
      { kind: 'hook-broken', path: mdPath, hook: { name: 'bad-hook', event: 'PreToolUse' } },
      { kind: 'hook-hygiene', path: mcpPath, hygieneKind: 'slow-runner', runner: 'npx' },
    ];

    for (const base of otherTaintedItems) {
      const item = {
        ...base,
        severity: 'warn',
        harness: 'claude',
        title: `${base.kind} in ${adv.winPath} ${adv.slackBot}`,
        detail: `Leaked ${adv.openaiProj} ${adv.githubPat} ${adv.awsAccess} ${adv.bearerHeader} ${adv.slackBot} ${adv.jwtToken} ${adv.pemBlock} at ${adv.macPath} and ${adv.linuxPath} and ${adv.winPath}`,
      };
      const st = buildTier3RemediationSteps(item, { homeDir: tmp }).join('\n');
      assertZeroLeaks(st, adv.forbiddenSubstrings, `${base.kind} steps`);
      const pr = buildRedactedDoctorHandoffPrompt(item, { homeDir: tmp });
      assertZeroLeaks(pr, adv.forbiddenSubstrings, `${base.kind} handoff prompt`);
      if (base.path) {
        const pv = buildRedactedDoctorPreview(item, { homeDir: tmp, maxLines: 40 });
        assertZeroLeaks(pv.text, adv.forbiddenSubstrings, `${base.kind} preview`);
      }
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ── 3. Standardized [manual] badge in TUI Doctor master/inspector + --ascii mode + runDoctorDiagnostics actions ──
test('#280: TUI Doctor master/inspector render [manual] badge & hints in Unicode and ASCII modes, and runDoctorDiagnostics attaches preview+open-config', () => {
  const prevIconMode = getIconMode();
  const tmp = makeTempDir();
  try {
    const cwd = path.join(tmp, 'repo');
    const homeDir = path.join(tmp, 'home');
    fs.mkdirSync(path.join(cwd, '.claude'), { recursive: true });
    fs.mkdirSync(homeDir, { recursive: true });

    const fakeKey = ['sk', 'proj', 'DoctorDiagActionCanary0123456789'].join('-');
    fs.writeFileSync(
      path.join(cwd, '.mcp.json'),
      JSON.stringify({ mcpServers: { s1: { command: 'node', args: ['s.js'], env: { OPENAI_API_KEY: fakeKey } } } }, null, 2),
      'utf8'
    );
    fs.writeFileSync(
      path.join(cwd, '.claude', 'settings.json'),
      JSON.stringify({ permissions: { allow: ['Bash(*)'] } }, null, 2),
      'utf8'
    );

    const diag = runDoctorDiagnostics({
      harnesses: [{ id: 'claude', name: 'Claude Code', installed: true, inPath: true }],
      homeDir,
      cwd,
      pathEnv: '',
    });

    const secretItem = diag.items.find((it) => it.kind === 'config-secret');
    assert.ok(secretItem, 'runDoctorDiagnostics must detect config-secret');
    assert.equal(secretItem.fixTier, 'manual-guided');
    assert.ok(secretItem.actions.includes('preview'), 'config-secret must expose preview action');
    assert.ok(secretItem.actions.includes('open-config'), 'config-secret must expose open-config action');

    const approvalItem = diag.items.find((it) => it.kind === 'workspace-approval');
    assert.ok(approvalItem, 'runDoctorDiagnostics must detect workspace-approval');
    assert.equal(approvalItem.fixTier, 'manual-guided');
    assert.ok(approvalItem.actions.includes('preview'));
    assert.ok(approvalItem.actions.includes('open-config'));

    const state = {
      tab: 2,
      selected: [0, 0, 0, 0],
      tabFilter: { doctor: 'all' },
      tabSort: { doctor: 'severity' },
      doctorDiagnostics: diag,
      config: { ...DEFAULT_CONFIG, viewMode: 'full' },
    };

    for (const mode of ['unicode', 'ascii']) {
      setIconMode(mode);
      const masterPlain = stripAnsi(buildDoctorMasterPanel(state, 100, 18).join('\n'));
      assert.ok(masterPlain.includes('[manual]'), `master panel (${mode}) must render [manual] badge`);
      assert.equal(masterPlain.includes('[guide]'), false, `master panel (${mode}) must NOT render legacy [guide] badge`);

      const inspPlain = stripAnsi(buildDoctorInspectorPanel(state, secretItem, 64, 24).join('\n'));
      assert.ok(inspPlain.includes('[manual]'), `inspector (${mode}) must render [manual] badge`);
      assert.ok(inspPlain.includes('Next Steps:'), `inspector (${mode}) must render Next Steps for Tier 3`);
      assert.ok(/(?:\[a\]|\ba)\s+ask agent/i.test(inspPlain), `inspector (${mode}) must show [a] ask agent hint`);
      assert.ok(/(?:\[v\]|\bv)\s+preview/i.test(inspPlain), `inspector (${mode}) must show [v] preview hint for config-secret`);
      assert.ok(/(?:\[o\]|\bo)\s+open/i.test(inspPlain), `inspector (${mode}) must show [o] open hint for config-secret`);

      const footerPlain = stripAnsi(buildFooter(state, 120));
      assert.ok(/ask agent/i.test(footerPlain), `Doctor footer (${mode}) must show ask agent hint`);
    }
  } finally {
    setIconMode(prevIconMode);
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ── 4. Interactive TUI Doctor: [a] Ask Agent handoff, [v] redacted preview, [o] open-config, Enter action menu ──
test('#280 interactive TUI Doctor: [a] copies redacted prompt & opens agent picker, [v] opens <REDACTED> preview, [o] opens config file', async () => {
  const tmp = makeTempDir();
  const adv = makeAdversarialFixtures();
  const tty = makeFakeTty(110, 30);
  const signalTarget = new EventEmitter();
  const copiedPayloads = [];
  const openedTargets = [];
  let ctl;

  try {
    const mcpPath = path.join(tmp, '.mcp.json');
    fs.writeFileSync(
      mcpPath,
      JSON.stringify(
        {
          mcpServers: {
            secretSrv: {
              command: 'node',
              args: ['index.js'],
              env: {
                OPENAI_API_KEY: adv.openaiProj,
                GITHUB_TOKEN: adv.githubPat,
              },
              headers: {
                Authorization: adv.bearerHeader,
              },
            },
          },
        },
        null,
        2
      ),
      'utf8'
    );

    const claudeHarness = {
      id: 'claude',
      name: 'Claude Code',
      installed: true,
      inPath: true,
      installedVersion: '2.1.0',
      latestVersion: '2.1.0',
      updateStatus: 'up-to-date',
      source: 'native',
      activePath: process.execPath,
      doctorAction: { label: 'claude doctor', cmd: 'claude', args: ['doctor'] },
      duplicates: [],
    };

    const secretItem = {
      key: 'config-secret:claude:mcp:8',
      kind: 'config-secret',
      fixTier: 'manual-guided',
      severity: 'error',
      title: 'Plaintext OpenAI project API key in .mcp.json',
      subtitle: 'OPENAI_API_KEY · line 8',
      detail: `Hardcoded OpenAI key in ${adv.winPath} (${adv.openaiProj})`,
      harness: claudeHarness,
      path: mcpPath,
      secretFinding: {
        harness: 'claude',
        scope: 'project',
        line: 8,
        keyHint: 'OPENAI_API_KEY',
        secretType: 'OpenAI project API key',
        envHint: 'OPENAI_API_KEY',
      },
      actions: ['preview', 'open-config'],
    };

    ctl = await runTui({
      stdin: tty.stdin,
      stdout: tty.stdout,
      signalTarget,
      exitFn: () => {},
      env: { TERM: 'xterm-256color', HM_NO_WELCOME: '1' },
      skipInitialRefresh: true,
      escapeCodeTimeout: 10,
      initialState: {
        welcomeModal: null,
        tab: 2, // Doctor tab
        harnesses: [claudeHarness],
        artifacts: [],
        doctorDiagnostics: {
          items: [secretItem],
          summary: {
            total: 1,
            errors: 1,
            warnings: 0,
            info: 0,
            byKind: { 'config-secret': 1 },
            byTier: { 'safe-auto': 0, 'confirm-with-diff': 0, 'manual-guided': 1 },
          },
          pendingFsScan: false,
        },
        config: { ...DEFAULT_CONFIG, welcomeSeenVersion: '9.9.9', viewMode: 'full' },
      },
      services: {
        configFileExists: () => true,
        loadConfig: () => ({ ...DEFAULT_CONFIG, welcomeSeenVersion: '9.9.9', viewMode: 'full' }),
        copyToClipboardAsync: async (text) => {
          copiedPayloads.push(String(text));
          return true;
        },
        openExternalTarget: (target, reveal) => {
          openedTargets.push({ target, reveal });
        },
      },
    });

    assert.equal(ctl.state.tab, 2, 'Should start on Doctor tab');

    // 1. Press [v] on config-secret -> opens redacted textModal with <REDACTED> and ZERO raw secrets
    tty.stdin.write('v');
    await waitUntil(() => Boolean(ctl.state.textModal), 3000, 15, 'textModal preview');
    const previewBody = ctl.state.textModal.lines.join('\n');
    assert.ok(previewBody.includes('<REDACTED>'), 'TUI [v] preview on config-secret must show <REDACTED>');
    assertZeroLeaks(previewBody, adv.forbiddenSubstrings, 'TUI [v] config-secret preview');
    tty.stdin.write('\x1b');
    await waitUntil(() => ctl.state.textModal === null, 3000, 15, 'close textModal');

    // 2. Press [o] on config-secret -> opens mcpPath directly (even though harness has doctorAction!)
    tty.stdin.write('o');
    await waitUntil(() => openedTargets.length === 1, 3000, 15, 'openExternalTarget');
    assert.equal(openedTargets[0].target, mcpPath);
    assert.equal(openedTargets[0].reveal, true);

    // 3. Press [Enter] -> Doctor Action Menu includes Preview, Open config, and Ask Agent
    tty.stdin.write('\r');
    await waitUntil(() => Boolean(ctl.state.actionMenu), 3000, 15, 'Doctor actionMenu');
    const menuLabels = ctl.state.actionMenu.actions.map((a) => a.label);
    assert.ok(menuLabels.some((l) => /preview/i.test(l)), `Action menu must include Preview: ${menuLabels.join(', ')}`);
    assert.ok(menuLabels.some((l) => /open config/i.test(l)), `Action menu must include Open config: ${menuLabels.join(', ')}`);
    assert.ok(menuLabels.some((l) => /ask agent/i.test(l)), `Action menu must include Ask Agent: ${menuLabels.join(', ')}`);
    tty.stdin.write('\x1b');
    await waitUntil(() => ctl.state.actionMenu === null, 3000, 15, 'close actionMenu');

    // 4. Press [a] on Doctor finding -> copies strictly redacted handoff prompt & opens Troubleshoot with Agent picker
    tty.stdin.write('a');
    await waitUntil(() => copiedPayloads.length === 1 && ctl.state.actionMenu?.title === 'Troubleshoot with Agent', 3000, 15, 'Ask Agent picker');
    const handoffPrompt = copiedPayloads[0];
    assert.ok(handoffPrompt.includes('`config-secret`'), 'Handoff prompt must contain diagnostic kind');
    assert.ok(handoffPrompt.includes('[manual]'), 'Handoff prompt must contain [manual] tier badge');
    assert.ok(handoffPrompt.includes('Claude Code'), 'Handoff prompt must contain harness name');
    assert.ok(/Do NOT print/i.test(handoffPrompt), 'Handoff prompt must forbid printing raw secrets');
    assertZeroLeaks(handoffPrompt, adv.forbiddenSubstrings, 'TUI [a] Ask Agent handoff prompt');
  } finally {
    if (ctl) ctl.exit(0);
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ── 5. CLI hm doctor --fix --dry-run and --json surface [manual] badge cleanly (including --ascii) ──
test('#280 CLI: hm doctor --fix --dry-run and hm doctor --json render [manual] badge for Tier 3 items', () => {
  const tmp = makeTempDir();
  try {
    const isoHome = path.join(tmp, 'home');
    const isoLocal = path.join(isoHome, 'AppData', 'Local');
    const isoAppData = path.join(isoHome, 'AppData', 'Roaming');
    const isoConfig = path.join(isoLocal, 'harness-mgr');
    const repoDir = path.join(tmp, 'repo');
    fs.mkdirSync(isoConfig, { recursive: true });
    fs.mkdirSync(isoAppData, { recursive: true });
    fs.mkdirSync(path.join(repoDir, '.claude'), { recursive: true });

    const fakeKey = ['sk', 'proj', 'CliManualBadgeCanary0123456789'].join('-');
    fs.writeFileSync(
      path.join(repoDir, '.mcp.json'),
      JSON.stringify({ mcpServers: { demo: { command: 'node', args: ['a.js'], env: { OPENAI_API_KEY: fakeKey } } } }, null, 2),
      'utf8'
    );

    const env = {
      ...process.env,
      HOME: isoHome,
      USERPROFILE: isoHome,
      LOCALAPPDATA: isoLocal,
      APPDATA: isoAppData,
      XDG_CONFIG_HOME: path.join(isoHome, '.config'),
      XDG_DATA_HOME: path.join(isoHome, '.local', 'share'),
      XDG_CACHE_HOME: path.join(isoHome, '.cache'),
      HM_CONFIG_DIR: isoConfig,
      NO_COLOR: '1',
    };

    const dryRes = spawnSync(
      process.execPath,
      [BIN_HM, 'doctor', '--fix', 'config-secret', '--dry-run', '--cwd', repoDir, '--ascii'],
      { env, cwd: repoDir, encoding: 'utf8', timeout: 30000 }
    );
    assert.equal(dryRes.status, 0, `dry-run exited ${dryRes.status}: ${dryRes.stderr}`);
    assert.ok(dryRes.stdout.includes('[manual]'), `CLI --fix --dry-run --ascii must show [manual]:\n${dryRes.stdout}`);
    assert.equal(dryRes.stdout.includes(fakeKey), false, 'CLI output must never print raw secret value');

    const jsonRes = spawnSync(
      process.execPath,
      [BIN_HM, 'doctor', '--json', '--cwd', repoDir],
      { env, cwd: repoDir, encoding: 'utf8', timeout: 30000 }
    );
    assert.equal(jsonRes.status, 0, `doctor --json exited ${jsonRes.status}: ${jsonRes.stderr}`);
    const parsed = JSON.parse(jsonRes.stdout);
    const secItem = (parsed.items || []).find((it) => it.kind === 'config-secret');
    assert.ok(secItem, 'hm doctor --json must include config-secret item');
    assert.equal(secItem.fixTier, 'manual-guided');
    assert.equal(secItem.fixTierBadge, '[manual]');
    assert.equal(jsonRes.stdout.includes(fakeKey), false, 'hm doctor --json must never leak raw secret');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ── 6. Codex review regressions: CLI manual-title redaction, --safe-only skipped count, two-copy [v], stale [a] picker ──
function makeDoctorTuiHarness() {
  return {
    id: 'claude',
    name: 'Claude Code',
    installed: true,
    inPath: true,
    installedVersion: '2.1.0',
    latestVersion: '2.1.0',
    updateStatus: 'up-to-date',
    source: 'native',
    activePath: process.execPath,
    duplicates: [],
  };
}

async function startDoctorTui(tty, items, services = {}) {
  const harness = makeDoctorTuiHarness();
  const cfg = { ...DEFAULT_CONFIG, welcomeSeenVersion: '9.9.9', viewMode: 'full' };
  return runTui({
    stdin: tty.stdin,
    stdout: tty.stdout,
    signalTarget: new EventEmitter(),
    exitFn: () => {},
    env: { TERM: 'xterm-256color', HM_NO_WELCOME: '1' },
    skipInitialRefresh: true,
    escapeCodeTimeout: 10,
    initialState: {
      welcomeModal: null,
      tab: 2, // Doctor tab
      harnesses: [harness],
      artifacts: [],
      doctorDiagnostics: {
        items: items.map((it) => ({ harness, ...it })),
        summary: {
          total: items.length,
          errors: items.length,
          warnings: 0,
          info: 0,
          byKind: {},
          byTier: { 'safe-auto': 0, 'confirm-with-diff': 0, 'manual-guided': items.length },
        },
        pendingFsScan: false,
      },
      config: cfg,
    },
    services: {
      configFileExists: () => true,
      loadConfig: () => cfg,
      openExternalTarget: () => {},
      ...services,
    },
  });
}

test('#280 CLI: --fix --dry-run redacts manual finding titles/steps and --safe-only reports skipped Tier 2 fixes separately', async () => {
  const fakeKey = ['sk', 'proj', 'CliTitleCanary0123456789abcd'].join('-');
  const items = [
    {
      key: 'mcp-broken:claude:srv',
      kind: 'mcp-broken',
      severity: 'error',
      title: `MCP server srv-${fakeKey} is broken (/home/canarybob/project/.mcp.json)`,
      detail: 'spawn failed',
    },
    {
      key: 'skill-duplicate:demo',
      kind: 'skill-duplicate',
      severity: 'warn',
      title: 'Duplicate skill demo',
      skill: { name: 'demo', paths: ['/tmp/hm-280-a/SKILL.md', '/tmp/hm-280-b/SKILL.md'] },
    },
  ];
  const out = [];
  const origLog = console.log;
  const origErr = console.error;
  const origExit = process.exitCode;
  console.log = (...a) => out.push(a.join(' '));
  console.error = (...a) => out.push(a.join(' '));
  try {
    await runDoctorFixCli(
      {},
      {
        diagnostics: { items },
        effectiveFormat: 'text',
        targetCwd: process.cwd(),
        kindFilter: null,
        safeOnly: true,
        dryRun: true,
        assumeYes: false,
      }
    );
  } finally {
    console.log = origLog;
    console.error = origErr;
    process.exitCode = origExit;
  }
  const text = stripAnsi(out.join('\n'));
  assert.ok(text.includes('[manual]'), `manual group must be printed:\n${text}`);
  assert.ok(text.includes('mcp-broken'), `manual finding kind must be printed:\n${text}`);
  assert.equal(text.includes(fakeKey), false, `manual finding title must not leak a credential:\n${text}`);
  assert.equal(text.includes('canarybob'), false, `manual finding title must not leak another user's home path:\n${text}`);
  assert.match(
    text.replace(/\s+/g, ' '),
    /1 Tier 2 fix\(es\) skipped by --safe-only/,
    `--safe-only must report the excluded Tier 2 fix next to the manual group:\n${text}`
  );
});

test('#280 TUI Doctor: [v] on a two-copy skill finding redacts other-user home paths in diff text, labels, and copied diff', async () => {
  const tmp = makeTempDir();
  const tty = makeFakeTty(140, 40);
  const copied = [];
  let ctl;
  try {
    const fakeKey = ['sk', 'proj', 'TwoCopyCanary0123456789abcdef'].join('-');
    const dirA = path.join(tmp, 'a', 'demo');
    const dirB = path.join(tmp, 'b', 'demo');
    fs.mkdirSync(dirA, { recursive: true });
    fs.mkdirSync(dirB, { recursive: true });
    const fileA = path.join(dirA, 'SKILL.md');
    const fileB = path.join(dirB, 'SKILL.md');
    fs.writeFileSync(fileA, '---\nname: demo\n---\nRun from /home/canarybob/project\nshared line\n', 'utf8');
    fs.writeFileSync(
      fileB,
      `---\nname: demo\n---\nRun from /home/canaryalice/work\nOPENAI_API_KEY=${fakeKey}\nshared line\n`,
      'utf8'
    );
    const item = {
      key: 'skill-override:demo',
      kind: 'skill-override',
      fixTier: 'manual-guided',
      severity: 'error',
      title: 'Skill demo overridden',
      path: fileA,
      skill: { name: 'demo', paths: [fileA, fileB], scopes: ['/home/canarybob/project', 'user'] },
      actions: ['preview'],
    };
    ctl = await startDoctorTui(tty, [item], {
      copyToClipboardAsync: async (text) => {
        copied.push(String(text));
        return true;
      },
    });

    tty.stdin.write('v');
    await waitUntil(() => Boolean(ctl.state.diffModal), 3000, 15, 'two-copy diffModal');
    const dm = ctl.state.diffModal;
    assert.equal(dm.diffResult.ok, true, `diff must read both copies: ${dm.diffResult.leftError || dm.diffResult.rightError}`);
    const forbidden = ['canarybob', 'canaryalice', fakeKey];
    const modalDump = JSON.stringify({
      title: dm.title,
      banner: dm.banner,
      leftLabel: dm.leftLabel,
      rightLabel: dm.rightLabel,
      labels: dm.copies.map((cp) => cp.label),
      pairLabels: dm.pairs.map((p) => [p.leftLabel, p.rightLabel]),
      diffResult: dm.diffResult,
    });
    assertZeroLeaks(modalDump, forbidden, 'TUI [v] two-copy diff modal state');
    assert.ok(stripAnsi(tty.getOut()).includes('Diff'), 'diff modal frame must be rendered');
    assertZeroLeaks(stripAnsi(tty.getOut()), forbidden, 'TUI [v] two-copy rendered frame');

    tty.stdin.write('c');
    await waitUntil(() => copied.length === 1, 3000, 15, 'copy unified diff');
    assert.ok(copied[0].includes('shared line') || copied[0].includes('Run from'), 'copied diff must carry diff text');
    assertZeroLeaks(copied[0], forbidden, 'TUI [c] copied two-copy diff');
  } finally {
    if (ctl) ctl.exit(0);
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('#280 TUI Doctor: [a] discards the agent picker when the user leaves the tab or finding during the clipboard copy', async () => {
  const tty = makeFakeTty(110, 30);
  let release = [];
  let ctl;
  const mkItem = (n) => ({
    key: `auth:claude:${n}`,
    kind: 'auth',
    fixTier: 'manual-guided',
    severity: 'error',
    title: `Auth finding ${n}`,
    detail: 'auth missing',
  });
  try {
    ctl = await startDoctorTui(tty, [mkItem(1), mkItem(2)], {
      copyToClipboardAsync: () => new Promise((resolve) => release.push(resolve)),
    });
    const settle = async () => {
      for (const r of release) r(true);
      release = [];
      await new Promise((r) => setTimeout(r, 60));
    };

    // a) same tab, different finding selected while the copy is pending -> no picker
    tty.stdin.write('a');
    await waitUntil(() => release.length === 1, 3000, 15, 'pending clipboard copy');
    tty.stdin.write('j');
    await new Promise((r) => setTimeout(r, 40));
    await settle();
    assert.equal(ctl.state.actionMenu ?? null, null, 'picker must not open for a finding the user moved away from');

    // b) different tab while the copy is pending -> no picker
    tty.stdin.write('a');
    await waitUntil(() => release.length === 1, 3000, 15, 'pending clipboard copy (tab case)');
    ctl.state.tab = 0;
    await settle();
    assert.equal(ctl.state.actionMenu ?? null, null, 'picker must not open after leaving the Doctor tab');

    // c) control: user stays on the same tab and finding -> picker opens
    ctl.state.tab = 2;
    tty.stdin.write('a');
    await waitUntil(() => release.length === 1, 3000, 15, 'pending clipboard copy (control)');
    await settle();
    await waitUntil(() => ctl.state.actionMenu?.title === 'Troubleshoot with Agent', 3000, 15, 'Ask Agent picker');
  } finally {
    for (const r of release) r(false);
    if (ctl) ctl.exit(0);
  }
});

/** A fail-closed preview: format + size + finding summary, and not one numbered file line. */
function assertMetadataOnly(pv, format) {
  assert.equal(pv.ok, true);
  assert.match(pv.subtitle, /metadata \(redacted\)/);
  assert.ok(pv.text.includes(`Format:   ${format}`), pv.text);
  assert.match(pv.text, /Size:\s+\d/);
  assert.match(pv.text, /Finding:\s+\S/);
  assert.match(pv.text, /Content withheld \(metadata only\)/);
  assert.equal(/^[> ] +\d+ \| /m.test(pv.text), false, `no raw file line can appear:\n${pv.text}`);
  assert.equal(pv.text.includes('Redacted Preview'), false);
}

// ---------------------------------------------------------------------------------------------------
// Regression tests for the second Codex review round (4 P1, 6 P2)
// ---------------------------------------------------------------------------------------------------

test('#280 P1: compact single-line JSON is masked structurally; unparseable JSON falls back to metadata only', () => {
  const tmp = makeTempDir();
  try {
    const headerCanary = 'CompactHeaderCanaryValue0001';
    const envCanary = 'CompactEnvCanaryValue0002';
    const httpCanary = 'CompactHttpHeaderCanary0003';
    const compact = JSON.stringify({
      mcpServers: {
        remote: {
          url: 'https://example.com/mcp',
          headers: { 'X-Client': headerCanary },
          http_headers: { 'X-Other': httpCanary },
          httpHeaders: { 'X-Third': httpCanary },
          env: { PLAIN_NAME: envCanary },
        },
      },
    });
    const mcpPath = path.join(tmp, '.mcp.json');
    fs.writeFileSync(mcpPath, compact);
    const item = { kind: 'mcp-broken', severity: 'error', title: 'MCP remote', harness: 'claude', path: mcpPath };
    const pv = buildRedactedDoctorPreview(item, { homeDir: tmp });
    assertZeroLeaks(pv.text, [headerCanary, envCanary, httpCanary], 'compact JSON preview');
    assert.ok(pv.text.includes('"X-Client": "<REDACTED>"'), 'header value must be masked structurally');
    assert.ok(pv.text.includes('"PLAIN_NAME": "<REDACTED>"'), 'env value must be masked structurally');
    assert.ok(pv.text.includes('"url": "https://example.com/<REDACTED>"'), 'an endpoint shows its origin only');

    // A compact config-secret finding flagged on line 1 stays masked as well
    const secretItem = {
      kind: 'config-secret',
      severity: 'error',
      title: 'Plaintext key in .mcp.json',
      harness: 'claude',
      path: mcpPath,
      secretFinding: { harness: 'claude', line: 1, keyHint: 'PLAIN_NAME', envHint: 'PLAIN_NAME' },
    };
    const spv = buildRedactedDoctorPreview(secretItem, { homeDir: tmp });
    assertZeroLeaks(spv.text, [headerCanary, envCanary, httpCanary], 'compact JSON config-secret preview');

    // JSONC (comments) still parses and is masked structurally
    const jsoncPath = path.join(tmp, 'settings.jsonc');
    fs.writeFileSync(jsoncPath, `// note\n{"env":{"PLAIN_NAME":"${envCanary}"},"model":"visible-model"}`);
    const jpv = buildRedactedDoctorPreview({ ...item, path: jsoncPath }, { homeDir: tmp });
    assertZeroLeaks(jpv.text, [envCanary], 'JSONC preview');
    assert.ok(jpv.text.includes('visible-model') && jpv.text.includes('"PLAIN_NAME": "<REDACTED>"'), jpv.text);

    const brokenPath = path.join(tmp, 'broken.json');
    fs.writeFileSync(brokenPath, `{"headers":{"X-Client":"${headerCanary}"},,}`);
    const bpv = buildRedactedDoctorPreview(
      { kind: 'config-syntax', severity: 'error', title: 'bad json', harness: 'claude', path: brokenPath, configResult: { format: 'json', errorLine: 1 } },
      { homeDir: tmp }
    );
    assert.equal(bpv.ok, true);
    assertZeroLeaks(bpv.text, [headerCanary, 'X-Client'], 'unparseable JSON preview');
    assert.ok(/does not parse/.test(bpv.text), 'unparseable JSON must show the metadata-only notice');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('#280 P1: a YAML file with multiline secret blocks shows a metadata-only preview and no file lines', () => {
  const tmp = makeTempDir();
  try {
    const blockCanary = 'YamlBlockCanaryLineAAAA';
    const envCanary = 'YamlEnvListCanaryBBBB';
    const yamlPath = path.join(tmp, 'config.yaml');
    fs.writeFileSync(
      yamlPath,
      [
        'name: demo',
        'password: |',
        `  ${blockCanary}`,
        `  second-${blockCanary}`,
        'env:',
        '  PLAIN: >',
        `    ${envCanary}`,
        `  - ${envCanary}`,
        'after: visible-marker',
        '',
      ].join('\n')
    );
    const pv = buildRedactedDoctorPreview(
      { kind: 'workspace-approval', severity: 'warn', title: 'yaml', harness: 'claude', path: yamlPath },
      { homeDir: tmp }
    );
    assertZeroLeaks(pv.text, [blockCanary, envCanary, 'visible-marker', 'name: demo'], 'YAML multiline preview');
    assertMetadataOnly(pv, 'YAML');
    assert.match(pv.text, /Lines:\s+9\b/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('#280 P1: gitignore-leak previews never follow symlinks or read outside the audited repository root', (t) => {
  const tmp = makeTempDir();
  try {
    const outsideCanary = 'OutsideRepoCanaryContent0001';
    const repo = path.join(tmp, 'repo');
    const outside = path.join(tmp, 'outside');
    fs.mkdirSync(path.join(repo, '.git'), { recursive: true });
    fs.mkdirSync(outside, { recursive: true });
    fs.writeFileSync(path.join(outside, 'private.md'), `${outsideCanary}\n`);
    fs.writeFileSync(path.join(repo, 'inside.local.md'), 'inside-visible-content\n');
    const linkPath = path.join(repo, 'notes.local.md');
    const linkDir = path.join(repo, 'linked');
    try {
      fs.symlinkSync(path.join(outside, 'private.md'), linkPath);
      fs.symlinkSync(outside, linkDir, 'dir');
    } catch {
      t.skip('symlinks are not available on this host');
      return;
    }
    const mk = (p) => ({
      kind: 'gitignore-leak',
      severity: 'error',
      title: 'Local file is tracked in Git',
      harness: null,
      path: p,
      relPath: path.relative(repo, p),
      suggestedPattern: '*.local.md',
      tracked: true,
    });

    const linkPv = buildRedactedDoctorPreview(mk(linkPath), { homeDir: tmp });
    assertZeroLeaks(linkPv.text, [outsideCanary], 'symlink gitignore-leak preview');
    assert.ok(linkPv.text.includes('Symbolic link'), 'a symlink must show link metadata only');

    const dirPv = buildRedactedDoctorPreview(mk(path.join(linkDir, 'private.md')), { homeDir: tmp });
    assertZeroLeaks(dirPv.text, [outsideCanary], 'symlinked-directory gitignore-leak preview');
    assert.ok(/outside the audited repository root/.test(dirPv.text));

    const okPv = buildRedactedDoctorPreview(mk(path.join(repo, 'inside.local.md')), { homeDir: tmp });
    assert.ok(okPv.text.includes('inside-visible-content'), 'a regular file inside the root still previews');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('#280 P1: an unsafe skill name never reaches a suggested command or the handoff detail', () => {
  const evil = 'x; rm -rf ~ $(id) `whoami`';
  const item = {
    kind: 'skill-override',
    severity: 'info',
    title: `Skill ${evil} (customized override)`,
    detail: `Customized local override — run \`hm skills --diff ${evil}\`.`,
    harness: null,
    path: '/tmp/skills/x/SKILL.md',
    skill: { name: evil, paths: ['/tmp/skills/x/SKILL.md'] },
  };
  const steps = buildTier3RemediationSteps(item).join('\n');
  const prompt = buildRedactedDoctorHandoffPrompt(item);
  for (const out of [steps, prompt]) {
    assertZeroLeaks(out, ['rm -rf', '$(id)', 'whoami', 'hm skills --diff'], 'unsafe skill name output');
    assert.ok(out.includes('[v]'), 'the [v] preview must be offered instead of a command');
  }
  assert.equal(prompt.includes('**Detail:**'), false, 'command-bearing detail must be omitted');

  const safe = { ...item, title: 'Skill good-skill', detail: 'd', skill: { name: 'good-skill', paths: item.skill.paths } };
  assert.ok(buildTier3RemediationSteps(safe).join('\n').includes('`hm skills --diff good-skill`'));
});

test('#280 P2: protected auth JSON previews report size from stat and never read the file', () => {
  const tmp = makeTempDir();
  const origRead = fs.readFileSync;
  try {
    const authPath = path.join(tmp, '.codex', 'auth.json');
    fs.mkdirSync(path.dirname(authPath), { recursive: true });
    fs.writeFileSync(authPath, JSON.stringify({ secretTopLevelKeyName: 'v', other_key_name: 'w' }));
    const reads = [];
    fs.readFileSync = (p, ...rest) => {
      reads.push(String(p));
      return origRead.call(fs, p, ...rest);
    };
    const pv = buildRedactedDoctorPreview(
      { kind: 'config-syntax', severity: 'warn', title: 'auth file', harness: 'codex', path: authPath },
      { homeDir: tmp }
    );
    fs.readFileSync = origRead;
    assert.ok(pv.text.includes('Protected credential file'));
    assert.ok(/Size:\s+\d/.test(pv.text));
    assertZeroLeaks(pv.text, ['secretTopLevelKeyName', 'other_key_name', 'Top-level keys'], 'protected auth preview');
    assert.deepEqual(reads.filter((p) => p.endsWith('auth.json')), [], 'the protected file must not be read');
  } finally {
    fs.readFileSync = origRead;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('#280 P2: gitignore-leak steps point at .gitignore with suggestedPattern, not at the exposed file', () => {
  const item = {
    kind: 'gitignore-leak',
    severity: 'error',
    title: 'Claude local settings is tracked in Git',
    path: '/Users/canaryalice/proj/.claude/settings.local.json',
    relPath: '.claude/settings.local.json',
    suggestedPattern: '.claude/settings.local.json',
    tracked: true,
  };
  const steps = buildTier3RemediationSteps(item);
  assert.ok(steps[0].includes('`.claude/settings.local.json`') && steps[0].includes('`.gitignore`'), steps[0]);
  assert.equal(steps[0].startsWith('Open '), false, 'step 1 must not tell the user to open the exposed file');
  assert.ok(steps[0].includes('Do not edit the exposed file'));
  assert.ok(steps[1].includes('git rm --cached -- <path>'));
  // A pattern with shell metacharacters is not echoed
  const odd = buildTier3RemediationSteps({ ...item, suggestedPattern: '$(id).md' });
  assert.equal(odd.join('\n').includes('$(id)'), false);
});

test('#280 P2: config-secret steps reuse the harness-specific env advice', () => {
  const mk = (harness) => ({
    kind: 'config-secret',
    severity: 'error',
    title: 'Plaintext key',
    harness,
    path: '/tmp/x/config.json',
    secretFinding: { harness, line: 3, envHint: 'OPENAI_API_KEY' },
  });
  const opencode = buildTier3RemediationSteps(mk('opencode')).join('\n');
  assert.ok(opencode.includes('{env:OPENAI_API_KEY}'), opencode);
  assert.equal(opencode.includes('${OPENAI_API_KEY}'), false);
  const codex = buildTier3RemediationSteps(mk('codex')).join('\n');
  assert.ok(codex.includes('env_vars') && codex.includes('bearer_token_env_var'), codex);
  assert.equal(codex.includes('${OPENAI_API_KEY}'), false);
  const claude = buildTier3RemediationSteps(mk('claude')).join('\n');
  assert.ok(claude.includes('${OPENAI_API_KEY}'), claude);
});

test('#280 P2: config previews show the item-aware Tier 2 [diff] action for Windows-backslash TOML findings', () => {
  const tmp = makeTempDir();
  try {
    const tomlPath = path.join(tmp, 'config.toml');
    fs.writeFileSync(tomlPath, 'path = "C:\\Tools\\bin"\n');
    const item = {
      kind: 'config-syntax',
      severity: 'error',
      title: 'config.toml syntax',
      harness: 'codex',
      path: tomlPath,
      configResult: { format: 'toml', errorLine: 1, errorMessage: 'Unescaped Windows backslash in basic string' },
    };
    const tier = getItemFixTier(item);
    assert.equal(tier, 'confirm-with-diff');
    const pv = buildRedactedDoctorPreview(item, { homeDir: tmp, fixTier: tier });
    assert.ok(pv.text.includes('config-syntax [diff]'), pv.text);
    assert.ok(pv.text.includes('Tier 2'));
    assert.equal(pv.text.includes('[manual]'), false, 'a Tier 2 finding must not show [manual]');
    // Diagnostics attach `fixTier` to the item; that is honoured without the option too
    assert.ok(buildRedactedDoctorPreview({ ...item, fixTier: tier }, { homeDir: tmp }).text.includes('[diff]'));
    assert.ok(buildRedactedDoctorPreview(item, { homeDir: tmp }).text.includes('[manual]'));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('#280 P2: Windows profile names that contain spaces are masked completely', () => {
  const cases = [
    'C:\\Users\\Jane Smith\\project\\.mcp.json',
    'C:\\\\Users\\\\Jane Smith\\\\project\\\\.mcp.json',
    'C:/Users/Jane Smith/project/.mcp.json',
    'config at "C:\\Users\\Jane Smith\\AppData\\x.json" failed',
  ];
  for (const raw of cases) {
    const out = redactDoctorText(raw);
    assertZeroLeaks(out, ['Jane', 'Smith'], `Windows spaced profile (${raw})`);
    assert.ok(/project|AppData/.test(out), `the path tail must survive: ${out}`);
  }
  assert.equal(redactDoctorHomePath('C:\\Users\\Jane Smith\\project'), '~/project');
  assert.ok(redactDoctorText('C:\\Users\\Public\\Documents\\x').includes('Public'), 'shared profiles stay visible');
  assert.ok(redactDoctorText('see C:\\Users\\bob for details').includes('for details'));
});

test('#280 P2: [a] does not replace an action menu or modal that opened during the clipboard copy', async () => {
  const tty = makeFakeTty(110, 30);
  let release = [];
  let ctl;
  const item = { key: 'auth:claude:1', kind: 'auth', fixTier: 'manual-guided', severity: 'error', title: 'Auth finding', detail: 'auth missing' };
  try {
    ctl = await startDoctorTui(tty, [item], {
      copyToClipboardAsync: () => new Promise((resolve) => release.push(resolve)),
    });
    const settle = async () => {
      for (const r of release) r(true);
      release = [];
      await new Promise((r) => setTimeout(r, 60));
    };

    tty.stdin.write('a');
    await waitUntil(() => release.length === 1, 3000, 15, 'pending clipboard copy (menu case)');
    const otherMenu = { title: 'Other menu', selected: 0, actions: [{ label: 'noop', run: () => {} }] };
    ctl.state.actionMenu = otherMenu;
    await settle();
    assert.equal(ctl.state.actionMenu, otherMenu, 'an action menu opened mid-copy must not be replaced');
    ctl.state.actionMenu = null;

    tty.stdin.write('a');
    await waitUntil(() => release.length === 1, 3000, 15, 'pending clipboard copy (modal case)');
    ctl.state.showHelp = true;
    await settle();
    assert.equal(ctl.state.actionMenu ?? null, null, 'the picker must not open over another modal');
    ctl.state.showHelp = false;
  } finally {
    for (const r of release) r(false);
    if (ctl) ctl.exit(0);
  }
});

test('#280 pre-commit review: arg-flag values, TOML/YAML inline header containers, deep JSON, hook trust, and focus window', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-280-r3-'));
  try {
    const canary = 'opaqueCanaryValue0123456789';
    const mk = (name, body, kind = 'mcp-broken') => {
      const p = path.join(tmp, name);
      fs.writeFileSync(p, body);
      return { kind, severity: 'error', title: 'MCP', harness: 'claude', path: p };
    };
    const noLeak = (pv, label) => assert.equal(pv.text.includes(canary), false, `${label} must not leak`);

    // Credential as its own array element after a flag, and in `--flag=value` form
    const args = buildRedactedDoctorPreview(
      mk('args.json', JSON.stringify({ mcpServers: { d: { command: 'srv', args: ['--port', '8080', '--token', canary, `--api-key=${canary}`, '-H', canary] } } }, null, 2)),
      { homeDir: tmp, maxLines: 60 }
    );
    noLeak(args, 'JSON args');
    assert.ok(args.text.includes('"8080"'), 'non-secret args stay visible');
    assert.ok(args.text.includes('--api-key=<REDACTED>'));

    // TOML inline table, multiline array, and a section header with a trailing comment
    const toml = buildRedactedDoctorPreview(
      mk(
        'config.toml',
        [
          '[mcp_servers.a]',
          `http_headers = { X-License = "${canary}" }`,
          'env = [',
          `  "${canary}",`,
          ']',
          'url = "https://example.com/mcp"',
          '[mcp_servers.b.http_headers] # licence',
          `X-License = "${canary}"`,
        ].join('\n')
      ),
      { homeDir: tmp, maxLines: 60 }
    );
    noLeak(toml, 'TOML');
    assertMetadataOnly(toml, 'TOML');
    // Assembled at runtime: a literal URL in `.includes()` trips CodeQL js/incomplete-url-substring-sanitization.
    const bodyUrl = ['https:', '', 'example.com', 'mcp'].join('/');
    assert.equal(toml.text.split('\n').some((line) => line.includes(bodyUrl)), false, 'no TOML body line is shown');

    // YAML inline (flow) mapping under a container key, also when it spans lines
    const yaml = buildRedactedDoctorPreview(
      mk('config.yaml', [`headers: {X-License: ${canary}}`, 'env: {', `  PLAIN: ${canary}`, '}', 'url: https://example.com/mcp'].join('\n')),
      { homeDir: tmp, maxLines: 60 }
    );
    noLeak(yaml, 'YAML');
    assertMetadataOnly(yaml, 'YAML');
    assert.equal(yaml.text.split('\n').some((line) => line.includes(bodyUrl)), false, 'no YAML body line is shown');

    // Round 2: hyphen-prefixed token after a flag, dotted TOML key, nested inline containers
    const dashTok = `-${canary}`;
    noLeak(
      buildRedactedDoctorPreview(mk('dash.json', JSON.stringify({ args: ['--token', dashTok] }, null, 2)), { homeDir: tmp }),
      'hyphen-prefixed arg value'
    );
    noLeak(
      buildRedactedDoctorPreview(
        mk('dotted.toml', ['[mcp_servers.a]', `http_headers.X-License = "${canary}"`, `server = { headers = { X-License = "${canary}" } }`].join('\n')),
        { homeDir: tmp }
      ),
      'dotted / nested TOML'
    );
    noLeak(
      buildRedactedDoctorPreview(
        mk('nested.yaml', [`server: {headers: {X-License: ${canary}}}`, `- {X-License: ${canary}}`, 'name: demo'].join('\n')),
        { homeDir: tmp }
      ),
      'nested YAML flow mapping'
    );
    // A hook handoff omits the command line, where a positional credential has no recognizable shape
    const hookPrompt = buildRedactedDoctorHandoffPrompt({
      kind: 'hook-broken',
      severity: 'error',
      title: 'Broken hook',
      detail: `Command not found: notify.sh ${canary}`,
      path: path.join(tmp, 'settings.json'),
      hook: { event: 'PreToolUse' },
    });
    assert.equal(hookPrompt.includes(canary), false, 'hook handoff must omit the command line');

    // Hostile nesting depth must not crash the preview or leak
    const deep = buildRedactedDoctorPreview(mk('deep.json', `${'['.repeat(6000)}"${canary}"${']'.repeat(6000)}`), { homeDir: tmp });
    noLeak(deep, 'deep JSON');

    // hook-broken guidance never tells the agent to execute an unreviewed script
    const steps = buildTier3RemediationSteps({ kind: 'hook-broken', path: path.join(tmp, 'hook.sh'), hook: { event: 'PreToolUse' } }).join('\n');
    assert.equal(/Run the hook command/i.test(steps), false);
    assert.match(steps, /read its source/);
    assert.match(steps, /explicitly trusts/);

    // A small window with a large context still shows the flagged line and its marker
    const lines = Array.from({ length: 100 }, (_, i) => `note ${i + 1}`);
    const focus = buildRedactedDoctorPreview(
      { ...mk('FOCUS.md', lines.join('\n'), 'instruction-size'), line: 50 },
      { homeDir: tmp, maxLines: 8, contextLines: 20 }
    );
    assert.match(focus.text, /> +50 \| note 50/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------------------------------
// Fail-closed preview architecture: metadata only for every non-JSON config file, plus review findings
// ---------------------------------------------------------------------------------------------------

test('#280 fail-closed: TOML, YAML, and other non-JSON config files show metadata only, for every credential layout', () => {
  const tmp = makeTempDir();
  try {
    const canary = 'FailClosedCanaryValue0123456789';
    const bodies = {
      'quoted-header.toml': ['["mcp_servers"."a"."http_headers"]', `"X-License" = "${canary}"`, 'model = "plain-visible-value"'],
      'multiline.toml': ['[mcp_servers.a]', 'note = """', canary, '"""', `args = ["run", "${canary}"]`],
      'sequence.yaml': ['servers:', '  - name: a', '    args:', `      - ${canary}`, `    url: https://u:${canary}@example.com`],
      'anchor.yml': [`base: &b ${canary}`, 'copy: *b', 'plain: >-', `  ${canary}`],
      '.env': [`PLAIN_NAME=${canary}`, `export OTHER="${canary}"`],
      'settings.ini': ['[server]', `value = ${canary}`],
      'hook.sh': ['#!/bin/sh', `curl -u user:${canary} https://example.com`],
      'config': [`opaque ${canary}`],
    };
    const formats = { '.toml': 'TOML', '.yaml': 'YAML', '.yml': 'YAML', '.ini': 'INI', '.sh': 'SH' };
    const kinds = ['config-secret', 'config-syntax', 'mcp-broken', 'hook-broken', 'workspace-approval', 'gitignore-leak'];
    for (const [name, body] of Object.entries(bodies)) {
      const p = path.join(tmp, name);
      fs.writeFileSync(p, `${body.join('\n')}\n`);
      for (const kind of kinds) {
        const pv = buildRedactedDoctorPreview(
          {
            kind,
            severity: 'error',
            title: `Finding in ${name}`,
            harness: 'codex',
            path: p,
            relPath: name,
            secretFinding: kind === 'config-secret' ? { harness: 'codex', line: 2, keyHint: 'X-License', secretType: 'API key' } : undefined,
          },
          { homeDir: tmp }
        );
        const label = `${kind} preview of ${name}`;
        assertZeroLeaks(pv.text, [canary, 'plain-visible-value', 'PLAIN_NAME', 'example.com'], label);
        assert.equal(/^[> ] +\d+ \| /m.test(pv.text), false, `${label}: no raw file line can appear`);
        if (name === '.env') {
          // A dotenv file is a protected credential file: it is not read at all
          assert.match(pv.text, /Protected credential file/, label);
          continue;
        }
        const fmt = formats[path.extname(name)];
        if (fmt) assertMetadataOnly(pv, fmt);
        else assert.match(pv.text, /Content withheld \(metadata only\)/, label);
        assert.match(pv.text, new RegExp(`Lines:\\s+${body.length}\\b`), label);
        assert.ok(pv.text.includes(`Finding:  Finding in ${name}`), label);
        assert.ok(pv.text.includes('Remediation Steps'), 'the remediation steps stay in the preview');
        assert.equal(pv.path.startsWith('~'), true, 'the path is home-redacted');
      }
    }
    // A JSON body in a file with a non-JSON name is masked structurally; when it does not parse, metadata only
    const odd = path.join(tmp, 'servers.conf');
    fs.writeFileSync(odd, `{"env":{"PLAIN":"${canary}"},,}`);
    const oddPv = buildRedactedDoctorPreview({ kind: 'mcp-broken', severity: 'error', title: 'odd', harness: 'claude', path: odd }, { homeDir: tmp });
    assertZeroLeaks(oddPv.text, [canary], 'unparseable JSON-like config');
    assert.match(oddPv.text, /Content withheld \(metadata only\)/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('#280 finding 2: a JSON hook/server command line never enters the [v] preview or the [a] handoff', () => {
  const tmp = makeTempDir();
  try {
    const canary = 'PositionalCanaryCredential0001';
    const settings = path.join(tmp, 'settings.json');
    fs.writeFileSync(
      settings,
      JSON.stringify(
        {
          hooks: {
            PreToolUse: [
              { matcher: 'Bash', hooks: [{ type: 'command', command: `/opt/tools/notify.sh ${canary} --quiet`, timeout: 5 }] },
              { hooks: [{ type: 'command', command: '/opt/tools/lint-hook' }] },
              { hooks: [{ type: 'command', command: `"/Users/Jane Smith/bin/hook.sh"` }] },
            ],
          },
          mcpServers: { a: { command: ['/usr/local/bin/srv', canary], cmd: `run ${canary}` }, b: { command: 'npx', args: ['-y', 'pkg'] } },
        },
        null,
        2
      )
    );
    const item = {
      kind: 'hook-hygiene',
      severity: 'warn',
      title: 'Hook has no timeout',
      detail: `Hook command \`/opt/tools/notify.sh ${canary} --quiet\` has no timeout.`,
      harness: 'claude',
      path: settings,
      hook: { event: 'PreToolUse', command: `/opt/tools/notify.sh ${canary} --quiet` },
    };
    const pv = buildRedactedDoctorPreview(item, { homeDir: tmp, maxLines: 120 });
    assertZeroLeaks(pv.text, [canary, '--quiet', 'notify.sh', 'Jane', 'Smith'], 'hook command preview');
    assert.ok(pv.text.includes('"command": "[redacted command]"'), pv.text);
    assert.ok(pv.text.includes('"command": "lint-hook"'), 'a single-word command keeps its basename only');
    assert.equal(pv.text.includes('/opt/tools'), false, 'the command directory is not shown');
    assert.ok(pv.text.includes('"command": "npx"') && pv.text.includes('"timeout": 5'), 'non-secret structure stays visible');
    assert.ok(pv.text.includes('"srv"') && pv.text.includes('"cmd": "[redacted command]"'), pv.text);

    const prompt = buildRedactedDoctorHandoffPrompt(item, { homeDir: tmp });
    assertZeroLeaks(prompt, [canary, 'notify.sh'], 'hook command handoff');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('#280 finding 1: an instruction-file symlink previews only when its target stays inside the tree that holds it', (t) => {
  const tmp = makeTempDir();
  try {
    const outsideCanary = 'InstructionLinkOutsideCanary0001';
    const repo = path.join(tmp, 'repo');
    const outside = path.join(tmp, 'outside');
    fs.mkdirSync(path.join(repo, '.git'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'pkg'), { recursive: true });
    fs.mkdirSync(path.join(outside, '.git'), { recursive: true });
    fs.writeFileSync(path.join(outside, 'private.md'), `${outsideCanary}\n`);
    fs.writeFileSync(path.join(repo, 'AGENTS.md'), 'inside-agents-visible\n');
    try {
      fs.symlinkSync(path.join(outside, 'private.md'), path.join(repo, 'CLAUDE.md'));
      fs.symlinkSync(path.join('..', 'AGENTS.md'), path.join(repo, 'pkg', 'CLAUDE.md'));
      fs.symlinkSync(path.join(repo, 'CLAUDE.md'), path.join(repo, 'GEMINI.md'));
    } catch {
      t.skip('symlinks are not available on this host');
      return;
    }
    const mk = (p, kind) => ({ kind, severity: 'warn', title: 'CLAUDE.md shadows workspace AGENTS.md', harness: 'claude', path: p });
    for (const kind of ['instruction-shadowing', 'instruction-size', 'instruction-hygiene']) {
      for (const link of ['CLAUDE.md', 'GEMINI.md']) {
        const pv = buildRedactedDoctorPreview(mk(path.join(repo, link), kind), { homeDir: tmp });
        assertZeroLeaks(pv.text, [outsideCanary], `${kind} escaping ${link}`);
        assert.match(pv.text, /link target resolves outside/);
        assert.equal(pv.text.includes('Redacted Preview'), false);
      }
      const inPv = buildRedactedDoctorPreview(mk(path.join(repo, 'pkg', 'CLAUDE.md'), kind), { homeDir: tmp });
      assert.ok(inPv.text.includes('inside-agents-visible'), 'a link that stays inside the repository still previews');
      const plain = buildRedactedDoctorPreview(mk(path.join(repo, 'AGENTS.md'), kind), { homeDir: tmp });
      assert.ok(plain.text.includes('inside-agents-visible'), 'a regular instruction file still previews');
    }
    // An explicit allowed root admits the target
    const allowed = buildRedactedDoctorPreview(mk(path.join(repo, 'CLAUDE.md'), 'instruction-shadowing'), { homeDir: tmp, allowedRoots: [outside] });
    assert.ok(allowed.text.includes(outsideCanary));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('#280 finding 5: gitignore-leak never re-derives the root through a symlinked parent', (t) => {
  const tmp = makeTempDir();
  try {
    const otherCanary = 'OtherRepoCanaryContent0005';
    const repo = path.join(tmp, 'repo');
    const other = path.join(tmp, 'other');
    fs.mkdirSync(path.join(repo, '.git'), { recursive: true });
    // The other tree has its own `.git` below the link, so a walk up from the file finds a root there
    fs.mkdirSync(path.join(other, 'sub', '.git'), { recursive: true });
    fs.writeFileSync(path.join(other, 'sub', 'notes.local.md'), `${otherCanary}\n`);
    fs.writeFileSync(path.join(repo, 'inside.local.md'), 'inside-visible-content\n');
    try {
      fs.symlinkSync(other, path.join(repo, 'linked'), 'dir');
    } catch {
      t.skip('symlinks are not available on this host');
      return;
    }
    const leaked = path.join(repo, 'linked', 'sub', 'notes.local.md');
    const mk = (p, extra = {}) => ({
      kind: 'gitignore-leak',
      severity: 'error',
      title: 'Local file is tracked in Git',
      harness: null,
      path: p,
      relPath: path.relative(repo, p),
      suggestedPattern: '*.local.md',
      tracked: true,
      ...extra,
    });
    const pv = buildRedactedDoctorPreview(mk(leaked), { homeDir: tmp });
    assertZeroLeaks(pv.text, [otherCanary], 'symlinked-parent gitignore-leak preview');
    assert.match(pv.text, /outside the audited repository root/);

    // No recorded root (no relPath, no explicit root): content is withheld, the tree is not walked
    for (const p of [leaked, path.join(repo, 'inside.local.md')]) {
      const noRoot = buildRedactedDoctorPreview(mk(p, { relPath: null }), { homeDir: tmp });
      assertZeroLeaks(noRoot.text, [otherCanary, 'inside-visible-content'], 'gitignore-leak preview without a root');
      assert.match(noRoot.text, /Content withheld/);
    }
    const ok = buildRedactedDoctorPreview(mk(path.join(repo, 'inside.local.md')), { homeDir: tmp });
    assert.ok(ok.text.includes('inside-visible-content'));
    const explicit = buildRedactedDoctorPreview(mk(path.join(repo, 'inside.local.md'), { relPath: null }), { homeDir: tmp, auditRoot: repo });
    assert.ok(explicit.text.includes('inside-visible-content'), 'an explicit audit root is honoured');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('#280 medium: a Windows profile name with spaces is masked at the end of a path and in handoff bundles', () => {
  for (const raw of ['C:\\Users\\Jane Smith', 'C:\\Users\\Jane Smith\\', 'C:/Users/Jane Smith', 'C:\\\\Users\\\\Jane Smith']) {
    assert.equal(redactDoctorHomePath(raw), '~', raw);
  }
  for (const raw of ['cwd is "C:\\Users\\Jane Smith" now', "root 'C:/Users/Jane Smith'", 'home `C:\\Users\\Jane Smith`', '{"home":"C:\\\\Users\\\\Jane Smith"}']) {
    assertZeroLeaks(redactDoctorText(raw), ['Jane', 'Smith'], `quoted trailing profile (${raw})`);
  }
  assert.equal(redactDoctorHomePath('C:\\Users\\Public'), 'C:\\Users\\Public');

  const item = {
    kind: 'instruction-shadowing',
    severity: 'warn',
    title: 'CLAUDE.md shadows workspace AGENTS.md',
    detail: 'C:\\Users\\Jane Smith\\proj\\CLAUDE.md exists alongside C:\\Users\\Jane Smith\\proj\\AGENTS.md in "C:\\Users\\Jane Smith".',
    harness: 'claude',
    path: 'C:\\Users\\Jane Smith\\proj\\CLAUDE.md',
  };
  const prompt = buildRedactedDoctorHandoffPrompt(item);
  assertZeroLeaks(prompt, ['Jane', 'Smith'], 'handoff bundle with a spaced Windows profile');
  assert.ok(prompt.includes('`~/proj/CLAUDE.md`'), prompt);
  assertZeroLeaks(buildTier3RemediationSteps(item).join('\n'), ['Jane', 'Smith'], 'steps with a spaced Windows profile');
  assertZeroLeaks(buildRedactedDoctorPreview({ ...item, path: 'C:\\Users\\Jane Smith' }).text, ['Jane', 'Smith'], 'preview header');
});

test('#280 medium: Markdown previews keep line numbers and the marker aligned when a multiline key is masked', () => {
  const tmp = makeTempDir();
  try {
    const blockCanary = 'MarkdownBlockCanaryAAAA';
    const pemCanary = ['PemBodyCanary', 'Line0123456789abcdefghijklmnop'].join('');
    const mdPath = path.join(tmp, 'CLAUDE.md');
    const src = [
      '# Rules',
      'password: |',
      `  ${blockCanary}`,
      '',
      `  second-${blockCanary}`,
      ['-----BEGIN ', 'RSA PRIVATE KEY-----'].join(''),
      pemCanary,
      `${pemCanary}==`,
      ['-----END ', 'RSA PRIVATE KEY-----'].join(''),
      'api_key:',
      `    ${blockCanary}`,
      'marker line eleven is line 12',
      'tail line',
    ];
    fs.writeFileSync(mdPath, `${src.join('\r\n')}\r\n`);
    const pv = buildRedactedDoctorPreview(
      { kind: 'instruction-size', severity: 'warn', title: 'CLAUDE.md is large', harness: 'claude', path: mdPath, line: 12 },
      { homeDir: tmp, maxLines: 40, contextLines: 20 }
    );
    assertZeroLeaks(pv.text, [blockCanary, pemCanary], 'Markdown multiline preview');
    assert.match(pv.text, /^> 12 \| marker line eleven is line 12$/m, pv.text);
    assert.match(pv.text, /^ {2}13 \| tail line$/m);
    assert.match(pv.text, /^ {3}1 \| # Rules$/m);
    assert.equal(pv.text.includes('line numbers differ'), false);
    const numbered = pv.lines.filter((l) => /^[> ] +\d+ \| /.test(l));
    assert.equal(numbered.length, src.length, 'every source line keeps its own preview line');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('#280 pre-commit review 2: positional args, late symlinks, hook detail, deep command values, POSIX/WSL profiles', (t) => {
  const tmp = makeTempDir();
  try {
    const canary = 'positionalOpaqueCanary0002';
    const mk = (name, body, kind = 'mcp-broken', extra = {}) => {
      const p = path.join(tmp, name);
      fs.writeFileSync(p, body);
      return { kind, severity: 'error', title: 'Finding', harness: 'claude', path: p, ...extra };
    };

    // A positional argument is withheld; a flag name, a short number, and a scoped package stay visible
    const args = buildRedactedDoctorPreview(
      mk('pos.json', JSON.stringify({ mcpServers: { a: { command: 'npx', args: ['-y', '@scope/server-pkg@1.2.3', canary, '--port', '8080', `--dsn=${canary}`, '--retries=3', `-${canary}`] } } }, null, 2)),
      { homeDir: tmp, maxLines: 80 }
    );
    assertZeroLeaks(args.text, [canary], 'positional args preview');
    for (const visible of ['"-y"', '"@scope/server-pkg@1.2.3"', '"--port"', '"8080"', '"--dsn=<REDACTED>"', '"--retries=3"']) {
      assert.ok(args.text.includes(visible), `${visible} stays visible:\n${args.text}`);
    }

    // String-form hook entries and endpoint paths are ordinary strings to a parser: they are withheld by default
    const plain = buildRedactedDoctorPreview(
      mk('strings.json', JSON.stringify({ hooks: { PreToolUse: [`notify.sh ${canary}`, canary] }, mcpServers: { r: { type: 'http', url: `https://mcp.example.com/v1/${canary}/sse?k=${canary}`, note: canary, timeout: 30, enabled: true } } }, null, 2)),
      { homeDir: tmp, maxLines: 80 }
    );
    assertZeroLeaks(plain.text, [canary, 'notify.sh', '/v1/'], 'string-form hook and endpoint path');
    for (const visible of ['"type": "http"', '"url": "https://mcp.example.com/<REDACTED>"', '"timeout": 30', '"enabled": true', '"note": "<REDACTED>"']) {
      assert.ok(plain.text.includes(visible), `${visible} stays visible:\n${plain.text}`);
    }
    // Line numbers stay aligned with a pretty-printed file, without formatting the original tree
    assert.equal(plain.text.includes('line numbers differ'), false);

    // The detail of a hook finding (it holds the command line) is not printed when the file is gone or absent
    for (const p of [path.join(tmp, 'gone', 'settings.json'), '']) {
      const pv = buildRedactedDoctorPreview(
        { kind: 'hook-broken', severity: 'error', title: 'Broken hook', detail: `Command not found: notify.sh ${canary}`, path: p, hook: { event: 'PreToolUse' } },
        { homeDir: tmp }
      );
      assertZeroLeaks(pv.text, [canary, 'notify.sh'], 'hook preview without a readable file');
    }

    // A deep value under `command` does not crash the preview
    const deep = buildRedactedDoctorPreview(mk('deepcmd.json', `{"command":${'['.repeat(6000)}"${canary}"${']'.repeat(6000)}}`), { homeDir: tmp });
    assert.equal(deep.ok, true);
    assertZeroLeaks(deep.text, [canary], 'deep command value');

    // POSIX profile names with spaces in a path field, and WSL UNC profiles in free text
    assert.equal(redactDoctorHomePath('/home/Jane Smith/project/config.json'), '~/project/config.json');
    assert.equal(redactDoctorHomePath('/Users/Jane Smith'), '~');
    assert.ok(redactDoctorHomePath('/Users/Shared/x').includes('Shared'));
    for (const raw of ['\\\\wsl.localhost\\Ubuntu\\home\\janecanary\\work', 'at \\\\wsl$\\Ubuntu\\home\\janecanary now', '"\\\\\\\\wsl.localhost\\\\Ubuntu\\\\home\\\\janecanary\\\\x"']) {
      assertZeroLeaks(redactDoctorText(raw), ['janecanary'], `WSL UNC profile (${raw})`);
    }
    const posixItem = {
      kind: 'config-syntax',
      severity: 'error',
      title: 'bad /home/Jane Smith/project/config.json',
      detail: 'Parse error in /home/Jane Smith/project/config.json near "/home/Jane Smith".',
      path: '/home/Jane Smith/project/config.json',
    };
    assertZeroLeaks(buildRedactedDoctorHandoffPrompt(posixItem), ['Jane', 'Smith'], 'POSIX spaced profile handoff');
    assertZeroLeaks(buildRedactedDoctorPreview(posixItem).text, ['Jane', 'Smith'], 'POSIX spaced profile preview');

    // A config path that became a symlink to prose outside its tree after the scan shows link metadata only
    const outside = path.join(tmp, 'outside');
    const ws = path.join(tmp, 'ws');
    fs.mkdirSync(outside);
    fs.mkdirSync(path.join(ws, '.git'), { recursive: true });
    fs.writeFileSync(path.join(outside, 'private.md'), `${canary}\n`);
    fs.writeFileSync(path.join(outside, 'cfg.json'), JSON.stringify({ model: 'visible-model', env: { A: canary } }));
    try {
      fs.symlinkSync(path.join(outside, 'private.md'), path.join(ws, 'approval.json'));
      fs.symlinkSync(path.join(outside, 'cfg.json'), path.join(ws, 'settings.json'));
    } catch {
      t.skip('symlinks are not available on this host');
      return;
    }
    for (const kind of ['workspace-approval', 'mcp-broken', 'config-syntax', 'skill-override']) {
      const pv = buildRedactedDoctorPreview({ kind, severity: 'warn', title: 'ws', harness: 'claude', path: path.join(ws, 'approval.json') }, { homeDir: tmp });
      assertZeroLeaks(pv.text, [canary], `${kind} late symlink preview`);
      assert.match(pv.text, /link target resolves outside/);
    }
    // A link to a JSON config outside the tree is withheld too, unless the scan recorded that same target
    const linkedItem = { kind: 'mcp-broken', severity: 'warn', title: 'ws', harness: 'claude', path: path.join(ws, 'settings.json') };
    const unrecorded = buildRedactedDoctorPreview(linkedItem, { homeDir: tmp });
    assertZeroLeaks(unrecorded.text, [canary, 'visible-model'], 'unrecorded linked JSON config');
    assert.match(unrecorded.text, /link target resolves outside/);
    recordDoctorScanPath(linkedItem);
    assert.equal(linkedItem.scanRealPath, fs.realpathSync.native(path.join(outside, 'cfg.json')));
    const linked = buildRedactedDoctorPreview(linkedItem, { homeDir: tmp });
    assertZeroLeaks(linked.text, [canary], 'recorded linked JSON config');
    assert.ok(linked.text.includes('visible-model'), 'a dotfiles-style JSON link recorded at scan time still previews');

    // A parent directory that is replaced by a link after the scan: the new target is never shown
    const inst = path.join(ws, 'docs');
    fs.mkdirSync(inst);
    fs.writeFileSync(path.join(inst, 'CLAUDE.md'), 'scan-time-content\n');
    fs.writeFileSync(path.join(outside, 'CLAUDE.md'), `${canary}\n`);
    const instItem = { kind: 'instruction-size', severity: 'warn', title: 'big', harness: 'claude', path: path.join(inst, 'CLAUDE.md') };
    recordDoctorScanPath(instItem);
    assert.ok(buildRedactedDoctorPreview(instItem, { homeDir: tmp }).text.includes('scan-time-content'));
    fs.rmSync(inst, { recursive: true, force: true });
    fs.symlinkSync(outside, inst, 'dir');
    const swapped = buildRedactedDoctorPreview(instItem, { homeDir: tmp });
    assertZeroLeaks(swapped.text, [canary], 'parent directory swapped after the scan');
    assert.match(swapped.text, /different file than at scan time/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
