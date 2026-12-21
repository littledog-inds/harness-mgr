import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { MIN_NODE_VERSION, supportsNode } from '../../src/app-version.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const HM = path.join(REPO_ROOT, 'bin', 'hm.js');

/** A preload that makes the child report another Node.js version. */
const fakeNode = (version) =>
  `data:text/javascript,Object.defineProperty(process.versions,'node',{value:'${version}'})`;

function sandboxEnv(t, extra = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-502-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const env = {
    ...process.env,
    HOME: dir,
    USERPROFILE: dir,
    XDG_CONFIG_HOME: path.join(dir, 'xdg-config'),
    XDG_CACHE_HOME: path.join(dir, 'xdg-cache'),
    APPDATA: path.join(dir, 'appdata'),
    LOCALAPPDATA: path.join(dir, 'localappdata'),
    HM_CONFIG_DIR: path.join(dir, 'config'),
    HM_CACHE_DIR: path.join(dir, 'cache'),
    HM_DISABLE_HOST_DISCOVERY: '1',
    HM_NO_WELCOME: '1',
    NO_COLOR: '1',
    ...extra,
  };
  // Windows env names are case-insensitive, so match inherited keys that way.
  for (const key of Object.keys(env)) {
    if (['HM_NO_DEPRECATION', 'HM_NO_CACHE', 'HM_DEBUG', 'DEBUG', 'NODE_OPTIONS'].includes(key.toUpperCase()) && !Object.hasOwn(extra, key)) delete env[key];
  }
  return env;
}

test('#1341: engine and runtime agree on the first Node 24 LTS minor', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
  assert.equal(MIN_NODE_VERSION, '24.11.0');
  assert.equal(pkg.engines.node, `>=${MIN_NODE_VERSION}`);
  for (const version of ['20.19.0', '22.23.2', '23.99.0', '24.0.0', '24.9.9', '24.10.99',
    '', '24', '24.11', '24.x.0', '24.011.0', '24.11.0-rc.1', '24.11.0\nextra', '25.invalid']) {
    assert.equal(supportsNode(version), false, version);
  }
  for (const version of ['24.11.0', '24.11.1', '24.100.0', '25.0.0', '26.0.0']) {
    assert.equal(supportsNode(version), true, version);
  }
});

test('#1341: unsupported runtimes stop before dispatch or cache writes, even with warnings disabled', (t) => {
  // A spoofed version alone still lets a modern parser accept Node 24 syntax.
  const rejectPlatform = 'data:text/javascript,' + encodeURIComponent(`
    import { registerHooks } from 'node:module';
    registerHooks({ load(url, context, nextLoad) {
      if (url.endsWith('/src/platform.js')) throw new Error('loaded platform before runtime check');
      return nextLoad(url, context);
    } });
  `);
  for (const [version, args] of [['20.19.0', ['help']], ['22.23.2', ['--version']], ['24.9.0', ['mcp-server']], ['24.10.99', ['status', '--json']]]) {
    const env = sandboxEnv(t, { HM_NO_DEPRECATION: '1' });
    const res = spawnSync(process.execPath, ['--import', fakeNode(version), '--import', rejectPlatform, '--import', 'data:text/javascript,delete RegExp.escape', HM, ...args], {
      env, encoding: 'utf8', shell: false, timeout: 60_000,
    });
    assert.ifError(res.error);
    assert.equal(res.status, 1);
    assert.equal(res.stdout, '');
    assert.ok(res.stderr.startsWith(`Unsupported: Node.js v${version} detected.`));
    assert.ok(res.stderr.includes('requires Node.js >= 24.11.0'));
    assert.equal(res.stderr.includes('Node.js 20 is EOL'), version.startsWith('20.'));
    assert.equal(fs.existsSync(env.HM_CONFIG_DIR), false);
    assert.equal(fs.existsSync(env.HM_CACHE_DIR), false);
  }
});

test('#1341: the floor and newer majors start without a deprecation notice', (t) => {
  for (const version of ['24.11.0', '26.0.0']) {
    const res = spawnSync(process.execPath, ['--import', fakeNode(version), HM, '--version'], {
      env: sandboxEnv(t), encoding: 'utf8', shell: false, timeout: 60_000,
    });
    assert.ifError(res.error);
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, /\d+\.\d+\.\d+/);
    assert.equal(res.stderr, '');
  }
});
