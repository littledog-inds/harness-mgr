// Required guidance provenance schema, catalog registry, and CLI/TUI UI renderers
// for the Guided Settings Advisor (#894, #895, #922).

import {
  assertValidGuidance,
  buildGuidanceCardLines,
  cloneGuidance,
  createGuidance,
  formatGuidanceCliLine,
  validateGuidance,
} from './guidance.js';

const g = createGuidance;

/**
 * Canonical guidance provenance entries for Guided Settings Advisor recommendations:
 * - `hm` settings recommendations (#894)
 * - Detected-harness recommendations (#895)
 *
 * Opinionated `hm` workflow/UI defaults are honestly labeled `hm-heuristic`.
 *
 * @type {Readonly<Record<string, Readonly<import('./guidance.js').GuidanceProvenance>>>}
 */
export const ADVISOR_GUIDANCE_CATALOG = Object.freeze({
  // #894 — hm settings recommendations
  'auto-backup-enabled': g({
    basis: 'hm-heuristic',
    source: 'hm change-detected config backup safety recommendation',
  }),
  'auto-backup-interval': g({
    basis: 'hm-heuristic',
    source: 'hm automatic backup cadence recommendation (24h default)',
  }),
  'keep-latest-old-backup': g({
    basis: 'hm-heuristic',
    source: 'hm single-rollback .old binary retention heuristic',
  }),
  'activity-log-enabled': g({
    basis: 'hm-heuristic',
    source: 'hm local mutation audit trail recommendation',
  }),
  'error-journal-enabled': g({
    basis: 'hm-heuristic',
    source: 'hm local diagnostic error journal recommendation',
  }),
  'auto-sync-skills': g({
    basis: 'hm-heuristic',
    source: 'hm cross-harness skill synchronization workflow recommendation',
  }),
  'use-github-token': g({
    basis: 'vendor-doc',
    source: 'GitHub REST API Rate Limits Documentation',
    url: 'https://docs.github.com/en/rest/using-the-rest-api/rate-limits-for-the-rest-api',
  }),
  'detect-desktop-apps-headless': g({
    basis: 'hm-heuristic',
    source: 'hm headless/WSL startup latency optimization',
  }),
  'detect-desktop-apps-desktop': g({
    basis: 'hm-heuristic',
    source: 'hm desktop companion app visibility recommendation',
  }),
  'view-mode-full': g({
    basis: 'hm-heuristic',
    source: 'hm Full View layout ergonomics recommendation',
  }),
  'density-compact': g({
    basis: 'hm-heuristic',
    source: 'hm compact table density recommendation for narrow terminals',
  }),
  'theme-system': g({
    basis: 'hm-heuristic',
    source: 'hm terminal-adaptive theme default',
  }),
  'icons-auto': g({
    basis: 'hm-heuristic',
    source: 'hm terminal icon capability detection default',
  }),
  'osc-progress-enabled': g({
    basis: 'vendor-doc',
    source: 'Windows Terminal Progress Bar Sequences (OSC 9;4)',
    url: 'https://learn.microsoft.com/en-us/windows/terminal/tutorials/progress-bar-sequences',
  }),
  'reduced-motion-env': g({
    basis: 'spec',
    source: 'W3C WCAG 2.1 Understanding Animation from Interactions',
    url: 'https://www.w3.org/WAI/WCAG21/Understanding/animation-from-interactions.html',
  }),
  'remote-control-hardening': g({
    basis: 'security-advisory',
    source: 'OWASP Least Privilege Guidance (Local IPC Hardening)',
    url: 'https://owasp.org/www-project-top-ten/',
  }),

  // #895 — Detected-harness recommendation provenance entries
  'claude-hooks-timeout': g({
    basis: 'vendor-doc',
    source: 'Anthropic Claude Code Hooks Reference (Command Timeouts)',
    url: 'https://docs.anthropic.com/en/docs/claude-code/hooks',
  }),
  'claude-memory-budget': g({
    basis: 'vendor-doc',
    source: 'Anthropic Claude Code Memory (CLAUDE.md 200-Line Guidance)',
    url: 'https://docs.anthropic.com/en/docs/claude-code/memory',
  }),
  'codex-project-doc-limit': g({
    basis: 'vendor-doc',
    source: 'OpenAI Codex CLI AGENTS.md 32 KiB project_doc_max_bytes Cap',
    url: 'https://developers.openai.com/codex/guides/agents-md',
  }),
  'gemini-context-md': g({
    basis: 'vendor-doc',
    source: 'Gemini CLI Context Files (GEMINI.md)',
    url: 'https://google-gemini.github.io/gemini-cli/docs/cli/gemini-md.html',
  }),
  'claude-cleanup-period': g({
    basis: 'vendor-doc',
    source: 'Anthropic Claude Code Settings Reference (cleanupPeriodDays)',
    url: 'https://docs.anthropic.com/en/docs/claude-code/settings',
  }),
  'claude-respect-gitignore': g({
    basis: 'vendor-doc',
    source: 'Anthropic Claude Code Settings Reference (respectGitignore)',
    url: 'https://docs.anthropic.com/en/docs/claude-code/settings',
  }),
  'codex-approval-policy': g({
    basis: 'vendor-doc',
    source: 'OpenAI Codex CLI Configuration Reference (approval_policy)',
    url: 'https://github.com/openai/codex/blob/main/docs/config.md',
  }),
  'codex-sandbox-mode': g({
    basis: 'vendor-doc',
    source: 'OpenAI Codex CLI Configuration Reference (sandbox_mode)',
    url: 'https://github.com/openai/codex/blob/main/docs/config.md',
  }),
  'gemini-checkpointing': g({
    basis: 'vendor-doc',
    source: 'Google Gemini CLI Configuration Reference (general.checkpointing.enabled)',
    url: 'https://github.com/google-gemini/gemini-cli/blob/main/docs/cli/configuration.md',
  }),
  'gemini-respect-gitignore': g({
    basis: 'vendor-doc',
    source: 'Google Gemini CLI Configuration Reference (context.fileFiltering.respectGitIgnore)',
    url: 'https://github.com/google-gemini/gemini-cli/blob/main/docs/cli/configuration.md',
  }),
  'agy-sandbox-review': g({
    basis: 'vendor-doc',
    source: 'Google Antigravity CLI Documentation (Security & Approval Settings)',
    url: 'https://antigravity.google/docs',
  }),
  'opencode-share-manual': g({
    basis: 'vendor-doc',
    source: 'OpenCode Configuration Documentation (share)',
    url: 'https://opencode.ai/docs/config/',
  }),
  'hermes-terminal-approval': g({
    basis: 'vendor-doc',
    source: 'NousResearch Hermes Agent Documentation (approvals.mode)',
    url: 'https://github.com/NousResearch/hermes-agent',
  }),
});

