import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  HARNESS_CATALOG,
  TIER_1_HARNESS_IDS,
  getEffectiveCatalog,
  getHarnessById,
  normalizeSupportTier,
} from '../../src/catalog.js';
import {
  buildRemoveAction,
  classifyInstall,
  getKnownInstallDirs,
  resolveUpdateAction,
  scanHostHarnesses,
} from '../../src/scanner.js';
import { validateRegistryPayload } from '../../src/registry.js';
import { scanHarnessConfigsAndMcps } from '../../src/ecosystem/mcp.js';
import { scanRulesFiles } from '../../src/ecosystem/rules.js';
import { scanHooksAndPlugins } from '../../src/ecosystem/hooks.js';
import {
  checkInstructionAndRulesHygiene,
  runDoctorDiagnostics,
  validateConfigSyntax,
} from '../../src/doctor.js';
import { writeVersionCache } from '../../src/versions.js';
import { rmTemp } from '../helpers/rm-temp.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const BIN_PATH = path.join(REPO_ROOT, 'bin', 'hm.js');

function makeTempDir(prefix = 'hm-297-313-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeFileEnsure(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, 'utf8');
}

function makeMockFs({ files = {}, realpaths = {} } = {}) {
  const norm = (p) => String(p || '').replace(/\\/g, '/').toLowerCase();
  const fileMap = new Map(Object.entries(files).map(([k, v]) => [norm(k), v]));
  const realMap = new Map(Object.entries(realpaths).map(([k, v]) => [norm(k), v]));
  return {
    existsSync(p) {
      return fileMap.has(norm(p));
    },
    readFileSync(p) {
      const val = fileMap.get(norm(p));
      if (val === undefined) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      return val;
    },
    realpathSync(p) {
      const hit = realMap.get(norm(p));
      if (hit) return hit;
      return p;
    },
  };
}

// ============================================================================
// Issue #297 — Explicit Tier-1 vs Tier-2 Support Matrix & Contract Tests
// ============================================================================

test('#297: catalog encodes explicit tier (1 | 2) on every harness and normalizes customHarnesses', () => {
  const expectedTier1 = ['claude', 'codex', 'cursor', 'opencode', 'gemini'];
  assert.deepEqual([...TIER_1_HARNESS_IDS], expectedTier1);

  const tier1Ids = HARNESS_CATALOG.filter((h) => h.tier === 1).map((h) => h.id).sort();
  assert.deepEqual(tier1Ids, [...expectedTier1].sort());

  const tier2 = HARNESS_CATALOG.filter((h) => h.tier === 2);
  assert.equal(tier1Ids.length + tier2.length, HARNESS_CATALOG.length);
  for (const h of HARNESS_CATALOG) {
    assert.ok(h.tier === 1 || h.tier === 2, `Catalog entry ${h.id} must have tier 1 or 2`);
  }

  // normalizeSupportTier strictly returns 1 or 2
  assert.equal(normalizeSupportTier(1), 1);
  assert.equal(normalizeSupportTier(2), 2);
  assert.equal(normalizeSupportTier(3), 2);
  assert.equal(normalizeSupportTier('1'), 2);
  assert.equal(normalizeSupportTier(null, 1), 1);

  // getEffectiveCatalog defaults custom harnesses to tier 2 and normalizes invalid tier overrides
  const effective = getEffectiveCatalog([
    { id: 'my-agent', name: 'My Agent' },
    { id: 'my-tier1', name: 'My Tier1', tier: 1 },
    { id: 'my-invalid', name: 'My Invalid', tier: 99 },
    { id: 'claude', name: 'Claude Code Custom', tier: 'bad' },
  ]);
  assert.equal(effective.find((h) => h.id === 'my-agent')?.tier, 2);
  assert.equal(effective.find((h) => h.id === 'my-tier1')?.tier, 1);
  assert.equal(effective.find((h) => h.id === 'my-invalid')?.tier, 2);
  assert.equal(effective.find((h) => h.id === 'claude')?.tier, 1);

  // Registry payload normalizes harness tier consistently across live and cached reloads (1 -> 1; 2 / omitted / invalid -> 2)
  const validated = validateRegistryPayload({
    schemaVersion: 2,
    updatedAt: '2026-12-08',
    harnesses: [
      { id: 't1', name: 'T1', tier: 1 },
      { id: 't2', name: 'T2' },
      { id: 'tbad', name: 'TBad', tier: 3 },
    ],
  });
  assert.equal(validated.harnesses[0].tier, 1);
  assert.equal(validated.harnesses[1].tier, 2);
  assert.equal(validated.harnesses[2].tier, 2);
});

test('#297: scanHostHarnesses and hm status --json surface tier on every harness (100% offline & config-isolated)', async () => {
  const isoTmp = makeTempDir('hm-status-tier-');
  try {
    const isoHome = path.join(isoTmp, 'home');
    const isoAppData = path.join(isoTmp, 'appdata');
    const isoLocalAppData = path.join(isoTmp, 'localappdata');
    const isoCfgDir = path.join(isoLocalAppData, 'harness-mgr');
    for (const d of [isoHome, isoAppData, isoLocalAppData, isoCfgDir]) {
      fs.mkdirSync(d, { recursive: true });
    }

    const { harnesses } = await scanHostHarnesses({
      disableHostDiscoveryRoots: true,
      skipCacheWrite: true,
      cacheDir: isoCfgDir,
      config: {},
    });
    assert.ok(harnesses.length >= 18);
    for (const h of harnesses) {
      assert.ok(h.tier === 1 || h.tier === 2, `Scanned harness ${h.id} must expose tier 1 | 2`);
    }
    for (const id of TIER_1_HARNESS_IDS) {
      assert.equal(harnesses.find((h) => h.id === id)?.tier, 1);
    }

    // Seed offline config + fresh version cache entries for every catalog source so hm status makes zero network calls
    const offlineCfg = JSON.stringify({ registryUrl: 'https://127.0.0.1:1/registry.json', detectDesktopApps: false });
    fs.writeFileSync(path.join(isoCfgDir, 'config.json'), offlineCfg, 'utf8');

    const now = Math.trunc(Date.now());
    const seededCache = { schemaVersion: 2, installedById: {}, binaryVersions: {} };
    for (const item of getEffectiveCatalog()) {
      const src = item?.latestSource;
      if (src && src.type !== 'none') {
        if (src.type === 'npm' && typeof src.pkg === 'string' && src.pkg.trim()) {
          seededCache[`npm:${src.pkg.trim()}`] = { version: '1.0.0', ts: now };
        } else if (src.type === 'pypi' && typeof src.pkg === 'string' && src.pkg.trim()) {
          seededCache[`pypi:${src.pkg.trim()}`] = { version: '1.0.0', ts: now };
        } else if (src.type === 'github' && typeof src.repo === 'string' && src.repo.trim()) {
          seededCache[`github:${src.repo.trim()}`] = { version: '1.0.0', ts: now };
        }
      }
      for (const pkg of item?.npmPackages || []) {
        if (typeof pkg === 'string' && pkg.trim()) {
          seededCache[`npm:${pkg.trim()}`] = { version: '1.0.0', ts: now };
        }
      }
    }
    writeVersionCache(seededCache, { cacheDir: isoCfgDir });

    const minimalPath =
      process.platform === 'win32'
        ? [path.dirname(process.execPath), path.join(process.env.SystemRoot || 'C:\\Windows', 'System32')].join(path.delimiter)
        : [path.dirname(process.execPath), '/usr/bin', '/bin'].join(path.delimiter);

    const env = {
      ...(process.platform === 'win32'
        ? {
            SystemRoot: process.env.SystemRoot || 'C:\\Windows',
            WINDIR: process.env.WINDIR || 'C:\\Windows',
            COMSPEC: process.env.COMSPEC || 'C:\\Windows\\System32\\cmd.exe',
            PATHEXT: process.env.PATHEXT || '.COM;.EXE;.BAT;.CMD',
            TEMP: isoTmp,
            TMP: isoTmp,
          }
        : { TMPDIR: isoTmp }),
      HOME: isoHome,
      USERPROFILE: isoHome,
      APPDATA: isoAppData,
      LOCALAPPDATA: isoLocalAppData,
      XDG_CONFIG_HOME: isoLocalAppData,
      XDG_CACHE_HOME: isoLocalAppData,
      HM_CONFIG_DIR: isoCfgDir,
      HM_NO_AUTO_BACKUP: '1',
      PATH: minimalPath,
      ...(process.platform === 'win32' ? { Path: minimalPath } : {}),
      NO_COLOR: '1',
    };
    const stdout = execFileSync(process.execPath, [BIN_PATH, 'status', '--json', '--no-desktop', '--no-input'], {
      cwd: isoTmp,
      env,
      encoding: 'utf8',
      timeout: 15000,
    });
    const parsed = JSON.parse(stdout);
    assert.ok(Array.isArray(parsed.harnesses) && parsed.harnesses.length >= 18);
    for (const h of parsed.harnesses) {
      assert.ok(h.tier === 1 || h.tier === 2, `hm status --json harness ${h.id} must include tier`);
    }
    for (const id of TIER_1_HARNESS_IDS) {
      assert.equal(parsed.harnesses.find((h) => h.id === id)?.tier, 1);
    }
  } finally {
    rmTemp(isoTmp);
  }
});

