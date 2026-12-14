// Deterministic Tier 2 edits for #633. Hook edits use spans so unrelated keys,
// number literals, and whitespace survive the write unchanged.
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { scanHooksAndPlugins } from '../ecosystem/hooks.js';
import { isRemoteOrWslUncPath } from '../ecosystem/shared.js';
import { collectHookHealthItems } from './hook-health.js';
import { collectHookHygieneIssues } from './hooks.js';
import { hookEditRef } from '../ecosystem/hooks-settings.js';
import { checkGitignoreLeaksSync } from '../project-audit.js';
import { buildGlobalConfigTargets, buildProjectConfigTargets, fixJsonTrailingCommas } from './syntax.js';

const TIER = 'confirm-with-diff';
const HOOK_PATHS = {
  claude: ['.claude/settings.json', '.claude/settings.local.json'],
  gemini: ['.gemini/settings.json'],
  cursor: ['.cursor/hooks.json'],
  agy: ['.gemini/antigravity-cli/hooks.json', '.gemini/antigravity-cli/settings.json'],
};

export function configFixTier(item) {
  switch (item?.kind) {
    case 'config-syntax':
      return item.configResult?.format === 'json' && item.configResult.trailingComma === true ? TIER : null;
    case 'gitignore-leak':
      return item.canAppendIgnore === true && item.tracked === false ? TIER : null;
    case 'hook-hygiene':
      return item.hygieneKind === 'missing-timeout' && item.severity === 'warn' &&
        item.hook?.editRef && typeof item.hook.event === 'string' &&
        ['claude', 'gemini'].includes(item.harness) ? TIER : null;
    case 'hook-duplicate':
      return item.paths?.length === 1 && Array.isArray(item.duplicateRefs) && item.duplicateRefs.length > 1 ? TIER : null;
    default:
      return null;
  }
}

// Keep the punctuation in a strict JSON diff, including the malformed comma.
// A positional argument or even a user-defined map key can contain a secret.
const PREVIEW_KEYS = new Set(['hooks', 'type', 'command', 'timeout', 'matcher', 'args', 'env', 'mcpServers']);
function previewJson(text) {
  let timeout = false;
  return text.replace(/"(?:\\[\s\S]|[^"\\])*"|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/g, (token, index) => {
    if (token.startsWith('"')) {
      const key = /^\s*:/.test(text.slice(index + token.length));
      const name = token.slice(1, -1);
      timeout = key && name === 'timeout';
      return key && PREVIEW_KEYS.has(name) ? token : '"[REDACTED]"';
    }
    const value = timeout ? token : '0';
    timeout = false;
    return value;
  });
}

function uniqueProp(obj, key) {
  const matches = obj?.props?.filter((prop) => prop.key === key);
  return matches?.length === 1 ? matches[0].valNode : null;
}

function atIndex(node, index) {
  if (!Number.isInteger(index) || index < 0) return null;
  return node?.type === 'array' ? node.items[index] : index === 0 ? node : null;
}

function locateHook(text, entries, ref, parsed) {
  const entry = atIndex(entries, ref.entryIndex);
  if (!entry) return null;
  const list = ref.hookIndex === null ? entries : uniqueProp(entry, 'hooks');
  const index = ref.hookIndex ?? ref.entryIndex;
  const hook = atIndex(list, index);
  if (!hook) return null;
  if (!parsed.has(entry)) parsed.set(entry, JSON.parse(text.slice(entry.start, entry.end)));
  const rawEntry = parsed.get(entry);
  const rawHook = ref.hookIndex === null ? rawEntry : rawEntry?.hooks?.[index];
  const live = hookEditRef(ref.entryIndex, ref.hookIndex, rawEntry, rawHook);
  return live.signature === ref.signature ? { entry, entryIndex: ref.entryIndex, list, index, hook, rawHook } : null;
}

// Remove contiguous runs of array elements with the corresponding separators.
function removeIndexes(array, indexes) {
  const edits = [];
  for (let first = 0; first < array.items.length; first++) {
    if (!indexes.has(first)) continue;
    let last = first;
    while (indexes.has(last + 1)) last++;
    const after = array.items[last + 1];
    edits.push(after
      ? [array.items[first].start, after.start]
      : [array.items[first - 1]?.end ?? array.items[first].start, array.items[last].end]);
    first = last;
  }
  return edits;
}

