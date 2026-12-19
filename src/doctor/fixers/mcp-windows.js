// Doctor fixers: Windows MCP command wrapper fixer and JSON rewriter.
// Split from src/doctor-fixers.js (#485). Zero runtime dependencies; shell: false everywhere.

import path from 'node:path';
import fs from 'node:fs';
import crypto from 'node:crypto';
import { isShadowedOpenCodeConfig } from '../../ecosystem/mcp-paths.js';
import { isOpenCodeV2 } from '../../opencode-mcp.js';
import { jsoncAstToPlain, parseUniqueJsoncWithSpans } from '../../parsers/jsonc.js';
import { normalizeFsPath } from '../../platform.js';
import { isPathInsideDir, writeFileAtomic } from '../../fs-safe.js';
import { createWinMcpNativeRunnerCheck } from '../mcp.js';
import {
  escapeUnescapedWindowsBackslashesInToml,
  hasUnsafeWinCmdArgs,
  rewriteBareWinMcpInTomlText,
} from './mcp-windows-toml.js';
import {
  DOCTOR_MOD_URL,
  FIX_TIERS,
  MAX_FIX_TEXT_BYTES,
  buildRedactedUnifiedDiff,
  invokeBackupStrict,
  isBinaryBufferLocal,
  isWorkspaceScopedItem,
  loadLazyMod,
  mergeExtraAllowedRoots,
  readFileSingleFd,
  verifyNoSymlinkedAncestors,
} from './shared.js';
import { isFixableWinTomlBackslashItem } from './tiers.js';

function findProp(objNode, keyName) {
  if (!objNode || objNode.type !== 'object') return null;
  return objNode.props.find((p) => p.key === keyName) || null;
}

function getLineIndentAt(src, offset) {
  const nl = src.lastIndexOf('\n', Math.max(0, offset - 1));
  const lineStart = nl === -1 ? 0 : nl + 1;
  const m = src.slice(lineStart, offset).match(/^([ \t]*)/);
  return m ? m[1] : '';
}

/**
 * Rewrite bare Windows `npx` (or `uvx`) MCP commands in JSON / JSONC config text using
 * token-aware span patches that preserve ALL comments, untouched string literals, and sibling formatting.
 * Scopes strictly to the diagnosed container & server, skips disabled entries, and refuses args with cmd metacharacters.
 *
 * @param {string} rawText
 * @param {Record<string, any>} [opts]
 * @returns {{ changed: boolean, text: string, updatedServers: string[], skippedUnsafeArgs?: string[], skippedNativeRunners?: string[], error?: string }}
 */