test('#297: Tier-1 contract — config parsing, MCP discovery, instruction rules, and doctor checks for all 5 Tier-1 harnesses', () => {
  const tmp = makeTempDir('hm-tier1-contract-');
  try {
    const home = path.join(tmp, 'home');
    const cwd = path.join(tmp, 'repo');
    const appData = path.join(tmp, 'appdata');
    const binDir = path.join(tmp, 'bin');
    fs.mkdirSync(home, { recursive: true });
    fs.mkdirSync(cwd, { recursive: true });
    fs.mkdirSync(appData, { recursive: true });
    fs.mkdirSync(binDir, { recursive: true });

    // Create a real mock MCP server executable on our isolated PATH
    const mcpExeName = process.platform === 'win32' ? 'mock-mcp.cmd' : 'mock-mcp';
    const mcpExePath = path.join(binDir, mcpExeName);
    fs.writeFileSync(mcpExePath, process.platform === 'win32' ? '@echo off\r\n' : '#!/bin/sh\n', 'utf8');
    if (process.platform !== 'win32') fs.chmodSync(mcpExePath, 0o755);

    // 1. Write valid configs + MCP definitions + auth files for ALL 5 Tier-1 harnesses
    writeFileEnsure(
      path.join(home, '.claude.json'),
      JSON.stringify({ mcpServers: { shared: { command: 'mock-mcp', args: [] } } }, null, 2)
    );
    writeFileEnsure(path.join(home, '.claude', 'settings.json'), JSON.stringify({ theme: 'dark' }, null, 2));
    writeFileEnsure(path.join(home, '.claude', '.credentials.json'), '{}');

    writeFileEnsure(
      path.join(home, '.codex', 'config.toml'),
      'model = "o3"\n\n[mcp_servers.shared]\ncommand = "mock-mcp"\n'
    );
    writeFileEnsure(path.join(home, '.codex', 'auth.json'), '{}');

    writeFileEnsure(
      path.join(home, '.cursor', 'mcp.json'),
      JSON.stringify({ mcpServers: { shared: { command: 'mock-mcp' }, brokenCursor: { command: 'definitely-missing-mcp-bin' } } }, null, 2)
    );
    writeFileEnsure(path.join(home, '.cursor', 'auth.json'), '{}');

    writeFileEnsure(
      path.join(home, '.config', 'opencode', 'opencode.json'),
      JSON.stringify({ mcp: { shared: { type: 'local', command: ['mock-mcp'] } } }, null, 2)
    );
    writeFileEnsure(
      path.join(home, '.config', 'opencode', 'opencode.jsonc'),
      '// OpenCode JSONC config\n{\n  "model": "anthropic/claude-sonnet-4"\n}\n'
    );
    writeFileEnsure(path.join(home, '.local', 'share', 'opencode', 'auth.json'), '{}');

    writeFileEnsure(
      path.join(home, '.gemini', 'settings.json'),
      JSON.stringify({ mcpServers: { shared: { command: 'mock-mcp' } } }, null, 2)
    );
    writeFileEnsure(path.join(home, '.gemini', 'oauth_creds.json'), '{}');

    // 2. Write instruction / rules files for all 5 Tier-1 harnesses (including CLAUDE.md + AGENTS.md shadowing)
    writeFileEnsure(path.join(home, '.claude', 'CLAUDE.md'), '# Global Claude rules\nBe concise.\n');
    writeFileEnsure(path.join(home, '.codex', 'AGENTS.md'), '# Global Codex rules\nVerify tests.\n');
    writeFileEnsure(path.join(home, '.config', 'opencode', 'AGENTS.md'), '# Global OpenCode rules\nKeep diffs small.\n');
    writeFileEnsure(path.join(home, '.gemini', 'GEMINI.md'), '# Global Gemini rules\nCheck types.\n');
    writeFileEnsure(path.join(cwd, 'CLAUDE.md'), '# Repo Claude rules\nNo import of AGENTS.\n');
    writeFileEnsure(path.join(cwd, 'AGENTS.md'), '# Repo Agents rules\nShared instructions for Codex, OpenCode, Cursor.\n');
    writeFileEnsure(
      path.join(cwd, '.cursor', 'rules', 'typescript.mdc'),
      '---\ndescription: TypeScript rules\n---\nAlways typecheck.\n'
    );

    // Contract A: Config syntax validation covers all 5 Tier-1 harnesses (valid)
    const syntaxResults = validateConfigSyntax({ homeDir: home, cwd, xdgConfigHome: path.join(home, '.config') });
    const checkedHarnesses = new Set(syntaxResults.map((r) => r.harness));
    for (const id of TIER_1_HARNESS_IDS) {
      assert.ok(checkedHarnesses.has(id), `validateConfigSyntax must check Tier-1 harness "${id}"`);
      const harnessResults = syntaxResults.filter((r) => r.harness === id);
      assert.ok(
        harnessResults.every((r) => r.valid === true),
        `Valid Tier-1 configs for "${id}" must pass syntax validation: ${JSON.stringify(harnessResults)}`
      );
    }

    // Contract B: MCP discovery & sync matrix covers all 5 Tier-1 harnesses
    const mcpRes = scanHarnessConfigsAndMcps({
      home,
      appData,
      hermesHome: path.join(home, '.hermes'),
      opts: { pathEnv: binDir, installedHarnesses: [...TIER_1_HARNESS_IDS] },
    });
    for (const id of TIER_1_HARNESS_IDS) {
      const cfgSummary = mcpRes.configs.find((c) => c.id === id);
      assert.ok(cfgSummary?.configured, `Tier-1 harness "${id}" must be detected as configured`);
      assert.ok(cfgSummary?.hasAuth, `Tier-1 harness "${id}" must detect auth presence`);
      assert.ok(
        mcpRes.mcpServers.some((s) => s.harnessId === id && s.name === 'shared' && !s.broken),
        `Tier-1 harness "${id}" must discover healthy "shared" MCP server`
      );
    }
    const sharedGroup = mcpRes.mcpGroups.find((g) => g.canonicalName === 'shared');
    assert.ok(sharedGroup, 'mcpGroups must group "shared" MCP across all 5 Tier-1 harnesses');
    assert.deepEqual([...sharedGroup.harnesses].sort(), [...TIER_1_HARNESS_IDS].sort());
    assert.deepEqual(sharedGroup.missingHarnesses, []);

    // Contract C: Instruction rules & Cursor .cursor/rules discovery + shadowing hygiene
    const rules = scanRulesFiles({ homeDir: home, cwd });
    for (const hId of ['claude', 'codex', 'opencode', 'gemini']) {
      assert.ok(
        rules.some((r) => r.harnessId === hId),
        `scanRulesFiles must discover instruction file for Tier-1 harness "${hId}"`
      );
    }
    assert.ok(rules.some((r) => r.scope === 'workspace' && r.fileName === 'AGENTS.md'));

    const hooksAndRules = scanHooksAndPlugins({ homeDir: home, cwd });
    assert.ok(
      hooksAndRules.some((h) => h.harness === 'cursor' && h.event === 'rule' && h.path.endsWith('typescript.mdc')),
      'scanHooksAndPlugins must discover Cursor .cursor/rules/*.mdc files'
    );

    const tier1Harnesses = TIER_1_HARNESS_IDS.map((id) => ({
      ...getHarnessById(id),
      installed: true,
      inPath: true,
      health: 'ok',
      installedVersion: '1.0.0',
      duplicates: [],
    }));

    const hygiene = checkInstructionAndRulesHygiene({
      homeDir: home,
      cwd,
      xdgConfigHome: path.join(home, '.config'),
      harnesses: tier1Harnesses,
    });
    assert.ok(
      hygiene.items.some((it) => it.kind === 'instruction-shadowing'),
      'checkInstructionAndRulesHygiene must flag CLAUDE.md shadowing AGENTS.md'
    );

    // Contract D: Full Doctor diagnostics detects broken MCP + invalid config syntax across all 5 Tier-1 harnesses
    const diagHealthy = runDoctorDiagnostics({
      harnesses: tier1Harnesses,
      ecosystem: {
        configs: mcpRes.configs,
        mcpServers: mcpRes.mcpServers,
        mcpGroups: mcpRes.mcpGroups,
        lsps: [],
        skills: [],
        hooks: hooksAndRules,
        rules,
      },
      homeDir: home,
      cwd,
      xdgConfigHome: path.join(home, '.config'),
      pathEnv: binDir,
      env: {},
    });
    assert.equal(diagHealthy.summary.configsInvalid, 0);
    assert.ok(
      diagHealthy.items.some((it) => it.kind === 'mcp-broken' && /brokenCursor/i.test(it.title)),
      'Doctor must report broken Cursor MCP server'
    );
    assert.ok(
      diagHealthy.items.some((it) => it.kind === 'instruction-shadowing'),
      'Doctor must surface Tier-1 instruction shadowing diagnostic'
    );

    // Corrupt all 5 Tier-1 configs and verify syntax error detection for each
    writeFileEnsure(path.join(home, '.claude.json'), '{ invalid json');
    writeFileEnsure(path.join(home, '.codex', 'config.toml'), '[unterminated\nkey = "val');
    writeFileEnsure(path.join(home, '.cursor', 'mcp.json'), '{ "mcpServers": [ }');
    writeFileEnsure(path.join(home, '.config', 'opencode', 'opencode.jsonc'), '{ "bad": }');
    writeFileEnsure(path.join(home, '.gemini', 'settings.json'), '{ broken');

    const invalidSyntax = validateConfigSyntax({ homeDir: home, cwd, xdgConfigHome: path.join(home, '.config') });
    for (const id of TIER_1_HARNESS_IDS) {
      assert.ok(
        invalidSyntax.some((r) => r.harness === id && r.valid === false && r.status === 'invalid'),
        `Corrupted config for Tier-1 harness "${id}" must be flagged invalid`
      );
    }
  } finally {
    rmTemp(tmp);
  }
});