// Compare definitions without whitespace. Keep exact number tokens (JSON.parse
// rounds large integers) and include all parent options except the hook list.
function nodeIdentity(text, node, omitHooks = false) {
  if (node.type === 'object') {
    return ['object', node.props.filter((p) => !omitHooks || p.key !== 'hooks')
      .sort((a, b) => a.key < b.key ? -1 : a.key > b.key ? 1 : 0)
      .map((p) => [p.key, nodeIdentity(text, p.valNode)])];
  }
  if (node.type === 'array') return ['array', node.items.map((n) => nodeIdentity(text, n))];
  return [node.type, node.type === 'number' ? text.slice(node.start, node.end) : node.value];
}

function locateCopies(text, entries, ref, parsed) {
  const matches = [];
  const groups = entries.type === 'array' ? entries.items : [entries];
  for (const [entryIndex, entry] of groups.entries()) {
    const nested = ref.hookIndex !== null && uniqueProp(entry, 'hooks');
    const indices = ref.hookIndex === null ? [null] : nested?.items?.keys() || [];
    for (const hookIndex of indices) {
      const match = locateHook(text, entries, { ...ref, entryIndex, hookIndex }, parsed);
      if (match) matches.push(match);
    }
  }
  return matches;
}

function removeDuplicateHooks(text, entries, refs, combined) {
  if (!refs.every((ref) => ref.signature === refs[0].signature)) return null;
  const parsed = new Map();
  const copies = combined ? locateCopies(text, entries, refs[0], parsed) : refs.map((ref) => locateHook(text, entries, ref, parsed));
  if (copies.length !== refs.length) return null;
  if (copies.some((copy) => !copy || copy.list.type !== 'array')) return null;
  // Keep the first entry in file order. Recheck the full enclosing definition
  // and hook bytes: equal parsed numbers can hide different large integers.
  copies.sort((a, b) => a.hook.start - b.hook.start);
  const first = copies[0];
  if (new Set(copies.map((c) => c.hook.start)).size !== copies.length) return null;
  const identity = (c) => JSON.stringify([
    c.entry === c.hook ? null : nodeIdentity(text, c.entry, true),
    nodeIdentity(text, c.hook),
  ]);
  const firstIdentity = identity(first);
  if (copies.some((c) => identity(c) !== firstIdentity)) return null;

  const removals = new Map();
  const mark = (array, index) => {
    if (!removals.has(array)) removals.set(array, new Set());
    removals.get(array).add(index);
  };
  for (const copy of copies.slice(1)) mark(copy.list, copy.index);
  // Remove matcher groups that would otherwise have an empty hooks list.
  for (const copy of copies.slice(1)) {
    if (copy.list === entries || removals.get(copy.list)?.size !== copy.list.items.length) continue;
    if (entries.type !== 'array') return null;
    removals.delete(copy.list);
    mark(entries, copy.entryIndex);
  }
  const edits = [...removals].flatMap(([array, indexes]) => removeIndexes(array, indexes));
  const kept = [];
  let pos = 0;
  for (const [start, end] of edits.sort((a, b) => a[0] - b[0])) {
    kept.push(text.slice(pos, start));
    pos = end;
  }
  kept.push(text.slice(pos));
  return kept.join('');
}

// Built-in command-hook defaults: Claude Code 600s (1.5s for SessionEnd, in seconds);
// Gemini CLI 60s (60000ms, in milliseconds). Never tighten SessionEnd below 1.5s (use a
// 2s whole-second floor), and never blindly clamp hooks to 30s (normal hooks stay
// manual-guided; slow/network runner hooks use a safe 60s bound).
export const CLAUDE_SESSION_END_TIMEOUT_SECONDS = 2;
export const DEFAULT_HOOK_TIMEOUT_SECONDS = 60;

export function hookTimeoutSeconds(item) {
  if (item?.harness === 'claude' && String(item?.hook?.event || '').toLowerCase() === 'sessionend') {
    return CLAUDE_SESSION_END_TIMEOUT_SECONDS;
  }
  return DEFAULT_HOOK_TIMEOUT_SECONDS;
}

