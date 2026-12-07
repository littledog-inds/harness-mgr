import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { scanEcosystem, groupMcpServers } from '../src/ecosystem.js';
import {
  getEcosystemItems,
  buildEcosystemMasterPanel,
  buildEcosystemInspectorPanel,
} from '../src/tui/ecosystem.js';
import { stripAnsi, icons } from '../src/ansi.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BIN_PATH = path.join(REPO_ROOT, 'bin', 'hm.js');

function makeTempSandbox(prefix = 'hm-w5-') {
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

function makeSandboxEnv(homeDir) {
  const env = {
    ...process.env,
    HOME: homeDir,
    USERPROFILE: homeDir,
    APPDATA: path.join(homeDir, 'AppData', 'Roaming'),
    LOCALAPPDATA: path.join(homeDir, 'AppData', 'Local'),
    XDG_CONFIG_HOME: path.join(homeDir, '.config'),
    XDG_CACHE_HOME: path.join(homeDir, '.cache'),
    NO_COLOR: '1',
  };
  delete env.HERMES_HOME;
  delete env.CLAUDE_CONFIG_DIR;
  delete env.CODEX_HOME;
  return env;
}

function runHmCli(args, { cwd, homeDir }) {
  return spawnSync(process.execPath, [BIN_PATH, ...args], {
    cwd,
    env: makeSandboxEnv(homeDir),
    encoding: 'utf8',
    shell: false,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

test('#110 item 1: hm skills --diff rejects ambiguous partial queries with non-zero exit and candidate list (text + JSON)', () => {
  const { root, homeDir, cwd } = makeTempSandbox('hm-110-skills-query-');
  try {
    // Multi-copy skills sharing a prefix plus an exact-name skill
    for (const [name, bodyA, bodyB] of [
      ['shared-alpha', 'Alpha v1\n', 'Alpha v2\n'],
      ['shared-beta', 'Beta v1\n', 'Beta v2\n'],
      ['shared', 'Exact v1\n', 'Exact v2\n'],
    ]) {
      writeFileEnsure(
        path.join(homeDir, '.agents', 'skills', name, 'SKILL.md'),
        `---\nname: ${name}\ndescription: Test ${name}\n---\n${bodyA}`
      );
      writeFileEnsure(
        path.join(cwd, '.agents', 'skills', name, 'SKILL.md'),
        `---\nname: ${name}\ndescription: Test ${name}\n---\n${bodyB}`
      );
    }

    // 1. Ambiguous partial query in text mode
    const ambigText = runHmCli(['skills', '--diff', 'shared-'], { cwd, homeDir });
    assert.equal(ambigText.status, 1, `Expected exit code 1, got ${ambigText.status}`);
    assert.match(ambigText.stderr, /ambiguous/i);
    assert.ok(ambigText.stderr.includes('shared-alpha'), `stderr missing shared-alpha: ${ambigText.stderr}`);
    assert.ok(ambigText.stderr.includes('shared-beta'), `stderr missing shared-beta: ${ambigText.stderr}`);

    // 2. Ambiguous partial query in --json mode
    const ambigJsonRes = runHmCli(['skills', '--diff', 'shared-', '--json'], { cwd, homeDir });
    assert.equal(ambigJsonRes.status, 1);
    const ambigJson = JSON.parse(ambigJsonRes.stdout);
    assert.equal(ambigJson.ok, false);
    assert.equal(ambigJson.ambiguous, true);
    assert.equal(ambigJson.skill, null);
    assert.deepEqual([...ambigJson.candidates].sort(), ['shared-alpha', 'shared-beta']);

    // 3. Exact match beats substring matches
    const exactRes = runHmCli(['skills', '--diff', 'shared', '--json'], { cwd, homeDir });
    assert.equal(exactRes.status, 0, exactRes.stderr);
    const exactJson = JSON.parse(exactRes.stdout);
    assert.equal(exactJson.ok, true);
    assert.equal(exactJson.skill, 'shared');
    assert.equal(exactJson.duplicateStatus, 'override');

    // 4. Unambiguous partial match succeeds
    const partialRes = runHmCli(['skills', '--diff', 'alpha', '--json'], { cwd, homeDir });
    assert.equal(partialRes.status, 0, partialRes.stderr);
    const partialJson = JSON.parse(partialRes.stdout);
    assert.equal(partialJson.ok, true);
    assert.equal(partialJson.skill, 'shared-alpha');
    assert.equal(partialJson.duplicateStatus, 'override');

    // 5. Missing skill still reports not found (not ambiguous)
    const missingRes = runHmCli(['skills', '--diff', 'no-such-skill', '--json'], { cwd, homeDir });
    assert.equal(missingRes.status, 1);
    const missingJson = JSON.parse(missingRes.stdout);
    assert.equal(missingJson.ok, false);
    assert.notEqual(missingJson.ambiguous, true);
    assert.equal(missingJson.skill, null);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('#110 item 2: hm skills --diff uses hasConfirmedDiff so truncated edits report override + truncated: true', () => {
  const { root, homeDir, cwd } = makeTempSandbox('hm-110-skills-trunc-');
  try {
    // Exceed 256 KiB compareFilesRedacted byte cap (~270 KiB)
    const bigPad = `${'x'.repeat(1023)}\n`.repeat(275);

    // 1. Confirmed edit in the prefix before the 256 KiB cap
    writeFileEnsure(
      path.join(homeDir, '.agents', 'skills', 'huge-edited', 'SKILL.md'),
      `---\nname: huge-edited\ndescription: Large edited skill\n---\nLEFT_HEAD_EDIT\n${bigPad}`
    );
    writeFileEnsure(
      path.join(cwd, '.agents', 'skills', 'huge-edited', 'SKILL.md'),
      `---\nname: huge-edited\ndescription: Large edited skill\n---\nRIGHT_HEAD_EDIT\n${bigPad}`
    );

    // 2. Identical prefix through 256 KiB cap, diverging only in the truncated tail
    writeFileEnsure(
      path.join(homeDir, '.agents', 'skills', 'huge-unverified', 'SKILL.md'),
      `---\nname: huge-unverified\ndescription: Large tail-only skill\n---\n${bigPad}TAIL_LEFT\n`
    );
    writeFileEnsure(
      path.join(cwd, '.agents', 'skills', 'huge-unverified', 'SKILL.md'),
      `---\nname: huge-unverified\ndescription: Large tail-only skill\n---\n${bigPad}TAIL_RIGHT\n`
    );

    const editedRes = runHmCli(['skills', '--diff', 'huge-edited', '--json'], { cwd, homeDir });
    assert.equal(editedRes.status, 0, editedRes.stderr);
    const editedJson = JSON.parse(editedRes.stdout);
    assert.equal(editedJson.ok, true);
    assert.equal(editedJson.truncated, true);
    assert.equal(editedJson.identical, false);
    assert.equal(editedJson.duplicateStatus, 'override');
    assert.equal(editedJson.pairs[0].hasConfirmedDiff, true);

    const unverifiedRes = runHmCli(['skills', '--diff', 'huge-unverified', '--json'], { cwd, homeDir });
    assert.equal(unverifiedRes.status, 0, unverifiedRes.stderr);
    const unverifiedJson = JSON.parse(unverifiedRes.stdout);
    assert.equal(unverifiedJson.ok, true);
    assert.equal(unverifiedJson.truncated, true);
    assert.equal(unverifiedJson.identical, false);
    assert.equal(unverifiedJson.duplicateStatus, 'unverified');
    assert.equal(unverifiedJson.pairs[0].hasConfirmedDiff, false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('#110 item 3: hm mcp (--grouped & flat) and TUI Ecosystem render disabled MCPs explicitly as disabled', () => {
  const { root, homeDir, cwd } = makeTempSandbox('hm-110-mcp-disabled-');
  try {
    // Claude config: one active ok server + one disabled server (with missing binary)
    writeFileEnsure(
      path.join(homeDir, '.claude.json'),
      JSON.stringify({
        mcpServers: {
          'active-srv': { command: process.execPath, args: ['-v'] },
          'paused-srv': { command: 'missing-disabled-binary', disabled: true },
        },
      })
    );
    // Codex config: same paused-srv disabled with different transport (http) to also exercise all-disabled multi-harness
    writeFileEnsure(
      path.join(homeDir, '.codex', 'config.toml'),
      [
        '[mcp_servers.paused-srv]',
        'url = "https://example.invalid/mcp"',
        'enabled = false',
        '',
        '[mcp_servers.active-srv]',
        `command = ${JSON.stringify(process.execPath)}`,
        'args = ["-v"]',
        '',
      ].join('\n')
    );

    // CLI: hm mcp --grouped
    const groupedRes = runHmCli(['mcp', '--grouped'], { cwd, homeDir });
    assert.equal(groupedRes.status, 0, groupedRes.stderr);
    const groupedLines = stripAnsi(groupedRes.stdout).split(/\r?\n/);
    const pausedGroupedLine = groupedLines.find((l) => l.includes('paused-srv'));
    const activeGroupedLine = groupedLines.find((l) => l.includes('active-srv'));
    assert.ok(pausedGroupedLine, `paused-srv missing from hm mcp --grouped:\n${groupedRes.stdout}`);
    assert.match(pausedGroupedLine, /\bdisabled\b/, `Expected disabled status on paused-srv row: ${pausedGroupedLine}`);
    assert.doesNotMatch(pausedGroupedLine, /\bok\b|\bsynced\b/, `Disabled group must not display ok/synced: ${pausedGroupedLine}`);
    assert.ok(activeGroupedLine && /\bok\b/.test(activeGroupedLine), `Expected ok on active-srv row: ${activeGroupedLine}`);

    // CLI: hm mcp (flat)
    const flatRes = runHmCli(['mcp'], { cwd, homeDir });
    assert.equal(flatRes.status, 0, flatRes.stderr);
    const flatLines = stripAnsi(flatRes.stdout).split(/\r?\n/).filter((l) => l.includes('paused-srv'));
    assert.ok(flatLines.length >= 2, `Expected flat paused-srv rows:\n${flatRes.stdout}`);
    for (const line of flatLines) {
      assert.ok(line.includes('[disabled]'), `Expected [disabled] tag on flat row: ${line}`);
      assert.equal(line.includes('[missing bin]'), false, `Disabled MCP must not show [missing bin]: ${line}`);
    }

    // TUI Ecosystem (grouped & flat)
    const eco = scanEcosystem({ homeDir, cwd, installedHarnesses: ['claude', 'codex'] });
    const groupedState = {
      ecosystem: eco,
      ecosystemGroupedMcp: true,
      tabFilter: { ecosystem: 'mcp' },
      tabSort: { ecosystem: 'name' },
    };
    const groupedItems = getEcosystemItems(groupedState);
    const pausedGroupRow = groupedItems.find((r) => r.kind === 'mcp-group' && r.name === 'paused-srv');
    assert.ok(pausedGroupRow, 'paused-srv group row should exist');
    assert.equal(pausedGroupRow.hasIssue, false);
    assert.equal(pausedGroupRow.isDisabled, true);
    assert.equal(pausedGroupRow.detail, 'disabled');
    assert.equal(pausedGroupRow.statusRank, 4);

    // Master panel (MCP grouped section)
    const mcpPanel = stripAnsi(buildEcosystemMasterPanel(groupedState, 96, 16).join('\n'));
    const pausedTuiLine = mcpPanel.split(/\r?\n/).find((l) => l.includes('paused-srv'));
    assert.ok(pausedTuiLine, `paused-srv row missing in TUI MCP panel:\n${mcpPanel}`);
    assert.match(pausedTuiLine, /\bdisabled\b/);
    assert.doesNotMatch(pausedTuiLine, /\bsynced\b|\bok\b/);

    // Master panel (`all` section renders status badge via renderRowStatusBadge)
    const allPanel = stripAnsi(
      buildEcosystemMasterPanel({ ...groupedState, tabFilter: { ecosystem: 'all' } }, 100, 18).join('\n')
    );
    const pausedAllLine = allPanel.split(/\r?\n/).find((l) => l.includes('paused-srv'));
    assert.ok(pausedAllLine && /\bdisabled\b/.test(pausedAllLine), `Expected disabled badge in All panel: ${pausedAllLine}`);

    // Inspector panel for grouped disabled MCP
    const groupInspector = stripAnsi(buildEcosystemInspectorPanel(groupedState, pausedGroupRow, 54, 24).join('\n'));
    assert.match(groupInspector, /Status\s+.*disabled/);
    assert.doesNotMatch(groupInspector, /Status\s+.*(synced|\bok\b)/);
    assert.doesNotMatch(groupInspector, /· ok\b/);

    // Flat mode TUI master + inspector
    const flatState = {
      ecosystem: eco,
      ecosystemGroupedMcp: false,
      tabFilter: { ecosystem: 'mcp' },
      tabSort: { ecosystem: 'name' },
    };
    const flatItems = getEcosystemItems(flatState);
    const pausedFlatRow = flatItems.find((r) => r.kind === 'mcp' && r.name === 'paused-srv');
    assert.ok(pausedFlatRow);
    assert.equal(pausedFlatRow.isDisabled, true);
    assert.equal(pausedFlatRow.hasIssue, false);
    const flatPanel = stripAnsi(buildEcosystemMasterPanel(flatState, 96, 16).join('\n'));
    const pausedFlatLine = flatPanel.split(/\r?\n/).find((l) => l.includes('paused-srv'));
    assert.ok(pausedFlatLine && pausedFlatLine.includes('disabled'), `Expected disabled in flat TUI row: ${pausedFlatLine}`);
    const flatInspector = stripAnsi(buildEcosystemInspectorPanel(flatState, pausedFlatRow, 54, 20).join('\n'));
    assert.match(flatInspector, /Status\s+.*disabled/);

    // Fallback grouping path (when eco.mcpGroups is omitted)
    const fallbackItems = getEcosystemItems({
      ecosystem: { mcpServers: eco.mcpServers },
      ecosystemGroupedMcp: true,
      tabFilter: { ecosystem: 'mcp' },
    });
    const fallbackPaused = fallbackItems.find((r) => r.name === 'paused-srv');
    assert.ok(fallbackPaused);
    assert.equal(fallbackPaused.mcpGroup.status, 'disabled');
    assert.equal(fallbackPaused.isDisabled, true);
    assert.equal(fallbackPaused.hasIssue, false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('#110 item 4: buildBaseEcosystemRows honors g.transportMismatch boolean when a disabled peer uses another transport', () => {
  const groups = groupMcpServers(
    [
      // Active stdio + disabled http -> transports=['stdio','http'] but transportMismatch=false
      {
        name: 'db',
        source: 'Claude Code',
        harnessId: 'claude',
        transport: 'stdio',
        command: process.execPath,
        enabled: true,
        disabled: false,
        status: 'ok',
        broken: false,
        configPath: '/home/u/.claude.json',
      },
      {
        name: 'db',
        source: 'Codex CLI',
        harnessId: 'codex',
        transport: 'http',
        url: 'https://example.invalid/mcp',
        enabled: false,
        disabled: true,
        status: 'disabled',
        broken: false,
        configPath: '/home/u/.codex/config.toml',
      },
      // Active stdio + active http -> genuine transportMismatch=true
      {
        name: 'drift',
        source: 'Claude Code',
        harnessId: 'claude',
        transport: 'stdio',
        command: process.execPath,
        enabled: true,
        disabled: false,
        status: 'ok',
        broken: false,
        configPath: '/home/u/.claude.json',
      },
      {
        name: 'drift',
        source: 'Codex CLI',
        harnessId: 'codex',
        transport: 'http',
        url: 'https://example.invalid/drift',
        enabled: true,
        disabled: false,
        status: 'ok',
        broken: false,
        configPath: '/home/u/.codex/config.toml',
      },
    ],
    ['claude', 'codex']
  );

  const dbGroup = groups.find((g) => g.canonicalName === 'db');
  assert.deepEqual(dbGroup.transports, ['stdio', 'http']);
  assert.equal(dbGroup.transportMismatch, false);
  assert.equal(dbGroup.status, 'ok');

  const state = {
    ecosystem: { mcpGroups: groups, mcpServers: [] },
    ecosystemGroupedMcp: true,
    tabFilter: { ecosystem: 'all' },
  };
  const rows = getEcosystemItems(state);
  const dbRow = rows.find((r) => r.name === 'db');
  const driftRow = rows.find((r) => r.name === 'drift');

  assert.ok(dbRow);
  assert.equal(dbRow.transportMismatch, false);
  assert.equal(dbRow.hasIssue, false);
  assert.equal(dbRow.issueReason, null);

  assert.ok(driftRow);
  assert.equal(driftRow.transportMismatch, true);
  assert.equal(driftRow.hasIssue, true);
  assert.equal(driftRow.issueReason, 'transport mismatch');

  // Issues section includes only `drift`, NOT `db`
  const issueRows = getEcosystemItems({ ...state, tabFilter: { ecosystem: 'issues' } });
  assert.deepEqual(
    issueRows.map((r) => r.name),
    ['drift']
  );

  // Master & Inspector panels do NOT render mismatch for `db`, and DO render mismatch for `drift`
  const mcpPanel = stripAnsi(
    buildEcosystemMasterPanel({ ...state, tabFilter: { ecosystem: 'mcp' } }, 96, 16).join('\n')
  );
  const dbLine = mcpPanel.split(/\r?\n/).find((l) => l.includes('db'));
  const driftLine = mcpPanel.split(/\r?\n/).find((l) => l.includes('drift'));
  assert.ok(dbLine && !dbLine.includes('mismatch'), `db must not show mismatch: ${dbLine}`);
  assert.ok(dbLine.includes(`${icons.check}claude`), `active claude peer should show check marker: ${dbLine}`);
  assert.ok(dbLine.includes(`${icons.avail}codex`), `disabled codex peer should show disabled marker: ${dbLine}`);
  assert.ok(driftLine && driftLine.includes('mismatch'), `drift should show mismatch: ${driftLine}`);

  // Compact matrix (<22 cell harnesses column, e.g. 54-col panel) also marks disabled peers visibly under NO_COLOR
  const compactPanel = stripAnsi(
    buildEcosystemMasterPanel({ ...state, tabFilter: { ecosystem: 'mcp' } }, 54, 16).join('\n')
  );
  const compactDbLine = compactPanel.split(/\r?\n/).find((l) => l.includes('db'));
  assert.ok(compactDbLine && compactDbLine.includes(`${icons.avail}codex`), `compact matrix must mark disabled codex peer: ${compactDbLine}`);

  const dbInspector = stripAnsi(buildEcosystemInspectorPanel(state, dbRow, 56, 24).join('\n'));
  assert.equal(dbInspector.includes('(mismatch)'), false, `db inspector must not warn mismatch:\n${dbInspector}`);
  assert.ok(dbInspector.includes('disabled'), `db inspector should label disabled Codex peer:\n${dbInspector}`);
});

test('#110 item 5: flat MCP row keys include projectPath so global and project overrides in ~/.claude.json have distinct TUI identities', () => {
  const { root, homeDir, cwd } = makeTempSandbox('hm-110-mcp-keys-');
  try {
    const projA = path.join(root, 'projects', 'app-alpha');
    const projB = path.join(root, 'projects', 'app-beta');
    fs.mkdirSync(projA, { recursive: true });
    fs.mkdirSync(projB, { recursive: true });

    const claudeCfgPath = path.join(homeDir, '.claude.json');
    writeFileEnsure(
      claudeCfgPath,
      JSON.stringify({
        mcpServers: {
          github: { command: process.execPath, args: ['--global'] },
        },
        projects: {
          [projA]: {
            mcpServers: {
              github: { command: process.execPath, args: ['--alpha'] },
            },
          },
          [projB]: {
            mcpServers: {
              github: { command: process.execPath, args: ['--beta'] },
            },
          },
        },
      })
    );

    const eco = scanEcosystem({ homeDir, cwd });
    const flatState = {
      ecosystem: eco,
      ecosystemGroupedMcp: false,
      tabFilter: { ecosystem: 'mcp' },
      tabSort: { ecosystem: 'name' },
    };
    const flatRows = getEcosystemItems(flatState).filter((r) => r.kind === 'mcp' && r.name === 'github');
    assert.equal(flatRows.length, 3, `Expected 3 flat github MCP rows (global + 2 projects), got ${flatRows.length}`);

    const keys = flatRows.map((r) => r.key);
    assert.equal(new Set(keys).size, 3, `Flat MCP row keys collided: ${JSON.stringify(keys)}`);

    const alphaRow = flatRows.find((r) => r.mcp?.projectPath === projA);
    const betaRow = flatRows.find((r) => r.mcp?.projectPath === projB);
    const globalRow = flatRows.find((r) => !r.mcp?.projectPath);
    assert.ok(globalRow && alphaRow && betaRow);
    assert.ok(alphaRow.key.includes(projA), `Expected alpha key to include projectPath: ${alphaRow.key}`);
    assert.ok(betaRow.key.includes(projB), `Expected beta key to include projectPath: ${betaRow.key}`);
    assert.equal(globalRow.key.includes(projA) || globalRow.key.includes(projB), false);

    // Search query matches projectPath and Inspector shows Project field
    const filteredAlpha = getEcosystemItems({ ...flatState, filter: 'app-alpha' });
    assert.equal(filteredAlpha.length, 1);
    assert.equal(filteredAlpha[0].key, alphaRow.key);

    const inspectorW = Math.max(64, projA.length + 24);
    const alphaInspector = stripAnsi(buildEcosystemInspectorPanel(flatState, alphaRow, inspectorW, 24).join('\n'));
    assert.ok(alphaInspector.includes('Project'), `Inspector should display Project field:\n${alphaInspector}`);
    assert.ok(alphaInspector.includes(projA), `Inspector should include full project path:\n${alphaInspector}`);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
