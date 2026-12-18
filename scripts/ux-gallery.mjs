#!/usr/bin/env node
// Vision-in-the-loop UX QA sweep (#448, #755): capture every registered TUI surface in UX_SURFACES
// across themes, icon modes, viewports, NO_COLOR, and deterministic fixtures into redacted
// ANSI/SVG/PNG + geometry JSON + UX invariant metrics and a self-contained HTML gallery.
// Uses the same `resize` + `screen` RPCs and renderer as `hm remote screenshot`.
// Zero runtime npm dependencies (Node >= 20, ESM, shell: false everywhere).

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { visibleLength } from '../src/ansi.js';
import { getAppVersion } from '../src/app-version.js';
import { detectNerdFont } from '../src/fonts.js';
import { readRegularFileNoFollowSafe, writeFileAtomic } from '../src/fs-safe.js';
import { HOME_PATH_RE, findLocalBrowser, redactHomePaths, renderAnsiToPng, renderAnsiToSvg } from '../src/remote/ansi-render.js';
import { startIsolatedSession } from '../src/remote/soak-session.js';
import { BUILTIN_THEMES } from '../src/themes.js';
import { redactSmokeText } from './lib/smoke-remote-core.mjs';
import { JEV_MAX_IMAGE_BYTES, evaluateVisualFrames, findTightPuaGlyphs, runDeterministicFrameChecks } from './lib/ux-gallery-jev-core.mjs';
import { aggregateSurfaceMetrics, evaluateFrameInvariants, restoreAsciiCuts } from './lib/ux-invariants.mjs';
import { UX_FIXTURES, UX_SURFACES } from './lib/ux-surfaces.mjs';

export { UX_FIXTURES, UX_SURFACES, findTightPuaGlyphs };
export const REPRESENTATIVE_THEMES = Object.freeze(['copper-slate', 'catppuccin-latte']);
export const ICON_MODES = Object.freeze(['nerd', 'unicode', 'ascii']);
export const DEFAULT_VIEWPORTS = Object.freeze(['60x18', '110x32', '140x40']);
// Driven directly from UX_SURFACES (#755). Live `ps` and `remote-info` modal RPCs remain excluded.
export const SCREENS = UX_SURFACES;

// Terminal backdrop per theme. The TUI paints on a transparent base, so a light theme is only
// judged fairly on a light terminal.
const BACKDROPS = {
  dark: { background: '#11141c', foreground: '#dee2ea' },
  light: { background: '#fafafa', foreground: '#24292f' },
  'catppuccin-latte': { background: '#eff1f5', foreground: '#4c4f69' },
  'gruvbox-light': { background: '#fbf1c7', foreground: '#3c3836' },
};

