// `hm remote` CLI subcommand — control local, headless, or LAN hm TUI instances (#335)

import fs from 'node:fs';
import path from 'node:path';
import { asciiVerbatim, c, cErr, stripAnsi } from '../ansi.js';
import { loadConfigReadOnly } from '../config.js';
import { readFileHash, writeFileAtomic } from '../fs-safe.js';
import { listLocalSessions, parseListenSpec, parseViewportSize, REMOTE_RESIZE_LIMITS } from '../remote/protocol.js';
import { renderAnsiToSvg, renderAnsiToPng } from '../remote/ansi-render.js';
import { analyzeScreenGeometry } from '../remote/geometry.js';
import { parseTape, replayTape, MAX_TAPE_BYTES } from '../remote/recorder.js';
import { resolveRemoteTarget, callRemote, watchRemoteEvents } from '../remote/client.js';
import { renderTapeToAnimatedSvg } from '../remote/animate.js';
import { DEFAULT_SOAK_ACTIONS, DEFAULT_SOAK_THRESHOLDS, formatSoakMarkdown, parseSoakThresholds, runSoak } from '../remote/soak.js';
import { startIsolatedSession, watchSoakParent } from '../remote/soak-session.js';
import { SANDBOX_SCENARIOS, runSandboxForeground, spawnSandboxProcess } from '../remote/sandbox.js';
import { resolveHeadlessReadyTimeoutMs, runHeadlessRemoteTui, spawnHeadlessRemoteProcess } from '../remote/headless.js';
import { runStdioRpcServer } from '../remote/stdio-server.js';
import { deleteRemoteEnv, getRemoteDisableReason, parseRemoteTtl } from '../remote/policy.js';
import { formatDiagnosticBundleMarkdown } from '../diagnostics.js';
import { runBugReportCli, resolveSafeSavePath } from './bug-report.js';
import { cmdRemoteCompare } from './remote-compare.js';
import { CliError, cleanSingleLine, createAbortError, findCommandSpec, writePagedOutput } from './shared.js';
import { quoteShellArg } from '../sessions.js';
import { isTraceNetEnabled, parseTimeoutDurationMs } from '../net.js';

/** Escape DEL and C1 controls (U+007F-U+009F) in serialized JSON written to terminal stdout. */
export function escapeTerminalJsonControls(serialized) {
  return String(serialized ?? '').replace(/[\x7f-\x9f]/g, (ch) => `\\u${ch.charCodeAt(0).toString(16).padStart(4, '0')}`);
}

const REMOTE_SUBCOMMANDS = Object.freeze([...findCommandSpec('remote').subactions]);

function validateRemoteTargetSelectors(ctx) {
  const selectors = [];
  if (ctx.cliRemoteUrl) selectors.push('--url');
  if (ctx.cliPid) selectors.push('--pid');
  if (ctx.flags?.has('--session')) selectors.push('--session');
  if (ctx.flags?.has('--session-file')) selectors.push('--session-file');
  if (selectors.length > 1) {
    throw new CliError(
      `Conflicting remote target options \`${selectors[0]}\` and \`${selectors[1]}\` cannot be used together.`,
      {
        exitCode: 2,
        code: 'CONFLICTING_OPTIONS',
        hint: 'Pass at most one remote target selector (`--url`, `--pid`, `--session`, or `--session-file`).',
      }
    );
  }
}

const GENERIC_TARGET_HINT =
  "Run 'hm remote sessions' to list active local sessions, 'hm remote spawn' to start one, or pass '--url https://<host>:<port>' with HM_REMOTE_TOKEN.";

function extractErrorHint(err) {
  if (typeof err?.hint !== 'string') return null;
  const cleaned = cleanRemoteValue(err.hint).trim();
  return cleaned || null;
}

function wrapRemoteError(err) {
  if (err instanceof CliError || err?.name === 'AbortError') return err;
  return new CliError(cleanRemoteValue(String(err?.message || 'Remote command failed.')), {
    exitCode: err?.code === 'REMOTE_DISABLED' ? 2 : 1,
    code: err?.code || 'REMOTE_ERROR',
    hint: extractErrorHint(err),
  });
}

function resolveTargetOrThrow(ctx, env, deps = {}) {
  validateRemoteTargetSelectors(ctx);
  const resolveTarget = deps.resolveRemoteTarget || resolveRemoteTarget;
  try {
    return resolveTarget({
      env,
      url: ctx.cliRemoteUrl || null,
      tokenFile: ctx.cliTokenFile || null,
      pid: ctx.cliPid || null,
      sessionFile: ctx.cliSessionFile || null,
      caFile: ctx.cliCaFile || null,
      allowInsecureHttp: ctx.flags.has('--allow-insecure-http'),
    });
  } catch (err) {
    throw new CliError(err?.message || 'Unable to resolve remote hm target.', {
      exitCode: err?.code === 'CONFLICTING_OPTIONS' ? 2 : 1,
      code: err?.code === 'CONFLICTING_OPTIONS' ? 'CONFLICTING_OPTIONS' : 'REMOTE_TARGET_ERROR',
      hint: extractErrorHint(err) || GENERIC_TARGET_HINT,
    });
  }
}

