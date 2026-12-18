// Remote input source tagging and the remote mutation gate (#496)

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';

import {
  GUARDED_SERVICES,
  createMutationGate,
  getInputSource,
  guardMutationServices,
  runWithInputSource,
} from '../../src/remote/capability.js';
import { runTui } from '../../src/tui.js';
import { callRemote, resolveRemoteTarget } from '../../src/remote/client.js';
import { DEFAULT_CONFIG } from '../../src/config.js';
import { readActivityLog } from '../../src/activity-log.js';
import { buildSpawnArgs } from '../../src/remote/headless.js';

const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-cap-496-'));
process.env.HM_CONFIG_DIR = configDir;
test.after(() => fs.rmSync(configDir, { recursive: true, force: true }));

test('input source defaults to local and follows async continuations', async () => {
  assert.equal(getInputSource(), 'local');
  await runWithInputSource('remote', async () => {
    await new Promise((r) => setTimeout(r, 1));
    assert.equal(getInputSource(), 'remote');
  });
  assert.equal(getInputSource(), 'local');
});

test('every guarded service is blocked from remote input, allowed locally and with the opt-in', async () => {
  for (const name of Object.keys(GUARDED_SERVICES)) {
    for (const allowMutations of [false, true]) {
      let calls = 0;
      const denied = [];
      const allowed = [];
      const gate = createMutationGate({
        allowMutations,
        onDenied: (d) => denied.push(d),
        onAllowed: (op) => allowed.push(op),
      });
      const services = guardMutationServices({ [name]: () => ((calls += 1), 'ran') }, gate);

      assert.equal(services[name](), 'ran', `${name} must run for local input`);
      assert.equal(allowed.length, 0, `${name}: local input is not audited`);

      const res = await runWithInputSource('remote', () => services[name]());
      if (allowMutations) {
        assert.equal(res, 'ran', `${name} must run with --remote-allow-mutations`);
        assert.equal(calls, 2);
        assert.equal(allowed.length, 1, `${name} must be audited`);
      } else {
        assert.equal(calls, 1, `${name} must not run for remote input`);
        assert.equal(denied.length, 1);
        assert.equal(denied[0].code, 'MUTATION_FORBIDDEN');
      }
    }
  }
});

test('guarded services cover every privileged operation in the issue', () => {
  for (const name of [
    'saveConfig', 'saveConfigSafe', 'replaceConfigSafe', 'updateHostHarness', 'updateWslHarness',
    'installDiscoverHarness', 'repairHostHarness', 'removeInstallAction', 'runStreamingCommand', 'runSelfUpdate',
    'fixHarnessArch', 'addDirToUserPath', 'cleanLeftoverArtifacts', 'approveAndRebuildNpmScripts',
    'restoreBackupSnapshot', 'createBackupSnapshot', 'setBackupSnapshotPinned', 'startInteractiveHandoff',
    'openSplitHandoff', 'launchInMux', 'openSessionInTerminal', 'launchDesktopApp', 'openExternalTarget',
    'submitBugReportViaGh',
  ]) {
    assert.ok(GUARDED_SERVICES[name], `${name} must be guarded`);
  }
});

test('headless spawn forwards --remote-allow-mutations only when asked', () => {
  assert.ok(buildSpawnArgs({ allowMutations: true }).includes('--remote-allow-mutations'));
  assert.equal(buildSpawnArgs({}).includes('--remote-allow-mutations'), false);
});

function mockTty() {
  const stdin = new PassThrough();
  stdin.isTTY = true;
  stdin.setRawMode = () => stdin;
  const stdout = new EventEmitter();
  stdout.isTTY = true;
  stdout.columns = 120;
  stdout.rows = 34;
  stdout.write = () => true;
  return { stdin, stdout, signalTarget: new EventEmitter() };
}

const tick = () => new Promise((r) => setTimeout(r, 60));

