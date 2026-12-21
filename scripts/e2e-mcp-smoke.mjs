#!/usr/bin/env node
// Live stdio MCP E2E gate (#477): drives the real `hm mcp-server` over JSON-RPC 2.0 in a throwaway
// sandbox HOME, with write, read-only and troubleshooting sessions. Exit 0 on pass, 1 on the first failure.
// Coverage guard (#554): every tool, inputSchema property, enum value, boolean branch, and integer
// bound reported by the live `tools/list` needs a successful call below, or a reason in
// `COVERAGE_SKIPS`.
// Everything that writes stays in the sandbox. `hm_ps`, `includeDesktop`, and `hm_wsl_status` read
// host state, so the transcript is also checked for the real home directory and hostname.
// Zero runtime dependencies; Node >=20 ESM; shell: false.

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

import { createTroubleshootSession, drainTroubleshootOutbox } from '../src/troubleshoot-session.js';
import { findIdentityLeaks, hostFingerprint } from './lib/qa-privacy.mjs';
import { evaluateMcpCoverage, invalidProbes } from './lib/mcp-e2e-coverage.mjs';

const HM_BIN = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'hm.js');
const REQUEST_TIMEOUT_MS = 90_000;
const DISCOVER_MAX_BYTES = 128 * 1024;
// The sandbox user name. It must never reach the client: home paths are reported as `~`.
const USER_MARKER = 'hmleakuser477';
// Synthetic, assembled at run time so secret scanners do not flag this file.
const SECRET = ['sk', 'ant', 'api03', 'E2e477'.repeat(8)].join('-');

const READ_TOOLS = [
  'hm_backup_diff',
  'hm_backup_log',
  'hm_backups_list',
  'hm_discover',
  'hm_doctor',
  'hm_doctor_explain',
  'hm_doctor_plan',
  'hm_ecosystem',
  'hm_hooks',
  'hm_lsp_list',
  'hm_mcp_health',
  'hm_mcp_list',
  'hm_ps',
  'hm_skills',
  'hm_status',
  'hm_wsl_status',
];
const WRITE_TOOLS = ['hm_backup_create', 'hm_doctor_fix'];
// `tool`, `tool.prop`, or `tool.prop=value` -> why it cannot run live. Nothing needs one today.
const SESSION_TOOLS = ['hm_doctor_recheck', 'hm_session_context', 'hm_session_draft_bug', 'hm_session_report_fix'];
const COVERAGE_SKIPS = {};
// Listed by hand, not read from the schema, so a new value fails the coverage guard.
const ECOSYSTEM_SECTIONS = ['all', 'mcp', 'skills', 'lsp', 'configs', 'rules', 'hooks'];
const DISCOVER_KINDS = ['all', 'new', 'cli', 'apps', 'utils', 'mcp', 'skills', 'lsp'];
const DISCOVER_CATEGORIES = ['all', 'workflow', 'writing', 'frontend', 'backend', 'cloud', 'security', 'testing', 'ai'];
const TIER1_FIX_KINDS = [
  'auth-perms',
  'hook-crlf',
  'path-hygiene',
  'stale-lock',
  'artifact',
  'path',
  'not-in-path',
  'lsp-off-path',
  'cache-bloat',
  'skill-override',
];
// Only hm_doctor_fix accepts explicitly named Tier 2 edits.
const FIX_KINDS = [...TIER1_FIX_KINDS, 'mcp-windows', 'lsp-unwired', 'project-mcp-missing'];
// `hm_discover` `kind` -> the echoed `filter`.
const DISCOVER_FILTERS = { all: 'all', new: 'new', cli: 'cli', apps: 'app', utils: 'utility', mcp: 'mcp', skills: 'skill', lsp: 'lsp' };
// `hm_ecosystem` `section` -> the payload keys it returns besides `section` and `summary`.
const SECTION_KEYS = {
  mcp: ['mcpServers', 'mcpGroups'],
  skills: ['skills'],
  lsp: ['lsps'],
  configs: ['configs'],
  rules: ['rules'],
  hooks: ['hooks'],
};
SECTION_KEYS.all = Object.values(SECTION_KEYS).flat();
// Rejected by the shared `cwd` check before any file system or network access.
const REMOTE_PATHS = ['\\\\fileserver\\share', '\\\\wsl.localhost\\Ubuntu\\home', '\\\\wsl$\\Ubuntu', '//fileserver/share'];

function writeFile(file, text, mode = 0o600) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, text, { mode });
}

/**
 * The Jan desktop app with an x86 binary: every scan finds it, and no x64 or arm64 host runs it
 * natively, so Doctor reports `arch-app:jan`. Each OS looks for it in a different place.
 */
function plantDesktopApp(home, localAppData) {
  const bin = Buffer.alloc(128);
  if (process.platform === 'win32') {
    bin.write('MZ', 0, 'latin1');
    bin.writeUInt32LE(64, 0x3c);
    bin.write('PE\0\0', 64, 'latin1');
    bin.writeUInt16LE(0x014c, 68); // IMAGE_FILE_MACHINE_I386
    writeFile(path.join(localAppData, 'Programs', 'jan', 'Jan.exe'), bin);
  } else if (process.platform === 'darwin') {
    bin.writeUInt32BE(0xcefaedfe, 0); // thin 32-bit Mach-O, little-endian
    bin.writeUInt32LE(7, 4); // CPU_TYPE_X86
    const contents = path.join(home, 'Applications', 'Jan.app', 'Contents');
    const keys = { CFBundleIdentifier: 'ai.jan.app', CFBundleExecutable: 'Jan', CFBundleShortVersionString: '0.0.1' };
    const dict = Object.entries(keys).map(([k, v]) => `<key>${k}</key><string>${v}</string>`).join('');
    writeFile(path.join(contents, 'Info.plist'), `<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0"><dict>${dict}</dict></plist>\n`);
    writeFile(path.join(contents, 'MacOS', 'Jan'), bin);
  } else {
    bin.write('\x7fELF', 0, 'latin1');
    bin.set([1, 1, 1], 4); // 32-bit, little-endian, version 1
    bin.writeUInt16LE(3, 18); // EM_386
    writeFile(path.join(home, 'Applications', 'Jan.AppImage'), bin);
  }
}

