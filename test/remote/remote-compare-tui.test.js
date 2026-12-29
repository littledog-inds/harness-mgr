import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { prepareRemoteSessionDir, retryWindowsIdentityTimeout } from '../helpers/windows-identity.js';
import { runTrustedPowerShell } from '../../src/remote/win-security.js';
import { stripAnsi } from '../../src/ansi.js';
import { compareInventories } from '../../src/remote/compare.js';
import { analyzeScreenGeometry } from '../../src/remote/geometry.js';
import {
  createCompareModalState,
  getVisibleCompareItems,
  renderCompareModal,
} from '../../src/tui/compare-modal.js';
import { handleCompareModalKeypress } from '../../src/tui/keypress/compare-modal.js';
import { createCompareActions } from '../../src/tui/actions/compare.js';
import { createInitialTuiState, dismissActiveModal, getTopActiveModal } from '../../src/tui/state.js';
import { renderFrame } from '../../src/tui/render.js';
import { buildCommandPaletteItems } from '../../src/tui/palette.js';
import { runHeadlessRemoteTui } from '../../src/remote/headless.js';
import { buildSandboxServices, createSandbox } from '../../src/remote/sandbox.js';
import { callRemote } from '../../src/remote/client.js';

const DECOY_SECRET = ['sk', 'ant', 'api03', `${'a'.repeat(24)}9999`].join('-');

function buildSampleReport() {
  return compareInventories(
    {
      host: { label: 'macOS Local', osFamily: 'darwin', platform: 'darwin', arch: 'arm64' },
      harnesses: [
        { key: 'claude', id: 'claude', name: 'Claude Code', version: '2.0.0' },
        { key: 'codex', id: 'codex', name: 'OpenAI Codex', version: '1.3.0' },
      ],
      utilities: [{ key: 'rg', id: 'rg', name: 'ripgrep', version: '14.1.0' }],
      lsps: [],
      apps: [],
      mcps: [{ key: 'local-mcp', name: 'local-mcp', transport: 'stdio', command: 'node', harnesses: ['claude'], enabled: true, fingerprint: 'a1' }],
      skills: [{ key: 'shared-skill', id: 'shared-skill', name: 'shared-skill', version: '1.0.0', scopes: ['claude'], fingerprint: 's1' }],
      statuslines: [],
      rules: [
        {
          key: '~/.claude/claude.md',
          name: 'CLAUDE.md',
          harness: 'claude',
          displayPath: '~/.claude/CLAUDE.md',
          fingerprint: 'r1',
          content: '# Local Rules\n- Keep concise.\n',
        },
      ],
      configs: [
        {
          key: 'claude:~/.claude/settings.json',
          harness: 'claude',
          name: 'Claude Code (settings.json)',
          displayPath: '~/.claude/settings.json',
          fingerprint: 'c1',
          content: JSON.stringify({ theme: 'light', apiKey: DECOY_SECRET }, null, 2) + '\n',
        },
      ],
      shellProfiles: [
        {
          key: 'zshrc',
          name: '~/.zshrc',
          shell: 'zsh',
          displayPath: '~/.zshrc',
          fingerprint: 'z1',
          content: `export ANTHROPIC_API_KEY="${DECOY_SECRET}"\nalias gs="git status"\n`,
        },
      ],
    },
    {
      host: { label: 'Windows Remote', osFamily: 'windows', platform: 'win32', arch: 'x64' },
      harnesses: [
        { key: 'claude', id: 'claude', name: 'Claude Code', version: '2.1.0' },
        { key: 'gemini', id: 'gemini', name: 'Gemini CLI', version: '0.9.0' },
      ],
      utilities: [{ key: 'rg', id: 'rg', name: 'ripgrep', version: '14.1.0' }],
      lsps: [],
      apps: [],
      mcps: [{ key: 'remote-mcp', name: 'remote-mcp', transport: 'http', origin: 'https://mcp.example.com', harnesses: ['claude'], enabled: true, fingerprint: 'b1' }],
      skills: [{ key: 'shared-skill', id: 'shared-skill', name: 'shared-skill', version: '1.0.0', scopes: ['claude'], fingerprint: 's1' }],
      statuslines: [],
      rules: [
        {
          key: '~/.claude/claude.md',
          name: 'CLAUDE.md',
          harness: 'claude',
          displayPath: '~/.claude/CLAUDE.md',
          fingerprint: 'r2',
          content: '# Local Rules\n- Keep concise.\n- Verify diffs.\n',
        },
      ],
      configs: [
        {
          key: 'claude:~/.claude/settings.json',
          harness: 'claude',
          name: 'Claude Code (settings.json)',
          displayPath: '~/.claude/settings.json',
          fingerprint: 'c2',
          content: JSON.stringify({ theme: 'dark', apiKey: DECOY_SECRET }, null, 2) + '\n',
        },
      ],
      shellProfiles: [
        {
          key: 'zshrc',
          name: '~/.zshrc',
          shell: 'zsh',
          displayPath: '~/.zshrc',
          fingerprint: 'z2',
          content: `export ANTHROPIC_API_KEY="${DECOY_SECRET}"\nalias gs="git status -sb"\n`,
        },
      ],
    },
    { targetLabel: 'https://192.168.1.50:45821' }
  );
}

