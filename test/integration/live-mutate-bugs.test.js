import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { runDoctorDiagnostics } from '../../src/doctor.js';
import { computeInMemoryDoctorDiagnostics, mergeDoctorDiagnostics } from '../../src/doctor-worker.js';
import { planDoctorFixes, applyDoctorFix, windowsUserPathEntries } from '../../src/doctor-fixers.js';
import { getHarnessById } from '../../src/catalog.js';
import { CACHE_COORD_DIR_NAME } from '../../src/coord-parents.js';
import { doctorItemAllowsAddPath } from '../../src/tui/keypress.js';
import { rmTemp } from '../helpers/rm-temp.js';
import { isolateDoctorStore } from '../helpers/doctor-store.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

function tempDir(t, parent = os.tmpdir()) {
  const dir = fs.mkdtempSync(path.join(parent, 'hm-live-bugs-'));
  t.after(() => rmTemp(dir));
  return dir;
}

test('#380 refresh reports the failing harness and preserves installed, catalog and cache exit codes', (t) => {
  const win = process.platform === 'win32';
  const home = win ? fs.realpathSync.native(tempDir(t, os.userInfo().homedir)) : tempDir(t);
  const bin = path.join(home, 'bin');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, win ? 'codex.cmd' : 'codex'), win ? '@echo 1.0.0\r\n' : '#!/bin/sh\necho 1.0.0\n', { mode: 0o755 });

  const program = `
    import fs from 'node:fs';
    import os from 'node:os';
    import { mock } from 'node:test';
    import { pinSharedAncestorTimes } from './test/helpers/coord-ancestors.js';
    if (process.platform === 'win32') {
      // Windows locks use the account profile even when USERPROFILE points at the fixture.
      // Keep sibling workers' lock churn out of the profile and its ancestry checks.
      const profile = process.env.USERPROFILE;
      const account = os.userInfo();
      mock.method(os, 'userInfo', () => ({ ...account, homedir: profile }));
      pinSharedAncestorTimes({ mock }, profile);
    }
    const { cmdRefresh } = await import('./src/cli/status.js');
    const catalog = fs.readFileSync('./catalog/registry.json', 'utf8');
    const mode = process.env.CHECK_MODE;
    globalThis.fetch = async (input) => {
      const url = new URL(input);
      if (url.href === 'https://raw.githubusercontent.com/littledog-inds/harness-mgr-data/main/registry.json') {
        return new Response(catalog, { status: mode === 'registry' ? 503 : 200 });
      }
      if (url.hostname === 'registry.npmjs.org') {
        if (url.pathname === '/cline/latest' && mode === 'catalog') return new Response(null, { status: 404 });
        if (decodeURIComponent(url.pathname) === '/@openai/codex/latest' && mode === 'installed') return new Response(null, { status: 429 });
        return Response.json({ version: '1.0.0' });
      }
      if (url.hostname === 'pypi.org') return Response.json({ info: { version: '1.0.0' } });
      if (url.hostname === 'api.github.com') return Response.json({
        tag_name: 'v1.0.0', html_url: 'https://github.com/littledog-inds/harness-mgr/releases/tag/v1.0.0',
      });
      throw new Error('Unexpected URL ' + url);
    };
    await cmdRefresh({
      flags: new Set(process.env.TEXT_MODE ? [] : ['--json']),
      debugLog() {},
      discoveryRoots: { pathDirs: [process.env.PATH] },
    });
  `;
  function refresh(mode, json = true) {
    const env = {
      HOME: home, USERPROFILE: home, PATH: bin, LOCALAPPDATA: home, APPDATA: home,
      XDG_CONFIG_HOME: home, XDG_CACHE_HOME: home, NO_COLOR: '1', CHECK_MODE: mode,
      ...(win ? { SystemRoot: process.env.SystemRoot, PATHEXT: '.EXE;.CMD;.BAT' } : {}),
      ...(!json ? { TEXT_MODE: '1' } : {}),
    };
    const res = spawnSync(process.execPath, ['--input-type=module', '-e', program], {
      cwd: root, env, encoding: 'utf8', shell: false, timeout: 30000,
    });
    assert.ifError(res.error);
    assert.equal(res.signal, null);
    return { status: res.status, output: json ? JSON.parse(res.stdout) : res.stdout };
  }

  // Factory's droid is a native binary versioned by Factory's scoped npm package (#632); the unscoped
  // npm package "droid" has a different original owner and must not be the source.
  assert.deepEqual(getHarnessById('droid').latestSource, { type: 'npm', pkg: '@factory/cli' });
  const clean = refresh('none');
  assert.equal(clean.status, 0, JSON.stringify(clean.output));
  assert.equal(clean.output.selfUpdate.persisted, true);
  assert.ok(fs.statSync(path.join(home, 'harness-mgr', 'self-update-cache.json')).isFile());
  if (win) assert.ok(fs.statSync(path.join(home, CACHE_COORD_DIR_NAME)).isDirectory());
  assert.equal(clean.output.harnesses.failedChecks, 0);
  assert.deepEqual(clean.output.harnesses.failedHarnesses, []);

  const partial = refresh('catalog');
  assert.equal(partial.status, 0, JSON.stringify(partial.output));
  assert.equal(partial.output.ok, true);
  assert.equal(partial.output.harnesses.installed, 1);
  assert.equal(partial.output.harnesses.failedChecks, 1);
  assert.deepEqual(partial.output.harnesses.failedHarnesses, [{ id: 'cline', installed: false, error: 'HTTP 404' }]);
  const warning = refresh('catalog', false);
  assert.equal(warning.status, 0);
  assert.match(warning.output, /Catalog warning: 1 version check\(s\) failed \(cline\)/);

  const installed = refresh('installed');
  assert.equal(installed.status, 1);
  assert.equal(installed.output.ok, false);
  assert.equal(installed.output.harnesses.cachedFallbacks, 1);
  assert.deepEqual(installed.output.harnesses.failedHarnesses, [{ id: 'codex', installed: true, error: 'HTTP 429' }]);
  const registry = refresh('registry');
  assert.equal(registry.status, 1);
  assert.equal(registry.output.registry.ok, false);
  assert.deepEqual(registry.output.harnesses.failedHarnesses, []);

  const cacheFile = path.join(home, 'harness-mgr', 'version-cache.json');
  fs.unlinkSync(cacheFile);
  fs.mkdirSync(cacheFile);
  const cache = refresh('catalog');
  assert.equal(cache.status, 1);
  assert.equal(cache.output.harnesses.cachePersisted, false);
});

