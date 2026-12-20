// Work-safe offline diagnostic export/import bundle (#687).
// Exports `.json` or `.md` redacted bundles with an explicit pre-save redaction self-check summary,
// and imports them on a personal machine for pattern analysis, AI-agent handoff, local #675 journal
// merge, or selective deduplicated GitHub issue filing via #675's uploader.
// Zero runtime dependencies; shell: false everywhere.

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { getAppVersion } from './app-version.js';
import { GITHUB_REPO, resolveSafeGhExecutable, runCommandAsync, submitBugReportViaGh } from './bug-report.js';
import { groupDoctorItemsForSummary } from './doctor-batch.js';
import {
  collectEnterpriseRedactionContext,
  redactEnterpriseText,
  redactEnterpriseValue,
  verifyBundleRedaction,
} from './doctor-bundle-redact.js';
import { getFixTierBadge, getItemFixTier } from './doctor/fixers/tiers.js';
import { isRemoteOrWslUncPath } from './ecosystem/shared.js';
import { sanitizeErrorEntry, updateErrorJournal } from './error-journal.js';
import { mapGhIssue, parseIssueNumber, uploadErrorBatch } from './error-upload.js';
import { lstatSafe, readRegularFileNoFollowSafe, writeFileAtomic } from './fs-safe.js';
import { JSON_SCHEMA_VERSION } from './json-contracts.js';
import { IS_WIN } from './platform.js';

export {
  collectEnterpriseRedactionContext,
  redactEnterpriseText,
  redactEnterpriseValue,
  verifyBundleRedaction,
};

export const BUNDLE_TYPE = 'hm-doctor-offline-bundle';
export const BUNDLE_VERSION = 1;
const MAX_BUNDLE_READ_BYTES = 5 * 1024 * 1024; // 5 MiB
const GH_REPO_ARG = `github.com/${GITHUB_REPO}`;
const MD_JSON_START = '<!-- hm-doctor-bundle-json:start -->';
const MD_JSON_END = '<!-- hm-doctor-bundle-json:end -->';

