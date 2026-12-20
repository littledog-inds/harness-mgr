// #636: backup, hm clean, and doctor config-syntax cover herdr, Windows hermes, grok/opencode/pi bins, agy/pi/grok/cursor configs.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { discoverBackupTargets, discoverBackupTargetsDetailed } from '../../src/backup.js';
import { extraHarnessConfigFiles, extraHarnessRuleFiles } from '../../src/backup-extra-targets.js';
import { buildGlobalConfigTargets, validateConfigSyntax } from '../../src/doctor/syntax.js';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const mk = (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hm-636-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
};
const put = (base, rel, body = '{}\n') => {
  const p = path.join(base, rel);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, body);
  return p;
};

test('#636 backup: herdr config files are discovered, installed packages are not', (t) => {
  const root = mk(t);
  const homeDir = path.join(root, 'home');
  const cfg = put(homeDir, '.herdr/config.toml', 'a = 1\n');
  put(homeDir, '.herdr/packages/standalone/current/herdr', 'BIN');
  const configDir = path.join(root, 'cfg', 'harness-mgr');
  fs.mkdirSync(configDir, { recursive: true });
  const paths = discoverBackupTargets({ homeDir, configDir }).map((x) => x.path);
  assert.ok(paths.includes(cfg));
  assert.ok(!paths.some((p) => p.includes(`${path.sep}packages${path.sep}`)));
});

test('#636 backup: herdr config absent adds nothing and does not throw', (t) => {
  const root = mk(t);
  const homeDir = path.join(root, 'home');
  fs.mkdirSync(homeDir, { recursive: true });
  const res = discoverBackupTargetsDetailed({ homeDir, configDir: path.join(root, 'cfg') });
  assert.ok(!res.targets.some((x) => x.path.includes('.herdr')));
});

test('#636 backup: Windows hermes LOCALAPPDATA paths built only when isWin', () => {
  const home = path.join(path.sep, 'h');
  const lad = path.join(path.sep, 'lad');
  const win = extraHarnessConfigFiles(home, lad, true);
  assert.ok(win.includes(path.join(lad, 'hermes', 'config.yaml')));
  assert.ok(win.includes(path.join(lad, 'hermes', 'config.yml')));
  assert.ok(win.includes(path.join(home, '.herdr', 'config.toml')));
  const posix = extraHarnessConfigFiles(home, lad, false);
  assert.ok(!posix.some((p) => p.startsWith(lad)));
  assert.deepEqual(extraHarnessRuleFiles(lad, false), []);
  assert.deepEqual(extraHarnessRuleFiles(null, true), []);
  const rules = extraHarnessRuleFiles(lad, true);
  assert.ok(rules.includes(path.join(lad, 'hermes', 'SOUL.md')));
  assert.ok(rules.includes(path.join(lad, 'hermes', 'memories', 'USER.md')));
});

test('#636 clean: scanLeftoverArtifacts lists leftovers in grok/opencode/herdr/pi dirs', (t) => {
  const root = mk(t);
  const home = path.join(root, 'home');
  const rels = ['.grok/bin/grok.old', '.opencode/bin/opencode.old.1', '.herdr/herdr.old', '.pi/agent/bin/pi.broken-20260101'];
  for (const r of rels) put(home, r, 'x');
  put(home, '.pi/agent/bin/keep.txt', 'x');
  put(home, '.herdr/config.toml.old', 'user backup');
  put(home, '.herdr/stale.broken-20260101/f', 'x');
  const code = "import('./src/scanner.js').then(m=>console.log(JSON.stringify(m.scanLeftoverArtifacts().map(a=>a.path))))";
  const env = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    XDG_CONFIG_HOME: path.join(root, 'xdg'),
    APPDATA: path.join(root, 'ad'),
    LOCALAPPDATA: path.join(root, 'lad'),
  };
  const r = spawnSync(process.execPath, ['-e', code], { cwd: ROOT, env, encoding: 'utf8', shell: false });
  assert.equal(r.status, 0, r.stderr);
  const found = JSON.parse(r.stdout.trim().split('\n').pop());
  for (const rel of rels) assert.ok(found.includes(path.join(home, ...rel.split('/'))), `missing ${rel}`);
  assert.ok(!found.some((p) => p.endsWith('keep.txt')));
  // ~/.herdr keeps the prefix allowlist: user backups of herdr config are not harness-owned artifacts.
  assert.ok(!found.some((p) => p.includes('config.toml.old') || p.includes('stale.broken')));
});

test('#636 config-syntax: agy/pi/grok/cursor targets are present', () => {
  const home = path.join(path.sep, 'h');
  const t = buildGlobalConfigTargets(home, null, 'linux');
  const has = (h, ...rel) => t.some((x) => x.harness === h && x.filePath === path.join(home, ...rel));
  assert.ok(has('agy', '.gemini', 'antigravity-cli', 'settings.json'));
  assert.ok(has('agy', '.gemini', 'antigravity', 'mcp_config.json'));
  assert.ok(has('pi', '.pi', 'agent', 'settings.json'));
  assert.ok(has('grok', '.grok', 'config.json'));
  assert.ok(has('cursor', '.cursor', 'cli-config.json'));
  assert.ok(has('cursor', '.cursor', 'hooks.json'));
});

test('#636 config-syntax: invalid files are reported, valid ones pass, secrets stay out', (t) => {
  const root = mk(t);
  const home = path.join(root, 'home');
  const bad = [
    ['agy', '.gemini/antigravity-cli/settings.json'],
    ['pi', '.pi/agent/settings.json'],
    ['grok', '.grok/config.json'],
    ['cursor', '.cursor/cli-config.json'],
    ['cursor', '.cursor/hooks.json'],
  ];
  for (const [, rel] of bad) put(home, rel, '{"token":"sk-SECRETVALUE123", oops}');
  put(home, '.gemini/antigravity/mcp_config.json', '{"ok":true}');
  const res = validateConfigSyntax({ homeDir: home, cwd: null });
  for (const [h, rel] of bad) {
    const hit = res.find((r) => r.filePath === path.join(home, ...rel.split('/')));
    assert.ok(hit, rel);
    assert.equal(hit.harness, h);
    assert.equal(hit.status, 'invalid');
  }
  const ok = res.find((r) => r.filePath.endsWith('mcp_config.json'));
  assert.equal(ok.status, 'valid');
  assert.ok(!JSON.stringify(res).includes('SECRETVALUE'));
});

test('#636 config-syntax: missing files and leaf symlinks are skipped', (t) => {
  const root = mk(t);
  const home = path.join(root, 'home');
  const target = put(root, 'outside.json', '{bad');
  fs.mkdirSync(path.join(home, '.grok'), { recursive: true });
  try {
    fs.symlinkSync(target, path.join(home, '.grok', 'config.json'));
  } catch {
    return; // symlinks unavailable (unprivileged Windows)
  }
  const res = validateConfigSyntax({ homeDir: home, cwd: null });
  assert.ok(!res.some((r) => r.harness === 'grok' && r.status === 'invalid'));
});
