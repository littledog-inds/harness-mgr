#!/usr/bin/env node
// Run the real handlers, projections, redactor and JSON-RPC encoder against a fixed inventory.
// Never scan the caller's home or consult the network.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createMcpServer, formatJsonRpcFrame } from '../src/mcp-server.js';
import { auditMcpRegistrations } from '../src/mcp-registration-health.js';
import { applyDiscoverCategoryLimit } from '../src/discover.js';

const cases = {
  hm_status: [2048, { installedOnly: true, fields: ['id', 'installedVersion', 'updateStatus'] }],
  hm_doctor: [3072, { minSeverity: 'warn' }],
  hm_ecosystem: [3072, {}],
  hm_skills: [2048, {}],
  hm_mcp_list: [2048, {}],
  hm_discover: [2048, { fields: ['id', 'name'], limit: 10 }],
  hm_doctor_plan: [2048, {}],
  hm_doctor_explain: [4096, { kind: 'config-syntax', subrule: 'jsonc' }],
  hm_mcp_health: [2048, {}],
};

export function fixtureDeps(home, overrides = {}) {
  const harnesses = Array.from({ length: 10 }, (_, i) => ({
    id: i === 0 ? 'claude' : 'cli-' + i, name: 'Fixture ' + i, installed: i < 6,
    installedVersion: '1.0.0', latestVersion: '2.0.0', cachedCheckedAt: 1700000000000,
    updateStatus: i % 2 ? 'up-to-date' : 'outdated', description: 'Sample '.repeat(50),
  }));
  const items = [{ kind: 'hook-crlf', severity: 'warn', harness: 'claude', title: 'Normalize hook' }];
  const eco = {
    skills: [{ id: 'sample', scopes: ['claude'], duplicateStatus: 'identical' }],
    mcpServers: [{ name: 'sample', harnessId: 'claude', status: 'disabled', disabled: true }],
  };
  const modules = {
    ecosystemShared: { isRemoteOrWslUncPath: () => false, resolveLocalPathSafe: () => ({ ok: true, path: home, isDirectory: true }) },
    scanner: { scanHostHarnesses: async () => ({ harnesses }), scanLeftoverArtifacts: () => [] },
    versions: { hydrateHarnessesFromVersionCache() {} },
    ecosystem: { scanEcosystemAsync: async () => eco },
    utilities: { getInstalledUtilitiesAsync: async () => [], checkUtilityLatestVersions() {} },
    registry: { getActiveRegistry: () => ({}) },
    doctorWorker: { runDoctorDiagnosticsAsync: async () => ({ items }) },
    doctor: {},
    doctorFixers: { planDoctorFixes: () => ({ tier1: [{ ...items[0], crlfCount: 2, status: 'planned', fixTier: 'safe-auto' }] }) },
    registrationHealth: { auditMcpRegistrations: () => auditMcpRegistrations({ home }) },
    discover: { buildDiscoverCatalog: () => harnesses.map(h => ({ ...h, discoverKind: 'cli' })), applyDiscoverCategoryLimit },
    ...overrides,
  };
  return { loadConfig: () => ({ detectDesktopApps: false }), getCwd: () => home,
    loadModule: async key => {
      assert.ok(Object.hasOwn(modules, key), 'Unexpected module ' + key);
      return modules[key];
    } };
}

export async function measurePayloads() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-wire-'));
  try {
    fs.writeFileSync(path.join(home, '.claude.json'), '{"mcpServers":{"sample":{"disabled":true}}}', { flag: 'wx', mode: 0o600 });
    const server = createMcpServer({ session: null, homeDir: home, handlerDeps: fixtureDeps(home) });
    const sizes = {};
    for (const [name, [budget, args]] of Object.entries(cases)) {
      const res = await server.handleMessage({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } });
      assert.equal(res.result?.isError, false, name);
      const data = res.result.structuredContent;
      if (name !== 'hm_doctor_explain') assert.ok(data.returnedCount > 0 && !data.truncated, name);
      if (name === 'hm_status') assert.equal(data.harnesses.length, 6);
      sizes[name] = Buffer.byteLength(formatJsonRpcFrame(res));
      assert.ok(sizes[name] < budget, name + ': ' + sizes[name] + ' bytes, expected < ' + budget);
    }
    return sizes;
  } finally {
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5 });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  console.log(JSON.stringify(await measurePayloads(), null, 2));
}
