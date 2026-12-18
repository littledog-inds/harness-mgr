import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildDoctorReport, checkAuthPresence, runDoctorDiagnostics } from '../../src/doctor.js';
import { scanHarnessConfigsAndMcps } from '../../src/ecosystem/mcp.js';
import { getOpenCodeAuthPaths } from '../../src/ecosystem/opencode-auth.js';
import { writeFileAtomic } from '../../src/fs-safe.js';
import { probeTier1AuthHealth, runDoctorLiveProbes } from '../../src/live-probes.js';
import { rmTemp } from '../helpers/rm-temp.js';

const harnesses = [{ id: 'opencode', name: 'OpenCode', installed: true }];
const marker = 'private-fixture-1207';
const data = '.local/share/opencode';
const config = '.config/opencode';

function sandbox(t) {
  const homeDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hm-1207-')));
  t.after(() => rmTemp(homeDir));
  return { homeDir, env: {}, pathEnv: '', cwd: null, harnesses, runCliAuthProbes: false };
}

function write(opts, relative, content) {
  const file = path.join(opts.homeDir, relative);
  writeFileAtomic(file, content, { mode: 0o600 });
  return file;
}

// Record attempted opens even if a bounded reader catches a thrown error.
function watchReads(t) {
  const reads = [];
  for (const method of ['openSync', 'readFileSync']) {
    const original = fs[method];
    t.mock.method(fs, method, function (file, ...args) {
      if (typeof file === 'string') reads.push(path.basename(file));
      return original.call(this, file, ...args);
    });
  }
  return reads;
}

async function liveRow(opts) {
  const result = await probeTier1AuthHealth(opts);
  assert.ok(!JSON.stringify(result).includes(marker));
  return result.auth.find(a => a.harnessId === 'opencode');
}

for (const [dir, variable] of [
  [data, null], [config, null], ['data root/opencode', 'XDG_DATA_HOME'], ['config root/opencode', 'XDG_CONFIG_HOME'],
]) {
  test('#1207 static and live OpenCode auth agree at ' + dir, async t => {
    const opts = sandbox(t);
    if (variable) opts.env[variable] = path.join(opts.homeDir, path.dirname(dir));
    const file = write(opts, dir + '/auth.json', JSON.stringify({ openai: { type: 'oauth', note: marker } }));
    const reads = watchReads(t);
    const eco = scanHarnessConfigsAndMcps(opts);
    const cfg = eco.configs.find(c => c.id === 'opencode');
    assert.equal(cfg.hasAuth, true);
    assert.deepEqual(cfg.configFiles.filter(f => f.isAuth && f.exists).map(f => f.path), [file]);
    for (const result of [checkAuthPresence(harnesses, eco, { env: {} }), checkAuthPresence(harnesses, null, opts)]) {
      assert.equal(result.harnesses[0].status, 'present');
      assert.deepEqual(result.harnesses[0].sources, ['auth file']);
      assert.deepEqual(result.items, []);
      assert.ok(!JSON.stringify(result).includes(marker));
    }
    assert.ok(!reads.includes('auth.json'));
    const live = await liveRow(opts);
    assert.equal(live.tokenStatus, 'valid');
    assert.equal(live.hasOAuth, true);
    assert.match(live.authPath, /auth\.json$/);
    assert.equal(reads.filter(name => name === 'auth.json').length, 1);
  });
}

for (const redirected of [false, true]) {
  test('#1207 Doctor and live report uninspected SQLite credentials, redirected=' + redirected, async t => {
    const opts = sandbox(t);
    if (redirected) opts.xdgDataHome = path.join(opts.homeDir, 'redirected');
    write(opts, (redirected ? 'redirected/opencode' : data) + '/opencode.db', marker);
    const reads = watchReads(t);
    const ecosystem = scanHarnessConfigsAndMcps(opts);
    assert.equal(ecosystem.configs.find(c => c.id === 'opencode').hasAuth, false);
    const diagnostics = runDoctorDiagnostics({ ...opts, ecosystem, configFiles: [] });
    const record = diagnostics.authPresence.harnesses[0];
    assert.equal(record.status, 'unknown');
    assert.equal(record.present, false);
    assert.equal(record.hasAuthFile, false);
    assert.deepEqual(record.sources, []);
    assert.match(record.statusDetail, /SQLite.*not inspected/);
    assert.ok(!diagnostics.items.some(i => i.key === 'auth:opencode'));
    const report = buildDoctorReport({ ...opts, diagnostics });
    assert.match(report, /OpenCode \| harness \| unknown .*SQLite/);
    assert.doesNotMatch(report, /OpenCode auth missing/);
    const live = await runDoctorLiveProbes({ ...opts, servers: [] });
    const row = live.auth.find(a => a.harnessId === 'opencode');
    assert.equal(row.tokenStatus, 'unknown');
    assert.equal(row.expiryAge, record.statusDetail);
    assert.equal(row.authPath, null);
    assert.equal(row.severity, 'info');
    assert.ok(!reads.includes('opencode.db'));
    assert.ok(!JSON.stringify({ diagnostics, report, live }).includes(marker));
  });
}

