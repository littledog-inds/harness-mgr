// Issue #653: frozen cross-release contract baselines for CLI --json schemas,
// MCP tool input/output schemas, and programmatic ESM API semver compatibility.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { CLI_JSON_OUTPUT_SCHEMAS, validateValueAgainstJsonSchema } from '../../src/cli-json-schemas.js';
import { validateCliJsonPayload } from '../../src/json-contracts.js';
import { MCP_TOOL_OUTPUT_SCHEMAS } from '../../src/mcp-server-tools.js';
import { cmdWsl } from '../../src/cli/status.js';
import { classifyChangedFiles } from '../../scripts/ci-changes.mjs';
import { runDocsCheckCli } from '../../scripts/docs-check.mjs';
import {
  SNAPSHOT_SCHEMA_VERSION,
  buildContractSnapshot,
  checkContractBaselines,
  checkLiveSchemaConsistency,
  compareApiTypes,
  compareContractSnapshots,
  compareJsonSchemaCompatibility,
  compareSemver,
  loadContractBaselines,
  parseSemver,
  parseTypeExpr,
  formatCanonicalType,
  resolveExportEntryTarget,
  resolveExportTypesTarget,
  stripSchemaProse,
  stringifyCanonicalJson,
} from '../../scripts/lib/contract-baselines.mjs';
import { REPO_ROOT, HM_BIN } from '../helpers/cli-runner.js';
import { rmTemp } from '../helpers/rm-temp.js';

const CHECK_SCRIPT = path.join(REPO_ROOT, 'scripts', 'check-contracts.mjs');
const BASELINES_DIR = path.join(REPO_ROOT, 'scripts', 'contracts');
const FROZEN_V2_15_0_PATH = path.join(BASELINES_DIR, 'v2.15.0.json');

const clone = (v) => structuredClone(v);

function buildMinimalPath() {
  const dirs = [path.dirname(process.execPath)];
  if (process.platform === 'win32') {
    const sysRoot = process.env.SystemRoot || 'C:\\Windows';
    dirs.push(path.join(sysRoot, 'System32'));
  } else {
    dirs.push('/usr/bin', '/bin');
  }
  return [...new Set(dirs.filter(Boolean))].join(path.delimiter);
}

function createOfflineSandbox(prefix = 'hm-contracts-653-') {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const home = path.join(tmp, 'home');
  const xdgConfig = path.join(tmp, 'xdg-config');
  const xdgCache = path.join(tmp, 'xdg-cache');
  const appdata = path.join(tmp, 'appdata');
  const localappdata = path.join(tmp, 'localappdata');
  const work = path.join(tmp, 'work');
  const backupDir = path.join(tmp, 'backups');

  for (const d of [home, xdgConfig, xdgCache, appdata, localappdata, work, backupDir]) {
    fs.mkdirSync(d, { recursive: true });
  }
  const configDir =
    process.platform === 'win32'
      ? path.join(localappdata, 'harness-mgr')
      : path.join(xdgConfig, 'harness-mgr');
  const cacheDir =
    process.platform === 'win32'
      ? path.join(localappdata, 'harness-mgr')
      : path.join(xdgCache, 'harness-mgr');
  fs.mkdirSync(configDir, { recursive: true });
  fs.mkdirSync(cacheDir, { recursive: true });
  fs.writeFileSync(
    path.join(configDir, 'config.json'),
    JSON.stringify({ detectDesktopApps: false, offlineMode: true, registryUrl: 'https://127.0.0.1:1/catalog/registry.json' }, null, 2),
    'utf8'
  );
  fs.writeFileSync(path.join(work, 'CLAUDE.md'), '# Project Rules\n', 'utf8');
  fs.writeFileSync(
    path.join(work, '.mcp.json'),
    JSON.stringify({ mcpServers: { demo: { command: 'node', args: ['-v'] } } }, null, 2),
    'utf8'
  );
  const stubPath = path.join(tmp, 'offline-stub.mjs');
  fs.writeFileSync(
    stubPath,
    "globalThis.fetch = async (input) => { throw new Error('offline stub blocked: ' + String(input?.url ?? input)); };\n",
    'utf8'
  );

  const env = {
    PATH: buildMinimalPath(),
    HOME: home,
    USERPROFILE: home,
    XDG_CONFIG_HOME: xdgConfig,
    XDG_CACHE_HOME: xdgCache,
    APPDATA: appdata,
    LOCALAPPDATA: localappdata,
    HM_CONFIG_DIR: configDir,
    HM_CACHE_DIR: cacheDir,
    HM_BACKUP_DIR: backupDir,
    HM_OFFLINE: '1',
    HM_NO_WELCOME: '1',
    HM_DISABLE_HOST_DISCOVERY: '1',
    NO_COLOR: '1',
    CI: '1',
  };
  if (process.platform === 'win32' && process.env.SystemRoot) env.SystemRoot = process.env.SystemRoot;

  return {
    tmp,
    home,
    work,
    configDir,
    backupDir,
    stubUrl: pathToFileURL(stubPath).href,
    env,
    cleanup() {
      rmTemp(tmp);
    },
  };
}

// ── 1. Committed baseline & live consistency ────────────────────────────────

test('#653: committed v2.15.0 frozen baseline exists, validates, and matches HEAD compatibility', async () => {
  assert.ok(fs.existsSync(FROZEN_V2_15_0_PATH), 'scripts/contracts/v2.15.0.json must exist');

  const loaded = loadContractBaselines(BASELINES_DIR);
  assert.equal(loaded.ok, true, loaded.errors.join('; '));
  assert.ok(loaded.baselines.some((b) => b.file === 'v2.15.0.json'));

  const v215 = loaded.baselines.find((b) => b.file === 'v2.15.0.json').snapshot;
  assert.equal(v215.snapshotSchemaVersion, SNAPSHOT_SCHEMA_VERSION);
  assert.equal(v215.version, '2.15.0');
  assert.equal(v215.major, 2);
  assert.ok(Object.keys(v215.cliJson.commands).length >= 18);
  assert.equal(Object.keys(v215.mcpTools.tools).length, 14);
  assert.ok(Object.keys(v215.esmApi.modules['src/api.js']).length >= 18);

  const consistency = await checkLiveSchemaConsistency(REPO_ROOT);
  assert.equal(consistency.ok, true, consistency.errors.join('; '));

  const report = await checkContractBaselines({ repoRoot: REPO_ROOT });
  assert.equal(report.ok, true, JSON.stringify(report.results.flatMap((r) => r.breaking)));
  assert.equal(report.breakingCount, 0);
  // Scope historical v2.15.0 additive assertions to the v2 release line so a future v3 major bump does not break this test.
  if (report.currentMajor === 2) {
    assert.ok(report.checkedCount >= 1);
    assert.equal(report.previewCount, 1);
    assert.equal(report.results.find((r) => r.file === 'v3.0.0.json')?.currentVersion, '3.0.0');
    const explicit = await checkContractBaselines({ repoRoot: REPO_ROOT, versionOverride: report.currentVersion });
    assert.equal(explicit.ok, false, 'explicit v2 target must reject a future major');
    const custom = await checkContractBaselines({ repoRoot: REPO_ROOT, baselinesDir: BASELINES_DIR });
    assert.equal(custom.ok, false, 'explicit baseline directories must reject a future major');
    const additivePaths = report.results.flatMap((r) => r.additive.map((a) => a.path));
    assert.ok(additivePaths.includes('cliJson.setup'));
    assert.ok(additivePaths.includes('cliJson.backup.variants.verify'));
    assert.ok(additivePaths.includes('cliJson.doctor.variants.audit-fixes'));
    assert.ok(additivePaths.some((p) => p.includes('saveConfig') && p.endsWith('.backupId')));
  }
});

test('#1426: v3 checks the frozen CLI, MCP and ESM contracts and skips v2', async () => {
  const report = await checkContractBaselines({ repoRoot: REPO_ROOT, versionOverride: '3.0.0' });
  assert.equal(report.ok, true, JSON.stringify(report.results.flatMap((r) => r.breaking)));
  assert.equal(report.previewCount, 0);
  assert.equal(report.results.find((r) => r.file === 'v2.15.0.json')?.skipped, true);
  assert.equal(report.results.find((r) => r.file === 'v3.0.0.json')?.skipped, false);
  if (report.results.length === 2) assert.equal(report.checkedCount, 1);
  const v3 = loadContractBaselines(BASELINES_DIR).baselines.find((b) => b.file === 'v3.0.0.json').snapshot;
  // Before the package bump, catch additions that a compatibility check would allow.
  const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
  if (parseSemver(pkg.version)?.major === 2) {
    assert.equal(stringifyCanonicalJson(v3), stringifyCanonicalJson(report.current), 'Refresh the v3.0.0 snapshot before release');
  }
  const broken = clone(report.current);
  delete broken.cliJson.commands.setup;
  delete broken.mcpTools.tools.hm_doctor_plan;
  delete broken.esmApi.modules['src/api.js'].scanStatus;
  const result = compareContractSnapshots(v3, broken);
  assert.deepEqual(new Set(result.breaking.map((b) => b.surface)), new Set(['cliJson', 'mcpTools', 'esmApi']));
});

test('#653: CLI and CI integration wiring (package.json, ci.yml, ci-changes.mjs)', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
  assert.deepEqual(pkg.dependencies, {});
  assert.ok(pkg.scripts['api:check'].includes('check-contracts.mjs'), 'api:check must invoke check-contracts.mjs');
  assert.equal(pkg.scripts['contracts:check'], 'node ./scripts/check-contracts.mjs');
  assert.equal(pkg.scripts['contracts:freeze'], 'node ./scripts/check-contracts.mjs --freeze');
  assert.ok(!pkg.files.includes('scripts'), 'scripts/ baselines must not be packed into npm tarball');

  const ciYml = fs.readFileSync(path.join(REPO_ROOT, '.github', 'workflows', 'ci.yml'), 'utf8');
  assert.match(ciYml, /run:\s*npm run docs:check/);
  const result = runDocsCheckCli([], {
    skipTests: true,
    runner: (cmd, args) => {
      if (args[0] !== CHECK_SCRIPT) return { status: 0 };
      assert.equal(cmd, process.execPath);
      assert.deepEqual(args, [CHECK_SCRIPT]);
      return { status: 1, stderr: 'breaking contract change' };
    },
  });
  assert.equal(result.exitCode, 1);
  assert.match(result.stderr, /contracts:check FAILED:\s+- breaking contract change/);

  const classified = classifyChangedFiles([
    'scripts/check-contracts.mjs',
    'scripts/lib/contract-baselines.mjs',
    'scripts/contracts/v2.15.0.json',
  ]);
  assert.equal(classified.fail_closed, false);
  assert.equal(classified.code_or_scripts, true);
  assert.equal(classified.hostile_env_relevant, false);
});

// ── 2. CLI --json semver compatibility rules ────────────────────────────────

