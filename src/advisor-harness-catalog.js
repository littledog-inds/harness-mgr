// Curated catalog of detected AI harness settings advisor providers (#895).

import path from 'node:path';
import { normalizeFsPath } from './platform.js';
import { isProtectedBackupAuthPath } from './backup-path-rules.js';
import { isRemoteOrWslUncPath } from './ecosystem/shared.js';
import { requireAdvisorGuidance } from './advisor-guidance.js';
import {
  expandTildePath,
  formatAdvisorDisplayPath,
  formatHarnessScalarLabel,
  joinRemoteOrLocalPath,
  pathExistsNoFollow,
  resolveAdvisorHermesHome,
  resolveAdvisorHomeDir,
  resolveAdvisorPlatform,
  resolveAdvisorXdgConfigHome,
  resolveClaudeConfigDir,
  resolveClaudeSettingsPath,
  resolveCodexConfigPath,
  resolveGeminiConfigDir,
  resolveHermesConfigPath,
  resolveOpenCodeConfigPath,
} from './advisor-harness-paths.js';
import {
  detectHermesApprovalsMode,
  getJsonNestedValue,
  hasSymlinkedAncestorUnderRoot,
  inspectTomlScalarKey,
  parseStrictJsonObject,
  patchJsonConfig,
  patchTomlScalarConfig,
  readHarnessConfigSafe,
} from './advisor-patchers.js';

export {
  formatAdvisorDisplayPath,
  formatHarnessScalarLabel,
  resolveAdvisorHermesHome,
  resolveAdvisorHomeDir,
  resolveAdvisorPlatform,
  resolveAdvisorXdgConfigHome,
  resolveClaudeConfigDir,
  resolveGeminiConfigDir,
};

/**
 * @typedef {'auto-apply' | 'advise-only'} HarnessApplyMode
 * @typedef {{
 *   snippet: string,
 *   command?: string | null,
 *   docsUrl?: string | null,
 * }} HarnessAdviseInstructions
 * @typedef {{
 *   applicable: boolean,
 *   currentValue: unknown,
 *   currentLabel: string,
 *   recommendedLabel: string,
 *   canAutoApply: boolean,
 *   fallbackReason?: string | null,
 * }} HarnessDetectResult
 * @typedef {{
 *   id: string,
 *   harnessId: string,
 *   harnessName?: string,
 *   introducedIn: string,
 *   category: 'safety' | 'workflow' | 'ui' | 'privacy',
 *   title: string,
 *   why: string,
 *   guidance?: Readonly<import('./guidance-schema.js').GuidanceProvenance>,
 *   settingLabel: string,
 *   recommendedValue: unknown,
 *   configFormat: 'json' | 'toml' | 'yaml' | 'advise-only',
 *   applyMode: HarnessApplyMode,
 *   configPath: string | ((ctx: { homeDir: string, env: Record<string, any>, platform: string }) => string),
 *   detectCurrent: (fileContent: string | null, ctx?: { homeDir: string, env: Record<string, any>, configPath?: string, fileStatus?: string, fileReadReason?: string | null }) => HarnessDetectResult,
 *   patchContent?: (fileContent: string, ctx?: { homeDir: string, env: Record<string, any>, configPath?: string }) => { ok: true, afterContent: string, changed: boolean } | { ok: false, code: string, reason: string },
 *   adviseInstructions: HarnessAdviseInstructions,
 * }} HarnessAdvisorRecommendation
 */

