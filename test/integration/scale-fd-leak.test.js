import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { PassThrough } from 'node:stream';

import { scanEcosystemAsync } from '../../src/ecosystem.js';
import { createBackupSnapshot, listBackupSnapshotsAsync } from '../../src/backup.js';
import { runStdioMcpServer } from '../../src/mcp-server.js';
import { boundList } from '../../src/mcp-server-tools.js';
import { DIAGNOSTIC_BYTES } from '../../src/mcp-diagnostics.js';
import { runProjectDoctorAudit } from '../../src/project-audit.js';
import { rmTemp } from '../helpers/rm-temp.js';

const TRACKED_RESOURCE_TYPES = Object.freeze([
  'FSReqCallback',
  'FileHandle',
  'PipeWrap',
  'PipeServerWrap',
  'PipeSocketWrap',
  'TCPServerWrap',
  'TCPSocketWrap',
  'TCPWrap',
  'Socket',
  'UDPWrap',
  'ChildProcess',
  'ProcessWrap',
  'Timeout',
  'Immediate',
  'Worker',
  'MessagePort',
  'TTYWrap',
  'StatWatcher',
  'FSEvent',
]);

const TRACKED_PROCESS_EVENTS = Object.freeze([
  'SIGINT',
  'SIGTERM',
  'SIGHUP',
  'exit',
  'beforeExit',
  'uncaughtException',
  'unhandledRejection',
  'warning',
]);

function snapshotActiveResources() {
  const counts = Object.fromEntries(TRACKED_RESOURCE_TYPES.map((k) => [k, 0]));
  if (typeof process.getActiveResourcesInfo !== 'function') return counts;
  for (const name of process.getActiveResourcesInfo()) {
    if (Object.hasOwn(counts, name)) counts[name] += 1;
  }
  return counts;
}

function snapshotProcessListeners() {
  return Object.fromEntries(TRACKED_PROCESS_EVENTS.map((ev) => [ev, process.listenerCount(ev)]));
}

function countOpenPosixFds() {
  if (process.platform === 'win32') return null;
  for (const dir of ['/proc/self/fd', '/dev/fd']) {
    try {
      return fs.readdirSync(dir).length;
    } catch {
      // Try next platform fd directory.
    }
  }
  return null;
}

// With fewer than 20 samples, nearest-rank p95 is the maximum. A single
// Windows runner stall then fails the budget even when all other cycles pass.
const CYCLES = 20;

function p95(values) {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.max(0, Math.ceil(0.95 * sorted.length) - 1)];
}

test('#656: scale p95 tolerates one slow cycle but catches two', () => {
  const samples = Array(CYCLES).fill(100);
  samples[0] = 11308;
  assert.equal(p95(samples), 100);
  samples[1] = 11000;
  assert.equal(p95(samples), 11000);
});

/**
 * Create a combined large-scale sandbox fixture:
 * - 110 skills (70 global ~/.agents/skills, 25 ~/.claude/skills, 15 workspace .claude/skills)
 * - 55 MCP servers (20 Claude, 15 Codex TOML, 10 Cursor, 10 workspace .mcp.json)
 * - 55 rules files (global + workspace CLAUDE/AGENTS/GEMINI + 50 modular rules)
 * - 32 CAS backup snapshots in an isolated backup store
 */