function fenceSafe(text) {
  return String(text ?? '').replace(/`{3,}/g, (m) => m.split('').join('\u200b'));
}

function escapeMd(text) {
  return String(text ?? '').replace(/[\\|]/g, '\\$&').replace(/\r?\n/g, ' ');
}

function projectFindingForBundle(item, ctx) {
  const tier = item?.fixTier || getItemFixTier(item);
  const harnessId =
    typeof item?.harness === 'object' && item.harness
      ? item.harness.id
      : item?.harnessId || (typeof item?.harness === 'string' ? item.harness : null);
  const kind = String(item?.kind || 'unknown');
  const title = redactEnterpriseText(item?.title || kind, ctx);
  const detail = redactEnterpriseText(item?.detail || '', ctx);
  const subtitle = redactEnterpriseText(item?.subtitle || '', ctx);
  const relPath = item?.path ? redactEnterpriseText(item.path, ctx) : null;
  const fpMaterial = `${kind}\n${harnessId || ''}\n${title.toLowerCase().replace(/\d+/g, '#')}`;
  const fingerprint = crypto.createHash('sha256').update(fpMaterial).digest('hex').slice(0, 16);
  return {
    fingerprint,
    key: item?.key ? redactEnterpriseText(item.key, ctx) : `${kind}:${fingerprint}`,
    kind,
    severity: item?.severity === 'error' ? 'error' : item?.severity === 'warn' ? 'warn' : 'info',
    fixTier: tier,
    fixTierBadge: kind === 'path-pending-restart' ? '[info]' : getFixTierBadge(tier),
    harnessId: harnessId ? redactEnterpriseText(harnessId, ctx) : null,
    title,
    subtitle: subtitle || null,
    detail: detail || null,
    path: relPath,
  };
}

/**
 * Build a complete, strictly redacted offline Doctor diagnostic bundle with an explicit
 * pre-save redaction self-check summary.
 *
 * @param {Record<string, any>} opts
 */
export function buildOfflineDoctorBundle(opts = {}) {
  const ctx = collectEnterpriseRedactionContext({
    homeDir: opts.homeDir,
    cwd: opts.cwd,
    username: opts.username,
    hostname: opts.hostname,
    workRepoNames: opts.workRepoNames,
    workOrgNames: opts.workOrgNames,
  });

  const diag = opts.diagnostics || { items: [], summary: {} };
  const rawItems = Array.isArray(diag.items) ? diag.items : [];
  const findings = rawItems.map((it) => projectFindingForBundle(it, ctx));
  const grouped = groupDoctorItemsForSummary(rawItems);

  const installedHarnesses = (Array.isArray(opts.harnesses) ? opts.harnesses : [])
    .filter((h) => h && h.installed)
    .map((h) => ({
      id: redactEnterpriseText(h.id || '', ctx),
      name: redactEnterpriseText(h.name || h.id || '', ctx),
      version: redactEnterpriseText(h.installedVersion || 'unknown', ctx),
      health: redactEnterpriseText(h.health || 'ok', ctx),
      source: redactEnterpriseText(h.source || 'unknown', ctx),
      arch: redactEnterpriseText(h.arch || 'unknown', ctx),
      inPath: Boolean(h.inPath),
    }));

  const nativeDoctors = (Array.isArray(opts.nativeDoctors) ? opts.nativeDoctors : []).map((nd) => ({
    id: redactEnterpriseText(nd.id || '', ctx),
    name: redactEnterpriseText(nd.name || nd.id || '', ctx),
    command: redactEnterpriseText(nd.command || '', ctx),
    ok: Boolean(nd.ok),
    skipped: Boolean(nd.skipped),
    exitCode: Number.isInteger(nd.exitCode) ? nd.exitCode : null,
    lines: (Array.isArray(nd.lines) ? nd.lines : []).map((l) => redactEnterpriseText(l, ctx)),
    truncated: Boolean(nd.truncated),
  }));

  const liveProbes = opts.liveProbes?.enabled
    ? redactEnterpriseValue(
        {
          enabled: true,
          summary: opts.liveProbes.summary || null,
          mcpServers: (opts.liveProbes.mcpServers || []).map((s) => ({
            name: s.name ?? null,
            harnessId: s.harnessId ?? null,
            transport: s.transport ?? null,
            scope: s.scope ?? 'global',
            status: s.status ?? null,
            severity: s.severity ?? null,
            toolCount: s.toolCount ?? null,
            contextTokens: s.contextTokens ?? null,
            latencyMs: Number(s.latencyMs || 0),
            error: s.error ?? null,
          })),
          auth: (opts.liveProbes.auth || []).map((a) => ({
            harnessId: a.harnessId ?? null,
            name: a.name ?? null,
            tokenStatus: a.tokenStatus ?? 'missing',
            expiryAge: a.expiryAge ?? null,
            cliStatus: a.cliStatus ?? 'not-run',
            severity: a.severity ?? 'info',
            conflicts: (a.conflicts || []).map((cf) => ({ envVar: cf.envVar ?? null })),
          })),
        },
        ctx
      )
    : { enabled: false, summary: null, mcpServers: [], auth: [] };

  const rawErrorEntries = Array.isArray(opts.errorEntries) ? opts.errorEntries : [];
  const unfiledErrors = rawErrorEntries
    .filter((e) => e && e.state === 'new')
    .map((e) => {
      const sanitized = sanitizeErrorEntry(redactEnterpriseValue(e, ctx));
      return sanitized ? redactEnterpriseValue(sanitized, ctx) : null;
    })
    .filter(Boolean);

  const projectAudit = opts.projectAudit
    ? {
        summary: opts.projectAudit.summary || { total: 0, errors: 0, warnings: 0, info: 0 },
        findings: (opts.projectAudit.items || []).map((it) => projectFindingForBundle(it, ctx)),
      }
    : null;

  const baseBundle = {
    schemaVersion: JSON_SCHEMA_VERSION,
    bundleType: BUNDLE_TYPE,
    bundleVersion: BUNDLE_VERSION,
    generatedAt: opts.generatedAt || new Date().toISOString(),
    environment: {
      hmVersion: redactEnterpriseText(opts.appVersion || getAppVersion(), ctx),
      platform: String(opts.platform || process.platform),
      arch: String(opts.arch || process.arch),
      nodeVersion: String(opts.nodeVersion || process.version),
      installedHarnesses,
    },
    summary: {
      totalFindings: findings.length,
      errors: grouped.bySeverity.error,
      warnings: grouped.bySeverity.warn,
      info: grouped.bySeverity.info,
      byTier: grouped.byTier,
      byGroup: grouped.byGroup,
      byKind: grouped.byKind,
      nativeDoctorsRun: nativeDoctors.length,
      nativeDoctorsFailed: nativeDoctors.filter((n) => !n.ok && !n.skipped).length,
      liveProbesEnabled: Boolean(liveProbes.enabled),
      unfiledErrors: unfiledErrors.length,
    },
    grouped,
    findings,
    nativeDoctors,
    liveProbes,
    ...(projectAudit ? { projectAudit } : {}),
    errorJournal: {
      totalRecorded: rawErrorEntries.length,
      unfiledCount: unfiledErrors.length,
      entries: unfiledErrors,
    },
  };

  const preCheck = verifyBundleRedaction(JSON.stringify(baseBundle, null, 2), ctx, { bundle: baseBundle });
  const bundle = { ...baseBundle, redactionSelfCheck: preCheck };
  const finalCheck = verifyBundleRedaction(`${JSON.stringify(bundle, null, 2)}\n`, ctx, { bundle: baseBundle });
  bundle.redactionSelfCheck = finalCheck;

  return { bundle, jsonText: `${JSON.stringify(bundle, null, 2)}\n`, redactionSelfCheck: finalCheck, ctx };
}

/**
 * Format an offline Doctor bundle as a strictly redacted Markdown file with an embedded
 * machine-readable JSON block for lossless `hm doctor import` / `hm errors import` round-trip.
 *
 * @param {any} bundle
 * @param {ReturnType<typeof collectEnterpriseRedactionContext>} ctx
 */
export function formatOfflineDoctorBundleMarkdown(bundle, ctx) {
  const s = bundle.summary || {};
  const env = bundle.environment || {};
  const lines = [
    '# Harness Manager Offline Diagnostic Bundle',
    '',
    `- **Bundle Format:** \`${BUNDLE_TYPE}\` v${BUNDLE_VERSION}`,
    `- **Generated:** \`${bundle.generatedAt}\``,
    `- **hm Version:** \`${escapeMd(env.hmVersion || 'unknown')}\``,
    `- **Environment:** \`${escapeMd(env.platform || 'unknown')}\` (\`${escapeMd(env.arch || 'unknown')}\`), Node.js \`${escapeMd(env.nodeVersion || 'unknown')}\``,
    '',
    '## Redaction Self-Check',
    '',
    `- **Status:** ${bundle.redactionSelfCheck?.passed ? 'PASSED (0 leaks)' : 'FAILED'}`,
    `- **Summary:** ${bundle.redactionSelfCheck?.summary || 'Not run'}`,
    '',
    '## Summary',
    '',
    `- **Doctor Findings:** ${s.totalFindings || 0} (${s.errors || 0} errors, ${s.warnings || 0} warnings, ${s.info || 0} info)`,
    `- **By Tier:** Tier 1 Safe=${s.byTier?.['safe-auto'] || 0}, Tier 2 Confirm=${s.byTier?.['confirm-with-diff'] || 0}, Tier 3 Manual=${s.byTier?.['manual-guided'] || 0}`,
    `- **By Group:** MCP=${s.byGroup?.mcp || 0}, Skills=${s.byGroup?.skills || 0}, PATH=${s.byGroup?.path || 0}, Hooks=${s.byGroup?.hooks || 0}, LSP=${s.byGroup?.lsp || 0}, Other=${s.byGroup?.other || 0}`,
    `- **Unfiled Error Journal Entries (#675):** ${s.unfiledErrors || 0}`,
    `- **Native Harness Doctors:** ${s.nativeDoctorsRun || 0} run (${s.nativeDoctorsFailed || 0} failed)`,
    '',
    '## Installed Harnesses',
    '',
  ];

  const harnesses = Array.isArray(env.installedHarnesses) ? env.installedHarnesses : [];
  if (harnesses.length === 0) {
    lines.push('_No installed harnesses detected._');
  } else {
    lines.push('| Harness | Version | Health | Source | Arch | PATH |');
    lines.push('| --- | --- | --- | --- | --- | --- |');
    for (const h of harnesses) {
      lines.push(
        `| ${escapeMd(h.name)} | ${escapeMd(h.version)} | ${escapeMd(h.health)} | ${escapeMd(h.source)} | ${escapeMd(h.arch)} | ${h.inPath ? 'yes' : 'no'} |`
      );
    }
  }
  lines.push('');

  lines.push('## Doctor Findings', '');
  const findings = Array.isArray(bundle.findings) ? bundle.findings : [];
  if (findings.length === 0) {
    lines.push('_All Doctor checks passed cleanly._');
  } else {
    for (const f of findings) {
      lines.push(
        `- **[${String(f.severity || 'info').toUpperCase()}]** ${f.fixTierBadge || ''} \`${f.kind}\` ${f.title}${f.detail ? ` — ${f.detail}` : ''}`
      );
    }
  }
  lines.push('');

  if (Array.isArray(bundle.nativeDoctors) && bundle.nativeDoctors.length > 0) {
    lines.push('## Native Harness Doctors', '');
    for (const nd of bundle.nativeDoctors) {
      lines.push(`### ${nd.name} (\`${nd.command}\`) — ${nd.ok ? 'PASS' : 'FAIL'}`, '');
      if (nd.lines?.length) {
        lines.push('```text', ...nd.lines.map(fenceSafe), '```', '');
      }
    }
  }

  const errEntries = bundle.errorJournal?.entries || [];
  if (errEntries.length > 0) {
    lines.push('## Unfiled Error Journal Entries (#675)', '');
    for (const e of errEntries) {
      lines.push(`- \`${e.id}\` (${e.count}x, \`${e.code}\`): ${e.message}`);
    }
    lines.push('');
  }

  lines.push(
    '## Machine-Readable Bundle Payload',
    '',
    MD_JSON_START,
    '```json',
    JSON.stringify(bundle, null, 2),
    '```',
    MD_JSON_END,
    ''
  );

  const mdText = lines.join('\n');
  const mdCheck = verifyBundleRedaction(mdText, ctx, { bundle });
  return { markdownText: mdText, redactionSelfCheck: mdCheck };
}

