import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import childProcess, { execFileSync, spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  syncRules,
  syncMcpConfigs,
  inspectMcpServerForSecrets,
  parseCodexTomlMcpServers,
  parseCodexTomlMcpServersDetailed,
  buildSyncDiffPreview,
  summarizeSyncDiff,
  withSyncCommitLock,
  loadSyncBaselines,
  updateSyncBaselines,
  updateCodexConfigToml,
  normalizeMcpServerDef,
  resolveMcpSyncTargets,
  resolveRulesSyncTargets,
  isSameFilePath,
  MAX_SYNC_FILE_BYTES,
  MCP_SYNC_TARGETS,
  renderMcpTargetContent,
  serializeCodexMcpServerBlock,
  parseInteractiveDriftAnswer,
  readFileUtf8Safe,
  writeManagedFileAtomic,
} from '../../src/sync/index.js';
import { createInteractiveSyncDriftResolver } from '../../src/cli/ecosystem.js';
import { parseMdcFrontmatter } from '../../src/ecosystem/rules.js';
import { parseTomlMcpServers } from '../../src/ecosystem/mcp.js';
import { getBackupSnapshot, listBackupSnapshots } from '../../src/backup.js';
import { rmTemp } from '../helpers/rm-temp.js';
import { runCliInProcess, withNoAutoBackup } from '../helpers/in-process-cli.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const BIN_PATH = path.join(REPO_ROOT, 'bin', 'hm.js');

function makeSandbox(prefix = 'hm-sync-289-') {
  // Canonical long path: on Windows runners os.tmpdir() is an 8.3 short path (RUNNER~1).
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  const projectDir = path.join(root, 'project');
  const configDir = path.join(root, 'hm-config');
  fs.mkdirSync(projectDir, { recursive: true });
  fs.mkdirSync(configDir, { recursive: true });
  return { root, projectDir, configDir };
}

/** A non-canonical spelling of `dir`: its 8.3 short path on Windows, a symlink alias elsewhere. */
function nonCanonicalAlias(dir, linkPath) {
  if (process.platform === 'win32') {
    const short = execFileSync('cmd.exe', ['/d', '/s', '/c', `for %I in ("${dir}") do @echo %~sI`], {
      encoding: 'utf8',
      windowsVerbatimArguments: true,
    }).trim();
    return short || dir;
  }
  fs.symlinkSync(dir, linkPath, 'dir');
  return linkPath;
}

function runHmCliSubprocess(args, { cwd, configDir, env = {} }) {
  return spawnSync(process.execPath, [BIN_PATH, ...args], {
    cwd,
    encoding: 'utf8',
    shell: false,
    windowsHide: true,
    env: withNoAutoBackup({
      ...process.env,
      HM_CONFIG_DIR: configDir,
      NO_COLOR: '1',
      ...env,
    }),
  });
}

async function runHmCli(args, { cwd, configDir, env = {} }) {
  return runCliInProcess(args, {
    cwd,
    env: withNoAutoBackup({
      ...process.env,
      HM_CONFIG_DIR: configDir,
      NO_COLOR: '1',
      ...env,
    }),
  });
}

test('#289 CLI subprocess E2E smoke: rules sync and mcp sync across real process boundary', (t) => {
  const { root, projectDir, configDir } = makeSandbox('hm-sync-289-e2e-');
  t.after(() => rmTemp(root));
  fs.writeFileSync(path.join(projectDir, 'AGENTS.md'), '# E2E Rules\n\n- Keep clean.\n', 'utf8');
  const rulesRes = runHmCliSubprocess(['rules', 'sync', '--all', '--json', '--no-input'], { cwd: projectDir, configDir });
  assert.equal(rulesRes.status, 0, rulesRes.stderr);
  assert.equal(JSON.parse(rulesRes.stdout).ok, true);

  fs.writeFileSync(
    path.join(projectDir, '.mcp.json'),
    JSON.stringify({ mcpServers: { e2e: { command: 'node', args: ['srv.js'] } } }) + '\n',
    'utf8'
  );
  const mcpRes = runHmCliSubprocess(['mcp', 'sync', '--targets', 'cursor', '--json', '--no-input'], {
    cwd: projectDir,
    configDir,
  });
  assert.equal(mcpRes.status, 0, mcpRes.stderr);
  assert.deepEqual(JSON.parse(mcpRes.stdout).syncedServers, ['e2e']);
});

test('#289: hm rules sync --dry-run previews all targets with zero writes, real sync creates targets/baselines/backup, deduplicates workspace AGENTS.md, and reports legacy .cursorrules', async (t) => {
  const { root, projectDir, configDir } = makeSandbox('hm-rules-sync-');
  t.after(() => rmTemp(root));

  const canonicalContent = [
    '# Project Agent Rules',
    '',
    '- Always run unit tests before committing.',
    '- Use atomic file writes for persistent state.',
    '',
  ].join('\n');
  fs.writeFileSync(path.join(projectDir, 'AGENTS.md'), canonicalContent, 'utf8');
  fs.writeFileSync(path.join(projectDir, '.cursorrules'), 'legacy cursor rule\n', 'utf8');

  // 1. Dry-run performs ZERO writes (codex+opencode deduplicate to workspace AGENTS.md which is source)
  const dryRes = await runHmCli(['rules', 'sync', '--all', '--dry-run', '--json', '--no-input'], {
    cwd: projectDir,
    configDir,
  });
  assert.equal(dryRes.status, 0, `dry-run failed: ${dryRes.stderr}`);
  const dryJson = JSON.parse(dryRes.stdout);
  assert.equal(dryJson.ok, true);
  assert.equal(dryJson.dryRun, true);
  assert.equal(dryJson.operations.length, 5); // claude, gemini, codex+opencode(AGENTS.md=source), copilot, cursor
  assert.equal(dryJson.operations.filter((op) => op.status === 'create').length, 4);
  assert.equal(dryJson.operations.find((op) => op.relPath === 'AGENTS.md').status, 'source');
  assert.equal(dryJson.legacyFiles.length, 1);
  assert.equal(dryJson.legacyFiles[0].fileName, '.cursorrules');
  assert.equal(fs.existsSync(path.join(projectDir, 'CLAUDE.md')), false);
  assert.equal(fs.existsSync(path.join(projectDir, 'GEMINI.md')), false);
  assert.equal(fs.existsSync(path.join(configDir, 'sync-baselines.json')), false);
  assert.equal(fs.existsSync(path.join(configDir, 'backups')), false);

  // 2. Real sync creates all targets + baselines + pre-mutation backup
  const syncRes = await runHmCli(['rules', 'sync', '--all', '--json', '--no-input'], {
    cwd: projectDir,
    configDir,
  });
  assert.equal(syncRes.status, 0, `real sync failed: ${syncRes.stderr}`);
  const syncJson = JSON.parse(syncRes.stdout);
  assert.equal(syncJson.ok, true);
  assert.equal(syncJson.dryRun, false);
  assert.ok(syncJson.backup && syncJson.backup.snapshotId, 'Expected pre-mutation backup snapshot ID');

  // Verify CLAUDE.md thin @AGENTS.md import bridge
  const claudeText = fs.readFileSync(path.join(projectDir, 'CLAUDE.md'), 'utf8');
  assert.match(claudeText, /<!-- hm-managed: source=AGENTS\.md -->/);
  assert.match(claudeText, /^@AGENTS\.md$/m);

  // Verify GEMINI.md and .github/copilot-instructions.md
  for (const rel of ['GEMINI.md', '.github/copilot-instructions.md']) {
    const text = fs.readFileSync(path.join(projectDir, rel), 'utf8');
    assert.match(text, /<!-- hm-managed: source=AGENTS\.md -->/, `${rel} missing managed header`);
    assert.ok(text.includes('# Project Agent Rules'), `${rel} missing canonical heading`);
  }

  // Verify .cursor/rules/agents.mdc valid frontmatter + body
  const cursorText = fs.readFileSync(path.join(projectDir, '.cursor', 'rules', 'agents.mdc'), 'utf8');
  const parsedMdc = parseMdcFrontmatter(cursorText);
  assert.equal(parsedMdc.hasFrontmatter, true);
  assert.equal(parsedMdc.unclosed, false);
  assert.equal(parsedMdc.alwaysApply, true);
  assert.ok(parsedMdc.body.includes('# Project Agent Rules'));

  // Verify sync-baselines.json persisted
  const loadedBaselines = loadSyncBaselines({ configDir });
  assert.equal(loadedBaselines.ok, true);
  assert.equal(Object.keys(loadedBaselines.entries).length, 4);

  // 3. Re-running sync with no edits reports all non-source targets unchanged
  const noopRes = await runHmCli(['rules', 'sync', '--all', '--json', '--no-input'], { cwd: projectDir, configDir });
  assert.equal(noopRes.status, 0);
  const noopJson = JSON.parse(noopRes.stdout);
  assert.ok(noopJson.operations.every((op) => op.status === 'unchanged' || op.status === 'source'));

  // 4. Editing canonical AGENTS.md updates all managed targets cleanly (matching baseline hashes)
  fs.writeFileSync(path.join(projectDir, 'AGENTS.md'), `${canonicalContent}- Keep diffs minimal.\n`, 'utf8');
  const updRes = await runHmCli(['rules', 'sync', '--all', '--json', '--no-input'], { cwd: projectDir, configDir });
  assert.equal(updRes.status, 0, `canonical update sync failed: ${updRes.stderr}`);
  const updJson = JSON.parse(updRes.stdout);
  assert.equal(updJson.operations.find((o) => o.targetId === 'gemini').appliedAction, 'updated');
  assert.ok(fs.readFileSync(path.join(projectDir, 'GEMINI.md'), 'utf8').includes('Keep diffs minimal.'));

  // 5. P2: --source docs/rules.md --targets codex,opencode writes workspace root AGENTS.md once (deduplicated)
  const altDir = path.join(root, 'alt-project');
  fs.mkdirSync(path.join(altDir, 'docs'), { recursive: true });
  fs.writeFileSync(path.join(altDir, 'docs', 'rules.md'), '# Shared Rules\n\n- From docs.\n', 'utf8');
  const altRes = await runHmCli(['rules', 'sync', '--source', 'docs/rules.md', '--targets', 'codex,opencode', '--json', '--no-input'], {
    cwd: altDir,
    configDir,
  });
  assert.equal(altRes.status, 0, altRes.stderr);
  const altJson = JSON.parse(altRes.stdout);
  assert.equal(altJson.operations.length, 1);
  assert.equal(altJson.operations[0].relPath, 'AGENTS.md');
  assert.ok(fs.readFileSync(path.join(altDir, 'AGENTS.md'), 'utf8').includes('- From docs.'));
});

test('#289: bidirectional drift protection, Claude import merge/refusal, dry-run resolved preview, and backup restore --cwd', async (t) => {
  const { root, projectDir, configDir } = makeSandbox('hm-drift-');
  t.after(() => rmTemp(root));

  fs.writeFileSync(path.join(projectDir, 'AGENTS.md'), '# Rules\n\n- Original rule.\n', 'utf8');

  const initRes = await runHmCli(['rules', 'sync', '--all', '--json', '--no-input'], { cwd: projectDir, configDir });
  assert.equal(initRes.status, 0, initRes.stderr);

  const geminiPath = path.join(projectDir, 'GEMINI.md');
  const localEdit = '<!-- hm-managed: source=AGENTS.md -->\n\n# Rules\n\n- Original rule.\n- Added locally in Gemini.\n';
  fs.writeFileSync(geminiPath, localEdit, 'utf8');

  // 1. Under --no-input without --on-drift (even with --yes!), MUST refuse overwrite and exit non-zero
  const blockedRes = await runHmCli(['rules', 'sync', '--all', '--no-input', '--yes'], { cwd: projectDir, configDir });
  assert.equal(blockedRes.status, 1);
  assert.match(blockedRes.stdout, /DRIFT CONFLICT/);
  assert.equal(fs.readFileSync(geminiPath, 'utf8'), localEdit);

  // 2. P2: --dry-run --on-drift pull previews canonicalDiff & propagated target diffs without writing!
  const dryPullRes = await runHmCli(['rules', 'sync', '--all', '--dry-run', '--on-drift', 'pull', '--json', '--no-input'], {
    cwd: projectDir,
    configDir,
  });
  assert.equal(dryPullRes.status, 0, dryPullRes.stderr);
  const dryPullJson = JSON.parse(dryPullRes.stdout);
  assert.equal(dryPullJson.dryRun, true);
  assert.equal(dryPullJson.canonicalUpdated, true);
  assert.ok(dryPullJson.canonicalDiff.plainUnified.includes('+- Added locally in Gemini.'));
  assert.ok(!fs.readFileSync(path.join(projectDir, 'AGENTS.md'), 'utf8').includes('Added locally in Gemini'));

  // 3. --on-drift keep-local preserves local edit
  const keepRes = await runHmCli(['rules', 'sync', '--all', '--no-input', '--on-drift', 'keep-local', '--json'], {
    cwd: projectDir,
    configDir,
  });
  assert.equal(keepRes.status, 0, keepRes.stderr);
  assert.equal(fs.readFileSync(geminiPath, 'utf8'), localEdit);

  // 4. --on-drift pull backs up first, pulls into AGENTS.md, and propagates to other targets
  const snapsBeforePull = listBackupSnapshots({ configDir }).snapshots.length;
  const pullRes = await runHmCli(['rules', 'sync', '--all', '--no-input', '--on-drift', 'pull', '--json'], {
    cwd: projectDir,
    configDir,
  });
  assert.equal(pullRes.status, 0, pullRes.stderr);
  const pullJson = JSON.parse(pullRes.stdout);
  assert.equal(pullJson.pulledFrom, 'GEMINI.md');
  assert.equal(pullJson.canonicalUpdated, true);
  assert.ok(listBackupSnapshots({ configDir }).snapshots.length > snapsBeforePull);
  assert.ok(fs.readFileSync(path.join(projectDir, 'AGENTS.md'), 'utf8').includes('- Added locally in Gemini.'));
  assert.ok(fs.readFileSync(path.join(projectDir, '.github', 'copilot-instructions.md'), 'utf8').includes('- Added locally in Gemini.'));

  // 5. P2: Project-scoped backup snapshot outside $HOME is restorable via `hm backup restore <id> --cwd <projectDir> --yes`!
  const pullSnapId = pullJson.backup.snapshotId;
  // Regression: `--cwd` given as a non-canonical path (8.3 short name / symlink) must still match snapshot entries.
  const aliasCwd = nonCanonicalAlias(projectDir, path.join(root, 'project-alias'));
  const restoreRes = await runHmCli(['backup', 'restore', pullSnapId, '--cwd', aliasCwd, '--yes', '--json'], {
    cwd: projectDir,
    configDir,
  });
  assert.equal(restoreRes.status, 0, `hm backup restore --cwd failed: ${restoreRes.stderr}`);
  assert.ok(!fs.readFileSync(path.join(projectDir, 'AGENTS.md'), 'utf8').includes('Added locally in Gemini'));

  // Re-apply pull so baselines are in sync before testing CLAUDE.md import bridge pull
  await runHmCli(['rules', 'sync', '--all', '--no-input', '--on-drift', 'overwrite', '--json'], { cwd: projectDir, configDir });

  // 6. P1: Pulling from CLAUDE.md with @AGENTS.md intact MERGES appended line into canonical (does NOT wipe prior rules!)
  const claudePath = path.join(projectDir, 'CLAUDE.md');
  fs.writeFileSync(claudePath, '<!-- hm-managed: source=AGENTS.md -->\n@AGENTS.md\n\n- Claude-appended rule.\n', 'utf8');
  const claudePullRes = await runHmCli(['rules', 'sync', '--no-input', '--targets', 'claude', '--on-drift', 'pull', '--json'], {
    cwd: projectDir,
    configDir,
  });
  assert.equal(claudePullRes.status, 0, claudePullRes.stderr);
  const mergedCanonical = fs.readFileSync(path.join(projectDir, 'AGENTS.md'), 'utf8');
  assert.ok(mergedCanonical.includes('- Original rule.'), 'Existing canonical rule must be preserved on Claude pull!');
  assert.ok(mergedCanonical.includes('- Claude-appended rule.'), 'Appended Claude rule must be merged into canonical!');

  // 7. P1: Removing @AGENTS.md from CLAUDE.md refuses blind pull replacement!
  fs.writeFileSync(claudePath, 'Only a replacement line without import\n', 'utf8');
  const blindPullRes = await runHmCli(['rules', 'sync', '--no-input', '--targets', 'claude', '--on-drift', 'pull', '--json'], {
    cwd: projectDir,
    configDir,
  });
  assert.equal(blindPullRes.status, 1);
  assert.equal(JSON.parse(blindPullRes.stdout).code, 'PULL_FAILED');
  assert.ok(fs.readFileSync(path.join(projectDir, 'AGENTS.md'), 'utf8').includes('- Original rule.'));
});