function buildLargeScaleFixture(t) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'hm-scale-656-')));
  t.after(() => rmTemp(root));

  const homeDir = path.join(root, 'home');
  const workspace = path.join(root, 'workspace');
  const configDir = path.join(homeDir, '.config', 'harness-mgr');
  const storeDir = path.join(root, 'backups');

  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(workspace, { recursive: true });
  fs.mkdirSync(configDir, { recursive: true });

  // 1) 110 skills
  const writeSkill = (baseDir, idx, scopeTag) => {
    const slug = `scale-skill-${scopeTag}-${String(idx).padStart(3, '0')}`;
    const dir = path.join(baseDir, slug);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'SKILL.md'),
      [
        '---',
        `name: ${slug}`,
        `description: Deterministic scale test skill #${idx} (${scopeTag})`,
        `version: 1.${idx % 10}.0`,
        'author: scale-fixture',
        '---',
        `# ${slug}`,
        '',
        'Instructions body for scale testing.',
      ].join('\n'),
      'utf8'
    );
  };
  const agentsSkillsDir = path.join(homeDir, '.agents', 'skills');
  const claudeSkillsDir = path.join(homeDir, '.claude', 'skills');
  const wsSkillsDir = path.join(workspace, '.claude', 'skills');
  for (let i = 1; i <= 70; i++) writeSkill(agentsSkillsDir, i, 'agents');
  for (let i = 1; i <= 25; i++) writeSkill(claudeSkillsDir, i, 'claude');
  for (let i = 1; i <= 15; i++) writeSkill(wsSkillsDir, i, 'ws');

  // 2) 55 MCP servers across 4 configs
  const makeMcpMap = (prefix, count) => {
    const servers = {};
    for (let i = 1; i <= count; i++) {
      servers[`${prefix}-mcp-${String(i).padStart(2, '0')}`] = {
        command: 'node',
        args: ['-e', `console.log(${i})`],
      };
    }
    return servers;
  };
  fs.writeFileSync(
    path.join(homeDir, '.claude.json'),
    JSON.stringify({ mcpServers: makeMcpMap('claude', 20) }, null, 2),
    'utf8'
  );
  fs.mkdirSync(path.join(homeDir, '.codex'), { recursive: true });
  const codexToml = [];
  for (let i = 1; i <= 15; i++) {
    codexToml.push(`[mcp_servers.codex-mcp-${String(i).padStart(2, '0')}]`);
    codexToml.push('command = "node"');
    codexToml.push(`args = ["-e", "console.log(${i})"]`);
    codexToml.push('');
  }
  fs.writeFileSync(path.join(homeDir, '.codex', 'config.toml'), codexToml.join('\n'), 'utf8');
  fs.mkdirSync(path.join(homeDir, '.cursor'), { recursive: true });
  fs.writeFileSync(
    path.join(homeDir, '.cursor', 'mcp.json'),
    JSON.stringify({ mcpServers: makeMcpMap('cursor', 10) }, null, 2),
    'utf8'
  );
  fs.mkdirSync(path.join(homeDir, '.gemini'), { recursive: true });
  fs.writeFileSync(
    path.join(homeDir, '.gemini', 'settings.json'),
    JSON.stringify({ mcpServers: makeMcpMap('gemini', 10) }, null, 2),
    'utf8'
  );
  fs.writeFileSync(
    path.join(workspace, '.mcp.json'),
    JSON.stringify({ mcpServers: makeMcpMap('ws', 10) }, null, 2),
    'utf8'
  );

  // 3) 60 rules files across global + workspace roots (.cursor/rules/*.mdc + .clinerules/*.md + root files)
  fs.mkdirSync(path.join(workspace, '.cursor', 'rules'), { recursive: true });
  fs.mkdirSync(path.join(workspace, '.clinerules'), { recursive: true });
  fs.writeFileSync(path.join(homeDir, '.claude', 'CLAUDE.md'), '# Global Claude Rules\nKeep changes small.\n', 'utf8');
  fs.writeFileSync(path.join(homeDir, '.codex', 'AGENTS.md'), '# Global Codex Rules\nUse tests.\n', 'utf8');
  fs.writeFileSync(path.join(workspace, 'CLAUDE.md'), '# Workspace Claude Rules\nRun lint.\n', 'utf8');
  fs.writeFileSync(path.join(workspace, 'AGENTS.md'), '# Workspace Agents Rules\nVerify builds.\n', 'utf8');
  fs.writeFileSync(path.join(workspace, 'GEMINI.md'), '# Workspace Gemini Rules\nStay concise.\n', 'utf8');
  for (let i = 1; i <= 30; i++) {
    fs.writeFileSync(
      path.join(workspace, '.cursor', 'rules', `ws-cursor-rule-${String(i).padStart(2, '0')}.mdc`),
      `---\ndescription: Cursor rule ${i}\n---\nRule body ${i}.\n`,
      'utf8'
    );
  }
  for (let i = 1; i <= 25; i++) {
    fs.writeFileSync(
      path.join(workspace, '.clinerules', `ws-cline-rule-${String(i).padStart(2, '0')}.md`),
      `# Cline Rule ${i}\nGuideline ${i}.\n`,
      'utf8'
    );
  }

  // 4) 32 backup snapshots in isolated store
  const sampleCfg = path.join(homeDir, '.claude', 'settings.json');
  for (let i = 1; i <= 32; i++) {
    fs.writeFileSync(sampleCfg, JSON.stringify({ revision: i, theme: 'default' }) + '\n', 'utf8');
    const created = createBackupSnapshot({
      backupDir: storeDir,
      homeDir,
      configDir,
      targets: [sampleCfg],
      trigger: 'manual',
      note: `scale-snap-${String(i).padStart(2, '0')}`,
      maxSnapshots: 50,
    });
    assert.equal(created.ok, true, `backup snapshot #${i} must succeed: ${created.error || ''}`);
  }

  return { root, homeDir, workspace, configDir, storeDir };
}

