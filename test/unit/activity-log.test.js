import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { rmTemp } from '../helpers/rm-temp.js';
import { runCliInProcess, withNoAutoBackup } from '../helpers/in-process-cli.js';

// Isolate home/config/cache BEFORE importing app modules so nothing touches the developer's real directories.
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-255-'));
const ISOLATED_HOME = path.join(ROOT, 'home');
const PROCESS_CONFIG = path.join(ROOT, 'process-config');
const PROCESS_CACHE = path.join(ROOT, 'process-cache');
for (const d of [ISOLATED_HOME, PROCESS_CONFIG, PROCESS_CACHE]) fs.mkdirSync(d, { recursive: true });
const ENV_KEYS = ['HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'XDG_CONFIG_HOME', 'XDG_CACHE_HOME', 'HM_CONFIG_DIR', 'HM_CACHE_DIR', 'HM_BACKUP_DIR'];
const SAVED_ENV = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
Object.assign(process.env, {
  HOME: ISOLATED_HOME,
  USERPROFILE: ISOLATED_HOME,
  APPDATA: ROOT,
  LOCALAPPDATA: ROOT,
  XDG_CONFIG_HOME: ROOT,
  XDG_CACHE_HOME: PROCESS_CACHE,
  HM_CONFIG_DIR: PROCESS_CONFIG,
  HM_CACHE_DIR: PROCESS_CACHE,
  HM_NO_AUTO_BACKUP: '1',
});
delete process.env.HM_BACKUP_DIR;

after(() => {
  for (const [k, v] of Object.entries(SAVED_ENV)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  rmTemp(ROOT);
});

const [activityLog, { stripAnsi, setIconMode }, { buildNoticesModal }, tuiActions, shared, { DEFAULT_CONFIG, normalizeConfig }] =
  await Promise.all([
    import('../../src/activity-log.js'),
    import('../../src/ansi.js'),
    import('../../src/tui/modals.js'),
    import('../../src/tui/actions.js'),
    import('../../src/cli/shared.js'),
    import('../../src/config.js'),
  ]);
const {
  ACTIVITY_LOG_FILENAME,
  ACTIVITY_LOG_MAX_ENTRIES,
  ACTIVITY_LOG_MAX_BYTES,
  ACTIVITY_ACTIONS,
  appendActivity,
  readActivityLog,
  clearActivityLog,
  selectActivityEntries,
  sanitizeActivityEntry,
  redactActivityText,
  createActivityTracker,
} = activityLog;
const { inferTuiActivity, recordTuiActivity, loadPersistedActivity } = tuiActions;
const { withCliActivity, CliError, parseCliArgs, findCommandSpec } = shared;

const BIN_PATH = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'bin', 'hm.js');
const IS_WIN = process.platform === 'win32';
const posixOnly = { skip: IS_WIN ? 'POSIX permissions and symlinks only' : false };

let dirSeq = 0;
function makeConfigDir() {
  const dir = path.join(ROOT, `cfg-${++dirSeq}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}
const logFile = (dir) => path.join(dir, ACTIVITY_LOG_FILENAME);

function makeHmEnv(configDir, extraEnv = {}) {
  const home = path.join(configDir, 'home');
  fs.mkdirSync(home, { recursive: true });
  return withNoAutoBackup({
    PATH: process.env.PATH,
    SystemRoot: process.env.SystemRoot,
    HOME: home,
    USERPROFILE: home,
    APPDATA: configDir,
    LOCALAPPDATA: configDir,
    XDG_CONFIG_HOME: configDir,
    XDG_CACHE_HOME: path.join(configDir, 'cache'),
    HM_CONFIG_DIR: configDir,
    HM_CACHE_DIR: path.join(configDir, 'cache'),
    HM_BACKUP_DIR: path.join(configDir, 'backup-store'),
    NO_COLOR: '1',
    PAGER: '',
    ...extraEnv,
  });
}

function runHmSubprocess(args, configDir, extraEnv = {}) {
  return spawnSync(process.execPath, [BIN_PATH, ...args], {
    encoding: 'utf8',
    timeout: 60_000,
    env: makeHmEnv(configDir, extraEnv),
  });
}

function runHm(args, configDir, extraEnv = {}) {
  return runCliInProcess(args, { env: makeHmEnv(configDir, extraEnv) });
}

// Secrets are assembled at runtime so no literal credential ever appears in this file.
const SECRETS = {
  bearer: ['bearer', 'Tok3n', 'A1b2C3d4E5f6G7h8'].join(''),
  openai: ['sk-', 'proj-', 'Zx9'.repeat(12)].join(''),
  github: ['ghp_', 'Qw3rTy'.repeat(6)].join(''),
  urlPass: ['hunter2', 'Sup3rS3cret'].join('-'),
  queryToken: ['qtok', '9f8e7d6c5b4a'].join('_'),
  envValue: ['plainEnv', 'Value', '12345'].join(''),
  flagValue: ['flagS3cret', 'Value', '777'].join(''),
  basic: Buffer.from(['alice', 'wonderland-pass'].join(':')).toString('base64'),
};

test('#255 append: creates a 0600 JSON Lines file with the documented record schema', posixOnly, () => {
  const dir = makeConfigDir();
  const res = appendActivity(
    { source: 'cli', action: 'update', targets: ['claude'], outcome: 'ok', durationMs: 1234.6, summary: 'hm update', junk: 'dropped' },
    { configDir: dir, enabled: true }
  );
  assert.equal(res.ok, true);
  assert.equal(res.written, true);
  const st = fs.statSync(logFile(dir));
  assert.equal(st.mode & 0o777, 0o600);
  const lines = fs.readFileSync(logFile(dir), 'utf8').trimEnd().split('\n');
  assert.equal(lines.length, 1);
  const rec = JSON.parse(lines[0]);
  assert.deepEqual(Object.keys(rec), ['timestamp', 'source', 'action', 'targets', 'outcome', 'durationMs', 'summary']);
  assert.match(rec.timestamp, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
  assert.deepEqual(rec.targets, ['claude']);
  assert.equal(rec.durationMs, 1235);

  // A pre-existing file with loose permissions is tightened back to 0600 on the next append.
  fs.chmodSync(logFile(dir), 0o644);
  appendActivity({ action: 'clean', summary: 'second' }, { configDir: dir, enabled: true });
  assert.equal(fs.statSync(logFile(dir)).mode & 0o777, 0o600);
  assert.equal(readActivityLog({ configDir: dir }).entries.length, 2);
});

test('#255 concurrency: parallel writers at the rotation boundary lose no records', async () => {
  const dir = makeConfigDir();
  const opts = { configDir: dir, enabled: true };
  for (let i = 0; i < ACTIVITY_LOG_MAX_ENTRIES - 20; i++) appendActivity({ action: 'update', summary: `seed ${i}` }, opts);
  const worker = `
    const { appendActivity } = await import(${JSON.stringify(new URL('../../src/activity-log.js', import.meta.url).href)});
    const [dir, tag] = process.argv.slice(1);
    for (let i = 0; i < 40; i++) {
      const target = tag + '-' + i;
      const result = appendActivity({ action: 'install', targets: [target], summary: 'w' }, { configDir: dir, enabled: true });
      if (!result.written) throw new Error(target + ': ' + JSON.stringify(result));
    }
  `;
  const { spawn } = await import('node:child_process');
  const codes = await Promise.all(
    ['a', 'b', 'c'].map(
      (tag) =>
        new Promise((resolve) => {
          spawn(process.execPath, ['--input-type=module', '-e', worker, dir, tag], { stdio: ['ignore', 'ignore', 'inherit'] }).on('exit', resolve);
        })
    )
  );
  assert.deepEqual(codes, [0, 0, 0]);
  const { entries } = readActivityLog({ configDir: dir });
  assert.ok(entries.length <= ACTIVITY_LOG_MAX_ENTRIES);
  const seen = new Set(entries.filter((e) => e.action === 'install').map((e) => e.targets[0]));
  for (const tag of ['a', 'b', 'c']) {
    for (let i = 0; i < 40; i++) assert.ok(seen.has(`${tag}-${i}`), `lost record ${tag}-${i}`);
  }
  assert.deepEqual(fs.readdirSync(dir), [ACTIVITY_LOG_FILENAME], 'no lock or temp file is left behind');

  // A stale lock from a crashed process is taken over; a busy lock never blocks or fails the append.
  const lockPath = `${logFile(dir)}.lock`;
  fs.writeFileSync(lockPath, '');
  const old = new Date(Date.now() - 60_000);
  fs.utimesSync(lockPath, old, old);
  assert.equal(appendActivity({ action: 'clean', summary: 'after stale lock' }, opts).written, true);
  assert.equal(fs.readdirSync(dir).includes(path.basename(lockPath)), false);
  // A fresh lock whose owner process no longer exists is taken over at once.
  const dead = spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], { encoding: 'utf8' });
  assert.equal(dead.status, 0, dead.stderr);
  fs.writeFileSync(lockPath, `${dead.stdout}.deadbeef`);
  // Reclaim must succeed without a retry budget, regardless of how long disk I/O takes.
  // An unlocked append also succeeds, but leaves an extra line instead of rotating.
  assert.equal(appendActivity({ action: 'clean', summary: 'after dead owner' }, { ...opts, lockWaitMs: 0 }).written, true);
  assert.equal(fs.readdirSync(dir).includes(path.basename(lockPath)), false);
  assert.equal(fs.readFileSync(logFile(dir), 'utf8').trimEnd().split('\n').length, ACTIVITY_LOG_MAX_ENTRIES);
  // A live lock held by another writer: the append still lands (without rotating), the foreign lock survives,
  // and `clear` refuses rather than race an in-flight rotation.
  fs.writeFileSync(lockPath, 'other-process-token');
  const impatient = { ...opts, lockWaitMs: 50 };
  assert.equal(appendActivity({ action: 'clean', summary: 'while locked' }, impatient).written, true);
  assert.equal(fs.readFileSync(lockPath, 'utf8'), 'other-process-token');
  const busy = clearActivityLog({ configDir: dir, lockWaitMs: 50 });
  assert.deepEqual([busy.ok, busy.removed, busy.code], [false, false, 'EBUSY']);
  assert.equal(readActivityLog({ configDir: dir }).entries.at(-1).summary, 'while locked');
  const full = makeConfigDir();
  for (let i = 0; i < ACTIVITY_LOG_MAX_ENTRIES; i++) appendActivity({ action: 'update', summary: `f${i}` }, { configDir: full, enabled: true });
  fs.writeFileSync(`${logFile(full)}.lock`, 'other-process-token');
  appendActivity({ action: 'update', summary: 'unlocked overflow' }, { configDir: full, enabled: true, lockWaitMs: 50 });
  assert.equal(readActivityLog({ configDir: full }).entries.at(-1).summary, 'unlocked overflow');
  assert.equal(fs.readFileSync(logFile(full), 'utf8').trimEnd().split('\n').length, ACTIVITY_LOG_MAX_ENTRIES + 1, 'no rotation without the lock');
  fs.rmSync(`${logFile(full)}.lock`);
  appendActivity({ action: 'update', summary: 'locked again' }, { configDir: full, enabled: true });
  assert.ok(fs.readFileSync(logFile(full), 'utf8').trimEnd().split('\n').length <= ACTIVITY_LOG_MAX_ENTRIES);
  fs.rmSync(lockPath);
  assert.equal(clearActivityLog({ configDir: dir }).removed, true);
});

function fillToCap(dir) {
  for (let i = 0; i < ACTIVITY_LOG_MAX_ENTRIES; i++) appendActivity({ action: 'update', summary: `f${i}` }, { configDir: dir, enabled: true });
}
const lineCount = (dir) => fs.readFileSync(logFile(dir), 'utf8').trimEnd().split('\n').length;

test('#255 rotation never acknowledges a write to the log it is about to replace', (t) => {
  const dir = makeConfigDir();
  fillToCap(dir);
  const opts = { configDir: dir, enabled: true, lockWaitMs: 0 };
  const late = { action: 'install', summary: 'during rotation' };
  const rename = fs.renameSync;
  let during;
  t.mock.method(fs, 'renameSync', (from, to) => {
    if (to === logFile(dir)) during = appendActivity(late, opts);
    return rename(from, to);
  });
  assert.equal(appendActivity({ action: 'update', summary: 'rotate' }, opts).written, true);
  assert.deepEqual([during.written, during.code], [false, 'EBUSY']);
  assert.equal(appendActivity(late, opts).written, true);
  assert.deepEqual(readActivityLog(opts).entries.slice(-2).map((e) => e.summary), ['rotate', 'during rotation']);
});

test('#255 config purge leaves a live activity writer and its log intact', async () => {
  const dir = path.join(makeConfigDir(), 'harness-mgr');
  fs.mkdirSync(dir);
  const file = logFile(dir);
  const lock = `${file}.write.lock`;
  fs.writeFileSync(file, 'before purge\n');
  fs.writeFileSync(lock, 'live writer');
  const res = await runHm(['config', 'purge', '--yes', '--json'], dir);
  assert.equal(res.status, 1, res.stderr);
  assert.ok(JSON.parse(res.stdout).errors.some((e) => e.path === file && /another hm process/.test(e.error)));
  assert.equal(fs.readFileSync(file, 'utf8'), 'before purge\n');
  assert.equal(fs.readFileSync(lock, 'utf8'), 'live writer');
});

test('#255 clearing reports lock creation errors and treats a missing directory as empty', (t) => {
  const dir = makeConfigDir();
  const lock = `${logFile(dir)}.lock`;
  const open = fs.openSync;
  t.mock.method(fs, 'openSync', (file, ...args) => {
    if (file === lock) throw Object.assign(new Error('read-only filesystem'), { code: 'EROFS' });
    return open(file, ...args);
  });
  const failed = clearActivityLog({ configDir: dir });
  assert.deepEqual([failed.ok, failed.removed, failed.code], [false, false, 'EROFS']);
  const absent = clearActivityLog({ configDir: path.join(dir, 'absent') });
  assert.deepEqual([absent.ok, absent.removed], [true, false]);
});

test('#475 lock: transient Windows EPERM/EBUSY/EACCES on the lock file is retried, not treated as fatal', (t) => {
  const dir = makeConfigDir();
  fillToCap(dir);
  const realOpen = fs.openSync;
  const codes = ['EPERM', 'EBUSY', 'EACCES'];
  t.mock.method(fs, 'openSync', (file, ...rest) => {
    const exclusive = typeof rest[0] === 'number' && rest[0] & fs.constants.O_EXCL;
    if (String(file).endsWith('.lock') && exclusive && codes.length) throw Object.assign(new Error('delete pending'), { code: codes.shift() });
    return realOpen(file, ...rest);
  });
  assert.equal(appendActivity({ action: 'update', summary: 'contended' }, { configDir: dir, enabled: true, platform: 'win32' }).written, true);
  assert.equal(codes.length, 0);
  assert.ok(lineCount(dir) <= ACTIVITY_LOG_MAX_ENTRIES, 'the writer got the lock, so it rotated');
});

test('#475 lock: a writer waits out a live holder that is slower than a quarter second', async () => {
  const dir = makeConfigDir();
  fillToCap(dir);
  const holder = `
    const fs = require('node:fs');
    const lock = process.argv[1];
    fs.writeFileSync(lock, process.pid + '.slowholder', { flag: 'wx' });
    process.stdout.write('held');
    setTimeout(() => fs.unlinkSync(lock), 700);
  `;
  const { spawn } = await import('node:child_process');
  const child = spawn(process.execPath, ['-e', holder, `${logFile(dir)}.lock`], { stdio: ['ignore', 'pipe', 'ignore'] });
  const exited = new Promise((resolve) => child.on('exit', resolve));
  await new Promise((resolve) => child.stdout.once('data', resolve));
  assert.equal(appendActivity({ action: 'update', summary: 'patient' }, { configDir: dir, enabled: true }).written, true);
  await exited;
  assert.ok(lineCount(dir) <= ACTIVITY_LOG_MAX_ENTRIES, 'the writer got the lock, so it rotated');
});

test('#255 schema: rejects unknown actions and normalizes source, outcome, and target fields', () => {
  assert.equal(sanitizeActivityEntry({ action: 'rm-rf' }), null);
  assert.equal(sanitizeActivityEntry(null), null);
  assert.equal(sanitizeActivityEntry([]), null);
  const rec = sanitizeActivityEntry({ action: 'WSL', source: 'TUI', outcome: 'exploded', target: 'Ubuntu', durationMs: -5, timestamp: 'yesterday' });
  assert.equal(rec.action, 'wsl');
  assert.equal(rec.source, 'tui');
  assert.equal(rec.outcome, 'failed', 'an unrecognized outcome is never recorded as success');
  assert.equal(sanitizeActivityEntry({ action: 'update' }).outcome, 'ok');
  assert.equal(sanitizeActivityEntry({ action: 'update', error: 'boom' }).outcome, 'failed');
  assert.deepEqual(rec.targets, ['Ubuntu']);
  assert.equal(rec.durationMs, 0);
  assert.ok(Number.isFinite(Date.parse(rec.timestamp)));
  for (const action of ACTIVITY_ACTIONS) {
    for (const outcome of ['ok', 'failed', 'cancelled', 'dry-run']) {
      const r = sanitizeActivityEntry({ action, outcome });
      assert.equal(r.action, action);
      assert.equal(r.outcome, outcome);
    }
  }
});

test('#255 rotation: the log never exceeds 500 entries and keeps the newest', () => {
  const dir = makeConfigDir();
  const opts = { configDir: dir, enabled: true };
  for (let i = 0; i < ACTIVITY_LOG_MAX_ENTRIES + 37; i++) {
    appendActivity({ action: 'update', targets: [`t${i}`], summary: `entry ${i}` }, opts);
  }
  const total = ACTIVITY_LOG_MAX_ENTRIES + 37;
  const { entries } = readActivityLog({ configDir: dir });
  // Rotation trims with headroom (90% of the cap), so the count stays in (80%, 100%] of the cap.
  assert.ok(entries.length <= ACTIVITY_LOG_MAX_ENTRIES, `kept ${entries.length}`);
  assert.ok(entries.length > ACTIVITY_LOG_MAX_ENTRIES * 0.8, `kept ${entries.length}`);
  assert.deepEqual(entries[0].targets, [`t${total - entries.length}`], 'oldest records are dropped first');
  assert.deepEqual(entries.at(-1).targets, [`t${total - 1}`]);
  assert.deepEqual(entries.map((e) => e.summary), Array.from({ length: entries.length }, (_, i) => `entry ${total - entries.length + i}`));
  assert.equal(fs.readFileSync(logFile(dir), 'utf8').trimEnd().split('\n').length, entries.length);
  // Filling the log to the cap exactly never exceeds it.
  let peak = entries.length;
  for (let i = 0; i < 120; i++) {
    appendActivity({ action: 'clean', summary: `more ${i}` }, opts);
    peak = Math.max(peak, fs.readFileSync(logFile(dir), 'utf8').trimEnd().split('\n').length);
  }
  assert.equal(peak, ACTIVITY_LOG_MAX_ENTRIES);
  // Atomic rotation leaves no temp or lock files behind.
  assert.deepEqual(fs.readdirSync(dir), [ACTIVITY_LOG_FILENAME]);
});

test('#255 rotation: the log never exceeds 512 KiB', () => {
  const dir = makeConfigDir();
  const opts = { configDir: dir, enabled: true };
  const big = 'word '.repeat(400);
  const fatEntry = (i) => ({
    action: 'install',
    targets: Array.from({ length: 20 }, (_, n) => `${i}-${n}-${'x'.repeat(100)}`),
    summary: big,
    error: big,
    command: big,
  });
  for (let i = 0; i < 260; i++) {
    appendActivity(fatEntry(i), opts);
    if (i % 20 === 0) assert.ok(fs.statSync(logFile(dir)).size <= ACTIVITY_LOG_MAX_BYTES);
  }
  const size = fs.statSync(logFile(dir)).size;
  assert.ok(size <= ACTIVITY_LOG_MAX_BYTES, `size ${size}`);
  const { entries } = readActivityLog({ configDir: dir });
  assert.ok(entries.length > 10 && entries.length < 260, `kept ${entries.length}`);
  assert.ok(entries.at(-1).targets[0].startsWith('259-0-'));
  for (const e of entries) {
    assert.ok(e.summary.length <= 300 && e.error.length <= 300 && e.command.length <= 300);
    assert.ok(e.targets.length <= 20 && e.targets.every((t) => t.length <= 120));
  }
});

// Hostnames of every http(s) URL in `text` (userinfo skipped), for exact host comparisons.
function urlHosts(text) {
  return [...text.matchAll(/https?:\/\/(?:[^\s"\\/@]*@)?([^\s"\\/:?#]+)/g)].map((m) => m[1].toLowerCase());
}

test('#255 redaction: no secret, token, URL credential, env value, or auth path reaches disk', () => {
  const dir = makeConfigDir();
  const home = os.homedir();
  const adversarial = [
    `curl -H "Authorization: Bearer ${SECRETS.bearer}" https://api.example.com/v1`,
    `Authorization: Basic ${SECRETS.basic}`,
    `git clone https://deploy:${SECRETS.urlPass}@git.example.com/org/repo.git`,
    `GET https://example.com/hook?access_token=${SECRETS.queryToken}&x=1`,
    `OPENAI_API_KEY=${SECRETS.openai} npm run build`,
    `key ${SECRETS.openai} leaked in output`,
    `pushed with ${SECRETS.github}`,
    `MY_PLAIN_SETTING=${SECRETS.envValue} hm install foo`,
    `export OTHER_VAR="${SECRETS.envValue} with spaces"`,
    `npm publish --token ${SECRETS.flagValue}`,
    `{"apiKey":"${SECRETS.openai}","password":"${SECRETS.urlPass}"}`,
    `read ${home}/.codex/auth.json and ${home}/.ssh/id_ed25519 and ~/.aws/credentials`,
    `C:\\Users\\dev\\.claude\\.credentials.json and /etc/ssl/private/server.key and ./.env.production`,
    `\x1b[31mred\x1b[0m \x1b]8;;https://evil.example\x07link\x1b]8;;\x07 line1\r\nline2\x00`,
  ];
  for (const [i, text] of adversarial.entries()) {
    const res = appendActivity(
      { action: 'install', targets: [text, `t${i}`], outcome: 'failed', summary: text, error: text, command: text },
      { configDir: dir, enabled: true }
    );
    assert.equal(res.written, true, `append ${i}`);
  }
  const raw = fs.readFileSync(logFile(dir), 'utf8');
  for (const [name, secret] of Object.entries(SECRETS)) {
    assert.equal(raw.includes(secret), false, `secret "${name}" was written to disk`);
  }
  for (const fragment of ['auth.json', 'id_ed25519', '.aws', 'credentials', 'server.key', '.env.production', home, 'deploy:']) {
    assert.equal(raw.includes(fragment), false, `"${fragment}" was written to disk`);
  }
  assert.equal(/[\x00-\x09\x0b-\x1f\x7f]/.test(raw), false, 'control characters were written to disk');
  assert.ok(raw.includes('[REDACTED]'));
  assert.ok(raw.includes('[REDACTED_PATH]'));
  assert.ok(raw.includes('MY_PLAIN_SETTING=[REDACTED]'));
  assert.ok(raw.includes('OTHER_VAR=[REDACTED]'));
  // Every line is still valid JSON and single-line.
  const lines = raw.trimEnd().split('\n');
  assert.equal(lines.length, adversarial.length);
  for (const line of lines) JSON.parse(line);
  // Non-secret context survives so the log stays useful.
  assert.ok(urlHosts(raw).some((h) => h === 'api.example.com'));
  assert.ok(raw.includes('git.example.com/org/repo.git'));
});

