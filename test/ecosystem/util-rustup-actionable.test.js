import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  buildUtilityUpdateAction,
  scanInstalledUtilities,
  scanInstalledUtilitiesAsync,
} from '../../src/utilities.js';
import { checkSeededDownlevelActionability } from '../../scripts/lib/fuzz-monkey-oracle.mjs';
import { classifyCommand } from '../../scripts/lib/fuzz-monkey-shim-runtime.mjs';
import { rmTemp } from '../helpers/rm-temp.js';

const IS_WIN = process.platform === 'win32';

const RUSTUP_CANONICAL = {
  id: 'util-rustup',
  name: 'Rustup (cargo)',
  checkCmd: 'rustup',
  altCmds: ['cargo'],
  hmCore: true,
  installWin: { label: 'winget install --id Rustlang.Rustup -e', cmd: 'winget', args: ['install', '--id', 'Rustlang.Rustup', '-e'] },
  installMac: { label: 'brew install rustup', cmd: 'brew', args: ['install', 'rustup'] },
  installLinux: { label: 'brew install rustup', cmd: 'brew', args: ['install', 'rustup'] },
};

const RUSTUP_LEGACY = {
  ...RUSTUP_CANONICAL,
  checkCmd: 'cargo',
  altCmds: ['rustup'],
};

function makeTempDir(prefix = 'hm-1104-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function createFakeRustup(dir, version = '6.14.20') {
  fs.mkdirSync(dir, { recursive: true });
  if (IS_WIN) {
    const exePath = path.join(dir, 'rustup.exe');
    fs.writeFileSync(exePath, 'MZ', 'utf8');
    return exePath;
  }
  const binPath = path.join(dir, 'rustup');
  fs.writeFileSync(binPath, `#!/bin/sh\nprintf 'rustup %s\\n' '${version}'\n`, { encoding: 'utf8', mode: 0o755 });
  fs.chmodSync(binPath, 0o755);
  return binPath;
}

test('#1104 buildUtilityUpdateAction offers `rustup self update` for standalone util-rustup across Linux/macOS/Windows/WSL', () => {
  const positiveCases = [
    {
      label: 'Linux ~/.local/bin/rustup (apt-only / curl standalone)',
      spec: RUSTUP_CANONICAL,
      source: 'user-bin',
      opts: { platform: 'linux', activePath: '/home/dev/.local/bin/rustup', homeDir: '/home/dev', realpathSync: (p) => p, existsSync: () => false },
    },
    {
      label: 'Linux/WSL ~/.cargo/bin/rustup (official sh.rustup.rs)',
      spec: RUSTUP_CANONICAL,
      source: 'cargo',
      opts: { platform: 'linux', activePath: '/home/dev/.cargo/bin/rustup', homeDir: '/home/dev', realpathSync: (p) => p, existsSync: () => false },
    },
    {
      label: 'Linux custom CARGO_HOME/bin/rustup on PATH',
      spec: RUSTUP_CANONICAL,
      source: 'PATH',
      opts: { platform: 'linux', activePath: '/opt/rust/cargo/bin/rustup', homeDir: '/home/dev', realpathSync: (p) => p, existsSync: () => false },
    },
    {
      label: 'macOS ~/.cargo/bin/rustup',
      spec: RUSTUP_CANONICAL,
      source: 'cargo',
      opts: { platform: 'darwin', activePath: '/Users/dev/.cargo/bin/rustup', homeDir: '/Users/dev', realpathSync: (p) => p, existsSync: () => false },
    },
    {
      label: 'Windows %USERPROFILE%\\.cargo\\bin\\rustup.exe',
      spec: RUSTUP_CANONICAL,
      source: 'cargo',
      opts: { platform: 'win32', activePath: 'C:\\Users\\dev\\.cargo\\bin\\rustup.exe', homeDir: 'C:\\Users\\dev', realpathSync: (p) => p, existsSync: () => false },
    },
    {
      label: 'Windows %USERPROFILE%\\.local\\bin\\rustup.exe',
      spec: RUSTUP_CANONICAL,
      source: 'user-bin',
      opts: { platform: 'win32', activePath: 'C:\\Users\\dev\\.local\\bin\\rustup.exe', homeDir: 'C:\\Users\\dev', realpathSync: (p) => p, existsSync: () => false },
    },
    {
      label: 'Legacy cached registry entry (cargo first, rustup in altCmds) with active rustup',
      spec: RUSTUP_LEGACY,
      source: 'user-bin',
      opts: { platform: 'linux', activePath: '/home/dev/.local/bin/rustup', homeDir: '/home/dev', realpathSync: (p) => p, existsSync: () => false },
    },
  ];

  for (const tc of positiveCases) {
    assert.deepEqual(
      buildUtilityUpdateAction(tc.spec, tc.source, tc.opts),
      { cmd: tc.opts.activePath, args: ['self', 'update'], label: 'rustup self update' },
      tc.label
    );
  }
});

