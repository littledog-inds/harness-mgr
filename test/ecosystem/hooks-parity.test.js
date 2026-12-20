// #635: hook-duplicate same-file detection, hook-broken PATH / relative-base / unset-variable checks,
// and Gemini CLI + Hermes Agent hook discovery across `hm hooks`, Doctor, and the TUI.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { scanHooksAndPlugins, detectBrokenHookScript } from '../../src/ecosystem/hooks.js';
import { createHookCheckContext, expandHookToken } from '../../src/ecosystem/hook-command-check.js';
import { parseHermesHooksYaml } from '../../src/ecosystem/hooks-hermes.js';
import { collectHookHealthItems } from '../../src/doctor/hook-health.js';
import { checkEcosystemHealth } from '../../src/doctor.js';
import { getEcosystemItems, buildEcosystemInspectorPanel, formatHookDuplicateNote } from '../../src/tui/ecosystem.js';
import { stripAnsi } from '../../src/ansi.js';
import { IS_WIN } from '../../src/platform.js';
import { rmTemp } from '../helpers/rm-temp.js';

const BIN_PATH = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'bin', 'hm.js');

function makeSandbox() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-635-'));
  const homeDir = path.join(root, 'home');
  const cwd = path.join(root, 'project');
  const binDir = path.join(root, 'stub-bin');
  for (const d of [homeDir, cwd, binDir]) fs.mkdirSync(d, { recursive: true });
  return { root, homeDir, cwd, binDir };
}

function writeFileEnsure(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, 'utf8');
}

function writeScript(filePath) {
  writeFileEnsure(filePath, IS_WIN ? '@echo off\r\n' : '#!/bin/sh\nexit 0\n');
  if (!IS_WIN) fs.chmodSync(filePath, 0o755);
}

function makeStubs(binDir, names) {
  for (const name of names) writeScript(path.join(binDir, IS_WIN ? `${name}.cmd` : name));
}

const stubEnv = (binDir, extra = {}) => ({ PATH: binDir, PATHEXT: '.CMD;.EXE', ...extra });

// ── 1. Same-file and cross-file duplicates ──

test('#635 hook-duplicate: identical entries inside one settings.json are flagged; distinct ones are not', () => {
  const { root, homeDir, cwd, binDir } = makeSandbox();
  try {
    makeStubs(binDir, ['fmt-tool', 'lint-tool']);
    writeFileEnsure(
      path.join(homeDir, '.claude', 'settings.json'),
      JSON.stringify({
        hooks: {
          // Same command twice under one matcher group, and again in a second group with the same matcher.
          PostToolUse: [
            { matcher: 'Edit', hooks: [{ type: 'command', command: 'fmt-tool --write' }, { type: 'command', command: 'fmt-tool --write' }] },
            { matcher: 'Edit', hooks: [{ type: 'command', command: 'fmt-tool --write' }] },
            // Same command under a different matcher is a different hook.
            { matcher: 'Write', hooks: [{ type: 'command', command: 'fmt-tool --write' }] },
          ],
          // Distinct commands under one event: not duplicates.
          Stop: [{ hooks: [{ type: 'command', command: 'lint-tool a' }, { type: 'command', command: 'lint-tool b' }] }],
          // Disabled copies are not reported by Doctor.
          Notification: [
            { hooks: [{ type: 'command', command: 'lint-tool n', enabled: false }] },
            { hooks: [{ type: 'command', command: 'lint-tool n', enabled: false }] },
          ],
        },
      })
    );
    writeFileEnsure(
      path.join(homeDir, '.cursor', 'hooks.json'),
      JSON.stringify({ version: 1, hooks: { afterFileEdit: [{ command: 'fmt-tool' }, { command: 'fmt-tool' }] } })
    );

    const hooks = scanHooksAndPlugins({ homeDir, cwd, env: stubEnv(binDir) });
    const editDups = hooks.filter((h) => h.harness === 'claude' && h.name === 'PostToolUse (Edit)');
    assert.equal(editDups.length, 3);
    for (const h of editDups) {
      assert.equal(h.sameFileDuplicates, 3);
      assert.equal(h.duplicateStatus, 'identical');
      assert.deepEqual(h.paths, [h.path]);
    }
    const writeHook = hooks.find((h) => h.name === 'PostToolUse (Write)');
    assert.equal(writeHook.sameFileDuplicates, undefined);
    for (const h of hooks.filter((x) => x.event === 'Stop')) assert.equal(h.sameFileDuplicates, undefined);
    const cursorDups = hooks.filter((h) => h.harness === 'cursor' && h.event === 'afterFileEdit');
    assert.ok(cursorDups.every((h) => h.sameFileDuplicates === 2));

    const { items } = collectHookHealthItems(hooks);
    const dupItems = items.filter((it) => it.kind === 'hook-duplicate');
    assert.equal(dupItems.length, 2, JSON.stringify(dupItems.map((d) => d.detail)));
    const claudeDup = dupItems.find((d) => d.harness === 'claude');
    assert.match(claudeDup.detail, /Identical hook defined 3 times in .*settings\.json\./);
    assert.equal(claudeDup.subtitle, 'identical, same file');
    assert.ok(dupItems.some((d) => d.harness === 'cursor' && /2 times/.test(d.detail)));
    assert.equal(
      dupItems.some((d) => /Notification/.test(d.title)),
      false,
      'disabled duplicate hooks must not be reported'
    );

    // Same check through the public Doctor entry point.
    const health = checkEcosystemHealth({ hooks });
    assert.equal(health.items.filter((it) => it.kind === 'hook-duplicate').length, 2);
  } finally {
    rmTemp(root);
  }
});

