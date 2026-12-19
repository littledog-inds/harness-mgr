// Formatters for project audit results: GitHub Actions annotations, COLUMNS-aware text, and JSON.

import path from 'node:path';
import { c } from '../ansi.js';
import { sanitizeText } from '../text.js';
import { realpathSafe } from '../fs-safe.js';
import { redactSecretsText } from '../redaction.js';
import { dividerLine, wrapIndentedText } from '../cli/layout.js';
import { JSON_SCHEMA_VERSION } from '../json-contracts.js';
import { formatProjectSkillBudget } from '../doctor/skill-budget.js';
import { resolveDoctorItemGuidance } from '../doctor-guidance.js';
import { cloneGuidance, formatGuidanceCliLine } from '../guidance.js';
import { findGitRepoRoot, toPosixRelPath } from './shared.js';

/**
 * Redact secrets while preserving `\r` characters so GitHub Actions `%0D` escaping stays exact.
 *
 * @param {string} raw
 * @returns {string}
 */
function redactPreservingCr(raw) {
  if (!raw.includes('\r')) return redactSecretsText(raw);
  let sentinel = '\uE000';
  let code = 0xe000;
  while (raw.includes(sentinel) && code < 0xe0ff) {
    code++;
    sentinel = String.fromCharCode(code);
  }
  const masked = raw.replace(/\r/g, sentinel);
  return redactSecretsText(masked).replaceAll(sentinel, '\r');
}

/**
 * Escape a GitHub Actions workflow command property value (`file`, `title`).
 * Per GitHub Actions toolkit spec: `%` -> `%25`, `\r` -> `%0D`, `\n` -> `%0A`, `:` -> `%3A`, `,` -> `%2C`.
 *
 * @param {unknown} value
 * @returns {string}
 */
export function escapeGithubAnnotationProperty(value) {
  return redactPreservingCr(String(value ?? ''))
    .replace(/%/g, '%25')
    .replace(/\r/g, '%0D')
    .replace(/\n/g, '%0A')
    .replace(/:/g, '%3A')
    .replace(/,/g, '%2C');
}

/**
 * Escape a GitHub Actions workflow command message body.
 * Per GitHub Actions toolkit spec: `%` -> `%25`, `\r` -> `%0D`, `\n` -> `%0A`.
 *
 * @param {unknown} value
 * @returns {string}
 */
export function escapeGithubAnnotationMessage(value) {
  return redactPreservingCr(String(value ?? ''))
    .replace(/%/g, '%25')
    .replace(/\r/g, '%0D')
    .replace(/\n/g, '%0A');
}

/**
 * Resolve an absolute file path strictly inside `absRoot` / `realRoot` to a POSIX relative path,
 * returning `null` if the path lies outside the root (never falls back to a bare basename).
 *
 * @param {string} absPath
 * @param {string | null} absRoot
 * @param {string | null} realRoot
 * @returns {string | null}
 */
function toStrictRepoRelPosix(absPath, absRoot, realRoot) {
  if (typeof absPath !== 'string' || !absPath.trim() || !absRoot) return null;
  const resolvedAbs = path.resolve(absPath);
  const tryRel = (target, base) => {
    const rel = path.relative(base, target);
    if (!rel || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
      return null;
    }
    return rel.split(path.sep).join('/');
  };
  let rel = tryRel(resolvedAbs, absRoot);
  if (rel) return rel;
  if (realRoot) {
    rel = tryRel(resolvedAbs, realRoot);
    if (rel) return rel;
    const realParent = realpathSafe(path.dirname(resolvedAbs));
    if (realParent) {
      const viaRealParent = path.join(realParent, path.basename(resolvedAbs));
      rel = tryRel(viaRealParent, realRoot) || tryRel(viaRealParent, absRoot);
      if (rel) return rel;
    }
  }
  return null;
}

/**
 * Render diagnostic items as GitHub Actions workflow annotation lines (`::error` / `::warning`).
 * Resolves `file=` strictly relative to the enclosing Git repository root (falling back to `cwd`
 * only when not inside a Git repo) and omits `file=` whenever the path lies outside the repository.
 *
 * @param {Array<{ severity?: string, relPath?: string | null, path?: string | null, line?: number | null, title?: string, detail?: string }>} items
 * @param {{ cwd?: string, gitRoot?: string | null }} [opts]
 * @returns {string}
 */
