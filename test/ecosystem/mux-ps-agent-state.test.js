import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';

import { DEFAULT_CONFIG } from '../../src/config.js';
import { parseCliArgs, createCliContext } from '../../src/cli/shared.js';
import { cmdPs } from '../../src/cli/status.js';
import { scanRunningProcesses } from '../../src/processes.js';
import { runTui } from '../../src/tui.js';
import { buildProcessesModal } from '../../src/tui/modals.js';
import { setColorEnabled, setIconMode, stripAnsi, visibleLength } from '../../src/ansi.js';
import { validateCliJsonPayload } from '../../src/json-contracts.js';
import { listRexPanes } from '../../src/mux/rex.js';
import { listHerdrPanes } from '../../src/mux/herdr.js';
import { listTmuxPanes } from '../../src/mux/tmux.js';
import {
  listLiveMuxPanes,
  joinProcessesWithMuxPanes,
  parseRexProgramStatusOutput,
  normalizeHerdrAgentStatus,
  sortMuxPanesByUrgency,
  countBlockedMuxPanes,
  findFirstBlockedMuxPaneIndex,
  formatAgentStatusPlainLabel,
  resolvePreservedMuxPaneIndex,
} from '../../src/mux/index.js';

// Captured, sanitized Rex 1.0.2-preview.3 (API revision 41) & Herdr 0.9.5 fixtures.
// Untrusted `msg` and `title` values below contain canary strings that MUST NEVER appear in output.
const CANARY_MSG = 'SECRET_PROMPT_APPROVE_CMD_/Users/example/private-key';
const CANARY_TITLE = 'SECRET_STATUS_TITLE_DO_NOT_LEAK';
const CANARY_HERDR_MSG = 'HERDR_SECRET_PROMPT_TEXT';

const SESS_AGENTS = 'session:019d1000-0000-7000-8000-000000000001';
const HOST_ID = '019d1000-0000-7000-8000-0000000000aa';
const WIN_1 = 'window:019d1000-0000-7000-8000-000000000301';
const LAYER_1 = 'layer:019d1000-0000-7000-8000-000000000401';

const BLK_BLOCKED = 'block:019d1000-0000-7000-8000-000000000101';
const BLK_ERROR = 'block:019d1000-0000-7000-8000-000000000102';
const BLK_WORKING = 'block:019d1000-0000-7000-8000-000000000103';
const BLK_UNKNOWN_STATE = 'block:019d1000-0000-7000-8000-000000000104';
const BLK_EMPTY = 'block:019d1000-0000-7000-8000-000000000105';
const BLK_SLOW_STATUS = 'block:019d1000-0000-7000-8000-000000000106';

const REX_CAPTURED_PROGRAM_STATUS = {
  // Root agent is working while a child subagent is blocked on permission -> must resolve to `blocked`
  [BLK_BLOCKED]: {
    records: [
      {
        id: 'root',
        state: 'working',
        app: 'claude-code',
        effective_app: 'claude-code',
        title: CANARY_TITLE,
        msg: 'running main loop',
        updated_at: '2026-04-12T18:00:01Z',
        owner: { pid: 4210, name: 'claude.exe.old.987654' },
      },
      {
        id: 'subagent-1',
        state: 'blocked',
        kind: 'permission',
        app: 'hm-probe',
        effective_app: 'claude-code',
        title: CANARY_TITLE,
        msg: CANARY_MSG,
        updated_at: '2026-04-12T18:00:02Z',
        owner: { pid: 10072, name: 'python.exe' },
      },
    ],
  },
  [BLK_ERROR]: {
    records: [
      {
        state: 'error',
        app: 'antigravity',
        effective_app: 'antigravity',
        title: CANARY_TITLE,
        msg: CANARY_MSG,
        updated_at: '2026-04-12T18:01:00Z',
        owner: { pid: 5511, name: 'agy.exe' },
      },
    ],
  },
  [BLK_WORKING]: {
    records: [
      {
        state: 'working',
        app: 'claude-code',
        effective_app: 'claude-code',
        updated_at: '2026-04-12T18:02:00Z',
        owner: { pid: 4211, name: 'claude.exe.old.111222' },
      },
    ],
  },
  // Unknown Rex state value must map to `idle`
  [BLK_UNKNOWN_STATE]: {
    records: [
      {
        state: 'paused_custom',
        kind: 'unsupported_kind',
        app: 'codex',
        effective_app: 'codex',
        msg: CANARY_MSG,
        updated_at: '2026-04-12T18:03:00Z',
        owner: { pid: 6611, name: 'codex.exe' },
      },
    ],
  },
  // Empty records -> null
  [BLK_EMPTY]: {
    records: [],
  },
};

