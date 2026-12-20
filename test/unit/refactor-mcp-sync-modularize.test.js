import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expandTsconfigPattern, typecheckedFiles } from '../helpers/typecheck-coverage.js';
import { measureSource } from '../../scripts/lib/size-ratchet.mjs';

import * as mcpSync from '../../src/sync/mcp-sync.js';
import * as syncIndex from '../../src/sync/index.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..', '..');

// Exact public surface of src/sync/mcp-sync.js before the #869 split (21 exports).
const EXPECTED_MCP_SYNC_EXPORTS = [
  'DEFAULT_MCP_SOURCES',
  'MCP_SYNC_TARGETS',
  'VALID_MCP_TARGET_IDS',
  'extractCanonicalServersFromJson',
  'extractEnvVarName',
  'inspectMcpServerForSecrets',
  'isSafeEnvVarRef',
  'isSecretKeyName',
  'missingMcpSyncSpec',
  'normalizeMcpServerDef',
  'parseCodexTomlMcpServers',
  'parseCodexTomlMcpServersDetailed',
  'parseServersFromTarget',
  'readProjectMcpSource',
  'renderMcpTargetContent',
  'resolveMcpSyncTargets',
  'roundTripServerThroughTarget',
  'serializeCodexMcpServerBlock',
  'syncMcpConfigs',
  'updateCodexConfigToml',
  'validateMcpServerDef',
];

const MCP_SUBMODULE_HOME = {
  DEFAULT_MCP_SOURCES: 'targets.js',
  MCP_SYNC_TARGETS: 'targets.js',
  VALID_MCP_TARGET_IDS: 'targets.js',
  resolveMcpSyncTargets: 'targets.js',
  extractEnvVarName: 'secrets.js',
  isSafeEnvVarRef: 'secrets.js',
  isSecretKeyName: 'secrets.js',
  inspectMcpServerForSecrets: 'secrets.js',
  normalizeMcpServerDef: 'normalize.js',
  validateMcpServerDef: 'normalize.js',
  extractCanonicalServersFromJson: 'normalize.js',
  parseCodexTomlMcpServers: 'toml-parser.js',
  parseCodexTomlMcpServersDetailed: 'toml-parser.js',
  serializeCodexMcpServerBlock: 'toml-writer.js',
  updateCodexConfigToml: 'toml-writer.js',
  renderMcpTargetContent: 'render.js',
  parseServersFromTarget: 'render.js',
  roundTripServerThroughTarget: 'render.js',
  readProjectMcpSource: 'doctor.js',
  missingMcpSyncSpec: 'doctor.js',
  syncMcpConfigs: 'sync.js',
};

function listJs(relDir) {
  return fs
    .readdirSync(path.join(REPO_ROOT, relDir))
    .filter((name) => name.endsWith('.js'))
    .sort()
    .map((name) => `${relDir}/${name}`);
}

function readRel(rel) {
  return fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');
}

function findImportCycles(files) {
  const fileSet = new Set(files);
  const graph = new Map();
  for (const rel of files) {
    const abs = path.join(REPO_ROOT, rel);
    const deps = new Set();
    const re = /(?:import|export)\s+[^'"]*?from\s+['"](\.[^'"]+)['"]/g;
    let m;
    while ((m = re.exec(readRel(rel))) !== null) {
      const target = path.relative(REPO_ROOT, path.resolve(path.dirname(abs), m[1])).replace(/\\/g, '/');
      if (fileSet.has(target)) deps.add(target);
    }
    graph.set(rel, [...deps]);
  }
  const visiting = new Set();
  const visited = new Set();
  const cycles = [];
  const dfs = (node, stack) => {
    visiting.add(node);
    for (const dep of graph.get(node) || []) {
      if (visiting.has(dep)) cycles.push([...stack, dep].join(' -> '));
      else if (!visited.has(dep)) dfs(dep, [...stack, dep]);
    }
    visiting.delete(node);
    visited.add(node);
  };
  for (const rel of files) if (!visited.has(rel)) dfs(rel, [rel]);
  return cycles;
}

test('#869: src/sync/mcp-sync.js is a thin facade preserving all 21 pre-split exports', async () => {
  assert.deepEqual(Object.keys(mcpSync).sort(), [...EXPECTED_MCP_SYNC_EXPORTS].sort());

  const facadeSrc = readRel('src/sync/mcp-sync.js');
  assert.doesNotMatch(facadeSrc, /^(?:export\s+)?(?:async\s+)?function\s/m, 'facade must not define functions');
  assert.doesNotMatch(facadeSrc, /^(?:export\s+)?(?:const|let|var)\s/m, 'facade must not define bindings');
  assert.ok(measureSource(facadeSrc).lines <= 100, 'facade stays thin');

  for (const [name, file] of Object.entries(MCP_SUBMODULE_HOME)) {
    const mod = await import(`../../src/sync/mcp/${file}`);
    assert.ok(name in mod, `src/sync/mcp/${file} must export ${name}`);
    assert.strictEqual(mcpSync[name], mod[name], `mcpSync.${name} must be the src/sync/mcp/${file} implementation`);
  }

  // Barrel re-exports through src/sync/index.js stay identical references too.
  for (const name of EXPECTED_MCP_SYNC_EXPORTS) {
    if (name in syncIndex) {
      assert.strictEqual(syncIndex[name], mcpSync[name], `src/sync/index.js.${name} must match mcp-sync.js`);
    }
  }
});

