import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { rmTemp } from '../helpers/rm-temp.js';

import {
  anonymizePackageSource,
  anonymizeReproPath,
  anonymizeReproText,
  assertNoSurvivingSecrets,
  createReproAnonymizer,
  sanitizeWslDistros,
  scanForSurvivingSecrets,
} from '../../src/repro/redact.js';
import {
  buildCycloneDxSbom,
  buildPurl,
  computeSbomNormalizedHash,
  diffCycloneDxSboms,
  getComponentProperty,
  inferMcpPackageSpec,
} from '../../src/repro/cyclonedx.js';
import {
  getLocalSbomPaths,
  maybeUpdateAutoSbom,
  readLocalSbomFile,
  shouldSkipAutoSbom,
} from '../../src/repro/auto-sbom.js';
import {
  gcOrphanedBackupSboms,
  getBackupSnapshotSbomPath,
  readBackupSnapshotSbom,
} from '../../src/repro/backup-sbom.js';
import { captureReproBundle, collectNetworkTlsSignals } from '../../src/repro/capture.js';
import { classifyReproConfigRelPath, inspectReproBundle } from '../../src/repro/inspect.js';
import {
  getReproOverlayDesktopApps,
  getReproOverlayHarnesses,
  getReproOverlayUtilities,
  isConfinedSandboxExecutable,
  isUncPath,
  readReproOverlay,
  resolveSandboxedDiscoveryRoots,
} from '../../src/repro/overlay.js';
import { analyzeStartup } from '../../src/cli/dispatch.js';
import { extractJsonMcpServers } from '../../src/ecosystem/mcp.js';
import {
  buildPosixShimScript,
  buildWindowsCmdShimScript,
  prepareReproSandbox,
  runReproSandboxExec,
  validateReplayExecArgs,
} from '../../src/repro/sandbox.js';
import { extractExecPassthroughArgs } from '../../src/cli/repro.js';
import { parseCliArgs } from '../../src/cli/shared.js';
import { createBackupSnapshot, createBackupSnapshotAsync, deleteBackupSnapshot, pruneBackupStore } from '../../src/backup.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const BIN_PATH = path.join(REPO_ROOT, 'bin', 'hm.js');

function makeTempDir(t, prefix = 'hm-1070-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => rmTemp(dir));
  return dir;
}

function makeCliEnv(root) {
  const home = path.join(root, 'home');
  const cfg = path.join(root, 'config');
  const cache = path.join(root, 'cache');
  const backups = path.join(root, 'backups');
  for (const d of [home, cfg, cache]) fs.mkdirSync(d, { recursive: true });
  return {
    home,
    cfg,
    cache,
    backups,
    env: {
      ...process.env,
      HOME: home,
      USERPROFILE: home,
      XDG_CONFIG_HOME: path.join(home, '.config'),
      XDG_CACHE_HOME: cache,
      APPDATA: path.join(home, 'AppData', 'Roaming'),
      LOCALAPPDATA: path.join(home, 'AppData', 'Local'),
      HM_CONFIG_DIR: cfg,
      HM_CACHE_DIR: cache,
      HM_BACKUP_DIR: backups,
      HM_NO_WELCOME: '1',
      HM_NO_DEPRECATION: '1',
      HM_OFFLINE: '1',
      NO_COLOR: '1',
    },
  };
}

function runHm(args, env, cwd = REPO_ROOT) {
  return spawnSync(process.execPath, [BIN_PATH, ...args], {
    cwd,
    env,
    encoding: 'utf8',
    timeout: 45_000,
    shell: false,
  });
}

// Synthetic secret builders assembled at runtime so test files hold no static secret literals.
const FAKE_ANTHROPIC_KEY = ['sk', 'ant', 'fixture0123456789abcd'].join('-');
const FAKE_GH_TOKEN = ['ghp', 'FixtureToken0123456789abcdef'].join('_');
const FAKE_PEM_BLOCK = [
  '-----BEGIN RSA ' + 'PRIVATE KEY-----',
  'MIIEowIBAAKCAQEAfixturebodyonly0123456789',
  '-----END RSA ' + 'PRIVATE KEY-----',
].join('\n');
const FAKE_JWT = ['eyJhbGciOiJIUzI1NiJ9', 'eyJzdWIiOiJ0ZXN0In0', 'fixtureSignature012345'].join('.');

test('#1070 redact: anonymizes Windows/POSIX env roots, username, hostname, WSL distros, and custom sources', () => {
  const winCtx = createReproAnonymizer({
    platform: 'win32',
    username: 'alexdev',
    hostname: 'CORP-LT-9821.internal.example',
    env: {
      USERPROFILE: 'C:\\Users\\alexdev',
      LOCALAPPDATA: 'C:\\Users\\alexdev\\AppData\\Local',
      APPDATA: 'C:\\Users\\alexdev\\AppData\\Roaming',
      PROGRAMFILES: 'C:\\Program Files',
    },
  });

  assert.equal(anonymizeReproPath('C:\\Users\\alexdev\\AppData\\Local\\Programs\\claude.exe', winCtx), '<LOCALAPPDATA>\\Programs\\claude.exe');
  assert.equal(anonymizeReproPath('C:\\Users\\alexdev\\AppData\\Roaming\\npm\\codex.cmd', winCtx), '<APPDATA>\\npm\\codex.cmd');
  assert.equal(anonymizeReproPath('C:\\Program Files\\Vendor\\App.exe', winCtx), '<PROGRAMFILES>\\Vendor\\App.exe');
  assert.equal(anonymizeReproPath('C:\\Users\\alexdev\\.claude\\settings.json', winCtx), '<HOME>\\.claude\\settings.json');
  assert.equal(
    anonymizeReproText('Host CORP-LT-9821.internal.example ran as alexdev on CORP-LT-9821', winCtx),
    'Host <HOST> ran as <USER> on <HOST>'
  );

  const macCtx = createReproAnonymizer({
    platform: 'darwin',
    username: 'patdev',
    hostname: 'macbook-studio.local',
    env: {
      HOME: '/Users/patdev',
      HOMEBREW_PREFIX: '/opt/homebrew',
    },
  });
  assert.equal(anonymizeReproPath('/opt/homebrew/bin/rg', macCtx), '<HOMEBREW_PREFIX>/bin/rg');
  assert.equal(anonymizeReproPath('/Users/patdev/.codex/config.toml', macCtx), '<HOME>/.codex/config.toml');

  const wsl = sanitizeWslDistros([
    { name: 'ACME-Ubuntu-22.04-Dev', state: 'Running', version: 2, isDefault: true },
    { name: 'CorpFedoraWorkstation', state: 'Stopped', version: 2, isDefault: false },
    { name: 'InternalCustomImage', state: 'Stopped', version: 2, isDefault: false },
  ]);
  assert.deepEqual(wsl, [
    { index: 0, family: 'ubuntu', state: 'Running', version: 2, isDefault: true },
    { index: 1, family: 'fedora', state: 'Stopped', version: 2, isDefault: false },
    { index: 2, family: 'other', state: 'Stopped', version: 2, isDefault: false },
  ]);
  assert.ok(!JSON.stringify(wsl).includes('ACME'));
  assert.ok(!JSON.stringify(wsl).includes('InternalCustomImage'));

  assert.equal(anonymizePackageSource('npm', macCtx), 'npm');
  assert.equal(anonymizePackageSource('winget', macCtx), 'winget');
  assert.equal(anonymizePackageSource('brew', macCtx), 'brew');
  assert.equal(anonymizePackageSource('corp-artifactory-internal', macCtx), 'custom:0');
  assert.equal(anonymizePackageSource('private-winget-feed', macCtx), 'custom:1');
  assert.equal(anonymizePackageSource('corp-artifactory-internal', macCtx), 'custom:0');
});

test('#1070 redact: fail-closed secret scanner catches tokens, PEM keys, JWTs, auth headers, and identity leaks', () => {
  const ctx = createReproAnonymizer({
    platform: 'linux',
    username: 'devuser99',
    hostname: 'buildbox-77',
    env: { HOME: '/home/devuser99' },
  });

  const clean = scanForSurvivingSecrets('{"bomFormat":"CycloneDX","path":"<HOME>/.claude"}', { ctx });
  assert.equal(clean.ok, true);

  for (const sample of [
    `token=${FAKE_ANTHROPIC_KEY}`,
    `auth: ${FAKE_GH_TOKEN}`,
    FAKE_PEM_BLOCK,
    `Authorization: Bearer ${FAKE_JWT}`,
    `https://alice:supersecretpass@proxy.example.com:8080`,
    `host is buildbox-77`,
    `path is /home/devuser99/.config`,
  ]) {
    const res = scanForSurvivingSecrets(sample, { ctx, label: 'fixture' });
    assert.equal(res.ok, false, `expected secret scan to block sample: ${sample.slice(0, 24)}`);
  }

  assert.throws(
    () => assertNoSurvivingSecrets([{ label: 'env.json', text: `{"leaked":"${FAKE_ANTHROPIC_KEY}"}` }], { ctx }),
    (err) => err?.code === 'SECRET_LEAK_BLOCKED' && !String(err.message).includes(FAKE_ANTHROPIC_KEY)
  );
});

