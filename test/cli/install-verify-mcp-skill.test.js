// Post-install verification for MCP server commands and skill folders (#698).

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { rmTemp } from '../helpers/rm-temp.js';

const IS_WIN = process.platform === 'win32';

const ISOLATED = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-698-cfg-'));
process.env.HM_CONFIG_DIR = path.join(ISOLATED, 'config');
process.env.HM_CACHE_DIR = path.join(ISOLATED, 'cache');
process.env.HM_NO_DEPRECATION = '1';
process.env.NO_COLOR = '1';
test.after(() => rmTemp(ISOLATED));

const { cmdInstall } = await import('../../src/cli/packages.js');
const { parseCliArgs, createCliContext } = await import('../../src/cli/shared.js');
const {
  canVerifyPostInstall,
  getInstallCommandNames,
  getMcpOwnCommand,
  isVerifiableInstallKind,
  verifyInstalledSkillTarget,
  verifyInstalledTarget,
} = await import('../../src/cli/install-verify.js');
const { KNOWN_GAPS, matchKnownGap } = await import('../../scripts/lib/fuzz-monkey-oracle.mjs');

function tempDir(t, prefix = 'hm-698-') {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => rmTemp(dir));
  return dir;
}

function plantExe(dir, name) {
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, IS_WIN ? `${name}.exe` : name);
  fs.writeFileSync(file, IS_WIN ? 'MZ' : '#!/bin/sh\nexit 0\n', { mode: 0o700 });
  return file;
}

function plantSkill(home, name, version = '1.0.0') {
  const dir = path.join(home, '.agents', 'skills', name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'SKILL.md'), `---\nname: ${name}\nversion: ${version}\n---\n\n# ${name}\n`);
  return dir;
}

async function capture(fn) {
  const out = [];
  const err = [];
  const origLog = console.log;
  const origErr = console.error;
  const prevExit = process.exitCode;
  process.exitCode = 0;
  console.log = (...a) => out.push(a.join(' '));
  console.error = (...a) => err.push(a.join(' '));
  let exitCode;
  try {
    await fn();
  } finally {
    exitCode = process.exitCode;
    console.log = origLog;
    console.error = origErr;
    process.exitCode = prevExit;
  }
  return { stdout: out.join('\n'), stderr: err.join('\n'), exitCode };
}

function mcpItem(over = {}) {
  return {
    id: 'mcp-demo',
    name: 'Demo MCP',
    discoverKind: 'mcp',
    alreadyInstalled: false,
    mcpNames: ['demo'],
    mcpConfig: {
      serverName: 'demo',
      transport: 'stdio',
      command: 'mcp-server-demo',
      args: [],
      envVars: [],
    },
    defaultInstall: { cmd: 'npm', args: ['install', '-g', 'mcp-server-demo'], label: 'npm install -g mcp-server-demo' },
    ...over,
  };
}

function skillItem(over = {}) {
  return {
    id: 'skill-demo-pack',
    name: 'Demo Skills',
    discoverKind: 'skill',
    alreadyInstalled: false,
    skillRepo: 'acme/demo-skills',
    skillIds: ['alpha', 'beta'],
    defaultInstall: { cmd: 'npx', args: ['skills', 'add', 'acme/demo-skills'], label: 'npx skills add acme/demo-skills' },
    ...over,
  };
}