test('#255 redaction: idempotent, bounded, and applied again on read', () => {
  const once = redactActivityText(`token=${SECRETS.queryToken} FOO_BAR=${SECRETS.envValue} ~/.netrc`);
  assert.equal(redactActivityText(once), once);
  assert.equal(redactActivityText('x'.repeat(5000), 50).length, 50);
  assert.equal(redactActivityText(null), '');
  assert.equal(redactActivityText('   '), '');
  // An oversized field is cut on a token boundary, so a credential straddling the cut is dropped whole.
  for (const pad of [8185, 8188, 8190]) {
    const cut = redactActivityText(`${'\n'.repeat(pad)}${SECRETS.github} tail`, 300);
    assert.equal(cut.includes(SECRETS.github.slice(0, 6)), false, `partial token leaked at pad ${pad}`);
  }

  // A hand-edited / tampered file cannot inject escape sequences, secrets, or unknown keys into readers.
  const dir = makeConfigDir();
  const tampered = [
    JSON.stringify({ timestamp: '2026-01-02T03:04:05.000Z', source: 'cli', action: 'update', targets: ['a'], outcome: 'ok', durationMs: 5, summary: `\x1b[2J${SECRETS.github}`, extra: { nested: true } }),
    'not json at all',
    JSON.stringify({ action: 'format-disk', summary: 'bogus action' }),
    JSON.stringify(['array']),
    '',
  ].join('\n');
  fs.writeFileSync(logFile(dir), tampered, { mode: 0o600 });
  const read = readActivityLog({ configDir: dir });
  assert.equal(read.ok, true);
  assert.equal(read.entries.length, 1);
  assert.equal(read.entries[0].timestamp, '2026-01-02T03:04:05.000Z');
  assert.equal('extra' in read.entries[0], false);
  assert.equal(JSON.stringify(read.entries).includes(SECRETS.github), false);
  assert.equal(JSON.stringify(read.entries).includes('\\u001b'), false);
  // Appending after a file without a trailing newline keeps the records on separate lines.
  fs.writeFileSync(logFile(dir), JSON.stringify({ action: 'clean', summary: 'no newline' }), { mode: 0o600 });
  appendActivity({ action: 'dedupe', summary: 'next' }, { configDir: dir, enabled: true });
  assert.deepEqual(readActivityLog({ configDir: dir }).entries.map((e) => e.action), ['clean', 'dedupe']);
});