test('#653: CLI --json breaking changes fail while additive changes pass within a major version', async () => {
  const base = await buildContractSnapshot({ repoRoot: REPO_ROOT, versionOverride: '2.15.0' });

  // Additive changes pass
  const additive = clone(base);
  additive.version = '2.16.0';
  additive.cliJson.commands.status.aliases.push('st');
  additive.cliJson.commands.status.variants.default.properties.newMetric = { type: 'integer', minimum: 0 };
  additive.cliJson.commands.status.variants.summary = {
    type: 'object',
    required: ['schemaVersion', 'count'],
    properties: { schemaVersion: { type: 'integer', const: 1 }, count: { type: 'integer' } },
  };
  additive.cliJson.commands.doctor.variants.project.properties.gitRoot = { type: 'string' }; // narrow string|null -> string
  additive.cliJson.commands.newCmd = {
    aliases: [],
    schemaVersion: 1,
    rootType: 'object',
    versionedField: true,
    variants: { default: { type: 'object', required: ['schemaVersion'], properties: { schemaVersion: { type: 'integer', const: 1 } } } },
  };
  const addRes = compareContractSnapshots(base, additive);
  assert.equal(addRes.ok, true, JSON.stringify(addRes.breaking));
  assert.ok(addRes.additive.length >= 4);

  // Breaking cases must all fail
  const breakingMutations = [
    ['removed command', (s) => { delete s.cliJson.commands.status; }],
    ['removed alias', (s) => { s.cliJson.commands.status.aliases = []; }],
    ['bumped JSON_SCHEMA_VERSION', (s) => { s.cliJson.schemaVersion = 2; }],
    ['dropped versionedField', (s) => { s.cliJson.commands.status.versionedField = false; }],
    ['changed rootType object -> array', (s) => { s.cliJson.commands.status.rootType = 'array'; }],
    ['removed variant', (s) => { delete s.cliJson.commands.doctor.variants.project; }],
    ['removed output property', (s) => { delete s.cliJson.commands.status.variants.default.properties.harnesses; }],
    ['made required output optional', (s) => { s.cliJson.commands.status.variants.default.required = ['schemaVersion']; }],
    ['widened output type string -> string|null', (s) => { s.cliJson.commands.doctor.variants.project.properties.cwd = { type: ['string', 'null'] }; }],
    ['widened output type integer -> number', (s) => { s.cliJson.commands.doctor.variants.project.properties.exitCode = { type: 'number' }; }],
    ['changed output const literal', (s) => { s.cliJson.commands.doctor.variants.project.properties.mode = { type: 'string', const: 'repo' }; }],
    ['widened output enum', (s) => { s.cliJson.commands.doctor.variants.project.properties.failOn.enum.push('info'); }],
    ['changed nested array item property type', (s) => { s.cliJson.commands.status.variants.default.properties.harnesses.items.properties.installed = { type: 'string' }; }],
  ];

  for (const [label, mutate] of breakingMutations) {
    const mutated = clone(base);
    mutated.version = '2.16.0';
    mutate(mutated);
    const res = compareContractSnapshots(base, mutated);
    assert.equal(res.ok, false, `Expected breaking failure for: ${label}`);
    assert.ok(res.breaking.some((b) => b.surface === 'cliJson'), `Expected cliJson finding for: ${label}`);
  }
});

// ── 3. MCP tool input/output schema semver compatibility rules ──────────────

test('#653: the v2.15.0 backup retention hint correction is limited to the gated write tool', () => {
  const base = JSON.parse(fs.readFileSync(FROZEN_V2_15_0_PATH, 'utf8'));
  const current = clone(base);
  current.version = '2.16.2';
  const backup = current.mcpTools.tools.hm_backup_create;
  assert.equal(backup.annotations.destructiveHint, false);
  backup.annotations.destructiveHint = true;
  assert.equal(compareContractSnapshots(base, current).ok, true);

  backup.writeTool = false;
  assert.equal(compareContractSnapshots(base, current).ok, false);
  backup.writeTool = true;
  backup.annotations.readOnlyHint = true;
  assert.equal(compareContractSnapshots(base, current).ok, false);
  backup.annotations.readOnlyHint = false;
  delete backup.annotations.destructiveHint;
  assert.equal(compareContractSnapshots(base, current).ok, false);
  backup.annotations.destructiveHint = true;
  base.version = '2.16.0';
  assert.equal(compareContractSnapshots(base, current).ok, false);
});

test('#653: MCP tool input/output breaking changes fail while additive changes pass within a major version', async () => {
  const base = await buildContractSnapshot({ repoRoot: REPO_ROOT, versionOverride: '2.15.0' });

  // Additive changes pass (contravariant inputs, covariant outputs, prose stripped)
  const additive = clone(base);
  additive.version = '2.16.0';
  additive.mcpTools.tools.hm_skills.inputSchema.properties.includeHidden = { type: 'boolean' };
  additive.mcpTools.tools.hm_skills.inputSchema.properties.limit.maximum = 1000;
  additive.mcpTools.tools.hm_doctor_fix.inputSchema.properties.kind.enum.push('new-safe-fix');
  additive.mcpTools.tools.hm_backup_diff.inputSchema.required = []; // required -> optional input is compatible
  additive.mcpTools.tools.hm_skills.outputVariants.default.properties.cachedAt = { type: 'string' };
  additive.mcpTools.tools.hm_new_tool = {
    writeTool: false,
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    outputVariants: { default: { type: 'object', required: ['ok'], properties: { ok: { type: 'boolean' } } } },
  };
  const addRes = compareContractSnapshots(base, additive);
  assert.equal(addRes.ok, true, JSON.stringify(addRes.breaking));
  assert.ok(addRes.additive.length >= 4);

  // Prose-only schema changes normalize away cleanly
  assert.deepEqual(
    stripSchemaProse({ type: 'string', description: 'Old text', title: 'Old' }),
    stripSchemaProse({ type: 'string', description: 'New text', title: 'New' })
  );

  // Breaking cases must all fail
  const breakingMutations = [
    ['removed tool', (s) => { delete s.mcpTools.tools.hm_skills; }],
    ['read-only tool moved to writeTool', (s) => { s.mcpTools.tools.hm_skills.writeTool = true; }],
    ['readOnlyHint true -> false', (s) => { s.mcpTools.tools.hm_skills.annotations.readOnlyHint = false; }],
    ['destructiveHint false -> true', (s) => { s.mcpTools.tools.hm_skills.annotations.destructiveHint = true; }],
    ['removed input property', (s) => { delete s.mcpTools.tools.hm_skills.inputSchema.properties.limit; }],
    ['optional input became required', (s) => { s.mcpTools.tools.hm_skills.inputSchema.required = ['query']; }],
    ['new required input added', (s) => {
      s.mcpTools.tools.hm_skills.inputSchema.properties.scope = { type: 'string' };
      s.mcpTools.tools.hm_skills.inputSchema.required = ['scope'];
    }],
    ['removed input enum value', (s) => {
      s.mcpTools.tools.hm_doctor_fix.inputSchema.properties.kind.enum =
        s.mcpTools.tools.hm_doctor_fix.inputSchema.properties.kind.enum.filter((v) => v !== 'skill-override');
    }],
    ['tightened input minimum', (s) => { s.mcpTools.tools.hm_skills.inputSchema.properties.limit.minimum = 10; }],
    ['tightened input maximum', (s) => { s.mcpTools.tools.hm_skills.inputSchema.properties.limit.maximum = 50; }],
    ['tightened input minLength', (s) => { s.mcpTools.tools.hm_skills.inputSchema.properties.query.minLength = 5; }],
    ['tightened input maxLength', (s) => { s.mcpTools.tools.hm_skills.inputSchema.properties.query.maxLength = 50; }],
    ['changed input property type', (s) => { s.mcpTools.tools.hm_mcp_list.inputSchema.properties.grouped.type = 'string'; }],
    ['removed output variant', (s) => { delete s.mcpTools.tools.hm_mcp_list.outputVariants.grouped; }],
    ['removed output property', (s) => { delete s.mcpTools.tools.hm_skills.outputVariants.default.properties.truncated; }],
    ['widened output property type', (s) => { s.mcpTools.tools.hm_skills.outputVariants.default.properties.totalCount.type = 'number'; }],
    ['required output property became optional', (s) => {
      s.mcpTools.tools.hm_backup_create.outputVariants.default.required = ['ok'];
    }],
  ];

  for (const [label, mutate] of breakingMutations) {
    const mutated = clone(base);
    mutated.version = '2.16.0';
    mutate(mutated);
    const res = compareContractSnapshots(base, mutated);
    assert.equal(res.ok, false, `Expected breaking failure for: ${label}`);
    assert.ok(res.breaking.some((b) => b.surface === 'mcpTools'), `Expected mcpTools finding for: ${label}`);
  }
});

// ── 4. ESM API semver compatibility rules ───────────────────────────────────

test('#653: ESM API breaking changes fail while additive changes pass within a major version', async () => {
  const base = await buildContractSnapshot({ repoRoot: REPO_ROOT, versionOverride: '2.15.0' });

  // Additive changes pass
  const additive = clone(base);
  additive.version = '2.16.0';
  additive.esmApi.packageExports['./schemas'] = { default: './src/cli-json-schemas.js' };
  additive.esmApi.modules['src/api.js'].listSkills = {
    kind: 'function',
    async: true,
    requiredParams: 0,
    params: [{ name: 'opts', optional: true, type: 'ApiCallOptions' }],
    returns: 'Promise<ApiResult<{ skills: Record<string, any>[] }>>',
  };
  // Add optional option property & widen union literal on input
  additive.esmApi.modules['src/api.js'].runDoctor.params[0].type =
    additive.esmApi.modules['src/api.js'].runDoctor.params[0].type
      .replace('"host" | "project"', '"audit" | "host" | "project"')
      .replace('cwd?: string', 'cwd?: string; newOpt?: boolean');
  // Narrow Record<string, any> output to concrete object
  additive.esmApi.modules['src/api.js'].runDoctor.returns = 'Promise<ApiResult<{ mode: string; ok: boolean }>>';
  // Add optional second positional param to loadConfig
  additive.esmApi.modules['src/api.js'].loadConfig.params.push({ name: 'extra', optional: true, type: 'boolean' });

  const addRes = compareContractSnapshots(base, additive);
  assert.equal(addRes.ok, true, JSON.stringify(addRes.breaking));
  assert.ok(addRes.additive.length >= 4);

  // Breaking cases must all fail
  const breakingMutations = [
    ['removed package export subpath', (s) => { delete s.esmApi.packageExports['./contracts']; }],
    ['removed package export types condition', (s) => { delete s.esmApi.packageExports['.'].types; }],
    ['removed exported symbol', (s) => { delete s.esmApi.modules['src/api.js'].scanStatus; }],
    ['changed function to const', (s) => { s.esmApi.modules['src/api.js'].scanStatus = { kind: 'const', valueType: 'object' }; }],
    ['changed async function to sync', (s) => { s.esmApi.modules['src/api.js'].scanStatus.async = false; }],
    ['increased requiredParams', (s) => {
      s.esmApi.modules['src/api.js'].loadConfig.requiredParams = 1;
      s.esmApi.modules['src/api.js'].loadConfig.params[0].optional = false;
    }],
    ['added new required positional param', (s) => {
      s.esmApi.modules['src/api.js'].loadConfig.params.push({ name: 'mode', optional: false, type: 'string' });
    }],
    ['removed positional param', (s) => { s.esmApi.modules['src/api.js'].saveConfig.params.pop(); }],
    ['removed option key from opts', (s) => {
      s.esmApi.modules['src/api.js'].loadConfig.params[0].type = '{ readOnly?: boolean } & ApiCallOptions';
    }],
    ['added required option key to opts', (s) => {
      s.esmApi.modules['src/api.js'].loadConfig.params[0].type = '{ configDir?: string; readOnly?: boolean; strictMode: boolean } & ApiCallOptions';
    }],
    ['narrowed option union literal', (s) => {
      s.esmApi.modules['src/api.js'].runDoctor.params[0].type =
        s.esmApi.modules['src/api.js'].runDoctor.params[0].type.replace('"host" | "project"', '"host"');
    }],
    ['removed return data property', (s) => {
      s.esmApi.modules['src/api.js'].loadConfig.returns = 'Promise<ApiResult<{ config: HmConfig }>>';
    }],
    ['widened return data property type', (s) => {
      s.esmApi.modules['src/api.js'].loadConfig.returns = 'Promise<ApiResult<{ config: HmConfig; path: null | string }>>';
    }],
    ['changed JSON_SCHEMA_VERSION constant', (s) => {
      s.esmApi.modules['src/json-contracts.js'].JSON_SCHEMA_VERSION.literalValue = 2;
    }],
  ];

  for (const [label, mutate] of breakingMutations) {
    const mutated = clone(base);
    mutated.version = '2.16.0';
    mutate(mutated);
    const res = compareContractSnapshots(base, mutated);
    assert.equal(res.ok, false, `Expected breaking failure for: ${label}`);
    assert.ok(res.breaking.some((b) => b.surface === 'esmApi'), `Expected esmApi finding for: ${label}`);
  }
});

