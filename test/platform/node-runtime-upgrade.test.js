// #714: Node.js upgrade plan edge cases from #595 review (Scoop root, custom Homebrew prefix,
// snap bundled runtime, Nix, mise project pin, and Linux archive installs).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { rmTemp } from '../helpers/rm-temp.js';
import {
  buildNodeRuntimeReport,
  buildNodeUpgradePlan,
  classifyNodeManager,
  detectNodeRuntimeSync,
} from '../../src/node-runtime.js';
import { validateNodeUpgradeSteps } from '../../src/doctor-fix-node.js';
import { collectNodeRuntimeItems } from '../../src/doctor/node-runtime.js';
import { isItemAutoFixable, planDoctorFix } from '../../src/doctor-fixers.js';
import { buildDoctorReport, runDoctorDiagnostics } from '../../src/doctor.js';

const IS_WIN = process.platform === 'win32';
const NOW = Date.parse('2026-12-11T12:00:00Z');
const LTS = {
  status: 'cached',
  fetchedAt: '2026-12-11T00:00:00.000Z',
  activeLts: { version: '26.15.0', major: 26, codename: 'Lithium', date: '2026-12-07' },
  latestByMajor: { 20: '20.19.6', 22: '22.21.0', 24: '24.12.0', 26: '26.15.0' },
};

function tmp(t) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'hm-714-')));
  t.after(() => rmTemp(dir));
  return dir;
}

const linux = (p, extra = {}) =>
  classifyNodeManager(p, { platform: 'linux', env: {}, homedir: '/home/u', realpathSync: null, cwd: null, ...extra });
const win = (p, extra = {}) =>
  classifyNodeManager(p, { platform: 'win32', env: {}, homedir: 'C:\\Users\\u', realpathSync: null, existsSync: () => false, cwd: null, ...extra });
const mac = (p, real = null, extra = {}) =>
  classifyNodeManager(p, { platform: 'darwin', env: {}, homedir: '/Users/u', realpathSync: () => real || p, cwd: null, ...extra });

// ── 1. Scoop root mismatch ───────────────────────────────────────────────────

