import fs from 'node:fs';
import path from 'node:path';
import { getCodexHome, normalizeFsPath } from '../platform.js';
import { formatRedactedCommandForLog } from '../updater.js';
import { hasDistinctWorkspaceDir, resolveWorkspaceCwd } from '../wsl-workspace.js';
import { createHookCheckContext, detectBrokenHookScript, withHookVars } from './hook-command-check.js';
import { annotateHookDuplicates } from './hook-duplicates.js';
import { resolveHermesHome, scanHermesHooks } from './hooks-hermes.js';
import { collectSettingsHooks, hookEditRef, mergeSettingsEnv, scanGeminiHooks } from './hooks-settings.js';
import {
  HOME,
  LOCAL_APPDATA,
  canonicalizeForFingerprint,
  MAX_ECO_READ_BYTES,
  hashTextNormalized,
  parseTomlStringArray,
  parseTomlStringValue,
  readEcosystemFileBoundedSafe,
  readJsonBoundedSafe,
  redactHookDisplayText,
  sanitizeDisplayUrl,
} from './shared.js';
import { parseSkillFrontmatter } from './skills.js';

export { detectBrokenHookScript } from './hook-command-check.js';

// Signature input for duplicate detection: the whole hook definition (timeout, matcher, ...), never displayed.
function hookSignatureBody(h, rawCmd) {
  return h && typeof h === 'object' ? JSON.stringify(canonicalizeForFingerprint(h)) : rawCmd;
}

