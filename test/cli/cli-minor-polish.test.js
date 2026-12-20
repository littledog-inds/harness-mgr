// #689: regression tests for all 9 minor CLI ergonomics and stream-consistency polish items.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { setColorPolicy } from '../../src/ansi.js';
import { GLOBAL_FLAGS, ROOT_ALLOWED_FLAGS, createCliContext, parseCliArgs } from '../../src/cli/shared.js';
import {
  generateBashCompletion,
  generateFishCompletion,
  generatePwshCompletion,
  generateZshCompletion,
} from '../../src/cli/completion.js';
import { checkMcpInstallFlags, configureMcpAfterInstall } from '../../src/cli/mcp-install.js';
import { configureLspAfterInstall } from '../../src/cli/lsp-install.js';
import { cmdUninstall } from '../../src/cli/uninstall.js';
import { handleBlockedInstallScriptsCli } from '../../src/cli/packages.js';
import { describeUninstallPlan } from '../../src/tui/actions/uninstall.js';
import { rmTemp } from '../helpers/rm-temp.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const BIN = path.join(ROOT, 'bin', 'hm.js');
const ECOSYSTEM_CLI_URL = pathToFileURL(path.join(ROOT, 'src', 'cli', 'ecosystem.js')).href;
const SHARED_CLI_URL = pathToFileURL(path.join(ROOT, 'src', 'cli', 'shared.js')).href;
const ANSI_URL = pathToFileURL(path.join(ROOT, 'src', 'ansi.js')).href;
// eslint-disable-next-line no-control-regex
const ANSI_RE = /\x1b\[[0-9;]*m/;

function makeSandbox(t, prefix = 'hm-689-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const home = path.join(dir, 'home');
  const configDir = path.join(dir, 'config');
  const cacheDir = path.join(dir, 'cache');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(configDir, { recursive: true });
  fs.mkdirSync(cacheDir, { recursive: true });
  t.after(() => rmTemp(dir));
  const env = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    HM_CONFIG_DIR: configDir,
    HM_NO_AUTO_BACKUP: '1',
    HM_CACHE_DIR: cacheDir,
    HM_DISABLE_HOST_DISCOVERY: '1',
    HM_NO_PATH_CHECK: '1',
    CI: '',
    NO_COLOR: '',
    FORCE_COLOR: '',
  };
  return { dir, home, configDir, cacheDir, env };
}

function runHm(args, env, opts = {}) {
  return spawnSync(process.execPath, [BIN, ...args], {
    env,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: opts.timeout ?? 15_000,
    windowsHide: true,
  });
}

function makeCtx(argv, extra = {}) {
  return { ...createCliContext(parseCliArgs(argv)), ...extra };
}

function writeSkill(rootDir, name, version, body) {
  const dir = path.join(rootDir, name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'SKILL.md'),
    `---\nname: ${name}\ndescription: Test skill\nversion: ${version}\n---\n${body}\n`,
    'utf8'
  );
  return dir;
}

function writeFakeExe(binDir, name, winExt = '.cmd') {
  fs.mkdirSync(binDir, { recursive: true });
  const exePath = path.join(binDir, process.platform === 'win32' ? `${name}${winExt}` : name);
  fs.writeFileSync(
    exePath,
    process.platform === 'win32' ? '@echo off\r\necho 1.0.0\r\n' : '#!/bin/sh\necho 1.0.0\n',
    'utf8'
  );
  if (process.platform !== 'win32') fs.chmodSync(exePath, 0o755);
  return exePath;
}

function captureConsole(fn) {
  const stdout = [];
  const stderr = [];
  const origLog = console.log;
  const origErr = console.error;
  console.log = (...args) => stdout.push(args.join(' '));
  console.error = (...args) => stderr.push(args.join(' '));
  const restore = () => {
    console.log = origLog;
    console.error = origErr;
  };
  try {
    const out = fn();
    if (out && typeof out.then === 'function') {
      return out.then(
        (v) => {
          restore();
          return { value: v, stdout, stderr };
        },
        (err) => {
          restore();
          return { thrown: err, stdout, stderr };
        }
      );
    }
    restore();
    return { value: out, stdout, stderr };
  } catch (err) {
    restore();
    return { thrown: err, stdout, stderr };
  }
}

