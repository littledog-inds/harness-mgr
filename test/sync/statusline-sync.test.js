// #667: cross-harness statusline discovery, Doctor `statusline-broken`, canonical sync, render, and backup capture.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';

import {
  STATUSLINE_PRESETS,
  buildClaudeStatuslineCommand,
  canonicalFromPreset,
  mapHarnessItemsToSegments,
  mapSegmentsToHarness,
  normalizeSegments,
  readCanonicalStatuslineFile,
  resolveCanonicalStatusline,
  resolveCanonicalStatuslinePath,
  validateCanonicalStatusline,
} from '../../src/statusline/model.js';
import {
  inspectCodexTomlStatusline,
  inspectHermesYamlStatusline,
  parseJsonSettings,
  setCodexTomlStatusline,
  setHermesYamlStatusline,
  setJsonPath,
} from '../../src/statusline/native.js';
import { listStatuslineScriptPaths, resolveStatuslineLocations, scanStatuslines } from '../../src/statusline/scan.js';
import { resolveStatuslineSyncTargets, syncStatuslines } from '../../src/statusline/sync.js';
import { readStatuslineFile } from '../../src/statusline/read-file.js';
import { readGitBranch, readStatuslineStdin, renderStatusline, renderStatuslineFromStdin, sanitizeStatuslineText } from '../../src/statusline/render.js';
import { collectStatuslineDoctorItems } from '../../src/statusline/doctor.js';
import { checkEcosystemHealth } from '../../src/doctor/ecosystem-health.js';
import { DOCTOR_KIND_META, getDoctorKindCategory } from '../../src/doctor-kinds.js';
import { getItemFixTier } from '../../src/doctor-fixers.js';
import { discoverBackupTargetsDetailed } from '../../src/backup.js';
import { ECOSYSTEM_SECTIONS, getEcosystemItems } from '../../src/tui/ecosystem.js';
import { rmTemp } from '../helpers/rm-temp.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BIN = path.resolve(__dirname, '..', '..', 'bin', 'hm.js');
const IS_WIN = process.platform === 'win32';

function sandbox(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-statusline-667-'));
  t.after(() => rmTemp(root));
  const homeDir = path.join(root, 'home');
  const configDir = path.join(root, 'config');
  const backupDir = path.join(root, 'backups');
  for (const d of [homeDir, configDir, backupDir]) fs.mkdirSync(d, { recursive: true });
  const locs = Object.fromEntries(
    resolveStatuslineLocations({ homeDir }).filter((l) => l.primary).map((l) => [l.harness, l])
  );
  const write = (p, text) => {
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, text);
  };
  const detectAll = () => {
    for (const l of Object.values(locs)) fs.mkdirSync(l.rootDir, { recursive: true });
  };
  const opts = { homeDir, configDir, backupDir };
  return { root, homeDir, configDir, backupDir, locs, write, detectAll, opts };
}

// ── canonical model ──────────────────────────────────────────────────────────

test('#667 model: segments normalize, presets resolve, and harness mappings round-trip', () => {
  assert.deepEqual(normalizeSegments('Model, cwd,model,,bogus'), { ok: false, segments: ['model', 'cwd'], unknown: ['bogus'] });
  assert.deepEqual(normalizeSegments(['context', 'git-branch']).segments, ['context', 'git-branch']);
  assert.equal(normalizeSegments('').ok, false);
  assert.deepEqual(Object.keys(STATUSLINE_PRESETS), ['minimal', 'standard', 'full']);
  assert.deepEqual(canonicalFromPreset('standard').canonical.segments, ['model', 'context', 'git-branch', 'cwd']);
  assert.equal(canonicalFromPreset('nope').ok, false);

  assert.deepEqual(mapSegmentsToHarness('codex', ['model', 'cost', 'cwd']), { items: ['model', 'current-dir'], unsupported: ['cost'] });
  assert.deepEqual(mapSegmentsToHarness('gemini', ['tokens']).items, ['token-count']);
  assert.deepEqual(mapSegmentsToHarness('hermes', ['cwd', 'git-branch']), { items: ['git_branch'], unsupported: ['cwd'] });
  // Codex legacy aliases map back to canonical segments.
  assert.deepEqual(mapHarnessItemsToSegments('codex', ['model-name', 'context-usage', 'thread-name']), ['model', 'context']);

  assert.equal(buildClaudeStatuslineCommand({ segments: ['model', 'cwd'], command: null }), 'hm statusline render --segments model,cwd');
  assert.equal(buildClaudeStatuslineCommand({ segments: ['model'], command: 'npx -y ccstatusline' }), 'npx -y ccstatusline');
});

test('#667 model: canonical validation rejects unknown segments, multi-line commands, and non-objects', () => {
  assert.equal(validateCanonicalStatusline(null).ok, false);
  assert.equal(validateCanonicalStatusline([]).ok, false);
  assert.match(validateCanonicalStatusline({ segments: ['model', 'weather'] }).error, /weather/);
  assert.match(validateCanonicalStatusline({ segments: ['model'], command: 'a\nb' }).error, /single-line/);
  assert.deepEqual(validateCanonicalStatusline({ preset: 'minimal' }).canonical.segments, ['model', 'cwd']);
  assert.equal(validateCanonicalStatusline({ segments: [] }).ok, false);
});

test('#667 model: canonical precedence is --segments > --preset > --source > saved > default', (t) => {
  const sb = sandbox(t);
  assert.equal(resolveCanonicalStatusline({ configDir: sb.configDir }).origin, 'default');
  fs.writeFileSync(resolveCanonicalStatuslinePath({ configDir: sb.configDir }), JSON.stringify({ segments: ['cwd'] }));
  assert.equal(resolveCanonicalStatusline({ configDir: sb.configDir }).origin, 'saved');
  const src = path.join(sb.root, 'src.json');
  fs.writeFileSync(src, JSON.stringify({ segments: ['tokens'], command: '~/.claude/sl.sh' }));
  const fromSource = resolveCanonicalStatusline({ configDir: sb.configDir, sourcePath: src });
  assert.equal(fromSource.origin, 'source');
  assert.equal(fromSource.canonical.command, '~/.claude/sl.sh');
  assert.equal(resolveCanonicalStatusline({ configDir: sb.configDir, sourcePath: src, preset: 'full' }).origin, 'preset');
  assert.deepEqual(resolveCanonicalStatusline({ configDir: sb.configDir, preset: 'full', segments: 'model' }).canonical.segments, ['model']);
  assert.equal(resolveCanonicalStatusline({ segments: 'nope' }).code, 'INVALID_OPTION');
  assert.equal(resolveCanonicalStatusline({ sourcePath: path.join(sb.root, 'missing.json') }).code, 'SOURCE_NOT_FOUND');
  fs.writeFileSync(src, '{ not json');
  assert.equal(resolveCanonicalStatusline({ sourcePath: src }).code, 'SOURCE_INVALID');
});

