// Resolve which files `jsconfig.typecheck.json` hands to `tsc`, and how much of `src/` that is (#484).
import fs from 'node:fs';
import path from 'node:path';

/**
 * @param {string} repoRoot
 * @param {string} [project]
 * @returns {{ include: string[], exclude?: string[] }}
 */
export function readTypecheckConfig(repoRoot, project = 'jsconfig.typecheck.json') {
  return JSON.parse(fs.readFileSync(path.join(repoRoot, project), 'utf8'));
}

/**
 * List every file under `relDir` (repo-relative, `/`-separated). Symlinks are not followed,
 * matching how the repository is checked out.
 *
 * @param {string} repoRoot
 * @param {string} relDir
 * @returns {string[]}
 */
export function listFilesRecursive(repoRoot, relDir) {
  const out = [];
  const walk = (rel) => {
    for (const ent of fs.readdirSync(path.join(repoRoot, rel), { withFileTypes: true })) {
      const child = `${rel}/${ent.name}`;
      if (ent.isDirectory()) walk(child);
      else if (ent.isFile()) out.push(child);
    }
  };
  if (fs.existsSync(path.join(repoRoot, relDir))) walk(relDir);
  return out.sort();
}

/**
 * Expand one tsconfig `include`/`exclude` entry. Supports the two forms this repository uses:
 * a literal file path and `<dir>/**\/*<ext>` (every `<ext>` file under `<dir>`, at any depth).
 * A bare directory name matches everything under it, as tsc does for `exclude`.
 * Any other wildcard throws, so a new pattern cannot be silently miscounted.
 *
 * @param {string} repoRoot
 * @param {string} pattern
 * @returns {string[]}
 */
export function expandTsconfigPattern(repoRoot, pattern) {
  const norm = pattern.replace(/\\/g, '/').replace(/^\.\//, '');
  const deep = /^([^*?]+)\/\*\*\/\*(\.[A-Za-z0-9.]+)$/.exec(norm);
  if (deep) {
    const [, dir, ext] = deep;
    return listFilesRecursive(repoRoot, dir).filter((rel) => rel.endsWith(ext));
  }
  if (/[*?]/.test(norm)) throw new Error(`Unsupported tsconfig pattern in typecheck coverage helper: ${pattern}`);
  const abs = path.join(repoRoot, norm);
  if (!fs.existsSync(abs)) return [];
  return fs.statSync(abs).isDirectory() ? listFilesRecursive(repoRoot, norm) : [norm];
}

/**
 * Repo-relative paths of the files the typecheck project includes (after `exclude`).
 *
 * @param {string} repoRoot
 * @param {{ include: string[], exclude?: string[] }} [config]
 * @returns {Set<string>}
 */
export function typecheckedFiles(repoRoot, config = readTypecheckConfig(repoRoot)) {
  const excluded = new Set((config.exclude || []).flatMap((p) => expandTsconfigPattern(repoRoot, p)));
  return new Set(config.include.flatMap((p) => expandTsconfigPattern(repoRoot, p)).filter((rel) => !excluded.has(rel)));
}

/**
 * @param {string} text
 * @returns {number}
 */
export function countLines(text) {
  if (text === '') return 0;
  const lines = text.split(/\r?\n/);
  return text.endsWith('\n') ? lines.length - 1 : lines.length;
}

/**
 * Line coverage of `src/**\/*.js` by the typecheck project.
 *
 * @param {string} repoRoot
 * @param {{ include: string[], exclude?: string[] }} [config]
 */
export function srcTypecheckCoverage(repoRoot, config = readTypecheckConfig(repoRoot)) {
  const checked = typecheckedFiles(repoRoot, config);
  let totalLoc = 0;
  let coveredLoc = 0;
  const uncovered = [];
  const files = listFilesRecursive(repoRoot, 'src').filter((rel) => rel.endsWith('.js'));
  for (const rel of files) {
    const loc = countLines(fs.readFileSync(path.join(repoRoot, rel), 'utf8'));
    totalLoc += loc;
    if (checked.has(rel)) coveredLoc += loc;
    else uncovered.push(rel);
  }
  return { files: files.length, totalLoc, coveredLoc, pct: totalLoc ? (100 * coveredLoc) / totalLoc : 0, uncovered };
}