function hookTimeoutSummary(item) {
  const seconds = hookTimeoutSeconds(item);
  if (item.harness === 'claude' && String(item.hook?.event || '').toLowerCase() === 'sessionend') {
    return `Set a ${seconds}-second timeout on the slow/network SessionEnd hook (safe floor above Claude's 1.5s default)`;
  }
  if (item.harness === 'gemini') {
    return `Set a ${seconds}-second (${seconds * 1000}ms) timeout on the slow/network hook (Gemini's 60s default)`;
  }
  return `Set a ${seconds}-second timeout on the slow/network synchronous hook`;
}

function editHook(text, item, parseJsoncWithSpans, combined) {
  try {
    // These settings files use strict JSON. Do not erase comments or rewrite
    // malformed input. Other Doctor findings handle invalid syntax.
    JSON.parse(text.replace(/^\uFEFF/, ''));
    const root = parseJsoncWithSpans(text);
    if (uniqueProp(root, 'disableAllHooks')?.value === true) return null;
    let map = uniqueProp(root, 'hooks');
    if (!map && item.harness === 'cursor' && !root.props?.some((p) => p.key === 'hooks')) map = root;
    const entries = uniqueProp(map, item.hook.event);
    if (!entries) return null;
    if (item.kind === 'hook-duplicate') return removeDuplicateHooks(text, entries, item.duplicateRefs, combined);
    const parsed = new Map();
    const target = locateHook(text, entries, item.hook.editRef, parsed) ||
      (combined && locateCopies(text, entries, item.hook.editRef, parsed)[0]);
    if (target?.hook.type !== 'object' || typeof target.rawHook?.command !== 'string' ||
        target.hook.props.some((p) => ['timeout', 'timeoutMs', 'timeoutSeconds', 'timeout_ms'].includes(p.key))) return null;
    // Claude measures timeout in seconds. Gemini measures it in milliseconds.
    const timeout = hookTimeoutSeconds(item) * (item.harness === 'gemini' ? 1000 : 1);
    const pos = target.hook.props.at(-1).valNode.end;
    const prefix = text.slice(target.hook.start + 1, target.hook.props[0].keyNode.start);
    return text.slice(0, pos) + ',' + (prefix || ' ') + '"timeout": ' + timeout + text.slice(pos);
  } catch {
    return null;
  }
}

// The closest existing nested .gitignore takes precedence over rules in
// the project root. Write relative to that file and recheck it before apply.
function localIgnoreDir(cwd, relPath) {
  let parent = cwd;
  let dir = cwd;
  try {
    for (const part of relPath.split('/').slice(0, -1)) {
      parent = path.join(parent, part);
      if (!fs.lstatSync(parent, { throwIfNoEntry: false })?.isDirectory()) return null;
      if (fs.lstatSync(path.join(parent, '.gitignore'), { throwIfNoEntry: false })) dir = parent;
    }
    return dir;
  } catch {
    return null;
  }
}

// The hook's own file can remain byte-identical while a later layer disables
// it or adds a duplicate in another scope. Re-run the original detector.
function hasLiveHookFinding(item, opts) {
  const hygiene = item.kind === 'hook-hygiene';
  if ((!hygiene && !opts.homeDir) || [opts.homeDir, opts.cwd].some(isRemoteOrWslUncPath)) return false;
  const { items } = hygiene
    ? collectHookHygieneIssues({}, opts)
    : collectHookHealthItems(scanHooksAndPlugins(opts));
  const sameRef = (a, b) => a && b && a.signature === b.signature &&
    a.entryIndex === b.entryIndex && a.hookIndex === b.hookIndex;
  return items.some((live) => live.kind === item.kind && live.key === item.key &&
    live.path === item.path && live.harness === item.harness &&
    live.hook.scope === item.hook.scope && live.hook.event === item.hook.event &&
    (hygiene ? live.hygieneKind === 'missing-timeout' && live.severity === 'warn' && sameRef(live.hook.editRef, item.hook.editRef)
      : live.duplicateRefs?.length === item.duplicateRefs.length &&
        live.duplicateRefs.every((ref, i) => sameRef(ref, item.duplicateRefs[i]))));
}

