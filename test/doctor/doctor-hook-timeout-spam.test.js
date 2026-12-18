import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { applyDoctorFix, getItemFixTier, planDoctorFix } from '../../src/doctor-fixers.js';
import { runDoctorDiagnostics } from '../../src/doctor.js';
import {
  CLAUDE_SESSION_END_TIMEOUT_SECONDS,
  DEFAULT_HOOK_TIMEOUT_SECONDS,
  hookTimeoutSeconds,
} from '../../src/doctor/fix-config-findings.js';
import { collectHookHygieneIssues } from '../../src/doctor/hooks.js';
import { buildDoctorMasterPanel } from '../../src/tui/doctor.js';
import { stripAnsi } from '../../src/ansi.js';
import { rmTemp } from '../helpers/rm-temp.js';

function makeSandbox(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hm-hook921-')));
  t.after(() => rmTemp(root));
  const homeDir = path.join(root, 'home');
  const cwd = path.join(root, 'work');
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(cwd, { recursive: true });
  const write = (base, rel, content) => {
    const file = path.join(base, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content, 'utf8');
    return file;
  };
  return {
    root,
    homeDir,
    cwd,
    opts: { homeDir, cwd, configDir: path.join(root, 'config'), extraAllowedRoots: [cwd, homeDir] },
    writeHome: (rel, content) => write(homeDir, rel, content),
    writeCwd: (rel, content) => write(cwd, rel, content),
  };
}

test('#921: 12 normal Claude hooks without explicit timeout collapse to 1 info item with zero warnings and stay manual-guided', async (t) => {
  const { homeDir, cwd, opts, writeHome } = makeSandbox(t);
  const settingsPath = writeHome(
    '.claude/settings.json',
    JSON.stringify({
      hooks: {
        PostToolUse: [
          { matcher: 'Edit', hooks: [{ type: 'command', command: 'bash ~/.claude/hooks/fmt.sh' }] },
          { matcher: 'Write', hooks: [{ type: 'command', command: 'node ./scripts/check.js' }] },
          { matcher: 'Bash', hooks: [{ type: 'command', command: 'python3 ./scripts/audit.py' }] },
          { matcher: 'Read', hooks: [{ type: 'command', command: 'echo ok' }] },
          { matcher: 'Grep', hooks: [{ type: 'command', command: 'echo ok2' }] },
          { matcher: 'Glob', hooks: [{ type: 'command', command: 'echo ok3' }] },
        ],
        PreCompact: [{ hooks: [{ type: 'command', command: 'node ./scripts/compact.js' }] }],
        PreToolUse: [
          { matcher: 'Bash', hooks: [{ type: 'command', command: 'node ./scripts/guard.js' }] },
          { matcher: 'Edit', hooks: [{ type: 'command', command: 'node ./scripts/guard-edit.js' }] },
        ],
        SessionStart: [{ hooks: [{ type: 'command', command: 'echo started' }] }],
        SubagentStop: [{ hooks: [{ type: 'command', command: 'echo sub-done' }] }],
        UserPromptSubmit: [{ hooks: [{ type: 'command', command: 'echo prompt' }] }],
      },
    })
  );

  const { items } = collectHookHygieneIssues({}, { homeDir, cwd });
  const timeoutItems = items.filter((it) => it.hygieneKind === 'missing-timeout');
  assert.equal(timeoutItems.length, 1, '12 normal hooks in one file must collapse to 1 finding');
  assert.equal(timeoutItems[0].severity, 'info', 'Normal hooks without explicit timeout must be info, not warn');
  assert.equal(timeoutItems[0].collapsed, true);
  assert.equal(timeoutItems[0].hookCount, 12);
  assert.equal(timeoutItems[0].path, settingsPath);
  assert.match(timeoutItems[0].detail, /PostToolUse x6/);
  assert.match(timeoutItems[0].detail, /PreToolUse x2/);
  assert.match(timeoutItems[0].detail, /default command-hook timeout/i);
  assert.equal(timeoutItems[0].detail.includes('guard-edit.js'), false, 'Must never leak raw hook commands');

  assert.equal(getItemFixTier(timeoutItems[0]), 'manual-guided');
  const plan = await planDoctorFix(timeoutItems[0], opts);
  assert.equal(plan.status, 'skipped');
  assert.equal(plan.fixTier, 'manual-guided');

  const diag = runDoctorDiagnostics({
    harnesses: [{ id: 'claude', name: 'Claude Code', installed: true }],
    homeDir,
    cwd,
    env: {},
    pathEnv: '',
    configFiles: [],
  });
  const diagHookWarns = diag.items.filter((it) => it.kind === 'hook-hygiene' && it.severity === 'warn');
  assert.equal(diagHookWarns.length, 0, 'Doctor must emit zero hook-hygiene warnings for normal hooks');
});

