// #557: reject unexplained empty `catch` blocks in bin/ and src/.
// A catch block is "explained" when its body holds a comment, or a comment follows its closing
// brace on the same line. Legacy files keep a per-file allowance in the baseline file; the count
// may only fall. Audited mutation modules may never appear in the baseline.
import fs from 'node:fs';
import path from 'node:path';
import { tokenizeJs } from './js-tokenize.mjs';

export const EMPTY_CATCH_DIRS = ['bin', 'src'];
export const EMPTY_CATCH_BASELINE_FILE = 'scripts/empty-catch-baseline.json';
export const EMPTY_CATCH_AUDITED_FILES = Object.freeze([
  'src/auto-backup.js',
  'src/backup.js',
  'src/backup/blobs.js',
  'src/backup/constants.js',
  'src/backup/diff.js',
  'src/backup/discovery.js',
  'src/backup/export.js',
  'src/backup/index.js',
  'src/backup/manifests.js',
  'src/backup/policy.js',
  'src/backup/queries.js',
  'src/backup/restore-plan.js',
  'src/backup/restore.js',
  'src/backup/retention.js',
  'src/backup/snapshot-async.js',
  'src/backup/snapshot-helpers.js',
  'src/backup/snapshot.js',
  'src/backup/store.js',
  'src/config.js',
  'src/doctor-fixers.js',
  'src/doctor/fixers/auth-perms.js',
  'src/doctor/fixers/cleanup.js',
  'src/doctor/fixers/dup-paragraph.js',
  'src/doctor/fixers/duplicate-harness.js',
  'src/doctor/fixers/hm-shadowed-classify.js',
  'src/doctor/fixers/hm-shadowed-execute.js',
  'src/doctor/fixers/hm-shadowed-paths.js',
  'src/doctor/fixers/hm-shadowed.js',
  'src/doctor/fixers/hook-crlf.js',
  'src/doctor/fixers/index.js',
  'src/doctor/fixers/install.js',
  'src/doctor/fixers/lsp.js',
  'src/doctor/fixers/mcp-windows-toml.js',
  'src/doctor/fixers/mcp-windows.js',
  'src/doctor/fixers/npm-allow-scripts.js',
  'src/doctor/fixers/path-hygiene.js',
  'src/doctor/fixers/shared.js',
  'src/doctor/fixers/skill-drift.js',
  'src/doctor/fixers/skill-duplicate.js',
  'src/doctor/fixers/state-bloat.js',
  'src/doctor/fixers/tiers.js',
  'src/dotfiles.js',
  'src/dotfiles/constants.js',
  'src/dotfiles/deps.js',
  'src/dotfiles/discovery.js',
  'src/dotfiles/export.js',
  'src/dotfiles/fs-inspect.js',
  'src/dotfiles/index.js',
  'src/dotfiles/link-ops.js',
  'src/dotfiles/link.js',
  'src/dotfiles/paths.js',
  'src/dotfiles/protect.js',
  'src/dotfiles/redact-text.js',
  'src/dotfiles/redact.js',
  'src/dotfiles/state.js',
  'src/dotfiles/status.js',
  'src/dotfiles/wsl-transport.js',
  'src/dotfiles/wsl.js',
  'src/self-update.js',
  'src/self-update/apply-git.js',
  'src/self-update/apply-npm.js',
  'src/self-update/apply-release.js',
  'src/self-update/apply.js',
  'src/self-update/check.js',
  'src/self-update/constants.js',
  'src/self-update/detect.js',
  'src/self-update/npm-collision.js',
  'src/self-update/npm-staging.js',
  'src/self-update/shim-verify.js',
  'src/self-update/subprocess-env.js',
  'src/self-update/unc-guard.js',
  'src/updater.js',
]);

const FIX_HINT =
  'filter by error code (isMissingPathError / rethrowUnlessMissing in src/fs-safe.js) or add a comment that says why the error is safe to ignore';

const isPunct = (tok, value) => tok?.type === 'punct' && tok.value === value;

/**
 * Find `catch` blocks with an empty body and no explaining comment.
 *
 * @param {string} src
 * @returns {{ line: number }[]}
 */
