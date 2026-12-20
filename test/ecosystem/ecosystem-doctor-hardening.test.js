import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

import {
  isUnparsedCommandString,
  parseTomlMcpServers,
  parseYamlMcpServers,
  extractJsonMcpServers,
  groupMcpServers,
  scanEcosystem,
  scanRulesFiles,
  scanHooksAndPlugins,
  resolveSkillByQuery,
  stripJsoncComments as ecoStripJsoncComments,
} from '../../src/ecosystem.js';
import {
  checkEcosystemHealth,
  checkPathAndToolchains,
  checkCacheAndLocks,
  isMacCryptexPath,
  DEFAULT_CACHE_BLOAT_BYTES,
  stripJsoncComments as doctorStripJsoncComments,
} from '../../src/doctor.js';
import {
  computeLineDiff,
  renderUnifiedDiff,
  renderSideBySideDiff,
  compareFilesRedacted,
} from '../../src/diff.js';
import { stripAnsi, visibleLength } from '../../src/ansi.js';
import { IS_WIN } from '../../src/platform.js';
import { rmTemp } from '../helpers/rm-temp.js';

function makeTempSandbox(prefix = 'hm-w4-harden-') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const homeDir = path.join(root, 'home');
  const cwd = path.join(root, 'workspace');
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(cwd, { recursive: true });
  return { root, homeDir, cwd };
}

function writeFileEnsure(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, 'utf8');
}

function makeFakeExecutable(dir, name) {
  fs.mkdirSync(dir, { recursive: true });
  const fileName = IS_WIN && !/\.(?:exe|cmd|bat|ps1)$/i.test(name) ? `${name}.cmd` : name;
  const fullPath = path.join(dir, fileName);
  fs.writeFileSync(fullPath, IS_WIN ? '@echo off\r\n' : '#!/bin/sh\n', 'utf8');
  if (!IS_WIN) fs.chmodSync(fullPath, 0o755);
  return fullPath;
}

// ── Issue #99: macOS .app paths with spaces, disabled MCPs, Claude project MCPs ──

test('#99: isUnparsedCommandString permits explicit spaced .app/exe paths and still rejects inline args/secrets', () => {
  // Permitted path-like strings with spaces
  assert.equal(
    isUnparsedCommandString(
      './Codex Computer Use.app/Contents/SharedSupport/SkyComputerUseClient.app/Contents/MacOS/SkyComputerUseClient',
      false
    ),
    false
  );
  assert.equal(isUnparsedCommandString('/Applications/My App.app/Contents/MacOS/MyApp', false), false);
  assert.equal(isUnparsedCommandString('~/My Apps/Tool.app/Contents/MacOS/Tool', false), false);
  assert.equal(isUnparsedCommandString('../My Tools/bin/server', false), false);
  assert.equal(isUnparsedCommandString('C:\\Program Files (x86)\\Tools\\server.exe', false), false);

  // Rejected unparsed command strings with inline args, flags, env assignments, or positional secrets
  const fakeSk = ['sk', 'ant', 'SuperSecretToken1234567890'].join('-');
  assert.equal(isUnparsedCommandString('/Applications/Test.app/Contents/MacOS/Test private-value', false), true);
  assert.equal(isUnparsedCommandString('/opt/bin/runner private-value script.js', false), true);
  assert.equal(isUnparsedCommandString('C:\\Program Files\\My App\\My Server.exe', false), true);
  assert.equal(isUnparsedCommandString('C:\\Program Files\\My App\\My Server.exe', true), false);
  assert.equal(isUnparsedCommandString('server --token dummy-val', false), true);
  assert.equal(isUnparsedCommandString('/usr/local/bin/server --api-key=secret', false), true);
  assert.equal(isUnparsedCommandString('/usr/local/bin/server secret-positional-arg', false), true);
  assert.equal(isUnparsedCommandString('TOKEN=secret /usr/local/bin/server', false), true);
  assert.equal(isUnparsedCommandString('/usr/bin/node ./server.js', false), true);
  assert.equal(isUnparsedCommandString(`/Applications/My App.app/Contents/MacOS/My App ${fakeSk}`, false), true);
  assert.equal(isUnparsedCommandString('/Applications/My App.app/Contents/MacOS/My App --token abc', false), true);
  assert.equal(isUnparsedCommandString('npx -y @org/mcp', false), true);
});