// Captured, sanitized Herdr 0.9.5 `herdr api snapshot` payload with `agent_status` on panes and agents
const HERDR_095_SNAPSHOT = {
  id: 'req-snap-1078',
  ok: true,
  result: {
    snapshot: {
      panes: [
        {
          pane_id: 'w1:p1',
          workspace_id: 'w1',
          tab_id: 'w1:t1',
          title: 'herdr-blocked',
          foreground_command: 'gemini',
          foreground_pid: 7101,
          agent_status: 'working',
          msg: CANARY_HERDR_MSG,
          focused: false,
        },
        {
          pane_id: 'w1:p2',
          workspace_id: 'w1',
          tab_id: 'w1:t1',
          title: 'herdr-done',
          foreground_command: 'opencode',
          foreground_pid: 7102,
          agent_status: 'done',
          agent_kind: 'opencode',
          updated_at: '2026-04-12T18:04:00Z',
          focused: false,
        },
        {
          pane_id: 'w1:p3',
          workspace_id: 'w1',
          tab_id: 'w1:t1',
          title: 'herdr-idle',
          foreground_command: 'aider',
          foreground_pid: 7103,
          agent_status: 'idle',
          focused: false,
        },
        {
          pane_id: 'w1:p4',
          workspace_id: 'w1',
          tab_id: 'w1:t1',
          title: 'herdr-unknown',
          foreground_command: 'goose',
          foreground_pid: 7104,
          agent_status: 'unknown',
          focused: false,
        },
      ],
      agents: [
        // Agent record reports `blocked` for w1:p1 while pane reported `working` -> more urgent `blocked` wins
        {
          pane_id: 'w1:p1',
          agent_kind: 'gemini',
          agent_status: 'blocked',
          updated_at: '2026-04-12T18:05:00Z',
        },
      ],
    },
  },
};

function makeFakeTty(columns = 100, rows = 30) {
  const stdin = new PassThrough();
  stdin.isTTY = true;
  stdin.setRawMode = () => {};
  const stdout = new PassThrough();
  stdout.isTTY = true;
  stdout.columns = columns;
  stdout.rows = rows;
  let outBuf = '';
  stdout.on('data', (chunk) => {
    outBuf += chunk.toString('utf8');
  });
  return {
    stdin,
    stdout,
    getOut: () => outBuf,
    clearOut: () => {
      outBuf = '';
    },
  };
}

async function waitUntil(pred, timeoutMs = 10000, intervalMs = 15, label = 'condition') {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pred()) return;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  if (pred()) return;
  throw new Error(`waitUntil timed out waiting for ${label} after ${timeoutMs}ms`);
}

test('#1078 AC3/AC4/AC5: parseRexProgramStatusOutput resolves subagent urgency, effective_app, unknown states, empty records, and strips msg/title', () => {
  // Working root + blocked child -> blocked with permission kind, effective_app (never owner.name), no msg/title
  const multi = parseRexProgramStatusOutput(JSON.stringify(REX_CAPTURED_PROGRAM_STATUS[BLK_BLOCKED]));
  assert.deepEqual(multi, {
    state: 'blocked',
    kind: 'permission',
    app: 'claude-code',
    updatedAt: '2026-04-12T18:00:02Z',
  });
  assert.equal('msg' in multi, false);
  assert.equal('title' in multi, false);

  // Unknown Rex state -> idle; unknown kind -> null
  const unknownState = parseRexProgramStatusOutput(JSON.stringify(REX_CAPTURED_PROGRAM_STATUS[BLK_UNKNOWN_STATE]));
  assert.deepEqual(unknownState, {
    state: 'idle',
    kind: null,
    app: 'codex',
    updatedAt: '2026-04-12T18:03:00Z',
  });

  // Never falls back to owner.name when effective_app and app are absent
  const ownerOnly = parseRexProgramStatusOutput(
    JSON.stringify({
      records: [
        {
          state: 'working',
          owner: { pid: 10072, name: 'claude.exe.old.12345' },
          msg: CANARY_MSG,
          title: CANARY_TITLE,
        },
      ],
    })
  );
  assert.deepEqual(ownerOnly, {
    state: 'working',
    kind: null,
    app: null,
    updatedAt: null,
  });

  // Valid kinds: permission, question, auth
  for (const kind of ['permission', 'question', 'auth']) {
    const parsed = parseRexProgramStatusOutput(
      JSON.stringify({
        result: {
          records: [{ state: 'blocked', kind: kind.toUpperCase(), effective_app: 'claude-code' }],
        },
      })
    );
    assert.equal(parsed?.kind, kind);
  }

  // Empty records, missing records, invalid JSON -> null
  assert.equal(parseRexProgramStatusOutput(JSON.stringify({ records: [] })), null);
  assert.equal(parseRexProgramStatusOutput(JSON.stringify({})), null);
  assert.equal(parseRexProgramStatusOutput('not-json'), null);
  assert.equal(parseRexProgramStatusOutput(''), null);
});