/**
 * Write an offline bundle atomically with mode 0600, failing closed if redaction self-check failed
 * or if the target path is a symlink or remote/UNC path.
 *
 * @param {string} outputPath
 * @param {string} content
 * @param {{ passed: boolean, summary: string, totalLeaks?: number }} selfCheck
 * @returns {{ ok: boolean, path: string | null, stdout: boolean, bytes: number, error?: string, code?: string }}
 * @feature config-writes
 * @boundary Writes strictly redacted offline diagnostic bundles atomically with mode 0600 after passing the pre-save redaction self-check, refusing symlinks and remote/UNC paths.
 */
export function writeOfflineDoctorBundle(outputPath, content, selfCheck) {
  if (!selfCheck?.passed) {
    return {
      ok: false,
      path: null,
      stdout: false,
      bytes: 0,
      code: 'REDACTION_SELF_CHECK_FAILED',
      error: selfCheck?.summary || 'Pre-save redaction self-check failed; refusing to write bundle.',
    };
  }
  const raw = typeof outputPath === 'string' ? outputPath.trim() : '';
  if (!raw || raw.includes('\0')) {
    return { ok: false, path: null, stdout: false, bytes: 0, code: 'INVALID_PATH', error: 'Invalid output file path.' };
  }
  if (raw === '-') {
    return { ok: true, path: '-', stdout: true, bytes: Buffer.byteLength(content, 'utf8') };
  }
  if (isRemoteOrWslUncPath(raw)) {
    return { ok: false, path: null, stdout: false, bytes: 0, code: 'UNSAFE_PATH', error: 'Refusing remote/UNC/WSL output path.' };
  }
  const absPath = path.resolve(raw);
  const existing = lstatSafe(absPath);
  if (existing) {
    if (existing.isSymbolicLink()) {
      return {
        ok: false,
        path: absPath,
        stdout: false,
        bytes: 0,
        code: 'UNSAFE_PATH',
        error: 'Refusing to overwrite symbolic link output path.',
      };
    }
    if (existing.isDirectory()) {
      return {
        ok: false,
        path: absPath,
        stdout: false,
        bytes: 0,
        code: 'INVALID_PATH',
        error: 'Output path is a directory; specify a file path.',
      };
    }
  }
  try {
    writeFileAtomic(absPath, content, { mode: 0o600, mkdir: true, tmpPrefix: '.hm-bundle' });
    return { ok: true, path: absPath, stdout: false, bytes: Buffer.byteLength(content, 'utf8') };
  } catch (err) {
    return {
      ok: false,
      path: absPath,
      stdout: false,
      bytes: 0,
      code: err?.code || 'WRITE_FAILED',
      error: err?.message || String(err),
    };
  }
}