/** Run `cmdSkills` in an isolated child with `HOME` bound at startup and simulated TTY streams. */
function runSkillsSyncChild(sb, argv, { colorPolicy = { stdout: false, stderr: false }, inputText = null } = {}) {
  const script = `
    import { Readable, Writable } from 'node:stream';
    import { setColorPolicy } from ${JSON.stringify(ANSI_URL)};
    import { createCliContext, parseCliArgs } from ${JSON.stringify(SHARED_CLI_URL)};
    import { cmdSkills } from ${JSON.stringify(ECOSYSTEM_CLI_URL)};
    setColorPolicy(${JSON.stringify(colorPolicy)});
    let stdinRead = false;
    const inputText = ${JSON.stringify(inputText)};
    const stdin = new Readable({
      read() {
        stdinRead = true;
        if (inputText !== null) this.push(inputText);
        this.push(null);
      },
    });
    Object.defineProperty(stdin, 'isTTY', { value: true, configurable: true });
    let stderrBuf = '';
    const stdout = { isTTY: true };
    const stderr = new Writable({
      write(chunk, _enc, cb) {
        stderrBuf += String(chunk);
        cb();
      },
    });
    Object.defineProperty(stderr, 'isTTY', { value: true, configurable: true });
    const ctx = { ...createCliContext(parseCliArgs(${JSON.stringify(argv)})), stdin, stdout, stderr };
    try {
      await cmdSkills(ctx);
      process.stdout.write(JSON.stringify({ ok: true, stdinRead, stderrBuf }) + '\\n');
    } catch (err) {
      process.stdout.write(JSON.stringify({
        ok: false,
        stdinRead,
        stderrBuf,
        code: err?.code ?? null,
        exitCode: err?.exitCode ?? null,
        message: err?.message ?? String(err),
      }) + '\\n');
    }
  `;
  const res = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    env: sb.env,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 15_000,
    windowsHide: true,
  });
  assert.equal(res.status, 0, `child crashed: ${res.stderr}\n${res.stdout}`);
  const lines = res.stdout.trim().split('\n');
  return JSON.parse(lines[lines.length - 1]);
}

// ── Item 1: hm skills sync --yes fails closed on TTY for ambiguous skills ───

test('#689 item 1: hm skills sync --yes on a TTY fails closed to needs-source without prompting', (t) => {
  const sb = makeSandbox(t, 'hm-689-item1-');
  const agentsDir = path.join(sb.home, '.agents', 'skills');
  const claudeDir = path.join(sb.home, '.claude', 'skills');
  writeSkill(agentsDir, 'ambig-skill', '1.0.0', 'Canonical body A');
  writeSkill(claudeDir, 'ambig-skill', '1.0.0', 'Drifted body B');

  const res = runSkillsSyncChild(sb, ['skills', 'sync', 'ambig-skill', '--yes'], { inputText: 'y\n' });

  assert.equal(res.ok, false);
  assert.equal(res.stdinRead, false, 'must not prompt or read stdin when --yes is set');
  assert.equal(res.code, 'NEEDS_SOURCE');
  assert.equal(res.exitCode, 1);
  assert.doesNotMatch(res.stderrBuf, /Make .* canonical copy/i, 'must not emit interactive ambiguous prompt');
  assert.match(fs.readFileSync(path.join(claudeDir, 'ambig-skill', 'SKILL.md'), 'utf8'), /Drifted body B/);

  // Positive control: on the same simulated TTY without --yes, interactive prompt IS shown
  const interactiveRes = runSkillsSyncChild(sb, ['skills', 'sync', 'ambig-skill'], { inputText: 'n\n' });
  assert.equal(interactiveRes.ok, true);
  assert.equal(interactiveRes.stdinRead, true, 'without --yes on TTY, ambiguous skill must prompt');
  assert.match(interactiveRes.stderrBuf, /Equal or unknown versions:/);
});

// ── Item 2: --json on a TTY without --yes says "Cannot prompt in --json mode." ─