test('#255 activityLogEnabled: defaults to true, validates as boolean, and false disables every disk write', () => {
  assert.equal(DEFAULT_CONFIG.activityLogEnabled, true);
  assert.equal(normalizeConfig({}).activityLogEnabled, true);
  assert.equal(normalizeConfig({ activityLogEnabled: false }).activityLogEnabled, false);
  assert.equal(normalizeConfig({ activityLogEnabled: 'no' }).activityLogEnabled, true);

  const viaOpt = makeConfigDir();
  const r1 = appendActivity({ action: 'update', summary: 's' }, { configDir: viaOpt, enabled: false });
  assert.deepEqual([r1.ok, r1.written, r1.reason], [true, false, 'disabled']);
  assert.deepEqual(fs.readdirSync(viaOpt), []);

  const viaState = makeConfigDir();
  appendActivity({ action: 'update', summary: 's' }, { configDir: viaState, config: { activityLogEnabled: false } });
  recordTuiActivity({ action: 'backup', summary: 's' }, { configDir: viaState, config: { activityLogEnabled: false } });
  assert.deepEqual(fs.readdirSync(viaState), []);

  const viaFile = makeConfigDir();
  fs.writeFileSync(path.join(viaFile, 'config.json'), JSON.stringify({ activityLogEnabled: false }));
  const r2 = appendActivity({ action: 'update', summary: 's' }, { configDir: viaFile });
  assert.equal(r2.written, false);
  const tracker = createActivityTracker({ action: 'repair' }, { configDir: viaFile });
  assert.equal(tracker.finish().written, false);
  assert.deepEqual(fs.readdirSync(viaFile), ['config.json']);

  fs.writeFileSync(path.join(viaFile, 'config.json'), JSON.stringify({ activityLogEnabled: true }));
  assert.equal(appendActivity({ action: 'update', summary: 's' }, { configDir: viaFile }).written, true);
});