function parseEmbeddedMarkdownBundle(raw) {
  const startIdx = raw.indexOf(MD_JSON_START);
  const endIdx = raw.indexOf(MD_JSON_END);
  if (startIdx !== -1 && endIdx > startIdx) {
    const inner = raw.slice(startIdx + MD_JSON_START.length, endIdx);
    const fenceMatch = /```json\s*\n([\s\S]*?)\n```/.exec(inner);
    if (fenceMatch) return JSON.parse(fenceMatch[1]);
  }
  return null;
}

/**
 * Read, validate, and re-sanitize an exported offline Doctor bundle (`.json` or `.md`).
 *
 * @param {string} bundlePath
 * @returns {{ ok: boolean, bundle?: any, format?: 'json' | 'md', path?: string, redactionCheck?: any, error?: string, code?: string }}
 * @feature secret-redaction
 * @boundary Reads offline diagnostic bundles through a single bounded O_NOFOLLOW descriptor, validates the bundle schema, and re-sanitizes all imported findings and error journal entries.
 */
export function readAndParseDoctorBundle(bundlePath) {
  const raw = typeof bundlePath === 'string' ? bundlePath.trim() : '';
  if (!raw || raw.includes('\0')) {
    return { ok: false, code: 'INVALID_PATH', error: 'Bundle path is required.' };
  }
  let absPath;
  let read;
  if (raw === '-') {
    absPath = '-';
    try {
      const buf = Buffer.alloc(MAX_BUNDLE_READ_BYTES + 1);
      let length = 0;
      let bytes;
      do {
        bytes = fs.readSync(0, buf, length, buf.length - length, null);
        length += bytes;
      } while (bytes > 0 && length < buf.length);
      read = length > MAX_BUNDLE_READ_BYTES
        ? { status: 'ok', raw: '', truncated: true }
        : { status: 'ok', raw: buf.toString('utf8', 0, length), truncated: false };
    } catch {
      read = { status: 'error', raw: null, truncated: false };
    }
  } else {
    if (isRemoteOrWslUncPath(raw)) {
      return { ok: false, code: 'UNSAFE_PATH', error: 'Refusing remote/UNC/WSL bundle path.' };
    }
    absPath = path.resolve(raw);
    const noFollow = IS_WIN ? 0 : fs.constants.O_NOFOLLOW;
    read = readRegularFileNoFollowSafe(absPath, { maxBytes: MAX_BUNDLE_READ_BYTES, noFollow });
  }
  if (read.status === 'missing') {
    return { ok: false, code: 'NOT_FOUND', error: `Bundle file not found: ${absPath}` };
  }
  if (read.status === 'invalid') {
    return { ok: false, code: 'UNSAFE_PATH', error: 'Refusing bundle path: symbolic link or non-regular file.' };
  }
  if (read.status !== 'ok' || typeof read.raw !== 'string') {
    return { ok: false, code: 'READ_FAILED', error: 'Failed to read bundle file (unreadable or exceeds 5 MiB limit).' };
  }
  if (read.truncated) {
    return { ok: false, code: 'READ_FAILED', error: 'Bundle file exceeds the 5 MiB size limit.' };
  }

  let parsed = null;
  /** @type {'json' | 'md'} */
  let format;
  const trimmed = read.raw.trim();
  if (trimmed.startsWith('{')) {
    try {
      parsed = JSON.parse(trimmed);
      format = 'json';
    } catch (err) {
      return { ok: false, code: 'INVALID_BUNDLE', error: `Invalid JSON bundle: ${err?.message || String(err)}` };
    }
  } else {
    try {
      parsed = parseEmbeddedMarkdownBundle(read.raw);
      format = 'md';
    } catch (err) {
      return {
        ok: false,
        code: 'INVALID_BUNDLE',
        error: `Invalid embedded JSON in Markdown bundle: ${err?.message || String(err)}`,
      };
    }
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, code: 'INVALID_BUNDLE', error: 'Bundle does not contain a valid hm offline diagnostic payload.' };
  }
  if (parsed.bundleType !== BUNDLE_TYPE || Number(parsed.bundleVersion) !== BUNDLE_VERSION) {
    return {
      ok: false,
      code: 'UNSUPPORTED_BUNDLE',
      error: `Unsupported bundle type/version (expected ${BUNDLE_TYPE} v${BUNDLE_VERSION}).`,
    };
  }

  const ctx = collectEnterpriseRedactionContext({ homeDir: '', cwd: '', username: null, hostname: null });
  const findings = (Array.isArray(parsed.findings) ? parsed.findings : [])
    .filter((f) => f && typeof f === 'object')
    .map((f) => ({
      fingerprint:
        typeof f.fingerprint === 'string' && /^[0-9a-f]{8,64}$/i.test(f.fingerprint)
          ? f.fingerprint.toLowerCase()
          : crypto.createHash('sha256').update(`${f.kind}:${f.title}`).digest('hex').slice(0, 16),
      key: redactEnterpriseText(f.key || '', ctx),
      kind: redactEnterpriseText(f.kind || 'unknown', ctx),
      severity: f.severity === 'error' ? 'error' : f.severity === 'warn' ? 'warn' : 'info',
      fixTier: f.fixTier === 'safe-auto' || f.fixTier === 'confirm-with-diff' ? f.fixTier : 'manual-guided',
      fixTierBadge: redactEnterpriseText(f.fixTierBadge || '[manual]', ctx),
      harnessId: f.harnessId ? redactEnterpriseText(f.harnessId, ctx) : null,
      title: redactEnterpriseText(f.title || f.kind || 'Diagnostic finding', ctx),
      subtitle: f.subtitle ? redactEnterpriseText(f.subtitle, ctx) : null,
      detail: f.detail ? redactEnterpriseText(f.detail, ctx) : null,
      path: f.path ? redactEnterpriseText(f.path, ctx) : null,
    }));

  const errorEntries = (Array.isArray(parsed.errorJournal?.entries) ? parsed.errorJournal.entries : [])
    .map((e) => sanitizeErrorEntry(redactEnterpriseValue(e, ctx)))
    .filter(Boolean);

  const nativeDoctors = (Array.isArray(parsed.nativeDoctors) ? parsed.nativeDoctors : [])
    .filter((nd) => nd && typeof nd === 'object')
    .map((nd) => ({
      id: redactEnterpriseText(nd.id || '', ctx),
      name: redactEnterpriseText(nd.name || nd.id || '', ctx),
      command: redactEnterpriseText(nd.command || '', ctx),
      ok: Boolean(nd.ok),
      skipped: Boolean(nd.skipped),
      exitCode: Number.isInteger(nd.exitCode) ? nd.exitCode : null,
      lines: (Array.isArray(nd.lines) ? nd.lines : []).map((l) => redactEnterpriseText(l, ctx)),
      truncated: Boolean(nd.truncated),
    }));

  const sanitizedBundle = {
    schemaVersion: JSON_SCHEMA_VERSION,
    bundleType: BUNDLE_TYPE,
    bundleVersion: BUNDLE_VERSION,
    generatedAt: typeof parsed.generatedAt === 'string' ? redactEnterpriseText(parsed.generatedAt, ctx) : null,
    environment: redactEnterpriseValue(parsed.environment || {}, ctx),
    summary: redactEnterpriseValue(parsed.summary || {}, ctx),
    grouped: groupDoctorItemsForSummary(findings),
    findings,
    nativeDoctors,
    liveProbes: redactEnterpriseValue(parsed.liveProbes || { enabled: false, summary: null, mcpServers: [], auth: [] }, ctx),
    ...(parsed.projectAudit ? { projectAudit: redactEnterpriseValue(parsed.projectAudit, ctx) } : {}),
    errorJournal: {
      totalRecorded: Number(parsed.errorJournal?.totalRecorded || errorEntries.length),
      unfiledCount: errorEntries.filter((e) => e.state === 'new').length,
      entries: errorEntries,
    },
    redactionSelfCheck:
      parsed.redactionSelfCheck && typeof parsed.redactionSelfCheck === 'object' && !Array.isArray(parsed.redactionSelfCheck)
        ? {
            passed: Boolean(parsed.redactionSelfCheck.passed),
            checkedAt:
              typeof parsed.redactionSelfCheck.checkedAt === 'string'
                ? redactEnterpriseText(parsed.redactionSelfCheck.checkedAt, ctx)
                : null,
            totalLeaks: Number.isFinite(Number(parsed.redactionSelfCheck.totalLeaks))
              ? Number(parsed.redactionSelfCheck.totalLeaks)
              : 0,
            summary:
              typeof parsed.redactionSelfCheck.summary === 'string'
                ? redactEnterpriseText(parsed.redactionSelfCheck.summary, ctx)
                : '',
          }
        : null,
  };

  const redactionCheck = verifyBundleRedaction(JSON.stringify(sanitizedBundle), ctx, { bundle: sanitizedBundle });
  return { ok: true, bundle: sanitizedBundle, format, path: absPath, redactionCheck };
}