/**
 * `hm_doctor_fix` `skill-override` (#584): the dry run shows a redacted diff for the strictly older
 * copy and skips the equal-version edit; apply relinks only the older copy, behind a backup.
 */
async function assertSkillOverrideFix(server, sandbox) {
  const read = (file) => fs.readFileSync(file, 'utf8');
  const original = { drift: read(sandbox.skills.drift), edited: read(sandbox.skills.edited), pinned: read(sandbox.skills.pinned) };
  const bySkill = (records, name) => records.find((r) => r.skillName === name);

  const plan = await server.call('hm_doctor_fix', { dryRun: true, kind: 'skill-override' });
  const drift = bySkill(plan.planned, 'e2e-drift');
  assert.ok(drift, `e2e-drift is planned: ${JSON.stringify(plan).slice(0, 400)}`);
  assert.equal(drift.fixTier, 'confirm-with-diff');
  assert.deepEqual(drift.canonical, { scopeId: 'agents', version: '1.2.0' });
  assert.deepEqual(drift.targets, [{ scopeId: 'claude', version: '1.0.0', identical: false, olderVersion: true }]);
  assert.match(drift.diffText, /-old body/);
  assert.match(drift.diffText, /\+updated body/);
  assert.match(drift.diffText, /^=== claude \(1\.0\.0\) -> agents \(1\.2\.0\)/);
  assert.match(drift.summary, /~[\\/]\.agents[\\/]skills[\\/]e2e-drift/, 'the summary shows home as ~');
  const edited = bySkill(plan.skipped, 'e2e-edited');
  assert.ok(edited, `e2e-edited is skipped: ${JSON.stringify(plan).slice(0, 400)}`);
  assert.match(edited.reason, /local edits/);
  assert.equal(bySkill([...plan.planned, ...plan.skipped, ...plan.failed], 'e2e-pinned'), undefined, 'a pinned skill is never planned');
  assert.equal(plan.summary.planned, 1, JSON.stringify(plan.summary));
  assert.deepEqual(
    { drift: read(sandbox.skills.drift), edited: read(sandbox.skills.edited), pinned: read(sandbox.skills.pinned) },
    original,
    'a dry run changes no skill'
  );

  // Without `kind`, skill drift is reported as skipped and never applied.
  const unfiltered = await server.call('hm_doctor_fix', { dryRun: true });
  const unfilteredDrift = unfiltered.skipped.find((r) => r.key === 'skill-override:e2e-drift');
  assert.match(unfilteredDrift?.reason || '', /kind "skill-override"/, JSON.stringify(unfiltered.skipped).slice(0, 400));

  const applied = await server.call('hm_doctor_fix', { kind: 'skill-override' });
  assert.equal(applied.mode, 'apply');
  assert.equal(applied.summary.applied, 1, JSON.stringify(applied).slice(0, 400));
  assert.ok(applied.backupId, 'the mandatory MCP snapshot was taken');
  assert.ok(bySkill(applied.applied, 'e2e-drift')?.backupId, 'the skill resolver backed up the replaced copy');
  assert.match(read(sandbox.skills.drift), /version: 1\.2\.0/, 'the older copy now follows the canonical skill');
  assert.equal(read(sandbox.skills.edited), original.edited, 'the equal-version local edit is untouched');
  assert.equal(read(sandbox.skills.pinned), original.pinned, 'the pinned copy is untouched');
}

