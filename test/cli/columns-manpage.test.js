import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  BOX,
  c,
  getIconMode,
  isColorEnabled,
  setColorEnabled,
  setIconMode,
  stripAnsi,
  visibleLength,
  formatOsc8Link,
} from '../../src/ansi.js';
import {
  MIN_CLI_COLUMNS,
  MAX_CLI_COLUMNS,
  DEFAULT_CLI_COLUMNS,
  resolveCliColumns,
  dividerLine,
  allocateColumnWidths,
  truncateCell,
  padCell,
  formatTableRow,
  wrapSegments,
  wrapIndentedText,
} from '../../src/cli/layout.js';
import {
  COMMAND_SPECS,
  FLAG_DESCRIPTIONS,
  GLOBAL_FLAGS,
  getAppVersion,
} from '../../src/cli/shared.js';
import {
  DEFAULT_MAN_PATH,
  escapeRoffText,
  generateManPage,
  runGenerateManCli,
} from '../../scripts/generate-man.mjs';
import { rmTemp } from '../helpers/rm-temp.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const BIN_PATH = path.join(REPO_ROOT, 'bin', 'hm.js');
const GEN_MAN_SCRIPT = path.join(REPO_ROOT, 'scripts', 'generate-man.mjs');
const INSTALL_SH = path.join(REPO_ROOT, 'scripts', 'install.sh');

function createIsolatedCliSandbox() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-239-'));
  const home = path.join(tmp, 'home');
  const configDir = path.join(tmp, 'config');
  const cacheDir = path.join(tmp, 'xdg-cache');
  const cwd = path.join(tmp, 'workspace');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(configDir, { recursive: true });
  fs.mkdirSync(cacheDir, { recursive: true });
  fs.mkdirSync(cwd, { recursive: true });

  // Seed one local skill, one MCP server, one rules file, and one hook so CLI tables render rows
  const skillDir = path.join(home, '.agents', 'skills', 'demo-wide-skill');
  fs.mkdirSync(skillDir, { recursive: true });
  fs.writeFileSync(
    path.join(skillDir, 'SKILL.md'),
    [
      '---',
      'name: demo-wide-skill',
      'version: 1.2.3',
      'description: A deliberately long skill description used to verify COLUMNS-aware truncation and expansion across 60, 80, and 140 column terminals without overflowing.',
      '---',
      '# Demo Wide Skill',
    ].join('\n'),
    'utf8'
  );

  // Seed a Claude MCP config so `hm mcp` renders a healthy + broken/disabled row
  fs.writeFileSync(
    path.join(home, '.claude.json'),
    JSON.stringify(
      {
        mcpServers: {
          'demo-long-mcp-server': {
            command: process.execPath,
            args: ['-e', 'console.log("ok")'],
          },
          'demo-broken-mcp': {
            command: 'nonexistent-mcp-binary-hm-239-xyz',
            args: ['--serve'],
          },
        },
      },
      null,
      2
    ),
    'utf8'
  );

  // Seed a workspace CLAUDE.md rule file
  fs.writeFileSync(path.join(cwd, 'CLAUDE.md'), '# Workspace rules\nKeep answers concise.\n', 'utf8');

  // Seed bundled hm config disabling desktop scan & live remote fetches for fast deterministic runs
  fs.writeFileSync(
    path.join(configDir, 'config.json'),
    JSON.stringify(
      {
        detectDesktopApps: false,
        discoverLimitPerCategory: 3,
        registryUrl: 'https://127.0.0.1:1/registry.json',
      },
      null,
      2
    ),
    'utf8'
  );

  const env = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    APPDATA: path.join(home, 'AppData', 'Roaming'),
    LOCALAPPDATA: path.join(home, 'AppData', 'Local'),
    XDG_CONFIG_HOME: path.join(home, '.config'),
    XDG_CACHE_HOME: cacheDir,
    XDG_DATA_HOME: path.join(home, '.local', 'share'),
    HM_CONFIG_DIR: configDir,
    HM_ICONS: 'unicode',
    NO_COLOR: '1',
    TERM: 'xterm-256color',
  };
  delete env.COLUMNS;
  delete env.FORCE_COLOR;

  return { tmp, home, configDir, cwd, env };
}

function runHm(args, sandbox, extraEnv = {}) {
  return spawnSync(process.execPath, [BIN_PATH, ...args], {
    cwd: sandbox.cwd,
    env: { ...sandbox.env, ...extraEnv },
    encoding: 'utf8',
    shell: false,
    windowsHide: true,
    timeout: 30_000,
  });
}

// ─────────────────────────────────────────────────────────────────────────────
// 1. Unit tests for src/cli/layout.js
// ─────────────────────────────────────────────────────────────────────────────

