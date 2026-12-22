import path from 'node:path';
import fs from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { createBackupSnapshotAsync, listBackupSnapshots, restoreBackupSnapshotAsync } from '../../src/backup.js';
import { writeFileAtomic } from '../../src/fs-safe.js';
import { createAdvisorModalState } from '../../src/tui/advisor.js';
import { HARNESS_ADVISOR_CATALOG } from '../../src/advisor-harnesses.js';
import { buildRedactedModalText, getListForTab } from '../../src/tui.js';
import { getVisibleBackupFiles } from '../../src/tui/backup-explorer.js';
import { normalizeFsPath } from '../../src/path-normalize.js';

const read = file => fs.readFileSync(file, 'utf8');
const before = 'dir = "C:\\work\\project"\n';
export function prepare(id, sample, services, home) {
  const settings = path.join(home, '.claude', 'settings.json');
  const toml = path.join(home, '.codex', 'config.toml');
  const fx = { settings, toml, home, scans: 0, backups: 0 };
  if (id === 'advisor') {
    writeFileAtomic(settings, '{}\n');
    services.createBackupSnapshot = async options => {
      fx.backups++;
      await delay(650);
      return createBackupSnapshotAsync(options);
    };
  }
  if (id === 'slow-scan') {
    services.scanHostHarnesses = async () => {
      fx.scans++;
      await delay(650);
      return sample.harnesses;
    };
  }
  if (id === 'doctor-fix-all') {
    writeFileAtomic(toml, before);
    sample.harnesses = [];
    sample.doctorDiagnostics = { items: [{ severity: 'warn', key: 'toml', kind: 'config-syntax',
      path: toml, winTomlBackslash: true, title: 'Windows path' }] };
  }
  if (id === 'node-handoff') {
    const exe = 'C:\\Program Files\\nodejs\\node.exe';
    const step = { cmd: 'winget', args: ['upgrade','--id','OpenJS.NodeJS.LTS','-e'], label: 'winget upgrade --id OpenJS.NodeJS.LTS -e' };
    sample.tabFilter.installed = 'utility';
    sample.harnesses = [];
    sample.utilities = [{ id: 'util-node', name: 'Node.js', installed: true, version: '22.11.0',
      latestVersion: '24.2.0', outdated: true, activePath: exe, wingetPackageId: step.args[2],
      nodeRuntime: { managerId: 'winget', managerLabel: 'WinGet', status: 'outdated', activeLts: '24.2.0', upgradeCommands: [step.label] },
      updateAction: { ...step, upgradeSteps: [step], managerId: 'winget' } }];
    Object.assign(services, {
      winNodeHandoffExecPath: exe, winNodeHandoffPlatform: 'win32', winNodeHandoffRealpathSync: null,
      winNodeHandoffPowerShellBin: 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
      winNodeHandoffWingetBin: 'C:\\fixture\\winget.exe',
      queryWindowsNodeLockHolders: async () => ({ available: true, lockHolders: [] }),
      spawnWindowsNodeHandoff: async () => ({ ok: false, error: 'Disabled in QA' }),
      updateHostHarness: async () => ({ ok: false, code: 1 }),
    });
  }
  return fx;
}

async function advisor({ beginWork, state, render, key, check, until, fixture: fx }) {
  const rec = HARNESS_ADVISOR_CATALOG.find(item => item.id === 'claude-cleanup-period');
  const review = () => {
    state.advisorModal = createAdvisorModalState({ config: state.config, homeDir: fx.home,
      detectedHarnesses: [{ id: rec.harnessId, installed: true }], scope: 'harnesses', harnessCatalog: [rec] });
    render();
  };
  review();
  await check('cancel', async () => {
    await key('a');
    await key('escape');
    return await until(() => !state.advisorModal) && read(fx.settings) === '{}\n' && fx.backups === 0;
  });
  review();
  await check('review', async () => {
    await key('a');
    return until(() => state.advisorModal?.phase === 'summary' && state.advisorModal.decisions[rec.id] === 'accepted');
  });
  await check('apply', async () => {
    beginWork();
    await key('y');
    if (state.advisorModal?.saving) await key('y');
    return await until(() => !state.advisorModal, 10000) && fx.backups === 1 &&
      JSON.parse(read(fx.settings)).cleanupPeriodDays === rec.recommendedValue;
  });
}