test('#99: disabled Codex TOML, Hermes YAML, and JSON MCPs are marked disabled and never reported as broken by Doctor', () => {
  const { root, homeDir, cwd } = makeTempSandbox('hm-99-disabled-');
  const fakeSecret = ['sk', 'proj', 'DisabledSecretValue1234567890'].join('-');
  try {
    const binDir = path.join(root, 'bin');
    makeFakeExecutable(binDir, 'ok-mcp');

    const codexToml = [
      '[mcp_servers.computer-use]',
      'command = "./Codex Computer Use.app/Contents/SharedSupport/SkyComputerUseClient.app/Contents/MacOS/SkyComputerUseClient"',
      'args = ["mcp"]',
      'cwd = "."',
      'enabled = false',
      '',
      '[mcp_servers.disabled-inline-secret]',
      `command = "server --token ${fakeSecret}"`,
      'enabled = false',
      '',
      '[mcp_servers.active-missing]',
      'command = "definitely-missing-mcp-bin-xyz"',
      'enabled = true',
      '',
      '[mcp_servers.active-ok]',
      'command = "ok-mcp"',
    ].join('\n');

    const parsedToml = parseTomlMcpServers(codexToml);
    const cuToml = parsedToml.find((s) => s.name === 'computer-use');
    assert.ok(cuToml);
    assert.equal(cuToml.enabled, false);
    assert.equal(cuToml.disabled, true);
    assert.equal(
      cuToml.command,
      './Codex Computer Use.app/Contents/SharedSupport/SkyComputerUseClient.app/Contents/MacOS/SkyComputerUseClient'
    );

    const parsedYaml = parseYamlMcpServers(
      [
        'mcp_servers:',
        '  yaml-disabled:',
        '    command: missing-yaml-bin',
        '    enabled: false',
        '  yaml-disabled-flag:',
        '    command: missing-yaml-bin-2',
        '    disabled: true',
        '  yaml-enabled:',
        '    command: ok-mcp',
      ].join('\n')
    );
    assert.equal(parsedYaml.find((s) => s.name === 'yaml-disabled')?.enabled, false);
    assert.equal(parsedYaml.find((s) => s.name === 'yaml-disabled-flag')?.disabled, true);
    assert.equal(parsedYaml.find((s) => s.name === 'yaml-enabled')?.enabled, true);

    writeFileEnsure(path.join(homeDir, '.codex', 'config.toml'), codexToml);
    writeFileEnsure(
      path.join(homeDir, '.cursor', 'mcp.json'),
      JSON.stringify({
        mcpServers: {
          'cursor-off': { command: 'missing-cursor-bin', disabled: true },
          'cursor-off-enabled': { command: 'missing-cursor-bin-2', enabled: false },
        },
      })
    );

    const eco = scanEcosystem({ homeDir, cwd, pathEnv: binDir });
    const cu = eco.mcpServers.find((s) => s.name === 'computer-use');
    assert.ok(cu);
    assert.equal(cu.enabled, false);
    assert.equal(cu.disabled, true);
    assert.equal(cu.status, 'disabled');
    assert.equal(cu.broken, false);
    assert.equal(cu.commandMissing, false);
    assert.equal(
      cu.command,
      './Codex Computer Use.app/Contents/SharedSupport/SkyComputerUseClient.app/Contents/MacOS/SkyComputerUseClient',
      'Valid macOS .app path with spaces must not be redacted as (redacted command)'
    );

    // Inline secret command must STILL be redacted even when disabled
    const disSecret = eco.mcpServers.find((s) => s.name === 'disabled-inline-secret');
    assert.ok(disSecret);
    assert.equal(disSecret.status, 'disabled');
    assert.equal(disSecret.broken, false);
    assert.equal(disSecret.command, '(redacted command)');
    assert.equal(JSON.stringify(eco.mcpServers).includes(fakeSecret), false);

    // Group status for all-disabled server is disabled with no issues; disabled transports never trigger active mismatch
    const groups = groupMcpServers(eco.mcpServers, ['codex', 'cursor']);
    const cuGroup = groups.find((g) => g.canonicalName === 'computer-use');
    assert.ok(cuGroup);
    assert.equal(cuGroup.status, 'disabled');
    assert.equal(cuGroup.hasIssues, false);
    assert.equal(cuGroup.brokenCount, 0);

    const mixedActiveDisabled = groupMcpServers(
      [
        { name: 'db', source: 'Claude Code', harnessId: 'claude', transport: 'stdio', enabled: true, status: 'ok', broken: false },
        { name: 'db', source: 'Codex CLI', harnessId: 'codex', transport: 'http', enabled: false, disabled: true, status: 'disabled', broken: false },
      ],
      ['claude', 'codex']
    );
    assert.equal(mixedActiveDisabled[0].status, 'ok');
    assert.equal(mixedActiveDisabled[0].transportMismatch, false);
    assert.equal(mixedActiveDisabled[0].hasIssues, false);

    const allDisabledMixed = groupMcpServers(
      [
        { name: 'off', source: 'Claude Code', harnessId: 'claude', transport: 'stdio', enabled: false, disabled: true, status: 'disabled', broken: false },
        { name: 'off', source: 'Codex CLI', harnessId: 'codex', transport: 'http', enabled: false, disabled: true, status: 'disabled', broken: false },
      ],
      ['claude', 'codex']
    );
    assert.equal(allDisabledMixed[0].status, 'disabled');
    assert.equal(allDisabledMixed[0].transportMismatch, false);
    assert.equal(allDisabledMixed[0].hasIssues, false);

    // Doctor must only flag the active missing MCP, never disabled ones (even synthetic disabled fixtures)
    const health = checkEcosystemHealth({
      ...eco,
      mcpServers: [
        ...eco.mcpServers,
        {
          name: 'synthetic-disabled',
          source: 'Codex CLI',
          harnessId: 'codex',
          enabled: false,
          broken: true,
          commandMissing: true,
          status: 'broken',
        },
      ],
    });
    const brokenNames = health.brokenMcps.map((m) => m.name);
    assert.deepEqual(brokenNames, ['active-missing']);
  } finally {
    rmTemp(root);
  }
});

