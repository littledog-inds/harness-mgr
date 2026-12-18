// Comprehensive unit, integration, and TUI tests for #1071:
// - `hm repro apply --provision` (plan, strict PURL regexes, .ps1/.sh/Dockerfile script emission)
// - Guarded `--apply` (`--i-understand-this-modifies-host`, cross-OS refusal except dockerfile, allowlisted shell:false argv)
// - `--include-configs` pre-mutation backup, no-clobber default, `--force` override, symlink safety
// - Post-provision CycloneDX 1.6 SBOM fidelity diff (exact-match, version-drift, source-drift, missing, manual-only)
// - TUI non-blocking redacted repro capture (pure renderFrame, redaction confirmation, saved path)
// - Bug-report `--single-file` repro bundle summary integration (TUI `[r]` + CLI `--repro-bundle`)

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { stripAnsi, setColorEnabled, isColorEnabled, setIconMode, getIconMode } from '../../src/ansi.js';
import { buildBugReportDraft } from '../../src/bug-report.js';
import { realpathPhysical } from '../../src/physical-dir.js';
import { captureReproBundle, captureReproBundleAsync } from '../../src/repro/capture.js';
import {
  buildProvisionPlan,
  classifyProvisionConfigRelPath,
  computeProvisionFidelityDiff,
  parsePurl,
  renderProvisionScript,
  validateAllowlistedArgv,
  validateProvisionPurl,
} from '../../src/repro/provision.js';
import { applyProvisionConfigs, applyProvisionConfigsAsync, executeReproProvision, writeProvisionScriptFile } from '../../src/repro/provision-apply.js';
import { buildCycloneDxSbom } from '../../src/repro/cyclonedx.js';
import {
  SAFE_BUG_REPORT_REPRO_FILENAME,
  buildReproBundleSummary,
  formatReproBundleMarkdownSection,
  inspectSingleFileReproForBugReport,
  inspectSingleFileReproForBugReportAsync,
} from '../../src/repro/bug-report-repro.js';
import { createInitialTuiState } from '../../src/tui/state.js';
import { renderFrame } from '../../src/tui/render.js';
import { renderBugReportModal } from '../../src/tui/modals.js';
import { buildCommandPaletteItems } from '../../src/tui/palette.js';
import { createReproActions } from '../../src/tui/actions/repro.js';
import { createMutationGate, guardMutationServices, runWithInputSource } from '../../src/remote/capability.js';
import { BugReportController } from '../../src/tui/actions/bug-report.js';
import { handleBugReportModalKeypress } from '../../src/tui/keypress/bug-report-modal.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const HM_BIN = path.join(REPO_ROOT, 'bin', 'hm.js');

function makeTempDir(prefix = 'hm-1071-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function sha256(text) {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

function makeFixtureBom(components, platform = process.platform, arch = process.arch) {
  return {
    $schema: 'http://cyclonedx.org/schema/bom-1.6.schema.json',
    bomFormat: 'CycloneDX',
    specVersion: '1.6',
    serialNumber: 'urn:uuid:11111111-1111-4111-8111-111111111111',
    version: 1,
    metadata: {
      timestamp: '2026-12-15T00:00:00.000Z',
      component: {
        type: 'operating-system',
        'bom-ref': `host:${platform}:${arch}`,
        name: `${platform}-${arch}`,
        version: 'test-release',
        properties: [
          { name: 'hm:platform', value: platform },
          { name: 'hm:arch', value: arch },
        ],
      },
    },
    components,
    dependencies: [{ ref: `host:${platform}:${arch}`, dependsOn: components.map((c) => c['bom-ref']) }],
  };
}

function writeValidDirectoryBundle(dirPath, { components, platform = process.platform, arch = process.arch, configs = {} }) {
  fs.mkdirSync(dirPath, { recursive: true });
  const bom = makeFixtureBom(components, platform, arch);
  const env = {
    schemaVersion: 1,
    capturedAt: '2026-12-15T00:00:00.000Z',
    hmVersion: '2.16.0',
    offline: true,
    failedOnly: false,
    host: { platform, arch, release: 'test', nodeVersion: process.version, isWsl: false, shell: 'bash', wslDistros: [] },
    pathEntries: [],
    shadows: [],
    packageManagers: {},
    probes: [],
    networkTlsSignals: { offlineMode: true },
    diagnostics: { included: false, errorCount: 0, warnCount: 0, issues: [] },
    inventory: { harnesses: [], utilities: [], desktopApps: [], ecosystem: null },
    configs: {
      included: Object.keys(configs).length > 0,
      exportedCount: Object.keys(configs).length,
      skippedSensitiveCount: 0,
      files: Object.keys(configs).map((relPath) => ({
        relPath,
        originalPath: `<HOME>/${relPath}`,
        sha256: sha256(configs[relPath]),
        sizeBytes: Buffer.byteLength(configs[relPath], 'utf8'),
        redacted: true,
      })),
      skipped: [],
    },
  };
  const bomText = JSON.stringify(bom, null, 2) + '\n';
  const envText = JSON.stringify(env, null, 2) + '\n';
  const filesMap = {
    'bom.cdx.json': sha256(bomText),
    'env.json': sha256(envText),
  };
  fs.writeFileSync(path.join(dirPath, 'bom.cdx.json'), bomText, 'utf8');
  fs.writeFileSync(path.join(dirPath, 'env.json'), envText, 'utf8');
  for (const [relPath, content] of Object.entries(configs)) {
    const abs = path.join(dirPath, relPath);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, 'utf8');
    filesMap[relPath] = sha256(content);
  }
  const integrity = { schemaVersion: 1, algorithm: 'sha256', files: filesMap };
  fs.writeFileSync(path.join(dirPath, 'integrity.json'), JSON.stringify(integrity, null, 2) + '\n', 'utf8');
  return { bom, env, configs };
}

function makeRichComponents() {
  return [
    {
      type: 'application',
      'bom-ref': 'harness:claude:slot-0',
      name: 'Claude Code',
      version: '1.2.3',
      purl: 'pkg:npm/%40anthropic-ai/claude-code@1.2.3',
      properties: [
        { name: 'hm:kind', value: 'harness' },
        { name: 'hm:id', value: 'claude' },
        { name: 'hm:active', value: 'true' },
        { name: 'hm:source', value: 'npm' },
      ],
    },
    {
      // Shadowed / inactive slot must be excluded from provisioning
      type: 'application',
      'bom-ref': 'harness:claude:slot-1',
      name: 'Claude Code',
      version: '1.0.0',
      purl: 'pkg:npm/%40anthropic-ai/claude-code@1.0.0',
      properties: [
        { name: 'hm:kind', value: 'harness' },
        { name: 'hm:id', value: 'claude' },
        { name: 'hm:active', value: 'false' },
        { name: 'hm:source', value: 'npm' },
      ],
    },
    {
      type: 'application',
      'bom-ref': 'utility:util-ripgrep:slot-0',
      name: 'ripgrep',
      version: '14.1.0',
      purl: 'pkg:brew/ripgrep@14.1.0',
      properties: [
        { name: 'hm:kind', value: 'utility' },
        { name: 'hm:id', value: 'util-ripgrep' },
        { name: 'hm:active', value: 'true' },
        { name: 'hm:source', value: 'homebrew' },
      ],
    },
    {
      type: 'application',
      'bom-ref': 'harness:aider:slot-0',
      name: 'Aider',
      version: '0.50.0',
      purl: 'pkg:pypi/aider-chat@0.50.0',
      properties: [
        { name: 'hm:kind', value: 'harness' },
        { name: 'hm:id', value: 'aider' },
        { name: 'hm:active', value: 'true' },
        { name: 'hm:source', value: 'uv' },
      ],
    },
    {
      type: 'application',
      'bom-ref': 'utility:util-fd:slot-0',
      name: 'fd',
      version: '10.2.0',
      purl: 'pkg:cargo/fd-find@10.2.0',
      properties: [
        { name: 'hm:kind', value: 'utility' },
        { name: 'hm:id', value: 'util-fd' },
        { name: 'hm:active', value: 'true' },
        { name: 'hm:source', value: 'cargo' },
      ],
    },
    {
      type: 'application',
      'bom-ref': 'utility:util-pwsh:slot-0',
      name: 'PowerShell',
      version: '7.4.6',
      purl: 'pkg:winget/Microsoft.PowerShell@7.4.6',
      properties: [
        { name: 'hm:kind', value: 'utility' },
        { name: 'hm:id', value: 'util-pwsh' },
        { name: 'hm:active', value: 'true' },
        { name: 'hm:source', value: 'winget' },
      ],
    },
    {
      type: 'application',
      'bom-ref': 'utility:util-jq:slot-0',
      name: 'jq',
      version: '1.7.1',
      purl: 'pkg:scoop/main/jq@1.7.1',
      properties: [
        { name: 'hm:kind', value: 'utility' },
        { name: 'hm:id', value: 'util-jq' },
        { name: 'hm:active', value: 'true' },
        { name: 'hm:source', value: 'scoop' },
      ],
    },
    {
      type: 'application',
      'bom-ref': 'desktop:cursor:slot-0',
      name: 'Cursor',
      version: '0.45.0',
      purl: 'pkg:winget/Anysphere.Cursor@0.45.0',
      properties: [
        { name: 'hm:kind', value: 'desktop' },
        { name: 'hm:id', value: 'cursor' },
        { name: 'hm:active', value: 'true' },
        { name: 'hm:source', value: 'desktop' },
      ],
    },
    {
      type: 'application',
      'bom-ref': 'harness:custom-cli:slot-0',
      name: 'Custom Binary\nrm -rf /',
      version: '2.0.0',
      purl: 'pkg:generic/harness/custom-cli@2.0.0',
      properties: [
        { name: 'hm:kind', value: 'harness' },
        { name: 'hm:id', value: 'custom-cli' },
        { name: 'hm:active', value: 'true' },
        { name: 'hm:source', value: 'manual' },
      ],
    },
  ];
}

// ---------------------------------------------------------------------------
// 1. Strict PURL parsing & allowlist regex validation
// ---------------------------------------------------------------------------

test('#1071 validateProvisionPurl accepts valid packages across all 6 ecosystems + manual generic/desktop', () => {
  const npmScoped = validateProvisionPurl('pkg:npm/%40anthropic-ai/claude-code@1.2.3-beta.1');
  assert.equal(npmScoped.ok, true);
  assert.equal(npmScoped.manualOnly, false);
  assert.equal(npmScoped.command, 'npm');
  assert.deepEqual(npmScoped.args, ['install', '-g', '@anthropic-ai/claude-code@1.2.3-beta.1']);

  const winget = validateProvisionPurl('pkg:winget/Microsoft.PowerShell@7.4.6');
  assert.equal(winget.ok, true);
  assert.equal(winget.command, 'winget');
  assert.deepEqual(winget.args, [
    'install', '--exact', '--id', 'Microsoft.PowerShell', '--version', '7.4.6',
    '--accept-source-agreements', '--accept-package-agreements',
  ]);

  const brewCask = validateProvisionPurl('pkg:brew/homebrew/cask/ghostty@1.0.0?cask=true');
  assert.equal(brewCask.ok, true);
  assert.equal(brewCask.command, 'brew');
  assert.deepEqual(brewCask.args, ['install', '--cask', 'homebrew/cask/ghostty']);

  const brewAtVer = validateProvisionPurl('pkg:brew/python%403.12@3.12.7');
  assert.equal(brewAtVer.ok, true);
  assert.deepEqual(brewAtVer.args, ['install', 'python@3.12']);

  const pypi = validateProvisionPurl('pkg:pypi/aider-chat@0.50.0');
  assert.equal(pypi.ok, true);
  assert.equal(pypi.command, 'uv');
  assert.deepEqual(pypi.args, ['tool', 'install', 'aider-chat==0.50.0']);

  const cargo = validateProvisionPurl('pkg:cargo/ripgrep@14.1.0');
  assert.equal(cargo.ok, true);
  assert.equal(cargo.command, 'cargo');
  assert.deepEqual(cargo.args, ['install', 'ripgrep', '--version', '14.1.0', '--locked']);

  const scoop = validateProvisionPurl('pkg:scoop/extras/lazygit@0.44.0');
  assert.equal(scoop.ok, true);
  assert.equal(scoop.command, 'scoop');
  assert.deepEqual(scoop.args, ['install', 'extras/lazygit']);

  const generic = validateProvisionPurl('pkg:generic/harness/custom@1.0.0');
  assert.equal(generic.ok, true);
  assert.equal(generic.manualOnly, true);
  assert.equal(generic.reason, 'generic-purl');

  const desktop = validateProvisionPurl('pkg:winget/Anysphere.Cursor@0.45.0', { kind: 'desktop' });
  assert.equal(desktop.ok, true);
  assert.equal(desktop.manualOnly, true);
  assert.equal(desktop.reason, 'commercial-desktop-app');

  // Scanner sentinel `unknown` / `timeout` versions are normalized as unpinned
  const unknownWinget = validateProvisionPurl('pkg:winget/Microsoft.PowerShell@unknown');
  assert.equal(unknownWinget.ok, true);
  assert.equal(unknownWinget.version, null);
  assert.equal(unknownWinget.versionPinned, false);
  assert.equal(unknownWinget.args.includes('--version'), false);

  const timeoutNpm = validateProvisionPurl('pkg:npm/codex@timeout');
  assert.equal(timeoutNpm.ok, true);
  assert.equal(timeoutNpm.version, null);
  assert.equal(timeoutNpm.versionPinned, false);
  assert.deepEqual(timeoutNpm.args, ['install', '-g', 'codex']);

  // Custom registry/source qualifiers cannot be faithfully reproduced -> manual-only
  const customReg = validateProvisionPurl('pkg:npm/private-pkg@1.0.0?repository_url=https%3A%2F%2Fnpm.internal.example');
  assert.equal(customReg.ok, true);
  assert.equal(customReg.manualOnly, true);
  assert.ok(customReg.reason.startsWith('custom-package-source:'));
});