// ── 5. Major version boundary & multi-baseline directory semantics ──────────

test('#653: major version bump skips prior-major baselines while same-major checks all previous minors', async () => {
  const baseV214 = await buildContractSnapshot({ repoRoot: REPO_ROOT, versionOverride: '2.14.0' });
  delete baseV214.cliJson.commands.shell;
  delete baseV214.cliJson.commands.setup;
  const baseV215 = await buildContractSnapshot({ repoRoot: REPO_ROOT, versionOverride: '2.15.0' });
  delete baseV215.cliJson.commands.setup;

  // Major bump v2 -> v3 allows breaking removals
  const breakingV3 = clone(baseV215);
  breakingV3.version = '3.0.0';
  breakingV3.major = 3;
  delete breakingV3.cliJson.commands.status;
  delete breakingV3.esmApi.modules['src/api.js'].scanStatus;
  const v3Res = compareContractSnapshots(baseV215, breakingV3);
  assert.equal(v3Res.ok, true);
  assert.equal(v3Res.skipped, true);
  assert.match(v3Res.skipReason, /major version bumped/i);

  // Future-major baseline fails closed against lower current major
  const futureBase = clone(baseV215);
  futureBase.version = '4.0.0';
  futureBase.major = 4;
  const futureRes = compareContractSnapshots(futureBase, baseV215);
  assert.equal(futureRes.ok, false);

  // Multi-baseline directory: breaking a v2.15.0 addition (`shell`) fails v2.15.0 even if v2.14.0 passes
  const brokenV216 = clone(baseV215);
  brokenV216.version = '2.16.0';
  delete brokenV216.cliJson.commands.shell;
  assert.equal(compareContractSnapshots(baseV214, brokenV216).ok, true);
  assert.equal(compareContractSnapshots(baseV215, brokenV216).ok, false);

  // Semver parser & canonical type parser edge cases
  assert.equal(parseSemver('2.15.0')?.major, 2);
  assert.equal(parseSemver('2.16.0-rc.1')?.prerelease, 'rc.1');
  assert.equal(parseSemver('not-semver'), null);
  const expr = 'Promise<ApiResult<{ a: string | null; b?: number[] }>>';
  assert.equal(formatCanonicalType(parseTypeExpr(expr)), 'Promise<ApiResult<{ a: null | string; b?: number[] }>>');
});

// ── 6. Live CLI --json & MCP tool outputs against frozen schemas ──────────

function liveBaselines() {
  const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
  const currentMajor = parseSemver(pkg.version)?.major;
  const loaded = loadContractBaselines(BASELINES_DIR);
  assert.ok(loaded.ok, loaded.errors.join('; '));
  const latest = loaded.baselines.findLast((b) => b.semver.major === currentMajor);
  assert.ok(latest, `Missing frozen baseline for v${currentMajor}.x`);
  if (currentMajor !== 2) return [latest.snapshot];
  const preview = loaded.baselines.find((b) => b.file === 'v3.0.0.json');
  assert.ok(preview, 'Missing v3.0.0 release baseline');
  return [latest.snapshot, preview.snapshot];
}

test('#653: live CLI --json outputs validate against frozen same-major baseline schemas', async () => {
  const baselines = liveBaselines();
  const sb = createOfflineSandbox('hm-contracts-cli-');
  try {
    // Seed a skill in the sandbox home so `hm status --json` emits a non-empty `skills` array
    // exercising the frozen `toSkillStatusRecord` fields (`name`, `installedVersion`, `source`).
    const demoSkillDir = path.join(sb.home, '.claude', 'skills', 'demo-contract-skill');
    fs.mkdirSync(demoSkillDir, { recursive: true });
    fs.writeFileSync(
      path.join(demoSkillDir, 'SKILL.md'),
      '---\nname: demo-contract-skill\ndescription: Sandbox skill for contract baseline test\nversion: 1.0.0\n---\n\n# Demo\n',
      'utf8'
    );

    const cases = [
      { cmd: 'status', variant: 'default', args: ['status', '--no-desktop', '--json'] },
      { cmd: 'doctor', variant: 'project', args: ['doctor', '--project', '--cwd', sb.work, '--json'] },
      { cmd: 'doctor', variant: 'fix', args: ['doctor', '--fix', '--dry-run', '--json'] },
      { cmd: 'discover', variant: 'list', args: ['discover', 'mcp', '--limit', '2', '--json'] },
      { cmd: 'ecosystem', variant: 'default', args: ['ecosystem', '--json'] },
      { cmd: 'mcp', variant: 'flat', args: ['mcp', '--json'] },
      { cmd: 'mcp', variant: 'grouped', args: ['mcp', '--grouped', '--json'] },
      { cmd: 'rules', variant: 'list', args: ['rules', '--cwd', sb.work, '--json'] },
      { cmd: 'rules', variant: 'budget', args: ['rules', '--budget', '--cwd', sb.work, '--json'] },
      { cmd: 'skills', variant: 'budget', args: ['skills', '--budget', '--cwd', sb.work, '--json'] },
      { cmd: 'skills', variant: 'lint', args: ['skills', 'lint', '--cwd', sb.work, '--json'] },
      { cmd: 'skills', variant: 'sync', args: ['skills', 'sync', '--all', '--dry-run', '--json'] },
      { cmd: 'backup', variant: 'list', args: ['backup', 'list', '--json'] },
      { cmd: 'ps', variant: 'default', args: ['ps', '--json'] },
      { cmd: 'config', variant: 'show', args: ['config', '--json'] },
      { cmd: 'config', variant: 'reset', args: ['config', 'reset', '--yes', '--json'] },
      { cmd: 'config', variant: 'theme-list', args: ['config', 'theme', 'list', '--json'] },
      { cmd: 'errors', variant: 'list', args: ['errors', '--json'] },
      { cmd: 'statusline', variant: 'list', args: ['statuslines', '--json'] },
      { cmd: 'shell', variant: 'list', args: ['shells', '--json'] },
      { cmd: 'error', variant: 'default', args: ['backup', 'show', '--json'], expectedExit: 2 },
    ];

    for (const tc of cases) {
      const liveSchema = CLI_JSON_OUTPUT_SCHEMAS[tc.cmd]?.variants?.[tc.variant];
      assert.ok(liveSchema, `Live CLI_JSON_OUTPUT_SCHEMAS missing ${tc.cmd}.${tc.variant}`);
      const res = spawnSync(process.execPath, ['--import', sb.stubUrl, HM_BIN, ...tc.args], {
        cwd: sb.work,
        env: sb.env,
        encoding: 'utf8',
        shell: false,
        windowsHide: true,
        timeout: 25_000,
      });
      assert.equal(res.status, tc.expectedExit ?? 0, `hm ${tc.args.join(' ')} stderr: ${res.stderr}`);
      const payload = JSON.parse(res.stdout);
      if (tc.cmd === 'status') {
        assert.ok(Array.isArray(payload.skills) && payload.skills.length >= 1, 'status --json should emit seeded skill record');
      }
      if (tc.cmd === 'skills' && tc.variant === 'sync') {
        assert.equal(validateCliJsonPayload('skills', payload).ok, true, 'validateCliJsonPayload must accept skills sync payload');
      }
      for (const frozen of baselines) {
        const frozenSchema = frozen.cliJson.commands[tc.cmd]?.variants?.[tc.variant];
        assert.ok(frozenSchema, `Frozen baseline missing schema for ${tc.cmd}.${tc.variant}`);
        const frozenCheck = validateValueAgainstJsonSchema(payload, frozenSchema, `${tc.cmd}.${tc.variant}`);
        assert.equal(frozenCheck.ok, true, `Frozen validation failed for ${tc.cmd}.${tc.variant}: ${frozenCheck.errors.join('; ')}`);
      }
      const liveCheck = validateValueAgainstJsonSchema(payload, liveSchema, `${tc.cmd}.${tc.variant}`);
      assert.equal(liveCheck.ok, true, `Live validation failed for ${tc.cmd}.${tc.variant}: ${liveCheck.errors.join('; ')}`);
    }

    // Deterministic cross-platform WSL checks via injected `deps.wsl` (never invokes host wsl.exe)
    const runWslStubbed = async (ctx, deps) => {
      const lines = [];
      const origLog = console.log;
      const prevExitCode = process.exitCode;
      process.exitCode = undefined;
      console.log = (...args) => lines.push(args.join(' '));
      try {
        await cmdWsl(ctx, deps);
        const exitCode = process.exitCode ?? 0;
        return { exitCode, payload: JSON.parse(lines.join('\n')) };
      } finally {
        console.log = origLog;
        process.exitCode = prevExitCode;
      }
    };

    const wslUnavailableList = await runWslStubbed(
      { flags: new Set(['--json']), positional: [], values: new Map() },
      {
        isWin: true,
        wsl: {
          listWslDistros: () => ({ available: false, error: 'Deterministic sandbox WSL stub', distros: [] }),
          loadWslCache: () => null,
        },
      }
    );
    assert.equal(wslUnavailableList.exitCode, 0);
    for (const frozen of baselines) {
      assert.equal(validateValueAgainstJsonSchema(wslUnavailableList.payload, frozen.cliJson.commands.wsl.variants.list, 'wsl.list').ok, true);
    }
    assert.equal(validateValueAgainstJsonSchema(wslUnavailableList.payload, CLI_JSON_OUTPUT_SCHEMAS.wsl.variants.list, 'wsl.list').ok, true);

    const wslShutdownDryRunOk = await runWslStubbed(
      { flags: new Set(['--shutdown', '--dry-run', '--json']), positional: [], values: new Map() },
      {
        isWin: true,
        resolveWslExe: () => 'C:\\Windows\\System32\\wsl.exe',
        listRunningWslDistros: () => ({ ok: true, error: null, names: ['Ubuntu'] }),
        wsl: {
          listWslDistros: () => ({ available: true, distros: [{ name: 'Ubuntu', state: 'Running', version: 2 }] }),
        },
      }
    );
    assert.equal(wslShutdownDryRunOk.exitCode, 0);
    assert.equal(wslShutdownDryRunOk.payload.action, 'shutdown');
    for (const frozen of baselines) {
      assert.equal(validateValueAgainstJsonSchema(wslShutdownDryRunOk.payload, frozen.cliJson.commands.wsl.variants.action, 'wsl.action').ok, true);
    }
    assert.equal(validateValueAgainstJsonSchema(wslShutdownDryRunOk.payload, CLI_JSON_OUTPUT_SCHEMAS.wsl.variants.action, 'wsl.action').ok, true);

    const wslShutdownDryRunUnavailable = await runWslStubbed(
      { flags: new Set(['--shutdown', '--dry-run', '--json']), positional: [], values: new Map() },
      {
        isWin: true,
        resolveWslExe: () => null,
        listRunningWslDistros: () => ({ ok: false, error: 'WSL unavailable in sandbox', names: null }),
        wsl: {
          listWslDistros: () => ({ available: false, error: 'WSL unavailable in sandbox', distros: [] }),
        },
      }
    );
    assert.equal(wslShutdownDryRunUnavailable.exitCode, 1);
    assert.equal(wslShutdownDryRunUnavailable.payload.ok, false);
    for (const frozen of baselines) {
      assert.equal(validateValueAgainstJsonSchema(wslShutdownDryRunUnavailable.payload, frozen.cliJson.commands.wsl.variants.action, 'wsl.action').ok, true);
    }
    assert.equal(validateValueAgainstJsonSchema(wslShutdownDryRunUnavailable.payload, CLI_JSON_OUTPUT_SCHEMAS.wsl.variants.action, 'wsl.action').ok, true);

    const wslStopDryRunOk = await runWslStubbed(
      { flags: new Set(['--stop', '--dry-run', '--json']), positional: ['Ubuntu'], values: new Map() },
      {
        isWin: true,
        resolveWslExe: () => 'C:\\Windows\\System32\\wsl.exe',
        listRunningWslDistros: () => ({ ok: true, error: null, names: ['Ubuntu'] }),
        wsl: {
          listWslDistros: () => ({ available: true, distros: [{ name: 'Ubuntu', state: 'Running', version: 2 }] }),
        },
      }
    );
    assert.equal(wslStopDryRunOk.exitCode, 0);
    assert.equal(wslStopDryRunOk.payload.action, 'stop');
    assert.equal(wslStopDryRunOk.payload.distro, 'Ubuntu');
    for (const frozen of baselines) {
      assert.equal(validateValueAgainstJsonSchema(wslStopDryRunOk.payload, frozen.cliJson.commands.wsl.variants.action, 'wsl.action').ok, true);
    }
    assert.equal(validateValueAgainstJsonSchema(wslStopDryRunOk.payload, CLI_JSON_OUTPUT_SCHEMAS.wsl.variants.action, 'wsl.action').ok, true);
  } finally {
    sb.cleanup();
  }
});