test('#1078 AC4/AC5: Herdr 0.9.5 snapshot parses agent_status without extra calls, merges pane+agent urgency, and maps unknown/missing to null', async () => {
  const calls = [];
  const res = await listHerdrPanes({
    binary: '/usr/local/bin/herdr',
    runner: async (cmd, args, runOpts) => {
      assert.equal(runOpts.shell, false);
      calls.push([cmd, ...args]);
      return { ok: true, code: 0, stdout: JSON.stringify(HERDR_095_SNAPSHOT), stderr: '' };
    },
  });

  assert.equal(res.ok, true);
  // Single `herdr api snapshot` call only — no extra probe needed
  assert.deepEqual(calls, [['/usr/local/bin/herdr', 'api', 'snapshot']]);
  assert.equal(res.panes.length, 4);

  const p1 = res.panes.find((p) => p.paneId === 'w1:p1');
  const p2 = res.panes.find((p) => p.paneId === 'w1:p2');
  const p3 = res.panes.find((p) => p.paneId === 'w1:p3');
  const p4 = res.panes.find((p) => p.paneId === 'w1:p4');

  assert.deepEqual(p1.agentStatus, {
    state: 'blocked',
    kind: null,
    app: 'gemini',
    updatedAt: '2026-04-12T18:05:00Z',
  });
  assert.deepEqual(p2.agentStatus, {
    state: 'done',
    kind: null,
    app: 'opencode',
    updatedAt: '2026-04-12T18:04:00Z',
  });
  assert.deepEqual(p3.agentStatus, {
    state: 'idle',
    kind: null,
    app: null,
    updatedAt: null,
  });
  assert.equal(p4.agentStatus, null, 'Herdr agent_status: "unknown" must map to null');

  // Unrecognized or error status from Herdr maps to null
  assert.equal(normalizeHerdrAgentStatus({ agent_status: 'error' }), null);
  assert.equal(normalizeHerdrAgentStatus({ agent_status: 'unknown' }), null);
  assert.equal(normalizeHerdrAgentStatus({}), null);
  assert.ok(!JSON.stringify(p1.agentStatus).includes(CANARY_HERDR_MSG));
});

test('#1078 AC4: Rex failed or slow program_status call gives null and never hides the pane; tmux is always null', async () => {
  const rexCalls = [];
  const rexRes = await listRexPanes({
    binary: 'C:\\Program Files\\Rex Server\\rex.exe',
    statusTimeoutMs: 60,
    totalTimeoutMs: 2000,
    runner: async (cmd, args, runOpts) => {
      assert.equal(runOpts.shell, false);
      rexCalls.push([cmd, ...args]);
      if (args[1] === 'ls') {
        return { ok: true, code: 0, stdout: JSON.stringify({ sessions: [{ session_id: SESS_AGENTS, label: 'agents' }] }), stderr: '' };
      }
      if (args[1] === 'block' && args[2] === 'ls') {
        return {
          ok: true,
          code: 0,
          stdout: JSON.stringify({
            blocks: [
              { block_id: BLK_BLOCKED, label: 'claude', creator_name: 'com.superlogical.terminal', flavor: 'com.superlogical.terminal.shell', host_id: HOST_ID, window_id: WIN_1, layer_id: LAYER_1 },
              { block_id: BLK_EMPTY, label: 'empty', creator_name: 'com.superlogical.terminal', flavor: 'com.superlogical.terminal.shell', host_id: HOST_ID, window_id: WIN_1, layer_id: LAYER_1 },
              { block_id: BLK_SLOW_STATUS, label: 'slow', creator_name: 'com.superlogical.terminal', flavor: 'com.superlogical.terminal.shell', host_id: HOST_ID, window_id: WIN_1, layer_id: LAYER_1 },
            ],
          }),
          stderr: '',
        };
      }
      const payload = JSON.parse(args[6]);
      if (payload.method === 'process') {
        const pidByBlock = { [BLK_BLOCKED]: 4210, [BLK_EMPTY]: 4211, [BLK_SLOW_STATUS]: 4212 };
        return {
          ok: true,
          code: 0,
          stdout: JSON.stringify({ foreground: { pid: pidByBlock[payload.block_id], name: 'claude.exe', cwd: 'C:\\src\\app' } }),
          stderr: '',
        };
      }
      if (payload.method === 'program_status') {
        if (payload.block_id === BLK_BLOCKED) {
          return { ok: true, code: 0, stdout: JSON.stringify(REX_CAPTURED_PROGRAM_STATUS[BLK_BLOCKED]), stderr: '' };
        }
        if (payload.block_id === BLK_EMPTY) {
          // Simulate failure on status call
          return { ok: false, code: 1, stdout: '', stderr: 'Error: method_failed\n' };
        }
        // Simulate slow status call that exceeds statusTimeoutMs
        await new Promise((r) => setTimeout(r, 500));
        return { ok: true, code: 0, stdout: JSON.stringify({ records: [{ state: 'working' }] }), stderr: '' };
      }
      return { ok: false, code: 1, stdout: '', stderr: 'unexpected' };
    },
  });

  assert.equal(rexRes.ok, true);
  // All 3 panes survive despite one failed status call and one timed-out status call
  assert.equal(rexRes.panes.length, 3);
  assert.ok(rexCalls.every((c) => c[1] === '--autostart=false'), 'Every Rex call must pass --autostart=false');
  assert.equal(rexRes.panes.find((p) => p.paneId === BLK_BLOCKED).agentStatus?.state, 'blocked');
  assert.equal(rexRes.panes.find((p) => p.paneId === BLK_EMPTY).agentStatus, null);
  assert.equal(rexRes.panes.find((p) => p.paneId === BLK_SLOW_STATUS).agentStatus, null);

  // tmux panes always have agentStatus: null
  const tmuxRes = await listTmuxPanes({
    binary: '/usr/bin/tmux',
    runner: async () => ({
      ok: true,
      code: 0,
      stdout: '%1\tmain\t0\t0\t4210\t1\tclaude\t/home/dev/repo\tClaude Code\n',
      stderr: '',
    }),
  });
  assert.equal(tmuxRes.ok, true);
  assert.equal(tmuxRes.panes.length, 1);
  assert.equal(tmuxRes.panes[0].agentStatus, null);
});

