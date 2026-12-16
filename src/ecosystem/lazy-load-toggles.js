// Harness lazy-load frontmatter toggles (#743):
// - Cursor `.cursor/rules/*.mdc`: convert `alwaysApply: true` (no globs) -> `alwaysApply: false` + `globs:`
// - Claude Code skills `SKILL.md`: add `disable-model-invocation: true` or `paths:` scoping frontmatter
// All edits preserve existing frontmatter/custom metadata, run behind a #259 backup, and write atomically (0600).

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { readFileBoundedSingleFd } from '../diff.js';
import { lstatSafe, writeFileAtomic } from '../fs-safe.js';
import { normalizeFsPath } from '../platform.js';
import { isPathOrSubtreeWindowsMountInWsl } from '../checked-removal.js';
import { MAX_ECO_READ_BYTES, isRemoteOrWslUncPath, resolveLocalPathSafe } from './shared.js';
import { parseMdcFrontmatter } from './rules.js';
import { parseSkillFrontmatter } from './skill-frontmatter.js';
import { parseSkillDisclosure } from './skill-tiers.js';
import { buildRedactedTextDiff } from './skill-split.js';

/** @type {ReadonlyArray<readonly [RegExp, readonly string[]]>} */
const FILENAME_GLOB_HINTS = Object.freeze([
  [/typescript|tsconfig|\bts\b/i, ['**/*.ts', '**/*.tsx']],
  [/javascript|\bjs\b|node|mjs|cjs/i, ['**/*.js', '**/*.mjs', '**/*.cjs']],
  [/react|nextjs|next\.js|\bjsx\b|\btsx\b|frontend|\bui\b|component/i, ['**/*.tsx', '**/*.jsx']],
  [/python|pytest|django|fastapi|\bpy\b/i, ['**/*.py']],
  [/rust|cargo|\brs\b/i, ['**/*.rs']],
  [/golang|\bgo\b/i, ['**/*.go']],
  [/\bcss\b|\bscss\b|\bsass\b|tailwind|\bstyles?\b/i, ['**/*.css', '**/*.scss']],
  [/\bsql\b|postgres|sqlite|prisma|database|\bdb\b|migration/i, ['**/*.sql']],
  [/docker|container/i, ['Dockerfile*', '**/docker-compose*.yml']],
  [/\btests?\b|\bspec\b|vitest|jest/i, ['**/*.test.*', '**/*.spec.*', 'test/**']],
  [/\bdocs?\b|markdown|readme/i, ['**/*.md']],
  [/workflow|github|\bci\b|actions/i, ['.github/workflows/*.yml', '.github/workflows/*.yaml']],
  [/\bshell\b|\bbash\b|\bzsh\b|\bsh\b/i, ['**/*.sh', '**/*.bash']],
  [/\bjson\b/i, ['**/*.json']],
  [/\byaml\b|\byml\b/i, ['**/*.yml', '**/*.yaml']],
  [/\btoml\b/i, ['**/*.toml']],
]);

const EXT_MENTION_RE = /\b\*?\.([a-z0-9]{1,8})\b/gi;
const KNOWN_CODE_EXTS = new Set([
  'ts', 'tsx', 'js', 'jsx', 'mjs', 'cjs', 'py', 'rs', 'go', 'java', 'kt', 'rb', 'php', 'cs', 'cpp', 'c', 'h',
  'css', 'scss', 'html', 'vue', 'svelte', 'sql', 'sh', 'md', 'json', 'yml', 'yaml', 'toml',
]);

/** @param {string} data */
function sha256(data) {
  return crypto.createHash('sha256').update(data).digest('hex');
}

/**
 * Parse user-supplied comma-separated or array glob patterns, rejecting control chars and newlines.
 *
 * @param {string | string[] | null | undefined} raw
 * @returns {string[]}
 */
export function parseGlobListInput(raw) {
  const list = Array.isArray(raw)
    ? raw
    : typeof raw === 'string'
      ? raw.split(',')
      : [];
  /** @type {string[]} */
  const out = [];
  for (const item of list) {
    if (typeof item !== 'string') continue;
    if (/[\r\n\0]/.test(item)) {
      throw new Error('Glob patterns must not contain newlines or control characters.');
    }
    const clean = item.trim();
    if (!clean) continue;
    if (!out.includes(clean)) out.push(clean);
  }
  return out;
}