test('#1071 validateProvisionPurl rejects shell injection, command substitution, traversal, and malformed IDs', () => {
  const malicious = [
    'pkg:npm/foo;rm%20-rf%20/@1.0.0',
    'pkg:npm/foo;id@1.0.0',
    'pkg:npm/$(whoami)@1.0.0',
    'pkg:npm/%60id%60@1.0.0',
    'pkg:npm/foo|sh@1.0.0',
    'pkg:npm/foo&&calc@1.0.0',
    'pkg:npm/foo%0Arm%20-rf%20/@1.0.0',
    'pkg:npm/--registry=https://evil.example@1.0.0',
    'pkg:npm/%40bad;scope/pkg@1.0.0',
    'pkg:npm/pkg@1.0.0;id',
    'pkg:npm/pkg@file:../evil',
    'pkg:npm/pkg@latest',
    'pkg:npm/../escape@1.0.0',
    'pkg:npm/foo@1.0.0#subpath',
    'pkg:npm/%ZZ@1.0.0',
    'pkg:winget/NoPublisherDot@1.0.0',
    'pkg:winget/Pub.Pkg|calc@1.0.0',
    'pkg:winget/ns/Pub.Pkg@1.0.0',
    'pkg:brew/-rf',
    'pkg:brew/bad/tap/extra/formula',
    'pkg:pypi/pkg;touch%20pwned@1.0.0',
    'pkg:pypi/ns/pkg@1.0.0',
    'pkg:cargo/1starts-with-digit@1.0.0',
    'pkg:cargo/crate@not-semver',
    'pkg:scoop/bad$bucket/app',
    'pkg:curl/https://evil.example/install.sh',
    'pkg:apt/jq@1.7',
    'not-a-purl',
    '',
  ];
  for (const bad of malicious) {
    const res = validateProvisionPurl(bad);
    assert.equal(res.ok, false, `Expected malicious/malformed PURL to be rejected: ${bad}`);
  }

  assert.equal(parsePurl('pkg:npm/foo\nbar@1.0.0').ok, false);
  assert.equal(validateAllowlistedArgv('curl', ['https://evil.example']).ok, false);
  assert.equal(validateAllowlistedArgv('sh', ['-c', 'id']).ok, false);
  assert.equal(validateAllowlistedArgv('npm', ['install', '-g', 'foo;id']).ok, false);
  assert.equal(validateAllowlistedArgv('npm', ['install', '-g', 'foo bar']).ok, false);
  assert.equal(validateAllowlistedArgv('npm', ['install', '-g', '../evil']).ok, false);
});

// ---------------------------------------------------------------------------
// 2. Plan construction & bundle-relative .ps1, .sh, Dockerfile script emission
// ---------------------------------------------------------------------------