test('#689 item 2: hm uninstall --json on a TTY without --yes says Cannot prompt in --json mode', async (t) => {
  const sb = makeSandbox(t, 'hm-689-item2-uninstall-');
  const fakeTool = writeFakeExe(path.join(sb.dir, 'bin'), 'rg');
  const utilItem = { id: 'util-rg', name: 'ripgrep', discoverKind: 'utility', checkCmd: 'rg', npmPkg: 'ripgrep-demo' };
  const baseDeps = {
    homeDir: sb.home,
    resolveTarget: async () => ({ item: utilItem, skillNames: null }),
    planOpts: {
      homeDir: sb.home,
      resolveCommand: () => fakeTool,
      classify: () => 'npm',
    },
    canPromptInteractively: () => true,
  };

  await assert.rejects(
    () => cmdUninstall(makeCtx(['uninstall', 'util-rg', '--json']), baseDeps),
    (err) =>
      err?.exitCode === 2 &&
      err?.code === 'CONFIRMATION_REQUIRED' &&
      err.message.includes('Cannot prompt in --json mode.') &&
      !err.message.includes('Non-interactive terminal detected')
  );

  // --no-input still reports INTERACTION_DISABLED
  await assert.rejects(
    () => cmdUninstall(makeCtx(['uninstall', 'util-rg', '--json', '--no-input']), baseDeps),
    (err) => err?.exitCode === 2 && err?.code === 'INTERACTION_DISABLED'
  );

  // Non-TTY without --json still reports Non-interactive terminal detected
  await assert.rejects(
    () => cmdUninstall(makeCtx(['uninstall', 'util-rg']), { ...baseDeps, canPromptInteractively: () => false }),
    (err) =>
      err?.exitCode === 2 &&
      err?.code === 'CONFIRMATION_REQUIRED' &&
      err.message.includes('Non-interactive terminal detected.')
  );
});

test('#689 item 2: hm skills sync --json on a TTY without --yes says Cannot prompt in --json mode', (t) => {
  const sb = makeSandbox(t, 'hm-689-item2-skills-');
  const agentsDir = path.join(sb.home, '.agents', 'skills');
  const claudeDir = path.join(sb.home, '.claude', 'skills');
  writeSkill(agentsDir, 'clear-skill', '2.0.0', 'Newer canonical v2');
  writeSkill(claudeDir, 'clear-skill', '1.0.0', 'Older copy v1');

  const res = runSkillsSyncChild(sb, ['skills', 'sync', 'clear-skill', '--json']);

  assert.equal(res.ok, false);
  assert.equal(res.exitCode, 2);
  assert.equal(res.code, 'CONFIRMATION_REQUIRED');
  assert.match(res.message, /Cannot prompt in --json mode/);
  assert.doesNotMatch(res.message, /Non-interactive terminal detected/i);
});

// ── Item 3: hm uninstall confirmation prompt only promises backup when one is taken ─

test('#689 item 3: hm uninstall prompt promises backup only when a backup will be taken', async (t) => {
  const sb = makeSandbox(t, 'hm-689-item3-');
  const fakeTool = writeFakeExe(path.join(sb.dir, 'bin'), 'demo-tool');

  // Seed a Claude MCP config for the MCP case and a canonical skill for the skill case
  fs.writeFileSync(
    path.join(sb.home, '.claude.json'),
    JSON.stringify({ mcpServers: { demo: { command: 'demo-tool', args: [] } } }, null, 2),
    'utf8'
  );
  writeSkill(path.join(sb.home, '.agents', 'skills'), 'demo-skill', '1.0.0', 'Demo');

  const cases = [
    {
      label: 'utility (no backup)',
      item: { id: 'util-demo', name: 'Demo Util', discoverKind: 'utility', checkCmd: 'demo-tool', npmPkg: 'demo-tool' },
      skillNames: null,
      expectBackupText: false,
    },
    {
      label: 'lsp (no backup)',
      item: { id: 'lsp-demo', name: 'Demo LSP', discoverKind: 'lsp', checkCmd: 'demo-tool', npmPkg: 'demo-tool' },
      skillNames: null,
      expectBackupText: false,
    },
    {
      label: 'mcp with harness config removal (backup taken)',
      item: {
        id: 'mcp-demo',
        name: 'Demo MCP',
        discoverKind: 'mcp',
        checkCmd: 'demo-tool',
        npmPkg: 'demo-tool',
        mcpConfig: { serverName: 'demo', transport: 'stdio', command: 'demo-tool', args: [] },
      },
      skillNames: null,
      expectBackupText: true,
    },
    {
      label: 'skill (backup taken)',
      item: { id: 'skill-demo', name: 'Demo Skill', discoverKind: 'skill' },
      skillNames: ['demo-skill'],
      expectBackupText: true,
    },
    {
      label: 'harness (backup taken)',
      item: { id: 'claude', name: 'Claude Code', discoverKind: 'harness' },
      skillNames: null,
      extraPlanOpts: {
        classify: () => 'unknown',
        realpathSync: () => '/opt/homebrew/Caskroom/claude-code/1.0.0/claude',
      },
      expectBackupText: true,
    },
  ];

  for (const tc of cases) {
    let promptSeen = null;
    const res = await captureConsole(() =>
      cmdUninstall(makeCtx(['uninstall', tc.item.id]), {
        homeDir: sb.home,
        resolveTarget: async () => ({ item: tc.item, skillNames: tc.skillNames }),
        planOpts: {
          homeDir: sb.home,
          resolveCommand: () => fakeTool,
          classify: () => 'npm',
          ...tc.extraPlanOpts,
        },
        canPromptInteractively: () => true,
        promptConfirm: async (q) => {
          promptSeen = q;
          return false;
        },
      })
    );
    assert.equal(res.thrown, undefined, `${tc.label}: unexpected error ${res.thrown}`);
    assert.ok(typeof promptSeen === 'string', `${tc.label}: expected prompt`);
    assert.equal(
      promptSeen.includes('A backup is taken first.'),
      tc.expectBackupText,
      `${tc.label}: unexpected prompt "${promptSeen}"`
    );
  }

  // TUI describeUninstallPlan matches the same rule
  const utilLines = describeUninstallPlan({ id: 'util-rg', name: 'ripgrep', kind: 'utility', package: { status: 'uninstall', command: 'brew uninstall ripgrep' } }).join('\n');
  assert.doesNotMatch(utilLines, /A backup is taken first/);
  const mcpLines = describeUninstallPlan({
    id: 'mcp-gh',
    name: 'GitHub MCP',
    kind: 'mcp',
    mcp: { harnesses: [{ label: 'Claude', status: 'remove', path: '~/.claude.json', reason: 'removes server' }] },
  }).join('\n');
  assert.match(mcpLines, /A backup is taken first/);
});

