// Comprehensive v2.12.0 QA hardening test suite (#563):
// Covers fresh-install & upgrade paths, hostile/degraded environments, terminal lifecycle,
// security/privacy boundaries, accessibility/NO_COLOR/--ascii/piped stdout purity,
// concurrency safety, packaging consistency, and pre-release polish regressions.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { ACTIVITY_ACTIONS } from '../../src/activity-log.js';
import { visibleLength, setColorEnabled, getIconMode, setIconMode, truncateVisible } from '../../src/ansi.js';
import { VALUE_FLAGS } from '../../src/cli/shared.js';
import { escapeTerminalJsonControls } from '../../src/cli/remote.js';
import { analyzeScreenGeometry } from '../../src/remote/geometry.js';
import { CHANGELOG_URL } from '../../src/tui/changelog.js';
import { createWelcomeModalState, buildWelcomeModal, loadBundledWhatsNew } from '../../src/tui/welcome.js';
import { buildPathShadowModal } from '../../src/tui/path-shadow.js';
import { cmdDedupe } from '../../src/cli/doctor.js';
import { rmTemp } from '../helpers/rm-temp.js';

const execFileAsync = promisify(execFile);
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const HM_BIN = path.join(REPO_ROOT, 'bin', 'hm.js');
const ANSI_RE = /\x1b\[[0-9;?]*[A-Za-z]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/;

function makeIsolatedEnv(tmpDir, extra = {}) {
  const cfg = path.join(tmpDir, 'config');
  const cache = path.join(tmpDir, 'cache');
  const home = path.join(tmpDir, 'home');
  fs.mkdirSync(cfg, { recursive: true });
  fs.mkdirSync(cache, { recursive: true });
  fs.mkdirSync(home, { recursive: true });
  return {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    XDG_CONFIG_HOME: cfg,
    XDG_CACHE_HOME: cache,
    HM_CONFIG_DIR: cfg,
    HM_CACHE_DIR: cache,
    HM_NO_WELCOME: '1',
    HM_NO_PATH_CHECK: '1',
    HM_OFFLINE: '1',
    NO_COLOR: '1',
    CI: '1',
    ...extra,
  };
}

function runHm(args, env, timeout = 20_000) {
  try {
    const stdout = execFileSync(process.execPath, [HM_BIN, ...args], {
      cwd: REPO_ROOT,
      env,
      encoding: 'utf8',
      timeout,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { status: 0, stdout, stderr: '' };
  } catch (err) {
    return {
      status: typeof err.status === 'number' ? err.status : 1,
      stdout: String(err.stdout || ''),
      stderr: String(err.stderr || ''),
    };
  }
}

// ─── Dimension 1: Fresh-Install & Upgrade Paths ─────────────────────────────

test('#563 dim1: clean empty HOME handles --offline status/config/backup --json with pure stdout', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-qa-fresh-'));
  try {
    const env = makeIsolatedEnv(tmp);
    for (const args of [
      ['config', '--json'],
      ['backup', 'list', '--json'],
      ['usage', '--plain'],
    ]) {
      const res = runHm(args, env);
      assert.equal(res.status, 0, `${args.join(' ')} failed: ${res.stderr}`);
      assert.doesNotMatch(res.stdout, ANSI_RE, `${args.join(' ')} leaked ANSI on stdout`);
      if (args.includes('--json')) {
        assert.doesNotThrow(() => JSON.parse(res.stdout), `${args.join(' ')} invalid JSON`);
      }
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('#563 dim1 / #518: removed hm self-update exits 2 with hm update hint in human and --json modes', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-qa-upgrade-'));
  try {
    const env = makeIsolatedEnv(tmp);
    const human = runHm(['self-update', '--check', '--offline'], env);
    assert.equal(human.status, 2, 'expected exit 2 for removed hm self-update');
    assert.match(human.stderr, /UNKNOWN_COMMAND/);
    assert.match(human.stderr, /hm update/i, 'expected hint pointing to hm update on stderr in human mode');
    const jsonRes = runHm(['self-update', '--check', '--offline', '--json'], env);
    assert.equal(jsonRes.status, 2, 'expected exit 2 in --json mode');
    const parsed = JSON.parse(jsonRes.stdout);
    assert.equal(parsed.error?.code || parsed.code, 'UNKNOWN_COMMAND');
    assert.match(String(parsed.error?.hint || parsed.hint || ''), /hm update/i);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('#563 dim1: What\'s New CHANGELOG_URL points to littledog-inds/harness-mgr', () => {
  assert.equal(CHANGELOG_URL, 'https://github.com/littledog-inds/harness-mgr/blob/main/CHANGELOG.md');
});

// ─── Dimension 2: Hostile & Degraded Environments ───────────────────────────

test('#563 dim2: corrupt config.json recovers gracefully without crashing CLI', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-qa-corrupt-'));
  try {
    const env = makeIsolatedEnv(tmp);
    fs.writeFileSync(path.join(env.HM_CONFIG_DIR, 'config.json'), '{not-valid-json', 'utf8');
    const res = runHm(['config', '--json'], env);
    assert.equal(res.status, 0, `corrupt config crashed CLI: ${res.stderr}`);
    const parsed = JSON.parse(res.stdout);
    assert.equal(typeof parsed, 'object');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('#563 dim2: --offline --trace-net emits zero outbound requests', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-qa-offline-'));
  try {
    const env = makeIsolatedEnv(tmp);
    const res = runHm(['discover', '--offline', '--trace-net', '--json'], env);
    assert.equal(res.status, 0, `offline discover failed: ${res.stderr}`);
    assert.doesNotThrow(() => JSON.parse(res.stdout));
    assert.doesNotMatch(res.stderr, /https?:\/\/.*->\s*[1-5]\d\d/, 'unexpected network response under --offline');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('#563 dim2: wide Unicode, combining marks, CJK, and emoji truncate cleanly without exceeding cell width', () => {
  const samples = [
    'cafe\u0301 \u4e2d\u6587\u6d4b\u8bd5 \ud83d\ude80 tool-with-spaces and very long path /a/b/c/d/e/f/g',
    '\u65e5\u672c\u8a9e\u306e\u30c4\u30fc\u30eb\u540d\u304c\u9577\u3044\u3068\u304d\u306e\u5207\u308a\u8a70\u3081',
    'a\u0301\u0327b\u0302\u0323c\u0308 normal ascii tail',
  ];
  for (const width of [8, 12, 20, 40]) {
    for (const s of samples) {
      const out = truncateVisible(s, width);
      assert.ok(visibleLength(out) <= width, `width ${width} exceeded (${visibleLength(out)}): ${JSON.stringify(out)}`);
    }
  }
});

// ─── Dimension 3: Terminal Lifecycle & Geometry (NO_COLOR 1-Cell Halo) ──────

test('#563 dim3: analyzeScreenGeometry recognizes intentional 1-cell NO_COLOR vertical & horizontal modal halo', () => {
  const frame = [
    '  hm v2.12.0                                                   [REMOTE] ',
    '  1 Installed 2  |  2 Discover 10                         [?] help      ',
    '╭─ Installed ───────────────────────╮ ╭─ Inspector ────────────────────╮',
    '│ Claude Code             ok        │ │ Claude Code · Anthropic        │',
    '│ OpenAI Codex                      │ │ Status    ok                   │',
    '│   ┌                                                                  │',
    '│   │  ╭─ Preferences ──────────────────────────────────╮              │',
    '│   │  │ View Mode               < Full >               │              │',
    '│   │  │ [Esc] Close                                    │              │',
    '│   │  ╰────────────────────────────────────────────────╯              │',
    '│                                                                      │',
    '│   Pi Coding Agent       ok        │ │ PATH      on PATH              │',
    '╰───────────────────────────────────╯ ╰────────────────────────────────╯',
  ].join('\n');
  // Replace row 5 stray box char so background is two clean panes occluded by modal + 1-cell halo
  const cleanFrame = frame.replace('│   ┌', '│    ');
  const geom = analyzeScreenGeometry(cleanFrame, { cols: 72, rows: 13 });
  assert.equal(geom.ok, true, `expected 1-cell NO_COLOR halo to pass geometry audit: ${JSON.stringify(geom.boxes)}`);
});

// ─── Dimension 4: Security & Privacy Boundaries ─────────────────────────────

test('#563 dim4: escapeTerminalJsonControls neutralizes C1/DEL in hm remote record -o - losslessly', () => {
  const hostile = { events: [{ text: 'hello\u009b2J\u009d0;pwn\u009c\u007fworld' }] };
  const serialized = `${JSON.stringify(hostile, null, 2)}\n`;
  const escaped = escapeTerminalJsonControls(serialized);
  assert.doesNotMatch(escaped, /[\x7f-\x9f]/, 'C1/DEL chars must be escaped');
  assert.deepEqual(JSON.parse(escaped), hostile, 'escaped JSON must round-trip losslessly');
});

test('#563 dim4: config.json saved with 0600 permissions on POSIX in isolated HM_CONFIG_DIR', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-qa-sec-'));
  try {
    const env = makeIsolatedEnv(tmp);
    const cfgPath = path.join(env.HM_CONFIG_DIR, 'config.json');
    const setRes = runHm(['config', 'theme', 'nord', '--json'], env);
    assert.equal(setRes.status, 0, `config theme nord failed: ${setRes.stderr}`);
    assert.ok(fs.existsSync(cfgPath), `expected config.json at ${cfgPath}`);
    if (process.platform !== 'win32') {
      const mode = fs.statSync(cfgPath).mode & 0o777;
      assert.equal(mode, 0o600, `expected 0600 config.json, got ${mode.toString(8)}`);
    }
    const parsed = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    assert.equal(parsed.theme, 'nord');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ─── Dimension 5: Accessibility, Monochrome & Strict 7-bit --ascii ──────────

test('#563 dim5: --ascii & NO_COLOR emit zero non-ASCII and zero ANSI across What\'s New (3 tabs) and PATH-shadow modal', () => {
  const prevIcons = getIconMode();
  setIconMode('ascii');
  setColorEnabled(false);
  try {
    const whatsNew = loadBundledWhatsNew('2.11.0');
    for (const tab of [0, 1, 2]) {
      const wm = createWelcomeModalState({ mode: 'whats-new', whatsNew });
      wm.tab = tab;
      const lines = buildWelcomeModal(wm, 96, 26, {});
      const joined = lines.join('\n');
      assert.doesNotMatch(joined, ANSI_RE, `What's New tab ${tab} leaked ANSI under NO_COLOR`);
      assert.doesNotMatch(joined, /[^\x20-\x7e\n]/, `What's New tab ${tab} leaked non-ASCII under --ascii`);
    }

    const { lines: psLines } = buildPathShadowModal(
      {
        found: {
          active: { execPath: '/usr/local/bin/hm', version: '2.10.0', installType: 'homebrew' },
          shadowed: [{ execPath: '/opt/npm/bin/hm', version: '2.12.0', installType: 'npm' }],
        },
        selected: 0,
      },
      90,
      24
    );
    const psText = psLines.join('\n');
    assert.doesNotMatch(psText, ANSI_RE, 'PATH-shadow modal leaked ANSI under NO_COLOR');
    assert.doesNotMatch(psText, /[^\x20-\x7e\n]/, 'PATH-shadow modal leaked non-ASCII under --ascii');
  } finally {
    setColorEnabled(null);
    setIconMode(prevIcons);
  }
});

// ─── Dimension 6: Concurrency & Persistence Safety ──────────────────────────

function isThemeLockRefusal(err, theme) {
  if (err.code !== 1 || err.killed || err.signal || err.timedOut || err.stderr) return false;
  const result = JSON.parse(err.stdout);
  return result.ok === false && result.code === 'CONFIG_WRITE_FAILED' &&
    result.error.startsWith(`Failed to save theme "${theme}": Config is locked by another hm process (`);
}

test('#563 dim6: only an explicit theme lock refusal permits a retry', () => {
  const failure = (error) => ({
    code: 1, stdout: JSON.stringify({ ok: false, code: 'CONFIG_WRITE_FAILED', error }),
  });
  const busy = failure('Failed to save theme "nord": Config is locked by another hm process (config.json.lock). Try again.');
  assert.ok(isThemeLockRefusal(busy, 'nord'));
  assert.ok(!isThemeLockRefusal(busy, 'dracula'));
  assert.ok(!isThemeLockRefusal({ ...busy, timedOut: true }, 'nord'));
  assert.ok(!isThemeLockRefusal(failure('Failed to save theme "nord": ENOSPC'), 'nord'));
});

test('#563 dim6: concurrent hm config theme processes never corrupt config.json', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-qa-conc-'));
  try {
    const env = makeIsolatedEnv(tmp);
    const themes = ['nord', 'dracula', 'monokai', 'tokyo-night'];
    const file = path.join(env.HM_CONFIG_DIR, 'config.json');
    const readTheme = () => JSON.parse(fs.readFileSync(file, 'utf8')).theme;
    const save = async (theme) => {
      const { stdout } = await execFileAsync(process.execPath, [HM_BIN, 'config', 'theme', theme, '--json'], {
        cwd: REPO_ROOT, env, timeout: 20_000,
      });
      const result = JSON.parse(stdout);
      assert.equal(result.ok, true);
      assert.equal(result.value, theme);
    };
    const writes = await Promise.allSettled(themes.map(save));
    const saved = [];
    const refused = [];
    for (const [i, write] of writes.entries()) {
      if (write.status === 'fulfilled') saved.push(themes[i]);
      else if (process.platform === 'win32' && isThemeLockRefusal(write.reason, themes[i])) refused.push(themes[i]);
      else throw write.reason;
    }
    // Windows writers can exhaust the two-second lock wait. Check the concurrent result
    // before a serial retry can mask a corrupt file, a lost lock, or a failed write.
    assert.ok(saved.length > 0, 'all concurrent writes failed');
    assert.ok(saved.includes(readTheme()), 'the saved theme must belong to a successful writer');
    assert.equal(fs.existsSync(file + '.lock'), false);
    for (const theme of refused) {
      await save(theme);
      assert.equal(readTheme(), theme);
    }
  } finally {
    rmTemp(tmp);
  }
});

// ─── Dimension 7: Packaging, Completions & CLI Polish Regressions ───────────

test('#563 dim7: --action VALUE_FLAGS matches ACTIVITY_ACTIONS (including remote)', () => {
  const spec = VALUE_FLAGS.find((f) => f.flag === '--action');
  assert.ok(spec, 'missing --action in VALUE_FLAGS');
  assert.deepEqual([...spec.values].sort(), [...ACTIVITY_ACTIONS].sort());
});

test('#563 dim7: hm dedupe --yes --json returns ok:false + exitCode 2 when multiple harnesses need target selection', async () => {
  const dupHarnesses = [
    { id: 'claude', name: 'Claude Code', installed: true, commands: ['claude'], duplicates: [{ path: '/b/claude' }] },
    { id: 'codex', name: 'OpenAI Codex', installed: true, commands: ['codex'], duplicates: [{ path: '/b/codex' }] },
  ];
  const runCase = async (dryRun) => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-qa-dedupe-'));
    const prevCfgDir = process.env.HM_CONFIG_DIR;
    process.env.HM_CONFIG_DIR = tmp;
    let output = '';
    const origLog = console.log;
    const prevExit = process.exitCode;
    process.exitCode = undefined;
    console.log = (...args) => { output += args.join(' '); };
    try {
      await cmdDedupe(
        {
          flags: new Set(dryRun ? ['--json', '--dry-run'] : ['--json', '--yes']),
          positional: [],
        },
        {
          scanner: { scanHostHarnesses: async () => ({ harnesses: dupHarnesses }) },
          updater: { removeInstallAction: () => {}, formatBytes: (n) => String(n) },
        }
      );
      const actPath = path.join(tmp, 'activity.jsonl');
      const activityWritten = fs.existsSync(actPath) && fs.readFileSync(actPath, 'utf8').trim().length > 0;
      return { payload: JSON.parse(output), exitCode: process.exitCode, activityWritten };
    } finally {
      console.log = origLog;
      process.exitCode = prevExit;
      if (prevCfgDir === undefined) delete process.env.HM_CONFIG_DIR;
      else process.env.HM_CONFIG_DIR = prevCfgDir;
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  };

  const dry = await runCase(true);
  assert.equal(dry.payload.ok, true);
  assert.equal(dry.payload.requiresTargetSelection, true);
  assert.equal(dry.exitCode, undefined);
  assert.equal(dry.activityWritten, false);

  const real = await runCase(false);
  assert.equal(real.payload.ok, false);
  assert.equal(real.payload.requiresTargetSelection, true);
  assert.equal(real.exitCode, 2);
  assert.equal(real.activityWritten, false);
});

test('#563 dim7: package.json has zero runtime deps, complete files allowlist, and littledog-inds metadata', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
  assert.deepEqual(pkg.dependencies, {});
  assert.match(pkg.repository.url, /littledog-inds\/harness-mgr/);
  assert.match(pkg.homepage, /littledog-inds\/harness-mgr/);
  assert.match(pkg.bugs.url, /littledog-inds\/harness-mgr/);
  for (const required of ['bin', 'src', 'catalog', 'man', 'types', 'README.md', 'PRIVACY.md', 'LICENSE', 'CHANGELOG.md']) {
    assert.ok(pkg.files.includes(required), `package.json files missing ${required}`);
  }
});