test('#635 hook-duplicate: cross-file duplicates still report, with per-file copy counts', () => {
  const { root, homeDir, cwd, binDir } = makeSandbox();
  try {
    makeStubs(binDir, ['guard']);
    const cfg = JSON.stringify({ hooks: { PreToolUse: [{ hooks: [{ type: 'command', command: 'guard' }, { type: 'command', command: 'guard' }] }] } });
    writeFileEnsure(path.join(homeDir, '.claude', 'settings.json'), cfg);
    writeFileEnsure(
      path.join(cwd, '.claude', 'settings.json'),
      JSON.stringify({ hooks: { PreToolUse: [{ hooks: [{ type: 'command', command: 'guard' }] }] } })
    );
    const hooks = scanHooksAndPlugins({ homeDir, cwd, env: stubEnv(binDir) });
    const { items } = collectHookHealthItems(hooks);
    const dups = items.filter((it) => it.kind === 'hook-duplicate');
    assert.equal(dups.length, 1, JSON.stringify(dups.map((d) => d.detail)));
    assert.match(dups[0].detail, /^Identical hook defined in 2 locations \(/);
    assert.match(dups[0].detail, /settings\.json ×2/);
    assert.equal(dups[0].paths.length, 2);
  } finally {
    rmTemp(root);
  }
});

// ── 2. hook-broken: bare commands on PATH ──

test('#635 hook-broken: bare command names are checked against PATH (runners included)', () => {
  const { root, homeDir, cwd, binDir } = makeSandbox();
  try {
    makeStubs(binDir, ['present-tool', 'node']);
    writeScript(path.join(cwd, 'scripts', 'ok.js'));
    writeFileEnsure(
      path.join(cwd, '.claude', 'settings.json'),
      JSON.stringify({
        hooks: {
          Present: [{ hooks: [{ type: 'command', command: 'present-tool --flag' }] }],
          Missing: [{ hooks: [{ type: 'command', command: 'missing-tool-635 --flag' }] }],
          EnvPrefixMissing: [{ hooks: [{ type: 'command', command: 'FOO=1 missing-tool-635' }] }],
          RunnerPresent: [{ hooks: [{ type: 'command', command: 'node ./scripts/ok.js' }] }],
          RunnerMissing: [{ hooks: [{ type: 'command', command: 'python3 ./scripts/ok.py' }] }],
          Builtin: [{ hooks: [{ type: 'command', command: 'echo done && exit 0' }] }],
          BuiltinCd: [{ hooks: [{ type: 'command', command: 'cd /tmp' }] }],
          ShellSyntax: [{ hooks: [{ type: 'command', command: '(present-tool)' }] }],
          AbsRunnerMissing: [{ hooks: [{ type: 'command', command: `${path.join(root, 'nope', 'node')} ./scripts/ok.js` }] }],
        },
      })
    );
    const hooks = scanHooksAndPlugins({ homeDir, cwd, env: stubEnv(binDir) });
    const ev = (e) => hooks.find((h) => h.event === e);
    assert.equal(ev('Present').broken, false);
    assert.equal(ev('Missing').broken, true);
    assert.equal(ev('Missing').issue, 'Hook command not found on PATH: missing-tool-635');
    assert.equal(ev('EnvPrefixMissing').broken, true);
    assert.equal(ev('RunnerPresent').broken, false);
    assert.equal(ev('RunnerMissing').broken, true);
    assert.match(ev('RunnerMissing').issue, /not found on PATH: python3/);
    assert.equal(ev('Builtin').broken, false);
    assert.equal(ev('BuiltinCd').broken, false);
    assert.equal(ev('ShellSyntax').broken, false, 'tokens with shell syntax are not probed');
    assert.equal(ev('AbsRunnerMissing').broken, true);
    assert.match(ev('AbsRunnerMissing').issue, /^Missing hook command: /);

    // Doctor subtitle names the failure mode.
    const { items } = collectHookHealthItems(hooks);
    assert.equal(items.find((it) => it.hook?.event === 'Missing').subtitle, 'command not found');
  } finally {
    rmTemp(root);
  }
});

test('#635 hook-broken: unknown PATH leaves bare commands unverified, never broken', () => {
  const ctx = createHookCheckContext({ homeDir: os.tmpdir(), workDir: null, env: { HOME: os.tmpdir() } });
  const res = detectBrokenHookScript('missing-tool-635', { homeDir: os.tmpdir(), scope: 'Global', ctx });
  assert.deepEqual(res, { broken: false, issue: null });
});

test('#635 hook-broken: PATH lookup honors PATHEXT on Windows and exact names elsewhere', () => {
  const { root, binDir } = makeSandbox();
  try {
    writeScript(path.join(binDir, IS_WIN ? 'winonly.CMD' : 'winonly'));
    const ctx = createHookCheckContext({ homeDir: root, env: stubEnv(binDir) });
    assert.equal(ctx.commandExists('winonly'), true);
    assert.equal(ctx.commandExists('winonly-missing'), false);
    if (IS_WIN) {
      assert.equal(ctx.commandExists('WINONLY'), true, 'Windows command lookup is case-insensitive');
    }
  } finally {
    rmTemp(root);
  }
});

// ── 3. hook-broken: relative scripts and base directories ──

test('#635 hook-broken: missing global relative scripts are broken; present ones resolve against the right base', () => {
  const { root, homeDir, cwd, binDir } = makeSandbox();
  try {
    makeStubs(binDir, ['bash']);
    writeScript(path.join(cwd, 'scripts', 'in-project.sh'));
    writeScript(path.join(homeDir, '.cursor', 'hooks', 'cursor-hook.sh'));
    writeFileEnsure(
      path.join(homeDir, '.claude', 'settings.json'),
      JSON.stringify({
        hooks: {
          GlobalRelMissing: [{ hooks: [{ type: 'command', command: './scripts/not-there.sh' }] }],
          GlobalRelRunnerMissing: [{ hooks: [{ type: 'command', command: 'bash scripts/not-there.sh' }] }],
          GlobalRelInProject: [{ hooks: [{ type: 'command', command: './scripts/in-project.sh' }] }],
        },
      })
    );
    // Cursor runs user hooks from ~/.cursor, so `./hooks/x.sh` resolves there.
    writeFileEnsure(
      path.join(homeDir, '.cursor', 'hooks.json'),
      JSON.stringify({
        version: 1,
        hooks: { beforeShellExecution: [{ command: './hooks/cursor-hook.sh' }], stop: [{ command: './hooks/gone.sh' }] },
      })
    );

    const hooks = scanHooksAndPlugins({ homeDir, cwd, env: stubEnv(binDir) });
    const ev = (e) => hooks.find((h) => h.event === e);
    assert.equal(ev('GlobalRelMissing').broken, true);
    assert.match(ev('GlobalRelMissing').issue, /^Missing hook script: \.\/scripts\/not-there\.sh \(relative path not found/);
    assert.equal(ev('GlobalRelRunnerMissing').broken, true);
    assert.equal(ev('GlobalRelInProject').broken, false);
    assert.equal(ev('beforeShellExecution').broken, false);
    assert.equal(ev('stop').broken, true);
  } finally {
    rmTemp(root);
  }
});

test('#635 hook-broken: global $CLAUDE_PROJECT_DIR / $GEMINI_PROJECT_DIR scripts stay unverified when absent', () => {
  const { root, homeDir, cwd, binDir } = makeSandbox();
  try {
    for (const cmd of ['$CLAUDE_PROJECT_DIR/.claude/hooks/x.sh', '${GEMINI_PROJECT_DIR}/.gemini/hooks/x.sh']) {
      const ctx = createHookCheckContext({ homeDir, workDir: cwd, env: stubEnv(binDir) });
      const res = detectBrokenHookScript(cmd, { homeDir, baseDir: homeDir, workDir: cwd, scope: 'Global', ctx });
      assert.equal(res.broken, false, cmd);
    }
  } finally {
    rmTemp(root);
  }
});

// ── 4. hook-broken: unexpanded variables ──

test('#635 hook-broken: unset variables are flagged; set, harness-provided, and dynamic forms are not', () => {
  const { root, homeDir, cwd, binDir } = makeSandbox();
  try {
    makeStubs(binDir, ['bash']);
    const toolDir = path.join(root, 'tools');
    writeScript(path.join(toolDir, 'run.sh'));
    writeFileEnsure(
      path.join(homeDir, '.claude', 'settings.json'),
      JSON.stringify({
        env: { SETTINGS_TOOL_DIR: toolDir },
        hooks: {
          Unset: [{ hooks: [{ type: 'command', command: '$HM_635_UNSET_DIR/run.sh' }] }],
          UnsetBraced: [{ hooks: [{ type: 'command', command: 'bash "${HM_635_UNSET_DIR}/run.sh"' }] }],
          UnsetCommand: [{ hooks: [{ type: 'command', command: '$HM_635_UNSET_BIN --check' }] }],
          FromEnv: [{ hooks: [{ type: 'command', command: '$HM_635_TOOL_DIR/run.sh' }] }],
          FromEnvMissingFile: [{ hooks: [{ type: 'command', command: '$HM_635_TOOL_DIR/absent.sh' }] }],
          FromSettingsEnv: [{ hooks: [{ type: 'command', command: '$SETTINGS_TOOL_DIR/run.sh' }] }],
          InlineAssign: [{ hooks: [{ type: 'command', command: 'HM_635_INLINE=/x bash $HM_635_INLINE/run.sh' }] }],
          PluginRoot: [{ hooks: [{ type: 'command', command: '${CLAUDE_PLUGIN_ROOT}/hooks/run.sh' }] }],
          DefaultValue: [{ hooks: [{ type: 'command', command: '${HM_635_UNSET_DIR:-/opt}/run.sh' }] }],
          CommandSubst: [{ hooks: [{ type: 'command', command: '$(git rev-parse --show-toplevel)/run.sh' }] }],
          Home: [{ hooks: [{ type: 'command', command: '$HOME/.claude/hooks/missing.sh' }] }],
        },
      })
    );
    const hooks = scanHooksAndPlugins({ homeDir, cwd, env: stubEnv(binDir, { HM_635_TOOL_DIR: toolDir }) });
    const ev = (e) => hooks.find((h) => h.event === e);
    for (const e of ['Unset', 'UnsetBraced', 'UnsetCommand']) {
      assert.equal(ev(e).broken, true, e);
      assert.match(ev(e).issue, /^Hook command uses unset variable \$HM_635_UNSET_(?:DIR|BIN)$/, e);
    }
    assert.equal(ev('FromEnv').broken, false);
    assert.equal(ev('FromEnvMissingFile').broken, true);
    assert.match(ev('FromEnvMissingFile').issue, /^Missing hook script: \$HM_635_TOOL_DIR\/absent\.sh/);
    assert.equal(ev('FromSettingsEnv').broken, false, 'settings.json env block feeds hook expansion');
    // The shell expands the command words before an inline NAME=value applies to them.
    assert.equal(ev('InlineAssign').broken, true);
    assert.equal(ev('InlineAssign').issue, 'Hook command uses unset variable $HM_635_INLINE');
    assert.equal(ev('PluginRoot').broken, false);
    assert.equal(ev('DefaultValue').broken, false);
    assert.equal(ev('CommandSubst').broken, false);
    assert.equal(ev('Home').broken, true);
    // Expanded values never leak into the displayed issue text.
    assert.equal(JSON.stringify(hooks).includes(toolDir), false);
  } finally {
    rmTemp(root);
  }
});

test('#635 expandHookToken: %VAR% expands only on Windows; ~ expands to the sandbox home', () => {
  const ctx = createHookCheckContext({ homeDir: path.join(os.tmpdir(), 'h635'), env: { HM_635_WIN: 'C:\\tools' } });
  const pct = expandHookToken('%HM_635_WIN%\\run.cmd', ctx);
  if (IS_WIN) {
    assert.equal(pct.value, 'C:\\tools\\run.cmd');
  } else {
    assert.equal(pct.value, '%HM_635_WIN%\\run.cmd');
    assert.deepEqual(pct.unset, []);
  }
  assert.equal(expandHookToken('~/x.sh', ctx).value, path.join(os.tmpdir(), 'h635', 'x.sh'));
  assert.deepEqual(expandHookToken('$HM_635_NOPE/x', ctx).unset, ['HM_635_NOPE']);
  assert.equal(expandHookToken('$GEMINI_SESSION_ID/x', ctx).dynamic, true);
});

// ── 5. Gemini CLI discovery ──

test('#635 Gemini CLI hooks are scanned from global and workspace settings.json', () => {
  const { root, homeDir, cwd, binDir } = makeSandbox();
  try {
    makeStubs(binDir, ['node']);
    writeScript(path.join(cwd, '.gemini', 'hooks', 'guard.sh'));
    writeFileEnsure(
      path.join(homeDir, '.gemini', 'settings.json'),
      JSON.stringify({
        hooksConfig: { enabled: true, disabled: ['muted-hook'] },
        hooks: {
          BeforeTool: [
            {
              matcher: 'write_file|replace',
              hooks: [
                { name: 'guard', type: 'command', command: '$GEMINI_PROJECT_DIR/.gemini/hooks/guard.sh', timeout: 5000 },
                { name: 'muted-hook', type: 'command', command: './missing-muted.sh' },
              ],
            },
          ],
          AfterAgent: [{ hooks: [{ type: 'command', command: 'node ~/.gemini/hooks/missing.js' }] }],
        },
      })
    );
    writeFileEnsure(
      path.join(cwd, '.gemini', 'settings.json'),
      JSON.stringify({ hooks: { SessionStart: [{ hooks: [{ type: 'command', command: '.gemini/hooks/guard.sh' }] }] } })
    );

    const hooks = scanHooksAndPlugins({ homeDir, cwd, env: stubEnv(binDir) });
    const gemini = hooks.filter((h) => h.harness === 'gemini');
    assert.equal(gemini.length, 4, JSON.stringify(gemini.map((h) => h.id)));
    const guard = gemini.find((h) => h.event === 'BeforeTool' && h.command.includes('guard.sh'));
    assert.equal(guard.name, 'BeforeTool (write_file|replace)');
    assert.equal(guard.scope, 'Global');
    assert.equal(guard.broken, false);
    const muted = gemini.find((h) => h.command === './missing-muted.sh');
    assert.equal(muted.enabled, false, 'hooksConfig.disabled names disable a hook');
    assert.equal(muted.broken, false);
    const after = gemini.find((h) => h.event === 'AfterAgent');
    assert.equal(after.broken, true);
    const ws = gemini.find((h) => h.scope === 'Workspace');
    assert.equal(ws.event, 'SessionStart');
    assert.equal(ws.broken, false);

    const health = checkEcosystemHealth({ hooks });
    const broken = health.items.filter((it) => it.kind === 'hook-broken');
    assert.equal(broken.length, 1);
    assert.equal(broken[0].harness, 'gemini');
  } finally {
    rmTemp(root);
  }
});

test('#635 Gemini CLI: legacy hooks.enabled=false disables all and reserved keys are not events', () => {
  const { root, homeDir, cwd, binDir } = makeSandbox();
  try {
    writeFileEnsure(
      path.join(homeDir, '.gemini', 'settings.json'),
      JSON.stringify({
        hooks: {
          enabled: false,
          disabled: ['x'],
          notifications: true,
          BeforeTool: [{ hooks: [{ type: 'command', command: 'missing-tool-635' }] }],
        },
      })
    );
    const hooks = scanHooksAndPlugins({ homeDir, cwd, env: stubEnv(binDir) });
    const gemini = hooks.filter((h) => h.harness === 'gemini');
    assert.deepEqual(gemini.map((h) => h.event), ['BeforeTool']);
    assert.equal(gemini[0].enabled, false);
    assert.equal(gemini[0].broken, false);
  } finally {
    rmTemp(root);
  }
});

// ── 6. Hermes Agent discovery ──

test('#635 parseHermesHooksYaml reads shell hooks and ignores unrelated blocks', () => {
  const yaml = [
    'model: some-model',
    'hooks_auto_accept: true',
    'hooks:',
    '  pre_tool_call:',
    '    - matcher: "terminal|write_file"',
    '      command: "~/.hermes/agent-hooks/guard.sh"',
    '      timeout: 10',
    '      env:',
    '        command: not-the-command',
    '    - command: ./relative.sh  # trailing comment',
    '      enabled: false',
    '  post_tool_call:',
    '    - ~/.hermes/agent-hooks/log.sh',
    '  on_session_end: []',
    'mcp_servers:',
    '  srv:',
    '    command: not-a-hook',
    '',
  ].join('\r\n');
  const hooks = parseHermesHooksYaml(yaml);
  assert.deepEqual(
    hooks.map(({ event, command, matcher, timeout, enabled }) => ({ event, command, matcher, timeout, enabled })),
    [
      { event: 'pre_tool_call', command: '~/.hermes/agent-hooks/guard.sh', matcher: 'terminal|write_file', timeout: 10, enabled: true },
      { event: 'pre_tool_call', command: './relative.sh', matcher: null, timeout: null, enabled: false },
      { event: 'post_tool_call', command: '~/.hermes/agent-hooks/log.sh', matcher: null, timeout: null, enabled: true },
    ]
  );
  assert.deepEqual(parseHermesHooksYaml(''), []);
  assert.deepEqual(parseHermesHooksYaml('other:\n  hooks:\n    x:\n      - command: y\n'), [], 'only top-level hooks: counts');
});

test('#635 Hermes hooks are scanned from config.yaml and gateway hook dirs, with duplicates and broken scripts', () => {
  const { root, homeDir, cwd, binDir } = makeSandbox();
  try {
    const hermesHome = path.join(homeDir, '.hermes');
    writeScript(path.join(hermesHome, 'agent-hooks', 'guard.sh'));
    writeFileEnsure(
      path.join(hermesHome, 'config.yaml'),
      [
        'hooks:',
        '  pre_tool_call:',
        '    - matcher: terminal',
        '      command: ~/.hermes/agent-hooks/guard.sh',
        '    - matcher: terminal',
        '      command: ~/.hermes/agent-hooks/guard.sh',
        '  post_tool_call:',
        '    - command: ~/.hermes/agent-hooks/missing.sh',
        '',
      ].join('\n')
    );
    writeFileEnsure(path.join(hermesHome, 'hooks', 'notify-slack', 'HOOK.yaml'), 'name: notify-slack\nevents: [agent:end]\n');
    writeFileEnsure(path.join(hermesHome, 'hooks', 'no-manifest', 'handler.py'), 'pass\n');

    const hooks = scanHooksAndPlugins({ homeDir, cwd, hermesHome, env: stubEnv(binDir) });
    const hermes = hooks.filter((h) => h.harness === 'hermes');
    assert.equal(hermes.length, 4, JSON.stringify(hermes.map((h) => h.id)));
    const guards = hermes.filter((h) => h.event === 'pre_tool_call');
    assert.equal(guards.length, 2);
    assert.ok(guards.every((h) => h.name === 'pre_tool_call (terminal)' && h.broken === false && h.sameFileDuplicates === 2));
    const missing = hermes.find((h) => h.event === 'post_tool_call');
    assert.equal(missing.broken, true);
    const gateway = hermes.find((h) => h.event === 'gateway-hook');
    assert.equal(gateway.name, 'notify-slack');

    const health = checkEcosystemHealth({ hooks });
    assert.equal(health.items.filter((it) => it.kind === 'hook-broken' && it.harness === 'hermes').length, 1);
    assert.equal(health.items.filter((it) => it.kind === 'hook-duplicate' && it.harness === 'hermes').length, 1);
  } finally {
    rmTemp(root);
  }
});

// ── 7. Surfaces: TUI and `hm hooks` ──

test('#635 TUI ecosystem rows label Gemini/Hermes hooks and the inspector shows duplicate notes', () => {
  const hooks = [
    { id: 'hook:gemini:Global:BeforeTool:any:1', kind: 'hook', harness: 'gemini', name: 'BeforeTool', event: 'BeforeTool', scope: 'Global', path: '/x/.gemini/settings.json', command: 'guard', enabled: true, broken: false, issue: null, sameFileDuplicates: 2, duplicateStatus: 'identical', paths: ['/x/.gemini/settings.json'] },
    { id: 'hook:hermes:Global:pre_tool_call:any:1', kind: 'hook', harness: 'hermes', name: 'pre_tool_call', event: 'pre_tool_call', scope: 'Global', path: '/x/.hermes/config.yaml', command: 'missing', enabled: true, broken: true, issue: 'Hook command not found on PATH: missing' },
  ];
  const state = { ecosystem: { hooks }, tabFilter: { ecosystem: 'all' }, tabSort: { ecosystem: 'type' } };
  const rows = getEcosystemItems(state);
  const geminiRow = rows.find((r) => r.harnessId === 'gemini');
  const hermesRow = rows.find((r) => r.harnessId === 'hermes');
  assert.equal(geminiRow.source, 'Gemini CLI (Global)');
  assert.equal(hermesRow.source, 'Hermes (Global)');
  assert.equal(hermesRow.hasIssue, true);
  const inspector = stripAnsi(buildEcosystemInspectorPanel(state, geminiRow, 80, 24).join('\n'));
  assert.match(inspector, /defined 2 times in this file/);
  assert.equal(formatHookDuplicateNote({ paths: ['a', 'b'], duplicateStatus: 'identical' }), 'identical copy in 2 config files');
  assert.equal(formatHookDuplicateNote({ paths: ['a'] }), null);
});

test('#635 hm hooks --json lists Gemini and Hermes hooks from the real config paths', () => {
  const { root, homeDir, cwd } = makeSandbox();
  try {
    writeFileEnsure(
      path.join(homeDir, '.gemini', 'settings.json'),
      JSON.stringify({ hooks: { BeforeTool: [{ hooks: [{ type: 'command', command: 'echo gemini-hook' }] }] } })
    );
    const hermesHome = IS_WIN ? path.join(homeDir, 'AppData', 'Local', 'hermes') : path.join(homeDir, '.hermes');
    writeFileEnsure(path.join(hermesHome, 'config.yaml'), 'hooks:\n  on_session_start:\n    - command: echo hermes-hook\n');
    const env = {
      ...process.env,
      HOME: homeDir,
      USERPROFILE: homeDir,
      LOCALAPPDATA: path.join(homeDir, 'AppData', 'Local'),
      XDG_CONFIG_HOME: path.join(homeDir, '.config'),
      XDG_CACHE_HOME: path.join(homeDir, '.cache'),
      NO_COLOR: '1',
    };
    const out = execFileSync(process.execPath, [BIN_PATH, 'hooks', '--json'], { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    const hooks = JSON.parse(out);
    assert.ok(hooks.some((h) => h.harness === 'gemini' && h.event === 'BeforeTool' && h.broken === false));
    assert.ok(hooks.some((h) => h.harness === 'hermes' && h.event === 'on_session_start' && h.broken === false));
  } finally {
    rmTemp(root);
  }
});

// ── 8. Pre-commit review follow-ups ──

test('#635 review: PATH errors show the command as written, never an expanded variable value', () => {
  const { root, homeDir, cwd, binDir } = makeSandbox();
  try {
    const secretLike = 'opaquevalue7f3k9q2';
    const ctx = createHookCheckContext({ homeDir, workDir: cwd, env: stubEnv(binDir, { HOOK_CMD: secretLike }) });
    const res = detectBrokenHookScript('$HOOK_CMD --run', { homeDir, baseDir: cwd, workDir: cwd, ctx });
    assert.equal(res.broken, true);
    assert.equal(res.issue, 'Hook command not found on PATH: $HOOK_CMD');
    assert.equal(res.issue.includes(secretLike), false);
  } finally {
    rmTemp(root);
  }
});

test('#635 review: inline PATH= and settings env.PATH decide where bare commands resolve', () => {
  const { root, homeDir, cwd, binDir } = makeSandbox();
  try {
    const extraBin = path.join(root, 'extra-bin');
    makeStubs(extraBin, ['guard-635']);
    const sep = IS_WIN ? ';' : ':';
    writeFileEnsure(
      path.join(homeDir, '.claude', 'settings.json'),
      JSON.stringify({
        hooks: {
          InlinePath: [{ hooks: [{ type: 'command', command: `PATH=${extraBin} guard-635` }] }],
          InlinePathAppend: [{ hooks: [{ type: 'command', command: `PATH=${extraBin}${sep}$PATH guard-635` }] }],
          InlinePathUnknown: [{ hooks: [{ type: 'command', command: 'PATH=$(brew --prefix)/bin guard-635' }] }],
          NoOverride: [{ hooks: [{ type: 'command', command: 'guard-635' }] }],
        },
      })
    );
    const hooks = scanHooksAndPlugins({ homeDir, cwd, env: stubEnv(binDir) });
    const ev = (e) => hooks.find((h) => h.event === e);
    assert.equal(ev('InlinePath').broken, false);
    assert.equal(ev('InlinePathAppend').broken, false);
    assert.equal(ev('InlinePathUnknown').broken, false, 'an unresolvable PATH override is unknown, not broken');
    assert.equal(ev('NoOverride').broken, true);

    // Claude settings env.PATH applies to every hook in that harness.
    writeFileEnsure(
      path.join(homeDir, '.claude', 'settings.json'),
      JSON.stringify({ env: { PATH: extraBin }, hooks: { Stop: [{ hooks: [{ type: 'command', command: 'guard-635' }] }] } })
    );
    const withEnv = scanHooksAndPlugins({ homeDir, cwd, env: stubEnv(binDir) });
    assert.equal(withEnv.find((h) => h.event === 'Stop').broken, false);
  } finally {
    rmTemp(root);
  }
});

test('#635 review: a same-file duplicate names only its own file, not override peers', () => {
  const { root, homeDir, cwd, binDir } = makeSandbox();
  try {
    makeStubs(binDir, ['guard', 'audit']);
    const globalCfg = path.join(homeDir, '.claude', 'settings.json');
    writeFileEnsure(
      globalCfg,
      JSON.stringify({ hooks: { PreToolUse: [{ hooks: [{ type: 'command', command: 'guard' }, { type: 'command', command: 'guard' }] }] } })
    );
    writeFileEnsure(
      path.join(cwd, '.claude', 'settings.json'),
      JSON.stringify({ hooks: { PreToolUse: [{ hooks: [{ type: 'command', command: 'audit' }] }] } })
    );
    const hooks = scanHooksAndPlugins({ homeDir, cwd, env: stubEnv(binDir) });
    const dups = collectHookHealthItems(hooks).items.filter((it) => it.kind === 'hook-duplicate');
    assert.equal(dups.length, 1, JSON.stringify(dups.map((d) => d.detail)));
    assert.deepEqual(dups[0].paths, [globalCfg]);
    assert.equal(dups[0].detail, `Identical hook defined 2 times in ${globalCfg}.`);
  } finally {
    rmTemp(root);
  }
});

test('#635 review: hooks that share a command but differ in options are not duplicates', () => {
  const { root, homeDir, cwd, binDir } = makeSandbox();
  try {
    makeStubs(binDir, ['guard']);
    writeFileEnsure(
      path.join(homeDir, '.claude', 'settings.json'),
      JSON.stringify({
        hooks: {
          PreToolUse: [{ hooks: [{ type: 'command', command: 'guard', timeout: 5 }, { type: 'command', command: 'guard', timeout: 30 }] }],
          PostToolUse: [
            {
              hooks: [
                { type: 'http', url: 'https://hooks.example.test/h', headers: { 'X-Team': 'a' } },
                { type: 'http', url: 'https://hooks.example.test/h', headers: { 'X-Team': 'b' } },
              ],
            },
          ],
        },
      })
    );
    writeFileEnsure(
      path.join(homeDir, '.cursor', 'hooks.json'),
      JSON.stringify({ version: 1, hooks: { stop: [{ command: 'guard', timeout: 5 }, { command: 'guard', timeout: 9 }] } })
    );
    const hermesHome = path.join(homeDir, '.hermes');
    writeFileEnsure(
      path.join(hermesHome, 'config.yaml'),
      'hooks:\n  pre_tool_call:\n    - command: guard\n      timeout: 5\n    - command: guard\n      timeout: 10\n'
    );
    const hooks = scanHooksAndPlugins({ homeDir, cwd, hermesHome, env: stubEnv(binDir) });
    const withDupes = hooks.filter((h) => h.sameFileDuplicates);
    assert.deepEqual(withDupes.map((h) => h.id), []);
  } finally {
    rmTemp(root);
  }
});

test('#635 review: Hermes lists at the same indent as their event key are parsed', () => {
  const hooks = parseHermesHooksYaml(
    'hooks:\n  pre_tool_call:\n  - matcher: terminal\n    command: ./guard.sh\n  - ./second.sh\n  post_tool_call:\n  - command: ./post.sh\n'
  );
  assert.deepEqual(
    hooks.map((h) => [h.event, h.command, h.matcher]),
    [
      ['pre_tool_call', './guard.sh', 'terminal'],
      ['pre_tool_call', './second.sh', null],
      ['post_tool_call', './post.sh', null],
    ]
  );
});

test('#635 review: builtins match the platform shell (cmd.exe names and case only on Windows)', () => {
  const { root, homeDir, binDir } = makeSandbox();
  try {
    const ctx = createHookCheckContext({ homeDir, env: stubEnv(binDir) });
    const check = (cmd) => detectBrokenHookScript(cmd, { homeDir, baseDir: homeDir, ctx });
    assert.equal(check('echo hi').broken, false);
    assert.equal(check('cd /tmp').broken, false);
    for (const cmd of ['copy a b', 'setlocal', 'ECHO hi']) {
      assert.equal(check(cmd).broken, !IS_WIN, cmd);
    }
  } finally {
    rmTemp(root);
  }
});

test('#635 review: a command missing locally is unknown when PATH also lists a skipped network share', () => {
  const { root, homeDir, binDir } = makeSandbox();
  try {
    makeStubs(binDir, ['local-tool']);
    const share = IS_WIN ? '\\\\hm635-nohost.invalid\\share\\bin' : '//hm635-nohost.invalid/share/bin';
    const sep = IS_WIN ? ';' : ':';
    const ctx = createHookCheckContext({ homeDir, env: { PATH: `${binDir}${sep}${share}`, PATHEXT: '.CMD;.EXE' } });
    assert.equal(ctx.commandExists('local-tool'), true);
    assert.equal(ctx.commandExists('remote-only-tool'), null);
    const res = detectBrokenHookScript('remote-only-tool', { homeDir, baseDir: homeDir, ctx });
    assert.equal(res.broken, false);
  } finally {
    rmTemp(root);
  }
});

test('#635 review: scanEcosystem passes its computed Hermes home to the hook scanner', async () => {
  const { root, homeDir, cwd } = makeSandbox();
  try {
    const { scanEcosystem } = await import('../../src/ecosystem.js');
    // On Windows Hermes lives under Local AppData, which may sit outside the home directory.
    const localAppDataDir = path.join(root, 'redirected-local-appdata');
    const hermesHome = IS_WIN ? path.join(localAppDataDir, 'hermes') : path.join(homeDir, '.hermes');
    writeFileEnsure(path.join(hermesHome, 'config.yaml'), 'hooks:\n  on_session_start:\n    - command: echo hi\n');
    const eco = scanEcosystem({ homeDir, cwd, localAppDataDir, configOffline: true, env: { PATH: '' } });
    assert.ok(eco.hooks.some((h) => h.harness === 'hermes' && h.event === 'on_session_start'));
  } finally {
    rmTemp(root);
  }
});

// ── 9. Pre-commit review follow-ups, round 2 ──

test('#635 review 2: Doctor keeps same-file duplicate groups that differ only in options apart', () => {
  const { root, homeDir, cwd, binDir } = makeSandbox();
  try {
    makeStubs(binDir, ['guard']);
    const five = { type: 'command', command: 'guard', timeout: 5 };
    const thirty = { type: 'command', command: 'guard', timeout: 30 };
    writeFileEnsure(path.join(homeDir, '.claude', 'settings.json'), JSON.stringify({ hooks: { Stop: [{ hooks: [five, five, thirty, thirty] }] } }));
    const hooks = scanHooksAndPlugins({ homeDir, cwd, env: stubEnv(binDir) });
    const dups = collectHookHealthItems(hooks).items.filter((it) => it.kind === 'hook-duplicate');
    assert.equal(dups.length, 2, JSON.stringify(dups.map((d) => d.key)));
  } finally {
    rmTemp(root);
  }
});

test('#635 review 2: shell quoting, inline assignments, and variable script arguments follow shell rules', () => {
  const { root, homeDir, cwd, binDir } = makeSandbox();
  try {
    makeStubs(binDir, ['sh']);
    const toolDir = path.join(root, 'tools');
    writeScript(path.join(toolDir, 'run.sh'));
    writeScript(path.join(cwd, '$LITERAL', 'test.sh'));
    const ctx = createHookCheckContext({ homeDir, workDir: cwd, env: stubEnv(binDir, { ROOT: toolDir }) });
    const check = (cmd) => detectBrokenHookScript(cmd, { homeDir, baseDir: cwd, workDir: cwd, ctx });
    // `sh "$HOOK_SCRIPT"`: a quoted variable names the script.
    assert.equal(check('sh "$HM_635_HOOK_SCRIPT"').issue, 'Hook command uses unset variable $HM_635_HOOK_SCRIPT');
    // An unquoted lone `$VAR` may expand to nothing, so it is not classified.
    assert.equal(check('sh $HM_635_MAYBE_EMPTY').broken, false);
    // Single quotes and `\$` keep `$` literal.
    assert.equal(check("sh './$LITERAL/test.sh'").broken, false);
    assert.equal(check('sh ./\\$LITERAL/test.sh').broken, false);
    const literalMissing = check("sh './$LITERAL/absent.sh'");
    assert.equal(literalMissing.issue, 'Missing hook script: ./$LITERAL/absent.sh');
    // `ROOT=/new sh "$ROOT/run.sh"`: the argument expands with the old ROOT.
    assert.equal(check(`ROOT=${path.join(root, 'elsewhere')} sh "$ROOT/run.sh"`).broken, false);
  } finally {
    rmTemp(root);
  }
});

test('#635 review 2: argv arrays (Codex notify) are checked literally, without shell expansion or builtins', () => {
  const { root, homeDir, cwd, binDir } = makeSandbox();
  try {
    makeStubs(binDir, ['sh']);
    writeScript(path.join(homeDir, 'hook.sh'));
    const ctx = createHookCheckContext({ homeDir, workDir: cwd, env: stubEnv(binDir) });
    const opts = { homeDir, baseDir: cwd, workDir: cwd, scope: 'Global', ctx };
    assert.equal(detectBrokenHookScript(['sh', '$HOME/hook.sh'], opts).broken, true);
    assert.equal(detectBrokenHookScript(['sh', path.join(homeDir, 'hook.sh')], opts).broken, false);
    assert.equal(detectBrokenHookScript(['echo', 'hi'], opts).issue, 'Hook command not found on PATH: echo');

    const codexHome = path.join(homeDir, '.codex');
    writeFileEnsure(path.join(codexHome, 'config.toml'), 'notify = ["sh", "$HOME/hook.sh"]\n');
    const hooks = scanHooksAndPlugins({ homeDir, cwd, env: stubEnv(binDir, { CODEX_HOME: codexHome }) });
    const notify = hooks.find((h) => h.harness === 'codex' && h.event === 'notify');
    assert.equal(notify.broken, true);
  } finally {
    rmTemp(root);
  }
});

test('#635 review 2: relative PATH entries resolve against the hook run directory, not the scanner cwd', () => {
  const { root, homeDir, cwd, binDir } = makeSandbox();
  try {
    makeStubs(path.join(cwd, 'bin'), ['proj-tool-635']);
    const sep = IS_WIN ? ';' : ':';
    const ctx = createHookCheckContext({ homeDir, workDir: cwd, env: stubEnv(binDir) });
    const ws = (cmd) => detectBrokenHookScript(cmd, { homeDir, baseDir: cwd, workDir: cwd, ctx });
    assert.notEqual(process.cwd(), cwd);
    assert.equal(ws(`PATH=./bin${sep}$PATH proj-tool-635`).broken, false);
    assert.equal(ws(`PATH=bin proj-tool-635`).broken, false);
    assert.equal(ws('proj-tool-635').broken, true);
    if (!IS_WIN) {
      // An empty POSIX PATH entry means the current directory.
      const inBin = (cmd) => detectBrokenHookScript(cmd, { homeDir, baseDir: path.join(cwd, 'bin'), workDir: cwd, ctx });
      assert.equal(inBin(`PATH=${binDir}: proj-tool-635`).broken, false);
    }
  } finally {
    rmTemp(root);
  }
});

test('#635 review 2: Hermes literal and folded block scalars are read as the command', () => {
  const hooks = parseHermesHooksYaml(
    [
      'hooks:',
      '  pre_tool_call:',
      '    - command: |',
      '        ./missing.sh --a',
      '        echo x',
      '      timeout: 3',
      '    - matcher: t',
      '      command: >-',
      '        ./folded.sh',
      '        --flag',
      '  post_tool_call:',
      '    - command: x',
      '',
    ].join('\n')
  );
  assert.deepEqual(
    hooks.map((h) => [h.event, h.command, h.matcher, h.timeout]),
    [
      ['pre_tool_call', './missing.sh --a\necho x', null, 3],
      ['pre_tool_call', './folded.sh --flag', 't', null],
      ['post_tool_call', 'x', null, null],
    ]
  );
});

test('#635 review 2: HERMES_HOME selects the Hermes config for hm hooks and scanEcosystem', async () => {
  const { root, homeDir, cwd, binDir } = makeSandbox();
  try {
    const custom = path.join(root, 'custom-hermes');
    writeFileEnsure(path.join(custom, 'config.yaml'), 'hooks:\n  on_session_start:\n    - command: echo custom\n');
    writeFileEnsure(path.join(homeDir, '.hermes', 'config.yaml'), 'hooks:\n  on_session_end:\n    - command: echo default\n');
    const env = stubEnv(binDir, { HERMES_HOME: custom });
    const hooks = scanHooksAndPlugins({ homeDir, cwd, env });
    const events = hooks.filter((h) => h.harness === 'hermes').map((h) => h.event);
    assert.deepEqual(events, ['on_session_start']);
    const { scanEcosystem } = await import('../../src/ecosystem.js');
    const eco = scanEcosystem({ homeDir, cwd, configOffline: true, env });
    assert.deepEqual(eco.hooks.filter((h) => h.harness === 'hermes').map((h) => h.event), ['on_session_start']);
  } finally {
    rmTemp(root);
  }
});

// ── 10. Pre-commit review follow-ups, round 3 ──

test('#635 review 3: quoted variable runner args are classified by value; argv names are exact; folding keeps paragraphs', () => {
  const { root, homeDir, cwd, binDir } = makeSandbox();
  try {
    makeStubs(binDir, ['sh']);
    const ctx = createHookCheckContext({ homeDir, workDir: cwd, env: stubEnv(binDir, { MODE: '-c' }) });
    const opts = { homeDir, baseDir: cwd, workDir: cwd, ctx };
    assert.deepEqual(detectBrokenHookScript(`sh "$MODE" 'echo ok'`, opts), { broken: false, issue: null });
    assert.equal(detectBrokenHookScript(['$TOOL'], opts).issue, 'Hook command not found on PATH: $TOOL');
  } finally {
    rmTemp(root);
  }
  const [folded] = parseHermesHooksYaml('hooks:\n  stop:\n    - command: >-\n        echo ready\n\n        ./check.sh\n          --more\n        tail\n');
  assert.equal(folded.command, 'echo ready\n./check.sh\n  --more\ntail');
});

test('#635 review 4: empty quoted script operands are checked; folding keeps breaks next to more-indented lines', () => {
  const { root, homeDir, cwd, binDir } = makeSandbox();
  try {
    makeStubs(binDir, ['sh', 'python3', 'node', 'perl']);
    const ctx = createHookCheckContext({ homeDir, workDir: cwd, env: stubEnv(binDir, { EMPTY_SCRIPT: '' }) });
    const check = (cmd) => detectBrokenHookScript(cmd, { homeDir, baseDir: cwd, workDir: cwd, ctx });
    for (const runner of ['sh']) {
      assert.deepEqual(check(`${runner} "$EMPTY_SCRIPT"`), { broken: true, issue: 'Missing hook script: $EMPTY_SCRIPT' }, runner);
    }
    // node and perl read the program from stdin (python3 is covered in review 6).
    for (const runner of ['node', 'perl']) {
      assert.deepEqual(check(`${runner} "$EMPTY_SCRIPT"`), { broken: false, issue: null }, runner);
    }
  } finally {
    rmTemp(root);
  }
  const [h] = parseHermesHooksYaml('hooks:\n  stop:\n    - command: >\n        a\n          b\n\n        c\n        d\n\n\n        e\n');
  assert.equal(h.command, 'a\n  b\n\nc d\n\ne');
});

test('#635 review 5: sh -s reads commands from stdin, so its operands are not scripts', () => {
  const { root, homeDir, cwd, binDir } = makeSandbox();
  try {
    makeStubs(binDir, ['sh', 'bash']);
    const ctx = createHookCheckContext({ homeDir, workDir: cwd, env: stubEnv(binDir, { EMPTY: '' }) });
    const check = (cmd) => detectBrokenHookScript(cmd, { homeDir, baseDir: cwd, workDir: cwd, ctx });
    for (const cmd of ['sh -s "$EMPTY"', 'sh -s ./not-a-script.sh', 'bash -es ./x.sh', 'sh -xs arg']) {
      assert.deepEqual(check(cmd), { broken: false, issue: null }, cmd);
    }
    // Single-dash long options that contain an "s" are not -s.
    assert.equal(check('bash -posix ./missing.sh').broken, true);
    assert.equal(check('sh -e ./missing.sh').broken, true);
  } finally {
    rmTemp(root);
  }
});

test('#635 review 6: zsh -o values are not stdin mode; bash -os is; python3 "" stays unknown', () => {
  const { root, homeDir, cwd, binDir } = makeSandbox();
  try {
    makeStubs(binDir, ['zsh', 'bash', 'python3']);
    const ctx = createHookCheckContext({ homeDir, workDir: cwd, env: stubEnv(binDir, { EMPTY: '', OPT: 'errexit' }) });
    const check = (cmd) => detectBrokenHookScript(cmd, { homeDir, baseDir: cwd, workDir: cwd, ctx });
    assert.equal(check('zsh -oshwordsplit ./missing.sh').broken, true);
    assert.equal(check('zsh -o shwordsplit ./missing.sh').broken, true);
    // zsh named stdin options and -O (no value) followed by -s select stdin mode.
    for (const cmd of ['zsh -ostdin ./missing.sh', 'zsh -oSH_IN_STDIN ./missing.sh', 'zsh -o shinstdin ./missing.sh', 'zsh -Os ./missing.sh']) {
      assert.deepEqual(check(cmd), { broken: false, issue: null }, cmd);
    }
    // bash takes the -o value from the next word, so -s in the same cluster still selects stdin.
    assert.deepEqual(check('bash -os "$OPT" ./missing.sh'), { broken: false, issue: null });
    // python3 '' may run __main__.py found through the cwd or PYTHONPATH: unknown, not broken.
    assert.deepEqual(check('python3 "$EMPTY"'), { broken: false, issue: null });
  } finally {
    rmTemp(root);
  }
});

test('#635 review 7: shell options are tracked until the first operand', () => {
  const { root, homeDir, cwd, binDir } = makeSandbox();
  try {
    makeStubs(binDir, ['zsh', 'bash', 'sh']);
    const ctx = createHookCheckContext({ homeDir, workDir: cwd, env: stubEnv(binDir, { MODE: 'stdin', OFF: 'nostdin' }) });
    const check = (cmd) => detectBrokenHookScript(cmd, { homeDir, baseDir: cwd, workDir: cwd, ctx });
    const broken = [
      'bash -_s ./missing.sh',
      'bash -O extglob ./missing.sh',
      'sh -- ./missing.sh',
    ];
    for (const cmd of broken) assert.equal(check(cmd).broken, true, cmd);
    for (const cmd of ['zsh -ostdin -onostdin ./missing.sh', 'zsh -o "$MODE" -o "$OFF" ./missing.sh']) assert.equal(check(cmd).broken, true, cmd);
    const notBroken = ['zsh -o "$MODE" ./missing.sh', 'zsh +o nostdin ./missing.sh', 'zsh -o "$(pick)" ./missing.sh', 'bash -O extglob -s ./x.sh'];
    // bash reads the word after -o as the option name, so a script path there is an invalid name.
    assert.equal(check('bash -onoclobber ./missing.sh').issue, 'Hook command passes an invalid bash option name: ./missing.sh');
    assert.equal(check('bash -o pipefail ./missing.sh').issue, 'Missing hook script: ./missing.sh');
    for (const cmd of notBroken) assert.deepEqual(check(cmd), { broken: false, issue: null }, cmd);
  } finally {
    rmTemp(root);
  }
});

test('#635 review 8: -- and - end options; shell-specific stdin forms stay unknown; unquoted option vars expand', () => {
  const { root, homeDir, cwd, binDir } = makeSandbox();
  try {
    makeStubs(binDir, ['zsh', 'bash', 'sh']);
    const ctx = createHookCheckContext({ homeDir, workDir: cwd, env: stubEnv(binDir, { MODE: 'pipefail' }) });
    const check = (cmd) => detectBrokenHookScript(cmd, { homeDir, baseDir: cwd, workDir: cwd, ctx });
    for (const cmd of ['sh -- missinghook', 'bash - ./missing.sh', 'zsh - ./missing.sh']) {
      assert.equal(check(cmd).broken, true, cmd);
    }
    for (const cmd of ['zsh -s +s ./missing.sh', 'zsh -s --no-stdin ./missing.sh', 'zsh +-stdin -- ./missing.sh', 'zsh --stdin +-stdin ./missing.sh']) {
      assert.equal(check(cmd).broken, true, cmd);
    }
    assert.deepEqual(check('zsh +-no-stdin -- ./missing.sh'), { broken: false, issue: null });
    for (const cmd of ['bash -s +s ./missing.sh', 'bash -o $MODE -c "echo ok"', 'bash -o $HM_635_UNSET ./x.sh']) {
      assert.deepEqual(check(cmd), { broken: false, issue: null }, cmd);
    }
    assert.equal(check('bash -o $MODE ./missing.sh').issue, 'Missing hook script: ./missing.sh');
  } finally {
    rmTemp(root);
  }
});

test('#635 review 9: shells search PATH for slashless scripts; empty unquoted expansions vanish', () => {
  const { root, homeDir, cwd, binDir } = makeSandbox();
  try {
    makeStubs(binDir, ['bash', 'sh', 'zsh']);
    // An exact, non-executable file name: bash reads it, and PATHEXT does not apply.
    writeFileEnsure(path.join(binDir, 'on-path-script'), 'echo hi\n');
    const ctx = createHookCheckContext({ homeDir, workDir: cwd, env: stubEnv(binDir, { EMPTY: '' }) });
    const check = (cmd) => detectBrokenHookScript(cmd, { homeDir, baseDir: cwd, workDir: cwd, ctx });
    assert.deepEqual(check('bash -- on-path-script'), { broken: false, issue: null });
    assert.deepEqual(check('bash on-path-script.sh'), { broken: true, issue: 'Missing hook script: on-path-script.sh' });
    assert.equal(check('sh -- missinghook').broken, true);
    assert.deepEqual(check('sh -- $HM_635_UNSET'), { broken: false, issue: null });
    // The empty unquoted word vanishes, so ./missing.sh is the script.
    assert.deepEqual(check('sh $EMPTY ./missing.sh'), { broken: true, issue: 'Missing hook script: ./missing.sh' });
    assert.equal(check('sh "$EMPTY"').broken, true, 'a quoted empty word is still an operand');
  } finally {
    rmTemp(root);
  }
});

test('#635 review 10: zsh does not search PATH for scripts; vanished words are skipped after -- and in option values', () => {
  const { root, homeDir, cwd, binDir } = makeSandbox();
  try {
    makeStubs(binDir, ['bash', 'sh', 'zsh']);
    writeFileEnsure(path.join(binDir, 'hook.sh'), 'echo hi\n');
    const ctx = createHookCheckContext({ homeDir, workDir: cwd, env: stubEnv(binDir, { EMPTY: '' }) });
    const check = (cmd) => detectBrokenHookScript(cmd, { homeDir, baseDir: cwd, workDir: cwd, ctx });
    assert.deepEqual(check('bash -- hook.sh'), { broken: false, issue: null });
    assert.equal(check('zsh -- hook.sh').broken, true);
    assert.equal(check('sh -- $EMPTY ./missing.sh').issue, 'Missing hook script: ./missing.sh');
    assert.equal(check('bash -o $EMPTY errexit ./missing.sh').issue, 'Missing hook script: ./missing.sh');
  } finally {
    rmTemp(root);
  }
});

test('#635 review 11: zsh -o PATH_SCRIPT searches PATH; unreadable PATH files do not count', () => {
  const { root, homeDir, cwd, binDir } = makeSandbox();
  try {
    makeStubs(binDir, ['bash', 'zsh']);
    writeFileEnsure(path.join(binDir, 'hook.sh'), 'echo hi\n');
    const ctx = createHookCheckContext({ homeDir, workDir: cwd, env: stubEnv(binDir) });
    const check = (cmd) => detectBrokenHookScript(cmd, { homeDir, baseDir: cwd, workDir: cwd, ctx });
    assert.deepEqual(check('zsh -o PATH_SCRIPT -- hook.sh'), { broken: false, issue: null });
    assert.deepEqual(check('zsh -opathscript hook.sh'), { broken: false, issue: null });
    assert.equal(check('zsh hook.sh').broken, true);
    if (!IS_WIN && process.getuid?.() !== 0) {
      fs.chmodSync(path.join(binDir, 'hook.sh'), 0o000);
      assert.equal(check('bash -- hook.sh').broken, true, 'bash cannot read a mode-000 file');
    }
  } finally {
    rmTemp(root);
  }
});

test('#635 review 12: zsh PATH_SCRIPT follows long options in order and applies to quoted variable scripts', () => {
  const { root, homeDir, cwd, binDir } = makeSandbox();
  try {
    makeStubs(binDir, ['zsh']);
    writeFileEnsure(path.join(binDir, 'hook'), 'echo hi\n');
    const ctx = createHookCheckContext({ homeDir, workDir: cwd, env: stubEnv(binDir, { HOOK_SCRIPT: 'hook' }) });
    const check = (cmd) => detectBrokenHookScript(cmd, { homeDir, baseDir: cwd, workDir: cwd, ctx });
    assert.equal(check('zsh -o PATH_SCRIPT --no-path-script -- hook').broken, true);
    assert.deepEqual(check('zsh --no-path-script -o PATH_SCRIPT -- hook'), { broken: false, issue: null });
    assert.deepEqual(check('zsh --path-script -- hook'), { broken: false, issue: null });
    assert.equal(check('zsh --path-script +-path-script -- hook').broken, true);
    assert.deepEqual(check('zsh +-no-path-script -- hook'), { broken: false, issue: null });
    assert.deepEqual(check('zsh -o PATH_SCRIPT "$HOOK_SCRIPT"'), { broken: false, issue: null });
    assert.equal(check('zsh "$HOOK_SCRIPT"').broken, true);
  } finally {
    rmTemp(root);
  }
});

// ── 11. #706 zsh option-parsing follow-ups ──

test('#706 zsh -o/+o keep hyphens while --name/+-name strip them', () => {
  const { root, homeDir, cwd, binDir } = makeSandbox();
  try {
    makeStubs(binDir, ['zsh']);
    writeFileEnsure(path.join(binDir, 'hook'), 'echo hi\n');
    const ctx = createHookCheckContext({ homeDir, workDir: cwd, env: stubEnv(binDir) });
    const check = (cmd) => detectBrokenHookScript(cmd, { homeDir, baseDir: cwd, workDir: cwd, ctx });
    // Hyphenated names after -o / +o are not normalized by zsh.
    assert.equal(check('zsh -o path-script -- hook').broken, true);
    assert.equal(check('zsh -opath-script -- hook').broken, true);
    assert.equal(check('zsh -o sh-in-stdin ./missing.sh').broken, true);
    assert.equal(check('zsh +o no-stdin ./missing.sh').broken, true);
    // Underscores still normalize for -o / +o, and hyphens still normalize for --name / +-name.
    assert.deepEqual(check('zsh -o path_script -- hook'), { broken: false, issue: null });
    assert.deepEqual(check('zsh +o no_stdin ./missing.sh'), { broken: false, issue: null });
    assert.equal(check('zsh -o path_script +o path_script -- hook').broken, true);
    assert.deepEqual(check('zsh --path-script -- hook'), { broken: false, issue: null });
    assert.equal(check('zsh --path-script +-path-script -- hook').broken, true);
    assert.deepEqual(check('zsh +-no-path-script -- hook'), { broken: false, issue: null });
  } finally {
    rmTemp(root);
  }
});

test('#706 bare +- and short clusters containing b end zsh option parsing', () => {
  const { root, homeDir, cwd, binDir } = makeSandbox();
  try {
    makeStubs(binDir, ['zsh', 'bash']);
    writeFileEnsure(path.join(binDir, 'hook'), 'echo hi\n');
    const ctx = createHookCheckContext({ homeDir, workDir: cwd, env: stubEnv(binDir) });
    const check = (cmd) => detectBrokenHookScript(cmd, { homeDir, baseDir: cwd, workDir: cwd, ctx });
    // Bare +- and short clusters containing b stop later +s from disabling stdin mode.
    for (const cmd of [
      'zsh -s +- +s ./missing.sh',
      'zsh -sb +s ./missing.sh',
      'zsh -bs +s ./missing.sh',
      'zsh -s +b +s ./missing.sh',
      'zsh -s -1b +s ./missing.sh',
      'zsh -bo stdin +s ./missing.sh',
      'zsh -bostdin +s ./missing.sh',
      'zsh -bo path_script hook',
    ]) {
      assert.deepEqual(check(cmd), { broken: false, issue: null }, cmd);
    }
    // Without stdin mode, the word right after +- / -b / +b is the script operand.
    assert.equal(check('zsh +- ./missing.sh').issue, 'Missing hook script: ./missing.sh');
    assert.equal(check('zsh +- +s ./missing.sh').issue, 'Missing hook script: +s');
    assert.equal(check('zsh -b -s ./missing.sh').issue, 'Missing hook script: -s');
    assert.equal(check('zsh -s +bs -s ./missing.sh').issue, 'Missing hook script: -s');
    // `-ob` consumes `b` as the -o option name rather than ending options.
    assert.equal(check('zsh -s -ob +s ./missing.sh').broken, true);
    // bash -b is notify, not end-of-options.
    assert.deepEqual(check('bash -b -s ./missing.sh'), { broken: false, issue: null });
  } finally {
    rmTemp(root);
  }
});

test('#706 long option words expand before matching and stay unknown when expansion is incomplete', () => {
  const { root, homeDir, cwd, binDir } = makeSandbox();
  try {
    makeStubs(binDir, ['zsh', 'bash']);
    writeFileEnsure(path.join(binDir, 'hook'), 'echo hi\n');
    const ctx = createHookCheckContext({
      homeDir,
      workDir: cwd,
      env: stubEnv(binDir, { EMPTY: '', OPT_STDIN: 'stdin', OPT_NO_STDIN: 'no-stdin', OPT_PATH: 'path-script' }),
    });
    const check = (cmd) => detectBrokenHookScript(cmd, { homeDir, baseDir: cwd, workDir: cwd, ctx });
    // Incomplete expansion inside an option word cannot be matched statically: unknown, not broken.
    for (const cmd of [
      'zsh --${HM_706_UNSET}stdin ./missing.sh',
      'zsh "--${HM_706_UNSET}stdin" ./missing.sh',
      'zsh +-no-${HM_706_UNSET}stdin ./missing.sh',
      'zsh -o ${HM_706_UNSET}stdin ./missing.sh',
      'zsh -o${HM_706_UNSET}stdin ./missing.sh',
      'zsh -${HM_706_UNSET}s ./missing.sh',
      'bash -o ${HM_706_UNSET}pipefail ./missing.sh',
    ]) {
      assert.deepEqual(check(cmd), { broken: false, issue: null }, cmd);
    }
    // Known expansions are matched after expansion.
    assert.deepEqual(check('zsh --${EMPTY}stdin ./missing.sh'), { broken: false, issue: null });
    assert.deepEqual(check('zsh --${OPT_STDIN} ./missing.sh'), { broken: false, issue: null });
    assert.deepEqual(check('zsh --${OPT_PATH} -- hook'), { broken: false, issue: null });
    assert.equal(check('zsh -s --${OPT_NO_STDIN} ./missing.sh').broken, true);
    // Single quotes and literal argv arrays keep `$` literal, so expansion does not run.
    assert.equal(check("zsh '--${HM_706_UNSET}stdin' ./missing.sh").broken, true);
    assert.equal(check(['zsh', '--${HM_706_UNSET}stdin', './missing.sh']).broken, true);
  } finally {
    rmTemp(root);
  }
});

test('#706 --version and --help stop the script check before end-of-options', () => {
  const { root, homeDir, cwd, binDir } = makeSandbox();
  try {
    makeStubs(binDir, ['zsh', 'bash', 'sh', 'node']);
    const ctx = createHookCheckContext({ homeDir, workDir: cwd, env: stubEnv(binDir, { FLAG: 'version' }) });
    const check = (cmd) => detectBrokenHookScript(cmd, { homeDir, baseDir: cwd, workDir: cwd, ctx });
    for (const cmd of [
      'zsh --version --no-stdin ./missing.sh',
      'zsh --help --no-stdin ./missing.sh',
      'zsh +-version --no-stdin ./missing.sh',
      'zsh +-help --no-stdin ./missing.sh',
      'zsh --${FLAG} --no-stdin ./missing.sh',
      'bash --version ./missing.sh',
      'bash --help ./missing.sh',
      'bash -version ./missing.sh',
      'bash -help ./missing.sh',
      'sh --version ./missing.sh',
      'sh --help ./missing.sh',
      'node --version ./missing.js',
      'node --help ./missing.js',
    ]) {
      assert.deepEqual(check(cmd), { broken: false, issue: null }, cmd);
    }
    // After end-of-options or after the script operand, --version / --help do not stop the check.
    assert.equal(check('zsh -- --version').issue, 'Missing hook script: --version');
    assert.equal(check('zsh -b --version').issue, 'Missing hook script: --version');
    assert.equal(check('zsh +- --help').issue, 'Missing hook script: --help');
    assert.equal(check('zsh ./missing.sh --version').issue, 'Missing hook script: ./missing.sh');
    // zsh --version / --help are exact and lowercase.
    assert.equal(check('zsh --Version ./missing.sh').broken, true);
    assert.equal(check('zsh --ver-sion ./missing.sh').broken, true);
  } finally {
    rmTemp(root);
  }
});
