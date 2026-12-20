import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  SYM,
  asciiFold,
  asciiSafe,
  asciiFinalFor,
  asciiVerbatim,
  asciiVerbatimData,
  formatOsc8Link,
  getIconMode,
  installAsciiOutputFilter,
  isAsciiMode,
  padRight,
  setColorEnabled,
  setAsciiLiterals,
  setAsciiMode,
  setIconMode,
  statusBadge,
  stripAnsi,
  truncateVisible,
  visibleLength,
  wrapText,
} from '../../src/ansi.js';
import {
  formatTableRow,
  padCell,
  truncateCell,
  wrapIndentedText,
  wrapSegments,
} from '../../src/cli/layout.js';
import { rmTemp } from '../helpers/rm-temp.js';
import { runCliInProcess, withNoAutoBackup } from '../helpers/in-process-cli.js';
import { waitForCondition } from '../helpers/wait-for.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const BIN_PATH = path.join(REPO_ROOT, 'bin', 'hm.js');

const PRINTABLE_ASCII_RE = /^[\x09\x0a\x0d\x20-\x7e]*$/;
const LEAK_GLYPHS = ['\u2014', '\u00b7', '\u2026', '\u2260', '\u2265', '\u25b8'];
const LOOPBACK_REGISTRY_URL = 'https://127.0.0.1:1/catalog/registry.json';

// The 18 commands/modes that the CLI option matrix flagged in #331.
// Each row: argv, the exit code the offline sandbox must produce, and a heading that proves the command rendered.
const ASCII_MATRIX = [
  { args: ['--help'], status: 0, marker: 'Usage:' },
  { args: ['--no-input'], status: 0, marker: 'HARNESS' },
  { args: ['status'], status: 0, marker: 'HARNESS' },
  { args: ['check'], status: 0, marker: 'HARNESS' },
  // Every version check fails against the offline fetch stub, so refresh reports failure.
  { args: ['refresh'], status: 1, marker: 'Harness Manager Refresh' },
  { args: ['doctor'], status: 0, marker: 'Harness Doctor' },
  { args: ['doctor', '--project'], status: 0, marker: 'Harness Doctor -- Project Audit' },
  { args: ['doctor', '--report'], status: 0, marker: '# Harness Manager Diagnostic Report' },
  { args: ['doctor', '--fix', '--dry-run'], status: 0, marker: 'Harness Doctor -- Fix Plan (Dry Run)' },
  { args: ['discover'], status: 0, marker: 'Discover AI Harnesses' },
  { args: ['discover', 'skills'], status: 0, marker: 'Discover AI Harnesses' },
  { args: ['desktop'], status: 0, marker: 'Companion AI Desktop Apps' },
  { args: ['ecosystem'], status: 0, marker: 'Ecosystem Summary' },
  { args: ['rules', '--budget'], status: 0, marker: 'Agent Rules Startup Context Budget' },
  { args: ['changelog', 'claude'], status: 0, marker: 'Claude Code -- Release Notes' },
  { args: ['config'], status: 0, marker: 'Harness Manager Config' },
  { args: ['bug-report', '--no-diagnostics'], status: 0, marker: 'Redacted Bug Report Preview' },
  { args: ['help', 'doctor'], status: 0, marker: 'hm doctor -- ' },
];

function buildMinimalPath() {
  const dirs = [path.dirname(process.execPath)];
  if (process.platform === 'win32') {
    const sysRoot = process.env.SystemRoot || 'C:\\Windows';
    dirs.push(path.join(sysRoot, 'System32'));
  } else {
    dirs.push('/usr/bin', '/bin');
  }
  return [...new Set(dirs.filter(Boolean))].join(path.delimiter);
}

function createSandbox(parentDir = os.tmpdir()) {
  const tmp = fs.mkdtempSync(path.join(parentDir, 'hm-331-'));
  const home = path.join(tmp, 'home');
  const work = path.join(tmp, 'work');
  const configDir = path.join(tmp, 'config');
  const cacheDir = path.join(tmp, 'cache');
  for (const d of [home, work, configDir, cacheDir]) {
    fs.mkdirSync(d, { recursive: true });
  }
  fs.writeFileSync(
    path.join(configDir, 'config.json'),
    JSON.stringify({ detectDesktopApps: false, registryUrl: LOOPBACK_REGISTRY_URL }, null, 2),
    'utf8'
  );
  // A project rules file gives `rules --budget`, `doctor --project`, and `ecosystem` real rows to render.
  fs.writeFileSync(path.join(work, 'AGENTS.md'), '# Rules\n\nPrefer small diffs.\n', 'utf8');
  fs.writeFileSync(path.join(work, 'CLAUDE.md'), '# Rules\n\nRun the tests.\n', 'utf8');

  const stubPath = path.join(tmp, 'offline-fetch-stub.mjs');
  fs.writeFileSync(
    stubPath,
    "globalThis.fetch = async (input) => { const u = typeof input === 'string' ? input : input?.url || String(input); throw new Error('offline stub: ' + u); };\n",
    'utf8'
  );
  const offlineStubUrl = pathToFileURL(stubPath).href;

  const baseEnv = {
    PATH: buildMinimalPath(),
    HOME: home,
    USERPROFILE: home,
    APPDATA: tmp,
    LOCALAPPDATA: tmp,
    XDG_CONFIG_HOME: tmp,
    XDG_CACHE_HOME: cacheDir,
    HM_CONFIG_DIR: configDir,
    HM_NO_AUTO_BACKUP: '1',
    HM_CACHE_DIR: cacheDir,
    HM_NO_WELCOME: '1',
    TERM: 'xterm-256color',
  };
  if (process.platform === 'win32' && process.env.SystemRoot) {
    baseEnv.SystemRoot = process.env.SystemRoot;
  }

  return {
    tmp,
    configDir,
    /** Async variant for tests that serve the child from an in-process server. */
    runAsync(args, extraEnv = {}) {
      return new Promise((resolve, reject) => {
        const child = spawn(process.execPath, ['--import', offlineStubUrl, BIN_PATH, ...args], {
          cwd: work,
          env: withNoAutoBackup({ ...baseEnv, ...extraEnv }),
          stdio: ['ignore', 'pipe', 'pipe'],
          timeout: 60_000,
          windowsHide: true,
          shell: false,
        });
        let stdout = '';
        let stderr = '';
        child.stdout.setEncoding('utf8').on('data', (chunk) => (stdout += chunk));
        child.stderr.setEncoding('utf8').on('data', (chunk) => (stderr += chunk));
        child.on('error', reject);
        child.on('close', (status, signal) => resolve({ status, signal, stdout, stderr }));
      });
    },
    async runInProcess(args, extraEnv = {}) {
      const prevFetch = globalThis.fetch;
      globalThis.fetch = async (input) => {
        const u = typeof input === 'string' ? input : input?.url || String(input);
        throw new Error('offline stub: ' + u);
      };
      try {
        return await runCliInProcess(args, {
          cwd: work,
          env: withNoAutoBackup({ ...baseEnv, ...extraEnv }),
        });
      } finally {
        globalThis.fetch = prevFetch;
      }
    },
    /** @param {{ imports?: string[], input?: string }} [spawnOpts] extra `--import` preloads and stdin text */
    run(args, extraEnv = {}, { imports = [], input } = {}) {
      const preloads = [offlineStubUrl, ...imports].flatMap((url) => ['--import', url]);
      return spawnSync(process.execPath, [...preloads, BIN_PATH, ...args], {
        cwd: work,
        env: withNoAutoBackup({ ...baseEnv, ...extraEnv }),
        encoding: 'utf8',
        ...(input === undefined ? {} : { input }),
        stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
        timeout: 60_000,
        windowsHide: true,
        shell: false,
      });
    },
    cleanup() {
      // Windows: a just-exited child can still hold its cwd handle (EBUSY on rmdir).
      rmTemp(tmp);
    },
  };
}

function describeNonAscii(text) {
  const seen = new Map();
  for (const ch of text) {
    const code = ch.codePointAt(0);
    if (code === 0x09 || code === 0x0a || code === 0x0d || (code >= 0x20 && code <= 0x7e)) continue;
    const key = `U+${code.toString(16).toUpperCase().padStart(4, '0')}`;
    seen.set(key, (seen.get(key) || 0) + 1);
  }
  return [...seen].map(([k, n]) => `${k} x${n}`).join(', ');
}

// Host paths are user data, not hm glyphs: a Windows profile named `Renée` puts non-ASCII
// characters in every sandbox path, and hm prints such paths verbatim by design.
function hostPathLiterals(extra = []) {
  const dirs = [os.tmpdir(), os.homedir(), REPO_ROOT, ...extra].flatMap((dir) => {
    try {
      return [dir, fs.realpathSync(dir)];
    } catch {
      return [dir];
    }
  });
  // JSON/Markdown output may escape Windows separators or switch to forward slashes.
  const variants = dirs.flatMap((dir) => [dir, dir.replace(/\\/g, '\\\\'), dir.replace(/\\/g, '/')]);
  return [...new Set(variants)].filter((dir) => /[^\x00-\x7f]/.test(dir)).sort((a, b) => b.length - a.length);
}

function assertStrictAscii(rawText, label, extraLiterals = []) {
  let text = String(rawText);
  for (const literal of hostPathLiterals(extraLiterals)) text = text.split(literal).join('<host-path>');
  for (const glyph of LEAK_GLYPHS) {
    assert.equal(
      text.includes(glyph),
      false,
      `${label} leaked U+${glyph.codePointAt(0).toString(16).toUpperCase().padStart(4, '0')}`
    );
  }
  assert.ok(PRINTABLE_ASCII_RE.test(text), `${label} must be printable 7-bit ASCII; found ${describeNonAscii(text)}`);
}

function assertRan(result, label, { status = 0, marker = null } = {}) {
  assert.equal(result.error, undefined, `${label} failed to spawn: ${result.error?.message}`);
  assert.equal(result.signal, null, `${label} was killed by ${result.signal}`);
  assert.equal(
    result.status,
    status,
    `${label} must exit ${status}, got ${result.status}\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`
  );
  if (marker !== null) {
    assert.ok(result.stdout.includes(marker), `${label} stdout must contain ${JSON.stringify(marker)}:\n${result.stdout}`);
  }
  assert.equal(/\bat .*\(.*:\d+:\d+\)/.test(result.stderr), false, `${label} printed a stack trace:\n${result.stderr}`);
}

function withAsciiState(fn) {
  const previousIconMode = getIconMode();
  const previousAscii = isAsciiMode();
  // Deterministic, escape-free helper output regardless of the runner's TTY/color environment.
  setColorEnabled(false);
  try {
    return fn();
  } finally {
    setColorEnabled(null);
    setAsciiMode(previousAscii);
    setIconMode(previousIconMode);
  }
}

// ── Unit: SYM / isAsciiMode / asciiFold ──────────────────────────────────────