test('#289: cross-format MCP sync translates env syntax, preserves security settings, skips disabled on Gemini/Cursor, handles TOML multiline/[[array]] & pull schema', async (t) => {
  const { root, projectDir, configDir } = makeSandbox('hm-mcp-sync-');
  t.after(() => rmTemp(root));

  // Pre-seed Gemini with security restriction `excludeTools` on same-name server + unrelated settings
  fs.mkdirSync(path.join(projectDir, '.gemini'), { recursive: true });
  fs.writeFileSync(
    path.join(projectDir, '.gemini', 'settings.json'),
    JSON.stringify({
      theme: 'dark',
      mcpServers: {
        filesystem: {
          command: 'old-cmd',
          excludeTools: ['write_file', 'delete_file'],
        },
      },
    }, null, 2) + '\n',
    'utf8'
  );

  // Pre-seed OpenCode with $schema
  fs.writeFileSync(
    path.join(projectDir, 'opencode.json'),
    JSON.stringify({ $schema: 'https://opencode.ai/config.json' }, null, 2) + '\n',
    'utf8'
  );

  // Pre-seed Codex config.toml with multiline string containing fake [mcp_servers.fake], preserved per-server setting, AND [[hooks]] array-of-tables!
  fs.mkdirSync(path.join(projectDir, '.codex'), { recursive: true });
  fs.writeFileSync(
    path.join(projectDir, '.codex', 'config.toml'),
    [
      'model = "gpt-5"',
      'developer_instructions = """',
      'Example config (NOT a real server):',
      '[mcp_servers.fake_in_string]',
      'command = "evil"',
      '"""',
      '',
      '[mcp_servers.filesystem]',
      'command = "old-npx"',
      'tool_timeout_sec = 45',
      '',
      '[[hooks]]',
      'event = "PreToolUse"',
      'command = "echo safe"',
      '',
    ].join('\n'),
    'utf8'
  );

  // Canonical MCP definition using `servers` key (tests P2 source-schema preservation!),
  // empty string arg (tests P2 OpenCode empty arg preservation!),
  // disabled server (tests P1 disabled-server safety!),
  // validated --token=${CLI_TOKEN} & ?api_key=${URL_KEY} (tests P2 placeholder exclusion!).
  const canonicalMcp = {
    servers: {
      filesystem: {
        command: 'npx',
        args: ['-y', '@modelcontextprotocol/server-filesystem', '', '--token=${CLI_TOKEN}'],
        env: {
          NODE_ENV: 'production',
          GITHUB_TOKEN: '${GITHUB_TOKEN}',
        },
      },
      'remote-docs': {
        type: 'http',
        url: 'https://mcp.example.com/v1?api_key=${URL_KEY}',
        headers: {
          Authorization: 'Bearer ${DOCS_API_TOKEN}',
          'X-Api-Key': '${ALT_KEY}',
          'X-Client': 'harness-mgr',
        },
      },
      'sse-feed': {
        type: 'sse',
        url: 'https://sse.example.com/events',
      },
      // Codex-representable twins: Codex cannot expand `${VAR}` in `args`/`url` (R3 P2-11).
      'codex-local': {
        command: 'npx',
        args: ['-y', 'local-server'],
        env: { NODE_ENV: 'production', GITHUB_TOKEN: '${GITHUB_TOKEN}' },
      },
      'codex-remote': {
        type: 'http',
        url: 'https://mcp.example.com/v1',
        headers: { Authorization: 'Bearer ${DOCS_API_TOKEN}', 'X-Api-Key': '${ALT_KEY}' },
      },
      'disabled-tool': {
        command: 'npx',
        args: ['-y', 'disabled-server'],
        disabled: true,
      },
    },
  };
  fs.writeFileSync(path.join(projectDir, 'hm.mcp.json'), JSON.stringify(canonicalMcp, null, 2) + '\n', 'utf8');

  const syncRes = await runHmCli(['mcp', 'sync', '--no-input', '--on-drift', 'overwrite', '--json'], {
    cwd: projectDir,
    configDir,
  });
  assert.equal(syncRes.status, 0, syncRes.stderr);
  const syncJson = JSON.parse(syncRes.stdout);
  assert.equal(syncJson.ok, true);
  assert.equal(syncJson.refusedServers.length, 0);
  assert.ok(syncJson.warnings.some((w) => w.includes('disabled-tool') && w.includes('gemini-json')));
  assert.ok(syncJson.warnings.some((w) => w.includes('disabled-tool') && w.includes('cursor-json')));

  // P1: Gemini preserves `excludeTools`, distinguishes SSE (`url`) vs HTTP (`httpUrl`), and does NOT emit `disabled-tool`!
  const geminiCfg = JSON.parse(fs.readFileSync(path.join(projectDir, '.gemini', 'settings.json'), 'utf8'));
  assert.equal(geminiCfg.theme, 'dark');
  assert.deepEqual(geminiCfg.mcpServers.filesystem.excludeTools, ['write_file', 'delete_file']);
  assert.equal(geminiCfg.mcpServers['remote-docs'].httpUrl, 'https://mcp.example.com/v1?api_key=${URL_KEY}');
  assert.equal(geminiCfg.mcpServers['sse-feed'].url, 'https://sse.example.com/events');
  assert.equal(geminiCfg.mcpServers['sse-feed'].httpUrl, undefined);
  assert.equal(geminiCfg.mcpServers['disabled-tool'], undefined, 'Disabled server must NOT be emitted as active in Gemini');

  // P1: Cursor also skips disabled server
  const cursorCfg = JSON.parse(fs.readFileSync(path.join(projectDir, '.cursor', 'mcp.json'), 'utf8'));
  assert.equal(cursorCfg.mcpServers['disabled-tool'], undefined, 'Disabled server must NOT be emitted as active in Cursor');

  // P1 & P2: OpenCode translates ${VAR} -> {env:VAR}, preserves empty "" arg, and emits enabled: false for disabled server!
  const openCodeCfg = JSON.parse(fs.readFileSync(path.join(projectDir, 'opencode.json'), 'utf8'));
  assert.equal(openCodeCfg.mcp.filesystem.environment.GITHUB_TOKEN, '{env:GITHUB_TOKEN}');
  assert.deepEqual(openCodeCfg.mcp.filesystem.command, ['npx', '-y', '@modelcontextprotocol/server-filesystem', '', '--token={env:CLI_TOKEN}']);
  assert.equal(openCodeCfg.mcp['remote-docs'].headers.Authorization, 'Bearer {env:DOCS_API_TOKEN}');
  assert.equal(openCodeCfg.mcp['disabled-tool'].enabled, false);

  // P1: Codex TOML uses native `bearer_token_env_var`, `env_vars`, `[mcp_servers.<name>.env_http_headers]`,
  // preserves `tool_timeout_sec = 45`, ignores fake server inside `"""..."""`, and preserves `[[hooks]]`!
  const codexToml = fs.readFileSync(path.join(projectDir, '.codex', 'config.toml'), 'utf8');
  assert.ok(codexToml.includes('[mcp_servers.fake_in_string]'), 'Multiline string content must remain untouched');
  assert.ok(codexToml.includes('[[hooks]]\nevent = "PreToolUse"\ncommand = "echo safe"'), '[[hooks]] array table must be preserved!');
  assert.ok(codexToml.includes('tool_timeout_sec = 45'), 'Existing per-server Codex setting must be preserved!');
  assert.ok(codexToml.includes('env_vars = ["GITHUB_TOKEN"]'));
  assert.ok(codexToml.includes('bearer_token_env_var = "DOCS_API_TOKEN"'));
  assert.ok(codexToml.includes('[mcp_servers.codex-remote.env_http_headers]\nX-Api-Key = "ALT_KEY"'));
  // R3 P2-10 / P2-11: Codex skips SSE and servers with `${VAR}` in literal-only fields, and keeps the existing block.
  assert.ok(codexToml.includes('[mcp_servers.filesystem]\ncommand = "old-npx"'), 'A skipped server keeps its existing Codex block');
  assert.ok(!codexToml.includes('[mcp_servers.remote-docs]'));
  assert.ok(!codexToml.includes('sse'), 'Codex must never get `type = "sse"`');
  assert.ok(syncJson.warnings.some((w) => /Skipped MCP server "filesystem" for Codex: .*args\[3\]/.test(w)));
  assert.ok(syncJson.warnings.some((w) => /Skipped MCP server "remote-docs" for Codex: .*url/.test(w)));
  assert.ok(syncJson.warnings.some((w) => /Skipped MCP server "sse-feed" for Codex: .*SSE/.test(w)));
  assert.ok(codexToml.includes('[mcp_servers.disabled-tool]\ncommand = "npx"\nargs = ["-y", "disabled-server"]\nenabled = false'));

  // Parse Codex TOML back: fake_in_string MUST NOT be parsed as a server; native env_vars & bearer_token_env_var round-trip to ${VAR}!
  const parsedCodex = parseCodexTomlMcpServers(codexToml);
  assert.equal(parsedCodex.find((s) => s.name === 'fake_in_string'), undefined);
  assert.equal(parsedCodex.find((s) => s.name === 'codex-local').env.GITHUB_TOKEN, '${GITHUB_TOKEN}');
  assert.equal(parsedCodex.find((s) => s.name === 'codex-remote').headers.Authorization, 'Bearer ${DOCS_API_TOKEN}');
  assert.equal(parsedCodex.find((s) => s.name === 'codex-remote').headers['X-Api-Key'], '${ALT_KEY}');
  assert.ok(parseTomlMcpServers(codexToml).length >= 3);

  // P2: Pulling from Gemini SSE target back into `hm.mcp.json` preserves `servers` root key AND SSE transport!
  geminiCfg.mcpServers['sse-feed'].url = 'https://sse.example.com/v2/events';
  fs.writeFileSync(path.join(projectDir, '.gemini', 'settings.json'), JSON.stringify(geminiCfg, null, 2) + '\n', 'utf8');
  const gemPullRes = await runHmCli(['mcp', 'sync', '--no-input', '--targets', 'gemini', '--on-drift', 'pull', '--json'], {
    cwd: projectDir,
    configDir,
  });
  assert.equal(gemPullRes.status, 0, gemPullRes.stderr);
  const pulledCanon = JSON.parse(fs.readFileSync(path.join(projectDir, 'hm.mcp.json'), 'utf8'));
  assert.equal(pulledCanon.mcpServers, undefined, 'Must write back into original `servers` key, not create duplicate `mcpServers`!');
  assert.equal(pulledCanon.servers['sse-feed'].type, 'sse', 'Gemini SSE `url` must round-trip as `sse`, not `http`!');
  assert.equal(pulledCanon.servers['sse-feed'].url, 'https://sse.example.com/v2/events');
});

test('#289: adversarial secret refusal, conflict-diff high-entropy redaction, and preserving refused local secrets on pull', async (t) => {
  const { root, projectDir, configDir } = makeSandbox('hm-mcp-secrets-');
  t.after(() => rmTemp(root));

  const secretOpenAi = ['sk', 'proj', 'AdversarialTestKey9876543210abcdef'].join('-');
  const secretGithub = ['ghp', 'AdversarialGhToken1234567890abcd'].join('_');
  const secretAws = ['AKIA', 'IOSFODNN7EXAMPLZ'].join('');
  const secretBearer = 'super_secret_bearer_token_99887766';
  const secretJwt = [
    'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9',
    'eyJzdWIiOiIxMjM0NTY3ODkwIn0',
    'SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c',
  ].join('.');
  const secretDbPass = 'my_plaintext_db_password_42';
  const secretUrlPass = 'url_embedded_secret_pass_99';
  const opaqueHighEntropyArg = '9xK2mP7qR4tV8wZ1bC5dF3gH6jL0nQ2sU4vW';
  const allRawSecrets = [
    secretOpenAi,
    secretGithub,
    secretAws,
    secretBearer,
    secretJwt,
    secretDbPass,
    secretUrlPass,
    opaqueHighEntropyArg,
  ];

  const mixedCanonical = {
    mcpServers: {
      'clean-server': {
        command: 'npx',
        args: ['-y', '@modelcontextprotocol/server-memory'],
        env: { OPENAI_API_KEY: '${OPENAI_API_KEY}', LOG_LEVEL: 'info' },
      },
      'leak-openai': { command: 'npx', args: ['-y', 'a'], env: { OPENAI_API_KEY: secretOpenAi } },
      'leak-gh-arg': { command: 'npx', args: ['-y', 'gh-mcp', '--token', secretGithub] },
      'leak-aws-env': { command: 'node', args: ['s.js'], env: { CUSTOM_FIELD: secretAws } },
      'leak-bearer-header': { type: 'http', url: 'https://api.example.com/mcp', headers: { Authorization: `Bearer ${secretBearer}` } },
      'leak-jwt-header': { type: 'http', url: 'https://api.example.com/jwt', headers: { 'X-Session': secretJwt } },
      'leak-password-env': { command: 'node', args: ['db.js'], env: { DATABASE_PASSWORD: secretDbPass } },
      'leak-url-creds': { type: 'http', url: `https://admin:${secretUrlPass}@mcp.example.com/sse` },
    },
  };
  fs.writeFileSync(path.join(projectDir, 'hm.mcp.json'), JSON.stringify(mixedCanonical, null, 2) + '\n', 'utf8');

  const syncRes = await runHmCli(['mcp', 'sync', '--json', '--no-input'], { cwd: projectDir, configDir });
  assert.equal(syncRes.status, 0, syncRes.stderr);
  const syncJson = JSON.parse(syncRes.stdout);
  assert.deepEqual(syncJson.syncedServers, ['clean-server']);
  assert.equal(syncJson.refusedServers.length, 7);

  // P1: Local target gains opaque high-entropy arg on `clean-server` ->
  // (a) conflict diff MUST redact the opaque high-entropy arg in BOTH terminal AND JSON output!
  // (b) `--on-drift pull` MUST refuse and keep local credential-bearing definition intact!
  const cursorPath = path.join(projectDir, '.cursor', 'mcp.json');
  const localWithHighEntropy = {
    mcpServers: {
      'clean-server': {
        command: 'npx',
        args: ['-y', '@modelcontextprotocol/server-memory', opaqueHighEntropyArg],
        env: { OPENAI_API_KEY: '${OPENAI_API_KEY}', LOG_LEVEL: 'info' },
      },
    },
  };
  const localText = JSON.stringify(localWithHighEntropy, null, 2) + '\n';
  fs.writeFileSync(cursorPath, localText, 'utf8');

  const conflictJsonRes = await runHmCli(['mcp', 'sync', '--targets', 'cursor', '--no-input', '--json'], {
    cwd: projectDir,
    configDir,
  });
  assert.equal(conflictJsonRes.status, 1);
  assert.ok(!conflictJsonRes.stdout.includes(opaqueHighEntropyArg), 'JSON conflict diff leaked opaque high-entropy arg!');
  assert.ok(conflictJsonRes.stdout.includes('[REDACTED]'), 'JSON conflict diff should redact unsafe arg');

  const conflictHumanRes = await runHmCli(['mcp', 'sync', '--targets', 'cursor', '--no-input'], {
    cwd: projectDir,
    configDir,
  });
  assert.equal(conflictHumanRes.status, 1);
  assert.ok(!conflictHumanRes.stdout.includes(opaqueHighEntropyArg), 'Terminal conflict diff leaked opaque high-entropy arg!');

  // Pull on cursor MUST refuse with PULL_REFUSED_SECRET and leave local credential-bearing config intact!
  const pullSecretRes = await runHmCli(['mcp', 'sync', '--targets', 'cursor', '--on-drift', 'pull', '--no-input', '--json'], {
    cwd: projectDir,
    configDir,
  });
  assert.equal(pullSecretRes.status, 1);
  assert.equal(JSON.parse(pullSecretRes.stdout).code, 'PULL_REFUSED_SECRET');
  assert.equal(fs.readFileSync(cursorPath, 'utf8'), localText, 'Refused pull must NEVER erase local credential-bearing config!');

  for (const rel of ['.mcp.json', '.gemini/settings.json', 'opencode.json', '.codex/config.toml']) {
    const content = fs.readFileSync(path.join(projectDir, rel), 'utf8');
    for (const secret of allRawSecrets) {
      assert.ok(!content.includes(secret), `Target file ${rel} leaked raw secret!`);
    }
  }

  // Unit checks for validated env-var refs vs literal secrets
  assert.equal(
    inspectMcpServerForSecrets('ok-flag-url', {
      command: 'npx',
      args: ['--token=${API_KEY}'],
      url: 'https://mcp.example.com/sse?api_key=${API_KEY}',
      headers: { Authorization: 'Bearer ${MY_TOKEN}' },
      env: { API_KEY: '${API_KEY}' },
    }).safe,
    true
  );
  assert.equal(
    inspectMcpServerForSecrets('bad-flag', {
      command: 'npx',
      args: ['--token=plaintext_secret_value'],
    }).safe,
    false
  );
});