function createSandbox() {
  // `.native` also expands Windows 8.3 names (`RUNNER~1`): HOME must be spelled the way the OS
  // reports paths under it, as a real profile directory is.
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'hm-e2e-mcp-')));
  const home = path.join(root, 'Users', USER_MARKER);
  const work = path.join(home, 'work');
  // A second workspace with its own fixtures, so a `cwd` that is ignored changes the result.
  const project = path.join(home, 'project');
  const dirs = {
    APPDATA: path.join(home, 'AppData', 'Roaming'),
    LOCALAPPDATA: path.join(home, 'AppData', 'Local'),
    XDG_CONFIG_HOME: path.join(home, '.config'),
    XDG_CACHE_HOME: path.join(home, '.cache'),
    TMPDIR: path.join(root, 'tmp'),
  };
  for (const dir of [work, ...Object.values(dirs)]) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });

  // Fixtures that make each read option observable (#589). The servers execute none of them.
  plantDesktopApp(home, dirs.LOCALAPPDATA);
  // ripgrep in a well-known user bin directory: the only utility a sandbox scan can find.
  const rg = process.platform === 'win32' ? 'rg.exe' : 'rg';
  writeFile(path.join(home, '.local', 'bin', rg), '#!/bin/sh\nexit 0\n', 0o700);
  // Two OpenCode language servers with workspace-relative commands: listed without a binary.
  const lsp = { 'e2e-a': { command: ['./bin/e2e-a-lsp'] }, 'e2e-b': { command: ['./bin/e2e-b-lsp'] } };
  writeFile(path.join(home, '.config', 'opencode', 'opencode.json'), JSON.stringify({ lsp }));
  // A group-readable credentials file: the `auth-perms` fix plans a chmod on POSIX.
  const credentials = path.join(home, '.claude', '.credentials.json');
  writeFile(credentials, '{}\n');
  fs.chmodSync(credentials, 0o644);

  writeFile(path.join(project, '.claude', 'skills', 'e2e-project', 'SKILL.md'), '---\nname: e2e-project\ndescription: E2E fixture\n---\n');
  writeFile(
    path.join(project, '.claude', 'settings.json'),
    JSON.stringify({ hooks: { PreToolUse: [{ hooks: [{ type: 'command', command: 'true' }] }] } })
  );
  const settings = path.join(home, '.claude', 'settings.json');
  const hookScript = path.join(home, '.claude', 'hooks', 'e2e.sh');
  writeFile(hookScript, '#!/bin/sh\r\nexit 0\r\n');
  for (const skill of ['e2e-alpha', 'e2e-beta']) {
    writeFile(path.join(home, '.claude', 'skills', skill, 'SKILL.md'), `---\nname: ${skill}\ndescription: E2E fixture\n---\n`);
  }
  // Skill drift (#584): `e2e-drift` has a strictly older Claude copy that `skill-override` relinks;
  // `e2e-edited` has an equal-version local edit it must leave alone; `e2e-pinned` is kept separate
  // by `pinnedSkillOverrides`, so Doctor never reports it.
  const skillMd = (name, version, body) => `---\nname: ${name}\ndescription: E2E fixture\nversion: ${version}\n---\n${body}\n`;
  const skillFile = (scope, name) => path.join(home, scope, 'skills', name, 'SKILL.md');
  writeFile(skillFile('.agents', 'e2e-drift'), skillMd('e2e-drift', '1.2.0', 'updated body'));
  writeFile(skillFile('.claude', 'e2e-drift'), skillMd('e2e-drift', '1.0.0', 'old body'));
  writeFile(skillFile('.agents', 'e2e-edited'), skillMd('e2e-edited', '1.0.0', 'upstream body'));
  writeFile(skillFile('.claude', 'e2e-edited'), skillMd('e2e-edited', '1.0.0', 'local edit'));
  writeFile(skillFile('.agents', 'e2e-pinned'), skillMd('e2e-pinned', '1.2.0', 'updated body'));
  writeFile(skillFile('.claude', 'e2e-pinned'), skillMd('e2e-pinned', '1.0.0', 'kept on purpose'));
  writeFile(
    path.join(home, '.hm-config', 'config.json'),
    `${JSON.stringify({ pinnedSkillOverrides: { 'e2e-pinned': { scopes: [], canonicalVersion: '1.2.0' } } }, null, 2)}\n`,
    0o600
  );
  writeFile(
    settings,
    `${JSON.stringify(
      {
        theme: 'dark',
        env: { ANTHROPIC_API_KEY: SECRET },
        hooks: {
          Stop: [{ hooks: [{ type: 'command', command: 'bash ~/.claude/hooks/e2e.sh', timeout: 5 }] }],
          SessionStart: [{ hooks: [{ type: 'command', command: 'true', timeout: 5 }] }],
        },
      },
      null,
      2
    )}\n`
  );
  writeFile(
    path.join(home, '.claude.json'),
    JSON.stringify({
      mcpServers: {
        e2e: { command: 'node', args: ['server.js', '--api-key', SECRET], env: { API_KEY: SECRET } },
        remote: { type: 'http', url: `https://mcp.example.test/${SECRET}` },
      },
    })
  );

  // Allowlisted environment: no host `*_HOME` / `*_CONFIG_DIR` / token variable can leak in.
  const inherited = {};
  for (const key of ['SystemRoot', 'windir', 'ComSpec', 'PATHEXT', 'SystemDrive', 'ProgramFiles', 'ProgramData']) {
    if (process.env[key]) inherited[key] = process.env[key];
  }
  const systemDirs =
    process.platform === 'win32' ? [path.join(process.env.SystemRoot || 'C:\\Windows', 'System32')] : ['/usr/bin', '/bin'];
  const env = {
    ...inherited,
    ...dirs,
    TEMP: dirs.TMPDIR,
    TMP: dirs.TMPDIR,
    PATH: [path.dirname(process.execPath), ...systemDirs].join(path.delimiter),
    HOME: home,
    USERPROFILE: home,
    USER: USER_MARKER,
    USERNAME: USER_MARKER,
    HM_CONFIG_DIR: path.join(home, '.hm-config'),
    HM_BACKUP_DIR: path.join(home, '.hm-backups'),
    NO_COLOR: '1',
    // No host binary scan, no outbound HTTP, and no fix that reaches outside the sandbox.
    HM_DISABLE_HOST_DISCOVERY: '1',
    HM_OFFLINE: '1',
    HM_SANDBOX_ROOT: root,
  };
  const skills = { drift: skillFile('.claude', 'e2e-drift'), edited: skillFile('.claude', 'e2e-edited'), pinned: skillFile('.claude', 'e2e-pinned') };
  return { root, work, project, env, settings, hookScript, skills };
}

/**
 * The transcript must not name the real home directory or hostname. Messages never print either
 * value. The Node install and this checkout are expected paths (the planted
 * `node` MCP server resolves to the former) and often sit under the real home.
 */
function assertNoHostIdentity(output) {
  const escaped = (value) => JSON.stringify(value).slice(1, -1).toLowerCase();
  const literal = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  let text = output.toLowerCase();
  const expected = [process.execPath, fs.realpathSync(process.execPath)].map((p) => path.dirname(p));
  for (const dir of [...expected, path.resolve(HM_BIN, '..', '..')]) {
    // Whole path segments only: a sibling such as `<checkout>-private` stays visible.
    text = text.replace(new RegExp(`${literal(escaped(dir))}(?![\\w.-])`, 'g'), '<expected>');
  }
  const home = os.homedir();
  if (path.parse(home).root !== home) {
    const prefix = escaped(home + path.sep);
    const masked = text.replaceAll(prefix, '<home>/');
    const at = masked.indexOf('<home>/');
    assert.equal(at, -1, `real home directory leaked: ${masked.slice(at, at + 80)}`);
  }
  // Short or generic hostnames also occur as ordinary catalog text.
  const hostname = os.hostname().toLowerCase();
  if (hostname.length >= 8 && !hostname.startsWith('localhost')) {
    const pattern = new RegExp(`(?<![a-z0-9-])${literal(hostname)}(?![a-z0-9-])`);
    assert.equal(pattern.test(text), false, 'real hostname leaked');
  }
}

