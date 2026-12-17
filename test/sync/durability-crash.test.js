import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import zlib from 'node:zlib';
import { execFile, execFileSync, fork } from 'node:child_process';
import { rmTemp } from '../helpers/rm-temp.js';
import { stagePrefix, reapAbandonedStages, reapAbandonedStagesAsync } from '../../src/atomic-stage.js';
import { resolveAuthoritativeWindowsSystemRoot } from '../../src/win-system-root.js';
import { withoutV8Coverage } from '../../scripts/lib/v8-coverage-env.mjs';

const childModule = new URL('../helpers/durability-child.js', import.meta.url);
const read = file => fs.readFileSync(file, 'utf8');
const write = (file, content) => fs.writeFileSync(file, content, { mode: 0o600 });
const saved = ['{"a":"saved"}\n', '{"b":"saved"}\n'];
const edited = ['{"a":"edited"}\n', '{"b":"edited"}\n'];

function sandbox(t) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'hm-657-')));
  t.after(() => rmTemp(root));
  const at = (...parts) => path.join(root, ...parts);
  const env = {
    PATH: process.env.PATH, HOME: at('home'), USERPROFILE: at('home'),
    APPDATA: at('home', 'roaming'), LOCALAPPDATA: at('home', 'local'),
    XDG_CONFIG_HOME: at('home', 'config'), XDG_CACHE_HOME: at('home', 'cache'),
    HM_CONFIG_DIR: at('config'), TMPDIR: at('tmp'), TMP: at('tmp'), TEMP: at('tmp'),
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: at('home', 'gitconfig'),
    GIT_TEMPLATE_DIR: at('git-template'), GIT_ALLOW_PROTOCOL: 'file', GIT_TERMINAL_PROMPT: '0', NO_COLOR: '1',
  };
  for (const key of ['SystemRoot', 'ComSpec', 'PATHEXT']) {
    if (process.env[key]) env[key] = process.env[key];
  }
  for (const dir of ['home', 'config', 'project', 'tmp', 'git-template']) fs.mkdirSync(at(dir), { mode: 0o700 });
  return { at, env, cwd: at('project'), t };
}

// Windows can reuse the writer PID between SIGKILL and the retry. Hold a process
// handle through the test so the real lock and stage probes see the exited writer.
function pinWindowsWriter(t, pid) {
  const root = resolveAuthoritativeWindowsSystemRoot();
  assert.ok(root, 'Cannot resolve the Windows system directory');
  const cwd = path.join(root, 'System32', 'WindowsPowerShell', 'v1.0');
  const script = [
    "$ErrorActionPreference = 'Stop'",
    '$writer = [Diagnostics.Process]::GetProcessById([int]$env:WRITER_PID)',
    'try { $null = $writer.Handle; [Console]::WriteLine("ready"); [void][Console]::ReadLine() } finally { $writer.Dispose() }',
  ].join('; ');
  return new Promise((resolve, reject) => {
    const holder = execFile(path.join(cwd, 'powershell.exe'), ['-NoProfile', '-NonInteractive', '-Command', script], {
      cwd, env: { SystemRoot: root, WRITER_PID: String(pid) }, windowsHide: true, timeout: 180_000,
    }, error => reject(error ?? new Error('Process handle closed before it was ready')));
    const closed = new Promise(done => holder.once('close', done));
    t.after(async () => {
      const premature = holder.exitCode !== null || holder.signalCode !== null;
      holder.stdin.end();
      assert.equal(await closed, 0, 'Windows process handle helper failed');
      assert.equal(premature, false, 'Windows process handle closed before the retry finished');
    });
    holder.stdout.setEncoding('utf8');
    let output = '';
    holder.stdout.on('data', chunk => {
      output += chunk;
      if (output.trim() === 'ready') resolve();
    });
  });
}