test('#331 SYM follows setAsciiMode() and restores Unicode when ASCII mode is off', () => {
  withAsciiState(() => {
    setAsciiMode(false);
    assert.equal(isAsciiMode(), false);
    assert.deepEqual(
      [SYM.dash, SYM.dot, SYM.ellipsis, SYM.neq, SYM.gte],
      ['\u2014', '\u00b7', '\u2026', '\u2260', '\u2265']
    );

    assert.equal(setAsciiMode(true), true);
    assert.equal(isAsciiMode(), true);
    assert.deepEqual([SYM.dash, SYM.dot, SYM.ellipsis, SYM.neq, SYM.gte], ['--', '|', '...', '!=', '>=']);
    for (const [key, value] of Object.entries(SYM)) {
      assert.ok(/^[\x20-\x7e]+$/.test(value), `SYM.${key} must be ASCII in ASCII mode`);
    }

    assert.equal(setAsciiMode(false), false);
    assert.equal(SYM.dash, '\u2014');
    assert.equal(SYM.dot, '\u00b7');
  });
});

test('#331 asciiFold transliterates every glyph named in the issue', () => {
  assert.equal(asciiFold('a \u2014 b'), 'a -- b');
  assert.equal(asciiFold('a \u00b7 b'), 'a | b');
  assert.equal(asciiFold('wait\u2026'), 'wait...');
  assert.equal(asciiFold('arm64\u2260x64'), 'arm64!=x64');
  assert.equal(asciiFold('\u2265 4 MB'), '>= 4 MB');
  assert.equal(asciiFold('\u25b8 item'), '> item');
  assert.equal(asciiFold('a \u2192 b \u2013 c \u2022 d'), 'a -> b - c * d');
  assert.equal(asciiFold('\u2713 ok \u2717 bad'), '+ ok x bad');
  assert.equal(asciiFold('\u256d\u2500\u256e\n\u2502 \u2502\n\u2570\u2500\u256f'), '+-+\n| |\n+-+');
  assert.equal(asciiFold('\u280b loading'), '* loading');
  assert.equal(asciiFold(null), '');
  assert.equal(asciiFold('plain ascii\tstays\n'), 'plain ascii\tstays\n');

  const everything = '\u2014\u2013\u00b7\u2026\u2260\u2265\u2264\u2192\u2190\u2022\u25b8\u25cf\u25cb\u25a0\u25b2\u25c6\u25c7\u2605\u2713\u2717\u2298\u2500\u2502\u2514\u2503\u2501\u2578';
  assertStrictAscii(asciiFold(everything), 'asciiFold(all known glyphs)');
});

test('#331 asciiFold keeps padded table columns aligned and leaves unmapped text alone', () => {
  // `--` borrows one cell from the padding that follows the placeholder.
  assert.equal(asciiFold('1.0   \u2014     next'), '1.0   --    next');
  assert.equal(asciiFold('abc\u2026    next'), 'abc...  next');
  assert.equal(asciiFold('\u2014  x'), '-- x');
  // A single separator space is never consumed.
  assert.equal(asciiFold('a \u2014 b'), 'a -- b');
  assert.equal(asciiFold('| \u2014 |'), '| -- |');
  // Padding after a closing SGR code is still borrowed, and the code survives.
  const colored = asciiFold('\x1b[90m\u2014\x1b[0m     next');
  assert.equal(colored, '\x1b[90m--\x1b[0m    next');
  assert.equal(stripAnsi(colored).length, '\u2014     next'.length);
  // Same-width replacements never touch padding.
  assert.equal(asciiFold('a  \u00b7  b'), 'a  |  b');
  // User data with no mapping passes through rather than being destroyed.
  assert.equal(asciiFold('caf\u00e9/\u65e5\u672c'), 'caf\u00e9/\u65e5\u672c');
});

test('#331 installAsciiOutputFilter folds string chunks only while ASCII mode is active', () => {
  withAsciiState(() => {
    const written = [];
    const stream = {
      write(chunk, encoding, cb) {
        written.push(chunk);
        if (typeof encoding === 'function') encoding();
        if (typeof cb === 'function') cb();
        return true;
      },
    };
    installAsciiOutputFilter([stream, null, undefined]);
    const wrapped = stream.write;
    installAsciiOutputFilter([stream]);
    assert.equal(stream.write, wrapped, 'installing twice must not double-wrap the stream');

    setAsciiMode(false);
    stream.write('a \u2014 b\n');
    assert.equal(written.at(-1), 'a \u2014 b\n', 'Unicode output is untouched when ASCII mode is off');

    setAsciiMode(true);
    let called = false;
    assert.equal(
      stream.write('a \u2014 b \u00b7 c\u2026\n', 'utf8', () => {
        called = true;
      }),
      true
    );
    assert.equal(written.at(-1), 'a -- b | c...\n');
    assert.equal(called, true, 'write callback must still be forwarded');

    const buf = Buffer.from('\u2014', 'utf8');
    stream.write(buf);
    assert.equal(written.at(-1), buf, 'Buffer chunks pass through untouched');
  });
});

test('#331 statusBadge fallback icon is ASCII in ASCII icon mode and Unicode otherwise', () => {
  withAsciiState(() => {
    setIconMode('ascii');
    assertStrictAscii(stripAnsi(statusBadge('unknown-status')), 'statusBadge(unknown) in ascii icon mode');
    for (const status of ['outdated', 'up-to-date', 'ahead', 'needs-repair', 'managed', 'pinned', 'shim-only', 'not-installed']) {
      assertStrictAscii(stripAnsi(statusBadge(status)), `statusBadge(${status}) in ascii icon mode`);
    }
    setIconMode('unicode');
    assert.ok(stripAnsi(statusBadge('unknown-status')).includes('\u00b7'));
  });
});

test('#331 width helpers measure the folded text so --ascii output never overflows its budget', () => {
  withAsciiState(() => {
    setIconMode('ascii');
    setAsciiMode(true);

    assert.equal(asciiSafe('a — b'), 'a -- b');
    assert.equal(truncateVisible('abcdefghij', 8), 'abcde...');
    assert.equal(truncateVisible('abcdef', 3), 'ab.');
    assert.equal(truncateVisible('—————', 6), '---...');
    assert.equal(padRight('—', 4), '--  ');
    assert.equal(padRight('a—b—c—d', 6), 'a--...');
    assert.equal(truncateCell('abcdefghijklmnop', 8), 'abcde...');
    assert.equal(padCell('≥ 4 MB', 8), '>= 4 MB ');

    const row = formatTableRow(['—', 'arm64≠x64', 'long — description · text'], [6, 8, 12], 2, 2);
    assertStrictAscii(row, 'formatTableRow in ASCII mode');
    assert.ok(visibleLength(row) <= 2 + 6 + 2 + 8 + 2 + 12, `row overflowed: ${JSON.stringify(row)}`);

    const sentence = 'Dry run — no files were modified. Re-run without --dry-run to apply — and review…';
    for (const width of [20, 40, 60]) {
      for (const line of wrapIndentedText(sentence, width, { indent: 2 })) {
        assertStrictAscii(line, `wrapIndentedText(width=${width})`);
        assert.ok(visibleLength(line) <= width, `wrapIndentedText line exceeded ${width}: ${JSON.stringify(line)}`);
      }
      for (const line of wrapText(sentence, width)) {
        assertStrictAscii(line, `wrapText(width=${width})`);
        assert.ok(visibleLength(line) <= width, `wrapText line exceeded ${width}: ${JSON.stringify(line)}`);
      }
      for (const line of wrapSegments(['5 installed — macOS', '2 updates…', '1 needs repair'], width)) {
        assertStrictAscii(line, `wrapSegments(width=${width})`);
        assert.ok(visibleLength(line) <= width, `wrapSegments line exceeded ${width}: ${JSON.stringify(line)}`);
      }
    }
    assert.ok(wrapSegments(['a', 'b'], 40).join('\n').includes(' | '), 'default separator is ASCII in ASCII mode');

    setAsciiMode(false);
    setIconMode('unicode');
    assert.equal(asciiSafe('a — b'), 'a — b');
    assert.equal(truncateVisible('abcdefghij', 8), 'abcdefg…');
    assert.equal(padRight('—', 4), '—   ');
    assert.ok(wrapSegments(['a', 'b'], 40).join('\n').includes(' · '), 'default separator stays Unicode otherwise');
  });
});

test('#331 CLI: --ascii output respects COLUMNS after glyphs are folded', async (t) => {
  const sandbox = createSandbox();
  t.after(() => sandbox.cleanup());

  for (const args of [['doctor', '--fix', '--dry-run'], ['doctor', '--project'], ['help', 'doctor'], ['config']]) {
    const label = `COLUMNS=60 hm ${args.join(' ')} --ascii --no-color`;
    const ascii = await sandbox.runInProcess([...args, '--ascii', '--no-color'], { COLUMNS: '60' });
    const plain = await sandbox.runInProcess([...args, '--no-color'], { COLUMNS: '60' });
    assertRan(ascii, label);
    assertStrictAscii(ascii.stdout + ascii.stderr, label);
    const widest = (text) => Math.max(0, ...text.split(/\r?\n/).map((line) => visibleLength(line)));
    assert.ok(
      widest(ascii.stdout) <= Math.max(60, widest(plain.stdout)),
      `${label} is wider (${widest(ascii.stdout)}) than the Unicode output (${widest(plain.stdout)})`
    );
  }
});

// ── CLI: the 18 commands/modes from the #331 option matrix ───────────────────

test('#331 CLI matrix: --ascii --no-color emits strictly printable ASCII on stdout and stderr', async (t) => {
  const sandbox = createSandbox();
  t.after(() => sandbox.cleanup());

  await t.test('hm --help --ascii --no-color (CLI subprocess E2E smoke)', () => {
    const e2e = sandbox.run(['--help', '--ascii', '--no-color']);
    assertRan(e2e, 'e2e --help --ascii --no-color', { status: 0, marker: 'Usage:' });
    assertStrictAscii(e2e.stdout + e2e.stderr, 'e2e --help --ascii --no-color');
  });

  for (const { args, status, marker } of ASCII_MATRIX) {
    const label = `hm ${args.join(' ')} --ascii --no-color`;
    await t.test(label, async () => {
      const result = await sandbox.runInProcess([...args, '--ascii', '--no-color']);
      assertRan(result, label, { status, marker });
      assertStrictAscii(result.stdout, `${label} stdout`);
      assertStrictAscii(result.stderr, `${label} stderr`);
    });
  }
});

test('#331 CLI: --ascii is honored regardless of flag position and of color mode', async (t) => {
  const sandbox = createSandbox();
  t.after(() => sandbox.cleanup());

  const leading = await sandbox.runInProcess(['--ascii', '--no-color', 'config']);
  assertRan(leading, 'hm --ascii --no-color config');
  assertStrictAscii(leading.stdout + leading.stderr, 'hm --ascii --no-color config');

  // With color forced on, only ESC-introduced SGR/OSC sequences may remain non-printable.
  const colored = await sandbox.runInProcess(['doctor', '--ascii', '--color']);
  assertRan(colored, 'hm doctor --ascii --color');
  assertStrictAscii(stripAnsi(colored.stdout), 'hm doctor --ascii --color stdout (ANSI stripped)');
  assertStrictAscii(stripAnsi(colored.stderr), 'hm doctor --ascii --color stderr (ANSI stripped)');
});

