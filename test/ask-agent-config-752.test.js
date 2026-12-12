import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  ASK_AGENT_IDS,
  DEFAULT_CONFIG,
  normalizeConfig,
  getConfigValueCompletions,
  resolveAskAgentArg,
} from '../src/config.js';
import { listTroubleshootingAgents } from '../src/tui/troubleshoot.js';
import { createSettingsModalState, getSettingsRows } from '../src/tui/settings.js';
import { rmTemp } from './helpers/rm-temp.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BIN_HM = path.resolve(__dirname, '..', 'bin', 'hm.js');

function makeSandbox(t) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'hm-752-cfg-')));
  t.after(() => rmTemp(root));
  const homeDir = path.join(root, 'home');
  const cwd = path.join(root, 'workspace');
  const configDir = path.join(root, 'hm-cfg');
  for (const dir of [homeDir, cwd, configDir]) fs.mkdirSync(dir, { recursive: true });
  return { root, homeDir, cwd, configDir, configPath: path.join(configDir, 'config.json') };
}

function runHm(args, sb) {
  const env = {
    ...process.env,
    HOME: sb.homeDir,
    USERPROFILE: sb.homeDir,
    LOCALAPPDATA: path.join(sb.homeDir, 'AppData', 'Local'),
    APPDATA: path.join(sb.homeDir, 'AppData', 'Roaming'),
    XDG_CONFIG_HOME: path.join(sb.homeDir, '.config'),
    HM_CONFIG_DIR: sb.configDir,
    HM_OFFLINE: '1',
    NO_COLOR: '1',
  };
  delete env.FORCE_COLOR;
  const res = spawnSync(process.execPath, [BIN_HM, ...args], { cwd: sb.cwd, env, encoding: 'utf8', shell: false });
  return { status: res.status, stdout: res.stdout, stderr: res.stderr };
}

test('#752: askAgent defaults to null (picker)', () => {
  assert.equal(DEFAULT_CONFIG.askAgent, null);
  assert.equal(normalizeConfig({}).askAgent, null);
});

test('#752: normalizeConfig keeps valid ids (case/space-insensitive) and rejects the rest', () => {
  for (const id of ASK_AGENT_IDS) assert.equal(normalizeConfig({ askAgent: id }).askAgent, id);
  assert.equal(normalizeConfig({ askAgent: '  Claude ' }).askAgent, 'claude');
  for (const bad of ['prompt', '', 'nope', 'cursor', '../x', 'cla\nude', 5, true, {}, [], undefined]) {
    assert.equal(normalizeConfig({ askAgent: bad }).askAgent, null, `bad value ${JSON.stringify(bad)}`);
  }
});

test('#752: ASK_AGENT_IDS matches the troubleshooting agent registry', () => {
  const harnesses = ASK_AGENT_IDS.map((id) => ({ id, installed: true, name: id, activePath: process.execPath }));
  const found = listTroubleshootingAgents(harnesses).map((a) => a.id).sort();
  assert.deepEqual(found, [...ASK_AGENT_IDS].sort());
});

test('#752: resolveAskAgentArg maps ids, prompt aliases, and rejects unknown', () => {
  assert.deepEqual(resolveAskAgentArg('Codex'), { ok: true, value: 'codex' });
  for (const alias of ['prompt', 'ask', 'off', 'none', 'default', 'reset', 'null']) {
    assert.deepEqual(resolveAskAgentArg(alias), { ok: true, value: null });
  }
  assert.equal(resolveAskAgentArg('bogus').ok, false);
  assert.equal(resolveAskAgentArg('').ok, false);
});

test('#752: completions list prompt and every agent id', () => {
  const vals = getConfigValueCompletions('ask-agent');
  assert.deepEqual(vals, ['prompt', ...ASK_AGENT_IDS]);
});

test('#752: hm config ask-agent set/get round-trips through config.json', (t) => {
  const sb = makeSandbox(t);
  let r = runHm(['config', 'ask-agent'], sb);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /prompt/);
  r = runHm(['config', 'ask-agent', 'claude'], sb);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(JSON.parse(fs.readFileSync(sb.configPath, 'utf8')).askAgent, 'claude');
  r = runHm(['config', 'ask-agent', '--json'], sb);
  assert.equal(JSON.parse(r.stdout).value, 'claude');
  r = runHm(['config', 'ask-agent', 'prompt'], sb);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(JSON.parse(fs.readFileSync(sb.configPath, 'utf8')).askAgent, null);
  assert.match(runHm(['config', 'show'], sb).stdout, /askAgent:\s+prompt/);
});

test('#752: hm config ask-agent rejects unknown ids with exit 2 and leaves config untouched', (t) => {
  const sb = makeSandbox(t);
  const r = runHm(['config', 'ask-agent', 'emacs'], sb);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /Invalid ask-agent/);
  assert.equal(fs.existsSync(sb.configPath), false);
});

test('#752: Settings has an Ask Agent enum row that cycles prompt and ids', () => {
  const sm = createSettingsModalState(normalizeConfig({ askAgent: 'codex' }));
  const row = getSettingsRows(sm).find((r) => r.key === 'askAgent');
  assert.ok(row, 'askAgent row');
  assert.equal(row.kind, 'enum');
  assert.deepEqual(row.options, ['prompt', ...ASK_AGENT_IDS]);
  assert.equal(row.value, 'codex');
  assert.equal(row.modified, true);
  assert.deepEqual(row.resetPatch, { askAgent: null });
  const def = getSettingsRows(createSettingsModalState(normalizeConfig({}))).find((r) => r.key === 'askAgent');
  assert.equal(def.value, 'prompt');
  assert.equal(def.modified, false);
});
