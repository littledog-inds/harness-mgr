// Error journal (#675): redaction before write, fingerprint dedupe, safe persistence, issue linkage,
// duplicate-upload prevention, GitHub status refresh, and the batch upload with mocked `gh`.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { rmTemp } from '../helpers/rm-temp.js';

// Isolate home/config BEFORE importing app modules so nothing touches the developer's real directories.
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-675-'));
const ISOLATED_HOME = path.join(ROOT, 'home');
const PROCESS_CONFIG = path.join(ROOT, 'process-config');
fs.mkdirSync(ISOLATED_HOME, { recursive: true });
fs.mkdirSync(PROCESS_CONFIG, { recursive: true });
const ENV_KEYS = ['HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'XDG_CONFIG_HOME', 'HM_CONFIG_DIR', 'HM_OFFLINE'];
const SAVED_ENV = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
Object.assign(process.env, {
  HOME: ISOLATED_HOME,
  USERPROFILE: ISOLATED_HOME,
  APPDATA: ROOT,
  LOCALAPPDATA: ROOT,
  XDG_CONFIG_HOME: ROOT,
  HM_CONFIG_DIR: PROCESS_CONFIG,
});
delete process.env.HM_OFFLINE;
after(() => {
  for (const [k, v] of Object.entries(SAVED_ENV)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  rmTemp(ROOT);
});

const journal = await import('../../src/error-journal.js');
const upload = await import('../../src/error-upload.js');

const IS_WIN = process.platform === 'win32';
let dirSeq = 0;
function freshDir() {
  const dir = path.join(ROOT, `cfg-${++dirSeq}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}
const journalFile = (dir) => path.join(dir, journal.ERROR_JOURNAL_FILENAME);
// Secret-shaped values are assembled at runtime so scanners never see a literal credential in this file.
const FAKE_GH_TOKEN = ['ghp', 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8'].join('_');
const FAKE_HOST = 'build-box-7731.example.internal';
const FAKE_USER = 'zelda_tester';

function makeError(message, { code, stack } = {}) {
  const err = /** @type {any} */ (new Error(message));
  if (code) err.code = code;
  if (stack !== undefined) err.stack = stack;
  return err;
}

test('redactErrorText removes tokens, env values, credential paths, home paths, user name, and host name', () => {
  const home = path.join(ROOT, 'u', FAKE_USER);
  const raw = `failed GH_TOKEN=${FAKE_GH_TOKEN} reading ${home}/.ssh/id_rsa on ${FAKE_HOST} via ${FAKE_USER}@vpn in /srv/${FAKE_USER}/cache and C:\\Users\\${FAKE_USER}\\x (Bearer ${FAKE_GH_TOKEN})`;
  const out = journal.redactErrorText(raw, { homeDir: home, username: FAKE_USER, hostname: FAKE_HOST });
  assert.ok(!out.includes(FAKE_GH_TOKEN), out);
  assert.ok(!out.includes(FAKE_USER), out);
  assert.ok(!out.includes(FAKE_HOST), out);
  assert.ok(!out.includes('build-box-7731'), out);
  assert.ok(!out.includes('id_rsa'), out);
  assert.ok(!/[\r\n]/.test(out));
  // A distinctive user name is removed from prose too.
  const prose = journal.redactErrorText(`permission denied for user ${FAKE_USER}; owner '${FAKE_USER}' differs`, { username: FAKE_USER, hostname: null, homeDir: '' });
  assert.ok(!prose.includes(FAKE_USER), prose);
  // A generic user name is replaced only in paths and logins: a user named `dev` keeps `--save-dev` intact.
  assert.equal(journal.redactErrorText('npm i --save-dev failed for dev', { username: 'dev', hostname: null, homeDir: '' }), 'npm i --save-dev failed for dev');
  assert.equal(journal.redactErrorText('open /home/dev/x', { username: 'dev', hostname: null, homeDir: '' }), 'open /home/[USER]/x');
  // Short or generic names never mangle ordinary words.
  assert.equal(journal.redactErrorText('the user is root', { username: 'root', hostname: 'localhost', homeDir: '' }), 'the user is root');
});

test('recordError redacts BEFORE writing: the raw file never holds a secret and is mode 0600', () => {
  const dir = freshDir();
  const err = makeError(`gh failed with token ${FAKE_GH_TOKEN} in ${os.homedir()}/project`);
  const res = journal.recordError(err, { configDir: dir, kind: 'exception', subcommand: 'update', appVersion: '2.14.0' });
  assert.equal(res.ok, true);
  assert.equal(res.written, true);
  const raw = fs.readFileSync(journalFile(dir), 'utf8');
  assert.ok(!raw.includes(FAKE_GH_TOKEN), 'token must be redacted before it reaches disk');
  assert.ok(!raw.includes(os.homedir()), 'home path must be redacted before it reaches disk');
  assert.match(raw, /\[REDACTED\]/);
  if (!IS_WIN) assert.equal(fs.statSync(journalFile(dir)).mode & 0o777, 0o600);
  const entry = JSON.parse(raw.trim());
  assert.equal(entry.state, 'new');
  assert.equal(entry.subcommand, 'update');
  assert.equal(entry.appVersion, '2.14.0');
  assert.match(entry.fingerprint, /^[0-9a-f]{16}$/);
  assert.equal(entry.id, entry.fingerprint.slice(0, 8));
});

test('repeats of one error increment count instead of adding records; volatile numbers do not split groups', () => {
  const dir = freshDir();
  const opts = { configDir: dir, kind: 'cli-failure', subcommand: 'install', now: Date.parse('2026-12-01T00:00:00Z') };
  const first = journal.recordError(makeError('install failed for pid 4242 (exit 1)', { code: 'EINSTALL' }), opts);
  const second = journal.recordError(makeError('install failed for pid 9999 (exit 1)', { code: 'EINSTALL' }), {
    ...opts,
    now: Date.parse('2026-12-02T00:00:00Z'),
  });
  assert.equal(first.isNew, true);
  assert.equal(second.isNew, false);
  const read = journal.readErrorJournal({ configDir: dir });
  assert.equal(read.entries.length, 1);
  assert.equal(read.entries[0].count, 2);
  assert.equal(read.entries[0].firstSeen, '2026-12-01T00:00:00.000Z');
  assert.equal(read.entries[0].lastSeen, '2026-12-02T00:00:00.000Z');

  // Another subcommand or code is a different bug.
  journal.recordError(makeError('install failed for pid 1 (exit 1)', { code: 'EINSTALL' }), { ...opts, subcommand: 'update' });
  journal.recordError(makeError('install failed for pid 1 (exit 1)', { code: 'EOTHER' }), opts);
  assert.equal(journal.readErrorJournal({ configDir: dir }).entries.length, 3);
});

test('fingerprint ignores line numbers and install paths but keeps the top frames', () => {
  const a = journal.computeErrorFingerprint({ code: 'X', message: 'boom', stack: ['at f (src/cli/a.js:10:2)'], subcommand: 'status' });
  const b = journal.computeErrorFingerprint({ code: 'X', message: 'boom', stack: ['at f (src/cli/a.js:99:7)'], subcommand: 'status' });
  const c = journal.computeErrorFingerprint({ code: 'X', message: 'boom', stack: ['at g (src/cli/b.js:10:2)'], subcommand: 'status' });
  assert.equal(a, b);
  assert.notEqual(a, c);
});

test('stack frames keep repo-relative hm paths and reduce foreign paths to a file name (POSIX, Windows, file URLs)', () => {
  const posixRoot = '/opt/tools/lib/node_modules/harness-mgr';
  const winRoot = 'C:\\Users\\someone\\AppData\\Roaming\\npm\\node_modules\\harness-mgr';
  assert.equal(journal.reducePathTokens(`at f (${posixRoot}/src/cli/a.js:1:2)`, posixRoot), 'at f (src/cli/a.js:1:2)');
  assert.equal(journal.reducePathTokens(`at file://${posixRoot}/bin/hm.js:3:4`, posixRoot), 'at bin/hm.js:3:4');
  assert.equal(journal.reducePathTokens(`at f (${winRoot}\\src\\tui.js:5:6)`, winRoot), 'at f (src/tui.js:5:6)');
  assert.equal(journal.reducePathTokens('at file:///C:/Users/someone/proj/secret-app/index.js:1:1', posixRoot), 'at <path>/index.js:1:1');
  assert.equal(journal.reducePathTokens('at g (/home/someone/secret-project/x.js:9:1)', posixRoot), 'at g (<path>/x.js:9:1)');
  assert.equal(journal.reducePathTokens('at async Promise.all (index 0)', posixRoot), 'at async Promise.all (index 0)');

  const frames = journal.extractStackFrames(
    ['Error: x', '    at node:internal/process/task_queues:95:5', '    at f (/home/someone/secret-project/x.js:9:1)'].join('\n')
  );
  assert.deepEqual(frames, ['at f (<path>/x.js:9:1)']);
});

test('records are re-sanitized on read: unknown keys, control characters, and bad issue URLs are dropped', () => {
  const dir = freshDir();
  const forged = {
    fingerprint: '0123456789abcdef',
    message: `\u001b[31mred\u001b[0m and ${FAKE_GH_TOKEN}`,
    code: 'X',
    state: 'new',
    issueNumber: 12,
    issueUrl: 'https://evil.example/issues/12',
    evil: 'payload',
    count: 'lots',
    firstSeen: 'yesterday',
  };
  fs.writeFileSync(journalFile(dir), `${JSON.stringify(forged)}\nnot json\n`, { mode: 0o600 });
  const read = journal.readErrorJournal({ configDir: dir });
  assert.equal(read.ok, true);
  assert.equal(read.entries.length, 1);
  const e = read.entries[0];
  assert.equal(Object.hasOwn(e, 'evil'), false);
  assert.ok(!e.message.includes('\u001b'));
  assert.ok(!e.message.includes(FAKE_GH_TOKEN));
  assert.equal(e.issueUrl, null);
  assert.equal(e.count, 1);
  assert.match(e.firstSeen, /^\d{4}-\d{2}-\d{2}T/);
  // A linked issue number can never be re-armed as `new`, so it is never uploaded again.
  assert.equal(e.state, 'uploaded');
});

test('a symlinked or hard-linked journal is refused and never written through', { skip: IS_WIN }, () => {
  const dir = freshDir();
  const target = path.join(ROOT, `target-${dirSeq}.txt`);
  fs.writeFileSync(target, 'precious\n', { mode: 0o600 });
  fs.symlinkSync(target, journalFile(dir));
  const read = journal.readErrorJournal({ configDir: dir });
  assert.equal(read.ok, false);
  assert.equal(read.reason, 'unsafe-target');
  const res = journal.recordError(makeError('boom'), { configDir: dir });
  assert.equal(res.written, false);
  assert.equal(fs.readFileSync(target, 'utf8'), 'precious\n');

  const dir2 = freshDir();
  const other = path.join(ROOT, `hard-${dirSeq}.jsonl`);
  fs.writeFileSync(other, '', { mode: 0o600 });
  fs.linkSync(other, journalFile(dir2));
  assert.equal(journal.readErrorJournal({ configDir: dir2 }).reason, 'unsafe-target');
});

test('nothing is written when the journal is disabled in config', () => {
  const dir = freshDir();
  const res = journal.recordError(makeError('boom'), { configDir: dir, config: { errorJournalEnabled: false } });
  assert.equal(res.written, false);
  assert.equal(res.reason, 'disabled');
  assert.equal(fs.existsSync(journalFile(dir)), false);
  assert.equal(journal.isErrorJournalEnabled({ config: {} }), true);
});

test('one Error object is recorded once even when several capture points see it', () => {
  const dir = freshDir();
  const err = makeError('shared failure');
  assert.equal(journal.recordError(err, { configDir: dir }).written, true);
  const again = journal.recordError(err, { configDir: dir });
  assert.equal(again.reason, 'already-recorded');
  assert.equal(journal.wasErrorRecorded(err), true);
  assert.equal(journal.readErrorJournal({ configDir: dir }).entries[0].count, 1);
});

test('the journal is a bounded ring: the oldest records drop past the cap', () => {
  const dir = freshDir();
  const base = Date.parse('2026-01-01T00:00:00Z');
  const lines = [];
  for (let i = 0; i < journal.ERROR_JOURNAL_MAX_ENTRIES + 5; i++) {
    lines.push(JSON.stringify({ message: `distinct failure ${'abcdefghij'[i % 10]}${i.toString(36)}x`, code: `C${i}`, firstSeen: new Date(base + i * 1000).toISOString(), lastSeen: new Date(base + i * 1000).toISOString() }));
  }
  fs.writeFileSync(journalFile(dir), `${lines.join('\n')}\n`, { mode: 0o600 });
  journal.recordError(makeError('newest'), { configDir: dir, now: base + 10_000_000 });
  const read = journal.readErrorJournal({ configDir: dir });
  assert.equal(read.entries.length, journal.ERROR_JOURNAL_MAX_ENTRIES);
  assert.equal(read.entries[0].message, 'newest');
  assert.ok(!read.entries.some((e) => e.code === 'C0'), 'the oldest record is dropped');
});

test('patchErrorEntries, findErrorEntries, and clearErrorJournal', () => {
  const dir = freshDir();
  const { entry } = journal.recordError(makeError('to dismiss'), { configDir: dir });
  assert.deepEqual(journal.findErrorEntries([entry], entry.id).map((e) => e.id), [entry.id]);
  assert.deepEqual(journal.findErrorEntries([entry], 'zz'), []);
  const res = journal.patchErrorEntries({ [entry.fingerprint]: { state: 'dismissed' } }, { configDir: dir });
  assert.equal(res.updated, 1);
  assert.equal(journal.readErrorJournal({ configDir: dir }).entries[0].state, 'dismissed');
  assert.equal(journal.clearErrorJournal({ configDir: dir }).removed, true);
  assert.equal(journal.readErrorJournal({ configDir: dir }).exists, false);
  assert.equal(journal.clearErrorJournal({ configDir: dir }).removed, false);
});

test('describeIssueStatus maps GitHub state, labels, and milestone', () => {
  const e = { state: 'new', issueNumber: null, issueUrl: null, issueLabels: [] };
  assert.equal(journal.describeIssueStatus(/** @type {any} */ (e)), 'not uploaded');
  assert.equal(journal.describeIssueStatus(/** @type {any} */ ({ ...e, state: 'dismissed' })), 'dismissed');
  const linked = { ...e, state: 'uploaded', issueNumber: 7, issueState: 'open' };
  assert.equal(journal.describeIssueStatus(/** @type {any} */ (linked)), 'open');
  assert.equal(journal.describeIssueStatus(/** @type {any} */ ({ ...linked, issueLabels: ['status: in progress'] })), 'in progress');
  assert.equal(journal.describeIssueStatus(/** @type {any} */ ({ ...linked, issueState: 'closed', issueMilestone: 'v2.14.0' })), 'fixed in v2.14.0');
  assert.equal(journal.describeIssueStatus(/** @type {any} */ ({ ...linked, issueState: 'closed', issueMilestone: '2.15.1' })), 'fixed in v2.15.1');
  assert.equal(journal.describeIssueStatus(/** @type {any} */ ({ ...linked, issueState: 'closed' })), 'closed');
  assert.equal(journal.describeIssueStatus(/** @type {any} */ ({ ...linked, issueState: 'closed', issueStateReason: 'not_planned', issueMilestone: 'v2.14.0' })), 'closed (not planned)');
});

test('buildErrorIssueDraft carries the fingerprint marker and only redacted, neutralized text', () => {
  const entry = journal.sanitizeErrorEntry({
    message: `boom @someone \`\`\` breakout ${FAKE_GH_TOKEN}`,
    code: 'EBOOM',
    subcommand: 'install',
    stack: ['at f (src/cli/a.js:1:2)'],
    appVersion: '2.14.0',
  });
  const draft = upload.buildErrorIssueDraft(/** @type {any} */ (entry), { nodeVersion: '22.1.0' });
  assert.match(draft.title, /^\[hm error\] EBOOM: /);
  assert.ok(!draft.title.includes('@'), 'no @-mention in the title');
  assert.ok(draft.body.includes(upload.fingerprintMarker(entry.fingerprint)));
  assert.ok(!draft.body.includes(FAKE_GH_TOKEN));
  assert.equal((draft.body.match(/```/g) || []).length, 4, 'a message cannot open or close a code fence');
  assert.match(draft.body, /Node\.js 22/);
  assert.match(draft.body, /`hm install`/);
  assert.match(draft.body, /src\/cli\/a\.js/);

  // Backslashes are escaped before pipes so a trailing backslash cannot unescape a table separator.
  const pipeDraft = upload.buildErrorIssueDraft(/** @type {any} */ ({ ...entry, code: 'A\\|B' }), { nodeVersion: '22.1.0' });
  assert.ok(pipeDraft.body.includes('| Code | `A\\\\\\|B` |'), 'backslashes and pipes in table cells are both escaped');
});

function seedEntries(dir, specs) {
  for (const s of specs) journal.recordError(makeError(s.message, { code: s.code }), { configDir: dir, subcommand: s.subcommand || 'status' });
  return journal.readErrorJournal({ configDir: dir }).entries;
}

function mockGh({ existing = [], status = {} } = {}) {
  const calls = [];
  const runGh = async (args) => {
    calls.push(args);
    if (args[0] === 'issue' && args[1] === 'list') return { ok: true, stdout: JSON.stringify(existing) };
    if (args[0] === 'issue' && args[1] === 'view') {
      const n = Number(args[2]);
      return status[n] ? { ok: true, stdout: JSON.stringify(status[n]) } : { ok: false, stdout: '', stderr: 'not found' };
    }
    return { ok: false, stdout: '' };
  };
  return { runGh, calls };
}

test('uploadErrorBatch files each new error once, persists issue numbers immediately, and never re-uploads', async () => {
  const dir = freshDir();
  const entries = seedEntries(dir, [
    { message: 'first failure', code: 'EA' },
    { message: 'second failure', code: 'EB' },
  ]);
  const { runGh } = mockGh();
  const submitted = [];
  let next = 700;
  const submit = async (draft) => {
    submitted.push(draft);
    // Each issue number must be on disk before the next issue is created.
    const onDisk = journal.readErrorJournal({ configDir: dir }).entries.filter((e) => e.issueNumber).length;
    assert.equal(onDisk, submitted.length - 1);
    return { ok: true, issueUrl: `https://github.com/littledog-inds/harness-mgr/issues/${++next}` };
  };
  const res = await upload.uploadErrorBatch(entries, { configDir: dir, runGh, submit, now: Date.parse('2026-12-10T00:00:00Z') });
  assert.deepEqual(res.results.map((r) => r.action), ['created', 'created']);
  assert.equal(submitted.length, 2);
  const after1 = journal.readErrorJournal({ configDir: dir }).entries;
  assert.deepEqual(after1.map((e) => e.state), ['uploaded', 'uploaded']);
  assert.deepEqual(after1.map((e) => e.issueNumber).sort(), [701, 702]);
  assert.ok(after1.every((e) => /\/issues\/70[12]$/.test(e.issueUrl)));
  assert.ok(after1.every((e) => e.issueState === 'open'));

  // Second run: the persisted numbers prevent any duplicate.
  const again = await upload.uploadErrorBatch(after1, { configDir: dir, runGh, submit });
  assert.deepEqual(again.results.map((r) => r.action), ['skipped', 'skipped']);
  assert.equal(submitted.length, 2);

  // A repeat of an uploaded error (same throw site) bumps its count but stays linked.
  seedEntries(dir, [{ message: 'first failure', code: 'EA' }]);
  const bumped = journal.readErrorJournal({ configDir: dir }).entries.find((e) => e.code === 'EA');
  assert.equal(bumped.count, 2);
  assert.equal(bumped.state, 'uploaded');
});

test('uploadErrorBatch links an open issue that another machine filed for the same fingerprint', async () => {
  const dir = freshDir();
  const [entry] = seedEntries(dir, [{ message: 'cross machine', code: 'EX' }]);
  const marker = upload.fingerprintMarker(entry.fingerprint);
  const { runGh, calls } = mockGh({
    existing: [
      // A loose search hit without the exact marker must not be linked.
      { number: 5, url: 'https://github.com/littledog-inds/harness-mgr/issues/5', state: 'OPEN', body: 'unrelated', labels: [] },
      { number: 42, url: 'https://github.com/littledog-inds/harness-mgr/issues/42', state: 'OPEN', body: `<!-- ${marker} -->`, labels: [{ name: 'status: in progress' }], milestone: { title: 'v2.14.0' } },
    ],
  });
  let submits = 0;
  const res = await upload.uploadErrorBatch([entry], { configDir: dir, runGh, submit: async () => ({ ok: true, issueUrl: `https://github.com/x/y/issues/${++submits}` }) });
  assert.equal(submits, 0);
  assert.deepEqual(res.results.map((r) => [r.action, r.issueNumber]), [['linked', 42]]);
  const listCall = calls.find((a) => a[1] === 'list');
  assert.ok(listCall.includes('--search'));
  assert.ok(listCall[listCall.indexOf('--search') + 1].includes(marker));
  assert.equal(listCall[listCall.indexOf('--repo') + 1], 'github.com/littledog-inds/harness-mgr');
  const saved = journal.readErrorJournal({ configDir: dir }).entries[0];
  assert.equal(saved.issueNumber, 42);
  assert.equal(saved.state, 'uploaded');
  assert.equal(journal.describeIssueStatus(saved), 'in progress');
  assert.equal(saved.issueMilestone, 'v2.14.0');
});

test('uploadErrorBatch: dry run sends nothing; a timed-out create stops the batch; failures stay new', async () => {
  const dir = freshDir();
  const entries = seedEntries(dir, [
    { message: 'one', code: 'E1' },
    { message: 'two', code: 'E2' },
    { message: 'three', code: 'E3' },
  ]);
  let submits = 0;
  const dry = await upload.uploadErrorBatch(entries, { configDir: dir, dryRun: true, submit: async () => { submits++; return { ok: true }; } });
  assert.ok(dry.results.every((r) => r.action === 'would-create'));
  assert.equal(submits, 0);

  const { runGh } = mockGh();
  const res = await upload.uploadErrorBatch(entries, {
    configDir: dir,
    runGh,
    submit: async () => {
      submits++;
      return submits === 1 ? { ok: false, error: 'HTTP 502' } : { ok: false, timedOut: true, error: 'Submission timed out' };
    },
  });
  assert.deepEqual(res.results.map((r) => r.action), ['failed', 'failed']);
  assert.equal(submits, 2, 'the batch stops after a timeout so a retry can find the issue first');
  assert.ok(journal.readErrorJournal({ configDir: dir }).entries.every((e) => e.state === 'new' && !e.issueNumber));
});

test('refreshErrorStatuses updates and caches live status; honors the TTL, force, offline mode, and a missing gh', async () => {
  const dir = freshDir();
  const [entry] = seedEntries(dir, [{ message: 'tracked', code: 'ET' }]);
  journal.patchErrorEntries({ [entry.fingerprint]: { state: 'uploaded', issueNumber: 88, issueUrl: 'https://github.com/littledog-inds/harness-mgr/issues/88', issueState: 'open' } }, { configDir: dir });
  const linked = journal.readErrorJournal({ configDir: dir }).entries;
  const { runGh, calls } = mockGh({
    status: { 88: { number: 88, url: 'https://github.com/littledog-inds/harness-mgr/issues/88', state: 'CLOSED', stateReason: 'COMPLETED', labels: [{ name: 'type: bug' }], milestone: { title: 'v2.14.0' } } },
  });
  const now = Date.parse('2026-12-10T12:00:00Z');
  const res = await upload.refreshErrorStatuses(linked, { configDir: dir, runGh, now, env: {} });
  assert.equal(res.checked, 1);
  assert.deepEqual(calls[0].slice(0, 3), ['issue', 'view', '88']);
  const cached = journal.readErrorJournal({ configDir: dir }).entries[0];
  assert.equal(cached.issueState, 'closed');
  assert.equal(journal.describeIssueStatus(cached), 'fixed in v2.14.0');
  assert.deepEqual(cached.issueLabels, ['type: bug']);
  assert.equal(cached.lastCheckedAt, new Date(now).toISOString());

  // Within the TTL nothing is fetched; --refresh (force) fetches anyway.
  const skipped = await upload.refreshErrorStatuses([cached], { configDir: dir, runGh, now: now + 60_000, env: {} });
  assert.equal(skipped.checked, 0);
  assert.equal(skipped.skipped, 1);
  const forced = await upload.refreshErrorStatuses([cached], { configDir: dir, runGh, now: now + 60_000, force: true, env: {} });
  assert.equal(forced.checked, 1);

  // Offline: no gh call at all; the cached status stays.
  const before = calls.length;
  const offline = await upload.refreshErrorStatuses([cached], { configDir: dir, runGh, force: true, env: { HM_OFFLINE: '1' } });
  assert.equal(offline.offline, true);
  assert.equal(calls.length, before);

  // A failed lookup counts as failed and keeps the last known status.
  const failing = await upload.refreshErrorStatuses([cached], { configDir: dir, runGh: async () => ({ ok: false, stdout: '' }), force: true, env: {} });
  assert.equal(failing.failed, 1);
  assert.equal(journal.readErrorJournal({ configDir: dir }).entries[0].issueState, 'closed');
});

test('isOfflineError and mapGhIssue', () => {
  assert.equal(upload.isOfflineError(/** @type {any} */ ({ code: 'ENOTFOUND', message: 'x' })), true);
  assert.equal(upload.isOfflineError(/** @type {any} */ ({ code: 'ERROR', message: 'getaddrinfo EAI_AGAIN api.github.com' })), true);
  assert.equal(upload.isOfflineError(/** @type {any} */ ({ code: 'TypeError', message: 'x is undefined' })), false);
  const mapped = upload.mapGhIssue({ number: 3, url: 'https://github.com/a/b/issues/3', state: 'OPEN', labels: ['x', { name: 'y' }, 7] });
  assert.deepEqual(mapped, { issueNumber: 3, issueUrl: 'https://github.com/a/b/issues/3', issueState: 'open', issueStateReason: null, issueLabels: ['x', 'y'], issueMilestone: null });
  assert.equal(upload.parseIssueNumber('https://github.com/a/b/issues/'), null);
  assert.equal(upload.parseIssueNumber('https://evil.example/a/b/issues/3'), null);
});

test('a created issue whose number cannot be saved stops the batch and is reported, never silently re-armed', { skip: IS_WIN }, async () => {
  const dir = freshDir();
  const entries = seedEntries(dir, [
    { message: 'unsaved one', code: 'EU1' },
    { message: 'unsaved two', code: 'EU2' },
  ]);
  const { runGh } = mockGh();
  let submits = 0;
  const res = await upload.uploadErrorBatch(entries, {
    configDir: dir,
    runGh,
    submit: async () => {
      submits++;
      // The journal becomes unwritable after the issue exists (a symlink swapped in).
      const decoy = path.join(ROOT, `decoy-${dirSeq}.jsonl`);
      fs.writeFileSync(decoy, '', { mode: 0o600 });
      fs.rmSync(journalFile(dir));
      fs.symlinkSync(decoy, journalFile(dir));
      return { ok: true, issueUrl: 'https://github.com/littledog-inds/harness-mgr/issues/808' };
    },
  });
  assert.equal(submits, 1, 'the batch stops after the first unsaved issue');
  assert.deepEqual(res.results.map((r) => [r.action, r.issueUrl]), [['created-unsaved', 'https://github.com/littledog-inds/harness-mgr/issues/808']]);
});

test('onNewErrorRecorded fires once per new fingerprint and unsubscribes', () => {
  const dir = freshDir();
  const seen = [];
  const stop = journal.onNewErrorRecorded((e) => seen.push(e.id));
  try {
    seedEntries(dir, [{ message: 'listener failure', code: 'EL' }]);
    seedEntries(dir, [{ message: 'listener failure', code: 'EL' }]);
  } finally {
    stop();
  }
  assert.equal(seen.length, 1);
  seedEntries(dir, [{ message: 'after stop', code: 'EL2' }]);
  assert.equal(seen.length, 1);
});

test('uploadErrorBatch re-reads the journal before each create, so an error filed by another process is skipped', async () => {
  const dir = freshDir();
  const entries = seedEntries(dir, [{ message: 'raced elsewhere', code: 'ERX' }]);
  journal.patchErrorEntries({ [entries[0].fingerprint]: { state: 'uploaded', issueNumber: 900, issueUrl: 'https://github.com/littledog-inds/harness-mgr/issues/900' } }, { configDir: dir });
  let submits = 0;
  const res = await upload.uploadErrorBatch(entries, { configDir: dir, runGh: mockGh().runGh, submit: async () => ({ ok: true, issueUrl: `https://github.com/x/y/issues/${++submits}` }) });
  assert.equal(submits, 0);
  assert.deepEqual(res.results.map((r) => [r.action, r.issueNumber]), [['skipped', 900]]);
  assert.equal(journal.readErrorJournal({ configDir: dir }).entries[0].issueNumber, 900);
});
