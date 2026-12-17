import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  getWslWindowsHomeRoot,
  hasDistinctWorkspaceDir,
  isWslEnvironment,
  isWslWindowsHomeBoundary,
  isWslWindowsHomeDir,
  isWslWindowsHomeNonWorkspace,
  resolveWorkspaceCwd,
} from '../../src/wsl-workspace.js';
import { scanEcosystem } from '../../src/ecosystem.js';
import { scanSkills } from '../../src/ecosystem/skills.js';
import { scanHooksAndPlugins } from '../../src/ecosystem/hooks.js';
import { auditRulesBudget, scanRulesFiles } from '../../src/ecosystem/rules.js';
import { openCodeConfigPaths } from '../../src/ecosystem/lsp-wiring.js';
import { scanStatuslines } from '../../src/statusline/scan.js';
import {
  checkCacheAndLocks,
  checkConfigSecurity,
  checkInstructionAndRulesHygiene,
  runDoctorDiagnostics,
  validateConfigSyntax,
} from '../../src/doctor.js';
import { collectHookHygieneIssues } from '../../src/doctor/hooks.js';
import { collectSafeAncestors } from '../../src/doctor/instruction-files.js';

const POSIX = { skip: process.platform === 'win32' ? 'POSIX /mnt/<drive> filesystem fixtures' : false };
const tmpDirs = [];
const mkTmp = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-926-'));
  tmpDirs.push(dir);
  return dir;
};
after(() => {
  for (const dir of tmpDirs) fs.rmSync(dir, { recursive: true, force: true });
});

function writeFile(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, 'utf8');
}

function fakeStat({ dir = false, file = false, symlink = false } = {}) {
  return {
    isDirectory: () => dir,
    isFile: () => file,
    isSymbolicLink: () => symlink,
  };
}

/**
 * Mount a real temporary directory at a virtual POSIX prefix (e.g. `/mnt/c`) across `node:fs`
 * sync methods so full Doctor/ecosystem pipelines execute against real files without root.
 * Also records every raw path touched under `virtualPrefix`.
 */
function withVirtualMount(realMountBase, virtualPrefix, fn) {
  const realBase = fs.realpathSync(realMountBase);
  const normPrefix = virtualPrefix.replace(/\/+$/, '');
  const touched = [];
  const toReal = (p) => {
    if (typeof p !== 'string') return p;
    if (p === normPrefix || p.startsWith(`${normPrefix}/`)) {
      touched.push(p);
      return realBase + p.slice(normPrefix.length);
    }
    return p;
  };
  const toVirtual = (p) => {
    if (typeof p !== 'string') return p;
    if (p === realBase || p.startsWith(`${realBase}/`)) {
      return normPrefix + p.slice(realBase.length);
    }
    return p;
  };

  const syncPathFns = [
    'statSync',
    'lstatSync',
    'existsSync',
    'accessSync',
    'openSync',
    'opendirSync',
    'readdirSync',
    'readFileSync',
    'readlinkSync',
  ];
  const orig = Object.fromEntries(syncPathFns.map((k) => [k, fs[k]]));
  const origRealpath = fs.realpathSync;
  const origRealpathNative = fs.realpathSync.native;

  for (const k of syncPathFns) {
    fs[k] = Object.assign((p, ...rest) => orig[k](toReal(p), ...rest), orig[k]);
  }
  const wrappedRealpath = (p, ...rest) => toVirtual(origRealpath(toReal(p), ...rest));
  wrappedRealpath.native = (p, ...rest) => toVirtual(origRealpathNative(toReal(p), ...rest));
  fs.realpathSync = wrappedRealpath;

  try {
    return { result: fn(), touched };
  } finally {
    for (const k of syncPathFns) fs[k] = orig[k];
    fs.realpathSync = origRealpath;
  }
}

