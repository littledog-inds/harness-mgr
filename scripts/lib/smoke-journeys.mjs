// Sandbox-only TUI journeys. Navigate and capture over IPC. Drive write-capable
// dialogs from the fixture keyboard, never through a remote permission override.
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { stripAnsi } from '../../src/ansi.js';
import { validJourneyFrame } from './smoke-remote-core.mjs';
import { buildSkillOverrideItem } from '../../src/tui/skill-drift.js';
import { normalizeFsPath } from '../../src/path-normalize.js';
import { writeFileAtomic } from '../../src/fs-safe.js';
import { getConfigPath, DEFAULT_CONFIG } from '../../src/config.js';
import { scanSkills } from '../../src/ecosystem/skills.js';
import { restoreBackupSnapshotAsync } from '../../src/backup.js';
import { runTui } from '../../src/tui.js';
import { createMockTty } from '../../test/helpers/mock-tty.js';
import { callRemote, resolveRemoteTarget } from '../../src/remote/client.js';
import { encodeKeySpec, getRemoteSessionDir } from '../../src/remote/protocol.js';
import { getVisibleBackupFiles } from '../../src/tui/backup-explorer.js';
import { SETTINGS_CATEGORIES } from '../../src/tui/settings/schema.js';

const root = process.env.HM_SANDBOX_ROOT;
const sessionDir = getRemoteSessionDir({ sessionDir: process.env.HM_SMOKE_SESSION_DIR });
const home = path.join(root, 'home');
const workspace = path.join(root, 'workspace');
const configPath = path.join(home, '.config', 'harness-mgr', 'config.json');
const settings = path.join(home, '.claude', 'settings.json');
const hook = path.join(workspace, '.claude', 'hooks', 'smoke-check.sh');
const frames = [];
let rawFrame;
let step = 'fixture';

class JourneyFailure extends Error {}

function check(ok, reason) {
  if (!ok) throw new JourneyFailure(reason);
}

function seed() {
  check(process.env.HM_DISABLE_HOST_DISCOVERY === '1' && process.env.HOME === home &&
    normalizeFsPath(fs.realpathSync(workspace)) === normalizeFsPath(fs.realpathSync(process.cwd())) &&
    getConfigPath() === configPath && process.env.HM_BACKUP_DIR === path.join(path.dirname(configPath), 'backups') &&
    process.env.HM_CACHE_DIR === path.join(root, 'cache'), 'sandbox roots');
  const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  writeFileAtomic(configPath, JSON.stringify({ ...config, viewMode: 'full', autoBackupEnabled: false, shareSystemInfo: false, mouse: true }));
  for (const scope of ['.agents', '.claude']) {
    writeFileAtomic(path.join(home, scope, 'skills', 'smoke-drift', 'SKILL.md'),
      `---\nname: smoke-drift\ndescription: Fixture skill\n---\nUse the ${scope} copy\n`);
  }
  const skill = scanSkills({ home, cwd: workspace }).find(s => s.name === 'smoke-drift');
  check(skill?.duplicateStatus === 'override', 'skill copies');
  const active = { execPath: path.join(home, 'bin', 'hm'), installType: 'npm', version: '3.0.0' };
  const shadow = { ...active, execPath: path.join(home, 'old', 'hm'), version: '2.0.0' };
  const inventory = value => ({ configs: [{
    key: 'fixture', name: 'fixture.json', displayPath: '~/.config/fixture.json',
    content: JSON.stringify({ profile: value }), fingerprint: value,
  }] });
  const ecosystem = { skills: [skill], mcpServers: [
    { name: 'smoke-mcp', source: 'Claude', transport: 'stdio', command: 'fixture', configPath: settings },
  ] };
  return {
    initialState: {
      harnesses: [{
        id: 'smoke', name: 'Smoke CLI', installed: true, source: 'npm', inPath: true,
        installedVersion: active.version, activePath: active.execPath, health: 'ok',
        duplicates: [{ source: 'npm', path: shadow.execPath, version: shadow.version }],
        doctorAction: { label: 'Smoke diagnostic' },
      }],
      noticeHistory: ['Fixture scan complete', 'Fixture drift detected'].map(text => ({ text, level: 'info', ts: Date.now() })),
      doctorDiagnostics: { items: [
        { key: 'hook-crlf:smoke', kind: 'hook-crlf', severity: 'warn', title: 'CRLF shebang',
          path: hook, fixTier: 'safe-auto', actions: ['fix-hook-crlf', 'preview'] },
        buildSkillOverrideItem(skill),
      ] },
      ecosystem,
    },
    services: {
      scanEcosystem: async () => ecosystem,
      checkHmSelfInstalls: () => ({ active, shadowed: [shadow] }),
      getExtraCompareTargets: () => [{ label: 'Fixture peer', snapshot: inventory('peer-profile') }],
      collectLocalInventorySnapshot: () => inventory('local-profile'),
      copyToClipboardAsync: async () => false,
      checkGhCliAvailability: async () => ({ available: false }),
      runNativeDoctor: async (_item, line) => {
        line('Fixture diagnostic complete');
        return { ok: true, code: 0 };
      },
    },
  };
}