test('#255 test isolation: a `node --test` process without an isolated config dir never writes the real log', () => {
  const savedCtx = process.env.NODE_TEST_CONTEXT;
  const savedDir = process.env.HM_CONFIG_DIR;
  try {
    process.env.NODE_TEST_CONTEXT = 'child-v8';
    delete process.env.HM_CONFIG_DIR;
    const res = appendActivity({ action: 'update', summary: 's' }, { enabled: true });
    assert.deepEqual([res.ok, res.written, res.reason], [true, false, 'test-runner']);
    // An explicit config dir (option or HM_CONFIG_DIR) opts back in.
    const dir = makeConfigDir();
    assert.equal(appendActivity({ action: 'update', summary: 's' }, { configDir: dir, enabled: true }).written, true);
    process.env.HM_CONFIG_DIR = dir;
    assert.equal(appendActivity({ action: 'clean', summary: 's' }, { enabled: true }).written, true);
    assert.equal(readActivityLog({ configDir: dir }).entries.length, 2);
  } finally {
    if (savedCtx === undefined) delete process.env.NODE_TEST_CONTEXT;
    else process.env.NODE_TEST_CONTEXT = savedCtx;
    if (savedDir === undefined) delete process.env.HM_CONFIG_DIR;
    else process.env.HM_CONFIG_DIR = savedDir;
  }
});