/**
 * Analyze an imported offline bundle for recurring patterns and generate an AI-agent-ready prompt
 * for improving `hm` on a personal machine.
 *
 * @param {any} bundle
 */
export function analyzeImportedBundle(bundle) {
  const findings = Array.isArray(bundle?.findings) ? bundle.findings : [];
  const errors = Array.isArray(bundle?.errorJournal?.entries) ? bundle.errorJournal.entries : [];
  const nativeDoctors = Array.isArray(bundle?.nativeDoctors) ? bundle.nativeDoctors : [];
  const grouped = groupDoctorItemsForSummary(findings);

  const topKinds = Object.entries(grouped.byKind)
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, 10)
    .map(([kind, count]) => ({ kind, count }));

  const failedNativeDoctors = nativeDoctors.filter((n) => !n.ok && !n.skipped);
  const unfiledErrors = errors.filter((e) => e.state === 'new');

  const env = bundle?.environment || {};
  const promptLines = [
    'Analyze this strictly redacted offline Harness Manager (`hm`) diagnostic bundle from a restricted machine and suggest root-cause fixes or `hm` improvements:',
    `- Environment: ${env.platform || 'unknown'} (${env.arch || 'unknown'}), Node ${env.nodeVersion || 'unknown'}, hm ${env.hmVersion || 'unknown'}`,
    `- Findings: ${findings.length} total (${grouped.bySeverity.error} errors, ${grouped.bySeverity.warn} warnings, ${grouped.bySeverity.info} info)`,
    ...(topKinds.length > 0 ? [`- Top finding kinds: ${topKinds.map((k) => `${k.kind} (${k.count})`).join(', ')}`] : []),
    ...(failedNativeDoctors.length > 0 ? [`- Failed native doctors: ${failedNativeDoctors.map((n) => `${n.name} (${n.command})`).join(', ')}`] : []),
    `- Unfiled #675 errors: ${unfiledErrors.length}`,
  ];
  for (const f of findings.slice(0, 12)) {
    promptLines.push(`  - [${f.severity.toUpperCase()}] ${f.kind}: ${f.title}`);
  }
  for (const e of unfiledErrors.slice(0, 8)) {
    promptLines.push(`  - [ERROR ${e.id}] ${e.code}: ${e.message} (${e.count}x)`);
  }

  return {
    totalFindings: findings.length,
    grouped,
    topKinds,
    failedNativeDoctors,
    totalErrors: errors.length,
    unfiledErrors,
    agentPrompt: promptLines.join('\n'),
  };
}

