// #718: empty-catch baseline burned down to zero, and WSL writer reports failed aside-copy removal.
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { checkEmptyCatches, loadEmptyCatchBaseline } from '../../scripts/lib/empty-catch.mjs';
import { withoutV8Coverage } from '../../scripts/lib/v8-coverage-env.mjs';
import { buildWslDotfilesWriterScript, syncWslDotfiles } from '../../src/dotfiles.js';
import { cmdDotfiles } from '../../src/cli/dotfiles.js';
import { rmTemp } from '../helpers/rm-temp.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

const FAKE_WSL_EXE = 'C:\\Windows\\System32\\wsl.exe';
const FAKE_SYSTEM_ROOT_FS = {
  realpathSync: Object.assign(() => 'C:\\Windows', { native: () => 'C:\\Windows' }),
  statSync: (p) => {
    if (p === FAKE_WSL_EXE) return { isFile: () => true };
    throw Object.assign(new Error(`ENOENT: ${p}`), { code: 'ENOENT' });
  },
};

function makeSandbox(t) {
  const raw = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-718-empty-catch-'));
  const root = fs.realpathSync.native(raw);
  t.after(() => rmTemp(root));
  const homeDir = path.join(root, 'home');
  const wslHome = path.join(root, 'wsl-home');
  const opts = {
    homeDir,
    configDir: path.join(root, 'config', 'harness-mgr'),
    backupDir: path.join(root, 'backups'),
    xdgConfigHome: path.join(homeDir, '.config'),
    appData: path.join(root, 'appdata'),
    localAppData: path.join(root, 'localappdata'),
  };
  for (const d of [homeDir, wslHome, opts.configDir, opts.backupDir, opts.xdgConfigHome, opts.appData, opts.localAppData]) {
    fs.mkdirSync(d, { recursive: true });
  }
  return { root, homeDir, wslHome, opts };
}

function writeFile(filePath, text) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, text, 'utf8');
}

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function extractWriterSource() {
  const cmd = buildWslDotfilesWriterScript();
  assert.ok(cmd.startsWith("node -e '") && cmd.endsWith("'"), 'writer script must be single-quoted node -e');
  return cmd.slice("node -e '".length, -1).replace(/'\\''/g, "'");
}

function writeUnlinkFaultPreload(dir) {
  const preloadPath = path.join(dir, 'unlink-fault-preload.cjs');
  const code = [
    'const fs = require("node:fs");',
    'const path = require("node:path");',
    'const origUnlink = fs.unlinkSync;',
    'const faultCode = process.env.HM_TEST_ORIG_UNLINK_CODE || "";',
    'fs.unlinkSync = function patchedUnlinkSync(p) {',
    '  const base = path.basename(String(p));',
    '  if (faultCode && base.startsWith(".hm-dotfiles.") && base.endsWith(".orig")) {',
    '    throw Object.assign(new Error(faultCode + ": simulated unlink failure"), { code: faultCode });',
    '  }',
    '  return origUnlink.apply(this, arguments);',
    '};',
    '',
  ].join('\n');
  fs.writeFileSync(preloadPath, code, 'utf8');
  return preloadPath;
}

function runWslWriterNode({ wslHome, preloadPath, req, unlinkCode = '' }) {
  const env = {
    ...withoutV8Coverage(),
    HOME: wslHome,
    USERPROFILE: wslHome,
    HM_TEST_ORIG_UNLINK_CODE: unlinkCode,
  };
  const args = preloadPath ? ['-r', preloadPath, '-e', extractWriterSource()] : ['-e', extractWriterSource()];
  const res = spawnSync(process.execPath, args, {
    env,
    input: JSON.stringify(req),
    encoding: 'utf8',
    shell: false,
    windowsHide: true,
  });
  return {
    status: res.status,
    stdout: res.stdout,
    stderr: res.stderr,
    out: res.stdout ? JSON.parse(res.stdout) : null,
  };
}

test('#718 baseline: scripts/empty-catch-baseline.json is empty and bin/+src/ have zero unexplained empty catches', () => {
  const loaded = loadEmptyCatchBaseline(REPO_ROOT);
  assert.deepEqual(loaded.errors, []);
  assert.equal(loaded.files.size, 0, 'all baselined files must be audited and removed');

  const files = [];
  const walk = (dir) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, ent.name);
      if (ent.isDirectory()) walk(p);
      else if (/\.m?js$/.test(ent.name)) files.push(p);
    }
  };
  walk(path.join(REPO_ROOT, 'bin'));
  walk(path.join(REPO_ROOT, 'src'));

  const res = checkEmptyCatches({ repoRoot: REPO_ROOT, files, baseline: new Map() });
  assert.equal(res.ok, true, res.errors.join('\n'));
  assert.equal(res.unexplained, 0);
  assert.deepEqual(res.errors, []);
});

