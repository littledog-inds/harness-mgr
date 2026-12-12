import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { rmTemp } from './helpers/rm-temp.js';

const ISOLATED_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-260-env-'));
const ISOLATED_HOME = path.join(ISOLATED_ROOT, 'home');
const ISOLATED_LOCAL = path.join(ISOLATED_HOME, 'AppData', 'Local');
fs.mkdirSync(ISOLATED_LOCAL, { recursive: true });

const SAVED_ENV = {
  HOME: process.env.HOME,
  USERPROFILE: process.env.USERPROFILE,
  LOCALAPPDATA: process.env.LOCALAPPDATA,
  XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
  XDG_CACHE_HOME: process.env.XDG_CACHE_HOME,
  HM_CONFIG_DIR: process.env.HM_CONFIG_DIR,
};
process.env.HOME = ISOLATED_HOME;
process.env.USERPROFILE = ISOLATED_HOME;
process.env.LOCALAPPDATA = ISOLATED_LOCAL;
process.env.XDG_CONFIG_HOME = ISOLATED_LOCAL;
process.env.XDG_CACHE_HOME = ISOLATED_LOCAL;
process.env.HM_CONFIG_DIR = path.join(ISOLATED_LOCAL, 'harness-mgr');

after(() => {
  for (const [k, v] of Object.entries(SAVED_ENV)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  rmTemp(ISOLATED_ROOT);
});

const [
  {
    extractJsonMcpServers,
    groupMcpServers,
    scanEcosystem,
    scanHooksAndPlugins,
    resolveSafeDiffReadPath,
    previewEcosystemItem,
  },
  { checkEcosystemHealth },
  { readFileBoundedSingleFd },
  { stripAnsi },
  { IS_WIN },
  { runTui, renderFrame },
] = await Promise.all([
  import('../src/ecosystem.js'),
  import('../src/doctor.js'),
  import('../src/diff.js'),
  import('../src/ansi.js'),
  import('../src/platform.js'),
  import('../src/tui.js'),
]);

const BIN_HM = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'hm.js');

function makeTempSandbox(prefix = 'hm-260-') {
  const raw = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const root = typeof fs.realpathSync.native === 'function' ? fs.realpathSync.native(raw) : fs.realpathSync(raw);
  const homeDir = path.join(root, 'home');
  const cwd = path.join(root, 'workspace');
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(cwd, { recursive: true });
  return { root, homeDir, cwd };
}

function removeLinkIgnore(linkPath) {
  try {
    fs.rmdirSync(linkPath);
    return;
  } catch {}
  try {
    fs.unlinkSync(linkPath);
  } catch {}
}

function cleanupSandbox(root, extraLinks = []) {
  for (const linkPath of extraLinks) {
    removeLinkIgnore(linkPath);
  }
  rmTemp(root);
}

function writeFileEnsure(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, 'utf8');
}

function makeFakeExecutable(dir, name) {
  fs.mkdirSync(dir, { recursive: true });
  const fileName = IS_WIN && !/\.(?:exe|cmd|bat|ps1)$/i.test(name) ? `${name}.cmd` : name;
  const fullPath = path.join(dir, fileName);
  fs.writeFileSync(fullPath, IS_WIN ? '@echo off\r\n' : '#!/bin/sh\n', 'utf8');
  if (!IS_WIN) fs.chmodSync(fullPath, 0o755);
  return fullPath;
}

function tryFileSymlink(target, linkPath) {
  fs.mkdirSync(path.dirname(linkPath), { recursive: true });
  try {
    fs.symlinkSync(target, linkPath, 'file');
    return true;
  } catch (err) {
    if (err && (err.code === 'EPERM' || err.code === 'EACCES' || err.code === 'ENOTSUP')) {
      return false;
    }
    throw err;
  }
}

function tryDirSymlink(target, linkPath) {
  fs.mkdirSync(path.dirname(linkPath), { recursive: true });
  try {
    fs.symlinkSync(target, linkPath, IS_WIN ? 'junction' : 'dir');
    return true;
  } catch (err) {
    if (err && (err.code === 'EPERM' || err.code === 'EACCES' || err.code === 'ENOTSUP')) {
      return false;
    }
    throw err;
  }
}

function createMockTty({ cols = 120, rows = 34 } = {}) {
  const stdin = new PassThrough();
  stdin.isTTY = true;
  stdin.setRawMode = () => stdin;

  const stdout = new PassThrough();
  stdout.isTTY = true;
  stdout.columns = cols;
  stdout.rows = rows;
  stdout.chunks = [];
  const origWrite = stdout.write.bind(stdout);
  stdout.write = (chunk, ...rest) => {
    stdout.chunks.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
    return origWrite(chunk, ...rest);
  };
  stdout.getPlain = () => stripAnsi(stdout.chunks.join(''));
  stdout.clearOutput = () => {
    stdout.chunks.length = 0;
  };

  const signalTarget = new EventEmitter();
  return { stdin, stdout, signalTarget, exitFn: () => {} };
}

function flush(ms = 25) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// ── #160: Broken-hook false positives & missed broken hooks ──

