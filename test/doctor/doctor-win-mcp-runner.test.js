import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { collectWindowsMcpIssues, resolveWindowsMcpRunner } from '../../src/doctor/mcp.js';
import { checkEcosystemHealth, runDoctorDiagnostics } from '../../src/doctor.js';
import {
  applyDoctorFix,
  planDoctorFix,
  planDoctorFixes,
  rewriteBareWinMcpInJsonText,
  rewriteBareWinMcpInTomlText,
} from '../../src/doctor-fixers.js';

function makeTempDir(prefix = 'hm-906-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeFileEnsure(filePath, content = '') {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, 'utf8');
}

test('#906 resolveWindowsMcpRunner distinguishes native .exe/.com from .cmd/.bat shims and honors PATHEXT', (t) => {
  const root = makeTempDir('hm-906-resolve-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const exeDir = path.join(root, 'exe-bin');
  const cmdDir = path.join(root, 'cmd-bin');
  const batDir = path.join(root, 'bat-bin');
  const mixedDir = path.join(root, 'mixed-bin');
  const comDir = path.join(root, 'com-bin');
  const dirCollision = path.join(root, 'dir-collision');

  writeFileEnsure(path.join(exeDir, 'uvx.exe'), 'MZ-fake-pe');
  // npm installs both extensionless bash shim `npx` and Windows batch shim `npx.cmd`
  writeFileEnsure(path.join(cmdDir, 'npx'), '#!/bin/sh\n');
  writeFileEnsure(path.join(cmdDir, 'npx.cmd'), '@echo off\r\n');
  writeFileEnsure(path.join(cmdDir, 'uvx.cmd'), '@echo off\r\n');
  writeFileEnsure(path.join(batDir, 'uvx.bat'), '@echo off\r\n');
  writeFileEnsure(path.join(mixedDir, 'uvx.exe'), 'MZ-fake-pe');
  writeFileEnsure(path.join(mixedDir, 'uvx.cmd'), '@echo off\r\n');
  writeFileEnsure(path.join(comDir, 'uvx.com'), 'fake-com');
  fs.mkdirSync(path.join(dirCollision, 'uvx.exe'), { recursive: true });

  // Native .exe and .com
  const uvxExe = resolveWindowsMcpRunner('uvx', { pathEnv: exeDir });
  assert.equal(uvxExe.kind, 'native');
  assert.equal(uvxExe.ext, '.exe');
  assert.equal(uvxExe.path, path.join(exeDir, 'uvx.exe'));

  const uvxCom = resolveWindowsMcpRunner('UVX', { pathEnv: comDir });
  assert.equal(uvxCom.kind, 'native');
  assert.equal(uvxCom.ext, '.com');

  // Batch shims (.cmd / .bat) and extensionless POSIX shim ignored
  const npxCmd = resolveWindowsMcpRunner('npx', { pathEnv: cmdDir });
  assert.equal(npxCmd.kind, 'batch');
  assert.equal(npxCmd.ext, '.cmd');
  assert.equal(npxCmd.path, path.join(cmdDir, 'npx.cmd'));

  const uvxCmd = resolveWindowsMcpRunner('uvx', { pathEnv: cmdDir });
  assert.equal(uvxCmd.kind, 'batch');
  assert.equal(uvxCmd.ext, '.cmd');

  const uvxBat = resolveWindowsMcpRunner('uvx', { pathEnv: batDir });
  assert.equal(uvxBat.kind, 'batch');
  assert.equal(uvxBat.ext, '.bat');

  // PATHEXT ordering within same directory
  const defaultOrder = resolveWindowsMcpRunner('uvx', {
    env: { Path: mixedDir, PathExt: '.COM;.EXE;.BAT;.CMD' },
  });
  assert.equal(defaultOrder.kind, 'native');
  assert.equal(defaultOrder.ext, '.exe');

  const cmdFirstOrder = resolveWindowsMcpRunner('uvx', {
    env: { Path: mixedDir, PathExt: '.CMD;.EXE' },
  });
  assert.equal(cmdFirstOrder.kind, 'batch');
  assert.equal(cmdFirstOrder.ext, '.cmd');

  // PATH directory precedence (first dir wins)
  const cmdDirFirst = resolveWindowsMcpRunner('uvx', { pathEnv: `${cmdDir};${exeDir}` });
  assert.equal(cmdDirFirst.kind, 'batch');
  const exeDirFirst = resolveWindowsMcpRunner('uvx', { pathEnv: `${exeDir};${cmdDir}` });
  assert.equal(exeDirFirst.kind, 'native');

  // Directory named uvx.exe is ignored, relative PATH entries are skipped, empty env is unresolved
  assert.equal(resolveWindowsMcpRunner('uvx', { pathEnv: dirCollision }).kind, 'unresolved');
  assert.equal(resolveWindowsMcpRunner('uvx', { pathEnv: '.;relative\\bin' }).kind, 'unresolved');
  assert.equal(resolveWindowsMcpRunner('uvx', { env: {} }).kind, 'unresolved');

  // Windows drive-letter paths with mock fsOps (works identically on macOS/Linux/WSL/Windows)
  const fakeWinFiles = new Set(['c:\\tools\\uvx.exe', 'c:\\program files\\nodejs\\npx.cmd']);
  const mockFs = {
    statSync(p) {
      if (fakeWinFiles.has(String(p).toLowerCase())) return { isFile: () => true };
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    },
  };
  const winMockUvx = resolveWindowsMcpRunner('uvx', {
    env: { Path: 'C:\\Tools;C:\\Program Files\\nodejs', PATHEXT: '.COM;.EXE;.BAT;.CMD' },
    fsOps: mockFs,
  });
  assert.deepEqual(winMockUvx, { kind: 'native', path: 'C:\\Tools\\uvx.exe', ext: '.exe' });

  const winMockNpx = resolveWindowsMcpRunner('npx', {
    env: { Path: 'C:\\Tools;C:\\Program Files\\nodejs', PATHEXT: '.COM;.EXE;.BAT;.CMD' },
    fsOps: mockFs,
  });
  assert.deepEqual(winMockNpx, { kind: 'batch', path: 'C:\\Program Files\\nodejs\\npx.cmd', ext: '.cmd' });

  // Injectable resolveWindowsCommand override (including CWD-shadow block and bare fallback)
  assert.deepEqual(
    resolveWindowsMcpRunner('uvx', {
      resolveWindowsCommand: () => ({ path: 'C:\\Tools\\uvx.exe', isBatch: false }),
    }),
    { kind: 'native', path: 'C:\\Tools\\uvx.exe', ext: '.exe' }
  );
  assert.deepEqual(
    resolveWindowsMcpRunner('uvx', {
      resolveWindowsCommand: () => ({ path: 'uvx', isBatch: false }),
    }),
    { kind: 'unresolved', path: null, ext: null }
  );
  assert.deepEqual(
    resolveWindowsMcpRunner('uvx', {
      resolveWindowsCommand: () => ({ path: null, isBatch: false, blockedCwdShadow: true }),
    }),
    { kind: 'unresolved', path: null, ext: null }
  );
});

test('#906 collectWindowsMcpIssues & runDoctorDiagnostics skip bare uvx when uvx resolves to native .exe, keep flagging .cmd/.bat shims', (t) => {
  const root = makeTempDir('hm-906-doctor-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const homeDir = path.join(root, 'home');
  const cwd = path.join(root, 'work');
  const binNativeUvxBatchNpx = path.join(root, 'bin-native-uvx');
  const binBatchUvx = path.join(root, 'bin-batch-uvx');
  const binBatUvx = path.join(root, 'bin-bat-uvx');

  writeFileEnsure(path.join(binNativeUvxBatchNpx, 'uvx.exe'), 'MZ-fake-pe');
  writeFileEnsure(path.join(binNativeUvxBatchNpx, 'npx.cmd'), '@echo off\r\n');
  writeFileEnsure(path.join(binBatchUvx, 'uvx.cmd'), '@echo off\r\n');
  writeFileEnsure(path.join(binBatUvx, 'uvx.bat'), '@echo off\r\n');

  const claudeCfg = path.join(homeDir, '.claude.json');
  writeFileEnsure(
    claudeCfg,
    JSON.stringify({
      mcpServers: {
        serena: { command: 'uvx', args: ['--from', 'serena', 'serena-mcp'] },
        context7: { command: 'npx', args: ['-y', '@upstash/context7-mcp'] },
      },
    })
  );
  const codexToml = path.join(homeDir, '.codex', 'config.toml');
  writeFileEnsure(
    codexToml,
    ['[mcp_servers.codexUvx]', 'command = "uvx"', 'args = ["mcp-server"]', ''].join('\n')
  );
  const opencodeCfg = path.join(cwd, 'opencode.json');
  writeFileEnsure(
    opencodeCfg,
    JSON.stringify({
      mcp: {
        ocUvx: { command: ['uvx', 'mcp-tool'] },
      },
    })
  );

  // (a) + (b): uvx -> uvx.exe (NOT flagged) while npx -> npx.cmd (flagged)
  const mixedRes = collectWindowsMcpIssues(
    { mcpServers: [] },
    { platform: 'win32', homeDir, cwd, pathEnv: binNativeUvxBatchNpx }
  );
  const mixedWarns = mixedRes.items.filter((it) => it.winMcpIssue === 'bare-runner');
  assert.equal(mixedWarns.length, 1, `Expected only npx.cmd warning, got: ${mixedWarns.map((w) => w.title).join(', ')}`);
  assert.equal(mixedWarns[0].runner, 'npx');
  assert.equal(mixedWarns[0].resolvedRunnerKind, 'batch');
  assert.equal(mixedWarns[0].resolvedRunnerExt, '.cmd');
  assert.ok(mixedWarns[0].title.includes('context7'));
  assert.equal(mixedWarns.some((it) => it.title.includes('serena') || it.title.includes('codexUvx') || it.title.includes('ocUvx')), false);

  // End-to-end runDoctorDiagnostics forwards pathEnv/env/pathExt to Windows MCP check
  const diag = runDoctorDiagnostics({
    platform: 'win32',
    homeDir,
    cwd,
    pathEnv: binNativeUvxBatchNpx,
    ecosystem: { mcpServers: [] },
  });
  const diagBare = diag.items.filter((it) => it.winMcpIssue === 'bare-runner');
  assert.equal(diagBare.length, 1);
  assert.equal(diagBare[0].runner, 'npx');

  // (c): bare uvx resolving to uvx.cmd -> warning fires
  const uvxCmdRes = checkEcosystemHealth(
    {
      mcpServers: [
        { name: 'serena', source: 'Claude Code', harnessId: 'claude', transport: 'stdio', command: 'uvx', enabled: true },
      ],
    },
    { platform: 'win32', pathEnv: binBatchUvx }
  );
  const uvxCmdWarn = uvxCmdRes.items.find((it) => it.winMcpIssue === 'bare-runner');
  assert.ok(uvxCmdWarn, 'Expected bare-runner warning when uvx resolves to uvx.cmd');
  assert.equal(uvxCmdWarn.runner, 'uvx');
  assert.equal(uvxCmdWarn.resolvedRunnerKind, 'batch');
  assert.equal(uvxCmdWarn.resolvedRunnerExt, '.cmd');
  assert.match(uvxCmdWarn.detail, /uvx\.cmd/i);

  // (c2): bare uvx resolving to uvx.bat -> warning fires
  const uvxBatRes = checkEcosystemHealth(
    {
      mcpServers: [
        { name: 'serena', source: 'Claude Code', harnessId: 'claude', transport: 'stdio', command: 'uvx', enabled: true },
      ],
    },
    { platform: 'win32', pathEnv: binBatUvx }
  );
  const uvxBatWarn = uvxBatRes.items.find((it) => it.winMcpIssue === 'bare-runner');
  assert.ok(uvxBatWarn, 'Expected bare-runner warning when uvx resolves to uvx.bat');
  assert.equal(uvxBatWarn.resolvedRunnerKind, 'batch');
  assert.equal(uvxBatWarn.resolvedRunnerExt, '.bat');

  // Non-Windows platforms never emit Windows bare-runner warnings
  for (const plat of ['darwin', 'linux']) {
    const nonWin = collectWindowsMcpIssues({ mcpServers: [] }, { platform: plat, homeDir, cwd, pathEnv: binBatchUvx });
    assert.equal(nonWin.items.length, 0);
  }
});

test('#906 bare-runner fixer never wraps native .exe runners in cmd /c across JSON, JSONC array, and Codex TOML', async (t) => {
  const root = makeTempDir('hm-906-fixer-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const binDir = path.join(root, 'bin');
  const batchUvxDir = path.join(root, 'batch-uvx');
  writeFileEnsure(path.join(binDir, 'uvx.exe'), 'MZ-fake-pe');
  writeFileEnsure(path.join(binDir, 'npx.cmd'), '@echo off\r\n');
  writeFileEnsure(path.join(batchUvxDir, 'uvx.cmd'), '@echo off\r\n');

  // 1. JSON with bare uvx resolving to uvx.exe -> planDoctorFix skips, never rewrites to cmd /c
  const uvxJsonPath = path.join(root, 'uvx-only.json');
  const origUvxJson =
    JSON.stringify({ mcpServers: { serena: { command: 'uvx', args: ['--from', 'serena', 'serena-mcp'] } } }, null, 2) + '\n';
  writeFileEnsure(uvxJsonPath, origUvxJson);

  const uvxItem = {
    key: 'mcp-win-runner:claude:serena',
    kind: 'mcp-windows',
    path: uvxJsonPath,
    winMcpIssue: 'bare-runner',
    runner: 'uvx',
    mcp: { name: 'serena', configPath: uvxJsonPath },
  };
  const uvxPlan = await planDoctorFix(uvxItem, { homeDir: root, platform: 'win32', pathEnv: binDir });
  assert.equal(uvxPlan.ok, true);
  assert.equal(uvxPlan.status, 'skipped');
  assert.match(uvxPlan.reason || '', /native Windows executable/i);
  assert.equal(fs.readFileSync(uvxJsonPath, 'utf8'), origUvxJson);

  // 2. OpenCode JSONC array command with native uvx.exe -> skipped
  const ocPath = path.join(root, 'opencode.jsonc');
  const origOc = '{\n  // comment\n  "mcp": { "serena": { "command": ["uvx", "serena-mcp"] } }\n}\n';
  writeFileEnsure(ocPath, origOc);
  const ocPlan = await planDoctorFix(
    {
      key: 'mcp-win-runner:opencode:serena',
      kind: 'mcp-windows',
      path: ocPath,
      winMcpIssue: 'bare-runner',
      runner: 'uvx',
      mcp: { name: 'serena', configPath: ocPath },
    },
    { homeDir: root, platform: 'win32', env: { PATH: binDir, PATHEXT: '.COM;.EXE;.BAT;.CMD' } }
  );
  assert.equal(ocPlan.ok, true);
  assert.equal(ocPlan.status, 'skipped');
  assert.equal(fs.readFileSync(ocPath, 'utf8'), origOc);

  // 3. Codex TOML with native uvx.exe -> skipped, while TOML backslash + native uvx.exe fixes ONLY the backslash
  const tomlPath = path.join(root, 'config.toml');
  const origToml = [
    '[mcp_servers.serena]',
    'command = "uvx"',
    'args = ["--from", "serena", "serena-mcp"]',
    'cwd = "C:\\Users\\demo\\repo"',
    '',
  ].join('\n');
  writeFileEnsure(tomlPath, origToml);

  const tomlUvxOnlyPlan = await planDoctorFix(
    {
      key: 'mcp-win-runner:codex:serena',
      kind: 'mcp-windows',
      path: tomlPath,
      winMcpIssue: 'bare-runner',
      runner: 'uvx',
      mcp: { name: 'serena', configPath: tomlPath },
    },
    { homeDir: root, platform: 'win32', pathEnv: binDir }
  );
  assert.equal(tomlUvxOnlyPlan.ok, true);
  assert.equal(tomlUvxOnlyPlan.status, 'skipped');

  const combinedTomlPlans = await planDoctorFixes(
    {
      items: [
        {
          key: `config-syntax-warn:codex:${tomlPath}`,
          kind: 'config-syntax',
          path: tomlPath,
          configResult: { format: 'toml', warnings: [{ message: 'unescaped windows backslash' }] },
        },
        {
          key: 'mcp-win-runner:codex:serena',
          kind: 'mcp-windows',
          path: tomlPath,
          winMcpIssue: 'bare-runner',
          runner: 'uvx',
          mcp: { name: 'serena', configPath: tomlPath },
        },
      ],
    },
    { homeDir: root, platform: 'win32', pathEnv: binDir }
  );
  assert.equal(combinedTomlPlans.planned.length, 1);
  assert.equal(combinedTomlPlans.planned[0].status, 'planned');
  assert.ok(combinedTomlPlans.planned[0].afterText.includes('command = "uvx"'), 'native uvx.exe must remain unwrapped');
  assert.ok(combinedTomlPlans.planned[0].afterText.includes('cwd = "C:\\\\Users\\\\demo\\\\repo"'), 'backslash fix must still apply');

  // 4. Mixed JSON file: serena (uvx.exe -> skipped) + context7 (npx.cmd -> wrapped in cmd /c)
  const mixedPath = path.join(root, 'mixed.json');
  writeFileEnsure(
    mixedPath,
    JSON.stringify(
      {
        mcpServers: {
          serena: { command: 'uvx', args: ['serena-mcp'] },
          context7: { command: 'npx', args: ['-y', '@upstash/context7-mcp'] },
        },
      },
      null,
      2
    ) + '\n'
  );
  const mixedPlans = await planDoctorFixes(
    {
      items: [
        {
          key: 'mcp-win-runner:claude:serena',
          kind: 'mcp-windows',
          path: mixedPath,
          winMcpIssue: 'bare-runner',
          runner: 'uvx',
          mcp: { name: 'serena', configPath: mixedPath },
        },
        {
          key: 'mcp-win-runner:claude:context7',
          kind: 'mcp-windows',
          path: mixedPath,
          winMcpIssue: 'bare-runner',
          runner: 'npx',
          mcp: { name: 'context7', configPath: mixedPath },
        },
      ],
    },
    { homeDir: root, platform: 'win32', pathEnv: binDir }
  );
  assert.equal(mixedPlans.planned.length, 1);
  assert.equal(mixedPlans.planned[0].status, 'planned');
  assert.ok(mixedPlans.planned[0].warnings?.some((w) => /serena/i.test(w)));

  const applied = await applyDoctorFix(mixedPlans.planned[0], {
    homeDir: root,
    platform: 'win32',
    createBackup: (_act, paths) => ({ ok: true, snapshot: { id: 'snap-906-1', entries: paths.map((p) => ({ kind: 'file', path: p })) } }),
  });
  assert.equal(applied.ok, true, applied.error || '');
  const afterMixed = JSON.parse(fs.readFileSync(mixedPath, 'utf8'));
  assert.equal(afterMixed.mcpServers.serena.command, 'uvx');
  assert.deepEqual(afterMixed.mcpServers.serena.args, ['serena-mcp']);
  assert.equal(afterMixed.mcpServers.context7.command, 'cmd');
  assert.deepEqual(afterMixed.mcpServers.context7.args, ['/c', 'npx', '-y', '@upstash/context7-mcp']);

  // 5. Bare uvx resolving to uvx.cmd shim -> cmd /c fix still plans and applies
  const shimUvxPath = path.join(root, 'uvx-shim.json');
  writeFileEnsure(
    shimUvxPath,
    JSON.stringify({ mcpServers: { serena: { command: 'uvx', args: ['serena-mcp'] } } }, null, 2) + '\n'
  );
  const shimPlan = await planDoctorFix(
    {
      key: 'mcp-win-runner:claude:serena',
      kind: 'mcp-windows',
      path: shimUvxPath,
      winMcpIssue: 'bare-runner',
      runner: 'uvx',
      mcp: { name: 'serena', configPath: shimUvxPath },
    },
    { homeDir: root, platform: 'win32', pathEnv: batchUvxDir }
  );
  assert.equal(shimPlan.ok, true);
  assert.equal(shimPlan.status, 'planned');
  const shimApplied = await applyDoctorFix(shimPlan, {
    homeDir: root,
    platform: 'win32',
    createBackup: (_act, paths) => ({ ok: true, snapshot: { id: 'snap-906-2', entries: paths.map((p) => ({ kind: 'file', path: p })) } }),
  });
  assert.equal(shimApplied.ok, true, shimApplied.error || '');
  const afterShim = JSON.parse(fs.readFileSync(shimUvxPath, 'utf8'));
  assert.equal(afterShim.mcpServers.serena.command, 'cmd');
  assert.deepEqual(afterShim.mcpServers.serena.args, ['/c', 'uvx', 'serena-mcp']);

  // 6. Direct text rewriters honor explicit pathEnv/env guard while staying pure when omitted
  const directJson = rewriteBareWinMcpInJsonText(origUvxJson, { serverName: 'serena', runner: 'uvx', pathEnv: binDir });
  assert.equal(directJson.changed, false);
  assert.deepEqual(directJson.skippedNativeRunners, ['serena']);

  const directToml = rewriteBareWinMcpInTomlText(origToml, { serverName: 'serena', runner: 'uvx', pathEnv: binDir });
  assert.equal(directToml.changed, false);
  assert.deepEqual(directToml.skippedNativeRunners, ['serena']);
});