const COLOR_SGR_RE = /\x1b\[(?:[0-9;]*;)?(?:3[0-8]|4[0-8]|9[0-7]|10[0-7])(?:;[0-9;]*)?m/;
const NO_NERD_FONT = 'No Nerd Font is installed, so nerd icons render as empty boxes in PNGs. Do not file those as bugs.';
const MASKED_HOME_RE = /(?:(?:\b[A-Za-z]:|\/mnt\/[a-z])?[\\/]+Users[\\/]+|\/home\/)\*+/g;
const SETTLE_POLL_MS = 250;
const SETTLE_TIMEOUT_MS = 60_000;
const ESCAPE_RE = /\x1b(?:\][^\x07\x1b]*(?:\x07|\x1b\\)|\[[0-?]*[ -/]*[@-~]|[@-Z\\-_])/g;
const LOADING_RE = /Loading backup snapshots|checking gh/i;
// The only variables a sandbox session inherits. Anything else (HM_BACKUP_DIR, CLAUDE_CONFIG_DIR,
// tokens) could point it at real data that would then show up in a published image.
const INHERITED_ENV = new Set(
  'SYSTEMROOT SYSTEMDRIVE WINDIR TMPDIR TEMP TMP LANG LC_ALL LC_CTYPE'.split(' ')
);
const PNG_CONCURRENCY = 4;
const CHILD_ENTRY = fileURLToPath(new URL('./lib/ux-gallery-child.mjs', import.meta.url));

const usage = (message) => Object.assign(new Error(message), { code: 'USAGE', exitCode: 2 });
const sha256 = (data) => crypto.createHash('sha256').update(data).digest('hex');
const writePrivate = (file, data) => writeFileAtomic(file, data, { mode: 0o600, tmpPrefix: '.hm-ux' });

export function backdropFor(themeId) {
  if (BACKDROPS[themeId]) return BACKDROPS[themeId];
  const mode = BUILTIN_THEMES.find((t) => t.id === themeId)?.mode;
  return mode === 'light' ? BACKDROPS.light : BACKDROPS.dark;
}

/** One variant per theme × icon mode, plus one `NO_COLOR` variant per icon mode. */
export function buildVariants({ themes = REPRESENTATIVE_THEMES, icons = ICON_MODES, noColor = true } = {}) {
  const variants = themes.flatMap((theme) =>
    icons.map((icon) => ({ id: `${theme}.${icon}`, theme, icons: icon, noColor: false }))
  );
  if (noColor) {
    for (const icon of icons) variants.push({ id: `no-color.${icon}`, theme: themes[0], icons: icon, noColor: true });
  }
  return variants;
}

function parseViewport(spec) {
  const m = /^(\d{2,3})x(\d{2,3})$/.exec(spec);
  const cols = Number(m?.[1]);
  const rows = Number(m?.[2]);
  if (!(cols >= 60 && cols <= 300 && rows >= 18 && rows <= 120)) {
    throw usage(`Invalid viewport "${spec}". Expected COLSxROWS between 60x18 and 300x120.`);
  }
  return { cols, rows, spec };
}

function pickList(raw, name, known) {
  const list = [...new Set(String(raw).split(',').map((s) => s.trim()).filter(Boolean))];
  const bad = list.find((item) => !known.includes(item));
  if (!list.length || bad !== undefined) throw usage(`Invalid ${name} "${bad ?? raw}". Valid: ${known.join(', ')}`);
  return list;
}

function hostIdentityTokens() {
  const names = [os.hostname(), os.hostname().split('.')[0], path.basename(os.homedir())];
  try {
    names.push(os.userInfo().username);
  } catch {
    // Ignore restricted userInfo lookup in hardened environments.
  }
  const generic = new Set(['user', 'users', 'root', 'admin', 'home', 'runner', 'localhost', 'shared', 'default']);
  return [...new Set(names)].filter((n) => n && n.length >= 3 && !generic.has(n.toLowerCase()));
}

const stars = (text) => '*'.repeat(visibleLength(text));

/**
 * Replace ranges of the visible text with `*`, one per terminal cell. `find(plain)` returns
 * `[start, end)` offsets, so a name split by a color change is still matched.
 */
function maskVisible(ansi, find) {
  const index = [];
  let plain = '';
  let at = 0;
  const take = (end) => {
    for (; at < end; at++) {
      index.push(at);
      plain += ansi[at];
    }
  };
  for (const m of ansi.matchAll(ESCAPE_RE)) {
    take(m.index);
    at = m.index + m[0].length;
  }
  take(ansi.length);
  let out = ansi;
  // Right to left, so earlier offsets stay valid.
  for (const [start, end] of find(plain).sort((a, b) => b[0] - a[0])) {
    let to = end;
    while (to > start) {
      let from = to - 1;
      while (from > start && index[from - 1] === index[from] - 1) from--;
      const piece = out.slice(index[from], index[to - 1] + 1);
      out = out.slice(0, index[from]) + stars(piece) + out.slice(index[to - 1] + 1);
      to = from;
    }
  }
  return out;
}

/** Mask this machine's user and host names without moving any column. */
export function maskIdentity(text, tokens = hostIdentityTokens()) {
  return [...tokens]
    .sort((a, b) => b.length - a.length)
    .reduce((out, token) => {
      const re = new RegExp(token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi');
      return maskVisible(out, (plain) => [...plain.matchAll(re)].map((m) => [m.index, m.index + m[0].length]));
    }, text);
}

/**
 * Redacted `{ ansi, text }` for one frame. If the secret scrubber still finds something in the
 * server-redacted text, colors are dropped and only the scrubbed text is kept.
 */
export function redactFrame(rawAnsi, tokens) {
  const ansi = maskVisible(maskIdentity(String(rawAnsi), tokens), (plain) =>
    [...plain.matchAll(HOME_PATH_RE)].map((m) => {
      const end = m.index + m[0].length;
      return [end - m[1].length, end];
    })
  );
  const text = redactHomePaths(ansi);
  // The scrubber would rewrite an already masked home path, so hide those from the check.
  const probe = text.replace(MASKED_HOME_RE, '~');
  const scrubbed = redactSmokeText(probe);
  return scrubbed === probe ? { ansi, text, degraded: false } : { ansi: scrubbed, text: scrubbed, degraded: true };
}

/** Poll until `ready()` resolves true; throw when it never does, so no half-loaded frame is saved. */
async function waitUntil(ready, what, { signal, timeoutMs }) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    signal?.throwIfAborted();
    if (await ready()) return;
    if (Date.now() >= deadline) throw new Error(`Timed out waiting for ${what}.`);
    await new Promise((r) => setTimeout(r, SETTLE_POLL_MS));
  }
}

async function dismissAllModals(call) {
  for (let i = 0; i < 4; i++) {
    const { activeModal } = await call('action', { action: 'dismiss' });
    if (!activeModal) break;
  }
}