test('#239 layout: resolveCliColumns honors env.COLUMNS precedence, strict validation, clamping, and fallbacks', () => {
  assert.equal(resolveCliColumns({ COLUMNS: '80' }, { columns: 120 }, 100), 80);
  assert.equal(resolveCliColumns({ COLUMNS: ' 72 ' }, { columns: 120 }, 100), 72);
  assert.equal(resolveCliColumns({ COLUMNS: '60' }, {}, 100), 60);
  assert.equal(resolveCliColumns({ COLUMNS: '140' }, {}, 100), 140);

  // Clamping [40, 300]
  assert.equal(resolveCliColumns({ COLUMNS: '10' }, { columns: 120 }, 100), MIN_CLI_COLUMNS);
  assert.equal(resolveCliColumns({ COLUMNS: '39' }, { columns: 120 }, 100), MIN_CLI_COLUMNS);
  assert.equal(resolveCliColumns({ COLUMNS: '500' }, { columns: 120 }, 100), MAX_CLI_COLUMNS);
  assert.equal(resolveCliColumns({ COLUMNS: '999999' }, { columns: 120 }, 100), MAX_CLI_COLUMNS);

  // Invalid COLUMNS values ignored -> fall back to stream.columns
  for (const invalid of ['0', '-80', 'abc', '80.5', '80px', '', '   ', 'NaN', 'Infinity', '999999999999999999999']) {
    assert.equal(
      resolveCliColumns({ COLUMNS: invalid }, { columns: 92 }, 100),
      92,
      `COLUMNS=${JSON.stringify(invalid)} should fall back to stream.columns`
    );
  }

  // Numeric env.COLUMNS accepted if positive safe int
  assert.equal(resolveCliColumns({ COLUMNS: /** @type {any} */ (88) }, { columns: 120 }, 100), 88);

  // stream.columns clamping and invalid fallback to defaultWidth
  assert.equal(resolveCliColumns({}, { columns: 25 }, 100), MIN_CLI_COLUMNS);
  assert.equal(resolveCliColumns({}, { columns: 450 }, 100), MAX_CLI_COLUMNS);
  assert.equal(resolveCliColumns({}, { columns: 0 }, 110), 110);
  assert.equal(resolveCliColumns({}, { columns: -5 }, 110), 110);
  assert.equal(resolveCliColumns({}, { columns: NaN }, 110), 110);
  assert.equal(resolveCliColumns(null, null, 100), DEFAULT_CLI_COLUMNS);
  assert.equal(resolveCliColumns({}, {}, -10), DEFAULT_CLI_COLUMNS);
  assert.equal(resolveCliColumns({}, {}, 999), MAX_CLI_COLUMNS);
});

test('#239 layout: dividerLine never exceeds width and honors --ascii mode dynamically', () => {
  const prevIconMode = getIconMode();
  try {
    setIconMode('unicode');
    for (const width of [10, 20, 40, 60, 72, 80, 100, 140]) {
      const d = dividerLine(width);
      assert.ok(visibleLength(d) <= width, `dividerLine(${width}) overflowed: len=${visibleLength(d)}`);
      assert.ok(d.startsWith('  '));
      assert.ok(d.includes(BOX.h));
    }
    assert.equal(visibleLength(dividerLine(60)), 58);
    assert.equal(visibleLength(dividerLine(100)), 98);
    assert.equal(visibleLength(dividerLine(10, '-', 2)), 10);

    // Double-width glyph never overflows width
    const cjkDiv = dividerLine(41, '漢', 2);
    assert.ok(visibleLength(cjkDiv) <= 41);

    // ASCII mode switches dynamically via BOX.h
    setIconMode('ascii');
    const asciiDiv = dividerLine(60);
    assert.equal(asciiDiv, '  ' + '-'.repeat(56));
    assert.ok(/^[\x20-\x7e]+$/.test(asciiDiv));
  } finally {
    setIconMode(prevIconMode);
  }
});