function startServer(sandbox, calls, extraArgs, sessionToken = null) {
  const child = spawn(process.execPath, [HM_BIN, 'mcp-server', ...extraArgs], {
    cwd: sandbox.work,
    env: sandbox.env,
    shell: false,
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', (chunk) => (stderr += chunk));
  const pending = new Map();
  let lastTextBytes = 0;
  const transcript = [];
  // Kept so noise that arrives while nothing is pending still fails `close()`.
  let protocolError = null;
  const failAll = (err) => {
    for (const { reject } of pending.values()) reject(err);
    pending.clear();
  };
  const closed = new Promise((resolve) => {
    child.on('close', (code) => {
      failAll(new Error(`mcp-server exited with code ${code}: ${stderr}`));
      resolve(code);
    });
  });
  child.on('error', failAll);
  child.stdin.on('error', failAll);
  createInterface({ input: child.stdout }).on('line', (line) => {
    transcript.push(line);
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      protocolError ??= new Error(`non-JSON line on stdout: ${line.slice(0, 200)}`);
      failAll(protocolError);
      return;
    }
    pending.get(msg.id)?.resolve(msg);
    pending.delete(msg.id);
  });

  let nextId = 0;
  const send = (message) => child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
  const request = (method, params) => {
    const id = ++nextId;
    let timer;
    return new Promise((resolve, reject) => {
      timer = setTimeout(() => reject(new Error(`${method} timed out`)), REQUEST_TIMEOUT_MS);
      pending.set(id, { resolve, reject });
      send({ id, method, params });
    }).finally(() => clearTimeout(timer));
  };

  return {
    request,
    /** Call a tool that must succeed; returns its `structuredContent`. */
    async call(name, args = {}) {
      const started = Date.now();
      const msg = await request('tools/call', { name, arguments: args });
      assert.equal(msg.error, undefined, `${name}: ${JSON.stringify(msg.error)}`);
      const { result } = msg;
      assert.equal(result.isError, false, `${name}: ${result.content?.[0]?.text}`);
      assert.ok(result.structuredContent, `${name}: structuredContent`);
      assert.deepEqual(JSON.parse(result.content[0].text), result.structuredContent, `${name}: text matches structuredContent`);
      const bytes = (lastTextBytes = Buffer.byteLength(result.content[0].text));
      console.log(`  ok ${name} (${Date.now() - started} ms, ${bytes} B)`);
      calls.push({ name, args });
      return result.structuredContent;
    },
    /** Size of the text block returned by the latest `call`. */
    lastTextBytes: () => lastTextBytes,
    async initialize() {
      const msg = await request('initialize', {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: 'hm-e2e-mcp', version: '1' },
      });
      assert.equal(msg.result?.serverInfo?.name, 'harness-mgr', JSON.stringify(msg));
      assert.ok(msg.result.capabilities.tools);
      send({ method: 'notifications/initialized' });
    },
    /** Live tool definitions, sorted by name. */
    async tools() {
      return (await request('tools/list', {})).result.tools.sort((a, b) => a.name.localeCompare(b.name));
    },
    /** Call a tool that must fail with a JSON-RPC error code. */
    async rejects(name, args, code, label = JSON.stringify(args)) {
      const msg = await request('tools/call', { name, arguments: args });
      assert.equal(msg.error?.code, code, `${name} ${label}: ${JSON.stringify(msg).slice(0, 300)}`);
    },
    /** Call a tool whose handler must refuse the arguments with `isError: true`. */
    async fails(name, args, pattern) {
      const msg = await request('tools/call', { name, arguments: args });
      const label = `${name} ${JSON.stringify(args).slice(0, 120)}`;
      assert.equal(msg.result?.isError, true, `${label}: ${JSON.stringify(msg).slice(0, 300)}`);
      assert.equal(msg.result.structuredContent, undefined, `${label}: no structuredContent on error`);
      assert.match(msg.result.content[0].text, pattern, label);
    },
    /** Close stdin, then require a clean exit, an empty stderr, and a leak-free transcript. */
    async close() {
      child.stdin.end();
      const timer = setTimeout(() => child.kill('SIGKILL'), 15_000);
      const code = await closed;
      clearTimeout(timer);
      assert.ifError(protocolError);
      assert.equal(code, 0, `exit code; stderr: ${stderr}`);
      assert.equal(stderr, '', 'no stderr noise');
      const output = transcript.join('\n');
      assert.equal(output.includes(SECRET), false, 'planted secret leaked');
      const at = output.toLowerCase().indexOf(USER_MARKER);
      assert.equal(at, -1, `user name / home path leaked: …${output.slice(Math.max(0, at - 200), at + 60)}…`);
      assertNoHostIdentity(output);
      if (sessionToken) {
        assert.ok(!output.includes(sessionToken), 'session token leaked');
        assert.deepEqual(findIdentityLeaks(output, { secret: SECRET, expectedDirs: [path.dirname(process.execPath), path.dirname(fs.realpathSync(process.execPath))] }), []);
      }
    },
    /** Kill and wait, so the sandbox is not removed under a live process. */
    async kill() {
      child.kill('SIGKILL');
      await closed;
    },
  };
}

/**
 * Valid arguments that an invalid probe breaks in one way. Probes that drop or break `dryRun` would
 * apply fixes if validation regressed; `HM_SANDBOX_ROOT` and the sandbox HOME contain that case.
 */
function probeBase(name, snapshotId) {
  if (name === 'hm_session_draft_bug') return { title: 'Fixture issue', summary: 'Invalid settings' };
  if (name === 'hm_session_report_fix') return { summary: 'Fixed settings' };
  if (name === 'hm_backup_diff') return { id: snapshotId };
  if (name === 'hm_doctor_explain') return { kind: 'config-syntax' };
  if (name === 'hm_doctor_fix') return { dryRun: true, kind: 'hook-crlf' };
  return {};
}

async function assertInvalidArguments(server, tools, snapshotId) {
  let count = 0;
  for (const tool of tools) {
    for (const { label, args } of invalidProbes(tool, probeBase(tool.name, snapshotId))) {
      await server.rejects(tool.name, args, -32602, label);
      count++;
    }
  }
  console.log(`  ok ${count} invalid argument sets rejected with -32602 (${tools.length} tools)`);
}

