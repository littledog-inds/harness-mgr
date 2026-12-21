// #1193: Classify Hermes-bundled Node.js on Windows and POSIX, and provide clear Doctor upgrade guidance.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  NODE_MANAGERS,
  buildNodeRuntimeReport,
  buildNodeUpgradePlan,
  classifyNodeManager,
  formatNodeRuntimeSummary,
  resolveNodeRuntime,
} from '../../src/node-runtime.js';
import { collectNodeRuntimeItems } from '../../src/doctor/node-runtime.js';
import { validateNodeUpgradeSteps } from '../../src/doctor-fix-node.js';
import { isItemAutoFixable, planDoctorFix } from '../../src/doctor-fixers.js';
import { attachCachedNodeUtility, classifyNodeUtilitySource, nodeManagerToUtilitySource } from '../../src/node-utility.js';

const NOW = Date.parse('2026-12-17T12:00:00Z');
const LTS = {
  status: 'cached',
  fetchedAt: '2026-12-17T00:00:00.000Z',
  activeLts: { version: '26.15.0', major: 26, codename: 'Lithium', date: '2026-12-07' },
  latestByMajor: { 20: '20.19.6', 22: '22.23.2', 24: '24.12.0', 26: '26.15.0' },
};

const win = (p, extra = {}) =>
  classifyNodeManager(p, {
    platform: 'win32',
    env: {},
    homedir: 'C:\\Users\\alice',
    realpathSync: null,
    existsSync: () => false,
    cwd: null,
    ...extra,
  });

const posix = (platform, p, extra = {}) =>
  classifyNodeManager(p, {
    platform,
    env: {},
    homedir: '/home/alice',
    realpathSync: null,
    existsSync: () => false,
    cwd: null,
    ...extra,
  });

function assertHermesManager(mgr) {
  assert.deepEqual(mgr, {
    id: 'hermes',
    label: 'Hermes bundled',
    kind: 'bundled',
    perVersionPrefix: false,
    packageName: null,
  });
}

test('#1193: classifies Hermes-bundled Node.js on Windows across default, env, extended, and fallback paths', () => {
  assert.equal(NODE_MANAGERS.hermes.kind, 'bundled');
  assert.equal(NODE_MANAGERS.hermes.label, 'Hermes bundled');
  assert.equal(NODE_MANAGERS.hermes.perVersionPrefix, false);

  // Default %LOCALAPPDATA%\hermes\node\node.exe derived from homedir
  assertHermesManager(win('C:\\Users\\alice\\AppData\\Local\\hermes\\node\\node.exe'));

  // Mixed case and extended \\?\ drive prefix
  assertHermesManager(win('\\\\?\\C:\\Users\\Alice\\AppData\\Local\\Hermes\\Node\\Node.exe'));

  // Explicit env.LOCALAPPDATA and opts.localAppDataDir
  assertHermesManager(
    win('D:\\LocalData\\hermes\\node\\node.exe', {
      env: { LOCALAPPDATA: 'D:\\LocalData' },
    })
  );
  assertHermesManager(
    win('E:\\CustomLocal\\hermes\\node\\node.exe', {
      localAppDataDir: 'E:\\CustomLocal',
    })
  );

  // %USERPROFILE%\.hermes\node\node.exe and custom HERMES_HOME
  assertHermesManager(win('C:\\Users\\alice\\.hermes\\node\\node.exe'));
  assertHermesManager(
    win('D:\\tools\\hermes\\node\\node.exe', {
      env: { HERMES_HOME: 'D:\\tools\\hermes' },
    })
  );

  // Fallback when homedir is null and env is empty
  assertHermesManager(
    win('C:\\Users\\u\\AppData\\Local\\hermes\\node\\node.exe', {
      homedir: null,
      env: {},
    })
  );
});