test('#255 CLI: `hm config activity-log off` stops recording and `on` resumes it', async () => {
  const dir = makeConfigDir();
  const off = await runHm(['config', 'activity-log', 'off', '--json'], dir);
  assert.equal(off.status, 0, off.stderr);
  assert.deepEqual(JSON.parse(off.stdout).value, false);
  assert.equal((await runHm(['config', 'density', 'compact'], dir)).status, 0);
  assert.equal(fs.existsSync(logFile(dir)), false, 'no activity file while disabled');
  const show = await runHm(['config', 'show'], dir);
  assert.match(show.stdout, /activityLogEnabled:\s+off/);
  const disabledLog = await runHm(['log'], dir);
  assert.equal(disabledLog.status, 0);
  assert.match(disabledLog.stdout, /No activity recorded yet/);
  assert.match(disabledLog.stdout, /Activity logging is OFF/);

  assert.equal((await runHm(['config', 'activity-log', 'on'], dir)).status, 0);
  assert.equal((await runHm(['config', 'density', 'comfortable'], dir)).status, 0);
  const entries = readActivityLog({ configDir: dir }).entries;
  assert.deepEqual(entries.map((e) => e.targets.join()), ['activityLogEnabled', 'density']);
  assert.equal((await runHm(['config', 'activity-log', 'maybe'], dir)).status, 2);
  assert.equal((await runHm(['config', 'activity-log'], dir)).status, 2);
});

test('#255 CLI wiring: mutating commands append redacted records; read-only commands and usage errors do not', async () => {
  const dir = makeConfigDir();
  const secretUrl = `https://reguser:${SECRETS.urlPass}@registry.example.com/r.json?token=${SECRETS.queryToken}`;
  assert.equal((await runHm(['config', 'registry', secretUrl], dir)).status, 0);
  assert.equal((await runHm(['config', 'density', 'compact'], dir)).status, 0);
  const created = await runHm(['backup', 'create', '--note', 'activity test', '--json'], dir);
  assert.equal(created.status, 0, created.stderr);
  const snapId = JSON.parse(created.stdout).snapshot.id;
  const preview = await runHm(['backup', 'restore', snapId, '--dry-run'], dir);
  assert.equal(preview.status, 0, preview.stderr);
  assert.equal((await runHm(['backup', 'restore', 'no-such-snapshot', '--yes'], dir)).status, 2);
  // Read-only commands and usage errors leave no record.
  assert.equal((await runHm(['config', 'show'], dir)).status, 0);
  assert.equal((await runHm(['backup', 'list'], dir)).status, 0);
  assert.equal((await runHm(['update', '--all', '--bogus'], dir)).status, 2);
  assert.equal((await runHm(['install'], dir)).status, 2);
  assert.equal((await runHm(['clean', '--dry-run'], dir)).status, 0);

  const raw = fs.readFileSync(logFile(dir), 'utf8');
  assert.equal(raw.includes(SECRETS.urlPass), false);
  assert.equal(raw.includes(SECRETS.queryToken), false);
  assert.equal(raw.includes(new URL(secretUrl).hostname), false, 'config values are never logged');
  assert.equal(raw.includes('activity test'), true, 'non-secret command text is kept');
  const entries = readActivityLog({ configDir: dir }).entries;
  assert.deepEqual(
    entries.map((e) => [e.source, e.action, e.outcome]),
    [
      ['cli', 'config', 'ok'],
      ['cli', 'config', 'ok'],
      ['cli', 'backup', 'ok'],
    ]
  );
  assert.deepEqual(entries[0].targets, ['registryUrl']);
  assert.ok(entries[2].durationMs >= 0);
  if (!IS_WIN) assert.equal(fs.statSync(logFile(dir)).mode & 0o777, 0o600);
});

test('#255 CLI wiring: a failing activity-log append never fails the command', async () => {
  const dir = makeConfigDir();
  fs.mkdirSync(logFile(dir)); // activity.jsonl is a directory: every append fails
  const res = await runHm(['config', 'density', 'compact', '--json'], dir);
  assert.equal(res.status, 0, res.stderr);
  assert.equal(JSON.parse(res.stdout).ok, true);
  assert.equal(res.stderr.trim(), '');
  const direct = appendActivity({ action: 'update', summary: 's' }, { configDir: dir, enabled: true });
  assert.deepEqual([direct.ok, direct.written], [false, false]);
});

test('#255 withCliActivity: maps results to ok / failed / cancelled and skips dry runs and usage errors', async () => {
  const savedExit = process.exitCode;
  const logPath = logFile(PROCESS_CONFIG);
  const lastEntry = () => readActivityLog().entries.at(-1);
  const count = () => readActivityLog().entries.length;
  const ctx = (extra = {}) => ({ flags: new Set(), positional: [], rawArgs: ['update', 'claude'], signal: null, ...extra });
  try {
    fs.rmSync(logPath, { force: true });
    process.exitCode = 0;
    assert.equal(await withCliActivity(ctx(), { action: 'update', targets: ['claude'] }, () => 'value'), 'value');
    assert.deepEqual([lastEntry().outcome, lastEntry().summary, lastEntry().command], ['ok', 'hm update', 'hm update claude']);

    await withCliActivity(ctx(), { action: 'repair' }, () => {
      process.exitCode = 1;
    });
    assert.equal(lastEntry().outcome, 'failed');
    process.exitCode = 0;

    const beforePreview = count();
    await withCliActivity(ctx({ dryRun: true }), { action: 'clean' }, () => {});
    assert.equal(count(), beforePreview, 'dry runs are not recorded (#522)');

    await withCliActivity(ctx(), { action: 'dedupe' }, (tracker) => {
      tracker.set({ outcome: 'cancelled' });
    });
    assert.equal(lastEntry().outcome, 'cancelled');

    const liveCtx = ctx();
    await withCliActivity(liveCtx, { action: 'backup' }, () => {
      liveCtx.activity.set({ targets: ['snap-1'], summary: 'custom' });
    });
    assert.deepEqual([lastEntry().targets, lastEntry().summary], [['snap-1'], 'custom']);
    assert.equal('activity' in liveCtx, false, 'ctx.activity is removed after the command');

    await assert.rejects(
      withCliActivity(ctx(), { action: 'install', targets: ['x'] }, () => {
        throw new CliError(`boom ${SECRETS.github}`, { exitCode: 1 });
      }),
      /boom/
    );
    assert.equal(lastEntry().outcome, 'failed');
    assert.match(lastEntry().error, /^boom \[REDACTED\]$/);

    const abortErr = Object.assign(new Error('aborted'), { name: 'AbortError' });
    await assert.rejects(withCliActivity(ctx(), { action: 'update' }, () => Promise.reject(abortErr)));
    assert.equal(lastEntry().outcome, 'cancelled');

    const before = count();
    await assert.rejects(
      withCliActivity(ctx(), { action: 'update' }, () => {
        throw new CliError('usage', { exitCode: 2 });
      })
    );
    await withCliActivity(ctx(), { action: 'self-update' }, (tracker) => {
      tracker.skip();
    });
    assert.equal(count(), before, 'usage errors and skipped read-only paths are not recorded');
  } finally {
    process.exitCode = savedExit;
    fs.rmSync(logPath, { force: true });
  }
});