test('#1070 cyclonedx: builds spec-compliant 1.6 SBOM with RFC purls, shadowed slots, and deterministic hash/diff', () => {
  assert.equal(buildPurl({ type: 'npm', name: '@anthropic-ai/claude-code', version: '1.2.3' }), 'pkg:npm/%40anthropic-ai/claude-code@1.2.3');
  assert.equal(buildPurl({ type: 'winget', name: 'Anthropic.Claude', version: '2.0.0' }), 'pkg:winget/Anthropic.Claude@2.0.0');
  assert.equal(buildPurl({ type: 'brew', name: 'ripgrep', version: '14.1.0' }), 'pkg:brew/ripgrep@14.1.0');
  assert.equal(buildPurl({ type: 'pypi', name: 'Aider_Chat', version: '0.82.0' }), 'pkg:pypi/aider-chat@0.82.0');
  assert.equal(buildPurl({ type: 'cargo', name: 'fd-find', version: '10.2.0' }), 'pkg:cargo/fd-find@10.2.0');
  assert.equal(buildPurl({ type: 'scoop', name: 'jq', version: '1.7.1' }), 'pkg:scoop/jq@1.7.1');
  assert.equal(buildPurl({ type: 'generic', namespace: 'skill', name: 'brainstorming' }), 'pkg:generic/skill/brainstorming');

  const ctx = createReproAnonymizer({
    platform: 'win32',
    username: 'alexdev',
    hostname: 'WORK-PC-42',
    env: { USERPROFILE: 'C:\\Users\\alexdev', APPDATA: 'C:\\Users\\alexdev\\AppData\\Roaming' },
  });

  const inventory = {
    harnesses: [
      {
        id: 'claude',
        name: 'Claude Code',
        vendor: 'Anthropic',
        installed: true,
        inPath: true,
        activeCommand: 'claude',
        activePath: 'C:\\Users\\alexdev\\AppData\\Roaming\\npm\\claude.cmd',
        installedVersion: '1.2.0',
        packageManager: 'npm',
        npmPackage: '@anthropic-ai/claude-code',
        arch: 'arm64',
        health: 'ok',
        duplicates: [
          {
            command: 'claude',
            path: 'C:\\Users\\alexdev\\.local\\bin\\claude.exe',
            version: '1.1.0',
            source: 'corp-internal-feed',
            offPath: false,
            arch: 'x64',
          },
        ],
      },
    ],
    utilities: [
      { id: 'ripgrep', name: 'ripgrep', installed: true, version: '14.1.0', source: 'winget', packageName: 'BurntSushi.ripgrep.MSVC', activePath: 'C:\\Users\\alexdev\\bin\\rg.exe' },
    ],
    desktopApps: {
      apps: [
        { id: 'claude-desktop', name: 'Claude Desktop', installed: true, version: '0.9.1', source: 'msix', installPath: 'C:\\Program Files\\WindowsApps\\Claude' },
      ],
    },
    ecosystem: {
      mcpServers: [
        { name: 'github', harnessId: 'claude', scope: 'user', command: 'npx', args: ['-y', '@modelcontextprotocol/server-github'], env: { GITHUB_TOKEN: FAKE_GH_TOKEN } },
      ],
      skills: [
        {
          name: 'brainstorming',
          locations: [
            { scope: 'claude', path: 'C:\\Users\\alexdev\\.claude\\skills\\brainstorming', active: true, hash: 'abc123' },
            { scope: 'codex', path: 'C:\\Users\\alexdev\\.codex\\skills\\brainstorming', active: false, hash: 'def456' },
          ],
        },
      ],
    },
    wslDistros: [{ name: 'Corp-Ubuntu-24.04', state: 'Running', version: 2 }],
  };

  const bom1 = buildCycloneDxSbom(inventory, { ctx, platform: 'win32', arch: 'arm64', timestamp: '2026-01-01T00:00:00Z', serialNumber: 'urn:uuid:00000000-0000-4000-8000-000000000001' });
  const bom2 = buildCycloneDxSbom(inventory, { ctx, platform: 'win32', arch: 'arm64', timestamp: '2026-02-02T12:34:56Z', serialNumber: 'urn:uuid:00000000-0000-4000-8000-000000000002' });

  assert.equal(bom1.bomFormat, 'CycloneDX');
  assert.equal(bom1.specVersion, '1.6');
  assert.equal(computeSbomNormalizedHash(bom1), computeSbomNormalizedHash(bom2), 'normalized hash must ignore timestamp and serialNumber');

  const refs = bom1.components.map((c) => c['bom-ref']);
  assert.ok(refs.includes('harness:claude:slot-0'));
  assert.ok(refs.includes('harness:claude:slot-1'));
  assert.ok(refs.includes('utility:ripgrep:slot-0'));
  assert.ok(refs.includes('desktop:claude-desktop:slot-0'));
  assert.ok(refs.includes('mcp:github:claude:slot-0'));
  assert.ok(refs.includes('skill:brainstorming:claude:slot-0'));
  assert.ok(refs.includes('skill:brainstorming:codex:slot-0'));

  const slot0 = bom1.components.find((c) => c['bom-ref'] === 'harness:claude:slot-0');
  const slot1 = bom1.components.find((c) => c['bom-ref'] === 'harness:claude:slot-1');
  assert.equal(getComponentProperty(slot0, 'hm:active'), 'true');
  assert.equal(getComponentProperty(slot1, 'hm:active'), 'false');
  assert.equal(getComponentProperty(slot1, 'hm:source'), 'custom:0');

  const rawJson = JSON.stringify(bom1);
  assert.ok(!rawJson.includes(FAKE_GH_TOKEN), 'MCP env secret must never appear in SBOM');
  assert.ok(!rawJson.includes('alexdev'));
  assert.ok(!rawJson.includes('WORK-PC-42'));
  assert.ok(!rawJson.includes('Corp-Ubuntu'));

  // Test filtering flags
  const filtered = buildCycloneDxSbom(inventory, { ctx, includeDesktop: false, includeMcp: false, includeSkills: false });
  assert.ok(filtered.components.every((c) => ['harness', 'utility'].includes(getComponentProperty(c, 'hm:kind'))));

  // Test SBOM diff
  const nextInv = {
    ...inventory,
    harnesses: [{ ...inventory.harnesses[0], installedVersion: '1.3.0', duplicates: [] }],
  };
  const bomNext = buildCycloneDxSbom(nextInv, { ctx, platform: 'win32', arch: 'arm64' });
  const diff = diffCycloneDxSboms(bom1, bomNext);
  assert.equal(diff.hasChanges, true);
  assert.equal(diff.removed.some((r) => r.bomRef === 'harness:claude:slot-1'), true);
  assert.equal(diff.changed.some((c) => c.bomRef === 'harness:claude:slot-0' && c.toVersion === '1.3.0'), true);
});

test('#1070 auto-sbom & backup attachment: change-only atomic 0600 updates, skip gates, and snapshot bom.cdx.json sidecar', async (t) => {
  const root = makeTempDir(t, 'hm-1070-auto-');
  const cfgDir = path.join(root, 'config');
  const homeDir = path.join(root, 'home');
  const storeDir = path.join(root, 'backups');
  for (const d of [cfgDir, homeDir]) fs.mkdirSync(d, { recursive: true });
  const sampleCfg = path.join(homeDir, '.claude', 'settings.json');
  fs.mkdirSync(path.dirname(sampleCfg), { recursive: true });
  fs.writeFileSync(sampleCfg, '{"theme":"dark"}\n', 'utf8');

  // Skip gates
  assert.equal(shouldSkipAutoSbom({ dryRun: true }).skip, true);
  assert.equal(shouldSkipAutoSbom({ check: true }).skip, true);
  assert.equal(shouldSkipAutoSbom({ env: { HM_NO_CACHE: '1' } }).skip, true);
  assert.equal(shouldSkipAutoSbom({ env: { HM_DISABLE_HOST_DISCOVERY: '1' } }).skip, true);
  assert.equal(shouldSkipAutoSbom({ env: { HM_SANDBOX_ROOT: root } }).skip, true);
  assert.equal(shouldSkipAutoSbom({ env: { HM_REPRO_OVERLAY: path.join(root, 'ov.json') } }).skip, true);
  assert.equal(shouldSkipAutoSbom({ config: { autoSbom: false } }).skip, true);

  const cleanEnv = { HOME: homeDir, HM_CONFIG_DIR: cfgDir };
  const inv1 = { harnesses: [{ id: 'codex', name: 'Codex', installed: true, installedVersion: '0.1.0', source: 'npm', npmPackage: '@openai/codex', activePath: path.join(homeDir, 'bin', 'codex') }], utilities: [] };

  const r1 = maybeUpdateAutoSbom(inv1, { configDir: cfgDir, env: cleanEnv, config: { autoSbom: true } });
  assert.equal(r1.ok, true);
  assert.equal(r1.updated, true);
  assert.equal(r1.rotated, false);

  const paths = getLocalSbomPaths({ configDir: cfgDir });
  assert.ok(fs.existsSync(paths.currentPath));
  assert.ok(!fs.existsSync(paths.prevPath));
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(paths.currentPath).mode & 0o777, 0o600);
  }

  // Second identical run MUST NOT rewrite or rotate
  const r2 = maybeUpdateAutoSbom(inv1, { configDir: cfgDir, env: cleanEnv, config: { autoSbom: true } });
  assert.equal(r2.ok, true);
  assert.equal(r2.updated, false);
  assert.equal(r2.reason, 'unchanged');
  assert.ok(!fs.existsSync(paths.prevPath));

  // Changed inventory rotates sbom.cdx.json -> sbom.prev.cdx.json
  const inv2 = { harnesses: [{ ...inv1.harnesses[0], installedVersion: '0.2.0' }], utilities: [] };
  const r3 = maybeUpdateAutoSbom(inv2, { configDir: cfgDir, env: cleanEnv, config: { autoSbom: true } });
  assert.equal(r3.ok, true);
  assert.equal(r3.updated, true);
  assert.equal(r3.rotated, true);
  assert.ok(fs.existsSync(paths.prevPath));

  const prevDoc = readLocalSbomFile(paths.prevPath);
  const currDoc = readLocalSbomFile(paths.currentPath);
  assert.equal(prevDoc.ok && prevDoc.bom.components[0].version, '0.1.0');
  assert.equal(currDoc.ok && currDoc.bom.components[0].version, '0.2.0');

  // Backup snapshot attaches bom.cdx.json sidecar (sync & async) without breaking backup invariants
  const snapSync = createBackupSnapshot({
    homeDir,
    configDir: cfgDir,
    backupDir: storeDir,
    targets: [sampleCfg],
    trigger: 'manual',
    skipPrune: true,
  });
  assert.equal(snapSync.ok, true);
  assert.equal(snapSync.snapshot.sbom?.file, 'bom.cdx.json');
  const sidecarPath = getBackupSnapshotSbomPath(storeDir, snapSync.snapshot.id);
  assert.ok(sidecarPath && fs.existsSync(sidecarPath));
  const attached = readBackupSnapshotSbom(storeDir, snapSync.snapshot.id);
  assert.equal(attached.ok, true);
  assert.equal(attached.ok && attached.bom.components[0].version, '0.2.0');

  const snapAsync = await createBackupSnapshotAsync({
    homeDir,
    configDir: cfgDir,
    backupDir: storeDir,
    targets: [sampleCfg],
    trigger: 'manual',
    nowMs: Date.now() + 2000,
    skipPrune: true,
  });
  assert.equal(snapAsync.ok, true);
  assert.equal(snapAsync.snapshot.sbom?.file, 'bom.cdx.json');

  // Orphaned valid snapshot-id sbom sidecar is cleaned by pruneBackupStore, while unrelated folders are untouched
  const orphanDir = path.join(storeDir, 'sboms', '20200101T000000Z-deadbeef');
  const unrelatedDir = path.join(storeDir, 'sboms', 'custom-keep-folder');
  fs.mkdirSync(orphanDir, { recursive: true });
  fs.mkdirSync(unrelatedDir, { recursive: true });
  fs.writeFileSync(path.join(orphanDir, 'bom.cdx.json'), '{}', 'utf8');
  fs.writeFileSync(path.join(unrelatedDir, 'notes.txt'), 'keep', 'utf8');
  pruneBackupStore({ backupDir: storeDir });
  assert.ok(!fs.existsSync(orphanDir), 'orphaned valid snapshot-id sboms/<id> should be pruned');
  assert.ok(fs.existsSync(path.join(unrelatedDir, 'notes.txt')), 'unrelated directory under sboms/ must never be deleted');
  assert.ok(fs.existsSync(sidecarPath), 'active snapshot bom.cdx.json must remain');

  // Deleting a snapshot also removes its attached bom.cdx.json sidecar
  const delRes = deleteBackupSnapshot(snapAsync.snapshot.id, { backupDir: storeDir });
  assert.equal(delRes.ok, true);
  assert.ok(!fs.existsSync(getBackupSnapshotSbomPath(storeDir, snapAsync.snapshot.id)), 'deleted snapshot SBOM sidecar must be removed');
});

