// Declarative per-repo workspace layout presets (Issue #301).
// A preset only names panes: each pane picks a catalog harness ID or an allowlisted command ID.
// It can never carry a command line, arguments, environment, or a directory.

import fs from 'node:fs';
import path from 'node:path';
import { HARNESS_CATALOG } from './catalog.js';

export const WORKSPACE_CONFIG_FILENAME = '.hm-workspace.json';
const MAX_CONFIG_BYTES = 64 * 1024;
const LAYOUT_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,39}$/;

/** Creation order: `bottom` splits first so it spans the full width under `main` and `right`. */
const PANE_POSITIONS = Object.freeze(['main', 'bottom', 'right']);

/** The only non-harness commands a pane can run. `src/cli/workspace.js` builds each argv. */
export const PANE_COMMANDS = Object.freeze({
  hm: 'hm interactive dashboard',
  shell: 'your shell',
  'test-watch': 'node --test --watch (runs the test files of this repo)',
});

export class WorkspaceConfigError extends Error {}

function fail(message) {
  throw new WorkspaceConfigError(message);
}

/** Quote an untrusted value for an error message without control characters. */
function shown(value) {
  // Never serialize an object: deep nesting overflows the stack
  if (Array.isArray(value)) return 'an array';
  if (value && typeof value === 'object') return 'an object';
  const text = String(value);
  return JSON.stringify(text.slice(0, 60)).replace(/[\x7f-\x9f]/g, '?');
}

function requireObject(value, what) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail(`${what} must be a JSON object.`);
  return value;
}

function rejectUnknownKeys(obj, allowed, what) {
  for (const key of Object.keys(obj)) {
    if (!allowed.includes(key)) fail(`${what} has unknown key ${shown(key)} (allowed: ${allowed.join(', ')}).`);
  }
}

function parsePane(raw, what, harnessIds) {
  const pane = requireObject(raw, what);
  rejectUnknownKeys(pane, ['position', 'harness', 'command'], what);
  if (!PANE_POSITIONS.includes(pane.position)) {
    fail(`${what} needs a "position" of ${PANE_POSITIONS.join(', ')}.`);
  }
  const hasHarness = Object.hasOwn(pane, 'harness');
  if (hasHarness === Object.hasOwn(pane, 'command')) fail(`${what} needs exactly one of "harness" or "command".`);
  if (hasHarness) {
    if (!harnessIds.has(pane.harness)) fail(`${what}: ${shown(pane.harness)} is not a known harness ID (see 'hm status').`);
    return { position: pane.position, kind: 'harness', id: pane.harness };
  }
  if (typeof pane.command !== 'string' || !Object.hasOwn(PANE_COMMANDS, pane.command)) {
    fail(`${what}: ${shown(pane.command)} is not an allowed command (allowed: ${Object.keys(PANE_COMMANDS).join(', ')}).`);
  }
  return { position: pane.position, kind: 'command', id: pane.command };
}

function parseLayout(name, raw, harnessIds) {
  const what = `Layout "${name}"`;
  const layout = requireObject(raw, what);
  rejectUnknownKeys(layout, ['description', 'panes'], what);
  if (layout.description !== undefined && typeof layout.description !== 'string') {
    fail(`${what}: "description" must be a string.`);
  }
  if (!Array.isArray(layout.panes)) fail(`${what}: "panes" must be an array.`);
  const byPosition = new Map();
  for (const rawPane of layout.panes) {
    const pane = parsePane(rawPane, `${what} pane`, harnessIds);
    if (byPosition.has(pane.position)) fail(`${what} has more than one "${pane.position}" pane.`);
    byPosition.set(pane.position, pane);
  }
  if (!byPosition.has('main')) fail(`${what} needs a pane with position "main".`);
  return {
    description: String(layout.description || '').replace(/[\x00-\x1f\x7f-\x9f]+/g, ' ').slice(0, 200),
    panes: PANE_POSITIONS.filter((p) => byPosition.has(p)).map((p) => byPosition.get(p)),
  };
}

/**
 * Parse and strictly validate workspace config text. Anything outside the schema is rejected.
 *
 * @param {string} text
 * @param {{ catalog?: readonly any[] }} [opts]
 */
export function parseWorkspaceConfig(text, opts = {}) {
  let json;
  try {
    json = JSON.parse(String(text).replace(/^﻿/, ''));
  } catch {
    fail(`${WORKSPACE_CONFIG_FILENAME} is not valid JSON.`);
  }
  const root = requireObject(json, WORKSPACE_CONFIG_FILENAME);
  rejectUnknownKeys(root, ['version', 'default', 'layouts'], WORKSPACE_CONFIG_FILENAME);
  if (root.version !== 1) fail('"version" must be 1.');
  const harnessIds = new Set((opts.catalog || HARNESS_CATALOG).map((h) => h.id));
  const layouts = new Map();
  for (const [name, raw] of Object.entries(requireObject(root.layouts, '"layouts"'))) {
    if (!LAYOUT_NAME_RE.test(name)) fail(`Invalid layout name ${shown(name)} (use a-z, 0-9, "-", "_").`);
    layouts.set(name, parseLayout(name, raw, harnessIds));
  }
  if (root.default !== undefined && !layouts.has(root.default)) {
    fail(`"default" names a layout that is not in "layouts": ${shown(root.default)}.`);
  }
  return { default: /** @type {string | null} */ (root.default ?? null), layouts };
}