// ============================================================================
// Issue #313 — Package-Manager-First Classification & Upgrade Routing
// ============================================================================

test('#1290: Windows shim ownership needs both a nonempty wrapper and a matching target manifest', () => {
  const hit = { command: 'codex', path: 'C:\\Tools\\codex.cmd', dir: 'C:\\Tools', ext: '.cmd' };
  const wrapper = '"node" "D:\\Packages\\node_modules\\@openai\\codex\\bin\\codex.js" %*\r\n';
  const classify = (text, name) => classifyInstall(hit, getHarnessById('codex'), new Map(), null, {
    platform: 'win32',
    homeDir: 'C:\\Home',
    fs: makeMockFs({ files: {
      [hit.path]: text,
      'D:\\Packages\\node_modules\\@openai\\codex\\package.json': JSON.stringify({ name, version: '1.2.3' }),
    } }),
  });
  assert.notEqual(classify('', '@openai/codex').packageManager, 'npm');
  assert.notEqual(classify(wrapper, 'other').packageManager, 'npm');
  const result = classify(wrapper, '@openai/codex');
  assert.equal(result.npmPrefix, 'D:\\Packages');
  assert.equal(result.localVersion, '1.2.3');
});

test('#313: classifyInstall detects Scoop shims, apps, $SCOOP, and $SCOOP_GLOBAL across harnesses', () => {
  const opencode = getHarnessById('opencode');
  const codex = getHarnessById('codex');
  const claude = getHarnessById('claude');
  const gemini = getHarnessById('gemini');

  // 1. Default ~/scoop/shims with .shim file + manifest.json
  const scoopFs = makeMockFs({
    files: {
      'C:\\Users\\alice\\scoop\\shims\\opencode.shim':
        'path = C:\\Users\\alice\\scoop\\apps\\opencode\\current\\opencode.exe\r\n',
      'C:\\Users\\alice\\scoop\\apps\\opencode\\current\\manifest.json': JSON.stringify({ version: '1.19.6' }),
      'C:\\Users\\alice\\scoop\\shims\\opencode2.cmd':
        '@echo off\r\n"%~dp0..\\apps\\opencode2\\current\\opencode.exe" %*\r\n',
    },
  });

  const ocShimMeta = classifyInstall(
    { command: 'opencode', path: 'C:\\Users\\alice\\scoop\\shims\\opencode.exe', dir: 'C:\\Users\\alice\\scoop\\shims' },
    opencode,
    new Map(),
    null,
    { platform: 'win32', homeDir: 'C:\\Users\\alice', fs: scoopFs }
  );
  assert.equal(ocShimMeta.source, 'scoop');
  assert.equal(ocShimMeta.packageManager, 'scoop');
  assert.equal(ocShimMeta.packageName, 'opencode');
  assert.equal(ocShimMeta.localVersion, '1.19.6');

  // 2. Scoop .cmd shim for versions/opencode2
  const oc2Meta = classifyInstall(
    { command: 'opencode2', path: 'C:\\Users\\alice\\scoop\\shims\\opencode2.cmd', dir: 'C:\\Users\\alice\\scoop\\shims' },
    opencode,
    new Map(),
    null,
    { platform: 'win32', homeDir: 'C:\\Users\\alice', fs: scoopFs }
  );
  assert.equal(oc2Meta.source, 'scoop');
  assert.equal(oc2Meta.packageName, 'opencode2');

  // 3. Direct ~/scoop/apps/<pkg>/current binary
  const codexAppMeta = classifyInstall(
    { command: 'codex', path: 'C:\\Users\\alice\\scoop\\apps\\codex\\current\\codex.exe', dir: 'C:\\Users\\alice\\scoop\\apps\\codex\\current' },
    codex,
    new Map(),
    null,
    { platform: 'win32', homeDir: 'C:\\Users\\alice', fs: makeMockFs() }
  );
  assert.equal(codexAppMeta.source, 'scoop');
  assert.equal(codexAppMeta.packageName, 'codex');

  // 4. Custom $SCOOP path (without the word "scoop" in path)
  const customScoopFs = makeMockFs({
    files: {
      'D:\\pkg-root\\shims\\claude.shim': 'path = ..\\apps\\claude-code\\current\\claude.exe\n',
    },
  });
  const claudeCustomScoop = classifyInstall(
    { command: 'claude', path: 'D:\\pkg-root\\shims\\claude.exe', dir: 'D:\\pkg-root\\shims' },
    claude,
    new Map(),
    null,
    { platform: 'win32', homeDir: 'C:\\Users\\alice', env: { SCOOP: 'D:\\pkg-root' }, fs: customScoopFs }
  );
  assert.equal(claudeCustomScoop.source, 'scoop');
  assert.equal(claudeCustomScoop.packageName, 'claude-code');

  // 5. Custom $SCOOP_GLOBAL path preserves global scope
  const geminiGlobalScoop = classifyInstall(
    { command: 'gemini', path: 'E:\\global-pkgs\\apps\\gemini-cli\\current\\gemini.exe', dir: 'E:\\global-pkgs\\apps\\gemini-cli\\current' },
    gemini,
    new Map(),
    null,
    { platform: 'win32', homeDir: 'C:\\Users\\alice', env: { SCOOP_GLOBAL: 'E:\\global-pkgs' }, fs: makeMockFs() }
  );
  assert.equal(geminiGlobalScoop.source, 'scoop');
  assert.equal(geminiGlobalScoop.packageName, 'gemini-cli');
  assert.equal(geminiGlobalScoop.scoopScope, 'global');

  // 6. Drive-root-only SCOOP=C:\ and relative env roots must NOT be trusted for off-PATH discovery or classification
  const notScoop = classifyInstall(
    { command: 'codex', path: 'C:\\Tools\\codex.exe', dir: 'C:\\Tools' },
    codex,
    new Map(),
    null,
    { platform: 'win32', homeDir: 'C:\\Users\\alice', env: { SCOOP: 'C:\\' }, fs: makeMockFs() }
  );
  assert.notEqual(notScoop.source, 'scoop');

  const posixDirsWithRelativeEnv = getKnownInstallDirs(null, {
    platform: 'linux',
    homeDir: '/home/alice',
    env: { PNPM_HOME: '\\tools', VOLTA_HOME: './volta', BUN_INSTALL: '../bun' },
  });
  assert.ok(!posixDirsWithRelativeEnv.includes('\\tools'), 'Backslash-relative PNPM_HOME must never enter POSIX discovery');
  assert.ok(!posixDirsWithRelativeEnv.some((d) => !d.startsWith('/')), 'POSIX discovery dirs must all be absolute');

  // Scoop-hosted Node.js global npm shim (scoop/apps/nodejs/current/codex.cmd) MUST classify as npm, NOT scoop nodejs!
  const scoopNodeFs = makeMockFs({
    files: {
      'C:\\Users\\alice\\scoop\\apps\\nodejs\\current\\codex.cmd':
        '"node" "%dp0%\\node_modules\\@openai\\codex\\bin\\codex.js" %*\r\n',
      'C:\\Users\\alice\\scoop\\apps\\nodejs\\current\\node_modules\\@openai\\codex\\package.json':
        JSON.stringify({ name: '@openai/codex', version: '0.174.0' }),
    },
  });
  const codexInScoopNode = classifyInstall(
    {
      command: 'codex',
      path: 'C:\\Users\\alice\\scoop\\apps\\nodejs\\current\\codex.cmd',
      dir: 'C:\\Users\\alice\\scoop\\apps\\nodejs\\current',
      ext: '.cmd',
    },
    codex,
    new Map(),
    null,
    { platform: 'win32', homeDir: 'C:\\Users\\alice', fs: scoopNodeFs }
  );
  assert.equal(codexInScoopNode.source, 'npm (@openai/codex)');
  assert.equal(codexInScoopNode.packageManager, 'npm');
  assert.equal(codexInScoopNode.npmPrefix, 'C:\\Users\\alice\\scoop\\apps\\nodejs\\current');

  const winDirsWithRelativeEnv = getKnownInstallDirs(null, {
    platform: 'win32',
    homeDir: 'C:\\Users\\alice',
    env: { SCOOP: 'relative-scoop', SCOOP_GLOBAL: '..\\global', PNPM_HOME: 'tools', VOLTA_HOME: 'volta', BUN_INSTALL: 'bun' },
  });
  assert.ok(!winDirsWithRelativeEnv.includes('relative-scoop\\shims'));
  assert.ok(!winDirsWithRelativeEnv.includes('tools'));

  // Scoop package that bundles its own JS/node_modules (e.g. gemini-cli) MUST stay owned by Scoop!
  const scoopBundledJsFs = makeMockFs({
    files: {
      'C:\\Users\\alice\\scoop\\apps\\gemini-cli\\current\\gemini.cmd':
        '"node" "%dp0%\\node_modules\\@google\\gemini-cli\\dist\\index.js" %*\r\n',
      'C:\\Users\\alice\\scoop\\apps\\gemini-cli\\current\\node_modules\\@google\\gemini-cli\\package.json':
        JSON.stringify({ name: '@google/gemini-cli', version: '0.72.1' }),
    },
  });
  const geminiScoopBundled = classifyInstall(
    {
      command: 'gemini',
      path: 'C:\\Users\\alice\\scoop\\apps\\gemini-cli\\current\\gemini.cmd',
      dir: 'C:\\Users\\alice\\scoop\\apps\\gemini-cli\\current',
      ext: '.cmd',
    },
    gemini,
    new Map(),
    null,
    { platform: 'win32', homeDir: 'C:\\Users\\alice', fs: scoopBundledJsFs }
  );
  assert.equal(geminiScoopBundled.source, 'scoop');
  assert.equal(geminiScoopBundled.packageName, 'gemini-cli');

  // 7. getKnownInstallDirs includes valid absolute $SCOOP\shims and $SCOOP_GLOBAL\shims on Windows
  const winDirs = getKnownInstallDirs(null, {
    platform: 'win32',
    homeDir: 'C:\\Users\\alice',
    env: { SCOOP: 'D:\\my-scoop', SCOOP_GLOBAL: 'E:\\global-scoop' },
  });
  assert.ok(winDirs.includes('D:\\my-scoop\\shims'));
  assert.ok(winDirs.includes('E:\\global-scoop\\shims'));
  assert.ok(winDirs.includes('C:\\Users\\alice\\scoop\\shims'));
});