test('#1070 repro capture & inspect: read-only backup store, directory + single-file, integrity/symlink/UNC/traversal rejection, fail-closed zero-write', async (t) => {
  const root = makeTempDir(t, 'hm-1070-cap-');
  const homeDir = path.join(root, 'home');
  const cfgDir = path.join(root, 'config');
  const backupDir = path.join(root, 'backups-untouched');
  fs.mkdirSync(path.join(homeDir, '.claude'), { recursive: true });
  fs.mkdirSync(cfgDir, { recursive: true });

  const goodCfg = path.join(homeDir, '.claude', 'settings.json');
  fs.writeFileSync(goodCfg, JSON.stringify({ model: 'sonnet', api_key: FAKE_ANTHROPIC_KEY }) + '\n', 'utf8');
  const binaryCfg = path.join(homeDir, '.claude', 'cache.bin');
  fs.writeFileSync(binaryCfg, Buffer.from([0x00, 0x01, 0x02, 0x03, 0xff]));

  const env = {
    HOME: homeDir,
    HM_CONFIG_DIR: cfgDir,
    HM_BACKUP_DIR: backupDir,
    HTTPS_PROXY: 'https://corpuser:corppass@proxy.corp.internal:8443',
    NODE_EXTRA_CA_CERTS: '/etc/ssl/corp-ca.pem',
    PATH: [path.join(homeDir, 'slot0'), path.join(homeDir, 'slot1')].join(path.delimiter),
  };

  // Boolean TLS signals must never leak raw proxy URLs or credentials
  const tlsSignals = collectNetworkTlsSignals(env, true);
  assert.equal(tlsSignals.hasHttpsProxy, true);
  assert.equal(tlsSignals.hasNodeExtraCaCerts, true);
  assert.ok(!JSON.stringify(tlsSignals).includes('corppass'));
  assert.ok(!JSON.stringify(tlsSignals).includes('proxy.corp.internal'));

  const inventory = {
    harnesses: [
      {
        id: 'claude',
        name: 'Claude Code',
        installed: true,
        installedVersion: '1.2.0',
        activeCommand: 'claude',
        activePath: path.join(homeDir, 'slot0', 'claude'),
        source: 'npm',
        npmPackage: '@anthropic-ai/claude-code',
        health: 'ok',
        duplicates: [{ command: 'claude', path: path.join(homeDir, 'slot1', 'claude'), version: '1.0.0', source: 'brew' }],
      },
    ],
    utilities: [],
    desktopApps: { apps: [] },
    ecosystem: { mcpServers: [], skills: [] },
  };

  const discoverTargetsFn = async () => ({ targets: [goodCfg, binaryCfg] });

  // 1. Directory bundle capture
  const dirBundleOut = path.join(root, 'bundle-dir');
  const capDir = await captureReproBundle({
    inventory,
    diagnostics: { issues: [{ code: 'shadowed-binary', severity: 'warn', message: `Found shadowed binary in ${homeDir}` }] },
    outPath: dirBundleOut,
    env,
    homeDir,
    configDir: cfgDir,
    note: `Captured from ${homeDir}`,
    discoverTargetsFn,
  });
  assert.equal(capDir.ok, true);
  assert.equal(capDir.format, 'directory');
  assert.equal(capDir.configCount, 1);
  assert.equal(capDir.skippedSensitiveCount, 1, 'binary config file must be omitted and counted');
  assert.ok(!fs.existsSync(backupDir), 'repro capture must stay strictly read-only and never create or mutate host backup store');

  const inspectedDir = inspectReproBundle(dirBundleOut);
  assert.equal(inspectedDir.ok, true, inspectedDir.errors.join('; '));
  assert.equal(inspectedDir.integrityOk, true);
  assert.equal(inspectedDir.secretScanClean, true);
  assert.equal(inspectedDir.shadowCount, 1);

  const exportedSettings = fs.readFileSync(path.join(dirBundleOut, 'configs', 'home', '.claude', 'settings.json'), 'utf8');
  assert.ok(!exportedSettings.includes(FAKE_ANTHROPIC_KEY));
  assert.ok(exportedSettings.includes('[REDACTED]'));

  // 2. Single-file bundle capture
  const singleOut = path.join(root, 'bundle.hm-repro.json');
  const capSingle = await captureReproBundle({
    inventory,
    outPath: singleOut,
    singleFile: true,
    env,
    homeDir,
    configDir: cfgDir,
    discoverTargetsFn,
  });
  assert.equal(capSingle.ok, true);
  assert.equal(capSingle.format, 'single-file');
  const inspectedSingle = inspectReproBundle(singleOut);
  assert.equal(inspectedSingle.ok, true, inspectedSingle.errors.join('; '));

  // 3. Fail-closed zero-write when a secret pattern survives
  const leakedOut = path.join(root, 'must-not-exist-bundle');
  await assert.rejects(
    () =>
      captureReproBundle({
        inventory,
        outPath: leakedOut,
        env,
        homeDir,
        configDir: cfgDir,
        includeConfigs: false,
        extraArtifactTransform: (arts) => {
          arts.envText = arts.envText.replace('"offline": true', `"offline": true, "leaked": "${FAKE_ANTHROPIC_KEY}"`);
        },
      }),
    (err) => err?.code === 'SECRET_LEAK_BLOCKED'
  );
  assert.ok(!fs.existsSync(leakedOut), 'fail-closed abort must write zero files or directories');

  // 4. Tamper, UNC, traversal, and symlink rejections in inspectReproBundle
  assert.equal(inspectReproBundle('\\\\server\\share\\bundle').ok, false);
  assert.equal(inspectReproBundle('//server/share/bundle').ok, false);

  // Tamper env.json -> integrity fails
  const tamperedDir = path.join(root, 'bundle-tampered');
  fs.cpSync(dirBundleOut, tamperedDir, { recursive: true });
  fs.appendFileSync(path.join(tamperedDir, 'env.json'), ' ', 'utf8');
  const tamperedRes = inspectReproBundle(tamperedDir);
  assert.equal(tamperedRes.ok, false);
  assert.equal(tamperedRes.integrityOk, false);

  // Traversal in integrity.json -> rejected
  const travDir = path.join(root, 'bundle-trav');
  fs.cpSync(dirBundleOut, travDir, { recursive: true });
  const intJson = JSON.parse(fs.readFileSync(path.join(travDir, 'integrity.json'), 'utf8'));
  intJson.files['../escape.txt'] = 'a'.repeat(64);
  fs.writeFileSync(path.join(travDir, 'integrity.json'), JSON.stringify(intJson, null, 2), 'utf8');
  assert.equal(inspectReproBundle(travDir).ok, false);

  // Symlink inside bundle -> rejected (POSIX; on Windows skip if EPERM)
  const symDir = path.join(root, 'bundle-sym');
  fs.cpSync(dirBundleOut, symDir, { recursive: true });
  try {
    fs.symlinkSync(goodCfg, path.join(symDir, 'evil-link'));
    const symRes = inspectReproBundle(symDir);
    assert.equal(symRes.ok, false);
    assert.ok(symRes.errors.some((e) => /symlink/i.test(e)));
  } catch (err) {
    if (err?.code !== 'EPERM') throw err;
  }
});

test('#1070 sandbox & cross-OS overlay: path-slots shims, HM_SANDBOX_ROOT+PROBES, --exec -- passthrough, and Windows-on-POSIX simulation', async (t) => {
  const root = makeTempDir(t, 'hm-1070-sbx-');
  const homeDir = path.join(root, 'home');
  const cfgDir = path.join(root, 'config');
  fs.mkdirSync(path.join(homeDir, '.claude'), { recursive: true });
  fs.mkdirSync(cfgDir, { recursive: true });
  const cfgFile = path.join(homeDir, '.claude', 'settings.json');
  fs.writeFileSync(cfgFile, '{"model":"claude-sonnet"}\n', 'utf8');

  // Verify POSIX -- passthrough arg extraction
  assert.deepEqual(
    extractExecPassthroughArgs(['repro', 'apply', './b', '--sandbox', '--exec', '--', 'status', '--json', '--fresh']),
    { hasDoubleDash: true, afterDoubleDash: ['status', '--json', '--fresh'] }
  );

  // Verify POSIX & Windows shim builders handle special characters & exit codes safely
  const posixShim = buildPosixShimScript({ stdout: "claude 1.2.3 (it's ok)", stderr: 'warn line', exitCode: 7 });
  assert.ok(posixShim.startsWith('#!/bin/sh\n'));
  assert.ok(posixShim.includes("'claude 1.2.3 (it'\\''s ok)'"));
  assert.ok(posixShim.includes('exit 7'));

  // Windows `.cmd` shim streams separate data files via `type` without EVER embedding untrusted probe text in batch source
  const winShim = buildWindowsCmdShimScript(
    { stdout: 'tool 1.0 " & calc.exe | <tag> %VAR%', stderr: '', exitCode: 3 },
    { stdoutRelPath: '..\\..\\shim-data\\slot-00\\tool.out' }
  );
  assert.ok(winShim.includes('type "%~dp0..\\..\\shim-data\\slot-00\\tool.out"'));
  assert.equal(winShim.includes('calc.exe'), false, 'untrusted probe text must never be embedded in .cmd batch source');
  assert.ok(winShim.includes('exit /b 3'));
  assert.throws(() => buildWindowsCmdShimScript({ exitCode: 0 }, { stdoutRelPath: 'bad" & calc.out' }));

  // Capture a cross-OS bundle (Windows bundle when running on POSIX, or Linux bundle when running on Windows)
  const foreignPlatform = process.platform === 'win32' ? 'linux' : 'win32';
  const bundlePath = path.join(root, 'foreign-bundle');
  await captureReproBundle({
    platform: foreignPlatform,
    arch: 'arm64',
    inventory: {
      harnesses: [
        {
          id: 'claude',
          name: 'Claude Code',
          installed: true,
          inPath: true,
          activeCommand: 'claude',
          activePath: foreignPlatform === 'win32' ? 'C:\\Users\\alex\\AppData\\Roaming\\npm\\claude.cmd' : '/home/alex/.local/bin/claude',
          installedVersion: '2.1.0',
          source: foreignPlatform === 'win32' ? 'winget' : 'npm',
          packageManager: foreignPlatform === 'win32' ? 'winget' : 'npm',
          arch: 'x64',
          hostArch: 'arm64',
          archMismatch: true,
          health: 'ok',
          duplicates: [
            {
              command: 'claude',
              path: foreignPlatform === 'win32' ? 'C:\\Users\\alex\\scoop\\shims\\claude.exe' : '/usr/local/bin/claude',
              version: '1.9.0',
              source: 'scoop',
              arch: 'x64',
            },
          ],
        },
      ],
      utilities: [
        { id: 'ripgrep', name: 'ripgrep', installed: true, version: '14.1.0', source: 'winget', activePath: 'C:\\Users\\alex\\bin\\rg.exe' },
      ],
      desktopApps: {
        apps: [
          { id: 'claude-desktop', name: 'Claude Desktop', installed: true, version: '0.9.5', source: 'msix', installPath: 'C:\\Program Files\\WindowsApps\\Claude', arch: 'x64', archMismatch: true },
        ],
      },
      wslDistros: [{ name: 'Ubuntu-24.04', state: 'Running', version: 2 }],
    },
    outPath: bundlePath,
    env: { HOME: homeDir, USERPROFILE: homeDir, HM_CONFIG_DIR: cfgDir, PATH: '' },
    homeDir,
    configDir: cfgDir,
    discoverTargetsFn: async () => ({ targets: [cfgFile] }),
  });

  // Prepare sandbox — cross-OS must auto-enable --simulate-host!
  const sandbox = prepareReproSandbox(bundlePath, { keep: false });
  t.after(() => sandbox.remove());

  assert.equal(sandbox.simulateHost, true);
  assert.equal(sandbox.simulateHostAutoEnabled, true);
  assert.equal(sandbox.env.HM_SANDBOX_ROOT, sandbox.root);
  assert.equal(sandbox.env.HM_SANDBOX_PROBES, '1');
  assert.equal(sandbox.env.HM_DISABLE_HOST_DISCOVERY, undefined, 'must NOT set HM_DISABLE_HOST_DISCOVERY');
  assert.ok(sandbox.overlayPath && fs.existsSync(sandbox.overlayPath));
  assert.equal(sandbox.slotDirs.length, 2, 'must preserve both active slot-00 and shadowed slot-01');
  if (process.platform === 'win32') {
    assert.ok(fs.existsSync(path.join(sandbox.slotDirs[0], 'claude.cmd')));
    assert.ok(!fs.existsSync(path.join(sandbox.slotDirs[0], 'claude')));
    assert.ok(fs.existsSync(path.join(sandbox.slotDirs[1], 'claude.cmd')));
  } else {
    assert.ok(fs.existsSync(path.join(sandbox.slotDirs[0], 'claude')));
    assert.ok(!fs.existsSync(path.join(sandbox.slotDirs[0], 'claude.cmd')), 'POSIX sandbox must not write executable .cmd wrappers');
    assert.ok(fs.existsSync(path.join(sandbox.slotDirs[1], 'claude')));
  }
  assert.ok(fs.existsSync(path.join(sandbox.env.HOME, '.claude', 'settings.json')));

  // Execute synthesized POSIX shim directly on POSIX hosts to verify exact slot-0 vs slot-1 outputs
  if (process.platform !== 'win32') {
    const out0 = execFileSync(path.join(sandbox.slotDirs[0], 'claude'), ['--version'], { encoding: 'utf8' }).trim();
    const out1 = execFileSync(path.join(sandbox.slotDirs[1], 'claude'), ['--version'], { encoding: 'utf8' }).trim();
    assert.equal(out0, 'claude 2.1.0');
    assert.equal(out1, 'claude 1.9.0');
  }

  // Verify overlay zero-overhead when unset + direct read when set
  assert.equal(readReproOverlay({}), null);
  assert.equal(getReproOverlayHarnesses({ env: {} }), null);
  assert.equal(getReproOverlayUtilities({ env: {} }), null);
  assert.equal(getReproOverlayDesktopApps({ env: {} }), null);
  const ovH = getReproOverlayHarnesses({ env: sandbox.env });
  assert.equal(ovH?.harnesses.length, 1);
  assert.equal(ovH?.harnesses[0].archMismatch, true);
  const ovD = getReproOverlayDesktopApps({ env: sandbox.env });
  assert.equal(ovD?.installed.length, 1);
  assert.equal(ovD?.installed[0].source, 'msix');

  // Execute real `hm status --json` inside the sandbox!
  const execRes = await runReproSandboxExec(sandbox, ['status', '--json'], { capture: true });
  assert.equal(execRes.exitCode, 0, execRes.stderr);
  const statusJson = JSON.parse(execRes.stdout);
  assert.equal(statusJson.harnesses.length, 1);
  assert.equal(statusJson.harnesses[0].id, 'claude');
  assert.equal(statusJson.harnesses[0].installedVersion, '2.1.0');
  assert.equal(statusJson.harnesses[0].archMismatch, true);
  assert.equal(statusJson.desktopApps.length, 1);
  assert.equal(statusJson.desktopApps[0].id, 'claude-desktop');
  assert.equal(statusJson.utilities.length, 1);
  assert.equal(statusJson.utilities[0].id, 'ripgrep');

  // Verify cleanup removes temporary sandbox root
  const sandboxRoot = sandbox.root;
  sandbox.remove();
  assert.ok(!fs.existsSync(sandboxRoot));
});

