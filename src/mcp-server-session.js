// Troubleshooting session bridge for `hm mcp-server` (#1026).
// Registers the 4 session/return tools ONLY when a verified troubleshoot session is active,
// and routes omitted `cwd` through `resolveSessionDoctorCwd` so Doctor never scans the sandbox.

import {
  detectTroubleshootSessionGuard,
  discoverTroubleshootSession,
  enqueueTroubleshootOutboxEvent,
  extractDoctorItemHarnessId,
  extractDoctorItemRuleId,
  readTroubleshootSessionContext,
  verifyTroubleshootSession,
} from './troubleshoot-session.js';
import { TROUBLESHOOT_REPORT_INPUT_SCHEMAS, requiresWorkspaceCwdForRecheck } from './troubleshoot-context.js';
import { DOCTOR_SUBRULE_GUIDANCE, resolveDoctorSubruleId } from './doctor-guidance.js';

export const MCP_SESSION_TOOL_DEFINITIONS = Object.freeze([
  Object.freeze({
    name: 'hm_session_context',
    title: 'Troubleshooting Session Context',
    description:
      'Read the full redacted troubleshooting context (primary Doctor finding + sibling findings, or redacted modal output) for the active hm troubleshooting session.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {},
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }),
  Object.freeze({
    name: 'hm_doctor_recheck',
    title: 'Recheck Doctor Findings',
    description:
      'Re-run targeted Doctor diagnostics (using host-only or verified origin workspace scope, never scanning the sandbox) and notify the live hm TUI to refresh.',
    inputSchema: TROUBLESHOOT_REPORT_INPUT_SCHEMAS.recheck,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  }),
  Object.freeze({
    name: 'hm_session_draft_bug',
    title: 'Draft Redacted Bug Report',
    description:
      'Queue a strictly redacted bug report draft into hm\'s Preview modal for user review before anything is submitted to GitHub. Never submits directly.',
    inputSchema: TROUBLESHOOT_REPORT_INPUT_SCHEMAS['bug-draft'],
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  }),
  Object.freeze({
    name: 'hm_session_report_fix',
    title: 'Report Field Fix / Rule Improvement',
    description:
      'Verify a resolved Doctor finding, record an anonymized field-fix entry, and open hm\'s "Field Fix / Rule Improvement" preview modal for user review.',
    inputSchema: TROUBLESHOOT_REPORT_INPUT_SCHEMAS['fix-report'],
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  }),
]);

export const MCP_SESSION_TOOL_NAMES = Object.freeze(MCP_SESSION_TOOL_DEFINITIONS.map((t) => t.name));

/**
 * Discover and verify an active troubleshooting session for `hm mcp-server`.
 *
 * @param {{ sessionDir?: string | null, cwd?: string | null, env?: Record<string, string | undefined>, now?: number, expectUid?: boolean }} [opts]
 * @returns {{ active: boolean, source?: 'arg' | 'env' | 'cwd', sessionDir?: string, outboxDir?: string, meta?: Record<string, any>, code?: string, reason?: string }}
 */
export function resolveActiveMcpSession(opts = {}) {
  return discoverTroubleshootSession(opts);
}

/**
 * Resolve the MCP server's session binding:
 * - Explicit `--session <dir>` fails closed (throws) when invalid or expired.
 * - Valid implicit sessions return the verified active session.
 * - Recognized invalid/expired implicit sessions (or guarded sandbox directories) return a
 *   `hostOnlyFallback: true` marker so session tools stay disabled AND omitted-cwd diagnostics
 *   never scan the troubleshooting scratch directory.
 *
 * @param {{ session?: any, sessionDir?: string | null, cwd?: string | null, env?: Record<string, string | undefined>, now?: number | (() => number), handlerDeps?: Record<string, any> }} [options]
 */