test('#653: live MCP tool structured outputs validate against frozen same-major baseline output schemas', () => {
  const baselines = liveBaselines();
  const sb = createOfflineSandbox('hm-contracts-mcp-');
  try {
    // Node needs the real SystemRoot for Windows crypto startup. Hide host WSL
    // in the preload, after Node starts but before either MCP server loads.
    if (process.platform === 'win32') {
      const emptySysRoot = path.join(sb.tmp, 'fake-windows');
      fs.mkdirSync(emptySysRoot);
      fs.appendFileSync(
        fileURLToPath(sb.stubUrl),
        `process.env.SystemRoot = ${JSON.stringify(emptySysRoot)};\nprocess.env.WINDIR = process.env.SystemRoot;\n`
      );
    }

    fs.writeFileSync(path.join(sb.home, '.claude.json'), JSON.stringify({
      mcpServers: { demo: { command: 'node', disabled: true }, invalid: null },
    }));
    const mcpCalls = [
      ['hm_status', 'default', { includeDesktop: false, includeUtilities: false }],
      ['hm_doctor', 'project', { project: true, cwd: sb.work }],
      ['hm_ecosystem', 'default', { section: 'mcp', cwd: sb.work }],
      ['hm_discover', 'default', { kind: 'mcp', limit: 2 }],
      ['hm_ps', 'default', {}],
      ['hm_backups_list', 'default', {}],
      ['hm_skills', 'default', { cwd: sb.work, limit: 5 }],
      ['hm_mcp_list', 'flat', { grouped: false, cwd: sb.work, limit: 5 }],
      ['hm_mcp_list', 'grouped', { grouped: true, cwd: sb.work, limit: 5 }],
      ['hm_lsp_list', 'default', { cwd: sb.work, limit: 5 }],
      ['hm_hooks', 'default', { cwd: sb.work, limit: 5 }],
      ['hm_wsl_status', 'default', {}],
      ['hm_backup_create', 'default', { note: 'contract-653' }],
      ['hm_doctor_fix', 'default', { dryRun: true, cwd: sb.work }],
    ];

    // These tools postdate v2.15.0. Keep the historical snapshot unchanged.
    const diagnostics = [
      ['hm_doctor_plan', 'default', { cwd: sb.work }],
      ['hm_doctor_explain', 'default', { kind: 'config-syntax', subrule: 'jsonc' }],
      ['hm_mcp_health', 'default', {}],
    ];
    const allCalls = [...mcpCalls, ...diagnostics];

    // Send `initialize` first, then a JSON-RPC batch array so the tool calls execute sequentially
    // inside one isolated subprocess without exceeding the server's 4-call concurrency cap.
    const stdioLines = [
      JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '1.0.0' } } }),
      JSON.stringify(
        allCalls.map(([name, _variant, args], idx) => ({
          jsonrpc: '2.0',
          id: idx + 2,
          method: 'tools/call',
          params: { name, arguments: args },
        }))
      ),
    ].join('\n') + '\n';

    const stdioRes = spawnSync(process.execPath, ['--import', sb.stubUrl, HM_BIN, 'mcp-server', '--allow-write'], {
      cwd: sb.work,
      env: sb.env,
      input: stdioLines,
      encoding: 'utf8',
      shell: false,
      windowsHide: true,
      timeout: 30_000,
    });
    assert.equal(stdioRes.status, 0, `hm mcp-server stderr: ${stdioRes.stderr}`);
    const parsedFrames = stdioRes.stdout
      .trim()
      .split(/\r?\n/)
      .filter(Boolean)
      .flatMap((line) => {
        const parsed = JSON.parse(line);
        return Array.isArray(parsed) ? parsed : [parsed];
      });
    const byId = new Map(parsedFrames.map((msg) => [msg.id, msg]));

    let createdId = null;
    for (let i = 0; i < allCalls.length; i++) {
      const [toolName, variant] = allCalls[i];
      const msg = byId.get(i + 2);
      assert.ok(msg?.result, `${toolName} missing stdio result`);
      assert.notEqual(msg.result.isError, true, `${toolName} stdio isError: ${JSON.stringify(msg.result.content)}`);
      const out = msg.result.structuredContent;
      if (toolName === 'hm_wsl_status' && process.platform === 'win32') {
        assert.equal(out.available, false);
        assert.equal(out.reason, 'wsl.exe was not found in the Windows system directory.');
      }
      if (toolName === 'hm_backup_create') createdId = out.id;
      for (const frozen of baselines) {
        const frozenSchema = frozen.mcpTools.tools[toolName]?.outputVariants?.[variant];
        if (i < mcpCalls.length || frozen.major >= 3 || frozen.mcpTools.tools[toolName]) {
          assert.ok(frozenSchema, `Frozen baseline missing MCP output schema for ${toolName}.${variant}`);
          const frozenCheck = validateValueAgainstJsonSchema(out, frozenSchema, `${toolName}.${variant}`);
          assert.equal(frozenCheck.ok, true, `Frozen MCP check failed for ${toolName}: ${frozenCheck.errors.join('; ')}`);
        }
      }
      const liveSchema = MCP_TOOL_OUTPUT_SCHEMAS[toolName]?.variants?.[variant];
      assert.ok(liveSchema, `Live MCP_TOOL_OUTPUT_SCHEMAS missing ${toolName}.${variant}`);

      const liveCheck = validateValueAgainstJsonSchema(out, liveSchema, `${toolName}.${variant}`);
      assert.equal(liveCheck.ok, true, `Live MCP check failed for ${toolName}: ${liveCheck.errors.join('; ')}`);
      if (toolName === 'hm_doctor_plan') {
        for (const change of [{ mode: 'apply' }, { applied: [{}] }, { backupId: 'unexpected' }]) {
          assert.equal(validateValueAgainstJsonSchema({ ...out, ...change }, liveSchema).ok, false);
        }
      } else if (toolName === 'hm_doctor_explain') {
        assert.equal(validateValueAgainstJsonSchema({ ...out, guidance: {} }, liveSchema).ok, false);
      } else if (toolName === 'hm_mcp_health') {
        assert.ok(out.issues.length && out.registrations.length);
        out.registrations[0].commandResolved = 'false';
        assert.equal(validateValueAgainstJsonSchema(out, liveSchema).ok, false);
      }
    }

    assert.ok(typeof createdId === 'string' && createdId.length > 0, 'hm_backup_create must return snapshot id');
    const diffLines = [
      JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '1.0.0' } } }),
      JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'hm_backup_diff', arguments: { id: createdId } } }),
    ].join('\n') + '\n';
    const diffRes = spawnSync(process.execPath, ['--import', sb.stubUrl, HM_BIN, 'mcp-server'], {
      cwd: sb.work,
      env: sb.env,
      input: diffLines,
      encoding: 'utf8',
      shell: false,
      windowsHide: true,
      timeout: 25_000,
    });
    assert.equal(diffRes.status, 0, `hm mcp-server diff stderr: ${diffRes.stderr}`);
    const diffMsg = diffRes.stdout
      .trim()
      .split(/\r?\n/)
      .filter(Boolean)
      .map((line) => JSON.parse(line))
      .find((m) => m.id === 2);
    assert.ok(diffMsg?.result && diffMsg.result.isError !== true, `hm_backup_diff failed: ${JSON.stringify(diffMsg)}`);
    for (const frozen of baselines) {
      const diffCheckFrozen = validateValueAgainstJsonSchema(
        diffMsg.result.structuredContent,
        frozen.mcpTools.tools.hm_backup_diff.outputVariants.default,
        'hm_backup_diff.default'
      );
      assert.equal(diffCheckFrozen.ok, true, `Frozen MCP check failed for hm_backup_diff: ${diffCheckFrozen.errors.join('; ')}`);
    }
    const diffCheckLive = validateValueAgainstJsonSchema(
      diffMsg.result.structuredContent,
      MCP_TOOL_OUTPUT_SCHEMAS.hm_backup_diff.variants.default,
      'hm_backup_diff.default'
    );
    assert.equal(diffCheckLive.ok, true, `Live MCP check failed for hm_backup_diff: ${diffCheckLive.errors.join('; ')}`);
  } finally {
    sb.cleanup();
  }
});

// ── 7. CLI runner exit codes, freezing, and error handling ──────────────────

