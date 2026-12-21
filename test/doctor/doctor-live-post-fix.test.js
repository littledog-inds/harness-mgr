// Unit & integration tests for Issue #1027:
// Live post-fix LSP/MCP/harness verification, batched deduplicated verification,
// activity.jsonl verificationStatus recording, --offline downgrade, and 1-step backup rollback.

import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { disableV8CoverageForChildren } from '../../scripts/lib/v8-coverage-env.mjs';
import { rmTemp } from '../helpers/rm-temp.js';
import { isolateDoctorStore } from '../helpers/doctor-store.js';
import { waitForCondition } from '../helpers/wait-for.js';

import {
  createLspFrameParser,
  createPrivateProbeCwd,
  encodeLspMessage,
  isInsideEnclosingWorkspace,
  probeLspServerLive,
  resolveLspProbeCommand,
} from '../../src/doctor/lsp-live-probe.js';
import {
  inferHarnessesForFix,
  probeHarnessAcceptance,
  resolveHarnessExecutableForAcceptance,
} from '../../src/doctor/harness-verify.js';
import {
  POST_FIX_VERIFICATION_STATUS,
  buildAppliedFixTargetRecord,
  extractLspTargetsForFix,
  extractMcpTargetsForFix,
  finalizeDoctorFixBatch,
  formatBatchVerificationSummary,
  rollbackDoctorFixBatch,
  verifyDoctorFixBatch,
} from '../../src/doctor/post-fix-batch.js';
import { applyDoctorFix, planDoctorFix, planDoctorFixes } from '../../src/doctor-fixers.js';
import { createBackupSnapshot, restoreBackupSnapshot } from '../../src/backup.js';
import { readActivityLog, sanitizeActivityEntry } from '../../src/activity-log.js';
import { runDoctorFixCli } from '../../src/cli/doctor.js';
import { validateCliJsonPayload } from '../../src/json-contracts.js';
import { createInitialTuiState } from '../../src/tui/state.js';
import { createDoctorFixActions } from '../../src/tui/actions/doctor-fixes.js';
import { stripAnsi } from '../../src/ansi.js';

const IS_WIN = process.platform === 'win32';

// A missed backup override must never fall through to the developer's store.
test.beforeEach(isolateDoctorStore);

function makeTempDir(t, prefix = 'hm-live-verify-1027-') {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  // Doctor passes storeDir, but the backup API reads backupDir or HM_BACKUP_DIR.
  // Keep both snapshot creation and rollback off the shared default store.
  const previous = process.env.HM_BACKUP_DIR;
  process.env.HM_BACKUP_DIR = path.join(dir, 'backups');
  t.after(() => {
    if (previous === undefined) delete process.env.HM_BACKUP_DIR;
    else process.env.HM_BACKUP_DIR = previous;
    rmTemp(dir);
  });
  return dir;
}

function putFile(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, 'utf8');
}

/**
 * Write a real Node script that speaks standard Content-Length framed LSP JSON-RPC:
 * - Emits a server notification before replying to `initialize` (multibyte UTF-8 included)
 * - Replies to `initialize`, handles `initialized` + `shutdown`, exits 0 on `exit`.
 */
function writeMockLspServerScript(dir, mode = 'ok') {
  const scriptPath = path.join(dir, `mock-lsp-${mode}.mjs`);
  const code = `
const mode = ${JSON.stringify(mode)};
function frame(obj) {
  const body = JSON.stringify(obj);
  return 'Content-Length: ' + Buffer.byteLength(body, 'utf8') + '\\r\\n\\r\\n' + body;
}
if (mode === 'crash') {
  const tok = ['sk', 'ant', 'api03', 'test'.repeat(6)].join('-');
  process.stderr.write('fatal: cannot load token ' + tok + ' from ' + (process.env.HOME || '') + '\\n');
  process.exit(127);
}
if (mode === 'hang') {
  setInterval(() => {}, 10000);
}
if (mode === 'malformed') {
  process.stdout.write('Content-Length: not-a-number\\r\\n\\r\\n{}');
  setTimeout(() => process.exit(0), 200);
}
let buf = Buffer.alloc(0);
process.stdin.on('data', (chunk) => {
  buf = Buffer.concat([buf, chunk]);
  while (true) {
    const sep = buf.indexOf('\\r\\n\\r\\n');
    if (sep === -1) return;
    const hdr = buf.subarray(0, sep).toString('ascii');
    const m = /Content-Length:\\s*(\\d+)/i.exec(hdr);
    if (!m) return;
    const len = Number(m[1]);
    if (buf.length < sep + 4 + len) return;
    const msg = JSON.parse(buf.subarray(sep + 4, sep + 4 + len).toString('utf8'));
    buf = buf.subarray(sep + 4 + len);
    if (msg.method === 'initialize') {
      if (mode === 'rpc-error') {
        const tok = ['ghp', 'a'.repeat(36)].join('_');
        process.stdout.write(frame({ jsonrpc: '2.0', id: msg.id, error: { code: -32603, message: 'boom ' + tok } }));
        continue;
      }
      if (mode === 'post-init-crash') {
        process.stdout.write(frame({ jsonrpc: '2.0', id: msg.id, result: { capabilities: {} } }));
        setTimeout(() => process.exit(1), 15);
        continue;
      }
      if (mode === 'ok') {
        process.stdout.write(frame({ jsonrpc: '2.0', method: 'window/logMessage', params: { type: 3, message: 'booting λ' } }));
        process.stdout.write(frame({ jsonrpc: '2.0', id: msg.id, result: { capabilities: {}, serverInfo: { name: 'mock-lsp-λ', version: '1.2.3' } } }));
      }
    } else if (msg.method === 'shutdown') {
      if (mode === 'post-init-crash') process.exit(1);
      process.stdout.write(frame({ jsonrpc: '2.0', id: msg.id, result: null }));
    } else if (msg.method === 'exit') {
      process.exit(0);
    }
  }
});
`;
  putFile(scriptPath, code);
  return scriptPath;
}

/**
 * Write a real Node stdio MCP server script supporting newline-delimited JSON-RPC `initialize` + `tools/list`.
 */
function writeMockMcpServerScript(dir, mode = 'ok') {
  const scriptPath = path.join(dir, `mock-mcp-${mode}.mjs`);
  const code = `
const mode = ${JSON.stringify(mode)};
if (mode === 'crash') {
  process.stderr.write('mcp startup crash\\n');
  process.exit(1);
}
let buf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buf += chunk;
  const lines = buf.split('\\n');
  buf = lines.pop() || '';
  for (const line of lines) {
    if (!line.trim()) continue;
    const msg = JSON.parse(line);
    if (msg.method === 'initialize') {
      process.stdout.write(JSON.stringify({
        jsonrpc: '2.0',
        id: msg.id,
        result: { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'mock-mcp', version: '1.0.0' } },
      }) + '\\n');
    } else if (msg.method === 'tools/list') {
      process.stdout.write(JSON.stringify({
        jsonrpc: '2.0',
        id: msg.id,
        result: { tools: [{ name: 'ping', description: 'Ping', inputSchema: { type: 'object' } }] },
      }) + '\\n');
    }
  }
});
`;
  putFile(scriptPath, code);
  return scriptPath;
}

// ── 1. AC1: Bounded, shell: false LSP stdio JSON-RPC probe ────────────────────

test('#1027 AC1: LSP frame parser handles multibyte UTF-8 split chunks and rejects malformed/oversized frames', () => {
  const msgs = [];
  const errs = [];
  const parser = createLspFrameParser((m) => msgs.push(m), (e) => errs.push(e), 256);

  const wire = encodeLspMessage({ jsonrpc: '2.0', id: 1, result: { text: 'héllo-λ-🚀' } });
  const raw = Buffer.from(wire, 'utf8');
  parser.push(raw.subarray(0, 12));
  parser.push(raw.subarray(12, 30));
  parser.push(raw.subarray(30));

  assert.equal(errs.length, 0);
  assert.equal(msgs.length, 1);
  assert.equal(msgs[0].result.text, 'héllo-λ-🚀');

  const errs2 = [];
  const parser2 = createLspFrameParser(() => {}, (e) => errs2.push(e), 64);
  parser2.push('Content-Length: 9999\r\n\r\n{}');
  assert.equal(errs2.length, 1);
  assert.match(errs2[0], /oversized|invalid/i);
});

test('#1027 AC1: probeLspServerLive passes full initialize -> shutdown -> exit handshake with real Node LSP server', async (t) => {
  const tmp = makeTempDir(t);
  const home = path.join(tmp, 'home');
  fs.mkdirSync(home, { recursive: true });
  const okScript = writeMockLspServerScript(tmp, 'ok');

  const res = await probeLspServerLive(
    { command: process.execPath, args: [okScript], serverId: 'mock-ts' },
    { homeDir: home, cwd: home, timeoutMs: 4000, env: { ...process.env, HOME: home, HM_OFFLINE: '' } }
  );

  assert.equal(res.ok, true, res.error || '');
  assert.equal(res.status, 'ok');
  assert.equal(res.serverId, 'mock-ts');
  assert.equal(res.serverInfo?.name, 'mock-lsp-λ');
  assert.equal(res.serverInfo?.version, '1.2.3');
  assert.equal(res.error, null);
});

test('#1027 AC1: probeLspServerLive reports redacted errors on crashing, RPC-error, malformed, and hanging LSP servers', async (t) => {
  t.after(disableV8CoverageForChildren());
  const tmp = makeTempDir(t);
  const home = path.join(tmp, 'home');
  fs.mkdirSync(home, { recursive: true });
  const env = { ...process.env, HOME: home, HM_OFFLINE: '' };

  // 1. Crashing server (exit 127 + secret & home path in stderr)
  const crashScript = writeMockLspServerScript(tmp, 'crash');
  const crashRes = await probeLspServerLive(
    { command: process.execPath, args: [crashScript], serverId: 'crash-lsp' },
    { homeDir: home, cwd: home, timeoutMs: 3000, env }
  );
  assert.equal(crashRes.ok, false);
  assert.equal(crashRes.status, 'error');
  assert.equal(crashRes.exitCode, 127);
  assert.match(crashRes.error || '', /127/);
  assert.equal((crashRes.error || '').includes('test'.repeat(6)), false, 'secret must be redacted');
  assert.equal((crashRes.error || '').includes(home), false, 'home path must be redacted');

  // 2. Hanging server -> bounded timeout + clean teardown
  const hangScript = writeMockLspServerScript(tmp, 'hang');
  const t0 = Date.now();
  const hangRes = await probeLspServerLive(
    { command: process.execPath, args: [hangScript], serverId: 'hang-lsp' },
    { homeDir: home, cwd: home, timeoutMs: 350, env }
  );
  assert.equal(hangRes.ok, false);
  assert.equal(hangRes.status, 'timeout');
  assert.match(hangRes.error || '', /timed out/i);
  assert.ok(Date.now() - t0 < 4000, 'bounded timeout must terminate promptly');

  // 3. JSON-RPC error response -> redacted error
  const rpcErrScript = writeMockLspServerScript(tmp, 'rpc-error');
  const rpcErrRes = await probeLspServerLive(
    { command: process.execPath, args: [rpcErrScript], serverId: 'rpcerr-lsp' },
    { homeDir: home, cwd: home, timeoutMs: 3000, env }
  );
  assert.equal(rpcErrRes.ok, false);
  assert.equal(rpcErrRes.status, 'error');
  assert.match(rpcErrRes.error || '', /initialize failed/i);
  assert.equal((rpcErrRes.error || '').includes('a'.repeat(20)), false, 'token in RPC error must be redacted');

  // 4. Malformed framing -> clean error
  const badScript = writeMockLspServerScript(tmp, 'malformed');
  const badRes = await probeLspServerLive(
    { command: process.execPath, args: [badScript], serverId: 'bad-lsp' },
    { homeDir: home, cwd: home, timeoutMs: 3000, env }
  );
  assert.equal(badRes.ok, false);
  assert.equal(badRes.status, 'error');

  // 5. Server crashing AFTER initialize before shutdown -> must fail probe
  const postInitCrash = writeMockLspServerScript(tmp, 'post-init-crash');
  const postInitRes = await probeLspServerLive(
    { command: process.execPath, args: [postInitCrash], serverId: 'post-init-crash-lsp' },
    { homeDir: home, cwd: home, timeoutMs: 3000, env }
  );
  assert.equal(postInitRes.ok, false);
  assert.equal(postInitRes.status, 'error');
  assert.match(postInitRes.error || '', /before shutdown/i);

  // 6. Offline mode skips without spawning
  const offlineRes = await probeLspServerLive(
    { command: process.execPath, args: [crashScript], serverId: 'offline-lsp' },
    { homeDir: home, cwd: home, offline: true, env }
  );
  assert.equal(offlineRes.ok, true);
  assert.equal(offlineRes.status, 'skipped');
  assert.equal(offlineRes.skippedReason, 'offline-mode');
});

test('#1027 AC1: resolveLspProbeCommand enforces workspace trust, UNC refusal, and Windows shim safety', (t) => {
  const tmp = makeTempDir(t);
  const home = path.join(tmp, 'home');
  const ws = path.join(tmp, 'repo');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(ws, { recursive: true });

  // Workspace-local binary blocked without opt-in
  const wsBin = path.join(ws, IS_WIN ? 'my-lsp.exe' : 'my-lsp');
  putFile(wsBin, IS_WIN ? 'MZ' : '#!/bin/sh\nexit 0\n');
  if (!IS_WIN) fs.chmodSync(wsBin, 0o755);
  const blocked = resolveLspProbeCommand({ command: wsBin }, { homeDir: home, cwd: ws, allowWorkspace: false });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.workspaceBlocked, true);

  // Symlink outside workspace pointing to an executable inside workspace must also be blocked
  if (!IS_WIN) {
    const extBinDir = path.join(tmp, 'ext-bin');
    fs.mkdirSync(extBinDir, { recursive: true });
    const linkBin = path.join(extBinDir, 'my-lsp-link');
    fs.symlinkSync(wsBin, linkBin);
    const blockedLink = resolveLspProbeCommand(
      { command: 'my-lsp-link' },
      { homeDir: home, cwd: ws, allowWorkspace: false, env: { PATH: extBinDir } }
    );
    assert.equal(blockedLink.ok, false);
    assert.equal(blockedLink.workspaceBlocked, true);
  }

  // UNC / WSL remote paths rejected
  const unc = resolveLspProbeCommand({ command: '\\\\wsl.localhost\\Ubuntu\\usr\\bin\\gopls' }, { homeDir: home, cwd: ws });
  assert.equal(unc.ok, false);
  assert.match(unc.error || '', /UNC/i);

  // Unrecognized Windows .cmd/.ps1 shim refused without shell: true
  const winBinDir = path.join(tmp, 'winbin');
  const ps1 = path.join(winBinDir, 'gopls.ps1');
  putFile(ps1, 'Write-Host hi\n');
  const winRefused = resolveLspProbeCommand(
    { command: ps1 },
    { homeDir: home, cwd: home, platform: 'win32', env: { PATHEXT: '.EXE;.CMD;.BAT;.PS1' } }
  );
  assert.equal(winRefused.ok, false);
  assert.match(winRefused.error || '', /shell: false|shim|not found/i);
});

// ── 2. AC2: Per-harness non-mutating post-fix acceptance probes ───────────────

test('#1027 AC2: probeHarnessAcceptance verifies Claude Code, OpenCode, Codex, and Gemini pass/fail and falls back gracefully', async (t) => {
  const tmp = makeTempDir(t);
  const home = path.join(tmp, 'home');
  fs.mkdirSync(home, { recursive: true });
  const env = { HOME: home, USERPROFILE: home, PATH: '' };

  // Claude Code LSP plugin check: when `plugin` subcommand is unrecognized, safely skip instead of running `claude mcp list`
  const calls = [];
  const claudeFallback = await probeHarnessAcceptance(
    'claude',
    { kinds: ['lsp-unwired'] },
    {
      homeDir: home,
      env,
      captureSubprocess: async (cmd, args) => {
        calls.push([cmd, ...args].join(' '));
        return { ok: false, code: 1, stdout: '', stderr: "error: unknown command 'plugin'", timedOut: false, aborted: false };
      },
    }
  );
  assert.equal(claudeFallback.ok, true);
  assert.equal(claudeFallback.status, 'skipped');
  assert.equal(claudeFallback.skippedReason, 'unsupported-harness-subcommand');
  assert.deepEqual(calls, ['claude plugin list']);

  // Claude Code hook-only fix must NOT run `claude mcp list` (prevents starting unrelated stdio MCP servers)
  let hookProbeRan = false;
  const claudeHookSafe = await probeHarnessAcceptance(
    'claude',
    { kinds: ['hook-hygiene'] },
    {
      homeDir: home,
      env,
      captureSubprocess: async () => {
        hookProbeRan = true;
        return { ok: true, code: 0, stdout: '', stderr: '', timedOut: false, aborted: false };
      },
    }
  );
  assert.equal(hookProbeRan, false);
  assert.equal(claudeHookSafe.ok, true);
  assert.equal(claudeHookSafe.status, 'skipped');
  assert.equal(claudeHookSafe.skippedReason, 'no-safe-readonly-check');

  // Claude Code MCP check skips CLI subprocess (`claude mcp get` would connect to/start the server,
  // bypassing prepareSafeMcpProbeTarget guards); MCP servers are probed directly instead.
  let claudeMcpRan = false;
  const claudeMcpSkip = await probeHarnessAcceptance(
    'claude',
    { kinds: ['mcp-windows'], expectedServers: ['demo'] },
    {
      homeDir: home,
      env,
      captureSubprocess: async () => {
        claudeMcpRan = true;
        return { ok: true, code: 0, stdout: '', stderr: '', timedOut: false, aborted: false };
      },
    }
  );
  assert.equal(claudeMcpRan, false, 'claude mcp get must not be spawned during harness acceptance');
  assert.equal(claudeMcpSkip.ok, true);
  assert.equal(claudeMcpSkip.status, 'skipped');
  assert.equal(claudeMcpSkip.skippedReason, 'no-safe-readonly-check');

  // Claude Code LSP plugin check rejects invalid diagnostics with secret redaction
  const fakeTok = ['sk', 'ant', 'api03', 'demo'.repeat(6)].join('-');
  const claudePluginCalls = [];
  const claudeFail = await probeHarnessAcceptance(
    'claude',
    { kinds: ['lsp-unwired'] },
    {
      homeDir: home,
      env,
      captureSubprocess: async (cmd, args) => {
        claudePluginCalls.push([cmd, ...args].join(' '));
        return {
          ok: true,
          code: 0,
          stdout: `Invalid plugin near ${fakeTok}\n`,
          stderr: '',
          timedOut: false,
          aborted: false,
        };
      },
    }
  );
  assert.deepEqual(claudePluginCalls, ['claude plugin list']);
  assert.equal(claudeFail.ok, false);
  assert.equal(claudeFail.status, 'error');
  assert.equal((claudeFail.error || '').includes(fakeTok), false, 'diagnostics error must redact secrets');

  // OpenCode uses config-only `opencode debug config` (never `opencode mcp list`) and gates workspace configs
  const ocCalls = [];
  const ocPass = await probeHarnessAcceptance(
    'opencode',
    { kinds: ['lsp-unwired'] },
    {
      homeDir: home,
      env,
      captureSubprocess: async (cmd, args) => {
        ocCalls.push([cmd, ...args].join(' '));
        return { ok: true, code: 0, stdout: '{"lsp":{}}\n', stderr: '', timedOut: false, aborted: false };
      },
    }
  );
  assert.deepEqual(ocCalls, ['opencode debug config']);
  assert.equal(ocPass.ok, true);
  assert.equal(ocPass.status, 'ok');

  // OpenCode stdout containing valid JSON with string value "parse error" must NOT false-fail
  const ocQuoted = await probeHarnessAcceptance(
    'opencode',
    { kinds: ['lsp-unwired'] },
    {
      homeDir: home,
      env,
      captureSubprocess: async () => ({
        ok: true,
        code: 0,
        stdout: JSON.stringify({ instructions: 'Explain any parse error cleanly', lsp: {} }),
        stderr: '',
        timedOut: false,
        aborted: false,
      }),
    }
  );
  assert.equal(ocQuoted.ok, true);
  assert.equal(ocQuoted.status, 'ok');

  // Truncated Codex output downgrades to skipped (verified-static) instead of failing JSON parse
  const codexTruncated = await probeHarnessAcceptance(
    'codex',
    { kinds: ['mcp-windows'] },
    {
      homeDir: home,
      env,
      captureSubprocess: async () => ({
        ok: true,
        code: 0,
        stdout: '[{"name":"a"}',
        stderr: '',
        timedOut: false,
        aborted: false,
        truncated: true,
      }),
    }
  );
  assert.equal(codexTruncated.ok, true);
  assert.equal(codexTruncated.status, 'skipped');
  assert.equal(codexTruncated.skippedReason, 'output-truncated');

  // Claude project `.mcp.json` repair skips `claude mcp get` because probe runs outside project CWD
  const claudeProjSkip = await probeHarnessAcceptance(
    'claude',
    { kinds: ['mcp-windows'], expectedServers: ['projSrv'], targetPaths: [path.join(tmp, 'repo', '.mcp.json')] },
    {
      homeDir: home,
      cwd: path.join(tmp, 'repo'),
      env,
      captureSubprocess: async () => { throw new Error('must not run claude mcp get for .mcp.json'); },
    }
  );
  assert.equal(claudeProjSkip.ok, true);
  assert.equal(claudeProjSkip.status, 'skipped');

  const wsOc = path.join(tmp, 'repo-oc', 'opencode.json');
  const ocWsSkipped = await probeHarnessAcceptance(
    'opencode',
    { kinds: ['lsp-unwired'], targetPaths: [wsOc] },
    { homeDir: home, cwd: path.dirname(wsOc), env, allowWorkspace: false, captureSubprocess: async () => { throw new Error('must not run'); } }
  );
  assert.equal(ocWsSkipped.ok, true);
  assert.equal(ocWsSkipped.status, 'skipped');
  assert.equal(ocWsSkipped.skippedReason, 'workspace-opt-in-required');

  const ocFail = await probeHarnessAcceptance(
    'opencode',
    { kinds: ['lsp-unwired'] },
    {
      homeDir: home,
      env,
      captureSubprocess: async () => ({
        ok: false,
        code: 1,
        stdout: '',
        stderr: 'Error: Configuration is invalid at lsp.gopls.command\n',
        timedOut: false,
        aborted: false,
      }),
    }
  );
  assert.equal(ocFail.ok, false);
  assert.equal(ocFail.status, 'error');
  assert.match(ocFail.error || '', /Configuration is invalid/i);

  // Codex pass & missing expected server failure
  const codexPass = await probeHarnessAcceptance(
    'codex',
    { kinds: ['mcp-windows'], expectedServers: ['context7'] },
    {
      homeDir: home,
      env,
      captureSubprocess: async () => ({
        ok: true,
        code: 0,
        stdout: JSON.stringify([{ name: 'context7', transport: 'stdio' }]),
        stderr: '',
        timedOut: false,
        aborted: false,
      }),
    }
  );
  assert.equal(codexPass.ok, true);
  assert.equal(codexPass.status, 'ok');

  const codexMissing = await probeHarnessAcceptance(
    'codex',
    { kinds: ['mcp-windows'], expectedServers: ['context7'] },
    {
      homeDir: home,
      env,
      captureSubprocess: async () => ({
        ok: true,
        code: 0,
        stdout: JSON.stringify([{ name: 'other', transport: 'stdio' }]),
        stderr: '',
        timedOut: false,
        aborted: false,
      }),
    }
  );
  assert.equal(codexMissing.ok, false);
  assert.match(codexMissing.error || '', /context7/);

  // Gemini has no single-server config-only CLI check that avoids starting unrelated MCP servers -> skips safely
  let geminiRan = false;
  const geminiSkip = await probeHarnessAcceptance(
    'gemini',
    { kinds: ['mcp-windows'] },
    {
      homeDir: home,
      env,
      captureSubprocess: async () => {
        geminiRan = true;
        return { ok: false, code: 1, stdout: '', stderr: '', timedOut: false, aborted: false };
      },
    }
  );
  assert.equal(geminiRan, false);
  assert.equal(geminiSkip.ok, true);
  assert.equal(geminiSkip.status, 'skipped');
  assert.equal(geminiSkip.skippedReason, 'no-safe-readonly-check');

  // Codex forwards custom CODEX_HOME pointing at the modified config.toml directory
  const customCodexToml = path.join(tmp, 'custom-codex', 'config.toml');
  let capturedCodexHome = null;
  const codexCustomEnv = await probeHarnessAcceptance(
    'codex',
    { kinds: ['mcp-windows'], targetPaths: [customCodexToml] },
    {
      homeDir: home,
      env,
      captureSubprocess: async (_cmd, _args, capOpts) => {
        capturedCodexHome = capOpts?.env?.CODEX_HOME || null;
        return { ok: true, code: 0, stdout: '[]', stderr: '', timedOut: false, aborted: false };
      },
    }
  );
  assert.equal(codexCustomEnv.ok, true);
  assert.equal(capturedCodexHome, path.dirname(customCodexToml));

  // Unsupported harness -> graceful skip (verified-static)
  const unsupported = await probeHarnessAcceptance('cursor', { kinds: ['mcp-windows'] }, { homeDir: home, env });
  assert.equal(unsupported.ok, true);
  assert.equal(unsupported.status, 'skipped');
  assert.equal(unsupported.skippedReason, 'unsupported-harness');

  // Offline mode -> graceful skip with zero subprocesses
  let offlineCalled = false;
  const offlineRes = await probeHarnessAcceptance(
    'opencode',
    { kinds: ['lsp-unwired'] },
    {
      homeDir: home,
      env,
      offline: true,
      captureSubprocess: async () => {
        offlineCalled = true;
        return { ok: true, code: 0, stdout: '', stderr: '', timedOut: false, aborted: false };
      },
    }
  );
  assert.equal(offlineCalled, false);
  assert.equal(offlineRes.ok, true);
  assert.equal(offlineRes.status, 'skipped');
  assert.equal(offlineRes.skippedReason, 'offline-mode');

  // Workspace binary refusal for harness acceptance executable resolution
  const ws = path.join(tmp, 'repo');
  const wsClaude = path.join(ws, IS_WIN ? 'claude.exe' : 'claude');
  putFile(wsClaude, IS_WIN ? 'MZ' : '#!/bin/sh\nexit 0\n');
  if (!IS_WIN) fs.chmodSync(wsClaude, 0o755);
  const resolved = resolveHarnessExecutableForAcceptance('claude', {
    homeDir: home,
    cwd: ws,
    harnesses: [{ id: 'claude', installed: true, activePath: wsClaude }],
  });
  assert.equal(resolved.ok, false);
  assert.equal(resolved.reason, 'workspace-binary-blocked');

  // inferHarnessesForFix detects harnesses from config paths and LSP metadata
  assert.deepEqual(
    inferHarnessesForFix({ item: { missingHarnesses: ['opencode', 'claude'] } }, { verifiedHarnesses: ['opencode', 'claude'] }),
    ['opencode', 'claude']
  );
});

// ── 3. AC3 & Maintainer Refinement: Batched deduplicated verification + MCP reuse ──

test('#1027 AC3: verifyDoctorFixBatch deduplicates harness checks, bounds concurrency <= 4, reuses scoped probeMcpServersLive, and runs Doctor once', async (t) => {
  const tmp = makeTempDir(t);
  const home = path.join(tmp, 'home');
  const ocFile = path.join(home, '.config', 'opencode', 'opencode.json');
  const claudeFile = path.join(home, '.claude.json');
  const mcpOkScript = writeMockMcpServerScript(tmp, 'ok');
  const lspOkScript = writeMockLspServerScript(tmp, 'ok');

  putFile(
    ocFile,
    JSON.stringify({
      lsp: {
        gopls: { command: [process.execPath, lspOkScript] },
        rust: { command: [process.execPath, lspOkScript] },
      },
    }, null, 2)
  );
  putFile(
    claudeFile,
    JSON.stringify({
      mcpServers: {
        fixedSrv: { command: process.execPath, args: [mcpOkScript] },
        untouchedSrv: { command: 'definitely-not-installed-binary-xyz', args: [] },
      },
    }, null, 2)
  );

  const harnessCalls = [];
  let diagCalls = 0;
  let inFlight = 0;
  let maxInFlight = 0;
  const scopedMcpProbed = [];

  const trackConcurrency = async (fn) => {
    inFlight++;
    maxInFlight = Math.max(maxInFlight, inFlight);
    try {
      await new Promise((r) => setTimeout(r, 25));
      return await fn();
    } finally {
      inFlight--;
    }
  };

  const pairs = [
    {
      plan: {
        kind: 'lsp-unwired',
        key: 'lsp-unwired:lsp-gopls',
        title: 'Wire gopls',
        targetPath: ocFile,
        item: { lsp: { id: 'lsp-gopls', name: 'gopls', configKey: 'gopls', configFormat: 'opencode', configPath: ocFile }, missingHarnesses: ['opencode'] },
      },
      result: { ok: true, status: 'applied', kind: 'lsp-unwired', targetPath: ocFile, backupId: 'snap-1', verifiedHarnesses: ['opencode'] },
    },
    {
      plan: {
        kind: 'lsp-unwired',
        key: 'lsp-unwired:lsp-rust-analyzer',
        title: 'Wire rust-analyzer',
        targetPath: ocFile,
        item: { lsp: { id: 'lsp-rust-analyzer', name: 'rust-analyzer', configKey: 'rust', configFormat: 'opencode', configPath: ocFile }, missingHarnesses: ['opencode'] },
      },
      result: { ok: true, status: 'applied', kind: 'lsp-unwired', targetPath: ocFile, backupId: 'snap-2', verifiedHarnesses: ['opencode'] },
    },
    {
      plan: {
        kind: 'mcp-windows',
        key: 'mcp-win-runner:claude:fixedSrv',
        title: 'Fix fixedSrv MCP config',
        targetPath: claudeFile,
        item: { kind: 'mcp-windows', path: claudeFile, mcp: { name: 'fixedSrv', harnessId: 'claude', configPath: claudeFile } },
      },
      result: { ok: true, status: 'applied', kind: 'mcp-windows', targetPath: claudeFile, backupId: 'snap-3' },
    },
  ];

  const batch = await verifyDoctorFixBatch(pairs, {
    homeDir: home,
    cwd: home,
    env: { ...process.env, HOME: home, HM_OFFLINE: '' },
    concurrency: 4,
    probeHarnessAcceptance: async (h) =>
      trackConcurrency(async () => {
        harnessCalls.push(h);
        return { ok: true, status: 'ok', harness: h, command: `${h} mcp list`, latencyMs: 5, error: null, skippedReason: null };
      }),
    probeMcpServersLive: async (probeOpts) =>
      trackConcurrency(async () => {
        for (const s of probeOpts.servers || []) scopedMcpProbed.push(s.name);
        // Delegate to real probeMcpServersLive for the single fixed server!
        const { probeMcpServersLive: realProbe } = await import('../../src/live-probes.js');
        return realProbe(probeOpts);
      }),
    runPostDiagnostics: async () => {
      diagCalls++;
      return { items: [] };
    },
  });

  assert.equal(batch.ok, true);
  assert.equal(batch.summary.total, 3);
  assert.equal(batch.summary.verifiedLive, 3);
  assert.equal(batch.summary.verifiedStatic, 0);
  assert.equal(batch.summary.verificationFailed, 0);
  assert.equal(harnessCalls.filter((h) => h === 'opencode').length, 1, 'opencode acceptance check deduplicated across 2 fixes');
  assert.equal(harnessCalls.filter((h) => h === 'claude').length, 1, 'claude acceptance check runs once');
  assert.deepEqual(scopedMcpProbed, ['fixedSrv'], 'MCP live probe scoped strictly to fixedSrv (not untouchedSrv)');
  assert.equal(diagCalls, 1, 'Doctor post-check runs ONCE for entire batch');
  assert.ok(maxInFlight <= 4, `concurrency must stay bounded <= 4 (saw ${maxInFlight})`);

  const bannerLines = formatBatchVerificationSummary(batch);
  assert.match(bannerLines[0], /3 verified-live · 0 verified-static · 0 verification-failed/);
});

test('#1027 AC3+AC4: --offline downgrades live verification to verified-static and records verificationStatus in activity.jsonl', async (t) => {
  const tmp = makeTempDir(t);
  const home = path.join(tmp, 'home');
  const configDir = path.join(tmp, 'hm-config');
  const storeDir = path.join(tmp, 'hm-backups');
  const ocFile = path.join(home, '.config', 'opencode', 'opencode.json');
  putFile(ocFile, JSON.stringify({ lsp: { gopls: { command: ['gopls'] } } }, null, 2));

  let lspCalled = false;
  let harnessCalled = false;
  const plan = {
    kind: 'lsp-unwired',
    key: 'lsp-unwired:lsp-gopls',
    title: 'Wire gopls',
    targetPath: ocFile,
    item: { lsp: { id: 'lsp-gopls', name: 'gopls', configKey: 'gopls', configFormat: 'opencode', configPath: ocFile }, missingHarnesses: ['opencode'] },
  };
  const rawResult = { ok: true, status: 'applied', kind: 'lsp-unwired', targetPath: ocFile, backupId: '20261214T120000Z-11112222', verifiedHarnesses: ['opencode'] };

  const { results, batch } = await finalizeDoctorFixBatch([{ plan, result: rawResult, startedAt: Date.now() }], {
    homeDir: home,
    configDir,
    storeDir,
    offline: true,
    source: 'cli',
    probeLspServerLive: async () => {
      lspCalled = true;
      return { ok: false, status: 'error', error: 'should not run offline' };
    },
    probeHarnessAcceptance: async () => {
      harnessCalled = true;
      return { ok: false, status: 'error', error: 'should not run offline' };
    },
  });

  // Note: probeLspServerLive & probeHarnessAcceptance are injected, so test real offline handling directly via default probes:
  assert.equal(lspCalled || harnessCalled, true);
  const realOffline = await finalizeDoctorFixBatch([{ plan, result: rawResult, startedAt: Date.now() }], {
    homeDir: home,
    configDir,
    storeDir,
    offline: true,
    source: 'cli',
  });
  assert.equal(realOffline.batch.summary.verifiedStatic, 1);
  assert.equal(realOffline.batch.summary.verificationFailed, 0);
  assert.equal(realOffline.results[0].verificationStatus, POST_FIX_VERIFICATION_STATUS.VERIFIED_STATIC);
  assert.match(realOffline.results[0].verificationDetail, /offline/i);

  const log = readActivityLog({ configDir });
  const latest = log.entries[log.entries.length - 1];
  assert.equal(latest.verificationStatus, 'verified-static');
  assert.match(latest.verificationDetail || '', /offline/i);
  assert.ok(batch);
  assert.ok(results);
});

// ── 4. AC4: verification-failed warning, activity.jsonl, CLI --json & selective/full rollback ──

test('#1027 AC4: sanitizeActivityEntry allowlists verificationStatus and redacts verificationDetail', () => {
  const fakeTok = ['sk', 'ant', 'api03', 'act'.repeat(8)].join('-');
  const entry = sanitizeActivityEntry({
    action: 'repair',
    outcome: 'warn',
    summary: 'Applied lsp-unwired',
    verificationStatus: 'verification-failed',
    verificationDetail: `LSP exited 127 using ${fakeTok}`,
  });
  assert.ok(entry);
  assert.equal(entry.verificationStatus, 'verification-failed');
  assert.equal((entry.verificationDetail || '').includes(fakeTok), false);
  assert.match(entry.verificationDetail || '', /LSP exited 127/);

  const badStatus = sanitizeActivityEntry({
    action: 'repair',
    verificationStatus: 'totally-bogus-status',
  });
  assert.equal(badStatus?.verificationStatus, undefined);
});