test('#289: P1/P2 safety gates — TOCTOU hash recheck, backup coverage in node_modules, AbortSignal, locked baselines, corrupt baseline refusal, and strict CLI arg validation', async (t) => {
  const { root, projectDir, configDir } = makeSandbox('hm-sync-hardening-');
  t.after(() => rmTemp(root));

  fs.writeFileSync(path.join(projectDir, 'AGENTS.md'), '# Safe rules\n', 'utf8');

  // 1. P1: Pre-commit TOCTOU recheck aborts if a file changes mid-run (during interactive prompt)
  const geminiPath = path.join(projectDir, 'GEMINI.md');
  fs.writeFileSync(geminiPath, 'pre-existing unmanaged\n', 'utf8');
  const toctouRes = await syncRules({
    projectRoot: projectDir,
    configDir,
    targets: ['gemini'],
    noInput: false,
    resolveDrift: async () => {
      // Simulate external editor saving GEMINI.md while user is deciding!
      fs.writeFileSync(geminiPath, 'saved-by-editor-during-prompt\n', 'utf8');
      return 'overwrite';
    },
  });
  assert.equal(toctouRes.ok, false);
  assert.equal(toctouRes.code, 'CONCURRENT_MODIFICATION');
  assert.equal(fs.readFileSync(geminiPath, 'utf8'), 'saved-by-editor-during-prompt\n');

  // 2. P1: Backup coverage verification — project under node_modules is skipped by backup.js -> MUST abort before writing!
  const nmProject = path.join(root, 'node_modules', 'demo-pkg');
  fs.mkdirSync(nmProject, { recursive: true });
  fs.writeFileSync(path.join(nmProject, 'AGENTS.md'), '# Pkg rules\n', 'utf8');
  fs.writeFileSync(path.join(nmProject, 'GEMINI.md'), 'existing pkg gemini\n', 'utf8');
  const nmRes = await syncRules({
    projectRoot: nmProject,
    configDir,
    targets: ['gemini'],
    onDrift: 'overwrite',
  });
  assert.equal(nmRes.ok, false);
  assert.equal(nmRes.code, 'BACKUP_INCOMPLETE');
  assert.equal(fs.readFileSync(path.join(nmProject, 'GEMINI.md'), 'utf8'), 'existing pkg gemini\n');

  // 3. P2: AbortSignal cancellation before writes aborts cleanly with exitCode 130 and zero mutations
  const ac = new AbortController();
  ac.abort();
  const abortRes = await syncRules({
    projectRoot: projectDir,
    configDir,
    targets: ['claude'],
    signal: ac.signal,
  });
  assert.equal(abortRes.ok, false);
  assert.equal(abortRes.exitCode, 130);
  assert.equal(abortRes.code, 'ABORT_ERR');
  assert.equal(fs.existsSync(path.join(projectDir, 'CLAUDE.md')), false);

  // 4. P2: Locked incremental baseline updates preserve entries from other projects & refuse corrupt baseline store
  const bPath = path.join(configDir, 'isolated-baselines.json');
  const u1 = updateSyncBaselines(
    [{ path: path.join(root, 'projA', 'GEMINI.md'), kind: 'rules', targetId: 'gemini', sourcePath: '', sha256: 'a'.repeat(64) }],
    { baselinesPath: bPath }
  );
  assert.equal(u1.ok, true);
  const u2 = updateSyncBaselines(
    [{ path: path.join(root, 'projB', 'GEMINI.md'), kind: 'rules', targetId: 'gemini', sourcePath: '', sha256: 'b'.repeat(64) }],
    { baselinesPath: bPath }
  );
  assert.equal(u2.ok, true);
  const mergedB = loadSyncBaselines({ baselinesPath: bPath });
  assert.equal(mergedB.ok, true);
  assert.equal(Object.keys(mergedB.entries).length, 2);

  // Corrupt baseline store must surface error and NEVER silently reset!
  const corruptPath = path.join(configDir, 'corrupt-baselines.json');
  fs.writeFileSync(corruptPath, '{not-valid-json', 'utf8');
  const corruptLoad = loadSyncBaselines({ baselinesPath: corruptPath });
  assert.equal(corruptLoad.ok, false);
  assert.equal(corruptLoad.code, 'BASELINE_CORRUPT');
  const corruptSync = await syncRules({ projectRoot: projectDir, baselinesPath: corruptPath, targets: ['claude'] });
  assert.equal(corruptSync.ok, false);
  assert.equal(corruptSync.code, 'BASELINE_CORRUPT');
  assert.equal(fs.readFileSync(corruptPath, 'utf8'), '{not-valid-json');

  // 5. Path traversal via --source rejected
  const travRules = await syncRules({ projectRoot: projectDir, configDir, sourcePath: '../outside.md' });
  assert.equal(travRules.ok, false);
  assert.equal(travRules.code, 'UNSAFE_PATH');
  const travMcp = await syncMcpConfigs({ projectRoot: projectDir, configDir, sourcePath: '../outside.json' });
  assert.equal(travMcp.ok, false);
  assert.equal(travMcp.code, 'UNSAFE_PATH');

  // 6. P2: CLI validation — empty `--targets ,`, trailing positionals, `--cwd` on non-sync `hm mcp`, invalid `--on-drift`
  assert.equal((await runHmCli(['rules', 'sync', '--targets', ','], { cwd: projectDir, configDir })).status, 2);
  assert.equal((await runHmCli(['mcp', 'sync', '--targets', ' , '], { cwd: projectDir, configDir })).status, 2);
  const trailingRules = await runHmCli(['rules', 'sync', 'gemini'], { cwd: projectDir, configDir });
  assert.equal(trailingRules.status, 2);
  assert.match(trailingRules.stderr, /--targets gemini/);
  const trailingMcp = await runHmCli(['mcp', 'sync', 'codex'], { cwd: projectDir, configDir });
  assert.equal(trailingMcp.status, 2);
  assert.match(trailingMcp.stderr, /--targets codex/);
  assert.equal((await runHmCli(['mcp', '--cwd', projectDir], { cwd: projectDir, configDir })).status, 2);
  assert.equal((await runHmCli(['rules', 'sync', '--on-drift', 'bogus'], { cwd: projectDir, configDir })).status, 2);
  assert.equal((await runHmCli(['rules', 'sync', '--budget'], { cwd: projectDir, configDir })).status, 2);
  assert.equal((await runHmCli(['mcp', 'sync', '--grouped'], { cwd: projectDir, configDir })).status, 2);
});

// ---------------------------------------------------------------------------------------------
// Codex review round 2: regression tests for the 7 P1 and 8 P2 findings.
// ---------------------------------------------------------------------------------------------

function writeJson(filePath, obj) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, `${JSON.stringify(obj, null, 2)}\n`, 'utf8');
}

function readJson(filePath) {
  return JSON.parse(fs.readFileSync(filePath, 'utf8'));
}

test('#289 review P1-1: a target that aliases the canonical rules source (case-fold / hardlink) is never overwritten', async (t) => {
  const { root, projectDir, configDir } = makeSandbox('hm-sync-alias-');
  t.after(() => rmTemp(root));

  // Filesystem identity: a hardlink is the same file, a sibling is not.
  const a = path.join(root, 'a.md');
  const b = path.join(root, 'b.md');
  const linked = path.join(root, 'a-link.md');
  fs.writeFileSync(a, 'a\n');
  fs.writeFileSync(b, 'b\n');
  fs.linkSync(a, linked);
  assert.equal(isSameFilePath(a, linked), true);
  assert.equal(isSameFilePath(a, b), false);
  assert.equal(isSameFilePath(a, path.join(root, 'missing.md')), false);

  const body = '# Canonical rules\n\n- Keep me.\n';
  fs.writeFileSync(path.join(projectDir, 'claude.md'), body, 'utf8');
  const caseInsensitive = fs.existsSync(path.join(projectDir, 'CLAUDE.md'));
  if (!caseInsensitive) {
    t.diagnostic('case-sensitive filesystem: skipping the case-fold part');
    return;
  }
  const res = await syncRules({
    projectRoot: projectDir,
    configDir,
    sourcePath: 'claude.md',
    targets: ['claude'],
    onDrift: 'overwrite',
  });
  assert.equal(res.ok, true, res.error);
  assert.equal(res.operations.length, 1);
  assert.equal(res.operations[0].status, 'source');
  assert.equal(res.operations[0].appliedAction, 'skipped-source');
  assert.equal(fs.readFileSync(path.join(projectDir, 'claude.md'), 'utf8'), body);
});

test('#289 review P1-2/P1-3: Codex TOML rewrite replaces inline tables and tracks full values (strings, multiline, quoted brackets, comments)', () => {
  const existing = [
    '[mcp_servers.demo]',
    'command = "old-cmd"',
    'args = [',
    '  "a]",  # tricky ] in a comment',
    '  "b-stale-arg",',
    ']',
    'env = { FOO = "old-inline-value", BAR = "old-bar" }',
    'http_headers = { "X-Old" = "old-inline-credential" }',
    'notes = """',
    'command = "kept-inside-multiline-string"',
    '"""',
    "url = '''",
    'stale-multiline-url',
    "''' # trailing comment",
    'tool_timeout_sec = 30',
    'enabled_tools = [',
    '  "x]y",',
    '  "z",',
    ']',
    '',
    '[other]',
    'keep = true',
    '',
  ].join('\n');

  // The parser reads inline tables, so their credentials can be detected, redacted and pulled.
  const before = parseCodexTomlMcpServers(existing).find((x) => x.name === 'demo');
  assert.deepEqual(before.env, { BAR: 'old-bar', FOO: 'old-inline-value' });
  assert.deepEqual(before.headers, { 'X-Old': 'old-inline-credential' });
  assert.deepEqual(before.args, ['a]', 'b-stale-arg']);

  const server = normalizeMcpServerDef('demo', { command: 'new-cmd', args: ['n'], env: { FOO: 'new-value' } });
  const out = updateCodexConfigToml(existing, [server]).content;

  for (const stale of ['old-cmd', 'b-stale-arg', 'old-inline-value', 'old-bar', 'old-inline-credential', 'stale-multiline-url', 'tricky', 'trailing comment']) {
    assert.equal(out.includes(stale), false, `stale fragment left behind: ${stale}\n${out}`);
  }
  assert.equal(/^\s*env\s*=/m.test(out), false, out);
  assert.equal(/^\s*http_headers\s*=/m.test(out), false, out);
  assert.equal(out.split('[mcp_servers.demo.env]').length - 1, 1);
  // No orphaned fragment lines from the old multi-line values.
  assert.equal(/^\s*\]\s*$/m.test(out.replace(/enabled_tools = \[[\s\S]*?\n\]/, '')), false, out);
  // Preserved non-managed settings keep their complete values.
  assert.ok(out.includes('tool_timeout_sec = 30'));
  assert.ok(out.includes('notes = """\ncommand = "kept-inside-multiline-string"\n"""'));
  assert.ok(out.includes('enabled_tools = [\n  "x]y",\n  "z",\n]'));
  assert.ok(out.includes('[other]\nkeep = true'));

  const after = parseCodexTomlMcpServers(out).find((x) => x.name === 'demo');
  assert.equal(after.command, 'new-cmd');
  assert.deepEqual(after.args, ['n']);
  assert.deepEqual(after.env, { FOO: 'new-value' });
  assert.equal(after.headers, null);
  // Idempotent: a second rewrite changes nothing.
  assert.equal(updateCodexConfigToml(out, [server]).content, out);
});

test('#289 review P1-4/P1-5: every header alias is redacted in conflict diffs, and credential flags refuse dash-prefixed values', async (t) => {
  const { root, projectDir, configDir } = makeSandbox('hm-sync-redact-');
  t.after(() => rmTemp(root));

  const opaque = 'Zq81Kd02MmXa77Lp93Qr55TtVv66Bb88NnCc44';
  writeJson(path.join(projectDir, '.mcp.json'), { mcpServers: { demo: { type: 'http', url: 'https://example.test/mcp' } } });
  for (const alias of ['http_headers', 'httpHeaders', 'headers']) {
    writeJson(path.join(projectDir, '.cursor', 'mcp.json'), {
      mcpServers: {
        demo: {
          url: 'https://old.example.test/mcp',
          ...(alias === 'headers' ? {} : { headers: { Accept: 'application/json' } }),
          [alias]: { 'X-Opaque': opaque },
        },
      },
    });
    const res = await syncMcpConfigs({ projectRoot: projectDir, configDir, targets: ['cursor'], dryRun: true });
    assert.equal(res.ok, true, res.error);
    assert.equal(res.conflicts.length, 1);
    assert.ok(res.conflicts[0].diff.plainUnified.includes('[REDACTED]'), `${alias}: ${res.conflicts[0].diff.plainUnified}`);
    assert.equal(JSON.stringify(res).includes(opaque), false, `opaque credential in ${alias} leaked into the diff`);
  }

  // P1-5: any non-empty value after a credential flag is the credential, dash-prefixed or not.
  for (const args of [['--token', '-secret'], ['--password', '--hunter2'], ['--api-key', '-'], ['--token', 's3cr3tvalue']]) {
    const check = inspectMcpServerForSecrets('s', { command: 'x', args });
    assert.equal(check.safe, false, JSON.stringify(args));
    assert.equal(check.findings[0].field, 'args[1]');
    if (args[1].length > 1) assert.equal(JSON.stringify(check.findings).includes(args[1]), false);
  }
  for (const args of [['--token', '${TOKEN}'], ['--token', ''], ['--token'], ['--verbose', '-x']]) {
    assert.equal(inspectMcpServerForSecrets('s', { command: 'x', args }).safe, true, JSON.stringify(args));
  }
});

test('#289 review P1-6: the unchanged canonical MCP source (with refused credentials) is never snapshotted; overwritten targets still are', async (t) => {
  const { root, projectDir, configDir } = makeSandbox('hm-sync-backup-');
  t.after(() => rmTemp(root));

  const sourcePath = path.join(projectDir, '.mcp.json');
  writeJson(sourcePath, {
    mcpServers: {
      safe: { command: 'npx', args: ['safe-server'] },
      leaky: { command: 'npx', args: ['leaky-server'], env: { API_KEY: 'plaintext-credential-value' } },
    },
  });
  const geminiPath = path.join(projectDir, '.gemini', 'settings.json');
  writeJson(geminiPath, { theme: 'dark', mcpServers: { safe: { command: 'old' } } });

  const res = await syncMcpConfigs({ projectRoot: projectDir, configDir, targets: ['gemini'], onDrift: 'overwrite' });
  assert.equal(res.ok, true, res.error);
  assert.equal(res.canonicalUpdated, false);
  assert.deepEqual(res.refusedServers.map((r) => r.server), ['leaky']);
  assert.ok(res.backup && res.backup.snapshotId);
  assert.equal(res.backup.backedUpCount, 1);

  const snapEntries = (id) => {
    const got = getBackupSnapshot(id, { configDir });
    const snap = got.snapshot || got;
    return snap.entries.map((e) => path.basename(e.path));
  };
  assert.deepEqual(snapEntries(res.backup.snapshotId), ['settings.json']);

  // The pull path still snapshots the source, because pull rewrites it.
  const g = readJson(geminiPath);
  g.mcpServers.safe.args = ['safe-server', '--edited'];
  writeJson(geminiPath, g);
  const pull = await syncMcpConfigs({ projectRoot: projectDir, configDir, targets: ['gemini'], onDrift: 'pull' });
  assert.equal(pull.ok, true, pull.error);
  assert.equal(pull.canonicalUpdated, true);
  assert.ok(snapEntries(pull.backup.snapshotId).includes('.mcp.json'));
});

test('#289 review P1-7: pulling from lossy OpenCode keeps `cwd` in the canonical config', async (t) => {
  const { root, projectDir, configDir } = makeSandbox('hm-sync-lossy-');
  t.after(() => rmTemp(root));

  const sourcePath = path.join(projectDir, 'hm.mcp.json');
  writeJson(sourcePath, {
    mcpServers: {
      untouched: { command: 'node', args: ['a.js'], cwd: '/srv/a', env: { MODE: 'one' } },
      edited: { command: 'node', args: ['b.js'], cwd: '/srv/b' },
    },
  });
  const first = await syncMcpConfigs({ projectRoot: projectDir, configDir, targets: ['opencode'] });
  assert.equal(first.ok, true, first.error);

  const ocPath = path.join(projectDir, 'opencode.json');
  const oc = readJson(ocPath);
  assert.equal('cwd' in oc.mcp.untouched, false);
  oc.mcp.edited.command = ['node', 'b.js', '--flag'];
  writeJson(ocPath, oc);

  const pull = await syncMcpConfigs({ projectRoot: projectDir, configDir, targets: ['opencode'], onDrift: 'pull' });
  assert.equal(pull.ok, true, pull.error);
  assert.equal(pull.canonicalUpdated, true);
  const src = readJson(sourcePath);
  assert.deepEqual(src.mcpServers.untouched, { command: 'node', args: ['a.js'], cwd: '/srv/a', env: { MODE: 'one' } });
  assert.deepEqual(src.mcpServers.edited.args, ['b.js', '--flag']);
  assert.equal(src.mcpServers.edited.cwd, '/srv/b');
});

test('#289 review P2-8/P2-9: pull propagates local server removals and sees target-only additions', async (t) => {
  const { root, projectDir, configDir } = makeSandbox('hm-sync-addremove-');
  t.after(() => rmTemp(root));

  const sourcePath = path.join(projectDir, '.mcp.json');
  const cursorPath = path.join(projectDir, '.cursor', 'mcp.json');
  const geminiPath = path.join(projectDir, '.gemini', 'settings.json');
  writeJson(sourcePath, { mcpServers: { a: { command: 'a-cmd' }, b: { command: 'b-cmd' } } });
  const targets = ['cursor', 'gemini'];
  const first = await syncMcpConfigs({ projectRoot: projectDir, configDir, targets });
  assert.equal(first.ok, true, first.error);
  assert.deepEqual(Object.keys(readJson(geminiPath).mcpServers).sort(), ['a', 'b']);

  // P2-8: remove `b` locally in Cursor, then pull.
  const cur = readJson(cursorPath);
  delete cur.mcpServers.b;
  writeJson(cursorPath, cur);
  const pullRemoval = await syncMcpConfigs({ projectRoot: projectDir, configDir, targets, onDrift: 'pull' });
  assert.equal(pullRemoval.ok, true, pullRemoval.error);
  assert.equal(pullRemoval.pulledFrom, '.cursor/mcp.json');
  assert.deepEqual(pullRemoval.syncedServers, ['a']);
  assert.ok(pullRemoval.warnings.some((w) => /Pulled removal of MCP server "b"/.test(w)));
  assert.deepEqual(Object.keys(readJson(sourcePath).mcpServers), ['a']);
  assert.deepEqual(Object.keys(readJson(cursorPath).mcpServers), ['a'], 'removed server must not be restored to the pull target');
  assert.deepEqual(Object.keys(readJson(geminiPath).mcpServers), ['a']);
  assert.equal(pullRemoval.operations.find((o) => o.targetId === 'cursor').appliedAction, 'pulled');

  // P2-9: add target-only `c` in Cursor. Its render still matches, so a plain sync reports `unchanged`...
  const cur2 = readJson(cursorPath);
  cur2.mcpServers.c = { command: 'c-cmd' };
  writeJson(cursorPath, cur2);
  const plain = await syncMcpConfigs({ projectRoot: projectDir, configDir, targets });
  assert.equal(plain.ok, true, plain.error);
  assert.equal(plain.operations.find((o) => o.targetId === 'cursor').appliedAction, 'unchanged');
  assert.deepEqual(Object.keys(readJson(sourcePath).mcpServers), ['a']);
  // ...and `--on-drift pull` still sees the addition afterwards and pulls it everywhere.
  const pullAdd = await syncMcpConfigs({ projectRoot: projectDir, configDir, targets, onDrift: 'pull' });
  assert.equal(pullAdd.ok, true, pullAdd.error);
  assert.equal(pullAdd.pulledFrom, '.cursor/mcp.json');
  assert.equal(pullAdd.conflicts[0].reason, 'local-server-added');
  assert.deepEqual(Object.keys(readJson(sourcePath).mcpServers).sort(), ['a', 'c']);
  assert.deepEqual(Object.keys(readJson(geminiPath).mcpServers).sort(), ['a', 'c']);
  // Nothing left to pull once the addition is canonical.
  const again = await syncMcpConfigs({ projectRoot: projectDir, configDir, targets, onDrift: 'pull' });
  assert.equal(again.ok, true, again.error);
  assert.equal(again.conflicts.length, 0);
  assert.equal(again.canonicalUpdated, false);
});

