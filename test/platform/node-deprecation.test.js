import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { getNodeDeprecationNotice } from '../../src/cli/node-deprecation.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const HM = path.join(REPO_ROOT, 'bin', 'hm.js');

const notice = (overrides = {}) =>
  getNodeDeprecationNotice({ nodeVersion: '22.12.0', flags: new Set(), env: {}, ...overrides });

test('#502: Node < 24 gets the notice; Node >= 24 and unknown versions do not', () => {
  for (const nodeVersion of ['22.0.0', '22.12.0', '23.11.1']) {
    assert.ok(notice({ nodeVersion }).startsWith(`Deprecated: Node.js v${nodeVersion} `), nodeVersion);
  }
  for (const nodeVersion of ['24.0.0', '26.3.0', '22.1.0\nextra', '', undefined]) {
    assert.equal(getNodeDeprecationNotice({ nodeVersion, flags: new Set(), env: {} }), null, String(nodeVersion));
  }
});

test('#1212: one line names the detected version, EOL, v3.0.0 baseline and opt-out', () => {
  const line = notice({ nodeVersion: '22.23.2' });
  assert.doesNotMatch(line, /[\r\n]/);
  assert.ok(line.includes('v2.17.1 requires Node.js >= 22.0.0'));
  assert.doesNotMatch(line, /unsupported/i);
  assert.match(line, /^Deprecated: Node\.js v22\.23\.2 .*2027-04-30.*v3\.0\.0 will require Node\.js >= 24\.0\.0/);
  assert.ok(line.endsWith('(silence with HM_NO_DEPRECATION=1)'));
});

test('#502: machine-readable and quiet invocations suppress the notice', () => {
  for (const flag of ['--json', '--plain', '-q', '--quiet']) {
    assert.equal(notice({ flags: new Set([flag]) }), null, flag);
  }
  assert.equal(notice({ isMachineFormat: true }), null, '--format json|github');
  assert.equal(notice({ resolvedCmdName: 'mcp-server' }), null, 'mcp-server');
  assert.equal(notice({ resolvedCmdName: 'completion' }), null, 'completion runs at every shell startup');
  assert.equal(notice({ env: { HM_NO_DEPRECATION: '1' } }), null, 'HM_NO_DEPRECATION=1');
  assert.equal(notice({ env: { HM_NO_DEPRECATION: '0' } }), notice(), 'only "1" opts out');
});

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

function runHm(t, args, { node = '22.12.0', env } = {}) {
  const res = spawnSync(process.execPath, ['--import', fakeNode(node), HM, ...args], {
    env: sandboxEnv(t, env),
    input: '',
    encoding: 'utf8',
    shell: false,
    timeout: 60_000,
  });
  assert.equal(res.error, undefined);
  return res;
}

const count = (text) => text.split('Deprecated: Node.js').length - 1;

test('#1310: forced installs below Node 22 fail before dispatch, even with warnings disabled', (t) => {
  for (const node of ['20.19.0', '21.7.3']) {
    const message = notice({ nodeVersion: node });
    assert.ok(message.startsWith(`Unsupported: Node.js v${node} `));
    assert.equal(message.includes('Node.js 20 is EOL and unsupported'), node.startsWith('20.'));
    assert.ok(message.includes('v2.17.1 requires Node.js >= 22.0.0'));
    assert.ok(message.includes('v3.0.0 will require Node.js >= 24.0.0'));
    const res = runHm(t, ['help'], { node, env: { HM_NO_DEPRECATION: '1' } });
    assert.equal(res.status, 1);
    assert.equal(res.stdout, '');
    assert.equal(res.stderr.trim(), message);
  }
});

test('#502: hm on Node 22/23 prints the notice once, to stderr only', (t) => {
  for (const node of ['22.0.0', '23.11.1']) {
    for (const args of [['help'], ['config', 'theme', 'list']]) {
      const res = runHm(t, args, { node });
      assert.equal(res.status, 0, res.stderr);
      assert.equal(count(res.stderr), 1, `${node} ${args.join(' ')}`);
      assert.ok(res.stderr.includes(notice({ nodeVersion: node })));
      assert.doesNotMatch(res.stdout, /Deprecated: Node\.js/);
    }
  }
});