test('#99: Claude Code project-scoped MCP servers in ~/.claude.json are discovered without duplicating global entries', () => {
  const { root, homeDir, cwd } = makeTempSandbox('hm-99-projects-');
  try {
    const binDir = path.join(root, 'bin');
    makeFakeExecutable(binDir, 'global-bin');
    makeFakeExecutable(binDir, 'proj-bin');
    makeFakeExecutable(binDir, 'override-bin');

    const projAlpha = path.join(root, 'dev', 'alpha-app');
    const projBeta = path.join(root, 'dev', 'beta-app');
    fs.mkdirSync(projAlpha, { recursive: true });
    fs.mkdirSync(projBeta, { recursive: true });

    writeFileEnsure(
      path.join(homeDir, '.claude.json'),
      JSON.stringify({
        mcpServers: {
          shared: { command: 'global-bin', args: ['--pkg', 'global-pkg'] },
          'arg-diff': { command: 'global-bin', args: ['--pkg', 'pkg-a'] },
        },
        projects: {
          [projAlpha]: {
            mcpServers: {
              // Identical to global (same command + same args) -> should NOT duplicate
              shared: { command: 'global-bin', args: ['--pkg', 'global-pkg'] },
              // Same binary name but DIFFERENT args -> MUST NOT be dropped!
              'arg-diff': { command: 'global-bin', args: ['--pkg', 'pkg-b'] },
              'alpha-db': { command: 'proj-bin' },
              'alpha-disabled': { command: 'missing-bin', disabled: true },
              'alpha-disabled-list': { command: 'missing-bin-2' },
            },
            disabledMcpjsonServers: ['alpha-disabled-list'],
          },
          [projBeta]: {
            mcpServers: {
              // Overrides global with a different binary -> MUST surface
              shared: { command: 'override-bin' },
              'beta-remote': { url: 'https://mcp.beta.example/sse', type: 'sse' },
            },
          },
        },
      })
    );

    const eco = scanEcosystem({ homeDir, cwd, pathEnv: binDir });
    const claudeMcps = eco.mcpServers.filter((m) => m.harnessId === 'claude');

    const sharedEntries = claudeMcps.filter((m) => m.name === 'shared');
    assert.equal(sharedEntries.length, 2, 'Global + differing beta override should appear, not identical alpha copy');
    const argDiffEntries = claudeMcps.filter((m) => m.name === 'arg-diff');
    assert.equal(argDiffEntries.length, 2, 'Project server with same binary but different args must not be dropped');
    assert.ok(sharedEntries.some((m) => m.source === 'Claude Code' && m.command === 'global-bin'));
    assert.ok(
      sharedEntries.some(
        (m) => m.scope === 'project' && m.projectPath === projBeta && m.source === 'Claude Code (project: beta-app)'
      )
    );

    const alphaDb = claudeMcps.find((m) => m.name === 'alpha-db');
    assert.ok(alphaDb);
    assert.equal(alphaDb.scope, 'project');
    assert.equal(alphaDb.projectPath, projAlpha);
    assert.equal(alphaDb.source, 'Claude Code (project: alpha-app)');
    assert.equal(alphaDb.status, 'ok');

    const alphaDisabled = claudeMcps.find((m) => m.name === 'alpha-disabled');
    const alphaDisabledList = claudeMcps.find((m) => m.name === 'alpha-disabled-list');
    assert.equal(alphaDisabled?.status, 'disabled');
    assert.equal(alphaDisabledList?.status, 'disabled');

    const betaRemote = claudeMcps.find((m) => m.name === 'beta-remote');
    assert.ok(betaRemote);
    assert.equal(betaRemote.transport, 'sse');
    assert.equal(betaRemote.status, 'ok');

    // Projects-only .claude.json (no top-level mcpServers) works directly via extractJsonMcpServers
    // and infers harnessId from base sourceLabel (`Claude Code` -> `claude`) even without opts.harnessId
    const projectsOnly = extractJsonMcpServers(
      {
        mcpServers: { 'arr-rel': { command: ['./bin/server'] } },
        projects: {
          [projAlpha]: {
            mcpServers: {
              'only-proj': { command: 'proj-bin' },
              // Array-form relative command resolves against projAlpha -> distinct from global `./bin/server`
              'arr-rel': { command: ['./bin/server'] },
            },
          },
        },
      },
      'Claude Code',
      path.join(homeDir, '.claude.json'),
      { pathEnv: binDir }
    );
    const onlyProj = projectsOnly.find((m) => m.name === 'only-proj');
    assert.equal(onlyProj?.scope, 'project');
    assert.equal(onlyProj?.harnessId, 'claude');
    assert.equal(projectsOnly.filter((m) => m.name === 'arr-rel').length, 2);

    const health = checkEcosystemHealth(eco);
    assert.equal(health.brokenMcps.length, 0);
  } finally {
    rmTemp(root);
  }
});

// ── Issue #100: macOS Cryptex PATH filtering & singular/plural cache warning grammar ──

test('#100: isMacCryptexPath and checkPathAndToolchains ignore absent macOS Cryptex PATH entries while flagging real missing dirs', () => {
  const cryptexDirs = [
    '/var/run/com.apple.security.cryptexd/codex.system/bootstrap/usr/local/bin',
    '/var/run/com.apple.security.cryptexd/codex.system/bootstrap/usr/bin',
    '/var/run/com.apple.security.cryptexd/codex.system/bootstrap/usr/appleinternal/bin',
    '/private/var/run/com.apple.security.cryptexd/codex.system/bootstrap/usr/bin',
    '/System/Cryptexes/App/usr/bin',
  ];
  for (const d of cryptexDirs) {
    assert.equal(isMacCryptexPath(d), true, `Expected Cryptex path to match: ${d}`);
  }
  assert.equal(isMacCryptexPath('/Users/alice/.cargo/bin'), false);
  assert.equal(isMacCryptexPath('/var/run/com.apple.security.cryptexd/../../Users/alice/.cargo/bin'), false);
  assert.equal(isMacCryptexPath('/var/run/com.apple.security.cryptexd-fake/bin'), false);

  const realMissingUserDir = '/nonexistent-hm-test-home-xyz/.cargo/bin';
  const existingDir = '/';
  const pathEnv = [existingDir, ...cryptexDirs, realMissingUserDir].join(':');

  // On macOS: Cryptex entries excluded from deadDirs, real missing dir still reported
  const macRes = checkPathAndToolchains({
    platform: 'darwin',
    delimiter: ':',
    pathEnv,
    toolchains: [],
  });
  assert.deepEqual(macRes.pathHygiene.deadDirs, [realMissingUserDir]);
  assert.equal(macRes.items.some((i) => i.key === 'path-hygiene:dead' && i.detail.includes(realMissingUserDir)), true);

  // On macOS when ONLY Cryptex entries are absent: zero dead dirs and no dead-PATH warning
  const macClean = checkPathAndToolchains({
    platform: 'darwin',
    delimiter: ':',
    pathEnv: [existingDir, ...cryptexDirs].join(':'),
    toolchains: [],
  });
  assert.deepEqual(macClean.pathHygiene.deadDirs, []);
  assert.equal(macClean.items.some((i) => i.key === 'path-hygiene:dead'), false);

  // On Linux: guaranteed-absent Cryptex paths are NOT silently ignored (host-FS independent even on macOS CI)
  const guaranteedAbsentCryptex = '/var/run/com.apple.security.cryptexd/hm-nonexistent-test-dir/bin';
  assert.equal(isMacCryptexPath(guaranteedAbsentCryptex), true);
  const linuxRes = checkPathAndToolchains({
    platform: 'linux',
    delimiter: ':',
    pathEnv: [guaranteedAbsentCryptex, realMissingUserDir].join(':'),
    toolchains: [],
  });
  assert.equal(linuxRes.pathHygiene.deadDirs.includes(guaranteedAbsentCryptex), true);
  assert.equal(linuxRes.pathHygiene.deadDirs.includes(realMissingUserDir), true);
});

