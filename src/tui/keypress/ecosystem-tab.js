// TUI keypress controller: ecosystem-tab

import { setNavigationStatus } from '../navigation-status.js';
import { getEcosystemHarnesses, resolveSkillDuplicateStatus } from '../ecosystem.js';
import { resolveResolvablePathDir } from '../state.js';

// Tab: Ecosystem (3-pane stack explorer)
/**
 * Ecosystem tab keys.
 * @param {Record<string, any>} ctx Keypress context ({ state, runtime, services, core, actions, actionMenu }).
 * @param {string} str
 * @param {any} _key
 * @returns {Promise<boolean>} true when the key was consumed.
 */
export async function handleEcosystemTabKeypress(ctx, str, _key) {
  const { state, core, actions, actionMenu } = ctx;
  const { resetTabSelection, getActiveItem, render } = core;
  const { confirmAddDirToPath, jumpToDiscoverForInstall, confirmRemoveSkillCopy } = actions;
  const { openEcosystemItemTarget } = actionMenu;
  const item = getActiveItem('ecosystem');
  if (item?.kind === 'shell') {
    if (str === 'd') {
      await actions.shellProfileDiff(item);
      return true;
    }
    if (str === 'H') {
      actions.shellProfileHistory(item);
      return true;
    }
  }
  if (str === 'G') {
    state.ecosystemGroupedMcp = !state.ecosystemGroupedMcp;
    resetTabSelection('ecosystem');
    state.inspectorScroll = 0;
    setNavigationStatus(state, state.ecosystemGroupedMcp ? 'MCP view: grouped sync matrix' : 'MCP view: flat list');
    render();
    return true;
  }
  if (str === 'H') {
    state.ecosystemHideUnconfigured = !state.ecosystemHideUnconfigured;
    resetTabSelection('ecosystem');
    state.inspectorScroll = 0;
    setNavigationStatus(state, state.ecosystemHideUnconfigured ? 'Configs: hiding unconfigured' : 'Configs: showing all');
    render();
    return true;
  }
  if (str === 'b') {
    const harnesses = getEcosystemHarnesses(state);
    const curIdx = harnesses.indexOf(state.ecosystemHarnessPivot || 'all');
    const nextPivot = harnesses[(curIdx + 1) % harnesses.length] || 'all';
    state.ecosystemHarnessPivot = nextPivot;
    resetTabSelection('ecosystem');
    state.inspectorScroll = 0;
    setNavigationStatus(state, nextPivot === 'all' ? 'Harness filter: All tools' : `Harness filter: ${nextPivot}`);
    render();
    return true;
  }
  if (str === 'X' && item && typeof actions.confirmUninstallItem === 'function') {
    await actions.confirmUninstallItem(item);
    return true;
  }
  if (str === 'o' && item) {
    openEcosystemItemTarget(item);
    return true;
  }
  if (str === 'p' && item?.kind === 'lsp') {
    const l = item.lsp || {};
    const label = l.name || item.name || 'LSP';
    const isBroken = Boolean(l.broken || l.status === 'broken' || l.status === 'missing');
    const isWsRel = Boolean(l.workspaceRelative || l.status === 'workspace-relative');
    const addDir = !isBroken && !isWsRel && !l.inPath ? resolveResolvablePathDir(l.path, false) : null;
    if (addDir) {
      confirmAddDirToPath(addDir, label);
    } else if (isWsRel) {
      state.statusMessage = `${label} is workspace-relative (not managed via global PATH)`;
      render();
    } else if (isBroken) {
      state.statusMessage = `${label} binary is missing or broken (no folder to add to PATH)`;
      render();
    } else if (!l.inPath) {
      state.statusMessage = `${label} is off PATH, but its binary folder could not be resolved`;
      render();
    } else {
      state.statusMessage = `${label} is already on PATH`;
      render();
    }
    return true;
  }
  if (str === 'i' && item) {
    if (item.kind === 'lsp') {
      jumpToDiscoverForInstall('lsp', item.lsp?.name || item.lsp?.command || item.name);
    } else if (item.kind === 'mcp' || item.kind === 'mcp-group') {
      jumpToDiscoverForInstall('mcp', item.mcpGroup?.displayName || item.mcp?.name || item.name);
    } else if (item.kind === 'skill') {
      jumpToDiscoverForInstall('skill', item.skill?.name || item.name);
    } else {
      jumpToDiscoverForInstall('cli', item.config?.name || item.name);
    }
    return true;
  }
  if (str === 'f' && item?.kind === 'skill' && item.skill && resolveSkillDuplicateStatus(item) === 'override') {
    actions.openSkillDriftModal(item);
    return true;
  }
  if (str === 'd' && item?.kind === 'skill') {
    const sk = item.skill || {};
    const allPaths = Array.isArray(sk.paths) && sk.paths.length ? sk.paths : item.path ? [item.path] : [];
    const targetPath = allPaths.length > 1 ? allPaths[1] : allPaths[0];
    if (targetPath) {
      confirmRemoveSkillCopy(targetPath, item);
    }
    return true;
  }
  return false;
}