async function until(predicate) {
  const deadline = Date.now() + 12_000;
  while (!predicate()) {
    check(Date.now() < deadline, 'transition timeout');
    await delay(25);
  }
}

function driver(state, stdin) {
  const target = resolveRemoteTarget({ sessionDir, pid: process.pid });
  const rpc = (method, params) => callRemote(target, method, params);
  const key = key => rpc('key', { key });
  const localKey = async spec => {
    stdin.write(encodeKeySpec(spec));
    await new Promise(resolve => setImmediate(resolve));
  };
  const type = text => rpc('type', { text });
  const select = value => rpc('action', { action: 'select', value });
  const tab = value => rpc('action', { action: 'tab', value });
  const open = value => rpc('action', { action: 'open-modal', value });
  async function capture(label, modal, match) {
    step = label;
    const screen = await rpc('screen', { ansi: true });
    check(screen.activeModal === modal, `expected ${modal}, saw ${screen.activeModal}`);
    const text = stripAnsi(screen.text);
    check(!match || match.test(text), 'missing text');
    // Remote redaction can remove every color. Check the original paint locally.
    check(screen.cols === 140 && screen.rows === 42 && validJourneyFrame(rawFrame, 140, 42),
      'invalid ANSI or layout');
    frames.push({ label, screen: { text, activeModal: modal } });
    return text;
  }
  async function close(parent = null) {
    await key('Escape');
    check((await rpc('state')).activeModal === parent, 'dismissal');
  }
  return { state, key, localKey, type, select, tab, open, capture, close };
}

async function overlays({ state, key, localKey, select, tab, open, capture, close }) {
  await until(() => state.pathShadowModal);
  await capture('path-shadow', 'pathShadow', /Multiple hm installs on PATH/);
  await key('Down');
  await capture('path-shadow-option', 'pathShadow', />.*Copy cleanup command/);
  await close();
  await tab('installed');
  await select('Smoke CLI');
  await key('Enter');
  await capture('installed-actions', 'actionMenu', /Smoke CLI/);
  await close();
  await key('x');
  await capture('duplicates', 'picker', /Smoke CLI/);
  await key('Down');
  await capture('duplicate-selected', 'picker', /2\.0\.0/);
  check(state.picker.selected === 1, 'duplicate selection');
  await close();
  step = 'native-doctor';
  await localKey('d');
  await until(() => state.modal?.done);
  await capture('native-doctor', 'modal', /Fixture diagnostic complete/);
  await close();

  await localKey('W');
  await capture('advisor', 'advisor', /Advisor/i);
  const first = state.advisorModal.items[0].id;
  await localKey('k');
  await capture('advisor-keep', 'advisor', /Advisor/i);
  check(state.advisorModal.decisions[first] === 'kept', 'advisor decision');
  await close();
  await key('N');
  await capture('activity', 'notices', /Fixture drift detected/);
  await key('Down');
  await capture('activity-next', 'notices', /Fixture scan complete/);
  check(state.noticesModal.selectedIndex === 1, 'activity selection');
  await close();

  await open('compare');
  await until(() => state.compareModal?.report);
  await capture('compare', 'compare', /fixture\.json/);
  await key('Enter');
  await capture('compare-diff', 'compare', /peer-profile/);
  await close('compare');
  check(state.compareModal.view === 'list', 'compare return');
  await close();
}