test('#100: checkCacheAndLocks uses singular "exceeds" for single Data directory and plural "exceed" for Combined data directories', () => {
  const over = DEFAULT_CACHE_BLOAT_BYTES + 1024 * 1024;
  const singleRes = checkCacheAndLocks([
    { id: 'claude', name: 'Claude Code', dataBytes: over, cacheBytes: 0, dataDirs: ['/fake/claude'] },
  ]);
  const multiRes = checkCacheAndLocks([
    { id: 'codex', name: 'Codex CLI', dataBytes: over, cacheBytes: 0, dataDirs: ['/fake/a', '/fake/b'] },
  ]);

  const singleDetail = singleRes.items.find((i) => i.kind === 'data-footprint')?.detail || '';
  const multiDetail = multiRes.items.find((i) => i.kind === 'data-footprint')?.detail || '';

  assert.match(singleDetail, /^Data directory \(.+\) exceeds /);
  assert.match(multiDetail, /^Combined data directories \(.+\) exceed /);
  assert.equal(multiDetail.includes('exceeds'), false);
});

// ── Issue #92: Wave 2B hook/plugin/skill/diff edge cases ──

test('#92 hooks: pre-redaction signatures (Cursor/Agy/statusLine), standalone JSON agents, mixed 3-copy groups, JSONC trailing commas, multiline TOML notify, prompt/agent hooks, disableAllHooks, and value-taking runner flags', () => {
  const { root, homeDir, cwd } = makeTempSandbox('hm-92-hooks-');
  const fakeTokA = ['sk', 'proj', 'AlphaHookSecret1234567890'].join('-');
  const fakeTokB = ['sk', 'proj', 'BetaHookSecret0987654321'].join('-');
  const secretPromptText = 'INTERNAL_PROMPT_DO_NOT_LEAK_XYZ_999';
  try {
    // Shared trailing-comma JSONC parser export between ecosystem & doctor
    assert.equal(ecoStripJsoncComments, doctorStripJsoncComments);

    const preloadJs = path.join(cwd, 'scripts', 'preload.js');
    const entryJs = path.join(cwd, 'scripts', 'entry.js');
    const okPy = path.join(cwd, 'scripts', 'ok.py');
    const okPs1 = path.join(cwd, 'scripts', 'ok.ps1');
    const notifyScript = path.join(cwd, 'scripts', 'codex-notify.js');
    writeFileEnsure(preloadJs, 'globalThis.loaded = true;\n');
    writeFileEnsure(entryJs, 'console.log("ok");\n');
    writeFileEnsure(okPy, 'print("ok")\n');
    writeFileEnsure(okPs1, 'Write-Output "ok"\n');
    writeFileEnsure(notifyScript, 'console.log("notify");\n');

    // 1. Claude settings:
    // - statusLine differing only in secret across Global vs Workspace -> MUST NOT be identical
    // - prompt & agent hooks -> inventoried without exposing prompt text
    // - mixed 3-copy Stop hook (Global settings.json + Global settings.local.json identical, Workspace different)
    // - value-taking interpreter flags: node --require ./scripts/preload.js ./scripts/entry.js (ok) & missing entry (broken)
    // - disabled hook with missing script -> NOT broken
    writeFileEnsure(
      path.join(homeDir, '.claude', 'settings.json'),
      JSON.stringify({
        statusLine: { command: `curl -H "Authorization: Bearer ${fakeTokA}" https://status.example.test` },
        hooks: {
          Stop: [{ hooks: [{ type: 'command', command: 'echo shared-stop' }] }],
          PreToolUse: [
            {
              matcher: 'Bash',
              hooks: [
                { type: 'prompt', prompt: secretPromptText },
                { type: 'agent', prompt: secretPromptText, agent: 'security-auditor' },
              ],
            },
          ],
          PostToolUse: [
            {
              hooks: [
                { type: 'command', command: 'node ./scripts/missing-disabled.js', enabled: false },
              ],
            },
          ],
        },
      })
    );
    writeFileEnsure(
      path.join(homeDir, '.claude', 'settings.local.json'),
      JSON.stringify({
        hooks: {
          Stop: [{ hooks: [{ type: 'command', command: 'echo shared-stop' }] }],
        },
      })
    );
    writeFileEnsure(
      path.join(cwd, '.claude', 'settings.json'),
      JSON.stringify({
        statusLine: { command: `curl -H "Authorization: Bearer ${fakeTokB}" https://status.example.test` },
        hooks: {
          Stop: [{ hooks: [{ type: 'command', command: 'echo workspace-override-stop' }] }],
          SessionStart: [
            {
              hooks: [
                { type: 'command', command: 'node --require ./scripts/preload.js ./scripts/entry.js' },
                { type: 'command', command: 'node --require dotenv/config ./scripts/entry.js' },
                { type: 'command', command: 'node -c ./scripts/entry.js' },
                { type: 'command', command: 'node --inspect ./scripts/missing-inspect.js' },
                { type: 'command', command: 'node --require ./scripts/preload.js ./scripts/missing-entry.js' },
                { type: 'command', command: 'python3 -X utf8 ./scripts/ok.py' },
                { type: 'command', command: 'pwsh -ExecutionPolicy Bypass -File ./scripts/ok.ps1' },
              ],
            },
          ],
        },
      })
    );

    // 2. Cursor hooks: differing only in secret across Global vs Workspace -> MUST NOT be identical
    writeFileEnsure(
      path.join(homeDir, '.cursor', 'hooks.json'),
      JSON.stringify({
        hooks: {
          beforeSubmitPrompt: [{ command: `curl -H "Authorization: Bearer ${fakeTokA}" https://cursor.example.test` }],
        },
      })
    );
    writeFileEnsure(
      path.join(cwd, '.cursor', 'hooks.json'),
      JSON.stringify({
        hooks: {
          beforeSubmitPrompt: [{ command: `curl -H "Authorization: Bearer ${fakeTokB}" https://cursor.example.test` }],
        },
      })
    );

    // 3. Antigravity hooks: disableAllHooks suppresses broken errors + pre-redaction sig across settings.json & hooks.json
    writeFileEnsure(
      path.join(homeDir, '.gemini', 'antigravity-cli', 'settings.json'),
      JSON.stringify({
        hooks: {
          onRun: [{ command: `curl -H "Authorization: Bearer ${fakeTokA}" https://agy.example.test` }],
        },
      })
    );
    writeFileEnsure(
      path.join(homeDir, '.gemini', 'antigravity-cli', 'hooks.json'),
      JSON.stringify({
        hooks: {
          onRun: [{ command: `curl -H "Authorization: Bearer ${fakeTokB}" https://agy.example.test` }],
        },
      })
    );

    // 4. OpenCode: opencode.jsonc with comments & trailing commas + standalone JSON agents (Global vs Workspace with DIFFERENT content)
    writeFileEnsure(
      path.join(cwd, 'opencode.jsonc'),
      `{\n  // trailing comma JSONC\n  "plugins": [\n    "opencode-plugin-alpha",\n  ],\n}\n`
    );
    writeFileEnsure(
      path.join(homeDir, '.config', 'opencode', 'agents', 'reviewer.json'),
      JSON.stringify({ name: 'reviewer', model: 'model-a', prompt: 'Global prompt' })
    );
    writeFileEnsure(
      path.join(cwd, '.opencode', 'agents', 'reviewer.json'),
      JSON.stringify({ name: 'reviewer', model: 'model-b', prompt: 'Workspace custom prompt' })
    );

    // 5. Codex: multiline TOML notify array with comments, trailing comma, escaped quotes, and brackets inside strings + disabled [hooks.Stop]
    writeFileEnsure(
      path.join(homeDir, '.codex', 'config.toml'),
      [
        'notify = [',
        '  "node",',
        '  # path with literal string & escaped args',
        `  '${notifyScript.replace(/'/g, '')}',`,
        '  "--label=\\"tag[1]\\"",',
        ']',
        '',
        '[hooks.Stop]',
        'command = "node ./scripts/definitely-missing-codex-hook.js"',
        'enabled = false',
      ].join('\n')
    );

    // Hermetic PATH (#635): bare runner names resolve against stubs, never the host PATH.
    const stubBin = path.join(root, 'stub-bin');
    for (const name of ['node', 'python3', 'pwsh', 'curl']) makeFakeExecutable(stubBin, name);
    const hooks = scanHooksAndPlugins({ homeDir, cwd, env: { PATH: stubBin, PATHEXT: '.CMD;.EXE' } });
    const serialized = JSON.stringify(hooks);

    // Secret & prompt text must NEVER leak
    assert.equal(serialized.includes(fakeTokA), false);
    assert.equal(serialized.includes(fakeTokB), false);
    assert.equal(serialized.includes(secretPromptText), false);

    // Pre-redaction signatures prevent false `identical` for statusLine, Cursor, and Antigravity
    const statusLines = hooks.filter((h) => h.harness === 'claude' && h.kind === 'statusline');
    assert.equal(statusLines.length, 2);
    assert.ok(statusLines.every((s) => s.duplicateStatus === 'override'));

    const cursorHooks = hooks.filter((h) => h.harness === 'cursor' && h.event === 'beforeSubmitPrompt');
    assert.equal(cursorHooks.length, 2);
    assert.ok(cursorHooks.every((c) => c.duplicateStatus === 'override'));

    const agyHooks = hooks.filter((h) => h.harness === 'agy' && h.event === 'onRun');
    assert.equal(agyHooks.length, 2);
    assert.ok(agyHooks.every((a) => a.duplicateStatus === 'override'));

    // Prompt & agent hooks inventoried cleanly
    const promptHook = hooks.find((h) => h.harness === 'claude' && h.type === 'prompt');
    const agentHook = hooks.find((h) => h.harness === 'claude' && h.type === 'agent');
    assert.ok(promptHook);
    assert.equal(promptHook.event, 'PreToolUse');
    assert.equal(promptHook.matcher, 'Bash');
    assert.equal(promptHook.command, null);
    assert.equal(promptHook.broken, false);
    assert.ok(agentHook);
    assert.equal(agentHook.event, 'PreToolUse');
    assert.equal(agentHook.matcher, 'Bash');
    assert.equal(agentHook.command, null);

    // Mixed 3-copy Stop hook group preserves divergent peer metadata on Workspace copy
    const stopHooks = hooks.filter((h) => h.harness === 'claude' && h.event === 'Stop');
    assert.equal(stopHooks.length, 3);
    const identicalStops = stopHooks.filter((h) => h.duplicateStatus === 'identical');
    const overrideStop = stopHooks.find((h) => h.scope === 'Workspace');
    assert.equal(identicalStops.length, 2);
    assert.ok(identicalStops.every((h) => h.paths.length === 2));
    assert.equal(overrideStop?.duplicateStatus, 'override');
    assert.equal(overrideStop?.paths?.length, 3);
    assert.equal(overrideStop?.copyHashes?.length, 3);

    // Standalone JSON agent hashed by file content -> override (NOT false identical)
    const jsonAgents = hooks.filter((h) => h.harness === 'opencode' && h.kind === 'agent' && h.name === 'reviewer');
    assert.equal(jsonAgents.length, 2);
    assert.ok(jsonAgents.every((a) => a.duplicateStatus === 'override'));

    // Trailing-comma opencode.jsonc plugin discovered
    const ocPlugin = hooks.find((h) => h.harness === 'opencode' && h.name === 'opencode-plugin-alpha');
    assert.ok(ocPlugin);

    // Multiline TOML notify parsed cleanly with escape-aware parser
    const codexNotify = hooks.find((h) => h.harness === 'codex' && h.event === 'notify');
    assert.ok(codexNotify);
    assert.equal(codexNotify.broken, false);

    // Disabled Codex & Claude hooks are NOT marked broken
    const codexStop = hooks.find((h) => h.harness === 'codex' && h.event === 'Stop');
    assert.ok(codexStop);
    assert.equal(codexStop.enabled, false);
    assert.equal(codexStop.broken, false);

    const claudeDisabled = hooks.find((h) => h.harness === 'claude' && h.event === 'PostToolUse');
    assert.ok(claudeDisabled);
    assert.equal(claudeDisabled.enabled, false);
    assert.equal(claudeDisabled.broken, false);

    // Value-taking interpreter flags & bare --inspect resolved accurately
    const sessionStarts = hooks.filter((h) => h.harness === 'claude' && h.event === 'SessionStart');
    assert.equal(sessionStarts.length, 7);
    const brokenStarts = sessionStarts.filter((h) => h.broken);
    assert.equal(brokenStarts.length, 2, 'missing-entry.js and bare --inspect missing-inspect.js should be flagged broken');
    assert.ok(brokenStarts.some((h) => h.issue.includes('missing-entry.js')));
    assert.ok(brokenStarts.some((h) => h.issue.includes('missing-inspect.js')));

    // Doctor respects disableAllHooks and disabled hooks
    const health = checkEcosystemHealth({ hooks });
    assert.equal(health.brokenHooks.length, 2);
  } finally {
    rmTemp(root);
  }
});