async function childRun(sb, operation, boundary = '', snapshotId = '') {
  const baseEnv = operation === 'doctor' ? { ...sb.env, PATH: sb.at('tmp') } : sb.env;
  const env = boundary ? withoutV8Coverage(baseEnv) : baseEnv;
  const child = fork(childModule, ['--durability-child', operation, boundary, snapshotId], {
    cwd: sb.cwd, env,
    execArgv: [], silent: true,
  });
  let receipt;
  let result;
  let stderr = '';
  let killed = false;
  let timedOut = false;
  child.stderr.on('data', chunk => { stderr += chunk; });
  let stdout = '';
  child.stdout.on('data', chunk => { stdout += chunk; });
  let pinError;
  child.on('message', async message => {
    if ('result' in message) result = message.result;
    else {
      receipt = message;
      if (process.platform === 'win32') {
        try { await pinWindowsWriter(sb.t, child.pid); }
        catch (err) { pinError = err; }
      }
      killed = child.kill('SIGKILL'); // Node uses TerminateProcess on native Windows.
    }
  });
  const timer = setTimeout(() => { timedOut = true; child.kill('SIGKILL'); }, 40_000);
  try {
    const [code, signal] = await new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('close', (code, signal) => resolve([code, signal]));
    });
    if (pinError) throw pinError;
    assert.equal(timedOut, false, `${operation} timed out: ${stderr}`);
    if (boundary) {
      assert.ok(receipt && killed, `${operation} missed checkpoint: ${JSON.stringify(result)} ${stderr}`);
      if (process.platform !== 'win32' || signal) assert.equal(signal, 'SIGKILL');
      else assert.ok(Number.isInteger(code) && code !== 0);
      return { ...receipt, pid: child.pid };
    }
    assert.equal(code, 0, stderr || stdout);
    if (operation === 'doctor') return JSON.parse(stdout);
    assert.equal(result?.ok, true, JSON.stringify(result));
    return result;
  } finally {
    clearTimeout(timer);
  }
}

// Move only timestamps. Production must still recognize the orphan, prove the owner died and reclaim it.
function age(file) {
  const then = new Date(Date.now() - 10 * 60_000);
  fs.utimesSync(file, then, then);
}

function seedTargets(sb) {
  const files = ['a.json', 'b.json'].map(name => path.join(sb.cwd, name));
  files.forEach((file, i) => write(file, saved[i]));
  return files;
}

test('#657 backup create reclaims a killed writer’s store lock and unpublished manifest', async t => {
  const sb = sandbox(t);
  const files = seedTargets(sb);
  const prior = await childRun(sb, 'backup');
  files.forEach((file, i) => write(file, edited[i]));
  const dead = await childRun(sb, 'backup', 'manifest');
  const store = sb.at('config', 'backups');
  const lock = path.join(store, '.store.lock');
  assert.equal(JSON.parse(read(lock)).pid, dead.pid);
  assert.match(path.basename(dead.staged), /^\.hm-tmp\./);
  const manifests = path.join(store, 'snapshots');
  assert.deepEqual(fs.readdirSync(manifests).filter(name => name.endsWith('.json')), [prior.snapshot.id + '.json']);
  assert.equal(JSON.parse(read(dead.staged)).entries.length, 2);
  age(dead.staged);
  age(lock);
  const next = await childRun(sb, 'backup');
  assert.equal(fs.existsSync(lock), false);
  assert.equal(fs.existsSync(dead.staged), false, 'retry must remove the killed writer’s temp');
  for (const [id, bytes] of [[prior.snapshot.id, saved], [next.snapshot.id, edited]]) {
    const manifest = JSON.parse(read(path.join(manifests, id + '.json')));
    assert.deepEqual(manifest.entries.map(e => e.path).sort(), files);
    for (const entry of manifest.entries) {
      const blob = fs.readFileSync(path.join(store, 'blobs', entry.sha256 + '.gz'));
      assert.equal(zlib.gunzipSync(blob).toString(), bytes[files.indexOf(entry.path)]);
    }
  }
});

test('#657 rules sync reclaims the commit lock and publishes the complete target on retry', async t => {
  const sb = sandbox(t);
  const source = path.join(sb.cwd, 'AGENTS.md');
  const target = path.join(sb.cwd, 'GEMINI.md');
  write(source, 'Old rules.\n');
  await childRun(sb, 'sync');
  const old = read(target);
  const baseline = sb.at('config', 'sync-baselines.json');
  const oldBaseline = read(baseline);
  write(source, 'New rules.\n');
  const dead = await childRun(sb, 'sync', target);
  const lock = sb.at('config', '.sync-baselines.json.lock');
  assert.equal(JSON.parse(read(lock)).pid, dead.pid);
  assert.equal(read(target), old);
  assert.equal(read(baseline), oldBaseline);
  const expected = '<!-- hm-managed: source=AGENTS.md -->\n\nNew rules.\n';
  assert.equal(read(dead.staged), expected);
  age(dead.staged);
  await childRun(sb, 'sync');
  assert.equal(fs.existsSync(dead.staged), false, 'retry must remove the killed writer’s temp');
  assert.equal(read(target), expected);
  assert.equal(fs.existsSync(lock), false);
  const retry = await childRun(sb, 'sync');
  assert.equal(retry.operations.find(op => op.relPath === 'GEMINI.md').status, 'unchanged');
});