async function diagnostics({ state, key, type, select, tab, capture, close }) {
  // Closing native Doctor refreshes the inventory. The CRLF finding needs the filesystem scan.
  await ctl.waitForBackgroundHydration();
  await tab('doctor');
  await select('CRLF shebang');
  const before = fs.readFileSync(hook);
  await key('f');
  await until(() => state.confirm);
  await capture('doctor-preview', 'confirm', /Tier 1/);
  await close();
  check(before.equals(fs.readFileSync(hook)), 'preview changed hook');
  await key('a');
  await until(() => state.textModal);
  await capture('troubleshoot', 'text', /Redacted Troubleshooting Bundle/);
  await key('Down');
  await close();
  await capture('troubleshoot-return', null, /CRLF shebang/);
  await select('Skill smoke-drift');
  await key('f');
  await capture('skill-drift', 'skillDrift', /Resolve Skill Drift/);
  await key('d');
  await capture('skill-diff', 'diff', /smoke-drift/);
  const mode = state.diffModal.mode;
  await key('s');
  await capture('skill-diff-toggle', 'diff', /smoke-drift/);
  check(state.diffModal.mode !== mode, 'diff mode');
  await close('skillDrift');
  await close();

  await tab('ecosystem');
  for (const name of ['smoke-mcp', 'smoke-drift']) {
    await select(name);
    await key('I');
    await capture('inspect-' + name, 'detailPopup', new RegExp(name));
    await close();
  }
  await key('!');
  await until(() => state.bugReportModal);
  await key('e');
  await capture('report-edit', 'bugReport', /description/i);
  check(state.bugReportModal.editingDescription, 'edit mode');
  await key('Ctrl+U');
  const marker = '0'.repeat(36);
  await type('Smoke description Authorization: Bearer ' + marker);
  check(state.bugReportModal.editBuffer.includes(marker), 'description input');
  await key('Enter');
  await until(() => !state.bugReportModal.editingDescription);
  const { userDescription, body } = state.bugReportModal;
  check(userDescription.includes('Smoke description') && /redacted/i.test(userDescription) &&
    !userDescription.includes(marker) && !body.includes(marker), 'draft redaction');
  check(body.includes('extended system info opted out'), 'system information opt-out');
  const preview = await capture('report-preview', 'bugReport', /Smoke description/);
  check(!state.bugReportModal.editingDescription && !preview.includes(marker) && /redacted/i.test(preview), 'report redaction');
  await close();
}

async function preferences({ state, localKey: key, capture, close }) {
  const config = () => JSON.parse(fs.readFileSync(configPath, 'utf8'));
  await key('P');
  async function search(query) {
    await key('/');
    for (const char of query) await key(char);
    await key('Enter');
    check(state.settingsModal.searchQuery === query && !state.settingsModal.searchMode, 'search');
  }
  for (const [name, value] of [['density', 'compact'], ['mouse', false]]) {
    await search(name);
    await capture('settings-' + name, 'settings', new RegExp(name, 'i'));
    await key('Enter');
    await until(() => config()[name] === value);
    await key('Backspace');
    await until(() => config()[name] === DEFAULT_CONFIG[name]);
    await key('Escape');
    await until(() => !state.settingsModal.searchQuery);
  }
  const shortcuts = SETTINGS_CATEGORIES.findIndex(c => c.id === 'shortcuts');
  for (let i = 0; i < shortcuts; i++) await key(']');
  await search('doctor ask agent');
  await key('Enter');
  await capture('shortcut-rebind', 'settings', /Press a new key/);
  await key('z');
  await until(() => config().keybindings?.['doctor.askAgent'] === 'z');
  await key('r');
  await until(() => !config().keybindings?.['doctor.askAgent']);
  await capture('shortcut-reset', 'settings', /Ask Agent/i);
  await key('Escape');
  await until(() => !state.settingsModal.searchQuery);
  await close();
}