const CLIENT_OSC_RE = /\x1b\][^\x07\x1b\x9c\n]*(?:\x07|\x1b\\|\x9c)?/g;
const CLIENT_C1_OSC_RE = /\x9d[^\x07\x1b\x9c\n]*(?:\x07|\x1b\\|\x9c)?/g;
const CLIENT_DCS_RE = /(?:\x1b[PX^_]|[\x90\x98\x9e\x9f])[^\x1b\x9c\n]*(?:\x1b\\|\x9c)?/g;
const CLIENT_ANY_CSI_RE = /\x1b\[[0-?]*[ -/]*[@-~]/g;
const CLIENT_C1_CSI_RE = /\x9b[0-?]*[ -/]*[@-~]/g;
const CLIENT_VALID_SGR_RE = /^\x1b\[[0-9;]*m$/;
const CLIENT_ESC_RE = /\x1b[@-Z\\-_]/g;
const CLIENT_STRAY_ESC_RE = /\x1b(?!\[[0-9;]*m)/g;
const CLIENT_C0_PLAIN_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/g;
const CLIENT_C0_ANSI_RE = /[\x00-\x08\x0b\x0c\x0e-\x1a\x1c-\x1f\x7f-\x9f]/g;

export function sanitizeRemoteScreenOutput(text, ansi) {
  const raw = String(text ?? '').replace(/\r\n?/g, '\n');
  if (!ansi) {
    return stripAnsi(raw)
      .replace(CLIENT_OSC_RE, '')
      .replace(CLIENT_C1_OSC_RE, '')
      .replace(CLIENT_DCS_RE, '')
      .replace(CLIENT_C1_CSI_RE, '')
      .replace(CLIENT_ANY_CSI_RE, '')
      .replace(CLIENT_ESC_RE, '')
      .replace(CLIENT_C0_PLAIN_RE, '');
  }
  return raw
    .replace(CLIENT_OSC_RE, '')
    .replace(CLIENT_C1_OSC_RE, '')
    .replace(CLIENT_DCS_RE, '')
    .replace(CLIENT_C1_CSI_RE, '')
    .replace(CLIENT_ANY_CSI_RE, (seq) => (CLIENT_VALID_SGR_RE.test(seq) ? seq : ''))
    .replace(CLIENT_ESC_RE, '')
    .replace(CLIENT_STRAY_ESC_RE, '')
    .replace(CLIENT_C0_ANSI_RE, '');
}

/**
 * Strip terminal escapes (including OSC title/clipboard payloads) from every string a server returned,
 * before any of it is printed. `multiline` keeps newlines for report bodies.
 */
function cleanRemoteValue(value, multiline = false) {
  if (typeof value === 'string') {
    const safe = sanitizeRemoteScreenOutput(value, false).replace(/[\x80-\x9f]/g, '');
    return multiline ? safe : safe.replace(/[\r\n]+/g, ' ');
  }
  if (Array.isArray(value)) return value.map((v) => cleanRemoteValue(v, multiline));
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [cleanRemoteValue(k), cleanRemoteValue(v, multiline)]));
}

function resolveRequestTimeoutMs(ctx, defaultMs = 10_000) {
  if (ctx.cliTimeoutOverride) {
    const parsed = parseTimeoutDurationMs(ctx.cliTimeoutOverride);
    if (parsed.ok) return parsed.ms;
  }
  return defaultMs;
}

function usageError(message, code = 'INVALID_ARG') {
  return new CliError(message, { exitCode: 2, code, hint: "Run 'hm remote --help' for details." });
}

/** Check and read through one descriptor (or bounded stdin when `rawPath === '-'`), so files cannot be swapped between check and read. */
export function readBoundedFile(rawPath, maxBytes) {
  if (rawPath === '-') {
    const buf = Buffer.alloc(maxBytes + 1);
    let length = 0;
    let read;
    do {
      read = fs.readSync(0, buf, length, buf.length - length, null);
      length += read;
    } while (read > 0 && length < buf.length);
    if (length > maxBytes) throw new Error('stdin input exceeds the size limit');
    return buf.toString('utf8', 0, length);
  }
  let fd = null;
  try {
    // Check and read through one descriptor so the file cannot be swapped in between.
    // O_NOFOLLOW rejects a symlink; O_NONBLOCK keeps a FIFO from blocking the open.
    fd = fs.openSync(path.resolve(rawPath), fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0));
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size > maxBytes) throw new Error('not a regular file within the size limit');
    // Read at most one byte past the limit: the file can grow after the stat.
    const buf = Buffer.alloc(maxBytes + 1);
    let length = 0;
    let read;
    do {
      read = fs.readSync(fd, buf, length, buf.length - length, null);
      length += read;
    } while (read > 0 && length < buf.length);
    if (length > maxBytes) throw new Error('not a regular file within the size limit');
    return buf.toString('utf8', 0, length);
  } finally {
    if (fd !== null) fs.closeSync(fd);
  }
}

/** Read bounded UTF-8 stdin asynchronously while honoring `AbortSignal` cancellation. */
function readBoundedStdinAsync(maxBytes, signal) {
  if (signal?.aborted) return Promise.reject(createAbortError());
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    const cleanup = () => {
      process.stdin.removeListener('data', onData);
      process.stdin.removeListener('end', onEnd);
      process.stdin.removeListener('error', onErr);
      signal?.removeEventListener('abort', onAbort);
      process.stdin.pause();
    };
    const onAbort = () => { cleanup(); reject(createAbortError()); };
    const onErr = (err) => { cleanup(); reject(err); };
    const onEnd = () => { cleanup(); resolve(Buffer.concat(chunks, total).toString('utf8')); };
    const onData = (chunk) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buf.length;
      if (total > maxBytes) {
        cleanup();
        reject(new Error('stdin input exceeds the size limit'));
        return;
      }
      chunks.push(buf);
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    process.stdin.on('data', onData);
    process.stdin.once('end', onEnd);
    process.stdin.once('error', onErr);
    process.stdin.resume();
  });
}

async function readBoundedFileAsync(rawPath, maxBytes, signal) {
  return rawPath === '-' ? readBoundedStdinAsync(maxBytes, signal) : readBoundedFile(rawPath, maxBytes);
}

async function readTapeFileAsync(rawPath, signal) {
  try {
    return parseTape(await readBoundedFileAsync(rawPath, MAX_TAPE_BYTES, signal));
  } catch (err) {
    if (err?.name === 'AbortError') throw err;
    throw usageError(`Cannot read tape "${cleanSingleLine(rawPath)}": ${cleanSingleLine(err?.message || 'unreadable')}`, 'INVALID_TAPE');
  }
}

/** Captures are bounded to the resize limits; say so rather than save a clipped screen as if it were whole. */
function assertCapturableSize(screen) {
  const { maxCols, maxRows } = REMOTE_RESIZE_LIMITS;
  if (Number(screen.cols) <= maxCols && Number(screen.rows) <= maxRows) return;
  throw new CliError(
    `Remote screen is ${Number(screen.cols)}x${Number(screen.rows)}, over the ${maxCols}x${maxRows} capture limit. Run \`hm remote resize ${maxCols} ${maxRows}\` or smaller first.`,
    { exitCode: 1, code: 'CAPTURE_TOO_LARGE' }
  );
}