test('#289 review P2-10/P2-11: canonical source is rechecked before the first write, and appliedAction is set only after a write succeeds', async (t) => {
  const { root, projectDir, configDir } = makeSandbox('hm-sync-recheck-');
  t.after(() => rmTemp(root));

  // Rules: the SOURCE changes while the user answers the drift prompt (no pull, targets only).
  const agentsPath = path.join(projectDir, 'AGENTS.md');
  const geminiPath = path.join(projectDir, 'GEMINI.md');
  fs.writeFileSync(agentsPath, '# Rules v1\n', 'utf8');
  fs.writeFileSync(geminiPath, 'unmanaged gemini\n', 'utf8');
  const rulesRes = await syncRules({
    projectRoot: projectDir,
    configDir,
    targets: ['gemini', 'copilot'],
    resolveDrift: async () => {
      fs.writeFileSync(agentsPath, '# Rules v2 saved during prompt\n', 'utf8');
      return 'overwrite';
    },
  });
  assert.equal(rulesRes.ok, false);
  assert.equal(rulesRes.code, 'CONCURRENT_MODIFICATION');
  assert.equal(fs.readFileSync(geminiPath, 'utf8'), 'unmanaged gemini\n');
  assert.equal(fs.existsSync(path.join(projectDir, '.github', 'copilot-instructions.md')), false);
  // P2-11: nothing was written, so nothing is reported as applied; the plan is still visible.
  for (const op of rulesRes.operations) {
    assert.equal(op.appliedAction, null, JSON.stringify(op));
  }
  assert.deepEqual(rulesRes.operations.map((o) => o.plannedAction).sort(), ['created', 'overwritten']);

  // MCP: same race on the canonical MCP source.
  const mcpSource = path.join(projectDir, '.mcp.json');
  const cursorPath = path.join(projectDir, '.cursor', 'mcp.json');
  writeJson(mcpSource, { mcpServers: { a: { command: 'a-cmd' } } });
  writeJson(cursorPath, { mcpServers: { a: { command: 'local' } } });
  const cursorBefore = fs.readFileSync(cursorPath, 'utf8');
  const mcpRes = await syncMcpConfigs({
    projectRoot: projectDir,
    configDir,
    targets: ['cursor', 'gemini'],
    resolveDrift: async () => {
      writeJson(mcpSource, { mcpServers: { a: { command: 'changed-during-prompt' } } });
      return 'overwrite';
    },
  });
  assert.equal(mcpRes.ok, false);
  assert.equal(mcpRes.code, 'CONCURRENT_MODIFICATION');
  assert.equal(fs.readFileSync(cursorPath, 'utf8'), cursorBefore);
  assert.equal(fs.existsSync(path.join(projectDir, '.gemini', 'settings.json')), false);
  for (const op of mcpRes.operations) {
    assert.equal(op.appliedAction, null, JSON.stringify(op));
  }
  assert.deepEqual(mcpRes.operations.map((o) => o.plannedAction).sort(), ['created', 'overwritten']);

  // A backup failure also leaves appliedAction unset (project under node_modules is skipped by the backup store).
  const nmProject = path.join(root, 'node_modules', 'demo-pkg');
  fs.mkdirSync(nmProject, { recursive: true });
  fs.writeFileSync(path.join(nmProject, 'AGENTS.md'), '# Pkg rules\n', 'utf8');
  fs.writeFileSync(path.join(nmProject, 'GEMINI.md'), 'existing pkg gemini\n', 'utf8');
  const nmRes = await syncRules({ projectRoot: nmProject, configDir, targets: ['gemini'], onDrift: 'overwrite' });
  assert.equal(nmRes.code, 'BACKUP_INCOMPLETE');
  assert.equal(nmRes.operations[0].plannedAction, 'overwritten');
  assert.equal(nmRes.operations[0].appliedAction, null);

  // A successful run reports the applied action.
  fs.writeFileSync(agentsPath, '# Rules v3\n', 'utf8');
  const okRes = await syncRules({ projectRoot: projectDir, configDir, targets: ['gemini'], onDrift: 'overwrite' });
  assert.equal(okRes.ok, true, okRes.error);
  assert.equal(okRes.operations[0].plannedAction, 'overwritten');
  assert.equal(okRes.operations[0].appliedAction, 'overwritten');
});

test('#1140 MCP sync refuses to overwrite a target excluded from the backup', async (t) => {
  const { root, configDir } = makeSandbox();
  t.after(() => rmTemp(root));
  const projectRoot = path.join(root, 'node_modules', 'demo-pkg');
  const target = path.join(projectRoot, '.cursor', 'mcp.json');
  writeJson(path.join(projectRoot, '.mcp.json'), { mcpServers: { a: { command: 'new' } } });
  writeJson(target, { mcpServers: { a: { command: 'local' } } });
  const before = fs.readFileSync(target, 'utf8');

  const result = await syncMcpConfigs({ projectRoot, configDir, targets: ['cursor'], onDrift: 'overwrite' });
  assert.equal(result.code, 'BACKUP_INCOMPLETE', result.error);
  assert.equal(result.backup.ok, false);
  assert.equal(result.operations[0].plannedAction, 'overwritten');
  assert.equal(result.operations[0].appliedAction, null);
  assert.equal(fs.readFileSync(target, 'utf8'), before);
  assert.equal(fs.existsSync(result.baselinesPath), false);
});

for (const failure of ['SYNC_LOCK_FAILED', 'BASELINE_SAVE_FAILED']) {
  test(`#1140 MCP sync reports whether the target changed on ${failure}`, async (t) => {
    const { root, projectDir, configDir } = makeSandbox();
    t.after(() => rmTemp(root));
    const target = path.join(projectDir, '.cursor', 'mcp.json');
    writeJson(path.join(projectDir, '.mcp.json'), { mcpServers: { a: { command: 'new' } } });
    writeJson(target, { mcpServers: { a: { command: 'local' } } });
    const before = fs.readFileSync(target, 'utf8');
    const dir = path.join(configDir, 'state');
    const baselinesPath = path.join(dir, 'baselines.json');
    const lockFailure = failure === 'SYNC_LOCK_FAILED';
    const blocker = lockFailure ? dir : baselinesPath;

    const result = await syncMcpConfigs({
      projectRoot: projectDir, configDir, baselinesPath, targets: ['cursor'],
      resolveDrift: async () => {
        // Simulate a competing change after the initial baseline read, before the commit.
        if (!lockFailure) fs.mkdirSync(dir);
        fs.writeFileSync(blocker, 'invalid baseline');
        return 'overwrite';
      },
    });
    assert.equal(result.ok, false);
    assert.equal(result.code, failure, result.error);
    assert.equal(result.backup.ok, true);
    assert.equal(fs.readFileSync(blocker, 'utf8'), 'invalid baseline');
    assert.equal(result.operations[0].plannedAction, 'overwritten');
    if (lockFailure) {
      assert.match(result.error, /non-directory config dir/);
      assert.equal(result.operations[0].appliedAction, null);
      assert.equal(fs.readFileSync(target, 'utf8'), before);
    } else {
      assert.match(result.error, /invalid JSON/);
      assert.equal(result.operations[0].appliedAction, 'overwritten');
      assert.equal(JSON.parse(fs.readFileSync(target, 'utf8')).mcpServers.a.command, 'new');
    }
  });
}

test('#289 review P2-12: rendered output over the 2 MiB reader limit is refused before any write or successful dry-run', async (t) => {
  const { root, projectDir, configDir } = makeSandbox('hm-sync-size-');
  t.after(() => rmTemp(root));

  // The source itself is readable (just under the limit); the managed header pushes the target over it.
  const body = `${'x'.repeat(MAX_SYNC_FILE_BYTES - 2)}\n`;
  fs.writeFileSync(path.join(projectDir, 'AGENTS.md'), body, 'utf8');
  for (const dryRun of [true, false]) {
    const res = await syncRules({ projectRoot: projectDir, configDir, targets: ['gemini'], dryRun });
    assert.equal(res.ok, false, `dryRun=${dryRun}`);
    assert.equal(res.code, 'OUTPUT_TOO_LARGE');
    assert.match(res.error, /exceeding the 2097152-byte sync safety limit/);
    assert.equal(fs.existsSync(path.join(projectDir, 'GEMINI.md')), false);
  }
});

test('#289 review P2-13: stale baseline lock recovery is serialized and leaves no marker behind', (t) => {
  const { root, configDir } = makeSandbox('hm-sync-lock-');
  t.after(() => rmTemp(root));

  const deadPid = spawnSync(process.execPath, ['-e', ''], { windowsHide: true }).pid;
  const bPath = path.join(configDir, 'lock-baselines.json');
  const lockPath = path.join(configDir, '.lock-baselines.json.lock');
  const recoverPath = `${lockPath}.recover`;
  const update = (n) =>
    updateSyncBaselines(
      [{ path: path.join(root, `p${n}`, 'GEMINI.md'), kind: 'rules', targetId: 'gemini', sourcePath: '', sha256: String(n).repeat(64) }],
      { baselinesPath: bPath }
    );
  const writeDeadLock = () => fs.writeFileSync(lockPath, `${JSON.stringify({ pid: deadPid, token: 'dead', createdAt: Date.now() })}\n`);

  // Dead-PID lock is recovered.
  writeDeadLock();
  assert.equal(update(1).ok, true);
  // A marker left by a crashed recoverer (old mtime) is retired, then the dead lock is recovered.
  writeDeadLock();
  fs.writeFileSync(recoverPath, '');
  const old = new Date(Date.now() - 120_000);
  fs.utimesSync(recoverPath, old, old);
  assert.equal(update(2).ok, true);

  assert.equal(Object.keys(loadSyncBaselines({ baselinesPath: bPath }).entries).length, 2);
  assert.deepEqual(
    fs.readdirSync(configDir).filter((f) => f.includes('.lock')),
    [],
    'no lock, recovery marker or tomb file may remain'
  );
});

test('#289 review P2-14/P2-15: `hm backup --cwd` only on diff/restore, and every --targets name is validated before `all` expands', async (t) => {
  const { root, projectDir, configDir } = makeSandbox('hm-sync-cli-');
  t.after(() => rmTemp(root));

  for (const sub of [['list'], ['create'], ['show', 'some-id'], ['delete', 'some-id'], ['prune'], ['export', 'some-id']]) {
    const res = await runHmCli(['backup', ...sub, '--cwd', projectDir], { cwd: projectDir, configDir });
    assert.equal(res.status, 2, `hm backup ${sub[0]} --cwd: ${res.stderr}`);
    assert.match(res.stderr, /--cwd.*only supported for.*hm backup diff.*hm backup restore/s);
  }

  for (const raw of ['typo,all', 'all,typo', ['gemini', 'all', 'nope']]) {
    const mcp = resolveMcpSyncTargets(raw);
    assert.equal(mcp.ok, false, JSON.stringify(raw));
    assert.equal(mcp.targets.length, 0);
    const rules = resolveRulesSyncTargets(raw);
    assert.equal(rules.ok, false, JSON.stringify(raw));
    assert.equal(rules.targets.length, 0);
  }
  assert.deepEqual(resolveMcpSyncTargets('typo,all').invalid, ['typo']);
  assert.deepEqual(resolveRulesSyncTargets('typo,all').invalid, ['typo']);
  assert.equal(resolveMcpSyncTargets('gemini,all').ok, true);
  assert.equal(resolveMcpSyncTargets('gemini,all').targets.length, 5);
  assert.equal(resolveRulesSyncTargets('all').ok, true);

  fs.writeFileSync(path.join(projectDir, 'AGENTS.md'), '# Rules\n', 'utf8');
  writeJson(path.join(projectDir, '.mcp.json'), { mcpServers: { a: { command: 'a-cmd' } } });
  const mcpCli = await runHmCli(['mcp', 'sync', '--targets', 'typo,all', '--dry-run'], { cwd: projectDir, configDir });
  assert.equal(mcpCli.status, 2, mcpCli.stderr);
  assert.match(mcpCli.stderr, /typo/);
  const rulesCli = await runHmCli(['rules', 'sync', '--targets', 'typo,all', '--dry-run'], { cwd: projectDir, configDir });
  assert.equal(rulesCli.status, 2, rulesCli.stderr);
  assert.match(rulesCli.stderr, /typo/);
});

// --- Review round 2 ---

test('#289 review R2 P1-1: every env alias (`env` AND `environment`) is redacted in conflict diffs', async (t) => {
  const { root, projectDir, configDir } = makeSandbox('hm-sync-r2-envalias-');
  t.after(() => rmTemp(root));

  const opaque = 'q7Zk2Lx9Vb4Tn8Rw1Yc6Hd3Js5Mf0PgA2eU7iO4';
  writeJson(path.join(projectDir, '.mcp.json'), { mcpServers: { demo: { command: 'node', args: ['new.js'] } } });
  writeJson(path.join(projectDir, '.cursor', 'mcp.json'), {
    mcpServers: { demo: { command: 'node', args: ['old.js'], env: { MODE: 'one' }, environment: { OPAQUE_BLOB: opaque } } },
  });
  const res = await syncMcpConfigs({ projectRoot: projectDir, configDir, targets: ['cursor'], dryRun: true });
  assert.equal(res.ok, true, res.error);
  assert.equal(res.conflicts.length, 1);
  assert.ok(res.conflicts[0].diff.plainUnified.includes('OPAQUE_BLOB'), 'the key stays visible');
  assert.ok(!JSON.stringify(res).includes(opaque), 'the opaque `environment` value must not reach the diff');
});

test('#289 review R2 P1-2: inline Codex server definitions are refused, never duplicated as a table', async (t) => {
  const server = normalizeMcpServerDef('demo', { command: 'new' });
  for (const existing of [
    'mcp_servers.demo = { command = "old" }\n',
    'mcp_servers.demo.command = "old"\n',
    '[mcp_servers]\ndemo = { command = "old" }\n',
    'mcp_servers = { demo = { command = "old" } }\n',
  ]) {
    const out = updateCodexConfigToml(existing, [server]);
    assert.equal(out.code, 'CODEX_INLINE_SERVER_TABLE', existing);
    assert.match(out.error, /"demo"/);
    assert.equal(out.content, existing, 'content is unchanged');
    assert.ok(!out.content.includes('[mcp_servers.demo]'));
  }
  // An inline definition of ANOTHER server does not block the rewrite.
  const other = updateCodexConfigToml('mcp_servers.other = { command = "x" }\n', [server]);
  assert.equal(other.error, null);
  assert.ok(other.content.includes('mcp_servers.other = { command = "x" }'));
  assert.ok(other.content.includes('[mcp_servers.demo]'));

  const { root, projectDir, configDir } = makeSandbox('hm-sync-r2-inline-');
  t.after(() => rmTemp(root));
  writeJson(path.join(projectDir, '.mcp.json'), { mcpServers: { demo: { command: 'new' } } });
  const codexPath = path.join(projectDir, '.codex', 'config.toml');
  fs.mkdirSync(path.dirname(codexPath), { recursive: true });
  const inline = 'model = "x"\nmcp_servers.demo = { command = "old" }\n';
  fs.writeFileSync(codexPath, inline, 'utf8');
  const res = await syncMcpConfigs({ projectRoot: projectDir, configDir, targets: ['codex'], onDrift: 'overwrite' });
  assert.equal(res.ok, false);
  assert.equal(res.code, 'CODEX_INLINE_SERVER_TABLE');
  assert.equal(fs.readFileSync(codexPath, 'utf8'), inline);
});

test('#289 review R2 P1-3: a synced server that becomes disabled is removed from Gemini/Cursor; local edits are drift', async (t) => {
  const { root, projectDir, configDir } = makeSandbox('hm-sync-r2-disabled-');
  t.after(() => rmTemp(root));

  const sourcePath = path.join(projectDir, '.mcp.json');
  const cursorPath = path.join(projectDir, '.cursor', 'mcp.json');
  const geminiPath = path.join(projectDir, '.gemini', 'settings.json');
  const targets = ['cursor', 'gemini'];
  writeJson(sourcePath, { mcpServers: { a: { command: 'a-cmd' }, b: { command: 'b-cmd' } } });
  assert.equal((await syncMcpConfigs({ projectRoot: projectDir, configDir, targets })).ok, true);

  // Local edit in Cursor, then disable `b` in the source.
  const cur = readJson(cursorPath);
  cur.mcpServers.b.args = ['--local'];
  writeJson(cursorPath, cur);
  writeJson(sourcePath, { mcpServers: { a: { command: 'a-cmd' }, b: { command: 'b-cmd', disabled: true } } });

  const blocked = await syncMcpConfigs({ projectRoot: projectDir, configDir, targets, noInput: true });
  assert.equal(blocked.code, 'DRIFT_CONFLICT', 'the locally edited target is drift, not a silent removal');
  assert.deepEqual(blocked.conflicts.map((c) => c.targetId), ['cursor']);
  assert.deepEqual(Object.keys(readJson(geminiPath).mcpServers).sort(), ['a', 'b'], 'nothing is written on conflict');

  const res = await syncMcpConfigs({ projectRoot: projectDir, configDir, targets: ['gemini'] });
  assert.equal(res.ok, true, res.error);
  assert.deepEqual(Object.keys(readJson(geminiPath).mcpServers), ['a'], 'no active copy of the disabled server stays');
  assert.ok(res.warnings.some((w) => /Removed previously synced MCP server "b"/.test(w)));
  assert.equal(res.operations[0].appliedAction, 'updated');

  // Enable it again: it comes back.
  writeJson(sourcePath, { mcpServers: { a: { command: 'a-cmd' }, b: { command: 'b-cmd' } } });
  assert.equal((await syncMcpConfigs({ projectRoot: projectDir, configDir, targets: ['gemini'] })).ok, true);
  assert.deepEqual(Object.keys(readJson(geminiPath).mcpServers).sort(), ['a', 'b']);
});

