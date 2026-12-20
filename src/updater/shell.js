import path from 'node:path';
import { sanitizeText } from '../text.js';

const PIPEFAIL_PREFIX_RE = /^\s*set\s+(?:-[a-zA-Z]*o\s+pipefail|-o\s+pipefail)\b/;

/**
 * Prefix a Bash script with `set -o pipefail;` (idempotent) so failing upstream commands
 * in pipelines like `curl -fsSL ... | bash` never report exit 0 on empty stdin.
 */
export function wrapBashPipefail(script) {
  if (typeof script !== 'string' || !script.trim()) return script;
  if (PIPEFAIL_PREFIX_RE.test(script)) return script;
  return `set -o pipefail; ${script}`;
}

/**
 * Parse only Bash's leading option flags starting at `startIdx`, stopping at `--`, `-`,
 * or the first non-option operand (script file or `-c` command string).
 * Returns the index of the `-c` command string if `-c` was seen in leading options, else -1.
 */
function findBashCommandStringIndex(args, startIdx = 0) {
  let sawC = false;
  let i = startIdx;
  while (i < args.length) {
    const tok = String(args[i]);
    if (tok === '--' || tok === '-') {
      i++;
      return sawC && i < args.length ? i : -1;
    }
    if (tok.startsWith('--')) {
      if (tok === '--rcfile' || tok === '--init-file') {
        i += 2;
      } else {
        i += 1;
      }
      continue;
    }
    if (/^[-+][a-zA-Z]+$/.test(tok)) {
      const flags = tok.slice(1);
      if (tok[0] === '-' && flags.includes('c')) {
        sawC = true;
      }
      const takesArgCount = (flags.match(/[oO]/g) || []).length;
      i += 1 + takesArgCount;
      continue;
    }
    // First non-option operand: if `-c` was seen, this is the command string;
    // otherwise it's a script file path (stop parsing options here).
    return sawC ? i : -1;
  }
  return -1;
}

/**
 * Enforce `set -o pipefail;` on outer Bash `-c`/`-lc` invocations (both direct `bash`
 * commands and `wsl.exe ... -- bash -lc ...` commands).
 */
export function enforceBashPipefail(cmd, args = []) {
  if (!cmd || !Array.isArray(args) || args.length === 0) {
    return { cmd, args };
  }
  const base = path.basename(String(cmd)).toLowerCase();
  const nextArgs = [...args];

  if (base === 'bash' || base === 'bash.exe') {
    const scriptIdx = findBashCommandStringIndex(nextArgs, 0);
    if (scriptIdx !== -1) {
      nextArgs[scriptIdx] = wrapBashPipefail(nextArgs[scriptIdx]);
    }
    return { cmd, args: nextArgs };
  }

  if (base === 'wsl' || base === 'wsl.exe') {
    const optsWithValue = new Set(['-d', '--distribution', '-u', '--user', '--cd', '--shell-type']);
    let cmdIdx = -1;
    for (let i = 0; i < nextArgs.length; i++) {
      const tok = String(nextArgs[i]);
      if (tok === '--') {
        cmdIdx = i + 1;
        break;
      }
      if (optsWithValue.has(tok)) {
        i++;
        continue;
      }
      if (tok === '-e' || tok === '--exec') {
        cmdIdx = i + 1;
        break;
      }
      if (tok.startsWith('-')) continue;
      cmdIdx = i;
      break;
    }
    if (cmdIdx !== -1 && cmdIdx < nextArgs.length - 1) {
      const innerBase = path.basename(String(nextArgs[cmdIdx])).toLowerCase();
      if (innerBase === 'bash') {
        const scriptIdx = findBashCommandStringIndex(nextArgs, cmdIdx + 1);
        if (scriptIdx !== -1) {
          nextArgs[scriptIdx] = wrapBashPipefail(nextArgs[scriptIdx]);
        }
      }
    }
    return { cmd, args: nextArgs };
  }

  return { cmd, args };
}