// ── Item 4: consistent error message for hm install <non-skill> --no-link ───

test('#689 item 4: --no-link on any non-skill target says --no-link applies only to skill items', () => {
  for (const kind of ['utility', 'mcp', 'lsp', 'harness', 'app']) {
    assert.throws(
      () => checkMcpInstallFlags(makeCtx(['install', 'item', '--no-link']), { discoverKind: kind }),
      (err) =>
        err?.exitCode === 2 &&
        err?.code === 'INVALID_OPTION' &&
        err.message === '--no-link applies only to skill items.' &&
        !err.message.includes('MCP'),
      `expected consistent skill-only error for ${kind}`
    );
  }
  assert.doesNotThrow(() => checkMcpInstallFlags(makeCtx(['install', 'skill-x', '--no-link']), { discoverKind: 'skill' }));
  assert.throws(
    () => checkMcpInstallFlags(makeCtx(['install', 'skill-x', '--no-link', '--harnesses', 'claude']), { discoverKind: 'skill' }),
    (err) => err?.exitCode === 2 && err?.code === 'INVALID_OPTION' && /cannot be combined/.test(err.message)
  );
});

// ── Item 5: interactive conflict context in hm install <mcp>/<lsp> goes to stderr with cErr ─

test('#689 item 5: MCP and LSP interactive conflict context writes to stderr using cErr', async (t) => {
  const sb = makeSandbox(t, 'hm-689-item5-');
  const claudeJson = path.join(sb.home, '.claude.json');
  fs.writeFileSync(
    claudeJson,
    JSON.stringify({ mcpServers: { demo: { command: 'old-cmd', args: [] } } }, null, 2),
    'utf8'
  );

  const target = {
    id: 'mcp-demo',
    name: 'Demo MCP',
    discoverKind: 'mcp',
    mcpConfig: { serverName: 'demo', transport: 'stdio', command: 'new-cmd', args: ['--serve'] },
  };
  const selection = { ids: ['claude'], detected: [{ id: 'claude', label: 'Claude Code', detected: true }], skipped: null };
  const binDir = path.join(sb.dir, 'bin');
  // Exercise the Windows launch check on every OS. Without new-cmd.exe the planner
  // returns "unsupported" before it checks for a conflict.
  fs.mkdirSync(binDir);
  fs.writeFileSync(path.join(binDir, 'new-cmd.exe'), '');
  const runMcp = async () => {
    const result = await captureConsole(() =>
      configureMcpAfterInstall(makeCtx(['install', 'mcp-demo']), target, selection, {
        homeDir: sb.home,
        platform: 'win32',
        env: { PATH: binDir },
        canPromptInteractively: () => true,
        promptConfirm: async () => false,
        guardPreMutation: async () => null,
      })
    );
    assert.ifError(result.thrown);
    const harness = result.value.value.harnesses[0];
    assert.equal(harness.status, 'conflict', harness.reason);
    return result;
  };

  t.after(() => setColorPolicy({ stdout: false, stderr: false }));

  // stdout color OFF, stderr color ON -> conflict context on stderr MUST be styled (cErr), stdout MUST NOT have conflict lines
  setColorPolicy({ stdout: false, stderr: true });
  const colored = await runMcp();
  const conflictErr = colored.stderr.filter((l) => /already has "demo"|old-cmd|new-cmd/.test(l));
  assert.equal(conflictErr.length, 3, `expected 3 conflict lines on stderr, got: ${JSON.stringify(colored.stderr)}`);
  assert.ok(conflictErr.some((l) => ANSI_RE.test(l)), 'stderr conflict lines must use cErr when stderr color is on');
  assert.equal(
    colored.stdout.some((l) => /already has "demo"|old-cmd|new-cmd/.test(l)),
    false,
    'conflict context must not leak to stdout'
  );

  // stdout color ON, stderr color OFF -> stderr conflict lines MUST NOT contain ANSI escapes
  setColorPolicy({ stdout: true, stderr: false });
  const uncolored = await runMcp();
  const plainErr = uncolored.stderr.filter((l) => /already has "demo"|old-cmd|new-cmd/.test(l));
  assert.equal(plainErr.length, 3);
  assert.equal(plainErr.some((l) => ANSI_RE.test(l)), false, 'stderr conflict lines must not use stdout color policy');

  // LSP interactive conflict context also routes to stderr with cErr
  // resolveLspBinary rejects .cmd/.bat/.ps1 script shims on Windows, so emit a .exe stub there.
  writeFakeExe(binDir, 'pyright-langserver', '.exe');
  const opencodeDir = path.join(sb.home, '.config', 'opencode');
  fs.mkdirSync(opencodeDir, { recursive: true });
  fs.writeFileSync(
    path.join(opencodeDir, 'opencode.json'),
    JSON.stringify({ lsp: { pyright: { command: ['old-pyright'] } } }, null, 2),
    'utf8'
  );
  setColorPolicy({ stdout: true, stderr: false });
  const lspRes = await captureConsole(() =>
    configureLspAfterInstall(
      makeCtx(['install', 'lsp-pyright']),
      { id: 'lsp-pyright', name: 'Pyright', discoverKind: 'lsp' },
      { ids: ['opencode'], detected: [{ id: 'opencode', label: 'OpenCode', detected: true }], skipped: null },
      {
        homeDir: sb.home,
        env: { PATH: binDir },
        canPromptInteractively: () => true,
        promptConfirm: async () => false,
        guardPreMutation: async () => null,
      }
    )
  );
  assert.ifError(lspRes.thrown);
  const lspConflictErr = lspRes.stderr.filter((l) => /old-pyright|OpenCode/.test(l));
  assert.ok(lspConflictErr.length >= 2, `expected LSP conflict lines on stderr, got: ${JSON.stringify(lspRes.stderr)}`);
  assert.equal(lspConflictErr.some((l) => ANSI_RE.test(l)), false);
  assert.equal(lspRes.stdout.some((l) => /old-pyright/.test(l)), false);
});