/**
 * Quote a YAML double-quoted scalar safely.
 *
 * @param {string} value
 * @returns {string}
 */
function yamlQuote(value) {
  return `"${String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

/**
 * Suggest deterministic globs for a Cursor `.cursor/rules/*.mdc` rule based on filename, metadata,
 * body extension hints, or workspace layout.
 *
 * @param {{ filePath?: string, description?: string | null, body?: string, cwd?: string | null }} opts
 * @returns {string[]}
 */
export function suggestCursorGlobs({ filePath = '', description = '', body = '', cwd = null } = {}) {
  const stem = path.basename(filePath || '', path.extname(filePath || ''));
  for (const [re, globs] of FILENAME_GLOB_HINTS) {
    if (re.test(stem)) return [...globs];
  }
  const desc = String(description || '');
  for (const [re, globs] of FILENAME_GLOB_HINTS) {
    if (re.test(desc)) return [...globs];
  }
  /** @type {string[]} */
  const extGlobs = [];
  const sample = `${desc}\n${String(body || '').slice(0, 2000)}`;
  EXT_MENTION_RE.lastIndex = 0;
  let match;
  while ((match = EXT_MENTION_RE.exec(sample)) !== null && extGlobs.length < 4) {
    const ext = match[1].toLowerCase();
    if (!KNOWN_CODE_EXTS.has(ext)) continue;
    const g = `**/*.${ext}`;
    if (!extGlobs.includes(g)) extGlobs.push(g);
  }
  if (extGlobs.length > 0) return extGlobs;
  if (cwd && lstatSafe(path.join(cwd, 'src'))?.isDirectory()) return ['src/**'];
  return ['**/*'];
}

/**
 * Suggest deterministic `paths:` globs for a Claude Code skill when scoping by path.
 *
 * @param {{ skillName?: string, description?: string, body?: string, cwd?: string | null }} opts
 * @returns {string[]}
 */
export function suggestClaudeSkillPaths({ skillName = '', description = '', body = '', cwd = null } = {}) {
  return suggestCursorGlobs({ filePath: `${skillName || 'skill'}.mdc`, description, body, cwd });
}

/**
 * Split a YAML-frontmatter Markdown file into frontmatter lines and body lines, preserving BOM and EOL.
 *
 * @param {string} rawText
 */
function splitFrontmatterLines(rawText) {
  const src = typeof rawText === 'string' ? rawText : '';
  const bom = src.startsWith('\uFEFF') ? '\uFEFF' : '';
  const text = bom ? src.slice(1) : src;
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const lines = text.split(/\r?\n/);
  if (lines.length < 2 || !/^---[ \t]*$/.test(lines[0] || '')) {
    return { bom, eol, hasFrontmatter: false, unclosed: false, openLine: '---', closeLine: '---', fmLines: /** @type {string[]} */ ([]), bodyLines: lines };
  }
  let closeIdx = -1;
  for (let i = 1; i < lines.length; i++) {
    if (/^(?:---|\.\.\.)[ \t]*$/.test(lines[i])) {
      closeIdx = i;
      break;
    }
  }
  if (closeIdx === -1) {
    return { bom, eol, hasFrontmatter: true, unclosed: true, openLine: lines[0], closeLine: '---', fmLines: /** @type {string[]} */ ([]), bodyLines: [] };
  }
  return {
    bom,
    eol,
    hasFrontmatter: true,
    unclosed: false,
    openLine: lines[0],
    closeLine: lines[closeIdx],
    fmLines: lines.slice(1, closeIdx),
    bodyLines: lines.slice(closeIdx + 1),
  };
}

/**
 * Find the span `[start, endExclusive)` of a top-level YAML key (including any indented block lines).
 *
 * @param {string[]} fmLines
 * @param {(lowerKey: string) => boolean} matchKey
 * @returns {{ start: number, end: number, rawKey: string, comment: string } | null}
 */
function findTopLevelYamlKeySpan(fmLines, matchKey) {
  for (let i = 0; i < fmLines.length; i++) {
    const line = fmLines[i];
    if (!line || /^[ \t]/.test(line) || line.startsWith('#')) continue;
    const colon = line.indexOf(':');
    if (colon <= 0) continue;
    const rawKey = line.slice(0, colon).trim();
    if (!matchKey(rawKey.toLowerCase())) continue;
    const afterColon = line.slice(colon + 1);
    const commentIdx = afterColon.search(/[ \t]#/);
    const comment = commentIdx === -1 ? '' : afterColon.slice(commentIdx);
    let end = i + 1;
    while (end < fmLines.length) {
      const next = fmLines[end];
      if (!next.trim() || /^[ \t]/.test(next)) end++;
      else break;
    }
    // Keep trailing blank lines between keys untouched.
    while (end > i + 1 && !fmLines[end - 1].trim()) end--;
    return { start: i, end, rawKey, comment };
  }
  return null;
}

/**
 * Convert a Cursor `.cursor/rules/*.mdc` file from `alwaysApply: true` (no globs) to
 * `alwaysApply: false` with suggested or user-supplied `globs:`.
 *
 * @param {string} rawText
 * @param {{ globs?: string | string[] | null, filePath?: string, cwd?: string | null }} [opts]
 */
export function transformCursorMdcLazyLoad(rawText, opts = {}) {
  const parsed = parseMdcFrontmatter(rawText);
  if (!parsed.hasFrontmatter || parsed.unclosed) {
    return { ok: false, status: 'failed', error: 'Cursor .mdc rule does not have valid closed YAML frontmatter.' };
  }
  const explicitGlobs = parseGlobListInput(opts.globs);
  const usingSuggested = explicitGlobs.length === 0;
  const targetGlobs = usingSuggested
    ? suggestCursorGlobs({ filePath: opts.filePath, description: parsed.description, body: parsed.body, cwd: opts.cwd })
    : explicitGlobs;

  if (!parsed.alwaysApply && parsed.globs.length > 0 && usingSuggested) {
    return { ok: true, status: 'noop', reason: 'Cursor rule is already lazy-loaded with globs.', afterText: rawText, globs: parsed.globs, globsSuggested: false };
  }

  const parts = splitFrontmatterLines(rawText);
  const nextFm = [...parts.fmLines];
  const globsLine = `globs: ${yamlQuote(targetGlobs.join(', '))}`;

  const alwaysSpan = findTopLevelYamlKeySpan(nextFm, (k) => k === 'alwaysapply' || k === 'always_apply');
  if (alwaysSpan) {
    nextFm.splice(alwaysSpan.start, alwaysSpan.end - alwaysSpan.start, `${alwaysSpan.rawKey}: false${alwaysSpan.comment}`);
  } else {
    nextFm.push('alwaysApply: false');
  }

  const globsSpan = findTopLevelYamlKeySpan(nextFm, (k) => k === 'globs');
  if (globsSpan) {
    nextFm.splice(globsSpan.start, globsSpan.end - globsSpan.start, globsLine);
  } else {
    const insertAt = findTopLevelYamlKeySpan(nextFm, (k) => k === 'alwaysapply' || k === 'always_apply')?.start ?? nextFm.length;
    nextFm.splice(insertAt, 0, globsLine);
  }

  const afterText = `${parts.bom}${[parts.openLine, ...nextFm, parts.closeLine, ...parts.bodyLines].join(parts.eol)}`;
  if (afterText === rawText) {
    return { ok: true, status: 'noop', reason: 'No changes needed for Cursor rule frontmatter.', afterText, globs: targetGlobs, globsSuggested: usingSuggested };
  }
  return { ok: true, status: 'planned', afterText, globs: targetGlobs, globsSuggested: usingSuggested };
}

/**
 * Add `disable-model-invocation: true` or `paths:` scoping frontmatter to a Claude Code `SKILL.md`.
 * Preserves all existing frontmatter fields, comments, custom metadata, EOL, and body verbatim.
 *
 * @param {string} rawText
 * @param {{
 *   mode?: 'disable-model-invocation' | 'paths',
 *   paths?: string | string[] | null,
 *   fallbackName?: string,
 *   cwd?: string | null,
 * }} [opts]
 */
export function transformClaudeSkillLazyLoad(rawText, opts = {}) {
  const explicitPaths = parseGlobListInput(opts.paths);
  const mode = opts.mode || (explicitPaths.length > 0 ? 'paths' : 'disable-model-invocation');
  const parsed = parseSkillDisclosure(rawText, opts.fallbackName || 'skill');
  const rawMeta = parseSkillFrontmatter(String(rawText ?? '').replace(/^\uFEFF/, ''), opts.fallbackName || 'skill', {
    sanitizeDisplay: false,
  });
  const parts = splitFrontmatterLines(rawText);
  if (parts.unclosed) {
    return { ok: false, status: 'failed', error: 'SKILL.md has unclosed YAML frontmatter.' };
  }

  const targetPaths = mode === 'paths'
    ? (explicitPaths.length > 0 ? explicitPaths : suggestClaudeSkillPaths({ skillName: parsed.name, description: rawMeta.description, body: parsed.body, cwd: opts.cwd }))
    : [];

  if (mode === 'disable-model-invocation' && parsed.disableModelInvocation) {
    return { ok: true, status: 'noop', mode, reason: 'Skill already sets disable-model-invocation: true.', afterText: rawText, paths: parsed.paths };
  }
  if (mode === 'paths' && parsed.paths.length === targetPaths.length && parsed.paths.every((p, idx) => p === targetPaths[idx])) {
    return { ok: true, status: 'noop', mode, reason: 'Skill already scopes the requested paths.', afterText: rawText, paths: targetPaths };
  }

  /** @type {string[]} */
  const nextFm = parts.hasFrontmatter
    ? [...parts.fmLines]
    : [`name: ${yamlQuote(opts.fallbackName || 'skill')}`];

  if (mode === 'disable-model-invocation') {
    const span = findTopLevelYamlKeySpan(nextFm, (k) => k === 'disable-model-invocation');
    if (span) {
      nextFm.splice(span.start, span.end - span.start, `disable-model-invocation: true${span.comment}`);
    } else {
      nextFm.push('disable-model-invocation: true');
    }
  } else {
    const pathsBlock = ['paths:', ...targetPaths.map((p) => `  - ${yamlQuote(p)}`)];
    const span = findTopLevelYamlKeySpan(nextFm, (k) => k === 'paths');
    if (span) {
      nextFm.splice(span.start, span.end - span.start, ...pathsBlock);
    } else {
      nextFm.push(...pathsBlock);
    }
  }

  const afterText = `${parts.bom}${[parts.openLine, ...nextFm, parts.closeLine, ...parts.bodyLines].join(parts.eol)}`;
  if (afterText === rawText) {
    return { ok: true, status: 'noop', mode, reason: 'No changes needed for SKILL.md frontmatter.', afterText, paths: targetPaths };
  }
  return {
    ok: true,
    status: 'planned',
    mode,
    afterText,
    paths: targetPaths,
    pathsSuggested: mode === 'paths' && explicitPaths.length === 0,
  };
}

/**
 * Shared local-file planning helper for frontmatter toggle operations (zero disk writes).
 *
 * @param {string} targetPath
 * @param {{
 *   operation: 'cursor-lazy-load' | 'claude-lazy-load',
 *   kind: string,
 *   key?: string | null,
 *   title: string,
 *   transform: (text: string) => any,
 *   summarize: (res: any) => string,
 * }} spec
 * @returns {any}
 */
function planFrontmatterToggleFile(targetPath, spec) {
  const fail = (error) => ({
    ok: false,
    status: 'failed',
    operation: spec.operation,
    fixTier: 'confirm-with-diff',
    kind: spec.kind,
    key: spec.key || null,
    title: spec.title,
    targetPath: targetPath || null,
    error,
  });

  if (typeof targetPath !== 'string' || !targetPath.trim()) return fail('A local file path is required.');
  if (isRemoteOrWslUncPath(targetPath)) return fail('Cannot edit remote or WSL UNC paths.');

  const resolved = resolveLocalPathSafe(targetPath, { rejectProtectedAuth: true });
  if (!resolved.ok || !resolved.isFile || !resolved.path) {
    return fail(`Cannot read target file: ${resolved.reason || 'not found'}`);
  }
  const realPath = resolved.path;
  const lst = lstatSafe(realPath);
  if (!lst?.isFile() || lst.isSymbolicLink()) {
    return fail('Target must be a regular local file.');
  }
  const read = readFileBoundedSingleFd(realPath, MAX_ECO_READ_BYTES, resolved.identity ? { expectedIdentity: resolved.identity } : null);
  if (!read.ok) return fail(`Unable to read target file: ${read.error || 'read error'}`);
  if (read.truncated) return fail('Target file exceeds the maximum safe read size.');

  let transformed;
  try {
    transformed = spec.transform(read.text);
  } catch (err) {
    return fail(err?.message || String(err));
  }
  if (!transformed.ok) return fail(transformed.error || 'Unable to transform frontmatter.');
  if (transformed.status === 'noop') {
    return {
      ok: true,
      status: 'noop',
      operation: spec.operation,
      fixTier: 'confirm-with-diff',
      kind: spec.kind,
      key: spec.key || null,
      title: spec.title,
      targetPath: realPath,
      reason: transformed.reason,
      ...(transformed.globs ? { globs: transformed.globs } : {}),
      ...(transformed.paths ? { paths: transformed.paths } : {}),
      ...(transformed.mode ? { mode: transformed.mode } : {}),
    };
  }

  const diffText = buildRedactedTextDiff(read.text, transformed.afterText, realPath);
  const summary = spec.summarize(transformed);
  const st = fs.statSync(realPath);

  return {
    ok: true,
    status: 'planned',
    operation: spec.operation,
    fixTier: 'confirm-with-diff',
    kind: spec.kind,
    key: spec.key || null,
    title: spec.title,
    targetPath: realPath,
    targetDir: path.dirname(realPath),
    summary,
    diffText,
    previewLines: [summary],
    beforeHash: sha256(read.text),
    beforeStat: { dev: st.dev, ino: st.ino },
    afterText: transformed.afterText,
    ...(transformed.globs ? { globs: transformed.globs, globsSuggested: Boolean(transformed.globsSuggested) } : {}),
    ...(transformed.paths ? { paths: transformed.paths, pathsSuggested: Boolean(transformed.pathsSuggested) } : {}),
    ...(transformed.mode ? { mode: transformed.mode } : {}),
  };
}

/**
 * Plan converting a Cursor `.cursor/rules/*.mdc` rule to `alwaysApply: false` with globs.
 *
 * @param {string} rulePath
 * @param {{ globs?: string | string[] | null, cwd?: string | null, item?: any }} [opts]
 * @returns {any}
 */
export function planCursorRuleLazyLoad(rulePath, opts = {}) {
  const baseName = path.basename(rulePath || 'rule.mdc');
  return planFrontmatterToggleFile(rulePath, {
    operation: 'cursor-lazy-load',
    kind: opts.item?.kind || 'skill-eager-load',
    key: opts.item?.key || null,
    title: opts.item?.title || `Convert Cursor rule ${baseName} to glob-scoped lazy load`,
    transform: (text) => transformCursorMdcLazyLoad(text, { globs: opts.globs, filePath: rulePath, cwd: opts.cwd }),
    summarize: (res) =>
      `Set alwaysApply: false and globs: "${res.globs.join(', ')}" on ${baseName}${res.globsSuggested ? ' (suggested)' : ''}`,
  });
}

/**
 * Plan adding `disable-model-invocation: true` or `paths:` scoping to a Claude Code `SKILL.md`.
 *
 * @param {string} skillPath
 * @param {{ mode?: 'disable-model-invocation' | 'paths', paths?: string | string[] | null, cwd?: string | null, item?: any }} [opts]
 * @returns {any}
 */
export function planClaudeSkillLazyLoad(skillPath, opts = {}) {
  const fallbackName = path.basename(path.dirname(skillPath || 'skill'));
  return planFrontmatterToggleFile(skillPath, {
    operation: 'claude-lazy-load',
    kind: opts.item?.kind || 'skill-budget',
    key: opts.item?.key || null,
    title: opts.item?.title || `Enable lazy-load frontmatter on Claude skill ${fallbackName}`,
    transform: (text) =>
      transformClaudeSkillLazyLoad(text, { mode: opts.mode, paths: opts.paths, fallbackName, cwd: opts.cwd }),
    summarize: (res) =>
      res.mode === 'paths'
        ? `Scope ${fallbackName}/SKILL.md to paths: [${res.paths.join(', ')}]${res.pathsSuggested ? ' (suggested)' : ''}`
        : `Set disable-model-invocation: true on ${fallbackName}/SKILL.md`,
  });
}

/**
 * Apply a planned Cursor or Claude lazy-load frontmatter toggle behind a #259 backup and atomic 0600 write.
 *
 * @param {any} plan
 * @param {{
 *   dryRun?: boolean,
 *   action?: string,
 *   backupDir?: string,
 *   storeDir?: string,
 *   configDir?: string,
 *   homeDir?: string,
 *   extraAllowedRoots?: string[],
 *   isWsl?: boolean,
 *   mountsText?: string | null,
 *   signal?: AbortSignal | null,
 *   invokeBackup?: (action: string, targets: string[], opts: any) => Promise<any>,
 * }} [opts]
 * @feature config-writes
 * @boundary Applies a planned Cursor .mdc or Claude SKILL.md lazy-load frontmatter edit behind a verified #259 backup, TOCTOU check, and atomic 0600 write.
 */
export async function applyFrontmatterToggle(plan, opts = {}) {
  if (!plan || typeof plan !== 'object') {
    return { ok: false, status: 'failed', error: 'Invalid lazy-load plan.' };
  }
  if (plan.status !== 'planned') {
    return { ...plan, ok: plan.status === 'noop' || plan.status === 'skipped', message: plan.reason || plan.error || 'Nothing to apply.' };
  }
  if (opts.dryRun) {
    return { ...plan, ok: true, status: 'planned', dryRun: true };
  }

  const targetPath = /** @type {string} */ (plan.targetPath);
  const targetDir = /** @type {string} */ (plan.targetDir || path.dirname(targetPath));
  const fail = (error, backupId = null) => ({ ...plan, ok: false, status: 'failed', backupId, error });

  const verifyOriginal = () => {
    opts.signal?.throwIfAborted();
    if (
      isPathOrSubtreeWindowsMountInWsl(targetPath, { isWsl: opts.isWsl, mountsText: opts.mountsText }) ||
      isPathOrSubtreeWindowsMountInWsl(targetDir, { isWsl: opts.isWsl, mountsText: opts.mountsText, checkSubtree: false })
    ) {
      throw new Error(`Refused to modify Windows-backed WSL path: ${targetPath}`);
    }
    const st = lstatSafe(targetPath);
    if (!st?.isFile() || st.isSymbolicLink()) throw new Error('Target is no longer a regular local file.');
    if (plan.beforeStat && (st.dev !== plan.beforeStat.dev || st.ino !== plan.beforeStat.ino)) {
      throw new Error('Target file changed on disk since preview. Re-run preview.');
    }
    const live = readFileBoundedSingleFd(targetPath, MAX_ECO_READ_BYTES);
    if (!live.ok || sha256(live.text) !== plan.beforeHash) {
      throw new Error('Target file changed on disk since preview. Re-run preview.');
    }
  };

  let backupId = null;
  try {
    verifyOriginal();
    const action = opts.action || (plan.operation === 'cursor-lazy-load' ? 'rules-lazy-load' : 'skills-lazy-load');
    const extraRoots = [...new Set([...(Array.isArray(opts.extraAllowedRoots) ? opts.extraAllowedRoots : []), targetDir])];
    const backupDirOpt = opts.backupDir || opts.storeDir;
    const backupOpts = {
      ...(backupDirOpt ? { backupDir: backupDirOpt } : {}),
      ...(opts.configDir ? { configDir: opts.configDir } : {}),
      ...(opts.homeDir ? { homeDir: opts.homeDir } : {}),
      ...(opts.signal ? { signal: opts.signal } : {}),
      extraAllowedRoots: extraRoots,
      fileTargets: [targetPath],
      requireComplete: true,
    };

    const backup = typeof opts.invokeBackup === 'function'
      ? await opts.invokeBackup(action, [targetPath], backupOpts)
      : await (await import('../backup.js')).createPreMutationBackupAsync(action, [targetPath], backupOpts);

    if (!backup?.ok) {
      return fail(`Pre-mutation backup failed: ${backup?.error || 'unknown error'}`);
    }
    backupId = backup.backupId || backup.snapshot?.id || null;
    if (Array.isArray(backup.snapshot?.entries)) {
      const targetKey = normalizeFsPath(targetPath);
      const saved = backup.snapshot.entries.find((e) => typeof e?.path === 'string' && normalizeFsPath(e.path) === targetKey);
      if (!saved || saved.kind !== 'file' || saved.sha256 !== plan.beforeHash) {
        return fail('Backup snapshot differs from previewed file. Aborting edit.', backupId);
      }
    }

    writeFileAtomic(targetPath, plan.afterText, { mode: 0o600, mkdir: false, beforePublish: verifyOriginal });
    return { ...plan, ok: true, status: 'applied', backupId, message: plan.summary };
  } catch (err) {
    return fail(err?.message || String(err), backupId);
  }
}