/**
 * Merge imported bundle `#675` error entries into the personal machine's local error journal,
 * deduplicating by fingerprint so already-recorded or already-uploaded errors are never duplicated.
 *
 * @param {any} bundle
 * @param {{ configDir?: string }} [opts]
 * @returns {{ ok: boolean, added: number, merged: number, skipped: number, path?: string, reason?: string }}
 */
export function mergeImportedBundleErrors(bundle, opts = {}) {
  const incoming = Array.isArray(bundle?.errorJournal?.entries) ? bundle.errorJournal.entries : [];
  if (incoming.length === 0) return { ok: true, added: 0, merged: 0, skipped: 0 };

  const res = updateErrorJournal((entries) => {
    let added = 0;
    let merged = 0;
    let skipped = 0;
    for (const raw of incoming) {
      const clean = sanitizeErrorEntry(raw);
      if (!clean) {
        skipped++;
        continue;
      }
      const existing = entries.find((e) => e.fingerprint === clean.fingerprint);
      if (existing) {
        existing.count = Math.max(existing.count, clean.count);
        if (Date.parse(clean.lastSeen) > Date.parse(existing.lastSeen)) {
          existing.lastSeen = clean.lastSeen;
        }
        merged++;
      } else {
        entries.push(clean);
        added++;
      }
    }
    return { entries, result: { added, merged, skipped }, changed: added > 0 || merged > 0 };
  }, opts);

  if (!res.ok) return { ok: false, added: 0, merged: 0, skipped: 0, path: res.path, reason: res.reason };
  return { ok: true, ...res.result, path: res.path };
}