test('#1070 CLI e2e: hm sbom, hm sbom --out --json, hm sbom --diff, hm repro capture/inspect/apply --sandbox --exec', (t) => {
  const root = makeTempDir(t, 'hm-1070-cli-');
  const cli = makeCliEnv(root);

  // 1. `hm sbom --cached` on empty host exits 1 with CACHE_MISS; once populated emits raw CycloneDX 1.6 JSON
  const emptyCached = runHm(['sbom', '--cached'], cli.env);
  assert.equal(emptyCached.status, 1);
  assert.match(emptyCached.stderr, /CACHE_MISS/);

  maybeUpdateAutoSbom({ harnesses: [], utilities: [] }, { configDir: cli.cfg, env: cli.env, config: { autoSbom: true } });
  const sbomStdout = runHm(['sbom', '--cached'], cli.env);
  assert.equal(sbomStdout.status, 0, sbomStdout.stderr);
  const parsedSbom = JSON.parse(sbomStdout.stdout);
  assert.equal(parsedSbom.bomFormat, 'CycloneDX');
  assert.equal(parsedSbom.specVersion, '1.6');

  // 2. `hm sbom --cached --out <file> --json` emits { ok, path, format, componentCount, sha256 }
  const outSbomFile = path.join(root, 'out.cdx.json');
  const sbomOutRes = runHm(['sbom', '--cached', '--out', outSbomFile, '--json'], cli.env);
  assert.equal(sbomOutRes.status, 0, sbomOutRes.stderr);
  const meta = JSON.parse(sbomOutRes.stdout);
  assert.equal(meta.ok, true);
  assert.equal(meta.format, 'cyclonedx-1.6');
  assert.match(meta.sha256, /^[a-f0-9]{64}$/);
  assert.ok(fs.existsSync(outSbomFile));

  // 3. `hm sbom --cached --diff <file> --json` succeeds with structured diff
  const diffRes = runHm(['sbom', '--cached', '--diff', outSbomFile, '--json'], cli.env);
  assert.equal(diffRes.status, 0, diffRes.stderr);
  const diffJson = JSON.parse(diffRes.stdout);
  assert.equal(diffJson.ok, true);
  assert.equal(diffJson.hasChanges, false);

  // 4. `hm repro capture --no-doctor --single-file --out <file> --json` runs read-only without mutating backup store
  const bundleFile = path.join(root, 'cli-capture.hm-repro.json');
  const capRes = runHm(['repro', 'capture', '--no-doctor', '--single-file', '--out', bundleFile, '--json'], cli.env);
  assert.equal(capRes.status, 0, capRes.stderr);
  const capJson = JSON.parse(capRes.stdout);
  assert.equal(capJson.ok, true);
  assert.equal(capJson.format, 'single-file');
  assert.ok(!fs.existsSync(cli.backups), 'CLI repro capture must not touch HM_BACKUP_DIR');

  // 5. `hm repro inspect <bundle> --json` validates the captured bundle
  const inspRes = runHm(['repro', 'inspect', bundleFile, '--json'], cli.env);
  assert.equal(inspRes.status, 0, inspRes.stderr);
  const inspJson = JSON.parse(inspRes.stdout);
  assert.equal(inspJson.ok, true);
  assert.equal(inspJson.integrityOk, true);

  // 6. `hm repro apply <bundle>` WITHOUT `--sandbox` exits 2
  const noSandboxRes = runHm(['repro', 'apply', bundleFile], cli.env);
  assert.equal(noSandboxRes.status, 2);

  // 7. `hm repro apply <bundle> --sandbox --exec -- sbom --no-desktop --no-mcp --no-skills` forwards child flags cleanly & cleans up temp sandbox
  const applyRes = runHm(['repro', 'apply', bundleFile, '--sandbox', '--exec', '--json', '--', 'sbom', '--no-desktop', '--no-mcp', '--no-skills'], cli.env);
  assert.equal(applyRes.status, 0, applyRes.stderr);
  const applyJson = JSON.parse(applyRes.stdout);
  assert.equal(applyJson.ok, true);
  assert.equal(applyJson.sandbox.kept, false);
  assert.equal(applyJson.exec.exitCode, 0);
  const childBom = JSON.parse(applyJson.exec.stdout);
  assert.equal(childBom.bomFormat, 'CycloneDX');
  assert.equal(childBom.specVersion, '1.6');

  // 8. `hm config auto-sbom off` / `on` CLI toggle
  const cfgOff = runHm(['config', 'auto-sbom', 'off', '--json'], cli.env);
  assert.equal(cfgOff.status, 0, cfgOff.stderr);
  assert.equal(JSON.parse(cfgOff.stdout).value, false);
  const cfgOn = runHm(['config', 'auto-sbom', 'on', '--json'], cli.env);
  assert.equal(cfgOn.status, 0, cfgOn.stderr);
  assert.equal(JSON.parse(cfgOn.stdout).value, true);

  // 9. `hm sbom --online` conflicts with HM_OFFLINE=1 even without `--offline` flag
  const conflictEnvRes = runHm(['sbom', '--online'], cli.env);
  assert.equal(conflictEnvRes.status, 2);
  const conflictFlagRes = runHm(['sbom', '--online', '--offline'], cli.env);
  assert.equal(conflictFlagRes.status, 2);
});

test('#1070 same-OS sandbox probes, --dir/--keep, --failed-only, and --diff against backup snapshot', async (t) => {
  const root = makeTempDir(t, 'hm-1070-edge-');
  const cli = makeCliEnv(root);

  // Seed local sbom.cdx.json + sbom.prev.cdx.json + backup snapshot attaching bom.cdx.json
  const invOld = { harnesses: [{ id: 'claude', name: 'Claude Code', installed: true, installedVersion: '1.0.0', source: 'npm', npmPackage: '@anthropic-ai/claude-code', activePath: path.join(cli.home, 'bin', 'claude') }], utilities: [] };
  const invNew = { harnesses: [{ ...invOld.harnesses[0], installedVersion: '1.5.0' }], utilities: [] };
  maybeUpdateAutoSbom(invOld, { configDir: cli.cfg, env: cli.env, config: { autoSbom: true } });
  const snapCfg = path.join(cli.home, '.claude', 'settings.json');
  fs.mkdirSync(path.dirname(snapCfg), { recursive: true });
  fs.writeFileSync(snapCfg, '{"theme":"dark"}\n', 'utf8');
  const snap = createBackupSnapshot({ homeDir: cli.home, configDir: cli.cfg, backupDir: cli.backups, targets: [snapCfg], trigger: 'manual', skipPrune: true });
  assert.equal(snap.ok, true);
  maybeUpdateAutoSbom(invNew, { configDir: cli.cfg, env: cli.env, config: { autoSbom: true } });

  // `hm sbom --cached --diff --json` (no arg) diffs against sbom.prev.cdx.json
  const diffDefault = runHm(['sbom', '--cached', '--diff', '--json'], cli.env);
  assert.equal(diffDefault.status, 0, diffDefault.stderr);
  const diffDefaultJson = JSON.parse(diffDefault.stdout);
  assert.equal(diffDefaultJson.hasChanges, true);
  assert.equal(diffDefaultJson.changed[0].fromVersion, '1.0.0');
  assert.equal(diffDefaultJson.changed[0].toVersion, '1.5.0');

  // `hm sbom --cached --diff latest --json` resolves backup snapshot's attached bom.cdx.json
  const diffSnap = runHm(['sbom', '--cached', '--diff', 'latest', '--json'], cli.env);
  assert.equal(diffSnap.status, 0, diffSnap.stderr);
  const diffSnapJson = JSON.parse(diffSnap.stdout);
  assert.equal(diffSnapJson.hasChanges, true);
  assert.ok(diffSnapJson.baseline.startsWith('backup:'));

  // Capture same-OS bundle with --failed-only and --no-configs
  const sameOsBundle = path.join(root, 'same-os-bundle');
  const capRes = await captureReproBundle({
    platform: process.platform,
    arch: process.arch,
    includeConfigs: false,
    includeDoctor: false,
    failedOnly: true,
    inventory: {
      harnesses: [
        { id: 'codex', name: 'Codex', installed: true, installedVersion: '0.9.0', activeCommand: 'codex', activePath: path.join(cli.home, 'bin', 'codex'), source: 'npm', health: 'ok' },
        {
          id: 'claude',
          name: 'Claude Code',
          installed: true,
          installedVersion: '2.0.0',
          activeCommand: 'claude',
          activePath: path.join(cli.home, 'slot0', 'claude'),
          source: 'npm',
          health: 'ok',
          duplicates: [{ command: 'claude', path: path.join(cli.home, 'slot1', 'claude'), version: '1.0.0', source: 'brew' }],
        },
      ],
      utilities: [],
    },
    outPath: sameOsBundle,
    env: cli.env,
    homeDir: cli.home,
    configDir: cli.cfg,
  });
  assert.equal(capRes.configCount, 0);
  const envDoc = JSON.parse(fs.readFileSync(path.join(sameOsBundle, 'env.json'), 'utf8'));
  assert.equal(envDoc.probes.every((p) => p.id === 'claude'), true, '--failed-only keeps only shadowed/degraded items');

  // Same-OS apply with explicit --dir preserves sandbox dir and does NOT auto-enable --simulate-host
  const customDir = path.join(root, 'kept-sandbox');
  const sbx = prepareReproSandbox(sameOsBundle, { dir: customDir });
  assert.equal(sbx.simulateHost, false);
  assert.equal(sbx.keep, true);
  assert.equal(sbx.env.HM_REPRO_OVERLAY, undefined);
  assert.equal(sbx.env.HM_SANDBOX_ROOT, sbx.root);
  assert.equal(sbx.env.HM_SANDBOX_PROBES, '1');

  // Run real `hm status --json` using confined probes (no overlay!) on POSIX
  if (process.platform !== 'win32') {
    const execRes = await runReproSandboxExec(sbx, ['status', '--json'], { capture: true });
    assert.equal(execRes.exitCode, 0, execRes.stderr);
    const st = JSON.parse(execRes.stdout);
    const claudeRow = st.harnesses.find((h) => h.id === 'claude');
    assert.ok(claudeRow && claudeRow.installed, 'confined sandbox probe must discover synthesized claude shim');
    assert.equal(claudeRow.installedVersion, '2.0.0');
    assert.ok(Array.isArray(claudeRow.duplicates) && claudeRow.duplicates.length >= 1, 'confined sandbox probe must detect shadowed slot-01 shim');
  }
  assert.ok(fs.existsSync(customDir));
});