test('#313: classifyInstall detects WinGet, Homebrew Cellar/Caskroom vs Brew-Node npm, pnpm, Volta, Bun, nvm/fnm, and app/IDE bundles', () => {
  const codex = getHarnessById('codex');
  const opencode = getHarnessById('opencode');
  const gemini = getHarnessById('gemini');

  // WinGet Links symlink resolving into WinGet\Packages\<PkgId>_...
  const wingetFs = makeMockFs({
    realpaths: {
      'C:\\Users\\alice\\AppData\\Local\\Microsoft\\WinGet\\Links\\codex.exe':
        'C:\\Users\\alice\\AppData\\Local\\Microsoft\\WinGet\\Packages\\OpenAI.Codex_Microsoft.Winget.Source_8wekyb3d8bbwe\\codex.exe',
    },
  });
  const codexWinget = classifyInstall(
    {
      command: 'codex',
      path: 'C:\\Users\\alice\\AppData\\Local\\Microsoft\\WinGet\\Links\\codex.exe',
      dir: 'C:\\Users\\alice\\AppData\\Local\\Microsoft\\WinGet\\Links',
    },
    codex,
    new Map(),
    null,
    { platform: 'win32', homeDir: 'C:\\Users\\alice', fs: wingetFs }
  );
  assert.equal(codexWinget.source, 'winget');
  assert.equal(codexWinget.packageManager, 'winget');
  assert.equal(codexWinget.packageName, 'OpenAI.Codex');

  // WinGet Packages direct path for OpenCode
  const ocWinget = classifyInstall(
    {
      command: 'opencode',
      path: 'C:\\Users\\alice\\AppData\\Local\\Microsoft\\WinGet\\Packages\\Anomaly.OpenCode_Microsoft.Winget.Source_8wekyb3d8bbwe\\opencode.exe',
      dir: 'C:\\Users\\alice\\AppData\\Local\\Microsoft\\WinGet\\Packages\\Anomaly.OpenCode_Microsoft.Winget.Source_8wekyb3d8bbwe',
    },
    opencode,
    new Map(),
    null,
    { platform: 'win32', homeDir: 'C:\\Users\\alice', fs: makeMockFs() }
  );
  assert.equal(ocWinget.source, 'winget');
  assert.equal(ocWinget.packageName, 'Anomaly.OpenCode');

  // WinGet machine-scope portable install (%ProgramFiles%\WinGet\Packages & Links without Microsoft segment)
  const machineWingetFs = makeMockFs({
    realpaths: {
      'C:\\Program Files\\WinGet\\Links\\codex.exe':
        'C:\\Program Files\\WinGet\\Packages\\OpenAI.Codex_Microsoft.Winget.Source_8wekyb3d8bbwe\\codex.exe',
    },
  });
  const codexMachineWinget = classifyInstall(
    {
      command: 'codex',
      path: 'C:\\Program Files\\WinGet\\Links\\codex.exe',
      dir: 'C:\\Program Files\\WinGet\\Links',
    },
    codex,
    new Map(),
    null,
    { platform: 'win32', homeDir: 'C:\\Users\\alice', fs: machineWingetFs }
  );
  assert.equal(codexMachineWinget.source, 'winget');
  assert.equal(codexMachineWinget.packageName, 'OpenAI.Codex');

  // Untrusted arbitrary Caskroom prefix must NOT be classified as a trusted Homebrew executable owner
  const spoofedCaskFs = makeMockFs({
    realpaths: { '/tmp/bin/codex': '/tmp/evil/Caskroom/codex/0.174.0/codex' },
  });
  const spoofedCask = classifyInstall(
    { command: 'codex', path: '/tmp/bin/codex', dir: '/tmp/bin' },
    codex,
    new Map(),
    null,
    { platform: 'darwin', homeDir: '/Users/alice', fs: spoofedCaskFs }
  );
  assert.notEqual(spoofedCask.source, 'homebrew');

  // Forwarding Windows wrapper in C:\Tools without local node_modules must NOT claim C:\Tools as npmPrefix
  const forwardingWrapperFs = makeMockFs({
    files: {
      'C:\\Tools\\codex.cmd': '@echo off\r\n"node" "%APPDATA%\\npm\\node_modules\\@openai\\codex\\bin\\codex.js" %*\r\n',
    },
  });
  const forwardingMeta = classifyInstall(
    { command: 'codex', path: 'C:\\Tools\\codex.cmd', dir: 'C:\\Tools', ext: '.cmd' },
    codex,
    new Map(),
    null,
    { platform: 'win32', homeDir: 'C:\\Users\\alice', fs: forwardingWrapperFs }
  );
  assert.notEqual(forwardingMeta.npmPrefix, 'C:\\Tools');

  // pnpm shim with NODE_PATH containing node_modules/.pnpm/... skips .pnpm and extracts opencode-ai
  const pnpmNodePathFs = makeMockFs({
    files: {
      'C:\\Users\\alice\\AppData\\Local\\pnpm\\opencode.cmd':
        '@SET "NODE_PATH=%~dp0\\global\\5\\node_modules\\.pnpm\\node_modules"\r\n"node" "%~dp0\\global\\5\\node_modules\\opencode-ai\\bin\\opencode" %*\r\n',
    },
  });
  const ocPnpmDotSkip = classifyInstall(
    {
      command: 'opencode',
      path: 'C:\\Users\\alice\\AppData\\Local\\pnpm\\opencode.cmd',
      dir: 'C:\\Users\\alice\\AppData\\Local\\pnpm',
      ext: '.cmd',
    },
    opencode,
    new Map(),
    null,
    { platform: 'win32', homeDir: 'C:\\Users\\alice', fs: pnpmNodePathFs }
  );
  assert.equal(ocPnpmDotSkip.npmPackage, 'opencode-ai');

  // Volta shim in ~/.volta/bin while VOLTA_HOME points elsewhere reads metadata from ~/.volta and flags mismatch
  const voltaMismatchFs = makeMockFs({
    files: {
      '/home/alice/.volta/tools/user/bins/codex.json': JSON.stringify({ package: '@openai/codex' }),
      '/opt/new-volta/tools/user/bins/codex.json': JSON.stringify({ package: '@wrong/pkg' }),
    },
  });
  const voltaMismatchMeta = classifyInstall(
    { command: 'codex', path: '/home/alice/.volta/bin/codex', dir: '/home/alice/.volta/bin' },
    codex,
    new Map(),
    null,
    { platform: 'linux', homeDir: '/home/alice', env: { VOLTA_HOME: '/opt/new-volta' }, fs: voltaMismatchFs }
  );
  assert.equal(voltaMismatchMeta.npmPackage, '@openai/codex');
  assert.equal(voltaMismatchMeta.voltaRootMismatch, true);

  // Homebrew Node runtime keg (Cellar/node@22/.../lib/node_modules/@openai/codex) MUST classify as npm, NOT brew node@22!
  const brewNodeKegFs = makeMockFs({
    realpaths: {
      '/opt/homebrew/opt/node@22/bin/codex':
        '/opt/homebrew/Cellar/node@22/22.12.0/lib/node_modules/@openai/codex/bin/codex.js',
    },
  });
  const codexInBrewNodeKeg = classifyInstall(
    { command: 'codex', path: '/opt/homebrew/opt/node@22/bin/codex', dir: '/opt/homebrew/opt/node@22/bin' },
    codex,
    new Map(),
    null,
    { platform: 'darwin', homeDir: '/Users/alice', fs: brewNodeKegFs }
  );
  assert.equal(codexInBrewNodeKeg.source, 'npm (@openai/codex)');
  assert.equal(codexInBrewNodeKeg.packageManager, 'npm');

  // Custom Homebrew Cellar prefix retains brewPrefix so resolveUpdateAction declines bare `brew`
  const customBrewCellarFs = makeMockFs({
    realpaths: {
      '/custom/bin/gemini': '/custom/Cellar/gemini-cli/0.72.1/libexec/lib/node_modules/@google/gemini-cli/dist/index.js',
    },
  });
  const geminiCustomBrew = classifyInstall(
    { command: 'gemini', path: '/custom/bin/gemini', dir: '/custom/bin' },
    gemini,
    new Map(),
    null,
    { platform: 'darwin', homeDir: '/Users/alice', fs: customBrewCellarFs }
  );
  assert.equal(geminiCustomBrew.source, 'homebrew');
  assert.equal(geminiCustomBrew.brewPrefix, '/custom');

  // User-created symlink in /opt/homebrew/bin pointing outside Homebrew (to ~/.local/bin/claude) must NOT classify as homebrew
  const userSymlinkInBrewBinFs = makeMockFs({
    realpaths: { '/opt/homebrew/bin/claude': '/Users/alice/.local/bin/claude' },
  });
  const claudeUserSymlink = classifyInstall(
    { command: 'claude', path: '/opt/homebrew/bin/claude', dir: '/opt/homebrew/bin' },
    getHarnessById('claude'),
    new Map(),
    null,
    { platform: 'darwin', homeDir: '/Users/alice', fs: userSymlinkInBrewBinFs }
  );
  assert.notEqual(claudeUserSymlink.source, 'homebrew');

  // Standalone Windows .exe inside C:\Program Files\nodejs with no npm manifest/shim must NOT be inferred as npm
  const standaloneExeInNodeDir = classifyInstall(
    { command: 'codex', path: 'C:\\Program Files\\nodejs\\codex.exe', dir: 'C:\\Program Files\\nodejs', ext: '.exe' },
    codex,
    new Map(),
    null,
    { platform: 'win32', homeDir: 'C:\\Users\\alice', fs: makeMockFs() }
  );
  assert.equal(standaloneExeInNodeDir.source, 'native installer');

  // PNPM_HOME / BUN_INSTALL mismatch flags managerRootMismatch
  const pnpmMismatch = classifyInstall(
    { command: 'codex', path: '/home/alice/.local/share/pnpm/codex', dir: '/home/alice/.local/share/pnpm' },
    codex,
    new Map(),
    null,
    { platform: 'linux', homeDir: '/home/alice', env: { PNPM_HOME: '/opt/other-pnpm' }, fs: makeMockFs() }
  );
  assert.equal(pnpmMismatch.managerRootMismatch, true);

  // Project-local file: dependency sets localRegistrySpecValid: false
  const localForkFs = makeMockFs({
    files: {
      '/work/fork-app/package.json': JSON.stringify({ devDependencies: { '@openai/codex': 'file:../codex-fork' } }),
      '/work/fork-app/package-lock.json': '{}',
    },
    realpaths: {
      '/work/fork-app/node_modules/.bin/codex': '/work/fork-app/node_modules/@openai/codex/bin/codex.js',
    },
  });
  const localForkCodex = classifyInstall(
    { command: 'codex', path: '/work/fork-app/node_modules/.bin/codex', dir: '/work/fork-app/node_modules/.bin' },
    codex,
    new Map(),
    null,
    { platform: 'linux', homeDir: '/home/alice', fs: localForkFs }
  );
  assert.equal(localForkCodex.localRegistrySpecValid, false);

  // Homebrew Cellar Node-based formula MUST stay homebrew (NOT npm!)
  const brewCellarNodeFs = makeMockFs({
    realpaths: {
      '/opt/homebrew/bin/gemini':
        '/opt/homebrew/Cellar/gemini-cli/0.72.1/libexec/lib/node_modules/@google/gemini-cli/dist/index.js',
    },
  });
  const geminiBrew = classifyInstall(
    { command: 'gemini', path: '/opt/homebrew/bin/gemini', dir: '/opt/homebrew/bin' },
    gemini,
    new Map(),
    null,
    { platform: 'darwin', homeDir: '/Users/alice', fs: brewCellarNodeFs }
  );
  assert.equal(geminiBrew.source, 'homebrew');
  assert.equal(geminiBrew.brewKind, 'formula');
  assert.equal(geminiBrew.packageName, 'gemini-cli');
  assert.equal(geminiBrew.brewPrefix, '/opt/homebrew');

  // Homebrew Caskroom (Intel /usr/local/bin/codex -> /usr/local/Caskroom/codex/...)
  const brewCaskFs = makeMockFs({
    realpaths: {
      '/usr/local/bin/codex': '/usr/local/Caskroom/codex/0.174.0/codex',
    },
  });
  const codexBrewCask = classifyInstall(
    { command: 'codex', path: '/usr/local/bin/codex', dir: '/usr/local/bin' },
    codex,
    new Map(),
    null,
    { platform: 'darwin', homeDir: '/Users/alice', fs: brewCaskFs }
  );
  assert.equal(codexBrewCask.source, 'homebrew');
  assert.equal(codexBrewCask.brewKind, 'cask');
  assert.equal(codexBrewCask.packageName, 'codex');
  assert.equal(codexBrewCask.brewPrefix, '/usr/local');

  // Native codex.exe in a custom dir with a stale sibling codex.cmd must NOT be hijacked as npm
  const staleSiblingFs = makeMockFs({
    files: {
      'D:\\custom-tools\\codex.cmd': '"node" "%dp0%\\node_modules\\@openai\\codex\\bin\\codex.js" %*\r\n',
    },
  });
  const nativeExeWithSiblingCmd = classifyInstall(
    { command: 'codex', path: 'D:\\custom-tools\\codex.exe', dir: 'D:\\custom-tools', ext: '.exe' },
    codex,
    new Map(),
    null,
    { platform: 'win32', homeDir: 'C:\\Users\\alice', fs: staleSiblingFs }
  );
  assert.equal(nativeExeWithSiblingCmd.source, 'binary on PATH');

  // POSIX case-preserving VOLTA_HOME / PNPM_HOME / BUN_INSTALL with uppercase segments
  const upperVolta = classifyInstall(
    { command: 'codex', path: '/opt/Toolchains/V/bin/codex', dir: '/opt/Toolchains/V/bin' },
    codex,
    new Map(),
    null,
    { platform: 'linux', homeDir: '/home/alice', env: { VOLTA_HOME: '/opt/Toolchains/V' }, fs: makeMockFs() }
  );
  assert.equal(upperVolta.packageManager, 'volta');
  const upperBun = classifyInstall(
    { command: 'codex', path: '/opt/Toolchains/Bun/bin/codex', dir: '/opt/Toolchains/Bun/bin' },
    codex,
    new Map(),
    null,
    { platform: 'linux', homeDir: '/home/alice', env: { BUN_INSTALL: '/opt/Toolchains/Bun' }, fs: makeMockFs() }
  );
  assert.equal(upperBun.packageManager, 'bun');

  // Project-local CLI detects pnpm-lock.yaml vs ambiguous lockfiles
  const pnpmProjFs = makeMockFs({
    files: {
      '/work/app/package.json': JSON.stringify({ devDependencies: { '@openai/codex': '^0.174.0' } }),
      '/work/app/pnpm-lock.yaml': 'lockfileVersion: 9.0\n',
      '/work/app/node_modules/@openai/codex/package.json': JSON.stringify({ name: '@openai/codex', version: '0.174.0' }),
    },
    realpaths: {
      '/work/app/node_modules/.bin/codex': '/work/app/node_modules/@openai/codex/bin/codex.js',
    },
  });
  const localPnpmCodex = classifyInstall(
    { command: 'codex', path: '/work/app/node_modules/.bin/codex', dir: '/work/app/node_modules/.bin' },
    codex,
    new Map(),
    null,
    { platform: 'linux', homeDir: '/home/alice', fs: pnpmProjFs }
  );
  assert.equal(localPnpmCodex.source, 'local pnpm (@openai/codex)');
  assert.equal(localPnpmCodex.localPackageManager, 'pnpm');
  assert.equal(localPnpmCodex.localRegistrySpecValid, true);

  const ambiguousProjFs = makeMockFs({
    files: {
      '/work/mixed/package.json': JSON.stringify({ devDependencies: { '@openai/codex': '^0.174.0' } }),
      '/work/mixed/package-lock.json': '{}',
      '/work/mixed/pnpm-lock.yaml': 'lockfileVersion: 9.0\n',
      '/work/mixed/node_modules/@openai/codex/package.json': JSON.stringify({ name: '@openai/codex', version: '0.174.0' }),
    },
    realpaths: {
      '/work/mixed/node_modules/.bin/codex': '/work/mixed/node_modules/@openai/codex/bin/codex.js',
    },
  });
  const localMixedCodex = classifyInstall(
    { command: 'codex', path: '/work/mixed/node_modules/.bin/codex', dir: '/work/mixed/node_modules/.bin' },
    codex,
    new Map(),
    null,
    { platform: 'linux', homeDir: '/home/alice', fs: ambiguousProjFs }
  );
  assert.equal(localMixedCodex.localPackageManager, 'ambiguous');

  // Homebrew-hosted Node global npm (/opt/homebrew/lib/node_modules) MUST stay npm!
  const brewNodeNpmFs = makeMockFs({
    realpaths: {
      '/opt/homebrew/bin/codex': '/opt/homebrew/lib/node_modules/@openai/codex/bin/codex.js',
    },
  });
  const codexBrewNpm = classifyInstall(
    { command: 'codex', path: '/opt/homebrew/bin/codex', dir: '/opt/homebrew/bin' },
    codex,
    new Map(),
    null,
    { platform: 'darwin', homeDir: '/Users/alice', fs: brewNodeNpmFs }
  );
  assert.equal(codexBrewNpm.source, 'npm (@openai/codex)');
  assert.equal(codexBrewNpm.packageManager, 'npm');
  assert.equal(codexBrewNpm.npmPackage, '@openai/codex');

  // Windows nvm-windows / custom npm prefix shim detection via .cmd inspection
  const customNpmFs = makeMockFs({
    files: {
      'C:\\nvm4w\\nodejs\\codex.cmd': '"%_prog%" "%dp0%\\node_modules\\@openai\\codex\\bin\\codex.js" %*\r\n',
      'C:\\nvm4w\\nodejs\\node_modules\\@openai\\codex\\package.json': JSON.stringify({
        name: '@openai/codex',
        version: '0.174.0',
      }),
    },
  });
  const codexNvmWin = classifyInstall(
    { command: 'codex', path: 'C:\\nvm4w\\nodejs\\codex.cmd', dir: 'C:\\nvm4w\\nodejs' },
    codex,
    new Map(),
    null,
    { platform: 'win32', homeDir: 'C:\\Users\\alice', fs: customNpmFs }
  );
  assert.equal(codexNvmWin.source, 'npm (@openai/codex)');
  assert.equal(codexNvmWin.npmPackage, '@openai/codex');
  assert.equal(codexNvmWin.localVersion, '0.174.0');

  // Volta shim with tools/user/bins/codex.json
  const voltaFs = makeMockFs({
    files: {
      '/Users/alice/.volta/tools/user/bins/codex.json': JSON.stringify({ package: '@openai/codex' }),
    },
  });
  const codexVolta = classifyInstall(
    { command: 'codex', path: '/Users/alice/.volta/bin/codex', dir: '/Users/alice/.volta/bin' },
    codex,
    new Map(),
    null,
    { platform: 'darwin', homeDir: '/Users/alice', fs: voltaFs }
  );
  assert.equal(codexVolta.source, 'volta (@openai/codex)');
  assert.equal(codexVolta.packageManager, 'volta');
  assert.equal(codexVolta.npmPackage, '@openai/codex');

  // pnpm global on Windows
  const pnpmFs = makeMockFs({
    files: {
      'C:\\Users\\alice\\AppData\\Local\\pnpm\\opencode.cmd':
        '"node" "%~dp0\\global\\5\\node_modules\\opencode-ai\\bin\\opencode" %*\r\n',
    },
  });
  const ocPnpm = classifyInstall(
    {
      command: 'opencode',
      path: 'C:\\Users\\alice\\AppData\\Local\\pnpm\\opencode.cmd',
      dir: 'C:\\Users\\alice\\AppData\\Local\\pnpm',
    },
    opencode,
    new Map(),
    null,
    { platform: 'win32', homeDir: 'C:\\Users\\alice', fs: pnpmFs }
  );
  assert.equal(ocPnpm.source, 'pnpm (opencode-ai)');
  assert.equal(ocPnpm.packageManager, 'pnpm');
  assert.equal(ocPnpm.npmPackage, 'opencode-ai');

  // Bun global detecting legacy opencode-ai via install/global/package.json
  const bunFs = makeMockFs({
    files: {
      '/Users/alice/.bun/install/global/package.json': JSON.stringify({ dependencies: { 'opencode-ai': '^1.19.6' } }),
    },
  });
  const ocBun = classifyInstall(
    { command: 'opencode', path: '/Users/alice/.bun/bin/opencode', dir: '/Users/alice/.bun/bin' },
    opencode,
    new Map(),
    null,
    { platform: 'darwin', homeDir: '/Users/alice', fs: bunFs }
  );
  assert.equal(ocBun.source, 'bun global');
  assert.equal(ocBun.packageManager, 'bun');
  assert.equal(ocBun.npmPackage, 'opencode-ai');

  // Codex Desktop WindowsApps MSIX bundle
  const codexWinApps = classifyInstall(
    {
      command: 'codex',
      path: 'C:\\Program Files\\WindowsApps\\OpenAI.Codex_0.174.0.0_arm64__hash\\app\\resources\\codex.exe',
      dir: 'C:\\Program Files\\WindowsApps\\OpenAI.Codex_0.174.0.0_arm64__hash\\app\\resources',
    },
    codex,
    new Map(),
    null,
    { platform: 'win32', homeDir: 'C:\\Users\\alice', fs: makeMockFs() }
  );
  assert.equal(codexWinApps.source, 'app bundle (WindowsApps)');
  assert.equal(codexWinApps.packageManager, 'app-bundle');
  assert.match(codexWinApps.managedByApp, /Codex Desktop/i);

  // Codex macOS .app bundle
  const codexMacApp = classifyInstall(
    { command: 'codex', path: '/Applications/Codex.app/Contents/Resources/codex', dir: '/Applications/Codex.app/Contents/Resources' },
    codex,
    new Map(),
    null,
    { platform: 'darwin', homeDir: '/Users/alice', fs: makeMockFs() }
  );
  assert.equal(codexMacApp.source, 'app bundle (.app)');
  assert.equal(codexMacApp.packageManager, 'app-bundle');
  assert.equal(codexMacApp.managedByApp, 'Codex.app');

  // Codex IDE extension (VS Code)
  const codexVscodeExt = classifyInstall(
    {
      command: 'codex',
      path: 'C:\\Users\\alice\\.vscode\\extensions\\openai.chatgpt-0.5.0\\bin\\windows-x86_64\\codex.exe',
      dir: 'C:\\Users\\alice\\.vscode\\extensions\\openai.chatgpt-0.5.0\\bin\\windows-x86_64',
    },
    codex,
    new Map(),
    null,
    { platform: 'win32', homeDir: 'C:\\Users\\alice', fs: makeMockFs() }
  );
  assert.equal(codexVscodeExt.source, 'IDE extension (VS Code)');
  assert.equal(codexVscodeExt.packageManager, 'ide-extension');

  // Standalone Codex Windows installer MUST stay native installer (NOT app-bundle)
  const codexStandaloneWin = classifyInstall(
    {
      command: 'codex',
      path: 'C:\\Users\\alice\\AppData\\Local\\Programs\\OpenAI\\Codex\\bin\\codex.exe',
      dir: 'C:\\Users\\alice\\AppData\\Local\\Programs\\OpenAI\\Codex\\bin',
    },
    codex,
    new Map(),
    null,
    { platform: 'win32', homeDir: 'C:\\Users\\alice', fs: makeMockFs() }
  );
  assert.equal(codexStandaloneWin.source, 'native installer');
  assert.equal(codexStandaloneWin.packageManager, 'native');
});

