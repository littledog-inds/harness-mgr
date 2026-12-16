// Universal CLI fallback for non-MCP troubleshooting harnesses (`hm troubleshoot-report`) (#1026).
// Shares the exact same session verification, schema validation, redaction, and atomic outbox
// enqueue pipeline as `hm mcp-server` session tools.

import {
  HM_TROUBLESHOOT_SESSION_TOKEN_ENV,
  TROUBLESHOOT_OUTBOX_MAX_BYTES,
  discoverTroubleshootSession,
  enqueueTroubleshootOutboxEvent,
  validateTroubleshootReportInput,
} from '../troubleshoot-session.js';
import { CliError, cleanSingleLine, createAbortError, throwIfAborted } from './shared.js';

const USAGE =
  'hm troubleshoot-report <bug|fix|recheck> [--json-stdin] [--session <dir>] [--title <text>] [--description <text>] [--json]';
const EXAMPLES = [
  'hm troubleshoot-report recheck --session /path/to/session',
  'echo \'{"title":"Doctor false positive","summary":"Details..."}\' | hm troubleshoot-report bug --json-stdin',
  'echo \'{"summary":"Fixed invalid TOML escape","ruleImprovement":"Detect single backslash"}\' | hm troubleshoot-report fix --json-stdin',
];

const SUBACTION_TO_TYPE = Object.freeze({
  bug: 'bug-draft',
  fix: 'fix-report',
  recheck: 'recheck',
});

/**
 * Read a bounded UTF-8 payload from an input stream without buffering unbounded bytes.
 * Honors `signal` so SIGINT/SIGTERM aborts promptly without blocking or enqueueing.
 *
 * @param {any} [stream]
 * @param {number} [maxBytes]
 * @param {{ signal?: AbortSignal | null }} [opts]
 * @returns {Promise<string>}
 */
export async function readBoundedStdinText(
  stream = process.stdin,
  maxBytes = TROUBLESHOOT_OUTBOX_MAX_BYTES,
  { signal = null } = {}
) {
  throwIfAborted(signal);
  if (stream?.readableEnded) return '';
  if (stream?.destroyed) {
    throw new CliError('Standard input closed before EOF.', {
      exitCode: 2,
      code: 'STDIN_CLOSED',
      usage: USAGE,
    });
  }
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let settled = false;
    const cleanup = () => {
      stream?.off?.('data', onData);
      stream?.off?.('end', onEnd);
      stream?.off?.('error', onError);
      stream?.off?.('close', onClose);
      signal?.removeEventListener?.('abort', onAbort);
    };
    const finishResolve = (val) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(val);
    };
    const finishReject = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      try {
        stream?.pause?.();
      } catch {
        // Ignore stream pause errors during abort/error teardown.
      }
      reject(err);
    };
    const onAbort = () => {
      finishReject(createAbortError('Interrupted while reading standard input'));
    };
    const onData = (chunk) => {
      if (signal?.aborted) {
        onAbort();
        return;
      }
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
      total += buf.length;
      if (total > maxBytes) {
        finishReject(
          new CliError(`Standard input payload exceeds ${maxBytes} byte limit.`, {
            exitCode: 2,
            code: 'PAYLOAD_TOO_LARGE',
            usage: USAGE,
          })
        );
        return;
      }
      chunks.push(buf);
    };
    const onEnd = () => {
      if (signal?.aborted) {
        onAbort();
        return;
      }
      finishResolve(Buffer.concat(chunks).toString('utf8'));
    };
    const onClose = () => {
      if (settled) return;
      if (signal?.aborted) {
        onAbort();
        return;
      }
      finishReject(
        new CliError('Standard input closed before EOF.', {
          exitCode: 2,
          code: 'STDIN_CLOSED',
          usage: USAGE,
        })
      );
    };
    const onError = (err) => {
      finishReject(err);
    };

    if (signal?.aborted) {
      onAbort();
      return;
    }
    signal?.addEventListener?.('abort', onAbort, { once: true });
    stream.on('data', onData);
    stream.once('end', onEnd);
    stream.once('error', onError);
    stream.once('close', onClose);
    stream.resume?.();
  });
}

/**
 * Parse a JSON object from stdin text with strict error reporting.
 *
 * @param {string} rawText
 * @returns {Record<string, any>}
 */
function parseJsonPayloadObject(rawText) {
  const trimmed = String(rawText || '').trim();
  if (!trimmed) {
    throw new CliError('Expected a JSON object on stdin when `--json-stdin` is used.', {
      exitCode: 2,
      code: 'INVALID_JSON_INPUT',
      usage: USAGE,
      examples: EXAMPLES,
    });
  }
  let parsed;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    // Never forward JSON.parse error excerpts, which can echo malformed secret input from stdin.
    throw new CliError('Invalid JSON payload on stdin (expected a valid JSON object).', {
      exitCode: 2,
      code: 'INVALID_JSON_INPUT',
      usage: USAGE,
    });
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new CliError('JSON payload on stdin must be a plain JSON object.', {
      exitCode: 2,
      code: 'INVALID_JSON_INPUT',
      usage: USAGE,
    });
  }
  return parsed;
}

/**
 * Execute `hm troubleshoot-report <bug|fix|recheck> [--json-stdin] [--session <dir>]`.
 *
 * @param {Record<string, any>} ctx
 * @param {{ stdin?: any, cwd?: string, env?: Record<string, string | undefined>, homeDir?: string, now?: number, signal?: AbortSignal | null, writeOut?: (text: string) => void }} [opts]
 * @returns {Promise<Record<string, any>>}
 */