export function resolveMcpSessionBinding(options = {}) {
  const rawNow = options.now ?? options.handlerDeps?.now;
  const resolvedNow = typeof rawNow === 'function' ? rawNow() : rawNow;
  const activeSession = options.session !== undefined
    ? options.session
    : resolveActiveMcpSession({ sessionDir: options.sessionDir, cwd: options.cwd, env: options.env, now: resolvedNow });
  if (typeof options.sessionDir === 'string' && options.sessionDir.trim() && !activeSession?.active) {
    throw new Error(`Invalid or expired troubleshooting session (${activeSession?.reason || activeSession?.code || 'verification failed'}).`);
  }
  if (activeSession?.active) return activeSession;
  if (options.session === undefined) {
    const guarded = detectTroubleshootSessionGuard({ cwd: options.cwd, env: options.env }).blocked;
    // Only treat non-ENOENT discovery failures (e.g. SESSION_EXPIRED, INVALID_META, TOKEN_MISMATCH,
    // UNTRUSTED_SESSION_ROOT) or explicit guard evidence as a sandbox — never an ordinary 24-hex checkout.
    const recognizedInvalid = Boolean(
      activeSession?.code && activeSession.code !== 'NO_SESSION' && activeSession.code !== 'ENOENT'
    );
    if (guarded || recognizedInvalid) {
      return { active: false, hostOnlyFallback: true, code: activeSession?.code || 'SANDBOX_GUARD' };
    }
  }
  return null;
}

/**
 * Resolve the effective Doctor/Ecosystem `cwd` when inside a troubleshooting session so tools
 * NEVER scan the temporary sandbox directory when `cwd` is omitted:
 * - Explicit `rawCwd` is validated normally.
 * - Omitted `rawCwd` in an invalid/expired implicit sandbox session returns `null` (host-only fallback).
 * - Omitted `rawCwd` in a `'workspace'` session resolves `meta.originCwd` (stored only in 0600 meta).
 * - Omitted `rawCwd` in a `'host'` session returns `null` (host-only scan).
 *
 * @param {string | undefined} rawCwd
 * @param {{ active?: boolean, hostOnlyFallback?: boolean, sessionDir?: string, meta?: Record<string, any> } | null | undefined} session
 * @param {(cwd: string | undefined) => Promise<string>} defaultResolveCwd
 * @returns {Promise<string | null>}
 */
export async function resolveSessionDoctorCwd(rawCwd, session, defaultResolveCwd) {
  if (rawCwd !== undefined) {
    return defaultResolveCwd(rawCwd);
  }
  if (session?.hostOnlyFallback === true) {
    return null;
  }
  if (!session?.active) {
    return defaultResolveCwd(undefined);
  }
  if (session.meta?.triggerScope === 'workspace' && typeof session.meta?.originCwd === 'string' && session.meta.originCwd.trim()) {
    try {
      return await defaultResolveCwd(session.meta.originCwd);
    } catch {
      // Origin workspace no longer exists or is invalid; stay host-only rather than scanning the sandbox.
      return null;
    }
  }
  return null;
}

const PROJECT_AUDIT_ONLY_SUBRULES = new Set([
  'instruction-hygiene:mdc-frontmatter',
  'config-syntax:escape',
]);

const EXTRA_SUPPORTED_DOCTOR_SUBRULES = new Set([
  'skill-budget:monolithic-body',
  'skill-budget:description-chars',
  'skill-budget:claude-lazy-load',
  'skill-eager-load:startup-import',
  'instruction-hygiene:nul',
  'instruction-hygiene:collapsed',
  'instruction-hygiene:import-remote',
  'instruction-hygiene:import-unresolved',
  'instruction-hygiene:import-escape',
  'instruction-hygiene:import-missing',
  'instruction-hygiene:import-dangling',
  'instruction-hygiene:import-sym-escape',
  'instruction-hygiene:import-nonfile',
  'instruction-hygiene:import-cycle',
  'instruction-hygiene:import-depth',
  'instruction-hygiene:skill-bom',
  'instruction-hygiene:skill-truncated-fm',
  'instruction-hygiene:skill-unclosed-fm',
  'instruction-hygiene:skill-missing-keys',
]);

function isSupportedDoctorSubruleFilter(normKind) {
  return (
    Object.prototype.hasOwnProperty.call(DOCTOR_SUBRULE_GUIDANCE, normKind) ||
    EXTRA_SUPPORTED_DOCTOR_SUBRULES.has(normKind)
  );
}

/**
 * Filter Doctor diagnostic items by optional `kind`/`ruleId` (including canonical subrule IDs)
 * and/or `harness` identifier.
 *
 * @param {readonly any[] | null | undefined} items
 * @param {{ kind?: string | null, harness?: string | null }} [filter]
 * @returns {any[]}
 */