function inventory(dir, binaryPath) {
  return {
    harnesses: [{ id: 'test', installed: true, inPath: false, activeDir: dir, addToPathAction: { dir } }],
    ecosystem: { lsps: [{ id: 'test-lsp', name: 'test-lsp', inPath: false, path: binaryPath }] },
  };
}

async function checkRestart(diag, keys) {
  const items = keys.map((key) => {
    const item = diag.items.find((it) => it.key === key);
    assert.equal(item?.kind, 'path-pending-restart', key);
    assert.equal(item.severity, 'info');
    assert.equal(item.fixTier, 'manual-guided');
    assert.match(item.title, /pending shell restart/);
    assert.deepEqual(item.actions, []);
    return item;
  });
  const plans = await planDoctorFixes({ items }, { safeOnly: true });
  assert.equal(plans.skipped.length, keys.length);
  assert.deepEqual(plans.planned, []);
  assert.deepEqual(plans.failed, []);
}

test('#381 reads Windows PATH once, expands user variables and preserves unresolved findings', async (t) => {
  const home = tempDir(t);
  const dir = 'C:\\Tools\\bin';
  const live = inventory(dir, path.win32.join(dir, 'lsp.exe'));
  const opts = { ...live, homeDir: home, cwd: home, configFiles: [], platform: 'win32',
    pathEnv: 'C:\\Gone;C:\\Gone', env: { tools: 'C:\\Tools' } };
  let reads = 0;
  const diag = runDoctorDiagnostics({ ...opts, readUserPath() {
    reads++;
    return { value: '"%TOOLS%/Bin/"', kind: 'ExpandString' };
  } });
  assert.equal(reads, 1);
  await checkRestart(diag, ['path:test', 'lsp-off-path:test-lsp', 'path-hygiene:dead', 'path-hygiene:duplicates']);

  for (const readUserPath of [
    () => ({ value: '%TOOLS%\\Bin;C:\\Gone;C:\\Gone', kind: 'String' }),
    () => ({ value: '', machine: 'C:\\Gone;C:\\Gone' }),
    () => { throw new Error('Registry unavailable'); },
  ]) {
    const res = runDoctorDiagnostics({ ...opts, readUserPath });
    assert.equal(res.items.filter((it) => it.kind === 'path-pending-restart').length, 0);
    assert.equal(res.items.find((it) => it.key === 'path:test').fixTier, 'safe-auto');
    assert.equal(res.items.find((it) => it.key === 'lsp-off-path:test-lsp').fixTier, 'safe-auto');
  }

  // An installer that wrote Machine PATH must not cause a second User PATH entry.
  const machine = runDoctorDiagnostics({ ...opts, readUserPath: () => ({ value: '', machine: 'c:\\tools\\BIN' }) });
  await checkRestart(machine, ['path:test', 'lsp-off-path:test-lsp']);
  assert.equal(doctorItemAllowsAddPath(machine.items.find((it) => it.key === 'path:test')), false);
  assert.equal(doctorItemAllowsAddPath(diag.items.find((it) => it.key === 'path:test')), false);
  assert.equal(doctorItemAllowsAddPath({ kind: 'path', addPathDir: dir }), true);
  assert.equal(doctorItemAllowsAddPath(null), false);

  // REG_EXPAND_SZ expands before the split; REG_SZ stays literal.
  const multi = { TOOLS: 'C:\\A;C:\\B' };
  assert.deepEqual(windowsUserPathEntries({ value: '%TOOLS%;C:\\C', kind: 'ExpandString' }, multi), ['C:\\A', 'C:\\B', 'C:\\C']);
  assert.deepEqual(windowsUserPathEntries({ value: '%TOOLS%;C:\\C', kind: 'String' }, multi), ['%TOOLS%', 'C:\\C']);
});

