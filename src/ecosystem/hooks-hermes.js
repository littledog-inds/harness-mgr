/**
 * Hermes Agent hooks (#635): shell hooks under the top-level `hooks:` key of
 * `<hermes home>/config.yaml`, and gateway hook directories under `<hermes home>/hooks/<name>/`.
 */
import fs from 'node:fs';
import path from 'node:path';
import { IS_WIN } from '../platform.js';
import { detectBrokenHookScript, withHookVars } from './hook-command-check.js';
import {
  MAX_ECO_READ_BYTES,
  hashTextNormalized,
  readEcosystemFileBoundedSafe,
  redactHookDisplayText,
  statSafe,
  stripYamlScalar,
} from './shared.js';

const YAML_KEY_RE = /^([A-Za-z_][A-Za-z0-9_]*)\s*:\s*(.*)$/;
// Literal (`|`) or folded (`>`) block scalar header, with optional chomping/indent indicators.
const BLOCK_SCALAR_RE = /^([|>])[-+0-9]*\s*(?:#.*)?$/;

function indentOf(line) {
  return line.length - line.trimStart().length;
}

/**
 * Read the indented body of a block scalar whose header is on line `start`.
 *
 * @returns {{ text: string, last: number }} `last` is the index of the final consumed line
 */
function readBlockScalar(lines, start, keyIndent, style) {
  const parts = [];
  let bodyIndent = null;
  let j = start + 1;
  for (; j < lines.length; j++) {
    const line = lines[j];
    if (!line.trim()) {
      parts.push('');
      continue;
    }
    const ind = indentOf(line);
    if (ind <= keyIndent) break;
    if (bodyIndent === null) bodyIndent = ind;
    parts.push(line.slice(Math.min(bodyIndent, ind)));
  }
  while (parts.length && parts[parts.length - 1] === '') parts.pop();
  return { text: style === '|' ? parts.join('\n') : foldYamlLines(parts), last: j - 1 };
}

/**
 * YAML folding between two non-empty lines: one line break becomes a space and each blank
 * line is one newline. Next to a more-indented line, every line break is kept.
 */
function foldYamlLines(parts) {
  let out = '';
  let prev = null;
  let blanks = 0;
  for (const line of parts) {
    if (line === '') {
      blanks++;
      continue;
    }
    if (prev === null) out = line;
    else if (/^\s/.test(line) || /^\s/.test(prev)) out += '\n'.repeat(blanks + 1) + line;
    else out += blanks ? '\n'.repeat(blanks) + line : ` ${line}`;
    prev = line;
    blanks = 0;
  }
  return out.trim();
}

/**
 * Apply one `key: value` line (or a block scalar that starts there) to `hook`.
 *
 * @returns {number} index of the last line consumed
 */
function applyHermesHookLine(hook, text, lines, i, keyIndent) {
  const m = text.match(YAML_KEY_RE);
  if (!m) return i;
  const block = m[2].trim().match(BLOCK_SCALAR_RE);
  if (block) {
    const { text: body, last } = readBlockScalar(lines, i, keyIndent, block[1]);
    setHermesHookProp(hook, m[1], body);
    return last;
  }
  setHermesHookProp(hook, m[1], stripYamlScalar(m[2]));
  return i;
}

function setHermesHookProp(hook, key, val) {
  if (val === null) return;
  if (key === 'command') hook.command = val;
  else if (key === 'matcher') hook.matcher = val;
  else if (key === 'timeout') hook.timeout = Number.isFinite(Number(val)) ? Number(val) : null;
  else if (key === 'enabled' && /^(?:true|false)$/i.test(val)) hook.enabled = val.toLowerCase() === 'true';
  else if (key === 'disabled' && /^(?:true|false)$/i.test(val)) hook.enabled = val.toLowerCase() !== 'true';
}

/**
 * Line-based parser for the Hermes `hooks:` block:
 *
 * ```yaml
 * hooks:
 *   pre_tool_call:
 *     - matcher: "terminal"
 *       command: "~/.hermes/agent-hooks/guard.sh"
 *       timeout: 10
 * ```
 *
 * Plain scalar list items (`- ./hook.sh`) are read as the command. Literal and folded block
 * scalars (`command: |`) are read with their indented body. Nested mappings are ignored.
 *
 * @param {string} text
 * @returns {Array<{ event: string, command: string, matcher: string | null, timeout: number | null, enabled: boolean, line: number }>}
 */
export function parseHermesHooksYaml(text) {
  /** @type {any[]} */
  const hooks = [];
  if (typeof text !== 'string' || !text) return hooks;
  const lines = text.split(/\r?\n/);
  let inBlock = false;
  let eventIndent = null;
  let event = null;
  let itemIndent = null;
  let propIndent = null;
  let current = null;
  const flush = () => {
    if (current && typeof current.command === 'string' && current.command.trim()) hooks.push(current);
    current = null;
  };

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    const trimmed = raw.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const indent = raw.length - raw.trimStart().length;

    if (indent === 0) {
      flush();
      inBlock = /^hooks\s*:\s*(?:#.*)?$/.test(trimmed);
      eventIndent = null;
      event = null;
      continue;
    }
    if (!inBlock) continue;

    if (eventIndent === null) eventIndent = indent;
    const dash = trimmed.match(/^-(?:\s+|$)/);
    // YAML allows a list at the same indent as its key (`  pre_tool_call:\n  - command: x`).
    const isItem = Boolean(dash && event && indent >= eventIndent && (itemIndent === null || indent === itemIndent));
    if (!isItem && indent <= eventIndent) {
      flush();
      const m = trimmed.match(/^["']?([A-Za-z0-9_.-]+)["']?\s*:\s*(?:#.*)?$/);
      event = m ? m[1] : null;
      itemIndent = null;
      continue;
    }
    if (!event) continue;

    if (isItem && dash) {
      itemIndent = indent;
      flush();
      current = { event, command: null, matcher: null, timeout: null, enabled: true, line: i + 1 };
      propIndent = indent + dash[0].length;
      const rest = trimmed.slice(dash[0].length).trim();
      if (rest) {
        if (YAML_KEY_RE.test(rest)) i = applyHermesHookLine(current, rest, lines, i, propIndent);
        else current.command = stripYamlScalar(rest);
      }
      continue;
    }
    if (current && indent === propIndent) i = applyHermesHookLine(current, trimmed, lines, i, propIndent);
  }
  flush();
  return hooks;
}

/**
 * Hermes home: `HERMES_HOME` when set, else `<LOCALAPPDATA>\hermes` on Windows or `~/.hermes`.
 *
 * @param {{ home: string, localAppData: string, env?: Record<string, string | undefined> | null }} params
 * @returns {string}
 */
export function resolveHermesHome({ home, localAppData, env = null }) {
  const fromEnv = env && typeof env.HERMES_HOME === 'string' ? env.HERMES_HOME.trim() : '';
  if (fromEnv) {
    return path.resolve(/^~(?:[\\/]|$)/.test(fromEnv) ? path.join(home, fromEnv.slice(1)) : fromEnv);
  }
  return IS_WIN ? path.join(localAppData, 'hermes') : path.join(home, '.hermes');
}

/**
 * @param {{ home: string, workDir: string, hermesHome: string, ctx: any,
 *   pushItem: (entry: object, rawSig?: string | null) => void }} params
 */
export function scanHermesHooks({ home, workDir, hermesHome, ctx, pushItem }) {
  const hermesCtx = withHookVars(ctx, { HERMES_HOME: hermesHome });
  for (const cfgName of ['config.yaml', 'config.yml']) {
    const cfgPath = path.join(hermesHome, cfgName);
    const read = readEcosystemFileBoundedSafe(cfgPath, MAX_ECO_READ_BYTES);
    if (!read.ok) continue;
    const idxByEvent = new Map();
    for (const h of parseHermesHooksYaml(read.text)) {
      const idx = (idxByEvent.get(h.event) || 0) + 1;
      idxByEvent.set(h.event, idx);
      const check = h.enabled
        ? detectBrokenHookScript(h.command, {
            homeDir: home,
            baseDir: hermesHome,
            workDir,
            scope: 'Global',
            extraBaseDirs: [home],
            ctx: hermesCtx,
          })
        : { broken: false, issue: null };
      pushItem(
        {
          id: `hook:hermes:Global:${h.event}:${h.matcher || 'any'}:${idx}`,
          kind: 'hook',
          type: 'command',
          harness: 'hermes',
          name: h.matcher ? `${h.event} (${h.matcher})` : h.event,
          event: h.event,
          matcher: h.matcher,
          scope: 'Global',
          path: cfgPath,
          command: redactHookDisplayText(h.command),
          ...(h.timeout !== null ? { timeout: h.timeout } : {}),
          enabled: h.enabled,
          broken: check.broken,
          issue: check.issue,
        },
        hashTextNormalized(`hermes:hook:${h.event}:${h.matcher || ''}:${h.timeout ?? ''}:${h.enabled}:${h.command}`)
      );
    }
    // Hermes reads config.yaml first; config.yml is only a fallback.
    break;
  }

  // Gateway hooks: one directory per hook with a HOOK.yaml manifest.
  const hooksDir = path.join(hermesHome, 'hooks');
  let entries = [];
  try {
    entries = fs.readdirSync(hooksDir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (!entry.name || entry.name.startsWith('.') || !entry.isDirectory()) continue;
    const manifest = ['HOOK.yaml', 'HOOK.yml']
      .map((n) => path.join(hooksDir, entry.name, n))
      .find((p) => statSafe(p)?.isFile());
    if (!manifest) continue;
    pushItem({
      id: `hook:hermes:file:${entry.name}`,
      kind: 'hook',
      harness: 'hermes',
      name: entry.name,
      event: 'gateway-hook',
      scope: 'Global',
      path: manifest,
      command: null,
      enabled: true,
      broken: false,
      issue: null,
      _fileBacked: true,
    });
  }
}