test('#1193: classifies Hermes-bundled Node.js on Linux, macOS, and WSL paths', () => {
  for (const platform of ['linux', 'darwin']) {
    const home = platform === 'darwin' ? '/Users/alice' : '/home/alice';
    assertHermesManager(posix(platform, `${home}/.local/share/hermes/node/bin/node`, { homedir: home }));
    assertHermesManager(posix(platform, `${home}/.hermes/node/bin/node`, { homedir: home }));

    // Custom XDG_DATA_HOME still recognizes both XDG and fallback ~/.local/share/hermes/node
    assertHermesManager(
      posix(platform, '/srv/xdg/hermes/node/bin/node', {
        homedir: home,
        env: { XDG_DATA_HOME: '/srv/xdg' },
      })
    );
    assertHermesManager(
      posix(platform, `${home}/.local/share/hermes/node/bin/node`, {
        homedir: home,
        env: { XDG_DATA_HOME: '/srv/xdg' },
      })
    );

    // Custom HERMES_HOME
    assertHermesManager(
      posix(platform, '/opt/custom-hermes/node/bin/node', {
        homedir: home,
        env: { HERMES_HOME: '/opt/custom-hermes' },
      })
    );

    // Unknown homedir fallback
    assertHermesManager(
      posix(platform, `${home}/.local/share/hermes/node/bin/node`, {
        homedir: null,
        env: {},
      })
    );
    assertHermesManager(
      posix(platform, `${home}/.hermes/node/bin/node`, {
        homedir: null,
        env: {},
      })
    );
  }

  // Tarball-named subdir inside Hermes node root stays `hermes`, not `tarball`
  assertHermesManager(
    posix('linux', '/home/alice/.local/share/hermes/node/node-v22.23.2-linux-x64/bin/node')
  );
});

test('#1193: respects symlink targets and rejects collisions, traversal, unsafe env roots, and wrong-OS paths', () => {
  // Symlink outside Hermes pointing into Hermes -> hermes
  assertHermesManager(
    posix('linux', '/home/alice/.local/bin/node', {
      realpathSync: () => '/home/alice/.local/share/hermes/node/bin/node',
    })
  );
  assertHermesManager(
    win('C:\\Users\\alice\\bin\\node.exe', {
      realpathSync: () => 'C:\\Users\\alice\\AppData\\Local\\hermes\\node\\node.exe',
    })
  );

  // Symlink inside Hermes pointing out to Homebrew Cellar -> brew, not hermes
  const brewFromHermes = posix('darwin', '/Users/alice/.hermes/node/bin/node', {
    homedir: '/Users/alice',
    realpathSync: () => '/opt/homebrew/Cellar/node/24.12.0/bin/node',
  });
  assert.equal(brewFromHermes.id, 'brew');
  assert.equal(brewFromHermes.packageName, 'node');

  // Sibling prefix collisions must remain unknown
  for (const p of [
    '/home/alice/.local/share/hermes-extra/node/bin/node',
    '/home/alice/.local/share/hermes/node-extra/bin/node',
    '/home/alice/.hermes-backup/node/bin/node',
    '/home/alice/projects/hermes/node/bin/node',
  ]) {
    assert.equal(posix('linux', p).id, 'unknown', p);
  }
  for (const p of [
    'C:\\Users\\alice\\AppData\\Local\\hermes-extra\\node\\node.exe',
    'C:\\Users\\alice\\AppData\\Local\\hermes\\node-extra\\node.exe',
    'C:\\Users\\alice\\.hermes-backup\\node\\node.exe',
  ]) {
    assert.equal(win(p).id, 'unknown', p);
  }

  // Path traversal out of Hermes directory must remain unknown
  assert.equal(posix('linux', '/home/alice/.local/share/hermes/node/../../other/bin/node').id, 'unknown');
  assert.equal(win('C:\\Users\\alice\\AppData\\Local\\hermes\\node\\..\\..\\other\\node.exe').id, 'unknown');

  // Unsafe HERMES_HOME roots (root dir, drive root, relative path, UNC path) are ignored
  assert.equal(posix('linux', '/opt/custom/node/bin/node', { env: { HERMES_HOME: '/' } }).id, 'unknown');
  assert.equal(posix('linux', '/home/alice/hermes/node/bin/node', { env: { HERMES_HOME: 'hermes' } }).id, 'unknown');
  assert.equal(win('C:\\node\\node.exe', { env: { HERMES_HOME: 'C:\\' } }).id, 'unknown');
  assert.equal(win('\\\\server\\share\\hermes\\node\\node.exe', { env: { HERMES_HOME: '\\\\server\\share\\hermes' } }).id, 'unknown');

  // Cross-platform isolation
  assert.equal(posix('linux', 'C:\\Users\\alice\\AppData\\Local\\hermes\\node\\node.exe').id, 'unknown');
  assert.equal(posix('linux', 'C:/Users/alice/.hermes/node/node.exe').id, 'unknown');
  assert.equal(win('/home/alice/.local/share/hermes/node/bin/node').id, 'unknown');
  assert.equal(win('/home/alice/.hermes/node/bin/node').id, 'unknown');
});