test('#160: global $CLAUDE_PROJECT_DIR hooks stay unverified when absent, combined short flags are inline code, and quoted vars join into one word', () => {
  const { root, homeDir, cwd } = makeTempSandbox('hm-160-hooks-');
  try {
    // Create one real workspace script (and one with spaces) to confirm present scripts pass
    const wsPresent = path.join(cwd, '.claude', 'hooks', 'present.sh');
    const wsSpaced = path.join(cwd, '.claude', 'hooks', 'my hook.sh');
    writeFileEnsure(wsPresent, '#!/bin/sh\necho ok\n');
    writeFileEnsure(wsSpaced, '#!/bin/sh\necho ok\n');
    if (!IS_WIN) {
      fs.chmodSync(wsPresent, 0o755);
      fs.chmodSync(wsSpaced, 0o755);
    }

    // Global ~/.claude/settings.json
    writeFileEnsure(
      path.join(homeDir, '.claude', 'settings.json'),
      JSON.stringify({
        hooks: {
          GlobalProjDirUnquoted: [{ command: '$CLAUDE_PROJECT_DIR/.claude/hooks/format.sh' }],
          GlobalProjDirBraced: [{ command: '${CLAUDE_PROJECT_DIR}/.claude/hooks/format.sh' }],
          GlobalProjDirQuoted: [{ command: '"$CLAUDE_PROJECT_DIR"/.claude/hooks/format.sh' }],
          GlobalProjDirRunnerQuoted: [{ command: 'bash "$CLAUDE_PROJECT_DIR"/.claude/hooks/format.sh' }],
          GlobalHomeMissingQuoted: [{ command: '"$HOME"/.claude/hooks/missing-home.sh' }],
          GlobalBashLc: [{ command: 'bash -lc "cd ~/proj && ./lint.sh"' }],
          GlobalShEc: [{ command: 'sh -ec "cd ~/proj && ./lint.sh"' }],
          GlobalPyUc: [{ command: 'python3 -uc "import sys; print(sys.version)"' }],
          GlobalPyUm: [{ command: 'python3 -um http.server' }],
          GlobalNodePe: [{ command: 'node -pe "1+1"' }],
          GlobalRubyNe: [{ command: 'ruby -ne "puts $_"' }],
          GlobalPerlNle: [{ command: 'perl -nle "print"' }],
        },
      })
    );

    // Workspace <cwd>/.claude/settings.json
    writeFileEnsure(
      path.join(cwd, '.claude', 'settings.json'),
      JSON.stringify({
        hooks: {
          WsProjDirUnquotedMissing: [{ command: '$CLAUDE_PROJECT_DIR/.claude/hooks/missing.sh' }],
          WsProjDirQuotedMissing: [{ command: '"$CLAUDE_PROJECT_DIR"/.claude/hooks/missing.sh' }],
          WsProjDirRunnerQuotedMissing: [{ command: 'bash "$CLAUDE_PROJECT_DIR"/.claude/hooks/missing.sh' }],
          WsProjDirQuotedPresent: [{ command: '"$CLAUDE_PROJECT_DIR"/.claude/hooks/present.sh' }],
          WsProjDirSpacedPresent: [{ command: '"$CLAUDE_PROJECT_DIR"/.claude/hooks/"my hook.sh"' }],
          WsProjDirSpacedMissing: [{ command: '"$CLAUDE_PROJECT_DIR"/.claude/hooks/"no such hook.sh"' }],
          WsBashLc: [{ command: 'bash -lc "cd ~/proj && ./lint.sh"' }],
          WsShEc: [{ command: 'sh -ec "echo ok && ./missing.sh"' }],
          WsPyUc: [{ command: 'python3 -uc "print(1)"' }],
          // Value-taking short flags & non-clustering runners must still detect missing scripts
          WsPyWonceMissing: [{ command: 'python3 -Wonce ./missing.py' }],
          WsPyXtracemallocMissing: [{ command: 'python3 -Xtracemalloc ./missing.py' }],
          WsBashOnoclobberMissing: [{ command: 'bash -onoclobber ./missing.sh' }],
          WsBashEoPipefailMissing: [{ command: 'bash -eo pipefail ./missing.sh' }],
          WsBashUpperCMissing: [{ command: 'bash -C ./missing.sh' }],
          WsBashRestrictedMissing: [{ command: 'bash -restricted ./missing.sh' }],
          WsPwshExecPolicyMissing: [{ command: 'pwsh -ExecutionPolicy Bypass -File ./missing.ps1' }],
          WsPerlAttachedIMissing: [{ command: 'perl -isave ./missing.pl' }],
          WsPerlAttachedFMissing: [{ command: 'perl -Fsep ./missing.pl' }],
          WsPerlAttachedCMissing: [{ command: 'perl -CE ./missing.pl' }],
          WsPerlBareFMissing: [{ command: 'perl -F ./missing.pl' }],
          WsRubyAttachedIMissing: [{ command: 'ruby -isave ./missing.rb' }],
          WsNodeSingleDashV8Missing: [{ command: 'node -expose-gc ./missing.js' }],
        },
      })
    );

    // Hermetic PATH (#635): runners resolve against stubs, not whatever the host has installed.
    const stubBin = path.join(root, 'stub-bin');
    for (const name of ['bash', 'sh', 'python3', 'node', 'ruby', 'perl', 'pwsh']) makeFakeExecutable(stubBin, name);
    const hooks = scanHooksAndPlugins({ homeDir, cwd, env: { PATH: stubBin, PATHEXT: '.CMD;.EXE' } });
    const byEvent = (scope, event) => hooks.find((h) => h.scope === scope && h.event === event);

    // Global $CLAUDE_PROJECT_DIR hooks (unquoted, braced, quoted, runner+quoted): unverified, not broken
    for (const ev of [
      'GlobalProjDirUnquoted',
      'GlobalProjDirBraced',
      'GlobalProjDirQuoted',
      'GlobalProjDirRunnerQuoted',
    ]) {
      const h = byEvent('Global', ev);
      assert.ok(h, `Expected global hook ${ev}`);
      assert.equal(h.broken, false, `Global hook ${ev} using $CLAUDE_PROJECT_DIR must not be marked broken when absent`);
    }

    // Global $HOME hook in quoted form IS still detected as broken when absent
    const homeMissing = byEvent('Global', 'GlobalHomeMissingQuoted');
    assert.ok(homeMissing);
    assert.equal(homeMissing.broken, true, 'Quoted $HOME hook pointing to missing script must be marked broken');

    // Global combined short-flag inline code hooks: not broken
    for (const ev of [
      'GlobalBashLc',
      'GlobalShEc',
      'GlobalPyUc',
      'GlobalPyUm',
      'GlobalNodePe',
      'GlobalRubyNe',
      'GlobalPerlNle',
    ]) {
      const h = byEvent('Global', ev);
      assert.ok(h, `Expected global hook ${ev}`);
      assert.equal(h.broken, false, `Combined inline-code flag hook ${ev} must not be marked broken`);
    }

    // Workspace $CLAUDE_PROJECT_DIR hooks: missing reported (both unquoted and quoted), present passes
    for (const ev of [
      'WsProjDirUnquotedMissing',
      'WsProjDirQuotedMissing',
      'WsProjDirRunnerQuotedMissing',
      'WsProjDirSpacedMissing',
    ]) {
      const h = byEvent('Workspace', ev);
      assert.ok(h, `Expected workspace hook ${ev}`);
      assert.equal(h.broken, true, `Workspace hook ${ev} pointing to missing script must be marked broken`);
    }
    for (const ev of ['WsProjDirQuotedPresent', 'WsProjDirSpacedPresent', 'WsBashLc', 'WsShEc', 'WsPyUc']) {
      const h = byEvent('Workspace', ev);
      assert.ok(h, `Expected workspace hook ${ev}`);
      assert.equal(h.broken, false, `Workspace hook ${ev} must not be marked broken`);
    }

    // Value-flag clusters & pwsh named flags must NOT be misclassified as inline code
    for (const ev of [
      'WsPyWonceMissing',
      'WsPyXtracemallocMissing',
      'WsBashOnoclobberMissing',
      'WsBashEoPipefailMissing',
      'WsBashUpperCMissing',
      'WsBashRestrictedMissing',
      'WsPwshExecPolicyMissing',
      'WsPerlAttachedIMissing',
      'WsPerlAttachedFMissing',
      'WsPerlAttachedCMissing',
      'WsPerlBareFMissing',
      'WsRubyAttachedIMissing',
      'WsNodeSingleDashV8Missing',
    ]) {
      const h = byEvent('Workspace', ev);
      assert.ok(h, `Expected workspace hook ${ev}`);
      assert.equal(h.broken, true, `Hook ${ev} must still detect missing script`);
    }
  } finally {
    rmTemp(root);
  }
});