export function rewriteBareWinMcpInJsonText(rawText, opts = {}) {
  const src = String(rawText || '');
  const targetName = typeof opts.serverName === 'string' && opts.serverName.trim() ? opts.serverName.trim() : null;
  const targetProject = typeof opts.projectPath === 'string' && opts.projectPath.trim() ? opts.projectPath.trim() : null;
  const runnerFilter =
    typeof opts.runner === 'string' && /^(?:npx|uvx)$/i.test(opts.runner.trim()) ? opts.runner.trim().toLowerCase() : null;
  const runnerRe = runnerFilter ? new RegExp(`^${runnerFilter}$`, 'i') : /^(?:npx|uvx)$/i;
  const isNativeRunner = createWinMcpNativeRunnerCheck(opts, { implicitHostLookup: false });

  let root;
  try {
    root = parseUniqueJsoncWithSpans(src);
  } catch (err) {
    if (err?.message === 'Duplicate JSON key') {
      return { changed: false, text: src, updatedServers: [], error: 'Duplicate command/args key or other duplicate JSON key detected.' };
    }
    return { changed: false, text: src, updatedServers: [], error: `Unable to parse JSON/JSONC: ${err?.message || err}` };
  }
  if (!root || root.type !== 'object') {
    return { changed: false, text: src, updatedServers: [] };
  }

  /** @type {Array<{ start: number, end: number, text: string }>} */
  const edits = [];
  const updatedServers = [];
  const skippedUnsafeArgs = [];
  const skippedNativeRunners = [];
  const eol = src.includes('\r\n') ? '\r\n' : '\n';

  const processServerProp = (srvProp) => {
    const srvNode = srvProp.valNode;
    if (!srvNode || srvNode.type !== 'object') return;
    const disabledProp = findProp(srvNode, 'disabled');
    if (disabledProp?.valNode?.value === true) return;
    const enabledProp = findProp(srvNode, 'enabled');
    if (enabledProp?.valNode?.value === false) return;

    const cmdProp = findProp(srvNode, 'command');
    if (!cmdProp) return;

    // OpenCode array command: ["npx", "-y", "..."] — patch ONLY element[0] span so internal comments & trailing commas survive!
    if (cmdProp.valNode.type === 'array' && cmdProp.valNode.items.length > 0) {
      const first = cmdProp.valNode.items[0];
      if (first.type !== 'string' || !runnerRe.test(first.value.trim())) return;
      const runner = first.value.trim().toLowerCase();
      if (isNativeRunner(runner)) {
        skippedNativeRunners.push(srvProp.key);
        return;
      }
      const rest = cmdProp.valNode.items.slice(1).map(jsoncAstToPlain);
      if (hasUnsafeWinCmdArgs(rest)) {
        skippedUnsafeArgs.push(srvProp.key);
        return;
      }
      edits.push({
        start: first.start,
        end: first.end,
        text: `"cmd", "/c", ${JSON.stringify(runner)}`,
      });
      updatedServers.push(srvProp.key);
      return;
    }

    // Standard string command + optional args array — insert prefix at `[` offset so internal comments survive!
    if (cmdProp.valNode.type === 'string' && runnerRe.test(cmdProp.valNode.value.trim())) {
      const runner = cmdProp.valNode.value.trim().toLowerCase();
      if (isNativeRunner(runner)) {
        skippedNativeRunners.push(srvProp.key);
        return;
      }
      const argsProp = findProp(srvNode, 'args');
      const prevArgs = argsProp?.valNode?.type === 'array' ? jsoncAstToPlain(argsProp.valNode) : [];
      if (argsProp && argsProp.valNode.type !== 'array') return;
      if (hasUnsafeWinCmdArgs(prevArgs)) {
        skippedUnsafeArgs.push(srvProp.key);
        return;
      }

      edits.push({
        start: cmdProp.valNode.start,
        end: cmdProp.valNode.end,
        text: '"cmd"',
      });

      if (argsProp) {
        const arrNode = argsProp.valNode;
        const hasItems = arrNode.items.length > 0;
        const insertOffset = arrNode.start + 1;
        const prefixText = hasItems
          ? `"/c", ${JSON.stringify(runner)}, `
          : `"/c", ${JSON.stringify(runner)}`;
        edits.push({
          start: insertOffset,
          end: insertOffset,
          text: prefixText,
        });
      } else {
        const propIndent = getLineIndentAt(src, cmdProp.keyNode.start);
        edits.push({
          start: cmdProp.valNode.end,
          end: cmdProp.valNode.end,
          text: `,${eol}${propIndent}"args": ["/c", ${JSON.stringify(runner)}]`,
        });
      }
      updatedServers.push(srvProp.key);
    }
  };

  const visitContainerNode = (containerNode) => {
    if (!containerNode || containerNode.type !== 'object') return false;
    for (const srvProp of containerNode.props) {
      if (targetName && srvProp.key !== targetName) continue;
      processServerProp(srvProp);
    }
    return true;
  };

  // Match `extractMcpRecordsFromJsonObj` precedence: mcpServers -> mcp_servers -> mcp (first present container ONLY!)
  const pickFirstContainer = (parentObj) => {
    const direct = findProp(parentObj, 'mcpServers') || findProp(parentObj, 'mcp_servers');
    if (direct) return direct.valNode;
    const mcp = findProp(parentObj, 'mcp')?.valNode;
    return isOpenCodeV2(jsoncAstToPlain(mcp)) ? findProp(mcp, 'servers')?.valNode : mcp;
  };

  if (targetProject) {
    const projectsProp = findProp(root, 'projects');
    if (projectsProp?.valNode?.type === 'object') {
      const normTargetProj = normalizeFsPath(targetProject);
      const matchedProj = projectsProp.valNode.props.find(
        (p) => p.key === targetProject || normalizeFsPath(p.key) === normTargetProj
      );
      if (matchedProj?.valNode?.type === 'object') {
        visitContainerNode(pickFirstContainer(matchedProj.valNode));
      }
    }
  } else {
    visitContainerNode(pickFirstContainer(root));
  }

  if (edits.length === 0) {
    return {
      changed: false,
      text: src,
      updatedServers: [],
      ...(skippedUnsafeArgs.length > 0 ? { skippedUnsafeArgs } : {}),
      ...(skippedNativeRunners.length > 0 ? { skippedNativeRunners } : {}),
    };
  }

  // Apply non-overlapping span edits from back to front so offsets stay exact
  edits.sort((a, b) => b.start - a.start);
  let nextText = src;
  for (const ed of edits) {
    nextText = nextText.slice(0, ed.start) + ed.text + nextText.slice(ed.end);
  }

  // Validate result parses cleanly as JSON/JSONC before returning
  try {
    parseUniqueJsoncWithSpans(nextText);
  } catch (err) {
    return { changed: false, text: src, updatedServers: [], error: `Rewritten JSON/JSONC failed validation: ${err?.message || err}` };
  }

  return {
    changed: nextText !== src,
    text: nextText,
    updatedServers,
    ...(skippedUnsafeArgs.length > 0 ? { skippedUnsafeArgs } : {}),
    ...(skippedNativeRunners.length > 0 ? { skippedNativeRunners } : {}),
  };
}