test('#1078 AC1/AC2/AC5/AC6: hm ps and hm ps --json sort blocked->error->done->working->idle->null, validate contract, omit msg/title, and stay readable without color', async () => {
  const procInfo = await scanRunningProcesses({
    platform: 'linux',
    harnesses: [
      { id: 'claude', name: 'Claude Code', commands: ['claude'] },
      { id: 'agy', name: 'Antigravity CLI', commands: ['agy'] },
      { id: 'codex', name: 'OpenAI Codex CLI', commands: ['codex'] },
      { id: 'gemini', name: 'Gemini CLI', commands: ['gemini'] },
      { id: 'opencode', name: 'OpenCode', commands: ['opencode'] },
      { id: 'aider', name: 'Aider', commands: ['aider'] },
      { id: 'goose', name: 'Goose', commands: ['goose'] },
    ],
    desktopApps: [],
    rawProcesses: [
      { name: 'claude', lower: 'claude', pid: 4210, ramBytes: 180 * 1024 * 1024 },
      { name: 'claude', lower: 'claude', pid: 4211, ramBytes: 120 * 1024 * 1024 },
      { name: 'agy', lower: 'agy', pid: 5511, ramBytes: 110 * 1024 * 1024 },
      { name: 'codex', lower: 'codex', pid: 6611, ramBytes: 90 * 1024 * 1024 },
      { name: 'gemini', lower: 'gemini', pid: 7101, ramBytes: 80 * 1024 * 1024 },
      { name: 'opencode', lower: 'opencode', pid: 7102, ramBytes: 70 * 1024 * 1024 },
      { name: 'aider', lower: 'aider', pid: 7103, ramBytes: 60 * 1024 * 1024 },
      { name: 'goose', lower: 'goose', pid: 7104, ramBytes: 50 * 1024 * 1024 },
    ],
  });

  // Deliberately unsorted mix of tmux (null), Herdr (unknown/idle/done/blocked), and Rex (empty/unknown->idle/working/error/blocked)
  const muxRes = await listLiveMuxPanes({
    env: { TMUX: '/tmp/tmux-1000/default,100,0', REX_SESSION: 'agents', HERDR_ENV: '1' },
    binaries: { tmux: '/usr/bin/tmux', rex: '/usr/local/bin/rex', herdr: '/usr/local/bin/herdr', wt: null },
    runner: async (cmd, args) => {
      if (cmd.includes('tmux')) {
        return { ok: true, code: 0, stdout: '%9\tmain\t0\t0\t4210\t1\tclaude\t/home/dev/repo\tClaude\n', stderr: '' };
      }
      if (cmd.includes('herdr') && args[0] === 'pane' && args[1] === 'current') {
        return { ok: true, code: 0, stdout: JSON.stringify({ ok: true, result: { pane: { pane_id: 'w1:p1' } } }), stderr: '' };
      }
      if (cmd.includes('herdr') && args[0] === 'api' && args[1] === 'snapshot') {
        return { ok: true, code: 0, stdout: JSON.stringify(HERDR_095_SNAPSHOT), stderr: '' };
      }
      if (cmd.includes('rex') && args[1] === 'ls') {
        return { ok: true, code: 0, stdout: JSON.stringify({ sessions: [{ session_id: SESS_AGENTS, label: 'agents' }] }), stderr: '' };
      }
      if (cmd.includes('rex') && args[1] === 'block') {
        return {
          ok: true,
          code: 0,
          stdout: JSON.stringify({
            blocks: [
              { block_id: BLK_EMPTY, label: 'rex-empty', creator_name: 'com.superlogical.terminal' },
              { block_id: BLK_UNKNOWN_STATE, label: 'rex-unknown', creator_name: 'com.superlogical.terminal' },
              { block_id: BLK_WORKING, label: 'rex-working', creator_name: 'com.superlogical.terminal' },
              { block_id: BLK_ERROR, label: 'rex-error', creator_name: 'com.superlogical.terminal' },
              { block_id: BLK_BLOCKED, label: 'rex-blocked', creator_name: 'com.superlogical.terminal' },
            ],
          }),
          stderr: '',
        };
      }
      if (cmd.includes('rex') && args[5] === 'block.method') {
        const payload = JSON.parse(args[6]);
        if (payload.method === 'process') {
          const procMap = {
            [BLK_BLOCKED]: { foreground: { pid: 4210, name: 'claude.exe.old.987654' } },
            [BLK_ERROR]: { foreground: { pid: 5511, name: 'agy' } },
            [BLK_WORKING]: { foreground: { pid: 4211, name: 'claude' } },
            [BLK_UNKNOWN_STATE]: { foreground: { pid: 6611, name: 'codex' } },
            [BLK_EMPTY]: { foreground: { pid: 7104, name: 'goose' } },
          };
          return { ok: true, code: 0, stdout: JSON.stringify(procMap[payload.block_id]), stderr: '' };
        }
        return {
          ok: true,
          code: 0,
          stdout: JSON.stringify(REX_CAPTURED_PROGRAM_STATUS[payload.block_id] ?? { records: [] }),
          stderr: '',
        };
      }
      return { ok: false, code: 1, stdout: '', stderr: '' };
    },
  });

  // 1. Verify `hm ps --json`
  const origLog = console.log;
  const jsonLines = [];
  console.log = (...a) => jsonLines.push(a.join(' '));
  try {
    await cmdPs(createCliContext(parseCliArgs(['ps', '--json'])), {
      scanRunningProcesses: async () => procInfo,
      listLiveMuxPanes: async () => muxRes,
    });
  } finally {
    console.log = origLog;
  }

  const rawJsonText = jsonLines.join('\n');
  assert.ok(!rawJsonText.includes(CANARY_MSG), 'msg must never appear in hm ps --json');
  assert.ok(!rawJsonText.includes(CANARY_TITLE), 'program_status title must never appear in hm ps --json');
  assert.ok(!rawJsonText.includes(CANARY_HERDR_MSG), 'herdr msg must never appear in hm ps --json');

  const psJson = JSON.parse(rawJsonText);
  const contractCheck = validateCliJsonPayload('ps', psJson);
  assert.equal(contractCheck.ok, true, `ps JSON contract must pass: ${contractCheck.errors.join('; ')}`);

  // Verify exact urgency order: blocked, blocked, error, done, working, idle, idle, null, null, null
  const stateSeq = psJson.mux.panes.map((p) => p.agentStatus?.state ?? null);
  assert.deepEqual(stateSeq, ['blocked', 'blocked', 'error', 'done', 'working', 'idle', 'idle', null, null, null]);

  // Verify tmux pane always has agentStatus: null
  const tmuxPane = psJson.mux.panes.find((p) => p.backend === 'tmux');
  assert.equal(tmuxPane.agentStatus, null);

  // Verify contract rejects untrusted msg/title on agentStatus
  const badPayload = structuredClone(psJson);
  badPayload.mux.panes[0].agentStatus = { ...badPayload.mux.panes[0].agentStatus, msg: 'leak' };
  const badCheck = validateCliJsonPayload('ps', badPayload);
  assert.equal(badCheck.ok, false, 'JSON contract validator must reject msg on agentStatus');

  // 2. Verify human-readable `hm ps` WITHOUT color (NO_COLOR / color disabled)
  const textLines = [];
  setColorEnabled(false);
  console.log = (...a) => textLines.push(a.join(' '));
  try {
    await cmdPs(createCliContext(parseCliArgs(['ps'])), {
      scanRunningProcesses: async () => procInfo,
      listLiveMuxPanes: async () => muxRes,
    });
  } finally {
    console.log = origLog;
    setColorEnabled(true);
  }

  const plainPs = textLines.join('\n');
  assert.equal(plainPs, stripAnsi(plainPs), 'Color-disabled output must contain zero ANSI escape codes');
  assert.ok(plainPs.includes('Live Agent Panes (2 waiting):'), 'Must show waiting count in plain text');
  assert.ok(plainPs.includes('[blocked: permission]'), 'Blocked permission state must be readable without color');
  assert.ok(plainPs.includes('[blocked]'), 'Herdr blocked state must be readable without color');
  assert.ok(plainPs.includes('[error]'), 'Error state must be readable without color');
  assert.ok(plainPs.includes('[done]'), 'Done state must be readable without color');
  assert.ok(plainPs.includes('[working]'), 'Working state must be readable without color');
  assert.ok(plainPs.includes('[idle]'), 'Idle state must be readable without color');
  assert.ok(!plainPs.includes(CANARY_MSG), 'msg must never appear in hm ps output');
  assert.ok(!plainPs.includes(CANARY_TITLE), 'program_status title must never appear in hm ps output');
  assert.ok(!plainPs.includes(CANARY_HERDR_MSG), 'herdr msg must never appear in hm ps output');

  // Verify blocked appears BEFORE error, done, working, idle in the Live Agent Panes section
  const paneSectionStart = plainPs.indexOf('Live Agent Panes');
  const paneSection = plainPs.slice(paneSectionStart);
  const posBlocked = paneSection.indexOf('[blocked: permission]');
  const posError = paneSection.indexOf('[error]');
  const posDone = paneSection.indexOf('[done]');
  const posWorking = paneSection.indexOf('[working]');
  const posIdle = paneSection.indexOf('[idle]');
  assert.ok(posBlocked >= 0 && posBlocked < posError && posError < posDone && posDone < posWorking && posWorking < posIdle);
});