// ── #161: Stale ~/.claude.json project MCP servers ──

test('#161: stale ~/.claude.json project MCP servers for deleted dirs are ignored, existing broken projects stay reported, and UNC/WSL paths are never probed', () => {
  const { root, homeDir, cwd } = makeTempSandbox('hm-161-mcp-');
  try {
    const binDir = path.join(root, 'bin');
    makeFakeExecutable(binDir, 'healthy-mcp');

    const existingProj = path.join(root, 'existing-project');
    const deletedProj = path.join(root, 'deleted-project');
    fs.mkdirSync(existingProj, { recursive: true });
    // Intentionally do NOT create deletedProj

    const wslProj = '\\\\wsl.localhost\\Ubuntu\\home\\user\\wsl-proj';
    const wslLegacyProj = '\\\\wsl$\\Ubuntu\\home\\user\\wsl-legacy-proj';
    const remoteUncProj = '\\\\fileserver\\share\\remote-proj';
    const mixedWslProj = '/\\wsl.localhost\\Ubuntu\\home\\user\\mixed-wsl';
    const mixedRemoteProj = '\\/fileserver/share/mixed-remote';

    // 1. Deleted project WITH same-named healthy global server + deleted project WITHOUT global server
    writeFileEnsure(
      path.join(homeDir, '.claude.json'),
      JSON.stringify({
        mcpServers: {
          shared: { command: 'healthy-mcp' },
        },
        projects: {
          [deletedProj]: {
            mcpServers: {
              // Same name as healthy global server, but broken command + different transport!
              shared: { command: 'missing-stale-bin' },
              'orphan-deleted': { command: 'also-missing-bin' },
            },
          },
        },
      })
    );

    const ecoClean = scanEcosystem({ homeDir, cwd, pathEnv: binDir });
    const claudeMcpsClean = ecoClean.mcpServers.filter((m) => m.harnessId === 'claude');
    assert.equal(claudeMcpsClean.length, 1, 'Only the healthy global server should remain');
    assert.equal(claudeMcpsClean[0].name, 'shared');
    assert.equal(claudeMcpsClean[0].status, 'ok');
    assert.equal(
      claudeMcpsClean.some((m) => m.name === 'orphan-deleted'),
      false,
      'Orphan MCP from deleted project must be ignored'
    );

    const sharedGroup = ecoClean.mcpGroups.find((g) => g.canonicalName === 'shared');
    assert.ok(sharedGroup);
    assert.equal(sharedGroup.status, 'ok', 'Stale deleted project must not degrade global server group status');
    assert.equal(sharedGroup.brokenCount, 0);
    assert.equal(sharedGroup.hasIssues, false);

    const cleanHealth = checkEcosystemHealth(ecoClean);
    assert.equal(cleanHealth.brokenMcps.length, 0, 'Deleted project servers must produce zero Doctor errors');

    // 2. Existing project with a broken server IS still reported in scan & Doctor
    writeFileEnsure(
      path.join(homeDir, '.claude.json'),
      JSON.stringify({
        projects: {
          [deletedProj]: {
            mcpServers: {
              'stale-only': { command: 'missing-stale-bin' },
            },
          },
          [existingProj]: {
            mcpServers: {
              'live-broken': { command: 'missing-live-bin' },
            },
          },
        },
      })
    );

    const ecoWithLive = scanEcosystem({ homeDir, cwd, pathEnv: binDir });
    const liveBroken = ecoWithLive.mcpServers.find((m) => m.name === 'live-broken');
    assert.ok(liveBroken, 'Broken server in existing project must be discovered');
    assert.equal(liveBroken.broken, true);
    assert.equal(
      ecoWithLive.mcpServers.some((m) => m.name === 'stale-only'),
      false,
      'Server in deleted project must still be ignored'
    );
    const liveHealth = checkEcosystemHealth(ecoWithLive);
    assert.equal(liveHealth.brokenMcps.length, 1);
    assert.equal(liveHealth.brokenMcps[0].name, 'live-broken');

    // 3. Remote UNC and WSL project paths must NEVER be probed with fs.statSync or fs.lstatSync, and must remain in results
    const statTargets = [];
    const origStatSync = fs.statSync;
    const origLstatSync = fs.lstatSync;
    fs.statSync = (...args) => {
      statTargets.push(String(args[0] ?? ''));
      return origStatSync.apply(fs, args);
    };
    fs.lstatSync = (...args) => {
      statTargets.push(String(args[0] ?? ''));
      return origLstatSync.apply(fs, args);
    };
    try {
      const uncExtracted = extractJsonMcpServers(
        {
          projects: {
            [wslProj]: {
              mcpServers: { 'wsl-remote': { url: 'https://mcp.wsl.example/sse', type: 'sse' } },
            },
            [wslLegacyProj]: {
              mcpServers: { 'wsl-legacy': { url: 'https://mcp.wsl2.example/sse', type: 'sse' } },
            },
            [remoteUncProj]: {
              mcpServers: { 'smb-remote': { url: 'https://mcp.smb.example/sse', type: 'sse' } },
            },
            [mixedWslProj]: {
              mcpServers: { 'mixed-wsl-remote': { url: 'https://mcp.mixed.example/sse', type: 'sse' } },
            },
            [mixedRemoteProj]: {
              mcpServers: { 'mixed-smb-remote': { url: 'https://mcp.mixed2.example/sse', type: 'sse' } },
            },
            [deletedProj]: {
              mcpServers: { 'deleted-local': { command: 'missing-bin' } },
            },
          },
        },
        'Claude Code',
        path.join(homeDir, '.claude.json'),
        { pathEnv: binDir, homeDir }
      );
      assert.equal(
        uncExtracted.some((m) => m.name === 'deleted-local'),
        false,
        'Deleted local project must be skipped'
      );
      for (const expectedRemote of ['wsl-remote', 'wsl-legacy', 'smb-remote', 'mixed-wsl-remote', 'mixed-smb-remote']) {
        assert.ok(
          uncExtracted.some((m) => m.name === expectedRemote),
          `Unprobed remote/WSL project server ${expectedRemote} must remain in extracted results`
        );
      }
      assert.equal(
        statTargets.some((t) => /wsl\.localhost|wsl\$|fileserver/i.test(t)),
        false,
        `Remote UNC / WSL project paths must never trigger fs.statSync/fs.lstatSync (saw: ${statTargets.join(', ')})`
      );
    } finally {
      fs.statSync = origStatSync;
      fs.lstatSync = origLstatSync;
    }

    // 4. Indeterminate permission error (EACCES) retains project rather than dropping it as deleted,
    // and ancestor directory symlink pointing to WSL is never probed.
    const deniedProj = path.join(root, 'permission-denied-proj');
    const wslProjAncestor = path.join(root, 'wsl-proj-ancestor');
    const wslProjAncestorOk = tryDirSymlink('\\\\wsl.localhost\\Ubuntu\\home\\user', wslProjAncestor);
    const wslDescendantProj = path.join(wslProjAncestor, 'nested-app');
    const lstatTargets = [];
    const origLstatForDenied = fs.lstatSync;
    fs.lstatSync = (...args) => {
      const target = String(args[0] ?? '');
      lstatTargets.push(target);
      if (target === deniedProj) {
        const err = new Error('EACCES: permission denied');
        err.code = 'EACCES';
        throw err;
      }
      return origLstatForDenied.apply(fs, args);
    };
    try {
      const eaccesExtracted = extractJsonMcpServers(
        {
          projects: {
            [deniedProj]: {
              mcpServers: { 'retained-server': { command: 'healthy-mcp' } },
            },
            ...(wslProjAncestorOk
              ? {
                  [wslDescendantProj]: {
                    mcpServers: {
                      'wsl-descendant-remote': { url: 'https://mcp.wsl-desc.example/sse', type: 'sse' },
                      'wsl-descendant-relcmd': { command: './bin/server' },
                    },
                  },
                }
              : {}),
          },
        },
        'Claude Code',
        path.join(homeDir, '.claude.json'),
        { pathEnv: binDir, homeDir }
      );
      assert.ok(
        eaccesExtracted.some((m) => m.name === 'retained-server'),
        'Project with indeterminate EACCES lstat error must be retained rather than dropped as deleted'
      );
      if (wslProjAncestorOk) {
        assert.equal(
          lstatTargets.some((t) => /wsl\.localhost|nested-app/i.test(t)),
          false,
          `WSL ancestor directory symlink must stop walk before touching descendant (saw: ${lstatTargets.join(', ')})`
        );
      }
    } finally {
      fs.lstatSync = origLstatForDenied;
    }

    // 5. groupMcpServers stays clean when deleted-project servers are absent
    const grouped = groupMcpServers(claudeMcpsClean, ['claude']);
    assert.equal(grouped[0].status, 'ok');
  } finally {
    cleanupSandbox(root, [path.join(root, 'wsl-proj-ancestor')]);
  }
});

