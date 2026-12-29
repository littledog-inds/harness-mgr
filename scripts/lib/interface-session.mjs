// PTY-only child. The parent drives startup through the OS. Adaptive input then
// enters the very same local byte demuxer (remote sessions disable hover).
import fs from 'node:fs';
import path from 'node:path';
import { once } from 'node:events';
import { setTimeout as delay, setImmediate as tick } from 'node:timers/promises';
import { createSession } from '../../src/tui/session.js';
import { ALL_TABS } from '../../src/tui.js';
import { getTopActiveModal, getTabId } from '../../src/tui/state.js';
import { encodeKeySpec } from '../../src/remote/protocol.js';
import { getConfigPath } from '../../src/config.js';
import { writeFileAtomic } from '../../src/fs-safe.js';
import { buildUxFixtureState, applySeedModal } from './ux-fixtures.mjs';
import { SAMPLE_DISCOVER_OPTIONS } from './sample-state.mjs';
import { capture, controls, evaluate, modes, surfaces } from './interface-ledger.mjs';
import { exercise } from './interface-controls.mjs';
import { prepare, journeys } from './interface-journeys.mjs';

const [id, mode] = process.argv.slice(2);
const def = surfaces.find(s => s.id === id);
const root = process.env.HM_SANDBOX_ROOT;
const home = path.join(root, 'home');
if (!def || !modes.includes(mode) || !process.stdin.isTTY || !process.stdout.isTTY ||
    process.env.HM_DISABLE_HOST_DISCOVERY !== '1' || process.env.HOME !== home ||
    process.env.USERPROFILE !== home || getConfigPath() !== path.join(home,'.config','harness-mgr','config.json') ||
    fs.realpathSync(process.cwd()) !== fs.realpathSync(path.join(root, 'workspace'))) {
  throw new Error('Expected isolated interface PTY');
}

const [cols, rows] = mode.split('-')[0].split('x').map(Number);
const sample = buildUxFixtureState(def.fixture);
sample.config = { ...sample.config, mouse: true, hover: 'on', autoBackupEnabled: false, viewMode: 'full' };
writeFileAtomic(getConfigPath(), JSON.stringify(sample.config));
const none = async () => [];
const services = {
  discoverOptions: SAMPLE_DISCOVER_OPTIONS,
  scanHostHarnessesFast: () => sample.harnesses, scanHostHarnesses: async () => sample.harnesses,
  scanInstalledUtilitiesAsync: none, scanDesktopApps: none, scanRecentSessions: none,
  scanRunningProcesses: async () => sample.processInfo?.activeProcesses || [],
  scanEcosystem: async () => sample.ecosystem, listWslDistros: none, loadWslCache: () => ({}),
  scanWslDistro: none, listLiveMuxPanes: none, runDoctorDiagnostics: async () => sample.doctorDiagnostics,
  checkLatestVersions: none, checkUtilityLatestVersions: none, checkSelfUpdate: none,
  refreshRemoteRegistry: none, fetchReleaseNotes: none, checkGhCliAvailability: async () => ({ available: false }),
  openUrl: () => false, copyToClipboardAsync: async () => false,
};
const fixture = prepare(id, sample, services, home) ?? {};
fixture.clipboard = "";
services.openExternalTarget = url => { fixture.link = url; return true; };
services.copyToClipboardAsync = async text => { fixture.clipboard = text; return true; };
const units = [];
const expected = new Set();
let last = '';
let frames = [];
let exitCode;
let busyAt;
let busyMs;
let committedAt;
// Time the operation from dispatch even if the TUI never renders a busy frame.
function beginWork() {
  committedAt = performance.now();
}
let active;
const pending = () => state.busy || state.loading || state.advisorModal?.saving ||
  state.modal?.running || state.backupModal?.loading || state.backupModal?.diffLoading;