test('#714: Scoop root mismatch stays guided when node is outside the effective SCOOP root', () => {
  const oldDefault = win('C:\\Users\\u\\scoop\\apps\\nodejs-lts\\current\\node.exe', { env: { SCOOP: 'D:\\scoop' } });
  const oldPlan = buildNodeUpgradePlan(oldDefault, { ltsMajor: 26, platform: 'win32' });
  assert.deepEqual([oldDefault.id, oldDefault.packageName, oldDefault.rootMismatch], ['scoop', 'nodejs-lts', true]);
  assert.equal(oldPlan.auto, false);
  assert.deepEqual(oldPlan.commands, ['scoop update nodejs-lts']);
  assert.match(oldPlan.notes[0], /SCOOP/);

  // Matching SCOOP root stays auto-fixable (both /scoop/ and custom root dir names).
  const active = win('D:\\scoop\\apps\\nodejs-lts\\current\\node.exe', { env: { SCOOP: 'D:\\scoop' } });
  assert.deepEqual([active.rootMismatch, buildNodeUpgradePlan(active, { ltsMajor: 26, platform: 'win32' }).auto], [undefined, true]);
  const custom = win('D:\\apps-root\\apps\\nodejs-lts\\current\\node.exe', { env: { SCOOP: 'D:\\apps-root' } });
  assert.deepEqual([custom.id, custom.packageName, custom.rootMismatch], ['scoop', 'nodejs-lts', undefined]);
  assert.equal(buildNodeUpgradePlan(custom, { ltsMajor: 26, platform: 'win32' }).auto, true);

  // Without SCOOP set, an install outside %USERPROFILE%\scoop (or with unknown home, or nested under backup/) is a mismatch.
  assert.equal(win('D:\\old\\scoop\\apps\\nodejs-lts\\current\\node.exe').rootMismatch, true);
  assert.equal(win('C:\\Users\\other\\scoop\\apps\\nodejs-lts\\current\\node.exe').rootMismatch, true);
  assert.equal(win('C:\\Users\\u\\scoop\\backup\\scoop\\apps\\nodejs-lts\\current\\node.exe').rootMismatch, true);
  assert.equal(win('C:\\Users\\u\\scoop\\apps\\nodejs-lts\\current\\node.exe', { homedir: null }).rootMismatch, true);

  // Global Scoop mismatch when SCOOP_GLOBAL points elsewhere.
  const globalMismatch = win('C:\\ProgramData\\scoop\\apps\\nodejs-lts\\current\\node.exe', { env: { SCOOP_GLOBAL: 'D:\\sg' } });
  const globalPlan = buildNodeUpgradePlan(globalMismatch, { ltsMajor: 26, platform: 'win32' });
  assert.deepEqual([globalMismatch.scope, globalMismatch.rootMismatch, globalPlan.auto], ['global', true, false]);
  assert.deepEqual(globalPlan.commands, ['scoop update nodejs-lts --global']);
  assert.match(globalPlan.notes[0], /SCOOP_GLOBAL/);

  // Non-LTS app under mismatched root stays guided and includes both mismatch and channel-switch notes.
  const nonLtsMismatch = win('D:\\old\\scoop\\apps\\nodejs\\current\\node.exe');
  const nonLtsPlan = buildNodeUpgradePlan(nonLtsMismatch, { ltsMajor: 26, platform: 'win32' });
  assert.equal(nonLtsPlan.auto, false);
  assert.match(nonLtsPlan.notes[0], /SCOOP/);
  assert.ok(nonLtsPlan.notes.some((n) => /does not track the LTS line/.test(n)));

  // Unresolved shim outside SCOOP also marks rootMismatch and stays guided.
  const shimMismatch = win('C:\\Users\\u\\scoop\\shims\\node.exe', { env: { SCOOP: 'D:\\scoop' } });
  assert.deepEqual([shimMismatch.id, shimMismatch.rootMismatch], ['scoop', true]);
  assert.match(buildNodeUpgradePlan(shimMismatch, { ltsMajor: 26, platform: 'win32' }).notes[0], /SCOOP/);

  // Doctor fixer treats a mismatched Scoop install as manual-guided.
  const rt = buildNodeRuntimeReport({
    nodeVersion: '22.11.0',
    execPath: 'C:\\Users\\u\\scoop\\apps\\nodejs-lts\\current\\node.exe',
    manager: oldDefault,
    lts: LTS,
    now: NOW,
    platform: 'win32',
  });
  const [item] = collectNodeRuntimeItems(rt);
  assert.equal(isItemAutoFixable(item), false);
});

// ── 2. Custom Homebrew prefix ────────────────────────────────────────────────