// ── #162: Do not report enclosing dotfiles repo commit as a skill version ──

test('#162: git checkout at home directory or ~/.claude is not reported as skill version, while skill-owned repos (direct & symlinked) still get git:<sha>', () => {
  const { root, homeDir, cwd } = makeTempSandbox('hm-162-git-');
  try {
    const homeSha = '1111111222222233333334444444555555566666';
    const claudeSha = '2222222333333344444445555555666666677777';
    const ownSha = 'abcdef1234567890abcdef1234567890abcdef12';
    const linkedSha = '9876543210fedcba9876543210fedcba98765432';

    // 1. Enclosing git repo at home directory (~/.git)
    writeFileEnsure(path.join(homeDir, '.git', 'HEAD'), `${homeSha}\n`);
    writeFileEnsure(
      path.join(homeDir, '.claude', 'skills', 'plain-home', 'SKILL.md'),
      '---\nname: plain-home\ndescription: Skill under home dotfiles repo.\n---\n'
    );
    writeFileEnsure(
      path.join(homeDir, '.agents', 'skills', 'plain-agents', 'SKILL.md'),
      '---\nname: plain-agents\ndescription: Agents skill under home dotfiles repo.\n---\n'
    );

    const ecoHomeGit = scanEcosystem({ homeDir, cwd, pathEnv: '' });
    assert.equal(
      ecoHomeGit.skills.find((s) => s.name === 'plain-home')?.version,
      null,
      'Home directory .git must not be attributed to ~/.claude/skills/<name>'
    );
    assert.equal(
      ecoHomeGit.skills.find((s) => s.name === 'plain-agents')?.version,
      null,
      'Home directory .git must not be attributed to ~/.agents/skills/<name>'
    );

    // 2. Enclosing git repo at ~/.claude/.git
    writeFileEnsure(path.join(homeDir, '.claude', '.git', 'HEAD'), `${claudeSha}\n`);

    // 3. Skill cloned as its own repo directly inside ~/.claude/skills/<name>
    writeFileEnsure(
      path.join(homeDir, '.claude', 'skills', 'own-repo', 'SKILL.md'),
      '---\nname: own-repo\ndescription: Skill cloned as its own repo.\n---\n'
    );
    writeFileEnsure(path.join(homeDir, '.claude', 'skills', 'own-repo', '.git', 'HEAD'), `${ownSha}\n`);

    // 4. Skill cloned as its own repo outside ~/.claude and symlinked in, PLUS a symlinked non-repo inside home
    const externalRepoDir = path.join(root, 'cloned-skill-repo');
    writeFileEnsure(
      path.join(externalRepoDir, 'SKILL.md'),
      '---\nname: linked-repo\ndescription: Symlinked skill repo.\n---\n'
    );
    writeFileEnsure(path.join(externalRepoDir, '.git', 'HEAD'), `${linkedSha}\n`);

    const homeNonRepoDir = path.join(homeDir, 'misc-skills', 'linked-no-git');
    writeFileEnsure(
      path.join(homeNonRepoDir, 'SKILL.md'),
      '---\nname: linked-no-git\ndescription: Symlinked dir inside home without its own repo.\n---\n'
    );

    const linkedRepoOk = tryDirSymlink(
      externalRepoDir,
      path.join(homeDir, '.claude', 'skills', 'linked-repo')
    );
    const linkedNoGitOk = tryDirSymlink(
      homeNonRepoDir,
      path.join(homeDir, '.claude', 'skills', 'linked-no-git')
    );

    const ecoClaudeGit = scanEcosystem({ homeDir, cwd, pathEnv: '' });
    const byName = new Map(ecoClaudeGit.skills.map((s) => [s.name, s]));

    assert.equal(
      byName.get('plain-home')?.version,
      null,
      '~/.claude/.git must not be attributed to ~/.claude/skills/<name>'
    );
    assert.equal(
      byName.get('own-repo')?.version,
      'git:abcdef1',
      'Skill cloned as its own git repo must still get git:<sha>'
    );
    if (linkedRepoOk) {
      assert.equal(
        byName.get('linked-repo')?.version,
        'git:9876543',
        'Symlinked skill cloned as its own repo must still get git:<sha>'
      );
    }
    if (linkedNoGitOk) {
      assert.equal(
        byName.get('linked-no-git')?.version,
        null,
        'Symlinked skill without its own git repo must not inherit ~/.git'
      );
    }
  } finally {
    rmTemp(root);
  }
});