test('#1071 buildProvisionPlan + renderProvisionScript emits valid bundle-relative .ps1, .sh, and Dockerfile with manual comments', () => {
  const tmp = makeTempDir('hm-1071-scripts-');
  try {
    const bundleDir = path.join(tmp, 'my-bundle');
    writeValidDirectoryBundle(bundleDir, {
      components: makeRichComponents(),
      platform: 'darwin',
      arch: 'arm64',
      configs: {
        'configs/home/.claude/settings.json': '{"theme":"dark"}\n',
        'configs/config/config.json': '{"viewMode":"full"}\n',
      },
    });

    // POSIX .sh
    const shPlan = buildProvisionPlan(bundleDir, { format: 'sh', includeConfigs: true });
    assert.equal(shPlan.ok, true);
    assert.equal(shPlan.skippedInactive.length, 1, 'shadowed slot-1 skipped');
    assert.deepEqual(
      shPlan.steps.map((s) => s.command),
      ['npm', 'brew', 'uv', 'cargo']
    );
    // winget, scoop, desktop, and generic should all be in manualSteps for .sh
    assert.ok(shPlan.manualSteps.some((m) => m.reason === 'generic-purl'));
    assert.ok(shPlan.manualSteps.some((m) => m.reason === 'commercial-desktop-app'));
    assert.ok(shPlan.manualSteps.some((m) => m.reason === 'manager-not-available-for-sh'));

    const shScript = renderProvisionScript(shPlan, { bundleRelDir: './my-bundle' });
    assert.ok(shScript.startsWith('#!/usr/bin/env bash\nset -euo pipefail\n'));
    assert.ok(shScript.includes("'npm' 'install' '-g' '@anthropic-ai/claude-code@1.2.3'"));
    assert.ok(shScript.includes("'brew' 'install' 'ripgrep'"));
    assert.ok(shScript.includes("'uv' 'tool' 'install' 'aider-chat==0.50.0'"));
    assert.ok(shScript.includes("'cargo' 'install' 'fd-find' '--version' '10.2.0' '--locked'"));
    assert.ok(shScript.includes("'configs/home/.claude/settings.json'"));
    assert.ok(shScript.includes("'configs/config/config.json'"));
    assert.equal(/curl\s.*\|\s*sh/i.test(shScript), false, 'never emits curl | sh');
    // Comment-newline injection must NOT produce an uncommented `rm -rf /` line
    for (const line of shScript.split('\n')) {
      assert.equal(line.trim().startsWith('rm -rf'), false, `Unexpected injected line: ${line}`);
    }

    // PowerShell .ps1
    const psPlan = buildProvisionPlan(bundleDir, { format: 'ps1', includeConfigs: true });
    assert.equal(psPlan.ok, true);
    assert.deepEqual(
      psPlan.steps.map((s) => s.command),
      ['npm', 'uv', 'cargo', 'winget', 'scoop']
    );
    const psScript = renderProvisionScript(psPlan, { bundleRelDir: './my-bundle' });
    assert.ok(psScript.includes('#Requires -Version 5.1'));
    assert.ok(psScript.includes("& 'winget' 'install' '--exact' '--id' 'Microsoft.PowerShell' '--version' '7.4.6'"));
    assert.ok(psScript.includes("& 'scoop' 'install' 'main/jq'"));
    assert.ok(psScript.includes('Copy-SafeReproConfig'));
    assert.ok(psScript.includes('$segs = @($RelPath -split'));
    assert.ok(psScript.includes('$env:LOCALAPPDATA'));
    assert.ok(psScript.includes('ReparsePoint'));
    assert.ok(psScript.includes('[System.IO.File]::Move($tmp, $dst)'));
    assert.ok(psScript.includes('SHA256]::Create()'));
    assert.ok(psScript.includes('Refused directory target'));
    assert.ok(psScript.includes("configs\\home\\.claude\\settings.json"));
    assert.ok(psScript.includes('# MANUAL [generic-purl]:'));
    assert.ok(psScript.includes('# MANUAL [commercial-desktop-app]:'));
    assert.equal(/iwr\s.*\|\s*iex/i.test(psScript), false);

    // Dockerfile
    const dockerPlan = buildProvisionPlan(bundleDir, { format: 'dockerfile', includeConfigs: true });
    assert.equal(dockerPlan.ok, true);
    assert.deepEqual(
      dockerPlan.steps.map((s) => s.command),
      ['npm', 'uv', 'cargo']
    );
    const dockerfile = renderProvisionScript(dockerPlan);
    assert.ok(dockerfile.includes('FROM node:22-bookworm-slim'));
    assert.ok(dockerfile.includes('COPY --from=ghcr.io/astral-sh/uv:latest /uv /uvx /usr/local/bin/'));
    assert.ok(dockerfile.includes('apt-get install -y --no-install-recommends cargo'));
    assert.ok(dockerfile.includes('ENV PATH="/root/.local/bin:/root/.cargo/bin:${PATH}"'));
    assert.ok(dockerfile.includes("RUN 'npm' 'install' '-g' '@anthropic-ai/claude-code@1.2.3'"));
    assert.ok(dockerfile.includes('COPY ["configs/home/.claude/settings.json","/root/.claude/settings.json"]'));
    assert.ok(dockerfile.includes('sha256sum -c -'));
    assert.ok(dockerfile.includes('COPY ["configs/config/config.json","/root/.config/harness-mgr/config.json"]'));
    assert.ok(dockerfile.includes('# MANUAL [generic-purl]:'));
    assert.ok(shScript.includes('safe_copy_config'));
    assert.ok(shScript.includes('verify_sha256 "$tmp"'));
    assert.ok(shScript.includes('ln "$tmp" "$dst"'));
    assert.ok(shScript.includes('Refused symlink or directory target'));
    assert.ok(shScript.includes('Refused symlinked ancestor'));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('#1071 buildProvisionPlan fails closed on malicious PURL or disallowed config path without emitting scripts', async () => {
  const tmp = makeTempDir('hm-1071-failclosed-');
  try {
    const bundleDir = path.join(tmp, 'evil-bundle');
    writeValidDirectoryBundle(bundleDir, {
      components: [
        {
          type: 'application',
          'bom-ref': 'harness:evil:slot-0',
          name: 'Evil',
          purl: 'pkg:npm/foo;touch%20pwned@1.0.0',
          properties: [{ name: 'hm:active', value: 'true' }],
        },
      ],
    });
    const outScript = path.join(tmp, 'should-not-exist.sh');
    const res = await executeReproProvision(bundleDir, {
      format: 'sh',
      emitScript: outScript,
      apply: false,
    });
    assert.equal(res.ok, false);
    assert.equal(res.exitCode, 2);
    assert.equal(res.code, 'INVALID_PROVISION_PLAN');
    assert.equal(res.rejected.length, 1);
    assert.equal(fs.existsSync(outScript), false, 'must not write script when validation fails');

    // Disallowed shell startup file inside configs
    const badCfgPlan = buildProvisionPlan(
      {
        bom: makeFixtureBom([]),
        env: { schemaVersion: 1, host: { platform: 'linux', arch: 'x64' } },
        configs: { 'configs/home/.bashrc': 'echo pwned\n' },
      },
      { format: 'sh', includeConfigs: true }
    );
    assert.equal(badCfgPlan.ok, false);
    assert.ok(badCfgPlan.errors.some((e) => e.includes('blocked-shell-startup-file')));

    // Unrelated Windows AppData app directory must be blocked, while supported Claude AppData is allowed
    const badAppDataPlan = buildProvisionPlan(
      {
        bom: makeFixtureBom([]),
        env: { schemaVersion: 1, host: { platform: 'win32', arch: 'x64' } },
        configs: { 'configs/home/AppData/Roaming/UnrelatedApp/config.json': '{}\n' },
      },
      { format: 'ps1', includeConfigs: true }
    );
    assert.equal(badAppDataPlan.ok, false);
    assert.ok(badAppDataPlan.errors.some((e) => e.includes('disallowed-appdata-app')));

    const goodAppDataPlan = buildProvisionPlan(
      {
        bom: makeFixtureBom([]),
        env: { schemaVersion: 1, host: { platform: 'win32', arch: 'x64' } },
        configs: { 'configs/home/AppData/Roaming/Claude/claude_desktop_config.json': '{}\n' },
      },
      { format: 'ps1', includeConfigs: true }
    );
    assert.equal(goodAppDataPlan.ok, true);
    assert.equal(goodAppDataPlan.configSteps.length, 1);

    // Protected credential path like `.codex/auth.json` and backup store `configs/config/backups/` must be blocked
    const authCfgPlan = buildProvisionPlan(
      {
        bom: makeFixtureBom([]),
        env: { schemaVersion: 1, host: { platform: 'linux', arch: 'x64' } },
        configs: { 'configs/home/.codex/auth.json': '{"placeholder":true}\n' },
      },
      { format: 'sh', includeConfigs: true }
    );
    assert.equal(authCfgPlan.ok, false);
    assert.ok(authCfgPlan.errors.some((e) => e.includes('protected-auth-path')));

    const backupStorePlan = buildProvisionPlan(
      {
        bom: makeFixtureBom([]),
        env: { schemaVersion: 1, host: { platform: 'linux', arch: 'x64' } },
        configs: { 'configs/config/backups/fake-snap.json': '{}\n' },
      },
      { format: 'sh', includeConfigs: true }
    );
    assert.equal(backupStorePlan.ok, false);
    assert.ok(backupStorePlan.errors.some((e) => e.includes('backup-store-excluded')));

    // Bundle with surviving secret pattern must be rejected even WITHOUT --include-configs
    const leakyBundle = path.join(tmp, 'leaky-bundle');
    const fakePat = ['ghp', '123456789012345678901234567890123456'].join('_');
    writeValidDirectoryBundle(leakyBundle, {
      components: [],
      platform: 'linux',
      arch: 'x64',
      configs: { 'configs/home/.claude/settings.json': `{"token":"${fakePat}"}\n` },
    });
    const leakyPlan = buildProvisionPlan(leakyBundle, { format: 'sh', includeConfigs: false });
    assert.equal(leakyPlan.ok, false);
    assert.ok(leakyPlan.errors.some((e) => /secret scanner/i.test(e)));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 3. Guarded `--provision --apply`, config pre-backup/no-clobber/force, fidelity diff
// ---------------------------------------------------------------------------

test('#1071 executeReproProvision guards: defaults to dry-run, requires --i-understand-this-modifies-host, refuses cross-OS except dockerfile', async () => {
  const tmp = makeTempDir('hm-1071-guards-');
  try {
    const winBundleDir = path.join(tmp, 'win-bundle');
    writeValidDirectoryBundle(winBundleDir, {
      components: makeRichComponents(),
      platform: 'win32',
      arch: 'x64',
    });

    const invoked = [];
    const execCommand = async (cmd, args) => {
      invoked.push([cmd, ...args]);
      return { ok: true, code: 0 };
    };

    // 1. Default without --apply -> dry-run, executes nothing
    const dryRes = await executeReproProvision(winBundleDir, {
      hostPlatform: 'win32',
      execCommand,
    });
    assert.equal(dryRes.ok, true);
    assert.equal(dryRes.mode, 'dry-run');
    assert.equal(dryRes.format, 'ps1');
    assert.equal(invoked.length, 0);

    // 2. --apply WITHOUT --i-understand-this-modifies-host -> refused (exit 2)
    const noAck = await executeReproProvision(winBundleDir, {
      hostPlatform: 'win32',
      apply: true,
      execCommand,
    });
    assert.equal(noAck.ok, false);
    assert.equal(noAck.exitCode, 2);
    assert.equal(noAck.code, 'CONFIRMATION_REQUIRED');
    assert.ok(noAck.error.includes('--i-understand-this-modifies-host'));
    assert.equal(invoked.length, 0);

    // 3. --apply --i-understand-this-modifies-host across mismatched OS (win32 bundle on linux) -> refused
    const crossOs = await executeReproProvision(winBundleDir, {
      hostPlatform: 'linux',
      apply: true,
      iUnderstandThisModifiesHost: true,
      execCommand,
    });
    assert.equal(crossOs.ok, false);
    assert.equal(crossOs.exitCode, 2);
    assert.equal(crossOs.code, 'CROSS_OS_REFUSED');
    assert.equal(invoked.length, 0);

    // 4. --format dockerfile with --apply -> REFUSED (must emit and docker build, never mutate host directly)
    const dockerApply = await executeReproProvision(winBundleDir, {
      hostPlatform: 'linux',
      format: 'dockerfile',
      apply: true,
      iUnderstandThisModifiesHost: true,
      execCommand,
      collectPostSbomFn: async () => makeFixtureBom([], 'linux', 'x64'),
    });
    assert.equal(dockerApply.ok, false);
    assert.equal(dockerApply.exitCode, 2);
    assert.equal(dockerApply.code, 'DOCKERFILE_APPLY_UNSUPPORTED');
    assert.equal(invoked.length, 0);

    // 5. --format dockerfile dry-run/emit works cross-OS cleanly
    const dockerEmit = await executeReproProvision(winBundleDir, {
      hostPlatform: 'linux',
      format: 'dockerfile',
      apply: false,
      execCommand,
    });
    assert.equal(dockerEmit.ok, true);
    assert.equal(dockerEmit.mode, 'dry-run');
    assert.equal(dockerEmit.format, 'dockerfile');
    assert.equal(invoked.length, 0);

    // 6. Cancelled signal stops BEFORE config restore even with --force
    const abortCtrl = new AbortController();
    const cancelHome = path.join(tmp, 'cancel-home');
    fs.mkdirSync(path.join(cancelHome, '.claude'), { recursive: true });
    const cancelCfg = path.join(cancelHome, '.claude', 'settings.json');
    fs.writeFileSync(cancelCfg, '{"keep":true}\n', 'utf8');
    const cancelBundle = path.join(tmp, 'cancel-bundle');
    writeValidDirectoryBundle(cancelBundle, {
      components: [makeRichComponents()[0]],
      platform: 'linux',
      arch: 'x64',
      configs: { 'configs/home/.claude/settings.json': '{"overwritten":true}\n' },
    });
    const cancelRes = await executeReproProvision(cancelBundle, {
      hostPlatform: 'linux',
      format: 'sh',
      apply: true,
      iUnderstandThisModifiesHost: true,
      includeConfigs: true,
      force: true,
      homeDir: cancelHome,
      configDir: path.join(tmp, 'cancel-hm-cfg'),
      signal: abortCtrl.signal,
      execCommand: async () => {
        abortCtrl.abort();
        return { ok: false, cancelled: true, code: 130 };
      },
    });
    assert.equal(cancelRes.exitCode, 130);
    assert.equal(fs.readFileSync(cancelCfg, 'utf8'), '{"keep":true}\n', 'cancelled run must never overwrite configs');

    // 7. Offline mode blocks package manager installs during --apply (dry-run stays allowed offline)
    const offlineApply = await executeReproProvision(winBundleDir, {
      hostPlatform: 'win32',
      apply: true,
      iUnderstandThisModifiesHost: true,
      offline: true,
      execCommand,
    });
    assert.equal(offlineApply.ok, false);
    assert.equal(offlineApply.exitCode, 2);
    assert.equal(offlineApply.code, 'OFFLINE_MODE');
    assert.equal(invoked.length, 0);

    // 8. Missing/unknown source platform refused during --apply
    const unknownPlatformRes = await executeReproProvision(
      {
        bom: makeFixtureBom([makeRichComponents()[0]]),
        env: { schemaVersion: 1, host: {} },
        configs: {},
      },
      {
        hostPlatform: 'linux',
        format: 'sh',
        apply: true,
        iUnderstandThisModifiesHost: true,
        execCommand,
      }
    );
    assert.equal(unknownPlatformRes.ok, false);
    assert.equal(unknownPlatformRes.exitCode, 2);
    assert.equal(unknownPlatformRes.code, 'CROSS_OS_REFUSED');

    // 9. Cancellation during post-provision SBOM scan returns exitCode 130 and suppresses partial fidelity diff
    const postAbort = new AbortController();
    const postCancelRes = await executeReproProvision(cancelBundle, {
      hostPlatform: 'linux',
      format: 'sh',
      apply: true,
      iUnderstandThisModifiesHost: true,
      signal: postAbort.signal,
      execCommand: async () => ({ ok: true, code: 0 }),
      collectPostSbomFn: async () => {
        postAbort.abort();
        return makeFixtureBom([], 'linux', 'x64');
      },
    });
    assert.equal(postCancelRes.ok, false);
    assert.equal(postCancelRes.exitCode, 130);
    assert.equal(postCancelRes.fidelityDiff, null);

    // 10. Explicit --dry-run with --emit-script does NOT create or overwrite the script file
    const dryOutScript = path.join(tmp, 'dry-should-not-write.sh');
    const dryWithEmit = await executeReproProvision(cancelBundle, {
      hostPlatform: 'linux',
      format: 'sh',
      dryRun: true,
      emitScript: dryOutScript,
    });
    assert.equal(dryWithEmit.ok, true);
    assert.equal(dryWithEmit.emittedScriptPath, null);
    assert.equal(dryWithEmit.plannedScriptPath, dryOutScript);
    assert.equal(fs.existsSync(dryOutScript), false);

    // 11. Failed package step prevents --include-configs --force from mutating configs
    const stepFailRes = await executeReproProvision(cancelBundle, {
      hostPlatform: 'linux',
      format: 'sh',
      apply: true,
      iUnderstandThisModifiesHost: true,
      includeConfigs: true,
      force: true,
      homeDir: cancelHome,
      configDir: path.join(tmp, 'cancel-hm-cfg'),
      execCommand: async () => ({ ok: false, code: 1, error: 'npm failed' }),
      collectPostSbomFn: async () => makeFixtureBom([], 'linux', 'x64'),
    });
    assert.equal(stepFailRes.ok, false);
    assert.equal(fs.readFileSync(cancelCfg, 'utf8'), '{"keep":true}\n');
    assert.equal(stepFailRes.configResults[0]?.status, 'skipped-step-failed');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('#1071 --provision --apply --include-configs takes pre-backup, skips existing by default, overwrites with --force, and computes 5-bucket fidelity diff', async () => {
  const tmp = makeTempDir('hm-1071-apply-');
  const nativePlatform = process.platform;
  const nativeFormat = nativePlatform === 'win32' ? 'ps1' : 'sh';
  try {
    const bundleDir = path.join(tmp, 'bundle');
    const homeDir = path.join(tmp, 'home');
    const configDir = path.join(tmp, 'hm-config');
    fs.mkdirSync(path.join(homeDir, '.claude'), { recursive: true });
    fs.mkdirSync(configDir, { recursive: true });

    const existingSettings = path.join(homeDir, '.claude', 'settings.json');
    fs.writeFileSync(existingSettings, '{"existing":true}\n', 'utf8');

    const bundleComponents = [
      {
        type: 'application',
        'bom-ref': 'harness:claude:slot-0',
        name: 'Claude Code',
        version: '1.2.3',
        purl: 'pkg:npm/%40anthropic-ai/claude-code@1.2.3',
        properties: [
          { name: 'hm:kind', value: 'harness' },
          { name: 'hm:id', value: 'claude' },
          { name: 'hm:active', value: 'true' },
          { name: 'hm:source', value: 'npm' },
        ],
      },
      {
        type: 'application',
        'bom-ref': 'harness:aider:slot-0',
        name: 'Aider',
        version: '0.50.0',
        purl: 'pkg:pypi/aider-chat@0.50.0',
        properties: [
          { name: 'hm:kind', value: 'harness' },
          { name: 'hm:id', value: 'aider' },
          { name: 'hm:active', value: 'true' },
          { name: 'hm:source', value: 'uv' },
        ],
      },
      {
        type: 'application',
        'bom-ref': 'utility:util-ripgrep:slot-0',
        name: 'ripgrep',
        version: '14.1.0',
        purl: nativePlatform === 'win32' ? 'pkg:winget/BurntSushi.ripgrep@14.1.0' : 'pkg:brew/ripgrep@14.1.0',
        properties: [
          { name: 'hm:kind', value: 'utility' },
          { name: 'hm:id', value: 'util-ripgrep' },
          { name: 'hm:active', value: 'true' },
          { name: 'hm:source', value: nativePlatform === 'win32' ? 'winget' : 'homebrew' },
        ],
      },
      {
        type: 'application',
        'bom-ref': 'utility:util-fd:slot-0',
        name: 'fd',
        version: '10.2.0',
        purl: 'pkg:cargo/fd-find@10.2.0',
        properties: [
          { name: 'hm:kind', value: 'utility' },
          { name: 'hm:id', value: 'util-fd' },
          { name: 'hm:active', value: 'true' },
          { name: 'hm:source', value: 'cargo' },
        ],
      },
      {
        type: 'application',
        'bom-ref': 'harness:custom:slot-0',
        name: 'Custom Manual',
        version: '3.0.0',
        purl: 'pkg:generic/harness/custom@3.0.0',
        properties: [
          { name: 'hm:kind', value: 'harness' },
          { name: 'hm:id', value: 'custom' },
          { name: 'hm:active', value: 'true' },
          { name: 'hm:source', value: 'manual' },
        ],
      },
    ];

    writeValidDirectoryBundle(bundleDir, {
      components: bundleComponents,
      platform: nativePlatform,
      arch: process.arch,
      configs: {
        'configs/home/.claude/settings.json': '{"fromBundle":true}\n',
        'configs/config/config.json': '{"viewMode":"full"}\n',
      },
    });

    // Post-provision SBOM exercises all 5 fidelity buckets:
    // - claude: exact-match (npm 1.2.3)
    // - aider: version-drift (pypi 0.51.0 vs 0.50.0)
    // - util-ripgrep: source-drift (cargo vs brew/winget)
    // - util-fd: missing
    // - custom: manual-only
    const postBom = makeFixtureBom(
      [
        bundleComponents[0],
        { ...bundleComponents[1], version: '0.51.0', purl: 'pkg:pypi/aider-chat@0.51.0' },
        {
          ...bundleComponents[2],
          purl: 'pkg:cargo/ripgrep@14.1.0',
          properties: [
            { name: 'hm:kind', value: 'utility' },
            { name: 'hm:id', value: 'util-ripgrep' },
            { name: 'hm:active', value: 'true' },
            { name: 'hm:source', value: 'cargo' },
          ],
        },
      ],
      nativePlatform,
      process.arch
    );

    const backupCalls = [];
    const execCalls = [];
    const resNoForce = await executeReproProvision(bundleDir, {
      hostPlatform: nativePlatform,
      format: nativeFormat,
      apply: true,
      iUnderstandThisModifiesHost: true,
      includeConfigs: true,
      force: false,
      homeDir,
      configDir,
      execCommand: async (cmd, args) => {
        execCalls.push({ cmd, args });
        return { ok: true, code: 0 };
      },
      createPreMutationBackupFn: (action, targets, bOpts) => {
        backupCalls.push({ action, targets, requiredPaths: bOpts?.requiredPaths });
        return { ok: true, id: 'snap-pre-1071' };
      },
      collectPostSbomFn: async () => postBom,
    });

    assert.equal(resNoForce.ok, true);
    assert.equal(execCalls.length, 4);
    assert.equal(backupCalls.length, 1);
    assert.deepEqual(backupCalls[0].targets, [realpathPhysical(existingSettings)]);
    assert.deepEqual(backupCalls[0].requiredPaths, [realpathPhysical(existingSettings)]);
    assert.equal(resNoForce.backupId, 'snap-pre-1071');
    // Existing settings preserved (no-clobber default), new config.json written
    assert.equal(fs.readFileSync(existingSettings, 'utf8'), '{"existing":true}\n');
    assert.equal(fs.readFileSync(path.join(configDir, 'config.json'), 'utf8'), '{"viewMode":"full"}\n');
    const cfgByRel = new Map(resNoForce.configResults.map((r) => [r.relPath, r.status]));
    assert.equal(cfgByRel.get('configs/home/.claude/settings.json'), 'skipped-exists');
    assert.equal(cfgByRel.get('configs/config/config.json'), 'written');

    // Verify all 5 fidelity diff buckets
    assert.deepEqual(resNoForce.fidelityDiff.counts, {
      'exact-match': 1,
      'version-drift': 1,
      'source-drift': 1,
      missing: 1,
      'manual-only': 1,
    });

    // Now test --force with failing backup -> must fail closed and NOT overwrite existingSettings
    const failBackupPlan = buildProvisionPlan(bundleDir, { format: nativeFormat, includeConfigs: true, hostPlatform: nativePlatform });
    const failedForce = applyProvisionConfigs(failBackupPlan, {
      force: true,
      homeDir,
      configDir,
      hostPlatform: nativePlatform,
      createPreMutationBackupFn: () => ({ ok: false, error: 'disk full' }),
    });
    assert.equal(failedForce.ok, false);
    assert.equal(fs.readFileSync(existingSettings, 'utf8'), '{"existing":true}\n');

    // Now test --force with successful backup -> overwrites existingSettings cleanly
    const resForce = applyProvisionConfigs(failBackupPlan, {
      force: true,
      homeDir,
      configDir,
      hostPlatform: nativePlatform,
      createPreMutationBackupFn: () => ({ ok: true, id: 'snap-force-1071' }),
    });
    assert.equal(resForce.ok, true);
    assert.equal(resForce.backupId, 'snap-force-1071');
    assert.equal(fs.readFileSync(existingSettings, 'utf8'), '{"fromBundle":true}\n');

    // Verify HM_BACKUP_DIR override is forwarded into createPreMutationBackup
    let seenBackupDir = null;
    const customBackupDir = path.join(tmp, 'custom-backups');
    applyProvisionConfigs(failBackupPlan, {
      force: false,
      homeDir,
      configDir,
      hostPlatform: nativePlatform,
      env: { HM_BACKUP_DIR: customBackupDir },
      createPreMutationBackupFn: (_a, _t, bOpts) => {
        seenBackupDir = bOpts?.backupDir;
        return { ok: true, id: 'snap-env-1071' };
      },
    });
    assert.equal(seenBackupDir, customBackupDir);

    // Concurrent creation of an initially absent target after pre-backup check must NOT be overwritten even under --force
    const raceConfigFile = path.join(configDir, 'config.json');
    fs.unlinkSync(raceConfigFile);
    const raceRes = applyProvisionConfigs(failBackupPlan, {
      force: true,
      homeDir,
      configDir,
      hostPlatform: nativePlatform,
      createPreMutationBackupFn: () => {
        // Simulate another process creating config.json AFTER initial scan / backup target collection
        fs.writeFileSync(raceConfigFile, '{"createdByOtherProcess":true}\n', 'utf8');
        return { ok: true, id: 'snap-race-1071' };
      },
    });
    assert.equal(raceRes.ok, false);
    assert.equal(fs.readFileSync(raceConfigFile, 'utf8'), '{"createdByOtherProcess":true}\n');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('#1071 writeProvisionScriptFile and applyProvisionConfigs refuse symlinks and UNC paths', () => {
  const tmp = makeTempDir('hm-1071-symlinks-');
  try {
    assert.throws(() => writeProvisionScriptFile('\\\\server\\share\\script.sh', '#!/bin/sh\n', 'sh'), /UNC/i);

    if (process.platform !== 'win32') {
      const realTarget = path.join(tmp, 'real.txt');
      const linkPath = path.join(tmp, 'link.sh');
      fs.writeFileSync(realTarget, 'orig', 'utf8');
      fs.symlinkSync(realTarget, linkPath);
      assert.throws(() => writeProvisionScriptFile(linkPath, '#!/bin/sh\n', 'sh'), /symlink/i);
      assert.equal(fs.readFileSync(realTarget, 'utf8'), 'orig');

      // Higher symlinked ancestor (two levels up) must also be refused
      const realDir = path.join(tmp, 'real-dir');
      fs.mkdirSync(realDir, { recursive: true });
      const linkDir = path.join(tmp, 'link-dir');
      fs.symlinkSync(realDir, linkDir);
      assert.throws(() => writeProvisionScriptFile(path.join(linkDir, 'nested', 'out.sh'), '#!/bin/sh\n', 'sh'), /symlink/i);
    }

    // Writing --emit-script inside a directory bundle or over a single-file bundle must be refused
    const dirB = path.join(tmp, 'dir-b');
    fs.mkdirSync(dirB, { recursive: true });
    assert.throws(
      () => writeProvisionScriptFile(path.join(dirB, 'Dockerfile'), 'FROM node:22\n', 'dockerfile', { bundlePath: dirB, bundleFormat: 'directory' }),
      /input repro bundle/i
    );
    const singleB = path.join(tmp, 'single.hm-repro.json');
    fs.writeFileSync(singleB, '{}', 'utf8');
    assert.throws(
      () => writeProvisionScriptFile(singleB, '# ps1\n', 'ps1', { bundlePath: singleB, bundleFormat: 'single-file' }),
      /input repro bundle/i
    );
    if (fs.existsSync(path.join(tmp, 'SINGLE.HM-REPRO.JSON'))) {
      assert.throws(
        () => writeProvisionScriptFile(path.join(tmp, 'SINGLE.HM-REPRO.JSON'), '# ps1\n', 'ps1', { bundlePath: singleB, bundleFormat: 'single-file' }),
        /input repro bundle/i
      );
    }
    if (fs.existsSync(path.join(tmp, 'DIR-B'))) {
      assert.throws(
        () => writeProvisionScriptFile(path.join(tmp, 'DIR-B', 'Dockerfile'), 'FROM node:22\n', 'dockerfile', { bundlePath: dirB, bundleFormat: 'directory' }),
        /input repro bundle/i
      );
    }

    // .ps1 files are written with UTF-8 BOM for Windows PowerShell 5.1
    const psOut = path.join(tmp, 'out.ps1');
    writeProvisionScriptFile(psOut, '#Requires -Version 5.1\n', 'ps1');
    const rawPsBytes = fs.readFileSync(psOut);
    assert.deepEqual([...rawPsBytes.subarray(0, 3)], [0xef, 0xbb, 0xbf]);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('#1071 computeProvisionFidelityDiff ignores inactive shadowed components and reports extras', () => {
  const expected = makeFixtureBom([
    {
      type: 'application',
      'bom-ref': 'harness:claude:slot-0',
      name: 'Claude Code',
      version: '1.2.3',
      purl: 'pkg:npm/%40anthropic-ai/claude-code@1.2.3',
      properties: [{ name: 'hm:kind', value: 'harness' }, { name: 'hm:id', value: 'claude' }, { name: 'hm:active', value: 'true' }],
    },
    {
      type: 'application',
      'bom-ref': 'harness:claude:slot-1',
      name: 'Claude Code',
      version: '0.9.0',
      purl: 'pkg:npm/%40anthropic-ai/claude-code@0.9.0',
      properties: [{ name: 'hm:kind', value: 'harness' }, { name: 'hm:id', value: 'claude' }, { name: 'hm:active', value: 'false' }],
    },
  ]);
  const actual = makeFixtureBom([
    expected.components[0],
    {
      type: 'application',
      'bom-ref': 'utility:util-extra:slot-0',
      name: 'extra',
      version: '1.0.0',
      purl: 'pkg:npm/extra@1.0.0',
      properties: [{ name: 'hm:kind', value: 'utility' }, { name: 'hm:id', value: 'util-extra' }, { name: 'hm:active', value: 'true' }],
    },
  ]);
  const diff = computeProvisionFidelityDiff(expected, actual);
  assert.equal(diff.summary.totalExpected, 1);
  assert.equal(diff.counts['exact-match'], 1);
  assert.equal(diff.summary.extraCount, 1);

  // Two active MCP servers sharing a name across different harnesses must NOT reuse one target entry
  const expectedMcps = makeFixtureBom([
    {
      type: 'application',
      'bom-ref': 'mcp:github:claude:slot-0',
      name: 'github',
      purl: 'pkg:npm/%40modelcontextprotocol/server-github',
      properties: [{ name: 'hm:kind', value: 'mcp' }, { name: 'hm:active', value: 'true' }, { name: 'hm:harness', value: 'claude' }],
    },
    {
      type: 'application',
      'bom-ref': 'mcp:github:codex:slot-0',
      name: 'github',
      purl: 'pkg:npm/%40modelcontextprotocol/server-github',
      properties: [{ name: 'hm:kind', value: 'mcp' }, { name: 'hm:active', value: 'true' }, { name: 'hm:harness', value: 'codex' }],
    },
  ]);
  const actualSingleMcp = makeFixtureBom([expectedMcps.components[0]]);
  const mcpDiff = computeProvisionFidelityDiff(expectedMcps, actualSingleMcp);
  assert.equal(mcpDiff.counts['exact-match'], 1);
  assert.equal(mcpDiff.counts.missing, 1);

  // Same bom-ref and ecosystem (npm) but different package name must report source-drift, not exact-match
  const differentPkgActual = makeFixtureBom([
    {
      ...expectedMcps.components[0],
      purl: 'pkg:npm/%40other-org/server-github',
    },
  ]);
  const pkgDriftDiff = computeProvisionFidelityDiff(
    makeFixtureBom([expectedMcps.components[0]]),
    differentPkgActual
  );
  assert.equal(pkgDriftDiff.counts['source-drift'], 1);
  assert.equal(pkgDriftDiff.counts['exact-match'], 0);

  // pnpm vs npm at same version must report source-drift; `unknown` version sentinel must not report version-drift
  const pnpmExpected = makeFixtureBom([
    {
      type: 'application',
      'bom-ref': 'harness:codex:slot-0',
      name: 'Codex',
      version: 'unknown',
      purl: 'pkg:npm/%40openai/codex@unknown',
      properties: [
        { name: 'hm:kind', value: 'harness' },
        { name: 'hm:id', value: 'codex' },
        { name: 'hm:active', value: 'true' },
        { name: 'hm:source', value: 'pnpm' },
      ],
    },
  ]);
  const npmActual = makeFixtureBom([
    {
      ...pnpmExpected.components[0],
      version: '0.22.0',
      purl: 'pkg:npm/%40openai/codex@0.22.0',
      properties: [
        { name: 'hm:kind', value: 'harness' },
        { name: 'hm:id', value: 'codex' },
        { name: 'hm:active', value: 'true' },
        { name: 'hm:source', value: 'npm' },
      ],
    },
  ]);
  const pnpmVsNpm = computeProvisionFidelityDiff(pnpmExpected, npmActual);
  assert.equal(pnpmVsNpm.counts['source-drift'], 1);

  const sameMgrUnknown = computeProvisionFidelityDiff(
    makeFixtureBom([{ ...pnpmExpected.components[0], properties: npmActual.components[0].properties }]),
    npmActual
  );
  assert.equal(sameMgrUnknown.counts['exact-match'], 1);
});

// ---------------------------------------------------------------------------
// 4. End-to-end CLI tests (`hm repro apply --provision` + `hm bug-report --repro-bundle`)
// ---------------------------------------------------------------------------

test('#1071 CLI hm repro apply --provision emits scripts, refuses unguarded apply, and rejects conflicting flags', () => {
  const tmp = makeTempDir('hm-1071-cli-');
  try {
    const bundleDir = path.join(tmp, 'cli-bundle');
    writeValidDirectoryBundle(bundleDir, {
      components: makeRichComponents(),
      platform: process.platform === 'win32' ? 'linux' : 'win32',
      arch: 'x64',
      configs: { 'configs/home/.claude/settings.json': '{"ok":true}\n' },
    });

    const scriptOut = path.join(tmp, 'provision.sh');
    const env = { ...process.env, HM_CONFIG_DIR: path.join(tmp, 'cfg'), HM_OFFLINE: '1' };

    // Emit script + JSON output
    const out = execFileSync(
      process.execPath,
      [HM_BIN, 'repro', 'apply', bundleDir, '--provision', '--format', 'sh', '--include-configs', '--emit-script', scriptOut, '--json'],
      { env, encoding: 'utf8' }
    );
    const parsed = JSON.parse(out);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.mode, 'dry-run');
    assert.equal(parsed.format, 'sh');
    assert.equal(parsed.emittedScriptPath, scriptOut);
    assert.equal(fs.existsSync(scriptOut), true);
    const written = fs.readFileSync(scriptOut, 'utf8');
    assert.ok(written.includes("'npm' 'install' '-g' '@anthropic-ai/claude-code@1.2.3'"));
    assert.ok(written.includes('configs/home/.claude/settings.json'));

    // Emit to stdout via `--emit-script -`
    const stdoutScript = execFileSync(
      process.execPath,
      [HM_BIN, 'repro', 'apply', bundleDir, '--provision', '--format', 'dockerfile', '--include-configs', '--emit-script', '-'],
      { env, encoding: 'utf8' }
    );
    assert.ok(stdoutScript.includes('FROM node:22-bookworm-slim'));
    assert.ok(stdoutScript.includes('COPY ["configs/home/.claude/settings.json","/root/.claude/settings.json"]'));

    // Missing --i-understand-this-modifies-host -> exit 2
    let errNoAck = null;
    try {
      execFileSync(process.execPath, [HM_BIN, 'repro', 'apply', bundleDir, '--provision', '--apply', '--json'], {
        env,
        encoding: 'utf8',
      });
    } catch (e) {
      errNoAck = e;
    }
    assert.equal(errNoAck?.status, 2);
    const noAckJson = JSON.parse(errNoAck.stdout);
    assert.equal(noAckJson.code, 'CONFIRMATION_REQUIRED');

    // Cross-OS apply refusal -> exit 2
    let errCross = null;
    try {
      execFileSync(
        process.execPath,
        [HM_BIN, 'repro', 'apply', bundleDir, '--provision', '--apply', '--i-understand-this-modifies-host', '--json'],
        { env, encoding: 'utf8' }
      );
    } catch (e) {
      errCross = e;
    }
    assert.equal(errCross?.status, 2);
    const crossJson = JSON.parse(errCross.stdout);
    assert.equal(crossJson.code, 'CROSS_OS_REFUSED');

    // Conflicting --sandbox + --provision -> exit 2
    let errConflict = null;
    try {
      execFileSync(process.execPath, [HM_BIN, 'repro', 'apply', bundleDir, '--sandbox', '--provision'], {
        env,
        encoding: 'utf8',
      });
    } catch (e) {
      errConflict = e;
    }
    assert.equal(errConflict?.status, 2);

    // --dry-run must be rejected on `hm repro capture` and `hm repro apply --sandbox`
    let errCaptureDry = null;
    try {
      execFileSync(process.execPath, [HM_BIN, 'repro', 'capture', '--dry-run', '--out', path.join(tmp, 'nope')], { env, encoding: 'utf8' });
    } catch (e) {
      errCaptureDry = e;
    }
    assert.equal(errCaptureDry?.status, 2);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('#1071 CLI hm bug-report --repro-bundle attaches validated single-file redacted repro summary and rejects dir/tampered bundles', async () => {
  const tmp = makeTempDir('hm-1071-bugcli-');
  try {
    const singleFile = path.join(tmp, 'sample.hm-repro.json');
    await captureReproBundle({
      inventory: {
        harnesses: [{ id: 'claude', name: 'Claude Code', installed: true, installedVersion: '1.2.3', packageManager: 'npm', npmPackage: '@anthropic-ai/claude-code' }],
        utilities: [],
        desktopApps: [],
        ecosystem: null,
      },
      outPath: singleFile,
      singleFile: true,
      includeConfigs: false,
      includeDoctor: false,
      homeDir: tmp,
      configDir: path.join(tmp, 'cfg'),
    });

    const inspectRes = inspectSingleFileReproForBugReport(singleFile, { homeDir: tmp });
    assert.equal(inspectRes.ok, true);
    assert.equal(inspectRes.summary.componentCount, 1);

    const env = { ...process.env, HM_CONFIG_DIR: path.join(tmp, 'cfg'), HM_OFFLINE: '1' };
    const out = execFileSync(
      process.execPath,
      [HM_BIN, 'bug-report', '--no-diagnostics', '--repro-bundle', singleFile, '--json'],
      { env, encoding: 'utf8' }
    );
    const parsed = JSON.parse(out);
    assert.ok(parsed.body.includes('### Redacted Repro Bundle (`--single-file`)'));
    assert.ok(parsed.body.includes(SAFE_BUG_REPORT_REPRO_FILENAME));
    assert.equal(parsed.body.includes('sample.hm-repro.json'), false, 'raw local basename must not leak into bug report body');
    assert.equal(parsed.reproBundle.componentCount, 1);
    assert.match(parsed.reproBundle.sha256, /^[a-f0-9]{64}$/);
    assert.equal(Object.hasOwn(parsed.reproBundle, 'savedPath'), false, 'exported bug-report JSON must not expose raw savedPath');
    assert.equal(Object.hasOwn(parsed.reproBundle, 'redactedPath'), false, 'exported bug-report JSON must not expose directory path');

    // Saving bug report directly over the --repro-bundle input file must be refused
    let errSameOut = null;
    try {
      execFileSync(
        process.execPath,
        [HM_BIN, 'bug-report', '--no-diagnostics', '--repro-bundle', singleFile, '--output', singleFile],
        { env, encoding: 'utf8' }
      );
    } catch (e) {
      errSameOut = e;
    }
    assert.equal(errSameOut?.status, 2);

    // Directory bundle must be rejected for --repro-bundle
    const dirBundle = path.join(tmp, 'dir-bundle');
    writeValidDirectoryBundle(dirBundle, { components: [] });
    let errDir = null;
    try {
      execFileSync(
        process.execPath,
        [HM_BIN, 'bug-report', '--no-diagnostics', '--repro-bundle', dirBundle, '--json'],
        { env, encoding: 'utf8' }
      );
    } catch (e) {
      errDir = e;
    }
    assert.equal(errDir?.status, 2);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 5. TUI repro capture & Bug-Report modal integration
// ---------------------------------------------------------------------------

test('#1071 TUI Command Palette exposes Capture Redacted Repro Bundle, renderFrame stays pure, and confirm flow captures asynchronously', async () => {
  const tmp = makeTempDir('hm-1071-tui-');
  try {
    const state = createInitialTuiState({
      appVersion: '2.16.0',
      harnesses: [{ id: 'claude', name: 'Claude Code', installed: true, installedVersion: '1.2.3', packageManager: 'npm', npmPackage: '@anthropic-ai/claude-code' }],
      utilities: [],
    });

    // 1. Command Palette entry exists and invokes captureReproBundle
    let paletteTriggered = false;
    const items = buildCommandPaletteItems(state, {
      captureReproBundle: () => {
        paletteTriggered = true;
      },
    });
    const entry = items.find((it) => it.id === 'action:capture-repro-bundle');
    assert.ok(entry, 'Command Palette must include action:capture-repro-bundle');
    assert.match(entry.label, /Repro Bundle/i);
    entry.run();
    assert.equal(paletteTriggered, true);

    // 2. renderFrame() purity: never invokes captureReproBundle or mutates lastCapturedReproBundle
    let captureCalls = 0;
    const frameBefore = renderFrame(state, 110, 28, {});
    assert.ok(frameBefore.length > 0);
    assert.equal(captureCalls, 0);
    assert.equal(state.lastCapturedReproBundle, null);

    // 3. confirmCaptureReproBundle shows clear redaction confirmation, then runs async non-blocking capture
    const notices = [];
    const busyEvents = [];
    let renderCount = 0;
    const outPath = path.join(tmp, 'tui-capture.hm-repro.json');
    const reproActions = createReproActions({
      state,
      runtime: { exited: false, trackExitAbort: () => () => {} },
      services: {
        captureReproBundle: async (captureOpts) => {
          captureCalls += 1;
          assert.equal(captureOpts.singleFile, true);
          assert.equal(captureOpts.online, false);
          return captureReproBundle({
            ...captureOpts,
            includeConfigs: false,
            includeDoctor: false,
            homeDir: tmp,
            configDir: path.join(tmp, 'cfg'),
          });
        },
      },
      core: {
        env: { HM_CONFIG_DIR: path.join(tmp, 'cfg') },
        setNotice: (lvl, text) => notices.push({ lvl, text }),
        beginBusy: (label) => busyEvents.push({ type: 'begin', label }),
        endBusy: () => busyEvents.push({ type: 'end' }),
        render: () => {
          renderCount += 1;
        },
      },
      actions: {},
    });

    reproActions.confirmCaptureReproBundle({ outPath });
    assert.ok(state.confirm, 'confirmCaptureReproBundle must open confirmation dialog');
    assert.equal(state.confirm.title, 'Capture Redacted Repro Bundle');
    const confirmText = stripAnsi(state.confirm.lines.join('\n'));
    assert.ok(confirmText.includes('0600'));
    assert.ok(confirmText.includes('Scrubs secrets/tokens'));
    assert.ok(confirmText.includes(outPath));
    assert.equal(captureCalls, 0, 'must not capture until user confirms');

    await state.confirm.onConfirm();
    assert.equal(captureCalls, 1);
    assert.equal(fs.existsSync(outPath), true);
    assert.equal(busyEvents[0]?.type, 'begin');
    assert.equal(busyEvents[busyEvents.length - 1]?.type, 'end');
    assert.ok(state.lastCapturedReproBundle);
    assert.equal(state.lastCapturedReproBundlePath, outPath);
    assert.equal(Object.hasOwn(state.lastCapturedReproBundle, 'savedPath'), false);
    assert.equal(state.lastCapturedReproBundle.componentCount, 1);
    assert.ok(notices.some((n) => n.lvl === 'ok' && n.text.includes(outPath)));
    assert.ok(renderCount >= 3);

    // Real mutation gate: allows local TUI capture and blocks remote capture without --remote-allow-mutations
    const realGate = createMutationGate({ allowMutations: false });
    const gatedState = createInitialTuiState({ appVersion: '2.16.0' });
    const gatedNotices = [];
    let gatedCaptureCalls = 0;
    const gatedServices = {
      authorizeMutation: realGate.authorize,
      captureReproBundle: async (captureOpts) => {
        gatedCaptureCalls += 1;
        return captureReproBundle({
          ...captureOpts,
          includeConfigs: false,
          includeDoctor: false,
          homeDir: tmp,
          configDir: path.join(tmp, 'cfg'),
        });
      },
    };
    guardMutationServices(gatedServices, realGate);
    const gatedActions = createReproActions({
      state: gatedState,
      runtime: { exited: false, trackExitAbort: () => () => {} },
      services: gatedServices,
      core: {
        env: {},
        setNotice: (lvl, text) => gatedNotices.push({ lvl, text }),
        beginBusy: () => {},
        endBusy: () => {},
        render: () => {},
      },
      actions: {},
    });
    const remoteOut = path.join(tmp, 'remote-blocked.hm-repro.json');
    const deniedRes = await runWithInputSource('remote', () => gatedActions.runReproBundleCaptureAsync({ outPath: remoteOut }));
    assert.equal(deniedRes.ok, false);
    assert.equal(deniedRes.blocked, true);
    assert.equal(gatedCaptureCalls, 0);
    assert.equal(fs.existsSync(remoteOut), false);
    assert.equal(gatedState.lastCapturedReproBundle, null);

    // Local input MUST succeed through the exact same real mutation gate!
    const localOut = path.join(tmp, 'local-allowed.hm-repro.json');
    const allowedRes = await gatedActions.runReproBundleCaptureAsync({ outPath: localOut });
    assert.equal(allowedRes.ok, true);
    assert.equal(gatedCaptureCalls, 1);
    assert.equal(fs.existsSync(localOut), true);
    assert.equal(gatedState.lastCapturedReproBundlePath, localOut);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('#1071 Bug Report modal [r] toggles/captures single-file repro bundle summary, renders [r] keycap, and ignores uppercase R', async () => {
  const prevColor = isColorEnabled();
  const prevIcon = getIconMode();
  try {
    setColorEnabled(false);
    setIconMode('ascii');

    const summary = buildReproBundleSummary({
      format: 'single-file',
      path: '/tmp/hm-repro-sample.hm-repro.json',
      sha256: 'a'.repeat(64),
      componentCount: 4,
      configCount: 2,
      skippedSensitiveCount: 1,
    });
    const md = formatReproBundleMarkdownSection(summary);
    assert.ok(md.includes('### Redacted Repro Bundle (`--single-file`)'));
    assert.equal(summary.filename, SAFE_BUG_REPORT_REPRO_FILENAME);
    assert.ok(md.includes(`Replay (bash/zsh):** \`hm repro inspect './${SAFE_BUG_REPORT_REPRO_FILENAME}'`));
    assert.ok(md.includes(`Replay (PowerShell):** \`hm repro inspect './${SAFE_BUG_REPORT_REPRO_FILENAME}'`));

    const identifyingSummary = buildReproBundleSummary({
      format: 'single-file',
      path: "/tmp/alexdev-WORK-PC-42 $(whoami)'s`bundle\u2019.hm-repro.json",
      sha256: 'b'.repeat(64),
      componentCount: 1,
      configCount: 0,
      skippedSensitiveCount: 0,
    });
    const identifyingMd = formatReproBundleMarkdownSection(identifyingSummary);
    assert.equal(identifyingSummary.filename, SAFE_BUG_REPORT_REPRO_FILENAME);
    assert.equal(identifyingMd.includes('alexdev'), false, 'local basename must never leak username/hostname into public draft');
    assert.equal(identifyingMd.includes('WORK-PC-42'), false, 'local basename must never leak hostname into public draft');
    assert.equal(identifyingMd.includes('whoami'), false, 'shell metacharacters in local filename must never enter replay commands');
    assert.ok(identifyingMd.includes(`renamed to \`${SAFE_BUG_REPORT_REPRO_FILENAME}\``));

    const draftWithRepro = buildBugReportDraft({
      contextKind: 'general',
      includeDiagnostics: false,
      reproBundle: summary,
      state: { appVersion: '2.16.0' },
      appVersion: '2.16.0',
    });
    assert.ok(draftWithRepro.body.includes('### Redacted Repro Bundle'));
    assert.equal(draftWithRepro.reproBundle, summary);

    // Render check: lowercase [r] keycap shown on wide modal + Repro: ON badge when attached
    const rendered = stripAnsi(
      renderBugReportModal(
        { ...draftWithRepro, bugReportEnabled: true, ghStatus: 'ready', includeDiagnostics: true, includeEnvironmentId: true },
        118,
        24
      ).join('\n')
    );
    assert.ok(rendered.includes('[r]'), `Expected [r] keycap in Bug Report modal:\n${rendered}`);
    assert.ok(rendered.includes('Repro: ON'), `Expected Repro: ON badge:\n${rendered}`);
    assert.equal(rendered.includes('[R]'), false, 'must not render uppercase [R]');

    // Keypress test: uppercase R must NOT trigger toggleBugReportReproBundle; lowercase r MUST trigger it
    const state = createInitialTuiState({
      appVersion: '2.16.0',
      bugReportModal: {
        ...draftWithRepro,
        reproBundle: null,
        editingDescription: false,
        submitting: false,
        capturingRepro: false,
        scrollOffset: 0,
      },
    });
    let toggleCalls = 0;
    const ctx = {
      state,
      runtime: { lastHitMap: { bugReportMaxScroll: 5 } },
      core: { setNotice: () => {}, copyTextToClipboard: () => {}, render: () => {} },
      actions: {
        toggleBugReportReproBundle: async () => {
          toggleCalls += 1;
        },
      },
    };
    await handleBugReportModalKeypress(ctx, 'R', { name: 'r', shift: true });
    assert.equal(toggleCalls, 0, 'uppercase R must not toggle repro bundle');
    await handleBugReportModalKeypress(ctx, 'r', { name: 'r', shift: false });
    assert.equal(toggleCalls, 1, 'lowercase r must toggle repro bundle');

    // BugReportController end-to-end async capture -> attach -> detach -> re-attach cached
    let captureCount = 0;
    let renders = 0;
    const notices = [];
    const session = {
      state: createInitialTuiState({ appVersion: '2.16.0' }),
      appVersion: '2.16.0',
      env: { HM_OFFLINE: '1' },
      rawServices: {},
      services: {},
      lifecycle: { exited: false },
      notices: {
        setNotice: (lvl, text) => notices.push({ lvl, text }),
        errorInboxActions: { openRecordedErrors: () => {} },
      },
      screen: {
        lastCols: 110,
        lastRows: 28,
        render: () => {
          renders += 1;
        },
      },
      handoff: {},
      bindings: {
        baseActions: {
          runReproBundleCaptureAsync: async () => {
            captureCount += 1;
            session.state.lastCapturedReproBundle = summary;
            return { ok: true, summary };
          },
        },
      },
    };
    const ctrl = new BugReportController(session);
    await ctrl.openBugReportModal({ contextKind: 'general', includeDiagnostics: false });
    const bm = session.state.bugReportModal;
    assert.ok(bm);
    assert.equal(bm.reproBundle, null);

    // 1st press: captures asynchronously and attaches summary
    await ctrl.toggleBugReportReproBundle(bm);
    assert.equal(captureCount, 1);
    assert.equal(bm.reproBundle, summary);
    assert.ok(bm.body.includes('### Redacted Repro Bundle'));
    assert.ok(notices.some((n) => n.lvl === 'ok' && n.text.includes(SAFE_BUG_REPORT_REPRO_FILENAME)));

    // 2nd press: detaches without deleting cached capture
    await ctrl.toggleBugReportReproBundle(bm);
    assert.equal(bm.reproBundle, null);
    assert.equal(bm.body.includes('### Redacted Repro Bundle'), false);

    // 3rd press: re-attaches cached lastCapturedReproBundle without re-capturing
    await ctrl.toggleBugReportReproBundle(bm);
    assert.equal(captureCount, 1, 'must reuse cached single-file capture');
    assert.equal(bm.reproBundle, summary);
    assert.ok(bm.body.includes('### Redacted Repro Bundle'));
    assert.ok(renders > 0);
  } finally {
    setColorEnabled(prevColor);
    setIconMode(prevIcon);
  }
});

test('#1071 generated scripts: reject CR/LF config paths, preserve POSIX backslash bundle dirs, check base ancestors, and create exclusive backups', () => {
  // 1. CR/LF in config path must be rejected by both classifyProvisionConfigRelPath and renderProvisionScript (Dockerfile)
  assert.equal(classifyProvisionConfigRelPath('configs/config/settings.json\nRUN id').ok, false);
  assert.equal(classifyProvisionConfigRelPath('configs/config/settings\r.json').ok, false);
  const inspected = {
    ok: true,
    format: 'directory',
    bundlePath: '/tmp/bundle',
    bom: makeFixtureBom([], 'linux', 'x64'),
    configs: { 'configs/config/settings.json': '{"theme":"dark"}\n' },
    manifest: { secretScanClean: true },
  };
  const dockerPlan = buildProvisionPlan(inspected, { format: 'dockerfile', includeConfigs: true });
  assert.equal(dockerPlan.ok, true);
  assert.throws(
    () =>
      renderProvisionScript({
        ...dockerPlan,
        configSteps: [{ relPath: 'configs/config/a\nRUN evil', bucket: 'config', inner: ['a\nRUN evil'], sha256: sha256('x') }],
      }),
    /control characters/i
  );

  // 2. POSIX backslash in bundleRelDir is preserved verbatim for .sh scripts
  const shPlan = buildProvisionPlan(inspected, { format: 'sh', includeConfigs: true });
  assert.equal(shPlan.ok, true);
  const shBackslash = renderProvisionScript(shPlan, { bundleRelDir: 'dir\\with\\backslash' });
  assert.ok(shBackslash.includes("DEFAULT_BUNDLE_REL='dir\\with\\backslash'"));

  // 3. PowerShell script includes ancestor reparse check and FileMode::CreateNew exclusive unique backup
  const ps1Plan = buildProvisionPlan(
    { ...inspected, bom: makeFixtureBom([], 'win32', 'x64') },
    { format: 'ps1', includeConfigs: true }
  );
  assert.equal(ps1Plan.ok, true);
  const ps1Script = renderProvisionScript(ps1Plan, { bundleRelDir: '.' });
  assert.ok(ps1Script.includes('Assert-NoReparseAncestors'));
  assert.ok(ps1Script.includes('[System.IO.File]::Replace($tmp, $dst, $bak)'));

  // 4. Runtime Bash verification on POSIX: symlinked ancestor above $HM_CONFIG_DIR refused + two FORCE=1 restores in <1s preserve original backup
  if (process.platform !== 'win32') {
    const tmp = makeTempDir('hm-1071-sh-runtime-');
    try {
      const bundleDir = path.join(tmp, 'bundle');
      const cfgContent = '{"theme":"restored"}\n';
      fs.mkdirSync(path.join(bundleDir, 'configs', 'config'), { recursive: true });
      fs.writeFileSync(path.join(bundleDir, 'configs', 'config', 'settings.json'), cfgContent, 'utf8');
      const rtPlan = buildProvisionPlan(
        {
          ok: true,
          format: 'directory',
          bundlePath: bundleDir,
          bom: makeFixtureBom([], process.platform, process.arch),
          configs: { 'configs/config/settings.json': cfgContent },
          manifest: { secretScanClean: true },
        },
        { format: 'sh', includeConfigs: true }
      );
      assert.equal(rtPlan.ok, true);
      const scriptPath = path.join(bundleDir, 'provision.sh');
      fs.writeFileSync(scriptPath, renderProvisionScript(rtPlan, { bundleRelDir: '.' }), { mode: 0o700 });

      // 4a. Symlinked ancestor above HM_CONFIG_DIR must be refused
      const homeSym = path.join(tmp, 'home-sym');
      const outside = path.join(tmp, 'outside');
      fs.mkdirSync(homeSym, { recursive: true });
      fs.mkdirSync(outside, { recursive: true });
      fs.symlinkSync(outside, path.join(homeSym, '.config'));
      const symRes = spawnSync('bash', [scriptPath], {
        env: { ...process.env, HOME: homeSym, XDG_CONFIG_HOME: '', HM_CONFIG_DIR: path.join(homeSym, '.config', 'harness-mgr') },
        encoding: 'utf8',
      });
      assert.notEqual(symRes.status, 0, 'symlinked ancestor above HM_CONFIG_DIR must fail');
      assert.match(symRes.stderr, /Refused symlinked ancestor/);
      assert.equal(fs.existsSync(path.join(outside, 'harness-mgr', 'settings.json')), false);

      // 4b. Two FORCE=1 runs back-to-back within 1 second create two distinct backups and preserve original content
      const homeOk = path.join(tmp, 'home-ok');
      const cfgDir = path.join(homeOk, '.config', 'harness-mgr');
      fs.mkdirSync(cfgDir, { recursive: true });
      const targetCfg = path.join(cfgDir, 'settings.json');
      fs.writeFileSync(targetCfg, '{"theme":"original"}\n', 'utf8');
      const runEnv = { ...process.env, HOME: homeOk, XDG_CONFIG_HOME: '', HM_CONFIG_DIR: cfgDir, FORCE: '1' };
      const r1 = spawnSync('bash', [scriptPath], { env: runEnv, encoding: 'utf8' });
      assert.equal(r1.status, 0, `first FORCE=1 restore failed: ${r1.stderr}`);
      const r2 = spawnSync('bash', [scriptPath], { env: runEnv, encoding: 'utf8' });
      assert.equal(r2.status, 0, `second FORCE=1 restore failed: ${r2.stderr}`);
      assert.equal(fs.readFileSync(targetCfg, 'utf8'), cfgContent);
      const backups = fs.readdirSync(cfgDir).filter((f) => f.startsWith('settings.json.hm-repro.bak.'));
      assert.equal(backups.length, 2, 'two forced restores within 1s must produce 2 distinct backups');
      const backupContents = backups.map((f) => fs.readFileSync(path.join(cfgDir, f), 'utf8'));
      assert.ok(backupContents.includes('{"theme":"original"}\n'), 'original pre-restore content must remain preserved in first backup');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }
});

test('#1071 hardening: anonymized sources, UNC refusal, Windows path aliases, backup-store exclusion, MCP scope fidelity, macOS /tmp root, and off-thread inspection', async () => {
  // 1. Anonymized custom:0 / local / private sources stay manual-only even with a valid npm PURL
  for (const src of ['custom:0', 'custom:42', 'local', 'private']) {
    const res = validateProvisionPurl('pkg:npm/@acme/private-cli@1.2.3', { source: src, kind: 'harness' });
    assert.equal(res.ok, true);
    assert.equal(res.manualOnly, true, `source "${src}" must stay manual-only`);
    assert.match(res.reason, /^anonymized-package-source:/);
  }

  // 2. Windows path aliases and home-bucket backup store paths are rejected across all OSes
  for (const badPath of [
    'configs/config/evil.cmd.',
    'configs/config/evil.exe ',
    'configs/config/settings.json:stream',
    'configs/config/CON.json',
    'configs/config/NUL',
    'configs/home/.config/harness-mgr/backups/snap.json',
    'configs/home/AppData/Local/harness-mgr/backups/snap.json',
    'configs/home/Library/Application Support/harness-mgr/backups/snap.json',
  ]) {
    const cls = classifyProvisionConfigRelPath(badPath);
    assert.equal(cls.ok, false, `must reject "${badPath}"`);
  }

  // 3. Generated scripts include runtime backup-store checks, exclusive create for absent targets, and pre-replace backup hash checks
  const cfgContent = '{"theme":"safe"}\n';
  for (const format of ['sh', 'ps1']) {
    const plan = buildProvisionPlan(
      {
        ok: true,
        format: 'directory',
        bundlePath: '/tmp/sample-bundle',
        bom: makeFixtureBom([], format === 'ps1' ? 'win32' : 'linux', 'x64'),
        configs: { 'configs/config/settings.json': cfgContent },
        manifest: { secretScanClean: true },
      },
      { format, includeConfigs: true }
    );
    assert.equal(plan.ok, true);
    const script = renderProvisionScript(plan, { bundleRelDir: '.' });
    if (format === 'sh') {
      assert.ok(script.includes('HM_BACKUP_DIR='));
      assert.ok(script.includes('check_not_in_backup_store'));
      assert.ok(script.includes('Refused to overwrite file created concurrently without backup'));
      assert.ok(script.includes('mv -f "$dst" "$bak"'));
      assert.ok(script.includes('destination recreated concurrently'));
    } else {
      assert.ok(script.includes('$HmBackupDir'));
      assert.ok(script.includes('Assert-NotInBackupStore'));
      assert.ok(script.includes('Refused to overwrite file created concurrently without backup'));
      assert.ok(script.includes('[System.IO.File]::Replace($tmp, $dst, $bak)'));
      assert.equal(script.includes('[System.IO.File]::Replace($tmp, $dst, $null)'), false);
    }
  }

  // 4. Generated .sh script refuses writing inside custom HM_BACKUP_DIR at runtime
  if (process.platform !== 'win32') {
    const tmp = makeTempDir('hm-1071-bak-guard-');
    try {
      const bundleDir = path.join(tmp, 'bundle');
      fs.mkdirSync(path.join(bundleDir, 'configs', 'config'), { recursive: true });
      fs.writeFileSync(path.join(bundleDir, 'configs', 'config', 'settings.json'), cfgContent, 'utf8');
      const plan = buildProvisionPlan(
        {
          ok: true,
          format: 'directory',
          bundlePath: bundleDir,
          bom: makeFixtureBom([], process.platform, process.arch),
          configs: { 'configs/config/settings.json': cfgContent },
          manifest: { secretScanClean: true },
        },
        { format: 'sh', includeConfigs: true }
      );
      const scriptPath = path.join(bundleDir, 'provision.sh');
      fs.writeFileSync(scriptPath, renderProvisionScript(plan, { bundleRelDir: '.' }), { mode: 0o700 });
      const cfgDir = path.join(tmp, 'hm-cfg');
      const res = spawnSync('bash', [scriptPath], {
        env: { ...process.env, HOME: path.join(tmp, 'home'), XDG_CONFIG_HOME: '', HM_CONFIG_DIR: cfgDir, HM_BACKUP_DIR: cfgDir },
        encoding: 'utf8',
      });
      assert.notEqual(res.status, 0, 'script must refuse writing when HM_BACKUP_DIR overlaps target');
      assert.match(res.stderr, /Refused config restore inside backup store/);
      assert.equal(fs.existsSync(path.join(cfgDir, 'settings.json')), false);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }

  // 5. MCP fidelity diff requires matching scope even when bom-ref is identical
  const mcpExp = makeFixtureBom([
    {
      'bom-ref': 'mcp:github:claude:slot-0',
      name: 'github',
      version: '1.0.0',
      purl: 'pkg:npm/@modelcontextprotocol/server-github@1.0.0',
      properties: [
        { name: 'hm:kind', value: 'mcp' },
        { name: 'hm:id', value: 'github' },
        { name: 'hm:harness', value: 'claude' },
        { name: 'hm:scope', value: 'user' },
        { name: 'hm:source', value: 'npm' },
        { name: 'hm:active', value: 'true' },
      ],
    },
  ]);
  const mcpAct = makeFixtureBom([
    {
      'bom-ref': 'mcp:github:claude:slot-0',
      name: 'github',
      version: '1.0.0',
      purl: 'pkg:npm/@modelcontextprotocol/server-github@1.0.0',
      properties: [
        { name: 'hm:kind', value: 'mcp' },
        { name: 'hm:id', value: 'github' },
        { name: 'hm:harness', value: 'claude' },
        { name: 'hm:scope', value: 'project' },
        { name: 'hm:source', value: 'npm' },
        { name: 'hm:active', value: 'true' },
      ],
    },
  ]);
  const scopeDiff = computeProvisionFidelityDiff(mcpExp, mcpAct);
  assert.equal(scopeDiff.counts['exact-match'], 0);
  assert.equal(scopeDiff.counts.missing, 1);
  assert.equal(scopeDiff.extra.length, 1);

  // 6. CLI `hm bug-report --repro-bundle` rejects UNC path before touching filesystem even with --output
  const tmpUnc = makeTempDir('hm-1071-unc-');
  try {
    const outFile = path.join(tmpUnc, 'report.md');
    const uncRun = spawnSync(
      process.execPath,
      [HM_BIN, 'bug-report', '--no-diagnostics', '--repro-bundle', '\\\\attacker.invalid\\share\\bundle.hm-repro.json', '--output', outFile],
      { encoding: 'utf8', env: { ...process.env, HM_OFFLINE: '1', NO_COLOR: '1' } }
    );
    assert.equal(uncRun.status, 2);
    assert.match(uncRun.stderr, /UNC path refused|INVALID_OPTION/);
    assert.equal(fs.existsSync(outFile), false);
  } finally {
    fs.rmSync(tmpUnc, { recursive: true, force: true });
  }

  // 7. New configDir under /tmp (symlinked to /private/tmp on macOS) works cleanly via closest-ancestor canonicalization + pinned worker
  if (process.platform !== 'win32' && fs.existsSync('/tmp')) {
    const uniq = `hm-1071-newroot-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
    const newCfgRoot = path.posix.join('/tmp', uniq, 'nested-hm-cfg');
    const newHomeRoot = path.posix.join('/tmp', uniq, 'home');
    try {
      const plan = buildProvisionPlan(
        {
          ok: true,
          format: 'single-file',
          bundlePath: '/tmp/in-memory.hm-repro.json',
          bom: makeFixtureBom([], process.platform, process.arch),
          configs: { 'configs/config/settings.json': cfgContent },
          manifest: { secretScanClean: true },
        },
        { format: 'sh', includeConfigs: true }
      );
      assert.equal(plan.ok, true);
      const res = applyProvisionConfigs(plan, {
        homeDir: newHomeRoot,
        configDir: newCfgRoot,
        hostPlatform: process.platform,
      });
      assert.equal(res.ok, true, `applyProvisionConfigs failed on new /tmp root: ${res.errors.join('; ')}`);
      assert.equal(fs.readFileSync(path.join(newCfgRoot, 'settings.json'), 'utf8'), cfgContent);
    } finally {
      fs.rmSync(path.posix.join('/tmp', uniq), { recursive: true, force: true });
    }
  }

  // 8. Off-thread worker inspection validates single-file bundle and honors AbortSignal cancellation
  const tmpW = makeTempDir('hm-1071-worker-');
  try {
    const homeDir = path.join(tmpW, 'home');
    const cfgDir = path.join(tmpW, 'cfg');
    fs.mkdirSync(homeDir, { recursive: true });
    fs.mkdirSync(cfgDir, { recursive: true });
    const outPath = path.join(tmpW, 'worker-test.hm-repro.json');
    const cap = await captureReproBundle({
      inventory: { harnesses: [], utilities: [], desktopApps: { apps: [], installed: [] }, ecosystem: null },
      outPath,
      singleFile: true,
      includeConfigs: false,
      includeDoctor: false,
      homeDir,
      configDir: cfgDir,
      env: { HOME: homeDir, HM_CONFIG_DIR: cfgDir },
    });
    assert.equal(cap.ok, true);
    const asyncInsp = await inspectSingleFileReproForBugReportAsync(outPath);
    assert.equal(asyncInsp.ok, true);
    assert.equal(asyncInsp.summary.filename, SAFE_BUG_REPORT_REPRO_FILENAME);
    assert.equal(asyncInsp.summary.sha256, cap.sha256);

    const aborted = new AbortController();
    aborted.abort();
    const cancelRes = await inspectSingleFileReproForBugReportAsync(outPath, { signal: aborted.signal });
    assert.equal(cancelRes.ok, false);
    assert.equal(cancelRes.cancelled, true);
  } finally {
    fs.rmSync(tmpW, { recursive: true, force: true });
  }
});

test('#1071 round-3 hardening: npm archives, excluded dirs, Docker COPY glob escaping, large plan scan, pre-emit abort, backup-store identity, GUID opt-out, worker capture, and submit lock', async () => {
  // 1. Reject npm local archive names (.tgz, .tar.gz, .tar)
  for (const badPurl of ['pkg:npm/malicious.tgz', 'pkg:npm/malicious.tar.gz', 'pkg:npm/malicious.tar']) {
    const r = validateProvisionPurl(badPurl, { source: 'npm', kind: 'harness' });
    assert.equal(r.ok, false, `must reject npm archive PURL ${badPurl}`);
  }

  // 2. Reject .git and node_modules segments in config restore paths
  for (const excludedPath of [
    'configs/home/.claude/.git/config',
    'configs/home/.claude/node_modules/pkg/index.json',
    'configs/config/.GIT/HEAD',
  ]) {
    const cls = classifyProvisionConfigRelPath(excludedPath);
    assert.equal(cls.ok, false, `must reject excluded dir segment "${excludedPath}"`);
    assert.equal(cls.reason, 'excluded-dir-segment');
  }

  // 3. Dockerfile COPY escapes glob pattern characters in literal config filenames
  const globPlan = buildProvisionPlan(
    {
      ok: true,
      format: 'directory',
      bundlePath: '/tmp/glob-bundle',
      bom: makeFixtureBom([], 'linux', 'x64'),
      configs: { 'configs/config/[work].json': '{"ok":true}\n' },
      manifest: { secretScanClean: true },
    },
    { format: 'dockerfile', includeConfigs: true }
  );
  assert.equal(globPlan.ok, true);
  const dockerfile = renderProvisionScript(globPlan);
  assert.ok(
    dockerfile.includes('COPY ["configs/config/\\\\[work\\\\].json","/root/.config/harness-mgr/[work].json"]'),
    `expected escaped Docker COPY source in:\n${dockerfile}`
  );

  // 4. Large provisioning plan (>260 KiB metadata) passes secret scan without oversized-unscannable-line
  const manyComps = [];
  for (let i = 0; i < 1200; i++) {
    manyComps.push({
      type: 'application',
      'bom-ref': `skill:custom-skill-${i}:claude:slot-0`,
      name: `custom-skill-${i}`,
      version: '1.0.0',
      purl: `pkg:generic/skill/custom-skill-${i}@1.0.0`,
      properties: [
        { name: 'hm:kind', value: 'skill' },
        { name: 'hm:id', value: `custom-skill-${i}` },
        { name: 'hm:active', value: 'true' },
      ],
    });
  }
  const bigPlan = buildProvisionPlan(
    { ok: true, format: 'single-file', bom: makeFixtureBom(manyComps, 'linux', 'x64'), configs: {} },
    { format: 'sh' }
  );
  assert.equal(bigPlan.ok, true, `large clean plan must pass secret scan: ${bigPlan.errors.join('; ')}`);
  assert.equal(bigPlan.manualSteps.length, 1200);

  // 5. Already-aborted signal prevents executeReproProvision from writing --emit-script
  const tmpAbort = makeTempDir('hm-1071-preabort-');
  try {
    const outScript = path.join(tmpAbort, 'should-not-exist.sh');
    const preAborted = new AbortController();
    preAborted.abort();
    const res = await executeReproProvision(
      { ok: true, format: 'single-file', bom: makeFixtureBom([], process.platform, process.arch), configs: {} },
      { format: 'sh', emitScript: outScript, signal: preAborted.signal }
    );
    assert.equal(res.ok, false);
    assert.equal(res.exitCode, 130);
    assert.equal(res.cancelled, true);
    assert.equal(fs.existsSync(outScript), false);
  } finally {
    fs.rmSync(tmpAbort, { recursive: true, force: true });
  }

  // 6. Case-insensitive / directory-identity backup-store containment check
  const tmpBak = makeTempDir('hm-1071-bak-ident-');
  try {
    const homeDir = path.join(tmpBak, 'home');
    const cfgDir = path.join(tmpBak, 'cfg');
    const upperArchive = path.join(cfgDir, 'Archive');
    fs.mkdirSync(homeDir, { recursive: true });
    fs.mkdirSync(upperArchive, { recursive: true });
    // Check if volume is case-insensitive (macOS/Windows) or test direct identity match
    const targetSub = fs.existsSync(path.join(cfgDir, 'archive')) ? 'archive' : 'Archive';
    const plan = buildProvisionPlan(
      {
        ok: true,
        format: 'single-file',
        bom: makeFixtureBom([], process.platform, process.arch),
        configs: { [`configs/config/${targetSub}/settings.json`]: '{"x":1}\n' },
      },
      { format: process.platform === 'win32' ? 'ps1' : 'sh', includeConfigs: true }
    );
    assert.equal(plan.ok, true);
    const applyRes = applyProvisionConfigs(plan, {
      homeDir,
      configDir: cfgDir,
      backupDir: upperArchive,
      hostPlatform: process.platform,
      force: false,
    });
    assert.equal(applyRes.ok, false);
    assert.match(applyRes.errors.join(' '), /backup store/i);
    assert.equal(fs.existsSync(path.join(upperArchive, 'settings.json')), false);
  } finally {
    fs.rmSync(tmpBak, { recursive: true, force: true });
  }

  // 7. GUID opt-out strips environmentId in captureReproBundleAsync worker and TUI modal detaches/recaptures without GUID + blocks submission while capturing
  const tmpGuid = makeTempDir('hm-1071-guid-');
  try {
    const homeDir = path.join(tmpGuid, 'home');
    const cfgDir = path.join(tmpGuid, 'cfg');
    fs.mkdirSync(homeDir, { recursive: true });
    fs.mkdirSync(cfgDir, { recursive: true });
    const fakeGuid = '11111111-2222-4333-8444-555555555555';
    fs.writeFileSync(
      path.join(cfgDir, 'config.json'),
      JSON.stringify({ shareEnvironmentId: true, environmentId: fakeGuid, viewMode: 'full' }, null, 2) + '\n',
      'utf8'
    );
    const outNoGuid = path.join(tmpGuid, 'no-guid.hm-repro.json');
    const capNoGuid = await captureReproBundleAsync({
      inventory: { harnesses: [], utilities: [], desktopApps: { apps: [], installed: [] }, ecosystem: null },
      outPath: outNoGuid,
      singleFile: true,
      includeConfigs: true,
      includeDoctor: false,
      includeEnvironmentId: false,
      homeDir,
      configDir: cfgDir,
      env: { HOME: homeDir, HM_CONFIG_DIR: cfgDir },
    });
    assert.equal(capNoGuid.ok, true);
    assert.equal(capNoGuid.containsEnvironmentId, false);
    assert.equal(fs.readFileSync(outNoGuid, 'utf8').includes(fakeGuid), false, 'GUID opt-out must strip environmentId even when saved shareEnvironmentId is true');

    const inspNoGuid = inspectSingleFileReproForBugReport(outNoGuid);
    assert.equal(inspNoGuid.ok, true);
    assert.equal(inspNoGuid.containsEnvironmentId, false);

    // Keypress guard: g/o/Enter must be ignored while bm.capturingRepro is true
    let submitted = 0;
    const bmPending = {
      submitting: false,
      capturingRepro: true,
      editingDescription: false,
      activeTab: 'report',
      scrollOffset: 0,
    };
    const fakeState = { ...createInitialTuiState(), bugReportModal: bmPending };
    const ctx = {
      state: fakeState,
      runtime: { lastHitMap: {} },
      core: { render: () => {}, setNotice: () => {} },
      actions: {
        submitBugReportGh: async () => { submitted += 1; },
        submitBugReportBrowser: async () => { submitted += 1; },
      },
    };
    await handleBugReportModalKeypress(ctx, 'g', { name: 'g' });
    await handleBugReportModalKeypress(ctx, 'o', { name: 'o' });
    await handleBugReportModalKeypress(ctx, '\r', { name: 'return' });
    assert.equal(submitted, 0, 'submission keys must be blocked while repro capture/inspection is pending');

    // TUI BugReportController: toggling GUID OFF detaches a GUID-bearing repro bundle and pressing [r] recaptures with includeEnvironmentId: false
    const captureOptsSeen = [];
    const guidSession = {
      state: { ...createInitialTuiState(), config: { bugReportEnabled: true, shareEnvironmentId: true } },
      lifecycle: { exited: false },
      appVersion: '2.16.0',
      env: { HM_OFFLINE: '1' },
      screen: { render: () => {} },
      notices: { setNotice: () => {} },
      services: {},
      rawServices: {},
      bindings: {
        baseActions: {
          runReproBundleCaptureAsync: async (opts) => {
            captureOptsSeen.push(opts);
            const hasGuid = opts.includeEnvironmentId !== false;
            const summary = buildReproBundleSummary({
              format: 'single-file',
              path: hasGuid ? '/tmp/with-guid.hm-repro.json' : '/tmp/without-guid.hm-repro.json',
              sha256: (hasGuid ? 'c' : 'd').repeat(64),
              componentCount: 2,
              configCount: 1,
              skippedSensitiveCount: 0,
            });
            guidSession.state.lastCapturedReproBundle = summary;
            guidSession.state.lastCapturedReproBundlePath = '';
            guidSession.state.lastCapturedReproBundleMeta = { containsEnvironmentId: hasGuid };
            return { ok: true, summary };
          },
        },
      },
    };
    const ctrl = new BugReportController(guidSession);
    await ctrl.openBugReportModal({ contextKind: 'general', includeDiagnostics: false });
    const bm = guidSession.state.bugReportModal;
    await ctrl.toggleBugReportReproBundle(bm);
    assert.equal(captureOptsSeen.length, 1);
    assert.equal(captureOptsSeen[0].includeEnvironmentId, true);
    assert.ok(bm.reproBundle);

    // Toggle GUID OFF -> must detach GUID-bearing repro bundle
    ctrl.toggleBugReportGuid(bm);
    assert.equal(bm.includeEnvironmentId, false);
    assert.equal(bm.reproBundle, null, 'toggling GUID off must detach repro bundle that contains environmentId');

    // Press [r] again while GUID is OFF -> must NOT reuse GUID-bearing cache, must recapture with includeEnvironmentId: false
    await ctrl.toggleBugReportReproBundle(bm);
    assert.equal(captureOptsSeen.length, 2);
    assert.equal(captureOptsSeen[1].includeEnvironmentId, false);
    assert.equal(bm.reproBundle.sha256, 'd'.repeat(64));
  } finally {
    fs.rmSync(tmpGuid, { recursive: true, force: true });
  }
});

test('#1071 round-4 hardening: project-local provenance, pinned script emit + exact filename, bash APFS backup identity, CLI GUID conflict, MEMORY.md rejection, async config cancel, capture-only flags', async () => {
  // 1. Project-local npm fork (localRegistrySpecValid: false / localPackageManager) stays manual-only
  const localBom = buildCycloneDxSbom(
    {
      harnesses: [
        {
          id: 'claude',
          name: 'Claude Code',
          installed: true,
          installedVersion: '1.2.3',
          activePath: '/workspace/proj/node_modules/.bin/claude',
          source: 'local npm (@anthropic-ai/claude-code)',
          packageManager: 'npm',
          localPackageManager: 'npm',
          localRegistrySpecValid: false,
          npmPackage: '@anthropic-ai/claude-code',
        },
      ],
      utilities: [],
      desktopApps: { apps: [], installed: [] },
      ecosystem: null,
    },
    { platform: 'linux', arch: 'x64' }
  );
  const localPlan = buildProvisionPlan(
    { ok: true, format: 'single-file', bom: localBom, env: { host: { platform: 'linux', arch: 'x64' } }, configs: {} },
    { format: 'sh' }
  );
  assert.equal(localPlan.ok, true);
  assert.equal(localPlan.steps.length, 0, 'project-local npm fork must never become global npm install -g');
  assert.equal(localPlan.manualSteps.length, 1);

  // Also test legacy bundle without hm:installScope prop, relying on env.inventory.harnesses provenance
  const legacyLocalPlan = buildProvisionPlan(
    {
      ok: true,
      format: 'single-file',
      bom: makeFixtureBom([
        {
          type: 'application',
          'bom-ref': 'harness:claude:slot-0',
          name: 'Claude Code',
          version: '1.2.3',
          purl: 'pkg:npm/%40anthropic-ai/claude-code@1.2.3',
          properties: [
            { name: 'hm:kind', value: 'harness' },
            { name: 'hm:id', value: 'claude' },
            { name: 'hm:active', value: 'true' },
            { name: 'hm:source', value: 'npm' },
          ],
        },
      ]),
      env: {
        host: { platform: 'linux', arch: 'x64' },
        inventory: {
          harnesses: [{ id: 'claude', localRegistrySpecValid: false, source: 'npm' }],
        },
      },
      configs: {},
    },
    { format: 'sh' }
  );
  assert.equal(legacyLocalPlan.ok, true);
  assert.equal(legacyLocalPlan.steps.length, 0);
  assert.equal(legacyLocalPlan.manualSteps.length, 1);

  // 2. Preserve exact trailing-space script filename on POSIX (never trim and overwrite plan.sh)
  if (process.platform !== 'win32') {
    const tmpSpace = makeTempDir('hm-1071-space-');
    try {
      const normalFile = path.join(tmpSpace, 'plan.sh');
      const spacedFile = path.join(tmpSpace, 'plan.sh ');
      fs.writeFileSync(normalFile, '# original plan.sh\n', 'utf8');
      const written = writeProvisionScriptFile(spacedFile, '#!/usr/bin/env bash\necho spaced\n', 'sh');
      assert.equal(written, spacedFile);
      assert.equal(fs.readFileSync(normalFile, 'utf8'), '# original plan.sh\n', 'plan.sh must not be overwritten when writing "plan.sh "');
      assert.ok(fs.readFileSync(spacedFile, 'utf8').includes('echo spaced'));
    } finally {
      fs.rmSync(tmpSpace, { recursive: true, force: true });
    }
  }

  // 3. Generated bash script checks backup store by inode identity ([ "$cur" -ef "$store" ]) and case-insensitive Archive vs archive on APFS
  if (process.platform !== 'win32') {
    const tmpApfs = makeTempDir('hm-1071-sh-apfs-');
    try {
      const bundleDir = path.join(tmpApfs, 'bundle');
      const cfgContent = '{"x":1}\n';
      fs.mkdirSync(path.join(bundleDir, 'configs', 'config', 'archive'), { recursive: true });
      fs.writeFileSync(path.join(bundleDir, 'configs', 'config', 'archive', 'settings.json'), cfgContent, 'utf8');
      const plan = buildProvisionPlan(
        {
          ok: true,
          format: 'directory',
          bundlePath: bundleDir,
          bom: makeFixtureBom([], process.platform, process.arch),
          configs: { 'configs/config/archive/settings.json': cfgContent },
          manifest: { secretScanClean: true },
        },
        { format: 'sh', includeConfigs: true }
      );
      const scriptText = renderProvisionScript(plan, { bundleRelDir: '.' });
      assert.ok(scriptText.includes('[ "$cur" -ef "$store" ]'));
      const scriptPath = path.join(bundleDir, 'provision.sh');
      fs.writeFileSync(scriptPath, scriptText, { mode: 0o700 });
      const cfgDir = path.join(tmpApfs, 'cfg');
      const upperArchive = path.join(cfgDir, 'Archive');
      fs.mkdirSync(upperArchive, { recursive: true });
      if (fs.existsSync(path.join(cfgDir, 'archive'))) {
        const res = spawnSync('bash', [scriptPath], {
          env: { ...process.env, HOME: path.join(tmpApfs, 'home'), XDG_CONFIG_HOME: '', HM_CONFIG_DIR: cfgDir, HM_BACKUP_DIR: upperArchive },
          encoding: 'utf8',
        });
        assert.notEqual(res.status, 0, 'bash script must refuse case-aliased backup store on APFS');
        assert.match(res.stderr, /Refused config restore inside backup store/);
        assert.equal(fs.existsSync(path.join(upperArchive, 'settings.json')), false);
      }
    } finally {
      fs.rmSync(tmpApfs, { recursive: true, force: true });
    }
  }

  // 4. CLI `hm bug-report --repro-bundle` rejects bundle with environmentId when shareEnvironmentId is disabled,
  //    AND inspectSingleFileReproForBugReport rejects integrity-valid bundle containing excluded personal MEMORY.md
  const tmpBr = makeTempDir('hm-1071-br-priv-');
  try {
    const homeDir = path.join(tmpBr, 'home');
    const cfgDir = path.join(tmpBr, 'cfg');
    fs.mkdirSync(homeDir, { recursive: true });
    fs.mkdirSync(cfgDir, { recursive: true });
    const fakeGuid = '22222222-3333-4444-8555-666666666666';
    fs.writeFileSync(
      path.join(cfgDir, 'config.json'),
      JSON.stringify({ shareEnvironmentId: true, environmentId: fakeGuid }, null, 2) + '\n',
      'utf8'
    );
    const guidBundle = path.join(tmpBr, 'with-guid.hm-repro.json');
    await captureReproBundle({
      inventory: { harnesses: [], utilities: [], desktopApps: { apps: [], installed: [] }, ecosystem: null },
      outPath: guidBundle,
      singleFile: true,
      includeConfigs: true,
      includeDoctor: false,
      homeDir,
      configDir: cfgDir,
      env: { HOME: homeDir, HM_CONFIG_DIR: cfgDir },
    });
    // Now disable shareEnvironmentId on host and pass the previously captured GUID bundle
    fs.writeFileSync(
      path.join(cfgDir, 'config.json'),
      JSON.stringify({ shareEnvironmentId: false, environmentId: fakeGuid }, null, 2) + '\n',
      'utf8'
    );
    const conflictRun = spawnSync(
      process.execPath,
      [HM_BIN, 'bug-report', '--no-diagnostics', '--repro-bundle', guidBundle, '--json'],
      { encoding: 'utf8', env: { ...process.env, HM_CONFIG_DIR: cfgDir, HM_OFFLINE: '1', NO_COLOR: '1' } }
    );
    assert.equal(conflictRun.status, 2);
    assert.match(`${conflictRun.stdout}\n${conflictRun.stderr}`, /PRIVACY_CONFLICT|environmentId/);

    // Craft integrity-valid single-file bundle containing configs/home/.claude/MEMORY.md
    const memPayload = JSON.parse(fs.readFileSync(guidBundle, 'utf8'));
    const memText = '# Personal notes\n';
    memPayload.configs = { 'configs/home/.claude/MEMORY.md': memText };
    delete memPayload.integrity.files['configs/config/config.json'];
    memPayload.integrity.files['configs/home/.claude/MEMORY.md'] = crypto.createHash('sha256').update(memText, 'utf8').digest('hex');
    const memBundlePath = path.join(tmpBr, 'has-memory.hm-repro.json');
    fs.writeFileSync(memBundlePath, JSON.stringify(memPayload, null, 2) + '\n', 'utf8');
    const memInsp = inspectSingleFileReproForBugReport(memBundlePath);
    assert.equal(memInsp.ok, false);
    assert.match(memInsp.error, /excluded by capture policy|blocked-personal-memory/);
  } finally {
    fs.rmSync(tmpBr, { recursive: true, force: true });
  }

  // 5. applyProvisionConfigsAsync checks AbortSignal before writing
  const tmpCancel = makeTempDir('hm-1071-cfg-cancel-');
  try {
    const plan = buildProvisionPlan(
      {
        ok: true,
        format: 'single-file',
        bom: makeFixtureBom([], process.platform, process.arch),
        configs: { 'configs/config/a.json': '{"a":1}\n', 'configs/config/b.json': '{"b":2}\n' },
      },
      { format: process.platform === 'win32' ? 'ps1' : 'sh', includeConfigs: true }
    );
    const abortCtrl = new AbortController();
    abortCtrl.abort();
    const cancelRes = await applyProvisionConfigsAsync(plan, {
      homeDir: path.join(tmpCancel, 'home'),
      configDir: path.join(tmpCancel, 'cfg'),
      hostPlatform: process.platform,
      signal: abortCtrl.signal,
    });
    assert.equal(cancelRes.ok, false);
    assert.equal(cancelRes.cancelled, true);
    assert.equal(fs.existsSync(path.join(tmpCancel, 'cfg', 'a.json')), false);
  } finally {
    fs.rmSync(tmpCancel, { recursive: true, force: true });
  }

  // 6. CLI `hm repro apply --provision` rejects capture-only flags (`--no-configs`, `--out`)
  const tmpFlags = makeTempDir('hm-1071-flags-');
  try {
    const bDir = path.join(tmpFlags, 'b');
    writeValidDirectoryBundle(bDir, { components: [], platform: process.platform, arch: process.arch });
    const noCfgRun = spawnSync(
      process.execPath,
      [HM_BIN, 'repro', 'apply', bDir, '--provision', '--include-configs', '--no-configs'],
      { encoding: 'utf8', env: { ...process.env, HM_OFFLINE: '1', NO_COLOR: '1' } }
    );
    assert.equal(noCfgRun.status, 2);
    assert.match(noCfgRun.stderr, /--no-configs.*hm repro capture/);

    const outRun = spawnSync(
      process.execPath,
      [HM_BIN, 'repro', 'apply', bDir, '--provision', '--out', path.join(tmpFlags, 'x.sh')],
      { encoding: 'utf8', env: { ...process.env, HM_OFFLINE: '1', NO_COLOR: '1' } }
    );
    assert.equal(outRun.status, 2);
    assert.match(outRun.stderr, /--emit-script/);
  } finally {
    fs.rmSync(tmpFlags, { recursive: true, force: true });
  }
});
