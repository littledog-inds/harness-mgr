import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_CONFIG,
  MAX_PINNED_SKILL_OVERRIDES,
  normalizeConfig,
  normalizePinnedSkillOverrides,
  getConfigValueCompletions,
} from '../../src/config.js';
import { createSettingsModalState, getSettingsRows } from '../../src/tui/settings.js';
import { rmTemp } from '../helpers/rm-temp.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BIN_HM = path.resolve(__dirname, '..', '..', 'bin', 'hm.js');

const PIN = Object.freeze({ scopes: ['project'], canonicalVersion: '1.2.0', pinnedAt: '2026-12-11T09:30:00.000Z' });

function makeSandbox(t) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'hm-583-cfg-')));
  t.after(() => rmTemp(root));
  const homeDir = path.join(root, 'home');
  const cwd = path.join(root, 'workspace');
  const localAppData = path.join(homeDir, 'AppData', 'Local');
  const configDir = path.join(root, 'hm-cfg');
  for (const dir of [homeDir, cwd, localAppData, configDir]) fs.mkdirSync(dir, { recursive: true });
  return { root, homeDir, cwd, localAppData, configDir, configPath: path.join(configDir, 'config.json') };
}

function runHm(args, sb) {
  const env = {
    ...process.env,
    HOME: sb.homeDir,
    USERPROFILE: sb.homeDir,
    LOCALAPPDATA: sb.localAppData,
    APPDATA: path.join(sb.homeDir, 'AppData', 'Roaming'),
    XDG_CONFIG_HOME: path.join(sb.homeDir, '.config'),
    XDG_CACHE_HOME: path.join(sb.homeDir, '.cache'),
    XDG_DATA_HOME: path.join(sb.homeDir, '.local', 'share'),
    HM_CONFIG_DIR: sb.configDir,
    HM_OFFLINE: '1',
    NO_COLOR: '1',
    COLUMNS: '120',
  };
  delete env.FORCE_COLOR;
  const res = spawnSync(process.execPath, [BIN_HM, ...args], {
    cwd: sb.cwd,
    env,
    encoding: 'utf8',
    shell: false,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  return { status: res.status, stdout: res.stdout, stderr: res.stderr };
}

function writePins(sb, pins) {
  fs.writeFileSync(sb.configPath, JSON.stringify({ pinnedSkillOverrides: pins }, null, 2), 'utf8');
}

function readPins(sb) {
  return JSON.parse(fs.readFileSync(sb.configPath, 'utf8')).pinnedSkillOverrides;
}

test('#583: DEFAULT_CONFIG and normalizeConfig default pinnedSkillOverrides to {}', () => {
  assert.deepEqual(DEFAULT_CONFIG.pinnedSkillOverrides, {});
  assert.deepEqual(normalizeConfig({}).pinnedSkillOverrides, {});
  assert.deepEqual(normalizeConfig({ pinnedSkillOverrides: [] }).pinnedSkillOverrides, {});
  assert.deepEqual(normalizeConfig({ pinnedSkillOverrides: { pdf: PIN } }).pinnedSkillOverrides, { pdf: { ...PIN } });
});

test('#583: normalizer keeps valid entries, lowercases names, and dedupes scopes', () => {
  const out = normalizePinnedSkillOverrides({
    ' PDF ': { scopes: ['Project', 'project', 'user'], canonicalVersion: ' 2.0.1 ' },
    docx: { scopes: [], canonicalVersion: null, pinnedAt: '2026-12-11T00:00:00Z' },
  });
  assert.deepEqual(out, {
    pdf: { scopes: ['project', 'user'], canonicalVersion: '2.0.1' },
    docx: { scopes: [], canonicalVersion: null, pinnedAt: '2026-12-11T00:00:00Z' },
  });
  assert.equal(Object.getPrototypeOf(out), Object.prototype);
});

test('#583: normalizer rejects non-plain containers and malformed entries', () => {
  for (const bad of [null, undefined, 'x', 42, [], new Map(), new Date(0)]) {
    assert.deepEqual(normalizePinnedSkillOverrides(bad), {});
  }
  const out = normalizePinnedSkillOverrides({
    '': PIN,
    '   ': PIN,
    'a/b': PIN,
    'a\\b': PIN,
    'bad\u0007name': PIN,
    ['x'.repeat(129)]: PIN,
    noScopes: { canonicalVersion: '1.0.0' },
    scopesNotArray: { scopes: 'project', canonicalVersion: '1.0.0' },
    badVersionType: { scopes: [], canonicalVersion: 1 },
    longVersion: { scopes: [], canonicalVersion: '1'.repeat(65) },
    ctrlVersion: { scopes: [], canonicalVersion: '1.0\u0001x' },
    arrayEntry: [],
    nullEntry: null,
    ok: { scopes: ['-bad', 'BAD SCOPE', 'a'.repeat(41), 7, 'good-1'], canonicalVersion: null, pinnedAt: 'not a date' },
  });
  assert.deepEqual(out, { ok: { scopes: ['good-1'], canonicalVersion: null } });
});

test('#583: normalizer refuses prototype keys and never pollutes Object.prototype', () => {
  const raw = JSON.parse(
    '{"__proto__":{"scopes":[],"canonicalVersion":null},"constructor":{"scopes":[],"canonicalVersion":null},"prototype":{"scopes":[],"canonicalVersion":null},"safe":{"scopes":[],"canonicalVersion":null}}'
  );
  const out = normalizePinnedSkillOverrides(raw);
  assert.deepEqual(Object.keys(out), ['safe']);
  assert.equal(Object.hasOwn(out, '__proto__'), false);
  assert.equal(/** @type {any} */ ({}).scopes, undefined);
  assert.deepEqual(normalizeConfig({ pinnedSkillOverrides: raw }).pinnedSkillOverrides, out);
});

test('#583: normalizer caps scopes at 16 and entries at MAX_PINNED_SKILL_OVERRIDES', () => {
  const scopes = Array.from({ length: 20 }, (_, i) => `s${i}`);
  assert.equal(normalizePinnedSkillOverrides({ a: { scopes, canonicalVersion: null } }).a.scopes.length, 16);
  const many = {};
  for (let i = 0; i < MAX_PINNED_SKILL_OVERRIDES + 25; i++) many[`skill-${i}`] = { scopes: [], canonicalVersion: null };
  const out = normalizePinnedSkillOverrides(many);
  assert.equal(MAX_PINNED_SKILL_OVERRIDES, 500);
  assert.equal(Object.keys(out).length, 500);
  assert.equal(Object.hasOwn(out, 'skill-500'), false);
});

test('#583: completions and Preferences row expose pinned skill overrides', () => {
  assert.deepEqual(getConfigValueCompletions('pinned-skill-overrides'), ['clear', 'remove']);
  assert.deepEqual(getConfigValueCompletions('skill-pins'), ['clear', 'remove']);
  const rows = getSettingsRows(createSettingsModalState({ ...DEFAULT_CONFIG, pinnedSkillOverrides: { pdf: PIN } }, []), 'Copper Slate');
  const row = rows.find((r) => r.key === 'pinnedSkillOverrides');
  assert.ok(row);
  assert.equal(row.categoryId, 'advanced');
  assert.equal(row.displayValue, '1 pin');
  assert.equal(row.modified, true);
  assert.deepEqual(row.resetPatch, { pinnedSkillOverrides: {} });
});

test('#583: hm config show lists pinned skills or (none)', (t) => {
  const sb = makeSandbox(t);
  let res = runHm(['config', 'show'], sb);
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /pinnedSkillOverrides: \(none\)/);
  writePins(sb, { pdf: PIN, docx: { scopes: [], canonicalVersion: null } });
  res = runHm(['config', 'show'], sb);
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /pinnedSkillOverrides: pdf, docx/);
});