async function showScreen(call, screen, wait) {
  // Seeded modals are already open at session start — wait for idle/modal without dismissing.
  if (screen.seedModal) {
    await waitUntil(
      async () => Boolean((await call('state')).activeModal) && !LOADING_RE.test((await call('screen')).text || ''),
      `the ${screen.id} modal`,
      wait
    );
    return;
  }

  await dismissAllModals(call);

  // Pure tab / state view without an active modal.
  if (screen.tab && !screen.modal && !screen.modalId) {
    await call('action', { action: 'tab', value: screen.tab });
    return;
  }

  // Standard RPC-opened modal (backward-compatible path used by existing gallery tests).
  if (screen.modal) {
    await call('action', { action: 'tab', value: screen.tab || 'installed' });
    await call('action', { action: 'open-modal', value: screen.modal });
    // Some modals open after a lazy import, then load their content.
    await waitUntil(
      async () => Boolean((await call('state')).activeModal) && !LOADING_RE.test((await call('screen')).text || ''),
      `the ${screen.id} modal`,
      wait
    );
    return;
  }

  // Keypress-driven modal / action-menu / submenu / confirm / detail-popup.
  await call('action', { action: 'tab', value: screen.tab || 'installed' });
  if (Array.isArray(screen.routeKeys) && screen.routeKeys.length > 0) {
    await call('keys', { keys: [...screen.routeKeys], delayMs: 25 });
  }
  if (screen.modalId) {
    await waitUntil(
      async () => Boolean((await call('state')).activeModal) && !LOADING_RE.test((await call('screen')).text || ''),
      `the ${screen.id} modal`,
      wait
    );
  }
}

/** Environment overrides for a sandbox session: unset everything not in the allowlist, `PATH` included. */
export function sandboxEnv(variant, env = process.env) {
  const unset = Object.keys(env)
    .filter((key) => !INHERITED_ENV.has(key.toUpperCase()))
    .map((key) => [key, undefined]);
  return {
    ...Object.fromEntries(unset),
    PATH: undefined,
    // `undefined` removes a variable. An empty FORCE_COLOR would not: Node warns about it on
    // stderr, and that write kills a detached session whose stderr pipe is already closed.
    FORCE_COLOR: undefined,
    NO_COLOR: variant.noColor ? '1' : undefined,
    TERM: 'xterm-256color',
    COLORTERM: 'truecolor',
  };
}

/** A session over fixed sample data: no host scan, no WSL probe, no network. */
function startGallerySession({ variant, viewport, fixture = 'default', seedModal = null, signal }) {
  return startIsolatedSession({
    cols: viewport.cols,
    rows: viewport.rows,
    signal,
    entry: CHILD_ENTRY,
    viewModeOverride: 'full',
    themeOverride: variant.theme,
    iconOverride: variant.icons,
    env: sandboxEnv(variant),
    prepare: (root) => ({
      cwd: root,
      env: {
        HM_BACKUP_DIR: path.join(root, 'backups'),
        CODEX_HOME: path.join(root, 'home', '.codex'),
        HM_UX_FIXTURE: fixture,
        ...(seedModal ? { HM_UX_SEED_MODAL: seedModal } : {}),
      },
    }),
  });
}

function prepareOutDir(outDir) {
  fs.mkdirSync(outDir, { recursive: true, mode: 0o700 });
  if (fs.readdirSync(outDir).length) throw usage('--out must be a new or empty directory.');
  fs.mkdirSync(path.join(outDir, 'frames'), { mode: 0o700 });
}

/**
 * Group screens into minimal headless sessions by `(fixture, seedModal)` while preserving order.
 */
function groupScreensBySession(screens) {
  const groups = new Map();
  for (const screen of screens) {
    const fixture = screen.fixture || 'default';
    const seedModal = screen.seedModal || null;
    const key = `${fixture}::${seedModal || ''}`;
    if (!groups.has(key)) groups.set(key, { fixture, seedModal, screens: [] });
    groups.get(key).screens.push(screen);
  }
  return [...groups.values()];
}

/**
 * Run the capture sweep. `startSession` and `renderPng` are injectable for tests.
 * A frame that cannot be captured or rendered is recorded in `failures` and the sweep continues.
 */