/**
 * Plan a single or combined `mcp-windows` / Codex TOML backslash fix for one canonical config file.
 * @param {any | any[]} itemOrItems
 * @param {any} [opts]
 */
export async function planMcpWindowsFix(itemOrItems, opts = {}) {
  const platform = typeof opts.platform === 'string' ? opts.platform : process.platform;
  const items = Array.isArray(itemOrItems) ? itemOrItems : [itemOrItems];
  const primary = items[0] || {};
  const targetPath = typeof primary?.path === 'string' ? primary.path.trim() : '';
  const base = {
    kind: 'mcp-windows',
    sourceKind: primary?.kind || 'mcp-windows',
    key: items.length > 1 ? `mcp-windows:file:${normalizeFsPath(targetPath)}` : primary?.key || `mcp-windows:${targetPath}`,
    title: items.length > 1 ? `Fix ${items.length} Windows MCP/TOML issue(s) in ${path.basename(targetPath)}` : primary?.title || 'Fix Windows MCP / TOML config',
    fixTier: FIX_TIERS.CONFIRM_WITH_DIFF,
    targetPath,
    item: primary,
    items,
  };

  if (isShadowedOpenCodeConfig(targetPath)) {
    return { ...base, fixTier: FIX_TIERS.MANUAL_GUIDED, ok: true, status: 'skipped',
      reason: 'Both OpenCode files exist. Update the lower-precedence JSON file manually.' };
  }

  // Gate automatic rewrites by supported config format (YAML configs like Hermes config.yaml are manual-guided)
  if (/\.(?:ya?ml)$/i.test(targetPath)) {
    return {
      ...base,
      fixTier: FIX_TIERS.MANUAL_GUIDED,
      ok: true,
      status: 'skipped',
      reason: `YAML MCP config (${path.basename(targetPath)}) is not auto-rewritten; update command/args manually`,
    };
  }

  const isWorkspaceScoped = items.some(
    (it) => isWorkspaceScopedItem(it) || /\b(?:project|workspace)\b/i.test(String(it?.mcp?.source || ''))
  );
  let workspaceAnchor = null;
  if (isWorkspaceScoped) {
    workspaceAnchor = path.resolve(opts.cwd || process.cwd());
    const anc = verifyNoSymlinkedAncestors(workspaceAnchor, targetPath, 'workspace MCP config', platform);
    if (!anc.ok) {
      return { ...base, ok: false, status: 'failed', error: anc.error };
    }
  } else if (opts.cwd && targetPath) {
    const candidateAnchor = path.resolve(opts.cwd);
    if (isPathInsideDir(path.resolve(targetPath), candidateAnchor, platform)) {
      const anc = verifyNoSymlinkedAncestors(candidateAnchor, targetPath, 'workspace MCP config', platform);
      if (anc.ok) {
        workspaceAnchor = candidateAnchor;
      }
    }
  }

  const read = readFileSingleFd(targetPath, MAX_FIX_TEXT_BYTES, opts.fsOps || fs);
  if (!read.ok) {
    return { ...base, ok: false, status: 'failed', error: read.error };
  }
  if (isBinaryBufferLocal(read.buf)) {
    return { ...base, ok: false, status: 'failed', error: 'Refusing to modify binary file' };
  }

  const beforeText = read.buf.toString('utf8');
  const isToml = /\.toml$/i.test(read.path) || items.some((it) => it?.configResult?.format === 'toml');
  let afterText = beforeText;
  const summaries = [];
  const unsafeArgServers = [];
  const nativeRunnerServers = [];
  const changedServerNames = new Set();
  const changedItemKeys = new Set();

  for (const it of items) {
    const isNativeRunner = createWinMcpNativeRunnerCheck(opts, { implicitHostLookup: true, item: it });
    if (isToml) {
      // ONLY run TOML backslash escaper for diagnosed backslash findings (never blindly on bare-runner-only fixes)
      if (isFixableWinTomlBackslashItem(it)) {
        const escaped = escapeUnescapedWindowsBackslashesInToml(afterText);
        if (escaped.changed) {
          afterText = escaped.text;
          if (typeof it?.key === 'string' && it.key) changedItemKeys.add(it.key);
          if (typeof it?.mcp?.name === 'string' && it.mcp.name) changedServerNames.add(it.mcp.name);
          summaries.push(`Escape ${escaped.replacements} unescaped Windows backslash(es) in ${path.basename(read.path)}`);
        }
      }
      if (it?.winMcpIssue === 'bare-runner' || it?.kind === 'mcp-windows') {
        const mcpToml = rewriteBareWinMcpInTomlText(afterText, {
          serverName: it?.mcp?.name,
          runner: it?.runner,
          isNativeRunner,
        });
        if (mcpToml.error) return { ...base, ok: false, status: 'failed', error: mcpToml.error };
        if (mcpToml.skippedUnsafeArgs?.length) unsafeArgServers.push(...mcpToml.skippedUnsafeArgs);
        if (mcpToml.skippedNativeRunners?.length) nativeRunnerServers.push(...mcpToml.skippedNativeRunners);
        if (mcpToml.changed) {
          afterText = mcpToml.text;
          if (typeof it?.key === 'string' && it.key) changedItemKeys.add(it.key);
          if (typeof it?.mcp?.name === 'string' && it.mcp.name) changedServerNames.add(it.mcp.name);
          summaries.push(`Wrap bare ${it?.runner || 'npx'} with cmd /c for ${it?.mcp?.name || 'server'} in ${path.basename(read.path)}`);
        }
      }
    } else {
      const rewritten = rewriteBareWinMcpInJsonText(afterText, {
        serverName: it?.mcp?.name,
        projectPath: it?.mcp?.projectPath,
        runner: it?.runner || 'npx',
        isNativeRunner,
      });
      if (rewritten.error) return { ...base, ok: false, status: 'failed', error: rewritten.error };
      if (rewritten.skippedUnsafeArgs?.length) unsafeArgServers.push(...rewritten.skippedUnsafeArgs);
      if (rewritten.skippedNativeRunners?.length) nativeRunnerServers.push(...rewritten.skippedNativeRunners);
      if (rewritten.changed) {
        afterText = rewritten.text;
        if (typeof it?.key === 'string' && it.key) changedItemKeys.add(it.key);
        for (const srv of rewritten.updatedServers || []) {
          if (typeof srv === 'string' && srv) changedServerNames.add(srv);
        }
        summaries.push(`Wrap bare ${it?.runner || 'npx'} -> cmd /c for ${rewritten.updatedServers.join(', ')} in ${path.basename(read.path)}`);
      }
    }
  }

  if (afterText === beforeText) {
    if (unsafeArgServers.length > 0) {
      return {
        ...base,
        ok: true,
        status: 'skipped',
        reason: `Skipped ${unsafeArgServers.join(', ')}: args contain Windows cmd metacharacters (&, |, %, etc.) that cannot safely wrap with cmd /c — configure a direct executable path manually`,
      };
    }
    if (nativeRunnerServers.length > 0) {
      return {
        ...base,
        ok: true,
        status: 'skipped',
        reason: `Skipped ${nativeRunnerServers.join(', ')}: runner resolves to a native Windows executable (.exe/.com) and must not be wrapped with cmd /c — use the direct executable path if explicit path pinning is needed`,
      };
    }
    return { ...base, ok: true, status: 'noop', reason: 'Config file already fixed or no matching entry found' };
  }

  // Re-validate rewritten TOML before planning so unparseable/unresolved rewrites are refused (#342)
  if (isToml) {
    const { validateTomlSyntax } = await loadLazyMod('doctor', DOCTOR_MOD_URL);
    const tomlCheck = validateTomlSyntax(afterText);
    if (!tomlCheck?.valid) {
      return {
        ...base,
        ok: false,
        status: 'failed',
        error: `Rewritten TOML failed validation${tomlCheck?.errorLine ? ` (line ${tomlCheck.errorLine})` : ''}: ${tomlCheck?.errorMessage || 'invalid TOML syntax'}`,
      };
    }
    const hadBackslashItem = items.some((it) => isFixableWinTomlBackslashItem(it));
    const unresolvedBackslashWarn =
      hadBackslashItem &&
      Array.isArray(tomlCheck.warnings) &&
      tomlCheck.warnings.find((w) => /unescaped windows backslash/i.test(String(w?.message || '')));
    if (unresolvedBackslashWarn) {
      return {
        ...base,
        ok: false,
        status: 'failed',
        error: `Rewritten TOML still contains unescaped Windows backslash${unresolvedBackslashWarn.line ? ` (line ${unresolvedBackslashWarn.line})` : ''}`,
      };
    }
  }

  const summary = summaries.join('; ');
  const diff = buildRedactedUnifiedDiff(beforeText, afterText, { filePath: read.path, isToml });
  const planWarnings = [
    ...(unsafeArgServers.length > 0 ? [`Skipped unsafe cmd-metacharacter server(s): ${unsafeArgServers.join(', ')}`] : []),
    ...(nativeRunnerServers.length > 0 ? [`Skipped native Windows executable server(s): ${nativeRunnerServers.join(', ')}`] : []),
  ];
  return {
    ...base,
    ok: true,
    status: 'planned',
    targetPath: read.path,
    ...(workspaceAnchor ? { workspaceAnchor } : {}),
    changedServerNames: [...changedServerNames],
    changedItemKeys: [...changedItemKeys],
    beforeSha256: read.sha256,
    beforeIno: read.stat.ino,
    beforeDev: read.stat.dev,
    afterText,
    diffLines: diff.diffLines,
    diffText: diff.diffText,
    summary,
    ...(planWarnings.length > 0 ? { warnings: planWarnings } : {}),
    previewLines: [`File: ${read.path}`, `Fix:  ${summary}`, '', ...diff.diffLines.slice(0, 30)],
  };
}