const SENSITIVE_ARG_FLAG_RE =
  /^--?(?:api[-_]?key|access[-_]?token|refresh[-_]?token|auth[-_]?token|id[-_]?token|session[-_]?token|security[-_]?token|secret[-_]?key|client[-_]?secret|private[-_]?key|token|secret|password|passwd|pwd|bearer|auth|credential|proxy-user|cookie|user|u|U|b)$/;
const SENSITIVE_ARG_KV_RE =
  /^(--?(?:api[-_]?key|access[-_]?token|refresh[-_]?token|auth[-_]?token|id[-_]?token|session[-_]?token|security[-_]?token|secret[-_]?key|client[-_]?secret|private[-_]?key|token|secret|password|passwd|pwd|bearer|auth|credential|proxy-user|cookie|user|u|U|b)=).+$/;
const SENSITIVE_ATTACHED_USER_ARG_RE = /^(?:(-[uU])[^=\s].*:.*|(-b)[^=\s].*=.*)$/;
const SENSITIVE_HEADER_ARG_RE =
  /^((?:(?:proxy-)?authorization|(?:set-)?cookie|[a-z0-9_.-]*(?:api[_-]?key|token|secret|auth|password))\s*:\s*).+$/i;

export function formatRedactedCommandForLog(cmd, args = []) {
  const safeArgs = [];
  let redactNext = false;
  let headerNext = false;
  for (const raw of Array.isArray(args) ? args : []) {
    const arg = String(raw ?? '');
    if (redactNext) {
      safeArgs.push('[REDACTED]');
      redactNext = false;
      continue;
    }
    if (headerNext) {
      headerNext = false;
      safeArgs.push(
        SENSITIVE_HEADER_ARG_RE.test(arg) ? arg.replace(SENSITIVE_HEADER_ARG_RE, '$1[REDACTED]') : arg
      );
      continue;
    }
    if (SENSITIVE_ARG_FLAG_RE.test(arg)) {
      safeArgs.push(arg);
      redactNext = true;
      continue;
    }
    if (arg === '-H' || arg === '--header') {
      safeArgs.push(arg);
      headerNext = true;
      continue;
    }
    if (/^--header=/i.test(arg)) {
      const val = arg.slice(9);
      safeArgs.push(
        SENSITIVE_HEADER_ARG_RE.test(val)
          ? `--header=${val.replace(SENSITIVE_HEADER_ARG_RE, '$1[REDACTED]')}`
          : arg
      );
      continue;
    }
    if (arg.startsWith('-H') && arg.length > 2) {
      const val = arg.slice(2);
      safeArgs.push(
        SENSITIVE_HEADER_ARG_RE.test(val)
          ? `-H${val.replace(SENSITIVE_HEADER_ARG_RE, '$1[REDACTED]')}`
          : arg
      );
      continue;
    }
    if (SENSITIVE_ARG_KV_RE.test(arg)) {
      safeArgs.push(arg.replace(SENSITIVE_ARG_KV_RE, '$1[REDACTED]'));
      continue;
    }
    if (SENSITIVE_ATTACHED_USER_ARG_RE.test(arg)) {
      safeArgs.push(arg.replace(SENSITIVE_ATTACHED_USER_ARG_RE, (_, f1, f2) => `${f1 || f2}[REDACTED]`));
      continue;
    }
    safeArgs.push(arg);
  }
  return safeArgs.length > 0 ? `$ ${cmd} ${safeArgs.join(' ')}` : `$ ${cmd}`;
}

const INCOMPLETE_ANSI_TAIL_RE = /\x1b(?:\[[0-9;?]*[ -/]*|\][^\x07\x1b]*)?$/;

function stripIncompleteAnsiTail(str) {
  return str.replace(INCOMPLETE_ANSI_TAIL_RE, '');
}

function hasVisibleStreamText(str) {
  return sanitizeText(str).trim().length > 0;
}

/** Max chars retained per unterminated stream line (#270). */
export const MAX_STREAM_LINE_CHARS = 64 * 1024;
const STREAM_LINE_TRUNCATED_SUFFIX = ' … [line truncated]';

/**
 * Create a per-stream (`stdout` / `stderr`) chunk parser for streaming child process output.
 * Handles `\r` progress overwrites and split CRLF across chunks while ignoring empty/whitespace
 * or ANSI-clear-only `replace: true` overwrites so visible text is never erased.
 */