test('#1104 buildUtilityUpdateAction preserves PM-owned rustup and rejects cargo fallback, wrappers, and unsafe paths', () => {
  // Homebrew trusted vs untrusted prefix
  assert.deepEqual(
    buildUtilityUpdateAction(RUSTUP_CANONICAL, 'brew', {
      platform: 'darwin',
      activePath: '/opt/homebrew/bin/rustup',
      realpathSync: () => '/opt/homebrew/Cellar/rustup/1.28.0/bin/rustup',
    }),
    { cmd: '/opt/homebrew/bin/brew', args: ['upgrade', 'rustup'], label: 'brew upgrade rustup' }
  );
  assert.equal(
    buildUtilityUpdateAction(RUSTUP_CANONICAL, 'brew', {
      platform: 'linux',
      activePath: '/opt/custom-brew/bin/rustup',
      realpathSync: () => '/opt/custom-brew/Cellar/rustup/1.28.0/bin/rustup',
    }),
    null
  );

  // WinGet on Windows
  assert.deepEqual(
    buildUtilityUpdateAction(RUSTUP_CANONICAL, 'winget', {
      platform: 'win32',
      activePath: 'C:\\Users\\dev\\AppData\\Local\\Microsoft\\WinGet\\Links\\rustup.exe',
    }),
    { cmd: 'winget', args: ['upgrade', '--id', 'Rustlang.Rustup', '-e'], label: 'winget upgrade --id Rustlang.Rustup -e' }
  );

  // Cargo-only fallback (`Cargo (rustup absent)`) must NEVER receive `rustup self update`
  assert.equal(
    buildUtilityUpdateAction(RUSTUP_CANONICAL, 'cargo', {
      platform: 'linux',
      activePath: '/home/dev/.cargo/bin/cargo',
      realpathSync: (p) => p,
      existsSync: () => false,
    }),
    null
  );
  assert.equal(
    buildUtilityUpdateAction(RUSTUP_CANONICAL, 'cargo', {
      platform: 'win32',
      activePath: 'C:\\Users\\dev\\.cargo\\bin\\cargo.exe',
      realpathSync: (p) => p,
      existsSync: () => false,
    }),
    null
  );

  // OS package managers and other non-standalone sources must return null
  for (const src of ['apt', 'dnf', 'yum', 'zypper', 'rpm', 'pacman', 'apk', 'snap', 'nix', 'port', 'system', 'scoop', 'choco', 'npm', 'uv', 'go', 'bun', 'bundled (Claude)']) {
    assert.equal(
      buildUtilityUpdateAction(RUSTUP_CANONICAL, src, {
        platform: 'linux',
        activePath: '/home/dev/.local/bin/rustup',
        homeDir: '/home/dev',
        realpathSync: (p) => p,
        existsSync: () => false,
      }),
      null,
      `source=${src} must not return rustup self update`
    );
  }

  const rejectCases = [
    { label: 'system /usr/bin/rustup', source: 'PATH', opts: { platform: 'linux', activePath: '/usr/bin/rustup' } },
    { label: '/usr/local/bin/rustup', source: 'PATH', opts: { platform: 'linux', activePath: '/usr/local/bin/rustup' } },
    { label: 'MacPorts /opt/local/bin/rustup', source: 'PATH', opts: { platform: 'darwin', activePath: '/opt/local/bin/rustup' } },
    { label: 'Homebrew prefix path misclassified as PATH', source: 'PATH', opts: { platform: 'darwin', activePath: '/opt/homebrew/bin/rustup' } },
    { label: 'Nix store path', source: 'PATH', opts: { platform: 'linux', activePath: '/nix/store/00000000000000000000000000000000-rustup-1.28.0/bin/rustup' } },
    { label: 'Snap path', source: 'PATH', opts: { platform: 'linux', activePath: '/snap/bin/rustup' } },
    { label: 'Version-manager shim', source: 'PATH', opts: { platform: 'linux', activePath: '/home/dev/.mise/shims/rustup' } },
    { label: 'Harness-bundled dir', source: 'user-bin', opts: { platform: 'linux', activePath: '/home/dev/.claude/bin/rustup', homeDir: '/home/dev' } },
    { label: 'Windows system path', source: 'PATH', opts: { platform: 'win32', activePath: 'C:\\Windows\\System32\\rustup.exe' } },
    { label: 'Windows Program Files path', source: 'PATH', opts: { platform: 'win32', activePath: 'C:\\Program Files\\Rust\\rustup.exe' } },
    { label: 'Disallowed go/bin dir', source: 'PATH', opts: { platform: 'linux', activePath: '/home/dev/go/bin/rustup' } },
    { label: 'Disallowed scoop/apps dir', source: 'PATH', opts: { platform: 'win32', activePath: 'C:\\Users\\dev\\scoop\\apps\\rustup\\current\\bin\\rustup.exe' } },
    { label: 'Disallowed .bun/bin dir', source: 'PATH', opts: { platform: 'linux', activePath: '/home/dev/.bun/bin/rustup' } },
    { label: 'Disallowed node_modules dir', source: 'PATH', opts: { platform: 'linux', activePath: '/home/dev/node_modules/.bin/rustup' } },
    { label: 'POSIX uppercase basename rejected', source: 'user-bin', opts: { platform: 'linux', activePath: '/home/dev/.local/bin/RUSTUP' } },
    { label: 'POSIX backslash wrapper basename rejected', source: 'user-bin', opts: { platform: 'linux', activePath: '/home/dev/.local/bin/wrapper\\rustup' } },
    { label: 'Windows .cmd wrapper', source: 'user-bin', opts: { platform: 'win32', activePath: 'C:\\Users\\dev\\.local\\bin\\rustup.cmd' } },
    { label: 'Windows .bat wrapper', source: 'user-bin', opts: { platform: 'win32', activePath: 'C:\\Users\\dev\\.local\\bin\\rustup.bat' } },
    { label: 'Windows .ps1 wrapper', source: 'user-bin', opts: { platform: 'win32', activePath: 'C:\\Users\\dev\\.local\\bin\\rustup.ps1' } },
    { label: 'POSIX .exe (WSL Windows interop)', source: 'PATH', opts: { platform: 'linux', activePath: '/home/dev/.local/bin/rustup.exe' } },
    { label: 'Relative activePath', source: 'user-bin', opts: { platform: 'linux', activePath: '.local/bin/rustup' } },
    { label: 'UNC activePath', source: 'PATH', opts: { platform: 'win32', activePath: '\\\\fileserver\\share\\rustup.exe' } },
    {
      label: 'Symlink resolving to UNC share',
      source: 'user-bin',
      opts: { platform: 'win32', activePath: 'C:\\Users\\dev\\.local\\bin\\rustup.exe', homeDir: 'C:\\Users\\dev', realpathSync: () => '\\\\fileserver\\share\\rustup.exe', existsSync: () => false },
    },
    {
      label: 'POSIX symlink resolving to uppercase RUSTUP',
      source: 'user-bin',
      opts: { platform: 'linux', activePath: '/home/dev/.local/bin/rustup', homeDir: '/home/dev', realpathSync: () => '/home/dev/.cargo/bin/RUSTUP', existsSync: () => false },
    },
    { label: 'Control char in activePath', source: 'user-bin', opts: { platform: 'linux', activePath: '/home/dev/.local/bin/rustup\n' } },
    { label: 'Missing activePath', source: 'user-bin', opts: { platform: 'linux' } },
    {
      label: 'Symlink resolving into Homebrew Cellar',
      source: 'user-bin',
      opts: { platform: 'darwin', activePath: '/Users/dev/.local/bin/rustup', homeDir: '/Users/dev', realpathSync: () => '/opt/homebrew/Cellar/rustup/1.28.0/bin/rustup', existsSync: () => false },
    },
    {
      label: 'Symlink resolving into /usr/bin/rustup',
      source: 'user-bin',
      opts: { platform: 'linux', activePath: '/home/dev/.local/bin/rustup', homeDir: '/home/dev', realpathSync: () => '/usr/bin/rustup', existsSync: () => false },
    },
    {
      label: 'Symlink resolving to non-rustup binary (cargo)',
      source: 'user-bin',
      opts: { platform: 'linux', activePath: '/home/dev/.local/bin/rustup', homeDir: '/home/dev', realpathSync: () => '/home/dev/.cargo/bin/cargo', existsSync: () => false },
    },
    {
      label: 'Python virtualenv pyvenv.cfg sibling',
      source: 'user-bin',
      opts: { platform: 'linux', activePath: '/home/dev/.local/bin/rustup', homeDir: '/home/dev', realpathSync: (p) => p, existsSync: (p) => p.endsWith('pyvenv.cfg') },
    },
  ];

  for (const tc of rejectCases) {
    assert.equal(buildUtilityUpdateAction(RUSTUP_CANONICAL, tc.source, tc.opts), null, tc.label);
  }

  // Non-util-rustup or tampered registry entry without `rustup` in checkCmd/altCmds
  assert.equal(
    buildUtilityUpdateAction({ id: 'util-other', checkCmd: 'rustup', altCmds: [] }, 'user-bin', {
      platform: 'linux',
      activePath: '/home/dev/.local/bin/rustup',
      realpathSync: (p) => p,
      existsSync: () => false,
    }),
    null
  );
  assert.equal(
    buildUtilityUpdateAction({ id: 'util-rustup', checkCmd: 'cargo', altCmds: [] }, 'user-bin', {
      platform: 'linux',
      activePath: '/home/dev/.local/bin/rustup',
      realpathSync: (p) => p,
      existsSync: () => false,
    }),
    null
  );
});