test('#331 CLI: HM_ICONS=ascii and saved `icons: ascii` are explicit ASCII requests too', async (t) => {
  const sandbox = createSandbox();
  t.after(() => sandbox.cleanup());

  for (const args of [['--help'], ['status'], ['discover'], ['help', 'doctor']]) {
    const label = `HM_ICONS=ascii hm ${args.join(' ')} --no-color`;
    const result = await sandbox.runInProcess([...args, '--no-color'], { HM_ICONS: 'ascii' });
    assertRan(result, label);
    assertStrictAscii(result.stdout + result.stderr, label);
  }

  const saved = await sandbox.runInProcess(['config', 'icons', 'ascii', '--no-color']);
  assertRan(saved, 'hm config icons ascii');
  for (const args of [['--help'], ['config'], ['ecosystem']]) {
    const label = `(icons: ascii) hm ${args.join(' ')} --no-color`;
    const result = await sandbox.runInProcess([...args, '--no-color']);
    assertRan(result, label);
    assertStrictAscii(result.stdout + result.stderr, label);
  }
});

test('#331 CLI: Unicode glyphs are preserved when ASCII mode is not requested', async (t) => {
  const sandbox = createSandbox();
  t.after(() => sandbox.cleanup());

  // Each command below leaked this glyph under --ascii before the fix, so the same glyph
  // must still be present by default: this proves the ASCII assertions are not vacuous.
  const expectations = [
    [['--help'], '\u2014'],
    [['help', 'doctor'], '\u2014'],
    [['config'], '\u00b7'],
    [['discover'], '\u00b7'],
    [['ecosystem'], '\u00b7'],
    [['doctor', '--report'], '\u2014'],
  ];
  for (const [args, glyph] of expectations) {
    const label = `hm ${args.join(' ')} --no-color`;
    const plain = await sandbox.runInProcess([...args, '--no-color']);
    assertRan(plain, label);
    assert.ok(plain.stdout.includes(glyph), `${label} must keep its Unicode glyph when --ascii is not set`);

    const unicode = await sandbox.runInProcess([...args, '--unicode', '--no-color']);
    assertRan(unicode, `${label} --unicode`);
    assert.ok(unicode.stdout.includes(glyph), `${label} --unicode must keep its Unicode glyph`);

    const ascii = await sandbox.runInProcess([...args, '--ascii', '--no-color']);
    assertRan(ascii, `${label} --ascii`);
    assert.equal(ascii.status, plain.status, `${label}: --ascii must not change the exit code`);
    assert.equal(
      ascii.stdout.split('\n').length,
      plain.stdout.split('\n').length,
      `${label}: --ascii must not add or drop output lines`
    );
  }
});

test('#331 CLI: --ascii --json keeps machine-readable data verbatim and parseable', async (t) => {
  const sandbox = createSandbox();
  t.after(() => sandbox.cleanup());

  for (const args of [['status'], ['doctor'], ['config']]) {
    const label = `hm ${args.join(' ')} --ascii --json`;
    const withAscii = await sandbox.runInProcess([...args, '--ascii', '--json']);
    assertRan(withAscii, label);
    assert.doesNotThrow(() => JSON.parse(withAscii.stdout), `${label} must emit valid JSON`);
  }

  // Finding messages are data: the JSON payload is identical with and without --ascii.
  const plainJson = JSON.parse((await sandbox.runInProcess(['doctor', '--project', '--json'])).stdout);
  const asciiJson = JSON.parse((await sandbox.runInProcess(['doctor', '--project', '--ascii', '--json'])).stdout);
  const stripVolatile = (value) =>
    JSON.parse(
      JSON.stringify(value, (key, v) => (/(At|Ms|duration|timestamp|generated)$/i.test(key) ? undefined : v))
    );
  assert.deepEqual(stripVolatile(asciiJson), stripVolatile(plainJson));
});

// ── Codex pre-commit review follow-ups ───────────────────────────────────────

function remoteWatchEvents() {
  return [
    { type: 'toast', message: '\u201cquoted\u201d \u2014 it\u2019s done\u2026' },
    { type: 'state', activeTab: 'harnesses \u00b7 5', arch: 'arm64\u2260x64' },
  ];
}