// ── #163: Read hooks and plugins from symlinked harness config files ──

test('#163: ecosystem scan reads symlinked settings.json/configs while readFileBoundedSingleFd keeps symlink rejection and UNC/WSL targets are never probed', (t) => {
  const { root, homeDir, cwd } = makeTempSandbox('hm-163-symlinks-');
  try {
    const dotfilesDir = path.join(root, 'dotfiles');
    const realSettings = path.join(dotfilesDir, 'claude-settings.json');
    const realCodexToml = path.join(dotfilesDir, 'codex-config.toml');
    const realAgentMd = path.join(dotfilesDir, 'reviewer.md');
    const realLock = path.join(dotfilesDir, 'skills-lock.json');
    const realManifest = path.join(dotfilesDir, 'skill-package.json');
    const secretAuth = path.join(dotfilesDir, 'auth.json');

    writeFileEnsure(
      realSettings,
      JSON.stringify({
        hooks: {
          PreToolUse: [{ command: 'bash -lc "echo ok"' }],
        },
        enabledPlugins: { 'my-symlink-plugin': true },
      })
    );
    writeFileEnsure(realCodexToml, '[profiles.fast]\nmodel = "o3"\n');
    writeFileEnsure(realAgentMd, '---\nname: Symlinked Reviewer\n---\n# Reviewer\n');
    writeFileEnsure(
      realLock,
      JSON.stringify({ skills: { 'locked-sym-skill': { version: '4.5.6', source: 'acme/skills' } } })
    );
    writeFileEnsure(realManifest, JSON.stringify({ name: 'manifest-sym-skill', version: '7.8.9' }));
    writeFileEnsure(secretAuth, JSON.stringify({ enabledPlugins: { 'should-never-read': true }, token: 'secret' }));

    const claudeSettingsLink = path.join(homeDir, '.claude', 'settings.json');
    if (!tryFileSymlink(realSettings, claudeSettingsLink)) {
      t.skip('File symlinks require elevated privileges or Developer Mode in this environment');
      return;
    }

    // 1. readFileBoundedSingleFd itself MUST still reject symlinks
    const directRead = readFileBoundedSingleFd(claudeSettingsLink, 64 * 1024);
    assert.equal(directRead.ok, false, 'readFileBoundedSingleFd must retain its symlink rejection');

    // 2. Link additional ecosystem config/agent/lock/manifest files
    tryFileSymlink(realCodexToml, path.join(homeDir, '.codex', 'config.toml'));
    tryFileSymlink(realAgentMd, path.join(homeDir, '.claude', 'agents', 'reviewer.md'));
    writeFileEnsure(
      path.join(homeDir, '.agents', 'skills', 'locked-sym-skill', 'SKILL.md'),
      '---\nname: locked-sym-skill\ndescription: Uses symlinked lockfile.\n---\n'
    );
    tryFileSymlink(realLock, path.join(homeDir, '.agents', '.skills-lock.json'));
    writeFileEnsure(
      path.join(homeDir, '.agents', 'skills', 'manifest-sym-skill', 'SKILL.md'),
      '---\nname: manifest-sym-skill\ndescription: Uses symlinked package.json.\n---\n'
    );
    tryFileSymlink(realManifest, path.join(homeDir, '.agents', 'skills', 'manifest-sym-skill', 'package.json'));

    // 3. Symlinked workspace settings.json pointing to protected auth.json must be refused
    tryFileSymlink(secretAuth, path.join(cwd, '.claude', 'settings.json'));

    const eco = scanEcosystem({ homeDir, cwd, pathEnv: '' });

    assert.ok(
      eco.hooks.some((h) => h.harness === 'claude' && h.kind === 'hook' && h.event === 'PreToolUse'),
      'Hook from symlinked ~/.claude/settings.json must be scanned'
    );
    assert.ok(
      eco.hooks.some((h) => h.harness === 'claude' && h.kind === 'plugin' && h.name === 'my-symlink-plugin'),
      'Plugin from symlinked ~/.claude/settings.json must be scanned'
    );
    assert.ok(
      eco.hooks.some((h) => h.harness === 'codex' && h.kind === 'plugin' && h.name === 'profile:fast'),
      'Profile from symlinked ~/.codex/config.toml must be scanned'
    );
    assert.ok(
      eco.hooks.some((h) => h.harness === 'claude' && h.kind === 'agent' && h.name === 'Symlinked Reviewer'),
      'Frontmatter name from symlinked Claude agent .md must be scanned'
    );
    assert.equal(
      eco.skills.find((s) => s.name === 'locked-sym-skill')?.installedVersion,
      '4.5.6',
      'Version from symlinked .skills-lock.json must be scanned'
    );
    assert.equal(
      eco.skills.find((s) => s.name === 'manifest-sym-skill')?.version,
      '7.8.9',
      'Version from symlinked skill package.json must be scanned'
    );
    assert.equal(
      eco.hooks.some((h) => h.name === 'should-never-read'),
      false,
      'Symlink pointing to protected auth.json must never be read'
    );

    // 4. Symlink pointing to remote UNC / WSL path (direct AND via ancestor dir symlink) must never be probed
    const wslTarget = '\\\\wsl.localhost\\Ubuntu\\home\\user\\settings.json';
    const agyWslLink = path.join(homeDir, '.gemini', 'antigravity-cli', 'settings.json');
    const wslLinkOk = tryFileSymlink(wslTarget, agyWslLink);
    const wslAncestorDir = path.join(root, 'ancestor-wsl-dir');
    const wslAncestorOk = tryDirSymlink('\\\\wsl.localhost\\Ubuntu\\home\\user', wslAncestorDir);
    const cursorWslViaAncestor = path.join(homeDir, '.cursor', 'hooks.json');
    if (wslAncestorOk) {
      tryFileSymlink(path.join(wslAncestorDir, 'hooks.json'), cursorWslViaAncestor);
    }
    if (wslLinkOk || wslAncestorOk) {
      const probed = [];
      const origRealpath = fs.realpathSync;
      const origStat = fs.statSync;
      const origOpen = fs.openSync;
      fs.realpathSync = (...args) => {
        probed.push(`realpath:${args[0]}`);
        return origRealpath.apply(fs, args);
      };
      fs.statSync = (...args) => {
        probed.push(`stat:${args[0]}`);
        return origStat.apply(fs, args);
      };
      fs.openSync = (...args) => {
        probed.push(`open:${args[0]}`);
        return origOpen.apply(fs, args);
      };
      try {
        scanHooksAndPlugins({ homeDir, cwd });
      } finally {
        fs.realpathSync = origRealpath;
        fs.statSync = origStat;
        fs.openSync = origOpen;
      }
      assert.equal(
        probed.some((entry) => /wsl\.localhost|antigravity-cli[\\/]settings\.json|ancestor-wsl-dir/i.test(entry)),
        false,
        `WSL symlink target (direct or via ancestor dir) must never trigger realpath/stat/open (saw: ${probed.join(', ')})`
      );
    }
    removeLinkIgnore(cursorWslViaAncestor);
    removeLinkIgnore(agyWslLink);
    removeLinkIgnore(wslAncestorDir);
  } finally {
    cleanupSandbox(root, [
      path.join(root, 'ancestor-wsl-dir'),
      path.join(homeDir, '.gemini', 'antigravity-cli', 'settings.json'),
      path.join(homeDir, '.cursor', 'hooks.json'),
    ]);
  }
});

