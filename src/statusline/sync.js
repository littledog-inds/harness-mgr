// `hm statusline sync`: render one canonical statusline into each detected harness's native
// config, with drift detection, a pre-mutation backup (#259), and atomic 0600 writes (#667).

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isPathInsideDir, writeFileAtomic } from '../fs-safe.js';
import {
  buildSyncDiffPreview,
  createSyncPreMutationBackup,
  normalizeBaselineKey,
  readFileUtf8Safe,
  sha256Hex,
  writeManagedFileAtomic,
} from '../sync/drift-store.js';
import {
  OPENCODE_FOOTER_SEGMENTS,
  buildClaudeStatuslineCommand,
  mapSegmentsToHarness,
  resolveCanonicalStatusline,
  resolveStatuslineConfigDir,
  saveCanonicalStatusline,
} from './model.js';
import {
  getJsonPath,
  inspectCodexTomlStatusline,
  inspectHermesYamlStatusline,
  parseJsonSettings,
  setCodexTomlStatusline,
  setHermesYamlStatusline,
  setJsonPath,
} from './native.js';
import { STATUSLINE_HARNESSES, STATUSLINE_HARNESS_LABELS, resolveStatuslineLocations } from './scan.js';

export const STATUSLINE_SYNC_STATE_FILENAME = 'statusline-sync-state.json';
const STATE_SCHEMA_VERSION = 1;
const MAX_STATE_BYTES = 256 * 1024;

/**
 * Parse a `--targets` list into statusline harness ids.
 *
 * @param {string | string[] | null | undefined} raw
 * @returns {{ ok: boolean, targets?: string[] | null, error?: string }}
 */
export function resolveStatuslineSyncTargets(raw) {
  if (raw === null || raw === undefined || raw === '') return { ok: true, targets: null };
  const list = (Array.isArray(raw) ? raw : String(raw).split(',')).map((s) => String(s).trim().toLowerCase()).filter(Boolean);
  const alias = { 'claude-code': 'claude', 'gemini-cli': 'gemini', 'hermes-agent': 'hermes' };
  /** @type {string[]} */
  const out = [];
  /** @type {string[]} */
  const bad = [];
  for (const id of list) {
    const norm = alias[id] || id;
    if (STATUSLINE_HARNESSES.includes(norm)) {
      if (!out.includes(norm)) out.push(norm);
    } else {
      bad.push(id.slice(0, 32));
    }
  }
  if (bad.length > 0 || out.length === 0) {
    return { ok: false, error: `Unknown statusline target(s): ${bad.join(', ') || '(none)'}. Expected: ${STATUSLINE_HARNESSES.join(', ')}.` };
  }
  return { ok: true, targets: out };
}

function resolveStatePath(opts) {
  return path.join(resolveStatuslineConfigDir(opts), STATUSLINE_SYNC_STATE_FILENAME);
}

/** @returns {Record<string, { fragmentHash: string, updatedAt: string }>} */
function loadState(statePath) {
  const noFollow = typeof fs.constants.O_NOFOLLOW === 'number' ? fs.constants.O_NOFOLLOW : 0;
  const nonBlock = typeof fs.constants.O_NONBLOCK === 'number' ? fs.constants.O_NONBLOCK : 0;
  let fd = null;
  try {
    fd = fs.openSync(statePath, fs.constants.O_RDONLY | noFollow | nonBlock);
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.size > MAX_STATE_BYTES) return {};
    if (!noFollow) {
      const lst = fs.lstatSync(statePath);
      if (lst.isSymbolicLink() || !lst.isFile() || lst.dev !== st.dev || lst.ino !== st.ino) return {};
    }
    const buf = Buffer.alloc(MAX_STATE_BYTES + 1);
    let len = 0;
    for (let n; len < buf.length && (n = fs.readSync(fd, buf, len, buf.length - len, null)) > 0; ) len += n;
    if (len > MAX_STATE_BYTES) return {};
    const obj = JSON.parse(buf.toString('utf8', 0, len));
    if (!obj || typeof obj !== 'object' || typeof obj.entries !== 'object' || !obj.entries) return {};
    /** @type {Record<string, any>} */
    const out = {};
    for (const [k, v] of Object.entries(obj.entries)) {
      if (v && typeof v === 'object' && typeof v.fragmentHash === 'string' && /^[a-f0-9]{64}$/.test(v.fragmentHash)) {
        out[k] = { fragmentHash: v.fragmentHash, updatedAt: typeof v.updatedAt === 'string' ? v.updatedAt : '' };
      }
    }
    return out;
  } catch {
    return {};
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {}
    }
  }
}

