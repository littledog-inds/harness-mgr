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
} from './troubleshoot-session.js';
import { requiresWorkspaceCwdForRecheck } from './troubleshoot-context.js';

const CWD_PROPERTY = Object.freeze({
  type: 'string',
  minLength: 1,
  maxLength: 1024,
  description: 'Optional local project/workspace directory path (remote/UNC/WSL network paths are rejected).',
});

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
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        kind: {
          type: 'string',
          minLength: 1,
          maxLength: 120,
          description: 'Optional Doctor diagnostic kind / ruleId to filter (defaults to the session primary finding kind).',
        },
        harness: {
          type: 'string',
          minLength: 1,
          maxLength: 120,
          description: 'Optional harness id to filter (defaults to the session primary harness when applicable).',
        },
        cwd: CWD_PROPERTY,
        notifyTui: {
          type: 'boolean',
          description: 'Notify the live hm TUI via the session outbox to refresh Doctor (default true).',
        },
      },
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }),
  Object.freeze({
    name: 'hm_session_draft_bug',
    title: 'Draft Redacted Bug Report',
    description:
      'Queue a strictly redacted bug report draft into hm\'s Preview modal for user review before anything is submitted to GitHub. Never submits directly.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['title', 'summary'],
      properties: {
        title: { type: 'string', minLength: 3, maxLength: 160, description: 'Short descriptive bug title.' },
        summary: { type: 'string', minLength: 3, maxLength: 4000, description: 'Redacted problem summary.' },
        reproSteps: {
          type: 'array',
          maxItems: 20,
          items: { type: 'string', maxLength: 400 },
          description: 'Optional ordered reproduction steps.',
        },
        rootCause: { type: 'string', maxLength: 2000, description: 'Optional diagnosed root cause.' },
        expectedBehavior: { type: 'string', maxLength: 1000, description: 'Optional expected behavior.' },
        actualBehavior: { type: 'string', maxLength: 1000, description: 'Optional observed behavior.' },
        ruleId: { type: 'string', maxLength: 120, description: 'Optional Doctor rule/kind id.' },
        harness: { type: 'string', maxLength: 120, description: 'Optional harness id.' },
      },
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  }),
  Object.freeze({
    name: 'hm_session_report_fix',
    title: 'Report Field Fix / Rule Improvement',
    description:
      'Verify a resolved Doctor finding, record an anonymized field-fix entry, and open hm\'s "Field Fix / Rule Improvement" preview modal for user review.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['summary'],
      properties: {
        summary: { type: 'string', minLength: 3, maxLength: 2000, description: 'Concise summary of the fix applied.' },
        rootCause: { type: 'string', maxLength: 2000, description: 'Optional root cause that triggered the finding.' },
        stepsTaken: {
          type: 'array',
          maxItems: 20,
          items: { type: 'string', maxLength: 400 },
          description: 'Optional concrete fix steps performed.',
        },
        ruleImprovement: {
          type: 'string',
          maxLength: 2000,
          description: 'Optional suggestion to improve hm Doctor detection, guidance, or auto-fixers.',
        },
        ruleId: { type: 'string', maxLength: 120, description: 'Optional Doctor rule/kind id.' },
        harness: { type: 'string', maxLength: 120, description: 'Optional harness id.' },
        recheck: {
          type: 'boolean',
          description: 'Run a targeted Doctor recheck immediately to verify Resolved vs Still detected (default true).',
        },
        cwd: CWD_PROPERTY,
      },
    },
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
 * @param {{ session?: any, sessionDir?: string | null, cwd?: string | null, env?: Record<string, string | undefined>, now?: number }} [options]
 */
export function resolveMcpSessionBinding(options = {}) {
  const activeSession = options.session !== undefined
    ? options.session
    : resolveActiveMcpSession({ sessionDir: options.sessionDir, cwd: options.cwd, env: options.env, now: options.now });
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

/**
 * Filter Doctor diagnostic items by optional `kind`/`ruleId` and/or `harness` identifier.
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
  return list.filter((item) => {
    if (!item || typeof item !== 'object') return false;
    if (normKind) {
      const itemRule = (extractDoctorItemRuleId(item) || '').toLowerCase();
      const itemKind = typeof item.kind === 'string' ? item.kind.trim().toLowerCase() : '';
      if (itemRule !== normKind && itemKind !== normKind) return false;
    }
    if (normHarness) {
      const itemHarness = (extractDoctorItemHarnessId(item) || '').toLowerCase();
      if (itemHarness !== normHarness) return false;
    }
    return true;
  });
}

const NODE_RUNTIME_DOCTOR_KINDS = new Set(['node-eol', 'node-outdated']);
const LIVE_PROBE_DOCTOR_KINDS = new Set([
  'mcp-live-skipped', 'mcp-context-cost', 'mcp-live-timeout', 'mcp-live-error',
  'live-auth-expired', 'live-auth-conflict', 'live-auth-status',
]);

function isDesktopDoctorKind(kind) {
  const norm = typeof kind === 'string' ? kind.trim().toLowerCase() : '';
  return norm.startsWith('desktop-') || norm === 'arch';
}

/**
 * Verify that the detector responsible for `kind` actually ran in this Doctor pass before
 * a zero-match recheck may claim `resolved`. Prevents false "Resolved" verdicts for optional
 * detectors (`node-eol`/`node-outdated`, `desktop-*`, `--live` probes, project-only audits,
 * or inaccessible workspace scopes).
 *
 * @param {{
 *   kind?: string | null,
 *   primaryKey?: string | null,
 *   triggerScope?: string | null,
 *   explicitCwd?: string | undefined,
 *   targetCwd?: string | null,
 *   diagnostics?: Record<string, any> | null,
 *   detectors?: { desktop?: boolean, nodeRuntime?: boolean, liveProbes?: boolean, liveHarnessProbe?: boolean, workspace?: boolean } | null,
 * }} opts
 * @returns {{ covered: boolean, reason: string | null }}
 */
export function checkRecheckDetectorCoverage({
  kind = null,
  primaryKey = null,
  triggerScope = 'host',
  explicitCwd = undefined,
  targetCwd = null,
  diagnostics = null,
  detectors = null,
} = {}) {
  const normKind = typeof kind === 'string' && kind.trim() ? kind.trim().toLowerCase() : null;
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
  if (normKind === 'repair' && detectors?.liveHarnessProbe !== true) {
    return {
      covered: false,
      reason: 'Cached harness scan does not execute binary health probes; cannot verify "repair" as resolved.',
    };
  }
  if (normKind && NODE_RUNTIME_DOCTOR_KINDS.has(normKind)) {
    const ran = Boolean(detectors?.nodeRuntime || (diagnostics?.nodeRuntime && typeof diagnostics.nodeRuntime === 'object'));
    if (!ran) {
      return {
        covered: false,
        reason: `Node.js runtime detector did not run in this recheck; cannot verify "${normKind}" as resolved.`,
      };
    }
  }
  if (normKind && (normKind.startsWith('desktop-') || (normKind === 'arch' && (String(primaryKey || '').toLowerCase().startsWith('arch-app:') || String(primaryKey || '').toLowerCase().includes('desktop'))))) {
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
  if (normKind && (LIVE_PROBE_DOCTOR_KINDS.has(normKind) || normKind.startsWith('live-') || normKind.startsWith('mcp-live-'))) {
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

  return {
    async hm_session_context() {
      const readRes = readTroubleshootSessionContext(session.sessionDir, verifyOpts());
      if (!readRes.ok) {
        throw new Error(`Unable to read troubleshooting session context: ${readRes.reason}`);
      }
      return {
        sessionId: readRes.meta.sessionId,
        trigger: readRes.meta.trigger,
        triggerScope: readRes.meta.triggerScope,
        allowWrite: ctx.allowWrite === true,
        expiresAt: new Date(readRes.meta.expiresAt).toISOString(),
        context: readRes.context,
      };
    },

    async hm_doctor_recheck(args, { signal }) {
      const kind = typeof args.kind === 'string' && args.kind.trim()
        ? args.kind.trim()
        : session.meta.primaryRuleId || session.meta.primaryKind || null;
      const harness = typeof args.harness === 'string' && args.harness.trim()
        ? args.harness.trim()
        : !args.kind && session.meta.primaryHarness
          ? session.meta.primaryHarness
          : null;

      const { diagnostics, targetCwd, detectors = null } = await runHostDiagnostics(
        { cwd: args.cwd, includeDesktop: isDesktopDoctorKind(kind) },
        signal
      );
      const coverage = checkRecheckDetectorCoverage({
        kind,
        primaryKey: session.meta.primaryKey || null,
        triggerScope: session.meta.triggerScope || 'host',
        explicitCwd: args.cwd,
        targetCwd,
        diagnostics,
        detectors,
      });
      if (!coverage.covered) {
        return {
          ok: false,
          verified: false,
          verifiedStatus: 'unverified',
          kind,
          harness,
          resolved: null,
          remainingCount: null,
          totalFindings: null,
          items: [],
          notifiedTui: false,
          reason: coverage.reason,
        };
      }
      const projected = projectDoctorDiagnostics(diagnostics);
      const allItems = Array.isArray(projected?.items) ? projected.items : [];
      const matching = filterDoctorItemsForRecheck(allItems, { kind, harness }).map(sanitizeRecheckItem);
      const remainingCount = matching.length;
      const resolved = remainingCount === 0;

      let notifiedTui = false;
      if (args.notifyTui !== false) {
        const queued = enqueueTroubleshootOutboxEvent(
          session.sessionDir,
          'recheck',
          {
            kind,
            harness,
            resolved,
            remainingCount,
            ...(args.cwd !== undefined ? { explicitCwdUsed: true } : {}),
            summary: resolved
              ? `Recheck passed (${kind || 'doctor'} resolved)`
              : `Recheck found ${remainingCount} matching finding(s)`,
          },
          verifyOpts()
        );
        notifiedTui = queued.ok;
      }

      return {
        ok: true,
        kind,
        harness,
        resolved,
        remainingCount,
        totalFindings: allItems.length,
        items: matching,
        notifiedTui,
      };
    },

    async hm_session_draft_bug(args) {
      const hasExplicitRuleId = typeof args.ruleId === 'string' && args.ruleId.trim().length > 0;
      const ruleId = hasExplicitRuleId
        ? args.ruleId.trim()
        : session.meta.primaryRuleId || session.meta.primaryKind || null;
      const harness = typeof args.harness === 'string' && args.harness.trim()
        ? args.harness.trim()
        : !hasExplicitRuleId && session.meta.primaryHarness
          ? session.meta.primaryHarness
          : null;
      const queued = enqueueTroubleshootOutboxEvent(
        session.sessionDir,
        'bug-draft',
        {
          ...args,
          ruleId,
          harness,
        },
        verifyOpts()
      );
      if (!queued.ok) {
        throw new Error(queued.error || 'Failed to queue bug report draft.');
      }
      return {
        ok: true,
        queued: true,
        eventId: queued.eventId,
        type: 'bug-draft',
        reviewRequired: true,
        message: 'Queued redacted bug draft for user review in hm Preview modal. Nothing was submitted to GitHub.',
      };
    },

    async hm_session_report_fix(args, { signal }) {
      const hasExplicitRuleId = typeof args.ruleId === 'string' && args.ruleId.trim().length > 0;
      const ruleId = hasExplicitRuleId
        ? args.ruleId.trim()
        : session.meta.primaryRuleId || session.meta.primaryKind || null;
      const harness = typeof args.harness === 'string' && args.harness.trim()
        ? args.harness.trim()
        : !hasExplicitRuleId && session.meta.primaryHarness
          ? session.meta.primaryHarness
          : null;

      let verifiedStatus = 'unverified';
      let remainingCount = null;
      if (args.recheck !== false && (ruleId || harness) && typeof runHostDiagnostics === 'function') {
        try {
          const { diagnostics, targetCwd, detectors = null } = await runHostDiagnostics(
            { cwd: args.cwd, includeDesktop: isDesktopDoctorKind(ruleId) },
            signal
          );
          const coverage = checkRecheckDetectorCoverage({
            kind: ruleId,
            primaryKey: session.meta.primaryKey || null,
            triggerScope: session.meta.triggerScope || 'host',
            explicitCwd: args.cwd,
            targetCwd,
            diagnostics,
            detectors,
          });
          if (coverage.covered) {
            const projected = projectDoctorDiagnostics(diagnostics);
            const matching = filterDoctorItemsForRecheck(projected?.items, { kind: ruleId, harness });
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
          ...args,
          ruleId,
          harness,
          verifiedStatus,
          remainingCount,
          ...(args.cwd !== undefined ? { explicitCwdUsed: true } : {}),
        },
        verifyOpts()
      );
      if (!queued.ok) {
        throw new Error(queued.error || 'Failed to queue field fix report.');
      }
      return {
        ok: true,
        queued: true,
        eventId: queued.eventId,
        type: 'fix-report',
        verifiedStatus,
        remainingCount,
        reviewRequired: true,
        message: 'Queued redacted field fix report for verification and review in hm Preview modal.',
      };
    },
  };
}