/** Validate arguments for the visual-QA subcommands before any session is contacted. */
async function prepareVisualArgs(sub, rest, ctx) {
  const maxArgs = { resize: 2, screenshot: 0, record: 0, replay: 1 }[sub];
  if (maxArgs === undefined) return {};
  if (rest.length > maxArgs) {
    throw usageError(`Unexpected argument "${cleanSingleLine(rest[maxArgs])}" for \`hm remote ${sub}\`.`);
  }
  if (sub === 'resize') {
    const size = parseViewportSize(rest[0], rest[1]);
    if (!size.ok) throw usageError(`\`hm remote resize <cols> <rows>\`: ${size.error}`);
    return { size };
  }
  if (sub === 'replay') {
    if (!rest[0]) throw usageError('`hm remote replay` requires a tape file (e.g. `hm remote replay tape.json --yes`).', 'MISSING_ARG');
    if (!ctx.flags.has('--yes') && !ctx.flags.has('-y')) {
      throw usageError('`hm remote replay` sends the input in a tape file to a session. Review the tape, then pass --yes.', 'CONFIRMATION_REQUIRED');
    }
    return { tape: await readTapeFileAsync(rest[0], ctx.signal) };
  }
  if (!ctx.cliOutPath) throw usageError(`\`hm remote ${sub}\` requires \`--out <file>\` (or \`-o <file>\`).`, 'MISSING_ARG');
  if (ctx.cliOutPath === '-') {
    if (sub === 'record') return { outPath: null, outStdout: true, ext: '.json' };
    throw usageError('`hm remote screenshot` requires a file path ending in `.svg` or `.png` (stdout `-` is not supported).', 'INVALID_OPTION');
  }
  const outPath = resolveSafeSavePath(ctx.cliOutPath, '--out');
  const ext = path.extname(outPath).toLowerCase();
  if (sub === 'screenshot' && ext !== '.svg' && ext !== '.png') {
    throw usageError('`hm remote screenshot --out` must end in `.svg` or `.png`.', 'INVALID_OPTION');
  }
  return { outPath, expectedHash: readFileHash(outPath), outStdout: false, ext };
}

const MAX_SOAK_ACTIONS = 10_000;

async function cmdRemoteAnimate(rest, ctx) {
  if (rest.length > 1) throw usageError(`Unexpected argument "${cleanSingleLine(rest[1])}" for \`hm remote animate\`.`);
  if (!rest[0]) throw usageError('`hm remote animate` requires a tape file (e.g. `hm remote animate tape.json --out replay.svg`).', 'MISSING_ARG');
  if (!ctx.cliOutPath) throw usageError('`hm remote animate` requires `--out <file.svg>` (or `-o <file.svg>`).', 'MISSING_ARG');
  if (ctx.cliOutPath === '-') {
    throw usageError('`hm remote animate` requires a file path ending in `.svg` (stdout `-` is not supported).', 'INVALID_OPTION');
  }
  const outPath = resolveSafeSavePath(ctx.cliOutPath, '--out');
  if (path.extname(outPath).toLowerCase() !== '.svg') throw usageError('`hm remote animate --out` must end in `.svg`.', 'INVALID_OPTION');
  const expectedHash = readFileHash(outPath);
  const tape = await readTapeFileAsync(rest[0], ctx.signal);
  let replay;
  try {
    replay = renderTapeToAnimatedSvg(tape);
  } catch (err) {
    if (err?.code !== 'NO_FRAMES') throw err;
    throw usageError(err.message, 'INVALID_TAPE');
  }
  writeFileAtomic(outPath, replay.svg, { mode: 0o600, expectedHash, tmpPrefix: '.hm-remote-anim' });
  const summary = { ok: true, path: outPath, frames: replay.frames, durationMs: replay.durationMs };
  if (ctx.jsonMode) console.log(JSON.stringify(summary, null, 2));
  else console.log(c.green(`Saved ${replay.frames}-frame animated replay to ${asciiVerbatim(outPath)}`));
}

async function readSoakThresholdsAsync(rawPath, signal) {
  try {
    return parseSoakThresholds(await readBoundedFileAsync(rawPath, 64 * 1024, signal));
  } catch (err) {
    if (err?.name === 'AbortError') throw err;
    throw usageError(`Cannot read thresholds "${cleanSingleLine(rawPath)}": ${cleanSingleLine(err?.message || 'unreadable')}`, 'INVALID_OPTION');
  }
}

async function cmdRemoteSoak(rest, ctx) {
  if (rest.length) throw usageError(`Unexpected argument "${cleanSingleLine(rest[0])}" for \`hm remote soak\`.`);
  const intOption = (raw, name, fallback, min, max) => {
    if (!raw) return fallback;
    const n = /^\d{1,5}$/.test(raw) ? Number(raw) : NaN;
    if (!(n >= min && n <= max)) throw usageError(`Invalid ${name} value "${cleanSingleLine(raw)}". Expected ${min}..${max}.`, 'INVALID_OPTION');
    return n;
  };
  const actions = intOption(ctx.cliSoakActions, '--actions', DEFAULT_SOAK_ACTIONS, 5, MAX_SOAK_ACTIONS);
  const cols = intOption(ctx.cliCols, '--cols', 120, 60, 300);
  const rows = intOption(ctx.cliRows, '--rows', 34, 18, 120);
  const thresholds = ctx.cliThresholdsPath ? await readSoakThresholdsAsync(ctx.cliThresholdsPath, ctx.signal) : DEFAULT_SOAK_THRESHOLDS;
  const outStdout = ctx.cliOutPath === '-';
  const outPath = ctx.cliOutPath && !outStdout ? resolveSafeSavePath(ctx.cliOutPath, '--out') : null;
  const ext = outPath ? path.extname(outPath).toLowerCase() : null;
  if (outPath && ext !== '.json' && ext !== '.md') throw usageError('`hm remote soak --out` must end in `.json` or `.md`.', 'INVALID_OPTION');

  const expectedHash = outPath ? readFileHash(outPath) : null;
  const report = await runSoak({ actions, cols, rows, thresholds, signal: ctx.signal, start: startIsolatedSession });
  const json = JSON.stringify(report, null, 2);
  const markdown = formatSoakMarkdown(report);
  if (outPath) writeFileAtomic(outPath, `${ext === '.json' ? json : markdown}\n`, { mode: 0o600, expectedHash, tmpPrefix: '.hm-remote-soak' });
  console.log(ctx.jsonMode ? json : markdown);
  if (!report.ok) process.exitCode = 1;
}

