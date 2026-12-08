import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';

import {
  checkAuthPresence,
  checkEcosystemHealth,
  validateTomlSyntax,
  validateConfigSyntax,
  runDoctorDiagnostics,
  redactReportText,
  buildDoctorReport,
} from '../src/doctor.js';
import {
  filterDoctorItemsByCategory,
  buildDoctorMasterPanel,
  buildDoctorInspectorPanel,
} from '../src/tui/doctor.js';
import { stripAnsi } from '../src/ansi.js';

function makeTempSandbox(prefix = 'hm-doc-hygiene-') {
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

// ═════════════════════════════════════════════════════════════════════════════
// #155 — Auth override conflicts & stale base-URL / cloud-backend env vars
// ═════════════════════════════════════════════════════════════════════════════

test('#155: warns on Claude Code OAuth + ANTHROPIC_API_KEY conflict without leaking secrets', (t) => {
  const { root, homeDir } = makeTempSandbox('hm-155-claude-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const fakeApiKey = ['sk', 'ant', 'SuperSecretConflictKey123456'].join('-');
  const fakeEmail = 'alice-secret-account@example.test';
  writeFileEnsure(
    path.join(homeDir, '.claude.json'),
    JSON.stringify({
      oauthAccount: { accountUuid: 'acct-uuid-999', emailAddress: fakeEmail },
    })
  );

  const authRes = checkAuthPresence(
    [{ id: 'claude', name: 'Claude Code', installed: true }],
    { configs: [] },
    { homeDir, env: { ANTHROPIC_API_KEY: fakeApiKey } }
  );

  const conflict = authRes.items.find((it) => it.key === 'auth-conflict:claude');
  assert.ok(conflict, 'Expected auth-conflict warning for Claude Code');
  assert.equal(conflict.severity, 'warn');
  assert.equal(conflict.kind, 'auth-conflict');
  assert.match(conflict.detail, /unset ANTHROPIC_API_KEY/);
  assert.match(conflict.detail, /Remove-Item Env:ANTHROPIC_API_KEY/);

  const serialized = JSON.stringify(authRes);
  assert.equal(serialized.includes(fakeApiKey), false, 'Must never leak ANTHROPIC_API_KEY');
  assert.equal(serialized.includes(fakeEmail), false, 'Must never leak oauthAccount fields');
  assert.equal(serialized.includes('acct-uuid-999'), false, 'Must never leak oauthAccount UUID');
});

test('#155: detects Claude conflict via ecosystem hasAuth or harness authPresent without homeDir', () => {
  const fakeApiKey = ['sk', 'ant', 'EcoAuthConflictKey12345678'].join('-');
  const viaEco = checkAuthPresence(
    [{ id: 'claude', name: 'Claude Code', installed: true }],
    { configs: [{ id: 'claude', hasAuth: true }] },
    { env: { ANTHROPIC_API_KEY: fakeApiKey } }
  );
  assert.ok(viaEco.items.some((it) => it.key === 'auth-conflict:claude' && it.severity === 'warn'));
  assert.equal(JSON.stringify(viaEco).includes(fakeApiKey), false);

  const viaFlag = checkAuthPresence(
    [{ id: 'claude', name: 'Claude Code', installed: true, authPresent: true }],
    { configs: [] },
    { env: { ANTHROPIC_API_KEY: fakeApiKey } }
  );
  assert.ok(viaFlag.items.some((it) => it.key === 'auth-conflict:claude' && it.severity === 'warn'));
});

test('#155: warns on Gemini CLI cached OAuth token file + GEMINI_API_KEY without reading token file', (t) => {
  const { root, homeDir } = makeTempSandbox('hm-155-gemini-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const fakeGeminiKey = ['AIza', 'SyFakeGeminiKeySecret1234567890abcd'].join('');
  const tokenSecret = ['ya29', 'super-secret-oauth-token-canary'].join('.');
  writeFileEnsure(
    path.join(homeDir, '.gemini', 'tokens.json'),
    JSON.stringify({ access_token: tokenSecret })
  );

  const authRes = checkAuthPresence(
    [{ id: 'gemini', name: 'Gemini CLI', installed: true }],
    { configs: [] },
    { homeDir, env: { GEMINI_API_KEY: fakeGeminiKey } }
  );

  const conflict = authRes.items.find((it) => it.key === 'auth-conflict:gemini');
  assert.ok(conflict, 'Expected auth-conflict warning for Gemini CLI');
  assert.equal(conflict.severity, 'warn');
  assert.match(conflict.detail, /unset GEMINI_API_KEY/);
  assert.match(conflict.detail, /Remove-Item Env:GEMINI_API_KEY/);

  const serialized = JSON.stringify(authRes);
  assert.equal(serialized.includes(fakeGeminiKey), false, 'Must never leak GEMINI_API_KEY');
  assert.equal(serialized.includes(tokenSecret), false, 'Must never read or leak tokens.json');
});

test('#155: does not emit auth conflict when only OAuth or only API key is present', (t) => {
  const { root, homeDir } = makeTempSandbox('hm-155-noconflict-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  writeFileEnsure(
    path.join(homeDir, '.claude.json'),
    JSON.stringify({ oauthAccount: { accountUuid: 'u1' } })
  );

  const oauthOnly = checkAuthPresence(
    [{ id: 'claude', name: 'Claude Code', installed: true }],
    { configs: [] },
    { homeDir, env: {} }
  );
  assert.equal(oauthOnly.items.some((it) => it.kind === 'auth-conflict'), false);
  assert.equal(oauthOnly.harnesses[0].present, true);

  const keyOnly = checkAuthPresence(
    [{ id: 'claude', name: 'Claude Code', installed: true }],
    { configs: [] },
    { env: { ANTHROPIC_API_KEY: 'dummy-key-only' } }
  );
  assert.equal(keyOnly.items.some((it) => it.kind === 'auth-conflict'), false);
});

test('#155: surfaces custom base-URL and cloud-backend env overrides with strict redaction', () => {
  const secretPass = 'VerySecretProxyPass999';
  const secretQuery = ['tok', 'secret', 'query', 'canary', '888'].join('_');
  const env = {
    ANTHROPIC_BASE_URL: `https://proxyuser:${secretPass}@gateway.corp.example:8443/v1/private?api_key=${secretQuery}#frag`,
    OPENAI_BASE_URL: 'not a valid url with secret-token-xyz',
    CLAUDE_CODE_USE_BEDROCK: '1',
    CLAUDE_CODE_USE_VERTEX: 'false',
    GOOGLE_GENAI_USE_VERTEXAI: 'true',
  };

  const authRes = checkAuthPresence(
    [
      { id: 'claude', name: 'Claude Code', installed: true },
      { id: 'codex', name: 'Codex CLI', installed: true },
      { id: 'gemini', name: 'Gemini CLI', installed: true },
    ],
    { configs: [] },
    { env }
  );

  const anthUrlItem = authRes.items.find((it) => it.key === 'auth-override:ANTHROPIC_BASE_URL');
  assert.ok(anthUrlItem, 'Expected ANTHROPIC_BASE_URL diagnostic');
  assert.equal(anthUrlItem.severity, 'warn');
  const detailUrlMatch = anthUrlItem.detail.match(/https?:\/\/[^\s)]+/);
  assert.ok(detailUrlMatch, 'Expected redacted URL origin in ANTHROPIC_BASE_URL detail');
  assert.equal(new URL(detailUrlMatch[0]).origin, 'https://gateway.corp.example:8443');

  const openaiUrlItem = authRes.items.find((it) => it.key === 'auth-override:OPENAI_BASE_URL');
  assert.ok(openaiUrlItem, 'Expected OPENAI_BASE_URL diagnostic');
  assert.equal(openaiUrlItem.severity, 'warn');
  assert.match(openaiUrlItem.detail, /invalid|redacted/i);

  const bedrockItem = authRes.items.find((it) => it.key === 'auth-override:CLAUDE_CODE_USE_BEDROCK');
  assert.ok(bedrockItem, 'Expected CLAUDE_CODE_USE_BEDROCK diagnostic');
  assert.ok(bedrockItem.severity === 'info' || bedrockItem.severity === 'warn');

  const vertexFalse = authRes.items.find((it) => it.key === 'auth-override:CLAUDE_CODE_USE_VERTEX');
  assert.equal(vertexFalse, undefined, 'Disabled CLAUDE_CODE_USE_VERTEX=false must not be flagged');

  const geminiVertex = authRes.items.find((it) => it.key === 'auth-override:GOOGLE_GENAI_USE_VERTEXAI');
  assert.ok(geminiVertex, 'Expected GOOGLE_GENAI_USE_VERTEXAI diagnostic');

  // Verify zero secret leakage across checkAuthPresence & buildDoctorReport
  const serialized = JSON.stringify(authRes);
  assert.equal(serialized.includes(secretPass), false, 'Must strip URL password');
  assert.equal(serialized.includes('proxyuser'), false, 'Must strip URL username');
  assert.equal(serialized.includes(secretQuery), false, 'Must strip URL query params');
  assert.equal(serialized.includes('/v1/private'), false, 'Must strip URL path');
  assert.equal(serialized.includes('secret-token-xyz'), false, 'Must redact malformed URL value');

  const diag = runDoctorDiagnostics({
    harnesses: [
      { id: 'claude', name: 'Claude Code', installed: true },
      { id: 'codex', name: 'Codex CLI', installed: true },
      { id: 'gemini', name: 'Gemini CLI', installed: true },
    ],
    configFiles: [],
    pathEnv: '',
    env,
  });
  const report = buildDoctorReport({
    appVersion: '2.6.1',
    platform: 'linux',
    arch: 'x64',
    nodeVersion: 'v22.0.0',
    harnesses: [{ id: 'claude', name: 'Claude Code', installed: true }],
    diagnostics: diag,
  });
  assert.ok(report.includes('ANTHROPIC_BASE_URL'));
  const reportUrlMatch = report.match(/ANTHROPIC_BASE_URL[^\r\n]*(https?:\/\/[^\s`)]+)/);
  assert.ok(reportUrlMatch, 'Expected redacted URL origin for ANTHROPIC_BASE_URL in report');
  assert.equal(new URL(reportUrlMatch[1]).origin, 'https://gateway.corp.example:8443');
  assert.equal(report.includes(secretPass), false);
  assert.equal(report.includes(secretQuery), false);
  assert.equal(report.includes('secret-token-xyz'), false);
});

test('#155: ignores override env vars when no matching harness is installed', () => {
  const authRes = checkAuthPresence(
    [{ id: 'grok', name: 'Grok Build', installed: true }],
    { configs: [] },
    {
      env: {
        ANTHROPIC_BASE_URL: 'https://proxy.example.com',
        CLAUDE_CODE_USE_BEDROCK: '1',
        GOOGLE_GENAI_USE_VERTEXAI: '1',
      },
    }
  );
  assert.equal(authRes.items.some((it) => it.kind === 'auth-override'), false);
});

// ═════════════════════════════════════════════════════════════════════════════
// #156 — Windows MCP cmd/npx path-mangling & unescaped Codex TOML paths
// ═════════════════════════════════════════════════════════════════════════════

test('#156: detects MSYS2/Git Bash mangled cmd args[0] (C:/ or C:\\) as error on Windows', (t) => {
  const { root, homeDir, cwd } = makeTempSandbox('hm-156-msys-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  writeFileEnsure(
    path.join(homeDir, '.claude.json'),
    JSON.stringify({
      mcpServers: {
        mangled: { command: 'cmd', args: ['C:/', 'npx', '-y', '@org/mcp-server'] },
        validWin: { command: 'cmd', args: ['/c', 'npx', '-y', '@org/ok-server'] },
      },
      projects: {
        [cwd]: {
          mcpServers: {
            projMangled: { command: 'cmd.exe', args: ['D:\\', 'npx', '@org/proj-mcp'] },
          },
        },
      },
    })
  );
  writeFileEnsure(
    path.join(cwd, '.mcp.json'),
    JSON.stringify({
      mcpServers: {
        wsMangled: { command: 'CMD.EXE', args: ['C:', 'uvx', 'mcp-tool'] },
      },
    })
  );

  const health = checkEcosystemHealth({ mcpServers: [] }, { platform: 'win32', homeDir, cwd });
  const mangledItems = health.items.filter((it) => it.winMcpIssue === 'msys-pathconv');
  assert.equal(mangledItems.length, 3, `Expected 3 mangled cmd MCP errors, got ${mangledItems.length}`);
  for (const it of mangledItems) {
    assert.equal(it.severity, 'error');
    assert.match(it.detail, /MSYS_NO_PATHCONV=1/);
    assert.match(it.detail, /\/c/);
  }
  assert.equal(
    mangledItems.some((it) => it.title.includes('validWin')),
    false,
    'Valid cmd /c server must not be flagged'
  );

  // On Linux, Windows-specific MCP checks must not fire
  const linuxHealth = checkEcosystemHealth({ mcpServers: [] }, { platform: 'linux', homeDir, cwd });
  assert.equal(linuxHealth.items.some((it) => it.winMcpIssue === 'msys-pathconv'), false);
});

test('#156: warns on bare npx and uvx stdio MCP commands on Windows and skips disabled/remote entries', () => {
  const eco = {
    mcpServers: [
      {
        name: 'ctx',
        source: 'Claude Code',
        harnessId: 'claude',
        transport: 'stdio',
        command: 'npx',
        enabled: true,
        broken: false,
      },
      {
        name: 'py-mcp',
        source: 'Cursor',
        harnessId: 'cursor',
        transport: 'stdio',
        command: 'uvx',
        enabled: true,
        broken: false,
      },
      {
        name: 'disabled-npx',
        source: 'Claude Code',
        harnessId: 'claude',
        transport: 'stdio',
        command: 'npx',
        enabled: false,
        disabled: true,
        status: 'disabled',
        broken: false,
      },
      {
        name: 'remote-mcp',
        source: 'Claude Code',
        harnessId: 'claude',
        transport: 'http',
        url: 'https://mcp.example.com',
        enabled: true,
        broken: false,
      },
      {
        name: 'synthetic-mangled',
        source: 'Claude Code',
        harnessId: 'claude',
        transport: 'stdio',
        command: 'cmd',
        args: ['C:/', 'npx', '-y', '@scope/pkg'],
        enabled: true,
        broken: false,
      },
    ],
  };

  const winHealth = checkEcosystemHealth(eco, { platform: 'win32' });
  const runnerWarns = winHealth.items.filter((it) => it.winMcpIssue === 'bare-runner');
  assert.equal(runnerWarns.length, 2, 'Expected warnings for active bare npx and uvx only');
  const npxWarn = runnerWarns.find((it) => it.title.includes('ctx'));
  const uvxWarn = runnerWarns.find((it) => it.title.includes('py-mcp'));
  assert.ok(npxWarn && npxWarn.severity === 'warn');
  assert.match(npxWarn.detail, /cmd \/c/i);
  assert.ok(uvxWarn && uvxWarn.severity === 'warn');

  const synthMangled = winHealth.items.find((it) => it.winMcpIssue === 'msys-pathconv');
  assert.ok(synthMangled && synthMangled.severity === 'error');

  // Non-Windows platform does not emit Windows bare runner warnings
  const macHealth = checkEcosystemHealth(eco, { platform: 'darwin' });
  assert.equal(macHealth.items.some((it) => it.winMcpIssue), false);
});

test('#156: validateTomlSyntax and validateConfigSyntax give actionable hint for unescaped Windows backslashes', (t) => {
  const { root, homeDir } = makeTempSandbox('hm-156-toml-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  // 1. Unescaped \U and \P in double-quoted value -> invalid with Windows path hint (no secret leakage)
  const badVal = validateTomlSyntax('cwd = "C:\\Users\\alice_canary_99\\project"\n');
  assert.equal(badVal.valid, false);
  assert.equal(badVal.errorLine, 1);
  assert.match(badVal.errorMessage, /forward slash|C:\/|single-quoted|literal/i);
  assert.equal(badVal.errorMessage.includes('alice_canary_99'), false, 'Must never leak path content');

  // 2. Unescaped Windows path in Codex section header [projects."C:\Users\..."]
  const badHeader = validateTomlSyntax('[projects."C:\\Users\\bob_canary_88\\repo"]\ntrust_level = "trusted"\n');
  assert.equal(badHeader.valid, false);
  assert.equal(badHeader.errorLine, 1);
  assert.match(badHeader.errorMessage, /forward slash|C:\/|single-quoted|literal/i);
  assert.equal(badHeader.errorMessage.includes('bob_canary_88'), false);

  // 3. Unescaped Windows path where escapes happen to be valid TOML (\t, \n) -> warning surfaced
  const sneakyPath = validateTomlSyntax('cwd = "C:\\temp\\notes"\n');
  assert.equal(sneakyPath.valid, true);
  assert.ok(Array.isArray(sneakyPath.warnings) && sneakyPath.warnings.length === 1);
  assert.equal(sneakyPath.warnings[0].line, 1);
  assert.match(sneakyPath.warnings[0].message, /forward slash|C:\/|single-quoted|literal/i);

  // 4. Valid forms: escaped double backslashes, forward slashes, single-quoted literal strings
  const validToml = [
    '[projects."C:\\\\Users\\\\alice\\\\repo"]',
    'cwd = "C:/Users/alice/repo"',
    "script = 'C:\\Users\\alice\\run.cmd'",
  ].join('\n');
  const goodRes = validateTomlSyntax(validToml);
  assert.equal(goodRes.valid, true);
  assert.equal(goodRes.warnings?.length || 0, 0);

  // 5. End-to-end via validateConfigSyntax & runDoctorDiagnostics on ~/.codex/config.toml
  const codexCfgPath = path.join(homeDir, '.codex', 'config.toml');
  writeFileEnsure(codexCfgPath, 'cwd = "C:\\temp\\notes"\n');
  const syntaxRes = validateConfigSyntax({ homeDir });
  const codexRes = syntaxRes.find((r) => r.harness === 'codex');
  assert.ok(codexRes && codexRes.valid === true);
  assert.ok(Array.isArray(codexRes.warnings) && codexRes.warnings.length === 1);

  const diag = runDoctorDiagnostics({ homeDir, pathEnv: '', env: {} });
  const warnItem = diag.items.find((it) => it.kind === 'config-syntax' && it.severity === 'warn');
  assert.ok(warnItem, 'Expected warn config-syntax item for sneaky unescaped Windows path in config.toml');
  assert.match(warnItem.detail, /forward slash|C:\/|single-quoted|literal/i);
});

// ═════════════════════════════════════════════════════════════════════════════
// #159 — Harness hook timeout risks & cross-platform CRLF/shebang breaks
// ═════════════════════════════════════════════════════════════════════════════

test('#159: flags CRLF shebang in Claude Code & Gemini CLI hook scripts, ignores LF scripts and symlinks', (t) => {
  const { root, homeDir, cwd } = makeTempSandbox('hm-159-crlf-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const crlfClaudeScript = path.join(homeDir, '.claude', 'hooks', 'guard.sh');
  const lfClaudeScript = path.join(homeDir, '.claude', 'hooks', 'clean.sh');
  const crlfGeminiScript = path.join(cwd, 'scripts', 'before-tool.sh');

  writeFileEnsure(crlfClaudeScript, '#!/usr/bin/env bash\r\necho ok\r\n');
  writeFileEnsure(lfClaudeScript, '#!/usr/bin/env bash\necho ok\n');
  writeFileEnsure(crlfGeminiScript, '#!/bin/sh\r\nexit 0\r\n');

  writeFileEnsure(
    path.join(homeDir, '.claude', 'settings.json'),
    JSON.stringify({
      hooks: {
        PreToolUse: [
          {
            matcher: 'Bash',
            hooks: [
              { type: 'command', command: `bash "${crlfClaudeScript}"`, timeout: 5 },
              { type: 'command', command: `bash "${lfClaudeScript}"`, timeout: 5 },
            ],
          },
        ],
      },
    })
  );
  writeFileEnsure(
    path.join(homeDir, '.gemini', 'settings.json'),
    JSON.stringify({
      hooks: {
        BeforeTool: [
          {
            hooks: [{ type: 'command', command: 'sh ./scripts/before-tool.sh', timeout: 5000 }],
          },
        ],
      },
    })
  );

  const health = checkEcosystemHealth({ hooks: [] }, { homeDir, cwd });
  const crlfItems = health.items.filter((it) => it.kind === 'hook-crlf');
  assert.equal(crlfItems.length, 2, `Expected 2 CRLF shebang diagnostics, got ${crlfItems.length}`);
  for (const it of crlfItems) {
    assert.ok(it.severity === 'warn' || it.severity === 'error');
    assert.match(it.detail, /bad interpreter/i);
    assert.match(it.detail, /LF/i);
  }
  assert.equal(
    crlfItems.some((it) => it.path === lfClaudeScript),
    false,
    'LF shebang script must not be flagged'
  );

  // Symlinked hook script must not be followed / read
  const symScript = path.join(homeDir, '.claude', 'hooks', 'sym-guard.sh');
  let symOk = false;
  try {
    fs.symlinkSync(crlfClaudeScript, symScript, 'file');
    symOk = true;
  } catch (err) {
    if (err?.code !== 'EPERM' && err?.code !== 'EACCES') throw err;
  }
  if (symOk) {
    const symHealth = checkEcosystemHealth(
      {
        hooks: [
          {
            id: 'hook:claude:Global:PreToolUse:sym',
            kind: 'hook',
            harness: 'claude',
            name: 'PreToolUse',
            event: 'PreToolUse',
            scope: 'Global',
            command: `bash "${symScript}"`,
            timeout: 5,
            enabled: true,
            broken: false,
          },
        ],
      },
      { homeDir, cwd }
    );
    assert.equal(
      symHealth.items.some((it) => it.kind === 'hook-crlf' && it.path === symScript),
      false,
      'Symlinked hook script must not be followed'
    );
  }
});

test('#159: warns when synchronous lifecycle hooks omit timeout or invoke slow uncached npx/uvx', (t) => {
  const { root, homeDir, cwd } = makeTempSandbox('hm-159-timeout-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  writeFileEnsure(
    path.join(homeDir, '.claude', 'settings.json'),
    JSON.stringify({
      hooks: {
        PreToolUse: [
          {
            matcher: 'Bash',
            hooks: [
              { type: 'command', command: 'npx -y @org/linter check' },
              { type: 'command', command: 'echo fast', timeout: 5 },
              { type: 'command', command: 'echo bg', async: true },
            ],
          },
        ],
        UserPromptSubmit: [
          {
            hooks: [{ type: 'command', command: 'uvx ruff check', timeout: 10 }],
          },
        ],
      },
    })
  );

  writeFileEnsure(
    path.join(homeDir, '.gemini', 'settings.json'),
    JSON.stringify({
      hooks: {
        BeforeTool: [
          {
            hooks: [{ type: 'command', command: 'node ./ok.js' }],
          },
        ],
        SessionStart: [
          {
            hooks: [{ type: 'command', command: 'npx --offline local-tool', timeout: 5000 }],
          },
        ],
      },
    })
  );

  const health = checkEcosystemHealth({ hooks: [] }, { homeDir, cwd });
  const timeoutWarns = health.items.filter((it) => it.kind === 'hook-hygiene' && it.hygieneKind === 'missing-timeout');
  const runnerWarns = health.items.filter((it) => it.kind === 'hook-hygiene' && it.hygieneKind === 'slow-runner');

  // PreToolUse npx (missing timeout) + Gemini BeforeTool (missing timeout) = 2
  // Skipped: PreToolUse with timeout:5, PreToolUse with async:true, UserPromptSubmit with timeout:10, SessionStart with timeout:5000
  assert.equal(timeoutWarns.length, 2, `Expected 2 missing-timeout warnings, got ${timeoutWarns.length}`);
  assert.ok(timeoutWarns.some((it) => it.harness === 'claude' && it.title.includes('PreToolUse')));
  assert.ok(timeoutWarns.some((it) => it.harness === 'gemini' && it.title.includes('BeforeTool')));

  // PreToolUse npx -y + UserPromptSubmit uvx = 2; SessionStart npx --offline skipped
  assert.equal(runnerWarns.length, 2, `Expected 2 slow-runner warnings, got ${runnerWarns.length}`);
  assert.ok(runnerWarns.some((it) => it.runner === 'npx'));
  assert.ok(runnerWarns.some((it) => it.runner === 'uvx'));
});

test('#159: respects disableAllHooks precedence across Claude settings layers', (t) => {
  const { root, homeDir, cwd } = makeTempSandbox('hm-159-disableall-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  writeFileEnsure(
    path.join(homeDir, '.claude', 'settings.json'),
    JSON.stringify({
      hooks: {
        PreToolUse: [{ hooks: [{ type: 'command', command: 'npx -y slow-hook' }] }],
      },
    })
  );
  writeFileEnsure(
    path.join(cwd, '.claude', 'settings.local.json'),
    JSON.stringify({ disableAllHooks: true })
  );

  const health = checkEcosystemHealth({ hooks: [] }, { homeDir, cwd });
  assert.equal(health.items.filter((it) => it.kind === 'hook-hygiene' || it.kind === 'hook-crlf').length, 0);
});

test('#155/#156/#159: redactReportText and buildDoctorReport safely scrub paths and URL secrets', (t) => {
  const { root, homeDir, cwd } = makeTempSandbox('hm-report-redact-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const crlfScript = path.join(homeDir, '.claude', 'hooks', 'check.sh');
  writeFileEnsure(crlfScript, '#!/usr/bin/env bash\r\necho hi\r\n');
  writeFileEnsure(
    path.join(homeDir, '.claude', 'settings.json'),
    JSON.stringify({
      hooks: {
        PreToolUse: [{ hooks: [{ type: 'command', command: `bash "${crlfScript}"` }] }],
      },
    })
  );

  // Defense-in-depth URL userinfo (including username-only) and query scrubbing (including punctuation) in redactReportText
  const redactedUrl = redactReportText(
    `See https://alice:SuperSecret99@proxy.example.com/v1?api_key=leak123&token=abc)def and https://opaque-token-only@example.test/ in ${homeDir}`,
    homeDir
  );
  assert.equal(redactedUrl.includes('SuperSecret99'), false);
  assert.equal(redactedUrl.includes('leak123'), false);
  assert.equal(redactedUrl.includes('abc)def'), false, 'Must scrub query value containing punctuation');
  assert.equal(redactedUrl.includes('opaque-token-only'), false, 'Must scrub username-only URL auth');
  assert.equal(redactedUrl.includes(homeDir), false);
  assert.ok(redactedUrl.includes('~'));

  const diag = runDoctorDiagnostics({
    harnesses: [{ id: 'claude', name: 'Claude Code', installed: true }],
    homeDir,
    cwd,
    platform: 'win32',
    pathEnv: '',
    env: {},
    configFiles: [],
  });
  const report = buildDoctorReport({
    appVersion: '2.6.1',
    platform: 'win32',
    arch: 'x64',
    nodeVersion: 'v22.0.0',
    homeDir,
    harnesses: [{ id: 'claude', name: 'Claude Code', installed: true }],
    diagnostics: diag,
  });
  assert.ok(report.includes('hook-crlf'));
  assert.ok(report.includes('hook-hygiene'));
  assert.equal(report.includes(homeDir), false, 'Doctor report must redact homeDir from hook CRLF diagnostics');
});

// ═════════════════════════════════════════════════════════════════════════════
// Adversarial Review Follow-ups (Findings 1-8)
// ═════════════════════════════════════════════════════════════════════════════

test('review #3: runDoctorDiagnostics defaults cwd to active workspace and honors explicit cwd: null opt-out', (t) => {
  const { root, homeDir, cwd } = makeTempSandbox('hm-rev3-cwd-');
  const prevCwd = process.cwd();
  t.after(() => {
    try {
      process.chdir(prevCwd);
    } catch {}
    fs.rmSync(root, { recursive: true, force: true });
  });

  writeFileEnsure(
    path.join(cwd, '.mcp.json'),
    JSON.stringify({ mcpServers: { wsBad: { command: 'cmd', args: ['C:/', 'npx', '-y', '@org/srv'] } } })
  );
  writeFileEnsure(
    path.join(homeDir, '.claude', 'settings.json'),
    JSON.stringify({ hooks: { PreToolUse: [{ hooks: [{ type: 'command', command: 'npx -y slow-tool' }] }] } })
  );
  writeFileEnsure(
    path.join(cwd, '.claude', 'settings.local.json'),
    JSON.stringify({ disableAllHooks: true })
  );

  process.chdir(cwd);
  // Default cwd -> process.cwd(): sees workspace .mcp.json AND workspace disableAllHooks
  const withDefaultCwd = runDoctorDiagnostics({
    harnesses: [],
    homeDir,
    platform: 'win32',
    pathEnv: '',
    env: {},
  });
  assert.ok(
    withDefaultCwd.items.some((it) => it.winMcpIssue === 'msys-pathconv' && it.title.includes('wsBad')),
    'Default cwd must inspect active workspace .mcp.json'
  );
  assert.equal(
    withDefaultCwd.items.some((it) => it.kind === 'hook-hygiene'),
    false,
    'Default cwd must apply workspace disableAllHooks'
  );

  // Explicit cwd: null opts out of workspace inspection
  const withNullCwd = runDoctorDiagnostics({
    harnesses: [],
    homeDir,
    cwd: null,
    platform: 'win32',
    pathEnv: '',
    env: {},
  });
  assert.equal(
    withNullCwd.items.some((it) => it.title.includes('wsBad')),
    false,
    'Explicit cwd: null must skip workspace .mcp.json'
  );
  assert.ok(
    withNullCwd.items.some((it) => it.kind === 'hook-hygiene'),
    'Explicit cwd: null must not apply workspace disableAllHooks'
  );
});

test('review #4: validateTomlSyntax accepts line-ending backslash continuations in multiline basic strings', () => {
  const validMultiline = [
    'prompt = """',
    'hello \\',
    '  world \\   ',
    '  done',
    '"""',
  ].join('\n');
  assert.equal(validateTomlSyntax(validMultiline).valid, true);

  const validOpeningLine = ['prompt = """\\', '  trimmed', '"""'].join('\n');
  assert.equal(validateTomlSyntax(validOpeningLine).valid, true);

  // Trailing backslash + spaces before closing """ on same line (NO newline) is invalid TOML
  const invalidSameLine = 'prompt = """hello \\   """\n';
  assert.equal(validateTomlSyntax(invalidSameLine).valid, false);
});

test('review #5: inspects array-form OpenCode MCP commands, Codex TOML args, and filters deleted/duplicate Claude projects', (t) => {
  const { root, homeDir, cwd } = makeTempSandbox('hm-rev5-mcp-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const deletedProj = path.join(root, 'deleted-project-does-not-exist');
  const liveProj = path.join(root, 'live-project');
  fs.mkdirSync(liveProj, { recursive: true });

  // OpenCode array-form command
  const opencodePath = path.join(homeDir, '.config', 'opencode', 'opencode.jsonc');
  writeFileEnsure(
    opencodePath,
    [
      '// OpenCode config',
      '{',
      '  "mcp": {',
      '    "ocBad": { "command": ["cmd", "C:/", "npx", "-y", "@org/oc"] }',
      '  }',
      '}',
    ].join('\n')
  );

  // Codex TOML [mcp_servers.*] with mangled args
  const codexTomlPath = path.join(homeDir, '.codex', 'config.toml');
  writeFileEnsure(
    codexTomlPath,
    [
      '[mcp_servers.codexBad]',
      'command = "cmd"',
      'args = ["C:/", "npx", "-y", "@org/codex-mcp"]',
      '',
      '[mcp_servers.codexBareNpx]',
      'command = "npx"',
      'args = ["-y", "@org/bare"]',
    ].join('\n')
  );

  // Claude config with global server, identical copy in live project (should dedup), and server in deleted project (should skip)
  writeFileEnsure(
    path.join(homeDir, '.claude.json'),
    JSON.stringify({
      mcpServers: {
        sharedBad: { command: 'cmd', args: ['C:/', 'npx', '-y', '@org/shared'] },
      },
      projects: {
        [liveProj]: {
          mcpServers: {
            sharedBad: { command: 'cmd', args: ['C:/', 'npx', '-y', '@org/shared'] },
          },
        },
        [deletedProj]: {
          mcpServers: {
            ghostBad: { command: 'cmd', args: ['C:/', 'npx', '-y', '@org/ghost'] },
          },
        },
      },
    })
  );

  // Pass flattened OpenCode entry from ecosystem (command: 'cmd', no args) to verify array-form merge recovers args
  const health = checkEcosystemHealth(
    {
      mcpServers: [
        {
          name: 'ocBad',
          source: 'OpenCode',
          harnessId: 'opencode',
          configPath: opencodePath,
          transport: 'stdio',
          command: 'cmd',
          enabled: true,
          broken: false,
        },
      ],
    },
    { platform: 'win32', homeDir, cwd }
  );

  const mangled = health.items.filter((it) => it.winMcpIssue === 'msys-pathconv');
  assert.ok(mangled.some((it) => it.title.includes('ocBad')), 'Must detect array-form OpenCode mangled cmd');
  assert.ok(mangled.some((it) => it.title.includes('codexBad')), 'Must detect Codex TOML mangled cmd');
  assert.equal(
    mangled.filter((it) => it.title.includes('sharedBad')).length,
    1,
    'Identical project copy of global server must be deduplicated'
  );
  assert.equal(
    mangled.some((it) => it.title.includes('ghostBad')),
    false,
    'Deleted local project directory must be skipped'
  );
  assert.ok(
    health.items.some((it) => it.winMcpIssue === 'bare-runner' && it.title.includes('codexBareNpx')),
    'Must detect bare npx in Codex TOML'
  );
});

test('review #6: deduplicates hooks per settings file, skips unknown fallback timeout metadata, distinguishes direct vs interpreter CRLF, and avoids "indefinitely" wording', (t) => {
  const { root, homeDir, cwd } = makeTempSandbox('hm-rev6-hooks-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const directScript = path.join(cwd, 'scripts', 'direct.sh');
  const interpScript = path.join(cwd, 'scripts', 'interp.sh');
  writeFileEnsure(directScript, '#!/usr/bin/env bash\r\necho direct\r\n');
  writeFileEnsure(interpScript, '#!/usr/bin/env bash\r\necho interp\r\n');

  // Same event & index across settings.json and settings.local.json must NOT collide
  writeFileEnsure(
    path.join(homeDir, '.claude', 'settings.json'),
    JSON.stringify({
      hooks: {
        PreToolUse: [{ hooks: [{ type: 'command', command: './scripts/direct.sh' }] }],
      },
    })
  );
  writeFileEnsure(
    path.join(homeDir, '.claude', 'settings.local.json'),
    JSON.stringify({
      hooks: {
        PreToolUse: [{ hooks: [{ type: 'command', command: 'bash ./scripts/interp.sh' }] }],
      },
    })
  );

  // Fallback Antigravity hook without timeout metadata must NOT trigger false missing-timeout warning
  const health = checkEcosystemHealth(
    {
      hooks: [
        {
          id: 'hook:agy:PreToolUse:1',
          kind: 'hook',
          harness: 'agy',
          name: 'PreToolUse',
          event: 'PreToolUse',
          scope: 'Global',
          command: 'node ./ok.js',
          enabled: true,
          broken: false,
        },
      ],
    },
    { homeDir, cwd }
  );

  const timeoutItems = health.items.filter((it) => it.kind === 'hook-hygiene' && it.hygieneKind === 'missing-timeout');
  assert.equal(timeoutItems.length, 2, 'Both settings.json and settings.local.json hooks must report missing timeout');
  assert.equal(
    timeoutItems.some((it) => it.harness === 'agy'),
    false,
    'Fallback hook without timeout metadata must not emit false missing-timeout warning'
  );
  for (const it of timeoutItems) {
    assert.match(it.detail, /default command-hook timeout/i);
    assert.equal(/indefinitely/i.test(it.detail), false);
  }

  const crlfItems = health.items.filter((it) => it.kind === 'hook-crlf');
  assert.equal(crlfItems.length, 2);
  const directCrlf = crlfItems.find((it) => it.path === directScript);
  const interpCrlf = crlfItems.find((it) => it.path === interpScript);
  assert.ok(directCrlf);
  assert.match(directCrlf.detail, /invoked directly.*bad interpreter/i);
  assert.ok(interpCrlf);
  assert.match(interpCrlf.detail, /command not found|syntax/i);
});

test('review #7: Gemini auth coexistence reflects security.auth.selectedType accurately', (t) => {
  const { root, homeDir } = makeTempSandbox('hm-rev7-gemini-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  writeFileEnsure(path.join(homeDir, '.gemini', 'tokens.json'), '{}');
  writeFileEnsure(
    path.join(homeDir, '.gemini', 'settings.json'),
    JSON.stringify({ security: { auth: { selectedType: 'oauth-personal' } } })
  );

  const res = checkAuthPresence(
    [{ id: 'gemini', name: 'Gemini CLI', installed: true }],
    { configs: [] },
    { homeDir, env: { GEMINI_API_KEY: 'dummy-gemini-key' } }
  );
  const conflict = res.items.find((it) => it.key === 'auth-conflict:gemini');
  assert.ok(conflict);
  assert.match(conflict.detail, /oauth-personal/);
  assert.equal(/GEMINI_API_KEY overrides OAuth login/i.test(conflict.detail), false);
});

test('review #8: TUI Doctor category filters, master panel, and inspector render all new diagnostic kinds cleanly', () => {
  const sampleItems = [
    {
      key: 'config-syntax-warn:codex:cfg',
      kind: 'config-syntax',
      severity: 'warn',
      title: 'TOML warning: config.toml (codex)',
      subtitle: 'line 1',
      detail: 'Unescaped Windows backslash warning',
      harness: 'codex',
      path: '~/.codex/config.toml',
      configResult: { format: 'toml', harness: 'codex', valid: true, warnings: [{ line: 1, message: 'Use C:/...' }] },
    },
    {
      key: 'auth-conflict:claude',
      kind: 'auth-conflict',
      severity: 'warn',
      title: 'Claude Code auth override conflict',
      subtitle: 'ANTHROPIC_API_KEY overrides OAuth',
      detail: 'Unset ANTHROPIC_API_KEY',
      envVar: 'ANTHROPIC_API_KEY',
    },
    {
      key: 'auth-override:ANTHROPIC_BASE_URL',
      kind: 'auth-override',
      severity: 'warn',
      title: 'ANTHROPIC_BASE_URL active (Claude Code)',
      subtitle: 'https://proxy.example.test',
      detail: 'Custom base URL active',
      envVar: 'ANTHROPIC_BASE_URL',
      overrideTarget: 'https://proxy.example.test',
    },
    {
      key: 'mcp-win-runner:claude:ctx',
      kind: 'mcp-windows',
      severity: 'warn',
      title: 'MCP ctx (Claude Code) — bare npx on Windows',
      subtitle: 'bare npx',
      detail: 'Prefer cmd /c or direct binary',
      mcp: { name: 'ctx', source: 'Claude Code', transport: 'stdio' },
      path: '~/.claude.json',
    },
    {
      key: 'hook-crlf:claude:PreToolUse:s',
      kind: 'hook-crlf',
      severity: 'warn',
      title: 'Hook PreToolUse (claude) — CRLF shebang',
      subtitle: 'CRLF shebang',
      detail: 'Convert to LF',
      harness: 'claude',
      path: '~/.claude/hooks/a.sh',
    },
    {
      key: 'hook-timeout:claude:PreToolUse:1',
      kind: 'hook-hygiene',
      severity: 'warn',
      title: 'Hook PreToolUse (claude) — no timeout',
      subtitle: 'no timeout',
      detail: 'Add explicit timeout',
      harness: 'claude',
      path: '~/.claude/settings.json',
    },
  ];

  const configFiltered = filterDoctorItemsByCategory(sampleItems, 'config');
  assert.deepEqual(
    configFiltered.map((i) => i.kind),
    ['config-syntax', 'auth-conflict', 'auth-override']
  );

  const ecoFiltered = filterDoctorItemsByCategory(sampleItems, 'ecosystem');
  assert.deepEqual(
    ecoFiltered.map((i) => i.kind),
    ['mcp-windows', 'hook-crlf', 'hook-hygiene']
  );

  const doctorState = {
    tabFilter: { doctor: 'all' },
    tabSort: { doctor: 'severity' },
    doctorDiagnostics: { items: sampleItems, summary: { errors: 0, warnings: 6, info: 0 } },
  };
  const masterPlain = stripAnsi(buildDoctorMasterPanel(doctorState, 100, 18, {}).join('\n'));
  assert.ok(masterPlain.includes('ANTHROPIC_BASE_URL'));
  assert.ok(masterPlain.includes('CRLF shebang'));

  for (const item of sampleItems) {
    const inspPlain = stripAnsi(buildDoctorInspectorPanel(doctorState, item, 70, 18, false, {}).join('\n'));
    assert.ok(inspPlain.length > 0, `Inspector must render ${item.kind}`);
  }
});

test('review #8: CLI hm doctor and hm doctor --json render config warnings, hook hygiene/CRLF, and auth notices', (t) => {
  const { root, homeDir, cwd } = makeTempSandbox('hm-rev8-cli-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const crlfScript = path.join(cwd, 'scripts', 'guard.sh');
  writeFileEnsure(crlfScript, '#!/usr/bin/env bash\r\necho ok\r\n');
  writeFileEnsure(path.join(homeDir, '.codex', 'config.toml'), 'cwd = "C:\\temp\\notes"\n');
  writeFileEnsure(
    path.join(homeDir, '.claude', 'settings.json'),
    JSON.stringify({
      hooks: {
        PreToolUse: [{ hooks: [{ type: 'command', command: './scripts/guard.sh' }] }],
      },
    })
  );
  writeFileEnsure(
    path.join(cwd, '.mcp.json'),
    JSON.stringify({
      mcpServers: { bareNpx: { command: 'npx', args: ['-y', '@org/demo'] } },
    })
  );

  const binPath = path.resolve(process.cwd(), 'bin', 'hm.js');
  const cliEnv = {
    ...process.env,
    HOME: homeDir,
    USERPROFILE: homeDir,
    LOCALAPPDATA: path.join(homeDir, 'AppData', 'Local'),
    APPDATA: path.join(homeDir, 'AppData', 'Roaming'),
    NO_COLOR: '1',
  };

  const humanOut = execFileSync(process.execPath, [binPath, 'doctor'], {
    cwd,
    env: cliEnv,
    encoding: 'utf8',
    windowsHide: true,
  });
  assert.match(humanOut, /\[CONFIG\].*config syntax warning/i);
  assert.match(humanOut, /\[HOOKS\].*hook issue/i);
  assert.match(humanOut, /CRLF shebang/i);
  if (process.platform === 'win32') {
    assert.match(humanOut, /\[MCP\].*Windows MCP warning/i);
  }

  const jsonRaw = execFileSync(process.execPath, [binPath, 'doctor', '--json'], {
    cwd,
    env: cliEnv,
    encoding: 'utf8',
    windowsHide: true,
  });
  const parsed = JSON.parse(jsonRaw);
  assert.ok(parsed.items.some((it) => it.kind === 'config-syntax' && it.severity === 'warn'));
  assert.ok(parsed.items.some((it) => it.kind === 'hook-crlf'));
  assert.ok(parsed.items.some((it) => it.kind === 'hook-hygiene'));
  assert.ok(Array.isArray(parsed.authPresence.conflicts));
  assert.ok(Array.isArray(parsed.authPresence.overrides));
});