// ── Item 6: stderr previews in ecosystem.js and packages.js use cErr.* ──────

test('#689 item 6: skills sync stderr prompt previews and blocked-script stderr warnings follow stderr color policy', async (t) => {
  const sb = makeSandbox(t, 'hm-689-item6-');
  const agentsDir = path.join(sb.home, '.agents', 'skills');
  const claudeDir = path.join(sb.home, '.claude', 'skills');
  writeSkill(agentsDir, 'diff-skill', '2.0.0', 'Updated body v2');
  writeSkill(claudeDir, 'diff-skill', '1.0.0', 'Legacy body v1');

  t.after(() => setColorPolicy({ stdout: false, stderr: false }));

  // stdout color ON, stderr color OFF -> stderr preview must have ZERO ANSI escapes
  const noColor = runSkillsSyncChild(sb, ['skills', 'sync', 'diff-skill'], {
    colorPolicy: { stdout: true, stderr: false },
    inputText: 'n\n',
  });
  assert.match(noColor.stderrBuf, /diff-skill/);
  assert.equal(ANSI_RE.test(noColor.stderrBuf), false, 'stderr preview must not emit ANSI when stderr color is off');

  // stdout color OFF, stderr color ON -> stderr preview must emit ANSI from cErr
  const withColor = runSkillsSyncChild(sb, ['skills', 'sync', 'diff-skill'], {
    colorPolicy: { stdout: false, stderr: true },
    inputText: 'n\n',
  });
  assert.match(withColor.stderrBuf, /diff-skill/);
  assert.ok(ANSI_RE.test(withColor.stderrBuf), 'stderr preview must emit ANSI via cErr when stderr color is on');

  // packages.js handleBlockedInstallScriptsCli with useStderr: true follows stderr color policy
  setColorPolicy({ stdout: true, stderr: false });
  const stderrLines = [];
  await handleBlockedInstallScriptsCli(
    {
      ok: true,
      hasBlockedInstallScripts: true,
      blockedInstallScripts: [{ spec: 'demo@1.0.0', scripts: 'postinstall' }],
      allowScriptsRemediation: { commands: ['npm pkg set allowScripts=demo'], isGlobal: false },
    },
    makeCtx(['install', 'demo', '--no-input']),
    { log: (m) => stderrLines.push(m), useStderr: true, targetName: 'Demo' }
  );
  assert.ok(stderrLines.length > 0);
  assert.equal(stderrLines.some((l) => ANSI_RE.test(l)), false, 'stderr blocked-scripts lines must not use stdout color policy');
});

