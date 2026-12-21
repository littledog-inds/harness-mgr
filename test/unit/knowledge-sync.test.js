import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { isolateWindowsCoordProfile } from '../helpers/coord-ancestors.js';
import { CACHE_COORD_DIR_NAME } from '../../src/coord-parents.js';
import { getCacheWipeLockPath } from '../../src/fs-safe.js';
import { getActiveKnowledge, refreshRemoteKnowledge as refresh, DEFAULT_KNOWLEDGE_URL } from '../../src/knowledge.js';
import { CLI_JSON_OUTPUT_SCHEMAS, validateValueAgainstJsonSchema } from '../../src/cli-json-schemas.js';
import { validateCliJsonPayload } from '../../src/json-contracts.js';
import { normalizeConfig } from '../../src/config.js';
import { getAppVersion } from '../../src/app-version.js';
import { RefreshController } from '../../src/tui/refresh-controller.js';
import {
  createSettingsModalState, SETTINGS_CATEGORIES, getVisibleSettingsRows, handleSettingsModalKey, handleSettingsModalPaste,
} from '../../src/tui/settings.js';
import {
  generateBashCompletion, generateFishCompletion, generatePwshCompletion, generateZshCompletion,
} from '../../src/cli/completion.js';

const raw = fs.readFileSync(new URL('../../catalog/knowledge.json', import.meta.url), 'utf8');
const response = () => new Response(raw, { headers: { ETag: 'W/"one"' } });
const redirect = location => new Response(null, { status: 302, headers: { location } });

function sandbox(t) {
  // Windows wipe locks use the account profile even when HM_CACHE_DIR is private.
  const profile = isolateWindowsCoordProfile(t);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-knowledge-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const env = {
    HOME: dir, USERPROFILE: dir, LOCALAPPDATA: dir, XDG_CONFIG_HOME: dir, XDG_CACHE_HOME: dir,
    HM_CACHE_DIR: dir, HM_CONFIG_DIR: dir, HM_OFFLINE: '0', NO_PROXY: '*',
  };
  const file = path.join(dir, 'knowledge-cache.json');
  return { dir, env, file, profile, opts: { env, hmVersion: '3.0.0', fetchFn: response } };
}

test('exact remote digest, private cache, TTL, force, conditional 304 and URL isolation', async t => {
  const { opts, file, env } = sandbox(t);
  const calls = [];
  env.HM_KNOWLEDGE_URL = 'https://example.org/pack?private=omit';
  opts.knowledgeUrl = 'https://example.org/unused';
  opts.fetchFn = async (url, init) => {
    calls.push([url, init.redirect, new Headers(init.headers).get('if-none-match')]);
    return calls.length === 1 ? response() : new Response(null, { status: 304 });
  };
  const first = await refresh(opts);
  assert.equal(first.source, 'remote-cache', first.error);
  assert.equal(first.sha256, createHash('sha256').update(raw).digest('hex'));
  assert.equal(first.etag, 'W/"one"');
  assert.equal(first.stats.active, 15);
  const text = fs.readFileSync(file, 'utf8');
  assert.ok(!text.includes('private'));
  if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.equal((await refresh(opts)).lastSyncedAt, first.lastSyncedAt);
  assert.deepEqual(calls, [[env.HM_KNOWLEDGE_URL, 'manual', null]]);
  const forced = await refresh({ ...opts, force: true });
  assert.equal(forced.sha256, first.sha256);
  assert.equal(calls[1][2], first.etag);
  const old = new Date(Date.now() - 21600001).toISOString();
  fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(text), lastSyncedAt: old }));
  const again = await refresh(opts);
  assert.equal(again.source, 'remote-cache');
  assert.notEqual(again.lastSyncedAt, old);
  assert.equal(calls.length, 3);
  env.HM_OFFLINE = '1';
  assert.equal((await refresh({ ...opts, force: true })).source, 'remote-cache');
  assert.equal(calls.length, 3);
  delete env.HM_KNOWLEDGE_URL;
  assert.equal(getActiveKnowledge(opts).source, 'bundled');
  assert.equal(getActiveKnowledge({ ...opts, knowledgeUrl: calls[0][0], hmVersion: '2.9.0' }).source, 'bundled');
});

test('reject downgrades, excess redirects and unsolicited 304, allow three HTTPS redirects', async t => {
  const { dir, opts, profile } = sandbox(t);
  for (const [location, expected] of [['http://example.org', 1], ['https://x@example.org', 1], ['/loop', 4]]) {
    let calls = 0;
    const result = await refresh({ ...opts, fetchFn: () => { calls++; return redirect(location); } });
    assert.equal(result.source, 'bundled');
    assert.equal(calls, expected);
  }
  assert.equal((await refresh({ ...opts, fetchFn: () => new Response(null, { status: 304 }) })).ok, false);
  const urls = [];
  const result = await refresh({ ...opts, fetchFn: url => {
    urls.push(url);
    return urls.length === 4 ? response() : redirect('/next' + urls.length);
  } });
  const targets = [1, 2, 3].map(n => new URL('/next' + n, DEFAULT_KNOWLEDGE_URL).href);
  assert.deepEqual(urls, [DEFAULT_KNOWLEDGE_URL, ...targets]);
  assert.equal(result.source, 'remote-cache', result.error);
  if (process.platform === 'win32') {
    assert.equal(path.dirname(getCacheWipeLockPath(dir)), path.join(profile, CACHE_COORD_DIR_NAME));
  }
  let header;
  await refresh({ ...opts, force: true, fetchFn: (_, init) => {
    header = new Headers(init.headers).get('if-none-match');
    return response();
  } });
  assert.equal(header, null);
});