/** Every `cwd` option refuses remote, blank, missing, traversal-to-missing, and non-directory paths. */
async function assertUnsafeCwd(server, tools, sandbox) {
  const withCwd = tools.filter((t) => t.inputSchema.properties?.cwd);
  assert.ok(withCwd.length > 0);
  for (const { name } of withCwd) {
    const base = probeBase(name);
    for (const cwd of REMOTE_PATHS) await server.fails(name, { ...base, cwd }, /remote, UNC, or WSL/);
    await server.fails(name, { ...base, cwd: '   ' }, /must be a non-empty local directory path/);
    for (const cwd of ['missing-dir', '../../../hm-e2e-no-such-dir', sandbox.settings]) {
      await server.fails(name, { ...base, cwd }, /must point to an existing local directory/);
    }
  }
  console.log(`  ok unsafe cwd refused (${withCwd.length} tools)`);
}

async function runWriteSession(server, sandbox) {
  console.log('# mcp-server --allow-write');
  await server.initialize();
  const tools = await server.tools();
  assert.deepEqual(
    tools.map((t) => t.name),
    [...READ_TOOLS, ...WRITE_TOOLS].sort()
  );

  await server.call('hm_backup_create');
  const backup = await server.call('hm_backup_create', { note: 'e2e' });
  assert.ok(backup.id && backup.entryCount > 0, JSON.stringify(backup));
  assert.equal(backup.note, 'e2e');

  const edited = fs.readFileSync(sandbox.settings, 'utf8').replace('"dark"', '"e2e-edited-theme"');
  fs.writeFileSync(sandbox.settings, edited);
  const diff = await server.call('hm_backup_diff', { id: backup.id });
  assert.ok(
    diff.files.some((f) => f.lines.some((l) => l.includes('e2e-edited-theme'))),
    'diff contains the edit'
  );

  const scoped = await server.call('hm_doctor_fix', { dryRun: true, cwd: sandbox.project });
  assert.equal(scoped.mode, 'dry-run');
  assert.match(scoped.cwd, /project$/);
  // Without `kind`, the plan holds the `hook-crlf` fix (and `auth-perms` on POSIX): a kind filter must drop it.
  assert.ok(scoped.planned.some((r) => r.kind === 'hook-crlf'), JSON.stringify(scoped).slice(0, 300));

  // Every `kind` as a dry run: planning never writes, and returns only records of that kind.
  const authPerms = process.platform === 'win32' ? 0 : 1;
  for (const kind of FIX_KINDS) {
    const plan = await server.call('hm_doctor_fix', { dryRun: true, kind });
    assert.equal(plan.mode, 'dry-run');
    assert.equal(plan.backupId, null);
    assert.equal(plan.summary.applied, 0, kind);
    const records = [...plan.planned, ...plan.skipped, ...plan.failed];
    const ofKind = (r) => r.kind === kind || (kind === 'path' && r.kind === 'not-in-path');
    assert.ok(records.every(ofKind), `${kind}: ${JSON.stringify(plan).slice(0, 300)}`);
    assert.equal(plan.summary.planned, plan.planned.length, kind);
    if (kind === 'hook-crlf') assert.equal(plan.summary.planned, 1, JSON.stringify(plan));
    if (kind === 'auth-perms') assert.equal(plan.summary.planned, authPerms, JSON.stringify(plan));
  }

  const hasCrlf = () => fs.readFileSync(sandbox.hookScript, 'utf8').includes('\r');
  assert.ok(hasCrlf(), 'dry runs change nothing');
  // Apply `hook-crlf` only: its target is inside the sandbox on every OS (other kinds can reach host state).
  for (const args of [{ kind: 'hook-crlf' }, { kind: 'hook-crlf', dryRun: false }]) {
    fs.writeFileSync(sandbox.hookScript, '#!/bin/sh\r\nexit 0\r\n');
    const applied = await server.call('hm_doctor_fix', args);
    assert.equal(applied.mode, 'apply');
    assert.equal(applied.summary.applied, 1, JSON.stringify(applied));
    assert.ok(applied.backupId, 'a pre-mutation backup was taken');
    assert.equal(hasCrlf(), false, 'the hook script now has LF endings');
  }

  await assertSkillOverrideFix(server, sandbox);

  const writeTools = tools.filter((t) => WRITE_TOOLS.includes(t.name));
  const before = (await server.call('hm_backups_list')).totalSnapshots;
  assert.ok(before >= 2);
  await assertInvalidArguments(server, writeTools, backup.id);
  await assertUnsafeCwd(server, writeTools, sandbox);
  assert.equal((await server.call('hm_backups_list')).totalSnapshots, before, 'rejected writes take no backup');
  return { tools, snapshotId: backup.id };
}