export function filterDoctorItemsForRecheck(items, { kind = null, harness = null } = {}) {
  const list = Array.isArray(items) ? items : [];
  const normKind = typeof kind === 'string' && kind.trim() ? kind.trim().toLowerCase() : null;
  const normHarness = typeof harness === 'string' && harness.trim() ? harness.trim().toLowerCase() : null;
  if (!normKind && !normHarness) return [...list];
  const isSubruleFilter = Boolean(normKind && normKind.includes(':'));
  return list.filter((item) => {
    if (!item || typeof item !== 'object') return false;
    if (normKind) {
      const explicitRule = typeof item.ruleId === 'string' && item.ruleId.trim() ? item.ruleId.trim().toLowerCase() : '';
      const itemRule = explicitRule || (extractDoctorItemRuleId(item) || '').toLowerCase();
      // Preserve raw-derived canonical ruleId (e.g. config-syntax:skipped) without re-inferring a conflicting rule from filename.
      const itemSubrule = explicitRule ? '' : (resolveDoctorSubruleId(item) || '').toLowerCase();
      const itemKind = typeof item.kind === 'string' ? item.kind.trim().toLowerCase() : '';
      const itemKey = typeof item.key === 'string' ? item.key.trim().toLowerCase() : '';
      const keySubruleMatch =
        isSubruleFilter && (itemKey === normKind || itemKey.startsWith(`${normKind}:`));
      if (itemRule !== normKind && itemSubrule !== normKind && itemKind !== normKind && !keySubruleMatch) {
        return false;
      }
    }
    if (normHarness) {
      const itemHarness = (extractDoctorItemHarnessId(item) || '').toLowerCase();
      if (itemHarness !== normHarness) return false;
    }
    return true;
  });
}

const NODE_RUNTIME_DOCTOR_KINDS = new Set(['node-eol', 'node-outdated', 'node-bundled']);
const LIVE_PROBE_DOCTOR_KINDS = new Set([
  'mcp-live-skipped', 'mcp-context-cost', 'mcp-live-timeout', 'mcp-live-error',
  'live-auth-expired', 'live-auth-conflict', 'live-auth-status',
]);

function getBaseDoctorKind(kind) {
  const norm = typeof kind === 'string' ? kind.trim().toLowerCase() : '';
  if (!norm) return '';
  const colonIdx = norm.indexOf(':');
  return colonIdx > 0 ? norm.slice(0, colonIdx) : norm;
}

function isDesktopDoctorKind(kind) {
  const base = getBaseDoctorKind(kind);
  return base.startsWith('desktop-') || base === 'arch';
}

/**
 * Verify that the detector responsible for `kind` actually ran in this Doctor pass before
 * a zero-match recheck may claim `resolved`. Prevents false "Resolved" verdicts for optional
 * detectors (`node-eol`/`node-outdated`, `desktop-*`, `--live` probes, project-only audits,
 * unsupported subrule filters, or inaccessible workspace scopes).
 *
 * @param {{
 *   kind?: string | null,
 *   harness?: string | null,
 *   primaryKey?: string | null,
 *   triggerScope?: string | null,
 *   explicitCwd?: string | undefined,
 *   targetCwd?: string | null,
 *   diagnostics?: Record<string, any> | null,
 *   detectors?: { desktop?: boolean, nodeRuntime?: boolean, liveProbes?: boolean, liveHarnessProbe?: boolean, workspace?: boolean, projectAudit?: boolean } | null,
 * }} opts
 * @returns {{ covered: boolean, reason: string | null }}
 */