/**
 * Resolve guidance provenance for an advisor recommendation object or catalog ID.
 * Prefers a validated `rec.guidance` declared on the recommendation, falling back to
 * `ADVISOR_GUIDANCE_CATALOG[id]`.
 *
 * @param {Record<string, any> | string | null | undefined} recOrId
 * @returns {Readonly<import('./guidance.js').GuidanceProvenance> | null}
 */
export function resolveAdvisorGuidance(recOrId) {
  if (typeof recOrId === 'string') {
    const id = recOrId.trim().toLowerCase();
    return Object.hasOwn(ADVISOR_GUIDANCE_CATALOG, id) ? ADVISOR_GUIDANCE_CATALOG[id] : null;
  }
  if (!recOrId || typeof recOrId !== 'object') return null;
  if (recOrId.guidance !== undefined) {
    if (!validateGuidance(recOrId.guidance).ok) return null;
    return Object.freeze(/** @type {import('./guidance.js').GuidanceProvenance} */ (cloneGuidance(recOrId.guidance)));
  }
  const id = typeof recOrId.id === 'string' ? recOrId.id.trim().toLowerCase() : '';
  return id && Object.hasOwn(ADVISOR_GUIDANCE_CATALOG, id) ? ADVISOR_GUIDANCE_CATALOG[id] : null;
}

/**
 * Enforce that a Guided Settings Advisor recommendation carries valid required `guidance` provenance.
 * Throws if `rec.guidance` is absent or invalid.
 *
 * @param {Record<string, any>} rec
 * @returns {Readonly<import('./guidance.js').GuidanceProvenance>}
 */
export function assertAdvisorRecommendationGuidance(rec) {
  const id = typeof rec?.id === 'string' && rec.id.trim() ? rec.id.trim() : '<unknown>';
  if (!rec || typeof rec !== 'object') {
    throw new Error(`Advisor recommendation ${id} must be an object with required guidance provenance`);
  }
  return assertValidGuidance(rec.guidance, `advisor recommendation "${id}"`);
}

/**
 * Return a copy of an advisor recommendation guaranteed to carry a valid `guidance` object.
 * Uses `rec.guidance` when explicitly supplied, or attaches from `ADVISOR_GUIDANCE_CATALOG[rec.id]`.
 * Throws if neither provides valid guidance so ungrounded recommendations fail closed.
 *
 * @template {Record<string, any>} T
 * @param {T} rec
 * @returns {T & { guidance: import('./guidance.js').GuidanceProvenance }}
 */