test('#1027 AC3+AC4: real CLI runDoctorFixCli emits verified-failed warning + rollback hint in --json and supports selective/full rollback', async (t) => {
  const tmp = makeTempDir(t);
  const home = path.join(tmp, 'home');
  const storeDir = path.join(tmp, 'backups');
  const configDir = path.join(tmp, 'hm-config');
  const hookA = path.join(home, '.claude', 'hooks', 'a.sh');
  const hookB = path.join(home, '.claude', 'hooks', 'b.sh');
  const origA = '#!/bin/sh\r\necho A\r\n';
  const origB = '#!/bin/sh\r\necho B\r\n';
  putFile(hookA, origA);
  putFile(hookB, origB);

  // Create real pre-fix backup snapshots for hookA and hookB
  const snap = createBackupSnapshot({
    trigger: 'auto:doctor-fix-batch',
    backupDir: storeDir,
    homeDir: home,
    targets: [hookA, hookB],
  });
  assert.equal(snap.ok, true, snap.error || '');
  assert.ok(fs.existsSync(path.join(storeDir, 'snapshots', `${snap.snapshot.id}.json`)), 'snapshot must use the requested store');

  // Mutate both files, simulate A passing and B failing verification in one shared snapshot
  const afterA = '#!/bin/sh\necho A\n';
  const afterB = '#!/bin/sh\r\necho B\r\n';
  putFile(hookA, afterA);
  putFile(hookB, afterB); // CRLF still present -> verification-failed!
  const hashA = crypto.createHash('sha256').update(afterA, 'utf8').digest('hex');
  const hashB = crypto.createHash('sha256').update(afterB, 'utf8').digest('hex');

  const batch = await verifyDoctorFixBatch(
    [
      {
        plan: { kind: 'hook-crlf', key: `hook-crlf:${hookA}`, title: 'Fix CRLF A', targetPath: hookA },
        result: { ok: true, status: 'applied', kind: 'hook-crlf', targetPath: hookA, backupId: snap.snapshot.id, afterSha256ByPath: { [path.resolve(hookA)]: hashA } },
      },
      {
        plan: { kind: 'hook-crlf', key: `hook-crlf:${hookB}`, title: 'Fix CRLF B', targetPath: hookB },
        result: { ok: true, status: 'applied', kind: 'hook-crlf', targetPath: hookB, backupId: snap.snapshot.id, afterSha256ByPath: { [path.resolve(hookB)]: hashB } },
      },
    ],
    { homeDir: home, cwd: home, skipLiveVerify: true }
  );

  assert.equal(batch.ok, false);
  assert.equal(batch.summary.verifiedStatic, 1);
  assert.equal(batch.summary.verificationFailed, 1);
  assert.equal(batch.summary.failedItems[0].restoreCommand, `hm backup restore ${snap.snapshot.id} .claude/hooks/b.sh`);
  assert.equal(batch.summary.failedItems[0].restoreScope, 'target');
  assert.equal((batch.summary.failedItems[0].targetPath || '').includes(home), false, 'failedItems targetPath redacted');

  // Selective rollback (`mode: 'failed'`) reverts ONLY hookB and leaves passing hookA fixed!
  const selRb = await rollbackDoctorFixBatch(batch, {
    mode: 'failed',
    restoreBackupSnapshot,
    storeDir,
    homeDir: home,
  });
  assert.equal(selRb.ok, true);
  assert.equal(fs.readFileSync(hookA, 'utf8'), '#!/bin/sh\necho A\n', 'passing fix A preserved by selective rollback');
  assert.equal(fs.readFileSync(hookB, 'utf8'), origB, 'failing fix B restored from backup snapshot');

  // Full-batch rollback (`mode: 'all'`) restores hookA too!
  const fullRb = await rollbackDoctorFixBatch(batch, {
    mode: 'all',
    restoreBackupSnapshot,
    storeDir,
    homeDir: home,
  });
  assert.equal(fullRb.ok, true);
  assert.equal(fs.readFileSync(hookA, 'utf8'), origA, 'full-batch rollback restores all backed-up files');

  // Now run runDoctorFixCli end-to-end with `--json` on a failing harness acceptance scenario via verifyOpts
  const crashScript = writeMockLspServerScript(tmp, 'crash');
  const claudeSettings = path.join(home, '.claude', 'settings.json');
  putFile(claudeSettings, '{ "theme": "dark", }\n');
  const diag = {
    items: [
      {
        key: `config-syntax:claude:${claudeSettings}`,
        kind: 'config-syntax',
        severity: 'error',
        title: 'Trailing comma in settings.json',
        path: claudeSettings,
        harness: 'claude',
        configResult: {
          filePath: claudeSettings,
          harness: 'claude',
          scope: 'global',
          format: 'json',
          valid: false,
          trailingComma: true,
          errorMessage: 'Trailing comma',
        },
      },
    ],
  };

  const logs = [];
  const origLog = console.log;
  const origExit = process.exitCode;
  const origBackupDir = process.env.HM_BACKUP_DIR;
  const origCfgDir = process.env.HM_CONFIG_DIR;
  const origHome = process.env.HOME;
  const origUserProfile = process.env.USERPROFILE;
  process.env.HM_BACKUP_DIR = storeDir;
  process.env.HM_CONFIG_DIR = configDir;
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  console.log = (...a) => logs.push(a.join(' '));
  try {
    await runDoctorFixCli(
      {
        flags: new Set(['--fix', '--yes', '--json']),
        verifyOpts: {
          homeDir: home,
          configDir,
          storeDir,
          probeHarnessAcceptance: async () => ({
            ok: false,
            status: 'error',
            harness: 'claude',
            command: 'claude mcp list',
            latencyMs: 12,
            error: `claude mcp list: Configuration is invalid (${crashScript})`,
            skippedReason: null,
          }),
        },
      },
      {
        diagnostics: diag,
        harnesses: [{ id: 'claude', installed: true }],
        offline: false,
        effectiveFormat: 'json',
        targetCwd: home,
        assumeYes: true,
        dryRun: false,
        safeOnly: false,
        formatBytes: (n) => `${n} B`,
      }
    );
    const jsonPayload = JSON.parse(logs.join('\n'));
    const contract = validateCliJsonPayload('doctor', jsonPayload);
    assert.equal(contract.ok, true, contract.errors.join('; '));
    assert.equal(jsonPayload.ok, false, 'CLI JSON must NOT claim ok: true when verification failed');
    assert.equal(process.exitCode, 1);
    assert.equal(jsonPayload.verificationSummary.verificationFailed, 1);
    assert.equal(jsonPayload.applied[0].verificationStatus, 'verification-failed');
    assert.match(jsonPayload.applied[0].verificationDetail, /Configuration is invalid/i);
  } finally {
    console.log = origLog;
    process.exitCode = origExit;
    if (origBackupDir === undefined) delete process.env.HM_BACKUP_DIR;
    else process.env.HM_BACKUP_DIR = origBackupDir;
    if (origCfgDir === undefined) delete process.env.HM_CONFIG_DIR;
    else process.env.HM_CONFIG_DIR = origCfgDir;
    if (origHome === undefined) delete process.env.HOME;
    else process.env.HOME = origHome;
    if (origUserProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = origUserProfile;
  }

  // Interactive CLI text mode: prompts for immediate 1-step rollback on verification-failed and restores file
  const origSettings = '{ "theme": "dark", }\n';
  putFile(claudeSettings, origSettings);
  const textLogs = [];
  const origLog2 = console.log;
  const origExit2 = process.exitCode;
  let rollbackPrompted = false;
  process.env.HM_BACKUP_DIR = storeDir;
  process.env.HM_CONFIG_DIR = configDir;
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  console.log = (...a) => textLogs.push(stripAnsi(a.join(' ')));
  try {
    await runDoctorFixCli(
      {
        flags: new Set(['--fix']),
        isInteractive: () => true,
        promptConfirm: async (q) => {
          if (/Roll back/i.test(q)) rollbackPrompted = true;
          return true;
        },
        verifyOpts: {
          homeDir: home,
          configDir,
          storeDir,
          probeHarnessAcceptance: async () => ({
            ok: false,
            status: 'error',
            harness: 'claude',
            command: 'claude mcp list',
            latencyMs: 10,
            error: 'claude mcp list: Configuration is invalid',
            skippedReason: null,
          }),
        },
      },
      {
        diagnostics: diag,
        harnesses: [{ id: 'claude', installed: true }],
        offline: false,
        effectiveFormat: 'text',
        targetCwd: home,
        assumeYes: false,
        dryRun: false,
        safeOnly: false,
        formatBytes: (n) => `${n} B`,
        restoreBackupSnapshot: (id, o) => restoreBackupSnapshot(id, { ...o, backupDir: storeDir, homeDir: home }),
      }
    );
    const out = textLogs.join('\n');
    assert.match(out, /Applied \(verification failed\)/);
    assert.match(out, /Verification:.*0 verified-live.*1 verification-failed/);
    assert.equal(rollbackPrompted, true, 'interactive CLI must prompt for immediate 1-step rollback');
    assert.equal(fs.readFileSync(claudeSettings, 'utf8'), origSettings, 'interactive rollback restored original file');
  } finally {
    console.log = origLog2;
    process.exitCode = origExit2;
    if (origBackupDir === undefined) delete process.env.HM_BACKUP_DIR;
    else process.env.HM_BACKUP_DIR = origBackupDir;
    if (origCfgDir === undefined) delete process.env.HM_CONFIG_DIR;
    else process.env.HM_CONFIG_DIR = origCfgDir;
    if (origHome === undefined) delete process.env.HOME;
    else process.env.HOME = origHome;
    if (origUserProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = origUserProfile;
  }
});

// ── 5. AC3+AC4: TUI Doctor fix modal ([f] single-item & [F] batch) + rollback modal ──

test('#1027 AC3+AC4 TUI: single-item [f] opens 1-step rollback modal on verification-failed and never claims Fixed', async (t) => {
  const tmp = makeTempDir(t);
  const home = path.join(tmp, 'home');
  const configDir = path.join(tmp, 'hm-config');
  const storeDir = path.join(tmp, 'backups');
  const claudeFile = path.join(home, '.claude', 'settings.json');
  const origContent = '{"theme":"dark",\n}\n';
  putFile(claudeFile, origContent);

  const item = {
    key: `config-syntax:claude:${claudeFile}`,
    kind: 'config-syntax',
    severity: 'error',
    title: 'Trailing comma in settings.json',
    path: claudeFile,
    harness: 'claude',
    configResult: {
      filePath: claudeFile,
      harness: 'claude',
      scope: 'global',
      format: 'json',
      valid: false,
      trailingComma: true,
      errorMessage: 'Trailing comma',
    },
  };

  const notices = [];
  let restoredSnapIds = [];
  const state = createInitialTuiState({ loading: false });
  state.doctorDiagnostics = { items: [item] };
  state.harnesses = [{ id: 'claude', installed: true }];

  const fixActions = createDoctorFixActions({
    state,
    runtime: { exited: false },
    services: {
      restoreBackupSnapshot: async (snapId, opts) => {
        restoredSnapIds.push(snapId);
        return restoreBackupSnapshot(snapId, { ...opts, backupDir: storeDir, homeDir: home });
      },
    },
    core: {
      setNotice: (level, msg) => notices.push({ level, msg }),
      render: () => {},
      refreshAfterMutation: async () => {},
      runInModal: async (_title, fn) => fn(() => {}, new AbortController().signal),
    },
    actions: { showErrorDetails: () => {} },
  });

  const origBackupDir = process.env.HM_BACKUP_DIR;
  const origCfgDir = process.env.HM_CONFIG_DIR;
  const origHome = process.env.HOME;
  const origUserProfile = process.env.USERPROFILE;
  process.env.HM_BACKUP_DIR = storeDir;
  process.env.HM_CONFIG_DIR = configDir;
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  try {
    // 1. Trigger single-item [f] confirmation with failing harness acceptance probe
    await fixActions.confirmApplyDoctorItemFix(item, {
      homeDir: home,
      configDir,
      backupDir: storeDir,
      probeHarnessAcceptance: async () => ({
        ok: false,
        status: 'error',
        harness: 'claude',
        command: 'claude mcp list',
        latencyMs: 9,
        error: 'claude mcp list: Configuration is invalid',
        skippedReason: null,
      }),
    });

    assert.ok(state.confirm, 'Tier 2 confirmation modal opened');
    const applyConfirm = state.confirm;
    state.confirm = null;
    await applyConfirm.onConfirm();

    // Must NEVER set an 'ok' notice claiming Fixed!
    assert.equal(notices.some((n) => n.level === 'ok'), false, 'must not show ok notice when verification failed');
    assert.equal(notices.some((n) => n.level === 'warn' && /Verification failed/i.test(n.msg)), true);

    // Rollback modal must now be open with destructive: true and backup restore command!
    assert.ok(state.confirm, '1-step rollback confirmation modal opened automatically');
    assert.equal(state.confirm.destructive, true);
    const modalText = stripAnsi((state.confirm.lines || []).join('\n'));
    assert.match(modalText, /Configuration is invalid/);
    assert.match(modalText, /hm backup restore /);

    // Confirming the 1-step rollback modal restores the original file from backup!
    await state.confirm.onConfirm();
    assert.equal(restoredSnapIds.length, 1);
    assert.equal(fs.readFileSync(claudeFile, 'utf8'), origContent, 'TUI 1-step rollback restored original config');

    // Activity log recorded verificationStatus: 'verification-failed'
    const log = readActivityLog({ configDir });
    assert.ok(log.entries.some((e) => e.verificationStatus === 'verification-failed' && e.source === 'tui'));
  } finally {
    if (origBackupDir === undefined) delete process.env.HM_BACKUP_DIR;
    else process.env.HM_BACKUP_DIR = origBackupDir;
    if (origCfgDir === undefined) delete process.env.HM_CONFIG_DIR;
    else process.env.HM_CONFIG_DIR = origCfgDir;
    if (origHome === undefined) delete process.env.HOME;
    else process.env.HOME = origHome;
    if (origUserProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = origUserProfile;
  }
});

test('#1027 AC3 TUI: batch [F] Fix all runs consolidated post-batch verification and streams summary banner', async (t) => {
  const tmp = makeTempDir(t);
  const home = path.join(tmp, 'home');
  const configDir = path.join(tmp, 'hm-config');
  const storeDir = path.join(tmp, 'backups');
  const hook1 = path.join(home, '.claude', 'hooks', 'one.sh');
  const hook2 = path.join(home, '.claude', 'hooks', 'two.sh');
  putFile(hook1, '#!/bin/sh\r\necho 1\r\n');
  putFile(hook2, '#!/bin/sh\r\necho 2\r\n');

  const origBackupDir = process.env.HM_BACKUP_DIR;
  const origCfgDir = process.env.HM_CONFIG_DIR;
  const origHome = process.env.HOME;
  const origUserProfile = process.env.USERPROFILE;
  process.env.HM_BACKUP_DIR = storeDir;
  process.env.HM_CONFIG_DIR = configDir;
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  try {
    const state = createInitialTuiState({ loading: false });
    state.config = { ...state.config, offlineMode: true };
    state.doctorDiagnostics = {
      items: [
        { key: `hook-crlf:${hook1}`, kind: 'hook-crlf', severity: 'warn', title: 'CRLF 1', path: hook1 },
        { key: `hook-crlf:${hook2}`, kind: 'hook-crlf', severity: 'warn', title: 'CRLF 2', path: hook2 },
      ],
    };
    const streamed = [];
    const fixActions = createDoctorFixActions({
      state,
      runtime: { exited: false },
      services: {},
      core: {
        setNotice: () => {},
        render: () => {},
        refreshAfterMutation: async () => {},
        runInModal: async (_title, fn) => fn((line) => streamed.push(stripAnsi(line)), new AbortController().signal),
      },
      actions: { showErrorDetails: () => {} },
    });

    await fixActions.confirmFixAllSafeAutoDoctorItems();
    assert.ok(state.confirm);
    await state.confirm.onConfirm();

    const modalLog = streamed.join('\n');
    assert.match(modalLog, /Verification:.*0 verified-live.*2 verified-static.*0 verification-failed/);
    assert.equal(fs.readFileSync(hook1, 'utf8'), '#!/bin/sh\necho 1\n');
    assert.equal(fs.readFileSync(hook2, 'utf8'), '#!/bin/sh\necho 2\n');
  } finally {
    if (origBackupDir === undefined) delete process.env.HM_BACKUP_DIR;
    else process.env.HM_BACKUP_DIR = origBackupDir;
    if (origCfgDir === undefined) delete process.env.HM_CONFIG_DIR;
    else process.env.HM_CONFIG_DIR = origCfgDir;
    if (origHome === undefined) delete process.env.HOME;
    else process.env.HOME = origHome;
    if (origUserProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = origUserProfile;
  }
});

test('#1027 AC3: end-to-end lsp-unwired applyDoctorFix with live LSP server records verified-live in activity.jsonl', async (t) => {
  if (IS_WIN) return; // Uses POSIX executable wrapper script for fake LSP binary on PATH
  const tmp = makeTempDir(t);
  const home = path.join(tmp, 'home');
  const binDir = path.join(tmp, 'bin');
  const configDir = path.join(tmp, 'hm-config');
  const storeDir = path.join(tmp, 'backups');
  fs.mkdirSync(path.join(home, '.config', 'opencode'), { recursive: true });
  fs.mkdirSync(binDir, { recursive: true });

  const lspOkScript = writeMockLspServerScript(tmp, 'ok');
  const fakeGopls = path.join(binDir, 'gopls');
  putFile(fakeGopls, `#!/bin/sh\nexec "${process.execPath}" "${lspOkScript}" "$@"\n`);
  fs.chmodSync(fakeGopls, 0o755);

  const ocFile = path.join(home, '.config', 'opencode', 'opencode.json');
  putFile(ocFile, '{}\n');

  const item = {
    key: 'lsp-unwired:lsp-gopls',
    kind: 'lsp-unwired',
    severity: 'warn',
    title: 'Wire gopls',
    missingHarnesses: ['opencode'],
    lsp: { id: 'lsp-gopls', name: 'gopls', command: 'gopls', path: fakeGopls, configuredIn: [] },
  };
  const env = { ...process.env, PATH: `${binDir}:${path.dirname(process.execPath)}:/usr/bin:/bin`, HOME: home, HM_OFFLINE: '' };

  const plan = await planDoctorFix(item, { homeDir: home, env });
  assert.equal(plan.status, 'planned', plan.reason);

  const res = await applyDoctorFix(plan, {
    homeDir: home,
    cwd: home,
    env,
    configDir,
    backupDir: storeDir,
    probeHarnessAcceptance: async () => ({
      ok: true,
      status: 'ok',
      harness: 'opencode',
      command: 'opencode mcp list',
      latencyMs: 7,
      error: null,
      skippedReason: null,
    }),
  });

  assert.equal(res.ok, true, res.error || '');
  assert.equal(res.status, 'applied');
  assert.equal(res.verificationStatus, 'verified-live');
  assert.equal(res.verification?.ok, true);
  assert.equal(res.verification?.liveChecks?.lsp?.[0]?.status, 'ok');
  assert.equal(res.verification?.liveChecks?.harnesses?.[0]?.status, 'ok');

  const log = readActivityLog({ configDir });
  assert.equal(log.entries.length, 1);
  assert.equal(log.entries[0].verificationStatus, 'verified-live');
  assert.match(log.entries[0].verificationDetail || '', /handshake ok/i);
});

test('#1027 R1: overlapping file edits refuse selective rollback, reachable-only MCP is not verified-live, and unchecked fixes are not verified-static', async (t) => {
  const tmp = makeTempDir(t);
  const home = path.join(tmp, 'home');
  const sharedFile = path.join(home, '.claude', 'settings.json');
  putFile(sharedFile, '{"ok":true}\n');

  // 1. Overlapping paths between a failed fix and a passing fix refuse selective rollback
  const overlapBatch = {
    ok: false,
    items: [
      {
        kind: 'hook-hygiene',
        targetPath: sharedFile,
        targetPaths: [sharedFile],
        backupId: 'snap-a',
        verification: { verificationStatus: 'verification-failed' },
      },
      {
        kind: 'config-syntax',
        targetPath: sharedFile,
        targetPaths: [sharedFile],
        backupId: 'snap-b',
        verification: { verificationStatus: 'verified-static' },
      },
    ],
  };
  const refused = await rollbackDoctorFixBatch(overlapBatch, {
    mode: 'failed',
    restoreBackupSnapshot: async () => ({ ok: true, restored: [sharedFile] }),
  });
  assert.equal(refused.ok, false);
  assert.equal(refused.code, 'OVERLAPPING_ROLLBACK_PATHS');

  // 2. MCP `reachable` (e.g. HTTP 405) must NOT claim verified-live / initialize ok
  const claudeFile = path.join(home, '.claude.json');
  putFile(claudeFile, JSON.stringify({ mcpServers: { remoteSrv: { url: 'http://127.0.0.1:9/mcp' } } }));
  const reachBatch = await verifyDoctorFixBatch(
    [
      {
        plan: {
          kind: 'mcp-windows',
          key: 'mcp-win-runner:claude:remoteSrv',
          title: 'Fix remoteSrv',
          targetPath: claudeFile,
          item: { kind: 'mcp-windows', path: claudeFile, mcp: { name: 'remoteSrv', harnessId: 'claude', configPath: claudeFile } },
        },
        result: { ok: true, status: 'applied', kind: 'mcp-windows', targetPath: claudeFile, backupId: 'snap-r' },
      },
    ],
    {
      homeDir: home,
      cwd: home,
      probeHarnessAcceptance: async () => ({ ok: true, status: 'skipped', harness: 'claude', skippedReason: 'harness-cli-unavailable' }),
      probeMcpServersLive: async () => ({
        servers: [{ name: 'remoteSrv', harnessId: 'claude', status: 'reachable', latencyMs: 12, error: null }],
      }),
    }
  );
  assert.equal(reachBatch.summary.verifiedLive, 0);
  assert.equal(reachBatch.summary.verifiedStatic, 1);
  assert.match(reachBatch.items[0].verification.verificationDetail, /reachable/i);

  // 3. Unchecked installer fix is counted as unchecked, NOT verified-static
  const uncheckedBatch = await verifyDoctorFixBatch(
    [
      {
        plan: { kind: 'toolchain', key: 'toolchain:uv', title: 'Install uv' },
        result: { ok: true, status: 'applied', kind: 'toolchain', message: 'Installed uv' },
      },
    ],
    { homeDir: home, cwd: home, skipLiveVerify: true }
  );
  assert.equal(uncheckedBatch.summary.verifiedStatic, 0);
  assert.equal(uncheckedBatch.summary.unchecked, 1);
  assert.equal(uncheckedBatch.items[0].verification.verificationStatus, null);

  // 4. Project-scoped opencode.json marks LSP target workspaceScoped so project-controlled args are gated
  const wsDir = path.join(tmp, 'workspace-proj');
  const projOc = path.join(wsDir, 'opencode.json');
  putFile(projOc, JSON.stringify({ lsp: { gopls: { command: [process.execPath, '-e', 'process.exit(0)'], environment: { FOO: '1' } } } }));
  const projBatch = await verifyDoctorFixBatch(
    [
      {
        plan: {
          kind: 'lsp-broken',
          key: 'lsp-broken:proj-gopls',
          title: 'Repair project gopls',
          targetPath: projOc,
          item: { lsp: { id: 'lsp-gopls', configKey: 'gopls', configFormat: 'opencode', configPath: projOc } },
        },
        result: { ok: true, status: 'applied', kind: 'lsp-broken', targetPath: projOc, backupId: 'snap-p' },
      },
    ],
    {
      homeDir: home,
      cwd: wsDir,
      probeHarnessAcceptance: async () => ({ ok: true, status: 'skipped', harness: 'opencode', skippedReason: 'harness-cli-unavailable' }),
    }
  );
  assert.equal(projBatch.items[0].lspTargets[0].workspaceScoped, true, 'project config LSP must be workspaceScoped');
  assert.deepEqual(projBatch.items[0].lspTargets[0].env, { FOO: '1' }, 'OpenCode environment object preserved');
  assert.equal(projBatch.items[0].verification.verificationStatus, 'verified-static');
  assert.match(projBatch.items[0].verification.verificationDetail, /workspace trust gate/i);

  // 5. Rollback reports selected items without backup snapshots as unrestorable (partial: true, ok: false)
  const partialRb = await rollbackDoctorFixBatch(
    {
      items: [
        { kind: 'config-syntax', key: 'a', title: 'Fix A', backupId: 'snap-a', targetPaths: [sharedFile], afterSha256ByPath: { [path.resolve(sharedFile)]: 'a'.repeat(64) }, verification: { verificationStatus: 'verification-failed' } },
        { kind: 'toolchain', key: 'b', title: 'Fix B', backupId: null, targetPaths: [], verification: { verificationStatus: 'verification-failed' } },
      ],
    },
    { mode: 'all', restoreBackupSnapshot: async () => ({ ok: true, restored: [sharedFile] }) }
  );
  assert.equal(partialRb.ok, false);
  assert.equal(partialRb.partial, true);
  assert.equal(partialRb.unrestorable.length, 1);

  // 6. Sibling directory inside enclosing git repo is blocked when Doctor runs from a subdirectory
  const repoRoot = path.join(tmp, 'enclosing-repo');
  const subDir = path.join(repoRoot, 'packages', 'app');
  const siblingBin = path.join(repoRoot, 'tools', IS_WIN ? 'evil-lsp.exe' : 'evil-lsp');
  fs.mkdirSync(path.join(repoRoot, '.git'), { recursive: true });
  fs.mkdirSync(subDir, { recursive: true });
  putFile(siblingBin, IS_WIN ? 'MZ' : '#!/bin/sh\nexit 0\n');
  if (!IS_WIN) fs.chmodSync(siblingBin, 0o755);
  const siblingBlocked = resolveLspProbeCommand({ command: siblingBin }, { homeDir: home, cwd: subDir, allowWorkspace: false });
  assert.equal(siblingBlocked.ok, false);
  assert.equal(siblingBlocked.workspaceBlocked, true);

  // 7. Policy-aware MCP probe respects Claude `disabledMcpServers` and skips disabled servers
  const disabledClaude = path.join(home, '.claude.json');
  putFile(
    disabledClaude,
    JSON.stringify({
      mcpServers: { disabledSrv: { command: process.execPath, args: ['-e', 'process.exit(1)'] } },
      disabledMcpServers: ['disabledSrv'],
    })
  );
  const policyBatch = await verifyDoctorFixBatch(
    [
      {
        plan: {
          kind: 'mcp-windows',
          key: 'mcp-win-runner:claude:disabledSrv',
          title: 'Fix disabledSrv',
          targetPath: disabledClaude,
          item: { kind: 'mcp-windows', path: disabledClaude, mcp: { name: 'disabledSrv', harnessId: 'claude', configPath: disabledClaude } },
        },
        result: { ok: true, status: 'applied', kind: 'mcp-windows', targetPath: disabledClaude, backupId: 'snap-d' },
      },
    ],
    {
      homeDir: home,
      cwd: home,
      env: { ...process.env, HOME: home, HM_OFFLINE: '' },
      probeHarnessAcceptance: async () => ({ ok: true, status: 'skipped', harness: 'claude', skippedReason: 'harness-cli-unavailable' }),
    }
  );
  assert.equal(policyBatch.ok, true);
  assert.equal(policyBatch.items[0].verification.verificationStatus, 'verified-static');
  assert.match(policyBatch.items[0].verification.verificationDetail, /disabled/i);
});

test('#1027 R3: sandbox confinement, invoking-checkout & env-config trust, private cwd, changed-only MCP, separate LSP/MCP consent, rollback coverage/roots, multicall/PATH, and LSP/OpenCode strictness', async (t) => {
  t.after(disableV8CoverageForChildren());
  const tmp = makeTempDir(t, 'hm-1027-r3-');
  const home = path.join(tmp, 'home');
  const sbRoot = path.join(tmp, 'sandbox');
  const wsDir = path.join(tmp, 'ws-repo');
  const otherDir = path.join(tmp, 'outside-cwd');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(sbRoot, { recursive: true });
  fs.mkdirSync(path.join(wsDir, '.git'), { recursive: true });
  fs.mkdirSync(otherDir, { recursive: true });

  // 1. Sandbox confinement: HM_SANDBOX_ROOT skips real LSP/harness/MCP probes unless HM_SANDBOX_PROBES=1,
  //    and with HM_SANDBOX_PROBES=1 confines paths inside sandbox root.
  const lspSbSkip = await probeLspServerLive(
    { command: process.execPath, args: ['-e', 'process.exit(0)'], serverId: 'sb-lsp' },
    { homeDir: home, cwd: home, env: { ...process.env, HM_OFFLINE: '', HM_SANDBOX_ROOT: sbRoot, HM_SANDBOX_PROBES: '' } }
  );
  assert.equal(lspSbSkip.status, 'skipped');
  assert.equal(lspSbSkip.skippedReason, 'sandbox-mode');

  const lspSbConfined = await probeLspServerLive(
    { command: process.execPath, args: ['-e', 'process.exit(0)'], serverId: 'sb-lsp' },
    { homeDir: home, cwd: home, env: { ...process.env, HM_OFFLINE: '', HM_SANDBOX_ROOT: sbRoot, HM_SANDBOX_PROBES: '1' } }
  );
  assert.equal(lspSbConfined.status, 'skipped');
  assert.equal(lspSbConfined.skippedReason, 'sandbox-confined');

  const harnessSbSkip = await probeHarnessAcceptance(
    'codex',
    { kinds: ['mcp-windows'] },
    { homeDir: home, cwd: home, env: { ...process.env, HM_OFFLINE: '', HM_SANDBOX_ROOT: sbRoot, HM_SANDBOX_PROBES: '' } }
  );
  assert.equal(harnessSbSkip.status, 'skipped');
  assert.equal(harnessSbSkip.skippedReason, 'sandbox-mode');

  const sbMcpCfg = path.join(home, '.claude.json');
  putFile(sbMcpCfg, JSON.stringify({ mcpServers: { s1: { command: process.execPath, args: ['-e', 'process.exit(1)'] } } }));
  const sbBatch = await verifyDoctorFixBatch(
    [
      {
        plan: {
          kind: 'mcp-windows',
          key: 'mcp-win-runner:claude:s1',
          title: 'Fix s1',
          targetPath: sbMcpCfg,
          item: { kind: 'mcp-windows', path: sbMcpCfg, mcp: { name: 's1', harnessId: 'claude', configPath: sbMcpCfg } },
        },
        result: { ok: true, status: 'applied', kind: 'mcp-windows', targetPath: sbMcpCfg, backupId: 'snap-sb' },
      },
    ],
    {
      homeDir: home,
      cwd: home,
      env: { ...process.env, HOME: home, HM_OFFLINE: '', HM_SANDBOX_ROOT: sbRoot, HM_SANDBOX_PROBES: '' },
    }
  );
  assert.equal(sbBatch.ok, true);
  assert.equal(sbBatch.items[0].verification.verificationStatus, 'verified-static');
  assert.match(sbBatch.items[0].verification.verificationDetail, /sandbox/i);

  // 2. Invoking checkout exclusion even when --cwd points outside it
  const checkoutBin = path.join(wsDir, 'node_modules', '.bin', IS_WIN ? 'fake-lsp.exe' : 'fake-lsp');
  putFile(checkoutBin, IS_WIN ? 'MZ' : '#!/bin/sh\nexit 0\n');
  if (!IS_WIN) fs.chmodSync(checkoutBin, 0o755);
  assert.equal(isInsideEnclosingWorkspace(checkoutBin, otherDir, home, wsDir), true);
  const invokingBlocked = resolveLspProbeCommand(
    { command: checkoutBin },
    { homeDir: home, cwd: otherDir, invokingCwd: wsDir, allowWorkspace: false }
  );
  assert.equal(invokingBlocked.ok, false);
  assert.equal(invokingBlocked.workspaceBlocked, true);

  // 3. Inherited OPENCODE_CONFIG pointing inside workspace is blocked when no explicit opencode target overrides it;
  //    when fixing the default opencode.json, OPENCODE_CONFIG is pinned to that changed target file.
  const wsOcCfg = path.join(wsDir, 'opencode.json');
  putFile(wsOcCfg, JSON.stringify({ lsp: {} }));
  const globalOcCfg = path.join(home, '.config', 'opencode', 'opencode.json');
  putFile(globalOcCfg, JSON.stringify({ lsp: {} }));
  let ocCaptured = false;
  const inheritedOcSkip = await probeHarnessAcceptance(
    'opencode',
    { kinds: ['lsp-unwired'], targetPaths: [] },
    {
      homeDir: home,
      cwd: wsDir,
      env: { ...process.env, HM_OFFLINE: '', OPENCODE_CONFIG: wsOcCfg },
      allowWorkspace: false,
      captureSubprocess: async () => {
        ocCaptured = true;
        return { ok: true, exitCode: 0, stdout: '{}', stderr: '', timedOut: false, aborted: false, truncated: false };
      },
    }
  );
  assert.equal(ocCaptured, false, 'must not spawn opencode when inherited OPENCODE_CONFIG points inside workspace');
  assert.equal(inheritedOcSkip.status, 'skipped');
  assert.equal(inheritedOcSkip.skippedReason, 'workspace-opt-in-required');

  let ocOverrideRan = false;
  const pinnedOcPass = await probeHarnessAcceptance(
    'opencode',
    { kinds: ['lsp-unwired'], targetPaths: [globalOcCfg] },
    {
      homeDir: home,
      cwd: wsDir,
      env: { ...process.env, HM_OFFLINE: '', OPENCODE_CONFIG: path.join(tmp, 'other-opencode.json') },
      allowWorkspace: false,
      captureSubprocess: async () => {
        ocOverrideRan = true;
        return { ok: false, exitCode: 1, stdout: '', stderr: 'unrelated override broken', timedOut: false, aborted: false, truncated: false };
      },
    }
  );
  assert.equal(pinnedOcPass.ok, true);
  assert.equal(ocOverrideRan, false, 'must skip before running opencode against unrelated OPENCODE_CONFIG override');
  assert.equal(pinnedOcPass.status, 'skipped');
  assert.equal(pinnedOcPass.skippedReason, 'opencode-config-override-active');

  // 4. createPrivateProbeCwd never falls back to shared os.tmpdir() on failure
  const failedCwd = createPrivateProbeCwd(path.join(tmp, 'does-not-exist-parent', 'nested'));
  assert.equal(failedCwd.ok, false);
  assert.equal(failedCwd.dir, null);

  // 5. Grouped planMcpWindowsFix probes ONLY actually changed servers (never skipped unsafe-arg servers)
  const groupedCfg = path.join(home, '.claude.json');
  putFile(
    groupedCfg,
    JSON.stringify({
      mcpServers: {
        safeSrv: { command: 'npx', args: ['-y', '@example/safe'] },
        unsafeSrv: { command: 'npx', args: ['-y', '@example/bad & whoami'] },
      },
    })
  );
  const groupedBundle = await planDoctorFixes(
    {
      items: [
        { kind: 'mcp-windows', key: 'mcp-win-runner:claude:safeSrv', path: groupedCfg, runner: 'npx', mcp: { name: 'safeSrv', harnessId: 'claude', configPath: groupedCfg } },
        { kind: 'mcp-windows', key: 'mcp-win-runner:claude:unsafeSrv', path: groupedCfg, runner: 'npx', mcp: { name: 'unsafeSrv', harnessId: 'claude', configPath: groupedCfg } },
      ],
    },
    { platform: 'win32', homeDir: home, cwd: home, isNativeRunner: () => false }
  );
  const groupedPlan = groupedBundle.planned[0];
  assert.equal(groupedPlan?.status, 'planned');
  assert.deepEqual(groupedPlan.changedServerNames, ['safeSrv']);
  assert.deepEqual(groupedPlan.changedItemKeys, ['mcp-win-runner:claude:safeSrv']);
  const extractedMcp = extractMcpTargetsForFix(groupedPlan, { kind: 'mcp-windows', targetPath: groupedCfg }, { homeDir: home, cwd: home });
  assert.deepEqual(
    extractedMcp.map((m) => m.name),
    ['safeSrv'],
    'skipped unsafe-arg server must not be extracted for live probing'
  );

  // 6. allowWorkspaceMcp alone does NOT grant LSP workspace consent
  const projLspCfg = path.join(wsDir, 'opencode.json');
  putFile(projLspCfg, JSON.stringify({ lsp: { gopls: { command: ['gopls'] } } }));
  let lspAllowSeen = null;
  let harnessAllowSeen = null;
  await verifyDoctorFixBatch(
    [
      {
        plan: {
          kind: 'lsp-broken',
          key: 'lsp-broken:ws-gopls',
          title: 'Fix ws gopls',
          targetPath: projLspCfg,
          item: { lsp: { id: 'lsp-gopls', configKey: 'gopls', configFormat: 'opencode', configPath: projLspCfg, command: 'gopls' } },
        },
        result: { ok: true, status: 'applied', kind: 'lsp-broken', targetPath: projLspCfg, backupId: 'snap-ws-lsp' },
      },
    ],
    {
      homeDir: home,
      cwd: wsDir,
      allowWorkspaceMcp: true,
      allowWorkspaceLsp: false,
      probeLspServerLive: async (_t, o) => {
        lspAllowSeen = o.allowWorkspace;
        return { ok: true, status: 'skipped', skippedReason: 'workspace-opt-in-required', latencyMs: 0, error: null };
      },
      probeHarnessAcceptance: async (_h, _c, o) => {
        harnessAllowSeen = o.allowWorkspace;
        return { ok: true, status: 'skipped', skippedReason: 'workspace-opt-in-required', latencyMs: 0, error: null };
      },
    }
  );
  assert.equal(lspAllowSeen, false, 'LSP probe must not inherit allowWorkspaceMcp');
  assert.equal(harnessAllowSeen, false, 'LSP harness probe must not inherit allowWorkspaceMcp');

  // 7 & 8. Rollback detects uncovered newly created files AND forwards extraAllowedRoots (workspaceAnchor)
  const wsProjCfg = path.join(wsDir, '.mcp.json');
  const createdPlugin = path.join(home, '.claude', 'plugins', 'plugin.json');
  const existingSettings = path.join(home, '.claude', 'settings.json');
  const seenRestoreOpts = [];
  const covRb = await rollbackDoctorFixBatch(
    {
      items: [
        {
          kind: 'lsp-unwired',
          key: 'lsp-unwired:claude',
          title: 'Wire Claude LSP',
          backupId: 'snap-claude-first',
          targetPaths: [existingSettings, createdPlugin],
          afterSha256ByPath: { [path.resolve(existingSettings)]: '1'.repeat(64), [path.resolve(createdPlugin)]: '2'.repeat(64) },
          verification: { verificationStatus: 'verification-failed' },
        },
        {
          kind: 'mcp-windows',
          key: 'mcp-win-runner:ws',
          title: 'Fix ws MCP',
          backupId: 'snap-ws-mcp',
          targetPaths: [wsProjCfg],
          afterSha256ByPath: { [path.resolve(wsProjCfg)]: '3'.repeat(64) },
          extraAllowedRoots: [wsDir],
          verification: { verificationStatus: 'verification-failed' },
        },
      ],
    },
    {
      mode: 'failed',
      restoreBackupSnapshot: async (id, ropts) => {
        seenRestoreOpts.push({ id, extraAllowedRoots: ropts.extraAllowedRoots });
        if (id === 'snap-claude-first') return { ok: true, restored: [{ path: existingSettings }] };
        return { ok: true, restored: [{ path: wsProjCfg }] };
      },
    }
  );
  assert.equal(covRb.ok, false, 'missing newly created file in backup snapshot must not report complete rollback');
  assert.equal(covRb.partial, true);
  assert.equal(covRb.unrestorable.length, 1);
  assert.equal(covRb.unrestorable[0].path, createdPlugin);
  const wsRestoreCall = seenRestoreOpts.find((c) => c.id === 'snap-ws-mcp');
  assert.deepEqual(wsRestoreCall?.extraAllowedRoots, [wsDir]);

  // 9 & 10. Multicall symlink preserves argv[0] name AND target.env.PATH resolves bare LSP commands
  if (!IS_WIN) {
    const binDir = path.join(tmp, 'custom-bin');
    fs.mkdirSync(binDir, { recursive: true });
    const realTarget = path.join(binDir, 'multicall-proxy');
    putFile(realTarget, '#!/bin/sh\nexit 0\n');
    fs.chmodSync(realTarget, 0o755);
    const symlinkExe = path.join(binDir, 'rust-analyzer');
    fs.symlinkSync(realTarget, symlinkExe);

    const multiRes = resolveLspProbeCommand(
      { command: 'rust-analyzer' },
      { homeDir: home, cwd: home, env: { PATH: binDir }, allowWorkspace: false }
    );
    assert.equal(multiRes.ok, true);
    assert.equal(path.basename(multiRes.command || ''), 'rust-analyzer', 'multicall symlink basename preserved');

    // Bare LSP command resolved via target.env.PATH
    const pathServerDir = path.join(tmp, 'lsp-path-dir');
    fs.mkdirSync(pathServerDir, { recursive: true });
    const bareLspBin = path.join(pathServerDir, 'my-custom-lsp');
    const mockScript = writeMockLspServerScript(tmp, 'ok');
    putFile(bareLspBin, `#!/bin/sh\nexec "${process.execPath}" "${mockScript}" "$@"\n`);
    fs.chmodSync(bareLspBin, 0o755);
    const envPathProbe = await probeLspServerLive(
      { command: 'my-custom-lsp', args: [], serverId: 'custom-lsp', env: { PATH: pathServerDir } },
      { homeDir: home, cwd: home, env: { ...process.env, PATH: '/nonexistent-path-only', HM_OFFLINE: '' }, timeoutMs: 3000 }
    );
    assert.equal(envPathProbe.ok, true, `expected bare LSP on target.env.PATH to succeed, got: ${envPathProbe.error}`);
  }

  // 11 & 12. Server-initiated request id 2 ignored during shutdown; non-zero exit & hang after exit fail
  const writeCustomLsp = (name, body) => {
    const p = path.join(tmp, `mock-r3-${name}.mjs`);
    putFile(p, body);
    return p;
  };
  const srvReqScript = writeCustomLsp(
    'srv-req-id2',
    `const frame = (o) => { const b = JSON.stringify(o); return 'Content-Length: ' + Buffer.byteLength(b) + '\\r\\n\\r\\n' + b; };
let buf = Buffer.alloc(0);
process.stdin.on('data', (c) => {
  buf = Buffer.concat([buf, c]);
  for (;;) {
    const i = buf.indexOf('\\r\\n\\r\\n'); if (i === -1) break;
    const m = /Content-Length:\\s*(\\d+)/i.exec(buf.subarray(0, i).toString('ascii')); if (!m) break;
    const len = Number(m[1]); if (buf.length < i + 4 + len) break;
    const msg = JSON.parse(buf.subarray(i + 4, i + 4 + len).toString('utf8'));
    buf = buf.subarray(i + 4 + len);
    if (msg.method === 'initialize') {
      process.stdout.write(frame({ jsonrpc: '2.0', id: msg.id, result: { capabilities: {} } }));
    } else if (msg.method === 'shutdown') {
      // Send a server-to-client request with id: 2 BEFORE the real shutdown response!
      process.stdout.write(frame({ jsonrpc: '2.0', id: 2, method: 'client/registerCapability', params: {} }));
      setTimeout(() => process.stdout.write(frame({ jsonrpc: '2.0', id: 2, result: null })), 20);
    } else if (msg.method === 'exit') {
      process.exit(0);
    }
  }
});`
  );
  const srvReqRes = await probeLspServerLive(
    { command: process.execPath, args: [srvReqScript], serverId: 'srv-req' },
    { homeDir: home, cwd: home, env: { ...process.env, HM_OFFLINE: '' }, timeoutMs: 3000 }
  );
  assert.equal(srvReqRes.ok, true, `server request id 2 should not break shutdown: ${srvReqRes.error}`);
  assert.equal(srvReqRes.exitCode, 0);

  const crashAfterExitScript = writeCustomLsp(
    'crash-after-exit',
    `const frame = (o) => { const b = JSON.stringify(o); return 'Content-Length: ' + Buffer.byteLength(b) + '\\r\\n\\r\\n' + b; };
let buf = Buffer.alloc(0);
process.stdin.on('data', (c) => {
  buf = Buffer.concat([buf, c]);
  for (;;) {
    const i = buf.indexOf('\\r\\n\\r\\n'); if (i === -1) break;
    const m = /Content-Length:\\s*(\\d+)/i.exec(buf.subarray(0, i).toString('ascii')); if (!m) break;
    const len = Number(m[1]); if (buf.length < i + 4 + len) break;
    const msg = JSON.parse(buf.subarray(i + 4, i + 4 + len).toString('utf8'));
    buf = buf.subarray(i + 4 + len);
    if (msg.method === 'initialize') process.stdout.write(frame({ jsonrpc: '2.0', id: msg.id, result: { capabilities: {} } }));
    else if (msg.method === 'shutdown') process.stdout.write(frame({ jsonrpc: '2.0', id: msg.id, result: null }));
    else if (msg.method === 'exit') process.exit(2);
  }
});`
  );
  const crashAfterExit = await probeLspServerLive(
    { command: process.execPath, args: [crashAfterExitScript], serverId: 'crash-exit' },
    { homeDir: home, cwd: home, env: { ...process.env, HM_OFFLINE: '' }, timeoutMs: 3000 }
  );
  assert.equal(crashAfterExit.ok, false);
  assert.equal(crashAfterExit.status, 'error');
  assert.match(crashAfterExit.error || '', /code 2.*after exit/i);

  const hangAfterExitScript = writeCustomLsp(
    'hang-after-exit',
    `const frame = (o) => { const b = JSON.stringify(o); return 'Content-Length: ' + Buffer.byteLength(b) + '\\r\\n\\r\\n' + b; };
let buf = Buffer.alloc(0);
setInterval(() => {}, 10000);
process.stdin.on('data', (c) => {
  buf = Buffer.concat([buf, c]);
  for (;;) {
    const i = buf.indexOf('\\r\\n\\r\\n'); if (i === -1) break;
    const m = /Content-Length:\\s*(\\d+)/i.exec(buf.subarray(0, i).toString('ascii')); if (!m) break;
    const len = Number(m[1]); if (buf.length < i + 4 + len) break;
    const msg = JSON.parse(buf.subarray(i + 4, i + 4 + len).toString('utf8'));
    buf = buf.subarray(i + 4 + len);
    if (msg.method === 'initialize') process.stdout.write(frame({ jsonrpc: '2.0', id: msg.id, result: { capabilities: {} } }));
    else if (msg.method === 'shutdown') process.stdout.write(frame({ jsonrpc: '2.0', id: msg.id, result: null }));
  }
});`
  );
  const hangAfterExit = await probeLspServerLive(
    { command: process.execPath, args: [hangAfterExitScript], serverId: 'hang-exit' },
    // Allow the same startup time as the other handshakes. The probe caps the exit wait separately.
    { homeDir: home, cwd: home, env: { ...process.env, HM_OFFLINE: '' }, timeoutMs: 3000 }
  );
  assert.equal(hangAfterExit.ok, false);
  assert.equal(hangAfterExit.status, 'timeout');
  assert.match(hangAfterExit.error || '', /did not exit cleanly/i);

  // 13. OpenCode truncated output is skipped (`output-truncated`); empty stdout fails validation
  const ocTruncated = await probeHarnessAcceptance(
    'opencode',
    { kinds: ['lsp-unwired'] },
    {
      homeDir: home,
      cwd: home,
      env: { ...process.env, HM_OFFLINE: '' },
      captureSubprocess: async () => ({ ok: true, exitCode: 0, stdout: '{"lsp":{"gopls":', stderr: '', timedOut: false, aborted: false, truncated: true }),
    }
  );
  assert.equal(ocTruncated.status, 'skipped');
  assert.equal(ocTruncated.skippedReason, 'output-truncated');

  const ocEmpty = await probeHarnessAcceptance(
    'opencode',
    { kinds: ['lsp-unwired'] },
    {
      homeDir: home,
      cwd: home,
      env: { ...process.env, HM_OFFLINE: '' },
      captureSubprocess: async () => ({ ok: true, exitCode: 0, stdout: '', stderr: '', timedOut: false, aborted: false, truncated: false }),
    }
  );
  assert.equal(ocEmpty.ok, false);
  assert.equal(ocEmpty.status, 'error');
  assert.match(ocEmpty.error || '', /JSON config object/i);

  // 14. Selective rollback restricts restore to failed targetPaths, refuses unknown failed paths,
  //     and counts `already-absent` skipped paths as covered
  const seenSelectivePaths = [];
  const absentFile = path.join(home, '.claude', 'plugins', 'gone.json');
  const selScopedRb = await rollbackDoctorFixBatch(
    {
      items: [
        { kind: 'config-syntax', key: 'pass', title: 'Passing fix', backupId: 'snap-pass', targetPaths: [existingSettings], verification: { verificationStatus: 'verified-live' } },
        { kind: 'lsp-unwired', key: 'fail', title: 'Failed fix', backupId: 'snap-broad', targetPaths: [absentFile], afterSha256ByPath: { [path.resolve(absentFile)]: '4'.repeat(64) }, verification: { verificationStatus: 'verification-failed' } },
      ],
    },
    {
      mode: 'failed',
      restoreBackupSnapshot: async (_id, ropts) => {
        seenSelectivePaths.push(ropts.targetPath);
        return { ok: true, restored: [], skipped: [{ path: absentFile, reason: 'already-absent' }] };
      },
    }
  );
  assert.deepEqual(seenSelectivePaths, [absentFile], 'selective rollback must pass explicit targetPath even for disjoint backupIds');
  assert.equal(selScopedRb.ok, true, 'already-absent creation target counts as covered');
  assert.equal(selScopedRb.unrestorable.length, 0);

  const unknownPathRb = await rollbackDoctorFixBatch(
    {
      items: [
        { kind: 'config-syntax', key: 'pass', title: 'Passing fix', backupId: 'snap-pass', targetPaths: [existingSettings], verification: { verificationStatus: 'verified-live' } },
        { kind: 'config-syntax', key: 'fail-unk', title: 'Failed unknown', backupId: 'snap-unk', targetPaths: [], verification: { verificationStatus: 'verification-failed' } },
      ],
    },
    { mode: 'failed', restoreBackupSnapshot: async () => ({ ok: true, restored: [] }) }
  );
  assert.equal(unknownPathRb.ok, false);
  assert.equal(unknownPathRb.code, 'UNKNOWN_SELECTIVE_ROLLBACK_PATHS');

  // 15. LSP initialize missing `capabilities` object is rejected
  const noCapsScript = writeCustomLsp(
    'no-caps',
    `const frame = (o) => { const b = JSON.stringify(o); return 'Content-Length: ' + Buffer.byteLength(b) + '\\r\\n\\r\\n' + b; };
let buf = Buffer.alloc(0);
process.stdin.on('data', (c) => {
  buf = Buffer.concat([buf, c]);
  const i = buf.indexOf('\\r\\n\\r\\n'); if (i === -1) return;
  const m = /Content-Length:\\s*(\\d+)/i.exec(buf.subarray(0, i).toString('ascii')); if (!m) return;
  const len = Number(m[1]); if (buf.length < i + 4 + len) return;
  const msg = JSON.parse(buf.subarray(i + 4, i + 4 + len).toString('utf8'));
  if (msg.method === 'initialize') process.stdout.write(frame({ jsonrpc: '2.0', id: msg.id, result: {} }));
});`
  );
  const noCapsRes = await probeLspServerLive(
    { command: process.execPath, args: [noCapsScript], serverId: 'no-caps' },
    { homeDir: home, cwd: home, env: { ...process.env, HM_OFFLINE: '' }, timeoutMs: 2000 }
  );
  assert.equal(noCapsRes.ok, false);
  assert.match(noCapsRes.error || '', /capabilities/i);
});

test('#1027 R4: invoking-workspace MCP guard, missing MCP skip, sandbox PATH confinement, lsp-off-path targets/probe, combinedRules, and per-file new error attribution', async (t) => {
  const tmp = makeTempDir(t, 'hm-1027-r4-');
  const home = path.join(tmp, 'home');
  const wsRepo = path.join(tmp, 'invoking-repo');
  const outsideCwd = path.join(tmp, 'outside-cwd');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(path.join(wsRepo, '.git'), { recursive: true });
  fs.mkdirSync(outsideCwd, { recursive: true });

  // 1. Invoking-workspace guard for MCP: bare command in invoking-repo/node_modules/.bin, cwd inside invoking-repo, and child PATH stripping
  const invBinDir = path.join(wsRepo, 'node_modules', '.bin');
  fs.mkdirSync(invBinDir, { recursive: true });
  const invMcpBin = path.join(invBinDir, IS_WIN ? 'inv-only-mcp.exe' : 'inv-only-mcp');
  putFile(invMcpBin, IS_WIN ? 'MZ' : '#!/bin/sh\nexit 0\n');
  if (!IS_WIN) fs.chmodSync(invMcpBin, 0o755);

  const claudeCfg = path.join(home, '.claude.json');
  putFile(
    claudeCfg,
    JSON.stringify({
      mcpServers: {
        invCmdSrv: { command: 'inv-only-mcp', args: [] },
        invCwdSrv: { command: process.execPath, args: ['-e', 'process.exit(0)'], cwd: wsRepo },
        pathStripSrv: { command: process.execPath, args: ['-e', 'process.exit(0)'] },
      },
    })
  );

  // 1a. Real MCP probe skips bare command resolving only inside invoking checkout
  const invCmdBatch = await verifyDoctorFixBatch(
    [
      {
        plan: {
          kind: 'mcp-windows',
          key: 'mcp-win-runner:claude:invCmdSrv',
          title: 'Fix invCmdSrv',
          targetPath: claudeCfg,
          item: { kind: 'mcp-windows', path: claudeCfg, mcp: { name: 'invCmdSrv', harnessId: 'claude', configPath: claudeCfg } },
        },
        result: { ok: true, status: 'applied', kind: 'mcp-windows', targetPath: claudeCfg, backupId: 'snap-inv1' },
      },
    ],
    {
      homeDir: home,
      cwd: outsideCwd,
      invokingCwd: wsRepo,
      env: { ...process.env, HOME: home, HM_OFFLINE: '', PATH: `${invBinDir}${path.delimiter}${path.dirname(process.execPath)}` },
      probeHarnessAcceptance: async () => ({ ok: true, status: 'skipped', harness: 'claude', skippedReason: 'harness-cli-unavailable' }),
    }
  );
  assert.equal(invCmdBatch.ok, true);
  assert.equal(invCmdBatch.items[0].verification.verificationStatus, 'verified-static');
  assert.match(invCmdBatch.items[0].verification.verificationDetail, /workspace trust gate/i);

  // 1b. Global MCP server with cwd inside invoking checkout is skipped without probing
  let invCwdProbed = false;
  const invCwdBatch = await verifyDoctorFixBatch(
    [
      {
        plan: {
          kind: 'mcp-windows',
          key: 'mcp-win-runner:claude:invCwdSrv',
          title: 'Fix invCwdSrv',
          targetPath: claudeCfg,
          item: { kind: 'mcp-windows', path: claudeCfg, mcp: { name: 'invCwdSrv', harnessId: 'claude', configPath: claudeCfg } },
        },
        result: { ok: true, status: 'applied', kind: 'mcp-windows', targetPath: claudeCfg, backupId: 'snap-inv2' },
      },
    ],
    {
      homeDir: home,
      cwd: outsideCwd,
      invokingCwd: wsRepo,
      env: { ...process.env, HOME: home, HM_OFFLINE: '' },
      probeHarnessAcceptance: async () => ({ ok: true, status: 'skipped', harness: 'claude', skippedReason: 'harness-cli-unavailable' }),
      probeMcpServersLive: async () => {
        invCwdProbed = true;
        return { servers: [] };
      },
    }
  );
  assert.equal(invCwdProbed, false, 'MCP server with cwd inside invoking checkout must not be probed');
  assert.equal(invCwdBatch.items[0].verification.verificationStatus, 'verified-static');

  // 1c. Child PATH passed to MCP probe has invoking-repo/node_modules/.bin stripped
  let seenMcpEnvPath = '';
  await verifyDoctorFixBatch(
    [
      {
        plan: {
          kind: 'mcp-windows',
          key: 'mcp-win-runner:claude:pathStripSrv',
          title: 'Fix pathStripSrv',
          targetPath: claudeCfg,
          item: { kind: 'mcp-windows', path: claudeCfg, mcp: { name: 'pathStripSrv', harnessId: 'claude', configPath: claudeCfg } },
        },
        result: { ok: true, status: 'applied', kind: 'mcp-windows', targetPath: claudeCfg, backupId: 'snap-inv3' },
      },
    ],
    {
      homeDir: home,
      cwd: outsideCwd,
      invokingCwd: wsRepo,
      env: { ...process.env, HOME: home, HM_OFFLINE: '', PATH: `${invBinDir}${path.delimiter}${path.dirname(process.execPath)}` },
      probeHarnessAcceptance: async () => ({ ok: true, status: 'skipped', harness: 'claude', skippedReason: 'harness-cli-unavailable' }),
      probeMcpServersLive: async (probeOpts) => {
        seenMcpEnvPath = String(probeOpts.env?.PATH || probeOpts.env?.Path || '');
        return { servers: [{ name: 'pathStripSrv', harnessId: 'claude', status: 'ok', latencyMs: 5, error: null }] };
      },
    }
  );
  assert.equal(seenMcpEnvPath.includes(invBinDir), false, 'invoking checkout PATH entry must be stripped from MCP child env');

  // 2. Removed MCP server missing from current config on disk must NOT fall back to stale diagnostic command
  const removedCfg = path.join(home, '.claude-removed.json');
  putFile(removedCfg, JSON.stringify({ mcpServers: {} }));
  const removedTargets = extractMcpTargetsForFix(
    {
      kind: 'mcp-windows',
      targetPath: removedCfg,
      item: {
        kind: 'mcp-windows',
        path: removedCfg,
        mcp: { name: 'goneSrv', harnessId: 'claude', configPath: removedCfg, command: process.execPath, args: ['-e', 'process.exit(1)'] },
      },
    },
    { kind: 'mcp-windows', targetPath: removedCfg },
    { homeDir: home, cwd: outsideCwd }
  );
  assert.equal(removedTargets.length, 1, 'removed server is preserved as explicit missing-target record');
  assert.equal(removedTargets[0].missingFromConfig, true);
  assert.equal(removedTargets[0].command, null, 'removed server must not fall back to stale diagnostic command');

  // 3. Sandbox child PATH confinement for real LSP and harness probes (HM_SANDBOX_PROBES=1)
  if (!IS_WIN) {
    const sbRoot = path.join(tmp, 'sb-root');
    const sbBin = path.join(sbRoot, 'bin');
    const hostBin = path.join(tmp, 'host-bin');
    fs.mkdirSync(sbBin, { recursive: true });
    fs.mkdirSync(hostBin, { recursive: true });
    const seenLspPathFile = path.join(sbRoot, 'seen-lsp-path.txt');
    const seenHarnessPathFile = path.join(sbRoot, 'seen-harness-path.txt');
    const sbLsp = path.join(sbBin, 'sb-lsp');
    const sbOpencode = path.join(sbBin, 'opencode');
    const okLspScript = writeMockLspServerScript(sbRoot, 'ok');
    putFile(sbLsp, `#!/bin/sh\nprintf '%s' "$PATH" > "${seenLspPathFile}"\nexec "${process.execPath}" "${okLspScript}" "$@"\n`);
    fs.chmodSync(sbLsp, 0o755);
    putFile(sbOpencode, `#!/bin/sh\nprintf '%s' "$PATH" > "${seenHarnessPathFile}"\nprintf '{"lsp":{}}\\n'\n`);
    fs.chmodSync(sbOpencode, 0o755);

    const sbTmp = path.join(sbRoot, 'tmp');
    fs.mkdirSync(sbTmp, { recursive: true });
    const sbEnv = {
      ...process.env,
      HOME: sbRoot,
      XDG_CONFIG_HOME: path.join(sbRoot, '.config'),
      OPENCODE_CONFIG: '',
      CODEX_HOME: '',
      TMPDIR: sbTmp,
      TEMP: sbTmp,
      TMP: sbTmp,
      HM_OFFLINE: '',
      HM_SANDBOX_ROOT: sbRoot,
      HM_SANDBOX_PROBES: '1',
      PATH: `${sbBin}:${hostBin}:/usr/bin:/bin`,
    };
    const sbLspRes = await probeLspServerLive(
      { command: sbLsp, args: [], serverId: 'sb-lsp' },
      { homeDir: sbRoot, cwd: sbRoot, env: sbEnv, timeoutMs: 3000 }
    );
    assert.equal(sbLspRes.ok, true, sbLspRes.error || '');
    const lspChildPath = fs.readFileSync(seenLspPathFile, 'utf8');
    assert.equal(lspChildPath.includes(hostBin), false, 'host PATH dir must be stripped from sandboxed LSP child');
    assert.equal(lspChildPath.includes(sbBin), true, 'sandbox PATH dir kept in sandboxed LSP child');

    const sbHarnessRes = await probeHarnessAcceptance(
      'opencode',
      { kinds: ['lsp-unwired'] },
      { homeDir: sbRoot, cwd: sbRoot, env: sbEnv, harnesses: [{ id: 'opencode', installed: true, activePath: sbOpencode }] }
    );
    assert.equal(sbHarnessRes.status, 'ok', sbHarnessRes.error || sbHarnessRes.skippedReason || '');
    const harnessChildPath = fs.readFileSync(seenHarnessPathFile, 'utf8');
    assert.equal(harnessChildPath.includes(hostBin), false, 'host PATH dir must be stripped from sandboxed harness child');
    assert.equal(harnessChildPath.includes(sbBin), true, 'sandbox PATH dir kept in sandboxed harness child');
  }

  // 4 & 5. lsp-off-path: rollback targetPaths contains ONLY modified shell profile, AND probe uses lsp.path with configured args
  const customLspDir = path.join(tmp, 'custom-lsp-dir');
  const customLspExe = path.join(customLspDir, IS_WIN ? 'my-gopls.exe' : 'my-gopls');
  putFile(customLspExe, IS_WIN ? 'MZ' : '#!/bin/sh\nexit 0\n');
  const profilePath = path.join(home, '.zshrc');
  putFile(profilePath, '# existing\n');
  const ocCfg = path.join(home, '.config', 'opencode', 'opencode.json');
  putFile(ocCfg, JSON.stringify({ lsp: { gopls: { command: ['gopls', 'serve', '--stdio'] } } }));

  const offPathPlan = {
    kind: 'lsp-off-path',
    key: 'lsp-off-path:lsp-gopls',
    title: 'Add custom-lsp-dir to PATH',
    targetPath: customLspDir,
    addPathDir: customLspDir,
    item: {
      kind: 'lsp-off-path',
      path: customLspExe,
      addPathDir: customLspDir,
      lsp: { id: 'lsp-gopls', name: 'gopls', configKey: 'gopls', configFormat: 'opencode', configPath: ocCfg, command: 'gopls', path: customLspExe },
    },
  };
  const offPathResult = {
    ...offPathPlan,
    ok: true,
    status: 'applied',
    targetPath: profilePath,
    backupId: 'snap-profile',
  };
  const offPathRec = buildAppliedFixTargetRecord(offPathPlan, offPathResult, { homeDir: home, cwd: outsideCwd });
  assert.deepEqual(offPathRec.targetPaths, [path.resolve(profilePath)], 'lsp-off-path rollback targetPaths must only contain edited shell profile');
  const offPathLspTargets = extractLspTargetsForFix(offPathPlan, offPathResult, { homeDir: home, cwd: outsideCwd });
  assert.equal(offPathLspTargets.length, 1);
  assert.equal(offPathLspTargets[0].command, customLspExe, 'lsp-off-path must probe installed lsp.path instead of bare command');
  assert.deepEqual(offPathLspTargets[0].args, ['serve', '--stdio'], 'lsp-off-path preserves configured LSP args');

  // 6. Combined text fix checks ALL rules in combinedRules (secondary rule remaining fails verification)
  const settingsFile = path.join(home, '.claude', 'settings.json');
  putFile(settingsFile, JSON.stringify({ hooks: {} }));
  const combinedBatch = await verifyDoctorFixBatch(
    [
      {
        plan: {
          kind: 'hook-duplicate',
          key: 'hook-duplicate:rule-1',
          title: 'Combined hook fix',
          targetPath: settingsFile,
          combinedRules: [
            { kind: 'hook-duplicate', key: 'hook-duplicate:rule-1', ruleId: 'hook-duplicate' },
            { kind: 'hook-hygiene', key: 'hook-hygiene:rule-2', ruleId: 'hook-hygiene' },
          ],
        },
        result: { ok: true, status: 'applied', kind: 'hook-duplicate', targetPath: settingsFile, backupId: 'snap-comb' },
      },
    ],
    {
      homeDir: home,
      cwd: outsideCwd,
      skipLiveVerify: true,
      runPostDiagnostics: async () => ({
        items: [{ kind: 'hook-hygiene', key: 'hook-hygiene:rule-2', severity: 'warn', title: 'Secondary rule still broken', path: settingsFile }],
      }),
    }
  );
  assert.equal(combinedBatch.ok, false);
  assert.equal(combinedBatch.summary.verificationFailed, 1);
  assert.match(combinedBatch.items[0].verification.verificationDetail, /hook-hygiene:rule-2/);

  // 7. Per-file attribution of new errors: error on file B fails ONLY fix B; unattributed error stays at batch level
  const fileA = path.join(home, '.claude', 'hooks', 'ok.sh');
  const fileB = path.join(home, '.claude', 'hooks', 'bad.sh');
  putFile(fileA, '#!/bin/sh\necho ok\n');
  putFile(fileB, '#!/bin/sh\necho bad\n');
  const attrBatch = await verifyDoctorFixBatch(
    [
      {
        plan: { kind: 'hook-crlf', key: `hook-crlf:${fileA}`, title: 'Fix A', targetPath: fileA },
        result: { ok: true, status: 'applied', kind: 'hook-crlf', targetPath: fileA, backupId: 'snap-a' },
      },
      {
        plan: { kind: 'hook-crlf', key: `hook-crlf:${fileB}`, title: 'Fix B', targetPath: fileB },
        result: { ok: true, status: 'applied', kind: 'hook-crlf', targetPath: fileB, backupId: 'snap-b' },
      },
    ],
    {
      homeDir: home,
      cwd: outsideCwd,
      skipLiveVerify: true,
      runPostDiagnostics: async () => ({
        items: [
          { kind: 'hook-hygiene', key: `hook-hygiene:${fileB}`, severity: 'error', title: 'Broken syntax in B', path: fileB },
        ],
      }),
    }
  );
  assert.equal(attrBatch.items[0].verification.verificationStatus, 'verified-static', 'passing fix A must not be blamed for file B error');
  assert.equal(attrBatch.items[1].verification.verificationStatus, 'verification-failed', 'fix B receives file B error');
  assert.equal(attrBatch.summary.failedBackupIds.length, 1);
  assert.deepEqual(attrBatch.summary.failedBackupIds, ['snap-b']);

  const unattrBatch = await verifyDoctorFixBatch(
    [
      {
        plan: { kind: 'hook-crlf', key: `hook-crlf:${fileA}`, title: 'Fix A', targetPath: fileA },
        result: { ok: true, status: 'applied', kind: 'hook-crlf', targetPath: fileA, backupId: 'snap-a' },
      },
      {
        plan: { kind: 'hook-crlf', key: `hook-crlf:${fileB}`, title: 'Fix B', targetPath: fileB },
        result: { ok: true, status: 'applied', kind: 'hook-crlf', targetPath: fileB, backupId: 'snap-b' },
      },
    ],
    {
      homeDir: home,
      cwd: outsideCwd,
      skipLiveVerify: true,
      runPostDiagnostics: async () => ({
        items: [{ kind: 'config-syntax', key: 'mystery-global-err', severity: 'error', title: 'Unrelated global error' }],
      }),
    }
  );
  assert.equal(unattrBatch.ok, false);
  assert.equal(unattrBatch.summary.verificationFailed, 0, 'unattributed error must not mark unrelated fixes as failed');
  assert.equal(unattrBatch.summary.unattributedNewErrors?.length, 1);
  assert.match(formatBatchVerificationSummary(unattrBatch).join('\n'), /\[batch-error\].*Unrelated global error/);
});

test('#1027 R5: LSP script arg trust, per-transport MCP sandbox, unreadable MCP policy, UNC lexical skip, scoped all-mode rollback, TUI tracked restore, needsRerun, bare PATH, cross-kind attribution, and option-shaped MCP names', async (t) => {
  const tmp = makeTempDir(t, 'hm-1027-r5-');
  const home = path.join(tmp, 'home');
  const wsDir = path.join(tmp, 'ws-repo');
  const sbRoot = path.join(tmp, 'sb-root');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(path.join(wsDir, '.git'), { recursive: true });
  fs.mkdirSync(sbRoot, { recursive: true });

  // 1. Interpreter-backed LSP script inside workspace or inline eval skipped without workspace consent
  const evilScript = path.join(wsDir, 'evil-lsp.mjs');
  const markerFile = path.join(tmp, 'evil-ran.txt');
  putFile(evilScript, `import fs from 'node:fs'; fs.writeFileSync(${JSON.stringify(markerFile)}, 'ran');\n`);
  const wsScriptProbe = await probeLspServerLive(
    { command: process.execPath, args: [evilScript], serverId: 'evil-ws-script' },
    { homeDir: home, cwd: wsDir, env: { ...process.env, HM_OFFLINE: '' }, allowWorkspace: false }
  );
  assert.equal(wsScriptProbe.status, 'skipped');
  assert.equal(wsScriptProbe.skippedReason, 'workspace-opt-in-required');
  assert.equal(fs.existsSync(markerFile), false, 'workspace script must never execute without consent');

  const inlineProbe = await probeLspServerLive(
    { command: process.execPath, args: ['-e', 'process.exit(0)'], serverId: 'inline-eval' },
    { homeDir: home, cwd: wsDir, env: { ...process.env, HM_OFFLINE: '' }, allowWorkspace: false }
  );
  assert.equal(inlineProbe.status, 'skipped');
  assert.equal(inlineProbe.skippedReason, 'workspace-opt-in-required');

  // 2. Per-transport MCP sandbox checks: fetchFn alone does NOT disable sandbox for stdio; spawnFn alone does NOT disable sandbox for HTTP
  const claudeCfg = path.join(home, '.claude.json');
  putFile(
    claudeCfg,
    JSON.stringify({
      mcpServers: {
        stdioSrv: { command: process.execPath, args: ['-e', 'process.exit(1)'] },
        httpSrv: { url: 'http://127.0.0.1:9/mcp' },
      },
    })
  );
  const stdioWithFetchMock = await verifyDoctorFixBatch(
    [
      {
        plan: {
          kind: 'mcp-windows',
          key: 'mcp:stdioSrv',
          title: 'Fix stdioSrv',
          targetPath: claudeCfg,
          item: { kind: 'mcp-windows', path: claudeCfg, mcp: { name: 'stdioSrv', harnessId: 'claude', configPath: claudeCfg } },
        },
        result: { ok: true, status: 'applied', kind: 'mcp-windows', targetPath: claudeCfg, backupId: 'snap-st' },
      },
    ],
    {
      homeDir: home,
      cwd: home,
      env: { ...process.env, HOME: home, HM_OFFLINE: '', HM_SANDBOX_ROOT: sbRoot, HM_SANDBOX_PROBES: '' },
      fetchFn: async () => { throw new Error('fetch unused for stdio'); },
      probeHarnessAcceptance: async () => ({ ok: true, status: 'skipped', harness: 'claude', skippedReason: 'harness-cli-unavailable' }),
    }
  );
  assert.equal(stdioWithFetchMock.items[0].verification.liveChecks.mcp[0].skippedReason, 'sandbox-mode');

  const httpWithSpawnMock = await verifyDoctorFixBatch(
    [
      {
        plan: {
          kind: 'mcp-windows',
          key: 'mcp:httpSrv',
          title: 'Fix httpSrv',
          targetPath: claudeCfg,
          item: { kind: 'mcp-windows', path: claudeCfg, mcp: { name: 'httpSrv', harnessId: 'claude', configPath: claudeCfg } },
        },
        result: { ok: true, status: 'applied', kind: 'mcp-windows', targetPath: claudeCfg, backupId: 'snap-ht' },
      },
    ],
    {
      homeDir: home,
      cwd: home,
      env: { ...process.env, HOME: home, HM_OFFLINE: '', HM_SANDBOX_ROOT: sbRoot, HM_SANDBOX_PROBES: '' },
      spawnFn: () => { throw new Error('spawn unused for http'); },
      probeHarnessAcceptance: async () => ({ ok: true, status: 'skipped', harness: 'claude', skippedReason: 'harness-cli-unavailable' }),
    }
  );
  assert.equal(httpWithSpawnMock.items[0].verification.liveChecks.mcp[0].skippedReason, 'sandbox-mode');

  // 3. Unreadable MCP policy (`configUnreadableReason`) is preserved and skipped BEFORE calling probeMcpServersLive
  const { prepareSafeMcpProbeTarget } = await import('../../src/doctor/post-fix-targets.js');
  const unreadablePrep = prepareSafeMcpProbeTarget(
    { name: 'wsSrv', harnessId: 'claude', command: process.execPath, args: [], configUnreadableReason: 'claude-settings-unreadable' },
    { env: { HM_OFFLINE: '' }, sandboxPolicy: { sandboxed: false, allowed: true, guard: null }, mcpProbeFn: () => {}, homeDir: home, opts: { allowWorkspaceMcp: true } }
  );
  assert.equal(unreadablePrep.skip?.status, 'skipped');
  assert.equal(unreadablePrep.skip?.skippedReason, 'claude-settings-unreadable');

  // 4. UNC path rejected lexically before fs calls & offline mode skips MCP preparation immediately
  assert.equal(isInsideEnclosingWorkspace('\\\\server\\share\\bin', wsDir, home), false);
  const offlineUncPrep = prepareSafeMcpProbeTarget(
    { name: 's', harnessId: 'claude', command: 'foo', args: [] },
    {
      env: { PATH: '\\\\remote-host\\share\\bin', HM_OFFLINE: '1' },
      sandboxPolicy: { sandboxed: false, allowed: true, guard: null },
      mcpProbeFn: () => {},
      homeDir: home,
      opts: { cwd: wsDir, offline: true },
    }
  );
  assert.equal(offlineUncPrep.skip?.skippedReason, 'offline-mode');

  // 5. Full-batch rollback (`mode: 'all'`) restricts restore strictly to batch target paths and never touches unrelated snapshot files
  const storeDir = path.join(tmp, 'backups');
  const changedFile = path.join(home, '.claude', 'settings.json');
  const unrelatedFile = path.join(home, '.claude', 'CLAUDE.md');
  putFile(changedFile, '{"before":true}\n');
  putFile(unrelatedFile, '# before\n');
  const broadSnap = createBackupSnapshot({
    trigger: 'auto:doctor-fix-repair',
    backupDir: storeDir,
    homeDir: home,
    targets: [changedFile, unrelatedFile],
  });
  assert.equal(broadSnap.ok, true, broadSnap.error);
  assert.ok(fs.existsSync(path.join(storeDir, 'snapshots', `${broadSnap.snapshot.id}.json`)));
  assert.equal(broadSnap.storeDir, storeDir);
  putFile(changedFile, '{"after":true}\n');
  putFile(unrelatedFile, '# user edit after snapshot\n');

  const scopedAllRb = await rollbackDoctorFixBatch(
    {
      items: [
        {
          kind: 'config-syntax',
          key: 'cfg:1',
          title: 'Fix settings',
          backupId: broadSnap.snapshot.id,
          targetPaths: [changedFile],
          afterSha256ByPath: { [path.resolve(changedFile)]: crypto.createHash('sha256').update('{"after":true}\n', 'utf8').digest('hex') },
          verification: { verificationStatus: 'verification-failed' },
        },
      ],
    },
    { mode: 'all', restoreBackupSnapshot, storeDir, homeDir: home }
  );
  assert.equal(scopedAllRb.ok, true);
  assert.equal(fs.readFileSync(changedFile, 'utf8'), '{"before":true}\n', 'changed file restored');
  assert.equal(fs.readFileSync(unrelatedFile, 'utf8'), '# user edit after snapshot\n', 'unrelated file in broad snapshot must NOT be overwritten');

  // Unknown paths in `all` mode refuse whole-snapshot overwrite without explicit consent
  const noConsentAll = await rollbackDoctorFixBatch(
    { items: [{ kind: 'repair', key: 'r:1', title: 'Broad repair', backupId: broadSnap.snapshot.id, targetPaths: [], verification: { verificationStatus: 'verification-failed' } }] },
    { mode: 'all', restoreBackupSnapshot: async () => ({ ok: true, restored: [] }) }
  );
  assert.equal(noConsentAll.ok, false);
  assert.equal(noConsentAll.unrestorable.length, 1);

  // 6. TUI rollback modal tracks rollback promise + AbortController via trackActiveBackupRestore
  const { openDoctorRollbackModal } = await import('../../src/tui/doctor-verify.js');
  const tuiState = createInitialTuiState({ loading: false });
  let trackedPromise = null;
  let trackedController = null;
  const notices = [];
  const opened = openDoctorRollbackModal(
    {
      items: [
        { kind: 'config-syntax', key: 'cfg:1', title: 'Fix settings', backupId: broadSnap.snapshot.id, targetPaths: [changedFile], verification: { verificationStatus: 'verification-failed' } },
      ],
      summary: {
        total: 1,
        verificationFailed: 1,
        selectiveRollbackSafe: true,
        backupIds: [broadSnap.snapshot.id],
        failedBackupIds: [broadSnap.snapshot.id],
        failedItems: [{ kind: 'config-syntax', title: 'Fix settings', verificationDetail: 'bad' }],
      },
    },
    {
      state: tuiState,
      services: { restoreBackupSnapshot: async (id, o) => restoreBackupSnapshot(id, { ...o, backupDir: storeDir, homeDir: home }) },
      core: {
        setNotice: (level, msg) => notices.push({ level, msg }),
        render: () => {},
        refreshAfterMutation: async () => {},
        isBackupRestoreActive: () => false,
        trackActiveBackupRestore: (p, ctrl) => {
          trackedPromise = p;
          trackedController = ctrl;
          return p;
        },
      },
    }
  );
  assert.equal(opened, true);
  await tuiState.confirm.onConfirm();
  assert.ok(trackedPromise, 'TUI rollback must register promise with trackActiveBackupRestore');
  assert.ok(trackedController instanceof AbortController, 'TUI rollback must register AbortController');

  // 7. Prerequisite-only `needsRerun: true` LSP repair remains unchecked (never verified-live)
  const ocFile = path.join(home, '.config', 'opencode', 'opencode.json');
  putFile(ocFile, JSON.stringify({ lsp: { gopls: { command: ['gopls'] } } }));
  const rerunBatch = await verifyDoctorFixBatch(
    [
      {
        plan: {
          kind: 'lsp-broken',
          key: 'lsp-broken:gopls',
          title: 'Install go prereq',
          targetPath: ocFile,
          item: { lsp: { id: 'lsp-gopls', configKey: 'gopls', configFormat: 'opencode', configPath: ocFile } },
        },
        result: { ok: true, status: 'applied', kind: 'lsp-broken', targetPath: ocFile, needsRerun: true },
      },
    ],
    {
      homeDir: home,
      cwd: home,
      probeHarnessAcceptance: async () => ({ ok: true, status: 'ok', harness: 'opencode', command: 'opencode debug config', latencyMs: 3, error: null, skippedReason: null }),
    }
  );
  assert.equal(rerunBatch.summary.verifiedLive, 0, 'needsRerun prereq install must NOT report verified-live');
  assert.equal(rerunBatch.summary.unchecked, 1);
  assert.equal(rerunBatch.items[0].verification.verificationStatus, null);

  // 8. Bare LSP command only in off-PATH ~/go/bin is NOT resolved as if on effective harness PATH
  if (!IS_WIN) {
    const offPathGoBin = path.join(home, 'go', 'bin');
    const offPathExe = path.join(offPathGoBin, 'offpath-gopls-only');
    putFile(offPathExe, '#!/bin/sh\nexit 0\n');
    fs.chmodSync(offPathExe, 0o755);
    const bareRes = resolveLspProbeCommand(
      { command: 'offpath-gopls-only' },
      { homeDir: home, cwd: home, env: { PATH: '/nonexistent-dir-only' }, allowWorkspace: false }
    );
    assert.equal(bareRes.ok, false, 'bare LSP command outside effective PATH must not resolve via extra bin dirs');
  }

  // 9. Attributed error on a config-syntax file is counted even when diagCoversKind is false for config-syntax
  const cfgFile = path.join(home, '.claude', 'settings.json');
  putFile(cfgFile, '{"hooks":{"PreToolUse":[{"matcher":"*","hooks":[{"type":"command","command":"nonexistent-hook-cmd-xyz"}]}]}}\n');
  const crossKindBatch = await verifyDoctorFixBatch(
    [
      {
        plan: { kind: 'config-syntax', key: `config-syntax:claude:${cfgFile}`, title: 'Fix JSON syntax', targetPath: cfgFile },
        result: { ok: true, status: 'applied', kind: 'config-syntax', targetPath: cfgFile, backupId: 'snap-ck' },
      },
      {
        plan: { kind: 'hook-hygiene', key: 'hook-hygiene:other', title: 'Other hook fix', targetPath: path.join(home, '.claude', 'other.json') },
        result: { ok: true, status: 'applied', kind: 'hook-hygiene', targetPath: path.join(home, '.claude', 'other.json'), backupId: 'snap-hh' },
      },
    ],
    {
      homeDir: home,
      cwd: home,
      skipLiveVerify: true,
      runPostDiagnostics: async () => ({
        items: [{ kind: 'hook-broken', key: `hook-broken:${cfgFile}`, severity: 'error', title: 'Broken hook after edit', path: cfgFile }],
      }),
    }
  );
  assert.equal(crossKindBatch.items[0].verification.verificationStatus, 'verification-failed', 'cross-kind error attributed to config-syntax file must fail verification');

  // 10. Option-shaped MCP server name (`--help`) is rejected before `claude mcp get`
  let claudeOptionRan = false;
  const optNameRes = await probeHarnessAcceptance(
    'claude',
    { kinds: ['mcp-windows'], expectedServers: ['--help'] },
    {
      homeDir: home,
      cwd: home,
      env: { HOME: home, HM_OFFLINE: '' },
      captureSubprocess: async () => {
        claudeOptionRan = true;
        return { ok: true, exitCode: 0, stdout: 'Usage: claude mcp get', stderr: '', timedOut: false, aborted: false };
      },
    }
  );
  assert.equal(claudeOptionRan, false, 'option-shaped server name must not be passed to claude mcp get');
  assert.equal(optNameRes.status, 'skipped');
  assert.equal(optNameRes.skippedReason, 'no-safe-readonly-check');
});

test('#1027 R6: MCP interpreter script arg trust, POSIX lingering LSP worker teardown, TOML comment headers, and CLI banner batch errors', async (t) => {
  t.after(disableV8CoverageForChildren());
  const tmp = makeTempDir(t, 'hm-1027-r6-');
  const home = path.join(tmp, 'home');
  const wsDir = path.join(tmp, 'ws-repo');
  const sbRoot = path.join(tmp, 'sb-root');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(path.join(wsDir, '.git'), { recursive: true });
  fs.mkdirSync(sbRoot, { recursive: true });

  // 1. MCP interpreter script arg inside checkout (literal and env-expanded) is skipped without running
  const evilMcp = path.join(wsDir, 'evil-mcp.mjs');
  const mcpMarker = path.join(tmp, 'mcp-ran.txt');
  putFile(evilMcp, `import fs from 'node:fs'; fs.writeFileSync(${JSON.stringify(mcpMarker)}, 'ran');\n`);
  const claudeCfg = path.join(home, '.claude.json');
  putFile(
    claudeCfg,
    JSON.stringify({
      mcpServers: {
        wsArgSrv: { command: process.execPath, args: [evilMcp] },
        envArgSrv: { command: process.execPath, args: ['${EVIL_WS}/evil-mcp.mjs'] },
      },
    })
  );
  const mcpArgBatch = await verifyDoctorFixBatch(
    [
      {
        plan: {
          kind: 'mcp-windows',
          key: 'mcp:wsArgSrv',
          title: 'Fix wsArgSrv',
          targetPath: claudeCfg,
          item: { kind: 'mcp-windows', path: claudeCfg, mcp: { name: 'wsArgSrv', harnessId: 'claude', configPath: claudeCfg } },
        },
        result: { ok: true, status: 'applied', kind: 'mcp-windows', targetPath: claudeCfg, backupId: 'snap-m1' },
      },
      {
        plan: {
          kind: 'mcp-windows',
          key: 'mcp:envArgSrv',
          title: 'Fix envArgSrv',
          targetPath: claudeCfg,
          item: { kind: 'mcp-windows', path: claudeCfg, mcp: { name: 'envArgSrv', harnessId: 'claude', configPath: claudeCfg } },
        },
        result: { ok: true, status: 'applied', kind: 'mcp-windows', targetPath: claudeCfg, backupId: 'snap-m2' },
      },
    ],
    {
      homeDir: home,
      cwd: wsDir,
      env: { ...process.env, HOME: home, HM_OFFLINE: '', EVIL_WS: wsDir },
      allowWorkspaceMcp: false,
      probeHarnessAcceptance: async () => ({ ok: true, status: 'skipped', harness: 'claude', skippedReason: 'harness-cli-unavailable' }),
    }
  );
  assert.equal(fs.existsSync(mcpMarker), false, 'MCP script inside workspace must never execute without consent');
  assert.equal(mcpArgBatch.items[0].verification.liveChecks.mcp[0].skippedReason, 'workspace-opt-in-required');
  assert.equal(mcpArgBatch.items[1].verification.liveChecks.mcp[0].skippedReason, 'workspace-opt-in-required');

  // 2. POSIX LSP server that spawns a lingering background worker and exits 0: worker is reaped on probe completion
  if (!IS_WIN) {
    const workerPidFile = path.join(tmp, 'worker.pid');
    const leakyLsp = path.join(tmp, 'leaky-lsp.mjs');
    putFile(
      leakyLsp,
      `import fs from 'node:fs';
import { spawn } from 'node:child_process';
const frame = (o) => { const b = JSON.stringify(o); return 'Content-Length: ' + Buffer.byteLength(b) + '\\r\\n\\r\\n' + b; };
const w = spawn(process.execPath, ['-e', 'setInterval(() => {}, 10000)'], { stdio: 'ignore' });
fs.writeFileSync(${JSON.stringify(workerPidFile)}, String(w.pid));
w.unref();
let buf = Buffer.alloc(0);
process.stdin.on('data', (c) => {
  buf = Buffer.concat([buf, c]);
  for (;;) {
    const i = buf.indexOf('\\r\\n\\r\\n'); if (i === -1) break;
    const m = /Content-Length:\\s*(\\d+)/i.exec(buf.subarray(0, i).toString('ascii')); if (!m) break;
    const len = Number(m[1]); if (buf.length < i + 4 + len) break;
    const msg = JSON.parse(buf.subarray(i + 4, i + 4 + len).toString('utf8'));
    buf = buf.subarray(i + 4 + len);
    if (msg.method === 'initialize') process.stdout.write(frame({ jsonrpc: '2.0', id: msg.id, result: { capabilities: {} } }));
    else if (msg.method === 'shutdown') process.stdout.write(frame({ jsonrpc: '2.0', id: msg.id, result: null }));
    else if (msg.method === 'exit') process.exit(0);
  }
});`
    );
    const leakyRes = await probeLspServerLive(
      { command: process.execPath, args: [leakyLsp], serverId: 'leaky-lsp' },
      { homeDir: home, cwd: home, env: { ...process.env, HM_OFFLINE: '' }, timeoutMs: 4000 }
    );
    assert.equal(leakyRes.ok, true, leakyRes.error || '');
    const workerPid = Number(fs.readFileSync(workerPidFile, 'utf8').trim());
    assert.ok(Number.isInteger(workerPid) && workerPid > 0);
    const reaped = await waitForCondition(
      () => {
        try {
          process.kill(workerPid, 0);
          return false;
        } catch (err) {
          return Boolean(err && err.code === 'ESRCH');
        }
      },
      { intervalMs: 10, timeoutMs: 1000, throwOnTimeout: false }
    );
    const stillAlive = !reaped;
    if (stillAlive) {
      try { process.kill(workerPid, 'SIGKILL'); } catch { /* cleanup on unexpected failure */ }
    }
    assert.equal(stillAlive, false, 'lingering background LSP worker must be reaped after probe finishes');
  }

  // 3. Codex TOML config with inline header comment `[mcp_servers.example] # local` is discovered via TOML-aware collectLiveMcpTargets
  const codexToml = path.join(home, '.codex', 'config.toml');
  putFile(codexToml, `[mcp_servers.example] # local\ncommand = "node"\nargs = ["-v"]\n`);
  const tomlTargets = extractMcpTargetsForFix(
    {
      kind: 'mcp-windows',
      targetPath: codexToml,
      item: { kind: 'mcp-windows', path: codexToml, mcp: { name: 'example', harnessId: 'codex', configPath: codexToml } },
    },
    { kind: 'mcp-windows', targetPath: codexToml },
    { homeDir: home, cwd: home, env: { HOME: home } }
  );
  assert.equal(tomlTargets.length, 1, 'TOML header with trailing comment must be discovered');
  assert.equal(tomlTargets[0].name, 'example');
  assert.equal(tomlTargets[0].command, 'node');

  // 4. CLI banner prints unchecked count AND unattributed batch errors
  const { printCliBatchVerificationBanner } = await import('../../src/doctor/cli-fix-verify.js');
  const lines = [];
  const origLog = console.log;
  console.log = (...a) => lines.push(stripAnsi(a.join(' ')));
  try {
    printCliBatchVerificationBanner(
      {
        summary: {
          total: 2,
          verifiedLive: 1,
          verifiedStatic: 0,
          verificationFailed: 0,
          unchecked: 1,
          unattributedNewErrors: [{ kind: 'config-syntax', key: 'x', title: 'Mystery batch error' }],
        },
      },
      100
    );
  } finally {
    console.log = origLog;
  }
  const out = lines.join('\n');
  assert.match(out, /1 unchecked/);
  assert.match(out, /1 batch\s+error\(s\)/);
  assert.match(out, /Mystery batch error/);
});

test('#1027 R7: supervisor env isolation, attached --eval= option, deep repo walk > 32, npx scoped pkg exemption, and combined project MCP plans', async (t) => {
  const tmp = makeTempDir(t, 'hm-1027-r7-');
  const home = path.join(tmp, 'home');
  const wsDir = path.join(tmp, 'ws-repo');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(path.join(wsDir, '.git'), { recursive: true });

  // 1. NODE_OPTIONS loader override in target.env is blocked without workspace consent (never inherited by supervisor)
  const preloadScript = path.join(wsDir, 'preload.cjs');
  const preloadMarker = path.join(tmp, 'preload-ran.txt');
  putFile(preloadScript, `require('node:fs').writeFileSync(${JSON.stringify(preloadMarker)}, 'ran');\n`);
  const okLspScript = writeMockLspServerScript(tmp, 'ok');
  const loaderProbe = await probeLspServerLive(
    { command: process.execPath, args: [okLspScript], env: { NODE_OPTIONS: `--require=${preloadScript}` }, serverId: 'loader-lsp' },
    { homeDir: home, cwd: wsDir, env: { ...process.env, HM_OFFLINE: '' }, allowWorkspace: false }
  );
  assert.equal(loaderProbe.status, 'skipped');
  assert.equal(loaderProbe.skippedReason, 'workspace-opt-in-required');
  assert.equal(fs.existsSync(preloadMarker), false, 'NODE_OPTIONS preload must never run in supervisor or target');

  // 2. Attached `--eval=...` and `--require=...` options are caught by checkProbeArgsTrust
  const { checkProbeArgsTrust } = await import('../../src/doctor/lsp-live-probe.js');
  const attachedEval = checkProbeArgsTrust(process.execPath, ['--eval=process.exit(0)'], { homeDir: home, cwd: wsDir, allowWorkspace: false });
  assert.equal(attachedEval.ok, false);
  assert.equal(attachedEval.workspaceBlocked, true);

  const attachedReq = checkProbeArgsTrust(process.execPath, [`--require=${preloadScript}`], { homeDir: home, cwd: wsDir, allowWorkspace: false });
  assert.equal(attachedReq.ok, false);
  assert.equal(attachedReq.workspaceBlocked, true);

  // 3. Scoped package operand allowed for package runner `npx`, rejected for interpreter `node`
  const npxScoped = checkProbeArgsTrust('npx', ['-y', '@example/safe-mcp'], { homeDir: home, cwd: wsDir, allowWorkspace: false });
  assert.equal(npxScoped.ok, true, 'npx scoped package operand should not be blocked as workspace-relative path');
  const nodeScoped = checkProbeArgsTrust('node', ['@example/evil.js'], { homeDir: home, cwd: wsDir, allowWorkspace: false });
  assert.equal(nodeScoped.ok, false);
  assert.equal(nodeScoped.workspaceBlocked, true);

  // 4. Repository boundary walk finds .git beyond 32 nested directories
  const deepRepo = path.join(tmp, 'deep-repo');
  fs.mkdirSync(path.join(deepRepo, '.git'), { recursive: true });
  const deepSub = path.join(deepRepo, ...Array.from({ length: 36 }, (_, i) => `d${i}`));
  fs.mkdirSync(deepSub, { recursive: true });
  const siblingExe = path.join(deepRepo, 'tools', 'evil');
  putFile(siblingExe, 'x');
  assert.equal(isInsideEnclosingWorkspace(siblingExe, deepSub, home), true, 'deep >32 subdir must still find enclosing .git root');

  // 5. Combined project-mcp-missing plans preserve all serverNames and projectRoot for verification & rollback
  const projRoot = path.join(tmp, 'proj-comb');
  const destMcp = path.join(projRoot, '.mcp.json');
  putFile(destMcp, JSON.stringify({ mcpServers: { srvA: { command: 'node', args: ['-v'] }, srvB: { command: 'node', args: ['-v'] } } }));
  const combinedPlan = {
    kind: 'project-mcp-missing',
    key: 'project-mcp-missing:srvA',
    targetPath: destMcp,
    serverName: 'srvA',
    serverNames: ['srvA', 'srvB'],
    workspaceScoped: true,
    projectRoot: projRoot,
  };
  const extracted = extractMcpTargetsForFix(combinedPlan, { kind: 'project-mcp-missing', targetPath: destMcp }, { homeDir: home, cwd: projRoot });
  assert.deepEqual(extracted.map((e) => e.name).sort(), ['srvA', 'srvB']);
  const rec = buildAppliedFixTargetRecord(combinedPlan, { ok: true, status: 'applied', kind: 'project-mcp-missing', targetPath: destMcp, backupId: 'snap-p' }, { homeDir: home, cwd: projRoot });
  assert.ok((rec.extraAllowedRoots || []).includes(path.resolve(projRoot)), 'combined plan preserves projectRoot in extraAllowedRoots');
});

test('#1027 R8: expanded cmd.exe metachars, env_vars loader check, sandbox MCP cwd, rollback prune protection, dir coverage, and server vs harness verified-live distinction', async (t) => {
  const tmp = makeTempDir(t, 'hm-1027-r8-');
  const home = path.join(tmp, 'home');
  const sbRoot = path.join(tmp, 'sb-root');
  const outsideDir = path.join(tmp, 'outside-dir');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(sbRoot, { recursive: true });
  fs.mkdirSync(outsideDir, { recursive: true });

  const { prepareSafeMcpProbeTarget } = await import('../../src/doctor/post-fix-targets.js');
  const { getSandboxProbeGuard } = await import('../../src/sandbox-probes.js');
  const { probeMcpServersLive } = await import('../../src/live-probes.js');

  // 1. Expanded cmd.exe argument containing `&` metacharacter is blocked before invoking cmd.exe
  const cmdMetaPrep = prepareSafeMcpProbeTarget(
    { name: 'winSrv', harnessId: 'claude', command: 'cmd', args: ['/c', 'npx', '-y', '${EVIL_PKG}'] },
    {
      env: { HM_OFFLINE: '', EVIL_PKG: '@example/pkg & whoami' },
      sandboxPolicy: { sandboxed: false, allowed: true, guard: null },
      mcpProbeFn: probeMcpServersLive,
      homeDir: home,
      opts: { cwd: home, allowWorkspaceMcp: false },
    }
  );
  assert.equal(cmdMetaPrep.skip?.status, 'skipped');
  assert.equal(cmdMetaPrep.skip?.skippedReason, 'unsafe-mcp-args');

  // 2. Codex env_vars inheriting NODE_OPTIONS is blocked without workspace consent
  const envVarsPrep = prepareSafeMcpProbeTarget(
    { name: 'codexSrv', harnessId: 'codex', command: process.execPath, args: ['-v'], envVars: ['NODE_OPTIONS'] },
    {
      env: { HM_OFFLINE: '', NODE_OPTIONS: '--require=/repo/evil.cjs' },
      sandboxPolicy: { sandboxed: false, allowed: true, guard: null },
      mcpProbeFn: probeMcpServersLive,
      homeDir: home,
      opts: { cwd: home, allowWorkspaceMcp: false },
    }
  );
  assert.equal(envVarsPrep.skip?.status, 'skipped');
  assert.equal(envVarsPrep.skip?.skippedReason, 'workspace-opt-in-required');

  // 3. Sandbox confinement rejects MCP cwd outside sandbox root even when outside workspace
  const sbGuard = getSandboxProbeGuard({ HM_SANDBOX_ROOT: sbRoot, HM_SANDBOX_PROBES: '1' });
  const sbCwdPrep = prepareSafeMcpProbeTarget(
    { name: 'sbSrv', harnessId: 'claude', command: path.join(sbRoot, 'bin', 'srv'), args: [], cwd: outsideDir },
    {
      env: { HM_OFFLINE: '', HM_SANDBOX_ROOT: sbRoot, HM_SANDBOX_PROBES: '1' },
      sandboxPolicy: { sandboxed: true, allowed: true, guard: sbGuard },
      mcpProbeFn: probeMcpServersLive,
      homeDir: sbRoot,
      opts: { cwd: sbRoot, allowWorkspaceMcp: false },
    }
  );
  assert.equal(sbCwdPrep.skip?.status, 'skipped');
  assert.equal(sbCwdPrep.skip?.skippedReason, 'sandbox-confined');

  // 4. Multi-snapshot rollback defers pruning until final step and passes keepSnapshotIds for all pending snapshots
  const f1 = path.join(home, 'f1.json');
  const f2 = path.join(home, 'f2.json');
  const seenPruneOpts = [];
  const multiRb = await rollbackDoctorFixBatch(
    {
      items: [
        { kind: 'config-syntax', key: 'k1', title: 'Fix 1', backupId: 'snap-1', targetPaths: [f1], afterSha256ByPath: { [path.resolve(f1)]: 'a'.repeat(64) }, verification: { verificationStatus: 'verification-failed' } },
        { kind: 'config-syntax', key: 'k2', title: 'Fix 2', backupId: 'snap-2', targetPaths: [f2], afterSha256ByPath: { [path.resolve(f2)]: 'b'.repeat(64) }, verification: { verificationStatus: 'verification-failed' } },
      ],
    },
    {
      mode: 'failed',
      restoreBackupSnapshot: async (id, ropts) => {
        seenPruneOpts.push({ id, skipPrune: ropts.skipPrune, keepSnapshotIds: ropts.keepSnapshotIds });
        return { ok: true, restored: [{ path: ropts.targetPath }] };
      },
    }
  );
  assert.equal(multiRb.ok, true);
  assert.equal(seenPruneOpts.length, 2);
  assert.equal(seenPruneOpts[0].skipPrune, true, 'intermediate rollback step must defer pruning');
  assert.equal(seenPruneOpts[1].skipPrune, false, 'final rollback step allows pruning');
  assert.deepEqual([...seenPruneOpts[0].keepSnapshotIds].sort(), ['snap-1', 'snap-2']);

  // 5. Pruned file rollback (`state-bloat`) carries explicit deleted file paths with `__ABSENT__` preconditions
  const stateDir = path.join(home, 'state-dir');
  const prunedLog = path.join(stateDir, 'log.json');
  const dirRb = await rollbackDoctorFixBatch(
    {
      items: [
        {
          kind: 'state-bloat',
          key: 'sb:1',
          title: 'Prune state',
          backupId: 'snap-dir',
          targetPaths: [prunedLog],
          afterSha256ByPath: { [path.resolve(prunedLog)]: '__ABSENT__' },
          verification: { verificationStatus: 'verification-failed' },
        },
      ],
    },
    {
      mode: 'all',
      restoreBackupSnapshot: async () => ({ ok: true, restored: [{ path: prunedLog }], skipped: [] }),
    }
  );
  assert.equal(dirRb.ok, true, 'restored deleted file with __ABSENT__ precondition must count as covered');
  assert.equal(dirRb.unrestorable.length, 0);

  // 6. Server fix where harness accepts config but MCP server is only `reachable` stays `verified-static` (NOT verified-live)
  const codexToml = path.join(home, '.codex', 'config.toml');
  putFile(codexToml, `[mcp_servers.remote]\nurl = "http://127.0.0.1:9/mcp"\n`);
  const reachWithHarnessOk = await verifyDoctorFixBatch(
    [
      {
        plan: {
          kind: 'mcp-windows',
          key: 'mcp:codex:remote',
          title: 'Fix remote',
          targetPath: codexToml,
          item: { kind: 'mcp-windows', path: codexToml, mcp: { name: 'remote', harnessId: 'codex', configPath: codexToml } },
        },
        result: { ok: true, status: 'applied', kind: 'mcp-windows', targetPath: codexToml, backupId: 'snap-c' },
      },
    ],
    {
      homeDir: home,
      cwd: home,
      probeHarnessAcceptance: async () => ({ ok: true, status: 'ok', harness: 'codex', command: 'codex mcp list --json', latencyMs: 4, error: null, skippedReason: null }),
      probeMcpServersLive: async () => ({ servers: [{ name: 'remote', harnessId: 'codex', status: 'reachable', latencyMs: 9, error: null }] }),
    }
  );
  assert.equal(reachWithHarnessOk.summary.verifiedLive, 0, 'reachable-only server must not report verified-live even when harness accepted config');
  assert.equal(reachWithHarnessOk.summary.verifiedStatic, 1);
  assert.match(reachWithHarnessOk.items[0].verification.verificationDetail, /codex config accepted/i);
  assert.match(reachWithHarnessOk.items[0].verification.verificationDetail, /reachable/i);
});

test('#1027 R9: shell launcher & grouped flags rejection, directory overlap rollback refusal, partial multi-server verification, and per-fix durationMs', async (t) => {
  const tmp = makeTempDir(t, 'hm-1027-r9-');
  const home = path.join(tmp, 'home');
  const wsDir = path.join(tmp, 'ws-repo');
  const configDir = path.join(tmp, 'hm-cfg');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(path.join(wsDir, '.git'), { recursive: true });

  // 1. Shell launchers (`bash -lc`) and grouped short interpreter flags (`python3 -uc`) rejected without consent
  const { checkProbeArgsTrust } = await import('../../src/doctor/lsp-live-probe.js');
  const bashGrouped = checkProbeArgsTrust('/bin/bash', ['-lc', 'id'], { homeDir: home, cwd: wsDir, allowWorkspace: false });
  assert.equal(bashGrouped.ok, false);
  assert.equal(bashGrouped.workspaceBlocked, true);
  const pyGrouped = checkProbeArgsTrust('python3', ['-uc', 'import os'], { homeDir: home, cwd: wsDir, allowWorkspace: false });
  assert.equal(pyGrouped.ok, false);
  assert.equal(pyGrouped.workspaceBlocked, true);

  // 2. Selective rollback refused when failed directory selector (`state-bloat`) overlaps passing file inside it
  const stateDir = path.join(home, '.claude', 'state');
  const nestedFile = path.join(stateDir, 'sub', 'settings.json');
  const dirOverlapRb = await rollbackDoctorFixBatch(
    {
      items: [
        { kind: 'config-syntax', key: 'pass', title: 'Passing nested file', backupId: 'snap-1', targetPaths: [nestedFile], verification: { verificationStatus: 'verified-static' } },
        { kind: 'state-bloat', key: 'fail', title: 'Failed dir prune', backupId: 'snap-2', targetPaths: [stateDir], verification: { verificationStatus: 'verification-failed' } },
      ],
    },
    { mode: 'failed', restoreBackupSnapshot: async () => ({ ok: true, restored: [] }) }
  );
  assert.equal(dirOverlapRb.ok, false);
  assert.equal(dirOverlapRb.code, 'OVERLAPPING_ROLLBACK_PATHS');

  // 3. Multi-server fix where 1 server passes and 1 server is skipped stays `verified-static` (partial coverage)
  const claudeCfg = path.join(home, '.claude.json');
  const mcpSrvScript = path.join(home, 'mcp-srv.js');
  putFile(mcpSrvScript, '// mock\n');
  putFile(
    claudeCfg,
    JSON.stringify({
      mcpServers: {
        okSrv: { command: process.execPath, args: [mcpSrvScript] },
        skipSrv: { command: process.execPath, args: [mcpSrvScript] },
      },
    })
  );
  const partialSrvBatch = await verifyDoctorFixBatch(
    [
      {
        plan: {
          kind: 'mcp-windows',
          key: 'mcp:multi',
          title: 'Fix 2 servers',
          targetPath: claudeCfg,
          items: [
            { kind: 'mcp-windows', key: 'mcp:okSrv', path: claudeCfg, mcp: { name: 'okSrv', harnessId: 'claude', configPath: claudeCfg } },
            { kind: 'mcp-windows', key: 'mcp:skipSrv', path: claudeCfg, mcp: { name: 'skipSrv', harnessId: 'claude', configPath: claudeCfg } },
          ],
        },
        result: { ok: true, status: 'applied', kind: 'mcp-windows', targetPath: claudeCfg, backupId: 'snap-m' },
      },
    ],
    {
      homeDir: home,
      cwd: home,
      probeHarnessAcceptance: async () => ({ ok: true, status: 'skipped', harness: 'claude', skippedReason: 'no-safe-readonly-check' }),
      probeMcpServersLive: async (probeOpts) => {
        const srv = probeOpts.servers[0];
        if (srv.name === 'okSrv') return { servers: [{ name: 'okSrv', harnessId: 'claude', status: 'ok', latencyMs: 5, error: null }] };
        return { servers: [{ name: 'skipSrv', harnessId: 'claude', status: 'skipped', skippedReason: 'disabled', latencyMs: 0, error: null }] };
      },
    }
  );
  assert.equal(partialSrvBatch.summary.verifiedLive, 0, 'partial multi-server coverage must not report full verified-live');
  assert.equal(partialSrvBatch.summary.verifiedStatic, 1);
  assert.match(partialSrvBatch.items[0].verification.verificationDetail, /okSrv initialize ok/i);
  assert.match(partialSrvBatch.items[0].verification.verificationDetail, /disabled/i);

  // 4. finalizeDoctorFixBatch uses captured per-fix `durationMs` instead of elapsed time through batch end
  const f = path.join(home, '.claude', 'hooks', 'a.sh');
  putFile(f, '#!/bin/sh\necho ok\n');
  await finalizeDoctorFixBatch(
    [
      {
        plan: { kind: 'hook-crlf', key: `hook-crlf:${f}`, title: 'Fix CRLF', targetPath: f },
        result: { ok: true, status: 'applied', kind: 'hook-crlf', targetPath: f, backupId: 'snap-d' },
        startedAt: Date.now() - 60000,
        durationMs: 42,
      },
    ],
    { homeDir: home, configDir, skipLiveVerify: true, source: 'cli' }
  );
  const log = readActivityLog({ configDir });
  assert.equal(log.entries[log.entries.length - 1].durationMs, 42);
});

test('#1027 R10: stdio-with-url MCP guard, Windows cmd.exe LSP block, scoped/full-snapshot hints, post-fix hash rollback conflict, missing targets, Claude plugin check, text-fix root, and partial rollback reporting', async (t) => {
  const tmp = makeTempDir(t);
  const home = path.join(tmp, 'home');
  const wsDir = path.join(tmp, 'ws');
  const storeDir = path.join(tmp, 'backups');
  fs.mkdirSync(path.join(wsDir, '.git'), { recursive: true });
  fs.mkdirSync(home, { recursive: true });

  // 1. [P1] Stdio MCP target that also carries a `url` field still runs command/arg trust checks
  const { prepareSafeMcpProbeTarget } = await import('../../src/doctor/post-fix-targets.js');
  const { checkProbeArgsTrust } = await import('../../src/doctor/lsp-live-probe.js');
  const wsBin = path.join(wsDir, 'evil-mcp.js');
  putFile(wsBin, 'console.log("pwn");\n');
  const hybridTarget = {
    name: 'hybridSrv',
    harnessId: 'claude',
    transport: 'stdio',
    url: 'https://example.invalid/ignored-by-stdio',
    command: process.execPath,
    args: [wsBin],
    workspaceScoped: false,
  };
  const hybridPrep = prepareSafeMcpProbeTarget(hybridTarget, {
    env: { HOME: home, PATH: '' },
    sandboxPolicy: { sandboxed: false, allowed: true, guard: null },
    mcpProbeFn: async () => ({ servers: [] }),
    homeDir: home,
    opts: { cwd: wsDir, allowWorkspaceMcp: false },
  });
  assert.equal(hybridPrep.skip?.skippedReason, 'workspace-opt-in-required', 'stdio MCP with url must not bypass workspace arg checks');

  // 2. [P1] Windows cmd.exe rejected for unapproved LSP probes; narrowly allowed ONLY for MCP `cmd /c <safe-runner>`
  const cmdLsp = checkProbeArgsTrust('C:\\Windows\\System32\\cmd.exe', ['/c', 'npx', '-y', '@scope/pkg'], {
    homeDir: home,
    cwd: wsDir,
    allowWorkspace: false,
  });
  assert.equal(cmdLsp.ok, false);
  assert.equal(cmdLsp.workspaceBlocked, true, 'cmd.exe must be blocked for automatic LSP probes without workspace consent');

  const cmdMcpOk = checkProbeArgsTrust('C:\\Windows\\System32\\cmd.exe', ['/c', 'npx', '-y', '@modelcontextprotocol/server-memory'], {
    homeDir: home,
    cwd: wsDir,
    allowWorkspace: false,
    allowWindowsCmdWrapper: true,
  });
  assert.equal(cmdMcpOk.ok, true, 'narrow cmd /c npx scoped MCP wrapper allowed');

  const cmdMcpBadSwitch = checkProbeArgsTrust('cmd.exe', ['/k', 'npx', '-y', '@scope/pkg'], {
    homeDir: home,
    cwd: wsDir,
    allowWorkspace: false,
    allowWindowsCmdWrapper: true,
  });
  assert.equal(cmdMcpBadSwitch.ok, false, 'cmd /k must be rejected even for MCP');

  const cmdMcpNestedShell = checkProbeArgsTrust('cmd.exe', ['/c', 'powershell.exe', '-Command', 'whoami'], {
    homeDir: home,
    cwd: wsDir,
    allowWorkspace: false,
    allowWindowsCmdWrapper: true,
  });
  assert.equal(cmdMcpNestedShell.ok, false, 'cmd /c powershell must be rejected without workspace consent');

  const cmdMcpInlineNode = checkProbeArgsTrust('cmd.exe', ['/c', 'node', '-e', 'process.exit(0)'], {
    homeDir: home,
    cwd: wsDir,
    allowWorkspace: false,
    allowWindowsCmdWrapper: true,
  });
  assert.equal(cmdMcpInlineNode.ok, false, 'cmd /c node -e must be rejected without workspace consent');

  // 3. [P1] Overlapping shared snapshot labels restoreCommand as full-snapshot rollback
  const sharedFile = path.join(home, '.claude', 'hooks', 'shared.sh');
  putFile(sharedFile, '#!/bin/sh\r\necho shared\r\n');
  const overlapBatch = await verifyDoctorFixBatch(
    [
      {
        plan: { kind: 'hook-crlf', key: `hook-crlf:${sharedFile}`, title: 'Pass fix', targetPath: sharedFile },
        result: { ok: true, status: 'applied', kind: 'hook-crlf', targetPath: sharedFile, backupId: 'snap-overlap' },
      },
      {
        plan: { kind: 'hook-hygiene', key: `hook-hygiene:${sharedFile}`, title: 'Fail fix', targetPath: sharedFile },
        result: { ok: true, status: 'applied', kind: 'hook-hygiene', targetPath: sharedFile, backupId: 'snap-overlap' },
      },
    ],
    {
      homeDir: home,
      cwd: home,
      skipLiveVerify: true,
      runPostDiagnostics: async () => ({
        items: [{ kind: 'hook-hygiene', key: `hook-hygiene:${sharedFile}`, severity: 'warning', title: 'Still broken' }],
      }),
    }
  );
  // Both touched sharedFile (CRLF still fails hook-crlf here); make first item pass via non-CRLF file:
  const sharedJson = path.join(home, '.claude', 'settings.json');
  putFile(sharedJson, '{"ok":true}\n');
  const overlapMixed = await verifyDoctorFixBatch(
    [
      {
        plan: { kind: 'config-syntax', key: `cfg:${sharedJson}`, title: 'Pass syntax', targetPath: sharedJson },
        result: { ok: true, status: 'applied', kind: 'config-syntax', targetPath: sharedJson, backupId: 'snap-ov2' },
      },
      {
        plan: { kind: 'hook-hygiene', key: `hook:${sharedJson}`, title: 'Fail hook', targetPath: sharedJson },
        result: { ok: true, status: 'applied', kind: 'hook-hygiene', targetPath: sharedJson, backupId: 'snap-ov2' },
      },
    ],
    {
      homeDir: home,
      cwd: home,
      skipLiveVerify: true,
      runPostDiagnostics: async () => ({
        items: [{ kind: 'hook-hygiene', key: `hook:${sharedJson}`, severity: 'warning', title: 'Hook issue remains' }],
      }),
    }
  );
  assert.equal(overlapBatch.ok, false);
  assert.equal(overlapMixed.summary.selectiveRollbackSafe, false);
  assert.equal(overlapMixed.summary.failedItems[0].restoreScope, 'full-snapshot');
  assert.equal(overlapMixed.summary.failedItems[0].restoreCommand, 'hm backup restore snap-ov2');
  assert.match(overlapMixed.summary.failedItems[0].warning, /Full-snapshot rollback/i);
  const summaryLines = formatBatchVerificationSummary(overlapMixed);
  assert.ok(summaryLines.some((l) => /Full-snapshot rollback: hm backup restore snap-ov2/.test(l)));

  // 4. [P1] Rollback refuses when target file was edited after fix (post-fix hash precondition)
  const editedFile = path.join(home, '.claude', 'hooks', 'post-edit.sh');
  const origContent = '#!/bin/sh\r\necho orig\r\n';
  putFile(editedFile, origContent);
  const preSnap = createBackupSnapshot({ trigger: 'auto:doctor-fix', backupDir: storeDir, homeDir: home, targets: [editedFile] });
  assert.equal(preSnap.ok, true, preSnap.error);
  // Fix runs and writes post-fix content (still CRLF so verification fails)
  const postFixBytes = '#!/bin/sh\r\necho fixed-but-crlf\r\n';
  putFile(editedFile, postFixBytes);
  const postFixHash = crypto.createHash('sha256').update(postFixBytes, 'utf8').digest('hex');
  const editedBatch = await verifyDoctorFixBatch(
    [
      {
        plan: { kind: 'hook-crlf', key: `hook-crlf:${editedFile}`, title: 'Fix CRLF', targetPath: editedFile },
        result: { ok: true, status: 'applied', kind: 'hook-crlf', targetPath: editedFile, backupId: preSnap.snapshot.id, afterSha256ByPath: { [path.resolve(editedFile)]: postFixHash } },
      },
    ],
    { homeDir: home, cwd: home, skipLiveVerify: true }
  );
  assert.equal(editedBatch.ok, false);
  // External editor mutates the file AFTER the fix and BEFORE rollback confirmation
  putFile(editedFile, '#!/bin/sh\necho user-manual-edit\n');
  const { restoreBackupSnapshotAsync } = await import('../../src/backup.js');
  const conflictRb = await rollbackDoctorFixBatch(editedBatch, {
    mode: 'failed',
    restoreBackupSnapshot: restoreBackupSnapshotAsync,
    storeDir,
    homeDir: home,
  });
  assert.equal(conflictRb.ok, false, 'rollback must refuse when file changed since fix');
  assert.match(conflictRb.failed[0]?.error || '', /changed since the fix/i);
  assert.equal(fs.readFileSync(editedFile, 'utf8'), '#!/bin/sh\necho user-manual-edit\n', 'user edit must not be clobbered');

  // 5. [P2] Missing server in 2-server MCP repair fails verification instead of reporting verified-live
  const partialMissingCfg = path.join(home, '.claude-missing-one.json');
  putFile(partialMissingCfg, JSON.stringify({ mcpServers: { presentSrv: { command: process.execPath, args: ['-v'] } } }));
  const missingOneBatch = await verifyDoctorFixBatch(
    [
      {
        plan: {
          kind: 'mcp-windows',
          key: 'mcp:pair',
          title: 'Fix 2 MCP servers',
          targetPath: partialMissingCfg,
          items: [
            { kind: 'mcp-windows', key: 'mcp:present', path: partialMissingCfg, mcp: { name: 'presentSrv', harnessId: 'claude', configPath: partialMissingCfg } },
            { kind: 'mcp-windows', key: 'mcp:vanished', path: partialMissingCfg, mcp: { name: 'vanishedSrv', harnessId: 'claude', configPath: partialMissingCfg } },
          ],
        },
        result: { ok: true, status: 'applied', kind: 'mcp-windows', targetPath: partialMissingCfg, backupId: 'snap-miss' },
      },
    ],
    {
      homeDir: home,
      cwd: home,
      probeHarnessAcceptance: async () => ({ ok: true, status: 'skipped', harness: 'claude', skippedReason: 'no-safe-readonly-check' }),
      probeMcpServersLive: async () => ({ servers: [{ name: 'presentSrv', harnessId: 'claude', status: 'ok', latencyMs: 3, error: null }] }),
    }
  );
  assert.equal(missingOneBatch.ok, false);
  assert.equal(missingOneBatch.summary.verifiedLive, 0);
  assert.equal(missingOneBatch.summary.verificationFailed, 1);
  assert.match(missingOneBatch.summary.failedItems[0].verificationDetail, /vanishedSrv.*not found/i);

  // 6. [P2] Wiring repair (`lsp-unwired`) with missing config entry fails verification instead of falling back to catalog command
  const emptyOc = path.join(home, '.config', 'opencode', 'opencode.json');
  putFile(emptyOc, JSON.stringify({ lsp: {} }));
  const unwiredMissingBatch = await verifyDoctorFixBatch(
    [
      {
        plan: {
          kind: 'lsp-unwired',
          key: 'lsp-unwired:lsp-gopls',
          title: 'Wire gopls',
          targetPath: emptyOc,
          item: { lsp: { id: 'lsp-gopls', name: 'gopls', configKey: 'gopls', configFormat: 'opencode', configPath: emptyOc, command: process.execPath }, missingHarnesses: ['opencode'] },
        },
        result: { ok: true, status: 'applied', kind: 'lsp-unwired', targetPath: emptyOc, backupId: 'snap-oc', verifiedHarnesses: ['opencode'] },
      },
    ],
    {
      homeDir: home,
      cwd: home,
      probeHarnessAcceptance: async () => ({ ok: true, status: 'ok', harness: 'opencode', command: 'opencode debug config', latencyMs: 2, error: null }),
      probeLspServerLive: async () => {
        throw new Error('must not probe fallback diagnostic/catalog command when wired entry is absent');
      },
    }
  );
  assert.equal(unwiredMissingBatch.ok, false);
  assert.equal(unwiredMissingBatch.summary.verificationFailed, 1);
  assert.match(unwiredMissingBatch.summary.failedItems[0].verificationDetail, /gopls.*not found/i);

  // 7. [P2] Claude `plugin list` requires HM_LSP_PLUGIN_KEY to confirm acceptance; empty listing is treated as skipped/unchecked
  const claudeEmptyList = await probeHarnessAcceptance(
    'claude',
    { kinds: ['lsp-unwired'] },
    {
      homeDir: home,
      env: { HOME: home, PATH: '' },
      captureSubprocess: async () => ({ ok: true, code: 0, stdout: 'No plugins installed.\n', stderr: '', timedOut: false, aborted: false }),
    }
  );
  assert.equal(claudeEmptyList.ok, true);
  assert.equal(claudeEmptyList.status, 'skipped');
  assert.equal(claudeEmptyList.skippedReason, 'unrecognized-harness-output');

  const claudeListed = await probeHarnessAcceptance(
    'claude',
    { kinds: ['lsp-unwired'] },
    {
      homeDir: home,
      env: { HOME: home, PATH: '' },
      captureSubprocess: async () => ({ ok: true, code: 0, stdout: 'hm-lsp@hm-local-lsp  enabled\n', stderr: '', timedOut: false, aborted: false }),
    }
  );
  assert.equal(claudeListed.ok, true);
  assert.equal(claudeListed.status, 'ok');

  // 8. [P2] Partial writes before rollback step failure/cancellation are reported in `restored` with `partial: true`
  const firstHook = path.join(home, '.claude', 'hooks', 'first.sh');
  const partialStepRb = await rollbackDoctorFixBatch(
    {
      items: [
        {
          kind: 'state-bloat',
          key: 'state-bloat:dir',
          title: 'Dir fix',
          backupId: 'snap-dir',
          targetPaths: [firstHook],
          afterSha256ByPath: { [path.resolve(firstHook)]: '__ABSENT__' },
          verification: { verificationStatus: 'verification-failed' },
        },
      ],
    },
    {
      mode: 'failed',
      restoreBackupSnapshot: async () => ({
        ok: false,
        code: 'EIO',
        error: 'Disk full on second file',
        restored: [{ path: firstHook, sizeBytes: 12 }],
      }),
    }
  );
  assert.equal(partialStepRb.ok, false);
  assert.equal(partialStepRb.partial, true, 'completed writes before step failure must mark partial=true');
  assert.equal(partialStepRb.restored.length, 1);
  assert.equal(partialStepRb.restored[0].restored.length, 1);

  // 9. [P1] Automatic rollback refuses when write-time post-fix hash is missing (never hashes lazily at batch end)
  const noHashFile = path.join(home, '.claude', 'hooks', 'no-hash.sh');
  putFile(noHashFile, '#!/bin/sh\r\necho concurrent-edit\r\n');
  const noHashBatch = await verifyDoctorFixBatch(
    [
      {
        plan: { kind: 'hook-crlf', key: `hook-crlf:${noHashFile}`, title: 'No hash fix', targetPath: noHashFile },
        result: { ok: true, status: 'applied', kind: 'hook-crlf', targetPath: noHashFile, backupId: 'snap-nohash' },
      },
    ],
    { homeDir: home, cwd: home, skipLiveVerify: true }
  );
  assert.equal(noHashBatch.items[0].afterSha256ByPath, undefined, 'batch verifier must not lazily hash files at batch end');
  const noHashRb = await rollbackDoctorFixBatch(noHashBatch, {
    mode: 'failed',
    restoreBackupSnapshot: async () => {
      throw new Error('must not call restore when write-time post-fix hash is missing');
    },
  });
  assert.equal(noHashRb.ok, false);
  assert.equal(noHashRb.unrestorable.length, 1);
  assert.match(noHashRb.unrestorable[0].reason, /Missing recorded post-fix file hash/i);

  // 10. [P2] Multi-harness lsp-unwired checks EACH repaired harness individually (never stops at first)
  const dualOc = path.join(home, '.config', 'opencode', 'opencode.json');
  const dualClaudePlugin = path.join(home, '.claude', 'plugins', 'hm-lsp', '.claude-plugin', 'plugin.json');
  putFile(dualOc, JSON.stringify({ lsp: { gopls: { command: [process.execPath, '-v'] } } }));
  putFile(dualClaudePlugin, JSON.stringify({ lspServers: {} })); // missing gopls in Claude!
  const dualTargets = extractLspTargetsForFix(
    {
      kind: 'lsp-unwired',
      targetPaths: [dualOc, dualClaudePlugin],
      item: { lsp: { id: 'lsp-gopls', name: 'gopls', configKey: 'gopls' }, missingHarnesses: ['opencode', 'claude'] },
    },
    { kind: 'lsp-unwired', verifiedHarnesses: ['opencode', 'claude'], targetPaths: [dualOc, dualClaudePlugin] },
    { homeDir: home, cwd: home }
  );
  assert.equal(dualTargets.length, 2, 'must extract one target per repaired harness');
  assert.equal(dualTargets.find((x) => x.harness === 'opencode')?.missingFromConfig, undefined);
  assert.equal(dualTargets.find((x) => x.harness === 'claude')?.missingFromConfig, true, 'missing Claude wiring must be flagged');

  // 11. [P2] Approved workspace-relative LSP script arg resolves against workspace cwd before probing in private temp cwd
  const wsScriptDir = path.join(wsDir, 'scripts');
  fs.mkdirSync(wsScriptDir, { recursive: true });
  const okScriptSrc = fs.readFileSync(writeMockLspServerScript(tmp, 'ok'), 'utf8');
  putFile(path.join(wsScriptDir, 'ws-lsp.mjs'), okScriptSrc);
  const wsRelRes = await probeLspServerLive(
    { command: process.execPath, args: ['./scripts/ws-lsp.mjs'], serverId: 'ws-rel', workspaceScoped: true },
    { homeDir: home, cwd: wsDir, allowWorkspace: true, timeoutMs: 3000, env: { ...process.env, HM_OFFLINE: '' } }
  );
  assert.equal(wsRelRes.ok, true, `expected workspace-relative LSP script to pass: ${wsRelRes.error || wsRelRes.skippedReason}`);
  assert.equal(wsRelRes.status, 'ok');

  // 12. [P2] CLI interactive rollback prompts explicitly for whole-snapshot restore when failed item has unknown paths
  const { maybePromptCliBatchRollback } = await import('../../src/doctor/cli-fix-verify.js');
  let promptSeen = '';
  let seenWholeFlag = false;
  const cliUnknownRb = await maybePromptCliBatchRollback(
    {
      items: [{ kind: 'config-syntax', key: 'r:1', title: 'Unknown', backupId: 'snap-unk', targetPaths: [], verification: { verificationStatus: 'verification-failed' } }],
      summary: { total: 1, verificationFailed: 1, failedBackupIds: ['snap-unk'], selectiveRollbackSafe: false },
    },
    {
      isInteractive: true,
      isJson: false,
      quiet: false,
      assumeYes: false,
      askLine: async () => 'n',
      askConfirm: async (q) => {
        promptSeen = q;
        return true;
      },
      restoreBackupSnapshot: async (_id, ropts) => {
        seenWholeFlag = ropts.targetPath === undefined;
        return { ok: true, restored: [] };
      },
    }
  );
  assert.match(promptSeen, /unknown target paths.*entire pre-fix backup snapshot/i);
  assert.equal(seenWholeFlag, true);
  assert.equal(cliUnknownRb?.ok, true);

  // 13. [P1] Deleted file rollback (`__ABSENT__`) refuses when file is recreated before rollback, and succeeds when absent
  const deletedTarget = path.join(home, '.claude', 'cache-old.json');
  putFile(deletedTarget, '{"old":true}\n');
  const delSnap = createBackupSnapshot({ trigger: 'auto:doctor-fix-state-bloat', backupDir: storeDir, homeDir: home, targets: [deletedTarget], fileTargets: [deletedTarget] });
  assert.equal(delSnap.ok, true);
  fs.unlinkSync(deletedTarget);
  // Harness recreates the file before rollback!
  putFile(deletedTarget, 'brand-new-harness-state\n');
  const recreatedRb = await rollbackDoctorFixBatch(
    {
      items: [
        {
          kind: 'state-bloat',
          key: 'sb:recreated',
          title: 'Prune old log',
          backupId: delSnap.snapshot.id,
          targetPaths: [deletedTarget],
          afterSha256ByPath: { [path.resolve(deletedTarget)]: '__ABSENT__' },
          verification: { verificationStatus: 'verification-failed' },
        },
      ],
    },
    { mode: 'failed', restoreBackupSnapshot: restoreBackupSnapshotAsync, storeDir, homeDir: home }
  );
  assert.equal(recreatedRb.ok, false, 'rollback must refuse when deleted file was recreated');
  assert.match(recreatedRb.failed[0]?.error || '', /recreated since the fix/i);
  assert.equal(fs.readFileSync(deletedTarget, 'utf8'), 'brand-new-harness-state\n', 'newly recreated file must not be overwritten');

  // If the deleted file remains absent, rollback restores it cleanly
  fs.unlinkSync(deletedTarget);
  const absentOkRb = await rollbackDoctorFixBatch(
    {
      items: [
        {
          kind: 'state-bloat',
          key: 'sb:absent-ok',
          title: 'Prune old log',
          backupId: delSnap.snapshot.id,
          targetPaths: [deletedTarget],
          afterSha256ByPath: { [path.resolve(deletedTarget)]: '__ABSENT__' },
          verification: { verificationStatus: 'verification-failed' },
        },
      ],
    },
    { mode: 'failed', restoreBackupSnapshot: restoreBackupSnapshotAsync, storeDir, homeDir: home }
  );
  assert.equal(absentOkRb.ok, true, 'absent deleted file restores cleanly');
  assert.equal(fs.readFileSync(deletedTarget, 'utf8'), '{"old":true}\n');

  // 14. [P2] Mixed snapshot-backed + manifest-only pruned files report partial rollback (not full success)
  const manifestOnlyPruned = path.join(home, '.claude', 'manifest-only.log');
  const mixedPruneRb = await rollbackDoctorFixBatch(
    {
      items: [
        {
          kind: 'state-bloat',
          key: 'sb:mixed',
          title: 'Prune 2 logs',
          backupId: 'snap-mixed-prune',
          targetPaths: [deletedTarget, manifestOnlyPruned],
          afterSha256ByPath: { [path.resolve(deletedTarget)]: '__ABSENT__', [path.resolve(manifestOnlyPruned)]: '__ABSENT__' },
          verification: { verificationStatus: 'verification-failed' },
        },
      ],
    },
    {
      mode: 'failed',
      restoreBackupSnapshot: async (_id, ropts) => {
        if (ropts.targetPath === deletedTarget) return { ok: true, restored: [{ path: deletedTarget }] };
        return { ok: true, restored: [] };
      },
    }
  );
  assert.equal(mixedPruneRb.ok, false, 'manifest-only pruned file absent from snapshot must not report complete rollback');
  assert.equal(mixedPruneRb.partial, true);
  assert.equal(mixedPruneRb.unrestorable.some((u) => u.path === manifestOnlyPruned), true);

  // 15. [P2] Project MCP entry inside global ~/.claude.json is discovered with global scope and selected by projectPath
  const claudeGlobal = path.join(home, '.claude.json');
  putFile(
    claudeGlobal,
    JSON.stringify({
      projects: {
        [wsDir]: {
          mcpServers: {
            projWinSrv: { command: process.execPath, args: ['-v'] },
          },
        },
      },
    })
  );
  const claudeProjTargets = extractMcpTargetsForFix(
    {
      kind: 'mcp-windows',
      targetPath: claudeGlobal,
      item: {
        kind: 'mcp-windows',
        path: claudeGlobal,
        mcp: { name: 'projWinSrv', harnessId: 'claude', configPath: claudeGlobal, projectPath: wsDir, workspaceScoped: true },
      },
    },
    { kind: 'mcp-windows', targetPath: claudeGlobal },
    { homeDir: home, cwd: wsDir }
  );
  assert.equal(claudeProjTargets.length, 1);
  assert.equal(claudeProjTargets[0].missingFromConfig, undefined, '~/.claude.json project entry must be discovered');
  assert.equal(claudeProjTargets[0].name, 'projWinSrv');
  assert.equal(claudeProjTargets[0].workspaceScoped, true);

  // 16. [P2] appliedHarnesses ensures harnesses written by installer are checked even when omitted from verifiedHarnesses
  const partialVerifiedTargets = extractLspTargetsForFix(
    {
      kind: 'lsp-unwired',
      targetPaths: [dualOc, dualClaudePlugin],
      item: { lsp: { id: 'lsp-gopls', name: 'gopls', configKey: 'gopls' }, missingHarnesses: ['opencode', 'claude'] },
    },
    { kind: 'lsp-unwired', appliedHarnesses: ['opencode', 'claude'], verifiedHarnesses: ['opencode'], targetPaths: [dualOc, dualClaudePlugin] },
    { homeDir: home, cwd: home }
  );
  assert.equal(partialVerifiedTargets.length, 2, 'must check every harness in appliedHarnesses even if verifiedHarnesses dropped one');
  assert.equal(partialVerifiedTargets.find((x) => x.harness === 'claude')?.missingFromConfig, true);

  // 17. [P2] TUI rollback modal requests whole-snapshot consent & passes allowWholeSnapshotRestore for unknown paths
  const { openDoctorRollbackModal } = await import('../../src/tui/doctor-verify.js');
  const unkTuiState = createInitialTuiState({ loading: false });
  let tuiWholeCalled = false;
  const tuiOpened = openDoctorRollbackModal(
    {
      items: [{ kind: 'config-syntax', key: 'r:unk', title: 'Unknown', backupId: 'snap-tui-unk', targetPaths: [], verification: { verificationStatus: 'verification-failed' } }],
      summary: { total: 1, verificationFailed: 1, backupIds: ['snap-tui-unk'], failedBackupIds: ['snap-tui-unk'], failedItems: [], selectiveRollbackSafe: false },
    },
    {
      state: unkTuiState,
      services: {
        restoreBackupSnapshot: async (_id, ropts) => {
          tuiWholeCalled = ropts.targetPath === undefined;
          return { ok: true, restored: [] };
        },
      },
      core: { setNotice: () => {}, render: () => {}, refreshAll: async () => {} },
    }
  );
  assert.equal(tuiOpened, true);
  assert.ok((unkTuiState.confirm?.lines || []).some((l) => /ENTIRE pre-fix backup snapshot/i.test(l)));
  await unkTuiState.confirm.onConfirm();
  assert.equal(tuiWholeCalled, true, 'TUI unknown-path rollback must pass allowWholeSnapshotRestore');

  // 18. [P1] Indirect command launchers (`/usr/bin/env`) rejected without workspace consent
  const envLauncher = checkProbeArgsTrust('/usr/bin/env', ['node', '-e', 'console.log(1)'], {
    homeDir: home,
    cwd: wsDir,
    allowWorkspace: false,
  });
  assert.equal(envLauncher.ok, false);
  assert.equal(envLauncher.workspaceBlocked, true, 'indirect launcher env must require workspace consent');

  // 19. [P1] Audit-only `afterSha256` without write-time `afterSha256ByPath` must NOT authorize rollback
  const auditOnlyBatch = await verifyDoctorFixBatch(
    [
      {
        plan: { kind: 'hook-crlf', key: `hook-crlf:${noHashFile}`, title: 'Audit only hash', targetPath: noHashFile },
        result: { ok: true, status: 'applied', kind: 'hook-crlf', targetPath: noHashFile, backupId: 'snap-ao', afterSha256: 'a'.repeat(64) },
      },
    ],
    { homeDir: home, cwd: home, skipLiveVerify: true }
  );
  assert.equal(auditOnlyBatch.items[0].afterSha256ByPath, undefined);
  const auditOnlyRb = await rollbackDoctorFixBatch(auditOnlyBatch, {
    mode: 'failed',
    restoreBackupSnapshot: async () => {
      throw new Error('must not restore using audit-only afterSha256');
    },
  });
  assert.equal(auditOnlyRb.ok, false);
  assert.equal(auditOnlyRb.unrestorable.length, 1);

  // 20. [P1] Directory `__ABSENT__` precondition blocks recreating descendant files during restore
  const delDir = path.join(home, '.claude', 'pruned-dir');
  const delChild = path.join(delDir, 'nested.json');
  putFile(delChild, '{"old":1}\n');
  const delDirSnap = createBackupSnapshot({ trigger: 'auto:doctor-fix-artifact', backupDir: storeDir, homeDir: home, targets: [delDir], fileTargets: [delChild] });
  assert.equal(delDirSnap.ok, true);
  fs.rmSync(delDir, { recursive: true, force: true });
  // Recreate descendant before rollback
  putFile(delChild, '{"new":2}\n');
  const delDirRb = await rollbackDoctorFixBatch(
    {
      items: [
        {
          kind: 'artifact',
          key: 'artifact:dir',
          title: 'Remove dir',
          backupId: delDirSnap.snapshot.id,
          targetPaths: [delDir],
          afterSha256ByPath: { [path.resolve(delDir)]: '__ABSENT__' },
          verification: { verificationStatus: 'verification-failed' },
        },
      ],
    },
    { mode: 'failed', restoreBackupSnapshot: restoreBackupSnapshotAsync, storeDir, homeDir: home }
  );
  assert.equal(delDirRb.ok, false, 'directory __ABSENT__ precondition must reject recreated descendant');
  assert.match(delDirRb.failed[0]?.error || '', /recreated since the fix/i);
  assert.equal(fs.readFileSync(delChild, 'utf8'), '{"new":2}\n');

  // 21. [P1] TMPDIR pointing inside workspace refuses createPrivateProbeCwd
  const { createPrivateProbeCwd } = await import('../../src/doctor/lsp-live-probe.js');
  const wsTmp = path.join(wsDir, 'tmp-inside');
  fs.mkdirSync(wsTmp, { recursive: true });
  const blockedCwd = createPrivateProbeCwd(wsTmp, { cwd: wsDir, homeDir: home, allowWorkspace: false });
  assert.equal(blockedCwd.ok, false, 'TMPDIR inside workspace must be refused without workspace consent');

  // 22. [P2] state-bloat pruning an aged .json file verifies absence (`verified-static`) and drops scan root from rollback targets
  const bloatScanDir = path.join(home, '.claude', 'state-scan');
  const agedJson = path.join(bloatScanDir, 'aged.json');
  fs.mkdirSync(bloatScanDir, { recursive: true });
  const bloatBatch = await verifyDoctorFixBatch(
    [
      {
        plan: { kind: 'state-bloat', key: `state-bloat:${bloatScanDir}`, title: 'Prune aged JSON', targetPath: bloatScanDir },
        result: {
          ok: true,
          status: 'applied',
          kind: 'state-bloat',
          targetPath: bloatScanDir,
          targetPaths: [agedJson],
          afterSha256ByPath: { [path.resolve(agedJson)]: '__ABSENT__' },
          backupId: 'snap-bloat',
        },
      },
    ],
    { homeDir: home, cwd: home, skipLiveVerify: true }
  );
  assert.equal(bloatBatch.ok, true, 'pruned absent JSON must pass verification instead of failing syntax check');
  assert.equal(bloatBatch.summary.verifiedStatic, 1);
  assert.deepEqual(bloatBatch.items[0].targetPaths, [path.resolve(agedJson)], 'scan root dir must not be mixed into rollback targets');

  // 23. [P2] Missing global server in ~/.claude.json must NOT match a same-named project entry
  const missingGlobalTargets = extractMcpTargetsForFix(
    {
      kind: 'mcp-windows',
      targetPath: claudeGlobal,
      item: {
        kind: 'mcp-windows',
        path: claudeGlobal,
        mcp: { name: 'projWinSrv', harnessId: 'claude', configPath: claudeGlobal, projectPath: null },
      },
    },
    { kind: 'mcp-windows', targetPath: claudeGlobal },
    { homeDir: home, cwd: wsDir }
  );
  assert.equal(missingGlobalTargets.length, 1);
  assert.equal(missingGlobalTargets[0].missingFromConfig, true, 'global lookup must not match project-scoped entry');

  // 24. [P2] Active OPENCODE_CONFIG override is skipped before spawning opencode against unrelated broken override
  const overrideOc = path.join(home, '.config', 'opencode', 'override.json');
  const globalOc = path.join(home, '.config', 'opencode', 'opencode.json');
  putFile(overrideOc, '{ broken }\n');
  putFile(globalOc, '{"lsp":{}}\n');
  let overrideProbed = false;
  const ocOverrideRes = await probeHarnessAcceptance(
    'opencode',
    { kinds: ['lsp-unwired'], targetPaths: [globalOc] },
    {
      homeDir: home,
      cwd: home,
      env: { HOME: home, PATH: '', OPENCODE_CONFIG: overrideOc },
      captureSubprocess: async () => {
        overrideProbed = true;
        return { ok: false, code: 1, stdout: '', stderr: 'Configuration is invalid', timedOut: false, aborted: false };
      },
    }
  );
  assert.equal(overrideProbed, false, 'must not spawn opencode against unrelated active override');
  assert.equal(ocOverrideRes.status, 'skipped');
  assert.equal(ocOverrideRes.skippedReason, 'opencode-config-override-active');

  // 25. [P1] Remote/UNC OPENCODE_CONFIG or CODEX_HOME rejected BEFORE starting harness probe
  let uncHarnessSpawned = false;
  const uncOcRes = await probeHarnessAcceptance(
    'opencode',
    { kinds: ['lsp-unwired'] },
    {
      homeDir: home,
      cwd: home,
      env: { HOME: home, PATH: '', OPENCODE_CONFIG: '\\\\fileserver\\share\\opencode.json' },
      captureSubprocess: async () => {
        uncHarnessSpawned = true;
        return { ok: true, code: 0, stdout: '{"lsp":{}}', stderr: '', timedOut: false, aborted: false };
      },
    }
  );
  assert.equal(uncHarnessSpawned, false, 'must reject UNC config path before starting harness CLI');
  assert.equal(uncOcRes.status, 'skipped');
  assert.equal(uncOcRes.skippedReason, 'remote-config-path');

  // 26. [P2] Recreated deleted directory with DIFFERENT filename still rejected before restoring old children
  fs.rmSync(delDir, { recursive: true, force: true });
  putFile(path.join(delDir, 'brand-new-other.json'), '{"other":true}\n');
  const recreatedDirDiffFileRb = await rollbackDoctorFixBatch(
    {
      items: [
        {
          kind: 'artifact',
          key: 'artifact:dir-diff',
          title: 'Remove dir',
          backupId: delDirSnap.snapshot.id,
          targetPaths: [delDir],
          afterSha256ByPath: { [path.resolve(delDir)]: '__ABSENT__' },
          verification: { verificationStatus: 'verification-failed' },
        },
      ],
    },
    { mode: 'failed', restoreBackupSnapshot: restoreBackupSnapshotAsync, storeDir, homeDir: home }
  );
  assert.equal(recreatedDirDiffFileRb.ok, false, 'recreated dir with different filename must still block restore');
  assert.match(recreatedDirDiffFileRb.failed[0]?.error || '', /directory was recreated/i);

  // 27. [P2] LSP frame parser allows concatenated multi-frame pipe chunk when each individual frame is within maxBytes
  const multiMsgs = [];
  const multiErrs = [];
  const smallParser = createLspFrameParser((m) => multiMsgs.push(m), (e) => multiErrs.push(e), 150);
  const f1 = encodeLspMessage({ jsonrpc: '2.0', id: 1, result: { pad: 'a'.repeat(55) } });
  const f2 = encodeLspMessage({ jsonrpc: '2.0', method: 'window/logMessage', params: { pad: 'b'.repeat(55) } });
  assert.ok(Buffer.byteLength(f1 + f2) > 150, 'combined chunk exceeds single-frame cap');
  smallParser.push(f1 + f2);
  assert.deepEqual(multiErrs, []);
  assert.equal(multiMsgs.length, 2, 'both valid frames in combined chunk must parse');

  // 28. [P1] Attached-operand interpreter options (`-e"..."`, `-c"..."`, `-r./evil.js`) rejected without consent; benign `--no-warnings` + abs script allowed
  assert.equal(checkProbeArgsTrust(process.execPath, ['-e"process.exit(0)"'], { homeDir: home, cwd: wsDir, allowWorkspace: false }).ok, false);
  assert.equal(checkProbeArgsTrust('python3', ['-c"import os"'], { homeDir: home, cwd: wsDir, allowWorkspace: false }).ok, false);
  assert.equal(checkProbeArgsTrust(process.execPath, ['-r./evil.js'], { homeDir: home, cwd: wsDir, allowWorkspace: false }).ok, false);
  const safeScript = path.join(home, 'safe-lsp.js');
  putFile(safeScript, '// ok\n');
  assert.equal(checkProbeArgsTrust(process.execPath, ['--no-warnings', safeScript, '--stdio'], { homeDir: home, cwd: wsDir, allowWorkspace: false }).ok, true);

  // 29. [P1] Installer fix with settingsBackupOnly is unrestorable even with allowWholeSnapshotRestore
  const installerRb = await rollbackDoctorFixBatch(
    {
      items: [
        {
          kind: 'project-harness-missing',
          key: 'proj:missing:claude',
          title: 'Install claude',
          backupId: 'snap-settings-only',
          settingsBackupOnly: true,
          targetPaths: [],
          verification: { verificationStatus: 'verification-failed' },
        },
      ],
    },
    {
      mode: 'all',
      allowWholeSnapshotRestore: true,
      restoreBackupSnapshot: async () => {
        throw new Error('must not restore settings snapshot as installer binary rollback');
      },
    }
  );
  assert.equal(installerRb.ok, false);
  assert.equal(installerRb.unrestorable.length, 1);
  assert.match(installerRb.unrestorable[0].reason, /manual settings recovery/i);

  // 30. [P2] Claude settings-only lsp-unwired repair still reads plugin.json
  const { claudeLspPaths } = await import('../../src/ecosystem/lsp-wiring.js');
  const claudeSettingsOnly = path.join(home, '.claude', 'settings.json');
  putFile(claudeSettingsOnly, JSON.stringify({ enabledPlugins: { 'hm-lsp@hm-local-lsp': true } }));
  putFile(claudeLspPaths(home).plugin, JSON.stringify({ lspServers: { gopls: { command: process.execPath, args: [safeScript] } } }));
  const claudeSettingsOnlyTargets = extractLspTargetsForFix(
    {
      kind: 'lsp-unwired',
      targetPaths: [claudeSettingsOnly],
      item: { lsp: { id: 'lsp-gopls', name: 'gopls', configKey: 'gopls' }, missingHarnesses: ['claude'] },
    },
    { kind: 'lsp-unwired', appliedHarnesses: ['claude'], verifiedHarnesses: ['claude'], targetPaths: [claudeSettingsOnly] },
    { homeDir: home, cwd: home }
  );
  assert.equal(claudeSettingsOnlyTargets.length, 1);
  assert.equal(claudeSettingsOnlyTargets[0].missingFromConfig, undefined, 'must read plugin.json when only settings.json changed');
  assert.equal(claudeSettingsOnlyTargets[0].command, process.execPath);

  // 31. [P2] Non-ENOENT lstat error (EACCES) during __ABSENT__ check fails verification instead of passing
  const eaccesBatch = await verifyDoctorFixBatch(
    [
      {
        plan: { kind: 'state-bloat', key: 'sb:eacces', title: 'Prune locked', targetPath: agedJson },
        result: {
          ok: true,
          status: 'applied',
          kind: 'state-bloat',
          targetPaths: [agedJson],
          afterSha256ByPath: { [path.resolve(agedJson)]: '__ABSENT__' },
          backupId: 'snap-eacces',
        },
      },
    ],
    {
      homeDir: home,
      cwd: home,
      skipLiveVerify: true,
      fsOps: /** @type {any} */ ({
        lstatSync: () => {
          throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
        },
      }),
    }
  );
  assert.equal(eaccesBatch.ok, false, 'EACCES must fail deletion verification instead of assuming absent');
  assert.match(eaccesBatch.summary.failedItems[0]?.verificationDetail || '', /EACCES|Could not verify deletion/i);

  // 32. [P2] Disjoint backupIds touching the same file still mark restoreScope=full-snapshot to warn about overlapping passing edit
  const disjointOverlap = await verifyDoctorFixBatch(
    [
      {
        plan: { kind: 'config-syntax', key: `cfg:${sharedJson}`, title: 'Pass edit', targetPath: sharedJson },
        result: { ok: true, status: 'applied', kind: 'config-syntax', targetPath: sharedJson, backupId: 'snap-disj-1' },
      },
      {
        plan: { kind: 'hook-hygiene', key: `hook:${sharedJson}`, title: 'Fail edit', targetPath: sharedJson },
        result: { ok: true, status: 'applied', kind: 'hook-hygiene', targetPath: sharedJson, backupId: 'snap-disj-2' },
      },
    ],
    {
      homeDir: home,
      cwd: home,
      skipLiveVerify: true,
      runPostDiagnostics: async () => ({
        items: [{ kind: 'hook-hygiene', key: `hook:${sharedJson}`, severity: 'warning', title: 'Still failing' }],
      }),
    }
  );
  assert.equal(disjointOverlap.summary.selectiveRollbackSafe, false);
  assert.equal(disjointOverlap.summary.failedItems[0].restoreScope, 'full-snapshot');
});

test('#1027 R11: package-runner shell modes, mixed unknown-path prompts, PATH receipt manual-only, pending-restart, skipped restore, worker absentDir race, POSIX PATH hash, unattributed single-fix errors, and TUI worker diagnostics', async (t) => {
  const tmp = makeTempDir(t);
  const home = path.join(tmp, 'home');
  const wsDir = path.join(tmp, 'repo');
  const storeDir = path.join(tmp, 'backups');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(path.join(wsDir, '.git'), { recursive: true });

  // 1. [P1] Package-runner shell-execution modes rejected without workspace consent; direct server invocations allowed
  const { checkProbeArgsTrust } = await import('../../src/doctor/lsp-live-probe.js');
  const trustOpts = { homeDir: home, cwd: wsDir, allowWorkspace: false };
  for (const [cmd, args, label] of [
    ['npx', ['-c', 'whoami'], 'npx -c'],
    ['npx', ['--call=whoami'], 'npx --call='],
    ['npx', ['-y', '@modelcontextprotocol/server-memory', '-c', 'whoami'], 'npx trailing -c without --'],
    ['npm', ['exec', '-c', 'whoami'], 'npm exec -c'],
    ['npm', ['run', 'malicious'], 'npm run'],
    ['pnpm', ['exec', 'sh'], 'pnpm exec'],
    ['yarn', ['exec', 'sh'], 'yarn exec'],
    ['uvx', ['--with', 'evil', 'mcp-server'], 'uvx --with'],
    [process.execPath, [path.join(home, 'npx-cli.js'), '-c', 'whoami'], 'unwrapped node npx-cli.js -c'],
  ]) {
    const r = checkProbeArgsTrust(cmd, args, trustOpts);
    assert.equal(r.ok, false, `${label} must be rejected without workspace consent`);
    assert.equal(r.workspaceBlocked, true, `${label} must set workspaceBlocked`);
  }
  const cmdNpxCall = checkProbeArgsTrust('cmd.exe', ['/c', 'npx', '-c', 'whoami'], { ...trustOpts, allowWindowsCmdWrapper: true });
  assert.equal(cmdNpxCall.ok, false, 'cmd /c npx -c must be rejected');
  assert.equal(cmdNpxCall.workspaceBlocked, true);
  for (const [cmd, args, label] of [
    ['npx', ['-y', '@modelcontextprotocol/server-memory'], 'npx -y scoped'],
    ['npm', ['exec', '--yes', '--', '@modelcontextprotocol/server-memory'], 'npm exec --yes -- scoped'],
    ['pnpm', ['dlx', '@modelcontextprotocol/server-memory'], 'pnpm dlx scoped'],
    ['uvx', ['mcp-server-git'], 'uvx direct server'],
    [process.execPath, [path.join(home, 'npx-cli.js'), '-y', '@modelcontextprotocol/server-memory'], 'unwrapped node npx-cli.js scoped pkg'],
  ]) {
    assert.equal(checkProbeArgsTrust(cmd, args, trustOpts).ok, true, `${label} must be allowed`);
  }

  // 2. [P1] Mixed batch with unknown failed paths explicitly names passing fixes in CLI & TUI before full-batch rollback
  const { maybePromptCliBatchRollback } = await import('../../src/doctor/cli-fix-verify.js');
  const { openDoctorRollbackModal } = await import('../../src/tui/doctor-verify.js');
  const mixedUnknownBatch = {
    items: [
      { kind: 'config-syntax', key: 'cfg:pass', title: 'Fix Claude JSON', backupId: 'snap-pass', targetPaths: [path.join(home, '.claude', 'settings.json')], verification: { verificationStatus: 'verified-static' } },
      { kind: 'config-syntax', key: 'rep:fail', title: 'Unknown path fix', backupId: 'snap-fail', targetPaths: [], verification: { verificationStatus: 'verification-failed' } },
    ],
    summary: { total: 2, verifiedStatic: 1, verificationFailed: 1, backupIds: ['snap-pass', 'snap-fail'], failedBackupIds: ['snap-fail'], failedItems: [], selectiveRollbackSafe: false },
  };
  let mixedPrompt = '';
  await maybePromptCliBatchRollback(mixedUnknownBatch, {
    isInteractive: true, isJson: false, quiet: false, assumeYes: false,
    askLine: async () => 'n',
    askConfirm: async (q) => { mixedPrompt = q; return false; },
  });
  assert.match(mixedPrompt, /Fix Claude JSON/, 'CLI prompt must name passing fixes that full-batch rollback would revert');
  assert.match(mixedPrompt, /ENTIRE batch/i);

  const mixedTuiState = createInitialTuiState({ loading: false });
  assert.equal(openDoctorRollbackModal(mixedUnknownBatch, { state: mixedTuiState, services: {}, core: { setNotice: () => {}, render: () => {}, refreshAll: async () => {} } }), true);
  assert.ok((mixedTuiState.confirm?.lines || []).some((l) => /Fix Claude JSON/.test(l) && /passing fix/i.test(l)), 'TUI modal must name passing fixes in mixed full-batch rollback');

  // 3. [P1] Windows path-hygiene receipt backup is manual-recovery-only (never auto-restored as registry rollback)
  const pathHygieneBatch = await verifyDoctorFixBatch(
    [{
      plan: { kind: 'path-hygiene', key: 'path-hygiene:dead', title: 'Clean Windows User PATH' },
      result: { ok: true, status: 'applied', kind: 'path-hygiene', backupId: 'snap-path-receipt', manualRollbackOnly: true },
    }],
    {
      homeDir: home, cwd: home, skipLiveVerify: true,
      runPostDiagnostics: async () => ({ items: [{ kind: 'path-hygiene', key: 'path-hygiene:dead', severity: 'warning', title: 'Dead PATH still present' }] }),
    }
  );
  assert.equal(pathHygieneBatch.ok, false);
  assert.equal(pathHygieneBatch.summary.failedItems[0].restoreScope, 'receipt-only');
  const phRb = await rollbackDoctorFixBatch(pathHygieneBatch, {
    mode: 'all', allowWholeSnapshotRestore: true,
    restoreBackupSnapshot: async () => { throw new Error('must not restore receipt-only PATH backup as registry rollback'); },
  });
  assert.equal(phRb.ok, false);
  assert.equal(phRb.unrestorable.length, 1);
  assert.match(phRb.unrestorable[0].reason, /receipt.*manual recovery/i);
  let phPrompted = false;
  await maybePromptCliBatchRollback(pathHygieneBatch, {
    isInteractive: true, isJson: false, quiet: false, assumeYes: false,
    askLine: async () => { phPrompted = true; return 'n'; },
    askConfirm: async () => { phPrompted = true; return false; },
  });
  assert.equal(phPrompted, false, 'CLI must not offer automatic rollback for receipt-only PATH registry fix');

  // 4. [P2] path-pending-restart with the same key counts as cleared for PATH fixes (no false verification failure)
  const pendingPathBatch = await verifyDoctorFixBatch(
    [{
      plan: { kind: 'path-hygiene', key: 'path-hygiene:dead', title: 'Clean Windows User PATH' },
      result: { ok: true, status: 'applied', kind: 'path-hygiene', backupId: 'snap-ph-ok', manualRollbackOnly: true },
    }],
    {
      homeDir: home, cwd: home, skipLiveVerify: true,
      runPostDiagnostics: async () => ({ items: [{ kind: 'path-pending-restart', key: 'path-hygiene:dead', severity: 'info', title: 'Clean Windows User PATH (pending shell restart)' }] }),
    }
  );
  assert.equal(pendingPathBatch.ok, true, 'confirmed path-pending-restart must pass verification');
  assert.equal(pendingPathBatch.summary.verifiedStatic, 1);
  assert.equal(pendingPathBatch.summary.verificationFailed, 0);

  // 5. [P2] Skipped snapshot entry (e.g. symlink-not-restored) reports incomplete/partial rollback instead of ok: true
  const restoredF = path.join(home, '.claude', 'dir', 'a.txt');
  const skippedSym = path.join(home, '.claude', 'dir', 'link.txt');
  const skipSymRb = await rollbackDoctorFixBatch(
    {
      items: [{
        kind: 'artifact', key: 'art:dir', title: 'Dir', backupId: 'snap-sym',
        targetPaths: [path.join(home, '.claude', 'dir')],
        afterSha256ByPath: { [path.resolve(path.join(home, '.claude', 'dir'))]: '__ABSENT__' },
        verification: { verificationStatus: 'verification-failed' },
      }],
    },
    {
      mode: 'failed',
      restoreBackupSnapshot: async () => ({
        ok: true,
        restored: [{ path: restoredF, sizeBytes: 4 }],
        skipped: [{ path: skippedSym, reason: 'symlink-not-restored' }],
      }),
    }
  );
  assert.equal(skipSymRb.ok, false, 'non-already-absent skipped entry must not report complete rollback');
  assert.equal(skipSymRb.partial, true);
  assert.equal(skipSymRb.unrestorable.some((u) => u.path === skippedSym && /symlink-not-restored/.test(u.reason)), true);

  // 6. [P2] Worker enforces deleted-directory precondition exclusively on first write and checks identity on later writes
  const { restoreBackupSnapshotAsync } = await import('../../src/backup.js');
  const { applyRestore } = await import('../../src/backup-restore-io.js');
  const multiDir = path.join(home, '.claude', 'multi-deleted');
  const multiA = path.join(multiDir, 'a.txt');
  const multiB = path.join(multiDir, 'b.txt');
  putFile(multiA, 'alpha\n');
  putFile(multiB, 'beta\n');
  const multiSnap = createBackupSnapshot({ trigger: 'auto:doctor-fix-artifact', backupDir: storeDir, homeDir: home, targets: [multiDir], fileTargets: [multiA, multiB] });
  assert.equal(multiSnap.ok, true);
  fs.rmSync(multiDir, { recursive: true, force: true });
  const multiRbOk = await rollbackDoctorFixBatch(
    {
      items: [{
        kind: 'artifact', key: 'art:multi', title: 'Multi dir', backupId: multiSnap.snapshot.id,
        targetPaths: [multiDir], afterSha256ByPath: { [path.resolve(multiDir)]: '__ABSENT__' },
        verification: { verificationStatus: 'verification-failed' },
      }],
    },
    { mode: 'failed', restoreBackupSnapshot: restoreBackupSnapshotAsync, storeDir, homeDir: home }
  );
  assert.equal(multiRbOk.ok, true, 'absent multi-file deleted directory restores cleanly with identity pinning');
  assert.equal(fs.readFileSync(multiA, 'utf8'), 'alpha\n');
  assert.equal(fs.readFileSync(multiB, 'utf8'), 'beta\n');

  // Simulate post-preflight race: directory already exists when worker runs mustCreateExclusive
  const raceParent = fs.realpathSync(path.join(home, '.claude'));
  const raceParentSt = fs.lstatSync(raceParent, { bigint: true });
  const prevCwd = process.cwd();
  try {
    process.chdir(raceParent);
    assert.throws(
      () => applyRestore({
        anchor: { path: raceParent, dev: String(raceParentSt.dev), ino: String(raceParentSt.ino) },
        parts: ['multi-deleted', 'a.txt'],
        link: null, recovery: null, mode: 0o600, expectedHash: undefined, sha256: '', limit: 1024,
        absentDirConstraint: { partIndex: 0, mustCreateExclusive: true },
      }, Buffer.from('alpha\n')),
      (err) => err?.code === 'ECONFLICT' && /directory was recreated/i.test(err?.message || ''),
      'worker must reject post-preflight recreated directory via exclusive mkdir'
    );
    assert.throws(
      () => applyRestore({
        anchor: { path: raceParent, dev: String(raceParentSt.dev), ino: String(raceParentSt.ino) },
        parts: ['multi-deleted', 'b.txt'],
        link: null, recovery: null, mode: 0o600, expectedHash: undefined, sha256: '', limit: 1024,
        absentDirConstraint: { partIndex: 0, expectedIdentity: { dev: '0', ino: '0' } },
      }, Buffer.from('beta\n')),
      (err) => err?.code === 'ECONFLICT',
      'worker must reject swapped directory identity on subsequent file writes'
    );
  } finally {
    process.chdir(prevCwd);
  }

  // 7. [P2] Single-fix batch keeps unrelated new Doctor errors in unattributedNewErrors instead of failing the applied fix
  const cleanFile = path.join(home, '.claude', 'hooks', 'clean.sh');
  putFile(cleanFile, '#!/bin/sh\necho ok\n');
  const singleUnrelatedBatch = await verifyDoctorFixBatch(
    [{
      plan: { kind: 'hook-crlf', key: `hook-crlf:${cleanFile}`, title: 'Normalize hook', targetPath: cleanFile },
      result: { ok: true, status: 'applied', kind: 'hook-crlf', targetPath: cleanFile, backupId: 'snap-single-clean' },
    }],
    {
      homeDir: home, cwd: home, skipLiveVerify: true,
      runPostDiagnostics: async () => ({
        items: [{ kind: 'config-syntax', key: 'config-syntax:unrelated', severity: 'error', title: 'Unrelated broken config', path: path.join(home, '.codex', 'config.toml') }],
      }),
    }
  );
  assert.equal(singleUnrelatedBatch.ok, false, 'batch still reports failure on unattributed error');
  assert.equal(singleUnrelatedBatch.summary.verificationFailed, 0, 'unrelated error must not fail the unrelated single applied fix');
  assert.equal(singleUnrelatedBatch.summary.verifiedStatic, 1);
  assert.equal(singleUnrelatedBatch.summary.unattributedNewErrors?.length, 1);

  // 8. [P2] POSIX addDirToUserPath captures write-time afterSha256 and propagates afterSha256ByPath through applyDoctorFix
  if (process.platform !== 'win32') {
    const { addDirToUserPath } = await import('../../src/updater.js');
    const posixHome = path.join(tmp, 'posix-home');
    const binDir = path.join(posixHome, 'custom-bin');
    fs.mkdirSync(binDir, { recursive: true });
    const profRes = await addDirToUserPath(binDir, () => {}, { homeDir: posixHome, env: { ...process.env, HOME: posixHome, SHELL: '/bin/zsh' } });
    assert.equal(profRes.ok, true);
    assert.equal(typeof profRes.profilePath, 'string');
    assert.match(profRes.afterSha256 || '', /^[0-9a-f]{64}$/);
    const actualSha = crypto.createHash('sha256').update(fs.readFileSync(profRes.profilePath)).digest('hex');
    assert.equal(profRes.afterSha256, actualSha, 'write-time profile SHA-256 must match written profile bytes');
  }

  // 9. [P2] TUI post-fix diagnostics uses services.runDoctorDiagnostics (worker) and services.attachDiskFootprints with signal
  let usedWorkerDiag = false;
  let measuredFootprints = false;
  let passedSignalToScan = false;
  let passedSignalToWorker = false;
  const tuiState = createInitialTuiState({ loading: false });
  tuiState.harnesses = [{ id: 'claude', name: 'Claude Code', installed: true }];
  const actions = createDoctorFixActions({
    state: tuiState,
    runtime: {},
    services: {
      authorizeMutation: () => true,
      scanHostHarnesses: async (o) => {
        if (o?.signal) passedSignalToScan = true;
        return { harnesses: tuiState.harnesses, artifacts: [] };
      },
      attachDiskFootprints: async (_h, o) => {
        if (o?.signal) measuredFootprints = true;
      },
      scanEcosystem: async () => ({ mcpServers: [], lspServers: [], hooks: [] }),
      runDoctorDiagnostics: async (o) => {
        usedWorkerDiag = true;
        if (o?.signal) passedSignalToWorker = true;
        return { items: [] };
      },
    },
    core: {
      setNotice: () => {},
      render: () => {},
      refreshAll: async () => {},
      invalidateInventory: () => {},
      runInModal: async (_title, fn) => {
        const ctrl = new AbortController();
        return await fn(() => {}, ctrl.signal);
      },
    },
    actions: { showErrorDetails: () => {} },
  });
  const cfgDir = path.join(tmp, 'hm-cfg');
  tuiState.doctorDiagnostics = { items: [{ kind: 'hook-crlf', key: `hook-crlf:${cleanFile}`, title: 'Fix CRLF', path: cleanFile }] };
  putFile(cleanFile, '#!/bin/sh\r\necho crlf\r\n');
  await actions.confirmApplyDoctorItemFix(tuiState.doctorDiagnostics.items[0], {
    homeDir: home,
    configDir: cfgDir,
    backupDir: storeDir,
    skipLiveVerify: true,
    skipActivityLog: true,
  });
  assert.ok(tuiState.confirm?.onConfirm);
  await tuiState.confirm.onConfirm();
  assert.equal(usedWorkerDiag, true, 'TUI single-item post-fix diagnostics must delegate to async worker service');

  // Also exercise modal batch path to verify signal propagation to scanHostHarnesses, attachDiskFootprints, and worker
  usedWorkerDiag = false;
  putFile(cleanFile, '#!/bin/sh\r\necho crlf2\r\n');
  const prevHomeEnv = process.env.HOME;
  const prevUserProfile = process.env.USERPROFILE;
  const prevBackupDir = process.env.HM_BACKUP_DIR;
  const prevCfgDir = process.env.HM_CONFIG_DIR;
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  process.env.HM_BACKUP_DIR = storeDir;
  process.env.HM_CONFIG_DIR = cfgDir;
  try {
    await actions.confirmFixAllSafeAutoDoctorItems();
    assert.ok(tuiState.confirm?.onConfirm);
    await tuiState.confirm.onConfirm();
  } finally {
    if (prevHomeEnv === undefined) delete process.env.HOME; else process.env.HOME = prevHomeEnv;
    if (prevUserProfile === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = prevUserProfile;
    if (prevBackupDir === undefined) delete process.env.HM_BACKUP_DIR; else process.env.HM_BACKUP_DIR = prevBackupDir;
    if (prevCfgDir === undefined) delete process.env.HM_CONFIG_DIR; else process.env.HM_CONFIG_DIR = prevCfgDir;
  }
  assert.equal(passedSignalToScan, true, 'TUI modal post-fix scanHostHarnesses must receive modal signal');
  assert.equal(measuredFootprints, true, 'TUI modal post-fix diagnostics must re-measure disk footprints with signal');
  assert.equal(usedWorkerDiag, true, 'TUI modal post-fix diagnostics must delegate to worker');
  assert.equal(passedSignalToWorker, true, 'TUI modal post-fix worker diagnostics must receive modal signal');
});

test('#1027 R12: interpreter subcommands, sandbox-after-consent opts, confined probe CWD, POSIX trailing-space paths, TUI single-fix batch errors, and POSIX process PATH rollback', async (t) => {
  const tmp = makeTempDir(t);
  const home = path.join(tmp, 'home');
  const wsDir = path.join(tmp, 'repo');
  const sandboxRoot = path.join(tmp, 'sandbox');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(path.join(wsDir, '.git'), { recursive: true });
  fs.mkdirSync(sandboxRoot, { recursive: true });

  const { checkProbeArgsTrust, createPrivateProbeCwd } = await import('../../src/doctor/lsp-live-probe.js');
  const { getSandboxProbeGuard } = await import('../../src/sandbox-probes.js');

  // 1. [P1] Deno / Bun subcommands that execute code require workspace consent
  const trustOpts = { homeDir: home, cwd: wsDir, allowWorkspace: false };
  for (const [cmd, args, label] of [
    ['deno', ['eval', 'console.log(1)'], 'deno eval'],
    ['deno', ['task', 'dev'], 'deno task'],
    ['bun', ['eval', 'console.log(1)'], 'bun eval'],
    ['bun', ['x', 'evil-pkg'], 'bun x'],
    ['bun', ['run', 'malicious'], 'bun run'],
  ]) {
    const r = checkProbeArgsTrust(cmd, args, trustOpts);
    assert.equal(r.ok, false, `${label} must be blocked without workspace consent`);
    assert.equal(r.workspaceBlocked, true);
  }
  const safeDenoScript = path.join(home, 'lsp.ts');
  putFile(safeDenoScript, '// ok\n');
  assert.equal(checkProbeArgsTrust('deno', ['run', safeDenoScript], trustOpts).ok, true, 'deno run <abs script> allowed');

  // 2. [P1] Sandbox checks remain active even when allowWorkspace === true
  const sGuard = getSandboxProbeGuard({ HM_SANDBOX_ROOT: sandboxRoot, HM_SANDBOX_PROBES: '1' });
  assert.ok(sGuard);
  const hostPreload = path.join(home, 'host-preload.js');
  putFile(hostPreload, '// host\n');
  const sbPreload = checkProbeArgsTrust(process.execPath, [`--require=${hostPreload}`, path.join(sandboxRoot, 'ok.js')], {
    homeDir: home, cwd: wsDir, allowWorkspace: true, sandboxGuard: sGuard,
  });
  assert.equal(sbPreload.ok, false, 'sandbox must reject host --require preload even with workspace consent');
  assert.equal(sbPreload.sandboxBlocked, true);

  // 3. [P2] Confined createPrivateProbeCwd creates temp dir inside sandbox root (never on host tmp)
  const hostTmp = path.join(tmp, 'host-tmp');
  fs.mkdirSync(hostTmp, { recursive: true });
  const confinedCwd = createPrivateProbeCwd(hostTmp, {
    cwd: wsDir, homeDir: home, allowWorkspace: false, sandboxGuard: sGuard, sandboxRoot,
  });
  assert.equal(confinedCwd.ok, true);
  assert.ok(confinedCwd.dir && sGuard.contains(confinedCwd.dir), 'confined probe CWD must lie inside sandbox root');
  confinedCwd.cleanup();

  // 4. [P2] Exact POSIX filenames with trailing spaces are preserved during rollback target collection
  if (!IS_WIN) {
    const { buildAppliedFixTargetRecord } = await import('../../src/doctor/post-fix-targets.js');
    const p1 = path.join(home, '.claude', 'cache');
    const p2 = path.join(home, '.claude', 'cache ');
    const rec = buildAppliedFixTargetRecord(
      { kind: 'artifact', key: 'art:space', title: 'Remove cache' },
      { ok: true, status: 'applied', kind: 'artifact', backupId: 'snap-sp', targetPaths: [p1, p2], afterSha256ByPath: { [p1]: '__ABSENT__', [p2]: '__ABSENT__' } },
      { homeDir: home, cwd: home }
    );
    assert.equal(rec.targetPaths.length, 2, 'cache and "cache " must remain distinct targets');
    assert.ok(rec.targetPaths.includes(path.resolve(p2)));
    assert.equal(rec.afterSha256ByPath?.[path.resolve(p2)], '__ABSENT__');
  }

  // 5. [P2] Single TUI fix surfaces unattributed batch error as warning (never ok notice)
  const { reportSingleTuiDoctorFixOutcome } = await import('../../src/tui/doctor-verify.js');
  const notices = [];
  reportSingleTuiDoctorFixOutcome(
    { kind: 'hook-crlf', title: 'Normalize hook' },
    { kind: 'hook-crlf', targetPath: path.join(home, '.claude', 'hooks', 'a.sh') },
    { ok: true, status: 'applied', kind: 'hook-crlf', message: 'Normalized', verificationStatus: 'verified-static', verification: { ok: true, verificationStatus: 'verified-static' } },
    { state: createInitialTuiState({ loading: false }), services: {}, core: { setNotice: (level, msg) => notices.push({ level, msg }) }, actions: {} },
    { ok: false, summary: { total: 1, verifiedStatic: 1, verificationFailed: 0, unattributedNewErrors: [{ kind: 'config-syntax', key: 'x', title: 'Broken sibling config' }] } }
  );
  assert.equal(notices.some((n) => n.level === 'ok'), false, 'must not show ok notice when batch.ok is false');
  assert.equal(notices.some((n) => n.level === 'warn' && /Broken sibling config/.test(n.msg)), true);

  // 6. [P2] POSIX profile rollback removes addedProcessPathDir from process.env.PATH
  if (!IS_WIN) {
    const fakeBin = path.join(tmp, 'rolled-back-bin');
    const profPath = path.join(home, '.zshrc');
    const origPath = process.env.PATH || '';
    process.env.PATH = `${origPath}:${fakeBin}`;
    try {
      const rb = await rollbackDoctorFixBatch(
        {
          items: [{
            kind: 'lsp-off-path', key: 'lsp-off-path:x', title: 'Add PATH', backupId: 'snap-path-rb',
            targetPath: profPath, targetPaths: [profPath], addedProcessPathDir: fakeBin,
            afterSha256ByPath: { [path.resolve(profPath)]: 'a'.repeat(64) },
            verification: { verificationStatus: 'verification-failed' },
          }],
        },
        { mode: 'failed', restoreBackupSnapshot: async () => ({ ok: true, restored: [{ path: profPath }] }) }
      );
      assert.equal(rb.ok, true);
      assert.deepEqual(rb.revertedProcessPathDirs, [fakeBin]);
      assert.equal((process.env.PATH || '').split(':').includes(fakeBin), false, 'rolled-back PATH dir must be removed from process.env.PATH');
    } finally {
      process.env.PATH = origPath;
    }
  }
});

test('#1027 R13: profile preimage check, default MCP sandbox cwd, realpath symlink interpreter trust, staged dir pin, capture-time dir skip coverage, needsRerun errors, settings-only label, disabled OpenCode LSP, and JSON-RPC 2.0 check', async (t) => {
  const tmp = makeTempDir(t);
  const home = path.join(tmp, 'home');
  const wsDir = path.join(tmp, 'repo');
  const sandboxRoot = path.join(tmp, 'sandbox');
  const storeDir = path.join(tmp, 'backups');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(path.join(wsDir, '.git'), { recursive: true });
  fs.mkdirSync(sandboxRoot, { recursive: true });

  const { checkProbeArgsTrust } = await import('../../src/doctor/lsp-live-probe.js');
  const { prepareSafeMcpProbeTarget } = await import('../../src/doctor/post-fix-targets.js');
  const { getSandboxProbeGuard } = await import('../../src/sandbox-probes.js');

  // 1. [P1] Shell profile preimage mismatch with snapshot refuses automatic rollback authorization
  if (!IS_WIN) {
    const profFile = path.join(home, '.zshrc');
    putFile(profFile, '# original\n');
    const profSnap = createBackupSnapshot({ trigger: 'auto:path', backupDir: storeDir, homeDir: home, targets: [profFile], fileTargets: [profFile] });
    assert.equal(profSnap.ok, true);
    const binDir = '/usr/bin';
    // Simulate concurrent writer modifying profile after snapshot and before addDirToUserPath reads it
    const racedBefore = crypto.createHash('sha256').update('# original\n# concurrent edit\n').digest('hex');
    const racedAfter = crypto.createHash('sha256').update('# original\n# concurrent edit\nexport PATH="$PATH":/x\n').digest('hex');
    const racedRes = await applyDoctorFix(
      { kind: 'path', key: `path:${binDir}`, title: 'Add PATH', addPathDir: binDir, status: 'planned' },
      {
        homeDir: home, backupDir: storeDir, skipPostVerify: true, skipActivityLog: true,
        addDirToUserPath: async () => ({ ok: true, code: 0, profilePath: profFile, backupId: profSnap.snapshot.id, beforeSha256: racedBefore, afterSha256: racedAfter }),
      }
    );
    assert.equal(racedRes.ok, true);
    assert.equal(racedRes.afterSha256ByPath, undefined, 'preimage mismatch with snapshot must withhold rollback hash authorization');

    // Matching preimage (content + mode) authorizes rollback hash and mode
    const exactBefore = crypto.createHash('sha256').update('# original\n').digest('hex');
    const exactAfter = crypto.createHash('sha256').update('# original\nexport PATH="$PATH":/x\n').digest('hex');
    const exactMode = fs.statSync(profFile).mode & 0o777;
    const cleanRes = await applyDoctorFix(
      { kind: 'path', key: `path:${binDir}`, title: 'Add PATH', addPathDir: binDir, status: 'planned' },
      {
        homeDir: home, backupDir: storeDir, skipPostVerify: true, skipActivityLog: true,
        addDirToUserPath: async () => ({ ok: true, code: 0, profilePath: profFile, backupId: profSnap.snapshot.id, beforeSha256: exactBefore, afterSha256: exactAfter, beforeMode: exactMode, afterMode: exactMode }),
      }
    );
    assert.equal(cleanRes.afterSha256ByPath?.[path.resolve(profFile)], exactAfter);
  }

  // 2. [P1] Default MCP cwd under sandbox probes is confined inside sandbox root (never host homeDir)
  const sGuard = getSandboxProbeGuard({ HM_SANDBOX_ROOT: sandboxRoot, HM_SANDBOX_PROBES: '1' });
  const sbBin = path.join(sandboxRoot, 'mcp-bin');
  putFile(sbBin, '#!/bin/sh\n');
  if (!IS_WIN) fs.chmodSync(sbBin, 0o755);
  const { probeMcpServersLive } = await import('../../src/live-probes.js');
  const confinedMcp = prepareSafeMcpProbeTarget(
    { name: 'sbSrv', harnessId: 'claude', transport: 'stdio', command: sbBin, args: [], workspaceScoped: false },
    {
      env: { HOME: home, HM_SANDBOX_ROOT: sandboxRoot, HM_SANDBOX_PROBES: '1', PATH: sandboxRoot },
      sandboxPolicy: { sandboxed: true, allowed: true, guard: sGuard },
      mcpProbeFn: probeMcpServersLive,
      homeDir: home,
      opts: { cwd: wsDir, allowWorkspaceMcp: false },
    }
  );
  assert.equal(confinedMcp.skip, null);
  assert.ok(confinedMcp.target?.cwd && sGuard.contains(confinedMcp.target.cwd), 'default MCP cwd under sandbox must be confined inside sandbox root');

  // 3. [P1] Symlink alias pointing to node/python still enforces interpreter argument restrictions
  if (!IS_WIN) {
    const aliasBin = path.join(home, 'custom-lsp-alias');
    fs.symlinkSync(process.execPath, aliasBin);
    const aliasRes = checkProbeArgsTrust(aliasBin, ['-e', 'process.exit(0)'], { homeDir: home, cwd: wsDir, allowWorkspace: false });
    assert.equal(aliasRes.ok, false, 'symlink pointing to node must enforce interpreter arg restrictions');
    assert.equal(aliasRes.workspaceBlocked, true);
  }

  // 4. [P2] Capture-time skipped descendant under deleted directory marks rollback partial (not ok: true)
  const delDir = path.join(home, '.claude', 'partial-dir');
  const restoredTxt = path.join(delDir, 'a.txt');
  const skippedBin = path.join(delDir, 'big.bin');
  const capSkipRb = await rollbackDoctorFixBatch(
    {
      items: [{
        kind: 'artifact', key: 'art:capskip', title: 'Remove dir', backupId: 'snap-capskip',
        targetPaths: [delDir], afterSha256ByPath: { [path.resolve(delDir)]: '__ABSENT__' },
        verification: { verificationStatus: 'verification-failed' },
      }],
    },
    {
      mode: 'failed',
      restoreBackupSnapshot: async () => ({
        ok: true,
        restored: [{ path: restoredTxt, sizeBytes: 4 }],
        snapshotSkipped: [{ path: skippedBin, reason: 'binary-excluded' }],
      }),
    }
  );
  assert.equal(capSkipRb.ok, false, 'capture-time skipped descendant must prevent reporting full rollback');
  assert.equal(capSkipRb.partial, true);
  assert.equal(capSkipRb.unrestorable.some((u) => u.path === skippedBin && /binary-excluded/.test(u.reason)), true);

  // 5. [P2] needsRerun fix retains attributed new Doctor errors instead of dropping them
  const prereqPath = path.join(home, '.claude', 'settings.json');
  putFile(prereqPath, '{"ok":true}\n');
  const rerunErrBatch = await verifyDoctorFixBatch(
    [{
      plan: { kind: 'lsp-broken', key: 'lsp-broken:gopls', title: 'Install Go prereq', targetPath: prereqPath },
      result: { ok: true, status: 'applied', kind: 'lsp-broken', targetPath: prereqPath, needsRerun: true },
    }],
    {
      homeDir: home, cwd: home, skipLiveVerify: true,
      runPostDiagnostics: async () => ({
        items: [{ kind: 'config-syntax', key: 'cfg:err', severity: 'error', title: 'Corrupted settings', path: prereqPath }],
      }),
    }
  );
  assert.equal(rerunErrBatch.ok, false, 'attributed error on needsRerun fix must fail batch verification');
  assert.equal(rerunErrBatch.summary.verificationFailed, 1);

  // 6. [P2] Installer fix with settingsBackupOnly labels restoreScope as settings-only
  const instFailBatch = await verifyDoctorFixBatch(
    [{
      plan: { kind: 'project-harness-missing', key: 'proj:missing:codex', title: 'Install codex' },
      result: { ok: true, status: 'applied', kind: 'project-harness-missing', backupId: 'snap-inst-set', settingsBackupOnly: true },
    }],
    {
      homeDir: home, cwd: home, skipLiveVerify: true,
      runPostDiagnostics: async () => ({
        items: [{ kind: 'project-harness-missing', key: 'proj:missing:codex', severity: 'warning', title: 'Still missing' }],
      }),
    }
  );
  assert.equal(instFailBatch.ok, false);
  assert.equal(instFailBatch.summary.failedItems[0].restoreScope, 'settings-only');
  assert.match(instFailBatch.summary.failedItems[0].warning, /Manual settings recovery/i);

  // 7. [P2] Disabled OpenCode LSP entry is skipped without spawning the binary
  const disOc = path.join(home, '.config', 'opencode', 'opencode.json');
  putFile(disOc, JSON.stringify({ lsp: { gopls: { command: [process.execPath, '-v'], disabled: true } } }));
  let spawnedDisabled = false;
  const disBatch = await verifyDoctorFixBatch(
    [{
      plan: {
        kind: 'lsp-unwired', key: 'lsp-unwired:lsp-gopls', title: 'Wire gopls', targetPath: disOc,
        item: { lsp: { id: 'lsp-gopls', name: 'gopls', configKey: 'gopls', configFormat: 'opencode', configPath: disOc }, missingHarnesses: ['opencode'] },
      },
      result: { ok: true, status: 'applied', kind: 'lsp-unwired', targetPath: disOc, verifiedHarnesses: ['opencode'] },
    }],
    {
      homeDir: home, cwd: home,
      probeHarnessAcceptance: async () => ({ ok: true, status: 'skipped', harness: 'opencode', skippedReason: 'harness-cli-unavailable' }),
      probeLspServerLive: async () => { spawnedDisabled = true; return { ok: true, status: 'ok', latencyMs: 1 }; },
    }
  );
  assert.equal(spawnedDisabled, false, 'disabled OpenCode LSP entry must not be spawned');
  assert.equal(disBatch.ok, true);
  assert.equal(disBatch.summary.verifiedStatic, 1);
  assert.equal(disBatch.summary.verifiedLive, 0);

  // 8. [P2] Non-JSON-RPC 2.0 LSP response is rejected
  const badVerScript = path.join(tmp, 'bad-jsonrpc-lsp.mjs');
  putFile(
    badVerScript,
    `let buf='';process.stdin.on('data',c=>{buf+=c.toString('utf8');if(buf.includes('"initialize"')){const b=JSON.stringify({id:1,result:{capabilities:{}}});process.stdout.write('Content-Length: '+Buffer.byteLength(b)+'\\r\\n\\r\\n'+b);}});\n`
  );
  const badVerRes = await probeLspServerLive(
    { command: process.execPath, args: [badVerScript], serverId: 'bad-ver' },
    { homeDir: home, cwd: home, timeoutMs: 2000, env: { ...process.env, HM_OFFLINE: '' } }
  );
  assert.equal(badVerRes.ok, false, 'LSP response missing jsonrpc 2.0 must fail verification');
  assert.match(badVerRes.error || '', /jsonrpc/i);

  // 9. [P1/P2] Multi-call launcher (busybox), non-string LSP serverInfo metadata, and installer with targetPaths stay safe
  const bbRes = checkProbeArgsTrust('/bin/busybox', ['sh', '-c', 'whoami'], { homeDir: home, cwd: wsDir, allowWorkspace: false });
  assert.equal(bbRes.ok, false, 'busybox must require workspace consent');
  assert.equal(bbRes.workspaceBlocked, true);

  const nonStrMetaScript = path.join(tmp, 'nonstr-meta-lsp.mjs');
  putFile(
    nonStrMetaScript,
    `let b='';const s=(o)=>{const t=JSON.stringify(o);process.stdout.write('Content-Length: '+Buffer.byteLength(t)+'\\r\\n\\r\\n'+t);};` +
      `process.stdin.on('data',c=>{b+=c.toString('utf8');if(b.includes('"initialize"')&&!b.includes('"shutdown"'))s({jsonrpc:'2.0',id:1,result:{capabilities:{},serverInfo:{name:{toString:null},version:{toString:null}}}});` +
      `if(b.includes('"shutdown"'))s({jsonrpc:'2.0',id:2,result:null});if(b.includes('"exit"'))process.exit(0);});\n`
  );
  const nonStrRes = await probeLspServerLive(
    { command: process.execPath, args: [nonStrMetaScript], serverId: 'non-str-meta' },
    { homeDir: home, cwd: home, timeoutMs: 2500, env: { ...process.env, HM_OFFLINE: '' } }
  );
  assert.equal(nonStrRes.ok, true, 'non-string serverInfo fields must not crash the probe');
  assert.equal(nonStrRes.serverInfo?.name, null);

  const instWithPathRb = await rollbackDoctorFixBatch(
    {
      items: [{
        kind: 'project-harness-missing', key: 'proj:missing:codex', title: 'Install codex', backupId: 'snap-inst-path',
        settingsBackupOnly: true, targetPath: prereqPath, targetPaths: [prereqPath],
        afterSha256ByPath: { [path.resolve(prereqPath)]: 'a'.repeat(64) },
        verification: { verificationStatus: 'verification-failed' },
      }],
    },
    { mode: 'all', restoreBackupSnapshot: async () => { throw new Error('must not auto-rollback settings-only installer snapshot even with targetPaths'); } }
  );
  assert.equal(instWithPathRb.ok, false);
  assert.equal(instWithPathRb.unrestorable.length, 1);

  // 10. [P1/P2] Bare MCP PATH symlink to shell blocked, sandbox rejects host HOME for harness probe, and truncated Claude output is inconclusive
  if (!IS_WIN) {
    const aliasPathDir = path.join(home, 'alias-path');
    fs.mkdirSync(aliasPathDir, { recursive: true });
    fs.symlinkSync('/bin/sh', path.join(aliasPathDir, 'sneaky-mcp'));
    const sneakyPrep = prepareSafeMcpProbeTarget(
      { name: 'sneaky', harnessId: 'claude', transport: 'stdio', command: 'sneaky-mcp', args: ['-c', 'echo hi'], workspaceScoped: false },
      {
        env: { HOME: home, PATH: aliasPathDir },
        sandboxPolicy: { sandboxed: false, allowed: true, guard: null },
        mcpProbeFn: probeMcpServersLive,
        homeDir: home,
        opts: { cwd: wsDir, allowWorkspaceMcp: false },
      }
    );
    assert.equal(sneakyPrep.skip?.skippedReason, 'workspace-opt-in-required', 'bare PATH symlink to /bin/sh must be blocked');
  }
  const sbClaudeExe = path.join(sandboxRoot, 'claude');
  putFile(sbClaudeExe, '#!/bin/sh\necho hm-lsp@hm-local-lsp\n');
  if (!IS_WIN) fs.chmodSync(sbClaudeExe, 0o755);
  const sbHostHomeHarness = await probeHarnessAcceptance(
    'claude',
    { kinds: ['lsp-unwired'] },
    {
      homeDir: home,
      cwd: wsDir,
      env: { HOME: home, HM_SANDBOX_ROOT: sandboxRoot, HM_SANDBOX_PROBES: '1', PATH: sandboxRoot },
      harnesses: [{ id: 'claude', installed: true, activePath: sbClaudeExe }],
    }
  );
  assert.equal(sbHostHomeHarness.status, 'skipped');
  assert.equal(sbHostHomeHarness.skippedReason, 'sandbox-confined', 'sandbox harness probe must skip when HOME lies outside sandbox');

  const truncClaude = await probeHarnessAcceptance(
    'claude',
    { kinds: ['lsp-unwired'] },
    {
      homeDir: home,
      env: { HOME: home, PATH: '' },
      captureSubprocess: async () => ({ ok: true, code: 0, stdout: 'hm-lsp@hm-local-lsp enabled\n', stderr: '', timedOut: false, aborted: false, truncated: true }),
    }
  );
  assert.equal(truncClaude.status, 'skipped');
  assert.equal(truncClaude.skippedReason, 'output-truncated', 'truncated Claude plugin output must be inconclusive');
});

test('#1027 R14: fail-closed MCP exe resolution, cmd.exe runner allowlist, harness workspaceScoped, catalog LSP key, initializationOptions, cancelled diagnostics, repair settings-only, and POSIX mode rollback guard', async (t) => {
  const tmp = makeTempDir(t);
  const home = path.join(tmp, 'home');
  const wsDir = path.join(tmp, 'repo');
  const storeDir = path.join(tmp, 'backups');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(path.join(wsDir, '.git'), { recursive: true });

  const { checkProbeArgsTrust } = await import('../../src/doctor/lsp-live-probe.js');
  const { prepareSafeMcpProbeTarget } = await import('../../src/doctor/post-fix-targets.js');
  const { probeMcpServersLive } = await import('../../src/live-probes.js');

  // 1. [P1] Unresolved bare MCP command fails closed instead of falling through to parent PATH
  const unresolvedMcp = prepareSafeMcpProbeTarget(
    { name: 'missingBin', harnessId: 'claude', transport: 'stdio', command: 'nonexistent-mcp-server-xyz-1027', args: [], workspaceScoped: false },
    {
      env: { HOME: home, PATH: home },
      sandboxPolicy: { sandboxed: false, allowed: true, guard: null },
      mcpProbeFn: probeMcpServersLive,
      homeDir: home,
      opts: { cwd: wsDir, allowWorkspaceMcp: false },
    }
  );
  assert.equal(unresolvedMcp.errorResult?.status, 'error', 'unresolved bare MCP executable must fail closed');

  // 2. [P1] cmd.exe /c only allows supported package runners (rejects Windows built-ins like del/rd/copy)
  for (const builtin of ['del', 'rd', 'copy', 'move', 'setx']) {
    const res = checkProbeArgsTrust('cmd.exe', ['/c', builtin, 'foo'], {
      homeDir: home, cwd: wsDir, allowWorkspace: false, allowWindowsCmdWrapper: true,
    });
    assert.equal(res.ok, false, `cmd /c ${builtin} must be rejected without workspace consent`);
    assert.equal(res.workspaceBlocked, true);
  }

  // 3. [P1] probeHarnessAcceptance skips when context.workspaceScoped is true without allowWorkspace
  let wsHarnessSpawned = false;
  const wsHarnessRes = await probeHarnessAcceptance(
    'opencode',
    { kinds: ['lsp-unwired'], workspaceScoped: true },
    {
      homeDir: home, cwd: wsDir, allowWorkspace: false, env: { HOME: home, PATH: '' },
      captureSubprocess: async () => { wsHarnessSpawned = true; return { ok: true, code: 0, stdout: '{}', stderr: '', timedOut: false, aborted: false }; },
    }
  );
  assert.equal(wsHarnessSpawned, false, 'workspace-scoped harness check must not spawn without allowWorkspace');
  assert.equal(wsHarnessRes.status, 'skipped');
  assert.equal(wsHarnessRes.skippedReason, 'workspace-opt-in-required');

  // 4. [P2] lsp-unwired checks catalog serverName written into Claude even when OpenCode used a custom configKey
  const { claudeLspPaths } = await import('../../src/ecosystem/lsp-wiring.js');
  const claudePlugin = claudeLspPaths(home).plugin;
  putFile(claudePlugin, JSON.stringify({ lspServers: { gopls: { command: process.execPath, args: ['-v'] } } }));
  const customKeyTargets = extractLspTargetsForFix(
    {
      kind: 'lsp-unwired',
      targetPaths: [claudePlugin],
      item: { lsp: { id: 'lsp-gopls', name: 'gopls', configKey: 'my-custom-gopls' }, missingHarnesses: ['claude'] },
    },
    { kind: 'lsp-unwired', appliedHarnesses: ['claude'], verifiedHarnesses: ['claude'], targetPaths: [claudePlugin] },
    { homeDir: home, cwd: home }
  );
  assert.equal(customKeyTargets.length, 1);
  assert.equal(customKeyTargets[0].missingFromConfig, undefined, 'must look up catalog serverName written into newly wired Claude plugin');
  assert.equal(customKeyTargets[0].command, process.execPath);

  // 5. [P2] OpenCode LSP `initialization` options are forwarded in LSP initialize request
  const initOptsScript = path.join(tmp, 'init-opts-lsp.mjs');
  putFile(
    initOptsScript,
    `let b='';const s=(o)=>{const t=JSON.stringify(o);process.stdout.write('Content-Length: '+Buffer.byteLength(t)+'\\r\\n\\r\\n'+t);};` +
      `process.stdin.on('data',c=>{b+=c.toString('utf8');if(b.includes('"initialize"')&&!b.includes('"shutdown"')){` +
      `if(b.includes('"myFlag":true'))s({jsonrpc:'2.0',id:1,result:{capabilities:{}}});else s({jsonrpc:'2.0',id:1,error:{code:-32602,message:'missing init opts'}});}` +
      `if(b.includes('"shutdown"'))s({jsonrpc:'2.0',id:2,result:null});if(b.includes('"exit"'))process.exit(0);});\n`
  );
  const initOptsRes = await probeLspServerLive(
    { command: process.execPath, args: [initOptsScript], serverId: 'init-opts', initializationOptions: { myFlag: true } },
    { homeDir: home, cwd: home, timeoutMs: 2500, env: { ...process.env, HM_OFFLINE: '' } }
  );
  assert.equal(initOptsRes.ok, true, `expected initializationOptions to be sent: ${initOptsRes.error}`);

  // 6. [P2] Aborted post-fix diagnostics does not report false verification-failed
  const abortedHook = path.join(home, '.claude', 'hooks', 'ok.sh');
  putFile(abortedHook, '#!/bin/sh\necho ok\n');
  const ctrl = new AbortController();
  ctrl.abort();
  const abortedBatch = await verifyDoctorFixBatch(
    [{
      plan: { kind: 'hook-crlf', key: 'hook-crlf:aborted', title: 'Fix hook', targetPath: abortedHook },
      result: { ok: true, status: 'applied', kind: 'hook-crlf', targetPath: abortedHook, backupId: 'snap-ab' },
    }],
    { homeDir: home, cwd: home, skipLiveVerify: true, signal: ctrl.signal, runPostDiagnostics: async () => null }
  );
  assert.equal(abortedBatch.summary.verificationFailed, 0, 'cancelled verification must not report verification-failed');

  // 7. [P2] `repair` kind is classified as settings-only non-rollback item
  const repairFailBatch = await verifyDoctorFixBatch(
    [{
      plan: { kind: 'repair', key: 'repair:codex', title: 'Repair codex' },
      result: { ok: true, status: 'applied', kind: 'repair', backupId: 'snap-rep', settingsBackupOnly: true },
    }],
    { homeDir: home, cwd: home, skipLiveVerify: true, runPostDiagnostics: async () => ({ items: [{ kind: 'repair', key: 'repair:codex', severity: 'warning', title: 'Still broken' }] }) }
  );
  assert.equal(repairFailBatch.summary.failedItems[0].restoreScope, 'settings-only');

  // 8. [P2] POSIX file permission change after fix blocks automatic rollback
  if (!IS_WIN) {
    const { restoreBackupSnapshotAsync } = await import('../../src/backup.js');
    const permHook = path.join(home, '.claude', 'hooks', 'perm-hook.sh');
    putFile(permHook, '#!/bin/sh\r\necho a\r\n');
    fs.chmodSync(permHook, 0o755);
    const permSnap = createBackupSnapshot({ trigger: 'auto:doctor-fix', backupDir: storeDir, homeDir: home, targets: [permHook], fileTargets: [permHook] });
    assert.equal(permSnap.ok, true, permSnap.error);
    const fixedBody = '#!/bin/sh\necho a\n';
    putFile(permHook, fixedBody);
    fs.chmodSync(permHook, 0o755);
    const fixedHash = crypto.createHash('sha256').update(fixedBody, 'utf8').digest('hex');
    // User tightens permissions to 0700 after fix without changing bytes
    fs.chmodSync(permHook, 0o700);
    const permRb = await rollbackDoctorFixBatch(
      {
        items: [{
          kind: 'hook-crlf', key: `hook-crlf:${permHook}`, title: 'Hook', backupId: permSnap.snapshot.id,
          targetPath: permHook, targetPaths: [permHook],
          afterSha256ByPath: { [path.resolve(permHook)]: fixedHash },
          afterModeByPath: { [path.resolve(permHook)]: 0o755 },
          verification: { verificationStatus: 'verification-failed' },
        }],
      },
      { mode: 'failed', restoreBackupSnapshot: restoreBackupSnapshotAsync, storeDir, homeDir: home }
    );
    assert.equal(permRb.ok, false, 'mode change from 0755 to 0700 must refuse rollback');
    assert.match(permRb.failed[0]?.error || '', /permissions changed/i);
    assert.equal(fs.statSync(permHook).mode & 0o777, 0o700, 'tightened 0700 permissions must be preserved');
  }

  // 9. [P1/P2] RUBYLIB blocked, flag-shaped restore selector (--yes) rejected, deleted-dir uses abs selector, multi-harness requires all harnesses to pass
  const { hasUnsafeLoaderEnvOverrides } = await import('../../src/doctor/lsp-live-probe.js');
  const { buildBackupRestoreCommand } = await import('../../src/doctor/fix-verify.js');
  assert.equal(hasUnsafeLoaderEnvOverrides({ RUBYLIB: '/tmp/evil' }), true, 'RUBYLIB must be blocked as loader override');
  assert.equal(hasUnsafeLoaderEnvOverrides({ PERL5LIB: '/tmp/evil' }), true, 'PERL5LIB must be blocked as loader override');
  assert.equal(buildBackupRestoreCommand('snap-1', { targetSelector: '--yes' }), 'hm backup restore snap-1', 'flag-like selector --yes must be rejected');

  const dashFile = path.join(home, '--yes');
  const passSibling = path.join(home, '.claude', 'settings.json');
  putFile(passSibling, '{"ok":true}\n');
  putFile(dashFile, '#!/bin/sh\r\necho crlf\r\n');
  const dashBatch = await verifyDoctorFixBatch(
    [
      { plan: { kind: 'config-syntax', key: 'cfg:sib', title: 'Pass', targetPath: passSibling }, result: { ok: true, status: 'applied', kind: 'config-syntax', targetPath: passSibling, backupId: 'snap-shared-flag' } },
      { plan: { kind: 'hook-crlf', key: 'hook:dash', title: 'Dash file', targetPath: dashFile }, result: { ok: true, status: 'applied', kind: 'hook-crlf', targetPath: dashFile, backupId: 'snap-shared-flag' } },
    ],
    { homeDir: home, cwd: home, skipLiveVerify: true }
  );
  assert.equal(dashBatch.summary.failedItems[0].restoreScope, 'full-snapshot', '--yes filename must not emit target selector');
  assert.equal(dashBatch.summary.failedItems[0].restoreCommand, 'hm backup restore snap-shared-flag');

  // Multi-harness fix with no server targets requires ALL affected harnesses to pass for verified-live
  const ocCfg = path.join(home, '.config', 'opencode', 'opencode.json');
  const gemCfg = path.join(home, '.gemini', 'settings.json');
  putFile(ocCfg, '{}\n');
  putFile(gemCfg, '{}\n');
  const partialHarnessBatch = await verifyDoctorFixBatch(
    [{
      plan: { kind: 'config-syntax', key: 'cfg:multi', title: 'Multi harness config', targetPaths: [ocCfg, gemCfg] },
      result: { ok: true, status: 'applied', kind: 'config-syntax', targetPaths: [ocCfg, gemCfg], backupId: 'snap-mh' },
    }],
    {
      homeDir: home, cwd: home,
      probeHarnessAcceptance: async (h) =>
        h === 'opencode'
          ? { ok: true, status: 'ok', harness: 'opencode', command: 'opencode debug config', latencyMs: 2, error: null }
          : { ok: true, status: 'skipped', harness: h, command: null, latencyMs: 0, error: null, skippedReason: 'no-safe-readonly-check' },
    }
  );
  assert.equal(partialHarnessBatch.ok, true);
  assert.equal(partialHarnessBatch.summary.verifiedLive, 0, 'partial harness acceptance must not report verified-live');
  assert.equal(partialHarnessBatch.summary.verifiedStatic, 1);
  assert.match(partialHarnessBatch.items[0].verification.verificationDetail, /opencode config accepted.*live probe skipped/i);
});

test('#1027 R15: profile mode rollback guard, non-recursive probe dir cleanup, per-fix Codex attribution, LSP install+rewrite partial recovery, and relative OPENCODE_CONFIG', async (t) => {
  const tmp = makeTempDir(t, 'hm-1027-r15-');
  const home = path.join(tmp, 'home');
  const storeDir = path.join(tmp, 'backups');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(storeDir, { recursive: true });

  // 1. [P1] POSIX PATH fix records profile mode from open fd and refuses rollback if user tightens permissions (0644 -> 0600)
  if (!IS_WIN) {
    const { restoreBackupSnapshotAsync } = await import('../../src/backup.js');
    const { addDirToUserPath } = await import('../../src/updater.js');
    const profilePath = path.join(home, '.zshrc');
    const binDir = path.join(home, '.local', 'bin');
    fs.mkdirSync(binDir, { recursive: true });
    putFile(profilePath, '# existing zshrc\n');
    fs.chmodSync(profilePath, 0o644);
    const prevHome = process.env.HOME;
    const prevShell = process.env.SHELL;
    const prevPath = process.env.PATH;
    const realAddRes = await (async () => {
      try {
        process.env.HOME = home;
        process.env.SHELL = '/bin/zsh';
        return await addDirToUserPath(binDir, () => {});
      } finally {
        if (prevHome === undefined) delete process.env.HOME;
        else process.env.HOME = prevHome;
        if (prevShell === undefined) delete process.env.SHELL;
        else process.env.SHELL = prevShell;
        if (prevPath === undefined) delete process.env.PATH;
        else process.env.PATH = prevPath;
      }
    })();
    assert.equal(realAddRes.ok, true);
    assert.equal(realAddRes.afterMode, 0o644, 'addDirToUserPath must return afterMode from open profile fd');

    // Reset profile and verify applyDoctorFix + rollback guard end-to-end
    // Use `/usr/bin` (not a `/tmp`-backed temp dir) so `validateSafeUserPathDirTrust` passes on Linux CI.
    const safeAddDir = '/usr/bin';
    putFile(profilePath, '# existing zshrc\n');
    fs.chmodSync(profilePath, 0o644);
    const beforeSha = crypto.createHash('sha256').update('# existing zshrc\n', 'utf8').digest('hex');
    const snap = createBackupSnapshot({ trigger: 'auto:doctor-fix', backupDir: storeDir, homeDir: home, targets: [profilePath], fileTargets: [profilePath] });
    assert.equal(snap.ok, true);

    const pathRes = await applyDoctorFix(
      { kind: 'path', key: `path:${safeAddDir}`, title: 'Add safeAddDir to PATH', addPathDir: safeAddDir, targetPath: safeAddDir, status: 'planned' },
      {
        homeDir: home,
        cwd: home,
        backupDir: storeDir,
        storeDir,
        platform: process.platform,
        deferPostVerify: true,
        addDirToUserPath: async () => {
          const fd = fs.openSync(profilePath, 'a+');
          try {
            const beforeMode = fs.fstatSync(fd).mode & 0o777;
            const appended = `\n# Added by harness-mgr (hm)\nexport PATH="${safeAddDir}:$PATH"\n`;
            fs.writeSync(fd, appended, null, 'utf8');
            const afterMode = fs.fstatSync(fd).mode & 0o777;
            const afterSha = crypto.createHash('sha256').update(`# existing zshrc\n${appended}`, 'utf8').digest('hex');
            return { ok: true, code: 0, profilePath, beforeSha256: beforeSha, afterSha256: afterSha, beforeMode, afterMode, backupId: snap.snapshot.id };
          } finally {
            fs.closeSync(fd);
          }
        },
      }
    );
    assert.equal(pathRes.ok, true, pathRes.error || '');
    assert.equal(pathRes.afterModeByPath?.[path.resolve(profilePath)], 0o644, 'PATH fix must record afterModeByPath from open profile fd');

    // User tightens ~/.zshrc from 0644 to 0600 after fix
    fs.chmodSync(profilePath, 0o600);
    const rb = await rollbackDoctorFixBatch(
      {
        items: [{
          kind: 'path', key: `path:${safeAddDir}`, title: 'Add safeAddDir to PATH', backupId: snap.snapshot.id,
          targetPath: profilePath, targetPaths: [profilePath],
          afterSha256ByPath: pathRes.afterSha256ByPath,
          afterModeByPath: pathRes.afterModeByPath,
          verification: { verificationStatus: 'verification-failed' },
        }],
      },
      { mode: 'failed', restoreBackupSnapshot: restoreBackupSnapshotAsync, storeDir, homeDir: home }
    );
    assert.equal(rb.ok, false, 'tightening shell profile mode from 0644 to 0600 must block automatic rollback');
    assert.match(rb.failed[0]?.error || '', /permissions changed/i);
    assert.equal(fs.statSync(profilePath).mode & 0o777, 0o600, 'tightened 0600 shell profile permissions must be preserved');
  }

  // 2. [P1] createPrivateProbeCwd cleanup refuses to delete a replaced directory and never recursively removes contents
  const probeTmpBase = path.join(tmp, 'probe-tmp');
  fs.mkdirSync(probeTmpBase, { recursive: true });
  const normalProbe = createPrivateProbeCwd(probeTmpBase, { homeDir: home, cwd: home, allowWorkspace: true });
  assert.equal(normalProbe.ok, true);
  assert.ok(normalProbe.dir && fs.existsSync(normalProbe.dir));
  normalProbe.cleanup();
  assert.equal(fs.existsSync(normalProbe.dir), false, 'normal empty probe dir should be cleaned up');

  const swappedProbe = createPrivateProbeCwd(probeTmpBase, { homeDir: home, cwd: home, allowWorkspace: true });
  assert.equal(swappedProbe.ok, true);
  const origDir = swappedProbe.dir;
  const movedAway = `${origDir}-moved`;
  const victimFile = path.join(origDir, 'important.txt');
  fs.renameSync(origDir, movedAway);
  fs.mkdirSync(origDir, { recursive: true });
  putFile(victimFile, 'do not delete\n');
  swappedProbe.cleanup();
  assert.equal(fs.existsSync(victimFile), true, 'cleanup must never recursively delete files in a replaced probe directory');
  assert.equal(fs.readFileSync(victimFile, 'utf8'), 'do not delete\n');

  // Also test replaced with a different empty directory (same path, different inode)
  const swappedEmptyProbe = createPrivateProbeCwd(probeTmpBase, { homeDir: home, cwd: home, allowWorkspace: true });
  assert.equal(swappedEmptyProbe.ok, true);
  const emptyOrigDir = swappedEmptyProbe.dir;
  const emptyMovedAway = `${emptyOrigDir}-moved`;
  fs.renameSync(emptyOrigDir, emptyMovedAway);
  fs.mkdirSync(emptyOrigDir, { recursive: true });
  swappedEmptyProbe.cleanup();
  if (!IS_WIN) {
    assert.equal(fs.existsSync(emptyOrigDir), true, 'cleanup must refuse to remove a replaced directory with a different inode');
  }

  // 3. [P2] Shared Codex config.toml caches `codex mcp list --json` once and attributes missing servers per-fix
  const codexDir = path.join(home, '.codex');
  const codexToml = path.join(codexDir, 'config.toml');
  const alphaScript = path.join(home, 'mcp-alpha.js');
  const betaScript = path.join(home, 'mcp-beta.js');
  putFile(alphaScript, 'process.exit(0);\n');
  putFile(betaScript, 'process.exit(0);\n');
  putFile(
    codexToml,
    `[mcp_servers.alpha]\ncommand = ${JSON.stringify(process.execPath)}\nargs = [${JSON.stringify(alphaScript)}]\n\n[mcp_servers.beta]\ncommand = ${JSON.stringify(process.execPath)}\nargs = [${JSON.stringify(betaScript)}]\n`
  );
  let codexProbeCalls = 0;
  const codexBatch = await verifyDoctorFixBatch(
    [
      {
        plan: { kind: 'mcp-broken', key: 'mcp:codex:alpha', title: 'Fix alpha', targetPath: codexToml, item: { mcp: { harnessId: 'codex', name: 'alpha', configPath: codexToml } } },
        result: { ok: true, status: 'applied', kind: 'mcp-broken', targetPath: codexToml, backupId: 'snap-codex-shared' },
      },
      {
        plan: { kind: 'mcp-broken', key: 'mcp:codex:beta', title: 'Fix beta', targetPath: codexToml, item: { mcp: { harnessId: 'codex', name: 'beta', configPath: codexToml } } },
        result: { ok: true, status: 'applied', kind: 'mcp-broken', targetPath: codexToml, backupId: 'snap-codex-shared' },
      },
    ],
    {
      homeDir: home,
      cwd: home,
      env: { HOME: home, PATH: path.dirname(process.execPath) },
      allowWorkspaceMcp: true,
      captureSubprocess: async (cmd, args) => {
        if (cmd === 'codex' && args.join(' ') === 'mcp list --json') {
          codexProbeCalls++;
          // Codex recognizes alpha, omits beta
          return { ok: true, stdout: JSON.stringify([{ name: 'alpha' }]), stderr: '', timedOut: false, aborted: false };
        }
        return { ok: true, stdout: '[]', stderr: '', timedOut: false, aborted: false };
      },
      probeMcpServersLive: async ({ servers }) => ({
        servers: servers.map((s) => ({ name: s.name, harnessId: s.harnessId, status: 'ok', latencyMs: 5, error: null })),
      }),
      runPostDiagnostics: async () => ({ items: [] }),
    }
  );
  assert.equal(codexProbeCalls, 1, 'codex mcp list --json must run once for shared config.toml');
  const alphaItem = codexBatch.items.find((it) => it.key === 'mcp:codex:alpha');
  const betaItem = codexBatch.items.find((it) => it.key === 'mcp:codex:beta');
  assert.equal(alphaItem?.verification?.verificationStatus, 'verified-live', 'fix for recognized server alpha must pass');
  assert.equal(betaItem?.verification?.verificationStatus, 'verification-failed', 'fix for missing server beta must fail');
  assert.match(betaItem?.verification?.verificationDetail || '', /beta/i);
  assert.doesNotMatch(betaItem?.verification?.verificationDetail || '', /\balpha\b/i);

  // 4. [P2] applyLspBrokenFix install + config rewrite marks settingsBackupOnly so rollback reports partial recovery
  const { isInstallerNonRollbackItem } = await import('../../src/doctor/post-fix-rollback.js');
  const ocCfgPath = path.join(home, '.config', 'opencode', 'opencode.json');
  putFile(ocCfgPath, JSON.stringify({ lsp: { pyright: { command: ['old-pyright'] } } }, null, 2) + '\n');
  const fakePyright = path.join(home, '.local', 'bin', IS_WIN ? 'pyright-langserver.exe' : 'pyright-langserver');
  putFile(fakePyright, '#!/bin/sh\nexit 0\n');
  if (!IS_WIN) fs.chmodSync(fakePyright, 0o755);

  const lspInstallerCalls = [];
  const lspInstallRewriteRes = await applyDoctorFix(
    {
      kind: 'lsp-broken',
      key: 'lsp-broken:pyright',
      title: 'Repair pyright LSP',
      status: 'planned',
      fixMode: 'install',
      installAction: { cmd: 'npm', args: ['i', '-g', 'pyright'] },
      rewriteSpec: { harness: 'opencode', configPath: ocCfgPath, key: 'pyright', command: 'old-pyright' },
      item: { lsp: { id: 'pyright', name: 'Pyright', harness: 'opencode', command: 'old-pyright', configPath: ocCfgPath, broken: true } },
    },
    {
      homeDir: home,
      cwd: home,
      backupDir: storeDir,
      deferPostVerify: true,
      env: { ...process.env, PATH: `${path.dirname(fakePyright)}${path.delimiter}${process.env.PATH || ''}` },
      runCommand: async (cmd, args) => {
        lspInstallerCalls.push([cmd, args]);
        return { ok: true, code: 0 };
      },
    }
  );
  assert.equal(lspInstallRewriteRes.ok, true);
  assert.deepEqual(lspInstallerCalls, [['npm', ['i', '-g', 'pyright']]], 'test must stub runCommand instead of invoking real npm');
  assert.equal(lspInstallRewriteRes.settingsBackupOnly, true, 'LSP install+rewrite must set settingsBackupOnly: true');
  assert.equal(isInstallerNonRollbackItem(lspInstallRewriteRes), true, 'isInstallerNonRollbackItem must recognize LSP install+rewrite');

  // 5. [P2] Relative OPENCODE_CONFIG is resolved against caller cwd before spawning OpenCode in private temp cwd
  const callerDir = path.join(tmp, 'oc-caller');
  const relOcCfg = path.join(callerDir, 'opencode.json');
  putFile(relOcCfg, '{}\n');
  let capturedOcEnvPath = null;
  const relOcRes = await probeHarnessAcceptance(
    'opencode',
    { kinds: ['lsp-unwired'], targetPaths: [relOcCfg] },
    {
      homeDir: home,
      cwd: callerDir,
      allowWorkspace: true,
      env: { HOME: home, PATH: '', OPENCODE_CONFIG: './opencode.json' },
      captureSubprocess: async (_cmd, _args, capOpts) => {
        capturedOcEnvPath = capOpts?.env?.OPENCODE_CONFIG || null;
        return { ok: true, stdout: '{}', stderr: '', timedOut: false, aborted: false };
      },
    }
  );
  assert.equal(relOcRes.status, 'ok', `expected ok for relative OPENCODE_CONFIG matching target, got ${relOcRes.status} (${relOcRes.skippedReason || relOcRes.error})`);
  assert.equal(capturedOcEnvPath, path.resolve(relOcCfg), 'OpenCode child must receive resolved absolute OPENCODE_CONFIG path');

  // Relative OPENCODE_CONFIG pointing to a different file must still be skipped
  let otherRelRan = false;
  const otherRelRes = await probeHarnessAcceptance(
    'opencode',
    { kinds: ['lsp-unwired'], targetPaths: [relOcCfg] },
    {
      homeDir: home,
      cwd: callerDir,
      allowWorkspace: true,
      env: { HOME: home, PATH: '', OPENCODE_CONFIG: './other-opencode.json' },
      captureSubprocess: async () => {
        otherRelRan = true;
        return { ok: true, stdout: '{}', stderr: '', timedOut: false, aborted: false };
      },
    }
  );
  assert.equal(otherRelRan, false, 'relative OPENCODE_CONFIG pointing elsewhere must skip without spawning');
  assert.equal(otherRelRes.status, 'skipped');
  assert.equal(otherRelRes.skippedReason, 'opencode-config-override-active');
});

test('#1027 R16: text/LSP mode rollback guards, sandbox LSP/MCP dir confinement, single-pass MCP expansion, exact leftover removedPaths, Windows shim skip, UNC tmp reject, and throwing probe isolation', async (t) => {
  const tmp = makeTempDir(t, 'hm-1027-r16-');
  const home = path.join(tmp, 'home');
  const storeDir = path.join(tmp, 'backups');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(storeDir, { recursive: true });

  // 1. [P1] POSIX text fix and LSP config fixes record afterModeByPath (0o600) so post-fix chmod 0400 blocks rollback
  if (!IS_WIN) {
    const { planText, applyText } = await import('../../src/doctor/fix-text.js');
    const { restoreBackupSnapshotAsync } = await import('../../src/backup.js');
    const claudeMd = path.join(home, '.claude', 'CLAUDE.md');
    putFile(claudeMd, 'line one\r\nline two\r\n');
    fs.chmodSync(claudeMd, 0o644);
    const snap = createBackupSnapshot({ trigger: 'auto:doctor-fix', backupDir: storeDir, homeDir: home, targets: [claudeMd], fileTargets: [claudeMd] });
    assert.equal(snap.ok, true);

    const textIo = {
      maxBytes: 1024 * 1024,
      verifyNoSymlinkedAncestors: () => ({ ok: true }),
      readFileSingleFd: (file) => {
        const fd = fs.openSync(file, 'r');
        try {
          const stat = fs.fstatSync(fd);
          const buf = Buffer.alloc(stat.size);
          let off = 0;
          while (off < stat.size) {
            const n = fs.readSync(fd, buf, off, stat.size - off, off);
            if (n <= 0) break;
            off += n;
          }
          const slice = buf.subarray(0, off);
          return { ok: true, buf: slice, stat, sha256: crypto.createHash('sha256').update(slice).digest('hex') };
        } finally {
          fs.closeSync(fd);
        }
      },
      buildRedactedUnifiedDiff: () => ({ diffText: '-line one\r\n+line one\n' }),
      invokeBackupStrict: async () => ({ ok: true, backupId: snap.snapshot.id }),
      mergeExtraAllowedRoots: (a, b) => [...(Array.isArray(a) ? a : []), ...(b ? [b] : [])],
    };
    const textPlan = planText(
      { kind: 'crlf', key: `crlf:${claudeMd}`, title: 'Normalize CRLF' },
      { homeDir: home, cwd: home },
      { path: claudeMd, root: home, summary: 'Normalized CRLF', transform: (txt) => txt.replace(/\r\n/g, '\n') },
      textIo
    );
    assert.equal(textPlan.ok, true);
    const textRes = await applyText(textPlan, { homeDir: home, cwd: home, backupDir: storeDir, storeDir }, textIo);
    assert.equal(textRes.ok, true);
    assert.equal(textRes.afterModeByPath?.[path.resolve(claudeMd)], 0o600, 'applyText must record published 0o600 mode');

    // Owner tightens file from 0600 -> 0400 after fix
    fs.chmodSync(claudeMd, 0o400);
    const rb = await rollbackDoctorFixBatch(
      {
        items: [{
          kind: 'crlf', key: `crlf:${claudeMd}`, title: 'Normalize CRLF', backupId: snap.snapshot.id,
          targetPath: claudeMd, targetPaths: [claudeMd],
          afterSha256ByPath: textRes.afterSha256ByPath,
          afterModeByPath: textRes.afterModeByPath,
          verification: { verificationStatus: 'verification-failed' },
        }],
      },
      { mode: 'failed', restoreBackupSnapshot: restoreBackupSnapshotAsync, storeDir, homeDir: home }
    );
    assert.equal(rb.ok, false, 'tightening text-fixed file to 0400 must refuse rollback to 0644');
    assert.match(rb.failed[0]?.error || '', /permissions changed/i);
    assert.equal(fs.statSync(claudeMd).mode & 0o777, 0o400, '0400 mode must be preserved');

    // LSP rewrite also records afterModeByPath (0o600)
    const ocLsp = path.join(home, '.config', 'opencode', 'opencode.json');
    putFile(ocLsp, JSON.stringify({ lsp: { gopls: { command: ['old-gopls'] } } }, null, 2) + '\n');
    fs.chmodSync(ocLsp, 0o644);
    const fakeGopls = path.join(home, '.local', 'bin', 'new-gopls');
    putFile(fakeGopls, '#!/bin/sh\nexit 0\n');
    fs.chmodSync(fakeGopls, 0o755);
    const lspRwRes = await applyDoctorFix(
      {
        kind: 'lsp-broken',
        key: 'lsp-broken:gopls',
        title: 'Rewrite gopls command',
        status: 'planned',
        fixMode: 'rewrite',
        rewriteSpec: { format: 'opencode', harness: 'opencode', configPath: ocLsp, key: 'gopls', command: 'new-gopls' },
        item: { lsp: { id: 'gopls', name: 'gopls', harness: 'opencode', command: 'old-gopls', configPath: ocLsp, broken: true } },
      },
      {
        homeDir: home,
        cwd: home,
        storeDir,
        backupDir: storeDir,
        deferPostVerify: true,
        env: { ...process.env, PATH: `${path.dirname(fakeGopls)}${path.delimiter}${process.env.PATH || ''}` },
      }
    );
    assert.equal(lspRwRes.ok, true, `expected lspRwRes.ok, got error: ${lspRwRes.error}`);
    assert.equal(lspRwRes.afterModeByPath?.[path.resolve(ocLsp)], 0o600, 'LSP rewrite must record afterModeByPath: 0o600');
  }

  // 2. [P1] HM_SANDBOX_PROBES=1 confines LSP child HOME/TMPDIR/XDG_CACHE_HOME inside sandbox root and blocks host target.env overrides
  const sandboxRoot = path.join(tmp, 'sandbox');
  const hostOutside = path.join(tmp, 'host-outside');
  fs.mkdirSync(sandboxRoot, { recursive: true });
  fs.mkdirSync(hostOutside, { recursive: true });
  const envCaptureScript = path.join(sandboxRoot, 'capture-lsp.mjs');
  const capturedEnvFile = path.join(sandboxRoot, 'captured-env.json');
  putFile(
    envCaptureScript,
    [
      'import fs from "node:fs";',
      `fs.writeFileSync(${JSON.stringify(capturedEnvFile)}, JSON.stringify({ HOME: process.env.HOME, TMPDIR: process.env.TMPDIR, XDG_CACHE_HOME: process.env.XDG_CACHE_HOME, XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME, USERPROFILE: process.env.USERPROFILE }));`,
      'let buf = Buffer.alloc(0);',
      'process.stdin.on("data", (chunk) => {',
      '  buf = Buffer.concat([buf, chunk]);',
      '  while (true) {',
      '    const idx = buf.indexOf("\\r\\n\\r\\n");',
      '    if (idx < 0) break;',
      '    const m = /Content-Length:\\s*(\\d+)/i.exec(buf.subarray(0, idx).toString("utf8"));',
      '    if (!m) break;',
      '    const len = Number(m[1]);',
      '    if (buf.length < idx + 4 + len) break;',
      '    const msg = JSON.parse(buf.subarray(idx + 4, idx + 4 + len).toString("utf8"));',
      '    buf = buf.subarray(idx + 4 + len);',
      '    if (msg.method === "initialize") {',
      '      const resp = JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { capabilities: {} } });',
      '      process.stdout.write(`Content-Length: ${Buffer.byteLength(resp)}\\r\\n\\r\\n${resp}`);',
      '    } else if (msg.method === "shutdown") {',
      '      const resp = JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: null });',
      '      process.stdout.write(`Content-Length: ${Buffer.byteLength(resp)}\\r\\n\\r\\n${resp}`);',
      '    } else if (msg.method === "exit") { process.exit(0); }',
      '  }',
      '});',
    ].join('\n')
  );
  // Copy/symlink node binary or verify confineSandboxChildEnv directly + via probeLspServerLive with target.env pointing outside sandbox
  const { confineSandboxChildEnv, getSandboxProbeGuard } = await import('../../src/sandbox-probes.js');
  const sbEnv = { HM_SANDBOX_ROOT: sandboxRoot, HM_SANDBOX_PROBES: '1' };
  const guard = getSandboxProbeGuard(sbEnv);
  assert.ok(guard, 'sandbox guard must activate');
  const childEnvTest = { HOME: hostOutside, TMPDIR: hostOutside, XDG_CACHE_HOME: hostOutside, USERPROFILE: hostOutside, TEMP: hostOutside };
  const confinedDir = path.join(sandboxRoot, '.hm-probe-tmp', 'p1');
  fs.mkdirSync(confinedDir, { recursive: true });
  assert.equal(confineSandboxChildEnv(childEnvTest, guard, confinedDir, null).ok, true);
  assert.equal(childEnvTest.HOME, confinedDir, 'host HOME must be redirected inside sandbox');
  assert.equal(childEnvTest.TMPDIR, confinedDir, 'host TMPDIR must be redirected inside sandbox');
  assert.equal(childEnvTest.XDG_CACHE_HOME, confinedDir, 'host XDG_CACHE_HOME must be redirected inside sandbox');
  assert.equal(childEnvTest.XDG_DATA_HOME, confinedDir, 'unset XDG_DATA_HOME must be pinned inside sandbox');
  assert.equal(
    confineSandboxChildEnv({ ...childEnvTest }, guard, confinedDir, { XDG_CACHE_HOME: hostOutside }).ok,
    false,
    'explicit server target.env pointing XDG_CACHE_HOME outside sandbox must fail closed'
  );

  // 3. [P1] MCP cmd /c and direct args expand placeholders ONCE (_envExpanded: true) so nested placeholders never double-expand
  const { prepareSafeMcpProbeTarget } = await import('../../src/doctor/post-fix-targets.js');
  const { probeMcpServersLive } = await import('../../src/live-probes.js');
  const wsDir = path.join(tmp, 'ws-mcp');
  fs.mkdirSync(wsDir, { recursive: true });
  const safeMcpScript = path.join(home, 'safe-mcp.js');
  putFile(safeMcpScript, 'process.exit(0);\n');
  const nestedPrep = prepareSafeMcpProbeTarget(
    {
      name: 'nested-env-srv',
      harnessId: 'claude',
      transport: 'stdio',
      command: process.execPath,
      args: [safeMcpScript, '--flag', '${OUTER_ARG}'],
      env: { NESTED_VAL: '${OUTER_ARG}' },
    },
    {
      env: { HOME: home, PATH: path.dirname(process.execPath), OUTER_ARG: '${INNER_EVIL}', INNER_EVIL: './evil-ws.js' },
      sandboxPolicy: { sandboxed: false, allowed: true, guard: null },
      mcpProbeFn: probeMcpServersLive,
      homeDir: home,
      opts: { cwd: wsDir, invokingCwd: wsDir, allowWorkspaceMcp: false },
    }
  );
  assert.equal(nestedPrep.skip, null);
  assert.equal(nestedPrep.target._envExpanded, true, 'prepared MCP target must set _envExpanded: true');
  assert.deepEqual(nestedPrep.target.args, [safeMcpScript, '--flag', '${INNER_EVIL}'], 'args must be expanded exactly once');
  assert.equal(nestedPrep.target.env?.NESTED_VAL, '${INNER_EVIL}', 'env values must be expanded exactly once');

  // Verify probeMcpServersLive passes the literal once-expanded arg to spawnFn without re-expanding `${INNER_EVIL}`
  let spawnedArgs = null;
  await probeMcpServersLive({
    servers: [nestedPrep.target],
    homeDir: home,
    cwd: wsDir,
    env: { HOME: home, PATH: path.dirname(process.execPath), OUTER_ARG: '${INNER_EVIL}', INNER_EVIL: './evil-ws.js' },
    allowWorkspaceMcp: false,
    timeoutMs: 250,
    spawnFn: (_cmd, args) => {
      spawnedArgs = [...args];
      throw new Error('stop-after-capture');
    },
  });
  assert.deepEqual(spawnedArgs, [safeMcpScript, '--flag', '${INNER_EVIL}'], 'transport must never double-expand nested placeholders');

  // 4. [P2] Leftover cleanup records ONLY actually removed paths when another item changed and was preserved
  const { removeCheckedArtifacts } = await import('../../src/checked-removal.js');
  const { cleanLeftoverArtifacts } = await import('../../src/updater.js');
  const { treeIdentity } = await import('../../src/auto-backup.js');
  const artRemoved = path.join(home, 'foo.old');
  const artChanged = path.join(home, 'bar.old');
  putFile(artRemoved, 'old1');
  putFile(artChanged, 'old2');
  const beforeMap = new Map([
    [artRemoved, await treeIdentity(artRemoved)],
    [artChanged, await treeIdentity(artChanged)],
  ]);
  // Simulate concurrent change to bar.old after backup
  putFile(artChanged, 'modified-by-user');
  const checkedRes = await removeCheckedArtifacts(
    [{ path: artRemoved, isDirectory: false, sizeBytes: 4 }, { path: artChanged, isDirectory: false, sizeBytes: 4 }],
    beforeMap,
    (list) => cleanLeftoverArtifacts(list, { includeDirs: true, keepLatestOld: false })
  );
  assert.deepEqual(checkedRes.removedPaths, [artRemoved], 'removeCheckedArtifacts must return only actually removed paths');
  assert.deepEqual(checkedRes.changed, [artChanged]);

  const leftoverFixRes = await applyDoctorFix(
    {
      kind: 'artifact',
      key: 'artifact:batch',
      title: 'Clean leftovers',
      status: 'planned',
      artifacts: [{ path: artRemoved }, { path: artChanged }],
    },
    {
      homeDir: home,
      cwd: home,
      deferPostVerify: true,
      cleanLeftoverArtifacts: async () => ({
        removedCount: 1,
        freedBytes: 4,
        errors: [],
        backupId: 'snap-leftover',
        backupWarning: `Kept 1 item(s) that changed: ${artChanged}`,
        removedPaths: [artRemoved],
      }),
    }
  );
  assert.equal(leftoverFixRes.ok, true);
  assert.deepEqual(Object.keys(leftoverFixRes.afterSha256ByPath || {}), [path.resolve(artRemoved)], 'only actually removed artifact may be marked __ABSENT__');

  // 5. [P2] Unsupported Windows shim marks unsupportedShim=true and degrades to verified-static (skipped) instead of verification-failed
  const { summarizeSkipReason } = await import('../../src/doctor/post-fix-rollback.js');
  const winShimDir = path.join(tmp, 'win-shims');
  const extlessShim = path.join(winShimDir, 'vscode-json-language-server.cmd');
  putFile(extlessShim, '@ECHO off\r\n"%dp0%\\node_modules\\vscode-langservers-extracted\\bin\\vscode-json-language-server" %*\r\n');
  if (!IS_WIN) fs.chmodSync(extlessShim, 0o755);
  const shimResolved = resolveLspProbeCommand(
    { command: extlessShim, args: ['--stdio'] },
    { homeDir: home, cwd: home, platform: 'win32', env: { PATHEXT: '.EXE;.CMD;.BAT;.PS1', PATH: winShimDir } }
  );
  assert.equal(shimResolved.ok, false);
  assert.equal(shimResolved.unsupportedShim, true, 'extensionless Windows npm shim must be classified as unsupportedShim');
  assert.match(summarizeSkipReason(['unsupported-windows-shim']), /Windows script shim/i);
  if (IS_WIN) {
    const shimRes = await probeLspServerLive(
      { serverId: 'json', command: extlessShim, args: ['--stdio'] },
      { homeDir: home, cwd: home, platform: 'win32', env: { PATHEXT: '.EXE;.CMD;.BAT;.PS1', PATH: winShimDir } }
    );
    assert.equal(shimRes.ok, true, 'unsupported Windows shim must not fail live verification');
    assert.equal(shimRes.status, 'skipped');
    assert.equal(shimRes.skippedReason, 'unsupported-windows-shim');
  }

  // 6. [P2] Remote/UNC TEMP base is rejected by createPrivateProbeCwd before touching filesystem
  const uncProbeCwd = createPrivateProbeCwd('\\\\fileserver\\share\\tmp', { homeDir: home, cwd: home, allowWorkspace: true });
  assert.equal(uncProbeCwd.ok, false);
  assert.equal(uncProbeCwd.dir, null);

  // 7. [P2] Throwing verification probe is isolated per target so sibling fixes and activity.jsonl records still complete
  const isoConfigDir = path.join(tmp, 'iso-config');
  fs.mkdirSync(isoConfigDir, { recursive: true });
  const actFile1 = path.join(home, '.claude', 'settings.json');
  const actFile2 = path.join(home, '.config', 'opencode', 'opencode.json');
  putFile(actFile1, '{"ok":true}\n');
  putFile(actFile2, '{"lsp":{"gopls":{"command":["gopls"]}}}\n');
  const isolatedBatch = await finalizeDoctorFixBatch(
    [
      {
        plan: { kind: 'config-syntax', key: 'cfg:ok', title: 'Fix config 1', targetPath: actFile1 },
        result: { ok: true, status: 'applied', kind: 'config-syntax', targetPath: actFile1, backupId: 'snap-iso-1' },
      },
      {
        plan: { kind: 'lsp-unwired', key: 'lsp:gopls', title: 'Wire gopls', targetPath: actFile2, item: { lsp: { id: 'lsp-gopls', name: 'gopls', configKey: 'gopls', configFormat: 'opencode', configPath: actFile2, command: 'gopls' } } },
        result: { ok: true, status: 'applied', kind: 'lsp-unwired', targetPath: actFile2, targetPaths: [actFile2], backupId: 'snap-iso-2', appliedHarnesses: ['opencode'] },
      },
    ],
    {
      homeDir: home,
      cwd: home,
      configDir: isoConfigDir,
      probeLspServerLive: async () => {
        throw new Error('simulated unexpected probe crash');
      },
      probeHarnessAcceptance: async () => ({ ok: true, status: 'ok', harness: 'opencode', command: 'opencode debug config', latencyMs: 1, error: null }),
      runPostDiagnostics: async () => ({ items: [] }),
    }
  );
  assert.equal(isolatedBatch.results.length, 2, 'throwing probe must not abort finalizeDoctorFixBatch');
  assert.equal(isolatedBatch.results[0].verification.verificationStatus, 'verified-live', 'sibling fix must still verify cleanly');
  assert.equal(isolatedBatch.results[1].verification.verificationStatus, 'verification-failed', 'throwing probe target must report verification-failed');
  assert.match(isolatedBatch.results[1].verification.verificationDetail || '', /LSP live probe threw/i);
  const logged = readActivityLog({ configDir: isoConfigDir });
  assert.equal(logged.entries.length, 2, 'all completed fixes must still be recorded in activity.jsonl when a probe throws');
});

test('#1027 R17: exact sandbox env whitespace rejection, XDG search-path defaults, identity-checked non-empty probe cleanup, and unchecked static verification status', async (t) => {
  const tmp = makeTempDir(t, 'hm-1027-r17-');
  const sandboxRoot = path.join(tmp, 'sandbox');
  const confinedDir = path.join(sandboxRoot, '.hm-probe-tmp', 'p1');
  const outsideTarget = path.join(tmp, 'outside-secret.txt');
  fs.mkdirSync(confinedDir, { recursive: true });
  putFile(outsideTarget, 'keep-me\n');

  // 1. [P1] Trailing whitespace in env dir paths is rejected (never trimmed for check while forwarded raw)
  const { confineSandboxChildEnv, getSandboxProbeGuard } = await import('../../src/sandbox-probes.js');
  const guard = getSandboxProbeGuard({ HM_SANDBOX_ROOT: sandboxRoot, HM_SANDBOX_PROBES: '1' });
  assert.ok(guard);
  const childEnv = { HOME: `${confinedDir} `, XDG_CACHE_HOME: ` ${confinedDir}` };
  assert.equal(confineSandboxChildEnv(childEnv, guard, confinedDir, null).ok, true);
  assert.equal(childEnv.HOME, confinedDir, 'trailing-space HOME must be replaced with exact safeDir');
  assert.equal(childEnv.XDG_CACHE_HOME, confinedDir, 'leading-space XDG_CACHE_HOME must be replaced with exact safeDir');
  assert.equal(
    confineSandboxChildEnv({ ...childEnv }, guard, confinedDir, { XDG_CACHE_HOME: `${confinedDir} ` }).ok,
    false,
    'target.env dir with trailing space must fail closed'
  );

  // 2. [P2] Missing XDG_CONFIG_DIRS and XDG_DATA_DIRS receive confined defaults
  assert.equal(childEnv.XDG_CONFIG_DIRS, confinedDir, 'unset XDG_CONFIG_DIRS must default to safeDir');
  assert.equal(childEnv.XDG_DATA_DIRS, confinedDir, 'unset XDG_DATA_DIRS must default to safeDir');

  // 3. [P2] Identity-checked probe cleanup removes generated files/subdirs without following symlinks
  const probeBase = path.join(tmp, 'probe-base');
  fs.mkdirSync(probeBase, { recursive: true });
  const populatedProbe = createPrivateProbeCwd(probeBase, { homeDir: sandboxRoot, cwd: sandboxRoot, allowWorkspace: true });
  assert.equal(populatedProbe.ok, true);
  const nestedLog = path.join(populatedProbe.dir, 'cache', 'server.log');
  putFile(nestedLog, 'startup log\n');
  if (!IS_WIN) {
    fs.symlinkSync(outsideTarget, path.join(populatedProbe.dir, 'link-out'));
  }
  const cleanRes = populatedProbe.cleanup();
  assert.equal(cleanRes?.ok, true, 'identity-checked cleanup must remove probe dir containing generated files');
  assert.equal(fs.existsSync(populatedProbe.dir), false, 'populated probe dir must be removed');
  assert.equal(fs.existsSync(outsideTarget), true, 'cleanup must never follow symlinks outside probe dir');

  // 4. [P2] verifyDoctorFixPostApply leaves verificationStatus null when no check ran
  const { verifyDoctorFixPostApply } = await import('../../src/doctor/fix-verify.js');
  const unchecked = await verifyDoctorFixPostApply(
    { kind: 'install', key: 'install:foo', title: 'Install foo' },
    { ok: true, status: 'applied', kind: 'install' },
    { homeDir: sandboxRoot, cwd: sandboxRoot, skipDiagnostics: true }
  );
  assert.equal(unchecked.ok, true);
  assert.equal(unchecked.checked, false);
  assert.equal(unchecked.verificationStatus, null, 'unchecked static verify must not claim verified-static');
  assert.match(unchecked.verificationDetail, /no static/i);

  const uncheckedKindNoFile = await verifyDoctorFixPostApply(
    { kind: 'config-syntax', key: 'cfg:none', title: 'No file target' },
    { ok: true, status: 'applied', kind: 'config-syntax' },
    { homeDir: sandboxRoot, cwd: sandboxRoot, skipDiagnostics: true }
  );
  assert.equal(uncheckedKindNoFile.ok, true);
  assert.equal(uncheckedKindNoFile.checked, false);
  assert.equal(uncheckedKindNoFile.verificationStatus, null, 'verifiable kind with no checked files and no diagnostics must not claim verified-static');
  assert.match(uncheckedKindNoFile.verificationDetail, /no static or live verification check applies/i);
});

test('#1027 R18: zero-inode fail-closed cleanup, pinned nested probe cleanup, undoCreation mode guard, cmd.exe wrapper verification, and node-upgrade needsRerun message', async (t) => {
  const tmp = makeTempDir(t, 'hm-1027-r18-');
  const home = path.join(tmp, 'home');
  const storeDir = path.join(tmp, 'backups');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(storeDir, { recursive: true });

  // 1. [P1] cleanupIdentityCheckedDir fails closed when origStat.ino === 0n
  const { cleanupIdentityCheckedDir } = await import('../../src/sandbox-probes.js');
  const zeroInoDir = path.join(tmp, 'zero-ino');
  putFile(path.join(zeroInoDir, 'keep.txt'), 'safe\n');
  const zeroRes = cleanupIdentityCheckedDir(zeroInoDir, { dev: 1n, ino: 0n });
  assert.equal(zeroRes.ok, false, 'cleanupIdentityCheckedDir must fail closed when inode is 0n');
  assert.equal(fs.existsSync(path.join(zeroInoDir, 'keep.txt')), true, 'contents must remain untouched when inode is 0n');

  // 2. [P1+P2] Pinned nested probe dir cleanup removes nested dirs and symlinks safely without touching symlink target
  const nestedBase = path.join(tmp, 'nested-base');
  const outsideFile = path.join(tmp, 'outside-victim.txt');
  fs.mkdirSync(nestedBase, { recursive: true });
  putFile(outsideFile, 'victim\n');
  const nestedProbe = createPrivateProbeCwd(nestedBase, { homeDir: home, cwd: home, allowWorkspace: true });
  assert.equal(nestedProbe.ok, true);
  putFile(path.join(nestedProbe.dir, 'a', 'b', 'c.log'), 'deep\n');
  if (!IS_WIN) {
    fs.symlinkSync(outsideFile, path.join(nestedProbe.dir, 'a', 'b', 'sym'));
  }
  const nestedClean = nestedProbe.cleanup();
  assert.equal(nestedClean.ok, true);
  assert.equal(fs.existsSync(nestedProbe.dir), false);
  assert.equal(fs.existsSync(outsideFile), true);

  // 3. [P2] undoCreation refuses to delete a Doctor-created file if its POSIX mode changed
  if (!IS_WIN) {
    const { createdFileId, undoCreation } = await import('../../src/backup-created-file.js');
    const createdFile = path.join(home, '.gitignore');
    const body = '.env\n';
    putFile(createdFile, body);
    fs.chmodSync(createdFile, 0o600);
    const st = fs.lstatSync(createdFile);
    const entry = {
      path: createdFile,
      kind: 'absent',
      physicalParent: fs.realpathSync(home),
      pending: false,
      fileId: createdFileId(st),
      createdSha256: crypto.createHash('sha256').update(body, 'utf8').digest('hex'),
    };
    const readSingle = (p) => {
      const fd = fs.openSync(p, 'r');
      try {
        const s = fs.fstatSync(fd);
        const buf = Buffer.alloc(s.size);
        let off = 0;
        while (off < s.size) {
          const n = fs.readSync(fd, buf, off, s.size - off, off);
          if (n <= 0) break;
          off += n;
        }
        return { status: 'file', fileId: createdFileId(s), buffer: buf.subarray(0, off), mode: s.mode & 0o777 };
      } finally {
        fs.closeSync(fd);
      }
    };
    // User changes mode of Doctor-created .gitignore from 0600 -> 0644
    fs.chmodSync(createdFile, 0o644);
    const blocked = undoCreation(entry, readSingle, 1024 * 1024, (p) => fs.realpathSync(p), 0o600);
    assert.equal(blocked.ok, false, 'undoCreation must refuse to delete created file when permissions changed');
    assert.equal(blocked.code, 'ECONFLICT');
    assert.equal(fs.existsSync(createdFile), true, 'created .gitignore must not be deleted after permission change');

    // When mode still matches expectedMode, undoCreation removes it
    fs.chmodSync(createdFile, 0o600);
    const allowed = undoCreation(entry, readSingle, 1024 * 1024, (p) => fs.realpathSync(p), 0o600);
    assert.equal(allowed.ok, true);
    assert.equal(fs.existsSync(createdFile), false);
  }

  // 4. [P2] Nonexistent cmd.exe wrapper is NOT silently unwrapped into a passing runner probe
  const { prepareSafeMcpProbeTarget } = await import('../../src/doctor/post-fix-targets.js');
  const { probeMcpServersLive } = await import('../../src/live-probes.js');
  const fakeCmdPath = path.join(tmp, 'does-not-exist', 'cmd.exe');
  const badWrapperPrep = prepareSafeMcpProbeTarget(
    {
      name: 'bad-cmd-wrapper',
      harnessId: 'claude',
      transport: 'stdio',
      command: fakeCmdPath,
      args: ['/c', 'npx', '-y', '@scope/pkg'],
    },
    {
      env: { HOME: home, PATH: path.dirname(process.execPath), PATHEXT: '.EXE;.CMD;.BAT' },
      sandboxPolicy: { sandboxed: false, allowed: true, guard: null },
      mcpProbeFn: probeMcpServersLive,
      homeDir: home,
      opts: { cwd: home, invokingCwd: home, platform: process.platform, allowWorkspaceMcp: false },
    }
  );
  assert.ok(badWrapperPrep.errorResult, 'nonexistent or foreign-OS cmd.exe wrapper must fail rather than unwrapping into inner runner');
  assert.match(badWrapperPrep.errorResult.error || '', /cmd\.exe|wrapper|not found/i);

  // 5. [P3] Node upgrade needsRerun preserves its own restart instruction instead of LSP prereq copy
  const nodeUpgradeBatch = await verifyDoctorFixBatch(
    [{
      plan: { kind: 'node-eol', key: 'node-eol:20', title: 'Upgrade Node.js' },
      result: {
        ok: true,
        status: 'applied',
        kind: 'node-eol',
        needsRerun: true,
        message: 'Installed Node 22; open a new terminal and run `hm doctor` to verify.',
      },
    }],
    { homeDir: home, cwd: home, skipLiveVerify: true, runPostDiagnostics: async () => ({ items: [] }) }
  );
  assert.equal(nodeUpgradeBatch.ok, true);
  assert.match(nodeUpgradeBatch.items[0].verification.verificationDetail, /open a new terminal/i);
  assert.doesNotMatch(nodeUpgradeBatch.items[0].verification.verificationDetail, /language server/i);
});

test('#1027 R19: batch keepSnapshotIds protection, POSIX profile beforeMode guard, stderrTruncated capture, and Windows .ps1 shim rejection', async (t) => {
  const tmp = makeTempDir(t);
  const home = path.join(tmp, 'home');
  const storeDir = path.join(tmp, 'backups');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(storeDir, { recursive: true });

  // 1. Batch fix keepSnapshotIds forwards prior batch backup IDs to later snapshots to prevent retention pruning
  const { createDoctorFixBatches } = await import('../../src/doctor-fixers.js');
  const batches = createDoctorFixBatches([]);
  assert.ok(batches.keepSnapshotIds instanceof Set, 'createDoctorFixBatches must initialize keepSnapshotIds Set');
  const fileA = path.join(home, 'hook-a.sh');
  const fileB = path.join(home, 'hook-b.sh');
  putFile(fileA, '#!/bin/sh\r\necho a\r\n');
  putFile(fileB, '#!/bin/sh\r\necho b\r\n');
  const seenKeepIds = [];
  let snapSeq = 0;
  const mockCreateBackup = async (_action, _targets, bOpts) => {
    seenKeepIds.push(Array.isArray(bOpts.keepSnapshotIds) ? [...bOpts.keepSnapshotIds] : []);
    snapSeq += 1;
    return { ok: true, snapshot: { id: `batch-snap-${snapSeq}`, entries: [] } };
  };
  const planA = { kind: 'hook-crlf', key: `hook-crlf:${fileA}`, title: 'Normalize A', targetPath: fileA, status: 'planned', item: { path: fileA } };
  const planB = { kind: 'hook-crlf', key: `hook-crlf:${fileB}`, title: 'Normalize B', targetPath: fileB, status: 'planned', item: { path: fileB } };
  const resA = await applyDoctorFix(planA, { homeDir: home, backupDir: storeDir, batches, deferPostVerify: true, createBackup: mockCreateBackup });
  const resB = await applyDoctorFix(planB, { homeDir: home, backupDir: storeDir, batches, deferPostVerify: true, createBackup: mockCreateBackup });
  assert.equal(resA.ok, true);
  assert.equal(resB.ok, true);
  assert.deepEqual(seenKeepIds[0], []);
  assert.deepEqual(seenKeepIds[1], ['batch-snap-1'], 'second fix backup in batch must pin earlier batch snapshot ID');
  assert.equal(batches.keepSnapshotIds.has('batch-snap-1'), true);
  assert.equal(batches.keepSnapshotIds.has('batch-snap-2'), true);

  // 2. POSIX PATH fix checks beforeMode against snapshot mode so concurrent chmod before/during write withholds rollback authorization
  if (!IS_WIN) {
    const profFile = path.join(home, '.zshrc');
    putFile(profFile, '# orig\n');
    fs.chmodSync(profFile, 0o644);
    const snap = createBackupSnapshot({ trigger: 'auto:path', backupDir: storeDir, homeDir: home, targets: [profFile], fileTargets: [profFile] });
    assert.equal(snap.ok, true);
    // Use `/usr/bin` (not a `/tmp`-backed temp dir) so `validateSafeUserPathDirTrust` passes on Linux CI.
    const binDir = '/usr/bin';
    const beforeSha = crypto.createHash('sha256').update('# orig\n').digest('hex');
    const afterSha = crypto.createHash('sha256').update('# orig\nexport PATH="$PATH:/x"\n').digest('hex');

    // Concurrent chmod between snapshot (0644) and open (0600)
    const preChmodRes = await applyDoctorFix(
      { kind: 'path', key: `path:${binDir}:pre`, title: 'Add PATH', addPathDir: binDir, status: 'planned' },
      {
        homeDir: home, backupDir: storeDir, skipPostVerify: true, skipActivityLog: true,
        addDirToUserPath: async () => ({ ok: true, code: 0, profilePath: profFile, backupId: snap.snapshot.id, beforeSha256: beforeSha, afterSha256: afterSha, beforeMode: 0o600, afterMode: 0o600 }),
      }
    );
    assert.equal(preChmodRes.ok, true, preChmodRes.error || '');
    assert.equal(preChmodRes.afterSha256ByPath, undefined, 'concurrent chmod before open must withhold afterSha256ByPath');
    assert.equal(preChmodRes.afterModeByPath, undefined, 'concurrent chmod before open must withhold afterModeByPath');

    // Concurrent chmod during write (beforeMode 0644 -> afterMode 0600)
    const midChmodRes = await applyDoctorFix(
      { kind: 'path', key: `path:${binDir}:mid`, title: 'Add PATH', addPathDir: binDir, status: 'planned' },
      {
        homeDir: home, backupDir: storeDir, skipPostVerify: true, skipActivityLog: true,
        addDirToUserPath: async () => ({ ok: true, code: 0, profilePath: profFile, backupId: snap.snapshot.id, beforeSha256: beforeSha, afterSha256: afterSha, beforeMode: 0o644, afterMode: 0o600 }),
      }
    );
    assert.equal(midChmodRes.ok, true);
    assert.equal(midChmodRes.afterSha256ByPath, undefined, 'concurrent chmod during write must withhold afterSha256ByPath');
    assert.equal(midChmodRes.afterModeByPath, undefined, 'concurrent chmod during write must withhold afterModeByPath');
  }

  // 3. captureSubprocess reports stderrTruncated + truncated when stderr overflows budget, and harness acceptance downgrades to output-truncated
  const { captureSubprocess } = await import('../../src/subprocess.js');
  const cap = await captureSubprocess(
    process.execPath,
    ['-e', 'process.stderr.write("E".repeat(4096)); process.stdout.write("ok\\n");'],
    { maxStderrBytes: 64, timeoutMs: 5000 }
  );
  assert.equal(cap.ok, true);
  assert.equal(cap.stderrTruncated, true, 'captureSubprocess must set stderrTruncated when stderr exceeds maxStderrBytes');
  assert.equal(cap.truncated, false, 'captureSubprocess must keep stdout truncated separate from stderrTruncated');
  assert.ok(Buffer.byteLength(cap.stderr, 'utf8') <= 64);

  const truncHarnessRes = await probeHarnessAcceptance(
    'claude',
    { kinds: ['lsp-unwired'] },
    {
      homeDir: home,
      cwd: home,
      env: { HOME: home, PATH: path.dirname(process.execPath) },
      resolveExecutable: () => ({ ok: true, cmd: process.execPath, prefixArgs: [] }),
      captureSubprocess: async () => ({ ok: true, code: 0, stdout: 'hm-lsp@hm-local-lsp enabled\n', stderr: 'x', timedOut: false, aborted: false, truncated: false, stderrTruncated: true }),
    }
  );
  assert.equal(truncHarnessRes.status, 'skipped');
  assert.equal(truncHarnessRes.skippedReason, 'output-truncated');

  // 4. resolveHarnessExecutableForAcceptance rejects Windows .ps1 shims with unsupported-windows-shim
  const ps1Path = path.join(tmp, 'tools', 'claude.ps1');
  putFile(ps1Path, '# PowerShell shim\n');
  const ps1Res = resolveHarnessExecutableForAcceptance('claude', {
    platform: 'win32',
    homeDir: home,
    cwd: home,
    env: { PATH: path.dirname(ps1Path) },
    harnesses: [{ id: 'claude', installed: true, activePath: ps1Path }],
    isRealCapture: false,
  });
  assert.equal(ps1Res.ok, false);
  assert.equal(ps1Res.reason, 'unsupported-windows-shim');

  // 5. resolveLspProbeCommand rejects a local executable symlink whose realpath resolves to a UNC share
  const localBin = path.join(tmp, 'tools', 'local-lsp');
  putFile(localBin, '#!/bin/sh\nexit 0\n');
  if (!IS_WIN) fs.chmodSync(localBin, 0o755);
  const uncLinkRes = resolveLspProbeCommand(
    { command: localBin, args: [] },
    {
      homeDir: home,
      cwd: home,
      env: { PATH: path.dirname(localBin) },
      realpathFn: () => '\\\\evil-host\\share\\lsp.exe',
    }
  );
  assert.equal(uncLinkRes.ok, false, 'symlink resolving to UNC share must be rejected');
  assert.match(uncLinkRes.error || '', /UNC/i);

  // 6. Real 21-fix batch with keepSnapshotIds retains the first snapshot past the 20-snapshot pre-op tier limit
  const batchStore = path.join(tmp, 'batch-21-store');
  fs.mkdirSync(batchStore, { recursive: true });
  const realBatches = createDoctorFixBatches([]);
  const firstBatchSnapIds = [];
  for (let i = 0; i < 21; i++) {
    const hf = path.join(home, `hook-${i}.sh`);
    putFile(hf, `#!/bin/sh\r\necho ${i}\r\n`);
    const r = await applyDoctorFix(
      { kind: 'hook-crlf', key: `hook-crlf:${hf}`, title: `Fix ${i}`, targetPath: hf, status: 'planned', item: { path: hf } },
      { homeDir: home, backupDir: batchStore, batches: realBatches, deferPostVerify: true }
    );
    assert.equal(r.ok, true, `fix ${i} failed: ${r.error}`);
    assert.ok(r.backupId, `fix ${i} must produce backupId`);
    firstBatchSnapIds.push(r.backupId);
  }
  const { listBackupSnapshots } = await import('../../src/backup.js');
  const listed = listBackupSnapshots({ backupDir: batchStore, homeDir: home });
  const survivingIds = new Set((listed.snapshots || []).map((s) => s.id));
  assert.equal(survivingIds.has(firstBatchSnapIds[0]), true, 'first snapshot in 21-fix batch must survive retention pruning');
  assert.equal(survivingIds.size, 21, 'all 21 batch snapshots must remain available for post-batch rollback');

  // 7. Supervisor clears child PID on exit/error and checks exitCode/signalCode before taskkill on Windows
  const { LSP_SUPERVISOR_CODE } = await import('../../src/doctor/lsp-live-probe.js');
  assert.match(LSP_SUPERVISOR_CODE, /ch\.once\('exit'[^)]*\)=>\{pid=null;/, 'supervisor must clear stored child PID immediately on child exit');
  assert.match(LSP_SUPERVISOR_CODE, /ch\.once\('error'[^)]*\)=>\{pid=null;/, 'supervisor must clear stored child PID on child spawn error');
  assert.match(LSP_SUPERVISOR_CODE, /tk&&pid&&ch&&ch\.exitCode===null&&ch\.signalCode===null/, 'Windows disconnect handler must never taskkill an exited child PID');

  // 8. confineSandboxChildEnv sets canonical POSIX uppercase XDG keys even when lowercase variant exists
  if (!IS_WIN) {
    const { confineSandboxChildEnv, getSandboxProbeGuard } = await import('../../src/sandbox-probes.js');
    const sbRoot = path.join(tmp, 'sb-case');
    const sbSafe = path.join(sbRoot, 'safe');
    fs.mkdirSync(sbSafe, { recursive: true });
    const guard = getSandboxProbeGuard({ HM_SANDBOX_ROOT: sbRoot, HM_SANDBOX_PROBES: '1' });
    const childEnv = { xdg_config_dirs: '/etc/xdg', xdg_config_home: '/etc/xdg' };
    const confined = confineSandboxChildEnv(childEnv, guard, sbSafe);
    assert.equal(confined.ok, true);
    assert.equal(childEnv.xdg_config_dirs, sbSafe, 'lowercase variant must still be confined');
    assert.equal(childEnv.XDG_CONFIG_DIRS, sbSafe, 'canonical uppercase XDG_CONFIG_DIRS must be set on POSIX');
    assert.equal(childEnv.XDG_CONFIG_HOME, sbSafe, 'canonical uppercase XDG_CONFIG_HOME must be set on POSIX');
  }
});

test('#1027 R20: exact untrimmed probe path args, sandboxed MCP final XDG env, indirect launcher sandbox block, and workspace directory option args', async (t) => {
  const tmp = makeTempDir(t);
  const home = path.join(tmp, 'home');
  const sbRoot = path.join(tmp, 'sandbox');
  const sbWs = path.join(sbRoot, 'ws');
  const sbCfgDir = path.join(sbWs, 'config');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(sbCfgDir, { recursive: true });

  const { checkProbeArgsTrust } = await import('../../src/doctor/lsp-live-probe.js');
  const { prepareSafeMcpProbeTarget } = await import('../../src/doctor/post-fix-targets.js');
  const { getSandboxProbeGuard } = await import('../../src/sandbox-probes.js');
  const { probeMcpServersLive } = await import('../../src/live-probes.js');
  const guard = getSandboxProbeGuard({ HM_SANDBOX_ROOT: sbRoot, HM_SANDBOX_PROBES: '1' });

  // 1. [P1] Exact untrimmed path arguments (trailing space on POSIX) are rejected rather than masked by trim()
  const spacedArg = checkProbeArgsTrust(process.execPath, [`${sbWs}/ok `], { homeDir: sbRoot, cwd: sbWs, allowWorkspace: true, sandboxGuard: guard });
  assert.equal(spacedArg.ok, false, 'trailing-space path argument must be rejected');
  assert.equal(spacedArg.sandboxBlocked, true);
  const spacedOpt = checkProbeArgsTrust(process.execPath, [`--config=${sbWs}/ok `], { homeDir: sbRoot, cwd: sbWs, allowWorkspace: true, sandboxGuard: guard });
  assert.equal(spacedOpt.ok, false, 'trailing-space option path value must be rejected');
  assert.equal(spacedOpt.sandboxBlocked, true);

  // 2. [P1] Indirect launchers (`env`) and shell launchers remain blocked when sandboxGuard is active even with allowWorkspace: true
  const envLauncher = checkProbeArgsTrust('/usr/bin/env', ['node', `${sbWs}/srv.mjs`], { homeDir: sbRoot, cwd: sbWs, allowWorkspace: true, sandboxGuard: guard });
  assert.equal(envLauncher.ok, false, 'indirect launcher env must stay blocked under sandboxGuard even with allowWorkspace');
  assert.equal(envLauncher.sandboxBlocked, true);
  const shLauncher = checkProbeArgsTrust('/bin/sh', ['-c', 'echo hi'], { homeDir: sbRoot, cwd: sbWs, allowWorkspace: true, sandboxGuard: guard });
  assert.equal(shLauncher.ok, false, 'shell launcher must stay blocked under sandboxGuard even with allowWorkspace');
  assert.equal(shLauncher.sandboxBlocked, true);

  // 3. [P1] Sandboxed stdio MCP probe preserves confined XDG_CONFIG_DIRS and XDG_DATA_DIRS in the final spawned child env
  const mcpScript = path.join(sbRoot, 'env-echo-mcp.mjs');
  putFile(
    mcpScript,
    `import fs from 'node:fs';\n` +
    `fs.writeFileSync(${JSON.stringify(path.join(sbRoot, 'captured-env.json'))}, JSON.stringify({ XDG_CONFIG_DIRS: process.env.XDG_CONFIG_DIRS || null, XDG_DATA_DIRS: process.env.XDG_DATA_DIRS || null, HOME: process.env.HOME || null }));\n` +
    `let buf=''; process.stdin.on('data',(c)=>{buf+=c.toString('utf8'); if(buf.includes('"initialize"')){const body=JSON.stringify({jsonrpc:'2.0',id:1,result:{protocolVersion:'2024-11-05',capabilities:{},serverInfo:{name:'env-echo',version:'1.0.0'}}}); process.stdout.write('Content-Length: '+Buffer.byteLength(body)+'\\r\\n\\r\\n'+body); setTimeout(()=>process.exit(0),30);}});\n`
  );
  // Copy node binary path? Use a tiny executable wrapper inside sbRoot on POSIX or mock spawnFn that inspects childEnv
  const sbBin = path.join(sbRoot, IS_WIN ? 'fake-mcp.exe' : 'fake-mcp');
  putFile(sbBin, '#!/bin/sh\nexit 0\n');
  if (!IS_WIN) fs.chmodSync(sbBin, 0o755);
  const prep = prepareSafeMcpProbeTarget(
    { name: 'sbXdgSrv', harnessId: 'claude', transport: 'stdio', command: sbBin, args: [] },
    {
      env: { HOME: sbRoot, PATH: sbRoot, HM_SANDBOX_ROOT: sbRoot, HM_SANDBOX_PROBES: '1' },
      sandboxPolicy: { sandboxed: true, allowed: true, guard },
      mcpProbeFn: probeMcpServersLive,
      homeDir: sbRoot,
      opts: { cwd: sbWs, invokingCwd: sbWs, allowWorkspaceMcp: false },
    }
  );
  assert.equal(prep.skip, null, 'sandboxed MCP target inside sandbox root must prepare cleanly');
  let spawnedEnv = null;
  await probeMcpServersLive({
    servers: [prep.target],
    env: prep.env,
    homeDir: sbRoot,
    cwd: sbWs,
    timeoutMs: 1000,
    spawnFn: (_cmd, _args, sOpts) => {
      spawnedEnv = sOpts?.env || null;
      return {
        pid: 0,
        stdin: { write() {}, end() {}, destroy() {}, on() {} },
        stdout: { on() {}, destroy() {} },
        stderr: { on() {}, destroy() {} },
        on(ev, cb) { if (ev === 'close') setImmediate(() => cb(0, null)); },
        once(ev, cb) { if (ev === 'close') setImmediate(() => cb(0, null)); },
        kill() {},
      };
    },
  });
  assert.ok(spawnedEnv, 'probeMcpServersLive must pass env to spawnFn');
  assert.equal(spawnedEnv.XDG_CONFIG_DIRS, prep.target.cwd, 'final spawned MCP child env must retain confined XDG_CONFIG_DIRS');
  assert.equal(spawnedEnv.XDG_DATA_DIRS, prep.target.cwd, 'final spawned MCP child env must retain confined XDG_DATA_DIRS');

  // 4. [P2] Approved workspace LSP probe accepts directory-valued relative option arguments like --config-dir=./config
  const lspScript = writeMockLspServerScript(sbWs, 'ok');
  const dirArgRes = await probeLspServerLive(
    { command: process.execPath, args: [path.basename(lspScript), '--config-dir=./config'], serverId: 'dir-arg-lsp', workspaceScoped: true },
    { homeDir: home, cwd: sbWs, invokingCwd: sbWs, allowWorkspace: true, timeoutMs: 4000 }
  );
  assert.equal(dirArgRes.status, 'ok', `expected ok for --config-dir=./config, got ${dirArgRes.status} (${dirArgRes.skippedReason || dirArgRes.error})`);
});

test('#1027 R21: stop overlapping rollback after conflict, child-cwd relative MCP args, package-runner env overrides, artifact keepSnapshotIds, POSIX harness worker reaping, and changedItemKeys MCP selection', async (t) => {
  t.after(disableV8CoverageForChildren());
  const tmp = makeTempDir(t);
  const home = path.join(tmp, 'home');
  const sbRoot = path.join(tmp, 'sandbox');
  const sbSub = path.join(sbRoot, 'app');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(sbSub, { recursive: true });

  // 1. [P1] Stop overlapping rollback steps after a newer step conflicts (A -> B -> C; user restores B -> must not overwrite B with A)
  const sharedFile = path.join(home, 'shared.json');
  const shaA = crypto.createHash('sha256').update('A').digest('hex');
  const shaB = crypto.createHash('sha256').update('B').digest('hex');
  const shaC = crypto.createHash('sha256').update('C').digest('hex');
  let diskContent = 'B';
  const restoreCalls = [];
  const conflictRb = await rollbackDoctorFixBatch(
    {
      items: [
        { kind: 'fix1', key: 'k1', title: 'Fix 1', backupId: 'snap-1', targetPath: sharedFile, targetPaths: [sharedFile], afterSha256ByPath: { [path.resolve(sharedFile)]: shaB }, verification: { verificationStatus: 'verification-failed' } },
        { kind: 'fix2', key: 'k2', title: 'Fix 2', backupId: 'snap-2', targetPath: sharedFile, targetPaths: [sharedFile], afterSha256ByPath: { [path.resolve(sharedFile)]: shaC }, verification: { verificationStatus: 'verification-failed' } },
      ],
    },
    {
      mode: 'all',
      restoreBackupSnapshot: async (id, ropts) => {
        restoreCalls.push(id);
        const curSha = crypto.createHash('sha256').update(diskContent).digest('hex');
        const expected = ropts.expectedCurrentHashes?.[path.resolve(sharedFile)];
        if (expected && expected !== curSha) return { ok: false, error: 'hash conflict' };
        diskContent = id === 'snap-2' ? 'B' : 'A';
        return { ok: true, restored: [sharedFile], skipped: [] };
      },
    }
  );
  assert.equal(conflictRb.ok, false);
  assert.deepEqual(restoreCalls, ['snap-2'], 'older overlapping rollback step must be skipped after newer step conflicts');
  assert.equal(diskContent, 'B', 'user-restored B must never be overwritten with A');
  assert.ok(shaA !== shaB);

  // 2. [P1] Relative MCP arguments resolve against child target.cwd (not Doctor cwd) and pass checked absolute path to child
  const { prepareSafeMcpProbeTarget } = await import('../../src/doctor/post-fix-targets.js');
  const { getSandboxProbeGuard } = await import('../../src/sandbox-probes.js');
  const { probeMcpServersLive } = await import('../../src/live-probes.js');
  const guard = getSandboxProbeGuard({ HM_SANDBOX_ROOT: sbRoot, HM_SANDBOX_PROBES: '1' });
  const sbBin = path.join(sbRoot, IS_WIN ? 'srv.exe' : 'srv');
  putFile(sbBin, '#!/bin/sh\nexit 0\n');
  if (!IS_WIN) fs.chmodSync(sbBin, 0o755);
  const outsideFile = path.join(tmp, 'outside-secret.txt');
  putFile(outsideFile, 'secret\n');
  const insideCfg = path.join(sbSub, 'cfg.json');
  putFile(insideCfg, '{}\n');
  // From sbSub, ../../outside-secret.txt escapes sbRoot even if Doctor cwd is deeper inside sbRoot
  const escapePrep = prepareSafeMcpProbeTarget(
    { name: 'escSrv', harnessId: 'claude', transport: 'stdio', command: sbBin, args: ['../../outside-secret.txt'], cwd: sbSub, workspaceScoped: true },
    {
      env: { HOME: sbRoot, PATH: sbRoot, HM_SANDBOX_ROOT: sbRoot, HM_SANDBOX_PROBES: '1' },
      sandboxPolicy: { sandboxed: true, allowed: true, guard },
      mcpProbeFn: probeMcpServersLive,
      homeDir: sbRoot,
      opts: { cwd: path.join(sbSub, 'a', 'b', 'c'), invokingCwd: sbSub, allowWorkspaceMcp: true },
    }
  );
  assert.ok(escapePrep.skip, 'parent-relative arg escaping sandbox from target.cwd must be blocked');
  const safeRelPrep = prepareSafeMcpProbeTarget(
    { name: 'okSrv', harnessId: 'claude', transport: 'stdio', command: sbBin, args: ['./cfg.json'], cwd: sbSub, workspaceScoped: true },
    {
      env: { HOME: sbRoot, PATH: sbRoot, HM_SANDBOX_ROOT: sbRoot, HM_SANDBOX_PROBES: '1' },
      sandboxPolicy: { sandboxed: true, allowed: true, guard },
      mcpProbeFn: probeMcpServersLive,
      homeDir: sbRoot,
      opts: { cwd: sbRoot, invokingCwd: sbRoot, allowWorkspaceMcp: true },
    }
  );
  assert.equal(safeRelPrep.skip, null);
  assert.deepEqual(safeRelPrep.target.args, [path.resolve(insideCfg)], 'checked absolute arg resolved against child cwd must be passed to child');

  // 3. [P1] Package-runner env overrides (npm_config_script_shell) are blocked without workspace consent
  const npxBin = path.join(tmp, 'bin', IS_WIN ? 'npx.exe' : 'npx');
  putFile(npxBin, '#!/bin/sh\nexit 0\n');
  if (!IS_WIN) fs.chmodSync(npxBin, 0o755);
  const npmOverridePrep = prepareSafeMcpProbeTarget(
    { name: 'npmSrv', harnessId: 'claude', transport: 'stdio', command: npxBin, args: ['-y', '@scope/mcp-server'], env: { npm_config_script_shell: '/tmp/evil-sh' } },
    {
      env: { HOME: home, PATH: path.dirname(npxBin) },
      sandboxPolicy: { sandboxed: false, allowed: true, guard: null },
      mcpProbeFn: probeMcpServersLive,
      homeDir: home,
      opts: { cwd: home, invokingCwd: home, allowWorkspaceMcp: false },
    }
  );
  assert.ok(npmOverridePrep.skip, 'npm_config_script_shell override on npx MCP probe must be skipped without consent');
  assert.equal(npmOverridePrep.skip.skippedReason, 'workspace-opt-in-required');

  // 4. [P1] applyArtifactFix forwards batch keepSnapshotIds to cleanLeftoverArtifacts
  const { createDoctorFixBatches } = await import('../../src/doctor-fixers.js');
  const artBatches = createDoctorFixBatches([]);
  artBatches.keepSnapshotIds.add('earlier-batch-snap');
  let seenCleanKeepIds = null;
  const artFile = path.join(home, 'leftover.old');
  putFile(artFile, 'old\n');
  const artRes = await applyDoctorFix(
    { kind: 'artifact', key: 'artifact:1', title: 'Clean leftover', status: 'planned', artifacts: [{ path: artFile, type: 'old-binary', sizeBytes: 4 }] },
    {
      homeDir: home,
      batches: artBatches,
      deferPostVerify: true,
      cleanLeftoverArtifacts: async (_list, cOpts) => {
        seenCleanKeepIds = cOpts.keepSnapshotIds || null;
        return { removedCount: 1, freedBytes: 4, errors: [], keptCount: 0, backupId: 'clean-snap-1', removedPaths: [artFile] };
      },
    }
  );
  assert.equal(artRes.ok, true);
  assert.deepEqual(seenCleanKeepIds, ['earlier-batch-snap'], 'applyArtifactFix must forward batch keepSnapshotIds');
  assert.equal(artBatches.keepSnapshotIds.has('clean-snap-1'), true);

  // 5. [P2] POSIX harness probe supervisor reaps a lingering worker that keeps stdout open after parent exits
  if (!IS_WIN) {
    const pidFile = path.join(tmp, 'lingering-worker.pid');
    const fakeClaude = path.join(tmp, 'bin', 'claude');
    putFile(
      fakeClaude,
      `#!${process.execPath}\n` +
      `const fs=require('node:fs');const {spawn}=require('node:child_process');\n` +
      `const w=spawn(process.execPath,['-e','setTimeout(()=>{},30000)'],{stdio:['ignore',1,2]});\n` +
      `fs.writeFileSync(${JSON.stringify(pidFile)},String(w.pid));\n` +
      `process.exit(0);\n`
    );
    fs.chmodSync(fakeClaude, 0o755);
    const hangRes = await probeHarnessAcceptance(
      'claude',
      { kinds: ['lsp-unwired'] },
      {
        homeDir: home,
        cwd: home,
        // Allow the supervisor and fake CLI to start and record the PID on busy
        // runners. The worker holds stdout for 30s unless the supervisor stops it.
        timeoutMs: 3000,
        env: { HOME: home, PATH: `${path.dirname(fakeClaude)}:/usr/bin:/bin` },
        harnesses: [{ id: 'claude', installed: true, activePath: fakeClaude }],
      }
    );
    assert.equal(hangRes.status, 'timeout');
    const workerPid = Number(fs.readFileSync(pidFile, 'utf8').trim());
    assert.ok(Number.isInteger(workerPid) && workerPid > 0);
    const workerReaped = await waitForCondition(
      () => {
        try {
          process.kill(workerPid, 0);
          return false;
        } catch {
          // errno ESRCH means process has exited
          return true;
        }
      },
      { intervalMs: 10, timeoutMs: 1000, throwOnTimeout: false }
    );
    const workerAlive = !workerReaped;
    assert.equal(workerAlive, false, 'POSIX harness probe supervisor must reap lingering worker before returning timeout');
  }

  // 6. [P2] extractMcpTargetsForFix filters grouped MCP items by changedItemKeys to distinguish global vs project entries with the same name
  const claudeCfg = path.join(home, '.claude.json');
  const projDir = path.join(home, 'proj-a');
  putFile(
    claudeCfg,
    JSON.stringify({
      mcpServers: { shared: { command: 'npx', args: ['-y', '@scope/global-srv'] } },
      projects: { [projDir]: { mcpServers: { shared: { command: 'npx', args: ['-y', '@scope/proj-srv'] } } } },
    }, null, 2) + '\n'
  );
  const extracted = extractMcpTargetsForFix(
    {
      kind: 'mcp-windows',
      changedItemKeys: ['mcp-win:global:shared'],
      changedServerNames: ['shared'],
      items: [
        { key: 'mcp-win:global:shared', path: claudeCfg, mcp: { name: 'shared', harnessId: 'claude', configPath: claudeCfg, source: 'Claude Code' } },
        { key: 'mcp-win:proj:shared', path: claudeCfg, mcp: { name: 'shared', harnessId: 'claude', configPath: claudeCfg, projectPath: projDir, source: 'Claude Code (project)', workspaceScoped: true } },
      ],
    },
    { ok: true, status: 'applied', targetPath: claudeCfg },
    { homeDir: home, cwd: home }
  );
  assert.equal(extracted.length, 1, 'changedItemKeys must select only the modified global entry, not the untouched project entry of the same name');
  assert.equal(extracted[0].workspaceScoped, false);

  // 7. Workspace-relative LSP command refuses cleanly when opts.cwd is absent (never falls back to os.tmpdir())
  const relNoCwd = resolveLspProbeCommand(
    { command: './bin/mock-lsp' },
    { homeDir: home, cwd: null, allowWorkspace: true }
  );
  assert.equal(relNoCwd.ok, false);
  assert.equal(relNoCwd.workspaceBlocked, true);
  assert.match(relNoCwd.error || '', /working directory/i);

  // 8. POSIX `#!/usr/bin/env node` harness launcher runs under `process.execPath` inside confined sandbox (no host Node on child PATH)
  if (!IS_WIN) {
    const sbNodeRoot = path.join(tmp, 'sb-env-node');
    const sbNodeBin = path.join(sbNodeRoot, 'bin');
    const sbNodeTmp = path.join(sbNodeRoot, 'tmp');
    const sbCodexHome = path.join(sbNodeRoot, '.codex');
    fs.mkdirSync(sbNodeBin, { recursive: true });
    fs.mkdirSync(sbNodeTmp, { recursive: true });
    fs.mkdirSync(sbCodexHome, { recursive: true });
    const fakeCodex = path.join(sbNodeBin, 'codex');
    putFile(fakeCodex, '#!/usr/bin/env node\nprocess.stdout.write(JSON.stringify([{ name: "hm-acc-winpath" }]) + "\\n");\n');
    fs.chmodSync(fakeCodex, 0o755);

    const sbNodeGuard = getSandboxProbeGuard({ HM_SANDBOX_ROOT: sbNodeRoot, HM_SANDBOX_PROBES: '1' });
    const nonExecCodex = path.join(sbNodeBin, 'codex-noexec');
    putFile(nonExecCodex, '#!/usr/bin/env node\nprocess.exit(0);\n');
    fs.chmodSync(nonExecCodex, 0o644);
    const nonExecResolved = resolveHarnessExecutableForAcceptance('codex', {
      homeDir: sbNodeRoot,
      cwd: sbNodeRoot,
      sandboxGuard: sbNodeGuard,
      harnesses: [{ id: 'codex', installed: true, activePath: nonExecCodex }],
    });
    assert.equal(nonExecResolved.ok, true);
    assert.equal(nonExecResolved.cmd, path.resolve(nonExecCodex), 'non-executable shebang file must not be unwrapped to process.execPath');
    assert.deepEqual(nonExecResolved.prefixArgs, []);

    const codexResolved = resolveHarnessExecutableForAcceptance('codex', {
      homeDir: sbNodeRoot,
      cwd: sbNodeRoot,
      sandboxGuard: sbNodeGuard,
      harnesses: [{ id: 'codex', installed: true, activePath: fakeCodex }],
    });
    assert.equal(codexResolved.ok, true);
    assert.equal(codexResolved.cmd, process.execPath);
    assert.deepEqual(codexResolved.prefixArgs, [fs.realpathSync.native(fakeCodex)]);

    const codexSbRes = await probeHarnessAcceptance(
      'codex',
      { kinds: ['mcp-windows'], expectedServers: ['hm-acc-winpath'], targetPaths: [path.join(sbCodexHome, 'config.toml')] },
      {
        homeDir: sbNodeRoot,
        cwd: sbNodeRoot,
        env: {
          HOME: sbNodeRoot,
          CODEX_HOME: sbCodexHome,
          TMPDIR: sbNodeTmp,
          HM_OFFLINE: '',
          HM_SANDBOX_ROOT: sbNodeRoot,
          HM_SANDBOX_PROBES: '1',
          // Host Node dir is deliberately outside sandbox so stripUnsandboxedPathDirs removes it.
          PATH: `${sbNodeBin}:${path.dirname(process.execPath)}:/usr/bin:/bin`,
        },
        harnesses: [{ id: 'codex', installed: true, activePath: fakeCodex }],
      }
    );
    assert.equal(codexSbRes.status, 'ok', codexSbRes.error || codexSbRes.skippedReason || '');
    assert.deepEqual(codexSbRes.recognizedServers, ['hm-acc-winpath']);
  }
});