export const BUILTIN_LAYOUTS = parseWorkspaceConfig(
  JSON.stringify({
    version: 1,
    layouts: {
      pair: {
        description: 'Claude Code left, Codex right, hm below',
        panes: [
          { position: 'main', harness: 'claude' },
          { position: 'right', harness: 'codex' },
          { position: 'bottom', command: 'hm' },
        ],
      },
      solo: {
        description: 'Claude Code left, a shell right',
        panes: [
          { position: 'main', harness: 'claude' },
          { position: 'right', command: 'shell' },
        ],
      },
    },
  })
).layouts;

/** Directories to search: `startDir` up to its git root, or only `startDir` outside a repository. */
function searchDirs(startDir) {
  const dirs = [];
  let dir = path.resolve(startDir);
  // Walk the physical tree: the parents of a symlink are not the parents of its target
  try {
    dir = fs.realpathSync(dir);
  } catch {
    // Fall back to resolved path when realpath fails.
  }
  for (;;) {
    dirs.push(dir);
    if (fs.existsSync(path.join(dir, '.git'))) return dirs;
    const parent = path.dirname(dir);
    if (parent === dir) return dirs.slice(0, 1);
    dir = parent;
  }
}

/** True when the path is a symlink or junction (also a dangling one). */
function isLink(filePath) {
  try {
    fs.readlinkSync(filePath);
    return true;
  } catch {
    return false;
  }
}

/** Read one regular file through a single descriptor; `null` when it does not exist. */
function readConfigFile(filePath) {
  const notRegular = `${WORKSPACE_CONFIG_FILENAME} must be a regular file (not a link or a directory).`;
  // Windows has no O_NOFOLLOW: refuse a link before the open can follow it (for example to a share)
  if (!fs.constants.O_NOFOLLOW && isLink(filePath)) fail(notRegular);
  let fd;
  try {
    // O_NONBLOCK: a FIFO with this name must not hang the open
    fd = fs.openSync(filePath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0));
  } catch (err) {
    const code = /** @type {any} */ (err)?.code;
    if (code === 'ENOENT') return null;
    if (code === 'ELOOP') fail(notRegular);
    fail(`Cannot read ${WORKSPACE_CONFIG_FILENAME} (${code || 'unknown error'}).`);
  }
  try {
    const st = fs.fstatSync(fd, { bigint: true });
    if (!st.isFile()) fail(notRegular);
    if (!fs.constants.O_NOFOLLOW) {
      // The opened file must still be the directory entry, not the target of a link swapped in
      const entry = fs.lstatSync(filePath, { bigint: true });
      if (entry.isSymbolicLink() || entry.ino !== st.ino) fail(notRegular);
    }
    const buf = Buffer.alloc(MAX_CONFIG_BYTES + 1);
    let length = 0;
    let read = 0;
    do {
      read = fs.readSync(fd, buf, length, buf.length - length, null);
      length += read;
    } while (read > 0 && length < buf.length);
    if (length > MAX_CONFIG_BYTES) fail(`${WORKSPACE_CONFIG_FILENAME} is larger than ${MAX_CONFIG_BYTES / 1024} KiB.`);
    return buf.toString('utf8', 0, length);
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Load the repo workspace config that applies to `startDir`. `root` is the directory the panes
 * start in: the one that holds the config, or `startDir` when there is none.
 *
 * Reads an untrusted repo file: single descriptor, no symlinks, size cap, strict schema.
 *
 * @param {string} startDir
 * @param {{ catalog?: readonly any[] }} [opts]
 */
export function loadRepoWorkspaceConfig(startDir, opts = {}) {
  for (const dir of searchDirs(startDir)) {
    const filePath = path.join(dir, WORKSPACE_CONFIG_FILENAME);
    const text = readConfigFile(filePath);
    if (text !== null) return { root: dir, path: filePath, config: parseWorkspaceConfig(text, opts) };
  }
  return { root: path.resolve(startDir), path: null, config: null };
}

/** All layouts visible from a repo; a repo layout hides a built-in one of the same name. */
export function listWorkspaceLayouts(repo) {
  const out = new Map();
  for (const [name, layout] of BUILTIN_LAYOUTS) out.set(name, { name, origin: 'builtin', ...layout });
  for (const [name, layout] of repo?.config?.layouts || []) out.set(name, { name, origin: 'repo', ...layout });
  return [...out.values()];
}

/**
 * Pick a layout: the given name, else the repo `default`, else the only repo layout, else `pair`.
 *
 * @param {string | null | undefined} name
 * @param {ReturnType<typeof loadRepoWorkspaceConfig>} repo
 */
export function resolveWorkspaceLayout(name, repo) {
  const repoLayouts = repo?.config?.layouts;
  const wanted = name || repo?.config?.default || (repoLayouts?.size === 1 ? [...repoLayouts.keys()][0] : null);
  if (!wanted && repoLayouts && repoLayouts.size > 1) {
    fail(`${WORKSPACE_CONFIG_FILENAME} has several layouts and no "default"; pass a layout name.`);
  }
  const all = listWorkspaceLayouts(repo);
  const found = all.find((l) => l.name === (wanted || 'pair'));
  if (!found) {
    fail(`Unknown workspace layout ${shown(wanted)}. Available: ${all.map((l) => l.name).join(', ')}.`);
  }
  return found;
}