async function backups({ state, localKey: key, capture, close }) {
  const original = fs.readFileSync(settings, 'utf8');
  for (const char of ':backups') await key(char);
  await key('Enter');
  await until(() => state.backupModal);
  const bm = state.backupModal;
  await until(() => !bm.loading);
  step = 'backup-create';
  await key('n');
  await until(() => bm.snapshots?.[0]?.note === 'TUI checkpoint');
  await capture('backup-create', 'backup', /\[manual\]/);
  const id = bm.snapshots[0].id;
  const changed = JSON.stringify({ ...JSON.parse(original), smokeChange: true }, null, 2) + '\n';
  writeFileAtomic(settings, changed);
  await key('Enter');
  await until(() => bm.view === 'files');
  const index = getVisibleBackupFiles(bm).findIndex(e => normalizeFsPath(e.path) === normalizeFsPath(settings));
  check(index >= 0, 'missing settings file');
  await key('m');
  check(bm.diffMode === 'vs-live', 'live diff');
  await key('Home');
  for (let i = 0; i < index; i++) await key('Down');
  step = 'backup-files';
  await until(() => bm.selectedFile === index && !bm.diffLoading &&
    normalizeFsPath(bm.diffTargetPath) === normalizeFsPath(settings));
  await capture('backup-files', 'backup', /Files \[all\]/);
  await key('Enter');
  await until(() => bm.view === 'diff');
  await capture('backup-diff', 'backup', /smokeChange/);
  check(bm.activeSnapshot.id === id && normalizeFsPath(bm.diffTargetPath) === normalizeFsPath(settings), 'diff target');
  await key('r');
  await capture('restore-cancel', 'confirm', /Restore file.*settings\.json/);
  await key('Escape');
  await until(() => !state.confirm && state.backupModal === bm);
  // The modal only exposes apply. Plan the same selected file with the
  // production restore engine and require a non-writing result before apply.
  step = 'restore-dry-run';
  const plan = await restoreBackupSnapshotAsync(id, { targetPath: settings, dryRun: true });
  check(plan.ok && plan.dryRun && plan.restored.length === 1 && normalizeFsPath(plan.restored[0].path) === normalizeFsPath(settings) &&
    fs.readFileSync(settings, 'utf8') === changed, 'dry-run');
  await key('r');
  await capture('restore-apply', 'confirm', /Restore file.*settings\.json/);
  await key('y');
  step = 'backup-restored';
  // busy clears before the restore callback refreshes the timeline and live diff.
  await until(() => !state.busy && !state.confirm && !bm.diffLoading && bm.view === 'diff' &&
    bm.diffLines.includes('(no differences)'));
  check(fs.readFileSync(settings, 'utf8') === original, 'restored file mismatch');
  const restored = await capture('backup-restored', 'backup', /\(no differences\)/);
  check(!restored.includes('smokeChange'), 'stale restore diff');
  await close();
}

let ctl;
try {
  const tty = createMockTty({ cols: 140, rows: 42 });
  ctl = await runTui({
    ...tty, remoteControl: { enabled: true, headless: true, sessionDir },
    onFrame: frame => { rawFrame = frame; },
    skipInitialRefresh: true, autoBackup: false, telemetrySuppressed: true, ...seed(),
  });
  check(ctl.remoteServer.getInfo().allowMutations === false, 'remote mutations enabled');
  const ui = driver(ctl.state, tty.stdin);
  for (const journey of [overlays, diagnostics, preferences, backups]) {
    step = journey.name;
    await journey(ui);
  }
  console.log(JSON.stringify({ ok: true, detail: 'All journeys dismissed', frames }));
} catch (err) {
  const code = /^[A-Z_]{2,32}$/.test(err?.code) ? err.code : 'unexpected TUI error';
  const reason = err instanceof JourneyFailure ? err.message : code;
  console.log(JSON.stringify({ ok: false, detail: step + ' - ' + reason, frames }));
} finally {
  ctl?.exit(0);
}