test('#313: resolveUpdateAction routes package-manager-first and fixes OpenCode 1.x -> 2.x & Codex CLI upgrades', () => {
  // 1. OpenCode 1.x via Scoop -> scoop update opencode (NEVER opencode upgrade --major) + migration note
  const ocScoopV1 = resolveUpdateAction({
    id: 'opencode',
    source: 'scoop',
    packageManager: 'scoop',
    packageName: 'opencode',
    installedVersion: '1.19.6',
    latestVersion: '2.4.6',
  });
  assert.equal(ocScoopV1.cmd, 'scoop');
  assert.deepEqual(ocScoopV1.args, ['update', 'opencode']);
  assert.equal(ocScoopV1.label, 'scoop update opencode');
  assert.match(ocScoopV1.note || '', /scoop uninstall opencode.*npm install -g @opencode\/cli@latest/i);
  assert.ok(!(ocScoopV1.note || '').includes('&&'), 'Scoop PowerShell migration note must avoid && for PS 5.1 compatibility');

  // 1b. OpenCode 1.x via global Scoop -> preserves --global in update args and migration note
  const ocScoopGlobalV1 = resolveUpdateAction({
    id: 'opencode',
    source: 'scoop',
    packageManager: 'scoop',
    packageName: 'opencode',
    scoopScope: 'global',
    installedVersion: '1.19.6',
    latestVersion: '2.4.6',
  });
  assert.equal(ocScoopGlobalV1.cmd, 'scoop');
  assert.deepEqual(ocScoopGlobalV1.args, ['update', 'opencode', '--global']);
  assert.equal(ocScoopGlobalV1.label, 'scoop update opencode --global');
  assert.match(ocScoopGlobalV1.note || '', /scoop uninstall opencode --global/i);

  // 2. OpenCode 2.x via Scoop -> scoop update opencode (no 1.x migration note)
  const ocScoopV2 = resolveUpdateAction({
    id: 'opencode',
    source: 'scoop',
    packageManager: 'scoop',
    packageName: 'opencode',
    installedVersion: '2.4.5',
    latestVersion: '2.4.6',
  });
  assert.deepEqual(ocScoopV2, { label: 'scoop update opencode', cmd: 'scoop', args: ['update', 'opencode'] });

  // 3. OpenCode 1.x via legacy opencode-ai global npm -> ordered uninstall-first manual migration targeting detected npmPrefix
  const ocLegacyNpm = resolveUpdateAction({
    id: 'opencode',
    source: 'npm (opencode-ai)',
    packageManager: 'npm',
    npmPackage: 'opencode-ai',
    npmPrefix: '/custom/npm-prefix',
    installedVersion: '1.19.6',
    latestVersion: '2.4.6',
  });
  assert.equal(ocLegacyNpm.cmd, null);
  assert.equal(
    ocLegacyNpm.label,
    'npm uninstall -g --prefix /custom/npm-prefix opencode-ai && npm install -g --prefix /custom/npm-prefix @opencode/cli@latest'
  );
  assert.match(ocLegacyNpm.note || '', /EEXIST/i);

  // 4. OpenCode 1.x via local npm opencode-ai -> ordered uninstall-first manual migration in packageDir
  const ocLegacyLocal = resolveUpdateAction({
    id: 'opencode',
    source: 'local npm (opencode-ai)',
    packageManager: 'npm',
    localPackageManager: 'npm',
    npmPackage: 'opencode-ai',
    packageDir: 'C:\\Users\\alice\\AppData\\Local\\opencode2',
    installedVersion: '1.19.6',
  });
  assert.equal(ocLegacyLocal.cmd, null);
  assert.match(ocLegacyLocal.label, /npm uninstall opencode-ai && npm install @opencode\/cli@latest/);
  assert.equal(ocLegacyLocal.cwd, 'C:\\Users\\alice\\AppData\\Local\\opencode2');
  assert.match(ocLegacyLocal.note || '', /@opencode\/cli/);

  // 5. OpenCode 1.x via pnpm / Volta / Bun opencode-ai -> ordered uninstall-first manual migrations
  const ocLegacyPnpm = resolveUpdateAction({ id: 'opencode', source: 'pnpm (opencode-ai)', packageManager: 'pnpm', npmPackage: 'opencode-ai', installedVersion: '1.19.6' });
  assert.equal(ocLegacyPnpm.cmd, null);
  assert.equal(ocLegacyPnpm.label, 'pnpm remove -g opencode-ai && pnpm add -g @opencode/cli@latest');

  const ocLegacyVolta = resolveUpdateAction({ id: 'opencode', source: 'volta (opencode-ai)', packageManager: 'volta', npmPackage: 'opencode-ai', installedVersion: '1.19.6' });
  assert.equal(ocLegacyVolta.cmd, null);
  assert.equal(ocLegacyVolta.label, 'volta uninstall opencode-ai && volta install @opencode/cli@latest');

  const ocLegacyBun = resolveUpdateAction({ id: 'opencode', source: 'bun global', packageManager: 'bun', npmPackage: 'opencode-ai', installedVersion: '1.19.6' });
  assert.equal(ocLegacyBun.cmd, null);
  assert.equal(ocLegacyBun.label, 'bun remove -g opencode-ai && bun add -g @opencode/cli@latest');

  // 6. OpenCode via Homebrew (with owning prefix) & WinGet
  assert.deepEqual(
    resolveUpdateAction({ id: 'opencode', source: 'homebrew', packageManager: 'homebrew', packageName: 'opencode', brewKind: 'formula', brewPrefix: '/opt/homebrew' }),
    { label: '/opt/homebrew/bin/brew upgrade opencode', cmd: '/opt/homebrew/bin/brew', args: ['upgrade', 'opencode'] }
  );
  assert.deepEqual(
    resolveUpdateAction({ id: 'opencode', source: 'winget', packageManager: 'winget', packageName: 'Anomaly.OpenCode' }),
    { label: 'winget upgrade --id Anomaly.OpenCode -e', cmd: 'winget', args: ['upgrade', '--id', 'Anomaly.OpenCode', '-e'] }
  );

  // 7. Codex CLI across all install methods (including npmPrefix, Intel Homebrew prefix, project-local pnpm/ambiguous)
  assert.deepEqual(
    resolveUpdateAction({ id: 'codex', source: 'npm (@openai/codex)', npmPackage: '@openai/codex' }),
    { label: 'npm install -g @openai/codex@latest', cmd: 'npm', args: ['install', '-g', '@openai/codex@latest'] }
  );
  assert.deepEqual(
    resolveUpdateAction({ id: 'codex', source: 'npm (@openai/codex)', npmPackage: '@openai/codex', npmPrefix: '/opt/node22' }),
    { label: 'npm install -g --prefix /opt/node22 @openai/codex@latest', cmd: 'npm', args: ['install', '-g', '--prefix', '/opt/node22', '@openai/codex@latest'] }
  );
  assert.deepEqual(
    resolveUpdateAction({ id: 'codex', source: 'homebrew', packageManager: 'homebrew', packageName: 'codex', brewKind: 'cask', brewPrefix: '/usr/local' }),
    { label: '/usr/local/bin/brew upgrade --cask codex', cmd: '/usr/local/bin/brew', args: ['upgrade', '--cask', 'codex'] }
  );
  assert.deepEqual(
    resolveUpdateAction({ id: 'codex', source: 'local pnpm (@openai/codex)', packageManager: 'pnpm', localPackageManager: 'pnpm', npmPackage: '@openai/codex', packageDir: '/work/app' }),
    { label: 'pnpm update @openai/codex --latest (in app)', cmd: 'pnpm', args: ['update', '@openai/codex', '--latest'], cwd: '/work/app' }
  );
  // Project-local pnpm with unknown package NEVER falls through to global pnpm add -g
  const localUnknownPkg = resolveUpdateAction({
    id: 'codex',
    source: 'local pnpm',
    packageManager: 'pnpm',
    localPackageManager: 'pnpm',
    npmPackage: null,
    packageDir: '/work/app',
  });
  assert.equal(localUnknownPkg.cmd, null);
  assert.match(localUnknownPkg.label, /local pnpm/i);

  // OpenCode legacy opencode-ai with unparseable installedVersion ('unknown' / 'timeout') still stays on safe manual migration
  for (const badVer of ['unknown', 'timeout', '']) {
    const ocUnknownVer = resolveUpdateAction({
      id: 'opencode',
      source: 'npm (opencode-ai)',
      packageManager: 'npm',
      npmPackage: 'opencode-ai',
      installedVersion: badVer,
    });
    assert.equal(ocUnknownVer.cmd, null, `opencode-ai with version "${badVer}" must not reinstall legacy opencode-ai`);
    assert.match(ocUnknownVer.label, /npm uninstall -g opencode-ai && npm install -g @opencode\/cli@latest/);
  }

  // Volta root mismatch withholds automated volta install
  const voltaMismatchAct = resolveUpdateAction({
    id: 'codex',
    source: 'volta (@openai/codex)',
    packageManager: 'volta',
    npmPackage: '@openai/codex',
    voltaRootMismatch: true,
  });
  assert.equal(voltaMismatchAct.cmd, null);

  // Untrusted custom brewPrefix withholds automated brew execution
  const untrustedBrewAct = resolveUpdateAction({
    id: 'codex',
    source: 'homebrew',
    packageManager: 'homebrew',
    packageName: 'codex',
    brewKind: 'cask',
    brewPrefix: '/tmp/evil-brew',
  });
  assert.equal(untrustedBrewAct.cmd, null);

  // Global npm alias mismatch & non-registry local spec & pnpm/bun root mismatch all withhold automated mutations
  assert.equal(
    resolveUpdateAction({
      id: 'codex',
      source: 'npm (my-codex-alias)',
      npmPackage: 'my-codex-alias',
      npmPackages: ['@openai/codex'],
    }).cmd,
    null
  );
  assert.equal(
    resolveUpdateAction({
      id: 'codex',
      source: 'local npm (@openai/codex)',
      localPackageManager: 'npm',
      localRegistrySpecValid: false,
      npmPackage: '@openai/codex',
      packageDir: '/work/fork-app',
    }).cmd,
    null
  );
  assert.equal(
    resolveUpdateAction({
      id: 'codex',
      source: 'pnpm (@openai/codex)',
      packageManager: 'pnpm',
      npmPackage: '@openai/codex',
      managerRootMismatch: true,
    }).cmd,
    null
  );
  assert.equal(
    resolveUpdateAction({
      id: 'codex',
      source: 'bun global',
      packageManager: 'bun',
      npmPackage: '@openai/codex',
      managerRootMismatch: true,
    }).cmd,
    null
  );
  const localAmbiguous = resolveUpdateAction({
    id: 'codex',
    source: 'local package (@openai/codex)',
    packageManager: 'local-ambiguous',
    localPackageManager: 'ambiguous',
    npmPackage: '@openai/codex',
    packageDir: '/work/mixed',
  });
  assert.equal(localAmbiguous.cmd, null);
  assert.match(localAmbiguous.note || '', /lockfiles/i);
  assert.deepEqual(
    resolveUpdateAction({ id: 'codex', source: 'winget', packageManager: 'winget', packageName: 'OpenAI.Codex' }),
    { label: 'winget upgrade --id OpenAI.Codex -e', cmd: 'winget', args: ['upgrade', '--id', 'OpenAI.Codex', '-e'] }
  );
  assert.deepEqual(
    resolveUpdateAction({ id: 'codex', source: 'scoop', packageManager: 'scoop', packageName: 'codex' }),
    { label: 'scoop update codex', cmd: 'scoop', args: ['update', 'codex'] }
  );
  assert.deepEqual(
    resolveUpdateAction({ id: 'codex', source: 'native installer', packageManager: 'native' }),
    { label: 'codex update', cmd: 'codex', args: ['update'] }
  );

  const codexDesktopAct = resolveUpdateAction({
    id: 'codex',
    source: 'app bundle (WindowsApps)',
    packageManager: 'app-bundle',
    managedByApp: 'Codex Desktop (Microsoft Store)',
  });
  assert.equal(codexDesktopAct.cmd, null);
  assert.match(codexDesktopAct.label, /Managed by Codex Desktop/i);
  assert.match(codexDesktopAct.note || '', /parent app/i);

  const codexIdeAct = resolveUpdateAction({
    id: 'codex',
    source: 'IDE extension (VS Code)',
    packageManager: 'ide-extension',
    managedByApp: 'VS Code extension',
  });
  assert.equal(codexIdeAct.cmd, null);
  assert.match(codexIdeAct.label, /Managed by VS Code extension/i);

  // 8. Claude Code on Scoop / Homebrew / WinGet routes package-manager-first (never claude update)
  assert.deepEqual(
    resolveUpdateAction({ id: 'claude', source: 'scoop', packageManager: 'scoop', packageName: 'claude-code' }),
    { label: 'scoop update claude-code', cmd: 'scoop', args: ['update', 'claude-code'] }
  );
  assert.deepEqual(
    resolveUpdateAction({ id: 'claude', source: 'homebrew', packageManager: 'homebrew', packageName: 'claude-code', brewKind: 'cask' }),
    { label: 'brew upgrade --cask claude-code', cmd: 'brew', args: ['upgrade', '--cask', 'claude-code'] }
  );
  assert.deepEqual(
    resolveUpdateAction({ id: 'claude', source: 'winget', packageManager: 'winget', packageName: 'Anthropic.ClaudeCode' }),
    { label: 'winget upgrade --id Anthropic.ClaudeCode -e', cmd: 'winget', args: ['upgrade', '--id', 'Anthropic.ClaudeCode', '-e'] }
  );

  // 9. Rejects unsafe / injection package names cleanly
  const badScoop = resolveUpdateAction({ id: 'opencode', source: 'scoop', packageManager: 'scoop', packageName: '--global;whoami', activeCommand: '--bad' });
  assert.equal(badScoop.cmd, null);
  const badBrew = resolveUpdateAction({ id: 'codex', source: 'homebrew', packageManager: 'homebrew', packageName: '../evil.rb' });
  assert.equal(badBrew.cmd, null);
  const badWinget = resolveUpdateAction({ id: 'codex', source: 'winget', packageManager: 'winget', packageName: 'OpenAI.Codex && calc' });
  assert.equal(badWinget.cmd, null);
});

