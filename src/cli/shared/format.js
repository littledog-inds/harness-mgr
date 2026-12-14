import os from 'node:os';
import path from 'node:path';
import {
  sanitizeText,
  isColorEnabled,
  isStderrColorEnabled,
  formatOsc8Link,
  asciiVerbatim,
  sanitizeTextKeepVerbatim,
  isAsciiMode,
  setAsciiMode,
  setAsciiLiterals,
  installAsciiOutputFilter,
} from '../../ansi.js';
import { redactJsonSecretValues, redactPemBlocks } from '../../redaction.js';

/**
 * Explicit ASCII request (`--ascii`, `HM_ICONS=ascii`, or `hm config icons ascii`): swap `SYM` and
 * fold every remaining Unicode glyph on stdout/stderr to 7-bit ASCII (#331). The caller passes
 * `false` for machine-readable output (its data stays verbatim: folding `“` to `"` inside a
 * `JSON.stringify()` line would produce invalid JSON) and for the TUI, which manages its own
 * cell-accurate rendering.
 *
 * @param {boolean} enabled
 */
function enableAsciiTextMode(enabled) {
  if (!enabled) return;
  setAsciiMode(true);
  // Literal paths are user data: a folded `—` would name a directory that does not exist.
  const envDirs = [process.env.HM_CONFIG_DIR, process.env.HM_CACHE_DIR]
    .map((dir) => (typeof dir === 'string' ? dir.trim() : ''))
    .filter(Boolean);
  setAsciiLiterals([...envDirs, ...envDirs.map((dir) => path.resolve(dir)), os.homedir(), os.tmpdir(), process.cwd()]);
  installAsciiOutputFilter();
}

/**
 * Apply CLI stdout/stderr ASCII folding when explicitly requested and output is human-readable (#331).
 *
 * @param {boolean} explicitAscii
 * @param {{ flags: Set<string>, positional: string[], resolvedCmdName: string | null | undefined, isMetaHelpOrVersion: boolean, isMachineFormat: boolean, willLaunchTui: boolean }} opts
 */
export function applyCliAsciiTextMode(explicitAscii, opts) {
  const { flags, positional, resolvedCmdName, isMetaHelpOrVersion, isMachineFormat, willLaunchTui } = opts;
  const remoteSub = resolvedCmdName === 'remote' && !isMetaHelpOrVersion ? String(positional[0] ?? '').toLowerCase() : '';
  const isJsonlStreamCommand = remoteSub === 'watch';
  const isForegroundRemoteTui = remoteSub === 'spawn' && flags.has('--foreground');
  enableAsciiTextMode(
    explicitAscii &&
      !(flags.has('--json') || isMachineFormat || isJsonlStreamCommand || willLaunchTui || isForegroundRemoteTui)
  );
}

/**
 * True when the effective icon setting is an explicit `ascii`, with the precedence of `resolveIconMode`
 * (CLI override, then `HM_ICONS`, then saved config). It needs no font detection, so the help/version
 * fast path can honor `--ascii` without loading `src/fonts.js` (#269, #331).
 *
 * @param {string | null | undefined} cliIconOverride
 * @param {string | null | undefined} configIcons
 * @param {Record<string, string | undefined>} [env]
 * @returns {boolean}
 */
export function isExplicitAsciiRequest(cliIconOverride, configIcons, env = process.env) {
  const envRaw = String(env?.HM_ICONS || '').trim().toLowerCase();
  const envSetting = ['nerd', 'unicode', 'ascii', 'auto'].includes(envRaw) ? envRaw : null;
  return (cliIconOverride || envSetting || configIcons) === 'ascii';
}

/**
 * A streamed installer/updater line for printing under `--ascii`: the echoed command, the child
 * process output, and the paths in hm's own progress lines are data and stay verbatim (#331).
 * Lines the runner marks `stream: 'meta'` are hm chrome and stay foldable, except the command
 * echo (`isCommandEcho`), which the runner also sends as meta.
 *
 * @param {unknown} line
 * @param {{ stream?: string, isCommandEcho?: boolean } | null} [meta]
 * @returns {string}
 */