test('#667 model: an unreadable canonical file still exists', { skip: IS_WIN || process.getuid?.() === 0 }, (t) => {
  const sb = sandbox(t);
  const file = path.join(sb.root, 'private.json');
  fs.writeFileSync(file, '{}', { mode: 0 });
  try {
    fs.accessSync(file, fs.constants.R_OK);
    return t.skip('The filesystem permits reads of mode 000 files');
  } catch (err) {
    if (err.code !== 'EACCES') throw err;
  }
  const result = readCanonicalStatuslineFile(file);
  assert.equal(result.ok, false);
  assert.equal(result.exists, true);
  assert.match(result.error, /EACCES/);
});

test('#667 model: refuses a canonical symlink even when its target is missing', (t) => {
  const sb = sandbox(t);
  const real = path.join(sb.root, 'real.json');
  fs.writeFileSync(real, JSON.stringify({ segments: ['model'] }));
  const link = path.join(sb.root, 'link.json');
  try {
    fs.symlinkSync(real, link, 'file');
  } catch (err) {
    if (IS_WIN && err.code === 'EPERM') return t.skip('Windows did not grant file symlink permission');
    throw err;
  }
  const open = t.mock.method(fs, 'openSync');
  assert.throws(() => readStatuslineFile(link, 1024, 0), { code: 'EINVAL' });
  assert.equal(open.mock.callCount(), 0);
  open.mock.restore();
  assert.equal(readCanonicalStatuslineFile(link).ok, false);
  fs.unlinkSync(real);
  assert.equal(resolveCanonicalStatusline({ sourcePath: link }).code, 'SOURCE_INVALID');
});

// ── native writers ───────────────────────────────────────────────────────────

test('#667 native JSON: preserves other keys and indent, refuses JSONC comments and non-object parents', () => {
  const out = setJsonPath('{\n    "a": 1\n}\n', ['ui', 'footer', 'items'], ['model-name']);
  assert.equal(out.ok, true);
  assert.deepEqual(JSON.parse(out.content), { a: 1, ui: { footer: { items: ['model-name'] } } });
  assert.match(out.content, /\n {4}"a"/);
  assert.deepEqual(JSON.parse(setJsonPath('', ['mini', 'footer'], 'show').content), { mini: { footer: 'show' } });
  assert.equal(setJsonPath('{ // c\n "a": 1 }', ['x'], 1).code, 'UNSUPPORTED_LAYOUT');
  assert.equal(setJsonPath('{"ui": 5}', ['ui', 'footer'], 1).code, 'UNSUPPORTED_LAYOUT');
  assert.equal(setJsonPath('[1]', ['x'], 1).code, 'PARSE_ERROR');
  // JSONC is still readable for discovery.
  const parsed = parseJsonSettings('{ // c\n "ui": { "footer": { "items": ["workspace"] } } }');
  assert.equal(parsed.ok, true);
  assert.equal(parsed.hasComments, true);
});