export function checkRecheckDetectorCoverage({
  kind = null,
  harness = null,
  primaryKey = null,
  triggerScope = 'host',
  explicitCwd = undefined,
  targetCwd = null,
  diagnostics = null,
  detectors = null,
} = {}) {
  const normKind = typeof kind === 'string' && kind.trim() ? kind.trim().toLowerCase() : null;
  const baseKind = normKind ? getBaseDoctorKind(normKind) : null;
  const hasHarness = typeof harness === 'string' && harness.trim().length > 0;
  if (normKind && normKind.includes(':') && !isSupportedDoctorSubruleFilter(normKind)) {
    return {
      covered: false,
      reason: `Unsupported Doctor subrule filter "${normKind}"; cannot verify resolution.`,
    };
  }
  if (normKind && PROJECT_AUDIT_ONLY_SUBRULES.has(normKind) && detectors?.projectAudit !== true) {
    return {
      covered: false,
      reason: `Project-audit detector for "${normKind}" did not run in host diagnostics; cannot verify resolution.`,
    };
  }
  if (triggerScope === 'workspace' && explicitCwd === undefined && !targetCwd) {
    return {
      covered: false,
      reason: 'Origin workspace directory is unavailable; pass an explicit local "cwd" to recheck workspace findings.',
    };
  }
  if (requiresWorkspaceCwdForRecheck(normKind, primaryKey) && !targetCwd) {
    return {
      covered: false,
      reason: `Recheck for "${normKind || primaryKey || 'workspace finding'}" requires an accessible local workspace "cwd".`,
    };
  }
  if (
    baseKind &&
    (baseKind === 'skill-budget' || baseKind === 'skill-eager-load' || baseKind === 'skill-broken-reference') &&
    normKind !== 'skill-budget:scan-incomplete' &&
    Array.isArray(diagnostics?.items) &&
    diagnostics.items.some((it) => it?.key === 'skill-budget:scan-incomplete')
  ) {
    return {
      covered: false,
      reason: `Workspace skill scan was truncated (skill-budget:scan-incomplete); cannot verify "${normKind}" as resolved.`,
    };
  }
  if (baseKind === 'repair' && detectors?.liveHarnessProbe !== true) {
    return {
      covered: false,
      reason: 'Cached harness scan does not execute binary health probes; cannot verify "repair" as resolved.',
    };
  }
  if (baseKind && NODE_RUNTIME_DOCTOR_KINDS.has(baseKind)) {
    const ran = Boolean(detectors?.nodeRuntime || (diagnostics?.nodeRuntime && typeof diagnostics.nodeRuntime === 'object'));
    if (!ran) {
      return {
        covered: false,
        reason: `Node.js runtime detector did not run in this recheck; cannot verify "${normKind}" as resolved.`,
      };
    }
  }
  const keyLower = String(primaryKey || '').toLowerCase();
  const isHarnessArchKey = keyLower.startsWith('arch:') && !keyLower.includes('desktop');
  const isDesktopArchKey = keyLower.startsWith('arch-app:') || keyLower.includes('desktop');
  const isDesktopArch =
    baseKind === 'arch' &&
    (isDesktopArchKey || (normKind === 'arch:x64-only' && !isHarnessArchKey && !hasHarness));
  if (baseKind && (baseKind.startsWith('desktop-') || isDesktopArch)) {
    const ran = detectors && typeof detectors.desktop === 'boolean'
      ? detectors.desktop
      : diagnostics?.detectDesktopApps === true;
    if (!ran) {
      return {
        covered: false,
        reason: `Desktop app detector did not run in this recheck; cannot verify "${normKind}" as resolved.`,
      };
    }
  }
  if (baseKind && (LIVE_PROBE_DOCTOR_KINDS.has(baseKind) || baseKind.startsWith('live-') || baseKind.startsWith('mcp-live-'))) {
    const ran = Boolean(detectors?.liveProbes || diagnostics?.liveProbes?.enabled || diagnostics?.summary?.liveProbesEnabled);
    if (!ran) {
      return {
        covered: false,
        reason: `Live probe detector (--live) did not run in this recheck; cannot verify "${normKind}" as resolved.`,
      };
    }
  }
  return { covered: true, reason: null };
}

function projectItemsWithCanonicalSubrules(diagnostics, projectDoctorDiagnostics) {
  const rawItems = Array.isArray(diagnostics?.items) ? diagnostics.items : [];
  const projected = projectDoctorDiagnostics(diagnostics);
  const projItems = Array.isArray(projected?.items) ? projected.items : [];
  return projItems.map((proj, idx) => {
    const raw = rawItems[idx];
    const rawSubrule = raw ? resolveDoctorSubruleId(raw) : null;
    const subrule = rawSubrule || (raw ? null : resolveDoctorSubruleId(proj));
    if (subrule && !proj?.ruleId) {
      return { ...proj, ruleId: subrule };
    }
    return proj;
  });
}