test('#714: custom Homebrew prefix is kept for guided display while preserving the auto-run allowlist', async () => {
  const customCurrent = mac('/srv/brew/bin/node', '/srv/brew/Cellar/node/26.15.0/bin/node');
  assert.deepEqual([customCurrent.id, customCurrent.packageName, customCurrent.brewPrefix], ['brew', 'node', '/srv/brew']);
  const switchPlan = buildNodeUpgradePlan(customCurrent, { ltsMajor: 26, platform: 'darwin' });
  assert.equal(switchPlan.auto, false);
  assert.deepEqual(switchPlan.commands, [
    '/srv/brew/bin/brew install node@26',
    '/srv/brew/bin/brew unlink node',
    '/srv/brew/bin/brew link --overwrite --force node@26',
  ]);
  assert.ok(switchPlan.notes.some((n) => n.includes('/srv/brew/opt/node/bin') && n.includes('/srv/brew/opt/node@26/bin')));

  // Versioned keg on old major under a custom prefix keeps its prefix in guided switch steps.
  const customOldKeg = linux('/srv/linuxbrew/opt/node@22/bin/node', {
    realpathSync: () => '/srv/linuxbrew/Cellar/node@22/22.21.0/bin/node',
  });
  const oldKegPlan = buildNodeUpgradePlan(customOldKeg, { ltsMajor: 26, platform: 'linux' });
  assert.deepEqual([customOldKeg.brewPrefix, oldKegPlan.auto], ['/srv/linuxbrew', false]);
  assert.equal(oldKegPlan.commands[0], '/srv/linuxbrew/bin/brew install node@26');
  assert.equal(oldKegPlan.commands[1], '/srv/linuxbrew/bin/brew unlink node@22');
  assert.equal(oldKegPlan.commands[2], '/srv/linuxbrew/bin/brew link --overwrite --force node@26');

  // Versioned keg already on LTS major under a custom prefix: names its brew, NEVER auto-runs.
  const customLtsKeg = mac('/srv/brew/opt/node@26/bin/node', '/srv/brew/Cellar/node@26/26.14.0/bin/node');
  const ltsKegPlan = buildNodeUpgradePlan(customLtsKeg, { ltsMajor: 26, platform: 'darwin' });
  assert.deepEqual([ltsKegPlan.auto, ltsKegPlan.steps, ltsKegPlan.commands], [false, [], ['/srv/brew/bin/brew upgrade node@26']]);
  assert.equal(validateNodeUpgradeSteps('brew', [{ cmd: '/srv/brew/bin/brew', args: ['upgrade', 'node@26'] }]).ok, false);

  // Trusted prefix still auto-upgrades node@<lts>.
  const trustedKeg = mac('/opt/homebrew/opt/node@26/bin/node', '/opt/homebrew/Cellar/node@26/26.14.0/bin/node');
  const trustedPlan = buildNodeUpgradePlan(trustedKeg, { ltsMajor: 26, platform: 'darwin' });
  assert.deepEqual([trustedPlan.auto, trustedPlan.commands], [true, ['/opt/homebrew/bin/brew upgrade node@26']]);

  // Spaces or shell metacharacters in custom prefix are single-quoted; dot-segments are rejected.
  const spaced = mac('/Users/u/my brew/bin/node', '/Users/u/my brew/Cellar/node@22/22.21.0/bin/node');
  const spacedPlan = buildNodeUpgradePlan(spaced, { ltsMajor: 26, platform: 'darwin' });
  assert.equal(spacedPlan.commands[0], "'/Users/u/my brew/bin/brew' install node@26");
  const dotdot = mac('/srv/../tmp/bin/node', '/srv/../tmp/Cellar/node@22/22.21.0/bin/node');
  assert.equal(dotdot.brewPrefix, undefined);

  // Custom prefix inside homeDir is redacted in Doctor reports and Tier 3 remediation steps.
  const homeBrew = mac('/Users/alice/homebrew/bin/node', '/Users/alice/homebrew/Cellar/node@22/22.21.0/bin/node', {
    homedir: '/Users/alice',
  });
  const rt = buildNodeRuntimeReport({
    nodeVersion: '22.21.0',
    execPath: '/Users/alice/homebrew/bin/node',
    manager: homeBrew,
    lts: LTS,
    now: NOW,
    platform: 'darwin',
  });
  const diag = runDoctorDiagnostics({
    harnesses: [],
    configFiles: [],
    pathEnv: '',
    pathExt: '',
    env: {},
    platform: 'darwin',
    homeDir: '/Users/alice',
    cwd: null,
    nodeRuntime: rt,
    pinnedSkillOverrides: [],
  });
  const md = buildDoctorReport({ homeDir: '/Users/alice', diagnostics: diag, harnesses: [] });
  assert.equal(md.includes('alice'), false);
  const plan = await planDoctorFix(diag.items.find((i) => i.kind === 'node-eol'), { homeDir: '/Users/alice' });
  assert.equal(plan.status, 'skipped');
  assert.equal(plan.remediationSteps.join('\n').includes('alice'), false);
  assert.ok(plan.remediationSteps.some((s) => s.includes('~/homebrew/bin/brew install node@26')));
});