test('#502: hm on Node >= 24 prints no notice', (t) => {
  for (const node of ['24.0.0', '26.3.0']) {
    const res = runHm(t, ['help'], { node });
    assert.equal(res.status, 0, res.stderr);
    assert.equal(res.stderr, '', node);
  }
});

test('#502: suppressed invocations print no notice on either stream', (t) => {
  const cases = [
    { args: ['--version'] },
    { args: ['-v'] },
    { args: ['-V'] },
    { args: ['version'] },
    { args: ['status', '--plain'] },
    { args: ['help', '-q'] },
    { args: ['help', '--quiet'] },
    { args: ['help'], env: { HM_NO_DEPRECATION: '1' } },
    { args: ['config', 'theme', 'list', '--json'] },
    { args: ['mcp-server'] },
    { args: ['completion', 'bash'] },
  ];
  for (const { args, env } of cases) {
    const res = runHm(t, args, { env });
    assert.equal(res.status, 0, `${args.join(' ')}: ${res.stderr}`);
    assert.doesNotMatch(res.stdout + res.stderr, /Deprecated: Node\.js/, args.join(' '));
  }
});

test('#1212: routine processes share a warning window, doctor and HM_NO_CACHE bypass it', (t) => {
  const cacheDir = sandboxEnv(t).HM_CACHE_DIR;
  const marker = path.join(cacheDir, 'node-deprecation.stamp');
  const routine = ['config', 'theme', 'list'];
  function check(args, expected, extra = {}) {
    const res = runHm(t, args, { env: { HM_CACHE_DIR: cacheDir, ...extra } });
    assert.equal(res.status, 0, res.stderr);
    assert.equal(count(res.stderr), expected, args.join(' '));
    assert.equal(count(res.stdout), 0);
  }
  check(['help'], 1);
  check(['--version'], 0);
  check([...routine, '--json'], 0);
  check(routine, 0, { HM_NO_DEPRECATION: '1' });
  check(routine, 1, { HM_NO_CACHE: '1' });
  assert.equal(fs.existsSync(marker), false);
  check(routine, 1);
  const stamp = fs.statSync(marker);
  if (process.platform !== 'win32') assert.equal(stamp.mode & 0o777, 0o600);
  check(routine, 0);
  check(['doctor'], 1);
  check(['doctor'], 0, { HM_NO_DEPRECATION: '1' });
  check(routine, 1, { HM_NO_CACHE: '1' });
  assert.equal(fs.statSync(marker).mtimeMs, stamp.mtimeMs, 'bypasses must not extend the window');
});

test('#1212: the limit expires at exactly 24 hours and recovers from clock rollback', (t) => {
  const cacheDir = sandboxEnv(t).HM_CACHE_DIR;
  const marker = path.join(cacheDir, 'node-deprecation.stamp');
  assert.equal(notice({ cacheDir }), notice());
  const day = 86_400_000;
  const start = Date.UTC(2024, 0, 1);
  fs.utimesSync(marker, new Date(start), new Date(start));
  t.mock.method(Date, 'now', () => start + day - 1, { times: 1 });
  assert.equal(notice({ cacheDir }), null);
  t.mock.method(Date, 'now', () => start + day, { times: 1 });
  assert.equal(notice({ cacheDir }), notice());
  assert.equal(notice({ cacheDir }), null);
  const future = new Date(Date.now() + day);
  fs.utimesSync(marker, future, future);
  assert.equal(notice({ cacheDir }), notice());
  assert.equal(notice({ cacheDir }), null);
});

test('#1212: denied cache writes leave the warning visible on every invocation', (t) => {
  const cacheDir = sandboxEnv(t).HM_CACHE_DIR;
  fs.mkdirSync(cacheDir);
  const open = fs.openSync;
  let denied = 0;
  t.mock.method(fs, 'openSync', (file, ...args) => {
    if (path.dirname(file) === cacheDir) {
      denied++;
      throw Object.assign(new Error('denied'), { code: 'EACCES' });
    }
    return open(file, ...args);
  });
  assert.equal(notice({ cacheDir }), notice());
  assert.equal(notice({ cacheDir }), notice());
  assert.equal(denied, 2);
  assert.deepEqual(fs.readdirSync(cacheDir), []);
});