function formatGeometrySummary(g) {
  const torn = g.boxes.filter((b) => !b.closed);
  const lines = [
    `Geometry ${g.cols}x${g.rows}: ${g.ok ? 'ok' : 'PROBLEMS'}`,
    `  Lines: ${g.lineCount} (widest ${g.maxLineWidth}) · Boxes: ${g.boxes.length} · Truncations: ${g.truncations.length}`,
  ];
  for (const b of torn) lines.push(`  Torn box at col ${b.x}, row ${b.y}: ${b.tornEdges.join(', ')}`);
  for (const o of g.overflowLines) lines.push(`  Overflow on row ${o.row}: width ${o.width}`);
  if (g.rawEscLeaks.length) lines.push(`  Raw escape leaks: ${g.rawEscLeaks.length}`);
  if (g.jsArtifacts.length) lines.push(`  JS artifacts: ${g.jsArtifacts.map((a) => `${a.match} (row ${a.row})`).join(', ')}`);
  if (g.unredactedHomePaths.length) lines.push(`  Unredacted home paths on row(s): ${g.unredactedHomePaths.map((p) => p.row).join(', ')}`);
  return lines.join('\n');
}

function validateRemoteSubcommandFlags(sub, flags, ctx) {
  if (sub !== 'spawn' && (flags.has('--sandbox') || (ctx.cliScenario ?? null) !== null)) {
    throw usageError('`--sandbox` and `--scenario` are only valid with `hm remote spawn`.', 'INVALID_OPTION');
  }
  if (sub !== 'push' && (flags.has('--to') || flags.has('--on-drift'))) {
    throw usageError('Use --to and --on-drift only with remote push.');
  }
  if (sub !== 'serve' && flags.has('--receive-push')) throw usageError('Use --receive-push only with remote serve.');
  if (sub !== 'push' && sub !== 'compare' && (flags.has('--dry-run') || flags.has('-n'))) {
    throw usageError('`--dry-run` and `-n` are only valid with `hm remote compare` or `hm remote push`.', 'INVALID_OPTION');
  }
  if (sub !== 'proxy-mcp' && flags.has('--from')) {
    throw usageError('`--from` is only valid with `hm remote proxy-mcp`.', 'INVALID_OPTION');
  }
  if (sub !== 'serve' && flags.has('--stdio')) {
    throw usageError('`--stdio` is only valid with `hm remote serve`.', 'INVALID_OPTION');
  }
}

/** @param {boolean} jsonMode */
function cmdRemoteSessions(jsonMode) {
  const sessions = cleanRemoteValue(listLocalSessions());
  if (jsonMode) {
    const safeSessions = sessions.map((s) => ({
      pid: s.pid,
      environmentId: s.environmentId || null,
      appVersion: s.appVersion || null,
      osFamily: s.osFamily || null,
      platform: s.platform || null,
      arch: s.arch || null,
      mode: s.mode || 'ipc',
      readonly: Boolean(s.readonly),
      startedAt: s.startedAt || null,
      cols: s.cols || null,
      rows: s.rows || null,
      ipcEndpoint: s.ipcEndpoint || null,
      httpUrl: s.httpUrl || null,
      lanUrls: Array.isArray(s.lanUrls) ? s.lanUrls : [],
      sessionFile: s.sessionFile || null,
    }));
    console.log(JSON.stringify({ ok: true, count: safeSessions.length, sessions: safeSessions }, null, 2));
    return;
  }
  if (sessions.length === 0) {
    console.log(c.gray('No active local hm remote-control sessions.'));
    console.log(c.gray('Start one with `hm --remote-control`, `hm --remote-lan`, or `hm remote spawn`.'));
    return;
  }
  console.log(c.bold(c.cyan(`Active local hm remote sessions (${sessions.length}):`)));
  for (const s of sessions) {
    const envTag = s.environmentId ? `env=${s.environmentId.slice(0, 8)}` : 'env=opted-out';
    const roTag = s.readonly ? ' [readonly]' : '';
    const netPart = s.lanUrls?.length ? ` · LAN: ${s.lanUrls.join(', ')}` : s.httpUrl ? ` · HTTP: ${s.httpUrl}` : '';
    console.log(
      `  PID ${c.bold(String(s.pid))} · v${s.appVersion || '?'} · ${s.mode || 'ipc'}${roTag} · ${envTag} · ${s.cols || '?'}x${s.rows || '?'}${netPart}`
    );
  }
}

async function cmdRemoteServe(rest, ctx, deps = {}) {
  for (const [present, flagName] of [
    [Boolean(ctx.cliRemoteUrl), '--url'],
    [Boolean(ctx.cliPid), '--pid'],
    [ctx.flags.has('--session'), '--session'],
    [ctx.flags.has('--session-file'), '--session-file'],
    [Boolean(ctx.cliTokenFile), '--token-file'],
    [Boolean(ctx.cliCaFile), '--ca'],
    [ctx.flags.has('--allow-insecure-http'), '--allow-insecure-http'],
  ]) {
    if (present) {
      throw usageError(
        `Client option \`${flagName}\` cannot be used with \`hm remote serve\` (serves this local host over stdio).`,
        'INVALID_OPTION'
      );
    }
  }
  if (rest.length > 0) {
    throw usageError(`Unexpected argument "${cleanSingleLine(rest[0])}" for \`hm remote serve\`.`, 'UNEXPECTED_ARG');
  }
  if (!ctx.flags.has('--stdio')) {
    throw usageError('`hm remote serve` requires `--stdio` (e.g. `hm remote serve --stdio`).', 'MISSING_OPTION');
  }
  const serveFn = deps.runStdioRpcServer || runStdioRpcServer;
  await serveFn({
    input: deps.input || process.stdin,
    output: deps.output || process.stdout,
    stderr: deps.stderr || process.stderr,
    signal: ctx.signal,
    appVersion: ctx.appVersion,
    readonly: !ctx.flags.has('--receive-push') || ctx.flags.has('--readonly') || ctx.flags.has('--remote-readonly'),
    receivePush: ctx.flags.has('--receive-push'),
    guardConsole: deps.guardConsole !== false,
  });
}