test('#926 pure classifiers: detect WSL Windows host home (/mnt/<drive>/Users/<name>) only inside WSL', () => {
  assert.equal(isWslEnvironment({ isWsl: true }), true);
  assert.equal(isWslEnvironment({ isWsl: false }), false);
  assert.equal(isWslEnvironment({ platform: 'win32' }), false);
  assert.equal(isWslEnvironment({ platform: 'darwin' }), false);
  assert.equal(isWslEnvironment({ platform: 'linux', env: { WSL_DISTRO_NAME: 'Ubuntu' } }), true);
  assert.equal(isWslEnvironment({ platform: 'linux', env: { WSL_INTEROP: '/run/WSL/1_interop' } }), true);

  assert.equal(getWslWindowsHomeRoot('/mnt/c/Users/example'), '/mnt/c/Users/example');
  assert.equal(getWslWindowsHomeRoot('/mnt/c/Users/example/src/myrepo'), '/mnt/c/Users/example');
  assert.equal(getWslWindowsHomeRoot('/mnt/D/users/Jane Smith/Desktop'), '/mnt/D/users/Jane Smith');
  assert.equal(getWslWindowsHomeRoot('/mnt/cc/Users/example'), null);
  assert.equal(getWslWindowsHomeRoot('/home/example'), null);
  assert.equal(getWslWindowsHomeRoot('C:\\Users\\example'), null);

  for (const p of [
    '/mnt/c/Users/example',
    '/mnt/c/Users/example/',
    '/mnt/D/users/alice',
    '/mnt/c/Users/Jane Smith',
    '/mnt/c/Users/example/.',
    '/mnt/c/Users/example/src/..',
  ]) {
    assert.equal(isWslWindowsHomeDir(p, { isWsl: true }), true, `${p} should match in WSL`);
    assert.equal(isWslWindowsHomeDir(p, { isWsl: false }), false, `${p} must not match outside WSL`);
    assert.equal(isWslWindowsHomeDir(p, { platform: 'darwin' }), false, `${p} must not match on macOS`);
    assert.equal(isWslWindowsHomeDir(p, { platform: 'win32' }), false, `${p} must not match on Windows`);
  }

  for (const p of [
    '/mnt/c/Users/example/src/myrepo',
    '/mnt/c/Users',
    '/mnt/c',
    '/mnt/cc/Users/example',
    '/mnt/c/Users/..',
    '/mnt/c/Users/.',
    '/home/example',
    '/mnt/d/work/repo',
    'C:\\Users\\example',
    '',
    null,
  ]) {
    assert.equal(isWslWindowsHomeDir(p, { isWsl: true }), false, `${String(p)} is not exact Windows host home`);
  }

  assert.equal(isWslWindowsHomeBoundary('/mnt/c/Users/example', { isWsl: true }), true);
  assert.equal(isWslWindowsHomeBoundary('/mnt/c/Users', { isWsl: true }), true);
  assert.equal(isWslWindowsHomeBoundary('/mnt/c', { isWsl: true }), true);
  assert.equal(isWslWindowsHomeBoundary('/mnt/c/Users/example/src/myrepo', { isWsl: true }), false);
  assert.equal(isWslWindowsHomeBoundary('/mnt/c/Users/example', { isWsl: false }), false);
});