function runInstall(argv, { item, home, env, isWin, platform, searchDirs = [], install = async () => ({ ok: true, code: 0 }), mcpGuard } = {}) {
  const calls = [];
  const guardCalls = [];
  const deps = {
    scanner: { scanHostHarnesses: async () => ({ harnesses: [] }) },
    desktop: { scanDesktopApps: async () => ({ apps: [], installed: [], appxAvailable: false }) },
    ecosystem: { scanEcosystemAsync: async () => ({}) },
    registry: { getActiveRegistry: () => null, refreshRemoteRegistry: async () => null },
    discover: {
      buildDiscoverCatalog: () => [item],
      isEntrySupportedInEnvironment: () => true,
      detectMissingInstallPrerequisite: () => null,
      resolveInstalledPrerequisiteTarget: () => ({ resolved: true }),
    },
    updater: {
      installDiscoverHarness: async (it, onLine, opts) => {
        calls.push(it.id);
        return install(it, onLine, opts);
      },
    },
    resolveStandaloneInstallerCommand: (cmd) => ({ ok: true, path: cmd }),
    env,
    ...(typeof isWin === 'boolean' ? { isWin } : {}),
    verifySearchDirs: searchDirs,
    homeDir: home,
    mcpInstall: {
      homeDir: home,
      ...(platform ? { platform } : {}),
      guardPreMutation: mcpGuard || (async (_ctx, action, paths) => (guardCalls.push([action, paths]), 'snap-1')),
    },
    skillInstall: {
      homeDir: home,
      platform: process.platform,
      createBackup: async () => ({ ok: true, id: 'snap-1' }),
    },
    skillDrift: { scanSkills: () => [], loadConfig: () => ({}) },
  };
  return capture(() => cmdInstall(createCliContext(parseCliArgs(['install', ...argv])), deps)).then((r) => ({
    ...r,
    calls,
    guardCalls,
  }));
}

// ── 1. MCP command extraction & unit verification ────────────────────────────

test('#698: getMcpOwnCommand resolves package-owned stdio commands and skips runners/remote', () => {
  assert.equal(getMcpOwnCommand(mcpItem()), 'mcp-server-demo');
  assert.deepEqual(getInstallCommandNames(mcpItem()), ['mcp-server-demo']);

  // Package runners, shells, and interpreters are not the package's own executable.
  for (const runner of ['npx', 'uvx', 'NPX.CMD', 'uvx.exe', 'bunx', 'pnpx', 'pipx', 'node', 'python3', 'docker', 'sh', 'cmd']) {
    const t = mcpItem({ mcpConfig: { serverName: 'demo', transport: 'stdio', command: runner, args: [] } });
    assert.equal(getMcpOwnCommand(t), null, runner);
    assert.deepEqual(getInstallCommandNames(t), [], runner);
  }

  // Remote transports and missing/unsafe configs have no local executable to verify.
  assert.equal(getMcpOwnCommand(mcpItem({ mcpConfig: { serverName: 'demo', transport: 'http', url: 'https://example.com/mcp' } })), null);
  assert.equal(getMcpOwnCommand(mcpItem({ mcpConfig: { serverName: 'demo', transport: 'sse', url: 'https://example.com/sse' } })), null);
  assert.equal(getMcpOwnCommand({ discoverKind: 'mcp', checkCmd: 'mcp-server-demo' }), null);
  assert.equal(getMcpOwnCommand(mcpItem({ mcpConfig: { serverName: 'demo', transport: 'stdio', command: '../evil' } })), null);

  // MCP and skill participate in post-install verification without triggering already-installed skip.
  assert.equal(isVerifiableInstallKind(mcpItem()), false);
  assert.equal(isVerifiableInstallKind(skillItem()), false);
  assert.equal(canVerifyPostInstall(mcpItem()), true);
  assert.equal(canVerifyPostInstall(skillItem()), true);
});