test('#869: every module under src/sync/mcp/ and src/sync/mcp-sync.js is <= 1,000 LOC (functions <= 200 LOC) with zero circular imports', () => {
  const submodules = listJs('src/sync/mcp');
  assert.ok(submodules.length >= 8, `expected cohesive submodules under src/sync/mcp/, got ${submodules.length}`);

  const checkedFiles = ['src/sync/mcp-sync.js', ...submodules];
  for (const rel of checkedFiles) {
    const metrics = measureSource(readRel(rel));
    assert.ok(metrics.lines <= 1000, `${rel} has ${metrics.lines} lines (cap 1000)`);
    for (const fn of metrics.functions) {
      assert.ok(fn.lines <= 200, `${rel}::${fn.name} has ${fn.lines} lines (cap 200)`);
    }
  }

  const graphFiles = ['src/sync/index.js', 'src/sync/mcp-sync.js', ...submodules];
  assert.deepEqual(findImportCycles(graphFiles), [], 'src/sync/mcp module graph must have zero circular imports');
});

test('#869: .size-ratchet.json has no entry for mcp-sync.js or src/sync/mcp/* and typecheck covers all submodules', () => {
  const ratchet = JSON.parse(readRel('.size-ratchet.json'));
  for (const key of Object.keys(ratchet.files || {})) {
    assert.ok(
      key !== 'src/sync/mcp-sync.js' && !key.startsWith('src/sync/mcp/'),
      `.size-ratchet.json must not baseline ${key}`
    );
  }
  for (const key of Object.keys(ratchet.functions || {})) {
    assert.ok(
      !key.startsWith('src/sync/mcp-sync.js::') && !key.startsWith('src/sync/mcp/'),
      `.size-ratchet.json must not baseline function ${key}`
    );
  }

  const tcConfig = JSON.parse(readRel('jsconfig.typecheck.json'));
  const checked = typecheckedFiles(REPO_ROOT, tcConfig);
  for (const rel of ['src/sync/mcp-sync.js', ...listJs('src/sync/mcp')]) {
    assert.ok(checked.has(rel), `jsconfig.typecheck.json must include ${rel}`);
  }
  for (const pat of tcConfig.include) {
    assert.ok(expandTsconfigPattern(REPO_ROOT, pat).length > 0, `jsconfig.typecheck.json pattern matched no files: ${pat}`);
  }
});

test('#869: modularized secrets, normalization, TOML CRLF/BOM, and cross-target sync preserve edge-case behavior', async () => {
  // Malformed percent-encoding in URL query parameter still flags plaintext secret cleanly.
  const badPct = mcpSync.inspectMcpServerForSecrets('bad-pct', {
    url: 'https://api.example.com/mcp?api_key=%E0%A4%A',
  });
  assert.equal(badPct.safe, false);
  assert.equal(badPct.findings[0].field, 'url');

  // Validated env placeholder inside query param remains safe while malformed secret param is flagged.
  const safeRef = mcpSync.inspectMcpServerForSecrets('safe-ref', {
    url: 'https://api.example.com/mcp?api_key=${MY_API_KEY}',
  });
  assert.equal(safeRef.safe, true);

  // CRLF + UTF-8 BOM Codex TOML parses identically across Windows/POSIX line endings.
  const crlfToml = '\uFEFF[mcp_servers.demo]\r\ncommand = "npx"\r\nargs = ["-y", "demo-mcp"]\r\nenv_vars = ["DEMO_TOKEN"]\r\n';
  const parsedToml = mcpSync.parseCodexTomlMcpServersDetailed(crlfToml);
  assert.deepEqual(parsedToml.errors, []);
  assert.equal(parsedToml.servers.length, 1);
  assert.equal(parsedToml.servers[0].name, 'demo');
  assert.deepEqual(parsedToml.servers[0].env, { DEMO_TOKEN: '${DEMO_TOKEN}' });

  // End-to-end sync + missingRequirement overload through facade.
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-869-mcp-'));
  const cfgDir = path.join(tmpDir, 'cfg');
  const projDir = path.join(tmpDir, 'proj');
  fs.mkdirSync(projDir, { recursive: true });
  fs.writeFileSync(
    path.join(projDir, 'hm.mcp.json'),
    JSON.stringify({
      mcpServers: {
        demo: {
          command: 'npx',
          args: ['-y', 'demo-mcp'],
          env: { DEMO_TOKEN: '${DEMO_TOKEN}' },
        },
      },
    }, null, 2),
    'utf8'
  );
  try {
    const dryRes = await mcpSync.syncMcpConfigs({
      projectRoot: projDir,
      configDir: cfgDir,
      dryRun: true,
    });
    assert.equal(dryRes.ok, true);
    assert.deepEqual(dryRes.syncedServers, ['demo']);
    assert.equal(dryRes.operations.length, mcpSync.MCP_SYNC_TARGETS.length);

    const spec = await mcpSync.syncMcpConfigs({
      projectRoot: projDir,
      missingRequirement: { name: 'demo', scope: 'project', harnesses: ['codex'] },
    });
    assert.ok(spec);
    assert.equal(spec.targetId, 'codex');
    assert.match(spec.transform(''), /\[mcp_servers\.demo\]/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