export function createStreamLineParser(onLine, parserOpts = {}) {
  const emit = typeof onLine === 'function' ? onLine : () => {};
  const maxLineChars =
    Number.isFinite(parserOpts?.maxLineChars) && parserOpts.maxLineChars > 0
      ? Math.floor(parserOpts.maxLineChars)
      : MAX_STREAM_LINE_CHARS;
  // Retained text per unterminated line is capped (#270): `pending` never grows past the cap, and a
  // line that overflowed is emitted with a marker so the cut is visible instead of silent.
  const marked = (st, text) => {
    if (!st.truncated) return text;
    // The cap counts raw chars, so the cut can land inside an ANSI sequence or a surrogate pair.
    let cut = stripIncompleteAnsiTail(text);
    const last = cut.charCodeAt(cut.length - 1);
    if (last >= 0xd800 && last <= 0xdbff) cut = cut.slice(0, -1);
    return cut + STREAM_LINE_TRUNCATED_SUFFIX;
  };
  const streamState = {
    stdout: { pending: '', hasLive: false, liveHasVisible: false, endedWithCr: false, liveText: '', truncated: false },
    stderr: { pending: '', hasLive: false, liveHasVisible: false, endedWithCr: false, liveText: '', truncated: false },
  };

  return function handleChunk(buf, isErr = false) {
    const text = Buffer.isBuffer(buf) ? buf.toString('utf8') : String(buf ?? '');
    if (!text) return;
    const stream = isErr ? 'stderr' : 'stdout';
    const st = streamState[stream];
    let i = 0;

    if (st.endedWithCr) {
      st.endedWithCr = false;
      if (text[0] === '\n') {
        i = 1;
        if (st.hasLive) {
          // The `\r` of this CRLF ended the previous chunk, so the line went out only as a live preview:
          // send it once more as final, or a consumer that keeps final lines only loses the whole line.
          emit(st.liveText, isErr, { replace: true, stream, final: true });
          st.hasLive = false;
          st.liveHasVisible = false;
        } else {
          emit('', isErr, { replace: false, stream, final: true });
        }
      }
    }

    for (; i < text.length; i++) {
      const ch = text[i];
      if (ch === '\n' || (ch === '\r' && text[i + 1] === '\n')) {
        if (ch === '\r') i++;
        const visible = hasVisibleStreamText(st.pending);
        if (st.hasLive) {
          if (visible || !st.liveHasVisible) {
            emit(marked(st, st.pending), isErr, { replace: true, stream, final: true });
          }
          st.hasLive = false;
          st.liveHasVisible = false;
        } else {
          emit(marked(st, st.pending), isErr, { replace: false, stream, final: true });
        }
        st.pending = '';
        st.truncated = false;
      } else if (ch === '\r') {
        if (st.pending.length > 0 && hasVisibleStreamText(st.pending)) {
          emit(marked(st, st.pending), isErr, { replace: st.hasLive, stream, final: false });
          st.hasLive = true;
          st.liveHasVisible = true;
          st.liveText = marked(st, st.pending);
        }
        st.pending = '';
        st.truncated = false;
        if (i === text.length - 1) {
          st.endedWithCr = true;
        }
      } else {
        if (st.pending.length < maxLineChars) st.pending += ch;
        else st.truncated = true;
      }
    }

    // Emit partial mid-line output immediately when it contains visible characters;
    // hold any incomplete trailing ANSI escape sequence until the next chunk so split
    // sequences like `\x1b[` + `2K\n` never appear as visible `[` or overwrite real text.
    if (st.pending.length > 0) {
      const preview = stripIncompleteAnsiTail(st.pending);
      const live = marked(st, preview);
      // A capped line that keeps growing would re-emit the same preview on every chunk.
      const unchangedCapped = st.truncated && st.hasLive && st.liveText === live;
      if (!unchangedCapped && preview.length > 0 && hasVisibleStreamText(preview)) {
        emit(live, isErr, { replace: st.hasLive, stream, final: false });
        st.hasLive = true;
        st.liveHasVisible = true;
        st.liveText = live;
      }
    }
  };
}