// ── 3. Snap owning snap name check ───────────────────────────────────────────

test('#714: snap checks the owning snap name and ignores bundled runtimes in other snaps', () => {
  // Real node snap paths classify as snap.
  assert.deepEqual([linux('/snap/bin/node').id, linux('/snap/bin/node').packageName], ['snap', 'node']);
  assert.deepEqual(
    [linux('/snap/bin/node', { realpathSync: () => '/usr/bin/snap' }).id, linux('/snap/bin/node', { realpathSync: () => '/usr/bin/snap' }).packageName],
    ['snap', 'node']
  );
  assert.deepEqual([linux('/snap/node/8976/bin/node').id, linux('/snap/node/8976/bin/node').packageName], ['snap', 'node']);
  assert.deepEqual([linux('/snap/node/current/bin/node').id, linux('/snap/node/current/bin/node').packageName], ['snap', 'node']);
  assert.deepEqual(
    [linux('/var/lib/snapd/snap/node/8976/bin/node').id, linux('/var/lib/snapd/snap/node/8976/bin/node').packageName],
    ['snap', 'node']
  );

  // Bundled node inside another snap must NOT match the `snap` branch or suggest `sudo snap refresh node`.
  for (const bundled of [
    linux('/snap/other-app/42/bin/node'),
    linux('/snap/code/169/usr/share/code/resources/app/node'),
    linux('/var/lib/snapd/snap/other-app/42/bin/node'),
    linux('/snap/bin/other-app.node'),
    linux('/snap/bin/node', { realpathSync: () => '/snap/other-app/42/bin/node' }),
    linux('/usr/local/bin/node', { realpathSync: () => '/snap/other-app/42/bin/node' }),
  ]) {
    assert.equal(bundled.id, 'unknown');
    const plan = buildNodeUpgradePlan(bundled, { ltsMajor: 26, platform: 'linux' });
    assert.equal(plan.auto, false);
    assert.deepEqual(plan.commands, []);
    assert.equal(plan.commands.some((c) => /snap refresh node/.test(c)), false);
  }

  // Defense-in-depth: a synthetic non-node snap package never gets `sudo snap refresh node`.
  const synthetic = buildNodeUpgradePlan({ id: 'snap', packageName: 'other-app' }, { ltsMajor: 26, platform: 'linux' });
  assert.deepEqual([synthetic.auto, synthetic.commands], [false, []]);
  assert.match(synthetic.notes[0], /other-app/);
});

// ── 4. Nix upgrade guidance ──────────────────────────────────────────────────

test('#714: Nix guides updating the profile entry or configuration instead of `nix profile install`', () => {
  const nixStore = linux('/nix/store/abc-nodejs-22.11.0/bin/node');
  const nixProfile = linux('/home/u/.nix-profile/bin/node');
  assert.equal(nixStore.id, 'nix');
  assert.equal(nixProfile.id, 'nix');

  const plan = buildNodeUpgradePlan(nixStore, { ltsMajor: 26, platform: 'linux' });
  assert.equal(plan.auto, false);
  assert.deepEqual(plan.commands, []);
  assert.ok(plan.notes.some((n) => n.includes('nixpkgs#nodejs_26')));
  assert.ok(plan.notes.some((n) => /profile/i.test(n) && /flake|configuration/i.test(n)));
  assert.ok(plan.notes.some((n) => /nix profile list/.test(n)));

  // Offline / unknown LTS still gives actionable Nix guidance without placeholders.
  const offlinePlan = buildNodeUpgradePlan(nixStore, { ltsMajor: null, platform: 'linux' });
  assert.deepEqual([offlinePlan.auto, offlinePlan.commands], [false, []]);
  assert.ok(offlinePlan.notes.every((n) => !/[<>]/.test(n)));
  assert.ok(offlinePlan.notes.some((n) => /profile|flake|configuration/i.test(n)));
});