function listMarkdownOrPluginFiles(dirPath, allowedExts = null, maxDepth = 2) {
  const results = [];
  function walk(cur, depth, prefix) {
    if (depth > maxDepth) return;
    let entries;
    try {
      entries = fs.readdirSync(cur, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (!entry.name || entry.name.startsWith('.')) continue;
      const full = path.join(cur, entry.name);
      if (entry.isDirectory()) {
        if (depth < maxDepth) {
          walk(full, depth + 1, prefix ? `${prefix}/${entry.name}` : entry.name);
        }
        continue;
      }
      if (!entry.isFile() && !entry.isSymbolicLink()) continue;
      if (allowedExts) {
        const ext = path.extname(entry.name).toLowerCase();
        if (!allowedExts.has(ext)) continue;
      }
      results.push({
        fullPath: full,
        relName: prefix ? `${prefix}/${entry.name}` : entry.name,
        fileName: entry.name,
      });
    }
  }
  walk(dirPath, 1, '');
  return results;
}

function parseCodexTomlHooksAndProfiles(text, filePath, homeDir, workDir, ctx = null, codexHome = null) {
  const entries = [];
  const checkCodexCmd = (cmd) =>
    detectBrokenHookScript(cmd, {
      homeDir,
      baseDir: workDir || homeDir,
      workDir,
      scope: 'Global',
      extraBaseDirs: codexHome ? [codexHome] : [],
      ctx,
    });
  if (typeof text !== 'string' || !text) return entries;
  const lines = text.split(/\r?\n/);
  let currentSection = null;
  let pendingHookSection = null;
  let hookIdx = 0;

  const flushPendingHook = () => {
    if (!pendingHookSection || !pendingHookSection.command) {
      pendingHookSection = null;
      return;
    }
    const { event, command, enabled } = pendingHookSection;
    const isEnabled = enabled !== false;
    const check = isEnabled
      ? checkCodexCmd(command)
      : { broken: false, issue: null };
    entries.push({
      id: `hook:codex:${event}:${++hookIdx}`,
      kind: 'hook',
      harness: 'codex',
      name: event,
      event,
      scope: 'Global',
      path: filePath,
      command: redactHookDisplayText(command),
      enabled: isEnabled,
      broken: check.broken,
      issue: check.issue,
      _rawSig: hashTextNormalized(`hook:${event}:${isEnabled}:${command}`),
    });
    pendingHookSection = null;
  };

  for (let lineIdx = 0; lineIdx < lines.length; lineIdx++) {
    const rawLine = lines[lineIdx];
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;

    const secMatch = line.match(/^\[\[?\s*([^\]\r\n]+?)\s*\]\]?$/);
    if (secMatch) {
      flushPendingHook();
      const secName = secMatch[1].trim();
      currentSection = secName;
      const profMatch = secName.match(/^profiles\.["']?([^"'\]]+)["']?$/i);
      if (profMatch) {
        entries.push({
          id: `hook:codex:profile:${profMatch[1]}`,
          kind: 'plugin',
          harness: 'codex',
          name: `profile:${profMatch[1]}`,
          event: 'profile',
          scope: 'Global',
          path: filePath,
          command: null,
          enabled: true,
          broken: false,
          issue: null,
        });
      } else if (/^hooks(?:\.|$)/i.test(secName)) {
        const ev = secName.includes('.') ? secName.split('.').slice(1).join('.') : 'hook';
        pendingHookSection = { event: ev, command: null, enabled: true };
      }
      continue;
    }

    // Top-level `notify = [...]` (single-line or multiline, escape-aware) or `notify = "..."` hook command
    if (!currentSection) {
      const notifyMatch = line.match(/^notify\s*=\s*(.*)$/);
      if (notifyMatch) {
        const rhs = notifyMatch[1].trimStart();
        if (rhs.startsWith('[')) {
          const openCol = rawLine.indexOf('[');
          const arrRes = parseTomlStringArray(lines, lineIdx, openCol + 1);
          lineIdx = arrRes.endLineIdx;
          const parts = arrRes.ok ? arrRes.items.filter((s) => typeof s === 'string' && s.length > 0) : [];
          if (parts.length > 0) {
            const check = checkCodexCmd(parts);
            const safeCmd = redactHookDisplayText(formatRedactedCommandForLog(parts[0], parts.slice(1)));
            entries.push({
              id: `hook:codex:notify:${++hookIdx}`,
              kind: 'hook',
              harness: 'codex',
              name: 'notify',
              event: 'notify',
              scope: 'Global',
              path: filePath,
              command: safeCmd,
              enabled: true,
              broken: check.broken,
              issue: check.issue,
              _rawSig: hashTextNormalized(`notify:${JSON.stringify(parts)}`),
            });
          }
          continue;
        }
        const parsedStr = parseTomlStringValue(rhs);
        if (parsedStr && parsedStr.trim()) {
          const rawCmd = parsedStr.trim();
          const check = checkCodexCmd(rawCmd);
          entries.push({
            id: `hook:codex:notify:${++hookIdx}`,
            kind: 'hook',
            harness: 'codex',
            name: 'notify',
            event: 'notify',
            scope: 'Global',
            path: filePath,
            command: redactHookDisplayText(rawCmd),
            enabled: true,
            broken: check.broken,
            issue: check.issue,
            _rawSig: hashTextNormalized(`notify:${rawCmd}`),
          });
        }
      }
      continue;
    }

    // Structural hook sections `[hooks.<event>]` or `[[hooks]]` (only read `command`, `event`, `enabled`/`disabled`, NEVER tokens/keys!)
    if (pendingHookSection) {
      const cmdMatch = line.match(/^command\s*=\s*(.+)$/);
      if (cmdMatch) {
        const val = parseTomlStringValue(cmdMatch[1]);
        if (val && val.trim()) pendingHookSection.command = val.trim();
        continue;
      }
      const evMatch = line.match(/^event\s*=\s*(.+)$/);
      if (evMatch) {
        const val = parseTomlStringValue(evMatch[1]);
        if (val && val.trim()) pendingHookSection.event = val.trim();
        continue;
      }
      const enabledM = line.match(/^enabled\s*=\s*(true|false)(?:\s*(?:#.*)?$)/i);
      if (enabledM) {
        pendingHookSection.enabled = enabledM[1].toLowerCase() === 'true';
        continue;
      }
      const disabledM = line.match(/^disabled\s*=\s*(true|false)(?:\s*(?:#.*)?$)/i);
      if (disabledM) {
        pendingHookSection.enabled = disabledM[1].toLowerCase() !== 'true';
      }
    }
  }

  flushPendingHook();
  return entries;
}

/**
 * Read-only, secret-redacted inventory of harness hooks, plugins, custom commands,
 * custom agents, and statuslines across Claude Code, Antigravity, OpenCode, Codex, Cursor (#83),
 * Gemini CLI, and Hermes Agent (#635).
 *
 * @param {{ homeDir?: string, cwd?: string | null, env?: Record<string, string | undefined>, hermesHome?: string, isWsl?: boolean, platform?: string }} [opts]
 */
export function scanHooksAndPlugins(opts = {}) {
  const home = opts.homeDir || HOME;
  const workDir = resolveWorkspaceCwd(opts.cwd !== undefined ? opts.cwd : process.cwd(), opts);
  const hasDistinctWorkspace = hasDistinctWorkspaceDir(workDir, home, opts);

  const checkCtx = createHookCheckContext({ homeDir: home, workDir, env: opts.env || null });
  const items = [];
  const seenIds = new Set();
  /** @type {WeakMap<object, string>} */
  const rawSigByItem = new WeakMap();
  const fileBackedItems = new WeakSet();
  const pushItem = (entry, rawSig = null) => {
    let id = entry.id;
    let suffix = 2;
    while (seenIds.has(id)) {
      id = `${entry.id}#${suffix++}`;
    }
    seenIds.add(id);
    const { _rawSig, _fileBacked, ...cleanEntry } = entry;
    const finalItem = { ...cleanEntry, id };
    const sig = rawSig || _rawSig || null;
    if (sig) rawSigByItem.set(finalItem, sig);
    if (_fileBacked) fileBackedItems.add(finalItem);
    items.push(finalItem);
  };

  const inspectClaudeSettings = (settingsPath, scope, preloadedObj, effectiveDisableAll) => {
    const obj = preloadedObj;
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
      return;
    }
    const baseDir = scope === 'Workspace' && workDir ? workDir : home;
    const disableAllHooks = Boolean(effectiveDisableAll);

    // hooks by event trigger (PreToolUse, PostToolUse, Stop, Notification, UserPromptSubmit, SessionStart, etc.)
    const checkCommand = (cmd) => detectBrokenHookScript(cmd, { homeDir: home, baseDir, workDir, scope, ctx: claudeCtx });
    collectSettingsHooks({
      hooksObj: obj.hooks,
      harness: 'claude',
      scope,
      settingsPath,
      disableAll: disableAllHooks,
      checkCommand,
      pushItem,
    });

    // enabledPlugins
    if (obj.enabledPlugins && typeof obj.enabledPlugins === 'object') {
      if (Array.isArray(obj.enabledPlugins)) {
        for (const plugName of obj.enabledPlugins) {
          if (typeof plugName !== 'string' || !plugName.trim()) continue;
          pushItem({
            id: `plugin:claude:${scope}:${plugName.trim()}`,
            kind: 'plugin',
            harness: 'claude',
            name: plugName.trim(),
            event: null,
            scope,
            path: settingsPath,
            command: null,
            enabled: true,
            broken: false,
            issue: null,
          });
        }
      } else {
        for (const [plugName, val] of Object.entries(obj.enabledPlugins)) {
          if (typeof plugName !== 'string' || !plugName.trim()) continue;
          pushItem({
            id: `plugin:claude:${scope}:${plugName.trim()}`,
            kind: 'plugin',
            harness: 'claude',
            name: plugName.trim(),
            event: null,
            scope,
            path: settingsPath,
            command: null,
            enabled: Boolean(val),
            broken: false,
            issue: null,
          });
        }
      }
    }

    // statusLine & subagentStatusLine
    for (const slKey of ['statusLine', 'subagentStatusLine']) {
      const cfg = obj[slKey];
      if (!cfg) continue;
      const rawCmd = typeof cfg === 'string' ? cfg : typeof cfg?.command === 'string' ? cfg.command : null;
      if (!rawCmd) continue;
      const enabled =
        !disableAllHooks && (typeof cfg === 'object' ? cfg.enabled !== false && cfg.disabled !== true : true);
      const check = enabled ? checkCommand(rawCmd) : { broken: false, issue: null };
      pushItem({
        id: `statusline:claude:${scope}:${slKey}`,
        kind: 'statusline',
        harness: 'claude',
        name: slKey,
        event: slKey,
        scope,
        path: settingsPath,
        command: redactHookDisplayText(rawCmd),
        enabled,
        broken: check.broken,
        issue: check.issue,
      }, hashTextNormalized(`claude:statusline:${slKey}:${enabled}:${rawCmd}`));
    }
  };

  // 1. Claude Code settings, commands, and agents
  // Pre-read all applicable settings layers in precedence order so a higher-precedence
  // `disableAllHooks` (e.g. workspace settings.local.json) applies to inherited layers too.
  const claudeSettingsLayers = [
    { path: path.join(home, '.claude', 'settings.json'), scope: 'Global' },
    { path: path.join(home, '.claude', 'settings.local.json'), scope: 'Global' },
    ...(hasDistinctWorkspace
      ? [
          { path: path.join(workDir, '.claude', 'settings.json'), scope: 'Workspace' },
          { path: path.join(workDir, '.claude', 'settings.local.json'), scope: 'Workspace' },
        ]
      : []),
  ].map((layer) => ({ ...layer, obj: readJsonBoundedSafe(layer.path) }));

  const claudeEnv = mergeSettingsEnv(claudeSettingsLayers);
  delete claudeEnv.CLAUDE_PROJECT_DIR;
  const claudeCtx = withHookVars(checkCtx, claudeEnv);

  let effectiveClaudeDisableAll = false;
  for (const layer of claudeSettingsLayers) {
    if (layer.obj && typeof layer.obj === 'object' && !Array.isArray(layer.obj)) {
      if (typeof layer.obj.disableAllHooks === 'boolean') {
        effectiveClaudeDisableAll = layer.obj.disableAllHooks;
      }
    }
  }
  for (const layer of claudeSettingsLayers) {
    inspectClaudeSettings(layer.path, layer.scope, layer.obj, effectiveClaudeDisableAll);
  }

  const claudeCmdAgentRoots = [
    { scope: 'Global', base: path.join(home, '.claude') },
    ...(hasDistinctWorkspace ? [{ scope: 'Workspace', base: path.join(workDir, '.claude') }] : []),
  ];
  const mdExts = new Set(['.md']);
  for (const root of claudeCmdAgentRoots) {
    for (const file of listMarkdownOrPluginFiles(path.join(root.base, 'commands'), mdExts)) {
      const cmdName = `/${file.relName.replace(/\.md$/i, '')}`;
      pushItem({
        id: `cmd:claude:${root.scope}:${cmdName}`,
        kind: 'command',
        harness: 'claude',
        name: cmdName,
        event: 'slash-command',
        scope: root.scope,
        path: file.fullPath,
        command: null,
        enabled: true,
        broken: false,
        issue: null,
        _fileBacked: true,
      });
    }
    for (const file of listMarkdownOrPluginFiles(path.join(root.base, 'agents'), mdExts)) {
      const fallback = file.relName.replace(/\.md$/i, '');
      const readRes = readEcosystemFileBoundedSafe(file.fullPath, 32 * 1024);
      const fm = readRes.ok ? parseSkillFrontmatter(readRes.text, fallback) : { name: fallback };
      pushItem({
        id: `agent:claude:${root.scope}:${fallback}`,
        kind: 'agent',
        harness: 'claude',
        name: fm.name || fallback,
        event: 'subagent',
        scope: root.scope,
        path: file.fullPath,
        command: null,
        enabled: true,
        broken: false,
        issue: null,
        _fileBacked: true,
      });
    }
  }

  // 2. Antigravity (`agy`): ~/.gemini/antigravity-cli/ hooks, plugins, rules
  const agyRoot = path.join(home, '.gemini', 'antigravity-cli');
  const agyLayers = ['settings.json', 'hooks.json'].map((cfgName) => {
    const agyCfgPath = path.join(agyRoot, cfgName);
    return { agyCfgPath, agyObj: readJsonBoundedSafe(agyCfgPath) };
  });
  let agyDisableAll = false;
  for (const layer of agyLayers) {
    if (layer.agyObj && typeof layer.agyObj === 'object' && !Array.isArray(layer.agyObj)) {
      if (typeof layer.agyObj.disableAllHooks === 'boolean') {
        agyDisableAll = layer.agyObj.disableAllHooks;
      }
    }
  }
  for (const { agyCfgPath, agyObj } of agyLayers) {
    if (!agyObj || typeof agyObj !== 'object' || Array.isArray(agyObj)) continue;
    if (agyObj.hooks && typeof agyObj.hooks === 'object') {
      for (const [ev, rawList] of Object.entries(agyObj.hooks)) {
        const list = Array.isArray(rawList) ? rawList : [rawList];
        let idx = 0;
        for (const [entryIndex, h] of list.entries()) {
          const rawCmd = typeof h === 'string' ? h : typeof h?.command === 'string' ? h.command : null;
          if (!rawCmd) continue;
          const enabled =
            !agyDisableAll && (typeof h === 'object' ? h.enabled !== false && h.disabled !== true : true);
          const check = enabled
            ? detectBrokenHookScript(rawCmd, {
                homeDir: home,
                baseDir: agyRoot,
                workDir,
                scope: 'Global',
                extraBaseDirs: [home],
                ctx: checkCtx,
              })
            : { broken: false, issue: null };
          pushItem({
            editRef: hookEditRef(entryIndex, null, h, h),
            id: `hook:agy:${ev}:${++idx}`,
            kind: 'hook',
            harness: 'agy',
            name: ev,
            event: ev,
            scope: 'Global',
            path: agyCfgPath,
            command: redactHookDisplayText(rawCmd),
            enabled,
            broken: check.broken,
            issue: check.issue,
          }, hashTextNormalized(`agy:hook:${ev}:${enabled}:${hookSignatureBody(h, rawCmd)}`));
        }
      }
    }
    const agyPlugs = agyObj.plugins || agyObj.enabledPlugins;
    if (Array.isArray(agyPlugs)) {
      for (const p of agyPlugs) {
        const name = typeof p === 'string' ? p.trim() : typeof p?.name === 'string' ? p.name.trim() : '';
        if (!name) continue;
        pushItem({
          id: `plugin:agy:cfg:${name}`,
          kind: 'plugin',
          harness: 'agy',
          name,
          event: null,
          scope: 'Global',
          path: agyCfgPath,
          command: null,
          enabled: typeof p === 'object' ? p.enabled !== false : true,
          broken: false,
          issue: null,
        });
      }
    } else if (agyPlugs && typeof agyPlugs === 'object') {
      for (const [pName, val] of Object.entries(agyPlugs)) {
        pushItem({
          id: `plugin:agy:cfg:${pName}`,
          kind: 'plugin',
          harness: 'agy',
          name: pName,
          event: null,
          scope: 'Global',
          path: agyCfgPath,
          command: null,
          enabled: Boolean(val),
          broken: false,
          issue: null,
        });
      }
    }
  }
  for (const file of listMarkdownOrPluginFiles(path.join(agyRoot, 'hooks'))) {
    pushItem({
      id: `hook:agy:file:${file.relName}`,
      kind: 'hook',
      harness: 'agy',
      name: file.relName,
      event: 'hook',
      scope: 'Global',
      path: file.fullPath,
      command: null,
      enabled: true,
      broken: false,
      issue: null,
      _fileBacked: true,
    });
  }
  for (const file of listMarkdownOrPluginFiles(path.join(agyRoot, 'plugins'))) {
    pushItem({
      id: `plugin:agy:file:${file.relName}`,
      kind: 'plugin',
      harness: 'agy',
      name: file.relName.replace(/\.(?:json|js|mjs|ts)$/i, ''),
      event: null,
      scope: 'Global',
      path: file.fullPath,
      command: null,
      enabled: true,
      broken: false,
      issue: null,
      _fileBacked: true,
    });
  }
  for (const file of listMarkdownOrPluginFiles(path.join(agyRoot, 'rules'), new Set(['.md', '.txt', '.mdc']))) {
    pushItem({
      id: `rule:agy:file:${file.relName}`,
      kind: 'hook',
      harness: 'agy',
      name: file.relName,
      event: 'rule',
      scope: 'Global',
      path: file.fullPath,
      command: null,
      enabled: true,
      broken: false,
      issue: null,
      _fileBacked: true,
    });
  }

  // 3. OpenCode: ~/.config/opencode/ + workspace project-root opencode.json(c) & .opencode/
  const opencodeRoots = [
    {
      scope: 'Global',
      base: path.join(home, '.config', 'opencode'),
      configCandidates: [
        path.join(home, '.config', 'opencode', 'opencode.json'),
        path.join(home, '.config', 'opencode', 'opencode.jsonc'),
      ],
    },
    ...(hasDistinctWorkspace
      ? [
          {
            scope: 'Workspace',
            base: path.join(workDir, '.opencode'),
            configCandidates: [
              path.join(workDir, 'opencode.json'),
              path.join(workDir, 'opencode.jsonc'),
              path.join(workDir, '.opencode', 'opencode.json'),
              path.join(workDir, '.opencode', 'opencode.jsonc'),
            ],
          },
        ]
      : []),
  ];
  for (const ocRoot of opencodeRoots) {
    let ocPlugIdx = 0;
    for (const ocCfgPath of ocRoot.configCandidates) {
      const ocObj = readJsonBoundedSafe(ocCfgPath);
      if (ocObj && typeof ocObj === 'object' && !Array.isArray(ocObj)) {
        const plugs = ocObj.plugin ?? ocObj.plugins;
        if (Array.isArray(plugs)) {
          for (const p of plugs) {
            const rawSpec = typeof p === 'string' ? p.trim() : typeof p?.name === 'string' ? p.name.trim() : '';
            if (!rawSpec) continue;
            const displaySpec = redactHookDisplayText(
              /^[a-z][a-z0-9+.-]*:\/\//i.test(rawSpec) ? sanitizeDisplayUrl(rawSpec) : rawSpec
            );
            pushItem({
              id: `plugin:opencode:${ocRoot.scope}:${++ocPlugIdx}`,
              kind: 'plugin',
              harness: 'opencode',
              name: displaySpec,
              event: null,
              scope: ocRoot.scope,
              path: ocCfgPath,
              command: null,
              enabled: true,
              broken: false,
              issue: null,
            }, hashTextNormalized(`opencode:plugin:${rawSpec}`));
          }
        }
      }
    }
    const ocPluginExts = new Set(['.js', '.mjs', '.cjs', '.ts']);
    for (const pDir of ['plugins', 'plugin']) {
      for (const file of listMarkdownOrPluginFiles(path.join(ocRoot.base, pDir), ocPluginExts)) {
        pushItem({
          id: `plugin:opencode:${ocRoot.scope}:dir:${file.relName}`,
          kind: 'plugin',
          harness: 'opencode',
          name: file.relName.replace(/\.(?:js|mjs|ts|json)$/i, ''),
          event: null,
          scope: ocRoot.scope,
          path: file.fullPath,
          command: null,
          enabled: true,
          broken: false,
          issue: null,
          _fileBacked: true,
        });
      }
    }
    for (const aDir of ['agents', 'agent']) {
      for (const file of listMarkdownOrPluginFiles(path.join(ocRoot.base, aDir), new Set(['.md', '.json']))) {
        pushItem({
          id: `agent:opencode:${ocRoot.scope}:${file.relName}`,
          kind: 'agent',
          harness: 'opencode',
          name: file.relName.replace(/\.(?:md|json)$/i, ''),
          event: 'subagent',
          scope: ocRoot.scope,
          path: file.fullPath,
          command: null,
          enabled: true,
          broken: false,
          issue: null,
          _fileBacked: true,
        });
      }
    }
    for (const cDir of ['commands', 'command']) {
      for (const file of listMarkdownOrPluginFiles(path.join(ocRoot.base, cDir), mdExts)) {
        pushItem({
          id: `cmd:opencode:${ocRoot.scope}:${file.relName}`,
          kind: 'command',
          harness: 'opencode',
          name: `/${file.relName.replace(/\.md$/i, '')}`,
          event: 'slash-command',
          scope: ocRoot.scope,
          path: file.fullPath,
          command: null,
          enabled: true,
          broken: false,
          issue: null,
          _fileBacked: true,
        });
      }
    }
  }

  // 4. Codex: ~/.codex/config.toml profiles & hooks (read-only structural parse; NEVER exposes tokens/keys)
  const codexHome = getCodexHome(home, opts.homeDir ? opts.env || {} : opts.env || process.env);
  const codexTomlPath = path.join(codexHome, 'config.toml');
  const codexRead = readEcosystemFileBoundedSafe(codexTomlPath, MAX_ECO_READ_BYTES);
  if (codexRead.ok) {
    for (const entry of parseCodexTomlHooksAndProfiles(codexRead.text, codexTomlPath, home, workDir, checkCtx, codexHome)) {
      pushItem(entry);
    }
  }

  // 5. Cursor: <cwd>/.cursor/hooks.json (when distinct from home) + ~/.cursor/hooks.json + <cwd>/.cursor/rules/*
  const cursorHookSources = [
    ...(hasDistinctWorkspace
      ? [{ scope: 'Workspace', base: path.join(workDir, '.cursor'), baseDir: workDir }]
      : []),
    // Cursor runs user-level hooks from ~/.cursor, so relative scripts resolve there first.
    { scope: 'Global', base: path.join(home, '.cursor'), baseDir: path.join(home, '.cursor'), extraBaseDirs: [home] },
  ];
  const seenCursorDirs = new Set();
  for (const cs of cursorHookSources) {
    const normBase = normalizeFsPath(cs.base);
    if (seenCursorDirs.has(normBase)) continue;
    seenCursorDirs.add(normBase);

    const hooksJsonPath = path.join(cs.base, 'hooks.json');
    const cObj = readJsonBoundedSafe(hooksJsonPath);
    if (cObj && typeof cObj === 'object' && !Array.isArray(cObj)) {
      const cursorDisableAll = cObj.disableAllHooks === true;
      const hookMap = cObj.hooks && typeof cObj.hooks === 'object' && !Array.isArray(cObj.hooks) ? cObj.hooks : cObj;
      for (const [ev, rawList] of Object.entries(hookMap)) {
        if (ev === 'version' || ev === 'disableAllHooks' || !rawList) continue;
        const list = Array.isArray(rawList) ? rawList : [rawList];
        let idx = 0;
        for (const [entryIndex, h] of list.entries()) {
          const rawCmd = typeof h === 'string' ? h : typeof h?.command === 'string' ? h.command : null;
          if (!rawCmd) continue;
          const enabled =
            !cursorDisableAll && (typeof h === 'object' ? h.enabled !== false && h.disabled !== true : true);
          const check = enabled
            ? detectBrokenHookScript(rawCmd, {
                homeDir: home,
                baseDir: cs.baseDir,
                workDir,
                scope: cs.scope,
                extraBaseDirs: cs.extraBaseDirs,
                ctx: checkCtx,
              })
            : { broken: false, issue: null };
          pushItem({
            editRef: hookEditRef(entryIndex, null, h, h),
            id: `hook:cursor:${cs.scope}:${ev}:${++idx}`,
            kind: 'hook',
            harness: 'cursor',
            name: ev,
            event: ev,
            scope: cs.scope,
            path: hooksJsonPath,
            command: redactHookDisplayText(rawCmd),
            enabled,
            broken: check.broken,
            issue: check.issue,
          }, hashTextNormalized(`cursor:hook:${ev}:${enabled}:${hookSignatureBody(h, rawCmd)}`));
        }
      }
    }

    if (cs.scope === 'Workspace') {
      for (const file of listMarkdownOrPluginFiles(path.join(cs.base, 'rules'), new Set(['.mdc', '.md', '.txt']))) {
        pushItem({
          id: `rule:cursor:Workspace:${file.relName}`,
          kind: 'hook',
          harness: 'cursor',
          name: file.relName,
          event: 'rule',
          scope: 'Workspace',
          path: file.fullPath,
          command: null,
          enabled: true,
          broken: false,
          issue: null,
          _fileBacked: true,
        });
      }
    }
  }

  // 6. Gemini CLI: ~/.gemini/settings.json + <cwd>/.gemini/settings.json hooks
  scanGeminiHooks({ home, workDir, hasDistinctWorkspace, ctx: checkCtx, pushItem });

  // 7. Hermes Agent: <hermes home>/config.yaml shell hooks + <hermes home>/hooks/<name>/HOOK.yaml gateway hooks
  // A sandboxed homeDir reads HERMES_HOME only from opts.env, never from the real environment.
  const hermesHome =
    opts.hermesHome ||
    resolveHermesHome({
      home,
      localAppData: opts.homeDir ? path.join(home, 'AppData', 'Local') : LOCAL_APPDATA,
      env: opts.homeDir ? opts.env || null : opts.env || process.env,
    });
  scanHermesHooks({ home, workDir, hermesHome, ctx: checkCtx, pushItem });

  annotateHookDuplicates(items, { rawSigByItem, fileBackedItems });
  return items;
}