export function requireAdvisorGuidance(rec) {
  const id = typeof rec?.id === 'string' && rec.id.trim() ? rec.id.trim() : '<unknown>';
  if (!rec || typeof rec !== 'object') {
    throw new Error(`Advisor recommendation ${id} must be an object`);
  }
  const resolved = rec.guidance !== undefined ? assertValidGuidance(rec.guidance, `advisor recommendation "${id}"`) : resolveAdvisorGuidance(id);
  if (!resolved) {
    throw new Error(`Advisor recommendation "${id}" is missing required guidance provenance`);
  }
  const plain = cloneGuidance(resolved);
  if (!plain) {
    throw new Error(`Advisor recommendation "${id}" has invalid guidance provenance`);
  }
  return { ...rec, guidance: plain };
}

/**
 * Validate an entire advisor catalog (both `hm` and detected-harness recommendations).
 * Requires every entry to declare a valid `guidance` object directly (strict tripwire mode)
 * unless `allowCatalogFallback: true` is explicitly passed.
 *
 * @param {readonly Record<string, any>[]} catalog
 * @param {{ allowCatalogFallback?: boolean }} [opts]
 * @returns {{ ok: boolean, checked: number, errors: string[] }}
 */
export function validateAdvisorCatalogGuidance(catalog, opts = {}) {
  /** @type {string[]} */
  const errors = [];
  if (!Array.isArray(catalog)) {
    return { ok: false, checked: 0, errors: ['advisor catalog must be an array'] };
  }
  const allowFallback = Boolean(opts?.allowCatalogFallback);
  for (let i = 0; i < catalog.length; i++) {
    const rec = catalog[i];
    const id = typeof rec?.id === 'string' && rec.id.trim() ? rec.id.trim() : `#${i}`;
    if (!rec || typeof rec !== 'object') {
      errors.push(`advisor[${id}]: recommendation must be an object`);
      continue;
    }
    const target = rec.guidance !== undefined ? rec.guidance : allowFallback ? resolveAdvisorGuidance(id) : undefined;
    const res = validateGuidance(target);
    if (!res.ok) {
      errors.push(`advisor[${id}]: ${res.errors.join('; ')}`);
    }
  }
  return { ok: errors.length === 0, checked: catalog.length, errors };
}

/**
 * Serialize an advisor recommendation's `guidance` field for `hm setup --json` output.
 * Throws if guidance is missing or invalid.
 *
 * @param {Record<string, any>} rec
 * @returns {import('./guidance.js').GuidanceProvenance}
 */
export function serializeAdvisorGuidanceForJson(rec) {
  return requireAdvisorGuidance(rec).guidance;
}

/**
 * Render an advisor recommendation's provenance line for CLI text output (`hm setup`).
 * Emits OSC-8 clickable link when terminal supports it and `url` is `https://`; strips in `NO_COLOR`/plain text.
 *
 * @param {Record<string, any>} rec
 * @param {{
 *   indent?: string,
 *   osc8?: boolean,
 *   plain?: boolean,
 *   noColor?: boolean,
 *   env?: Record<string, string | undefined>,
 *   stdout?: { isTTY?: boolean } | null,
 *   styled?: boolean,
 * }} [opts]
 * @returns {string}
 */
export function formatAdvisorGuidanceCliLine(rec, opts = {}) {
  const guidance = resolveAdvisorGuidance(rec);
  if (!guidance) return '';
  const indent = typeof opts?.indent === 'string' ? opts.indent : '        ';
  const line = formatGuidanceCliLine(guidance, opts);
  return line ? `${indent}${line}` : '';
}

/**
 * Render `Basis` + `Source` rows for an advisor recommendation card in the TUI Advisor modal.
 * Emits OSC-8 clickable link when terminal supports it and `url` is `https://`; strips in `NO_COLOR`/plain text.
 *
 * @param {Record<string, any>} rec
 * @param {number} maxWidth
 * @param {{
 *   indent?: string,
 *   osc8?: boolean,
 *   plain?: boolean,
 *   noColor?: boolean,
 *   env?: Record<string, string | undefined>,
 *   stdout?: { isTTY?: boolean } | null,
 * }} [opts]
 * @returns {string[]}
 */
export function buildAdvisorGuidanceTuiLines(rec, maxWidth, opts = {}) {
  const guidance = resolveAdvisorGuidance(rec);
  if (!guidance) return [];
  return buildGuidanceCardLines(guidance, maxWidth, opts);
}