async function cmdRemoteSpawn(ctx, remoteEnv, deps, { sandbox, scenario }) {
  const { flags, jsonMode, signal } = ctx;
  const cols = ctx.cliCols ? Number.parseInt(ctx.cliCols, 10) : 120;
  const rows = ctx.cliRows ? Number.parseInt(ctx.cliRows, 10) : 34;
  if (!Number.isInteger(cols) || cols < 60 || cols > 500) {
    throw new CliError(`Invalid --cols value "${cleanSingleLine(ctx.cliCols || '')}". Expected 60..500.`, {
      exitCode: 2,
      code: 'INVALID_OPTION',
    });
  }
  if (!Number.isInteger(rows) || rows < 18 || rows > 200) {
    throw new CliError(`Invalid --rows value "${cleanSingleLine(ctx.cliRows || '')}". Expected 18..200.`, {
      exitCode: 2,
      code: 'INVALID_OPTION',
    });
  }
  const listenRaw = ctx.cliRemoteListen || null;
  const lan = flags.has('--remote-lan') || flags.has('--lan');
  const httpFlag = flags.has('--remote-http') || flags.has('--http') || lan || Boolean(listenRaw);
  if (listenRaw) {
    const check = parseListenSpec(listenRaw, { lan });
    if (!check.ok) throw new CliError(check.error, { exitCode: 2, code: 'INVALID_OPTION' });
  }
  const readonly = flags.has('--remote-readonly') || flags.has('--readonly');
  const allowMutations = flags.has('--remote-allow-mutations');
  const allowInsecureLan = flags.has('--remote-allow-insecure-lan') || flags.has('--allow-insecure-lan');
  const tlsCert = ctx.cliRemoteTlsCert || null;
  const tlsKey = ctx.cliRemoteTlsKey || null;
  const skipInitialRefresh = flags.has('--skip-refresh');
  const traceRequested = Boolean(ctx.traceNet) || flags.has('--trace-net') || isTraceNetEnabled();
  if (scenario !== null && !sandbox) throw usageError('`--scenario` requires `--sandbox`.', 'INVALID_OPTION');
  if (scenario !== null && !SANDBOX_SCENARIOS.includes(scenario)) {
    throw usageError(
      `Unknown sandbox scenario "${cleanSingleLine(scenario)}". Expected one of: ${SANDBOX_SCENARIOS.join(', ')}.`,
      'INVALID_OPTION'
    );
  }
  if (traceRequested && !flags.has('--foreground')) {
    throw new CliError('`--trace-net` / `HM_DEBUG_NET=1` cannot stream live stderr traces from a detached `hm remote spawn` child.', {
      exitCode: 2,
      code: 'INVALID_OPTION',
      hint: 'Pass `--foreground` (e.g. `hm remote spawn --foreground --trace-net`) so network traces stream directly to stderr.',
    });
  }
  let tokenFilePath = null;
  let tokenFileExpectedHash = null;
  if (ctx.cliTokenFile) {
    if (ctx.cliTokenFile === '-') {
      throw new CliError('Option `--token-file -` (stdout) is disallowed on `hm remote spawn` to avoid leaking the bearer token.', {
        exitCode: 2,
        code: 'INVALID_OPTION',
        hint: 'Pass a local file path (e.g. `hm remote spawn --token-file ./hm-remote.token`) to write a 0600 token file.',
      });
    }
    if (flags.has('--foreground')) {
      throw new CliError('Option `--token-file` on `hm remote spawn` cannot be combined with `--foreground`.', {
        exitCode: 2,
        code: 'CONFLICTING_OPTIONS',
        hint: 'Omit `--foreground` to write the spawned bearer token to a 0600 `--token-file`.',
      });
    }
    tokenFilePath = resolveSafeSavePath(ctx.cliTokenFile, '--token-file');
    tokenFileExpectedHash = readFileHash(tokenFilePath);
  }
  const ttlMs = ctx.cliRemoteTtl ? parseRemoteTtl(ctx.cliRemoteTtl) : null;
  if (ctx.cliRemoteTtl && !ttlMs) {
    throw usageError(`Invalid --remote-ttl value "${cleanSingleLine(ctx.cliRemoteTtl)}". Use e.g. 30m or 8h (max 7d).`, 'INVALID_OPTION');
  }

  const spawnOpts = {
    cols,
    rows,
    http: httpFlag,
    lan,
    allowInsecureLan,
    listen: listenRaw,
    readonly,
    allowMutations,
    tlsCert,
    tlsKey,
    ttlMs,
    skipInitialRefresh,
    offline: Boolean(ctx.offlineMode || flags.has('--offline')),
    suppressTelemetry: Boolean(jsonMode || ctx.noInput || flags.has('--ci') || flags.has('--no-input') || flags.has('--json')),
    iconOverride: ctx.cliIconOverride,
    themeOverride: ctx.cliThemeOverride,
    viewModeOverride: ctx.cliViewModeOverride,
  };

  let desc;
  try {
    if (flags.has('--foreground')) {
      // `remoteEnv` holds the `HM_REMOTE_*` values that were scrubbed from `process.env`.
      const foregroundOpts = {
        ...spawnOpts,
        env: { ...remoteEnv, ...(spawnOpts.suppressTelemetry ? { HM_NO_TELEMETRY: '1' } : {}) },
      };
      if (sandbox) return await runSandboxForeground({ ...foregroundOpts, token: remoteEnv.HM_REMOTE_TOKEN, scenario, signal });
      const ctl = await (deps.runHeadlessRemoteTui || runHeadlessRemoteTui)(foregroundOpts);
      watchSoakParent(ctl);
      if (ctl?.waitForExit) await ctl.waitForExit();
      return;
    }
    desc = await (sandbox ? spawnSandboxProcess : spawnHeadlessRemoteProcess)({
      ...spawnOpts,
      token: remoteEnv.HM_REMOTE_TOKEN,
      scenario,
      timeoutMs: resolveRequestTimeoutMs(ctx, process.platform === 'win32' ? resolveHeadlessReadyTimeoutMs(undefined) : 12_000),
      signal,
    });
  } catch (err) {
    throw wrapRemoteError(err);
  }

  if (tokenFilePath) {
    if (typeof desc?.token !== 'string' || !desc.token.trim()) {
      if (desc?.pid) {
        try {
          process.kill(desc.pid, 'SIGTERM');
        } catch {
          // Best-effort cleanup if spawned child already exited.
        }
      }
      throw new CliError('Spawned remote session did not return a bearer token to write to `--token-file`.', {
        exitCode: 1,
        code: 'REMOTE_ERROR',
      });
    }
    try {
      writeFileAtomic(tokenFilePath, `${desc.token}\n`, {
        mode: 0o600,
        mkdir: true,
        expectedHash: tokenFileExpectedHash,
        tmpPrefix: '.hm-remote-tok',
      });
    } catch (err) {
      if (desc?.pid) {
        try {
          process.kill(desc.pid, 'SIGTERM');
        } catch {
          // Best-effort cleanup if spawned child already exited.
        }
      }
      throw wrapRemoteError(err);
    }
  }

  const showToken = flags.has('--show-token');
  if (jsonMode) {
    const { token: _token, ...safeDesc } = desc;
    console.log(
      JSON.stringify(
        { ok: true, session: showToken ? desc : safeDesc, ...(tokenFilePath ? { tokenFile: tokenFilePath } : {}) },
        null,
        2
      )
    );
    return;
  }
  console.log(c.green(`Spawned headless hm remote session (PID ${desc.pid})`));
  if (desc.sandbox) console.log(`  Sandbox:          ${c.cyan(desc.sandbox.scenario || 'default')}`);
  if (desc.environmentId) console.log(`  Environment GUID: ${c.cyan(desc.environmentId)}`);
  console.log(`  Mode:             ${c.cyan(desc.mode)}${desc.readonly ? c.yellow(' (readonly)') : ''}`);
  if (desc.ipcEndpoint) console.log(`  Local IPC:        ${c.gray(desc.ipcEndpoint)}`);
  if (desc.httpUrl) console.log(`  Loopback URL:     ${c.cyan(desc.httpUrl)}`);
  if (Array.isArray(desc.lanUrls) && desc.lanUrls.length > 0) {
    console.log(`  LAN URL(s):       ${c.yellow(desc.lanUrls.join(', '))}`);
    const insecure = desc.lanUrls[0].startsWith('http:') ? ' --allow-insecure-http' : '';
    const tokArg = tokenFilePath ? asciiVerbatim(quoteShellArg(tokenFilePath)) : '<path>';
    console.log(c.gray(`  Remote connect:   hm remote --url ${desc.lanUrls[0]}${insecure} --token-file ${tokArg} screen`));
  }
  if (tokenFilePath) console.log(`  Token file:       ${c.gray(asciiVerbatim(tokenFilePath))} (0600)`);
  if (showToken) console.log(`  Auth Token:       ${c.gray(desc.token)}`);
  if (desc.sessionFile) {
    console.log(`  Session file:     ${c.gray(asciiVerbatim(desc.sessionFile))} (0600, holds the token)`);
  }
  if (desc.readonly) {
    const stopCmd = process.platform === 'win32' ? `Stop-Process -Id ${desc.pid}` : `kill ${desc.pid}`;
    console.log(c.gray(`  Stop session:     ${stopCmd} (readonly mode blocks remote quit)`));
  } else {
    console.log(c.gray(`  Stop session:     hm remote --pid ${desc.pid} quit`));
  }
}