/**
 * @feature config-writes
 * @boundary Atomically rewrites an MCP config file with the planned Windows command wrapper.
 */
export async function applyMcpWindowsFix(plan, opts = {}) {
  const platform = typeof opts.platform === 'string' ? opts.platform : process.platform;
  const planItems = Array.isArray(plan.items) ? plan.items : plan.item ? [plan.item] : [];
  const isWorkspaceScoped = planItems.some(
    (it) => isWorkspaceScopedItem(it) || /\b(?:project|workspace)\b/i.test(String(it?.mcp?.source || ''))
  );
  const workspaceAnchor =
    plan.workspaceAnchor ||
    (isWorkspaceScoped
      ? path.resolve(opts.cwd || process.cwd())
      : opts.cwd && isPathInsideDir(path.resolve(plan.targetPath), path.resolve(opts.cwd), platform)
        ? path.resolve(opts.cwd)
        : null);
  if (workspaceAnchor) {
    const anc = verifyNoSymlinkedAncestors(workspaceAnchor, plan.targetPath, 'workspace MCP config', platform);
    if (!anc.ok) {
      return { ...plan, ok: false, status: 'failed', error: `Aborted: ${anc.error}` };
    }
  }

  const checkIdentity = () => {
    if (isShadowedOpenCodeConfig(plan.targetPath)) return { ok: false, error: 'Aborted: opencode.jsonc now takes precedence' };
    const read = readFileSingleFd(plan.targetPath, MAX_FIX_TEXT_BYTES, opts.fsOps || fs);
    if (!read.ok) return { ok: false, error: read.error };
    if (plan.beforeSha256 && read.sha256 !== plan.beforeSha256) {
      return { ok: false, error: 'Aborted: config file changed on disk since diff preview was generated' };
    }
    if (plan.beforeIno && (read.stat.ino !== plan.beforeIno || read.stat.dev !== plan.beforeDev)) {
      return { ok: false, error: 'Aborted: config file was replaced on disk since diff preview was generated' };
    }
    return { ok: true, read };
  };

  const pre = checkIdentity();
  if (!pre.ok) {
    return { ...plan, ok: false, status: 'failed', error: pre.error };
  }

  const backup = await invokeBackupStrict('doctor-fix-mcp-windows', [pre.read.path], {
    ...opts,
    ...(workspaceAnchor ? { extraAllowedRoots: mergeExtraAllowedRoots(opts.extraAllowedRoots, workspaceAnchor) } : {}),
    note: `Before Windows MCP/TOML fix on ${path.basename(pre.read.path)}`,
  });
  if (!backup.ok) {
    return { ...plan, ok: false, status: 'failed', error: `Aborted: ${backup.error}` };
  }

  // Revalidate workspace boundary & config identity AFTER backup finishes, immediately before atomic replacement
  if (workspaceAnchor) {
    const postAnc = verifyNoSymlinkedAncestors(workspaceAnchor, plan.targetPath, 'workspace MCP config', platform);
    if (!postAnc.ok) {
      return { ...plan, ok: false, status: 'failed', error: `Aborted after backup: ${postAnc.error}` };
    }
  }
  const post = checkIdentity();
  if (!post.ok) {
    return { ...plan, ok: false, status: 'failed', error: `${post.error} (re-run preview)` };
  }

  try {
    writeFileAtomic(post.read.path, plan.afterText, {
      mode: 0o600,
      platform,
      tmpPrefix: '.hm-mcp-fix',
      expectedHash: pre.read.sha256,
    });
    const afterSha256 = crypto.createHash('sha256').update(plan.afterText, 'utf8').digest('hex');
    return {
      ...plan,
      ...(workspaceAnchor ? { workspaceAnchor } : {}),
      ok: true,
      status: 'applied',
      backupId: backup.backupId,
      afterSha256,
      afterSha256ByPath: { [path.resolve(post.read.path)]: afterSha256 },
      ...(platform !== 'win32' ? { afterModeByPath: { [path.resolve(post.read.path)]: 0o600 } } : {}),
      message: `${plan.summary} (backup: ${backup.backupId})`,
    };
  } catch (err) {
    return { ...plan, ok: false, status: 'failed', error: err?.message || String(err) };
  }
}