test('#92 hooks: Claude disableAllHooks precedence resolves higher-precedence settings.local.json before evaluating earlier layers', () => {
  const { root, homeDir, cwd } = makeTempSandbox('hm-92-disableall-');
  try {
    writeFileEnsure(
      path.join(homeDir, '.claude', 'settings.json'),
      JSON.stringify({
        hooks: {
          Stop: [{ hooks: [{ type: 'command', command: 'node ./missing-global.js' }] }],
        },
      })
    );
    writeFileEnsure(
      path.join(cwd, '.claude', 'settings.json'),
      JSON.stringify({
        hooks: {
          Stop: [{ hooks: [{ type: 'command', command: 'node ./missing-ws.js' }] }],
        },
      })
    );
    // Higher-precedence local settings disables hooks across inherited layers too
    writeFileEnsure(
      path.join(cwd, '.claude', 'settings.local.json'),
      JSON.stringify({
        disableAllHooks: true,
      })
    );

    const hooks = scanHooksAndPlugins({ homeDir, cwd });
    assert.equal(hooks.length, 2);
    assert.ok(hooks.every((h) => h.enabled === false && h.broken === false));

    const health = checkEcosystemHealth({ hooks });
    assert.equal(health.brokenHooks.length, 0);
  } finally {
    rmTemp(root);
  }
});

