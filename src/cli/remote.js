// `hm remote` CLI subcommand — control local, headless, or LAN hm TUI instances (#335)

import fs from 'node:fs';
import path from 'node:path';
import { asciiVerbatim, c, cErr, stripAnsi } from '../ansi.js';
import { loadConfigReadOnly } from '../config.js';
import { writeFileAtomic } from '../fs-safe.js';
import { listLocalSessions, parseListenSpec, parseViewportSize } from '../remote/protocol.js';
import { renderAnsiToSvg, renderAnsiToPng } from '../remote/ansi-render.js';
import { analyzeScreenGeometry } from '../remote/geometry.js';
import { parseTape, replayTape, MAX_TAPE_BYTES } from '../remote/recorder.js';
import { resolveRemoteTarget, callRemote, watchRemoteEvents } from '../remote/client.js';
import { renderTapeToAnimatedSvg } from '../remote/animate.js';
import { DEFAULT_SOAK_ACTIONS, DEFAULT_SOAK_THRESHOLDS, formatSoakMarkdown, parseSoakThresholds, runSoak } from '../remote/soak.js';
import { startIsolatedSession, watchSoakParent } from '../remote/soak-session.js';
import { SANDBOX_SCENARIOS, runSandboxForeground, spawnSandboxProcess } from '../remote/sandbox.js';
import { runHeadlessRemoteTui, spawnHeadlessRemoteProcess } from '../remote/headless.js';
import { formatDiagnosticBundleMarkdown } from '../diagnostics.js';
import { runBugReportCli, resolveSafeSavePath } from './bug-report.js';
import { CliError, cleanSingleLine, writePagedOutput } from './shared.js';
import { isTraceNetEnabled, parseTimeoutDurationMs } from '../net.js';

const REMOTE_SUBCOMMANDS = Object.freeze([
  'sessions',
  'spawn',
  'info',
  'ping',
  'screen',
  'screenshot',
  'resize',
  'record',
  'replay',
  'animate',
  'soak',
  'state',
  'diagnostics',
  'bug-report',
  'key',
  'keys',
  'type',
  'paste',
  'mouse',
  'action',
  'wait',
  'watch',
  'quit',
]);

function resolveTargetOrThrow(ctx) {
  try {
    return resolveRemoteTarget({
      url: ctx.cliRemoteUrl || null,
      tokenFile: ctx.cliTokenFile || null,
      pid: ctx.cliPid || null,
      sessionFile: ctx.cliSessionFile || null,
      caFile: ctx.cliCaFile || null,
    });
  } catch (err) {
    throw new CliError(err?.message || 'Unable to resolve remote hm target.', {
      exitCode: 1,
      code: 'REMOTE_TARGET_ERROR',
      hint: "Run 'hm remote sessions' to list active local sessions, 'hm remote spawn' to start one, or pass '--url http://<host>:<port>' with HM_REMOTE_TOKEN.",
    });
  }
}