test('#239 layout: allocateColumnWidths deterministically fits narrow (60), standard (80), and wide (140) widths', () => {
  const specs = [
    { key: 'type', min: 4, max: 6, weight: 0.2 },
    { key: 'id', min: 10, max: 22, weight: 1 },
    { key: 'name', min: 10, max: 22, weight: 1 },
    { key: 'stars', min: 5, max: 7, weight: 0.2 },
    { key: 'description', min: 12, flex: true, weight: 2.5 },
  ];

  const w60 = allocateColumnWidths(60, specs, 2, 2);
  const w80 = allocateColumnWidths(80, specs, 2, 2);
  const w140 = allocateColumnWidths(140, specs, 2, 2);

  for (const [label, total, widths] of [
    ['60', 60, w60],
    ['80', 80, w80],
    ['140', 140, w140],
  ]) {
    assert.equal(widths.length, specs.length);
    const used = 2 + widths.reduce((a, b) => a + b, 0) + 2 * (specs.length - 1);
    assert.ok(used <= total, `width=${label} overflowed: used=${used} > ${total}`);
    for (const w of widths) {
      assert.ok(Number.isInteger(w) && w >= 1, `width=${label} produced invalid col width ${w}`);
    }
  }

  // Flex description column expands strictly as terminal widens
  assert.ok(w60[4] < w80[4], `expected desc width at 60 (${w60[4]}) < at 80 (${w80[4]})`);
  assert.ok(w80[4] < w140[4], `expected desc width at 80 (${w80[4]}) < at 140 (${w140[4]})`);

  // Determinism check
  assert.deepEqual(allocateColumnWidths(80, specs, 2, 2), w80);

  // Narrow overflow (sum of mins > budget) shrinks cleanly without crashing or overflowing
  const manyCols = [
    { key: 'a', min: 12, max: 18 },
    { key: 'b', min: 12, max: 18 },
    { key: 'c', min: 12, max: 18 },
    { key: 'd', min: 12, max: 18 },
    { key: 'e', min: 12, flex: true },
  ];
  const narrow = allocateColumnWidths(45, manyCols, 2, 1);
  assert.ok(2 + narrow.reduce((a, b) => a + b, 0) + 1 * 4 <= 45);
  assert.ok(narrow.every((w) => w >= 1));

  // Tiny / zero budget edge cases
  assert.deepEqual(allocateColumnWidths(100, []), []);
  const tiny = allocateColumnWidths(10, manyCols, 2, 2);
  assert.deepEqual(tiny, [0, 0, 0, 0, 0]);
  const veryTight = allocateColumnWidths(12, [{ min: 8 }, { min: 8 }, { min: 8 }], 2, 2);
  assert.ok(2 + veryTight.reduce((a, b) => a + b, 0) + 4 <= 12);

  // Non-weighted columns with max > min expand in pass 2
  const capped = allocateColumnWidths(60, [{ min: 5, max: 15 }, { min: 5, max: 15 }], 2, 2);
  assert.deepEqual(capped, [15, 15]);
});

test('#239 layout: formatTableRow, truncateCell, padCell preserve ANSI, OSC-8, CJK/emoji graphemes, and --ascii', () => {
  const prevColor = isColorEnabled();
  const prevIconMode = getIconMode();
  try {
    setColorEnabled(true);
    setIconMode('unicode');

    const specs = [
      { key: 'id', min: 8, max: 12, weight: 0.5 },
      { key: 'name', min: 10, max: 16, weight: 1 },
      { key: 'desc', min: 12, flex: true, weight: 2 },
    ];
    const widths = allocateColumnWidths(60, specs, 2, 2);
    const link = formatOsc8Link('VeryLongHyperlinkedHarnessName', 'https://example.com/harness', { enabled: true });
    const row = formatTableRow(
      [c.cyan('claude-code-extra'), link, c.gray('日本語テスト 👩‍💻 super long description that must truncate cleanly')],
      widths,
      2,
      2
    );

    assert.ok(visibleLength(row) <= 60, `row overflowed 60 cols: len=${visibleLength(row)}`);
    assert.ok(row.includes('\x1b['), 'ANSI styling should be preserved when color is enabled');
    // Any open OSC-8 link must be closed cleanly
    const oscOpens = (row.match(/\x1b\]8;;https:/g) || []).length;
    const oscCloses = (row.match(/\x1b\]8;;\x07/g) || []).length;
    assert.equal(oscOpens, oscCloses, 'truncated OSC-8 hyperlink must be closed cleanly');

    // padCell guarantees exact width even with CJK double-width chars
    assert.equal(visibleLength(padCell('日本語テスト', 7)), 7);
    assert.equal(visibleLength(padCell('abc', 7)), 7);
    assert.equal(padCell('abc', 0), '');
    assert.equal(truncateCell('abc', 0), '');
    assert.equal(formatTableRow(['a'], [0]), '');
    assert.equal(formatTableRow(['a'], []), '');

    // ASCII mode emits only 7-bit ASCII ellipsis (no Unicode …)
    setIconMode('ascii');
    setColorEnabled(false);
    const asciiTrunc = truncateCell('abcdefghijklmnop', 8);
    assert.equal(asciiTrunc, 'abcde...');
    assert.equal(visibleLength(asciiTrunc), 8);
    assert.equal(truncateCell('abcdef', 3), 'ab.');
    const asciiRow = formatTableRow(['long-identifier', 'long-harness-name', 'long-description-text'], [8, 8, 10], 2, 2);
    assert.ok(/^[\x20-\x7e]+$/.test(asciiRow), `ASCII row must be 7-bit ASCII: ${asciiRow}`);
    assert.ok(visibleLength(asciiRow) <= 2 + 8 + 2 + 8 + 2 + 10);
  } finally {
    setColorEnabled(prevColor);
    setIconMode(prevIconMode);
  }
});