async function runDiscoverMatrix(server) {
  // The size budget applies to the default request (20 items per category).
  await server.call('hm_discover');
  const bytes = server.lastTextBytes();
  assert.ok(bytes < DISCOVER_MAX_BYTES, `hm_discover is ${bytes} B (budget ${DISCOVER_MAX_BYTES})`);

  const everything = await server.call('hm_discover', { onlyNew: false, limit: 0, fields: ['id', 'isNew'] });
  // Each `kind` returns only its own items; the six item kinds split `all` exactly.
  let split = 0;
  for (const kind of DISCOVER_KINDS) {
    const res = await server.call('hm_discover', { kind, limit: 3 });
    const filter = DISCOVER_FILTERS[kind];
    assert.equal(res.filter, filter);
    if (kind === 'all') {
      assert.equal(res.totalCount, everything.totalCount);
      continue;
    }
    assert.ok(res.totalCount < everything.totalCount, `${kind} filters`);
    if (kind === 'new') {
      assert.equal(res.totalCount, everything.items.filter((i) => i.isNew).length, 'new counts the new items');
      assert.ok(res.items.every((i) => i.isNew === true), 'new returns only new items');
      continue;
    }
    const kinds = kind === 'cli' ? ['cli', 'tui'] : [filter];
    assert.ok(res.items.every((i) => kinds.includes(i.discoverKind)), `${kind}: ${res.items.map((i) => i.discoverKind)}`);
    split += res.totalCount;
  }
  assert.equal(split, everything.totalCount, 'the six item kinds split `all` (a new kind needs a case here)');
  for (const category of DISCOVER_CATEGORIES) {
    const res = await server.call('hm_discover', { category, limit: 3 });
    assert.equal(res.category, category);
    assert.equal(res.filter, category === 'all' ? 'all' : 'skill');
  }
  await server.call('hm_discover', { kind: 'skills', category: 'testing' });
  const fresh = await server.call('hm_discover', { onlyNew: true, limit: 0 });
  assert.ok(fresh.totalCount < everything.totalCount, 'onlyNew filters');
  // `isNew` expires with the catalog dates, so the result may be empty; what it returns must qualify.
  assert.ok(
    fresh.items.every((i) => (i.isNew || i.isTrending) && !i.archived),
    'onlyNew returns only new or trending items'
  );
  const names = (res) => res.items.map((i) => i.name);
  const plain = await server.call('hm_discover', { trending: false, limit: 0 });
  const ranked = await server.call('hm_discover', { trending: true, limit: 0 });
  assert.equal(ranked.totalCount, plain.totalCount);
  assert.notDeepEqual(names(ranked), names(plain), 'trending reorders');
  const one = await server.call('hm_discover', { kind: 'cli', limit: 1 });
  assert.ok(one.returnedCount > 0 && one.returnedCount < one.totalCount, JSON.stringify(one).slice(0, 200));
  const unlimited = await server.call('hm_discover', { kind: 'cli', limit: 0 });
  assert.equal(unlimited.returnedCount, unlimited.totalCount, 'limit 0 is unlimited');
  // `limit` is per category and defaults to 20; the bundled catalog has more skills than that.
  const skills = await server.call('hm_discover', { kind: 'skills', limit: 500 });
  assert.ok(skills.totalCount > 20, `precondition: ${skills.totalCount} catalog skills`);
  assert.equal(skills.returnedCount, skills.totalCount, 'limit 500 returns every skill');
  assert.equal((await server.call('hm_discover', { kind: 'skills' })).returnedCount, 20, 'the default limit is 20');
  await server.fails('hm_discover', { kind: 'mcp', category: 'testing' }, /only applies when kind/);
}

async function runListMatrix(server, sandbox) {
  for (const [name, key] of [
    ['hm_skills', 'skills'],
    ['hm_mcp_list', 'mcpServers'],
    ['hm_lsp_list', 'lsps'],
    ['hm_hooks', 'hooks'],
  ]) {
    const all = await server.call(name);
    assert.ok(Array.isArray(all[key]), `${name}.${key}`);
    const capped = await server.call(name, { limit: 1 });
    assert.equal(capped.returnedCount, Math.min(1, all.totalCount), name);
    assert.equal((await server.call(name, { limit: 500 })).returnedCount, all.totalCount, name);
    assert.ok(all.totalCount >= 2, `${name}: the planted fixtures are listed`);
    assert.equal(capped.truncated, true, name);
    const scoped = await server.call(name, { cwd: sandbox.project });
    // Skills and hooks also come from `cwd`. `cwd` cannot change the `hm_mcp_list` or `hm_lsp_list`
    // result (#589): the inventory reads MCP servers and language servers from user-level sources
    // only, including the `~/.claude.json` project entries whatever `cwd` is. Only its validation shows.
    if (name === 'hm_skills' || name === 'hm_hooks') assert.ok(scoped.totalCount > all.totalCount, `${name}: cwd adds the project fixture`);
    else assert.equal(scoped.totalCount, all.totalCount, name);
  }
  const found = await server.call('hm_skills', { query: 'E2E-ALPHA' });
  assert.equal(found.totalCount, 1, 'query filters case-insensitively');
  assert.equal((await server.call('hm_skills', { query: 'no-such-skill' })).totalCount, 0);
  assert.ok((await server.call('hm_mcp_list')).totalCount >= 2, 'the planted MCP servers are listed');
  assert.ok((await server.call('hm_mcp_list', { grouped: true })).mcpGroups.length >= 2);
  assert.ok((await server.call('hm_mcp_list', { grouped: false })).mcpServers.length >= 2);
}

async function runBackupReadMatrix(server, snapshotId, sandbox) {
  const all = await server.call('hm_backups_list');
  assert.ok(all.totalSnapshots >= 2);
  assert.equal((await server.call('hm_backups_list', { limit: 1 })).returnedSnapshots, 1);
  assert.equal((await server.call('hm_backups_list', { limit: 500 })).returnedSnapshots, all.totalSnapshots);

  // More changed lines than the default `maxLines` (400) and fewer than the maximum (2000).
  const settings = JSON.parse(fs.readFileSync(sandbox.settings, 'utf8'));
  settings.e2eLines = Array.from({ length: 600 }, (_, i) => `line-${i}`);
  writeFile(sandbox.settings, `${JSON.stringify(settings, null, 2)}\n`);
  const shown = (res) => res.files.reduce((n, f) => n + f.lines.length, 0);
  const id = snapshotId;
  const diff = await server.call('hm_backup_diff', { id });
  assert.ok(diff.changedFiles > 0);
  assert.equal(diff.truncated, true);
  assert.equal(shown(diff), 400, 'the default maxLines is 400');
  const one = await server.call('hm_backup_diff', { id, path: sandbox.settings });
  assert.equal(one.totalFiles, 1, JSON.stringify(one).slice(0, 300));
  const short = await server.call('hm_backup_diff', { id, maxLines: 1 });
  assert.equal(short.truncated, true);
  assert.ok(shown(short) <= 1);
  const long = await server.call('hm_backup_diff', { id, maxLines: 2000 });
  assert.equal(long.truncated, false);
  assert.ok(shown(long) > 600, `maxLines 2000 shows the whole diff (${shown(long)} lines)`);
  const diffLive = await server.call('hm_backup_diff', { id, against: 'live', maxLines: 50 });
  assert.equal(diffLive.mode, 'snapshot-to-live');
  const diffPrev = await server.call('hm_backup_diff', { id, against: 'prev' });
  assert.equal(diffPrev.mode, 'snapshot-to-snapshot');

  const logAll = await server.call('hm_backup_log');
  assert.equal(logAll.mode, 'timeline');
  assert.ok(logAll.totalSnapshots >= 2);
  assert.equal((await server.call('hm_backup_log', { limit: 1 })).returnedSnapshots, 1);
  assert.equal((await server.call('hm_backup_log', { limit: 500 })).returnedSnapshots, logAll.totalSnapshots);
  const logFiltered = await server.call('hm_backup_log', { harness: 'claude', trigger: 'manual' });
  assert.equal(logFiltered.mode, 'timeline');
  assert.ok(Array.isArray(logFiltered.entries));
  const logPath = await server.call('hm_backup_log', { path: sandbox.settings });
  assert.equal(logPath.mode, 'path');
  assert.ok(Array.isArray(logPath.revisions) && logPath.revisions.length >= 1);

  for (const bad of ['../../../etc/passwd', '..\\..\\secrets', '/etc/passwd', ...REMOTE_PATHS]) {
    await server.fails('hm_backup_diff', { id: bad }, /must be a snapshot id/);
    await server.fails('hm_backup_diff', { id, against: bad }, /must be a snapshot id/);
    await server.fails('hm_backup_diff', { id, path: bad }, /not found in snapshot/);
  }
  await server.fails('hm_backup_diff', { id, against: '   ' }, /must not be blank/);
  await server.fails('hm_backup_diff', { id, path: '   ' }, /must not be blank/);
  await server.fails('hm_backup_log', { path: '   ' }, /must not be blank/);
  await server.fails('hm_backup_log', { harness: '   ' }, /must not be blank/);
  await server.fails('hm_backup_log', { trigger: '   ' }, /must not be blank/);
  await server.fails('hm_backup_diff', { id: '20000101T000000Z-000000' }, /Snapshot .* not found/);
  console.log('  ok unsafe snapshot ids and paths refused');
}