for (const [shell, profile] of [['bash', '.bashrc'], ['zsh', '.zshrc'], ['sh', '.profile']]) {
  test(`#381 recognizes exact managed PATH entries in ${profile} and keeps the TUI plan manual`, async (t) => {
    const home = tempDir(t);
    const dir = "/opt/agent's bin";
    const binary = path.posix.join(dir, 'lsp');
    const live = inventory(dir, binary);
    const options = { ...live, homeDir: home, cwd: home, configFiles: [], platform: 'linux',
      env: { SHELL: '/bin/' + shell }, pathEnv: '' };
    const target = path.join(home, profile);
    const line = 'export PATH=' + "'" + dir.replaceAll("'", "'\\''") + "'" + ':"$PATH"';
    fs.writeFileSync(target, `# commented out\n# ${line}\n# Added by harness-mgr (hm)\n${line.replace('bin', 'binary')}\n`);
    const unpersisted = runDoctorDiagnostics(options);
    assert.equal(unpersisted.items.find((it) => it.key === 'path:test').kind, 'path');

    // Existing unmanaged export in the active profile is also recognized as saved (#917).
    fs.writeFileSync(target, `# unmanaged\n${line}\n`);
    await checkRestart(runDoctorDiagnostics(options), ['path:test', 'lsp-off-path:test-lsp']);

    fs.writeFileSync(target, `# Added by harness-mgr (hm)\n${line}\n`);
    const diag = runDoctorDiagnostics(options);
    const keys = ['path:test', 'lsp-off-path:test-lsp'];
    await checkRestart(diag, keys);
    const merged = mergeDoctorDiagnostics(computeInMemoryDoctorDiagnostics(live), diag);
    await checkRestart(merged, keys);
    const resolved = mergeDoctorDiagnostics(computeInMemoryDoctorDiagnostics({}), diag);
    assert.equal(resolved.items.some((it) => keys.includes(it.key)), false);

    // One managed prepend plus an inherited entry still duplicates in a new shell.
    const stale = runDoctorDiagnostics({ ...options, pathEnv: dir + ':' + dir });
    assert.equal(stale.items.find((it) => it.key === 'path-hygiene:duplicates').kind, 'path-hygiene');
  });
}

