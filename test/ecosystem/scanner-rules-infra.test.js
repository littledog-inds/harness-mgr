import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { getHarnessById } from '../../src/catalog.js';
import { buildRemoveAction, classifyInstall, resolveUpdateAction } from '../../src/scanner.js';
import { auditRulesBudget } from '../../src/ecosystem/rules.js';
import { rmTemp } from '../helpers/rm-temp.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const BIN_PATH = path.join(REPO_ROOT, 'bin', 'hm.js');
const INSTALL_SH = path.join(REPO_ROOT, 'scripts', 'install.sh');
const RELEASE_YML = path.join(REPO_ROOT, '.github', 'workflows', 'release.yml');
const PR_TEMPLATE = path.join(REPO_ROOT, '.github', 'PULL_REQUEST_TEMPLATE.md');

function makeTempDir(t, prefix = 'hm-v291-') {
  const raw = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const dir = fs.realpathSync.native(raw);
  t.after(() => rmTemp(dir));
  return dir;
}

function writeEnsure(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, 'utf8');
}

function writeExecutable(filePath, content) {
  writeEnsure(filePath, content);
  if (process.platform !== 'win32') {
    fs.chmodSync(filePath, 0o755);
  }
}

function makeMockFs({ files = {}, realpaths = {}, symlinks = [] } = {}) {
  const norm = (p) => String(p || '').replace(/\\/g, '/').toLowerCase();
  const fileMap = new Map(Object.entries(files).map(([k, v]) => [norm(k), v]));
  const realMap = new Map(Object.entries(realpaths).map(([k, v]) => [norm(k), v]));
  const symSet = new Set(symlinks.map((p) => norm(p)));
  return {
    existsSync(p) {
      const k = norm(p);
      return fileMap.has(k) || realMap.has(k) || symSet.has(k);
    },
    lstatSync(p) {
      const k = norm(p);
      if (symSet.has(k)) {
        return { isSymbolicLink: () => true, isFile: () => false, isDirectory: () => false, size: 0 };
      }
      if (fileMap.has(k)) {
        const val = fileMap.get(k);
        const size = Buffer.isBuffer(val) ? val.length : Buffer.byteLength(String(val), 'utf8');
        return { isSymbolicLink: () => false, isFile: () => true, isDirectory: () => false, size };
      }
      throw Object.assign(new Error(`ENOENT: ${p}`), { code: 'ENOENT' });
    },
    statSync(p) {
      const k = norm(p);
      const val = fileMap.get(k);
      if (val === undefined) throw Object.assign(new Error(`ENOENT: ${p}`), { code: 'ENOENT' });
      const size = Buffer.isBuffer(val) ? val.length : Buffer.byteLength(String(val), 'utf8');
      return { isFile: () => true, isDirectory: () => false, size };
    },
    readFileSync(p) {
      const val = fileMap.get(norm(p));
      if (val === undefined) throw Object.assign(new Error(`ENOENT: ${p}`), { code: 'ENOENT' });
      return val;
    },
    realpathSync(p) {
      const hit = realMap.get(norm(p));
      if (hit) return hit;
      return p;
    },
  };
}

function findBashBinary() {
  const candidates =
    process.platform === 'win32'
      ? [
          path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Git', 'bin', 'bash.exe'),
          path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Git', 'usr', 'bin', 'bash.exe'),
        ]
      : ['bash'];
  for (const bin of candidates) {
    if (process.platform === 'win32' && !fs.existsSync(bin)) continue;
    const probe = spawnSync(bin, ['--version'], {
      encoding: 'utf8',
      shell: false,
      windowsHide: true,
      timeout: 5000,
    });
    if (!probe.error && probe.status === 0) return bin;
  }
  return null;
}

// ============================================================================
// #350 — Scanner install classification: Homebrew version managers, pnpm, manifests
// ============================================================================