async function runReadOnlySession(server, writeTools, snapshotId, sandbox) {
  console.log('# mcp-server (read-only)');
  await server.initialize();
  const tools = await server.tools();
  assert.deepEqual(
    tools.map((t) => t.name),
    READ_TOOLS
  );

  // Harmless arguments: if the refusal ever regresses, a probe must not change host state.
  for (const tool of writeTools) {
    const base = probeBase(tool.name, snapshotId);
    // Refused before validation, so malformed arguments get the same code.
    for (const args of [base, { ...base, notAnOption: true }]) await server.rejects(tool.name, args, -32010);
  }
  await server.rejects('hm_no_such_tool', {}, -32602);
  console.log('  ok write tools refused with -32010');
  await assertInvalidArguments(server, tools, snapshotId);
  await assertUnsafeCwd(server, tools, sandbox);

  // The planted Jan app is found only with `includeDesktop`; its x86 binary gives a Doctor item.
  for (const includeDesktop of [true, false]) {
    const status = await server.call('hm_status', { includeDesktop });
    if (includeDesktop) assert.ok(status.desktopApps.some((a) => a.id === 'jan' && a.archMismatch), JSON.stringify(status.desktopApps));
    else assert.deepEqual(status.desktopApps, []);
    const doctor = await server.call('hm_doctor', { includeDesktop });
    assert.notEqual(doctor.mode, 'project');
    const archKeys = doctor.items.map((i) => i.key).filter((k) => k.startsWith('arch-app:'));
    if (includeDesktop) assert.ok(archKeys.includes('arch-app:jan'), JSON.stringify(archKeys));
    else assert.deepEqual(archKeys, []);
  }
  for (const flag of [true, false]) {
    const status = await server.call('hm_status', { includeUtilities: flag, includeEcosystemSummary: flag });
    assert.equal(status.ecosystemSummary !== null, flag);
    if (flag) assert.ok(status.utilities.some((u) => u.id === 'util-ripgrep'), JSON.stringify(status.utilities));
    else assert.deepEqual(status.utilities, []);
    const doctor = await server.call('hm_doctor', { project: flag, cwd: sandbox.project });
    assert.equal(doctor.mode === 'project', flag);
    if (flag) assert.match(doctor.cwd, /project$/);
  }

  // Each section returns its own payload and no other; each list matches its `summary` count.
  for (const section of ECOSYSTEM_SECTIONS) {
    const res = await server.call('hm_ecosystem', { section });
    assert.equal(res.section, section);
    const keys = SECTION_KEYS[section];
    assert.deepEqual(Object.keys(res).sort(), ['section', 'summary', 'totalCount', 'matchedCount', 'returnedCount', 'truncated', ...keys].sort(), section);
    for (const key of keys) assert.equal(res[key].length, res.summary[key], `${section}.${key}`);
    for (const key of keys.filter((k) => k !== 'rules')) assert.ok(res[key].length > 0, `${section}.${key} has the fixtures`);
  }
  const here = await server.call('hm_ecosystem');
  const there = await server.call('hm_ecosystem', { cwd: sandbox.project });
  assert.ok(there.summary.skills > here.summary.skills, 'cwd adds the project skill');

  await server.call('hm_mcp_health');
  await server.call('hm_doctor_explain', { kind: 'config-syntax', subrule: 'jsonc' });
  for (const kind of TIER1_FIX_KINDS) {
    const preview = await server.call('hm_doctor_plan', { kind, cwd: sandbox.project });
    assert.equal(preview.mode, 'dry-run');
  }
  for (const flag of [true, false]) {
    const options = { harness: 'claude', limit: flag ? 1 : 500, summaryOnly: flag };
    await server.call('hm_ecosystem', options);
    await server.call('hm_doctor', { ...options, kind: 'auth-perms', minSeverity: flag ? 'error' : 'warn',
      fixTier: flag ? 'safe-auto' : 'manual-guided' });
    await server.call('hm_status', { harness: 'claude', installedOnly: flag, outdatedOnly: flag, fields: ['id'] });
    await server.call('hm_mcp_list', { name: 'alpha', harness: 'claude', brokenOnly: flag, missingOnly: flag });
    await server.call('hm_skills', { scope: 'claude', duplicatesOnly: flag, overridesOnly: flag });
    await server.call('hm_discover', { query: 'test', notInstalledOnly: flag, fields: ['id'] });
  }
  await server.call('hm_doctor', { minSeverity: 'info', fixTier: 'confirm-with-diff' });
  await runDiscoverMatrix(server);
  await runListMatrix(server, sandbox);
  await runBackupReadMatrix(server, snapshotId, sandbox);
  const ps = await server.call('hm_ps');
  assert.equal(typeof ps.available, 'boolean');
  const procs = ps.activeProcesses;
  assert.equal(ps.totalAiRamBytes, procs.reduce((n, p) => n + p.ramBytes, 0), 'hm_ps total is the sum');
  assert.ok(procs.every((p, i) => p.pidCount >= 1 && (i === 0 || procs[i - 1].ramBytes >= p.ramBytes)), 'hm_ps sorts by RAM');
  const wsl = await server.call('hm_wsl_status');
  assert.ok(Array.isArray(wsl.distros));
  if (process.platform !== 'win32') assert.equal(wsl.available, false);
}