/**
 * @feature remote-control
 * @boundary Dispatches hm remote client subcommands (refused under the kill-switch), sanitizes all server-returned text, withholds spawn tokens unless --show-token (or writes a 0600 --token-file), and replays only confirmed navigation steps against headless sessions.
 */
export async function cmdRemote(ctx, deps = {}) {
  const { flags, positional, jsonMode, signal } = ctx;
  const callRemoteFn = deps.callRemote || callRemote;
  const watchRemoteFn = deps.watchRemoteEvents || watchRemoteEvents;
  const sub = positional[0]?.toLowerCase() || '';
  const rest = positional.slice(1);

  const disabled = getRemoteDisableReason();
  if (disabled) throw new CliError(disabled, { exitCode: 2, code: 'REMOTE_DISABLED' });
  // Keep a private copy for the client, then drop it before any helper (browser, `gh`, scans) starts.
  // Read by canonical name: Windows variable names are case-insensitive, a plain object copy is not.
  const remoteEnv = Object.fromEntries(
    ['HM_REMOTE_URL', 'HM_REMOTE_TOKEN', 'HM_REMOTE_CONTROL', 'HM_REMOTE_LAUNCH_NONCE']
      .filter((name) => process.env[name] !== undefined)
      .map((name) => [name, process.env[name]])
  );
  deleteRemoteEnv(process.env);

  if (!sub) {
    throw new CliError('Missing `hm remote` subcommand.', {
      exitCode: 2,
      code: 'MISSING_ARG',
      usage: `hm remote <${REMOTE_SUBCOMMANDS.join('|')}> [args...]`,
      examples: [
        'hm remote sessions',
        'hm remote spawn --lan',
        'hm remote info',
        'hm remote screen',
        'hm remote key down',
        'hm remote --url https://192.168.1.50:45821 state',
      ],
      hint: "Run 'hm remote --help' for full usage.",
    });
  }

  if (sub === 'proxy-mcp' || sub === 'serve-mcp') {
    const { runMcpProxy } = await import('../remote/mcp-proxy.js');
    return runMcpProxy(ctx, sub === 'serve-mcp');
  }

  const sandbox = flags.has('--sandbox');
  const scenario = ctx.cliScenario ?? null;
  validateRemoteSubcommandFlags(sub, flags, ctx);

  if (sub === 'sessions' || sub === 'ls' || sub === 'list') {
    cmdRemoteSessions(jsonMode);
    return;
  }

  if (sub === 'spawn') {
    await cmdRemoteSpawn(ctx, remoteEnv, deps, { sandbox, scenario });
    return;
  }

  if (sub === 'serve') {
    try {
      return await cmdRemoteServe(rest, ctx, deps);
    } catch (err) {
      throw wrapRemoteError(err);
    }
  }

  if (sub === 'animate' || sub === 'soak') {
    try {
      return await (sub === 'animate' ? cmdRemoteAnimate(rest, ctx) : cmdRemoteSoak(rest, ctx));
    } catch (err) {
      throw wrapRemoteError(err);
    }
  }

  if (sub === 'push') return (await import('./remote-push.js')).cmdRemotePush(rest, ctx, deps);
  if (sub === 'compare') {
    try {
      return await cmdRemoteCompare(rest, ctx, { remoteEnv, deps, reqTimeoutMs: resolveRequestTimeoutMs(ctx, 15_000) });
    } catch (err) {
      throw wrapRemoteError(err);
    }
  }

  if (!REMOTE_SUBCOMMANDS.includes(sub)) {
    throw new CliError(`Unknown \`hm remote\` subcommand "${cleanSingleLine(sub)}".`, {
      exitCode: 2,
      code: 'UNKNOWN_ARG',
      usage: `hm remote <${REMOTE_SUBCOMMANDS.join('|')}> [args...]`,
      hint: "Run 'hm remote --help' for details.",
    });
  }

  validateRemoteTargetSelectors(ctx);
  const visual = await prepareVisualArgs(sub, rest, ctx);
  const target = resolveTargetOrThrow(ctx, remoteEnv, deps);
  const reqTimeoutMs = resolveRequestTimeoutMs(ctx, 10_000);

  try {
    if (sub === 'watch') {
      await watchRemoteFn(target, (ev) => console.log(JSON.stringify(cleanRemoteValue(ev))), { signal });
      return;
    }

    if (sub === 'info' || sub === 'ping') {
      const res = cleanRemoteValue(await callRemoteFn(target, sub, {}, { timeoutMs: reqTimeoutMs, signal }));
      if (jsonMode) {
        console.log(JSON.stringify(res, null, 2));
        return;
      }
      if (sub === 'ping') {
        console.log(`pong (PID ${res.pid}, protocol v${res.protocolVersion})`);
        return;
      }
      const env = res.environment || {};
      console.log(c.bold(c.cyan(`Harness Manager Remote Environment (v${res.appVersion || '?'})`)));
      console.log(`  PID:              ${res.pid}`);
      console.log(
        `  Environment GUID: ${res.environmentId ? c.cyan(res.environmentId) : c.gray(res.environmentIdOptedOut ? '(opted out)' : '(none)')}`
      );
      console.log(
        `  OS / System:      ${env.osFamily || env.platform || 'unknown'}${env.osRelease ? ` (${env.osRelease})` : ''}${env.arch ? ` · ${env.arch}` : ''}`
      );
      if (env.nodeVersion) console.log(`  Node.js:          ${env.nodeVersion}`);
      console.log(`  Mode:             ${res.mode}${res.readonly ? ' (readonly)' : ''}`);
      console.log(`  Terminal:         ${res.cols}x${res.rows}`);
      console.log(`  Active View:      tab=${res.activeTab}, modal=${res.activeModal || 'none'}`);
      if (res.lanUrls?.length) console.log(`  LAN URL(s):       ${res.lanUrls.join(', ')}`);
      return;
    }

    const call = (method, params = {}) => callRemoteFn(target, method, params, { timeoutMs: reqTimeoutMs, signal });
    /** `call` for results that get printed; screen frames are sanitized separately to keep layout and colour. */
    const callClean = async (method, params = {}, opts = {}) =>
      cleanRemoteValue(await callRemoteFn(target, method, params, { timeoutMs: reqTimeoutMs, signal, ...opts }), method === 'diagnostics');

    if (sub === 'resize') {
      const res = await callClean('resize', { cols: visual.size.cols, rows: visual.size.rows });
      if (jsonMode) console.log(JSON.stringify(res, null, 2));
      else console.log(`Resized remote TUI to ${res.cols}x${res.rows} (rendered in ${res.renderMs}ms)`);
      return;
    }

    if (sub === 'screenshot') {
      const screen = await call('screen', { ansi: true });
      assertCapturableSize(screen);
      const dims = { cols: screen.cols, rows: screen.rows };
      if (visual.ext === '.png') {
        try {
          await renderAnsiToPng(screen.text || '', visual.outPath, { ...dims, signal, expectedHash: visual.expectedHash });
        } catch (err) {
          throw new CliError(err.message, { exitCode: 1, code: err.code || 'REMOTE_ERROR', hint: err.hint });
        }
      } else {
        writeFileAtomic(visual.outPath, renderAnsiToSvg(screen.text || '', dims), { mode: 0o600, expectedHash: visual.expectedHash, tmpPrefix: '.hm-remote-shot' });
      }
      if (jsonMode) console.log(JSON.stringify({ ok: true, path: visual.outPath, ...dims }, null, 2));
      else console.log(c.green(`Saved screenshot to ${asciiVerbatim(visual.outPath)}`));
      return;
    }

    if (sub === 'record') {
      const tape = await call('record');
      const serialized = `${JSON.stringify(tape, null, 2)}\n`;
      if (visual.outStdout) {
        process.stdout.write(escapeTerminalJsonControls(serialized));
        return;
      }
      writeFileAtomic(visual.outPath, serialized, { mode: 0o600, expectedHash: visual.expectedHash, tmpPrefix: '.hm-remote-tape' });
      const count = tape.events?.length || 0;
      if (jsonMode) console.log(JSON.stringify({ ok: true, path: visual.outPath, events: count }, null, 2));
      else console.log(c.green(`Saved ${count} recorded event(s) to ${asciiVerbatim(visual.outPath)}`));
      return;
    }

    if (sub === 'replay') {
      const info = await call('info');
      if (info?.headless !== true) {
        throw usageError('`hm remote replay` only runs against headless sessions (start one with `hm remote spawn`).', 'NOT_HEADLESS');
      }
      const res = cleanRemoteValue(await replayTape(visual.tape, { call }));
      if (jsonMode) {
        console.log(JSON.stringify(res, null, 2));
      } else {
        for (const s of res.steps) {
          const detail = s.differences.length ? ` (${s.differences.join(', ')})` : '';
          console.log(`  #${s.seq ?? '?'} ${s.type}: ${s.status}${cleanSingleLine(detail)}`);
        }
        console.log(`Replay: ${res.matched} matched, ${res.diverged} diverged, ${res.skipped} skipped`);
      }
      if (!res.ok) process.exitCode = 1;
      return;
    }

    if (sub === 'screen' && flags.has('--geometry')) {
      const screen = await call('screen');
      assertCapturableSize(screen);
      const report = cleanRemoteValue(analyzeScreenGeometry(screen.text || '', screen));
      console.log(jsonMode ? JSON.stringify(report, null, 2) : formatGeometrySummary(report));
      return;
    }

    if (sub === 'screen') {
      const ansi = flags.has('--ansi');
      const hitmap = flags.has('--hitmap');
      const res = await callRemote(target, 'screen', { ansi, hitmap }, { timeoutMs: reqTimeoutMs, signal });
      const safeText = sanitizeRemoteScreenOutput(res.text || '', ansi);
      if (jsonMode) {
        const cleaned = cleanRemoteValue({ ...res, text: '' });
        cleaned.text = safeText;
        console.log(JSON.stringify(cleaned, null, 2));
        return;
      }
      // A captured TUI screen is cell-accurate data: client-side `--ascii` folding (`—` -> `--`)
      // would shift its columns, so print it verbatim in text and ANSI modes too (#331).
      process.stdout.write(`${asciiVerbatim(safeText)}\n`);
      return;
    }

    if (sub === 'state') {
      const res = await callClean('state', {});
      if (jsonMode) {
        console.log(JSON.stringify(res, null, 2));
        return;
      }
      console.log(c.bold(c.cyan('Remote TUI State')));
      console.log(`  Tab:       ${res.activeTab} (modal: ${res.activeModal || 'none'})`);
      console.log(`  Status:    ${res.loading ? 'loading' : res.busy ? 'busy' : 'idle'} · ${res.listLength} item(s)`);
      if (res.selectedItem) {
        console.log(`  Selected:  [${res.selectedIndex}] ${res.selectedItem.name || res.selectedItem.id || 'item'}`);
      }
      if (res.statusMessage) console.log(`  Message:   ${res.statusMessage}`);
      if (res.notice) console.log(`  Notice:    [${res.notice.level}] ${res.notice.text}`);
      return;
    }

    if (sub === 'diagnostics') {
      const saveToStdout = ctx.cliSavePath === '-';
      const safeSavePath = ctx.cliSavePath && !saveToStdout ? resolveSafeSavePath(ctx.cliSavePath) : null;
      const expectedHash = safeSavePath ? readFileHash(safeSavePath) : null;
      const bundle = await callClean('diagnostics', {});
      const md = formatDiagnosticBundleMarkdown(bundle);
      if (saveToStdout) {
        process.stdout.write(jsonMode ? JSON.stringify(bundle, null, 2) + '\n' : `${md}\n`);
        return;
      }
      if (safeSavePath) {
        const content = jsonMode ? JSON.stringify(bundle, null, 2) + '\n' : `${md}\n`;
        writeFileAtomic(safeSavePath, content, { mode: 0o600, expectedHash, tmpPrefix: '.hm-remote-diag' });
      }
      if (jsonMode) {
        console.log(JSON.stringify(bundle, null, 2));
        return;
      }
      await writePagedOutput(md, ctx);
      if (safeSavePath) {
        console.log(c.green(`Saved remote diagnostics to ${asciiVerbatim(safeSavePath)}`));
      }
      return;
    }

    if (sub === 'bug-report') {
      const bundle = await callClean('diagnostics', {});
      const localCfg = loadConfigReadOnly();
      const targetAllowsBugReport = bundle?.config?.bugReportEnabled !== false;
      const effectiveCfg = {
        ...localCfg,
        bugReportEnabled: localCfg.bugReportEnabled !== false && targetAllowsBugReport,
      };
      await runBugReportCli(ctx, {
        contextKind: 'general',
        config: effectiveCfg,
        includeDiagnostics: true,
        diagnosticsBundle: bundle,
        noticeHistory: bundle.recentNotices || [],
        readOnlyEnvId: true,
      });
      return;
    }

    if (sub === 'key') {
      const k = rest[0];
      if (!k) {
        throw new CliError('`hm remote key` requires a key spec (e.g. `down`, `enter`, `escape`, `ctrl+k`, `q`).', {
          exitCode: 2,
          code: 'MISSING_ARG',
        });
      }
      const res = await callClean('key', { key: k });
      if (jsonMode) console.log(JSON.stringify(res, null, 2));
      else console.log(`Sent key "${k}" (tab=${res.activeTab}, modal=${res.activeModal || 'none'})`);
      return;
    }

    if (sub === 'keys') {
      if (rest.length === 0) {
        throw new CliError('`hm remote keys` requires one or more key specs (e.g. `hm remote keys 2 down enter`).', {
          exitCode: 2,
          code: 'MISSING_ARG',
        });
      }
      const res = await callClean('keys', { keys: rest });
      if (jsonMode) console.log(JSON.stringify(res, null, 2));
      else console.log(`Sent ${res.sentCount} key(s) (tab=${res.activeTab}, modal=${res.activeModal || 'none'})`);
      return;
    }

    if (sub === 'type' || sub === 'paste') {
      const text = rest.join(' ');
      if (!text) {
        throw new CliError(`\`hm remote ${sub}\` requires text to send.`, {
          exitCode: 2,
          code: 'MISSING_ARG',
        });
      }
      const res = await callClean(sub, { text });
      if (jsonMode) console.log(JSON.stringify(res, null, 2));
      else console.log(`${sub === 'paste' ? 'Pasted' : 'Typed'} ${text.length} char(s)`);
      return;
    }

    if (sub === 'mouse') {
      const [action = 'click', colStr, rowStr] = rest;
      const col = Number.parseInt(String(colStr || ''), 10);
      const row = Number.parseInt(String(rowStr || ''), 10);
      if (!Number.isInteger(col) || !Number.isInteger(row)) {
        throw new CliError('`hm remote mouse` requires `<click|right-click|scroll-up|scroll-down> <col> <row>`.', {
          exitCode: 2,
          code: 'INVALID_ARG',
        });
      }
      const res = await callClean('mouse', { action, col, row });
      if (jsonMode) console.log(JSON.stringify(res, null, 2));
      else console.log(`Sent mouse ${action} at (${col}, ${row})`);
      return;
    }

    if (sub === 'action') {
      const [actionName, ...actionArgs] = rest;
      if (!actionName) {
        throw new CliError(
          '`hm remote action` requires an action name (tab|select|filter|sort|search|open-modal|dismiss|refresh|resize|quit).',
          { exitCode: 2, code: 'MISSING_ARG' }
        );
      }
      const res = await callClean('action', { action: actionName, value: actionArgs[0], args: actionArgs });
      if (jsonMode) console.log(JSON.stringify(res, null, 2));
      else console.log(`Executed action "${actionName}": ${asciiVerbatim(JSON.stringify(res))}`);
      return;
    }

    if (sub === 'wait') {
      const waitParams = {
        idle: flags.has('--idle'),
        ...(ctx.cliWaitTab ? { tab: ctx.cliWaitTab } : {}),
        ...(ctx.cliWaitModal !== null && ctx.cliWaitModal !== undefined ? { modal: ctx.cliWaitModal } : {}),
        ...(ctx.cliWaitText ? { text: ctx.cliWaitText } : {}),
        timeoutMs: resolveRequestTimeoutMs(ctx, 5000),
      };
      const res = await callClean('wait', waitParams, { timeoutMs: waitParams.timeoutMs + 2000 });
      if (jsonMode) console.log(JSON.stringify(res, null, 2));
      else if (res.matched) console.log(`Condition matched in ${res.elapsedMs}ms`);
      else console.error(cErr.yellow(`Wait timed out after ${res.elapsedMs}ms`));
      if (!res.matched) process.exitCode = 1;
      return;
    }

    if (sub === 'quit') {
      const res = await callClean('quit', {});
      if (jsonMode) console.log(JSON.stringify(res, null, 2));
      else console.log('Sent quit signal to remote hm session.');
      return;
    }
  } catch (err) {
    throw wrapRemoteError(err);
  }
}