async function doctor({ beginWork, key, state, fixture, until, check }) {
  const file = fixture.toml;
  const prior = new Set(listBackupSnapshots().snapshots.map(s => s.id));
  await check('diff', async () => {
    const preview = state.confirm?.lines.join('\n') || '';
    await key('enter');
    return preview.includes('[diff]') && !state.confirm && read(file) === before;
  });
  await check('fix', async () => {
    await key('F');
    if (!await until(() => state.confirm)) return false;
    beginWork();
    await key('y');
    return until(() => !state.busy && read(file) === before.replaceAll('\\','\\\\'), 10000);
  });
  await check('rollback', async () => {
    const snap = listBackupSnapshots().snapshots.find(s => !prior.has(s.id));
    if (!snap || read(file) === before) return false;
    const result = await restoreBackupSnapshotAsync(snap.id, { targetPath: file });
    return result.ok && read(file) === before;
  });
}

async function backup({ beginWork, state, fixture, key, check, until }) {
  const bm = state.backupModal;
  const file = fixture.settings;
  const original = read(file);
  await check('create', async () => {
    beginWork();
    await key('n');
    return await until(() => bm.snapshots?.[0]?.note === 'TUI checkpoint', 10000) &&
      listBackupSnapshots().snapshots.some(s => s.id === bm.snapshots[0].id);
  });
  const edited = JSON.stringify({ ...JSON.parse(original), qaChanged: true });
  writeFileAtomic(file, edited);
  await check('explore', async () => {
    await key('enter');
    if (!await until(() => bm.view === 'files')) return false;
    await key('m');
    const idx = getVisibleBackupFiles(bm).findIndex(e => normalizeFsPath(e.path) === normalizeFsPath(file));
    if (idx < 0) return false;
    await key('home');
    for (let i = 0; i < idx; i++) await key('down');
    if (!await until(() => !bm.diffLoading && bm.selectedFile === idx && bm.diffLines?.join('\n').includes('qaChanged'))) return false;
    await key('enter');
    return until(() => bm.view === 'diff');
  });
  await check('restore-file', async () => {
    if (bm.view !== 'diff') return false;
    if (!await until(() => !bm.diffLoading && bm.diffLines?.join('\n').includes('qaChanged'))) return false;
    await key('r');
    if (!await until(() => state.confirm?.title.includes('settings.json'))) return false;
    await key('escape');
    if (state.confirm || read(file) !== edited) return false;
    await key('r');
    if (!await until(() => state.confirm?.title.includes('settings.json'))) return false;
    beginWork();
    await key('y');
    return await until(() => !state.busy && !state.confirm && !bm.diffLoading &&
      bm.view === 'diff' && bm.diffLines.includes('(no differences)'), 20000) && read(file) === original;
  });
}

export async function journeys(ui) {
  const { id, key, send, state, fixture, modal, until, check } = ui;
  if (id === 'advisor') await advisor(ui);
  if (id === 'doctor-fix-all') await doctor(ui);
  if (id === 'backup') await backup(ui);
  if (id === 'node-handoff') {
    await check('handoff-guidance', async () => {
      await key('enter');
      const ok = await until(() => state.textModal?.title.includes('Windows MSI Lock'));
      await key('escape');
      return ok && !state.textModal;
    });
    await check('clipboard', async () => {
      await key('u');
      if (!await until(() => state.actionMenu)) return false;
      await key('down');
      await key('enter');
      if (!await until(() => state.textModal?.title.includes('Node.js'))) return false;
      const expected = buildRedactedModalText(state.textModal);
      await key('c');
      return until(() => Boolean(expected) && fixture.clipboard === expected);
    });
  }
  if (id === 'discover') {
    await check('filter', async () => {
      await key('/');
      await send('gh');
      const list = getListForTab(state, state.tab);
      const ok = state.filter === 'gh' && list.some(item => /gh|github/i.test(item.id + item.name));
      await key('escape');
      return ok && !state.filter;
    });
    await check('install-dry-run', async () => {
      const before = read(fixture.settings);
      await key('i');
      const ok = await until(() => modal() === 'confirm' && /install/i.test(state.confirm.title));
      await key('escape');
      return ok && !modal() && read(fixture.settings) === before;
    });
  }
}