test('#239 layout: wrapSegments and wrapIndentedText keep every line within maxWidth', () => {
  const prevColor = isColorEnabled();
  try {
    setColorEnabled(false);
    const segLines = wrapSegments(
      ['alpha:ok', 'beta:missing', 'gamma:ok', 'delta:missing', 'epsilon:ok', 'zeta:ok'],
      42,
      { indent: 2, continuationIndent: 6, sep: '  ', prefix: 'Tools: ' }
    );
    assert.ok(segLines.length >= 2, 'should wrap onto multiple lines at width 42');
    for (const line of segLines) {
      assert.ok(visibleLength(line) <= 42, `wrapped segment line overflowed 42: "${line}" (${visibleLength(line)})`);
    }

    const proseLines = wrapIndentedText(
      'This is a long diagnostic hint explaining how to repair the environment safely without truncating any words.',
      48,
      { indent: 2, continuationIndent: 4, prefix: 'Tip: ' }
    );
    assert.ok(proseLines.length >= 2);
    for (const line of proseLines) {
      assert.ok(visibleLength(line) <= 48, `wrapped prose line overflowed 48: "${line}" (${visibleLength(line)})`);
    }
    assert.ok(proseLines.map((l) => l.trim()).join(' ').includes('without truncating any words.'));

    // Unbroken long path must NOT gain synthetic spaces when rewrapped across first/continuation widths
    const longPath = '/Users/example/very/deep/directory/structure/super-long-binary-filename-v2.7.0';
    const pathLines = wrapIndentedText(longPath, 40, {
      indent: 4,
      continuationIndent: 6,
      prefix: 'Binary: ',
    });
    assert.ok(pathLines.length >= 2);
    for (const line of pathLines) {
      assert.ok(visibleLength(line) <= 40, `wrapped path line overflowed 40: "${line}" (${visibleLength(line)})`);
    }
    const reconstructed =
      pathLines[0].slice('    Binary: '.length) +
      pathLines.slice(1).map((l) => l.slice(6)).join('');
    assert.equal(reconstructed, longPath, 'rewrapped unbroken path must preserve exact filename without spaces');

    // preserveWhitespace: true preserves consecutive spaces inside filenames/paths
    const spacedPath = '/Users/my  project/bin/tool   name/harness-bin';
    const spacedLines = wrapIndentedText(spacedPath, 36, {
      indent: 4,
      continuationIndent: 6,
      prefix: 'Path: ',
      preserveWhitespace: true,
    });
    assert.ok(spacedLines.length >= 2);
    for (const line of spacedLines) {
      assert.ok(visibleLength(line) <= 36, `spaced path line overflowed 36: "${line}"`);
    }
    const reconstructedSpaced =
      spacedLines[0].slice('    Path: '.length) + spacedLines.slice(1).map((l) => l.slice(6)).join('');
    assert.equal(reconstructedSpaced, spacedPath, 'preserveWhitespace must retain consecutive spaces verbatim');

    // Diagnostic prefix longer than terminal width must itself wrap instead of overflowing
    const longPrefixLines = wrapIndentedText('missing executable on PATH', 40, {
      indent: 4,
      continuationIndent: 6,
      prefix: 'a-very-long-mcp-server-identifier-exceeding-forty-columns — ',
    });
    assert.ok(longPrefixLines.length >= 2);
    for (const line of longPrefixLines) {
      assert.ok(
        visibleLength(line) <= 40,
        `wrapped long-prefix line overflowed 40: "${line}" (${visibleLength(line)})`
      );
    }
  } finally {
    setColorEnabled(prevColor);
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// 2. CLI subprocess tests across COLUMNS=60 and COLUMNS=80 (and --json untouched)
// ─────────────────────────────────────────────────────────────────────────────

test('#239 CLI: hm discover, skills, mcp, status, and doctor respect COLUMNS=60 and COLUMNS=80 while leaving --json untouched', (t) => {
  const sb = createIsolatedCliSandbox();
  t.after(() => rmTemp(sb.tmp));

  const commands = [
    { name: 'discover', args: ['discover', 'mcp', '--limit', '2', '--no-desktop', '--no-pager'] },
    { name: 'skills', args: ['skills'] },
    { name: 'mcp', args: ['mcp'] },
    { name: 'mcp --grouped', args: ['mcp', '--grouped'] },
    { name: 'rules', args: ['rules'] },
    { name: 'status', args: ['status', '--no-desktop'] },
    { name: 'doctor', args: ['doctor'] },
  ];

  for (const width of [60, 80]) {
    for (const { name, args } of commands) {
      const res = runHm(args, sb, { COLUMNS: String(width) });
      assert.equal(res.error, undefined, `${name} spawn error: ${res.error?.message}`);
      assert.equal(res.status, 0, `hm ${name} (COLUMNS=${width}) failed:\n${res.stderr}`);
      const lines = res.stdout.split(/\r?\n/);
      assert.ok(lines.some((l) => l.trim().length > 0), `hm ${name} produced empty stdout`);
      for (let li = 0; li < lines.length; li++) {
        const line = lines[li];
        const prevTrim = li > 0 ? stripAnsi(lines[li - 1]).trim() : '';
        // Executable shadowed-hm cleanup commands stay intact on one physical line for safe copy-paste (#256/#330)
        if (name === 'doctor' && (prevTrim === 'Remove active:' || prevTrim === 'Remove shadowed:')) {
          continue;
        }
        const len = visibleLength(line);
        assert.ok(
          len <= width,
          `hm ${name} with COLUMNS=${width} emitted line of width ${len} > ${width}:\n  "${stripAnsi(line)}"`
        );
      }
    }
  }

  // Verify wider COLUMNS=140 expands divider & skills description beyond COLUMNS=60
  const skills60 = runHm(['skills'], sb, { COLUMNS: '60' });
  const skills140 = runHm(['skills'], sb, { COLUMNS: '140' });
  assert.equal(skills60.status, 0);
  assert.equal(skills140.status, 0);
  const divider60 = skills60.stdout.split(/\r?\n/).find((l) => l.includes('─'));
  const divider140 = skills140.stdout.split(/\r?\n/).find((l) => l.includes('─'));
  assert.ok(divider60 && divider140, 'skills output should include horizontal divider');
  assert.equal(visibleLength(divider60), 58);
  assert.equal(visibleLength(divider140), 138);
  const skillRow60 = skills60.stdout.split(/\r?\n/).find((l) => l.includes('demo-wide-sk')) || '';
  const skillRow140 = skills140.stdout.split(/\r?\n/).find((l) => l.includes('demo-wide-skill')) || '';
  assert.ok(skillRow60 && skillRow140, 'skills output should include demo-wide-skill row');
  assert.equal(
    skillRow60.includes('COLUMNS-aware'),
    false,
    'narrow 60-col skill row should truncate later description words'
  );
  assert.ok(
    skillRow140.includes('COLUMNS-aware'),
    `wide 140-col skill row should expose expanded description text:\n${skillRow140}`
  );

  // Empty MCP state respects minimum COLUMNS=40
  const emptySb = createIsolatedCliSandbox();
  try {
    fs.rmSync(path.join(emptySb.home, '.claude.json'), { force: true });
    for (const args of [['mcp'], ['mcp', '--grouped']]) {
      const emptyMcp = runHm(args, emptySb, { COLUMNS: '40' });
      assert.equal(emptyMcp.status, 0, emptyMcp.stderr);
      for (const line of emptyMcp.stdout.split(/\r?\n/)) {
        assert.ok(visibleLength(line) <= 40, `empty hm ${args.join(' ')} at COLUMNS=40 overflowed: "${line}"`);
      }
    }
  } finally {
    rmTemp(emptySb.tmp);
  }

  // Verify narrow COLUMNS=40 keeps MCP broken status visible under NO_COLOR=1
  const mcp40 = runHm(['mcp'], sb, { COLUMNS: '40' });
  assert.equal(mcp40.status, 0);
  assert.ok(
    mcp40.stdout.includes('[missing bin]'),
    `hm mcp at COLUMNS=40 must keep [missing bin] visible:\n${mcp40.stdout}`
  );
  for (const line of mcp40.stdout.split(/\r?\n/)) {
    assert.ok(visibleLength(line) <= 40, `hm mcp at COLUMNS=40 overflowed: "${line}"`);
  }

  // Verify Discover at COLUMNS=60 never emits truncated install commands (uses complete `hm install <id>` fallback)
  const discCli60 = runHm(['discover', 'cli', '--limit', '10', '--no-desktop', '--no-pager'], sb, { COLUMNS: '60' });
  assert.equal(discCli60.status, 0, discCli60.stderr);
  for (const line of discCli60.stdout.split(/\r?\n/)) {
    assert.ok(visibleLength(line) <= 60, `hm discover cli at COLUMNS=60 overflowed: "${line}"`);
    if (line.includes('Install:')) {
      assert.equal(line.includes('…'), false, `Discover Install line must not be truncated: "${line}"`);
    }
  }

  // Verify --json output is 100% untouched by COLUMNS
  const json60 = runHm(['skills', '--json'], sb, { COLUMNS: '60' });
  const json140 = runHm(['skills', '--json'], sb, { COLUMNS: '140' });
  assert.equal(json60.status, 0);
  assert.equal(json140.status, 0);
  assert.equal(json60.stdout, json140.stdout, 'skills --json must be identical regardless of COLUMNS');
  const parsedSkills = JSON.parse(json60.stdout);
  assert.ok(Array.isArray(parsedSkills) && parsedSkills.some((sk) => sk.name === 'demo-wide-skill'));

  const mcpJson60 = runHm(['mcp', '--json'], sb, { COLUMNS: '60' });
  const mcpJson140 = runHm(['mcp', '--json'], sb, { COLUMNS: '140' });
  assert.equal(mcpJson60.status, 0);
  assert.equal(mcpJson140.status, 0);
  assert.equal(mcpJson60.stdout, mcpJson140.stdout, 'mcp --json must be identical regardless of COLUMNS');
});

// ─────────────────────────────────────────────────────────────────────────────
// 3. Man page generator & CI sync tests
// ─────────────────────────────────────────────────────────────────────────────

test('#239 manpage: escapeRoffText escapes backslashes, hyphens, and leading dots/apostrophes', () => {
  assert.equal(escapeRoffText('a\\b'), 'a\\\\b');
  assert.equal(escapeRoffText('--no-color'), '\\-\\-no\\-color');
  assert.equal(escapeRoffText('.hidden'), '\\&.hidden');
  assert.equal(escapeRoffText("'quoted"), "\\&'quoted");
  assert.equal(escapeRoffText("line1\n.B spoof\n'req"), "line1\n\\&.B spoof\n\\&'req");
  assert.equal(escapeRoffText('a\r\nb'), 'a\nb');
});

test('#788 manpage groups flags by scope and gives shared command flags one definition', () => {
  const alpha = { name: 'alpha', allowedFlags: ['--shared', '--update', '--quiet'] };
  const beta = { name: 'beta', allowedFlags: ['--shared'] };
  const options = {
    commandSpecs: [beta, alpha],
    flagDescriptions: { '--shared': 'Shared meaning.', '--update': 'Scoped meaning.', '--quiet': 'Quiet meaning.' },
  };
  const page = generateManPage(options);
  assert.equal(page, generateManPage({ ...options, commandSpecs: [alpha, beta] }));
  assert.deepEqual(options.commandSpecs, [beta, alpha]);
  assert.equal(page.split('Shared meaning.').length - 1, 1);
  assert.equal(page.split('Quiet meaning.').length - 1, 1);
  assert.ok(page.includes('.B \\-\\-update\nScoped meaning.'));
  assert.ok(page.includes('Shorthand for hm update'));
  const commands = page.split('.SH COMMANDS\n')[1].split('.SH ENVIRONMENT\n')[0];
  assert.ok(commands.includes('.B hm alpha\n.br\n\\fBOptions:\\fR \\-\\-shared, \\-\\-update, \\-\\-quiet\n'));
  assert.ok(commands.includes('.B hm beta\n.br\n\\fBOptions:\\fR \\-\\-shared\n'));
});

test('#239 manpage: generateManPage is deterministic, covers every COMMAND_SPECS and GLOBAL_FLAGS, and matches man/hm.1 byte-for-byte', () => {
  const generated1 = generateManPage();
  const generated2 = generateManPage();
  assert.equal(generated1, generated2, 'generateManPage must be deterministic with zero timestamps');
  assert.equal(generated1.includes('\r\n'), false, 'man/hm.1 must use LF line endings');

  const ver = getAppVersion();
  assert.ok(
    generated1.startsWith(`.TH HM 1 "harness-mgr ${ver}" "harness-mgr" "User Commands"\n`),
    'man page must start with valid .TH header'
  );

  for (const section of [
    '.SH NAME',
    '.SH SYNOPSIS',
    '.SH DESCRIPTION',
    '.SH GLOBAL OPTIONS',
    '.SH COMMANDS',
    '.SH ENVIRONMENT',
    '.SH EXIT STATUS',
    '.SH SEE ALSO',
    '.SH BUGS',
  ]) {
    assert.ok(generated1.includes(`${section}\n`), `man page missing section ${section}`);
  }

  for (const flag of GLOBAL_FLAGS) {
    const escapedFlag = escapeRoffText(flag);
    assert.ok(generated1.includes(`.B ${escapedFlag}\n`), `man page missing global flag ${flag}`);
  }

  for (const spec of COMMAND_SPECS) {
    const escapedUsage = escapeRoffText(spec.usage);
    assert.ok(generated1.includes(escapedUsage), `man page missing command usage for ${spec.name}`);
    assert.ok(generated1.includes(escapeRoffText(spec.summary)), `man page missing summary for ${spec.name}`);
  }

  // Destructive/independent examples must never be joined with shell `;` chaining
  assert.equal(generated1.includes(' ; '), false, 'man page must render each example on its own line without shell `;` chaining');
  assert.ok(
    generated1.includes('\\ \\ hm clean \\-\\-dry\\-run\n.br\n\\ \\ hm clean\n'),
    'hm clean examples must appear on separate lines'
  );

  for (const envVar of [
    'NO_COLOR',
    'FORCE_COLOR',
    'DEBUG',
    'HM_DEBUG',
    'PAGER',
    'COLUMNS',
    'TERM',
    'HM_CONFIG_DIR',
    'HM_BACKUP_DIR',
  ]) {
    assert.ok(generated1.includes(`.B ${envVar}\n`), `man page missing environment variable ${envVar}`);
  }

  for (const code of ['0', '1', '2', '130', '143']) {
    assert.ok(generated1.includes(`.B ${code}\n`), `man page missing exit status ${code}`);
  }

  // Custom quoted usage falls back safely from `.B` to `\fB...\fR`
  const custom = generateManPage({
    version: '1.0.0-rc.1',
    globalFlags: ['--help'],
    flagDescriptions: FLAG_DESCRIPTIONS,
    commandSpecs: [
      {
        name: 'demo',
        aliases: [],
        summary: '.leading dot & \\backslash',
        usage: 'hm demo --note "hello"',
        allowedFlags: [],
        examples: ['hm demo'],
      },
    ],
  });
  assert.ok(custom.includes('\\fBhm demo \\-\\-note "hello"\\fR'));
  assert.ok(custom.includes('\\&.leading dot & \\\\backslash'));

  // CI sync check: man/hm.1 on disk matches generateManPage() byte-for-byte
  assert.ok(fs.existsSync(DEFAULT_MAN_PATH), 'man/hm.1 must be committed in repository');
  const onDisk = fs.readFileSync(DEFAULT_MAN_PATH, 'utf8');
  assert.equal(onDisk, generated1, 'man/hm.1 is out of sync with generateManPage() — run: node scripts/generate-man.mjs');

  // Subprocess CLI `--check` exits 0
  const checkRes = spawnSync(process.execPath, [GEN_MAN_SCRIPT, '--check'], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    shell: false,
    windowsHide: true,
    timeout: 15_000,
  });
  assert.equal(checkRes.status, 0, `generate-man.mjs --check failed:\n${checkRes.stderr}`);

  // In-process CLI error handling & drift detection
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-239-man-'));
  try {
    const tmpMan = path.join(tmpDir, 'hm.1');
    const missing = runGenerateManCli(['--check'], tmpMan);
    assert.equal(missing.exitCode, 1);
    assert.match(missing.stderr, /Run: node scripts\/generate-man\.mjs/);

    const written = runGenerateManCli([], tmpMan);
    assert.equal(written.exitCode, 0);
    assert.equal(fs.readFileSync(tmpMan, 'utf8'), generated1);

    const okCheck = runGenerateManCli(['--check'], tmpMan);
    assert.equal(okCheck.exitCode, 0);

    fs.writeFileSync(tmpMan, generated1 + '\n# drift\n', 'utf8');
    const drifted = runGenerateManCli(['--check'], tmpMan);
    assert.equal(drifted.exitCode, 1);
    assert.match(drifted.stderr, /Run: node scripts\/generate-man\.mjs/);

    const helpRes = runGenerateManCli(['--help'], tmpMan);
    assert.equal(helpRes.exitCode, 0);
    assert.match(helpRes.stdout, /--check/);

    const badArg = runGenerateManCli(['--nope'], tmpMan);
    assert.equal(badArg.exitCode, 2);
  } finally {
    rmTemp(tmpDir);
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// 4. POSIX installer man-page install test (scripts/install.sh)
// ─────────────────────────────────────────────────────────────────────────────

function findNonWslBash() {
  if (process.platform === 'win32') {
    const candidates = [
      process.env.ProgramFiles ? path.join(process.env.ProgramFiles, 'Git', 'bin', 'bash.exe') : null,
      process.env['ProgramFiles(x86)'] ? path.join(process.env['ProgramFiles(x86)'], 'Git', 'bin', 'bash.exe') : null,
    ].filter(Boolean);
    return candidates.find((p) => fs.existsSync(p)) || null;
  }
  const probe = spawnSync('bash', ['--version'], { encoding: 'utf8', shell: false, timeout: 5000 });
  return !probe.error && probe.status === 0 ? 'bash' : null;
}

test('#239 installer: scripts/install.sh installs man/hm.1 into $XDG_DATA_HOME/man/man1/hm.1 safely and non-fatally', (t) => {
  const shSource = fs.readFileSync(INSTALL_SH, 'utf8');
  assert.ok(shSource.includes('install_man_page'), 'install.sh must define install_man_page');
  assert.ok(shSource.includes('man_root') && shSource.includes('man1'), 'install.sh must install man/hm.1 into man/man1');
  assert.ok(shSource.includes('chmod 0644'), 'install.sh must set 0644 permissions on installed man page');

  const bashBin = findNonWslBash();
  if (!bashBin) {
    t.skip('bash (non-WSL) not available on this host');
    return;
  }

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-239-install-'));
  t.after(() => rmTemp(tmp));

  const homeDir = path.join(tmp, 'home');
  const xdgData = path.join(tmp, 'xdg-data');
  const appDir = path.join(xdgData, 'harness-mgr', 'app');
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(path.join(appDir, 'man'), { recursive: true });
  const manContent = fs.readFileSync(DEFAULT_MAN_PATH, 'utf8');
  fs.writeFileSync(path.join(appDir, 'man', 'hm.1'), manContent, 'utf8');

  // Strip trailing `main` invocation to source helper functions safely in bash
  const libSource = shSource.replace(/\r?\nmain\s*$/, '\n');
  assert.notEqual(libSource, shSource, 'install.sh must end with main entrypoint');
  const libFile = path.join(tmp, 'install-lib.sh');
  fs.writeFileSync(libFile, libSource, 'utf8');

  const toBashPath = (p) => {
    if (process.platform !== 'win32') return p;
    const norm = p.replace(/\\/g, '/');
    return norm.replace(/^([A-Za-z]):\//, (_, drv) => `/${drv.toLowerCase()}/`);
  };

  const constantBashScript = [
    'set -euo pipefail',
    'export HOME="$1"',
    'export XDG_DATA_HOME="$2"',
    '_lib="$3"',
    '_app="$4"',
    '_git="${5:-0}"',
    'set --',
    'source "$_lib"',
    'INSTALL_DIR="$_app"',
    'USE_GIT="$_git"',
    'install_man_page',
    'printf "NOTICE=%s\\n" "$MAN_PAGE_NOTICE"',
  ].join('\n');

  const res = spawnSync(
    bashBin,
    ['-c', constantBashScript, '_', toBashPath(homeDir), toBashPath(xdgData), toBashPath(libFile), toBashPath(appDir), '0'],
    {
      cwd: tmp,
      encoding: 'utf8',
      shell: false,
      windowsHide: true,
      timeout: 60_000,
    }
  );
  assert.equal(res.error, undefined, `bash spawn error: ${res.error?.message}`);
  assert.equal(res.status, 0, `install_man_page failed:\nstdout:\n${res.stdout}\nstderr:\n${res.stderr}`);

  const installedMan = path.join(xdgData, 'man', 'man1', 'hm.1');
  assert.equal(fs.readFileSync(installedMan, 'utf8'), manContent, 'Installed man page must match bundled man/hm.1');
  assert.match(res.stdout, /NOTICE=.*\/man\/man1\/hm\.1/);

  // Updating an existing harness-mgr-owned man page succeeds
  const oldOwned = '.TH HM 1 "harness-mgr 2.6.0" "harness-mgr" "User Commands"\n.SH NAME\nhm\n';
  fs.writeFileSync(installedMan, oldOwned, 'utf8');
  const upgradeRes = spawnSync(
    bashBin,
    ['-c', constantBashScript, '_', toBashPath(homeDir), toBashPath(xdgData), toBashPath(libFile), toBashPath(appDir), '0'],
    {
      cwd: tmp,
      encoding: 'utf8',
      shell: false,
      windowsHide: true,
      timeout: 60_000,
    }
  );
  assert.equal(upgradeRes.status, 0, upgradeRes.stderr);
  assert.equal(fs.readFileSync(installedMan, 'utf8'), manContent, 'Owned man page should be upgraded');

  // Unrelated pre-existing hm.1 must NEVER be overwritten (left intact with warning)
  const foreignXdg = path.join(tmp, 'xdg-foreign');
  const foreignManDir = path.join(foreignXdg, 'man', 'man1');
  fs.mkdirSync(foreignManDir, { recursive: true });
  const foreignContent = '.TH HM 1 "2020-01-01" "other-tool" "User Commands"\n.SH NAME\nhm \\- unrelated tool\n';
  const foreignMan = path.join(foreignManDir, 'hm.1');
  fs.writeFileSync(foreignMan, foreignContent, 'utf8');
  const foreignRes = spawnSync(
    bashBin,
    ['-c', constantBashScript, '_', toBashPath(homeDir), toBashPath(foreignXdg), toBashPath(libFile), toBashPath(appDir), '0'],
    {
      cwd: tmp,
      encoding: 'utf8',
      shell: false,
      windowsHide: true,
      timeout: 60_000,
    }
  );
  assert.equal(foreignRes.status, 0, 'install_man_page must be non-fatal when unrelated hm.1 exists');
  assert.equal(fs.readFileSync(foreignMan, 'utf8'), foreignContent, 'Unrelated hm.1 must be preserved intact');
  assert.match(foreignRes.stderr, /not managed by harness-mgr/i);
  assert.match(foreignRes.stdout, /NOTICE=\r?\n/);

  // Non-fatal when man dir path is blocked by a regular file
  const blockedXdg = path.join(tmp, 'xdg-blocked');
  fs.mkdirSync(blockedXdg, { recursive: true });
  fs.writeFileSync(path.join(blockedXdg, 'man'), 'not a directory', 'utf8');
  const blockedRes = spawnSync(
    bashBin,
    ['-c', constantBashScript, '_', toBashPath(homeDir), toBashPath(blockedXdg), toBashPath(libFile), toBashPath(appDir), '0'],
    {
      cwd: tmp,
      encoding: 'utf8',
      shell: false,
      windowsHide: true,
      timeout: 60_000,
    }
  );
  assert.equal(blockedRes.status, 0, 'install_man_page must be non-fatal when destination is not a directory');
  assert.match(blockedRes.stdout, /NOTICE=\r?\n/);
});