const started = once(process.stdin, 'data');
const session = createSession({
  skipInitialRefresh: true, autoBackup: false, services, initialState: sample, escapeCodeTimeout: 15,
  viewModeOverride: 'full', mouseOverride: true, iconOverride: mode.endsWith('ascii') ? 'ascii' : 'unicode',
  exitFn: code => { exitCode = code; },
  onFrame(frame) {
    if (active) {
      if (pending()) busyAt ??= performance.now();
      else if (busyAt !== undefined) {
        busyMs = Math.max(busyMs, performance.now() - busyAt);
        busyAt = undefined;
      }
    }
    last = frame;
    frames.push(frame);
  },
});
// Use the production lifecycle, with access to the local input channel and
// the handoff injection points omitted from ActionBindings.createServices.
if (id === 'node-handoff') {
  for (const name of Object.keys(services)) {
    if (/^(?:winNodeHandoff|queryWindowsNode|spawnWindowsNode)/.test(name)) session.bindings.services[name] = services[name];
  }
}
// Readline delivers a lone Esc through two timers. Observe completion at the
// dispatch boundary rather than guessing when the next byte is safe to send.
let dispatched;
const handleKey = session.bindings.handleKeypress;
session.bindings.handleKeypress = async (...args) => {
  const signal = dispatched;
  try {
    return await handleKey(...args);
  } finally {
    signal?.resolve();
  }
};
session.lifecycle.installSafetyHooks();
session.input.start();
session.inventory.hydrateInitialState();
session.lifecycle.startBackgroundChecks();
const { state } = session;
const map = () => session.screen.lastHitMap;
const render = session.screen.render;
const modal = () => getTopActiveModal(state);
const tab = () => getTabId(state.tab, state);
async function until(predicate, ms = 1800) {
  const deadline = performance.now() + ms;
  while (!predicate()) {
    if (performance.now() >= deadline || exitCode !== undefined) return false;
    await delay(15);
  }
  return true;
}
async function send(bytes) {
  if (!bytes) throw new Error('Unknown input');
  process.stdin.emit('data', Buffer.from(bytes));
  await tick();
}
async function key(name) {
  const signal = Promise.withResolvers();
  dispatched = signal;
  const timer = setTimeout(() => signal.reject(new Error('Key dispatch timeout')), 20000);
  try {
    await send(encodeKeySpec(name));
    // F6 is consumed by the hover controller before key dispatch.
    if (name !== 'f6') await signal.promise;
  } finally {
    clearTimeout(timer);
    dispatched = null;
  }
}
async function check(element, fn) {
  expected.add(element);
  frames = [];
  active = element;
  busyAt = undefined;
  busyMs = 0;
  committedAt = undefined;
  const start = performance.now();
  const ok = await fn();
  active = null;
  const end = performance.now();
  const elapsed = Math.ceil(end - start);
  busyMs = Math.ceil(Math.max(busyMs, end - (busyAt ?? end), end - (committedAt ?? end)));
  const assertion = evaluate({ ok, elapsed: busyMs, frames: frames.length ? frames : [last], cols, rows, plain: mode.endsWith('plain') });
  const screen = assertion === 'progress' ? frames[0] ?? last : last;
  units.push({ element, assertion, outcome: Boolean(ok), elapsed, busyMs,
    ...(assertion || element === 'open' ? { frame: capture(screen) } : {}) });
}
function exclude(element, reason) {
  expected.add(element);
  units.push({ element, reason });
}
const ui = { id, beginWork, expected, key, send, state, modal, tab, map, render, until, check, exclude, fixture, frame: () => last };
async function open() {
  if (def.tab) {
    await key(String(1 + ALL_TABS.findIndex(t => t.id === def.tab)));
    if (tab() !== def.tab) return false;
  }
  if (def.seedModal) {
    applySeedModal(state, def.seedModal);
    render();
  } else if (id === 'backup') {
    await key(':');
    await until(() => state.paletteModal);
    await send('Backups & Restore');
    await key('enter');
  } else if (!def.tab || def.modalId || id === 'slow-scan') {
    if (id === 'slow-scan') beginWork();
    for (const k of def.routeKeys) await key(k);
  }
  if (id === 'slow-scan') return until(() => fixture.scans > 0 && !state.loading && !state.busy, 10000);
  return until(() => modal() === (def.modalId || null) && map().topModal === modal() &&
    !state.backupModal?.loading && (!id.includes('-more-') || state.actionMenu?.view === 'more'));
}

try {
  await started;
  await tick();
  if (state.notice && !id.includes('error')) {
    await key('escape');
    await until(() => !state.notice);
  }
  await check('open', open);
  const opened = units[0].outcome;
  if (opened) {
    const hits = controls(map());
    for (const h of hits) expected.add(h.element);
    if (id !== 'slow-scan') await exercise(ui, hits);
    else for (const hit of hits) exclude(hit.element, 'After refresh: exercised on Installed');
    await journeys(ui);
  }
  if (def.modalId && opened) {
    await check('Escape', async () => {
      if (!modal() && !await open()) return false;
      const previous = modal();
      const more = state.actionMenu?.view === 'more';
      await key('escape');
      return until(() => more ? state.actionMenu?.view === 'primary' : modal() !== previous);
    });
  }
  for (let i = 0; i < 5 && (modal() || state.filtering); i++) await key('escape');
  await check('quit', async () => {
    await key('q');
    return await until(() => exitCode !== undefined) && exitCode === 0;
  });
  writeFileAtomic(path.join(root, 'results.json'), JSON.stringify({ units, expected: [...expected] }));
} catch (error) {
  // A broken driver must not create a product bug. Keep just the failure site.
  const site = String(error.stack).match(/interface-[a-z-]+\.mjs:\d+:\d+/)?.[0] ?? 'session';
  const failure = { element: 'open', assertion: 'session', site, environment: true, frame: capture(last) };
  writeFileAtomic(path.join(root, 'results.json'), JSON.stringify({ units: [failure], expected: ['open'] }));
  process.exitCode = 1;
} finally {
  session.lifecycle.triggerExit(0);
}