test('#653: scripts/check-contracts.mjs exits 0 on compatible baselines, 1 on breaking/corrupt baselines, 2 on bad args', async () => {
  const okRun = spawnSync(process.execPath, [CHECK_SCRIPT, '--json'], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    shell: false,
    windowsHide: true,
    timeout: 20_000,
  });
  assert.equal(okRun.status, 0, okRun.stderr);
  const parsed = JSON.parse(okRun.stdout);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.breakingCount, 0);

  const badArg = spawnSync(process.execPath, [CHECK_SCRIPT, '--bogus'], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    shell: false,
    windowsHide: true,
    timeout: 15_000,
  });
  assert.equal(badArg.status, 2);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-contracts-cli-runner-'));
  try {
    // 1. Freeze a fresh v2.16.0 snapshot and verify canonical LF output passes check
    const frozenOut = path.join(tmp, 'v2.16.0.json');
    const freezeRun = spawnSync(process.execPath, [CHECK_SCRIPT, '--freeze', '--version', '2.16.0', '--out', frozenOut], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      shell: false,
      windowsHide: true,
      timeout: 20_000,
    });
    assert.equal(freezeRun.status, 0, freezeRun.stderr);
    const rawFrozen = fs.readFileSync(frozenOut, 'utf8');
    assert.equal(rawFrozen.includes('\r\n'), false, 'frozen baseline must use LF line endings');

    const checkFrozen = spawnSync(process.execPath, [CHECK_SCRIPT, '--baselines-dir', tmp, '--version', '2.16.0'], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      shell: false,
      windowsHide: true,
      timeout: 20_000,
    });
    assert.equal(checkFrozen.status, 0, checkFrozen.stderr);

    // 2. Introduce a breaking baseline expectation (removed export in HEAD) -> must exit 1
    const brokenSnap = JSON.parse(rawFrozen);
    brokenSnap.esmApi.modules['src/api.js'].removedLegacyFn = {
      kind: 'function',
      async: true,
      requiredParams: 0,
      params: [],
      returns: 'Promise<ApiResult<Record<string, any>>>',
    };
    fs.writeFileSync(frozenOut, stringifyCanonicalJson(brokenSnap), 'utf8');

    const failRun = spawnSync(process.execPath, [CHECK_SCRIPT, '--baselines-dir', tmp, '--version', '2.16.0'], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      shell: false,
      windowsHide: true,
      timeout: 20_000,
    });
    assert.equal(failRun.status, 1);
    assert.match(failRun.stderr, /removedLegacyFn/);
    assert.match(failRun.stderr, /BREAKING/);

    // 3. Same broken baseline passes under a major version bump (3.0.0)
    const majorRun = spawnSync(process.execPath, [CHECK_SCRIPT, '--baselines-dir', tmp, '--version', '3.0.0'], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      shell: false,
      windowsHide: true,
      timeout: 20_000,
    });
    assert.equal(majorRun.status, 0, majorRun.stderr);
    assert.match(majorRun.stdout, /1 prior-major skipped/);

    // 4. Empty baselines directory fails closed
    const emptyDir = path.join(tmp, 'empty');
    fs.mkdirSync(emptyDir, { recursive: true });
    const emptyRun = spawnSync(process.execPath, [CHECK_SCRIPT, '--baselines-dir', emptyDir], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      shell: false,
      windowsHide: true,
      timeout: 20_000,
    });
    assert.equal(emptyRun.status, 1);
    assert.match(emptyRun.stderr, /No frozen contract baseline files/);
  } finally {
    rmTemp(tmp);
  }
});

test('#653: CLI_JSON_OUTPUT_SCHEMAS validator enforces types, required fields, enums, consts, oneOf, sibling constraints, and Unicode code points', () => {
  assert.equal(validateValueAgainstJsonSchema({ ok: true }, { type: 'object', required: ['ok'], properties: { ok: { type: 'boolean' } } }).ok, true);
  assert.equal(validateValueAgainstJsonSchema({}, { type: 'object', required: ['ok'] }).ok, false);
  assert.equal(validateValueAgainstJsonSchema({ n: 1.5 }, { type: 'object', properties: { n: { type: 'integer' } } }).ok, false);
  assert.equal(validateValueAgainstJsonSchema({ mode: 'bad' }, { type: 'object', properties: { mode: { type: 'string', const: 'project' } } }).ok, false);
  assert.ok(CLI_JSON_OUTPUT_SCHEMAS.status.variants.default);

  // oneOf must match EXACTLY one branch (not 2) and still enforce sibling constraints
  const overlappingOneOf = { oneOf: [{ type: 'integer' }, { type: 'number' }] };
  const overlapRes = validateValueAgainstJsonSchema(1, overlappingOneOf);
  assert.equal(overlapRes.ok, false);
  assert.match(overlapRes.errors[0], /matched 2 oneOf/);

  const oneOfWithSibling = { oneOf: [{ type: 'integer' }, { type: 'string' }], minimum: 10 };
  assert.equal(validateValueAgainstJsonSchema(5, oneOfWithSibling).ok, false);
  assert.equal(validateValueAgainstJsonSchema(12, oneOfWithSibling).ok, true);

  const anyOfWithSibling = { anyOf: [{ type: 'integer' }, { type: 'number' }], minimum: 10 };
  assert.equal(validateValueAgainstJsonSchema(5, anyOfWithSibling).ok, false);
  assert.equal(validateValueAgainstJsonSchema(10, anyOfWithSibling).ok, true);

  // Unicode code-point counting for minLength / maxLength
  assert.equal(validateValueAgainstJsonSchema('😀', { type: 'string', maxLength: 1 }).ok, true);
  assert.equal(validateValueAgainstJsonSchema('😀', { type: 'string', minLength: 2 }).ok, false);
  assert.equal(validateValueAgainstJsonSchema('😀😀', { type: 'string', maxLength: 1 }).ok, false);
});