test('#926 non-workspace guard: Windows host home vs real Git repo vs non-Git subdir vs native home', () => {
  const probed = [];
  const entries = new Map([
    ['/mnt/c/Users/example', fakeStat({ dir: true })],
    ['/mnt/c/Users/example/.git', fakeStat({ dir: true })], // even if C:\Users\example has .git
    ['/mnt/c/Users/example/Desktop', fakeStat({ dir: true })],
    ['/mnt/c/Users/example/src', fakeStat({ dir: true })],
    ['/mnt/c/Users/example/src/myrepo', fakeStat({ dir: true })],
    ['/mnt/c/Users/example/src/myrepo/.git', fakeStat({ dir: true })],
    ['/mnt/c/Users/example/src/myrepo/packages', fakeStat({ dir: true })],
    ['/mnt/c/Users/example/src/myrepo/packages/app', fakeStat({ dir: true })],
    ['/mnt/c/Users/example/src/wt-repo', fakeStat({ dir: true })],
    ['/mnt/c/Users/example/src/wt-repo/.git', fakeStat({ file: true })], // git worktree file
    ['/mnt/c/Users/example/src/symlink-git', fakeStat({ dir: true })],
    ['/mnt/c/Users/example/src/symlink-git/.git', fakeStat({ symlink: true })],
    ['/home/example', fakeStat({ dir: true })],
    ['/home/example/winhome', fakeStat({ symlink: true })],
    ['/home/example/src/native-proj', fakeStat({ dir: true })],
  ]);
  const lstatSync = (p) => {
    probed.push(p);
    const hit = entries.get(p);
    if (!hit) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    return hit;
  };
  const realpathSync = (p) => (p === '/home/example/winhome' ? '/mnt/c/Users/example' : p);
  const wsl = { isWsl: true, lstatSync, realpathSync };

  // 1. Exact Windows host home: skipped immediately with ZERO fs probes (even though .git exists there).
  assert.equal(isWslWindowsHomeNonWorkspace('/mnt/c/Users/example', wsl), true);
  assert.equal(resolveWorkspaceCwd('/mnt/c/Users/example', wsl), null);
  assert.equal(hasDistinctWorkspaceDir('/mnt/c/Users/example', '/home/example', wsl), false);
  assert.deepEqual(probed, [], 'exact Windows host home must short-circuit without drvfs I/O');

  // 2. Non-Git subdir under Windows host home: skipped (stops before /mnt/c/Users/example/.git).
  assert.equal(isWslWindowsHomeNonWorkspace('/mnt/c/Users/example/Desktop', wsl), true);
  assert.equal(resolveWorkspaceCwd('/mnt/c/Users/example/Desktop', wsl), null);
  assert.ok(!probed.includes('/mnt/c/Users/example/.git'), 'must never inspect Windows host home .git');

  // 3. Symlinked .git under Windows host home: rejected (untrusted symlink).
  assert.equal(isWslWindowsHomeNonWorkspace('/mnt/c/Users/example/src/symlink-git', wsl), true);

  // 4. Symlink from Linux home to Windows host home: detected via realpathSync.
  assert.equal(isWslWindowsHomeNonWorkspace('/home/example/winhome', wsl), true);
  assert.equal(hasDistinctWorkspaceDir('/home/example/winhome', '/home/example', wsl), false);

  // 5. Real Git repo (and nested subdir and worktree) under Windows host home: ALLOWED workspace!
  assert.equal(isWslWindowsHomeNonWorkspace('/mnt/c/Users/example/src/myrepo', wsl), false);
  assert.equal(resolveWorkspaceCwd('/mnt/c/Users/example/src/myrepo', wsl), '/mnt/c/Users/example/src/myrepo');
  assert.equal(hasDistinctWorkspaceDir('/mnt/c/Users/example/src/myrepo', '/home/example', wsl), true);
  assert.equal(isWslWindowsHomeNonWorkspace('/mnt/c/Users/example/src/myrepo/packages/app', wsl), false);
  assert.equal(isWslWindowsHomeNonWorkspace('/mnt/c/Users/example/src/wt-repo', wsl), false);

  // 6. Native Linux home & native Linux repo (even without .git): normal native behavior.
  assert.equal(isWslWindowsHomeNonWorkspace('/home/example', wsl), false);
  assert.equal(hasDistinctWorkspaceDir('/home/example', '/home/example', wsl), false);
  assert.equal(hasDistinctWorkspaceDir('/home/example/src/native-proj', '/home/example', wsl), true);

  // 7. Non-Users drive path on WSL: allowed workspace.
  assert.equal(isWslWindowsHomeNonWorkspace('/mnt/d/work/repo', wsl), false);

  // 8. Outside WSL (`isWsl: false`): /mnt/c/Users/example is not treated as a WSL Windows host home.
  assert.equal(isWslWindowsHomeNonWorkspace('/mnt/c/Users/example', { isWsl: false, lstatSync }), false);
  assert.equal(resolveWorkspaceCwd('/mnt/c/Users/example', { isWsl: false, lstatSync }), '/mnt/c/Users/example');
});