async function runStdioMcpCycle({ homeDir, workspace, storeDir }) {
  const input = new PassThrough();
  const output = new PassThrough();
  const stderr = new PassThrough();
  const chunks = [];
  output.on('data', (chunk) => chunks.push(Buffer.from(chunk)));

  const toolHandlers = {
    hm_skills: async (args, ctx) => {
      const eco = await scanEcosystemAsync({
        homeDir,
        cwd: args.cwd || workspace,
        skipCacheWrite: true,
        probeLspVersions: false,
        pathEnv: '',
        signal: ctx.signal,
      });
      // Match the collection names the server trims to fit the diagnostic byte limit.
      const { items: skills, ...counts } = boundList(eco.skills, args.limit);
      return { query: null, ...counts, matchedCount: counts.totalCount, skills };
    },
    hm_mcp_list: async (args, ctx) => {
      const eco = await scanEcosystemAsync({
        homeDir,
        cwd: args.cwd || workspace,
        skipCacheWrite: true,
        probeLspVersions: false,
        pathEnv: '',
        signal: ctx.signal,
      });
      const { items: mcpServers, ...counts } = boundList(eco.mcpServers, args.limit);
      return { grouped: false, ...counts, matchedCount: counts.totalCount, mcpServers };
    },
    hm_backups_list: async () => {
      const listed = await listBackupSnapshotsAsync({ backupDir: storeDir });
      return { ok: listed.ok, totalCount: listed.snapshots.length };
    },
  };

  const running = runStdioMcpServer({ input, output, stderr, homeDir, toolHandlers, framing: 'newline' });
  const send = (obj) => input.write(`${JSON.stringify(obj)}\n`);
  send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {} } });
  send({ jsonrpc: '2.0', method: 'notifications/initialized' });
  send({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'hm_skills', arguments: { cwd: workspace, limit: 150 } } });
  send({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'hm_mcp_list', arguments: { cwd: workspace, limit: 100 } } });
  send({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'hm_backups_list', arguments: {} } });
  input.end();
  await running;

  const lines = Buffer.concat(chunks).toString('utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
  assert.equal(lines.length, 4);
  for (const msg of lines) {
    assert.equal(msg.error, undefined, `unexpected JSON-RPC error: ${JSON.stringify(msg)}`);
    if (msg.result.isError) assert.fail(msg.result.content[0].text);
  }
  const byId = new Map(lines.map((msg) => [msg.id, msg]));
  const skillsBody = JSON.parse(byId.get(2).result.content[0].text);
  const mcpsBody = JSON.parse(byId.get(3).result.content[0].text);
  const backupsBody = JSON.parse(byId.get(4).result.content[0].text);
  for (const [id, body, rows] of [[2, skillsBody, skillsBody.skills], [3, mcpsBody, mcpsBody.mcpServers]]) {
    assert.ok(Buffer.byteLength(JSON.stringify(byId.get(id))) <= DIAGNOSTIC_BYTES);
    assert.ok(rows.length > 0);
    assert.equal(body.returnedCount, rows.length);
    assert.equal(body.truncated, rows.length < body.totalCount);
  }
  assert.ok(skillsBody.totalCount >= 100, `expected >=100 skills, got ${skillsBody.totalCount}`);
  assert.ok(mcpsBody.totalCount >= 50, `expected >=50 MCPs, got ${mcpsBody.totalCount}`);
  assert.ok(backupsBody.totalCount >= 30, `expected >=30 backups, got ${backupsBody.totalCount}`);
}