function doctorFindingMarker(fingerprint) {
  return `hm-doctor:${fingerprint}`;
}

/**
 * Build a redacted GitHub issue draft for one imported Doctor finding.
 *
 * @param {any} finding
 * @param {any} bundle
 */
export function buildDoctorFindingIssueDraft(finding, bundle) {
  const marker = doctorFindingMarker(finding.fingerprint);
  const env = bundle?.environment || {};
  const title = `[hm doctor] ${finding.kind}: ${String(finding.title || '').slice(0, 100)}`.replace(/@/g, '(at)');
  const body = [
    `<!-- ${marker} -->`,
    'Imported from a strictly redacted offline `hm doctor export` bundle.',
    '',
    '| Field | Value |',
    '| --- | --- |',
    `| Marker | \`${marker}\` |`,
    `| Kind | \`${escapeMd(finding.kind)}\` |`,
    `| Severity | \`${escapeMd(finding.severity)}\` |`,
    `| Fix Tier | \`${escapeMd(finding.fixTier)}\` |`,
    `| hm Version | \`${escapeMd(env.hmVersion || 'unknown')}\` |`,
    `| Environment | \`${escapeMd(env.platform || 'unknown')} / ${escapeMd(env.arch || 'unknown')} / Node ${escapeMd(env.nodeVersion || 'unknown')}\` |`,
    '',
    '### Finding',
    '',
    '```text',
    fenceSafe(finding.title || ''),
    ...(finding.detail ? ['', fenceSafe(finding.detail)] : []),
    '```',
    '',
  ].join('\n');
  return { title, body, marker };
}

async function findExistingDoctorFindingIssue(fingerprint, opts = {}) {
  const run =
    typeof opts.runGh === 'function'
      ? opts.runGh
      : (() => {
          const ghCmd = typeof opts.ghCmd === 'string' && opts.ghCmd.trim() ? opts.ghCmd.trim() : resolveSafeGhExecutable(opts);
          return ghCmd
            ? (args) => runCommandAsync(ghCmd, args, { env: opts.env, signal: opts.signal, timeoutMs: opts.timeoutMs || 15000 })
            : null;
        })();
  if (!run || !/^[0-9a-f]{8,64}$/i.test(String(fingerprint))) return null;
  const marker = doctorFindingMarker(fingerprint);
  const res = await run([
    'issue', 'list', '--repo', GH_REPO_ARG, '--state', 'all',
    '--search', `"${marker}" in:body`, '--json', 'number,url,state,stateReason,labels,milestone,body', '--limit', '10',
  ]);
  if (!res?.ok) return null;
  try {
    const list = JSON.parse(String(res.stdout || ''));
    if (!Array.isArray(list)) return null;
    const hit = list.find((i) => typeof i?.body === 'string' && i.body.includes(marker));
    return hit ? mapGhIssue(hit) : null;
  } catch {
    return null;
  }
}