// ── 5. mise project pin ──────────────────────────────────────────────────────

test('#714: mise detects project pins (mise.toml, ancestor, idiomatic, env) and stays guided', (t) => {
  const miseNode = '/home/u/.local/share/mise/installs/node/20.19.0/bin/node';

  // Project mise.toml in cwd.
  const proj = tmp(t);
  fs.writeFileSync(path.join(proj, 'mise.toml'), '[tools]\nnode = "20.19.0"\n');
  const pinned = linux(miseNode, { cwd: proj });
  const pinnedPlan = buildNodeUpgradePlan(pinned, { ltsMajor: 26, platform: 'linux' });
  assert.deepEqual([pinned.id, pinned.localPin, pinnedPlan.auto], ['mise', 'mise.toml', false]);
  assert.deepEqual(pinnedPlan.commands, ['mise use node@lts']);
  assert.match(pinnedPlan.notes[0], /mise\.toml/);
  assert.match(pinnedPlan.notes[0], /mise use -g node@lts/);

  // Nested subdirectory finds ancestor ../mise.toml.
  const sub = path.join(proj, 'packages', 'app');
  fs.mkdirSync(sub, { recursive: true });
  const nested = linux(miseNode, { cwd: sub });
  const nestedPlan = buildNodeUpgradePlan(nested, { ltsMajor: 26, platform: 'linux' });
  assert.deepEqual([nested.localPin, nestedPlan.auto, nestedPlan.commands], ['../../mise.toml', false, []]);
  assert.match(nestedPlan.notes[0], /\.\.\/\.\.\/mise\.toml/);

  // Non-node mise.toml (other tools, commented out, or [env] section) is NOT a node pin -> stays auto.
  const nonNodeProj = tmp(t);
  fs.writeFileSync(path.join(nonNodeProj, 'mise.toml'), '[tools]\n# node = "20"\npython = "3.12"\n\n[env]\nnode = "not-a-tool"\n');
  const unpinned = linux(miseNode, { cwd: nonNodeProj });
  assert.equal(unpinned.localPin, undefined);
  assert.equal(buildNodeUpgradePlan(unpinned, { ltsMajor: 26, platform: 'linux' }).auto, true);

  // Global ~/.config/mise/config.toml is excluded so global-only installs stay auto.
  const fakeHome = tmp(t);
  const globalCfgDir = path.join(fakeHome, '.config', 'mise');
  const childWork = path.join(fakeHome, 'work');
  fs.mkdirSync(globalCfgDir, { recursive: true });
  fs.mkdirSync(childWork, { recursive: true });
  fs.writeFileSync(path.join(globalCfgDir, 'config.toml'), '[tools]\nnode = "20.19.0"\n');
  const globalOnly = linux(`${fakeHome}/.local/share/mise/installs/node/20.19.0/bin/node`, {
    homedir: fakeHome,
    cwd: childWork,
  });
  assert.deepEqual([globalOnly.rootMismatch, globalOnly.localPin], [undefined, undefined]);
  assert.equal(buildNodeUpgradePlan(globalOnly, { ltsMajor: 26, platform: 'linux' }).auto, true);

  // Alternative TOML formats: [tools.node], tools.node = "...", .tool-versions, .node-version, .nvmrc.
  const files = {
    '/repo-sub/.mise.toml': '[tools.node]\nversion = "20"\n',
    '/repo-dot/mise.toml': 'tools.node = "20"\n',
    '/repo-tv/.tool-versions': 'nodejs 20.19.0\n',
    '/repo-nv/.node-version': '20.19.0\n',
    '/repo-nvmrc/.nvmrc': 'v20.19.0\n',
  };
  const readFileSync = (p) => files[p.replace(/\\/g, '/')] ?? null;
  assert.equal(linux(miseNode, { cwd: '/repo-sub', readFileSync }).localPin, '.mise.toml');
  assert.equal(linux(miseNode, { cwd: '/repo-dot', readFileSync }).localPin, 'mise.toml');
  assert.equal(linux(miseNode, { cwd: '/repo-tv', readFileSync }).localPin, '.tool-versions');
  const nv = linux(miseNode, { cwd: '/repo-nv', readFileSync });
  assert.equal(nv.localPin, '.node-version');
  const nvPlan = buildNodeUpgradePlan(nv, { ltsMajor: 26, platform: 'linux' });
  assert.deepEqual([nvPlan.auto, nvPlan.commands], [false, []]);
  assert.match(nvPlan.notes[0], /\.node-version/);
  assert.equal(linux(miseNode, { cwd: '/repo-nvmrc', readFileSync }).localPin, '.nvmrc');
  assert.equal(linux(miseNode, { cwd: '/repo-nv', env: { MISE_IDIOMATIC_VERSION_FILE: '0' }, readFileSync }).localPin, undefined);

  // MISE_NODE_VERSION env var override stays guided.
  const envPin = linux(miseNode, { env: { MISE_NODE_VERSION: '20.19.0' } });
  const envPinPlan = buildNodeUpgradePlan(envPin, { ltsMajor: 26, platform: 'linux' });
  assert.deepEqual([envPin.localPin, envPinPlan.auto], ['MISE_NODE_VERSION', false]);
  assert.match(envPinPlan.notes[0], /MISE_NODE_VERSION/);

  // Windows CRLF mise.toml & global config exclusion.
  const winMise = 'C:\\Users\\u\\AppData\\Local\\mise\\installs\\node\\20.19.0\\node.exe';
  const winFiles = {
    'c:/users/u/proj/mise.toml': '[tools]\r\nnode = "20.19.0"\r\n',
    'c:/users/u/.config/mise/config.toml': '[tools]\r\nnode = "20.19.0"\r\n',
  };
  const winRead = (p) => winFiles[p.replace(/\\/g, '/').toLowerCase()] ?? null;
  assert.equal(win(winMise, { cwd: 'C:\\Users\\u\\proj', readFileSync: winRead }).localPin, 'mise.toml');
  assert.equal(win(winMise, { cwd: 'C:\\Users\\u\\clean-proj', readFileSync: winRead }).localPin, undefined);

  // Combined rootMismatch + localPin includes both notes.
  const both = linux(miseNode, { env: { MISE_DATA_DIR: '/data/mise' }, cwd: proj });
  const bothPlan = buildNodeUpgradePlan(both, { ltsMajor: 26, platform: 'linux' });
  assert.deepEqual([both.rootMismatch, both.localPin, bothPlan.auto], [true, 'mise.toml', false]);
  assert.ok(bothPlan.notes.some((n) => /MISE_DATA_DIR/.test(n)));
  assert.ok(bothPlan.notes.some((n) => /mise\.toml/.test(n)));

  // Symlinked mise.toml on real host FS is ignored by no-follow read.
  if (!IS_WIN) {
    const symProj = tmp(t);
    const target = path.join(symProj, 'real.toml');
    fs.writeFileSync(target, '[tools]\nnode = "20.19.0"\n');
    fs.symlinkSync(target, path.join(symProj, 'mise.toml'));
    assert.equal(linux(miseNode, { cwd: symProj }).localPin, undefined);
  }

  // detectNodeRuntimeSync forwards cwd so sync callers see the local pin too.
  const syncRt = detectNodeRuntimeSync({
    nodeVersion: '20.19.0',
    execPath: miseNode,
    platform: 'linux',
    env: {},
    homedir: '/home/u',
    realpathSync: null,
    cwd: proj,
    cacheDir: tmp(t),
    now: NOW,
  });
  assert.deepEqual([syncRt.manager.localPin, syncRt.upgrade.auto], ['mise.toml', false]);
});