export function streamLineVerbatim(line, meta = null) {
  const text = String(line ?? '');
  return meta?.stream === 'meta' && !meta.isCommandEcho ? text : asciiVerbatim(text);
}

export function cleanSingleLine(val) {
  return sanitizeText(val).replace(/[\r\n\x80-\x9f]+/g, ' ').trim();
}

export function redactUrlForLog(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return '';
  try {
    const u = new URL(rawUrl);
    if (u.origin && u.origin !== 'null') {
      return `${u.origin}${u.pathname}`;
    }
    return `${u.protocol}//<redacted>`;
  } catch {
    return '<invalid-url>';
  }
}

export function redactUrlsInText(text) {
  if (typeof text !== 'string' || !text) return '';
  return text.replace(/https?:\/\/[^\s"<>]+/gi, (match) => redactUrlForLog(match.replace(/'+$/, '')));
}

export function linkUrl(url, label = url, stream = process.stdout) {
  if (!url) return '';
  const streamColorEnabled = stream === process.stderr ? isStderrColorEnabled() : isColorEnabled();
  return formatOsc8Link(label, url, { enabled: streamColorEnabled && Boolean(stream?.isTTY) });
}

export function formatAgeMs(ms) {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) return 'n/a';
  if (ms < 1000) return 'just now';
  if (ms < 60_000) return `${Math.round(ms / 1000)}s ago`;
  if (ms < 3_600_000) return `${Math.round(ms / 60_000)}m ago`;
  if (ms < 86_400_000) return `${Math.round(ms / 3_600_000)}h ago`;
  return `${Math.round(ms / 86_400_000)}d ago`;
}

export function sanitizeRegistryStatusForOutput(status) {
  if (!status || typeof status !== 'object') return status;
  return {
    ...status,
    registryUrl: status.registryUrl ? redactUrlForLog(status.registryUrl) : status.registryUrl,
  };
}

export function countHarnessUpdates(installed, compareSemver) {
  const outdated = installed.filter(
    (h) => !h.ignored && !h.pinnedVersion && h.updateStatus === 'outdated' && Boolean(h.updateAction?.cmd)
  );
  const manualOutdated = installed.filter(
    (h) => !h.ignored && !h.pinnedVersion && h.updateStatus === 'outdated' && !h.updateAction?.cmd
  );
  const skippedOutdated = installed.filter((h) => {
    if (!h.ignored && !h.pinnedVersion) return false;
    if (h.updateStatus === 'outdated') return true;
    if (h.pinnedVersion && h.installedVersion && h.latestVersion) {
      const cmp = compareSemver(h.installedVersion, h.latestVersion);
      return cmp !== null && cmp < 0;
    }
    return false;
  });
  return { outdated, manualOutdated, skippedOutdated };
}

export const CTRL_CHAR_RE = /[\x00-\x1f\x7f-\x9f]/;
const AUTH_SCHEME_SECRET_RE = /\b(Bearer|Basic|Token)[ \t]+[A-Za-z0-9._~+/=-]{6,}/gi;
const AUTH_HEADER_SECRET_RE =
  /(\b(?:Proxy-)?Authorization[ \t]*:[ \t]*)(?![ \t]*(?:Bearer|Basic|Token)[ \t]+\[REDACTED\])[^\r\n]{4,}/gi;
const COOKIE_HEADER_SECRET_RE = /(\b(?:Set-)?Cookie[ \t]*:[ \t]*)[^\r\n]+/gi;
const SECRET_KEY_CORE =
  '(?:api[_-]?keys?|access[_-]?tokens?|refresh[_-]?tokens?|auth[_-]?tokens?|id[_-]?tokens?|session[_-]?tokens?|security[_-]?tokens?|secret[_-]?access[_-]?keys?|access[_-]?keys?(?:[_-]?id)?|secret[_-]?keys?|client[_-]?secrets?|private[_-]?keys?|signing[_-]?keys?|signing[_-]?secrets?|webhook[_-]?secrets?|passwords?|passwd|pwd|tokens?|secrets?|credentials?|authorization|auth|set[_-]?cookie|cookies?)';
export const SECRET_OBJECT_KEY_RE = new RegExp(`^(?:[A-Za-z0-9_.-]{0,48}[_.-])?${SECRET_KEY_CORE}$`, 'i');
const KV_SECRET_RE = new RegExp(
  `((?:^|[\\s,;({\\[:'"])(?:[A-Za-z0-9_.-]{0,48}[_.-])?${SECRET_KEY_CORE}[ \\t]*[:=][ \\t]*)(?:"(?:\\\\.|[^"\\\\])*"|'(?:\\\\.|[^'\\\\])*'|[^\\s"',;}{)\\]\\r\\n]+)`,
  'gi'
);
const TOKEN_PREFIX_SECRET_RE =
  /\b(?:sk-(?:ant-|proj-|svcacct-|or-v1-)?[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{20,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{20,}|xai-[A-Za-z0-9_-]{12,}|npm_[A-Za-z0-9]{20,}|glpat-[A-Za-z0-9_-]{16,}|xox[baprs]-[0-9A-Za-z-]{10,})\b/g;

function stripTerminalEscapesPreserveNewlines(str) {
  return String(str ?? '')
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '')
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '')
    .replace(/\x1b[@-Z\\-_]/g, '')
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/g, '');
}