function sanitizeRecheckItem(item) {
  if (!item || typeof item !== 'object') return item;
  const kind = typeof item.kind === 'string' ? item.kind.trim().toLowerCase() : '';
  if (kind.startsWith('statusline-') || kind.startsWith('hook-')) {
    const clean = { ...item };
    delete clean.detail;
    return clean;
  }
  return item;
}

function resolveSessionTargetFields(args, meta, fieldName) {
  const hasExplicit = typeof args[fieldName] === 'string' && args[fieldName].trim().length > 0;
  const primary = hasExplicit
    ? args[fieldName].trim()
    : meta.primaryRuleId || meta.primaryKind || null;
  const harness = typeof args.harness === 'string' && args.harness.trim()
    ? args.harness.trim()
    : !hasExplicit && meta.primaryHarness
      ? meta.primaryHarness
      : null;
  return { primary, harness };
}

async function runDoctorRecheckTool(args, signal, deps) {
  const { session, assertActiveSession, verifyOpts, runHostDiagnostics, projectDoctorDiagnostics } = deps;
  const verified = assertActiveSession();
  const meta = verified.meta || session.meta;
  const { primary: kind, harness } = resolveSessionTargetFields(args, meta, 'kind');
  if (!kind && !harness) {
    return {
      ok: false, verified: false, verifiedStatus: 'unverified', kind: null, harness: null,
      resolved: null, remainingCount: null, totalFindings: null, items: [], notifiedTui: false,
      reason: 'No Doctor finding kind or harness target is associated with this session; specify "kind" or "harness" to run a targeted Doctor recheck.',
    };
  }
  const { diagnostics, targetCwd, detectors = null } = await runHostDiagnostics(
    { cwd: args.cwd, includeDesktop: isDesktopDoctorKind(kind) },
    signal
  );
  const coverage = checkRecheckDetectorCoverage({
    kind, harness, primaryKey: meta.primaryKey || null, triggerScope: meta.triggerScope || 'host',
    explicitCwd: args.cwd, targetCwd, diagnostics, detectors,
  });
  if (!coverage.covered) {
    return {
      ok: false, verified: false, verifiedStatus: 'unverified', kind, harness,
      resolved: null, remainingCount: null, totalFindings: null, items: [], notifiedTui: false,
      reason: coverage.reason,
    };
  }
  const allItems = projectItemsWithCanonicalSubrules(diagnostics, projectDoctorDiagnostics);
  const matching = filterDoctorItemsForRecheck(allItems, { kind, harness }).map(sanitizeRecheckItem);
  const remainingCount = matching.length;
  const resolved = remainingCount === 0;
  let notifiedTui = false;
  if (args.notifyTui !== false) {
    const queued = enqueueTroubleshootOutboxEvent(
      session.sessionDir,
      'recheck',
      {
        kind, harness, resolved, remainingCount,
        ...(args.cwd !== undefined ? { explicitCwdUsed: true } : {}),
        summary: resolved ? `Recheck passed (${kind || 'doctor'} resolved)` : `Recheck found ${remainingCount} matching finding(s)`,
      },
      verifyOpts()
    );
    notifiedTui = queued.ok;
  }
  return { ok: true, kind, harness, resolved, remainingCount, totalFindings: allItems.length, items: matching, notifiedTui };
}