test('#926 end-to-end WSL Doctor + Ecosystem: /mnt/c/Users/example vs real repo /mnt/c/Users/example/src/myrepo vs native /home/example', POSIX, () => {
  const root = mkTmp();
  const linuxHome = path.join(root, 'home', 'example');
  const mntRoot = path.join(root, 'mnt');
  const winHomeReal = path.join(mntRoot, 'c', 'Users', 'example');
  const winDesktopReal = path.join(winHomeReal, 'Desktop');
  const realRepoReal = path.join(winHomeReal, 'src', 'myrepo');

  const sharedParagraph =
    'Always verify every cross-platform path guard with focused unit and integration tests before shipping any release candidate.';
  const skillBody = '---\nname: shared-skill\ndescription: Test skill\n---\n\n# Shared Skill\n\nBody.\n';
  const overrideSkillLinux = '---\nname: custom-skill\ndescription: Linux copy\n---\n\n# Custom Skill\n\nLinux version.\n';
  const overrideSkillWin = '---\nname: custom-skill\ndescription: Windows copy\n---\n\n# Custom Skill\n\nWindows version.\n';

  // Linux home (~/) fixtures
  writeFile(
    path.join(linuxHome, '.claude', 'settings.json'),
    JSON.stringify({ hooks: { SessionStart: [{ hooks: [{ type: 'command', command: 'echo ok' }] }] } }, null, 2)
  );
  writeFile(path.join(linuxHome, '.claude', 'CLAUDE.md'), `# Linux Global Rules\n\n${sharedParagraph}\n`);
  writeFile(path.join(linuxHome, '.agents', 'skills', 'shared-skill', 'SKILL.md'), skillBody);
  writeFile(path.join(linuxHome, '.agents', 'skills', 'custom-skill', 'SKILL.md'), overrideSkillLinux);

  // Windows host home (/mnt/c/Users/example) fixtures — reproduces every #926 false finding!
  writeFile(
    path.join(winHomeReal, '.claude', 'settings.json'),
    JSON.stringify(
      {
        permissions: { allow: ['Bash(*)'] },
        hooks: {
          SessionStart: [
            {
              hooks: [
                {
                  type: 'command',
                  command: 'powershell -NoProfile -ExecutionPolicy Bypass -File C:\\Users\\example\\herdr-agent-state.ps1',
                },
              ],
            },
          ],
        },
        statusLine: { command: 'powershell -NoProfile -Command echo hi' },
      },
      null,
      2
    )
  );
  writeFile(path.join(winHomeReal, '.claude', 'CLAUDE.md'), `# Windows Host Rules\n\n${sharedParagraph}\n`);
  writeFile(path.join(winHomeReal, '.agents', 'skills', 'shared-skill', 'SKILL.md'), skillBody);
  writeFile(path.join(winHomeReal, '.agents', 'skills', 'custom-skill', 'SKILL.md'), overrideSkillWin);
  writeFile(path.join(winHomeReal, '.codex', 'config.toml'), 'approval_policy = "never"\n');
  writeFile(path.join(winHomeReal, '.cursorrules'), 'legacy windows cursorrules\n');
  writeFile(path.join(winHomeReal, 'opencode.json'), JSON.stringify({ lsp: { custom: { command: ['missing-win-lsp'] } } }));
  fs.mkdirSync(winDesktopReal, { recursive: true });
  writeFile(path.join(winDesktopReal, '.claude', 'settings.json'), JSON.stringify({ permissions: { allow: ['Bash(*)'] } }));

  // Real Git repo under Windows host home (/mnt/c/Users/example/src/myrepo)
  fs.mkdirSync(path.join(realRepoReal, '.git'), { recursive: true });
  writeFile(
    path.join(realRepoReal, '.claude', 'settings.json'),
    JSON.stringify({
      hooks: {
        PreToolUse: [{ hooks: [{ type: 'command', command: 'missing-repo-only-hook-cmd --check' }] }],
      },
    })
  );
  writeFile(path.join(realRepoReal, '.agents', 'skills', 'shared-skill', 'SKILL.md'), skillBody);
  writeFile(path.join(realRepoReal, 'AGENTS.md'), '# Repo Agents\n');
  writeFile(path.join(realRepoReal, 'CLAUDE.md'), '# Repo Claude without import\n');

  const baseOpts = {
    homeDir: linuxHome,
    platform: 'linux',
    env: { PATH: '/usr/bin:/bin', HOME: linuxHome },
    pathEnv: '/usr/bin:/bin',
  };

  // Baseline: native Linux home (`cd ~`)
  const nativeHomeEco = scanEcosystem({ ...baseOpts, cwd: linuxHome, isWsl: true });
  const nativeHomeDiag = runDoctorDiagnostics({
    ...baseOpts,
    cwd: linuxHome,
    isWsl: true,
    ecosystem: nativeHomeEco,
    pinnedSkillOverrides: {},
  });

  // Case A: WSL with cwd = /mnt/c/Users/example -> ZERO Windows host home findings and ZERO /mnt touches!
  const { result: caseA, touched: touchedA } = withVirtualMount(mntRoot, '/mnt', () => {
    const eco = scanEcosystem({ ...baseOpts, cwd: '/mnt/c/Users/example', isWsl: true });
    const diag = runDoctorDiagnostics({
      ...baseOpts,
      cwd: '/mnt/c/Users/example',
      isWsl: true,
      ecosystem: eco,
      pinnedSkillOverrides: {},
    });
    return { eco, diag };
  });

  assert.deepEqual(touchedA, [], 'WSL Doctor/ecosystem at /mnt/c/Users/example must not stat or read /mnt/c');
  assert.equal(
    caseA.eco.hooks.some((h) => h.scope === 'Workspace' || String(h.path || '').startsWith('/mnt/c/')),
    false,
    'must not scan Windows host .claude/settings.json hooks as Workspace'
  );
  assert.equal(
    caseA.eco.skills.some((sk) => sk.scopes.some((s) => s.startsWith('Workspace'))),
    false,
    'must not scan Windows host .agents/skills as Workspace'
  );
  assert.equal(
    caseA.eco.rules.some((r) => String(r.path || '').startsWith('/mnt/c/')),
    false,
    'must not scan Windows host rules as Workspace'
  );
  assert.equal(
    caseA.eco.statuslines.some((s) => s.scope === 'Workspace' || String(s.path || '').startsWith('/mnt/c/')),
    false,
    'must not scan Windows host statuslines as Workspace'
  );
  assert.equal(
    caseA.diag.items.some((it) => it.kind === 'hook-broken'),
    false,
    'Windows powershell hook must never be flagged as Linux Workspace hook-broken error'
  );
  assert.equal(
    caseA.diag.items.some((it) => it.kind === 'skill-duplicate' || it.kind === 'skill-override'),
    false,
    'Windows ~/.agents/skills must never be flagged as Workspace skill-dup or skill-override'
  );
  assert.equal(
    caseA.diag.items.some((it) => String(it.path || '').startsWith('/mnt/c/')),
    false,
    'no Doctor finding may originate from /mnt/c/Users/example'
  );
  assert.deepEqual(
    caseA.diag.items.map((it) => it.key),
    nativeHomeDiag.items.map((it) => it.key),
    'WSL cwd=/mnt/c/Users/example should produce the exact same findings as cd ~'
  );

  // Case B: WSL with cwd = /mnt/c/Users/example/Desktop (non-Git subdir under Windows home) -> skipped!
  const { result: caseB } = withVirtualMount(mntRoot, '/mnt', () => {
    const eco = scanEcosystem({ ...baseOpts, cwd: '/mnt/c/Users/example/Desktop', isWsl: true });
    const diag = runDoctorDiagnostics({
      ...baseOpts,
      cwd: '/mnt/c/Users/example/Desktop',
      isWsl: true,
      ecosystem: eco,
      pinnedSkillOverrides: {},
    });
    return { eco, diag };
  });
  assert.equal(
    caseB.diag.items.some((it) => String(it.path || '').startsWith('/mnt/c/')),
    false,
    'non-Git subdir under /mnt/c/Users/example must not be scanned as a Linux workspace'
  );

  // Case C: WSL with cwd = /mnt/c/Users/example/src/myrepo (real Git repo!) -> scanned as Workspace,
  // while ancestor walks stop BEFORE /mnt/c/Users/example so Windows host configs never bleed in!
  const { result: caseC } = withVirtualMount(mntRoot, '/mnt', () => {
    const eco = scanEcosystem({ ...baseOpts, cwd: '/mnt/c/Users/example/src/myrepo', isWsl: true });
    const diag = runDoctorDiagnostics({
      ...baseOpts,
      cwd: '/mnt/c/Users/example/src/myrepo',
      isWsl: true,
      ecosystem: eco,
      pinnedSkillOverrides: {},
    });
    const ancestors = collectSafeAncestors('/mnt/c/Users/example/src/myrepo', linuxHome, { isWsl: true });
    const budget = auditRulesBudget({ homeDir: linuxHome, cwd: '/mnt/c/Users/example/src/myrepo', isWsl: true });
    return { eco, diag, ancestors, budget };
  });
  assert.ok(
    caseC.diag.items.some((it) => it.kind === 'hook-broken' && String(it.path || '').includes('src/myrepo/.claude/settings.json')),
    'real Git repo /mnt/c/Users/example/src/myrepo must still report its own broken Workspace hook'
  );
  assert.ok(
    caseC.diag.items.some((it) => it.kind === 'skill-duplicate' && it.skill?.name === 'shared-skill'),
    'real Git repo /mnt/c/Users/example/src/myrepo must still detect Workspace skill duplicates'
  );
  assert.ok(
    caseC.diag.items.some((it) => it.kind === 'instruction-shadowing'),
    'real Git repo /mnt/c/Users/example/src/myrepo must still run workspace instruction checks'
  );
  assert.equal(
    caseC.ancestors.includes('/mnt/c/Users/example'),
    false,
    'ancestor walk from /mnt/c/Users/example/src/myrepo must stop before /mnt/c/Users/example'
  );
  assert.equal(
    caseC.budget.harnesses.some((h) => h.files.some((f) => f.path === '/mnt/c/Users/example/.claude/CLAUDE.md')),
    false,
    'rules budget for real repo must not bleed Windows host /mnt/c/Users/example/.claude/CLAUDE.md'
  );
  assert.equal(
    caseC.diag.items.some((it) => it.path === '/mnt/c/Users/example/.claude/settings.json'),
    false,
    'real repo scan must never bleed Windows host home settings'
  );

  // Case D: Outside WSL (`isWsl: false`), /mnt/c/Users/example is treated as an ordinary Linux path.
  const { result: caseD } = withVirtualMount(mntRoot, '/mnt', () => {
    const eco = scanEcosystem({ ...baseOpts, cwd: '/mnt/c/Users/example', isWsl: false });
    const diag = runDoctorDiagnostics({
      ...baseOpts,
      cwd: '/mnt/c/Users/example',
      isWsl: false,
      ecosystem: eco,
      pinnedSkillOverrides: {},
    });
    return { eco, diag };
  });
  assert.ok(
    caseD.diag.items.some((it) => it.kind === 'hook-broken' && it.path === '/mnt/c/Users/example/.claude/settings.json'),
    'outside WSL (isWsl: false), /mnt/c/Users/example is an ordinary directory and is not skipped'
  );
  assert.ok(
    caseD.diag.items.some((it) => it.kind === 'skill-duplicate' && it.skill?.name === 'shared-skill'),
    'fixture reproduces skill-duplicate when guard is off'
  );
  assert.ok(
    caseD.diag.items.some((it) => it.kind === 'skill-override' && it.skill?.name === 'custom-skill'),
    'fixture reproduces skill-override when guard is off'
  );
  assert.ok(
    caseD.diag.items.some((it) => it.key.startsWith('instruction-hygiene:duplicate-paragraph:')),
    'fixture reproduces duplicate-paragraph when guard is off'
  );
});