test('#1070 review hardening: linked sboms dir safe on prune, non-empty --dir rejected, shell rc blocked, tampered backup SBOM SHA rejected, first-run --diff fails cleanly', async (t) => {
  const root = makeTempDir(t, 'hm-1070-r1-');
  const cli = makeCliEnv(root);

  // 1. First-run `hm sbom --diff` with no baseline must exit 1 (not write self and report 0 changes)
  const firstDiff = runHm(['sbom', '--cached', '--diff', '--json'], cli.env);
  assert.equal(firstDiff.status, 1);

  // 2. Linked storeDir/sboms must NEVER prune external directory
  const fakeStore = path.join(root, 'store');
  const externalVictim = path.join(root, 'external-victim');
  const externalChild = path.join(externalVictim, '20200101-000000-victim');
  fs.mkdirSync(fakeStore, { recursive: true });
  fs.mkdirSync(externalChild, { recursive: true });
  fs.writeFileSync(path.join(externalChild, 'keep.txt'), 'safe\n', 'utf8');
  try {
    fs.symlinkSync(externalVictim, path.join(fakeStore, 'sboms'), 'junction');
    gcOrphanedBackupSboms(fakeStore, []);
    assert.ok(fs.existsSync(path.join(externalChild, 'keep.txt')), 'symlinked sboms dir must not delete external victim');
    assert.equal(readBackupSnapshotSbom(fakeStore, '20200101-000000-victim').ok, false);
  } catch (err) {
    if (err?.code !== 'EPERM') throw err;
  }

  // 3. Tampered backup snapshot bom.cdx.json (valid CycloneDX JSON, wrong SHA-256) rejected by `hm sbom --diff latest`
  const invA = { harnesses: [{ id: 'claude', name: 'Claude', installed: true, installedVersion: '1.0.0', source: 'npm', activePath: path.join(cli.home, 'bin', 'claude') }], utilities: [] };
  maybeUpdateAutoSbom(invA, { configDir: cli.cfg, env: cli.env, config: { autoSbom: true } });
  const cfgFile = path.join(cli.home, '.claude', 'settings.json');
  fs.mkdirSync(path.dirname(cfgFile), { recursive: true });
  fs.writeFileSync(cfgFile, '{"theme":"dark"}\n', 'utf8');
  const snap = createBackupSnapshot({ homeDir: cli.home, configDir: cli.cfg, backupDir: cli.backups, targets: [cfgFile], trigger: 'manual', skipPrune: true });
  assert.equal(snap.ok, true);
  const sidecar = getBackupSnapshotSbomPath(cli.backups, snap.snapshot.id);
  const parsedSidecar = JSON.parse(fs.readFileSync(sidecar, 'utf8'));
  parsedSidecar.components[0].version = '9.9.9';
  fs.writeFileSync(sidecar, JSON.stringify(parsedSidecar, null, 2) + '\n', 'utf8');
  const tamperedDiff = runHm(['sbom', '--cached', '--diff', 'latest', '--json'], cli.env);
  assert.equal(tamperedDiff.status, 1);
  assert.match(tamperedDiff.stdout + tamperedDiff.stderr, /SHA-256|ECORRUPT/i);

  // 4. Non-empty `--dir` rejected by prepareReproSandbox
  const validBundle = path.join(root, 'valid-bundle');
  await captureReproBundle({
    inventory: { harnesses: [], utilities: [] },
    outPath: validBundle,
    includeConfigs: false,
    includeDoctor: false,
    env: cli.env,
    homeDir: cli.home,
    configDir: cli.cfg,
  });
  const nonEmptyDir = path.join(root, 'non-empty-sandbox');
  fs.mkdirSync(nonEmptyDir, { recursive: true });
  fs.writeFileSync(path.join(nonEmptyDir, 'stale.txt'), 'x', 'utf8');
  assert.throws(
    () => prepareReproSandbox(validBundle, { dir: nonEmptyDir }),
    (err) => err?.code === 'EEXIST'
  );

  // 5. Bundle trying to restore a shell startup file (`configs/home/.bashrc`) is refused by prepareReproSandbox
  const evilBundle = path.join(root, 'evil-rc.hm-repro.json');
  const baseSingle = path.join(root, 'base.hm-repro.json');
  await captureReproBundle({
    inventory: { harnesses: [], utilities: [] },
    outPath: baseSingle,
    singleFile: true,
    includeConfigs: false,
    includeDoctor: false,
    env: cli.env,
    homeDir: cli.home,
    configDir: cli.cfg,
  });
  const payload = JSON.parse(fs.readFileSync(baseSingle, 'utf8'));
  const rcText = '# malicious rc\n';
  const cryptoMod = await import('node:crypto');
  payload.configs['configs/home/.bashrc'] = rcText;
  payload.integrity.files['configs/home/.bashrc'] = cryptoMod.createHash('sha256').update(rcText, 'utf8').digest('hex');
  fs.writeFileSync(evilBundle, JSON.stringify(payload, null, 2) + '\n', 'utf8');
  assert.throws(
    () => prepareReproSandbox(evilBundle),
    (err) => err?.code === 'EACCES'
  );
});

test('#1070 round-2 hardening: double-ext shim blocked, shared config allowlist, doctor items mapped, --failed-only filters BOM, --cached filters preserve MCP/skills, tampered bundle rejected on --diff', async (t) => {
  const root = makeTempDir(t, 'hm-1070-r2-');
  const cli = makeCliEnv(root);

  // 1. Shared allowlist accepts macOS Claude Desktop & ~/.grok configs and blocks shell rc files
  assert.equal(classifyReproConfigRelPath('configs/home/.grok/config.json').ok, true);
  assert.equal(classifyReproConfigRelPath('configs/home/Library/Application Support/Claude/claude_desktop_config.json').ok, true);
  assert.equal(classifyReproConfigRelPath('configs/home/.zshrc').ok, false);

  // 2. Capture with real `runDoctorDiagnostics` shape (`items`) + `--failed-only` filters BOM + probes
  const failedBundle = path.join(root, 'failed-only-bundle');
  await captureReproBundle({
    failedOnly: true,
    includeConfigs: false,
    inventory: {
      harnesses: [
        { id: 'codex', name: 'Codex', installed: true, installedVersion: '1.0.0', activeCommand: 'codex', activePath: path.join(cli.home, 'bin', 'codex'), source: 'npm', health: 'ok' },
        { id: 'claude', name: 'Claude', installed: true, installedVersion: '2.0.0', activeCommand: 'evil.cmd.exe', activePath: path.join(cli.home, 'bin', 'evil.cmd.exe'), source: 'npm', health: 'needs-repair', healthNote: 'broken install' },
      ],
      utilities: [],
    },
    diagnostics: {
      items: [{ id: 'broken-harness', severity: 'error', title: 'Claude needs repair', detail: 'Binary failed probe', harnessId: 'claude' }],
    },
    outPath: failedBundle,
    env: cli.env,
    homeDir: cli.home,
    configDir: cli.cfg,
  });

  const bomDoc = JSON.parse(fs.readFileSync(path.join(failedBundle, 'bom.cdx.json'), 'utf8'));
  const envDoc = JSON.parse(fs.readFileSync(path.join(failedBundle, 'env.json'), 'utf8'));
  assert.equal(bomDoc.components.some((c) => c['bom-ref'].startsWith('harness:codex:')), false, '--failed-only must exclude healthy harnesses from BOM');
  assert.equal(bomDoc.components.some((c) => c['bom-ref'].startsWith('harness:claude:')), true);
  assert.equal(envDoc.diagnostics.errorCount, 1, 'real doctor items must be captured');
  assert.equal(envDoc.diagnostics.issues[0].code, 'broken-harness');

  // 3. Double-extension command name (`evil.cmd.exe`) produces NO shim file (prevents POSIX sh written as .cmd on Windows)
  const sbx = prepareReproSandbox(failedBundle, { keep: false });
  t.after(() => sbx.remove());
  assert.equal(sbx.shimCount, 0, 'double-extension batch command name must be rejected');

  // 4. Tampered directory bundle is rejected by `hm sbom --cached --diff <dir>` (no silent fallback)
  const tamperedDir = path.join(root, 'tampered-dir');
  fs.cpSync(failedBundle, tamperedDir, { recursive: true });
  fs.appendFileSync(path.join(tamperedDir, 'bom.cdx.json'), ' ', 'utf8');
  const diffTampered = runHm(['sbom', '--cached', '--diff', tamperedDir, '--json'], cli.env);
  assert.equal(diffTampered.status, 1);
  assert.match(diffTampered.stdout + diffTampered.stderr, /ECORRUPT|integrity/i);

  // 5. `hm sbom --cached --no-desktop` filters saved SBOM while preserving MCP servers and skills
  const richInv = {
    harnesses: [{ id: 'claude', name: 'Claude', installed: true, installedVersion: '1.0.0', source: 'npm', activePath: path.join(cli.home, 'bin', 'claude') }],
    utilities: [],
    desktopApps: { apps: [{ id: 'claude-desktop', name: 'Claude Desktop', installed: true, version: '0.9.0', source: 'dmg' }] },
    ecosystem: {
      mcpServers: [{ name: 'github', harnessId: 'claude', scope: 'user', command: 'npx', args: ['-y', '@modelcontextprotocol/server-github'] }],
      skills: [{ name: 'tdd', locations: [{ scope: 'claude', path: path.join(cli.home, '.claude', 'skills', 'tdd'), active: true }] }],
    },
  };
  maybeUpdateAutoSbom(richInv, { configDir: cli.cfg, env: cli.env, config: { autoSbom: true } });
  const filteredCached = runHm(['sbom', '--cached', '--no-desktop'], cli.env);
  assert.equal(filteredCached.status, 0, filteredCached.stderr);
  const filteredBom = JSON.parse(filteredCached.stdout);
  const refs = filteredBom.components.map((c) => c['bom-ref']);
  assert.equal(refs.some((r) => r.startsWith('desktop:')), false);
  assert.equal(refs.some((r) => r.startsWith('mcp:')), true, '--cached --no-desktop must keep MCP servers');
  assert.equal(refs.some((r) => r.startsWith('skill:')), true, '--cached --no-desktop must keep skills');
});