test('#656: combined large-scale fixture (100+ skills, 50+ MCPs, 50+ rules, 30+ backups) meets latency budgets and leaks zero FDs, handles, or listeners', async (t) => {
  const fixture = buildLargeScaleFixture(t);

  // Verify scale counts on the real scanners first (also acts as warmup for lazy imports/JIT).
  const warmEco = await scanEcosystemAsync({
    homeDir: fixture.homeDir,
    cwd: fixture.workspace,
    skipCacheWrite: true,
    probeLspVersions: false,
    pathEnv: '',
  });
  const warmBackups = await listBackupSnapshotsAsync({ backupDir: fixture.storeDir });
  const warmAudit = await runProjectDoctorAudit({ cwd: fixture.workspace });
  await runStdioMcpCycle(fixture);

  assert.ok(warmEco.skills.length >= 100, `expected >= 100 skills, got ${warmEco.skills.length}`);
  assert.ok(warmEco.mcpServers.length >= 50, `expected >= 50 MCP servers, got ${warmEco.mcpServers.length}`);
  assert.ok(warmEco.rules.length >= 50, `expected >= 50 rules files, got ${warmEco.rules.length}`);
  assert.ok(warmBackups.ok && warmBackups.snapshots.length >= 30, `expected >= 30 backups, got ${warmBackups.snapshots?.length}`);
  assert.ok(warmAudit && Array.isArray(warmAudit.items));

  // Let warmup worker threads / timers settle before taking the leak baseline.
  await new Promise((r) => setTimeout(r, 50));

  // Positive control: prove snapshotActiveResources detects live Timers, child ProcessWraps,
  // and real Node TCP server/socket handles (`TCPServerWrap` / `TCPSocketWrap`).
  const controlBefore = snapshotActiveResources();
  const probeTimer = setTimeout(() => {}, 60_000);
  const probeChild = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], {
    shell: false,
    windowsHide: true,
    stdio: 'ignore',
  });
  const probeChildClosed = new Promise((resolve) => {
    probeChild.once('close', resolve);
    probeChild.once('error', resolve);
  });
  let probeServer = null;
  let probeSocket = null;
  let probeServerReady = false;
  let probeSocketReady = false;
  try {
    probeServer = net.createServer();
    try {
      await new Promise((resolve, reject) => {
        probeServer.once('error', reject);
        probeServer.listen(0, '127.0.0.1', resolve);
      });
      probeServerReady = true;
      const addr = probeServer.address();
      if (addr && typeof addr === 'object') {
        probeSocket = net.connect(addr.port, '127.0.0.1');
        await new Promise((resolve, reject) => {
          probeSocket.once('error', reject);
          probeSocket.once('connect', resolve);
        });
        probeSocketReady = true;
      }
    } catch (err) {
      if (err?.code !== 'EPERM' && err?.code !== 'EACCES') throw err;
    }

    const controlDuring = snapshotActiveResources();
    assert.ok(
      controlDuring.Timeout > controlBefore.Timeout,
      `positive control must detect active Timeout handle: before=${controlBefore.Timeout}, during=${controlDuring.Timeout}`
    );
    assert.ok(
      controlDuring.ProcessWrap + controlDuring.ChildProcess > controlBefore.ProcessWrap + controlBefore.ChildProcess,
      'positive control must detect active child process handle (ProcessWrap/ChildProcess)'
    );
    if (probeServerReady) {
      assert.ok(
        controlDuring.TCPServerWrap > controlBefore.TCPServerWrap,
        `positive control must detect active TCPServerWrap: before=${controlBefore.TCPServerWrap}, during=${controlDuring.TCPServerWrap}`
      );
    }
    if (probeSocketReady) {
      assert.ok(
        controlDuring.TCPSocketWrap > controlBefore.TCPSocketWrap,
        `positive control must detect active TCPSocketWrap: before=${controlBefore.TCPSocketWrap}, during=${controlDuring.TCPSocketWrap}`
      );
    }
  } finally {
    clearTimeout(probeTimer);
    if (probeSocket) probeSocket.destroy();
    if (probeServer && probeServer.listening) {
      await new Promise((resolve) => probeServer.close(resolve));
    }
    if (probeChild.exitCode === null && probeChild.signalCode === null) {
      probeChild.kill('SIGKILL');
    }
    await probeChildClosed;
  }
  await new Promise((r) => setTimeout(r, 20));

  const baselineResources = snapshotActiveResources();
  const baselineListeners = snapshotProcessListeners();
  const baselineFds = countOpenPosixFds();

  const ecoLatencies = [];
  const backupLatencies = [];
  const mcpLatencies = [];

  for (let i = 0; i < CYCLES; i++) {
    const t0 = performance.now();
    const eco = await scanEcosystemAsync({
      homeDir: fixture.homeDir,
      cwd: fixture.workspace,
      skipCacheWrite: true,
      probeLspVersions: false,
      pathEnv: '',
    });
    ecoLatencies.push(performance.now() - t0);
    assert.ok(eco.skills.length >= 100);
    assert.ok(eco.mcpServers.length >= 50);
    assert.ok(eco.rules.length >= 50);

    const t1 = performance.now();
    const backups = await listBackupSnapshotsAsync({ backupDir: fixture.storeDir });
    backupLatencies.push(performance.now() - t1);
    assert.ok(backups.ok && backups.snapshots.length >= 30);

    const t2 = performance.now();
    await runStdioMcpCycle(fixture);
    mcpLatencies.push(performance.now() - t2);
  }

  // Allow exited Worker threads and closed streams to finalize cleanly.
  await new Promise((r) => setTimeout(r, 100));

  // 1) Latency budgets (generous enough for loaded CI/Windows runners, tight enough to catch regressions).
  const ecoBudgetMs = Number(process.env.HM_SCALE_ECO_BUDGET_MS) || 8000;
  const backupBudgetMs = Number(process.env.HM_SCALE_BACKUP_BUDGET_MS) || 3000;
  const mcpBudgetMs = Number(process.env.HM_SCALE_MCP_BUDGET_MS) || 10000;

  assert.ok(
    p95(ecoLatencies) <= ecoBudgetMs,
    `scanEcosystemAsync p95 ${p95(ecoLatencies).toFixed(1)}ms exceeded budget ${ecoBudgetMs}ms`
  );
  assert.ok(
    p95(backupLatencies) <= backupBudgetMs,
    `listBackupSnapshotsAsync p95 ${p95(backupLatencies).toFixed(1)}ms exceeded budget ${backupBudgetMs}ms`
  );
  assert.ok(
    p95(mcpLatencies) <= mcpBudgetMs,
    `MCP stdio cycle p95 ${p95(mcpLatencies).toFixed(1)}ms exceeded budget ${mcpBudgetMs}ms`
  );

  // 2) Zero process.getActiveResourcesInfo() handle leaks across all tracked handle types.
  const afterResources = snapshotActiveResources();
  for (const kind of TRACKED_RESOURCE_TYPES) {
    assert.ok(
      afterResources[kind] <= baselineResources[kind],
      `active resource leak detected for ${kind}: before=${baselineResources[kind]}, after=${afterResources[kind]}`
    );
  }

  // 3) Zero process event listener leaks.
  const afterListeners = snapshotProcessListeners();
  for (const ev of TRACKED_PROCESS_EVENTS) {
    assert.equal(
      afterListeners[ev],
      baselineListeners[ev],
      `process listener leak detected on "${ev}": before=${baselineListeners[ev]}, after=${afterListeners[ev]}`
    );
  }

  // 4) POSIX open FD count must not grow across repeated cycles.
  const afterFds = countOpenPosixFds();
  if (baselineFds !== null && afterFds !== null) {
    assert.ok(
      afterFds <= baselineFds,
      `open FD leak detected across ${CYCLES} cycles: before=${baselineFds}, after=${afterFds}`
    );
  }
});