test('#667 native TOML: Codex [tui] status_line is added, replaced, and kept valid across layouts', () => {
  // Append a new [tui] table.
  let res = setCodexTomlStatusline('model = "x"\n\n[mcp_servers.a]\ncommand = "a"\n', ['model', 'git-branch']);
  assert.equal(res.ok, true);
  assert.match(res.content, /\n\[tui\]\nstatus_line = \["model", "git-branch"\]\n$/);
  assert.equal(inspectCodexTomlStatusline(res.content).statusLine.items.join(','), 'model,git-branch');

  // Insert under an existing [tui] table without touching its other keys.
  res = setCodexTomlStatusline('[tui]\nnotifications = true\n\n[other]\nk = 1\n', ['model']);
  assert.match(res.content, /\[tui\]\nstatus_line = \["model"\]\nnotifications = true/);

  // Replace a multi-line array and keep a trailing comment.
  const multi = '[tui]\nstatus_line = [\n  "model",\n  "current-dir", # dir\n] # keep me\nother = 1\n';
  res = setCodexTomlStatusline(multi, ['context-used']);
  assert.equal(res.content, '[tui]\nstatus_line = ["context-used"] # keep me\nother = 1\n');

  // Root dotted keys: add a sibling dotted key instead of a conflicting [tui] table.
  res = setCodexTomlStatusline('tui.notifications = true\n[x]\na = 1\n', ['model']);
  assert.match(res.content, /^tui\.notifications = true\ntui\.status_line = \["model"\]\n/);

  // A `[tui]` inside a multi-line string is not a table header.
  res = setCodexTomlStatusline('note = """\n[tui]\nstatus_line = 1\n"""\n', ['model']);
  assert.match(res.content, /"""\n\n\[tui\]\nstatus_line = \["model"\]\n$/);

  // CRLF files stay CRLF.
  res = setCodexTomlStatusline('[tui]\r\nstatus_line = ["model"]\r\n', ['cwd-x']);
  assert.equal(res.content, '[tui]\r\nstatus_line = ["cwd-x"]\r\n');

  // Unsupported layouts are refused rather than corrupted.
  assert.equal(setCodexTomlStatusline('tui = { status_line = ["a"] }\n', ['model']).code, 'UNSUPPORTED_LAYOUT');
  assert.equal(setCodexTomlStatusline('[tui]\nstatus_line = "model"\n', ['model']).code, 'UNSUPPORTED_LAYOUT');
});

test('#667 native TOML: status_line_provider is read in inline and table form', () => {
  assert.deepEqual(
    { ...inspectCodexTomlStatusline('[tui]\nstatus_line_provider = { server = "work", tool = "usage" }\n').provider, kind: undefined },
    { kind: undefined, server: 'work', tool: 'usage' }
  );
  const table = inspectCodexTomlStatusline('[tui.status_line_provider]\nserver = "s"\ntool = "t"\n').provider;
  assert.equal(table.server, 's');
  assert.equal(table.tool, 't');
  assert.equal(inspectCodexTomlStatusline('[tui]\nstatus_line_provider = "default"\n').provider.value, 'default');
});

test('#667 native YAML: Hermes display.status_bar.fields is added or replaced in every layout', () => {
  let res = setHermesYamlStatusline('', ['model']);
  assert.equal(res.content, 'display:\n  status_bar:\n    fields: ["model"]\n');
  res = setHermesYamlStatusline('model: x\ndisplay:\n    compact: true\nother: 1\n', ['model', 'git_branch']);
  assert.equal(res.content, 'model: x\ndisplay:\n    status_bar:\n        fields: ["model", "git_branch"]\n    compact: true\nother: 1\n');
  res = setHermesYamlStatusline('display:\n  status_bar:\n    fields: [model, duration]  # mine\n  skin: x\n', ['total_tokens']);
  assert.equal(res.content, 'display:\n  status_bar:\n    fields: ["total_tokens"]\n  skin: x\n');
  res = setHermesYamlStatusline('display:\n  status_bar:\n    fields:\n      - model\n      - "duration"\n  skin: x\n', ['model']);
  assert.equal(res.content, 'display:\n  status_bar:\n    fields: ["model"]\n  skin: x\n');
  assert.deepEqual(inspectHermesYamlStatusline('display:\n  status_bar:\n    fields:\n    - a\n    - b\n').fields, ['a', 'b']);
  res = setHermesYamlStatusline('display:\r\n  compact: true\r\n', ['model']);
  assert.equal(res.content, 'display:\r\n  status_bar:\r\n    fields: ["model"]\r\n  compact: true\r\n');
  assert.equal(setHermesYamlStatusline('display: { compact: true }\n', ['model']).code, 'UNSUPPORTED_LAYOUT');
  assert.equal(setHermesYamlStatusline('display:\n  status_bar: { fields: [] }\n', ['model']).code, 'UNSUPPORTED_LAYOUT');
  assert.equal(inspectHermesYamlStatusline('display:\n  show_cost: true\n').showCost, true);
});

// ── discovery & Doctor ───────────────────────────────────────────────────────

test('#667 discovery: lists every detected harness, workspace overrides, and redacts commands', (t) => {
  const sb = sandbox(t);
  sb.detectAll();
  const token = 'ghp_' + 'A'.repeat(36);
  sb.write(sb.locs.claude.path, JSON.stringify({ statusLine: { type: 'command', command: `hm statusline render --segments model,cwd --x ${token}` } }));
  sb.write(sb.locs.codex.path, '[tui]\nstatus_line = ["model-name", "git-branch"]\n');
  sb.write(sb.locs.gemini.path, JSON.stringify({ ui: { hideFooter: true, footer: { items: ['workspace', 'context-used'] } } }));
  sb.write(sb.locs.opencode.path, JSON.stringify({ mini: { footer: 'hide' } }));
  sb.write(sb.locs.hermes.path, 'display:\n  status_bar:\n    fields: [model, total_tokens]\n  show_cost: true\n');
  const cwd = path.join(sb.root, 'proj');
  sb.write(path.join(cwd, '.claude', 'settings.local.json'), JSON.stringify({ statusLine: 'echo hi' }));
  sb.write(path.join(cwd, '.gemini', 'settings.json'), JSON.stringify({ theme: 'x' }));

  const records = scanStatuslines({ homeDir: sb.homeDir, cwd, pathEnv: '' });
  const by = (h, scope = 'Global') => records.find((r) => r.harness === h && r.scope === scope);
  assert.deepEqual([...new Set(records.map((r) => r.harness))].sort(), ['claude', 'codex', 'gemini', 'hermes', 'opencode']);
  assert.equal(by('claude').managed, true);
  assert.deepEqual(by('claude').segments, ['model', 'cwd']);
  assert.ok(!by('claude').command.includes(token), 'statusline commands are secret-redacted');
  assert.deepEqual(by('codex').segments, ['model', 'git-branch']);
  assert.equal(by('gemini').enabled, false);
  assert.deepEqual(by('gemini').segments, ['cwd', 'context']);
  assert.equal(by('opencode').enabled, false);
  assert.deepEqual(by('hermes').segments, ['model', 'tokens']);
  assert.match(by('hermes').detail, /show_cost/);
  const ws = by('claude', 'Workspace');
  assert.equal(ws.configured, true);
  assert.equal(ws.broken, false, 'shell builtins are not PATH-checked');
  assert.equal(records.filter((r) => r.scope === 'Workspace' && r.harness === 'gemini').length, 0, 'unconfigured workspace files are not listed');
  for (const r of records) assert.equal(r.kind, 'statusline');
});

test('#667 discovery: undetected harnesses are omitted; detected ones without a statusline show as default', (t) => {
  const sb = sandbox(t);
  fs.mkdirSync(sb.locs.codex.rootDir, { recursive: true });
  const records = scanStatuslines({ homeDir: sb.homeDir });
  assert.equal(records.length, 1);
  assert.equal(records[0].harness, 'codex');
  assert.equal(records[0].configured, false);
  assert.equal(records[0].detail, 'default (not configured)');
});

test('#667 discovery honours CODEX_HOME and XDG_CONFIG_HOME through opts.env / overrides', (t) => {
  const sb = sandbox(t);
  const codexHome = path.join(sb.root, 'codex-home');
  const xdg = path.join(sb.root, 'xdg');
  const locs = resolveStatuslineLocations({ homeDir: sb.homeDir, env: { CODEX_HOME: codexHome, XDG_CONFIG_HOME: xdg } });
  assert.equal(locs.find((l) => l.harness === 'codex').path, path.join(codexHome, 'config.toml'));
  const oc = locs.find((l) => l.harness === 'opencode').path;
  assert.equal(oc, IS_WIN ? path.join(sb.homeDir, '.config', 'opencode', 'cli.json') : path.join(xdg, 'opencode', 'cli.json'));
});

test('#667 Doctor: missing script, non-executable script, missing PATH command, and unknown Codex provider are statusline-broken', (t) => {
  const sb = sandbox(t);
  sb.detectAll();
  const script = path.join(sb.homeDir, '.claude', 'statusline.sh');
  sb.write(script, '#!/bin/sh\necho hi\n');
  fs.chmodSync(script, 0o644);
  sb.write(sb.locs.claude.path, JSON.stringify({
    statusLine: { type: 'command', command: '~/.claude/missing-statusline.sh' },
    subagentStatusLine: { type: 'command', command: '~/.claude/statusline.sh' },
  }));
  sb.write(sb.locs.codex.path, '[tui]\nstatus_line_provider = { server = "ghost", tool = "usage" }\n\n[mcp_servers.real]\ncommand = "x"\n');
  const cwd = path.join(sb.root, 'proj');
  sb.write(path.join(cwd, '.claude', 'settings.json'), JSON.stringify({ statusLine: { command: 'definitely-not-installed-statusline-667' } }));
  sb.write(path.join(cwd, '.claude', 'settings.local.json'), JSON.stringify({ statusLine: { command: 'npx -y ccstatusline@latest' } }));

  const records = scanStatuslines({ homeDir: sb.homeDir, cwd, pathEnv: '' });
  const find = (key, scope = 'Global', harness = 'claude') => records.find((r) => r.key === key && r.scope === scope && r.harness === harness && r.path.includes(scope === 'Workspace' ? 'proj' : 'home'));
  assert.match(find('statusLine').issue, /Missing statusline script/);
  if (!IS_WIN) {
    assert.match(find('subagentStatusLine').issue, /not executable/);
  }
  assert.match(records.find((r) => r.harness === 'codex').issue, /ghost/);
  const wsBroken = records.find((r) => r.scope === 'Workspace' && r.path.endsWith('settings.json') && !r.path.endsWith('local.json'));
  assert.match(wsBroken.issue, /not found on PATH/);
  const npxRec = records.find((r) => r.path.endsWith('settings.local.json'));
  assert.equal(npxRec.broken, false, 'package runners are not PATH-probed for their package');

  const items = collectStatuslineDoctorItems(records);
  assert.ok(items.length >= 3);
  for (const it of items) {
    assert.equal(it.kind, 'statusline-broken');
    assert.equal(it.severity, 'error');
    assert.ok(it.path);
  }
  // Disabled statuslines never produce findings.
  assert.equal(collectStatuslineDoctorItems([{ broken: true, enabled: false }]).length, 0);

  // The ecosystem health check emits statusline-broken and does not double-report the hooks-scan copy.
  const health = checkEcosystemHealth({
    statuslines: records,
    hooks: [{ kind: 'statusline', harness: 'claude', name: 'statusLine', broken: true, issue: 'Missing hook script: x' }],
  });
  assert.ok(health.items.some((i) => i.kind === 'statusline-broken'));
  assert.equal(health.items.filter((i) => i.kind === 'hook-broken').length, 0);
  assert.equal(getDoctorKindCategory('statusline-broken'), 'ecosystem');
  assert.ok(DOCTOR_KIND_META['statusline-broken']);
  assert.equal(getItemFixTier({ kind: 'statusline-broken' }), 'manual-guided');
});

test('#667 Doctor: an existing executable statusline script is healthy and listed for backup', { skip: IS_WIN }, (t) => {
  const sb = sandbox(t);
  const script = path.join(sb.homeDir, '.claude', 'statusline.sh');
  sb.write(script, '#!/bin/sh\necho ok\n');
  fs.chmodSync(script, 0o755);
  sb.write(sb.locs.claude.path, JSON.stringify({ statusLine: { type: 'command', command: `bash "${script}"` } }));
  const [rec] = scanStatuslines({ homeDir: sb.homeDir });
  assert.equal(rec.broken, false);
  assert.equal(rec.scriptPath, script);
  assert.deepEqual(listStatuslineScriptPaths({ homeDir: sb.homeDir }), [script]);
});

// ── backup capture ───────────────────────────────────────────────────────────

test('#667 backup: referenced statusline scripts inside allowed roots are captured with category statusline', (t) => {
  const sb = sandbox(t);
  const inside = path.join(sb.homeDir, '.claude', 'statusline.js');
  sb.write(inside, 'console.log("ok")\n');
  const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-statusline-667-outside-'));
  t.after(() => rmTemp(outsideDir));
  const outside = path.join(outsideDir, 'statusline.js');
  fs.writeFileSync(outside, 'console.log("x")\n');
  sb.write(sb.locs.claude.path, JSON.stringify({
    statusLine: { command: `node "${inside}"` },
    subagentStatusLine: { command: `node "${outside}"` },
  }));
  sb.write(path.join(sb.configDir, 'statusline.json'), JSON.stringify({ segments: ['model'] }));
  const found = discoverBackupTargetsDetailed({ homeDir: sb.homeDir, configDir: sb.configDir, backupDir: sb.backupDir, skipSkills: true });
  const sl = found.targets.filter((x) => x.category === 'statusline').map((x) => x.path);
  assert.deepEqual(sl, [path.resolve(inside)]);
  assert.ok(!found.targets.some((x) => x.path === path.resolve(outside)), 'scripts outside the allowed roots are never captured');
  assert.ok(found.skipped.some((s) => s.path === path.resolve(outside) && s.reason === 'outside-root'));
  assert.ok(found.targets.some((x) => x.path === path.join(sb.configDir, 'statusline.json') && x.category === 'hm-config'));
  // Opt-out keeps other callers unaffected.
  const skipped = discoverBackupTargetsDetailed({ homeDir: sb.homeDir, configDir: sb.configDir, backupDir: sb.backupDir, skipSkills: true, skipStatuslineScripts: true });
  assert.equal(skipped.targets.filter((x) => x.category === 'statusline').length, 0);
});

test('#667 backup: a statusline script with a secret-like name is excluded like other auth files', (t) => {
  const sb = sandbox(t);
  const secret = path.join(sb.homeDir, '.claude', 'credentials.sh');
  sb.write(secret, 'echo x\n');
  sb.write(sb.locs.claude.path, JSON.stringify({ statusLine: { command: `bash "${secret}"` } }));
  const found = discoverBackupTargetsDetailed({ homeDir: sb.homeDir, configDir: sb.configDir, backupDir: sb.backupDir, skipSkills: true });
  assert.ok(!found.targets.some((x) => x.path === path.resolve(secret)));
});

// ── sync ─────────────────────────────────────────────────────────────────────

test('#667 sync: dry-run plans every harness and writes nothing', async (t) => {
  const sb = sandbox(t);
  sb.detectAll();
  sb.write(sb.locs.claude.path, '{\n  "model": "opus"\n}\n');
  const before = fs.readFileSync(sb.locs.claude.path, 'utf8');
  const res = await syncStatuslines({ ...sb.opts, dryRun: true });
  assert.equal(res.ok, true);
  assert.equal(res.dryRun, true);
  assert.deepEqual(res.operations.map((o) => `${o.harness}:${o.status}`).sort(), ['claude:create', 'codex:create', 'gemini:create', 'hermes:create', 'opencode:create']);
  assert.equal(fs.readFileSync(sb.locs.claude.path, 'utf8'), before);
  assert.equal(fs.existsSync(sb.locs.codex.path), false);
  assert.equal(fs.existsSync(path.join(sb.configDir, 'statusline.json')), false);
  const claudeOp = res.operations.find((o) => o.harness === 'claude');
  assert.ok(claudeOp.diff.unifiedLines.some((l) => l.includes('hm statusline render --segments model,context,git-branch,cwd')));
  assert.deepEqual(res.operations.find((o) => o.harness === 'hermes').unsupportedSegments, ['cwd']);
  for (const op of res.operations) assert.equal(op._content, undefined, 'internal fields are not exposed');
});

test('#667 sync: apply backs up, writes 0600 atomically, saves canonical, then reports unchanged/update/drift', async (t) => {
  const sb = sandbox(t);
  sb.detectAll();
  sb.write(sb.locs.claude.path, '{\n  "model": "opus",\n  "statusLine": { "type": "command", "command": "old-cmd", "padding": 2 }\n}\n');
  sb.write(sb.locs.codex.path, 'model = "gpt"\n');

  // A pre-existing statusline hm did not write is drift: fail closed before any write.
  let res = await syncStatuslines({ ...sb.opts, preset: 'minimal' });
  assert.equal(res.ok, false);
  assert.equal(res.code, 'DRIFT_CONFLICT');
  assert.equal(fs.readFileSync(sb.locs.codex.path, 'utf8'), 'model = "gpt"\n', 'nothing changes on a drift conflict');

  res = await syncStatuslines({ ...sb.opts, preset: 'minimal', onDrift: 'overwrite' });
  assert.equal(res.ok, true, res.error);
  assert.ok(res.backup?.snapshotId, 'a pre-mutation backup snapshot is taken (#259)');
  assert.ok(res.backup.backedUpCount >= 2);
  const claude = JSON.parse(fs.readFileSync(sb.locs.claude.path, 'utf8'));
  assert.equal(claude.model, 'opus');
  assert.deepEqual(claude.statusLine, { type: 'command', command: 'hm statusline render --segments model,cwd', padding: 2 });
  assert.match(fs.readFileSync(sb.locs.codex.path, 'utf8'), /^model = "gpt"\n\n\[tui\]\nstatus_line = \["model", "current-dir"\]\n$/);
  assert.deepEqual(JSON.parse(fs.readFileSync(sb.locs.gemini.path, 'utf8')).ui.footer.items, ['model-name', 'workspace']);
  assert.equal(JSON.parse(fs.readFileSync(sb.locs.opencode.path, 'utf8')).mini.footer, 'show');
  assert.equal(inspectHermesYamlStatusline(fs.readFileSync(sb.locs.hermes.path, 'utf8')).fields.join(','), 'model');
  assert.equal(res.operations.find((o) => o.harness === 'claude').appliedAction, 'overwritten');
  assert.equal(res.operations.find((o) => o.harness === 'gemini').appliedAction, 'created');
  const saved = JSON.parse(fs.readFileSync(path.join(sb.configDir, 'statusline.json'), 'utf8'));
  assert.deepEqual(saved, { schemaVersion: 1, preset: 'minimal', segments: ['model', 'cwd'] });
  if (!IS_WIN) {
    for (const p of [sb.locs.claude.path, sb.locs.codex.path, sb.locs.gemini.path, path.join(sb.configDir, 'statusline.json'), path.join(sb.configDir, 'statusline-sync-state.json')]) {
      assert.equal(fs.statSync(p).mode & 0o777, 0o600, p);
    }
  }
  const leftovers = fs.readdirSync(path.dirname(sb.locs.claude.path)).filter((f) => f.startsWith('.hm-statusline'));
  assert.deepEqual(leftovers, [], 'no temp files left behind');

  // Re-run with the saved canonical: everything is unchanged, no backup.
  res = await syncStatuslines({ ...sb.opts });
  assert.equal(res.ok, true);
  assert.ok(res.operations.every((o) => o.status === 'unchanged'));
  assert.equal(res.backup, null);

  // Canonical change on hm-written targets is an update, not drift.
  res = await syncStatuslines({ ...sb.opts, segments: 'model,context' });
  assert.ok(res.operations.filter((o) => o.harness !== 'opencode').every((o) => o.appliedAction === 'updated'), JSON.stringify(res.operations.map((o) => o.status)));

  // A hand edit after the last sync is drift; keep-local skips it, overwrite replaces it.
  fs.writeFileSync(sb.locs.codex.path, fs.readFileSync(sb.locs.codex.path, 'utf8').replace(/status_line = .*/, 'status_line = ["model"]'));
  res = await syncStatuslines({ ...sb.opts, dryRun: true });
  assert.equal(res.operations.find((o) => o.harness === 'codex').status, 'drift');
  res = await syncStatuslines({ ...sb.opts, onDrift: 'keep-local' });
  assert.equal(res.ok, true);
  assert.equal(res.operations.find((o) => o.harness === 'codex').status, 'kept-local');
  assert.match(fs.readFileSync(sb.locs.codex.path, 'utf8'), /status_line = \["model"\]/);
  res = await syncStatuslines({ ...sb.opts, onDrift: 'overwrite' });
  assert.equal(res.operations.find((o) => o.harness === 'codex').appliedAction, 'overwritten');
  assert.match(fs.readFileSync(sb.locs.codex.path, 'utf8'), /status_line = \["model", "context-used"\]/);
});

test('#667 sync: targets filter, invalid targets, pull policy, and undetected targets', async (t) => {
  const sb = sandbox(t);
  fs.mkdirSync(sb.locs.codex.rootDir, { recursive: true });
  let res = await syncStatuslines({ ...sb.opts, dryRun: true, targets: 'codex,claude-code' });
  assert.deepEqual(res.operations.map((o) => `${o.harness}:${o.status}`), ['claude:skipped', 'codex:create']);
  assert.match(res.operations[0].reason, /not detected/);
  res = await syncStatuslines({ ...sb.opts, dryRun: true, targets: 'cursor' });
  assert.equal(res.code, 'INVALID_OPTION');
  assert.equal(res.exitCode, 2);
  res = await syncStatuslines({ ...sb.opts, dryRun: true, onDrift: 'pull' });
  assert.equal(res.code, 'INVALID_OPTION');
  assert.deepEqual(resolveStatuslineSyncTargets('Gemini-CLI, hermes,hermes').targets, ['gemini', 'hermes']);
  assert.equal(resolveStatuslineSyncTargets(null).targets, null);
});

test('#667 sync: a target whose only segments are unsupported is skipped, not blanked', async (t) => {
  const sb = sandbox(t);
  fs.mkdirSync(sb.locs.hermes.rootDir, { recursive: true });
  const res = await syncStatuslines({ ...sb.opts, segments: 'cwd,cost', targets: 'hermes' });
  assert.equal(res.ok, true);
  assert.equal(res.operations[0].status, 'skipped');
  assert.equal(fs.existsSync(sb.locs.hermes.path), false);
});

test('#667 sync: JSONC settings and invalid files are reported as errors and left untouched', async (t) => {
  const sb = sandbox(t);
  sb.write(sb.locs.gemini.path, '{\n  // my settings\n  "theme": "x"\n}\n');
  sb.write(sb.locs.opencode.path, '{ not json');
  const res = await syncStatuslines({ ...sb.opts, targets: 'gemini,opencode' });
  assert.equal(res.ok, false);
  assert.equal(res.code, 'SYNC_ERRORS');
  assert.match(res.operations.find((o) => o.harness === 'gemini').reason, /comments/);
  assert.match(res.operations.find((o) => o.harness === 'opencode').reason, /not valid JSON/);
  assert.match(fs.readFileSync(sb.locs.gemini.path, 'utf8'), /my settings/);
});

test('#667 sync: a symlinked settings file is refused', { skip: IS_WIN }, async (t) => {
  const sb = sandbox(t);
  const real = path.join(sb.root, 'dotfiles-settings.json');
  fs.writeFileSync(real, '{}\n');
  fs.mkdirSync(sb.locs.claude.rootDir, { recursive: true });
  fs.symlinkSync(real, sb.locs.claude.path);
  const res = await syncStatuslines({ ...sb.opts, targets: 'claude' });
  assert.equal(res.ok, false);
  assert.match(res.operations[0].reason, /symlink/);
  assert.equal(fs.readFileSync(real, 'utf8'), '{}\n');
});

test('#667 sync: settings.local.json and disableAllHooks precedence warnings', async (t) => {
  const sb = sandbox(t);
  sb.write(sb.locs.claude.path, JSON.stringify({ disableAllHooks: true }));
  sb.write(path.join(sb.locs.claude.rootDir, 'settings.local.json'), JSON.stringify({ statusLine: { command: 'x' } }));
  const res = await syncStatuslines({ ...sb.opts, dryRun: true, targets: 'claude' });
  const warn = res.operations[0].warnings.join(' ');
  assert.match(warn, /settings\.local\.json/);
  assert.match(warn, /disableAllHooks/);
});

test('#667 sync: an aborted signal stops before any write', async (t) => {
  const sb = sandbox(t);
  sb.detectAll();
  const ac = new AbortController();
  ac.abort();
  const res = await syncStatuslines({ ...sb.opts, signal: ac.signal });
  assert.equal(res.ok, false);
  assert.equal(res.code, 'ABORT_ERR');
  assert.equal(fs.existsSync(sb.locs.codex.path), false);
});

// ── render ───────────────────────────────────────────────────────────────────

test('#667 render: formats every segment and strips terminal control sequences', (t) => {
  const sb = sandbox(t);
  const repo = path.join(sb.root, 'my-repo');
  fs.mkdirSync(path.join(repo, '.git'), { recursive: true });
  fs.writeFileSync(path.join(repo, '.git', 'HEAD'), 'ref: refs/heads/feat/x\u001b]0;pwn\u0007\n');
  const data = {
    model: { display_name: 'Opus\u001b[31m' },
    workspace: { current_dir: path.join(repo, 'sub') },
    context_window: { used_percentage: 142.7, total_input_tokens: 1_500_000, total_output_tokens: 2 },
    cost: { total_cost_usd: 1.234 },
  };
  fs.mkdirSync(path.join(repo, 'sub'));
  const line = renderStatusline(data, ['model', 'context', 'git-branch', 'cwd', 'tokens', 'cost'], { homeDir: sb.homeDir });
  assert.equal(line, 'Opus[31m | ctx 100% | ⎇ feat/x]0;pwn | sub | 1.5M tok | $1.23');
  // eslint-disable-next-line no-control-regex
  assert.doesNotMatch(line, /[\u0000-\u001f\u007f]/);
  assert.equal(renderStatusline({}, ['model', 'context', 'tokens', 'cost'], {}), '', 'missing data renders nothing');
  assert.equal(renderStatusline({ workspace: { current_dir: sb.homeDir } }, ['cwd'], { homeDir: sb.homeDir }), '~');
  assert.equal(sanitizeStatuslineText('x'.repeat(200), 10).length, 10);
});

test('#667 render: git branch via worktree .git file, detached HEAD, and no repository', (t) => {
  const sb = sandbox(t);
  const gitDir = path.join(sb.root, 'main.git', 'worktrees', 'wt');
  fs.mkdirSync(gitDir, { recursive: true });
  fs.writeFileSync(path.join(gitDir, 'HEAD'), 'ref: refs/heads/topic\n');
  const wt = path.join(sb.root, 'wt');
  fs.mkdirSync(wt);
  fs.writeFileSync(path.join(wt, '.git'), `gitdir: ${gitDir}\n`);
  assert.equal(readGitBranch(wt), 'topic');
  fs.writeFileSync(path.join(gitDir, 'HEAD'), `${'a'.repeat(40)}\n`);
  assert.equal(readGitBranch(wt), 'aaaaaaa');
  const plain = path.join(sb.root, 'plain');
  fs.mkdirSync(plain);
  assert.equal(readGitBranch(plain) === null || typeof readGitBranch(plain) === 'string', true);
  assert.equal(readGitBranch(''), null);
});

test('#667 render: bounded stdin reader handles TTY, data, timeout, and invalid JSON', async () => {
  assert.equal(await readStatuslineStdin({ isTTY: true }), '');
  const s = new PassThrough();
  const p = readStatuslineStdin(s, 2000);
  s.end('{"model":{"display_name":"M"}}');
  assert.equal(await p, '{"model":{"display_name":"M"}}');
  const slow = new PassThrough();
  assert.equal(await readStatuslineStdin(slow, 20), '');
  const bad = new PassThrough();
  const r = renderStatuslineFromStdin({ segments: 'model', stdin: bad, timeoutMs: 2000 });
  bad.end('{nope');
  assert.deepEqual(await r, { ok: true, line: '' });
  assert.equal((await renderStatuslineFromStdin({ segments: 'weather', stdin: { isTTY: true } })).ok, false);
});

// ── TUI ──────────────────────────────────────────────────────────────────────

test('#667 TUI: Statuslines is its own Ecosystem section; Hooks no longer lists statuslines', () => {
  assert.deepEqual(ECOSYSTEM_SECTIONS.find((s) => s.id === 'statusline'), { id: 'statusline', label: 'Statuslines', short: 'Status' });
  const eco = {
    hooks: [
      { id: 'h1', kind: 'hook', harness: 'claude', name: 'PreToolUse', event: 'PreToolUse' },
      { id: 'h2', kind: 'statusline', harness: 'claude', name: 'statusLine' },
    ],
    statuslines: [
      { id: 's1', kind: 'statusline', harness: 'claude', key: 'statusLine', scope: 'Global', configured: true, segments: ['model'], broken: true, issue: 'Missing statusline script: x', path: '/x/settings.json' },
      { id: 's2', kind: 'statusline', harness: 'codex', key: 'tui.status_line', scope: 'Global', configured: false, segments: [], path: '/x/config.toml' },
    ],
  };
  const state = { ecosystem: eco, tabFilter: { ecosystem: 'hook' }, tabSort: { ecosystem: 'type' } };
  assert.deepEqual(getEcosystemItems(state).map((r) => r.name), ['PreToolUse']);
  const slRows = getEcosystemItems({ ...state, tabFilter: { ecosystem: 'statusline' } });
  assert.equal(slRows.length, 2);
  assert.ok(getEcosystemItems({ ...state, tabFilter: { ecosystem: 'issues' } }).some((r) => r.kind === 'statusline'));
  const hidden = getEcosystemItems({ ...state, ecosystemHideUnconfigured: true, tabFilter: { ecosystem: 'statusline' } });
  assert.deepEqual(hidden.map((r) => r.harnessId), ['claude']);
});

// ── CLI integration ──────────────────────────────────────────────────────────

function runCli(sb, args, input, { interactive = false } = {}) {
  const env = {
    ...process.env,
    HOME: sb.homeDir,
    USERPROFILE: sb.homeDir,
    HM_CONFIG_DIR: sb.configDir,
    HM_NO_AUTO_BACKUP: '1',
    HM_BACKUP_DIR: sb.backupDir,
    XDG_CONFIG_HOME: path.join(sb.homeDir, '.config'),
    XDG_CACHE_HOME: path.join(sb.root, 'cache'),
    LOCALAPPDATA: path.join(sb.homeDir, 'AppData', 'Local'),
    APPDATA: path.join(sb.homeDir, 'AppData', 'Roaming'),
    NO_COLOR: '1',
  };
  delete env.CODEX_HOME;
  delete env.CI;
  const ttyArgs = interactive ? ['--import', 'data:text/javascript,for(const stream of [process.stdin,process.stdout,process.stderr])stream.isTTY=true'] : [];
  return spawnSync(process.execPath, [...ttyArgs, BIN, ...args], { env, encoding: 'utf8', input: input ?? '', shell: false, timeout: 60_000 });
}

test('#667 CLI: hm statusline --json, sync --dry-run --json, confirmation gate, render, and usage errors', (t) => {
  const sb = sandbox(t);
  sb.detectAll();
  let res = runCli(sb, ['statusline', '--json']);
  assert.equal(res.status, 0, res.stderr);
  const listed = JSON.parse(res.stdout);
  assert.equal(listed.statuslines.length, 5);
  assert.equal(listed.canonical.exists, false);
  assert.deepEqual(listed.presets.standard, ['model', 'context', 'git-branch', 'cwd']);

  res = runCli(sb, ['statuslines', '--plain']);
  assert.equal(res.status, 0, res.stderr);
  assert.equal(res.stdout.trim().split('\n').length, 5);

  res = runCli(sb, ['statusline', 'sync', '--dry-run', '--json', '--preset', 'full']);
  assert.equal(res.status, 0, res.stderr);
  const plan = JSON.parse(res.stdout);
  assert.equal(plan.dryRun, true);
  assert.deepEqual(plan.canonical.segments, STATUSLINE_PRESETS.full);

  res = runCli(sb, ['statusline', 'sync']);
  assert.equal(res.status, 2);
  assert.match(res.stderr, /CONFIRMATION_REQUIRED|--yes/);
  assert.equal(fs.existsSync(sb.locs.codex.path), false);

  res = runCli(sb, ['statusline', 'sync', '--yes', '--json', '--targets', 'codex']);
  assert.equal(res.status, 0, res.stderr);
  assert.equal(JSON.parse(res.stdout).operations[0].appliedAction, 'created');
  assert.match(fs.readFileSync(sb.locs.codex.path, 'utf8'), /status_line = \["model", "context-used", "git-branch", "current-dir"\]/);

  res = runCli(sb, ['statusline', 'render', '--segments', 'model,cost'], '{"model":{"display_name":"Sonnet"},"cost":{"total_cost_usd":0.5}}');
  assert.equal(res.status, 0, res.stderr);
  assert.equal(res.stdout, 'Sonnet | $0.50\n');

  for (const args of [
    ['statusline', 'bogus'],
    ['statusline', 'sync', '--preset', 'huge', '--dry-run'],
    ['statusline', 'sync', '--plain', '--dry-run'],
    ['statusline', 'sync', '--on-drift', 'pull', '--dry-run'],
    ['statusline', '--preset', 'full'],
    ['statusline', 'render', '--json'],
    ['statusline', 'render', '--segments', 'weather'],
  ]) {
    const r = runCli(sb, args);
    assert.equal(r.status, 2, `${args.join(' ')} → ${r.status}: ${r.stderr}`);
  }
});

test('#812 quiet statusline sync preserves writes, JSON, and error diagnostics', (t) => {
  const sb = sandbox(t);
  sb.detectAll();
  const sync = (...args) => runCli(sb, ['statusline', 'sync', '--targets', 'codex', ...args]);
  const preview = sync('--dry-run', '-q');
  assert.equal(preview.status, 0, preview.stderr);
  assert.equal(preview.stdout, '');
  assert.equal(fs.existsSync(sb.locs.codex.path), false);
  const apply = sync('--yes', '--quiet');
  assert.equal(apply.status, 0, apply.stderr);
  assert.equal(apply.stdout, '');
  assert.match(fs.readFileSync(sb.locs.codex.path, 'utf8'), /status_line/);
  const json = sync('--dry-run', '-q', '--json');
  assert.equal(json.status, 0, json.stderr);
  assert.equal(JSON.parse(json.stdout).operations[0].status, 'unchanged');
  const blocked = sync('--no-input', '-q');
  assert.equal(blocked.status, 2);
  assert.equal(blocked.stdout, '');
  assert.match(blocked.stderr, /INTERACTION_DISABLED/);
});

test('#812 quiet interactive sync keeps the confirmation on stderr', (t) => {
  const sb = sandbox(t);
  sb.detectAll();
  const args = ['statusline', 'sync', '--targets', 'codex', '-q'];
  for (const [answer, applied] of [['n', false], ['y', true]]) {
    const res = runCli(sb, args, answer + '\n', { interactive: true });
    assert.equal(res.status, 0, res.stderr);
    assert.equal(res.stdout, '');
    assert.match(res.stderr, /Write the statusline to 1 harness config/);
    assert.equal(fs.existsSync(sb.locs.codex.path), applied);
  }
  const unchanged = runCli(sb, args, '', { interactive: true });
  assert.equal(unchanged.status, 0, unchanged.stderr);
  assert.equal(unchanged.stdout, '');
  assert.doesNotMatch(unchanged.stderr, /Write the statusline/);
});

test('#812 statusline sync checks drift and targets before confirmation', (t) => {
  const sb = sandbox(t);
  sb.detectAll();
  for (const [flag, value] of [['--on-drift', 'pull'], ['--targets', 'codex,unknown'], ['--targets', ',']]) {
    const res = runCli(sb, ['statusline', 'sync', flag, value, '--no-input', '--json']);
    assert.equal(res.status, 2);
    assert.equal(JSON.parse(res.stdout).code, 'INVALID_OPTION');
  }
  const valid = runCli(sb, ['statusline', 'sync', '--on-drift', 'OVERWRITE', '--targets', 'claude-code,Codex', '--ci', '--json']);
  assert.equal(valid.status, 2);
  assert.equal(JSON.parse(valid.stdout).code, 'INTERACTION_DISABLED');
  assert.equal(fs.existsSync(sb.locs.codex.path), false);
});

test('#667 CLI: hm ecosystem --json includes statuslines', (t) => {
  const sb = sandbox(t);
  fs.mkdirSync(sb.locs.gemini.rootDir, { recursive: true });
  const res = runCli(sb, ['ecosystem', '--json']);
  assert.equal(res.status, 0, res.stderr);
  const eco = JSON.parse(res.stdout);
  assert.ok(Array.isArray(eco.statuslines));
  assert.ok(eco.statuslines.some((s) => s.harness === 'gemini'));
});

test('#667 discovery: skipPathCheck lists script paths without probing PATH for bare commands', (t) => {
  const sb = sandbox(t);
  sb.write(sb.locs.claude.path, JSON.stringify({ statusLine: { command: 'not-installed-statusline-667 --x' } }));
  assert.equal(scanStatuslines({ homeDir: sb.homeDir, pathEnv: '' })[0].broken, true);
  assert.equal(scanStatuslines({ homeDir: sb.homeDir, pathEnv: '', skipPathCheck: true })[0].broken, false);
  // A bare command never yields a script path, so backups lose nothing by skipping the PATH lookup.
  assert.deepEqual(listStatuslineScriptPaths({ homeDir: sb.homeDir, pathEnv: '' }), []);
});