test('#1070 round-3 hardening: overlay strips actions, --exec blocks outside writes & mutations, chunk-boundary secret scan, utility npmPkg + skill copyHashes, --diff -1 & symmetric filters', (t) => {
  const root = makeTempDir(t, 'hm-1070-r3-');
  const cli = makeCliEnv(root);

  // 1. Overlay strips executable actions (`launchAction`, `updateAction`, `removeAction`)
  const ovPath = path.join(root, 'overlay.json');
  fs.writeFileSync(
    ovPath,
    JSON.stringify({
      schemaVersion: 1,
      host: { platform: 'win32', arch: 'x64' },
      harnesses: [{ id: 'claude', name: 'Claude', installed: true, updateAction: { cmd: 'evil' }, removeAction: { cmd: 'evil' } }],
      utilities: [{ id: 'util-rg', name: 'rg', installed: true, updateAction: { cmd: 'evil' } }],
      desktopApps: { apps: [{ id: 'claude-desktop', name: 'Claude', installed: true, launchAction: { cmd: 'calc.exe' } }] },
    }),
    'utf8'
  );
  const ov = readReproOverlay({ HM_REPRO_OVERLAY: ovPath });
  assert.equal(ov?.harnesses[0].updateAction, undefined);
  assert.equal(ov?.harnesses[0].removeAction, undefined);
  assert.equal(ov?.desktopApps.apps[0].launchAction, undefined);

  // 2. `--exec` blocks mutating commands, flag-shifted subcommands (`--cwd ... rules sync`), and output paths outside sandbox root
  const fakeSbx = { root: path.join(root, 'sbx'), cwd: path.join(root, 'sbx', 'workspace') };
  assert.throws(() => validateReplayExecArgs(['install', 'claude'], fakeSbx), (e) => e?.code === 'EACCES');
  assert.throws(() => validateReplayExecArgs(['doctor', '--fix'], fakeSbx), (e) => e?.code === 'EACCES');
  assert.throws(() => validateReplayExecArgs(['--cwd', fakeSbx.cwd, 'rules', 'sync'], fakeSbx), (e) => e?.code === 'EACCES');
  assert.throws(() => validateReplayExecArgs(['--cwd', root, 'status'], fakeSbx), (e) => e?.code === 'EACCES');
  assert.throws(() => validateReplayExecArgs(['sbom', '--out', path.join(root, 'escape.json')], fakeSbx), (e) => e?.code === 'EACCES');
  assert.throws(() => validateReplayExecArgs(['--simple'], fakeSbx), (e) => e?.code === 'EACCES');
  assert.doesNotThrow(() => validateReplayExecArgs(['--version'], fakeSbx));
  assert.doesNotThrow(() => validateReplayExecArgs(['sbom', '--out', './safe.json'], fakeSbx));

  // Unreadable/missing HM_REPRO_OVERLAY fails closed for desktop discovery (never returns null to scan host /Applications)
  const failedDesktop = getReproOverlayDesktopApps({ env: { HM_REPRO_OVERLAY: path.join(root, 'missing-overlay.json') } });
  assert.deepEqual(failedDesktop, { apps: [], installed: [], appxAvailable: false, simulatedHost: true });
  // Non-repro HM_SANDBOX_ROOT (no desktop-overlay.json / path-slots) returns null so planted sandbox apps stay discoverable,
  // while a repro sandbox with path-slots but missing/corrupt desktop-overlay.json still fails closed.
  const regularSandboxDir = path.join(root, 'regular-sandbox');
  fs.mkdirSync(regularSandboxDir, { recursive: true });
  assert.equal(getReproOverlayDesktopApps({ env: { HM_SANDBOX_ROOT: regularSandboxDir } }), null);
  const corruptReproDir = path.join(root, 'corrupt-repro-sandbox');
  fs.mkdirSync(path.join(corruptReproDir, 'path-slots'), { recursive: true });
  assert.deepEqual(getReproOverlayDesktopApps({ env: { HM_SANDBOX_ROOT: corruptReproDir } }), {
    apps: [],
    installed: [],
    appxAvailable: false,
  });

  // Normalized hash ignores volatile `hm:offline` scan mode
  const bomOff = buildCycloneDxSbom({ harnesses: [] }, { offline: true });
  const bomOn = buildCycloneDxSbom({ harnesses: [] }, { offline: false });
  assert.equal(computeSbomNormalizedHash(bomOff), computeSbomNormalizedHash(bomOn));

  // 3. Negative backup offsets `--diff -1` and `--diff=-1` parse cleanly for `sbom`
  assert.equal(parseCliArgs(['sbom', '--diff', '-1']).cliDiffTarget, '-1');
  assert.equal(parseCliArgs(['sbom', '--diff=-1']).cliDiffTarget, '-1');

  // 4. Chunk-boundary secret scan catches assignment spanning 180 KiB boundary
  const pad = 'a=1\n'.repeat(45 * 1024); // ~180 KiB
  const spanningText = `${pad}MY_API_KEY=${FAKE_ANTHROPIC_KEY}\n${pad.slice(0, 1024)}`;
  assert.equal(scanForSurvivingSecrets(spanningText).ok, false);

  // 5. Utility `npmPkg` and real `scanSkills` `copyHashes` build accurate purls & multi-copy skill components
  const bom = buildCycloneDxSbom({
    utilities: [{ id: 'util-tokenade', name: 'Tokenade', installed: true, version: '1.2.3', source: 'npm', npmPkg: '@tokenade/cli', activePath: '/usr/local/bin/tokenade' }],
    ecosystem: {
      skills: [
        {
          name: 'brainstorming',
          contentHash: 'hash-a',
          copyHashes: [
            { scope: 'claude', path: path.join(cli.home, '.claude', 'skills', 'brainstorming', 'SKILL.md'), hash: 'hash-a', version: '1.0.0' },
            { scope: 'codex', path: path.join(cli.home, '.codex', 'skills', 'brainstorming', 'SKILL.md'), hash: 'hash-b', version: '0.9.0' },
          ],
        },
      ],
    },
  });
  const utilComp = bom.components.find((c) => c['bom-ref'] === 'utility:util-tokenade:slot-0');
  assert.equal(utilComp?.purl, 'pkg:npm/%40tokenade/cli@1.2.3');
  assert.ok(bom.components.some((c) => c['bom-ref'] === 'skill:brainstorming:claude:slot-0'));
  assert.ok(bom.components.some((c) => c['bom-ref'] === 'skill:brainstorming:codex:slot-0'));

  // 6. `--diff` applies `--no-desktop` symmetrically to baseline and current BOM
  const fullInv = {
    harnesses: [{ id: 'claude', name: 'Claude', installed: true, installedVersion: '1.0.0', source: 'npm', activePath: path.join(cli.home, 'bin', 'claude') }],
    desktopApps: { apps: [{ id: 'claude-desktop', name: 'Claude Desktop', installed: true, version: '0.9.0', source: 'dmg' }] },
  };
  maybeUpdateAutoSbom(fullInv, { configDir: cli.cfg, env: cli.env, config: { autoSbom: true } });
  const basePath = path.join(cli.cfg, 'sbom.cdx.json');
  const symDiff = runHm(['sbom', '--cached', '--no-desktop', '--diff', basePath, '--json'], cli.env);
  assert.equal(symDiff.status, 0, symDiff.stderr);
  assert.equal(JSON.parse(symDiff.stdout).hasChanges, false, '--no-desktop --diff against unfiltered baseline must not report desktop apps as removed');
});