const CLIENT_OSC_RE = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;
const CLIENT_ANY_CSI_RE = /\x1b\[[0-?]*[ -/]*[@-~]/g;
const CLIENT_VALID_SGR_RE = /^\x1b\[[0-9;]*m$/;
const CLIENT_ESC_RE = /\x1b[@-Z\\-_]/g;
const CLIENT_C0_PLAIN_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g;
const CLIENT_C0_ANSI_RE = /[\x00-\x08\x0b\x0c\x0e-\x1a\x1c-\x1f\x7f]/g;

function sanitizeRemoteScreenOutput(text, ansi) {
  const raw = String(text ?? '').replace(/\r\n?/g, '\n');
  if (!ansi) {
    return stripAnsi(raw)
      .replace(CLIENT_OSC_RE, '')
      .replace(CLIENT_ANY_CSI_RE, '')
      .replace(CLIENT_ESC_RE, '')
      .replace(CLIENT_C0_PLAIN_RE, '');
  }
  return raw
    .replace(CLIENT_OSC_RE, '')
    .replace(CLIENT_ANY_CSI_RE, (seq) => (CLIENT_VALID_SGR_RE.test(seq) ? seq : ''))
    .replace(CLIENT_ESC_RE, '')
    .replace(CLIENT_C0_ANSI_RE, '');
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

/** Check and read through one descriptor, so the file cannot be swapped between the two. */
export function readBoundedFile(rawPath, maxBytes) {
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

function readTapeFile(rawPath) {
  try {
    return parseTape(readBoundedFile(rawPath, MAX_TAPE_BYTES));
  } catch (err) {
    throw usageError(`Cannot read tape "${cleanSingleLine(rawPath)}": ${cleanSingleLine(err?.message || 'unreadable')}`, 'INVALID_TAPE');
  }
}

/** Validate arguments for the visual-QA subcommands before any session is contacted. */
function prepareVisualArgs(sub, rest, ctx) {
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
    if (!rest[0]) throw usageError('`hm remote replay` requires a tape file (e.g. `hm remote replay tape.json`).', 'MISSING_ARG');
    return { tape: readTapeFile(rest[0]) };
  }
  if (!ctx.cliOutPath) throw usageError(`\`hm remote ${sub}\` requires \`--out <file>\`.`, 'MISSING_ARG');
  const outPath = resolveSafeSavePath(ctx.cliOutPath, '--out');
  const ext = path.extname(outPath).toLowerCase();
  if (sub === 'screenshot' && ext !== '.svg' && ext !== '.png') {
    throw usageError('`hm remote screenshot --out` must end in `.svg` or `.png`.', 'INVALID_OPTION');
  }
  return { outPath, ext };
}

const MAX_SOAK_ACTIONS = 10_000;

function cmdRemoteAnimate(rest, ctx) {
  if (rest.length > 1) throw usageError(`Unexpected argument "${cleanSingleLine(rest[1])}" for \`hm remote animate\`.`);
  if (!rest[0]) throw usageError('`hm remote animate` requires a tape file (e.g. `hm remote animate tape.json --out replay.svg`).', 'MISSING_ARG');
  if (!ctx.cliOutPath) throw usageError('`hm remote animate` requires `--out <file.svg>`.', 'MISSING_ARG');
  const outPath = resolveSafeSavePath(ctx.cliOutPath, '--out');
  if (path.extname(outPath).toLowerCase() !== '.svg') throw usageError('`hm remote animate --out` must end in `.svg`.', 'INVALID_OPTION');
  let replay;
  try {
    replay = renderTapeToAnimatedSvg(readTapeFile(rest[0]));
  } catch (err) {
    if (err?.code !== 'NO_FRAMES') throw err;
    throw usageError(err.message, 'INVALID_TAPE');
  }
  writeFileAtomic(outPath, replay.svg, { mode: 0o600, tmpPrefix: '.hm-remote-anim' });
  const summary = { ok: true, path: outPath, frames: replay.frames, durationMs: replay.durationMs };
  if (ctx.jsonMode) console.log(JSON.stringify(summary, null, 2));
  else console.log(c.green(`Saved ${replay.frames}-frame animated replay to ${asciiVerbatim(outPath)}`));
}

function readSoakThresholds(rawPath) {
  try {
    return parseSoakThresholds(readBoundedFile(rawPath, 64 * 1024));
  } catch (err) {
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
  const thresholds = ctx.cliThresholdsPath ? readSoakThresholds(ctx.cliThresholdsPath) : DEFAULT_SOAK_THRESHOLDS;
  const outPath = ctx.cliOutPath ? resolveSafeSavePath(ctx.cliOutPath, '--out') : null;
  const ext = outPath ? path.extname(outPath).toLowerCase() : null;
  if (outPath && ext !== '.json' && ext !== '.md') throw usageError('`hm remote soak --out` must end in `.json` or `.md`.', 'INVALID_OPTION');

  const report = await runSoak({ actions, cols, rows, thresholds, signal: ctx.signal, start: startIsolatedSession });
  const json = JSON.stringify(report, null, 2);
  const markdown = formatSoakMarkdown(report);
  if (outPath) writeFileAtomic(outPath, `${ext === '.json' ? json : markdown}\n`, { mode: 0o600, tmpPrefix: '.hm-remote-soak' });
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

/**
 * @feature remote-control
 * @boundary Dispatches hm remote client subcommands (sessions, spawn, info, screen, state, key, mouse, paste, wait, events, stop) with output sanitization.
 */
export async function cmdRemote(ctx) {
  const { flags, positional, jsonMode, signal } = ctx;
  const sub = positional[0]?.toLowerCase() || '';
  const rest = positional.slice(1);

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
        'hm remote --url http://192.168.1.50:45821 state',
      ],
      hint: "Run 'hm remote --help' for full usage.",
    });
  }

  const sandbox = flags.has('--sandbox');
  const scenario = ctx.cliScenario ?? null;
  if (sub !== 'spawn' && (sandbox || scenario !== null)) {
    throw usageError('`--sandbox` and `--scenario` are only valid with `hm remote spawn`.', 'INVALID_OPTION');
  }

  if (sub === 'sessions' || sub === 'ls' || sub === 'list') {
    const sessions = listLocalSessions();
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
    return;
  }

  if (sub === 'spawn') {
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
      if (!check.ok) {
        throw new CliError(check.error, { exitCode: 2, code: 'INVALID_OPTION' });
      }
    }
    const readonly = flags.has('--remote-readonly') || flags.has('--readonly');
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

    const spawnOpts = {
      cols,
      rows,
      http: httpFlag,
      lan,
      allowInsecureLan,
      listen: listenRaw,
      readonly,
      tlsCert,
      tlsKey,
      skipInitialRefresh,
      offline: Boolean(ctx.offlineMode || flags.has('--offline')),
      iconOverride: ctx.cliIconOverride,
      themeOverride: ctx.cliThemeOverride,
      viewModeOverride: ctx.cliViewModeOverride,
    };

    if (flags.has('--foreground')) {
      if (sandbox) return runSandboxForeground({ ...spawnOpts, scenario, signal });
      const ctl = await runHeadlessRemoteTui(spawnOpts);
      watchSoakParent(ctl);
      if (ctl?.waitForExit) {
        await ctl.waitForExit();
      }
      return;
    }

    const desc = await (sandbox ? spawnSandboxProcess : spawnHeadlessRemoteProcess)({
      ...spawnOpts,
      scenario,
      timeoutMs: resolveRequestTimeoutMs(ctx, 12_000),
      signal,
    });

    if (jsonMode) {
      console.log(JSON.stringify({ ok: true, session: desc }, null, 2));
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
      console.log(`  Auth Token:       ${c.gray(desc.token)}`);
      console.log(
        c.gray(`  Remote connect:   HM_REMOTE_TOKEN=<token> hm remote --url ${desc.lanUrls[0]} screen`)
      );
    }
    if (desc.readonly) {
      const stopCmd = process.platform === 'win32' ? `Stop-Process -Id ${desc.pid}` : `kill ${desc.pid}`;
      console.log(c.gray(`  Stop session:     ${stopCmd} (readonly mode blocks remote quit)`));
    } else {
      console.log(c.gray(`  Stop session:     hm remote --pid ${desc.pid} quit`));
    }
    return;
  }

  if (sub === 'animate' || sub === 'soak') {
    try {
      return await (sub === 'animate' ? cmdRemoteAnimate(rest, ctx) : cmdRemoteSoak(rest, ctx));
    } catch (err) {
      if (err instanceof CliError || err?.name === 'AbortError') throw err;
      throw new CliError(err?.message || 'Remote command failed.', { exitCode: 1, code: err?.code || 'REMOTE_ERROR' });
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

  const visual = prepareVisualArgs(sub, rest, ctx);
  const target = resolveTargetOrThrow(ctx);
  const reqTimeoutMs = resolveRequestTimeoutMs(ctx, 10_000);

  if (sub === 'watch') {
    await watchRemoteEvents(
      target,
      (ev) => {
        console.log(JSON.stringify(ev));
      },
      { signal }
    );
    return;
  }

  try {
    if (sub === 'info' || sub === 'ping') {
      const res = await callRemote(target, sub, {}, { timeoutMs: reqTimeoutMs, signal });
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

    const call = (method, params = {}) => callRemote(target, method, params, { timeoutMs: reqTimeoutMs, signal });

    if (sub === 'resize') {
      const res = await call('resize', { cols: visual.size.cols, rows: visual.size.rows });
      if (jsonMode) console.log(JSON.stringify(res, null, 2));
      else console.log(`Resized remote TUI to ${res.cols}x${res.rows} (rendered in ${res.renderMs}ms)`);
      return;
    }

    if (sub === 'screenshot') {
      const screen = await call('screen', { ansi: true });
      const dims = { cols: screen.cols, rows: screen.rows };
      if (visual.ext === '.png') {
        try {
          await renderAnsiToPng(screen.text || '', visual.outPath, { ...dims, signal });
        } catch (err) {
          throw new CliError(err.message, { exitCode: 1, code: err.code || 'REMOTE_ERROR', hint: err.hint });
        }
      } else {
        writeFileAtomic(visual.outPath, renderAnsiToSvg(screen.text || '', dims), { mode: 0o600, tmpPrefix: '.hm-remote-shot' });
      }
      if (jsonMode) console.log(JSON.stringify({ ok: true, path: visual.outPath, ...dims }, null, 2));
      else console.log(c.green(`Saved screenshot to ${asciiVerbatim(visual.outPath)}`));
      return;
    }

    if (sub === 'record') {
      const tape = await call('record');
      writeFileAtomic(visual.outPath, `${JSON.stringify(tape, null, 2)}\n`, { mode: 0o600, tmpPrefix: '.hm-remote-tape' });
      const count = tape.events?.length || 0;
      if (jsonMode) console.log(JSON.stringify({ ok: true, path: visual.outPath, events: count }, null, 2));
      else console.log(c.green(`Saved ${count} recorded event(s) to ${asciiVerbatim(visual.outPath)}`));
      return;
    }

    if (sub === 'replay') {
      const res = await replayTape(visual.tape, { call });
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
      const report = analyzeScreenGeometry(screen.text || '', screen);
      console.log(jsonMode ? JSON.stringify(report, null, 2) : formatGeometrySummary(report));
      return;
    }

    if (sub === 'screen') {
      const ansi = flags.has('--ansi');
      const hitmap = flags.has('--hitmap');
      const res = await callRemote(target, 'screen', { ansi, hitmap }, { timeoutMs: reqTimeoutMs, signal });
      if (jsonMode) {
        console.log(JSON.stringify(res, null, 2));
        return;
      }
      // A captured TUI screen is cell-accurate data: client-side `--ascii` folding (`—` -> `--`)
    // would shift its columns, so print it verbatim in text and ANSI modes too (#331).
    process.stdout.write(`${asciiVerbatim(sanitizeRemoteScreenOutput(res.text || '', ansi))}\n`);
      return;
    }

    if (sub === 'state') {
      const res = await callRemote(target, 'state', {}, { timeoutMs: reqTimeoutMs, signal });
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
      const safeSavePath = ctx.cliSavePath ? resolveSafeSavePath(ctx.cliSavePath) : null;
      const bundle = await callRemote(target, 'diagnostics', {}, { timeoutMs: reqTimeoutMs, signal });
      const md = formatDiagnosticBundleMarkdown(bundle);
      if (safeSavePath) {
        const content = jsonMode ? JSON.stringify(bundle, null, 2) + '\n' : `${md}\n`;
        writeFileAtomic(safeSavePath, content, { mode: 0o600, tmpPrefix: '.hm-remote-diag' });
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
      const bundle = await callRemote(target, 'diagnostics', {}, { timeoutMs: reqTimeoutMs, signal });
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
      const res = await callRemote(target, 'key', { key: k }, { timeoutMs: reqTimeoutMs, signal });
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
      const res = await callRemote(target, 'keys', { keys: rest }, { timeoutMs: reqTimeoutMs, signal });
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
      const res = await callRemote(target, sub, { text }, { timeoutMs: reqTimeoutMs, signal });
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
      const res = await callRemote(target, 'mouse', { action, col, row }, { timeoutMs: reqTimeoutMs, signal });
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
      const res = await callRemote(
        target,
        'action',
        { action: actionName, value: actionArgs[0], args: actionArgs },
        { timeoutMs: reqTimeoutMs, signal }
      );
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
      const res = await callRemote(target, 'wait', waitParams, {
        timeoutMs: waitParams.timeoutMs + 2000,
        signal,
      });
      if (jsonMode) console.log(JSON.stringify(res, null, 2));
      else if (res.matched) console.log(`Condition matched in ${res.elapsedMs}ms`);
      else console.error(cErr.yellow(`Wait timed out after ${res.elapsedMs}ms`));
      if (!res.matched) process.exitCode = 1;
      return;
    }

    if (sub === 'quit') {
      const res = await callRemote(target, 'quit', {}, { timeoutMs: reqTimeoutMs, signal });
      if (jsonMode) console.log(JSON.stringify(res, null, 2));
      else console.log('Sent quit signal to remote hm session.');
      return;
    }
  } catch (err) {
    if (err instanceof CliError) throw err;
    throw new CliError(err?.message || 'Remote command failed.', {
      exitCode: 1,
      code: err?.code || 'REMOTE_ERROR',
    });
  }
}
