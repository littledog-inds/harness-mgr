import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { expandTsconfigPattern, typecheckedFiles } from '../helpers/typecheck-coverage.js';
import { measureSource } from '../../scripts/lib/size-ratchet.mjs';

import * as liveProbes from '../../src/live-probes.js';
import * as probesIndex from '../../src/probes/index.js';
import {
  parseCodexUntrustedProjects,
  parseTomlMcpServersFull,
  parseYamlMcpServersFull,
} from '../../src/probes/mcp-parsers.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..', '..');

// Public surface of src/live-probes.js before the #868 split (15 exports).
const EXPECTED_LIVE_PROBE_EXPORTS = [
  'MAX_CLAUDE_JSON_READ_BYTES',
  'MCP_PROTOCOL_VERSION',
  'buildSafeMcpChildEnv',
  'collectLiveMcpTargets',
  'createJsonRpcStreamParser',
  'estimateMcpContextTokens',
  'expandExplicitEnvRefs',
  'extractJwtExpiryMs',
  'filterMcpTools',
  'isNonWorkspaceCwd',
  'probeHttpMcpServer',
  'probeMcpServersLive',
  'probeStdioMcpServer',
  'probeTier1AuthHealth',
  'runDoctorLiveProbes',
];

const PROBE_SUBMODULE_HOME = {
  MAX_CLAUDE_JSON_READ_BYTES: 'constants.js',
  MCP_PROTOCOL_VERSION: 'constants.js',
  estimateMcpContextTokens: 'shared.js',
  filterMcpTools: 'shared.js',
  isNonWorkspaceCwd: 'shared.js',
  buildSafeMcpChildEnv: 'env.js',
  expandExplicitEnvRefs: 'env.js',
  createJsonRpcStreamParser: 'jsonrpc.js',
  collectLiveMcpTargets: 'mcp-targets.js',
  probeStdioMcpServer: 'mcp-stdio.js',
  probeHttpMcpServer: 'mcp-http.js',
  extractJwtExpiryMs: 'auth.js',
  probeTier1AuthHealth: 'auth.js',
  probeMcpServersLive: 'index.js',
  runDoctorLiveProbes: 'index.js',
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

test('#868: src/live-probes.js is a thin facade preserving the exact 15-export surface', async () => {
  assert.deepEqual(Object.keys(liveProbes).sort(), [...EXPECTED_LIVE_PROBE_EXPORTS].sort());
  assert.deepEqual(Object.keys(probesIndex).sort(), [...EXPECTED_LIVE_PROBE_EXPORTS].sort());
  assert.equal('TIER1_HARNESS_IDS' in liveProbes, false, 'pruned dead export stays removed');

  const facadeSrc = readRel('src/live-probes.js');
  assert.doesNotMatch(facadeSrc, /^(?:export\s+)?(?:async\s+)?function\s/m, 'facade must not define functions');
  assert.doesNotMatch(facadeSrc, /^(?:export\s+)?(?:const|let|var)\s/m, 'facade must not define bindings');
  assert.ok(measureSource(facadeSrc).lines <= 100, 'facade stays thin');

  for (const [name, file] of Object.entries(PROBE_SUBMODULE_HOME)) {
    const mod = await import(`../../src/probes/${file}`);
    assert.ok(name in mod, `src/probes/${file} must export ${name}`);
    assert.strictEqual(liveProbes[name], mod[name], `liveProbes.${name} must be the src/probes/${file} implementation`);
  }
});

test('#868: every src/probes/ module and src/live-probes.js stays <= 1000 LOC (functions <= 200 LOC) with zero circular imports', () => {
  const submodules = listJs('src/probes');
  assert.ok(submodules.length >= 6, 'live probes are split into focused submodules');
  const allFiles = ['src/live-probes.js', ...submodules];

  for (const rel of allFiles) {
    const metrics = measureSource(readRel(rel));
    assert.ok(metrics.lines <= 1000, `${rel} has ${metrics.lines} lines (cap 1000)`);
    for (const fn of metrics.functions) {
      assert.ok(fn.lines <= 200, `${rel}::${fn.name} has ${fn.lines} lines (cap 200)`);
    }
  }

  assert.deepEqual(findImportCycles(allFiles), []);
});

test('#868: jsconfig.typecheck.json covers all probe modules and .size-ratchet.json has zero probe offenders', () => {
  const tcConfig = JSON.parse(readRel('jsconfig.typecheck.json'));
  const checked = typecheckedFiles(REPO_ROOT, tcConfig);
  for (const rel of ['src/live-probes.js', ...listJs('src/probes')]) {
    assert.ok(checked.has(rel), `jsconfig.typecheck.json must include ${rel}`);
  }
  for (const rel of tcConfig.include) {
    assert.ok(expandTsconfigPattern(REPO_ROOT, rel).length > 0, `jsconfig.typecheck.json includes missing file ${rel}`);
  }

  const ratchet = JSON.parse(readRel('.size-ratchet.json'));
  const probeFileEntries = Object.keys(ratchet.files).filter((k) => k === 'src/live-probes.js' || k.startsWith('src/probes/'));
  const probeFnEntries = Object.keys(ratchet.functions).filter((k) => k.startsWith('src/live-probes.js::') || k.startsWith('src/probes/'));
  assert.deepEqual(probeFileEntries, [], 'no probe file should exceed the 1000-LOC size ratchet');
  assert.deepEqual(probeFnEntries, [], 'no probe function should exceed the 200-LOC size ratchet');
});

test('#868: cross-platform path, env expansion, tool filter, and parser edge cases remain intact', () => {
  const fakeHome = path.join(os.tmpdir(), 'hm-868-fake-home');
  const fakeParent = path.dirname(fakeHome);
  const fakeProject = path.join(fakeHome, 'src', 'demo-project');

  assert.equal(liveProbes.isNonWorkspaceCwd('', fakeHome), true);
  assert.equal(liveProbes.isNonWorkspaceCwd(null, fakeHome), true);
  assert.equal(liveProbes.isNonWorkspaceCwd('/', fakeHome), true);
  assert.equal(liveProbes.isNonWorkspaceCwd('C:\\', fakeHome), true);
  assert.equal(liveProbes.isNonWorkspaceCwd('\\\\server\\share\\repo', fakeHome), true);
  assert.equal(liveProbes.isNonWorkspaceCwd('\\\\wsl$\\Ubuntu\\home\\dev', fakeHome), true);
  assert.equal(liveProbes.isNonWorkspaceCwd(fakeHome, fakeHome), true);
  assert.equal(liveProbes.isNonWorkspaceCwd(fakeParent, fakeHome), true);
  assert.equal(liveProbes.isNonWorkspaceCwd(fakeProject, fakeHome), false);

  // Single-pass env expansion + prototype-pollution guards
  assert.equal(
    liveProbes.expandExplicitEnvRefs('{env:A}-${B:-fallback}-${__proto__}', { A: '${B}', B: 'ok' }),
    '${B}-ok-${__proto__}'
  );
  assert.equal(liveProbes.expandExplicitEnvRefs('${EMPTY:-def}', { EMPTY: '' }), 'def');

  // Safe child env strips ambient secrets and workspace-local PATH entries
  const safeEnv = liveProbes.buildSafeMcpChildEnv(
    {
      PATH: `${fakeProject}${path.delimiter}${path.join(fakeHome, 'bin')}${path.delimiter}./relbin`,
      OPENAI_API_KEY: 'sk-should-not-leak',
      NODE_V8_COVERAGE: '/tmp/cov',
      CUSTOM_ALLOWED: 'yes',
    },
    { EXPLICIT_VAL: '${CUSTOM_ALLOWED}' },
    ['CUSTOM_ALLOWED', '__proto__'],
    { stripWorkspacePath: true, cwd: fakeProject, homeDir: fakeHome }
  );
  assert.equal('OPENAI_API_KEY' in safeEnv, false);
  assert.equal('NODE_V8_COVERAGE' in safeEnv, false);
  assert.equal(safeEnv.CUSTOM_ALLOWED, 'yes');
  assert.equal(safeEnv.EXPLICIT_VAL, 'yes');
  assert.equal(safeEnv.PATH, path.join(fakeHome, 'bin'));

  // Tool filters + token estimation
  const tools = [{ name: 'read_file' }, { name: 'write_file' }, { name: 'delete_file' }];
  const filtered = liveProbes.filterMcpTools(tools, {
    includeTools: ['read_file(path)', 'write_file'],
    excludeTools: ['write_file'],
  });
  assert.deepEqual(filtered, [{ name: 'read_file' }]);
  assert.ok(liveProbes.estimateMcpContextTokens(filtered) > 0);
  assert.equal(liveProbes.estimateMcpContextTokens([]), 0);

  // JWT expiry extraction
  const expSec = 1_900_000_000;
  const jwt = [
    Buffer.from(JSON.stringify({ alg: 'RS256' })).toString('base64url'),
    Buffer.from(JSON.stringify({ exp: expSec, sub: 'redacted-subject' })).toString('base64url'),
    'signature_part_1234',
  ].join('.');
  assert.equal(liveProbes.extractJwtExpiryMs(jwt), expSec * 1000);
  assert.equal(liveProbes.extractJwtExpiryMs('not-a-jwt'), null);

  // TOML + YAML parsers handle multiline strings, inline tables, and untrusted projects
  const tomlSample = [
    'developer_instructions = """',
    '[mcp_servers.fake_in_docs]',
    'command = "evil"',
    '"""',
    '[mcp_servers.real_srv]',
    'command = "node"',
    'args = ["server.js"]',
    'env = { FOO = "bar" }',
    'env_http_headers = { "X-Api-Key" = "MY_KEY" }',
    'bearer_token_env_var = "MY_TOK"',
    '[projects."/tmp/untrusted-repo"]',
    'trust_level = "untrusted"',
  ].join('\n');
  const parsedToml = parseTomlMcpServersFull(tomlSample, '/tmp/config.toml');
  assert.equal(parsedToml.length, 1);
  assert.equal(parsedToml[0].name, 'real_srv');
  assert.deepEqual(parsedToml[0].args, ['server.js']);
  assert.deepEqual(parsedToml[0].env, { FOO: 'bar' });
  assert.equal(parsedToml[0].bearerTokenEnvVar, 'MY_TOK');
  const untrusted = parseCodexUntrustedProjects(tomlSample, fakeHome);
  assert.ok(untrusted.size >= 1);

  const yamlSample = [
    'mcp_servers:',
    '  hermes_srv:',
    '    command: node',
    '    args:',
    '    - "--port"',
    '    - "8080"',
    '    env:',
    '      MODE: prod',
  ].join('\n');
  const parsedYaml = parseYamlMcpServersFull(yamlSample, '/tmp/config.yaml');
  assert.equal(parsedYaml.length, 1);
  assert.deepEqual(parsedYaml[0].args, ['--port', '8080']);
  assert.deepEqual(parsedYaml[0].env, { MODE: 'prod' });

  // Stream parser edge cases: truncated Content-Length frame on flush
  const errors = [];
  const parser = liveProbes.createJsonRpcStreamParser(() => {}, (reason) => errors.push(reason));
  parser.push('Content-Length: 99\r\n\r\n{"jsonrpc":"2.0"');
  parser.flush();
  assert.deepEqual(errors, ['Truncated Content-Length frame']);

  // Caller-supplied server normalization preserves workspace scoping
  const targets = liveProbes.collectLiveMcpTargets({
    servers: [{ name: 'local-srv', command: 'node', args: ['a.js'], cwd: '.' }],
    homeDir: fakeHome,
    cwd: fakeProject,
  });
  assert.equal(targets.length, 1);
  assert.equal(targets[0].workspaceScoped, true);
  assert.equal(targets[0].scope, 'workspace');
});