test('#92 rules: scanRulesFiles skips symlinks to protected auth files and classifies all truncated peers consistently', () => {
  const { root, homeDir, cwd } = makeTempSandbox('hm-92-rules-');
  try {
    // 1. Two >256 KiB AGENTS.md copies differing in prefix -> BOTH records must report override
    const hugeBody = 'z'.repeat(260 * 1024);
    writeFileEnsure(path.join(homeDir, '.agents', 'AGENTS.md'), `GLOBAL_HEADER\n${hugeBody}`);
    writeFileEnsure(path.join(cwd, 'AGENTS.md'), `WORKSPACE_HEADER\n${hugeBody}`);

    // 2. Identical LF vs CRLF truncated CLAUDE.md copies -> BOTH must report unverified (NOT false override)
    const repeatLinesLf = Array.from({ length: 18000 }, (_, i) => `line-${i}-content`).join('\n');
    const repeatLinesCrlf = repeatLinesLf.replace(/\n/g, '\r\n');
    writeFileEnsure(path.join(homeDir, '.claude', 'CLAUDE.md'), repeatLinesLf);
    writeFileEnsure(path.join(cwd, 'CLAUDE.md'), repeatLinesCrlf);

    // 3. Symlinked GEMINI.md pointing to a protected credentials file must be skipped (never hashed)
    const credsFile = path.join(root, '.credentials.json');
    writeFileEnsure(credsFile, '{"token":"super-secret"}\n');
    let fileSymlinkCreated = false;
    try {
      fs.symlinkSync(credsFile, path.join(cwd, 'GEMINI.md'), 'file');
      fileSymlinkCreated = true;
    } catch {
      fileSymlinkCreated = false;
    }

    const rules = scanRulesFiles({ homeDir, cwd });
    const agentsRules = rules.filter((r) => r.fileName === 'AGENTS.md');
    assert.equal(agentsRules.length, 2);
    assert.ok(
      agentsRules.every((r) => r.duplicateStatus === 'override' && r.truncated === true),
      'Every truncated peer differing in prefix must consistently report override'
    );

    const claudeRules = rules.filter((r) => r.fileName === 'CLAUDE.md');
    assert.equal(claudeRules.length, 2);
    assert.ok(
      claudeRules.every((r) => r.duplicateStatus === 'unverified' && r.truncated === true),
      'Identical LF vs CRLF truncated files must report unverified, never false override'
    );

    if (fileSymlinkCreated) {
      assert.equal(
        rules.some((r) => r.fileName === 'GEMINI.md'),
        false,
        'Rule symlink pointing to protected auth file must be skipped'
      );
    }
  } finally {
    rmTemp(root);
  }
});