test('#1193: buildNodeUpgradePlan provides clear per-platform Hermes guidance without unknown wording', () => {
  const winPlan = buildNodeUpgradePlan(NODE_MANAGERS.hermes ? { id: 'hermes' } : { id: 'unknown' }, {
    ltsMajor: 26,
    ltsVersion: '26.15.0',
    platform: 'win32',
  });
  assert.equal(winPlan.managerId, 'hermes');
  assert.equal(winPlan.auto, false);
  assert.deepEqual(winPlan.steps, []);
  assert.deepEqual(winPlan.commands, []);
  assert.match(winPlan.notes[0], /bundled by Hermes Agent/i);
  assert.match(winPlan.notes[0], /Active LTS/);
  assert.match(winPlan.notes[0], /WinGet|Scoop/);
  assert.match(winPlan.notes[0], /hermes update/);
  assert.doesNotMatch(winPlan.notes.join(' '), /could not tell which tool installed/i);

  const macPlan = buildNodeUpgradePlan({ id: 'hermes' }, { ltsMajor: 26, platform: 'darwin' });
  assert.equal(macPlan.auto, false);
  assert.match(macPlan.notes[0], /Homebrew|brew install node@26/);
  assert.match(macPlan.notes[0], /hermes update/);

  const linuxPlan = buildNodeUpgradePlan({ id: 'hermes' }, { ltsMajor: 26, platform: 'linux' });
  assert.equal(linuxPlan.auto, false);
  assert.match(linuxPlan.notes[0], /platform package manager/i);
  assert.match(linuxPlan.notes[0], /hermes update/);

  const offlinePlan = buildNodeUpgradePlan({ id: 'hermes' }, { ltsMajor: null, platform: 'darwin' });
  assert.equal(offlinePlan.auto, false);
  assert.match(offlinePlan.notes[0], /Active LTS Node\.js/);
  assert.match(offlinePlan.notes[0], /Homebrew/);
});