test('#313: buildRemoveAction protects Scoop, WinGet, Homebrew, pnpm, Volta, Bun, IDE extensions, and WindowsApps from raw file deletion', () => {
  assert.equal(buildRemoveAction({ source: 'scoop', packageManager: 'scoop' }, 'C:\\Users\\alice\\scoop\\shims\\opencode.exe'), null);
  assert.equal(buildRemoveAction({ source: 'winget', packageManager: 'winget' }, 'C:\\Users\\alice\\AppData\\Local\\Microsoft\\WinGet\\Links\\codex.exe'), null);
  assert.equal(buildRemoveAction({ source: 'homebrew', packageManager: 'homebrew' }, '/opt/homebrew/bin/opencode'), null);
  assert.equal(buildRemoveAction({ source: 'pnpm (@openai/codex)', packageManager: 'pnpm' }, 'C:\\Users\\alice\\AppData\\Local\\pnpm\\codex.cmd'), null);
  assert.equal(buildRemoveAction({ source: 'volta (@openai/codex)', packageManager: 'volta' }, '/Users/alice/.volta/bin/codex'), null);
  assert.equal(buildRemoveAction({ source: 'bun global', packageManager: 'bun' }, '/Users/alice/.bun/bin/codex'), null);
  assert.equal(buildRemoveAction({ source: 'IDE extension (VS Code)', packageManager: 'ide-extension' }, 'C:\\Users\\alice\\.vscode\\extensions\\openai\\codex.exe'), null);
  assert.equal(
    buildRemoveAction({ source: 'binary on PATH' }, 'C:\\Program Files\\WindowsApps\\OpenAI.Codex_1.0\\app\\resources\\codex.exe'),
    null
  );
});