export async function runGallery({
  outDir,
  variants = buildVariants(),
  viewports = DEFAULT_VIEWPORTS,
  screens = UX_SURFACES,
  png = true,
  jev = false,
  jevApiKey = process.env.TYPESAFE_API_KEY,
  jevFetchImpl = globalThis.fetch,
  jevTimeoutMs,
  metricsOut = null,
  signal,
  startSession = startGallerySession,
  renderPng = renderAnsiToPng,
  identityTokens,
  nerdFont = detectNerdFont().detected,
  settleTimeoutMs = SETTLE_TIMEOUT_MS,
  log = () => {},
}) {
  const sizes = [...new Set(viewports)].map(parseViewport);
  const wait = { signal, timeoutMs: settleTimeoutMs };
  prepareOutDir(outDir);
  const frames = [];
  const failures = [];
  const pending = [];
  const invariantRows = [];
  /** @type {Map<string, any>} */
  const capturedDeterministic = new Map();
  const jevExtraSecrets = typeof jevApiKey === 'string' && jevApiKey.length >= 4 ? [jevApiKey] : [];
  const sessionGroups = groupScreensBySession(screens);
  if (png && !nerdFont && variants.some((v) => v.icons === 'nerd')) log(`warning: ${NO_NERD_FONT}`);

  for (const variant of variants) {
    signal?.throwIfAborted();
    log(`capture ${variant.id}`);
    for (const group of sessionGroups) {
      signal?.throwIfAborted();
      let session;
      try {
        session = await startSession({
          variant,
          viewport: sizes[0],
          fixture: group.fixture,
          seedModal: group.seedModal,
          signal,
        });
        const { call } = session;
        await waitUntil(
          async () => {
            const state = await call('state');
            return !state.loading && !state.busy;
          },
          'the session to become idle',
          wait
        );
        for (const viewport of sizes) {
          await session.call('resize', { cols: viewport.cols, rows: viewport.rows });
          for (const screen of group.screens) {
            const id = `${variant.id}.${viewport.spec}.${screen.id}`;
            try {
              await showScreen(call, screen, wait);
              const shot = await session.call('screen', { ansi: true });
              const captured = redactFrame(shot.text || '', identityTokens);
              const { degraded } = captured;
              const ascii = variant.icons === 'ascii';
              const ansi = ascii ? restoreAsciiCuts(captured.ansi) : captured.ansi;
              const text = ascii ? restoreAsciiCuts(captured.text) : captured.text;
              const dims = { cols: shot.cols, rows: shot.rows };
              const render = { ...dims, ...backdropFor(variant.theme) };
              const colorLeak = variant.noColor && Boolean(shot.hasColor || COLOR_SGR_RE.test(shot.text || ''));
              const plainText = text.replace(/\x1b\[[0-9;]*m/g, '');
              const inv = evaluateFrameInvariants(captured.text, {
                surface: screen,
                ascii,
                viewport: dims,
                noColor: variant.noColor,
                colorLeak,
                identityTokens: identityTokens ?? [],
              });
              const geometry = { ...inv.geometry, tightPuaGlyphs: findTightPuaGlyphs(text) };
              const files = {};
              const save = (kind, ext, data) => {
                files[kind] = `frames/${id}.${ext}`;
                writePrivate(path.join(outDir, files[kind]), data);
              };
              save('ansi', 'ansi', ansi);
              save('text', 'txt', `${plainText}\n`);
              save('svg', 'svg', renderAnsiToSvg(ansi, render));
              save('geometry', 'geometry.json', `${JSON.stringify(geometry, null, 2)}\n`);
              const frame = {
                id,
                variant: variant.id,
                theme: variant.noColor ? null : variant.theme,
                icons: variant.icons,
                noColor: variant.noColor,
                viewport: viewport.spec,
                screen: screen.id,
                fixture: group.fixture,
                kind: screen.kind || 'tab',
                hasModal: Boolean(screen.modal || screen.modalId || screen.seedModal),
                geometryOk: geometry.ok,
                invariantOk: inv.ok,
                metrics: inv.metrics,
                violations: inv.violations,
                tightPuaGlyphs: geometry.tightPuaGlyphs.length,
                // `hasColor` comes from the server's unredacted frame.
                colorLeak,
                // The server also drops every color when it redacts a frame.
                redactionDegraded: degraded || Boolean(shot.hasColor && !COLOR_SGR_RE.test(shot.text || '')),
                files,
              };
              frames.push(frame);
              if (jev) {
                capturedDeterministic.set(
                  id,
                  runDeterministicFrameChecks({
                    plainText,
                    geometry,
                    tightPuaGlyphs: geometry.tightPuaGlyphs,
                    viewport: dims,
                    invariantViolations: inv.violations,
                    colorLeak,
                    redactionLeak: frame.redactionDegraded,
                    extraSecretTokens: jevExtraSecrets,
                  })
                );
              }
              invariantRows.push({
                surfaceId: screen.id,
                kind: screen.kind || 'tab',
                fixture: group.fixture,
                viewport: viewport.spec,
                variant: variant.id,
                metrics: inv.metrics,
                violations: inv.violations,
              });
              if (png) pending.push({ frame, ansi, render });
            } catch (err) {
              signal?.throwIfAborted();
              failures.push({ id, error: redactSmokeText(err?.message || String(err)) });
            }
          }
        }
      } catch (err) {
        signal?.throwIfAborted();
        failures.push({
          id: group.seedModal ? `${variant.id}.${group.fixture}.${group.seedModal}` : variant.id,
          error: redactSmokeText(err?.message || String(err)),
        });
      } finally {
        await session?.stop();
      }
    }
  }

  log(`render ${pending.length} PNG(s)`);
  /** @type {Map<string, string>} */
  const renderedPngHashes = new Map();
  let next = 0;
  const worker = async () => {
    while (next < pending.length) {
      const { frame, ansi, render } = pending[next++];
      signal?.throwIfAborted();
      const rel = `frames/${frame.id}.png`;
      try {
        const rendered = await renderPng(ansi, path.join(outDir, rel), { ...render, ...(jev ? { scale: 1 } : {}), signal });
        if (Buffer.isBuffer(rendered)) renderedPngHashes.set(frame.id, sha256(rendered));
        frame.files.png = rel;
      } catch (err) {
        signal?.throwIfAborted();
        failures.push({ id: frame.id, error: redactSmokeText(err?.message || String(err)) });
      }
    }
  };
  await Promise.all(Array.from({ length: PNG_CONCURRENCY }, worker));

  for (const frame of frames) {
    frame.sha256 = Object.fromEntries(
      Object.entries(frame.files).map(([kind, rel]) => [
        kind,
        kind === 'png' && renderedPngHashes.has(frame.id)
          ? renderedPngHashes.get(frame.id)
          : sha256(fs.readFileSync(path.join(outDir, rel))),
      ])
    );
  }
  let jevOutliers = null;
  if (jev) {
    if (!png) {
      const msg = '--jev skipped because --no-png is set (no PNG screenshots to evaluate).';
      log(`warning: ${msg}`);
      jevOutliers = {
        schema: 'hm-ux-jev-outliers/1',
        mode: 'advisory',
        blocking: false,
        warnings: [msg],
        summary: {
          totalFrames: frames.length,
          evaluatedFrames: 0,
          skippedFrames: frames.length,
          errorFrames: 0,
          missingApiKey: false,
          deterministicFlagged: frames.filter((f) => !f.geometryOk || f.tightPuaGlyphs > 0 || f.invariantOk === false || f.colorLeak).length,
          jevFlagged: 0,
          jevOnlyCatches: 0,
          inputTokens: 0,
          outputTokens: 0,
          estimatedUsd: 0,
          avgLatencyMs: 0,
        },
        outliers: [],
        frames: [],
      };
    } else {
      log(`evaluate ${frames.length} frame(s) with Jev (advisory)`);
      try {
        signal?.throwIfAborted();
        const inputs = frames.map((f) => {
          const pngRel = f.files.png;
          const expectedPngHash = renderedPngHashes.get(f.id) || f.sha256?.png || null;
          const themeMode = f.noColor ? 'no-color' : BUILTIN_THEMES.find((t) => t.id === f.theme)?.mode || 'unknown';
          const deterministic =
            capturedDeterministic.get(f.id) ||
            runDeterministicFrameChecks({
              invariantViolations: f.violations,
              colorLeak: f.colorLeak,
              redactionLeak: true,
            });
          return {
            id: f.id,
            loadPngBuffer: pngRel
              ? () => {
                  const res = readRegularFileNoFollowSafe(path.join(outDir, pngRel), {
                    maxBytes: JEV_MAX_IMAGE_BYTES + 1,
                    skipTruncated: true,
                  });
                  if (res.status !== 'ok' || res.truncated) return null;
                  if (expectedPngHash && sha256(res.bytes) !== expectedPngHash) return null;
                  return res.bytes;
                }
              : undefined,
            deterministic,
            viewport: f.viewport,
            theme: f.theme,
            themeMode,
            screen: f.screen,
            hasModal: Boolean(f.hasModal),
          };
        });
        jevOutliers = await evaluateVisualFrames(inputs, {
          apiKey: jevApiKey,
          fetchImpl: jevFetchImpl,
          timeoutMs: jevTimeoutMs,
          signal,
        });
        signal?.throwIfAborted();
        for (const w of jevOutliers.warnings) log(`warning: ${w}`);
        const byId = new Map(jevOutliers.frames.map((r) => [r.id, r]));
        for (const f of frames) {
          const rec = byId.get(f.id);
          if (rec?.jev) f.jev = rec.jev;
        }
      } catch (err) {
        if (signal?.aborted) throw err;
        const safe = redactSmokeText(err?.message || String(err), { extraTokens: jevApiKey ? [jevApiKey] : [] });
        log(`warning: advisory Jev visual check failed open: ${safe}`);
      }
    }
    if (jevOutliers) {
      try {
        writePrivate(path.join(outDir, 'jev-outliers.json'), `${JSON.stringify(jevOutliers, null, 2)}\n`);
      } catch (err) {
        const safe = redactSmokeText(err?.message || String(err), { extraTokens: jevApiKey ? [jevApiKey] : [] });
        log(`warning: could not write jev-outliers.json (fail-open): ${safe}`);
      }
    }
  }

  const generatedAt = new Date().toISOString();
  const aggregated = aggregateSurfaceMetrics(invariantRows);
  const metricsReport = {
    schema: 'hm-ux-metrics/1',
    date: generatedAt.slice(0, 10),
    generatedAt,
    version: getAppVersion(),
    summary: aggregated.summary,
    surfaces: aggregated.surfaces,
  };
  const manifest = {
    schema: 'hm-ux-gallery/1',
    generatedAt,
    png,
    nerdFont,
    summary: aggregated.summary,
    surfaces: aggregated.surfaces,
    ...(jevOutliers ? { jevOutliers } : {}),
    frames,
    failures,
  };
  writePrivate(path.join(outDir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  writePrivate(path.join(outDir, 'metrics.json'), `${JSON.stringify(metricsReport, null, 2)}\n`);
  if (metricsOut) {
    fs.mkdirSync(path.dirname(path.resolve(metricsOut)), { recursive: true, mode: 0o700 });
    writePrivate(path.resolve(metricsOut), `${JSON.stringify(metricsReport, null, 2)}\n`);
  }
  writeGalleryHtml(manifest, outDir);
  return manifest;
}

const escapeHtml = (s) =>
  String(s).replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]);

/**
 * Single HTML file with every image inlined as a data URI; no scripts, no external requests.
 * Written one figure at a time: with `--themes all` it exceeds Node's maximum string length.
 */
function writeGalleryHtml(manifest, outDir) {
  const tmp = path.join(outDir, `.index.${process.pid}.tmp`);
  const fd = fs.openSync(tmp, 'wx', 0o600);
  try {
    for (const chunk of galleryChunks(manifest, outDir)) fs.writeFileSync(fd, `${chunk}\n`);
    fs.closeSync(fd);
    fs.renameSync(tmp, path.join(outDir, 'index.html'));
  } catch (err) {
    try {
      fs.closeSync(fd);
    } catch {
      // Ignore secondary close error during cleanup.
    }
    fs.rmSync(tmp, { force: true });
    throw err;
  }
}

function* galleryChunks(manifest, outDir) {
  const read = (rel) => fs.readFileSync(path.join(outDir, rel));
  const image = (rel, type, alt) =>
    `<img loading="lazy" alt="${escapeHtml(alt)}" src="data:${type};base64,${read(rel).toString('base64')}">`;
  const failures = manifest.failures.length
    ? `<h2>Failures</h2><ul>${manifest.failures.map((f) => `<li><code>${escapeHtml(f.id)}</code> ${escapeHtml(f.error)}</li>`).join('')}</ul>`
    : '';
  yield [
    '<!doctype html>',
    '<html lang="en"><head><meta charset="utf-8">',
    `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'">`,
    '<title>hm UX gallery</title>',
    '<style>body{font:14px system-ui,sans-serif;margin:24px;background:#777;color:#fff}img{max-width:100%;height:auto}figure{margin:0 0 32px}pre{max-height:320px;overflow:auto;background:#222;padding:8px}strong{color:#ffe08a}</style>',
    '</head><body>',
    `<h1>hm UX gallery</h1><p>${manifest.frames.length} frame(s), ${manifest.failures.length} failure(s), generated ${escapeHtml(manifest.generatedAt)}</p>`,
    manifest.nerdFont ? '' : `<p><strong>${NO_NERD_FONT}</strong></p>`,
    failures,
  ].join('\n');
  let variant = null;
  for (const f of manifest.frames) {
    if (f.variant !== variant) {
      if (variant !== null) yield '</section>';
      variant = f.variant;
      yield `<section><h2>${escapeHtml(variant)}</h2>`;
    }
    const flags = [
      !f.geometryOk && 'geometry problems',
      f.invariantOk === false && `${(f.violations || []).length} UX invariant violation(s)`,
      f.tightPuaGlyphs && `${f.tightPuaGlyphs} tight PUA glyph(s)`,
      f.colorLeak && 'color under NO_COLOR',
      f.redactionDegraded && 'colors dropped by redaction',
      f.jev?.flagged && `Jev advisory outlier (${f.jev.outlierScore.toFixed(2)})`,
    ].filter(Boolean);
    yield [
      `<figure id="${escapeHtml(f.id)}">`,
      `<figcaption><code>${escapeHtml(f.id)}</code>${flags.length ? ` <strong>${escapeHtml(flags.join(' · '))}</strong>` : ''}</figcaption>`,
      f.files.png ? image(f.files.png, 'image/png', `${f.id} PNG`) : '<p>No PNG for this frame.</p>',
      `<details><summary>SVG</summary>${image(f.files.svg, 'image/svg+xml', `${f.id} SVG`)}</details>`,
      `<details><summary>Geometry JSON</summary><pre>${escapeHtml(read(f.files.geometry))}</pre></details>`,
      '</figure>',
    ].join('\n');
  }
  if (variant !== null) yield '</section>';
  yield '</body></html>';
}

/**
 * Markdown evidence for one captured frame, copied from the capture files. Fails if a file no longer
 * matches the manifest hash, so an edited "mockup" cannot be passed off as evidence.
 */
export function buildEvidence(galleryDir, frameId, { rows, assetBaseUrl } = {}) {
  const manifest = JSON.parse(fs.readFileSync(path.join(galleryDir, 'manifest.json'), 'utf8'));
  const frame = manifest.frames.find((f) => f.id === frameId);
  if (!frame) throw usage(`Unknown frame "${frameId}". See manifest.json for frame ids.`);
  const content = {};
  for (const [kind, rel] of Object.entries(frame.files)) {
    const file = path.join(galleryDir, 'frames', path.basename(rel));
    const data = fs.readFileSync(file);
    if (sha256(data) !== frame.sha256[kind]) throw usage(`${path.basename(rel)} changed after capture. Run the sweep again.`);
    content[kind] = data.toString('utf8');
  }
  let first = 1;
  let textLines = content.text.replace(/\n$/, '').split('\n');
  let ansiLines = content.ansi.replace(/\n$/, '').split('\n');
  let last = textLines.length;
  if (rows) {
    const m = /^(\d+)-(\d+)$/.exec(rows);
    first = Number(m?.[1]);
    last = Math.min(Number(m?.[2]), textLines.length);
    if (!(first >= 1 && first <= last)) throw usage(`Invalid --rows "${rows}". Expected FIRST-LAST within the frame.`);
    textLines = textLines.slice(first - 1, last);
    ansiLines = ansiLines.slice(first - 1, last);
  }
  let base = null;
  if (assetBaseUrl) {
    if (!/^https:\/\/[^\s()<>]+$/.test(assetBaseUrl)) throw usage('--asset-base-url must be an https:// URL.');
    base = assetBaseUrl.replace(/\/+$/, '');
  }
  const fence = (body, lang) => {
    const ticks = '`'.repeat(Math.max(3, ...[...body.matchAll(/`+/g)].map((m) => m[0].length + 1)));
    return `${ticks}${lang}\n${body}\n${ticks}`;
  };
  const geometry = JSON.parse(content.geometry);
  const summary = {
    ok: geometry.ok,
    cols: geometry.cols,
    rows: geometry.rows,
    maxLineWidth: geometry.maxLineWidth,
    overflowLines: geometry.overflowLines,
    tornBoxes: geometry.boxes.filter((b) => !b.closed),
    truncations: geometry.truncations.length,
    tightPuaGlyphs: geometry.tightPuaGlyphs.slice(0, 10),
  };
  const assets = ['png', 'svg']
    .filter((kind) => frame.files[kind])
    .map((kind) => {
      const name = path.basename(frame.files[kind]);
      const hash = `\`${name}\` (sha256 \`${frame.sha256[kind]}\`)`;
      return base ? `![${frame.id} ${kind}](${base}/${encodeURIComponent(name)})\n\n${hash}` : `- ${hash}`;
    });
  return [
    `### Evidence: \`${frame.id}\``,
    '',
    `Captured ${manifest.generatedAt} · screen \`${frame.screen}\` · ${frame.viewport} · icons \`${frame.icons}\` · ${frame.noColor ? '`NO_COLOR`' : `theme \`${frame.theme}\``}`,
    '',
    `Screen text, rows ${first}-${last}:`,
    '',
    fence(textLines.join('\n'), 'text'),
    '',
    '<details><summary>ANSI (ESC written as \\x1b)</summary>',
    '',
    fence(ansiLines.join('\n').replace(/\x1b/g, '\\x1b'), 'text'),
    '',
    '</details>',
    '',
    '<details><summary>Geometry</summary>',
    '',
    fence(JSON.stringify(summary, null, 2), 'json'),
    '',
    '</details>',
    '',
    ...assets,
    '',
  ].join('\n');
}

export const HELP = `Usage:
  node scripts/ux-gallery.mjs --out <dir> [options]
  node scripts/ux-gallery.mjs evidence --gallery <dir> --frame <id> [--rows A-B] [--asset-base-url <https-url>]

Capture options:
  --out <dir>          New or empty directory for the gallery (required)
  --themes <ids|all>   Comma-separated theme ids (default: ${REPRESENTATIVE_THEMES.join(',')})
  --icons <modes>      ${ICON_MODES.join(',')} (default: all three)
  --viewports <list>   COLSxROWS list (default: ${DEFAULT_VIEWPORTS.join(',')})
  --screens <ids>      Comma-separated UX_SURFACES ids (default: all ${UX_SURFACES.length} surfaces)
  --fixtures <names>   ${UX_FIXTURES.join(',')} (filter surfaces by fixture)
  --metrics <file>     Also write aggregated per-surface metrics JSON to <file>
  --jev                Run advisory Jev jev-1.14.0 visual outlier ranking (1x PNGs, fail-open)
  --no-no-color        Skip the NO_COLOR variants
  --no-png             SVG only (default needs a local Edge, Chrome, or Chromium)
  -h, --help           Show this help

Exit codes: 0 ok, 1 capture failures or NO_COLOR leak, 2 usage error.`;

export function parseGalleryArgs(argv) {
  const evidence = argv[0] === 'evidence';
  const valueFlags = evidence
    ? ['--gallery', '--frame', '--rows', '--asset-base-url']
    : ['--out', '--themes', '--icons', '--viewports', '--screens', '--fixtures', '--metrics'];
  const boolFlags = evidence ? [] : ['--no-png', '--no-no-color', '--jev'];
  const values = {};
  for (let i = evidence ? 1 : 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help') return { help: true };
    if (boolFlags.includes(arg)) values[arg] = true;
    else if (valueFlags.includes(arg)) {
      const value = argv[++i];
      if (value === undefined || value.startsWith('--')) throw usage(`${arg} requires a value.`);
      values[arg] = value;
    } else throw usage(`Unknown argument "${arg}".`);
  }
  if (evidence) {
    if (!values['--gallery'] || !values['--frame']) throw usage('evidence requires --gallery and --frame.');
    return {
      command: 'evidence',
      gallery: path.resolve(values['--gallery']),
      frame: values['--frame'],
      rows: values['--rows'],
      assetBaseUrl: values['--asset-base-url'],
    };
  }
  if (!values['--out']) throw usage('--out <dir> is required.');
  const themeIds = BUILTIN_THEMES.map((t) => t.id);
  const themes =
    values['--themes'] === 'all'
      ? themeIds
      : values['--themes']
        ? pickList(values['--themes'], 'theme', themeIds)
        : [...REPRESENTATIVE_THEMES];
  const icons = values['--icons'] ? pickList(values['--icons'], 'icon mode', [...ICON_MODES]) : [...ICON_MODES];
  const viewports = values['--viewports'] ? String(values['--viewports']).split(',') : [...DEFAULT_VIEWPORTS];
  viewports.forEach(parseViewport);
  const screenIds = values['--screens'] ? pickList(values['--screens'], 'screen', UX_SURFACES.map((s) => s.id)) : null;
  const fixtureNames = values['--fixtures'] ? pickList(values['--fixtures'], 'fixture', [...UX_FIXTURES]) : null;
  let screens = screenIds ? UX_SURFACES.filter((s) => screenIds.includes(s.id)) : [...UX_SURFACES];
  if (fixtureNames) screens = screens.filter((s) => fixtureNames.includes(s.fixture));
  return {
    command: 'capture',
    outDir: path.resolve(values['--out']),
    variants: buildVariants({ themes, icons, noColor: !values['--no-no-color'] }),
    viewports,
    screens,
    metricsOut: values['--metrics'] ? path.resolve(values['--metrics']) : null,
    png: !values['--no-png'],
    jev: Boolean(values['--jev']),
  };
}

async function main(argv) {
  const opts = parseGalleryArgs(argv);
  if (opts.help) {
    console.log(HELP);
    return 0;
  }
  if (opts.command === 'evidence') {
    process.stdout.write(buildEvidence(opts.gallery, opts.frame, opts));
    return 0;
  }
  if (opts.png && !findLocalBrowser()) {
    throw usage('No local Edge, Chrome, or Chromium found. Set HM_BROWSER_PATH or pass --no-png.');
  }
  const abort = new AbortController();
  process.once('SIGINT', () => abort.abort());
  process.once('SIGTERM', () => abort.abort());
  const manifest = await runGallery({ ...opts, signal: abort.signal, log: (line) => console.error(line) });
  const leaks = manifest.frames.filter((f) => f.colorLeak).length;
  const problems = manifest.frames.filter((f) => !f.geometryOk).length;
  const invViolations = manifest.summary?.totalViolations || 0;
  console.log(`Gallery: ${path.join(opts.outDir, 'index.html')}`);
  console.log(
    `${manifest.frames.length} frame(s) · ${problems} with geometry problems · ${invViolations} UX invariant violation(s) · ${leaks} NO_COLOR leak(s) · ${manifest.failures.length} failure(s)`
  );
  if (manifest.jevOutliers) {
    const js = manifest.jevOutliers.summary;
    console.log(
      `Jev advisory outliers: ${js.jevFlagged}/${js.evaluatedFrames} evaluated (${js.jevOnlyCatches} Jev-only · ${js.skippedFrames} skipped · ${js.errorFrames} error(s))`
    );
  }
  return manifest.failures.length || leaks ? 1 : 0;
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url))) {
  main(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    (err) => {
      const safeErr = redactSmokeText(err?.message || String(err)).replace(/[\r\n\x00-\x1f\x7f-\x9f\u2028\u2029]+/g, ' ');
      const onErr = () => {};
      process.stderr.once('error', onErr);
      try {
        process.stderr.write(`${safeErr}\n`, (cbErr) => {
          if (!cbErr) process.stderr.off('error', onErr);
        });
      } catch {
        process.stderr.off('error', onErr);
      }
      process.exitCode = err?.name === 'AbortError' ? 130 : err?.exitCode || 1;
    }
  );
}