test('#698: verifyInstalledTarget verifies MCP server command, skips runners, and does not spawn --version by default', async (t) => {
  const pathDir = tempDir(t, 'hm-698-mcp-path-');
  const mgrDir = tempDir(t, 'hm-698-mcp-mgr-');
  const item = mcpItem();

  // Missing everywhere -> verified: false.
  const missing = await verifyInstalledTarget(item, { env: { PATH: pathDir }, searchDirs: [] });
  assert.equal(missing.verified, false);
  assert.deepEqual(missing.commands, ['mcp-server-demo']);
  assert.equal(missing.binaryPath, null);

  // Off-PATH in manager bin dir -> verified: true, onPath: false with pathRemediation.
  const mgrExe = plantExe(mgrDir, 'mcp-server-demo');
  const offPath = await verifyInstalledTarget(item, { env: { PATH: pathDir }, searchDirs: [mgrDir] });
  assert.equal(offPath.verified, true);
  assert.equal(offPath.binaryPath, mgrExe);
  assert.equal(offPath.onPath, false);
  assert.ok(offPath.pathRemediation);

  // On PATH -> verified: true, onPath: true; stdio MCP servers are not probed with --version by default.
  const marker = path.join(pathDir, 'probed.txt');
  const exePath = path.join(pathDir, IS_WIN ? 'mcp-server-demo.exe' : 'mcp-server-demo');
  fs.writeFileSync(exePath, IS_WIN ? 'MZ' : `#!/bin/sh\necho ran > "${marker}"\n`, { mode: 0o700 });
  const ok = await verifyInstalledTarget(item, { env: { PATH: pathDir }, searchDirs: [] });
  assert.equal(ok.verified, true);
  assert.equal(ok.binaryPath, exePath);
  assert.equal(ok.onPath, true);
  assert.equal(ok.version, null);
  assert.equal(fs.existsSync(marker), false, 'MCP verification must not run the server binary with --version');

  // Runner command (`npx`) or remote HTTP transport -> verified: null (skipped cleanly).
  const npxMcp = await verifyInstalledTarget(
    mcpItem({ mcpConfig: { serverName: 'demo', transport: 'stdio', command: 'npx', args: ['-y', 'demo'] } }),
    { env: { PATH: pathDir }, searchDirs: [] }
  );
  assert.equal(npxMcp.verified, null);
  const httpMcp = await verifyInstalledTarget(
    mcpItem({ mcpConfig: { serverName: 'demo', transport: 'http', url: 'https://example.com/mcp' } }),
    { env: { PATH: pathDir }, searchDirs: [] }
  );
  assert.equal(httpMcp.verified, null);
});

test('#698: POSIX dangling symlink fails MCP verification', { skip: IS_WIN }, async (t) => {
  const pathDir = tempDir(t, 'hm-698-dangling-');
  const link = path.join(pathDir, 'mcp-server-demo');
  fs.symlinkSync(path.join(pathDir, 'missing-target.js'), link);
  const res = await verifyInstalledTarget(mcpItem(), { env: { PATH: pathDir }, searchDirs: [] });
  assert.equal(res.verified, false);
  assert.equal(res.binaryPath, null);
});

test('#698: Windows broken .cmd shims (dangling node_modules target or empty file) fail verification, healthy shims pass', async (t) => {
  const binDir = tempDir(t, 'hm-698-winshim-');
  const cmdFile = path.join(binDir, 'mcp-server-demo.cmd');
  const jsTarget = path.join(binDir, 'node_modules', 'mcp-server-demo', 'bin', 'mcp-server-demo.js');

  // 1. Empty 0-byte .cmd (non-npm partial write).
  fs.writeFileSync(cmdFile, '');
  const emptyRes = await verifyInstalledTarget(mcpItem(), { env: { PATH: binDir }, searchDirs: [], isWin: true });
  assert.equal(emptyRes.verified, false);

  // 2. Dangling npm .cmd shim (node_modules target missing).
  fs.writeFileSync(cmdFile, `@ECHO off\r\nSETLOCAL\r\n"node.exe" "%~dp0\\node_modules\\mcp-server-demo\\bin\\mcp-server-demo.js" %*\r\n`);
  const danglingRes = await verifyInstalledTarget(mcpItem(), { env: { PATH: binDir }, searchDirs: [], isWin: true });
  assert.equal(danglingRes.verified, false);

  // 3. Real npm cmd-shim with optional `IF EXIST "%dp0%\node.exe"` + existing node_modules target -> passes.
  fs.mkdirSync(path.dirname(jsTarget), { recursive: true });
  fs.writeFileSync(jsTarget, 'console.log("ok");\n');
  fs.writeFileSync(
    cmdFile,
    `@ECHO off\r\nIF EXIST "%dp0%\\node.exe" (SET "_prog=%dp0%\\node.exe") ELSE (SET "_prog=node")\r\n"%_prog%" "%dp0%\\node_modules\\mcp-server-demo\\bin\\mcp-server-demo.js" %*\r\n`
  );
  const healthyRes = await verifyInstalledTarget(mcpItem(), { env: { PATH: binDir }, searchDirs: [], isWin: true });
  assert.equal(healthyRes.verified, true);
  assert.equal(healthyRes.binaryPath, cmdFile);
});

// ── 2. Skill unit verification ───────────────────────────────────────────────