test('#1212: unusable cache and unexpected marker contents fail open without overwriting data', (t) => {
  const cacheDir = sandboxEnv(t).HM_CACHE_DIR;
  fs.mkdirSync(cacheDir);
  const marker = path.join(cacheDir, 'node-deprecation.stamp');
  fs.writeFileSync(marker, 'keep', { mode: 0o600 });
  for (const dir of [cacheDir, marker]) {
    assert.equal(notice({ cacheDir: dir }), notice());
    assert.equal(notice({ cacheDir: dir }), notice());
  }
  assert.equal(fs.readFileSync(marker, 'utf8'), 'keep');
});

test('#1212: a cache symlink or Windows junction cannot redirect a warning stamp', (t) => {
  const { HOME: home, HM_CACHE_DIR: cacheDir } = sandboxEnv(t);
  const target = path.join(home, 'target');
  fs.mkdirSync(target);
  fs.symlinkSync(target, cacheDir, process.platform === 'win32' ? 'junction' : 'dir');
  for (const dir of [cacheDir, path.join(cacheDir, 'nested')]) {
    assert.equal(notice({ cacheDir: dir }), notice());
  }
  assert.deepEqual(fs.readdirSync(target), []);
});

test('#502: a usage error still reports the notice once and keeps exit code 2', (t) => {
  const res = runHm(t, ['definitely-not-a-command']);
  assert.equal(res.status, 2);
  assert.equal(count(res.stderr), 1);
  assert.equal(res.stdout, '');
});

test('#502: a closed stderr pipe does not fail the command', async (t) => {
  // The child holds at startup until the parent has closed its end of stderr.
  const hold = "data:text/javascript,await new Promise((r)=>process.once('message',r));process.disconnect()";
  const child = spawn(process.execPath, ['--import', hold, '--import', fakeNode('22.12.0'), HM, 'help'], {
    env: sandboxEnv(t),
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    shell: false,
  });
  child.stderr.once('close', () => child.send('go'));
  child.stderr.destroy();
  let stdout = '';
  child.stdout.on('data', (chunk) => (stdout += chunk));
  const status = await new Promise((resolve) => child.on('close', resolve));
  assert.equal(status, 0);
  assert.match(stdout, /--version/);
});

// Runs the TUI in a real pseudo-terminal, quits with `q`, and returns everything the terminal received.
const PTY_DRIVER = `
import os, pty, select, sys, time
pid, fd = pty.fork()
if pid == 0:
    os.execv(sys.argv[1], sys.argv[1:])
out = b''
deadline = time.time() + 45
sent = 0
while time.time() < deadline:
    if select.select([fd], [], [], 0.1)[0]:
        try:
            chunk = os.read(fd, 65536)
        except OSError:
            break
        if not chunk:
            break
        out += chunk
    if b'\\x1b[?1049h' in out and time.time() - sent > 1:
        os.write(fd, b'q')
        sent = time.time()
else:
    os.kill(pid, 9)
_, status = os.waitpid(pid, 0)
sys.stdout.buffer.write(out)
sys.exit(os.waitstatus_to_exitcode(status) & 255)
`;

test('#502: the TUI prints the notice before the alternate screen and still starts and quits', (t) => {
  if (process.platform === 'win32' || spawnSync('python3', ['-c', 'import os, pty; os.waitstatus_to_exitcode']).status !== 0) {
    t.skip('POSIX python3 pty not available');
    return;
  }
  const res = spawnSync('python3', ['-c', PTY_DRIVER, process.execPath, '--import', fakeNode('22.12.0'), HM], {
    env: sandboxEnv(t, { TERM: 'xterm-256color' }),
    encoding: 'utf8',
    shell: false,
    timeout: 60_000,
  });
  assert.equal(res.status, 0, res.stdout.slice(-2000) + res.stderr);
  const altScreen = res.stdout.indexOf('\x1b[?1049h');
  assert.notEqual(altScreen, -1, 'TUI must enter the alternate screen');
  assert.equal(count(res.stdout), 1);
  const warning = res.stdout.indexOf(notice());
  assert.ok(warning >= 0 && warning < altScreen, 'notice must precede the alternate screen');
});

test('#502: docs list HM_NO_DEPRECATION', () => {
  for (const file of [['docs', 'configuration.md'], ['man', 'hm.1']]) {
    const text = fs.readFileSync(path.join(REPO_ROOT, ...file), 'utf8').replace(/\\/g, '');
    assert.match(text, /HM_NO_DEPRECATION/, file.join('/'));
  }
});