test('#653: Codex review regressions — frozen named typedefs, anyOf, input array items, freeze overwrite guard, and build-metadata filenames', async () => {
  const base = await buildContractSnapshot({ repoRoot: REPO_ROOT, versionOverride: '2.15.0' });
  assert.ok(base.esmApi.typedefs.HarnessItem, 'HarnessItem typedef must be frozen');
  assert.ok(base.esmApi.typedefs.HmConfig, 'HmConfig typedef must be frozen');
  assert.ok(base.esmApi.typedefs.ApiCallOptions, 'ApiCallOptions typedef must be frozen');
  assert.deepEqual(base.esmApi.typedefs.ApiCallOptions.roles, ['input']);
  assert.deepEqual(base.esmApi.typedefs.HmConfig.roles, ['input', 'output']);
  assert.deepEqual(base.esmApi.typedefs.HarnessItem.roles, ['input', 'output']);
  assert.equal(base.esmApi.modules['src/api.js'].resolveCliJsonContractName.returns, 'null | string');
  assert.equal(base.esmApi.modules['src/api.js'].resolveCliJsonContractName.params[0].type, 'string');

  // Re-pointing package.exports["."].default to ./src/json-contracts.js fails with missing root exports
  const repointedExport = clone(base);
  repointedExport.version = '2.16.0';
  repointedExport.esmApi.packageExports['.'].default = './src/json-contracts.js';
  const repointedRes = compareContractSnapshots(base, repointedExport);
  assert.equal(repointedRes.ok, false);
  assert.ok(repointedRes.breaking.some((b) => b.path.includes('scanStatus')));

  // Adding a required field to a non-Partial input typedef (`HarnessItem`) fails the input check
  const requiredHarnessField = clone(base);
  requiredHarnessField.version = '2.16.0';
  requiredHarnessField.esmApi.typedefs.HarnessItem.type = requiredHarnessField.esmApi.typedefs.HarnessItem.type.replace(
    '{ ',
    '{ breakingRequired: string; '
  );
  const reqHarnessRes = compareContractSnapshots(base, requiredHarnessField);
  assert.equal(reqHarnessRes.ok, false);
  assert.ok(reqHarnessRes.breaking.some((b) => b.path.includes('breakingRequired')));

  // Round-3 regressions: Node ESM condition order (`import` before `default`), `.d.ts` declaration targets,
  // normalized HmConfig required advisor fields, additionalProperties, unchanged overlapping oneOf,
  // branch-established types, corrupt variant values, readonly arrays, WSL stop distro, guidance, SemVer prerelease
  assert.equal(
    resolveExportEntryTarget({ import: './src/json-contracts.js', default: './src/api.js' }),
    'src/json-contracts.js'
  );
  const importBeforeDefault = clone(base);
  importBeforeDefault.version = '2.16.0';
  importBeforeDefault.esmApi.packageExports['.'] = {
    types: './types/api.d.ts',
    import: './src/json-contracts.js',
    default: './src/api.js',
  };
  const importOrderRes = compareContractSnapshots(base, importBeforeDefault);
  assert.equal(importOrderRes.ok, false);
  assert.ok(importOrderRes.breaking.some((b) => b.path.includes('scanStatus')));

  // Repointing `exports['.'].types` to `./types/json-contracts.d.ts` loses declared symbols and fails
  const badTypesTarget = clone(base);
  badTypesTarget.version = '2.16.0';
  badTypesTarget.esmApi.packageExports['.'].types = './types/json-contracts.d.ts';
  const badTypesRes = compareContractSnapshots(base, badTypesTarget);
  assert.equal(badTypesRes.ok, false);
  assert.ok(badTypesRes.breaking.some((b) => b.path.includes('types#scanStatus')));

  // Making normalized `HmConfig.advisorDecisions` optional on output breaks callers
  const optionalAdvisor = clone(base);
  optionalAdvisor.version = '2.16.0';
  optionalAdvisor.esmApi.typedefs.HmConfig.type = optionalAdvisor.esmApi.typedefs.HmConfig.type.replace(
    'advisorDecisions:',
    'advisorDecisions?:'
  );
  assert.equal(compareContractSnapshots(base, optionalAdvisor).ok, false);

  // `additionalProperties`: opening a closed output fails; adding a constrained property to an open input fails
  const openClosedOut = [];
  compareJsonSchemaCompatibility(
    { type: 'object', additionalProperties: false, properties: { a: { type: 'string' } } },
    { type: 'object', properties: { a: { type: 'string' } } },
    { direction: 'output', surface: 'cliJson', path: 'closedOut', breaking: openClosedOut, additive: [] }
  );
  assert.ok(openClosedOut.length > 0);
  const narrowOpenIn = [];
  compareJsonSchemaCompatibility(
    { type: 'object', properties: {} },
    { type: 'object', properties: { q: { type: 'string' } } },
    { direction: 'input', surface: 'mcpTools', path: 'openIn', breaking: narrowOpenIn, additive: [] }
  );
  assert.ok(narrowOpenIn.length > 0);

  // Unchanged overlapping oneOf passes against itself; narrowing string output to string const oneOf passes
  const selfOneOf = { oneOf: [{ type: 'integer' }, { type: 'number' }] };
  const selfOneOfBreaking = [];
  compareJsonSchemaCompatibility(selfOneOf, clone(selfOneOf), {
    direction: 'input',
    surface: 'mcpTools',
    path: 'selfOneOf',
    breaking: selfOneOfBreaking,
    additive: [],
  });
  assert.deepEqual(selfOneOfBreaking, []);

  const narrowedBranchBreaking = [];
  compareJsonSchemaCompatibility(
    { type: 'string' },
    { oneOf: [{ type: 'string', const: 'a' }, { type: 'string', const: 'b' }] },
    { direction: 'output', surface: 'cliJson', path: 'narrowed', breaking: narrowedBranchBreaking, additive: [] }
  );
  assert.deepEqual(narrowedBranchBreaking, []);

  // Mutable-to-readonly array change on outputs is breaking
  const roBreaking = [];
  compareApiTypes('HarnessItem[]', 'readonly HarnessItem[]', {
    direction: 'output',
    path: 'test:returns',
    breaking: roBreaking,
    additive: [],
  });
  assert.ok(roBreaking.length > 0);

  // WSL `stop` action requires `distro`; invalid `guidance: {}` is rejected
  assert.equal(
    validateValueAgainstJsonSchema({ schemaVersion: 1, ok: true, action: 'stop' }, CLI_JSON_OUTPUT_SCHEMAS.wsl.variants.action).ok,
    false
  );
  assert.equal(
    validateValueAgainstJsonSchema(
      { schemaVersion: 1, ok: true, action: 'stop', distro: 'Ubuntu' },
      CLI_JSON_OUTPUT_SCHEMAS.wsl.variants.action
    ).ok,
    true
  );
  assert.equal(
    validateValueAgainstJsonSchema(
      {
        schemaVersion: 1,
        command: 'setup',
        mode: 'pending',
        dryRun: false,
        ok: true,
        summary: {},
        recommendations: [{ id: 'r1', guidance: {} }],
        decisions: {},
      },
      CLI_JSON_OUTPUT_SCHEMAS.setup.variants.pending
    ).ok,
    false
  );

  // SemVer 2.0.0 numeric prerelease comparison (`rc.2 < rc.10`)
  assert.equal(compareSemver(parseSemver('2.16.0-rc.2'), parseSemver('2.16.0-rc.10')), -1);
  assert.equal(compareSemver(parseSemver('2.16.0-rc.10'), parseSemver('2.16.0-rc.2')), 1);

  // Generic typedef body expansion: removing `data: T` from `ApiSuccessEnvelope<T>` fails
  const brokenEnvelope = clone(base);
  brokenEnvelope.version = '2.16.0';
  brokenEnvelope.esmApi.typedefs.ApiSuccessEnvelope.type = brokenEnvelope.esmApi.typedefs.ApiSuccessEnvelope.type.replace(
    'data: T; ',
    ''
  );
  const brokenEnvRes = compareContractSnapshots(base, brokenEnvelope);
  assert.equal(brokenEnvRes.ok, false);
  assert.ok(brokenEnvRes.breaking.length > 0);

  // Schema-valued `additionalProperties` tightening on open input object fails
  const addlSchemaBreaking = [];
  compareJsonSchemaCompatibility(
    { type: 'object' },
    { type: 'object', additionalProperties: { type: 'string' } },
    { direction: 'input', surface: 'mcpTools', path: 'openObj', breaking: addlSchemaBreaking, additive: [] }
  );
  assert.ok(addlSchemaBreaking.length > 0);

  // Singleton enum `enum: ['stop']` is equivalent to `const: 'stop'`
  const singletonBreaking = [];
  compareJsonSchemaCompatibility(
    { type: 'string', const: 'stop' },
    { type: 'string', enum: ['stop'] },
    { direction: 'output', surface: 'cliJson', path: 'wsl.action', breaking: singletonBreaking, additive: [] }
  );
  assert.deepEqual(singletonBreaking, []);

  // Round-2 (post-reset) regressions:
  // 1. Documented required fields in status (`skills`), ecosystem (`statuslines`), backup.export (`manifestPath`, `skipped`)
  assert.equal(
    validateValueAgainstJsonSchema(
      { schemaVersion: 1, harnesses: [], artifacts: [], desktopApps: [], utilities: [], ecosystemSummary: { mcps: 0, skills: 0, lsps: 0, hooks: 0 } },
      CLI_JSON_OUTPUT_SCHEMAS.status.variants.default
    ).ok,
    false
  );
  assert.equal(
    validateValueAgainstJsonSchema(
      { schemaVersion: 1, configs: [], mcpServers: [], mcpGroups: [], skills: [], lsps: [], rules: [], hooks: [] },
      CLI_JSON_OUTPUT_SCHEMAS.ecosystem.variants.default
    ).ok,
    false
  );
  assert.equal(
    validateValueAgainstJsonSchema(
      { schemaVersion: 1, ok: true, snapshotId: 's1', destDir: '/d', redacted: true, exported: [] },
      CLI_JSON_OUTPUT_SCHEMAS.backup.variants.export
    ).ok,
    false
  );

  // 2. Unversioned `config.set` is excluded from frozen cross-release snapshots
  assert.equal(Object.prototype.hasOwnProperty.call(base.cliJson.commands.config.variants, 'set'), false);

  // 3. New output property checked against baseline schema-valued `additionalProperties`
  const addlOutBreaking = [];
  compareJsonSchemaCompatibility(
    { type: 'object', additionalProperties: { type: 'string' }, properties: {} },
    { type: 'object', additionalProperties: { type: 'string' }, properties: { count: { type: 'number' } } },
    { direction: 'output', surface: 'cliJson', path: 'mapOut', breaking: addlOutBreaking, additive: [] }
  );
  assert.ok(addlOutBreaking.length > 0);

  // 4. Live validator enforces schema-valued `additionalProperties`
  assert.equal(
    validateValueAgainstJsonSchema({ x: 4 }, { type: 'object', additionalProperties: { type: 'string' } }).ok,
    false
  );
  assert.equal(
    validateValueAgainstJsonSchema({ x: 'ok' }, { type: 'object', additionalProperties: { type: 'string' } }).ok,
    true
  );

  // 5. `Readonly<string[]>` preserves readonly modifier and breaks mutable `string[]` outputs
  const readonlyWrapBreaking = [];
  compareApiTypes('string[]', 'Readonly<string[]>', {
    direction: 'output',
    path: 'test:returns',
    breaking: readonlyWrapBreaking,
    additive: [],
  });
  assert.ok(readonlyWrapBreaking.length > 0);

  // 6. Declaration target respects condition insertion order (`default` before `types` shadows declarations)
  assert.equal(resolveExportTypesTarget({ default: './src/api.js', types: './types/api.d.ts' }), null);
  const shadowedTypes = clone(base);
  shadowedTypes.version = '2.16.0';
  shadowedTypes.esmApi.packageExports['.'] = { default: './src/api.js', types: './types/api.d.ts' };
  assert.equal(compareContractSnapshots(base, shadowedTypes).ok, false);

  // 7. Inferred JSON type from `const` without explicit `type` passes narrowing from `{ type: 'string' }`
  const constInferBreaking = [];
  compareJsonSchemaCompatibility(
    { type: 'string' },
    { const: 'ok' },
    { direction: 'output', surface: 'cliJson', path: 'inferred', breaking: constInferBreaking, additive: [] }
  );
  assert.deepEqual(constInferBreaking, []);

  // 8. MCP `idempotentHint` and `openWorldHint` regressions fail
  const nonIdempotent = clone(base);
  nonIdempotent.version = '2.16.0';
  nonIdempotent.mcpTools.tools.hm_status.annotations.idempotentHint = false;
  assert.equal(compareContractSnapshots(base, nonIdempotent).ok, false);

  const openWorld = clone(base);
  openWorld.version = '2.16.0';
  openWorld.mcpTools.tools.hm_status.annotations.openWorldHint = true;
  assert.equal(compareContractSnapshots(base, openWorld).ok, false);

  // 9. Malformed SemVer identifiers with leading zeroes or empty segments are rejected
  assert.equal(parseSemver('2.15.0-01'), null);
  assert.equal(parseSemver('2.15.0-alpha..1'), null);
  assert.equal(parseSemver('02.15.0'), null);
  assert.equal(parseSemver('2.15.0+build..1'), null);

  // oneOf exclusivity check rejects overlapping current branches (`boolean` -> `oneOf: [boolean, const: true]`)
  const oneOfOverlapBreaking = [];
  compareJsonSchemaCompatibility(
    { type: 'boolean' },
    { oneOf: [{ type: 'boolean' }, { const: true }] },
    { direction: 'input', surface: 'mcpTools', path: 'hm_status.includeDesktop', breaking: oneOfOverlapBreaking, additive: [] }
  );
  assert.ok(oneOfOverlapBreaking.some((b) => /exclusivity/i.test(b.reason)));

  // Unsupported JSON Schema validation keyword changes (e.g. adding `pattern`) fail closed
  const patternBreaking = [];
  compareJsonSchemaCompatibility(
    { type: 'string', minLength: 1, maxLength: 1024 },
    { type: 'string', minLength: 1, maxLength: 1024, pattern: '^[a-z]+$' },
    { direction: 'input', surface: 'mcpTools', path: 'hm_doctor.cwd', breaking: patternBreaking, additive: [] }
  );
  assert.ok(patternBreaking.some((b) => b.path.endsWith('.pattern')));

  // Malformed baseline sections (e.g. `esmApi.modules: []` or `variants.default: null`) fail closed in loadContractBaselines
  const malformedDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-contracts-malformed-'));
  try {
    const badSnap = clone(base);
    badSnap.esmApi.modules = [];
    badSnap.cliJson.commands.status.variants.default = null;
    fs.writeFileSync(path.join(malformedDir, 'v2.15.0.json'), stringifyCanonicalJson(badSnap), 'utf8');
    const badLoaded = loadContractBaselines(malformedDir);
    assert.equal(badLoaded.ok, false);
    assert.ok(badLoaded.errors.some((e) => e.includes('invalid esmApi section')));
    assert.ok(badLoaded.errors.some((e) => e.includes('cliJson.commands.status.variants.default')));

    // Symlinked script invocation executes CLI entrypoint instead of silently exiting 0
    if (process.platform !== 'win32') {
      const symlinkPath = path.join(malformedDir, 'check-contracts-link.mjs');
      fs.symlinkSync(CHECK_SCRIPT, symlinkPath);
      const symRun = spawnSync(process.execPath, [symlinkPath, '--bogus'], {
        cwd: REPO_ROOT,
        encoding: 'utf8',
        shell: false,
        windowsHide: true,
        timeout: 15_000,
      });
      assert.equal(symRun.status, 2, `Expected exit 2 via symlink, got ${symRun.status}`);
    }
  } finally {
    rmTemp(malformedDir);
  }

  // Removing a field from HarnessItem or ApiCallOptions or adding required field to ApiCallOptions fails
  const brokenHarness = clone(base);
  brokenHarness.version = '2.16.0';
  brokenHarness.esmApi.typedefs.HarnessItem.type = brokenHarness.esmApi.typedefs.HarnessItem.type.replace('installed: boolean; ', '');
  const brokenHarnessRes = compareContractSnapshots(base, brokenHarness);
  assert.equal(brokenHarnessRes.ok, false);
  assert.ok(brokenHarnessRes.breaking.some((b) => b.path.endsWith('.installed')));

  const brokenInputTypedef = clone(base);
  brokenInputTypedef.version = '2.16.0';
  brokenInputTypedef.esmApi.typedefs.ApiCallOptions.type = '{ requiredFlag: boolean; signal?: null | AbortSignal; timeoutMs?: number }';
  const brokenInputRes = compareContractSnapshots(base, brokenInputTypedef);
  assert.equal(brokenInputRes.ok, false);
  assert.ok(brokenInputRes.breaking.some((b) => b.path.endsWith('.requiredFlag')));

  const additiveInputTypedef = clone(base);
  additiveInputTypedef.version = '2.16.0';
  additiveInputTypedef.esmApi.typedefs.ApiCallOptions.type = '{ signal?: null | AbortSignal; timeoutMs?: number; traceId?: string }';
  assert.equal(compareContractSnapshots(base, additiveInputTypedef).ok, true);

  // anyOf compatibility check catches incompatible branch changes
  const anyOfBreaking = [];
  compareJsonSchemaCompatibility(
    { anyOf: [{ type: 'string' }] },
    { anyOf: [{ type: 'number' }] },
    { direction: 'output', surface: 'cliJson', path: 'test.field', breaking: anyOfBreaking, additive: [] }
  );
  assert.ok(anyOfBreaking.length > 0, 'anyOf output string -> number must be flagged breaking');

  // Input array items tightening (`{ type: 'array' }` -> `{ type: 'array', items: { type: 'string' } }`) fails
  const arrInputBreaking = [];
  compareJsonSchemaCompatibility(
    { type: 'array' },
    { type: 'array', items: { type: 'string' } },
    { direction: 'input', surface: 'mcpTools', path: 'test.list', breaking: arrInputBreaking, additive: [] }
  );
  assert.ok(arrInputBreaking.length > 0, 'restricting unconstrained input array items must be flagged breaking');

  // Freeze guard refuses overwriting differing baseline without --force, and build-metadata filenames load cleanly
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-contracts-freeze-guard-'));
  try {
    const outFile = path.join(tmp, 'v2.16.0+build.1.json');
    const first = spawnSync(process.execPath, [CHECK_SCRIPT, '--freeze', '--version', '2.16.0+build.1', '--out', outFile], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      shell: false,
      windowsHide: true,
      timeout: 20_000,
    });
    assert.equal(first.status, 0, first.stderr);

    // Loading build-metadata filename succeeds
    const loaded = loadContractBaselines(tmp);
    assert.equal(loaded.ok, true, loaded.errors.join('; '));
    assert.equal(loaded.baselines[0].file, 'v2.16.0+build.1.json');

    // Re-freezing identical content is an idempotent exit-0 no-op
    const same = spawnSync(process.execPath, [CHECK_SCRIPT, '--freeze', '--version', '2.16.0+build.1', '--out', outFile], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      shell: false,
      windowsHide: true,
      timeout: 20_000,
    });
    assert.equal(same.status, 0, same.stderr);

    // Tamper existing frozen file -> --freeze without --force MUST refuse (exit 1)
    const tampered = JSON.parse(fs.readFileSync(outFile, 'utf8'));
    delete tampered.cliJson.commands.setup;
    fs.writeFileSync(outFile, stringifyCanonicalJson(tampered), 'utf8');

    const refused = spawnSync(process.execPath, [CHECK_SCRIPT, '--freeze', '--version', '2.16.0+build.1', '--out', outFile], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      shell: false,
      windowsHide: true,
      timeout: 20_000,
    });
    assert.equal(refused.status, 1);
    assert.match(refused.stderr, /Refusing to overwrite existing frozen baseline/);

    // Explicit --force overwrites cleanly
    const forced = spawnSync(process.execPath, [CHECK_SCRIPT, '--freeze', '--force', '--version', '2.16.0+build.1', '--out', outFile], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      shell: false,
      windowsHide: true,
      timeout: 20_000,
    });
    assert.equal(forced.status, 0, forced.stderr);
  } finally {
    rmTemp(tmp);
  }

  // Invalid non-`./` package export targets and explicit `null` condition blocks fail resolution
  assert.equal(resolveExportEntryTarget('src/api.js'), null);
  assert.equal(resolveExportEntryTarget('./src/api.js'), 'src/api.js');
  assert.equal(resolveExportEntryTarget({ import: null, default: './src/api.js' }), null);
  assert.equal(resolveExportTypesTarget({ import: null, default: './types/api.d.ts' }), null);
  assert.equal(resolveExportTypesTarget({ types: null, default: './types/api.d.ts' }), null);
  assert.equal(resolveExportTypesTarget('types/api.d.ts'), null);

  const bareExportTarget = clone(base);
  bareExportTarget.version = '2.16.0';
  bareExportTarget.esmApi.packageExports['.'] = 'src/api.js';
  assert.equal(compareContractSnapshots(base, bareExportTarget).ok, false);

  const nullBlockedExport = clone(base);
  nullBlockedExport.version = '2.16.0';
  nullBlockedExport.esmApi.packageExports['.'] = { import: null, default: './src/api.js' };
  assert.equal(compareContractSnapshots(base, nullBlockedExport).ok, false);

  // Preserving readonly modifiers through generic substitution (`ApiSuccessEnvelope<T>.data` -> `readonly data`)
  const roGenericBase = { ApiSuccessEnvelope: { template: ['T'], type: '{ data: T; ok: true }' } };
  const roGenericCurr = { ApiSuccessEnvelope: { template: ['T'], type: '{ readonly data: T; ok: true }' } };
  const roGenericBreaking = [];
  compareApiTypes('ApiSuccessEnvelope<{ id: string }>', 'ApiSuccessEnvelope<{ id: string }>', {
    direction: 'output',
    path: 'test.ret',
    breaking: roGenericBreaking,
    additive: [],
    baseTypedefs: roGenericBase,
    currTypedefs: roGenericCurr,
  });
  assert.ok(roGenericBreaking.some((b) => /readonly/.test(b.reason)), 'readonly on generic typedef property must be breaking');

  // Wrapping an unchanged object schema `S` in `{ oneOf: [S] }` preserves compatibility
  const plainObj = { type: 'object', properties: { a: { type: 'string' } }, required: ['a'] };
  const oneOfWrapBreaking = [];
  compareJsonSchemaCompatibility(plainObj, { oneOf: [plainObj] }, {
    direction: 'output',
    surface: 'cliJson',
    path: 'test.wrap',
    breaking: oneOfWrapBreaking,
    additive: [],
  });
  assert.equal(oneOfWrapBreaking.length, 0, `wrapping unchanged schema in { oneOf: [S] } must pass: ${JSON.stringify(oneOfWrapBreaking)}`);

  // Documented schema requirements: status.skills records, backup.import sources, config.reset ok, hm_ecosystem section arrays
  assert.equal(
    validateValueAgainstJsonSchema(
      { schemaVersion: 1, harnesses: [], artifacts: [], desktopApps: [], utilities: [], skills: [{}], ecosystemSummary: { mcps: 0, skills: 1, lsps: 0, hooks: 0 } },
      CLI_JSON_OUTPUT_SCHEMAS.status.variants.default,
      'status.default'
    ).ok,
    false
  );
  assert.equal(
    validateValueAgainstJsonSchema(
      { schemaVersion: 1, ok: true, snapshotId: 'snap-1', imported: [], skipped: [] },
      CLI_JSON_OUTPUT_SCHEMAS.backup.variants.import,
      'backup.import'
    ).ok,
    false
  );
  assert.equal(
    validateValueAgainstJsonSchema(
      { schemaVersion: 1, path: '/tmp/config.json', config: {} },
      CLI_JSON_OUTPUT_SCHEMAS.config.variants.reset,
      'config.reset'
    ).ok,
    false
  );
  assert.equal(
    validateValueAgainstJsonSchema(
      { section: 'mcp', summary: { mcpServers: 0, mcpGroups: 0, skills: 0, lsps: 0, configs: 0, rules: 0, hooks: 0 } },
      MCP_TOOL_OUTPUT_SCHEMAS.hm_ecosystem.variants.default,
      'hm_ecosystem.default'
    ).ok,
    false
  );

  // MCP absent annotations default to MCP spec values (`destructiveHint: true`, `openWorldHint: true`)
  const mcpAbsentHints = clone(base);
  mcpAbsentHints.version = '2.16.0';
  delete mcpAbsentHints.mcpTools.tools.hm_status.annotations.openWorldHint;
  delete mcpAbsentHints.mcpTools.tools.hm_status.annotations.destructiveHint;
  const mcpAbsentRes = compareContractSnapshots(base, mcpAbsentHints);
  assert.equal(mcpAbsentRes.ok, false);
  assert.ok(mcpAbsentRes.breaking.some((b) => /openWorldHint/.test(b.path) || /openWorldHint/.test(b.reason)));
  assert.ok(mcpAbsentRes.breaking.some((b) => /destructiveHint/.test(b.path) || /destructiveHint/.test(b.reason)));

  // Malformed baseline symbol entry (`scanStatus: null`) fails gracefully via baselineLoadErrors & `--json`
  const badSymDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-contracts-badsym-'));
  try {
    const badSnap = clone(base);
    badSnap.esmApi.modules['src/api.js'].scanStatus = null;
    fs.writeFileSync(path.join(badSymDir, 'v2.15.0.json'), stringifyCanonicalJson(badSnap), 'utf8');
    const badLoad = loadContractBaselines(badSymDir);
    assert.equal(badLoad.ok, false);
    assert.ok(badLoad.errors.some((e) => /scanStatus/.test(e)));
    const cliBad = spawnSync(process.execPath, [CHECK_SCRIPT, '--json', '--baselines-dir', badSymDir], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      shell: false,
      windowsHide: true,
      timeout: 20_000,
    });
    assert.equal(cliBad.status, 1);
    const parsedBad = JSON.parse(cliBad.stdout);
    assert.equal(parsedBad.ok, false);
    assert.ok(parsedBad.baselineLoadErrors.length >= 1);
  } finally {
    rmTemp(badSymDir);
  }
});

