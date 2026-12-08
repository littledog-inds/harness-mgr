import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { stripAnsi } from '../ansi.js';
import { IS_WIN } from '../platform.js';
import {
  buildSafeCmdBatchArgs,
  resolveWindowsCmdExe,
  resolveWindowsCommand,
  resolveWindowsNpmNodeShim,
  resolveWindowsPowerShellExe,
} from '../updater.js';

export const TROUBLESHOOT_AGENT_DEFS = Object.freeze([
  { id: 'claude', defaultName: 'Claude Code', defaultCmd: 'claude', promptMode: 'positional' },
  { id: 'codex', defaultName: 'OpenAI Codex CLI', defaultCmd: 'codex', promptMode: 'positional' },
  { id: 'opencode', defaultName: 'OpenCode', defaultCmd: 'opencode', promptMode: 'interactive' },
  { id: 'agy', defaultName: 'Antigravity CLI', defaultCmd: 'agy', promptMode: 'interactive' },
  { id: 'hermes', defaultName: 'Hermes Agent', defaultCmd: 'hermes', promptMode: 'interactive' },
  { id: 'gemini', defaultName: 'Gemini CLI', defaultCmd: 'gemini', promptMode: 'interactive' },
  { id: 'aider', defaultName: 'Aider', defaultCmd: 'aider', promptMode: 'interactive' },
  { id: 'pi', defaultName: 'Pi Coding Agent', defaultCmd: 'pi', promptMode: 'interactive' },
]);

const TROUBLESHOOT_AGENT_MAP = new Map(TROUBLESHOOT_AGENT_DEFS.map((d, idx) => [d.id, { ...d, rank: idx }]));