/**
 * @feature config-writes
 * @boundary Atomically writes statusline-sync-state.json (fragment hashes only) with mode 0600.
 */
function saveState(statePath, entries) {
  const body = { schemaVersion: STATE_SCHEMA_VERSION, entries };
  writeFileAtomic(statePath, `${JSON.stringify(body, null, 2)}\n`, { mode: 0o600, mkdir: true, fsync: true, tmpPrefix: '.hm-statusline' });
}

const stateKey = (harness, filePath) => `${harness}:${normalizeBaselineKey(path.resolve(filePath))}`;
const fragmentHash = (fragment) => sha256Hex(JSON.stringify(fragment ?? null));

/** Display a path with the home directory shortened to `~`. */
export function displayStatuslinePath(p, homeDir = os.homedir()) {
  if (typeof p !== 'string') return '';
  const home = path.resolve(homeDir);
  if (p === home) return '~';
  return isPathInsideDir(p, home) ? `~${path.sep}${path.relative(home, p)}` : p;
}

/**
 * Compute the current fragment, desired fragment, and rewritten content for one target.
 *
 * @param {{ harness: string, format: string, path: string }} loc
 * @param {string | null} text Current file text (null when the file does not exist).
 * @param {{ segments: string[], command: string | null }} canonical
 * @returns {{ ok: boolean, code?: string, error?: string, current?: any, desired?: any, content?: () => { ok: boolean, content?: string, code?: string, error?: string }, unsupported?: string[], warnings?: string[], skip?: string | null }}
 */
export function planStatuslineTarget(loc, text, canonical) {
  /** @type {string[]} */
  const warnings = [];
  if (loc.format.endsWith('-json')) {
    const parsed = parseJsonSettings(text);
    if (!parsed.ok) return { ok: false, code: 'PARSE_ERROR', error: `${path.basename(loc.path)} is ${parsed.error}.` };
    const obj = parsed.obj;
    if (loc.format === 'claude-json') {
      const cur = obj.statusLine;
      const curCmd = typeof cur === 'string' ? cur : typeof cur?.command === 'string' ? cur.command : null;
      const command = buildClaudeStatuslineCommand(canonical);
      const base = cur && typeof cur === 'object' && !Array.isArray(cur) ? { ...cur } : { padding: 0 };
      const value = { ...base, type: 'command', command };
      if (base.enabled === false) delete value.enabled;
      if (base.disabled === true) delete value.disabled;
      if (obj.disableAllHooks === true) warnings.push('`disableAllHooks` is true in this file, so Claude Code will not run the statusline.');
      return {
        ok: true,
        current: curCmd === null ? null : { command: curCmd },
        desired: { command },
        content: () => setJsonPath(text, ['statusLine'], value),
        unsupported: [],
        warnings,
        skip: null,
      };
    }
    if (loc.format === 'gemini-json') {
      const { items, unsupported } = mapSegmentsToHarness('gemini', canonical.segments);
      const cur = getJsonPath(obj, ['ui', 'footer', 'items']);
      if (getJsonPath(obj, ['ui', 'hideFooter']) === true) warnings.push('`ui.hideFooter` is true, so Gemini CLI hides the footer.');
      return {
        ok: true,
        current: Array.isArray(cur) ? { items: cur } : null,
        desired: { items },
        content: () => setJsonPath(text, ['ui', 'footer', 'items'], items),
        unsupported,
        warnings,
        skip: items.length === 0 ? 'no canonical segment maps to a Gemini CLI footer item' : null,
      };
    }
    const show = canonical.segments.some((s) => OPENCODE_FOOTER_SEGMENTS.includes(s));
    const cur = getJsonPath(obj, ['mini', 'footer']);
    return {
      ok: true,
      current: cur === 'show' || cur === 'hide' ? { footer: cur } : null,
      desired: { footer: show ? 'show' : 'hide' },
      content: () => setJsonPath(text, ['mini', 'footer'], show ? 'show' : 'hide'),
      unsupported: canonical.segments.filter((s) => !OPENCODE_FOOTER_SEGMENTS.includes(s)),
      warnings,
      skip: null,
    };
  }
  if (loc.format === 'codex-toml') {
    const { items, unsupported } = mapSegmentsToHarness('codex', canonical.segments);
    const info = inspectCodexTomlStatusline(text || '');
    if (info.provider?.server) warnings.push('`tui.status_line_provider` selects an MCP provider, which overrides `status_line`.');
    return {
      ok: true,
      current: info.statusLine ? { items: info.statusLine.items } : null,
      desired: { items },
      content: () => setCodexTomlStatusline(text, items),
      unsupported,
      warnings,
      skip: items.length === 0 ? 'no canonical segment maps to a Codex status line item' : null,
    };
  }
  const { items, unsupported } = mapSegmentsToHarness('hermes', canonical.segments);
  const info = inspectHermesYamlStatusline(text || '');
  return {
    ok: true,
    current: Array.isArray(info.fields) ? { items: info.fields } : null,
    desired: { items },
    content: () => setHermesYamlStatusline(text, items),
    unsupported,
    warnings,
    skip: items.length === 0 ? 'no canonical segment maps to a Hermes status bar field' : null,
  };
}