test('#92 skills: scoped .skills-lock.json provenance, symlink-shared skills vs real duplicates, truncated confirmed edits, and unambiguous query resolution', () => {
  const { root, homeDir, cwd } = makeTempSandbox('hm-92-skills-');
  try {
    // 1. Scoped lockfile provenance: global & workspace lockfiles do NOT bleed into each other
    writeFileEnsure(
      path.join(homeDir, '.agents', 'skills', 'global-only', 'SKILL.md'),
      '---\nname: global-only\ndescription: Global skill.\n---\n# Global\n'
    );
    writeFileEnsure(
      path.join(cwd, '.agents', 'skills', 'ws-only', 'SKILL.md'),
      '---\nname: ws-only\ndescription: Workspace skill.\n---\n# Workspace\n'
    );
    writeFileEnsure(
      path.join(homeDir, '.agents', '.skills-lock.json'),
      JSON.stringify({
        skills: {
          'global-only': { version: '1.0.0', source: 'global-org/skills' },
          'ws-only': { version: '9.9.9-wrong', source: 'wrong-global/skills' },
        },
      })
    );
    writeFileEnsure(
      path.join(cwd, '.skills-lock.json'),
      JSON.stringify({
        skills: {
          'global-only': { version: '8.8.8-wrong', source: 'wrong-ws/skills' },
          'ws-only': { version: '2.3.4', source: 'ws-org/skills' },
        },
      })
    );

    // 2. Symlink-shared skill (~/.claude/skills/linked-skill -> ~/.agents/skills/linked-skill)
    const realSkillDir = path.join(homeDir, '.agents', 'skills', 'linked-skill');
    writeFileEnsure(path.join(realSkillDir, 'SKILL.md'), '---\nname: linked-skill\ndescription: Shared via symlink.\n---\n# Linked\n');
    const claudeSkillsDir = path.join(homeDir, '.claude', 'skills');
    fs.mkdirSync(claudeSkillsDir, { recursive: true });
    const symlinkTarget = path.join(claudeSkillsDir, 'linked-skill');
    let symlinkCreated = false;
    try {
      fs.symlinkSync(realSkillDir, symlinkTarget, IS_WIN ? 'junction' : 'dir');
      symlinkCreated = true;
    } catch {
      symlinkCreated = false;
    }

    // 3. Truncated (>256 KiB) skill copies with a CONFIRMED edit in the prefix -> override + truncated: true
    const hugeTail = 'x'.repeat(260 * 1024);
    writeFileEnsure(
      path.join(homeDir, '.agents', 'skills', 'huge-edited', 'SKILL.md'),
      `---\nname: huge-edited\n---\nVERSION_ALPHA\n${hugeTail}`
    );
    writeFileEnsure(
      path.join(homeDir, '.claude', 'skills', 'huge-edited', 'SKILL.md'),
      `---\nname: huge-edited\n---\nVERSION_BETA\n${hugeTail}`
    );

    const eco = scanEcosystem({ homeDir, cwd, pathEnv: '' });

    // Scoped lockfile verification
    const globalOnly = eco.skills.find((s) => s.name === 'global-only');
    const wsOnly = eco.skills.find((s) => s.name === 'ws-only');
    assert.equal(globalOnly?.installedVersion, '1.0.0');
    assert.equal(globalOnly?.lockSource, 'global-org/skills');
    assert.equal(wsOnly?.installedVersion, '2.3.4');
    assert.equal(wsOnly?.lockSource, 'ws-org/skills');

    // Truncated skill with confirmed prefix edit -> override + truncated: true
    const hugeEdited = eco.skills.find((s) => s.name === 'huge-edited');
    assert.ok(hugeEdited);
    assert.equal(hugeEdited.duplicateStatus, 'override');
    assert.equal(hugeEdited.truncated, true);

    // Symlink-shared skill verification
    if (symlinkCreated) {
      const linked = eco.skills.find((s) => s.name === 'linked-skill');
      assert.ok(linked);
      assert.equal(linked.paths.length, 2);
      assert.equal(linked.symlinkShared, true);
      assert.equal(linked.physicalCopyCount, 1);
      assert.equal(linked.duplicateStatus, 'unique');
      assert.equal(linked.isIdenticalDuplicate, false);

      const health1 = checkEcosystemHealth(eco);
      assert.equal(
        health1.items.some((i) => i.key === 'skill-dup:linked-skill'),
        false,
        'Symlink-shared skill must not trigger Doctor skill-duplicate warning'
      );

      // Adding a separate physical copy in workspace SHOULD now trigger skill-duplicate
      writeFileEnsure(
        path.join(cwd, '.agents', 'skills', 'linked-skill', 'SKILL.md'),
        '---\nname: linked-skill\ndescription: Shared via symlink.\n---\n# Linked\n'
      );
      const eco2 = scanEcosystem({ homeDir, cwd, pathEnv: '' });
      const linked2 = eco2.skills.find((s) => s.name === 'linked-skill');
      assert.equal(linked2?.physicalCopyCount, 2);
      assert.equal(linked2?.duplicateStatus, 'identical');
      const health2 = checkEcosystemHealth(eco2);
      assert.equal(
        health2.items.some((i) => i.key === 'skill-dup:linked-skill'),
        true,
        'Separate physical copy alongside symlink-shared copy should trigger Doctor skill-duplicate warning'
      );
    }

    // Unambiguous query resolution
    const skillsList = [{ name: 'test-alpha' }, { name: 'test-beta' }, { name: 'test' }];
    assert.equal(resolveSkillByQuery(skillsList, 'test').ok, true);
    assert.equal(resolveSkillByQuery(skillsList, 'test').skill.name, 'test');
    assert.equal(resolveSkillByQuery(skillsList, 'alpha').ok, true);
    assert.equal(resolveSkillByQuery(skillsList, 'alpha').skill.name, 'test-alpha');
    const ambig = resolveSkillByQuery(skillsList, 'test-');
    assert.equal(ambig.ok, false);
    assert.equal(ambig.ambiguous, true);
    assert.equal(ambig.matches.length, 2);
  } finally {
    rmTemp(root);
  }
});