test('invalid remote data never reaches disk and oversized streams stop before EOF', async t => {
  const { opts, file } = sandbox(t);
  let cancelled = false;
  const huge = new ReadableStream({
    pull(controller) { controller.enqueue(new Uint8Array(270000)); },
    cancel() { cancelled = true; },
  });
  for (const fetchFn of [
    () => new Response(huge), () => new Response(raw, { headers: { 'content-length': '524289' } }),
    () => new Response(raw.replace('"schemaVersion": 1', '"schemaVersion": 2')),
    () => new Response(raw.replace('"minHmVersion": "3.0.0"', '"minHmVersion": "4.0.0"')),
    () => new Response('{'), () => new Response(null, { status: 500 }),
    () => { throw new Error('private detail'); },
  ]) {
    const result = await refresh({ ...opts, fetchFn });
    assert.equal(result.source, 'bundled');
    assert.equal(result.ok, false);
    assert.ok(!JSON.stringify(result).includes('private detail'));
    assert.ok(!fs.existsSync(file));
  }
  assert.equal(cancelled, true);
});

test('reject corrupt, truncated, oversized and symlinked cache files', async t => {
  const { opts, dir, file } = sandbox(t);
  assert.ok((await refresh(opts)).ok);
  const original = fs.readFileSync(file, 'utf8');
  for (const content of ['{', ' '.repeat(1100000), JSON.stringify({ ...JSON.parse(original), sha256: '0'.repeat(64) })]) {
    fs.writeFileSync(file, content);
    assert.equal(getActiveKnowledge(opts).source, 'bundled');
  }
  const other = path.join(dir, 'other');
  fs.writeFileSync(other, original);
  fs.unlinkSync(file);
  try {
    fs.symlinkSync(other, file);
  } catch (err) {
    if (process.platform === 'win32' && err.code === 'EPERM') return;
    throw err;
  }
  assert.equal(getActiveKnowledge(opts).source, 'bundled');
  await refresh(opts);
  assert.equal(fs.readFileSync(other, 'utf8'), original);
});

test('offline config and env prevent forced requests, config URL is HTTPS only', async t => {
  const { dir, env, opts } = sandbox(t);
  const url = 'https://example.org/a';
  for (const knowledgeUrl of [null, 'http://example.org', 'https:bad', 'https://x@example.org', 'https://a/\nx'])
    assert.equal(normalizeConfig({ knowledgeUrl }).knowledgeUrl, null);
  let calls = 0;
  let target;
  opts.fetchFn = url => { calls++; target = url; return response(); };
  opts.force = true;
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ knowledgeUrl: url, offlineMode: true }));
  env.HM_OFFLINE = '1';
  assert.equal((await refresh(opts)).source, 'bundled');
  delete env.HM_OFFLINE;
  assert.equal((await refresh(opts)).offline, true);
  assert.equal(calls, 0);
  env.HM_OFFLINE = '0';
  assert.equal((await refresh(opts)).ok, true);
  assert.equal(target, url);
  env.HM_KNOWLEDGE_URL = 'http://example.org';
  assert.equal((await refresh(opts)).ok, false);
  assert.equal(calls, 1);
});

test('Preferences edits and resets knowledgeUrl independently of registryUrl', () => {
  const registryUrl = 'https://example.org/registry.json';
  const sm = createSettingsModalState({ registryUrl });
  sm.categoryIdx = SETTINGS_CATEGORIES.findIndex(c => c.id === 'advanced');
  const rows = getVisibleSettingsRows(sm);
  sm.selected = rows.findIndex(r => r.key === 'knowledgeUrl');
  assert.equal(rows[sm.selected - 1].key, 'registryUrl');
  const patches = [];
  const key = name => handleSettingsModalKey(sm, '', { name }, { onSavePatch: p => patches.push(p) });
  key('return');
  sm.inputBuffer = 'http://example.org';
  key('return');
  assert.ok(sm.inputError);
  handleSettingsModalKey(sm, '', { name: 'u', ctrl: true });
  const knowledgeUrl = 'https://example.org/' + 'a'.repeat(510) + '/knowledge.json';
  handleSettingsModalPaste(sm, knowledgeUrl);
  handleSettingsModalPaste(sm, 'b'.repeat(2048));
  assert.ok(sm.inputError);
  key('return');
  assert.deepEqual(patches, []);
  handleSettingsModalKey(sm, '', { name: 'u', ctrl: true });
  handleSettingsModalPaste(sm, knowledgeUrl);
  key('return');
  key('backspace');
  assert.deepEqual(patches, [{ knowledgeUrl }, { knowledgeUrl: null }]);
  assert.equal(sm.configSnapshot.registryUrl, registryUrl);
});