test('#1207 provider declarations in JSON and JSONC leave auth unknown without exposing provider data', async t => {
  for (const name of ['opencode.json', 'opencode.jsonc']) {
    const opts = sandbox(t);
    opts.env.XDG_CONFIG_HOME = path.join(opts.homeDir, 'settings');
    const body = JSON.stringify({ provider: { [marker]: { options: { baseURL: marker } } } });
    write(opts, 'settings/opencode/' + name, name.endsWith('c') ? '// local\n' + body.slice(0, -1) + ',}' : body);
    const result = checkAuthPresence(harnesses, null, opts);
    assert.equal(result.harnesses[0].status, 'unknown');
    assert.match(result.harnesses[0].statusDetail, /provider/);
    assert.deepEqual(result.items, []);
    assert.ok(!JSON.stringify(result).includes(marker));
    const row = await liveRow(opts);
    assert.equal(row.tokenStatus, 'unknown');
    assert.equal(row.expiryAge, result.harnesses[0].statusDetail);
  }
});

test('#1207 directory, sidecar, unrelated config and blank env leave the missing finding intact', async t => {
  const opts = sandbox(t);
  opts.env.OPENAI_API_KEY = ' ';
  fs.mkdirSync(path.join(opts.homeDir, data, 'opencode.db'), { recursive: true });
  fs.mkdirSync(path.join(opts.homeDir, config, 'auth.json'), { recursive: true });
  write(opts, data + '/opencode.db-wal', marker);
  write(opts, config + '/opencode.json', '{"provider":{}, "mcp":{}}');
  write(opts, config + '/opencode.jsonc', '{"provider":');
  const result = checkAuthPresence(harnesses, null, opts);
  assert.equal(result.harnesses[0].status, 'missing');
  assert.equal(result.items[0].title, 'OpenCode auth missing');
  assert.equal((await liveRow(opts)).tokenStatus, 'missing');
});

test('#1207 env and auth file evidence take priority over SQLite, including live parse errors', async t => {
  const opts = sandbox(t);
  opts.env.XDG_DATA_HOME = path.join(opts.homeDir, 'xdg');
  write(opts, 'xdg/opencode/opencode.db', marker);
  assert.equal(checkAuthPresence(harnesses, null, opts).harnesses[0].status, 'unknown');
  opts.env.OPENAI_API_KEY = marker;
  const result = checkAuthPresence(harnesses, null, opts);
  assert.equal(result.harnesses[0].status, 'present');
  assert.deepEqual(result.harnesses[0].sources, ['OPENAI_API_KEY']);
  assert.ok(!JSON.stringify(result).includes(marker));
  delete opts.env.OPENAI_API_KEY;
  write(opts, config + '/auth.json', marker);
  assert.equal(checkAuthPresence(harnesses, null, opts).harnesses[0].status, 'present');
  assert.equal((await liveRow(opts)).tokenStatus, 'unreadable');
});

test('#1207 path overrides are local, absolute, case-aware and scoped to the selected home', t => {
  const { homeDir } = sandbox(t);
  const override = path.join(homeDir, 'custom');
  const env = { xdg_data_home: override };
  const expected = path.join(homeDir, data, 'auth.json');
  const custom = path.join(override, 'opencode', 'auth.json');
  assert.equal(getOpenCodeAuthPaths(homeDir, { platform: 'win32', env }).authFiles[0], custom);
  for (const platform of ['linux', 'darwin']) {
    assert.equal(getOpenCodeAuthPaths(homeDir, { platform, env }).authFiles[0], expected);
  }
  for (const value of ['../relative', '  ', '//wsl$/Distro/path', '//remote/share']) {
    const paths = getOpenCodeAuthPaths(homeDir, { env: { XDG_DATA_HOME: value, XDG_CONFIG_HOME: value } });
    assert.deepEqual(paths.authFiles, [expected, path.join(homeDir, config, 'auth.json')]);
  }
  assert.deepEqual(getOpenCodeAuthPaths('//wsl.localhost/Distro/home').authFiles, []);
  assert.equal(getOpenCodeAuthPaths(homeDir, { env: { XDG_DATA_HOME: homeDir }, xdgDataHome: override }).authFiles[0], custom);
  const old = process.env.XDG_DATA_HOME;
  t.after(() => {
    if (old === undefined) delete process.env.XDG_DATA_HOME;
    else process.env.XDG_DATA_HOME = old;
  });
  process.env.XDG_DATA_HOME = override;
  assert.equal(getOpenCodeAuthPaths(homeDir).authFiles[0], expected);
  assert.equal(getOpenCodeAuthPaths(homeDir, { isDefaultHomeDir: true }).authFiles[0], custom);
});