test('#698: verifyInstalledSkillTarget checks every expected skill folder and SKILL.md under canonical root', (t) => {
  const home = tempDir(t, 'hm-698-skill-home-');
  const pack = skillItem();

  // No-op: neither folder written.
  const none = verifyInstalledSkillTarget(pack, { homeDir: home, env: {} });
  assert.equal(none.verified, false);
  assert.deepEqual(none.missingSkills, ['alpha', 'beta']);

  // Partial: alpha exists as empty directory without SKILL.md, beta missing.
  fs.mkdirSync(path.join(home, '.agents', 'skills', 'alpha'), { recursive: true });
  const emptyDir = verifyInstalledSkillTarget(pack, { homeDir: home, env: {} });
  assert.equal(emptyDir.verified, false);
  assert.deepEqual(emptyDir.missingSkills, ['alpha', 'beta']);

  // Partial: alpha has SKILL.md, beta still missing.
  plantSkill(home, 'alpha');
  const half = verifyInstalledSkillTarget(pack, { homeDir: home, env: {} });
  assert.equal(half.verified, false);
  assert.deepEqual(half.missingSkills, ['beta']);

  // Complete: both alpha and beta have SKILL.md.
  plantSkill(home, 'beta');
  const all = verifyInstalledSkillTarget(pack, { homeDir: home, env: {} });
  assert.equal(all.verified, true);
  assert.deepEqual(all.missingSkills, []);
  assert.deepEqual(all.skills, ['alpha', 'beta']);

  // Single-skill selector (`owner/repo@only-one`).
  const single = skillItem({ id: 'skill-single', skillRepo: 'acme/repo@only-one', skillIds: ['ignored'] });
  assert.equal(verifyInstalledSkillTarget(single, { homeDir: home, env: {} }).verified, false);
  plantSkill(home, 'only-one');
  const singleOk = verifyInstalledSkillTarget(single, { homeDir: home, env: {} });
  assert.equal(singleOk.verified, true);
  assert.deepEqual(singleOk.skills, ['only-one']);

  // Custom skill with no expected skill names -> verified: null.
  const unnamed = verifyInstalledSkillTarget({ id: 'skill-custom', discoverKind: 'skill' }, { homeDir: home, env: {} });
  assert.equal(unnamed.verified, null);
});

test('#698: verifyInstalledSkillTarget rejects symlinked skill folders and respects HM_SANDBOX_ROOT', { skip: IS_WIN }, (t) => {
  const home = tempDir(t, 'hm-698-skill-sym-');
  const outside = tempDir(t, 'hm-698-skill-out-');
  fs.writeFileSync(path.join(outside, 'SKILL.md'), '# outside\n');
  fs.mkdirSync(path.join(home, '.agents', 'skills'), { recursive: true });
  fs.symlinkSync(outside, path.join(home, '.agents', 'skills', 'alpha'));
  const single = skillItem({ skillIds: ['alpha'] });
  const sym = verifyInstalledSkillTarget(single, { homeDir: home, env: {} });
  assert.equal(sym.verified, false);
  assert.deepEqual(sym.missingSkills, ['alpha']);

  // Sandbox confinement: a real skill outside HM_SANDBOX_ROOT fails verification.
  const sandbox = tempDir(t, 'hm-698-sandbox-');
  fs.rmSync(path.join(home, '.agents', 'skills', 'alpha'));
  plantSkill(home, 'alpha');
  const escaped = verifyInstalledSkillTarget(single, { homeDir: home, env: { HM_SANDBOX_ROOT: sandbox } });
  assert.equal(escaped.verified, false);
});

// ── 3. End-to-end `hm install` CLI integration ───────────────────────────────