const ANSI_EXTRA_CSI_RE = /\x1b\[[0-?]*[ -/]*[@-~]/g;
const ANSI_EXTRA_OSC_RE = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;
const ANSI_EXTRA_ESC_RE = /\x1b[@-Z\\-_]/g;
const C0_CONTROL_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g;

const URL_CANDIDATE_RE = /[a-z][a-z0-9+.-]{1,23}:\/\/[^\s"<>]+/gi;
const SAFE_DIAGNOSTIC_QUERY_KEY_RE =
  /^(?:v|ver|version|tag|ref|branch|page|per_page|limit|offset|sort|order|q|query|search|format|lang|locale|arch|os|platform|channel|edition|type|kind|tab|view|mode|theme)$/i;
const SECRET_VALUE_RE =
  /^(?:sk-(?:ant-|proj-|svcacct-|or-v1-)?[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{20,}|AIza[A-Za-z0-9_-]{20,}|xai-[A-Za-z0-9_-]{12,}|npm_[A-Za-z0-9]{20,}|glpat-[A-Za-z0-9_-]{16,}|xox[baprs]-[A-Za-z0-9-]{12,}|AKIA[0-9A-Z]{16})$/;

// Linear-time token & header scrubbers (no nested quantifiers)
const SECRET_TOKEN_RE =
  /\b(?:sk-(?:ant-|proj-|svcacct-|or-v1-)?[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{20,}|AIza[A-Za-z0-9_-]{20,}|xai-[A-Za-z0-9_-]{12,}|npm_[A-Za-z0-9]{20,}|glpat-[A-Za-z0-9_-]{16,}|xox[baprs]-[A-Za-z0-9-]{12,}|AKIA[0-9A-Z]{16})\b/g;
const AUTH_BEARER_RE = /(\bBearer[ \t]+)[A-Za-z0-9._~+/=-]{8,}/gi;
const AUTH_BASIC_RE = /(\bBasic[ \t]+)[A-Za-z0-9+/=]{8,}/gi;
const AUTH_HEADER_RE =
  /(\b(?:Proxy-)?Authorization[ \t]*:[ \t]*)(?![ \t]*(?:Bearer|Basic)[ \t]+\[REDACTED\])[^\r\n]{4,}/gi;
const COOKIE_HEADER_RE = /(\b(?:Set-)?Cookie[ \t]*:[ \t]*)[^\r\n]+/gi;
const CLI_FLAG_SECRET_RE =
  /((?:^|[\s"'([])--?(?:api[-_]?key|access[-_]?token|refresh[-_]?token|auth[-_]?token|id[-_]?token|session[-_]?token|security[-_]?token|secret[-_]?key|client[-_]?secret|private[-_]?key|token|secret|password|passwd|pwd|bearer|auth|credential|proxy-user|cookie)\b(?:[ \t]*\\[ \t]*\n[ \t]*|[ \t]+|=))(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|(?!--)[^\s"';}{)\]]+)/gi;
const CURL_USER_CRED_RE =
  /((?:^|[\s"'([])(?:--user|--proxy-user|--cookie|-[uUb])(?:[ \t]*\\[ \t]*\n[ \t]*|[ \t]+|=))(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|(?!--)[^\s"';}{)\]]+)/gi;
const CURL_ATTACHED_USER_RE =
  /((?:^|[\s"'([])(?:-[uU](?![ \t=-])[^\s"';}{)\]]*:[^\s"';}{)\]]+|-b(?![ \t=-])[^\s"';}{)\]]*=[^\s"';}{)\]]+))/g;
const SERIALIZED_FLAG_ARG_RE =
  /(["']--?(?:api[-_]?key|access[-_]?token|refresh[-_]?token|auth[-_]?token|id[-_]?token|session[-_]?token|security[-_]?token|secret[-_]?key|client[-_]?secret|private[-_]?key|token|secret|password|passwd|pwd|bearer|auth|credential|proxy-user|cookie|user|u|U|b)["']\s*,\s*)(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')/gi;
const PEM_BEGIN_RE = /-----BEGIN [A-Z0-9 ]{0,48}PRIVATE KEY(?: BLOCK)?-----/;
const PEM_END_RE = /-----END [A-Z0-9 ]{0,48}PRIVATE KEY(?: BLOCK)?-----/;
const YAML_SECRET_KEY_LINE_RE =
  /^([ \t]*(?:-[ \t]+)?["']?[A-Za-z0-9_.-]{0,48}(?:api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|id[_-]?token|session[_-]?token|security[_-]?token|secret[_-]?access[_-]?key|access[_-]?key(?:[_-]?id)?|secret[_-]?key|client[_-]?secret|private[_-]?key|signing[_-]?key|signing[_-]?secret|webhook[_-]?secret|password|passwd|pwd|token|secret|credential|authorization|_?auth|set[_-]?cookie|cookie)["']?[ \t]*:)(.*)$/i;
const JSON_SECRET_KEY_COLON_RE =
  /(["'](?:[A-Za-z0-9_.-]{0,48}(?:api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|id[_-]?token|session[_-]?token|security[_-]?token|secret[_-]?access[_-]?key|access[_-]?key(?:[_-]?id)?|secret[_-]?key|client[_-]?secret|private[_-]?key|signing[_-]?key|signing[_-]?secret|webhook[_-]?secret|password|passwd|pwd|token|secret|credential|authorization|_?auth|set[_-]?cookie|cookie))["']\s*:\s*)/gi;
const ENV_LINE_SECRET_ASSIGN_RE =
  /^([ \t]*(?:export[ \t]+|set[ \t]+)?[A-Za-z0-9_.-]{0,48}(?:API[_-]?KEY|ACCESS[_-]?TOKEN|REFRESH[_-]?TOKEN|AUTH[_-]?TOKEN|_?AUTH|ID[_-]?TOKEN|SESSION[_-]?TOKEN|SECURITY[_-]?TOKEN|SECRET[_-]?ACCESS[_-]?KEY|ACCESS[_-]?KEY(?:[_-]?ID)?|SECRET[_-]?KEY|CLIENT[_-]?SECRET|PRIVATE[_-]?KEY|SIGNING[_-]?KEY|SIGNING[_-]?SECRET|WEBHOOK[_-]?SECRET|PASSWORD|PASSWD|PWD|TOKEN|SECRET|CREDENTIAL)[ \t]*=[ \t]*)(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\r\n]+)/gim;
const INLINE_SECRET_ASSIGN_RE =
  /((?:^|[\s,;({[:'"])[A-Za-z0-9_.-]{0,48}(?:API[_-]?KEY|ACCESS[_-]?TOKEN|REFRESH[_-]?TOKEN|AUTH[_-]?TOKEN|_?AUTH|ID[_-]?TOKEN|SESSION[_-]?TOKEN|SECURITY[_-]?TOKEN|SECRET[_-]?ACCESS[_-]?KEY|ACCESS[_-]?KEY(?:[_-]?ID)?|SECRET[_-]?KEY|CLIENT[_-]?SECRET|PRIVATE[_-]?KEY|SIGNING[_-]?KEY|SIGNING[_-]?SECRET|WEBHOOK[_-]?SECRET|PASSWORD|PASSWD|PWD|TOKEN|SECRET|CREDENTIAL)[ \t]*[=:][ \t]*)(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s"',;}{)\]]+)/gi;
const QUERY_SECRET_ASSIGN_RE =
  /([?&][A-Za-z0-9_.-]{0,48}(?:API[_-]?KEY|ACCESS[_-]?TOKEN|REFRESH[_-]?TOKEN|AUTH[_-]?TOKEN|_?AUTH|ID[_-]?TOKEN|SESSION[_-]?TOKEN|SECURITY[_-]?TOKEN|SECRET[_-]?ACCESS[_-]?KEY|ACCESS[_-]?KEY(?:[_-]?ID)?|SECRET[_-]?KEY|CLIENT[_-]?SECRET|PRIVATE[_-]?KEY|SIGNING[_-]?KEY|SIGNING[_-]?SECRET|WEBHOOK[_-]?SECRET|PASSWORD|PASSWD|PWD|TOKEN|SECRET|CREDENTIAL)[ \t]*=[ \t]*)(?:[^\s"',;}{)\]#&]+)/gi;
const CAPABILITY_URL_HOST_RE =
  /(?:^|\.)(?:hooks\.slack\.com|discord(?:app)?\.com|webhook\.office\.com|logic\.azure\.com|api\.telegram\.org)$/i;
const CAPABILITY_URL_PATH_RE =
  /^(\/(?:services|workflows|triggers|api(?:\/v\d+)?\/webhooks|webhooks?|hooks?|webhookb2|bot\d+)(?:\/|$)).+$/i;
const MAX_REDACT_INPUT_CHARS = 256 * 1024;
const WIN_DRIVE_PREFIX_RE = /^[A-Za-z]:[\\/]/;
const UNSAFE_PATH_CTRL_RE = /[\0\r\n]/;

function escapeRegExp(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function stripTrailingProsePunctuation(rawMatch) {
  let end = rawMatch.length;
  let openParen = 0;
  let closeParen = 0;
  let openBrack = 0;
  let closeBrack = 0;
  let openBrace = 0;
  let closeBrace = 0;
  for (let i = 0; i < rawMatch.length; i++) {
    const ch = rawMatch[i];
    if (ch === '(') openParen++;
    else if (ch === ')') closeParen++;
    else if (ch === '[') openBrack++;
    else if (ch === ']') closeBrack++;
    else if (ch === '{') openBrace++;
    else if (ch === '}') closeBrace++;
  }
  while (end > 0) {
    const last = rawMatch[end - 1];
    if (last === '.' || last === ',' || last === ';' || last === ':' || last === '!' || last === '?' || last === "'") {
      end--;
      continue;
    }
    if (last === ')' && closeParen > openParen) {
      closeParen--;
      end--;
      continue;
    }
    if (last === ']' && closeBrack > openBrack) {
      closeBrack--;
      end--;
      continue;
    }
    if (last === '}' && closeBrace > openBrace) {
      closeBrace--;
      end--;
      continue;
    }
    break;
  }
  return { trimmed: rawMatch.slice(0, end), suffix: rawMatch.slice(end) };
}

function redactPemBlocks(text) {
  if (!text.includes('PRIVATE KEY')) return text;
  const lines = text.split('\n');
  const out = [];
  let inPem = false;
  for (const line of lines) {
    if (inPem) {
      if (PEM_END_RE.test(line)) {
        inPem = false;
      }
      continue;
    }
    if (PEM_BEGIN_RE.test(line)) {
      out.push('[REDACTED PRIVATE KEY]');
      if (!PEM_END_RE.test(line)) {
        inPem = true;
      }
      continue;
    }
    // Fail closed if truncation (256 KiB cap or rolling modal buffer) cut off the BEGIN marker:
    // drop the retained prefix through the unmatched END marker.
    if (PEM_END_RE.test(line)) {
      out.length = 0;
      out.push('[REDACTED PRIVATE KEY]');
      continue;
    }
    out.push(line);
  }
  return out.join('\n');
}

function redactJsonSecretValues(text) {
  if (!text.includes(':')) return text;
  JSON_SECRET_KEY_COLON_RE.lastIndex = 0;
  let out = '';
  let cursor = 0;
  let match;
  while ((match = JSON_SECRET_KEY_COLON_RE.exec(text)) !== null) {
    if (match.index < cursor) continue;
    const prefixEnd = match.index + match[0].length;
    if (prefixEnd >= text.length) {
      out += text.slice(cursor);
      cursor = text.length;
      break;
    }
    const ch = text[prefixEnd];
    let valEnd = prefixEnd;
    let replacement = '"[REDACTED]"';
    if (ch === '"' || ch === "'") {
      // Scan quoted string through closing quote, or fail-closed through end-of-line/input if incomplete/unclosed
      valEnd = prefixEnd + 1;
      while (valEnd < text.length) {
        if (text[valEnd] === '\n') break;
        if (text[valEnd] === '\\' && valEnd + 1 < text.length) {
          valEnd += 2;
          continue;
        }
        if (text[valEnd] === ch) {
          valEnd++;
          break;
        }
        valEnd++;
      }
      replacement = `${ch}[REDACTED]${ch}`;
    } else if (ch === '[' || ch === '{') {
      // Scan balanced container (array/object) or fail-closed through end-of-input if incomplete
      const openCh = ch;
      const closeCh = ch === '[' ? ']' : '}';
      let depth = 0;
      let inStr = null;
      valEnd = prefixEnd;
      while (valEnd < text.length) {
        const cur = text[valEnd];
        if (inStr) {
          if (cur === '\\' && valEnd + 1 < text.length) {
            valEnd += 2;
            continue;
          }
          if (cur === inStr) inStr = null;
        } else if (cur === '"' || cur === "'") {
          inStr = cur;
        } else if (cur === openCh) {
          depth++;
        } else if (cur === closeCh) {
          depth--;
          if (depth === 0) {
            valEnd++;
            break;
          }
        }
        valEnd++;
      }
      replacement = ch === '[' ? '["[REDACTED]"]' : '{"redacted":"[REDACTED]"}';
    } else if (/[-0-9tfn]/i.test(ch)) {
      while (valEnd < text.length && !/[\s,}\]]/.test(text[valEnd])) {
        valEnd++;
      }
      replacement = '"[REDACTED]"';
    } else {
      continue;
    }

    out += text.slice(cursor, prefixEnd) + replacement;
    cursor = valEnd;
    JSON_SECRET_KEY_COLON_RE.lastIndex = cursor;
  }
  if (cursor < text.length) out += text.slice(cursor);
  return out;
}

function redactYamlSecretBlocks(text, { dropLeadingIndented = false } = {}) {
  if (!dropLeadingIndented && !text.includes(':')) return text;
  const lines = text.split('\n');
  const out = [];
  let blockIndent = -1;
  let droppingHead = Boolean(dropLeadingIndented);
  for (const line of lines) {
    if (droppingHead) {
      if (line === '[... earlier output truncated ...]') {
        out.push(line);
        continue;
      }
      if (/^[ \t]*$/.test(line) || /^[ \t]+\S/.test(line)) {
        // Drop unclassifiable leading indented continuation lines after head truncation
        continue;
      }
      droppingHead = false;
    }
    if (blockIndent !== -1) {
      if (/^[ \t]*$/.test(line)) continue;
      const curIndent = line.match(/^[ \t]*/)[0].length;
      if (curIndent > blockIndent) continue;
      blockIndent = -1;
    }
    const trimmedStart = line.trimStart();
    if (trimmedStart.startsWith('{') || trimmedStart.startsWith('[')) {
      out.push(line);
      continue;
    }
    const m = line.match(YAML_SECRET_KEY_LINE_RE);
    if (m) {
      const rest = m[2];
      if (rest.startsWith('//')) {
        out.push(line);
        continue;
      }
      const restTrimmed = rest.trim();
      // Preserve Authorization: Bearer/Basic scheme handling in dedicated header matchers
      if (/\bauthorization[ \t]*:$/i.test(m[1].trim()) && /^(?:Bearer|Basic)[ \t]+/i.test(restTrimmed)) {
        out.push(line);
        continue;
      }
      blockIndent = line.match(/^[ \t]*/)[0].length;
      out.push(`${m[1]} [REDACTED]`);
      continue;
    }
    out.push(line);
  }
  return out.join('\n');
}

const MULTI_URL_DELIM_RE = /([,;|])(?=[a-z][a-z0-9+.-]{1,23}:\/\/)/gi;
const SECOND_SCHEME_RE = /[a-z][a-z0-9+.-]{1,23}:\/\//i;

function redactUrlMatch(rawMatch) {
  const { trimmed, suffix } = stripTrailingProsePunctuation(rawMatch);
  if (!trimmed) return rawMatch;

  // Handle delimiter-separated URL lists (e.g. `https://a.test,https://u:pw@b.test`) individually
  const firstSchemeSep = trimmed.indexOf('://');
  if (firstSchemeSep !== -1 && SECOND_SCHEME_RE.test(trimmed.slice(firstSchemeSep + 3))) {
    const parts = trimmed.split(MULTI_URL_DELIM_RE);
    if (parts.length > 1) {
      let out = '';
      for (let i = 0; i < parts.length; i++) {
        out += i % 2 === 0 ? redactUrlMatch(parts[i]) : parts[i];
      }
      return out + suffix;
    }
    // Ambiguous concatenated multi-URL token without clean delimiter: fail closed
    return '[REDACTED_URL]' + suffix;
  }

  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    // Fail closed if URL cannot be parsed: replace the entire unparseable URL so unescaped '@'
    // passwords or malformed webhook capability paths can never leak.
    return '[REDACTED_URL]' + suffix;
  }

  let changed = false;
  const hasUserinfo = Boolean(parsed.username || parsed.password);
  if (hasUserinfo) {
    changed = true;
  }

  const rebuiltParams = [];
  for (const [k, v] of parsed.searchParams.entries()) {
    const isSafeKey = SAFE_DIAGNOSTIC_QUERY_KEY_RE.test(k);
    if (isSafeKey && !SECRET_VALUE_RE.test(v)) {
      rebuiltParams.push(`${encodeURIComponent(k)}=${encodeURIComponent(v)}`);
    } else if (!v || !/^[A-Za-z0-9_.-]{1,32}$/.test(k) || SECRET_VALUE_RE.test(k)) {
      // Bare opaque query token (e.g. `?opaqueSecret`) or secret-like key: drop the token completely
      changed = true;
      rebuiltParams.push('[REDACTED]');
    } else {
      changed = true;
      rebuiltParams.push(`${encodeURIComponent(k)}=[REDACTED]`);
    }
  }

  let pathnameOut = parsed.pathname;
  let pathRedacted = false;
  if (CAPABILITY_URL_HOST_RE.test(parsed.hostname) && pathnameOut.length > 1) {
    if (parsed.hostname.toLowerCase() === 'api.telegram.org' && /^\/(?:file\/)?bot[^/]+/i.test(pathnameOut)) {
      pathnameOut = pathnameOut.replace(/^(\/(?:file\/)?)bot[^/]+/i, '$1bot[REDACTED]');
      changed = true;
      pathRedacted = true;
    } else if (CAPABILITY_URL_PATH_RE.test(pathnameOut)) {
      pathnameOut = pathnameOut.replace(CAPABILITY_URL_PATH_RE, '$1[REDACTED]');
      changed = true;
      pathRedacted = true;
    }
  }
  if (!pathRedacted && /\/(?:webhooks?|incoming-webhooks?)\/[^/\s]{8,}/i.test(pathnameOut)) {
    pathnameOut = pathnameOut.replace(/(\/(?:webhooks?|incoming-webhooks?)\/).+$/i, '$1[REDACTED]');
    changed = true;
  }

  let hashOut = parsed.hash || '';
  if (hashOut && hashOut.length > 1) {
    // Strip all URL fragments by default so capability/decryption keys in `#...` cannot leak
    changed = true;
    hashOut = '#[REDACTED]';
  }

  if (!changed) return rawMatch;

  const authPrefix = hasUserinfo ? '[REDACTED]@' : '';
  const queryOut = rebuiltParams.length > 0 ? `?${rebuiltParams.join('&')}` : '';
  return `${parsed.protocol}//${authPrefix}${parsed.host}${pathnameOut}${queryOut}${hashOut}${suffix}`;
}

/**
 * Strip ANSI escape sequences / control characters and redact secrets, URL credentials/query tokens,
 * and home directory prefixes so output can safely be copied or handed to an AI coding agent.
 *
 * @param {unknown} text
 * @param {string | { homeDir?: string, truncatedHead?: boolean }} [homeDirOrOpts]
 * @returns {string}
 */
export function redactSensitiveOutput(text, homeDirOrOpts = {}) {
  if (text === null || text === undefined) return '';
  const homeDir =
    typeof homeDirOrOpts === 'string'
      ? homeDirOrOpts
      : typeof homeDirOrOpts?.homeDir === 'string'
        ? homeDirOrOpts.homeDir
        : undefined;

  const truncatedHead = Boolean(typeof homeDirOrOpts === 'object' && homeDirOrOpts?.truncatedHead);
  let rawText = String(text);
  let wasHeadTruncated = truncatedHead;
  if (rawText.length > MAX_REDACT_INPUT_CHARS) {
    wasHeadTruncated = true;
    // Discard any partial first line at the truncation boundary so split credentials cannot survive without their key/header prefix
    const tail = rawText.slice(-MAX_REDACT_INPUT_CHARS);
    const firstNl = tail.indexOf('\n');
    rawText =
      firstNl !== -1
        ? '[... earlier output truncated ...]\n' + tail.slice(firstNl + 1)
        : '[... oversized single-line output truncated ...]';
  }

  let out = stripAnsi(rawText)
    .replace(ANSI_EXTRA_OSC_RE, '')
    .replace(ANSI_EXTRA_CSI_RE, '')
    .replace(ANSI_EXTRA_ESC_RE, '')
    .replace(/\r\n?/g, '\n')
    .replace(C0_CONTROL_RE, '');

  const homes = new Set();
  for (const candidate of [homeDir, os.homedir(), process.env.USERPROFILE, process.env.HOME]) {
    if (typeof candidate === 'string' && candidate.trim().length > 1) {
      const clean = candidate.trim().replace(/[\\/]+$/, '');
      if (clean.length > 1) {
        homes.add(clean);
        homes.add(clean.replace(/\\/g, '/'));
        homes.add(clean.replace(/\//g, '\\'));
      }
    }
  }

  const sortedHomes = [...homes].sort((a, b) => b.length - a.length);
  for (const h of sortedHomes) {
    const flags = IS_WIN || WIN_DRIVE_PREFIX_RE.test(h) ? 'gi' : 'g';
    const re = new RegExp(escapeRegExp(h) + '(?=[\\\\/\\s"\'`)|,;:]|$)', flags);
    out = out.replace(re, '~');
  }

  out = redactPemBlocks(out);
  // Redact JSON sensitive fields (strings, scalars, arrays, objects, and incomplete values) BEFORE YAML pass
  out = redactJsonSecretValues(out);
  out = redactYamlSecretBlocks(out, { dropLeadingIndented: wasHeadTruncated });
  out = out.replace(URL_CANDIDATE_RE, redactUrlMatch);
  out = out
    .replace(SECRET_TOKEN_RE, '[REDACTED]')
    .replace(AUTH_BEARER_RE, '$1[REDACTED]')
    .replace(AUTH_BASIC_RE, '$1[REDACTED]')
    .replace(AUTH_HEADER_RE, '$1[REDACTED]')
    .replace(COOKIE_HEADER_RE, '$1[REDACTED]')
    .replace(ENV_LINE_SECRET_ASSIGN_RE, '$1[REDACTED]')
    .replace(SERIALIZED_FLAG_ARG_RE, '$1"[REDACTED]"')
    .replace(CURL_USER_CRED_RE, '$1[REDACTED]')
    .replace(CURL_ATTACHED_USER_RE, (m) => {
      const flagIdx = m.search(/-[uUb]/);
      return flagIdx >= 0 ? `${m.slice(0, flagIdx + 2)}[REDACTED]` : '[REDACTED]';
    })
    .replace(CLI_FLAG_SECRET_RE, '$1[REDACTED]')
    .replace(INLINE_SECRET_ASSIGN_RE, '$1[REDACTED]')
    .replace(QUERY_SECRET_ASSIGN_RE, '$1[REDACTED]');

  return out;
}

function formatBundleStatus({ ok, cancelled, exitCode, signal = null }) {
  if (cancelled) return 'cancelled';
  if (signal) return `failed (signal ${signal})`;
  if (ok === true) {
    return Number.isInteger(exitCode) ? `succeeded (exit code ${exitCode})` : 'succeeded';
  }
  if (ok === false) {
    return Number.isInteger(exitCode) ? `failed (exit code ${exitCode})` : 'failed';
  }
  if (Number.isInteger(exitCode)) {
    return exitCode === 0 ? 'succeeded (exit code 0)' : `failed (exit code ${exitCode})`;
  }
  return 'error / diagnostic';
}

function chooseSafeMarkdownFence(text) {
  let longest = 0;
  let cur = 0;
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '`') {
      cur++;
      if (cur > longest) longest = cur;
    } else {
      cur = 0;
    }
  }
  return '`'.repeat(Math.max(3, longest + 1));
}

function normalizeRedactedLines(lines, homeDir, truncatedHead = false) {
  const rawJoined = Array.isArray(lines)
    ? lines.map((entry) => String(entry ?? '')).join('\n')
    : typeof lines === 'string'
      ? lines
      : '';
  if (!rawJoined) return [];
  const flat = redactSensitiveOutput(rawJoined, { homeDir, truncatedHead }).split('\n');
  while (flat.length > 0 && flat[flat.length - 1] === '') {
    flat.pop();
  }
  return flat;
}

/**
 * Produce a clean, structured, redacted Markdown troubleshooting bundle ready to copy
 * into the clipboard or hand off to an installed AI coding agent.
 */
export function buildTroubleshootingBundle({
  title = 'Harness Manager Output',
  commandLabel = null,
  ok = undefined,
  cancelled = false,
  exitCode = null,
  signal = null,
  truncatedHead = false,
  lines = [],
  appVersion = 'unknown',
  platform = process.platform,
  arch = process.arch,
  nodeVersion = process.version,
  homeDir = undefined,
  maxLines = 150,
} = {}) {
  const safeMaxLines = Math.max(1, Math.min(500, Math.floor(Number(maxLines) || 150)));
  const cleanTitle = redactSensitiveOutput(title || 'Harness Manager Output', { homeDir })
    .replace(/\n+/g, ' ')
    .trim();
  const cleanCmd = commandLabel
    ? redactSensitiveOutput(commandLabel, { homeDir }).replace(/\n+/g, ' ').trim()
    : '';
  const statusStr = formatBundleStatus({ ok, cancelled, exitCode, signal });

  const allLines = normalizeRedactedLines(lines, homeDir, truncatedHead);
  const trimmed = allLines.length > safeMaxLines ? allLines.slice(-safeMaxLines) : allLines;
  const outputBody = trimmed.length > 0 ? trimmed.join('\n') : '(no output captured)';
  const fence = chooseSafeMarkdownFence(outputBody);
  const outputHeading =
    allLines.length > safeMaxLines
      ? `### Output (last ${trimmed.length} of ${allLines.length} lines)`
      : `### Output (${trimmed.length} ${trimmed.length === 1 ? 'line' : 'lines'})`;

  const out = [
    'Help troubleshoot this Harness Manager (hm) issue:',
    '',
    `- **Title:** ${cleanTitle}`,
  ];
  if (cleanCmd) {
    out.push(`- **Command:** \`${cleanCmd.replace(/`/g, "'")}\``);
  }
  out.push(
    `- **Status:** ${statusStr}`,
    `- **Environment:** hm v${appVersion || 'unknown'} | ${platform} (${arch}) | Node ${nodeVersion}`,
    '',
    outputHeading,
    `${fence}text`,
    outputBody,
    fence,
    '',
    'Please diagnose the root cause and suggest the safest fix.'
  );
  return out.join('\n');
}

function sanitizeShortPrompt(prompt, maxLen = 220) {
  if (typeof prompt !== 'string') return '';
  const singleLine = prompt.replace(/[\0\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (!singleLine) return '';
  if (singleLine.length <= maxLen) return singleLine;
  return singleLine.slice(0, Math.max(1, maxLen - 1)).trimEnd() + '…';
}

/**
 * Return the platform-appropriate paste shortcut label (`Cmd+V` on macOS, `Ctrl+V` elsewhere).
 */
export function getPasteShortcutLabel(platform = process.platform) {
  return platform === 'darwin' ? 'Cmd+V' : 'Ctrl+V';
}

/**
 * Build a fixed, single-line initial prompt with trusted status metadata only.
 * Never embeds untrusted command output or remote text into the auto-submitted CLI argument,
 * leaving diagnostic content for the user to review and paste separately.
 */
export function buildShortTroubleshootPrompt({
  ok = undefined,
  cancelled = false,
  exitCode = null,
  signal = null,
  clipboardCopied = true,
  platform = process.platform,
} = {}) {
  const statusStr = formatBundleStatus({ ok, cancelled, exitCode, signal });
  const pasteKey = getPasteShortcutLabel(platform);
  const pasteAction =
    platform === 'darwin' || platform === 'win32' ? pasteKey : `${pasteKey} (or Ctrl+Shift+V)`;
  const tail = clipboardCopied
    ? `The redacted bundle is in my clipboard — ask me to review and press ${pasteAction} to paste it before diagnosing.`
    : 'Ask me to paste the redacted diagnostic details next.';
  const raw = `Help troubleshoot a Harness Manager (hm) issue (status: ${statusStr}). ${tail}`;
  return sanitizeShortPrompt(raw, 220);
}

function canonicalWinPath(targetPath, fsOps) {
  if (typeof targetPath !== 'string' || !targetPath.trim()) return null;
  const resolved = path.win32.resolve(targetPath.trim());
  try {
    if (typeof fsOps?.realpathSync === 'function') {
      return fsOps.realpathSync(resolved).replace(/[\\/]+$/, '').toLowerCase();
    }
  } catch {}
  return resolved.replace(/[\\/]+$/, '').toLowerCase();
}

function resolveApprovedWinTarget(filePath, fsOps) {
  const resolved = path.win32.resolve(filePath);
  try {
    if (typeof fsOps?.realpathSync === 'function') {
      return fsOps.realpathSync(resolved);
    }
  } catch {}
  return resolved;
}

function isWinParentExcluded(parentNorm, excluded, homeNorm) {
  if (!parentNorm) return false;
  for (const cwdDir of excluded) {
    const isDriveRoot = /^[a-z]:$/i.test(cwdDir);
    const isHomeOrBroadRoot = isDriveRoot || (homeNorm && cwdDir === homeNorm);
    if (parentNorm === cwdDir) return true;
    if (!isHomeOrBroadRoot && parentNorm.startsWith(`${cwdDir}\\`)) return true;
  }
  return false;
}

function findWinCheckoutRoot(startDir, homeNorm, fsOps) {
  if (typeof startDir !== 'string' || !startDir.trim()) return null;
  let cur = path.win32.resolve(startDir.trim()).replace(/[\\/]+$/, '');
  const visited = new Set();
  while (cur) {
    const low = cur.toLowerCase();
    if (visited.has(low) || /^[a-z]:$/i.test(low) || (homeNorm && low === homeNorm)) break;
    visited.add(low);
    try {
      const gitPath = `${cur}\\.git`;
      if (typeof fsOps?.statSync === 'function') {
        fsOps.statSync(gitPath);
        return cur;
      }
    } catch {}
    const parent = path.win32.dirname(cur).replace(/[\\/]+$/, '');
    if (!parent || parent.toLowerCase() === low) break;
    cur = parent;
  }
  return null;
}

function collectExcludedWinDirs(opts, fsOps) {
  const env = opts.env || process.env;
  const homeNorm = canonicalWinPath(env?.USERPROFILE || os.homedir(), fsOps);
  const excluded = new Set();
  for (const rawDir of [opts.processCwd ?? process.cwd(), opts.cwd]) {
    if (typeof rawDir !== 'string' || !rawDir.trim()) continue;
    const lex = path.win32.resolve(rawDir.trim()).replace(/[\\/]+$/, '').toLowerCase();
    const real = canonicalWinPath(rawDir, fsOps);
    if (lex) excluded.add(lex);
    if (real) excluded.add(real);
    for (const startCandidate of real && real !== lex ? [rawDir, real] : [rawDir]) {
      const repoRoot = findWinCheckoutRoot(startCandidate, homeNorm, fsOps);
      if (repoRoot) {
        excluded.add(repoRoot.toLowerCase());
        const realRoot = canonicalWinPath(repoRoot, fsOps);
        if (realRoot) excluded.add(realRoot);
      }
    }
  }
  return { excluded, homeNorm };
}

function isWindowsPathInsideExcludedCwd(filePath, opts, fsOps, excludedInfo = null) {
  const { excluded, homeNorm } = excludedInfo || collectExcludedWinDirs(opts, fsOps);
  if (excluded.size === 0) return false;

  // Check BOTH lexical path and canonical realpath so a project-local symlink cannot slip past CWD exclusion
  const lexParent = path.win32.dirname(path.win32.resolve(filePath)).replace(/[\\/]+$/, '').toLowerCase();
  const realTarget = canonicalWinPath(filePath, fsOps);
  const realParent = realTarget ? path.win32.dirname(realTarget).replace(/[\\/]+$/, '').toLowerCase() : null;
  return isWinParentExcluded(lexParent, excluded, homeNorm) || isWinParentExcluded(realParent, excluded, homeNorm);
}

function isWindowsDirExcluded(dirPath, opts, fsOps, excludedInfo = null) {
  if (typeof dirPath !== 'string' || !dirPath.trim()) return true;
  const { excluded, homeNorm } = excludedInfo || collectExcludedWinDirs(opts, fsOps);
  const lexDir = path.win32.resolve(dirPath.trim()).replace(/[\\/]+$/, '').toLowerCase();
  if (isWinParentExcluded(lexDir, excluded, homeNorm)) return true;
  // Verify the real path of the directory itself (fail closed if unverifiable or symlink/junction into checkout)
  try {
    const st = fsOps.statSync(dirPath.trim());
    if (!st || (typeof st.isDirectory === 'function' && !st.isDirectory())) return true;
    const realDir =
      typeof fsOps.realpathSync === 'function'
        ? fsOps.realpathSync(dirPath.trim()).replace(/[\\/]+$/, '').toLowerCase()
        : lexDir;
    if (isWinParentExcluded(realDir, excluded, homeNorm)) return true;
    return false;
  } catch {
    return true;
  }
}

function stripOuterWinQuotes(rawEntry) {
  const t = String(rawEntry || '').trim();
  if (t.length >= 2 && t.startsWith('"') && t.endsWith('"')) {
    return t.slice(1, -1).trim();
  }
  return t;
}

function buildFilteredWinResolveOpts(resolveOpts, fsOps, excludedInfo = null) {
  const env = resolveOpts.env || process.env;
  const rawPath = String(env.PATH || env.Path || '');
  if (!rawPath) return resolveOpts;
  const winExcluded = excludedInfo || collectExcludedWinDirs(resolveOpts, fsOps);
  const filteredDirs = rawPath
    .split(';')
    .map(stripOuterWinQuotes)
    .filter((d) => d && !isWindowsDirExcluded(d, resolveOpts, fsOps, winExcluded));
  const nextEnv = { ...env, PATH: filteredDirs.join(';') };
  if (Object.hasOwn(nextEnv, 'Path')) nextEnv.Path = nextEnv.PATH;
  return { ...resolveOpts, env: nextEnv };
}

function canonicalPosixPath(targetPath, fsOps) {
  if (typeof targetPath !== 'string' || !targetPath.trim()) return null;
  const resolved = path.posix.resolve(targetPath.trim());
  try {
    if (typeof fsOps?.realpathSync === 'function') {
      return fsOps.realpathSync(resolved).replace(/\/+$/, '') || '/';
    }
  } catch {}
  return resolved.replace(/\/+$/, '') || '/';
}

function resolveApprovedPosixTarget(filePath, fsOps) {
  const resolved = path.posix.resolve(filePath);
  try {
    if (typeof fsOps?.realpathSync === 'function') {
      return fsOps.realpathSync(resolved);
    }
  } catch {}
  return resolved;
}

function isPosixParentExcluded(parentNorm, excluded, homeNorm) {
  if (!parentNorm) return false;
  for (const cwdDir of excluded) {
    const isBroadRoot = cwdDir === '/' || (homeNorm && cwdDir === homeNorm);
    if (parentNorm === cwdDir) return true;
    if (!isBroadRoot && parentNorm.startsWith(`${cwdDir}/`)) return true;
  }
  return false;
}

function findPosixCheckoutRoot(startDir, homeNorm, fsOps) {
  if (typeof startDir !== 'string' || !startDir.trim()) return null;
  let cur = path.posix.resolve(startDir.trim()).replace(/\/+$/, '') || '/';
  const visited = new Set();
  while (cur && cur !== '/') {
    if (visited.has(cur) || (homeNorm && cur === homeNorm)) break;
    visited.add(cur);
    try {
      const gitPath = `${cur}/.git`;
      if (typeof fsOps?.statSync === 'function') {
        fsOps.statSync(gitPath);
        return cur;
      }
    } catch {}
    const parent = path.posix.dirname(cur).replace(/\/+$/, '') || '/';
    if (!parent || parent === cur) break;
    cur = parent;
  }
  return null;
}

function statPosixDirId(dirPath, fsOps) {
  if (typeof dirPath !== 'string' || !dirPath || typeof fsOps?.statSync !== 'function') return null;
  try {
    const st = fsOps.statSync(dirPath);
    if (!st) return null;
    const dev = st.dev;
    const ino = st.ino;
    const devOk =
      (typeof dev === 'bigint' && dev > 0n) || (typeof dev === 'number' && Number.isFinite(dev) && dev > 0);
    const inoOk =
      (typeof ino === 'bigint' && ino > 0n) || (typeof ino === 'number' && Number.isFinite(ino) && ino > 0);
    if (!devOk || !inoOk) return null;
    return `${String(dev)}:${String(ino)}`;
  } catch {
    return null;
  }
}

function hasExcludedPosixAncestorId(startDir, excludedIds, exactOnlyIds, fsOps) {
  if (
    typeof startDir !== 'string' ||
    !startDir ||
    (!excludedIds?.size && !exactOnlyIds?.size) ||
    typeof fsOps?.statSync !== 'function'
  ) {
    return false;
  }
  let cur = path.posix.resolve(startDir).replace(/\/+$/, '') || '/';
  const visited = new Set();
  let isStart = true;
  while (cur && !visited.has(cur)) {
    visited.add(cur);
    const id = statPosixDirId(cur, fsOps);
    if (id) {
      if (isStart && exactOnlyIds?.has(id)) return true;
      if (excludedIds?.has(id)) return true;
    }
    if (cur === '/') break;
    const parent = path.posix.dirname(cur).replace(/\/+$/, '') || '/';
    if (!parent || parent === cur) break;
    cur = parent;
    isStart = false;
  }
  return false;
}

function collectExcludedPosixDirs(opts, fsOps) {
  const env = opts.env || process.env;
  const homeNorm = canonicalPosixPath(env?.HOME || os.homedir(), fsOps);
  const excluded = new Set();
  for (const rawDir of [opts.processCwd ?? process.cwd(), opts.cwd]) {
    if (typeof rawDir !== 'string' || !rawDir.trim()) continue;
    const lex = path.posix.resolve(rawDir.trim()).replace(/\/+$/, '') || '/';
    const real = canonicalPosixPath(rawDir, fsOps);
    if (lex) excluded.add(lex);
    if (real) excluded.add(real);
    for (const startCandidate of real && real !== lex ? [rawDir, real] : [rawDir]) {
      const repoRoot = findPosixCheckoutRoot(startCandidate, homeNorm, fsOps);
      if (repoRoot) {
        excluded.add(repoRoot);
        const realRoot = canonicalPosixPath(repoRoot, fsOps);
        if (realRoot) excluded.add(realRoot);
      }
    }
  }
  const homeId = homeNorm ? statPosixDirId(homeNorm, fsOps) : null;
  const rootId = statPosixDirId('/', fsOps);
  const excludedIds = new Set();
  const exactOnlyIds = new Set();
  for (const dir of excluded) {
    const id = statPosixDirId(dir, fsOps);
    if (!id) continue;
    const isBroadRoot =
      dir === '/' || (homeNorm && dir === homeNorm) || (homeId && id === homeId) || (rootId && id === rootId);
    if (isBroadRoot) exactOnlyIds.add(id);
    else excludedIds.add(id);
  }
  return { excluded, homeNorm, excludedIds, exactOnlyIds };
}

function isPosixPathInsideExcludedCwd(filePath, opts, fsOps, excludedInfo = null) {
  const { excluded, homeNorm, excludedIds, exactOnlyIds } = excludedInfo || collectExcludedPosixDirs(opts, fsOps);
  if (excluded.size === 0) return false;

  // Check lexical path, canonical realpath, AND ancestor (dev, ino) identities so case-insensitive
  // macOS volume aliases or project-local symlinks cannot slip past CWD exclusion.
  const lexParent = path.posix.dirname(path.posix.resolve(filePath)).replace(/\/+$/, '') || '/';
  const realTarget = canonicalPosixPath(filePath, fsOps);
  const realParent = realTarget ? path.posix.dirname(realTarget).replace(/\/+$/, '') || '/' : null;
  return (
    isPosixParentExcluded(lexParent, excluded, homeNorm) ||
    isPosixParentExcluded(realParent, excluded, homeNorm) ||
    hasExcludedPosixAncestorId(lexParent, excludedIds, exactOnlyIds, fsOps) ||
    (realParent && realParent !== lexParent
      ? hasExcludedPosixAncestorId(realParent, excludedIds, exactOnlyIds, fsOps)
      : false)
  );
}

function isExecutablePosixFile(filePath, fsOps) {
  try {
    const st = fsOps.statSync(filePath);
    if (!st || !st.isFile()) return false;
  } catch {
    return false;
  }
  if (typeof fsOps.accessSync === 'function') {
    try {
      fsOps.accessSync(filePath, fs.constants.X_OK);
    } catch {
      return false;
    }
  }
  return true;
}

function resolvePosixCommandOutsideCwd(cmdName, opts, fsOps, excludedInfo = null) {
  if (typeof cmdName !== 'string' || !cmdName.trim() || cmdName.includes('/')) return null;
  const posixExcluded = excludedInfo || collectExcludedPosixDirs(opts, fsOps);
  const rawPathEnv = String(opts.env?.PATH || '');
  for (const rawDir of rawPathEnv.split(':')) {
    const dir = rawDir.trim();
    if (!dir || !dir.startsWith('/')) continue;
    if (isPosixDirExcluded(dir, opts, fsOps, posixExcluded)) continue;
    const candidate = path.posix.join(dir, cmdName);
    if (UNSAFE_PATH_CTRL_RE.test(candidate)) continue;
    if (!isExecutablePosixFile(candidate, fsOps)) continue;
    if (isPosixPathInsideExcludedCwd(candidate, opts, fsOps, posixExcluded)) continue;
    return candidate;
  }
  return null;
}

function isPosixDirExcluded(dirPath, opts, fsOps, excludedInfo = null) {
  if (typeof dirPath !== 'string' || !dirPath.trim() || !dirPath.trim().startsWith('/')) return true;
  const { excluded, homeNorm, excludedIds, exactOnlyIds } = excludedInfo || collectExcludedPosixDirs(opts, fsOps);
  const lexDir = path.posix.resolve(dirPath.trim()).replace(/\/+$/, '') || '/';
  if (isPosixParentExcluded(lexDir, excluded, homeNorm)) return true;
  if (hasExcludedPosixAncestorId(lexDir, excludedIds, exactOnlyIds, fsOps)) return true;
  // Verify the real path of the directory itself (fail closed if unverifiable or symlink into checkout)
  try {
    const st = fsOps.statSync(dirPath.trim());
    if (!st || (typeof st.isDirectory === 'function' && !st.isDirectory())) return true;
    const realDir =
      typeof fsOps.realpathSync === 'function'
        ? fsOps.realpathSync(dirPath.trim()).replace(/\/+$/, '') || '/'
        : lexDir;
    if (isPosixParentExcluded(realDir, excluded, homeNorm)) return true;
    if (realDir !== lexDir && hasExcludedPosixAncestorId(realDir, excludedIds, exactOnlyIds, fsOps)) return true;
    return false;
  } catch {
    return true;
  }
}

/**
 * Build a sanitized child environment for interactive agent handoff that strips relative,
 * unverifiable, and project-local (including symlinked/junctioned) directories from PATH,
 * falls back to verified system directories instead of an empty PATH, and disables
 * Windows cmd.exe implicit CWD-before-PATH lookups.
 */
export function buildSafeHandoffEnv(baseEnv = process.env, opts = {}) {
  const platform = opts.platform || process.platform;
  const isWin = platform === 'win32';
  const fsOps = opts.fs || fs;
  const resolveOpts = { platform, fs: fsOps, env: baseEnv, processCwd: opts.processCwd, cwd: opts.cwd };
  const excludedInfo = isWin
    ? collectExcludedWinDirs(resolveOpts, fsOps)
    : collectExcludedPosixDirs(resolveOpts, fsOps);
  const nextEnv = { ...baseEnv };
  const rawPath = String(isWin ? baseEnv?.PATH || baseEnv?.Path || '' : baseEnv?.PATH || '');
  const sep = isWin ? ';' : ':';
  const filtered = rawPath
    ? rawPath
        .split(sep)
        .map((d) => (isWin ? stripOuterWinQuotes(d) : d.trim()))
        .filter((d) => {
          if (!d || d === '.') return false;
          if (isWin) {
            if (!/^[A-Za-z]:[\\/]/.test(d)) return false;
            return !isWindowsDirExcluded(d, resolveOpts, fsOps, excludedInfo);
          }
          if (!d.startsWith('/')) return false;
          return !isPosixDirExcluded(d, resolveOpts, fsOps, excludedInfo);
        })
    : [];

  if (filtered.length > 0) {
    nextEnv.PATH = filtered.join(sep);
  } else if (isWin) {
    const sysRoot = /^[A-Za-z]:[\\/]Windows$/i.test(String(baseEnv?.SystemRoot || '').trim())
      ? `${String(baseEnv.SystemRoot).trim()[0].toUpperCase()}:\\Windows`
      : 'C:\\Windows';
    nextEnv.PATH = `${sysRoot}\\System32`;
  } else {
    const sysFallbacks = ['/usr/local/bin', '/usr/bin', '/bin'].filter(
      (d) => !isPosixDirExcluded(d, resolveOpts, fsOps, excludedInfo)
    );
    nextEnv.PATH = sysFallbacks.length > 0 ? sysFallbacks.join(':') : '/usr/bin:/bin';
  }

  if (isWin) {
    if (Object.hasOwn(nextEnv, 'Path')) {
      nextEnv.Path = nextEnv.PATH;
    }
    // Prevent cmd.exe wrappers from searching CWD before PATH when invoking bare helper names
    nextEnv.NoDefaultCurrentDirectoryInExePath = '1';
  }
  return nextEnv;
}

/**
 * Return installed interactive AI coding harnesses eligible for troubleshooting handoff,
 * using safe executable resolution (`resolveWindowsCommand` + `resolveWindowsNpmNodeShim`,
 * strictly `shell: false`, never bare `cmd.exe`, never shell interpolation).
 */
export function listTroubleshootingAgents(harnesses = [], opts = {}) {
  if (!Array.isArray(harnesses) || harnesses.length === 0) return [];
  const platform = opts.platform || process.platform;
  const isWin = platform === 'win32';
  const fsOps = opts.fs || fs;
  const env = opts.env || process.env;
  const nodeExecPath = opts.nodeExecPath || process.execPath;
  const resolveOpts = { platform, fs: fsOps, env, processCwd: opts.processCwd, cwd: opts.cwd };

  const seen = new Set();
  const matched = [];
  for (const h of harnesses) {
    if (!h || h.installed !== true || typeof h.id !== 'string') continue;
    const id = h.id.trim().toLowerCase();
    if (!TROUBLESHOOT_AGENT_MAP.has(id) || seen.has(id)) continue;
    seen.add(id);
    matched.push({ harness: h, def: TROUBLESHOOT_AGENT_MAP.get(id) });
  }

  matched.sort((a, b) => a.def.rank - b.def.rank);

  if (matched.length === 0) return [];
  const excludedInfo = isWin
    ? collectExcludedWinDirs(resolveOpts, fsOps)
    : collectExcludedPosixDirs(resolveOpts, fsOps);
  const filteredWinOpts = isWin ? buildFilteredWinResolveOpts(resolveOpts, fsOps, excludedInfo) : null;

  const agents = [];
  for (const { harness, def } of matched) {
    const rawPath =
      typeof harness.activePath === 'string' && harness.activePath.trim() && !UNSAFE_PATH_CTRL_RE.test(harness.activePath)
        ? harness.activePath.trim()
        : null;

    let cmd = null;
    let prefixArgs = [];
    let usesClipboardOnly = def.promptMode === 'interactive';
    let resolution = 'native';

    if (isWin) {
      let target = rawPath || def.defaultCmd;
      let optsForResolve = resolveOpts;
      if (rawPath && isWindowsPathInsideExcludedCwd(rawPath, resolveOpts, fsOps, excludedInfo)) {
        target = def.defaultCmd;
        optsForResolve = filteredWinOpts;
      } else if (!rawPath) {
        optsForResolve = filteredWinOpts;
      }
      let resolved = resolveWindowsCommand(target, optsForResolve);
      if (
        (resolved.blockedCwdShadow ||
          !resolved.path ||
          UNSAFE_PATH_CTRL_RE.test(resolved.path) ||
          isWindowsPathInsideExcludedCwd(resolved.path, resolveOpts, fsOps, excludedInfo)) &&
        target !== def.defaultCmd
      ) {
        resolved = resolveWindowsCommand(def.defaultCmd, filteredWinOpts);
      }
      if (
        resolved.blockedCwdShadow ||
        !resolved.path ||
        UNSAFE_PATH_CTRL_RE.test(resolved.path) ||
        isWindowsPathInsideExcludedCwd(resolved.path, resolveOpts, fsOps, excludedInfo)
      ) {
        continue;
      }
      const approvedWinPath = resolveApprovedWinTarget(resolved.path, fsOps);
      if (
        UNSAFE_PATH_CTRL_RE.test(approvedWinPath) ||
        isWindowsPathInsideExcludedCwd(approvedWinPath, resolveOpts, fsOps, excludedInfo)
      ) {
        continue;
      }
      let st = null;
      try {
        st = fsOps.statSync(approvedWinPath);
      } catch {
        st = null;
      }
      if (!st || !st.isFile()) {
        continue;
      }
      const lowerPath = approvedWinPath.toLowerCase();
      if (resolved.isBatch) {
        const shimScript = resolveWindowsNpmNodeShim(approvedWinPath, fsOps);
        if (shimScript) {
          const approvedScript = resolveApprovedWinTarget(shimScript, fsOps);
          // Check both lexical and canonical realpath of the final script so linked project packages cannot execute
          if (
            isWindowsPathInsideExcludedCwd(shimScript, resolveOpts, fsOps, excludedInfo) ||
            isWindowsPathInsideExcludedCwd(approvedScript, resolveOpts, fsOps, excludedInfo)
          ) {
            continue;
          }
          cmd = nodeExecPath;
          prefixArgs = [approvedScript];
          resolution = 'node-shim';
        } else {
          // Non-Node .cmd/.bat paths containing literal '%' cannot be safely passed literally via cmd.exe /c
          if (approvedWinPath.includes('%')) continue;
          const cmdExe = resolveWindowsCmdExe(resolveOpts);
          if (!cmdExe) continue;
          cmd = cmdExe;
          const baseBatchArgs = buildSafeCmdBatchArgs(approvedWinPath, []);
          // Disable delayed expansion (/v:off) so literal '!' in valid paths is never expanded
          prefixArgs = baseBatchArgs[0] === '/d' ? ['/d', '/v:off', ...baseBatchArgs.slice(1)] : ['/d', '/v:off', ...baseBatchArgs];
          usesClipboardOnly = true;
          resolution = 'cmd-batch';
        }
      } else if (lowerPath.endsWith('.ps1')) {
        const psExe = resolveWindowsPowerShellExe(resolveOpts);
        if (!psExe) continue;
        cmd = psExe;
        // Respect the user's PowerShell ExecutionPolicy (no -ExecutionPolicy Bypass override)
        prefixArgs = ['-NoProfile', '-File', approvedWinPath];
        resolution = 'powershell';
      } else if (lowerPath.endsWith('.exe') || lowerPath.endsWith('.com')) {
        // Canonical target is verified outside the checkout; preserve the approved launcher path for multicall symlinks
        cmd = path.win32.resolve(resolved.path);
      } else {
        continue;
      }
    } else {
      let candidatePosix = null;
      if (rawPath && rawPath.startsWith('/')) {
        if (
          isExecutablePosixFile(rawPath, fsOps) &&
          !isPosixPathInsideExcludedCwd(rawPath, resolveOpts, fsOps, excludedInfo)
        ) {
          candidatePosix = path.posix.resolve(rawPath);
        } else {
          candidatePosix = resolvePosixCommandOutsideCwd(def.defaultCmd, resolveOpts, fsOps, excludedInfo);
        }
      } else {
        candidatePosix = resolvePosixCommandOutsideCwd(def.defaultCmd, resolveOpts, fsOps, excludedInfo);
      }
      if (!candidatePosix) {
        continue;
      }
      const canonicalTarget = resolveApprovedPosixTarget(candidatePosix, fsOps);
      // Verify both the launcher path and its canonical target are executable and outside the checkout,
      // while preserving the approved launcher name as argv[0] for multicall shims (e.g. mise/asdf).
      if (
        !isExecutablePosixFile(canonicalTarget, fsOps) ||
        isPosixPathInsideExcludedCwd(candidatePosix, resolveOpts, fsOps, excludedInfo) ||
        isPosixPathInsideExcludedCwd(canonicalTarget, resolveOpts, fsOps, excludedInfo)
      ) {
        continue;
      }
      cmd = candidatePosix;
    }

    const argsBuilder = (prompt = '') => {
      if (resolution === 'cmd-batch' || usesClipboardOnly) {
        return [...prefixArgs];
      }
      const cleanPrompt = sanitizeShortPrompt(prompt, 240);
      if (def.promptMode === 'positional' && cleanPrompt) {
        return [...prefixArgs, cleanPrompt];
      }
      return [...prefixArgs];
    };

    agents.push({
      id: def.id,
      name: typeof harness.name === 'string' && harness.name.trim() ? harness.name.trim() : def.defaultName,
      activePath: rawPath || cmd,
      cmd,
      argsBuilder,
      usesClipboardOnly,
      useCmdBatch: resolution === 'cmd-batch',
      resolution,
    });
  }

  return agents;
}

/**
 * Safely resolve an external CLI binary (such as `gh`) from trusted PATH directories
 * outside the active working directory / git checkout (rejecting CWD shadows, relative
 * PATH entries, and symlinked project-local executables).
 *
 * @param {string} cmdName
 * @param {{ platform?: string, fs?: typeof fs, env?: Record<string, string | undefined>, processCwd?: string, cwd?: string }} [opts]
 * @returns {string | null}
 */
export function resolveSafeExternalCommand(cmdName, opts = {}) {
  if (typeof cmdName !== 'string' || !/^[A-Za-z0-9._-]+$/.test(cmdName.trim())) {
    return null;
  }
  const cleanName = cmdName.trim();
  const platform = opts.platform || process.platform;
  const isWin = platform === 'win32';
  const fsOps = opts.fs || fs;
  const env = opts.env || process.env;
  const resolveOpts = { platform, fs: fsOps, env, processCwd: opts.processCwd, cwd: opts.cwd };

  if (isWin) {
    const excludedInfo = collectExcludedWinDirs(resolveOpts, fsOps);
    const filteredWinOpts = buildFilteredWinResolveOpts(resolveOpts, fsOps, excludedInfo);
    const resolved = resolveWindowsCommand(cleanName, filteredWinOpts);
    if (
      resolved.blockedCwdShadow ||
      !resolved.path ||
      resolved.isBatch ||
      UNSAFE_PATH_CTRL_RE.test(resolved.path) ||
      isWindowsPathInsideExcludedCwd(resolved.path, resolveOpts, fsOps, excludedInfo)
    ) {
      return null;
    }
    const approvedWinPath = resolveApprovedWinTarget(resolved.path, fsOps);
    if (
      UNSAFE_PATH_CTRL_RE.test(approvedWinPath) ||
      isWindowsPathInsideExcludedCwd(approvedWinPath, resolveOpts, fsOps, excludedInfo)
    ) {
      return null;
    }
    const lowerPath = approvedWinPath.toLowerCase();
    if (!lowerPath.endsWith('.exe') && !lowerPath.endsWith('.com')) {
      return null;
    }
    try {
      const st = fsOps.statSync(approvedWinPath);
      if (!st || !st.isFile()) return null;
    } catch {
      return null;
    }
    return path.win32.resolve(resolved.path);
  }

  const excludedInfo = collectExcludedPosixDirs(resolveOpts, fsOps);
  const candidatePosix = resolvePosixCommandOutsideCwd(cleanName, resolveOpts, fsOps, excludedInfo);
  if (!candidatePosix) return null;
  const canonicalTarget = resolveApprovedPosixTarget(candidatePosix, fsOps);
  if (
    !isExecutablePosixFile(canonicalTarget, fsOps) ||
    isPosixPathInsideExcludedCwd(candidatePosix, resolveOpts, fsOps, excludedInfo) ||
    isPosixPathInsideExcludedCwd(canonicalTarget, resolveOpts, fsOps, excludedInfo)
  ) {
    return null;
  }
  return candidatePosix;
}