// ── Item 7: hm install <id> --dry-run --offline works for bundled catalog ───

test('#689 item 7: hm install <id> --dry-run --offline previews bundled catalog entries without network', (t) => {
  const sb = makeSandbox(t, 'hm-689-item7-');

  for (const args of [
    ['install', 'claude', '--dry-run', '--offline', '--json', '--trace-net'],
    ['install', 'util-ripgrep', '--dry-run', '--offline', '--json', '--trace-net'],
    ['install', 'mcp-github', '--all-harnesses', '--dry-run', '--offline', '--json', '--trace-net'],
  ]) {
    const res = runHm(args, sb.env);
    assert.equal(res.status, 0, `hm ${args.join(' ')} failed: ${res.stderr}\n${res.stdout}`);
    const payload = JSON.parse(res.stdout);
    assert.equal(payload.ok, true);
    assert.equal(payload.dryRun, true);
    assert.doesNotMatch(res.stderr, /https?:\/\//, 'offline dry-run must not attempt network calls');
  }

  // Real install without --dry-run still fails with OFFLINE_MODE
  const realOffline = runHm(['install', 'claude', '--offline', '--json'], sb.env);
  assert.equal(realOffline.status, 1);
  assert.equal(JSON.parse(realOffline.stdout).code, 'OFFLINE_MODE');

  // Unknown item in offline dry-run reports NOT_FOUND without network
  const missing = runHm(['install', 'nonexistent-item-689', '--dry-run', '--offline', '--json', '--trace-net'], sb.env);
  assert.equal(missing.status, 1);
  assert.equal(JSON.parse(missing.stdout).code, 'NOT_FOUND');
  assert.doesNotMatch(missing.stderr, /https?:\/\//);
});

// ── Item 8: -V/--version removed from GLOBAL_FLAGS (root-only & version) ─

test('#689 item 8: -V/--version are root-only in GLOBAL_FLAGS, help, and all 4 shell completions', (t) => {
  const sb = makeSandbox(t, 'hm-689-item8-');

  for (const vf of ['-V', '--version']) {
    assert.equal(GLOBAL_FLAGS.includes(vf), false, `GLOBAL_FLAGS must not include ${vf}`);
    assert.equal(ROOT_ALLOWED_FLAGS.has(vf), true, `ROOT_ALLOWED_FLAGS must include ${vf}`);
  }

  // Subcommand help must omit -V/--version; root help and `version --help` must include them
  const rootHelp = runHm(['--help'], sb.env);
  assert.equal(rootHelp.status, 0);
  const globalBlock = rootHelp.stdout.split('Global Options:')[1]?.split('Root Options:')[0] || '';
  const rootBlock = rootHelp.stdout.split('Root Options:')[1]?.split('Environment:')[0] || '';
  for (const vf of ['-V', '--version']) {
    assert.doesNotMatch(globalBlock, new RegExp(`^\\s+${vf}\\b`, 'm'), `Global Options must omit ${vf}`);
    assert.match(rootBlock, new RegExp(`^\\s+${vf}\\b`, 'm'), `Root Options must list ${vf}`);
  }
  assert.match(globalBlock, /^\s+-v\s+Enable verbose/m);
  assert.doesNotMatch(rootBlock, /^\s+-v\b/m);
  for (const sub of ['status', 'install', 'doctor']) {
    const subHelp = runHm([sub, '--help'], sb.env);
    assert.equal(subHelp.status, 0);
    assert.doesNotMatch(subHelp.stdout, /^\s+(?:-V|--version)\b/m, `hm ${sub} --help must omit version flags`);
  }
  const versionHelp = runHm(['version', '--help'], sb.env);
  assert.equal(versionHelp.status, 0);
  assert.match(versionHelp.stdout, /^\s+--version\b/m);

  // Shell completions: root includes version flags, non-version subcommands do not
  const bash = generateBashCompletion();
  const bashStatusLine = bash.split('\n').find((l) => l.includes('status|ls|list) opts=')) || '';
  assert.match(bashStatusLine, / -v /);
  assert.doesNotMatch(bashStatusLine, /(?:^| )(?:-V|--version)(?: |"|$)/);
  assert.match(bash, /local root_flags="[^"]*--version/);

  const pwsh = generatePwshCompletion();
  const pwshStatusLine = pwsh.split('\n').find((l) => l.includes("'status' = @(")) || '';
  assert.match(pwshStatusLine, /'-v'/);
  assert.doesNotMatch(pwshStatusLine, /'(?:-V|--version)'/);
  assert.match(pwsh, /\$rootOnlyFlags = @\([^)]*'--version'/);

  const zsh = generateZshCompletion();
  const zshStatusBlock = zsh.split('status|ls|list)')[1]?.split(';;')[0] || '';
  assert.match(zshStatusBlock, /'-v\[/);
  assert.doesNotMatch(zshStatusBlock, /'(?:-V|--version)\[/);
  const zshRootBlock = zsh.split('  case "$state" in')[0] || '';
  assert.match(zshRootBlock, /'--version\[/);

  const fish = generateFishCompletion();
  assert.match(fish, /complete -c hm -n __hm_no_command -l version\b/);
  assert.doesNotMatch(fish, /complete -c hm -l version\b/, 'fish must not register --version globally');
  assert.match(fish, /complete -c hm -s v\b/, 'fish must register -v globally for verbose output');
  assert.doesNotMatch(fish, /complete -c hm -s V\b/, 'fish must not register -V globally');
});

// ── Item 9: cold bare piped hm completes quickly without network stalls ─────

test('#689 item 9: cold bare piped hm finishes quickly with zero network requests', (t) => {
  const sb = makeSandbox(t, 'hm-689-item9-');

  const t0 = Date.now();
  const res = runHm(['--trace-net'], { ...sb.env, HM_DEBUG: '1' }, { timeout: 15_000 });
  const elapsedMs = Date.now() - t0;

  assert.equal(res.status, 0, `bare piped hm failed: ${res.stderr}\n${res.stdout}`);
  assert.equal(res.signal, null);
  assert.match(res.stdout, /HARNESS/);
  assert.match(res.stdout, /installed/);
  assert.doesNotMatch(res.stderr, /net:request/, 'cold bare piped hm must not fire live network requests');
  const maxElapsedMs = process.platform === 'win32' ? 10_000 : 5000;
  assert.ok(elapsedMs < maxElapsedMs, `cold bare piped hm took ${elapsedMs}ms (expected < ${maxElapsedMs}ms)`);

  // Bare piped hm --json also skips network requests and returns valid status JSON
  const jsonRes = runHm(['--json', '--trace-net'], { ...sb.env, HM_DEBUG: '1' }, { timeout: 10_000 });
  assert.equal(jsonRes.status, 0, jsonRes.stderr);
  const parsed = JSON.parse(jsonRes.stdout);
  assert.ok(Array.isArray(parsed.harnesses));
  assert.doesNotMatch(jsonRes.stderr, /net:request/);
});