test('#698: hm install mcp-<id> fails with INSTALL_VERIFICATION_FAILED and writes no harness config when server command is missing', async (t) => {
  const home = tempDir(t, 'hm-698-cli-mcp-');
  const pathDir = path.join(home, 'bin');
  fs.mkdirSync(pathDir, { recursive: true });
  const claudeCfg = path.join(home, '.claude.json');
  const codexDir = path.join(home, '.codex');
  const codexCfg = path.join(codexDir, 'config.toml');
  fs.writeFileSync(claudeCfg, '{}\n');
  fs.mkdirSync(codexDir, { recursive: true });

  // Exit-0 no-op / partial write leaves no executable.
  const json = await runInstall(['mcp-demo', '--yes', '--json'], {
    item: mcpItem(),
    home,
    env: { PATH: pathDir },
  });
  assert.deepEqual(json.calls, ['mcp-demo']);
  assert.equal(json.exitCode, 1);
  const payload = JSON.parse(json.stdout);
  assert.equal(payload.ok, false);
  assert.equal(payload.code, 'INSTALL_VERIFICATION_FAILED');
  assert.equal(payload.verified, false);
  assert.equal(payload.binaryPath, null);
  assert.equal(payload.mcp, undefined, 'harness MCP configure must not run on failed verification');
  assert.match(payload.error, /no 'mcp-server-demo' executable was found/);
  assert.deepEqual(json.guardCalls, [], 'pre-mutation backup must not run');
  assert.equal(fs.readFileSync(claudeCfg, 'utf8'), '{}\n', 'Claude config untouched');
  assert.equal(fs.existsSync(codexCfg), false, 'Codex config not created');

  // Text mode reports the missing command and --force hint on stderr, still writes no config.
  const text = await runInstall(['mcp-demo', '--yes'], {
    item: mcpItem(),
    home,
    env: { PATH: pathDir },
  });
  assert.equal(text.exitCode, 1);
  assert.match(text.stderr, /Demo MCP: install reported success, but no 'mcp-server-demo' executable was found/);
  assert.match(text.stderr, /hm install mcp-demo --force/);
  assert.equal(fs.readFileSync(claudeCfg, 'utf8'), '{}\n');
  assert.equal(fs.existsSync(codexCfg), false);

  // Healthy install plants the command -> passes verification and configures both harnesses.
  let planted = null;
  const ok = await runInstall(['mcp-demo', '--yes', '--json'], {
    item: mcpItem(),
    home,
    env: { PATH: pathDir },
    install: async () => {
      planted = plantExe(pathDir, 'mcp-server-demo');
      return { ok: true, code: 0 };
    },
  });
  assert.equal(ok.exitCode, 0, ok.stderr);
  const okPayload = JSON.parse(ok.stdout);
  assert.equal(okPayload.ok, true);
  assert.equal(okPayload.verified, true);
  assert.equal(okPayload.binaryPath, planted);
  assert.equal(okPayload.mcp.configure, true);
  assert.equal(JSON.parse(fs.readFileSync(claudeCfg, 'utf8')).mcpServers.demo.command, 'mcp-server-demo');
  assert.match(fs.readFileSync(codexCfg, 'utf8'), /\[mcp_servers\.demo\]/);
});

test('#698: hm install mcp-<id> forwards deps.env to MCP planning on win32 so planted .exe is configured', async (t) => {
  const home = tempDir(t, 'hm-698-cli-mcp-win-');
  const pathDir = path.join(home, 'bin');
  fs.mkdirSync(pathDir, { recursive: true });
  const claudeCfg = path.join(home, '.claude.json');
  fs.writeFileSync(claudeCfg, '{}\n');
  let planted = null;
  const ok = await runInstall(['mcp-demo', '--yes', '--json'], {
    item: mcpItem(),
    home,
    env: { PATH: pathDir },
    isWin: true,
    platform: 'win32',
    install: async () => {
      planted = path.join(pathDir, 'mcp-server-demo.exe');
      fs.writeFileSync(planted, 'MZ');
      return { ok: true, code: 0 };
    },
  });
  assert.equal(ok.exitCode, 0, ok.stderr);
  const payload = JSON.parse(ok.stdout);
  assert.equal(payload.ok, true);
  assert.equal(payload.verified, true);
  assert.equal(payload.binaryPath, planted);
  assert.equal(payload.mcp.harnesses[0].status, 'added');
  assert.equal(JSON.parse(fs.readFileSync(claudeCfg, 'utf8')).mcpServers.demo.command, 'mcp-server-demo');
});