async function withSession({ allowMutations = false } = {}, fn) {
  const sessionDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-cap-s-'));
  const tty = mockTty();
  const writes = [];
  const opened = [];
  let config = { ...DEFAULT_CONFIG, viewMode: 'full', environmentId: '00000000-0000-4000-8000-000000000496' };
  const save = (patch) => {
    writes.push(patch);
    config = { ...config, ...patch };
    return { ok: true, config, path: '' };
  };
  const ctl = await runTui({
    stdin: tty.stdin,
    stdout: tty.stdout,
    signalTarget: tty.signalTarget,
    exitFn: () => {},
    env: { TERM: 'xterm-256color', HM_NO_WELCOME: '1' },
    skipInitialRefresh: true,
    initialState: {
      config,
      harnesses: [{ id: 'claude', name: 'Claude Code', installed: true, installedVersion: '1.2.3', source: 'npm', health: 'ok' }],
    },
    services: {
      configFileExists: () => true,
      loadConfig: () => config,
      saveConfig: save,
      saveConfigSafe: save,
      replaceConfigSafe: save,
      openExternalTarget: (target) => (opened.push(target), true),
    },
    remoteControl: { enabled: true, ipc: true, sessionDir, allowMutations },
  });
  const target = resolveRemoteTarget({ sessionDir, pid: process.pid });
  const rpc = (method, params) => callRemote(target, method, params);
  const sources = [];
  /** A confirm dialog whose callback performs a privileged write. */
  const armConfirm = () => {
    ctl.state.confirm = {
      title: 'Change registry',
      message: 'Write config?',
      onConfirm: (ctx) => {
        sources.push(ctx?.source);
        ctl.persistConfig({ registryUrl: 'https://registry.example.test' });
      },
    };
    ctl.render();
  };
  try {
    await fn({ ctl, tty, rpc, writes, opened, sources, armConfirm });
  } finally {
    ctl.exit(0);
    fs.rmSync(sessionDir, { recursive: true, force: true });
  }
}

const REMOTE_CONFIRMS = {
  key: (rpc) => rpc('key', { key: 'y' }),
  keys: (rpc) => rpc('keys', { keys: ['y'] }),
  type: (rpc) => rpc('type', { text: 'y' }),
};

for (const [method, send] of Object.entries(REMOTE_CONFIRMS)) {
  test(`remote "${method}" cannot confirm a config write by default`, async () => {
    await withSession({}, async ({ ctl, rpc, writes, sources, armConfirm }) => {
      armConfirm();
      await send(rpc);
      await tick();
      assert.deepEqual(writes, []);
      assert.deepEqual(sources, ['remote']);
      assert.match(ctl.state.notice?.text || '', /Read-only remote session: cannot write config\.json/);
      assert.equal((ctl.state.notice?.text || '').includes('MUTATION_FORBIDDEN'), false);
      assert.equal(ctl.state.toast, null);
      assert.match(ctl.state.noticeHistory?.[0]?.text || '', /MUTATION_FORBIDDEN/);
    });
  });

  test(`remote "${method}" confirms a config write with allowMutations, and audits it`, async () => {
    await withSession({ allowMutations: true }, async ({ rpc, writes, sources, armConfirm }) => {
      armConfirm();
      await send(rpc);
      await tick();
      assert.equal(writes.length, 1);
      assert.deepEqual(sources, ['remote']);
      const entries = readActivityLog().entries.filter((e) => e.action === 'remote');
      assert.ok(entries.some((e) => e.targets.includes('write config.json')), JSON.stringify(entries));
    });
  });
}

test('the RPC response reports MUTATION_FORBIDDEN', async () => {
  await withSession({}, async ({ rpc, armConfirm }) => {
    armConfirm();
    const res = await rpc('key', { key: 'y' });
    assert.equal(res.blocked?.code, 'MUTATION_FORBIDDEN');
    assert.equal(res.blocked?.operation, 'write config.json');
  });
});

