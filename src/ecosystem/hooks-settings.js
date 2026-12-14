/**
 * Shared parser for `settings.json`-style hook maps (Claude Code and Gemini CLI, #635):
 * `{ hooks: { <Event>: [ { matcher, hooks: [ { type, command } ] } ] } }`.
 */
import path from 'node:path';
import { detectBrokenHookScript, withHookVars } from './hook-command-check.js';
import {
  canonicalizeForFingerprint,
  hashTextNormalized,
  readJsonBoundedSafe,
  redactHookDisplayText,
  sanitizeDisplayUrl,
} from './shared.js';

// Keep the original hook and its enclosing matcher settings private. An edit must
// match both at the recorded position, even if the file changed since the scan.
export function hookEditRef(entryIndex, hookIndex, entry, hook) {
  const context = hookIndex === null ? null : Object.fromEntries(Object.entries(entry).filter(([key]) => key !== 'hooks'));
  const identity = JSON.stringify([context, hook], (_key, value) =>
    value && typeof value === 'object' && !Array.isArray(value)
      ? Object.fromEntries(Object.keys(value).sort().map((key) => [key, value[key]]))
      : value);
  return { entryIndex, hookIndex, signature: hashTextNormalized(identity) };
}

const NOT_BROKEN = Object.freeze({ broken: false, issue: null });

/**
 * Walk one settings object's `hooks` map and push one item per hook entry.
 *
 * @param {{
 *   hooksObj: any, harness: string, scope: string, settingsPath: string,
 *   disableAll?: boolean, reservedKeys?: Set<string>, disabledNames?: Set<string>,
 *   checkCommand: (cmd: string) => { broken: boolean, issue: string | null },
 *   pushItem: (entry: object, rawSig?: string | null) => void,
 * }} params
 */
export function collectSettingsHooks({
  hooksObj,
  harness,
  scope,
  settingsPath,
  disableAll = false,
  reservedKeys = null,
  disabledNames = null,
  checkCommand,
  pushItem,
}) {
  if (!hooksObj || typeof hooksObj !== 'object' || Array.isArray(hooksObj)) return;
  for (const [event, rawEntries] of Object.entries(hooksObj)) {
    if (reservedKeys && reservedKeys.has(event)) continue;
    const list = Array.isArray(rawEntries) ? rawEntries : [rawEntries];
    let idx = 0;
    for (const [entryIndex, entry] of list.entries()) {
      if (!entry) continue;
      if (typeof entry === 'string') {
        const enabled = !disableAll;
        const check = enabled ? checkCommand(entry) : NOT_BROKEN;
        pushItem(
          {
            id: `hook:${harness}:${scope}:${event}:${++idx}`,
            kind: 'hook',
            editRef: hookEditRef(entryIndex, null, entry, entry),
            type: 'command',
            harness,
            name: event,
            event,
            matcher: null,
            scope,
            path: settingsPath,
            command: redactHookDisplayText(entry),
            enabled,
            broken: check.broken,
            issue: check.issue,
          },
          hashTextNormalized(`${harness}:hook:${event}:${enabled}:${entry}`)
        );
        continue;
      }
      if (typeof entry !== 'object') continue;
      const matcher = typeof entry.matcher === 'string' && entry.matcher.trim() ? entry.matcher.trim() : null;
      const nestedHooks = Array.isArray(entry.hooks) ? entry.hooks : [entry];
      for (const [i, h] of nestedHooks.entries()) {
        if (!h) continue;
        const hookName = typeof h === 'object' && typeof h.name === 'string' ? h.name.trim() : '';
        const enabled =
          !disableAll &&
          entry.enabled !== false &&
          entry.disabled !== true &&
          !(hookName && disabledNames && disabledNames.has(hookName)) &&
          (typeof h !== 'object' || (h.enabled !== false && h.disabled !== true));
        const explicitType =
          typeof h === 'object' && typeof h.type === 'string' && h.type.trim() ? h.type.trim().toLowerCase() : null;
        const hookType =
          explicitType ||
          (typeof h === 'object' && typeof h.prompt === 'string' && !h.command && !h.url
            ? 'prompt'
            : typeof h === 'object' && typeof h.url === 'string' && !h.command
              ? 'http'
              : 'command');

        if (hookType === 'prompt' || hookType === 'agent') {
          const hookFingerprint = JSON.stringify(canonicalizeForFingerprint(h));
          pushItem(
            {
              id: `hook:${harness}:${scope}:${event}:${matcher || 'any'}:${++idx}`,
              kind: 'hook',
              editRef: hookEditRef(entryIndex, Array.isArray(entry.hooks) ? i : null, entry, h),
              type: hookType,
              harness,
              name: matcher ? `${event} (${matcher})` : event,
              event,
              matcher,
              scope,
              path: settingsPath,
              command: null,
              enabled,
              broken: false,
              issue: null,
            },
            hashTextNormalized(`${harness}:hook:${event}:${matcher || ''}:${hookType}:${enabled}:${hookFingerprint}`)
          );
          continue;
        }

        const isUrl = typeof h === 'object' && typeof h.url === 'string' && !h.command;
        const rawOriginal =
          typeof h === 'string' ? h : typeof h.command === 'string' ? h.command : isUrl ? h.url : null;
        const rawCmd = isUrl ? sanitizeDisplayUrl(h.url) : rawOriginal;
        if (!rawCmd) continue;
        const check = !enabled || isUrl ? NOT_BROKEN : checkCommand(rawCmd);
        pushItem(
          {
            id: `hook:${harness}:${scope}:${event}:${matcher || 'any'}:${++idx}`,
            kind: 'hook',
            editRef: hookEditRef(entryIndex, Array.isArray(entry.hooks) ? i : null, entry, h),
            type: hookType,
            harness,
            name: matcher ? `${event} (${matcher})` : event,
            event,
            matcher,
            scope,
            path: settingsPath,
            command: redactHookDisplayText(rawCmd),
            enabled,
            broken: check.broken,
            issue: check.issue,
          },
          // Hash the whole definition (timeout, headers, ...) so hooks that only share a command are not "identical".
          // The hash is never displayed, so secrets in the definition stay private.
          hashTextNormalized(
            `${harness}:hook:${event}:${matcher || ''}:${hookType}:${enabled}:${
              typeof h === 'object' ? JSON.stringify(canonicalizeForFingerprint(h)) : rawOriginal || rawCmd
            }`
          )
        );
      }
    }
  }
}