test('#350: Homebrew-installed Volta, mise, and asdf shims classify by version manager before Homebrew Cellar', () => {
  const codex = getHarnessById('codex');
  const gemini = getHarnessById('gemini');

  // 1. Volta installed via Homebrew: ~/.volta/bin/codex -> /opt/homebrew/Cellar/volta/2.0.2/bin/volta-shim
  const brewVoltaFs = makeMockFs({
    files: {
      '/Users/alice/.volta/tools/user/bins/codex.json': JSON.stringify({ package: '@openai/codex' }),
    },
    realpaths: {
      '/Users/alice/.volta/bin/codex': '/opt/homebrew/Cellar/volta/2.0.2/bin/volta-shim',
    },
  });
  const voltaMeta = classifyInstall(
    { command: 'codex', path: '/Users/alice/.volta/bin/codex', dir: '/Users/alice/.volta/bin' },
    codex,
    new Map(),
    null,
    { platform: 'darwin', homeDir: '/Users/alice', fs: brewVoltaFs }
  );
  assert.equal(voltaMeta.packageManager, 'volta');
  assert.equal(voltaMeta.source, 'volta (@openai/codex)');
  assert.equal(voltaMeta.npmPackage, '@openai/codex');
  assert.deepEqual(resolveUpdateAction({ id: 'codex', ...voltaMeta }), {
    label: 'volta install @openai/codex@latest',
    cmd: 'volta',
    args: ['install', '@openai/codex@latest'],
  });

  // 2. mise installed via Homebrew: ~/.local/share/mise/shims/codex -> /opt/homebrew/Cellar/mise/2025.1.0/bin/mise
  const brewMiseFs = makeMockFs({
    realpaths: {
      '/Users/alice/.local/share/mise/shims/codex': '/opt/homebrew/Cellar/mise/2025.1.0/bin/mise',
      '/opt/custom-mise/shims/codex': '/opt/homebrew/Cellar/mise/2025.1.0/bin/mise',
      '/opt/xdg/mise/shims/codex': '/opt/homebrew/Cellar/mise/2025.1.0/bin/mise',
    },
  });
  for (const [shimPath, env] of [
    ['/Users/alice/.local/share/mise/shims/codex', {}],
    ['/opt/custom-mise/shims/codex', { MISE_DATA_DIR: '/opt/custom-mise' }],
    ['/opt/xdg/mise/shims/codex', { XDG_DATA_HOME: '/opt/xdg' }],
  ]) {
    const miseMeta = classifyInstall(
      { command: 'codex', path: shimPath, dir: path.posix.dirname(shimPath) },
      codex,
      new Map(),
      null,
      { platform: 'darwin', homeDir: '/Users/alice', env, fs: brewMiseFs }
    );
    assert.equal(miseMeta.packageManager, 'mise', `Expected mise classification for ${shimPath}`);
    assert.equal(miseMeta.source, 'mise');
    const miseUpdate = resolveUpdateAction({ id: 'codex', ...miseMeta });
    assert.equal(miseUpdate.cmd, null, 'mise shim must not run brew upgrade mise or native codex update');
    assert.match(miseUpdate.label, /mise/i);
    assert.equal(buildRemoveAction(miseMeta, shimPath), null);
  }

  // 3. asdf installed via Homebrew: ~/.asdf/shims/codex -> /opt/homebrew/Cellar/asdf/0.14.0/libexec/bin/asdf
  const brewAsdfFs = makeMockFs({
    realpaths: {
      '/Users/alice/.asdf/shims/codex': '/opt/homebrew/Cellar/asdf/0.14.0/libexec/bin/asdf',
    },
  });
  const asdfMeta = classifyInstall(
    { command: 'codex', path: '/Users/alice/.asdf/shims/codex', dir: '/Users/alice/.asdf/shims' },
    codex,
    new Map(),
    null,
    { platform: 'darwin', homeDir: '/Users/alice', fs: brewAsdfFs }
  );
  assert.equal(asdfMeta.packageManager, 'asdf');
  assert.equal(asdfMeta.source, 'asdf');
  assert.equal(resolveUpdateAction({ id: 'codex', ...asdfMeta }).cmd, null);
  assert.equal(buildRemoveAction(asdfMeta, '/Users/alice/.asdf/shims/codex'), null);

  // 4. Defense-in-depth: even a symlink outside ~/.volta/bin resolving to Cellar/volta must NOT become brew formula `volta`
  const strayVoltaLinkFs = makeMockFs({
    realpaths: {
      '/usr/local/bin/codex': '/opt/homebrew/Cellar/volta/2.0.2/bin/volta-shim',
    },
  });
  const strayMeta = classifyInstall(
    { command: 'codex', path: '/usr/local/bin/codex', dir: '/usr/local/bin' },
    codex,
    new Map(),
    null,
    { platform: 'darwin', homeDir: '/Users/alice', fs: strayVoltaLinkFs }
  );
  assert.notEqual(strayMeta.packageName, 'volta');

  // 5. Genuine Homebrew formula still stays classified as homebrew
  const realBrewFs = makeMockFs({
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
    { platform: 'darwin', homeDir: '/Users/alice', fs: realBrewFs }
  );
  assert.equal(geminiBrew.packageManager, 'homebrew');
  assert.equal(geminiBrew.packageName, 'gemini-cli');
});

test('#350: pnpm store symlinks are distinguished from npm link / file: / pnpm link symlinks', () => {
  const codex = getHarnessById('codex');

  // 1. Standard pnpm project: node_modules/@openai/codex symlinks into node_modules/.pnpm/<entry>/node_modules/@openai/codex
  const pnpmRealPkgDir = '/work/app/node_modules/.pnpm/@openai+codex@0.174.0/node_modules/@openai/codex';
  const pnpmProjectFs = makeMockFs({
    files: {
      '/work/app/package.json': JSON.stringify({ devDependencies: { '@openai/codex': '^0.174.0' } }),
      '/work/app/pnpm-lock.yaml': 'lockfileVersion: 9.0\n',
      [`${pnpmRealPkgDir}/package.json`]: JSON.stringify({ name: '@openai/codex', version: '0.174.0' }),
    },
    realpaths: {
      '/work/app/node_modules/.bin/codex': `${pnpmRealPkgDir}/bin/codex.js`,
      '/work/app/node_modules/@openai/codex': pnpmRealPkgDir,
    },
    symlinks: ['/work/app/node_modules/@openai/codex'],
  });
  const pnpmMeta = classifyInstall(
    { command: 'codex', path: '/work/app/node_modules/.bin/codex', dir: '/work/app/node_modules/.bin' },
    codex,
    new Map(),
    null,
    { platform: 'linux', homeDir: '/home/alice', fs: pnpmProjectFs }
  );
  assert.equal(pnpmMeta.source, 'local pnpm (@openai/codex)');
  assert.equal(pnpmMeta.localPackageManager, 'pnpm');
  assert.equal(pnpmMeta.localRegistrySpecValid, true);
  assert.equal(pnpmMeta.localVersion, '0.174.0');
  assert.deepEqual(resolveUpdateAction({ id: 'codex', ...pnpmMeta }), {
    label: 'pnpm update @openai/codex --latest (in app)',
    cmd: 'pnpm',
    args: ['update', '@openai/codex', '--latest'],
    cwd: '/work/app',
  });

  // 2. pnpm monorepo workspace: workspace package symlinks into enclosing workspace root node_modules/.pnpm
  const monoRealPkgDir = '/work/mono/node_modules/.pnpm/@openai+codex@0.174.0/node_modules/@openai/codex';
  const pnpmMonoFs = makeMockFs({
    files: {
      '/work/mono/packages/web/package.json': JSON.stringify({
        packageManager: 'pnpm@9.15.0',
        devDependencies: { '@openai/codex': '^0.174.0' },
      }),
      [`${monoRealPkgDir}/package.json`]: JSON.stringify({ name: '@openai/codex', version: '0.174.0' }),
    },
    realpaths: {
      '/work/mono/packages/web/node_modules/.bin/codex': `${monoRealPkgDir}/bin/codex.js`,
      '/work/mono/packages/web/node_modules/@openai/codex': monoRealPkgDir,
    },
    symlinks: ['/work/mono/packages/web/node_modules/@openai/codex'],
  });
  const monoMeta = classifyInstall(
    {
      command: 'codex',
      path: '/work/mono/packages/web/node_modules/.bin/codex',
      dir: '/work/mono/packages/web/node_modules/.bin',
    },
    codex,
    new Map(),
    null,
    { platform: 'linux', homeDir: '/home/alice', fs: pnpmMonoFs }
  );
  assert.equal(monoMeta.localPackageManager, 'pnpm');
  assert.equal(monoMeta.localRegistrySpecValid, true);

  // 3. pnpm link / external fork symlink MUST fail localRegistrySpecValid
  const pnpmLinkedFs = makeMockFs({
    files: {
      '/work/app/package.json': JSON.stringify({ devDependencies: { '@openai/codex': '^0.174.0' } }),
      '/work/app/pnpm-lock.yaml': 'lockfileVersion: 9.0\n',
      '/work/codex-fork/package.json': JSON.stringify({ name: '@openai/codex', version: '0.174.0' }),
    },
    realpaths: {
      '/work/app/node_modules/.bin/codex': '/work/codex-fork/bin/codex.js',
      '/work/app/node_modules/@openai/codex': '/work/codex-fork',
    },
    symlinks: ['/work/app/node_modules/@openai/codex'],
  });
  const pnpmLinkedMeta = classifyInstall(
    { command: 'codex', path: '/work/app/node_modules/.bin/codex', dir: '/work/app/node_modules/.bin' },
    codex,
    new Map(),
    null,
    { platform: 'linux', homeDir: '/home/alice', fs: pnpmLinkedFs }
  );
  assert.equal(pnpmLinkedMeta.localRegistrySpecValid, false);
  assert.equal(resolveUpdateAction({ id: 'codex', ...pnpmLinkedMeta }).cmd, null);

  // 4. External project's .pnpm store symlink MUST NOT pass for /work/app
  const foreignPnpmDir = '/other/project/node_modules/.pnpm/@openai+codex@0.174.0/node_modules/@openai/codex';
  const foreignPnpmFs = makeMockFs({
    files: {
      '/work/app/package.json': JSON.stringify({ devDependencies: { '@openai/codex': '^0.174.0' } }),
      '/work/app/pnpm-lock.yaml': 'lockfileVersion: 9.0\n',
      [`${foreignPnpmDir}/package.json`]: JSON.stringify({ name: '@openai/codex', version: '0.174.0' }),
    },
    realpaths: {
      '/work/app/node_modules/.bin/codex': `${foreignPnpmDir}/bin/codex.js`,
      '/work/app/node_modules/@openai/codex': foreignPnpmDir,
    },
    symlinks: ['/work/app/node_modules/@openai/codex'],
  });
  const foreignMeta = classifyInstall(
    { command: 'codex', path: '/work/app/node_modules/.bin/codex', dir: '/work/app/node_modules/.bin' },
    codex,
    new Map(),
    null,
    { platform: 'linux', homeDir: '/home/alice', fs: foreignPnpmFs }
  );
  assert.equal(foreignMeta.localRegistrySpecValid, false);

  // 5. npm link in an npm project MUST still set localRegistrySpecValid: false
  const npmLinkFs = makeMockFs({
    files: {
      '/work/npm-app/package.json': JSON.stringify({ devDependencies: { '@openai/codex': '^0.174.0' } }),
      '/work/npm-app/package-lock.json': '{}',
      '/usr/local/lib/node_modules/@openai/codex/package.json': JSON.stringify({
        name: '@openai/codex',
        version: '0.174.0',
      }),
    },
    realpaths: {
      '/work/npm-app/node_modules/.bin/codex': '/usr/local/lib/node_modules/@openai/codex/bin/codex.js',
      '/work/npm-app/node_modules/@openai/codex': '/usr/local/lib/node_modules/@openai/codex',
    },
    symlinks: ['/work/npm-app/node_modules/@openai/codex'],
  });
  const npmLinkMeta = classifyInstall(
    { command: 'codex', path: '/work/npm-app/node_modules/.bin/codex', dir: '/work/npm-app/node_modules/.bin' },
    codex,
    new Map(),
    null,
    { platform: 'linux', homeDir: '/home/alice', fs: npmLinkFs }
  );
  assert.equal(npmLinkMeta.localRegistrySpecValid, false);
});

test('#350: missing, oversized, invalid, or mismatched node_modules/<pkg>/package.json fails closed', () => {
  const codex = getHarnessById('codex');

  const baseFiles = {
    '/work/app/package.json': JSON.stringify({ devDependencies: { '@openai/codex': '^0.174.0' } }),
    '/work/app/package-lock.json': '{}',
  };
  const baseRealpaths = {
    '/work/app/node_modules/.bin/codex': '/work/app/node_modules/@openai/codex/bin/codex.js',
  };

  // Missing manifest
  const missingMeta = classifyInstall(
    { command: 'codex', path: '/work/app/node_modules/.bin/codex', dir: '/work/app/node_modules/.bin' },
    codex,
    new Map(),
    null,
    { platform: 'linux', homeDir: '/home/alice', fs: makeMockFs({ files: baseFiles, realpaths: baseRealpaths }) }
  );
  assert.equal(missingMeta.localRegistrySpecValid, false);
  assert.equal(resolveUpdateAction({ id: 'codex', ...missingMeta }).cmd, null);

  // Oversized manifest (> 64 KB MAX_SHIM_INSPECT_BYTES)
  const oversizedManifest = JSON.stringify({ name: '@openai/codex', pad: 'x'.repeat(70_000) });
  const oversizedMeta = classifyInstall(
    { command: 'codex', path: '/work/app/node_modules/.bin/codex', dir: '/work/app/node_modules/.bin' },
    codex,
    new Map(),
    null,
    {
      platform: 'linux',
      homeDir: '/home/alice',
      fs: makeMockFs({
        files: { ...baseFiles, '/work/app/node_modules/@openai/codex/package.json': oversizedManifest },
        realpaths: baseRealpaths,
      }),
    }
  );
  assert.equal(oversizedMeta.localRegistrySpecValid, false);

  // Malformed JSON manifest
  const malformedMeta = classifyInstall(
    { command: 'codex', path: '/work/app/node_modules/.bin/codex', dir: '/work/app/node_modules/.bin' },
    codex,
    new Map(),
    null,
    {
      platform: 'linux',
      homeDir: '/home/alice',
      fs: makeMockFs({
        files: { ...baseFiles, '/work/app/node_modules/@openai/codex/package.json': '{ bad json' },
        realpaths: baseRealpaths,
      }),
    }
  );
  assert.equal(malformedMeta.localRegistrySpecValid, false);

  // Aliased / mismatched package name in manifest
  const mismatchMeta = classifyInstall(
    { command: 'codex', path: '/work/app/node_modules/.bin/codex', dir: '/work/app/node_modules/.bin' },
    codex,
    new Map(),
    null,
    {
      platform: 'linux',
      homeDir: '/home/alice',
      fs: makeMockFs({
        files: {
          ...baseFiles,
          '/work/app/node_modules/@openai/codex/package.json': JSON.stringify({ name: 'different-pkg', version: '1.0.0' }),
        },
        realpaths: baseRealpaths,
      }),
    }
  );
  assert.equal(mismatchMeta.localRegistrySpecValid, false);
});

// ============================================================================
// #352 — Release workflow: homebrew-bump waits for post-release-verify
// ============================================================================

test('#352: release.yml homebrew-bump waits for both release and post-release-verify', () => {
  const yml = fs.readFileSync(RELEASE_YML, 'utf8');
  const jobIdx = yml.indexOf('\n  homebrew-bump:\n');
  assert.notEqual(jobIdx, -1, 'release.yml must define homebrew-bump job');
  const jobHeader = yml.slice(jobIdx, jobIdx + 400);
  const needsMatch = /^\s+needs:\s*\[([^\]]+)\]/m.exec(jobHeader);
  assert.ok(needsMatch, 'homebrew-bump must declare an array needs: field');
  const needsList = needsMatch[1].split(',').map((s) => s.trim());
  assert.ok(needsList.includes('release'), 'homebrew-bump must depend on release');
  assert.ok(needsList.includes('post-release-verify'), 'homebrew-bump must wait for post-release-verify');
});

