import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { NODE_DEPRECATION_NOTICE, getNodeDeprecationNotice } from '../src/cli/node-deprecation.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const HM = path.join(REPO_ROOT, 'bin', 'hm.js');

const notice = (overrides = {}) =>
  getNodeDeprecationNotice({ nodeVersion: '22.12.0', flags: new Set(), env: {}, ...overrides });

test('#502: Node < 24 gets the notice; Node >= 24 and unknown versions do not', () => {
  for (const nodeVersion of ['20.0.0', '22.12.0', '23.11.1']) {
    assert.equal(notice({ nodeVersion }), NODE_DEPRECATION_NOTICE, nodeVersion);
  }
  for (const nodeVersion of ['24.0.0', '26.3.0', '', undefined]) {
    assert.equal(getNodeDeprecationNotice({ nodeVersion, flags: new Set(), env: {} }), null, String(nodeVersion));
  }
});

test('#502: the notice is one line and names the v3.0.0 baseline', () => {
  assert.doesNotMatch(NODE_DEPRECATION_NOTICE, /\n/);
  assert.match(NODE_DEPRECATION_NOTICE, /^Deprecated: .*2027-04-30.*v3\.0\.0 will require Node\.js >= 24\.0\.0\.$/);
});

test('#502: machine-readable and quiet invocations suppress the notice', () => {
  for (const flag of ['--json', '--plain', '-q', '--quiet']) {
    assert.equal(notice({ flags: new Set([flag]) }), null, flag);
  }
  assert.equal(notice({ isMachineFormat: true }), null, '--format json|github');
  assert.equal(notice({ resolvedCmdName: 'mcp-server' }), null, 'mcp-server');
  assert.equal(notice({ resolvedCmdName: 'completion' }), null, 'completion runs at every shell startup');
  assert.equal(notice({ env: { HM_NO_DEPRECATION: '1' } }), null, 'HM_NO_DEPRECATION=1');
  assert.equal(notice({ env: { HM_NO_DEPRECATION: '0' } }), NODE_DEPRECATION_NOTICE, 'only "1" opts out');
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
    if (['HM_NO_DEPRECATION', 'HM_DEBUG', 'DEBUG', 'NODE_OPTIONS'].includes(key.toUpperCase()) && !Object.hasOwn(extra, key)) delete env[key];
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

const count = (text) => text.split(NODE_DEPRECATION_NOTICE).length - 1;

test('#502: hm on Node 20/22 prints the notice once, to stderr only', (t) => {
  for (const node of ['20.19.0', '22.12.0']) {
    for (const args of [['--version'], ['help'], ['config', 'theme', 'list']]) {
      const res = runHm(t, args, { node });
      assert.equal(res.status, 0, res.stderr);
      assert.equal(count(res.stderr), 1, `${node} ${args.join(' ')}`);
      assert.doesNotMatch(res.stdout, /Deprecated: Node\.js/);
    }
  }
});

test('#502: hm on Node >= 24 prints no notice', (t) => {
  for (const node of ['24.0.0', '26.3.0']) {
    const res = runHm(t, ['--version'], { node });
    assert.equal(res.status, 0, res.stderr);
    assert.equal(res.stderr, '', node);
  }
});

test('#502: suppressed invocations print no notice on either stream', (t) => {
  const cases = [
    { args: ['--version', '--json'] },
    { args: ['--version', '--plain'] },
    { args: ['--version', '-q'] },
    { args: ['--version', '--quiet'] },
    { args: ['--version'], env: { HM_NO_DEPRECATION: '1' } },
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

test('#502: a usage error still reports the notice once and keeps exit code 2', (t) => {
  const res = runHm(t, ['definitely-not-a-command']);
  assert.equal(res.status, 2);
  assert.equal(count(res.stderr), 1);
  assert.equal(res.stdout, '');
});

test('#502: a closed stderr pipe does not fail the command', async (t) => {
  // The child holds at startup until the parent has closed its end of stderr.
  const hold = "data:text/javascript,await new Promise((r)=>process.once('message',r));process.disconnect()";
  const child = spawn(process.execPath, ['--import', hold, '--import', fakeNode('22.12.0'), HM, '--version'], {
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
  assert.match(stdout, /^hm v/);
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
  assert.ok(res.stdout.indexOf(NODE_DEPRECATION_NOTICE) < altScreen, 'notice must precede the alternate screen');
});

test('#502: docs list HM_NO_DEPRECATION', () => {
  for (const file of [['docs', 'configuration.md'], ['man', 'hm.1']]) {
    const text = fs.readFileSync(path.join(REPO_ROOT, ...file), 'utf8').replace(/\\/g, '');
    assert.match(text, /HM_NO_DEPRECATION/, file.join('/'));
  }
});