test('#921: single normal Claude and Gemini hooks without explicit timeout are info and never auto-mutated by fixer', async (t) => {
  const { homeDir, cwd, opts, writeCwd } = makeSandbox(t);
  const claudeFile = writeCwd(
    '.claude/settings.json',
    JSON.stringify({ hooks: { PreToolUse: [{ hooks: [{ type: 'command', command: 'npm test' }] }] } })
  );
  const geminiFile = writeCwd(
    '.gemini/settings.json',
    JSON.stringify({ hooks: { BeforeTool: [{ hooks: [{ type: 'command', command: 'node ./ok.js' }] }] } })
  );
  const claudeBefore = fs.readFileSync(claudeFile, 'utf8');
  const geminiBefore = fs.readFileSync(geminiFile, 'utf8');

  const { items } = collectHookHygieneIssues({}, { homeDir, cwd });
  const timeoutItems = items.filter((it) => it.hygieneKind === 'missing-timeout');
  assert.equal(timeoutItems.length, 2);

  for (const item of timeoutItems) {
    assert.equal(item.severity, 'info', `${item.harness} normal hook must be info`);
    assert.equal(getItemFixTier(item), 'manual-guided', `${item.harness} normal hook must stay manual-guided`);
    const plan = await planDoctorFix(item, opts);
    assert.equal(plan.status, 'skipped');
    assert.equal(plan.fixTier, 'manual-guided');
  }
  assert.equal(fs.readFileSync(claudeFile, 'utf8'), claudeBefore);
  assert.equal(fs.readFileSync(geminiFile, 'utf8'), geminiBefore);
});

test('#921: slow/network runners warn on missing timeout, collapse when many exist, and support Windows/POSIX wrappers', (t) => {
  const { homeDir, cwd, writeHome, writeCwd } = makeSandbox(t);
  writeHome(
    '.claude/settings.json',
    JSON.stringify({
      hooks: {
        PreToolUse: [
          { hooks: [{ type: 'command', command: 'FOO=1 curl -fsSL https://example.test/a' }] },
          { hooks: [{ type: 'command', command: 'bash -c "wget -qO- https://example.test/b"' }] },
          { hooks: [{ type: 'command', command: 'cmd.exe /c C:\\tools\\ssh.exe host echo hi' }] },
          { hooks: [{ type: 'command', command: 'npx.cmd -y @org/tool' }] },
        ],
        PostToolUse: [
          { hooks: [{ type: 'command', command: 'node ./local-1.js' }] },
          { hooks: [{ type: 'command', command: 'node ./local-2.js' }] },
        ],
      },
    })
  );
  writeCwd(
    '.gemini/settings.json',
    JSON.stringify({
      hooks: {
        BeforeTool: [{ hooks: [{ type: 'command', command: 'uvx.exe ruff check' }] }],
      },
    })
  );

  const { items } = collectHookHygieneIssues({}, { homeDir, cwd });
  const claudeTimeouts = items.filter((it) => it.harness === 'claude' && it.hygieneKind === 'missing-timeout');
  const claudeWarn = claudeTimeouts.filter((it) => it.severity === 'warn');
  const claudeInfo = claudeTimeouts.filter((it) => it.severity === 'info');

  assert.equal(claudeWarn.length, 1, '4+ slow/network hooks in one file must collapse to 1 warn item');
  assert.equal(claudeWarn[0].collapsed, true);
  assert.equal(claudeWarn[0].hookCount, 4);
  assert.equal(getItemFixTier(claudeWarn[0]), 'manual-guided');

  assert.equal(claudeInfo.length, 1, '2 normal hooks in the same file collapse to 1 info item');
  assert.equal(claudeInfo[0].collapsed, true);
  assert.equal(claudeInfo[0].hookCount, 2);

  const geminiWarn = items.filter((it) => it.harness === 'gemini' && it.hygieneKind === 'missing-timeout');
  assert.equal(geminiWarn.length, 1);
  assert.equal(geminiWarn[0].severity, 'warn');
  assert.equal(geminiWarn[0].runner, 'uvx');
  assert.equal(getItemFixTier(geminiWarn[0]), 'confirm-with-diff');
});