// ── #172: hm skills --diff and TUI diff with symlinked SKILL.md ──

test('#172: hm skills --diff and TUI diff view compare symlinked SKILL.md via resolved path, show original paths, and refuse protected auth files', async (t) => {
  const { root, homeDir, cwd } = makeTempSandbox('hm-172-skill-diff-');
  try {
    const storeDir = path.join(root, 'skill-store');
    const realSkillA = path.join(storeDir, 'v1', 'SKILL.md');
    const realSkillB = path.join(storeDir, 'v2', 'SKILL.md');
    const secretAuth = path.join(storeDir, 'auth.json');

    writeFileEnsure(
      realSkillA,
      '---\nname: sym-diff-skill\nversion: 1.0.0\ndescription: Symlink diff test.\n---\n# Title\nLine alpha\n'
    );
    writeFileEnsure(
      realSkillB,
      '---\nname: sym-diff-skill\nversion: 2.0.0\ndescription: Symlink diff test.\n---\n# Title\nLine beta\n'
    );
    writeFileEnsure(secretAuth, '{"token":"top-secret-value"}\n');

    const agentsSkillFile = path.join(homeDir, '.agents', 'skills', 'sym-diff-skill', 'SKILL.md');
    const claudeSkillFile = path.join(homeDir, '.claude', 'skills', 'sym-diff-skill', 'SKILL.md');

    if (!tryFileSymlink(realSkillA, agentsSkillFile)) {
      t.skip('File symlinks require elevated privileges or Developer Mode in this environment');
      return;
    }
    tryFileSymlink(realSkillB, claudeSkillFile);

    // 1. Protected auth file refusal via resolveSafeDiffReadPath (direct, symlinked, AND intermediate hop through auth.json -> neutral backing file)
    const authLink = path.join(root, 'auth-link-skill', 'SKILL.md');
    tryFileSymlink(secretAuth, authLink);
    assert.equal(resolveSafeDiffReadPath(authLink).ok, false, 'Symlink to auth.json must be refused');
    const correctedLive = resolveSafeDiffReadPath(agentsSkillFile, secretAuth);
    assert.equal(correctedLive.ok, true, 'Live valid SKILL.md must not be vetoed by stale cached preResolvedPath');
    assert.equal(
      path.resolve(correctedLive.readPath).toLowerCase(),
      path.resolve(realSkillA).toLowerCase(),
      'Live walk must return verified current target rather than stale preResolvedPath'
    );
    const neutralBacking = path.join(storeDir, 'neutral-backing.txt');
    writeFileEnsure(neutralBacking, 'secret-payload\n');
    const intermediateAuth = path.join(storeDir, 'chained', 'auth.json');
    tryFileSymlink(neutralBacking, intermediateAuth);
    const hopThroughAuth = path.join(root, 'hop-auth-skill', 'SKILL.md');
    tryFileSymlink(intermediateAuth, hopThroughAuth);
    assert.equal(
      resolveSafeDiffReadPath(hopThroughAuth).ok,
      false,
      'Symlink chain passing through auth.json to a neutrally named file must be refused'
    );
    const hopPreview = previewEcosystemItem({ kind: 'skill', name: 'hop-auth', path: hopThroughAuth });
    assert.equal(hopPreview.protected, true, 'previewEcosystemItem must treat intermediate auth.json hop as protected');
    assert.equal(
      (hopPreview.lines || []).join('\n').includes('secret-payload'),
      false,
      'previewEcosystemItem must never leak contents of file behind intermediate auth.json hop'
    );

    // 1a. Structured config target (e.g. SKILL.md -> settings.json) must be refused for raw diff
    const realSettingsTarget = path.join(storeDir, 'settings.json');
    writeFileEnsure(realSettingsTarget, JSON.stringify({ env: { INTERNAL_VALUE: 'do-not-leak' } }));
    const cfgLinkSkill = path.join(root, 'cfg-link-skill', 'SKILL.md');
    tryFileSymlink(realSettingsTarget, cfgLinkSkill);
    assert.equal(
      resolveSafeDiffReadPath(cfgLinkSkill).ok,
      false,
      'SKILL.md symlink pointing to structured config settings.json must be refused for raw diff'
    );

    // 1a2. Symlink with trailing directory syntax pointing to a regular file must fail (ENOTDIR)
    const trailingDirTestDir = path.join(root, 'trailing-dir-skill');
    writeFileEnsure(path.join(trailingDirTestDir, 'target.md'), '# Regular file\n');
    const trailingSlashLink = path.join(trailingDirTestDir, 'SKILL.md');
    if (tryFileSymlink(`target.md${path.sep}`, trailingSlashLink)) {
      assert.equal(
        resolveSafeDiffReadPath(trailingSlashLink).ok,
        false,
        'Symlink with trailing separator pointing to a regular file must be rejected'
      );
    }

    // 1b. Relative symlink target inside a symlinked skill directory resolves against the physical parent
    const physicalPkgDir = path.join(storeDir, 'pkg');
    const physicalShared = path.join(physicalPkgDir, 'shared.md');
    const physicalSkillDir = path.join(physicalPkgDir, 'nested-skill');
    writeFileEnsure(physicalShared, '---\nname: rel-parent\n---\n# Shared from physical parent\n');
    tryFileSymlink(path.join('..', 'shared.md'), path.join(physicalSkillDir, 'SKILL.md'));
    const linkedRelSkillDir = path.join(root, 'installed-skills', 'rel-parent');
    if (tryDirSymlink(physicalSkillDir, linkedRelSkillDir)) {
      const relResolved = resolveSafeDiffReadPath(path.join(linkedRelSkillDir, 'SKILL.md'));
      assert.equal(relResolved.ok, true, 'Relative symlink from symlinked dir should resolve');
      assert.equal(
        path.resolve(relResolved.readPath).toLowerCase(),
        path.resolve(physicalShared).toLowerCase(),
        'Relative .. symlink must resolve against physical parent dir, not logical symlink parent'
      );
    }

    // 1c. Repointed symlink resolves live target instead of serving stale cached preResolvedPath
    const repointTargetNew = path.join(storeDir, 'repointed-new.md');
    writeFileEnsure(repointTargetNew, '# New version\n');
    const repointLink = path.join(root, 'repoint-skill', 'SKILL.md');
    tryFileSymlink(repointTargetNew, repointLink);
    const liveResolved = resolveSafeDiffReadPath(repointLink, realSkillA);
    assert.equal(liveResolved.ok, true);
    assert.equal(
      path.resolve(liveResolved.readPath).toLowerCase(),
      path.resolve(repointTargetNew).toLowerCase(),
      'resolveSafeDiffReadPath must follow live symlink target instead of serving stale preResolvedPath'
    );

    // 2. CLI `hm skills --diff sym-diff-skill --json`
    const env = {
      ...process.env,
      HOME: homeDir,
      USERPROFILE: homeDir,
      LOCALAPPDATA: path.join(homeDir, 'AppData', 'Local'),
      APPDATA: path.join(homeDir, 'AppData', 'Roaming'),
      XDG_CONFIG_HOME: path.join(homeDir, '.config'),
      XDG_CACHE_HOME: path.join(homeDir, '.cache'),
      HM_CONFIG_DIR: path.join(root, 'hm-cfg'),
      NO_COLOR: '1',
    };
    const jsonOut = execFileSync(process.execPath, [BIN_HM, 'skills', '--diff', 'sym-diff-skill', '--json'], {
      cwd,
      env,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const parsed = JSON.parse(jsonOut);
    assert.equal(parsed.ok, true, `hm skills --diff --json should succeed for symlinked SKILL.md: ${jsonOut}`);
    assert.equal(parsed.identical, false);
    assert.equal(parsed.duplicateStatus, 'override');
    assert.equal(parsed.left.path, agentsSkillFile, 'JSON left.path must show original path');
    assert.equal(parsed.right.path, claudeSkillFile, 'JSON right.path must show original path');
    const agentsSuffix = path.join('.agents', 'skills', 'sym-diff-skill', 'SKILL.md');
    const claudeSuffix = path.join('.claude', 'skills', 'sym-diff-skill', 'SKILL.md');
    assert.ok(parsed.unifiedDiff.includes(agentsSuffix), `Unified diff header must show original left path: ${parsed.unifiedDiff}`);
    assert.ok(parsed.unifiedDiff.includes(claudeSuffix), `Unified diff header must show original right path: ${parsed.unifiedDiff}`);
    assert.equal(parsed.unifiedDiff.includes('skill-store'), false, 'Unified diff header must show original path, not symlink target');
    assert.ok(parsed.unifiedDiff.includes('-Line alpha'), 'Unified diff must include removed line');
    assert.ok(parsed.unifiedDiff.includes('+Line beta'), 'Unified diff must include added line');

    // 3. CLI text output
    const textOut = execFileSync(process.execPath, [BIN_HM, 'skills', '--diff', 'sym-diff-skill'], {
      cwd,
      env,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    assert.ok(textOut.includes(agentsSuffix), `Text diff must show original left path: ${textOut}`);
    assert.ok(textOut.includes(claudeSuffix), `Text diff must show original right path: ${textOut}`);
    assert.equal(textOut.includes('skill-store'), false, 'Text diff must show original path, not symlink target');
    assert.ok(textOut.includes('-Line alpha') && textOut.includes('+Line beta'));

    // 4. TUI diff view handles symlinked SKILL.md cleanly and preserves original paths
    const eco = scanEcosystem({ homeDir, cwd, pathEnv: '' });
    const tty = createMockTty({ cols: 120, rows: 34 });
    const services = {
      scanHostHarnesses: async () => ({ harnesses: [], artifacts: [] }),
      scanHostHarnessesFast: async () => ({ harnesses: [], artifacts: [] }),
      scanInstalledUtilitiesAsync: async () => [],
      scanDesktopApps: () => ({ all: [], installed: [] }),
      scanRunningProcesses: () => ({ byHarness: new Map(), byApp: new Map(), processes: [], wslVm: null }),
      attachDiskFootprints: () => {},
      scanEcosystem: () => eco,
      checkLatestVersions: async () => ({}),
      checkUtilityLatestVersions: async () => ({}),
      checkSelfUpdate: async () => ({ updateAvailable: false }),
      listWslDistros: async () => ({ available: false, distros: [] }),
      loadWslCache: () => ({}),
      refreshRemoteRegistry: async () => ({ ok: false }),
    };
    let ctl = null;
    try {
      ctl = await runTui({
        stdin: tty.stdin,
        stdout: tty.stdout,
        signalTarget: tty.signalTarget,
        exitFn: tty.exitFn,
        env: { HM_NO_WELCOME: '1' },
        escapeCodeTimeout: 10,
        services,
      });
      const deadline = Date.now() + 5000;
      while ((ctl.state.loading || !(ctl.state.ecosystem?.skills?.length > 0)) && Date.now() < deadline) {
        await flush(20);
      }
      ctl.state.tab = 0;
      ctl.state.tabFilter.installed = 'skill';
      ctl.state.selected[0] = 0;
      ctl.render();

      tty.stdin.write('v');
      await flush(40);

      assert.ok(ctl.state.diffModal, 'Pressing v on symlinked multi-copy skill must open diffModal');
      assert.equal(ctl.state.diffModal.diffResult?.ok, true, 'TUI diffModal must read symlinked SKILL.md cleanly');
      assert.equal(ctl.state.diffModal.diffResult?.identical, false);
      assert.equal(
        ctl.state.diffModal.diffResult?.leftPath,
        agentsSkillFile,
        'TUI diffResult.leftPath must preserve original path'
      );
      assert.equal(
        ctl.state.diffModal.diffResult?.rightPath,
        claudeSkillFile,
        'TUI diffResult.rightPath must preserve original path'
      );
      const rendered = stripAnsi(renderFrame(ctl.state, 120, 34));
      assert.ok(
        rendered.includes('Line alpha') && rendered.includes('Line beta'),
        `TUI diffModal must render diff content:\n${rendered}`
      );
      assert.equal(rendered.includes('Left read error'), false, 'TUI diffModal must not show left read error');
      assert.equal(rendered.includes('Right read error'), false, 'TUI diffModal must not show right read error');
      assert.equal(rendered.includes('skill-store'), false, 'TUI diffModal must not leak symlink target path');
    } finally {
      ctl?.exitAltScreen?.();
    }
  } finally {
    rmTemp(root);
  }
});