function findLayerContainingRoot(candidate, roots) {
  const absCand = path.resolve(candidate);
  const normCand = normalizeFsPath(absCand);
  for (const root of roots) {
    if (!root || isRemoteOrWslUncPath(root)) continue;
    const absRoot = path.resolve(root);
    const rel = path.relative(normalizeFsPath(absRoot), normCand);
    if (rel === '' || (!path.isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${path.sep}`))) {
      return absRoot;
    }
  }
  return null;
}

function inspectOpenCodeInheritedShare({ homeDir, env, configPath }) {
  if (!homeDir || !configPath || isRemoteOrWslUncPath(configPath)) return { status: 'none' };
  const targetNorm = normalizeFsPath(path.resolve(configPath));
  const xdgRoot = resolveAdvisorXdgConfigHome(homeDir, env);
  if (isRemoteOrWslUncPath(xdgRoot)) {
    return {
      status: 'uncertain',
      label: 'remote layer',
      reason: 'Lower-precedence XDG_CONFIG_HOME points to a remote or UNC path; verify effective share setting manually so stricter restrictions are preserved',
    };
  }
  const globalDir = path.join(xdgRoot, 'opencode');
  const ordered = [
    path.join(globalDir, 'config.json'),
    path.join(globalDir, 'opencode.json'),
    path.join(globalDir, 'opencode.jsonc'),
  ];
  const fromEnv = typeof env?.OPENCODE_CONFIG === 'string' ? env.OPENCODE_CONFIG.trim() : '';
  if (fromEnv) {
    if (isRemoteOrWslUncPath(fromEnv)) {
      return {
        status: 'uncertain',
        label: 'remote layer',
        reason: 'Lower-precedence OPENCODE_CONFIG points to a remote or UNC path; verify effective share setting manually so stricter restrictions are preserved',
      };
    }
    ordered.push(expandTildePath(fromEnv, homeDir));
  }
  const fromDir = typeof env?.OPENCODE_CONFIG_DIR === 'string' ? env.OPENCODE_CONFIG_DIR.trim() : '';
  if (fromDir && !isRemoteOrWslUncPath(fromDir)) {
    const dirPath = expandTildePath(fromDir, homeDir);
    ordered.push(
      path.join(dirPath, 'config.json'),
      path.join(dirPath, 'opencode.json'),
      path.join(dirPath, 'opencode.jsonc')
    );
  }

  let targetIdx = -1;
  for (let i = ordered.length - 1; i >= 0; i--) {
    if (normalizeFsPath(path.resolve(ordered[i])) === targetNorm) {
      targetIdx = i;
      break;
    }
  }
  const lowerSlice = targetIdx >= 0 ? ordered.slice(0, targetIdx) : ordered;
  const trustedRoots = [homeDir, xdgRoot];

  /** @type {Array<{ path: string, containingRoot: string }>} */
  const layersBelow = [];
  for (const cand of lowerSlice) {
    if (isProtectedBackupAuthPath(cand)) {
      return {
        status: 'uncertain',
        label: 'protected layer',
        reason: 'Lower-precedence OpenCode config points to a protected auth/credential file; verify manually',
      };
    }
    const containingRoot = findLayerContainingRoot(cand, trustedRoots);
    if (!containingRoot) {
      return {
        status: 'uncertain',
        label: 'external layer',
        reason: 'Lower-precedence OpenCode config lies outside standard local roots; verify effective share setting manually',
      };
    }
    if (hasSymlinkedAncestorUnderRoot(cand, containingRoot)) {
      return {
        status: 'uncertain',
        label: 'symlinked layer',
        reason: 'Lower-precedence OpenCode config traverses a symlinked directory; verify effective share setting manually',
      };
    }
    if (pathExistsNoFollow(cand)) layersBelow.push({ path: cand, containingRoot });
  }
  if (layersBelow.length === 0) return { status: 'none' };

  /** @type {Map<string, { status: 'ok', found: boolean, value: unknown } | { status: 'uncertain', label: string, reason: string }>} */
  const layerCache = new Map();
  /** @type {{ found: boolean, value: unknown }} */
  let inherited = { found: false, value: undefined };
  for (const { path: layerPath, containingRoot } of layersBelow) {
    const norm = normalizeFsPath(path.resolve(layerPath));
    let layerRes = layerCache.get(norm);
    if (!layerRes) {
      if (layerPath.toLowerCase().endsWith('.jsonc')) {
        layerRes = {
          status: 'uncertain',
          label: 'inherited (JSONC)',
          reason: 'Lower-precedence OpenCode JSONC config merges underneath this file; verify effective share setting manually so stricter restrictions are preserved',
        };
      } else {
        const read = readHarnessConfigSafe(layerPath, { containingRoot });
        if (read.status !== 'ok' || typeof read.content !== 'string') {
          layerRes = {
            status: 'uncertain',
            label: 'inherited (unreadable)',
            reason: 'Cannot inspect lower-precedence OpenCode config; verify effective share setting manually',
          };
        } else {
          const parsed = parseStrictJsonObject(read.content);
          if (parsed.ok === false) {
            layerRes = {
              status: 'uncertain',
              label: 'inherited (unparseable)',
              reason: 'Lower-precedence OpenCode config is not strict JSON; verify effective share setting manually',
            };
          } else {
            const shareVal = getJsonNestedValue(parsed.data, ['share']);
            layerRes = shareVal.conflict
              ? {
                  status: 'uncertain',
                  label: 'inherited (custom schema)',
                  reason: 'Lower-precedence OpenCode config uses a non-standard share schema; edit manually',
                }
              : { status: 'ok', found: shareVal.found, value: shareVal.value };
          }
        }
      }
      layerCache.set(norm, layerRes);
    }
    if (layerRes.status === 'uncertain') return layerRes;
    if (layerRes.found) {
      inherited = { found: true, value: layerRes.value };
    }
  }
  return inherited.found ? { status: 'inherited', value: inherited.value } : { status: 'none' };
}

function makeJsonProvider(spec) {
  const {
    id,
    harnessId,
    introducedIn = '2.16.0',
    category,
    title,
    why,
    settingPath,
    recommendedValue,
    isSatisfied,
    configPath,
    adviseInstructions,
    validateSchema,
  } = spec;
  const settingLabel = settingPath.join('.');
  const recommendedLabel = formatHarnessScalarLabel(recommendedValue);

  return Object.freeze({
    id,
    harnessId,
    introducedIn,
    category,
    title,
    why,
    settingLabel,
    recommendedValue,
    configFormat: /** @type {'json'} */ ('json'),
    applyMode: /** @type {'auto-apply'} */ ('auto-apply'),
    configPath,
    adviseInstructions: Object.freeze({ ...adviseInstructions }),
    detectCurrent(fileContent, ctx = {}) {
      if (typeof ctx.configPath === 'string' && ctx.configPath.toLowerCase().endsWith('.jsonc')) {
        return {
          applicable: true,
          currentValue: undefined,
          currentLabel: 'unknown (JSONC)',
          recommendedLabel,
          canAutoApply: false,
          fallbackReason: 'JSONC config uses comments; apply manually to preserve formatting',
        };
      }
      if (fileContent === null || fileContent === undefined) {
        return {
          applicable: true,
          currentValue: undefined,
          currentLabel: 'missing file',
          recommendedLabel,
          canAutoApply: false,
          fallbackReason: 'Config file does not exist yet',
        };
      }
      const parsed = parseStrictJsonObject(fileContent, { validateSchema });
      if (parsed.ok === false) {
        return {
          applicable: true,
          currentValue: undefined,
          currentLabel: 'unparseable',
          recommendedLabel,
          canAutoApply: false,
          fallbackReason: parsed.reason,
        };
      }
      const found = getJsonNestedValue(parsed.data, settingPath);
      if (found.conflict) {
        return {
          applicable: true,
          currentValue: undefined,
          currentLabel: 'custom schema',
          recommendedLabel,
          canAutoApply: false,
          fallbackReason: `Existing "${settingLabel}" parent key is not a JSON object; apply manually`,
        };
      }
      const expectsScalar =
        typeof recommendedValue === 'boolean' ||
        typeof recommendedValue === 'number' ||
        typeof recommendedValue === 'string';
      if (found.found && expectsScalar && found.value !== null && typeof found.value === 'object') {
        return {
          applicable: true,
          currentValue: undefined,
          currentLabel: Array.isArray(found.value) ? 'custom array' : 'custom object',
          recommendedLabel,
          canAutoApply: false,
          fallbackReason: `Existing "${settingLabel}" value is a structured JSON ${Array.isArray(found.value) ? 'array' : 'object'}; edit manually`,
        };
      }
      if (found.found && expectsScalar && typeof found.value !== typeof recommendedValue) {
        const actualType = found.value === null ? 'null' : typeof found.value;
        return {
          applicable: true,
          currentValue: found.value,
          currentLabel: formatHarnessScalarLabel(found.value),
          recommendedLabel,
          canAutoApply: false,
          fallbackReason: `Existing "${settingLabel}" value has unexpected type (${actualType}, expected ${typeof recommendedValue}); edit manually`,
        };
      }
      const satisfied = isSatisfied(found.value, found.found, parsed.data);
      return {
        applicable: !satisfied,
        currentValue: found.found ? found.value : undefined,
        currentLabel: found.found ? formatHarnessScalarLabel(found.value) : 'unset',
        recommendedLabel,
        canAutoApply: true,
        fallbackReason: null,
      };
    },
    patchContent(fileContent) {
      return patchJsonConfig(fileContent, settingPath, recommendedValue, { validateSchema });
    },
  });
}

function makeTomlProvider(spec) {
  const {
    id,
    harnessId,
    introducedIn = '2.16.0',
    category,
    title,
    why,
    section = null,
    key,
    recommendedValue,
    isSatisfied,
    classifyValue = null,
    checkCodexActiveProfile = false,
    configPath,
    adviseInstructions,
  } = spec;
  const settingLabel = section ? `${section}.${key}` : key;
  const recommendedLabel = formatHarnessScalarLabel(recommendedValue);

  return Object.freeze({
    id,
    harnessId,
    introducedIn,
    category,
    title,
    why,
    settingLabel,
    recommendedValue,
    configFormat: /** @type {'toml'} */ ('toml'),
    applyMode: /** @type {'auto-apply'} */ ('auto-apply'),
    configPath,
    adviseInstructions: Object.freeze({ ...adviseInstructions }),
    detectCurrent(fileContent) {
      if (fileContent === null || fileContent === undefined) {
        return {
          applicable: true,
          currentValue: undefined,
          currentLabel: 'missing file',
          recommendedLabel,
          canAutoApply: false,
          fallbackReason: 'Config file does not exist yet',
        };
      }
      let activeProfileSection = null;
      if (checkCodexActiveProfile) {
        const profileInfo = inspectTomlScalarKey(fileContent, { section: null, key: 'profile' });
        if (profileInfo.ok === false) {
          return {
            applicable: true,
            currentValue: undefined,
            currentLabel: 'custom profile',
            recommendedLabel,
            canAutoApply: false,
            fallbackReason: profileInfo.reason,
          };
        }
        if (profileInfo.found && typeof profileInfo.value === 'string' && profileInfo.value.length > 0) {
          const profName = profileInfo.value;
          const profSection = `profiles.${JSON.stringify(profName)}`;
          const profHeaderLabel = /^[A-Za-z0-9_-]+$/.test(profName) ? `profiles.${profName}` : profSection;
          activeProfileSection = profSection;
          const profKey = inspectTomlScalarKey(fileContent, { section: profSection, key });
          if (profKey.ok === false) {
            return {
              applicable: true,
              currentValue: undefined,
              currentLabel: `profile:${profName}`,
              recommendedLabel,
              canAutoApply: false,
              fallbackReason: `Active Codex profile "${profName}" cannot be inspected safely; edit [${profHeaderLabel}] manually`,
            };
          }
          if (profKey.found) {
            if (typeof classifyValue === 'function') {
              const classified = classifyValue(profKey.value, true, { fileContent, profileSection: profSection });
              if (classified) {
                return {
                  applicable: classified.applicable,
                  currentValue: profKey.value,
                  currentLabel: `${formatHarnessScalarLabel(profKey.value)} (profile ${profName})`,
                  recommendedLabel,
                  canAutoApply: false,
                  fallbackReason: classified.applicable
                    ? classified.fallbackReason || `Active Codex profile "${profName}" overrides "${key}"; edit [${profHeaderLabel}] manually`
                    : null,
                };
              }
            }
            const profSatisfied = isSatisfied(profKey.value, true);
            return {
              applicable: !profSatisfied,
              currentValue: profKey.value,
              currentLabel: `${formatHarnessScalarLabel(profKey.value)} (profile ${profName})`,
              recommendedLabel,
              canAutoApply: false,
              fallbackReason: `Active Codex profile "${profName}" overrides "${key}"; edit [${profHeaderLabel}] manually`,
            };
          }
        }
      }
      const inspected = inspectTomlScalarKey(fileContent, { section, key });
      if (inspected.ok === false) {
        return {
          applicable: true,
          currentValue: undefined,
          currentLabel: 'unparseable',
          recommendedLabel,
          canAutoApply: false,
          fallbackReason: inspected.reason,
        };
      }
      if (typeof classifyValue === 'function') {
        const classified = classifyValue(inspected.value, inspected.found, {
          fileContent,
          profileSection: activeProfileSection,
        });
        if (classified) {
          return {
            applicable: classified.applicable,
            currentValue: inspected.found ? inspected.value : undefined,
            currentLabel: inspected.found ? formatHarnessScalarLabel(inspected.value) : 'unset',
            recommendedLabel,
            canAutoApply: Boolean(classified.canAutoApply),
            fallbackReason: classified.fallbackReason ?? null,
          };
        }
      }
      const expectsScalar =
        typeof recommendedValue === 'boolean' ||
        typeof recommendedValue === 'number' ||
        typeof recommendedValue === 'string';
      if (inspected.found && expectsScalar && typeof inspected.value !== typeof recommendedValue) {
        return {
          applicable: true,
          currentValue: inspected.value,
          currentLabel: formatHarnessScalarLabel(inspected.value),
          recommendedLabel,
          canAutoApply: false,
          fallbackReason: `Existing "${settingLabel}" value has unexpected type (${typeof inspected.value}, expected ${typeof recommendedValue}); edit manually`,
        };
      }
      const satisfied = isSatisfied(inspected.value, inspected.found);
      return {
        applicable: !satisfied,
        currentValue: inspected.found ? inspected.value : undefined,
        currentLabel: inspected.found ? formatHarnessScalarLabel(inspected.value) : 'unset',
        recommendedLabel,
        canAutoApply: true,
        fallbackReason: null,
      };
    },
    patchContent(fileContent) {
      return patchTomlScalarConfig(fileContent, { section, key }, recommendedValue);
    },
  });
}

/**
 * Curated catalog of high-value, well-verified settings recommendations for detected AI harnesses.
 * Keyed by catalog harness ID (`claude`, `codex`, `gemini`, `agy`, `opencode`, `hermes`).
 *
 * @type {readonly HarnessAdvisorRecommendation[]}
 */
export const HARNESS_ADVISOR_CATALOG = Object.freeze([
  makeJsonProvider({
    id: 'claude-cleanup-period',
    harnessId: 'claude',
    introducedIn: '2.16.0',
    category: 'safety',
    title: 'Set Claude Code transcript cleanup period to 30 days',
    why: 'Bounds local session transcript retention under ~/.claude/projects to 30 days so disk footprint stays predictable while keeping a month of recent history. Trade-off: transcripts older than 30 days are pruned automatically.',
    settingPath: ['cleanupPeriodDays'],
    recommendedValue: 30,
    isSatisfied: (val, found) => found && typeof val === 'number' && Number.isFinite(val) && val >= 0 && val <= 365,
    configPath: resolveClaudeSettingsPath,
    adviseInstructions: {
      snippet: '{\n  "cleanupPeriodDays": 30\n}',
      command: null,
      docsUrl: 'https://docs.anthropic.com/en/docs/claude-code/settings',
    },
  }),
  makeJsonProvider({
    id: 'claude-respect-gitignore',
    harnessId: 'claude',
    introducedIn: '2.16.0',
    category: 'privacy',
    title: 'Respect .gitignore in Claude Code file picker',
    why: 'Keeps gitignored build outputs, caches, and local .env files out of @-mention file suggestions and accidental context sharing. Trade-off: gitignored files must be referenced explicitly when needed.',
    settingPath: ['respectGitignore'],
    recommendedValue: true,
    isSatisfied: (val) => val === true,
    configPath: resolveClaudeSettingsPath,
    adviseInstructions: {
      snippet: '{\n  "respectGitignore": true\n}',
      command: null,
      docsUrl: 'https://docs.anthropic.com/en/docs/claude-code/settings',
    },
  }),
  makeTomlProvider({
    id: 'codex-approval-policy',
    harnessId: 'codex',
    introducedIn: '2.16.0',
    category: 'safety',
    title: 'Set Codex CLI approval policy to on-request',
    why: 'Configures Codex CLI so the model requests approval when commands need to run outside the sandbox or escalate privileges. Trade-off: adds interactive confirmation prompts when escalation is requested (use "untrusted" to prompt for all untrusted commands, or keep "never" for unattended or strictly sandboxed runs).',
    section: null,
    key: 'approval_policy',
    recommendedValue: 'on-request',
    checkCodexActiveProfile: true,
    isSatisfied: (val) => val === 'on-request' || val === 'untrusted',
    classifyValue: (val, found, { fileContent, profileSection }) => {
      if (!found) {
        return {
          applicable: true,
          canAutoApply: false,
          fallbackReason:
            'approval_policy is unset (Codex may default to "untrusted" in untrusted projects); review and set "on-request" manually if desired',
        };
      }
      if (val === 'on-request' || val === 'untrusted') {
        return { applicable: false, canAutoApply: false, fallbackReason: null };
      }
      if (val === 'on-failure') {
        return { applicable: true, canAutoApply: true, fallbackReason: null };
      }
      if (val !== 'never') {
        return {
          applicable: true,
          canAutoApply: false,
          fallbackReason: 'Unrecognized approval_policy value; review and edit manually',
        };
      }
      const profSandbox = profileSection
        ? inspectTomlScalarKey(fileContent, { section: profileSection, key: 'sandbox_mode' })
        : null;
      const rootSandbox = inspectTomlScalarKey(fileContent, { section: null, key: 'sandbox_mode' });
      const effectiveSandbox =
        profSandbox?.ok && profSandbox.found
          ? profSandbox.value
          : rootSandbox.ok && rootSandbox.found
            ? rootSandbox.value
            : null;
      if (effectiveSandbox === 'read-only') {
        return { applicable: false, canAutoApply: false, fallbackReason: null };
      }
      return {
        applicable: true,
        canAutoApply: false,
        fallbackReason:
          'approval_policy is set to "never" (disallows escalation prompts / used for unattended runs); review manually before changing to avoid weakening sandbox lockouts or interrupting automation',
      };
    },
    configPath: resolveCodexConfigPath,
    adviseInstructions: { snippet: 'approval_policy = "on-request"', command: null, docsUrl: 'https://github.com/openai/codex/blob/main/docs/config.md' },
  }),
  makeTomlProvider({
    id: 'codex-sandbox-mode',
    harnessId: 'codex',
    introducedIn: '2.16.0',
    category: 'safety',
    title: 'Enable workspace-write sandbox for Codex CLI',
    why: 'Restricts Codex CLI file writes to the active project workspace while blocking unintended edits to system or home directories. Trade-off: commands needing writes outside the workspace require approval.',
    section: null,
    key: 'sandbox_mode',
    recommendedValue: 'workspace-write',
    checkCodexActiveProfile: true,
    isSatisfied: (val) => val === 'workspace-write' || val === 'read-only',
    classifyValue: (val, found) => {
      if (!found) return { applicable: true, canAutoApply: false, fallbackReason: 'sandbox_mode is unset (Codex may default to read-only); review and set "workspace-write" manually if workspace writes are desired' };
      if (val === 'workspace-write' || val === 'read-only') return { applicable: false, canAutoApply: false, fallbackReason: null };
      if (val === 'danger-full-access') return { applicable: true, canAutoApply: true, fallbackReason: null };
      return { applicable: true, canAutoApply: false, fallbackReason: 'Unrecognized sandbox_mode value; review and edit manually' };
    },
    configPath: resolveCodexConfigPath,
    adviseInstructions: { snippet: 'sandbox_mode = "workspace-write"', command: null, docsUrl: 'https://github.com/openai/codex/blob/main/docs/config.md' },
  }),
  makeJsonProvider({
    id: 'gemini-checkpointing',
    harnessId: 'gemini',
    introducedIn: '2.16.0',
    category: 'safety',
    title: 'Enable Gemini CLI file checkpointing',
    why: 'Saves lightweight local git-backed checkpoints before Gemini CLI edits files so you can undo multi-file changes cleanly with /restore. Trade-off: stores local checkpoint history under ~/.gemini/history.',
    settingPath: ['general', 'checkpointing', 'enabled'],
    recommendedValue: true,
    isSatisfied: (val, found, root) => (found ? val === true : root?.checkpointing?.enabled === true),
    configPath: ({ homeDir, env }) => joinRemoteOrLocalPath(resolveGeminiConfigDir(homeDir, env), 'settings.json'),
    adviseInstructions: {
      snippet: '{\n  "general": {\n    "checkpointing": {\n      "enabled": true\n    }\n  }\n}',
      command: null,
      docsUrl: 'https://github.com/google-gemini/gemini-cli/blob/main/docs/cli/configuration.md',
    },
  }),
  makeJsonProvider({
    id: 'gemini-respect-gitignore',
    harnessId: 'gemini',
    introducedIn: '2.16.0',
    category: 'privacy',
    title: 'Respect .gitignore in Gemini CLI file filtering',
    why: 'Excludes gitignored build artifacts, dependencies, and local secrets from Gemini CLI file discovery and context search. Trade-off: gitignored files will not appear in automatic file search.',
    settingPath: ['context', 'fileFiltering', 'respectGitIgnore'],
    recommendedValue: true,
    isSatisfied: (val) => val === true,
    configPath: ({ homeDir, env }) => joinRemoteOrLocalPath(resolveGeminiConfigDir(homeDir, env), 'settings.json'),
    adviseInstructions: {
      snippet: '{\n  "context": {\n    "fileFiltering": {\n      "respectGitIgnore": true\n    }\n  }\n}',
      command: null,
      docsUrl: 'https://github.com/google-gemini/gemini-cli/blob/main/docs/cli/configuration.md',
    },
  }),
  Object.freeze({
    id: 'agy-sandbox-review',
    harnessId: 'agy',
    introducedIn: '2.16.0',
    category: 'safety',
    title: 'Review Antigravity CLI sandbox and approval settings',
    why: 'Antigravity CLI manages terminal execution and workspace approval rules via its own schema and CLI commands. Reviewing them keeps autonomous edits and shell access aligned with your trust boundary. Trade-off: stricter approval policies add confirmation prompts.',
    settingLabel: 'security.autoApprove',
    recommendedValue: 'review',
    configFormat: /** @type {'advise-only'} */ ('advise-only'),
    applyMode: /** @type {'advise-only'} */ ('advise-only'),
    configPath: ({ homeDir }) => path.join(homeDir, '.gemini', 'antigravity-cli', 'settings.json'),
    adviseInstructions: Object.freeze({
      snippet: '{\n  "security": {\n    "autoApprove": false\n  }\n}',
      command: 'agy config',
      docsUrl: 'https://antigravity.google/docs',
    }),
    detectCurrent(fileContent) {
      if (typeof fileContent === 'string' && fileContent.trim()) {
        const parsed = parseStrictJsonObject(fileContent);
        if (parsed.ok && parsed.data?.security?.autoApprove === false) {
          return {
            applicable: false,
            currentValue: false,
            currentLabel: 'autoApprove=false',
            recommendedLabel: 'manual review',
            canAutoApply: false,
            fallbackReason: null,
          };
        }
      }
      return {
        applicable: true,
        currentValue: undefined,
        currentLabel: 'unreviewed',
        recommendedLabel: 'review via agy config',
        canAutoApply: false,
        fallbackReason: 'Antigravity CLI config schema is managed natively; apply via `agy config` or manual edit',
      };
    },
  }),
  Object.freeze({
    id: 'opencode-share-manual',
    harnessId: 'opencode',
    introducedIn: '2.16.0',
    category: 'privacy',
    title: 'Set OpenCode session sharing to manual',
    why: 'Prevents OpenCode sessions from sharing transcripts automatically by requiring explicit opt-in via /share. Trade-off: you must invoke /share manually when you want a shareable link.',
    settingLabel: 'share',
    recommendedValue: 'manual',
    configFormat: /** @type {'json'} */ ('json'),
    applyMode: /** @type {'auto-apply'} */ ('auto-apply'),
    configPath: resolveOpenCodeConfigPath,
    adviseInstructions: Object.freeze({
      snippet: '{\n  "share": "manual"\n}',
      command: null,
      docsUrl: 'https://opencode.ai/docs/config/',
    }),
    detectCurrent(fileContent, ctx = {}) {
      const recommendedLabel = 'manual';
      const isSatisfiedShare = (val) => val === 'manual' || val === 'disabled';
      const checkInherited = () =>
        inspectOpenCodeInheritedShare({ homeDir: ctx.homeDir, env: ctx.env, configPath: ctx.configPath });

      // OPENCODE_CONFIG_CONTENT has highest runtime precedence over every config file.
      const inlineRaw = typeof ctx.env?.OPENCODE_CONFIG_CONTENT === 'string' ? ctx.env.OPENCODE_CONFIG_CONTENT.trim() : '';
      if (inlineRaw) {
        const inlineParsed = parseStrictJsonObject(inlineRaw);
        if (inlineParsed.ok === false) {
          return {
            applicable: true,
            currentValue: undefined,
            currentLabel: 'unparseable (OPENCODE_CONFIG_CONTENT)',
            recommendedLabel,
            canAutoApply: false,
            fallbackReason:
              'OPENCODE_CONFIG_CONTENT overrides file config and cannot be parsed safely; review that environment variable manually',
          };
        }
        const inlineShare = getJsonNestedValue(inlineParsed.data, ['share']);
        if (inlineShare.found) {
          if (isSatisfiedShare(inlineShare.value)) {
            return {
              applicable: false,
              currentValue: inlineShare.value,
              currentLabel: `${formatHarnessScalarLabel(inlineShare.value)} (OPENCODE_CONFIG_CONTENT)`,
              recommendedLabel,
              canAutoApply: false,
              fallbackReason: null,
            };
          }
          return {
            applicable: true,
            currentValue: inlineShare.value,
            currentLabel: `${formatHarnessScalarLabel(inlineShare.value)} (OPENCODE_CONFIG_CONTENT)`,
            recommendedLabel,
            canAutoApply: false,
            fallbackReason:
              'OPENCODE_CONFIG_CONTENT overrides "share" at runtime; update that environment variable instead of editing the file',
          };
        }
      }

      if (typeof ctx.configPath === 'string' && ctx.configPath.toLowerCase().endsWith('.jsonc')) {
        return {
          applicable: true,
          currentValue: undefined,
          currentLabel: 'unknown (JSONC)',
          recommendedLabel,
          canAutoApply: false,
          fallbackReason: 'JSONC config uses comments; apply manually to preserve formatting',
        };
      }
      if (fileContent === null || fileContent === undefined) {
        if (ctx.fileStatus && ctx.fileStatus !== 'missing') {
          return {
            applicable: true,
            currentValue: undefined,
            currentLabel: 'unreadable override',
            recommendedLabel,
            canAutoApply: false,
            fallbackReason:
              ctx.fileReadReason || 'Active OpenCode config file cannot be read safely; verify effective policy manually',
          };
        }
        const inherited = checkInherited();
        if (inherited.status === 'inherited' && isSatisfiedShare(inherited.value)) {
          return {
            applicable: false,
            currentValue: inherited.value,
            currentLabel: `${formatHarnessScalarLabel(inherited.value)} (inherited)`,
            recommendedLabel,
            canAutoApply: false,
            fallbackReason: null,
          };
        }
        return {
          applicable: true,
          currentValue: undefined,
          currentLabel: 'missing file',
          recommendedLabel,
          canAutoApply: false,
          fallbackReason: 'Config file does not exist yet',
        };
      }
      const parsed = parseStrictJsonObject(fileContent);
      if (parsed.ok === false) {
        return {
          applicable: true,
          currentValue: undefined,
          currentLabel: 'unparseable',
          recommendedLabel,
          canAutoApply: false,
          fallbackReason: parsed.reason,
        };
      }
      const found = getJsonNestedValue(parsed.data, ['share']);
      if (found.conflict) {
        return {
          applicable: true,
          currentValue: undefined,
          currentLabel: 'custom schema',
          recommendedLabel,
          canAutoApply: false,
          fallbackReason: 'Existing "share" key cannot be inspected safely; apply manually',
        };
      }
      if (found.found) {
        if (found.value !== null && typeof found.value === 'object') {
          return {
            applicable: true,
            currentValue: undefined,
            currentLabel: Array.isArray(found.value) ? 'custom array' : 'custom object',
            recommendedLabel,
            canAutoApply: false,
            fallbackReason: `Existing "share" value is a structured JSON ${Array.isArray(found.value) ? 'array' : 'object'}; edit manually`,
          };
        }
        if (isSatisfiedShare(found.value)) {
          return {
            applicable: false,
            currentValue: found.value,
            currentLabel: formatHarnessScalarLabel(found.value),
            recommendedLabel,
            canAutoApply: false,
            fallbackReason: null,
          };
        }
        const isExplicitAuto = found.value === 'auto';
        return {
          applicable: true,
          currentValue: found.value,
          currentLabel: formatHarnessScalarLabel(found.value),
          recommendedLabel,
          canAutoApply: isExplicitAuto,
          fallbackReason: isExplicitAuto
            ? null
            : 'Unrecognized OpenCode "share" value; verify effective policy and edit manually',
        };
      }
      const inherited = checkInherited();
      if (inherited.status === 'uncertain') {
        return {
          applicable: true,
          currentValue: undefined,
          currentLabel: inherited.label,
          recommendedLabel,
          canAutoApply: false,
          fallbackReason: inherited.reason,
        };
      }
      if (inherited.status === 'inherited') {
        if (isSatisfiedShare(inherited.value)) {
          return {
            applicable: false,
            currentValue: inherited.value,
            currentLabel: `${formatHarnessScalarLabel(inherited.value)} (inherited)`,
            recommendedLabel,
            canAutoApply: false,
            fallbackReason: null,
          };
        }
        return {
          applicable: true,
          currentValue: inherited.value,
          currentLabel: `${formatHarnessScalarLabel(inherited.value)} (inherited)`,
          recommendedLabel,
          canAutoApply: false,
          fallbackReason:
            inherited.value === 'auto'
              ? 'OpenCode inherits share: "auto" from a lower layer, while intermediate project configs may still disable sharing; edit the lower layer or set "share": "manual" manually if appropriate'
              : 'Inherited OpenCode "share" value is unrecognized; verify effective policy and edit manually',
        };
      }
      return {
        applicable: true,
        currentValue: undefined,
        currentLabel: 'unset (inherited policy unknown)',
        recommendedLabel,
        canAutoApply: false,
        fallbackReason:
          'OpenCode may inherit share: "disabled" from an organization .well-known/opencode config; verify effective policy and set "share": "manual" manually if appropriate',
      };
    },
    patchContent(fileContent) {
      return patchJsonConfig(fileContent, ['share'], 'manual');
    },
  }),
  Object.freeze({
    id: 'hermes-terminal-approval',
    harnessId: 'hermes',
    introducedIn: '2.16.0',
    category: 'safety',
    title: 'Review Hermes Agent YAML approval settings',
    why: 'Hermes enforces command approvals via approvals.mode in YAML (~/.hermes/config.yaml), which hm keeps advise-only to preserve YAML comments and anchors. Setting approvals.mode to manual (or smart) prevents unintended autonomous shell commands. Trade-off: requires editing ~/.hermes/config.yaml or running `hermes config set approvals.mode manual`.',
    settingLabel: 'approvals.mode',
    recommendedValue: 'manual',
    configFormat: /** @type {'yaml'} */ ('yaml'),
    applyMode: /** @type {'advise-only'} */ ('advise-only'),
    configPath: resolveHermesConfigPath,
    adviseInstructions: Object.freeze({
      snippet: '# In Hermes config.yaml:\napprovals:\n  mode: manual',
      command: 'hermes config set approvals.mode manual',
      docsUrl: 'https://github.com/NousResearch/hermes-agent',
    }),
    detectCurrent(fileContent) {
      const mode = detectHermesApprovalsMode(fileContent);
      if (mode === 'manual' || mode === 'smart') {
        return {
          applicable: false,
          currentValue: mode,
          currentLabel: mode,
          recommendedLabel: 'manual',
          canAutoApply: false,
          fallbackReason: null,
        };
      }
      return {
        applicable: true,
        currentValue: mode ?? undefined,
        currentLabel: mode || (fileContent ? 'unset' : 'missing file'),
        recommendedLabel: 'manual (manual YAML edit)',
        canAutoApply: false,
        fallbackReason: 'YAML configs are kept advise-only to preserve comments and anchors',
      };
    },
  }),
].map((entry) => {
  const withGuidance = requireAdvisorGuidance(entry);
  Object.freeze(withGuidance.guidance);
  return Object.freeze(withGuidance);
}));
