import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const SAVED_ENV = {
  COLORTERM: process.env.COLORTERM,
  NO_COLOR: process.env.NO_COLOR,
  HM_NO_COLOR: process.env.HM_NO_COLOR,
};

process.env.COLORTERM = 'truecolor';
delete process.env.NO_COLOR;
delete process.env.HM_NO_COLOR;

const {
  compositeCenteredOverlay,
  getIconMode,
  getTheme,
  isColorEnabled,
  renderBox,
  setColorEnabled,
  setIconMode,
  setTheme,
  visibleLength,
} = await import('../../src/ansi.js');
const { reloadThemes } = await import('../../src/themes.js');

after(() => {
  for (const [k, v] of Object.entries(SAVED_ENV)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

const DARK_SHADOW_SGR = '\x1b[48;2;14;16;22m\x1b[38;2;58;62;74m';
const LATTE_SHADOW_SGR = '\x1b[48;2;204;208;218m\x1b[38;2;140;143;161m';
const GRUVBOX_LIGHT_SHADOW_SGR = '\x1b[48;2;235;219;178m\x1b[38;2;146;131;116m';

function buildFixture(width = 60, height = 18) {
  const bgLines = Array.from({ length: height }, (_, i) => {
    if (i === height - 1) return `╰${'─'.repeat(width - 2)}╯`;
    return `│ Row ${String(i).padStart(2, '0')} ${'·'.repeat(Math.max(0, width - 11))} │`;
  });
  const modalLines = renderBox({
    title: 'Backups',
    width: 44,
    height: 10,
    content: [' Snapshot 1', ' Snapshot 2', '', ' Press Esc to close'],
    focused: true,
  });
  return { bgLines, modalLines };
}

test('#592: light themes render subtle palette-matched modal drop shadows instead of near-black bars', () => {
  const prevTheme = getTheme().id;
  const prevColor = isColorEnabled();
  const prevIcons = getIconMode();
  try {
    setColorEnabled(true);
    setIconMode('unicode');

    // Repro: catppuccin-latte, truecolor, 60x18
    setTheme('catppuccin-latte');
    const { bgLines, modalLines } = buildFixture(60, 18);
    const latteComp = compositeCenteredOverlay(bgLines, modalLines, 60, 18, { withMeta: true });
    assert.equal(latteComp.lines.length, 18);
    for (const row of latteComp.lines) {
      assert.equal(visibleLength(row), 60);
      assert.equal(row.includes(DARK_SHADOW_SGR), false, 'catppuccin-latte must not emit dark shadow RGB');
    }
    const bottomShadowRow = latteComp.lines[latteComp.topPad + latteComp.modalH];
    const rightShadowRow = latteComp.lines[latteComp.topPad + 1];
    assert.ok(bottomShadowRow.includes(LATTE_SHADOW_SGR), 'bottom shadow strip must use catppuccin-latte light shadow');
    assert.ok(rightShadowRow.includes(LATTE_SHADOW_SGR), 'right shadow edge must use catppuccin-latte light shadow');

    // Gruvbox Light uses its own warm parchment shadow
    setTheme('gruvbox-light');
    const gruvComp = compositeCenteredOverlay(bgLines, modalLines, 60, 18, { withMeta: true });
    for (const row of gruvComp.lines) {
      assert.equal(visibleLength(row), 60);
      assert.equal(row.includes(DARK_SHADOW_SGR), false, 'gruvbox-light must not emit dark shadow RGB');
    }
    assert.ok(
      gruvComp.lines[gruvComp.topPad + gruvComp.modalH].includes(GRUVBOX_LIGHT_SHADOW_SGR),
      'gruvbox-light shadow must use warm parchment palette colors'
    );
  } finally {
    setTheme(prevTheme);
    setColorEnabled(prevColor);
    setIconMode(prevIcons);
  }
});

test('#592: custom light theme without light selBg falls back to light-neutral shadow', () => {
  const prevTheme = getTheme().id;
  const prevColor = isColorEnabled();
  const prevIcons = getIconMode();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-light-shadow-592-'));
  try {
    fs.writeFileSync(
      path.join(tmpDir, 'minimal-light.json'),
      JSON.stringify({
        id: 'minimal-light',
        name: 'Minimal Light',
        mode: 'light',
        palette: {
          text: '#222222',
        },
      }),
      { mode: 0o600 }
    );
    reloadThemes({ themesDir: tmpDir });
    setColorEnabled(true);
    setIconMode('unicode');
    setTheme('minimal-light');

    const { bgLines, modalLines } = buildFixture(60, 18);
    const comp = compositeCenteredOverlay(bgLines, modalLines, 60, 18, { withMeta: true });
    const bottomShadowRow = comp.lines[comp.topPad + comp.modalH];
    assert.equal(bottomShadowRow.includes(DARK_SHADOW_SGR), false);
    assert.ok(
      bottomShadowRow.includes('\x1b[48;2;204;208;218m'),
      'custom light theme with dark fallback selBg must use light-neutral shadow background'
    );
  } finally {
    reloadThemes({ themesDir: path.join(tmpDir, 'nonexistent') });
    setTheme(prevTheme);
    setColorEnabled(prevColor);
    setIconMode(prevIcons);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('#592: dark themes and NO_COLOR output remain unchanged', () => {
  const prevTheme = getTheme().id;
  const prevColor = isColorEnabled();
  const prevIcons = getIconMode();
  try {
    setColorEnabled(true);
    setIconMode('unicode');
    const { bgLines, modalLines } = buildFixture(60, 18);

    for (const darkId of ['copper-slate', 'catppuccin-mocha']) {
      setTheme(darkId);
      const comp = compositeCenteredOverlay(bgLines, modalLines, 60, 18, { withMeta: true });
      const bottomShadowRow = comp.lines[comp.topPad + comp.modalH];
      const rightShadowRow = comp.lines[comp.topPad + 1];
      assert.ok(bottomShadowRow.includes(DARK_SHADOW_SGR), `${darkId} bottom shadow must remain unchanged`);
      assert.ok(rightShadowRow.includes(DARK_SHADOW_SGR), `${darkId} right shadow must remain unchanged`);
    }

    // NO_COLOR produces identical zero-ANSI output on light and dark themes
    setColorEnabled(false);
    setTheme('catppuccin-latte');
    const noColorModal = renderBox({ title: 'Backups', width: 44, height: 10, content: [' Snapshot 1'], focused: true });
    const latteNoColor = compositeCenteredOverlay(bgLines, noColorModal, 60, 18);
    setTheme('copper-slate');
    const darkNoColor = compositeCenteredOverlay(bgLines, noColorModal, 60, 18);
    assert.deepEqual(latteNoColor, darkNoColor, 'NO_COLOR output must be identical across light and dark themes');
    for (const row of latteNoColor) {
      assert.equal(row.includes('\x1b'), false, 'NO_COLOR must emit zero ANSI escapes');
      assert.equal(visibleLength(row), 60);
    }
  } finally {
    setTheme(prevTheme);
    setColorEnabled(prevColor);
    setIconMode(prevIcons);
  }
});
