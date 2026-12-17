// #477: live stdio MCP E2E gate wiring plus `hm_discover` payload / latency reductions.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createDefaultToolHandlers, createMcpServer, projectDiscoverRecord } from '../../src/mcp-server.js';
import { getKnownInstallDirs } from '../../src/scanner.js';
import { buildDiscoverCatalog } from '../../src/discover.js';
import { loadBundledRegistry } from '../../src/registry.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const read = (...p) => fs.readFileSync(path.join(REPO_ROOT, ...p), 'utf8').replace(/\r\n/g, '\n');

test('#477: discover records drop empty values and redundant installers but keep contract fields', () => {
  const out = projectDiscoverRecord({
    id: 'a',
    name: 'A',
    discoverKind: 'cli',
    installed: false,
    stars: 0,
    installedVersion: null,
    velocityLabel: '',
    latestSource: null,
    worksWith: null,
    platforms: null,
    defaultInstall: { label: 'npm i a', cmd: 'npm' },
    install: { label: 'npm i a', cmd: 'npm' },
    installWin: { label: 'winget a', cmd: 'winget' },
    installMac: { label: 'brew a', cmd: 'brew' },
  });
  assert.deepEqual(out, {
    id: 'a',
    name: 'A',
    discoverKind: 'cli',
    installed: false,
    stars: 0,
    worksWith: null,
    platforms: null,
    defaultInstall: { label: 'npm i a', cmd: 'npm' },
  });
  const noDefault = projectDiscoverRecord({ id: 'b', defaultInstall: null, install: { label: 'x', cmd: 'brew' } });
  assert.deepEqual(noDefault.install, { label: 'x', cmd: 'brew' }, 'the only installer is never dropped');
});

test('#477: every bundled catalog record keeps its identity and nullable contract fields', () => {
  const registry = loadBundledRegistry();
  const items = buildDiscoverCatalog({ harnesses: [], desktopInfo: { apps: [], installed: [] }, ecosystem: {} }, { registry });
  assert.ok(items.length > 20);
  for (const raw of items) {
    const it = projectDiscoverRecord(raw);
    assert.ok(it.id && typeof it.name === 'string' && it.discoverKind);
    // MCP items report "no restriction" as `null` (unlike `hm discover --json`, `worksWith` may be null).
    for (const key of ['platforms', 'worksWith']) {
      assert.ok(key in it, `${it.id}.${key} is kept`);
    }
    for (const [key, val] of Object.entries(it)) {
      if (key !== 'platforms' && key !== 'worksWith') assert.ok(val !== null && val !== '', `${it.id}.${key}`);
    }
    if (it.defaultInstall) assert.equal('installWin' in it || 'installMac' in it || 'install' in it, false, it.id);
  }
});

test('#477: tool results serialize compactly and match structuredContent', async () => {
  const server = createMcpServer({ toolHandlers: { hm_ps: async () => ({ available: true, activeProcesses: [{ pid: 1 }] }) } });
  const send = (msg) => server.handleMessage(msg);
  await send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } });
  const res = await send({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'hm_ps', arguments: {} } });
  assert.equal(res.result.content[0].text, JSON.stringify(res.result.structuredContent));
});

test('#477: hm_discover runs the ecosystem scan only when the filter can return MCPs, skills, or LSPs', async () => {
  const scans = [];
  const modules = {
    scanner: { scanHostHarnesses: async () => ({ harnesses: [] }) },
    desktop: { scanDesktopApps: async () => ({ apps: [], installed: [] }) },
    ecosystem: {
      scanEcosystemAsync: async () => {
        scans.push(1);
        return {};
      },
    },
    ecosystemShared: await import('../../src/ecosystem/shared.js'),
    registry: { getActiveRegistry: () => ({}) },
    discover: { buildDiscoverCatalog: () => [], applyDiscoverCategoryLimit: (i) => i, filterDiscoverBySkillCategory: (i) => i },
  };
  const handlers = createDefaultToolHandlers({ loadModule: async (key) => modules[key], loadConfig: () => ({}) });
  for (const [kind, expected] of [['cli', 0], ['apps', 0], ['utils', 0], ['mcp', 1], ['skills', 1], ['lsp', 1], ['new', 1], ['all', 1]]) {
    scans.length = 0;
    await handlers.hm_discover({ kind }, { signal: null });
    assert.equal(scans.length, expected, kind);
  }
});

test('#477: macOS never probes the Linuxbrew prefix under the autofs-backed /home', () => {
  const linuxbrew = '/home/linuxbrew/.linuxbrew/bin';
  assert.equal(getKnownInstallDirs(null, { platform: 'darwin', homeDir: '/Users/x' }).includes(linuxbrew), false);
  assert.equal(getKnownInstallDirs(null, { platform: 'linux', homeDir: '/home/x' }).includes(linuxbrew), true);
});

test('#477, #777: test:e2e:mcp is declared, documented, and wired into nightly QA and the release gate', () => {
  assert.equal(JSON.parse(read('package.json')).scripts['test:e2e:mcp'], 'node ./scripts/e2e-mcp-smoke.mjs');
  for (const file of [['.github', 'workflows', 'nightly-qa.yml'], ['.github', 'workflows', 'release.yml']]) {
    assert.ok(read(...file).includes('run: npm run test:e2e:mcp\n'), file.join('/'));
  }
  assert.ok(read('docs', 'ci.md').includes('npm run test:e2e:mcp'));
});