test('remote mouse click on the confirm button is gated at execution time', async () => {
  for (const allowMutations of [false, true]) {
    await withSession({ allowMutations }, async ({ ctl, rpc, writes, sources, armConfirm }) => {
      armConfirm();
      const hit = ctl.getLastHitMap().confirmBtns;
      assert.ok(hit);
      await rpc('mouse', { action: 'click', col: hit.yesStart, row: hit.row });
      await tick();
      assert.deepEqual(sources, ['remote']);
      assert.equal(writes.length, allowMutations ? 1 : 0);
    });
  }
});

test('physical keyboard input still writes config while a remote server is running', async () => {
  await withSession({}, async ({ tty, writes, sources, armConfirm }) => {
    armConfirm();
    tty.stdin.write('y');
    await tick();
    assert.equal(writes.length, 1);
    assert.deepEqual(sources, ['local']);
  });
});

test('a repaint from remote-started background work does not lock a dialog opened locally', async () => {
  await withSession({}, async ({ ctl, tty, writes, armConfirm }) => {
    armConfirm();
    runWithInputSource('remote', () => ctl.render());
    tty.stdin.write('y');
    await tick();
    assert.equal(writes.length, 1, String(ctl.state.notice?.text));
  });
});

test('a dialog touched by remote input cannot be confirmed into a write by a local key', async () => {
  await withSession({}, async ({ tty, rpc, writes, armConfirm }) => {
    armConfirm();
    await rpc('key', { key: 'down' });
    tty.stdin.write('y');
    await tick();
    assert.deepEqual(writes, []);
  });
});

test('remote paste then Enter in the registry URL editor does not write config', async () => {
  for (const allowMutations of [false, true]) {
    await withSession({ allowMutations }, async ({ ctl, rpc, writes }) => {
      await rpc('action', { action: 'open-modal', value: 'settings' });
      await tick();
      const sm = ctl.state.settingsModal;
      sm.mode = 'edit-url';
      sm.inputBuffer = '';
      await rpc('paste', { text: 'https://registry.example.test/r.json' });
      await rpc('key', { key: 'enter' });
      await tick();
      assert.equal(writes.some((w) => 'registryUrl' in w), allowMutations, JSON.stringify(writes));
    });
  }
});

test('remote navigation still works without allowMutations', async () => {
  await withSession({}, async ({ ctl, rpc, writes }) => {
    await rpc('action', { action: 'tab', value: 'doctor' });
    await rpc('key', { key: '?' });
    await tick();
    assert.equal(ctl.state.showHelp, true);
    await rpc('key', { key: 'escape' });
    assert.deepEqual(writes, []);
  });
});

test('remote server start and stop are audit-logged, and info reports the capability', async () => {
  fs.rmSync(path.join(configDir, 'activity.jsonl'), { force: true });
  await withSession({}, async ({ rpc }) => {
    assert.equal((await rpc('info')).allowMutations, false);
  });
  const summaries = readActivityLog().entries.filter((e) => e.action === 'remote').map((e) => e.summary);
  assert.ok(summaries.some((s) => /started/i.test(s)), String(summaries));
  assert.ok(summaries.some((s) => /stopped/i.test(s)), String(summaries));
});

test('remote view switching applies for the session without writing config.json', async () => {
  await withSession({}, async ({ ctl, rpc, writes }) => {
    await rpc('key', { key: 'V' });
    await tick();
    assert.equal(ctl.state.config.viewMode, 'simple', String(ctl.state.notice?.text));
    await rpc('key', { key: 'V' });
    await tick();
    assert.equal(ctl.state.config.viewMode, 'full');
    assert.deepEqual(writes, []);
  });
});

test('a dialog opened by a remote "action" cannot be committed by a local key', async () => {
  for (const allowMutations of [false, true]) {
    await withSession({ allowMutations }, async ({ ctl, tty, rpc, writes }) => {
      await rpc('action', { action: 'open-modal', value: 'settings' });
      await tick();
      ctl.state.settingsModal.mode = 'edit-url';
      ctl.state.settingsModal.inputBuffer = 'https://registry.example.test/r.json';
      tty.stdin.write('\r');
      await tick();
      assert.equal(writes.some((w) => 'registryUrl' in w), allowMutations, JSON.stringify(writes));
    });
  }
});