test('#926 direct submodule callers honor WSL Windows host home guard individually', POSIX, () => {
  const root = mkTmp();
  const linuxHome = path.join(root, 'home', 'example');
  const mntRoot = path.join(root, 'mnt');
  const winHomeReal = path.join(mntRoot, 'c', 'Users', 'example');

  fs.mkdirSync(linuxHome, { recursive: true });
  writeFile(path.join(winHomeReal, '.claude', 'settings.json'), '{ invalid json');
  writeFile(path.join(winHomeReal, '.codex', 'config.toml'), 'approval_policy = "never"\n');
  writeFile(path.join(winHomeReal, '.agents', 'skills', 's1', 'SKILL.md'), '---\nname: s1\ndescription: d\n---\nbody\n');
  writeFile(path.join(winHomeReal, 'AGENTS.md'), '# Windows Home Agents\n');
  writeFile(path.join(winHomeReal, 'opencode.json'), JSON.stringify({ lsp: { py: { command: ['pyright'] } } }));

  const wslOpts = { homeDir: linuxHome, cwd: '/mnt/c/Users/example', isWsl: true, platform: 'linux', env: { PATH: '/usr/bin' } };

  const { touched } = withVirtualMount(mntRoot, '/mnt', () => {
    assert.deepEqual(validateConfigSyntax(wslOpts), []);
    assert.deepEqual(checkConfigSecurity(wslOpts).items, []);
    assert.deepEqual(collectHookHygieneIssues({}, wslOpts).items, []);
    assert.deepEqual(checkInstructionAndRulesHygiene(wslOpts).items, []);
    assert.deepEqual(checkCacheAndLocks([], wslOpts).items, []);
    assert.deepEqual(scanSkills(wslOpts), []);
    assert.deepEqual(scanHooksAndPlugins(wslOpts), []);
    assert.deepEqual(scanRulesFiles(wslOpts), []);
    assert.equal(auditRulesBudget(wslOpts).harnesses.length, 0);
    assert.equal(
      scanStatuslines(wslOpts).some((s) => s.scope === 'Workspace'),
      false
    );
    assert.deepEqual(openCodeConfigPaths(wslOpts), []);
  });

  assert.deepEqual(touched, [], 'no direct Doctor or ecosystem submodule should touch /mnt/c/Users/example in WSL');
});