// ============================================================================
// #353 — Installer: install.sh never suggests rm -f for unverified symlinked hm
// ============================================================================

test('#353: install.sh warns on unverified symlinked hm without emitting rm -f, while keeping verified cleanup commands', (t) => {
  const shSource = fs.readFileSync(INSTALL_SH, 'utf8');
  assert.equal(
    /elif\s+\[\s+-L\s+"\$cand"\s+\]/.test(shSource),
    false,
    'install.sh must not have a catch-all elif [ -L "$cand" ] delete branch'
  );

  const bashBin = findBashBinary();
  if (!bashBin) {
    t.skip('bash binary not available on this host');
    return;
  }

  const syntaxRes = spawnSync(bashBin, ['-n', INSTALL_SH], {
    encoding: 'utf8',
    shell: false,
    windowsHide: true,
    timeout: 15_000,
  });
  assert.equal(syntaxRes.status, 0, `install.sh syntax error:\n${syntaxRes.stderr}`);

  const tmp = makeTempDir(t, 'hm-353-');
  const fakeHome = path.join(tmp, 'home');
  const localBin = path.join(fakeHome, '.local', 'bin');
  const installDir = path.join(fakeHome, '.local', 'share', 'harness-mgr', 'app');
  const unrelatedDir = path.join(tmp, 'unrelated-tool');
  const unrelatedBin = path.join(tmp, 'unrelated-bin');
  const verifiedWrapperBin = path.join(tmp, 'old-wrapper-bin');
  const oldReleaseDir = path.join(tmp, 'old-release');
  fs.mkdirSync(localBin, { recursive: true });
  fs.mkdirSync(installDir, { recursive: true });
  fs.mkdirSync(unrelatedDir, { recursive: true });
  fs.mkdirSync(unrelatedBin, { recursive: true });
  fs.mkdirSync(verifiedWrapperBin, { recursive: true });
  fs.mkdirSync(path.join(oldReleaseDir, 'bin'), { recursive: true });

  const unrelatedTarget = path.join(unrelatedDir, 'other-hm');
  writeExecutable(unrelatedTarget, '#!/bin/sh\necho "unrelated tool"\n');
  writeExecutable(path.join(oldReleaseDir, 'bin', 'hm.js'), '#!/usr/bin/env node\nconsole.log("old");\n');
  writeEnsure(
    path.join(oldReleaseDir, '.hm-installer-release.json'),
    JSON.stringify({ managedBy: 'harness-mgr-installer', version: '2.8.0' })
  );

  const mainCallIdx = shSource.lastIndexOf('\nmain');
  assert.ok(mainCallIdx > 0);
  const libScript = path.join(tmp, 'install-lib.sh');
  fs.writeFileSync(libScript, shSource.slice(0, mainCallIdx) + '\n', 'utf8');

  const toBashPath = (p) => {
    if (process.platform !== 'win32') return p;
    const m = /^([A-Za-z]):[\\/](.*)$/.exec(p);
    return m ? `/${m[1].toLowerCase()}/${m[2].replace(/\\/g, '/')}` : p.replace(/\\/g, '/');
  };

  // Write a genuine verified installer wrapper in verifiedWrapperBin/hm
  const oldEntryPosix = toBashPath(path.join(oldReleaseDir, 'bin', 'hm.js'));
  writeExecutable(
    path.join(verifiedWrapperBin, 'hm'),
    `#!/usr/bin/env sh\n# harness-mgr-shim\nset -eu\nexec node '${oldEntryPosix}' "$@"\n`
  );

  // Create the symlink inside bash (using ln -s) so POSIX symlink tests work cleanly even on Windows Git Bash
  const driver = [
    'set -euo pipefail',
    'source "$HM_TEST_LIB"',
    'INSTALL_DIR="$HM_TEST_INSTALL_DIR"',
    'BIN_DIR="$HM_TEST_BIN_DIR"',
    'WRAPPER_PATH="$HM_TEST_WRAPPER"',
    'ln -sf "$HM_TEST_UNRELATED_TARGET" "${HM_TEST_UNRELATED_BIN}/hm"',
    'PATH="${HM_TEST_UNRELATED_BIN}:${HM_TEST_BIN_DIR}:/usr/bin:/bin"',
    'echo "===UNVERIFIED_ENTRIES==="',
    'find_shadowing_hm_entries || true',
    'echo "===UNVERIFIED_WARNINGS==="',
    'print_shadowing_hm_warnings 2>&1 || true',
    'PATH="${HM_TEST_VERIFIED_BIN}:${HM_TEST_BIN_DIR}:/usr/bin:/bin"',
    'echo "===VERIFIED_ENTRIES==="',
    'find_shadowing_hm_entries || true',
  ].join('\n');

  const runRes = spawnSync(bashBin, ['-c', driver], {
    cwd: tmp,
    env: {
      HOME: toBashPath(fakeHome),
      NO_COLOR: '1',
      PATH: process.platform === 'win32' ? '/usr/bin:/bin' : `${path.dirname(process.execPath)}:/usr/bin:/bin`,
      HM_TEST_LIB: toBashPath(libScript),
      HM_TEST_INSTALL_DIR: toBashPath(installDir),
      HM_TEST_BIN_DIR: toBashPath(localBin),
      HM_TEST_WRAPPER: toBashPath(path.join(localBin, 'hm')),
      HM_TEST_UNRELATED_TARGET: toBashPath(unrelatedTarget),
      HM_TEST_UNRELATED_BIN: toBashPath(unrelatedBin),
      HM_TEST_VERIFIED_BIN: toBashPath(verifiedWrapperBin),
    },
    encoding: 'utf8',
    shell: false,
    windowsHide: true,
    timeout: 60_000,
  });
  assert.equal(runRes.status, 0, `install.sh driver failed:\nstdout:\n${runRes.stdout}\nstderr:\n${runRes.stderr}`);

  const unverifiedEntries = (runRes.stdout.split('===UNVERIFIED_ENTRIES===')[1] || '')
    .split('===UNVERIFIED_WARNINGS===')[0]
    .trim();
  assert.match(unverifiedEntries, /unrelated-bin\/hm\tmanual$/, 'Unverified symlink must classify as manual with empty cleanup cmd');
  assert.equal(unverifiedEntries.includes('rm -f'), false, 'Unverified symlink must NEVER emit rm -f');

  const unverifiedWarnings = (runRes.stdout.split('===UNVERIFIED_WARNINGS===')[1] || '')
    .split('===VERIFIED_ENTRIES===')[0];
  assert.match(unverifiedWarnings, /unrelated-bin\/hm \(manual\)/, 'Unverified symlink must still emit shadow warning');
  assert.equal(unverifiedWarnings.includes('rm -f'), false, 'Shadow warning must NOT suggest rm -f for unverified symlink');
  assert.equal(unverifiedWarnings.includes('Remove stale shim/install:'), false);

  const verifiedEntries = (runRes.stdout.split('===VERIFIED_ENTRIES===')[1] || '').trim();
  assert.match(verifiedEntries, /old-wrapper-bin\/hm\trelease\trm -f '/, 'Verified installer wrapper must still emit rm -f cleanup command');
});

// ============================================================================
// #354 — Rules budget: ancestor rule files outside home & CODEX_HOME outside home
// ============================================================================

test('#354: auditRulesBudget includes validated ancestor rule files for non-git workspaces outside home while confining workspace @imports', (t) => {
  const tmp = makeTempDir(t, 'hm-354-anc-');
  const homeDir = path.join(tmp, 'home');
  const workspaceDir = path.join(tmp, 'workspace');
  const teamDir = path.join(workspaceDir, 'team');
  const projDir = path.join(teamDir, 'proj');
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(projDir, { recursive: true });

  const duplicatedRule =
    'Always run the full verification suite and avoid shell interpolation when invoking subprocesses.';
  writeEnsure(path.join(workspaceDir, 'CLAUDE.md'), `# Workspace Claude\n\n${duplicatedRule}\n`);
  writeEnsure(path.join(workspaceDir, 'AGENTS.md'), '# Workspace Agents\nWorkspace codex instructions.\n');
  writeEnsure(path.join(workspaceDir, 'GEMINI.md'), '# Workspace Gemini\nWorkspace gemini instructions.\n');
  writeEnsure(path.join(teamDir, 'AGENTS.override.md'), '# Team Override\nOverrides team AGENTS.md.\n');
  writeEnsure(path.join(teamDir, 'secret-outside.md'), '# Do not import from child workspace\n');
  writeEnsure(
    path.join(projDir, 'CLAUDE.md'),
    `# Proj Claude\n\n${duplicatedRule}\n\n@../secret-outside.md\n`
  );
  writeEnsure(path.join(projDir, 'AGENTS.md'), '# Proj Agents\nProject codex instructions.\n');
  writeEnsure(path.join(projDir, 'GEMINI.md'), '# Proj Gemini\nProject gemini instructions.\n');

  const budget = auditRulesBudget({ homeDir, cwd: projDir, includeGlobal: true });

  const claude = budget.harnesses.find((h) => h.harnessId === 'claude');
  assert.ok(claude, 'Expected Claude budget report');
  assert.ok(
    claude.files.some((f) => f.scope === 'ancestor' && f.fileName === 'workspace/CLAUDE.md'),
    `Expected ancestor workspace/CLAUDE.md in Claude chain, got: ${JSON.stringify(claude.files)}`
  );
  assert.equal(
    claude.files.some((f) => f.fileName === 'secret-outside.md'),
    false,
    'Workspace @../secret-outside.md must remain blocked from escaping cwd'
  );

  const codex = budget.harnesses.find((h) => h.harnessId === 'codex');
  assert.ok(codex, 'Expected Codex budget report');
  assert.ok(
    codex.files.some((f) => f.scope === 'ancestor' && f.fileName === 'workspace/AGENTS.md'),
    `Expected ancestor workspace/AGENTS.md in Codex chain, got: ${JSON.stringify(codex.files)}`
  );
  assert.ok(
    codex.files.some((f) => f.scope === 'ancestor' && f.fileName === 'team/AGENTS.override.md'),
    `Expected ancestor team/AGENTS.override.md in Codex chain, got: ${JSON.stringify(codex.files)}`
  );

  const gemini = budget.harnesses.find((h) => h.harnessId === 'gemini');
  assert.ok(gemini, 'Expected Gemini budget report');
  assert.ok(
    gemini.files.some((f) => f.scope === 'ancestor' && f.fileName === 'workspace/GEMINI.md'),
    `Expected ancestor workspace/GEMINI.md in Gemini chain, got: ${JSON.stringify(gemini.files)}`
  );

  // Duplicate paragraph across ancestor + workspace must be detected
  assert.ok(
    budget.duplicateParagraphs.some((d) => d.crossScope && d.scopes.includes('ancestor') && d.scopes.includes('workspace')),
    `Expected cross-scope duplicate between ancestor and workspace, got: ${JSON.stringify(budget.duplicateParagraphs)}`
  );

  // Repo-only mode (includeGlobal: false) on non-git workspace still does not walk above cwd
  const repoOnly = auditRulesBudget({ homeDir: null, cwd: projDir, includeGlobal: false });
  const repoOnlyClaude = repoOnly.harnesses.find((h) => h.harnessId === 'claude');
  assert.equal(
    repoOnlyClaude.files.some((f) => f.scope === 'ancestor'),
    false,
    'Repo-only non-git mode must not include ancestor files outside cwd'
  );
});

test('#354: hm rules --budget loads CODEX_HOME AGENTS.md and AGENTS.override.md outside HOME (including symlinked CODEX_HOME)', (t) => {
  const tmp = makeTempDir(t, 'hm-354-codex-home-');
  const homeDir = path.join(tmp, 'home');
  const configDir = path.join(tmp, 'hm-config');
  const projDir = path.join(tmp, 'proj');
  const realCodexHome = path.join(tmp, 'external-codex-home');
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(configDir, { recursive: true });
  fs.mkdirSync(projDir, { recursive: true });
  fs.mkdirSync(realCodexHome, { recursive: true });

  const sharedCodexRule =
    'Prefer deterministic, offline unit tests with isolated temporary directories for all rule checks.';
  // Decoy ~/.agents/AGENTS.md that Codex should NOT fall back to when CODEX_HOME/AGENTS.md exists
  writeEnsure(path.join(homeDir, '.agents', 'AGENTS.md'), '# Decoy Shared Agents\nShould not be loaded.\n');
  writeEnsure(path.join(realCodexHome, 'AGENTS.md'), `# External Codex Home\n\n${sharedCodexRule}\n`);
  writeEnsure(path.join(projDir, 'AGENTS.md'), `# Project Agents\n\n${sharedCodexRule}\n`);

  // Also test a symlinked CODEX_HOME when supported on the host OS
  let effectiveCodexHome = realCodexHome;
  const linkCodexHome = path.join(tmp, 'codex-home-link');
  try {
    fs.symlinkSync(realCodexHome, linkCodexHome, process.platform === 'win32' ? 'junction' : 'dir');
    effectiveCodexHome = linkCodexHome;
  } catch {
    effectiveCodexHome = realCodexHome;
  }

  const runBudget = (codexHomeVal) => {
    const env = {
      ...process.env,
      HOME: homeDir,
      USERPROFILE: homeDir,
      XDG_CONFIG_HOME: path.join(homeDir, '.config'),
      XDG_DATA_HOME: path.join(homeDir, '.local', 'share'),
      XDG_CACHE_HOME: path.join(homeDir, '.cache'),
      HM_CONFIG_DIR: configDir,
      CODEX_HOME: codexHomeVal,
      NO_COLOR: '1',
    };
    delete env.FORCE_COLOR;
    const res = spawnSync(process.execPath, [BIN_PATH, 'rules', '--budget', '--json', '--cwd', projDir], {
      cwd: projDir,
      env,
      encoding: 'utf8',
      shell: false,
      windowsHide: true,
      timeout: 30_000,
    });
    assert.equal(res.status, 0, `hm rules --budget --json failed:\nstdout:\n${res.stdout}\nstderr:\n${res.stderr}`);
    return JSON.parse(res.stdout);
  };

  // 1. CODEX_HOME/AGENTS.md is loaded instead of falling back to ~/.agents/AGENTS.md
  const res1 = runBudget(effectiveCodexHome);
  const codex1 = res1.harnesses.find((h) => h.harnessId === 'codex');
  assert.ok(codex1, 'Expected Codex chain');
  assert.ok(
    codex1.files.some((f) => f.scope === 'global' && f.path === path.join(effectiveCodexHome, 'AGENTS.md')),
    `Expected global file from CODEX_HOME, got: ${JSON.stringify(codex1.files)}`
  );
  assert.equal(
    codex1.files.some((f) => f.fileName === '~/.agents/AGENTS.md'),
    false,
    'Must not fall back to ~/.agents/AGENTS.md when CODEX_HOME/AGENTS.md is readable'
  );
  assert.ok(
    res1.duplicateParagraphs.some((d) => d.crossScope && d.scopes.includes('global') && d.scopes.includes('workspace')),
    'Duplicate paragraph between CODEX_HOME/AGENTS.md and workspace AGENTS.md must be detected'
  );

  // 2. CODEX_HOME/AGENTS.override.md takes precedence over CODEX_HOME/AGENTS.md
  writeEnsure(
    path.join(realCodexHome, 'AGENTS.override.md'),
    '# External Codex Override\nHigher precedence override instructions.\n'
  );
  const res2 = runBudget(effectiveCodexHome);
  const codex2 = res2.harnesses.find((h) => h.harnessId === 'codex');
  assert.ok(codex2);
  assert.ok(
    codex2.files.some((f) => f.scope === 'global' && f.path === path.join(effectiveCodexHome, 'AGENTS.override.md')),
    `Expected AGENTS.override.md from CODEX_HOME, got: ${JSON.stringify(codex2.files)}`
  );
  assert.equal(
    codex2.files.some((f) => f.scope === 'global' && f.path === path.join(effectiveCodexHome, 'AGENTS.md')),
    false
  );
});

// ============================================================================
// #358 — PR template checklist is fully tickable
// ============================================================================

test('#358: PULL_REQUEST_TEMPLATE.md uses a fill-in Type of change line and every checkbox can be ticked before merge', () => {
  const md = fs.readFileSync(PR_TEMPLATE, 'utf8');

  // "Type of change" is a fill-in line, NOT checkboxes
  assert.match(md, /\*\*Type of change:\*\*/i);
  assert.equal(/^## Type of Change\s*$/m.test(md), false, 'Old multi-checkbox Type of Change section must be removed');

  // Every checkbox must appear under Verification Checklist (none before it)
  const checklistIdx = md.indexOf('## Verification Checklist');
  assert.notEqual(checklistIdx, -1, 'Template must contain ## Verification Checklist');
  const beforeChecklist = md.slice(0, checklistIdx);
  const checkboxesBefore = beforeChecklist.match(/^- \[[ x]\] /gm) || [];
  assert.equal(checkboxesBefore.length, 0, 'No checkboxes should appear before Verification Checklist');

  const checklistBody = md.slice(checklistIdx);
  const checkboxes = checklistBody.match(/^- \[ \] .+$/gm) || [];
  assert.ok(checkboxes.length >= 5, `Expected at least 5 verification checkboxes, found ${checkboxes.length}`);

  // Coverage item explicitly states CI run counts
  const coverageBox = checkboxes.find((line) => line.includes('test:coverage'));
  assert.ok(coverageBox, 'Expected test:coverage checkbox');
  assert.match(coverageBox, /\bCI\b/, 'Coverage checkbox must state that a CI run counts');

  // Tests and documentation item includes tickable "not needed" wording
  const testsDocsBox = checkboxes.find((line) => /tests/i.test(line) && /documentation/i.test(line));
  assert.ok(testsDocsBox, 'Expected tests and documentation checkbox');
  assert.match(
    testsDocsBox,
    /not needed|neither is needed/i,
    'Tests/docs checkbox must have tickable "not needed" wording'
  );
});