test('registry refresh finishes independently of background knowledge sync and skips it offline', async () => {
  const calls = [];
  const session = {
    env: { HM_OFFLINE: '0' }, state: {}, screen: { beginBusy() {}, endBusy() {}, render() {} },
    settings: { rebuildDiscoverCatalog() {} }, notices: { setNotice() {} },
    services: {
      loadConfig: () => ({ knowledgeUrl: DEFAULT_KNOWLEDGE_URL }),
      refreshRemoteRegistry: async () => ({ registry: {} }),
      refreshRemoteKnowledge: opts => { calls.push(opts); return new Promise(() => {}); },
    },
  };
  const controller = new RefreshController(session);
  await controller.refreshDiscoverCatalog(true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].knowledgeUrl, DEFAULT_KNOWLEDGE_URL);
  assert.equal(calls[0].force, true);
  controller.cancelRefreshAbort();
  assert.equal(calls[0].signal.aborted, true);
  await controller.refreshDiscoverCatalog(true);
  assert.equal(calls[1].signal.aborted, false);
  session.env.HM_OFFLINE = '1';
  await controller.refreshDiscoverCatalog(true);
  assert.equal(calls.length, 2);
  assert.equal(calls[1].signal.aborted, true);
});

test('late sync cannot replace the cache after a mirror change', async t => {
  const { opts } = sandbox(t);
  const other = { ...opts, knowledgeUrl: 'https://example.org/other' };
  let release;
  let started;
  const ready = new Promise(resolve => { started = resolve; });
  const first = refresh({ ...opts, fetchFn: () => new Promise(resolve => { release = resolve; started(); }) });
  await ready;
  const second = await refresh(other);
  assert.equal(second.source, 'remote-cache');
  release(response());
  assert.equal((await first).source, 'bundled');
  assert.equal(getActiveKnowledge(other).source, 'remote-cache');
});

test('CLI status, forced offline sync, JSON contract failures, help, completions and bad arguments', async t => {
  const { env, opts } = sandbox(t);
  const cli = (...args) => spawnSync(process.execPath, [fileURLToPath(new URL('../../bin/hm.js', import.meta.url)), ...args],
    { env: { ...process.env, ...env, HM_KNOWLEDGE_URL: DEFAULT_KNOWLEDGE_URL, NO_COLOR: '1' }, encoding: 'utf8', shell: false });
  for (const args of [['status'], ['sync', '--offline', '--force']]) {
    const res = cli('data', ...args, '--json');
    assert.equal(res.status, 0, res.stderr);
    const value = JSON.parse(res.stdout);
    assert.equal(validateCliJsonPayload('data', value).ok, true);
    assert.equal(value.source, 'bundled');
    assert.equal(value.action, args[0]);
    const schema = CLI_JSON_OUTPUT_SCHEMAS.data.variants[args[0]];
    assert.equal(validateValueAgainstJsonSchema(value, schema).ok, true);
    assert.equal(value.offline, args[0] === 'sync');
    for (const patch of [{ sha256: 'bad' }, { sections: {} }, { etag: 'x' }, { schemaVersion: 2 }])
      assert.equal(validateCliJsonPayload('data', { ...value, ...patch }).ok, false);
    value.sections.harnesses.active = -1;
    assert.equal(validateValueAgainstJsonSchema(value, schema).ok, false);
    assert.equal(validateCliJsonPayload('data', value).ok, false);
  }
  const saved = cli('config', 'knowledge', 'https://example.org/pack?private=omit', '--json');
  assert.equal(saved.status, 0, saved.stderr);
  assert.equal(JSON.parse(saved.stdout).key, 'knowledgeUrl');
  assert.doesNotMatch(saved.stdout + saved.stderr + cli('config', 'show', '--json').stdout, /private=omit/);
  assert.equal(cli('config', 'knowledge', 'http://example.org').status, 2);
  assert.equal(cli('config', 'knowledge', 'https://example.org/' + '漢'.repeat(230)).status, 2);
  assert.equal(JSON.parse(cli('config', 'knowledge', 'default', '--json').stdout).value, null);
  const compatible = JSON.parse(raw);
  compatible.minHmVersion = getAppVersion();
  assert.ok((await refresh({ ...opts, hmVersion: getAppVersion(), fetchFn: () => new Response(JSON.stringify(compatible)) })).ok);
  const cached = JSON.parse(cli('data', 'sync', '--json').stdout);
  assert.equal(cached.source, 'remote-cache');
  assert.equal(validateCliJsonPayload('data', cached).ok, true);
  assert.equal(JSON.parse(cli('data', 'status', '--format', 'json').stdout).sha256, cached.sha256);
  assert.equal(cli('data', 'status', '--force').status, 2);
  assert.equal(cli('data', 'bad').status, 2);
  assert.match(cli('data', '--help').stdout, /data sync/);
  for (const generate of [generateBashCompletion, generateFishCompletion, generateZshCompletion, generatePwshCompletion])
    assert.match(generate(), /\bdata\b/);
});