test('#653: session MCP tools, array item bounds (minItems/maxItems), and new CLI variants', async () => {
  const snap = await buildContractSnapshot({ repoRoot: REPO_ROOT, versionOverride: '2.16.0' });

  // All 4 troubleshooting session MCP tools are extracted with `sessionTool: true` and output variants
  for (const name of ['hm_session_context', 'hm_doctor_recheck', 'hm_session_draft_bug', 'hm_session_report_fix']) {
    assert.ok(snap.mcpTools.tools[name], `missing session MCP tool ${name} in live snapshot`);
    assert.equal(snap.mcpTools.tools[name].sessionTool, true, `${name} should be flagged sessionTool: true`);
    assert.ok(Object.keys(snap.mcpTools.tools[name].outputVariants || {}).length > 0, `${name} should declare outputVariants`);
  }

  // Moving a non-session tool behind session gating is breaking within a major version
  const sessionGated = clone(snap);
  sessionGated.version = '2.17.0';
  sessionGated.mcpTools.tools.hm_status.sessionTool = true;
  const sessionGateRes = compareContractSnapshots(snap, sessionGated);
  assert.equal(sessionGateRes.ok, false);
  assert.ok(sessionGateRes.breaking.some((b) => b.path === 'mcpTools.hm_status.sessionTool'));

  // Array minItems / maxItems validation in validateValueAgainstJsonSchema
  const arrBoundsSchema = { type: 'array', minItems: 1, maxItems: 2, items: { type: 'string' } };
  assert.equal(validateValueAgainstJsonSchema([], arrBoundsSchema, 'arr').ok, false);
  assert.equal(validateValueAgainstJsonSchema(['a'], arrBoundsSchema, 'arr').ok, true);
  assert.equal(validateValueAgainstJsonSchema(['a', 'b', 'c'], arrBoundsSchema, 'arr').ok, false);

  // Input maxItems/minItems tightening fails; loosening passes
  const tightIn = [];
  compareJsonSchemaCompatibility(
    { type: 'array', minItems: 1, maxItems: 20, items: { type: 'string' } },
    { type: 'array', minItems: 2, maxItems: 10, items: { type: 'string' } },
    { direction: 'input', surface: 'mcpTools', path: 'test.arr', breaking: tightIn, additive: [] }
  );
  assert.equal(tightIn.length, 2, `expected 2 breaking bound tightenings, got ${JSON.stringify(tightIn)}`);

  const looseIn = [];
  compareJsonSchemaCompatibility(
    { type: 'array', minItems: 2, maxItems: 10, items: { type: 'string' } },
    { type: 'array', minItems: 1, maxItems: 50, items: { type: 'string' } },
    { direction: 'input', surface: 'mcpTools', path: 'test.arr', breaking: looseIn, additive: [] }
  );
  assert.equal(looseIn.length, 0, `input bound loosening must pass: ${JSON.stringify(looseIn)}`);

  // Output minItems/maxItems weakening fails
  const weakOut = [];
  compareJsonSchemaCompatibility(
    { type: 'array', minItems: 2, maxItems: 5, items: { type: 'string' } },
    { type: 'array', minItems: 1, maxItems: 10, items: { type: 'string' } },
    { direction: 'output', surface: 'cliJson', path: 'test.arr', breaking: weakOut, additive: [] }
  );
  assert.equal(weakOut.length, 2, `expected 2 breaking output bound weakenings, got ${JSON.stringify(weakOut)}`);

  // New CLI --json variants (`undo`, `backup.rollback/pin/unpin`, `skills.remove/replace/keep`) validate representative payloads
  assert.equal(
    validateValueAgainstJsonSchema(
      {
        schemaVersion: 1,
        ok: true,
        dryRun: true,
        snapshotId: 'snap-1',
        restored: [],
        skipped: [],
        changedFiles: [],
        unchangedCount: 0,
        detachLinks: [],
        preRestoreSnapshotId: null,
      },
      CLI_JSON_OUTPUT_SCHEMAS.undo.variants.rollback,
      'undo.rollback'
    ).ok,
    true
  );
  assert.equal(
    validateValueAgainstJsonSchema(
      { schemaVersion: 1, ok: true, id: 'snap-1', pinned: true },
      CLI_JSON_OUTPUT_SCHEMAS.backup.variants.pin,
      'backup.pin'
    ).ok,
    true
  );
  assert.equal(
    validateValueAgainstJsonSchema(
      {
        schemaVersion: 1,
        ok: true,
        dryRun: true,
        action: 'keep',
        skill: 'demo-skill',
        planId: 'plan-1',
        backupId: null,
        footprint: { lines: 100, bytes: 4000, tokens: 1000, capped: false, bloated: false, provenance: 'user' },
      },
      CLI_JSON_OUTPUT_SCHEMAS.skills.variants.keep,
      'skills.keep'
    ).ok,
    true
  );
});