export function planConfigFinding(item, opts, io) {
  const skip = () => ({
    ok: true, status: 'skipped', fixTier: TIER, kind: item.kind, key: item.key, title: item.title,
    reason: 'The finding no longer matches a supported config edit.',
  });
  if (!configFixTier(item)) return skip();
  const home = opts.homeDir === undefined ? os.homedir() : opts.homeDir;
  const cwd = opts.cwd === undefined ? process.cwd() : opts.cwd;
  if (item.kind === 'gitignore-leak') {
    if (!cwd || !item.path || item.tracked !== false || !item.suggestedPattern) return skip();
    // Re-run the repo's Git checks. This also supplies the trusted pattern and
    // catches a file that became tracked or ignored after the scan.
    const stillLeaking = () => {
      const audit = checkGitignoreLeaksSync(cwd, { ...opts, repoOnly: item.repoOnly === true });
      return audit.gitRoot === item.gitRoot && audit.items.some((it) =>
        it.canAppendIgnore && it.key === item.key && it.path === item.path &&
        it.relPath === item.relPath && it.suggestedPattern === item.suggestedPattern);
    };
    if (!stillLeaking()) return skip();
    const ignoreDir = localIgnoreDir(cwd, item.relPath);
    if (!ignoreDir) return skip();
    const rel = path.relative(ignoreDir, item.path).split(path.sep).join('/');
    const isDir = item.suggestedPattern.endsWith('/');
    const pattern = ignoreDir === cwd ? item.suggestedPattern : '/' + rel + (isDir ? '/' : '');
    return io.planText(item, opts, {
      path: path.join(ignoreDir, '.gitignore'), root: cwd, allowMissing: true,
      summary: `Append ${pattern} to .gitignore`,
      validate: () => stillLeaking() && localIgnoreDir(cwd, item.relPath) === ignoreDir,
      previewText: (text) => text.replace(/[^\r\n]+/g, (line) => line === pattern ? pattern : '[existing rule or comment]'),
      transform: (text, context) => {
        // Git reported the file unignored. Only suppress a pattern that a
        // preceding edit in this combined preview already appended.
        if (context?.combined && text.slice(context.beforeText.length).split(/\r?\n/).includes(pattern)) return null;
        const eol = text.includes('\r\n') ? '\r\n' : '\n';
        return text + (text && !text.endsWith('\n') ? eol : '') + pattern + eol;
      },
    });
  }

  if (item.kind === 'config-syntax') {
    const cfg = item.configResult;
    const root = cfg.scope === 'global' ? home : cwd;
    const targets = cfg.scope === 'global' ? buildGlobalConfigTargets(home) : buildProjectConfigTargets(cwd);
    const file = item.path ?? cfg.filePath;
    if (!root || file !== cfg.filePath || !targets.some((t) =>
      t.filePath === file && t.harness === cfg.harness && t.format === 'json' && t.scope === cfg.scope)) return skip();
    return io.planText(item, opts, {
      path: file, root, summary: 'Remove trailing commas from strict JSON', transform: fixJsonTrailingCommas, previewText: previewJson,
    });
  }

  const root = item.hook?.scope === 'Global' ? home : item.hook?.scope === 'Workspace' ? cwd : null;
  const allowed = Object.hasOwn(HOOK_PATHS, item.harness) ? HOOK_PATHS[item.harness] : [];
  if (!root || (item.harness === 'agy' && root !== home) || item.path !== item.hook?.path ||
      !allowed.some((rel) => path.join(root, rel) === item.path)) return skip();
  const validate = () => hasLiveHookFinding(item, { homeDir: home, cwd, env: opts.env });
  if (!validate()) return { ...skip(), status: 'noop' };
  return io.planText(item, opts, {
    path: item.path, root, previewText: previewJson, validate,
    summary: item.kind === 'hook-hygiene' ? hookTimeoutSummary(item) : 'Keep the first identical hook in this file',
    transform: (text, context) => editHook(text, item, io.parseJsoncWithSpans, context?.combined),
  });
}
