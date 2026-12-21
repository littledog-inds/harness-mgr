import { randomUUID } from 'node:crypto';
import { snapshotBeforeMutation } from '../auto-backup.js';
import { sha256Hex } from '../clone/bundle.js';
import { computeRedactedLineDiff, renderUnifiedDiff } from '../diff.js';
import { assertRemoteControlEnabled, readRemoteControlConfig } from './policy.js';
import { planArtifact } from './push-artifact.js';
import { artifactPath, checkText, json, pushRoots, readArtifact, requireSafe, writeArtifact } from './push-files.js';

export const PUSH_SCHEMAS = {
  'push.preview': {
    type: 'object', required: ['selector', 'bundle', 'onDrift'], additionalProperties: false,
    properties: {
      selector: { type: 'string', maxLength: 128 },
      bundle: { type: 'string', maxLength: 240 * 1024 },
      onDrift: { type: 'string', enum: ['refuse', 'keep-local', 'overwrite'] },
    },
  },
  'push.apply': {
    type: 'object', required: ['previewId'], additionalProperties: false,
    properties: { previewId: { type: 'string', maxLength: 36 } },
  },
};

function previewDiff(item, roots) {
  const label = item.key.replace(/^\$(HOME|CODEX_HOME|HM_CONFIG)\//, (_, root) =>
    root === 'HOME' ? '~/' : root === 'CODEX_HOME' ? '~/.codex/'
      : roots.platform === 'win32' ? '~/AppData/Local/harness-mgr/' : '~/.config/harness-mgr/');
  let oldText = item.oldText ?? item.before ?? '';
  try {
    checkText(oldText, item.key);
  } catch {
    oldText = '[redacted local content]';
  }
  const diff = computeRedactedLineDiff(oldText, item.newText ?? item.after, { filePath: item.key, homeDir: roots.$HOME });
  const lines = renderUnifiedDiff(diff, { leftLabel: label, rightLabel: label, changesOnly: true });
  if (item.trackMode && item.mode !== item.currentMode) {
    lines.unshift('mode ' + (item.before === null ? 'new' : item.currentMode.toString(8)) + ' -> ' + item.mode.toString(8));
  }
  return lines.join('\n');
}

function planPush({ selector, bundle, onDrift }, roots, env) {
  requireSafe(['refuse', 'keep-local', 'overwrite'].includes(onDrift));
  const items = planArtifact(selector, bundle, roots, env);
  const file = artifactPath(roots, '$HM_CONFIG/remote-push/' + sha256Hex(selector) + '.json');
  const state = readArtifact(file);
  const baseline = JSON.parse(state.raw ?? '{}');
  requireSafe(baseline && typeof baseline === 'object' && !Array.isArray(baseline));
  const digest = (item, text, mode) => sha256Hex(item.trackMode ? mode + ':' + text : text);
  const content = json(Object.fromEntries(items.map((item) => [item.key, digest(item, item.after, item.mode)])));
  const changes = items.filter((i) => i.before !== i.after || (i.trackMode && i.mode !== i.currentMode));
  const drift = changes.some((i) => i.before === null ? Object.hasOwn(baseline, i.key)
    : baseline[i.key] !== digest(i, i.before, i.currentMode));
  const status = !changes.length && state.raw === content ? 'unchanged' : !drift || onDrift === 'overwrite' ? 'planned'
    : onDrift === 'keep-local' ? 'skipped' : 'conflict';
  const preview = {
    previewId: randomUUID(), status, drift, platform: roots.isWsl ? 'wsl' : roots.platform,
    requiredEnv: items.flatMap((i) => i.requiredEnv || []),
    diff: !changes.length && status === 'planned' ? 'Matching artifact. Record the initial drift baseline.' : changes.map((i) => previewDiff(i, roots)).join('\n'),
  };
  return { preview, changes, items, state: { ...state, file, content, mode: 0o600 } };
}

function checkUnchanged(items) {
  for (const item of items) {
    const current = readArtifact(item.file);
    requireSafe(current.id === item.id && current.hash === item.hash && (!item.trackMode || current.mode === item.currentMode));
  }
}

/**
 * @feature remote-control
 * @feature config-writes
 * @boundary Requires a single-use preview, target drift policy, pinned pre-mutation backup and atomic writes in an opt-in stdio session.
 * @param {Record<string,any>} opts
 * @returns {Record<string, (params: any, ctx: any) => Promise<any>>}
 */
export function createPushSession(opts) {
  const roots = pushRoots(opts);
  const readControl = opts.readControlConfig || readRemoteControlConfig;
  const revocation = readControl().remoteControlRevocation;
  const backup = opts.backup || snapshotBeforeMutation;
  let used = false;
  let pending;
  return {
    async 'push.preview'(params) {
      requireSafe(!used);
      used = true;
      pending = planPush(params, roots, opts.env || process.env);
      return pending.preview;
    },
    async 'push.apply'({ previewId }, { signal }) {
      const plan = pending;
      pending = null;
      requireSafe(opts.readonly === false && plan?.preview.status === 'planned' && previewId === plan.preview.previewId);
      const guard = () => {
        signal?.throwIfAborted();
        assertRemoteControlEnabled({ config: opts.config });
        requireSafe(readControl().remoteControlRevocation === revocation);
      };
      guard();
      const { changes, state, items } = plan;
      const targets = [...changes, state];
      checkUnchanged([...items, state]);
      const expectedFileIds = Object.fromEntries(targets.filter((i) => i.hash !== null)
        .map((i) => [i.file, { id: i.id, sha256: i.hash }]));
      const snapshot = await backup('remote-push', targets.map((i) => i.file), {
        homeDir: roots.$HOME, configDir: roots.$HM_CONFIG, extraAllowedRoots: [roots.$CODEX_HOME],
        // A computed default would suppress migration and locking of the legacy store.
        backupDir: opts.backupDir || (!opts.configDir && process.env.HM_BACKUP_DIR?.trim()) || undefined,
        expectedFileIds, signal,
      });
      requireSafe(snapshot.ok && (snapshot.backupId || !Object.keys(expectedFileIds).length));
      checkUnchanged([...items, state]);
      for (const item of targets) writeArtifact(item, guard);
      return { status: 'applied', backupId: snapshot.backupId };
    },
  };
}