test('#1078 AC1/AC5/AC6: TUI M modal renders urgency order, N waiting count, color-free badges, and `b` jumps to first blocked pane', async () => {
  const procInfo = await scanRunningProcesses({
    platform: 'darwin',
    harnesses: [
      { id: 'claude', name: 'Claude Code', commands: ['claude'] },
      { id: 'gemini', name: 'Gemini CLI', commands: ['gemini'] },
      { id: 'codex', name: 'OpenAI Codex CLI', commands: ['codex'] },
    ],
    desktopApps: [],
    rawProcesses: [
      { name: 'claude', lower: 'claude', pid: 4210, ramBytes: 180 * 1024 * 1024 },
      { name: 'gemini', lower: 'gemini', pid: 7101, ramBytes: 90 * 1024 * 1024 },
      { name: 'codex', lower: 'codex', pid: 6611, ramBytes: 70 * 1024 * 1024 },
    ],
  });

  // Unsorted input panes: tmux (null), rex (working), herdr (blocked), rex (blocked: permission)
  const rawPanes = [
    { backend: 'tmux', paneId: '%1', session: 'main', window: '0', title: null, command: 'codex', cwd: null, pid: 6611, active: false, label: 'main:0.0', agentStatus: { state: 'blocked', kind: 'auth', app: 'spoof', updatedAt: null } },
    { backend: 'rex', paneId: BLK_WORKING, session: 'agents', sessionId: SESS_AGENTS, window: WIN_1, title: 'shell', command: 'claude', cwd: null, pid: 4210, active: false, label: `agents:shell (${BLK_WORKING})`, agentStatus: { state: 'working', kind: null, app: 'claude-code', updatedAt: null, msg: CANARY_MSG, title: CANARY_TITLE } },
    { backend: 'herdr', paneId: 'w1:p1', session: 'w1', window: 'w1:t1', title: 'herdr-blocked', command: 'gemini', cwd: null, pid: 7101, active: false, label: 'herdr-blocked (w1:p1)', agentStatus: { state: 'blocked', kind: null, app: 'gemini', updatedAt: null } },
    { backend: 'rex', paneId: BLK_BLOCKED, session: 'agents', sessionId: SESS_AGENTS, window: WIN_1, title: 'shell', command: 'claude', cwd: null, pid: 4210, active: true, label: `agents:shell (${BLK_BLOCKED})`, agentStatus: { state: 'blocked', kind: 'permission', app: 'claude-code', updatedAt: '2026-04-12T18:00:02Z', msg: CANARY_MSG, title: CANARY_TITLE } },
  ];

  const joined = joinProcessesWithMuxPanes(procInfo, rawPanes);
  assert.equal(joined.matchedPanes.length, 4);
  // Blocked panes first (herdr w1:p1 and rex BLK_BLOCKED), then working, then tmux (forced to null!)
  assert.equal(joined.matchedPanes[0].agentStatus?.state, 'blocked');
  assert.equal(joined.matchedPanes[1].agentStatus?.state, 'blocked');
  assert.equal(joined.matchedPanes[2].agentStatus?.state, 'working');
  assert.equal(joined.matchedPanes[3].backend, 'tmux');
  assert.equal(joined.matchedPanes[3].agentStatus, null, 'tmux agentStatus must always be forced to null');
  assert.equal(countBlockedMuxPanes(joined.matchedPanes), 2);
  assert.equal(findFirstBlockedMuxPaneIndex(joined.matchedPanes), 0);

  // Render modal WITHOUT color and in narrow ASCII mode — must stay readable and within viewport bounds
  setColorEnabled(false);
  setIconMode('ascii');
  let narrowModal;
  try {
    const meta = {};
    narrowModal = buildProcessesModal(
      { psScroll: 0, psSelectedPane: 0, processInfo: procInfo, muxPanes: joined.matchedPanes },
      60,
      18,
      meta
    );
    assert.equal(meta.waitingPaneCount, 2);
  } finally {
    setColorEnabled(true);
    setIconMode('auto');
  }
  assert.ok(narrowModal.length <= 18);
  for (const line of narrowModal) {
    assert.ok(visibleLength(line) <= 60, `Line exceeds 60 cols: ${visibleLength(line)}`);
  }
  const narrowText = narrowModal.join('\n');
  assert.equal(narrowText, stripAnsi(narrowText));
  assert.ok(narrowText.includes('2 waiting'), 'Modal must show "N waiting" count');
  assert.ok(narrowText.includes('[blocked]'), 'Modal must show plain-text [blocked] badge');
  assert.ok(!narrowText.includes(CANARY_MSG));
  assert.ok(!narrowText.includes(CANARY_TITLE));

  // Interactive TUI `M` modal: move off blocked pane, press `b` -> jumps & focuses first blocked pane!
  const tty = makeFakeTty(100, 30);
  const signalTarget = new EventEmitter();
  const focusCalls = [];

  const ctl = await runTui({
    stdin: tty.stdin,
    stdout: tty.stdout,
    signalTarget,
    exitFn: () => {},
    escapeCodeTimeout: 5,
    env: { TERM: 'xterm-256color', HM_NO_WELCOME: '1' },
    services: {
      loadConfig: () => ({ ...DEFAULT_CONFIG, detectDesktopApps: false }),
      scanHostHarnesses: async () => ({ harnesses: [], artifacts: [] }),
      scanEcosystem: async () => ({ configs: [], mcpServers: [], mcpGroups: [], skills: [], lsps: [], rules: [], hooks: [] }),
      scanDesktopApps: async () => ({ apps: [], installed: [], appxAvailable: false }),
      scanRunningProcesses: async () => procInfo,
      listLiveMuxPanes: async () => ({ ok: true, backend: 'rex', backends: ['rex', 'herdr', 'tmux'], panes: rawPanes, error: null }),
      focusMuxPane: async (backend, paneId, opts) => {
        focusCalls.push({ backend, paneId, sessionId: opts?.sessionId ?? null });
        return { ok: true, backend, paneId };
      },
      peekMuxPane: async () => ({ ok: true, text: 'ok', redacted: true }),
    },
  });

  try {
    await waitUntil(() => !ctl.state.loading, 10000, 15, 'initial load');
    tty.clearOut();
    tty.stdin.write('M');
    await waitUntil(() => ctl.state.psModal === true && ctl.state.muxPanes.length === 4, 10000, 15, 'M modal mux panes');

    const renderedModal = stripAnsi(tty.getOut());
    assert.ok(renderedModal.includes('2 waiting'), 'Rendered M modal must show waiting count');
    assert.ok(renderedModal.includes('[blocked: permission]'), 'Rendered M modal must show blocked kind');
    assert.ok(renderedModal.includes('blocked'), 'Footer must advertise b blocked shortcut');
    assert.ok(!renderedModal.includes(CANARY_MSG));
    assert.ok(!renderedModal.includes(CANARY_TITLE));

    // Move selection away from the blocked panes to index 2 (working)
    tty.stdin.write(']');
    tty.stdin.write(']');
    await waitUntil(() => ctl.state.psSelectedPane === 2, 10000, 15, 'selection moved to index 2');

    // Press `b` -> selects first blocked pane (index 0) and calls focusMuxPane on it
    tty.stdin.write('b');
    await waitUntil(() => focusCalls.length === 1, 10000, 15, 'b jumps to first blocked pane');
    assert.equal(ctl.state.psSelectedPane, 0);
    assert.deepEqual(focusCalls[0], {
      backend: joined.matchedPanes[0].backend,
      paneId: joined.matchedPanes[0].paneId,
      sessionId: joined.matchedPanes[0].sessionId ?? null,
    });

    // When no pane is blocked, pressing `b` does not call focusMuxPane and sets statusMessage
    ctl.state.muxPanes = joined.matchedPanes.filter((p) => p.agentStatus?.state !== 'blocked');
    ctl.state.psSelectedPane = 0;
    tty.stdin.write('b');
    await waitUntil(() => ctl.state.statusMessage === 'No blocked agent panes', 10000, 15, 'no blocked panes message');
    assert.equal(focusCalls.length, 1);
  } finally {
    ctl.exit(0);
    await ctl.waitForExit();
  }
});