async function runTroubleshootingSession(server, session, sandbox) {
  await server.initialize();
  const tools = await server.tools();
  assert.deepEqual(tools.map((t) => t.name).sort(), [...READ_TOOLS, ...SESSION_TOOLS].sort());
  const context = await server.call('hm_session_context');
  assert.equal(context.sessionId, session.sessionId);
  assert.equal(context.allowWrite, false);
  assert.equal(context.context.primary.kind, 'config-syntax');
  assert.ok(!('token' in context || 'originCwd' in context));

  const cwd = sandbox.project;
  const harness = 'claude';
  const ruleId = 'config-syntax';
  for (const notifyTui of [false, true]) {
    const result = await server.call('hm_doctor_recheck', { kind: ruleId, harness, cwd, notifyTui });
    assert.equal(result.notifiedTui, notifyTui);
    assert.equal(result.resolved, true);
    assert.equal(result.remainingCount, 0);
  }
  await assertInvalidArguments(server, tools.filter((tool) => SESSION_TOOLS.includes(tool.name)));
  const draft = await server.call('hm_session_draft_bug', {
    title: 'Invalid settings', summary: `Parser rejected ${SECRET}`, reproSteps: ['Open Doctor'],
    rootCause: 'Trailing comma', expectedBehavior: 'Valid JSON', actualBehavior: 'Parse error', ruleId, harness,
  });
  assert.ok(draft.queued && draft.reviewRequired);
  const ids = [draft.eventId];
  for (const recheck of [false, true]) {
    const fix = await server.call('hm_session_report_fix', {
      summary: 'Corrected settings', rootCause: 'Trailing comma', stepsTaken: ['Remove comma'],
      ruleImprovement: 'Show the line number', harness, ruleId, cwd, recheck,
    });
    assert.ok(fix.queued && fix.reviewRequired);
    assert.equal(fix.verifiedStatus, recheck ? 'resolved' : 'unverified');
    ids.push(fix.eventId);
  }
  const raw = fs.readdirSync(session.outboxDir, { withFileTypes: true }).map((file) => {
    assert.ok(file.isFile(), 'only regular files belong in the session outbox');
    return fs.readFileSync(path.join(session.outboxDir, file.name), 'utf8');
  }).join('\n');
  assert.ok(!raw.includes(session.token) && !raw.includes(USER_MARKER), 'private session data in outbox');
  assert.deepEqual(findIdentityLeaks(raw, { secret: SECRET }), []);
  const drained = drainTroubleshootOutbox(session.sessionDir);
  assert.ok(drained.ok && !drained.rejected.length);
  assert.deepEqual(drained.events.map((e) => e.type).sort(), ['bug-draft', 'fix-report', 'fix-report', 'recheck']);
  assert.deepEqual(drained.events.filter((e) => e.type !== 'recheck').map((e) => e.eventId).sort(), ids.sort());
  return tools;
}

const hostBefore = hostFingerprint();
const sandbox = createSandbox();
const calls = [];
let server;
let session;
try {
  server = startServer(sandbox, calls, ['--allow-write']);
  const { tools, snapshotId } = await runWriteSession(server, sandbox);
  await server.close();
  server = startServer(sandbox, calls, []);
  const writeTools = tools.filter((t) => WRITE_TOOLS.includes(t.name));
  await runReadOnlySession(server, writeTools, snapshotId, sandbox);
  await server.close();
  session = createTroubleshootSession({
    baseDir: path.join(sandbox.root, 'sessions'), homeDir: sandbox.env.HOME,
    triggerScope: 'workspace', originCwd: sandbox.project,
    item: { key: 'config-syntax:claude', kind: 'config-syntax', harness: { id: 'claude' }, title: 'Invalid settings' },
  });
  server = startServer(sandbox, calls, ['--session', session.sessionDir], session.token);
  const sessionTools = await runTroubleshootingSession(server, session, sandbox);
  await server.close();
  const advertised = new Map([...tools, ...sessionTools].map((tool) => [tool.name, tool]));
  assert.equal(advertised.size, 22);
  const gaps = evaluateMcpCoverage([...advertised.values()], calls, COVERAGE_SKIPS);
  assert.deepEqual(gaps, [], `MCP schema coverage gaps:\n  ${gaps.join('\n  ')}`);
  console.log(`  ok schema coverage: ${advertised.size} tools, ${calls.length} successful calls`);
  console.log('MCP E2E passed');
} catch (err) {
  await server?.kill();
  const message = String(err?.message || err);
  const leaks = findIdentityLeaks(message, { secret: SECRET });
  console.error(leaks.length || message.includes(USER_MARKER) || (session && message.includes(session.token))
    ? 'MCP E2E failed: private diagnostic suppressed'
    : `MCP E2E failed: ${message}`);
  process.exitCode = 1;
} finally {
  fs.rmSync(sandbox.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  assert.ok(JSON.stringify(hostBefore) === JSON.stringify(hostFingerprint()), 'host files changed');
}