test('#583: hm config pinned-skill-overrides lists pins (human and --json)', (t) => {
  const sb = makeSandbox(t);
  let res = runHm(['config', 'pinned-skill-overrides'], sb);
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /No pinned skill overrides/);
  writePins(sb, { pdf: PIN });
  res = runHm(['config', 'skill-pins'], sb);
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /pdf\s+project\s+canonical 1\.2\.0/);
  res = runHm(['config', 'pinned-skill-overrides', '--json'], sb);
  assert.equal(res.status, 0, res.stderr);
  const parsed = JSON.parse(res.stdout);
  assert.equal(parsed.key, 'pinnedSkillOverrides');
  assert.deepEqual(parsed.pinnedSkillOverrides, { pdf: { ...PIN } });
});

test('#583: hm config pinned-skill-overrides remove deletes one entry; absent skill exits 1', (t) => {
  const sb = makeSandbox(t);
  writePins(sb, { pdf: PIN, docx: { scopes: [], canonicalVersion: null } });
  let res = runHm(['config', 'pinned-skill-overrides', 'remove', 'PDF'], sb);
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /Removed pinned skill override for pdf/);
  assert.deepEqual(readPins(sb), { docx: { scopes: [], canonicalVersion: null } });

  res = runHm(['config', 'pinned-skill-overrides', 'remove', 'pdf'], sb);
  assert.equal(res.status, 1);
  assert.match(res.stderr, /No pinned skill override for "pdf"/);
  assert.deepEqual(readPins(sb), { docx: { scopes: [], canonicalVersion: null } });

  res = runHm(['config', 'pinned-skill-overrides', 'remove', 'missing', '--json'], sb);
  assert.equal(res.status, 1);
  assert.equal(JSON.parse(res.stdout.trim() || res.stderr).code, 'NOT_FOUND');

  res = runHm(['config', 'pinned-skill-overrides', 'remove'], sb);
  assert.equal(res.status, 2);
});

test('#583: hm config pinned-skill-overrides clear persists {} and bad action exits 2', (t) => {
  const sb = makeSandbox(t);
  writePins(sb, { pdf: PIN });
  let res = runHm(['config', 'pinned-skill-overrides', 'clear', '--json'], sb);
  assert.equal(res.status, 0, res.stderr);
  assert.deepEqual(JSON.parse(res.stdout).pinnedSkillOverrides, {});
  assert.deepEqual(readPins(sb), {});

  res = runHm(['config', 'pinned-skill-overrides', 'bogus'], sb);
  assert.equal(res.status, 2);
  assert.match(res.stderr, /Invalid pinned-skill-overrides action/);
});