/**
 * Selectively upload deduplicated GitHub issues from an imported offline bundle via `#675`'s
 * `uploadErrorBatch` (for error journal entries) and optional Doctor finding deduped filing.
 *
 * @param {any} bundle
 * @param {{ errorEntries?: any[], doctorFindings?: any[], dryRun?: boolean, persist?: boolean, configDir?: string, env?: Record<string, string | undefined>, offline?: boolean, bugReportEnabled?: boolean, runGh?: Function, submit?: Function, ghCmd?: string, signal?: AbortSignal | null, now?: number }} [opts]
 * @feature network
 * @boundary Files deduplicated GitHub issues from an imported strictly redacted offline bundle through #675's uploadErrorBatch and gh issue search/create (shell: false).
 */
export async function uploadImportedBundleItems(bundle, opts = {}) {
  const errCandidates = Array.isArray(opts.errorEntries)
    ? opts.errorEntries
    : (bundle?.errorJournal?.entries || []).filter((e) => e.state === 'new');
  const errorRes = await uploadErrorBatch(errCandidates, {
    dryRun: Boolean(opts.dryRun),
    persist: opts.persist === true,
    configDir: opts.configDir,
    env: opts.env,
    offline: opts.offline,
    bugReportEnabled: opts.bugReportEnabled,
    runGh: opts.runGh,
    submit: opts.submit,
    ghCmd: opts.ghCmd,
    signal: opts.signal,
    now: opts.now,
  });

  const findingCandidates = Array.isArray(opts.doctorFindings) ? opts.doctorFindings : [];
  const findingResults = [];
  /** @type {Map<string, { issueNumber: number | null, issueUrl: string | null }>} */
  const seenFingerprints = new Map();
  const submit = typeof opts.submit === 'function' ? opts.submit : submitBugReportViaGh;
  for (const f of findingCandidates) {
    const base = { fingerprint: f.fingerprint, kind: f.kind, title: f.title };
    const fp = typeof f.fingerprint === 'string' ? f.fingerprint : '';
    if (fp && seenFingerprints.has(fp)) {
      const prev = seenFingerprints.get(fp);
      findingResults.push({
        ...base,
        action: opts.dryRun ? 'skipped' : 'linked',
        issueNumber: prev?.issueNumber ?? null,
        issueUrl: prev?.issueUrl ?? null,
      });
      continue;
    }
    if (opts.dryRun) {
      if (fp) seenFingerprints.set(fp, { issueNumber: null, issueUrl: null });
      findingResults.push({ ...base, action: 'would-create', issueNumber: null, issueUrl: null });
      continue;
    }
    if (opts.signal?.aborted) {
      findingResults.push({ ...base, action: 'failed', issueNumber: null, issueUrl: null, error: 'Cancelled' });
      break;
    }
    const existing = await findExistingDoctorFindingIssue(f.fingerprint, opts);
    if (existing?.issueNumber) {
      if (fp) seenFingerprints.set(fp, { issueNumber: existing.issueNumber, issueUrl: existing.issueUrl });
      findingResults.push({ ...base, action: 'linked', issueNumber: existing.issueNumber, issueUrl: existing.issueUrl });
      continue;
    }
    const draft = buildDoctorFindingIssueDraft(f, bundle);
    const res = await submit(draft, {
      env: opts.env,
      offline: opts.offline,
      signal: opts.signal,
      bugReportEnabled: opts.bugReportEnabled,
      ...(opts.ghCmd ? { ghCmd: opts.ghCmd } : {}),
    });
    if (!res?.ok) {
      findingResults.push({ ...base, action: 'failed', issueNumber: null, issueUrl: null, error: res?.error || 'gh issue create failed' });
      if (res?.timedOut || res?.aborted || res?.offline || res?.disabled) break;
      continue;
    }
    const issueNumber = parseIssueNumber(res.issueUrl);
    const issueUrl = issueNumber ? res.issueUrl : null;
    if (fp) seenFingerprints.set(fp, { issueNumber, issueUrl });
    findingResults.push({ ...base, action: 'created', issueNumber, issueUrl });
  }

  return { errorResults: errorRes.results, findingResults };
}