export function formatProjectAuditGithub(items, { cwd, gitRoot } = {}) {
  const absCwd = typeof cwd === 'string' && cwd.trim() ? path.resolve(cwd) : null;
  let effectiveRoot = typeof gitRoot === 'string' && gitRoot.trim() ? path.resolve(gitRoot) : null;
  if (!effectiveRoot && absCwd) {
    const repo = findGitRepoRoot(absCwd);
    effectiveRoot = repo.isGitRepo && repo.gitRoot ? path.resolve(repo.gitRoot) : absCwd;
  }
  const realRoot = effectiveRoot ? realpathSafe(effectiveRoot) || effectiveRoot : null;

  /** @type {string[]} */
  const lines = [];
  for (const item of items || []) {
    const level = item.severity === 'error' ? 'error' : item.severity === 'warn' ? 'warning' : 'notice';
    let rel = null;
    // `hm.json` findings carry a redacted display `path` (`~/...`, `[REDACTED]`) that must never reach
    // `path.resolve`; their real location is the hidden `annotationPath`.
    const hiddenPath = /** @type {any} */ (item).annotationPath;
    if (typeof hiddenPath === 'string' && hiddenPath.trim()) {
      rel = toStrictRepoRelPosix(hiddenPath, effectiveRoot, realRoot);
      // A credential-shaped path gets no `file=`: the annotation must not print what the display path hides.
      if (rel && redactSecretsText(rel) !== rel) rel = null;
    } else if (typeof item.path === 'string' && item.path.trim()) {
      rel = toStrictRepoRelPosix(item.path, effectiveRoot, realRoot);
    } else if (typeof item.relPath === 'string' && item.relPath.trim()) {
      const rawRel = item.relPath.trim();
      if (effectiveRoot) {
        const baseForRel = absCwd || effectiveRoot;
        const resolvedRel =
          path.isAbsolute(rawRel) || /^[A-Za-z]:[\\/]/.test(rawRel)
            ? path.resolve(rawRel)
            : path.resolve(baseForRel, rawRel);
        rel = toStrictRepoRelPosix(resolvedRel, effectiveRoot, realRoot);
      } else {
        const posixRel = rawRel.replace(/\\/g, '/');
        const isAbs = posixRel.startsWith('/') || /^[A-Za-z]:\//.test(posixRel);
        const escapes =
          posixRel === '..' || posixRel.startsWith('../') || posixRel.includes('/../') || posixRel.endsWith('/..');
        if (!isAbs && !escapes) {
          rel = posixRel.replace(/^\.\//, '');
        }
      }
    }
    /** @type {string[]} */
    const props = [];
    if (rel) props.push(`file=${escapeGithubAnnotationProperty(rel)}`);
    if (rel && Number.isInteger(item.line) && item.line > 0) props.push(`line=${item.line}`);
    if (item.title) props.push(`title=${escapeGithubAnnotationProperty(item.title)}`);
    const meta = props.length > 0 ? ` ${props.join(',')}` : '';
    const msg = escapeGithubAnnotationMessage(item.detail || item.title || 'Project audit finding');
    lines.push(`::${level}${meta}::${msg}`);
  }
  return lines.join('\n');
}

/**
 * Render a project audit result as deterministic, `COLUMNS`-aware human-readable text.
 *
 * @param {Awaited<ReturnType<typeof import('./index.js').runProjectDoctorAudit>>} audit
 * @param {{ cols?: number }} [opts]
 * @returns {string}
 */
export function formatProjectAuditText(audit, { cols = 100 } = {}) {
  /** @type {string[]} */
  const lines = [];
  const safeLine = (s) => sanitizeText(String(s ?? '')).replace(/[\r\n]+/g, ' ');
  // Directory names are repo-controlled: a credential-shaped name must not reach CI logs.
  const safePath = (s) => safeLine(redactSecretsText(String(s ?? '')));
  const header = audit.ci ? 'Harness Doctor — Project Audit (CI)' : 'Harness Doctor — Project Audit';
  lines.push('');
  lines.push(c.bold(c.cyan(header)));
  lines.push(c.gray(dividerLine(cols)));
  for (const l of wrapIndentedText(safePath(audit.cwd), cols, {
    indent: 2,
    continuationIndent: 4,
    prefix: `${c.gray('Target:')} `,
    preserveWhitespace: true,
  })) {
    lines.push(l);
  }
  if (audit.projectManifest?.found) {
    const pmStatus = audit.projectManifest.valid ? c.green('valid') : c.red('invalid');
    for (const l of wrapIndentedText(`${safePath(audit.projectManifest.relPath || 'hm.json')} (${pmStatus})`, cols, {
      indent: 2,
      continuationIndent: 4,
      prefix: `${c.gray('Manifest:')} `,
      preserveWhitespace: true,
    })) {
      lines.push(l);
    }
  }
  lines.push('');

  if (audit.items.length === 0) {
    for (const l of wrapIndentedText('No project instruction, MCP, .gitignore, or secret issues found.', cols, {
      indent: 2,
      continuationIndent: 4,
      prefix: `${c.green('All clean!')} `,
    })) {
      lines.push(l);
    }
  } else {
    const detailIndent = cols < 72 ? 4 : 11;
    const subIndent = detailIndent + 2;
    for (const item of audit.items) {
      const badge =
        item.severity === 'error'
          ? c.bold(c.red('[ERROR]'))
          : item.severity === 'warn'
            ? c.bold(c.yellow('[WARN] '))
            : c.bold(c.cyan('[INFO] '));
      const loc = item.relPath ? `${safeLine(item.relPath)}${item.line ? `:${item.line}` : ''}` : null;
      const titleLine = loc ? `${safeLine(item.title)} (${loc})` : safeLine(item.title);
      for (const l of wrapIndentedText(titleLine, cols, {
        indent: 2,
        continuationIndent: detailIndent,
        prefix: `${badge} `,
      })) {
        lines.push(l);
      }
      for (const l of wrapIndentedText(safeLine(item.detail), cols, {
        indent: subIndent,
        continuationIndent: subIndent,
        style: c.gray,
      })) {
        lines.push(l);
      }
      const gLine = formatGuidanceCliLine(resolveDoctorItemGuidance(item));
      if (gLine) lines.push(...wrapIndentedText(gLine, cols, { indent: subIndent, continuationIndent: subIndent }));
    }
  }

  if (audit.gitignore.suggestedPatterns.length > 0) {
    lines.push('');
    for (const l of wrapIndentedText('Suggested .gitignore entries (read-only; not applied):', cols, {
      indent: 2,
      continuationIndent: 2,
      style: c.bold,
    })) {
      lines.push(l);
    }
    for (const pat of audit.gitignore.suggestedPatterns) {
      for (const l of wrapIndentedText(safeLine(pat), cols, {
        indent: 4,
        continuationIndent: 6,
        style: c.cyan,
        preserveWhitespace: true,
      })) {
        lines.push(l);
      }
    }
  }

  if (audit.effectiveRules && audit.effectiveRules.summary?.harnessesWithFiles > 0) {
    lines.push('');
    for (const l of wrapIndentedText('Effective Instruction Precedence:', cols, {
      indent: 2,
      continuationIndent: 2,
      style: c.bold,
    })) {
      lines.push(l);
    }
    for (const h of audit.effectiveRules.harnesses || []) {
      if (!h.hasFiles) continue;
      const winList = (h.winning || []).map((w) => safeLine(w.relPath || w.displayPath)).join(', ') || '(conditional only)';
      const notes = [];
      const addCount = (h.additive || []).length;
      const condCount = (h.conditional || []).length;
      const shadCount = (h.shadowed || []).length;
      if (addCount > 0) notes.push(`+${addCount} additive`);
      if (condCount > 0) notes.push(`${condCount} conditional`);
      if (shadCount > 0) notes.push(`${shadCount} shadowed`);
      const noteStr = notes.length > 0 ? ` (${notes.join(', ')})` : '';
      for (const l of wrapIndentedText(`${safeLine(h.harnessId)}: ${winList}${noteStr}`, cols, {
        indent: 4,
        continuationIndent: 6,
        style: c.gray,
      })) {
        lines.push(l);
      }
    }
  }

  lines.push('');
  const s = audit.summary;
  const statusTag = audit.ok ? c.green('PASS') : c.red('FAIL');
  for (const l of wrapIndentedText(
    `— ${s.errors} error(s), ${s.warnings} warning(s), ${s.info} info (${s.filesChecked} file(s) checked)`,
    cols,
    {
      indent: 2,
      continuationIndent: 4,
      prefix: `${c.bold('Summary:')} ${statusTag} `,
    }
  )) {
    lines.push(l);
  }
  lines.push('');
  return lines.join('\n');
}

/**
 * Serialize a project audit result as deterministic machine-readable JSON.
 *
 * @param {Awaited<ReturnType<typeof import('./index.js').runProjectDoctorAudit>>} audit
 * @returns {string}
 */
export function formatProjectAuditJson(audit) {
  const rStr = (v) => (typeof v === 'string' ? redactSecretsText(v) : v);
  const payload = {
    schemaVersion: JSON_SCHEMA_VERSION,
    mode: audit.mode,
    cwd: rStr(audit.cwd),
    gitRoot: rStr(audit.gitRoot),
    ok: audit.ok,
    exitCode: audit.exitCode,
    failOn: audit.failOn,
    summary: audit.summary,
    items: audit.items.map((it) => ({
      key: it.key,
      kind: it.kind,
      severity: it.severity,
      title: rStr(it.title),
      subtitle: rStr(it.subtitle),
      detail: rStr(it.detail),
      guidance: cloneGuidance(resolveDoctorItemGuidance(it)),
      harnessId: it.harness || null,
      file: rStr(it.relPath || null),
      line: it.line || null,
      ...(it.remediation ? { remediation: rStr(it.remediation) } : {}),
      ...(it.suggestedPattern ? { suggestedPattern: rStr(it.suggestedPattern) } : {}),
    })),
    projectManifest: audit.projectManifest
      ? {
          found: Boolean(audit.projectManifest.found),
          valid: Boolean(audit.projectManifest.valid),
          status: audit.projectManifest.status,
          file: rStr(audit.projectManifest.relPath || null),
          hostChecksSkipped: Boolean(audit.projectManifest.hostChecksSkipped),
          checks: audit.projectManifest.checks,
          errors: (audit.projectManifest.errors || []).map((e) => rStr(e)),
        }
      : { found: false, valid: true, status: 'absent', file: null, hostChecksSkipped: false, checks: null, errors: [] },
    effectiveRules: audit.effectiveRules || null,
    budget: {
      thresholds: audit.budget.thresholds,
      totals: audit.budget.totals,
      harnesses: (audit.budget.harnesses || []).map((h) => ({
        ...h,
        files: (h.files || []).map((f) => ({
          ...f,
          path: rStr(f.path),
          fileName: rStr(f.fileName),
          ...(f.importedFrom ? { importedFrom: rStr(f.importedFrom) } : {}),
        })),
      })),
      duplicateParagraphs: (audit.budget.duplicateParagraphs || []).map((d) => ({
        ...d,
        preview: rStr(d.preview),
        files: (d.files || []).map((f) => rStr(f)),
        occurrences: (d.occurrences || []).map((o) => ({ ...o, path: rStr(o.path) })),
      })),
      deprecatedRules: (audit.budget.deprecatedRules || []).map((d) => ({
        ...d,
        path: rStr(d.path),
        fileName: rStr(d.fileName),
        message: rStr(d.message),
      })),
    },
    ...(audit.skillBudget ? { skillBudget: formatProjectSkillBudget(audit, rStr, (p) => toPosixRelPath(p, audit.cwd)) } : {}),
    gitignore: {
      isGitRepo: audit.gitignore.isGitRepo,
      usedFallback: audit.gitignore.usedFallback,
      ...(audit.gitignore.fallbackReason ? { fallbackReason: rStr(audit.gitignore.fallbackReason) } : {}),
      suggestedPatterns: (audit.gitignore.suggestedPatterns || []).map((p) => rStr(p)),
      findings: (audit.gitignore.findings || []).map((f) => ({
        file: rStr(f.relPath),
        tracked: f.tracked,
        category: f.category,
        severity: f.severity,
        suggestedPattern: rStr(f.suggestedPattern),
      })),
    },
  };
  return JSON.stringify(payload, null, 2);
}