test('#1207 local workspace models and explicit config paths do not imply a missing login', async t => {
  const opts = sandbox(t);
  opts.cwd = path.join(opts.homeDir, 'project');
  const file = write(opts, 'project/.opencode/opencode.jsonc', '{"model":"ollama/example"}');
  const diag = runDoctorDiagnostics({ ...opts, configFiles: [] });
  assert.equal(diag.authPresence.harnesses[0].status, 'unknown');
  assert.equal((await liveRow(opts)).tokenStatus, 'unknown');
  opts.cwd = null;
  assert.equal((await liveRow(opts)).tokenStatus, 'missing');
  opts.env.OPENCODE_CONFIG = file;
  assert.equal(checkAuthPresence(harnesses, null, opts).harnesses[0].status, 'unknown');
  delete opts.env.OPENCODE_CONFIG;
  opts.env.OPENCODE_CONFIG_DIR = path.dirname(file);
  assert.equal((await liveRow(opts)).tokenStatus, 'unknown');
});

test('#1207 config and auth links cannot make Doctor open opencode.db', async t => {
  const opts = sandbox(t);
  const db = write(opts, 'elsewhere/opencode.db', marker);
  fs.mkdirSync(path.join(opts.homeDir, config), { recursive: true });
  try {
    for (const name of ['opencode.jsonc', 'auth.json']) {
      fs.symlinkSync(db, path.join(opts.homeDir, config, name), 'file');
    }
  } catch (error) {
    if (process.platform === 'win32' && error.code === 'EPERM') return t.skip('File symlinks need Windows Developer Mode');
    throw error;
  }
  const reads = watchReads(t);
  assert.equal((await liveRow(opts)).tokenStatus, 'unreadable');
  fs.unlinkSync(path.join(opts.homeDir, config, 'auth.json'));
  assert.equal(checkAuthPresence(harnesses, null, opts).harnesses[0].status, 'missing');
  assert.equal((await liveRow(opts)).tokenStatus, 'missing');
  assert.deepEqual(reads.filter(name => ['opencode.jsonc', 'opencode.db', 'auth.json'].includes(name)), []);
});

test('#1207 live probes ignore leftover database state for an explicitly uninstalled harness', async t => {
  const opts = sandbox(t);
  write(opts, data + '/opencode.db', marker);
  opts.harnesses = [{ id: 'opencode', installed: false }];
  assert.equal((await liveRow(opts)).tokenStatus, 'missing');
  assert.equal((await liveRow({ ...opts, harnesses })).tokenStatus, 'unknown');
});

test('#1207 nested workspace checks stop at the nearest Git root', async t => {
  const opts = sandbox(t);
  opts.cwd = path.join(opts.homeDir, 'outer', 'repo', 'src', 'sub');
  fs.mkdirSync(opts.cwd, { recursive: true });
  fs.mkdirSync(path.join(opts.homeDir, 'outer', 'repo', '.git'));
  const body = '{"provider":{"local":{}}}';
  write(opts, 'outer/opencode.json', body);
  assert.equal(checkAuthPresence(harnesses, null, opts).harnesses[0].status, 'missing');
  assert.equal((await liveRow(opts)).tokenStatus, 'missing');
  write(opts, 'outer/repo/opencode.jsonc', body);
  assert.equal(checkAuthPresence(harnesses, null, opts).harnesses[0].status, 'unknown');
  assert.equal((await liveRow(opts)).tokenStatus, 'unknown');
});

test('#1207 live auth never opens a hard link to the active SQLite database', async t => {
  const opts = sandbox(t);
  const db = write(opts, data + '/opencode.db', marker);
  fs.linkSync(db, path.join(opts.homeDir, data, 'auth.json'));
  const reads = watchReads(t);
  assert.equal((await liveRow(opts)).tokenStatus, 'unreadable');
  assert.ok(!reads.includes('auth.json') && !reads.includes('opencode.db'));
});

test('#1207 protected database link targets allow metadata checks but never live reads', async t => {
  const opts = sandbox(t);
  const target = write(opts, data + '/tokens.db', marker);
  try {
    fs.symlinkSync(target, path.join(opts.homeDir, data, 'opencode.db'), 'file');
  } catch (error) {
    if (process.platform === 'win32' && error.code === 'EPERM') return t.skip('File symlinks need Windows Developer Mode');
    throw error;
  }
  const reads = watchReads(t);
  assert.equal(checkAuthPresence(harnesses, null, opts).harnesses[0].status, 'unknown');
  fs.linkSync(target, path.join(opts.homeDir, data, 'auth.json'));
  assert.equal((await liveRow(opts)).tokenStatus, 'unreadable');
  assert.deepEqual(reads.filter(name => ['tokens.db', 'opencode.db', 'auth.json'].includes(name)), []);
});

test('#1207 distinct files with unavailable inode numbers still allow live auth metadata', async t => {
  const opts = sandbox(t);
  write(opts, data + '/opencode.db', marker);
  write(opts, data + '/auth.json', '{"openai":{"type":"oauth"}}');
  for (const method of ['lstatSync', 'fstatSync']) {
    const original = fs[method];
    t.mock.method(fs, method, function (...args) {
      const stat = original.apply(this, args);
      if (stat?.isFile() && typeof stat.ino === 'bigint') stat.ino = 0n;
      return stat;
    });
  }
  assert.equal((await liveRow(opts)).tokenStatus, 'valid');
});
