// Regression tests for #588: a modal covering part of a home path left the rest of the username in
// `screen` output, because redaction only ran on the composited frame.

import test from 'node:test';
import assert from 'node:assert/strict';
import { scrubPlainScreenFrame } from '../../src/remote/server.js';
import { renderFrame } from '../../src/tui/render.js';
import { createInitialTuiState } from '../../src/tui/state.js';
import { stripAnsi, visibleLength, setIconMode } from '../../src/ansi.js';

// Synthetic usernames whose letter pairs never occur in UI text.
const USER = 'zzqjxvkw';
const HOMES = [`/Users/${USER}`, `/home/${USER}`, `C:\\Users\\${USER}`];

function withHome(home, fn) {
  const saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  try {
    return fn();
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

const borderColumns = (line) => {
  const cols = [];
  let col = 0;
  for (const ch of line) {
    if ('│┃║|'.includes(ch)) cols.push(col);
    col += visibleLength(ch);
  }
  return cols;
};

function assertSameLayout(out, row) {
  assert.equal(visibleLength(out), visibleLength(row), JSON.stringify(out));
  assert.deepEqual(borderColumns(out), borderColumns(row), JSON.stringify(out));
}

for (const iconMode of ['unicode', 'ascii']) test(`#588 a modal never exposes part of a backdrop home path, at any offset (${iconMode})`, (t) => {
  setIconMode(iconMode);
  t.after(() => setIconMode('unicode'));
  for (const home of HOMES) {
    withHome(home, () => {
      for (let indent = 0; indent < 70; indent += 1) {
        const name = `${' '.repeat(indent % 7)}${`${home}/s `.repeat(8)}`.slice(indent % 7);
        const state = createInitialTuiState({
          tab: 0,
          showHelp: true,
          harnesses: [{ id: 'x', name, description: name, installed: true }],
        });
        const cols = 80 + indent;
        const frame = stripAnsi(renderFrame(state, cols, 30, {}));
        const screen = scrubPlainScreenFrame(frame);
        assert.doesNotMatch(screen, /zz|zq|qj|jx|xv|vk|kw/, `${home} cols=${cols}\n${screen}`);
      }
    });
  }
});

test('#588 `screen` scrubber redacts a home path already clipped on the left', () => {
  for (const home of HOMES) {
    withHome(home, () => {
      // Every cut that still leaves at least three username characters.
      for (let cut = 1; cut <= home.length - 3; cut += 1) {
        for (const gap of ['', ' ']) {
          const row = `│ modal │${gap}${home.slice(cut)}/.agents/skills   │ ok │`;
          const out = scrubPlainScreenFrame(row);
          assert.ok(!out.includes(home.slice(Math.max(cut, home.length - USER.length))), `cut=${cut} ${out}`);
          assertSameLayout(out, row);
        }
      }
    });
  }
});

test('#588 `screen` scrubber redacts a home path truncated inside the username', () => {
  for (const home of HOMES) {
    withHome(home, () => {
      for (let n = 1; n <= USER.length; n += 1) {
        const clipped = home.slice(0, home.length - USER.length + n);
        for (const end of ['…', '...', '│', ' │']) {
          const row = `│ Path ${clipped}${end} next   │`;
          const out = scrubPlainScreenFrame(row);
          assert.ok(!out.includes(clipped), `n=${n} end=${end} ${out}`);
          assertSameLayout(out, row);
        }
      }
    });
  }
});

test('#588 ASCII icon mode clip edges (`.`, `+`, `#`) do not expose the username', () => {
  withHome(`/Users/${USER}`, () => {
    for (const row of [
      `| mcp /Users/zzqjxvk. claude |`,
      `| mcp /Users/zz. claude |`,
      `| x /Users/zzq+- Bug Report -+`,
      `+- Bug Report -+qjxvkw.     |`,
      `| mcp /Users/zzqjxv#`,
      `| modal |   qjxvkw/file |`,
      `| …qjxvkw/.config |`,
      `| ...qjxvkw/.config |`,
    ]) {
      const out = scrubPlainScreenFrame(row);
      assert.doesNotMatch(out, /zz|zq|qj|jx|xv|vk|kw/, `${row} -> ${out}`);
      assert.equal(visibleLength(out), visibleLength(row), out);
    }
  });
});

test('#588 clipped-path redaction leaves ordinary text alone', () => {
  for (const home of HOMES) {
    withHome(home, () => {
      for (const row of [
        '│users can list items │sers │ome │',
        '│src/redaction.js   │docs/users/guide.md │',
        '│ cd /Users/… │ /home/otherperson/x │',
        '│Users/otherperson/x │ kw/ │',
      ]) {
        assert.equal(scrubPlainScreenFrame(row), row);
      }
    });
  }
});

test('#588 a username that is an ordinary word, or a prefix of another name, is not over-redacted', () => {
  for (const [home, rows] of [
    ['/home/dev', ['│ dev dependencies │', '│ dev  panel │']],
    ['/root', ['| oot |', '│ root cause │']],
    ['/home/admin', ['│ min version 2 │', '│ admin  panel │', '│ /home/admin.old/x │']],
    ['/Users/james', ['│ /Users/j.doe/x │', '│james.smith@x │']],
  ]) {
    withHome(home, () => {
      for (const row of rows) assert.equal(scrubPlainScreenFrame(row), row);
    });
  }
});