test('#657 doctor --fix retries an interrupted instruction file repair', async t => {
  const sb = sandbox(t);
  const target = path.join(sb.cwd, 'CLAUDE.md');
  const canonical = path.join(sb.cwd, 'AGENTS.md');
  const old = 'Always run the full test suite before you commit any change to this repository.\n';
  fs.mkdirSync(path.join(sb.cwd, '.git'), { mode: 0o700 });
  write(canonical, old);
  write(target, old);
  const dead = await childRun(sb, 'doctor', target);
  assert.equal(read(target), old);
  assert.equal(read(dead.staged), '@AGENTS.md\n');
  age(dead.staged);
  const fix = await childRun(sb, 'doctor');
  assert.equal(fix.applied.length, 1);
  assert.equal(read(target), '@AGENTS.md\n');
  assert.equal(read(canonical), old);
  assert.equal(fs.existsSync(dead.staged), false, 'retry must remove the killed writer’s temp');
});

test('#657 config save reclaims the dead writer lock and preserves existing settings', async t => {
  const sb = sandbox(t);
  const file = sb.at('config', 'config.json');
  const original = '{"theme":"nord","offlineMode":true}\n';
  write(file, original);
  const dead = await childRun(sb, 'config', file);
  const lock = file + '.lock';
  assert.equal(Number.parseInt(read(lock), 10), dead.pid);
  assert.equal(read(file), original);
  const staged = read(dead.staged);
  assert.equal(JSON.parse(staged).theme, 'dracula');
  assert.equal(JSON.parse(staged).offlineMode, true);
  age(dead.staged);
  await childRun(sb, 'config');
  assert.equal(fs.existsSync(dead.staged), false, 'retry must remove the killed writer’s temp');
  assert.equal(read(file), staged);
  assert.equal(fs.existsSync(lock), false);
});

test('#657 a retry only reaps regular stages for its own destination and dead local writer', async t => {
  const sb = sandbox(t);
  const file = sb.at('config', 'config.json');
  write(file, '{"theme":"nord"}\n');
  const dead = await childRun(sb, 'config', file);
  const local = stagePrefix(file, '.config');
  assert.ok(path.basename(dead.staged).startsWith(local + '.' + dead.pid + '.'));
  const otherFile = stagePrefix(sb.at('config', 'other.json'), '.config');
  const foreign = await childRun(sb, 'other-host');
  assert.notEqual(local, otherFile);
  assert.notEqual(local, foreign.prefix);
  const stage = (prefix, pid = dead.pid) => {
    const token = randomBytes(6).toString('hex');
    return sb.at('config', `${prefix}.${pid}.${Date.now()}.${token}.tmp`);
  };
  const keep = [stage(otherFile), stage(foreign.prefix), stage(local, process.pid)];
  for (const sibling of keep) {
    write(sibling, 'keep');
    age(sibling);
  }
  const directory = stage(local);
  const symlink = stage(local);
  fs.mkdirSync(directory, { mode: 0o700 });
  write(path.join(directory, 'sentinel'), 'keep');
  // Directory junctions exercise symlink exclusion on Windows without elevated privileges.
  fs.symlinkSync(directory, symlink, process.platform === 'win32' ? 'junction' : 'dir');
  const fileLink = stage(local);
  let fileLinkCreated = false;
  try {
    fs.symlinkSync(keep[0], fileLink, 'file');
    fileLinkCreated = true;
  } catch (err) {
    if (process.platform !== 'win32' || err.code !== 'EPERM') throw err;
  }
  age(dead.staged);
  await childRun(sb, 'config');
  assert.equal(fs.existsSync(dead.staged), false);
  for (const sibling of keep) assert.equal(read(sibling), 'keep');
  assert.ok(fs.lstatSync(directory).isDirectory());
  assert.ok(fs.lstatSync(symlink).isSymbolicLink());
  if (fileLinkCreated) assert.ok(fs.lstatSync(fileLink).isSymbolicLink());
  assert.equal(read(path.join(symlink, 'sentinel')), 'keep');
});