test('#1104 scanInstalledUtilities & scanInstalledUtilitiesAsync satisfy Fuzz Monkey downlevel actionability for standalone util-rustup', async () => {
  const root = makeTempDir('hm-1104-scan-');
  try {
    for (const subdir of ['.local/bin', '.cargo/bin']) {
      const fakeHome = path.join(root, subdir.includes('.local') ? 'home-local' : 'home-cargo');
      const binDir = path.join(fakeHome, ...subdir.split('/'));
      const rustupBin = createFakeRustup(binDir, '6.14.20');
      const expectedSource = subdir.includes('.cargo') ? 'cargo' : 'user-bin';
      const registry = { utilities: [RUSTUP_CANONICAL] };

      const scanOpts = {
        registry,
        pathEnv: binDir,
        homeDir: fakeHome,
        probeVersions: !IS_WIN,
        allowUntrustedProbes: true,
        useVersionCache: false,
        skipCacheWrite: true,
      };
      const syncRows = scanInstalledUtilities(scanOpts);
      const asyncRows = await scanInstalledUtilitiesAsync(scanOpts);

      for (const rows of [syncRows, asyncRows]) {
        assert.equal(rows.length, 1);
        const row = rows[0];
        assert.equal(row.id, 'util-rustup');
        assert.equal(row.installed, true);
        if (!IS_WIN) assert.equal(row.version, '6.14.20');
        assert.equal(row.source, expectedSource);
        assert.deepEqual(row.updateAction, {
          cmd: rustupBin,
          args: ['self', 'update'],
          label: 'rustup self update',
        });
        assert.equal(row.updateGuidance, null);
        assert.equal(row.updateWithheldReason, null);

        const violations = checkSeededDownlevelActionability({
          seeded: [{ id: 'util-rustup', kind: 'utility', from: '6.14.20' }],
          statusJson: { harnesses: [], utilities: rows },
          isCommandAvailable: (cmd) => fs.existsSync(cmd),
          platform: process.platform,
          command: 'hm status',
        });
        assert.deepEqual(violations, [], `expected zero downlevel-not-actionable violations for ${subdir}`);
      }
    }

    // Checkout-local rustup binary must still withhold automatic updateAction
    const checkoutHome = path.join(root, 'checkout-home');
    const checkoutBin = path.join(root, 'repo-checkout', 'bin');
    fs.mkdirSync(path.join(root, 'repo-checkout', '.git'), { recursive: true });
    createFakeRustup(checkoutBin, '6.14.20');
    const checkoutRows = await scanInstalledUtilitiesAsync({
      registry: { utilities: [RUSTUP_CANONICAL] },
      pathEnv: checkoutBin,
      homeDir: checkoutHome,
      cwd: path.join(root, 'repo-checkout'),
      probeVersions: false,
      skipCacheWrite: true,
    });
    assert.equal(checkoutRows[0].installed, true);
    assert.equal(checkoutRows[0].updateAction, null);
    assert.match(checkoutRows[0].updateWithheldReason || '', /current project checkout/);
  } finally {
    rmTemp(root);
  }
});

test('#1104 Fuzz Monkey shim runtime classifies `rustup self update` as self-update', () => {
  assert.deepEqual(classifyCommand('rustup', ['self', 'update']), { op: 'self-update', keys: [] });
});