/**
 * Collect string values from a settings `env` block across layers (later layers win).
 *
 * @param {Array<{ obj: any }>} layers
 * @returns {Record<string, string>}
 */
export function mergeSettingsEnv(layers) {
  /** @type {Record<string, string>} */
  const out = {};
  for (const layer of layers) {
    const env = layer?.obj?.env;
    if (!env || typeof env !== 'object' || Array.isArray(env)) continue;
    for (const [k, v] of Object.entries(env)) {
      if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(k) && typeof v === 'string') out[k] = v;
    }
  }
  return out;
}

export const GEMINI_RESERVED_HOOK_KEYS = new Set(['enabled', 'disabled', 'notifications']);

export function geminiHookEnablement(layers) {
  let enabledAll = true;
  let disableAllHooks = false;
  const disabledNames = new Set();
  for (const layer of layers) {
    const obj = layer.obj;
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) continue;
    if (typeof obj.disableAllHooks === 'boolean') disableAllHooks = obj.disableAllHooks;
    for (const cfg of [obj.hooks, obj.hooksConfig]) {
      if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) continue;
      if (typeof cfg.enabled === 'boolean') enabledAll = cfg.enabled;
      if (Array.isArray(cfg.disabled)) {
        for (const n of cfg.disabled) if (typeof n === 'string' && n.trim()) disabledNames.add(n.trim());
      }
    }
  }
  return { enabledAll: enabledAll && !disableAllHooks, disabledNames };
}

/**
 * Gemini CLI hooks: `~/.gemini/settings.json` and `<cwd>/.gemini/settings.json`.
 * Honors `hooksConfig.enabled` / `hooksConfig.disabled` and the legacy `hooks.enabled` / `hooks.disabled` keys.
 *
 * @param {{ home: string, workDir: string, hasDistinctWorkspace: boolean,
 *   ctx: any, pushItem: (entry: object, rawSig?: string | null) => void }} params
 */
export function scanGeminiHooks({ home, workDir, hasDistinctWorkspace, ctx, pushItem }) {
  const layers = [
    { path: path.join(home, '.gemini', 'settings.json'), scope: 'Global' },
    ...(hasDistinctWorkspace ? [{ path: path.join(workDir, '.gemini', 'settings.json'), scope: 'Workspace' }] : []),
  ].map((layer) => ({ ...layer, obj: readJsonBoundedSafe(layer.path) }));

  const { enabledAll, disabledNames } = geminiHookEnablement(layers);

  const geminiDir = path.join(home, '.gemini');
  const geminiCtx = withHookVars(ctx, { GEMINI_SESSION_ID: null, GEMINI_CWD: null });
  for (const layer of layers) {
    const obj = layer.obj;
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) continue;
    const baseDir = layer.scope === 'Workspace' ? workDir : geminiDir;
    collectSettingsHooks({
      hooksObj: obj.hooks,
      harness: 'gemini',
      scope: layer.scope,
      settingsPath: layer.path,
      disableAll: !enabledAll,
      reservedKeys: GEMINI_RESERVED_HOOK_KEYS,
      disabledNames,
      checkCommand: (cmd) =>
        detectBrokenHookScript(cmd, { homeDir: home, baseDir, workDir, scope: layer.scope, ctx: geminiCtx }),
      pushItem,
    });
  }
}