test('#657 stage cleanup scopes Windows files by account SID and exact target spelling', async t => {
  const sb = sandbox(t);
  const systemRoot = 'D:\\Windows';
  const file = 'C:\\shared\\config.json';
  const sid = 'S-1-5-21-100-200-300-1001';
  const probes = [];
  function prefix(target, reportedSid, displayName = 'LOCAL\\fixture') {
    return stagePrefix(target, '.config', {
      platform: 'win32',
      winIdentity: {
        resolveSystemRoot: () => systemRoot,
        run: (exe, args, opts) => {
          probes.push({ exe, args, opts });
          return { status: 0, stdout: `"${displayName}","${reportedSid}"\r\n` };
        },
      },
    });
  }
  const local = prefix(file, sid);
  assert.match(local, /^\.config\.[0-9a-f]{32}$/);
  assert.equal(probes[0].exe, 'D:\\Windows\\System32\\whoami.exe');
  assert.deepEqual(probes[0].args, ['/user', '/fo', 'csv', '/nh']);
  assert.equal(probes[0].opts.shell, false);
  assert.equal(prefix(file, sid, 'DOMAIN\\renamed'), local);
  const otherAccount = prefix(file, 'S-1-5-21-100-200-300-1002');
  const otherCase = prefix('C:\\shared\\Config.json', sid);
  assert.notEqual(local, otherAccount);
  assert.notEqual(local, otherCase);
  assert.notEqual(prefix('C:\\shared\\é.json', sid), prefix('C:\\shared\\e\u0301.json', sid));

  // No SID, or no trusted system root: still write a temp, but never reap anyone's stages.
  const unknown = prefix(file, '');
  assert.equal(unknown, '.config.unscoped');
  assert.equal(stagePrefix(file, '.config', {
    platform: 'win32', winIdentity: { resolveSystemRoot: () => null },
  }), unknown);

  const deadPid = execFileSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], { encoding: 'utf8' });
  const names = [local, otherAccount, otherCase, unknown].map(p => sb.at('config', `${p}.${deadPid}.1.000000000000.tmp`));
  for (const name of names) write(name, 'keep');
  reapAbandonedStages(sb.at('config'), unknown);
  await reapAbandonedStagesAsync(sb.at('config'), unknown);
  assert.ok(names.every(name => fs.existsSync(name)));
  reapAbandonedStages(sb.at('config'), local);
  assert.equal(fs.existsSync(names[0]), false);
  assert.ok(names.slice(1).every(name => fs.existsSync(name)));
  write(names[0], 'reap');
  await reapAbandonedStagesAsync(sb.at('config'), local);
  assert.equal(fs.existsSync(names[0]), false);
  assert.ok(names.slice(1).every(name => fs.existsSync(name)));
});

test('#657 git self-update retries after fetching the new commit from a local origin', async t => {
  const sb = sandbox(t);
  const origin = path.join(sb.cwd, 'origin');
  const install = path.join(sb.cwd, 'install');
  const git = (cwd, ...args) => execFileSync('git', args, { cwd, env: sb.env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git(sb.cwd, 'init', '-b', 'main', origin);
  const pkg = version => JSON.stringify({ name: 'harness-mgr', version }) + '\n';
  const commit = version => {
    write(path.join(origin, 'package.json'), pkg(version));
    git(origin, 'add', 'package.json');
    git(origin, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-m', version);
  };
  commit('1.0.0');
  git(sb.cwd, 'clone', '--no-local', origin, install);
  const old = git(install, 'rev-parse', 'HEAD');
  commit('1.1.0');
  const next = git(origin, 'rev-parse', 'HEAD');
  await childRun(sb, 'self-update', 'after-fetch');
  assert.equal(git(install, 'rev-parse', 'origin/main'), next);
  assert.equal(git(install, 'rev-parse', 'HEAD'), old);
  assert.equal(read(path.join(install, 'package.json')), pkg('1.0.0'));
  const retry = await childRun(sb, 'self-update');
  assert.equal(retry.updated, true);
  assert.equal(git(install, 'rev-parse', 'HEAD'), next);
  assert.equal(read(path.join(install, 'package.json')), pkg('1.1.0'));
});