// ── 6. Linux archive install ─────────────────────────────────────────────────

test('#714: Linux archive installs get archive extraction/symlink guidance instead of installer steps', () => {
  // Canonical extracted official tarballs classify as `tarball` (#722) and get archive/SHA-256/link guidance.
  for (const execPath of [
    '/opt/node-v20.19.0-linux-x64/bin/node',
    '/opt/nodejs/node-v20.19.0-linux-x64/bin/node',
    '/usr/local/lib/nodejs/node-v20.19.0-linux-x64/bin/node',
  ]) {
    const mgr = linux(execPath);
    assert.equal(mgr.id, 'tarball', execPath);
    const plan = buildNodeUpgradePlan(mgr, { ltsMajor: 26, ltsVersion: '26.15.0', platform: 'linux' });
    assert.deepEqual([plan.auto, plan.commands], [false, []], execPath);
    const joined = plan.notes.join(' ');
    assert.match(joined, /archive/i, execPath);
    assert.match(joined, /extract/i, execPath);
    assert.match(joined, /links/i, execPath);
    assert.doesNotMatch(joined, /download the LTS installer.*run it/i, execPath);
  }

  // Custom-named / unversioned Linux archive directories and /usr/local/bin/node get official archive guidance.
  for (const execPath of [
    '/opt/node/bin/node',
    '/opt/nodejs/current/bin/node',
    '/usr/local/lib/nodejs/current/bin/node',
    '/usr/local/bin/node',
  ]) {
    const mgr = linux(execPath);
    assert.deepEqual([mgr.id, mgr.installStyle], ['official', 'archive'], execPath);
    const plan = buildNodeUpgradePlan(mgr, { ltsMajor: 26, ltsVersion: '26.15.0', platform: 'linux' });
    assert.deepEqual([plan.auto, plan.commands], [false, []], execPath);
    const joined = plan.notes.join(' ');
    assert.match(joined, /archive/i, execPath);
    assert.match(joined, /extract/i, execPath);
    assert.match(joined, /replace .* or update its symlink/i, execPath);
    assert.doesNotMatch(joined, /download the LTS installer.*run it/i, execPath);
  }

  // macOS extracted tarball and custom /opt archive get archive guidance, while macOS /usr/local/bin/node keeps installer guidance.
  const macTarball = mac('/opt/node-v20.19.0-darwin-arm64/bin/node');
  assert.equal(macTarball.id, 'tarball');
  assert.match(buildNodeUpgradePlan(macTarball, { ltsMajor: 26, ltsVersion: '26.15.0', platform: 'darwin' }).notes.join(' '), /archive/i);
  const macArchive = mac('/opt/node-lts/bin/node');
  assert.deepEqual([macArchive.id, macArchive.installStyle], ['official', 'archive']);
  assert.match(buildNodeUpgradePlan(macArchive, { ltsMajor: 26, platform: 'darwin' }).notes.join(' '), /archive/i);
  const macPkg = mac('/usr/local/bin/node');
  assert.equal(macPkg.installStyle, undefined);
  assert.match(buildNodeUpgradePlan(macPkg, { ltsMajor: 26, platform: 'darwin' }).notes[0], /Download the LTS installer/);

  // Windows official MSI guides using the official installer without emitting a contradictory winget upgrade command (#1074).
  const winPlan = buildNodeUpgradePlan(win('C:\\Program Files\\nodejs\\node.exe'), { ltsMajor: 26, platform: 'win32' });
  assert.deepEqual(winPlan.commands, []);
  assert.ok(winPlan.notes.some((n) => /Download the LTS installer/.test(n)));
});