test('#1078: Utility helpers sort stably and format plain badges cleanly', () => {
  const sorted = sortMuxPanesByUrgency([
    { id: 'n1', agentStatus: null },
    { id: 'i1', agentStatus: { state: 'idle', kind: null, app: null, updatedAt: null } },
    { id: 'w1', agentStatus: { state: 'working', kind: null, app: null, updatedAt: null } },
    { id: 'd1', agentStatus: { state: 'done', kind: null, app: null, updatedAt: null } },
    { id: 'e1', agentStatus: { state: 'error', kind: null, app: null, updatedAt: null } },
    { id: 'b1', agentStatus: { state: 'blocked', kind: 'question', app: null, updatedAt: null } },
    { id: 'b2', agentStatus: { state: 'blocked', kind: 'auth', app: null, updatedAt: null } },
  ]);
  assert.deepEqual(
    sorted.map((p) => p.id),
    ['b1', 'b2', 'e1', 'd1', 'w1', 'i1', 'n1']
  );
  assert.equal(formatAgentStatusPlainLabel({ state: 'blocked', kind: 'question', app: null, updatedAt: null }), '[blocked: question]');
  assert.equal(formatAgentStatusPlainLabel({ state: 'blocked', kind: null, app: null, updatedAt: null }), '[blocked]');
  assert.equal(formatAgentStatusPlainLabel({ state: 'error', kind: null, app: null, updatedAt: null }), '[error]');
  assert.equal(formatAgentStatusPlainLabel(null), '');
});