test('#669 TUI compare modal: renders Local-only / Remote-only / Drifted items and redacted diffs cleanly across 60x18 and 120x34', () => {
  const report = buildSampleReport();
  const cm = createCompareModalState({ report, targetLabel: 'https://192.168.1.50:45821' });
  const state = createInitialTuiState({ compareModal: cm });

  assert.equal(getTopActiveModal(state), 'compare');

  // Verify palette registers Compare with Remote / WSL
  const paletteItems = buildCommandPaletteItems(state, {});
  assert.ok(paletteItems.some((it) => it.id === 'view:compare'));

  for (const [cols, rows] of [[60, 18], [120, 34]]) {
    const frame = renderFrame(state, cols, rows);
    const plain = stripAnsi(frame);
    const geom = analyzeScreenGeometry(plain, { cols, rows });
    assert.equal(geom.ok, true, `Compare modal geometry at ${cols}x${rows} must pass: ${JSON.stringify(geom)}`);
    assert.equal(plain.includes(DECOY_SECRET), false, `TUI frame at ${cols}x${rows} must never render secret`);
    assert.ok(plain.includes('CLAUDE.md'), `list view at ${cols}x${rows} must actually render item rows`);
    assert.ok(plain.includes('Gemini CLI'), `list view at ${cols}x${rows} must render remote-only item rows`);
    if (cols >= 100) {
      assert.ok(plain.includes('Drifted('), 'must render Drifted filter chip');
      assert.ok(plain.includes('Remote-only('), 'must render Remote-only filter chip');
      assert.ok(plain.includes('Local-only('), 'must render Local-only filter chip');
    } else {
      assert.ok(plain.includes('Drift('), 'must render compact Drift filter chip at 60x18');
      assert.ok(plain.includes('Rem('), 'must render compact Rem filter chip at 60x18');
      assert.ok(plain.includes('Loc('), 'must render compact Loc filter chip at 60x18');
    }
  }

  // Verify picker view actually renders target rows (Round-3 HIGH regression)
  const pickerCm = createCompareModalState({
    view: 'picker',
    targets: [
      { kind: 'remote', pid: 12345, label: 'PID 12345 (darwin)', detail: 'ipc' },
      { kind: 'wsl', distro: 'Ubuntu', label: 'WSL: Ubuntu', detail: 'Running' },
    ],
  });
  const pickerPlain = stripAnsi(renderCompareModal(pickerCm, 100, 28).lines.join('\n'));
  assert.ok(pickerPlain.includes('PID 12345'), 'picker view must render remote target row');
  assert.ok(pickerPlain.includes('WSL: Ubuntu'), 'picker view must render WSL target row');

  // Switch to diff view for drifted CLAUDE.md and verify unified diff lines render redacted
  const visible = getVisibleCompareItems(cm);
  const ruleIdx = visible.findIndex((it) => it.category === 'rules');
  assert.ok(ruleIdx >= 0);
  cm.selectedIdx = ruleIdx;
  cm.view = 'diff';

  const built = renderCompareModal(cm, 120, 34);
  const diffPlain = stripAnsi(built.lines.join('\n'));
  assert.ok(diffPlain.includes('Redacted Unified Diff'));
  assert.ok(diffPlain.includes('Verify diffs.'));
  assert.match(diffPlain, /\[(?:↑↓|\^v)\/PgUp\/PgDn\] Scroll diff/);
  assert.equal(diffPlain.includes(DECOY_SECRET), false, 'TUI diff view must never leak secret');

  // Dismiss via dismissActiveModal
  assert.equal(dismissActiveModal(state), 'compare');
  assert.equal(state.compareModal, null);
});