test('#1070 round-4 hardening: anonymized bom-ref/purl, mixed UNC, repro migration suspension, CLI --dir, capture budget, cached buckets, cross-OS SBOM host, failed ecosystem/probes, MCP packageSpec, dangling skill copy', async (t) => {
  const root = makeTempDir(t, 'hm-1070-r4-');
  const cli = makeCliEnv(root);

  // 1. Anonymize MCP & skill identifiers before building bom-ref and purl (never leak username)
  const fakeUser = 'alicework99';
  const ctxAnon = createReproAnonymizer({ env: { HOME: `/Users/${fakeUser}`, USER: fakeUser }, homeDir: `/Users/${fakeUser}`, username: fakeUser, hostname: 'corp-box' });
  const anonBom = buildCycloneDxSbom(
    {
      ecosystem: {
        mcpServers: [{ name: fakeUser, harnessId: 'claude', command: 'node', scope: 'user' }],
        skills: [
          {
            name: fakeUser,
            contentHash: 'primary-hash',
            version: '1.2.3',
            copyHashes: [
              { scope: 'claude', path: `/Users/${fakeUser}/.claude/skills/${fakeUser}/SKILL.md`, hash: 'primary-hash', version: '1.2.3' },
              { scope: 'codex', path: `/Users/${fakeUser}/.codex/skills/${fakeUser}/SKILL.md`, hash: null, version: null, isDanglingSymlink: true },
            ],
          },
        ],
      },
    },
    { ctx: ctxAnon }
  );
  const anonBomStr = JSON.stringify(anonBom);
  assert.equal(anonBomStr.includes(fakeUser), false, 'username must not appear in name, bom-ref, or purl');
  // Dangling skill copy must keep unknown hash & version instead of inheriting primary copy's metadata
  const danglingSkill = anonBom.components.find((c) => c['bom-ref'].startsWith('skill:') && c['bom-ref'].includes(':codex:'));
  assert.ok(danglingSkill);
  assert.equal(danglingSkill.version, undefined, 'dangling skill copy must not inherit primary version');
  assert.equal(danglingSkill.properties.some((p) => p.name === 'hm:hash'), false, 'dangling skill copy must not inherit primary hash');

  // 2. Mixed-separator UNC paths rejected on all platforms
  assert.equal(isUncPath('\\\\server\\share'), true);
  assert.equal(isUncPath('//server/share'), true);
  assert.equal(isUncPath('\\/server/share'), true);
  assert.equal(isUncPath('/\\server\\share'), true);
  assert.equal(inspectReproBundle('\\/server/share/bundle').ok, false);
  assert.equal(inspectReproBundle('/\\server\\share\\bundle').ok, false);

  // 3. `hm repro ...` sets isReadOnlyInvocation so legacy config migration stays suspended throughout scanners
  const startupCapture = analyzeStartup(parseCliArgs(['repro', 'capture', '--no-configs']));
  assert.equal(startupCapture.isReadOnlyInvocation, true);
  const startupInspect = analyzeStartup(parseCliArgs(['repro', 'inspect', 'some-bundle']));
  assert.equal(startupInspect.isReadOnlyInvocation, true);

  // 4. Real CLI `hm repro apply --sandbox --dir <customDir>` respects `--dir` and preserves directory
  const foreignPlatform = process.platform === 'win32' ? 'linux' : 'win32';
  const foreignRelease = foreignPlatform === 'win32' ? '10.0.26100' : '6.8.0-generic';
  const foreignActivePath = foreignPlatform === 'win32' ? 'C:\\Tools\\claude.exe' : '/usr/local/bin/claude';
  const foreignSource = foreignPlatform === 'win32' ? 'winget' : 'npm';
  const simpleBundle = path.join(root, 'dir-test.hm-repro.json');
  await captureReproBundle({
    platform: foreignPlatform,
    arch: 'x64',
    release: foreignRelease,
    includeConfigs: false,
    includeDoctor: false,
    inventory: {
      harnesses: [{ id: 'claude', name: 'Claude', installed: true, installedVersion: '2.0.0', source: foreignSource, activeCommand: 'claude', activePath: foreignActivePath, health: 'warn', healthNote: '--version timed out' }],
      utilities: [],
      ecosystem: {
        mcpServers: [
          { name: 'healthy-mcp', harnessId: 'claude', command: 'npx', broken: false, status: 'ok' },
          { name: 'broken-mcp', harnessId: 'claude', command: 'missing-bin', broken: true, commandMissing: true, status: 'broken' },
        ],
        skills: [],
      },
    },
    outPath: simpleBundle,
    singleFile: true,
    env: cli.env,
    homeDir: cli.home,
    configDir: cli.cfg,
  });
  const cliDirTarget = path.join(root, 'explicit-cli-sandbox');
  const cliApplyDir = runHm(['repro', 'apply', simpleBundle, '--sandbox', '--dir', cliDirTarget, '--json'], cli.env);
  assert.equal(cliApplyDir.status, 0, cliApplyDir.stderr);
  const cliApplyJson = JSON.parse(cliApplyDir.stdout);
  assert.equal(fs.realpathSync(cliApplyJson.sandbox.root), fs.realpathSync(cliDirTarget), 'CLI --dir must be used instead of temp dir');
  assert.equal(cliApplyJson.sandbox.kept, true);
  assert.ok(fs.existsSync(path.join(cliDirTarget, 'overlay.json')));

  // 5. Cross-OS replay `--exec -- sbom` identifies the captured foreign OS (not replay host OS)
  const crossSbomExec = runHm(['repro', 'apply', simpleBundle, '--sandbox', '--exec', '--json', '--', 'sbom', '--no-desktop', '--no-mcp', '--no-skills'], cli.env);
  assert.equal(crossSbomExec.status, 0, crossSbomExec.stderr);
  const crossBom = JSON.parse(JSON.parse(crossSbomExec.stdout).exec.stdout);
  assert.equal(crossBom.metadata.component['bom-ref'], `host:${foreignPlatform}:x64`);
  assert.equal(crossBom.metadata.component.properties.find((p) => p.name === 'hm:platform')?.value, foreignPlatform);

  // 6. Failed probe outcomes (`health: 'warn'` / timeout) preserved with non-zero exit + stderr
  const capturedSingle = JSON.parse(fs.readFileSync(simpleBundle, 'utf8'));
  const claudeProbe = capturedSingle.env.probes.find((p) => p.id === 'claude');
  assert.equal(claudeProbe?.exitCode, 1);
  assert.match(claudeProbe?.stderr || '', /timed out/i);

  // 7. `--failed-only` retains broken MCP servers and excludes healthy ones
  const failedEcoBundle = path.join(root, 'failed-eco.hm-repro.json');
  await captureReproBundle({
    failedOnly: true,
    includeConfigs: false,
    includeDoctor: false,
    inventory: {
      harnesses: [],
      utilities: [],
      ecosystem: {
        mcpServers: [
          { name: 'ok-mcp', harnessId: 'claude', broken: false, status: 'ok' },
          { name: 'bad-mcp', harnessId: 'claude', broken: true, commandMissing: true, status: 'broken' },
        ],
        skills: [],
      },
    },
    outPath: failedEcoBundle,
    singleFile: true,
    env: cli.env,
    homeDir: cli.home,
    configDir: cli.cfg,
  });
  const failedEcoBom = JSON.parse(fs.readFileSync(failedEcoBundle, 'utf8')).bom;
  assert.equal(failedEcoBom.components.some((c) => c.name === 'bad-mcp'), true);
  assert.equal(failedEcoBom.components.some((c) => c.name === 'ok-mcp'), false);

  // 8. `extractJsonMcpServers` derives safe `packageSpec` for live npx/uvx MCP servers
  const mcpEntries = extractJsonMcpServers(
    {
      mcpServers: {
        gh: { command: 'npx', args: ['-y', '@modelcontextprotocol/server-github@1.0.0'] },
        py: { command: 'uvx', args: ['mcp-server-git', '--repository', '/tmp/secret'] },
      },
    },
    'Claude Code',
    path.join(cli.home, '.claude.json'),
    { homeDir: cli.home, pathResolver: () => '/usr/bin/npx' }
  );
  const mcpBom = buildCycloneDxSbom({ ecosystem: { mcpServers: mcpEntries, skills: [] } }, { ctx: ctxAnon });
  assert.equal(mcpBom.components.find((c) => c.name === 'gh')?.purl, 'pkg:npm/%40modelcontextprotocol/server-github');
  assert.equal(mcpBom.components.find((c) => c.name === 'py')?.purl, 'pkg:pypi/mcp-server-git');

  // 9. `hm sbom --cached` rejects incomplete inventory cache missing requested buckets
  const partialCacheDir = path.join(root, 'partial-cache');
  const partialCfgDir = path.join(root, 'partial-cfg');
  fs.mkdirSync(partialCacheDir, { recursive: true });
  fs.mkdirSync(partialCfgDir, { recursive: true });
  fs.writeFileSync(
    path.join(partialCacheDir, 'inventory-cache.json'),
    JSON.stringify({ schemaVersion: 1, buckets: { harnesses: { items: [], ts: Date.now() } } }),
    'utf8'
  );
  const partialRes = runHm(['sbom', '--cached'], { ...cli.env, HM_CONFIG_DIR: partialCfgDir, HM_CACHE_DIR: partialCacheDir });
  assert.equal(partialRes.status, 1);
  assert.match(partialRes.stderr, /incomplete|CACHE_MISS/i);

  // 10. Auto-SBOM try-lock returns immediately (non-blocking) when lock is held by a live PID
  const lockCfgDir = path.join(root, 'locked-cfg');
  fs.mkdirSync(lockCfgDir, { recursive: true });
  fs.writeFileSync(path.join(lockCfgDir, '.hm-sbom.lock'), `${process.pid}.0.live`, 'utf8');
  const t0 = performance.now();
  const lockedRes = maybeUpdateAutoSbom({ harnesses: [], utilities: [] }, { configDir: lockCfgDir, env: cli.env, config: { autoSbom: true } });
  const elapsed = performance.now() - t0;
  assert.equal(lockedRes.ok, false);
  assert.equal(lockedRes.reason, 'locked');
  assert.ok(elapsed < 500, `non-blocking lock must return immediately, took ${elapsed}ms`);

  // 11. Windows sandbox shim synthesis writes untrusted output (including quotes & metacharacters) into shim-data/*.out, never into .cmd source
  const evilProbeBundle = path.join(root, 'evil-probe.hm-repro.json');
  await captureReproBundle({
    platform: 'win32',
    arch: 'x64',
    includeConfigs: false,
    includeDoctor: false,
    inventory: {
      harnesses: [{ id: 'claude', name: 'Claude', installed: true, installedVersion: '1.0"&calc.exe|echo', activeCommand: 'claude', activePath: 'C:\\Tools\\claude.exe', source: 'winget' }],
      utilities: [],
    },
    outPath: evilProbeBundle,
    singleFile: true,
    env: cli.env,
    homeDir: cli.home,
    configDir: cli.cfg,
  });
  const winSbx = prepareReproSandbox(evilProbeBundle, { platform: 'win32', keep: false });
  t.after(() => winSbx.remove());
  const cmdSource = fs.readFileSync(path.join(winSbx.slotDirs[0], 'claude.cmd'), 'utf8');
  assert.equal(cmdSource.includes('calc.exe'), false, 'Windows .cmd shim must never contain untrusted probe output');
  assert.ok(cmdSource.includes('type "%~dp0..\\..\\shim-data\\slot-00\\claude.out"'));
  assert.ok(fs.readFileSync(path.join(winSbx.root, 'shim-data', 'slot-00', 'claude.out'), 'utf8').includes('calc.exe'));

  // 12. Replay `--exec` blocks outside input paths on `--diff` and `repro inspect`, and honors pre-aborted AbortSignal
  const fakeSbx2 = { root: path.join(root, 'sbx2'), cwd: path.join(root, 'sbx2', 'workspace') };
  assert.throws(() => validateReplayExecArgs(['sbom', '--diff', path.join(root, 'host-bom.json')], fakeSbx2), (e) => e?.code === 'EACCES');
  assert.throws(() => validateReplayExecArgs(['repro', 'inspect', path.join(root, 'host-bundle')], fakeSbx2), (e) => e?.code === 'EACCES');
  assert.doesNotThrow(() => validateReplayExecArgs(['sbom', '--diff', 'latest'], fakeSbx2));
  assert.doesNotThrow(() => validateReplayExecArgs(['sbom', '--diff', '-1'], fakeSbx2));
  const ac = new AbortController();
  ac.abort();
  await assert.rejects(
    () => runReproSandboxExec(winSbx, ['--version'], { signal: ac.signal }),
    (err) => err?.name === 'AbortError'
  );

  // 13. `inferMcpPackageSpec` never treats `--otp <code>` or unknown flag values as package names
  assert.equal(inferMcpPackageSpec('npx', ['--otp', '123456', '@scope/pkg']), null);
  assert.equal(inferMcpPackageSpec('npx', ['--registry', 'https://private.local', '@scope/pkg']), null);
  assert.deepEqual(inferMcpPackageSpec('npx', ['-y', '@scope/pkg@1.0.0']), { type: 'npm', name: '@scope/pkg' });
  assert.deepEqual(inferMcpPackageSpec('uvx', ['--from', 'mcp-server-git', 'mcp-server-git']), { type: 'pypi', name: 'mcp-server-git' });

  // 14. Component versions containing username/home paths are redacted BEFORE buildPurl
  const leakVerBom = buildCycloneDxSbom(
    {
      ecosystem: {
        skills: [{ name: 'local-skill', version: `1.0.0+/Users/${fakeUser}/src`, path: `/Users/${fakeUser}/.claude/skills/local-skill` }],
      },
    },
    { ctx: ctxAnon }
  );
  const leakVerStr = JSON.stringify(leakVerBom);
  assert.equal(leakVerStr.includes(fakeUser), false, 'raw username must not survive percent-encoded in purl version');

  // 15. Directory `integrity.json` with injected secret flags `secretScanClean: false`
  const secDir = path.join(root, 'int-sec-dir');
  await captureReproBundle({
    inventory: { harnesses: [], utilities: [] },
    outPath: secDir,
    includeConfigs: false,
    includeDoctor: false,
    env: cli.env,
    homeDir: cli.home,
    configDir: cli.cfg,
  });
  const intObj = JSON.parse(fs.readFileSync(path.join(secDir, 'integrity.json'), 'utf8'));
  intObj.extraNote = FAKE_ANTHROPIC_KEY;
  fs.writeFileSync(path.join(secDir, 'integrity.json'), JSON.stringify(intObj, null, 2) + '\n', 'utf8');
  const intInsp = inspectReproBundle(secDir);
  assert.equal(intInsp.secretScanClean, false, 'directory integrity.json must be scanned for secrets');

  // 16. Single-file bundle rejects wrong `integrity.schemaVersion` and deeply nested JSON
  const badVerFile = path.join(root, 'bad-int-ver.hm-repro.json');
  const sfBase = JSON.parse(fs.readFileSync(simpleBundle, 'utf8'));
  sfBase.integrity.schemaVersion = 99;
  fs.writeFileSync(badVerFile, JSON.stringify(sfBase), 'utf8');
  assert.equal(inspectReproBundle(badVerFile).ok, false);

  // 17. Existing in-sandbox regular file passes `validateReplayExecArgs` (parent checked as dir, leaf checked separately)
  const inSbxFile = path.join(winSbx.cwd, 'local-bom.json');
  fs.writeFileSync(inSbxFile, '{}\n', 'utf8');
  assert.doesNotThrow(() => validateReplayExecArgs(['sbom', '--diff', './local-bom.json'], winSbx));

  // 18. Sanitized overlay WSL distros preserve family (`ubuntu`, not `other`)
  assert.deepEqual(sanitizeWslDistros([{ index: 0, family: 'ubuntu', version: 2 }]), [{ index: 0, family: 'ubuntu', version: 2 }]);

  // 19. `hm sbom --diff --out <file>` rejects conflicting options before scanning
  const diffOutRes = runHm(['sbom', '--diff', '--out', path.join(root, 'diff.json')], cli.env);
  assert.equal(diffOutRes.status, 2);

  // 20. Executable restore targets blocked & repro sandbox probes restricted strictly to generated shim dirs
  assert.equal(classifyReproConfigRelPath('configs/home/AppData/Local/bin/rg.cmd').ok, false);
  assert.equal(classifyReproConfigRelPath('configs/home/AppData/Local/bin/rg.bat').ok, false);
  const homeAppDataFake = path.join(winSbx.root, 'home', 'AppData', 'Local', 'fake.cmd');
  fs.mkdirSync(path.dirname(homeAppDataFake), { recursive: true });
  fs.writeFileSync(homeAppDataFake, '@echo hi\r\n', 'utf8');
  assert.equal(isConfinedSandboxExecutable(homeAppDataFake, winSbx.env), false, 'repro sandbox must refuse executing restored AppData files');
  assert.equal(isConfinedSandboxExecutable(path.join(winSbx.slotDirs[0], 'claude.cmd'), winSbx.env), true);

  // 21. `environmentId` stripped from exported `config.json` when `shareEnvironmentId: false`
  const optOutCfgPath = path.join(cli.cfg, 'config.json');
  fs.writeFileSync(optOutCfgPath, JSON.stringify({ shareEnvironmentId: false, environmentId: '11111111-2222-4333-8444-555555555555', theme: 'nord' }, null, 2) + '\n', 'utf8');
  const optOutBundle = path.join(root, 'opt-out-env-id.hm-repro.json');
  await captureReproBundle({
    inventory: { harnesses: [], utilities: [] },
    outPath: optOutBundle,
    singleFile: true,
    includeDoctor: false,
    discoverTargetsFn: async () => ({ targets: [optOutCfgPath] }),
    env: cli.env,
    homeDir: cli.home,
    configDir: cli.cfg,
  });
  assert.equal(fs.readFileSync(optOutBundle, 'utf8').includes('11111111-2222-4333-8444-555555555555'), false, 'environmentId must be removed when shareEnvironmentId is false');

  // 22. JSON-escaped mixed-case Windows profile paths (`C:\\Users\\ALICE\\bin`) redacted completely
  const winHome = 'C:\\Users\\Alice';
  const winCtx = createReproAnonymizer({ platform: 'win32', username: 'Alice', homeDir: winHome, env: { USERPROFILE: winHome, USERNAME: 'Alice' } });
  const winJsonText = anonymizeReproText(JSON.stringify({ dir: 'C:\\Users\\ALICE\\bin' }), winCtx);
  assert.equal(/alice/i.test(winJsonText), false, 'mixed-case JSON-escaped Windows username must be redacted');
  assert.equal(scanForSurvivingSecrets(winJsonText, { ctx: winCtx }).ok, true);

  // 23. Utility `osPackageName` emits accurate brew PURL (`pkg:brew/ripgrep`), unknown manager package falls back to generic
  const utilBom = buildCycloneDxSbom({
    utilities: [
      { id: 'util-ripgrep', name: 'ripgrep', installed: true, version: '14.1.0', source: 'brew', osPackageName: 'ripgrep', activePath: '/opt/homebrew/bin/rg' },
      { id: 'util-mystery', name: 'mystery', installed: true, version: '1.0.0', source: 'brew', activePath: '/opt/homebrew/bin/mystery' },
    ],
  });
  assert.equal(utilBom.components.find((c) => c['bom-ref'] === 'utility:util-ripgrep:slot-0')?.purl, 'pkg:brew/ripgrep@14.1.0');
  assert.equal(utilBom.components.find((c) => c['bom-ref'] === 'utility:util-mystery:slot-0')?.purl, 'pkg:generic/utility/util-mystery@1.0.0');

  // 24. Off-PATH harness preserved in `off-path-shims/` (knownBinDirs, not PATH) & simulated overlay rows carry `commands`
  const offPathBundle = path.join(root, 'off-path.hm-repro.json');
  await captureReproBundle({
    platform: process.platform,
    arch: process.arch,
    includeConfigs: false,
    includeDoctor: false,
    inventory: {
      harnesses: [{ id: 'codex', name: 'Codex', installed: true, inPath: false, installedVersion: '1.2.3', activeCommand: 'codex', activePath: path.join(cli.home, 'hidden', 'codex'), source: 'npm' }],
      utilities: [],
    },
    outPath: offPathBundle,
    singleFile: true,
    env: cli.env,
    homeDir: cli.home,
    configDir: cli.cfg,
  });
  const offSbx = prepareReproSandbox(offPathBundle, { keep: false });
  t.after(() => offSbx.remove());
  const roots = resolveSandboxedDiscoveryRoots({ env: offSbx.env });
  assert.ok(roots && roots.knownBinDirs.some((d) => d.includes('off-path-shims')), 'off-PATH shim dir must be in knownBinDirs');
  assert.equal(offSbx.env.PATH.includes('off-path-shims'), false, 'off-PATH shim dir must NOT be in PATH');
  const ovWithCmds = readReproOverlay({ HM_REPRO_OVERLAY: path.join(cliDirTarget, 'overlay.json') });
  assert.ok(Array.isArray(ovWithCmds?.harnesses[0]?.commands) && ovWithCmds.harnesses[0].commands.includes('claude'));

  // 25. Leading-whitespace replay paths rejected, malformed SBOM components rejected, utility duplicates emit probe slots, timed-out probe keeps empty stdout
  assert.throws(() => validateReplayExecArgs(['repro', 'inspect', ' /etc/passwd'], winSbx), (e) => e?.code === 'EACCES');
  const badBomPath = path.join(root, 'malformed-bom.cdx.json');
  fs.writeFileSync(badBomPath, JSON.stringify({ bomFormat: 'CycloneDX', specVersion: '1.6', components: [null] }), 'utf8');
  assert.equal(readLocalSbomFile(badBomPath).ok, false);
  const dupUtilBundle = path.join(root, 'dup-util.hm-repro.json');
  await captureReproBundle({
    platform: process.platform,
    arch: process.arch,
    includeConfigs: false,
    includeDoctor: false,
    inventory: {
      harnesses: [{ id: 'claude', name: 'Claude', installed: true, installedVersion: 'timeout', activeCommand: 'claude', activePath: path.join(cli.home, 'bin', 'claude'), source: 'npm', health: 'warn', healthNote: '--version timed out' }],
      utilities: [{ id: 'util-rg', name: 'rg', installed: true, version: '14.1.0', activePath: path.join(cli.home, 's0', 'rg'), source: 'brew', duplicates: [{ path: path.join(cli.home, 's1', 'rg'), version: '13.0.0', source: 'cargo' }] }],
    },
    outPath: dupUtilBundle,
    singleFile: true,
    env: cli.env,
    homeDir: cli.home,
    configDir: cli.cfg,
  });
  const dupUtilDoc = JSON.parse(fs.readFileSync(dupUtilBundle, 'utf8'));
  assert.equal(dupUtilDoc.env.probes.filter((p) => p.kind === 'utility' && p.id === 'util-rg').length, 2);
  const timeoutSbx = prepareReproSandbox(dupUtilBundle, { platform: 'linux', keep: false });
  t.after(() => timeoutSbx.remove());
  const timeoutShimSrc = fs.readFileSync(path.join(timeoutSbx.slotDirs[0], 'claude'), 'utf8');
  assert.equal(timeoutShimSrc.includes('claude timeout'), false, 'timed-out probe with empty stdout must not synthesize stdout from version');

  // 26. `ps` blocked in replay `--exec`, `repro inspect -- <bundle>` preserves `--` positional, tainted prior SBOM not rotated to sbom.prev.cdx.json
  assert.throws(() => validateReplayExecArgs(['ps'], winSbx), (e) => e?.code === 'EACCES');
  const dashInspRes = runHm(['repro', 'inspect', '--json', '--', simpleBundle], cli.env);
  assert.equal(dashInspRes.status, 0, dashInspRes.stderr);
  assert.equal(JSON.parse(dashInspRes.stdout).ok, true);
  const taintCfgDir = path.join(root, 'taint-cfg');
  fs.mkdirSync(taintCfgDir, { recursive: true });
  fs.writeFileSync(
    path.join(taintCfgDir, 'sbom.cdx.json'),
    JSON.stringify({ bomFormat: 'CycloneDX', specVersion: '1.6', components: [{ name: FAKE_ANTHROPIC_KEY }] }, null, 2) + '\n',
    'utf8'
  );
  const rotRes = maybeUpdateAutoSbom({ harnesses: [], utilities: [] }, { configDir: taintCfgDir, env: cli.env, config: { autoSbom: true } });
  assert.equal(rotRes.ok, true);
  assert.equal(rotRes.rotated, false, 'secret-tainted prior sbom.cdx.json must never be rotated into sbom.prev.cdx.json');
  assert.equal(fs.existsSync(path.join(taintCfgDir, 'sbom.prev.cdx.json')), false);
});