test('#1078 review hardening: process probes finish before optional status, stopped app does not mislabel, per-process muxPanes validated, and refresh preserves selection', async (t) => {
  // 1. At concurrency: 1, a slow program_status on pane 1 must NOT starve pane 2's required process probe
  // Advance time only inside the slow probe. Host scheduling must not consume the scan budget.
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  const probes = [];
  const slowStatusConcurrency1 = await listRexPanes({
    binary: '/usr/local/bin/rex',
    concurrency: 1,
    totalTimeoutMs: 120,
    statusTimeoutMs: 100,
    runner: async (_cmd, args) => {
      if (args[1] === 'ls') {
        return { ok: true, code: 0, stdout: JSON.stringify({ sessions: [{ session_id: SESS_AGENTS, label: 'agents' }] }), stderr: '' };
      }
      if (args[1] === 'block') {
        return {
          ok: true,
          code: 0,
          stdout: JSON.stringify({
            blocks: [
              { block_id: BLK_SLOW_STATUS, label: 'first', creator_name: 'com.superlogical.terminal' },
              { block_id: BLK_WORKING, label: 'second', creator_name: 'com.superlogical.terminal' },
            ],
          }),
          stderr: '',
        };
      }
      const payload = JSON.parse(args[6]);
      probes.push([payload.method, payload.block_id]);
      if (payload.method === 'process') {
        return {
          ok: true,
          code: 0,
          stdout: JSON.stringify({ foreground: { pid: payload.block_id === BLK_SLOW_STATUS ? 4210 : 4211, name: 'claude' } }),
          stderr: '',
        };
      }
      if (payload.block_id === BLK_SLOW_STATUS) {
        t.mock.timers.tick(100);
      }
      return { ok: true, code: 0, stdout: JSON.stringify({ records: [{ state: 'working' }] }), stderr: '' };
    },
  });
  t.mock.timers.reset();
  assert.equal(slowStatusConcurrency1.ok, true);
  assert.deepEqual(probes, [
    ['process', BLK_SLOW_STATUS],
    ['process', BLK_WORKING],
    ['program_status', BLK_SLOW_STATUS],
    ['program_status', BLK_WORKING],
  ]);
  assert.deepEqual(
    slowStatusConcurrency1.panes.map((p) => p.paneId),
    [BLK_SLOW_STATUS, BLK_WORKING],
    'Both panes must survive even when first pane has a slow program_status at concurrency 1'
  );
  assert.equal(slowStatusConcurrency1.panes[0].agentStatus, null);
  assert.equal(slowStatusConcurrency1.panes[1].agentStatus?.state, 'working');

  // 2. Active-process command match must NOT copy an app-derived harnessId for a stopped harness
  const procInfoStoppedApp = {
    available: true,
    wslVm: { running: false, ramBytes: 0 },
    totalAiRamBytes: 1024,
    byHarness: new Map([['claude', { running: false, pidCount: 0, ramBytes: 0 }]]),
    pidsByHarness: new Map(),
    activeProcesses: [{ name: 'custom-tool', pidCount: 1, pids: [8888], ramBytes: 1024 }],
  };
  const joinedStopped = joinProcessesWithMuxPanes(procInfoStoppedApp, [
    {
      backend: 'rex',
      paneId: BLK_WORKING,
      session: 'agents',
      sessionId: SESS_AGENTS,
      command: 'custom-tool',
      pid: null,
      label: `agents:shell (${BLK_WORKING})`,
      agentStatus: { state: 'working', kind: null, app: 'claude-code', updatedAt: null },
    },
  ]);
  assert.equal(joinedStopped.matchedPanes.length, 1);
  assert.equal(joinedStopped.matchedPanes[0].harnessId, null, 'Stopped harness app must not be copied onto active-process match');

  // 3. Per-process activeProcesses[].muxPanes contract rejects null and missing agentStatus
  const basePs = {
    schemaVersion: 1,
    available: true,
    wslVm: { running: false, ramBytes: 0 },
    totalAiRamBytes: 0,
    activeProcesses: [{ name: 'claude', pidCount: 1, ramBytes: 1024, muxPanes: [null, {}] }],
    mux: { backend: null, backends: [], panes: [] },
  };
  const badProcPanes = validateCliJsonPayload('ps', basePs);
  assert.equal(badProcPanes.ok, false);
  assert.ok(badProcPanes.errors.some((e) => e.includes('activeProcesses[0].muxPanes[0]')));
  assert.ok(badProcPanes.errors.some((e) => e.includes('activeProcesses[0].muxPanes[1]')));

  // 4. Refresh preserves selected pane identity across urgency reordering
  const paneA = { backend: 'rex', sessionId: SESS_AGENTS, paneId: BLK_WORKING, agentStatus: { state: 'working', kind: null, app: null, updatedAt: null } };
  const paneB = { backend: 'rex', sessionId: SESS_AGENTS, paneId: BLK_BLOCKED, agentStatus: { state: 'working', kind: null, app: null, updatedAt: null } };
  const paneBBlocked = { ...paneB, agentStatus: { state: 'blocked', kind: 'permission', app: null, updatedAt: null } };
  assert.equal(resolvePreservedMuxPaneIndex([paneA, paneB], 0, [paneBBlocked, paneA]), 1);
  assert.equal(resolvePreservedMuxPaneIndex([paneA, paneB], 1, [paneA]), 0);
});