test('#669 TUI compare modal keypress navigation, filtering, diff drill-down, export, and confirm-gated apply', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-669-tui-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const report = buildSampleReport();
  const state = createInitialTuiState();
  let renders = 0;
  let lastNotice = null;
  let backupCalled = false;
  const exportedPath = path.join(tmpDir, 'exported-gold.json');

  const core = {
    render: () => { renders += 1; },
    setNotice: (level, text) => { lastNotice = { level, text }; },
  };
  const actions = createCompareActions({
    state,
    runtime: { exited: false },
    core,
    actions: {},
    services: {
      exportGoldSetupManifest: (_p, rep, opts) => {
        fs.writeFileSync(exportedPath, JSON.stringify({ itemCount: rep.items.length, opts }), { mode: 0o600 });
        return { ok: true, path: exportedPath, itemCount: rep.items.length };
      },
      preMutationBackup: async () => {
        backupCalled = true;
        return { ok: true, backupId: 'snap-tui-669' };
      },
      applyCompareSelection: async (_rep, opts) => {
        const b = await opts.preMutationBackup?.(['~/.claude/CLAUDE.md']);
        return { ok: true, backupId: b?.backupId || null, applied: [{ id: 'rules:~/.claude/claude.md' }], skipped: [], manualPlans: [] };
      },
    },
  });

  actions.openCompareModal({ report, targetLabel: 'https://192.168.1.50:45821' });
  assert.ok(state.compareModal);
  const ctx = { state, core, actions };

  // Navigate & filter
  await handleCompareModalKeypress(ctx, '2', { name: '2' }); // Drifted only
  assert.equal(state.compareModal.statusFilter, 'drifted');
  assert.ok(getVisibleCompareItems(state.compareModal).every((i) => i.status === 'drifted'));

  await handleCompareModalKeypress(ctx, '3', { name: '3' }); // Remote-only
  assert.equal(state.compareModal.statusFilter, 'remote-only');
  assert.ok(getVisibleCompareItems(state.compareModal).every((i) => i.status === 'remote-only'));

  await handleCompareModalKeypress(ctx, '4', { name: '4' }); // Local-only
  assert.equal(state.compareModal.statusFilter, 'local-only');
  assert.ok(getVisibleCompareItems(state.compareModal).every((i) => i.status === 'local-only'));

  await handleCompareModalKeypress(ctx, '1', { name: '1' }); // Back to All
  assert.equal(state.compareModal.statusFilter, 'all');

  // Cycle category filter
  await handleCompareModalKeypress(ctx, 'c', { name: 'c' });
  assert.equal(state.compareModal.categoryFilter, 'tools');
  await handleCompareModalKeypress(ctx, '1', { name: '1' });
  state.compareModal.categoryFilter = 'all';

  // Select an item with Space
  const firstItem = getVisibleCompareItems(state.compareModal)[0];
  await handleCompareModalKeypress(ctx, ' ', { name: 'space' });
  assert.equal(state.compareModal.checkedIds.has(firstItem.id), true);

  // Drill into diff view with Enter, scroll down/up (clamped to compareMaxScroll), return with Escape
  const ctxWithHitMap = { state, runtime: { lastHitMap: { compareMaxScroll: 2 } }, core, actions };
  await handleCompareModalKeypress(ctxWithHitMap, '\r', { name: 'return' });
  assert.equal(state.compareModal.view, 'diff');
  await handleCompareModalKeypress(ctxWithHitMap, 'j', { name: 'j' });
  assert.equal(state.compareModal.diffScroll, 1);
  await handleCompareModalKeypress(ctxWithHitMap, '', { name: 'pagedown' });
  assert.equal(state.compareModal.diffScroll, 2, 'diffScroll must clamp to compareMaxScroll');
  await handleCompareModalKeypress(ctxWithHitMap, '\x1b', { name: 'escape' });
  assert.equal(state.compareModal.view, 'list');

  // Export Gold Setup manifest with 'e'
  await handleCompareModalKeypress(ctx, 'e', { name: 'e' });
  await new Promise((r) => setImmediate(r));
  assert.equal(fs.existsSync(exportedPath), true);
  assert.equal(lastNotice?.level, 'ok');

  // Apply with 'a' opens destructive confirm modal listing target paths & Cancel selected by default
  await handleCompareModalKeypress(ctx, 'a', { name: 'a' });
  assert.ok(state.confirm);
  assert.equal(getTopActiveModal(state), 'confirm');
  assert.ok(Array.isArray(state.confirm.lines) && state.confirm.lines.length >= 3, 'confirm modal must list target paths');
  assert.ok(state.confirm.lines.some((l) => l.includes('•')), 'confirm modal must list selected item path/name');
  assert.equal(state.confirm.destructive, true);
  assert.equal(state.confirm.selected, 1, 'confirm modal must default selection to Cancel');
  await state.confirm.onConfirm();
  assert.equal(backupCalled, true);
  assert.ok(lastNotice?.text.includes('snap-tui-669'));

  // Loading/error state must ignore stale 'a' action
  state.confirm = null;
  state.compareModal.loading = true;
  await handleCompareModalKeypress(ctx, 'a', { name: 'a' });
  assert.equal(state.confirm, null, 'loading state must block stale apply action');
  state.compareModal.loading = false;

  // Dismiss confirm, then close compare modal with q
  state.confirm = null;
  await handleCompareModalKeypress(ctx, 'q', { name: 'q' });
  assert.equal(state.compareModal, null);
  assert.ok(renders > 5);
});

