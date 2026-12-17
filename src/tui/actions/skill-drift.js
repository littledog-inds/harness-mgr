// TUI action controller: "Resolve Skill Drift" modal (#583)

import { applySkillOverridePins, buildSkillOverridePin } from '../../skill-drift.js';
import { sanitizeText } from '../../ansi.js';
import { buildSkillOverrideItem } from '../skill-drift.js';

/**
 * @param {{ state: any, runtime: any, services: any, core: any, actions: Record<string, any> }} ctx Shared TUI context; `actions` is the late-bound aggregate of every action controller.
 */
export function createSkillDriftActions(ctx) {
  const { state, services, core, actions } = ctx;
  const { setNotice, render } = core;

  /** @param {any} item a Doctor `skill-override` item, or an Ecosystem/Installed skill row */
  function openSkillDriftModal(item) {
    if (!item || typeof item !== 'object') return;
    const driftItem = item.kind === 'skill-override' ? item : item.skill ? buildSkillOverrideItem(item.skill, item.path || item.activePath || null) : null;
    if (!driftItem?.skill) {
      setNotice('warn', 'No skill copies to resolve');
      render();
      return;
    }
    state.skillDriftModal = { item: driftItem, selected: 0, scroll: 0 };
    render();
  }

  async function keepSeparate(item) {
    const built = buildSkillOverridePin(item.skill);
    if (!built) {
      setNotice('warn', 'Cannot pin a skill without a name');
      return;
    }
    if (services.authorizeMutation?.('pin a skill override') === false) return;
    let current = state.config?.pinnedSkillOverrides;
    try {
      current = services.loadConfig?.()?.pinnedSkillOverrides ?? current;
    } catch {
      // Fall back to in-memory state.config when loadConfig fails.
    }
    const pins = { ...(current && typeof current === 'object' ? current : {}), [built.name]: built.pin };
    const patch = { pinnedSkillOverrides: pins };
    const expectedFields = { pinnedSkillOverrides: current || {} };
    const res = core.persistConfig ? core.persistConfig(patch, expectedFields) : services.saveConfig?.(patch, { expectedFields });
    if (!res?.ok) {
      // persistConfig already raised the error notice.
      if (!core.persistConfig) setNotice('error', `Could not save the pin: ${res?.error || 'write error'}`);
      return;
    }
    state.config = { ...(res.config || state.config), pinnedSkillOverrides: res.config?.pinnedSkillOverrides || pins };
    // Hide the finding now; the refresh below recomputes Doctor with the saved pin.
    const diag = state.doctorDiagnostics;
    if (diag && Array.isArray(diag.items)) {
      state.doctorDiagnostics = { ...diag, items: applySkillOverridePins(diag.items, state.config.pinnedSkillOverrides) };
    }
    setNotice('ok', `Pinned ${sanitizeText(built.name)}: Doctor stays quiet until the canonical major version changes`);
    if (core.refreshAfterMutation) await core.refreshAfterMutation();
    else await core.refreshAll?.(false);
  }

  async function runSkillDriftOption(id) {
    const sm = state.skillDriftModal;
    if (!sm) return;
    const { item } = sm;
    if (id === 'diff') {
      // The diff/text viewer stacks above this modal; closing it returns here.
      actions.previewDoctorItem(item);
      render();
      return;
    }
    state.skillDriftModal = null;
    if (id === 'link' || id === 'copy') {
      // The Tier 2 confirm shows the plan's redacted diff before anything changes.
      await actions.confirmApplyDoctorItemFix(item, { skillStrategy: id, confirmAmbiguous: true });
      return;
    }
    if (id === 'keep') await keepSeparate(item);
    render();
  }

  return { openSkillDriftModal, runSkillDriftOption };
}