test('#1193: Doctor node-eol and node-outdated items, fixer, summary, WinGet skip, and utility source behave cleanly', async () => {
  const winPath = 'C:\\Users\\alice\\AppData\\Local\\hermes\\node\\node.exe';
  const winMgr = win(winPath);
  const eolReport = buildNodeRuntimeReport({
    nodeVersion: '22.23.2',
    execPath: winPath,
    manager: winMgr,
    lts: LTS,
    now: NOW,
    platform: 'win32',
  });
  const [eolItem] = collectNodeRuntimeItems(eolReport);
  assert.equal(eolItem.kind, 'node-eol');
  assert.equal(eolItem.subtitle, 'Hermes bundled');
  assert.match(eolItem.detail, /bundled by Hermes Agent/i);
  assert.match(eolItem.detail, /Active LTS/);
  assert.doesNotMatch(eolItem.detail, /could not tell which tool installed/i);
  assert.equal(eolItem.nodeRuntime.reinstall, null);
  assert.equal(isItemAutoFixable(eolItem), false);
  assert.equal(validateNodeUpgradeSteps('hermes', [{ cmd: 'hermes', args: ['update'] }]).ok, false);

  const eolFix = await planDoctorFix(eolItem);
  assert.equal(eolFix.status, 'skipped');
  assert.equal(eolFix.fixTier, 'manual-guided');
  assert.match(eolFix.reason, /bundled by Hermes Agent/i);
  assert.ok(eolFix.remediationSteps.some((s) => /bundled by Hermes Agent/i.test(s)));
  assert.ok(eolFix.remediationSteps.some((s) => /Active LTS/.test(s)));

  // A supported Node release behind the latest Active LTS version.
  const posixPath = '/home/alice/.local/share/hermes/node/bin/node';
  const outdatedReport = buildNodeRuntimeReport({
    nodeVersion: '26.14.0',
    execPath: posixPath,
    manager: posix('linux', posixPath),
    lts: LTS,
    now: NOW,
    platform: 'linux',
  });
  const [outdatedItem] = collectNodeRuntimeItems(outdatedReport);
  assert.equal(outdatedItem.kind, 'node-outdated');
  assert.equal(outdatedItem.subtitle, 'Hermes bundled');
  assert.match(outdatedItem.detail, /bundled by Hermes Agent/i);
  assert.doesNotMatch(outdatedItem.detail, /could not tell which tool installed/i);
  assert.equal(isItemAutoFixable(outdatedItem), false);

  const outdatedFix = await planDoctorFix(outdatedItem);
  assert.equal(outdatedFix.status, 'skipped');
  assert.equal(outdatedFix.fixTier, 'manual-guided');

  // Summary includes Hermes bundled label
  assert.match(formatNodeRuntimeSummary(eolReport), /v22\.23\.2 · Hermes bundled/);

  // resolveNodeRuntime skips WinGet probe on Windows Hermes-bundled Node.js
  let runCaptureCalls = 0;
  const resolved = await resolveNodeRuntime({
    platform: 'win32',
    execPath: winPath,
    nodeVersion: '22.23.2',
    env: {},
    homedir: 'C:\\Users\\alice',
    realpathSync: null,
    existsSync: () => false,
    ltsInfo: LTS,
    now: NOW,
    runCapture: async () => {
      runCaptureCalls++;
      return { status: 0, stdout: '', stderr: '' };
    },
  });
  assert.equal(runCaptureCalls, 0);
  assert.equal(resolved.manager.id, 'hermes');
  assert.equal(resolved.manager.kind, 'bundled');

  // Utility source mapping consistency
  assert.equal(nodeManagerToUtilitySource('hermes'), 'bundled (Hermes)');
  assert.equal(nodeManagerToUtilitySource({ id: 'hermes' }), 'bundled (Hermes)');
  assert.equal(
    classifyNodeUtilitySource(winPath, {
      platform: 'win32',
      env: {},
      homeDir: 'C:\\Users\\alice',
      realpathSync: null,
      existsSync: () => false,
    }),
    'bundled (Hermes)'
  );
  assert.equal(
    classifyNodeUtilitySource(posixPath, {
      platform: 'linux',
      env: {},
      homeDir: '/home/alice',
      realpathSync: null,
      existsSync: () => false,
    }),
    'bundled (Hermes)'
  );

  // Runtime-derived `bundled (Hermes)` source resets when HERMES_HOME is removed at an unchanged path
  const customRow = {
    activePath: '/opt/tools/node/bin/node',
    version: '22.23.2',
    source: 'PATH',
    inPath: true,
  };
  attachCachedNodeUtility(customRow, {
    platform: 'linux',
    env: { HERMES_HOME: '/opt/tools' },
    homeDir: '/home/alice',
    realpathSync: null,
    existsSync: () => false,
    cwd: null,
  });
  assert.equal(customRow.source, 'bundled (Hermes)');
  assert.equal(customRow.nodeRuntime.managerId, 'hermes');
  attachCachedNodeUtility(customRow, {
    platform: 'linux',
    env: {},
    homeDir: '/home/alice',
    realpathSync: null,
    existsSync: () => false,
    cwd: null,
  });
  assert.equal(customRow.nodeRuntime.managerId, 'unknown');
  assert.equal(customRow.source, 'PATH');
});