export async function cmdTroubleshootReport(ctx, opts = {}) {
  const signal = ctx.signal || opts.signal || null;
  throwIfAborted(signal);
  const flags = ctx.flags || new Set();
  const positional = Array.isArray(ctx.positional) ? ctx.positional : [];
  const subaction = String(positional[0] || '').trim().toLowerCase();
  const eventType = Object.prototype.hasOwnProperty.call(SUBACTION_TO_TYPE, subaction)
    ? SUBACTION_TO_TYPE[subaction]
    : null;

  if (!eventType) {
    throw new CliError(
      subaction
        ? `Unknown \`hm troubleshoot-report\` action "${cleanSingleLine(subaction)}". Expected \`bug\`, \`fix\`, or \`recheck\`.`
        : 'Missing required action (`bug`, `fix`, or `recheck`) for `hm troubleshoot-report`.',
      {
        exitCode: 2,
        code: 'INVALID_ARGUMENT',
        usage: USAGE,
        examples: EXAMPLES,
        hint: "Run 'hm troubleshoot-report --help' for usage.",
      }
    );
  }

  const env = opts.env || process.env;
  const session = discoverTroubleshootSession({
    sessionDir: ctx.cliSessionFile ?? null,
    cwd: opts.cwd ?? process.cwd(),
    env,
    now: opts.now,
  });
  if (!session.active) {
    throw new CliError(`No verified active troubleshooting session found (${session.reason}).`, {
      exitCode: 2,
      code: 'NO_ACTIVE_TROUBLESHOOT_SESSION',
      usage: USAGE,
      hint: 'Run inside an hm troubleshooting sandbox workspace or pass `--session <dir>`.',
    });
  }

  const stdinStream = opts.stdin || process.stdin;
  const wantsJsonStdin = flags.has('--json-stdin');
  /** @type {Record<string, any>} */
  let payload = {};
  if (wantsJsonStdin) {
    const raw = await readBoundedStdinText(stdinStream, TROUBLESHOOT_OUTBOX_MAX_BYTES, { signal });
    throwIfAborted(signal);
    payload = parseJsonPayloadObject(raw);
  }
  if (ctx.cliTitle && !payload.title) payload.title = ctx.cliTitle;
  if (ctx.cliDescription && !payload.summary) payload.summary = ctx.cliDescription;

  if (Object.prototype.hasOwnProperty.call(payload, 'cwd') && payload.cwd !== undefined) {
    throw new CliError(
      '`hm troubleshoot-report` does not support a `"cwd"` workspace override (use `hm_doctor_recheck` / `hm_session_report_fix` via MCP, or omit `"cwd"`).',
      {
        exitCode: 2,
        code: 'INVALID_ARGUMENT',
        usage: USAGE,
        examples: EXAMPLES,
      }
    );
  }

  const schemaCheck = validateTroubleshootReportInput(eventType, payload, {
    allowCwd: false,
    allowMcpOnlyProps: false,
  });
  if (!schemaCheck.ok) {
    throw new CliError(schemaCheck.error || 'Invalid troubleshooting report payload.', {
      exitCode: 2,
      code: 'INVALID_PAYLOAD',
      usage: USAGE,
      examples: EXAMPLES,
    });
  }

  throwIfAborted(signal);

  if (eventType === 'recheck') {
    const hasExplicitKind = typeof payload.kind === 'string' && payload.kind.trim().length > 0;
    if (!hasExplicitKind && (session.meta.primaryRuleId || session.meta.primaryKind)) {
      payload.kind = session.meta.primaryRuleId || session.meta.primaryKind;
    }
    if (!payload.harness && !hasExplicitKind && session.meta.primaryHarness) {
      payload.harness = session.meta.primaryHarness;
    }
  } else {
    const hasExplicitRuleId = typeof payload.ruleId === 'string' && payload.ruleId.trim().length > 0;
    if (!hasExplicitRuleId && (session.meta.primaryRuleId || session.meta.primaryKind)) {
      payload.ruleId = session.meta.primaryRuleId || session.meta.primaryKind;
    }
    if (!payload.harness && !hasExplicitRuleId && session.meta.primaryHarness) {
      payload.harness = session.meta.primaryHarness;
    }
  }

  const envToken = typeof env?.[HM_TROUBLESHOOT_SESSION_TOKEN_ENV] === 'string'
    ? env[HM_TROUBLESHOOT_SESSION_TOKEN_ENV].trim()
    : null;
  const enqueued = enqueueTroubleshootOutboxEvent(session.sessionDir, eventType, payload, {
    homeDir: opts.homeDir,
    token: envToken || null,
    now: opts.now,
  });
  if (!enqueued.ok) {
    throw new CliError(enqueued.error || 'Failed to enqueue troubleshooting report.', {
      exitCode: 2,
      code: enqueued.code || 'INVALID_PAYLOAD',
      usage: USAGE,
      examples: EXAMPLES,
    });
  }

  const result = {
    ok: true,
    queued: true,
    action: subaction,
    type: eventType,
    eventId: enqueued.eventId,
    sessionId: session.meta.sessionId,
    reviewRequired: eventType !== 'recheck',
  };
  const writeOut = typeof opts.writeOut === 'function' ? opts.writeOut : (s) => console.log(s);
  if (ctx.jsonMode) {
    writeOut(JSON.stringify(result, null, 2));
  } else if (eventType === 'recheck') {
    writeOut(`Queued Doctor recheck (${enqueued.eventId}) for hm troubleshooting session ${session.meta.sessionId}.`);
  } else if (eventType === 'bug-draft') {
    writeOut(
      `Queued redacted bug draft (${enqueued.eventId}) for user review in hm's Preview modal. Nothing was submitted to GitHub.`
    );
  } else {
    writeOut(
      `Queued redacted field-fix report (${enqueued.eventId}) for verification and review in hm's Preview modal.`
    );
  }
  return result;
}