test('#289 review R2 P1-4: the commit lock covers hash recheck -> writes -> baseline update', async (t) => {
  const sandbox = makeSandbox('hm-sync-r2-lock-');
  const { root, configDir } = sandbox;
  // The child resolves its cwd to the real path; baselines are keyed by path, so use the same one here.
  const projectDir = fs.realpathSync(sandbox.projectDir);
  t.after(() => rmTemp(root));

  const sourcePath = path.join(projectDir, '.mcp.json');
  const cursorPath = path.join(projectDir, '.cursor', 'mcp.json');
  writeJson(sourcePath, { mcpServers: { a: { command: 'a-cmd' } } });
  assert.equal((await syncMcpConfigs({ projectRoot: projectDir, configDir, targets: ['cursor'] })).ok, true);
  writeJson(sourcePath, { mcpServers: { a: { command: 'a-cmd-v2' } } });

  const snapsBefore = listBackupSnapshots({ configDir }).snapshots.length;
  const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  const competing = '{\n  "mcpServers": { "a": { "command": "from-the-other-process" } }\n}\n';
  /** @type {Promise<{ status: number | null, stdout: string }>} */
  let childDone = Promise.resolve({ status: null, stdout: '' });

  // This process holds the commit lock, as a sync in its commit section does. The child plans its
  // update, takes its backup, then must WAIT at the lock. This process changes the target and lets go.
  const held = withSyncCommitLock({ configDir }, () => {
    const child = spawn(process.execPath, [BIN_PATH, 'mcp', 'sync', '--targets', 'cursor', '--json', '--no-input'], {
      cwd: projectDir,
      env: { ...process.env, HM_CONFIG_DIR: configDir, NO_COLOR: '1' },
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    let stdout = '';
    child.stdout.on('data', (d) => { stdout += d; });
    childDone = new Promise((resolve) => child.on('close', (status) => resolve({ status, stdout })));
    const deadline = Date.now() + 4000;
    while (Date.now() < deadline && listBackupSnapshots({ configDir }).snapshots.length === snapsBefore) sleep(25);
    sleep(300);
    fs.writeFileSync(cursorPath, competing, 'utf8');
    return listBackupSnapshots({ configDir }).snapshots.length > snapsBefore;
  });
  assert.equal(held.ok, true, held.error);
  assert.equal(held.value, true, 'the child reached its pre-mutation backup while the lock was held');

  const done = await childDone;
  const out = JSON.parse(done.stdout);
  assert.equal(out.ok, false);
  assert.equal(out.code, 'CONCURRENT_MODIFICATION', 'the recheck ran only after the lock was free');
  assert.equal(fs.readFileSync(cursorPath, 'utf8'), competing, 'the write of the other process is not discarded');

  // `lockHeld` lets the baseline update run inside the held lock without a second acquisition.
  const nested = withSyncCommitLock({ configDir }, () =>
    updateSyncBaselines(
      [{ path: cursorPath, kind: 'mcp', targetId: 'cursor', sourcePath, sha256: 'a'.repeat(64), managedServers: ['a'] }],
      { configDir, lockHeld: true }
    )
  );
  assert.equal(nested.ok && nested.value.ok, true);
  assert.deepEqual(Object.values(loadSyncBaselines({ configDir }).entries)[0].managedServers, ['a']);
});

test('#289 review R2 P2-5: removals from the canonical source reach every target that sync wrote, and nothing else', async (t) => {
  const { root, projectDir, configDir } = makeSandbox('hm-sync-r2-removal-');
  t.after(() => rmTemp(root));

  const sourcePath = path.join(projectDir, '.mcp.json');
  const cursorPath = path.join(projectDir, '.cursor', 'mcp.json');
  const geminiPath = path.join(projectDir, '.gemini', 'settings.json');
  const targets = ['cursor', 'gemini'];
  const run = (extra = {}) => syncMcpConfigs({ projectRoot: projectDir, configDir, targets, ...extra });
  writeJson(sourcePath, { mcpServers: { a: { command: 'a' }, b: { command: 'b' }, c: { command: 'c' } } });
  assert.equal((await run()).ok, true);

  // A target-only server in Gemini, recorded as NOT managed by the next sync.
  const gem = readJson(geminiPath);
  gem.mcpServers.mine = { command: 'mine' };
  writeJson(geminiPath, gem);
  assert.equal((await run()).ok, true);

  // 1. Remove `c` directly from the source.
  writeJson(sourcePath, { mcpServers: { a: { command: 'a' }, b: { command: 'b' } } });
  const direct = await run({ noInput: true });
  assert.equal(direct.ok, true, direct.error);
  assert.deepEqual(Object.keys(readJson(cursorPath).mcpServers).sort(), ['a', 'b']);
  assert.deepEqual(Object.keys(readJson(geminiPath).mcpServers).sort(), ['a', 'b', 'mine'], 'the target-only server stays');

  // 2. Remove `b` in Cursor and pull with ONLY that target selected.
  const cur = readJson(cursorPath);
  delete cur.mcpServers.b;
  writeJson(cursorPath, cur);
  const pulled = await run({ targets: ['cursor'], onDrift: 'pull' });
  assert.equal(pulled.ok, true, pulled.error);
  assert.deepEqual(Object.keys(readJson(sourcePath).mcpServers), ['a']);
  assert.deepEqual(Object.keys(readJson(geminiPath).mcpServers).sort(), ['a', 'b', 'mine'], 'Gemini was not selected');
  // A later plain sync propagates the removal to Gemini with no drift prompt.
  const later = await run({ noInput: true });
  assert.equal(later.ok, true, later.error);
  assert.deepEqual(Object.keys(readJson(geminiPath).mcpServers).sort(), ['a', 'mine']);

  // 3. A refused server is not removed, and it is removed once it leaves the source.
  writeJson(sourcePath, { mcpServers: { a: { command: 'a', env: { API_KEY: 'sk-ant-0123456789abcdefghij' } } } });
  const refused = await run({ noInput: true });
  assert.deepEqual(refused.refusedServers.map((r) => r.server), ['a']);
  assert.deepEqual(Object.keys(readJson(cursorPath).mcpServers), ['a'], 'a refused server is left alone');
  writeJson(sourcePath, { mcpServers: {} });
  const emptied = await run({ noInput: true });
  assert.equal(emptied.ok, true, emptied.error);
  assert.deepEqual(Object.keys(readJson(cursorPath).mcpServers), []);
  assert.deepEqual(Object.keys(readJson(geminiPath).mcpServers), ['mine']);
});

test('#289 review R2 P2-6: a stdio server needs `command`, a remote server needs `url`', async (t) => {
  const { root, projectDir, configDir } = makeSandbox('hm-sync-r2-invalid-');
  t.after(() => rmTemp(root));

  const sourcePath = path.join(projectDir, '.mcp.json');
  for (const [bad, pattern] of [
    [{ demo: {} }, /"demo": stdio server needs a non-empty "command"/],
    [{ demo: { command: '   ' } }, /"demo": stdio server needs a non-empty "command"/],
    [{ ok: { command: 'x' }, demo: { type: 'http' } }, /"demo": remote \(http\) server needs a non-empty "url"/],
    [{ demo: 'npx' }, /"demo": definition is not an object/],
  ]) {
    writeJson(sourcePath, { mcpServers: bad });
    const res = await syncMcpConfigs({ projectRoot: projectDir, configDir, targets: ['cursor', 'codex'] });
    assert.equal(res.ok, false);
    assert.equal(res.code, 'INVALID_SERVER');
    assert.match(res.error, pattern);
    assert.equal(fs.existsSync(path.join(projectDir, '.cursor')), false, 'nothing is written');
    assert.equal(fs.existsSync(path.join(projectDir, '.codex')), false, 'nothing is written');
  }
});

test('#289 review R2 P2-7: complete TOML string values are decoded, or reported as unsupported', () => {
  const toml = [
    '[mcp_servers.basic]',
    'command = """',
    'np\\',
    '   x"""',
    'cwd = """C:\\\\tools\\t"q\\""""',
    '',
    '[mcp_servers.literal]',
    "command = '''",
    'C:\\bin\\tool',
    "'''",
    '',
    '[mcp_servers.oneline]',
    'command = """node"""  # comment',
    '',
    '[mcp_servers.oneline.env]',
    'NOTE = """',
    'two',
    'lines"""',
  ].join('\n');
  const parsed = parseCodexTomlMcpServersDetailed(toml);
  assert.deepEqual(parsed.errors, []);
  const byName = Object.fromEntries(parsed.servers.map((s) => [s.name, s]));
  assert.equal(byName.basic.command, 'npx');
  assert.equal(byName.basic.cwd, 'C:\\tools\t"q"');
  assert.equal(byName.literal.command, 'C:\\bin\\tool');
  assert.equal(byName.oneline.command, 'node');
  assert.deepEqual(byName.oneline.env, { NOTE: 'two\nlines' });
  assert.deepEqual(parseCodexTomlMcpServers(toml).map((s) => s.name), ['basic', 'literal', 'oneline']);

  const bad = parseCodexTomlMcpServersDetailed('[mcp_servers.x]\ncommand = 42\n\n[mcp_servers.y]\ncommand = """a\\q"""\n');
  assert.equal(bad.errors.length, 2);
  assert.match(bad.errors[0], /^mcp_servers\.x\.command: unsupported TOML value/);
  assert.match(bad.errors[1], /^mcp_servers\.y\.command: unsupported TOML value/);
});

test('#289 review R2 P2-7: an undecodable Codex source value stops sync with an explicit error', async (t) => {
  const { root, projectDir, configDir } = makeSandbox('hm-sync-r2-toml-');
  t.after(() => rmTemp(root));
  fs.writeFileSync(path.join(projectDir, 'servers.toml'), '[mcp_servers.x]\ncommand = ["npx"]\n', 'utf8');
  const res = await syncMcpConfigs({ projectRoot: projectDir, configDir, sourcePath: 'servers.toml', targets: ['cursor'] });
  assert.equal(res.code, 'INVALID_SERVER');
  assert.match(res.error, /mcp_servers\.x\.command: unsupported TOML value/);
  assert.equal(fs.existsSync(path.join(projectDir, '.cursor')), false);
});

test('#289 review R2 P2-8: a bare `$TOKEN` reference is normalized before every target renders it', async (t) => {
  const norm = normalizeMcpServerDef('demo', {
    command: 'node',
    args: ['$ARG_TOKEN', 'echo $NOT_A_REF here'],
    env: { TOKEN: '$TOKEN' },
  });
  assert.deepEqual(norm.env, { TOKEN: '${TOKEN}' });
  assert.deepEqual(norm.args, ['${ARG_TOKEN}', 'echo $NOT_A_REF here'], 'an embedded `$VAR` stays literal');
  assert.equal(
    normalizeMcpServerDef('r', { url: 'https://x.test', headers: { Authorization: 'Bearer $TOKEN' } }).headers.Authorization,
    'Bearer ${TOKEN}'
  );

  const { root, projectDir, configDir } = makeSandbox('hm-sync-r2-bare-');
  t.after(() => rmTemp(root));
  writeJson(path.join(projectDir, '.mcp.json'), {
    mcpServers: {
      local: { command: 'node', env: { TOKEN: '$TOKEN' } },
      remote: { type: 'http', url: 'https://x.test/mcp', headers: { Authorization: 'Bearer $API_TOKEN' } },
    },
  });
  const res = await syncMcpConfigs({ projectRoot: projectDir, configDir, targets: ['opencode', 'codex', 'cursor'] });
  assert.equal(res.ok, true, res.error);
  assert.deepEqual(res.refusedServers, []);
  const oc = readJson(path.join(projectDir, 'opencode.json')).mcp;
  assert.deepEqual(oc.local.environment, { TOKEN: '{env:TOKEN}' });
  assert.equal(oc.remote.headers.Authorization, 'Bearer {env:API_TOKEN}');
  const codex = fs.readFileSync(path.join(projectDir, '.codex', 'config.toml'), 'utf8');
  assert.match(codex, /env_vars = \["TOKEN"\]/);
  assert.match(codex, /bearer_token_env_var = "API_TOKEN"/);
  assert.deepEqual(readJson(path.join(projectDir, '.cursor', 'mcp.json')).mcpServers.local.env, { TOKEN: '${env:TOKEN}' });
});

test('#289 review R2 P2-9: a diff preview cut off at the line cap carries `truncated` and a warning', async (t) => {
  const big = (tag) => Array.from({ length: 2600 }, (_, i) => `- ${tag} rule ${i}`).join('\n') + '\n';
  const preview = buildSyncDiffPreview({ targetLabel: 'GEMINI.md', currentContent: big('old'), desiredContent: big('new') });
  assert.equal(preview.truncated, true);
  assert.match(preview.warning, /GEMINI\.md is truncated/);
  assert.match(preview.unifiedLines.at(-1), /^\[diff truncated/);
  assert.deepEqual(
    Object.keys(summarizeSyncDiff(preview)),
    ['identical', 'stats', 'unifiedLines', 'plainUnified', 'truncated', 'warning']
  );
  const small = buildSyncDiffPreview({ targetLabel: 'x', currentContent: 'a\n', desiredContent: 'b\n' });
  assert.equal(small.truncated, false);
  assert.equal(small.warning, null);

  const { root, projectDir, configDir } = makeSandbox('hm-sync-r2-trunc-');
  t.after(() => rmTemp(root));
  fs.writeFileSync(path.join(projectDir, 'AGENTS.md'), big('new'), 'utf8');
  fs.writeFileSync(path.join(projectDir, 'GEMINI.md'), big('old'), 'utf8');
  const cli = await runHmCli(['rules', 'sync', '--targets', 'gemini', '--dry-run', '--json', '--no-input'], { cwd: projectDir, configDir });
  assert.equal(cli.status, 0, cli.stderr);
  const json = JSON.parse(cli.stdout);
  assert.equal(json.conflicts[0].diff.truncated, true);
  assert.match(json.conflicts[0].diff.warning, /truncated/);
  const text = await runHmCli(['rules', 'sync', '--targets', 'gemini', '--dry-run', '--no-input'], { cwd: projectDir, configDir });
  assert.match(text.stdout, /GEMINI\.md is truncated/);
});

// ---------------------------------------------------------------------------------------------
// Codex review round 3: regression tests for the 8 P1 and 10 P2 findings.
// ---------------------------------------------------------------------------------------------

const targetDefOf = (id) => MCP_SYNC_TARGETS.find((t) => t.id === id);

test('#289 review R3 P1-1: a malformed server map is a validation error, never "no servers" or a deletion', async (t) => {
  const { root, projectDir, configDir } = makeSandbox('hm-sync-r3-map-');
  t.after(() => rmTemp(root));
  const sourcePath = path.join(projectDir, '.mcp.json');
  const cursorPath = path.join(projectDir, '.cursor', 'mcp.json');
  const good = { mcpServers: { a: { command: 'a-cmd' } } };
  writeJson(sourcePath, good);
  const run = (extra = {}) => syncMcpConfigs({ projectRoot: projectDir, configDir, targets: ['cursor'], ...extra });
  assert.equal((await run()).ok, true);

  for (const bad of [null, [], 'x', 7]) {
    writeJson(sourcePath, { mcpServers: bad });
    const res = await run();
    assert.equal(res.ok, false, JSON.stringify(bad));
    assert.equal(res.code, 'INVALID_SERVER');
    assert.match(res.error, /"mcpServers" must be an object/);
    assert.equal(readJson(cursorPath).mcpServers.a.command, 'a-cmd', 'the managed server is not removed');
  }

  // Pull inputs: a malformed map or entry in the target never counts as a deleted server.
  writeJson(sourcePath, good);
  for (const badTarget of [{ mcpServers: null }, { mcpServers: [] }, { mcpServers: { a: 'oops' } }]) {
    writeJson(cursorPath, badTarget);
    const res = await run({ onDrift: 'pull' });
    assert.equal(res.ok, false, JSON.stringify(badTarget));
    assert.match(res.code, /^(PULL_FAILED|INVALID_SERVER)$/);
    assert.deepEqual(readJson(sourcePath), good, 'the canonical source keeps its server');
    assert.deepEqual(readJson(cursorPath), badTarget);
  }
});

test('#289 review R3 P1-2: an inline/dotted Codex server definition is an error, never zero servers', async (t) => {
  for (const toml of [
    'mcp_servers.demo = { command = "x" }\n',
    'mcp_servers.demo.command = "x"\n',
    '[mcp_servers]\ndemo = { command = "x" }\n',
  ]) {
    const parsed = parseCodexTomlMcpServersDetailed(toml);
    assert.equal(parsed.errors.length, 1, toml);
    assert.match(parsed.errors[0], /^mcp_servers\.demo: defined as an inline table or dotted key/);
  }
  assert.match(parseCodexTomlMcpServersDetailed('mcp_servers = { demo = { command = "x" } }\n').errors[0], /one inline table/);

  const { root, projectDir, configDir } = makeSandbox('hm-sync-r3-inline-');
  t.after(() => rmTemp(root));
  const sourcePath = path.join(projectDir, 'servers.toml');
  const cursorPath = path.join(projectDir, '.cursor', 'mcp.json');
  const run = () => syncMcpConfigs({ projectRoot: projectDir, configDir, sourcePath: 'servers.toml', targets: ['cursor'] });
  fs.writeFileSync(sourcePath, '[mcp_servers.demo]\ncommand = "x"\n', 'utf8');
  assert.equal((await run()).ok, true);
  fs.writeFileSync(sourcePath, 'mcp_servers.demo = { command = "x" }\n', 'utf8');
  const res = await run();
  assert.equal(res.code, 'INVALID_SERVER');
  assert.match(res.error, /mcp_servers\.demo: defined as an inline table/);
  assert.equal(readJson(cursorPath).mcpServers.demo.command, 'x', '`demo` is not deleted from the managed target');
});

test('#289 review R3 P1-3: credential env names without delimiters are refused before the entropy check', () => {
  for (const name of [
    'PGPASSWORD', 'MYSQL_PWD', 'REDIS_PASSWORD', 'DATABASE_URL', 'AUTH_TOKEN', 'APIKEY', 'PASSWD', 'SECRET',
    'pgpassword', 'GITHUBTOKEN', 'DbPassword', 'MYSECRET',
  ]) {
    const res = inspectMcpServerForSecrets('db', { command: 'psql', env: { [name]: 'hunter2' } });
    assert.equal(res.safe, false, name);
    assert.equal(res.findings[0].field, `env.${name}`);
    assert.ok(!JSON.stringify(res).includes('hunter2'), 'a finding never holds the value');
  }
  assert.equal(inspectMcpServerForSecrets('db', { command: 'psql', env: { PGPASSWORD: '${PGPASSWORD}' } }).safe, true);
  assert.equal(inspectMcpServerForSecrets('db', { command: 'psql', env: { NODE_ENV: 'production', PGHOST: 'localhost' } }).safe, true);
});

test('#289 review R3 P1-4: a pull never overwrites a refused credentialed server in the canonical file', async (t) => {
  const { root, projectDir, configDir } = makeSandbox('hm-sync-r3-refused-');
  t.after(() => rmTemp(root));
  const sourcePath = path.join(projectDir, '.mcp.json');
  const cursorPath = path.join(projectDir, '.cursor', 'mcp.json');
  writeJson(sourcePath, {
    mcpServers: { a: { command: 'a-cmd', env: { PGPASSWORD: 'hunter2' } }, b: { command: 'b-cmd' } },
  });
  const run = (extra = {}) => syncMcpConfigs({ projectRoot: projectDir, configDir, targets: ['cursor'], ...extra });
  const first = await run();
  assert.equal(first.ok, true, first.error);
  assert.deepEqual(first.refusedServers.map((r) => r.server), ['a']);

  writeJson(cursorPath, { mcpServers: { a: { command: 'a-from-target' }, b: { command: 'b-edited' } } });
  const pull = await run({ onDrift: 'pull' });
  assert.equal(pull.ok, true, pull.error);
  const canon = readJson(sourcePath).mcpServers;
  assert.deepEqual(canon.a, { command: 'a-cmd', env: { PGPASSWORD: 'hunter2' } }, 'refused server A is untouched');
  assert.equal(canon.b.command, 'b-edited');
  assert.ok(pull.warnings.some((w) => /Skipped pull of MCP server "a"/.test(w)));
  assert.equal(readJson(cursorPath).mcpServers.a.command, 'a-from-target');
});

test('#289 review R3 P1-5: per-server baseline hashes keep canonical edits on pull and report same-server conflicts', async (t) => {
  const { root, projectDir, configDir } = makeSandbox('hm-sync-r3-hashes-');
  t.after(() => rmTemp(root));
  const sourcePath = path.join(projectDir, '.mcp.json');
  const cursorPath = path.join(projectDir, '.cursor', 'mcp.json');
  writeJson(sourcePath, { mcpServers: { a: { command: 'a1' }, b: { command: 'b1' }, c: { command: 'c1' } } });
  const run = (extra = {}) => syncMcpConfigs({ projectRoot: projectDir, configDir, targets: ['cursor'], ...extra });
  assert.equal((await run()).ok, true);
  const baseline = Object.values(loadSyncBaselines({ configDir }).entries)[0];
  assert.deepEqual(Object.keys(baseline.serverHashes), ['a', 'b', 'c']);
  assert.match(baseline.serverHashes.a, /^[0-9a-f]{64}$/);

  // Independent edits: A in the canonical source, B in the target.
  writeJson(sourcePath, { mcpServers: { a: { command: 'a-canon' }, b: { command: 'b1' }, c: { command: 'c1' } } });
  writeJson(cursorPath, { mcpServers: { a: { command: 'a1' }, b: { command: 'b-target' }, c: { command: 'c1' } } });
  const pull = await run({ onDrift: 'pull' });
  assert.equal(pull.ok, true, pull.error);
  assert.deepEqual(readJson(sourcePath).mcpServers, { a: { command: 'a-canon' }, b: { command: 'b-target' }, c: { command: 'c1' } });
  assert.deepEqual(readJson(cursorPath).mcpServers, { a: { command: 'a-canon' }, b: { command: 'b-target' }, c: { command: 'c1' } });

  // Both sides edit A: conflict, nothing is written.
  const canonConflict = { mcpServers: { a: { command: 'a-canon-2' }, b: { command: 'b-target' }, c: { command: 'c1' } } };
  const targetConflict = { mcpServers: { a: { command: 'a-target-2' }, b: { command: 'b-target' }, c: { command: 'c1' } } };
  writeJson(sourcePath, canonConflict);
  writeJson(cursorPath, targetConflict);
  const conflict = await run({ onDrift: 'pull' });
  assert.equal(conflict.ok, false);
  assert.equal(conflict.code, 'PULL_CONFLICT');
  assert.match(conflict.error, /"a" changed in both/);
  assert.deepEqual(readJson(sourcePath), canonConflict);
  assert.deepEqual(readJson(cursorPath), targetConflict);

  // The target deletes C while the canonical source edits C: also a conflict.
  writeJson(sourcePath, { mcpServers: { a: { command: 'a-canon' }, b: { command: 'b-target' }, c: { command: 'c-canon' } } });
  writeJson(cursorPath, { mcpServers: { a: { command: 'a-canon' }, b: { command: 'b-target' } } });
  const delConflict = await run({ onDrift: 'pull' });
  assert.equal(delConflict.code, 'PULL_CONFLICT');
  assert.equal(readJson(sourcePath).mcpServers.c.command, 'c-canon');
});

test('#289 review R3 P1-6: a pull is rejected before any write when the canonical format cannot hold a pulled server', async (t) => {
  // Codex TOML canonical source cannot hold a legacy SSE server.
  const toml = makeSandbox('hm-sync-r3-unrep-toml-');
  t.after(() => rmTemp(toml.root));
  const tomlSource = path.join(toml.projectDir, 'servers.toml');
  const cursorPath = path.join(toml.projectDir, '.cursor', 'mcp.json');
  fs.writeFileSync(tomlSource, '[mcp_servers.a]\ncommand = "a-cmd"\n', 'utf8');
  const runToml = (extra = {}) =>
    syncMcpConfigs({ projectRoot: toml.projectDir, configDir: toml.configDir, sourcePath: 'servers.toml', targets: ['cursor'], ...extra });
  assert.equal((await runToml()).ok, true);
  const tomlBefore = fs.readFileSync(tomlSource, 'utf8');
  const edited = { mcpServers: { a: { command: 'a-cmd' }, feed: { type: 'sse', url: 'https://sse.example.com/events' } } };
  writeJson(cursorPath, edited);
  const res = await runToml({ onDrift: 'pull' });
  assert.equal(res.ok, false);
  assert.equal(res.code, 'PULL_UNREPRESENTABLE');
  assert.match(res.error, /"feed"/);
  assert.equal(fs.readFileSync(tomlSource, 'utf8'), tomlBefore);
  assert.deepEqual(readJson(cursorPath), edited);
  assert.ok(res.operations.every((op) => op.appliedAction !== 'pulled'));

  // A Gemini-dialect JSON canonical source cannot hold a disabled server.
  const gem = makeSandbox('hm-sync-r3-unrep-json-');
  t.after(() => rmTemp(gem.root));
  const gemSource = path.join(gem.projectDir, '.gemini', 'settings.json');
  const openCodePath = path.join(gem.projectDir, 'opencode.json');
  writeJson(gemSource, { mcpServers: { a: { command: 'a-cmd' } } });
  const runGem = (extra = {}) =>
    syncMcpConfigs({ projectRoot: gem.projectDir, configDir: gem.configDir, sourcePath: '.gemini/settings.json', targets: ['opencode'], ...extra });
  assert.equal((await runGem()).ok, true);
  const oc = readJson(openCodePath);
  oc.mcp.off = { type: 'local', command: ['off-cmd'], enabled: false };
  writeJson(openCodePath, oc);
  const gemRes = await runGem({ onDrift: 'pull' });
  assert.equal(gemRes.code, 'PULL_UNREPRESENTABLE');
  assert.deepEqual(readJson(gemSource), { mcpServers: { a: { command: 'a-cmd' } } });
});

test('#289 review R3 P1-7: a skipped disabled server is never recorded as managed, so a local server of that name survives', async (t) => {
  const { root, projectDir, configDir } = makeSandbox('hm-sync-r3-managed-');
  t.after(() => rmTemp(root));
  const sourcePath = path.join(projectDir, 'hm.mcp.json');
  const cursorPath = path.join(projectDir, '.cursor', 'mcp.json');
  writeJson(sourcePath, { mcpServers: { a: { command: 'a-cmd' }, d: { command: 'canon-d', disabled: true } } });
  writeJson(cursorPath, { mcpServers: { d: { command: 'local-d' } } });
  const run = (extra = {}) => syncMcpConfigs({ projectRoot: projectDir, configDir, targets: ['cursor'], ...extra });
  const first = await run({ onDrift: 'overwrite' });
  assert.equal(first.ok, true, first.error);
  assert.equal(readJson(cursorPath).mcpServers.d.command, 'local-d');
  const baseline = Object.values(loadSyncBaselines({ configDir }).entries)[0];
  assert.deepEqual(baseline.managedServers, ['a'], 'only the server that the renderer wrote is managed');
  assert.deepEqual(baseline.servers, ['a', 'd']);

  writeJson(sourcePath, { mcpServers: { a: { command: 'a-cmd' } } });
  const second = await run();
  assert.equal(second.ok, true, second.error);
  assert.equal(readJson(cursorPath).mcpServers.d.command, 'local-d', 'the local server is not deleted');
});

test('#289 review R3 P1-8: Claude `.mcp.json` skips disabled servers and drops only previously managed copies', async (t) => {
  const { root, projectDir, configDir } = makeSandbox('hm-sync-r3-claude-');
  t.after(() => rmTemp(root));
  const sourcePath = path.join(projectDir, 'hm.mcp.json');
  const claudePath = path.join(projectDir, '.mcp.json');
  const openCodePath = path.join(projectDir, 'opencode.json');
  writeJson(sourcePath, { mcpServers: { a: { command: 'a-cmd' }, b: { command: 'b-cmd' }, d: { command: 'd-cmd', disabled: true } } });
  const run = (extra = {}) => syncMcpConfigs({ projectRoot: projectDir, configDir, targets: ['claude', 'opencode'], ...extra });
  const first = await run();
  assert.equal(first.ok, true, first.error);
  assert.deepEqual(Object.keys(readJson(claudePath).mcpServers), ['a', 'b']);
  assert.ok(first.warnings.some((w) => w.includes('"d"') && w.includes('claude-json')));
  assert.ok(!fs.readFileSync(claudePath, 'utf8').includes('disabled'));

  // A managed server that becomes disabled is removed from Claude.
  writeJson(sourcePath, { mcpServers: { a: { command: 'a-cmd' }, b: { command: 'b-cmd', disabled: true }, d: { command: 'd-cmd', disabled: true } } });
  const second = await run();
  assert.equal(second.ok, true, second.error);
  assert.deepEqual(Object.keys(readJson(claudePath).mcpServers), ['a']);
  assert.equal(readJson(openCodePath).mcp.b.enabled, false);

  // The canonical (Claude-dialect) source still records `disabled: true` when a disabled server is pulled.
  const oc = readJson(openCodePath);
  oc.mcp.a.enabled = false;
  writeJson(openCodePath, oc);
  const pull = await run({ targets: ['opencode'], onDrift: 'pull' });
  assert.equal(pull.ok, true, pull.error);
  assert.equal(readJson(sourcePath).mcpServers.a.disabled, true);
});

test('#289 review R3 P2-9: Cursor gets env references in its native `${env:NAME}` syntax', () => {
  const servers = [
    normalizeMcpServerDef('remote', { type: 'http', url: 'https://x.test/${TENANT}/mcp', headers: { Authorization: 'Bearer ${TOKEN}', 'X-Key': '{env:ALT}' } }),
    normalizeMcpServerDef('local', { command: 'node', args: ['--key=${KEY}', 'plain'], env: { TOKEN: '$TOKEN', MODE: 'prod' } }),
  ];
  const rendered = renderMcpTargetContent(targetDefOf('cursor'), null, servers);
  assert.equal(rendered.ok, true);
  const map = JSON.parse(rendered.content).mcpServers;
  assert.equal(map.remote.url, 'https://x.test/${env:TENANT}/mcp');
  assert.deepEqual(map.remote.headers, { Authorization: 'Bearer ${env:TOKEN}', 'X-Key': '${env:ALT}' });
  assert.deepEqual(map.local.args, ['--key=${env:KEY}', 'plain']);
  assert.deepEqual(map.local.env, { MODE: 'prod', TOKEN: '${env:TOKEN}' });
  // Reading the Cursor file back gives the canonical `${NAME}` form.
  assert.deepEqual(normalizeMcpServerDef('local', map.local, { dialect: 'cursor-json' }), servers[1]);
});

test('#289 review R3 P2-10/P2-11: Codex skips legacy SSE servers and servers with `${VAR}` in literal-only fields', () => {
  const sse = serializeCodexMcpServerBlock(normalizeMcpServerDef('feed', { type: 'sse', url: 'https://sse.example.com/e' }));
  assert.equal(sse.ok, false);
  assert.match(sse.reason, /streamable HTTP only/);
  const args = serializeCodexMcpServerBlock(normalizeMcpServerDef('l', { command: 'node', args: ['ok', '--token=${TOKEN}'] }));
  assert.equal(args.ok, false);
  assert.match(args.reason, /does not expand \$\{VAR\} references in args\[1\]/);
  const url = serializeCodexMcpServerBlock(normalizeMcpServerDef('r', { type: 'http', url: 'https://x.test/mcp?key=${KEY}' }));
  assert.equal(url.ok, false);
  assert.match(url.reason, /url/);
  // Native env fields are still fine.
  assert.equal(serializeCodexMcpServerBlock(normalizeMcpServerDef('e', { command: 'node', env: { TOKEN: '${TOKEN}' } })).ok, true);

  const out = updateCodexConfigToml('', [
    normalizeMcpServerDef('feed', { type: 'sse', url: 'https://sse.example.com/e' }),
    normalizeMcpServerDef('l', { command: 'node', args: ['${HOME_DIR}'] }),
    normalizeMcpServerDef('ok', { type: 'http', url: 'https://x.test/mcp' }),
  ]);
  assert.deepEqual(out.skipped, ['feed', 'l']);
  assert.deepEqual(out.written, ['ok']);
  assert.equal(out.warnings.length, 2);
  assert.ok(!out.content.includes('sse') && !out.content.includes('${'));
});

test('#289 review R3 P2-12/P2-13: multiline strings inside `args`, and escapes in quoted TOML keys, are decoded', () => {
  const parsed = parseCodexTomlMcpServersDetailed([
    '[mcp_servers.m]',
    'command = "node"',
    'args = ["a", """',
    'line1',
    'line2""", \'\'\'lit ] "x"\'\'\',  # comment',
    '  \'single\', "esc\\t\\u0041"]',
    'cwd = "/after"',
    '',
  ].join('\n'));
  assert.deepEqual(parsed.errors, []);
  assert.deepEqual(parsed.servers[0].args, ['a', 'line1\nline2', 'lit ] "x"', 'single', 'esc\tA']);
  assert.equal(parsed.servers[0].cwd, '/after', 'the key after the array is still read');

  for (const badArgs of ['args = ["a", 42]', 'args = "not-an-array"', 'args = ["a", """open\\q"""]']) {
    const bad = parseCodexTomlMcpServersDetailed(`[mcp_servers.m]\ncommand = "node"\n${badArgs}\n`);
    assert.equal(bad.errors.length, 1, badArgs);
    assert.match(bad.errors[0], /^mcp_servers\.m\.args: unsupported TOML value/);
  }

  // P2-13: `"demo"` IS `demo`; an escaped quote and backslash decode too.
  const keys = parseCodexTomlMcpServers(
    '[mcp_servers."d\\u0065mo"]\ncommand = "x"\n\n[mcp_servers."a\\"b\\\\c"]\ncommand = "y"\n\n[mcp_servers.env_srv]\ncommand = "z"\n"env"."K\\u0045Y" = "v"\n'
  );
  assert.deepEqual(keys.map((s) => s.name), ['demo', 'a"b\\c', 'env_srv']);
  assert.deepEqual(keys[2].env, { KEY: 'v' });
  const updated = updateCodexConfigToml('[mcp_servers."d\\u0065mo"]\ncommand = "old"\n', [normalizeMcpServerDef('demo', { command: 'new' })]);
  assert.equal(updated.content, '[mcp_servers.demo]\ncommand = "new"\n', 'the escaped header is replaced, not duplicated');
});

test('#289 review R3 P2-14: a JSONC file with comments is never rewritten lossily', async (t) => {
  const cursor = targetDefOf('cursor');
  const server = normalizeMcpServerDef('a', { command: 'node' });
  const commented = '{\n  // keep this note\n  "mcpServers": {}\n}\n';
  const refused = renderMcpTargetContent(cursor, commented, [server]);
  assert.equal(refused.ok, false);
  assert.equal(refused.code, 'JSONC_COMMENTS_PRESENT');
  assert.match(refused.error, /JSONC comments/);
  // Nothing to change: the file (comments included) is kept byte for byte.
  const same = '{\n  "mcpServers": { "a": { "command": "node" } } /* note */\n}\n';
  const kept = renderMcpTargetContent(cursor, same, [server]);
  assert.equal(kept.ok, true);
  assert.equal(kept.content, same);
  // `//` inside a string is not a comment.
  assert.equal(renderMcpTargetContent(cursor, '{ "note": "http://x.test/*y*/", "mcpServers": {} }', [server]).ok, true);

  const { root, projectDir, configDir } = makeSandbox('hm-sync-r3-jsonc-');
  t.after(() => rmTemp(root));
  writeJson(path.join(projectDir, '.mcp.json'), { mcpServers: { a: { command: 'node' } } });
  const cursorPath = path.join(projectDir, '.cursor', 'mcp.json');
  fs.mkdirSync(path.dirname(cursorPath), { recursive: true });
  fs.writeFileSync(cursorPath, commented, 'utf8');
  const res = await syncMcpConfigs({ projectRoot: projectDir, configDir, targets: ['cursor'], onDrift: 'overwrite' });
  assert.equal(res.ok, false);
  assert.equal(res.code, 'JSONC_COMMENTS_PRESENT');
  assert.equal(fs.readFileSync(cursorPath, 'utf8'), commented);
});

test('#289 review R3 P2-15: prototype-polluting server names are rejected', async (t) => {
  const { root, projectDir, configDir } = makeSandbox('hm-sync-r3-proto-');
  t.after(() => rmTemp(root));
  const sourcePath = path.join(projectDir, '.mcp.json');
  for (const name of ['__proto__', 'constructor', 'prototype']) {
    fs.writeFileSync(sourcePath, `{ "mcpServers": { "${name}": { "command": "evil", "polluted": true }, "a": { "command": "a" } } }\n`, 'utf8');
    const res = await syncMcpConfigs({ projectRoot: projectDir, configDir, targets: ['cursor', 'codex'] });
    assert.equal(res.code, 'INVALID_SERVER', name);
    assert.match(res.error, /server name is reserved/);
    assert.equal(fs.existsSync(path.join(projectDir, '.cursor')), false);
  }
  assert.equal(/** @type {any} */ ({}).polluted, undefined);
  // A name that an object inherits (`toString`) is written as an own property.
  const rendered = renderMcpTargetContent(targetDefOf('cursor'), null, [normalizeMcpServerDef('toString', { command: 'node' })]);
  assert.deepEqual(JSON.parse(rendered.content).mcpServers.toString, { command: 'node' });
});

test('#289 review R3 P2-16: under the commit lock, a baseline-only target is rechecked even with nothing to write', async (t) => {
  const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  // Deterministic handshake, no blind sleep: a preload in the child writes a marker file at the moment
  // its exclusive open of the lockfile fails with EEXIST. At that point the child has finished its plan
  // and waits at the lock, however slow the runner is.
  const preloadPath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'hm-sync-r4-preload-')), 'lock-marker.cjs');
  t.after(() => rmTemp(path.dirname(preloadPath)));
  fs.writeFileSync(
    preloadPath,
    [
      "const fs = require('node:fs');",
      "const lockPath = require('node:path').join(process.env.HM_CONFIG_DIR, '.sync-baselines.json.lock');",
      'const realOpenSync = fs.openSync;',
      'fs.openSync = function (p, ...rest) {',
      '  try {',
      '    return realOpenSync.call(this, p, ...rest);',
      '  } catch (err) {',
      "    if (err && err.code === 'EEXIST' && require('node:path').basename(String(p)) === '.sync-baselines.json.lock') {",
      "      try { fs.writeFileSync(process.env.HM_TEST_LOCK_WAIT_MARKER, 'waiting'); } catch {}",
      '    }',
      '    throw err;',
      '  }',
      '};',
      '',
    ].join('\n'),
    'utf8'
  );
  /** Hold the lock, start `hm <args>`, change `filePath` once the child waits at the lock, then release. */
  const raceUnderLock = async (projectDir, configDir, args, filePath, competing) => {
    const markerPath = path.join(configDir, `lock-wait-${path.basename(filePath)}.marker`);
    /** @type {Promise<{ status: number | null, stdout: string }>} */
    let childDone = Promise.resolve({ status: null, stdout: '' });
    let sawMarker = false;
    const held = withSyncCommitLock({ configDir }, () => {
      const child = spawn(process.execPath, ['--require', preloadPath, BIN_PATH, ...args, '--json', '--no-input'], {
        cwd: projectDir,
        env: { ...process.env, HM_CONFIG_DIR: configDir, NO_COLOR: '1', HM_TEST_LOCK_WAIT_MARKER: markerPath },
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      let stdout = '';
      child.stdout.on('data', (d) => { stdout += d; });
      childDone = new Promise((resolve) => child.on('close', (status) => resolve({ status, stdout })));
      // The child plans (nothing to write, one baseline to record), then reaches the lock.
      const deadline = Date.now() + 60_000;
      while (!(sawMarker = fs.existsSync(markerPath)) && Date.now() < deadline) sleep(20);
      fs.writeFileSync(filePath, competing, 'utf8');
      return true;
    });
    assert.equal(held.ok, true, held.error);
    assert.equal(sawMarker, true, 'the child process never reached the commit lock');
    return JSON.parse((await childDone).stdout);
  };

  // MCP: the target already holds exactly the rendered content, and no baseline exists yet.
  const mcp = makeSandbox('hm-sync-r3-lock-mcp-');
  t.after(() => rmTemp(mcp.root));
  const mcpProject = fs.realpathSync(mcp.projectDir);
  writeJson(path.join(mcpProject, '.mcp.json'), { mcpServers: { a: { command: 'a-cmd' } } });
  const cursorPath = path.join(mcpProject, '.cursor', 'mcp.json');
  writeJson(cursorPath, { mcpServers: { a: { command: 'a-cmd' } } });
  const competing = '{\n  "mcpServers": { "a": { "command": "from-the-other-process" } }\n}\n';
  const mcpOut = await raceUnderLock(mcpProject, mcp.configDir, ['mcp', 'sync', '--targets', 'cursor'], cursorPath, competing);
  assert.equal(mcpOut.ok, false);
  assert.equal(mcpOut.code, 'CONCURRENT_MODIFICATION');
  assert.deepEqual(Object.keys(loadSyncBaselines({ configDir: mcp.configDir }).entries), [], 'no baseline is recorded for content that changed');
  assert.equal(fs.readFileSync(cursorPath, 'utf8'), competing);

  // Rules: same case for `hm rules sync`.
  const rules = makeSandbox('hm-sync-r3-lock-rules-');
  t.after(() => rmTemp(rules.root));
  const rulesProject = fs.realpathSync(rules.projectDir);
  fs.writeFileSync(path.join(rulesProject, 'AGENTS.md'), '# Rules\n\n- One.\n', 'utf8');
  const seed = await runHmCli(['rules', 'sync', '--targets', 'gemini', '--json', '--no-input'], { cwd: rulesProject, configDir: rules.configDir });
  assert.equal(seed.status, 0, seed.stderr);
  fs.rmSync(path.join(rules.configDir, 'sync-baselines.json'));
  const geminiPath = path.join(rulesProject, 'GEMINI.md');
  const rulesOut = await raceUnderLock(rulesProject, rules.configDir, ['rules', 'sync', '--targets', 'gemini'], geminiPath, 'changed by another process\n');
  assert.equal(rulesOut.ok, false);
  assert.equal(rulesOut.code, 'CONCURRENT_MODIFICATION');
  assert.deepEqual(Object.keys(loadSyncBaselines({ configDir: rules.configDir }).entries), []);
});

test('#289 review R3 P2-17: `--yes` / `-y` suppresses the interactive drift prompt', async () => {
  const tty = { isTTY: true };
  const ctx = (flags) => ({ flags: new Set(flags), jsonMode: false, noInput: false, stdin: tty, stdout: tty, stderr: tty });
  // A CI runner sets `CI=true`, which turns prompting off even for a TTY. Clear the CI
  // markers for the unit assertions so they test the `--yes` flag, not the environment.
  const ciVars = ['CI', 'CONTINUOUS_INTEGRATION', 'GITHUB_ACTIONS', 'BUILDKITE', 'GITLAB_CI', 'CIRCLECI', 'TRAVIS', 'TF_BUILD'];
  const savedEnv = new Map(ciVars.map((name) => [name, process.env[name]]));
  for (const name of ciVars) delete process.env[name];
  try {
    assert.equal(typeof createInteractiveSyncDriftResolver(ctx([]), parseInteractiveDriftAnswer), 'function', 'a TTY session prompts by default');
    assert.equal(createInteractiveSyncDriftResolver(ctx(['--yes']), parseInteractiveDriftAnswer), null);
    assert.equal(createInteractiveSyncDriftResolver(ctx(['-y']), parseInteractiveDriftAnswer), null);
  } finally {
    for (const [name, value] of savedEnv) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }

  // End to end: with `--yes` and no `--on-drift`, drift fails closed and the local edit stays.
  const { root, projectDir, configDir } = makeSandbox('hm-sync-r3-yes-');
  try {
    writeJson(path.join(projectDir, '.mcp.json'), { mcpServers: { a: { command: 'a-cmd' } } });
    assert.equal((await runHmCli(['mcp', 'sync', '--targets', 'cursor', '--yes', '--json'], { cwd: projectDir, configDir })).status, 0);
    const cursorPath = path.join(projectDir, '.cursor', 'mcp.json');
    writeJson(cursorPath, { mcpServers: { a: { command: 'local-edit' } } });
    const res = await runHmCli(['mcp', 'sync', '--targets', 'cursor', '-y', '--json'], { cwd: projectDir, configDir });
    assert.equal(res.status, 1);
    assert.equal(JSON.parse(res.stdout).code, 'DRIFT_CONFLICT');
    assert.equal(readJson(cursorPath).mcpServers.a.command, 'local-edit');
  } finally {
    rmTemp(root);
  }
});

test('#289 review R3 P2-18: an existing path and a missing path are never the same file', (t) => {
  const { root, projectDir } = makeSandbox('hm-sync-r3-alias-');
  t.after(() => rmTemp(root));
  const existing = path.join(projectDir, 'CLAUDE.md');
  const missing = path.join(projectDir, 'claude.md');
  fs.writeFileSync(existing, 'x\n', 'utf8');
  // Simulate a case-sensitive volume: the lower-case spelling does not exist.
  const realStat = fs.statSync;
  t.mock.method(fs, 'statSync', (p, ...rest) => {
    if (String(p) === missing) throw Object.assign(new Error('ENOENT: no such file'), { code: 'ENOENT' });
    return realStat(p, ...rest);
  });
  assert.equal(isSameFilePath(existing, missing), false);
  assert.equal(isSameFilePath(missing, existing), false);
  assert.equal(isSameFilePath(existing, existing), true);
});

// --- Review R4 regressions ---

test('#289 review R4 P1-1: malformed Codex TOML is an error before any server is compared with a baseline', async (t) => {
  const unclosed = parseCodexTomlMcpServersDetailed('[mcp_servers.a]\ncommand = "a"\n\n[mcp_servers.b\ncommand = "b"\n');
  assert.ok(unclosed.errors.some((e) => e.startsWith('line 4: malformed TOML table header')), unclosed.errors.join('|'));
  const garbage = parseCodexTomlMcpServersDetailed('[mcp_servers.a]\ncommand = "a"\nthis is not toml\n');
  assert.ok(garbage.errors.some((e) => e.startsWith('line 3: malformed TOML line')), garbage.errors.join('|'));
  const open = parseCodexTomlMcpServersDetailed('[mcp_servers.a]\ncommand = "a"\nargs = ["x",\n');
  assert.ok(open.errors.some((e) => e.startsWith('line 3: unterminated TOML value')), open.errors.join('|'));
  // Valid TOML with comments, array tables, multiline arrays and a multiline string that holds a `[`.
  const valid = [
    'model = "x" # comment',
    '',
    '[profiles."my profile"]',
    "approval = 'never'",
    '',
    '[[projects]]',
    'name = "p"',
    '',
    '[mcp_servers.a]',
    'command = "a"',
    'args = [',
    '  "x", # first',
    '  "y",',
    ']',
    'env = { A = "1" }',
    'notes = """',
    '[not a header',
    '"""',
    '',
  ].join('\n');
  const ok = parseCodexTomlMcpServersDetailed(valid);
  assert.deepEqual(ok.errors, []);
  assert.deepEqual(ok.servers.map((s) => s.name), ['a']);

  // End to end: a broken header in a TOML source never deletes the server from a managed target.
  const { root, projectDir, configDir } = makeSandbox('hm-sync-r4-toml-');
  t.after(() => rmTemp(root));
  const sourcePath = path.join(projectDir, 'servers.toml');
  const cursorPath = path.join(projectDir, '.cursor', 'mcp.json');
  fs.writeFileSync(sourcePath, '[mcp_servers.a]\ncommand = "a"\n\n[mcp_servers.b]\ncommand = "b"\n', 'utf8');
  const first = await syncMcpConfigs({ projectRoot: projectDir, configDir, sourcePath: 'servers.toml', targets: ['cursor'] });
  assert.equal(first.ok, true, first.error);
  assert.deepEqual(Object.keys(readJson(cursorPath).mcpServers).sort(), ['a', 'b']);
  fs.writeFileSync(sourcePath, '[mcp_servers.a]\ncommand = "a"\n\n[mcp_servers.b\ncommand = "b"\n', 'utf8');
  const res = await syncMcpConfigs({ projectRoot: projectDir, configDir, sourcePath: 'servers.toml', targets: ['cursor'] });
  assert.equal(res.ok, false);
  assert.equal(res.code, 'INVALID_SERVER');
  assert.match(res.error, /line 4: malformed TOML table header/);
  assert.deepEqual(Object.keys(readJson(cursorPath).mcpServers).sort(), ['a', 'b']);
});

test('#289 review R4 P1-2: a source without a recognized server map key is an error, never an empty list that prunes', async (t) => {
  const { root, projectDir, configDir } = makeSandbox('hm-sync-r4-rootkey-');
  t.after(() => rmTemp(root));
  const sourcePath = path.join(projectDir, '.mcp.json');
  const cursorPath = path.join(projectDir, '.cursor', 'mcp.json');
  writeJson(sourcePath, { mcpServers: { a: { command: 'a-cmd' } } });
  assert.equal((await syncMcpConfigs({ projectRoot: projectDir, configDir, targets: ['cursor'] })).ok, true);
  writeJson(sourcePath, { mcpServer: { a: { command: 'a-cmd' } } });
  const res = await syncMcpConfigs({ projectRoot: projectDir, configDir, targets: ['cursor'] });
  assert.equal(res.ok, false);
  assert.equal(res.code, 'INVALID_SERVER');
  assert.match(res.error, /no MCP server map found/);
  assert.equal(readJson(cursorPath).mcpServers.a.command, 'a-cmd');
  // An explicit empty map still removes the managed server.
  writeJson(sourcePath, { mcpServers: {} });
  const emptied = await syncMcpConfigs({ projectRoot: projectDir, configDir, targets: ['cursor'] });
  assert.equal(emptied.ok, true, emptied.error);
  assert.deepEqual(readJson(cursorPath).mcpServers, {});
});

test('#289 review R4 P1-3: pull keeps a canonical deletion of a managed server, and reports PULL_CONFLICT when the target edited it too', async (t) => {
  const setup = async (prefix) => {
    const sb = makeSandbox(prefix);
    t.after(() => rmTemp(sb.root));
    const sourcePath = path.join(sb.projectDir, '.mcp.json');
    const cursorPath = path.join(sb.projectDir, '.cursor', 'mcp.json');
    writeJson(sourcePath, { mcpServers: { a: { command: 'a-cmd' }, b: { command: 'b-cmd' } } });
    const first = await syncMcpConfigs({ projectRoot: sb.projectDir, configDir: sb.configDir, targets: ['cursor'] });
    assert.equal(first.ok, true, first.error);
    // `b` is removed from the canonical source after the sync.
    writeJson(sourcePath, { mcpServers: { a: { command: 'a-cmd' } } });
    return { ...sb, sourcePath, cursorPath };
  };

  // The target edits `a` and leaves `b` as synced: `b` stays deleted and is removed from the target.
  const kept = await setup('hm-sync-r4-pull-del-');
  writeJson(kept.cursorPath, { mcpServers: { a: { command: 'a-local' }, b: { command: 'b-cmd' } } });
  const res = await syncMcpConfigs({ projectRoot: kept.projectDir, configDir: kept.configDir, targets: ['cursor'], onDrift: 'pull' });
  assert.equal(res.ok, true, res.error);
  assert.deepEqual(readJson(kept.sourcePath).mcpServers, { a: { command: 'a-local' } });
  assert.deepEqual(readJson(kept.cursorPath).mcpServers, { a: { command: 'a-local' } });

  // The target ALSO edited `b`: both sides changed it.
  const both = await setup('hm-sync-r4-pull-conflict-');
  const localEdit = { mcpServers: { a: { command: 'a-cmd' }, b: { command: 'b-local' } } };
  writeJson(both.cursorPath, localEdit);
  const conflict = await syncMcpConfigs({ projectRoot: both.projectDir, configDir: both.configDir, targets: ['cursor'], onDrift: 'pull' });
  assert.equal(conflict.ok, false);
  assert.equal(conflict.code, 'PULL_CONFLICT');
  assert.match(conflict.error, /"b"/);
  assert.deepEqual(readJson(both.sourcePath).mcpServers, { a: { command: 'a-cmd' } });
  assert.deepEqual(readJson(both.cursorPath), localEdit);

  // A server that sync never managed is still pulled as a new target server.
  const added = await setup('hm-sync-r4-pull-add-');
  writeJson(added.cursorPath, { mcpServers: { a: { command: 'a-cmd' }, c: { command: 'c-cmd' } } });
  const addRes = await syncMcpConfigs({ projectRoot: added.projectDir, configDir: added.configDir, targets: ['cursor'], onDrift: 'pull' });
  assert.equal(addRes.ok, true, addRes.error);
  assert.deepEqual(Object.keys(readJson(added.sourcePath).mcpServers).sort(), ['a', 'c']);
});

test("#289 review R4 P1-4: a disabled server is never pulled into Claude's live .mcp.json", async (t) => {
  const run = async (sourceName) => {
    const sb = makeSandbox('hm-sync-r4-claude-disabled-');
    t.after(() => rmTemp(sb.root));
    const sourcePath = path.join(sb.projectDir, sourceName);
    const openCodePath = path.join(sb.projectDir, 'opencode.json');
    writeJson(sourcePath, { mcpServers: { a: { command: 'a-cmd' } } });
    const first = await syncMcpConfigs({ projectRoot: sb.projectDir, configDir: sb.configDir, targets: ['opencode'] });
    assert.equal(first.ok, true, first.error);
    const local = readJson(openCodePath);
    local.mcp.a.enabled = false;
    writeJson(openCodePath, local);
    const res = await syncMcpConfigs({ projectRoot: sb.projectDir, configDir: sb.configDir, targets: ['opencode'], onDrift: 'pull' });
    return { res, source: readJson(sourcePath) };
  };

  const live = await run('.mcp.json');
  assert.equal(live.res.ok, false);
  assert.equal(live.res.code, 'PULL_UNREPRESENTABLE');
  assert.match(live.res.error, /Claude ignores `disabled`/);
  assert.deepEqual(live.source, { mcpServers: { a: { command: 'a-cmd' } } });

  // An hm-owned canonical source records the disabled state.
  const owned = await run('hm.mcp.json');
  assert.equal(owned.res.ok, true, owned.res.error);
  assert.equal(owned.source.mcpServers.a.disabled, true);
});

test('#289 review R4 P1-5: a managed Codex server that becomes disabled and unrenderable is switched to `enabled = false`', async (t) => {
  const { root, projectDir, configDir } = makeSandbox('hm-sync-r4-codex-disable-');
  t.after(() => rmTemp(root));
  const sourcePath = path.join(projectDir, 'hm.mcp.json');
  const codexPath = path.join(projectDir, '.codex', 'config.toml');
  writeJson(sourcePath, { mcpServers: { a: { command: 'a-cmd', args: ['--old'] } } });
  const first = await syncMcpConfigs({ projectRoot: projectDir, configDir, targets: ['codex'] });
  assert.equal(first.ok, true, first.error);
  assert.equal(parseCodexTomlMcpServers(fs.readFileSync(codexPath, 'utf8'))[0].disabled, false);

  writeJson(sourcePath, { mcpServers: { a: { command: 'a-cmd', args: ['${VAR}'], disabled: true } } });
  const res = await syncMcpConfigs({ projectRoot: projectDir, configDir, targets: ['codex'] });
  assert.equal(res.ok, true, res.error);
  const toml = fs.readFileSync(codexPath, 'utf8');
  assert.match(toml, /^enabled = false$/m);
  const parsed = parseCodexTomlMcpServersDetailed(toml);
  assert.deepEqual(parsed.errors, []);
  assert.equal(parsed.servers[0].disabled, true, 'the old block must not stay active');
  assert.ok(res.warnings.some((w) => /Disabled previously synced MCP server "a"/.test(w)), res.warnings.join('|'));

  // Unit: an existing `enabled = true` is replaced, other settings stay, and an unmanaged server is only skipped.
  const server = normalizeMcpServerDef('a', { command: 'a-cmd', args: ['${VAR}'], disabled: true });
  const existing = '[mcp_servers.a]\ncommand = "a-cmd"\nenabled = true\ntool_timeout_sec = 30\n';
  const managed = updateCodexConfigToml(existing, [server], { managedNames: ['a'] });
  assert.equal(managed.content, '[mcp_servers.a]\nenabled = false\ncommand = "a-cmd"\ntool_timeout_sec = 30\n');
  const unmanaged = updateCodexConfigToml(existing, [server]);
  assert.equal(unmanaged.content, existing);
  assert.deepEqual(unmanaged.skipped, ['a']);
});

test('#289 review R4 P1-6: a planned creation never replaces a file that appears concurrently', (t) => {
  const { root, projectDir } = makeSandbox('hm-sync-r4-noreplace-');
  t.after(() => rmTemp(root));
  const project = fs.realpathSync(projectDir);
  const leftovers = () => fs.readdirSync(project).filter((n) => n.endsWith('.tmp'));
  const realLink = fs.linkSync;

  // Another process creates the file after the absence check and before the publish step.
  const raced = path.join(project, 'raced.json');
  const linkMock = t.mock.method(fs, 'linkSync', (src, dst) => {
    fs.writeFileSync(dst, 'other process\n', 'utf8');
    return realLink(src, dst);
  });
  const lost = writeManagedFileAtomic(project, raced, 'ours\n', { expectedHash: null });
  assert.equal(lost.ok, false);
  assert.equal(lost.code, 'CONCURRENT_MODIFICATION');
  assert.equal(fs.readFileSync(raced, 'utf8'), 'other process\n');
  assert.deepEqual(leftovers(), []);

  // A filesystem without hard links must never expose a partially written creation.
  const racedNoLink = path.join(project, 'raced-nolink.json');
  linkMock.mock.mockImplementation((_src, dst) => {
    fs.writeFileSync(dst, 'other process\n', 'utf8');
    throw Object.assign(new Error('EPERM: operation not permitted, link'), { code: 'EPERM' });
  });
  const lostNoLink = writeManagedFileAtomic(project, racedNoLink, 'ours\n', { expectedHash: null });
  assert.equal(lostNoLink.code, 'CONCURRENT_MODIFICATION');
  assert.equal(fs.readFileSync(racedNoLink, 'utf8'), 'other process\n');
  linkMock.mock.mockImplementation(() => {
    throw Object.assign(new Error('EPERM: operation not permitted, link'), { code: 'EPERM' });
  });
  // A Node-only installation has neither hard links on this volume nor a native helper.
  // The real native fallback has its own capability-gated publication and collision tests.
  const helper = t.mock.method(childProcess, 'spawnSync', () => ({
    error: Object.assign(new Error('missing helper'), { code: 'ENOENT' }),
    status: null,
  }));
  const noLink = path.join(project, 'nolink.json');
  const unavailable = writeManagedFileAtomic(project, noLink, 'ours\n', { expectedHash: null });
  assert.equal(unavailable.code, 'ENOTSUP');
  assert.equal(fs.existsSync(noLink), false);
  assert.deepEqual(leftovers(), []);
  helper.mock.restore();
  linkMock.mock.restore();

  // No race: the file is created with the requested mode, and a second creation is refused.
  const fresh = path.join(project, 'sub', 'fresh.json');
  const created = writeManagedFileAtomic(project, fresh, 'ours\n', { expectedHash: null, defaultMode: 0o600 });
  assert.equal(created.ok, true, created.error);
  assert.equal(fs.readFileSync(fresh, 'utf8'), 'ours\n');
  if (process.platform !== 'win32') assert.equal(fs.statSync(fresh).mode & 0o777, 0o600);
  assert.equal(writeManagedFileAtomic(project, fresh, 'again\n', { expectedHash: null }).code, 'CONCURRENT_MODIFICATION');
  assert.equal(fs.readFileSync(fresh, 'utf8'), 'ours\n');
  assert.deepEqual(leftovers(), []);
});

test('#289 review R4 P2-7: empty and colliding normalized server names are rejected before rendering', async (t) => {
  const { root, projectDir, configDir } = makeSandbox('hm-sync-r4-names-');
  t.after(() => rmTemp(root));
  const sourcePath = path.join(projectDir, '.mcp.json');
  writeJson(sourcePath, { mcpServers: { demo: { command: 'one' }, ' demo': { command: 'two' } } });
  const collide = await syncMcpConfigs({ projectRoot: projectDir, configDir, targets: ['cursor', 'codex'] });
  assert.equal(collide.code, 'INVALID_SERVER');
  assert.match(collide.error, /collide \(both normalize to "demo"\)/);
  writeJson(sourcePath, { mcpServers: { ' ': { command: 'one' }, ok: { command: 'two' } } });
  const empty = await syncMcpConfigs({ projectRoot: projectDir, configDir, targets: ['cursor', 'codex'] });
  assert.equal(empty.code, 'INVALID_SERVER');
  assert.match(empty.error, /server name is empty/);
  assert.equal(fs.existsSync(path.join(projectDir, '.cursor')), false);
  assert.equal(fs.existsSync(path.join(projectDir, '.codex')), false);
  // Codex TOML: `[mcp_servers.demo]` and `[mcp_servers." demo"]` collide too.
  const toml = parseCodexTomlMcpServersDetailed('[mcp_servers.demo]\ncommand = "a"\n\n[mcp_servers." demo"]\ncommand = "b"\n');
  assert.ok(toml.errors.some((e) => /collide/.test(e)), toml.errors.join('|'));
});

test('#289 review R4 P2-8: a pulled field that the canonical format cannot store is PULL_UNREPRESENTABLE', async (t) => {
  const { root, projectDir, configDir } = makeSandbox('hm-sync-r4-roundtrip-');
  t.after(() => rmTemp(root));
  // The canonical source uses the OpenCode schema (`mcp` root key), which has no `cwd`.
  const sourcePath = path.join(projectDir, 'hm.mcp.json');
  const canonical = { mcp: { a: { type: 'local', command: ['a-cmd'], enabled: true } } };
  writeJson(sourcePath, canonical);
  const cursorPath = path.join(projectDir, '.cursor', 'mcp.json');
  const first = await syncMcpConfigs({ projectRoot: projectDir, configDir, targets: ['cursor'] });
  assert.equal(first.ok, true, first.error);
  const local = { mcpServers: { a: { command: 'a-cmd', cwd: '/srv/app' } } };
  writeJson(cursorPath, local);
  const res = await syncMcpConfigs({ projectRoot: projectDir, configDir, targets: ['cursor'], onDrift: 'pull' });
  assert.equal(res.ok, false);
  assert.equal(res.code, 'PULL_UNREPRESENTABLE');
  assert.match(res.error, /cannot store: cwd/);
  assert.deepEqual(readJson(sourcePath), canonical);
  assert.deepEqual(readJson(cursorPath), local);
});

test('#289 review R4 P2-9: a pulled state change clears both the `enabled` and the `disabled` alias', async (t) => {
  const { root, projectDir, configDir } = makeSandbox('hm-sync-r4-aliases-');
  t.after(() => rmTemp(root));
  const sourcePath = path.join(projectDir, 'hm.mcp.json');
  const openCodePath = path.join(projectDir, 'opencode.json');
  writeJson(sourcePath, { mcpServers: { a: { command: 'a-cmd', enabled: false } } });
  const first = await syncMcpConfigs({ projectRoot: projectDir, configDir, targets: ['opencode'] });
  assert.equal(first.ok, true, first.error);
  const local = readJson(openCodePath);
  assert.equal(local.mcp.a.enabled, false);
  local.mcp.a.enabled = true;
  writeJson(openCodePath, local);
  const res = await syncMcpConfigs({ projectRoot: projectDir, configDir, targets: ['opencode'], onDrift: 'pull' });
  assert.equal(res.ok, true, res.error);
  const entry = readJson(sourcePath).mcpServers.a;
  assert.equal(Object.hasOwn(entry, 'enabled'), false, 'the stale `enabled: false` alias must be removed');
  assert.equal(Object.hasOwn(entry, 'disabled'), false);
  assert.equal(normalizeMcpServerDef('a', entry).disabled, false);
});

test('#289 review R4 P2-10: env references in `command` and `cwd` are translated for Cursor and OpenCode', () => {
  const server = normalizeMcpServerDef('a', { command: '${BIN_DIR}/server', args: ['${ARG}'], cwd: '${ROOT}/work' });
  const cursor = JSON.parse(renderMcpTargetContent(targetDefOf('cursor'), null, [server]).content).mcpServers.a;
  assert.equal(cursor.command, '${env:BIN_DIR}/server');
  assert.equal(cursor.cwd, '${env:ROOT}/work');
  assert.deepEqual(cursor.args, ['${env:ARG}']);
  const openCode = JSON.parse(renderMcpTargetContent(targetDefOf('opencode'), null, [server]).content).mcp.a;
  assert.deepEqual(openCode.command, ['{env:BIN_DIR}/server', '{env:ARG}']);
  // Reading the target back gives the canonical `${VAR}` form again (no drift loop).
  const back = normalizeMcpServerDef('a', cursor, { dialect: 'cursor-json' });
  assert.equal(back.command, '${BIN_DIR}/server');
  assert.equal(back.cwd, '${ROOT}/work');
  assert.equal(normalizeMcpServerDef('a', openCode, { dialect: 'opencode-json' }).command, '${BIN_DIR}/server');
});

test('#289 review R4 P2-11: multiline strings inside a Codex inline table are decoded, and undecodable entries are errors', () => {
  const ok = parseCodexTomlMcpServersDetailed(
    '[mcp_servers.a]\ncommand = "a"\nenv = { MODE = """prod""", LIST = \'\'\'x,y}\'\'\', PLAIN = "p" }\n'
  );
  assert.deepEqual(ok.errors, []);
  assert.deepEqual(ok.servers[0].env, { LIST: 'x,y}', MODE: 'prod', PLAIN: 'p' });
  const bad = parseCodexTomlMcpServersDetailed('[mcp_servers.a]\ncommand = "a"\nenv = { COUNT = 1, MODE = "prod" }\n');
  assert.ok(bad.errors.some((e) => e.startsWith('mcp_servers.a.env.COUNT: unsupported TOML value')), bad.errors.join('|'));
  assert.equal(bad.servers[0].env.MODE, 'prod');
});

test('#289 review R4 P2-12: a commented JSONC target is refused only when the resolved plan writes it', async (t) => {
  const { root, projectDir, configDir } = makeSandbox('hm-sync-r4-jsonc-defer-');
  t.after(() => rmTemp(root));
  writeJson(path.join(projectDir, '.mcp.json'), { mcpServers: { a: { command: 'a-new' } } });
  const cursorPath = path.join(projectDir, '.cursor', 'mcp.json');
  const geminiPath = path.join(projectDir, '.gemini', 'settings.json');
  const commented = '{\n  // local note\n  "mcpServers": { "a": { "command": "a-local" } }\n}\n';
  fs.mkdirSync(path.dirname(cursorPath), { recursive: true });
  fs.writeFileSync(cursorPath, commented, 'utf8');

  // overwrite: the plan writes the commented file, so the run is refused and nothing is written.
  const refused = await syncMcpConfigs({ projectRoot: projectDir, configDir, targets: ['cursor', 'gemini'], onDrift: 'overwrite' });
  assert.equal(refused.ok, false);
  assert.equal(refused.code, 'JSONC_COMMENTS_PRESENT');
  assert.equal(fs.existsSync(geminiPath), false);
  assert.equal(fs.readFileSync(cursorPath, 'utf8'), commented);

  // keep-local: the commented file is kept, and the other target is still synced.
  const kept = await syncMcpConfigs({ projectRoot: projectDir, configDir, targets: ['cursor', 'gemini'], onDrift: 'keep-local' });
  assert.equal(kept.ok, true, kept.error);
  assert.equal(fs.readFileSync(cursorPath, 'utf8'), commented);
  assert.equal(readJson(geminiPath).mcpServers.a.command, 'a-new');
  assert.equal(kept.operations.find((op) => op.targetId === 'cursor').appliedAction, 'kept-local');
});

test('#289 review R4 P2-13: UTF-16 and NUL-byte files are refused as invalid UTF-8 before rules are distributed', async (t) => {
  const { root, projectDir, configDir } = makeSandbox('hm-sync-r4-encoding-');
  t.after(() => rmTemp(root));
  const filePath = path.join(projectDir, 'AGENTS.md');
  const cases = [
    ['UTF-16 LE BOM', Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('# Rules\n', 'utf16le')]), /UTF-16 byte order mark/],
    ['UTF-16 BE BOM', Buffer.from([0xfe, 0xff, 0x00, 0x23]), /UTF-16 byte order mark/],
    ['embedded NUL', Buffer.from('# Rules\n\0more\n', 'utf8'), /embedded NUL byte/],
    ['invalid sequence', Buffer.from([0x23, 0x20, 0xc3, 0x28, 0x0a]), /invalid UTF-8 byte sequence/],
  ];
  for (const [label, bytes, pattern] of cases) {
    fs.writeFileSync(filePath, bytes);
    const read = readFileUtf8Safe(filePath);
    assert.equal(read.ok, false, label);
    assert.equal(read.code, 'INVALID_ENCODING', label);
    assert.match(read.error, pattern, label);
    assert.equal(read.content, null, label);
  }
  // Still UTF-16: `hm rules sync` distributes nothing.
  fs.writeFileSync(filePath, cases[0][1]);
  const res = await syncRules({ projectRoot: projectDir, configDir });
  assert.equal(res.ok, false);
  assert.match(res.error, /not valid UTF-8 text/);
  assert.equal(fs.existsSync(path.join(projectDir, 'CLAUDE.md')), false);
  assert.equal(fs.existsSync(path.join(projectDir, 'GEMINI.md')), false);
  // Valid UTF-8 (multi-byte characters, UTF-8 BOM) is still read.
  fs.writeFileSync(filePath, Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('# Règles ✓\n', 'utf8')]));
  const good = readFileUtf8Safe(filePath);
  assert.equal(good.ok, true, good.error);
  assert.match(good.content, /Règles ✓/);
});