async function loadLocalPickerTarget(actions, state, target, platform = process.platform) {
  // Reading the descriptor checks ownership again after prepareRemoteSessionDir.
  // The picker reports failures in modal state instead of rejecting its promise.
  await retryWindowsIdentityTimeout(async () => {
    await actions.loadCompareTarget(target);
    if (state.compareModal?.error) throw new Error(state.compareModal.error);
  }, platform);
}

test('#669 picker preserves ownership refusals, non-Windows errors and repeated timeouts', async () => {
  const timeout = 'Windows identity check failed: spawnSync powershell.exe ETIMEDOUT';
  for (const [platform, error, expected] of [
    ['win32', 'Windows identity check failed: access denied', 1],
    ['win32', 'Inventory timed out', 1],
    ['linux', timeout, 1],
    ['win32', timeout, 2],
  ]) {
    const state = createInitialTuiState();
    let attempts = 0;
    const actions = { loadCompareTarget() { attempts++; state.compareModal = { error }; } };
    await assert.rejects(loadLocalPickerTarget(actions, state, {}, platform), { message: error });
    assert.equal(attempts, expected);
  }
});

test('#669 picker recovers once from a Windows identity timeout stored in modal state', async () => {
  const state = createInitialTuiState();
  let attempts = 0;
  const actions = createCompareActions({
    state,
    runtime: { exited: false },
    core: { render() {} },
    services: {
      callRemote() {
        if (++attempts === 1) {
          // Produce a real spawnSync timeout on every OS, through the trusted probe.
          runTrustedPowerShell('', {
            resolveSystemRoot: () => 'C:\\Windows',
            spawnSync: () => spawnSync(process.execPath, ['-e', 'setTimeout(() => {}, 500)'], {
              timeout: 30, encoding: 'utf8', windowsHide: true,
            }),
          });
        }
        return { host: { label: 'Remote' } };
      },
      collectLocalInventorySnapshot: () => ({ host: { label: 'Local' } }),
    },
  });
  await loadLocalPickerTarget(actions, state, { kind: 'remote', resolvedTarget: {} }, 'win32');
  assert.equal(attempts, 2);
  assert.equal(state.compareModal.error, null);
  assert.ok(state.compareModal.report);
});

