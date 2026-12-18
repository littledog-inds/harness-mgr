import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { stripAnsi, visibleLength } from '../../src/ansi.js';
import { wrapIndentedText } from '../../src/cli/layout.js';
import { formatProjectAuditText } from '../../src/project-audit.js';
import {
  generatePwshCompletion,
  generateBashCompletion,
  generateZshCompletion,
} from '../../src/cli/completion.js';
import { buildDoctorMasterPanel } from '../../src/tui/doctor.js';
import { rmTemp } from '../helpers/rm-temp.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const BIN_PATH = path.join(REPO_ROOT, 'bin', 'hm.js');

function makeTempDir(prefix = 'hm-330-') {
  const raw = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  return fs.realpathSync.native(raw);
}

test('#330: wrapIndentedText sanitizes control/OSC sequences even on single-line fast path', () => {
  const lines = wrapIndentedText('safe\x1b]0;evil-title\x07\x1b[31mpath', 80, { indent: 2 });
  assert.equal(lines.length, 1);
  assert.equal(lines[0].includes('\x1b'), false);
  assert.equal(lines[0].includes('\x07'), false);
  assert.ok(lines[0].includes('safe'));
});

test('#330: formatProjectAuditText wraps cleanly within COLUMNS=60 and sanitizes untrusted repo text', () => {
  const rendered = formatProjectAuditText(
    {
      mode: 'project',
      ci: true,
      cwd: '/tmp/very-long-workspace-path/with/\x1b]0;pwn\x07nested/directories/project-name',
      ok: false,
      items: [
        {
          severity: 'error',
          title: 'Secret leak in \x1b[31mconfig.json',
          relPath: '.cursor/mcp.json',
          line: 12,
          detail: 'Move this secret into an environment variable and rotate the exposed credential immediately.',
        },
      ],
      gitignore: {
        suggestedPatterns: [
          '.claude/settings.local.json',
          'very/deeply/nested/local-agent-directory/memory-bank-cache-notes.local.md',
        ],
      },
      summary: { errors: 1, warnings: 0, info: 0, filesChecked: 4 },
    },
    { cols: 60 }
  );
  assert.equal(rendered.includes('\x1b]0;'), false, 'OSC sequences must be stripped');
  assert.equal(rendered.includes('\x07'), false, 'BEL must be stripped');
  for (const line of rendered.split('\n')) {
    assert.ok(
      visibleLength(line) <= 60,
      `formatProjectAuditText line exceeded 60 cols (${visibleLength(line)}): ${stripAnsi(line)}`
    );
  }
});

test('#330: hm --help surfaces v2.9.0 doctor and rules flags, and completions cover --cwd and --format', () => {
  const helpOut = execFileSync(process.execPath, [BIN_PATH, '--help'], {
    encoding: 'utf8',
    env: { ...process.env, NO_COLOR: '1' },
  });
  assert.match(helpOut, /hm doctor[^\n]*--live/);
  assert.match(helpOut, /hm doctor[^\n]*--project/);
  assert.match(helpOut, /hm rules[^\n]*--budget/);
  assert.match(helpOut, /hm rules[^\n]*--cwd/);

  const pwsh = generatePwshCompletion();
  assert.ok(pwsh.includes("if ($prevToken -eq '--format')"));
  assert.ok(pwsh.includes("$tok -eq '--cwd'"));
  assert.ok(pwsh.includes("$tok -eq '--format'"));

  const bash = generateBashCompletion();
  assert.ok(bash.includes('"$prev" == "--format"'));
  assert.ok(bash.includes('text json github md'));
  assert.ok(bash.includes('--cwd|--format'));

  const zsh = generateZshCompletion();
  assert.ok(zsh.includes(':format:(text json github md)'));
  assert.ok(zsh.includes(':directory:_directories'));
});

test('#330: hm doctor --project and hm doctor --fix --dry-run respect COLUMNS=60 and ASCII glyphs off-TTY', () => {
  const tmp = makeTempDir('hm-330-cli-');
  const home = path.join(tmp, 'home');
  const repo = path.join(tmp, 'repo');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(repo, { recursive: true });
  try {
    const env = {
      ...process.env,
      HOME: home,
      USERPROFILE: home,
      HM_CONFIG_DIR: path.join(tmp, 'cfg'),
      COLUMNS: '60',
      NO_COLOR: '1',
    };
    const projOut = execFileSync(process.execPath, [BIN_PATH, 'doctor', '--project', '--cwd', repo], {
      encoding: 'utf8',
      env,
    });
    for (const line of projOut.split(/\r?\n/)) {
      assert.ok(
        visibleLength(line) <= 60,
        `hm doctor --project line exceeded 60 cols (${visibleLength(line)}): ${line}`
      );
    }

    const fixOut = execFileSync(process.execPath, [BIN_PATH, 'doctor', '--fix', '--dry-run', '--ascii'], {
      encoding: 'utf8',
      env,
    });
    assert.equal(fixOut.includes('✓'), false, 'ASCII/piped dry-run must not emit ✓');
    assert.equal(fixOut.includes('✗'), false, 'ASCII/piped dry-run must not emit ✗');
    for (const line of fixOut.split(/\r?\n/)) {
      assert.ok(
        visibleLength(line) <= 60,
        `hm doctor --fix --dry-run line exceeded 60 cols (${visibleLength(line)}): ${line}`
      );
    }
  } finally {
    rmTemp(tmp);
  }
});

test('#330: TUI doctorKindBadge assigns semantic labels for new v2.9.0 diagnostic kinds', () => {
  const lines = buildDoctorMasterPanel(
    {
      tabFilter: { doctor: 'all' },
      selected: [0, 0, 0, 0],
      selectedKey: [null, null, null, null],
      scrollOffset: [0, 0, 0, 0],
      filter: '',
      doctorDiagnostics: {
        items: [
          { key: 'k1', kind: 'hm-shadowed', severity: 'warn', title: 'Shadowed hm' },
          { key: 'k2', kind: 'gitignore-leak', severity: 'warn', title: 'Unignored local file' },
          { key: 'k3', kind: 'mcp-live-error', severity: 'error', title: 'Dead MCP' },
          { key: 'k4', kind: 'live-auth-expired', severity: 'error', title: 'Expired auth' },
        ],
      },
    },
    100,
    20
  );
  const joined = lines.map((l) => stripAnsi(l || '')).join('\n');
  assert.ok(joined.includes('hm'), 'hm-shadowed should render semantic hm badge');
  assert.ok(joined.includes('git'), 'gitignore-leak should render semantic git badge');
  assert.ok(joined.includes('mcp'), 'mcp-live-error should render semantic mcp badge');
  assert.ok(joined.includes('auth'), 'live-auth-expired should render semantic auth badge');
});