async function withEventServer(events, fn) {
  const requests = [];
  const server = http.createServer((req, res) => {
    requests.push({ url: req.url, authorization: req.headers.authorization });
    res.writeHead(200, { 'Content-Type': 'application/x-ndjson; charset=utf-8' });
    res.end(events.map((ev) => `${JSON.stringify(ev)}\n`).join(''));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    return await fn(`http://127.0.0.1:${server.address().port}`, requests);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

test('#331 CLI: `remote watch` / `ctl watch` JSONL is never ASCII-folded', async (t) => {
  const sandbox = createSandbox();
  t.after(() => sandbox.cleanup());
  const events = remoteWatchEvents();

  await withEventServer(events, async (url, requests) => {
    const cases = [
      { args: ['remote', '--url', url, 'watch', '--no-color'], env: { HM_ICONS: 'ascii' } },
      { args: ['ctl', '--url', url, 'watch', '--no-color'], env: { HM_ICONS: 'ascii' } },
      { args: ['remote', '--url', url, 'watch', '--ascii', '--no-color'], env: {} },
      { args: ['ctl', '--ascii', '--url', url, 'WATCH'], env: {} },
    ];
    for (const { args, env } of cases) {
      const label = `${env.HM_ICONS ? 'HM_ICONS=ascii ' : ''}hm ${args.join(' ').replace(url, '<url>')}`;
      const result = await sandbox.runAsync(args, { ...env, HM_REMOTE_TOKEN: 'test-token' });
      assertRan(result, label);
      const lines = result.stdout.split('\n').filter(Boolean);
      assert.equal(lines.length, events.length, `${label} must print one JSONL line per event:\n${result.stdout}`);
      const parsed = lines.map((line, i) => {
        try {
          return JSON.parse(line);
        } catch (err) {
          assert.fail(`${label} line ${i + 1} is not valid JSON (${err.message}): ${line}`);
        }
      });
      assert.deepEqual(parsed, events, `${label} must keep event data verbatim`);
    }
    assert.equal(requests.length, cases.length);
    assert.ok(requests.every((r) => r.url === '/api/v1/events' && r.authorization === 'Bearer test-token'));
  });

  // Human-readable `remote` output and `watch` help are still folded.
  const help = await sandbox.runInProcess(['remote', 'watch', '--help', '--ascii', '--no-color']);
  assertRan(help, 'hm remote watch --help --ascii');
  assertStrictAscii(help.stdout + help.stderr, 'hm remote watch --help --ascii');
});

test('#331 writePagedOutput folds text before it reaches the pager child stdin', async () => {
  const { writePagedOutput } = await import('../../src/cli/shared.js');
  const { EventEmitter } = await import('node:events');
  const text = `${Array.from({ length: 60 }, (_, i) => `row ${i} \u2014 a \u00b7 b\u2026`).join('\n')}\n`;

  const page = async () => {
    let piped = null;
    const direct = [];
    const spawnFn = () => {
      const child = new EventEmitter();
      child.pid = 0;
      child.kill = () => true;
      child.stdin = new EventEmitter();
      child.stdin.end = (chunk) => {
        piped = chunk;
        setImmediate(() => {
          child.emit('exit', 0, null);
          child.emit('close', 0, null);
        });
      };
      setImmediate(() => child.emit('spawn'));
      return child;
    };
    const res = await writePagedOutput(
      text,
      { flags: new Set() },
      {
        env: { TERM: 'xterm-256color' },
        stdout: { isTTY: true, rows: 24, columns: 80, write: (chunk) => direct.push(chunk) },
        cwd: REPO_ROOT,
        repoRoot: REPO_ROOT,
        resolvePagerFn: () => ({ command: '/usr/bin/less', args: ['-FIRX'] }),
        spawnFn,
      }
    );
    return { res, piped, direct };
  };

  const previousAscii = isAsciiMode();
  try {
    setAsciiMode(true);
    const ascii = await page();
    assert.equal(ascii.res.paged, true, 'the fake pager must be used');
    assert.deepEqual(ascii.direct, [], 'paged text must not also be written to stdout');
    assert.equal(ascii.piped, asciiFold(text));
    assertStrictAscii(ascii.piped, 'pager stdin in ASCII mode');

    setAsciiMode(false);
    const unicode = await page();
    assert.equal(unicode.res.paged, true);
    assert.equal(unicode.piped, text, 'pager input is untouched when ASCII mode is off');
  } finally {
    setAsciiMode(previousAscii);
  }
});

test('#331 setAsciiLiterals keeps registered literal paths verbatim while chrome is folded', () => {
  withAsciiState(() => {
    const dir = '/home/Ren\u00e9e/notes \u2014 work/.config';
    try {
      assert.equal(asciiFold(`File: ${dir}/config.json \u2014 ok`), `File: ${dir.replace('\u2014', '--')}/config.json -- ok`);
      assert.equal(setAsciiLiterals([dir, '/plain/ascii', '', null, undefined, dir]), 1);
      assert.equal(asciiFold(`File: ${dir}/config.json \u2014 ok`), `File: ${dir}/config.json -- ok`);
      assert.equal(asciiFold(`${dir} \u00b7 ${dir}\u2026`), `${dir} | ${dir}...`);
      setAsciiMode(true);
      // asciiSafe() output is folded again by the stdout filter, so it carries zero-width markers.
      assert.equal(stripAnsi(asciiSafe(`\u25b8 ${dir}`)), `> ${dir}`);
      assert.equal(asciiFold(asciiSafe(`\u25b8 ${dir}`)), `> ${dir}`);
      // Regex metacharacters in a path are matched literally.
      setAsciiLiterals(['C:\\Users\\a\u2014b (x)[1]+$']);
      assert.equal(asciiFold('C:\\Users\\a\u2014b (x)[1]+$ \u2014'), 'C:\\Users\\a\u2014b (x)[1]+$ --');
    } finally {
      assert.equal(setAsciiLiterals([]), 0);
    }
    assert.equal(asciiFold(dir), dir.replace('\u2014', '--'));
  });
});

test('#331 CLI: `config --ascii` prints a Unicode HM_CONFIG_DIR verbatim and folds only UI glyphs', async (t) => {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-331-Ren\u00e9e \u2014 dir-'));
  const sandbox = createSandbox(parent);
  t.after(() => rmTemp(parent));

  const label = 'hm config --ascii --no-color (Unicode HM_CONFIG_DIR)';
  const result = await sandbox.runInProcess(['config', '--ascii', '--no-color'], { COLUMNS: '400' });
  assertRan(result, label, { marker: 'Harness Manager Config' });
  assert.ok(
    result.stdout.includes(path.join(sandbox.configDir, 'config.json')),
    `${label} must print the real config path, not a folded one:\n${result.stdout}`
  );
  assert.equal(result.stdout.includes(sandbox.configDir.replace('\u2014', '--')), false, `${label} folded the path`);
  // Outside the literal path, the output is still pure ASCII.
  assertStrictAscii(result.stdout + result.stderr, label, [sandbox.configDir, sandbox.tmp, parent]);
  assert.equal(result.stdout.includes('\u00b7'), false);
});

// ── Codex review round 2 ─────────────────────────────────────────────────────

/** Fold `text` the way the installed stdout filter does. */
function throughFilter(text) {
  const chunks = [];
  const stream = { write: (chunk) => chunks.push(chunk) };
  installAsciiOutputFilter([stream]);
  stream.write(text);
  return chunks.join('');
}

test('#331 asciiVerbatim protects marked glyphs through layout, truncation, and the output filter', () => {
  withAsciiState(() => {
    const cmd = "claude --resume 'owner’s-notes'";
    assert.equal(asciiVerbatim(cmd), cmd, 'no-op outside ASCII text mode');

    setIconMode('ascii');
    setAsciiMode(true);
    const marked = asciiVerbatim(cmd);
    assert.equal(visibleLength(marked), cmd.length, 'markers are zero-width');
    assert.equal(asciiVerbatim(marked), marked, 'marking is idempotent');
    assert.equal(asciiSafe(marked), marked, 'layout folding keeps marked glyphs');
    assert.equal(asciiFold(marked), cmd);
    assert.equal(throughFilter(`▸ ${marked} — ok\n`), `> ${cmd} -- ok\n`, 'chrome around the span is still folded');
    assert.equal(throughFilter(asciiSafe(`${marked}—${marked}`)), `${cmd}--${cmd}`, 'adjacent spans stay protected');
    // A span cut by truncation stays protected, and a marker that lost its glyph leaves no residue.
    assert.equal(throughFilter(padCell(asciiVerbatim('a—b—c—d'), 6)), 'a—b...');
    assert.equal(throughFilter(truncateVisible(asciiVerbatim('ab\u2014\u2014xy'), 5)), 'ab...');
    assert.equal(asciiFold('x\x1b[9999m'), 'x');
  });
});

test('#331 padCell does not re-fold a protected literal path after truncation', () => {
  withAsciiState(() => {
    const literal = '/a—bcdefgh';
    try {
      setIconMode('ascii');
      setAsciiMode(true);
      setAsciiLiterals([literal]);
      const cell = padCell(literal, 7);
      assert.equal(visibleLength(cell), 7);
      assert.equal(throughFilter(cell), '/a—b...', 'the truncated literal keeps its real character and its width');

      const row = throughFilter(formatTableRow([literal, 'next', 'a — b'], [7, 6, 8], 2, 2));
      assert.equal(row, '  /a—b...  next    a -- b');
      assert.equal(row.indexOf('next'), 2 + 7 + 2, 'the next column must not shift');
      // The untruncated literal is unchanged.
      assert.equal(throughFilter(padCell(literal, 12)), `${literal}  `);
      assert.equal(throughFilter(padCell(asciiSafe(cell), 7)), '/a\u2014b...', 'a second layout pass folds nothing more');
    } finally {
      setAsciiLiterals([]);
    }
  });
});

test('#331 unified diff keeps file content verbatim in ASCII mode and folds only chrome', async () => {
  const { computeLineDiff, renderUnifiedDiff } = await import('../../src/diff.js');
  withAsciiState(() => {
    setIconMode('ascii');
    setAsciiMode(true);
    const diff = computeLineDiff('keep … same\nold a—b\n', 'keep … same\nnew a—b ≥ c\n');
    for (const opts of [{ changesOnly: true }, {}]) {
      const lines = renderUnifiedDiff(diff, { leftLabel: 'snapshot — x', rightLabel: 'live', ...opts }).map((l) =>
        stripAnsiAll(throughFilter(l))
      );
      assert.ok(lines.includes('--- snapshot -- x'), `heading is folded: ${JSON.stringify(lines)}`);
      assert.ok(lines.includes('-old a—b'), `deleted content is verbatim: ${JSON.stringify(lines)}`);
      assert.ok(lines.includes('+new a—b ≥ c'), `inserted content is verbatim: ${JSON.stringify(lines)}`);
      assert.ok(lines.includes(' keep … same'), `context content is verbatim: ${JSON.stringify(lines)}`);
    }
    const capped = renderUnifiedDiff(diff, { changesOnly: true, width: 7 }).map((l) => stripAnsiAll(throughFilter(l)));
    assert.ok(capped.includes('-old...'), `capped content is not folded: ${JSON.stringify(capped)}`);
    assert.ok(capped.every((l) => l.length <= 7), JSON.stringify(capped));
  });
});

function stripAnsiAll(text) {
  return stripAnsi(text).replace(/\x1b\[[0-9;]*m/g, '');
}

test('#1313 clean CLI sandbox suppresses the detached worker even without CI', (t) => {
  const sandbox = createSandbox();
  t.after(() => sandbox.cleanup());
  // Observe the spawn attempt synchronously, without ever starting a worker that could race cleanup.
  const probe = `
    import childProcess from 'node:child_process';
    import { syncBuiltinESMExports } from 'node:module';
    const spawn = childProcess.spawn;
    childProcess.spawn = (file, args, options) => {
      if (options?.detached && args?.includes('backup') && args.includes('auto')) {
        process.stderr.write('unexpected-backup-worker');
        throw new Error('worker intercepted');
      }
      return spawn(file, args, options);
    };
    syncBuiltinESMExports();
  `;
  const run = (env) => sandbox.run(['status', '--json'], env, {
    imports: ['data:text/javascript,' + encodeURIComponent(probe)],
  });
  const normal = run({});
  assert.equal(normal.status, 0, normal.stderr);
  assert.doesNotMatch(normal.stderr, /unexpected-backup-worker/);

  // Positive control: the same command must reach the spawn probe without the sandbox opt-out.
  const enabled = run({ HM_NO_AUTO_BACKUP: undefined });
  assert.equal(enabled.status, 0, enabled.stderr);
  assert.match(enabled.stderr, /unexpected-backup-worker/);
});

test('#331 CLI: `sessions --ascii` prints shell-quoted resume commands verbatim', { skip: process.platform === 'win32' }, async (t) => {
  const { formatManualResumeCommand } = await import('../../src/sessions.js');
  const sandbox = createSandbox();
  t.after(() => sandbox.cleanup());
  const projectDir = path.join(sandbox.tmp, 'home', '.claude', 'projects', 'demo');
  fs.mkdirSync(projectDir, { recursive: true });
  fs.writeFileSync(path.join(projectDir, 'owner’s-notes.jsonl'), '{"type":"summary","summary":"Notes — demo"}\n', 'utf8');
  const expected = formatManualResumeCommand('claude', ['--resume', 'owner’s-notes']);
  assert.ok(expected.includes("'owner’s-notes'"), expected);

  // Wide: the command fits the table cell. Narrow: the full command moves to its own line.
  for (const columns of ['200', '60']) {
    const label = `hm sessions --ascii --no-color (COLUMNS=${columns})`;
    const result = sandbox.run(['sessions', '--ascii', '--no-color'], { COLUMNS: columns });
    assertRan(result, label, { marker: 'RESUME COMMAND' });
    assert.ok(result.stdout.includes(expected), `${label} must print the quoted command verbatim:\n${result.stdout}`);
    assert.equal(result.stdout.includes("owner's-notes"), false, `${label} broke the shell quoting`);
    assertStrictAscii(result.stdout.split(expected).join('<resume>') + result.stderr, label);
  }
});

test('#331 CLI: `bug-report --save <path> --ascii` confirms the full resolved save path', async (t) => {
  const sandbox = createSandbox();
  t.after(() => sandbox.cleanup());
  const saveDir = path.join(fs.realpathSync(sandbox.tmp), 'work', 'out — dir');
  fs.mkdirSync(saveDir, { recursive: true });
  const savePath = path.join(saveDir, 'report….md');

  const label = 'hm bug-report --save --ascii --no-color';
  const result = await sandbox.runInProcess(
    ['bug-report', '--no-diagnostics', '--save', path.join('out — dir', 'report….md'), '--ascii', '--no-color'],
    { COLUMNS: '400' }
  );
  assertRan(result, label, { marker: 'Redacted Bug Report Preview' });
  assert.ok(fs.existsSync(savePath), 'the report is written to the Unicode path');
  assert.ok(
    result.stdout.includes(`Saved redacted report to: ${savePath}`),
    `${label} must print the real save path:\n${result.stdout}`
  );
  assertStrictAscii(result.stdout.split(savePath).join('<save-path>') + result.stderr, label);
});

test('#331 CLI: `remote spawn --foreground --ascii` headless TUI is not ASCII text-folded', (t) => {
  const sandbox = createSandbox();
  const spawned = sandbox.run(['remote', 'spawn', '--ascii', '--skip-refresh', '--json']);
  assertRan(spawned, 'hm remote spawn --ascii --json');
  // The background session is `hm remote spawn --foreground --ascii`.
  const pid = String(JSON.parse(spawned.stdout).session.pid);
  t.after(async () => {
    const isExited = () => {
      try {
        process.kill(Number(pid), 0);
        return false;
      } catch {
        // errno ESRCH means process has exited
        return true;
      }
    };
    sandbox.run(['remote', '--pid', pid, 'quit']);
    await waitForCondition(isExited, { intervalMs: 15, timeoutMs: 3000, throwOnTimeout: false });
    if (!isExited()) {
      try {
        process.kill(Number(pid), 'SIGTERM');
        await waitForCondition(isExited, { intervalMs: 15, timeoutMs: 3000, throwOnTimeout: false });
      } catch {
        // already exited before kill
      }
    }
    sandbox.cleanup();
  });

  const typed = 'a—b≥c';
  assertRan(sandbox.run(['remote', '--pid', pid, 'key', '/']), 'hm remote key /');
  assertRan(sandbox.run(['remote', '--pid', pid, 'type', typed]), 'hm remote type');
  const state = sandbox.run(['remote', '--pid', pid, 'state', '--json']);
  assertRan(state, 'hm remote state --json');
  assert.ok(state.stdout.includes(`"filter": "${typed}"`), `filter buffer must hold the typed text:\n${state.stdout}`);
  const screen = sandbox.run(['remote', '--pid', pid, 'screen', '--json']);
  assertRan(screen, 'hm remote screen --json');
  const text = JSON.parse(screen.stdout).text;
  assert.ok(text.includes(`Filter: /${typed}`), `the TUI must render the input buffer as typed, like the local TUI:\n${text}`);
  assert.equal(text.includes('a--b>=c'), false, 'CLI text folding leaked into the headless TUI');

  // Codex R3: text and ANSI captures are cell-accurate too; the client must not fold them.
  const plainText = text.replace(/\r\n?/g, '\n');
  for (const mode of [[], ['--ansi']]) {
    const label = `hm remote screen ${[...mode, '--ascii', '--no-color'].join(' ')}`;
    const shot = sandbox.run(['remote', '--pid', pid, 'screen', ...mode, '--ascii', '--no-color']);
    assertRan(shot, label);
    const shown = stripAnsiAll(shot.stdout);
    assert.ok(shown.includes(`Filter: /${typed}`), `${label} must print the captured screen verbatim:\n${shown}`);
    assert.equal(shown.includes('a--b>=c'), false, `${label} folded the captured screen`);
    if (mode.length === 0) assert.equal(shown, `${plainText}\n`, `${label} must match the JSON capture cell for cell`);
  }

  // Codex R5: the text response of `remote action` embeds serialized JSON; folding it changes the data.
  const actionJson = sandbox.run(['remote', '--pid', pid, 'action', 'search', typed, '--json']);
  assertRan(actionJson, 'hm remote action --json');
  const actionText = sandbox.run(['remote', '--pid', pid, 'action', 'search', typed, '--ascii', '--no-color']);
  assertRan(actionText, 'hm remote action --ascii', { marker: 'Executed action "search": ' });
  const serialized = actionText.stdout.trim().slice('Executed action "search": '.length);
  assert.ok(serialized.includes(typed), `the action response must hold the typed value:\n${actionText.stdout}`);
  assert.deepEqual(JSON.parse(serialized), JSON.parse(actionJson.stdout), 'the serialized response is printed character for character');
  assert.equal(actionText.stdout.includes('\x1b[9999m'), false);

  // Codex R6: the save confirmation names the file that was written.
  const saved = sandbox.run(['remote', '--pid', pid, 'diagnostics', '--save', 'report—old.md', '--ascii', '--no-color']);
  assertRan(saved, 'hm remote diagnostics --save --ascii', { marker: 'Saved remote diagnostics to' });
  const savedLine = saved.stdout.split('\n').find((l) => l.includes('Saved remote diagnostics to')) || '';
  assert.ok(savedLine.includes('report—old.md'), `the save path is verbatim:\n${savedLine}`);
  assert.equal(savedLine.includes('report--old.md'), false, `the save path was folded:\n${savedLine}`);
});

// ── Codex review round 3 ─────────────────────────────────────────────────────

/** Active install: a git-checkout shim. Shadowed install: a fake global npm prefix in `tools—old`. */
function createShadowedInstall(sandbox) {
  const activeDir = path.join(sandbox.tmp, 'new');
  const prefix = path.join(sandbox.tmp, 'tools—old');
  const pkgDir = path.join(prefix, 'lib', 'node_modules', 'harness-mgr');
  fs.mkdirSync(activeDir, { recursive: true });
  fs.mkdirSync(path.join(prefix, 'bin'), { recursive: true });
  fs.mkdirSync(path.join(pkgDir, 'bin'), { recursive: true });
  fs.writeFileSync(path.join(activeDir, 'hm'), `#!/bin/sh\nexec node "${BIN_PATH}" "$@"\n`, { mode: 0o755 });
  fs.copyFileSync(path.join(REPO_ROOT, 'package.json'), path.join(pkgDir, 'package.json'));
  fs.writeFileSync(path.join(pkgDir, 'bin', 'hm.js'), '#!/usr/bin/env node\n', { mode: 0o755 });
  fs.symlinkSync('../lib/node_modules/harness-mgr/bin/hm.js', path.join(prefix, 'bin', 'hm'));
  const shadowBin = path.join(prefix, 'bin');
  const PATH = [activeDir, shadowBin, '/usr/bin', '/bin'].join(path.delimiter);
  return { PATH, shadowBin };
}

test('#331 CLI: `doctor --ascii` prints hm cleanup commands and install paths verbatim', { skip: process.platform === 'win32' }, async (t) => {
  const sandbox = createSandbox();
  t.after(() => sandbox.cleanup());
  const { PATH, shadowBin } = createShadowedInstall(sandbox);

  // Wide: the command shares the label line. Narrow: it moves to its own line and paths wrap.
  for (const columns of ['400', '60']) {
    const label = `hm doctor --ascii --no-color (COLUMNS=${columns})`;
    const result = await sandbox.runInProcess(['doctor', '--ascii', '--no-color'], { PATH, COLUMNS: columns });
    assert.equal(result.signal, null, label);
    const out = result.stdout;
    const commands = out.split('\n').filter((line) => /export PATH=|npm uninstall/.test(line));
    assert.ok(commands.length >= 2, `${label} must print the cleanup commands:\n${out}\n${result.stderr}`);
    assert.ok(
      commands.some((line) => line.includes(`export PATH='${shadowBin}':"$PATH"`)),
      `${label} must print the PATH command verbatim:\n${commands.join('\n')}`
    );
    for (const line of commands) {
      assert.ok(line.includes('tools—old'), `${label} must keep the real directory name: ${line}`);
    }
    assert.equal(out.includes('tools--old'), false, `${label} folded a path to a directory that does not exist:\n${out}`);
    const unwrapped = out.replace(/\n[ \t]*/g, '');
    assert.ok(unwrapped.includes(path.join(shadowBin, 'hm')), `${label} must show the shadowed install path verbatim:\n${out}`);
    assertStrictAscii(unwrapped.split('tools—old').join('tools-old') + result.stderr, label);
  }
});

test('#331 CLI: `config purge --ascii` shows the exact resolved target directories', { skip: process.platform === 'win32' }, async (t) => {
  const sandbox = createSandbox();
  t.after(() => sandbox.cleanup());
  // No HM_CONFIG_DIR / HM_CACHE_DIR: targets resolve from XDG_* and are not startup literals.
  const xdgConfig = path.join(sandbox.tmp, 'settings—old');
  const xdgCache = path.join(sandbox.tmp, 'cache…old');
  const configDir = path.join(xdgConfig, 'harness-mgr');
  const cacheDir = path.join(xdgCache, 'harness-mgr');
  fs.mkdirSync(configDir, { recursive: true });
  fs.mkdirSync(cacheDir, { recursive: true });
  fs.writeFileSync(path.join(configDir, 'config.json'), JSON.stringify({ detectDesktopApps: false }), 'utf8');
  fs.writeFileSync(path.join(cacheDir, 'version-cache.json'), '{}', 'utf8');
  const env = { HM_CONFIG_DIR: undefined, HM_CACHE_DIR: undefined, XDG_CONFIG_HOME: xdgConfig, XDG_CACHE_HOME: xdgCache };
  const scrub = (text) => text.split('settings—old').join('settings-old').split('cache…old').join('cache-old');

  // Interactive confirmation: a preload marks the piped stdio as a terminal; the answer is "n".
  const ttyStub = path.join(sandbox.tmp, 'tty-stub.mjs');
  fs.writeFileSync(
    ttyStub,
    "for (const s of [process.stdin, process.stdout, process.stderr]) Object.defineProperty(s, 'isTTY', { value: true, configurable: true });\n",
    'utf8'
  );
  const confirmLabel = 'hm config purge --ascii --no-color (answer: n)';
  const prompt = sandbox.run(['config', 'purge', '--ascii', '--no-color'], env, {
    imports: [pathToFileURL(ttyStub).href],
    input: 'n\n',
  });
  assertRan(prompt, confirmLabel, { marker: 'Cancelled.' });
  const listed = prompt.stderr.split('\n').map((line) => line.trim());
  assert.ok(listed.includes(configDir), `${confirmLabel} must list the exact config target:\n${prompt.stderr}`);
  assert.ok(listed.includes(cacheDir), `${confirmLabel} must list the exact cache target:\n${prompt.stderr}`);
  assert.equal(/settings--old|cache\.\.\.old/.test(prompt.stderr), false, `${confirmLabel} folded a target path:\n${prompt.stderr}`);
  assert.ok(fs.existsSync(path.join(configDir, 'config.json')), 'a declined purge removes nothing');
  // readline moves the cursor on a terminal (`ESC[1G`, `ESC[0J`); those codes are not glyphs.
  assertStrictAscii(scrub(prompt.stdout + prompt.stderr).replace(/\x1b\[[0-9;]*[A-Za-z]/g, ''), confirmLabel);

  const purgeLabel = 'hm config purge --yes --ascii --no-color';
  const purged = await sandbox.runInProcess(['config', 'purge', '--yes', '--ascii', '--no-color'], env);
  assertRan(purged, purgeLabel, { marker: `Removed ${path.join(configDir, 'config.json')}` });
  assert.ok(purged.stdout.includes(`Removed ${path.join(cacheDir, 'version-cache.json')}`), purged.stdout);
  assert.equal(fs.existsSync(path.join(configDir, 'config.json')), false);
  assertStrictAscii(scrub(purged.stdout + purged.stderr), purgeLabel);
});

test('#331 buildRedactedUnifiedDiff keeps Doctor fix preview content verbatim after stripAnsi()', async () => {
  const { buildRedactedUnifiedDiff } = await import('../../src/doctor-fixers.js');
  withAsciiState(() => {
    const before = 'title = "keep … same"\nname = "a—b"\n';
    const after = 'title = "keep … same"\nname = "a--b ≥ c"\n';
    const plain = buildRedactedUnifiedDiff(before, after, { filePath: '/x/conf—ig.toml' });
    assert.equal(plain.diffText.includes('\x1b'), false, 'no markers outside ASCII text mode');

    setIconMode('ascii');
    setAsciiMode(true);
    const diff = buildRedactedUnifiedDiff(before, after, { filePath: '/x/conf—ig.toml' });
    assert.deepEqual(diff.diffLines.map((l) => stripAnsiAll(l)), plain.diffLines, 'markers are the only difference');
    const printed = diff.diffLines.map((l) => throughFilter(l));
    assert.deepEqual(printed, plain.diffLines, 'the output filter prints every preview line verbatim');
    assert.ok(printed.includes('-name = "a—b"'), JSON.stringify(printed));
    assert.ok(printed.includes('+name = "a--b ≥ c"'), JSON.stringify(printed));
    assert.equal(throughFilter(diff.diffText), plain.diffText);
    // The CLI preview wraps each line (`preserveWhitespace`): the content stays verbatim there too.
    const wrapped = wrapIndentedText(asciiVerbatim('-name = "a—b"'), 80, { indent: 6, preserveWhitespace: true });
    assert.deepEqual(wrapped.map((l) => throughFilter(l)), ['      -name = "a—b"']);
  });
});

test('#331 wrapText and wrapIndentedText never split a verbatim marker across lines', () => {
  withAsciiState(() => {
    const literal = '/user’s-directory/a—b…c';
    const markRe = /\x1b\[9999m/g;
    // Every line holds whole markers only, each directly before the glyph it protects.
    const assertWholeMarkers = (lines, label) => {
      for (const line of lines) {
        const rest = line.replace(markRe, '');
        assert.equal(/\x1b|\[9999m|9999/.test(rest), false, `${label}: marker residue in ${JSON.stringify(line)}`);
        assert.equal(/\x1b\[9999m(?![^\x00-\x7f])/.test(line), false, `${label}: marker lost its glyph in ${JSON.stringify(line)}`);
      }
    };
    try {
      setIconMode('ascii');
      setAsciiMode(true);
      setAsciiLiterals([literal, '/user’s-directory']);
      for (const width of [4, 5, 6, 7, 8, 9, 12]) {
        const label = `wrapText width ${width}`;
        const lines = wrapText(literal, width);
        assertWholeMarkers(lines, label);
        const shown = lines.map((l) => throughFilter(l));
        if (width > 4) assert.equal(shown.join(''), literal, `${label} must keep the literal verbatim`);
        assert.ok(shown.every((l) => l.length <= width), `${label}: ${JSON.stringify(shown)}`);
      }
      assert.deepEqual(wrapText('/user’s-directory', 8).map((l) => throughFilter(l)), ['/user’s-', 'director', 'y']);

      for (const preserveWhitespace of [true, false]) {
        for (const width of [8, 10, 14]) {
          const label = `wrapIndentedText width ${width} preserveWhitespace=${preserveWhitespace}`;
          for (const input of [literal, asciiVerbatim('/tmp/o’s—x…y/z')]) {
            const lines = wrapIndentedText(input, width, { indent: 0, continuationIndent: 2, preserveWhitespace });
            assertWholeMarkers(lines, label);
            const shown = lines.map((l) => throughFilter(l));
            assert.equal(shown.map((l) => l.trim()).join(''), stripAnsiAll(input), `${label} must keep the text verbatim`);
            assert.ok(shown.every((l) => l.length <= width), `${label}: ${JSON.stringify(shown)}`);
          }
        }
      }
      // Unmarked prose in the same helpers is still folded.
      assert.deepEqual(wrapText('a — b … c', 20).map((l) => throughFilter(l)), ['a -- b ... c']);
    } finally {
      setAsciiLiterals([]);
    }
  });
});

// ── Codex review round 4 ─────────────────────────────────────────────────────

test('#331 CLI: `doctor --report --ascii` prints cleanup commands verbatim in the Markdown report', { skip: process.platform === 'win32' }, async (t) => {
  const sandbox = createSandbox();
  t.after(() => sandbox.cleanup());
  const { PATH, shadowBin } = createShadowedInstall(sandbox);
  const label = 'hm doctor --report --ascii --no-color';
  const result = await sandbox.runInProcess(['doctor', '--report', '--ascii', '--no-color'], { PATH, COLUMNS: '400' });
  assert.equal(result.signal, null, label);
  const out = result.stdout;
  const commands = out.split('\n').filter((line) => /export PATH=|npm uninstall/.test(line));
  assert.ok(commands.length >= 2, `${label} must list the cleanup commands:\n${out}\n${result.stderr}`);
  assert.ok(
    commands.some((line) => line.includes(`export PATH='${shadowBin}':"$PATH"`)),
    `${label} must print the PATH command verbatim:\n${commands.join('\n')}`
  );
  for (const line of commands) {
    assert.ok(line.includes('tools—old'), `${label} must keep the real directory name: ${line}`);
  }
  assert.equal(out.includes('tools--old'), false, `${label} folded a path to a directory that does not exist:\n${out}`);
  assert.equal(out.includes('\x1b[9999m'), false, `${label} leaked a verbatim marker`);
  assertStrictAscii(out.split('tools—old').join('tools-old') + result.stderr, label);
});

test('#331 CLI: `backup restore --ascii` names the real restore target in dry-run output and the confirmation gate', async (t) => {
  const sandbox = createSandbox();
  t.after(() => sandbox.cleanup());
  const commandsDir = path.join(sandbox.tmp, 'home', '.claude', 'commands');
  const target = path.join(commandsDir, 'review—old.md');
  fs.mkdirSync(commandsDir, { recursive: true });
  fs.writeFileSync(target, 'hi\n', 'utf8');
  const env = { HM_BACKUP_DIR: path.join(sandbox.tmp, 'backups') };

  assertRan(await sandbox.runInProcess(['backup', 'create', '--no-color'], env), 'hm backup create');
  const list = JSON.parse((await sandbox.runInProcess(['backup', 'list', '--json'], env)).stdout);
  const id = (Array.isArray(list) ? list : list.snapshots)[0].id;

  const dryLabel = 'hm backup restore --dry-run --ascii';
  const dry = await sandbox.runInProcess(['backup', 'restore', id, '--dry-run', '--ascii', '--no-color'], env);
  assertRan(dry, dryLabel, { marker: 'Dry run -- would restore' });
  assert.ok(dry.stdout.includes('review—old.md'), `${dryLabel} must list the real path:\n${dry.stdout}`);
  assert.equal(dry.stdout.includes('review--old.md'), false, `${dryLabel} folded the restore target:\n${dry.stdout}`);

  // No TTY: the confirmation gate reports the same target scope that the prompt shows.
  const gateLabel = 'hm backup restore <id> <path> --ascii';
  const gate = await sandbox.runInProcess(['backup', 'restore', id, target, '--ascii', '--no-color'], env);
  assert.equal(gate.status, 2, `${gateLabel}\n${gate.stderr}`);
  assert.ok(gate.stderr.includes('review—old.md'), `${gateLabel} must name the real target:\n${gate.stderr}`);
  assert.equal(gate.stderr.includes('review--old.md'), false, `${gateLabel} folded the restore target:\n${gate.stderr}`);
  assert.equal((dry.stdout + gate.stderr).includes('\x1b[9999m'), false, 'verbatim markers must not reach the terminal');
  assert.equal(fs.readFileSync(target, 'utf8'), 'hi\n');
});

test('#331 CLI: `config --ascii` prints an XDG_CONFIG_HOME config path and themesDir verbatim', { skip: process.platform === 'win32' }, async (t) => {
  const sandbox = createSandbox();
  t.after(() => sandbox.cleanup());
  const xdg = path.join(sandbox.tmp, 'settings—old');
  fs.mkdirSync(xdg, { recursive: true });
  const label = 'hm config --ascii --no-color (XDG_CONFIG_HOME, no HM_CONFIG_DIR)';
  const result = await sandbox.runInProcess(['config', '--ascii', '--no-color'], {
    HM_CONFIG_DIR: undefined,
    XDG_CONFIG_HOME: xdg,
    COLUMNS: '400',
  });
  assertRan(result, label, { marker: 'Harness Manager Config' });
  const fileLine = result.stdout.split('\n').find((line) => /^\s*File:/.test(line)) || '';
  const themesLine = result.stdout.split('\n').find((line) => /^\s*themesDir:/.test(line)) || '';
  assert.ok(fileLine.includes(`${xdg}${path.sep}`) && fileLine.trimEnd().endsWith('config.json'), `${label} File line: ${fileLine}`);
  assert.ok(themesLine.includes(`${xdg}${path.sep}`), `${label} themesDir line: ${themesLine}`);
  assert.equal(result.stdout.includes('settings--old'), false, `${label} folded the config path:\n${result.stdout}`);
  assertStrictAscii(result.stdout.split('settings—old').join('settings-old') + result.stderr, label);
});

test('#331 OSC-8 hyperlink destinations and URL labels are never ASCII-folded', () => {
  withAsciiState(() => {
    setAsciiMode(true);
    const url = 'https://example.com/notes/a—b';
    const link = formatOsc8Link(url, url, { enabled: true });
    assert.equal(throughFilter(`URL: ${link} — done`), `URL: \x1b]8;;${url}\x07${url}\x1b]8;;\x07 -- done`);
    // The layout pass (asciiSafe) and the final filter together still keep both copies of the URL.
    assert.equal(throughFilter(asciiSafe(`${link} ·`)), `\x1b]8;;${url}\x07${url}\x1b]8;;\x07 |`);
    // ST-terminated escape, and a prose label: the label is folded, the destination is not.
    assert.equal(asciiFold(`\x1b]8;;${url}\x1b\\Docs — site\x1b]8;;\x1b\\`), `\x1b]8;;${url}\x1b\\Docs -- site\x1b]8;;\x1b\\`);
    assert.equal(throughFilter(formatOsc8Link('Docs — site', url, { enabled: true })), `\x1b]8;;${url}\x07Docs -- site\x1b]8;;\x07`);
    // Links off (piped output): the visible URL is still exact.
    assert.equal(throughFilter(`URL: ${formatOsc8Link(url, url, { enabled: false })} — done`), `URL: ${url} -- done`);
  });
});

test('#331 buildDoctorReport folds table cells before it escapes pipes', async () => {
  const { buildDoctorReport } = await import('../../src/doctor.js');
  const build = () =>
    buildDoctorReport({
      harnesses: [{ id: 'team', name: 'Team·CLI', installed: true, installedVersion: '1.0.0', health: 'ok', source: 'npm', inPath: true }],
      diagnostics: {},
    });
  const cells = (line) => line.replace(/\\\|/g, '').split('|').length;
  withAsciiState(() => {
    setAsciiMode(true);
    const lines = throughFilter(build()).split('\n');
    const header = lines.find((line) => line.startsWith('| Harness |'));
    const row = lines.find((line) => line.includes('Team'));
    assert.ok(row.startsWith('| Team\\|CLI | 1.0.0 |'), `the folded pipe must be escaped: ${row}`);
    assert.equal(cells(row), cells(header), `the row must keep the header's column count: ${row}`);
    assertStrictAscii(row, 'doctor report row');
    setAsciiMode(false);
    assert.ok(build().includes('| Team·CLI | 1.0.0 |'), 'the report is unchanged when ASCII mode is off');
  });
});

test('#331 wrapText never splits a verbatim-marked emoji from its variation selector', () => {
  withAsciiState(() => {
    setAsciiMode(true);
    const text = '123456❤️abcdef';
    for (const width of [7, 8, 9]) {
      const lines = wrapText(asciiVerbatim(text), width);
      const plain = lines.map((line) => line.split('\x1b[9999m').join(''));
      assert.equal(plain.join(''), text, `width ${width}: ${JSON.stringify(lines)}`);
      assert.ok(plain.some((line) => line.includes('❤️')), `width ${width} split the cluster: ${JSON.stringify(plain)}`);
      for (const line of plain) assert.equal(line.startsWith('️'), false, `width ${width}: ${JSON.stringify(plain)}`);
      for (const line of lines) {
        assert.equal(line.endsWith('\x1b[9999m'), false, `width ${width} left a dangling marker: ${JSON.stringify(lines)}`);
      }
      // The output filter removes the markers and keeps every protected glyph.
      assert.equal(lines.map(throughFilter).join(''), text, `width ${width}: ${JSON.stringify(lines)}`);
    }
  });
});

// ── Codex review round 5 ─────────────────────────────────────────────────────

/** Run `fn` in ASCII text mode and return what it printed, folded the way the stdout filter folds it. */
async function captureAsciiConsole(fn) {
  const previousIconMode = getIconMode();
  const previousAscii = isAsciiMode();
  const originalLog = console.log;
  const lines = [];
  setColorEnabled(false);
  setIconMode('ascii');
  setAsciiMode(true);
  console.log = (...args) => lines.push(args.join(' '));
  try {
    await fn();
    return throughFilter(`${lines.join('\n')}\n`);
  } finally {
    console.log = originalLog;
    setColorEnabled(null);
    setAsciiMode(previousAscii);
    setIconMode(previousIconMode);
  }
}

test('#331 `dedupe --ascii` prints install paths and removal commands verbatim', async () => {
  const { cmdDedupe } = await import('../../src/cli/doctor.js');
  const activePath = fileURLToPath(import.meta.url);
  const oldPath = '/tools—old/foo';
  const removeLabel = 'npm uninstall -g --prefix "/tools—old" foo';
  const removed = [];
  const deps = {
    scanner: {
      scanHostHarnesses: async () => ({
        harnesses: [
          {
            id: 'foo',
            name: 'Foo — CLI',
            commands: ['foo'],
            installed: true,
            health: 'ok',
            source: 'git',
            installedVersion: '2.0.0',
            activePath,
            removeAction: { label: 'rm -rf "/new…dir/foo"' },
            duplicates: [{ source: 'npm', version: '1.0.0', path: oldPath, removeAction: { label: removeLabel } }],
          },
        ],
      }),
    },
    updater: {
      formatBytes: (n) => `${n} B`,
      removeInstallAction: async (action) => {
        removed.push(action);
        return { ok: true };
      },
    },
    isInteractive: () => false,
  };
  const check = (out, label) => {
    assert.equal(out.includes('/tools--old'), false, `${label} folded a path or command:\n${out}`);
    assert.equal(out.includes('\x1b[9999m'), false, `${label} leaked a verbatim marker`);
    assertStrictAscii(out.split(removeLabel).join('<rm>').split(oldPath).join('<old>').split('"/new…dir/foo"').join('<new>'), label);
  };

  const dry = await captureAsciiConsole(() => cmdDedupe({ flags: new Set(['--dry-run']), positional: [], dryRun: true }, deps));
  assert.ok(dry.includes('Deduplicate Foo -- CLI'), `chrome is still folded:\n${dry}`);
  assert.ok(dry.includes(`Path:   ${oldPath}`), `duplicate path is verbatim:\n${dry}`);
  assert.ok(dry.includes(`Remove: ${removeLabel}`), `removal command is verbatim:\n${dry}`);
  assert.ok(dry.includes('Remove: rm -rf "/new…dir/foo"'), `active removal command is verbatim:\n${dry}`);
  assert.ok(dry.includes(`Would run: ${removeLabel}`), `dry-run preview is verbatim:\n${dry}`);
  check(dry, 'hm dedupe --dry-run --ascii');

  const previousExitCode = process.exitCode;
  let plan;
  try {
    plan = await captureAsciiConsole(() => cmdDedupe({ flags: new Set(['--yes']), positional: [] }, deps));
  } finally {
    process.exitCode = previousExitCode;
  }
  assert.ok(plan.includes(`(${activePath})`), `the KEEP line names the active path:\n${plan}`);
  assert.ok(plan.includes(`REMOVE: [2] npm -> ${removeLabel}`), `the REMOVE line is verbatim:\n${plan}`);
  check(plan, 'hm dedupe --yes --ascii');
});

test('#331 CLI: `bug-report --ascii` shows the exact draft title and body in the preview and the `--gh` confirmation', async (t) => {
  const sandbox = createSandbox();
  t.after(() => sandbox.cleanup());
  const title = 'Crash in a—b ≥ 2';
  const description = 'Saw “x … y” · twice';
  const args = ['bug-report', '--no-diagnostics', '--title', title, '--description', description, '--ascii', '--no-color'];
  const checkDraft = (out, label) => {
    assert.ok(out.includes(`Title: ${title}`), `${label} must show the exact title:\n${out}`);
    assert.ok(out.includes(description), `${label} must show the exact body:\n${out}`);
    assert.equal(out.includes('a--b'), false, `${label} folded the title:\n${out}`);
    assert.equal(out.includes('\x1b[9999m'), false, `${label} leaked a verbatim marker`);
  };

  const preview = await sandbox.runInProcess(args, { COLUMNS: '400' });
  assertRan(preview, 'hm bug-report --ascii', { marker: 'Harness Manager -- Redacted Bug Report Preview' });
  checkDraft(preview.stdout, 'hm bug-report --ascii');

  // `--gh` asks before it submits: a preload gives the child TTY streams, and stdin answers "n".
  const preload = path.join(sandbox.tmp, 'fake-tty.mjs');
  fs.writeFileSync(
    preload,
    "for (const s of [process.stdin, process.stdout, process.stderr]) Object.defineProperty(s, 'isTTY', { value: true });\n",
    'utf8'
  );
  const gh = spawnSync(process.execPath, ['--import', pathToFileURL(preload).href, BIN_PATH, ...args, '--gh'], {
    cwd: sandbox.tmp,
    env: withNoAutoBackup({
      PATH: process.env.PATH,
      HOME: path.join(sandbox.tmp, 'home'),
      USERPROFILE: path.join(sandbox.tmp, 'home'),
      XDG_CONFIG_HOME: sandbox.tmp,
      HM_CONFIG_DIR: sandbox.configDir,
      HM_NO_AUTO_BACKUP: '1',
      HM_NO_WELCOME: '1',
      TERM: 'xterm-256color',
      ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
    }),
    input: 'n\n',
    encoding: 'utf8',
    timeout: 60_000,
    windowsHide: true,
  });
  assertRan(gh, 'hm bug-report --gh --ascii', { marker: 'GitHub Issue Preview (Redacted)' });
  assert.ok(gh.stdout.includes('Cancelled -- no issue was created.'), `chrome is still folded:\n${gh.stdout}`);
  checkDraft(gh.stdout, 'hm bug-report --gh --ascii');
});

test('#331 CLI: `backup show|diff --ascii` print entry paths and symlink targets verbatim', { skip: process.platform === 'win32' }, async (t) => {
  const sandbox = createSandbox();
  t.after(() => sandbox.cleanup());
  const commandsDir = path.join(sandbox.tmp, 'home', '.claude', 'commands');
  const file = path.join(commandsDir, 'review—old.md');
  const link = path.join(commandsDir, 'link…cmd.md');
  fs.mkdirSync(commandsDir, { recursive: true });
  fs.writeFileSync(file, 'hi\n', 'utf8');
  fs.writeFileSync(path.join(commandsDir, '—1'), 'one\n', 'utf8');
  fs.writeFileSync(path.join(commandsDir, '—2'), 'two\n', 'utf8');
  // `backup show` gives the kind column 14 cells, so the link targets are short.
  fs.symlinkSync('—1', link);
  const env = { HM_BACKUP_DIR: path.join(sandbox.tmp, 'backups'), COLUMNS: '400' };

  assertRan(await sandbox.runInProcess(['backup', 'create', '--no-color'], env), 'hm backup create');
  const list = JSON.parse((await sandbox.runInProcess(['backup', 'list', '--json'], env)).stdout);
  const id = (Array.isArray(list) ? list : list.snapshots)[0].id;
  const noFold = (out, label) => {
    for (const folded of ['review--old', 'link...cmd', '--1', '--2']) {
      assert.equal(out.includes(folded), false, `${label} folded ${folded}:\n${out}`);
    }
    assert.equal(out.includes('\x1b[9999m'), false, `${label} leaked a verbatim marker`);
  };

  const show = await sandbox.runInProcess(['backup', 'show', id, '--ascii', '--no-color'], env);
  assertRan(show, 'hm backup show --ascii', { marker: `Snapshot ${id}` });
  assert.ok(show.stdout.includes('review—old.md'), show.stdout);
  assert.ok(show.stdout.includes('symlink -> —1'), `the symlink target is verbatim:\n${show.stdout}`);
  assert.ok(show.stdout.includes('link…cmd.md'), show.stdout);
  noFold(show.stdout, 'hm backup show --ascii');

  fs.writeFileSync(file, 'changed\n', 'utf8');
  fs.unlinkSync(link);
  fs.symlinkSync('—2', link);
  const diff = await sandbox.runInProcess(['backup', 'diff', id, '--ascii', '--no-color'], env);
  assert.equal(diff.status, 1, `hm backup diff --ascii should exit 1 when files differ:\n${diff.stderr}`);
  const lines = diff.stdout.split('\n');
  for (const name of ['review—old.md', 'link…cmd.md']) {
    assert.ok(lines.some((l) => l.startsWith(`--- backup:${id} (`) && l.endsWith(`${name})`)), `--- header names ${name}:\n${diff.stdout}`);
    assert.ok(lines.some((l) => l.startsWith('+++ live (') && l.endsWith(`${name})`)), `+++ header names ${name}:\n${diff.stdout}`);
  }
  assert.ok(lines.includes('-symlink -> —1'), `the old symlink target is verbatim:\n${diff.stdout}`);
  assert.ok(lines.includes('+symlink -> —2'), `the new symlink target is verbatim:\n${diff.stdout}`);
  noFold(diff.stdout, 'hm backup diff --ascii');
});

test('#331 asciiFold splits OSC-8 escapes before it matches registered literal paths', () => {
  withAsciiState(() => {
    const literal = '/a—b';
    const url = `https://example.com${literal}/c…d`;
    try {
      setAsciiMode(true);
      setAsciiLiterals([literal]);
      const linked = `\x1b]8;;${url}\x07Docs — ${literal} …\x1b]8;;\x07 — done`;
      const expected = `\x1b]8;;${url}\x07Docs -- ${literal} ...\x1b]8;;\x07 -- done`;
      assert.equal(asciiFold(linked), expected, 'the URL is untouched; the literal is matched only in display text');
      assert.equal(throughFilter(asciiSafe(linked)), expected, 'the layout pass and the final filter agree');
      const st = `\x1b]8;;${url}\x1b\\${literal} ·\x1b]8;;\x1b\\`;
      assert.equal(asciiFold(st), `\x1b]8;;${url}\x1b\\${literal} |\x1b]8;;\x1b\\`);
    } finally {
      setAsciiLiterals([]);
    }
  });
});

// ── Codex review round 6 ─────────────────────────────────────────────────────

test('#331 asciiVerbatimData keeps code spans and listed literals verbatim and folds the prose', () => {
  withAsciiState(() => {
    const filePath = '/data/team—data/auth.json';
    const line = `${filePath} is open — fix: run \`chmod 600 '${filePath}'\` … then retry`;
    assert.equal(asciiVerbatimData(line, [filePath]), line, 'no-op outside ASCII text mode');
    setAsciiMode(true);
    const expected = `${filePath} is open -- fix: run \`chmod 600 '${filePath}'\` ... then retry`;
    assert.equal(throughFilter(asciiSafe(asciiVerbatimData(line, [filePath, '', null]))), expected);
    // Without the literal, only the code span is protected.
    assert.equal(
      asciiFold(asciiVerbatimData('/a—b — run `rm /a—b`', [])),
      '/a--b -- run `rm /a—b`'
    );
    const wrapped = wrapIndentedText(asciiVerbatimData(line, [filePath]), 40, { indent: 2 }).map((l) => throughFilter(l)).join('\n');
    assert.equal(wrapped.includes('team--data'), false, `wrapping folded the data:\n${wrapped}`);
    assert.equal(wrapped.includes('\x1b[9999m'), false);
  });
});

test('#331 writePagedOutput writes final text to a stream that has no ASCII output filter', async () => {
  const { writePagedOutput } = await import('../../src/cli/shared.js');
  const previousIconMode = getIconMode();
  const previousAscii = isAsciiMode();
  try {
    setAsciiMode(true);
    const chunks = [];
    const stdout = { isTTY: false, write: (chunk) => chunks.push(chunk) };
    assert.equal(asciiFinalFor(stdout, asciiVerbatim('a—b') + ' — c'), 'a—b -- c');
    const res = await writePagedOutput(`${asciiVerbatim('file—A')} — done\n`, null, { stdout });
    assert.deepEqual(res, { paged: false, fallback: false });
    assert.equal(chunks.join(''), 'file—A -- done\n', 'no verbatim marker reaches an injected stream');
    // A filtered stream gets the marked text; its filter finalizes it once.
    const filteredChunks = [];
    const filtered = { isTTY: false, write: (chunk) => filteredChunks.push(chunk) };
    installAsciiOutputFilter([filtered]);
    await writePagedOutput(`${asciiVerbatim('file—A')} — done\n`, null, { stdout: filtered });
    assert.equal(filteredChunks.join(''), 'file—A -- done\n');
  } finally {
    setAsciiMode(previousAscii);
    setIconMode(previousIconMode);
  }
});

test('#331 CLI: `doctor --ascii` prints the credential `chmod` command and path verbatim', { skip: process.platform === 'win32' }, (t) => {
  const sandbox = createSandbox();
  t.after(() => sandbox.cleanup());
  const dataHome = path.join(fs.realpathSync(sandbox.tmp), 'team—data');
  const authPath = path.join(dataHome, 'opencode', 'auth.json');
  fs.mkdirSync(path.dirname(authPath), { recursive: true });
  fs.writeFileSync(authPath, '{}\n', { mode: 0o644 });
  fs.chmodSync(authPath, 0o644);
  const command = `chmod 600 '${authPath}'`;
  for (const args of [['doctor'], ['doctor', '--report']]) {
    const label = `hm ${args.join(' ')} --ascii --no-color`;
    const result = sandbox.run([...args, '--ascii', '--no-color'], { XDG_DATA_HOME: dataHome, COLUMNS: '400' });
    assertRan(result, label);
    // The terminal view can wrap between the command words.
    assert.ok(result.stdout.replace(/\s+/g, ' ').includes(command), `${label} must print the command verbatim:\n${result.stdout}`);
    assert.equal(result.stdout.includes('team--data'), false, `${label} folded the credential path:\n${result.stdout}`);
    assert.equal(result.stdout.includes('\x1b[9999m'), false, `${label} leaked a verbatim marker`);
  }
});

// ── R7: remaining printed commands, paths, and names ─────────────────────────

test('#331 asciiVerbatimData protects a literal path that contains backticks', () => {
  withAsciiState(() => {
    setIconMode('ascii');
    setAsciiMode(true);
    const tricky = '/tmp/a`b—c/d`e…f';
    const prose = `Stale — run \`rm ${tricky}\` then \`ls x—y\` … done (${tricky})`;
    assert.equal(
      throughFilter(asciiVerbatimData(prose, [tricky])),
      `Stale -- run \`rm ${tricky}\` then \`ls x—y\` ... done (${tricky})`,
      'the path and both code spans are verbatim; only the prose is folded'
    );
    // No literal: code spans alone are still protected.
    assert.equal(throughFilter(asciiVerbatimData('a — `b—c` — d')), 'a -- `b—c` -- d');
    // A longer literal wins over a shorter one that it contains.
    assert.equal(throughFilter(asciiVerbatimData('x—y/z—w — x—y', ['x—y', 'x—y/z—w'])), 'x—y/z—w -- x—y');
  });
});

test('#331 unified diff headers keep a marked file path verbatim and fold the scope chrome', async () => {
  const { computeLineDiff, renderUnifiedDiff, renderSideBySideDiff } = await import('../../src/diff.js');
  withAsciiState(() => {
    setIconMode('ascii');
    setAsciiMode(true);
    const diff = computeLineDiff('a\n', 'b\n');
    const leftPath = '/home/u/skills—old/SKILL.md';
    const rightPath = '/home/u/proj…x/SKILL.md';
    const opts = {
      leftLabel: `user — global (${asciiVerbatim(leftPath)})`,
      rightLabel: `project (${asciiVerbatim(rightPath)})`,
      changesOnly: true,
    };
    const lines = renderUnifiedDiff(diff, opts).map((l) => stripAnsiAll(throughFilter(l)));
    assert.ok(lines.includes(`--- user -- global (${leftPath})`), JSON.stringify(lines));
    assert.ok(lines.includes(`+++ project (${rightPath})`), JSON.stringify(lines));
    const side = renderSideBySideDiff(diff, { ...opts, width: 160 }).map((l) => stripAnsiAll(throughFilter(l))).join('\n');
    assert.ok(side.includes(leftPath) && side.includes(rightPath), side);
  });
});

test('#331 `skills --diff` prints non-ASCII diff header paths verbatim under --ascii', (t) => {
  const sb = createSandbox();
  t.after(() => sb.cleanup());
  const unicodeHome = path.join(sb.tmp, 'home—é');
  const agentsDir = path.join(unicodeHome, '.agents', 'skills', 'demo-skill');
  const claudeDir = path.join(unicodeHome, '.claude', 'skills', 'demo-skill');
  fs.mkdirSync(agentsDir, { recursive: true });
  fs.mkdirSync(claudeDir, { recursive: true });
  const agentsSkillMd = path.join(agentsDir, 'SKILL.md');
  const claudeSkillMd = path.join(claudeDir, 'SKILL.md');
  fs.writeFileSync(agentsSkillMd, '---\nname: demo-skill\nversion: 2.0.0\n---\nnew body\n', 'utf8');
  fs.writeFileSync(claudeSkillMd, '---\nname: demo-skill\nversion: 1.0.0\n---\nold body\n', 'utf8');

  const res = sb.run(['skills', '--diff', 'demo-skill', '--ascii', '--no-color'], {
    HOME: unicodeHome,
    USERPROFILE: unicodeHome,
    XDG_CONFIG_HOME: path.join(unicodeHome, '.config'),
  });
  assert.equal(res.status, 0, res.stderr);
  const diffLines = res.stdout.split(/\r?\n/);
  const minusHeader = diffLines.find((line) => line.startsWith('--- ')) || '';
  const plusHeader = diffLines.find((line) => line.startsWith('+++ ')) || '';
  assert.ok(minusHeader.includes('home—é'), `expected non-ASCII path in '--- ' header:\n${res.stdout}`);
  assert.ok(plusHeader.includes('home—é'), `expected non-ASCII path in '+++ ' header:\n${res.stdout}`);
  const headerText = `${minusHeader}\n${plusHeader}`;
  assert.ok(
    headerText.includes(agentsSkillMd) && headerText.includes(claudeSkillMd),
    `expected both complete SKILL.md paths in diff headers:\n${headerText}`
  );
});

test('#331 streamLineVerbatim keeps streamed commands and child output verbatim, folds hm meta lines', async () => {
  const { streamLineVerbatim } = await import('../../src/cli/shared.js');
  withAsciiState(() => {
    setIconMode('ascii');
    setAsciiMode(true);
    const cmd = "$ rm -rf '/opt/tools—old/bin'";
    assert.equal(throughFilter(streamLineVerbatim(cmd)), cmd);
    assert.equal(throughFilter(streamLineVerbatim(cmd, { stream: 'stdout' })), cmd);
    // The runner sends the command echo as a meta line with `isCommandEcho`.
    assert.equal(throughFilter(streamLineVerbatim(cmd, { stream: 'meta', isCommandEcho: true, replace: false })), cmd);
    assert.equal(throughFilter(streamLineVerbatim('⊘ Command cancelled by user.', { stream: 'meta' })).includes('⊘'), false);
  });
});

test('#331 Doctor, repair, update, and dedupe print sites wrap commands and paths in asciiVerbatim', () => {
  const doctorDir = path.join(REPO_ROOT, 'src', 'cli', 'doctor');
  const doctorEntries = [
    ['doctor.js', fs.readFileSync(path.join(REPO_ROOT, 'src', 'cli', 'doctor.js'), 'utf8')],
    ...fs
      .readdirSync(doctorDir)
      .filter((f) => f.endsWith('.js'))
      .sort()
      .map((f) => [`doctor/${f}`, fs.readFileSync(path.join(doctorDir, f), 'utf8')]),
  ];
  const doctorSrc = doctorEntries.map(([, src]) => src).join('\n');
  const packagesSrc = fs.readFileSync(path.join(REPO_ROOT, 'src', 'cli', 'packages.js'), 'utf8');
  const repairSrc = fs.readFileSync(path.join(REPO_ROOT, 'src', 'cli', 'repair.js'), 'utf8');
  // The duplicate-install `Remove:` command (R7 HIGH).
  assert.match(doctorSrc, /logWrapped\(asciiVerbatim\(cleanSingleLine\(d\.removeAction\.label \|\| ''\)\), \{/);
  for (const [name, src] of [...doctorEntries, ['repair.js', repairSrc], ['packages.js', packagesSrc]]) {
    const bare = src
      .split('\n')
      .map((line, i) => `${name}:${i + 1}: ${line.trim()}`)
      .filter((line) => /console\.(log|error)|logWrapped\(/.test(line))
      .filter((line) => /(Action\??\.(label|dir)|staleLockPath|cacheFile)\b/.test(line))
      .filter((line) => !/asciiVerbatim(Data)?\(/.test(line));
    assert.deepEqual(bare, [], 'a printed action label or path is not marked verbatim');
    // No streamed line is printed without streamLineVerbatim().
    assert.equal(/\b(?:c|cErr)\.red\(line\) : line\)/.test(src), false, `${name} prints a raw streamed line`);
  }
});

test('#331 `wsl --stop <distro>` names the real distribution under --ascii', async () => {
  const [{ cmdWsl }, { createCliContext, parseCliArgs }] = await Promise.all([
    import('../../src/cli/status.js'),
    import('../../src/cli/shared.js'),
  ]);
  const distro = 'Ubuntu—dév';
  const deps = {
    isWin: true,
    isInteractive: () => false,
    listRunningWslDistros: async () => ({ ok: true, names: [distro] }),
    wsl: {
      listWslDistros: async () => ({ available: true, error: null, distros: [{ name: distro, version: 2, state: 'Running' }] }),
      terminateWslDistro: async () => ({ ok: true }),
    },
  };
  const run = async (argv) => {
    const out = [];
    const origLog = console.log;
    const prevExit = process.exitCode;
    console.log = (...args) => out.push(args.join(' '));
    try {
      await cmdWsl(createCliContext(parseCliArgs(argv)), deps);
    } finally {
      console.log = origLog;
      process.exitCode = prevExit;
    }
    return stripAnsiAll(throughFilter(out.join('\n')));
  };
  const previousIconMode = getIconMode();
  const previousAscii = isAsciiMode();
  setColorEnabled(false);
  try {
    setIconMode('ascii');
    setAsciiMode(true);
    assert.ok((await run(['wsl', '--stop', distro, '-n'])).includes(`Would terminate WSL distro "${distro}" (running).`));
    assert.ok((await run(['wsl', '--stop', distro, '--yes'])).includes(`Stopped WSL distro "${distro}".`));
    const listed = await run(['wsl', '--shutdown', '-n']);
    assert.ok(listed.includes(`- ${distro} (WSL2)`), listed);
    await assert.rejects(
      () => run(['wsl', '--stop', 'Nope—x', '-n']),
      (err) => asciiFold(err.message) === 'WSL distro "Nope—x" not found.' && asciiFold(err.hint).includes(distro)
    );
  } finally {
    setColorEnabled(null);
    setAsciiMode(previousAscii);
    setIconMode(previousIconMode);
  }
});

test('#331 no `console.error` call in src/cli uses stdout-gated `c.*` styling', () => {
  const cliDir = path.join(REPO_ROOT, 'src', 'cli');
  const offenders = [];
  for (const file of fs.readdirSync(cliDir).filter((f) => f.endsWith('.js'))) {
    const src = fs.readFileSync(path.join(cliDir, file), 'utf8');
    const re = /console\.error\(\s*c\.\w+\(|console\.error : console\.log\)\(isErr \? c\.\w+\(/g;
    for (const m of src.matchAll(re)) offenders.push(`${file}:${src.slice(0, m.index).split('\n').length}`);
  }
  assert.deepEqual(offenders, []);
});