/**
 * Plan (and unless `dryRun`, apply) a canonical statusline across harnesses.
 *
 * @param {{
 *   homeDir?: string, env?: Record<string, string | undefined>, configDir?: string, backupDir?: string,
 *   codexHome?: string, hermesHome?: string, xdgConfigHome?: string,
 *   segments?: string | string[] | null, preset?: string | null, sourcePath?: string | null,
 *   targets?: string | string[] | null, dryRun?: boolean, onDrift?: string | null,
 *   signal?: AbortSignal | null, diffWidth?: number | null,
 * }} [opts]
 * @feature config-writes
 * @boundary Rewrites only the statusline key of harness configs after a pre-mutation backup, hash-guarded and atomic with mode 0600; refuses symlinked targets.
 */
export async function syncStatuslines(opts = {}) {
  const dryRun = Boolean(opts.dryRun);
  const fail = (code, error, exitCode = code === 'INVALID_OPTION' ? 2 : 1, extra = {}) => ({
    ok: false, dryRun, code, error, exitCode, canonical: null, operations: [], backup: null, canonicalSaved: null, warnings: [], ...extra,
  });

  const onDrift = opts.onDrift ? String(opts.onDrift).trim().toLowerCase() : null;
  if (onDrift && onDrift !== 'keep-local' && onDrift !== 'overwrite') {
    return fail('INVALID_OPTION', '`hm statusline sync` supports `--on-drift keep-local` or `--on-drift overwrite`.');
  }
  const tgt = resolveStatuslineSyncTargets(opts.targets);
  if (!tgt.ok) return fail('INVALID_OPTION', tgt.error);
  const canon = resolveCanonicalStatusline(opts);
  if (!canon.ok) return fail(canon.code, canon.error, canon.code === 'INVALID_OPTION' ? 2 : 1);
  const canonical = canon.canonical;
  const canonicalInfo = { segments: canonical.segments, preset: canonical.preset, command: canonical.command, origin: canon.origin, path: canon.path };

  const homeDir = opts.homeDir ? path.resolve(opts.homeDir) : os.homedir();
  const statePath = resolveStatePath(opts);
  const state = loadState(statePath);
  /** @type {string[]} */
  const warnings = [];

  const locations = resolveStatuslineLocations({ ...opts, cwd: null }).filter((l) => l.primary && l.scope === 'Global');
  /** @type {any[]} */
  const operations = [];
  for (const loc of locations) {
    if (tgt.targets && !tgt.targets.includes(loc.harness)) continue;
    const label = STATUSLINE_HARNESS_LABELS[loc.harness];
    const op = {
      harness: loc.harness,
      label,
      path: loc.path,
      relPath: displayStatuslinePath(loc.path, homeDir),
      rootDir: loc.rootDir,
      status: 'unchanged',
      appliedAction: null,
      reason: '',
      unsupportedSegments: [],
      warnings: [],
      current: null,
      desired: null,
      diff: null,
      _content: null,
      _expectedHash: undefined,
      _desiredHash: null,
    };
    let rootOk = false;
    try {
      rootOk = fs.statSync(loc.rootDir).isDirectory();
    } catch {}
    if (!rootOk) {
      if (tgt.targets) {
        op.status = 'skipped';
        op.reason = `${label} is not detected (${displayStatuslinePath(loc.rootDir, homeDir)} does not exist).`;
        operations.push(op);
      }
      continue;
    }
    const read = readFileUtf8Safe(loc.path);
    if (!read.ok) {
      op.status = 'error';
      op.reason = read.code === 'ELOOP' ? `${op.relPath} is a symlink; sync refuses to write through it. Edit its target instead.` : read.error || 'unreadable';
      operations.push(op);
      continue;
    }
    const text = read.exists ? read.content : null;
    const plan = planStatuslineTarget(loc, text, canonical);
    if (!plan.ok) {
      op.status = 'error';
      op.reason = plan.error;
      operations.push(op);
      continue;
    }
    op.current = plan.current;
    op.desired = plan.desired;
    op.unsupportedSegments = plan.unsupported;
    op.warnings = plan.warnings;
    if (loc.harness === 'claude') {
      const localSettings = readFileUtf8Safe(path.join(loc.rootDir, 'settings.local.json'));
      const localParsed = localSettings.ok && localSettings.exists ? parseJsonSettings(localSettings.content) : null;
      if (localParsed?.ok && localParsed.obj.statusLine) {
        op.warnings.push('`settings.local.json` also sets `statusLine` and takes precedence over `settings.json`.');
      }
    }
    if (plan.skip) {
      op.status = 'skipped';
      op.reason = plan.skip;
      operations.push(op);
      continue;
    }
    const desiredHash = fragmentHash(plan.desired);
    const currentHash = plan.current ? fragmentHash(plan.current) : null;
    const baseline = state[stateKey(loc.harness, loc.path)] || null;
    op._desiredHash = desiredHash;
    if (currentHash === desiredHash) {
      op.status = 'unchanged';
      op.reason = 'Already matches the canonical statusline.';
      operations.push(op);
      continue;
    }
    if (currentHash === null) {
      op.status = 'create';
      op.reason = 'No statusline configured; will add it.';
    } else if (baseline && baseline.fragmentHash === currentHash) {
      op.status = 'update';
      op.reason = 'Last synced by hm; the canonical statusline changed.';
    } else {
      op.status = 'drift';
      op.reason = baseline
        ? 'The statusline was edited after the last sync.'
        : 'A statusline that hm did not write is already configured.';
    }
    const rendered = plan.content();
    if (!rendered.ok) {
      op.status = 'error';
      op.reason = rendered.error;
      operations.push(op);
      continue;
    }
    op._content = rendered.content;
    op._expectedHash = read.exists ? read.sha256 : null;
    op.diff = buildSyncDiffPreview({ targetLabel: op.relPath, currentContent: text, desiredContent: rendered.content, width: opts.diffWidth || null });
    operations.push(op);
  }

  const drifted = operations.filter((o) => o.status === 'drift');
  const errors = operations.filter((o) => o.status === 'error');
  const publicOps = () => operations.map(({ _content, _expectedHash, _desiredHash, rootDir: _rootDir, ...rest }) => rest);
  const base = { dryRun, canonical: canonicalInfo, warnings, backup: null, canonicalSaved: null };

  if (dryRun) {
    return { ok: errors.length === 0, code: errors.length ? 'SYNC_ERRORS' : null, error: errors.length ? `${errors.length} target(s) cannot be synced.` : null, exitCode: errors.length ? 1 : 0, ...base, operations: publicOps() };
  }
  if (drifted.length > 0 && !onDrift) {
    return {
      ok: false,
      code: 'DRIFT_CONFLICT',
      error: `${drifted.length} target(s) have a statusline that hm did not write: ${drifted.map((o) => o.label).join(', ')}. Nothing was changed.`,
      exitCode: 1,
      ...base,
      operations: publicOps(),
    };
  }
  for (const op of drifted) {
    if (onDrift === 'keep-local') {
      op.status = 'kept-local';
      op.appliedAction = 'kept-local';
      op.reason = 'Kept the local statusline (`--on-drift keep-local`).';
      op._content = null;
    }
  }

  const toWrite = operations.filter((o) => o._content !== null && ['create', 'update', 'drift'].includes(o.status));
  if (opts.signal?.aborted) return fail('ABORT_ERR', 'Sync cancelled before writing.', 130, { canonical: canonicalInfo, operations: publicOps() });

  // #259: back up every existing file before the first write; abort on any backup failure.
  const existing = toWrite.filter((o) => o._expectedHash);
  if (existing.length > 0) {
    /** @type {Map<string, string[]>} */
    const groups = new Map();
    for (const o of existing) {
      const root = isPathInsideDir(o.path, homeDir) ? homeDir : o.rootDir;
      groups.set(root, [...(groups.get(root) || []), o.path]);
    }
    const snapshots = [];
    let count = 0;
    for (const [root, files] of groups) {
      const res = await createSyncPreMutationBackup('statusline-sync', files, {
        projectRoot: root,
        note: 'Pre-mutation backup before hm statusline sync',
        ...(opts.configDir ? { configDir: opts.configDir } : {}),
        ...(opts.backupDir ? { backupDir: opts.backupDir } : {}),
        ...(opts.signal ? { signal: opts.signal } : {}),
      });
      if (!res.ok) {
        return { ok: false, code: res.code || 'BACKUP_FAILED', error: `${res.error || 'Pre-mutation backup failed.'} No statusline was changed.`, exitCode: 1, ...base, operations: publicOps() };
      }
      if (res.snapshotId) snapshots.push(res.snapshotId);
      count += res.backedUpCount || 0;
    }
    base.backup = { snapshotId: snapshots[0] || null, snapshotIds: snapshots, backedUpCount: count };
  }

  const nowIso = new Date().toISOString();
  for (const op of toWrite) {
    if (opts.signal?.aborted) break;
    const res = writeManagedFileAtomic(op.rootDir, op.path, op._content, {
      expectedHash: op._expectedHash,
      mode: 0o600,
      preserveMode: false,
      tmpPrefix: '.hm-statusline',
      signal: opts.signal || null,
    });
    if (!res.ok) {
      op.status = 'error';
      op.reason = res.code === 'CONCURRENT_MODIFICATION' || /changed|modif/i.test(res.error || '')
        ? `${op.relPath} changed while syncing; nothing was written to it. Re-run the sync.`
        : res.error || 'write failed';
      continue;
    }
    op.appliedAction = op.status === 'create' ? 'created' : op.status === 'drift' ? 'overwritten' : 'updated';
    op.reason = '';
    state[stateKey(op.harness, op.path)] = { fragmentHash: op._desiredHash, updatedAt: nowIso };
  }
  for (const op of operations) {
    if (op.status === 'unchanged' && op._desiredHash) {
      state[stateKey(op.harness, op.path)] = { fragmentHash: op._desiredHash, updatedAt: nowIso };
    }
  }
  try {
    saveState(statePath, state);
  } catch (err) {
    warnings.push(`Could not save the statusline sync state (${err?.code || 'error'}); the next sync may report drift.`);
  }
  if (canon.origin === 'preset' || canon.origin === 'segments' || canon.origin === 'source' || canon.origin === 'default') {
    try {
      base.canonicalSaved = saveCanonicalStatusline(canonical, opts);
    } catch (err) {
      warnings.push(`Could not save the canonical statusline (${err?.code || 'error'}).`);
    }
  }

  const failed = operations.filter((o) => o.status === 'error');
  return {
    ok: failed.length === 0,
    code: failed.length ? 'SYNC_ERRORS' : null,
    error: failed.length ? `${failed.length} target(s) could not be synced: ${failed.map((o) => o.label).join(', ')}.` : null,
    exitCode: failed.length ? 1 : 0,
    ...base,
    operations: publicOps(),
  };
}