test('#313: scanHostHarnesses keeps latestSource pointed at @opencode/cli when legacy opencode-ai 1.x is installed', async () => {
  const tmp = makeTempDir('hm-opencode-legacy-');
  try {
    const npmPrefix = path.join(tmp, 'npm-prefix');
    const nmDir = process.platform === 'win32'
      ? path.join(npmPrefix, 'node_modules')
      : path.join(npmPrefix, 'lib', 'node_modules');
    const binDir = process.platform === 'win32' ? npmPrefix : path.join(npmPrefix, 'bin');
    const pkgDir = path.join(nmDir, 'opencode-ai');
    fs.mkdirSync(path.join(pkgDir, 'bin'), { recursive: true });
    fs.mkdirSync(binDir, { recursive: true });
    fs.writeFileSync(
      path.join(pkgDir, 'package.json'),
      JSON.stringify({ name: 'opencode-ai', version: '1.19.6' }),
      'utf8'
    );

    if (process.platform === 'win32') {
      fs.writeFileSync(
        path.join(pkgDir, 'bin', 'opencode.js'),
        'console.log("1.19.6");\n',
        'utf8'
      );
      fs.writeFileSync(
        path.join(binDir, 'opencode.cmd'),
        '@echo off\r\n"%~dp0\\node_modules\\opencode-ai\\bin\\opencode.js" %*\r\n',
        'utf8'
      );
    } else {
      const targetBin = path.join(pkgDir, 'bin', 'opencode');
      fs.writeFileSync(targetBin, '#!/bin/sh\necho "1.19.6"\n', 'utf8');
      fs.chmodSync(targetBin, 0o755);
      fs.symlinkSync(targetBin, path.join(binDir, 'opencode'));
    }

    const { harnesses } = await scanHostHarnesses({
      discoveryRoots: {
        pathDirs: [binDir],
        knownBinDirs: [],
        npmPrefixDirs: [npmPrefix],
        artifactDirs: [],
      },
      config: {},
      cacheDir: path.join(tmp, 'cache'),
      useCachedInstalledOnly: true,
      skipCacheWrite: true,
    });

    const oc = harnesses.find((h) => h.id === 'opencode');
    assert.ok(oc?.installed);
    assert.equal(oc.tier, 1);
    assert.equal(oc.npmPackage, 'opencode-ai');
    assert.equal(oc.installedVersion, '1.19.6');
    assert.deepEqual(
      oc.latestSource,
      { type: 'npm', pkg: '@opencode/cli' },
      'Legacy opencode-ai 1.x must still check @opencode/cli for 2.x updates'
    );
    assert.equal(oc.updateAction?.cmd, null);
    assert.match(oc.updateAction?.label || '', /npm uninstall -g.*opencode-ai.*&&.*npm install -g.*@opencode\/cli@latest/);
    assert.match(oc.updateAction?.note || '', /EEXIST/i);
  } finally {
    rmTemp(tmp);
  }
});