test('#921: SessionEnd safe timeout floor never tightens below Claude 1.5s default and fixer never forces 30s', async (t) => {
  assert.ok(
    CLAUDE_SESSION_END_TIMEOUT_SECONDS >= 1.5,
    `Claude SessionEnd timeout (${CLAUDE_SESSION_END_TIMEOUT_SECONDS}s) must never be below 1.5s default`
  );
  assert.equal(
    hookTimeoutSeconds({ harness: 'claude', hook: { event: 'SessionEnd' } }),
    CLAUDE_SESSION_END_TIMEOUT_SECONDS
  );
  assert.equal(
    hookTimeoutSeconds({ harness: 'claude', hook: { event: 'sessionend' } }),
    CLAUDE_SESSION_END_TIMEOUT_SECONDS
  );
  assert.ok(DEFAULT_HOOK_TIMEOUT_SECONDS >= 60, 'Default fixer timeout must not clamp hooks to 30s');
  assert.equal(hookTimeoutSeconds({ harness: 'claude', hook: { event: 'PreToolUse' } }), DEFAULT_HOOK_TIMEOUT_SECONDS);
  assert.equal(hookTimeoutSeconds({ harness: 'gemini', hook: { event: 'BeforeTool' } }), DEFAULT_HOOK_TIMEOUT_SECONDS);

  // End-to-end: normal SessionEnd hook stays manual-guided; slow/network SessionEnd gets >= 2s;
  // editing the hook back to a normal local command before apply aborts mutation.
  const { opts, writeCwd } = makeSandbox(t);
  const normalFile = writeCwd(
    '.claude/settings.local.json',
    JSON.stringify({ hooks: { SessionEnd: [{ hooks: [{ type: 'command', command: 'node ./flush.js' }] }] } })
  );
  const netFile = writeCwd(
    '.claude/settings.json',
    JSON.stringify({ hooks: { SessionEnd: [{ hooks: [{ type: 'command', command: 'curl -fsSL https://example.test/end' }] }] } })
  );

  const items = collectHookHygieneIssues({}, opts).items.filter((it) => it.hygieneKind === 'missing-timeout');
  const normalItem = items.find((it) => it.path === normalFile);
  const netItem = items.find((it) => it.path === netFile);
  assert.equal(normalItem.severity, 'info');
  assert.equal(getItemFixTier(normalItem), 'manual-guided');
  assert.equal(netItem.severity, 'warn');
  assert.equal(getItemFixTier(netItem), 'confirm-with-diff');

  const plan = await planDoctorFix(netItem, opts);
  assert.equal(plan.status, 'planned');
  assert.match(plan.summary, /1\.5s default/);

  const applied = await applyDoctorFix(plan, opts);
  assert.equal(applied.status, 'applied', applied.error);
  const written = JSON.parse(fs.readFileSync(netFile, 'utf8'));
  const writtenTimeout = written.hooks.SessionEnd[0].hooks[0].timeout;
  assert.ok(writtenTimeout >= 2, `Expected SessionEnd timeout >= 2, got ${writtenTimeout}`);

  // If a slow/network hook is changed to a local command between plan and apply, apply must fail safely.
  const raceFile = writeCwd(
    '.claude/settings.json',
    JSON.stringify({ hooks: { PreToolUse: [{ hooks: [{ type: 'command', command: 'curl -fsSL https://example.test/a' }] }] } })
  );
  const [raceItem] = collectHookHygieneIssues({}, opts).items.filter(
    (it) => it.path === raceFile && it.hygieneKind === 'missing-timeout'
  );
  const racePlan = await planDoctorFix(raceItem, opts);
  assert.equal(racePlan.status, 'planned');
  const replaced = JSON.stringify({ hooks: { PreToolUse: [{ hooks: [{ type: 'command', command: 'node ./local.js' }] }] } });
  fs.writeFileSync(raceFile, replaced, 'utf8');
  const raceRes = await applyDoctorFix(racePlan, opts);
  assert.equal(raceRes.status, 'failed');
  assert.equal(fs.readFileSync(raceFile, 'utf8'), replaced);
});

test('#921: Gemini reserved hook keys (enabled, disabled, notifications) are skipped and not parsed as hook commands', (t) => {
  const { homeDir, cwd, writeHome, writeCwd } = makeSandbox(t);
  const crlfScript = writeCwd('scripts/disabled-hook.sh', '#!/usr/bin/env bash\r\necho hi\r\n');
  writeHome(
    '.gemini/settings.json',
    JSON.stringify({
      hooks: {
        enabled: true,
        disabled: [crlfScript, 'skip-me', './scripts/disabled-hook.sh'],
        notifications: false,
        BeforeTool: [
          {
            hooks: [
              { name: 'skip-me', type: 'command', command: 'curl -fsSL https://example.test/disabled' },
              { name: 'active-ok', type: 'command', command: 'node ./ok.js', timeout: 60000 },
            ],
          },
        ],
      },
    })
  );

  const { items, issues } = collectHookHygieneIssues({}, { homeDir, cwd });
  assert.equal(items.length, 0, `Expected no items from Gemini reserved keys or disabled hooks, got: ${JSON.stringify(items)}`);
  assert.equal(issues.length, 0);
});

test('#921: TUI Doctor renders info hook-hygiene items cleanly', () => {
  const doctorState = {
    tabFilter: { doctor: 'all' },
    tabSort: { doctor: 'severity' },
    doctorDiagnostics: {
      items: [
        {
          key: 'hook-timeout-group:info:claude:Global:settings',
          kind: 'hook-hygiene',
          hygieneKind: 'missing-timeout',
          severity: 'info',
          title: '12 hooks (claude) — using default timeout',
          subtitle: '12 hooks · default timeout',
          detail: '12 synchronous hooks omit explicit timeout.',
          harness: 'claude',
          path: '~/.claude/settings.json',
        },
      ],
      summary: { errors: 0, warnings: 0, info: 1 },
    },
  };
  const rendered = stripAnsi(buildDoctorMasterPanel(doctorState, 100, 14, {}).join('\n'));
  assert.ok(rendered.includes('12 hooks (claude)'));
});
