import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  DEFAULT_VIEWPORTS,
  ICON_MODES,
  REPRESENTATIVE_THEMES,
  SCREENS,
  backdropFor,
  buildEvidence,
  buildVariants,
  findTightPuaGlyphs,
  maskIdentity,
  parseGalleryArgs,
  redactFrame,
  runGallery,
  sandboxEnv,
} from '../../scripts/ux-gallery.mjs';
import { buildDiscoverCatalog } from '../../src/discover.js';
import { BUILTIN_THEMES } from '../../src/themes.js';

const ROOT = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'hm-448-')));
after(() => fs.rmSync(ROOT, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 }));
const out = (name) => path.join(ROOT, name);

// Built at runtime so no home-path literal sits in the repository.
const homePath = ['', 'Users', 'zed-person', 'bin'].join('/');

test('default matrix covers dark + light themes, all icon modes, NO_COLOR, and the three viewports', () => {
  const modes = REPRESENTATIVE_THEMES.map((id) => BUILTIN_THEMES.find((t) => t.id === id).mode);
  assert.deepEqual([...new Set(modes)].sort(), ['dark', 'light']);
  const variants = buildVariants();
  for (const icons of ICON_MODES) {
    for (const theme of REPRESENTATIVE_THEMES) {
      assert.ok(variants.some((v) => v.theme === theme && v.icons === icons && !v.noColor));
    }
    assert.ok(variants.some((v) => v.noColor && v.icons === icons));
  }
  assert.deepEqual([...DEFAULT_VIEWPORTS], ['60x18', '110x32', '140x40']);
  assert.ok(SCREENS.some((s) => s.tab) && SCREENS.some((s) => s.modal));
  assert.ok(!SCREENS.some((s) => s.modal === 'ps' || s.modal === 'remote-info'));
});

test('light themes get a light terminal backdrop', () => {
  for (const theme of BUILTIN_THEMES.filter((t) => t.mode === 'light')) {
    assert.ok(parseInt(backdropFor(theme.id).background.slice(1, 3), 16) > 200, theme.id);
  }
  assert.ok(parseInt(backdropFor('copper-slate').background.slice(1, 3), 16) < 60);
});

test('parseGalleryArgs validates input', () => {
  const opts = parseGalleryArgs(['--out', 'x', '--themes', 'all', '--icons', 'ascii', '--screens', 'help', '--no-no-color']);
  assert.equal(opts.variants.length, BUILTIN_THEMES.length);
  assert.deepEqual(opts.screens.map((s) => s.id), ['help']);
  for (const argv of [
    [],
    ['--out'],
    ['--out', 'x', '--themes', 'nope'],
    ['--out', 'x', '--icons', ','],
    ['--out', 'x', '--viewports', '10x10'],
    ['--out', 'x', '--screens', 'ps'],
    ['--out', 'x', '--bogus'],
    ['evidence', '--gallery', 'x'],
  ]) {
    assert.throws(() => parseGalleryArgs(argv), { exitCode: 2 }, argv.join(' '));
  }
  assert.equal(parseGalleryArgs(['--help']).help, true);
});

test('findTightPuaGlyphs reports only glyphs that touch the next cell, by terminal column', () => {
  assert.deepEqual(findTightPuaGlyphs('\uf000 ok\n│\uf001│\n\uf002'), [{ row: 2, col: 2, codepoint: 'U+F001' }]);
  assert.deepEqual(findTightPuaGlyphs('界\uf001x'), [{ row: 1, col: 3, codepoint: 'U+F001' }]);
});