test('#255 hm log: --limit, --action, --json, text output, and argument validation', async () => {
  const dir = makeConfigDir();
  const opts = { configDir: dir, enabled: true };
  const base = Date.parse('2026-03-01T10:00:00.000Z');
  const plan = [
    ['update', 'ok', 'claude'],
    ['install', 'failed', 'codex'],
    ['update', 'cancelled', 'gemini'],
    ['clean', 'dry-run', null],
    ['config', 'ok', 'theme'],
    ['update', 'ok', 'opencode'],
  ];
  plan.forEach(([action, outcome, target], i) => {
    appendActivity(
      {
        action,
        outcome,
        source: i % 2 ? 'tui' : 'cli',
        targets: target ? [target] : [],
        durationMs: 1500 * i,
        summary: `summary-${i}`,
        timestamp: new Date(base + i * 60_000).toISOString(),
        ...(outcome === 'failed' ? { error: 'exit 1' } : {}),
      },
      opts
    );
  });

  const all = await runHm(['log', '--json'], dir);
  assert.equal(all.status, 0, all.stderr);
  const allJson = JSON.parse(all.stdout);
  assert.deepEqual([allJson.total, allJson.matched, allJson.count, allJson.enabled], [6, 6, 6, true]);
  assert.equal(allJson.path, logFile(dir));
  assert.deepEqual(allJson.entries.map((e) => e.summary), ['summary-5', 'summary-4', 'summary-3', 'summary-2', 'summary-1', 'summary-0']);
  assert.deepEqual(Object.keys(allJson.entries[4]), ['timestamp', 'source', 'action', 'targets', 'outcome', 'durationMs', 'summary', 'error']);

  const limited = JSON.parse((await runHm(['log', '--limit', '2', '--json'], dir)).stdout);
  assert.deepEqual([limited.count, limited.matched], [2, 6]);
  assert.deepEqual(limited.entries.map((e) => e.summary), ['summary-5', 'summary-4']);
  assert.equal(JSON.parse((await runHm(['log', '--limit=all', '--json'], dir)).stdout).count, 6);

  const updates = JSON.parse((await runHm(['log', '--action', 'update', '--json'], dir)).stdout);
  assert.deepEqual([updates.total, updates.matched, updates.count], [6, 3, 3]);
  assert.ok(updates.entries.every((e) => e.action === 'update'));
  const combined = JSON.parse((await runHm(['log', '--action=UPDATE', '--limit', '1', '--json'], dir)).stdout);
  assert.deepEqual(combined.entries.map((e) => e.targets[0]), ['opencode']);
  assert.equal(JSON.parse((await runHm(['log', '--action', 'wsl', '--json'], dir)).stdout).count, 0);

  const text = await runHm(['log', '--limit', '3'], dir);
  assert.equal(text.status, 0, text.stderr);
  assert.match(text.stdout, /Activity Log/);
  assert.match(text.stdout, /cli\s+config\s+ok\s+6\.0s\s+theme\s+summary-4/);
  assert.match(text.stdout, /tui\s+update\s+ok\s+7\.5s\s+opencode\s+summary-5/);
  assert.match(text.stdout, /clean\s+dry-run/);
  assert.match(text.stdout, /Showing 3 of 6 entries/);
  assert.equal(text.stdout.includes('summary-0'), false);
  assert.equal(/\x1b\[/.test(text.stdout), false);
  const failedView = await runHm(['log', '--action', 'install'], dir);
  assert.match(failedView.stdout, /install\s+failed/);
  assert.match(failedView.stdout, /error: exit 1/);
  assert.match((await runHm(['activity', '--limit', '1'], dir)).stdout, /summary-5/, 'alias `hm activity`');

  for (const bad of [['log', '--action', 'nope'], ['log', '--action'], ['log', '--limit', 'abc'], ['log', '--limit', '-3'], ['log', 'extra'], ['log', '--fresh']]) {
    const res = await runHm(bad, dir);
    assert.equal(res.status, 2, `${bad.join(' ')} => ${res.status}`);
  }
  assert.equal(readActivityLog({ configDir: dir }).entries.length, 6, '`hm log` itself is read-only');
});

test('#255 hm log --clear: requires confirmation, deletes the file, and is idempotent', async () => {
  const dir = makeConfigDir();
  appendActivity({ action: 'update', summary: 'one' }, { configDir: dir, enabled: true });

  const refused = await runHm(['log', '--clear'], dir);
  assert.equal(refused.status, 2);
  assert.match(refused.stderr, /--yes/);
  const refusedJson = await runHm(['log', '--clear', '--json'], dir);
  assert.equal(refusedJson.status, 2);
  assert.equal((await runHm(['log', '--clear', '--limit', '1', '--yes'], dir)).status, 2);
  assert.equal(fs.existsSync(logFile(dir)), true, 'unconfirmed clear keeps the log');

  const cleared = await runHm(['log', '--clear', '--yes', '--json'], dir);
  assert.equal(cleared.status, 0, cleared.stderr);
  const clearedBody = JSON.parse(cleared.stdout);
  assert.match(clearedBody.backupId, /^\d{8}T\d{6}Z-[0-9a-f]{8}$/, 'the log is backed up before it is cleared (#644)');
  assert.deepEqual({ ...clearedBody, backupId: null }, { ok: true, cleared: true, path: logFile(dir), backupId: null });
  assert.equal(fs.existsSync(logFile(dir)), false);

  const again = await runHm(['log', '--clear', '-y'], dir);
  assert.equal(again.status, 0);
  assert.match(again.stdout, /already empty/);
  assert.deepEqual(clearActivityLog({ configDir: dir }), { ok: true, removed: false, path: logFile(dir) });
  assert.deepEqual(JSON.parse((await runHm(['log', '--json'], dir)).stdout).entries, []);
});

test('#255 hm log: registered in the command table, parser, help, and man page', async () => {
  const spec = findCommandSpec('log');
  assert.equal(spec.name, 'log');
  assert.deepEqual(spec.allowedFlags, ['--limit', '--action', '--json', '--format', '--clear', '--yes', '-y', '--force', '-f']);
  assert.deepEqual(spec.subactions, ['clear']);
  assert.equal(findCommandSpec('activity'), spec);
  const parsed = parseCliArgs(['log', '--action', 'update', '--limit', '5', '--clear']);
  assert.equal(parsed.cliAction, 'update');
  assert.equal(parsed.cliLimitOverride, '5');
  assert.ok(parsed.flags.has('--clear'));
  assert.match(parseCliArgs(['log', '--action']).cliArgError, /--action/);
  const dir = makeConfigDir();
  const help = await runHm(['log', '--help'], dir);
  assert.equal(help.status, 0);
  assert.match(help.stdout, /hm log \[clear\] \[--limit <N\|all>\] \[--action <type>\] \[--json\|--format <text\|json>\] \[--clear\] \[--yes\|-y\]/);
  assert.match((await runHm(['--help'], dir)).stdout, /hm log \[clear\] \[--limit <N\|all>\] /);
  const man = fs.readFileSync(path.join(path.dirname(BIN_PATH), '..', 'man', 'hm.1'), 'utf8');
  assert.match(man, /hm log/);
  assert.match(man, /\\-\\-clear|--clear/);
  assert.equal(fs.existsSync(logFile(dir)), false, 'help output writes nothing');
});

test('#255 symlink refusal: appends, reads, and `hm log` never follow a symlinked activity.jsonl', posixOnly, async () => {
  const dir = makeConfigDir();
  const victim = path.join(ROOT, `victim-${dirSeq}.txt`);
  const original = `${JSON.stringify({ action: 'update', summary: 'foreign record' })}\n`;
  fs.writeFileSync(victim, original);
  fs.symlinkSync(victim, logFile(dir));

  const res = appendActivity({ action: 'update', summary: 'must not land in victim' }, { configDir: dir, enabled: true });
  assert.deepEqual([res.ok, res.written, res.reason], [false, false, 'unsafe-target']);
  assert.equal(fs.readFileSync(victim, 'utf8'), original, 'symlink target is untouched');
  assert.equal(fs.lstatSync(logFile(dir)).isSymbolicLink(), true);

  const read = readActivityLog({ configDir: dir });
  assert.deepEqual([read.ok, read.reason, read.entries.length], [false, 'unsafe-target', 0]);
  assert.deepEqual(loadPersistedActivity(10, { configDir: dir }), []);

  const cli = await runHm(['log'], dir);
  assert.equal(cli.status, 1);
  assert.match(cli.stderr, /symbolic link/);
  assert.equal(cli.stdout.includes('foreign record'), false);
  // A mutating command still succeeds, and still does not write through the link.
  assert.equal((await runHm(['config', 'density', 'compact'], dir)).status, 0);
  assert.equal(fs.readFileSync(victim, 'utf8'), original);

  // A dangling symlink is refused too (O_CREAT must not create the link target).
  const dangling = makeConfigDir();
  const ghost = path.join(ROOT, `ghost-${dirSeq}.txt`);
  fs.symlinkSync(ghost, logFile(dangling));
  assert.equal(appendActivity({ action: 'clean', summary: 's' }, { configDir: dangling, enabled: true }).reason, 'unsafe-target');
  assert.equal(fs.existsSync(ghost), false);

  // `--clear` removes the link itself, never its target.
  assert.equal((await runHm(['log', '--clear', '--yes'], dir)).status, 0);
  assert.equal(fs.existsSync(logFile(dir)), false);
  assert.equal(fs.readFileSync(victim, 'utf8'), original);
});

test('#255 CLI E2E smoke: bin/hm.js records activity and serves `hm log --json`', () => {
  const dir = makeConfigDir();
  const cfg = runHmSubprocess(['config', 'density', 'compact', '--json'], dir);
  assert.equal(cfg.status, 0, cfg.stderr);
  const logRes = runHmSubprocess(['log', '--json'], dir);
  assert.equal(logRes.status, 0, logRes.stderr);
  const parsed = JSON.parse(logRes.stdout);
  assert.equal(parsed.count, 1);
  assert.equal(parsed.entries[0].action, 'config');
});

test('#255 unsafe targets: hard links and FIFOs are refused without blocking', posixOnly, () => {
  const linked = makeConfigDir();
  const other = path.join(ROOT, `hardlink-src-${dirSeq}.txt`);
  fs.writeFileSync(other, 'keep me\n');
  fs.linkSync(other, logFile(linked));
  assert.equal(appendActivity({ action: 'update', summary: 's' }, { configDir: linked, enabled: true }).reason, 'unsafe-target');
  assert.equal(fs.readFileSync(other, 'utf8'), 'keep me\n');
  assert.equal(readActivityLog({ configDir: linked }).reason, 'unsafe-target');

  const fifoDir = makeConfigDir();
  const mk = spawnSync('mkfifo', [logFile(fifoDir)]);
  if (mk.status === 0) {
    assert.equal(appendActivity({ action: 'update', summary: 's' }, { configDir: fifoDir, enabled: true }).reason, 'unsafe-target');
    assert.equal(readActivityLog({ configDir: fifoDir }).ok, false);
  }
});

test('#255 hm log: cmdLog rejects an invalid --limit even when called without startup validation', async () => {
  const { cmdLog } = await import('../../src/cli/log.js');
  for (const bad of ['abc', '-5', '1.5', '', '0x10', '1e2']) {
    await assert.rejects(
      cmdLog({ flags: new Set(['--limit', '--json']), positional: [], cliLimitOverride: bad }),
      (err) => err instanceof CliError && err.exitCode === 2 && /--limit/.test(err.message)
    );
  }
});

test('#255 selectActivityEntries: newest first with optional action filter and cap', () => {
  const entries = ['update', 'install', 'update', 'clean'].map((action, i) => sanitizeActivityEntry({ action, summary: `s${i}` }));
  assert.deepEqual(selectActivityEntries(entries).map((e) => e.summary), ['s3', 's2', 's1', 's0']);
  assert.deepEqual(selectActivityEntries(entries, { action: 'update' }).map((e) => e.summary), ['s2', 's0']);
  assert.deepEqual(selectActivityEntries(entries, { limit: 1 }).map((e) => e.summary), ['s3']);
  assert.equal(selectActivityEntries(entries, { limit: 0 }).length, 4);
  assert.deepEqual(selectActivityEntries(null), []);
});

test('#255 TUI: Log Modal labels map to activity actions and records are persisted as source "tui"', () => {
  assert.deepEqual(inferTuiActivity('Updating Claude Code'), { action: 'update', targets: ['Claude Code'] });
  assert.deepEqual(inferTuiActivity('Updating Codex in WSL (Ubuntu)'), { action: 'update', targets: ['Codex in WSL (Ubuntu)'] });
  assert.deepEqual(inferTuiActivity('Installing tokenade'), { action: 'install', targets: ['tokenade'] });
  assert.deepEqual(inferTuiActivity('Reinstalling Cursor'), { action: 'install', targets: ['Cursor'] });
  assert.deepEqual(inferTuiActivity('Repairing Hermes'), { action: 'repair', targets: ['Hermes'] });
  assert.deepEqual(inferTuiActivity('Fixing arch · Gemini CLI'), { action: 'repair', targets: ['Gemini CLI'] });
  assert.deepEqual(inferTuiActivity('Applying 3 safe-auto fix(es)'), { action: 'repair', targets: [] });
  assert.deepEqual(inferTuiActivity('Self-updating hm'), { action: 'self-update', targets: ['hm'] });
  assert.deepEqual(inferTuiActivity('Removing duplicate Claude Code'), { action: 'dedupe', targets: ['Claude Code'] });
  assert.deepEqual(inferTuiActivity('Deduplicating Codex'), { action: 'dedupe', targets: ['Codex'] });
  assert.deepEqual(inferTuiActivity('Update Selected (4)'), { action: 'update', targets: [] });
  assert.deepEqual(inferTuiActivity('Install Selected (2)'), { action: 'install', targets: [] });
  assert.deepEqual(inferTuiActivity('Update all 5 outdated harnesses'), { action: 'update', targets: [] });
  assert.deepEqual(inferTuiActivity('Update 2 visible outdated harness(es)'), { action: 'update', targets: [] });
  assert.deepEqual(inferTuiActivity('Adding Tool to User PATH'), { action: 'config', targets: ['User PATH'] });
  for (const readOnly of ['Running claude doctor', 'Running 2 native doctor(s)', '', null]) {
    assert.equal(inferTuiActivity(readOnly), null, String(readOnly));
  }

  const dir = makeConfigDir();
  const res = recordTuiActivity(
    { source: 'cli', action: 'update', targets: ['Claude Code'], outcome: 'failed', durationMs: 900, summary: 'Updating Claude Code', error: `npm ERR! ${SECRETS.github}` },
    { configDir: dir, config: { activityLogEnabled: true } }
  );
  assert.equal(res.written, true);
  assert.equal(recordTuiActivity(null, { configDir: dir }), null);
  assert.equal(recordTuiActivity({ summary: 'no action' }, { configDir: dir }), null);
  const persisted = loadPersistedActivity(50, { configDir: dir });
  assert.equal(persisted.length, 1);
  assert.deepEqual([persisted[0].source, persisted[0].action, persisted[0].outcome], ['tui', 'update', 'failed']);
  assert.equal(fs.readFileSync(logFile(dir), 'utf8').includes(SECRETS.github), false);
  assert.deepEqual(loadPersistedActivity(50, { configDir: makeConfigDir() }), []);
});

test('#255 TUI `N` modal: renders persisted history alongside live session notices', () => {
  setIconMode('ascii');
  const session = [
    { ts: Date.parse('2026-03-01T10:05:00'), level: 'ok', text: 'Backup checkpoint saved: snap-live' },
    { ts: Date.parse('2026-03-01T10:04:00'), level: 'error', text: 'Session-only failure toast' },
  ];
  const persisted = [
    sanitizeActivityEntry({ timestamp: '2026-02-27T08:30:00.000Z', source: 'cli', action: 'update', targets: ['claude'], outcome: 'ok', summary: 'hm update' }),
    sanitizeActivityEntry({ timestamp: '2026-02-26T08:30:00.000Z', source: 'tui', action: 'install', targets: ['Codex'], outcome: 'failed', summary: 'Installing Codex', error: 'exit 1' }),
    sanitizeActivityEntry({ timestamp: '2026-02-25T08:30:00.000Z', source: 'cli', action: 'clean', outcome: 'dry-run', summary: 'hm clean' }),
    sanitizeActivityEntry({ timestamp: '2026-02-24T08:30:00.000Z', source: 'tui', action: 'restore', targets: ['snap-9'], outcome: 'cancelled', summary: 'Restore backup snapshot' }),
  ];
  const render = (nm, history, w = 100, h = 30, meta = null) =>
    buildNoticesModal(nm, history, w, h, meta).map((l) => stripAnsi(l));

  const both = render({ scrollOffset: 0, persisted }, session);
  const text = both.join('\n');
  assert.match(text, /Activity & Notices/);
  assert.match(text, /2 notices \| 4 saved/);
  assert.match(text, /Backup checkpoint saved: snap-live/);
  assert.match(text, /Session-only failure toast/);
  assert.match(text, /Saved history \(hm log \| 4 newest\)/);
  assert.match(text, /ok\s+cli \| update claude \| hm update/);
  assert.match(text, /fail\s+tui \| install Codex \| Installing Codex \| exit 1/);
  assert.match(text, /dry\s+cli \| clean \| hm clean/);
  assert.match(text, /stop\s+tui \| restore snap-9 \| Restore backup snapshot/);
  assert.match(text, /\d{2}-\d{2} \d{2}:\d{2}/);
  assert.ok(text.indexOf('Session-only failure toast') < text.indexOf('Saved history'), 'session notices come first');
  const widths = new Set(both.map((l) => l.length));
  assert.equal(widths.size, 1, 'every modal row has the same visible width');

  // Persisted history alone replaces the empty-state message.
  const savedOnly = render({ scrollOffset: 0, persisted }, []).join('\n');
  assert.match(savedOnly, /0 notices \| 4 saved/);
  assert.match(savedOnly, /Saved history/);
  assert.equal(savedOnly.includes('No activity notices recorded'), false);

  // Without persisted history the popup is unchanged from the session-only layout.
  const sessionOnly = render({ scrollOffset: 0 }, session).join('\n');
  assert.equal(sessionOnly.includes('Saved history'), false);
  assert.match(sessionOnly, /2 notices/);
  assert.equal(/\d saved/.test(sessionOnly), false);
  assert.match(render({ scrollOffset: 0, persisted: [] }, []).join('\n'), /No activity notices recorded in this session yet\./);
  assert.deepEqual(render({ scrollOffset: 0, persisted: [] }, session), render({ scrollOffset: 0 }, session));

  // Narrow terminals and long histories stay bounded and scrollable.
  const many = Array.from({ length: 40 }, (_, i) =>
    sanitizeActivityEntry({ action: 'update', targets: [`harness-${i}`], summary: `Updating harness-${i} with a fairly long summary line` })
  );
  const meta = { maxScroll: 0 };
  const narrow = render({ scrollOffset: 0, persisted: many }, session, 50, 16, meta);
  assert.ok(narrow.length <= 16);
  assert.ok(narrow.every((l) => l.length <= 50));
  assert.ok(meta.maxScroll > 0);
  const scrolled = render({ scrollOffset: meta.maxScroll, persisted: many }, session, 50, 16).join('\n');
  assert.match(scrolled, /harness-39/);

  // Hostile persisted text cannot smuggle escape sequences into the frame.
  const hostile = buildNoticesModal(
    { scrollOffset: 0, persisted: [{ timestamp: 'bad', source: 'cli', action: 'update', targets: ['x\x1b[2J'], outcome: 'ok', summary: 'evil\x1b]0;title\x07\nnext' }] },
    [],
    100,
    30
  ).join('\n');
  assert.equal(hostile.includes('\x1b[2J'), false);
  assert.equal(hostile.includes('\x1b]0;'), false);
  assert.match(stripAnsi(hostile), /--\.-- --:--/);
});