test('#653: Codex Round-1 regressions — branch intersection, structural enum/const, minLength 0, literal prose preservation, and skills(sync) strategy', () => {
  // 1. Parent constraints intersect with `anyOf`/`oneOf` branches rather than being overwritten
  const parentWeakened = [];
  compareJsonSchemaCompatibility(
    { type: 'number', minimum: 0, anyOf: [{ minimum: -1 }] },
    { type: 'number', minimum: -1, anyOf: [{ minimum: -1 }] },
    { direction: 'output', surface: 'cliJson', path: 'test.parentMin', breaking: parentWeakened, additive: [] }
  );
  assert.ok(parentWeakened.length > 0, 'weakening parent minimum when anyOf branch had looser minimum must fail');

  const nestedPropWeakened = [];
  compareJsonSchemaCompatibility(
    { properties: { count: { type: 'integer', minimum: 1 } }, anyOf: [{ properties: { count: { type: 'number', minimum: 0 } } }] },
    { properties: { count: { type: 'number', minimum: 0 } }, anyOf: [{ properties: { count: { type: 'number', minimum: 0 } } }] },
    { direction: 'output', surface: 'cliJson', path: 'test.nestedProp', breaking: nestedPropWeakened, additive: [] }
  );
  assert.ok(nestedPropWeakened.length > 0, 'weakening parent nested property constraints must fail');

  // 2. Structural JSON equality for object/array `enum` and `const` in comparator & validator
  const enumObjOutBreaking = [];
  compareJsonSchemaCompatibility(
    { enum: [{ x: 1 }, { x: 2 }] },
    { enum: [{ x: 1 }] },
    { direction: 'output', surface: 'cliJson', path: 'test.objEnumOut', breaking: enumObjOutBreaking, additive: [] }
  );
  assert.equal(enumObjOutBreaking.length, 0, `narrowing object output enum must pass: ${JSON.stringify(enumObjOutBreaking)}`);

  const enumObjInBreaking = [];
  const enumObjInAdditive = [];
  compareJsonSchemaCompatibility(
    { enum: [{ a: 1, b: 2 }] },
    { enum: [{ b: 2, a: 1 }, { a: 3, b: 4 }] },
    { direction: 'input', surface: 'mcpTools', path: 'test.objEnumIn', breaking: enumObjInBreaking, additive: enumObjInAdditive }
  );
  assert.equal(enumObjInBreaking.length, 0, `widening object input enum with reordered keys must pass: ${JSON.stringify(enumObjInBreaking)}`);
  assert.equal(enumObjInAdditive.length, 1);

  assert.equal(validateValueAgainstJsonSchema({ b: 2, a: 1 }, { const: { a: 1, b: 2 } }, 'constObj').ok, true);
  assert.equal(validateValueAgainstJsonSchema({ a: 1, b: 3 }, { enum: [{ a: 1, b: 2 }] }, 'enumObj').ok, false);

  // 3. Omitted `minLength` equals 0 in both input and output comparisons
  const minLenZeroIn = [];
  compareJsonSchemaCompatibility(
    { type: 'string' },
    { type: 'string', minLength: 0 },
    { direction: 'input', surface: 'mcpTools', path: 'test.minLen0In', breaking: minLenZeroIn, additive: [] }
  );
  assert.equal(minLenZeroIn.length, 0, `adding minLength: 0 to input must pass: ${JSON.stringify(minLenZeroIn)}`);

  const minLenZeroOut = [];
  compareJsonSchemaCompatibility(
    { type: 'string', minLength: 0 },
    { type: 'string' },
    { direction: 'output', surface: 'cliJson', path: 'test.minLen0Out', breaking: minLenZeroOut, additive: [] }
  );
  assert.equal(minLenZeroOut.length, 0, `removing explicit minLength: 0 from output must pass: ${JSON.stringify(minLenZeroOut)}`);

  // 4. `stripSchemaProse` preserves literal `title`/`description` values inside `const` and `enum`
  const strippedA = stripSchemaProse({ title: 'Schema Title', description: 'Drop me', const: { title: 'A', description: 'keep' } });
  const strippedB = stripSchemaProse({ title: 'Schema Title', const: { title: 'B', description: 'keep' } });
  assert.deepEqual(strippedA, { const: { description: 'keep', title: 'A' } });
  assert.deepEqual(strippedB, { const: { description: 'keep', title: 'B' } });
  const constDiffBreaking = [];
  compareJsonSchemaCompatibility(strippedA, strippedB, {
    direction: 'output',
    surface: 'cliJson',
    path: 'test.constProse',
    breaking: constDiffBreaking,
    additive: [],
  });
  assert.ok(constDiffBreaking.length > 0, 'changing literal const.title must trigger a breaking finding');

  const strippedEnum = stripSchemaProse({ description: 'Drop me', enum: [{ title: 'Alpha' }, { description: 'Beta' }] });
  assert.deepEqual(strippedEnum, { enum: [{ title: 'Alpha' }, { description: 'Beta' }] });

  // 5. `validateCliJsonPayload('skills', ...)` rejects unknown `skills(sync)` strategies
  const badSync = validateCliJsonPayload('skills', {
    schemaVersion: 1,
    ok: true,
    dryRun: false,
    strategy: 'other',
    backupId: null,
    skills: [],
  });
  assert.equal(badSync.ok, false, 'unknown skills(sync) strategy must fail validateCliJsonPayload');
  assert.ok(badSync.errors.some((e) => /strategy/.test(e)));

  const goodSync = validateCliJsonPayload('skills', {
    schemaVersion: 1,
    ok: true,
    dryRun: false,
    strategy: 'link',
    backupId: null,
    skills: [],
  });
  assert.equal(goodSync.ok, true);
});

test('#653: telemetry CLI schemas, hm_backup_log MCP schemas, and modularized skills validators', () => {
  // telemetry status / preview / off variants
  assert.equal(
    validateValueAgainstJsonSchema(
      {
        schemaVersion: 1,
        command: 'telemetry',
        subcommand: 'status',
        optedIn: false,
        enabled: false,
        mode: 'local-only',
        networkTransmission: false,
        suppressedBy: [],
        reason: 'not-opted-in',
        statsPath: '/tmp/usage-stats.json',
        statsExists: false,
        totals: { commands: 0, tuiTabs: 0 },
      },
      CLI_JSON_OUTPUT_SCHEMAS.telemetry.variants.status,
      'telemetry.status'
    ).ok,
    true
  );
  assert.equal(
    validateValueAgainstJsonSchema(
      {
        schemaVersion: 1,
        os: 'darwin',
        arch: 'arm64',
        hmVersion: '2.15.0',
        nodeMajor: 22,
        command: { status: 3 },
        tuiTab: { installed: 1 },
      },
      CLI_JSON_OUTPUT_SCHEMAS.telemetry.variants.preview,
      'telemetry.preview'
    ).ok,
    true
  );
  assert.equal(
    validateValueAgainstJsonSchema(
      {
        schemaVersion: 1,
        os: 'darwin',
        arch: 'arm64',
        hmVersion: '2.15.0',
        nodeMajor: 22,
        command: { status: 0 },
        tuiTab: {},
      },
      CLI_JSON_OUTPUT_SCHEMAS.telemetry.variants.preview,
      'telemetry.preview'
    ).ok,
    false
  );
  assert.equal(
    validateValueAgainstJsonSchema(
      {
        schemaVersion: 1,
        command: 'telemetry',
        subcommand: 'off',
        ok: true,
        optedIn: false,
        enabled: false,
        mode: 'local-only',
        networkTransmission: false,
        path: '/tmp/config.json',
      },
      CLI_JSON_OUTPUT_SCHEMAS.telemetry.variants.off,
      'telemetry.off'
    ).ok,
    true
  );

  // hm_backup_log timeline and path variants
  assert.equal(
    validateValueAgainstJsonSchema(
      {
        ok: true,
        mode: 'timeline',
        totalSnapshots: 1,
        returnedSnapshots: 1,
        truncated: false,
        entries: [
          {
            id: '20260401-120000-001',
            createdAt: '2026-04-01T12:00:00.000Z',
            trigger: 'manual',
            note: 'test',
            pinned: false,
            entryCount: 1,
            totalSizeBytes: 42,
            previousSnapshotId: null,
            delta: { added: 1, removed: 0, modified: 0, symlinkChanged: 0, unchanged: 0 },
            categories: ['harness-config'],
            hasShellProfile: false,
            hasShellProfileChanges: false,
            changedFileCount: 1,
            changedFilesTruncated: false,
            changedFiles: [
              { path: '/tmp/a.json', status: 'added', kind: 'file', category: 'harness-config', harness: 'claude', sizeDelta: 42 },
            ],
          },
        ],
        legacyStore: false,
      },
      MCP_TOOL_OUTPUT_SCHEMAS.hm_backup_log.variants.timeline,
      'hm_backup_log.timeline'
    ).ok,
    true
  );
  assert.equal(
    validateValueAgainstJsonSchema(
      {
        ok: true,
        mode: 'path',
        query: '~/.zshrc',
        path: '/home/u/.zshrc',
        totalRevisions: 1,
        returnedCount: 1,
        truncated: false,
        revisions: [
          {
            snapshotId: '20260401-120000-001',
            createdAt: '2026-04-01T12:00:00.000Z',
            trigger: 'manual',
            note: '',
            pinned: false,
            path: '/home/u/.zshrc',
            kind: 'file',
            status: 'added',
            sha256Prefix: 'abcdef123456',
            sizeBytes: 120,
            sizeDelta: 120,
            category: 'shell-profile',
            harness: 'shell',
            previousSnapshotId: null,
          },
        ],
        legacyStore: false,
      },
      MCP_TOOL_OUTPUT_SCHEMAS.hm_backup_log.variants.path,
      'hm_backup_log.path'
    ).ok,
    true
  );
  assert.equal(
    validateValueAgainstJsonSchema(
      {
        ok: true,
        hasErrors: false,
        snapshotId: 'snap-2',
        totalFiles: 1,
        identicalFiles: 1,
        changedFiles: 0,
        returnedFiles: 0,
        truncated: false,
        legacyStore: false,
        mode: 'snapshot-to-snapshot',
        against: 'snap-1',
        fromSnapshotId: 'snap-1',
        toSnapshotId: 'snap-2',
        summary: { added: 0, removed: 0, modified: 0, identical: 1 },
        files: [],
      },
      MCP_TOOL_OUTPUT_SCHEMAS.hm_backup_diff.variants.default,
      'hm_backup_diff.default'
    ).ok,
    true
  );

  // Modularized skills(lint) and skills(budget) validators in src/json-contracts-skills.js
  assert.equal(
    validateCliJsonPayload('skills', {
      schemaVersion: 1,
      mode: 'skills-lint',
      strict: false,
      cwd: '/tmp',
      limits: {},
      summary: {},
      items: [],
      skillCount: 0,
    }).ok,
    true
  );
  assert.equal(
    validateCliJsonPayload('skills', {
      schemaVersion: 1,
      thresholds: {},
      totals: {},
      truncated: false,
      harnesses: [],
      skills: [],
    }).ok,
    true
  );
});