test('redactFrame masks identity and home names without moving columns', () => {
  assert.equal(maskIdentity('Zed-Person@box7 |', ['zed-person', 'box7']), '**********@**** |');
  const raw = `\x1b[31m│ ${homePath} │\x1b[0m`;
  const frame = redactFrame(raw, []);
  assert.equal(frame.degraded, false);
  assert.ok(!frame.ansi.includes('zed-person'));
  assert.equal(frame.ansi.length, raw.length);
  assert.match(frame.ansi, /\x1b\[31m/);
});

const secret = () => ['sk', 'ant', 'api03', 'a1B2'.repeat(10)].join('-');

test('redactFrame drops colors when a secret survives', () => {
  const frame = redactFrame(`\x1b[31mkey ${secret()}\x1b[0m`, []);
  assert.equal(frame.degraded, true);
  assert.ok(!frame.ansi.includes(secret()) && !frame.text.includes(secret()));
});

test('masking matches names split by color changes and keeps wide-character cell width', () => {
  assert.equal(maskIdentity('ali\x1b[31mce\x1b[0m!', ['alice']), '***\x1b[31m**\x1b[0m!');
  assert.equal(maskIdentity('|李明強|', ['李明強']), '|******|');
  const split = redactFrame(`${['', 'Users', 'zed'].join('/')}\x1b[2m-person\x1b[0m/x`, []);
  assert.ok(!split.text.includes('zed') && !split.text.includes('person'), split.text);
});

test('sandboxEnv unsets everything outside the allowlist, PATH included', () => {
  const caller = { PATH: 'p', Path: 'q', HM_BACKUP_DIR: 'x', CLAUDE_CONFIG_DIR: 'y', FORCE_COLOR: '1', LANG: 'C' };
  const env = sandboxEnv({ noColor: false }, caller);
  for (const key of ['PATH', 'Path', 'HM_BACKUP_DIR', 'CLAUDE_CONFIG_DIR', 'FORCE_COLOR', 'NO_COLOR']) {
    assert.equal(env[key], undefined, key);
  }
  assert.ok(!('LANG' in env));
  assert.equal(sandboxEnv({ noColor: true }, {}).NO_COLOR, '1');
});

function fakeSession({ failScreen, log }) {
  return async ({ variant }) => {
    let size = { cols: 60, rows: 18 };
    let view = 'installed';
    let modal = null;
    return {
      async call(method, params = {}) {
        if (method === 'state') return { loading: false, busy: false, activeModal: modal };
        if (method === 'resize') {
          size = { cols: params.cols, rows: params.rows };
          return size;
        }
        if (method === 'action') {
          if (params.action === 'dismiss') modal = null;
          if (params.action === 'tab') view = params.value;
          if (params.action === 'open-modal') {
            if (params.value === failScreen) throw new Error(`cannot open ${homePath}`);
            modal = params.value;
          }
          return { activeModal: modal };
        }
        const label = `${modal || view} ${homePath} \`\`\``;
        return { ...size, text: variant.noColor ? label : `\x1b[32m${label}\x1b[0m` };
      },
      async stop() {
        log.push(variant.id);
      },
    };
  };
}

const sweep = (name, extra = {}) => {
  const stopped = [];
  return runGallery({
    outDir: out(name),
    variants: buildVariants({ themes: ['catppuccin-latte'], icons: ['ascii'] }),
    viewports: ['60x18', '110x32'],
    screens: SCREENS.filter((s) => ['installed', 'help', 'theme'].includes(s.id)),
    startSession: fakeSession({ failScreen: extra.failScreen, log: stopped }),
    renderPng: async (_ansi, file) => fs.writeFileSync(file, 'PNG-bytes', { mode: 0o600 }),
    identityTokens: [],
    nerdFont: false,
    ...extra,
  }).then((manifest) => ({ manifest, stopped }));
};

test('runGallery writes redacted frames, geometry, a self-contained gallery, and private files', async () => {
  const { manifest, stopped } = await sweep('ok');
  assert.equal(manifest.frames.length, 12);
  assert.deepEqual(manifest.failures, []);
  assert.deepEqual(stopped, ['catppuccin-latte.ascii', 'no-color.ascii']);
  const frame = manifest.frames[0];
  assert.deepEqual(Object.keys(frame.files).sort(), ['ansi', 'geometry', 'png', 'svg', 'text']);
  for (const rel of Object.values(frame.files)) {
    const file = path.join(out('ok'), rel);
    assert.ok(!fs.readFileSync(file, 'utf8').includes('zed-person'), rel);
    if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600, rel);
  }
  assert.match(fs.readFileSync(path.join(out('ok'), frame.files.svg), 'utf8'), /fill="#eff1f5"/);
  assert.equal(manifest.frames.some((f) => f.colorLeak), false);
  const html = fs.readFileSync(path.join(out('ok'), 'index.html'), 'utf8');
  assert.match(html, /data:image\/png;base64,/);
  assert.match(html, /data:image\/svg\+xml;base64,/);
  assert.match(html, /No Nerd Font is installed/);
  assert.doesNotMatch(html, /<script|src="(?!data:)|zed-person/);
});

test('runGallery records a failed screen, keeps going, and refuses a non-empty directory', async () => {
  const { manifest } = await sweep('partial', { failScreen: 'help', png: false });
  assert.equal(manifest.frames.length, 8);
  assert.equal(manifest.failures.length, 4);
  assert.ok(!JSON.stringify(manifest).includes('zed-person'));
  await assert.rejects(sweep('partial'), /new or empty/);
});

test('runGallery flags color that appears under NO_COLOR', async () => {
  const { manifest } = await sweep('leak', {
    png: false,
    startSession: async () => ({
      call: async (method) =>
        method === 'screen' ? { cols: 60, rows: 18, text: `\x1b[1;31mred ${secret()}\x1b[0m` } : { activeModal: 'x' },
      stop: async () => {},
    }),
  });
  const noColor = manifest.frames.filter((f) => f.noColor);
  assert.ok(noColor.length && noColor.every((f) => f.colorLeak && f.redactionDegraded));
});

test('runGallery trusts the server color flag when redaction already dropped colors', async () => {
  const { manifest } = await sweep('server-flag', {
    png: false,
    startSession: async () => ({
      call: async (method) => (method === 'screen' ? { cols: 60, rows: 18, text: 'plain', hasColor: true } : { activeModal: 'x' }),
      stop: async () => {},
    }),
  });
  assert.deepEqual(manifest.failures, []);
  assert.equal(manifest.frames.length, 12);
  assert.ok(manifest.frames.filter((f) => f.noColor).every((f) => f.colorLeak && f.redactionDegraded));
  assert.ok(manifest.frames.filter((f) => !f.noColor).every((f) => !f.colorLeak && f.redactionDegraded));
});

test('runGallery records a modal or scan that never settles instead of saving it', async () => {
  const stuck = (state) => async () => ({
    call: async (method) => (method === 'screen' ? { cols: 60, rows: 18, text: 'x' } : state),
    stop: async () => {},
  });
  const modal = await sweep('stuck-modal', { png: false, settleTimeoutMs: 1, startSession: stuck({ activeModal: null }) });
  assert.deepEqual([...new Set(modal.manifest.frames.map((f) => f.screen))], ['installed']);
  assert.match(modal.manifest.failures[0].error, /Timed out waiting for the help modal/);
  const scan = await sweep('stuck-scan', { png: false, settleTimeoutMs: 1, startSession: stuck({ busy: true }) });
  assert.equal(scan.manifest.frames.length, 0);
  assert.match(scan.manifest.failures[0].error, /become idle/);
});

test('runGallery captures a repeated viewport once', async () => {
  const { manifest } = await sweep('dupes', { png: false, viewports: ['60x18', '60x18'] });
  assert.equal(new Set(manifest.frames.map((f) => f.id)).size, manifest.frames.length);
  assert.equal(manifest.frames.length, 6);
});

test('buildEvidence quotes the captured frame and rejects edited files', async () => {
  const { manifest } = await sweep('evidence');
  const id = 'catppuccin-latte.ascii.60x18.help';
  const md = buildEvidence(out('evidence'), id, { rows: '1-1', assetBaseUrl: 'https://example.invalid/ux/' });
  assert.match(md, /````text\nhelp .* ```/, 'fence must be longer than backticks in the frame');
  assert.match(md, /\\x1b\[32m/);
  assert.match(md, /!\[.* png\]\(https:\/\/example\.invalid\/ux\/catppuccin-latte\.ascii\.60x18\.help\.png\)/);
  assert.ok(!md.includes('\x1b') && !md.includes('zed-person'));
  assert.throws(() => buildEvidence(out('evidence'), 'missing'), /Unknown frame/);
  assert.throws(() => buildEvidence(out('evidence'), id, { rows: '9-2' }), /Invalid --rows/);
  assert.throws(() => buildEvidence(out('evidence'), id, { assetBaseUrl: 'http://x' }), /https/);
  const frame = manifest.frames.find((f) => f.id === id);
  fs.writeFileSync(path.join(out('evidence'), frame.files.text), 'hand-typed mockup\n');
  assert.throws(() => buildEvidence(out('evidence'), id), /changed after capture/);
});

test('real headless sessions: resize applies, themes color the frame, NO_COLOR does not', { timeout: 180_000 }, async () => {
  const manifest = await runGallery({
    outDir: out('real'),
    variants: buildVariants({ themes: ['catppuccin-latte'], icons: ['ascii'] }),
    viewports: ['60x18', '110x32'],
    screens: SCREENS.filter((s) => ['installed', 'help'].includes(s.id)),
    png: false,
    nerdFont: false,
    identityTokens: [],
  });
  assert.deepEqual(manifest.failures, []);
  assert.equal(manifest.frames.length, 8);
  for (const frame of manifest.frames) {
    const read = (kind) => fs.readFileSync(path.join(out('real'), frame.files[kind]), 'utf8');
    const geometry = JSON.parse(read('geometry'));
    assert.equal(`${geometry.cols}x${geometry.rows}`, frame.viewport);
    assert.equal(frame.colorLeak, false, frame.id);
    assert.equal(/\x1b\[38;2;/.test(read('ansi')), !frame.noColor, frame.id);
    assert.match(read('text'), frame.screen === 'help' ? /Help|Keyboard|Shortcuts/i : /Claude Code/, frame.id);
    assert.equal(frame.redactionDegraded, false, frame.id);
  }
});

test('buildDiscoverCatalog with hostProbes: false ignores what is installed on this machine', () => {
  // The running Node binary guarantees one command that the probe can find.
  const registry = { utilities: [{ id: 'util-node', name: 'Node', checkCmd: path.basename(process.execPath), platforms: ['windows', 'macos', 'linux'] }] };
  const node = (opts) => buildDiscoverCatalog({}, { registry, ...opts }).find((i) => i.id === 'util-node');
  const saved = process.env.PATH;
  process.env.PATH = path.dirname(process.execPath);
  try {
    assert.equal(node({ hostProbes: false }).alreadyInstalled, false);
    assert.equal(node({}).alreadyInstalled, true);
  } finally {
    if (saved === undefined) delete process.env.PATH;
    else process.env.PATH = saved;
  }
});