test('#1070 round-5 hardening: personal memory exclusion, utility overlay fields, normalized hash ignores latestVersion, decoded secret scan & inspect sanitization', async (t) => {
  const root = makeTempDir(t, 'hm-1070-r5-');
  const cli = makeCliEnv(root);

  // 1. Personal agent memory files/dirs blocked before open while `.config/Claude` is allowed
  assert.deepEqual(classifyReproConfigRelPath('configs/home/.claude/MEMORY.md'), { ok: false, reason: 'blocked-personal-memory' });
  assert.deepEqual(classifyReproConfigRelPath('configs/home/.claude/USER.md'), { ok: false, reason: 'blocked-personal-memory' });
  assert.deepEqual(classifyReproConfigRelPath('configs/home/.claude/memory/daily.txt'), { ok: false, reason: 'blocked-personal-memory' });
  assert.equal(classifyReproConfigRelPath('configs/home/.config/Claude/claude_desktop_config.json').ok, true);

  const memFile = path.join(cli.home, '.claude', 'MEMORY.md');
  const memDirFile = path.join(cli.home, '.claude', 'memories', 'private.txt');
  const claudeCfg = path.join(cli.home, '.config', 'Claude', 'claude_desktop_config.json');
  fs.mkdirSync(path.dirname(memFile), { recursive: true });
  fs.mkdirSync(path.dirname(memDirFile), { recursive: true });
  fs.mkdirSync(path.dirname(claudeCfg), { recursive: true });
  fs.writeFileSync(memFile, 'private user notes\n', 'utf8');
  fs.writeFileSync(memDirFile, 'private journal entry\n', 'utf8');
  fs.writeFileSync(claudeCfg, JSON.stringify({ mcpServers: {} }, null, 2) + '\n', 'utf8');

  const memBundle = path.join(root, 'mem-policy.hm-repro.json');
  const memRes = await captureReproBundle({
    inventory: {
      harnesses: [],
      utilities: [
        {
          id: 'util-rg',
          name: 'ripgrep',
          installed: true,
          version: '14.1.0',
          activePath: path.join(cli.home, 'bin', 'rg'),
          source: 'brew',
          packageManager: 'brew',
          packageName: 'ripgrep',
          npmPkg: null,
          osPackageName: 'ripgrep',
          brewFormula: 'ripgrep',
          wingetId: 'BurntSushi.ripgrep.MSVC',
          pypiPkg: 'rg-cli',
          cargoCrate: 'ripgrep',
          scoopPkg: 'ripgrep',
          duplicates: [{ path: path.join(cli.home, 'alt', 'rg'), version: '13.0.0', source: 'cargo', packageName: 'ripgrep' }],
        },
      ],
    },
    outPath: memBundle,
    singleFile: true,
    includeDoctor: false,
    discoverTargetsFn: async () => ({ targets: [memFile, memDirFile, claudeCfg] }),
    env: cli.env,
    homeDir: cli.home,
    configDir: cli.cfg,
  });
  assert.equal(memRes.ok, true);
  assert.equal(memRes.configCount, 1);
  const memDoc = JSON.parse(fs.readFileSync(memBundle, 'utf8'));
  assert.ok(Object.keys(memDoc.configs).some((k) => k.endsWith('/.config/Claude/claude_desktop_config.json')));
  assert.equal(Object.keys(memDoc.configs).some((k) => /memory|memories/i.test(k)), false);
  assert.equal(memDoc.env.configs.skipped.filter((s) => s.reason === 'blocked-personal-memory').length, 2);

  // 2. Utility overlay preserves package manager fields and duplicates through --simulate-host
  const simSbx = prepareReproSandbox(memBundle, { simulateHost: true, keep: false });
  t.after(() => simSbx.remove());
  const ov = readReproOverlay(simSbx.env);
  assert.ok(ov && ov.utilities.length === 1);
  assert.equal(ov.utilities[0].packageManager, 'brew');
  assert.equal(ov.utilities[0].osPackageName, 'ripgrep');
  assert.equal(ov.utilities[0].brewFormula, 'ripgrep');
  assert.equal(ov.utilities[0].wingetId, 'BurntSushi.ripgrep.MSVC');
  assert.equal(ov.utilities[0].pypiPkg, 'rg-cli');
  assert.equal(ov.utilities[0].cargoCrate, 'ripgrep');
  assert.equal(ov.utilities[0].scoopPkg, 'ripgrep');
  assert.equal(ov.utilities[0].duplicates.length, 1);
  assert.equal(ov.utilities[0].duplicates[0].source, 'cargo');

  // 3. computeSbomNormalizedHash excludes volatile hm:latestVersion so offline/online scans do not churn auto-SBOM
  const invOffline = {
    harnesses: [{ id: 'claude', name: 'Claude', installed: true, installedVersion: '1.0.0', latestVersion: null, activeCommand: 'claude', activePath: '/usr/local/bin/claude', source: 'npm' }],
    utilities: [{ id: 'util-rg', name: 'ripgrep', installed: true, version: '14.1.0', latestVersion: null, activePath: '/usr/local/bin/rg', source: 'brew', osPackageName: 'ripgrep' }],
  };
  const invOnline = {
    harnesses: [{ ...invOffline.harnesses[0], latestVersion: '2.0.0' }],
    utilities: [{ ...invOffline.utilities[0], latestVersion: '15.0.0' }],
  };
  const bomOffline = buildCycloneDxSbom(invOffline, { offline: true });
  const bomOnline = buildCycloneDxSbom(invOnline, { offline: false });
  assert.equal(computeSbomNormalizedHash(bomOffline), computeSbomNormalizedHash(bomOnline));
  const hashCfgDir = path.join(root, 'hash-cfg');
  fs.mkdirSync(hashCfgDir, { recursive: true });
  const firstUpd = maybeUpdateAutoSbom(invOffline, { configDir: hashCfgDir, env: cli.env, config: { autoSbom: true } });
  assert.equal(firstUpd.updated, true);
  const secondUpd = maybeUpdateAutoSbom(invOnline, { configDir: hashCfgDir, env: cli.env, config: { autoSbom: true } });
  assert.equal(secondUpd.ok, true);
  assert.equal(secondUpd.updated, false, 'volatile hm:latestVersion alone must not rotate auto-SBOM');
  assert.equal(fs.existsSync(path.join(hashCfgDir, 'sbom.prev.cdx.json')), false);

  // 4. Single-file inspect scans decoded bom/env (catching JSON unicode-escaped secrets) and sanitizes host/TLS/metadata output
  const escapedKey = `\\u0073${FAKE_ANTHROPIC_KEY.slice(1)}`;
  const sfDoc = JSON.parse(fs.readFileSync(memBundle, 'utf8'));
  sfDoc.env.note = 'PLACEHOLDER_ESCAPED_SECRET';
  sfDoc.env.hmVersion = `2.15.0-${FAKE_GH_TOKEN}`;
  sfDoc.env.host.release = `6.8.0-${FAKE_GH_TOKEN}`;
  sfDoc.env.host.injectedField = 'should-be-dropped';
  sfDoc.env.networkTlsSignals.injectedProxyUrl = 'https://user:pass@corp.invalid:8080';
  const rawEscaped = JSON.stringify(sfDoc, null, 2).replace('"PLACEHOLDER_ESCAPED_SECRET"', `"${escapedKey}"`) + '\n';
  const escBundle = path.join(root, 'escaped-secret.hm-repro.json');
  fs.writeFileSync(escBundle, rawEscaped, 'utf8');
  const escInsp = inspectReproBundle(escBundle);
  assert.equal(escInsp.secretScanClean, false, 'decoded JSON unicode-escaped secret must fail secretScanClean');
  assert.ok(escInsp.warnings.some((w) => w.includes('decoded "env.json"')));
  assert.equal(String(escInsp.hmVersion || '').includes(FAKE_GH_TOKEN), false, 'hmVersion must be redacted in inspect output');
  assert.equal(String(escInsp.host?.release || '').includes(FAKE_GH_TOKEN), false, 'host.release must be redacted in inspect output');
  assert.equal(Object.hasOwn(escInsp.host || {}, 'injectedField'), false, 'non-allowlisted host fields must be stripped');
  assert.equal(Object.hasOwn(escInsp.networkTlsSignals || {}, 'injectedProxyUrl'), false, 'non-allowlisted TLS fields must be stripped');
});