export function findUnexplainedEmptyCatches(src) {
  const toks = tokenizeJs(src, { keepComments: true });
  const hits = [];
  for (let i = 0; i < toks.length; i++) {
    const tok = toks[i];
    if (tok.type !== 'ident' || tok.value !== 'catch') continue;
    let p = i - 1;
    while (p >= 0 && toks[p].type === 'comment') p--;
    // Only `try { } catch`: `.catch(` and property names are not catch blocks.
    if (!isPunct(toks[p], '}')) continue;

    let j = i + 1;
    let explained = false;
    const skipComments = () => {
      while (toks[j]?.type === 'comment') {
        explained = true;
        j++;
      }
    };
    skipComments();
    if (isPunct(toks[j], '(')) {
      let depth = 0;
      for (; j < toks.length; j++) {
        if (isPunct(toks[j], '(')) depth++;
        else if (isPunct(toks[j], ')') && --depth === 0) {
          j++;
          break;
        }
      }
      skipComments();
    }
    if (!isPunct(toks[j], '{')) continue;
    j++;
    skipComments();
    if (!isPunct(toks[j], '}')) continue;
    const trailing = toks[j + 1];
    if (trailing?.type === 'comment' && trailing.line === toks[j].line) explained = true;
    if (!explained) hits.push({ line: tok.line });
  }
  return hits;
}

/**
 * Read and validate the baseline: `{ "files": { "<repo-rel path>": <positive int> } }`.
 *
 * @param {string} repoRoot
 * @returns {{ files: Map<string, number>, errors: string[] }}
 */
export function loadEmptyCatchBaseline(repoRoot) {
  const files = new Map();
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(path.join(repoRoot, EMPTY_CATCH_BASELINE_FILE), 'utf8'));
  } catch (err) {
    if (err?.code === 'ENOENT') return { files, errors: [] };
    return { files, errors: [`${EMPTY_CATCH_BASELINE_FILE}: unreadable (${err.message})`] };
  }
  const entries = parsed?.files;
  if (!entries || typeof entries !== 'object' || Array.isArray(entries)) {
    return { files, errors: [`${EMPTY_CATCH_BASELINE_FILE}: "files" must be an object`] };
  }
  const errors = [];
  for (const [rel, count] of Object.entries(entries)) {
    if (!Number.isInteger(count) || count <= 0) {
      errors.push(`${EMPTY_CATCH_BASELINE_FILE}: "${rel}" must be a positive integer (remove entries at 0)`);
    } else if (EMPTY_CATCH_AUDITED_FILES.includes(rel)) {
      errors.push(`${EMPTY_CATCH_BASELINE_FILE}: "${rel}" is an audited mutation module and may not be baselined`);
    } else {
      files.set(rel, count);
    }
  }
  return { files, errors };
}

/**
 * @param {{ repoRoot: string, files: string[], baseline?: Map<string, number> }} opts
 *   `files` are absolute paths; only those under bin/ and src/ are checked.
 * @returns {{ ok: boolean, count: number, unexplained: number, errors: string[] }}
 */
export function checkEmptyCatches({ repoRoot, files, baseline }) {
  const errors = [];
  let allowance = baseline;
  if (!allowance) {
    const loaded = loadEmptyCatchBaseline(repoRoot);
    errors.push(...loaded.errors);
    allowance = loaded.files;
  }
  const seen = new Set();
  let count = 0;
  let unexplained = 0;
  for (const abs of files) {
    const rel = path.relative(repoRoot, abs).split(path.sep).join('/');
    if (!EMPTY_CATCH_DIRS.some((dir) => rel.startsWith(`${dir}/`))) continue;
    count++;
    seen.add(rel);
    const hits = findUnexplainedEmptyCatches(fs.readFileSync(abs, 'utf8'));
    unexplained += hits.length;
    const allowed = allowance.get(rel) ?? 0;
    if (hits.length > allowed) {
      const lines = hits.map((h) => h.line).join(', ');
      const scope = allowed ? ` (baseline allows ${allowed}; a new one was added)` : '';
      errors.push(`${rel}: ${hits.length} unexplained empty catch block(s)${scope} at line(s) ${lines}; ${FIX_HINT}`);
    } else if (hits.length < allowed) {
      errors.push(
        `${EMPTY_CATCH_BASELINE_FILE}: "${rel}" allows ${allowed} but ${hits.length} remain; lower the entry to ${hits.length}${hits.length ? '' : ' by removing it'}`
      );
    }
  }
  for (const rel of allowance.keys()) {
    if (!seen.has(rel)) errors.push(`${EMPTY_CATCH_BASELINE_FILE}: "${rel}" is not a checked bin/ or src/ file; remove it`);
  }
  return { ok: errors.length === 0, count, unexplained, errors };
}