test('#381 Bash ignores an inactive ~/.profile and fish reads the exact fish_add_path entry', async (t) => {
  const home = tempDir(t);
  const dir = "/opt/agent's bin";
  const live = inventory(dir, path.posix.join(dir, 'lsp'));
  const options = { ...live, homeDir: home, cwd: home, configFiles: [], platform: 'linux', pathEnv: '' };
  const keys = ['path:test', 'lsp-off-path:test-lsp'];
  const kinds = (shell) => {
    const diag = runDoctorDiagnostics({ ...options, env: { SHELL: '/bin/' + shell } });
    return keys.map((key) => diag.items.find((it) => it.key === key).kind);
  };
  const line = 'export PATH=' + "'" + dir.replaceAll("'", "'\\''") + "'" + ':"$PATH"';
  fs.writeFileSync(path.join(home, '.profile'), `# Added by harness-mgr (hm)\n${line}\n`);
  assert.deepEqual(kinds('bash'), ['path-pending-restart', 'path-pending-restart']);
  fs.writeFileSync(path.join(home, '.bash_profile'), '# . ~/.profile\nexport EDITOR=vi\n');
  assert.deepEqual(kinds('bash'), ['path', 'lsp-off-path']);
  fs.writeFileSync(path.join(home, '.bash_profile'), '[ -f ~/.profile ] && . "$HOME/.profile"\n');
  assert.deepEqual(kinds('bash'), ['path-pending-restart', 'path-pending-restart']);

  assert.deepEqual(kinds('fish'), ['path', 'lsp-off-path']);
  const conf = path.join(home, '.config', 'fish', 'conf.d', 'harness-mgr.fish');
  fs.mkdirSync(path.dirname(conf), { recursive: true });
  fs.writeFileSync(conf, `# Added by harness-mgr (hm)\nfish_add_path '${dir}'\n`);
  assert.deepEqual(kinds('fish'), ['path', 'lsp-off-path']);
  fs.writeFileSync(conf, `\n# Added by harness-mgr (hm)\nfish_add_path '${dir.replaceAll("'", "\\'")}'\n`);
  assert.deepEqual(kinds('fish'), ['path-pending-restart', 'path-pending-restart']);
});

test('#381 a managed literal PATH replacement clears stale POSIX hygiene findings', async (t) => {
  const home = tempDir(t);
  const gone = '/opt/hm-removed-path';
  const options = {
    homeDir: home, cwd: home, configFiles: [], platform: 'linux',
    env: { SHELL: '/bin/sh' }, pathEnv: gone + ':' + gone,
  };
  const profile = path.join(home, '.profile');
  fs.writeFileSync(profile, '# harness-mgr\nexport PATH="/usr/bin:/bin"\n');
  await checkRestart(runDoctorDiagnostics(options), ['path-hygiene:dead', 'path-hygiene:duplicates']);

  fs.writeFileSync(profile, '# harness-mgr\nexport PATH="/usr/bin:$PATH"\n');
  const inherited = runDoctorDiagnostics(options);
  assert.equal(inherited.items.find((it) => it.key === 'path-hygiene:dead').kind, 'path-hygiene');
  assert.equal(inherited.items.find((it) => it.key === 'path-hygiene:duplicates').kind, 'path-hygiene');
});

test('#382 locked Windows backups do not stop later deletions or remove the rollback copy', async (t) => {
  const dir = tempDir(t);
  isolateDoctorStore(t);
  const artifacts = ['1', '2', '3', '4'].map((suffix) => {
    const name = 'agent.exe.old.' + suffix;
    const file = path.join(dir, name);
    fs.writeFileSync(file, '1234');
    return { name, path: file, type: 'old-binary', sizeBytes: 4, mtimeMs: Number(suffix) };
  });
  const items = artifacts.map((artifact) => ({ kind: 'artifact', artifact }));
  const { tier1 } = await planDoctorFixes({ items }, { safeOnly: true });
  assert.equal(tier1.length, 1);
  const remove = fs.rmSync;
  const mock = t.mock.method(fs, 'rmSync', (file, opts) => {
    const index = artifacts.findIndex((art) => art.path === file);
    if (index === 0 || index === 1) {
      throw Object.assign(new Error('cannot remove ' + file), { code: ['EPERM', 'EBUSY'][index] });
    }
    return remove(file, opts);
  });
  const res = await applyDoctorFix(tier1[0], { platform: 'win32' });
  assert.equal(res.status, 'failed');
  assert.equal(res.removedCount, 1, res.error);
  assert.equal(res.freedBytes, 4);
  for (const locked of artifacts.slice(0, 2)) {
    const code = ['EPERM', 'EBUSY'][artifacts.indexOf(locked)];
    assert.ok(res.error.includes(`${locked.path}: ${code}: cannot remove ${locked.path}. A running process may hold the file open; ` +
      'close the running harness and re-run hm doctor --fix'), res.error);
  }
  assert.deepEqual(artifacts.map((art) => fs.existsSync(art.path)), [true, true, false, true]);
  const posix = await applyDoctorFix({ ...tier1[0], artifacts: [artifacts[0]] }, { platform: 'linux' });
  assert.equal(posix.error, 'cannot remove ' + artifacts[0].path);
  mock.mock.restore();
});