test('#698: hm install skill-<id> fails with INSTALL_VERIFICATION_FAILED when expected skill folders are missing, and succeeds when written', async (t) => {
  const home = tempDir(t, 'hm-698-cli-skill-');
  const claudeDir = path.join(home, '.claude');
  fs.mkdirSync(claudeDir, { recursive: true });

  // No-op exit-0 install writes no skill folders -> fails, links nothing, leaks no home path.
  const json = await runInstall(['skill-demo-pack', '--yes', '--json'], {
    item: skillItem(),
    home,
    env: { HOME: home, USERPROFILE: home, PATH: '' },
  });
  assert.deepEqual(json.calls, ['skill-demo-pack']);
  assert.equal(json.exitCode, 1);
  assert.ok(!json.stdout.includes(home), 'JSON output must not leak raw home path');
  const payload = JSON.parse(json.stdout);
  assert.equal(payload.ok, false);
  assert.equal(payload.code, 'INSTALL_VERIFICATION_FAILED');
  assert.equal(payload.verified, false);
  assert.deepEqual(payload.missingSkills, ['alpha', 'beta']);
  assert.equal(payload.skillLinks, undefined, 'skill linking must not run on failed verification');
  assert.match(payload.error, /expected skill folder\(s\) with SKILL\.md were not found under ~\/\.agents\/skills: alpha, beta/);
  assert.equal(fs.existsSync(path.join(claudeDir, 'skills')), false, 'no harness skill links created');

  // Text mode fails cleanly on stderr without leaking raw home path.
  const text = await runInstall(['skill-demo-pack', '--yes'], {
    item: skillItem(),
    home,
    env: { HOME: home, USERPROFILE: home, PATH: '' },
  });
  assert.equal(text.exitCode, 1);
  assert.ok(!text.stderr.includes(home), 'stderr must not leak raw home path');
  assert.match(text.stderr, /Demo Skills: install reported success, but expected skill folder\(s\) with SKILL\.md were not found/);
  assert.match(text.stderr, /hm install skill-demo-pack --force/);

  // Partial install (only alpha written, beta missing) -> still fails and links nothing.
  const partial = await runInstall(['skill-demo-pack', '--yes', '--json'], {
    item: skillItem(),
    home,
    env: { HOME: home, USERPROFILE: home, PATH: '' },
    install: async () => {
      plantSkill(home, 'alpha');
      return { ok: true, code: 0 };
    },
  });
  assert.equal(partial.exitCode, 1);
  const partialPayload = JSON.parse(partial.stdout);
  assert.equal(partialPayload.ok, false);
  assert.equal(partialPayload.code, 'INSTALL_VERIFICATION_FAILED');
  assert.deepEqual(partialPayload.missingSkills, ['beta']);
  assert.equal(fs.existsSync(path.join(claudeDir, 'skills')), false);

  // Full install (alpha and beta with SKILL.md) -> verified: true and linked into Claude.
  const ok = await runInstall(['skill-demo-pack', '--yes', '--json'], {
    item: skillItem(),
    home,
    env: { HOME: home, USERPROFILE: home, PATH: '' },
    install: async () => {
      plantSkill(home, 'alpha');
      plantSkill(home, 'beta');
      return { ok: true, code: 0 };
    },
  });
  assert.equal(ok.exitCode, 0, ok.stderr);
  assert.ok(!ok.stdout.includes(home), 'JSON output must not leak raw home path');
  const okPayload = JSON.parse(ok.stdout);
  assert.equal(okPayload.ok, true);
  assert.equal(okPayload.verified, true);
  assert.equal(okPayload.skillLinks.configure, true);
  assert.deepEqual(
    okPayload.skillLinks.skills.map((s) => [s.name, s.harnesses[0].status]),
    [['alpha', 'linked'], ['beta', 'linked']]
  );
});

// ── 4. Fuzz Monkey oracle regression ─────────────────────────────────────────

test('#698: install-false-success is removed from KNOWN_GAPS', () => {
  assert.equal(KNOWN_GAPS.some((g) => g.id === 'install-false-success'), false);
  assert.equal(matchKnownGap({ id: 'install-false-success' }, { kind: 'mcp' }), null);
  assert.equal(matchKnownGap({ id: 'install-false-success' }, { kind: 'skill' }), null);
});