async function runReportFixTool(args, signal, deps) {
  const { session, assertActiveSession, verifyOpts, runHostDiagnostics, projectDoctorDiagnostics } = deps;
  const verified = assertActiveSession();
  const meta = verified.meta || session.meta;
  const { primary: ruleId, harness } = resolveSessionTargetFields(args, meta, 'ruleId');
  let verifiedStatus = 'unverified';
  let remainingCount = null;
  if (args.recheck !== false && (ruleId || harness) && typeof runHostDiagnostics === 'function') {
    try {
      const { diagnostics, targetCwd, detectors = null } = await runHostDiagnostics(
        { cwd: args.cwd, includeDesktop: isDesktopDoctorKind(ruleId) },
        signal
      );
      const coverage = checkRecheckDetectorCoverage({
        kind: ruleId, harness, primaryKey: meta.primaryKey || null, triggerScope: meta.triggerScope || 'host',
        explicitCwd: args.cwd, targetCwd, diagnostics, detectors,
      });
      if (coverage.covered) {
        const allItems = projectItemsWithCanonicalSubrules(diagnostics, projectDoctorDiagnostics);
        const matching = filterDoctorItemsForRecheck(allItems, { kind: ruleId, harness });
        remainingCount = matching.length;
        verifiedStatus = remainingCount === 0 ? 'resolved' : 'still-detected';
      }
    } catch (err) {
      if (signal?.aborted || err?.name === 'AbortError') throw err;
      verifiedStatus = 'unverified';
      remainingCount = null;
    }
  }
  const queued = enqueueTroubleshootOutboxEvent(
    session.sessionDir,
    'fix-report',
    {
      ...args, ruleId, harness, verifiedStatus, remainingCount,
      ...(args.cwd !== undefined ? { explicitCwdUsed: true } : {}),
    },
    verifyOpts()
  );
  if (!queued.ok) throw new Error(queued.error || 'Failed to queue field fix report.');
  return {
    ok: true, queued: true, eventId: queued.eventId, type: 'fix-report',
    verifiedStatus, remainingCount, reviewRequired: true,
    message: 'Queued redacted field fix report for verification and review in hm Preview modal.',
  };
}

/**
 * Build the 4 MCP tool handlers bound to a verified active troubleshooting session.
 *
 * @param {{
 *   session: { active: true, sessionDir: string, outboxDir: string, meta: Record<string, any> },
 *   allowWrite?: boolean,
 *   homeDir?: string,
 *   token?: string | null,
 *   runHostDiagnostics: (args: { cwd?: string, includeDesktop?: boolean }, signal?: AbortSignal | null) => Promise<{ diagnostics: any, targetCwd: string | null, detectors?: Record<string, boolean> }>,
 *   projectDoctorDiagnostics: (diag: any) => Record<string, any>,
 *   now?: () => number,
 * }} ctx
 * @returns {Record<string, (args: Record<string, any>, callCtx: { signal?: AbortSignal | null }) => Promise<any>>}
 */
export function createSessionToolHandlers(ctx) {
  const { session, homeDir, token = null, runHostDiagnostics, projectDoctorDiagnostics } = ctx;
  const getNow = typeof ctx.now === 'function' ? ctx.now : () => Date.now();
  const verifyOpts = () => ({ now: getNow(), token, homeDir });
  const assertActiveSession = () => {
    const verified = verifyTroubleshootSession(session.sessionDir, verifyOpts());
    if (!verified.ok) throw new Error(`Troubleshooting session is no longer valid: ${verified.reason}`);
    return verified;
  };
  const shared = { session, assertActiveSession, verifyOpts, runHostDiagnostics, projectDoctorDiagnostics };

  return {
    async hm_session_context() {
      const readRes = readTroubleshootSessionContext(session.sessionDir, verifyOpts());
      if (!readRes.ok) throw new Error(`Unable to read troubleshooting session context: ${readRes.reason}`);
      return {
        sessionId: readRes.meta.sessionId,
        trigger: readRes.meta.trigger,
        triggerScope: readRes.meta.triggerScope,
        allowWrite: ctx.allowWrite === true,
        expiresAt: new Date(readRes.meta.expiresAt).toISOString(),
        context: readRes.context,
      };
    },
    hm_doctor_recheck: (args, { signal }) => runDoctorRecheckTool(args, signal, shared),
    async hm_session_draft_bug(args) {
      const verified = assertActiveSession();
      const meta = verified.meta || session.meta;
      const { primary: ruleId, harness } = resolveSessionTargetFields(args, meta, 'ruleId');
      const queued = enqueueTroubleshootOutboxEvent(session.sessionDir, 'bug-draft', { ...args, ruleId, harness }, verifyOpts());
      if (!queued.ok) throw new Error(queued.error || 'Failed to queue bug report draft.');
      return {
        ok: true, queued: true, eventId: queued.eventId, type: 'bug-draft', reviewRequired: true,
        message: 'Queued redacted bug draft for user review in hm Preview modal. Nothing was submitted to GitHub.',
      };
    },
    hm_session_report_fix: (args, { signal }) => runReportFixTool(args, signal, shared),
  };
}