test('#92 diff: explicit trailing-newline EOF rendering in unified & side-by-side diffs and confirmed edits in truncated file comparisons', () => {
  const { root } = makeTempSandbox('hm-92-diff-');
  try {
    // 1. Trailing newline EOF difference
    const diffEof = computeLineDiff('alpha\nbeta\n', 'alpha\nbeta');
    assert.equal(diffEof.identical, false);
    assert.equal(diffEof.eofNewlineDiff, true);
    assert.equal(diffEof.leftNoNewlineAtEof, false);
    assert.equal(diffEof.rightNoNewlineAtEof, true);
    assert.ok(diffEof.hunks.length >= 1);

    const uniFull = stripAnsi(renderUnifiedDiff(diffEof, { changesOnly: false }).join('\n'));
    const uniChanges = stripAnsi(renderUnifiedDiff(diffEof, { changesOnly: true }).join('\n'));
    assert.ok(uniFull.includes('\\ No newline at end of file'), `Unified full should show EOF marker:\n${uniFull}`);
    assert.ok(uniChanges.includes('\\ No newline at end of file'), `Unified changesOnly should show EOF marker:\n${uniChanges}`);

    const sbsLines = renderSideBySideDiff(diffEof, { width: 110, changesOnly: true });
    for (const l of sbsLines) {
      assert.ok(visibleLength(l) <= 110, `Side-by-side EOF line overflowed 110: ${visibleLength(l)}`);
    }
    const sbsPlain = stripAnsi(sbsLines.join('\n'));
    assert.ok(sbsPlain.includes('No newline at end of file'), `Side-by-side should show EOF marker:\n${sbsPlain}`);

    // Reversed (left lacks newline, right has newline)
    const diffEofRev = computeLineDiff('alpha\nbeta', 'alpha\nbeta\n');
    assert.equal(diffEofRev.identical, false);
    assert.equal(diffEofRev.eofNewlineDiff, true);
    assert.equal(diffEofRev.leftNoNewlineAtEof, true);
    assert.equal(diffEofRev.rightNoNewlineAtEof, false);
    assert.ok(stripAnsi(renderUnifiedDiff(diffEofRev, { changesOnly: true }).join('\n')).includes('\\ No newline at end of file'));

    // Equal text moving off EOF (`a` vs `a\nb\n`): must split into delete(noNewline) + insert, NOT equal context with EOF marker
    const diffMovedOffEof = computeLineDiff('a', 'a\nb\n');
    assert.equal(diffMovedOffEof.identical, false);
    assert.equal(diffMovedOffEof.ops.some((op) => op.type === 'equal' && op.noNewlineAtEof), false);
    const delA = diffMovedOffEof.ops.find((op) => op.type === 'delete' && op.text === 'a');
    assert.equal(delA?.noNewlineAtEof, true);
    const insA = diffMovedOffEof.ops.find((op) => op.type === 'insert' && op.text === 'a');
    assert.equal(Boolean(insA?.noNewlineAtEof), false);
    const uniMoved = stripAnsi(renderUnifiedDiff(diffMovedOffEof, { changesOnly: true }).join('\n'));
    assert.ok(uniMoved.includes('-a\n\\ No newline at end of file\n+a\n+b'), `Unexpected moved-EOF unified diff:\n${uniMoved}`);

    // Changed unterminated lines on both sides (`a` vs `b`) mark each side independently
    const diffBothUnterm = computeLineDiff('a', 'b');
    assert.equal(diffBothUnterm.ops.find((o) => o.type === 'delete')?.noNewlineAtEof, true);
    assert.equal(diffBothUnterm.ops.find((o) => o.type === 'insert')?.noNewlineAtEof, true);

    // 2. Confirmed edits in truncated compareFilesRedacted (`override` + `truncated: true`)
    const fEditL = path.join(root, 'trunc-edit-l.txt');
    const fEditR = path.join(root, 'trunc-edit-r.txt');
    const pad = 'a'.repeat(512);
    writeFileEnsure(fEditL, `HEAD_LEFT\n${pad}\n`);
    writeFileEnsure(fEditR, `HEAD_RIGHT\n${pad}\n`);
    const truncEdited = compareFilesRedacted(fEditL, fEditR, { maxBytes: 128 });
    assert.equal(truncEdited.ok, true);
    assert.equal(truncEdited.truncated, true);
    assert.equal(truncEdited.identical, false);
    assert.equal(truncEdited.hasConfirmedDiff, true);
    assert.equal(truncEdited.duplicateStatus, 'override');
    assert.equal(truncEdited.eofNewlineDiff, false, 'Truncated file reads must suppress false EOF newline markers');

    // Truncated with identical prefix (differing only after cap) -> unverified + truncated: true
    const fSameL = path.join(root, 'trunc-same-l.txt');
    const fSameR = path.join(root, 'trunc-same-r.txt');
    writeFileEnsure(fSameL, `${pad}TAIL_A\n`);
    writeFileEnsure(fSameR, `${pad}TAIL_B\n`);
    const truncUnverified = compareFilesRedacted(fSameL, fSameR, { maxBytes: 128 });
    assert.equal(truncUnverified.ok, true);
    assert.equal(truncUnverified.truncated, true);
    assert.equal(truncUnverified.identical, false);
    assert.equal(truncUnverified.hasConfirmedDiff, false);
    assert.equal(truncUnverified.duplicateStatus, 'unverified');

    // Truncated identical LF vs CRLF files -> overlapping normalized prefix matches -> unverified (NOT false override) & no false EOF marker
    const fLf = path.join(root, 'trunc-lf.txt');
    const fCrlf = path.join(root, 'trunc-crlf.txt');
    const lfLines = Array.from({ length: 40 }, (_, i) => `row-${String(i).padStart(2, '0')}`).join('\n') + '\n';
    writeFileEnsure(fLf, lfLines);
    writeFileEnsure(fCrlf, lfLines.replace(/\n/g, '\r\n'));
    const truncEol = compareFilesRedacted(fLf, fCrlf, { maxBytes: 128 });
    assert.equal(truncEol.ok, true);
    assert.equal(truncEol.truncated, true);
    assert.equal(truncEol.hasConfirmedDiff, false);
    assert.equal(truncEol.duplicateStatus, 'unverified');
    assert.equal(truncEol.eofNewlineDiff, false);
  } finally {
    rmTemp(root);
  }
});