test('#718 WSL writer: reports failed aside-copy removal through its result protocol', async (t) => {
  for (const code of ['EACCES', 'EIO']) {
    await t.test(`${code} after successful write emits warning and keeps aside copy`, (t) => {
      const sb = makeSandbox(t);
      const preloadPath = writeUnlinkFaultPreload(sb.root);
      const target = path.join(sb.wslHome, '.claude', 'CLAUDE.md');
      writeFile(target, '# Original WSL rules\n');

      const res = runWslWriterNode({
        wslHome: sb.wslHome,
        preloadPath,
        unlinkCode: code,
        req: {
          rel: '.claude/CLAUDE.md',
          action: 'update',
          b64: Buffer.from('# Updated host rules\n', 'utf8').toString('base64'),
          expectSha: sha256(fs.readFileSync(target)),
          stamp: 't718',
        },
      });

      assert.equal(res.status, 0, res.stderr || res.stdout);
      assert.equal(res.out.ok, true);
      assert.ok(typeof res.out.backupPath === 'string' && res.out.backupPath.length > 0);
      assert.match(res.out.warning, new RegExp(`kept at .*\\.hm-dotfiles\\..*\\.orig \\(${code}\\)`));
      const keptPath = res.out.warning.match(/kept at (.*) \(/)[1];
      assert.equal(fs.readFileSync(keptPath, 'utf8'), '# Original WSL rules\n');
      assert.equal(fs.readFileSync(target, 'utf8'), '# Updated host rules\n');
      assert.equal(fs.readFileSync(res.out.backupPath, 'utf8'), '# Original WSL rules\n');
    });
  }

  for (const code of ['ENOENT', 'ENOTDIR']) {
    await t.test(`${code} (already gone) stays benign with no warning`, (t) => {
      const sb = makeSandbox(t);
      const preloadPath = writeUnlinkFaultPreload(sb.root);
      const target = path.join(sb.wslHome, '.claude', 'CLAUDE.md');
      writeFile(target, '# Original WSL rules\n');

      const res = runWslWriterNode({
        wslHome: sb.wslHome,
        preloadPath,
        unlinkCode: code,
        req: {
          rel: '.claude/CLAUDE.md',
          action: 'update',
          b64: Buffer.from('# Updated host rules\n', 'utf8').toString('base64'),
          expectSha: sha256(fs.readFileSync(target)),
          stamp: 't718-benign',
        },
      });

      assert.equal(res.status, 0, res.stderr || res.stdout);
      assert.equal(res.out.ok, true);
      assert.equal('warning' in res.out, false);
      assert.equal(fs.readFileSync(target, 'utf8'), '# Updated host rules\n');
    });
  }

  await t.test('clean write emits no warning and leaves no aside copy', (t) => {
    const sb = makeSandbox(t);
    const target = path.join(sb.wslHome, '.claude', 'CLAUDE.md');
    writeFile(target, '# Original WSL rules\n');

    const res = runWslWriterNode({
      wslHome: sb.wslHome,
      preloadPath: null,
      req: {
        rel: '.claude/CLAUDE.md',
        action: 'update',
        b64: Buffer.from('# Clean host rules\n', 'utf8').toString('base64'),
        expectSha: sha256(fs.readFileSync(target)),
        stamp: 't718-clean',
      },
    });

    assert.equal(res.status, 0, res.stderr || res.stdout);
    assert.equal(res.out.ok, true);
    assert.equal('warning' in res.out, false);
    const leftovers = fs.readdirSync(path.join(sb.wslHome, '.claude')).filter((n) => n.startsWith('.hm-dotfiles.'));
    assert.deepEqual(leftovers, []);
  });

  await t.test('putBack reports failed aside-copy removal on rollback', (t) => {
    const sb = makeSandbox(t);
    const preloadPath = writeUnlinkFaultPreload(sb.root);
    const target = path.join(sb.wslHome, '.claude', 'CLAUDE.md');
    writeFile(target, '# Original WSL rules\n');

    const res = runWslWriterNode({
      wslHome: sb.wslHome,
      preloadPath,
      unlinkCode: 'EACCES',
      req: {
        rel: '.claude/CLAUDE.md',
        action: 'update',
        b64: Buffer.from('# Stale attempt\n', 'utf8').toString('base64'),
        expectSha: '0'.repeat(64),
        stamp: 't718-rollback',
      },
    });

    assert.equal(res.status, 1);
    assert.equal(res.out.ok, false);
    assert.match(res.out.error, /changed-since-probe/);
    assert.match(res.out.error, /aside-copy-left-at .*\.hm-dotfiles\..*\.orig \(EACCES\)/);
    assert.equal(fs.readFileSync(target, 'utf8'), '# Original WSL rules\n');
  });
});

test('#718 syncWslDotfiles and CLI propagate WSL writer aside-copy warnings', async (t) => {
  await t.test('syncWslDotfiles propagates warning from WSL writer protocol', async (t) => {
    const sb = makeSandbox(t);
    const preloadPath = writeUnlinkFaultPreload(sb.root);
    writeFile(path.join(sb.homeDir, '.claude', 'CLAUDE.md'), '# Host rules\n');
    const wslTarget = path.join(sb.wslHome, '.claude', 'CLAUDE.md');
    writeFile(wslTarget, '# Old WSL rules\n');
    const oldRaw = fs.readFileSync(wslTarget);

    const wslAdapter = {
      async listDistros() {
        return { available: true, distros: [{ name: 'Ubuntu', state: 'Running', running: true }] };
      },
      async probeDistro() {
        return {
          ok: true,
          home: sb.wslHome,
          files: {
            'rules/claude/CLAUDE.md': {
              wslRel: '.claude/CLAUDE.md',
              sha256: sha256(oldRaw),
              b64: oldRaw.toString('base64'),
            },
          },
          statuses: { 'rules/claude/CLAUDE.md': 'ok' },
          dirs: {},
        };
      },
    };
    const wslExecWithStdin = async (_cmd, _args, input) => {
      const r = runWslWriterNode({
        wslHome: sb.wslHome,
        preloadPath,
        unlinkCode: 'EACCES',
        req: JSON.parse(input),
      });
      return { code: r.status, stdout: r.stdout, stderr: r.stderr, error: null };
    };

    const res = await syncWslDotfiles({
      ...sb.opts,
      wslAdapter,
      wslExecWithStdin,
      systemRootFs: FAKE_SYSTEM_ROOT_FS,
    });

    assert.equal(res.ok, true, JSON.stringify(res.errors));
    assert.equal(res.synced.length, 1);
    assert.ok(typeof res.synced[0].asidePath === 'string' && res.synced[0].asidePath.endsWith('.orig'));
    assert.match(res.synced[0].warning, /kept at .*\.hm-dotfiles\..*\.orig \(EACCES\)/);
    assert.equal(res.wslBackups.length, 1);
  });

  await t.test('syncWslDotfiles preserves asidePath with consecutive spaces and >300-char WSL paths without truncation', async (t) => {
    const sb = makeSandbox(t);
    const preloadPath = writeUnlinkFaultPreload(sb.root);
    writeFile(path.join(sb.homeDir, '.claude', 'CLAUDE.md'), '# Host rules\n');
    const spacedWslHome = path.join(sb.root, 'wsl  spaced');
    const wslTarget = path.join(spacedWslHome, '.claude', 'CLAUDE.md');
    writeFile(wslTarget, '# Old WSL rules\n');
    const oldRaw = fs.readFileSync(wslTarget);

    const wslAdapter = {
      async listDistros() {
        return { available: true, distros: [{ name: 'Ubuntu', state: 'Running', running: true }] };
      },
      async probeDistro() {
        return {
          ok: true,
          home: spacedWslHome,
          files: {
            'rules/claude/CLAUDE.md': {
              wslRel: '.claude/CLAUDE.md',
              sha256: sha256(oldRaw),
              b64: oldRaw.toString('base64'),
            },
          },
          statuses: { 'rules/claude/CLAUDE.md': 'ok' },
          dirs: {},
        };
      },
    };
    const wslExecWithStdin = async (_cmd, _args, input) => {
      const r = runWslWriterNode({
        wslHome: spacedWslHome,
        preloadPath,
        unlinkCode: 'EACCES',
        req: JSON.parse(input),
      });
      return { code: r.status, stdout: r.stdout, stderr: r.stderr, error: null };
    };

    const res = await syncWslDotfiles({
      ...sb.opts,
      wslAdapter,
      wslExecWithStdin,
      systemRootFs: FAKE_SYSTEM_ROOT_FS,
    });

    assert.equal(res.ok, true, JSON.stringify(res.errors));
    const item = res.synced[0];
    assert.ok(item.asidePath.includes('wsl  spaced'), `consecutive spaces lost: ${item.asidePath}`);
    assert.ok(item.asidePath.endsWith('.orig'), `filename truncated: ${item.asidePath}`);
    assert.ok(fs.existsSync(item.asidePath), `asidePath does not exist: ${item.asidePath}`);
    assert.ok(item.warning.includes(item.asidePath), `warning lost exact asidePath: ${item.warning}`);

    // Also verify a >300-char Linux WSL path returned over the writer protocol is never truncated.
    const longLinuxAside = `/home/dev/${'segment  one/'.repeat(28)}.claude/.hm-dotfiles.99.abcdef123456.orig`;
    assert.ok(longLinuxAside.length > 350);
    const longRes = await syncWslDotfiles({
      ...sb.opts,
      wslAdapter,
      wslExecWithStdin: async () => ({
        code: 0,
        stdout: JSON.stringify({
          ok: true,
          backupPath: '/home/dev/.local/state/harness-mgr/dotfiles-wsl-backups/t/CLAUDE.md',
          asidePath: longLinuxAside,
          asideError: 'EACCES',
          warning: `The replaced original could not be removed and is kept at ${longLinuxAside} (EACCES).`,
        }),
        stderr: '',
        error: null,
      }),
      systemRootFs: FAKE_SYSTEM_ROOT_FS,
    });
    assert.equal(longRes.ok, true, JSON.stringify(longRes.errors));
    assert.equal(longRes.synced[0].asidePath, longLinuxAside);
    assert.ok(longRes.synced[0].warning.includes(longLinuxAside));
  });

  await t.test('CLI `hm dotfiles link --wsl` prints WSL synced warnings even on partial failure', async (t) => {
    const sb = makeSandbox(t);
    writeFile(path.join(sb.homeDir, '.claude', 'CLAUDE.md'), '# Host claude\n');
    writeFile(path.join(sb.homeDir, '.codex', 'AGENTS.md'), '# Host codex\n');
    const oldClaude = '# Old WSL claude\n';
    const oldCodex = '# Old WSL codex\n';

    const savedEnv = {};
    const envOverrides = {
      HOME: sb.homeDir,
      USERPROFILE: sb.homeDir,
      HM_CONFIG_DIR: sb.opts.configDir,
      HM_BACKUP_DIR: sb.opts.backupDir,
      XDG_CONFIG_HOME: sb.opts.xdgConfigHome,
      APPDATA: sb.opts.appData,
      LOCALAPPDATA: sb.opts.localAppData,
    };
    for (const [k, v] of Object.entries(envOverrides)) {
      savedEnv[k] = process.env[k];
      process.env[k] = v;
    }
    const savedExitCode = process.exitCode;
    const savedLog = console.log;
    const savedErr = console.error;
    const stdoutLines = [];
    const stderrLines = [];
    console.log = (...a) => stdoutLines.push(a.join(' '));
    console.error = (...a) => stderrLines.push(a.join(' '));
    t.after(() => {
      console.log = savedLog;
      console.error = savedErr;
      process.exitCode = savedExitCode;
      for (const [k, v] of Object.entries(savedEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    });

    const wslAdapter = {
      async listDistros() {
        return { available: true, distros: [{ name: 'Ubuntu', state: 'Running', running: true }] };
      },
      async probeDistro() {
        return {
          ok: true,
          home: '/home/dev',
          files: {
            'rules/claude/CLAUDE.md': {
              wslRel: '.claude/CLAUDE.md',
              sha256: sha256(Buffer.from(oldClaude, 'utf8')),
              b64: Buffer.from(oldClaude, 'utf8').toString('base64'),
            },
            'rules/codex/AGENTS.md': {
              wslRel: '.codex/AGENTS.md',
              sha256: sha256(Buffer.from(oldCodex, 'utf8')),
              b64: Buffer.from(oldCodex, 'utf8').toString('base64'),
            },
          },
          statuses: { 'rules/claude/CLAUDE.md': 'ok', 'rules/codex/AGENTS.md': 'ok' },
          dirs: {},
        };
      },
      async backupFile(_distro, rel) {
        return { ok: true, backupPath: `/home/dev/.local/state/harness-mgr/dotfiles-wsl-backups/t/${path.basename(rel)}` };
      },
      async writeFile(_distro, rel) {
        if (rel === '.claude/CLAUDE.md') {
          return {
            ok: true,
            asidePath: '/home/dev/.claude/.hm-dotfiles.1.orig',
            warning: 'The replaced original could not be removed and is kept at /home/dev/.claude/.hm-dotfiles.1.orig (EACCES).',
          };
        }
        return { ok: false, error: 'simulated second write failure' };
      },
    };

    await assert.rejects(
      () =>
        cmdDotfiles({
          positional: ['link'],
          flags: new Set(['--wsl', '--yes']),
          wslAdapter,
        }),
      (err) =>
        err?.code === 'PARTIAL_FAILURE' &&
        Array.isArray(err?.details?.warnings) &&
        err.details.warnings.length === 1 &&
        err.details.warnings[0].asidePath === '/home/dev/.claude/.hm-dotfiles.1.orig'
    );
    assert.ok(stderrLines.some((l) => /Warning \(Ubuntu\): .*\.hm-dotfiles\.1\.orig \(EACCES\)/.test(l)), stderrLines.join('\n'));
  });

  await t.test('CLI `hm dotfiles link --wsl` prints WSL synced warnings to stderr', async (t) => {
    const sb = makeSandbox(t);
    writeFile(path.join(sb.homeDir, '.claude', 'CLAUDE.md'), '# Host rules\n');
    const oldText = '# Old WSL rules\n';

    const savedEnv = {};
    const envOverrides = {
      HOME: sb.homeDir,
      USERPROFILE: sb.homeDir,
      HM_CONFIG_DIR: sb.opts.configDir,
      HM_BACKUP_DIR: sb.opts.backupDir,
      XDG_CONFIG_HOME: sb.opts.xdgConfigHome,
      APPDATA: sb.opts.appData,
      LOCALAPPDATA: sb.opts.localAppData,
    };
    for (const [k, v] of Object.entries(envOverrides)) {
      savedEnv[k] = process.env[k];
      process.env[k] = v;
    }
    const savedLog = console.log;
    const savedErr = console.error;
    const stdoutLines = [];
    const stderrLines = [];
    console.log = (...a) => stdoutLines.push(a.join(' '));
    console.error = (...a) => stderrLines.push(a.join(' '));
    t.after(() => {
      console.log = savedLog;
      console.error = savedErr;
      for (const [k, v] of Object.entries(savedEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    });

    const wslAdapter = {
      async listDistros() {
        return { available: true, distros: [{ name: 'Ubuntu', state: 'Running', running: true }] };
      },
      async probeDistro() {
        return {
          ok: true,
          home: '/home/dev',
          files: {
            'rules/claude/CLAUDE.md': {
              wslRel: '.claude/CLAUDE.md',
              sha256: sha256(Buffer.from(oldText, 'utf8')),
              b64: Buffer.from(oldText, 'utf8').toString('base64'),
            },
          },
          statuses: { 'rules/claude/CLAUDE.md': 'ok' },
          dirs: {},
        };
      },
      async backupFile() {
        return { ok: true, backupPath: '/home/dev/.local/state/harness-mgr/dotfiles-wsl-backups/t/CLAUDE.md' };
      },
      async writeFile() {
        return {
          ok: true,
          warning: 'The replaced original could not be removed and is kept at /home/dev/.claude/.hm-dotfiles.1.orig (EACCES).',
        };
      },
    };

    await cmdDotfiles({
      positional: ['link'],
      flags: new Set(['--wsl', '--yes']),
      wslAdapter,
    });

    assert.ok(stderrLines.some((l) => /Warning \(Ubuntu\): .*\.hm-dotfiles\.1\.orig \(EACCES\)/.test(l)), stderrLines.join('\n'));
  });
});