test('#669 TUI picker loadCompareTarget resolves local session target carrying both pid and sessionFile', async (t) => {
  const sandbox = createSandbox({ scenario: 'offline' });
  t.after(() => sandbox.remove());

  const ctl = await runHeadlessRemoteTui({
    cols: 110,
    rows: 32,
    http: true,
    listen: '127.0.0.1:0',
    readonly: true,
    skipInitialRefresh: true,
    sessionDir: await prepareRemoteSessionDir(sandbox.env.HM_SANDBOX_SESSION_DIR),
    services: buildSandboxServices('offline'),
    exitFn: () => {},
  });
  t.after(() => {
    try { ctl.exit(0); } catch {}
  });

  const state = createInitialTuiState();
  const actions = createCompareActions({
    state,
    runtime: { exited: false },
    core: { render: () => {}, setNotice: () => {} },
    actions: {},
    services: {
      collectLocalInventorySnapshot: async () => ({
        schemaVersion: 1,
        redacted: true,
        host: { label: 'Local' },
        harnesses: [], utilities: [], lsps: [], apps: [], mcps: [], skills: [], statuslines: [], rules: [], configs: [], shellProfiles: [],
      }),
    },
  });

  // Matches the exact object produced by discoverCompareTargets (both pid and sessionFile present)
  await loadLocalPickerTarget(actions, state, {
    kind: 'remote',
    pid: process.pid,
    sessionFile: ctl.remoteServer.sessionFile,
    label: `PID ${process.pid}`,
  });
  assert.equal(state.compareModal?.error, null, `picker loadCompareTarget must not fail: ${state.compareModal?.error}`);
  assert.ok(state.compareModal?.report);
});

test('#669 TUI integration: remote `action open-modal compare` opens the compare modal in a sandboxed headless TUI', async (t) => {
  const sandbox = createSandbox({ scenario: 'offline' });
  t.after(() => sandbox.remove());

  const ctl = await runHeadlessRemoteTui({
    cols: 110,
    rows: 32,
    http: true,
    listen: '127.0.0.1:0',
    skipInitialRefresh: true,
    sessionDir: await prepareRemoteSessionDir(sandbox.env.HM_SANDBOX_SESSION_DIR),
    services: buildSandboxServices('offline'),
    exitFn: () => {},
  });
  t.after(() => {
    try { ctl.exit(0); } catch {}
  });

  const target = { transport: 'http', url: ctl.remoteServer.httpUrl, token: ctl.remoteServer.token, allowInsecureHttp: false };
  const openRes = await callRemote(target, 'action', { action: 'open-modal', value: 'compare' });
  assert.equal(openRes.activeModal, 'compare');

  const screen = await callRemote(target, 'screen', {});
  assert.equal(screen.activeModal, 'compare');
  assert.ok(screen.text.includes('Compare'), 'rendered remote TUI screen should show Compare modal');
  const geom = analyzeScreenGeometry(screen.text, { cols: screen.cols, rows: screen.rows });
  assert.equal(geom.ok, true, `remote compare modal geometry must pass: ${JSON.stringify(geom)}`);
});