function redactSecretsRaw(raw) {
  const stripped = stripTerminalEscapesPreserveNewlines(raw);
  const afterPemAndUrl = redactUrlsInText(redactPemBlocks(stripped));
  return redactJsonSecretValues(afterPemAndUrl, { strictMultilineQuoted: true })
    .replace(AUTH_SCHEME_SECRET_RE, '$1 [REDACTED]')
    .replace(AUTH_HEADER_SECRET_RE, '$1[REDACTED]')
    .replace(COOKIE_HEADER_SECRET_RE, '$1[REDACTED]')
    .replace(KV_SECRET_RE, '$1[REDACTED]')
    .replace(TOKEN_PREFIX_SECRET_RE, '[REDACTED]');
}

/**
 * Sanitize and redact multiline diagnostic text (e.g. stack traces) while preserving line breaks.
 * Strips terminal escapes and applies multiline-aware PEM & secret scrubbing BEFORE splitting lines.
 *
 * @param {unknown} val
 * @returns {string}
 */
export function redactMultilineText(val) {
  const raw = String(val ?? '');
  if (!raw) return '';
  const redacted = redactSecretsRaw(raw);
  return redacted
    .split(/\r?\n/)
    .map((line) => sanitizeText(line).replace(/[\x80-\x9f]+/g, ''))
    .join('\n');
}

/**
 * Sanitize and redact untrusted error text into a safe single line free of
 * terminal escapes, control characters, URL credentials/query params, and common secrets.
 *
 * @param {unknown} val
 * @returns {string}
 */
export function sanitizeCliErrorText(val) {
  const raw = String(val ?? '');
  if (!raw) return '';
  const redacted = redactSecretsRaw(raw);
  // Redaction removes terminal escapes, and with them the `asciiVerbatim()` markers on a path.
  // When nothing was redacted, clean the original text and keep its markers instead (#331).
  if (isAsciiMode() && redacted === stripTerminalEscapesPreserveNewlines(raw)) {
    return sanitizeTextKeepVerbatim(raw)
      .replace(/[\r\n\x80-\x9f]+/g, ' ')
      .trim();
  }
  return cleanSingleLine(redacted);
}
